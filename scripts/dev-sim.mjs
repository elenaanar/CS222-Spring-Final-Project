// Runs the real API server against fake AI and literature services.
//   npm run dev:sim   → app at http://127.0.0.1:5174, controls at http://127.0.0.1:8790/control
//
// Only the outside services are simulated (Gemini, Semantic Scholar, arXiv).
// The React app and every server module are the real code.

import { readFile } from 'node:fs/promises';
import dotenv from 'dotenv';
import { startFakeServices } from '../sim/fakeServices.js';
import { createHandlers, createSimState, SCENARIOS, TARGETS } from '../sim/scenarios.js';

const SIM_PORT = Number(process.env.SIM_PORT || 8790);
const API_PORT = Number(process.env.PORT || 8787);
const PRIMARY_MODEL = 'gemini-2.5-flash';
const FALLBACK_MODEL = 'gemini-flash-lite-latest';

// Mirror the real setup: if your .env has a Semantic Scholar key, the simulated
// server sends a (fake) key too, so key-related behaviour matches real mode.
const realEnv = dotenv.config({ quiet: true }).parsed || {};
const hasS2Key = Boolean(String(realEnv.SEMANTIC_SCHOLAR_API_KEY || '').trim());

const state = createSimState();
const controlPage = await readFile(new URL('../sim/control.html', import.meta.url), 'utf8');
let fake;
let llm; // server/llm.js, loaded after the env is set (for cooldown status)

fake = await startFakeServices({
  port: SIM_PORT,
  routes: async (request, response, url, body) => {
    if (url.pathname === '/control') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(controlPage);
      return true;
    }
    if (url.pathname === '/control/state') {
      if (request.method === 'POST') {
        const update = JSON.parse(body || '{}');
        if (update.scenario && SCENARIOS[update.scenario]) {
          state.scenario = update.scenario;
          state.failureCounts = {};
          llm?.resetModelCooldowns(); // each scenario starts with healthy models
        }
        if (update.target && TARGETS[update.target]) state.target = update.target;
        if (Number.isFinite(update.latencyMs)) state.latencyMs = Math.max(0, Math.min(10000, update.latencyMs));
        if (update.clearLog) fake.reset();
        console.log(`[sim] scenario=${state.scenario} target=${state.target} latency=${state.latencyMs}ms`);
      }
      const calls = fake.calls.map(({ at, service, task, model, query, outcome }) => ({ at, service, task, model, query, outcome }));
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ state: { scenario: state.scenario, target: state.target, latencyMs: state.latencyMs }, scenarios: SCENARIOS, targets: TARGETS, calls, cooldowns: llm ? llm.getModelCooldowns() : [] }));
      return true;
    }
    return false;
  }
});
Object.assign(fake, createHandlers(state, { primaryModel: PRIMARY_MODEL }));

// Point the real server at the fakes. Set before importing so .env cannot override.
Object.assign(process.env, {
  SIM_MODE: '1',
  LLM_PROVIDER: 'gemini',
  LLM_API_KEY: 'simulated',
  LLM_API_URL: `${fake.baseUrl}/gemini`,
  LLM_MODEL: PRIMARY_MODEL,
  LLM_FALLBACK_MODEL: FALLBACK_MODEL,
  LLM_RETRY_SCALE: '0.5', // real retry timing, halved so scenarios are quicker to watch
  LLM_LONG_DROP_MS: '4500', // matches the sim's 10×-compressed 60s cut (see SIM_CUT_MS)
  S2_API_URL: `${fake.baseUrl}/s2`,
  ARXIV_API_URL: `${fake.baseUrl}/arxiv`,
  SEMANTIC_SCHOLAR_API_KEY: hasS2Key ? 'simulated-key' : ''
});

const { app } = await import('../server/index.js');
llm = await import('../server/llm.js');
app.listen(API_PORT, '127.0.0.1', () => {
  console.log(`\n[sim] SIMULATION MODE: no real AI or literature requests are made.`);
  console.log(`[sim] API (real server code) on http://127.0.0.1:${API_PORT}`);
  console.log(`[sim] Control panel:          ${fake.baseUrl}/control`);
  console.log(`[sim] App:                    http://127.0.0.1:5174`);
  console.log(`[sim] Semantic Scholar key:   ${hasS2Key ? 'present in .env (simulated key sent)' : 'not set (keyless behaviour)'}\n`);
});
