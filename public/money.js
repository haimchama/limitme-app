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
  const gap = (entry.planned ?? 0) + (entry.carried ?? 0) - entry.actual;
  return entry.kind === 'income' ? 0 - gap : gap;
}

const monthIndex = (month) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5));

// How much to put aside in this fund in `month`. Past months are not planned.
export function fundPlan(fund, month, today) {
  const missing = fund.target - fund.earlier;
  if (fund.closed || month < today || missing <= 0) return 0;
  if (fund.monthly) return Math.min(fund.monthly, missing);
  if (!fund.due) return 0;
  const months = Math.max(1, monthIndex(fund.due) - monthIndex(month) + 1);
  return Math.min(missing, Math.ceil(missing / months / 100) * 100);
}

export function totals(entries, funds = [], month = '', today = '') {
  const sum = (rows, pick) => rows.reduce((n, row) => n + (pick(row) ?? 0), 0);
  const group = (rows) => ({
    planned: sum(rows, (r) => r.planned),
    actual: sum(rows, (r) => r.actual),
    // What the month should end at: the real amount where known, else the plan.
    expected: sum(rows, (r) => r.actual ?? (r.planned ?? 0) + (r.carried ?? 0)),
    difference: sum(rows, difference),
    open: rows.filter((r) => r.actual === null && r.planned).length,
  });
  const by = Object.fromEntries(['income', 'fixed', 'variable'].map((k) => [k, group(entries.filter((e) => e.kind === k))]));
  const carried = sum(entries, (e) => e.carried);
  const aside = { planned: 0, actual: 0, expected: 0 };
  for (const fund of funds) {
    const plan = fundPlan(fund, month, today);
    aside.planned += plan;
    aside.actual += fund.net;
    aside.expected += fund.net + Math.max(0, plan - fund.deposited);
  }
  // Money carried from last month is only added where the spending it covers is counted.
  const balance = (field) => by.income[field] - by.fixed[field] - by.variable[field] - aside[field] + (field === 'planned' ? 0 : carried);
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
    carried,
    aside,
  };
}

// Excel runs cells that start with these characters as formulas.
const csvCell = (value) => {
  const text = String(value ?? '');
  const safe = /^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
};
export const toCsv = (rows) => `\ufeff${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;

// What can still be spent from today until Saturday, spreading what is left of
// the month evenly over its remaining days.
export function weekBudget(sums, goal, now) {
  const daysLeft = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() - now.getDate() + 1;
  const days = Math.min(7 - now.getDay(), daysLeft);
  const planned = sums.variable.planned > 0;
  const left = (planned
    ? sums.variable.planned
    : sums.income.expected - sums.fixed.expected - sums.aside.expected - (goal ?? 0)) + sums.carried - sums.variable.actual;
  return { left, days, daysLeft, planned, amount: left > 0 ? Math.floor((left / daysLeft) * days / 100) * 100 : 0 };
}
