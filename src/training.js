// Tool training, mounted by src/index.js (Cloudflare Worker).
//
// Dolibarr (the onboarding module, github.com/ColumbiaGadgetWorks/dolibarr-onboarding)
// holds the tools, trainers, bookings and training records. The Worker keeps its
// own copy of the public part, so the website keeps working while Dolibarr is down:
//
//   training:catalog   tools, prices, trainers' first names, weekly times, closed days.
//                      Dolibarr pushes it on every change (POST /api/training/sync);
//                      the cron pulls it every 15 minutes in case a push was lost.
//   tl:<hash>          the masked answer of "What am I trained on?" per person, keyed
//                      by an HMAC of the email (never the email), pushed by Dolibarr
//                      whenever a training is recorded. Used only when Dolibarr is down.
//
// Routes:
//   GET  /api/training/catalog        the copy above
//   GET  /api/training/dates?tool=ID  open training nights to request (Thursdays; a minute of edge cache)
//   POST /api/training/trainee        {email, cf-turnstile-response} -> member/non-member/new,
//                                     what is left to sign, and a session for the next calls
//   POST /api/training/new            {session, firstname, lastname, discord, notify_*}
//   POST /api/training/signlink       {session}  emails the signing link
//   POST /api/training/book           {session, tool, start, pay} -> ref, key, amount: a request for
//                                     a training night, paid by pay = tab, venmo or givebutter. The
//                                     tab needs a browser its member set up; without one: 'device'
//   POST /api/training/tabcode        {session}  emails the member a code to set this browser up
//   POST /api/training/tabverify      {session, ticket, code}  checks it and remembers the browser in
//                                     a cookie, as the tab's own pages do (src/tab.js)
//   POST /api/training/status         {ref, key}  has the payment arrived
//   POST /api/training/trainer        {email, cf-turnstile-response}  "I'm a trainer: train someone
//                                     now": Dolibarr emails a trainer their link (same answer for anyone)
//   POST /api/training/spot           {ref, key}  an on-the-spot request the trainee said yes to:
//                                     what is left to sign, and what to pay
//   POST /api/training/spottab        {ref, key}  pay it from the member tab
//   POST /api/training/spotnew        {ref, key, firstname, lastname, …}  its trainee is new to us
//   POST /api/training/notify         {email, cf-turnstile-response}  "tell me when booking is back"
//   POST /api/training/lookup         {email, cf-turnstile-response}  masked email and name, tools
//   GET  /api/training/class?c=CODE   what a group class code is for
//   POST /api/training/class          {code, email, firstname, lastname, session | cf-turnstile-response}
//   POST /api/training/sync           Dolibarr's push, header X-Onboarding-Key = DOLIBARR_API_KEY
//   GET/POST /training/link/?…        the buttons in training emails, shown inside the site
//
// Anyone can type any email, so the first call of each flow is behind Turnstile and a
// per-IP limit, and the answer about a person is only what the page needs.

import { verifyTurnstile } from './turnstile.js';
import { dolibarr, joinConfigured, USER_AGENT } from './join.js';
import { localDay, occurrences } from './calendar.js';
import { CHECKS_PER_HOUR, CODES_PER_HOUR, TICKET_RE, TOKEN_RE, deviceLabel, limited, readCookie, setCookie } from './tab.js';

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const SESSION_SECONDS = 2 * 3600;
const CATALOG_KEY = 'training:catalog';
const DOWN_KEY = 'training:down-since';
const NOTIFY_PREFIX = 'tn:';

const json = (body, status = 200, cache = 'no-store') => Response.json(body, { status, headers: { 'cache-control': cache } });
const fail = (error, status) => json({ ok: false, error }, status);
const str = (v, max) => (v === null || v === undefined ? '' : String(v)).trim().slice(0, max);
const ipOf = (request) => request.headers.get('CF-Connecting-IP') || '';

async function readJson(request, max = 400000) {
  try {
    const text = await request.text();
    if (text.length > max) return null;
    const data = JSON.parse(text);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

// A session ties the later calls of one booking (or class sign-in) to the email
// that passed Turnstile, without asking for Turnstile on every click.
async function makeSession(env, email) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const b64 = btoa(email).replace(/=+$/, '');
  return `${b64}.${exp}.${await hmacHex(env.DOLIBARR_API_KEY, `training:${email}:${exp}`)}`;
}

async function readSession(env, session) {
  const [b64, exp, sig] = String(session || '').split('.');
  if (!b64 || !exp || !sig || Number(exp) < Date.now() / 1000) return '';
  let email;
  try { email = atob(b64); } catch { return ''; }
  return timingSafeEqual(sig, await hmacHex(env.DOLIBARR_API_KEY, `training:${email}:${exp}`)) ? email : '';
}

async function isRateLimited(env, ip, prefix, limit) {
  if (!env.SUBSCRIBERS || !ip) return false;
  const key = `${prefix}:${ip}`;
  const n = parseInt((await env.SUBSCRIBERS.get(key)) || '0', 10);
  if (n >= limit) return true;
  await env.SUBSCRIBERS.put(key, String(n + 1), { expirationTtl: 3600 });
  return false;
}

// Dolibarr unreachable, or answering with an error of its own making.
const isDown = (r) => r.status >= 500 || r.data?.error === 'unreachable' || r.data?.error === 'bad-answer';

function relay(r) {
  if (isDown(r)) return fail('unavailable', 503);
  return json(r.data, r.status);
}

// ---------------------------------------------------------------- routes

export async function handleTraining(request, env, ctx, pathname) {
  const route = pathname.replace(/^\/api\/training\//, '');
  if (route === 'sync') return handleSync(request, env);
  if (route === 'catalog') {
    if (request.method !== 'GET') return new Response('GET only', { status: 405 });
    return json(await catalog(env), 200, 'public, max-age=60');
  }
  if (route === 'lookup') {
    if (request.method !== 'POST') return new Response('POST only', { status: 405 });
    const data = await readJson(request, 5000);
    return data ? handleLookup(request, env, data, ipOf(request)) : fail('invalid', 400);
  }
  if (!joinConfigured(env)) return fail('config', 503);
  if (route === 'dates') return handleDates(request, env, ctx);
  if (route === 'class' && request.method === 'GET') {
    const code = str(new URL(request.url).searchParams.get('c'), 20);
    if (!code) return fail('closed', 404);
    if (await isRateLimited(env, ipOf(request), 'rlc', 60)) return fail('slow', 429);
    return relay(await dolibarr(env, 'classinfo', { code }));
  }
  if (request.method !== 'POST') return new Response('POST only', { status: 405 });
  const data = await readJson(request, 5000);
  if (!data) return fail('invalid', 400);
  const ip = ipOf(request);

  if (route === 'trainee') {
    const email = str(data.email, 200).toLowerCase();
    if (!EMAIL_RE.test(email)) return fail('invalid', 400);
    const ts = await verifyTurnstile(request, env, data['cf-turnstile-response'], 'training-book');
    if (!ts.ok) return fail('captcha', 400);
    if (await isRateLimited(env, ip, 'rlb', 20)) return fail('slow', 429);
    const r = await dolibarr(env, 'trainee', { email });
    if (isDown(r)) return fail('unavailable', 503);
    if (!r.data?.ok) return json(r.data, r.status);
    return json({ ok: true, kind: r.data.kind, needs: r.data.needs || [], session: await makeSession(env, email) });
  }
  if (['new', 'signlink', 'book', 'tabcode', 'tabverify'].includes(route)) {
    const email = await readSession(env, data.session);
    if (!email) return fail('session', 401);
    if (route === 'new') {
      return relay(await dolibarr(env, 'traineenew', {
        email, ip,
        firstname: str(data.firstname, 50), lastname: str(data.lastname, 50), discord: str(data.discord, 100),
        notify_events: Boolean(data.notify_events), notify_news: Boolean(data.notify_news),
      }));
    }
    if (route === 'signlink') {
      if (await isRateLimited(env, ip, 'rls', 10)) return fail('slow', 429);
      return relay(await dolibarr(env, 'signlink', { email }));
    }
    // The cookie that pays from a tab must not work for a page on another site.
    const origin = request.headers.get('origin');
    const foreign = Boolean(origin) && origin !== new URL(request.url).origin;
    if (route === 'tabcode') {
      if (foreign) return fail('invalid', 403);
      if (await limited(env, `rltc:${ip}`, CODES_PER_HOUR)) return fail('slow', 429);
      const r = await dolibarr(env, 'tabcode', { email, ip });
      if (isDown(r) || !TICKET_RE.test(r.data?.ticket || '')) return fail('unavailable', 503);
      return json({ ok: true, ticket: r.data.ticket });
    }
    if (route === 'tabverify') {
      if (foreign) return fail('invalid', 403);
      const ticket = str(data.ticket, 48);
      if (!TICKET_RE.test(ticket)) return fail('code', 400);
      if (await limited(env, `rltv:${ip}`, CHECKS_PER_HOUR)) return fail('slow', 429);
      const r = await dolibarr(env, 'tabverify', { ticket, code: str(data.code, 12), label: `${deviceLabel(request.headers.get('user-agent'))} (training)` });
      if (isDown(r)) return fail('unavailable', 503);
      if (!r.data?.ok || !TOKEN_RE.test(r.data.token || '')) return fail('code', 400);
      const res = json({ ok: true });
      res.headers.append('set-cookie', setCookie(r.data.token));
      return res;
    }
    const pay = ['tab', 'venmo', 'givebutter'].includes(data.pay) ? data.pay : 'givebutter';
    if (pay === 'tab' && foreign) return fail('invalid', 403);
    return relay(await dolibarr(env, 'book', {
      email, ip, tool: str(data.tool, 64), slot: 0, start: str(data.start, 40), pay,
      ...(pay === 'tab' ? { tab_token: readCookie(request) } : {}),
    }));
  }
  if (route === 'status') return relay(await dolibarr(env, 'bookingstatus', { ref: str(data.ref, 20), key: str(data.key, 64) }));
  if (route === 'trainer') {
    const email = str(data.email, 200).toLowerCase();
    if (!EMAIL_RE.test(email)) return fail('invalid', 400);
    const ts = await verifyTurnstile(request, env, data['cf-turnstile-response'], 'training-trainer');
    if (!ts.ok) return fail('captcha', 400);
    if (await isRateLimited(env, ip, 'rlr', 10)) return fail('slow', 429);
    return relay(await dolibarr(env, 'spotstart', { email }));
  }
  if (route === 'spot') return relay(await dolibarr(env, 'spotinfo', { ref: str(data.ref, 20), key: str(data.key, 64) }));
  if (route === 'spottab') return relay(await dolibarr(env, 'spottab', { ref: str(data.ref, 20), key: str(data.key, 64) }));
  if (route === 'spotnew') {
    return relay(await dolibarr(env, 'spotnew', {
      ref: str(data.ref, 20), key: str(data.key, 64), ip,
      firstname: str(data.firstname, 50), lastname: str(data.lastname, 50), discord: str(data.discord, 100),
      notify_events: Boolean(data.notify_events), notify_news: Boolean(data.notify_news),
    }));
  }
  if (route === 'notify') {
    const email = str(data.email, 200).toLowerCase();
    if (!EMAIL_RE.test(email)) return fail('invalid', 400);
    const ts = await verifyTurnstile(request, env, data['cf-turnstile-response'], 'training-book');
    if (!ts.ok) return fail('captcha', 400);
    if (await isRateLimited(env, ip, 'rln', 5)) return fail('slow', 429);
    if (env.SUBSCRIBERS) await env.SUBSCRIBERS.put(NOTIFY_PREFIX + email, '1', { expirationTtl: 48 * 3600 });
    return json({ ok: true });
  }
  if (route === 'class') {
    const code = str(data.code, 20);
    let email = await readSession(env, data.session);
    if (!email) {
      email = str(data.email, 200).toLowerCase();
      if (!EMAIL_RE.test(email)) return fail('invalid', 400);
      const ts = await verifyTurnstile(request, env, data['cf-turnstile-response'], 'training-class');
      if (!ts.ok) return fail('captcha', 400);
      if (await isRateLimited(env, ip, 'rlk', 30)) return fail('slow', 429);
    }
    const r = await dolibarr(env, 'classjoin', { code, email, ip, firstname: str(data.firstname, 50), lastname: str(data.lastname, 50) });
    if (isDown(r)) return fail('unavailable', 503);
    if (!r.data?.ok) return json(r.data, r.status);
    return json({ ...r.data, session: await makeSession(env, email) });
  }
  return new Response('Not found', { status: 404 });
}

async function handleDates(request, env, ctx) {
  const tool = str(new URL(request.url).searchParams.get('tool'), 64);
  const cacheKey = new Request(`https://training.internal/dates?tool=${encodeURIComponent(tool)}`);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;
  const r = await dolibarr(env, 'dates', { tool });
  if (isDown(r)) return fail('unavailable', 503);
  const res = json(r.data, r.status, r.data?.ok ? 'public, max-age=60' : 'no-store');
  if (r.data?.ok) ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}

// Dolibarr first; while it is down, the masked copy it pushed earlier.
async function handleLookup(request, env, data, ip) {
  const email = str(data.email, 200).toLowerCase();
  if (!EMAIL_RE.test(email)) return fail('invalid', 400);
  const ts = await verifyTurnstile(request, env, data['cf-turnstile-response'], 'training');
  if (!ts.ok) return fail('captcha', 400);
  if (await isRateLimited(env, ip, 'rlt', 20)) return fail('slow', 429);
  const pick = (d) => ({
    ok: true,
    found: Boolean(d.found),
    email: str(d.email, 200),
    name: str(d.name, 200),
    trainings: (Array.isArray(d.trainings) ? d.trainings : []).map((t) => ({ tool: str(t.tool, 150), zone: str(t.zone, 100), date: str(t.date, 10) })),
  });
  if (joinConfigured(env)) {
    const r = await dolibarr(env, 'lookup', { email });
    if (r.data?.ok) return json(pick(r.data));
    if (!isDown(r)) return json(r.data, r.status);
  }
  if (env.SUBSCRIBERS && env.DOLIBARR_API_KEY) {
    const saved = await env.SUBSCRIBERS.get(`tl:${await hmacHex(env.DOLIBARR_API_KEY, `lookup:${email}`)}`, { type: 'json' }).catch(() => null);
    return json({ ...pick(saved || {}), offline: true });
  }
  return fail('unavailable', 503);
}

// ---------------------------------------------------------------- email buttons

// GET/POST /training/link/?b=…&w=…&k=…  The buttons in training emails. The
// signed query and any form fields go to Dolibarr's public/booking.php with the
// website key; Dolibarr answers with a title and the page body, shown here inside
// the site's own page (content/training-link.md). Dolibarr's address never shows.
export function handleTrainingLink(request, env) {
  return proxyLinkPage(request, env, { file: 'booking.php', shell: '/training/link/', marker: 'TRAINING_LINK', title: 'Training booking' });
}

// Shared by the training and member-vote email buttons: send the signed query
// and any form fields to Dolibarr's public FILE with the website key, and put
// the title and body it answers with into the site's page at SHELL, in place
// of MARKER_TITLE and MARKER_BODY.
export async function proxyLinkPage(request, env, { file, shell, marker, title: fallback }) {
  if (request.method !== 'GET' && request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const url = new URL(request.url);
  let title = fallback;
  let html = '<p>Our records system is not answering right now, so this link cannot be opened. Nothing has changed. Please try the link again in a few minutes.</p>';
  let status = 503;
  if (joinConfigured(env)) {
    const init = { method: request.method, headers: { 'X-Onboarding-Key': env.DOLIBARR_API_KEY, 'user-agent': USER_AGENT } };
    if (request.method === 'POST') {
      const body = (await request.text()).slice(0, 20000);
      init.headers['content-type'] = 'application/x-www-form-urlencoded';
      init.body = body;
    }
    try {
      const r = await fetch(`${env.DOLIBARR_URL.replace(/\/+$/, '')}/custom/onboarding/public/${file}${url.search}`, init);
      const j = await r.json();
      if (j && j.ok) {
        title = String(j.title || title);
        html = String(j.html || '');
        status = Number(j.status) || 200;
      }
    } catch {
      // Dolibarr down or answering with something else: the message above.
    }
  }
  const page = await env.ASSETS.fetch(new Request(new URL(shell, url.origin)));
  let text = await page.text();
  const esc = (t) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  text = text.split(`${marker}_TITLE`).join(esc(title)).replace(`${marker}_BODY`, () => html);
  return new Response(text, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer' },
  });
}

// ---------------------------------------------------------------- Dolibarr's push

async function handleSync(request, env) {
  if (request.method !== 'POST') return new Response('POST only', { status: 405 });
  const given = request.headers.get('X-Onboarding-Key') || '';
  if (!env.DOLIBARR_API_KEY || !timingSafeEqual(given, env.DOLIBARR_API_KEY)) return fail('unauthorized', 401);
  const data = await readJson(request, 2000000);
  if (!data) return fail('invalid', 400);
  if (!env.SUBSCRIBERS) return fail('config', 503);
  let version = 0;
  if (data.catalog && Array.isArray(data.catalog.tools)) {
    await env.SUBSCRIBERS.put(CATALOG_KEY, JSON.stringify(data.catalog));
    version = Number(data.catalog.version) || 0;
  }
  let stored = 0;
  for (const row of Array.isArray(data.lookups) ? data.lookups.slice(0, 500) : []) {
    const email = str(row.email, 200).toLowerCase();
    if (!EMAIL_RE.test(email)) continue;
    const key = `tl:${await hmacHex(env.DOLIBARR_API_KEY, `lookup:${email}`)}`;
    if (!row.found) {
      await env.SUBSCRIBERS.delete(key);
    } else {
      // Only the masked fields are kept; the email itself is not stored.
      await env.SUBSCRIBERS.put(key, JSON.stringify({ found: true, email: str(row.email_masked, 200), name: str(row.name, 200), trainings: Array.isArray(row.trainings) ? row.trainings : [] }));
    }
    stored++;
  }
  if (!version) version = Number((await catalog(env)).version) || 0;
  return json({ ok: true, version, stored });
}

// The Worker's copy of the catalog, else the snapshot the site was built with
// (data/training.json, published at /training/catalog/index.json).
async function catalog(env) {
  const saved = env.SUBSCRIBERS ? await env.SUBSCRIBERS.get(CATALOG_KEY, { type: 'json' }).catch(() => null) : null;
  if (saved) return { ok: true, ...saved };
  try {
    const r = await env.ASSETS.fetch(new Request('https://assets.internal/training/catalog/index.json'));
    if (r.ok) return { ok: true, snapshot: true, ...(await r.json()) };
  } catch {
    // fall through
  }
  return { ok: true, version: 0, tools: [], closed: [] };
}

// ---------------------------------------------------------------- scheduled

// Every five minutes (src/index.js): every 15 minutes pull the catalog from
// Dolibarr (which is how Dolibarr knows the website can reach it), and every
// 5 while it is not answering, so a short blip (a restart during an update)
// ends sooner and counts as minutes, not a whole 15; note when Dolibarr stops
// answering, and once it answers again tell it how long it was out and email
// the people who asked to hear. Hourly, in a run that does not pull the catalog
// (each run has 10 ms of CPU), send Dolibarr the closed days found on the shop
// calendar.
export async function runTrainingSync(env, now = new Date()) {
  if (!joinConfigured(env) || !env.SUBSCRIBERS) return 'not configured';
  const minute = now.getUTCMinutes();
  const out = [];
  if (minute % 15 < 5 || (await env.SUBSCRIBERS.get(DOWN_KEY))) {
    const have = Number((await catalog(env)).version) || 0;
    const r = await dolibarr(env, 'catalog', { have });
    if (r.data?.ok && r.data.catalog) {
      await env.SUBSCRIBERS.put(CATALOG_KEY, JSON.stringify(r.data.catalog));
      await up(env, now, out);
    } else {
      await down(env, now, r, out);
    }
  }
  if (minute >= 5 && minute < 10) {
    try {
      out.push(await syncClosures(env, now));
    } catch (e) {
      out.push(`closures: ${e.message}`);
    }
  }
  return out.join('; ') || 'nothing due';
}

// Dolibarr does the emailing: it notices on its own when the website stops
// checking in, and is told about the outage here once it answers again.
async function down(env, now, r, out) {
  const since = Number(await env.SUBSCRIBERS.get(DOWN_KEY)) || 0;
  if (!since) await env.SUBSCRIBERS.put(DOWN_KEY, String(now.getTime()));
  const minutes = since ? Math.round((now.getTime() - since) / 60000) : 0;
  out.push(`Dolibarr not answering (${r.status} ${r.data?.error || ''}) for ${minutes} min`);
  console.error(`training sync: Dolibarr not answering for ${minutes} min (HTTP ${r.status} ${r.data?.error || ''})`);
}

async function up(env, now, out) {
  const since = Number(await env.SUBSCRIBERS.get(DOWN_KEY)) || 0;
  if (!since) return;
  await env.SUBSCRIBERS.delete(DOWN_KEY);
  const minutes = Math.round((now.getTime() - since) / 60000);
  out.push(`Dolibarr answering again after ${minutes} min`);
  const emails = [];
  let cursor;
  do {
    const page = await env.SUBSCRIBERS.list({ prefix: NOTIFY_PREFIX, cursor });
    for (const k of page.keys) emails.push(k.name.slice(NOTIFY_PREFIX.length));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && emails.length < 200);
  await dolibarr(env, 'websitereport', { down_since: new Date(since).toISOString(), back: now.toISOString(), minutes, waiting: emails.length });
  if (emails.length) {
    const r = await dolibarr(env, 'notifyback', { emails });
    if (r.data?.ok) for (const e of emails) await env.SUBSCRIBERS.delete(NOTIFY_PREFIX + e);
    out.push(`told ${r.data?.sent || 0} people booking is back`);
  }
}

// The days from today on with no open night, so no training: an event says Open Hack
// Night is cancelled or the shop is closed, or a training night (weekday, 1 Monday to
// 7 Sunday) has no Open Hack Night on it because someone deleted it. A missing night
// only counts up to the last one listed, and never when many are missing at once:
// that is a calendar problem, and closing a day cancels its bookings.
export function closedNights(events, today, weekday) {
  const closed = new Map();
  const open = new Set();
  for (const e of events) {
    if (e.day < today) continue;
    const night = /open\s*hack\s*night/i.test(e.title);
    if ((night && /cancel|closed|\bno\s+open\s*hack/i.test(e.title)) || /\b(shop|space|cgw|gadget\s*works)\b.*\bclosed\b/i.test(e.title)) closed.set(e.day, e.title.slice(0, 200));
    else if (night) open.add(e.day);
  }
  const last = [...open].sort().pop() || '';
  const missing = [];
  for (let t = Date.parse(`${today}T12:00:00Z`); last && t <= Date.parse(`${last}T12:00:00Z`); t += 864e5) {
    const day = new Date(t).toISOString().slice(0, 10);
    if ((new Date(t).getUTCDay() || 7) === weekday && !open.has(day) && !closed.has(day)) missing.push(day);
  }
  if (missing.length <= 3) for (const day of missing) closed.set(day, 'No Open Hack Night on the shop calendar');
  return [...closed].sort().map(([day, reason]) => ({ day, reason }));
}

// Dolibarr reopens a day that is not in the list, so today's has to stay in it all
// day: the search starts a day back, or the event would drop out as its hours pass.
async function syncClosures(env, now) {
  if (!env.CALENDAR_ICS_URL) return 'closures: no calendar';
  const until = new Date(now.getTime() + 120 * 864e5);
  const saved = env.SUBSCRIBERS ? await env.SUBSCRIBERS.get(CATALOG_KEY, { type: 'json' }) : null;
  const days = closedNights(await occurrences(env, new Date(now.getTime() - 864e5), until), localDay(now), Number(saved?.night?.weekday) || 4);
  const r = await dolibarr(env, 'closeddays', { days });
  return r.data?.ok ? `closures: ${days.length} closed day(s), ${r.data.moved || 0} booking(s) moved` : `closures: Dolibarr answered ${r.status}`;
}
