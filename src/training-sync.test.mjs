import test from 'node:test';
import assert from 'node:assert/strict';
import { runTrainingSync } from './training.js';

// KV stand-in with the calls the sync uses.
function fakeKv() {
  const m = new Map();
  return {
    m,
    get: async (k, o) => (m.has(k) ? (o?.type === 'json' ? JSON.parse(m.get(k)) : m.get(k)) : null),
    put: async (k, v) => void m.set(k, v),
    delete: async (k) => void m.delete(k),
    list: async () => ({ keys: [], list_complete: true }),
  };
}

// Dolibarr answers when `up` is true; every action asked for is recorded.
function setup() {
  const kv = fakeKv();
  const state = { up: true, calls: [] };
  globalThis.fetch = async (url, init) => {
    const action = new URL(url).searchParams.get('action');
    state.calls.push({ action, body: JSON.parse(init.body) });
    if (!state.up) throw new Error('down');
    const data = action === 'catalog' ? { ok: true, catalog: { version: 1, tools: [] } } : { ok: true };
    return new Response(JSON.stringify(data), { status: 200 });
  };
  const env = { DOLIBARR_URL: 'https://doli.test', DOLIBARR_API_KEY: 'k', SUBSCRIBERS: kv };
  return { env, kv, state };
}

const at = (h, m) => new Date(Date.UTC(2026, 11, 15, h, m));
const catalogs = (state) => state.calls.filter((c) => c.action === 'catalog').length;

test('fetches only every 15 minutes while Dolibarr answers', async () => {
  const { env, state } = setup();
  await runTrainingSync(env, at(12, 15));
  await runTrainingSync(env, at(12, 20));
  await runTrainingSync(env, at(12, 25));
  assert.equal(catalogs(state), 1);
});

test('retries every 5 minutes while down and reports the short outage', async () => {
  const { env, kv, state } = setup();
  state.up = false;
  await runTrainingSync(env, at(12, 15));
  assert.ok(kv.m.has('training:down-since'));
  state.up = true;
  await runTrainingSync(env, at(12, 20));
  assert.equal(catalogs(state), 2);
  assert.equal(kv.m.has('training:down-since'), false);
  const report = state.calls.find((c) => c.action === 'websitereport');
  assert.equal(report.body.minutes, 5);
});
