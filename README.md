# Initiative Vision for Jira

Recorded test drives become Jira work that an ADAS test team can trust. Each moment worth a look (a stop
sign, a turn, a curve, a lane departure) becomes a Jira issue with the camera frames, a short clip and the CAN
bus rows that prove it. A Nemotron agent reviews every candidate event and a code validator checks each of
its claims against the data. Nothing is final until a human confirms, corrects or rejects it. Confirmed
events are linked to requirements, checked on the recorded drive and in closed-loop simulation, and failures
become Defects that close themselves when a newer controller passes.

Built for Codegeist 2026 on Atlassian Forge (Jira, Confluence, Rovo).

![Drive-event workflow](workflow.png)

## What judges can try without a car or a cloud account

The app ships with a real drive: 7.7 minutes recorded on a Raspberry Pi in a 2014 Chevy Malibu (Oct 22,
2026), as a **privacy copy** (faces and number plates blurred, no GPS, no VIN). On the project's
**Initiative Vision** page:

1. **Import drive.** One epic for the drive and one issue per candidate event (37), each with its evidence
   panel: a looping clip with speed, steering, brake and blinker burned in, key frames, speed and steering
   charts, the agent's claims with the frame and CAN row behind each one.
2. **Review.** Confirm, Correct or Reject an event. Your label is stored as ground truth, the event is linked
   to the requirement it tests (REQ-STOP-01, REQ-TURN-01) and checked on the recorded drive.
3. **Simulation results.** Load the bundled runs. They are hand-made fixtures in the results format (not
   MATLAB output, and labelled so) that show the requirement matrix, a Defect opening on controller 1.0.0 and
   resolving on 1.1.0.
4. **Drive closes itself** when every event is resolved, and reopens if one isn't any more.
5. **Publish report** to Confluence: summary, how often the agent agreed with the human labels (precision,
   recall, exact label), every disagreement with the reviewer's note, requirements, Defects and events.
6. **Simulated drives.** Six more drives ship with the app: three stop-sign scenarios (25, 35 and 45 mph)
   driven by two versions of a stop-line controller in MATLAB, rendered in Unreal with a twin of the car's
   camera and run through the same pipeline. Import them like the sample drive. The **Controller versions**
   section then shows a scenario × version matrix with two separate verdicts: the controller's (recomputed
   from the simulation's metrics against REQ-STOP-01) and perception's (the scenario's ground truth against
   your reviewed events). A failing requirement opens a Defect per scenario that closes itself when a newer
   version passes. Each simulated event's panel shows the scenario's ground truth next to the agent's event.
7. **Drive analyst tools.** The actions of the Rovo agent "Drive analyst", runnable without Rovo, showing
   the JSON the agent receives. The same tools are exposed to MCP clients through `rovo:mcp` (Preview; a site
   admin turns them on under Connected apps), at `https://mcp.atlassian.com/forge/<appId>`.

Live features call Nemotron on Nebius Token Factory through Forge egress, capped at 50 calls a day per
installation: re-checking frames with Nemotron VL, and re-running the whole agent review on an event as a
background job.

## Repository

| Path | What it is |
| --- | --- |
| `app/` | The Forge app (Node 24 runtime, UI Kit). `manifest.yml` lists every module. |
| `app/src/resolvers/` | Backend functions the UI calls by name. |
| `app/src/import.js`, `lifecycle.js`, `requirements.js`, `sim.js`, `simVersions.js`, `report.js` | Import, event and drive lifecycle, traceability, simulation results and Defects, the controller-version report of simulated drives, Confluence report. |
| `app/src/agent/` | The Nemotron review loop and the code validator, ported from the Python agent. |
| `app/src/rovo/` | The Rovo agent's actions. |
| `app/src/webtrigger.js` | Token-protected upload endpoint: stages drives and simulation runs, never writes to Jira. |
| `app/src/frontend/` | The issue panel and the project page. |
| `app/src/data/` | The bundled sample drive, its agent data, the simulated drives (`sim/`, from `sim/bundle_packs.py`) and the fixture simulation runs. |
| `app/test/` | Parity tests of the JS agent against the recorded Python agent, and tests of the controller-version report. |
| `pipeline/` | Python scripts that turn a recorded drive into what the app reads, and upload it. |
| `sim/` | Simulated drives: MATLAB scenarios × controller versions, rendered in Unreal with a twin of the car's camera, then the same pipeline; one Jira epic per scenario and version. See [sim/README.md](sim/README.md). |
| `docs/` | The simulation-results contract, a code guide (`how-it-works.html`) and the workflow diagram source. |

## Tests

```sh
cd app && npm install && npm test
```

The JS port of the agent must behave exactly like the evaluated Python agent
([initiative-vision-nebius](https://github.com/osfieldgaga/initiative-vision-nebius), `src/scripts/agent.py`):

- **Validator:** 1,351 emitted events (the 37 recorded final answers and mutations of them) get the same
  error list, word for word.
- **Loop:** each of the 37 recorded conversations is replayed; at every call the JS builds the same request
  Python sent, and the run ends with the recorded events.

Offline, no key needed (Node 22 or newer).

## Install your own copy

```sh
cd app
npm install
forge register                 # gives the app your own id
forge deploy -e development
forge install -e development --product jira --site <your-site>.atlassian.net
forge install -e development --product confluence --site <your-site>.atlassian.net   # for the report
```

Optional, for the live features and uploads (encrypted Forge variables, never in git):

```sh
forge variables set -e development --encrypt NEBIUS_API_KEY <key>    # Nebius Token Factory
forge variables set -e development --encrypt IV_UPLOAD_TOKEN <long random token>
```

Without them, everything except the live Nemotron calls and uploads works.

## Your own drives

`pipeline/export_pack.py` builds an evidence pack from a drive processed by the Nebius pipeline, and
`pipeline/export_agent_data.py` the data the in-app agent needs. Both refuse anything that isn't a privacy
copy. `pipeline/upload_drive.py` sends a pack or simulation runs to the app's web trigger (URL and token from
environment variables or a git-ignored `.env`); in Jira a person then decides to import it. The results format
for a simulator is in `docs/sim-results-contract.md`.

## Related repositories

- [initiative-vision](https://github.com/osfieldgaga/initiative-vision): the Raspberry Pi recorder.
- [initiative-vision-aws](https://github.com/osfieldgaga/initiative-vision-aws): the live OpenCV pipeline on AWS.
- [initiative-vision-nebius](https://github.com/osfieldgaga/initiative-vision-nebius): candidate rules, the
  Nemotron agent and validator, and their evaluation.

## License

MIT, see [LICENSE](LICENSE).
