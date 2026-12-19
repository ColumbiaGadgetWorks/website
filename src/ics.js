// Minimal iCalendar (RFC 5545) reader, enough for a Google Calendar feed.
//
// Google exports recurring events as a single VEVENT with an RRULE, so a reader
// that ignores RRULE would miss Open Hack Night entirely. This handles the parts
// a real calendar uses: FREQ DAILY/WEEKLY/MONTHLY/YEARLY, INTERVAL, BYDAY
// (including positional forms like 1TH and -1SA), BYMONTHDAY, BYMONTH, COUNT,
// UNTIL, EXDATE, and single-instance overrides via RECURRENCE-ID.
//
// Times are kept as real instants. A DTSTART carrying a TZID is resolved through
// Intl, so daylight saving is handled by the platform rather than guessed at.

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const MAX_OCCURRENCES = 2000; // guard against a malformed RRULE looping forever

// ---------------------------------------------------------------- line parsing

// Long properties are split across lines and continued with a leading space or tab.
function unfold(text) {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n[ \t]/g, '');
}

function parseLine(line) {
  const colon = splitOutsideQuotes(line);
  if (colon === -1) return null;
  const left = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const parts = left.split(';');
  const name = parts.shift().toUpperCase();
  const params = {};
  for (const p of parts) {
    const eq = p.indexOf('=');
    if (eq === -1) continue;
    params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name, params, value };
}

// The properties parseICS() reads; every other line is skipped unparsed.
const USED = new Set(['UID', 'SUMMARY', 'DESCRIPTION', 'LOCATION', 'URL', 'STATUS', 'DTSTART', 'DTEND', 'RRULE', 'RECURRENCE-ID', 'EXDATE']);

// The name of a content line, upper-cased: what comes before its first ; or :.
function propertyName(line) {
  let end = line.length;
  const semi = line.indexOf(';'), colon = line.indexOf(':');
  if (semi !== -1) end = semi;
  if (colon !== -1 && colon < end) end = colon;
  return line.slice(0, end).toUpperCase();
}

// A colon inside a quoted parameter value does not end the property name.
function splitOutsideQuotes(line) {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') quoted = !quoted;
    else if (c === ':' && !quoted) return i;
  }
  return -1;
}

function unescapeText(v) {
  return v
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}

// ------------------------------------------------------------- time handling

// CPU budget: the Worker runs on the free plan, which stops an invocation after
// 10 ms of CPU. Building an Intl.DateTimeFormat costs far more than using one,
// and a Google feed carries every past event, so make one per zone and reuse it.
// (A new formatter per call meant ~8000 of them and ~400 ms per parse.)
const formatters = new Map();
function formatter(tz) {
  let dtf = formatters.get(tz);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(tz, dtf);
  }
  return dtf;
}

// Offset, in milliseconds, of a named zone at a given instant.
function zoneOffset(instant, tz) {
  const w = wallParts(instant, tz);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - instant.getTime();
}

// Wall-clock time in a named zone to a real instant. Two passes settle the
// offset correctly either side of a daylight saving change.
function zonedToInstant(y, mo, d, h, mi, s, tz) {
  const naive = Date.UTC(y, mo - 1, d, h, mi, s);
  let ms = naive;
  for (let i = 0; i < 2; i++) ms = naive - zoneOffset(new Date(ms), tz);
  return new Date(ms);
}

// DTSTART comes in three flavours: a date (all day), a UTC instant ending in Z,
// or a local time that is meaningless without its TZID.
//
// `rough` is the wall time read as UTC, which no zone puts more than a day from
// the real instant. `date` (the real instant) is only worked out when something
// reads it: a Google feed holds every past event, and converting each of their
// local times is most of the CPU a parse would otherwise use.
function parseDateValue(value, params, defaultTz) {
  const v = value.trim();
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (dateOnly || params.VALUE === 'DATE') {
    const m = dateOnly || /^(\d{4})(\d{2})(\d{2})/.exec(v);
    const date = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return { date, rough: date.getTime(), allDay: true, tz: 'UTC' };
  }
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(v);
  if (!m) return null;
  const [, Y, Mo, D, H, Mi, S, z] = m;
  const rough = Date.UTC(+Y, +Mo - 1, +D, +H, +Mi, +S);
  if (z) return { date: new Date(rough), rough, allDay: false, tz: 'UTC' };
  const tz = params.TZID || defaultTz;
  let date;
  return {
    get date() { return (date ??= zonedToInstant(+Y, +Mo, +D, +H, +Mi, +S, tz)); },
    rough, allDay: false, tz,
  };
}

// True when a parsed date certainly lies outside [from, to], decided without
// converting its local time to a real instant.
function surelyOutside(value, from, to) {
  return value.rough + 2 * 864e5 < from.getTime() || value.rough - 2 * 864e5 > to.getTime();
}

// CPU budget, again: the first Intl.DateTimeFormat with a timeZone in a fresh
// isolate loads the zone data, ~14 ms on its own, and every formatToParts call
// after that is the bulk of a parse. Crons and the kiosk's polls usually land
// on a fresh isolate. So the zones a US calendar uses are worked out by
// arithmetic: standard offset, plus an hour from 2:00 local on the second
// Sunday of March to 2:00 local on the first Sunday of November (US rules since
// 2007). Any other zone or year goes through Intl as before; a test checks the
// arithmetic against Intl hour by hour.
const US_ZONES = {
  'America/New_York': -5, 'America/Detroit': -5, 'America/Chicago': -6,
  'America/Denver': -7, 'America/Los_Angeles': -8,
};
const FIXED_ZONES = { UTC: 0, 'Etc/UTC': 0, GMT: 0, 'Etc/GMT': 0, 'America/Phoenix': -7 };

function nthSundayUTC(y, month0, nth) {
  const firstDow = new Date(Date.UTC(y, month0, 1)).getUTCDay();
  return 1 + ((7 - firstDow) % 7) + (nth - 1) * 7;
}

// Offset in ms, or null when the zone or year is not covered here.
function knownOffset(t, tz) {
  if (tz in FIXED_ZONES) return FIXED_ZONES[tz] * 36e5;
  const std = US_ZONES[tz];
  if (std === undefined) return null;
  const y = new Date(t).getUTCFullYear();
  if (y < 2008 || y > 2099) return null;
  const start = Date.UTC(y, 2, nthSundayUTC(y, 2, 2), 2) - std * 36e5;
  const end = Date.UTC(y, 10, nthSundayUTC(y, 10, 1), 2) - (std + 1) * 36e5;
  return (t >= start && t < end ? std + 1 : std) * 36e5;
}

// Calendar arithmetic has to happen in the event's own zone, or a weekly event
// shifts by an hour when the clocks change.
export function wallParts(instant, tz) {
  const off = knownOffset(instant.getTime(), tz);
  if (off !== null) {
    const w = new Date(instant.getTime() + off);
    return { y: w.getUTCFullYear(), mo: w.getUTCMonth() + 1, d: w.getUTCDate(), h: w.getUTCHours(), mi: w.getUTCMinutes(), s: w.getUTCSeconds() };
  }
  return intlWallParts(instant, tz);
}

function intlWallParts(instant, tz) {
  const p = {};
  for (const part of formatter(tz).formatToParts(instant)) p[part.type] = part.value;
  return { y: +p.year, mo: +p.month, d: +p.day, h: +(p.hour % 24), mi: +p.minute, s: +p.second };
}

function dayOfWeek(y, mo, d) {
  return new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
}

function daysInMonth(y, mo) {
  return new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

// ------------------------------------------------------------------ RRULE

function parseRRule(value) {
  const rule = {};
  for (const pair of value.split(';')) {
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    const k = pair.slice(0, eq).toUpperCase();
    const v = pair.slice(eq + 1);
    if (k === 'FREQ') rule.freq = v.toUpperCase();
    else if (k === 'INTERVAL') rule.interval = Math.max(1, parseInt(v, 10) || 1);
    else if (k === 'COUNT') rule.count = parseInt(v, 10);
    else if (k === 'UNTIL') rule.until = v;
    else if (k === 'BYDAY') rule.byDay = v.toUpperCase().split(',').map(parseByDay).filter(Boolean);
    else if (k === 'BYMONTHDAY') rule.byMonthDay = v.split(',').map(n => parseInt(n, 10));
    else if (k === 'BYMONTH') rule.byMonth = v.split(',').map(n => parseInt(n, 10));
    else if (k === 'WKST') rule.wkst = v.toUpperCase();
  }
  rule.interval = rule.interval || 1;
  return rule;
}

// "TH" means every Thursday; "1TH" the first of the month; "-1TH" the last.
function parseByDay(token) {
  const m = /^([+-]?\d+)?([A-Z]{2})$/.exec(token.trim());
  if (!m || WEEKDAYS.indexOf(m[2]) === -1) return null;
  return { nth: m[1] ? parseInt(m[1], 10) : 0, day: WEEKDAYS.indexOf(m[2]) };
}

function nthWeekdayOfMonth(y, mo, weekday, nth) {
  const total = daysInMonth(y, mo);
  const days = [];
  for (let d = 1; d <= total; d++) if (dayOfWeek(y, mo, d) === weekday) days.push(d);
  if (nth > 0) return days[nth - 1] || null;
  if (nth < 0) return days[days.length + nth] || null;
  return null;
}

// Generates the start instants of a recurring event that fall inside the window.
function expandRRule(rule, start, windowStart, windowEnd, exdates) {
  const tz = start.tz === 'UTC' && start.allDay ? 'UTC' : start.tz;
  const first = wallParts(start.date, tz);
  const untilParsed = rule.until ? parseDateValue(rule.until, {}, tz) : null;
  const until = untilParsed ? untilParsed.date : null;
  const out = [];
  let emitted = 0;

  const emit = (y, mo, d) => {
    if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return true;
    if (rule.byMonth && rule.byMonth.indexOf(mo) === -1) return true;
    // A series started years ago walks every past occurrence to reach the window.
    // No zone is more than a day off UTC, so one that ends a day before the
    // window needs no exact instant, unless COUNT makes every occurrence count.
    if (!rule.count) {
      const rough = Date.UTC(y, mo - 1, d, first.h, first.mi, first.s);
      if (until && rough - 2 * 864e5 > until.getTime()) return false;
      if (rough + 2 * 864e5 < windowStart.getTime()) return true;
    }
    const instant = start.allDay
      ? new Date(Date.UTC(y, mo - 1, d))
      : zonedToInstant(y, mo, d, first.h, first.mi, first.s, tz);
    if (instant.getTime() < start.date.getTime()) return true;
    if (until && instant.getTime() > until.getTime()) return false;
    if (rule.count && emitted >= rule.count) return false;
    emitted++;
    if (instant.getTime() > windowEnd.getTime()) return rule.count ? true : false;
    if (instant.getTime() >= windowStart.getTime() && !exdates.has(instant.getTime())) out.push(instant);
    return true;
  };

  // Without COUNT, whole periods before the window can be skipped outright: the
  // walk then stays short however old the series is, and MAX_OCCURRENCES never
  // cuts off a long-running daily or weekly series before it reaches the window.
  const periodsToSkip = (from, periodMs) =>
    rule.count ? 0 : Math.max(0, Math.floor((windowStart.getTime() - 2 * 864e5 - from) / periodMs));

  let guard = 0;
  if (rule.freq === 'DAILY') {
    let { y, mo, d } = first;
    const skip = periodsToSkip(Date.UTC(y, mo - 1, d), rule.interval * 864e5);
    if (skip) {
      const next = new Date(Date.UTC(y, mo - 1, d + skip * rule.interval));
      y = next.getUTCFullYear(); mo = next.getUTCMonth() + 1; d = next.getUTCDate();
    }
    while (guard++ < MAX_OCCURRENCES) {
      if (!emit(y, mo, d)) break;
      const next = new Date(Date.UTC(y, mo - 1, d + rule.interval));
      y = next.getUTCFullYear(); mo = next.getUTCMonth() + 1; d = next.getUTCDate();
      if (Date.UTC(y, mo - 1, d) > windowEnd.getTime() + 864e5 && !rule.count) break;
    }
  } else if (rule.freq === 'WEEKLY') {
    const days = rule.byDay && rule.byDay.length ? rule.byDay.map(b => b.day) : [dayOfWeek(first.y, first.mo, first.d)];
    // Start from the Sunday of the first week, then step whole weeks.
    const firstDow = dayOfWeek(first.y, first.mo, first.d);
    let weekStart = new Date(Date.UTC(first.y, first.mo - 1, first.d - firstDow));
    const weekMs = rule.interval * 7 * 864e5;
    weekStart = new Date(weekStart.getTime() + periodsToSkip(weekStart.getTime() + 7 * 864e5, weekMs) * weekMs);
    const sortedDays = days.slice().sort((a, b) => a - b);
    while (guard++ < MAX_OCCURRENCES) {
      let keepGoing = true;
      for (const dow of sortedDays) {
        const day = new Date(weekStart.getTime() + dow * 864e5);
        if (!emit(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate())) { keepGoing = false; break; }
      }
      if (!keepGoing) break;
      weekStart = new Date(weekStart.getTime() + rule.interval * 7 * 864e5);
      if (weekStart.getTime() > windowEnd.getTime() + 864e5 && !rule.count) break;
    }
  } else if (rule.freq === 'MONTHLY') {
    let y = first.y, mo = first.mo;
    while (guard++ < MAX_OCCURRENCES) {
      let days = [];
      if (rule.byDay && rule.byDay.length) {
        for (const b of rule.byDay) {
          if (b.nth) { const d = nthWeekdayOfMonth(y, mo, b.day, b.nth); if (d) days.push(d); }
          else for (let d = 1; d <= daysInMonth(y, mo); d++) if (dayOfWeek(y, mo, d) === b.day) days.push(d);
        }
      } else if (rule.byMonthDay) {
        days = rule.byMonthDay.map(n => (n > 0 ? n : daysInMonth(y, mo) + 1 + n));
      } else {
        days = [first.d];
      }
      let keepGoing = true;
      for (const d of days.sort((a, b) => a - b)) if (!emit(y, mo, d)) { keepGoing = false; break; }
      if (!keepGoing) break;
      mo += rule.interval;
      while (mo > 12) { mo -= 12; y++; }
      if (Date.UTC(y, mo - 1, 1) > windowEnd.getTime() + 864e5 && !rule.count) break;
    }
  } else if (rule.freq === 'YEARLY') {
    let y = first.y;
    while (guard++ < MAX_OCCURRENCES) {
      const months = rule.byMonth || [first.mo];
      let keepGoing = true;
      for (const mo of months) {
        let days = [];
        if (rule.byDay && rule.byDay.length) {
          for (const b of rule.byDay) {
            if (b.nth) { const d = nthWeekdayOfMonth(y, mo, b.day, b.nth); if (d) days.push(d); }
            else for (let d = 1; d <= daysInMonth(y, mo); d++) if (dayOfWeek(y, mo, d) === b.day) days.push(d);
          }
        } else days = rule.byMonthDay || [first.d];
        for (const d of days.sort((a, b) => a - b)) if (!emit(y, mo, d)) { keepGoing = false; break; }
        if (!keepGoing) break;
      }
      if (!keepGoing) break;
      y += rule.interval;
      if (Date.UTC(y, 0, 1) > windowEnd.getTime() + 864e5 && !rule.count) break;
    }
  } else {
    // No usable rule: the event happens once.
    if (start.date >= windowStart && start.date <= windowEnd) out.push(start.date);
  }
  return out;
}

// ------------------------------------------------------------------ public API

// `after` (optional): one-off events that start more than two days before it are
// dropped before parsing. A Google feed carries every event the calendar ever
// had, so without this the CPU a parse costs keeps growing year after year.
export function parseICS(text, defaultTz = 'UTC', { after } = {}) {
  if (after) text = dropPastOneOffs(text, after.getTime() - 2 * 864e5);
  const lines = unfold(text).split('\n');
  const events = [];
  let cur = null;
  let nested = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line === 'BEGIN:VEVENT') { cur = { exdates: [] }; nested = 0; continue; }
    if (line === 'END:VEVENT') { if (cur) events.push(cur); cur = null; nested = 0; continue; }
    if (!cur) continue;
    // A VEVENT can contain nested components, in practice VALARM. Their
    // properties belong to the alarm, not the event: Google's default reminder
    // carries DESCRIPTION:This is an event reminder, and an Apple-written alarm
    // carries its own UID. Letting either through would overwrite the event's
    // own fields and break RECURRENCE-ID matching, which is keyed on UID.
    if (line.startsWith('BEGIN:')) { nested++; continue; }
    if (line.startsWith('END:')) { if (nested > 0) nested--; continue; }
    if (nested > 0) continue;
    // Most lines (DTSTAMP, CREATED, ATTENDEE, X-...) are never used: skip them
    // on their name alone rather than parsing each one.
    if (!USED.has(propertyName(line))) continue;
    const p = parseLine(line);
    if (!p) continue;
    switch (p.name) {
      case 'UID': cur.uid = p.value; break;
      case 'SUMMARY': cur.summary = unescapeText(p.value); break;
      case 'DESCRIPTION': cur.description = unescapeText(p.value); break;
      case 'LOCATION': cur.location = unescapeText(p.value); break;
      case 'URL': cur.url = p.value; break;
      case 'STATUS': cur.status = p.value.toUpperCase(); break;
      case 'DTSTART': cur.start = parseDateValue(p.value, p.params, defaultTz); break;
      case 'DTEND': cur.end = parseDateValue(p.value, p.params, defaultTz); break;
      case 'RRULE': cur.rrule = parseRRule(p.value); break;
      case 'RECURRENCE-ID': cur.recurrenceId = parseDateValue(p.value, p.params, defaultTz); break;
      case 'EXDATE':
        for (const v of p.value.split(',')) {
          const d = parseDateValue(v, p.params, defaultTz);
          if (d) cur.exdates.push(d); // converted in expand(), only for series that reach the window
        }
        break;
      default: break;
    }
  }
  return events.filter(e => e.start);
}

// Removes, by plain string search, each VEVENT that has no RRULE and whose
// DTSTART date is before cutoffMs. Anything it cannot read for certain is kept.
// An override (RECURRENCE-ID) of a past instance goes too: expand() would only
// look it up for an instance inside the window.
function dropPastOneOffs(text, cutoffMs) {
  const kept = [];
  let pos = 0;
  for (;;) {
    const begin = text.indexOf('BEGIN:VEVENT', pos);
    if (begin === -1) break;
    const end = text.indexOf('END:VEVENT', begin);
    if (end === -1) break;
    const stop = end + 'END:VEVENT'.length;
    kept.push(text.slice(pos, begin));
    const block = text.slice(begin, stop);
    // The value follows the line's last colon (a quoted TZID may hold one). A
    // folded DTSTART line does not match, and its event is kept.
    const m = /\nDTSTART[;:][^\n]*:(\d{4})(\d{2})(\d{2})(?:T|\r|\n)/i.exec(block);
    const past = m && Date.UTC(+m[1], +m[2] - 1, +m[3]) < cutoffMs && !/\n[ \t]*RRULE[;:]/i.test(block);
    if (!past) kept.push(block);
    pos = stop;
  }
  kept.push(text.slice(pos));
  return kept.join('');
}

// Flattens recurring events into individual dated occurrences inside a window.
export function expand(events, windowStart, windowEnd, defaultTz = 'UTC') {
  // Overrides and cancellations are keyed by UID plus the instant they replace.
  const overrides = new Map();
  for (const e of events) {
    // Only an override of an instance inside the window can ever be looked up.
    if (e.recurrenceId && !surelyOutside(e.recurrenceId, windowStart, windowEnd)) overrides.set(`${e.uid}|${e.recurrenceId.date.getTime()}`, e);
  }

  const out = [];
  for (const e of events) {
    if (e.recurrenceId) continue; // handled as an override below
    if (e.status === 'CANCELLED') continue;
    // Most of a feed is one-off events long past: drop them before any zone work.
    if (!e.rrule && surelyOutside(e.start, windowStart, windowEnd)) continue;

    const exdates = new Set(e.exdates.filter(x => !surelyOutside(x, windowStart, windowEnd)).map(x => x.date.getTime()));

    const starts = e.rrule
      ? expandRRule(e.rrule, e.start, windowStart, windowEnd, exdates)
      : (e.start.date >= windowStart && e.start.date <= windowEnd ? [e.start.date] : []);
    if (!starts.length) continue;

    const durationMs = e.end
      ? e.end.date.getTime() - e.start.date.getTime()
      : (e.start.allDay ? 864e5 : 60 * 60 * 1000);

    for (const s of starts) {
      const override = overrides.get(`${e.uid}|${s.getTime()}`);
      if (override) {
        if (override.status === 'CANCELLED') continue;
        const oStart = override.start.date;
        if (oStart < windowStart || oStart > windowEnd) continue;
        out.push(toOccurrence(override, oStart, override.end ? override.end.date.getTime() - oStart.getTime() : durationMs, defaultTz));
        continue;
      }
      out.push(toOccurrence(e, s, durationMs, defaultTz));
    }
  }
  // start is an ISO string by this point; subtracting strings yields NaN and sorts nothing.
  out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  return out;
}

function toOccurrence(e, start, durationMs, tz) {
  const allDay = !!e.start.allDay;
  const end = new Date(start.getTime() + durationMs);
  const parts = wallParts(start, allDay ? 'UTC' : tz);
  // Deliberately no uid, organizer or attendee: the browser does not need them,
  // and a feed can carry a third party's address in those fields.
  return {
    title: e.summary || 'Untitled event',
    description: e.description || '',
    location: e.location || '',
    url: e.url || '',
    allDay,
    start: start.toISOString(),
    end: end.toISOString(),
    // Local calendar day, so the grid can place it without re-deriving the zone.
    day: `${parts.y}-${String(parts.mo).padStart(2, '0')}-${String(parts.d).padStart(2, '0')}`,
  };
}

export const _internals = { zonedToInstant, intlWallParts, nthWeekdayOfMonth, parseRRule, expandRRule };
