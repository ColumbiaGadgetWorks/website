// Tests for paying a training from the member tab in training.js: the booking page
// must prove whose tab it is, once per browser.
// Run from the repository root with:  node src/training-book.test.mjs
// No dependencies and no test runner; Dolibarr and Turnstile are a fake fetch.
import { handleTraining } from './training.js';

let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  ' + detail : ''}`); }
}

const SITE = 'https://columbiagadgetworks.org';
const TOKEN = 'a'.repeat(64);
const TICKET = 'b'.repeat(48);
const m = new Map();
const env = {
  DOLIBARR_URL: 'https://dolibarr.example.test', DOLIBARR_API_KEY: 'k',
  SUBSCRIBERS: { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); } },
};
let calls = [];
let answers = {};
globalThis.fetch = async (url, init) => {
  const action = new URL(url).searchParams.get('action');
  calls.push({ action, body: JSON.parse(init.body) });
  const a = answers[action] || { json: { ok: true } };
  return new Response(JSON.stringify(a.json), { status: a.status || 200, headers: { 'content-type': 'application/json' } });
};
async function post(route, body, { cookie = '', origin = SITE } = {}) {
  calls = [];
  const path = `/api/training/${route}`;
  const res = await handleTraining(new Request(SITE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '203.0.113.5', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0 Safari/537.36', ...(origin ? { origin } : {}), ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  }), env, {}, path);
  return { status: res.status, cookie: res.headers.get('set-cookie') || '', json: await res.json() };
}

// A session for alice, made the way the page gets one (Turnstile is off without a secret).
answers = { trainee: { json: { ok: true, kind: 'member', needs: [] } } };
const { session } = (await post('trainee', { email: 'alice@example.test' })).json;
check('a session for the typed email', Boolean(session));
const book = { session, tool: 'saw', start: '2027-01-07T18:00:00Z', pay: 'tab' };

answers = { book: { status: 403, json: { ok: false, error: 'device' } } };
let r = await post('book', book);
check('no cookie: Dolibarr is asked with an empty token', calls[0].body.tab_token === '' && calls[0].body.pay === 'tab');
check('no cookie: the page hears device', r.status === 403 && r.json.error === 'device');
await post('book', { ...book, tab_token: TOKEN });
check('a token in the request itself is ignored', calls[0].body.tab_token === '');

answers = { tabcode: { json: { ok: true, ticket: TICKET } } };
r = await post('tabcode', { session, email: 'mallory@example.test' });
check('the code goes to the email of the session', calls[0].body.email === 'alice@example.test' && r.json.ticket === TICKET);
r = await post('tabcode', { session: 'nonsense' });
check('no session: no code', r.status === 401 && calls.length === 0);

answers = { tabverify: { status: 400, json: { ok: false, error: 'code' } } };
r = await post('tabverify', { session, ticket: TICKET, code: '000000' });
check('a wrong code: no cookie', r.json.error === 'code' && r.cookie === '');
answers = { tabverify: { json: { ok: true, token: TOKEN, firstname: 'Alice' } } };
r = await post('tabverify', { session, ticket: TICKET, code: '123456' });
check('the right code: remembered in an HttpOnly cookie', r.json.ok && r.cookie.startsWith(`cgw_tab=${TOKEN};`) && /HttpOnly/.test(r.cookie) && /Secure/.test(r.cookie) && /Max-Age=\d{8}/.test(r.cookie));
check('the token is not in the answer', !JSON.stringify(r.json).includes(TOKEN));
check('the browser is named', calls[0].body.label === 'Windows Chrome (training)');

answers = { book: { json: { ok: true, paid: true } } };
await post('book', book, { cookie: `x=1; cgw_tab=${TOKEN}` });
check('a remembered browser: its token goes along', calls[0].body.tab_token === TOKEN);
await post('book', { ...book, pay: 'venmo' }, { cookie: `cgw_tab=${TOKEN}` });
check('other ways to pay: no token sent', !('tab_token' in calls[0].body));
for (const route of ['book', 'tabcode', 'tabverify']) {
  r = await post(route, { ...book, ticket: TICKET, code: '123456' }, { cookie: `cgw_tab=${TOKEN}`, origin: 'https://evil.example' });
  check(`${route} from another site is refused`, r.status === 403 && calls.length === 0);
}
for (let i = 0; i < 12; i++) r = await post('tabcode', { session });
check('asking for codes is limited', r.status === 429 && r.json.error === 'slow');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
