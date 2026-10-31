// Event vocabulary, the same as the Nebius labelling guide (data/eval/LABELLING.md) and the agent's schema.
// Shared by the backend (validation of human corrections) and the frontend (the Correct form).

export const EVENT_TYPES = {
  stop_sign: { label: 'Stop sign', details: ['full_stop', 'rolling_stop', 'no_stop'], sides: [''] },
  other_stop: { label: 'Other stop', details: [''], sides: [''] },
  turn: { label: 'Turn', details: ['blinker', 'late_blinker', 'no_blinker'], sides: ['left', 'right'] },
  curve: { label: 'Curve', details: [''], sides: ['left', 'right'] },
  lane_departure: { label: 'Lane departure', details: [''], sides: ['left', 'right'] },
};

export const DETAIL_LABELS = {
  full_stop: 'full stop',
  rolling_stop: 'rolling stop',
  no_stop: 'no stop',
  blinker: 'blinker',
  late_blinker: 'late blinker',
  no_blinker: 'no blinker',
};

/** "Stop sign · full stop · 296.0 s" / "Turn left · no blinker · 12.3 s" */
export function eventTitle({ type, detail, side, t_start }) {
  const base = EVENT_TYPES[type]?.label || type;
  const head = side ? `${base} ${side}` : base;
  const parts = [head, DETAIL_LABELS[detail]].filter(Boolean);
  return `${parts.join(' · ')} · ${Number(t_start).toFixed(1)} s`;
}

/** Throws unless {type, detail, side} is a valid combination. */
export function checkCombination({ type, detail, side }) {
  const t = EVENT_TYPES[type];
  if (!t) throw new Error(`Unknown event type "${type}".`);
  if (!t.details.includes(detail || '')) throw new Error(`"${detail}" is not a valid detail for ${t.label}.`);
  if (!t.sides.includes(side || '')) throw new Error(`"${side}" is not a valid side for ${t.label}.`);
}
