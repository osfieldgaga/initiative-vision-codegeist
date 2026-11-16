#!/usr/bin/env python3
"""Build an evidence pack from a Nebius pipeline run, for the Forge app.

An evidence pack is one JSON file per drive:
  {"session", "source", "events": [ {event fields, "frames": [{seq, file, t_s, data_uri}],
                                      "can_window": [{t_s, mph, brake, blinker, standstill, steer_deg}],
                                      "clip": {t0, t1, frames, webp (data URI), mp4 (base64)}} ]}

Simulated drives (sim/matlab/run_scenario.m: session.json with kind "simulated") are synthetic and accepted as
they are; the pack then carries a "sim" block (scenario, controller version, metrics, ground truth).

Privacy: a recorded drive's session folder must be a privacy copy (privacy_package.py in the Nebius repo: faces and plates
blurred, GPS and the raw CAN log with the VIN removed). The script refuses to run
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
CLIP_PAD_S = 1.0         # clip: seconds shown before and after a short event
CLIP_MIN_S = 3.0         # clip length bounds (s)
CLIP_MAX_S = 5.0
# The looping preview in the panel: (fps, width px, quality) tried in order until it is small enough.
# The MP4 attachment keeps every frame (15 fps) at --width.
CLIP_WEBP_STEPS = [(6, 320, 40), (5, 288, 32), (4, 256, 25), (4, 224, 20)]
CLIP_WEBP_MAX_BYTES = 120 * 1024


def sim_meta(session: Path):
    """The simulation block of a synthetic session (sim/matlab/run_scenario.m), or None for a recorded drive."""
    path = session / "session.json"
    if not path.is_file():
        return None
    meta = json.loads(path.read_text())
    if meta.get("kind") != "simulated":
        return None
    truth = meta["truth"]["events"]
    truth = truth if isinstance(truth, list) else [truth]
    scn, ctl, m = meta["scenario"], meta["controller"], meta["metrics"]
    return {
        "kind": "simulated",
        "scenario": {"id": scn["id"], "title": scn["title"], "scene": scn["scene"], "approach_mph": scn["approach_mph"]},
        "controller": {"name": ctl["name"], "version": ctl["version"]},
        "metrics": {k: (round(m[k], 3) if isinstance(m.get(k), (int, float)) else None)
                    for k in ("min_speed_mph", "stop_gap_m", "peak_decel_mps2")},
        "truth": [{k: t[k] for k in ("type", "detail", "side", "t_start", "t_end")} for t in truth],
        "toolchain": meta.get("toolchain", {}).get("matlab"),
    }


def check_privacy_copy(session: Path) -> None:
    """Stop unless `session` is a privacy copy (no VIN, no GPS) or a synthetic drive from sim/."""
    if sim_meta(session) is not None:
        if (session / "can.csv").exists():
            sys.exit("refusing to export: a simulated session must not contain a raw can.csv")
        return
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


def clip_window(ev: dict) -> tuple:
    """The 3–5 s the clip shows. Short events: the event plus 1 s each side. Long events: 5 s centred on
    the moment the claims cite (their median time), or on the middle of the event if there are no claims."""
    t0, t1 = ev["t_start"] - CLIP_PAD_S, ev["t_end"] + CLIP_PAD_S
    if t1 - t0 > CLIP_MAX_S:
        times = sorted(c["t_s"] for c in ev.get("claims", []) if c.get("t_s") is not None)
        mid = times[len(times) // 2] if times else (ev["t_start"] + ev["t_end"]) / 2
        mid = min(max(mid, ev["t_start"]), ev["t_end"])
        t0, t1 = mid - CLIP_MAX_S / 2, mid + CLIP_MAX_S / 2
    if t1 - t0 < CLIP_MIN_S:
        mid = (t0 + t1) / 2
        t0, t1 = mid - CLIP_MIN_S / 2, mid + CLIP_MIN_S / 2
    return max(t0, 0.0), t1


def make_clip_encoder(session: Path, timeline: list, lld_dir, width: int):
    """Return clip(ev) -> {t0, t1, frames, webp, mp4} (data URIs), or None without --lld-dir.

    Every frame in the window is straightened like the key frames and gets a bar burned in with the time,
    speed, brake, steering wheel angle and blinker from the nearest fused CAN row, so a reviewer can watch
    what the car did while it happened. A red border marks frames inside the event itself.
    Two encodings (ffmpeg): an animated WebP that loops inside the panel, and an H.264 MP4 that is attached
    to the issue, where Jira plays it with pause, scrub and full screen."""
    if lld_dir is None:
        return None
    import bisect
    import subprocess
    import tempfile
    sys.path.insert(0, str(lld_dir))
    import cv2 as cv  # noqa: E402
    import lld  # noqa: E402  (Nebius repo, read only)

    with (session / "frames.csv").open(newline="") as f:
        rows = list(csv.DictReader(f))
    ts0 = int(rows[0]["timestamp_ns"])
    frames = [((int(r["timestamp_ns"]) - ts0) / 1e9, r["filename"]) for r in rows]
    frame_t = [t for t, _ in frames]
    tl_t = [r["t_s"] for r in timeline]

    def can_at(t):
        i = min(bisect.bisect_left(tl_t, t), len(tl_t) - 1)
        if i > 0 and abs(tl_t[i - 1] - t) < abs(tl_t[i] - t):
            i -= 1
        return timeline[i]["can"]

    def steer_text(deg):
        # GM sign convention, checked on c12 (a real right turn reads -417): negative = right, positive = left.
        if deg is None:
            return "steer ?"
        return f"steer {abs(deg):3.0f} deg {'L' if deg > 2 else 'R' if deg < -2 else ''}"

    def overlay(img, t, c, inside):
        h, w = img.shape[:2]
        cv.rectangle(img, (0, h - 30), (w, h), (0, 0, 0), -1)
        steer = c.get("steering_deg")
        parts = [f"t {t:6.1f}s", f"{c.get('speed_mph') or 0:4.1f} mph",
                 steer_text(steer)]
        cv.putText(img, "   ".join(parts), (6, h - 10), cv.FONT_HERSHEY_SIMPLEX, 0.45, (255, 255, 255), 1, cv.LINE_AA)
        x = w - 6
        for label, on, colour in (("BRAKE", c.get("brake"), (40, 40, 230)),
                                  (f"BLINK {(c.get('blinker') or '')[:1].upper()}", c.get("blinker"), (0, 200, 255))):
            (tw, _), _ = cv.getTextSize(label, cv.FONT_HERSHEY_SIMPLEX, 0.45, 1)
            x -= tw + 8
            if on:
                cv.rectangle(img, (x - 3, h - 25), (x + tw + 3, h - 5), colour, -1)
                cv.putText(img, label, (x, h - 10), cv.FONT_HERSHEY_SIMPLEX, 0.45, (0, 0, 0), 1, cv.LINE_AA)
        if inside:
            cv.rectangle(img, (0, 0), (w - 1, h - 31), (40, 40, 230), 3)
        return img

    def ffmpeg(src_dir, args_out, out):
        cmd = ["ffmpeg", "-loglevel", "error", "-y", "-framerate", "15", "-i", str(src_dir / "%04d.jpg"),
               *args_out, str(out)]
        subprocess.run(cmd, check=True)
        return out.read_bytes()

    def clip(ev):
        t0, t1 = clip_window(ev)
        lo, hi = bisect.bisect_left(frame_t, t0), bisect.bisect_right(frame_t, t1)
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            for n, (t, name) in enumerate(frames[lo:hi]):
                img = lld.undistort_frame(cv.imread(str(session / name)))
                h, w = img.shape[:2]
                img = cv.resize(img, (width, round(h * width / w) // 2 * 2), interpolation=cv.INTER_AREA)
                img = overlay(img, t, can_at(t), ev["t_start"] <= t <= ev["t_end"])
                cv.imwrite(str(tmp / f"{n:04d}.jpg"), img, [cv.IMWRITE_JPEG_QUALITY, 92])
            mp4 = ffmpeg(tmp, ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "30", "-preset", "slow",
                               "-movflags", "+faststart", "-an"], tmp / "clip.mp4")
            # The preview is stored in one Forge KVS value (240 KiB), so step down until it fits the budget.
            for fps, w_px, quality in CLIP_WEBP_STEPS:
                webp = ffmpeg(tmp, ["-vf", f"fps={fps},scale={w_px}:-2", "-c:v", "libwebp_anim",
                                    "-quality", str(quality), "-loop", "0", "-an"], tmp / "clip.webp")
                if len(webp) <= CLIP_WEBP_MAX_BYTES:
                    break
        return {
            "t0": round(t0, 2), "t1": round(t1, 2), "frames": hi - lo,
            "webp": "data:image/webp;base64," + base64.b64encode(webp).decode("ascii"),
            "mp4": base64.b64encode(mp4).decode("ascii"),
        }

    return clip


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--run", type=Path, required=True, help="Nebius run folder (has agent/events.json)")
    ap.add_argument("--session", type=Path, required=True, help="privacy-copy session folder (frames/)")
    ap.add_argument("--events", default="", help="comma-separated event ids; default all")
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--lld-dir", type=Path, help="folder with lld.py; straightens frames (needs OpenCV)")
    ap.add_argument("--width", type=int, default=480, help="frame width when straightening (px)")
    ap.add_argument("--quality", type=int, default=80, help="JPEG quality when straightening")
    ap.add_argument("--no-clips", action="store_true", help="skip the 3-5 s clips (they need --lld-dir and ffmpeg)")
    args = ap.parse_args()

    check_privacy_copy(args.session)
    events = json.loads((args.run / "agent" / "events.json").read_text())
    timeline = load_timeline(args.run / "timeline.jsonl")
    wanted = {e for e in args.events.split(",") if e}
    encode = make_frame_encoder(args.lld_dir, args.width, args.quality)
    clip = None if args.no_clips else make_clip_encoder(args.session, timeline, args.lld_dir, args.width)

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
        if clip:
            ev["clip"] = clip(ev)
        out_events.append(ev)

    sim = sim_meta(args.session)
    pack = {
        "pack_version": 2,
        "session": args.session.name,
        "source": (f"simulated in MATLAB {sim['toolchain']} ({sim['scenario']['scene']}), synthetic: no people, GPS or VIN"
                   if sim else "privacy copy (PRIVACY.md present, no raw CAN, no GPS)"),
        "drive": {
            "duration_s": round(timeline[-1]["t_s"], 1) if timeline else None,
            "frames": sum(1 for _ in (args.session / "frames").glob("*.jpg")),
        },
        "events": out_events,
    }
    if sim:
        pack["sim"] = sim
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(pack, separators=(",", ":")))
    print(f"wrote {args.out}: {len(out_events)} events, {args.out.stat().st_size / 1024:.0f} KiB")


if __name__ == "__main__":
    main()
