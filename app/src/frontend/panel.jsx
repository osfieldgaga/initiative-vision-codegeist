import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, ButtonGroup, DynamicTable, EmptyState, Heading, Image, Inline, Label, LineChart, Link, Lozenge,
  Modal, ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition, SectionMessage, Select, Spinner,
  Stack, Strong, Text, TextArea, xcss,
} from '@forge/react';
import { invoke, view } from '@forge/bridge';
import { DETAIL_LABELS, EVENT_TYPES, eventTitle } from '../lib/vocab';

// Agent verdicts (from the Nemotron agent + code validator) and human review states → lozenge colours.
const AGENT_APPEARANCE = { confirmed: 'success', corrected: 'moved', rejected: 'removed', unverified: 'default' };
const REVIEW_APPEARANCE = { pending: 'new', confirmed: 'success', corrected: 'moved', rejected: 'removed' };
const REVIEW_TEXT = {
  pending: 'waiting for review', confirmed: 'human: confirmed', corrected: 'human: corrected', rejected: 'human: rejected',
};

const frameBox = xcss({ width: '170px' });

/** Speed (mph) over the window, plus the brake as a 0/5 step so both share one axis. */
const chartData = (rows) =>
  rows.flatMap((r) => [
    { t: r.t_s, value: r.mph, series: 'Speed (mph)' },
    { t: r.t_s, value: r.brake ? 5 : 0, series: 'Brake (on = 5)' },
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

const ReviewBar = ({ prop, onDecision, busy }) => {
  const [modal, setModal] = useState(null);
  const state = prop.review?.state || 'pending';
  const submit = async (p) => { await onDecision(p); setModal(null); };
  return (
    <Box xcss={xcss({ padding: 'space.150', backgroundColor: 'color.background.neutral', borderRadius: 'border.radius' })}>
      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Strong>Human review</Strong>
          <Lozenge appearance={REVIEW_APPEARANCE[state]} isBold>{REVIEW_TEXT[state]}</Lozenge>
          {prop.label && state !== 'pending' && (
            <Text>{`label: ${eventTitle({ ...prop.label, t_start: prop.tStart })}`}</Text>
          )}
        </Inline>
        {state === 'pending' ? (
          <ButtonGroup>
            <Button appearance="primary" isDisabled={busy} onClick={() => onDecision({ decision: 'confirm' })}>Confirm</Button>
            <Button isDisabled={busy} onClick={() => setModal('correct')}>Correct…</Button>
            <Button appearance="subtle" isDisabled={busy} onClick={() => setModal('reject')}>Reject…</Button>
            {busy && <Spinner size="small" />}
          </ButtonGroup>
        ) : (
          <Inline space="space.100" alignBlock="center">
            {prop.review?.note && <Text>{`Note: ${prop.review.note}`}</Text>}
            <Button appearance="subtle" isDisabled={busy} onClick={() => onDecision({ decision: 'reopen' })}>Reopen review</Button>
            {busy && <Spinner size="small" />}
          </Inline>
        )}
      </Stack>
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

  return (
    <Stack space="space.200">
      <ReviewBar prop={prop} onDecision={decide} busy={busy} />
      {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}

      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Heading size="small">{eventTitle({ ...prop.agent, t_start: prop.tStart })}</Heading>
        <Lozenge appearance={AGENT_APPEARANCE[e.verdict] || 'default'}>{`agent: ${e.verdict}`}</Lozenge>
        <Lozenge>{`validator: ${e.validation}`}</Lozenge>
        <Text size="small">{`${e.t_start.toFixed(2)}–${e.t_end.toFixed(2)} s · ${e.id}`}</Text>
      </Inline>
      <Text>{e.reason}</Text>
      <Text><Strong>Why the rules flagged it: </Strong>{e.candidate?.rule}</Text>

      <Heading size="xsmall">Key frames</Heading>
      {e.frames.length ? (
        <Inline space="space.100" shouldWrap>
          {e.frames.map((f) => (
            <Box key={f.seq} xcss={frameBox}>
              {f.data_uri ? <Image src={f.data_uri} alt={`Frame ${f.seq}`} /> : <Text>missing</Text>}
              <Text size="small">{`#${f.seq} · ${Number(f.t_s).toFixed(2)} s`}</Text>
            </Box>
          ))}
        </Inline>
      ) : <Text>The agent cited no frames for this event.</Text>}

      <LineChart title="CAN around the event (±5 s)" data={chartData(e.can_window)}
        xAccessor="t" yAccessor="value" colorAccessor="series" />

      <Heading size="xsmall">Claims, each checked against the data by the validator</Heading>
      {e.claims?.length ? <DynamicTable {...claimsTable(e.claims)} /> : <Text>No claims.</Text>}

      <Heading size="xsmall">Frames checked by the vision model</Heading>
      {e.frames_checked?.length ? e.frames_checked.map((fc, i) => (
        <Text key={i}>{`${fc.question} → ${fc.answer} (recorded)`}</Text>
      )) : <Text>None.</Text>}
      {e.frames_checked?.length > 0 && (
        <Inline space="space.100" alignBlock="center">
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
      <Text size="small">{`Drive ${prop.session} · privacy copy (faces and plates blurred, no GPS, no VIN)`}</Text>
    </Stack>
  );
};

const DriveView = ({ data }) => {
  const counts = data.events.reduce((m, e) => ({ ...m, [e.review]: (m[e.review] || 0) + 1 }), {});
  return (
    <Stack space="space.150">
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
  return <EventView data={data} reload={load} />;
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
