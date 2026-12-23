// Display preferences, kept on this device. Loaded before the stylesheet's
// first paint so the page never flashes in the wrong theme.
(() => {
  const KEY = 'limitme-prefs';
  const defaults = { theme: 'auto', accent: 'blue', size: 'normal', density: 'comfortable', order: 'added', method: 'debit', payer: 'me' };
  const dark = matchMedia('(prefers-color-scheme: dark)');
  let current = { ...defaults };
  const read = () => {
    try { current = { ...defaults, ...JSON.parse(localStorage.getItem(KEY)) }; } catch { /* keep what we have */ }
  };
  const apply = () => {
    const root = document.documentElement;
    root.dataset.theme = current.theme === 'auto' ? (dark.matches ? 'dark' : 'light') : current.theme;
    for (const key of ['accent', 'size', 'density']) root.dataset[key] = current[key];
    const color = getComputedStyle(root).getPropertyValue('--page').trim();
    if (color) document.querySelector('meta[name=theme-color]')?.setAttribute('content', color);
  };
  read();
  apply();
  dark.addEventListener('change', apply);
  addEventListener('load', apply);
  addEventListener('storage', (event) => { if (event.key === KEY) { read(); apply(); } });
  globalThis.prefs = {
    get: (key) => current[key],
    set(key, value) {
      current[key] = value;
      try { localStorage.setItem(KEY, JSON.stringify(current)); } catch { /* private mode: lasts until the page closes */ }
      apply();
    },
  };
})();
