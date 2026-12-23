// Reads a card statement (pdf, xlsx, csv, or an html table saved as xls) inside
// the browser. The file itself is never uploaded.

import { readPdf } from './pdf.js';

async function unzip(buffer) {
  const view = new DataView(buffer);
  let end = buffer.byteLength - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('הקובץ פגום');
  const files = new Map();
  let at = view.getUint32(end + 16, true);
  for (let n = view.getUint16(end + 10, true); n > 0; n--) {
    const [nameSize, extraSize, commentSize] = [28, 30, 32].map((o) => view.getUint16(at + o, true));
    const name = new TextDecoder().decode(new Uint8Array(buffer, at + 46, nameSize));
    const local = view.getUint32(at + 42, true);
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    files.set(name, { packed: view.getUint16(at + 10, true) === 8, bytes: new Uint8Array(buffer, start, view.getUint32(at + 20, true)) });
    at += 46 + nameSize + extraSize + commentSize;
  }
  return async (name) => {
    const file = files.get(name);
    if (!file) return name ? null : [...files.keys()];
    const stream = new Blob([file.bytes]).stream();
    return new Response(file.packed ? stream.pipeThrough(new DecompressionStream('deflate-raw')) : stream).text();
  };
}

const all = (node, tag) => [...node.getElementsByTagNameNS('*', tag)];
const columnOf = (ref) => [...ref.replace(/\d/g, '')].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;

async function readXlsx(buffer) {
  const read = await unzip(buffer);
  const xml = (text) => new DOMParser().parseFromString(text, 'application/xml');
  const textOf = (node) => all(node, 't').filter((t) => t.parentNode.localName !== 'rPh').map((t) => t.textContent).join('');
  const sharedXml = await read('xl/sharedStrings.xml');
  const shared = sharedXml ? all(xml(sharedXml), 'si').map(textOf) : [];
  const rows = [];
  for (const name of (await read('')).filter((n) => /^xl\/worksheets\/[^/]+\.xml$/.test(n)).sort()) {
    for (const row of all(xml(await read(name)), 'row')) {
      const cells = [];
      all(row, 'c').forEach((cell, i) => {
        const type = cell.getAttribute('t');
        const value = all(cell, 'v')[0]?.textContent ?? '';
        const ref = cell.getAttribute('r');
        cells[ref ? columnOf(ref) : i] = type === 's' ? shared[Number(value)] : type === 'inlineStr' ? textOf(cell) : value;
      });
      rows.push(Array.from(cells, (c) => c ?? ''));
    }
    rows.push([]);
  }
  return rows;
}

function readCsv(text) {
  const first = text.split('\n').slice(0, 20).join('\n');
  const separator = ['\t', ';', ','].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = [[]];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === separator) { rows.at(-1).push(cell); cell = ''; } else if (c === '\n') { rows.at(-1).push(cell); cell = ''; rows.push([]); } else if (c !== '\r') cell += c;
  }
  rows.at(-1).push(cell);
  return rows;
}

const readHtml = (text) => [...new DOMParser().parseFromString(text, 'text/html').querySelectorAll('tr')]
  .map((row) => [...row.cells].map((cell) => cell.textContent));

const clean = (value) => String(value ?? '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').replace(/\s+/g, ' ').trim();

function toDate(value) {
  if (/^\d{5}(\.\d+)?$/.test(value)) return new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(value)) * 864e5).toISOString().slice(0, 10);
  const iso = /^(20\d\d)-(\d\d)-(\d\d)/.exec(value);
  if (iso) return iso[0];
  const local = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4}|\d{2})(?!\d)/.exec(value);
  return local ? `${local[3].padStart(4, '20')}-${local[2].padStart(2, '0')}-${local[1].padStart(2, '0')}` : null;
}

function toAgorot(value) {
  const digits = value.replace(/₪|ש["״']{0,2}ח|ILS|NIS|[\s,]/gi, '').replace('−', '-').replace(/^(.+)-$/, '-$1');
  return /^-?\d*\.?\d+$/.test(digits) ? Math.round(Number(digits) * 100) : null;
}

function findColumns(row) {
  const find = (...patterns) => patterns.map((p) => row.findIndex((cell) => p.test(cell))).find((i) => i >= 0) ?? -1;
  const columns = {
    date: find(/^תאריך ה?(עסקה|רכישה)/, /^תאריך$/),
    merchant: find(/שם בית ה?עסק/, /בית ה?עסק/),
    amount: find(/^סכום ה?חיוב/, /^סכום ה?עסקה/, /^סכום/),
    currency: find(/^מטבע ה?חיוב/),
    category: find(/^קטגוריה/, /^ענף/),
    card: find(/4 ספרות/),
  };
  return columns.date >= 0 && columns.merchant >= 0 && columns.amount >= 0 ? columns : null;
}

// The card is named in a title row above its table, e.g. "המסתיים ב-1234"
// or "מסטרקארד - 1234".
function cardInTitle(row) {
  const line = row.join(' ');
  const numbers = line.match(/(?<![\d/.,])\d{4}(?![\d/.,])/g) ?? [];
  if (/מסתיי(ם|מת)/.test(line) && numbers.length === 1) return numbers[0];
  for (const cell of row) {
    const ending = /מסתיי(?:ם|מת) ב\D{0,3}(\d{4})(?!\d)/.exec(cell);
    if (ending) return ending[1];
    const last = /(?:^|[^\d/.])(\d{4})$/.exec(cell);
    if (last && !/^20[23]\d$/.test(last[1]) && /כרטיס|ויזה|מסטרקארד|ישראכרט|אמריקן|אמקס|דיינרס|גולד|פלטינ|visa|master|amex|gold|platinum/i.test(cell)) return last[1];
  }
  return null;
}

function guessIssuer(rows) {
  const text = rows.slice(0, 40).map((row) => row.map(clean).join(' ')).join(' ');
  if (/אמריקן אקספרס|amex/i.test(text)) return 'amex';
  if (/ישראכרט|isracard|תאריך רכישה/i.test(text)) return 'isracard';
  if (/קטגוריה/.test(text)) return 'max';
  return /כאל|ענף|\bcal\b/i.test(text) ? 'cal' : 'other';
}

function extract(rows) {
  let card = '';
  let columns = null;
  let skipped = 0;
  const transactions = [];
  for (const raw of rows) {
    const row = raw.map(clean);
    const header = findColumns(row);
    if (header) { columns = header; continue; }
    if (!columns) { card = cardInTitle(row) ?? card; continue; }
    const date = toDate(row[columns.date] ?? '');
    const merchant = (row[columns.merchant] ?? '').slice(0, 100);
    const amountText = row[columns.amount] ?? '';
    if (!date) card = cardInTitle(row) ?? card; // the next card's table
    if (!date || !merchant || !amountText) continue; // totals, notes, pending charges
    const currency = row[columns.currency] ?? '';
    const amount = toAgorot(amountText);
    if (amount === null || (currency && !/₪|ש.{0,2}ח|שקל|ILS|NIS/i.test(currency))) { skipped++; continue; }
    if (amount) transactions.push({
      date, merchant, amount, category: row[columns.category] ?? '', card: /\d{4}$/.exec(row[columns.card] ?? '')?.[0] ?? card,
    });
  }
  return { found: Boolean(columns), transactions, skipped };
}

const MONEY = /[₪$€]?\s?[-−]?\s?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}(?!\d)[-−]?\s?[₪$€]?/g;
const DATE = /(?<![\d/.])\d{1,2}[./-]\d{1,2}[./-](?:20\d\d|\d\d)(?!\d)/g;

// A PDF has no real columns, so a charge is any line with a date, a name and
// an amount. When a line has two amounts, the one under "סכום חיוב" counts, or
// else the leftmost: statements put the charge after the original price.
function extractPdf(rows) {
  let card = '';
  let chargeAt = null;
  let skipped = 0;
  const transactions = [];
  for (const row of rows) {
    const line = row.map((cell) => cell.text).join(' ');
    const header = /תאריך|בית ה?עסק/.test(line) && row.find((cell) => /^(סכום )?ה?חיוב( ב?(ש"ח|₪))?$/.test(cell.text));
    if (header) chargeAt = header.middle;
    const dates = line.match(DATE);
    const amounts = row.flatMap((cell) => (cell.text.replace(DATE, ' ').match(MONEY) ?? []).map((text) => ({ text, middle: cell.middle })));
    const names = row.map((cell) => clean(cell.text.replace(DATE, ' ').replace(MONEY, ' ').replace(/[₪$€]/g, ' ')))
      .filter((text) => (text.match(/[A-Za-z\u05d0-\u05ea]/g) ?? []).length > 1);
    if (!dates || !amounts.length || !names.length || /סה["״']{1,2}כ|סך הכל|סך חיוב|לחיוב ב|מועד ה?חיוב/.test(line)) {
      card = cardInTitle(row.map((cell) => clean(cell.text))) ?? card;
      continue;
    }
    const charge = chargeAt === null ? amounts.at(-1)
      : amounts.reduce((best, a) => (Math.abs(a.middle - chargeAt) <= Math.abs(best.middle - chargeAt) ? a : best));
    const amount = /[$€]/.test(charge.text) ? null : toAgorot(clean(charge.text));
    if (amount === null) { skipped++; continue; }
    if (amount) transactions.push({ date: toDate(dates[0]), merchant: names[0].slice(0, 100), amount, category: '', card });
  }
  return { found: true, transactions, skipped };
}

const sha256 = async (text) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))]
  .map((b) => b.toString(16).padStart(2, '0')).join('');

export async function readStatement(file, askPassword) {
  if (file.size > 15e6) throw new Error('הקובץ גדול מדי');
  const buffer = await file.arrayBuffer();
  const head = new Uint8Array(buffer.slice(0, 4));
  const isPdf = new TextDecoder('latin1').decode(buffer.slice(0, 1024)).includes('%PDF-');
  let rows;
  if (isPdf) rows = await readPdf(buffer, askPassword);
  else if (head[0] === 0x50 && head[1] === 0x4b) rows = await readXlsx(buffer);
  else if (head[0] === 0xd0 && head[1] === 0xcf) throw new Error('זה קובץ xls ישן. פתחו אותו באקסל, שמרו כ־xlsx ונסו שוב');
  else {
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { text = new TextDecoder('windows-1255').decode(buffer); }
    rows = /^\s*</.test(text) ? readHtml(text) : readCsv(text);
  }
  const { found, transactions, skipped } = isPdf ? extractPdf(rows) : extract(rows);
  if (!found) throw new Error('לא מצאתי בקובץ טבלת עסקאות עם תאריך, בית עסק וסכום');
  if (!transactions.length) throw new Error(isPdf ? 'קראתי את ה־PDF, אבל לא זיהיתי בו שורות של חיובים בשקלים' : 'לא מצאתי בקובץ חיובים בשקלים');

  // Two identical purchases on one day are real, so each gets its own number.
  const seen = new Map();
  const next = (key) => { seen.set(key, (seen.get(key) ?? 0) + 1); return seen.get(key); };
  const groups = new Map();
  for (const t of transactions) {
    const base = `${t.date}|${t.merchant}|${t.amount}`;
    const old = await sha256(`${base}|${next(base)}`);
    const id = t.card ? await sha256(`${base}|${next(`${base}|${t.card}`)}|${t.card}`) : old;
    const key = `${t.card}|${t.merchant}`;
    const group = groups.get(key) ?? { card: t.card, merchant: t.merchant, category: t.category, total: 0, transactions: [] };
    group.total += t.amount;
    group.transactions.push({ id, old, amount: t.amount });
    groups.set(key, group);
  }
  return {
    skipped,
    total: transactions.reduce((n, t) => n + t.amount, 0),
    count: transactions.length,
    issuer: guessIssuer(isPdf ? rows.map((row) => row.map((cell) => cell.text)) : rows),
    cards: [...new Set(transactions.map((t) => t.card))],
    groups: [...groups.values()].sort((a, b) => b.total - a.total),
  };
}
