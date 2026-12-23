// All amounts are integers in agorot; null means "not filled in".

// Accepts "1,250.50", "₪300" and sums such as "350+120-20".
// Returns null when empty and undefined when it is not an amount.
export function parseAmount(input) {
  const s = String(input).replace(/[\s,₪\u200e\u200f]/g, '');
  if (!s) return null;
  if (!/^\+?\d*\.?\d+\.?([+-]\d*\.?\d+)*$/.test(s) && !/^\d+\.$/.test(s)) return undefined;
  const total = s.match(/[+-]?[\d.]+/g).reduce((sum, part) => sum + Math.round(Number(part) * 100), 0);
  return Number.isFinite(total) && total >= 0 && total <= 1e10 ? total : undefined;
}

export function formatAmount(agorot) {
  if (agorot === null || agorot === undefined) return '';
  return (agorot / 100).toLocaleString('en-US', { minimumFractionDigits: agorot % 100 ? 2 : 0, maximumFractionDigits: 2 });
}

// Positive is always good news: spent less than planned, or earned more.
export function difference(entry) {
  if (entry.actual === null) return null;
  const gap = (entry.planned ?? 0) - entry.actual;
  return entry.kind === 'income' ? 0 - gap : gap;
}

export function totals(entries) {
  const sum = (rows, pick) => rows.reduce((n, row) => n + (pick(row) ?? 0), 0);
  const group = (rows) => ({
    planned: sum(rows, (r) => r.planned),
    actual: sum(rows, (r) => r.actual),
    // What the month should end at: the real amount where known, else the plan.
    expected: sum(rows, (r) => r.actual ?? r.planned),
    difference: sum(rows, difference),
    open: rows.filter((r) => r.actual === null && r.planned).length,
  });
  const by = Object.fromEntries(['income', 'fixed', 'variable'].map((k) => [k, group(entries.filter((e) => e.kind === k))]));
  const balance = (field) => by.income[field] - by.fixed[field] - by.variable[field];
  const paid = new Map();
  const methods = new Map();
  for (const e of entries) {
    if (e.kind === 'income' || !e.actual) continue;
    paid.set(e.payer_id, (paid.get(e.payer_id) ?? 0) + e.actual);
    methods.set(e.method, (methods.get(e.method) ?? 0) + e.actual);
  }
  return {
    ...by,
    balance: { planned: balance('planned'), actual: balance('actual'), expected: balance('expected') },
    open: by.income.open + by.fixed.open + by.variable.open,
    paid,
    methods,
  };
}

// Excel runs cells that start with these characters as formulas.
const csvCell = (value) => {
  const text = String(value ?? '');
  const safe = /^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
};
export const toCsv = (rows) => `\ufeff${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
