# Testing instructions for judges

**Install:** use the install link in the Devpost testing instructions (it installs on Jira and Confluence).
Install it on a Jira Cloud site (and on Confluence on the same site, for the report).

> **Where to find it:** open any Jira project (Spaces → your project; create one first if the site is new, any
> template works). The app is a **tab at the top of the project, in the row with Summary · List · Board ·
> Timeline**, called **Initiative Vision**. It is *not* in the left sidebar or under Apps. If the tab isn't
> showing, click **+** at the end of that tab row (or **More**) and add *Initiative Vision*. A **Start here**
> box on that page lists the steps below.

![The Initiative Vision tab in the project's tab row](judges/01-open-the-tab.png)

**No car, key or MATLAB needed.** Everything below works from data bundled with the app; the agent's model
calls are recorded. The screenshots come from our development site, where everything is already imported, so
some buttons there read *Imported* or *Refresh report…*. On a fresh install they read **Import drive** and
**Publish report…** and are in the same place.

## 1. Requirements

Scroll to **Requirements** and click **Create requirement issues (2)** next to the heading. It creates
REQ-STOP-01 (full stop at stop signs) and REQ-TURN-01 (signal before turning).

![Requirements section: the button appears next to the heading](judges/02-requirements.png)

## 2. Real drive

On the **Sample drive** card, click **Import drive**. It creates one epic and 37 event issues (about 2 minutes;
a progress bar shows each event).

![Sample drive card: Import drive](judges/03-import-sample-drive.png)

## 3. Review an event

Open any event (click **Open drive …**, then an issue, or use **Show review queue**). Below *Linked work items*
the **Drive evidence** panel shows the clip, frames, CAN charts and every agent claim with the frame and CAN row
behind it. Use **Confirm**, **Correct…** or **Reject…**. Try the stop sign at 291 s (c23): Confirm → it links to
REQ-STOP-01 and is checked on the recorded CAN data. Search reviewed events with JQL: `ivReview = confirmed`.

![Drive evidence panel: Confirm, Correct or Reject](judges/04-review-an-event.png)

## 4. Simulated drives, one scenario at a time

Under **Simulated drives** the six bundled drives are grouped by scenario. Each scenario has a **Steps** box and
two cards: *Step 1 · Controller 1.0.0* and *Step 2 · Controller 1.1.0*. Each import creates one event and takes
a few seconds. Always import 1.0.0 before 1.1.0, so you can see the Defect open and then close.

![Scenario S01: Steps box, then Import drive on 1.0.0 and then on 1.1.0](judges/05-scenario-steps.png)

**Scenario S01 · 25 mph approach**
1. Click **Import drive** on *Controller 1.0.0*. It fails REQ-STOP-01: it stops at the line but brakes at
   3.19 m/s² (limit 3.0). A Defect opens.
2. Click **Import drive** on *Controller 1.1.0*. It passes, and the Defect closes itself.

**Scenario S02 · 35 mph approach**
1. Click **Import drive** on *Controller 1.0.0*. It fails: it stops 12.3 m past the line. A Defect opens.
2. Click **Import drive** on *Controller 1.1.0*. It passes, and the Defect closes itself.

**Scenario S03 · 45 mph approach**
1. Click **Import drive** on *Controller 1.0.0*. It fails: it stops 35.8 m past the line. A Defect opens.
2. Click **Import drive** on *Controller 1.1.0*. It still fails (18.5 m past the line). The Defect stays open and
   gets a "still failing" comment.

**Then check the result.** Scroll down to **Controller versions**. The matrix has one row per scenario and one
column per version, with two verdicts in each cell: the controller's (recomputed from the simulation's metrics)
and perception's (the scenario's ground truth against your reviewed events). The **Defect** column links each
Defect and shows *resolved* or *open*. In the screenshot, S02 shows a Defect closed by 1.1.0, and S03 a Defect
still open.

![Controller versions: S02 Defect resolved, S03 Defect open](judges/06-controller-versions.png)

Optional: on a scenario card click **Show review queue**, open the event and **Confirm** it. Perception then
turns from *seen, awaiting review* to *seen, confirmed*, and the event panel shows the scenario's ground truth
next to the agent's event.

## 5. Simulation results contract

**Load simulation results** loads hand-made fixture runs (clearly labelled, not MATLAB output) against the real
drive's confirmed c23: a Defect opens on 1.0.0 and resolves on 1.1.0. Confirm c23 first (step 3).

## 6. Confluence report

On the **Sample drive** card, next to *Confluence report*, click **Publish report…**.

![Sample drive card: Publish report…](judges/07-confluence-publish-report.png)

Pick a space, then click **Publish to Confluence**. An **Open** link to the page appears. The page has the
summary, how often the agent agreed with the human labels, every disagreement with the reviewer's note, the
requirements, Defects and all events. Change a review and click **Refresh report…**: the same page updates.

![Pick a space, then Publish to Confluence](judges/08-confluence-pick-space.png)

## 7. Drive analyst

The tools card at the bottom runs the Rovo agent's actions and shows the JSON they return.
(We could not chat-test the agent: Rovo was never activated on our development site.) With Rovo on your
site, chat with *Drive analyst* (e.g. "Which stop events are still waiting for review?").
With an MCP client: `https://mcp.atlassian.com/forge/53bb1769-6d77-42e2-a4be-c2c3e886c400` after a site admin
enables the tools under admin.atlassian.com → Apps → Sites → your site → Connected apps.

Live Nemotron features (re-check frames, re-run the agent) need the app's key and are capped at 50 calls a day
per installation. The production environment has the key, so these work on your install.
