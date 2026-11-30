// Shared LLM client. Every server module calls the model through here so that
// configuration, retries, model fallback, timeouts and error reporting behave
// the same everywhere.
//
// Reliability ladder for each call:
//   1. Call the primary model (LLM_MODEL).
//   2. On a transient failure (429, 5xx, timeout, network) retry with backoff,
//      honouring the provider's suggested retry delay when it is short.
//   3. If the primary model keeps failing transiently, switch to the fallback
//      model (LLM_FALLBACK_MODEL) and run the same retry loop once more.
//   4. Otherwise throw an LlmError. There is no template fallback: callers
//      surface the error to the user with the step that failed.

const GEMINI_DEFAULT_URL = 'https://generativelanguage.googleapis.com/v1beta';
const GEMINI_DEFAULT_MODEL = 'gemini-2.5-flash';
// A Google-maintained alias, so the fallback does not go stale when pinned
// versions are retired (gemini-2.5-flash-lite already rejects new users).
const GEMINI_DEFAULT_FALLBACK = 'gemini-flash-lite-latest';

const DEFAULT_TIMEOUT_MS = 120000;
const MAX_ATTEMPTS_PER_MODEL = 3;
const MAX_HONOURED_RETRY_DELAY_MS = 30000;
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

export class LlmError extends Error {
  /**
   * @param {string} message      human-readable explanation
   * @param {object} info
   * @param {string} info.code     not_configured | rate_limited | quota_exhausted | provider_error | timeout | network | bad_response | bad_request
   * @param {string} [info.task]   which step was running (e.g. "rank-papers")
   * @param {number} [info.status] HTTP status from the provider, if any
   * @param {boolean} [info.retryable] whether retrying later could succeed
   */
  constructor(message, { code, task = '', status = 0, retryable = false } = {}) {
    super(message);
    this.name = 'LlmError';
    this.code = code;
    this.task = task;
    this.status = status;
    this.retryable = retryable;
  }
}

function log(tag, msg) {
  console.log(`[llm:${tag}] ${msg}`);
}

function clean(value) {
  return String(value || '').trim();
}

export function getLlmConfig() {
  const apiKey = clean(process.env.LLM_API_KEY);
  const rawProvider = clean(process.env.LLM_PROVIDER).toLowerCase();
  const rawUrl = clean(process.env.LLM_API_URL);
  const provider = rawProvider === 'gemini' || rawUrl.toLowerCase().includes('generativelanguage.googleapis.com')
    ? 'gemini'
    : 'openai-compatible';

  const isGemini = provider === 'gemini';
  const url = rawUrl || (isGemini ? GEMINI_DEFAULT_URL : '');
  const model = clean(process.env.LLM_MODEL) || (isGemini ? GEMINI_DEFAULT_MODEL : '');
  const fallbackModel = clean(process.env.LLM_FALLBACK_MODEL) || (isGemini ? GEMINI_DEFAULT_FALLBACK : '');
  const timeoutMs = Number(process.env.LLM_TIMEOUT_MS) > 0 ? Number(process.env.LLM_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;

  const problems = [];
  if (!apiKey) problems.push('LLM_API_KEY is not set');
  if (!url) problems.push('LLM_API_URL is not set (required for openai-compatible providers)');
  if (!model) problems.push('LLM_MODEL is not set (required for openai-compatible providers)');
  if (rawProvider && !['gemini', 'openai-compatible'].includes(rawProvider)) {
    problems.push(`LLM_PROVIDER "${rawProvider}" is not recognised (use "gemini" or "openai-compatible")`);
  }

  const warnings = [];
  if (isGemini && fallbackModel && !/^gemini/i.test(fallbackModel)) {
    warnings.push(`LLM_FALLBACK_MODEL "${fallbackModel}" is not a Gemini model, so the fallback will always fail. Remove it to use the default (${GEMINI_DEFAULT_FALLBACK}).`);
  }

  return {
    provider,
    apiKey,
    url,
    model,
    fallbackModel: fallbackModel && fallbackModel !== model ? fallbackModel : '',
    timeoutMs,
    problems,
    warnings,
    ready: problems.length === 0
  };
}

export function isLlmConfigured() {
  return getLlmConfig().ready;
}

/** Throws a not_configured LlmError if the environment is incomplete. */
export function assertLlmConfigured(task = '') {
  const config = getLlmConfig();
  if (!config.ready) {
    throw new LlmError(`The AI model is not configured: ${config.problems.join('; ')}. Check your .env file.`, {
      code: 'not_configured',
      task
    });
  }
  return config;
}

/**
 * Call the model and return its raw text.
 * @param {object} opts
 * @param {string} opts.task           short label used in logs and errors
 * @param {string} opts.systemPrompt
 * @param {object|string} opts.payload user message (objects are JSON-stringified)
 * @param {number} [opts.temperature]
 * @param {boolean} [opts.json]         ask the provider for a JSON response (default true)
 * @param {boolean} [opts.thinking]     false disables Gemini "thinking" on models that allow it (faster)
 * @param {number} [opts.maxOutputTokens]
 * @param {object} [opts.schema]       JSON schema (OpenAPI subset) the reply must follow. Gemini enforces it
 *                                     during generation, which guarantees parseable JSON.
 */
export async function callLlm({ task, systemPrompt, payload, temperature = 0.2, json = true, thinking = true, maxOutputTokens, schema }) {
  const config = assertLlmConfigured(task);
  const userText = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  const models = orderByHealth([config.model, config.fallbackModel].filter(Boolean), task);

  let lastError;
  for (const [index, model] of models.entries()) {
    if (index > 0) log(task, `${models[index - 1]} failed (${lastError.message}) → switching to ${model}`);
    try {
      const text = await callWithRetries({ config, model, task, systemPrompt, userText, temperature, json, thinking, maxOutputTokens, schema });
      if (modelCooldowns.delete(model)) log(task, `${model} is responding again; cooldown cleared`);
      return text;
    } catch (error) {
      lastError = error;
      // Move down the ladder for failures a different model might avoid. Network
      // drops count: long generations can be cut by proxies, and the fallback
      // model is usually faster.
      const fallbackWorthy = error instanceof LlmError && ['rate_limited', 'quota_exhausted', 'provider_error', 'timeout', 'network'].includes(error.code);
      if (!fallbackWorthy) throw error;
      startCooldown(model, error, task);
    }
  }
  throw lastError;
}

// ─── Circuit breaker ──────────────────────────────────────────────────────────
// When a model is overloaded or out of quota, every following request would
// otherwise waste its retries on it before falling back. Instead, a model that
// fails this way is put on cooldown: later requests go to the other model
// first, and the failed one is only tried as a last resort until the cooldown
// ends. Network drops and timeouts do not trip it: those are usually caused by
// one long request (e.g. a proxy cutting connections at 60s), not the model.

const modelCooldowns = new Map(); // model → { until, reason }

function cooldownMs(code) {
  const base = Number(process.env.LLM_COOLDOWN_MS) >= 0 && process.env.LLM_COOLDOWN_MS !== undefined && process.env.LLM_COOLDOWN_MS !== ''
    ? Number(process.env.LLM_COOLDOWN_MS)
    : 60000;
  // Quota rarely comes back within minutes.
  return code === 'quota_exhausted' ? base * 15 : base;
}

function startCooldown(model, error, task) {
  if (!['provider_error', 'rate_limited', 'quota_exhausted'].includes(error.code)) return;
  const ms = cooldownMs(error.code);
  modelCooldowns.set(model, { until: Date.now() + ms, reason: error.code });
  log(task, `${model} on cooldown for ${Math.round(ms / 1000)}s (${error.code}); later requests will try other models first`);
}

function orderByHealth(models, task) {
  const now = Date.now();
  for (const [model, info] of modelCooldowns) {
    if (info.until <= now) modelCooldowns.delete(model);
  }
  const healthy = models.filter((model) => !modelCooldowns.has(model));
  const cooling = models.filter((model) => modelCooldowns.has(model));
  if (cooling.length && healthy.length) {
    log(task, `skipping ${cooling.join(', ')} (on cooldown) → using ${healthy[0]} first`);
  }
  return [...healthy, ...cooling];
}

/** Current cooldowns, for the health endpoint. */
export function getModelCooldowns() {
  const now = Date.now();
  return [...modelCooldowns.entries()]
    .filter(([, info]) => info.until > now)
    .map(([model, info]) => ({ model, reason: info.reason, secondsLeft: Math.ceil((info.until - now) / 1000) }));
}

/** Clear all cooldowns (used by tests and the simulation control panel). */
export function resetModelCooldowns() {
  modelCooldowns.clear();
}

/**
 * Call the model and parse a JSON object from the reply. If the reply cannot be
 * parsed, the call is repeated once before failing.
 * @param {object} opts  same as callLlm, plus:
 * @param {(text: string) => object|null} [opts.parse]  custom parser; return null on failure
 */
export async function callLlmJson(opts) {
  const parse = opts.parse || parseJsonObject;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const text = await callLlm(opts);
    const parsed = parse(text);
    if (parsed && typeof parsed === 'object') return parsed;
    const raw = clean(text);
    log(opts.task, `could not parse JSON from model reply (attempt ${attempt}/2, ${raw.length} chars). Start: ${raw.slice(0, 200)} … End: ${raw.slice(-200)}`);
  }
  throw new LlmError('The AI model returned a reply that could not be read (invalid JSON) twice in a row.', {
    code: 'bad_response',
    task: opts.task,
    retryable: true
  });
}

async function callWithRetries({ config, model, task, ...rest }) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_MODEL; attempt += 1) {
    const t0 = Date.now();
    log(task, `→ request | provider=${config.provider} | model=${model} | attempt ${attempt}/${MAX_ATTEMPTS_PER_MODEL}`);
    try {
      const text = config.provider === 'gemini'
        ? await requestGemini({ config, model, task, ...rest })
        : await requestOpenAiCompatible({ config, model, task, ...rest });
      log(task, `← response | model=${model} | ${Date.now() - t0}ms | ${text.length} chars`);
      return text;
    } catch (error) {
      lastError = error;
      const elapsed = Date.now() - t0;
      log(task, `✗ ${error.code || 'error'} after ${elapsed}ms: ${error.message}`);
      if (!(error instanceof LlmError) || !error.retryable || attempt === MAX_ATTEMPTS_PER_MODEL) throw error;
      // A request cut after a long wait (e.g. a proxy closing idle connections at
      // 60s) or a timeout would most likely be cut again: skip to the next model.
      if (error.code === 'timeout' || (error.code === 'network' && elapsed >= longDropMs())) {
        log(task, `long request was cut after ${Math.round(elapsed / 1000)}s; not retrying ${model}`);
        throw error;
      }
      const delay = error.retryAfterMs ?? backoffDelay(attempt);
      if (delay > MAX_HONOURED_RETRY_DELAY_MS) throw error; // long waits: move to fallback model instead
      log(task, `retrying in ${Math.round(delay / 1000)}s`);
      await sleep(delay * retryScale());
    }
  }
  throw lastError;
}

// A network failure after this long is treated as a cut long request, not a blip.
function longDropMs() {
  const value = Number(process.env.LLM_LONG_DROP_MS);
  return Number.isFinite(value) && value > 0 ? value : 45000;
}

// Tests set LLM_RETRY_SCALE=0 so retries happen instantly.
function retryScale() {
  const scale = Number(process.env.LLM_RETRY_SCALE);
  return Number.isFinite(scale) && scale >= 0 ? scale : 1;
}

function backoffDelay(attempt) {
  // 2s, 5s (+ jitter)
  const base = attempt === 1 ? 2000 : 5000;
  return base + Math.floor(Math.random() * 1000);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// In simulation mode (npm run dev:sim) the fake AI server needs to know which
// step a request belongs to. Never sent to real providers.
function simHeaders(task, headers) {
  return process.env.SIM_MODE === '1' ? { ...headers, 'X-Sim-Task': task } : headers;
}

async function fetchWithTimeout(url, init, { timeoutMs, task }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new LlmError(`The AI model did not respond within ${Math.round(timeoutMs / 1000)}s.`, { code: 'timeout', task, retryable: true });
    }
    const cause = error?.cause?.code || error?.cause?.message || '';
    throw new LlmError(`Could not reach the AI provider: ${error?.message || error}${cause ? ` (${cause})` : ''}`, { code: 'network', task, retryable: true });
  } finally {
    clearTimeout(timer);
  }
}

async function readJsonBody(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return { rawText: text };
  }
}

function providerError({ status, message, task, retryAfterMs }) {
  const quotaExhausted = status === 429 && /per day|daily|quota exceeded for metric.*per_day|billing|insufficient|credits/i.test(message);
  let code = 'provider_error';
  if (status === 429) code = quotaExhausted ? 'quota_exhausted' : 'rate_limited';
  else if (status === 400 || status === 401 || status === 403 || status === 404) code = 'bad_request';

  const error = new LlmError(message, {
    code,
    task,
    status,
    retryable: RETRYABLE_STATUS.has(status) && !quotaExhausted
  });
  if (retryAfterMs != null) error.retryAfterMs = retryAfterMs;
  return error;
}

function geminiRetryAfterMs(data, message) {
  const retryInfo = (data?.error?.details || []).find((detail) => String(detail?.['@type'] || '').includes('RetryInfo'));
  const fromDetails = clean(retryInfo?.retryDelay).match(/^([\d.]+)s$/);
  if (fromDetails) return Math.ceil(parseFloat(fromDetails[1]) * 1000) + 500;
  const fromMessage = clean(message).match(/retry in ([\d.]+)s/i);
  if (fromMessage) return Math.ceil(parseFloat(fromMessage[1]) * 1000) + 500;
  return null;
}

async function requestGemini({ config, model, task, systemPrompt, userText, temperature, json, thinking, maxOutputTokens, schema }) {
  const endpoint = `${config.url.replace(/\/$/, '')}/models/${encodeURIComponent(model)}:generateContent`;
  const generationConfig = { temperature };
  if (json) generationConfig.responseMimeType = 'application/json';
  if (json && schema) generationConfig.responseSchema = schema;
  if (maxOutputTokens) generationConfig.maxOutputTokens = maxOutputTokens;
  // Gemini 2.5 Flash models accept thinkingBudget 0 (thinking off). Other
  // generations configure thinking differently, so leave them on defaults.
  if (thinking === false && /^gemini-2\.5-flash/i.test(model)) generationConfig.thinkingConfig = { thinkingBudget: 0 };

  const response = await fetchWithTimeout(endpoint, {
    method: 'POST',
    headers: simHeaders(task, { 'Content-Type': 'application/json', 'x-goog-api-key': config.apiKey }),
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userText }] }],
      generationConfig
    })
  }, { timeoutMs: config.timeoutMs, task });

  const data = await readJsonBody(response);
  if (!response.ok) {
    const message = data?.error?.message || `Gemini returned HTTP ${response.status}`;
    throw providerError({ status: response.status, message, task, retryAfterMs: geminiRetryAfterMs(data, message) });
  }

  const candidate = data?.candidates?.[0];
  const text = (candidate?.content?.parts || []).map((part) => part.text).filter(Boolean).join('\n');
  if (!text) {
    const reason = candidate?.finishReason || data?.promptFeedback?.blockReason || 'no text returned';
    throw new LlmError(`Gemini returned an empty reply (${reason}).`, { code: 'bad_response', task, retryable: reason !== 'SAFETY' });
  }
  if (candidate?.finishReason === 'MAX_TOKENS') {
    log(task, 'warning: reply was cut off at the output token limit');
  }
  return text;
}

async function requestOpenAiCompatible({ config, model, task, systemPrompt, userText, temperature, json, maxOutputTokens }) {
  const body = {
    model,
    temperature,
    max_tokens: maxOutputTokens || 8192,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userText }
    ]
  };
  if (json) body.response_format = { type: 'json_object' };

  const response = await fetchWithTimeout(config.url, {
    method: 'POST',
    headers: simHeaders(task, { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` }),
    body: JSON.stringify(body)
  }, { timeoutMs: config.timeoutMs, task });

  const data = await readJsonBody(response);
  if (!response.ok) {
    const message = data?.error?.message || `Provider returned HTTP ${response.status}`;
    const retryAfter = Number(response.headers.get('retry-after'));
    throw providerError({ status: response.status, message, task, retryAfterMs: retryAfter > 0 ? retryAfter * 1000 : null });
  }

  const text = typeof data?.choices?.[0]?.message?.content === 'string' ? data.choices[0].message.content : '';
  if (!text) {
    throw new LlmError('The AI provider returned an empty reply.', { code: 'bad_response', task, retryable: true });
  }
  return text;
}

// ─── JSON parsing ─────────────────────────────────────────────────────────────

/** Escape raw newlines/tabs and stray backslashes that models leave inside JSON strings. */
export function repairJsonString(str) {
  let result = '';
  let inString = false;
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (!inString) {
      result += ch;
      if (ch === '"') inString = true;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      const next = str[i + 1];
      if (next === undefined) { result += '\\\\'; i += 1; }
      else if ('"\\/bfnrtu'.includes(next)) { result += ch + next; i += 2; }
      else { result += `\\\\${next}`; i += 2; }
      continue;
    }
    if (ch === '"') { inString = false; result += ch; i += 1; continue; }
    if (ch === '\n') { result += '\\n'; i += 1; continue; }
    if (ch === '\r') { result += '\\r'; i += 1; continue; }
    if (ch === '\t') { result += '\\t'; i += 1; continue; }
    result += ch;
    i += 1;
  }
  return result;
}

/** Best-effort extraction of a JSON object from model text. Returns null on failure. */
export function parseJsonObject(content) {
  const text = clean(content);
  if (!text) return null;

  const attempts = [];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) attempts.push(fenced[1]);
  attempts.push(text);
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start !== -1 && end > start) attempts.push(text.slice(start, end + 1));

  for (const candidate of attempts) {
    for (const source of [candidate, repairJsonString(candidate)]) {
      try {
        const parsed = JSON.parse(source);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch { /* try next */ }
    }
  }
  return null;
}

// ─── HTTP error mapping ───────────────────────────────────────────────────────

const USER_MESSAGES = {
  not_configured: 'The AI model is not configured on the server.',
  rate_limited: 'The AI provider is rate-limiting requests right now.',
  quota_exhausted: 'The AI provider quota is used up for now.',
  provider_error: 'The AI provider had a server error.',
  timeout: 'The AI model took too long to respond.',
  network: 'The server could not reach the AI provider.',
  bad_response: 'The AI model returned a reply that could not be used.',
  bad_request: 'The AI provider rejected the request.'
};

/**
 * Convert any thrown error into { status, body } for an Express response, so
 * the frontend always gets: { error, step, code, detail, retryable }.
 */
export function toHttpError(error, step) {
  if (error instanceof LlmError) {
    const status = error.code === 'not_configured' ? 503
      : error.code === 'rate_limited' || error.code === 'quota_exhausted' ? 429
        : error.code === 'timeout' ? 504
          : 502;
    return {
      status,
      body: {
        error: `${step} failed: ${USER_MESSAGES[error.code] || 'AI request failed.'}`,
        step,
        code: error.code,
        detail: error.message,
        retryable: error.retryable || error.code === 'rate_limited'
      }
    };
  }
  return {
    status: 500,
    body: {
      error: `${step} failed.`,
      step,
      code: 'internal',
      detail: error instanceof Error ? error.message : String(error),
      retryable: false
    }
  };
}
