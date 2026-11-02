// Live agent reviews inside Forge. The review loop (loop.js) makes 2-8 Nemotron calls and can take a
// few minutes, longer than a resolver (25 s) or a Rovo action (55 s) may run, so it runs as an async
// event (the "agent-review" queue, 900 s). The panel and the Rovo agent start a run and then read its
// progress from KVS:
//
//   agentrun:<session>:<eventId>  { status: queued | running | done | failed, queuedAt, by, startedAt,
//                                   turn, calls, finishedAt, result, error, recorded }
//
// A live run never changes the issue: the recorded agent verdict and the human label stay as they are.
// It is shown next to them, so anyone can see whether today's Nemotron agrees with the recorded run.
import { Queue } from '@forge/events';
import { kvs } from '@forge/kvs';
import sampleAgent from '../data/sample-agent.json';
import * as store from '../lib/store';
import { callsToday, chatCompletion } from '../nemotron';
import { AgentData } from './data.js';
import { review } from './loop.js';

const queue = new Queue({ key: 'agent-review' });
const TOOLS = ['get_window', 'rerun_vision', 'emit_event', 'look_at_frames']; // as agent.py with VL
const MIN_CALLS_LEFT = 12; // a run takes up to 8 Super turns plus a few VL looks
const STALE_MS = 16 * 60 * 1000; // a job past its 900 s limit is gone
const CALL_TIMEOUT_MS = 150000;

let sampleData = null;
/** The agent data of a drive, or null when it has none (uploads don't carry it yet). */
export function agentData(session) {
  if (session === sampleAgent.session) {
    if (!sampleData) sampleData = new AgentData(sampleAgent);
    return sampleData;
  }
  return null;
}

const runKey = (session, eventId) => `agentrun:${session}:${eventId}`;
export const getRun = (session, eventId) => kvs.get(runKey(session, eventId));

/** Whether this event can be reviewed live, and why not. */
export function canReview(session, eventId) {
  const data = agentData(session);
  if (!data) return { ok: false, why: 'This drive has no agent data (the full timeline and CAN signals) in the app yet.' };
  if (!data.candidates.some((c) => c.id === eventId)) return { ok: false, why: `${eventId} is not a candidate of this drive.` };
  return { ok: true };
}

/** Queue a live review of one event. Returns the run record. */
export async function startRun({ session, eventId, accountId }) {
  const can = canReview(session, eventId);
  if (!can.ok) throw new Error(can.why);
  const prev = await getRun(session, eventId);
  if (prev && ['queued', 'running'].includes(prev.status) && Date.now() - Date.parse(prev.queuedAt) < STALE_MS) {
    return prev;
  }
  const budget = await callsToday();
  if (budget.left < MIN_CALLS_LEFT) {
    throw new Error(`Only ${budget.left} of today's ${budget.cap} Nemotron calls are left; a review needs up to ${MIN_CALLS_LEFT}. Try again tomorrow.`);
  }
  const evidence = await store.getEvidence(session, eventId);
  const recorded = evidence ? {
    verdict: evidence.verdict, type: evidence.type, detail: evidence.detail || '', side: evidence.side || '',
    validation: evidence.validation,
  } : null;
  const run = { status: 'queued', queuedAt: new Date().toISOString(), by: accountId || null, turn: 0, calls: 0, recorded };
  await kvs.set(runKey(session, eventId), run);
  await queue.push({ body: { session, eventId } });
  return run;
}

/** The async-event consumer: runs one review and stores the result. */
export async function consume(event) {
  const { session, eventId } = event.body || {};
  const key = runKey(session, eventId);
  const run = (await kvs.get(key)) || {};
  const save = (patch) => { Object.assign(run, patch); return kvs.set(key, run); };
  await save({ status: 'running', startedAt: new Date().toISOString(), turn: 0, calls: 0 });
  try {
    const data = agentData(session);
    const brief = data?.candidates.find((c) => c.id === eventId);
    if (!brief) throw new Error('No agent data for this event.');
    const client = {
      chat: async (body) => {
        const res = await chatCompletion(body, CALL_TIMEOUT_MS);
        run.calls += 1;
        return res;
      },
    };
    const images = { jpegDataUri: (seq) => store.getFrame(session, seq) };
    const started = Date.now();
    const result = await review(brief, data, client, images, TOOLS, (turn) => save({ turn }));
    const r = run.recorded;
    const same = r && r.verdict === result.verdict && (result.verdict === 'rejected'
      || (r.type === result.type && r.detail === (result.detail || '') && r.side === (result.side || '')));
    await save({
      status: 'done', finishedAt: new Date().toISOString(), seconds: (Date.now() - started) / 1000,
      result, sameAsRecorded: Boolean(same),
    });
  } catch (err) {
    console.error(`agent review ${session} ${eventId}: ${err.message}`);
    await save({ status: 'failed', finishedAt: new Date().toISOString(), error: err.message });
  }
}
