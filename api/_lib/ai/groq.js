// Groq chat completions over plain fetch (OpenAI-compatible API), JSON mode, model fallback.
const ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';
// The admin-chosen model goes first. Each model has its own per-minute limit, so a busy one can fall back.
const FALLBACK_MODELS = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];

const configured = () => Boolean(process.env.GROQ_API_KEY && process.env.GROQ_API_KEY.trim());

function parseJson(text) {
  const s = String(text || '');
  const json = s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1);
  return JSON.parse(json);
}

async function call(model, system, user, { maxTokens, timeoutMs, deadline, effort }) {
  const body = {
    model,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    temperature: 0.6,
    max_completion_tokens: maxTokens,
    response_format: { type: 'json_object' },
  };
  if (model.startsWith('openai/gpt-oss')) Object.assign(body, { reasoning_effort: effort, include_reasoning: false });
  else if (model.startsWith('qwen/')) body.reasoning_format = 'hidden';
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY.trim()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(1000, Math.min(timeoutMs, deadline - Date.now() - 2000))),
    });
    if (res.status === 429 && attempt < 4) {
      const wait = Number(res.headers.get('retry-after')) + 1;
      // Waiting for the chosen model beats falling back to a weaker one, if there is still time to write
      if (wait > 0 && Date.now() + wait * 1000 + 20000 < deadline) { await new Promise((r) => setTimeout(r, wait * 1000)); continue; }
    }
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      // JSON mode sometimes rejects a long article; the same request without it works, and parseJson checks the reply
      if (body.response_format && detail.includes('json_validate_failed')) { delete body.response_format; continue; }
      console.error(`Groq ${model} returned ${res.status}: ${detail}`);
      throw new Error(res.status === 429 ? 'the AI service allows only a few articles a minute. Wait a minute, then try again.' : `the AI service answered ${res.status}.`);
    }
    const data = await res.json();
    return data.choices?.[0]?.message?.content || '';
  }
}

/**
 * Ask for a JSON object. Tries the preferred model, then the fallbacks; a reply that is
 * not valid JSON (or fails `accept`) counts as a failure and moves to the next model.
 */
async function askJson({ model, system, user, maxTokens = 4000, timeoutMs = 28000, accept = () => true, deadline = Date.now() + 120000, effort = 'low' }) {
  if (!configured()) throw new Error('AI writer not configured: add GROQ_API_KEY.');
  const models = [...new Set([model, ...FALLBACK_MODELS].filter(Boolean))];
  let firstError;
  for (const m of models) {
    const left = deadline - Date.now();
    if (left < 8000) break;
    try {
      const raw = parseJson(await call(m, system, user, { maxTokens, timeoutMs, deadline, effort }));
      if (accept(raw)) return { raw, model: m };
      firstError ||= new Error('the reply was incomplete.');
    } catch (err) {
      firstError ||= err;
    }
  }
  throw new Error(`The AI could not finish: ${firstError ? firstError.message : 'it ran out of time.'}`);
}

module.exports = { askJson, configured, parseJson, FALLBACK_MODELS };
