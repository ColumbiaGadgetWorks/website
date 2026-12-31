// The member tab, on its own host (tab.columbiagadgetworks.org), mounted by src/index.js.
// Members tap an NFC tag (or scan its QR code) and their phone's browser opens one
// of these pages. Nothing is installed on the phone.
//
//   GET  /p/<product>   the product, its price, the member's balance and a Buy button
//   POST /p/<product>   buy it, then show the page again with an Undo button
//   GET  /balance       balance, latest entries, the phones set up
//   GET  /add           how to add funds (the Givebutter top-up page)
//   GET  /setup         set this phone up: email, then the emailed code
//   POST /setup         send the code
//   POST /setup/code    check the code, remember this browser
//   POST /undo          take back a purchase from the last two minutes
//   POST /forget        forget this phone, or another of the member's
//
// The Worker keeps nothing. The browser holds a random token in an HttpOnly cookie;
// the onboarding module in Dolibarr (github.com/ColumbiaGadgetWorks/dolibarr-onboarding)
// keeps only its SHA-256, the balances and what is for sale (products tagged "Member
// tab", linked by their ref in lower case). The Worker adds Turnstile on the email
// form and per-IP limits on sending and checking codes.
//
// Settings: DOLIBARR_URL and DOLIBARR_API_KEY (as for the join page), TURNSTILE_SECRET
// and the public TURNSTILE_SITE_KEY (the widget must allow the tab's hostname). The tab
// answers on any hostname that starts with "tab.", or on TAB_HOST (for wrangler dev).

import { verifyTurnstile } from './turnstile.js';
import { dolibarr, joinConfigured } from './join.js';

const COOKIE = 'cgw_tab';
const COOKIE_DAYS = 400; // the longest a browser keeps a cookie
export const TOKEN_RE = /^[0-9a-f]{64}$/;
export const TICKET_RE = /^[0-9a-f]{48}$/;
const SLUG_RE = /^[a-z0-9_-]{1,64}$/i;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export const CODES_PER_HOUR = 10; // per IP
export const CHECKS_PER_HOUR = 30; // per IP
const MAX_QTY = 6;
const TZ = 'America/Chicago';

export function isTabHost(hostname, env) {
  const h = String(hostname || '').toLowerCase();
  return h.startsWith('tab.') || (env.TAB_HOST && h === String(env.TAB_HOST).toLowerCase());
}

// ---------------------------------------------------------------- small helpers

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const str = (v, max) => (v === null || v === undefined ? '' : String(v)).trim().slice(0, max);
export const money = (n) => {
  const v = Math.round(Number(n || 0) * 100) / 100;
  return `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`;
};
const when = (iso) => {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: TZ, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
  } catch {
    return '';
  }
};

export function readCookie(request) {
  const all = request.headers.get('cookie') || '';
  for (const part of all.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) {
      const t = v.join('=');
      return TOKEN_RE.test(t) ? t : '';
    }
  }
  return '';
}
export const setCookie = (token) => `${COOKIE}=${token}; Max-Age=${COOKIE_DAYS * 86400}; Path=/; Secure; HttpOnly; SameSite=Lax`;
const clearCookie = () => `${COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`;

// What the browser is, so the member can tell their phones apart on /balance.
export function deviceLabel(ua) {
  ua = String(ua || '');
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Phone';
  const browser = /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /EdgA?\//.test(ua) ? 'Edge' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /CriOS|Chrome/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : '';
  return browser ? `${os} ${browser}` : os;
}

// Where to go after setting up: a tab page, never another site.
function safeNext(next) {
  const n = String(next || '');
  if (/^\/p\/[a-z0-9_-]{1,64}$/i.test(n) || n === '/add') return n;
  return '/balance';
}

// The Givebutter top-up page with the member's email filled in (Givebutter reads ?email=),
// so the payment finds the tab. A link that already names an email keeps it.
export function topupLink(url, email) {
  try {
    const u = new URL(url);
    if (email && !u.searchParams.has('email')) u.searchParams.set('email', email);
    return u.toString();
  } catch {
    return url;
  }
}

async function form(request) {
  try {
    const len = Number(request.headers.get('content-length') || 0);
    if (len > 20000) return null;
    const ct = request.headers.get('content-type') || '';
    if (!ct.includes('application/x-www-form-urlencoded') && !ct.includes('multipart/form-data')) return null;
    return await request.formData();
  } catch {
    return null;
  }
}

export async function limited(env, key, max) {
  if (!env.SUBSCRIBERS) return false;
  const n = parseInt((await env.SUBSCRIBERS.get(key)) || '0', 10);
  if (n >= max) return true;
  await env.SUBSCRIBERS.put(key, String(n + 1), { expirationTtl: 3600 });
  return false;
}

// ---------------------------------------------------------------- pages

const STYLE = `
*{box-sizing:border-box}body{margin:0;font:17px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f4f4f1;color:#1c1c1c}
main{max-width:30rem;margin:0 auto;padding:1.25rem 1rem 3rem}header{font-weight:600;color:#555;font-size:.9rem;letter-spacing:.02em;margin-bottom:1rem}
h1{font-size:1.6rem;margin:.2rem 0 .4rem}.price{font-size:2.4rem;font-weight:700;margin:.2rem 0 1rem}
.card{background:#fff;border-radius:14px;padding:1rem 1.1rem;margin:0 0 1rem;box-shadow:0 1px 3px rgba(0,0,0,.08)}
.bal{font-size:1.9rem;font-weight:700}.muted{color:#666;font-size:.92rem}
button,.btn{display:block;width:100%;font:inherit;font-weight:600;font-size:1.15rem;padding:.9rem 1rem;border:0;border-radius:12px;background:#d4561e;color:#fff;text-align:center;text-decoration:none;cursor:pointer;margin:.4rem 0}
.btn.alt,button.alt{background:#e7e5df;color:#1c1c1c}button.small{display:inline-block;width:auto;font-size:.9rem;padding:.45rem .8rem;margin:0}
input,select{font:inherit;font-size:1.15rem;width:100%;padding:.75rem;border:1px solid #bbb;border-radius:10px;margin:.3rem 0 .6rem;background:#fff}
input.code{font-size:1.8rem;letter-spacing:.35em;text-align:center}
.ok{background:#e3f4e1;border-left:5px solid #2e8b3d}.warn{background:#fdf0d8;border-left:5px solid #d99a1e}.err{background:#fbe3df;border-left:5px solid #c0392b}
ul.list{list-style:none;padding:0;margin:0}ul.list li{display:flex;justify-content:space-between;gap:.6rem;padding:.55rem 0;border-bottom:1px solid #eee;align-items:center}
ul.list li:last-child{border-bottom:0}.amt{font-variant-numeric:tabular-nums;white-space:nowrap}.plus{color:#2e7d32}.undone{text-decoration:line-through;color:#999}
nav{display:flex;gap:.5rem;margin-top:1.4rem}nav a{flex:1;text-align:center;padding:.6rem;border-radius:10px;background:#e7e5df;color:#1c1c1c;text-decoration:none;font-size:.95rem}
label{font-weight:600}`;

function page(title, body, { status = 200, headers = {}, turnstile = false } = {}) {
  const csp = turnstile
    ? "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; script-src https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src https://challenges.cloudflare.com"
    : "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · CGW tab</title><style>${STYLE}</style>${turnstile ? '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>' : ''}</head><body><main><header>Columbia Gadget Works · member tab</header>${body}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-frame-options': 'DENY',
      'referrer-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
      'content-security-policy': csp,
      ...headers,
    },
  });
}

const nav = (here) => `<nav>${[['/balance', 'My tab'], ['/add', 'Add funds'], ['/setup', 'This phone']].filter(([p]) => p !== here).map(([p, t]) => `<a href="${p}">${t}</a>`).join('')}</nav>`;
const redirect = (to, headers = {}) => new Response(null, { status: 303, headers: { location: to, 'cache-control': 'no-store', ...headers } });

function unavailable() {
  return page('Not available', `<div class="card err"><h1>The tab can't be reached right now</h1><p>Try again in a minute. If it keeps happening, tell a board member, and take what you need: it can go on your tab later.</p></div>`, { status: 503 });
}

function setupPage(env, { next = '/balance', error = '', email = '' } = {}) {
  const site = env.TURNSTILE_SITE_KEY ? `<div class="cf-turnstile" data-sitekey="${esc(env.TURNSTILE_SITE_KEY)}" data-action="tab"></div>` : '';
  return page('Set up this phone', `
<h1>Set up this phone</h1>
<p>Once, on each phone you use. Type the email on your CGW membership and we'll email you a code.</p>
${error ? `<div class="card err">${esc(error)}</div>` : ''}
<form method="post" action="/setup" class="card">
<input type="hidden" name="next" value="${esc(safeNext(next))}">
<label for="email">Your member email</label>
<input id="email" name="email" type="email" autocomplete="email" inputmode="email" required value="${esc(email)}">
${site}
<button type="submit">Email me a code</button>
</form>
<p class="muted">Not a member yet? Join at columbiagadgetworks.org.</p>`, { turnstile: Boolean(site), status: error ? 400 : 200 });
}

function codePage({ ticket, next, email, error = '' }) {
  return page('Enter your code', `
<h1>Check your email</h1>
<p>If <strong>${esc(email)}</strong> is on a membership, a 6-digit code is on its way (subject "Member tab code"). It works for 15 minutes.</p>
${error ? `<div class="card err">${esc(error)}</div>` : ''}
<form method="post" action="/setup/code" class="card">
<input type="hidden" name="ticket" value="${esc(ticket)}">
<input type="hidden" name="next" value="${esc(safeNext(next))}">
<input type="hidden" name="email" value="${esc(email)}">
<label for="code">Code</label>
<input id="code" name="code" class="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required autofocus>
<button type="submit">Set up this phone</button>
</form>
<p class="muted">No email after a few minutes? Check spam, or <a href="/setup?next=${encodeURIComponent(safeNext(next))}">try again</a>. The code only goes to the email on your member card.</p>`, { status: error ? 400 : 200 });
}

function historyList(history, { undo = true, back = '/balance' } = {}) {
  if (!history?.length) return '<p class="muted">Nothing yet.</p>';
  return `<ul class="list">${history.map((h) => {
    const amt = Number(h.amount);
    const undoBtn = undo && h.undoable ? `<form method="post" action="/undo"><input type="hidden" name="id" value="${Number(h.id)}"><input type="hidden" name="back" value="${esc(back)}"><button class="small alt" type="submit">Undo</button></form>` : '';
    return `<li><span><span class="${h.undone ? 'undone' : ''}">${esc(h.label)}</span><br><span class="muted">${esc(when(h.at))}</span></span>${undoBtn}<span class="amt ${amt > 0 ? 'plus' : ''}">${amt > 0 ? '+' : ''}${money(amt)}</span></li>`;
  }).join('')}</ul>`;
}

// ---------------------------------------------------------------- the handler

export async function handleTab(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (!joinConfigured(env)) return unavailable();

  if (request.method === 'POST') {
    // Forms only come from these pages; the cookie is SameSite=Lax as well.
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) return page('Refused', '<div class="card err">That form came from another site.</div>', { status: 403 });
  } else if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405 });
  }

  const token = readCookie(request);
  const ip = request.headers.get('CF-Connecting-IP') || '';

  if (path === '/') return redirect('/balance');

  // ---- setting a phone up
  if (path === '/setup' && request.method !== 'POST') {
    if (token) {
      const r = await dolibarr(env, 'tabstate', { token });
      if (r.data?.ok) {
        return page('This phone', `
<h1>This phone is set up</h1>
<div class="card"><p>It's set up for <strong>${esc(r.data.firstname)}</strong>. Tap any tag to buy.</p>
<form method="post" action="/forget"><button class="alt" type="submit">Not you? Forget this phone</button></form></div>
${nav('/setup')}`);
      }
    }
    return setupPage(env, { next: url.searchParams.get('next') || '/balance' });
  }
  if (path === '/setup' && request.method === 'POST') {
    const f = await form(request);
    if (!f) return setupPage(env, { error: 'Something went wrong. Try again.' });
    const email = str(f.get('email'), 200).toLowerCase();
    const next = safeNext(f.get('next'));
    if (!EMAIL_RE.test(email)) return setupPage(env, { next, email, error: 'That doesn\'t look like an email address.' });
    const ts = await verifyTurnstile(request, env, f.get('cf-turnstile-response'), 'tab');
    if (!ts.ok) return setupPage(env, { next, email, error: 'Please wait for the check above the button to finish, then try again.' });
    if (await limited(env, `rltc:${ip}`, CODES_PER_HOUR)) return setupPage(env, { next, email, error: 'Too many codes asked for from here. Try again in an hour.' });
    const r = await dolibarr(env, 'tabcode', { email, ip });
    if (!r.data?.ok || !TICKET_RE.test(r.data.ticket || '')) return unavailable();
    return codePage({ ticket: r.data.ticket, next, email });
  }
  if (path === '/setup/code' && request.method === 'POST') {
    const f = await form(request);
    if (!f) return setupPage(env, { error: 'Something went wrong. Try again.' });
    const ticket = str(f.get('ticket'), 48);
    const next = safeNext(f.get('next'));
    const email = str(f.get('email'), 200);
    if (!TICKET_RE.test(ticket)) return setupPage(env, { next, email, error: 'Something went wrong. Ask for a new code.' });
    if (await limited(env, `rltv:${ip}`, CHECKS_PER_HOUR)) return codePage({ ticket, next, email, error: 'Too many tries from here. Try again in an hour.' });
    const r = await dolibarr(env, 'tabverify', { ticket, code: str(f.get('code'), 12), label: deviceLabel(request.headers.get('user-agent')) });
    if (r.data?.ok && TOKEN_RE.test(r.data.token || '')) return redirect(next, { 'set-cookie': setCookie(r.data.token) });
    if (r.data?.error === 'code') return codePage({ ticket, next, email, error: 'That code didn\'t work. Codes last 15 minutes and allow 5 tries; you can ask for a new one.' });
    return unavailable();
  }

  // ---- everything else needs a known phone
  if (path === '/forget' && request.method === 'POST') {
    const f = await form(request);
    const device = Number(f?.get('device') || 0) || 0;
    if (token) await dolibarr(env, 'tabforget', { token, device });
    if (device) return redirect('/balance');
    return redirect('/setup', { 'set-cookie': clearCookie() });
  }

  const m = path.match(/^\/p\/([^/]+)$/);
  const slug = m ? decodeURIComponent(m[1]).toLowerCase() : '';
  if (m && !SLUG_RE.test(slug)) return notFound();
  if (!m && !['/balance', '/add', '/undo'].includes(path)) return notFound();

  const next = m ? `/p/${slug}` : path === '/add' ? '/add' : '/balance';
  if (!token) return path === '/undo' ? redirect('/setup') : setupPage(env, { next });

  // Buying.
  let notice = '';
  if (m && request.method === 'POST') {
    const f = await form(request);
    const nonce = str(f?.get('nonce'), 64);
    const qty = Math.min(MAX_QTY, Math.max(1, parseInt(f?.get('qty') || '1', 10) || 1));
    const r = await dolibarr(env, 'tabbuy', { token, product: slug, nonce, qty });
    if (r.data?.ok) return redirect(`/p/${slug}?done=${Number(r.data.id)}`);
    if (r.data?.error === 'device') return setupPage(env, { next });
    if (r.data?.error === 'funds') notice = `<div class="card err">Not enough on your tab: that's ${money(r.data.price)} and you have ${money(r.data.balance)}. <a href="/add">Add funds</a>.</div>`;
    else if (r.data?.error === 'inactive') notice = '<div class="card err">Your membership isn\'t active, so the tab can\'t be used to buy.</div>';
    else if (r.data?.error === 'product') return notFound();
    else if (r.data?.error === 'invalid') notice = '<div class="card err">Something went wrong. Reload the page and try again.</div>';
    else return unavailable();
  }

  if (path === '/undo') {
    if (request.method !== 'POST') return redirect('/balance');
    const f = await form(request);
    const back = /^\/p\/[a-z0-9_-]{1,64}$/i.test(f?.get('back') || '') ? f.get('back') : '/balance';
    const r = await dolibarr(env, 'tabundo', { token, id: Number(f?.get('id') || 0) });
    if (r.data?.error === 'device') return setupPage(env, { next: back });
    if (r.data?.error === 'late') return redirect(`${back}?late=1`);
    if (!r.data?.ok && r.data?.error !== 'notfound') return unavailable();
    return redirect(`${back}?undone=1`);
  }

  const r = await dolibarr(env, 'tabstate', { token, ...(m ? { product: slug } : {}) });
  if (r.data?.error === 'device') return setupPage(env, { next });
  if (!r.data?.ok) return unavailable();
  const s = r.data;
  const balance = Number(s.balance) || 0;

  if (url.searchParams.get('undone')) notice = '<div class="card ok">Undone. The money is back on your tab.</div>';
  if (url.searchParams.get('late')) notice = '<div class="card warn">Too late to undo that one from here. Ask a board member to fix it.</div>';

  if (m) {
    if (!s.product) return notFound();
    const p = s.product;
    const done = Number(url.searchParams.get('done') || 0);
    if (done) {
      const h = (s.history || []).find((x) => Number(x.id) === done);
      if (h && !h.undone) {
        notice = `<div class="card ok"><strong>Got it: ${esc(h.label)}, ${money(-h.amount)}.</strong><br>Your tab: ${money(balance)}.
${h.undoable ? `<form method="post" action="/undo" style="margin-top:.6rem"><input type="hidden" name="id" value="${done}"><input type="hidden" name="back" value="/p/${esc(slug)}"><button class="alt" type="submit">Oops, undo</button></form>` : ''}</div>`;
      }
    }
    let buy;
    if (!s.active) buy = '<div class="card err">Your membership isn\'t active, so the tab can\'t be used to buy.</div>';
    else if (balance - p.price < -(Number(s.overdraft) || 0) - 0.005) buy = `<div class="card warn">Not enough on your tab for this.</div><a class="btn" href="/add">Add funds</a>`;
    else {
      const max = Math.min(MAX_QTY, p.price > 0 ? Math.floor((balance + (Number(s.overdraft) || 0) + 0.005) / p.price) : MAX_QTY);
      const options = Array.from({ length: Math.max(1, max) }, (_, i) => `<option value="${i + 1}">${i + 1}${i ? ` (${money(p.price * (i + 1))})` : ''}</option>`).join('');
      buy = `<form method="post" action="/p/${esc(slug)}">
<input type="hidden" name="nonce" value="${crypto.randomUUID()}">
${max > 1 ? `<label for="qty">How many</label><select id="qty" name="qty">${options}</select>` : ''}
<button type="submit">Buy for ${money(p.price)}${max > 1 ? ' each' : ''}</button></form>`;
    }
    return page(p.label, `${notice}
<h1>${esc(p.label)}</h1>
<div class="price">${money(p.price)}</div>
<div class="card">${esc(s.firstname)}, your tab: <span class="bal">${money(balance)}</span></div>
${buy}
${nav('')}`);
  }

  if (path === '/add') {
    const go = /^https?:\/\//i.test(s.topup_url || '')
      ?`<a class="btn" href="${esc(topupLink(s.topup_url, s.email))}" rel="noopener">Add funds on Givebutter</a>
<p class="muted">Your membership email, <strong>${esc(s.email)}</strong>, is filled in on Givebutter. Keep it, or the money won't find your tab. It shows up here within a minute or two (at most an hour), and you get an email.</p>`
      : '<div class="card warn">Adding funds online isn\'t set up yet. Ask a board member.</div>';
    return page('Add funds', `${notice}
<h1>Add funds</h1>
<div class="card">${esc(s.firstname)}, your tab: <span class="bal">${money(balance)}</span></div>
${go}
${nav('/add')}`);
  }

  // /balance
  const devices = (s.devices || []).map((d) => `<li><span>${esc(d.label)}${d.this ? ' <span class="muted">(this phone)</span>' : ''}<br><span class="muted">since ${esc(d.since)}</span></span>
<form method="post" action="/forget">${d.this ? '' : `<input type="hidden" name="device" value="${Number(d.id)}">`}<button class="small alt" type="submit">Forget</button></form></li>`).join('');
  return page('My tab', `${notice}
<h1>Hi ${esc(s.firstname)}</h1>
<div class="card">Your tab: <span class="bal">${money(balance)}</span>${s.active ? '' : '<p class="muted">Your membership isn\'t active, so the tab can\'t be used to buy right now.</p>'}</div>
<a class="btn" href="/add">Add funds</a>
<h2>Latest</h2>
<div class="card">${historyList(s.history)}</div>
<h2>Phones set up</h2>
<div class="card"><ul class="list">${devices}</ul></div>
${nav('/balance')}`);
}

function notFound() {
  return page('Not found', `<div class="card warn"><h1>Nothing for sale here</h1><p>This tag isn't linked to anything on the tab right now. Tell a board member which tag you tapped.</p></div>${nav('')}`, { status: 404 });
}
