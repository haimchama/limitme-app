import { parseAmount, formatAmount, difference, totals, toCsv } from './money.js';

const app = document.getElementById('app');
const toastBox = document.getElementById('toast');
const METHODS = { debit: 'הוראת קבע', card: 'כרטיס אשראי', cash: 'מזומן' };
const SECTIONS = {
  income: { title: 'הכנסות', add: 'הוספת הכנסה', who: 'מי קיבל', hint: 'משכורת, קצבת ילדים…' },
  fixed: { title: 'הוצאות קבועות', add: 'הוספת הוצאה קבועה', who: 'מי שילם', hint: 'משכנתא, ארנונה, גן…' },
  variable: { title: 'הוצאות משתנות', add: 'הוספת הוצאה משתנה', who: 'מי שילם', hint: 'סופר, דלק, בילויים…' },
};

const { prefs } = globalThis;
let view = 'month';
let year = null; // data of the year view
let onlyOpen = false;
let query = '';
let state = null;
let month = thisMonth();
let pending = 0; // saves in flight
let failed = 0; // saves waiting for a retry
let edits = 0; // bumped by every local change, so stale reads are dropped

// ---------- helpers ----------

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node && key !== 'list') node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

function thisMonth() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}
function shiftMonth(value, by) {
  const [y, m] = value.split('-').map(Number);
  const n = y * 12 + (m - 1) + by;
  return `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
}
const monthName = (value) => new Date(`${value}-15T12:00:00`).toLocaleDateString('he-IL', { month: 'long', year: 'numeric' });

// Sign and digits stay together inside right-to-left text.
const shekels = (n, signed) => `\u2066${n < 0 ? '−' : signed && n > 0 ? '+' : ''}\u2060₪${formatAmount(Math.abs(n))}\u2069`;
const tone = (n) => (n > 0 ? 'good' : n < 0 ? 'bad' : '');

async function api(path, method = 'GET', body) {
  let response;
  try {
    response = await fetch(`/api/${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body && JSON.stringify(body),
    });
  } catch {
    throw Object.assign(new Error('אין חיבור לאינטרנט'), { status: 0 });
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error ?? 'משהו השתבש. נסו שוב'), { status: response.status });
  return data;
}

// Stretch the password here, so it never leaves the device.
async function stretch(username, password) {
  const bytes = (s) => new TextEncoder().encode(s);
  const name = username.trim().normalize('NFKC').toLowerCase();
  const material = await crypto.subtle.importKey('raw', bytes(password.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: bytes(`limitme:${name}`), iterations: 600000 }, material, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

let toastTimer;
function toast(message, action, sticky) {
  clearTimeout(toastTimer);
  toastBox.replaceChildren(el('span', {}, message));
  if (action) {
    toastBox.append(el('button', { type: 'button', onclick: () => { hideToast(); action.run(); } }, action.label));
  }
  toastBox.classList.add('show');
  if (!sticky) toastTimer = setTimeout(hideToast, action ? 8000 : 4000);
}
const hideToast = () => { toastBox.classList.remove('show'); toastBox.replaceChildren(); };

// ---------- saving and syncing ----------

const retries = new Set();

async function save(task) {
  pending++; edits++;
  try {
    return await task();
  } catch (error) {
    if (error.status === 401) { showLogin('פג תוקף ההתחברות. היכנסו שוב'); return undefined; }
    if (error.status === 404) { toast('השורה כבר נמחקה במכשיר השני'); return undefined; }
    if (error.status >= 400 && error.status < 500) { toast(error.message); return undefined; }
    retries.add(task);
    failed = retries.size;
    toast(`לא נשמר: ${error.message}`, { label: 'ניסיון נוסף', run: retryAll }, true);
    return undefined;
  } finally {
    pending--;
  }
}
async function retryAll() {
  const tasks = [...retries];
  retries.clear();
  failed = 0;
  for (const task of tasks) await save(task);
  if (!failed) { toast('הכול נשמר'); load(); }
}

const isEditing = () => app.contains(document.activeElement) && document.activeElement.matches('input:not([type=checkbox]), select');

async function load({ background = false } = {}) {
  const wanted = month;
  const seen = edits;
  try {
    const fresh = await api(`state?month=${wanted}`);
    if (view !== 'month' || wanted !== month || seen !== edits || pending || failed) return;
    if (background && (isEditing() || document.querySelector('dialog[open]'))) return;
    if (background && JSON.stringify(fresh) === JSON.stringify(state)) return;
    state = fresh;
    renderMonth();
  } catch (error) {
    if (error.status === 401) return showLogin();
    if (!background) toast(error.message, { label: 'ניסיון נוסף', run: () => load() }, true);
  }
}
const sync = () => {
  if (!state || document.hidden) return;
  if (view === 'year') loadYear(year?.year, { background: true }); else load({ background: true });
};
setInterval(sync, 15000);
document.addEventListener('visibilitychange', sync);
window.addEventListener('beforeunload', (event) => { if (pending || failed) event.preventDefault(); });

async function goTo(next) {
  view = 'month';
  if (failed) return toast('יש שינויים שלא נשמרו', { label: 'ניסיון נוסף', run: retryAll }, true);
  month = next;
  edits++;
  await load();
}

// ---------- the month ----------

function topBar(name, nav) {
  const tab = (id, label, open) => el('button', { type: 'button', 'aria-current': view === id ? 'page' : 'false', onclick: open }, label);
  return el('header', { className: 'top' },
    el('h1', {}, 'הוצאות הבית'),
    el('nav', { className: 'tabs', 'aria-label': 'תצוגה' },
      tab('month', 'חודש', () => goTo(month)),
      tab('year', 'שנה', () => loadYear(month.slice(0, 4)))),
    el('button', { type: 'button', className: 'account', onclick: showSettings }, `הגדרות · ${name}`),
    nav);
}

const stepper = (label, previous, next, extra) => el('nav', { className: 'months', 'aria-label': 'מעבר בין תקופות' },
  el('button', { type: 'button', ariaLabel: 'הקודם', onclick: previous }, '→'),
  el('strong', { ariaLive: 'polite' }, label),
  el('button', { type: 'button', ariaLabel: 'הבא', onclick: next }, '←'),
  extra);

function renderMonth() {
  const me = state.users.find((u) => u.id === state.me);
  const empty = !state.entries.length;
  document.title = `הוצאות הבית · ${monthName(month)}`;
  app.className = 'month';
  app.replaceChildren(
    topBar(me.name, stepper(monthName(month), () => goTo(shiftMonth(month, -1)), () => goTo(shiftMonth(month, 1)),
      month === thisMonth() ? null
        : el('button', { type: 'button', className: 'today', onclick: () => goTo(thisMonth()) }, 'לחודש הנוכחי'))),
    el('section', { id: 'summary', 'aria-label': 'סיכום החודש' }),
    ...(empty && state.previous ? [copyOffer()] : []),
    ...(empty ? [] : [filterBar()]),
    ...Object.keys(SECTIONS).map(renderSection),
    el('p', { className: 'tip' }, 'אפשר לכתוב תרגיל בתא סכום, למשל 350+120. הסימן ✓ ממלא בפועל את הסכום שתוכנן.'),
  );
  refreshTotals();
  applyFilter();
}

function filterBar() {
  const search = el('input', {
    type: 'search', value: query, placeholder: 'חיפוש שורה', ariaLabel: 'חיפוש שורה', autocomplete: 'off',
    oninput: () => { query = search.value; applyFilter(); },
  });
  const open = el('input', { type: 'checkbox', checked: onlyOpen, onchange: () => { onlyOpen = open.checked; applyFilter(); } });
  return el('div', { className: 'filters' }, search,
    el('label', { className: 'check' }, open, el('span', {}, 'רק מה שעוד לא מולא בפועל')),
    el('p', { id: 'filter-note', role: 'status' }));
}

function applyFilter() {
  const wanted = query.trim().toLowerCase();
  let hidden = 0;
  for (const entry of state.entries) {
    const row = document.getElementById(`row-${entry.id}`);
    if (!row) continue;
    row.hidden = (onlyOpen && entry.actual !== null) || !entry.name.toLowerCase().includes(wanted);
    if (row.hidden) hidden++;
  }
  const note = document.getElementById('filter-note');
  if (note) note.textContent = hidden ? `מוצגות ${state.entries.length - hidden} מתוך ${state.entries.length} שורות. הסיכומים כוללים את כולן.` : '';
}

const ORDER = {
  added: () => 0,
  name: (a, b) => (!a.name - !b.name) || a.name.localeCompare(b.name, 'he'),
  amount: (a, b) => (b.actual ?? b.planned ?? 0) - (a.actual ?? a.planned ?? 0),
};

// ---------- the year ----------

async function loadYear(wanted, { background = false } = {}) {
  if (!wanted) return;
  if (failed) { toast('יש שינויים שלא נשמרו', { label: 'ניסיון נוסף', run: retryAll }, true); return; }
  view = 'year';
  const seen = ++edits;
  try {
    const fresh = await api(`year?year=${wanted}`);
    if (view !== 'year' || seen !== edits) return;
    if (background && (document.querySelector('dialog[open]') || JSON.stringify(fresh) === JSON.stringify(year))) return;
    year = fresh;
    renderYear();
  } catch (error) {
    if (error.status === 401) showLogin();
    else if (!background) toast(error.message, { label: 'ניסיון נוסף', run: () => loadYear(wanted) }, true);
  }
}

function renderYear() {
  const number = Number(year.year);
  const months = Array.from({ length: 12 }, (_, i) => {
    const id = `${year.year}-${String(i + 1).padStart(2, '0')}`;
    return { id, short: new Date(`${id}-15T12:00:00`).toLocaleDateString('he-IL', { month: 'short' }), data: year.months.find((m) => m.month === id) };
  });
  const income = year.months.reduce((n, m) => n + m.income, 0);
  const expenses = year.months.reduce((n, m) => n + m.expenses, 0);
  const balance = income - expenses;
  const step = (by) => { if (number + by >= 2000 && number + by <= 2099) loadYear(String(number + by)); };
  document.title = `הוצאות הבית · ${year.year}`;
  app.className = 'month';
  app.replaceChildren(
    topBar(year.name, stepper(year.year, () => step(-1), () => step(1), null)),
    ...(year.months.length ? [
      el('section', { className: 'year-total' },
        el('h2', {}, balance >= 0 ? `נשארו ${shekels(balance)} השנה` : `חסרים ${shekels(-balance)} השנה`),
        el('p', {}, `הכנסות ${shekels(income)}, הוצאות ${shekels(expenses)}. ${year.months.length === 1 ? 'יש נתונים לחודש אחד.' : `בממוצע ${shekels(Math.round(balance / year.months.length / 100) * 100, true)} לחודש, ב־${year.months.length} חודשים שיש בהם נתונים.`}`)),
      yearChart(months),
      yearTable(months, income, expenses),
      el('p', { className: 'tip' }, 'שורה שעוד לא מולאה בפועל נספרת לפי התכנון, כמו בסיכום החודשי.'),
    ] : [el('section', { className: 'copy' }, el('p', {}, `עוד אין נתונים לשנת ${year.year}.`),
      el('button', { type: 'button', className: 'primary', onclick: () => goTo(month) }, 'חזרה לחודש'))]),
  );
}

function niceStep(max) {
  const raw = max / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((n) => n * power).find((n) => n >= raw);
}

function yearChart(months) {
  const max = Math.max(...year.months.flatMap((m) => [m.income, m.expenses])) / 100 || 1;
  const stepSize = niceStep(max);
  const top = Math.ceil(max / stepSize) * stepSize;
  const compact = (n) => (top >= 10000 && n ? `${n / 1000}K` : n.toLocaleString('en-US'));
  const at = (node, property, value) => { node.style[property] = `${(value / top) * 100}%`; return node; };

  const hint = 'לחיצה על חודש פותחת אותו.';
  const readout = el('p', { className: 'readout' }, hint);
  const plot = el('div', { className: 'plot' });
  for (let tick = 0; tick <= top + stepSize / 2; tick += stepSize) {
    plot.append(at(el('div', { className: 'grid' }, el('span', { dir: 'ltr' }, compact(tick))), 'bottom', tick));
  }
  const columns = months.map(({ id, short, data }) => {
    const detail = data
      ? `${monthName(id)}: הכנסות ${shekels(data.income)}, הוצאות ${shekels(data.expenses)}, מאזן ${shekels(data.income - data.expenses, true)}`
      : `${monthName(id)}: אין נתונים`;
    const show = () => { readout.textContent = detail; };
    const reset = () => { readout.textContent = hint; };
    return el('button', {
      type: 'button', className: 'column', ariaLabel: detail,
      onmouseenter: show, onmouseleave: reset, onfocus: show, onblur: reset, onclick: () => goTo(id),
    },
    el('span', { className: 'bars' },
      at(el('i', { className: 'bar in' }), 'height', (data?.income ?? 0) / 100),
      at(el('i', { className: 'bar out' }), 'height', (data?.expenses ?? 0) / 100)),
    el('span', { className: 'tick' }, short));
  });
  plot.append(el('div', { className: 'columns' }, ...columns));
  return el('section', { className: 'chart' },
    el('div', { className: 'chart-head' }, el('h2', {}, 'הכנסות מול הוצאות'),
      el('ul', { className: 'legend' },
        el('li', {}, el('i', { className: 'in' }), 'הכנסות'), el('li', {}, el('i', { className: 'out' }), 'הוצאות'))),
    readout, plot);
}

function yearTable(months, income, expenses) {
  const cells = (a, b) => [
    el('td', { className: 'num' }, shekels(a)), el('td', { className: 'num' }, shekels(b)),
    el('td', { className: `num ${tone(a - b)}` }, shekels(a - b, true))];
  return el('section', { className: 'year-table' }, el('table', {},
    el('thead', {}, el('tr', {}, ...['חודש', 'הכנסות', 'הוצאות', 'מאזן'].map((t, i) => el('th', { scope: 'col', className: i ? 'num' : '' }, t)))),
    el('tbody', {}, ...months.filter((m) => m.data).map((m) => el('tr', {},
      el('th', { scope: 'row' }, el('button', { type: 'button', className: 'link', onclick: () => goTo(m.id) }, m.short)),
      ...cells(m.data.income, m.data.expenses)))),
    el('tfoot', {}, el('tr', {}, el('th', { scope: 'row' }, 'סה״כ'), ...cells(income, expenses)))));
}

// ---------- rows ----------

function copyOffer() {
  return el('section', { className: 'copy' },
    el('p', {}, `החודש עוד ריק. אפשר להתחיל מהשורות ומהתכנון של ${monthName(state.previous)}, בלי הסכומים בפועל.`),
    el('button', {
      type: 'button', className: 'primary',
      onclick: async (event) => {
        event.target.disabled = true;
        if (!await save(() => api('copy', 'POST', { month: state.month }))) event.target.disabled = false;
        load();
      },
    }, `העתקה מ${monthName(state.previous)}`));
}

function renderSection(kind) {
  const info = SECTIONS[kind];
  const income = kind === 'income';
  const body = el('tbody', {}, ...state.entries.filter((e) => e.kind === kind).sort(ORDER[prefs.get('order')] ?? ORDER.added).map(renderRow));
  return el('section', { className: `ledger ${kind}` },
    el('h2', {}, info.title),
    el('table', {},
      el('thead', {}, el('tr', {},
        el('th', { scope: 'col' }, income ? 'הכנסה' : 'הוצאה'),
        income ? null : el('th', { scope: 'col' }, 'אמצעי תשלום'),
        el('th', { scope: 'col' }, info.who),
        el('th', { scope: 'col', className: 'num' }, 'תכנון'),
        el('th', { scope: 'col', className: 'num' }, 'בפועל'),
        el('th', { scope: 'col', className: 'num' }, 'הפרש'),
        el('th', { className: 'del' }, el('span', { className: 'sr' }, 'מחיקה')))),
      body,
      el('tfoot', {}, el('tr', {},
        el('th', { scope: 'row', colSpan: income ? 2 : 3 }, 'סה״כ'),
        el('td', { className: 'num planned', id: `${kind}-planned`, 'data-label': 'תכנון' }),
        el('td', { className: 'num actual', id: `${kind}-actual`, 'data-label': 'בפועל' }),
        el('td', { className: 'num diff', id: `${kind}-difference`, 'data-label': 'הפרש' }),
        el('td', { className: 'del' })))),
    el('button', { type: 'button', className: 'add', onclick: (event) => addRow(kind, body, event.currentTarget) }, `+ ${info.add}`));
}

function renderRow(entry) {
  const info = SECTIONS[entry.kind];
  const label = (what) => `${what}${entry.name ? `, ${entry.name}` : ''}`;
  const update = (fields) => {
    Object.assign(entry, fields);
    refreshTotals();
    save(() => api(`entries/${entry.id}`, 'PATCH', fields));
  };

  const name = el('input', {
    type: 'text', value: entry.name, maxLength: 120, placeholder: info.hint, ariaLabel: 'שם', autocomplete: 'off',
    onchange: () => update({ name: name.value.trim() }),
  });
  const method = el('select', { ariaLabel: label('אמצעי תשלום'), onchange: () => update({ method: method.value }) },
    ...Object.entries(METHODS).map(([value, text]) => el('option', { value, selected: value === entry.method }, text)));
  const payer = el('select', {
    ariaLabel: label(info.who),
    onchange: () => update({ payer_id: payer.value ? Number(payer.value) : null }),
  },
  ...state.users.map((u) => el('option', { value: u.id, selected: u.id === entry.payer_id }, u.name)),
  el('option', { value: '', selected: entry.payer_id === null }, 'משותף'));

  const amount = (field, title) => {
    const input = el('input', {
      type: 'text', className: 'amount', value: formatAmount(entry[field]), ariaLabel: label(title), autocomplete: 'off', dir: 'ltr',
      placeholder: '–',
      onfocus: () => input.select(),
      onchange: () => {
        const value = parseAmount(input.value);
        input.setAttribute('aria-invalid', value === undefined);
        if (value === undefined) return toast('הסכום לא ברור. אפשר לכתוב מספר, או תרגיל כמו 350+120');
        input.value = formatAmount(value);
        return update({ [field]: value });
      },
    });
    return input;
  };

  const actual = amount('actual', 'בפועל');
  const row = el('tr', {
    id: `row-${entry.id}`,
    onkeydown: (event) => {
      if (event.key === 'Enter' && event.target.matches('input')) event.target.blur();
    },
  },
  el('td', { className: 'name' }, name),
  entry.kind === 'income' ? null : el('td', { className: 'method' }, method),
  el('td', { className: 'payer' }, payer),
  el('td', { className: 'num planned', 'data-label': 'תכנון' }, amount('planned', 'תכנון')),
  el('td', { className: 'num actual', 'data-label': 'בפועל' }, actual,
    el('button', {
      type: 'button', className: 'done', title: 'בפועל כמו בתכנון', ariaLabel: label('בפועל כמו בתכנון'),
      onclick: () => { actual.value = formatAmount(entry.planned); actual.focus(); update({ actual: entry.planned }); actual.blur(); },
    }, '✓')),
  el('td', { className: 'num diff', 'data-label': 'הפרש' }),
  el('td', { className: 'del' },
    el('button', { type: 'button', ariaLabel: label('מחיקת השורה'), title: 'מחיקה', onclick: () => removeRow(entry, row) }, '×')));
  return row;
}

function defaultPayer() {
  const choice = prefs.get('payer');
  if (choice === 'joint') return null;
  return choice === 'partner' ? (state.users.find((u) => u.id !== state.me)?.id ?? state.me) : state.me;
}

async function addRow(kind, body, button) {
  button.disabled = true;
  const at = state.month;
  const entry = await save(() => api('entries', 'POST', {
    month: at, kind, method: kind === 'income' ? 'debit' : prefs.get('method'), payer_id: defaultPayer(),
  }));
  button.disabled = false;
  if (!entry || state.month !== at) return;
  state.entries.push(entry);
  if (onlyOpen || query) {
    onlyOpen = false; query = '';
    document.querySelector('.filters')?.replaceWith(filterBar());
    applyFilter();
  }
  const row = renderRow(entry);
  // A background refresh may have redrawn the table meanwhile.
  (body.isConnected ? body : document.querySelector(`.${kind} tbody`)).append(row);
  document.querySelector('.copy')?.remove();
  refreshTotals();
  row.querySelector('input').focus();
}

async function removeRow(entry, row) {
  state.entries = state.entries.filter((e) => e !== entry);
  row.remove();
  refreshTotals();
  toast(`${entry.name || 'השורה'} – נמחק`, {
    label: 'ביטול',
    run: async () => { await save(() => api('entries', 'POST', entry)); load(); },
  });
  await save(() => api(`entries/${entry.id}`, 'DELETE'));
}

function setDifference(cell, value) {
  cell.textContent = value === null ? '' : value === 0 ? '0' : shekels(value, true);
  cell.className = `num diff ${tone(value)}`;
}

function refreshTotals() {
  const sums = totals(state.entries);
  for (const entry of state.entries) {
    const cell = document.querySelector(`#row-${entry.id} .diff`);
    if (!cell) continue;
    setDifference(cell, difference(entry));
    cell.closest('tr').classList.toggle('open', entry.actual === null && Boolean(entry.planned));
  }
  for (const kind of Object.keys(SECTIONS)) {
    document.getElementById(`${kind}-planned`).textContent = shekels(sums[kind].planned);
    document.getElementById(`${kind}-actual`).textContent = shekels(sums[kind].actual);
    setDifference(document.getElementById(`${kind}-difference`), sums[kind].difference);
  }
  renderSummary(sums);
}

function renderSummary(sums) {
  const { expected } = sums.balance;
  const blank = !state.entries.some((e) => e.planned || e.actual);
  const verdict = blank ? 'עוד אין נתונים לחודש הזה'
    : expected === 0 ? 'אתם מאוזנים בדיוק'
      : expected > 0 ? 'אתם מאוזנים' : 'אתם לא מאוזנים';
  const detail = blank ? 'הוסיפו הכנסות והוצאות, והסיכום יופיע כאן.'
    : (expected === 0 ? 'ההכנסות מכסות בדיוק את ההוצאות.'
      : expected > 0 ? `נשארים ${shekels(expected)} אחרי כל ההוצאות.`
        : `חסרים ${shekels(-expected)} כדי לכסות את ההוצאות.`)
      + (sums.open ? ` לפי הסכומים בפועל, ולפי התכנון ${sums.open === 1 ? 'בשורה אחת שעוד לא מולאה' : `ב־${sums.open} שורות שעוד לא מולאו`}.` : '');

  const line = (title, planned, actual, className = '') => el('tr', { className },
    el('th', { scope: 'row' }, title),
    el('td', { className: `num ${className ? tone(planned) : ''}` }, shekels(planned)),
    el('td', { className: `num ${className ? tone(actual) : ''}` }, shekels(actual)));
  const share = sums.income.expected ? Math.round(((sums.fixed.expected + sums.variable.expected) / sums.income.expected) * 100) : null;
  const meter = el('div', { className: 'meter' }, el('i', {}));
  meter.firstChild.style.width = `${Math.min(share ?? 0, 100)}%`;
  const { goal } = state;
  const list = (title, items) => (items.length
    ? el('div', { className: 'split' }, el('h3', {}, title), el('dl', {}, ...items.map(([name, sum]) => el('div', {}, el('dt', {}, name), el('dd', {}, shekels(sum))))))
    : null);
  const people = [...state.users, { id: null, name: 'משותף' }].filter((u) => u.id !== null || sums.paid.get(null));

  document.getElementById('summary').replaceChildren(
    el('div', { className: `verdict ${blank ? '' : expected < 0 ? 'bad' : 'good'}` },
      el('h2', {}, verdict),
      el('p', {}, detail),
      blank || share === null ? null : el('div', { className: 'share' }, meter, el('p', {}, `ההוצאות הן ${share}% מההכנסות`)),
      blank || !goal ? null : el('p', { className: 'goal' }, expected >= goal
        ? `✓ יעד החיסכון (${shekels(goal)}) מושג`
        : `ליעד החיסכון (${shekels(goal)}) חסרים ${shekels(goal - expected)}`)),
    el('table', { className: 'balance' },
      el('thead', {}, el('tr', {}, el('td', {}), el('th', { scope: 'col', className: 'num' }, 'תכנון'), el('th', { scope: 'col', className: 'num' }, 'בפועל'))),
      el('tbody', {},
        line('הכנסות', sums.income.planned, sums.income.actual),
        line('הוצאות קבועות', sums.fixed.planned, sums.fixed.actual),
        line('הוצאות משתנות', sums.variable.planned, sums.variable.actual),
        line('מאזן', sums.balance.planned, sums.balance.actual, 'final'))),
    sums.paid.size ? el('div', { className: 'splits' },
      list('מי שילם', people.map((u) => [u.name, sums.paid.get(u.id) ?? 0])),
      list('איך שילמנו', Object.entries(METHODS).filter(([id]) => sums.methods.has(id)).map(([id, name]) => [name, sums.methods.get(id)]))) : '');
}

// ---------- accounts ----------

const field = (label, props) => el('label', {}, el('span', {}, label), el('input', { required: true, ...props }));
const usernameField = (label, name) => field(label, { name, autocapitalize: 'none', autocomplete: 'username', spellcheck: false, maxLength: 40, dir: 'auto' });
const passwordField = (label, name, fresh) => field(label, {
  name, type: 'password', autocomplete: fresh ? 'new-password' : 'current-password', dir: 'ltr', ...(fresh ? { minLength: 10 } : {}),
});

function form(button, children, submit) {
  const error = el('p', { className: 'error', role: 'alert' });
  const action = el('button', { className: 'primary' }, button);
  return el('form', {
    onsubmit: async (event) => {
      event.preventDefault();
      error.textContent = '';
      action.disabled = true;
      try {
        await submit(Object.fromEntries(new FormData(event.target)));
      } catch (problem) {
        error.textContent = problem.message;
      } finally {
        action.disabled = false;
      }
    },
  }, ...children, error, action);
}

function gate(title, intro, ...content) {
  document.querySelector('dialog')?.close();
  view = 'month';
  year = null;
  query = '';
  onlyOpen = false;
  state = null;
  retries.clear();
  failed = 0;
  document.title = 'הוצאות הבית';
  app.className = 'gate';
  app.replaceChildren(el('h1', {}, title), intro ? el('p', {}, intro) : '', ...content);
}

async function entered() {
  month = thisMonth();
  edits++;
  hideToast();
  await load();
}

function showLogin(message = '') {
  gate('הוצאות הבית', message,
    form('כניסה', [usernameField('שם משתמש', 'username'), passwordField('סיסמה', 'password')], async (data) => {
      await api('login', 'POST', { username: data.username, key: await stretch(data.username, data.password) });
      await entered();
    }),
    el('button', { type: 'button', className: 'link', onclick: showReset }, 'שכחתי את הסיסמה'));
}

function showReset() {
  gate('סיסמה חדשה', 'צריך את קוד ההקמה ששמרתם.',
    form('שמירה וכניסה', [
      field('קוד הקמה', { name: 'code', autocomplete: 'off', dir: 'ltr' }),
      usernameField('שם משתמש', 'username'),
      passwordField('סיסמה חדשה (לפחות 10 תווים)', 'password', true),
    ], async (data) => {
      await api('reset', 'POST', { code: data.code, username: data.username, key: await stretch(data.username, data.password) });
      await entered();
    }),
    el('button', { type: 'button', className: 'link', onclick: () => showLogin() }, 'חזרה לכניסה'));
}

function showSetup() {
  const person = (title, n) => el('fieldset', {}, el('legend', {}, title),
    field('שם שיוצג בטבלה', { name: `name${n}`, maxLength: 40, autocomplete: 'off' }),
    usernameField('שם משתמש לכניסה', `username${n}`),
    passwordField('סיסמה (לפחות 10 תווים)', `password${n}`, true));
  gate('הקמת האפליקציה', 'פעם אחת בלבד: מגדירים כניסה לכל אחד מכם. את הסיסמאות אפשר להחליף אחר כך.',
    form('יצירת שני המשתמשים', [
      field('קוד הקמה', { name: 'code', autocomplete: 'off', dir: 'ltr' }),
      person('המשתמש שלי', 1), person('בן או בת הזוג', 2),
    ], async (data) => {
      const users = await Promise.all([1, 2].map(async (n) => ({
        name: data[`name${n}`], username: data[`username${n}`], key: await stretch(data[`username${n}`], data[`password${n}`]),
      })));
      await api('setup', 'POST', { code: data.code, users });
      await entered();
    }));
}

function choices(title, key, options, after) {
  return el('fieldset', { className: 'choices' }, el('legend', {}, title), el('div', {},
    ...Object.entries(options).map(([value, label]) => el('label', { className: key === 'accent' ? `swatch ${value}` : '' },
      el('input', {
        type: 'radio', name: key, value, checked: prefs.get(key) === value,
        onchange: () => { prefs.set(key, value); after?.(); },
      }), el('span', {}, label)))));
}

function download(name, entries, users) {
  const who = (id) => users.find((u) => u.id === id)?.name ?? 'משותף';
  const money = (n) => (n === null ? '' : (n / 100).toFixed(2));
  const rows = entries.map((e) => [e.month, SECTIONS[e.kind].title, e.name, e.kind === 'income' ? '' : METHODS[e.method], who(e.payer_id),
    money(e.planned), money(e.actual), money(difference(e))]);
  const csv = toCsv([['חודש', 'סוג', 'שם', 'אמצעי תשלום', 'מי', 'תכנון', 'בפועל', 'הפרש'], ...rows]);
  const link = el('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })), download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

function showSettings() {
  const { users, me, username, goal } = state;
  const partner = users.find((u) => u.id !== me);
  const refresh = () => (view === 'year' ? loadYear(year.year) : load());
  const attempt = (work) => async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try { await work(); } catch (error) {
      if (error.status === 401) { dialog.close(); showLogin(); } else notice(error.message);
    } finally { button.disabled = false; }
  };
  // A modal dialog covers the toast, so messages appear inside it.
  const status = el('p', { className: 'notice', role: 'status' });
  const notice = (message) => { status.textContent = message; status.scrollIntoView({ block: 'nearest' }); };
  const plain = (label, work) => el('button', { type: 'button', className: 'plain', onclick: attempt(work) }, label);

  const dialog = el('dialog', { className: 'settings', 'aria-labelledby': 'settings-title', onclose: () => dialog.remove() },
    el('header', {}, el('h2', { id: 'settings-title' }, 'הגדרות'),
      el('button', { type: 'button', className: 'close', ariaLabel: 'סגירת ההגדרות', onclick: () => dialog.close() }, '×')),
    status,
    el('section', {}, el('h3', {}, 'מראה'), el('p', { className: 'tip' }, 'נשמר במכשיר הזה בלבד.'),
      choices('ערכת צבעים', 'theme', { auto: 'לפי המכשיר', light: 'בהיר', dark: 'כהה' }),
      choices('צבע', 'accent', { blue: 'כחול', green: 'ירוק', purple: 'סגול', wine: 'יין', graphite: 'גרפיט' }),
      choices('גודל טקסט', 'size', { normal: 'רגיל', large: 'גדול', huge: 'גדול מאוד' }),
      choices('צפיפות', 'density', { comfortable: 'מרווח', compact: 'צפוף' })),
    el('section', {}, el('h3', {}, 'הטבלאות'), el('p', { className: 'tip' }, 'נשמר במכשיר הזה בלבד.'),
      choices('סדר השורות', 'order', { added: 'לפי ההוספה', name: 'לפי שם', amount: 'מהסכום הגבוה' }, () => { if (view === 'month') load(); }),
      choices('אמצעי תשלום בשורה חדשה', 'method', METHODS),
      choices('מי שילם בשורה חדשה', 'payer', { me: 'אני', ...(partner ? { partner: partner.name } : {}), joint: 'משותף' })),
    el('section', {}, el('h3', {}, 'יעד חיסכון חודשי'), el('p', { className: 'tip' }, 'משותף לשניכם. שדה ריק מבטל את היעד.'),
      form('שמירת היעד', [field('כמה תרצו שיישאר בסוף החודש', { name: 'goal', value: formatAmount(goal), required: false, inputMode: 'decimal', dir: 'ltr', autocomplete: 'off' })],
        async (data) => {
          const value = parseAmount(data.goal);
          if (value === undefined) throw new Error('הסכום לא ברור. כתבו מספר, למשל 1500');
          await api('goal', 'POST', { goal: value || null });
          notice(value ? 'היעד נשמר' : 'היעד בוטל');
          state.goal = value || null;
          refresh();
        })),
    el('section', {}, el('h3', {}, 'ייצוא לאקסל'), el('div', { className: 'actions' },
      plain(`רק ${monthName(state.month)}`, async () => download(`budget-${state.month}.csv`, state.entries, users)),
      plain('כל החודשים', async () => download('budget-all.csv', (await api('export')).entries, users)))),
    el('section', {}, el('h3', {}, 'החשבון שלי'),
      form('שמירת השם', [field('השם שמוצג בטבלה', { name: 'name', value: users.find((u) => u.id === me).name, maxLength: 40, autocomplete: 'off' })],
        async (data) => {
          const { name } = await api('profile', 'POST', { name: data.name });
          users.find((u) => u.id === me).name = name;
          notice('השם נשמר');
          refresh();
        }),
      el('details', {}, el('summary', {}, 'החלפת סיסמה'),
        form('החלפת הסיסמה', [
          el('input', { name: 'username', value: username, autocomplete: 'username', readOnly: true, hidden: true }),
          passwordField('הסיסמה הנוכחית', 'old'),
          passwordField('סיסמה חדשה (לפחות 10 תווים)', 'password', true),
        ], async (data) => {
          await api('password', 'POST', { oldKey: await stretch(username, data.old), key: await stretch(username, data.password) });
          dialog.querySelector('details').open = false;
          dialog.querySelectorAll('[type=password]').forEach((input) => { input.value = ''; });
          notice('הסיסמה הוחלפה. במכשירים אחרים שלך צריך להיכנס שוב');
        })),
      el('div', { className: 'actions' },
        plain('ניתוק המכשירים האחרים שלי', async () => { await api('logout-others', 'POST'); notice('המכשירים האחרים שלך נותקו'); }),
        plain('יציאה מהחשבון', async () => { await api('logout', 'POST'); dialog.close(); showLogin(); }))));
  document.body.append(dialog);
  dialog.showModal();
}

async function start() {
  try {
    state = await api(`state?month=${month}`);
    renderMonth();
  } catch (error) {
    if (error.status !== 401) return toast(error.message, { label: 'ניסיון נוסף', run: start }, true);
    try {
      if ((await api('status')).needsSetup) showSetup(); else showLogin();
    } catch (problem) {
      toast(problem.message, { label: 'ניסיון נוסף', run: start }, true);
    }
  }
  return undefined;
}
start();
