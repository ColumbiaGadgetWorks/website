// Shop fund data: campaigns and donations in the `fundraiser` D1 database
// (binding FUND_DB, schema in db/fund-schema.sql). Written by the Givebutter
// sync (src/fund-givebutter.js) and the Discord /fund commands
// (src/fund-discord.js); read here for the /kiosk/ page at
// GET /api/fund/campaigns.

import { wallParts } from './ics.js';
import { announceName, currentAnnouncement } from './fund-givebutter.js';

const CACHE_SECONDS = 15;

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

// Biggest givers first: one row per named donor (their gifts added up), while each
// anonymous gift stays its own row since nothing says they are the same person.
export async function topDonors(db, guildId, name, limit) {
  const { results } = await db
    .prepare(
      "SELECT donor, SUM(amount) AS amount, COUNT(*) AS gifts, MAX(id) AS last FROM donation " +
        "WHERE guild_id = ? AND name = ? " +
        "GROUP BY CASE WHEN donor IS NULL OR donor = '' OR donor = 'Anonymous' THEN '#' || id ELSE donor END " +
        "ORDER BY amount DESC, last DESC LIMIT ?",
    )
    .bind(guildId, name, limit)
    .all();
  return results;
}

// Gifts counted so far this calendar year (Central time), across every fund.
export async function yearTotals(db, now = new Date()) {
  // wallParts, not Intl: the kiosk polls this every 30 s (see the CPU note in src/ics.js).
  const year = wallParts(now, 'America/Chicago').y;
  const row = await db
    .prepare("SELECT COALESCE(SUM(amount), 0) AS raised, COUNT(*) AS count FROM donation WHERE ts >= ?")
    .bind(`${year}-01-01T06:00:00`)
    .first();
  return { year, raised: row.raised, count: row.count };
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

// Same JSON the fundbot bot served, so the page needs no change.
async function fromD1(env) {
  const db = env.FUND_DB;
  const showDonors = String(env.SHOW_DONORS ?? 'true').toLowerCase() === 'true';
  const donateUrl = (env.DONATE_URL || '').trim() || null;
  const { results: rows } = await db
    .prepare('SELECT guild_id, name, goal, currency, link FROM campaign ORDER BY name')
    .all();

  const yr = await yearTotals(db);
  const campaigns = [];
  for (const r of rows) {
    const { raised, count } = await totals(db, r.guild_id, r.name);
    const recent = showDonors
      ? (await recentDonations(db, r.guild_id, r.name, 6)).map((d) => ({ donor: publicDonor(d.donor), amount: d.amount }))
      : [];
    const top = showDonors
      ? (await topDonors(db, r.guild_id, r.name, 25)).map((d) => ({ donor: publicDonor(d.donor), amount: d.amount, gifts: d.gifts }))
      : [];
    campaigns.push({
      name: r.name,
      goal: r.goal,
      raised,
      currency: r.currency,
      count,
      pct: r.goal ? raised / r.goal : 0,
      link: r.link || donateUrl,
      recent,
      top,
    });
  }
  return {
    generated: new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00'),
    donate_url: donateUrl,
    announcement: await currentAnnouncement(db),
    year: yr.year,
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
