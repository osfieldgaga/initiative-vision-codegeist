// Import a drive into Jira: the bundled sample drive or one uploaded through the web trigger (drives.js).
//   one Epic per drive  ("Drive 2026-10-22 · 7.7 min · 37 candidate events")
//   one Task per event  (child of the epic), status To Do = "Agent reviewed, waiting for a human"
// The frontend calls importEvent once per event, so each call stays far below the 25 s resolver limit and
// the page can show progress. The import is idempotent: events already imported are skipped.
// Every Jira write here runs as the user who clicked Import (asUser), so Jira's permissions apply.
import { getDriveMeta, getEvent, listDrives } from './drives';
import * as jira from './lib/jira';
import * as store from './lib/store';
import { eventTitle } from './lib/vocab';

const DRIVE_LABEL = 'initiative-vision';

const driveDate = (session) => `${session.slice(0, 4)}-${session.slice(4, 6)}-${session.slice(6, 8)}`;

function driveSummary(meta) {
  const d = meta.drive || {};
  const mins = d.duration_s ? ` · ${(d.duration_s / 60).toFixed(1)} min` : '';
  return `Drive ${driveDate(meta.session)}${mins} · ${meta.eventIds.length} candidate events`;
}

async function metaOrThrow(session) {
  const meta = await getDriveMeta(session);
  if (!meta) throw new Error(`Unknown drive ${session}.`);
  if (!meta.complete) throw new Error(`The upload of ${session} is not complete yet.`);
  return meta;
}

/** Where the import of one drive stands for this project. */
async function statusOf(meta, projectKey) {
  const { session } = meta;
  const drive = await store.getDrive(session);
  const sameProject = drive?.projectKey === projectKey;
  let imported = 0;
  if (sameProject) {
    for (const id of meta.eventIds) if (await store.getIssueKey(session, id)) imported += 1;
  }
  return {
    session,
    origin: meta.origin,
    source: meta.source,
    complete: Boolean(meta.complete),
    uploadedAt: meta.uploadedAt || null,
    driveSummary: driveSummary(meta),
    total: meta.eventIds.length,
    imported,
    epicKey: sameProject ? drive.epicKey : null,
    // Imported from an older pack: the issues exist but lack the newer evidence (e.g. clips).
    needsUpdate: Boolean(sameProject && imported > 0 && (drive.packVersion || 1) < (meta.packVersion || 1)),
    packVersion: meta.packVersion || 1,
    otherProject: drive && !sameProject ? drive.projectKey : null,
    report: sameProject && drive.reportUrl ? { url: drive.reportUrl, at: drive.reportAt, spaceId: drive.reportSpaceId } : null,
  };
}

/** Every drive (sample + uploads) with its import status, for the project page. */
export async function listDriveStatus({ projectKey }) {
  const out = [];
  for (const meta of await listDrives()) out.push(await statusOf(meta, projectKey));
  return { drives: out };
}

export async function importStatus({ projectKey, session }) {
  return statusOf(await metaOrThrow(session), projectKey);
}

/** Create the drive's epic (once). */
export async function importDrive({ projectKey, panelKey, session }) {
  const meta = await metaOrThrow(session);
  const existing = await store.getDrive(session);
  if (existing?.projectKey === projectKey && (await jira.issueExists(existing.epicKey))) return existing;

  const types = await jira.projectIssueTypes(projectKey);
  const epicType = types.Epic || types.Task;
  if (!epicType) throw new Error(`Project ${projectKey} has neither an Epic nor a Task issue type.`);
  const d = meta.drive || {};
  const created = await jira.createIssue({
    project: { key: projectKey },
    issuetype: { id: epicType.id },
    summary: driveSummary(meta),
    labels: [DRIVE_LABEL, 'iv-drive', meta.origin === 'sample' ? 'iv-sample' : 'iv-uploaded'],
    description: {
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [jira.strong('Recorded drive '), jira.code(session)] },
        {
          type: 'paragraph',
          content: [jira.text(
            `${meta.eventIds.length} candidate events were proposed by the rules and reviewed by the ` +
            'Nemotron agent, with every claim checked by the code validator. Each child issue is one event ' +
            'waiting for a human decision: Confirm, Correct or Reject.'
          )],
        },
        { type: 'paragraph', content: [jira.text(`Data: ${meta.source}.`)] },
        ...(d.duration_s ? [{ type: 'paragraph', content: [jira.text(`Duration ${d.duration_s.toFixed(0)} s, ${d.frames} frames.`)] }] : []),
      ],
    },
  });
  await jira.setProperty(created.key, { kind: 'drive', session });
  await jira.openPanel(created.key, panelKey);
  const drive = {
    projectKey,
    epicKey: created.key,
    epicIsEpic: Boolean(types.Epic),
    eventIds: meta.eventIds,
    importedAt: new Date().toISOString(),
    packVersion: meta.packVersion || 1,
  };
  await store.setDrive(session, drive);
  return drive;
}

/** Import one event (by index in the drive) as a child issue of the drive's epic. */
export async function importEvent({ projectKey, index, panelKey, session }) {
  const meta = await metaOrThrow(session);
  const e = await getEvent(session, index);
  if (!e) throw new Error(`No event at index ${index} of ${session}.`);
  const drive = await store.getDrive(session);
  if (!drive || drive.projectKey !== projectKey) throw new Error('Import the drive first.');
  const packVersion = meta.packVersion || 1;

  const already = await store.getIssueKey(session, e.id);
  if (already && (await jira.issueExists(already))) {
    // Already imported: only refresh the evidence when this pack is newer than the one it came from.
    const stored = await store.getEvidence(session, e.id);
    if ((stored?.packVersion || 1) >= packVersion) return { eventId: e.id, issueKey: already, skipped: true };
    await storeEvidence(session, packVersion, e, already);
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

  await storeEvidence(session, packVersion, e, created.key);

  // Small, searchable fields on the issue itself (JQL aliases are in the manifest).
  await jira.setProperty(created.key, {
    kind: 'event',
    session,
    eventId: e.id,
    tStart: e.t_start,
    tEnd: e.t_end,
    agent: { type: e.type, detail: e.detail || '', side: e.side || '', verdict: e.verdict, validation: e.validation },
    review: { state: 'pending' },
    label: null,
  });
  await store.setIssueKey(session, e.id, created.key);
  await jira.openPanel(created.key, panelKey);

  return { eventId: e.id, issueKey: created.key };
}

/**
 * Write one event's evidence: key frames (one KVS key each), the looping clip preview, the rest of the
 * evidence (one KVS value), and the attachments on the issue (key frames as JPEG, the clip as MP4).
 * Safe to run again on the same issue: attachments that already exist by name are not uploaded twice.
 */
async function storeEvidence(session, packVersion, e, issueKey) {
  const { frames, clip, ...rest } = e;
  for (const f of frames) if (f.data_uri) await store.setFrame(session, f.seq, f.data_uri);
  if (clip?.webp) await store.setClip(session, e.id, clip.webp);

  const existing = await jira.attachmentNames(issueKey);
  for (const f of frames) {
    if (existing.has(f.file) || !f.data_uri) continue;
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

  await store.setEvidence(session, e.id, {
    ...rest,
    packVersion,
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
export async function finishUpdate({ projectKey, session }) {
  const meta = await metaOrThrow(session);
  const drive = await store.getDrive(session);
  if (!drive || drive.projectKey !== projectKey) return { skipped: true };
  for (const id of meta.eventIds) {
    const ev = await store.getEvidence(session, id);
    if ((ev?.packVersion || 1) < (meta.packVersion || 1)) return { done: false, missing: id };
  }
  await store.setDrive(session, { ...drive, packVersion: meta.packVersion || 1 });
  return { done: true };
}
