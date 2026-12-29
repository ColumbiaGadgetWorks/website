// Shop fund data: campaigns and donations in the `fundraiser` D1 database
// (binding FUND_DB, schema in db/fund-schema.sql). Written by the Givebutter
// sync (src/fund-givebutter.js) and the Discord /fund commands
// (src/fund-discord.js); read here for the /kiosk/ page at
// GET /api/fund/campaigns.

import { wallParts } from './ics.js';
import { announceName, ensureGivebutterSchema, readAnnouncement } from './fund-givebutter.js';

// Longer than the kiosk's 30 s between polls, so every second poll costs nothing.
const CACHE_SECONDS = 45;
const RECENT_GIFTS = 6;
const TOP_DONORS = 25;

// ---------- queries shared with the Discord commands ----------

export async function getCampaign(db, guildId, name) {
  return db
    .prepare('SELECT name, goal, currency, channel_id, message_id, link FROM campaign WHERE guild_id = ? AND name = ?')
    .bind(guildId, name)
    .first();
}

export async function totals(db, guildId, name) {
  const row = await db
    .prepare('SELECT COALESCE(SUM(amount), 0) AS raised, COUNT(*) AS count FROM donation WHERE guild_id = ? AND name = ?')
    .bind(guildId, name)
    .first();
  return { raised: row.raised, count: row.count };
}

export async function recentDonations(db, guildId, name, limit) {
  const { results } = await db
    .prepare('SELECT donor, amount FROM donation WHERE guild_id = ? AND name = ? ORDER BY id DESC LIMIT ?')
    .bind(guildId, name, limit)
    .all();
  return results;
}

// ---------- GET /api/fund/campaigns ----------

export async function handleFund(request, env, ctx) {
  const cacheKey = new Request('https://fund.internal/v3/campaigns', { method: 'GET' });
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let data;
  try {
    data = env.FUND_DB ? await fromD1(env) : null;
  } catch (err) {
    console.error('fund campaigns:', err);
    return json({ ok: false, error: 'unavailable' }, 502, 'no-store');
  }
  if (!data) return json({ ok: false, error: 'not-configured' }, 503, 'no-store');

  const body = json(data, 200, `public, max-age=${CACHE_SECONDS}`);
  if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(cacheKey, body.clone()));
  else await cache.put(cacheKey, body.clone());
  return body;
}

// What the public feed and the kiosk call a donor: the first name only, never the
// full name (the privacy page promises that), or Anonymous.
export function publicDonor(donor) {
  return announceName({ donor }) || 'Anonymous';
}

// Everything the feed needs, in one trip to the database. CPU budget: the kiosk
// polls this all day on the free plan (10 ms of CPU per request), and each trip
// to D1 costs CPU whatever it asks. One query at a time, three per fund, took
// 12 ms with six funds and more with every new one; a batch is a single trip.
function feedQueries(db, year, showDonors) {
  const queries = [
    db.prepare('SELECT guild_id, name, goal, currency, link FROM campaign ORDER BY name'),
    db.prepare('SELECT guild_id, name, COALESCE(SUM(amount), 0) AS raised, COUNT(*) AS count FROM donation GROUP BY guild_id, name'),
    // Gifts counted so far this calendar year (Central time), across every fund.
    db.prepare('SELECT COALESCE(SUM(amount), 0) AS raised, COUNT(*) AS count FROM donation WHERE ts >= ?').bind(`${year}-01-01T06:00:00`),
    db.prepare("SELECT value FROM gb_state WHERE key = 'announce'"),
  ];
  if (showDonors) {
    queries.push(
      db.prepare(
        'SELECT guild_id, name, donor, amount FROM (' +
          'SELECT id, guild_id, name, donor, amount, ROW_NUMBER() OVER (PARTITION BY guild_id, name ORDER BY id DESC) AS n FROM donation' +
          ') WHERE n <= ? ORDER BY id DESC',
      ).bind(RECENT_GIFTS),
      // Biggest givers first: one row per named donor (their gifts added up), while each
      // anonymous gift stays its own row since nothing says they are the same person.
      db.prepare(
        'SELECT guild_id, name, donor, amount, gifts FROM (' +
          'SELECT *, ROW_NUMBER() OVER (PARTITION BY guild_id, name ORDER BY amount DESC, last DESC) AS n FROM (' +
          'SELECT guild_id, name, donor, SUM(amount) AS amount, COUNT(*) AS gifts, MAX(id) AS last FROM donation ' +
          "GROUP BY guild_id, name, CASE WHEN donor IS NULL OR donor = '' OR donor = 'Anonymous' THEN '#' || id ELSE donor END" +
          ')) WHERE n <= ? ORDER BY n',
      ).bind(TOP_DONORS),
    );
  }
  return queries;
}

const fundKey = (r) => `${r.guild_id}\u0000${r.name}`;

function byFund(rows) {
  const out = new Map();
  for (const r of rows) {
    const k = fundKey(r);
    if (out.has(k)) out.get(k).push(r);
    else out.set(k, [r]);
  }
  return out;
}

// Same JSON the fundbot bot served, so the page needs no change.
export async function fromD1(env) {
  const db = env.FUND_DB;
  const showDonors = String(env.SHOW_DONORS ?? 'true').toLowerCase() === 'true';
  const donateUrl = (env.DONATE_URL || '').trim() || null;
  // wallParts, not Intl: see the CPU note in src/ics.js.
  const year = wallParts(new Date(), 'America/Chicago').y;

  let answers;
  try {
    answers = await db.batch(feedQueries(db, year, showDonors));
  } catch {
    // A database made before the Givebutter tables: add them, then ask again.
    await ensureGivebutterSchema(db);
    answers = await db.batch(feedQueries(db, year, showDonors));
  }
  const [funds, sums, [yr], [announce], recent = [], top = []] = answers.map((a) => a.results);
  const sumOf = new Map(sums.map((r) => [fundKey(r), r]));
  const recentOf = byFund(recent);
  const topOf = byFund(top);

  const campaigns = funds.map((r) => {
    const { raised, count } = sumOf.get(fundKey(r)) || { raised: 0, count: 0 };
    return {
      name: r.name,
      goal: r.goal,
      raised,
      currency: r.currency,
      count,
      pct: r.goal ? raised / r.goal : 0,
      link: r.link || donateUrl,
      recent: (recentOf.get(fundKey(r)) || []).map((d) => ({ donor: publicDonor(d.donor), amount: d.amount })),
      top: (topOf.get(fundKey(r)) || []).map((d) => ({ donor: publicDonor(d.donor), amount: d.amount, gifts: d.gifts })),
    };
  });
  return {
    generated: new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00'),
    donate_url: donateUrl,
    announcement: readAnnouncement(announce?.value),
    year,
    year_raised: yr.raised,
    year_count: yr.count,
    campaigns,
  };
}

function json(obj, status, cacheControl) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': cacheControl,
      'x-robots-tag': 'noindex',
    },
  });
}
