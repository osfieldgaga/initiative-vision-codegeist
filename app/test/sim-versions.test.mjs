// The controller-version report (src/lib/simVersions.js): controller verdicts from the simulation metrics,
// the perception check against the scenario's ground truth, the matrix and the Defect decisions.
//   node --test test/
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { controllerVerdicts, defectAction, perceptionCheck, versionMatrix } from '../src/lib/simVersions.js';

const truth = [{ type: 'stop_sign', detail: 'full_stop', side: '', t_start: 11.0, t_end: 14.0 }];
const sim = (version, scenario, metrics) => ({
  kind: 'simulated',
  scenario: { id: scenario, title: `${scenario} title`, approach_mph: 25 },
  controller: { name: 'Stop-line controller', version },
  metrics,
  truth,
});
// The README's table, from iv_controller_loop.
const S01v110 = { min_speed_mph: 0, stop_gap_m: 1.49, peak_decel_mps2: 1.42 };
const S01v100 = { min_speed_mph: 0, stop_gap_m: 1.2, peak_decel_mps2: 3.19 };
const S02v100 = { min_speed_mph: 0, stop_gap_m: -12.3, peak_decel_mps2: 4.0 };

test('controller verdict: REQ-STOP-01 from the metrics', () => {
  const [ok] = controllerVerdicts(sim('1.1.0', 'S01', S01v110));
  assert.equal(ok.reqId, 'REQ-STOP-01');
  assert.equal(ok.status, 'pass');
  assert.deepEqual(ok.criteria.map((c) => c.status), ['pass', 'pass', 'pass']);

  const [harsh] = controllerVerdicts(sim('1.0.0', 'S01', S01v100));
  assert.equal(harsh.status, 'fail');
  assert.equal(harsh.criteria.find((c) => c.id === 'decel').status, 'fail');

  const [past] = controllerVerdicts(sim('1.0.0', 'S02', S02v100));
  assert.equal(past.criteria.find((c) => c.id === 'stop_line').status, 'fail');

  const [missing] = controllerVerdicts(sim('1.0.0', 'S01', { min_speed_mph: 0 }));
  assert.equal(missing.status, 'unknown');
});

test('versions: a malformed version sorts instead of throwing', () => {
  const m = versionMatrix([
    { session: 'a', epicKey: 'A', sim: sim('1.0.0', 'S01', S01v100), events: [] },
    { session: 'b', epicKey: 'B', sim: { ...sim('1.0.0', 'S01', S01v110), controller: { name: 'Stop-line controller', version: 'v2' } }, events: [] },
  ]);
  assert.equal(m.controllers[0].versions.length, 2);
});

test('controller verdict: nothing for a truth type no simulation requirement tests', () => {
  assert.deepEqual(controllerVerdicts({ ...sim('1.0.0', 'X', {}), truth: [{ type: 'turn', t_start: 0, t_end: 1 }] }), []);
});

const ev = (over) => ({ eventId: 'c01', issueKey: 'SCRUM-1', tStart: 11.4, tEnd: 13.0, agentType: 'stop_sign', review: 'pending', label: null, ...over });

test('perception: seen, confirmed, disputed, missed and extras', () => {
  assert.equal(perceptionCheck(truth, [ev()]).status, 'awaiting_review');
  assert.equal(perceptionCheck(truth, [ev()]).items[0].status, 'seen');

  const kept = perceptionCheck(truth, [ev({ review: 'confirmed', label: { type: 'stop_sign', detail: 'full_stop' } })]);
  assert.equal(kept.status, 'pass');
  assert.equal(kept.items[0].status, 'confirmed');

  const rejected = perceptionCheck(truth, [ev({ review: 'rejected' })]);
  assert.equal(rejected.items[0].status, 'disputed');
  assert.equal(rejected.status, 'fail');

  const wrongTime = perceptionCheck(truth, [ev({ tStart: 30, tEnd: 31 })]);
  assert.equal(wrongTime.items[0].status, 'missed');

  const none = perceptionCheck(truth, []);
  assert.equal(none.status, 'fail');
  assert.equal(none.items[0].status, 'missed');

  const extra = perceptionCheck(truth, [
    ev({ review: 'confirmed', label: { type: 'stop_sign' } }),
    ev({ eventId: 'c02', issueKey: 'SCRUM-2', tStart: 2, tEnd: 3, agentType: 'other_stop', review: 'confirmed', label: { type: 'other_stop' } }),
  ]);
  assert.equal(extra.extras.length, 1);
  assert.equal(extra.extras[0].type, 'other_stop');
  assert.equal(extra.status, 'fail');
});

test('matrix: scenarios × versions per controller, latest import wins', () => {
  const m = versionMatrix([
    { session: '20261116T1-simS01v110', epicKey: 'SCRUM-47', sim: sim('1.1.0', 'S01', S01v110), events: [ev()] },
    { session: '20261117T1-simS01v100', epicKey: 'SCRUM-50', sim: sim('1.0.0', 'S01', S01v100), events: [] },
    { session: '20261117T2-simS02v100', epicKey: 'SCRUM-52', sim: sim('1.0.0', 'S02', S02v100), events: [] },
    { session: '20261117T3-simS01v100', epicKey: 'SCRUM-54', sim: sim('1.0.0', 'S01', S01v100), events: [] },
  ]);
  assert.equal(m.controllers.length, 1);
  const c = m.controllers[0];
  assert.deepEqual(c.versions, ['1.0.0', '1.1.0']);
  assert.deepEqual(c.scenarios.map((s) => s.id), ['S01', 'S02']);
  assert.equal(c.scenarios[0].cells['1.0.0'].epicKey, 'SCRUM-54');
  assert.equal(c.scenarios[0].cells['1.1.0'].controller[0].status, 'pass');
  assert.equal(c.scenarios[1].cells['1.1.0'], undefined);
});

test('defects: open on the latest failure, comment on a newer failure, resolve on a newer pass', () => {
  const fail100 = { version: '1.0.0', status: 'fail' };
  const pass110 = { version: '1.1.0', status: 'pass' };
  const fail110 = { version: '1.1.0', status: 'fail' };
  assert.deepEqual(defectAction([fail100], null), { action: 'open', version: '1.0.0' });
  assert.deepEqual(defectAction([fail100, pass110], null), { action: 'none' });
  const open = { status: 'open', openedVersion: '1.0.0', lastVersion: '1.0.0' };
  assert.deepEqual(defectAction([fail100], open), { action: 'none' });
  assert.deepEqual(defectAction([fail100, fail110], open), { action: 'still_failing', version: '1.1.0' });
  assert.deepEqual(defectAction([fail100, pass110], open), { action: 'resolve', version: '1.1.0' });
  assert.deepEqual(defectAction([fail100, fail110], { ...open, lastVersion: '1.1.0' }), { action: 'none' });
  assert.deepEqual(defectAction([fail100, fail110], { status: 'resolved', openedVersion: '1.0.0' }), { action: 'open', version: '1.1.0' });
  assert.deepEqual(defectAction([], null), { action: 'none' });
  // Resolved by 1.1.0; the same 1.1.0 re-imported and failing must not open a duplicate, a newer one may.
  const resolved = { status: 'resolved', openedVersion: '1.0.0', resolvedVersion: '1.1.0', lastVersion: '1.1.0' };
  assert.deepEqual(defectAction([fail100, fail110], resolved), { action: 'none' });
  assert.deepEqual(defectAction([fail100], resolved), { action: 'none' });
  assert.deepEqual(defectAction([fail100, pass110, { version: '1.2.0', status: 'fail' }], resolved), { action: 'open', version: '1.2.0' });
});
