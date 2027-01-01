'use strict';

const {
  legalMoves,
  rankLabel,
  suitGlyph,
  scoreInfo,
  sameFromLocation,
  parseSolitaireMoveSpec,
  resolveMoveSpec,
} = require('../../solitaire-core.cjs');

const MAX_CHAT = 120;
const ZONES = ['stock', 'waste', 'foundation', 'tableau'];

function stripAnsi(s) { return String(s == null ? '' : s).replace(/\u001b\[[0-9;]*m/g, ''); }
function sanitize(s) {
  return stripAnsi(s == null ? '' : String(s)).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
}
function charLen(s) { return Array.from(String(s == null ? '' : s)).length; }

function fitLine(s, cols) {
  const w = Math.max(0, Math.floor(Number(cols) || 0));
  const clean = sanitize(s);
  const chars = Array.from(clean);
  if (chars.length >= w) return chars.slice(0, w).join('');
  return clean + ' '.repeat(w - chars.length);
}

function padVisible(s, w) {
  const target = Math.max(0, Math.floor(Number(w) || 0));
  const clean = sanitize(s);
  const len = charLen(clean);
  if (len >= target) return fitLine(clean, target);
  return clean + ' '.repeat(target - len);
}

function wrapText(text, width) {
  const t = sanitize(text).trim();
  const w = Math.max(1, Math.floor(width));
  if (!t) return [''];
  const out = [];
  let rest = t;
  while (charLen(rest) > w) {
    const chars = Array.from(rest).slice(0, w + 1).join('');
    let cut = chars.lastIndexOf(' ');
    if (cut < Math.floor(w / 2)) cut = w;
    out.push(Array.from(rest).slice(0, cut).join(''));
    rest = Array.from(rest).slice(cut).join('').replace(/^ /, '');
  }
  if (rest || !out.length) out.push(rest);
  return out;
}

function cardChip(card, ascii = false) {

  if (!card || card.up !== true) return '[###]';
  return '[' + rankLabel(card.r) + suitGlyph(card.s, ascii) + ']';
}

function normalizeZone(z) {
  if (z === 'fnd' || z === 'foundations') return 'foundation';
  if (z === 'tab' || z === 't') return 'tableau';
  if (z === 'w') return 'waste';
  if (z === 's') return 'stock';
  return ZONES.includes(z) ? z : 'tableau';
}

function normalizeSolitaireView(state = {}) {
  state = state || {};
  const game = (state.game && typeof state.game === 'object')
    ? state.game
    : (state.board && Array.isArray(state.board.tableau) ? state : null);
  const g = game || {};
  const board = g.board && typeof g.board === 'object' ? g.board : null;
  const tableau = board && Array.isArray(board.tableau)
    ? Array.from({ length: 7 }, (_, i) => (Array.isArray(board.tableau[i]) ? board.tableau[i] : []))
    : Array.from({ length: 7 }, () => []);
  const foundations = Array.isArray(g.foundations) ? g.foundations : [];
  const waste = board && Array.isArray(board.waste) ? board.waste : [];
  const draw = Number(g.draw || 1) || 1;
  const maxPasses = Number(g.maxPasses || (draw === 3 ? 3 : 1)) || 1;
  const seat = board && board.seat !== undefined ? board.seat : (g.seat !== undefined ? g.seat : null);
  const sc = board ? scoreInfo(g) : { paid: 0, foundationsCount: 0, value: Number(g.value || 1), score: -52 * Number(g.value || 1), pass: 1, stock: 0 };
  const capacity = Number(g.capacity || (g.opponent || (Array.isArray(g.players) && g.players.length === 2) ? 2 : foundations.length > 4 ? 2 : 1));
  return {
    game: g,
    board,
    tableau,
    foundations,
    waste,
    stock: board ? Number(board.stock || 0) : 0,
    pass: board ? Number(board.pass !== undefined ? board.pass : 1) : 1,
    maxPasses,
    revision: board ? Number(board.revision || 0) : 0,
    paid: board ? Number(board.paid || 0) : 0,
    done: board ? Boolean(board.done) : false,
    draw,
    seat,
    opponent: g.opponent && typeof g.opponent === 'object' ? g.opponent : null,
    status: g.status || state.status || (board ? 'active' : 'no-game'),
    playMode: g.playMode || 'simultaneous',
    turn: g.turn !== undefined ? g.turn : 0,
    turnNumber: g.turnNumber || 0,
    drawUsed: Boolean(g.drawUsed),
    value: Number(g.value !== undefined ? g.value : sc.value) || 1,
    bank: g.bank !== undefined ? g.bank : null,
    version: Number(g.version || 0),
    id: g.id || state.gameId || null,
    practice: g.practice !== false,
    capacity: capacity === 2 ? 2 : 1,
    score: sc.score,
    foundationsCount: sc.foundationsCount,
  };
}

function normalizeCursor(state, v) {
  let c = state && state.cursor && typeof state.cursor === 'object' ? state.cursor : null;
  if (!c && state && state.cursorPile !== undefined) {
    c = { zone: (state.cursorZone || 'tableau'), pile: Number(state.cursorPile), index: Number(state.cursorIndex || 0) };
  }
  c = c || { zone: 'tableau', pile: 0, index: 0 };
  const zone = normalizeZone(c.zone);
  let pile = Number(c.pile);
  let index = Number(c.index);
  if (!Number.isInteger(pile) || pile < 0) pile = 0;
  if (!Number.isInteger(index) || index < 0) index = 0;
  if (zone === 'tableau') {
    pile = Math.max(0, Math.min(6, pile));
    const len = v.tableau[pile].length;
    index = len > 0 ? Math.min(index, len - 1) : 0;
  } else if (zone === 'foundation') {
    pile = v.foundations.length > 0 ? Math.min(v.foundations.length - 1, pile) : 0;
    index = 0;
  } else {
    pile = 0;
    index = 0;
  }
  return { zone, pile, index };
}

function normalizeSelected(state) {
  if (!state) return null;
  if (state.selected && typeof state.selected === 'object') {
    const from = state.selected.from || (state.selected.kind ? state.selected : null);
    if (from && from.kind) return { ...state.selected, from: { ...from } };
  }
  if (state.selectedFrom && typeof state.selectedFrom === 'object' && state.selectedFrom.kind) {
    return { from: { ...state.selectedFrom } };
  }
  return null;
}

function selectedMovesFor(v, selected, allLegal) {
  if (!selected || !selected.from) return [];
  if (Array.isArray(selected.moves)) return selected.moves;
  return (allLegal || []).filter(m => sameFromLocation(m.from, selected.from));
}

function topItemsList(nFoundations) {
  const out = [{ zone: 'stock', pile: 0 }, { zone: 'waste', pile: 0 }];
  for (let i = 0; i < nFoundations; i++) out.push({ zone: 'foundation', pile: i });
  return out;
}

function computeTableauWindow(v, cursor, selected, winH) {
  const maxLen = Math.max(0, ...v.tableau.map(p => p.length));
  const h = Math.max(1, Math.floor(winH));
  if (maxLen <= h) return { winStart: 0, winH: h, maxLen, endIdx: maxLen > 0 ? maxLen - 1 : -1 };
  let focus = cursor.zone === 'tableau' ? cursor.index : 0;
  if (cursor.zone !== 'tableau' && selected && selected.from && selected.from.kind === 'tableau') focus = selected.from.index;
  focus = Math.max(0, Math.min(maxLen - 1, focus));
  let start = Math.min(Math.max(0, focus - Math.floor(h / 2)), maxLen - h);
  if (start < 0) start = 0;

  if (selected && selected.from && selected.from.kind === 'tableau') {
    const si = selected.from.index;
    if (si >= start && si < start + h) {

    } else if (Math.abs(si - focus) < h) {
      const lo = Math.min(si, focus), hi = Math.max(si, focus);
      if (hi - lo < h) start = Math.max(0, Math.min(maxLen - h, lo));
    }
  }
  const endIdx = Math.min(maxLen, start + h) - 1;
  return { winStart: start, winH: h, maxLen, endIdx };
}

function normalizeChatLines(state, clientMessages) {
  const raw = Array.isArray(state.chat) && state.chat.length ? state.chat
    : Array.isArray(state.chatMessages) && state.chatMessages.length ? state.chatMessages
      : (Array.isArray(clientMessages) ? clientMessages : []);
  return raw.map(m => {
    if (typeof m === 'string') return sanitize(m);
    if (!m || typeof m !== 'object') return sanitize(String(m == null ? '' : m));
    const name = m.name || m.from || m.author || m.displayName || (m.seat !== undefined && m.seat !== null ? 'P' + (Number(m.seat) + 1) : 'P');
    const text = m.text !== undefined ? m.text : (m.message !== undefined ? m.message : (m.body || ''));
    return sanitize(`${name}: ${text == null ? '' : text}`);
  }).filter(Boolean);
}

function selectedLineText(v, selected, selMoves, ascii) {
  if (!selected || !selected.from) return 'Sel: none (Enter on face-up card/waste selects source)';
  const f = selected.from;
  let srcTxt = 'waste';
  let card = null;
  if (f.kind === 'waste') card = v.waste.length ? v.waste[v.waste.length - 1] : null;
  else if (f.kind === 'tableau') {
    const p = v.tableau[f.pile] || [];
    const idx = Math.max(0, Math.min(p.length - 1, Number(f.index || 0)));
    card = p[idx] || null;
    const stackN = p.length > 0 ? Math.max(1, p.length - Number(f.index || 0)) : 0;
    srcTxt = `T${Number(f.pile) + 1}@${f.index}`;
    if (stackN > 1) srcTxt += `(x${stackN})`;
  } else if (f.kind === 'foundation') {
    srcTxt = `F${Number(f.pile) + 1}`;
    const fc = v.foundations[f.pile];
    card = fc && fc.cards && fc.cards.length ? fc.cards[fc.cards.length - 1] : null;
  }
  const chip = card ? cardChip(card, ascii) : '[?]';
  const tblT = Array.from(new Set(selMoves.filter(m => m.to && m.to.kind === 'tableau').map(m => 'T' + (m.to.pile + 1)))).sort();
  const fndT = Array.from(new Set(selMoves.filter(m => m.to && m.to.kind === 'foundation').map(m => 'F' + (m.to.pile + 1) + '+'))).sort();
  const tList = [...fndT.map(x => x), ...tblT.map(x => x + '*')].join(',');
  return `Sel: ${srcTxt} ${chip} -> ${selMoves.length} targets${tList ? ': ' + tList : ' (none)'}`;
}

function renderCompact(v, state, opts, cols, rows, selCtx) {
  const { cursor, selected, selMoves, allLegal } = selCtx;
  const ascii = Boolean(opts.ascii);
  const tTargets = new Set(selMoves.filter(m => m.to && m.to.kind === 'tableau').map(m => m.to.pile));
  const fTargets = new Set(selMoves.filter(m => m.to && m.to.kind === 'foundation').map(m => m.to.pile));

  const line1 = `Sol ${v.status} d${v.draw} st:${v.stock} ps:${v.pass}/${v.maxPasses} ${v.playMode === 'turn-based' ? `t${v.turn}` : ''}`;
  const chips = [];
  const items = topItemsList(v.foundations.length);
  for (const it of items) {
    const isCur = cursor.zone === it.zone && cursor.pile === it.pile;
    const mark = isCur ? '>' : '';
    if (it.zone === 'stock') chips.push(mark + '[' + (v.stock > 0 ? '##]' : ' -]'));
    else if (it.zone === 'waste') chips.push(mark + (v.waste.length ? cardChip(v.waste[v.waste.length - 1], ascii) : '[--]'));
    else {
      const f = v.foundations[it.pile];
      const top = f && Array.isArray(f.cards) && f.cards.length ? f.cards[f.cards.length - 1] : null;
      const lbl = top ? cardChip(top, ascii) : (f ? '[' + suitGlyph(f.suit, ascii) + ']' : '[--]');
      chips.push(mark + lbl + (fTargets.has(it.pile) ? '+' : ''));
    }
  }
  const curTopIdx = Math.max(0, items.findIndex(it => it.zone === cursor.zone && (it.zone === 'foundation' ? it.pile === cursor.pile : true)));
  const topJoined = chips.join(' ');
  let chipLine = fitLine(topJoined, cols);
  if (charLen(topJoined) > cols && charLen(chips[curTopIdx]) <= cols) {
    const tok = chips[curTopIdx];
    chipLine = fitLine((curTopIdx > 0 ? '..' : '') + tok + '..', cols);
  }

  const scoreLine = `Paid:${v.paid} Fnd:${v.foundationsCount}/52 Score:${v.score} (v${v.value})`;

  const cw = Math.max(2, Math.floor(cols / 7));
  const tHead = v.tableau.map((p, i) => {
    const curH = cursor.zone === 'tableau' && cursor.pile === i ? '>' : '';
    const tMark = tTargets.has(i) ? '*' : '';
    const txt = `${curH}${i + 1}${tMark}` || (i + 1);
    return padVisible(txt, cw);
  }).join('');

  const fixedTotal = 6;
  const winH = Math.max(1, rows - fixedTotal);
  const win = computeTableauWindow(v, cursor, selected, winH);
  const tLines = [];
  for (let r = 0; r < win.winH; r++) {
    const idx = win.winStart + r;
    const slots = v.tableau.map((p, pi) => {
      if (idx >= p.length) return ' '.repeat(cw);
      const c = p[idx];
      const isCurCard = cursor.zone === 'tableau' && cursor.pile === pi && cursor.index === idx;
      const inSel = selected && selected.from && selected.from.kind === 'tableau' && selected.from.pile === pi && idx >= selected.from.index;
      const marker = isCurCard ? '>' : (inSel ? '=' : ' ');
      const body = c && c.up === true ? (rankLabel(c.r) + suitGlyph(c.s, ascii)) : '###';
      const txt = cw >= 5 ? marker + body : marker + body.slice(0, cw - 1);
      return padVisible(txt, cw);
    });
    tLines.push(fitLine(slots.join(''), cols));
  }

  const infoLine = state.typingMove
    ? `Move: ${state.moveDraft || ''}_`
    : (state.composing ? `Chat: ${state.draft || ''}_` : (state.statusLine ? String(state.statusLine) : `Sel:${selected ? 'Y' : '-'} *tbl +fnd`));
  const footer = state.confirmFinish ? 'Finish? y=yes n/Esc=no (0 POSTs)' : 'Esc:lobby d:draw f:fin Enter m:move';

  const out = [
    fitLine(line1, cols),
    chipLine,
    fitLine(scoreLine, cols),
    fitLine(tHead, cols),
    ...tLines.map(l => fitLine(l, cols)),
    fitLine(infoLine, cols),
    fitLine(footer, cols),
  ].map(l => fitLine(l, cols)).slice(0, rows);
  while (out.length < rows) out.splice(out.length - 1, 0, ' '.repeat(cols));
  return out.join('\n');
}

function renderSolitaire(state = {}, opts = {}) {
  state = state || {}; opts = opts || {};
  const cols = Math.max(1, Math.floor(Number(opts.cols || opts.width || 80)) || 80);
  const rows = Math.max(1, Math.floor(Number(opts.rows || opts.height || 24)) || 24);
  const ascii = Boolean(opts.ascii);
  const v = normalizeSolitaireView(state);
  const cursor = normalizeCursor(state, v);
  const selected = normalizeSelected(state);
  const allLegal = legalMoves(v.board, v.foundations);
  const selMoves = selectedMovesFor(v, selected, allLegal);
  const selCtx = { cursor, selected, selMoves, allLegal };
  const chatAvailable = state.chatAvailable !== false;
  const chatLines = normalizeChatLines(state, state.clientMessages);

  if (cols < 76 || rows < 20 || !v.board) {
    if (!v.board) {
      const lines = Array.from({ length: rows }, (_, i) => i === 0 ? fitLine(`Solitaire (no board yet — ${v.status}) ${state.statusLine || ''}`, cols) : ' '.repeat(cols));
      return lines.slice(0, rows).join('\n');
    }
    return renderCompact(v, state, opts, cols, rows, selCtx);
  }

  const colW = Math.max(8, Math.floor(cols / 7));
  const topSlotW = cols >= 100 ? 8 : 6;

  const tTargets = new Set(selMoves.filter(m => m.to && m.to.kind === 'tableau').map(m => m.to.pile));
  const fTargets = new Set(selMoves.filter(m => m.to && m.to.kind === 'foundation').map(m => m.to.pile));

  const labelSlots = [];
  const chipSlots = [];
  const items = topItemsList(v.foundations.length);
  for (const it of items) {
    const isCur = cursor.zone === it.zone && cursor.pile === it.pile;
    const pre = isCur ? '>' : ' ';
    if (it.zone === 'stock') {
      labelSlots.push(padVisible(`${pre}S:${v.stock}`, topSlotW));
      chipSlots.push(padVisible(v.stock > 0 ? '[###]' : '[--]', topSlotW - 1) + ' ');
    } else if (it.zone === 'waste') {
      const selMark = selected && selected.from && selected.from.kind === 'waste' ? '=' : '';
      labelSlots.push(padVisible(`${pre}Wst${selMark}`, topSlotW));
      const wc = v.waste.length ? v.waste[v.waste.length - 1] : null;
      chipSlots.push(padVisible(wc ? cardChip(wc, ascii) : '[--]', topSlotW - 1) + ' ');
    } else {
      const f = v.foundations[it.pile];
      const fMark = fTargets.has(it.pile) ? '+' : '';
      labelSlots.push(padVisible(`${pre}F${it.pile + 1}${fMark}`, topSlotW));
      const cards = f && Array.isArray(f.cards) ? f.cards : [];
      const top = cards.length ? cards[cards.length - 1] : null;
      const chip = top ? cardChip(top, ascii) : (f && f.suit ? '[' + suitGlyph(f.suit, ascii) + ']' : '[--]');
      chipSlots.push(padVisible(chip, topSlotW - 1) + ' ');
    }
  }

  const modeTxt = v.playMode === 'turn-based' ? `turn-based t:${v.turn}${v.turn === v.seat ? '(you)' : ''} tn:${v.turnNumber}` : v.playMode;
  const headLeft = `369 TABLES > Solitaire  ${v.status}  draw${v.draw}  ${modeTxt}`;
  const headRight = v.practice ? `practice seat:${v.seat} v:${v.version}` : `seat:${v.seat} v:${v.version}`;
  const headerLine = fitLine(headLeft + '  ' + headRight, cols);

  const w3 = v.waste.slice(-3).map(c => cardChip(c, ascii)).join(' ');
  const infoLine = fitLine(`Stock:${v.stock} Pass:${v.pass}/${v.maxPasses} Rev:${v.revision}  Waste(last3): ${w3 || '(empty)'}`, cols);

  const scoreLine = fitLine(`Paid:${v.paid} Fnd:${v.foundationsCount}/52 Score:${v.score}  (paid*5-52)*value, value=${v.value}${v.bank !== null && v.bank !== undefined ? '  Bank:' + v.bank : ''}`, cols);

  const winH = Math.max(1, rows - 7 - 5);
  const win = computeTableauWindow(v, cursor, selected, winH);
  const winTxt = win.maxLen > win.winH ? ` win:${win.winStart}-${win.endIdx}/${win.maxLen}` : '';
  const line5Raw = state.statusLine
    ? `Status: ${state.statusLine}`
    : (cursor.zone === 'tableau'
      ? `Cursor: T${cursor.pile + 1} idx ${cursor.index} | >cur =sel *tbl-target +fnd-target${winTxt}`
      : `Cursor: ${cursor.zone}${cursor.zone === 'foundation' ? ' F' + (cursor.pile + 1) : ''} | >cur =sel *tbl-target +fnd-target${winTxt}`);
  const line5 = fitLine(line5Raw, cols);

  const tHeader = fitLine(v.tableau.map((p, i) => {
    const curH = cursor.zone === 'tableau' && cursor.pile === i ? '>' : ' ';
    const tMark = tTargets.has(i) ? '*' : ' ';
    const selH = selected && selected.from && selected.from.kind === 'tableau' && selected.from.pile === i ? '=' : ' ';
    return padVisible(`${curH}T${i + 1}${tMark}${selH}`, colW);
  }).join(''), cols);

  const tLines = [];
  for (let r = 0; r < win.winH; r++) {
    const idx = win.winStart + r;
    const slots = v.tableau.map((p, pi) => {
      if (idx >= p.length) {
        if (p.length === 0 && idx === 0) {
          const curH = cursor.zone === 'tableau' && cursor.pile === pi ? '>' : ' ';
          return padVisible(`${curH} (empty)`, colW);
        }
        return ' '.repeat(colW);
      }
      const c = p[idx];
      const isCurCard = cursor.zone === 'tableau' && cursor.pile === pi && cursor.index === idx;
      const inSel = selected && selected.from && selected.from.kind === 'tableau' && selected.from.pile === pi && idx >= selected.from.index;
      const marker = isCurCard ? '>' : (inSel ? '=' : ' ');
      const body = c && c.up === true ? (rankLabel(c.r) + suitGlyph(c.s, ascii)) : '###';
      return padVisible(`${marker}${String(idx).padStart(2, ' ')}:${body}`, colW);
    });
    tLines.push(fitLine(slots.join(''), cols));
  }

  let bottomA, bottomB;
  if (v.opponent) {
    const opp = v.opponent;
    const oppFnd = v.foundations.length ? '' : '';
    bottomA = `Opp ${sanitize(opp.name || ('seat ' + opp.seat))} (s${opp.seat}): stock=${opp.stock} pass=${opp.pass} paid=${opp.paid} done=${Boolean(opp.done)} rev=${opp.revision}${oppFnd}`;
    const oppTbl = Array.isArray(opp.tableau) ? opp.tableau : [];
    const parts = [];
    for (let i = 0; i < 7; i++) {
      const pile = Array.isArray(oppTbl[i]) ? oppTbl[i] : [];
      const top = pile.length ? pile[pile.length - 1] : null;
      const txt = top ? (top.up === true ? rankLabel(top.r) + suitGlyph(top.s, ascii) : '###') : '--';
      parts.push(`${i + 1}:${txt}`);
    }
    bottomB = 'OppTbl top: ' + parts.join(' ');
  } else {
    const fHeights = v.foundations.map((f, i) => `F${i + 1}(${suitGlyph(f.suit, ascii)}):${Array.isArray(f.cards) ? f.cards.length : 0}`).join(' ');
    bottomA = fitLine('Fnd heights: ' + fHeights, cols);
    bottomB = 'Keys: Enter select -> Enter *tbl/+fnd target | w waste | 1-7 column | Backspace cancel';
  }

  const selLine = selectedLineText(v, selected, selMoves, ascii);
  let chatLine;
  if (!chatAvailable) {
    chatLine = 'Chat: table chat not registered for this game';
  } else if (state.composing) {
    chatLine = `Chat draft (Enter send, Esc cancel, ${String(state.draft || '').length}/120): ${String(state.draft || '')}_`;
  } else {
    const lastMsg = chatLines.length ? chatLines[chatLines.length - 1] : 'no messages yet (press c to chat)';
    chatLine = `Table chat: ${lastMsg}`;
  }

  let footer = 'Esc:lobby d:draw f:finish m:move(waste-f1,t3-t5) c:chat *tbl +fnd';
  if (state.confirmFinish) footer = 'Confirm finish? y = finish board (POST), n / Esc = cancel (0 POSTs sent)';
  else if (state.typingMove) footer = `Type move (waste-f1, t3-t5, t3.2-t5, first): ${state.moveDraft || ''}_  (Enter OK, Esc cancel)`;
  if (v.playMode === 'turn-based' && !state.confirmFinish && !state.typingMove) footer = 'Esc:lobby d:draw e:end-turn f:finish m:move c:chat *tbl +fnd';

  const out = [
    headerLine,
    fitLine(labelSlots.join(''), cols),
    fitLine(chipSlots.join(''), cols),
    infoLine,
    scoreLine,
    line5,
    tHeader,
    ...tLines.map(l => fitLine(l, cols)),
    fitLine(bottomA, cols),
    fitLine(bottomB, cols),
    fitLine(selLine, cols),
    fitLine(chatLine, cols),
    fitLine(footer, cols),
  ].map(l => fitLine(l, cols)).slice(0, rows);
  while (out.length < rows) out.push(' '.repeat(cols));
  return out.join('\n');
}

function normalizeKey(ev = {}) {
  ev = ev || {};
  let key = String(ev.name || ev.key || '').toLowerCase();
  if (key.startsWith('arrow')) key = key.slice(5);
  if (key === 'return') key = 'enter';
  if (key === 'escape') key = 'esc';
  if (key === 'delete' || key === 'del') key = 'backspace';
  let char = '';
  if (ev.ch && Array.from(String(ev.ch)).length === 1) char = String(ev.ch);
  else if (typeof ev.char === 'string' && Array.from(ev.char).length === 1) char = ev.char;
  else if (typeof ev.raw === 'string' && Array.from(ev.raw).length === 1) char = ev.raw;
  if (!char && key === 'space') char = ' ';
  if (!key && char) key = char.toLowerCase();
  return { key, char };
}

function createSolitaireScreen(ctx = {}, options = {}) {
  ctx = ctx || {}; options = options || {};
  let client = options.client || ctx.client || null;
  if (!client) {
    try {
      if (ctx.backend && typeof ctx.backend.getSolitaire === 'function') client = ctx.backend.getSolitaire();
      else if (ctx.backend && typeof ctx.backend.getSolitaireClient === 'function') client = ctx.backend.getSolitaireClient();
    } catch (_) {}
  }
  if (!client && typeof options.createClient === 'function') {
    try { client = options.createClient(); } catch (_) {}
  }

  const state = {
    game: null,
    gameId: options.gameId || null,
    cursor: { zone: 'tableau', pile: 0, index: 0 },
    selected: null,
    chat: [],
    chatMessages: [],
    chatStatus: '',
    chatAvailable: options.chatAvailable !== false,
    composing: false,
    draft: '',
    typingMove: false,
    moveDraft: '',
    confirmFinish: false,
    statusLine: '',
    busy: false,
    closed: false,
  };

  let cleanedUp = false;

  function requestRender() {
    try { if (ctx.requestRender) ctx.requestRender(); } catch (_) {}
  }

  function currentBoard() { return state.game && state.game.board ? state.game.board : null; }

  function clampCursor() {
    const b = currentBoard();
    if (!b) return;
    const fnds = Array.isArray(state.game.foundations) ? state.game.foundations : [];
    const t = Array.isArray(b.tableau) ? b.tableau : [];
    const c = state.cursor;
    if (!ZONES.includes(c.zone)) c.zone = 'tableau';
    if (c.zone === 'tableau') {
      c.pile = Math.max(0, Math.min(6, Number(c.pile) || 0));
      const len = Array.isArray(t[c.pile]) ? t[c.pile].length : 0;
      c.index = len > 0 ? Math.max(0, Math.min(len - 1, Number(c.index) || 0)) : 0;
    } else if (c.zone === 'foundation') {
      c.pile = fnds.length > 0 ? Math.max(0, Math.min(fnds.length - 1, Number(c.pile) || 0)) : 0;
      c.index = 0;
    } else {
      c.pile = 0; c.index = 0;
    }
  }

  function legalNow() {
    const b = currentBoard();
    if (!b) return [];
    const fnds = (state.game && state.game.foundations) || [];
    return legalMoves(b, fnds);
  }

  function movesForSelected() {
    if (!state.selected) return [];
    const from = state.selected.from;
    return legalNow().filter(m => {
      if (!sameFromLocation(m.from, from)) return false;
      if (from.kind === 'tableau') return m.from.pile === from.pile && m.from.index === from.index;
      return true;
    });
  }

  function applyGame(g) {
    if (!g || typeof g !== 'object') return;
    state.game = g;
    state.gameId = g.id || state.gameId;
    clampCursor();
  }

  function applyResult(r) {
    if (r && typeof r === 'object' && r.game && typeof r.game === 'object') applyGame(r.game);
    if (r && typeof r === 'object' && Array.isArray(r.messages)) { state.chat = r.messages; state.chatMessages = r.messages; }
    if (r && typeof r === 'object' && r.ok === false) state.statusLine = String(r.error || 'action failed') + (r.local ? ` (local, 0 POSTs sent: ${r.postsSent})` : '');
    else if (r && typeof r === 'object' && r.ok === true) state.statusLine = '';
  }

  async function syncFromClient() {
    try {
      if (client && client.store && client.store.game && (!state.game || client.store.game.version >= state.game.version)) applyGame(client.store.game);
    } catch (_) {}
    try {
      const cs = client && client.chatStore;
      if (cs && Array.isArray(cs.messages) && (!cs.gameId || !state.gameId || cs.gameId === state.gameId)) {
        state.chat = cs.messages; state.chatMessages = cs.messages;
      }
    } catch (_) {}
    requestRender();
  }

  const onState = () => { syncFromClient().catch(() => {}); };
  const onChat = (info) => {
    try {
      if (info && Array.isArray(info.messages)) { state.chat = info.messages; state.chatMessages = info.messages.slice(); }
      requestRender();
    } catch (_) {}
  };
  if (client && typeof client.on === 'function') {
    try { client.on('state', onState); client.on('chat', onChat); } catch (_) {}
  }

  async function runAction(fn, failLabel, clearSelOnSuccess = true) {
    if (state.busy || state.closed) return undefined;
    state.busy = true;
    try {
      const r = await fn();
      applyResult(r);
      if (r && r.ok && clearSelOnSuccess) state.selected = null;
      if (r && typeof r === 'object' && r.ok === false && !state.statusLine) state.statusLine = failLabel || 'action failed';
      await syncFromClient();
      return r;
    } catch (e) {
      state.statusLine = String((e && e.message) || failLabel || 'action failed');
      return undefined;
    } finally {
      state.busy = false;
      requestRender();
    }
  }

  function callMove(from, to, cardId) {
    const gid = state.gameId;
    if (gid && client && client.gameId && gid !== client.gameId) return client.move(from, to, cardId, { gameId: gid });
    return client.move(from, to, cardId);
  }

  function callDraw() {
    const gid = state.gameId;
    if (gid && client && client.gameId && gid !== client.gameId) return client.draw({ gameId: gid });
    return client.draw();
  }

  function callFinish() {
    const gid = state.gameId;
    if (gid && client && client.gameId && gid !== client.gameId) return client.finish({ gameId: gid });
    return client.finish();
  }

  function doDraw() {
    if (!client || typeof client.draw !== 'function') { state.statusLine = 'draw unavailable'; requestRender(); return undefined; }
    return runAction(() => callDraw(), 'draw failed');
  }

  function doMoveResolved(rspec) {
    if (!client || typeof client.move !== 'function') { state.statusLine = 'move unavailable'; requestRender(); return undefined; }
    return runAction(() => callMove(rspec.from, rspec.to, rspec.cardId), 'move failed', true);
  }

  function selectCursorSource() {
    const b = currentBoard();
    if (!b) return;
    const fnds = Array.isArray(state.game.foundations) ? state.game.foundations : [];
    const legal = legalNow();
    const c = state.cursor;
    if (c.zone === 'stock') {
      doDraw();
      return;
    }
    if (c.zone === 'waste') {
      if (!b.waste || !b.waste.length) { state.statusLine = 'Waste empty — press d to draw'; requestRender(); return; }
      const top = b.waste[b.waste.length - 1];
      state.selected = { from: { kind: 'waste' }, cardId: top.id, moves: legal.filter(m => m.from && m.from.kind === 'waste') };
      state.statusLine = '';
      requestRender();
      return;
    }
    if (c.zone === 'tableau') {
      const p = Array.isArray(b.tableau[c.pile]) ? b.tableau[c.pile] : [];
      if (!p.length) { state.statusLine = `T${c.pile + 1} empty (King-only target once a source is selected)`; requestRender(); return; }
      const idx = Math.max(0, Math.min(p.length - 1, c.index));
      const card = p[idx];
      if (!card || card.up !== true) { state.statusLine = `Face-down card at T${c.pile + 1} index ${idx} cannot be selected (0 POSTs)`; requestRender(); return; }
      state.cursor.index = idx;
      state.selected = {
        from: { kind: 'tableau', pile: c.pile, index: idx },
        cardId: card.id,
        moves: legal.filter(m => m.from && m.from.kind === 'tableau' && m.from.pile === c.pile && m.from.index === idx),
      };
      state.statusLine = '';
      requestRender();
      return;
    }
    if (c.zone === 'foundation') {
      state.statusLine = `Foundation F${c.pile + 1} is a destination (+ marker when legal) — select waste/tableau source first`;
      requestRender();
    }
    void fnds;
  }

  function enterWithSelection() {
    const sel = state.selected;
    const c = state.cursor;
    if (c.zone === 'tableau' && sel.from.kind === 'tableau' && c.pile === sel.from.pile && sel.from.index === c.index) {
      state.selected = null;
      state.statusLine = 'Selection cleared (0 POSTs)';
      requestRender();
      return undefined;
    }
    if (c.zone !== 'tableau' && c.zone !== 'foundation') {
      state.statusLine = 'Not a destination — choose a marked tableau (*) or foundation (+) target (Backspace cancels)';
      requestRender();
      return undefined;
    }
    const to = { kind: c.zone, pile: c.pile };
    const moves = state.selected.moves || movesForSelected();
    const found = moves.find(m => m.to && m.to.kind === to.kind && m.to.pile === to.pile);
    if (!found) {
      state.statusLine = `Illegal target (${to.kind === 'foundation' ? 'F' : 'T'}${to.pile + 1}) — pick a marked * or + target (0 POSTs)`;
      requestRender();
      return undefined;
    }
    const fromObj = found.from;
    const cid = found.cardId;
    return doMoveResolved({ from: fromObj, to: found.to, cardId: cid });
  }

  async function open(target, opts = {}) {
    if (target && typeof target === 'object') { opts = { ...target }; target = target.gameId || target.id || null; }
    target = target || state.gameId || options.gameId;
    if (!client) return { ok: false, error: 'no_client' };
    if (!target) return { ok: false, error: 'no_game_id' };
    state.closed = false;
    cleanedUp = false;
    state.statusLine = 'Binding Solitaire table (solitaire:' + target + ')...';
    requestRender();

    let bound = false, openRes = null;
    try {
      if (typeof client.open === 'function') {
        openRes = await client.open(target, { focus: true, reason: 'tui_open', ...opts });
        bound = Boolean(openRes && (openRes.bound || openRes.verified || openRes.boundVerified));
        if (openRes && openRes.game) applyGame(openRes.game);
      } else if (typeof client.bind === 'function') {
        const b = await client.bind(target, { focus: true, reason: 'tui_open' });
        bound = Boolean(b && b.verified);
        if (b && b.game) applyGame(b.game);
      }
      state.gameId = target;
      if (!state.game && typeof client.getState === 'function') {
        const g = await client.getState({ gameId: target });
        if (g) applyGame(g);
      } else if (client.store && client.store.game && !state.game) {
        applyGame(client.store.game);
      }
    } catch (e) {
      state.statusLine = String((e && e.message) || 'bind failed');
      return { ok: false, error: state.statusLine };
    }

    const wantJoinable = opts.joinable !== undefined ? Boolean(opts.joinable) : Boolean(options.joinable);
    const g0 = state.game;
    const unseated = g0 && (Number(g0.seat) < 0 || !g0.board);
    if (wantJoinable && g0 && g0.status === 'waiting' && unseated && g0.practice !== false && Number(g0.buyIn || 0) === 0 && typeof client.join === 'function') {
      try {
        const jr = await client.join(g0.id || target, { confirmBuyIn: 0 });
        applyResult(jr);
      } catch (e) {
        state.statusLine = 'Join failed: ' + String((e && e.message) || e);
      }
    }

    await syncFromClient();

    if (state.chatAvailable && typeof client.bindChat === 'function') {
      try {
        const ch = await client.bindChat(state.gameId || target);
        if (ch && typeof ch === 'object') {
          if (Array.isArray(ch.messages)) { state.chat = ch.messages; state.chatMessages = ch.messages; }
          if (ch.bound !== undefined) state.chatStatus = ch.bound ? 'bound' : 'unbound';
        }
      } catch (_) { state.chatStatus = 'chat error'; }
    }

    if (!state.statusLine || state.statusLine.startsWith('Binding')) {
      state.statusLine = bound ? 'Bound' : (state.game ? 'Loaded (unverified bind)' : '');
    }
    await syncFromClient();
    return { ok: Boolean(openRes ? openRes.ok || state.game : state.game), bound, game: state.game };
  }

  async function refresh() {
    if (client && (state.gameId || client.gameId)) {
      try {
        if (typeof client.getState === 'function') {
          const g = await client.getState(state.gameId ? { gameId: state.gameId } : {});
          if (g) applyGame(g);
        }
      } catch (_) {}
    }
    await syncFromClient();
    return state.game;
  }

  async function handleKey(ev = {}) {
    if (state.closed) return undefined;
    const { key, char } = normalizeKey(ev);
    const c = char || '';

    if (state.composing) {
      if (key === 'esc') { state.composing = false; state.draft = ''; requestRender(); return undefined; }
      if (key === 'enter') {
        const text = String(state.draft || '').trim();
        state.composing = false; state.draft = '';
        if (text && client && typeof client.sendChat === 'function') {
          const r = await runAction(() => client.sendChat(text), 'chat failed', false);
          state.chatStatus = r && r.ok === false ? String(r.error || 'chat failed') : 'sent';
          await syncFromClient();
        }
        requestRender();
        return undefined;
      }
      if (key === 'backspace') { state.draft = Array.from(state.draft || '').slice(0, -1).join(''); requestRender(); return undefined; }
      if (c && c >= ' ' && c !== '\x7f') {
        state.draft = Array.from(String(state.draft || '') + c).slice(0, MAX_CHAT).join('');
        requestRender();
      }
      return undefined;
    }

    if (state.typingMove) {
      if (key === 'esc') { state.typingMove = false; state.moveDraft = ''; state.statusLine = 'Move input cancelled (0 POSTs)'; requestRender(); return undefined; }
      if (key === 'enter') {
        const draft = String(state.moveDraft || '').trim();
        if (!draft) { state.typingMove = false; state.moveDraft = ''; requestRender(); return undefined; }
        const view = state.game;
        const rspec = resolveMoveSpec(view, draft);
        if (!rspec.ok) {
          state.statusLine = `Typed move "${draft}" not resolvable: ${rspec.error} (0 POSTs)`;
          requestRender();
          return undefined;
        }
        state.typingMove = false; state.moveDraft = '';
        return doMoveResolved(rspec);
      }
      if (key === 'backspace') { state.moveDraft = Array.from(state.moveDraft || '').slice(0, -1).join(''); requestRender(); return undefined; }
      if (c && c >= ' ' && c !== '\x7f') {
        state.moveDraft = Array.from(String(state.moveDraft || '') + c).slice(0, 60).join('');
        requestRender();
      }
      return undefined;
    }

    if (state.confirmFinish) {
      if (c === 'y' || c === 'Y') {
        state.confirmFinish = false;
        if (client && typeof client.finish === 'function') return runAction(() => callFinish(), 'finish failed', true);
        state.statusLine = 'finish unavailable'; requestRender(); return undefined;
      }
      if (c === 'n' || c === 'N' || key === 'esc') {
        state.confirmFinish = false;
        state.statusLine = 'Finish cancelled (0 POSTs)';
        requestRender();
        return undefined;
      }
      return undefined;
    }

    if (key === 'esc') {
      state.closed = true;
      try { if (client && typeof client.unbind === 'function') await client.unbind(); } catch (_) {}
      try { if (client && typeof client.unbindChat === 'function') client.unbindChat(); } catch (_) {}
      try {
        if (ctx.goLobby) await ctx.goLobby();
        else if (ctx.closeGame) await ctx.closeGame();
      } catch (_) {}
      return { closed: true };
    }

    if (key === 'left' || c === 'h') {
      const v = normalizeSolitaireView({ game: state.game, gameId: state.gameId });
      if (state.cursor.zone === 'tableau') {
        const np = (state.cursor.pile - 1 + 7) % 7;
        state.cursor.pile = np;
        const len = v.tableau[np].length;
        state.cursor.index = len > 0 ? Math.min(state.cursor.index, len - 1) : 0;
      } else {
        const items = topItemsList(v.foundations.length);
        const idx = items.findIndex(it => it.zone === state.cursor.zone && (it.zone === 'foundation' ? it.pile === state.cursor.pile : true));
        const ni = ((idx < 0 ? 0 : idx) - 1 + items.length) % items.length;
        state.cursor = { zone: items[ni].zone, pile: items[ni].pile, index: 0 };
      }
      clampCursor(); requestRender(); return undefined;
    }
    if (key === 'right' || c === 'l') {
      const v = normalizeSolitaireView({ game: state.game, gameId: state.gameId });
      if (state.cursor.zone === 'tableau') {
        const np = (state.cursor.pile + 1) % 7;
        state.cursor.pile = np;
        const len = v.tableau[np].length;
        state.cursor.index = len > 0 ? Math.min(state.cursor.index, len - 1) : 0;
      } else {
        const items = topItemsList(v.foundations.length);
        const idx = items.findIndex(it => it.zone === state.cursor.zone && (it.zone === 'foundation' ? it.pile === state.cursor.pile : true));
        const ni = ((idx < 0 ? 0 : idx) + 1) % items.length;
        state.cursor = { zone: items[ni].zone, pile: items[ni].pile, index: 0 };
      }
      clampCursor(); requestRender(); return undefined;
    }
    if (key === 'up' || c === 'k') {
      if (state.cursor.zone === 'tableau') {
        if (state.cursor.index > 0) state.cursor.index -= 1;
        else state.cursor = { zone: 'waste', pile: 0, index: 0 };
      }
      clampCursor(); requestRender(); return undefined;
    }
    if (key === 'down' || c === 'j') {
      if (state.cursor.zone !== 'tableau') {
        const pile = state.cursor.zone === 'foundation' ? Math.min(6, state.cursor.pile) : 0;
        const b = currentBoard();
        const len = b && b.tableau && Array.isArray(b.tableau[pile]) ? b.tableau[pile].length : 0;
        state.cursor = { zone: 'tableau', pile, index: len > 0 ? len - 1 : 0 };
      } else {
        const b = currentBoard();
        const len = b && b.tableau && Array.isArray(b.tableau[state.cursor.pile]) ? b.tableau[state.cursor.pile].length : 0;
        if (state.cursor.index < len - 1) state.cursor.index += 1;
      }
      clampCursor(); requestRender(); return undefined;
    }
    if (key === 'tab') {
      const b = currentBoard();
      if (state.cursor.zone !== 'tableau') {
        const p = state.cursor.zone === 'foundation' ? Math.min(6, state.cursor.pile) : 0;
        const len = b && b.tableau && Array.isArray(b.tableau[p]) ? b.tableau[p].length : 0;
        state.cursor = { zone: 'tableau', pile: p, index: len > 0 ? len - 1 : 0 };
      } else {
        state.cursor = { zone: 'waste', pile: 0, index: 0 };
      }
      clampCursor(); requestRender(); return undefined;
    }
    if (c >= '1' && c <= '7' && key !== 'enter') {
      const p = Number(c) - 1;
      const b = currentBoard();
      const len = b && b.tableau && Array.isArray(b.tableau[p]) ? b.tableau[p].length : 0;
      state.cursor = { zone: 'tableau', pile: p, index: len > 0 ? len - 1 : 0 };
      requestRender(); return undefined;
    }
    if (c === 'w') { state.cursor = { zone: 'waste', pile: 0, index: 0 }; requestRender(); return undefined; }

    if (key === 'backspace' || c === 'x') {
      if (state.selected) { state.selected = null; state.statusLine = 'Selection cleared (0 POSTs)'; requestRender(); }
      return undefined;
    }
    if (c === 'm' || c === ':') { state.typingMove = true; state.moveDraft = ''; state.confirmFinish = false; requestRender(); return undefined; }
    if (c === 'c' || c === '/') {
      if (state.chatAvailable !== false) { state.composing = true; state.draft = ''; requestRender(); }
      return undefined;
    }
    if (key === 'enter') {
      if (state.selected) return enterWithSelection();
      selectCursorSource();
      return undefined;
    }
    if (c === 'd') return doDraw();
    if (c === 'e') {
      if (client && typeof client.endTurn === 'function' && state.game && state.game.playMode === 'turn-based') {
        return runAction(() => client.endTurn(), 'end-turn failed');
      }
      return undefined;
    }
    if (c === 'f') {
      state.confirmFinish = true;
      state.statusLine = '';
      requestRender();
      return undefined;
    }
    if (key === 'r' || c === 'u') return refresh();
    if (c === '?' && typeof ctx.showHelp === 'function') { ctx.showHelp('solitaire'); return undefined; }

    return undefined;
  }

  async function close() {
    if (cleanedUp) return;
    cleanedUp = true;
    state.closed = true;
    try {
      if (client && typeof client.removeListener === 'function') {
        client.removeListener('state', onState);
        client.removeListener('chat', onChat);
      } else if (client && typeof client.off === 'function') {
        client.off('state', onState);
        client.off('chat', onChat);
      }
    } catch (_) {}
    try { if (client && typeof client.unbind === 'function') await client.unbind(); } catch (_) {}
    try { if (client && typeof client.unbindChat === 'function') client.unbindChat(); } catch (_) {}
    if (options.ownsClient && client && typeof client.close === 'function') {
      try { await client.close('solitaire_screen_close'); } catch (_) {}
    }
  }

  return {
    id: 'solitaire',
    state,
    render(opts = {}) {
      let size = {};
      try { if (ctx.getSize) size = ctx.getSize() || {}; } catch (_) {}
      return renderSolitaire({ ...state, legal: legalNow() }, { ...size, ...opts });
    },
    isEditing: () => Boolean(state.composing || state.typingMove || state.confirmFinish),
    handleKey,
    open,
    refresh,
    close,
    onEnter(params = {}) {
      if (params.gameId && params.gameId !== state.gameId) {
        state.game = null;
        state.selected = null;
        return open(params.gameId, params);
      }
      if (params.joinable !== undefined) options.joinable = params.joinable;
      if (!state.game && (state.gameId || (client && client.gameId))) return open(state.gameId || client.gameId, { joinable: Boolean(options.joinable) });
      return syncFromClient();
    },
    onResume() { syncFromClient().catch(() => {}); },
    onLeave() {},
  };
}

module.exports = {
  renderSolitaire,
  createSolitaireScreen,
  cardChip,
  normalizeSolitaireView,
  computeTableauWindow,
  parseSolitaireMoveSpec,
  resolveMoveSpec,
  rankLabel,
  suitGlyph,
};
