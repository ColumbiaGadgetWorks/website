// The kiosk's feed and the Givebutter sync against a real SQLite database (what
// D1 is), with the live schema. Both must reach the database in one trip: the
// Worker is on the free plan, 10 ms of CPU per run, and every trip costs CPU.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fromD1, publicDonor, recentDonations, totals } from './fund.js';
import { saveAnnouncement, syncGivebutter } from './fund-givebutter.js';
import worker from './index.js';

const SCHEMA = readFileSync(new URL('../db/fund-schema.sql', import.meta.url), 'utf8');

// The parts of D1 the Worker uses, counting trips.
function d1(schema = SCHEMA) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(schema);
  const db = { trips: 0, sqlite };
  const statement = (sql, args = []) => {
    const all = () => ({ results: sqlite.prepare(sql).all(...args).map((r) => ({ ...r })) });
    const trip = (f) => async () => { db.trips++; return f(); };
    return { bind: (...a) => statement(sql, a), now: all, all: trip(all), first: trip(() => all().results[0] ?? null), run: trip(all) };
  };
  db.prepare = (sql) => statement(sql);
  db.batch = async (list) => { db.trips++; return list.map((s) => s.now()); };
  return db;
}

function fill(db) {
  const fund = db.sqlite.prepare('INSERT INTO campaign (guild_id, name, goal, link) VALUES (?, ?, ?, ?)');
  fund.run('g', 'Lathe', 500, null);
  fund.run('g', 'General', 0, 'https://example.org/general');
  fund.run('g', 'Empty', 100, null);
  const gift = db.sqlite.prepare('INSERT INTO donation (guild_id, name, amount, donor, ts) VALUES (?, ?, ?, ?, ?)');
  const year = new Date().getUTCFullYear();
  const donors = ['Jane Public', null, 'Anonymous', 'Sam Lee', '', 'Jane Public'];
  for (let i = 0; i < 80; i++) gift.run('g', i % 3 ? 'Lathe' : 'General', (i % 7) * 5 + 1, i > 40 ? `Donor${i} X` : donors[i % 6], `${i % 10 ? year : year - 2}-06-01T12:00:00`);
}

const env = (db, more = {}) => ({ FUND_DB: db, DONATE_URL: 'https://givebutter.com/v7RxV6', ...more });

// The queries this feed was built from before, one fund at a time.
async function topBefore(db, name) {
  const { results } = await db.prepare(
    "SELECT donor, SUM(amount) AS amount, COUNT(*) AS gifts, MAX(id) AS last FROM donation WHERE guild_id = ? AND name = ? " +
      "GROUP BY CASE WHEN donor IS NULL OR donor = '' OR donor = 'Anonymous' THEN '#' || id ELSE donor END ORDER BY amount DESC, last DESC LIMIT 25",
  ).bind('g', name).all();
  return results;
}

test('the feed is one trip, and says the same as asking fund by fund', async () => {
  const db = d1();
  fill(db);
  const feed = await fromD1(env(db));
  assert.equal(db.trips, 1);
  assert.deepEqual(feed.campaigns.map((c) => c.name), ['Empty', 'General', 'Lathe']);
  for (const c of feed.campaigns) {
    const t = await totals(db, 'g', c.name);
    assert.deepEqual({ raised: c.raised, count: c.count }, t, c.name);
    assert.deepEqual(c.recent, (await recentDonations(db, 'g', c.name, 6)).map((d) => ({ donor: publicDonor(d.donor), amount: d.amount })), c.name);
    assert.deepEqual(c.top, (await topBefore(db, c.name)).map((d) => ({ donor: publicDonor(d.donor), amount: d.amount, gifts: d.gifts })), c.name);
  }
  const lathe = feed.campaigns[2];
  assert.equal(lathe.top.length, 25);
  assert.equal(lathe.recent.length, 6);
  assert.equal(lathe.pct, lathe.raised / 500);
  assert.equal(lathe.link, 'https://givebutter.com/v7RxV6');
  assert.equal(feed.campaigns[1].link, 'https://example.org/general');
  const y = db.sqlite.prepare('SELECT SUM(amount) AS raised, COUNT(*) AS count FROM donation WHERE ts >= ?').get(`${feed.year}-01-01T06:00:00`);
  assert.deepEqual([feed.year_raised, feed.year_count], [y.raised, y.count]);
  assert.equal(feed.announcement, null);
});

test('more funds do not mean more trips', async () => {
  const db = d1();
  for (let i = 0; i < 40; i++) db.sqlite.prepare('INSERT INTO campaign (guild_id, name, goal) VALUES (?, ?, 0)').run('g', `Fund ${i}`);
  assert.equal((await fromD1(env(db))).campaigns.length, 40);
  assert.equal(db.trips, 1);
});

test('SHOW_DONORS=false leaves every name out', async () => {
  const db = d1();
  fill(db);
  const feed = await fromD1(env(db, { SHOW_DONORS: 'false' }));
  assert.ok(feed.campaigns.every((c) => !c.recent.length && !c.top.length));
  assert.ok(feed.campaigns[2].raised > 0);
});

test('a fresh thank-you is in the feed', async () => {
  const db = d1();
  fill(db);
  await saveAnnouncement(db, { id: 'x', donor: 'Jane Q. Public', amount: 25, name: 'Lathe' });
  const { announcement } = await fromD1(env(db));
  assert.equal(announcement.who, 'Jane');
  assert.equal(announcement.campaign, 'Lathe');
  assert.ok(announcement.seconds_left > 290);
});

test('a database from before the Givebutter tables is upgraded and answered', async () => {
  const db = d1(`CREATE TABLE campaign (guild_id TEXT NOT NULL, name TEXT NOT NULL, goal REAL NOT NULL, currency TEXT NOT NULL DEFAULT '$', channel_id TEXT, message_id TEXT, link TEXT, PRIMARY KEY (guild_id, name));
    CREATE TABLE donation (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, name TEXT NOT NULL, amount REAL NOT NULL, donor TEXT, ts TEXT NOT NULL);`);
  fill(db);
  assert.equal((await fromD1(env(db))).campaigns.length, 3);
});

test('a sync with nothing new is two trips: one read, one to note the time', async () => {
  const db = d1();
  db.sqlite.exec("INSERT INTO campaign (guild_id, name, goal, gb_campaign) VALUES ('g', 'General', 0, 'v7RxV6')");
  const tx = { id: 'T1', status: 'succeeded', amount: 25, campaign_code: 'v7RxV6', transacted_at: new Date().toISOString(), giving_space: { name: 'Sam Lee' } };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => Response.json({ data: String(url).includes('/funds') ? [] : [tx], meta: { last_page: 1 } });
  try {
    const e = env(db, { GIVEBUTTER_API_KEY: 'k', DISCORD_GUILD_ID: 'g' });
    assert.equal((await syncGivebutter(e, { apply: true })).added.length, 1);
    db.trips = 0;
    const again = await syncGivebutter(e, { apply: true });
    assert.deepEqual([again.scanned, again.added.length, again.moved.length], [1, 0, 0]);
    assert.equal(db.trips, 2);
    assert.equal(db.sqlite.prepare('SELECT COUNT(*) AS n FROM donation').get().n, 1);
  } finally {
    globalThis.fetch = real;
  }
});

test('a quick sync stops when nothing is new, and still catches gifts, refunds and new funds', async () => {
  const db = d1();
  db.sqlite.exec("INSERT INTO campaign (guild_id, name, goal, gb_campaign) VALUES ('g', 'General', 0, 'v7RxV6')");
  const gift = (id, more = {}) => ({ id, status: 'succeeded', amount: 25, campaign_code: 'v7RxV6', transacted_at: new Date().toISOString(), giving_space: { name: 'Sam Lee' }, ...more });
  let list = [gift('T1')];
  let funds = [];
  let asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(new URL(url).pathname);
    return Response.json({ data: String(url).includes('/funds') ? funds : list, meta: { last_page: 1 } });
  };
  try {
    const e = env(db, { GIVEBUTTER_API_KEY: 'k', DISCORD_GUILD_ID: 'g' });
    const sync = async (quick = true) => { asked = []; db.trips = 0; return syncGivebutter(e, { apply: true, quick }); };
    const count = () => db.sqlite.prepare('SELECT COUNT(*) AS n FROM donation').get().n;

    assert.equal((await sync()).added.length, 1);
    assert.equal((await sync()).unchanged, true);
    assert.deepEqual([db.trips, asked.length], [1, 1]);

    list = [gift('T2'), ...list];
    assert.deepEqual((await sync()).added.map((t) => t.id), ['T2']);
    assert.deepEqual(asked, ['/v1/transactions'], 'no fund list for a known campaign');

    list = [list[0], { ...list[1], status: 'refunded' }];
    assert.equal((await sync()).removed.length, 1);
    assert.equal(count(), 1);

    funds = [{ id: 9, code: 'KILN', name: 'Kiln' }];
    assert.equal((await sync()).unchanged, true);
    list = [gift('T3', { fund_code: 'KILN' }), ...list];
    const r = await sync();
    assert.deepEqual([r.created, r.added[0].name], [['Kiln'], 'Kiln']);

    funds.push({ id: 10, code: 'CNC', name: 'CNC' });
    assert.deepEqual((await sync(false)).created, ['CNC'], 'the hourly run finds a fund with no gifts');
  } finally {
    globalThis.fetch = real;
  }
});

test('gifts listed oldest first over several pages are never taken for unchanged', async () => {
  const db = d1();
  db.sqlite.exec("INSERT INTO campaign (guild_id, name, goal, gb_campaign) VALUES ('g', 'General', 0, 'v7RxV6')");
  const gift = (id, days) => ({ id, status: 'succeeded', amount: 5, campaign_code: 'v7RxV6', transacted_at: new Date(Date.now() - days * 864e5).toISOString() });
  const pages = { 1: [gift('A', 9), gift('B', 8)], 2: [gift('C', 2)] };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => Response.json({ data: String(url).includes('/funds') ? [] : pages[new URL(url).searchParams.get('page')], meta: { last_page: 2 } });
  try {
    const e = env(db, { GIVEBUTTER_API_KEY: 'k', DISCORD_GUILD_ID: 'g' });
    await syncGivebutter(e, { apply: true, quick: true });
    pages[2].push(gift('D', 0));
    assert.deepEqual((await syncGivebutter(e, { apply: true, quick: true })).added.map((t) => t.id), ['D']);
  } finally {
    globalThis.fetch = real;
  }
});

test('a gift notice from Dolibarr counts that gift once and announces it, without reading the list', async () => {
  const db = d1();
  db.sqlite.exec("INSERT INTO campaign (guild_id, name, goal, gb_campaign) VALUES ('g', 'General', 0, 'v7RxV6')");
  const gifts = {
    T1: { id: 'T1', status: 'succeeded', amount: 75, campaign_code: 'v7RxV6', transacted_at: new Date().toISOString(), giving_space: { name: 'Sam Lee' } },
    DUES: { id: 'DUES', status: 'succeeded', amount: 40, campaign_code: 'OTHER', transacted_at: new Date().toISOString() },
  };
  let asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname;
    asked.push(path);
    const tx = gifts[path.split('/').pop()];
    return tx ? Response.json({ data: tx }) : new Response('{}', { status: 404 });
  };
  try {
    const e = env(db, { GIVEBUTTER_API_KEY: 'k', GIVEBUTTER_SYNC: 'on', DISCORD_GUILD_ID: 'g', DOLIBARR_API_KEY: 'secret' });
    const notice = async (body, key = 'secret', more = {}) => {
      const jobs = [];
      asked = [];
      const r = await worker.fetch(new Request('https://columbiagadgetworks.org/api/fund/gift', { method: 'POST', headers: { 'X-Onboarding-Key': key }, body: JSON.stringify(body) }), { ...e, ...more }, { waitUntil: (p) => jobs.push(p) });
      await Promise.all(jobs);
      return r.status;
    };
    const count = () => db.sqlite.prepare('SELECT COUNT(*) AS n FROM donation').get().n;

    assert.equal(await notice({ id: 'T1' }), 202);
    assert.deepEqual(asked, ['/v1/transactions/T1']);
    assert.equal((await fromD1(e)).announcement.who, 'Sam');
    await notice({ id: 'T1' });
    await notice({ id: 'DUES' });
    await notice({ id: 'MADE-UP' });
    assert.equal(count(), 1, 'counted once; dues and unknown ids are not gifts');
    assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM gb_state WHERE key IN ('last_sync', 'last_page')").get().n, 0, 'the cron still reads everything since its own last run');

    assert.equal(await notice({ id: 'T1' }, 'wrong'), 401);
    assert.equal(await notice({ id: '../funds' }), 400);
    assert.equal(await notice({}), 400);
    assert.equal(await notice({ id: 'T1' }, 'secret', { GIVEBUTTER_SYNC: '' }), 503);
    assert.equal(await notice({ id: 'T1' }, '', { DOLIBARR_API_KEY: '' }), 401);
    assert.deepEqual(asked, []);
  } finally {
    globalThis.fetch = real;
  }
});
