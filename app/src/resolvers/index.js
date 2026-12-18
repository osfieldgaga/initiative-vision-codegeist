import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import * as jira from '../lib/jira';
import * as store from '../lib/store';
import { checkCombination, eventTitle } from '../lib/vocab';
import { askFrames, callsToday } from '../nemotron';
import { canReview, getRun, startRun } from '../agent/run';
import { finishUpdate, importDrive, importEvent, importStatus, listDriveStatus } from '../import';
import {
  eventRequirements, requirementPanel, requirementsOverview, seedRequirements, syncRequirementLinks,
} from '../requirements';
import { driveProgress, eventStage, statusAfterReview, syncDriveStatus } from '../lifecycle';
import { listSpaces, publishReport } from '../report';
import * as rovoTools from '../rovo';
import { defectPanel, eventSimulation, ingestRecordedRun, recordedRuns } from '../sim';
import { simDriveVerdict, syncSimDefects, truthFor, versionReport } from '../simVersions';

const resolver = new Resolver();

// ---------- reading ----------

/** Event evidence with its key frames (data URIs from app storage). */
async function loadEvent(prop) {
  const evidence = await store.getEvidence(prop.session, prop.eventId);
  if (!evidence) return null;
  const [frames, clipPreview] = await Promise.all([
    Promise.all(evidence.frames.map(async (f) => ({ ...f, data_uri: await store.getFrame(prop.session, f.seq) }))),
    evidence.clip ? store.getClip(prop.session, prop.eventId) : null,
  ]);
  return { ...evidence, frames, clip: evidence.clip ? { ...evidence.clip, preview: clipPreview } : null };
}

/** The drive epic's children with their review state, for the drive overview. */
async function driveOverview(epicKey) {
  const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jql: `parent = ${epicKey} ORDER BY created ASC`,
      fields: ['summary', 'status'],
      properties: [jira.PROPERTY_KEY],
      maxResults: 100,
    }),
  });
  if (!res.ok) throw new Error(`Search failed (${res.status}).`);
  const { issues = [] } = await res.json();
  return issues.map((i) => {
    const p = i.properties?.[jira.PROPERTY_KEY] || {};
    return {
      key: i.key,
      summary: i.fields.summary,
      status: i.fields.status?.name,
      eventId: p.eventId,
      tStart: p.tStart,
      agentVerdict: p.agent?.verdict,
      review: p.review?.state || 'pending',
    };
  });
}

/** Everything the issue panel needs, for the issue it is shown on. */
resolver.define('getPanel', async ({ context }) => {
  const issueKey = context.extension.issue.key;
  const prop = await jira.getProperty(issueKey);
  if (!prop) return { kind: 'none' };
  if (prop.kind === 'drive') {
    return { kind: 'drive', session: prop.session, events: await driveOverview(issueKey), progress: await driveProgress(prop.session) };
  }
  if (prop.kind === 'requirement') return { kind: 'requirement', issueKey, ...(await requirementPanel(issueKey, prop)) };
  if (prop.kind === 'defect') return { kind: 'defect', issueKey, ...(await defectPanel(issueKey, prop)) };
  if (prop.kind === 'sim-defect') return { kind: 'sim-defect', issueKey, prop };
  const event = await loadEvent(prop);
  if (!event) return { kind: 'error', error: `No evidence stored for ${prop.eventId}. Re-import the drive.` };
  // Requirements this event tests (only once a human has confirmed or corrected it), checked on the drive.
  const requirements = await eventRequirements(issueKey, prop, event);
  const simulation = await eventSimulation(prop);
  const truth = await truthFor(prop);
  const liveRun = await getRun(prop.session, prop.eventId);
  return {
    kind: 'event', issueKey, prop, event, requirements, simulation, truth, stage: eventStage(prop),
    agentRun: { can: canReview(prop.session, prop.eventId), run: liveRun || null },
  };
});

// ---------- live agent review (async job, src/agent/run.js) ----------

resolver.define('startAgentReview', async ({ context }) => {
  const prop = await jira.getProperty(context.extension.issue.key);
  if (prop?.kind !== 'event') return { error: 'This issue is not a drive event.' };
  try {
    return { run: await startRun({ session: prop.session, eventId: prop.eventId, accountId: context.accountId }) };
  } catch (err) {
    return { error: err.message };
  }
});

resolver.define('agentReviewStatus', async ({ context }) => {
  const prop = await jira.getProperty(context.extension.issue.key);
  if (prop?.kind !== 'event') return { error: 'This issue is not a drive event.' };
  return { run: await getRun(prop.session, prop.eventId), budget: await callsToday() };
});

// ---------- the human decision ----------

const REVIEW_LABELS = ['iv-review-pending', 'iv-review-confirmed', 'iv-review-corrected', 'iv-review-rejected'];

/**
 * decision: 'confirm' | 'correct' | 'reject' | 'reopen'
 * correct needs corrected = { type, detail, side }. note is optional free text.
 * Writes the label to the issue property, swaps the review label, comments who decided what, and moves
 * the issue: Confirm / Correct → In Progress when a simulation-tested requirement applies (next: scenario +
 * simulation), otherwise Done; Reject → Done; Reopen → To Do. Then the drive's epic closes or reopens to match.
 */
resolver.define('review', async ({ payload, context }) => {
  const { decision, corrected, note } = payload || {};
  const issueKey = context.extension.issue.key;
  const prop = await jira.getProperty(issueKey);
  if (prop?.kind !== 'event') return { error: 'This issue is not a drive event.' };

  const state = { confirm: 'confirmed', correct: 'corrected', reject: 'rejected', reopen: 'pending' }[decision];
  if (!state) return { error: `Unknown decision "${decision}".` };
  const agent = prop.agent;
  let label = null;
  if (state === 'confirmed') label = { type: agent.type, detail: agent.detail, side: agent.side };
  if (state === 'corrected') {
    label = { type: corrected?.type, detail: corrected?.detail || '', side: corrected?.side || '' };
    try {
      checkCombination(label);
    } catch (err) {
      return { error: err.message };
    }
    if (label.type === agent.type && label.detail === agent.detail && label.side === agent.side) {
      return { error: 'The correction is identical to the agent\'s event. Use Confirm instead.' };
    }
  }

  const review = state === 'pending'
    ? { state, reopenedBy: context.accountId, at: new Date().toISOString() }
    : { state, by: context.accountId, at: new Date().toISOString(), note: note || '' };
  // A different label makes earlier simulation results describe another scenario: drop the summary flag.
  const sameAsBefore = JSON.stringify(prop.label || null) === JSON.stringify(label);
  const next = { ...prop, review, label };
  if (!sameAsBefore) delete next.sim;
  // On a simulated drive the drive itself is the simulation: the event takes the controller's verdict.
  if (state === 'confirmed' || state === 'corrected') {
    const fromDrive = await simDriveVerdict(prop.session, label);
    if (fromDrive) next.sim = fromDrive;
  }
  await jira.setProperty(issueKey, next);
  await jira.updateLabels(issueKey, [`iv-review-${state}`], REVIEW_LABELS.filter((l) => l !== `iv-review-${state}`));

  // The corrected event gets the human's title; the agent's version stays in the comment and the property.
  const ev = { ...agent, t_start: prop.tStart };
  if (state === 'corrected') {
    await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { summary: `${eventTitle({ ...label, t_start: prop.tStart })} (${prop.eventId})` } }),
    });
  }

  const who = jira.mention(context.accountId);
  const lines = {
    confirmed: [[who, jira.text(' confirmed the event: '), jira.strong(eventTitle(ev)), jira.text('. Stored as a ground-truth label.')]],
    corrected: [[who, jira.text(' corrected the event from '), jira.strong(eventTitle(ev)), jira.text(' to '),
      jira.strong(eventTitle({ ...label, t_start: prop.tStart })), jira.text('. Stored as a ground-truth label.')]],
    rejected: [[who, jira.text(' rejected the event as a false alarm: '), jira.strong(eventTitle(ev)), jira.text('.')]],
    pending: [[who, jira.text(' reopened the review.')]],
  }[state];
  if (note) lines.push([jira.strong('Note: '), jira.text(note)]);

  // Traceability: a confirmed or corrected event is linked to the requirements its type tests; a rejected
  // or reopened one is unlinked. Non-fatal, so a link problem never loses the review decision itself.
  try {
    const tested = await syncRequirementLinks(issueKey, label);
    if (tested.length) lines.push([jira.text(`Tests requirement${tested.length > 1 ? 's' : ''} ${tested.join(', ')}.`)]);
  } catch (err) {
    console.warn(`requirement links for ${issueKey}: ${err.message}`);
  }
  await jira.addComment(issueKey, lines);
  const category = next.sim?.fromDrive ? { pass: 'done', fail: 'indeterminate' }[next.sim.status] || statusAfterReview(state, label)
    : statusAfterReview(state, label);
  const status = await jira.transitionToCategory(issueKey, category);
  let drive = null;
  try {
    drive = await syncDriveStatus(prop.session);
  } catch (err) {
    console.warn(`drive status for ${prop.session}: ${err.message}`);
  }
  return { ok: true, state, status, drive };
});

// ---------- live Nemotron re-check ----------

/** Re-ask Nemotron VL the agent's frame question for this issue's event, live. */
resolver.define('recheckFrames', async ({ context }) => {
  const prop = await jira.getProperty(context.extension.issue.key);
  if (prop?.kind !== 'event') return { error: 'This issue is not a drive event.' };
  const event = await loadEvent(prop);
  const check = event?.frames_checked?.[0];
  if (!check) return { error: 'The agent did not look at any frame for this event, so there is nothing to re-check.' };
  const frames = event.frames.filter((f) => check.seqs.includes(f.seq) && f.data_uri);
  if (!frames.length) return { error: 'The frames the agent checked are not in the evidence pack.' };
  try {
    const started = Date.now();
    const r = await askFrames(frames, check.question);
    return {
      question: check.question,
      recorded: check.answer,
      live: r.content,
      model: r.model,
      tokens: r.usage?.total_tokens,
      seconds: (Date.now() - started) / 1000,
    };
  } catch (err) {
    return { error: err.message };
  }
});

// ---------- project page: import ----------

// The issue panel's extension id, derived from the calling module's localId
// ("ari:cloud:ecosystem::extension/<app>/<env>/static/<moduleKey>"). Used to pre-open the panel.
const PANEL_MODULE_KEY = 'drive-evidence-panel';
const panelKeyFrom = (localId) => (localId?.includes('/static/') ? localId.replace(/\/static\/[^/]+$/, `/static/${PANEL_MODULE_KEY}`) : null);

const wrap = (fn) => async ({ payload, context }) => {
  try {
    const projectKey = context.extension.project?.key;
    if (!projectKey) return { error: 'Open this page from a project.' };
    return await fn({ ...(payload || {}), projectKey, panelKey: panelKeyFrom(context.localId) });
  } catch (err) {
    console.error(err);
    return { error: err.message };
  }
};
resolver.define('importStatus', wrap(importStatus));
resolver.define('importDrive', wrap(async (args) => {
  const drive = await importDrive(args);
  // A simulated drive carries the controller's metrics: check them against the requirements right away.
  try {
    drive.simDefects = (await syncSimDefects(args)).actions;
  } catch (err) {
    console.warn(`sim defects after importing ${args.session}: ${err.message}`);
  }
  return drive;
}));
resolver.define('versionReport', wrap(versionReport));
resolver.define('syncSimDefects', wrap(syncSimDefects));
resolver.define('importEvent', wrap(importEvent));
resolver.define('listDrives', wrap(listDriveStatus));
resolver.define('finishUpdate', wrap(finishUpdate));
resolver.define('seedRequirements', wrap(seedRequirements));
resolver.define('requirementsOverview', wrap(requirementsOverview));
resolver.define('recordedRuns', wrap(recordedRuns));
resolver.define('listSpaces', wrap(listSpaces));

// The Rovo agent's tools, callable from the project page too: lets people without Rovo (and judges) see
// exactly what the agent gets back. Same functions, same user permissions (asUser).
const AGENT_TOOLS = {
  'search-events': rovoTools.searchEvents,
  'get-window': rovoTools.getWindow,
  'event-evidence': rovoTools.eventEvidence,
  'requirement-status': rovoTools.requirementStatus,
  'drive-summary': rovoTools.driveSummary,
  'look-at-frames': rovoTools.lookAtFrames,
  'review-candidate': rovoTools.reviewCandidate,
};
resolver.define('runAgentTool', async ({ payload, context }) => wrap(async ({ tool, input }) => {
  const fn = AGENT_TOOLS[tool];
  if (!fn) return { error: `Unknown tool ${tool}.` };
  const started = Date.now();
  const output = await fn(input || {}, { principal: { accountId: context?.accountId } });
  return { tool, output, ms: Date.now() - started };
})({ payload, context }));
resolver.define('publishReport', wrap(publishReport));
resolver.define('ingestRecordedRun', wrap(ingestRecordedRun));
resolver.define('driveOverview', wrap(async ({ projectKey, session }) => {
  const s = await importStatus({ projectKey, session });
  return s.epicKey
    ? { epicKey: s.epicKey, events: await driveOverview(s.epicKey), progress: await driveProgress(session) }
    : { events: [] };
}));

export const handler = resolver.getDefinitions();
