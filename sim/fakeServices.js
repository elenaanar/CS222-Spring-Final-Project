// A local stand-in for Gemini, Semantic Scholar and arXiv. Used by:
//   - the offline tests (npm test), which script each reply
//   - the UI simulation (npm run dev:sim), which uses sim/scenarios.js
// Nothing here talks to the internet or spends API tokens.
//
// Handlers return what the fake service should do:
//   { json: {...} }                       normal reply
//   { status: 503, message: '…' }         provider error
//   { hangup: true }                      connection cut (like the 60s proxy drop)
//   { text: 'not json' }                  malformed reply
//   { delayMs: 1500, ... }                wait before replying
//
// Every request is recorded in fake.calls (with its outcome) so tests and the
// simulation control page can show retries, models used, and failures.

import http from 'node:http';

export async function startFakeServices({ port = 0, routes = null } = {}) {
  const fake = {
    calls: [],
    gemini: () => ({ json: {} }),
    s2: () => ({ json: { data: [] } }),
    arxiv: () => ({ xml: atomFeed([]) }),
    baseUrl: ''
  };

  const server = http.createServer(async (request, response) => {
    const body = await readBody(request);
    const url = new URL(request.url, 'http://localhost');

    try {
      if (routes && (await routes(request, response, url, body))) return;

      if (url.pathname.startsWith('/gemini/models/')) {
        const model = decodeURIComponent(url.pathname.split('/models/')[1].split(':')[0]);
        const parsed = JSON.parse(body || '{}');
        const call = record(fake, {
          service: 'gemini',
          model,
          task: request.headers['x-sim-task'] || '',
          body: parsed,
          systemPrompt: parsed?.systemInstruction?.parts?.[0]?.text || '',
          userText: parsed?.contents?.[0]?.parts?.[0]?.text || ''
        });
        const result = await withDelay(await fake.gemini(call));
        call.outcome = describe(result);
        return respondGemini(response, request, result);
      }

      if (url.pathname.startsWith('/s2/paper/search')) {
        const call = record(fake, { service: 's2', query: url.searchParams.get('query'), limit: Number(url.searchParams.get('limit')) || 10, headers: request.headers });
        const result = await withDelay(await fake.s2(call));
        call.outcome = describe(result);
        response.writeHead(result.status || 200, { 'Content-Type': 'application/json', ...(result.headers || {}) });
        return response.end(JSON.stringify(result.json || {}));
      }

      if (url.pathname.startsWith('/arxiv/query')) {
        const call = record(fake, { service: 'arxiv', query: url.searchParams.get('search_query'), limit: Number(url.searchParams.get('max_results')) || 10 });
        const result = await withDelay(await fake.arxiv(call));
        call.outcome = describe(result);
        response.writeHead(result.status || 200, { 'Content-Type': 'application/atom+xml' });
        return response.end(result.xml || '');
      }

      response.writeHead(404);
      response.end();
    } catch (error) {
      response.writeHead(500, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { code: 500, message: `fake service error: ${error.message}` } }));
    }
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  fake.baseUrl = `http://127.0.0.1:${server.address().port}`;
  fake.callsTo = (service) => fake.calls.filter((call) => call.service === service);
  fake.reset = () => { fake.calls.length = 0; };
  fake.close = () => new Promise((resolve) => server.close(resolve));
  return fake;
}

function record(fake, call) {
  call.at = Date.now();
  fake.calls.push(call);
  if (fake.calls.length > 500) fake.calls.splice(0, fake.calls.length - 500);
  return call;
}

async function withDelay(result) {
  if (result?.delayMs) await new Promise((resolve) => setTimeout(resolve, result.delayMs));
  return result || {};
}

function describe(result) {
  if (result.hangup) return 'connection dropped';
  if (result.status && result.status !== 200) return `HTTP ${result.status}`;
  if (result.text != null) return 'malformed reply';
  return 'ok';
}

function respondGemini(response, request, result) {
  if (result.hangup) {
    request.socket.destroy();
    return;
  }
  if (result.status && result.status !== 200) {
    response.writeHead(result.status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: { code: result.status, message: result.message || 'error', details: result.details || [] } }));
    return;
  }
  const text = result.text ?? JSON.stringify(result.json ?? {});
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }));
}

function readBody(request) {
  return new Promise((resolve) => {
    let data = '';
    request.on('data', (chunk) => { data += chunk; });
    request.on('end', () => resolve(data));
  });
}

export function atomFeed(papers) {
  const esc = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const entries = papers.map((paper) => `<entry>
  <id>${esc(paper.id)}</id>
  <published>${paper.year || 2024}-01-01T00:00:00Z</published>
  <title>${esc(paper.title)}</title>
  <summary>${esc(paper.abstract || 'An abstract.')}</summary>
  <author><name>${esc(paper.author || 'A. Author')}</name></author>
</entry>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom">${entries}</feed>`;
}

/** Point the server modules at the fake services (used by tests). */
export function useFakeEnv(fake, overrides = {}) {
  Object.assign(process.env, {
    LLM_PROVIDER: 'gemini',
    LLM_API_KEY: 'test-key',
    LLM_API_URL: `${fake.baseUrl}/gemini`,
    LLM_MODEL: 'gemini-2.5-flash',
    LLM_FALLBACK_MODEL: 'gemini-flash-lite-latest',
    LLM_RETRY_SCALE: '0',
    LLM_TIMEOUT_MS: '5000',
    LLM_COOLDOWN_MS: '60000',
    LLM_LONG_DROP_MS: '45000',
    S2_API_URL: `${fake.baseUrl}/s2`,
    ARXIV_API_URL: `${fake.baseUrl}/arxiv`,
    SEMANTIC_SCHOLAR_API_KEY: '',
    ...overrides
  });
}
