// Where drives come from. The import (import.js) works the same for both sources:
//   - the bundled sample drive (src/data/sample-pack.json, the privacy copy of the Oct 22 drive), which
//     judges can import without a car or any account
//   - drives uploaded through the web trigger (webtrigger.js, pipeline/upload_drive.py), staged in KVS
//
// Uploaded drives are stored as:
//   up:drives                         [session, ...]   index of uploaded drives
//   up:drive:<session>                meta: { session, source, drive, eventIds, packVersion, uploadedAt,
//                                       complete, origin: 'upload', sim? } (sim: simulated drives only)
//   up:ev:<session>:<eventId>         the event without media (frames list without data, clip without media)
//   fr:<session>:<seq>                key frame data URI (the same key the import uses)
//   clip:<session>:<eventId>          looping WebP preview data URI (the same key the import uses)
//   up:mp4:<session>:<eventId>:<n>    the clip MP4 in base64 chunks (a KVS value holds at most 240 KiB)
import { kvs } from '@forge/kvs';
import samplePack from './data/sample-pack.json';
import * as store from './lib/store';

export const SAMPLE_SESSION = samplePack.session;
export const MP4_CHUNK_CHARS = 200 * 1024;

const sampleMeta = {
  session: samplePack.session,
  source: samplePack.source,
  drive: samplePack.drive || {},
  eventIds: samplePack.events.map((e) => e.id),
  packVersion: samplePack.pack_version || 1,
  origin: 'sample',
  complete: true,
};

// ---------- uploaded drives: storage ----------

export const getUploadIndex = async () => (await kvs.get('up:drives')) || [];
export const getUploadMeta = (session) => kvs.get(`up:drive:${session}`);
export const setUploadMeta = (session, meta) => kvs.set(`up:drive:${session}`, meta);
export const getUploadEvent = (session, id) => kvs.get(`up:ev:${session}:${id}`);
export const setUploadEvent = (session, id, ev) => kvs.set(`up:ev:${session}:${id}`, ev);

export async function addToUploadIndex(session) {
  const index = await getUploadIndex();
  if (!index.includes(session)) await kvs.set('up:drives', [...index, session]);
}

/** Store the MP4 (base64) in chunks; returns the number of chunks. */
export async function setMp4(session, id, b64) {
  let n = 0;
  for (let i = 0; i < b64.length; i += MP4_CHUNK_CHARS) {
    await kvs.set(`up:mp4:${session}:${id}:${n}`, b64.slice(i, i + MP4_CHUNK_CHARS));
    n += 1;
  }
  return n;
}

async function getMp4(session, id, chunks) {
  const parts = [];
  for (let n = 0; n < chunks; n += 1) parts.push(await kvs.get(`up:mp4:${session}:${id}:${n}`));
  return parts.every((p) => typeof p === 'string') ? parts.join('') : null;
}

/** Remove an uploaded drive from staging (not the Jira issues of an import already done). */
export async function deleteUpload(session) {
  const meta = await getUploadMeta(session);
  if (!meta) return { deleted: false };
  for (const id of meta.eventIds) {
    const ev = await getUploadEvent(session, id);
    for (let n = 0; n < (ev?.clip?.mp4Chunks || 0); n += 1) await kvs.delete(`up:mp4:${session}:${id}:${n}`);
    await kvs.delete(`up:ev:${session}:${id}`);
  }
  await kvs.delete(`up:drive:${session}`);
  await kvs.set('up:drives', (await getUploadIndex()).filter((s) => s !== session));
  return { deleted: true };
}

// ---------- one interface for the import ----------

/** Every drive that can be imported: the sample first, then complete uploads (newest last). */
export async function listDrives() {
  const out = [sampleMeta];
  for (const session of await getUploadIndex()) {
    const meta = await getUploadMeta(session);
    if (meta) out.push(meta);
  }
  return out;
}

export async function getDriveMeta(session) {
  if (session === SAMPLE_SESSION) return sampleMeta;
  return getUploadMeta(session);
}

/** The full event at `index`, with frame data URIs and the clip (webp data URI + mp4 base64), as in a pack. */
export async function getEvent(session, index) {
  if (session === SAMPLE_SESSION) return samplePack.events[index] || null;
  const meta = await getUploadMeta(session);
  const id = meta?.eventIds?.[index];
  if (!id) return null;
  const ev = await getUploadEvent(session, id);
  if (!ev) return null;
  const frames = await Promise.all(ev.frames.map(async (f) => ({ ...f, data_uri: await store.getFrame(session, f.seq) })));
  let clip = null;
  if (ev.clip) {
    const { mp4Chunks, ...rest } = ev.clip;
    clip = { ...rest, webp: await store.getClip(session, id), mp4: mp4Chunks ? await getMp4(session, id, mp4Chunks) : null };
  }
  return { ...ev, frames, clip };
}
