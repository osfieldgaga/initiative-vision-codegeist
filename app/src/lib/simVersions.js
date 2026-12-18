// The controller-version report for simulated drives: pure functions, no Forge APIs, so they can be
// unit-tested with plain Node (test/sim-versions.test.mjs).
//
// Each simulated drive is one scenario driven by one controller version (sim/matlab/run_scenario.m). Two
// separate questions are answered for it:
//   controller  did the controller meet the requirement? Recomputed by the app from the drive's metrics
//               with the requirement's simulation criteria (lib/requirements.js), never taken from the runner.
//   perception  did the camera pipeline see what the scenario put there? The scenario's ground truth is
//               matched against the drive's events (agent type, or the human label once reviewed).
// Keeping them apart is the point: "the car didn't stop" is a controls defect, "the pipeline didn't see the
// sign" is a perception defect, and a human-confirmed event is what makes either one believable.
import { compare, requirementsFor, thresholdText } from './requirements.js';

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
export function compareVersions(a, b) {
  const ma = SEMVER.exec(a || '');
  const mb = SEMVER.exec(b || '');
  if (!ma || !mb) return String(a || '').localeCompare(String(b || '')); // never throw on a malformed version
  const pa = ma.slice(1).map(Number);
  const pb = mb.slice(1).map(Number);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

const MATCH_PAD_S = 1.0; // an event may start or end a little outside the truth interval

/**
 * The controller's verdict per requirement the scenario tests, from the drive's metrics.
 * Returns [{ reqId, status: 'pass'|'fail'|'unknown', criteria: [{ id, text, metric, threshold, value, status }] }].
 */
export function controllerVerdicts(sim) {
  const types = [...new Set((sim.truth || []).map((t) => t.type))];
  const out = [];
  for (const type of types) {
    for (const req of requirementsFor({ type })) {
      const simCriteria = req.criteria.filter((c) => c.where.includes('sim'));
      if (!simCriteria.length || out.some((o) => o.reqId === req.reqId)) continue;
      const criteria = simCriteria.map((c) => {
        const value = sim.metrics?.[c.metric];
        const known = typeof value === 'number' && Number.isFinite(value);
        return {
          id: c.id, text: c.text, metric: c.metric, threshold: thresholdText(c),
          value: known ? value : null, status: known ? (compare(c, value) ? 'pass' : 'fail') : 'unknown',
        };
      });
      const status = criteria.some((c) => c.status === 'fail') ? 'fail'
        : criteria.some((c) => c.status === 'unknown') ? 'unknown' : 'pass';
      out.push({ reqId: req.reqId, status, criteria });
    }
  }
  return out;
}

const overlaps = (ev, t) => ev.tStart <= t.t_end + MATCH_PAD_S && ev.tEnd >= t.t_start - MATCH_PAD_S;

/** The type an event counts as: the human's label once reviewed, else the agent's. */
const eventType = (ev) => (ev.review === 'confirmed' || ev.review === 'corrected' ? ev.label?.type : ev.agentType);

/**
 * Match the scenario's ground truth against the drive's events.
 * events: [{ eventId, issueKey, tStart, tEnd, agentType, agentVerdict, review, label }]
 * Per truth event, status:
 *   confirmed  a human confirmed or corrected an event of that type at that time
 *   seen       the pipeline found it, waiting for a human
 *   disputed   the pipeline found it but a human rejected it (or relabelled it as something else)
 *   missed     no event of that type at that time: a perception failure
 * Plus extras: events a human kept that match no truth (a false alarm the human believed).
 */
export function perceptionCheck(truth, events) {
  const used = new Set();
  const items = (truth || []).map((t) => {
    const near = events.filter((ev) => overlaps(ev, t));
    const kept = near.find((ev) => (ev.review === 'confirmed' || ev.review === 'corrected') && ev.label?.type === t.type);
    if (kept) { used.add(kept.eventId); return { truth: t, status: 'confirmed', eventId: kept.eventId, issueKey: kept.issueKey }; }
    const pending = near.find((ev) => (!ev.review || ev.review === 'pending') && ev.agentType === t.type);
    if (pending) { used.add(pending.eventId); return { truth: t, status: 'seen', eventId: pending.eventId, issueKey: pending.issueKey }; }
    const other = near.find((ev) => ev.agentType === t.type);
    if (other) { used.add(other.eventId); return { truth: t, status: 'disputed', eventId: other.eventId, issueKey: other.issueKey }; }
    return { truth: t, status: 'missed', eventId: null, issueKey: null };
  });
  const extras = events
    .filter((ev) => !used.has(ev.eventId) && (ev.review === 'confirmed' || ev.review === 'corrected'))
    .map((ev) => ({ eventId: ev.eventId, issueKey: ev.issueKey, type: eventType(ev) }));
  const pendingReview = events.filter((ev) => !ev.review || ev.review === 'pending').length;
  const status = items.some((i) => i.status === 'missed' || i.status === 'disputed') || extras.length ? 'fail'
    : items.some((i) => i.status === 'seen') ? 'awaiting_review' : 'pass';
  return { status, items, extras, pendingReview };
}

/**
 * One cell per simulated drive, grouped into a scenario × version matrix per controller name.
 * drives: [{ session, epicKey, sim, events }]
 * Returns { controllers: [{ name, versions: [..], scenarios: [{ id, title, approach_mph, cells: { [version]: cell } }] }] }.
 * When the same scenario and version were imported twice, the latest import (by session id) wins.
 */
export function versionMatrix(drives) {
  const byController = new Map();
  for (const d of [...drives].sort((a, b) => a.session.localeCompare(b.session))) {
    const { controller, scenario } = d.sim;
    if (!byController.has(controller.name)) byController.set(controller.name, { versions: new Set(), scenarios: new Map() });
    const c = byController.get(controller.name);
    c.versions.add(controller.version);
    if (!c.scenarios.has(scenario.id)) c.scenarios.set(scenario.id, { id: scenario.id, title: scenario.title, approach_mph: scenario.approach_mph, cells: {} });
    c.scenarios.get(scenario.id).cells[controller.version] = {
      session: d.session,
      epicKey: d.epicKey,
      metrics: d.sim.metrics,
      controller: controllerVerdicts(d.sim),
      perception: perceptionCheck(d.sim.truth, d.events || []),
    };
  }
  return {
    controllers: [...byController.entries()].map(([name, c]) => ({
      name,
      versions: [...c.versions].sort(compareVersions),
      scenarios: [...c.scenarios.values()].sort((a, b) => a.id.localeCompare(b.id)),
    })),
  };
}

/**
 * What to do with the Defect of one requirement × scenario × controller, given the verdicts per version
 * (ascending) and the Defect known so far ({ status: 'open'|'resolved', openedVersion, lastVersion } or null).
 * Only the highest version decides:
 *   fails, no open Defect           → open (at that version)
 *   fails, open Defect, newer run   → still_failing (comment)
 *   passes, open Defect, newer run  → resolve
 *   otherwise                       → none
 */
export function defectAction(verdictsByVersion, known) {
  if (!verdictsByVersion.length) return { action: 'none' };
  const latest = verdictsByVersion[verdictsByVersion.length - 1];
  const open = known?.status === 'open' ? known : null;
  const newer = open && compareVersions(latest.version, open.lastVersion || open.openedVersion) > 0;
  if (latest.status === 'fail') {
    if (!open) {
      // A resolved Defect reopens as a new one only for a version newer than the one that resolved it.
      const judged = known?.status === 'resolved' ? (known.lastVersion || known.resolvedVersion || known.openedVersion) : null;
      if (judged && compareVersions(latest.version, judged) <= 0) return { action: 'none' };
      return { action: 'open', version: latest.version };
    }
    return newer ? { action: 'still_failing', version: latest.version } : { action: 'none' };
  }
  if (latest.status === 'pass' && newer) return { action: 'resolve', version: latest.version };
  return { action: 'none' };
}
