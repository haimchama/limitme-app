import { chat, providerStatus } from './chat.js';
import { PROVIDERS } from './providers.js';

const SESSION_DAYS = 90;
const WINDOW_MS = 15 * 60 * 1000;
const KINDS = ['fixed', 'variable', 'income'];
const METHODS = ['debit', 'card', 'cash'];
const MONTH = /^20\d\d-(0[1-9]|1[0-2])$/;
const KEY = /^[0-9a-f]{64}$/;
const MAX_AMOUNT = 1e10;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
});

const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
const random = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (text) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
const same = (a, b) => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const normalizeUsername = (value) => text(value, 40).normalize('NFKC').toLowerCase();

// The browser already stretched the password (PBKDF2), so `key` is a 256-bit
// value and one salted hash is enough here.
async function credentials(key) {
  if (!KEY.test(key ?? '')) fail(400, 'סיסמה לא תקינה');
  const salt = random(16);
  return { salt, hash: await sha256(salt + key) };
}

// Counts the attempt before checking it, so parallel guesses cannot slip through.
async function throttle(db, request, scope) {
  const ip = request.headers.get('cf-connecting-ip') ?? 'local';
  const now = Date.now();
  const limits = [[`ip:${ip}`, 15], [`scope:${scope}`, 60]];
  await db.prepare('DELETE FROM attempts WHERE at < ?').bind(now - WINDOW_MS).run();
  for (const [bucket, max] of limits) {
    await db.prepare('INSERT INTO attempts (bucket, at) VALUES (?, ?)').bind(bucket, now).run();
    const { n } = await db.prepare('SELECT COUNT(*) n FROM attempts WHERE bucket = ?').bind(bucket).first();
    if (n > max) fail(429, 'יותר מדי ניסיונות. נסו שוב בעוד רבע שעה');
  }
}

async function checkSetupCode(db, code) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'setup_code_hash'").first();
  const given = await sha256(text(code, 100).toUpperCase());
  if (!row || !same(row.value, given)) fail(403, 'קוד ההקמה שגוי');
}

const cookie = (token, maxAge, secure) =>
  `session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
const isSecure = (request) => new URL(request.url).protocol === 'https:';

async function startSession(db, request, userId) {
  const token = random(32);
  const now = Date.now();
  await db.batch([
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now),
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .bind(await sha256(token), userId, now + SESSION_DAYS * 864e5),
  ]);
  return json({ ok: true }, 200, { 'set-cookie': cookie(token, SESSION_DAYS * 86400, isSecure(request)) });
}

const readToken = (request) => /(?:^|;\s*)session=([0-9a-f]{64})/.exec(request.headers.get('cookie') ?? '')?.[1];

async function currentUser(db, request) {
  const token = readToken(request);
  if (!token) return null;
  return db.prepare(`SELECT u.*, s.token_hash FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ?`).bind(await sha256(token), Date.now()).first();
}

async function cleanFields(db, body) {
  const out = {};
  if ('name' in body) out.name = text(body.name, 120);
  if ('method' in body) out.method = METHODS.includes(body.method) ? body.method : fail(400, 'אמצעי תשלום לא מוכר');
  for (const field of ['planned', 'actual']) {
    if (!(field in body)) continue;
    const value = body[field];
    if (value !== null && !(Number.isInteger(value) && value >= 0 && value <= MAX_AMOUNT)) fail(400, 'סכום לא תקין');
    out[field] = value;
  }
  if ('payer_id' in body) {
    if (body.payer_id !== null) {
      const found = Number.isInteger(body.payer_id)
        && await db.prepare('SELECT 1 FROM users WHERE id = ?').bind(body.payer_id).first();
      if (!found) fail(400, 'משלם לא מוכר');
    }
    out.payer_id = body.payer_id;
  }
  if ('day' in body) {
    const { day } = body;
    if (day !== null && !(Number.isInteger(day) && day >= 1 && day <= 31)) fail(400, 'יום בחודש הוא מספר בין 1 ל־31');
    out.day = day;
  }
  if ('card_id' in body) {
    if (body.card_id !== null) {
      const found = Number.isInteger(body.card_id)
        && await db.prepare('SELECT 1 FROM cards WHERE id = ?').bind(body.card_id).first();
      if (!found) fail(400, 'כרטיס לא מוכר');
    }
    out.card_id = body.card_id;
  }
  if ('rollover' in body) out.rollover = body.rollover ? 1 : 0;
  if (Number.isInteger(body.position)) out.position = body.position;
  return out;
}

const COLUMNS = 'id, month, kind, name, method, payer_id, planned, actual, position, day, rollover, prev_id, card_id';

// `carried` is worked out on every read, so late edits to an earlier month
// still reach the later ones. A row that was never filled in carries nothing.
const entriesWith = (tail) => `WITH RECURSIVE chain (id, carried) AS (
    SELECT e.id, 0 FROM entries e
    WHERE NOT EXISTS (SELECT 1 FROM entries p WHERE p.id = e.prev_id AND p.rollover = 1)
    UNION ALL
    SELECT e.id, CASE WHEN p.actual IS NULL THEN 0 ELSE MAX(0, COALESCE(p.planned, 0) + c.carried - p.actual) END
    FROM chain c JOIN entries p ON p.id = c.id JOIN entries e ON e.prev_id = p.id
    WHERE p.rollover = 1
  )
  SELECT ${COLUMNS.split(', ').map((c) => `e.${c}`).join(', ')}, chain.carried
  FROM entries e JOIN chain ON chain.id = e.id ${tail}`;

const ISSUERS = ['isracard', 'cal', 'max', 'amex', 'other'];
async function cleanCard(db, body) {
  const name = text(body.name, 60);
  const { issuer, last4 = null, owner_id: owner = null, day = null } = body;
  if (!name) fail(400, 'חסר שם לכרטיס');
  if (!ISSUERS.includes(issuer)) fail(400, 'חברת אשראי לא מוכרת');
  if (last4 !== null && !/^\d{4}$/.test(last4)) fail(400, 'צריך בדיוק 4 ספרות אחרונות');
  if (day !== null && !(Number.isInteger(day) && day >= 1 && day <= 31)) fail(400, 'יום החיוב הוא מספר בין 1 ל־31');
  if (owner !== null && !(Number.isInteger(owner) && await db.prepare('SELECT 1 FROM users WHERE id = ?').bind(owner).first())) {
    fail(400, 'בעל הכרטיס לא מוכר');
  }
  return [name, issuer, last4, owner, day, body.closed ? 1 : 0];
}

const FUND_KINDS = ['annual', 'saving', 'emergency'];
function cleanFund(body) {
  const amount = (v) => Number.isInteger(v) && v > 0 && v <= MAX_AMOUNT;
  const name = text(body.name, 60);
  const { kind, target, monthly = null, due = null } = body;
  if (!name) fail(400, 'חסר שם לקופה');
  if (!FUND_KINDS.includes(kind)) fail(400, 'סוג קופה לא מוכר');
  if (!amount(target)) fail(400, 'חסר סכום יעד');
  if (monthly !== null && !amount(monthly)) fail(400, 'ההפרשה החודשית לא תקינה');
  if (due !== null && !MONTH.test(due)) fail(400, 'חודש היעד לא תקין');
  if (kind === 'annual' && !due) fail(400, 'להוצאה שנתית צריך לבחור חודש תשלום');
  return [name, kind, target, monthly, due];
}

async function publicRoutes(db, request, path, body) {
  if (request.method === 'GET' && path === '/api/status') {
    const { n } = await db.prepare('SELECT COUNT(*) n FROM users').first();
    return json({ needsSetup: n === 0 });
  }
  if (request.method !== 'POST') return null;

  if (path === '/api/setup') {
    await throttle(db, request, 'code');
    await checkSetupCode(db, body.code);
    const people = Array.isArray(body.users) ? body.users : [];
    if (people.length !== 2) fail(400, 'צריך להגדיר שני משתמשים');
    const rows = [];
    for (const [i, person] of people.entries()) {
      const username = normalizeUsername(person?.username);
      const name = text(person?.name, 40);
      if (!username || !name) fail(400, 'חסר שם או שם משתמש');
      rows.push({ id: i + 1, username, name, ...await credentials(person.key) });
    }
    if (rows[0].username === rows[1].username) fail(400, 'לכל אחד צריך שם משתמש שונה');
    try {
      // Fixed ids 1 and 2: a second setup hits the primary key and rolls back.
      await db.batch(rows.map((r) => db.prepare('INSERT INTO users (id, username, name, salt, hash) VALUES (?, ?, ?, ?, ?)')
        .bind(r.id, r.username, r.name, r.salt, r.hash)));
    } catch (error) {
      if (/UNIQUE|PRIMARY/.test(String(error))) fail(409, 'האפליקציה כבר הוקמה');
      throw error;
    }
    return startSession(db, request, 1);
  }

  if (path === '/api/login') {
    const username = normalizeUsername(body.username);
    await throttle(db, request, `user:${username}`);
    const user = await db.prepare('SELECT * FROM users WHERE username = ?').bind(username).first();
    const ok = user && KEY.test(body.key ?? '') && same(user.hash, await sha256(user.salt + body.key));
    if (!ok) fail(403, 'שם המשתמש או הסיסמה שגויים');
    return startSession(db, request, user.id);
  }

  if (path === '/api/reset') {
    await throttle(db, request, 'code');
    await checkSetupCode(db, body.code);
    const user = await db.prepare('SELECT id FROM users WHERE username = ?').bind(normalizeUsername(body.username)).first();
    if (!user) fail(404, 'שם המשתמש לא קיים');
    await setPassword(db, user.id, body.key);
    return startSession(db, request, user.id);
  }
  return null;
}

async function setPassword(db, userId, key) {
  const { salt, hash } = await credentials(key);
  await db.batch([
    db.prepare('UPDATE users SET salt = ?, hash = ? WHERE id = ?').bind(salt, hash, userId),
    db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId),
  ]);
}

async function readMonth(db, month) {
  const [users, entries, previous, goal, funds, repeating, cards, charges, statements] = await db.batch([
    db.prepare('SELECT id, name FROM users ORDER BY id'),
    db.prepare(entriesWith('WHERE e.month = ? ORDER BY e.position, e.id')).bind(month),
    db.prepare('SELECT MAX(month) month FROM entries WHERE month < ?').bind(month),
    db.prepare("SELECT value FROM settings WHERE key = 'goal'"),
    db.prepare(`SELECT f.id, f.name, f.kind, f.target, f.monthly, f.due, f.closed,
        COALESCE(SUM(m.amount), 0) saved,
        COALESCE(SUM(CASE WHEN m.month < ?1 THEN m.amount END), 0) earlier,
        COALESCE(SUM(CASE WHEN m.month = ?1 AND m.amount > 0 THEN m.amount END), 0) deposited,
        COALESCE(SUM(CASE WHEN m.month = ?1 THEN m.amount END), 0) net
      FROM funds f LEFT JOIN fund_moves m ON m.fund_id = f.id GROUP BY f.id ORDER BY f.id`).bind(month),
    // Same shop, same amount, two statements in a row: probably a subscription.
    db.prepare(`SELECT c.merchant, c.amount FROM card_charges c
      JOIN card_charges p ON p.card_id = c.card_id AND p.merchant = c.merchant AND p.amount = c.amount
        AND p.month = strftime('%Y-%m', c.month || '-01', '-1 month')
      WHERE c.month = (SELECT MAX(month) FROM card_charges n WHERE n.card_id = c.card_id AND n.month <= ?) AND c.amount > 0
      ORDER BY c.amount DESC`).bind(month),
    db.prepare('SELECT id, name, issuer, last4, owner_id, day, closed FROM cards ORDER BY closed, id'),
    // The newest statement of each card, up to this month.
    db.prepare(`SELECT c.card_id, c.merchant, c.month, c.amount, c.target FROM card_charges c
      WHERE c.month = (SELECT MAX(month) FROM card_charges n WHERE n.card_id = c.card_id AND n.month <= ?)
      ORDER BY c.amount DESC`).bind(month),
    db.prepare(`SELECT card_id, month, SUM(amount) total FROM card_charges
      WHERE month <= ?1 AND month > strftime('%Y-%m', ?1 || '-01', '-6 months') GROUP BY card_id, month`).bind(month),
  ]);
  return {
    goal: goal.results[0] ? Number(goal.results[0].value) : null,
    users: users.results, entries: entries.results, previous: previous.results[0].month, funds: funds.results, repeating: repeating.results,
    cards: cards.results, charges: charges.results, statements: statements.results,
  };
}

async function readHistory(db, from, to) {
  const [entries, charges, cards] = await db.batch([
    db.prepare(entriesWith('WHERE e.month BETWEEN ? AND ? ORDER BY e.month, e.kind, e.position, e.id')).bind(from, to),
    db.prepare('SELECT card_id, month, merchant, amount, target FROM card_charges WHERE month BETWEEN ? AND ? ORDER BY month, card_id, amount DESC').bind(from, to),
    db.prepare('SELECT id, name, issuer, last4, owner_id, day, closed FROM cards ORDER BY id'),
  ]);
  return { entries: entries.results, charges: charges.results, cards: cards.results };
}

async function privateRoutes(env, request, path, body, user) {
  const db = env.DB;
  const { method } = request;

  if (path === '/api/assistant') {
    if (method === 'POST') {
      if (typeof body.provider !== 'string' || !Object.hasOwn(PROVIDERS, body.provider)) fail(400, 'ספק לא מוכר');
      if (!PROVIDERS[body.provider].ready(env)) fail(400, PROVIDERS[body.provider].missing);
      await db.prepare("INSERT INTO settings (key, value) VALUES ('assistant', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(body.provider).run();
    }
    return json(await providerStatus(env));
  }

  if (method === 'POST' && path === '/api/chat') {
    const bucket = `chat:${user.id}`;
    const now = Date.now();
    await db.prepare('DELETE FROM attempts WHERE at < ?').bind(now - WINDOW_MS).run();
    await db.prepare('INSERT INTO attempts (bucket, at) VALUES (?, ?)').bind(bucket, now).run();
    const { n } = await db.prepare('SELECT COUNT(*) n FROM attempts WHERE bucket = ?').bind(bucket).first();
    if (n > 40) fail(429, 'יותר מדי הודעות. נסו שוב בעוד רבע שעה');
    return json(await chat({ env, user, body, helpers: { MONTH, fail, readMonth, readHistory, cleanFields, cleanFund, cleanCard } }));
  }

  if (method === 'GET' && path === '/api/state') {
    const month = new URL(request.url).searchParams.get('month') ?? '';
    if (!MONTH.test(month)) fail(400, 'חודש לא תקין');
    return json({ me: user.id, username: user.username, month, ...await readMonth(db, month) });
  }

  if (method === 'GET' && path === '/api/year') {
    const year = new URL(request.url).searchParams.get('year') ?? '';
    if (!/^20\d\d$/.test(year)) fail(400, 'שנה לא תקינה');
    const { results } = await db.prepare(`SELECT month,
        SUM(CASE WHEN kind = 'income' THEN COALESCE(actual, planned, 0) ELSE 0 END) income,
        SUM(CASE WHEN kind = 'income' THEN 0 ELSE COALESCE(actual, planned, 0) END) expenses,
        SUM(actual IS NULL AND planned > 0) open
      FROM entries WHERE month BETWEEN ?1 || '-01' AND ?1 || '-12' GROUP BY month ORDER BY month`).bind(year).all();
    return json({ me: user.id, name: user.name, year, months: results });
  }

  if (method === 'GET' && path === '/api/export') {
    const { results } = await db.prepare(entriesWith('ORDER BY e.month, e.kind, e.position, e.id')).all();
    return json({ entries: results });
  }

  // The savings goal belongs to the household, so both people see the same one.
  if (method === 'POST' && path === '/api/goal') {
    const { goal } = body;
    if (goal === null) {
      await db.prepare("DELETE FROM settings WHERE key = 'goal'").run();
    } else {
      if (!(Number.isInteger(goal) && goal > 0 && goal <= MAX_AMOUNT)) fail(400, 'סכום לא תקין');
      await db.prepare("INSERT INTO settings (key, value) VALUES ('goal', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1")
        .bind(String(goal)).run();
    }
    return json({ goal });
  }

  if (method === 'POST' && path === '/api/profile') {
    const name = text(body.name, 40);
    if (!name) fail(400, 'חסר שם');
    await db.prepare('UPDATE users SET name = ? WHERE id = ?').bind(name, user.id).run();
    return json({ name });
  }

  if (method === 'POST' && path === '/api/logout-others') {
    await db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').bind(user.id, user.token_hash).run();
    return json({ ok: true });
  }

  if (method === 'POST' && path === '/api/logout') {
    await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(user.token_hash).run();
    return json({ ok: true }, 200, { 'set-cookie': cookie('', 0, isSecure(request)) });
  }

  if (method === 'POST' && path === '/api/password') {
    await throttle(db, request, `user:${user.username}`);
    if (!KEY.test(body.oldKey ?? '') || !same(user.hash, await sha256(user.salt + body.oldKey))) {
      fail(403, 'הסיסמה הנוכחית שגויה');
    }
    await setPassword(db, user.id, body.key);
    return startSession(db, request, user.id);
  }

  if (method === 'POST' && path === '/api/copy') {
    if (!MONTH.test(body.month ?? '')) fail(400, 'חודש לא תקין');
    // One statement, so both of you pressing at once still copies once.
    await db.prepare(`INSERT INTO entries (month, kind, name, method, payer_id, planned, position, day, rollover, prev_id, card_id)
      SELECT ?1, kind, name, method, payer_id, planned, position, day, rollover, id, card_id FROM entries
      WHERE month = (SELECT MAX(month) FROM entries WHERE month < ?1)
        AND NOT EXISTS (SELECT 1 FROM entries WHERE month = ?1)
      ORDER BY position, id`).bind(body.month).run();
    return json({ ok: true });
  }

  if (method === 'POST' && path === '/api/entries') {
    if (!MONTH.test(body.month ?? '') || !KINDS.includes(body.kind)) fail(400, 'שורה לא תקינה');
    const f = { name: '', method: 'debit', payer_id: null, planned: null, actual: null, day: null, rollover: 0, card_id: null, ...await cleanFields(db, body) };
    const row = await db.prepare(`INSERT INTO entries (month, kind, name, method, payer_id, planned, actual, position, day, rollover, prev_id, id, card_id)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7,
        COALESCE(?8, (SELECT COALESCE(MAX(position), 0) + 1 FROM entries WHERE month = ?1 AND kind = ?2)), ?9, ?10, ?11, ?12, ?13)
      RETURNING ${COLUMNS}`)
      .bind(body.month, body.kind, f.name, f.method, f.payer_id, f.planned, f.actual, f.position ?? null,
        f.day, f.rollover, Number.isInteger(body.prev_id) ? body.prev_id : null,
        // An undone delete returns with its old id, so its links still hold.
        Number.isInteger(body.id) && body.id > 0 ? body.id : null, f.card_id).first();
    return json(row, 201);
  }

  const card = /^\/api\/cards(?:\/(\d+))?$/.exec(path);
  if (card && method === 'POST') {
    const values = await cleanCard(db, body);
    const row = card[1]
      ? await db.prepare('UPDATE cards SET name = ?, issuer = ?, last4 = ?, owner_id = ?, day = ?, closed = ? WHERE id = ? RETURNING id')
        .bind(...values, Number(card[1])).first()
      : await db.prepare('INSERT INTO cards (name, issuer, last4, owner_id, day, closed) VALUES (?, ?, ?, ?, ?, ?) RETURNING id').bind(...values).first();
    return row ? json(row) : fail(404, 'הכרטיס לא נמצא');
  }

  if (method === 'POST' && path === '/api/funds') {
    await db.prepare('INSERT INTO funds (name, kind, target, monthly, due) VALUES (?, ?, ?, ?, ?)').bind(...cleanFund(body)).run();
    return json({ ok: true }, 201);
  }

  const fund = /^\/api\/funds\/(\d+)(?:\/(move|paid|close))?$/.exec(path);
  if (fund && method === 'POST') {
    const fundId = Number(fund[1]);
    const row = await db.prepare('SELECT * FROM funds WHERE id = ? AND closed = 0').bind(fundId).first();
    if (!row) fail(404, 'הקופה כבר נסגרה');
    if (!fund[2]) {
      await db.prepare('UPDATE funds SET name = ?, kind = ?, target = ?, monthly = ?, due = ? WHERE id = ?').bind(...cleanFund(body), fundId).run();
      return json({ ok: true });
    }
    if (!MONTH.test(body.month ?? '')) fail(400, 'חודש לא תקין');
    const SAVED = '(SELECT COALESCE(SUM(amount), 0) FROM fund_moves WHERE fund_id = ?1)';
    if (fund[2] === 'move') {
      const { amount } = body;
      if (!Number.isInteger(amount) || !amount || Math.abs(amount) > MAX_AMOUNT) fail(400, 'סכום לא תקין');
      const done = await db.prepare(`INSERT INTO fund_moves (fund_id, month, amount) SELECT ?1, ?2, ?3 WHERE ${SAVED} + ?3 >= 0`)
        .bind(fundId, body.month, amount).run();
      if (!done.meta.changes) fail(400, 'אין בקופה מספיק כסף למשיכה הזו');
    } else if (fund[2] === 'paid') {
      await db.batch([
        db.prepare(`INSERT INTO fund_moves (fund_id, month, amount) SELECT ?1, ?2, -MIN(${SAVED}, ?3) WHERE ${SAVED} > 0`)
          .bind(fundId, body.month, row.target),
        db.prepare("UPDATE funds SET due = strftime('%Y-%m', due || '-01', '+1 year') WHERE id = ? AND due = ?").bind(fundId, row.due),
      ]);
    } else {
      // Closing keeps the history and returns what was saved to this month.
      await db.batch([
        db.prepare(`INSERT INTO fund_moves (fund_id, month, amount) SELECT ?1, ?2, -${SAVED} WHERE ${SAVED} > 0`).bind(fundId, body.month),
        db.prepare('UPDATE funds SET closed = 1 WHERE id = ?').bind(fundId),
      ]);
    }
    return json({ ok: true });
  }

  if (method === 'GET' && path === '/api/rules') {
    const { results } = await db.prepare('SELECT merchant, target FROM merchant_rules').all();
    return json({ rules: results });
  }

  if (method === 'POST' && path === '/api/import') {
    const { month, transactions, merchants, replace } = body;
    const whole = (n) => Number.isInteger(n) && Math.abs(n) <= MAX_AMOUNT;
    if (!MONTH.test(month ?? '') || !Array.isArray(transactions) || !Array.isArray(merchants)
      || !transactions.every((t) => KEY.test(t?.id ?? '') && Number.isInteger(t.entry) && whole(t.amount))
      || !merchants.every((m) => typeof m?.merchant === 'string' && typeof m.target === 'string' && whole(m.total))) {
      fail(400, 'הקובץ לא תקין');
    }
    const batch = random(8);
    const rows = JSON.stringify(transactions);
    const shops = JSON.stringify(merchants.map((m) => ({
      merchant: text(m.merchant, 100), target: text(m.target, 120), total: m.total, card: Number.isInteger(m.card) ? m.card : 0,
    })));
    // json_each keeps this a fixed number of queries however long the file is.
    const field = (name) => `json_extract(value, '$.${name}')`;
    const results = await db.batch([
      db.prepare('DELETE FROM card_tx WHERE entry_id NOT IN (SELECT id FROM entries)'),
      db.prepare(`INSERT OR IGNORE INTO card_tx (id, entry_id, amount, batch)
        SELECT ${field('id')}, ${field('entry')}, ${field('amount')}, ?2 FROM json_each(?1)
        WHERE ${field('entry')} IN (SELECT id FROM entries WHERE month = ?3 AND kind <> 'income')
          -- Imports from before cards existed used a fingerprint without the card.
          AND COALESCE(${field('old')}, '') NOT IN (SELECT id FROM card_tx)`).bind(rows, batch, month),
      replace
        ? db.prepare(`UPDATE entries SET actual = MAX(0, (SELECT SUM(amount) FROM card_tx WHERE entry_id = entries.id))
            WHERE month = ?2 AND id IN (SELECT ${field('entry')} FROM json_each(?1)) AND id IN (SELECT entry_id FROM card_tx)`).bind(rows, month)
        : db.prepare(`UPDATE entries SET actual = MAX(0, COALESCE(actual, 0) + (SELECT SUM(amount) FROM card_tx WHERE entry_id = entries.id AND batch = ?1))
            WHERE id IN (SELECT entry_id FROM card_tx WHERE batch = ?1)`).bind(batch),
      db.prepare(`INSERT INTO merchant_rules (merchant, target) SELECT ${field('merchant')}, ${field('target')} FROM json_each(?1)
        WHERE ${field('target')} <> '' ON CONFLICT (merchant) DO UPDATE SET target = excluded.target`).bind(shops),
      db.prepare(`INSERT INTO card_charges (card_id, merchant, month, amount, target)
        SELECT ${field('card')}, ${field('merchant')}, ?2, ${field('total')}, ${field('target')} FROM json_each(?1)
        WHERE ${field('card')} = 0 OR ${field('card')} IN (SELECT id FROM cards)
        ON CONFLICT (card_id, merchant, month) DO UPDATE SET amount = excluded.amount, target = excluded.target`).bind(shops, month),
      db.prepare('SELECT COUNT(*) n FROM card_tx WHERE batch = ?').bind(batch),
    ]);
    return json({ added: results[5].results[0].n });
  }

  const id = Number(/^\/api\/entries\/(\d+)$/.exec(path)?.[1]);
  if (id && method === 'PATCH') {
    const fields = Object.entries(await cleanFields(db, body));
    if (!fields.length) fail(400, 'אין מה לעדכן');
    // Column names come from cleanFields, never from the request.
    const row = await db.prepare(`UPDATE entries SET ${fields.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ? RETURNING ${COLUMNS}`)
      .bind(...fields.map(([, v]) => v), id).first();
    return row ? json(row) : fail(404, 'השורה כבר נמחקה');
  }
  if (id && method === 'DELETE') {
    await db.prepare('DELETE FROM entries WHERE id = ?').bind(id).run();
    return json({ ok: true });
  }
  return null;
}

export default {
  async fetch(request, env) {
    const { pathname, origin } = new URL(request.url);
    try {
      let body = {};
      if (request.method !== 'GET') {
        const from = request.headers.get('origin');
        if (from && from !== origin) fail(403, 'מקור הבקשה לא מורשה');
        const raw = await request.text();
        if (raw.length > ({ '/api/import': 1e6, '/api/chat': 2e5 }[pathname] ?? 10000)) fail(413, 'הבקשה גדולה מדי');
        try { body = raw ? JSON.parse(raw) : {}; } catch { fail(400, 'בקשה לא תקינה'); }
        if (body === null || typeof body !== 'object') fail(400, 'בקשה לא תקינה');
      }
      const open = await publicRoutes(env.DB, request, pathname, body);
      if (open) return open;
      const user = await currentUser(env.DB, request);
      if (!user) fail(401, 'צריך להתחבר');
      return await privateRoutes(env, request, pathname, body, user) ?? fail(404, 'לא נמצא');
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      console.error(error);
      return json({ error: 'משהו השתבש בשרת. נסו שוב' }, 500);
    }
  },
};
