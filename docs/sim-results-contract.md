# Simulation-results contract (`initiative-vision/sim-run/1`)

A closed-loop simulation run, written by the local MATLAB runner and sent to the Forge app (the web trigger
later, or "Load recorded simulation results" on the project page). The app validates it, **recomputes every
pass/fail from the metrics** with the criteria stored on the requirement issues, records it on the drive
event, and opens or resolves Defect issues.

One run is **one controller version × one scenario** (a drive event a human confirmed or corrected), with
one or more **variants** (nominal replay plus perturbations).

```json
{
  "schema": "initiative-vision/sim-run/1",
  "runId": "20261130T140211Z-stopctl-1.0.0-c23",
  "createdAt": "2026-11-30T14:02:11Z",
  "provenance": "matlab",
  "controller": { "name": "Stop-line controller (MathWorks example)", "version": "1.0.0" },
  "toolchain": { "matlab": "R2026b", "model": "TrafficLightNegotiation, stop sign as a permanent stop line" },
  "scenario": {
    "session": "20261022T164127Z-084b",
    "eventId": "c23",
    "label": { "type": "stop_sign", "detail": "full_stop", "side": "" },
    "file": "c23_scenario.m",
    "sha256": "…"
  },
  "variants": [
    {
      "id": "nominal",
      "description": "Recorded approach speed and stop-line position",
      "params": { "initial_speed_mph": 18.0, "detection_delay_s": 0.0 },
      "metrics": { "min_speed_mph": 0.0, "stop_gap_m": 1.4, "peak_decel_mps2": 2.1 },
      "runnerVerdicts": { "REQ-STOP-01": "pass" },
      "trace": { "t_s": [0, 0.1], "speed_mph": [18.0, 17.9], "gap_m": [40.0, 39.2] }
    }
  ]
}
```

## Fields

| field | rule |
|---|---|
| `schema` | exactly `initiative-vision/sim-run/1` |
| `runId` | 1–80 chars `[A-Za-z0-9._-]`, unique. Re-sending the same `runId` is a no-op (idempotent). |
| `createdAt` | ISO 8601 UTC. Orders runs. |
| `provenance` | `matlab` (a real run) or `fixture` (hand-made test data, shown with a "fixture" tag). |
| `controller.version` | semantic version `MAJOR.MINOR.PATCH`. "Latest" means the highest version. |
| `scenario.session`, `scenario.eventId` | must name an imported event. |
| `scenario.label` | the event label the scenario was built from. Must equal the event's **current human label**, so a run built before a correction is refused as stale. The event must be **confirmed or corrected** (rejected and pending events never enter simulation). |
| `variants[].id` | 1–40 chars `[a-z0-9_]`, unique within the run (`nominal`, `late_detection`, …). |
| `variants[].metrics` | numbers keyed by metric name. The requirement criteria refer to these names (`min_speed_mph`, `stop_gap_m`, `peak_decel_mps2`). Missing metric → criterion `unknown`. |
| `variants[].runnerVerdicts` | optional, `{reqId: "pass" \| "fail"}`. Stored and compared; a disagreement with the app's verdict is flagged. |
| `variants[].trace` | optional, equal-length arrays, at most 300 points, for the plot. |

Size limit: 200 KB per run (one Forge storage value).

## What the app does with a run
1. Validates the shape, the event, its human review state and its label.
2. For every requirement whose `appliesTo` matches the label, evaluates each criterion that is checked in
   simulation (`where` includes `sim`) against the variant's metrics.
3. Stores the run and updates the event's simulation summary: latest controller version, per requirement
   and variant. Searchable with JQL: `ivSim = fail`.
4. **Fail** (requirement × event × variant) → opens a **Defect** (Bug), linked to the requirement and the
   event, with the failing criteria, values, thresholds, variant, controller version and run. One Defect per
   requirement × event × variant: a later failing run comments on the open Defect instead of opening another.
5. **Pass with a newer controller version** on an open Defect → comments and moves the Defect to Done.
6. Event status: every requirement passing on every variant with the latest controller → **Done**;
   anything failing → **In Progress**.
