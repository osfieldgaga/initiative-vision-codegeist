// The drive lifecycle: when is an event done, and when does the drive's epic close.
//
// An event is RESOLVED when
//   - a human rejected it (a false-alarm label), or
//   - a human confirmed or corrected it and
//       - no requirement checked in simulation applies to its type (the label and the real-drive checks are
//         all there is: turns, curves, lane departures, other stops), or
//       - its closed-loop simulation passes with the latest controller (ivSim = pass).
// The drive's epic closes (Done) when every event is resolved, with a summary comment, and reopens
// (In Progress) if an event becomes unresolved again (a review is reopened, a newer run fails).
import * as jira from './lib/jira';
import * as store from './lib/store';
import { requirementsFor } from './lib/requirements';

/** Does a simulation-tested requirement apply to this label? Then the event waits for simulation. */
export const needsSimulation = (label) =>
  requirementsFor(label).some((r) => r.criteria.some((c) => c.where.includes('sim')));

/** Status category an event moves to after a review decision. */
export function statusAfterReview(state, label) {
  if (state === 'rejected') return 'done';
  if (state === 'pending') return 'new';
  return needsSimulation(label) ? 'indeterminate' : 'done';
}

/** 'resolved' | 'waiting_review' | 'waiting_simulation' | 'failing_simulation' */
export function eventStage(prop) {
  const state = prop?.review?.state || 'pending';
  if (state === 'rejected') return 'resolved';
  if (state !== 'confirmed' && state !== 'corrected') return 'waiting_review';
  if (!needsSimulation(prop.label)) return 'resolved';
  if (prop.sim?.status === 'pass') return 'resolved';
  if (prop.sim?.status === 'fail') return 'failing_simulation';
  return 'waiting_simulation';
}

/** The event issues of a drive with their properties (in batches of 100 keys). */
export async function driveEvents(session, drive) {
  const keys = [];
  for (const id of drive.eventIds || []) {
    const k = await store.getIssueKey(session, id);
    if (k) keys.push(k);
  }
  const out = [];
  for (let i = 0; i < keys.length; i += 100) {
    const batch = keys.slice(i, i + 100);
    out.push(...(await jira.searchIssues(`issuekey in (${batch.join(',')})`, ['summary', 'status'], [jira.PROPERTY_KEY], 100)));
  }
  return out;
}

/** Counts per stage for a drive, e.g. { resolved: 30, waiting_review: 5, ... , total: 37 }. */
export async function driveProgress(session) {
  const drive = await store.getDrive(session);
  if (!drive) return null;
  const events = await driveEvents(session, drive);
  const counts = { total: events.length };
  for (const e of events) {
    const stage = eventStage(e.properties?.[jira.PROPERTY_KEY]);
    counts[stage] = (counts[stage] || 0) + 1;
  }
  return { epicKey: drive.epicKey, counts, closed: Boolean(drive.closedAt) };
}

/**
 * Close or reopen the drive's epic to match its events. Called after every review decision and every
 * simulation run. Non-fatal for the caller. Returns what it did: 'closed' | 'reopened' | null.
 */
export async function syncDriveStatus(session) {
  const drive = await store.getDrive(session);
  if (!drive?.epicKey) return null;
  const progress = await driveProgress(session);
  const { counts } = progress;
  const allResolved = counts.total > 0 && counts.resolved === counts.total && counts.total === (drive.eventIds || []).length;

  if (allResolved && !drive.closedAt) {
    const events = await driveEvents(session, drive);
    const by = (state) => events.filter((e) => e.properties?.[jira.PROPERTY_KEY]?.review?.state === state).length;
    const simPassed = events.filter((e) => e.properties?.[jira.PROPERTY_KEY]?.sim?.status === 'pass').length;
    await jira.addComment(drive.epicKey, [
      [jira.strong('Drive resolved. '), jira.text(`All ${counts.total} events have a human decision and every scenario that needs simulation passes.`)],
      [jira.text(`Confirmed ${by('confirmed')} · corrected ${by('corrected')} · rejected as false alarms ${by('rejected')} · simulation passed ${simPassed}.`)],
    ]);
    await jira.transitionToCategory(drive.epicKey, 'done');
    await store.setDrive(session, { ...drive, closedAt: new Date().toISOString() });
    return 'closed';
  }
  if (!allResolved && drive.closedAt) {
    const open = counts.total - (counts.resolved || 0);
    await jira.addComment(drive.epicKey, [[jira.strong('Drive reopened. '), jira.text(`${open} event${open === 1 ? ' is' : 's are'} no longer resolved (a review was reopened or a newer simulation run fails).`)]]);
    await jira.transitionToCategory(drive.epicKey, 'indeterminate');
    await store.setDrive(session, { ...drive, closedAt: null });
    return 'reopened';
  }
  // Not closed, not finished: keep the epic In Progress once any event has a decision.
  if (!drive.closedAt && (counts.resolved || 0) + (counts.waiting_simulation || 0) + (counts.failing_simulation || 0) > 0) {
    await jira.transitionToCategory(drive.epicKey, 'indeterminate');
  }
  return null;
}
