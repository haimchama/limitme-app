CREATE TABLE cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  issuer TEXT NOT NULL,
  last4 TEXT,
  owner_id INTEGER REFERENCES users(id),
  day INTEGER,
  closed INTEGER NOT NULL DEFAULT 0
);

-- What each statement charged, per card. card_id 0 means the card is unknown.
-- Replaces merchant_months, which could not tell two cards apart.
CREATE TABLE card_charges (
  card_id INTEGER NOT NULL DEFAULT 0,
  merchant TEXT NOT NULL,
  month TEXT NOT NULL,
  amount INTEGER NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (card_id, merchant, month)
);
CREATE INDEX card_charges_month ON card_charges (month);
INSERT INTO card_charges (card_id, merchant, month, amount, target)
  SELECT 0, m.merchant, m.month, m.amount, COALESCE(r.target, '')
  FROM merchant_months m LEFT JOIN merchant_rules r ON r.merchant = m.merchant;

ALTER TABLE entries ADD COLUMN card_id INTEGER;
