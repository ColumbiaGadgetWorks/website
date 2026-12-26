// Discord approvals and alerts for Dolibarr (the onboarding module's
// class/discord.class.php). Dolibarr says who to ask and what; this posts it with
// the bot, and passes the button presses back.
//
// POST /api/discord/notify, header X-Onboarding-Key (the DOLIBARR_API_KEY secret):
//   {type: 'ask', channel, person: {user_id, username}, token, thread_name, card, files, thread_id}
//       A private thread in the approvals channel with only that person in it (and
//       whoever can manage threads), holding the card, its buttons and the files.
//       With thread_id (their earlier thread in that channel), it goes there instead.
//       -> {ok, user_id, thread_id, message_id}; 404 no-user when the person cannot
//       be found or added, 502 discord when Discord refused.
//   {type: 'close', items: [{thread_id, message_id, text, keep}]}
//       The question was answered elsewhere: the message says what happened, the
//       buttons go and the thread is archived (not with keep). -> {ok, done}
//   {type: 'post', channel, title, text, url, thread_name}
//       A message for everyone in the channel (the voting channel), mentioning no
//       one; with thread_name, a public thread on it to discuss it.
//       -> {ok, message_id, thread_id}
//   {type: 'alert', channel, thread_id, people: [{email, user_id, username}], title, text}
//       Posted in the private Alerts thread (made the first time; Dolibarr keeps its
//       id), with those people in it. -> {ok, thread_id, people: [{email, user_id}]}
//
// card: {title, url, description, color, fields: [{name, value}], note,
//        buttons: [{action, label, style: success|danger|primary|secondary, reason}
//                  or {label, url} for a link],
//        select: {action, placeholder, min, max, options: [{value, label, description, default}]}}
// files: [{name, mime, data (base64)}]
//
// A press on a button arrives at /api/discord/interactions (fund-discord.js hands
// it to handleApprovalInteraction). Its custom_id is apv:<token>:<action>[:r]; ":r"
// first asks why in a form. A pick in the list has the same custom_id and brings
// the values picked. Dolibarr (api.php?action=discorddecide) checks that the user
// who pressed is the one the question was for, and decides.
//
// Member votes: the Vote button (action ballot) opens the ballot on screens only the
// voter sees (ephemeral), one question at a time, then a page to check it. The
// questions come from Dolibarr (action discordballot) at each step; the answers
// picked so far ride in the buttons' custom_id (apb:<token>:<op>:<page>:<picks>, one
// character per answer) and reach Dolibarr only when the ballot is cast. They are
// never logged.
//
// Bindings: DISCORD_BOT_TOKEN, DOLIBARR_URL, DOLIBARR_API_KEY. The bot needs, in the
// approvals channel: View Channel, Send Messages, Create Private Threads, Send
// Messages in Threads, Manage Threads, Embed Links, Attach Files. In the voting
// channel the same, and Create Public Threads.

import { dolibarr } from './join.js';
import { botMessagesOff } from './bot-messages.js';

const API = 'https://discord.com/api/v10';
const EPHEMERAL = 64;
const DONE_GREY = 0x95a5a6;
const STYLES = { primary: 1, secondary: 2, success: 3, danger: 4 };
const MAX_BODY = 40 * 1024 * 1024;

const json = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const fail = (error, status) => json({ ok: false, error }, status);
const str = (v, max) => (v === null || v === undefined ? '' : String(v)).slice(0, max);
const snowflake = (v) => (/^\d{5,25}$/.test(String(v || '')) ? String(v) : '');

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

// One call to Discord as the bot. Body: an object (JSON) or a FormData.
async function discord(env, method, path, body) {
  if (method === 'POST' && botMessagesOff(env)) return { ok: false, status: 0, data: { message: 'bot messages are off' } };
  const headers = {
    authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
    'user-agent': 'columbiagadgetworks.org approvals (https://columbiagadgetworks.org, 1)',
  };
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let r;
  for (let attempt = 0; ; attempt++) {
    try {
      r = await fetch(API + path, { method, headers, body: payload });
    } catch (e) {
      return { ok: false, status: 0, data: { message: e.message } };
    }
    // Rate limited (many ballots at once): wait as told, once, if it is short.
    if (r.status !== 429 || attempt > 0) break;
    let wait = Number(r.headers.get('retry-after')) || 0;
    try { wait = Number((await r.clone().json()).retry_after) || wait; } catch { /* no body */ }
    if (!(wait > 0 && wait <= 10)) break;
    await new Promise((ok) => setTimeout(ok, Math.ceil(wait * 1000)));
  }
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { message: text.slice(0, 200) }; }
  if (!r.ok) console.warn(`approvals: discord ${method} ${path.replace(/\d{5,}/g, ':id')} -> ${r.status} ${JSON.stringify(data).slice(0, 200)}`);
  return { ok: r.ok, status: r.status, data };
}

export async function handleNotify(request, env) {
  const given = request.headers.get('x-onboarding-key') || '';
  if (!env.DOLIBARR_API_KEY || !timingSafeEqual(given, env.DOLIBARR_API_KEY)) return fail('unauthorized', 401);
  if (!env.DISCORD_BOT_TOKEN) return fail('not-configured', 503);
  if (Number(request.headers.get('content-length') || 0) > MAX_BODY) return fail('too-big', 413);
  let b;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY) return fail('too-big', 413);
    b = JSON.parse(text);
  } catch {
    return fail('invalid', 400);
  }
  if (!b || typeof b !== 'object') return fail('invalid', 400);
  // Closing a question only edits its message, so it still runs while messages are off.
  if (b.type !== 'close' && botMessagesOff(env)) return fail('messages-off', 503);
  if (b.type === 'ask') return ask(env, b);
  if (b.type === 'close') return close(env, b);
  if (b.type === 'alert') return alert(env, b);
  if (b.type === 'post') return post(env, b);
  return fail('type', 400);
}

// ---------- who is who ----------

async function guildOf(env, channelId) {
  const r = await discord(env, 'GET', `/channels/${channelId}`);
  return r.ok ? snowflake(r.data.guild_id) : '';
}

// The person's Discord user id: the one given, else their handle looked up in the server.
async function findUser(env, guildId, person) {
  const id = snowflake(person && person.user_id);
  if (id) return id;
  const name = String((person && person.username) || '').trim().replace(/^@/, '').replace(/#\d{1,4}$/, '').toLowerCase();
  if (!name || !guildId) return '';
  const r = await discord(env, 'GET', `/guilds/${guildId}/members/search?query=${encodeURIComponent(name)}&limit=10`);
  if (!r.ok || !Array.isArray(r.data)) return '';
  const hit = r.data.find((m) => m.user && String(m.user.username).toLowerCase() === name);
  return hit ? snowflake(hit.user.id) : '';
}

// ---------- ask ----------

function embedOf(card) {
  const e = {
    title: str(card.title, 256) || 'Please decide',
    description: str(card.description, 4000),
    color: Number.isInteger(card.color) ? card.color : 0x2f6fb0,
  };
  if (/^https?:\/\//.test(String(card.url || ''))) e.url = String(card.url).slice(0, 2000);
  const fields = (Array.isArray(card.fields) ? card.fields : []).slice(0, 20)
    .filter((f) => f && String(f.name || '') !== '' && String(f.value || '') !== '')
    .map((f) => ({ name: str(f.name, 256), value: str(f.value, 1024), inline: String(f.value).length <= 40 }));
  if (fields.length) e.fields = fields;
  if (card.note) e.footer = { text: str(card.note, 2000) };
  return e;
}

const ACTION = /^[a-z]{1,16}$/;
const VALUE = /^[\w.-]{1,64}$/;

function buttonsOf(card, token) {
  const rows = [];
  const buttons = (Array.isArray(card.buttons) ? card.buttons : []).slice(0, 5).map((b) => {
    if (!b) return null;
    // A link: opens a page, nothing comes back here.
    if (/^https?:\/\//.test(String(b.url || ''))) {
      return String(b.url).length <= 512 ? { type: 2, style: 5, label: str(b.label || 'Open', 80), url: String(b.url) } : null;
    }
    if (!ACTION.test(String(b.action || ''))) return null;
    return {
      type: 2,
      style: STYLES[b.style] || 2,
      label: str(b.label || b.action, 80),
      custom_id: `apv:${token}:${b.action}${b.reason ? ':r' : ''}`,
    };
  }).filter(Boolean);
  if (buttons.length) rows.push({ type: 1, components: buttons });
  const s = card.select;
  if (s && ACTION.test(String(s.action || '')) && Array.isArray(s.options)) {
    const options = s.options.slice(0, 25)
      .filter((o) => o && VALUE.test(String(o.value || '')))
      .map((o) => {
        const opt = { label: str(o.label || o.value, 100), value: String(o.value) };
        if (o.description) opt.description = str(o.description, 100);
        if (o.default) opt.default = true;
        return opt;
      });
    if (options.length) {
      const max = Math.min(options.length, Math.max(1, Number.isInteger(s.max) ? s.max : 1));
      const min = Math.min(max, Math.max(0, Number.isInteger(s.min) ? s.min : 1));
      rows.push({ type: 1, components: [{
        type: 3, custom_id: `apv:${token}:${s.action}`, placeholder: str(s.placeholder, 150) || undefined,
        min_values: min, max_values: max, options,
      }] });
    }
  }
  return rows;
}

function filesOf(list) {
  return (Array.isArray(list) ? list : []).slice(0, 10).map((f) => {
    try {
      const bin = atob(String(f.data || ''));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return { name: str(f.name, 100).replace(/[^\w.\- ]+/g, '_') || 'file', mime: str(f.mime, 100) || 'application/octet-stream', bytes };
    } catch {
      return null;
    }
  }).filter(Boolean);
}

// Post a message, with files as a multipart upload. Files Discord will not take
// (too big) are left off, with a word about it, rather than losing the question.
async function postMessage(env, channelId, message, files) {
  if (!files.length) return discord(env, 'POST', `/channels/${channelId}/messages`, message);
  const form = new FormData();
  form.append('payload_json', JSON.stringify({ ...message, attachments: files.map((f, i) => ({ id: i, filename: f.name })) }));
  files.forEach((f, i) => form.append(`files[${i}]`, new Blob([f.bytes], { type: f.mime }), f.name));
  const r = await discord(env, 'POST', `/channels/${channelId}/messages`, form);
  if (r.ok || (r.status !== 413 && !(r.status === 400 && /size|large/i.test(JSON.stringify(r.data))))) return r;
  const e = { ...message.embeds[0], footer: { text: 'The attachments were too big for Discord: open them in Dolibarr (the title link).' } };
  return discord(env, 'POST', `/channels/${channelId}/messages`, { ...message, embeds: [e] });
}

async function ask(env, b) {
  const channel = snowflake(b.channel);
  const token = String(b.token || '');
  if (!channel || !/^[0-9a-f]{32}$/.test(token) || !b.card || typeof b.card !== 'object') return fail('invalid', 400);
  const guildId = await guildOf(env, channel);
  if (!guildId) return fail('discord', 502);
  const userId = await findUser(env, guildId, b.person);
  if (!userId) return fail('no-user', 404);
  // A channel only some roles can see (member votes): someone without the role could
  // not open their thread, so refuse before making one and Dolibarr emails them instead.
  const role = snowflake(b.require_role);
  if (role) {
    const mem = await discord(env, 'GET', `/guilds/${guildId}/members/${userId}`);
    if (!mem.ok || !mem.data || !Array.isArray(mem.data.roles) || !mem.data.roles.includes(role)) return fail('no-role', 403);
  }

  // Their earlier thread, when Dolibarr names one that is still in this channel.
  let thread = '';
  const earlier = snowflake(b.thread_id);
  if (earlier) {
    const t = await discord(env, 'GET', `/channels/${earlier}`);
    if (t.ok && t.data && t.data.parent_id === channel) {
      thread = earlier;
      if (t.data.thread_metadata && t.data.thread_metadata.archived) await discord(env, 'PATCH', `/channels/${thread}`, { archived: false });
    }
  }
  const made = !thread;
  if (made) {
    const t = await discord(env, 'POST', `/channels/${channel}/threads`, {
      name: str(b.thread_name, 95) || 'Approval', type: 12, invitable: false, auto_archive_duration: 10080,
    });
    if (!t.ok) return fail('discord', 502);
    thread = t.data.id;
  }
  const joined = await discord(env, 'PUT', `/channels/${thread}/thread-members/${userId}`);
  if (!joined.ok) {
    if (made) await discord(env, 'DELETE', `/channels/${thread}`);
    return fail('no-user', 404);
  }
  const m = await postMessage(env, thread, {
    content: `<@${userId}>`,
    allowed_mentions: { users: [userId] },
    embeds: [embedOf(b.card)],
    components: buttonsOf(b.card, token),
  }, filesOf(b.files));
  if (!m.ok) {
    if (made) await discord(env, 'DELETE', `/channels/${thread}`);
    return fail('discord', 502);
  }
  return json({ ok: true, user_id: userId, thread_id: thread, message_id: m.data.id });
}

// ---------- close ----------

// The message with what happened: grey, a "Decided" line, no buttons.
function settled(embeds, text) {
  const e = { ...((embeds && embeds[0]) || { title: 'Decided' }) };
  delete e.type;
  e.color = DONE_GREY;
  e.fields = [...(e.fields || []).filter((f) => f.name !== 'Decided'), { name: 'Decided', value: str(text, 1024) || 'Done.' }].slice(0, 25);
  return { embeds: [e], components: [] };
}

async function closeOne(env, threadId, messageId, text, archive = true) {
  const got = await discord(env, 'GET', `/channels/${threadId}/messages/${messageId}`);
  if (!got.ok) return false;
  const r = await discord(env, 'PATCH', `/channels/${threadId}/messages/${messageId}`, settled(got.data.embeds, text));
  if (archive) await discord(env, 'PATCH', `/channels/${threadId}`, { archived: true });
  return r.ok;
}

async function close(env, b) {
  let done = 0;
  for (const it of (Array.isArray(b.items) ? b.items : []).slice(0, 25)) {
    const threadId = snowflake(it && it.thread_id);
    const messageId = snowflake(it && it.message_id);
    if (threadId && messageId && (await closeOne(env, threadId, messageId, it.text, !it.keep))) done++;
  }
  return json({ ok: true, done });
}

// ---------- alerts ----------

async function alert(env, b) {
  const channel = snowflake(b.channel);
  if (!channel) return fail('invalid', 400);
  const guildId = await guildOf(env, channel);
  if (!guildId) return fail('discord', 502);
  const people = [];
  for (const p of (Array.isArray(b.people) ? b.people : []).slice(0, 10)) {
    const id = await findUser(env, guildId, p);
    if (id && !people.some((x) => x.user_id === id)) people.push({ email: String(p.email || ''), user_id: id });
  }
  if (!people.length) return fail('no-user', 404);

  let thread = snowflake(b.thread_id);
  if (thread) {
    const t = await discord(env, 'GET', `/channels/${thread}`);
    if (!t.ok || t.data.parent_id !== channel) thread = '';
    else if (t.data.thread_metadata && t.data.thread_metadata.archived) await discord(env, 'PATCH', `/channels/${thread}`, { archived: false });
  }
  if (!thread) {
    const t = await discord(env, 'POST', `/channels/${channel}/threads`, { name: 'Alerts', type: 12, invitable: false, auto_archive_duration: 10080 });
    if (!t.ok) return fail('discord', 502);
    thread = t.data.id;
  }
  const inThread = [];
  for (const p of people) {
    if ((await discord(env, 'PUT', `/channels/${thread}/thread-members/${p.user_id}`)).ok) inThread.push(p);
  }
  if (!inThread.length) return fail('no-user', 404);
  const fixed = /^fixed\b/i.test(String(b.title || ''));
  const m = await discord(env, 'POST', `/channels/${thread}/messages`, {
    content: inThread.map((p) => `<@${p.user_id}>`).join(' '),
    allowed_mentions: { users: inThread.map((p) => p.user_id) },
    embeds: [{ title: str(b.title, 256) || 'Alert', description: str(b.text, 4000), color: fixed ? 0x2ecc71 : 0xe74c3c }],
  });
  if (!m.ok) return fail('discord', 502);
  return json({ ok: true, thread_id: thread, people: inThread });
}

// ---------- posts in the voting channel ----------

async function post(env, b) {
  const channel = snowflake(b.channel);
  if (!channel) return fail('invalid', 400);
  const e = { title: str(b.title, 256) || 'Notice', description: str(b.text, 4000), color: 0x2f6fb0 };
  if (/^https:\/\//.test(String(b.url || ''))) e.url = String(b.url).slice(0, 2000);
  const m = await discord(env, 'POST', `/channels/${channel}/messages`, { embeds: [e], allowed_mentions: { parse: [] } });
  if (!m.ok) return fail('discord', 502);
  let thread = '';
  if (b.thread_name) {
    const t = await discord(env, 'POST', `/channels/${channel}/messages/${m.data.id}/threads`, { name: str(b.thread_name, 95), auto_archive_duration: 10080 });
    if (t.ok) thread = t.data.id;
  }
  return json({ ok: true, message_id: m.data.id, thread_id: thread });
}

// ---------- button presses ----------

export function isApprovalInteraction(interaction) {
  return (interaction.type === 3 || interaction.type === 5) && /^(apv|apvr|apb):/.test(String(interaction.data?.custom_id || ''));
}

const respond = (obj) => Response.json(obj);

// The form a button with ":r" opens first: its title and the question.
const FORMS = {
  reject: ['Reject', 'Why? The member is told this.', false],
  cant: ['I can\'t make it', 'Anything for the trainees? (optional)', false],
  other: ['Other', 'Your comment for the secretary', true],
  notice: ['Send the notice to every voter?', 'A note for the record (optional)', false],
  open: ['Open voting now?', 'A note for the record (optional)', false],
  // Open night: a trainer starts a training for someone who is there. One line.
  start: ['Start a training now', 'The trainee\'s email', true, true],
};

export function handleApprovalInteraction(interaction, env, ctx) {
  if (String(interaction.data.custom_id).startsWith('apb:')) return handleBallot(interaction, env, ctx);
  const parts = String(interaction.data.custom_id).split(':');
  const token = parts[1] || '';
  const action = parts[2] || '';
  const user = snowflake(interaction.member?.user?.id || interaction.user?.id);
  if (!/^[0-9a-f]{32}$/.test(token) || !/^[a-z]{1,16}$/.test(action) || !user) {
    return respond({ type: 4, data: { content: 'That button is not one of ours.', flags: EPHEMERAL } });
  }
  // Vote: the ballot opens on screens only this person sees.
  if (interaction.type === 3 && action === 'ballot') {
    ctx.waitUntil(ballotShow(interaction, env, token, user, 0, ''));
    return respond({ type: 5, data: { flags: EPHEMERAL } });
  }
  // A button that wants a reason first opens a form; the form comes back as type 5.
  if (interaction.type === 3 && parts[3] === 'r') {
    const [title, label, required, short] = FORMS[action] || ['Decide', 'Why?', false, false];
    return respond({
      type: 9,
      data: {
        custom_id: `apvr:${token}:${action}`,
        title,
        components: [{ type: 1, components: [{
          type: 4, custom_id: 'reason', style: short ? 1 : 2, label, required, max_length: short ? 200 : 1000,
          placeholder: required ? '' : 'Optional',
        }] }],
      },
    });
  }
  // A pick in a list: the values picked (none is a valid answer too).
  const values = interaction.type === 3 && Array.isArray(interaction.data.values)
    ? interaction.data.values.slice(0, 25).map(String).filter((v) => VALUE.test(v)) : [];
  let reason = '';
  if (interaction.type === 5) {
    for (const row of interaction.data.components || []) {
      for (const c of row.components || []) if (c.custom_id === 'reason') reason = String(c.value || '').slice(0, 1000);
    }
  }
  ctx.waitUntil(decide(interaction, env, { token, action, user, reason, values }));
  // "Working on it": the message is updated once Dolibarr answers.
  return respond({ type: 6 });
}

async function hook(interaction, method, path, body) {
  const r = await fetch(`${API}/webhooks/${interaction.application_id}/${interaction.token}${path}`, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!r.ok) console.warn(`approvals: interaction ${method} ${path} -> ${r.status}`);
  return r.ok;
}

async function decide(interaction, env, { token, action, user, reason, values }) {
  const say = (content) => hook(interaction, 'POST', '', { content, flags: EPHEMERAL });
  let r;
  try {
    r = await dolibarr(env, 'discorddecide', { token, user, action, reason, values: values || [] });
  } catch (e) {
    console.error('approvals: decide failed', e);
    r = { status: 502, data: { ok: false } };
  }
  const d = r.data || {};
  if (!d.ok) {
    await say(d.text || 'Dolibarr could not be reached, so nothing changed. Try again in a while, or use the link in the email.');
    return;
  }
  const by = user ? ` (<@${user}>)` : '';
  await hook(interaction, 'PATCH', '/messages/@original', settled(interaction.message?.embeds, `${d.text}${by}`));
  const thread = snowflake(interaction.channel_id || interaction.message?.channel_id);
  // keep: a vote's thread goes on with the next message.
  if (thread && !d.keep) await discord(env, 'PATCH', `/channels/${thread}`, { archived: true });
}

// ---------- the ballot ----------

const PICKS = /^[0-9a-z]{0,58}$/;
const ballotId = (token, op, page, picks) => `apb:${token}:${op}:${page}:${picks}`;

// One screen of the ballot: question `page` (0-based), or the check page after the last.
export function ballotScreen(token, b, page, picks) {
  const qs = b.questions;
  const n = qs.length;
  const head = `**${str(b.title, 200)}**: your secret ballot. Only you can see these screens, and nothing is recorded until you cast it.`;
  if (page >= n) {
    const lines = qs.map((q, i) => {
      const o = (q.options || []).find((x) => String(x.value) === picks[i]);
      return `${i + 1}. ${str(q.title, 200)}: **${o ? str(o.label, 100) : '?'}**`;
    });
    return {
      content: head,
      embeds: [{ title: 'Check your ballot', description: `${lines.join('\n')}\n\nVoting closes ${str(b.closes, 100)}.`.slice(0, 4000), color: 0x2f6fb0 }],
      components: [{ type: 1, components: [
        { type: 2, style: 2, label: 'Back', custom_id: ballotId(token, 'b', n, picks) },
        { type: 2, style: 3, label: 'Cast my ballot', custom_id: ballotId(token, 'c', n, picks) },
      ] }],
    };
  }
  const q = qs[page];
  const prefix = picks.slice(0, page);
  const chosen = picks[page] || '';
  const e = { title: `${page + 1} of ${n}: ${str(q.title, 240)}`, color: 0x2f6fb0 };
  if (q.text) e.description = str(q.text, 4000);
  if (/^https:\/\//.test(String(q.url || ''))) e.url = String(q.url).slice(0, 2000);
  const options = (q.options || []).slice(0, 25).filter((o) => o && /^[0-9a-z]$/.test(String(o.value)))
    .map((o) => ({ label: str(o.label, 100) || String(o.value), value: String(o.value), default: String(o.value) === chosen }));
  const buttons = [];
  if (page > 0) buttons.push({ type: 2, style: 2, label: 'Back', custom_id: ballotId(token, 'b', page, prefix) });
  buttons.push({ type: 2, style: 1, label: page + 1 < n ? 'Next' : 'Check my ballot', custom_id: ballotId(token, 'n', page, prefix + chosen), disabled: !chosen });
  return {
    content: head,
    embeds: [e],
    components: [
      { type: 1, components: [{ type: 3, custom_id: ballotId(token, 's', page, prefix), placeholder: 'Pick your answer (Abstain is one)', min_values: 1, max_values: 1, options }] },
      { type: 1, components: buttons },
    ],
  };
}

function handleBallot(interaction, env, ctx) {
  const [, token = '', op = '', pageText = '', picks = ''] = String(interaction.data.custom_id).split(':');
  const page = Number(pageText);
  const user = snowflake(interaction.member?.user?.id || interaction.user?.id);
  if (interaction.type !== 3 || !/^[0-9a-f]{32}$/.test(token) || !/^[snbc]$/.test(op) || !/^\d{1,2}$/.test(pageText) || !PICKS.test(picks) || !user) {
    return respond({ type: 4, data: { content: 'That button is not one of ours.', flags: EPHEMERAL } });
  }
  if (op === 's') {
    // An answer picked: shown as picked, and Next now carries it. Nothing leaves this screen.
    const v = String((interaction.data.values || [])[0] || '');
    if (!/^[0-9a-z]$/.test(v)) return respond({ type: 6 });
    const components = (interaction.message?.components || []).map((row) => ({
      type: 1,
      components: (row.components || []).map((c) => {
        if (c.type === 3) return { ...c, options: (c.options || []).map((o) => ({ ...o, default: o.value === v })) };
        if (c.type === 2 && String(c.custom_id || '').startsWith(`apb:${token}:n:`)) return { ...c, custom_id: ballotId(token, 'n', page, picks + v), disabled: false };
        return c;
      }),
    }));
    return respond({ type: 7, data: { components } });
  }
  if (op === 'c') ctx.waitUntil(ballotCast(interaction, env, token, user, picks));
  else ctx.waitUntil(ballotShow(interaction, env, token, user, op === 'n' ? page + 1 : Math.max(0, page - 1), picks));
  return respond({ type: 6 });
}

async function ballotShow(interaction, env, token, user, page, picks) {
  const show = (body) => hook(interaction, 'PATCH', '/messages/@original', body);
  let r;
  try {
    r = await dolibarr(env, 'discordballot', { token, user });
  } catch {
    console.error('approvals: ballot fetch failed');
    r = { data: {} };
  }
  const d = r.data || {};
  if (!d.ok || !Array.isArray(d.questions) || !d.questions.length) {
    await show({ content: d.text || 'Dolibarr could not be reached. Press Vote again in a while.', embeds: [], components: [] });
    return;
  }
  if (d.questions.length > 58) {
    await show({ content: 'This ballot is too long for Discord: use the ballot link in your email.', embeds: [], components: [] });
    return;
  }
  await show(ballotScreen(token, d, Math.min(page, d.questions.length), picks.slice(0, d.questions.length)));
}

async function ballotCast(interaction, env, token, user, picks) {
  const show = (body) => hook(interaction, 'PATCH', '/messages/@original', body);
  let r;
  try {
    r = await dolibarr(env, 'discorddecide', { token, user, action: 'cast', reason: '', values: [picks] });
  } catch {
    console.error('approvals: cast failed');
    r = { data: {} };
  }
  const d = r.data || {};
  if (!d.ok) {
    await show({ content: d.text || 'Dolibarr could not be reached, so your ballot was not cast. Press Cast my ballot again in a while.' });
    return;
  }
  await show({ content: '', embeds: [{ title: /^Already settled/.test(String(d.text)) ? 'Nothing changed' : 'Your ballot was cast', description: str(d.text, 4000), color: 0x2ecc71 }], components: [] });
  // The Vote button on the card in their thread goes too.
  const thread = snowflake(interaction.channel_id || interaction.message?.channel_id);
  const cardId = snowflake(d.message_id);
  if (thread && cardId) await closeOne(env, thread, cardId, d.text, !d.keep);
}
