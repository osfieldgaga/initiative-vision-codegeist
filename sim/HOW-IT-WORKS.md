# How simulation is used

A controller version is tested on a set of scenarios. Each run records a drive in the same format as the
Pi in the car. The drive goes through the same review pipeline into Jira. The reviewed results become a
report that tells the controls engineers where that version fails.

![Simulation workflow](docs/sim-workflow.svg)

Solid boxes work today. Dashed boxes are planned: mostly the interface to a faster simulation computer, the
suite runner and the version report. [README.md](README.md) has the technical details (camera twin,
calibration, Linux note).

## The six steps

### 1. The scenarios are already defined

Each file in `scenarios/` is one situation the controller must handle:

```json
{ "id": "S01", "title": "Stop sign before a road closure, 25 mph approach",
  "scene": "Double lane change", "start": { "x_m": 120, "y_m": -2, "yaw_deg": 0 },
  "approach_mph": 25, "stop_line_x_m": 249,
  "sign": { "type": "stop", "x_m": 249, "y_m": -11.9, "side": "right" },
  "hold_s": 3, "max_s": 40 }
```

The scenario is also the **ground truth**: we know there is a stop sign at x = 249 m. So the pipeline's
output can be checked against it automatically. A real drive has no such answer key.

Today: S01, S02 and S03 (a stop sign approached at 25, 35 and 45 mph). New scenarios are new files. Nothing
else changes.

### 2. You start the simulation by naming the controller version

The controller JSON is the only thing you give MATLAB. It says **which** controller to run, not how it
works:

```json
{ "name": "Stop-line controller", "version": "1.1.0", "entry": "stopline_v1_1_0",
  "source": "controls-repo@v1.1.0",
  "notes": "Longer-range line detection, faster reaction, comfort-limited braking." }
```

| Field | Meaning |
| --- | --- |
| `name`, `version` | Shown in Jira: epic title, label `iv-controller-1.1.0`, the report. Use semantic versions. |
| `entry` | The MATLAB function (your `.m` file) that is the controller. Its parameters are baked in. |
| `source` | Optional: the git tag or commit the `.m` came from, so a result can be traced back to code. |
| `notes` | Optional: what changed in this version, for the report. |

Then, from the repo root on the sim computer:

```matlab
addpath('sim/matlab');
run_suite('sim/controllers/stopline-1.1.0.json')          % planned: every scenario in sim/scenarios/
run_scenario('sim/scenarios/S01-stop-25mph.json', ...      % works today: one scenario
             'sim/controllers/stopline-1.1.0.json', 'sim/out/sessions')
```

**What your `.m` has to provide (planned contract).** The runner calls your entry function once per
scenario and expects the trajectory back:

```matlab
tr = stopline_v1_1_0(scenario, dt)   % scenario = the decoded scenario JSON, dt = 0.05 s
% tr: struct of column vectors, one row every dt seconds
%   t, x, y, yaw (rad)        pose in the scene (ISO 8855: x forward, y left)
%   v, a                      speed (m/s) and acceleration (m/s^2)
%   brake, brake_pct          brake on (0/1) and pedal (0-100)
%   accel_pct                 accelerator pedal (0-100)
%   standstill                0/1
```

Your function runs the closed loop with your own vehicle model. The runner does everything after that:
the Unreal render, the recording and the requirement metrics. That way a controller never grades itself:
REQ-STOP-01 is checked by the same code for every version.

`matlab/iv_controller_loop.m` already returns exactly this struct. It is today's stand-in controller,
reading its parameters from the JSON. Versions 1.0.0 and 1.1.0 still use the old JSON layout with `params`.
Once your `.m` files exist, they move to the layout above.

### 3. The scenario runs and records like the Pi

`run_scenario` renders the trajectory in Unreal through a twin of the car's camera: the same lens, mount
and orientation, so the unchanged perception code reads it. It writes a session folder in the recorder's
format:

```
sim/out/sessions/20261116T023254Z-simS01v110/
  frames/          JPEG frames, raw orientation, 10 fps
  frames.csv       seq, filename, timestamp_ns
  decoded.csv      speed, pedals, brake, standstill... (the CAN columns the pipeline reads)
  session.json     kind "simulated", scenario, controller, ground truth, metrics
  PRIVACY.md       synthetic: no people, plates, GPS or VIN
```

The session name carries the scenario and the version (`simS01v110`). **This folder is the hand-off.**
Anything that produces it, on any computer, plugs into the rest.

**On the faster computer:** clone this repo and install MATLAB with the Automated Driving Toolbox and its
Unreal scenes. Put your controller `.m` files on the path and run the suite there. Then copy the session
folders to the laptop's `sim/out/sessions/` (a shared drive, `rsync` or a USB disk; planned). On Linux, see
the note in the README about `iv_sim3d_env`.

### 4. The laptop reviews it with the same pipeline as a real drive

```sh
python3 -I sim/run_pipeline.py sim/out/sessions/<session> --agent --max-usd 0.10
```

The pipeline runs four stages, with the same scripts a Pi drive goes through:

- **Vision:** lanes and stop signs.
- **Fusion:** the frames and CAN data are put on one timeline.
- **Candidates:** rules pick candidate events.
- **Agent:** the Nemotron agent reviews each candidate, and the code validator checks its answer.

Then a **truth check** compares the result with the scenario. Did the pipeline find the stop sign the
scenario put there, and did it report anything that isn't there? The result goes to `truth.json`.

Then the drive goes into Jira with two commands, followed by **Import** on the Initiative Vision project page:

```sh
N=../Nebius/_aws-to-nebius
$N/.venv/bin/python -I -B pipeline/export_pack.py --run sim/out/runs/<session> --session sim/out/sessions/<session> \
    --lld-dir $N --out sim/out/packs/<session>.json
python3 -I pipeline/upload_drive.py --pack sim/out/packs/<session>.json
```

### 5. In Jira, the events are confirmed or rejected

Each run becomes **one epic per scenario and controller version**, with the labels `iv-sim`,
`iv-controller-1.1.0` and `iv-scenario-S01`. Each event is an issue with its frames, the CAN data and the
agent's reasoning. You confirm, correct or reject it. Your answer is the label, as for a real drive.

For a controller version, the Jira filter `labels = iv-controller-1.1.0` lists every scenario it was run on.

### 6. The report goes back to the engineers (planned)

For one controller version, the report lists every scenario against the requirement:

| Scenario | Stopped? | Gap to line | Peak decel | REQ-STOP-01 | Why |
| --- | --- | --- | --- | --- | --- |
| S01 25 mph | yes | 1.49 m | 1.42 m/s² | pass | |
| S02 35 mph | yes | 1.48 m | 2.49 m/s² | pass | |
| S03 45 mph | no | 18.5 m past | at the 3 m/s² cap | **fail** | controller: needs about 3.5 m/s² from where it first sees the line, capped at 3 |

(The values above are 1.1.0 from the controller loop; only S01 has been rendered and reviewed so far.)

The **Why** column is what simulation adds. The scenario says the sign was there, and the human review says
what the pipeline saw. So a failure can be split into two kinds:

- **Controller failure:** the sign was seen, but the car didn't stop well enough. The controls team fixes it.
- **Perception failure:** the sign was never seen, or the pipeline was wrong about it. The perception team
  fixes it, and the controller is not to blame.

The engineers change the controller and add `stopline_v1_2_0.m` plus `controllers/stopline-1.2.0.json`. They
run the same suite again and compare the two reports.

## What exists and what's next

| Piece | Status |
| --- | --- |
| Scenario files, closed loop, Unreal render, Pi-format recording | works (`run_scenario.m`) |
| Pipeline, truth check, pack, upload, Jira epic and events, human review | works (S01 × 1.1.0 → SCRUM-47) |
| Controller JSON as a reference only + your `.m` as `entry` | planned: a small change to `run_scenario.m` |
| `run_suite`: all scenarios for one version | planned |
| Moving sessions from the sim computer to the laptop | planned (folder copy) |
| The scenario truth shown beside the agent's events in Jira | planned |
| Version report and automatic Defects per failing scenario | planned |
