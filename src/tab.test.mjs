// Tests for the member tab pages in tab.js.
// Run from the repository root with:  node src/tab.test.mjs
// No dependencies and no test runner. Dolibarr is a fake fetch, so this checks what
// the Worker sends, shows and refuses, not Dolibarr's own rules (the module's
// sandbox test e2e-tab.mjs covers those).
import { handleTab, isTabHost, deviceLabel, money, topupLink } from './tab.js';
import worker from './index.js';

let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  ' + detail : ''}`); }
}

const TOKEN = 'a'.repeat(64);
const TICKET = 'b'.repeat(48);
const kv = () => {
  const m = new Map();
  return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); } };
};
const env = (extra = {}) => ({ DOLIBARR_URL: 'https://dolibarr.example.test', DOLIBARR_API_KEY: 'k', SUBSCRIBERS: kv(), ...extra });

const state = (over = {}) => ({
  ok: true, firstname: 'Alice', active: true, balance: 5, overdraft: 0, topup_url: 'https://givebutter.com/tabtop', email: 'alice@example.test',
  product: { slug: 'soda', label: 'Soda', price: 1.25 },
  history: [{ id: 7, kind: 'welcome', label: 'Starting credit', amount: 5, at: '2026-12-05T15:00:00Z', undone: false, undoable: false }],
  devices: [{ id: 3, label: 'iPhone Safari', since: '2026-12-05', this: true }],
  ...over,
});

function fakeDolibarr(answers) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const action = new URL(url).searchParams.get('action');
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push({ action, body });
    let a = answers[action] || { json: { ok: true } };
    if (typeof a === 'function') a = a(body);
    return new Response(JSON.stringify(a.json), { status: a.status || 200, headers: { 'content-type': 'application/json' } });
  };
  return calls;
}

const HOST = 'https://tab.columbiagadgetworks.org';
const get = (path, cookie = true) => new Request(HOST + path, { headers: cookie ? { cookie: `other=1; cgw_tab=${TOKEN}` } : {} });
const post = (path, fields, { cookie = true, origin = HOST } = {}) => new Request(HOST + path, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie: `cgw_tab=${TOKEN}` } : {}), ...(origin ? { origin } : {}), 'CF-Connecting-IP': '203.0.113.5', 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1' },
  body: new URLSearchParams(fields).toString(),
});
const read = async (res) => ({ status: res.status, html: await res.text(), headers: res.headers });

// ---- hosts and helpers
check('tab.* is the tab host', isTabHost('tab.columbiagadgetworks.org', {}));
check('the website is not', !isTabHost('columbiagadgetworks.org', {}));
check('TAB_HOST for wrangler dev', isTabHost('localhost', { TAB_HOST: 'localhost' }));
check('device label iPhone Safari', deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1') === 'iPhone Safari');
check('device label Android Chrome', deviceLabel('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36') === 'Android Chrome');
check('money', money(-2.5) === '-$2.50' && money(3) === '$3.00');

// ---- no cookie: the setup form, keeping where to go back to
{
  const calls = fakeDolibarr({});
  const r = await read(await handleTab(get('/p/soda', false), env()));
  check('no cookie: setup form', r.status === 200 && r.html.includes('Email me a code') && r.html.includes('value="/p/soda"'));
  check('no cookie: Dolibarr not asked', calls.length === 0);
  check('pages are not cached', r.headers.get('cache-control') === 'no-store');
  check('pages cannot be framed', r.headers.get('x-frame-options') === 'DENY');
}

// ---- product page
{
  const calls = fakeDolibarr({ tabstate: { json: state() } });
  const r = await read(await handleTab(get('/p/SODA'), env()));
  check('product page: name, price, balance', r.html.includes('<h1>Soda</h1>') && r.html.includes('$1.25') && r.html.includes('$5.00') && r.html.includes('Alice'));
  check('product page: buy form with a nonce', /name="nonce" value="[0-9a-f-]{36}"/.test(r.html) && r.html.includes('action="/p/soda"'));
  check('product page: asks for the product in lower case', calls[0].action === 'tabstate' && calls[0].body.product === 'soda' && calls[0].body.token === TOKEN);
  check('product page: up to 4 at $5.00', r.html.includes('<option value="4">') && !r.html.includes('<option value="5">'));
}
{
  fakeDolibarr({ tabstate: { json: state({ balance: 1 }) } });
  const r = await read(await handleTab(get('/p/soda'), env()));
  check('not enough money: no Buy, Add funds instead', !r.html.includes('name="nonce"') && r.html.includes('href="/add"') && r.html.includes('Not enough'));
}
{
  fakeDolibarr({ tabstate: { json: state({ product: null }) } });
  const r = await read(await handleTab(get('/p/nothing'), env()));
  check('unknown product: 404', r.status === 404);
}
{
  const calls = fakeDolibarr({});
  const r = await read(await handleTab(get('/p/bad%20slug!'), env()));
  check('a malformed product: 404 without asking Dolibarr', r.status === 404 && calls.length === 0);
}
{
  fakeDolibarr({ tabstate: { status: 403, json: { ok: false, error: 'device' } } });
  const r = await read(await handleTab(get('/p/soda'), env()));
  check('forgotten phone: setup form again', r.html.includes('Email me a code'));
}
{
  fakeDolibarr({ tabstate: { json: state({ active: false }) } });
  const r = await read(await handleTab(get('/p/soda'), env()));
  check('inactive member: no Buy', !r.html.includes('name="nonce"') && r.html.includes('isn\'t active'));
}

// ---- buying
{
  const calls = fakeDolibarr({ tabbuy: { json: { ok: true, id: 42, balance: 3.75 } } });
  const res = await handleTab(post('/p/soda', { nonce: '11111111-2222-3333-4444-555555555555', qty: '2' }), env());
  check('buy: redirects to the page with done', res.status === 303 && res.headers.get('location') === '/p/soda?done=42');
  check('buy: sends token, product, nonce, qty', calls[0].action === 'tabbuy' && calls[0].body.token === TOKEN && calls[0].body.product === 'soda' && calls[0].body.qty === 2 && calls[0].body.nonce.length === 36);
}
{
  const calls = fakeDolibarr({ tabbuy: { json: { ok: true, id: 42 } } });
  await handleTab(post('/p/soda', { nonce: '11111111-2222-3333-4444-555555555555', qty: '99' }), env());
  check('buy: quantity capped at 6', calls[0].body.qty === 6);
}
{
  fakeDolibarr({ tabbuy: { status: 402, json: { ok: false, error: 'funds', balance: 1, price: 1.25 } }, tabstate: { json: state({ balance: 1 }) } });
  const r = await read(await handleTab(post('/p/soda', { nonce: '11111111-2222-3333-4444-555555555555' }), env()));
  check('buy without the money: says so', r.html.includes('Not enough on your tab: that\'s $1.25 and you have $1.00'));
}
{
  const calls = fakeDolibarr({});
  const r = await handleTab(post('/p/soda', { nonce: 'x' }, { origin: 'https://evil.example' }), env());
  check('a form from another site is refused', r.status === 403 && calls.length === 0);
}
{
  const h = [{ id: 42, kind: 'buy', label: 'Soda', amount: -1.25, at: '2026-12-05T15:00:00Z', undone: false, undoable: true }];
  fakeDolibarr({ tabstate: { json: state({ balance: 3.75, history: h }) } });
  const r = await read(await handleTab(get('/p/soda?done=42'), env()));
  check('after buying: confirmation and Undo', r.html.includes('Got it: Soda, $1.25') && r.html.includes('Oops, undo') && r.html.includes('name="id" value="42"'));
}

// ---- undo
{
  const calls = fakeDolibarr({ tabundo: { json: { ok: true, balance: 5 } } });
  const res = await handleTab(post('/undo', { id: '42', back: '/p/soda' }), env());
  check('undo: back to the product', res.status === 303 && res.headers.get('location') === '/p/soda?undone=1' && calls[0].body.id === 42);
}
{
  fakeDolibarr({ tabundo: { status: 409, json: { ok: false, error: 'late' } } });
  const res = await handleTab(post('/undo', { id: '42', back: 'https://evil.example' }), env());
  check('undo too late, and never back to another site', res.headers.get('location') === '/balance?late=1');
}

// ---- setting a phone up
{
  const calls = fakeDolibarr({ tabcode: { json: { ok: true, ticket: TICKET } } });
  const r = await read(await handleTab(post('/setup', { email: 'Alice@Example.test', next: '/p/soda' }, { cookie: false }), env()));
  check('email: code page with the ticket', r.html.includes(`value="${TICKET}"`) && r.html.includes('alice@example.test') && r.html.includes('value="/p/soda"'));
  check('email: Dolibarr asked with the address and IP', calls[0].action === 'tabcode' && calls[0].body.email === 'alice@example.test' && calls[0].body.ip === '203.0.113.5');
}
{
  const calls = fakeDolibarr({});
  const r = await read(await handleTab(post('/setup', { email: 'not-an-email' }, { cookie: false }), env()));
  check('bad email: refused without asking Dolibarr', r.status === 400 && calls.length === 0);
}
{
  const e = env();
  fakeDolibarr({ tabcode: { json: { ok: true, ticket: TICKET } } });
  for (let i = 0; i < 10; i++) await handleTab(post('/setup', { email: 'a@example.test' }, { cookie: false }), e);
  const calls = fakeDolibarr({ tabcode: { json: { ok: true, ticket: TICKET } } });
  const r = await read(await handleTab(post('/setup', { email: 'a@example.test' }, { cookie: false }), e));
  check('codes: limited per IP', r.html.includes('Too many codes') && calls.length === 0);
}
{
  fakeDolibarr({});
  globalThis.fetch = async (url) => {
    if (String(url).includes('turnstile')) return Response.json({ success: false, 'error-codes': ['invalid-input-response'] });
    throw new Error('Dolibarr must not be asked');
  };
  const r = await read(await handleTab(post('/setup', { email: 'a@example.test', 'cf-turnstile-response': 'bad' }, { cookie: false }), env({ TURNSTILE_SECRET: 's', TURNSTILE_SITE_KEY: 'site' })));
  check('turnstile: a failed check stops it', r.status === 400 && r.html.includes('wait for the check'));
}
{
  fakeDolibarr({});
  const r = await read(await handleTab(get('/setup', false), env({ TURNSTILE_SITE_KEY: 'sitekey123' })));
  check('turnstile widget on the email form', r.html.includes('data-sitekey="sitekey123"') && r.headers.get('content-security-policy').includes('challenges.cloudflare.com'));
}
{
  const calls = fakeDolibarr({ tabverify: { json: { ok: true, token: TOKEN, firstname: 'Alice' } } });
  const res = await handleTab(post('/setup/code', { ticket: TICKET, code: '123 456', next: '/p/soda' }, { cookie: false }), env());
  const cookie = res.headers.get('set-cookie') || '';
  check('right code: cookie set, back to the product', res.status === 303 && res.headers.get('location') === '/p/soda' && cookie.startsWith(`cgw_tab=${TOKEN};`));
  check('cookie: HttpOnly, Secure, Lax, a long time', /HttpOnly/.test(cookie) && /Secure/.test(cookie) && /SameSite=Lax/.test(cookie) && /Max-Age=34560000/.test(cookie));
  check('right code: label from the browser', calls[0].body.label === 'iPhone Safari' && calls[0].body.code === '123 456');
}
{
  const res = await handleTab(post('/setup/code', { ticket: TICKET, code: '123456', next: 'https://evil.example/' }, { cookie: false }), env());
  check('never sent to another site after setting up', res.headers.get('location') === '/balance');
}
{
  fakeDolibarr({ tabverify: { status: 400, json: { ok: false, error: 'code' } } });
  const r = await read(await handleTab(post('/setup/code', { ticket: TICKET, code: '000000', next: '/balance' }, { cookie: false }), env()));
  check('wrong code: try again, no cookie', r.html.includes('didn&#39;t work') && r.html.includes(`value="${TICKET}"`));
}

// ---- balance, add funds, forget
{
  fakeDolibarr({ tabstate: { json: state() } });
  const r = await read(await handleTab(get('/balance'), env()));
  check('balance page', r.html.includes('Hi Alice') && r.html.includes('Starting credit') && r.html.includes('iPhone Safari') && r.html.includes('(this phone)'));
}
{
  fakeDolibarr({ tabstate: { json: state() } });
  const r = await read(await handleTab(get('/add'), env()));
  check('add funds: Givebutter link with the email filled in', r.html.includes('href="https://givebutter.com/tabtop?email=alice%40example.test"') && r.html.includes('<strong>alice@example.test</strong>'));
}
check('top-up link keeps its own query', topupLink('https://givebutter.com/x?amount=10', 'a+b@example.test') === 'https://givebutter.com/x?amount=10&email=a%2Bb%40example.test');
check('top-up link keeps an email it already has', topupLink('https://givebutter.com/x?email=staff@example.test', 'a@example.test') === 'https://givebutter.com/x?email=staff@example.test');
check('top-up link without an email is unchanged', topupLink('https://givebutter.com/x', '') === 'https://givebutter.com/x');
{
  fakeDolibarr({ tabstate: { json: state({ topup_url: 'javascript:alert(1)' }) } });
  const r = await read(await handleTab(get('/add'), env()));
  check('add funds: only a web link', !r.html.includes('javascript:'));
}
{
  const calls = fakeDolibarr({});
  const res = await handleTab(post('/forget', {}), env());
  check('forget this phone: cookie cleared', res.headers.get('location') === '/setup' && /cgw_tab=;/.test(res.headers.get('set-cookie') || '') && calls[0].action === 'tabforget');
}
{
  const calls = fakeDolibarr({});
  const res = await handleTab(post('/forget', { device: '9' }), env());
  check('forget another phone: cookie kept', res.headers.get('location') === '/balance' && !res.headers.get('set-cookie') && calls[0].body.device === 9);
}
{
  const res = await handleTab(get('/'), env());
  check('the bare host goes to the balance', res.headers.get('location') === '/balance');
}
{
  const r = await read(await handleTab(get('/wp-admin'), env()));
  check('anything else: 404', r.status === 404);
}
{
  const r = await read(await handleTab(get('/balance'), { SUBSCRIBERS: kv() }));
  check('without Dolibarr settings: unavailable', r.status === 503);
}

// ---- the website keeps its own pages on these paths
{
  let assets = '';
  const r = await worker.fetch(new Request('https://columbiagadgetworks.org/add'), { ASSETS: { fetch: async (req) => { assets = new URL(req.url).pathname; return new Response('site'); } } }, {});
  check('the website\'s /add goes to the site, not the tab', assets === '/add' && (await r.text()) === 'site');
}
{
  fakeDolibarr({ tabstate: { json: state() } });
  const r = await read(await worker.fetch(get('/balance'), env({ ASSETS: { fetch: async () => new Response('site') } }), {}));
  check('the tab host goes to the tab', r.html.includes('Hi Alice'));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
