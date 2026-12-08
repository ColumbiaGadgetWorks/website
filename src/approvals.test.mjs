// Tests for Discord approvals (approvals.js) and their route through the Worker.
// Run from the repository root with:  node src/approvals.test.mjs
// No dependencies and no test runner. Discord and Dolibarr are a fake fetch, so this
// checks what the Worker sends to each; the module's sandbox test e2e-discord.mjs
// covers Dolibarr's side.
import worker from './index.js';

let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  ' + detail : ''}`); }
}

const KEY = 'dolibarr-key';
const CHANNEL = '100000000000000001';
const GUILD = '100000000000000002';
const USER = '100000000000000003';
const TOKEN = 'c'.repeat(32);

// ---------- fakes ----------

let calls = [];
let routes = [];
const on = (method, re, answer) => routes.push({ method, re, answer });
function reset() {
  calls = [];
  routes = [];
  on('GET', /\/channels\/100000000000000001$/, () => [200, { id: CHANNEL, guild_id: GUILD }]);
}
globalThis.fetch = async (url, init = {}) => {
  const method = init.method || 'GET';
  const u = String(url);
  let body = init.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* text */ } }
  calls.push({ method, url: u, body, headers: init.headers || {} });
  for (const r of routes) {
    if (r.method === method && r.re.test(u)) {
      const [status, data] = r.answer(body, u);
      return new Response(data === undefined ? null : JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    }
  }
  return new Response('{"message":"no route"}', { status: 404 });
};
const find = (method, re) => calls.filter((c) => c.method === method && re.test(c.url));

const env = (extra = {}) => ({ DISCORD_BOT_TOKEN: 'bot', DOLIBARR_URL: 'https://dolibarr.example.test', DOLIBARR_API_KEY: KEY, ...extra });
const waits = [];
const ctx = { waitUntil: (p) => waits.push(p) };
const settle = async () => { while (waits.length) await waits.shift(); };

const notify = (body, key = KEY) => worker.fetch(new Request('https://columbiagadgetworks.org/api/discord/notify', {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-onboarding-key': key }, body: JSON.stringify(body),
}), env(), ctx);

const card = {
  title: 'Please decide: PR2612-0001 $30.00 from Woodworking', url: 'https://dolibarr.example.test/custom/onboarding/public/purchase.php?p=1',
  description: 'Glue', color: 0x2f6fb0, fields: [{ name: 'Amount', value: '$30.00' }, { name: 'Empty', value: '' }],
  buttons: [{ action: 'approve', label: 'Approve', style: 'success' }, { action: 'reject', label: 'Reject', style: 'danger', reason: 1 }],
};
const askBody = (over = {}) => ({ type: 'ask', channel: CHANNEL, person: { user_id: USER, username: '' }, token: TOKEN, thread_name: 'PR2612-0001', card, files: [], ...over });
function discordOk() {
  on('POST', /\/channels\/100000000000000001\/threads$/, () => [201, { id: '200000000000000001' }]);
  on('PUT', /\/thread-members\//, () => [204]);
  on('POST', /\/channels\/200000000000000001\/messages$/, () => [200, { id: '300000000000000001' }]);
}

// ---------- notify: ask ----------

reset();
check('a wrong key is refused', (await notify(askBody(), 'nope')).status === 401);
check('nothing reached Discord', calls.length === 0);

reset();
discordOk();
let r = await notify(askBody());
let d = await r.json();
check('ask: ok with the ids', r.status === 200 && d.ok && d.user_id === USER && d.thread_id === '200000000000000001' && d.message_id === '300000000000000001', JSON.stringify(d));
const made = find('POST', /\/threads$/)[0];
check('ask: a private thread no one else can be invited to', made && made.body.type === 12 && made.body.invitable === false && made.body.name === 'PR2612-0001');
check('ask: only the person is added', find('PUT', /\/thread-members\//).length === 1 && find('PUT', /\/thread-members\//)[0].url.endsWith(`/${USER}`));
let msg = find('POST', /\/200000000000000001\/messages$/)[0].body;
check('ask: the person is mentioned, and only them', msg.content === `<@${USER}>` && JSON.stringify(msg.allowed_mentions) === JSON.stringify({ users: [USER] }));
check('ask: the card is the embed, empty fields left out', msg.embeds[0].title === card.title && msg.embeds[0].url === card.url && msg.embeds[0].fields.length === 1);
const btns = msg.components[0].components;
check('ask: buttons carry the token and action', btns[0].custom_id === `apv:${TOKEN}:approve` && btns[0].style === 3 && btns[1].custom_id === `apv:${TOKEN}:reject:r` && btns[1].style === 4);
check('ask: the bot token is used', find('POST', /\/threads$/)[0].headers.authorization === 'Bot bot');

reset();
discordOk();
r = await notify(askBody({ files: [{ name: 'receipt 1.png', mime: 'image/png', data: Buffer.from('PNGDATA').toString('base64') }] }));
const up = find('POST', /\/200000000000000001\/messages$/)[0];
check('ask with files: a multipart upload', r.status === 200 && up.body instanceof FormData);
const pj = JSON.parse(up.body.get('payload_json'));
const blob = up.body.get('files[0]');
check('ask with files: the file and its name', pj.attachments[0].filename === 'receipt 1.png' && blob && (await blob.text()) === 'PNGDATA' && blob.type === 'image/png');

reset();
on('POST', /\/channels\/100000000000000001\/threads$/, () => [201, { id: '200000000000000001' }]);
on('PUT', /\/thread-members\//, () => [204]);
let posts = 0;
on('POST', /\/channels\/200000000000000001\/messages$/, () => (++posts === 1 ? [413, { message: 'Request entity too large' }] : [200, { id: '300000000000000009' }]));
r = await notify(askBody({ files: [{ name: 'big.pdf', mime: 'application/pdf', data: 'QUJD' }] }));
d = await r.json();
check('files Discord will not take: posted without them, with a note', d.ok && d.message_id === '300000000000000009' && /too big/.test(find('POST', /messages$/)[1].body.embeds[0].footer.text));

reset();
discordOk();
on('GET', /\/guilds\/100000000000000002\/members\/search/, () => [200, [{ user: { id: '100000000000000099', username: 'roy.boss2' } }, { user: { id: '100000000000000098', username: 'roy.boss' } }]]);
r = await notify(askBody({ person: { user_id: '', username: '@Roy.Boss' } }));
d = await r.json();
check('found by handle: the exact username, not a near one', d.ok && d.user_id === '100000000000000098', JSON.stringify(d));
check('found by handle: searched in the channel\'s server', /\/guilds\/100000000000000002\/members\/search\?query=roy.boss&/.test(find('GET', /search/)[0].url));

reset();
on('GET', /search/, () => [200, []]);
r = await notify(askBody({ person: { user_id: '', username: 'nobody' } }));
check('not in the server: no-user, and no thread made', r.status === 404 && (await r.json()).error === 'no-user' && find('POST', /threads$/).length === 0);

reset();
on('POST', /\/threads$/, () => [201, { id: '200000000000000001' }]);
on('PUT', /\/thread-members\//, () => [403, { message: 'Missing Access' }]);
on('DELETE', /\/channels\/200000000000000001$/, () => [200, {}]);
r = await notify(askBody());
check('cannot be added: the empty thread is deleted, no-user', r.status === 404 && find('DELETE', /\/channels\/200000000000000001$/).length === 1);

reset();
r = await notify(askBody({ token: 'not-a-token' }));
check('a bad token is refused', r.status === 400);

// ---------- notify: close ----------

reset();
on('GET', /\/channels\/200000000000000001\/messages\/300000000000000001$/, () => [200, { id: '300000000000000001', embeds: [{ type: 'rich', title: 'Please decide', fields: [{ name: 'Amount', value: '$3' }] }] }]);
on('PATCH', /\/messages\/300000000000000001$/, () => [200, {}]);
on('PATCH', /\/channels\/200000000000000001$/, () => [200, {}]);
r = await notify({ type: 'close', items: [{ thread_id: '200000000000000001', message_id: '300000000000000001', text: 'Approved by email.' }, { thread_id: 'x', message_id: 'y' }] });
d = await r.json();
const edit = find('PATCH', /\/messages\//)[0].body;
check('close: one message updated', d.ok && d.done === 1);
check('close: buttons gone, what happened added', edit.components.length === 0 && edit.embeds[0].fields.at(-1).name === 'Decided' && edit.embeds[0].fields.at(-1).value === 'Approved by email.' && edit.embeds[0].fields[0].name === 'Amount');
check('close: the thread is archived', find('PATCH', /\/channels\/200000000000000001$/)[0].body.archived === true);

// ---------- notify: alert ----------

reset();
on('POST', /\/channels\/100000000000000001\/threads$/, () => [201, { id: '400000000000000001' }]);
on('PUT', /\/thread-members\//, () => [204]);
on('POST', /\/channels\/400000000000000001\/messages$/, () => [200, { id: '500000000000000001' }]);
r = await notify({ type: 'alert', channel: CHANNEL, thread_id: '', people: [{ email: 'a@example.test', user_id: USER, username: '' }], title: 'Alert: Website not reaching Dolibarr', text: 'Check the tunnel.' });
d = await r.json();
check('alert: an Alerts thread is made the first time', d.ok && d.thread_id === '400000000000000001' && find('POST', /threads$/)[0].body.name === 'Alerts');
check('alert: the people are told who they are', d.people.length === 1 && d.people[0].email === 'a@example.test' && d.people[0].user_id === USER);
check('alert: red, with a mention', find('POST', /messages$/)[0].body.embeds[0].color === 0xe74c3c && find('POST', /messages$/)[0].body.content === `<@${USER}>`);

reset();
on('GET', /\/channels\/400000000000000001$/, () => [200, { id: '400000000000000001', parent_id: CHANNEL, thread_metadata: { archived: true } }]);
on('PATCH', /\/channels\/400000000000000001$/, () => [200, {}]);
on('PUT', /\/thread-members\//, () => [204]);
on('POST', /\/channels\/400000000000000001\/messages$/, () => [200, { id: '500000000000000002' }]);
r = await notify({ type: 'alert', channel: CHANNEL, thread_id: '400000000000000001', people: [{ email: 'a@example.test', user_id: USER }], title: 'Fixed: it works again', text: 'ok' });
d = await r.json();
check('alert: the same thread next time, unarchived', d.ok && d.thread_id === '400000000000000001' && find('POST', /threads$/).length === 0 && find('PATCH', /400000000000000001$/)[0].body.archived === false);
check('alert: "Fixed" is green', find('POST', /messages$/)[0].body.embeds[0].color === 0x2ecc71);

// ---------- button presses ----------

// Discord signs every interaction; make a key the way the Developer Portal shows it.
const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
const pub = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('hex');
async function interact(body) {
  const text = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = Buffer.from(await crypto.subtle.sign('Ed25519', pair.privateKey, new TextEncoder().encode(ts + text))).toString('hex');
  return worker.fetch(new Request('https://columbiagadgetworks.org/api/discord/interactions', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-signature-ed25519': sig, 'x-signature-timestamp': ts }, body: text,
  }), env({ DISCORD_PUBLIC_KEY: pub }), ctx);
}
const press = (customId, extra = {}) => ({
  type: 3, application_id: '900', token: 'itoken', channel_id: '200000000000000001',
  member: { user: { id: USER } }, data: { custom_id: customId, component_type: 2 },
  message: { id: '300000000000000001', channel_id: '200000000000000001', embeds: [{ title: 'Please decide', fields: [] }] }, ...extra,
});

reset();
on('POST', /dolibarr\.example\.test\/.*action=discorddecide/, () => [200, { ok: true, text: 'Approved. It still needs the president.', final: true }]);
on('PATCH', /\/webhooks\/900\/itoken\/messages\/@original$/, () => [200, {}]);
on('PATCH', /\/channels\/200000000000000001$/, () => [200, {}]);
r = await interact(press(`apv:${TOKEN}:approve`));
d = await r.json();
check('a press is answered at once (no database needed)', d.type === 6);
await settle();
const asked = find('POST', /action=discorddecide/)[0];
check('the press goes to Dolibarr with the token, the action and who pressed', asked && asked.body.token === TOKEN && asked.body.action === 'approve' && asked.body.user === USER && asked.headers['X-Onboarding-Key'] === KEY);
const orig = find('PATCH', /@original$/)[0];
check('the message then says what happened, buttons gone', orig && orig.body.components.length === 0 && /Approved\. It still needs the president/.test(orig.body.embeds[0].fields.at(-1).value));
check('and its thread is archived', find('PATCH', /\/channels\/200000000000000001$/).length === 1);

reset();
on('POST', /action=discorddecide/, () => [403, { ok: false, error: 'not-yours', text: 'Only the person this was sent to can decide it.' }]);
on('POST', /\/webhooks\/900\/itoken$/, () => [200, {}]);
r = await interact(press(`apv:${TOKEN}:approve`, { member: { user: { id: '100000000000000077' } } }));
await settle();
const told = find('POST', /\/webhooks\/900\/itoken$/)[0];
check('someone else pressing: told only them, the message unchanged', told && told.body.flags === 64 && /Only the person/.test(told.body.content) && find('PATCH', /@original/).length === 0);

reset();
r = await interact(press(`apv:${TOKEN}:reject:r`));
d = await r.json();
check('Reject opens a form asking why', d.type === 9 && d.data.custom_id === `apvr:${TOKEN}:reject` && d.data.components[0].components[0].custom_id === 'reason');
check('no decision yet', find('POST', /discorddecide/).length === 0);

reset();
on('POST', /action=discorddecide/, () => [200, { ok: true, text: 'Rejected. The member has been told why.' }]);
on('PATCH', /@original$/, () => [200, {}]);
on('PATCH', /\/channels\//, () => [200, {}]);
r = await interact({ ...press(`apvr:${TOKEN}:reject`), type: 5, data: { custom_id: `apvr:${TOKEN}:reject`, components: [{ type: 1, components: [{ type: 4, custom_id: 'reason', value: 'We have plenty' }] }] } });
d = await r.json();
await settle();
const rej = find('POST', /discorddecide/)[0];
check('the form sends the reason along', d.type === 6 && rej.body.action === 'reject' && rej.body.reason === 'We have plenty');

// ---------- lists and links (trainers, classes, filings) ----------

reset();
on('POST', /\/channels\/100000000000000001\/threads$/, () => [201, { id: '200000000000000001' }]);
on('PUT', /\/thread-members\//, () => [204]);
on('POST', /\/channels\/200000000000000001\/messages$/, () => [200, { id: '300000000000000001' }]);
r = await notify(askBody({ card: {
  title: 'Class list: Laser ornaments', description: 'Who came?',
  buttons: [{ action: 'all', label: 'Everyone came', style: 'success' }, { label: 'Open the filing page', url: 'https://dolibarr.example.test/f?k=1' }, { label: 'Bad', url: 'javascript:alert(1)' }],
  select: { action: 'came', placeholder: 'Who came?', min: 0, max: 9, options: [{ value: '11', label: 'Ann' }, { value: '12', label: 'Bob', default: true }, { value: 'x y', label: 'bad' }] },
} }));
d = await r.json();
let rows = find('POST', /messages$/)[0].body.components;
check('a list: buttons first, then the list', d.ok && rows.length === 2 && rows[1].components[0].type === 3);
check('a link button opens the page and carries no token', rows[0].components[1].style === 5 && rows[0].components[1].url === 'https://dolibarr.example.test/f?k=1' && !rows[0].components[1].custom_id);
check('a link that is not http(s) is left out', rows[0].components.length === 2);
const sel = rows[1].components[0];
check('the list carries the token and action, bad values left out', sel.custom_id === `apv:${TOKEN}:came` && sel.options.length === 2 && sel.options[1].default === true);
check('the list may be left empty, and at most all can be picked', sel.min_values === 0 && sel.max_values === 2);

reset();
on('POST', /action=discorddecide/, () => [200, { ok: true, text: 'Saved: 1 of 2 came.' }]);
on('PATCH', /@original$/, () => [200, {}]);
on('PATCH', /\/channels\//, () => [200, {}]);
r = await interact(press(`apv:${TOKEN}:came`, { data: { custom_id: `apv:${TOKEN}:came`, component_type: 3, values: ['11', 'bad value!'] } }));
d = await r.json();
await settle();
const picked = find('POST', /discorddecide/)[0];
check('a pick sends the values picked (bad ones dropped)', d.type === 6 && picked.body.action === 'came' && JSON.stringify(picked.body.values) === '["11"]');

reset();
r = await interact(press(`apv:${TOKEN}:cant:r`));
d = await r.json();
check('"I can\'t make it" asks for a word to the trainees first, optional', d.type === 9 && d.data.title === 'I can\'t make it' && /trainees/.test(d.data.components[0].components[0].label) && d.data.components[0].components[0].required === false);
r = await interact(press(`apv:${TOKEN}:other:r`));
d = await r.json();
check('"Other" needs a comment for the secretary', d.type === 9 && d.data.components[0].components[0].required === true);

reset();
on('POST', /action=discorddecide/, () => [200, { ok: false, error: 'refused', text: 'Say who came once the class has started. Nothing was saved.' }]);
on('POST', /\/webhooks\/900\/itoken$/, () => [200, {}]);
r = await interact(press(`apv:${TOKEN}:all`));
await settle();
check('too early: told why, the message keeps its buttons', /once the class has started/.test(find('POST', /\/webhooks\/900\/itoken$/)[0]?.body?.content || '') && find('PATCH', /@original/).length === 0);

reset();
on('POST', /action=discorddecide/, () => { throw new Error('down'); });
on('POST', /\/webhooks\/900\/itoken$/, () => [200, {}]);
globalThis.fetch = ((orig) => async (url, init) => (/dolibarr\.example/.test(String(url)) ? Promise.reject(new TypeError('fetch failed')) : orig(url, init)))(globalThis.fetch);
r = await interact(press(`apv:${TOKEN}:approve`));
await settle();
check('Dolibarr down: the person is told, nothing changes', /could not be reached/.test(find('POST', /\/webhooks\/900\/itoken$/)[0]?.body?.content || ''));

reset();
r = await interact(press('fund:something'));
check('other buttons are not ours', (await r.json()).type !== 6);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
