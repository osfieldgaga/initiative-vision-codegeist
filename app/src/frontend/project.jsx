import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, CodeBlock, DynamicTable, Heading, Inline, Label, Link, Lozenge, ProgressBar, SectionMessage, Select, Spinner, Stack,
  Strong, Text, Textfield, xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { compareVersions, controllerVerdicts } from '../lib/simVersions.js';

const REVIEW_APPEARANCE = { pending: 'new', confirmed: 'success', corrected: 'moved', rejected: 'removed' };
const AGENT_APPEARANCE = { confirmed: 'success', corrected: 'moved', rejected: 'removed', unverified: 'default' };
const card = xcss({ padding: 'space.200', borderRadius: 'border.radius', backgroundColor: 'color.background.neutral' });

/**
 * One drive (the bundled sample or an upload) with its own import, resume and "Update evidence" actions.
 * Every resolver call carries the drive's session.
 */
const DriveCard = ({ status, onChanged, onShowQueue, showingQueue, step }) => {
  const [progress, setProgress] = useState(null); // { done, total, current }
  const [error, setError] = useState(null);
  const { session } = status;
  const complete = status.imported === status.total;

  const runEvents = async (verb) => {
    for (let i = 0; i < status.total; i += 1) {
      setProgress({ done: i, total: status.total, current: `${verb} event ${i + 1} of ${status.total}…` });
      const r = await invoke('importEvent', { session, index: i });
      if (r?.error) { setError(`Event ${i + 1}: ${r.error}`); return false; }
    }
    return true;
  };
  const runImport = async () => {
    setError(null);
    setProgress({ done: 0, total: status.total, current: 'Creating the drive epic…' });
    const d = await invoke('importDrive', { session });
    if (d?.error) setError(d.error); else await runEvents('Importing');
    setProgress(null);
    await onChanged();
  };
  // The issues exist but came from an older evidence pack: re-run every event to add the new evidence
  // (clips, attachments). No issues are created and review decisions are left alone.
  const runUpdate = async () => {
    setError(null);
    if (await runEvents('Updating evidence for')) {
      const f = await invoke('finishUpdate', { session });
      if (f?.error) setError(f.error);
    }
    setProgress(null);
    await onChanged();
  };

  // Confluence drive report: pick a space once, then publish (creates the page, later refreshes it).
  const [spaces, setSpaces] = useState(null);
  const [spaceId, setSpaceId] = useState(status.report?.spaceId || null);
  const [publishing, setPublishing] = useState(false);
  const [published, setPublished] = useState(null);
  const loadSpaces = async () => {
    const r = await invoke('listSpaces');
    if (r?.error) setError(r.error); else setSpaces(r.spaces);
  };
  const publish = async () => {
    setPublishing(true); setError(null);
    const r = await invoke('publishReport', { session, spaceId });
    if (r?.error) setError(r.error); else setPublished(r);
    setPublishing(false);
    await onChanged();
  };

  const isSample = status.origin === 'sample' && !status.sim;
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          {step && <Lozenge appearance="inprogress" isBold>{`Step ${step}`}</Lozenge>}
          <Heading size="small">
            {isSample ? 'Sample drive' : status.sim ? `Controller ${status.sim.controller.version}` : 'Uploaded drive'}
          </Heading>
          {status.sim
            ? <Lozenge appearance="new">{`simulated · controller ${status.sim.controller.version} · ${status.sim.scenario.id}`}</Lozenge>
            : <Lozenge appearance="success">privacy copy</Lozenge>}
          {!status.complete && <Lozenge appearance="moved">upload in progress</Lozenge>}
          {complete && <Lozenge appearance="inprogress">imported</Lozenge>}
        </Inline>
        <Text><Strong>{status.driveSummary}</Strong>{` · session ${session}`}</Text>
        <Text size="small">
          {isSample
            ? 'Recorded on a Raspberry Pi in a 2014 Chevy Malibu. Faces and number plates blurred, no GPS, no VIN.'
            : `${status.source}${status.sim && status.origin === 'sample' ? ' · bundled with the app' : ''}${status.uploadedAt ? ` · uploaded ${status.uploadedAt.slice(0, 16).replace('T', ' ')} UTC` : ''}`}
        </Text>
        {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}
        {status.otherProject && (
          <SectionMessage appearance="warning">
            <Text>{`This drive was already imported into project ${status.otherProject}. Importing here creates a second copy.`}</Text>
          </SectionMessage>
        )}
        {status.needsUpdate && !progress && (
          <SectionMessage appearance="information" title="New evidence available">
            <Text>
              {`A newer evidence pack is available for this drive (e.g. 3–5 s clips). Update the ${status.imported} imported issues; review decisions stay as they are.`}
            </Text>
            <Button onClick={runUpdate}>Update evidence</Button>
          </SectionMessage>
        )}
        {progress ? (
          <Stack space="space.100">
            <ProgressBar value={progress.done / progress.total} ariaLabel="Import progress" />
            <Text size="small">{progress.current}</Text>
          </Stack>
        ) : (
          <Inline space="space.150" alignBlock="center" shouldWrap>
            <Button appearance="primary" onClick={runImport} isDisabled={complete || !status.complete}>
              {status.imported === 0 ? 'Import drive' : complete ? 'Imported' : `Resume import (${status.imported}/${status.total})`}
            </Button>
            {status.epicKey && <Link href={`/browse/${status.epicKey}`}>{`Open drive ${status.epicKey}`}</Link>}
            {status.epicKey && !showingQueue && <Button appearance="subtle" onClick={onShowQueue}>Show review queue</Button>}
          </Inline>
        )}
        {status.epicKey && (
          <Stack space="space.100">
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Strong>Confluence report</Strong>
              {status.report?.url && <Link href={status.report.url} openNewTab>{`Open (published ${status.report.at} UTC)`}</Link>}
              {!spaces && <Button appearance="subtle" onClick={loadSpaces}>{status.report ? 'Refresh report…' : 'Publish report…'}</Button>}
            </Inline>
            {spaces && (
              <Inline space="space.100" alignBlock="end" shouldWrap>
                <Box xcss={xcss({ width: '280px' })}>
                  <Label labelFor={`space-${session}`}>Space</Label>
                  <Select id={`space-${session}`}
                    options={spaces.map((sp) => ({ value: sp.id, label: spaceLabel(sp) }))}
                    value={spaces.filter((sp) => sp.id === spaceId).map((sp) => ({ value: sp.id, label: spaceLabel(sp) }))[0]}
                    onChange={(o) => setSpaceId(o.value)} />
                </Box>
                <Button appearance="primary" onClick={publish} isDisabled={!spaceId || publishing}>
                  {publishing ? 'Publishing…' : 'Publish to Confluence'}
                </Button>
              </Inline>
            )}
            {published && <Text size="small">{`Published version ${published.version} with ${published.events} events.`}</Text>}
          </Stack>
        )}
      </Stack>
    </Box>
  );
};

// The Rovo "Drive analyst" tools with their inputs, for the try-it card (same as the manifest actions).
// Personal spaces have keys like "~5f5f…"; show them as "(personal space)" instead.
const spaceLabel = (sp) => `${sp.name} (${sp.key?.startsWith('~') ? 'personal space' : sp.key})`;

const AGENT_TOOLS = [
  { key: 'search-events', label: 'Search drive events', inputs: ['type', 'detail', 'review', 'agentVerdict', 'simulation', 'tFrom', 'tTo', 'limit'] },
  { key: 'get-window', label: 'Get drive window', inputs: ['t0', 't1', 'session'] },
  { key: 'event-evidence', label: 'Get event evidence', inputs: ['issueKey'] },
  { key: 'requirement-status', label: 'Get requirement status', inputs: ['requirement'] },
  { key: 'drive-summary', label: 'Get drive summary', inputs: ['session'] },
  { key: 'look-at-frames', label: 'Look at event frames (live, capped)', inputs: ['issueKey', 'question'] },
  { key: 'review-candidate', label: 'Review an event with the agent (live job)', inputs: ['issueKey', 'start'] },
];
const NUMERIC = ['tFrom', 'tTo', 'limit', 't0', 't1'];
// Inputs with a closed vocabulary are dropdowns (the same lists the tools validate against).
const ENUMS = {
  type: ['stop_sign', 'other_stop', 'turn', 'curve', 'lane_departure'],
  detail: ['full_stop', 'rolling_stop', 'no_stop', 'blinker', 'late_blinker', 'no_blinker'],
  review: ['pending', 'confirmed', 'corrected', 'rejected'],
  agentVerdict: ['confirmed', 'corrected', 'rejected', 'unverified'],
  simulation: ['pass', 'fail', 'unknown'],
  requirement: ['REQ-STOP-01', 'REQ-TURN-01'],
  start: ['true', 'false'],
};

/** Try the agent's tools without Rovo: pick one, fill its inputs, see the JSON the agent would get. */
const AgentTools = () => {
  const [tool, setTool] = useState(AGENT_TOOLS[0]);
  const [input, setInput] = useState({});
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    const clean = Object.fromEntries(Object.entries(input)
      .filter(([k, v]) => tool.inputs.includes(k) && v !== '')
      .map(([k, v]) => [k, NUMERIC.includes(k) ? Number(v) : v]));
    setResult(await invoke('runAgentTool', { tool: tool.key, input: clean }));
    setBusy(false);
  };
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Heading size="small">Drive analyst tools</Heading>
        <Text size="small">
          The Rovo agent "Drive analyst" answers with these tools. Try them here without Rovo: the output is
          exactly what the agent receives. Only "look at frames" calls Nemotron live (daily cap); the rest
          read Jira and app storage.
        </Text>
        <Box xcss={xcss({ width: '320px' })}>
          <Select options={AGENT_TOOLS.map((t) => ({ value: t.key, label: t.label }))}
            value={{ value: tool.key, label: tool.label }}
            onChange={(o) => { setTool(AGENT_TOOLS.find((t) => t.key === o.value)); setResult(null); }} />
        </Box>
        <Inline space="space.100" shouldWrap>
          {tool.inputs.map((name) => (
            <Box key={`${tool.key}-${name}`} xcss={xcss({ width: name === 'question' ? '420px' : '150px' })}>
              <Label labelFor={`in-${name}`}>{name}</Label>
              {ENUMS[name] ? (
                <Select inputId={`in-${name}`} isClearable placeholder={name === 'requirement' ? 'choose' : 'any'}
                  options={ENUMS[name].map((v) => ({ value: v, label: v }))}
                  onChange={(o) => setInput((prev) => ({ ...prev, [name]: o ? o.value : '' }))} />
              ) : (
                // Uncontrolled with a functional update: a controlled field drops keystrokes when typing fast.
                <Textfield id={`in-${name}`} defaultValue={input[name] || ''}
                  onChange={(e) => { const v = e.target.value; setInput((prev) => ({ ...prev, [name]: v })); }} />
              )}
            </Box>
          ))}
        </Inline>
        <Inline><Button onClick={run} isDisabled={busy}>{busy ? 'Running…' : 'Run tool'}</Button></Inline>
        {result && (
          <CodeBlock language="json" text={JSON.stringify(result.error ? { error: result.error } : result.output, null, 2).slice(0, 20000)} />
        )}
        {result?.ms !== undefined && <Text size="small">{`${result.ms} ms`}</Text>}
      </Stack>
    </Box>
  );
};

// ---------- simulated drives, grouped by scenario ----------

/**
 * Group the simulated drives by scenario (S01, S02, …), each group's drives ordered by controller version, so
 * the page reads as "scenario → import 1.0.0, then 1.1.0".
 */
const scenarioGroups = (drives) => {
  const byId = new Map();
  for (const d of drives.filter((x) => x.sim)) {
    const id = d.sim.scenario.id;
    if (!byId.has(id)) byId.set(id, { scenario: d.sim.scenario, drives: [] });
    byId.get(id).drives.push(d);
  }
  return [...byId.values()]
    .sort((a, b) => a.scenario.id.localeCompare(b.scenario.id))
    .map((g) => ({ ...g, drives: g.drives.sort((a, b) => compareVersions(a.sim.controller.version, b.sim.controller.version)) }));
};

// Short names for the simulation criteria, for the scenario steps ("peak braking 3.19, needs ≤ 3 m/s²").
const CRITERION_NAME = { min_speed: 'lowest speed', stop_line: 'stop-line gap', decel: 'peak braking' };

/** "fails REQ-STOP-01 (peak braking 3.19, needs ≤ 3 m/s²)" or "passes REQ-STOP-01", from the drive's metrics. */
const outcomeText = (sim) => {
  const verdicts = controllerVerdicts(sim);
  const failed = verdicts.filter((v) => v.status === 'fail');
  if (!failed.length) return `passes ${verdicts.map((v) => v.reqId).join(', ')}`;
  const why = failed.flatMap((v) => v.criteria.filter((c) => c.status === 'fail'))
    .map((c) => `${CRITERION_NAME[c.id] || c.id} ${Number(c.value).toFixed(2)}, needs ${c.threshold}`);
  return `fails ${failed.map((v) => v.reqId).join(', ')} (${why.join('; ')})`;
};

/** What the judge should see in Controller versions once every version of the scenario is imported. */
const expectedText = (group) => {
  const status = group.drives.map((d) => (controllerVerdicts(d.sim).some((v) => v.status === 'fail') ? 'fail' : 'pass'));
  const first = status[0];
  const last = status[status.length - 1];
  if (first === 'pass' && last === 'pass') return 'No Defect: every version passes.';
  if (first === 'fail' && last === 'pass') return 'A Defect opens on the failing version and closes itself when the newer version passes.';
  if (last === 'fail') return 'A Defect opens and stays open: the newest version still fails.';
  return 'See the matrix.';
};

/** One scenario: what it is, the steps in order, and one card per controller version. */
const ScenarioGroup = ({ group, queueSession, onChanged, onShowQueue }) => {
  const n = group.drives.length;
  return (
    <Stack space="space.100">
      <Heading size="small">{`Scenario ${group.scenario.id} · ${group.scenario.title}`}</Heading>
      <SectionMessage appearance="discovery" title="Steps">
        <Stack space="space.050">
          {group.drives.map((d, i) => (
            <Text key={d.session}>
              {`${i + 1}. Click Import drive on controller ${d.sim.controller.version}${i === 0 && n > 1 ? ' first' : ''}. It ${outcomeText(d.sim)}.${d.epicKey ? ' ✓ Imported.' : ''}`}
            </Text>
          ))}
          <Text>{`${n + 1}. Scroll down to Controller versions and find the ${group.scenario.id} row. ${expectedText(group)}`}</Text>
          <Text>{`${n + 2}. Optional: click Show review queue, open the event and Confirm it, to turn perception from "awaiting review" to "confirmed".`}</Text>
        </Stack>
      </SectionMessage>
      {group.drives.map((d, i) => (
        <DriveCard key={d.session} status={d} onChanged={onChanged} step={i + 1}
          showingQueue={queueSession === d.session} onShowQueue={() => onShowQueue(d.session)} />
      ))}
    </Stack>
  );
};

// ---------- controller versions (simulated drives) ----------

const VERDICT_APPEARANCE = { pass: 'success', fail: 'removed', unknown: 'default', awaiting_review: 'new' };
const PERCEPTION_TEXT = { pass: 'seen, confirmed', fail: 'perception problem', awaiting_review: 'seen, awaiting review' };
const fmt2 = (v) => (v == null ? '—' : Number(v).toFixed(2));

/** One cell of the scenario × version matrix: the controller's verdict and the perception check. */
const VersionCell = ({ cell }) => {
  if (!cell) return <Text size="small">not run</Text>;
  const m = cell.metrics || {};
  return (
    <Stack space="space.050">
      {cell.controller.map((v) => (
        <Lozenge key={v.reqId} appearance={VERDICT_APPEARANCE[v.status]} isBold>{`${v.reqId} ${v.status}`}</Lozenge>
      ))}
      <Lozenge appearance={VERDICT_APPEARANCE[cell.perception.status]}>{PERCEPTION_TEXT[cell.perception.status]}</Lozenge>
      <Text size="small">{`min ${fmt2(m.min_speed_mph)} mph · gap ${fmt2(m.stop_gap_m)} m · ${fmt2(m.peak_decel_mps2)} m/s²`}</Text>
      <Link href={`/browse/${cell.epicKey}`}>{cell.epicKey}</Link>
    </Stack>
  );
};

const ControllerVersions = ({ report, onSync, syncing, syncLog }) => (
  <Stack space="space.150">
    <Inline space="space.100" alignBlock="center" shouldWrap>
      <Heading size="medium">Controller versions</Heading>
      <Button onClick={onSync} isDisabled={syncing}>{syncing ? 'Checking…' : 'Check Defects'}</Button>
    </Inline>
    <Text size="small">
      Each simulated drive is one scenario driven by one controller version, reviewed like a real drive. The
      controller verdict is recomputed from the simulation's metrics; the perception check compares the scenario's
      ground truth with the reviewed events. A failing requirement opens one Defect per scenario, which closes when
      a newer version passes.
    </Text>
    {report.controllers.map((c) => (
      <DynamicTable
        key={c.name}
        caption={c.name}
        head={{ cells: ['Scenario', ...c.versions, 'Defect'].map((h) => ({ key: h, content: h })) }}
        rows={c.scenarios.map((s) => ({
          key: s.id,
          cells: [
            { key: 's', content: `${s.id} · ${s.approach_mph != null ? `${Math.round(s.approach_mph)} mph` : ''}` },
            ...c.versions.map((v) => ({ key: v, content: <VersionCell cell={s.cells[v]} /> })),
            {
              key: 'd',
              content: (
                <Stack space="space.050">
                  {Object.entries(s.defects || {}).filter(([, d]) => d).map(([reqId, d]) => (
                    <Inline key={reqId} space="space.050" alignBlock="center">
                      <Link href={`/browse/${d.issueKey}`}>{d.issueKey}</Link>
                      <Lozenge appearance={d.status === 'open' ? 'removed' : 'success'}>{d.status}</Lozenge>
                    </Inline>
                  ))}
                </Stack>
              ),
            },
          ],
        }))}
      />
    ))}
    {syncLog && <Text size="small">{syncLog}</Text>}
  </Stack>
);

const App = () => {
  const [drives, setDrives] = useState(null);   // every drive with its import status
  const [queueSession, setQueueSession] = useState(null); // whose review queue is shown
  const [overview, setOverview] = useState(null);
  const [error, setError] = useState(null);
  const [reqs, setReqs] = useState(null);
  const [seeding, setSeeding] = useState(false);
  const [sim, setSim] = useState(null);         // recorded runs and whether each is loaded
  const [simLog, setSimLog] = useState([]);     // what loading each run did
  const [simBusy, setSimBusy] = useState(false);
  const [versions, setVersions] = useState(null); // controller-version report of the simulated drives
  const [syncing, setSyncing] = useState(false);
  const [syncLog, setSyncLog] = useState(null);

  const loadVersions = async () => {
    const r = await invoke('versionReport');
    if (r?.error) setError(r.error); else setVersions(r);
  };
  const syncDefects = async () => {
    setSyncing(true); setError(null);
    const r = await invoke('syncSimDefects');
    if (r?.error) setError(r.error);
    else setSyncLog(r.actions.length ? r.actions.map((a) => `${a.issueKey} ${a.action.replace('_', ' ')} (${a.reqId} · ${a.scenario} · ${a.version})`).join('; ') : 'No change: every Defect matches the latest versions.');
    await loadVersions();
    setSyncing(false);
  };

  const loadRequirements = async () => {
    const r = await invoke('requirementsOverview');
    if (r?.error) setError(r.error); else setReqs(r);
  };
  const seedRequirements = async () => {
    setSeeding(true); setError(null);
    const r = await invoke('seedRequirements');
    if (r?.error) setError(r.error);
    await loadRequirements();
    setSeeding(false);
  };

  const loadSim = async () => {
    const r = await invoke('recordedRuns');
    if (r?.error) setError(r.error); else setSim(r);
  };
  // One resolver call per run, so each stays far below the 25 s limit and the log fills as it goes.
  const loadRecordedRuns = async () => {
    setSimBusy(true); setError(null);
    const log = [];
    for (const run of sim.runs.filter((x) => !x.ingested)) {
      const r = await invoke('ingestRecordedRun', { runId: run.runId });
      let text;
      if (r?.error) text = `${run.runId}: ${r.error}`;
      else if (!r.ok) text = `${run.runId}: refused: ${r.errors.join('; ')}`;
      else if (r.duplicate) text = `${run.runId}: already loaded`;
      else {
        const res = r.verdicts.map((v) => `${v.variantId} ${v.status}`).join(', ');
        const d = r.defects.map((x) => `${x.issueKey} ${x.action.replace('_', ' ')}`).join(', ');
        text = `${run.runId}: ${res}${d ? ` · Defects: ${d}` : ''}${r.eventStatus ? ` · event → ${r.eventStatus}` : ''}`;
      }
      log.push({ ok: r?.ok && !r?.error, text });
      setSimLog([...log]);
    }
    await loadSim();
    await loadRequirements();
    setSimBusy(false);
  };

  const loadQueue = async (session) => {
    setQueueSession(session);
    const o = await invoke('driveOverview', { session });
    if (o?.error) setError(o.error); else setOverview(o);
  };

  const refresh = async () => {
    loadRequirements();
    loadSim();
    loadVersions();
    const d = await invoke('listDrives');
    if (d?.error) { setError(d.error); return; }
    setDrives(d.drives);
    const current = d.drives.find((x) => x.session === queueSession && x.epicKey) || d.drives.find((x) => x.epicKey);
    if (current) await loadQueue(current.session);
  };
  useEffect(() => { refresh(); }, []);

  if (!drives && !error) return <Spinner label="Loading" />;

  const counts = (overview?.events || []).reduce((m, e) => ({ ...m, [e.review]: (m[e.review] || 0) + 1 }), {});

  return (
    <Stack space="space.300">
      <Stack space="space.100">
        <Text>
          Recorded test drives become Jira issues with the frames and CAN rows that prove them. A Nemotron agent
          reviews each candidate event and a code validator checks every claim. Nothing is final until a human
          confirms, corrects or rejects it.
        </Text>
      </Stack>

      {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}

      {/* First visit: nothing imported yet. A short path through the app, so a new user (or a judge) knows
          where to start. It disappears as soon as any drive has been imported into this project. */}
      {drives && !drives.some((d) => d.epicKey) && (
        <SectionMessage appearance="information" title="Start here">
          <Stack space="space.050">
            <Text>{`1. ${reqs?.missing > 0 ? 'Click "Create requirement issues" under Requirements.' : 'Requirement issues are ready.'}`}</Text>
            <Text>2. Import the sample drive below. It takes about two minutes and creates one issue per event.</Text>
            <Text>3. Open an event, look at its evidence, then Confirm, Correct or Reject it.</Text>
            <Text>4. Under Simulated drives, follow each scenario's steps: import controller 1.0.0, then 1.1.0, then check Controller versions.</Text>
          </Stack>
        </SectionMessage>
      )}

      {drives && (
        <Stack space="space.150">
          <Heading size="medium">Drives</Heading>
          <Text size="small">
            The sample drive ships with the app. Your own drives are uploaded with pipeline/upload_drive.py (privacy
            copies only) and appear here; importing them is up to you.
          </Text>
          {drives.filter((d) => !d.sim).map((d) => (
            <DriveCard key={d.session} status={d} onChanged={refresh}
              showingQueue={queueSession === d.session} onShowQueue={() => loadQueue(d.session)} />
          ))}
        </Stack>
      )}

      {/* The bundled simulated drives, one group per scenario, each with its steps in order. */}
      {drives && drives.some((d) => d.sim) && (
        <Stack space="space.200">
          <Heading size="medium">Simulated drives</Heading>
          <Text size="small">
            Three stop-sign scenarios, each driven in MATLAB by two versions of a stop-line controller and run through
            the same pipeline as the real drive. Work through one scenario at a time: import the older version first,
            then the newer one, then compare them under Controller versions.
          </Text>
          {scenarioGroups(drives).map((g) => (
            <ScenarioGroup key={g.scenario.id} group={g} queueSession={queueSession}
              onChanged={refresh} onShowQueue={loadQueue} />
          ))}
        </Stack>
      )}

      {reqs && (
        <Stack space="space.150">
          <Inline space="space.100" alignBlock="center">
            <Heading size="medium">Requirements</Heading>
            {reqs.missing > 0 && (
              <Button appearance="primary" onClick={seedRequirements} isDisabled={seeding}>
                {seeding ? 'Creating…' : `Create requirement issues (${reqs.missing})`}
              </Button>
            )}
          </Inline>
          <Text size="small">
            Confirmed and corrected events are linked to the requirements their type tests and checked on the
            recorded drive. Closed-loop simulation results are added per requirement once the MATLAB loop runs.
          </Text>
          <DynamicTable
            head={{ cells: ['Requirement', 'Events tested', 'Real drive', 'Simulation'].map((c) => ({ key: c, content: c })) }}
            rows={reqs.requirements.map((r) => ({
              key: r.reqId,
              cells: [
                {
                  key: 'r',
                  content: r.issueKey
                    ? <Link href={`/browse/${r.issueKey}`}>{`${r.issueKey} · ${r.reqId} · ${r.title}`}</Link>
                    : `${r.reqId} · ${r.title} (not created yet)`,
                },
                { key: 'n', content: String(r.events) },
                {
                  key: 'p',
                  content: (
                    <Inline space="space.050">
                      <Lozenge appearance="success">{`pass ${r.counts.pass || 0}`}</Lozenge>
                      <Lozenge appearance="removed">{`fail ${r.counts.fail || 0}`}</Lozenge>
                      {r.counts.unknown ? <Lozenge>{`no data ${r.counts.unknown}`}</Lozenge> : null}
                    </Inline>
                  ),
                },
                {
                  key: 's',
                  content: (
                    <Inline space="space.050">
                      <Lozenge appearance="success">{`pass ${r.simCounts?.pass || 0}`}</Lozenge>
                      <Lozenge appearance="removed">{`fail ${r.simCounts?.fail || 0}`}</Lozenge>
                      <Lozenge>{`not run ${r.simCounts?.not_run || 0}`}</Lozenge>
                    </Inline>
                  ),
                },
              ],
            }))}
          />
        </Stack>
      )}

      {sim && sim.runs.length > 0 && (
        <Box xcss={card}>
          <Stack space="space.150">
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Heading size="small">Simulation results</Heading>
              {sim.runs.some((r) => r.provenance === 'fixture') && <Lozenge appearance="moved">fixture</Lozenge>}
            </Inline>
            <Text size="small">
              {`${sim.runs.length} runs in the results-contract format (docs/sim-results-contract.md): bundled with the app, or uploaded from the MATLAB runner with pipeline/upload_drive.py --sim-run. ` +
                (sim.runs.some((r) => r.provenance === 'fixture')
                  ? 'These are hand-made test data, not MATLAB output: they exercise the results panel, the requirement matrix and Defects until the MATLAB loop records real runs. '
                  : '') +
                'Only events a human confirmed or corrected are accepted.'}
            </Text>
            <DynamicTable
              head={{ cells: ['Run', 'From', 'Controller', 'Event', 'Variants', 'Loaded'].map((c) => ({ key: c, content: c })) }}
              rows={sim.runs.map((r) => ({
                key: r.runId,
                cells: [
                  { key: 'r', content: r.runId },
                  { key: 'o', content: r.origin === 'uploaded' ? <Lozenge appearance="inprogress">uploaded</Lozenge> : <Lozenge>bundled</Lozenge> },
                  { key: 'c', content: r.version },
                  { key: 'e', content: r.eventId },
                  { key: 'v', content: String(r.variants) },
                  { key: 'l', content: r.ingested ? <Lozenge appearance="success">loaded</Lozenge> : <Lozenge>not loaded</Lozenge> },
                ],
              }))}
            />
            <Inline>
              <Button onClick={loadRecordedRuns} isDisabled={simBusy || sim.runs.every((r) => r.ingested)}>
                {simBusy ? 'Loading…' : `Load simulation results (${sim.runs.filter((r) => !r.ingested).length} new)`}
              </Button>
            </Inline>
            {simLog.map((l, i) => (
              <Text key={i} size="small">{`${l.ok ? '✓' : '✗'} ${l.text}`}</Text>
            ))}
          </Stack>
        </Box>
      )}

      {versions?.controllers?.length > 0 && (
        <ControllerVersions report={versions} onSync={syncDefects} syncing={syncing} syncLog={syncLog} />
      )}

      <AgentTools />

      {overview?.events?.length > 0 && (
        <Stack space="space.150">
          <Heading size="medium">{`Review queue · ${(drives || []).find((d) => d.session === queueSession)?.driveSummary || ''}`}</Heading>
          {overview.progress && (
            <Stack space="space.050">
              <Text size="small">{overview.progress.closed
                ? 'Drive resolved: every event has a decision and every simulation passes.'
                : `${overview.progress.counts.resolved || 0} of ${overview.progress.counts.total} events resolved; the drive closes when all are.`}</Text>
              <ProgressBar value={overview.progress.counts.total ? (overview.progress.counts.resolved || 0) / overview.progress.counts.total : 0}
                ariaLabel="Events resolved" />
            </Stack>
          )}
          <Inline space="space.100" shouldWrap>
            {['pending', 'confirmed', 'corrected', 'rejected'].map((s) => (
              <Lozenge key={s} appearance={REVIEW_APPEARANCE[s]}>{`${s}: ${counts[s] || 0}`}</Lozenge>
            ))}
          </Inline>
          <DynamicTable
            head={{ cells: ['Event', 't (s)', 'Agent', 'Human', 'Status'].map((c) => ({ key: c, content: c, isSortable: c !== 'Event' })) }}
            rows={overview.events.map((e) => ({
              key: e.key,
              cells: [
                { key: 'e', content: <Link href={`/browse/${e.key}`}>{`${e.key} · ${e.summary}`}</Link> },
                { key: 't', content: e.tStart != null ? Number(e.tStart).toFixed(1) : '', sortValue: e.tStart },
                { key: 'a', content: <Lozenge appearance={AGENT_APPEARANCE[e.agentVerdict]}>{e.agentVerdict}</Lozenge>, sortValue: e.agentVerdict },
                { key: 'h', content: <Lozenge appearance={REVIEW_APPEARANCE[e.review]}>{e.review}</Lozenge>, sortValue: e.review },
                { key: 's', content: e.status, sortValue: e.status },
              ],
            }))}
            rowsPerPage={20}
          />
        </Stack>
      )}
    </Stack>
  );
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
