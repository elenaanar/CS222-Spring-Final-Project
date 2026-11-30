// Tests for the shared LLM client's reliability ladder. Runs against the fake
// Gemini server: no network, no tokens.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeServices, useFakeEnv } from '../sim/fakeServices.js';
import { callLlmJson, getModelCooldowns, LlmError, parseJsonObject, resetModelCooldowns } from '../server/llm.js';

let fake;
before(async () => { fake = await startFakeServices(); });
after(async () => { await fake.close(); });
beforeEach(() => { fake.reset(); useFakeEnv(fake); resetModelCooldowns(); });

const ask = (extra = {}) => callLlmJson({ task: 'test', systemPrompt: 'Return JSON.', payload: { q: 1 }, ...extra });

describe('reliability ladder', () => {
  test('returns parsed JSON on success', async () => {
    fake.gemini = () => ({ json: { ok: true } });
    assert.deepEqual(await ask(), { ok: true });
    assert.equal(fake.callsTo('gemini').length, 1);
  });

  test('retries a 503 "high demand" and then succeeds on the same model', async () => {
    let n = 0;
    fake.gemini = () => (++n < 3 ? { status: 503, message: 'This model is currently experiencing high demand.' } : { json: { ok: true } });
    assert.deepEqual(await ask(), { ok: true });
    assert.deepEqual(fake.callsTo('gemini').map((c) => c.model), ['gemini-2.5-flash', 'gemini-2.5-flash', 'gemini-2.5-flash']);
  });

  test('switches to the fallback model after repeated 503s', async () => {
    fake.gemini = (call) => (call.model === 'gemini-2.5-flash' ? { status: 503, message: 'overloaded' } : { json: { from: call.model } });
    assert.deepEqual(await ask(), { from: 'gemini-flash-lite-latest' });
    assert.equal(fake.callsTo('gemini').filter((c) => c.model === 'gemini-2.5-flash').length, 3);
  });

  test('quota exhaustion skips retries and goes straight to the fallback model', async () => {
    fake.gemini = (call) => (call.model === 'gemini-2.5-flash'
      ? { status: 429, message: 'You exceeded your current quota, please check your plan and billing details.' }
      : { json: { ok: true } });
    await ask();
    assert.deepEqual(fake.callsTo('gemini').map((c) => c.model), ['gemini-2.5-flash', 'gemini-flash-lite-latest']);
  });

  test('a dropped connection (like the 60s proxy cut) falls back to the other model', async () => {
    fake.gemini = (call) => (call.model === 'gemini-2.5-flash' ? { hangup: true } : { json: { ok: true } });
    assert.deepEqual(await ask(), { ok: true });
  });

  test('a request cut after a long wait is not retried on the same model', async () => {
    useFakeEnv(fake, { LLM_LONG_DROP_MS: '50' });
    fake.gemini = (call) => (call.model === 'gemini-2.5-flash' ? { delayMs: 80, hangup: true } : { json: { ok: true } });
    assert.deepEqual(await ask(), { ok: true });
    assert.deepEqual(fake.callsTo('gemini').map((c) => c.model), ['gemini-2.5-flash', 'gemini-flash-lite-latest']);
  });

  test('a quick connection blip is still retried on the same model', async () => {
    let n = 0;
    fake.gemini = () => (++n === 1 ? { hangup: true } : { json: { ok: true } });
    await ask();
    assert.deepEqual(fake.callsTo('gemini').map((c) => c.model), ['gemini-2.5-flash', 'gemini-2.5-flash']);
  });

  test('a rejected request (bad key) fails immediately with a clear error', async () => {
    fake.gemini = () => ({ status: 400, message: 'API key not valid.' });
    await assert.rejects(ask(), (error) => error instanceof LlmError && error.code === 'bad_request' && /API key not valid/.test(error.message));
    assert.equal(fake.callsTo('gemini').length, 1);
  });

  test('invalid JSON is retried once, then reported as bad_response', async () => {
    fake.gemini = () => ({ text: 'Sure! Here is your answer: {broken' });
    await assert.rejects(ask(), (error) => error.code === 'bad_response');
    assert.equal(fake.callsTo('gemini').length, 2);
  });

  test('missing API key fails before any request is sent', async () => {
    useFakeEnv(fake, { LLM_API_KEY: '' });
    await assert.rejects(ask(), (error) => error.code === 'not_configured');
    assert.equal(fake.callsTo('gemini').length, 0);
  });

  test('when both models fail, the error is surfaced (no fake output)', async () => {
    fake.gemini = () => ({ status: 503, message: 'overloaded' });
    await assert.rejects(ask(), (error) => error.code === 'provider_error');
  });
});

describe('circuit breaker (remembering a failed model)', () => {
  test('after the main model fails over, the next request goes straight to the backup', async () => {
    fake.gemini = (call) => (call.model === 'gemini-2.5-flash' ? { status: 503, message: 'overloaded' } : { json: { ok: true } });
    await ask();
    fake.reset();
    await ask();
    assert.deepEqual(fake.callsTo('gemini').map((c) => c.model), ['gemini-flash-lite-latest'], 'no wasted retries on the broken model');
    assert.equal(getModelCooldowns()[0].model, 'gemini-2.5-flash');
  });

  test('after the cooldown ends, the main model is tried again', async () => {
    useFakeEnv(fake, { LLM_COOLDOWN_MS: '0' });
    let mainDown = true;
    fake.gemini = (call) => (call.model === 'gemini-2.5-flash' && mainDown ? { status: 503, message: 'overloaded' } : { json: { from: call.model } });
    await ask();
    mainDown = false;
    fake.reset();
    assert.deepEqual(await ask(), { from: 'gemini-2.5-flash' });
  });

  test('a model on cooldown is still tried as a last resort if the backup also fails', async () => {
    let phase = 1;
    fake.gemini = (call) => {
      if (phase === 1) return call.model === 'gemini-2.5-flash' ? { status: 503, message: 'overloaded' } : { json: {} };
      return call.model === 'gemini-2.5-flash' ? { json: { from: 'main' } } : { status: 503, message: 'backup overloaded' };
    };
    await ask();
    phase = 2;
    fake.reset();
    assert.deepEqual(await ask(), { from: 'main' });
    assert.deepEqual([...new Set(fake.callsTo('gemini').map((c) => c.model))], ['gemini-flash-lite-latest', 'gemini-2.5-flash']);
  });

  test('a dropped connection does not put the model on cooldown (it is usually one long request)', async () => {
    fake.gemini = (call) => (call.model === 'gemini-2.5-flash' ? { hangup: true } : { json: {} });
    await ask();
    assert.deepEqual(getModelCooldowns(), []);
  });
});

describe('request options', () => {
  test('thinking:false disables thinking only on gemini-2.5-flash models', async () => {
    fake.gemini = () => ({ json: {} });
    await ask({ thinking: false });
    assert.deepEqual(fake.calls[0].body.generationConfig.thinkingConfig, { thinkingBudget: 0 });

    fake.reset();
    useFakeEnv(fake, { LLM_MODEL: 'gemini-3.5-flash' });
    await ask({ thinking: false });
    assert.equal(fake.calls[0].body.generationConfig.thinkingConfig, undefined);
  });

  test('schema is sent as responseSchema', async () => {
    fake.gemini = () => ({ json: { a: 'x' } });
    const schema = { type: 'OBJECT', properties: { a: { type: 'STRING' } } };
    await ask({ schema });
    assert.deepEqual(fake.calls[0].body.generationConfig.responseSchema, schema);
  });
});

describe('parseJsonObject', () => {
  test('reads fenced JSON', () => {
    assert.deepEqual(parseJsonObject('```json\n{"a":1}\n```'), { a: 1 });
  });
  test('reads JSON wrapped in prose', () => {
    assert.deepEqual(parseJsonObject('Here you go: {"a": 2} thanks'), { a: 2 });
  });
  test('repairs raw newlines and LaTeX backslashes inside strings', () => {
    assert.deepEqual(parseJsonObject('{"tex": "\\section{Intro}\nline two"}'), { tex: '\\section{Intro}\nline two' });
  });
  test('returns null for non-JSON', () => {
    assert.equal(parseJsonObject('no json here'), null);
  });
});
