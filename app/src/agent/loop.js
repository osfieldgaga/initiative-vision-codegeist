// The Nemotron review loop: a port of review() in the Python agent (agent.py). One short conversation per
// candidate with Nemotron 3 Super (temperature 0) and four tools: get_window, look_at_frames (Nemotron VL),
// rerun_vision and emit_event. emit_event goes through validate(); a failed check goes back to the model as
// the tool result, MAX_EMITS times at most, after which the candidate is kept as the rules found it,
// marked "unverified".
//
// The model client and the frame images are passed in, so the same loop runs live (Token Factory from
// Forge) and in the parity test (replaying the recorded Python run, request by request).
//   client.chat(body) -> the response JSON (choices[0].message with content and tool_calls)
//   images.jpegDataUri(seq, file) -> "data:image/jpeg;base64,..." or null when that frame isn't available
import { PyError, pyFixed, pyFloat, pyInt, pyRepr, pyStrip, roundHalfEven } from './py.js';
import { validate } from './validate.js';

/** Python's json.dumps(x): ", " and ": " separators, non-ASCII escaped. Floats print as JS numbers. */
export function pyJson(x) {
  const esc = (s) => JSON.stringify(s).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  if (x === null || x === undefined) return 'null';
  if (typeof x === 'string') return esc(x);
  if (typeof x === 'number') return Object.is(x, -0) ? '-0.0' : Number.isFinite(x) ? String(x) : (Number.isNaN(x) ? 'NaN' : x > 0 ? 'Infinity' : '-Infinity');
  if (typeof x === 'boolean') return String(x);
  if (Array.isArray(x)) return `[${x.map(pyJson).join(', ')}]`;
  return `{${Object.entries(x).map(([k, v]) => `${esc(k)}: ${pyJson(v)}`).join(', ')}}`;
}

/** np.linspace(0, n-1, k).round(): which rows a long window keeps. */
export function thin(rows, n) {
  if (rows.length <= n) return rows;
  const step = (rows.length - 1) / (n - 1);
  const out = [];
  for (let i = 0; i < n; i += 1) out.push(rows[i === n - 1 ? rows.length - 1 : roundHalfEven(i * step)]);
  return out;
}

function table(data, rows) {
  const cols = rows.length ? data.columns : [];
  return { columns: cols, rows: rows.map((r) => cols.map((c) => r.view[c])) };
}

/** Python KeyError/ValueError/TypeError text for "bad arguments: ...". */
function keyOf(args, k) {
  if (!(k in args)) throw new PyError('KeyError', pyRepr(k));
  return args[k];
}

async function look(data, client, images, seqsIn, question) {
  const C = data.spec.constants;
  const seqs = (Array.isArray(seqsIn) ? seqsIn : []).map(pyInt).slice(0, C.MAX_FRAMES);
  const missing = seqs.filter((s) => !data.frames.has(s));
  if (missing.length || !seqs.length) return { error: missing.length ? `no such frame(s): ${pyRepr(missing)}` : 'give at least one seq' };
  const content = [{ type: 'text', text: data.spec.vl_prompt + question }];
  for (const s of seqs) {
    const f = data.frames.get(s);
    const uri = await images.jpegDataUri(s, f.file);
    if (!uri) return { error: `frame ${s} is not available to look at here; ask about the key frames given with the candidate` };
    content.push({ type: 'text', text: `Frame ${s} (t = ${pyFixed(f.t, 2)} s):` }, { type: 'image_url', image_url: { url: uri } });
  }
  const body = {
    model: data.spec.models.vl, temperature: 0, max_tokens: 400,
    messages: [{ role: 'user', content }], chat_template_kwargs: { enable_thinking: false },
  };
  const answer = (await client.chat(body)).choices[0].message.content || '';
  return { seqs, answer: pyStrip(answer) };
}

async function runTool(name, args, data, client, images) {
  const C = data.spec.constants;
  if (name === 'get_window') {
    const t0 = pyFloat(keyOf(args, 't_start'));
    let t1 = pyFloat(keyOf(args, 't_end'));
    t1 = Math.min(t1, t0 + C.MAX_WINDOW_S);
    return table(data, thin(data.window(t0, t1), C.MAX_ROWS));
  }
  if (name === 'rerun_vision') {
    // OpenCV can't run inside Forge: answer from the rows the Python pipeline already produced.
    const t0 = pyFloat(keyOf(args, 't_start'));
    let t1 = pyFloat(keyOf(args, 't_end'));
    t1 = Math.min(t1, t0 + C.MAX_RERUN_S);
    const seqs = [...data.frames.entries()].filter(([, f]) => t0 <= f.t && f.t <= t1).map(([s]) => s);
    if (seqs.some((s) => !data.rows.has(s))) return { error: 'rerun_vision is not available for this window here; use get_window' };
    return table(data, seqs.map((s) => data.rows.get(s)));
  }
  if (name === 'look_at_frames') {
    return look(data, client, images, args.seqs || [], String('question' in args ? args.question ?? 'None' : ''));
  }
  return { error: `unknown tool ${name}` };
}

function resolveClaims(claims, data) {
  return claims.map((c) => {
    const r = data.rows.get(Number(c.seq));
    return { ...c, t_s: r.t_s, frame: r.frame, can_row: r.view.can_row ?? null };
  });
}

export function unverified(brief, why, framesChecked = []) {
  return {
    id: brief.id, verdict: 'unverified', type: brief.type, t_start: brief.t_start, t_end: brief.t_end,
    side: brief.side, detail: brief.detail, reason: why, claims: [], frames_checked: framesChecked,
    validation: 'failed', candidate: brief,
  };
}

/**
 * Review one candidate. brief = { id, type, t_start, t_end, side, detail, rule, stats, key_seqs }.
 * tools: which tools the model gets (agent.py: get_window, rerun_vision, emit_event, look_at_frames).
 * onTurn(turn, message) is called after each model reply (progress for the UI).
 */
export async function review(brief, data, client, images, tools, onTurn = null) {
  const S = data.spec;
  const C = S.constants;
  const messages = [
    { role: 'system', content: S.system },
    { role: 'user', content: `Candidate:\n${pyJson(brief)}` },
  ];
  let emits = 0;
  let errors = [];
  const framesChecked = [];
  for (let turn = 1; turn <= C.MAX_TURNS; turn += 1) {
    const body = { model: S.models.super, temperature: 0, max_tokens: 4096, messages, tools: tools.map((t) => S.tools[t]) };
    const msg = (await client.chat(body)).choices[0].message;
    if (onTurn) await onTurn(turn, msg);
    const calls = msg.tool_calls || [];
    messages.push({
      role: 'assistant', content: msg.content || '',
      ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: c.function })) } : {}),
    });
    if (!calls.length) {
      messages.push({ role: 'user', content: 'Finish by calling emit_event.' });
      continue;
    }
    let final = null;
    for (const c of calls) {
      const name = c.function.name;
      let args = null;
      let result;
      try {
        args = JSON.parse(c.function.arguments || '{}');
      } catch (e) {
        result = { error: `arguments are not valid JSON: ${e.message}` };
      }
      if (args !== null && name === 'emit_event') {
        emits += 1;
        const answers = tools.includes('look_at_frames') ? dedupeAnswers(framesChecked) : null;
        errors = validate(args, data, answers);
        result = { ok: !errors.length, errors };
        if (!errors.length) final = args;
      } else if (args !== null && tools.includes(name)) {
        try {
          result = await runTool(name, args, data, client, images);
        } catch (e) {
          if (!(e instanceof PyError)) throw e;
          result = { error: `bad arguments: ${e.message}` };
        }
        if (name === 'look_at_frames' && 'seqs' in result) {
          framesChecked.push({ seqs: result.seqs, question: args.question ?? null, answer: result.answer });
        }
      } else if (args !== null) {
        result = { error: `unknown tool ${name}` };
      }
      messages.push({ role: 'tool', tool_call_id: c.id, content: pyJson(result) });
    }
    if (final) {
      return {
        id: brief.id, verdict: final.verdict, type: final.type, t_start: final.t_start, t_end: final.t_end,
        side: final.side, detail: final.detail, reason: final.reason ?? '', claims: resolveClaims(final.claims, data),
        frames_checked: framesChecked, validation: 'passed', turns: turn, candidate: brief,
      };
    }
    if (emits >= C.MAX_EMITS) break;
  }
  return unverified(brief, `no valid emit_event after ${emits} tries${errors.length ? `: ${pyRepr(errors)}` : ''}`, framesChecked);
}

/** {tuple(seqs): answer}: a later answer for the same frames replaces the earlier one, order kept. */
function dedupeAnswers(framesChecked) {
  const m = new Map();
  for (const f of framesChecked) m.set(JSON.stringify(f.seqs), [f.seqs, f.answer]);
  return [...m.values()];
}
