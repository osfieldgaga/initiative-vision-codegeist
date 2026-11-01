// The Confluence drive report: one page per drive, created on the first publish and updated afterwards.
//
// Contents: summary and review progress, agent accuracy against the human labels (with the disagreements and
// the reviewers' notes as failure modes), every event, the requirements (real drive and simulation), the
// simulation runs and Defects, and the privacy / fixture notes. Everything is read from Jira (as the user)
// and app storage at publish time, so the page is a snapshot; publishing again refreshes it.
//
// Confluence REST v2, as the user who clicks Publish (asUser), in the space they pick.
import api, { route } from '@forge/api';
import { getDriveMeta } from './drives';
import * as jira from './lib/jira';
import * as store from './lib/store';
import { eventTitle } from './lib/vocab';
import { driveEvents, eventStage } from './lifecycle';
import { eventRequirements, requirementsOverview } from './requirements';

// ---------- Confluence REST helpers ----------

async function confluence(method, path, body) {
  const res = await api.asUser().requestConfluence(path, {
    method,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Confluence ${method} failed (${res.status}): ${text.slice(0, 300)}`);
  }
  return res.status === 204 ? null : res.json();
}

/** Spaces the user can see, for the space picker. */
export async function listSpaces() {
  const data = await confluence('GET', route`/wiki/api/v2/spaces?limit=100&sort=name`);
  return { spaces: (data.results || []).map((s) => ({ id: s.id, key: s.key, name: s.name })) };
}

// ---------- the numbers ----------

const isReal = (verdict) => verdict === 'confirmed' || verdict === 'corrected';
const sameLabel = (a, b) => (a?.type || '') === (b?.type || '') && (a?.detail || '') === (b?.detail || '') && (a?.side || '') === (b?.side || '');

/**
 * Agent accuracy on the events a human has decided. "Real" = the agent kept the event (confirmed or
 * corrected it); the human's truth is confirm/correct (real) vs reject (false alarm). Unverified agent
 * verdicts are counted separately. Exact = the agent's type, detail and side equal the human label.
 */
function agentAccuracy(rows) {
  const decided = rows.filter((r) => ['confirmed', 'corrected', 'rejected'].includes(r.review));
  const m = { decided: decided.length, tp: 0, fp: 0, fn: 0, tn: 0, unverified: 0, exact: 0, realBoth: 0 };
  const disagreements = [];
  for (const r of decided) {
    const humanReal = r.review !== 'rejected';
    if (r.agent.verdict === 'unverified') { m.unverified += 1; continue; }
    const agentReal = isReal(r.agent.verdict);
    if (agentReal && humanReal) m.tp += 1;
    if (agentReal && !humanReal) m.fp += 1;
    if (!agentReal && humanReal) m.fn += 1;
    if (!agentReal && !humanReal) m.tn += 1;
    if (agentReal && humanReal) {
      m.realBoth += 1;
      if (sameLabel(r.agent, r.label)) m.exact += 1;
    }
    const agrees = agentReal === humanReal && (!humanReal || sameLabel(r.agent, r.label));
    if (!agrees) disagreements.push(r);
  }
  const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '—');
  m.precision = pct(m.tp, m.tp + m.fp);
  m.recall = pct(m.tp, m.tp + m.fn);
  m.exactRate = pct(m.exact, m.realBoth);
  return { metrics: m, disagreements };
}

// ---------- page body (Confluence storage format, XHTML) ----------

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const link = (key) => `<a href="/browse/${esc(key)}">${esc(key)}</a>`;
const table = (head, rows) =>
  `<table><tbody><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>${rows
    .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`)
    .join('')}</tbody></table>`;
const status = (text, colour) =>
  `<ac:structured-macro ac:name="status"><ac:parameter ac:name="colour">${colour}</ac:parameter><ac:parameter ac:name="title">${esc(text)}</ac:parameter></ac:structured-macro>`;
const COLOUR = { pass: 'Green', fail: 'Red', unknown: 'Grey', resolved: 'Green', confirmed: 'Green', corrected: 'Yellow', rejected: 'Red', pending: 'Blue' };

function pageBody({ meta, drive, rows, accuracy, reqs, defects, fixture, generatedAt }) {
  const stages = rows.reduce((m, r) => ({ ...m, [r.stage]: (m[r.stage] || 0) + 1 }), {});
  const a = accuracy.metrics;
  const parts = [];
  parts.push(`<p><strong>Recorded drive</strong> <code>${esc(meta.session)}</code> · ${esc(meta.source)}. Snapshot generated ${esc(generatedAt)} UTC from Jira; publish again from the project's Initiative Vision page to refresh it.</p>`);
  parts.push(`<ac:structured-macro ac:name="info"><ac:rich-text-body><p>Privacy copy: faces and number plates blurred, no GPS, no VIN.${fixture ? ' Simulation results marked <strong>fixture</strong> are hand-made test data for the results contract, not MATLAB output.' : ''}</p></ac:rich-text-body></ac:structured-macro>`);

  parts.push('<h2>Summary</h2>');
  parts.push(table(['Drive issue', 'Events', 'Resolved', 'Waiting for review', 'Waiting for simulation', 'Simulation failing', 'Drive status'], [[
    link(drive.epicKey), String(rows.length), String(stages.resolved || 0), String(stages.waiting_review || 0),
    String(stages.waiting_simulation || 0), String(stages.failing_simulation || 0),
    drive.closedAt ? status('resolved', 'Green') : status('open', 'Blue'),
  ]]));

  parts.push('<h2>Agent accuracy against the human labels</h2>');
  parts.push(`<p>On the ${a.decided} events a human has decided. The Nemotron agent "keeps" an event when it confirms or corrects it; the human truth is Confirm/Correct (real) or Reject (false alarm).</p>`);
  parts.push(table(['Precision (kept events that are real)', 'Recall (real events the agent kept)', 'Exact label (type, detail, side) on real events', 'True pos.', 'False pos.', 'False neg.', 'True neg.', 'Unverified'], [[
    a.precision, a.recall, `${a.exactRate} (${a.exact}/${a.realBoth})`, String(a.tp), String(a.fp), String(a.fn), String(a.tn), String(a.unverified),
  ]]));
  if (a.decided < rows.length) parts.push(`<p><em>${rows.length - a.decided} events are not reviewed yet; these numbers move as the review goes on.</em></p>`);
  parts.push('<h3>Disagreements (failure modes)</h3>');
  parts.push(accuracy.disagreements.length
    ? table(['Event', 'Agent said', 'Human decided', 'Reviewer note'], accuracy.disagreements.map((r) => [
      link(r.key),
      `${esc(r.agent.verdict)}: ${esc(eventTitle({ ...r.agent, t_start: r.tStart }))}`,
      r.review === 'rejected' ? 'false alarm' : esc(eventTitle({ ...r.label, t_start: r.tStart })),
      esc(r.note || '—'),
    ]))
    : '<p>None so far.</p>');

  parts.push('<h2>Requirements</h2>');
  parts.push(table(['Requirement', 'Events tested', 'Real drive pass / fail', 'Simulation pass / fail / not run'], reqs.requirements.map((r) => [
    r.issueKey ? `${link(r.issueKey)} ${esc(r.reqId)} · ${esc(r.title)}` : `${esc(r.reqId)} · ${esc(r.title)} (not created)`,
    String(r.events),
    `${r.counts.pass || 0} / ${r.counts.fail || 0}`,
    `${r.simCounts?.pass || 0} / ${r.simCounts?.fail || 0} / ${r.simCounts?.not_run || 0}`,
  ])));
  parts.push('<p>Real-drive results describe what the human driver did in the recorded scenario (the baseline). The controller under test is verified in closed-loop simulation.</p>');

  parts.push('<h2>Simulation and Defects</h2>');
  parts.push(defects.length
    ? table(['Defect', 'Requirement', 'Event', 'Variant', 'Status'], defects.map((d) => [
      link(d.issueKey), esc(d.reqId), esc(d.eventId), esc(d.variantId),
      d.status === 'resolved' ? status(`resolved in ${d.resolvedVersion}`, 'Green') : status(`open since ${d.openedVersion}`, 'Red'),
    ]))
    : '<p>No Defects.</p>');

  parts.push('<h2>Events</h2>');
  parts.push(table(['Event', 't (s)', 'Agent', 'Human', 'Label', 'Requirements (real drive)', 'Simulation', 'Stage'], rows.map((r) => [
    link(r.key), Number(r.tStart).toFixed(1), esc(r.agent.verdict), status(r.review, COLOUR[r.review] || 'Grey'),
    r.label ? esc(eventTitle({ ...r.label, t_start: r.tStart })) : (r.review === 'rejected' ? 'false alarm' : '—'),
    r.requirements.length ? r.requirements.map((q) => `${esc(q.reqId)} ${status(q.status, COLOUR[q.status] || 'Grey')}`).join(' ') : '—',
    r.sim ? `${status(r.sim.status, COLOUR[r.sim.status] || 'Grey')} v${esc(r.sim.latestVersion)}` : '—',
    esc(r.stage.replace(/_/g, ' ')),
  ])));
  return parts.join('\n');
}

// ---------- publish ----------

/** Create or update the drive's report page in the chosen space. */
export async function publishReport({ projectKey, session, spaceId }) {
  const meta = await getDriveMeta(session);
  const drive = await store.getDrive(session);
  if (!meta || !drive || drive.projectKey !== projectKey) throw new Error('Import the drive into this project first.');
  if (!/^\d+$/.test(String(spaceId || ''))) throw new Error('Pick a Confluence space.');

  // Gather everything from Jira and app storage.
  const issues = await driveEvents(session, drive);
  const rows = [];
  for (const i of issues) {
    const p = i.properties?.[jira.PROPERTY_KEY];
    if (p?.kind !== 'event') continue;
    const evidence = await store.getEvidence(session, p.eventId);
    const simSummary = await store.getSimSummary(session, p.eventId);
    rows.push({
      key: i.key,
      eventId: p.eventId,
      tStart: p.tStart,
      agent: p.agent,
      review: p.review?.state || 'pending',
      note: p.review?.note || '',
      label: p.label,
      stage: eventStage(p),
      requirements: await eventRequirements(i.key, p, evidence),
      sim: simSummary ? { status: simSummary.status, latestVersion: simSummary.latestVersion, cells: Object.values(simSummary.cells || {}) } : null,
    });
  }
  rows.sort((x, y) => x.tStart - y.tStart);
  const defectsSeen = new Map();
  for (const r of rows) {
    for (const c of r.sim?.cells || []) {
      if (!c.defect || defectsSeen.has(c.defect)) continue;
      const d = await store.getDefect(projectKey, c.reqId, session, r.eventId, c.variantId);
      defectsSeen.set(c.defect, { issueKey: c.defect, reqId: c.reqId, eventId: r.eventId, variantId: c.variantId, ...(d || {}) });
    }
  }
  const fixture = rows.some((r) => (r.sim?.cells || []).some((c) => c.provenance === 'fixture'));
  const generatedAt = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const body = pageBody({
    meta, drive, rows, accuracy: agentAccuracy(rows), reqs: await requirementsOverview({ projectKey }),
    defects: [...defectsSeen.values()], fixture, generatedAt,
  });
  const title = `Drive report · ${meta.session.slice(0, 4)}-${meta.session.slice(4, 6)}-${meta.session.slice(6, 8)} · ${meta.session}`;

  // Update the page we made before (if it still exists in that space), else create it.
  let page = null;
  if (drive.reportPageId && drive.reportSpaceId === String(spaceId)) {
    try {
      const current = await confluence('GET', route`/wiki/api/v2/pages/${drive.reportPageId}`);
      page = await confluence('PUT', route`/wiki/api/v2/pages/${drive.reportPageId}`, {
        id: drive.reportPageId, status: 'current', title,
        body: { representation: 'storage', value: body },
        version: { number: current.version.number + 1, message: `Refreshed from Jira ${generatedAt} UTC` },
      });
    } catch (err) {
      console.warn(`report page ${drive.reportPageId} could not be updated, creating a new one: ${err.message}`);
    }
  }
  if (!page) {
    page = await confluence('POST', route`/wiki/api/v2/pages`, {
      spaceId: String(spaceId), status: 'current', title, body: { representation: 'storage', value: body },
    });
  }
  const url = page._links?.base && page._links?.webui ? `${page._links.base}${page._links.webui}` : null;
  await store.setDrive(session, { ...drive, reportPageId: page.id, reportSpaceId: String(spaceId), reportUrl: url, reportAt: generatedAt });

  // Point to the report from the drive's epic, once per page.
  if (url && drive.reportPageId !== page.id) {
    await jira.addComment(drive.epicKey, [[jira.strong('Drive report published to Confluence: '), jira.text(url)]]);
  }
  return { ok: true, pageId: page.id, url, events: rows.length, version: page.version?.number || 1 };
}

// Pure parts, exported for local tests (no Forge APIs involved).
export const _test = { agentAccuracy, pageBody };
