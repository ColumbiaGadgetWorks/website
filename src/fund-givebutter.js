// Givebutter donations counted toward shop fund goals.
//
// Funds follow Givebutter: every Givebutter Fund gets a goal row (no goal until
// /fund goal sets one), and gifts to the donation campaign with no fund count
// toward "General". Every five minutes the cron trigger reads recent
// transactions from the Givebutter API and records each successful gift as a
// donation row, keyed by the Givebutter transaction id so a gift is never
// counted twice. Refunded or failed gifts are taken back out.
//
// Bindings:
//   FUND_DB             D1 database (db/fund-schema.sql)
//   GIVEBUTTER_API_KEY  secret, Givebutter dashboard > Settings > Integrations > API
//   DISCORD_GUILD_ID    server the funds belong to
//   DONATE_URL          givebutter.com/<code> names the General campaign
//   GIVEBUTTER_SYNC     "on" records gifts. Anything else (the default) is a dry
//                       run: the cron does nothing and /fund sync only previews.

import { sha1 } from './hash.js';

const API = 'https://api.givebutter.com/v1';
const COUNTED = new Set(['succeeded', 'completed', 'paid']);
// A routine run re-reads the last few days so refunds and edits are picked up.
const OVERLAP_MS = 3 * 24 * 60 * 60 * 1000;
const ROUTINE_PAGES = 5;
const FULL_PAGES = 40;

export function givebutterConfigured(env) {
  return Boolean(String(env.GIVEBUTTER_API_KEY || '').trim());
}

export function givebutterLive(env) {
  return String(env.GIVEBUTTER_SYNC || '').trim().toLowerCase() === 'on';
}

// ---------- schema ----------

// Adds the Givebutter columns and tables to a database created before them.
// Same rule as the old bot: check PRAGMA table_info, add, never drop or recreate.
let schemaReady = false;

export async function ensureGivebutterSchema(db) {
  if (schemaReady) return;
  const columns = async (table) =>
    new Set((await db.prepare(`PRAGMA table_info(${table})`).all()).results.map((r) => r.name));
  const campaign = await columns('campaign');
  const donation = await columns('donation');
  const statements = [];
  if (!campaign.has('gb_fund')) statements.push('ALTER TABLE campaign ADD COLUMN gb_fund TEXT');
  if (!campaign.has('gb_campaign')) statements.push('ALTER TABLE campaign ADD COLUMN gb_campaign TEXT');
  if (!campaign.has('gb_keywords')) statements.push('ALTER TABLE campaign ADD COLUMN gb_keywords TEXT');
  if (!donation.has('external_id')) statements.push('ALTER TABLE donation ADD COLUMN external_id TEXT');
  statements.push('CREATE UNIQUE INDEX IF NOT EXISTS donation_by_external ON donation (external_id)');
  statements.push(
    'CREATE TABLE IF NOT EXISTS gb_review (external_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, ' +
      "guess TEXT, amount REAL NOT NULL, donor TEXT, note TEXT, ts TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open')",
  );
  statements.push('CREATE TABLE IF NOT EXISTS gb_state (key TEXT PRIMARY KEY, value TEXT)');
  for (const sql of statements) await db.prepare(sql).run();
  schemaReady = true;
}

// ---------- Givebutter API ----------

export class GivebutterError extends Error {
  constructor(status) {
    super(`givebutter ${status}`);
    this.status = status;
  }
}

async function gbText(env, path) {
  const res = await fetch(API + path, {
    headers: {
      authorization: `Bearer ${String(env.GIVEBUTTER_API_KEY).trim()}`,
      accept: 'application/json',
    },
  });
  if (!res.ok) throw new GivebutterError(res.status);
  return res.text();
}

const gb = async (env, path) => JSON.parse(await gbText(env, path));

export async function fetchTransaction(env, id) {
  const data = await gb(env, `/transactions/${encodeURIComponent(id)}`);
  return data && data.data && typeof data.data === 'object' ? data.data : data;
}

const when = (t) => Date.parse(t.transacted_at || t.created_at || '') || 0;

const FIRST_PAGE = '/transactions?page=1';
const rowsOf = (page) => (Array.isArray(page.data) ? page.data : []);
const oldestFirst = (list) => list.length > 1 && when(list[0]) < when(list[list.length - 1]);

// Pages of transactions, newest first, whichever order the API lists them in.
async function* newestFirst(env, first, maxPages) {
  const list = rowsOf(first);
  const lastPage = Number(first.meta?.last_page) || 0;
  const ascending = oldestFirst(list);

  if (ascending && lastPage > 1) {
    for (let p = lastPage, n = 0; p >= 1 && n < maxPages; p--, n++) {
      const rows = p === 1 ? list : (await gb(env, `/transactions?page=${p}`)).data || [];
      yield [...rows].sort((a, b) => when(b) - when(a));
    }
    return;
  }
  yield [...list].sort((a, b) => when(b) - when(a));
  let next = first.links?.next;
  for (let p = 2; next && p <= maxPages; p++) {
    const data = await gb(env, `/transactions?page=${p}`);
    yield [...(data.data || [])].sort((a, b) => when(b) - when(a));
    next = data.links?.next;
  }
}

// ---------- reading a transaction ----------

const lower = (v) => (v === null || v === undefined || v === '' ? null : String(v).trim().toLowerCase());
const num = (v) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v));

export function readTransaction(t) {
  const fieldText = (t.custom_fields || []).map((f) => (f && typeof f.value === 'string' ? f.value : ''));
  const shown = String(t.giving_space?.name || '').trim().slice(0, 100) || null;
  const askedAnonymous = [t.is_anonymous, t.anonymous, t.giving_space?.is_anonymous, t.giving_space?.anonymous].some(
    (v) => v === true || v === 1 || v === '1' || v === 'true',
  );
  return {
    id: String(t.id),
    status: lower(t.status) || '',
    // The gift itself: not ticket or item sales, not the fee a donor chose to cover.
    amount: num(t.donated) ?? num(t.amount) ?? 0,
    // The name Givebutter shows publicly, and never a name when the gift is flagged anonymous.
    donor: askedAnonymous && !/^anonymous\b/i.test(shown || '') ? null : shown,
    anonymous: askedAnonymous || !shown || /^anonymous\b/i.test(shown),
    ts: t.transacted_at || t.created_at || new Date().toISOString(),
    funds: [t.fund_code, t.fund_id, t.fund?.code, t.fund?.id].map(lower).filter(Boolean),
    campaigns: [t.campaign_code, t.campaign_id].map(lower).filter(Boolean),
    note: [t.giving_space?.message, t.dedication?.name, ...fieldText]
      .filter((s) => typeof s === 'string' && s.trim())
      .join(' · ')
      .slice(0, 500),
  };
}

const MAPPINGS_SQL =
  'SELECT guild_id, name, currency, gb_fund, gb_campaign, gb_keywords FROM campaign ' +
  'WHERE gb_fund IS NOT NULL OR gb_campaign IS NOT NULL OR gb_keywords IS NOT NULL';

function readMappings(rows) {
  return rows.map((r) => ({
    guild_id: r.guild_id,
    name: r.name,
    currency: r.currency || '$',
    fund: lower(r.gb_fund),
    campaign: lower(r.gb_campaign),
    keywords: String(r.gb_keywords || '')
      .split(',')
      .map((k) => k.trim().toLowerCase())
      .filter((k) => k.length >= 3),
  }));
}

// The /fund campaign a gift counts toward. A mapping matches when every code it
// sets matches; a fund beats a campaign-only catch-all (General).
export function matchMapping(tx, mappings) {
  let best = null;
  let bestScore = 0;
  for (const m of mappings) {
    if (!m.fund && !m.campaign) continue;
    if (m.fund && !tx.funds.includes(m.fund)) continue;
    if (m.campaign && !tx.campaigns.includes(m.campaign)) continue;
    const score = (m.fund ? 2 : 0) + (m.campaign ? 1 : 0);
    if (score > bestScore) {
      best = m;
      bestScore = score;
    }
  }
  return best;
}

export function keywordGuess(tx, mappings) {
  const text = tx.note.toLowerCase();
  if (!text) return null;
  return mappings.find((m) => m.keywords.some((k) => text.includes(k))) || null;
}

// ---------- big-gift announcements ----------

// What the kiosk and Discord call the donor: first name only, or nobody when
// the donor chose to give anonymously.
export function announceName(tx) {
  if (tx.anonymous || !tx.donor) return null;
  const first = tx.donor.split(/\s+/)[0].replace(/[^\p{L}\p{M}'.-]/gu, '');
  return first || null;
}

export const ANNOUNCE_SECONDS = 300;
const FRESH_MS = 60 * 60 * 1000; // never announce a gift older than this (late sync, history import)

// Of the gifts a sync just counted, the ones worth announcing (newest last).
// The kiosk banner and confetti use FUND_ANNOUNCE_MIN (default 5); the Discord
// thank-you uses FUND_DISCORD_MIN (default 20): pass where = 'discord'.
export function announceable(env, added, where = 'kiosk') {
  const min = where === 'discord'
    ? Number(env.FUND_DISCORD_MIN ?? 20)
    : Number(env.FUND_ANNOUNCE_MIN ?? 5);
  return added
    .filter((t) => t.amount >= min && Date.now() - Date.parse(t.ts) < FRESH_MS)
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

// The newest announcement still inside its window, from its saved row, for
// /api/fund/campaigns.
export function readAnnouncement(raw) {
  try {
    if (!raw) return null;
    const a = JSON.parse(raw);
    const left = ANNOUNCE_SECONDS - Math.floor((Date.now() - a.at) / 1000);
    return left > 0 ? { id: a.id, who: a.who, amount: a.amount, campaign: a.campaign, currency: a.currency, seconds_left: left } : null;
  } catch {
    return null;
  }
}

export async function saveAnnouncement(db, tx) {
  await setState(
    db,
    'announce',
    JSON.stringify({ id: tx.id, who: announceName(tx), amount: tx.amount, campaign: tx.name, currency: tx.currency || '$', at: Date.now() }),
  );
}

// ---------- funds follow Givebutter ----------

const campaignCodeOf = (env) => {
  const m = String(env.DONATE_URL || '').match(/givebutter\.com\/([A-Za-z0-9_-]+)\/?(?:[?#].*)?$/);
  return m ? m[1] : null;
};

// Every fund on Givebutter, or [] when the API says otherwise (fails safe).
async function listFunds(env) {
  const out = [];
  try {
    for (let page = 1; page <= 5; page++) {
      const res = await gb(env, `/funds?page=${page}`);
      const list = Array.isArray(res) ? res : Array.isArray(res.data) ? res.data : [];
      out.push(...list);
      if (Array.isArray(res) || page >= (Number(res.meta?.last_page) || 1)) break;
    }
  } catch (err) {
    console.error('givebutter funds:', err.message);
    listFunds.error = err.message;
    return [];
  }
  listFunds.error = null;
  listFunds.count = out.length;
  return out.filter((f) => f && (f.code || f.id) && String(f.name || '').trim());
}

// Makes sure every Givebutter fund has a goal row (no goal, "raised so far")
// and that gifts to the donation campaign with no fund land in "General".
// New rows are also pushed onto `mappings` so the same run counts their gifts.
// With apply=false nothing is written but the mappings are still added.
async function ensureFunds(env, db, mappings, apply) {
  const guild = String(env.DISCORD_GUILD_ID || '').trim();
  ensureFunds.note = null;
  if (!guild) {
    ensureFunds.note = 'DISCORD_GUILD_ID is not set on the Worker, so no funds were created.';
    return [];
  }
  const created = [];
  const add = async (name, fund, campaign) => {
    created.push(name);
    mappings.push({ guild_id: guild, name, currency: '$', fund: lower(fund), campaign: lower(campaign), keywords: [] });
    if (!apply) return;
    await db
      .prepare('INSERT OR IGNORE INTO campaign (guild_id, name, goal, gb_fund, gb_campaign) VALUES (?, ?, 0, ?, ?)')
      .bind(guild, name, fund || null, campaign || null)
      .run();
    // A goal someone already made by hand under that name just gets linked.
    await db
      .prepare('UPDATE campaign SET gb_fund = COALESCE(gb_fund, ?), gb_campaign = COALESCE(gb_campaign, ?) WHERE guild_id = ? AND name = ?')
      .bind(fund || null, campaign || null, guild, name)
      .run();
  };
  for (const f of await listFunds(env)) {
    const keys = [f.code, f.id].map(lower).filter(Boolean);
    if (mappings.some((m) => m.fund && keys.includes(m.fund))) continue;
    await add(String(f.name).trim().slice(0, 80), f.code || f.id, null);
  }
  if (listFunds.error) ensureFunds.note = `Could not read the fund list from Givebutter (${listFunds.error}).`;
  else if (!listFunds.count) ensureFunds.note = 'Givebutter returned no funds.';
  const code = campaignCodeOf(env);
  if (code && !mappings.some((m) => !m.fund && m.campaign === lower(code))) await add('General', null, code);
  return created;
}

// ---------- the sync ----------

const setStateQuery = (db, key, value) =>
  db
    .prepare('INSERT INTO gb_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, value);

const setState = (db, key, value) => setStateQuery(db, key, value).run();

// What Givebutter's first page said last time, or null.
async function lastPageHash(db) {
  try {
    return (await db.prepare("SELECT value FROM gb_state WHERE key = 'last_page'").first())?.value ?? null;
  } catch {
    return null; // no such table yet: readSyncState makes it
  }
}

// What a sync compares Givebutter with, in one trip to the database: every trip
// costs CPU, and the cron has 10 ms of it on the free plan. gb_state is the last
// thing ensureGivebutterSchema makes, so when this works the schema is complete
// and its checks (five more trips) are not needed.
async function readSyncState(db) {
  const read = () =>
    db.batch([
      db.prepare(MAPPINGS_SQL),
      db.prepare('SELECT id, guild_id, name, amount, donor, external_id FROM donation WHERE external_id IS NOT NULL'),
      db.prepare('SELECT external_id, status FROM gb_review'),
      db.prepare("SELECT value FROM gb_state WHERE key = 'last_sync'"),
    ]);
  let answers;
  try {
    answers = await read();
  } catch {
    await ensureGivebutterSchema(db);
    answers = await read();
  }
  const [mappings, donations, reviews, [lastSync]] = answers.map((a) => a.results);
  return {
    mappings: readMappings(mappings),
    counted: new Map(donations.map((r) => [r.external_id, r])),
    reviewed: new Map(reviews.map((r) => [r.external_id, r.status])),
    lastSync: lastSync?.value ?? null,
  };
}

// Reads Givebutter and brings the donation table in line with it. With
// apply=false nothing is written and the result says what would have changed.
// `full` re-reads up to FULL_PAGES pages instead of just the last few days, for
// importing gifts made before a mapping existed.
//
// `quick` stops as soon as Givebutter's first page (the newest gifts) says what
// it said last time, which is nearly every run, and reads the fund list only when
// a gift names a fund not seen before. The hourly run is never quick, so a change
// further back, or a new fund with no gifts, is picked up within the hour.
//
// `id` counts that one gift only, read back from Givebutter by its id: what
// Dolibarr asks for as soon as Givebutter reports a payment (handleGiftNotice).
export async function syncGivebutter(env, { apply, full = false, quick = false, id = null } = {}) {
  const db = env.FUND_DB;
  const result = { apply, full, created: [], added: [], moved: [], removed: [], review: [], scanned: 0, touched: [] };

  let first, hash;
  if (id) {
    first = { data: [await fetchTransaction(env, id)] };
  } else {
    const [text, before] = await Promise.all([gbText(env, FIRST_PAGE), quick ? lastPageHash(db) : null]);
    hash = await sha1(text);
    if (quick && before === hash) return { ...result, unchanged: true };
    first = JSON.parse(text);
  }

  const { mappings, counted, reviewed, lastSync } = await readSyncState(db);
  const known = new Set(mappings.map((m) => m.fund));
  const newFund = rowsOf(first).some((t) => {
    const { funds } = readTransaction(t);
    return funds.length && !funds.some((f) => known.has(f));
  });
  if ((!quick && !id) || newFund || !mappings.length) {
    result.created = await ensureFunds(env, db, mappings, apply);
    result.fundsNote = ensureFunds.note;
  }
  if (!mappings.length) return { ...result, empty: true };

  const lastRun = full ? null : lastSync;
  const cutoff = lastRun ? Date.parse(lastRun) - OVERLAP_MS : 0;
  const started = new Date().toISOString();
  const touched = new Map();
  const touch = (guildId, name) => touched.set(`${guildId}\u0000${name}`, { guild_id: guildId, name });

  for await (const page of newestFirst(env, first, lastRun ? ROUTINE_PAGES : FULL_PAGES)) {
    for (const raw of page) {
      result.scanned++;
      const tx = readTransaction(raw);
      const existing = counted.get(tx.id);
      const status = reviewed.get(tx.id);

      if (!COUNTED.has(tx.status) || !(tx.amount > 0)) {
        if (existing) {
          result.removed.push({ ...tx, name: existing.name });
          touch(existing.guild_id, existing.name);
          if (apply) await db.prepare('DELETE FROM donation WHERE id = ?').bind(existing.id).run();
        }
        continue;
      }
      // Someone assigned or dismissed it by hand: leave their decision alone.
      if (status === 'assigned' || status === 'dismissed') continue;

      const m = matchMapping(tx, mappings);
      if (m) {
        if (!existing) {
          result.added.push({ ...tx, name: m.name, currency: m.currency });
          touch(m.guild_id, m.name);
          if (apply) {
            await db
              .prepare('INSERT INTO donation (guild_id, name, amount, donor, ts, external_id) VALUES (?, ?, ?, ?, ?, ?)')
              .bind(m.guild_id, m.name, tx.amount, tx.donor, tx.ts, tx.id)
              .run();
          }
        } else if (existing.name !== m.name || existing.guild_id !== m.guild_id || existing.amount !== tx.amount || existing.donor !== tx.donor) {
          result.moved.push({ ...tx, name: m.name, from: existing.name });
          touch(existing.guild_id, existing.name);
          touch(m.guild_id, m.name);
          if (apply) {
            await db
              .prepare('UPDATE donation SET guild_id = ?, name = ?, amount = ?, donor = ? WHERE id = ?')
              .bind(m.guild_id, m.name, tx.amount, tx.donor, existing.id)
              .run();
          }
        }
        if (status === 'open' && apply) await db.prepare('DELETE FROM gb_review WHERE external_id = ?').bind(tx.id).run();
        continue;
      }

      if (!existing && !status) {
        const guess = keywordGuess(tx, mappings);
        if (guess) {
          result.review.push({ ...tx, name: guess.name });
          if (apply) {
            await db
              .prepare('INSERT OR IGNORE INTO gb_review (external_id, guild_id, guess, amount, donor, note, ts) VALUES (?, ?, ?, ?, ?, ?, ?)')
              .bind(tx.id, guess.guild_id, guess.name, tx.amount, tx.donor, tx.note, tx.ts)
              .run();
          }
        }
      }
    }
    const oldest = Math.min(...page.map(when));
    if (cutoff && page.length && oldest < cutoff) break;
  }

  if (apply && !id) {
    // Listed oldest first over several pages, the first page is not where a new
    // gift shows up, so its hash must not stand for "nothing new".
    const usable = !oldestFirst(rowsOf(first)) || !(Number(first.meta?.last_page) > 1);
    await db.batch([setStateQuery(db, 'last_sync', started), setStateQuery(db, 'last_page', usable ? hash : '')]);
  }
  result.touched = [...touched.values()];
  return result;
}

// Records one Givebutter gift toward a campaign by hand, from the review list
// or by transaction id for a gift that was never picked up.
export async function assignTransaction(env, guildId, txId, name) {
  const db = env.FUND_DB;
  await ensureGivebutterSchema(db);
  let tx;
  const queued = await db.prepare('SELECT * FROM gb_review WHERE external_id = ?').bind(txId).first();
  if (queued) {
    tx = { id: txId, amount: queued.amount, donor: queued.donor, ts: queued.ts, status: 'succeeded' };
  } else {
    if (!givebutterConfigured(env)) return { error: 'no-key' };
    try {
      tx = readTransaction(await fetchTransaction(env, txId));
    } catch (err) {
      if (err instanceof GivebutterError && err.status === 404) return { error: 'not-found' };
      throw err;
    }
    if (!COUNTED.has(tx.status) || !(tx.amount > 0)) return { error: 'not-paid', tx };
  }
  const before = await db.prepare('SELECT guild_id, name FROM donation WHERE external_id = ?').bind(txId).first();
  await db
    .prepare(
      'INSERT INTO donation (guild_id, name, amount, donor, ts, external_id) VALUES (?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(external_id) DO UPDATE SET guild_id = excluded.guild_id, name = excluded.name',
    )
    .bind(guildId, name, tx.amount, tx.donor, tx.ts, txId)
    .run();
  await setReview(db, guildId, txId, 'assigned', tx);
  return { tx, before };
}

// Marks a gift as handled so the sync never counts it again, whether it was
// waiting for review or had already been counted.
export async function setReview(db, guildId, txId, status, tx = {}) {
  await ensureGivebutterSchema(db);
  await db
    .prepare(
      'INSERT INTO gb_review (external_id, guild_id, amount, donor, ts, status) VALUES (?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(external_id) DO UPDATE SET status = excluded.status',
    )
    .bind(txId, guildId, tx.amount ?? 0, tx.donor ?? null, tx.ts ?? new Date().toISOString(), status)
    .run();
}
