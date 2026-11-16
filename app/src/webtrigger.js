// The upload web trigger. pipeline/upload_drive.py sends evidence packs (one event per request) and
// simulation runs here. Everything is only **staged** in app storage: nothing is written to Jira from this
// function. A person imports staged drives and loads staged runs from the project page, so every Jira write
// still runs as that user, with Jira's permissions.
//
// Web trigger URLs are public and not authenticated by Forge, so every request must carry
//   Authorization: Bearer <token>
// where the token is the encrypted Forge variable IV_UPLOAD_TOKEN (never in git; the uploader reads it from
// the IV_UPLOAD_TOKEN environment variable). Limits: 5 MB per request, 55 s per invocation.
//
// Request body: JSON { op, ... }
//   ping                                         check the URL and the token
//   beginDrive   { pack: { session, source, drive, eventIds, packVersion, privacy, sim? } }
//                sim (synthetic drives only, privacy.synthetic): { kind: 'simulated', scenario, controller,
//                metrics, truth } from sim/matlab/run_scenario.m
//   event        { session, event: { ...event, frames: [{seq,file,t_s,data_uri}], clip: {t0,t1,frames,webp,mp4} } }
//   finishDrive  { session }                     checks every event arrived, then marks the drive complete
//   deleteDrive  { session }                     removes a staged upload (not Jira issues)
//   simRun       { run }                          contract initiative-vision/sim-run/1, validated on arrival
//   deleteSimRun { runId }
import crypto from 'crypto';
import {
  SAMPLE_SESSION, addToUploadIndex, deleteUpload, getUploadEvent, getUploadMeta, setMp4, setUploadEvent, setUploadMeta,
} from './drives';
import * as store from './lib/store';
import { validateRun } from './lib/simContract';
import { EVENT_TYPES } from './lib/vocab';
import { deleteStagedRun, stageRun } from './sim';

const SESSION_RE = /^[0-9]{8}T[0-9]{6}Z-[A-Za-z0-9]{2,12}$/;   // e.g. 20261022T164127Z-084b
const EVENT_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_EVENTS = 500;
// Defence in depth for the privacy rule (no GPS, no VIN): the uploader refuses these too.
const FORBIDDEN_KEYS = /"(lat|lon|lng|latitude|longitude|gps[a-z_]*|vin)"\s*:/i;

const reply = (statusCode, body) => ({
  statusCode,
  headers: { 'Content-Type': ['application/json'] },
  body: JSON.stringify(body),
});

/** Header lookup that ignores case (the platform passes header names through as sent). */
function header(request, name) {
  const key = Object.keys(request.headers || {}).find((k) => k.toLowerCase() === name);
  const v = key ? request.headers[key] : null;
  return Array.isArray(v) ? v[0] : v;
}

/** Constant-time comparison of the bearer token with the IV_UPLOAD_TOKEN Forge variable. */
function authorised(request) {
  const expected = process.env.IV_UPLOAD_TOKEN;
  if (!expected || expected.length < 32) return false; // not configured: refuse everything
  const auth = header(request, 'authorization') || '';
  const given = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

class BadRequest extends Error {}
const need = (cond, msg) => { if (!cond) throw new BadRequest(msg); };

function checkSession(session) {
  need(typeof session === 'string' && SESSION_RE.test(session), 'session must look like 20261022T164127Z-084b');
  need(session !== SAMPLE_SESSION, 'that session is the bundled sample drive; it cannot be uploaded');
}

const str = (v, n) => String(v ?? '').slice(0, n);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const SEMVER_RE = /^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/;

/** The simulation block of a synthetic drive (sim/matlab/run_scenario.m via export_pack.py), validated. */
function checkSim(sim) {
  need(sim && sim.kind === 'simulated', 'sim.kind must be "simulated"');
  need(/^[A-Za-z0-9_-]{1,20}$/.test(sim.scenario?.id || ''), 'sim.scenario.id: 1-20 chars [A-Za-z0-9_-]');
  need(SEMVER_RE.test(sim.controller?.version || ''), 'sim.controller.version must be MAJOR.MINOR.PATCH');
  const truth = Array.isArray(sim.truth) ? sim.truth.slice(0, 50) : [];
  for (const t of truth) need(EVENT_TYPES[t.type], `sim.truth: unknown event type "${t.type}"`);
  return {
    kind: 'simulated',
    scenario: {
      id: sim.scenario.id, title: str(sim.scenario.title, 160), scene: str(sim.scenario.scene, 80),
      approach_mph: num(sim.scenario.approach_mph),
    },
    controller: { name: str(sim.controller.name, 80), version: sim.controller.version },
    metrics: Object.fromEntries(['min_speed_mph', 'stop_gap_m', 'peak_decel_mps2'].map((k) => [k, num(sim.metrics?.[k])])),
    truth: truth.map((t) => ({
      type: t.type, detail: str(t.detail, 40), side: str(t.side, 10), t_start: num(t.t_start), t_end: num(t.t_end),
    })),
    toolchain: str(sim.toolchain, 40),
  };
}

async function beginDrive({ pack }) {
  need(pack && typeof pack === 'object', 'pack is required');
  checkSession(pack.session);
  const synthetic = pack.privacy?.synthetic === true && pack.privacy?.privacyCopy === false;
  need(pack.privacy?.privacyCopy === true || synthetic,
    'only privacy copies or synthetic drives can be uploaded (privacy.privacyCopy or privacy.synthetic must be true)');
  const sim = synthetic ? checkSim(pack.sim) : null;
  need(Array.isArray(pack.eventIds) && pack.eventIds.length > 0 && pack.eventIds.length <= MAX_EVENTS,
    `eventIds: 1–${MAX_EVENTS} event ids`);
  need(pack.eventIds.every((id) => EVENT_ID_RE.test(id)), 'event ids must match [A-Za-z0-9_-]{1,40}');
  need(new Set(pack.eventIds).size === pack.eventIds.length, 'event ids must be unique');
  const imported = await store.getDrive(pack.session);
  need(!imported, `drive ${pack.session} is already imported into Jira (${imported?.epicKey}); upload it with a new pack version through "Update evidence" later`);
  await setUploadMeta(pack.session, {
    session: pack.session,
    source: String(pack.source || 'privacy copy').slice(0, 200),
    drive: { duration_s: Number(pack.drive?.duration_s) || null, frames: Number(pack.drive?.frames) || null },
    eventIds: pack.eventIds,
    packVersion: Number(pack.packVersion) || 1,
    privacy: synthetic
      ? { privacyCopy: false, synthetic: true, note: String(pack.privacy.note || '').slice(0, 300) }
      : { privacyCopy: true, note: String(pack.privacy.note || '').slice(0, 300) },
    ...(sim ? { sim } : {}),
    origin: 'upload',
    complete: false,
    uploadedAt: new Date().toISOString(),
  });
  await addToUploadIndex(pack.session);
  return { ok: true, session: pack.session, expecting: pack.eventIds.length };
}

async function putEvent({ session, event }) {
  checkSession(session);
  const meta = await getUploadMeta(session);
  need(meta, `beginDrive ${session} first`);
  need(!meta.complete, `drive ${session} is already complete`);
  need(event && meta.eventIds.includes(event.id), 'event.id is not in the drive\'s eventIds');
  need(EVENT_TYPES[event.type], `unknown event type "${event.type}"`);
  need(typeof event.t_start === 'number' && typeof event.t_end === 'number', 't_start and t_end are required');
  need(Array.isArray(event.frames) && event.frames.length <= 8, 'frames: at most 8 key frames');

  const { frames, clip, ...rest } = event;
  for (const f of frames) {
    need(Number.isInteger(f.seq) && typeof f.file === 'string', 'frames need seq and file');
    need(typeof f.data_uri === 'string' && f.data_uri.startsWith('data:image/jpeg;base64,'), 'frames must be JPEG data URIs');
    need(f.data_uri.length < 230 * 1024, `frame ${f.seq} is too large for one storage value`);
  }
  let clipMeta = null;
  if (clip) {
    need(typeof clip.webp === 'string' && clip.webp.startsWith('data:image/webp;base64,') && clip.webp.length < 230 * 1024,
      'clip.webp must be a WebP data URI under 230 KB');
    need(!clip.mp4 || (typeof clip.mp4 === 'string' && /^[A-Za-z0-9+/=]+$/.test(clip.mp4.slice(0, 1000))), 'clip.mp4 must be base64');
    clipMeta = { t0: Number(clip.t0), t1: Number(clip.t1), frames: Number(clip.frames) || null };
  }

  for (const f of frames) await store.setFrame(session, f.seq, f.data_uri);
  if (clip) {
    await store.setClip(session, event.id, clip.webp);
    clipMeta.mp4Chunks = clip.mp4 ? await setMp4(session, event.id, clip.mp4) : 0;
  }
  await setUploadEvent(session, event.id, {
    ...rest,
    frames: frames.map(({ seq, file, t_s }) => ({ seq, file, t_s })),
    clip: clipMeta,
  });
  return { ok: true, session, eventId: event.id };
}

async function finishDrive({ session }) {
  checkSession(session);
  const meta = await getUploadMeta(session);
  need(meta, `unknown drive ${session}`);
  const missing = [];
  for (const id of meta.eventIds) if (!(await getUploadEvent(session, id))) missing.push(id);
  need(!missing.length, `events not received yet: ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? '…' : ''}`);
  await setUploadMeta(session, { ...meta, complete: true, completedAt: new Date().toISOString() });
  return { ok: true, session, events: meta.eventIds.length, next: 'Import it from the Initiative Vision page of a Jira project.' };
}

async function simRun({ run }) {
  const errors = validateRun(run);
  need(!errors.length, `invalid run: ${errors.join('; ')}`);
  return stageRun(run);
}

const OPS = {
  ping: async () => ({ ok: true, app: 'initiative-vision', contracts: ['pack/2', 'sim-run/1'] }),
  beginDrive,
  event: putEvent,
  finishDrive,
  deleteDrive: async ({ session }) => { checkSession(session); return { ok: true, ...(await deleteUpload(session)) }; },
  simRun,
  deleteSimRun: async ({ runId }) => ({ ok: true, ...(await deleteStagedRun(runId)) }),
};

export async function upload(request) {
  if (request.method !== 'POST') return reply(405, { error: 'POST only' });
  if (!authorised(request)) return reply(401, { error: 'missing or wrong bearer token' });
  let body;
  try {
    body = JSON.parse(request.body || '');
  } catch (_) {
    return reply(400, { error: 'the body must be JSON' });
  }
  const op = OPS[body?.op];
  if (!op) return reply(400, { error: `unknown op "${body?.op}"; one of ${Object.keys(OPS).join(', ')}` });
  if (FORBIDDEN_KEYS.test(request.body)) return reply(422, { error: 'refused: the payload has GPS or VIN fields; upload privacy copies only' });
  try {
    return reply(200, await op(body));
  } catch (err) {
    if (err instanceof BadRequest) return reply(422, { error: err.message });
    console.error(`webtrigger ${body.op}: ${err.stack || err.message}`);
    return reply(500, { error: 'internal error, see the app logs' });
  }
}
