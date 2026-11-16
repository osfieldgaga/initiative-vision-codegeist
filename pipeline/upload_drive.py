#!/usr/bin/env python3
"""Upload an evidence pack (a drive) or simulation runs to the Initiative Vision Forge app.

The app's web trigger only stages what you send. In Jira, the drive then appears on the project's
"Initiative Vision" page with an Import button, and simulation runs appear under "Simulation results" with a
Load button: a person decides when anything becomes Jira issues.

Privacy: only privacy copies (and synthetic drives from sim/) go up. The pack must come from export_pack.py (which refuses anything that is
not a privacy copy), and this script refuses packs whose source isn't a privacy copy or that contain GPS/VIN
fields. The server checks the same again.

Configuration (never in git): environment variables, or a git-ignored .env file at the repository root:
  IV_WEBTRIGGER_URL   the URL from `forge webtrigger create` (installation-specific)
  IV_UPLOAD_TOKEN     the upload token, the same value as the app's encrypted Forge variable IV_UPLOAD_TOKEN

Usage:
  python3 -I pipeline/upload_drive.py --ping
  python3 -I pipeline/export_pack.py --run <run> --session <privacy copy> --lld-dir <nebius> --out pack.json
  python3 -I pipeline/upload_drive.py --pack pack.json
  python3 -I pipeline/upload_drive.py --sim-run results/run1.json [results/run2.json ...]
  python3 -I pipeline/upload_drive.py --delete-drive 20261028T151200Z-1a2b    (staging only, not Jira issues)
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
FORBIDDEN_KEYS = re.compile(r'"(lat|lon|lng|latitude|longitude|gps[a-z_]*|vin)"\s*:', re.IGNORECASE)
MAX_REQUEST_BYTES = 4_500_000      # the web trigger accepts 5 MB per request
RETRIES = 5


def load_config() -> tuple:
    """URL and token from the environment, else from the repository's git-ignored .env file."""
    values = {}
    env_file = REPO / ".env"
    if env_file.is_file():
        for line in env_file.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                values[k.strip()] = v.strip().strip('"').strip("'")
    url = os.environ.get("IV_WEBTRIGGER_URL") or values.get("IV_WEBTRIGGER_URL")
    token = os.environ.get("IV_UPLOAD_TOKEN") or values.get("IV_UPLOAD_TOKEN")
    if not url or not token:
        sys.exit("set IV_WEBTRIGGER_URL and IV_UPLOAD_TOKEN (environment or .env at the repo root)")
    if not url.startswith("https://"):
        sys.exit("IV_WEBTRIGGER_URL must be an https URL")
    return url, token


def post(url: str, token: str, body: dict) -> dict:
    """POST one JSON request; retries on 429 (honouring X-Ratelimit-Reset) and on 5xx."""
    data = json.dumps(body, separators=(",", ":")).encode()
    if len(data) > MAX_REQUEST_BYTES:
        sys.exit(f"request for op={body.get('op')} is {len(data) / 1e6:.1f} MB; the web trigger accepts 5 MB")
    for attempt in range(1, RETRIES + 1):
        req = urllib.request.Request(url, data=data, method="POST", headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        })
        try:
            with urllib.request.urlopen(req, timeout=70) as res:
                return json.loads(res.read().decode() or "{}")
        except urllib.error.HTTPError as err:
            text = err.read().decode(errors="replace")
            try:
                message = json.loads(text).get("error", text)
            except ValueError:
                message = text[:300]
            if err.code == 429 or err.code >= 500:
                reset = err.headers.get("X-Ratelimit-Reset")
                wait = max(1.0, float(reset) - time.time()) if reset and reset.isdigit() else 2.0 ** attempt
                print(f"  {err.code} on op={body.get('op')}, retrying in {wait:.0f} s ({attempt}/{RETRIES})")
                time.sleep(min(wait, 60))
                continue
            sys.exit(f"refused ({err.code}) on op={body.get('op')}: {message}")
        except urllib.error.URLError as err:
            print(f"  network error on op={body.get('op')}: {err.reason}; retrying ({attempt}/{RETRIES})")
            time.sleep(2.0 ** attempt)
    sys.exit(f"giving up on op={body.get('op')} after {RETRIES} attempts")


def check_pack(pack: dict, raw: str) -> None:
    source = str(pack.get("source", ""))
    simulated = (pack.get("sim") or {}).get("kind") == "simulated" and source.startswith("simulated")
    if not (source.startswith("privacy copy") or simulated):
        sys.exit(f"refusing: the pack's source is neither a privacy copy nor a simulated drive ({source!r}); "
                 "build it with export_pack.py")
    if FORBIDDEN_KEYS.search(raw):
        sys.exit("refusing: the pack contains GPS or VIN fields")
    if not pack.get("events"):
        sys.exit("the pack has no events")


def upload_pack(url: str, token: str, path: Path) -> None:
    raw = path.read_text()
    pack = json.loads(raw)
    check_pack(pack, raw)
    session = pack["session"]
    events = pack["events"]
    print(f"uploading drive {session}: {len(events)} events")
    sim = pack.get("sim")
    privacy = ({"privacyCopy": False, "synthetic": True, "note": "synthetic drive rendered by sim/matlab/run_scenario.m"}
               if sim else {"privacyCopy": True, "note": "built by export_pack.py from a privacy_package.py copy"})
    post(url, token, {"op": "beginDrive", "pack": {
        "session": session,
        "source": pack["source"],
        "drive": pack.get("drive", {}),
        "eventIds": [e["id"] for e in events],
        "packVersion": pack.get("pack_version", 1),
        "privacy": privacy,
        **({"sim": sim} if sim else {}),
    }})
    started = time.time()
    for i, ev in enumerate(events, 1):
        post(url, token, {"op": "event", "session": session, "event": ev})
        print(f"  {i}/{len(events)} {ev['id']} {ev.get('type')} ({time.time() - started:.0f} s)")
    done = post(url, token, {"op": "finishDrive", "session": session})
    print(f"done: {done.get('events')} events staged. {done.get('next', '')}")


def upload_runs(url: str, token: str, paths: list) -> None:
    for path in paths:
        doc = json.loads(Path(path).read_text())
        runs = doc["runs"] if isinstance(doc, dict) and "runs" in doc else [doc]
        for run in runs:
            res = post(url, token, {"op": "simRun", "run": run})
            print(f"staged run {res.get('runId')}: {res.get('next', '')}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--ping", action="store_true", help="check the URL and the token")
    g.add_argument("--pack", type=Path, help="evidence pack JSON from export_pack.py")
    g.add_argument("--sim-run", nargs="+", help="simulation run JSON file(s), contract sim-run/1")
    g.add_argument("--delete-drive", metavar="SESSION", help="remove a staged drive (not Jira issues)")
    g.add_argument("--delete-run", metavar="RUN_ID", help="remove a staged simulation run")
    args = ap.parse_args()
    url, token = load_config()

    if args.ping:
        print(post(url, token, {"op": "ping"}))
    elif args.pack:
        upload_pack(url, token, args.pack)
    elif args.sim_run:
        upload_runs(url, token, args.sim_run)
    elif args.delete_drive:
        print(post(url, token, {"op": "deleteDrive", "session": args.delete_drive}))
    elif args.delete_run:
        print(post(url, token, {"op": "deleteSimRun", "runId": args.delete_run}))


if __name__ == "__main__":
    main()
