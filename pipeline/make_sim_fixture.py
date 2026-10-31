#!/usr/bin/env python3
"""Write hand-made simulation runs for the results contract (docs/sim-results-contract.md).

THESE ARE NOT MATLAB RESULTS. They exist so the Jira side (results panel, requirement matrix, Defects) can be
built and demonstrated before the MATLAB loop runs (week 5). Every run is marked "provenance": "fixture" and
the app shows a "fixture" tag on it. The real recorded runs replace this file.

The story the fixture tells, on c23 (the confirmed full stop at a stop sign, Oct 22):
  controller 1.0.0  nominal ok; late detection overshoots the stop line and brakes too hard; higher approach
                    speed brakes too hard                               -> 2 Defects
  controller 1.1.0  late detection fixed; higher approach speed still brakes too hard
                                                                        -> 1 Defect resolved, 1 still open
Only the approach speed comes from the drive (c23's CAN window); the metrics are chosen by hand and the
traces are drawn from a constant-deceleration profile that matches them.

Usage: python3 -I pipeline/make_sim_fixture.py --pack app/src/data/sample-pack.json \
           --out app/src/data/sample-sim-runs.json
"""
import argparse
import json
from pathlib import Path

MPH = 0.44704          # m/s per mph
START_GAP_M = 40.0     # distance to the stop line when the trace starts
DT = 0.1


def approach_speed_mph(pack: dict, event_id: str) -> float:
    ev = next(e for e in pack["events"] if e["id"] == event_id)
    before = [r["mph"] for r in ev["can_window"] if r["t_s"] <= ev["t_start"] and r["mph"] is not None]
    return round(max(before), 1)


def trace(v0_mph: float, decel: float, final_gap: float) -> dict:
    """Constant speed, then constant deceleration to a stop `final_gap` m before (or past, if < 0) the line."""
    v0 = v0_mph * MPH
    brake_start_gap = final_gap + v0 * v0 / (2 * decel)
    t_cruise = max(0.0, (START_GAP_M - brake_start_gap) / v0)
    t_stop = t_cruise + v0 / decel
    t, out = 0.0, {"t_s": [], "speed_mph": [], "gap_m": []}
    while t <= t_stop + 1.0:
        if t <= t_cruise:
            v, gap = v0, START_GAP_M - v0 * t
        else:
            tb = min(t - t_cruise, v0 / decel)
            v = max(0.0, v0 - decel * tb)
            gap = brake_start_gap - (v0 * tb - 0.5 * decel * tb * tb)
        out["t_s"].append(round(t, 2))
        out["speed_mph"].append(round(v / MPH, 2))
        out["gap_m"].append(round(gap, 2))
        t += DT
    return out


def variant(vid, desc, params, v0, gap, decel, verdict):
    return {
        "id": vid,
        "description": desc,
        "params": params,
        "metrics": {"min_speed_mph": 0.0, "stop_gap_m": gap, "peak_decel_mps2": decel},
        "runnerVerdicts": {"REQ-STOP-01": verdict},
        "trace": trace(v0, decel, gap),
    }


def run(version, created, v0, rows):
    return {
        "schema": "initiative-vision/sim-run/1",
        "runId": f"fixture-stopctl-{version}-c23",
        "createdAt": created,
        "provenance": "fixture",
        "controller": {"name": "Stop-line controller (fixture stand-in)", "version": version},
        "toolchain": {"matlab": "none (hand-made fixture)", "model": "constant-deceleration profile"},
        "scenario": {
            "session": "20261022T164127Z-084b",
            "eventId": "c23",
            "label": {"type": "stop_sign", "detail": "full_stop", "side": ""},
            "file": "c23_scenario.m (not built yet)",
        },
        "variants": [variant(*r) for r in rows],
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--pack", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()

    v0 = approach_speed_mph(json.loads(args.pack.read_text()), "c23")
    fast = round(v0 + 7, 1)
    nominal = ("nominal", "Recorded approach speed, detection on time", {"initial_speed_mph": v0, "detection_delay_s": 0.0})
    late = ("late_detection", "Stop line detected 0.8 s late", {"initial_speed_mph": v0, "detection_delay_s": 0.8})
    high = ("high_speed", "Approach 7 mph faster than recorded", {"initial_speed_mph": fast, "detection_delay_s": 0.0})

    runs = [
        run("1.0.0", "2026-11-30T14:02:11Z", v0, [
            (*nominal, v0, 1.4, 2.2, "pass"),
            (*late, v0, -0.9, 3.4, "fail"),
            (*high, fast, 0.8, 3.3, "fail"),
        ]),
        run("1.1.0", "2026-12-02T09:41:05Z", v0, [
            (*nominal, v0, 1.6, 2.0, "pass"),
            (*late, v0, 0.5, 2.9, "pass"),
            (*high, fast, 1.1, 3.2, "fail"),
        ]),
    ]
    args.out.write_text(json.dumps({"note": "hand-made fixture, not MATLAB output", "runs": runs}, indent=1))
    print(f"wrote {args.out}: {len(runs)} runs, approach speed {v0} mph (from c23's CAN window)")


if __name__ == "__main__":
    main()
