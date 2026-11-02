// Nemotron on Nebius Token Factory, called from Forge through egress.
// The key comes from the encrypted Forge variable NEBIUS_API_KEY and is never logged or returned.
// Spend cap: at most DAILY_CALL_CAP calls per installation per UTC day, counted in Forge KVS.
import { fetch } from '@forge/api';
import { kvs } from '@forge/kvs';

const BASE_URL = 'https://api.tokenfactory.nebius.com/v1';
export const VL_MODEL = 'nvidia/Nemotron-3.5-Super-VL';
export const SUPER_MODEL = 'nvidia/nemotron-3-super-120b-a12b';
const DAILY_CALL_CAP = 50;
const TIMEOUT_MS = 20000; // resolvers have 25 s in total

// Same prompt as the evaluated Nebius agent (agent.py VL_PROMPT), so answers are comparable.
const VL_PROMPT =
  'Dashcam frames from a car driving in the US (camera behind the windshield, the car\'s hood at the ' +
  'bottom). Answer briefly and factually; say so if you can\'t tell. Answer for each frame separately, ' +
  'one line per frame starting with its label, e.g. "Frame 2720: ...".\n\nQuestion: ';

/** Reserve one call against today's cap. Throws when the cap is reached. */
async function reserveCall() {
  const key = `nemotron-calls:${new Date().toISOString().slice(0, 10)}`;
  const used = (await kvs.get(key)) || 0;
  if (used >= DAILY_CALL_CAP) {
    throw new Error(`Daily Nemotron cap reached (${DAILY_CALL_CAP} calls). Try again tomorrow.`);
  }
  await kvs.set(key, used + 1);
  return used + 1;
}

/** Calls used today against the cap, and the cap. */
export async function callsToday() {
  const used = (await kvs.get(`nemotron-calls:${new Date().toISOString().slice(0, 10)}`)) || 0;
  return { used, cap: DAILY_CALL_CAP, left: Math.max(0, DAILY_CALL_CAP - used) };
}

/**
 * POST one chat completion and return Token Factory's full JSON (choices[0].message with content and
 * tool_calls, usage). Counts against the daily cap. Retries 429/5xx twice. timeoutMs: per attempt
 * (resolvers have 25 s in total; the review job runs in an async event with 900 s).
 */
export async function chatCompletion(body, timeoutMs = TIMEOUT_MS) {
  const apiKey = process.env.NEBIUS_API_KEY;
  if (!apiKey) throw new Error('NEBIUS_API_KEY is not set for this environment (forge variables).');
  await reserveCall();
  for (let attempt = 0; ; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (res.ok) return await res.json();
      if (![429, 500, 502, 503, 504].includes(res.status) || attempt >= 2) throw new Error(`Token Factory returned HTTP ${res.status}`);
    } finally {
      clearTimeout(timer);
    }
    await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
  }
}

/** One chat completion as { content, usage, model }. */
async function chat(body) {
  const json = await chatCompletion(body);
  return {
    content: (json.choices?.[0]?.message?.content || '').trim(),
    usage: json.usage,
    model: json.model || body.model,
  };
}

/**
 * Ask the VL model a yes/no style question about frames.
 * frames: [{ seq, t_s, data_uri }] (data URIs from the evidence pack).
 */
export async function askFrames(frames, question) {
  const content = [{ type: 'text', text: VL_PROMPT + question }];
  for (const f of frames) {
    content.push({ type: 'text', text: `Frame ${f.seq} (t = ${f.t_s.toFixed(2)} s):` });
    content.push({ type: 'image_url', image_url: { url: f.data_uri } });
  }
  return chat({
    model: VL_MODEL,
    temperature: 0,
    max_tokens: 400,
    messages: [{ role: 'user', content }],
    // Without this, the VL model spends its whole token budget reasoning (see CONTEXT.md, section 5).
    chat_template_kwargs: { enable_thinking: false },
  });
}
