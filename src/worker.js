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
  if (Number.isInteger(body.position)) out.position = body.position;
  return out;
}

const COLUMNS = 'id, month, kind, name, method, payer_id, planned, actual, position';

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

async function privateRoutes(db, request, path, body, user) {
  const { method } = request;

  if (method === 'GET' && path === '/api/state') {
    const month = new URL(request.url).searchParams.get('month') ?? '';
    if (!MONTH.test(month)) fail(400, 'חודש לא תקין');
    const [users, entries, previous, goal] = await db.batch([
      db.prepare('SELECT id, name FROM users ORDER BY id'),
      db.prepare(`SELECT ${COLUMNS} FROM entries WHERE month = ? ORDER BY position, id`).bind(month),
      db.prepare('SELECT MAX(month) month FROM entries WHERE month < ?').bind(month),
      db.prepare("SELECT value FROM settings WHERE key = 'goal'"),
    ]);
    return json({
      me: user.id, username: user.username, goal: goal.results[0] ? Number(goal.results[0].value) : null, month,
      users: users.results, entries: entries.results, previous: previous.results[0].month,
    });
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
    const { results } = await db.prepare(`SELECT ${COLUMNS} FROM entries ORDER BY month, kind, position, id`).all();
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
    await db.prepare(`INSERT INTO entries (month, kind, name, method, payer_id, planned, position)
      SELECT ?1, kind, name, method, payer_id, planned, position FROM entries
      WHERE month = (SELECT MAX(month) FROM entries WHERE month < ?1)
        AND NOT EXISTS (SELECT 1 FROM entries WHERE month = ?1)
      ORDER BY position, id`).bind(body.month).run();
    return json({ ok: true });
  }

  if (method === 'POST' && path === '/api/entries') {
    if (!MONTH.test(body.month ?? '') || !KINDS.includes(body.kind)) fail(400, 'שורה לא תקינה');
    const f = { name: '', method: 'debit', payer_id: null, planned: null, actual: null, ...await cleanFields(db, body) };
    const row = await db.prepare(`INSERT INTO entries (month, kind, name, method, payer_id, planned, actual, position)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7,
        COALESCE(?8, (SELECT COALESCE(MAX(position), 0) + 1 FROM entries WHERE month = ?1 AND kind = ?2)))
      RETURNING ${COLUMNS}`)
      .bind(body.month, body.kind, f.name, f.method, f.payer_id, f.planned, f.actual, f.position ?? null).first();
    return json(row, 201);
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
        if (raw.length > 10000) fail(413, 'הבקשה גדולה מדי');
        try { body = raw ? JSON.parse(raw) : {}; } catch { fail(400, 'בקשה לא תקינה'); }
        if (body === null || typeof body !== 'object') fail(400, 'בקשה לא תקינה');
      }
      const open = await publicRoutes(env.DB, request, pathname, body);
      if (open) return open;
      const user = await currentUser(env.DB, request);
      if (!user) fail(401, 'צריך להתחבר');
      return await privateRoutes(env.DB, request, pathname, body, user) ?? fail(404, 'לא נמצא');
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      console.error(error);
      return json({ error: 'משהו השתבש בשרת. נסו שוב' }, 500);
    }
  },
};
