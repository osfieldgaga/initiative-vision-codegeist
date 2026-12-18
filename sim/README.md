# Simulated drives

A controls team tests a controller version on many scenarios. Each run of one scenario with one controller
version becomes a **drive**: camera frames and CAN rows, rendered and logged by the simulation. It goes through
the same pipeline as a drive recorded in the car (OpenCV vision, rule candidates, the Nemotron agent and the code
validator) and arrives in Jira as **one epic per scenario and controller version**. There a person confirms,
corrects or rejects each event, as for a real drive. The scenario's ground truth is shown next to the agent's
events, so you can tell a controller failure (the car didn't stop) from a perception failure (the pipeline
didn't see the sign).

**New here?** [HOW-IT-WORKS.md](HOW-IT-WORKS.md) walks through it with a diagram, including how a faster
simulation computer and your own controller `.m` files plug in.

```
scenarios/*.json + controllers/<name>-<version>.json
   │  matlab/run_scenario.m: closed loop (controller + vehicle model), Unreal render, session writer
   ▼
out/sessions/<session>/   frames/ frames.csv decoded.csv session.json PRIVACY.md   (the recorder's format)
   │  run_pipeline.py: vision → fuse → candidates → agent (Nebius repo, read-only) + truth check
   ▼
out/runs/<session>/       vision.jsonl timeline.jsonl candidates.json agent/ truth.json
   │  ../pipeline/export_pack.py → ../pipeline/upload_drive.py → Import on the Jira project page
   ▼
Jira: epic "Sim · Stop-line controller 1.1.0 · S01 …", labels iv-sim, iv-controller-1.1.0, iv-scenario-S01
```

## What's here

| Path | What it is |
| --- | --- |
| `scenarios/` | One JSON file per scenario: scene, start pose, approach speed, stop line and sign position (the ground truth). |
| `controllers/` | One JSON file per controller version: the stop-line controller's parameters. |
| `matlab/iv_controller_loop.m` | The closed loop: the controller on a longitudinal vehicle model with brake lag, plus the REQ-STOP-01 metrics. Runs without Unreal. |
| `matlab/run_scenario.m` | Runs the loop, renders the drive in Unreal and writes the session. |
| `matlab/iv_sim3d_env.m` | Lets MATLAB start the Unreal engine on Linux distributions newer than MATLAB's (see below). |
| `run_pipeline.py` | Runs the Nebius pipeline on a simulated session and checks the result against the scenario's truth. |
| `out/` | Generated sessions, runs and packs (git-ignored). |

## The camera twin

The pipeline's perception code (`lld.py`, `signs.py` in the Nebius repo) is used unchanged, so the simulated
camera has to look like the car's:

- **Lens:** the IMX219 intrinsics and radial distortion from `lld.py`. The engine renders upright, and the
  frame is turned counter-clockwise to the recorder's raw orientation, so `lld.undistort_frame` turns it back.
- **Mount:** 1.4 m high, 1.9 m ahead of the car's centre, tilted 20° up. Chosen so the lane code measures
  a simulated lane the way it measures real ones. Its bird's-eye warp was calibrated with cones in the real
  car, and its widths are uncalibrated units: the Oct 22 drive's median lane width is 5.11, and this mount
  gives 5.07 on a 3.9 m simulated lane (2026-11-15 sweep). Level mounts put the lane lines outside the warp
  window.
- **Resolution:** 1080×1080, the camera block's maximum. At 640×640 a stop sign 10 m off the lane never
  reaches the sign reader's minimum blob area (162 px² against 250).

## The controller and the scenarios

`stopline-1.0.0` sees the stop line only within 30 m, reacts after 0.5 s and brakes up to 4 m/s².
`stopline-1.1.0` sees it from 60 m, reacts after 0.3 s and brakes up to 3 m/s² (comfort). The controller's own
perception is modelled (range-limited ground truth). The camera pipeline checks perception separately, on
the frames.

Against REQ-STOP-01 (lowest speed ≤ 0.5 mph, stops 0–3 m before the line, peak deceleration ≤ 3 m/s²), from
`iv_controller_loop` alone:

| | S01 25 mph | S02 35 mph | S03 45 mph |
| --- | --- | --- | --- |
| 1.0.0 | stops, but brakes at 3.19 m/s² | 12.3 m past the line | 35.8 m past |
| 1.1.0 | stops 1.49 m before, 1.42 m/s² | stops 1.48 m before, 2.49 m/s² | 18.5 m past |

The scene is the stock "Double lane change": the course ends with a stop sign on each side and a barrel line
across the road. The positions were read off a rendered top view.

## Run it

Needs MATLAB with the Automated Driving Toolbox and its Unreal scenes (tested with R2025a on Debian 13 with an
NVIDIA GTX 1660 Ti), plus the Nebius repo with its virtualenv for the pipeline.

```sh
# one scenario with one controller version (about 6 min for 19 s of driving)
matlab -batch "addpath('sim/matlab'); run_scenario('sim/scenarios/S01-stop-25mph.json', 'sim/controllers/stopline-1.1.0.json', 'sim/out/sessions')"

# the pipeline and the truth check; --agent calls Nemotron on Nebius Token Factory (about $0.01 per event)
python3 -I sim/run_pipeline.py sim/out/sessions/<session> --agent --max-usd 0.10

# into Jira
N=../Nebius/_aws-to-nebius
$N/.venv/bin/python -I -B pipeline/export_pack.py --run sim/out/runs/<session> --session sim/out/sessions/<session> \
    --lld-dir $N --out sim/out/packs/<session>.json
python3 -I pipeline/upload_drive.py --pack sim/out/packs/<session>.json
```

**Linux note.** On Debian 13, MATLAB R2025a fails with "3D simulation engine executable failed to start". Its
launcher preloads every `/usr/lib/x86_64-linux-gnu/libvulkan*`, including Mesa drivers that need a newer
`libstdc++` than the one MATLAB puts first on the library path. `iv_sim3d_env` removes that folder from
`LD_LIBRARY_PATH` for child processes. Nothing in the MATLAB installation changes.

## First result (2026-11-15)

S01 with controller 1.1.0 (session `20261116T023254Z-simS01v110`, 190 frames):

- The rules found one stop-sign candidate, a full stop, matching the ground truth, with no false events.
- The sign reader saw the sign at 11.4–12.0 s, and lanes were valid in 56 of 57 frames.
- The agent confirmed it: validator passed, 4 calls, about $0.008.
- It was imported into Jira as an epic and one event issue, waiting for a human review.

Earlier renders documented what the camera twin needed. At 640 px the sign was never read, so the event came
out as "other stop". With a level mount, no lane was ever valid.

## All six runs (2026-12-17)

Every scenario × controller version, rendered, run through the pipeline (with the Nemotron agent) and bundled
with the app (`python3 -I sim/bundle_packs.py`). Verdicts as the app computes them against REQ-STOP-01:

| run | lowest speed | stop gap | peak decel | controller | pipeline (rules → agent) | perception vs truth |
| --- | --- | --- | --- | --- | --- | --- |
| S01 · 1.0.0 | 0.00 mph | 1.49 m before | 3.19 m/s² | **fail** (too harsh) | stop sign, full stop → *unverified* (agent ran out of calls) | seen |
| S01 · 1.1.0 | 0.00 mph | 1.49 m before | 1.42 m/s² | pass | stop sign, full stop → confirmed | seen |
| S02 · 1.0.0 | 9.95 mph | 12.3 m past | 4.00 m/s² | **fail** | stop sign, full stop → confirmed | seen |
| S02 · 1.1.0 | 0.00 mph | 1.48 m before | 2.49 m/s² | pass | stop sign, full stop → confirmed | seen |
| S03 · 1.0.0 | 32.5 mph | 35.8 m past | 4.00 m/s² | **fail** | "other stop", no sign read → corrected | **missed** |
| S03 · 1.1.0 | 16.1 mph | 18.5 m past | 3.00 m/s² | **fail** | stop sign, full stop → confirmed | seen |

"Lowest speed" is measured at the stop line; a car that stops later, past the line, still reads as a full
stop to the camera pipeline (S03 · 1.1.0). That's why the controller verdict comes from the simulation's
metrics and the perception verdict from the scenario's truth, and the two are shown separately. At 45 mph
with 1.0.0 the sign was passed too fast for the sign reader: a perception miss the truth check catches.

Agent cost: 2–9 Nemotron calls per event, $0.003–0.013.

## Limits

- The vehicle model is longitudinal only (a point mass with brake lag). It doesn't steer.
- The controller sees the stop line through range-limited ground truth, not through its own camera.
- Rendering takes about 18× real time on this laptop.
- Only stop-sign scenarios so far. The traffic-light scenes need the traffic-light detector (planned).
