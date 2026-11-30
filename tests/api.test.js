// End-to-end tests of the HTTP API using the real Express app and the fake
// Gemini / Semantic Scholar / arXiv services. No network, no tokens.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { atomFeed, startFakeServices, useFakeEnv } from '../sim/fakeServices.js';

let fake;
let api;
let server;
let clearLiteratureCache;

before(async () => {
  fake = await startFakeServices();
  useFakeEnv(fake);
  const { app } = await import('../server/index.js');
  ({ clearLiteratureCache } = await import('../server/literatureRetriever.js'));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  api = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await fake.close();
});

beforeEach(async () => {
  fake.reset();
  useFakeEnv(fake);
  clearLiteratureCache();
  (await import('../server/llm.js')).resetModelCooldowns();
});

async function post(path, body) {
  const response = await fetch(api + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

const START_REPLY = {
  project: { title: 'Cross-cultural music emotion recognition' },
  fieldSuggestions: [{ field: 'problem', label: 'Problem', value: 'Models trained on Western pop generalize poorly.', confidence: 'High', reason: 'Stated in idea.' }],
  decisions: [{ id: 'd1', title: 'Scope', field: 'method', question: 'Which scope?', options: [{ label: 'Narrow', value: 'Two cultures.', rationale: 'Feasible.' }] }],
  questions: [],
  updates: ['Structured the idea.']
};

describe('health', () => {
  test('reports a configured model', async () => {
    const health = await (await fetch(`${api}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.model, 'gemini-2.5-flash');
  });

  test('flags a non-Gemini fallback model', async () => {
    useFakeEnv(fake, { LLM_FALLBACK_MODEL: 'meta-llama/llama-3.1-8b-instruct:free' });
    const health = await (await fetch(`${api}/health`)).json();
    assert.match(health.warnings.join(' '), /not a Gemini model/);
  });
});

describe('Extract step (/api/agent/start)', () => {
  test('returns the model suggestions only (no template content mixed in)', async () => {
    fake.gemini = () => ({ json: START_REPLY });
    const { status, body } = await post('/agent/start', { topic: 'music emotion recognition' });
    assert.equal(status, 200);
    assert.equal(body.fieldSuggestions.length, 1);
    assert.equal(body.decisions.length, 1);
    assert.equal(body.mode, undefined);
  });

  test('fails loudly with the step name when the model is down', async () => {
    fake.gemini = () => ({ status: 503, message: 'overloaded' });
    const { status, body } = await post('/agent/start', { topic: 'music emotion recognition' });
    assert.equal(status, 502);
    assert.equal(body.step, 'Extract');
    assert.equal(body.code, 'provider_error');
    assert.equal(body.retryable, true);
  });

  test('an empty model reply is an error, not an empty success', async () => {
    fake.gemini = () => ({ json: { project: {}, fieldSuggestions: [], decisions: [] } });
    const { status, body } = await post('/agent/start', { topic: 'x' });
    assert.equal(status, 502);
    assert.equal(body.code, 'bad_response');
  });

  test('rejects a missing topic with 400', async () => {
    const { status } = await post('/agent/start', {});
    assert.equal(status, 400);
  });
});

describe('Literature search (/api/literature)', () => {
  const s2Paper = { paperId: 's2-1', title: 'Music Emotion Recognition: A Survey', abstract: 'Survey abstract.', year: 2020, citationCount: 300, authors: [{ name: 'Y. Kim' }] };

  test('merges the same paper from both sources and ranks with the model', async () => {
    fake.s2 = () => ({ json: { data: [s2Paper] } });
    fake.arxiv = () => ({ xml: atomFeed([{ id: 'http://arxiv.org/abs/1', title: 'Music Emotion Recognition: A Survey' }, { id: 'http://arxiv.org/abs/2', title: 'Another Paper' }]) });
    fake.gemini = (call) => {
      const { papers } = JSON.parse(call.userText);
      return { json: { ranked: papers.map((p, i) => ({ paperKey: p.paperKey, relevanceScore: 90 - i, summary: 's', whyRelevant: 'w' })) } };
    };
    const { status, body } = await post('/literature', { topic: 'music emotion recognition', queryCount: 1 });
    assert.equal(status, 200);
    assert.equal(body.papers.length, 2, 'duplicate across S2 and arXiv should collapse');
    assert.equal(body.ranking.ok, true);
    assert.deepEqual(body.warnings, []);
  });

  test('reports Semantic Scholar rate limiting instead of hiding it', async () => {
    fake.s2 = () => ({ status: 429, json: {} });
    fake.arxiv = () => ({ xml: atomFeed([{ id: 'http://arxiv.org/abs/2', title: 'Another Paper' }]) });
    fake.gemini = () => ({ json: { ranked: [] } });
    const { body } = await post('/literature', { topic: 'music emotion recognition', queryCount: 1 });
    assert.equal(body.sourceStatus.semanticScholar.ok, false);
    assert.match(body.warnings.join(' '), /Semantic Scholar: rate-limited/);
    assert.equal(fake.callsTo('s2').length, 4, 'one request plus three backoff retries');
  });

  test('sends the Semantic Scholar key when one is configured', async () => {
    useFakeEnv(fake, { SEMANTIC_SCHOLAR_API_KEY: 'k-123' });
    fake.s2 = () => ({ json: { data: [s2Paper] } });
    fake.gemini = () => ({ json: { ranked: [] } });
    await post('/literature', { topic: 'key header check', queryCount: 1 });
    assert.equal(fake.callsTo('s2')[0].headers['x-api-key'], 'k-123');
  });

  test('a rejected Semantic Scholar key says to check .env (and is not retried)', async () => {
    useFakeEnv(fake, { SEMANTIC_SCHOLAR_API_KEY: 'bad-key' });
    fake.s2 = () => ({ status: 403, json: { message: 'Forbidden' } });
    fake.arxiv = () => ({ xml: atomFeed([{ id: 'http://arxiv.org/abs/2', title: 'Another Paper' }]) });
    fake.gemini = () => ({ json: { ranked: [] } });
    const { body } = await post('/literature', { topic: 'bad key check', queryCount: 1 });
    assert.match(body.warnings.join(' '), /API key was rejected .*SEMANTIC_SCHOLAR_API_KEY/);
    assert.equal(fake.callsTo('s2').length, 1);
  });

  test('a 429 with a key does not suggest adding a key', async () => {
    useFakeEnv(fake, { SEMANTIC_SCHOLAR_API_KEY: 'k-123' });
    fake.s2 = () => ({ status: 429, json: {} });
    fake.arxiv = () => ({ xml: atomFeed([{ id: 'http://arxiv.org/abs/2', title: 'Another Paper' }]) });
    fake.gemini = () => ({ json: { ranked: [] } });
    const { body } = await post('/literature', { topic: 'keyed 429 check', queryCount: 1 });
    assert.match(body.warnings.join(' '), /rate-limited/);
    assert.doesNotMatch(body.warnings.join(' '), /Add SEMANTIC_SCHOLAR_API_KEY/);
  });

  test('if ranking fails, real papers are returned unranked with a warning', async () => {
    fake.arxiv = () => ({ xml: atomFeed([{ id: 'http://arxiv.org/abs/2', title: 'Another Paper' }]) });
    fake.gemini = () => ({ status: 400, message: 'bad request' });
    const { body } = await post('/literature', { topic: 'x', queryCount: 1 });
    assert.equal(body.papers.length, 1);
    assert.equal(body.papers[0].relevanceScore, null);
    assert.equal(body.ranking.ok, false);
  });

  test('repeating the same search uses the cache (no new source requests)', async () => {
    fake.s2 = () => ({ json: { data: [s2Paper] } });
    fake.gemini = () => ({ json: { ranked: [] } });
    await post('/literature', { topic: 'music emotion recognition', queryCount: 1 });
    const before = fake.callsTo('s2').length;
    await post('/literature', { topic: 'music emotion recognition', queryCount: 1 });
    assert.equal(fake.callsTo('s2').length, before);
  });

  test('basic queries do not append words that change the topic', async () => {
    fake.gemini = () => ({ json: { ranked: [] } });
    fake.arxiv = () => ({ xml: atomFeed([{ id: 'http://arxiv.org/abs/2', title: 'A' }]) });
    const { body } = await post('/literature', { topic: 'retrieval augmented generation for code', queryCount: 5 });
    assert.ok(!body.queries.some((q) => /\breview$/.test(q)), body.queries.join(' | '));
  });
});

describe('Continuation suggestions (/api/continuations)', () => {
  const papers = [{ title: 'Paper A', abstract: 'Limitations: only Western pop.' }, { title: 'Paper B', abstract: 'Future work: more cultures.' }];

  test('runs extract-then-suggest and returns suggestions', async () => {
    fake.gemini = (call) => (/Extract structured evidence/.test(call.systemPrompt)
      ? { json: { paperAnalyses: [{ paperKey: 'title:paper a', title: 'Paper A', limitations: 'only Western pop' }] } }
      : { json: { suggestions: [{ id: 'c1', title: 'Extend to Hindustani music', type: 'extension', description: 'The authors noted…', basedOnPapers: ['Paper A'] }] } });
    const { status, body } = await post('/continuations', { topic: 'MER', papers });
    assert.equal(status, 200);
    assert.equal(body.suggestions.length, 1);
    assert.equal(fake.callsTo('gemini').length, 2);
  });

  test('no made-up suggestions when the model returns nothing', async () => {
    fake.gemini = (call) => (/Extract structured evidence/.test(call.systemPrompt)
      ? { json: { paperAnalyses: [{ paperKey: 'k', title: 'Paper A' }] } }
      : { json: { suggestions: [] } });
    const { status, body } = await post('/continuations', { topic: 'MER', papers });
    assert.equal(status, 502);
    assert.equal(body.step, 'Continuation suggestions');
  });
});

describe('Draft and review', () => {
  const latex = String.raw`\documentclass{article}\begin{document}
\section{Method}
We describe the approach here. This approach uses the application of transformers.
\section{Evaluation Plan}
Macro-F1.
\end{document}`;

  test('draft is generated once, even when it says "the approach" (old banned-phrase bug)', async () => {
    fake.gemini = () => ({ json: { proposalLatex: latex, complianceMatrix: [], evaluationReport: '# Report', questions: [] } });
    const { status, body } = await post('/proposal', { topic: 'MER', title: 'MER' });
    assert.equal(status, 200);
    assert.match(body.proposalLatex, /This approach uses/);
    assert.equal(fake.callsTo('gemini').length, 1);
  });

  test('a draft reply without LaTeX is an error, not a template', async () => {
    fake.gemini = () => ({ json: { evaluationReport: 'no latex here' } });
    const { status, body } = await post('/proposal', { topic: 'MER' });
    assert.equal(status, 502);
    assert.equal(body.step, 'Draft');
  });

  test('section patch keeps sentences containing "approach"', async () => {
    fake.gemini = () => ({ json: { sectionLatex: '\\section{Method}\nOur approach fine-tunes MERT. The approach is evaluated per culture.' } });
    const { status, body } = await post('/review/patch', {
      project: { topic: 'MER' },
      proposalLatex: latex,
      selectedCritiques: [{ targetField: 'method', question: 'Is the method realistic?', suggestedFix: 'Be specific.' }]
    });
    assert.equal(status, 200);
    assert.match(body.proposalLatex, /Our approach fine-tunes MERT\. The approach is evaluated per culture\./);
  });

  test('eval report sends a schema so the reply is valid JSON', async () => {
    fake.gemini = () => ({ json: { evaluationReport: '# Report', complianceMatrix: [], questions: [] } });
    const { status } = await post('/eval-report', { project: { topic: 'MER' }, proposalLatex: latex });
    assert.equal(status, 200);
    assert.ok(fake.calls[0].body.generationConfig.responseSchema);
  });
});
