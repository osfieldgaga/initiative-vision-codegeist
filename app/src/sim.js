// Simulation results into Jira (contract: docs/sim-results-contract.md).
//
//   ingestRun          validates one run, recomputes pass/fail, stores it, updates the event's summary,
//                      opens / comments / resolves Defects, moves the event issue, comments on it
//   eventSimulation    the simulation section of the event panel
//   defectPanel        the panel on a Defect issue
//   simCellsFor        per requirement, the event's simulation verdicts (used by the requirement matrix)
//   recorded runs      the bundled runs for judges (today: a hand-made fixture, see pipeline/make_sim_fixture.py)
import { kvs } from '@forge/kvs';
import recorded from './data/sample-sim-runs.json';
import * as jira from './lib/jira';
import * as store from './lib/store';
import { requirementById } from './lib/requirements';
import { compareVersions, evaluateRun, sameLabel, validateRun } from './lib/simContract';
import { eventTitle } from './lib/vocab';
import { syncDriveStatus } from './lifecycle';

const projectOf = (issueKey) => issueKey.split('-')[0];
const cellKey = (reqId, variantId) => `${reqId}|${variantId}`;
const DEFECT_LABEL = 'iv-defect';

/** Overall verdict of a set of cells: fail beats unknown beats pass. */
function overall(cells) {
  const list = Object.values(cells || {});
  if (!list.length) return null;
  if (list.some((c) => c.status === 'fail')) return 'fail';
  if (list.some((c) => c.status === 'unknown')) return 'unknown';
  return 'pass';
}

const fmt = (v) => (v === null || v === undefined ? '—' : Number(v).toFixed(2));
const criteriaText = (criteria) =>
  criteria.map((c) => `${c.metric} = ${fmt(c.value)} (needs ${c.threshold}): ${c.status}`).join('; ');

// ---------- Defects ----------

async function defectIssueType(projectKey) {
  const types = await jira.projectIssueTypes(projectKey);
  return types.Bug || types.Task || Object.values(types).find((t) => !t.subtask && t.name !== 'Epic');
}

async function openDefect({ projectKey, panelKey, run, verdict, eventIssue, reqIssue, prop }) {
  const req = requirementById(verdict.reqId);
  const v = run.variants.find((x) => x.id === verdict.variantId);
  const failing = verdict.criteria.filter((c) => c.status !== 'pass');
  const type = await defectIssueType(projectKey);
  const issue = await jira.createIssue({
    project: { key: projectKey },
    issuetype: { id: type.id },
    summary: `${verdict.reqId} fails on ${prop.eventId} · ${verdict.variantId} · controller ${run.controller.version}`,
    labels: ['initiative-vision', DEFECT_LABEL],
    description: {
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [jira.strong('Requirement: '), jira.text(`${verdict.reqId} · ${req?.title || ''} (${reqIssue || 'no issue'})`)] },
        { type: 'paragraph', content: [jira.strong('Scenario: '), jira.text(`${eventTitle({ ...prop.label, t_start: prop.tStart })} (${prop.eventId}, ${eventIssue}), built from the real drive ${prop.session}`)] },
        { type: 'paragraph', content: [jira.strong('Variant: '), jira.text(`${v.id}: ${v.description || ''}`)] },
        { type: 'paragraph', content: [jira.strong('Controller: '), jira.text(`${run.controller.name} ${run.controller.version}`), jira.text(' · run '), jira.code(run.runId)] },
        {
          type: 'bulletList',
          content: failing.map((c) => ({
            type: 'listItem',
            content: [{ type: 'paragraph', content: [jira.text(`${c.text}: `), jira.code(`${c.metric} = ${fmt(c.value)}`), jira.text(` (needs ${c.threshold})`)] }],
          })),
        },
        ...(run.provenance === 'fixture'
          ? [{ type: 'paragraph', content: [jira.strong('Fixture: '), jira.text('hand-made test data for the results contract, not a MATLAB run.')] }]
          : []),
        { type: 'paragraph', content: [jira.text('This Defect closes itself when a newer controller version passes the same requirement, scenario and variant.')] },
      ],
    },
  });
  await jira.setProperty(issue.key, {
    kind: 'defect',
    reqId: verdict.reqId,
    session: prop.session,
    eventId: prop.eventId,
    variantId: verdict.variantId,
    controller: run.controller.name,
    openedVersion: run.controller.version,
    openedByRun: run.runId,
    eventIssue,
    reqIssue,
  });
  if (reqIssue) await jira.createLink(issue.key, reqIssue);
  await jira.createLink(issue.key, eventIssue);
  await jira.openPanel(issue.key, panelKey);
  return issue.key;
}

/** Open, update or resolve the Defect of one requirement × event × variant after a run. */
async function handleDefect(ctx) {
  const { projectKey, run, verdict, prop } = ctx;
  const id = [projectKey, verdict.reqId, prop.session, prop.eventId, verdict.variantId];
  const known = await store.getDefect(...id);
  const open = known?.status === 'open' && (await jira.issueExists(known.issueKey)) ? known : null;
  const v = run.controller.version;

  if (verdict.status === 'fail') {
    if (open) {
      await jira.addComment(open.issueKey, [[jira.text(`Still failing with controller ${v} (run `), jira.code(run.runId), jira.text(`): ${criteriaText(verdict.criteria)}.`)]]);
      return { action: 'still_failing', issueKey: open.issueKey };
    }
    const issueKey = await openDefect(ctx);
    await store.setDefect(...id, { issueKey, status: 'open', openedVersion: v, openedByRun: run.runId });
    return { action: 'opened', issueKey };
  }
  if (verdict.status === 'pass' && open && compareVersions(v, open.openedVersion) > 0) {
    await jira.addComment(open.issueKey, [[jira.text(`Passes with controller ${v} (run `), jira.code(run.runId), jira.text(`): ${criteriaText(verdict.criteria)}. Resolved.`)]]);
    await jira.transitionToCategory(open.issueKey, 'done');
    await store.setDefect(...id, { ...open, status: 'resolved', resolvedVersion: v, resolvedByRun: run.runId });
    return { action: 'resolved', issueKey: open.issueKey };
  }
  return { action: 'none', issueKey: open?.issueKey || null };
}

// ---------- ingest ----------

/**
 * Take one run through the contract. Returns { ok, runId, verdicts, defects, eventStatus } or
 * { ok: false, errors }. Re-sending a known runId changes nothing.
 */
export async function ingestRun(run, { projectKey, panelKey }) {
  const errors = validateRun(run);
  if (errors.length) return { ok: false, errors };
  if (await store.getSimRun(run.runId)) return { ok: true, runId: run.runId, duplicate: true };

  const { session, eventId } = run.scenario;
  const eventIssue = await store.getIssueKey(session, eventId);
  if (!eventIssue || !(await jira.issueExists(eventIssue))) return { ok: false, errors: [`event ${eventId} of ${session} is not imported`] };
  if (projectOf(eventIssue) !== projectKey) return { ok: false, errors: [`event ${eventId} is in project ${projectOf(eventIssue)}, not ${projectKey}`] };
  const prop = await jira.getProperty(eventIssue);
  const review = prop?.review?.state;
  if (review !== 'confirmed' && review !== 'corrected') {
    return { ok: false, errors: [`${eventIssue} (${eventId}) is "${review || 'pending'}": only events a human confirmed or corrected enter simulation`] };
  }
  if (!sameLabel(run.scenario.label, prop.label)) {
    return { ok: false, errors: [`stale scenario: built from ${JSON.stringify(run.scenario.label)}, but the human label of ${eventIssue} is now ${JSON.stringify(prop.label)}`] };
  }

  const verdicts = evaluateRun(run);
  await store.setSimRun(run.runId, { ...run, verdicts, eventIssue, ingestedAt: new Date().toISOString() });

  // The event's summary keeps, per requirement × variant, the verdict of the highest controller version.
  const summary = (await store.getSimSummary(session, eventId)) || { runs: [], cells: {} };
  if (summary.label && !sameLabel(summary.label, prop.label)) summary.cells = {}; // the label changed since: start over
  summary.label = prop.label;
  summary.runs.push({ runId: run.runId, version: run.controller.version, controller: run.controller.name, createdAt: run.createdAt, provenance: run.provenance });
  const reqKeys = {};
  const defects = [];
  for (const verdict of verdicts) {
    const k = cellKey(verdict.reqId, verdict.variantId);
    const prev = summary.cells[k];
    const newer = !prev || compareVersions(run.controller.version, prev.version) >= 0;
    if (!newer) continue; // an older controller's run arriving late doesn't overwrite or touch Defects
    if (!(verdict.reqId in reqKeys)) reqKeys[verdict.reqId] = await store.getRequirementKey(projectKey, verdict.reqId);
    const d = await handleDefect({ projectKey, panelKey, run, verdict, eventIssue, reqIssue: reqKeys[verdict.reqId], prop });
    summary.cells[k] = {
      reqId: verdict.reqId,
      variantId: verdict.variantId,
      status: verdict.status,
      version: run.controller.version,
      runId: run.runId,
      provenance: run.provenance,
      criteria: verdict.criteria,
      disagrees: verdict.disagrees,
      runnerVerdict: verdict.runnerVerdict,
      defect: d.issueKey,
      defectAction: d.action,
    };
    if (d.action !== 'none') defects.push({ ...d, reqId: verdict.reqId, variantId: verdict.variantId });
  }
  const versions = summary.runs.map((r) => r.version).sort(compareVersions);
  summary.latestVersion = versions[versions.length - 1];
  summary.status = overall(summary.cells);
  await store.setSimSummary(session, eventId, summary);

  // Searchable on the event (JQL: ivSim = fail) and visible in the issue's history.
  await jira.setProperty(eventIssue, { ...prop, sim: { status: summary.status, latestVersion: summary.latestVersion, runs: summary.runs.length } });
  const lines = [[
    jira.strong(`Simulation run ${run.runId}`),
    jira.text(` · ${run.controller.name} ${run.controller.version}${run.provenance === 'fixture' ? ' · fixture (hand-made test data, not MATLAB)' : ''}`),
  ]];
  for (const verdict of verdicts) {
    lines.push([jira.text(`${verdict.reqId} · ${verdict.variantId}: `), jira.strong(verdict.status), jira.text(` (${criteriaText(verdict.criteria)})`)]);
  }
  for (const d of defects) lines.push([jira.text(`Defect ${d.issueKey} ${d.action.replace('_', ' ')} (${d.reqId} · ${d.variantId}).`)]);
  if (verdicts.some((v) => v.disagrees)) lines.push([jira.strong('Note: '), jira.text("the runner's own verdict disagrees with the app's on at least one variant.")]);
  await jira.addComment(eventIssue, lines);

  // Lifecycle: everything passing with the latest controller → Done; anything failing → In Progress.
  let eventStatus = null;
  if (summary.status === 'pass') eventStatus = await jira.transitionToCategory(eventIssue, 'done');
  if (summary.status === 'fail') eventStatus = await jira.transitionToCategory(eventIssue, 'indeterminate');
  let drive = null;
  try {
    drive = await syncDriveStatus(session);
  } catch (err) {
    console.warn(`drive status for ${session}: ${err.message}`);
  }
  return { ok: true, runId: run.runId, verdicts: verdicts.map(({ reqId, variantId, status }) => ({ reqId, variantId, status })), defects, eventStatus, drive };
}

// ---------- runs waiting to be loaded: bundled (for judges) and uploaded (web trigger) ----------
//   up:simruns          [runId, ...]   runs staged by the web trigger
//   up:simrun:<runId>   the staged run (validated on arrival, evaluated again when loaded)
export async function stageRun(run) {
  await kvs.set(`up:simrun:${run.runId}`, run);
  const index = (await kvs.get('up:simruns')) || [];
  if (!index.includes(run.runId)) await kvs.set('up:simruns', [...index, run.runId]);
  return { ok: true, runId: run.runId, staged: true, next: 'Load it from the Initiative Vision page of the Jira project.' };
}

export async function deleteStagedRun(runId) {
  const index = (await kvs.get('up:simruns')) || [];
  if (!index.includes(runId)) return { deleted: false };
  await kvs.delete(`up:simrun:${runId}`);
  await kvs.set('up:simruns', index.filter((r) => r !== runId));
  return { deleted: true };
}

async function findRun(runId) {
  const bundled = (recorded.runs || []).find((r) => r.runId === runId);
  if (bundled) return bundled;
  return kvs.get(`up:simrun:${runId}`);
}

/** Every run that can be loaded, bundled first, with whether it is loaded already. */
export async function recordedRuns() {
  const list = [...(recorded.runs || []).map((r) => ({ run: r, origin: 'bundled' }))];
  for (const runId of (await kvs.get('up:simruns')) || []) {
    const run = await kvs.get(`up:simrun:${runId}`);
    if (run) list.push({ run, origin: 'uploaded' });
  }
  const out = [];
  for (const { run: r, origin } of list) {
    out.push({
      runId: r.runId,
      origin,
      version: r.controller.version,
      provenance: r.provenance,
      eventId: r.scenario.eventId,
      session: r.scenario.session,
      variants: r.variants.length,
      ingested: Boolean(await store.getSimRun(r.runId)),
    });
  }
  return { note: recorded.note, runs: out };
}

export async function ingestRecordedRun({ runId, projectKey, panelKey }) {
  const run = await findRun(runId);
  if (!run) throw new Error(`No run ${runId}.`);
  return ingestRun(run, { projectKey, panelKey });
}

// ---------- reading, for the panels ----------

/** Per requirement: the event's simulation cells (variants), for the requirement matrix. */
export async function simCellsFor(session, eventId, reqId) {
  const summary = await store.getSimSummary(session, eventId);
  const cells = Object.values(summary?.cells || {}).filter((c) => c.reqId === reqId);
  const status = overall(Object.fromEntries(cells.map((c) => [c.variantId, c])));
  return { status, cells, latestVersion: summary?.latestVersion || null, label: summary?.label || null };
}

/** The simulation section of an event panel: summary cells plus traces of the latest runs. */
export async function eventSimulation(prop) {
  const summary = await store.getSimSummary(prop.session, prop.eventId);
  if (!summary) return null;
  const cells = Object.values(summary.cells).sort((a, b) => a.reqId.localeCompare(b.reqId) || a.variantId.localeCompare(b.variantId));
  // Speed traces of each variant, from the run each cell came from.
  const traces = [];
  for (const runId of [...new Set(cells.map((c) => c.runId))]) {
    const run = await store.getSimRun(runId);
    for (const v of run?.variants || []) {
      if (!cells.some((c) => c.runId === runId && c.variantId === v.id) || !v.trace?.t_s) continue;
      traces.push({ variantId: v.id, version: run.controller.version, t_s: v.trace.t_s, speed_mph: v.trace.speed_mph, gap_m: v.trace.gap_m });
    }
  }
  // A human changed the label after these runs: the results describe a different scenario.
  const stale = Boolean(summary.label && !sameLabel(summary.label, prop.label));
  return { status: summary.status, latestVersion: summary.latestVersion, runs: summary.runs, cells, traces, stale };
}

/** The panel on a Defect issue: what failed, the history of that requirement × event × variant, the traces. */
export async function defectPanel(issueKey, prop) {
  const summary = await store.getSimSummary(prop.session, prop.eventId);
  const history = [];
  for (const r of summary?.runs || []) {
    const run = await store.getSimRun(r.runId);
    const verdict = run?.verdicts?.find((v) => v.reqId === prop.reqId && v.variantId === prop.variantId);
    const variant = run?.variants?.find((v) => v.id === prop.variantId);
    if (!verdict) continue;
    history.push({
      runId: r.runId, version: r.version, createdAt: r.createdAt, provenance: r.provenance,
      status: verdict.status, criteria: verdict.criteria,
      trace: variant?.trace?.t_s ? { t_s: variant.trace.t_s, speed_mph: variant.trace.speed_mph, gap_m: variant.trace.gap_m } : null,
    });
  }
  history.sort((a, b) => compareVersions(a.version, b.version));
  const known = await store.getDefect(projectOf(issueKey), prop.reqId, prop.session, prop.eventId, prop.variantId);
  return {
    reqId: prop.reqId,
    title: requirementById(prop.reqId)?.title || '',
    eventId: prop.eventId,
    eventIssue: prop.eventIssue,
    reqIssue: prop.reqIssue,
    variantId: prop.variantId,
    controller: prop.controller,
    openedVersion: prop.openedVersion,
    status: known?.status || 'open',
    resolvedVersion: known?.resolvedVersion || null,
    history,
  };
}
