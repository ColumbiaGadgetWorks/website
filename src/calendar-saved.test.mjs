// The calendar worked out ahead of time: same answers as reading Google live,
// without reading Google, and a fallback to it when there is nothing to rely on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleCalendar, handleCalendarFeed, occurrences, refreshEvents, refreshFeed } from './calendar.js';
import worker from './index.js';

globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };

const pad = (n) => String(n).padStart(2, '0');
const now = new Date();
const stampOf = (d) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
const dayIn = (n) => stampOf(new Date(Date.now() + n * 864e5));
let asked = 0;
function calendar(extra = '') {
  asked++;
  const dtstamp = `DTSTAMP:20260101T0000${pad(asked % 60)}Z`; // Google changes this every time
  const event = (uid, lines) => ['BEGIN:VEVENT', dtstamp, `LAST-MODIFIED:20260101T0000${pad(asked % 60)}Z`, `UID:${uid}`, ...lines, 'END:VEVENT'].join('\r\n');
  const events = [
    event('ohn', ['DTSTART;TZID=America/Chicago:20240104T180000', 'DTEND;TZID=America/Chicago:20240104T200000', 'RRULE:FREQ=WEEKLY;BYDAY=TH', `EXDATE;TZID=America/Chicago:${dayIn(400)}T180000`, 'SUMMARY:Open Hack Night']),
    event('class', [`DTSTART:${dayIn(9)}T180000Z`, `DTEND:${dayIn(9)}T200000Z`, 'SUMMARY:Welding\\, part 1', 'LOCATION:Shop']),
    event('closed', [`DTSTART;VALUE=DATE:${dayIn(20)}`, `DTEND;VALUE=DATE:${dayIn(21)}`, 'SUMMARY:Shop closed']),
    ...(extra ? [extra] : [])];
  if (asked % 2) events.reverse(); // nor does it keep the events in one order
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events, 'END:VCALENDAR', ''].join('\r\n');
}

function setup() {
  const m = new Map();
  const state = { reads: 0, puts: [], text: calendar, status: 200 };
  const kv = {
    m,
    get: async (k, o) => (m.has(k) ? (o?.type === 'json' ? JSON.parse(m.get(k)) : m.get(k)) : null),
    put: async (k, v) => { state.puts.push(k); m.set(k, v); },
  };
  globalThis.fetch = async () => { state.reads++; return new Response(state.text(), { status: state.status }); };
  return { state, kv, env: { CALENDAR_ICS_URL: 'https://cal.test/ics', SUBSCRIBERS: kv }, live: { CALENDAR_ICS_URL: 'https://cal.test/ics' } };
}

const SITE = 'https://columbiagadgetworks.org';
const page = async (env, q = '') => { const { updated, ...rest } = await (await handleCalendar(new Request(`${SITE}/api/calendar${q}`), env)).json(); return rest; };
const feed = async (env, site = SITE) => (await (await handleCalendarFeed(new Request(`${site}/api/calendar.ics`), env)).text()).replace(/DTSTAMP:.*/g, '');

test('the page, the .ics feed and the jobs say the same as reading Google, without reading it', async () => {
  const { env, live, state } = setup();
  assert.match(await refreshEvents(env), /^changed, \d+ events saved$/);
  assert.equal(await refreshFeed(env), 'feed saved');
  const month = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}`;
  const days = [new Date(Date.now() - 864e5), new Date(Date.now() + 120 * 864e5)];
  for (const ask of [(e) => page(e), (e) => page(e, '?months=12'), (e) => page(e, `?from=${month}&months=1`), (e) => feed(e), (e) => feed(e, 'https://other.example'), (e) => occurrences(e, ...days)]) {
    state.reads = 0;
    const saved = await ask(env);
    assert.equal(state.reads, 0);
    assert.deepEqual(saved, await ask(live));
    assert.equal(state.reads, 1);
  }
  assert.ok((await page(env)).events.length > 10);
});

test('an unchanged calendar is not worked out again, whatever its time stamps and order', async () => {
  const { env, state } = setup();
  await refreshEvents(env);
  await refreshFeed(env);
  state.puts = [];
  assert.equal(await refreshEvents(env), 'no change');
  assert.equal(await refreshFeed(env), 'feed up to date');
  assert.deepEqual(state.puts, ['calendar:checked']);
});

test('a change reaches the page, then the feed', async () => {
  const { env, state } = setup();
  await refreshEvents(env);
  await refreshFeed(env);
  state.text = () => calendar(['BEGIN:VEVENT', 'UID:new', `DTSTART:${dayIn(3)}T180000Z`, `DTEND:${dayIn(3)}T190000Z`, 'SUMMARY:Brand new', 'END:VEVENT'].join('\r\n'));
  assert.match(await refreshEvents(env), /^changed/);
  assert.ok((await page(env)).events.some((e) => e.title === 'Brand new'));
  assert.equal(await refreshFeed(env), 'feed saved');
  assert.match(await feed(env), /SUMMARY:Brand new/);
});

test('when Google fails, the last good copy stays', async () => {
  const { env, state } = setup();
  await refreshEvents(env);
  const before = await page(env);
  state.status = 500;
  await assert.rejects(refreshEvents(env), /answered 500/);
  state.status = 200;
  state.text = () => '<html>Sorry</html>';
  await assert.rejects(refreshEvents(env), /incomplete/);
  assert.deepEqual(await page(env), before);
});

test('an old copy is not used: two hours for the jobs, two days for visitors', async () => {
  const { env, kv, state } = setup();
  await refreshEvents(env);
  const days = [new Date(), new Date(Date.now() + 9e8)];
  const readsAt = async (hours, ask) => {
    kv.m.set('calendar:checked', JSON.stringify({ hash: 'x', at: Date.now() - hours * 36e5 }));
    state.reads = 0;
    await ask();
    return state.reads;
  };
  assert.equal(await readsAt(1, () => occurrences(env, ...days)), 0);
  assert.equal(await readsAt(3, () => occurrences(env, ...days)), 1);
  assert.equal(await readsAt(3, () => page(env)), 0);
  assert.equal(await readsAt(50, () => page(env)), 1);
});

test('a month outside the saved ones, or no saved copy yet, reads Google', async () => {
  const { env, state } = setup();
  assert.ok((await page(env)).events.length);
  assert.equal(state.reads, 1);
  await refreshEvents(env);
  state.reads = 0;
  assert.ok((await page(env, '?from=2025-03&months=1')).events.length);
  assert.equal(state.reads, 1);
});

test('each cron run does one calendar job at most', async () => {
  const ran = {};
  for (let minute = 2; minute < 60; minute += 5) {
    const { env, state } = setup();
    env.SUBSCRIBERS.m.set('calendar:checked', JSON.stringify({ hash: 'new', at: Date.now() }));
    env.SUBSCRIBERS.m.set('calendar:events', JSON.stringify({ hash: 'new', from: '', to: '', events: [] }));
    const jobs = [];
    await worker.scheduled({ cron: '2-59/5 * * * *', scheduledTime: Date.UTC(2026, 11, 29, 12, minute) }, env, { waitUntil: (p) => jobs.push(p) });
    await Promise.all(jobs);
    ran[minute] = [state.reads && 'events', state.puts.includes('calendar:feed') && 'feed'].filter(Boolean).join('+');
  }
  assert.deepEqual(ran, { 2: '', 7: '', 12: 'events', 17: '', 22: 'feed', 27: 'events', 32: '', 37: 'feed', 42: 'events', 47: '', 52: 'feed', 57: 'events' });
});
