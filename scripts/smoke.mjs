// Live smoke test: checks that your real .env works, using as few tokens as
// possible. Sends one tiny request to each AI model (replies capped at ~30
// tokens) and one 1-result search to each literature source (free).
//
//   npm run smoke
//
// For full behaviour testing without spending tokens, use `npm test`.

import 'dotenv/config';
import { callLlmJson, getLlmConfig } from '../server/llm.js';

const TINY_SCHEMA = { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] };
const results = [];

function record(name, ok, detail, ms) {
  results.push({ name, ok, detail, ms });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(28)} ${ms != null ? `${String(ms).padStart(5)}ms  ` : ''}${detail}`);
}

async function timed(fn) {
  const t0 = Date.now();
  const value = await fn();
  return { value, ms: Date.now() - t0 };
}

async function checkModel(label, model) {
  // Call this model only: disable the fallback so a failure is visible.
  const saved = { model: process.env.LLM_MODEL, fallback: process.env.LLM_FALLBACK_MODEL };
  process.env.LLM_MODEL = model;
  process.env.LLM_FALLBACK_MODEL = model;
  try {
    const { value, ms } = await timed(() => callLlmJson({
      task: `smoke:${label}`,
      systemPrompt: 'Reply with {"ok": true}.',
      payload: 'ping',
      schema: TINY_SCHEMA,
      thinking: false,
      maxOutputTokens: 30,
      temperature: 0
    }));
    record(`${label} model (${model})`, value.ok === true, 'replied', ms);
  } catch (error) {
    record(`${label} model (${model})`, false, `${error.code || 'error'}: ${error.message.slice(0, 160)}`);
  } finally {
    process.env.LLM_MODEL = saved.model ?? '';
    process.env.LLM_FALLBACK_MODEL = saved.fallback ?? '';
  }
}

async function checkSemanticScholar() {
  const headers = { Accept: 'application/json' };
  const key = String(process.env.SEMANTIC_SCHOLAR_API_KEY || '').trim();
  if (key) headers['x-api-key'] = key;
  const note = key ? 'with API key' : 'no API key (shared rate limit)';
  try {
    // Retry 429s with backoff, like the app does, so one stray 429 is not a failure.
    const t0 = Date.now();
    let response;
    let retries = 0;
    for (; retries <= 3; retries += 1) {
      if (retries) await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** (retries - 1)));
      response = await fetch('https://api.semanticscholar.org/graph/v1/paper/search?query=music+emotion+recognition&limit=1&fields=title', { headers, signal: AbortSignal.timeout(15000) });
      if (response.status !== 429) break;
    }
    const ms = Date.now() - t0;
    const retryNote = retries ? `, after ${retries} rate-limit retr${retries === 1 ? 'y' : 'ies'}` : '';
    if (response.ok) record('Semantic Scholar', true, `${note}${retryNote}`, ms);
    else if (response.status === 403 && key) record('Semantic Scholar', false, 'API key was rejected (HTTP 403). Check SEMANTIC_SCHOLAR_API_KEY in .env.', ms);
    else record('Semantic Scholar', false, `HTTP ${response.status}, ${note}${response.status === 429 ? '. Still rate-limited after retries; try again in a minute.' : ''}`, ms);
  } catch (error) {
    record('Semantic Scholar', false, error.message);
  }
}

async function checkArxiv() {
  try {
    const { value: response, ms } = await timed(() => fetch('https://export.arxiv.org/api/query?search_query=all:emotion&max_results=1', { signal: AbortSignal.timeout(20000) }));
    const text = await response.text();
    record('arXiv', response.ok && text.includes('<entry>'), response.ok ? '1 result' : `HTTP ${response.status}`, ms);
  } catch (error) {
    record('arXiv', false, error.message);
  }
}

const config = getLlmConfig();
console.log(`Provider: ${config.provider} | model: ${config.model || '(none)'} | fallback: ${config.fallbackModel || '(none)'}\n`);
config.warnings.forEach((warning) => console.log(`WARN  ${warning}`));

if (!config.ready) {
  record('AI configuration', false, config.problems.join('; '));
} else {
  record('AI configuration', true, 'all required settings present');
  await checkModel('main', config.model);
  if (config.fallbackModel) await checkModel('fallback', config.fallbackModel);
}
await checkSemanticScholar();
await checkArxiv();

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed.`);
process.exit(failed ? 1 : 0);
