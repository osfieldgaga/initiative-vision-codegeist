// The simulation-results contract (docs/sim-results-contract.md): validation of a run and the app's own
// pass/fail evaluation. Pure functions, no Forge APIs, so they can be unit-tested with plain Node.
//
// The app never trusts the runner's verdict: every pass/fail is recomputed from the variant's metrics with
// the criteria of the requirement (lib/requirements.js). The runner's own verdict is kept for comparison.
import { compare, requirementsFor, thresholdText } from './requirements';

export const SCHEMA = 'initiative-vision/sim-run/1';
export const MAX_RUN_BYTES = 200 * 1024;
const MAX_TRACE_POINTS = 300;

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/** Compare two "MAJOR.MINOR.PATCH" versions: negative, 0 or positive. */
export function compareVersions(a, b) {
  const pa = SEMVER.exec(a).slice(1).map(Number);
  const pb = SEMVER.exec(b).slice(1).map(Number);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

/** Returns a list of problems; an empty list means the run has the right shape. */
export function validateRun(run) {
  const errors = [];
  const need = (cond, msg) => { if (!cond) errors.push(msg); };
  if (!isObj(run)) return ['the run must be a JSON object'];

  need(run.schema === SCHEMA, `schema must be "${SCHEMA}"`);
  need(typeof run.runId === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(run.runId), 'runId: 1–80 characters [A-Za-z0-9._-]');
  need(typeof run.createdAt === 'string' && !Number.isNaN(Date.parse(run.createdAt)), 'createdAt: an ISO 8601 date');
  need(['matlab', 'fixture'].includes(run.provenance), 'provenance: "matlab" or "fixture"');
  need(isObj(run.controller) && typeof run.controller.name === 'string' && run.controller.name.length > 0,
    'controller.name is required');
  need(isObj(run.controller) && SEMVER.test(run.controller.version || ''), 'controller.version: MAJOR.MINOR.PATCH');

  const sc = run.scenario;
  need(isObj(sc), 'scenario is required');
  if (isObj(sc)) {
    need(typeof sc.session === 'string' && /^[\w-]{1,80}$/.test(sc.session), 'scenario.session is required');
    need(typeof sc.eventId === 'string' && /^[\w-]{1,40}$/.test(sc.eventId), 'scenario.eventId is required');
    need(isObj(sc.label) && typeof sc.label.type === 'string', 'scenario.label {type, detail, side} is required');
  }

  need(Array.isArray(run.variants) && run.variants.length > 0, 'variants: at least one');
  const seen = new Set();
  (Array.isArray(run.variants) ? run.variants : []).forEach((v, i) => {
    const at = `variants[${i}]`;
    if (!isObj(v)) { errors.push(`${at} must be an object`); return; }
    need(typeof v.id === 'string' && /^[a-z0-9_]{1,40}$/.test(v.id), `${at}.id: 1–40 characters [a-z0-9_]`);
    need(!seen.has(v.id), `${at}.id "${v.id}" is used twice`);
    seen.add(v.id);
    need(isObj(v.metrics) && Object.values(v.metrics).every(isNum), `${at}.metrics: numbers keyed by metric name`);
    if (v.runnerVerdicts !== undefined) {
      need(isObj(v.runnerVerdicts) && Object.values(v.runnerVerdicts).every((x) => x === 'pass' || x === 'fail'),
        `${at}.runnerVerdicts: {reqId: "pass" | "fail"}`);
    }
    if (v.trace !== undefined) {
      const arrays = isObj(v.trace) ? Object.values(v.trace) : [];
      const n = arrays[0]?.length;
      need(arrays.length > 0 && arrays.every((a) => Array.isArray(a) && a.length === n && a.every(isNum)),
        `${at}.trace: equal-length arrays of numbers`);
      need(!n || n <= MAX_TRACE_POINTS, `${at}.trace: at most ${MAX_TRACE_POINTS} points`);
    }
  });

  const bytes = JSON.stringify(run).length;
  need(bytes <= MAX_RUN_BYTES, `the run is ${Math.round(bytes / 1024)} KB, the limit is ${MAX_RUN_BYTES / 1024} KB`);
  return errors;
}

/**
 * The app's verdicts for one run: for every requirement the scenario's label tests, every variant is checked
 * on the criteria that are verified in simulation. Returns
 *   [{ reqId, variantId, status: 'pass'|'fail'|'unknown', criteria: [{id, text, metric, threshold, value,
 *      status}], runnerVerdict, disagrees }]
 * Requirements with no simulation criteria (e.g. REQ-TURN-01, real drive only) are skipped.
 */
export function evaluateRun(run) {
  const out = [];
  for (const req of requirementsFor(run.scenario.label)) {
    const simCriteria = req.criteria.filter((c) => c.where.includes('sim'));
    if (!simCriteria.length) continue;
    for (const v of run.variants) {
      const criteria = simCriteria.map((c) => {
        const value = v.metrics[c.metric];
        const status = value === undefined ? 'unknown' : compare(c, value) ? 'pass' : 'fail';
        return { id: c.id, text: c.text, metric: c.metric, threshold: thresholdText(c), value: value ?? null, status };
      });
      const status = criteria.some((c) => c.status === 'fail') ? 'fail'
        : criteria.some((c) => c.status === 'unknown') ? 'unknown' : 'pass';
      const runnerVerdict = v.runnerVerdicts?.[req.reqId] || null;
      out.push({
        reqId: req.reqId,
        variantId: v.id,
        status,
        criteria,
        runnerVerdict,
        disagrees: Boolean(runnerVerdict && runnerVerdict !== status),
      });
    }
  }
  return out;
}

/** The label the run was built from must equal the event's current human label. */
export const sameLabel = (a, b) =>
  (a?.type || '') === (b?.type || '') && (a?.detail || '') === (b?.detail || '') && (a?.side || '') === (b?.side || '');
