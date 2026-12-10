// Member B — the Gemini call (plain fetch, no SDK). Key from LLM_API_KEY (or GEMINI_API_KEY).
// Free-tier keys allow only a few requests per minute PER MODEL, so calls rotate over several models,
// and a model that answers 429/503 is skipped until Google says it can be retried.
export const log = (...args: unknown[]) => console.error(new Date().toISOString(), ...args);

/** Best first. Override with LLM_MODELS="a,b,c". All accept thinkingLevel "minimal". */
export const MODELS: string[] = (process.env.LLM_MODELS ||
  'gemini-3.5-flash,gemini-3-flash-preview,gemini-3.5-flash-lite,gemini-flash-lite-latest,gemini-3.1-flash-lite')
  .split(',').map((s) => s.trim()).filter(Boolean);

export const apiKey = (): string | undefined => process.env.LLM_API_KEY || process.env.GEMINI_API_KEY;

const coolUntil = new Map<string, number>();
export const isCooling = (model: string): boolean => (coolUntil.get(model) ?? 0) > Date.now();
/** Models not currently rate-limited, best first (all of them if every model is cooling). */
export function availableModels(): string[] {
  const free = MODELS.filter((m) => !isCooling(m));
  return free.length ? free : [...MODELS];
}

export class LlmError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

/** One generateContent call. Returns the text, or throws LlmError (HTTP error, timeout, empty answer). */
export async function callGemini(model: string, system: string, user: string, timeoutMs: number): Promise<string> {
  const key = apiKey();
  if (!key) throw new LlmError('LLM_API_KEY is not set');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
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
      if (res.status === 429) {
        const secs = Number(/retry in ([\d.]+)s/i.exec(msg)?.[1] ?? 30);
        coolUntil.set(model, Date.now() + Math.min(secs, 120) * 1000);
      } else if (res.status === 503 || res.status >= 500) {
        coolUntil.set(model, Date.now() + 10_000);
      }
      throw new LlmError(`Gemini ${model} HTTP ${res.status}: ${msg.split('\n')[0]}`.slice(0, 200), res.status);
    }
    const text: string = (body?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p?.text ?? '').join('');
    if (!text.trim()) throw new LlmError(`Gemini ${model}: empty answer`);
    return text;
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw new LlmError(`Gemini ${model}: timeout after ${timeoutMs} ms`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
