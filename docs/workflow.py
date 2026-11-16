"""Draw the Initiative Vision x Codegeist workflow as a swimlane diagram -> workflow.png (repo root).

Box borders show build status: "built" (solid), "partial" (dashed), "planned" (dotted). Update the
status arguments and the date in the title whenever a step gets built, then re-run:
    python3 docs/workflow.py            # writes ./workflow.png
"""
import sys
from pathlib import Path
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import FancyBboxPatch, Polygon, Rectangle

OUT = sys.argv[1] if len(sys.argv) > 1 else str(Path(__file__).resolve().parent.parent / "workflow.png")
W, H = 21.0, 29.0
fig, ax = plt.subplots(figsize=(17, 23.5))
ax.set_xlim(0, W); ax.set_ylim(H, 0); ax.axis("off")

LANES = [  # (x centre, title, fill, edge)
    (2.5, "Car + pipeline\n(Pi, local / AWS)", "#e8f1fb", "#2f6db5"),
    (6.5, "Nemotron agent\n+ code validator", "#f3eafb", "#7b3fb5"),
    (10.5, "Forge app\n(Jira / Confluence)", "#e6f6ee", "#1f8a55"),
    (14.5, "Human reviewer\n/ engineer", "#fff1e3", "#d9730d"),
    (18.5, "MATLAB\n(local)", "#fbe9ea", "#b53a44"),
]
LANE = {i: l for i, l in enumerate(LANES)}
for x, title, fill, edge in LANES:
    ax.add_patch(Rectangle((x - 2, 0.3), 4, H - 0.6, fc=fill, ec="none", alpha=0.55, zorder=0))
    ax.text(x, 0.95, title, ha="center", va="center", fontsize=11.5, weight="bold", color=edge)
ax.plot([0.5, W - 0.5], [1.6, 1.6], color="#999", lw=0.8)

BW, BH = 3.6, 1.15  # default box size


def box(x, y, text, lane, status="built", w=BW, h=BH):
    edge = LANE[lane][3]
    ls = {"built": "-", "partial": (0, (5, 2)), "planned": (0, (2, 2)), "blocked": (0, (2, 2))}[status]
    fc = {"built": "white", "partial": "white", "planned": "#fafafa", "blocked": "#f2f2f2"}[status]
    ax.add_patch(FancyBboxPatch((x - w / 2, y - h / 2), w, h, boxstyle="round,pad=0.04,rounding_size=0.15",
                                fc=fc, ec=edge, lw=1.8, ls=ls, zorder=3))
    ax.text(x, y, text, ha="center", va="center", fontsize=8.6, zorder=4, wrap=True)
    tag = {"built": "", "partial": "partly built", "planned": "planned", "blocked": "blocked"}[status]
    if tag:
        ax.text(x + w / 2 - 0.05, y - h / 2 + 0.02, tag, ha="right", va="top", fontsize=6.5,
                color="#666", style="italic", zorder=4)


def diamond(x, y, text, lane, status="built", w=3.0, h=1.4):
    edge = LANE[lane][3]
    ls = "-" if status == "built" else (0, (2, 2))
    ax.add_patch(Polygon([(x, y - h / 2), (x + w / 2, y), (x, y + h / 2), (x - w / 2, y)],
                         fc="#fffbe6", ec=edge, lw=1.8, ls=ls, zorder=3))
    ax.text(x, y, text, ha="center", va="center", fontsize=8.6, weight="bold", zorder=4)


def arrow(p, q, label="", color="#333", ls="-", rad=0.0, lpos=0.5, loff=(0, -0.18)):
    ax.annotate("", xy=q, xytext=p, zorder=2,
                arrowprops=dict(arrowstyle="-|>", color=color, lw=1.5, ls=ls, mutation_scale=14,
                                connectionstyle=f"arc3,rad={rad}", shrinkA=2, shrinkB=2))
    if label:
        lx = p[0] + (q[0] - p[0]) * lpos + loff[0]
        ly = p[1] + (q[1] - p[1]) * lpos + loff[1]
        ax.text(lx, ly, label, ha="center", va="center", fontsize=8, color=color, weight="bold",
                bbox=dict(fc="white", ec="none", pad=0.6, alpha=0.9), zorder=5)


GREEN, RED, BLUE, GREY = "#1f8a55", "#b53a44", "#2f6db5", "#777"

# 1. Recording and pipeline
box(2.5, 2.6, "Drive recorded on the Pi\nfront camera frames + CAN bus", 0)
box(2.5, 4.3, "privacy_package.py\nblur faces & plates,\ndrop GPS + raw CAN (VIN)", 0, h=1.3)
box(2.5, 6.2, "Pipeline: OpenCV vision\n→ fuse with CAN → rules\npropose candidate events", 0, h=1.3)
arrow((2.5, 3.18), (2.5, 3.63)); arrow((2.5, 4.97), (2.5, 5.53))
box(6.5, 3.9, "Object detector on the privacy\ncopy: traffic lights (+ colour),\npeople, vehicles → candidates", 1, "planned", h=1.3, w=3.4)
arrow((4.3, 4.3), (4.8, 3.9), color=GREY, ls=(0, (2, 2)))
arrow((5.2, 4.55), (4.3, 5.9), "boxes", GREY, ls=(0, (2, 2)), lpos=0.45, loff=(0.35, 0))

# 1b. Simulated drives: the same pipeline, from MATLAB
box(18.5, 4.3, "Simulated drive (sim/): scenario ×\ncontroller version → closed loop +\nUnreal render, camera twin of the\nPi → frames + CAN + ground truth", 4, "partial", h=1.7, w=3.7)
ax.text(18.5, 5.4, "1 scenario end to end; epic per scenario + version", ha="center", fontsize=7, color=GREY, style="italic")
arrow((16.65, 4.55), (4.3, 5.62), "same pipeline as a real drive", "#b53a44", lpos=0.55, loff=(0, -0.25))

# 2. Agent + validator
box(6.5, 6.2, "Nemotron agent reviews each\ncandidate: get_window,\nlook_at_frames (VL), rerun_vision", 1, h=1.3)
arrow((4.3, 6.2), (4.7, 6.2))
diamond(6.5, 8.3, "Validator:\nclaims match\nthe data?", 1)
arrow((6.5, 6.87), (6.5, 7.6))
box(6.5, 10.2, "Error sent back to the agent\n(retry, max 4 tries;\nthen verdict = unverified)", 1, h=1.3, w=3.4)
arrow((6.5, 9.0), (6.5, 9.53), "no", RED)
arrow((8.2, 10.2), (8.25, 6.4), "retry", RED, rad=0.35, lpos=0.5, loff=(0.55, 0))
box(2.5, 8.3, "Verdict per event:\nconfirmed / corrected /\nrejected / unverified\n+ claims (frame, CAN row)", 0, h=1.5)
arrow((5.0, 8.3), (4.3, 8.3), "yes", GREEN)

# 3. Export + privacy gate
box(2.5, 10.6, "export_pack.py\nevidence pack: key frames\n(upright) + CAN window", 0, h=1.3)
arrow((2.5, 9.05), (2.5, 9.95))
diamond(2.5, 12.6, "Privacy copy\nor synthetic?", 0)
arrow((2.5, 11.25), (2.5, 11.9))
box(2.5, 14.4, "Export refused\n(nothing leaves the laptop)", 0, w=3.4)
arrow((2.5, 13.3), (2.5, 13.83), "no", RED)

# 4. Into Jira
box(10.5, 12.6, "upload_drive.py → web trigger\n(staged, token-protected) →\nhuman clicks Import on project page", 2, "built", h=1.3)
arrow((4.0, 12.6), (8.7, 12.6), "yes", GREEN)
box(10.5, 14.6, "Drive epic + one issue per event\n(frames attached, panel pre-opened)\nstatus: To Do = waiting for review", 2, "built", h=1.3)
arrow((10.5, 13.25), (10.5, 13.95))

# 5. Human review
box(14.5, 14.6, "Engineer opens the issue →\nevidence panel: 3–5 s clip, frames,\nspeed/brake + steering/blinker\ncharts, claims, verdict", 3, "built", h=1.5)
arrow((12.3, 14.6), (12.7, 14.6))
box(18.5, 12.6, "Optional, live: re-check frames,\nre-run the whole agent review\n(async job, validator in JS) [built];\nchat with Rovo 'Drive analyst'\n(6+1 tools built; Rovo blocked)", 4, "partial", h=1.7, w=3.7)
ax.text(18.5, 11.6, "(Forge → Nemotron egress)", ha="center", fontsize=7, color=GREY, style="italic")
arrow((16.3, 14.3), (16.75, 13.1), "ask", BLUE, ls="--")
arrow((16.75, 13.3), (16.3, 14.0), "", BLUE, ls="--", rad=0.3)
diamond(14.5, 16.8, "Human\ndecision", 3)
arrow((14.5, 15.27), (14.5, 16.1))

# Reject
box(10.5, 16.8, "REJECT (+ reason) → stored as\nfalse-alarm label, comment\nstatus → Done", 2, "built", h=1.3)
arrow((13.0, 16.8), (12.3, 16.8), "Reject", RED)
# Correct
box(18.5, 16.8, "CORRECT → engineer edits\ntype / detail / side", 4, "built", w=3.4)
ax.text(18.5, 17.55, "(still a human step, in Jira)", ha="center", fontsize=7, color=GREY, style="italic")
arrow((16.0, 16.8), (16.8, 16.8), "Correct", "#d9730d")
# Confirm + corrected join
box(10.5, 19.0, "Ground-truth label (JQL ivReview),\nlinked to requirements + checked\non the real drive; → In Progress", 2, "partial", h=1.3)
arrow((14.5, 17.5), (12.3, 18.8), "Confirm", GREEN, lpos=0.45)
arrow((18.5, 17.85), (12.3, 19.2), "", "#d9730d", rad=-0.12)

# 6. Simulation
box(18.5, 20.6, "Scenario built (export_matlab.py)\ndrivingScenario + world model\nextracted from the real drive", 4, "partial", h=1.3, w=3.6)
ax.text(18.5, 21.4, "status: Scenario built", ha="center", fontsize=7, color=GREY, style="italic")
arrow((12.3, 19.3), (16.7, 20.4))
box(18.5, 22.7, "Closed-loop simulation (sim/matlab)\nstop-line controller 1.0.0 / 1.1.0,\n3 scenarios; replay of real events next", 4, "partial", h=1.3, w=3.6)
arrow((18.5, 21.6), (18.5, 22.05))
diamond(18.5, 24.8, "Requirement\nchecks pass?\n(app recomputes)", 4, "built", w=3.2)
arrow((18.5, 23.35), (18.5, 24.1))
ax.text(20.35, 23.75, "results → web trigger", ha="right", fontsize=7, color=GREY, style="italic")

# Pass
box(10.5, 22.7, "PASS → result on the\nRequirement matrix (with evidence)\nevent → Done (fixture runs so far)", 2, "built", h=1.3, w=3.7)
arrow((16.9, 24.8), (12.35, 23.0), "pass", GREEN, rad=0.15, lpos=0.55)
# Fail
box(10.5, 25.0, "FAIL → Defect issue created,\nlinked to requirement + event,\nsim run; event stays In Progress", 2, "built", h=1.3, w=3.7)
arrow((16.9, 24.85), (12.35, 25.0), "fail", RED, lpos=0.55)
box(14.5, 26.9, "Controls engineer fixes\nthe controller → new version;\nDefect auto-resolves on pass", 3, "partial", h=1.3)
arrow((10.5, 25.65), (12.7, 26.7), "", RED, rad=0.2)
arrow((16.3, 26.9), (20.3, 22.9), "", "#d9730d", rad=0.45)
ax.text(19.3, 26.75, "re-run sim with the\nnew controller version", ha="center", fontsize=8, color="#d9730d",
        weight="bold", bbox=dict(fc="white", ec="none", pad=0.6, alpha=0.9), zorder=5)

# 7. Drive closes
box(10.5, 27.9, "All events resolved → drive epic\ncloses (reopens if not);\nConfluence report + agent accuracy", 2, "built", h=1.3, w=3.8)
arrow((8.7, 16.8), (8.6, 27.7), "Done", GREY, rad=0.3, lpos=0.5, loff=(-1.25, 0))
arrow((8.65, 22.7), (8.6, 27.9), "Done", GREY, rad=0.3, lpos=0.5, loff=(-0.55, 0))

# Legend
ly = 18.2
ax.text(0.7, ly, "Legend", fontsize=10, weight="bold", va="center")
for i, (lab, ls) in enumerate([("built and working", "-"), ("partly built", (0, (5, 2))),
                               ("planned / blocked", (0, (2, 2)))]):
    y = ly + 0.7 + i * 0.65
    ax.add_patch(FancyBboxPatch((0.7, y - 0.22), 0.9, 0.44, boxstyle="round,pad=0.02", fc="white",
                                ec="#444", lw=1.5, ls=ls, zorder=3))
    ax.text(1.8, y, lab, fontsize=8.5, va="center")
ax.add_patch(Polygon([(1.15, 20.45), (1.6, 20.75), (1.15, 21.05), (0.7, 20.75)], fc="#fffbe6", ec="#444", lw=1.4))
ax.text(1.8, 20.75, "decision / check", fontsize=8.5, va="center")
for i, (lab, c) in enumerate([("yes / pass / confirm", GREEN), ("no / fail / reject", RED),
                               ("correct / human fix", "#d9730d"), ("optional question", BLUE)]):
    y = 21.5 + i * 0.5
    ax.annotate("", xy=(1.6, y), xytext=(0.7, y), arrowprops=dict(arrowstyle="-|>", color=c, lw=1.6))
    ax.text(1.8, y, lab, fontsize=8.5, va="center")
ax.text(0.7, 23.9, "Only human-resolved events\n(confirmed / corrected)\nenter simulation.", fontsize=8.2,
        style="italic", color="#444", va="top")

fig.suptitle("Initiative Vision × Codegeist — drive-event workflow (status 2026-11-15)",
             fontsize=15, weight="bold", y=0.995)
plt.tight_layout(rect=(0, 0, 1, 0.985))
fig.savefig(OUT, dpi=130, facecolor="white")
print("saved", OUT)
