// LLM calls (plain fetch, no SDK): Gemini, then OpenAI-compatible providers (Groq, OpenRouter).
// Keys: LLM_API_KEYS="k1,k2,k3" (tried in order), else LLM_API_KEY / GEMINI_API_KEY.
// Free-tier keys allow only a few requests per minute per (model, key), so calls rotate over every
// (model, key) pair: best model first, and on each model every key in turn. A pair that answers 429/503
// cools down until Google says it can retry; a key that is rejected (401/403) is set aside for 10 minutes.
export const log = (...args: unknown[]) => console.error(new Date().toISOString(), ...args);

/** Best first. Override with LLM_MODELS="a,b,c". All accept thinkingLevel "minimal". */
export const MODELS: string[] = (process.env.LLM_MODELS ||
  'gemini-3.5-flash,gemini-3-flash-preview,gemini-3.5-flash-lite,gemini-flash-lite-latest,gemini-3.1-flash-lite')
  .split(',').map((s) => s.trim()).filter(Boolean);

const split = (s: string | undefined) => (s ?? '').split(',').map((k) => k.trim()).filter(Boolean);
/** All configured keys, in priority order, without duplicates. Read at call time (env may load late). */
export function apiKeys(): string[] {
  return [...new Set([...split(process.env.LLM_API_KEYS), ...split(process.env.LLM_API_KEY), ...split(process.env.GEMINI_API_KEY)])];
}
export const apiKey = (): string | undefined => apiKeys()[0];

export interface Target {
  provider: 'gemini' | 'openai';   // 'openai' = any OpenAI-compatible chat/completions API (Groq, OpenRouter)
  name: string;                    // short provider name for logs
  base?: string;                   // API base URL (openai providers)
  model: string;
  key: string;
  keyNo: number;                   // 1-based index in its provider's key list (logs + cooldowns)
}

/** OpenAI-compatible providers, tried after the best Gemini model. Keys from env; absent key = provider skipped. */
const OPENAI_PROVIDERS = [
  { name: 'groq', base: 'https://api.groq.com/openai/v1', env: 'GROQ_API_KEY',
    models: (process.env.GROQ_MODELS || 'openai/gpt-oss-120b,qwen/qwen3.8-27b').split(','), late: false },
  { name: 'openrouter', base: 'https://openrouter.ai/api/v1', env: 'OPENROUTER_API_KEY',
    models: (process.env.OPENROUTER_MODELS || 'google/gemma-4-31b-it:free,google/gemma-4-26b-a4b-it:free').split(','), late: true },
];

const pairCool = new Map<string, number>();   // `${name}|${model}|${keyNo}` → until (ms)
const keyCool = new Map<string, number>();    // `${name}|${keyNo}` → until (ms), for rejected keys
const pairId = (t: Target) => `${t.name}|${t.model}|${t.keyNo}`;
const keyId = (t: Target) => `${t.name}|${t.keyNo}`;
const cooling = (t: Target) =>
  (pairCool.get(pairId(t)) ?? 0) > Date.now() || (keyCool.get(keyId(t)) ?? 0) > Date.now();
function coolDown(t: Target, status: number, msg: string, retryAfter?: string | null): void {
  if (status === 429) {
    const secs = Number(/retry in ([\d.]+)s/i.exec(msg)?.[1] ?? retryAfter ?? 30) || 30;
    pairCool.set(pairId(t), Date.now() + Math.min(secs, 120) * 1000);
  } else if (status === 401 || status === 403 || (status === 400 && /api key/i.test(msg))) {
    keyCool.set(keyId(t), Date.now() + 10 * 60_000);
  } else if (status >= 500) {
    pairCool.set(pairId(t), Date.now() + 10_000);
  }
}

/** Every (model, key) pair not currently cooling, best first. If all are cooling, all of them. */
export function targets(): Target[] {
  const keys = apiKeys();
  const gem = (models: string[]): Target[] =>
    models.flatMap((model) => keys.map((key, i): Target => ({ provider: 'gemini', name: 'gemini', model, key, keyNo: i + 1 })));
  const oai = (late: boolean): Target[] => OPENAI_PROVIDERS.filter((p) => p.late === late).flatMap((p) => {
    const pk = split(process.env[p.env]);
    return p.models.map((m) => m.trim()).filter(Boolean)
      .flatMap((model) => pk.map((key, i): Target => ({ provider: 'openai', name: p.name, base: p.base, model, key, keyNo: i + 1 })));
  });
  const all: Target[] = [...gem(MODELS.slice(0, 1)), ...oai(false), ...gem(MODELS.slice(1)), ...oai(true)];
  const free = all.filter((t) => !cooling(t));
  return free.length ? free : all;
}

export class LlmError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

/** One call to whichever provider the target names. Returns the text, or throws LlmError. */
export function callLLM(t: Target, system: string, user: string, timeoutMs: number): Promise<string> {
  return t.provider === 'gemini' ? callGemini(t, system, user, timeoutMs) : callOpenAI(t, system, user, timeoutMs);
}

async function callOpenAI(t: Target, system: string, user: string, timeoutMs: number): Promise<string> {
  const who = `${t.name} ${t.model} key#${t.keyNo}`;
  try {
    const res = await fetch(`${t.base}/chat/completions`, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${t.key}` },
      body: JSON.stringify({
        model: t.model,
        temperature: 0,
        max_tokens: 1500,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        ...(t.name === 'groq' ? { response_format: { type: 'json_object' } } : {}),
        ...(t.model.includes('gpt-oss') ? { reasoning_effort: 'low' } : {}),
      }),
    });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg: string = body?.error?.message ?? JSON.stringify(body?.error ?? '');
      coolDown(t, res.status, msg, res.headers.get('retry-after'));
      throw new LlmError(`${who} HTTP ${res.status}: ${msg.split('\n')[0]}`.slice(0, 160), res.status);
    }
    const text: string = body?.choices?.[0]?.message?.content ?? '';
    if (!text.trim()) throw new LlmError(`${who}: empty answer`);
    return text;
  } catch (e) {
    const n = (e as Error).name;
    if (n === 'TimeoutError' || n === 'AbortError') throw new LlmError(`${who}: timeout after ${timeoutMs} ms`);
    throw e;
  }
}

/** One Gemini generateContent call. */
async function callGemini(t: Target, system: string, user: string, timeoutMs: number): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const who = `Gemini ${t.model} key#${t.keyNo}`;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${t.model}:generateContent`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': t.key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
          thinkingConfig: { thinkingLevel: 'minimal' },
        },
      }),
    });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg: string = body?.error?.message ?? '';
      coolDown(t, res.status, msg);
      throw new LlmError(`${who} HTTP ${res.status}: ${msg.split('\n')[0]}`.slice(0, 160), res.status);
    }
    const text: string = (body?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p?.text ?? '').join('');
    if (!text.trim()) throw new LlmError(`${who}: empty answer`);
    return text;
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw new LlmError(`${who}: timeout after ${timeoutMs} ms`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
