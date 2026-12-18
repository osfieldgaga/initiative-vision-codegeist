// Simulated drives in Jira: the controller-version report and its Defects (pure logic in lib/simVersions.js).
//
//   versionReport      the project page's "Controller versions" section: per controller, a scenario × version
//                      matrix with the controller's verdict (from the drive's metrics) and the perception check
//                      (scenario ground truth against the reviewed events)
//   syncSimDefects     one Defect per requirement × scenario × controller: opened when the highest version
//                      fails, commented when a newer version still fails, resolved when a newer one passes
//   simDriveVerdict    for the review: a confirmed event on a simulated drive takes the controller's verdict,
//                      because that drive *is* the simulation of the scenario
//   truthFor           for the event panel: the scenario's ground truth next to the agent's event
//
// KVS: simdefect:<projectKey>:<reqId>:<controllerName>:<scenarioId>  { issueKey, status, openedVersion, lastVersion }
import { kvs } from '@forge/kvs';
import { getDriveMeta, listDrives } from './drives';
import * as jira from './lib/jira';
import * as store from './lib/store';
import { requirementById } from './lib/requirements';
import { controllerVerdicts, defectAction, perceptionCheck, versionMatrix } from './lib/simVersions';

const DEFECT_LABEL = 'iv-defect';
const defectKey = (p, reqId, controller, scenario) =>
  `simdefect:${p}:${reqId}:${controller.replace(/[^A-Za-z0-9._-]/g, '_')}:${scenario}`;

const fmt = (v) => (v === null || v === undefined ? '—' : Number(v).toFixed(2));

/** Every simulated drive imported into this project, with its events (from the issue properties). */
async function simDrives(projectKey) {
  const out = [];
  for (const meta of await listDrives()) {
    if (!meta.sim) continue;
    const drive = await store.getDrive(meta.session);
    if (drive?.projectKey !== projectKey || !drive.epicKey) continue;
    const keys = [];
    for (const id of drive.eventIds || []) {
      const k = await store.getIssueKey(meta.session, id);
      if (k) keys.push(k);
    }
    const issues = keys.length
      ? await jira.searchIssues(`issuekey in (${keys.join(',')})`, ['summary', 'status'], [jira.PROPERTY_KEY], 100)
      : [];
    const events = issues.map((i) => {
      const p = i.properties?.[jira.PROPERTY_KEY] || {};
      return {
        eventId: p.eventId, issueKey: i.key, tStart: p.tStart, tEnd: p.tEnd,
        agentType: p.agent?.type, agentVerdict: p.agent?.verdict, review: p.review?.state || 'pending', label: p.label,
      };
    });
    out.push({ session: meta.session, epicKey: drive.epicKey, sim: meta.sim, events });
  }
  return out;
}

async function defectIssueType(projectKey) {
  const types = await jira.projectIssueTypes(projectKey);
  return types.Bug || types.Task || Object.values(types).find((t) => !t.subtask && t.name !== 'Epic');
}

const criteriaLine = (criteria) =>
  criteria.map((c) => `${c.metric} = ${fmt(c.value)} (needs ${c.threshold}): ${c.status}`).join('; ');

async function openSimDefect({ projectKey, panelKey, reqId, controller, scenario, history, latest }) {
  const req = requirementById(reqId);
  const reqIssue = await store.getRequirementKey(projectKey, reqId);
  const failing = latest.verdict.criteria.filter((c) => c.status !== 'pass');
  const type = await defectIssueType(projectKey);
  const issue = await jira.createIssue({
    project: { key: projectKey },
    issuetype: { id: type.id },
    summary: `${reqId} fails in ${scenario.id} · ${controller} ${latest.version}`,
    labels: ['initiative-vision', DEFECT_LABEL, 'iv-sim', `iv-scenario-${scenario.id}`],
    description: {
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [jira.strong('Requirement: '), jira.text(`${reqId} · ${req?.title || ''}${reqIssue ? ` (${reqIssue})` : ''}`)] },
        { type: 'paragraph', content: [jira.strong('Scenario: '), jira.text(`${scenario.id} · ${scenario.title}`)] },
        { type: 'paragraph', content: [jira.strong('Controller: '), jira.text(`${controller} ${latest.version}`), jira.text(' · simulated drive '), jira.code(latest.session), jira.text(` (${latest.epicKey})`)] },
        {
          type: 'bulletList',
          content: failing.map((c) => ({
            type: 'listItem',
            content: [{ type: 'paragraph', content: [jira.text(`${c.text}: `), jira.code(`${c.metric} = ${fmt(c.value)}`), jira.text(` (needs ${c.threshold})`)] }],
          })),
        },
        { type: 'paragraph', content: [jira.strong('Versions tested: '), jira.text(history.map((h) => `${h.version} ${h.verdict.status}`).join(' · '))] },
        { type: 'paragraph', content: [jira.text('Verdict recomputed by the app from the simulation metrics, not taken from the runner. This Defect closes itself when a newer controller version passes the same requirement in the same scenario.')] },
      ],
    },
  });
  await jira.setProperty(issue.key, {
    kind: 'sim-defect', reqId, controller, scenarioId: scenario.id, openedVersion: latest.version,
    session: latest.session, epicKey: latest.epicKey, reqIssue: reqIssue || null,
  });
  if (reqIssue) await jira.createLink(issue.key, reqIssue);
  await jira.createLink(issue.key, latest.epicKey);
  if (panelKey) await jira.openPanel(issue.key, panelKey);
  return issue.key;
}

/** Open, comment or resolve the Defects of every requirement × scenario × controller in the project. */
export async function syncSimDefects({ projectKey, panelKey }) {
  const { controllers } = versionMatrix(await simDrives(projectKey));
  const actions = [];
  for (const c of controllers) {
    for (const s of c.scenarios) {
      const reqIds = [...new Set(Object.values(s.cells).flatMap((cell) => cell.controller.map((v) => v.reqId)))];
      for (const reqId of reqIds) {
        const history = c.versions
          .filter((v) => s.cells[v])
          .map((v) => ({ version: v, session: s.cells[v].session, epicKey: s.cells[v].epicKey, verdict: s.cells[v].controller.find((x) => x.reqId === reqId) }))
          .filter((h) => h.verdict);
        const key = defectKey(projectKey, reqId, c.name, s.id);
        let known = await kvs.get(key);
        if (known?.status === 'open' && !(await jira.issueExists(known.issueKey))) known = null; // deleted by hand
        const todo = defectAction(history.map((h) => ({ version: h.version, status: h.verdict.status })), known);
        const latest = history[history.length - 1];
        if (todo.action === 'open') {
          const issueKey = await openSimDefect({ projectKey, panelKey, reqId, controller: c.name, scenario: s, history, latest });
          await kvs.set(key, { issueKey, status: 'open', openedVersion: latest.version, lastVersion: latest.version });
          actions.push({ action: 'opened', issueKey, reqId, scenario: s.id, version: latest.version });
        } else if (todo.action === 'still_failing') {
          await jira.addComment(known.issueKey, [[jira.text(`Still failing with ${c.name} ${latest.version} (${latest.epicKey}): ${criteriaLine(latest.verdict.criteria)}.`)]]);
          await kvs.set(key, { ...known, lastVersion: latest.version });
          actions.push({ action: 'still_failing', issueKey: known.issueKey, reqId, scenario: s.id, version: latest.version });
        } else if (todo.action === 'resolve') {
          await jira.addComment(known.issueKey, [[jira.text(`Passes with ${c.name} ${latest.version} (${latest.epicKey}): ${criteriaLine(latest.verdict.criteria)}. Resolved.`)]]);
          await jira.transitionToCategory(known.issueKey, 'done');
          await kvs.set(key, { ...known, status: 'resolved', resolvedVersion: latest.version, lastVersion: latest.version });
          actions.push({ action: 'resolved', issueKey: known.issueKey, reqId, scenario: s.id, version: latest.version });
        }
      }
    }
  }
  return { actions };
}

/** The project page's controller-version report, with the Defect of each requirement × scenario. */
export async function versionReport({ projectKey }) {
  const { controllers } = versionMatrix(await simDrives(projectKey));
  for (const c of controllers) {
    for (const s of c.scenarios) {
      s.defects = {};
      const reqIds = [...new Set(Object.values(s.cells).flatMap((cell) => cell.controller.map((v) => v.reqId)))];
      for (const reqId of reqIds) s.defects[reqId] = (await kvs.get(defectKey(projectKey, reqId, c.name, s.id))) || null;
    }
  }
  return { controllers };
}

/**
 * The simulation status a reviewed event on a simulated drive takes: the controller's verdict on the
 * requirements its label tests. null for a real drive (it waits for the results contract instead).
 */
export async function simDriveVerdict(session, label) {
  if (!label) return null;
  const meta = await getDriveMeta(session);
  if (!meta?.sim) return null;
  const verdicts = controllerVerdicts({ ...meta.sim, truth: [{ type: label.type }] });
  if (!verdicts.length) return null;
  const status = verdicts.some((v) => v.status === 'fail') ? 'fail' : verdicts.some((v) => v.status === 'unknown') ? 'unknown' : 'pass';
  return { status, latestVersion: meta.sim.controller.version, runs: 1, fromDrive: true };
}

/** For the event panel of a simulated drive: the scenario's ground truth and how this event matches it. */
export async function truthFor(prop) {
  const meta = await getDriveMeta(prop.session);
  if (!meta?.sim) return null;
  const me = {
    eventId: prop.eventId, issueKey: null, tStart: prop.tStart, tEnd: prop.tEnd,
    agentType: prop.agent?.type, review: prop.review?.state || 'pending', label: prop.label,
  };
  const check = perceptionCheck(meta.sim.truth, [me]);
  return {
    scenario: meta.sim.scenario,
    controller: meta.sim.controller,
    metrics: meta.sim.metrics,
    truth: check.items.map((i) => ({ ...i.truth, matchesThisEvent: i.eventId === prop.eventId, status: i.status })),
    controllerVerdicts: controllerVerdicts(meta.sim),
  };
}
