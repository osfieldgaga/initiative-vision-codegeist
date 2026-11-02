// Parity of the JS review agent (src/agent/) with the evaluated Python agent (initiative-vision-nebius,
// src/scripts/agent.py), on the Oct 22 drive. Runs offline, no key, no car:
//
//   node --test test/
//
// 1. Validator: 1,351 emitted events (the 37 recorded final answers and mutations of them) must get the
//    same error list, word for word, as agent.validate() gave (fixtures/validator-cases.json, written by
//    pipeline/make_validator_cases.py).
// 2. Loop: each of the 37 recorded conversations (fixtures/oct22-agent/transcripts) is replayed. At every
//    call the request the JS builds (system prompt, candidate brief, assistant turns, tool results,
//    validator errors, VL questions) must equal the one Python sent; the model's recorded reply is then fed
//    back. The resulting events must equal the recorded events.json.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AgentData } from '../src/agent/data.js';
import { review } from '../src/agent/loop.js';
import { validate } from '../src/agent/validate.js';

const here = dirname(fileURLToPath(import.meta.url));
const data = new AgentData(JSON.parse(readFileSync(join(here, '../src/data/sample-agent.json'), 'utf8')));
const fixtures = join(here, 'fixtures');

test('validator: same errors as the Python validator on every recorded case', () => {
  const { cases } = JSON.parse(readFileSync(join(fixtures, 'validator-cases.json'), 'utf8'));
  assert.ok(cases.length > 1000);
  const wrong = [];
  for (const c of cases) {
    const got = validate(c.event, data, c.answers);
    try { assert.deepEqual(got, c.errors); } catch { wrong.push({ name: c.name, python: c.errors, js: got }); }
  }
  assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} of ${cases.length} cases differ`);
});

/** A request as the transcript stores it, made comparable: images reduced to their type, and message
 *  texts that hold JSON (tool results, the candidate brief) parsed, so Python's and JS's number
 *  formatting (5.0 vs 5) don't count as differences. */
function comparable(x, key) {
  if (Array.isArray(x)) return x.map((v) => comparable(v));
  if (x && typeof x === 'object') {
    if (x.type === 'image_url') return { type: 'image_url' };
    return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, comparable(v, k)]));
  }
  if (typeof x === 'string' && key === 'content') {
    const m = /^(Candidate:\n)?([[{][\s\S]*)$/.exec(x);
    if (m) { try { return { prefix: m[1] || '', json: JSON.parse(m[2]) }; } catch { /* plain text */ } }
  }
  return x;
}

class ReplayClient {
  constructor(calls, id) { this.calls = calls; this.id = id; this.k = 0; }
  async chat(body) {
    const rec = this.calls[this.k];
    assert.ok(rec, `${this.id}: call ${this.k} isn't in the recording`);
    assert.deepEqual(comparable(JSON.parse(JSON.stringify(body))), comparable(rec.request), `${this.id}: call ${this.k} differs from the recording`);
    this.k += 1;
    return rec.response;
  }
}

const images = { jpegDataUri: async (seq) => `data:image/jpeg;base64,replay-${seq}` };
const TOOLS = ['get_window', 'rerun_vision', 'emit_event', 'look_at_frames'];

test('loop: replays all 37 recorded conversations request by request and gets the recorded events', async () => {
  const recorded = JSON.parse(readFileSync(join(fixtures, 'oct22-agent/events.json'), 'utf8'));
  const files = readdirSync(join(fixtures, 'oct22-agent/transcripts')).filter((f) => f.endsWith('.json')).sort();
  assert.equal(files.length, 37);
  let calls = 0;
  for (const brief of data.candidates) {
    const t = JSON.parse(readFileSync(join(fixtures, 'oct22-agent/transcripts', `${brief.id}.json`), 'utf8'));
    const client = new ReplayClient(t.calls, brief.id);
    const ev = await review(brief, data, client, images, TOOLS);
    assert.equal(client.k, t.calls.length, `${brief.id}: used ${client.k} of ${t.calls.length} recorded calls`);
    calls += client.k;
    const want = recorded.find((e) => e.id === brief.id);
    assert.deepEqual(JSON.parse(JSON.stringify(ev)), want, `${brief.id}: event differs from events.json`);
  }
  assert.ok(calls > 37);
});
