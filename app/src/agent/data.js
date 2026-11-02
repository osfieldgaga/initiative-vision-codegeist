// One drive's data for the review agent, from an agent-data file (pipeline/export_agent_data.py).
// Mirrors agent.Session in the Python agent: frames, the ~3 fps timeline the model reads, earlier
// rerun_vision rows, and the CAN signals the validator recomputes details from.

export class AgentData {
  constructor(d) {
    if (d?.format !== 'initiative-vision/agent-data/1') throw new Error('Not an agent-data file (initiative-vision/agent-data/1).');
    this.session = d.session;
    this.spec = d.spec;
    this.candidates = d.candidates || [];
    // frames: seq -> { file, ts_ns, t }   (t = (ts - t0) / 1e9 exactly as Python computes it)
    this.frames = new Map();
    const { t0_ns: t0, seqs, dts_ns: dts, dir } = d.frames;
    this.t0_ns = BigInt(t0);
    this.end = -Infinity;
    for (let i = 0; i < seqs.length; i += 1) {
      const ts = this.t0_ns + BigInt(dts[i]);
      const name = `${String(seqs[i]).padStart(8, '0')}_${ts}.jpg`;
      const t = dts[i] / 1e9;
      this.frames.set(seqs[i], { file: name, path: dir ? `${dir}/${name}` : name, t });
      if (t > this.end) this.end = t;
    }
    // rows: seq -> { view, t_s, stop, frame }; timeline keeps drive order for get_window
    this.columns = d.timeline.columns;
    this.timeline = toRows(d.timeline);
    this.rows = new Map(this.timeline.map((r) => [r.seq, r]));
    for (const r of toRows(d.full)) if (!this.rows.has(r.seq)) this.rows.set(r.seq, r);
    for (const r of this.rows.values()) r.frame = this.frames.get(r.seq)?.file;
    // CAN change points: [{ t, v }] per signal
    this.can = {};
    for (const name of ['speed_mps', 'blinker', 'steering_deg']) {
      const s = d.can[name];
      this.can[name] = s.dts_ns.map((x, i) => ({ t: x / 1e9, v: s.v[i] }));
    }
  }

  /** Timeline rows with t0 <= t_s <= t1, in drive order (Session.window). */
  window(t0, t1) {
    return this.timeline.filter((r) => t0 <= r.t_s && r.t_s <= t1);
  }

  /**
   * Every value a signal takes in [t0, t1], starting with its state at t0 (Session.can_series): the last
   * row at or before t0 (or the first row), then every row up to t1. Change points give the same set.
   * Nulls stand for NaN.
   */
  canSeries(name, t0, t1) {
    const pts = this.can[name];
    if (!pts.length || t1 < pts[0].t) return [];
    let j0 = 0;
    for (let j = 0; j < pts.length && pts[j].t <= t0; j += 1) j0 = j;
    const out = [pts[j0].v];
    for (let j = j0 + 1; j < pts.length && pts[j].t <= t1; j += 1) out.push(pts[j].v);
    return out;
  }
}

function toRows(block) {
  const cols = block.columns;
  return block.rows.map((vals, i) => {
    const view = {};
    cols.forEach((c, k) => { view[c] = vals[k]; });
    return { seq: view.seq, view, t_s: block.t_s[i], stop: block.stop_seen[i] };
  });
}
