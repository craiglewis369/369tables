'use strict';

const {
  makePainter, cleanText, truncateVisible, padVisible, visibleWidth,
} = require('../ansi.cjs');

function composeScreenGrid(lines, cols, rows, ascii) {
  const { composeGrid } = require('../ansi.cjs');
  const grid = composeGrid(lines, cols, rows);

  return ascii ? grid.replace(/·/g, '|').replace(/—/g, '-').replace(/▸/g, '>') : grid;
}

function resolveRenderOpts(opts = {}) {
  const cols = Math.max(20, Math.floor(Number(opts.cols || opts.width) || 80));
  const rows = Math.max(10, Math.floor(Number(opts.rows || opts.height) || 24));
  const theme = opts.theme || 'Midnight';
  const ascii = Boolean(opts.ascii);
  const noColor = Boolean(opts.noColor);
  const p = opts.painter || makePainter({ theme, noColor, ascii, env: opts.env || process.env });
  return { cols, rows, ascii, theme: p.theme, noColor: p.noColor, p };
}

function leftRight(left, right, width) {
  const w = Math.max(1, Math.floor(Number(width) || 1));
  const l = String(left || '');
  const r = String(right || '');
  const lw = visibleWidth(l);
  const rw = visibleWidth(r);
  if (lw + rw + 1 <= w) {
    return l + ' '.repeat(w - lw - rw) + r;
  }
  const rFit = truncateVisible(r, Math.max(0, Math.min(rw, w - 1)));
  const rFitW = visibleWidth(rFit);
  const lFit = truncateVisible(l, Math.max(0, w - rFitW - 1));
  return padVisible(lFit, Math.max(0, w - rFitW)) + rFit;
}

function hr(width, ascii = false, p) {
  const ch = ascii ? '-' : '─';
  const line = ch.repeat(Math.max(0, Math.floor(width)));
  return p && !p.noColor ? p.border(line) : line;
}

function screenHeader(title, subtitle, opts, p) {
  const { cols, ascii } = opts;
  const left = (ascii ? '369 TABLES > ' : '369 TABLES ▸ ') + title;
  const right = `[${p.theme}]`;
  const lines = [
    leftRight(p.title(left), p.accent(right), cols),
  ];
  if (subtitle !== undefined && subtitle !== null) {
    lines.push(p.muted ? p.muted(cleanText(subtitle)) : cleanText(subtitle));
  }
  lines.push(hr(cols, ascii, p));
  return lines;
}

function keyHintsLine(pairs, width, p) {

  const sep = '  ';
  const parts = [];
  for (const [k, d] of pairs) {
    if (!k) continue;
    parts.push(d ? `[${k}] ${d}` : String(k));
  }
  const text = parts.join(sep);
  return truncateVisible(p && p.accent && !p.noColor ? text : text, width);
}

function renderInlineInput({ label = '', value = '', active = false, masked = false, width = 60, p, cursorChar = '_' }) {
  const raw = masked ? '*'.repeat(Math.min(120, Number(value) || 0)) : String(value || '');
  const shown = cleanText(raw);
  const cur = active ? cursorChar : '';
  const pre = label + (active ? '' : '');
  const body = shown + cur;
  const line = pre + body;
  if (active && p && !p.noColor) {
    return truncateVisible(label + p.sel(shown.slice(-Math.max(0, width - label.length - 1))) + (shown ? '' : cur), width);
  }
  return truncateVisible(pre + curIfEmpty(body, cur), width);
}

function curIfEmpty(body, cur) {
  return body.includes(cur) && cur ? body : body + cur;
}

module.exports = {
  resolveRenderOpts,
  leftRight,
  hr,
  screenHeader,
  keyHintsLine,
  renderInlineInput,
  composeScreenGrid,
};
