-- day: when a fixed expense is charged. rollover: what is left of this row
-- moves to the row copied from it (prev_id) in the next month.
ALTER TABLE entries ADD COLUMN day INTEGER;
ALTER TABLE entries ADD COLUMN rollover INTEGER NOT NULL DEFAULT 0;
ALTER TABLE entries ADD COLUMN prev_id INTEGER;
CREATE INDEX entries_prev ON entries (prev_id);

-- monthly NULL means "work it out from the due month".
CREATE TABLE funds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('annual', 'saving', 'emergency')),
  target INTEGER NOT NULL,
  monthly INTEGER,
  due TEXT,
  closed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE fund_moves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fund_id INTEGER NOT NULL REFERENCES funds(id),
  month TEXT NOT NULL,
  amount INTEGER NOT NULL
);
CREATE INDEX fund_moves_fund ON fund_moves (fund_id, month);

-- Fingerprints of imported card transactions, so a file never counts twice.
CREATE TABLE card_tx (id TEXT PRIMARY KEY, entry_id INTEGER NOT NULL, amount INTEGER NOT NULL, batch TEXT NOT NULL);
CREATE INDEX card_tx_entry ON card_tx (entry_id);
CREATE TABLE merchant_rules (merchant TEXT PRIMARY KEY, target TEXT NOT NULL);
CREATE TABLE merchant_months (merchant TEXT NOT NULL, month TEXT NOT NULL, amount INTEGER NOT NULL, PRIMARY KEY (merchant, month));
