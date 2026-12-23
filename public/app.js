import { parseAmount, formatAmount, difference, totals, toCsv, fundPlan, weekBudget } from './money.js';
import { readStatement } from './statement.js';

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
    if (view === 'year' || wanted !== month || seen !== edits || pending || failed) return;
    if (background && (isEditing() || document.querySelector('dialog[open]'))) return;
    if (background && JSON.stringify(fresh) === JSON.stringify(state)) return;
    state = fresh;
    render();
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

async function goTo(next, to = 'month') {
  view = to;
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
      tab('bills', 'חיובים', () => goTo(month, 'bills')),
      tab('funds', 'קופות', () => goTo(month, 'funds')),
      tab('cards', 'כרטיסים', () => goTo(month, 'cards')),
      tab('year', 'שנה', () => loadYear(month.slice(0, 4)))),
    el('button', { type: 'button', className: 'account', onclick: showSettings }, `הגדרות · ${name}`),
    nav,
    el('button', { type: 'button', className: 'primary ask', onclick: showChat }, 'שאלו את העוזר'));
}

const stepper = (label, previous, next, extra) => el('nav', { className: 'months', 'aria-label': 'מעבר בין תקופות' },
  el('button', { type: 'button', ariaLabel: 'הקודם', onclick: previous }, '→'),
  el('strong', { ariaLive: 'polite' }, label),
  el('button', { type: 'button', ariaLabel: 'הבא', onclick: next }, '←'),
  extra);

function monthBar() {
  const me = state.users.find((u) => u.id === state.me);
  return topBar(me.name, stepper(monthName(month), () => goTo(shiftMonth(month, -1), view), () => goTo(shiftMonth(month, 1), view),
    month === thisMonth() ? null
      : el('button', { type: 'button', className: 'today', onclick: () => goTo(thisMonth(), view) }, 'לחודש הנוכחי')));
}

function render() {
  if (view === 'bills') renderBills(); else if (view === 'funds') renderFunds(); else if (view === 'cards') renderCards(); else renderMonth();
}

function renderMonth() {
  const empty = !state.entries.length;
  document.title = `הוצאות הבית · ${monthName(month)}`;
  app.className = 'month';
  app.replaceChildren(
    monthBar(),
    el('section', { id: 'summary', 'aria-label': 'סיכום החודש' }),
    ...(empty && state.previous ? [copyOffer()] : []),
    el('div', { className: 'tools' },
      ...(empty ? [] : [filterBar()]),
      el('button', { type: 'button', className: 'plain', onclick: showImport }, 'טעינת פירוט אשראי')),
    ...Object.keys(SECTIONS).map(renderSection),
    el('p', { className: 'tip' }, 'אפשר לכתוב תרגיל בתא סכום, למשל 350+120. הסימן ✓ ממלא בפועל את הסכום שתוכנן, והסימן ↪ מעביר את מה שנשאר בשורה לחודש הבא.'),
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

// ---------- charges by day ----------

function renderBills() {
  document.title = `לוח חיובים · ${monthName(month)}`;
  app.className = 'month';
  const bills = state.entries.filter((e) => e.kind === 'fixed').sort((a, b) => (a.day ?? 99) - (b.day ?? 99));
  const lastDay = new Date(Number(month.slice(0, 4)), Number(month.slice(5)), 0).getDate();
  const today = month === thisMonth() ? new Date().getDate() : month < thisMonth() ? 99 : 0;
  // A charge set for the 31st lands on the last day of a shorter month.
  const dayOf = (e) => Math.min(e.day, lastDay);
  const cost = (e) => e.actual ?? e.planned ?? 0;
  const ahead = bills.filter((e) => e.day && dayOf(e) >= today && e.actual === null).reduce((n, e) => n + cost(e), 0);

  const status = (e) => {
    if (e.actual !== null) return 'שולם';
    if (!e.day) return 'חסר יום';
    if (today === 0) return '';
    const days = dayOf(e) - today;
    if (days < 0) return 'עבר, ועוד לא סומן';
    return days === 0 ? 'היום' : days === 1 ? 'מחר' : `בעוד ${days} ימים`;
  };
  const row = (e) => {
    const day = el('input', {
      type: 'text', inputMode: 'numeric', className: 'day', value: e.day ?? '', placeholder: 'יום', maxLength: 2,
      ariaLabel: `יום החיוב בחודש, ${e.name || 'ללא שם'}`, autocomplete: 'off',
      onchange: async () => {
        const value = day.value.trim() === '' ? null : Number(day.value);
        const valid = value === null || (Number.isInteger(value) && value >= 1 && value <= 31);
        day.setAttribute('aria-invalid', String(!valid));
        if (!valid) { toast('יום בחודש הוא מספר בין 1 ל־31'); return; }
        e.day = value;
        await save(() => api(`entries/${e.id}`, 'PATCH', { day: value }));
        if (view === 'bills' && !isEditing()) renderBills();
      },
    });
    return el('li', { className: e.actual !== null ? 'paid' : '' }, day,
      el('span', { className: 'bill-name' }, e.name || 'ללא שם', el('small', {}, methodName(e))),
      el('span', { className: 'bill-status' }, status(e)),
      el('strong', {}, shekels(cost(e))));
  };

  app.replaceChildren(
    monthBar(),
    el('section', { className: 'year-total' },
      el('h2', {}, bills.length ? `עוד צפויים לרדת ${shekels(ahead)}` : 'אין הוצאות קבועות בחודש הזה'),
      el('p', {}, bills.length ? 'כתבו ליד כל הוצאה את היום בחודש שבו היא יורדת. היום נשמר גם כשמעתיקים לחודש הבא.'
        : 'הוסיפו הוצאות קבועות במסך החודש, והן יופיעו כאן לפי יום החיוב.')),
    ...(bills.length ? [el('ul', { className: 'bills' }, ...bills.map(row))] : []),
    el('section', { className: 'panel' }, el('h2', {}, 'מנויים אפשריים'),
      ...(state.repeating.length ? [
        el('p', {}, 'בתי העסק האלה חייבו את הכרטיס באותו סכום בשני חודשים רצופים. שווה לבדוק אם אתם עדיין משתמשים בהם.'),
        el('ul', { className: 'plain-list' }, ...state.repeating.map((r) => el('li', {}, el('span', {}, r.merchant), el('strong', {}, shekels(r.amount))))),
      ] : [el('p', {}, 'אחרי שתטענו פירוט אשראי של שני חודשים רצופים, יופיעו כאן חיובים שחוזרים באותו סכום.')])),
  );
}

// ---------- funds ----------

const FUND_KINDS = { annual: 'הוצאה שנתית', saving: 'יעד חיסכון', emergency: 'קרן חירום' };

function openDialog(title, ...content) {
  const dialog = el('dialog', { onclose: () => dialog.remove() }, el('h2', {}, title), ...content,
    el('button', { type: 'button', className: 'link', onclick: () => dialog.close() }, 'ביטול'));
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

const amountOf = (value) => {
  const amount = parseAmount(value);
  if (amount === undefined) throw new Error('הסכום לא ברור. כתבו מספר, למשל 1500');
  return amount || null;
};

function editFund(fund) {
  const kind = el('select', { name: 'kind' }, ...Object.entries(FUND_KINDS).map(([value, label]) => el('option', { value, selected: value === fund?.kind }, label)));
  const sums = totals(state.entries);
  const threeMonths = (sums.fixed.expected + sums.variable.expected) * 3;
  const dialog = openDialog(fund ? 'עריכת קופה' : 'קופה חדשה',
    form('שמירה', [
      el('label', {}, el('span', {}, 'סוג'), kind),
      field('שם', { name: 'name', value: fund?.name ?? '', maxLength: 60, placeholder: 'ביטוח רכב, חגים, קייטנה…', autocomplete: 'off' }),
      field('סכום היעד', { name: 'target', value: formatAmount(fund?.target), inputMode: 'decimal', dir: 'ltr', autocomplete: 'off' }),
      threeMonths ? el('p', { className: 'tip' }, `לקרן חירום מקובל לשמור כשלושה חודשי הוצאות. לפי החודש הזה: ${shekels(threeMonths)}.`) : null,
      field('עד איזה חודש (חובה בהוצאה שנתית)', { name: 'due', type: 'month', value: fund?.due ?? '', required: false, placeholder: '2027-08', dir: 'ltr' }),
      field('הפרשה חודשית (ריק = חישוב לפי חודש היעד)', { name: 'monthly', value: formatAmount(fund?.monthly), required: false, inputMode: 'decimal', dir: 'ltr', autocomplete: 'off' }),
    ], async (data) => {
      await api(fund ? `funds/${fund.id}` : 'funds', 'POST', {
        kind: data.kind, name: data.name, target: amountOf(data.target), monthly: amountOf(data.monthly), due: data.due.trim() || null,
      });
      dialog.close();
      await load();
    }),
    fund ? el('button', {
      type: 'button', className: 'link bad',
      onclick: async () => {
        const back = fund.saved > 0 ? ` ${formatAmount(fund.saved)} ₪ יחזרו למאזן של ${monthName(month)}.` : '';
        if (!confirm(`לסגור את הקופה "${fund.name}"?${back}`)) return;
        dialog.close();
        await fundAction(fund, 'close');
      },
    }, 'סגירת הקופה') : null);
}

async function fundAction(fund, action, extra) {
  try {
    await api(`funds/${fund.id}/${action}`, 'POST', { month: state.month, ...extra });
  } catch (error) {
    if (error.status === 401) { showLogin(); return; }
    toast(error.message);
  }
  await load();
}

function moveMoney(fund, sign, suggested) {
  const dialog = openDialog(`${sign > 0 ? 'הפקדה אל' : 'משיכה מתוך'} ${fund.name}`,
    el('p', { className: 'tip' }, `נרשם ב${monthName(state.month)}.`),
    form(sign > 0 ? 'הפקדה' : 'משיכה', [field('סכום', { name: 'amount', value: formatAmount(suggested || null), inputMode: 'decimal', dir: 'ltr', autocomplete: 'off' })],
      async (data) => {
        const amount = amountOf(data.amount);
        if (!amount) throw new Error('חסר סכום');
        await api(`funds/${fund.id}/move`, 'POST', { month: state.month, amount: sign * amount });
        dialog.close();
        await load();
      }));
}

function renderFunds() {
  document.title = `קופות · ${monthName(month)}`;
  app.className = 'month';
  const funds = state.funds.filter((f) => !f.closed);
  const left = (f) => Math.max(0, fundPlan(f, state.month, thisMonth()) - f.deposited);
  const saved = funds.reduce((n, f) => n + f.saved, 0);
  const missing = funds.reduce((n, f) => n + left(f), 0);

  const card = (f) => {
    const share = Math.min(100, Math.floor((f.saved / f.target) * 100));
    const meter = el('div', { className: 'meter' }, el('i', {}));
    meter.firstChild.style.width = `${share}%`;
    const next = left(f);
    return el('section', { className: 'fund good' },
      el('div', { className: 'fund-head' }, el('h2', {}, f.name),
        el('button', { type: 'button', className: 'link', ariaLabel: `עריכת ${f.name}`, onclick: () => editFund(f) }, 'עריכה')),
      el('p', { className: 'tip' }, `${FUND_KINDS[f.kind]}${f.due ? `, עד ${monthName(f.due)}` : ''}`),
      meter,
      el('p', {}, el('strong', {}, shekels(f.saved)), ` מתוך ${shekels(f.target)} (${share}%)`),
      el('p', {}, f.saved >= f.target ? '✓ היעד הושג'
        : next ? `להפריש ב${monthName(state.month)}: ${shekels(next)}`
          : f.deposited ? '✓ ההפרשה לחודש הזה בוצעה' : 'לא נקבעה הפרשה לחודש הזה'),
      el('div', { className: 'actions' },
        el('button', { type: 'button', className: 'plain', onclick: () => moveMoney(f, 1, next) }, 'הפקדה'),
        f.saved > 0 ? el('button', { type: 'button', className: 'plain', onclick: () => moveMoney(f, -1) }, 'משיכה') : null,
        f.kind === 'annual' ? el('button', {
          type: 'button', className: 'plain',
          onclick: () => {
            if (confirm(`לסמן ש"${f.name}" שולם? הכסף ייצא מהקופה, והיעד יעבור לשנה הבאה. את ההוצאה עצמה רושמים בטבלת החודש.`)) fundAction(f, 'paid');
          },
        }, 'שילמנו') : null));
  };

  app.replaceChildren(
    monthBar(),
    el('section', { className: 'year-total' },
      el('h2', {}, funds.length ? `בקופות יש ${shekels(saved)}` : 'עוד אין קופות'),
      el('p', {}, funds.length
        ? (missing ? `נשאר להפריש החודש ${shekels(missing)}.` : 'אין עוד הפרשות מתוכננות לחודש הזה.')
        : 'מפרישים קצת בכל חודש לביטוח, לחגים או לקייטנה, כדי שלא יפילו חודש אחד.')),
    ...(funds.length ? [el('div', { className: 'funds' }, ...funds.map(card))] : []),
    el('button', { type: 'button', className: 'primary new-fund', onclick: () => editFund(null) }, 'קופה חדשה'),
    el('p', { className: 'tip' }, 'הקופות הן רישום בלבד, והכסף נשאר בחשבון שלכם. הפקדה יורדת מהמאזן של החודש, ומשיכה חוזרת אליו.'),
  );
}

// ---------- cards ----------

const ISSUERS = { isracard: 'ישראכרט', cal: 'כאל', max: 'מקס', amex: 'אמריקן אקספרס', other: 'אחר' };

function editCard(card) {
  const pick = (name, options, current) => el('select', { name },
    ...options.map(([value, label]) => el('option', { value, selected: String(value) === String(current ?? '') }, label)));
  const closed = el('input', { type: 'checkbox', checked: Boolean(card?.closed) });
  const dialog = openDialog(card ? 'עריכת כרטיס' : 'כרטיס חדש',
    form('שמירה', [
      field('שם', { name: 'name', value: card?.name ?? '', maxLength: 60, placeholder: 'ויזה של הבית', autocomplete: 'off' }),
      el('label', {}, el('span', {}, 'חברת אשראי'), pick('issuer', Object.entries(ISSUERS), card?.issuer)),
      field('4 ספרות אחרונות', { name: 'last4', value: card?.last4 ?? '', required: false, inputMode: 'numeric', maxLength: 4, pattern: '[0-9]{4}', title: '4 ספרות', dir: 'ltr', autocomplete: 'off' }),
      el('label', {}, el('span', {}, 'של מי'), pick('owner', [...state.users.map((u) => [u.id, u.name]), ['', 'משותף']], card?.owner_id)),
      field('יום החיוב בחודש', { name: 'day', value: card?.day ?? '', required: false, inputMode: 'numeric', maxLength: 2, dir: 'ltr', autocomplete: 'off' }),
      card ? el('label', { className: 'check' }, closed, el('span', {}, 'הכרטיס בוטל')) : null,
    ].filter(Boolean), async (data) => {
      await api(card ? `cards/${card.id}` : 'cards', 'POST', {
        name: data.name, issuer: data.issuer, last4: data.last4.trim() || null,
        owner_id: data.owner ? Number(data.owner) : null, day: data.day.trim() ? Number(data.day) : null, closed: closed.checked,
      });
      dialog.close();
      await load();
    }),
    el('p', { className: 'tip' }, 'נשמרות רק 4 הספרות האחרונות. אל תכתבו כאן מספר כרטיס מלא.'));
}

function renderCards() {
  document.title = `כרטיסים · ${monthName(month)}`;
  app.className = 'month';
  const open = state.cards.filter((c) => !c.closed);
  const closed = state.cards.filter((c) => c.closed);
  const totalOf = (id, m) => state.statements.find((s) => s.card_id === id && s.month === m)?.total;
  const missing = open.filter((c) => totalOf(c.id, month) === undefined);
  const loaded = state.statements.filter((s) => s.month === month).reduce((n, s) => n + s.total, 0);
  const rows = state.entries.filter((e) => e.kind !== 'income' && e.method === 'card');
  const line = (name, note, amount) => el('li', {}, el('span', {}, name, note ? el('small', {}, note) : null), el('strong', {}, shekels(amount)));
  const cost = (e) => e.actual ?? e.planned ?? 0;

  const chargeList = (charges) => {
    const items = charges.map((c) => line(c.merchant, c.target ? `בשורה: ${c.target}` : 'לא שויך לשורה', c.amount));
    return [
      el('ul', { className: 'plain-list' }, ...items.slice(0, 6)),
      items.length > 6 ? el('details', {}, el('summary', {}, `עוד ${items.length - 6} בתי עסק`), el('ul', { className: 'plain-list' }, ...items.slice(6))) : null];
  };

  const panel = (card) => {
    const charges = state.charges.filter((c) => c.card_id === card.id);
    const from = charges[0]?.month;
    const seen = new Set(charges.map((c) => c.target));
    // Only a statement of this very month can show that a row was not charged.
    const absent = rows.filter((e) => e.card_id === card.id && !(from === month && seen.has(e.name)));
    const months = Array.from({ length: 6 }, (_, i) => shiftMonth(month, i - 5));
    const details = [ISSUERS[card.issuer], card.last4 && `מסתיים ב־${card.last4}`,
      state.users.find((u) => u.id === card.owner_id)?.name ?? 'משותף', card.day && `יורד ב־${card.day} בחודש`].filter(Boolean);
    return el('section', { className: 'panel' },
      el('div', { className: 'fund-head' }, el('h2', {}, card.name),
        el('button', { type: 'button', className: 'link', ariaLabel: `עריכת ${card.name}`, onclick: () => editCard(card) }, 'עריכה')),
      el('p', { className: 'tip' }, details.join(', ')),
      el('ul', { className: 'statements', 'aria-label': 'פירוטים שנטענו' }, ...months.map((m) => {
        const has = totalOf(card.id, m) !== undefined;
        return el('li', { className: has ? 'has' : '' },
          el('button', { type: 'button', ariaLabel: `${monthName(m)}: ${has ? 'נטען' : 'חסר'}`, onclick: () => goTo(m, 'cards') },
            new Date(`${m}-15T12:00:00`).toLocaleDateString('he-IL', { month: 'short' }), el('small', {}, has ? '✓ יש' : 'חסר')));
      })),
      ...(charges.length ? [
        el('h3', {}, from === month ? `חויב החודש: ${shekels(totalOf(card.id, month))}` : `לפי הפירוט של ${monthName(from)}`),
        ...chargeList(charges).filter(Boolean),
      ] : [el('p', {}, 'עוד לא נטען פירוט לכרטיס הזה.')]),
      ...(absent.length ? [
        el('h3', {}, from === month ? 'רשום בטבלה, ולא נמצא בפירוט' : 'רשום בטבלה על הכרטיס הזה'),
        el('ul', { className: 'plain-list' }, ...absent.map((e) => line(e.name || 'ללא שם', '', cost(e)))),
      ] : []));
  };

  // Rows a statement already placed on a card need no choice.
  const placed = new Set(state.charges.filter((c) => c.card_id && c.month === month).map((c) => c.target));
  const loose = rows.filter((e) => !e.card_id && !placed.has(e.name));
  const unknown = state.charges.filter((c) => c.card_id === 0);
  const byMerchant = new Map();
  for (const c of state.charges) {
    const card = open.find((o) => o.id === c.card_id);
    if (card) byMerchant.set(c.merchant, [...(byMerchant.get(c.merchant) ?? []), card.name]);
  }
  const doubled = [...byMerchant].filter(([, names]) => names.length > 1);

  app.replaceChildren(
    monthBar(),
    el('section', { className: 'year-total' },
      el('h2', {}, !open.length ? 'עוד אין כרטיסים' : loaded ? `בכרטיסים חויבו ${shekels(loaded)}` : 'עוד לא נטענו פירוטים לחודש הזה'),
      el('p', {}, !open.length ? 'הוסיפו כרטיס, או טענו פירוט והכרטיס יזוהה ממנו כשאפשר.'
        : missing.length ? `חסר פירוט של: ${missing.map((c) => c.name).join(', ')}.` : 'יש פירוט לכל הכרטיסים בחודש הזה.')),
    el('div', { className: 'actions start' },
      el('button', { type: 'button', className: 'primary', onclick: showImport }, 'טעינת פירוט אשראי'),
      el('button', { type: 'button', className: 'plain', onclick: () => editCard(null) }, 'כרטיס חדש')),
    ...(open.length ? [el('div', { className: 'funds' }, ...open.map(panel))] : []),
    ...(open.length && loose.length ? [el('section', { className: 'panel' }, el('h2', {}, 'שורות אשראי בלי כרטיס'),
      el('p', {}, 'בחרו על איזה כרטיס כל אחת יורדת.'),
      el('ul', { className: 'plain-list match' }, ...loose.map((e) => el('li', {}, el('span', {}, e.name || 'ללא שם'), el('strong', {}, shekels(cost(e))),
        methodSelect(e, `כרטיס עבור ${e.name || 'שורה ללא שם'}`, async (fields) => {
          Object.assign(e, fields);
          await save(() => api(`entries/${e.id}`, 'PATCH', fields));
          if (view === 'cards') renderCards();
        })))))] : []),
    ...(doubled.length ? [el('section', { className: 'panel' }, el('h2', {}, 'מחויב ביותר מכרטיס אחד'),
      el('ul', { className: 'plain-list' }, ...doubled.map(([merchant, names]) => el('li', {}, el('span', {}, merchant), el('span', {}, names.join(', '))))))] : []),
    ...(unknown.length ? [el('section', { className: 'panel' }, el('h2', {}, 'פירוט שנטען בלי כרטיס'),
      el('p', { className: 'tip' }, monthName(unknown[0].month)), ...chargeList(unknown).filter(Boolean))] : []),
    ...(closed.length ? [el('section', { className: 'panel' }, el('h2', {}, 'כרטיסים שבוטלו'),
      el('ul', { className: 'plain-list' }, ...closed.map((c) => el('li', {}, el('span', {}, cardName(c), el('small', {}, ISSUERS[c.issuer])),
        el('button', { type: 'button', className: 'link', ariaLabel: `עריכת ${c.name}`, onclick: () => editCard(c) }, 'עריכה')))))] : []),
  );
}

// ---------- the assistant ----------

// Which company answers, and what happens there to what is sent.
const PROVIDERS = {
  cloudflare: { name: 'Cloudflare, חינם', privacy: 'המידע נשלח למודל שרץ ב־Cloudflare, שבה גם שמורה האפליקציה. לפי Cloudflare הוא לא נשמר ולא משמש לאימון.' },
  gemini: { name: 'Gemini, חינם', privacy: 'המידע נשלח ל־Google. במפתח חינמי Google יכולה להשתמש בו לשיפור המוצרים שלה.' },
  claude: { name: 'Claude, בתשלום', privacy: 'המידע נשלח ל־Anthropic ונשמר שם עד 30 יום. כל שאלה עולה כסף.' },
};

// Lives only in this page: leaving the app or refreshing starts a new chat.
let talk = [];
let talkBusy = false; // outlives the window, which can be closed and reopened while waiting
let drawTalk = () => {};

const EXAMPLES = ['כמה עוד נשאר לנו להוציא החודש?', 'על מה הוצאנו יותר מהמתוכנן?', 'איפה אפשר לחסוך?'];

function showChat() {
  const log = el('div', { className: 'chat-log', role: 'log', 'aria-label': 'השיחה' });
  const error = el('p', { className: 'error', role: 'alert' });
  const input = el('textarea', {
    rows: 2, maxLength: 4000, ariaLabel: 'הודעה לעוזר', placeholder: 'שאלה או בקשה, למשל: תוסיף דלק 300 ₪',
    onkeydown: (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); send(input.value); }
    },
  });
  const button = el('button', { className: 'primary' }, 'שליחה');
  const box = el('form', { className: 'chat-form', onsubmit: (event) => { event.preventDefault(); send(input.value); } }, input, button);
  const conversation = talk; // a chat cleared while waiting must not get the old answer
  let provider;
  const draw = () => {
    button.disabled = talkBusy;
    log.replaceChildren(
      ...(talk.length ? [] : [
        el('p', {}, 'אפשר לשאול על התקציב, או לבקש להוסיף ולשנות. שום שינוי לא מתבצע בלי אישור שלך.'),
        ...EXAMPLES.map((text) => el('button', { type: 'button', className: 'plain', onclick: () => send(text) }, text)),
        el('p', { className: 'tip' }, `כדי לענות נשלחים נתוני התקציב הדרושים והשמות הפרטיים שלכם, אף פעם לא סיסמאות. ${PROVIDERS[provider]?.privacy ?? ''} אפשר להחליף ספק בהגדרות.`)]),
      ...talk.flatMap((m) => [
        el('p', { className: `bubble ${m.role}`, dir: 'auto' }, m.text),
        ...(m.by ? [el('small', { className: 'by' }, `ענה: ${m.by}`)] : []),
        ...(m.proposals?.length ? [proposalCard(m, draw)] : [])]),
      ...(talkBusy ? [el('p', { className: 'tip', role: 'status' }, 'העוזר בודק. זה יכול לקחת עד דקה…')] : []));
    log.scrollTop = log.scrollHeight;
  };

  async function send(text) {
    if (talkBusy || !text.trim()) return;
    talkBusy = true;
    error.textContent = '';
    const message = { role: 'user', text: text.trim(), note: proposalNote() };
    talk.push(message);
    input.value = '';
    draw();
    try {
      let recent = talk.slice(-20);
      recent = recent.slice(recent.findIndex((m) => m.role === 'user'));
      const answer = await api('chat', 'POST', { month, messages: recent.map((m) => ({ role: m.role, text: (m.note ?? '') + m.text })) });
      conversation.push({ role: 'assistant', text: answer.text, by: answer.by, proposals: answer.proposals.map((p) => ({ ...p, status: 'waiting' })) });
    } catch (problem) {
      if (problem.status === 401) { showLogin('פג תוקף ההתחברות. היכנסו שוב'); return; }
      conversation.splice(conversation.indexOf(message), 1);
      input.value ||= message.text;
      error.textContent = problem.message;
    } finally {
      talkBusy = false;
      drawTalk();
    }
  }

  const dialog = el('dialog', { className: 'chat', ariaLabel: 'שיחה עם העוזר', onclose: () => dialog.remove() },
    el('div', { className: 'fund-head' }, el('h2', {}, 'שיחה עם העוזר'),
      el('button', { type: 'button', className: 'link', onclick: () => dialog.close() }, 'סגירה')),
    log, error, box);
  document.body.append(dialog);
  dialog.showModal();
  drawTalk = draw;
  draw();
  input.focus();
  api('assistant').then((data) => { provider = data.provider; if (!talk.length) draw(); }, () => {});
}

// Tells the assistant, on the next message, what became of its last proposals.
function proposalNote() {
  const last = talk.at(-1)?.proposals ?? [];
  const words = { waiting: 'not approved yet', done: 'approved and done', declined: 'declined', failed: 'failed' };
  return last.length ? `<app_note>${last.map((p) => `${p.label}: ${words[p.status]}`).join('\n')}</app_note>\n` : '';
}

function proposalCard(message, draw) {
  const { proposals } = message;
  const words = { done: '✓ בוצע', declined: 'לא בוצע', failed: 'נכשל' };
  const waiting = proposals.filter((p) => p.status === 'waiting');
  const approve = el('button', {
    type: 'button', className: waiting.some((p) => p.danger) ? 'primary danger' : 'primary',
    onclick: async () => {
      if (message.running) return;
      message.running = true;
      approve.disabled = decline.disabled = true;
      edits++;
      for (const p of waiting) {
        try {
          await api(p.path, p.method, p.body);
          p.status = 'done';
        } catch (problem) {
          p.status = 'failed';
          p.problem = problem.message;
        }
      }
      message.running = false;
      draw();
      if (view === 'year') await loadYear(year?.year); else await load();
    },
  }, waiting.length > 1 ? `אישור ${waiting.length} השינויים` : 'אישור');
  const decline = el('button', {
    type: 'button', className: 'plain',
    onclick: () => { for (const p of waiting) p.status = 'declined'; draw(); },
  }, 'לא לבצע');
  if (message.running) approve.disabled = decline.disabled = true;
  return el('div', { className: 'proposal' },
    el('ul', { className: 'plain-list' }, ...proposals.map((p) => el('li', {}, el('span', { className: p.danger ? 'bad' : '' }, p.label),
      words[p.status] ? el('small', { className: p.status === 'done' ? 'good' : p.status === 'failed' ? 'bad' : '' }, p.problem ? `נכשל: ${p.problem}` : words[p.status]) : null))),
    waiting.length ? el('div', { className: 'actions start' }, approve, decline) : null);
}

// ---------- card statement ----------

const MISC = 'אשראי – שונות';

function showImport() {
  const at = state.month;
  const holder = el('div', {});
  const error = el('p', { className: 'error', role: 'alert' });
  const file = el('input', {
    type: 'file',
    // Android greys out files unless their MIME type is listed too.
    accept: ['.pdf', '.xlsx', '.xls', '.csv', 'application/pdf', 'application/vnd.ms-excel', 'text/csv', 'text/comma-separated-values',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'].join(','),
    onchange: async () => {
      error.textContent = '';
      holder.replaceChildren();
      if (!file.files[0]) return;
      holder.replaceChildren(el('p', { role: 'status' }, 'קורא את הקובץ…'));
      const askPassword = (wrong) => prompt(`${wrong ? 'הסיסמה שגויה. ' : ''}הקובץ מוגן בסיסמה, לרוב מספר תעודת הזהות. היא משמשת רק לפתיחה כאן ולא נשמרת.`);
      try {
        const [statement, { rules }] = await Promise.all([readStatement(file.files[0], askPassword), api('rules')]);
        holder.replaceChildren(matchForm(statement, new Map(rules.map((r) => [r.merchant, r.target])), at, () => dialog.close()));
      } catch (problem) {
        holder.replaceChildren();
        error.textContent = problem instanceof TypeError || problem instanceof RangeError ? 'לא הצלחתי לקרוא את הקובץ' : problem.message;
      }
    },
  });
  const dialog = openDialog('טעינת פירוט אשראי',
    el('p', {}, `הורידו מהאתר של מקס, כאל או ישראכרט את פירוט החיובים, כ־PDF או כקובץ אקסל, ובחרו אותו כאן. הסכומים ייכנסו לעמודה "בפועל" של ${monthName(at)}.`),
    el('p', { className: 'tip' }, 'הקובץ נקרא במכשיר שלכם ולא נשלח. נשמרים רק 4 הספרות האחרונות של הכרטיס, שמות בתי העסק והסכומים.'),
    el('label', {}, el('span', {}, 'קובץ הפירוט'), file), error, holder);
  dialog.classList.add('settings', 'import');
}

function matchForm({ groups, skipped, cards, issuer, total, count }, rules, at, close) {
  const rows = state.entries.filter((e) => e.kind !== 'income' && e.name);
  const lower = (value) => value.toLowerCase();
  const guess = ({ merchant, category }) => {
    const rule = rules.get(merchant);
    if (rule) return rows.find((e) => e.name === rule)?.id ?? (rule === MISC ? 'misc' : 'own');
    const match = rows.find((e) => e.name.length > 1 && lower(merchant).includes(lower(e.name)))
      ?? rows.find((e) => category && (lower(category).includes(lower(e.name)) || lower(e.name).includes(lower(category))));
    return match?.id ?? '';
  };
  const picks = groups.map((group) => {
    const chosen = String(guess(group));
    const option = (value, label) => el('option', { value, selected: String(value) === chosen }, label);
    const select = el('select', { ariaLabel: `לאיזו שורה שייך ${group.merchant}` },
      option('', 'לא לטעון'), ...rows.map((e) => option(e.id, e.name)),
      option('misc', `שורה: ${MISC}`), option('own', `שורה בשם ${rules.get(group.merchant) && chosen === 'own' ? rules.get(group.merchant) : group.merchant}`));
    return { group, select, ownName: chosen === 'own' ? rules.get(group.merchant) : group.merchant };
  });
  const replace = el('input', { type: 'checkbox' });
  // One choice per card found in the file; '' stands for "the file does not say".
  const cardPicks = new Map(cards.map((last4) => {
    const known = last4 && state.cards.find((c) => c.last4 === last4);
    const chosen = known ? String(known.id) : last4 ? 'new' : '';
    const option = (value, text) => el('option', { value, selected: value === chosen }, text);
    return [last4, el('select', { ariaLabel: last4 ? `הכרטיס שמסתיים ב־${last4}` : 'הכרטיס של הפירוט' },
      option('', 'בלי כרטיס'), ...state.cards.filter((c) => !c.closed || c === known).map((c) => option(String(c.id), cardName(c))),
      option('new', last4 ? `כרטיס חדש: ${ISSUERS[issuer]} ${last4}` : `כרטיס חדש: ${ISSUERS[issuer]}`))];
  }));
  const created = new Map(); // kept between retries, so no row is added twice

  return form('טעינה לטבלה', [
    el('p', { className: 'found' }, el('strong', {}, `${count === 1 ? 'נמצא חיוב אחד' : `נמצאו ${count} חיובים`} בסך ${shekels(total)}`),
      el('br'), 'ודאו שזה הסכום שמופיע בפירוט לפני שממשיכים.'),
    el('p', {}, `${groups.length} בתי עסק. בחרו לכל אחד לאיזו שורה הוא שייך, והבחירה תיזכר לפעם הבאה.${skipped ? ` ${skipped} חיובים שאינם בשקלים לא ייטענו.` : ''}`),
    ...[...cardPicks].map(([last4, select]) => el('label', {}, el('span', {}, last4 ? `הכרטיס שמסתיים ב־${last4}` : 'לא זוהה כרטיס בקובץ. של איזה כרטיס הפירוט?'), select)),
    el('ul', { className: 'plain-list match' }, ...picks.map(({ group, select }) => el('li', {},
      el('span', {}, group.merchant, el('small', {}, `${group.transactions.length === 1 ? 'חיוב אחד' : `${group.transactions.length} חיובים`}${cards.length > 1 && group.card ? `, כרטיס ${group.card}` : ''}`)),
      el('strong', {}, shekels(group.total)), select))),
    el('label', { className: 'check' }, replace, el('span', {}, 'להחליף את מה שכבר רשום בפועל בשורות האלה, במקום להוסיף לו')),
  ], async () => {
    const existing = new Map(rows.map((e) => [e.name, e.id]));
    const transactions = [];
    const merchants = [];
    if (!picks.some(({ select }) => select.value)) throw new Error('עוד לא נבחרה שורה לאף בית עסק');
    const cardIds = new Map();
    for (const [last4, select] of cardPicks) {
      if (select.value === 'new') {
        const { id } = await api('cards', 'POST', { name: `${ISSUERS[issuer]}${last4 ? ` ${last4}` : ''}`, issuer, last4: last4 || null });
        // A retry must reuse this card instead of adding another.
        select.append(el('option', { value: String(id), selected: true }, 'הכרטיס החדש'));
      }
      cardIds.set(last4, Number(select.value) || null);
    }
    for (const { group, select, ownName } of picks) {
      let target = '';
      if (select.value) {
        let entry = Number(select.value);
        target = rows.find((e) => e.id === entry)?.name;
        if (!target) {
          target = select.value === 'misc' ? MISC : ownName;
          entry = existing.get(target) ?? created.get(target);
          if (!entry) {
            entry = (await api('entries', 'POST', { month: at, kind: 'variable', name: target, method: 'card', card_id: cardIds.get(group.card), payer_id: defaultPayer() })).id;
            created.set(target, entry);
          }
        }
        transactions.push(...group.transactions.map((t) => ({ ...t, entry })));
      }
      merchants.push({ merchant: group.merchant, target, total: group.total, card: cardIds.get(group.card) ?? 0 });
    }
    const { added } = await api('import', 'POST', { month: at, transactions, merchants, replace: replace.checked });
    close();
    await load();
    const known = transactions.length - added;
    toast(`${added === 1 ? 'נטען חיוב אחד' : `נטענו ${added} חיובים`}${known ? `. ${known} כבר נטענו בעבר ולא נספרו שוב` : ''}`);
  });
}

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
      el('p', { className: 'tip' }, 'שורה שעוד לא מולאה בפועל נספרת לפי התכנון, כמו בסיכום החודשי. הפרשות לקופות לא נכללות.'),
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

const cardName = (card) => (card.last4 && !card.name.includes(card.last4) ? `${card.name} ${card.last4}` : card.name);
const methodName = (e) => {
  const card = e.method === 'card' && state.cards.find((c) => c.id === e.card_id);
  return card ? cardName(card) : METHODS[e.method];
};

// Each card is offered as its own payment method.
function methodSelect(entry, ariaLabel, update) {
  const current = entry.method === 'card' && entry.card_id ? `card:${entry.card_id}` : entry.method;
  const cards = state.cards.filter((c) => !c.closed || c.id === entry.card_id);
  const options = [
    ['debit', METHODS.debit], ['card', cards.length ? 'אשראי, בלי כרטיס' : METHODS.card],
    ...cards.map((c) => [`card:${c.id}`, cardName(c)]), ['cash', METHODS.cash]];
  const select = el('select', {
    ariaLabel,
    onchange: () => {
      const [method, id] = select.value.split(':');
      update({ method, card_id: id ? Number(id) : null });
    },
  }, ...options.map(([value, text]) => el('option', { value, selected: value === current }, text)));
  return select;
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
  const method = methodSelect(entry, label('אמצעי תשלום'), update);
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
  const rollover = el('button', {
    type: 'button', className: 'rollover', title: 'מה שנשאר עובר לחודש הבא',
    ariaLabel: label('מה שנשאר עובר לחודש הבא'), 'aria-pressed': String(Boolean(entry.rollover)),
    onclick: () => {
      update({ rollover: entry.rollover ? 0 : 1 });
      rollover.setAttribute('aria-pressed', String(Boolean(entry.rollover)));
      toast(entry.rollover ? 'מה שיישאר בשורה יעבור לחודש הבא' : 'מה שיישאר בשורה לא יעבור לחודש הבא');
    },
  }, '↪');
  const row = el('tr', {
    id: `row-${entry.id}`,
    onkeydown: (event) => {
      if (event.key === 'Enter' && event.target.matches('input')) event.target.blur();
    },
  },
  el('td', { className: 'name' }, name),
  entry.kind === 'income' ? null : el('td', { className: 'method' }, method),
  el('td', { className: 'payer' }, payer),
  el('td', { className: 'num planned', 'data-label': 'תכנון' }, amount('planned', 'תכנון'),
    entry.carried ? el('small', { className: 'carry' }, `${shekels(entry.carried, true)} מחודש קודם`) : null),
  el('td', { className: 'num actual', 'data-label': 'בפועל' }, actual,
    el('button', {
      type: 'button', className: 'done', title: 'בפועל כמו בתכנון', ariaLabel: label('בפועל כמו בתכנון'),
      onclick: () => { actual.value = formatAmount(entry.planned); actual.focus(); update({ actual: entry.planned }); actual.blur(); },
    }, '✓')),
  el('td', { className: 'num diff', 'data-label': 'הפרש' }),
  el('td', { className: 'del' },
    entry.kind === 'variable' ? rollover : null,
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
  const sums = totals(state.entries, state.funds, state.month, thisMonth());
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

  const week = state.month === thisMonth() && !blank ? weekBudget(sums, state.goal, new Date()) : null;

  document.getElementById('summary').replaceChildren(
    week ? el('div', { className: 'week' },
      el('p', {}, week.left > 0 ? 'נשאר להוציא עד שבת' : 'תקציב ההוצאות המשתנות נגמר'),
      el('strong', { className: week.left > 0 ? '' : 'bad' }, week.left > 0 ? shekels(week.amount) : shekels(week.left)),
      el('p', { className: 'tip' }, week.left > 0
        ? `${week.planned ? 'מתקציב ההוצאות המשתנות' : 'אחרי ההוצאות הקבועות והקופות'} נשארו ${shekels(week.left)}, ל${week.daysLeft === 1 ? 'יום האחרון בחודש' : `־${week.daysLeft} ימים`}.`
        : 'החודש כבר יצא יותר ממה שתוכנן, או בדיוק כמו שתוכנן.')) : '',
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
        sums.aside.planned || sums.aside.actual ? line('הפרשה לקופות', sums.aside.planned, sums.aside.actual) : '',
        sums.carried ? line('יתרה מחודש קודם', 0, sums.carried) : '',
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
  talk = [];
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
  const rows = entries.map((e) => [e.month, SECTIONS[e.kind].title, e.name, e.kind === 'income' ? '' : methodName(e), who(e.payer_id),
    money(e.planned), money(e.carried ?? 0), money(e.actual), money(difference(e))]);
  const csv = toCsv([['חודש', 'סוג', 'שם', 'אמצעי תשלום', 'מי', 'תכנון', 'יתרה מחודש קודם', 'בפועל', 'הפרש'], ...rows]);
  const link = el('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })), download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

// Shared by both people, unlike the display settings.
function assistantSettings(notice) {
  const box = el('div', {}, el('p', { className: 'tip' }, 'טוען…'));
  const draw = ({ provider, ready }) => box.replaceChildren(
    el('fieldset', { className: 'choices' }, el('legend', {}, 'מי עונה'), el('div', {},
      ...Object.entries(PROVIDERS).map(([id, { name }]) => el('label', {},
        el('input', {
          type: 'radio', name: 'assistant', value: id, checked: id === provider, disabled: !ready[id],
          onchange: async () => {
            try {
              draw(await api('assistant', 'POST', { provider: id }));
              notice('הספק של העוזר הוחלף');
            } catch (error) { draw({ provider, ready }); notice(error.message); }
          },
        }), el('span', {}, ready[id] ? name : `${name} (חסר מפתח)`))))),
    el('p', { className: 'tip' }, PROVIDERS[provider].privacy));
  api('assistant').then(draw, (error) => box.replaceChildren(el('p', { className: 'tip' }, error.message)));
  return el('section', {}, el('h3', {}, 'העוזר'), el('p', { className: 'tip' }, 'משותף לשניכם.'), box);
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
      choices('סדר השורות', 'order', { added: 'לפי ההוספה', name: 'לפי שם', amount: 'מהסכום הגבוה' }, () => { if (view !== 'year') load(); }),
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
    assistantSettings(notice),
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
    render();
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
