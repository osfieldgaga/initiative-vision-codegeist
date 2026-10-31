#!/usr/bin/env python3
"""Build an evidence pack from a Nebius pipeline run, for the Forge app.

An evidence pack is one JSON file per drive:
  {"session", "source", "events": [ {event fields, "frames": [{seq, file, t_s, data_uri}],
                                      "can_window": [{t_s, mph, brake, blinker, standstill, steer}]} ]}

Privacy: the session folder must be a privacy copy (see CONTEXT.md, section 2). The script refuses to run
if the folder has no PRIVACY.md, still has a raw can.csv, or its decoded.csv still has GPS columns.

Frames: with --lld-dir (the folder holding the Nebius repo's lld.py), each frame is undistorted and turned
upright with lld.undistort_frame, which is what the virtual Pi shows, then resized to --width. That needs
OpenCV, so run it with the Nebius venv. Run it with -B so nothing is written into the frozen Nebius repo.
Without --lld-dir, the raw fisheye JPEGs are copied unchanged (stdlib only).

Spike usage (c23 only, written straight into the app bundle):
  python3 -I pipeline/export_pack.py --run <nebius>/runs/20261022T164127Z-084b \
      --session <nebius>/test_sessions/private-640/20261022T164127Z-084b \
      --events c23 --lld-dir <nebius> --out app/src/data/sample-pack.json
"""
import argparse
import base64
import csv
import json
import sys
from pathlib import Path

CAN_PAD_S = 5.0          # seconds of CAN context before and after each event
MAX_FRAMES = 4           # key frames per event


def check_privacy_copy(session: Path) -> None:
    """Stop unless `session` is a privacy copy: no VIN (raw CAN) and no GPS."""
    problems = []
    if not (session / "PRIVACY.md").is_file():
        problems.append("no PRIVACY.md (not made by privacy_package.py)")
    if (session / "can.csv").exists():
        problems.append("raw can.csv present (contains the VIN)")
    decoded = session / "decoded.csv"
    if decoded.is_file():
        with decoded.open(newline="") as f:
            header = next(csv.reader(f), [])
        gps = [c for c in header if "gps" in c.lower()]
        if gps:
            problems.append(f"decoded.csv still has GPS columns: {gps}")
    if problems:
        sys.exit("refusing to export, not a privacy copy:\n  - " + "\n  - ".join(problems))


def load_timeline(path: Path) -> list:
    with path.open() as f:
        return [json.loads(line) for line in f if line.strip()]


def can_window(timeline: list, t0: float, t1: float) -> list:
    """The fused CAN state (about 3 rows/s) between t0 and t1, reduced to what the panel plots."""
    rows = []
    for r in timeline:
        if t0 <= r["t_s"] <= t1:
            c = r["can"]
            rows.append({
                "t_s": round(r["t_s"], 3),
                "seq": r["seq"],
                "mph": c.get("speed_mph"),
                "brake": c.get("brake"),
                "blinker": c.get("blinker"),
                "standstill": c.get("standstill"),
                "steer_deg": c.get("steering_deg"),
                "can_row": c.get("row_ts_ns"),
            })
    return rows


def key_frames(event: dict) -> list:
    """Frames the agent looked at first, then the frames its claims cite, without duplicates."""
    seen, out = set(), []
    claim_files = {c["seq"]: c for c in event.get("claims", []) if c.get("frame")}
    order = [s for fc in event.get("frames_checked", []) for s in fc.get("seqs", [])]
    order += sorted(claim_files)
    for seq in order:
        if seq in seen or seq not in claim_files:
            continue
        seen.add(seq)
        c = claim_files[seq]
        out.append({"seq": seq, "file": c["frame"], "t_s": c["t_s"]})
    return out[:MAX_FRAMES]


def make_frame_encoder(lld_dir, width: int, quality: int):
    """Return a function that turns raw JPEG bytes into the JPEG the panel shows."""
    if lld_dir is None:
        return lambda jpg: jpg
    sys.path.insert(0, str(lld_dir))
    import cv2 as cv  # noqa: E402  (only needed when straightening frames)
    import numpy as np  # noqa: E402
    import lld  # noqa: E402  (Nebius repo, read only)

    def encode(jpg: bytes) -> bytes:
        img = cv.imdecode(np.frombuffer(jpg, np.uint8), cv.IMREAD_COLOR)
        up = lld.undistort_frame(img)
        h, w = up.shape[:2]
        up = cv.resize(up, (width, round(h * width / w)), interpolation=cv.INTER_AREA)
        ok, buf = cv.imencode(".jpg", up, [cv.IMWRITE_JPEG_QUALITY, quality])
        if not ok:
            raise RuntimeError("JPEG encode failed")
        return buf.tobytes()

    return encode


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--run", type=Path, required=True, help="Nebius run folder (has agent/events.json)")
    ap.add_argument("--session", type=Path, required=True, help="privacy-copy session folder (frames/)")
    ap.add_argument("--events", default="", help="comma-separated event ids; default all")
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--lld-dir", type=Path, help="folder with lld.py; straightens frames (needs OpenCV)")
    ap.add_argument("--width", type=int, default=480, help="frame width when straightening (px)")
    ap.add_argument("--quality", type=int, default=80, help="JPEG quality when straightening")
    args = ap.parse_args()

    check_privacy_copy(args.session)
    events = json.loads((args.run / "agent" / "events.json").read_text())
    timeline = load_timeline(args.run / "timeline.jsonl")
    wanted = {e for e in args.events.split(",") if e}
    encode = make_frame_encoder(args.lld_dir, args.width, args.quality)

    out_events = []
    for ev in events:
        if wanted and ev["id"] not in wanted:
            continue
        ev = dict(ev)
        frames = key_frames(ev)
        for fr in frames:
            jpg = encode((args.session / "frames" / fr["file"]).read_bytes())
            fr["data_uri"] = "data:image/jpeg;base64," + base64.b64encode(jpg).decode("ascii")
        ev["frames"] = frames
        ev["can_window"] = can_window(timeline, ev["t_start"] - CAN_PAD_S, ev["t_end"] + CAN_PAD_S)
        out_events.append(ev)

    pack = {
        "pack_version": 1,
        "session": args.session.name,
        "source": "privacy copy (PRIVACY.md present, no raw CAN, no GPS)",
        "drive": {
            "duration_s": round(timeline[-1]["t_s"], 1) if timeline else None,
            "frames": sum(1 for _ in (args.session / "frames").glob("*.jpg")),
        },
        "events": out_events,
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(pack, separators=(",", ":")))
    print(f"wrote {args.out}: {len(out_events)} events, {args.out.stat().st_size / 1024:.0f} KiB")


if __name__ == "__main__":
    main()
