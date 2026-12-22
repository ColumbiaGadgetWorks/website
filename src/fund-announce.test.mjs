import test from 'node:test';
import assert from 'node:assert/strict';
import { announceName, announceable, readTransaction } from './fund-givebutter.js';
import { publicDonor } from './fund.js';

test('first name only, none when anonymous', () => {
  assert.equal(announceName({ donor: 'Jane Q. Public', anonymous: false }), 'Jane');
  assert.equal(announceName({ donor: 'Jane Public', anonymous: true }), null);
  assert.equal(announceName({ donor: null, anonymous: false }), null);
});

test('the public feed never shows a full name', () => {
  assert.equal(publicDonor('Jane Q. Public'), 'Jane');
  assert.equal(publicDonor('Anonymous'), 'Anonymous');
  assert.equal(publicDonor(null), 'Anonymous');
});

test('a gift flagged anonymous is stored without its name', () => {
  assert.equal(readTransaction({ id: 1, is_anonymous: true, giving_space: { name: 'Sam Lee' } }).donor, null);
  assert.equal(readTransaction({ id: 2, giving_space: { name: 'Sam Lee' } }).donor, 'Sam Lee');
  assert.equal(readTransaction({ id: 3, giving_space: { name: 'Anonymous' } }).donor, 'Anonymous');
});

test('readTransaction flags anonymous gifts', () => {
  assert.equal(readTransaction({ id: 1, giving_space: { name: 'Anonymous' } }).anonymous, true);
  assert.equal(readTransaction({ id: 2, giving_space: { name: 'Sam Lee' } }).anonymous, false);
  assert.equal(readTransaction({ id: 3, is_anonymous: true, giving_space: { name: 'Sam Lee' } }).anonymous, true);
});

test('announceable applies threshold and freshness', () => {
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 3 * 3600e3).toISOString();
  const got = announceable({}, [
    { id: 'a', amount: 4.99, ts: now },
    { id: 'b', amount: 5, ts: now },
    { id: 'c', amount: 500, ts: old },
  ]);
  assert.deepEqual(got.map((t) => t.id), ['b']);
});

test('announceable uses a higher minimum for Discord', () => {
  const now = new Date().toISOString();
  const gifts = [
    { id: 'a', amount: 5, ts: now },
    { id: 'b', amount: 19.99, ts: now },
    { id: 'c', amount: 20, ts: now },
  ];
  assert.deepEqual(announceable({}, gifts, 'kiosk').map((t) => t.id), ['a', 'b', 'c']);
  assert.deepEqual(announceable({}, gifts, 'discord').map((t) => t.id), ['c']);
  assert.deepEqual(announceable({ FUND_DISCORD_MIN: '50' }, gifts, 'discord').map((t) => t.id), []);
});
