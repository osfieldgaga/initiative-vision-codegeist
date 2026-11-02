// The code validator: a port of validate() in the Python agent (agent.py), word for word, so the app
// rejects exactly what the evaluated agent rejected. Nothing the model says is taken on trust: every claim
// must match the source data, and the stop detail, blinker detail and steering side are recomputed from
// the CAN log. Parity: app/test/agent-parity.test.mjs runs 1,351 cases recorded from the Python validator.
import { pyEq, pyFixed, pyFloat, pyRepr, pyStr, pyStrip, splitlines } from './py.js';

/** norm(): text lowered and stripped; "none"/"null"/"" -> null, "true"/"false" -> booleans. */
export function norm(x) {
  if (typeof x === 'string') {
    const s = pyStrip(x).toLowerCase();
    const map = { none: null, null: null, '': null, true: true, false: false };
    return Object.prototype.hasOwnProperty.call(map, s) ? map[s] : s;
  }
  return x === undefined ? null : x;
}

/** The part of a look_at_frames answer about one frame: its "Frame <seq>:" lines, else the whole answer. */
export function about(answer, seq) {
  const re = new RegExp(`^\\W*frame\\s+${seq}\\b`, 'i');
  const lines = splitlines(answer).filter((ln) => re.test(pyStrip(ln)));
  return lines.length ? lines.join('\n') : answer;
}

function claimValue(row, field) {
  if (field === 'vision_stop_sign') return row.stop;
  return row.view[field] ?? null;
}

const nanmin = (xs) => {
  const v = xs.filter((x) => x !== null && !Number.isNaN(x));
  return v.length ? Math.min(...v) : NaN;
};
const nanmaxOr = (xs, initial) => {
  const v = xs.filter((x) => x !== null && !Number.isNaN(x));
  return v.length ? Math.max(initial, ...v) : initial;
};

/**
 * [problem] with an emitted event; empty means every claim and derived detail matches the source.
 * answers: [[seqs, answer], ...] from look_at_frames (null = the tool isn't available).
 */
export function validate(ev, data, answers = null) {
  const S = data.spec;
  const C = S.constants;
  const TYPES = new Map(S.types.map(([t, ds]) => [t, ds]));
  const SIDED = new Set(S.sided);
  const FLOAT_FIELDS = new Set(S.float_fields);
  const errors = [];
  const typ = ev.type ?? null;
  const side = ev.side || '';
  const detail = ev.detail || '';
  const verdict = ev.verdict ?? null;
  if (!['confirmed', 'corrected', 'rejected'].includes(verdict)) return ['verdict must be confirmed, corrected or rejected'];
  if (!TYPES.has(typ)) return [`type must be one of ${[...TYPES.keys()].join(', ')}`];
  let t0;
  let t1;
  try {
    if (!('t_start' in ev) || !('t_end' in ev)) throw new Error('KeyError');
    t0 = pyFloat(ev.t_start);
    t1 = pyFloat(ev.t_end);
  } catch {
    return ['t_start and t_end must be numbers (seconds)'];
  }
  const end = data.end;
  if (!(t0 >= 0 && t0 <= t1 && t1 <= end + 1)) errors.push(`need 0 <= t_start <= t_end <= ${pyFixed(end, 1)}`);
  const claims = ev.claims || [];
  if (!(claims.length >= 1 && claims.length <= C.MAX_CLAIMS)) {
    errors.push(`cite 1 to ${C.MAX_CLAIMS} claims, the ones that decide the event (you gave ${claims.length})`);
  }
  const rowOf = (seq) => (typeof seq === 'number' || typeof seq === 'boolean' ? data.rows.get(Number(seq)) : undefined);
  for (const c of claims) {
    const seq = c.seq ?? null;
    const field = c.field ?? null;
    const row = rowOf(seq);
    if (!row) {
      errors.push(`claim seq ${pyStr(seq)}: no data for that frame (cite seqs from get_window or rerun_vision)`);
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(S.fields, field)) {
      errors.push(`claim seq ${pyStr(seq)}: unknown field ${pyRepr(field)}`);
      continue;
    }
    if (field === 'frame_check') {
      const said = (answers || []).filter(([q]) => q.includes(Number(seq))).map(([, a]) => about(a, seq));
      const v = norm(pyStr(c.value ?? null));
      if (!said.some((a) => v && typeof norm(a) === 'string' && norm(a).includes(v))) {
        errors.push(`claim seq ${pyStr(seq)}: frame_check must quote an answer look_at_frames gave for that frame`);
      }
      continue;
    }
    if (!(t0 - C.CLAIM_PAD_S <= row.t_s && row.t_s <= t1 + C.CLAIM_PAD_S)) {
      errors.push(`claim seq ${pyStr(seq)} (t=${pyFixed(row.t_s, 1)}) is far from the event ${pyFixed(t0, 1)}-${pyFixed(t1, 1)}`);
    }
    let got = norm(c.value ?? null);
    const want = norm(claimValue(row, field));
    const tol = S.fields[field];
    let ok;
    if (tol !== null) {
      try { got = pyFloat(got); } catch { /* keep the text: not a number */ }
      ok = typeof got === 'number' && want !== null && Math.abs(got - want) <= tol;
    } else {
      ok = pyEq(got, want);
    }
    if (!ok) {
      errors.push(`claim seq ${pyStr(seq)}: ${field} is ${pyRepr(want, FLOAT_FIELDS.has(field))} in the data, not ${pyRepr(c.value ?? null)}`);
    }
  }
  if (verdict === 'rejected') return errors;
  const inSpan = claims.some((c) => {
    const r = rowOf(c.seq ?? null);
    return r && t0 - 1 <= r.t_s && r.t_s <= t1 + 1;
  });
  if (!inSpan) errors.push("cite at least one sample inside the event's time span");
  if (SIDED.has(typ) && !['left', 'right'].includes(side)) errors.push(`${typ} needs side left or right`);
  if (!SIDED.has(typ) && side) errors.push(`${typ} has no side`);
  const allowed = TYPES.get(typ);
  if (!allowed.includes(detail)) {
    const names = allowed.filter((d) => d !== '').sort();
    errors.push(`detail for ${typ} must be ${names.join(' / ') || '(empty)'}`);
  }
  if (errors.length) return errors;

  if (answers !== null && S.vision_types.includes(typ)) {
    const times = answers.flatMap(([seqs]) => seqs.map((q) => data.frames.get(q).t));
    if (!times.some((t) => t0 - C.LOOK_BEFORE_S <= t && t <= t1)) {
      errors.push(`a ${typ} rests on vision, which can be wrong: look_at_frames at frames of this event first`);
    }
  }
  if (typ === 'stop_sign') {
    const v = nanmin(data.canSeries('speed_mps', t0, t1)) * C.MPH_PER_MPS;
    const want = v <= C.STOPPED_MPH ? 'full_stop' : v < C.ROLLING_MPH ? 'rolling_stop' : 'no_stop';
    if (detail !== want) errors.push(`slowest speed in ${pyFixed(t0, 1)}-${pyFixed(t1, 1)} s is ${pyFixed(v, 1)} mph (CAN log), so detail is ${want}`);
  }
  if (typ === 'turn' || typ === 'lane_change') {
    const code = { left: 1, right: 2 }[side];
    const before = data.canSeries('blinker', t0 - C.BLINKER_BEFORE_S, t0 + 0.5).some((x) => x === code);
    const during = data.canSeries('blinker', t0, t1).some((x) => x === code);
    const want = before ? 'blinker' : during ? 'late_blinker' : 'no_blinker';
    if (detail !== want) {
      errors.push(`${side} blinker in the CAN log: ${before ? 'on' : 'off'} in the ${pyFixed(C.BLINKER_BEFORE_S, 0)} s `
        + `before t_start, ${during ? 'on' : 'off'} during, so detail is ${want}`);
    }
  }
  if (typ === 'turn' || typ === 'curve') {
    const sign = side === 'left' ? 1 : -1;
    const steer = data.canSeries('steering_deg', t0, t1).map((x) => (x === null ? null : x * sign));
    const need = typ === 'turn' ? C.TURN_MIN_DEG : C.CURVE_MIN_DEG;
    if (!(nanmaxOr(steer, -Infinity) >= need)) {
      errors.push(`steering never reaches ${pyFixed(need, 0)} deg to the ${side} in ${pyFixed(t0, 1)}-${pyFixed(t1, 1)} s (CAN log)`);
    }
  }
  return errors;
}
