// Requirements and their machine-checkable acceptance criteria, plus the checks that run on real drive data.
//
// A requirement is a Jira issue (Task + label `iv-requirement`) whose issue property holds the definition
// below. Events test a requirement when a human has confirmed or corrected them and the human's event type
// matches `appliesTo`. Each criterion says where it can be checked:
//   'real' — on the recorded drive, from the CAN window stored with the event (works today)
//   'sim'  — only in the closed-loop MATLAB simulation (stop-line distance, deceleration of the controller)
// Real-drive results are a baseline: they show what the human driver did in the scenario the controller will
// be tested on. Simulation results arrive later through the results contract.

export const REQUIREMENT_LABEL = 'iv-requirement';

export const REQUIREMENTS = [
  {
    reqId: 'REQ-STOP-01',
    title: 'Full stop at stop signs',
    text:
      'At a stop sign the vehicle shall come to a complete stop before the stop line, braking no harder ' +
      'than a comfortable limit.',
    appliesTo: { type: 'stop_sign' },
    criteria: [
      {
        id: 'min_speed', text: 'Lowest speed at the stop sign ≤ 0.5 mph', where: ['real', 'sim'],
        metric: 'min_speed_mph', op: '<=', value: 0.5, unit: 'mph',
      },
      {
        id: 'stop_line', text: 'Stops 0–3 m before the stop line', where: ['sim'],
        metric: 'stop_gap_m', op: 'between', value: [0, 3], unit: 'm',
      },
      {
        id: 'decel', text: 'Peak deceleration ≤ 3.0 m/s² (comfort)', where: ['sim'],
        metric: 'peak_decel_mps2', op: '<=', value: 3.0, unit: 'm/s²',
      },
    ],
  },
  {
    reqId: 'REQ-TURN-01',
    title: 'Signal before turning',
    text:
      'Before a turn, the turn signal for that direction shall be on for at least 2 s before the steering ' +
      'wheel passes 90°. Checked on real drives only: the controller under test is longitudinal.',
    appliesTo: { type: 'turn' },
    criteria: [
      {
        id: 'blinker_lead', text: 'Blinker on ≥ 2.0 s before the wheel passes 90°', where: ['real'],
        metric: 'blinker_lead_s', op: '>=', value: 2.0, unit: 's',
      },
    ],
  },
];

export const requirementById = (reqId) => REQUIREMENTS.find((r) => r.reqId === reqId);

/** Requirements an event with this human label tests (none when there is no label, e.g. pending/rejected). */
export const requirementsFor = (label) => (label ? REQUIREMENTS.filter((r) => r.appliesTo.type === label.type) : []);

/** "≤ 0.5 mph", "0–3 m", "≥ 2.0 s" */
export function thresholdText(c) {
  if (c.op === 'between') return `${c.value[0]}–${c.value[1]} ${c.unit}`;
  return `${{ '<=': '≤', '>=': '≥', '<': '<', '>': '>' }[c.op]} ${c.value} ${c.unit}`;
}

export function compare(c, v) {
  switch (c.op) {
    case '<=': return v <= c.value;
    case '>=': return v >= c.value;
    case '<': return v < c.value;
    case '>': return v > c.value;
    case 'between': return v >= c.value[0] && v <= c.value[1];
    default: throw new Error(`Unknown operator ${c.op}`);
  }
}

// ---------- metrics on the real drive (CAN window ±5 s around the event, about 3 rows/s) ----------

const STOP_PAD_S = 0.5;      // the stop can sit just outside the labelled interval
const WHEEL_TURN_DEG = 90;   // "the wheel passes 90°"
const LOOKBACK_S = 5.0;      // the CAN window starts 5 s before the event; longer leads read as "≥ x s"

/** Lowest speed (mph) at the event, with the CAN row it was read from. */
function minSpeed(rows, ev) {
  const near = rows.filter((r) => r.t_s >= ev.t_start - STOP_PAD_S && r.t_s <= ev.t_end + STOP_PAD_S && r.mph != null);
  if (!near.length) return { missing: 'no CAN rows at the event' };
  const low = near.reduce((a, b) => (b.mph < a.mph ? b : a));
  return { value: low.mph, t: low.t_s, canRow: low.can_row, detail: `lowest ${low.mph.toFixed(2)} mph at ${low.t_s.toFixed(1)} s` };
}

/**
 * How long the blinker for the turn's side had been on when the wheel first passed 90° that way.
 * GM sign convention: steering positive = left, negative = right (checked on c12, a real right turn).
 */
function blinkerLead(rows, ev, side) {
  if (side !== 'left' && side !== 'right') return { missing: 'the turn has no side' };
  const turned = (r) => r.steer_deg != null && (side === 'left' ? r.steer_deg >= WHEEL_TURN_DEG : r.steer_deg <= -WHEEL_TURN_DEG);
  const from = ev.t_start - 2;
  const cross = rows.find((r) => r.t_s >= from && r.t_s <= ev.t_end + 2 && turned(r));
  if (!cross) return { missing: `the wheel never passed ${WHEEL_TURN_DEG}° ${side}` };

  // Walk back from the crossing while the blinker shows the turn's side.
  const before = rows.filter((r) => r.t_s <= cross.t_s).reverse();
  let start = null;
  for (const r of before) {
    if (r.blinker !== side) break;
    start = r;
  }
  if (!start) {
    return {
      value: 0, t: cross.t_s, canRow: cross.can_row,
      detail: `no ${side} blinker when the wheel passed ${WHEEL_TURN_DEG}° at ${cross.t_s.toFixed(1)} s`,
    };
  }
  const lead = cross.t_s - start.t_s;
  const capped = start === before[before.length - 1] && lead >= LOOKBACK_S - 0.5;
  return {
    value: lead, t: cross.t_s, canRow: cross.can_row,
    detail: `${side} blinker on ${capped ? '≥ ' : ''}${lead.toFixed(1)} s before the wheel passed ${WHEEL_TURN_DEG}° at ${cross.t_s.toFixed(1)} s`,
  };
}

const REAL_METRICS = {
  min_speed_mph: (rows, ev) => minSpeed(rows, ev),
  blinker_lead_s: (rows, ev, label) => blinkerLead(rows, ev, label.side),
};

/**
 * Check one requirement against one event's recorded data.
 * evidence: the stored evidence (t_start, t_end, can_window); label: the human's {type, detail, side}.
 * Returns one result per criterion: status 'pass' | 'fail' | 'unknown' (data missing) | 'sim' (simulation only).
 */
export function checkOnRealDrive(req, evidence, label) {
  const rows = evidence.can_window || [];
  return req.criteria.map((c) => {
    const base = { criterionId: c.id, text: c.text, threshold: thresholdText(c) };
    if (!c.where.includes('real')) return { ...base, status: 'sim', detail: 'checked in simulation' };
    const m = REAL_METRICS[c.metric]?.(rows, evidence, label);
    if (!m || m.missing) return { ...base, status: 'unknown', detail: m?.missing || 'no metric' };
    return { ...base, status: compare(c, m.value) ? 'pass' : 'fail', value: m.value, t: m.t, canRow: m.canRow, detail: m.detail };
  });
}

/** One status for a list of criterion results: fail beats unknown beats pass; 'sim'-only rows are ignored. */
export function overallStatus(results) {
  const real = results.filter((r) => r.status !== 'sim');
  if (!real.length) return 'sim';
  if (real.some((r) => r.status === 'fail')) return 'fail';
  if (real.some((r) => r.status === 'unknown')) return 'unknown';
  return 'pass';
}
