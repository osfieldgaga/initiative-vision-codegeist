import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, DynamicTable, Heading, Inline, Link, Lozenge, ProgressBar, SectionMessage, Spinner, Stack,
  Strong, Text, xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const REVIEW_APPEARANCE = { pending: 'new', confirmed: 'success', corrected: 'moved', rejected: 'removed' };
const AGENT_APPEARANCE = { confirmed: 'success', corrected: 'moved', rejected: 'removed', unverified: 'default' };
const card = xcss({ padding: 'space.200', borderRadius: 'border.radius', backgroundColor: 'color.background.neutral' });

const App = () => {
  const [status, setStatus] = useState(null);
  const [overview, setOverview] = useState(null);
  const [progress, setProgress] = useState(null); // { done, total, current }
  const [error, setError] = useState(null);
  const [reqs, setReqs] = useState(null);
  const [seeding, setSeeding] = useState(false);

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

  const refresh = async () => {
    loadRequirements();
    const s = await invoke('importStatus');
    if (s?.error) { setError(s.error); return; }
    setStatus(s);
    if (s.epicKey) {
      await invoke('openPanels'); // one-time backfill, a no-op after the first run
      const o = await invoke('driveOverview');
      if (o?.error) setError(o.error); else setOverview(o);
    }
  };
  useEffect(() => { refresh(); }, []);

  const runImport = async () => {
    setError(null);
    setProgress({ done: 0, total: status.total, current: 'Creating the drive epic…' });
    const d = await invoke('importDrive');
    if (d?.error) { setError(d.error); setProgress(null); return; }
    for (let i = 0; i < status.total; i += 1) {
      setProgress({ done: i, total: status.total, current: `Importing event ${i + 1} of ${status.total}…` });
      const r = await invoke('importEvent', { index: i });
      if (r?.error) { setError(`Event ${i + 1}: ${r.error}`); break; }
    }
    setProgress(null);
    await refresh();
  };

  // The issues exist but came from an older evidence pack: re-run every event to add the new evidence
  // (clips, attachments). No issues are created and review decisions are left alone.
  const runUpdate = async () => {
    setError(null);
    for (let i = 0; i < status.total; i += 1) {
      setProgress({ done: i, total: status.total, current: `Updating evidence for event ${i + 1} of ${status.total}…` });
      const r = await invoke('importEvent', { index: i });
      if (r?.error) { setError(`Event ${i + 1}: ${r.error}`); setProgress(null); return; }
    }
    const f = await invoke('finishUpdate');
    if (f?.error) setError(f.error);
    setProgress(null);
    await refresh();
  };

  if (!status && !error) return <Spinner label="Loading" />;

  const complete = status && status.imported === status.total;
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

      {status && (
        <Box xcss={card}>
          <Stack space="space.150">
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Heading size="small">Sample drive</Heading>
              <Lozenge appearance="success">privacy copy</Lozenge>
              {complete && <Lozenge appearance="inprogress">imported</Lozenge>}
            </Inline>
            <Text><Strong>{status.driveSummary}</Strong>{` · session ${status.session}`}</Text>
            <Text size="small">
              Recorded on a Raspberry Pi in a 2014 Chevy Malibu. Faces and number plates blurred, no GPS, no VIN.
            </Text>
            {status.otherProject && (
              <SectionMessage appearance="warning">
                <Text>{`This drive was already imported into project ${status.otherProject}. Importing here creates a second copy.`}</Text>
              </SectionMessage>
            )}
            {status.needsUpdate && !progress && (
              <SectionMessage appearance="information" title="New evidence available">
                <Text>
                  {`This app version adds a 3–5 s clip to every event (looping in the panel, full video attached to the issue). Update the ${status.imported} imported issues; review decisions stay as they are.`}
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
              <Inline space="space.150" alignBlock="center">
                <Button appearance="primary" onClick={runImport} isDisabled={complete}>
                  {status.imported === 0 ? 'Import sample drive' : complete ? 'Imported' : `Resume import (${status.imported}/${status.total})`}
                </Button>
                {status.epicKey && <Link href={`/browse/${status.epicKey}`}>{`Open drive ${status.epicKey}`}</Link>}
              </Inline>
            )}
          </Stack>
        </Box>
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
                { key: 's', content: <Lozenge>not run</Lozenge> },
              ],
            }))}
          />
        </Stack>
      )}

      {overview?.events?.length > 0 && (
        <Stack space="space.150">
          <Heading size="medium">Review queue</Heading>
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
