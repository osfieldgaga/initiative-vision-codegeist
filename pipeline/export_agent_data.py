#!/usr/bin/env python3
"""Export what the in-app review agent needs for one drive, from the Nebius repo (read-only).

    python3 -I -B pipeline/export_agent_data.py <privacy_session_dir> --nebius-dir ../Nebius/_aws-to-nebius \
        [--out app/src/data/sample-agent.json]

The Forge app runs the Nemotron review loop in JavaScript (app/src/agent/). To behave exactly like the
evaluated Python agent (src/scripts/agent.py) it needs the same inputs, and this script takes them from the
Python code itself instead of copying them by hand:

    spec        the system prompt (with the labelling definitions), tool schemas, VL prompt, models and
                constants, read from agent.py
    frames      every frame's seq and timestamp (drive time = (timestamp_ns - t0_ns) / 1e9)
    timeline    the fused ~3 fps timeline as agent.view() shows it to the model, plus the unrounded t_s and
                whether the sign reader saw a stop sign (the "vision_stop_sign" claim field)
    full        rows rerun_vision produced earlier (agent/vision_full.jsonl), used to check claims on them
    can         the CAN signals the validator recomputes details from (speed_mps, blinker, steering_deg) as
                change points: every row where the value changes, so "the state at t" and "every value in
                [t0, t1]" are the same as on the full-rate log
    candidates  the briefs the agent was given (id, type, times, side, detail, rule, stats, key_seqs)

Privacy: refuses anything but a privacy copy (PRIVACY.md present), and writes no GPS, no VIN and no raw CAN:
only three decoded signals, a timeline without positions, and the agent's text.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

FORMAT = "initiative-vision/agent-data/1"
CAN_SIGNALS = ("speed_mps", "blinker", "steering_deg")


def change_points(track, name):
    """(dts_ns, value) at row 0 and at every row whose value differs from the previous row (NaN -> None)."""
    vals = track.values[name]
    dts = (track.ts_ns - track.ts_ns[0]).tolist()  # offsets, re-based below
    out_d, out_v, prev = [], [], object()
    for i, v in enumerate(vals.tolist()):
        v = None if (v is None or (isinstance(v, float) and math.isnan(v))) else v
        if i == 0 or v != prev:
            out_d.append(dts[i])
            out_v.append(v)
            prev = v
    return out_d, out_v


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("session_dir")
    p.add_argument("--nebius-dir", required=True, help="the initiative-vision-nebius checkout (read only)")
    p.add_argument("--out", default="app/src/data/sample-agent.json")
    args = p.parse_args(argv)

    session = Path(args.session_dir).resolve()
    if not (session / "PRIVACY.md").exists():
        raise SystemExit(f"{session} is not a privacy copy (no PRIVACY.md): run privacy_package.py first")
    nebius = Path(args.nebius_dir).resolve()
    sys.path.insert(0, str(nebius))
    sys.path.insert(0, str(nebius / "src" / "scripts"))
    import agent  # noqa: E402  (the evaluated Python agent; imported, never modified)
    from label_events import SIDED, TYPES  # noqa: E402

    run_dir = nebius / "runs" / session.name
    sess = agent.Session(session, run_dir)
    track = sess.track

    # --- frames ---
    frame_rows = sorted(sess.frames.items())
    t0_ns = int(frame_rows[0][1][1]) - int(round(frame_rows[0][1][2] * 1e9))
    for seq, (name, ts_ns, t) in frame_rows:  # the JS derives names and times; prove it gets them right
        assert name.endswith(f"{seq:08d}_{ts_ns}.jpg"), name
        assert (ts_ns - t0_ns) / 1e9 == t, (seq, t)
    frames = {"t0_ns": t0_ns, "seqs": [s for s, _ in frame_rows], "dts_ns": [f[1] - t0_ns for _, f in frame_rows],
              "dir": str(Path(frame_rows[0][1][0]).parent) if "/" in frame_rows[0][1][0] else ""}

    # --- timeline and rerun rows, as the model sees them ---
    def rows_block(rows):
        views = [agent.view(r) for r in rows]
        cols = list(views[0]) if views else []
        for r in rows:
            assert r["frame"] == Path(sess.frames[r["seq"]][0]).name, r["seq"]
        return {"columns": cols, "rows": [[v[c] for c in cols] for v in views],
                "t_s": [r["t_s"] for r in rows],
                "stop_seen": [agent.claim_value(r, "vision_stop_sign") for r in rows]}

    timeline_seqs = {r["seq"] for r in sess.timeline}
    full_rows = [r for s, r in sorted(sess.rows.items()) if s not in timeline_seqs]

    # --- CAN change points, on the same clock as the frames ---
    track_t0 = int(track.ts_ns[0])
    assert all(math.isclose(t, (int(ts) - t0_ns) / 1e9) for t, ts in zip(track.t[:5], track.ts_ns[:5]))
    can = {"t0_ns": t0_ns, "first_dts_ns": track_t0 - t0_ns}
    for name in CAN_SIGNALS:
        d, v = change_points(track, name)
        can[name] = {"dts_ns": [x + track_t0 - t0_ns for x in d], "v": v}

    cands = json.loads((run_dir / "candidates.json").read_text())
    briefs = []
    for c in cands:
        b = {k: c[k] for k in ("id", "type", "t_start", "t_end", "side", "detail", "rule")}
        b["stats"] = c["evidence"]["stats"]
        b["key_seqs"] = c["evidence"]["key_seqs"]
        briefs.append(b)

    spec = {
        "system": agent.SYSTEM.format(definitions=agent.definitions()),
        "tools": agent.TOOLS,
        "vl_prompt": agent.VL_PROMPT,
        "models": {"super": agent.tf.SUPER, "vl": agent.tf.VL},
        "constants": {k: getattr(agent, k) for k in (
            "MAX_TURNS", "MAX_EMITS", "MAX_WINDOW_S", "MAX_ROWS", "MAX_RERUN_S", "MAX_FRAMES", "MAX_CLAIMS",
            "MPH_PER_MPS", "STOPPED_MPH", "ROLLING_MPH", "BLINKER_BEFORE_S", "TURN_MIN_DEG", "CURVE_MIN_DEG",
            "CLAIM_PAD_S", "LOOK_BEFORE_S")},
        "fields": agent.FIELDS,
        "float_fields": ["mph", "steer", "accel", "offset_m"],
        "types": [[t, sorted(TYPES[t])] for t in TYPES],  # in agent.py's order (error messages list them)
        "sided": sorted(SIDED),
        "vision_types": list(agent.VISION_TYPES),
        "details": agent.DETAILS,
    }

    out = {"format": FORMAT, "session": session.name, "source": "agent.py of initiative-vision-nebius (read only)",
           "spec": spec, "frames": frames, "timeline": rows_block(sess.timeline), "full": rows_block(full_rows),
           "can": can, "candidates": briefs}
    text = json.dumps(out, separators=(",", ":"))
    for bad in ("latitude", "longitude", "gps", "vin"):
        assert f'"{bad}' not in text.lower(), f"privacy: {bad} key found"
    Path(args.out).write_text(text)
    print(f"{len(frames['seqs'])} frames, {len(sess.timeline)} timeline rows, {len(full_rows)} rerun rows, "
          + ", ".join(f"{n} {len(can[n]['v'])} changes" for n in CAN_SIGNALS)
          + f"; {len(briefs)} candidates; {len(text) / 1e6:.2f} MB -> {args.out}")


if __name__ == "__main__":
    main()
