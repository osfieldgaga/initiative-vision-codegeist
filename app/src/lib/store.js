// App storage (Forge KVS). Jira issue properties are capped at 32 KB, and one event's evidence (claims,
// CAN window, candidate stats) can reach about 27 KB, so the evidence lives here (240 KiB per value) and the
// issue property only keeps the small, searchable fields.
//
// Keys:
//   ev:<session>:<eventId>     event evidence without frames (claims, can_window, frames_checked, candidate…)
//   fr:<session>:<seq>         one key frame as a data URI (about 60 KB)
//   clip:<session>:<eventId>   the 3–5 s looping preview (animated WebP data URI, at most about 160 KB;
//                              the exporter shrinks it to fit). The full-quality MP4 is a Jira attachment.
//   issue:<session>:<eventId>  the Jira issue key created for the event (makes the import idempotent)
//   req:<projectKey>:<reqId>   the Jira issue key of a requirement in that project
//   drive:<session>            { projectKey, epicKey, eventIds, importedAt, packVersion }
import { kvs } from '@forge/kvs';

const ev = (s, id) => `ev:${s}:${id}`;
const fr = (s, seq) => `fr:${s}:${seq}`;
const clp = (s, id) => `clip:${s}:${id}`;
const iss = (s, id) => `issue:${s}:${id}`;
const drv = (s) => `drive:${s}`;
const rq = (p, id) => `req:${p}:${id}`;

export const getEvidence = (session, id) => kvs.get(ev(session, id));
export const setEvidence = (session, id, value) => kvs.set(ev(session, id), value);
export const getFrame = (session, seq) => kvs.get(fr(session, seq));
export const setFrame = (session, seq, dataUri) => kvs.set(fr(session, seq), dataUri);
export const getClip = (session, id) => kvs.get(clp(session, id));
export const setClip = (session, id, dataUri) => kvs.set(clp(session, id), dataUri);
export const getIssueKey = (session, id) => kvs.get(iss(session, id));
export const setIssueKey = (session, id, key) => kvs.set(iss(session, id), key);
export const getDrive = (session) => kvs.get(drv(session));
export const setDrive = (session, value) => kvs.set(drv(session), value);
export const getRequirementKey = (projectKey, reqId) => kvs.get(rq(projectKey, reqId));
export const setRequirementKey = (projectKey, reqId, key) => kvs.set(rq(projectKey, reqId), key);
