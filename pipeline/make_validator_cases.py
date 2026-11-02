#!/usr/bin/env python3
"""Write validator parity cases: emitted events and the exact errors the Python validator returns for them.

    python3 -I -B pipeline/make_validator_cases.py <privacy_session_dir> --nebius-dir ../Nebius/_aws-to-nebius \
        [--out app/test/fixtures/validator-cases.json]

The JS port (app/src/agent/validate.js) must return the same error list, word for word, for every case.
Cases: each candidate's recorded final answer (runs/<session>/agent/events.json) with the look_at_frames
answers it had, plus mutations of it that should fail in different ways (wrong detail, side, type, claim
value, unknown frame, unknown field, shifted times, no frames looked at, no claims, bad numbers, ...).
Imports agent.py read-only; writes only --out.
"""

from __future__ import annotations

import argparse
import copy
import json
import sys
from pathlib import Path


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("session_dir")
    p.add_argument("--nebius-dir", required=True)
    p.add_argument("--out", default="app/test/fixtures/validator-cases.json")
    args = p.parse_args(argv)

    nebius = Path(args.nebius_dir).resolve()
    sys.path.insert(0, str(nebius))
    sys.path.insert(0, str(nebius / "src" / "scripts"))
    import agent  # noqa: E402
    from label_events import TYPES  # noqa: E402

    session = Path(args.session_dir).resolve()
    run_dir = nebius / "runs" / session.name
    sess = agent.Session(session, run_dir)
    events = json.loads((run_dir / "agent" / "events.json").read_text())

    cases = []

    def add(name, ev, answers):
        errs = agent.validate(ev, sess, None if answers is None else {tuple(k): v for k, v in answers})
        cases.append({"name": name, "event": ev, "answers": answers, "errors": errs})

    flip = {"left": "right", "right": "left"}
    for e in events:
        if e["verdict"] == "unverified":
            continue
        base = {k: e[k] for k in ("verdict", "type", "t_start", "t_end", "side", "detail")}
        base["claims"] = [{k: c[k] for k in ("seq", "field", "value")} for c in e["claims"]]
        answers = [[f["seqs"], f["answer"]] for f in e["frames_checked"]]
        cid = e["id"]
        add(f"{cid} recorded", base, answers)
        add(f"{cid} without look_at_frames tool", base, None)
        add(f"{cid} nothing looked at", base, [])
        for d in sorted(TYPES[base["type"]] - {base["detail"]}):
            add(f"{cid} detail {d!r}", {**base, "detail": d}, answers)
        if base["side"]:
            add(f"{cid} side flipped", {**base, "side": flip[base["side"]]}, answers)
            add(f"{cid} side missing", {**base, "side": ""}, answers)
        else:
            add(f"{cid} side added", {**base, "side": "left"}, answers)
        for t in TYPES:
            if t != base["type"]:
                d = sorted(TYPES[t])[0]
                side = base["side"] or ("left" if t in ("turn", "lane_change", "curve", "lane_departure") else "")
                add(f"{cid} type {t}", {**base, "type": t, "detail": d, "side": side}, answers)
        add(f"{cid} verdict rejected", {**base, "verdict": "rejected"}, answers)
        add(f"{cid} bad verdict", {**base, "verdict": "maybe"}, answers)
        add(f"{cid} bad type", {**base, "type": "u_turn"}, answers)
        add(f"{cid} shifted -20 s", {**base, "t_start": base["t_start"] - 20, "t_end": base["t_end"] - 20}, answers)
        add(f"{cid} times as text", {**base, "t_start": str(base["t_start"]), "t_end": str(base["t_end"])}, answers)
        add(f"{cid} bad time", {**base, "t_start": "soon"}, answers)
        add(f"{cid} reversed times", {**base, "t_start": base["t_end"] + 1}, answers)
        add(f"{cid} no claims", {**base, "claims": []}, answers)
        add(f"{cid} seven claims", {**base, "claims": (base["claims"] * 7)[:7]}, answers)
        for i, c in enumerate(base["claims"]):
            m = copy.deepcopy(base)
            v = c["value"]
            try:
                m["claims"][i]["value"] = str(round(float(v) + 3.0, 1))
            except ValueError:
                m["claims"][i]["value"] = {"true": "false", "false": "true", "left": "right", "right": "left"}.get(
                    v.strip().lower(), "nonsense")
            add(f"{cid} claim {i} value changed", m, answers)
            m = copy.deepcopy(base)
            m["claims"][i]["seq"] = 999999
            add(f"{cid} claim {i} unknown frame", m, answers)
            m = copy.deepcopy(base)
            m["claims"][i]["field"] = "colour"
            add(f"{cid} claim {i} unknown field", m, answers)
            m = copy.deepcopy(base)
            m["claims"][i]["value"] = str(c["value"]).upper() + "  "
            add(f"{cid} claim {i} case and spaces", m, answers)

    # Rows rerun_vision produced (not on the 3 fps timeline) can be cited too.
    timeline_seqs = {r["seq"] for r in sess.timeline}
    extra = [r for s, r in sorted(sess.rows.items()) if s not in timeline_seqs][:3]
    for r in extra:
        v = agent.view(r)
        ev = {"verdict": "confirmed", "type": "other_stop", "t_start": r["t_s"], "t_end": r["t_s"] + 1, "side": "",
              "detail": "", "claims": [{"seq": r["seq"], "field": "mph", "value": str(v["mph"])}]}
        add(f"rerun row {r['seq']}", ev, [])

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps({"session": session.name, "source": "agent.validate of initiative-vision-nebius",
                               "cases": cases}, indent=0) + "\n")
    failing = sum(1 for c in cases if c["errors"])
    print(f"{len(cases)} cases ({failing} with errors) -> {out}")


if __name__ == "__main__":
    main()
