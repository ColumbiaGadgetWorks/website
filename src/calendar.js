// Calendar feed, mounted at GET /api/calendar by src/index.js.
//
// Reads one iCalendar feed and returns plain JSON occurrences for a date window.
// The feed URL is NEVER taken from the request: a Google "secret address" feed
// is a credential, so it lives only in the Worker as CALENDAR_ICS_URL and is
// never sent to the browser or committed to the repo. Taking a URL from the
// query string here would also turn this endpoint into an open proxy.
//
// Bindings:
//   CALENDAR_ICS_URL (secret or var, required) - the ICS address of the calendar.
//                    Works with either the public or the secret Google address.
//
//   SUBSCRIBERS      (KV) keeps the events worked out ahead of time.
//
// Reading Google's feed costs most of the 10 ms of CPU the free plan allows a
// run, so visitors never pay for it. A cron (src/index.js) does the work in two
// separate runs: refreshEvents() reads the feed every 15 minutes and saves the
// events when something changed, and refreshFeed() turns them into the .ics
// file. The page, the .ics feed, the Discord events and the closed days all read
// what was saved. If a run fails, the last good copy stays. With no copy, or one
// too old, each of them reads Google itself, as they all used to.

import { parseICS, expand, wallParts } from './ics.js';
import { sha1 } from './hash.js';

const CACHE_SECONDS = 300; // 5 minutes
// The saved events: { hash, from, to, events }, from and to being ISO instants.
const EVENTS_KEY = 'calendar:events';
// When Google was last read without trouble, and the hash of what it said.
const CHECKED_KEY = 'calendar:checked';
const FEED_KEY = 'calendar:feed';
const FEED_HASH_KEY = 'calendar:feed-hash';
// Visitors get the last good copy for up to two days of trouble. The jobs that
// cancel bookings and delete Discord events want a recent one.
const PAGE_MAX_AGE = 48 * 36e5;
const JOB_MAX_AGE = 2 * 36e5;
const SITE_HOST = 'columbiagadgetworks.org';
const MAX_MONTHS = 12;
const MAX_EVENTS = 500;
const SITE_TZ = 'America/Chicago';

export async function handleCalendar(request, env, ctx) {
  const icsUrl = env.CALENDAR_ICS_URL;
  if (!icsUrl) {
    return json({ ok: false, error: 'not-configured', events: [] }, 503, 'no-store');
  }

  const url = new URL(request.url);
  const months = clamp(parseInt(url.searchParams.get('months') || '4', 10) || 4, 1, MAX_MONTHS);
  const from = parseMonth(url.searchParams.get('from')) || startOfCurrentMonth();

  // Cache key is derived from our own normalised parameters, not the raw URL,
  // so odd query strings cannot fragment or poison the cache.
  const cacheKey = new Request(`https://calendar.internal/v1?from=${from}&months=${months}`, { method: 'GET' });
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const [y, m] = from.split('-').map(Number);
  const windowStart = new Date(Date.UTC(y, m - 1, 1));
  const windowEnd = new Date(Date.UTC(y, m - 1 + months, 1));
  let events = await savedEvents(env, windowStart, windowEnd, PAGE_MAX_AGE);
  if (!events) {
    let text;
    try {
      const res = await fetchCalendar(icsUrl);
      if (!res.ok) return json({ ok: false, error: `feed-${res.status}`, events: [] }, 502, 'no-store');
      text = await res.text();
    } catch {
      return json({ ok: false, error: 'feed-unreachable', events: [] }, 502, 'no-store');
    }
    try {
      events = expand(parseICS(text, SITE_TZ, { after: windowStart }), windowStart, windowEnd, SITE_TZ);
    } catch {
      return json({ ok: false, error: 'feed-unreadable', events: [] }, 502, 'no-store');
    }
  }
  events = events.slice(0, MAX_EVENTS);

  const body = json(
    { ok: true, from, months, timezone: SITE_TZ, updated: new Date().toISOString(), events },
    200,
    `public, max-age=${CACHE_SECONDS}`,
  );
  // Store a clone; the original is still streamed to this visitor.
  if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(cacheKey, body.clone()));
  else await cache.put(cacheKey, body.clone());
  return body;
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

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function parseMonth(v) {
  const m = /^(\d{4})-(\d{2})$/.exec((v || '').trim());
  if (!m) return null;
  const y = +m[1], mo = +m[2];
  if (mo < 1 || mo > 12 || y < 2000 || y > 2100) return null;
  return `${m[1]}-${m[2]}`;
}

function startOfCurrentMonth() {
  // wallParts, not a new Intl.DateTimeFormat: see the CPU note in src/ics.js.
  const p = wallParts(new Date(), SITE_TZ);
  return `${p.y}-${String(p.mo).padStart(2, '0')}`;
}

// Subscribable feed, mounted at GET /api/calendar.ics by src/index.js.
//
// Visitors add this address to their own calendar app. It is rebuilt from the
// same occurrences the page shows, NOT a copy of the source feed: the source
// address is a credential, and its raw events can carry organizer and attendee
// addresses that were never meant to be published. Each occurrence becomes a
// plain event, so recurrence rules and exceptions are already resolved.
const FEED_MONTHS_BACK = 1;
const FEED_MONTHS_AHEAD = 12;
// The feed asks apps to look every 6 hours, so an hour-old copy loses nothing,
// and some apps ask every few minutes.
const FEED_CACHE_SECONDS = 3600;

export async function handleCalendarFeed(request, env, ctx) {
  const icsUrl = env.CALENDAR_ICS_URL;
  if (!icsUrl) return new Response('Calendar not configured', { status: 503, headers: { 'cache-control': 'no-store' } });

  const cacheKey = new Request('https://calendar.internal/v1/feed.ics', { method: 'GET' });
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const { host } = new URL(request.url);
  // The saved file carries the site's own host in every UID.
  let body = host === SITE_HOST ? await savedFeed(env) : null;
  if (!body) {
    try {
      const { start, end } = feedWindow();
      const events = (await savedEvents(env, start, end, PAGE_MAX_AGE)) || (await readCalendar(env, start, end));
      body = await toICS(events.slice(0, MAX_EVENTS * 2), host);
    } catch {
      return new Response('Calendar unavailable', { status: 502, headers: { 'cache-control': 'no-store' } });
    }
  }

  const res = new Response(body, {
    headers: {
      'content-type': 'text/calendar; charset=utf-8',
      'content-disposition': 'inline; filename="columbia-gadget-works.ics"',
      'cache-control': `public, max-age=${FEED_CACHE_SECONDS}`,
      'access-control-allow-origin': '*',
      'x-robots-tag': 'noindex',
    },
  });
  if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(cacheKey, res.clone()));
  else await cache.put(cacheKey, res.clone());
  return res;
}

export async function toICS(events, host) {
  const stamp = icsUtc(new Date().toISOString());
  const out = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Columbia Gadget Works//Calendar//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:Columbia Gadget Works',
    `X-WR-TIMEZONE:${SITE_TZ}`,
    // How often a subscribed app should check for changes.
    'REFRESH-INTERVAL;VALUE=DURATION:PT6H',
    'X-PUBLISHED-TTL:PT6H',
  ];
  // The source UID is not passed through, so derive a stable one from the
  // occurrence. Editing an event's title makes apps see it as replaced.
  const uids = await Promise.all(events.map((e) => sha1(`${e.start}|${e.title}`)));
  for (const [i, e] of events.entries()) {
    const uid = `${uids[i]}@${host}`;
    out.push('BEGIN:VEVENT', `UID:${uid}`, `DTSTAMP:${stamp}`);
    if (e.allDay) {
      out.push(`DTSTART;VALUE=DATE:${e.start.slice(0, 10).replace(/-/g, '')}`);
      out.push(`DTEND;VALUE=DATE:${e.end.slice(0, 10).replace(/-/g, '')}`);
    } else {
      out.push(`DTSTART:${icsUtc(e.start)}`, `DTEND:${icsUtc(e.end)}`);
    }
    out.push(`SUMMARY:${icsText(e.title)}`);
    if (e.location) out.push(`LOCATION:${icsText(e.location)}`);
    if (e.description) out.push(`DESCRIPTION:${icsText(e.description)}`);
    if (/^https?:\/\//i.test(e.url)) out.push(`URL:${e.url}`);
    out.push('END:VEVENT');
  }
  out.push('END:VCALENDAR');
  return out.map(fold).join('\r\n') + '\r\n';
}

function icsUtc(iso) {
  return iso.replace(/\.\d{3}/, '').replace(/[-:]/g, '');
}

function icsText(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

// RFC 5545 lines are at most 75 octets; longer ones continue on lines that
// start with a space. Split on characters, never inside a multi-byte one.
const enc = new TextEncoder();
function fold(line) {
  // Nearly every line is plain ASCII, one octet per character: no encoding needed.
  if (/^[\x00-\x7f]*$/.test(line)) {
    if (line.length <= 75) return line;
    const cut = [line.slice(0, 75)];
    for (let i = 75; i < line.length; i += 74) cut.push(line.slice(i, i + 74));
    return cut.join('\r\n ');
  }
  if (enc.encode(line).length <= 75) return line;
  const parts = [];
  let cur = '', bytes = 0, limit = 75;
  for (const ch of line) {
    const n = enc.encode(ch).length;
    if (bytes + n > limit) { parts.push(cur); cur = ''; bytes = 0; limit = 74; }
    cur += ch; bytes += n;
  }
  parts.push(cur);
  return parts.join('\r\n ');
}

// The shop's local date at an instant, YYYY-MM-DD.
export function localDay(instant) {
  const p = wallParts(instant, SITE_TZ);
  return `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

function fetchCalendar(icsUrl) {
  return fetch(icsUrl, {
    headers: { 'user-agent': 'columbiagadgetworks.org calendar' },
    cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true },
  });
}

async function calendarText(env) {
  if (!env.CALENDAR_ICS_URL) throw new Error('CALENDAR_ICS_URL is not set');
  const res = await fetchCalendar(env.CALENDAR_ICS_URL);
  if (!res.ok) throw new Error(`calendar feed answered ${res.status}`);
  const text = await res.text();
  // A 200 that is not a whole calendar (an error page, an empty or cut-off
  // body) must not read as "every event was removed".
  if (!/BEGIN:VCALENDAR/.test(text) || !/END:VCALENDAR\s*$/.test(text) || !/BEGIN:VEVENT/.test(text)) {
    throw new Error('calendar feed answered with an incomplete calendar');
  }
  return text;
}

async function readCalendar(env, windowStart, windowEnd) {
  return expand(parseICS(await calendarText(env), SITE_TZ, { after: windowStart }), windowStart, windowEnd, SITE_TZ);
}

// The calendar's occurrences between two instants, for code outside a request
// (Discord events, closed days). Throws when the feed is missing or unreadable.
export async function occurrences(env, windowStart, windowEnd) {
  const events = (await savedEvents(env, windowStart, windowEnd, JOB_MAX_AGE)) || (await readCalendar(env, windowStart, windowEnd));
  return events.slice(0, MAX_EVENTS);
}

// ---------------------------------------------------------- worked out ahead

function feedWindow() {
  const [y, m] = startOfCurrentMonth().split('-').map(Number);
  return { start: new Date(Date.UTC(y, m - 1 - FEED_MONTHS_BACK, 1)), end: new Date(Date.UTC(y, m - 1 + FEED_MONTHS_AHEAD, 1)) };
}

async function checkedWithin(env, maxAge) {
  const checked = await env.SUBSCRIBERS.get(CHECKED_KEY, { type: 'json' });
  return Boolean(checked) && Date.now() - checked.at < maxAge;
}

// The saved occurrences in a window, or null when there are none to rely on: not
// saved yet, last confirmed too long ago, or a window reaching outside them.
async function savedEvents(env, windowStart, windowEnd, maxAge) {
  if (!env.SUBSCRIBERS) return null;
  try {
    const [fresh, saved] = await Promise.all([checkedWithin(env, maxAge), env.SUBSCRIBERS.get(EVENTS_KEY, { type: 'json' })]);
    const from = windowStart.toISOString(), to = windowEnd.toISOString();
    if (!fresh || !saved || from < saved.from || to > saved.to) return null;
    return saved.events.filter((e) => e.start >= from && e.start <= to);
  } catch {
    return null;
  }
}

async function savedFeed(env) {
  if (!env.SUBSCRIBERS) return null;
  try {
    const [fresh, feed] = await Promise.all([checkedWithin(env, PAGE_MAX_AGE), env.SUBSCRIBERS.get(FEED_KEY)]);
    return fresh ? feed : null;
  } catch {
    return null;
  }
}

// The calendar without what differs between two copies of the same one: Google
// stamps each copy with the time it was asked (DTSTAMP) and does not promise an
// order of events. Bookkeeping lines nothing here reads are left out as well.
function whatCounts(text) {
  return text
    .replace(/\n(?:DTSTAMP|CREATED|LAST-MODIFIED|SEQUENCE|TRANSP|ORGANIZER|ATTENDEE|X-)[^\n]*/g, '')
    .replace('END:VCALENDAR', '')
    .split('BEGIN:VEVENT')
    .map((block) => block.trim())
    .sort()
    .join('\n');
}

// Cron: reads the calendar, and works the events out again only when it changed
// or a new month began.
export async function refreshEvents(env) {
  if (!env.SUBSCRIBERS || !env.CALENDAR_ICS_URL) return 'not configured';
  const text = await calendarText(env);
  const { start, end } = feedWindow();
  // A month more than the feed, for a page asking for twelve months.
  end.setUTCMonth(end.getUTCMonth() + 1);
  const hash = await sha1(`${start.toISOString()}\n${whatCounts(text)}`);
  const before = await env.SUBSCRIBERS.get(CHECKED_KEY, { type: 'json' });
  const changed = before?.hash !== hash;
  let count = '';
  if (changed) {
    const events = expand(parseICS(text, SITE_TZ, { after: start }), start, end, SITE_TZ);
    await env.SUBSCRIBERS.put(EVENTS_KEY, JSON.stringify({ hash, from: start.toISOString(), to: end.toISOString(), events }));
    count = `, ${events.length} events saved`;
  }
  // Last, so a run cut short above is done again next time.
  await env.SUBSCRIBERS.put(CHECKED_KEY, JSON.stringify({ hash, at: Date.now() }));
  return changed ? `changed${count}` : 'no change';
}

// Cron, in a run of its own: the .ics file, when the saved events are newer.
export async function refreshFeed(env) {
  if (!env.SUBSCRIBERS || !env.CALENDAR_ICS_URL) return 'not configured';
  const [checked, done] = await Promise.all([env.SUBSCRIBERS.get(CHECKED_KEY, { type: 'json' }), env.SUBSCRIBERS.get(FEED_HASH_KEY)]);
  if (!checked || checked.hash === done) return 'feed up to date';
  const saved = await env.SUBSCRIBERS.get(EVENTS_KEY, { type: 'json' });
  if (!saved) return 'no events saved yet';
  const to = feedWindow().end.toISOString();
  await env.SUBSCRIBERS.put(FEED_KEY, await toICS(saved.events.filter((e) => e.start <= to).slice(0, MAX_EVENTS * 2), SITE_HOST));
  // The hash of the events used: a copy KV had not updated yet is redone next time.
  await env.SUBSCRIBERS.put(FEED_HASH_KEY, saved.hash);
  return 'feed saved';
}
