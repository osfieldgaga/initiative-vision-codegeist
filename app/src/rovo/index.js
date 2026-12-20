// Rovo actions for the "Drive analyst" agent.
//
// The agent chats on Atlassian's model (Rovo); these actions are its tools. They answer from what Jira and
// app storage already hold: the recorded Nemotron verdicts and vision answers, the CAN windows, the human
// labels, the requirement checks and the simulation results. No egress, except look-at-frames, which asks
// Nemotron VL live (Nebius Token Factory) under the app's daily call cap.
//
// Every action returns plain JSON with the identifiers (issue key, t_s, CAN row, frame file) the agent must
// quote, so an engineer can trace every statement back to the data.
import { getDriveMeta, getUploadEvent, listDrives } from '../drives';
import * as jira from '../lib/jira';
import * as store from '../lib/store';
import { EVENT_TYPES, eventTitle } from '../lib/vocab';
import { REQUIREMENTS } from '../lib/requirements';
import { driveProgress, eventStage } from '../lifecycle';
import { askFrames } from '../nemotron';
import { canReview, getRun, startRun } from '../agent/run';
import { eventRequirements, requirementPanel } from '../requirements';
import { eventSimulation } from '../sim';

const MAX_WINDOW_S = 60;   // same limits as the Nebius agent's get_window tool
const MAX_ROWS = 120;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;

const fail = (error) => ({ error });

// ---------- helpers ----------

/** The drive a question is about: the given session, else the most recently imported drive. */
async function pickDrive(session) {
  if (session) return (await getDriveMeta(session)) ? session : null;
  const drives = await listDrives();
  let best = null;
  for (const d of drives) {
    const rec = await store.getDrive(d.session);
    if (rec && (!best || rec.importedAt > best.importedAt)) best = { session: d.session, importedAt: rec.importedAt };
  }
  return best?.session || drives[0]?.session || null;
}

/** Evidence of one event: imported (app storage) or still staged from an upload. */
async function evidenceOf(session, eventId) {
  return (await store.getEvidence(session, eventId)) || (await getUploadEvent(session, eventId));
}

async function eventProp(issueKey) {
  if (!ISSUE_KEY.test(issueKey || '')) return null;
  const prop = await jira.getProperty(issueKey);
  return prop?.kind === 'event' ? prop : null;
}

// ---------- stored data (no egress) ----------

/**
 * search-events: drive events matching filters, through the JQL index on the issue property.
 * Every filter value is checked against a closed vocabulary before it goes into JQL.
 */
export async function searchEvents(payload) {
  const clauses = ['ivKind = event'];
  const enumFilter = (field, value, allowed) => {
    if (value === undefined || value === null || value === '') return null;
    const v = String(value).toLowerCase();
    if (!allowed.includes(v)) return `${field} must be one of ${allowed.join(', ')}`;
    clauses.push(`${field === 'type' ? 'ivLabelType' : field} = "${v}"`);
    return null;
  };
  const errors = [
    enumFilter('type', payload?.type, Object.keys(EVENT_TYPES)),
    enumFilter('ivLabelDetail', payload?.detail, ['full_stop', 'rolling_stop', 'no_stop', 'blinker', 'late_blinker', 'no_blinker']),
    enumFilter('ivReview', payload?.review, ['pending', 'confirmed', 'corrected', 'rejected']),
    enumFilter('ivAgentVerdict', payload?.agentVerdict, ['confirmed', 'corrected', 'rejected', 'unverified']),
    enumFilter('ivSim', payload?.simulation, ['pass', 'fail', 'unknown']),
  ].filter(Boolean);
  if (payload?.agentType) errors.push(...[enumFilter('ivAgentType', payload.agentType, Object.keys(EVENT_TYPES))].filter(Boolean));
  if (errors.length) return fail(errors.join('; '));
  // "type" filters on the human label once there is one; events not reviewed yet (pending) have none, so for
  // them the agent's type counts. Applied whatever the review filter: "pending stop signs" must find them.
  if (payload?.type) {
    const i = clauses.findIndex((c) => c.startsWith('ivLabelType'));
    const t = String(payload.type).toLowerCase();
    clauses[i] = `(ivLabelType = "${t}" OR (ivLabelType IS EMPTY AND ivAgentType = "${t}"))`;
  }
  for (const [name, op] of [['tFrom', '>='], ['tTo', '<=']]) {
    if (payload?.[name] !== undefined && payload?.[name] !== null && payload?.[name] !== '') {
      const v = Number(payload[name]);
      if (!Number.isFinite(v)) return fail(`${name} must be a number of seconds`);
      clauses.push(`ivTStart ${op} ${v}`);
    }
  }
  const limit = Math.min(Math.max(Number(payload?.limit) || 25, 1), 50);
  const issues = await jira.searchIssues(`${clauses.join(' AND ')} ORDER BY ivTStart ASC`, ['summary', 'status'], [jira.PROPERTY_KEY], limit);
  return {
    jql: clauses.join(' AND '),
    count: issues.length,
    events: issues.map((i) => {
      const p = i.properties?.[jira.PROPERTY_KEY] || {};
      return {
        issueKey: i.key,
        eventId: p.eventId,
        session: p.session,
        t_start: p.tStart,
        t_end: p.tEnd,
        agent: p.agent ? `${p.agent.verdict}: ${eventTitle({ ...p.agent, t_start: p.tStart })}` : null,
        review: p.review?.state || 'pending',
        label: p.label ? eventTitle({ ...p.label, t_start: p.tStart }) : null,
        simulation: p.sim?.status || null,
        stage: eventStage(p),
        status: i.fields.status?.name,
      };
    }),
  };
}

/**
 * get-window: the fused CAN rows (about 3 per second) between t0 and t1 seconds into a drive.
 * Packs keep the CAN around each event (±5 s), not the whole drive, so gaps are reported.
 */
export async function getWindow(payload) {
  const t0 = Number(payload?.t0);
  const t1 = Number(payload?.t1);
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0) return fail('t0 and t1 must be numbers with t0 <= t1 (seconds from drive start).');
  if (t1 - t0 > MAX_WINDOW_S) return fail(`ask for at most ${MAX_WINDOW_S} s at a time`);
  const session = await pickDrive(payload?.session);
  if (!session) return fail('No drive found. Import a drive first, or pass a session.');
  const meta = await getDriveMeta(session);
  const bySeq = new Map();
  for (const id of meta.eventIds) {
    const ev = await evidenceOf(session, id);
    if (!ev?.can_window || ev.t_end + 6 < t0 || ev.t_start - 6 > t1) continue;
    for (const r of ev.can_window) if (r.t_s >= t0 && r.t_s <= t1) bySeq.set(r.seq, r);
  }
  let rows = [...bySeq.values()].sort((a, b) => a.t_s - b.t_s);
  const thinned = rows.length > MAX_ROWS;
  if (thinned) rows = rows.filter((_, i) => i % Math.ceil(rows.length / MAX_ROWS) === 0);
  return {
    session,
    note: rows.length ? (thinned ? `thinned to ${rows.length} rows` : undefined)
      : `No CAN data stored for ${t0}–${t1} s (only the windows around candidate events are kept).`,
    units: { mph: 'miles per hour', steer_deg: 'steering wheel angle, + left / - right' },
    columns: ['t_s', 'seq', 'mph', 'brake', 'blinker', 'standstill', 'steer_deg', 'can_row'],
    rows: rows.map((r) => [r.t_s, r.seq, r.mph, r.brake, r.blinker, r.standstill, r.steer_deg, r.can_row]),
  };
}

/** event-evidence: everything recorded about one event issue (no images). */
export async function eventEvidence(payload) {
  const issueKey = String(payload?.issueKey || '').toUpperCase();
  const prop = await eventProp(issueKey);
  if (!prop) return fail(`${issueKey || 'issueKey'} is not a drive event issue (e.g. SCRUM-28).`);
  const ev = await evidenceOf(prop.session, prop.eventId);
  if (!ev) return fail(`No evidence stored for ${prop.eventId}.`);
  const sim = await eventSimulation(prop);
  return {
    issueKey,
    eventId: prop.eventId,
    session: prop.session,
    t_start: prop.tStart,
    t_end: prop.tEnd,
    stage: eventStage(prop),
    agent: { verdict: ev.verdict, validation: ev.validation, said: eventTitle({ ...prop.agent, t_start: prop.tStart }), reason: ev.reason },
    rule: ev.candidate?.rule,
    claims: (ev.claims || []).map((c) => ({ field: c.field, value: c.value, t_s: c.t_s, frame: c.frame, can_row: c.can_row })),
    vision_checks: (ev.frames_checked || []).map((f) => ({ frames: f.seqs, question: f.question, answer: f.answer })),
    human: { review: prop.review?.state || 'pending', label: prop.label ? eventTitle({ ...prop.label, t_start: prop.tStart }) : null, note: prop.review?.note || null },
    requirements: (await eventRequirements(issueKey, prop, ev)).map((r) => ({
      reqId: r.reqId, issueKey: r.issueKey, real_drive: r.status,
      criteria: r.results.map((c) => ({ text: c.text, status: c.status, detail: c.detail, can_row: c.canRow || null })),
    })),
    simulation: sim ? {
      status: sim.status, controller: sim.latestVersion, stale: sim.stale,
      variants: sim.cells.map((c) => ({ reqId: c.reqId, variant: c.variantId, status: c.status, provenance: c.provenance, defect: c.defect,
        metrics: Object.fromEntries(c.criteria.map((k) => [k.metric, k.value])) })),
    } : null,
    key_frames: ev.frames.map((f) => ({ seq: f.seq, file: f.file, t_s: f.t_s })),
    live_agent_run: liveRunSummary(await getRun(prop.session, prop.eventId)),
  };
}

/** The latest live agent run of an event, in the shape the Rovo agent reads. */
function liveRunSummary(run) {
  if (!run) return null;
  const r = run.result;
  return {
    status: run.status, queued_at: run.queuedAt, finished_at: run.finishedAt || null, turn: run.turn, nemotron_calls: run.calls,
    error: run.error || null,
    result: r ? {
      verdict: r.verdict, said: r.verdict === 'unverified' ? null : eventTitle({ ...r, t_start: Number(r.t_start) }),
      validation: r.validation, reason: r.reason, turns: r.turns || null,
      claims: (r.claims || []).map((c) => ({ field: c.field, value: c.value, t_s: c.t_s, frame: c.frame, can_row: c.can_row })),
      vision_checks: (r.frames_checked || []).map((f) => ({ frames: f.seqs, question: f.question, answer: f.answer })),
    } : null,
    recorded_run: run.recorded || null,
    same_as_recorded: run.status === 'done' ? Boolean(run.sameAsRecorded) : null,
  };
}

/**
 * review-candidate: run the Nemotron review agent on one event again, live (an async job, a few minutes),
 * or report the latest run. start=false only reads. Never changes the issue or the human label.
 */
export async function reviewCandidate(payload, context) {
  const issueKey = String(payload?.issueKey || '').toUpperCase();
  const prop = await eventProp(issueKey);
  if (!prop) return fail(`${issueKey || 'issueKey'} is not a drive event issue (e.g. SCRUM-28).`);
  const start = !(payload?.start === false || String(payload?.start).toLowerCase() === 'false');
  let run = await getRun(prop.session, prop.eventId);
  const busy = run && ['queued', 'running'].includes(run.status);
  if (start && !busy) {
    const can = canReview(prop.session, prop.eventId);
    if (!can.ok) return fail(can.why);
    try {
      run = await startRun({ session: prop.session, eventId: prop.eventId, accountId: context?.principal?.accountId });
    } catch (err) {
      return fail(err.message);
    }
  }
  return {
    issueKey, eventId: prop.eventId,
    live_agent_run: liveRunSummary(run),
    note: run && ['queued', 'running'].includes(run.status)
      ? 'The review runs in the background (usually 1-3 minutes). Call review-candidate again with start=false to read the result.'
      : 'A live run never changes the issue; the recorded agent verdict and the human label stay as they are.',
  };
}

/** requirement-status: a requirement's verification matrix (real drive + simulation). */
export async function requirementStatus(payload) {
  const want = String(payload?.requirement || '').toUpperCase();
  let issueKey = ISSUE_KEY.test(want) ? want : null;
  if (!issueKey) {
    const req = REQUIREMENTS.find((r) => r.reqId === want);
    if (!req) return fail(`Unknown requirement. Known: ${REQUIREMENTS.map((r) => `${r.reqId} (${r.title})`).join(', ')}.`);
    const hits = await jira.searchIssues(`ivKind = requirement AND ivReqId = "${req.reqId}"`, ['summary'], [jira.PROPERTY_KEY], 1);
    if (!hits.length) return fail(`${req.reqId} has no requirement issue yet; create it from the project's Initiative Vision page.`);
    issueKey = hits[0].key;
  }
  const prop = await jira.getProperty(issueKey);
  if (prop?.kind !== 'requirement') return fail(`${issueKey} is not a requirement issue.`);
  const d = await requirementPanel(issueKey, prop);
  return {
    issueKey,
    reqId: d.reqId,
    title: d.title,
    text: d.text,
    criteria: d.criteria.map((c) => ({ text: c.text, threshold: `${c.metric} ${c.threshold}`, checked_on: c.where })),
    real_drive: d.counts,
    simulation: d.simCounts,
    events: d.rows.map((r) => ({
      issueKey: r.key, t_start: r.tStart, real_drive: r.status,
      evidence: r.results.filter((c) => c.status !== 'sim').map((c) => c.detail).join('; '),
      simulation: r.sim ? `${r.sim.status} (controller ${r.sim.latestVersion})` : 'not run',
    })),
  };
}

/** drive-summary: every drive and how far its review and simulation have come. */
export async function driveSummary(payload) {
  const drives = await listDrives();
  const want = payload?.session ? drives.filter((d) => d.session === payload.session) : drives;
  if (!want.length) return fail(`Unknown session ${payload.session}.`);
  const out = [];
  for (const d of want) {
    const rec = await store.getDrive(d.session);
    out.push({
      session: d.session,
      origin: d.origin,
      events: d.eventIds.length,
      duration_s: d.drive?.duration_s || null,
      imported: Boolean(rec),
      epic: rec?.epicKey || null,
      progress: rec ? (await driveProgress(d.session))?.counts : null,
      closed: Boolean(rec?.closedAt),
      report: rec?.reportUrl || null,
    });
  }
  return { drives: out };
}

// ---------- live (egress to Nebius, capped) ----------

/** look-at-frames: ask Nemotron VL a question about an event's key frames, live. */
export async function lookAtFrames(payload) {
  const issueKey = String(payload?.issueKey || '').toUpperCase();
  const question = String(payload?.question || '').trim();
  if (question.length < 5 || question.length > 300) return fail('Ask a question of 5–300 characters about the frames.');
  const prop = await eventProp(issueKey);
  if (!prop) return fail(`${issueKey || 'issueKey'} is not a drive event issue.`);
  const ev = await evidenceOf(prop.session, prop.eventId);
  const frames = [];
  for (const f of ev?.frames || []) {
    const dataUri = await store.getFrame(prop.session, f.seq);
    if (dataUri) frames.push({ ...f, data_uri: dataUri });
  }
  if (!frames.length) return fail(`No key frames stored for ${prop.eventId}.`);
  try {
    const started = Date.now();
    const r = await askFrames(frames.slice(0, 4), question);
    return {
      issueKey, question, answer: r.content, model: r.model,
      frames: frames.slice(0, 4).map((f) => ({ seq: f.seq, file: f.file, t_s: f.t_s })),
      seconds: (Date.now() - started) / 1000,
      note: 'Live answer from Nemotron VL; frames are privacy copies (faces and plates blurred).',
    };
  } catch (err) {
    return fail(err.message);
  }
}
