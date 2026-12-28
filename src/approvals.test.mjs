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

const notify = (body, key = KEY, extra = {}) => worker.fetch(new Request('https://columbiagadgetworks.org/api/discord/notify', {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-onboarding-key': key }, body: JSON.stringify(body),
}), env(extra), ctx);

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

// ---------- the off switch ----------

for (const type of ['ask', 'alert', 'post']) {
  reset();
  discordOk();
  const off = await notify(askBody({ type, people: [{ email: 'a@example.test', user_id: USER }], title: 'T', text: 'x' }), KEY, { DISCORD_BOT_MESSAGES: 'off' });
  check(`messages off: ${type} is refused and nothing reaches Discord`, off.status === 503 && (await off.json()).error === 'messages-off' && calls.length === 0);
}

for (const [type, test, status] of [['ask', true, 200], ['ask', 'yes', 503], ['alert', true, 503], ['post', true, 503]]) {
  reset();
  discordOk();
  const res = await notify(askBody({ type, test, people: [{ email: 'a@example.test', user_id: USER }], title: 'T', text: 'x' }), KEY, { DISCORD_BOT_MESSAGES: 'off' });
  check(`messages off: ${type} with test ${test} -> ${status}`, res.status === status && (status === 200) === (calls.length > 0));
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

const ROLE = '100000000000000050';
const MEMBER = /\/guilds\/100000000000000002\/members\/100000000000000003$/;
reset();
discordOk();
on('GET', MEMBER, () => [200, { user: { id: USER }, roles: ['100000000000000051', ROLE] }]);
r = await notify(askBody({ require_role: ROLE }));
d = await r.json();
check('a role is needed and they have it: asked as usual', d.ok && d.thread_id === '200000000000000001' && find('GET', MEMBER).length === 1, JSON.stringify(d));

reset();
discordOk();
on('GET', MEMBER, () => [200, { user: { id: USER }, roles: ['100000000000000051'] }]);
r = await notify(askBody({ require_role: ROLE }));
check('without the role: no-role, and no thread made', r.status === 403 && (await r.json()).error === 'no-role' && find('POST', /threads$/).length === 0 && find('PUT', /thread-members/).length === 0);

reset();
discordOk();
on('GET', MEMBER, () => [404, { message: 'Unknown Member' }]);
r = await notify(askBody({ require_role: ROLE }));
check('no longer in the server: no-role, and no thread made', r.status === 403 && find('POST', /threads$/).length === 0);

reset();
discordOk();
r = await notify(askBody());
check('no role asked for: the member is not looked up', (await r.json()).ok && find('GET', MEMBER).length === 0);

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

// ---------- votes: one thread per voter, posts in the voting channel, the ballot ----------

reset();
on('GET', /\/channels\/200000000000000001$/, () => [200, { id: '200000000000000001', parent_id: CHANNEL, thread_metadata: { archived: true } }]);
on('PATCH', /\/channels\/200000000000000001$/, () => [200, {}]);
on('PUT', /\/thread-members\//, () => [204]);
on('POST', /\/channels\/200000000000000001\/messages$/, () => [200, { id: '300000000000000005' }]);
r = await notify(askBody({ thread_id: '200000000000000001' }));
d = await r.json();
check('ask with their earlier thread: posted there, no new thread', d.ok && d.thread_id === '200000000000000001' && d.message_id === '300000000000000005' && find('POST', /\/threads$/).length === 0, JSON.stringify(d));
check('ask with their earlier thread: unarchived first', find('PATCH', /\/channels\/200000000000000001$/)[0]?.body?.archived === false);

reset();
on('GET', /\/channels\/200000000000000007$/, () => [200, { id: '200000000000000007', parent_id: '100000000000000999' }]);
discordOk();
r = await notify(askBody({ thread_id: '200000000000000007' }));
d = await r.json();
check('a thread from another channel is not reused', d.ok && d.thread_id === '200000000000000001' && find('POST', /\/threads$/).length === 1);

reset();
on('GET', /\/channels\/200000000000000001\/messages\/300000000000000001$/, () => [200, { embeds: [{ title: 'Your ballot' }] }]);
on('PATCH', /\/channels\/200000000000000001\/messages\/300000000000000001$/, () => [200, {}]);
on('PATCH', /\/channels\/200000000000000001$/, () => [200, {}]);
d = await (await notify({ type: 'close', items: [{ thread_id: '200000000000000001', message_id: '300000000000000001', text: 'Voting has closed.', keep: 1 }] })).json();
check('close with keep: the message is settled, the thread stays open', d.ok && d.done === 1 && find('PATCH', /\/channels\/200000000000000001$/).length === 0);

reset();
on('POST', /\/channels\/100000000000000001\/messages$/, () => [200, { id: '300000000000000008' }]);
on('POST', /\/channels\/100000000000000001\/messages\/300000000000000008\/threads$/, () => [201, { id: '200000000000000008' }]);
d = await (await notify({ type: 'post', channel: CHANNEL, title: 'Proposal: dues', text: 'Needs two-thirds. @everyone', url: 'https://github.com/x/y', thread_name: 'Discuss: dues' })).json();
const posted = find('POST', /\/channels\/100000000000000001\/messages$/)[0]?.body;
check('post: in the channel, mentioning no one', d.ok && d.message_id === '300000000000000008' && JSON.stringify(posted.allowed_mentions) === '{"parse":[]}' && posted.embeds[0].title === 'Proposal: dues' && posted.embeds[0].url === 'https://github.com/x/y');
check('post: a public thread to discuss it', d.thread_id === '200000000000000008' && find('POST', /\/threads$/)[0].body.name === 'Discuss: dues');

const BALLOT = {
  ok: true, title: 'Annual meeting 2027', closes: 'Thursday 8 April 2027, 19:00',
  questions: [
    { title: 'Do you ratify the bylaws?', url: 'https://github.com/x/bylaws.md', text: 'Needs two-thirds of votes cast.', options: [{ value: '0', label: 'Yes' }, { value: '1', label: 'No' }, { value: '2', label: 'Abstain' }] },
    { title: 'President (board seat)', text: 'Most votes wins.', options: [{ value: '0', label: 'Val One' }, { value: '1', label: 'Abstain' }] },
  ],
};
const logged = [];
const realLog = { warn: console.warn, error: console.error, log: console.log };
for (const k of ['warn', 'error']) console[k] = (...a) => { logged.push(a.join(' ')); };
const ballotRoutes = () => {
  on('POST', /action=discordballot/, () => [200, BALLOT]);
  on('PATCH', /\/webhooks\/900\/itoken\/messages\/@original$/, () => [200, {}]);
};
const lastScreen = () => find('PATCH', /@original$/).at(-1)?.body;

reset();
ballotRoutes();
r = await interact(press(`apv:${TOKEN}:ballot`));
d = await r.json();
check('Vote: answered at once with a screen only they see', d.type === 5 && d.data.flags === 64);
await settle();
const fetched = find('POST', /action=discordballot/)[0];
check('Vote: the questions come from Dolibarr for that token and person', fetched && fetched.body.token === TOKEN && fetched.body.user === USER);
let screen = lastScreen();
check('Vote: the first question, with its answers and the text link', screen.embeds[0].title === '1 of 2: Do you ratify the bylaws?' && screen.embeds[0].url === 'https://github.com/x/bylaws.md' && screen.components[0].components[0].options.length === 3);
check('Vote: Next waits for an answer', screen.components[1].components[0].label === 'Next' && screen.components[1].components[0].disabled === true);
check('Vote: nothing was decided', find('POST', /action=discorddecide/).length === 0);

reset();
r = await interact(press(`apb:${TOKEN}:s:0:`, { data: { custom_id: `apb:${TOKEN}:s:0:`, component_type: 3, values: ['1'] }, message: { id: '300000000000000099', components: screen.components } }));
d = await r.json();
const next = d.data?.components?.[1]?.components?.[0];
check('a pick: the screen shows it, at once and without Dolibarr', d.type === 7 && calls.length === 0 && d.data.components[0].components[0].options.find((o) => o.default)?.value === '1');
check('a pick: Next now carries it', next && next.custom_id === `apb:${TOKEN}:n:0:1` && next.disabled === false);

reset();
ballotRoutes();
d = await (await interact(press(`apb:${TOKEN}:n:0:1`))).json();
await settle();
screen = lastScreen();
check('Next: the second question, with Back', d.type === 6 && screen.embeds[0].title === '2 of 2: President (board seat)' && screen.components[1].components[0].custom_id === `apb:${TOKEN}:b:1:1` && screen.components[1].components[1].label === 'Check my ballot');

reset();
ballotRoutes();
await interact(press(`apb:${TOKEN}:n:1:10`));
await settle();
screen = lastScreen();
check('after the last question: a page to check the answers', screen.embeds[0].title === 'Check your ballot' && /1\. Do you ratify the bylaws\?: \*\*No\*\*/.test(screen.embeds[0].description) && /2\. President \(board seat\): \*\*Val One\*\*/.test(screen.embeds[0].description));
check('the check page: Back, and Cast with all the answers', screen.components[0].components[0].custom_id === `apb:${TOKEN}:b:2:10` && screen.components[0].components[1].custom_id === `apb:${TOKEN}:c:2:10`);

reset();
ballotRoutes();
await interact(press(`apb:${TOKEN}:b:2:10`));
await settle();
screen = lastScreen();
check('Back: the last question again, its answer still picked', screen.embeds[0].title === '2 of 2: President (board seat)' && screen.components[0].components[0].options.find((o) => o.default)?.value === '0' && screen.components[1].components[1].custom_id === `apb:${TOKEN}:n:1:10`);

reset();
on('POST', /action=discorddecide/, () => [200, { ok: true, text: 'Your ballot was counted. How you voted is not recorded anywhere.', final: true, message_id: '300000000000000001', keep: true }]);
on('PATCH', /\/webhooks\/900\/itoken\/messages\/@original$/, () => [200, {}]);
on('GET', /\/channels\/200000000000000001\/messages\/300000000000000001$/, () => [200, { embeds: [{ title: 'Your ballot: Annual meeting 2027' }] }]);
on('PATCH', /\/channels\/200000000000000001\/messages\/300000000000000001$/, () => [200, {}]);
d = await (await interact(press(`apb:${TOKEN}:c:2:10`))).json();
await settle();
const cast = find('POST', /action=discorddecide/)[0];
check('Cast: Dolibarr gets every answer at once', d.type === 6 && cast.body.action === 'cast' && JSON.stringify(cast.body.values) === '["10"]' && cast.body.token === TOKEN && cast.body.user === USER);
check('Cast: the screen says it was counted, no buttons left', lastScreen().embeds[0].title === 'Your ballot was cast' && lastScreen().components.length === 0);
check('Cast: the Vote button on the card goes, the thread stays open', find('PATCH', /\/channels\/200000000000000001\/messages\/300000000000000001$/)[0]?.body?.components?.length === 0 && find('PATCH', /\/channels\/200000000000000001$/).length === 0);

reset();
on('POST', /action=discorddecide/, () => [200, { ok: false, error: 'refused', text: 'Answer every question (Abstain is an answer). Press Vote to start again.' }]);
on('PATCH', /\/webhooks\/900\/itoken\/messages\/@original$/, () => [200, {}]);
await interact(press(`apb:${TOKEN}:c:2:1`));
await settle();
check('a refused ballot: told why, the card untouched', /Answer every question/.test(lastScreen().content) && find('GET', /\/messages\//).length === 0);

reset();
on('POST', /action=discordballot/, () => [200, { ok: false, error: 'voted', text: 'You have already voted. How you voted is not recorded anywhere.' }]);
on('PATCH', /\/webhooks\/900\/itoken\/messages\/@original$/, () => [200, {}]);
await interact(press(`apv:${TOKEN}:ballot`));
await settle();
check('Vote after voting: told so, no questions', /already voted/.test(lastScreen().content) && lastScreen().components.length === 0);

reset();
d = await (await interact(press(`apb:${TOKEN}:x:0:`))).json();
const d2 = await (await interact(press(`apb:${TOKEN}:n:0:AB`))).json();
check('a ballot button that is not ours is refused', d.type === 4 && d2.type === 4 && calls.length === 0);
console.warn = realLog.warn;
console.error = realLog.error;
check('the answers are never logged', !logged.some((l) => /10|values|cast/.test(l)), JSON.stringify(logged));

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
