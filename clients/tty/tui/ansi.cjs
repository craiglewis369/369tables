'use strict';

const THEME_NAMES = Object.freeze(['Midnight', 'Phosphor', 'Amber', 'Monochrome']);

const RESET = '\x1b[0m';

const PALETTES = Object.freeze({
  Midnight: {
    accent: '\x1b[96m',
    accent2: '\x1b[94m',
    title: '\x1b[1;97m',
    border: '\x1b[34m',
    good: '\x1b[92m',
    warn: '\x1b[93m',
    bad: '\x1b[91m',
    dim: '\x1b[2m',
    muted: '\x1b[90m',
    sel: '\x1b[7m',
    bold: '\x1b[1m',
  },
  Phosphor: {
    accent: '\x1b[92m',
    accent2: '\x1b[32m',
    title: '\x1b[1;92m',
    border: '\x1b[32m',
    good: '\x1b[92m',
    warn: '\x1b[93m',
    bad: '\x1b[91m',
    dim: '\x1b[2m',
    muted: '\x1b[2;32m',
    sel: '\x1b[30;42m',
    bold: '\x1b[1m',
  },
  Amber: {
    accent: '\x1b[93m',
    accent2: '\x1b[33m',
    title: '\x1b[1;93m',
    border: '\x1b[33m',
    good: '\x1b[92m',
    warn: '\x1b[93m',
    bad: '\x1b[91m',
    dim: '\x1b[2m',
    muted: '\x1b[33m',
    sel: '\x1b[30;43m',
    bold: '\x1b[1m',
  },
  Monochrome: {
    accent: '', accent2: '', title: '', border: '', good: '', warn: '',
    bad: '', dim: '', muted: '', sel: '', bold: '',
  },
});

function normalizeThemeName(name) {
  if (typeof name !== 'string') return 'Midnight';
  const low = name.trim().toLowerCase();
  const found = THEME_NAMES.find(t => t.toLowerCase() === low);
  return found || 'Midnight';
}

function nextTheme(current) {
  const idx = THEME_NAMES.indexOf(normalizeThemeName(current));
  return THEME_NAMES[(idx + 1) % THEME_NAMES.length];
}

function envHasNoColor(env = process.env) {
  return Boolean(env && env.NO_COLOR !== undefined && env.NO_COLOR !== null && String(env.NO_COLOR) !== '');
}

function makePainter({ theme = 'Midnight', noColor = false, ascii = false, env = process.env } = {}) {
  const themeName = normalizeThemeName(theme);
  const pal = PALETTES[themeName] || PALETTES.Midnight;
  const nc = Boolean(noColor) || envHasNoColor(env) || themeName === 'Monochrome';
  const wrap = code => {
    if (nc || !code) return s => String(s === undefined || s === null ? '' : s);
    return s => code + String(s === undefined || s === null ? '' : s) + RESET;
  };
  return {
    theme: themeName,
    noColor: nc,
    ascii: Boolean(ascii),
    raw: wrap(''),
    accent: wrap(pal.accent),
    accent2: wrap(pal.accent2),
    title: wrap(pal.title || pal.accent),
    border: wrap(pal.border),
    good: wrap(pal.good),
    warn: wrap(pal.warn),
    bad: wrap(pal.bad),
    dim: wrap(pal.dim),
    muted: wrap(pal.muted || pal.dim),
    sel: nc ? (s => String(s)) : wrap(pal.sel),
    bold: nc ? (s => String(s)) : wrap(pal.bold),
  };
}

const CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/y;

function stripAnsi(input) {
  let s = String(input === undefined || input === null ? '' : input);

  s = s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  let out = '';
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 0x1b) {
      CSI_RE.lastIndex = i;
      const m = CSI_RE.exec(s);
      if (m) { i += m[0].length - 1; continue; }
    }
    out += s[i];
  }
  return out;
}

function codePointWidth(cp) {
  if (cp === 0) return 0;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;

  if ((cp >= 0x0300 && cp <= 0x036f) || (cp >= 0x1ab0 && cp <= 0x1aff) ||
      (cp >= 0x1dc0 && cp <= 0x1dff) || (cp >= 0x20d0 && cp <= 0x20ff) ||
      (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xfe20 && cp <= 0xfe2f)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

function visibleWidth(input) {
  const s = String(input === undefined || input === null ? '' : input);
  let w = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch === 0x1b) {
      CSI_RE.lastIndex = i;
      const m = CSI_RE.exec(s);
      if (m) { i += m[0].length - 1; continue; }
      continue;
    }
    const cp = s.codePointAt(i);
    if (cp > 0xffff) i += 1;
    w += codePointWidth(cp);
  }
  return w;
}

function cleanText(input) {
  return String(input === undefined || input === null ? '' : input)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateVisible(input, maxWidth, ellipsis = '') {
  const max = Math.max(0, Math.floor(Number(maxWidth) || 0));
  const s = String(input === undefined || input === null ? '' : input);
  if (max === 0) return '';
  if (visibleWidth(s) <= max) return s;
  const ellW = visibleWidth(ellipsis);
  const budget = ellW < max ? max - ellW : max;
  const ell = ellW < max ? ellipsis : '';
  let out = '';
  let w = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch === 0x1b) {
      CSI_RE.lastIndex = i;
      const m = CSI_RE.exec(s);
      if (m) { out += m[0]; i += m[0].length - 1; continue; }
      continue;
    }
    const cp = s.codePointAt(i);
    const cw = codePointWidth(cp);
    const step = cp > 0xffff ? 2 : 1;
    if (w + cw > budget) break;
    out += s.slice(i, i + step);
    i += step - 1;
    w += cw;
  }

  return out + (out.includes('\x1b[') && !ell ? '\x1b[0m' : '') + ell;
}

function padVisible(input, width) {
  const w = Math.max(0, Math.floor(Number(width) || 0));
  const t = truncateVisible(input, w);
  const tw = visibleWidth(t);
  return t + ' '.repeat(Math.max(0, w - tw));
}

function wrapPlain(text, width, { ascii = false } = {}) {
  const w = Math.max(1, Math.floor(Number(width) || 1));
  const raw = String(text === undefined || text === null ? '' : text).replace(/\r\n?/g, '\n');
  const paras = raw.split('\n');
  const lines = [];
  for (const para of paras) {
    const clean = para.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ' ');
    const words = clean.split(/ +/).filter(Boolean);
    if (!words.length) { lines.push(''); continue; }
    let cur = '';
    for (let word of words) {

      while (visibleWidth(word) > w) {
        if (cur) { lines.push(cur); cur = ''; }
        lines.push(truncateVisible(word, w));
        word = sliceVisibleFrom(word, w);
      }
      if (!cur) cur = word;
      else if (visibleWidth(cur) + 1 + visibleWidth(word) <= w) cur += ' ' + word;
      else { lines.push(cur); cur = word; }
    }
    if (cur) lines.push(cur);
  }
  return lines.length ? lines : [''];
}

function sliceVisibleFrom(input, skipCols) {
  const s = String(input || '');
  let w = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 0x1b) {
      CSI_RE.lastIndex = i;
      const m = CSI_RE.exec(s);
      if (m) { i += m[0].length - 1; continue; }
      continue;
    }
    const cp = s.codePointAt(i);
    const cw = codePointWidth(cp);
    if (w >= skipCols) return s.slice(i);
    w += cw;
    if (w > skipCols) return s.slice(i + (cp > 0xffff ? 2 : 1));
    if (w === skipCols) {

      const next = i + (cp > 0xffff ? 2 : 1);
      return s.slice(next);
    }
  }
  return '';
}

function composeGrid(lines, cols = 80, rows = 24) {
  const c = Math.max(1, Math.floor(Number(cols) || 80));
  const r = Math.max(1, Math.floor(Number(rows) || 24));
  const arr = Array.isArray(lines) ? lines : [];
  const out = [];
  for (let i = 0; i < r; i++) {
    out.push(i < arr.length ? padVisible(arr[i], c) : ' '.repeat(c));
  }
  return out.join('\n');
}

function borderBox(innerLines, width, height, { title = '', ascii = false, p = makePainter({ noColor: true }), selRow = -1 } = {}) {
  const w = Math.max(2, Math.floor(Number(width) || 2));
  const h = Math.max(2, Math.floor(Number(height) || 2));
  const b = ch => p.border(ch);
  const tl = ascii ? '+' : '┌';
  const tr = ascii ? '+' : '┐';
  const bl = ascii ? '+' : '└';
  const br = ascii ? '+' : '┘';
  const hz = ascii ? '-' : '─';
  const vt = ascii ? '|' : '│';

  let topLeft = hz;
  if (title && w >= 6) {
    const t = ' ' + cleanText(title) + ' ';
    const maxT = w - 4;
    const tt = visibleWidth(t) > maxT ? truncateVisible(t, Math.max(1, maxT)) : t;
    topLeft = hz + tt;
  }
  const leftPlain = tl + topLeft;
  const fillCount = Math.max(0, w - visibleWidth(leftPlain) - 1);
  const top = b(leftPlain + hz.repeat(fillCount) + tr);

  const innerW = Math.max(0, w - 2);
  const body = [];
  const src = Array.isArray(innerLines) ? innerLines : [];
  for (let i = 0; i < h - 2; i++) {
    let cell = i < src.length ? src[i] : '';
    cell = padVisible(cell, innerW);
    if (i === selRow && !p.noColor) cell = p.sel(cell);
    body.push(b(vt) + cell + b(vt));
  }
  const bottom = b(bl + hz.repeat(w - 2) + br);
  return [top, ...body, bottom];
}

function renderColsGrid(lines, cols, rows) {
  return composeGrid(lines, cols, rows);
}

module.exports = {
  THEME_NAMES,
  PALETTES,
  normalizeThemeName,
  nextTheme,
  envHasNoColor,
  makePainter,
  stripAnsi,
  visibleWidth,
  cleanText,
  truncateVisible,
  padVisible,
  wrapPlain,
  composeGrid,
  borderBox,
  renderColsGrid,
};
