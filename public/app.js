import { parseAmount, formatAmount, difference, totals } from './money.js';

const app = document.getElementById('app');
const toastBox = document.getElementById('toast');
const METHODS = { debit: 'הוראת קבע', card: 'כרטיס אשראי', cash: 'מזומן' };
const SECTIONS = {
  income: { title: 'הכנסות', add: 'הוספת הכנסה', who: 'מי קיבל', hint: 'משכורת, קצבת ילדים…' },
  fixed: { title: 'הוצאות קבועות', add: 'הוספת הוצאה קבועה', who: 'מי שילם', hint: 'משכנתא, ארנונה, גן…' },
  variable: { title: 'הוצאות משתנות', add: 'הוספת הוצאה משתנה', who: 'מי שילם', hint: 'סופר, דלק, בילויים…' },
};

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
const shekels = (n, signed) => `\u2066${n < 0 ? '−' : signed && n > 0 ? '+' : ''}₪${formatAmount(Math.abs(n))}\u2069`;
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

const isEditing = () => app.contains(document.activeElement) && document.activeElement.matches('input, select');

async function load({ background = false } = {}) {
  const wanted = month;
  const seen = edits;
  try {
    const fresh = await api(`state?month=${wanted}`);
    if (wanted !== month || seen !== edits || pending || failed) return;
    if (background && (isEditing() || document.querySelector('dialog[open]'))) return;
    if (background && JSON.stringify(fresh) === JSON.stringify(state)) return;
    state = fresh;
    renderMonth();
  } catch (error) {
    if (error.status === 401) return showLogin();
    if (!background) toast(error.message, { label: 'ניסיון נוסף', run: () => load() }, true);
  }
}
const sync = () => { if (state && !document.hidden) load({ background: true }); };
setInterval(sync, 15000);
document.addEventListener('visibilitychange', sync);
window.addEventListener('beforeunload', (event) => { if (pending || failed) event.preventDefault(); });

async function goTo(next) {
  if (failed) return toast('יש שינויים שלא נשמרו', { label: 'ניסיון נוסף', run: retryAll }, true);
  month = next;
  edits++;
  await load();
}

// ---------- the month ----------

function renderMonth() {
  const me = state.users.find((u) => u.id === state.me);
  const empty = !state.entries.length;
  document.title = `הוצאות הבית · ${monthName(month)}`;
  app.className = 'month';
  app.replaceChildren(
    el('header', { className: 'top' },
      el('h1', {}, 'הוצאות הבית'),
      el('nav', { className: 'months', 'aria-label': 'בחירת חודש' },
        el('button', { type: 'button', ariaLabel: 'החודש הקודם', onclick: () => goTo(shiftMonth(month, -1)) }, '→'),
        el('strong', { ariaLive: 'polite' }, monthName(month)),
        el('button', { type: 'button', ariaLabel: 'החודש הבא', onclick: () => goTo(shiftMonth(month, 1)) }, '←'),
        month === thisMonth() ? null
          : el('button', { type: 'button', className: 'today', onclick: () => goTo(thisMonth()) }, 'לחודש הנוכחי')),
      el('button', { type: 'button', className: 'account', onclick: showAccount }, me.name)),
    el('section', { id: 'summary', 'aria-label': 'סיכום החודש' }),
    ...(empty && state.previous ? [copyOffer()] : []),
    ...Object.keys(SECTIONS).map(renderSection),
    el('p', { className: 'tip' }, 'אפשר לכתוב תרגיל בתא סכום, למשל 350+120, והתוצאה תחושב לבד.'),
  );
  refreshTotals();
}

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
  const body = el('tbody', {}, ...state.entries.filter((e) => e.kind === kind).map(renderRow));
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
  el('td', { className: 'num actual', 'data-label': 'בפועל' }, amount('actual', 'בפועל')),
  el('td', { className: 'num diff', 'data-label': 'הפרש' }),
  el('td', { className: 'del' },
    el('button', { type: 'button', ariaLabel: label('מחיקת השורה'), title: 'מחיקה', onclick: () => removeRow(entry, row) }, '×')));
  return row;
}

async function addRow(kind, body, button) {
  button.disabled = true;
  const at = state.month;
  const entry = await save(() => api('entries', 'POST', { month: at, kind, payer_id: state.me }));
  button.disabled = false;
  if (!entry || state.month !== at) return;
  state.entries.push(entry);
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
    if (cell) setDifference(cell, difference(entry));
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
      + (sums.open ? ` לפי הסכומים בפועל, ולפי התכנון ב־${sums.open === 1 ? 'שורה אחת שעוד לא מולאה' : `${sums.open} שורות שעוד לא מולאו`}.` : '');

  const line = (title, planned, actual, className = '') => el('tr', { className },
    el('th', { scope: 'row' }, title),
    el('td', { className: `num ${className ? tone(planned) : ''}` }, shekels(planned)),
    el('td', { className: `num ${className ? tone(actual) : ''}` }, shekels(actual)));
  const people = [...state.users, { id: null, name: 'משותף' }].filter((u) => u.id !== null || sums.paid.get(null));

  document.getElementById('summary').replaceChildren(
    el('div', { className: `verdict ${blank ? '' : expected < 0 ? 'bad' : 'good'}` },
      el('h2', {}, verdict),
      el('p', {}, detail),
      sums.paid.size ? el('dl', {}, ...people.map((u) => el('div', {},
        el('dt', {}, u.id === null ? 'שולם מהמשותף' : `שולם: ${u.name}`),
        el('dd', {}, shekels(sums.paid.get(u.id) ?? 0))))) : null),
    el('table', { className: 'balance' },
      el('thead', {}, el('tr', {}, el('td', {}), el('th', { scope: 'col', className: 'num' }, 'תכנון'), el('th', { scope: 'col', className: 'num' }, 'בפועל'))),
      el('tbody', {},
        line('הכנסות', sums.income.planned, sums.income.actual),
        line('הוצאות קבועות', sums.fixed.planned, sums.fixed.actual),
        line('הוצאות משתנות', sums.variable.planned, sums.variable.actual),
        line('מאזן', sums.balance.planned, sums.balance.actual, 'final'))));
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

function showAccount() {
  const dialog = el('dialog', { onclose: () => dialog.remove() },
    el('h2', {}, 'החשבון שלי'),
    form('החלפת סיסמה', [
      usernameField('שם משתמש', 'username'),
      passwordField('הסיסמה הנוכחית', 'old'),
      passwordField('סיסמה חדשה (לפחות 10 תווים)', 'password', true),
    ], async (data) => {
      await api('password', 'POST', { oldKey: await stretch(data.username, data.old), key: await stretch(data.username, data.password) });
      dialog.close();
      toast('הסיסמה הוחלפה');
    }),
    el('div', { className: 'actions' },
      el('button', {
        type: 'button', className: 'link',
        onclick: async () => {
          try { await api('logout', 'POST'); } catch (error) { if (error.status !== 401) return toast(error.message); }
          dialog.close();
          return showLogin();
        },
      }, 'יציאה מהחשבון'),
      el('button', { type: 'button', className: 'link', onclick: () => dialog.close() }, 'סגירה')));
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
