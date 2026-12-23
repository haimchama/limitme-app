import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { getPlatformProxy } from 'wrangler';
import worker from '../src/worker.js';
import { parseAmount, difference, totals, toCsv } from '../public/money.js';

const CODE = 'TEST-CODE';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const [K1, K2, K3] = ['a', 'b', 'c'].map((c) => c.repeat(64));
let platform;

before(async () => {
  platform = await getPlatformProxy({ persist: false, remoteBindings: false });
  const db = platform.env.DB;
  const sql = (await Promise.all(['0001_init', '0002_tools', '0003_cards'].map((f) => readFile(`migrations/${f}.sql`, 'utf8')))).join('\n').replace(/--.*/g, '');
  for (const s of sql.split(';').map((x) => x.trim()).filter(Boolean)) await db.prepare(s).run();
  await db.prepare("INSERT INTO settings VALUES ('setup_code_hash', ?)").bind(sha(CODE)).run();
});
after(() => platform.dispose());

let ip = 0;
async function call(path, { method = 'GET', body, session = '', headers = {}, from = `10.0.0.${++ip}` } = {}) {
  const r = await worker.fetch(new Request(`http://x/api/${path}`, {
    method, body: body && JSON.stringify(body), headers: { cookie: session, 'cf-connecting-ip': from, ...headers },
  }), platform.env);
  return { status: r.status, data: await r.json(), session: r.headers.get('set-cookie')?.split(';')[0], cookie: r.headers.get('set-cookie') };
}
const post = (path, body, session, more) => call(path, { method: 'POST', body, session, ...more });

test('amounts', () => {
  assert.equal(parseAmount('1,250.50'), 125050);
  assert.equal(parseAmount('₪350 + 120-20'), 45000);
  assert.equal(parseAmount(''), null);
  assert.equal(parseAmount('0'), 0);
  for (const bad of ['abc', '5-9', '1.2.3', '5+', '--4']) assert.equal(parseAmount(bad), undefined, bad);
});

test('totals: difference sign, and expected falls back to the plan', () => {
  const rows = [
    { kind: 'income', planned: 1000, actual: 1200, payer_id: 1 },
    { kind: 'fixed', planned: 500, actual: 600, payer_id: 1 },
    { kind: 'variable', planned: 300, actual: null, payer_id: 2 },
  ];
  assert.deepEqual(rows.map(difference), [200, -100, null]);
  const t = totals(rows);
  assert.deepEqual(t.balance, { planned: 200, actual: 600, expected: 300 });
  assert.equal(t.open, 1);
  assert.equal(t.paid.get(1), 600);
  assert.equal(toCsv([['=1+1', 'a"b', '-5.00']]), '\ufeff"\'=1+1","a""b","-5.00"\r\n');
});

test('the whole flow for two people', async () => {
  assert.equal((await call('state?month=2026-12')).status, 401);
  assert.equal((await post('entries', { month: '2026-12', kind: 'fixed' })).status, 401);
  assert.equal((await call('status')).data.needsSetup, true);

  const users = [{ name: 'א', username: 'One', key: K1 }, { name: 'ב', username: 'two', key: K2 }];
  assert.equal((await post('setup', { code: 'nope', users })).status, 403);
  const setup = await post('setup', { code: CODE, users });
  assert.equal(setup.status, 200);
  assert.match(setup.cookie, /HttpOnly; SameSite=Strict/);
  assert.equal((await post('setup', { code: CODE, users })).status, 409);

  assert.equal((await post('login', { username: 'two', key: K1 })).status, 403);
  const one = setup.session;
  const two = (await post('login', { username: ' TWO ', key: K2 })).session;

  const row = (await post('entries', { month: '2026-11', kind: 'fixed', name: 'ארנונה', planned: 70000, payer_id: 1 }, one)).data;
  const patched = await call(`entries/${row.id}`, { method: 'PATCH', body: { actual: 71000, method: 'card' }, session: two });
  assert.equal(patched.data.actual, 71000);
  assert.equal(patched.data.planned, 70000);
  for (const bad of [{ actual: -1 }, { actual: 1.5 }, { method: 'x' }, { payer_id: 9 }, { month: '2020-01' }]) {
    assert.equal((await call(`entries/${row.id}`, { method: 'PATCH', body: bad, session: one })).status, 400);
  }

  await Promise.all([post('copy', { month: '2027-01' }, one), post('copy', { month: '2027-01' }, two)]);
  const copied = (await call('state?month=2027-01', { session: one })).data;
  assert.equal(copied.entries.length, 1);
  assert.equal(copied.entries[0].planned, 70000);
  assert.equal(copied.entries[0].actual, null);
  assert.equal(copied.entries[0].method, 'card');
  assert.equal(copied.previous, '2026-11');

  assert.equal((await post('entries', { month: '2026-11', kind: 'fixed' }, one, { headers: { origin: 'http://evil' } })).status, 403);

  assert.equal((await call('year?year=2026')).status, 401);
  assert.equal((await call('export')).status, 401);
  await post('entries', { month: '2026-11', kind: 'income', planned: 90000 }, one);
  assert.deepEqual((await call('year?year=2026', { session: two })).data.months, [{ month: '2026-11', income: 90000, expenses: 71000, open: 1 }]);
  assert.equal((await call('export', { session: one })).data.entries.length, 3);

  assert.equal(copied.goal, null);
  assert.equal((await post('goal', { goal: -5 }, one)).status, 400);
  await post('goal', { goal: 1000 }, one);
  await post('goal', { goal: 2000 }, two);
  assert.equal((await call('state?month=2026-11', { session: one })).data.goal, 2000);
  await post('goal', { goal: null }, one);
  await post('profile', { name: 'חדש' }, one);
  const after = (await call('state?month=2026-11', { session: two })).data;
  assert.equal(after.goal, null);
  assert.deepEqual(after.users.map((u) => u.name), ['חדש', 'ב']);
  assert.equal(after.username, 'two');

  const extra = (await post('login', { username: 'one', key: K1 })).session;
  await post('logout-others', {}, one);
  assert.equal((await call('state?month=2026-11', { session: extra })).status, 401);
  assert.equal((await call('state?month=2026-11', { session: two })).status, 200);

  // Changing or resetting a password ends that person's other sessions only.
  assert.equal((await post('password', { oldKey: K3, key: K3 }, two)).status, 403);
  assert.equal((await post('password', { oldKey: K2, key: K3 }, two)).status, 200);
  assert.equal((await call('state?month=2026-11', { session: two })).status, 401);
  assert.equal((await call('state?month=2026-11', { session: one })).status, 200);
  assert.equal((await post('reset', { code: 'bad', username: 'two', key: K2 })).status, 403);
  const again = await post('reset', { code: CODE, username: 'two', key: K2 });
  assert.equal(again.status, 200);
  await post('logout', {}, again.session);
  assert.equal((await call('state?month=2026-11', { session: again.session })).status, 401);
});

test('guessing is throttled', async () => {
  const results = [];
  for (let i = 0; i < 17; i++) results.push((await post('login', { username: 'x', key: K1 }, '', { from: '9.9.9.9' })).status);
  assert.equal(results[14], 403);
  assert.equal(results[15], 429);
});
