import test from 'node:test';
import assert from 'node:assert/strict';
import { closedNights, runTrainingSync } from './training.js';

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

test('no open night: cancelled, the shop closed, or deleted from the calendar', () => {
  const on = (day, title = 'Open Hack Night') => ({ day, title });
  const thursdays = ['2026-12-17', '2026-12-24', '2026-12-31', '2027-01-07', '2027-01-14', '2027-01-21', '2027-01-28'];
  const days = (events) => closedNights(events, '2026-12-15', 4).map((d) => d.day);
  assert.deepEqual(days(thursdays.map((d) => on(d))), []);
  assert.deepEqual(days([on('2026-12-17', 'CANCELLED: Open Hack Night'), ...thursdays.slice(1).map((d) => on(d))]), ['2026-12-17']);
  assert.deepEqual(days([...thursdays.map((d) => on(d)), on('2026-12-24', 'Shop closed for Christmas')]), ['2026-12-24']);
  assert.deepEqual(days(thursdays.filter((d) => d !== '2026-12-31').map((d) => on(d))), ['2026-12-31'], 'deleted');
  assert.deepEqual(days([]), [], 'an empty calendar closes nothing');
  assert.deepEqual(days([on('2027-01-28')]), [], 'nor does one with most nights missing');
  assert.deepEqual(days([on('2026-12-17'), on('2026-12-19', 'Welding class (closed group)')]), [], 'other events do not count');
});

test('a cancelled open night stays closed until midnight, not only until its hours pass', async () => {
  const { env, state } = setup();
  const answer = globalThis.fetch;
  const event = (uid, start, end, title) => ['BEGIN:VEVENT', `UID:${uid}`, `DTSTART:${start}`, `DTEND:${end}`, `SUMMARY:${title}`, 'END:VEVENT'];
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0',
    ...event('a', '20261225T000000Z', '20261225T020000Z', 'Cancelled: Open Hack Night (Christmas Eve)'),
    ...event('b', '20270101T000000Z', '20270101T020000Z', "Cancelled: Open Hack Night (New Year's Eve)"),
    'END:VCALENDAR', ''].join('\r\n');
  globalThis.fetch = async (url, init) => (String(url) === 'https://cal.test/ics' ? new Response(ics) : answer(url, init));
  env.CALENDAR_ICS_URL = 'https://cal.test/ics';
  const sent = async (now) => {
    await runTrainingSync(env, now);
    return state.calls.filter((c) => c.action === 'closeddays').pop().body.days.map((d) => d.day);
  };
  // Dec 24 from 5 PM to 11 PM in Columbia (UTC-6), then just after midnight.
  for (let h = 23; h <= 29; h++) assert.deepEqual(await sent(new Date(Date.UTC(2026, 11, 24, h, 1))), ['2026-12-24', '2026-12-31'], `at ${h} UTC`);
  assert.deepEqual(await sent(new Date(Date.UTC(2026, 11, 25, 6, 1))), ['2026-12-31']);
});
