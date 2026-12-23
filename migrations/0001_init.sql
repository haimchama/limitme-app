CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  salt TEXT NOT NULL,
  hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS attempts (bucket TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS attempts_bucket ON attempts (bucket, at);

-- Amounts are whole agorot. payer_id NULL means the joint account.
CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  month TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('fixed', 'variable', 'income')),
  name TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL DEFAULT 'debit' CHECK (method IN ('debit', 'card', 'cash')),
  payer_id INTEGER REFERENCES users(id),
  planned INTEGER,
  actual INTEGER,
  position INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS entries_month ON entries (month, kind, position);
