import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, ButtonGroup, Code, DynamicTable, EmptyState, Heading, Image, Inline, Label, LineChart, Link, Lozenge,
  Modal, ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition, ProgressBar, SectionMessage, Select,
  Spinner, Stack, Strong, Tab, TabList, TabPanel, Tabs, Text, TextArea, xcss,
} from '@forge/react';
import { invoke, view } from '@forge/bridge';
import { DETAIL_LABELS, EVENT_TYPES, eventTitle } from '../lib/vocab';

// Agent verdicts (from the Nemotron agent + code validator) and human review states → lozenge colours.
const AGENT_APPEARANCE = { confirmed: 'success', corrected: 'moved', rejected: 'removed', unverified: 'default' };
const REVIEW_APPEARANCE = { pending: 'new', confirmed: 'success', corrected: 'moved', rejected: 'removed' };
const REVIEW_TEXT = {
  pending: 'waiting for review', confirmed: 'human: confirmed', corrected: 'human: corrected', rejected: 'human: rejected',
};

// Requirement check results → lozenge colours and text.
const CHECK_APPEARANCE = { pass: 'success', fail: 'removed', unknown: 'default', sim: 'new', not_run: 'default' };
const CHECK_TEXT = { pass: 'pass', fail: 'fail', unknown: 'no data', sim: 'simulation only', not_run: 'not run' };
const CheckLozenge = ({ status, prefix }) => (
  <Lozenge appearance={CHECK_APPEARANCE[status] || 'default'}>{`${prefix ? `${prefix}: ` : ''}${CHECK_TEXT[status] || status}`}</Lozenge>
);

// Where the event is in its lifecycle (lifecycle.js), shown in the header and on the drive.
const STAGE_TEXT = {
  waiting_review: 'waiting for review',
  waiting_simulation: 'waiting for simulation',
  failing_simulation: 'simulation failing',
  resolved: 'resolved',
};
const STAGE_APPEARANCE = { waiting_review: 'new', waiting_simulation: 'inprogress', failing_simulation: 'removed', resolved: 'success' };

const frameBox = xcss({ width: '170px' });
const clipBox = xcss({ width: '320px' });

/** Speed (mph) over the window, plus the brake as a 0/5 step so both share one axis. */
const speedData = (rows) =>
  rows.flatMap((r) => [
    { t: r.t_s, value: r.mph, series: 'Speed (mph)' },
    { t: r.t_s, value: r.brake ? 5 : 0, series: 'Brake (on = 5)' },
  ]);

// The blinker drawn as a step on the steering chart, on the same side as the steering sign.
const BLINKER_LEVEL = 100;

/**
 * Steering wheel angle (degrees) over the window. GM's sign convention: positive = turning left,
 * negative = turning right (checked on c12, a real right turn that reads about -417 deg).
 * The blinker is a +100 (left) / -100 (right) step so you can see whether it came on before the wheel moved.
 */
const steeringData = (rows) =>
  rows.flatMap((r) => [
    { t: r.t_s, value: r.steer_deg ?? 0, series: 'Steering (deg, + left / - right)' },
    {
      t: r.t_s,
      value: r.blinker === 'left' ? BLINKER_LEVEL : r.blinker === 'right' ? -BLINKER_LEVEL : 0,
      series: 'Blinker (left = +100, right = -100)',
    },
  ]);

const claimsTable = (claims) => ({
  head: {
    cells: ['Claim', 'Value', 't (s)', 'Frame file', 'CAN row (ns)'].map((c) => ({ key: c, content: c })),
  },
  rows: claims.map((c, i) => ({
    key: `claim-${i}`,
    cells: [
      { key: 'f', content: c.field },
      { key: 'v', content: String(c.value) },
      { key: 't', content: Number(c.t_s).toFixed(3) },
      { key: 'fr', content: c.frame },
      { key: 'can', content: String(c.can_row) },
    ],
  })),
});

const opt = (value, label) => ({ value, label: label || value || '(none)' });

/** Modal to correct type / detail / side. Only valid combinations can be picked. */
const CorrectModal = ({ agent, onClose, onSubmit, busy }) => {
  const [type, setType] = useState(agent.type);
  const spec = EVENT_TYPES[type];
  const [detail, setDetail] = useState(spec.details.includes(agent.detail) ? agent.detail : spec.details[0]);
  const [side, setSide] = useState(spec.sides.includes(agent.side) ? agent.side : spec.sides[0]);
  const [note, setNote] = useState('');
  const pickType = (v) => {
    const s = EVENT_TYPES[v];
    setType(v);
    setDetail(s.details.includes(detail) ? detail : s.details[0]);
    setSide(s.sides.includes(side) ? side : s.sides[0]);
  };
  return (
    <Modal onClose={onClose}>
      <ModalHeader><ModalTitle>Correct the event</ModalTitle></ModalHeader>
      <ModalBody>
        <Stack space="space.150">
          <Text>{`Agent said: ${eventTitle({ ...agent, t_start: agent.t_start })}`}</Text>
          <Label labelFor="iv-type">Type</Label>
          <Select id="iv-type" value={opt(type, EVENT_TYPES[type].label)}
            options={Object.entries(EVENT_TYPES).map(([k, v]) => opt(k, v.label))}
            onChange={(o) => pickType(o.value)} />
          {spec.details.length > 1 && (<>
            <Label labelFor="iv-detail">Detail</Label>
            <Select id="iv-detail" value={opt(detail, DETAIL_LABELS[detail])}
              options={spec.details.map((d) => opt(d, DETAIL_LABELS[d]))} onChange={(o) => setDetail(o.value)} />
          </>)}
          {spec.sides.length > 1 && (<>
            <Label labelFor="iv-side">Side</Label>
            <Select id="iv-side" value={opt(side)} options={spec.sides.map((s) => opt(s))}
              onChange={(o) => setSide(o.value)} />
          </>)}
          <Label labelFor="iv-note">Note (optional)</Label>
          <TextArea id="iv-note" onChange={(e) => setNote(e.target.value)} />
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>Cancel</Button>
        <Button appearance="primary" isDisabled={busy}
          onClick={() => onSubmit({ decision: 'correct', corrected: { type, detail, side }, note })}>
          Save correction
        </Button>
      </ModalFooter>
    </Modal>
  );
};

/** Modal for rejecting, with an optional reason. */
const RejectModal = ({ onClose, onSubmit, busy }) => {
  const [note, setNote] = useState('');
  return (
    <Modal onClose={onClose}>
      <ModalHeader><ModalTitle>Reject as a false alarm</ModalTitle></ModalHeader>
      <ModalBody>
        <Stack space="space.100">
          <Text>The event is stored as a false-alarm label and the issue is closed. It will not be simulated.</Text>
          <Label labelFor="iv-reason">Why? (optional, e.g. "parking lot", "leaves read as a stop sign")</Label>
          <TextArea id="iv-reason" onChange={(e) => setNote(e.target.value)} />
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>Cancel</Button>
        <Button appearance="danger" isDisabled={busy} onClick={() => onSubmit({ decision: 'reject', note })}>Reject</Button>
      </ModalFooter>
    </Modal>
  );
};

/** The human decision: Confirm / Correct / Reject while pending, Reopen afterwards. */
const ReviewBar = ({ prop, onDecision, busy }) => {
  const [modal, setModal] = useState(null);
  const state = prop.review?.state || 'pending';
  const submit = async (p) => { await onDecision(p); setModal(null); };
  return (
    <Box xcss={xcss({ padding: 'space.100', backgroundColor: 'color.background.neutral', borderRadius: 'border.radius' })}>
      {state === 'pending' ? (
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Strong>Your decision</Strong>
          <ButtonGroup>
            <Button appearance="primary" isDisabled={busy} onClick={() => onDecision({ decision: 'confirm' })}>Confirm</Button>
            <Button isDisabled={busy} onClick={() => setModal('correct')}>Correct…</Button>
            <Button appearance="subtle" isDisabled={busy} onClick={() => setModal('reject')}>Reject…</Button>
          </ButtonGroup>
          {busy && <Spinner size="small" />}
        </Inline>
      ) : (
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Text>{`Label: ${prop.label ? eventTitle({ ...prop.label, t_start: prop.tStart }) : 'false alarm'}`}</Text>
          {prop.review?.note && <Text size="small">{`· Note: ${prop.review.note}`}</Text>}
          <Button appearance="subtle" spacing="compact" isDisabled={busy} onClick={() => onDecision({ decision: 'reopen' })}>Reopen review</Button>
          {busy && <Spinner size="small" />}
        </Inline>
      )}
      <ModalTransition>
        {modal === 'correct' && (
          <CorrectModal agent={{ ...prop.agent, t_start: prop.tStart }} busy={busy}
            onClose={() => setModal(null)} onSubmit={submit} />
        )}
        {modal === 'reject' && <RejectModal busy={busy} onClose={() => setModal(null)} onSubmit={submit} />}
      </ModalTransition>
    </Box>
  );
};

/** Key frames; the caption under each opens the frame full-size. */
const KeyFrames = ({ frames }) => {
  const [open, setOpen] = useState(null);
  if (!frames.length) return <Text>The agent cited no frames for this event.</Text>;
  return (
    <>
      <Inline space="space.100" shouldWrap>
        {frames.map((f) => (
          <Box key={f.seq} xcss={frameBox}>
            {f.data_uri ? <Image src={f.data_uri} alt={`Frame ${f.seq}`} /> : <Text>missing</Text>}
            <Button appearance="subtle" spacing="compact" isDisabled={!f.data_uri} onClick={() => setOpen(f)}>
              {`#${f.seq} · ${Number(f.t_s).toFixed(2)} s · enlarge`}
            </Button>
          </Box>
        ))}
      </Inline>
      <ModalTransition>
        {open && (
          <Modal onClose={() => setOpen(null)} width="x-large">
            <ModalHeader><ModalTitle>{`Frame #${open.seq} · ${Number(open.t_s).toFixed(2)} s · ${open.file}`}</ModalTitle></ModalHeader>
            <ModalBody><Image src={open.data_uri} alt={`Frame ${open.seq}, full size`} /></ModalBody>
            <ModalFooter><Button onClick={() => setOpen(null)}>Close</Button></ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </>
  );
};

/**
 * Run the Nemotron review agent on this event again, live (an async job; src/agent/run.js), and show the
 * result next to the recorded run. It never changes the issue: the human label stays the truth.
 */
const LiveAgentRun = ({ initial, recordedTitle }) => {
  const [run, setRun] = useState(initial?.run || null);
  const [budget, setBudget] = useState(null);
  const [error, setError] = useState(null);
  const [starting, setStarting] = useState(false);
  const active = run && ['queued', 'running'].includes(run.status);
  useEffect(() => {
    if (!active) return undefined;
    const timer = setTimeout(async () => {
      const r = await invoke('agentReviewStatus');
      if (r?.error) setError(r.error); else { setRun(r.run); setBudget(r.budget); }
    }, 4000);
    return () => clearTimeout(timer);
  }, [run]);
  const start = async () => {
    setStarting(true); setError(null);
    const r = await invoke('startAgentReview');
    if (r?.error) setError(r.error); else setRun(r.run);
    setStarting(false);
  };
  if (!initial?.can?.ok) return <Text size="small">{`Live review not available: ${initial?.can?.why || 'unknown reason'}`}</Text>;
  const res = run?.result;
  const resTitle = res && res.verdict !== 'unverified' ? eventTitle({ ...res, t_start: Number(res.t_start) }) : null;
  return (
    <Stack space="space.100">
      <Heading size="xsmall">Live agent run</Heading>
      <Text size="small">
        Runs the same Nemotron agent again: up to 8 turns with get_window, look_at_frames and emit_event, every
        claim checked by the validator. Takes 1–3 minutes in the background and uses up to 12 of the 50 daily
        Nemotron calls. The issue and your label don't change.
      </Text>
      <Inline space="space.100" alignBlock="center">
        <Button onClick={start} isDisabled={starting || active}>
          {active ? 'Running…' : starting ? 'Starting…' : run ? 'Run the agent again' : 'Run the agent live'}
        </Button>
        {active && <Spinner size="small" />}
        {active && <Text size="small">{`${run.status} · turn ${run.turn || 0} · ${run.calls || 0} Nemotron calls`}</Text>}
        {budget && <Text size="small">{`${budget.left} of ${budget.cap} calls left today`}</Text>}
      </Inline>
      {error && <SectionMessage appearance="warning"><Text>{error}</Text></SectionMessage>}
      {run?.status === 'failed' && <SectionMessage appearance="warning"><Text>{`The run failed: ${run.error}`}</Text></SectionMessage>}
      {run?.status === 'done' && res && (
        <SectionMessage appearance={run.sameAsRecorded ? 'success' : 'warning'}
          title={run.sameAsRecorded ? 'Same answer as the recorded run' : 'Different from the recorded run'}>
          <Inline space="space.100" shouldWrap>
            <Lozenge appearance={AGENT_APPEARANCE[res.verdict] || 'default'}>{`live: ${res.verdict}`}</Lozenge>
            {resTitle && <Text><Strong>{resTitle}</Strong></Text>}
            <Lozenge>{`validator: ${res.validation}`}</Lozenge>
          </Inline>
          <Text>{res.reason}</Text>
          <Text size="small">{`Recorded run: ${recordedTitle}. ${res.turns ? `${res.turns} turns · ` : ''}${run.calls} Nemotron calls · ${Math.round(run.seconds || 0)} s · finished ${(run.finishedAt || '').slice(0, 16).replace('T', ' ')} UTC`}</Text>
        </SectionMessage>
      )}
      {run?.status === 'done' && res?.claims?.length > 0 && <DynamicTable {...claimsTable(res.claims)} />}
      {run?.status === 'done' && (res?.frames_checked || []).map((fc, i) => (
        <Text key={i} size="small">{`${fc.question} → ${fc.answer} (live)`}</Text>
      ))}
    </Stack>
  );
};

const EventView = ({ data, reload }) => {
  const { prop, event: e } = data;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [recheck, setRecheck] = useState(null);
  const [rechecking, setRechecking] = useState(false);

  const decide = async (p) => {
    setBusy(true); setError(null);
    const r = await invoke('review', p);
    if (r?.error) setError(r.error);
    await reload();
    setBusy(false);
    // Status, labels, summary and the new comment changed: refresh the rest of the issue view.
    try { await view.refresh(); } catch (_) { /* not available in every view */ }
  };
  const runRecheck = async () => {
    setRechecking(true);
    setRecheck(await invoke('recheckFrames'));
    setRechecking(false);
  };

  const state = prop.review?.state || 'pending';
  const title = eventTitle({ ...(prop.label || prop.agent), t_start: prop.tStart });
  return (
    <Stack space="space.150">
      {/* Compact header: what the event is, and where it stands. */}
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Heading size="small">{title}</Heading>
        <Lozenge appearance={STAGE_APPEARANCE[data.stage] || 'default'} isBold>{STAGE_TEXT[data.stage] || data.stage}</Lozenge>
        <Lozenge appearance={REVIEW_APPEARANCE[state]}>{REVIEW_TEXT[state]}</Lozenge>
        <Lozenge appearance={AGENT_APPEARANCE[e.verdict] || 'default'}>{`agent: ${e.verdict}`}</Lozenge>
        <Lozenge>{`validator: ${e.validation}`}</Lozenge>
        <Text size="small">{`${e.t_start.toFixed(1)}–${e.t_end.toFixed(1)} s · ${e.id}`}</Text>
      </Inline>
      {prop.label && (prop.label.type !== prop.agent.type || prop.label.detail !== prop.agent.detail || prop.label.side !== prop.agent.side) && (
        <Text size="small">{`The agent said: ${eventTitle({ ...prop.agent, t_start: prop.tStart })}`}</Text>
      )}
      {data.truth && <ScenarioTruth truth={data.truth} />}
      <ReviewBar prop={prop} onDecision={decide} busy={busy} />
      {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}

      <Tabs id="iv-event-tabs">
        <TabList>
          <Tab>Evidence</Tab>
          <Tab>{`Requirements & simulation${data.simulation ? ` (${data.simulation.status})` : ''}`}</Tab>
          <Tab>Agent reasoning</Tab>
        </TabList>

        <TabPanel>
          <Stack space="space.150">
            {e.clip && (
              <Inline space="space.200" alignBlock="start" shouldWrap>
                {e.clip.preview && (
                  <Box xcss={clipBox}>
                    <Image src={e.clip.preview} alt={`Clip of ${e.id}, looping`} />
                  </Box>
                )}
                <Stack space="space.050">
                  <Strong>{`Clip ${e.clip.t0.toFixed(1)}–${e.clip.t1.toFixed(1)} s`}</Strong>
                  <Text size="small">
                    Loops. Burned in: time, speed, steering (L/R), brake and blinker; a red border marks the event.
                  </Text>
                  {e.clip.attachment && (
                    <Link href={`/secure/attachment/${e.clip.attachment.id}/${encodeURIComponent(e.clip.attachment.filename)}`} openNewTab>
                      Full-quality video (pause, scrub, full screen)
                    </Link>
                  )}
                </Stack>
              </Inline>
            )}
            <KeyFrames frames={e.frames} />
            <LineChart title="Speed and brake (±5 s)" data={speedData(e.can_window)}
              xAccessor="t" yAccessor="value" colorAccessor="series" />
            <LineChart title="Steering wheel and blinker (±5 s)" data={steeringData(e.can_window)}
              xAccessor="t" yAccessor="value" colorAccessor="series" />
          </Stack>
        </TabPanel>

        <TabPanel>
          <Stack space="space.200">
            <RequirementsTested prop={prop} requirements={data.requirements || []} />
            {data.truth
              ? <ControllerSection truth={data.truth} />
              : <SimulationSection prop={prop} sim={data.simulation} />}
          </Stack>
        </TabPanel>

        <TabPanel>
          <Stack space="space.150">
            <Text>{e.reason}</Text>
            <Text><Strong>Why the rules flagged it: </Strong>{e.candidate?.rule}</Text>
            <Heading size="xsmall">Claims, each checked against the data by the validator</Heading>
            {e.claims?.length ? <DynamicTable {...claimsTable(e.claims)} /> : <Text>No claims.</Text>}
            <Heading size="xsmall">Frames checked by the vision model</Heading>
            {e.frames_checked?.length ? e.frames_checked.map((fc, i) => (
              <Text key={i}>{`${fc.question} → ${fc.answer} (recorded)`}</Text>
            )) : <Text>None.</Text>}
            {e.frames_checked?.length > 0 && (
              <Inline>
                <Button onClick={runRecheck} isDisabled={rechecking}>
                  {rechecking ? 'Asking Nemotron VL…' : 'Re-check live with Nemotron VL'}
                </Button>
              </Inline>
            )}
            {recheck?.error && <SectionMessage appearance="warning"><Text>{recheck.error}</Text></SectionMessage>}
            {recheck && !recheck.error && (
              <SectionMessage appearance="information" title="Live answer">
                <Text>{recheck.live}</Text>
                <Text size="small">{`${recheck.model} · ${recheck.tokens ?? '?'} tokens · ${recheck.seconds.toFixed(1)} s`}</Text>
              </SectionMessage>
            )}
            <LiveAgentRun initial={data.agentRun}
              recordedTitle={`${e.verdict}${e.verdict === 'unverified' ? '' : `: ${eventTitle({ ...e, t_start: e.t_start })}`}`} />
          </Stack>
        </TabPanel>
      </Tabs>
      <Text size="small">{`Drive ${prop.session} · privacy copy (faces and plates blurred, no GPS, no VIN)`}</Text>
    </Stack>
  );
};

/**
 * The requirements this event tests. An event only counts as a test once a human has confirmed or corrected
 * it; its (human) type decides which requirements apply. Each criterion is checked on the recorded drive.
 */
const RequirementsTested = ({ prop, requirements }) => {
  if (!prop.label) {
    return <Text size="small">Requirements: linked once a human confirms or corrects this event.</Text>;
  }
  if (!requirements.length) return <Text size="small">Requirements: none apply to this event type.</Text>;
  return (
    <Stack space="space.100">
      <Heading size="xsmall">Requirements this event tests (checked on the recorded drive)</Heading>
      {requirements.map((r) => (
        <Stack key={r.reqId} space="space.050">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            {r.issueKey
              ? <Link href={`/browse/${r.issueKey}`}>{`${r.issueKey} · ${r.reqId} · ${r.title}`}</Link>
              : <Text>{`${r.reqId} · ${r.title} (no requirement issue yet)`}</Text>}
            <CheckLozenge status={r.status} prefix="real drive" />
          </Inline>
          {r.results.map((c) => (
            <Inline key={c.criterionId} space="space.100" alignBlock="center" shouldWrap>
              <CheckLozenge status={c.status} />
              <Text size="small">{`${c.text}: ${c.detail}${c.canRow ? ` (CAN row ${c.canRow})` : ''}`}</Text>
            </Inline>
          ))}
        </Stack>
      ))}
    </Stack>
  );
};

const fmtNum = (v) => (v === null || v === undefined ? '—' : Number(v).toFixed(2));
const metricsText = (criteria) => criteria.map((c) => `${c.metric} ${fmtNum(c.value)}`).join(' · ');

/** Speed and distance-to-stop-line traces, one series per variant (and controller version). */
const traceData = (traces, field, name) =>
  traces.flatMap((tr) => tr.t_s.map((t, i) => ({ t, value: tr[field]?.[i], series: name(tr) })))
    .filter((d) => d.value !== undefined && d.value !== null);

const FixtureTag = ({ items }) =>
  (items.some((x) => x.provenance === 'fixture')
    ? <Lozenge appearance="moved">fixture: hand-made test data, not MATLAB</Lozenge>
    : null);

// ---------- simulated drives: the scenario's ground truth and the controller's verdict ----------

const TRUTH_TEXT = {
  confirmed: 'matches, confirmed by a human',
  seen: 'matches, waiting for your review',
  disputed: 'matches the time, but the review disagrees',
  missed: 'not this event',
};

/** The scenario put this there: shown as evidence beside the agent's event. The human decision stays the label. */
const ScenarioTruth = ({ truth }) => (
  <SectionMessage appearance="information" title={`Simulated drive · ${truth.scenario.id} · ${truth.controller.name} ${truth.controller.version}`}>
    <Stack space="space.050">
      {truth.truth.map((t, i) => (
        <Inline key={i} space="space.100" alignBlock="center" shouldWrap>
          {/* The truth spans the whole scenario window (e.g. 1.8–16.6 s), so we show the window only, not a single
              start time that would look like it disagrees with the event's own time. */}
          <Text>{`Scenario ground truth: ${eventTitle({ type: t.type, detail: t.detail, side: t.side, t_start: 0 }).replace(/ · [\d.]+ s$/, '')}, between ${t.t_start.toFixed(1)} and ${t.t_end.toFixed(1)} s`}</Text>
          <Lozenge appearance={t.matchesThisEvent ? (t.status === 'disputed' ? 'moved' : 'success') : 'default'}>
            {t.matchesThisEvent ? TRUTH_TEXT[t.status] : 'not this event'}
          </Lozenge>
        </Inline>
      ))}
      <Text size="small">The truth is evidence, not the answer: your Confirm, Correct or Reject is the label.</Text>
    </Stack>
  </SectionMessage>
);

/** On a simulated drive the drive is the simulation: the controller's metrics against the requirements. */
const ControllerSection = ({ truth }) => (
  <Stack space="space.100">
    <Inline space="space.100" alignBlock="center" shouldWrap>
      <Heading size="xsmall">{`Controller ${truth.controller.name} ${truth.controller.version}`}</Heading>
      {truth.controllerVerdicts.map((v) => <CheckLozenge key={v.reqId} status={v.status} prefix={v.reqId} />)}
    </Inline>
    {truth.controllerVerdicts.map((v) => (
      <DynamicTable
        key={v.reqId}
        head={{ cells: ['Criterion', 'Value', 'Needs', 'Result'].map((c) => ({ key: c, content: c })) }}
        rows={v.criteria.map((c) => ({
          key: c.id,
          cells: [
            { key: 't', content: c.text },
            { key: 'v', content: c.value === null ? '—' : `${c.metric} = ${c.value.toFixed(2)}` },
            { key: 'n', content: c.threshold },
            { key: 's', content: <CheckLozenge status={c.status} /> },
          ],
        }))}
      />
    ))}
    <Text size="small">
      Recomputed by the app from the simulation's metrics. Once you confirm the event, it takes this verdict; a
      failure opens a Defect for the requirement in this scenario (see the project page's Controller versions).
    </Text>
  </Stack>
);

/** A Defect opened from a simulated drive: requirement × scenario × controller. */
const SimDefectView = ({ data }) => {
  const p = data.prop;
  return (
    <Stack space="space.100">
      <Heading size="small">{`${p.reqId} fails in ${p.scenarioId}`}</Heading>
      <Text>{`Opened for ${p.controller} ${p.openedVersion}. It resolves itself when a newer version passes the same requirement in this scenario.`}</Text>
      <Inline space="space.100" shouldWrap>
        <Link href={`/browse/${p.epicKey}`}>{`Simulated drive ${p.epicKey}`}</Link>
        {p.reqIssue && <Link href={`/browse/${p.reqIssue}`}>{`Requirement ${p.reqIssue}`}</Link>}
      </Inline>
    </Stack>
  );
};

/** Closed-loop simulation results of this event (from the results contract). */
const SimulationSection = ({ prop, sim }) => {
  if (!sim) {
    return prop.label
      ? <Text size="small">Simulation: not run yet. Results arrive through the results contract.</Text>
      : null;
  }
  const table = {
    head: { cells: ['Requirement', 'Variant', 'Result', 'Controller', 'Metrics', 'Defect'].map((c) => ({ key: c, content: c })) },
    rows: sim.cells.map((c) => ({
      key: `${c.reqId}|${c.variantId}`,
      cells: [
        { key: 'r', content: c.reqId },
        { key: 'v', content: c.variantId },
        { key: 's', content: <CheckLozenge status={c.status} /> },
        { key: 'c', content: c.version },
        { key: 'm', content: metricsText(c.criteria) },
        { key: 'd', content: c.defect ? <Link href={`/browse/${c.defect}`}>{c.defect}</Link> : '—' },
      ],
    })),
  };
  const label = (tr) => `${tr.variantId} (v${tr.version})`;
  return (
    <Stack space="space.100">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Heading size="xsmall">Closed-loop simulation</Heading>
        <CheckLozenge status={sim.status} prefix={`controller ${sim.latestVersion}`} />
        <FixtureTag items={sim.cells} />
      </Inline>
      {sim.stale && (
        <SectionMessage appearance="warning">
          <Text>The label changed after these runs. They describe the old scenario; re-run the simulation.</Text>
        </SectionMessage>
      )}
      <DynamicTable {...table} />
      {sim.traces.length > 0 && (
        <LineChart title="Simulated speed (mph)" data={traceData(sim.traces, 'speed_mph', label)}
          xAccessor="t" yAccessor="value" colorAccessor="series" />
      )}
      {sim.traces.some((tr) => tr.gap_m) && (
        <LineChart title="Distance to the stop line (m, below 0 = past the line)" data={traceData(sim.traces, 'gap_m', label)}
          xAccessor="t" yAccessor="value" colorAccessor="series" />
      )}
    </Stack>
  );
};

/** Panel on a Defect issue: what failed, and every controller version run on the same scenario variant. */
const DefectView = ({ data }) => {
  const table = {
    head: { cells: ['Controller', 'Result', 'Metrics', 'Run'].map((c) => ({ key: c, content: c })) },
    rows: data.history.map((h) => ({
      key: h.runId,
      cells: [
        { key: 'v', content: h.version },
        { key: 's', content: <CheckLozenge status={h.status} /> },
        { key: 'm', content: h.criteria.map((c) => `${c.metric} ${fmtNum(c.value)} (${c.threshold})`).join(' · ') },
        { key: 'r', content: <Code>{h.runId}</Code> },
      ],
    })),
  };
  const traced = data.history.filter((h) => h.trace).map((h) => ({ ...h.trace, version: h.version }));
  const label = (tr) => `controller ${tr.version}`;
  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Heading size="small">{`${data.reqId} · ${data.title}`}</Heading>
        <Lozenge appearance={data.status === 'resolved' ? 'success' : 'removed'}>
          {data.status === 'resolved' ? `resolved in ${data.resolvedVersion}` : `open since ${data.openedVersion}`}
        </Lozenge>
        <FixtureTag items={data.history} />
      </Inline>
      <Text>
        {`Scenario variant "${data.variantId}" of `}
        <Link href={`/browse/${data.eventIssue}`}>{`${data.eventIssue} (${data.eventId})`}</Link>
        {', built from the real drive. Requirement: '}
        {data.reqIssue ? <Link href={`/browse/${data.reqIssue}`}>{data.reqIssue}</Link> : data.reqId}
        {`. Controller: ${data.controller}.`}
      </Text>
      <Heading size="xsmall">Every run of this scenario variant</Heading>
      <DynamicTable {...table} />
      {traced.length > 0 && (
        <LineChart title="Simulated speed (mph) by controller version" data={traceData(traced, 'speed_mph', label)}
          xAccessor="t" yAccessor="value" colorAccessor="series" />
      )}
      {traced.some((tr) => tr.gap_m) && (
        <LineChart title="Distance to the stop line (m, below 0 = past the line)" data={traceData(traced, 'gap_m', label)}
          xAccessor="t" yAccessor="value" colorAccessor="series" />
      )}
      <Text size="small">Closes itself when a newer controller version passes this requirement on this variant.</Text>
    </Stack>
  );
};

/** Panel on a requirement issue: the acceptance criteria and the verification matrix. */
const RequirementView = ({ data }) => {
  const criteriaTable = {
    head: { cells: ['Criterion', 'Threshold', 'Checked on'].map((c) => ({ key: c, content: c })) },
    rows: data.criteria.map((c) => ({
      key: c.id,
      cells: [
        { key: 'c', content: c.text },
        { key: 't', content: <Code>{`${c.metric} ${c.threshold}`}</Code> },
        { key: 'w', content: c.where.map((w) => (w === 'real' ? 'real drive' : 'simulation')).join(', ') },
      ],
    })),
  };
  const matrix = {
    head: {
      cells: ['Event', 't (s)', 'Real drive', 'Evidence', 'Simulation'].map((c) => ({
        key: c, content: c, isSortable: c === 't (s)' || c === 'Real drive',
      })),
    },
    rows: data.rows.map((r) => ({
      key: r.key,
      cells: [
        { key: 'e', content: <Link href={`/browse/${r.key}`}>{`${r.key} · ${r.summary}`}</Link> },
        { key: 't', content: Number(r.tStart).toFixed(1), sortValue: r.tStart },
        { key: 'r', content: <CheckLozenge status={r.status} />, sortValue: r.status },
        {
          key: 'd',
          content: r.results.filter((c) => c.status !== 'sim').map((c) => c.detail).join('; ') || '—',
        },
        {
          key: 's',
          content: r.sim
            ? <CheckLozenge status={r.sim.status} prefix={`v${r.sim.latestVersion} · ${r.sim.cells.filter((c) => c.status === 'pass').length}/${r.sim.cells.length}`} />
            : <CheckLozenge status="not_run" />,
          sortValue: r.sim?.status || 'not_run',
        },
      ],
    })),
  };
  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Heading size="small">{`${data.reqId} · ${data.title}`}</Heading>
        <CheckLozenge status="pass" prefix={`real drive ${data.counts.pass || 0}`} />
        <CheckLozenge status="fail" prefix={`real drive ${data.counts.fail || 0}`} />
        <CheckLozenge status="pass" prefix={`simulation ${data.simCounts.pass || 0}`} />
        <CheckLozenge status="fail" prefix={`simulation ${data.simCounts.fail || 0}`} />
        <CheckLozenge status="not_run" prefix={`simulation ${data.simCounts.not_run || 0}`} />
      </Inline>
      <Text>{data.text}</Text>
      <Heading size="xsmall">Acceptance criteria</Heading>
      <DynamicTable {...criteriaTable} />
      <Heading size="xsmall">Verification matrix</Heading>
      <Text size="small">
        {`Every drive event a human confirmed or corrected as "${data.appliesTo.type}" tests this requirement. ` +
          'Real-drive results show what the driver did in the recorded scenario (the baseline); the controller ' +
          'is verified in closed-loop simulation.'}
      </Text>
      {data.rows.length
        ? <DynamicTable {...matrix} rowsPerPage={20} />
        : (
          <EmptyState header="No reviewed events yet"
            description={`Confirm or correct "${data.appliesTo.type}" events in the review queue; they are linked here automatically.`} />
        )}
      <Text size="small">{data.simulation.note}</Text>
    </Stack>
  );
};

/** Panel on the drive's epic: progress toward closing it, and every event. */
const DriveView = ({ data }) => {
  const counts = data.events.reduce((m, e) => ({ ...m, [e.review]: (m[e.review] || 0) + 1 }), {});
  const pr = data.progress?.counts || {};
  const resolved = pr.resolved || 0;
  return (
    <Stack space="space.150">
      {data.progress && (
        <Stack space="space.050">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Strong>{data.progress.closed ? 'Drive resolved' : `${resolved} of ${pr.total} events resolved`}</Strong>
            {['waiting_review', 'waiting_simulation', 'failing_simulation'].map((k) => (pr[k]
              ? <Lozenge key={k} appearance={STAGE_APPEARANCE[k]}>{`${STAGE_TEXT[k]}: ${pr[k]}`}</Lozenge>
              : null))}
          </Inline>
          <ProgressBar value={pr.total ? resolved / pr.total : 0} ariaLabel="Events resolved"
            appearance={data.progress.closed ? 'success' : 'default'} />
          <Text size="small">
            The drive closes by itself once every event is rejected, or confirmed or corrected with its simulation
            passing (events with no simulation-tested requirement are resolved by the human decision alone).
          </Text>
        </Stack>
      )}
      <Inline space="space.100" shouldWrap>
        {['pending', 'confirmed', 'corrected', 'rejected'].map((s) => (
          <Lozenge key={s} appearance={REVIEW_APPEARANCE[s]}>{`${REVIEW_TEXT[s]}: ${counts[s] || 0}`}</Lozenge>
        ))}
      </Inline>
      <DynamicTable
        head={{ cells: ['Event', 'Agent', 'Human', 'Status'].map((c) => ({ key: c, content: c })) }}
        rows={data.events.map((e) => ({
          key: e.key,
          cells: [
            { key: 'e', content: <Link href={`/browse/${e.key}`}>{`${e.key} · ${e.summary}`}</Link> },
            { key: 'a', content: <Lozenge appearance={AGENT_APPEARANCE[e.agentVerdict]}>{e.agentVerdict}</Lozenge> },
            { key: 'h', content: <Lozenge appearance={REVIEW_APPEARANCE[e.review]}>{e.review}</Lozenge> },
            { key: 's', content: e.status },
          ],
        }))}
        rowsPerPage={20}
      />
    </Stack>
  );
};

const App = () => {
  const [data, setData] = useState(null);
  const load = async () => setData(await invoke('getPanel'));
  useEffect(() => { load(); }, []);

  if (!data) return <Spinner label="Loading drive evidence" />;
  if (data.error) return <SectionMessage appearance="error"><Text>{data.error}</Text></SectionMessage>;
  if (data.kind === 'none') {
    return (
      <EmptyState header="Not a drive event"
        description="This panel shows evidence for issues created by Initiative Vision. Import a drive from the project's Initiative Vision page." />
    );
  }
  if (data.kind === 'drive') return <DriveView data={data} />;
  if (data.kind === 'requirement') return <RequirementView data={data} />;
  if (data.kind === 'defect') return <DefectView data={data} />;
  if (data.kind === 'sim-defect') return <SimDefectView data={data} />;
  return <EventView data={data} reload={load} />;
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
