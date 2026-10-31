// Rovo actions for the "Drive analyst" agent.
// Spike: get_window answers from the CAN windows in the bundled sample pack.
import samplePack from '../data/sample-pack.json';

// Every CAN row in the pack, de-duplicated and in time order.
const ROWS = (() => {
  const bySeq = new Map();
  for (const e of samplePack.events) for (const r of e.can_window) bySeq.set(r.seq, r);
  return [...bySeq.values()].sort((a, b) => a.t_s - b.t_s);
})();

/**
 * get_window(t0, t1): the fused CAN rows (about 3 per second) between t0 and t1 seconds into the drive.
 * The pack holds the CAN around each event (±5 s), not the whole drive, so gaps are reported.
 */
export async function getWindow(payload) {
  const t0 = Number(payload?.t0);
  const t1 = Number(payload?.t1);
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0) {
    return { error: 't0 and t1 must be numbers with t0 <= t1 (seconds from drive start).' };
  }
  const rows = ROWS.filter((r) => r.t_s >= t0 && r.t_s <= t1);
  return {
    session: samplePack.session,
    note: rows.length ? undefined : `No CAN data stored for ${t0}–${t1} s (only the windows around events are kept).`,
    columns: ['t_s', 'seq', 'mph', 'brake', 'blinker', 'standstill', 'steer_deg', 'can_row'],
    rows: rows.map((r) => [r.t_s, r.seq, r.mph, r.brake, r.blinker, r.standstill, r.steer_deg, r.can_row]),
  };
}
