// Turns the text of a PDF statement into rows of cells, right to left.
// pdf.js (public/vendor/pdfjs) is loaded only when a PDF is chosen.

const HEBREW = /[\u05d0-\u05ea]/;
const NUMERIC = /^[\d.,/\-−+%:₪$€\s]+$/;

// Some files store Hebrew back to front. Final letters give it away: they
// belong at the end of a word, never at its start.
function isReversed(items) {
  const words = items.flatMap((item) => item.text.split(/[^\u05d0-\u05ea]+/)).filter((word) => word.length > 1);
  const starts = words.filter((word) => /^[ךםןףץ]/.test(word)).length;
  const ends = words.filter((word) => /[ךםןףץ]$/.test(word)).length;
  return starts > ends;
}
// Turns the whole string around, then puts numbers and Latin words back in order.
const unreverse = (text) => (HEBREW.test(text)
  ? [...text].reverse().join('').replace(/[A-Za-z0-9][A-Za-z0-9.,/:&'-]*[A-Za-z0-9]/g, (run) => [...run].reverse().join(''))
  : text);

function joinItems(items) {
  // Items run right to left; a run of numbers or Latin inside them does not.
  const ordered = [];
  let run = [];
  for (const item of items) {
    if (HEBREW.test(item.text)) { ordered.push(...run.reverse(), item); run = []; } else run.push(item);
  }
  ordered.push(...run.reverse());
  return ordered.reduce((text, item, i) => {
    const previous = ordered[i - 1];
    if (!previous) return item.text;
    const gap = Math.max(previous.x - (item.x + item.width), item.x - (previous.x + previous.width));
    return text + (gap > item.height * 0.15 ? ' ' : '') + item.text;
  }, '');
}

function toRows(items) {
  const lines = [];
  for (const item of [...items].sort((a, b) => b.y - a.y)) {
    const line = lines.at(-1);
    if (line && Math.abs(line.y - item.y) < Math.max(2, item.height * 0.45)) line.items.push(item);
    else lines.push({ y: item.y, items: [item] });
  }
  return lines.map(({ items: line }) => {
    line.sort((a, b) => b.x + b.width - (a.x + a.width));
    const cells = [];
    for (const item of line) {
      const cell = cells.at(-1);
      const last = cell?.items.at(-1);
      const gap = last ? last.x - (item.x + item.width) : Infinity;
      // Two numbers side by side are two columns even when they sit close.
      const limit = last && NUMERIC.test(last.text) && NUMERIC.test(item.text) ? 0.3 : 0.9;
      if (gap < item.height * limit) cell.items.push(item); else cells.push({ items: [item] });
    }
    return cells.map((cell) => {
      const left = Math.min(...cell.items.map((i) => i.x));
      const right = Math.max(...cell.items.map((i) => i.x + i.width));
      return { text: joinItems(cell.items).replace(/\s+/g, ' ').trim(), middle: (left + right) / 2 };
    });
  });
}

export async function readPdf(buffer, askPassword) {
  const pdfjs = await import('/vendor/pdfjs/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
  const task = pdfjs.getDocument({ data: new Uint8Array(buffer) });
  task.onPassword = (answer, reason) => {
    const password = askPassword(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD);
    answer(password || new Error('הקובץ מוגן בסיסמה, ובלעדיה אי אפשר לקרוא אותו'));
  };
  try {
    const pdf = await task.promise;
    const pages = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const { items } = await (await pdf.getPage(n)).getTextContent();
      pages.push(items.filter((item) => item.str?.trim()).map((item) => ({
        text: item.str.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ''),
        x: item.transform[4], y: item.transform[5], width: item.width, height: item.height || Math.abs(item.transform[3]) || 10,
      })));
    }
    const all = pages.flat();
    if (!all.length) throw new Error('ה־PDF הזה הוא תמונה סרוקה, ואין בו טקסט לקרוא. נסו להוריד מהאתר קובץ PDF או אקסל');
    if (isReversed(all)) for (const item of all) item.text = unreverse(item.text);
    return pages.flatMap(toRows);
  } finally {
    task.destroy();
  }
}
