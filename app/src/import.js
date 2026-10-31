// "Import sample drive": turns the bundled evidence pack (privacy copy of the Oct 22 drive) into Jira issues.
//   one Epic per drive  ("Drive 2026-10-22 · 7.7 min · 37 candidate events")
//   one Task per event  (child of the epic), status To Do = "Agent reviewed, waiting for a human"
// The frontend calls importEvent once per event, so each call stays far below the 25 s resolver limit and
// the page can show progress. The import is idempotent: events already imported are skipped.
import samplePack from './data/sample-pack.json';
import * as jira from './lib/jira';
import * as store from './lib/store';
import { eventTitle } from './lib/vocab';

const SESSION = samplePack.session;
// Bumped by the exporter when the pack gains new evidence (v2: 3–5 s clips). Issues imported from an older
// pack are brought up to date by "Update evidence" on the project page, without creating new issues.
const PACK_VERSION = samplePack.pack_version || 1;
const DRIVE_LABEL = 'initiative-vision';

const driveDate = (session) => `${session.slice(0, 4)}-${session.slice(4, 6)}-${session.slice(6, 8)}`;

function driveSummary() {
  const d = samplePack.drive || {};
  const mins = d.duration_s ? ` · ${(d.duration_s / 60).toFixed(1)} min` : '';
  return `Drive ${driveDate(SESSION)}${mins} · ${samplePack.events.length} candidate events`;
}

/** Where the import stands for this project. */
export async function importStatus({ projectKey }) {
  const drive = await store.getDrive(SESSION);
  const sameProject = drive?.projectKey === projectKey;
  let imported = 0;
  if (sameProject) {
    for (const e of samplePack.events) if (await store.getIssueKey(SESSION, e.id)) imported += 1;
  }
  return {
    session: SESSION,
    source: samplePack.source,
    driveSummary: driveSummary(),
    total: samplePack.events.length,
    imported,
    epicKey: sameProject ? drive.epicKey : null,
    // Imported from an older pack: the issues exist but lack the newer evidence (e.g. clips).
    needsUpdate: Boolean(sameProject && imported > 0 && (drive.packVersion || 1) < PACK_VERSION),
    packVersion: PACK_VERSION,
    otherProject: drive && !sameProject ? drive.projectKey : null,
  };
}

/** Create the drive's epic (once). */
export async function importDrive({ projectKey, panelKey }) {
  const existing = await store.getDrive(SESSION);
  if (existing?.projectKey === projectKey && (await jira.issueExists(existing.epicKey))) return existing;

  const types = await jira.projectIssueTypes(projectKey);
  const epicType = types.Epic || types.Task;
  if (!epicType) throw new Error(`Project ${projectKey} has neither an Epic nor a Task issue type.`);
  const d = samplePack.drive || {};
  const created = await jira.createIssue({
    project: { key: projectKey },
    issuetype: { id: epicType.id },
    summary: driveSummary(),
    labels: [DRIVE_LABEL, 'iv-drive'],
    description: {
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [jira.strong('Recorded drive '), jira.code(SESSION)] },
        {
          type: 'paragraph',
          content: [jira.text(
            `${samplePack.events.length} candidate events were proposed by the rules and reviewed by the ` +
            'Nemotron agent, with every claim checked by the code validator. Each child issue is one event ' +
            'waiting for a human decision: Confirm, Correct or Reject.'
          )],
        },
        { type: 'paragraph', content: [jira.text(`Data: ${samplePack.source}.`)] },
        ...(d.duration_s ? [{ type: 'paragraph', content: [jira.text(`Duration ${d.duration_s.toFixed(0)} s, ${d.frames} frames.`)] }] : []),
      ],
    },
  });
  await jira.setProperty(created.key, { kind: 'drive', session: SESSION });
  await jira.openPanel(created.key, panelKey);
  const drive = {
    projectKey,
    epicKey: created.key,
    epicIsEpic: Boolean(types.Epic),
    eventIds: samplePack.events.map((e) => e.id),
    importedAt: new Date().toISOString(),
    packVersion: PACK_VERSION,
  };
  await store.setDrive(SESSION, drive);
  return drive;
}

/** Import one event (by index in the pack) as a child issue of the drive's epic. */
export async function importEvent({ projectKey, index, panelKey }) {
  const e = samplePack.events[index];
  if (!e) throw new Error(`No event at index ${index}.`);
  const drive = await store.getDrive(SESSION);
  if (!drive || drive.projectKey !== projectKey) throw new Error('Import the drive first.');

  const already = await store.getIssueKey(SESSION, e.id);
  if (already && (await jira.issueExists(already))) {
    // Already imported: only refresh the evidence when this pack is newer than the one it came from.
    const stored = await store.getEvidence(SESSION, e.id);
    if ((stored?.packVersion || 1) >= PACK_VERSION) return { eventId: e.id, issueKey: already, skipped: true };
    await storeEvidence(e, already);
    return { eventId: e.id, issueKey: already, updated: true };
  }

  const types = await jira.projectIssueTypes(projectKey);
  const taskType = types.Task || Object.values(types).find((t) => !t.subtask && t.name !== 'Epic');
  const fields = {
    project: { key: projectKey },
    issuetype: { id: taskType.id },
    summary: `${eventTitle(e)} (${e.id})`,
    labels: [DRIVE_LABEL, `iv-agent-${e.verdict}`, 'iv-review-pending'],
    description: {
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [jira.strong('Agent: '), jira.text(`${e.verdict} (validator: ${e.validation})`)] },
        { type: 'paragraph', content: [jira.text(e.reason || '')] },
        { type: 'paragraph', content: [jira.strong('Why the rules flagged it: '), jira.text(e.candidate?.rule || '')] },
        { type: 'paragraph', content: [jira.text('Review it in the Drive evidence panel, then Confirm, Correct or Reject.')] },
      ],
    },
  };
  if (drive.epicIsEpic) fields.parent = { key: drive.epicKey };
  const created = await jira.createIssue(fields);

  await storeEvidence(e, created.key);

  // Small, searchable fields on the issue itself (JQL aliases are in the manifest).
  await jira.setProperty(created.key, {
    kind: 'event',
    session: SESSION,
    eventId: e.id,
    tStart: e.t_start,
    tEnd: e.t_end,
    agent: { type: e.type, detail: e.detail || '', side: e.side || '', verdict: e.verdict, validation: e.validation },
    review: { state: 'pending' },
    label: null,
  });
  await store.setIssueKey(SESSION, e.id, created.key);
  await jira.openPanel(created.key, panelKey);

  return { eventId: e.id, issueKey: created.key };
}

/**
 * Write one event's evidence: key frames (one KVS key each), the looping clip preview, the rest of the
 * evidence (one KVS value), and the attachments on the issue (key frames as JPEG, the clip as MP4).
 * Safe to run again on the same issue: attachments that already exist by name are not uploaded twice.
 */
async function storeEvidence(e, issueKey) {
  const { frames, clip, ...rest } = e;
  for (const f of frames) await store.setFrame(SESSION, f.seq, f.data_uri);
  if (clip?.webp) await store.setClip(SESSION, e.id, clip.webp);

  const existing = await jira.attachmentNames(issueKey);
  for (const f of frames) {
    if (existing.has(f.file)) continue;
    try {
      await jira.attachJpeg(issueKey, f.file, Buffer.from(f.data_uri.split(',')[1], 'base64'));
    } catch (err) {
      console.warn(`attachment ${f.file} on ${issueKey} failed: ${err.message}`);
    }
  }
  // The MP4 is where a reviewer can pause, scrub and go full screen; Jira previews it in the issue.
  let clipAttachment = null;
  if (clip?.mp4) {
    const name = `${e.id}-clip-${clip.t0.toFixed(1)}-${clip.t1.toFixed(1)}s.mp4`;
    clipAttachment = existing.get(name) || null;
    if (!clipAttachment) {
      try {
        clipAttachment = await jira.attachFile(issueKey, name, Buffer.from(clip.mp4, 'base64'), 'video/mp4');
      } catch (err) {
        console.warn(`clip attachment on ${issueKey} failed: ${err.message}`);
      }
    }
  }

  await store.setEvidence(SESSION, e.id, {
    ...rest,
    packVersion: PACK_VERSION,
    frames: frames.map(({ seq, file, t_s }) => ({ seq, file, t_s })),
    clip: clip ? {
      t0: clip.t0,
      t1: clip.t1,
      frames: clip.frames,
      attachment: clipAttachment ? { id: clipAttachment.id, filename: clipAttachment.filename } : null,
    } : null,
  });
}

/** After "Update evidence" has run over every event, record that the drive is on the current pack. */
export async function finishUpdate({ projectKey }) {
  const drive = await store.getDrive(SESSION);
  if (!drive || drive.projectKey !== projectKey) return { skipped: true };
  for (const e of samplePack.events) {
    const ev = await store.getEvidence(SESSION, e.id);
    if ((ev?.packVersion || 1) < PACK_VERSION) return { done: false, missing: e.id };
  }
  await store.setDrive(SESSION, { ...drive, packVersion: PACK_VERSION });
  return { done: true };
}

/** One-time backfill: pre-open the panel on the epic and every event issue already imported. */
export async function openPanels({ projectKey, panelKey }) {
  const drive = await store.getDrive(SESSION);
  if (!drive || drive.projectKey !== projectKey || drive.panelsOpenedV2) return { skipped: true };
  const keys = [drive.epicKey];
  for (const e of samplePack.events) {
    const k = await store.getIssueKey(SESSION, e.id);
    if (k) keys.push(k);
  }
  let opened = 0;
  for (const k of keys) if (await jira.openPanel(k, panelKey)) opened += 1;
  await store.setDrive(SESSION, { ...drive, panelsOpenedV2: true });
  return { opened, total: keys.length };
}
