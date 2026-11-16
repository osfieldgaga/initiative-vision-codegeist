#!/usr/bin/env python3
"""Run the scenario-mining pipeline of the Nebius repo on a simulated session, read-only.

    python3 sim/run_pipeline.py sim/out/sessions/<session> --nebius ../Nebius/_aws-to-nebius [--agent] [--max-usd 0.10]

Steps (the same scripts as for a real drive, unchanged):
  1 vision_batch.py   OpenCV lanes and stop signs at 3 fps          -> sim/out/runs/<session>/vision.jsonl
  2 fuse.py           each frame + the CAN state                     -> timeline.jsonl
  3 candidates.py     rule candidates with evidence                  -> candidates.json
  4 agent.py          Nemotron review + validator (--agent; calls Nebius Token Factory, capped by --max-usd)
                                                                     -> agent/events.json, agent/transcripts/
  5 truth check       the session's ground-truth events (session.json) against candidates and agent events
                                                                     -> truth.json

The Nebius repo is only read: its scripts run with python -I -B (no bytecode written) from its root (the
weights paths are relative to it), and every output path is given explicitly. Its virtualenv (.venv) has
OpenCV and the models. The Token Factory key is read by agent.py at runtime (NEBIUS_API_KEY or the first
line of its git-ignored apikey.md); this script never reads it.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
MATCH_PAD_S = 1.0   # same matching rule as score.py: same type, overlapping time within +-1 s


def run(nebius: Path, script: str, *args: str) -> None:
    py = nebius / ".venv" / "bin" / "python"
    cmd = [str(py), "-I", "-B", str(nebius / "src" / "scripts" / script), *args]
    print("$", script, " ".join(a if len(a) < 60 else "…/" + Path(a).name for a in args), flush=True)
    subprocess.run(cmd, cwd=nebius, check=True)


def overlaps(a0, a1, b0, b1, pad=MATCH_PAD_S):
    return a0 - pad <= b1 and b0 - pad <= a1


def truth_check(session: Path, run_dir: Path) -> dict:
    """Which ground-truth events the rules and the agent found, and what they reported that isn't there."""
    meta = json.loads((session / "session.json").read_text())
    truth = meta["truth"]["events"]
    truth = truth if isinstance(truth, list) else [truth]
    cands = json.loads((run_dir / "candidates.json").read_text())
    events_path = run_dir / "agent" / "events.json"
    agent = json.loads(events_path.read_text()) if events_path.exists() else None

    def match(found):
        rows, used = [], set()
        for t in truth:
            hit = next((f for f in found if f["id"] not in used and f["type"] == t["type"]
                        and overlaps(t["t_start"], t["t_end"], f["t_start"], f["t_end"])), None)
            if hit:
                used.add(hit["id"])
            rows.append({"truth": t["type"], "detail": t["detail"], "found": hit and hit["id"],
                         "found_detail": hit and hit.get("detail")})
        extra = [{"id": f["id"], "type": f["type"], "detail": f.get("detail"), "t": [f["t_start"], f["t_end"]]}
                 for f in found if f["id"] not in used]
        return {"matched": rows, "extra": extra}

    out = {"session": meta["session"], "scenario": meta["scenario"]["id"],
           "controller": meta["controller"]["version"], "metrics": meta["metrics"],
           "truth": truth, "rules": match(cands)}
    if agent is not None:
        kept = [e for e in agent if e.get("verdict") in ("confirm", "correct", "confirmed", "corrected")]
        out["agent"] = match(kept)
        out["agent_verdicts"] = {e["id"]: e.get("verdict") for e in agent}
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("session", type=Path)
    ap.add_argument("--nebius", type=Path, default=HERE.parent.parent / "Nebius" / "_aws-to-nebius")
    ap.add_argument("--out", type=Path, default=HERE / "out" / "runs")
    ap.add_argument("--agent", action="store_true", help="also run the Nemotron agent (live API calls)")
    ap.add_argument("--max-usd", type=float, default=0.10)
    args = ap.parse_args()

    session, nebius = args.session.resolve(), args.nebius.resolve()
    meta = json.loads((session / "session.json").read_text())
    if meta.get("kind") != "simulated":
        sys.exit("refusing: not a simulated session (real drives go through privacy_package.py first)")
    run_dir = (args.out / session.name).resolve()
    run_dir.mkdir(parents=True, exist_ok=True)

    run(nebius, "vision_batch.py", str(session), "--fps", "3", "--out", str(run_dir / "vision.jsonl"))
    run(nebius, "fuse.py", str(session), "--vision", str(run_dir / "vision.jsonl"), "--out", str(run_dir / "timeline.jsonl"))
    run(nebius, "candidates.py", str(session), "--timeline", str(run_dir / "timeline.jsonl"),
        "--out", str(run_dir / "candidates.json"))
    if args.agent:
        run(nebius, "agent.py", str(session), "--run-dir", str(run_dir), "--agent-dir", str(run_dir / "agent"),
            "--max-usd", str(args.max_usd))
    result = truth_check(session, run_dir)
    (run_dir / "truth.json").write_text(json.dumps(result, indent=2))
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
