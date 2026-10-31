// Requirement issues in Jira and their traceability to drive events.
//
//   seedRequirements      creates one Jira issue per requirement in the catalogue (idempotent), then links
//                         the events that were reviewed before the requirements existed
//   syncRequirementLinks  after every review decision: an event a human confirmed or corrected is linked to
//                         the requirements its type tests; rejected or reopened events are unlinked
//   requirementPanel      the verification matrix shown on a requirement issue
//   eventRequirements     the requirements an event tests, with the real-drive check for each criterion
//   requirementsOverview  one row per requirement for the project page
import * as jira from './lib/jira';
import * as store from './lib/store';
import { simCellsFor } from './sim';
import {
  REQUIREMENTS, REQUIREMENT_LABEL, checkOnRealDrive, overallStatus, requirementById, requirementsFor, thresholdText,
} from './lib/requirements';

const projectOf = (issueKey) => issueKey.split('-')[0];

// Project keys go into JQL, so only accept the Jira project-key format.
function checkProjectKey(projectKey) {
  if (!/^[A-Z][A-Z0-9_]+$/.test(projectKey || '')) throw new Error(`Unexpected project key "${projectKey}".`);
  return projectKey;
}

/** { reqId: issueKey } for the requirements that exist as issues in this project. */
async function requirementKeys(projectKey) {
  const out = {};
  for (const r of REQUIREMENTS) {
    const key = await store.getRequirementKey(projectKey, r.reqId);
    if (key) out[r.reqId] = key;
  }
  return out;
}

const WHERE_TEXT = { real: 'real drive', sim: 'simulation' };

/** The requirement's issue description: the requirement text and its acceptance criteria. */
function requirementDescription(req) {
  return {
    type: 'doc',
    version: 1,
    content: [
      { type: 'paragraph', content: [jira.text(req.text)] },
      { type: 'heading', attrs: { level: 3 }, content: [jira.text('Acceptance criteria')] },
      {
        type: 'bulletList',
        content: req.criteria.map((c) => ({
          type: 'listItem',
          content: [{
            type: 'paragraph',
            content: [jira.text(`${c.text} `), jira.code(`${c.metric} ${thresholdText(c)}`),
              jira.text(` · checked on: ${c.where.map((w) => WHERE_TEXT[w]).join(', ')}`)],
          }],
        })),
      },
      {
        type: 'paragraph',
        content: [jira.text(
          'Drive events that a human confirmed or corrected are linked here automatically when their type ' +
          `matches (${req.appliesTo.type}). The Drive evidence panel shows the verification matrix.`
        )],
      },
    ],
  };
}

/** Create the requirement issues that don't exist yet, then link the already-reviewed events. */
export async function seedRequirements({ projectKey, panelKey }) {
  checkProjectKey(projectKey);
  const types = await jira.projectIssueTypes(projectKey);
  const taskType = types.Task || Object.values(types).find((t) => !t.subtask && t.name !== 'Epic');
  const created = [];
  for (const req of REQUIREMENTS) {
    const known = await store.getRequirementKey(projectKey, req.reqId);
    if (known && (await jira.issueExists(known))) continue;
    const issue = await jira.createIssue({
      project: { key: projectKey },
      issuetype: { id: taskType.id },
      summary: `${req.reqId} · ${req.title}`,
      labels: ['initiative-vision', REQUIREMENT_LABEL],
      description: requirementDescription(req),
    });
    await jira.setProperty(issue.key, {
      kind: 'requirement',
      reqId: req.reqId,
      title: req.title,
      appliesTo: req.appliesTo,
      criteria: req.criteria,
    });
    await store.setRequirementKey(projectKey, req.reqId, issue.key);
    await jira.openPanel(issue.key, panelKey); // shows the verification matrix without opening it by hand
    created.push(issue.key);
  }

  // Events reviewed before the requirement issues existed.
  const reviewed = await jira.searchIssues(
    `project = "${projectKey}" AND ivKind = event AND ivReview in (confirmed, corrected)`, ['summary']
  );
  let linked = 0;
  for (const e of reviewed) {
    const keys = await syncRequirementLinks(e.key, e.properties?.[jira.PROPERTY_KEY]?.label);
    linked += keys.length;
  }
  return { created, linked };
}

/**
 * Make the event's requirement links match its human label: link the requirements it tests, remove links
 * to requirements it no longer tests (rejected, reopened, or corrected to another type). Returns the keys
 * of the requirements it now tests.
 */
export async function syncRequirementLinks(issueKey, label) {
  const all = await requirementKeys(projectOf(issueKey));
  const wanted = new Set(requirementsFor(label).map((r) => all[r.reqId]).filter(Boolean));
  const reqIssues = new Set(Object.values(all));
  const links = await jira.getLinks(issueKey);
  for (const l of links) {
    if (reqIssues.has(l.otherKey) && l.type === jira.LINK_TYPE && !wanted.has(l.otherKey)) await jira.deleteLink(l.id);
  }
  for (const key of wanted) {
    if (!links.some((l) => l.otherKey === key)) await jira.createLink(issueKey, key);
  }
  return [...wanted];
}

/** The requirements an event tests (by its human label), each checked on the recorded drive. */
export async function eventRequirements(issueKey, prop, evidence) {
  if (!prop.label || !evidence) return [];
  const keys = await requirementKeys(projectOf(issueKey));
  return requirementsFor(prop.label).map((req) => {
    const results = checkOnRealDrive(req, evidence, prop.label);
    return { reqId: req.reqId, title: req.title, issueKey: keys[req.reqId] || null, status: overallStatus(results), results };
  });
}

/** Every reviewed event of the requirement's type in the project, checked on the recorded drive. */
async function verificationRows(projectKey, req) {
  checkProjectKey(projectKey);
  const issues = await jira.searchIssues(
    `project = "${projectKey}" AND ivKind = event AND ivReview in (confirmed, corrected) ` +
    `AND ivLabelType = "${req.appliesTo.type}" ORDER BY created ASC`,
    ['summary', 'status']
  );
  const rows = [];
  for (const i of issues) {
    const p = i.properties?.[jira.PROPERTY_KEY];
    if (!p?.label) continue;
    const evidence = await store.getEvidence(p.session, p.eventId);
    const results = evidence ? checkOnRealDrive(req, evidence, p.label) : [];
    const sim = await simCellsFor(p.session, p.eventId, req.reqId);
    rows.push({
      key: i.key,
      sim: sim.cells.length ? { status: sim.status, latestVersion: sim.latestVersion, cells: sim.cells } : null,
      summary: i.fields.summary,
      eventId: p.eventId,
      tStart: p.tStart,
      review: p.review?.state,
      status: evidence ? overallStatus(results) : 'unknown',
      results,
    });
  }
  return rows.sort((a, b) => a.tStart - b.tStart);
}

const countBy = (rows) => rows.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] || 0) + 1 }), {});
const simCountBy = (rows) => rows.reduce((m, r) => {
  const st = r.sim?.status || 'not_run';
  return { ...m, [st]: (m[st] || 0) + 1 };
}, {});

/** Data for the panel on a requirement issue. */
export async function requirementPanel(issueKey, prop) {
  const req = requirementById(prop.reqId) || prop;
  const rows = await verificationRows(projectOf(issueKey), req);
  return {
    reqId: req.reqId,
    title: req.title,
    text: req.text,
    appliesTo: req.appliesTo,
    criteria: req.criteria.map((c) => ({ ...c, threshold: thresholdText(c) })),
    rows,
    counts: countBy(rows),
    simCounts: simCountBy(rows),
    simulation: { note: 'Closed-loop results arrive through the results contract (docs/sim-results-contract.md). Fixture runs are hand-made test data, not MATLAB.' },
  };
}

/** One row per requirement for the project page. */
export async function requirementsOverview({ projectKey }) {
  checkProjectKey(projectKey);
  const keys = await requirementKeys(projectKey);
  const out = [];
  for (const req of REQUIREMENTS) {
    const key = keys[req.reqId];
    const rows = key ? await verificationRows(projectKey, req) : [];
    out.push({ reqId: req.reqId, title: req.title, issueKey: key || null, events: rows.length, counts: countBy(rows), simCounts: simCountBy(rows) });
  }
  return { requirements: out, missing: out.filter((r) => !r.issueKey).length };
}
