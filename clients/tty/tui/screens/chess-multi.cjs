'use strict';

const {
  cleanText, truncateVisible, padVisible, borderBox,
} = require('../ansi.cjs');
const { resolveRenderOpts, leftRight, composeScreenGrid } = require('./common.cjs');
const {
  indexToSquare, coordToIndex, indexToCoord,
  isPawnPromotion, legalFromView, parseMoveArguments,
} = require('../../chess-multi-core.cjs');

const BOARD_SIZE = 14;
const BOARD_CELLS = 196;
const FILES = 'abcdefghijklmn';
const MAX_CHAT_LEN = 120;

const COLOR_ANSI = Object.freeze(['\x1b[97m', '\x1b[91m', '\x1b[93m', '\x1b[96m']);
const COLOR_NAMES = Object.freeze(['white', 'red', 'yellow', 'cyan']);

const UNICODE_OUTLINE = Object.freeze({ k: '♔', q: '♕', r: '♖', b: '♗', n: '♘', p: '♙' });
const UNICODE_SOLID = Object.freeze({ k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' });
const ASCII_UPPER = Object.freeze({ k: 'K', q: 'Q', r: 'R', b: 'B', n: 'N', p: 'P' });
const ASCII_LOWER = Object.freeze({ k: 'k', q: 'q', r: 'r', b: 'b', n: 'n', p: 'p' });

const WORD_TO_TYPE = Object.freeze({ pawn: 'p', knight: 'n', bishop: 'b', rook: 'r', queen: 'q', king: 'k' });

function pieceTypeCode(type) {
  if (typeof type !== 'string') return '';
  const t = type.trim().toLowerCase();
  if (!t) return '';
  if (WORD_TO_TYPE[t]) return WORD_TO_TYPE[t];
  const ch = t[0];
  return (ch && ASCII_UPPER[ch.toUpperCase()] && ASCII_LOWER[ch]) ? ch : (ch || '?');
}

function pieceGlyph(type, c, ascii = false) {
  const t = pieceTypeCode(type);
  const ci = Number.isInteger(Number(c)) ? Number(c) : 0;
  const even = (ci % 2 === 0);
  if (ascii) return (even ? ASCII_UPPER : ASCII_LOWER)[t] || '?';
  return (even ? UNICODE_OUTLINE : UNICODE_SOLID)[t] || '?';
}

function asciiLetter(type, c) {
  return pieceGlyph(type, c, true);
}

function safeText(input, ascii) {
  const s = cleanText(input);
  if (!ascii) return s;
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    out += (code >= 0x20 && code <= 0x7e) ? s[i] : '?';
  }
  return out;
}

function boardOf(view) {
  if (!view || typeof view !== 'object') return null;
  if (view.state && Array.isArray(view.state.board)) return view.state.board;
  if (Array.isArray(view.board) && (view.board.length === BOARD_CELLS || !Array.isArray(view.board[0]))) return view.board;
  return null;
}

function playableMapOf(view) {
  if (!view || typeof view !== 'object') return null;
  const m = view.map;
  if (Array.isArray(m) && m.length === BOARD_CELLS && !Array.isArray(m[0])) {
    return m.map(v => (v && typeof v === 'object') ? (v.playable !== false && v.unplayable !== true) : Boolean(v));
  }
  if (m && typeof m === 'object' && Array.isArray(m.playable) && m.playable.length === BOARD_CELLS) {
    return m.playable.map(v => Boolean(v));
  }
  if (Array.isArray(m) && m.length === BOARD_SIZE && Array.isArray(m[0])) {
    const out = new Array(BOARD_CELLS).fill(false);
    for (let y = 0; y < BOARD_SIZE; y++) {
      for (let x = 0; x < BOARD_SIZE; x++) out[y * BOARD_SIZE + x] = Boolean(m[y] && m[y][x]);
    }
    return out;
  }
  return null;
}

function isPlayableAt(view, index) {
  if (!Number.isInteger(index) || index < 0 || index >= BOARD_CELLS) return false;
  const pm = playableMapOf(view);
  return pm ? Boolean(pm[index]) : true;
}

function cellColor(cell, view) {
  if (!cell || typeof cell !== 'object') return null;
  const raw = cell.c !== undefined ? cell.c : cell.color;
  if (Number.isInteger(raw) && raw >= 0 && raw <= 3) return raw;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (/^[0-3]$/.test(s)) return Number(s);
    const colors = (view && view.state && Array.isArray(view.state.colors)) ? view.state.colors : (view && Array.isArray(view.colors) ? view.colors : null);
    if (colors) {
      const idx = colors.findIndex(cv => (cv && typeof cv === 'object') ? (cv.name === s || cv.id === s) : String(cv).toLowerCase() === s.toLowerCase());
      if (idx >= 0) return idx;
    }
  }
  return null;
}

function gameColors(view) {
  const out = [];
  const push = v => {
    const n = Number(v);
    if (Number.isInteger(n) && n >= 0 && n <= 3 && !out.includes(n)) out.push(n);
  };
  if (view && view.state && Array.isArray(view.state.colors) && view.state.colors.length) {
    for (const c of view.state.colors) push(c && typeof c === 'object' ? (c.color !== undefined ? c.color : c.id) : c);
    if (out.length) return out;
  }
  if (view && Array.isArray(view.players)) {
    view.players.forEach((p, i) => {
      if (p && p.color !== undefined) push(p.color);
      else if (p && p.c !== undefined) push(p.c);
      else push(i);
    });
  }
  if (!out.length && view && Number.isInteger(Number(view.seat))) push(Number(view.seat));
  if (!out.length) push(0);
  return out.sort((a, b) => a - b);
}

function playerForColor(view, c) {
  if (!view || !Array.isArray(view.players)) return null;
  const players = view.players;
  for (const p of players) {
    if (!p || typeof p !== 'object') continue;
    const pc = p.color !== undefined ? p.color : (p.c !== undefined ? p.c : null);
    if (pc !== null && Number(pc) === Number(c)) return p;
  }
  const colors = view.state && Array.isArray(view.state.colors) ? view.state.colors : null;
  if (colors && colors.includes(Number(c))) {
    const pos = colors.indexOf(Number(c));
    if (players[pos]) return players[pos];
  }
  return players[Number(c)] || null;
}

function colorLabelText(view, c) {
  const colorsMeta = view && view.colors && Array.isArray(view.colors) ? view.colors : null;
  if (colorsMeta && typeof colorsMeta[c] === 'string') return colorsMeta[c];
  return 'Color ' + c + ' (' + (COLOR_NAMES[c] || c) + ')';
}

function isEliminated(view, c) {
  if (!view) return false;
  const p = playerForColor(view, c);
  if (p && (p.eliminated === true || p.out === true)) return true;
  const elim = (view.state && view.state.eliminated !== undefined) ? view.state.eliminated : view.eliminated;
  if (Array.isArray(elim)) {
    if (elim.every(e => typeof e === 'boolean')) return Boolean(elim[c]);
    return elim.some(e => {
      if (e && typeof e === 'object') return Number(e.color !== undefined ? e.color : e.c) === Number(c);
      return Number(e) === Number(c);
    });
  }
  if (elim && typeof elim === 'object') return Boolean(elim[c]);
  return false;
}

function eliminatedColors(view) {
  return gameColors(view).filter(c => isEliminated(view, c));
}

function cursorIndex(state) {
  const c = state ? state.cursor : null;
  if (c === undefined || c === null) return 172;
  const idx = coordToIndex(c);
  return idx !== null ? idx : 172;
}

function cursorSquare(state) {
  return indexToSquare(cursorIndex(state)) || 'e2';
}

function selectedIndex(state) {
  if (!state || state.selected === undefined || state.selected === null || state.selected === '') return null;
  return coordToIndex(state.selected);
}

function selectedSquare(state) {
  const idx = selectedIndex(state);
  return idx !== null ? indexToSquare(idx) : null;
}

function normalizeChat(state) {
  if (Array.isArray(state && state.chat)) return { messages: state.chat, canSend: true, error: null };
  const ch = (state && state.chat) || {};
  return {
    messages: Array.isArray(ch.messages) ? ch.messages : [],
    canSend: Boolean(ch.canSend),
    error: ch.error || null,
    bound: Boolean(ch.bound),
  };
}

function chatLineText(m, innerW, ascii) {
  let raw;
  if (!m || typeof m !== 'object') raw = safeText(m, ascii);
  else {
    const who = safeText(m.name || m.username || m.senderName || m.displayName || m.playerName || '?', ascii);
    const text = safeText(m.text !== undefined ? m.text : (m.body !== undefined ? m.body : m.message), ascii);
    raw = (who && who !== '?' ? who + ': ' : '') + text;
  }
  return truncateVisible(raw, Math.max(1, innerW));
}

function colorWrap(c, s, p) {
  if (p.noColor || c === null || c === undefined || !COLOR_ANSI[c]) return s;
  return COLOR_ANSI[c] + s + '\x1b[0m';
}

function targetsForSelection(view, legalMoves, selIdx) {
  const targets = new Map();
  if (selIdx === null || selIdx === undefined || !Array.isArray(legalMoves)) return targets;
  const board = boardOf(view) || [];
  const fromPiece = board[selIdx] || null;
  const moverC = fromPiece ? cellColor(fromPiece, view) : (view && Number.isInteger(Number(view.seat)) ? Number(view.seat) : null);
  for (const m of legalMoves) {
    if (!m || Number(m.from) !== Number(selIdx)) continue;
    const to = Number(m.to);
    if (!Number.isInteger(to) || to < 0 || to >= BOARD_CELLS) continue;
    if (!isPlayableAt(view, to)) continue;
    const occ = board[to] || null;
    const occC = occ ? cellColor(occ, view) : null;
    const isCap = Boolean(occ && (occC === null || moverC === null || occC !== moverC));
    targets.set(to, { isCap });
  }
  return targets;
}

function renderCell3(ctxInfo, p, ascii) {
  const { playable, ch, tag, c, isCur, isSel, isTarget, isCap } = ctxInfo;
  if (!playable) return '   ';
  const center = ch || '.';
  let raw;
  if (isCur) raw = '[' + center + ']';
  else if (isTarget) raw = isCap ? ('*' + center + '*') : ('(' + center + ')');
  else if (isSel) raw = p.noColor ? ('{' + center + '}') : (String(tag) + center + ' ');
  else if (ch) raw = String(tag) + center + ' ';
  else raw = ' . ';

  if (p.noColor) return raw;
  if (isSel) return p.sel(raw);
  if (isCur) return c !== null && c !== undefined ? colorWrap(c, raw, p) : (p.accent ? p.accent(raw) : raw);
  if (isTarget) return isCap ? p.warn(raw) : p.good(raw);
  if (ch) return colorWrap(c, raw, p);
  return p.dim ? p.dim(raw) : raw;
}

function renderCell2(ctxInfo, p) {
  const { playable, ch, tag, c, isCur, isSel, isTarget, isCap } = ctxInfo;
  if (!playable) return '  ';
  const center = ch || '.';
  let raw;
  if (isCur) raw = '[' + center;
  else if (isTarget) raw = isCap ? ('*' + center) : ('(' + center);
  else if (isSel) raw = p.noColor ? ('>' + center) : (center + String(tag));
  else if (ch) raw = center + String(tag);
  else raw = '. ';

  if (p.noColor) return raw;
  if (isSel) return p.sel(raw);
  if (isCur) return c !== null && c !== undefined ? colorWrap(c, raw, p) : (p.accent ? p.accent(raw) : raw);
  if (isTarget) return isCap ? p.warn(raw) : p.good(raw);
  if (ch) return colorWrap(c, raw, p);
  return p.dim ? p.dim(raw) : raw;
}

function turnText(view, c, ascii) {
  if (c === null || c === undefined || Number.isNaN(Number(c))) return '?';
  const ci = Number(c);
  const p = playerForColor(view, ci);
  const name = p && p.name ? safeText(p.name, ascii).slice(0, 12) : 'c' + ci;
  return String(ci) + ':' + name;
}

function renderHeader(state, view, o) {
  const { cols, ascii, p } = o;
  const status = (view && view.status) || (state && state.status) || 'none';
  const seat = view && view.seat !== undefined && view.seat !== null && view.seat !== '' ? String(view.seat) : '?';
  const ver = view && view.version !== undefined ? view.version : '?';
  const title = p.title(ascii ? '369 TABLES > Chess-Multi' : '369 TABLES ▸ Chess-Multi');
  const info = safeText(status + ' You:' + seat + ' v' + ver, ascii);
  const left = title + (p.muted ? p.muted(' ' + info) : ' ' + info);
  const right = p.accent ? p.accent('[' + p.theme + ']') : '[' + p.theme + ']';
  return leftRight(left, right, cols);
}

function renderFooterLines(state, o) {
  const { cols, p } = o;
  const inputMode = state.inputMode || 'none';
  const curSq = cursorSquare(state);
  const selSq = selectedSquare(state);
  const lines = [];
  lines.push(truncateVisible(safeText(`Status: ${state.busy ? '[busy] ' : ''}${state.statusLine || 'Ready.'}`, o.ascii), cols));
  if (state.resignConfirm) {
    lines.push(truncateVisible('RESIGN active game? [y] confirm resign  [n/Esc] cancel (0 POSTs)', cols));
  } else if (state.cancelConfirm) {
    lines.push(truncateVisible('CANCEL waiting table? [y] confirm cancel  [n/Esc] cancel (0 POSTs)', cols));
  } else if (inputMode === 'move') {
    lines.push(truncateVisible(safeText(`Move input: ${state.moveInput || ''}_  (e2e4 or a1n14 or =q | Enter go | Esc cancel)`, o.ascii), cols));
  } else if (inputMode === 'promo') {
    lines.push(truncateVisible(`Promote [q/r/b/n] (Enter=default q): ${state.promoInput || ''}_  core confirmPromotion`, cols));
  } else if (inputMode === 'chat') {
    const len = String(state.chatInput || '').length;
    lines.push(truncateVisible(`Chat input: ${safeText(state.chatInput || '', o.ascii)}_  (${len}/${MAX_CHAT_LEN} | Enter send | Esc cancel)`, cols));
  } else {
    lines.push(truncateVisible(`Cur:${curSq} Sel:${selSq || '-'}  []cur rev={}sel ()quiet *cap tag=c`, cols));
  }
  lines.push(truncateVisible('Arrows Enter a-n:type Tab chat r ref R resign X cancel Esc lobby q quit', cols));
  return lines;
}

function renderFullChessMulti(state, view, o, legalMoves, targets) {
  const { cols, rows, ascii, p } = o;
  const lines = [renderHeader(state, view, o)];
  const mainH = rows - 4;
  const board = boardOf(view) || [];
  const curIdx = cursorIndex(state);
  const selIdx = selectedIndex(state);

  const leftW = 50;
  const rightW = Math.max(20, cols - leftW - 1);
  const cellInnerW = leftW - 2;

  const fileRowPlain = padVisible('    ' + FILES.split('').join('  '), cellInnerW);
  const fileRow = p.muted && !p.noColor ? p.muted(fileRowPlain) : fileRowPlain;

  const rankInnerLines = [];
  for (let y = 0; y < BOARD_SIZE; y++) {
    const rankLabel = String(14 - y).padStart(2, ' ');
    const cells = [];
    for (let x = 0; x < BOARD_SIZE; x++) {
      const idx = y * BOARD_SIZE + x;
      const playable = isPlayableAt(view, idx);
      const cellObj = board[idx] || null;
      const cc = cellObj ? cellColor(cellObj, view) : null;
      const ch = cellObj ? pieceGlyph(cellObj.type, cc === null ? 0 : cc, ascii) : null;
      const tInfo = selIdx !== null ? targets.get(idx) : null;
      const tag = cc !== null ? String(cc) : ' ';
      cells.push(renderCell3({
        playable,
        ch,
        tag,
        c: cc,
        isCur: idx === curIdx && playable,
        isSel: idx === selIdx && playable,
        isTarget: Boolean(tInfo) && playable,
        isCap: Boolean(tInfo && tInfo.isCap),
      }, p, ascii));
    }
    rankInnerLines.push(rankLabel + ' ' + cells.join('') + ' ' + rankLabel);
  }

  const boardInner = [fileRow, ...rankInnerLines, fileRow];
  const boardBox = borderBox(boardInner, leftW, 18, { title: 'Board 14x14', ascii, p });

  const leftAll = boardBox.slice(0, mainH);
  const leftExtra = mainH - leftAll.length;
  if (leftExtra >= 4) {
    const legendRows = [
      '[] cursor   rev (or {}) = selected',
      '(x) quiet target   *x* capture target',
      'tag 0..3 = color idx; ANSI c0w c1r c2y c3c',
      'ascii case = parity: even UPPER odd lower',
      'unicode: even outline, odd solid glyph',
      'Esc lobby   a-n / : type   Tab chat',
    ].slice(0, leftExtra - 2);
    leftAll.push(...borderBox(legendRows.map(s => truncateVisible(s, cellInnerW)), leftW, leftExtra, { title: 'Legend', ascii, p }).slice(0, leftExtra));
  } else if (leftExtra > 0) {
    const shortLegend = [
      '[]cur rev/{}sel ()quiet *cap tag0..3',
      'even UPPER/outline odd lower/solid',
    ];
    for (let i = 0; i < leftExtra; i++) leftAll.push(padVisible(shortLegend[i] || '', leftW));
  }
  while (leftAll.length < mainH) leftAll.push(' '.repeat(leftW));

  const infoH = mainH >= 24 ? 13 : 10;
  const legalH = mainH >= 24 ? 6 : 4;
  const chatH = Math.max(3, mainH - infoH - legalH);
  const rInnerW = rightW - 2;

  const st = (view && view.state) || {};
  const turnC = st.turn !== undefined ? st.turn : view.turn;
  const seatC = view.seat !== undefined && view.seat !== null ? Number(view.seat) : null;
  const isMyTurn = turnC !== undefined && seatC !== null && Number(turnC) === seatC;
  const elimList = eliminatedColors(view);
  const colors = gameColors(view);
  const players = Array.isArray(view.players) ? view.players : [];
  const seatElim = seatC !== null && elimList.includes(seatC);

  const iRows = [];
  iRows.push(truncateVisible(`Turn: ${turnText(view, turnC, ascii)}${isMyTurn ? ' (you)' : ''}`, rInnerW));
  iRows.push(truncateVisible(safeText(`status=${view.status || '?'} v${view.version ?? '?'} elim:${elimList.length}/${colors.length}${seatElim ? ' (you out)' : ''}`, ascii), rInnerW));
  for (const c of colors) {
    const pl = playerForColor(view, c) || {};
    const name = safeText(pl.name || pl.username || ('color ' + c), ascii) || ('color ' + c);
    const flags = `${Number(c) === seatC ? ' (you)' : ''}${pl.isBot === true ? ' [bot]' : ''}${isEliminated(view, c) ? ' [elim]' : ''}`;
    const tagPart = p.noColor ? (`${c}:`) : colorWrap(c, `${c}:`, p);
    iRows.push(truncateVisible(tagPart + name + flags, rInnerW));
  }
  iRows.push(truncateVisible(`Colors: c0=w c1=r c2=y c3=c (ANSI)`, rInnerW));
  const hist = Array.isArray(st.history) ? st.history : [];
  const usedSoFar = iRows.length;
  const histBudget = Math.max(0, (infoH - 2) - usedSoFar);
  if (histBudget >= 2 && hist.length) {
    iRows.push(truncateVisible(`Moves (${hist.length}):`, rInnerW));
    const tail = hist.slice(-(histBudget - 1));
    for (const h of tail) {
      if (!h || typeof h !== 'object') continue;
      const f = indexToSquare(Number(h.from)) || String(h.from);
      const t = indexToSquare(Number(h.to)) || String(h.to);
      const hc = h.color !== undefined ? h.color : '?';
      iRows.push(truncateVisible(`  ${hc}:${f}${h.capture ? 'x' : ''}${t}${h.promotion ? '=' + h.promotion : ''}`, rInnerW));
    }
  }
  while (iRows.length < infoH - 2) iRows.push('');
  const infoBox = borderBox(iRows.slice(0, infoH - 2), rightW, infoH, { title: `Players (${players.length}) Legend`, ascii, p });

  const lInnerH = Math.max(1, legalH - 2);
  const lRows = [];
  if (selIdx !== null) {
    const tos = Array.from(targets.keys()).sort((a, b) => a - b);
    const qCount = tos.filter(t => !(targets.get(t) && targets.get(t).isCap)).length;
    const cCount = tos.length - qCount;
    lRows.push(truncateVisible(`To: ${tos.length} quiet:${qCount} cap:${cCount}`, rInnerW));
    const sqs = tos.map(t => indexToSquare(t));
    let line = '';
    const wrapped = [];
    for (const sq of sqs) {
      const cand = line ? line + ' ' + sq : sq;
      if (cand.length <= rInnerW) line = cand;
      else { if (line) wrapped.push(line); line = sq; }
    }
    if (line) wrapped.push(line);
    for (const wl of wrapped) {
      if (lRows.length >= lInnerH) break;
      lRows.push(truncateVisible(wl, rInnerW));
    }
  } else {
    lRows.push(truncateVisible(`Legal moves now: ${legalMoves.length}`, rInnerW));
    lRows.push(truncateVisible(selIdx === null && seatElim ? 'You are eliminated (spectating)' : 'Select piece or type e2e4', rInnerW));
  }
  while (lRows.length < lInnerH) lRows.push('');
  const selSqTitle = selIdx !== null ? (indexToSquare(selIdx) || '?') : '';
  const legalBox = borderBox(lRows.slice(0, lInnerH), rightW, legalH, { title: selIdx !== null ? `Legal from ${selSqTitle}` : 'Legal preview', ascii, p });

  const chat = normalizeChat(state);
  const innerCH = Math.max(1, chatH - 2);
  const supportsChat = state.supportsChat !== false;
  const cRows = [];
  if (!supportsChat) {
    cRows.push('(chat not available)');
    while (cRows.length < innerCH) cRows.push('');
  } else {
    const availMsgs = Math.max(1, innerCH - 2);
    const tail = chat.messages.slice(-availMsgs).map(m => chatLineText(m, rInnerW, ascii));
    for (let i = tail.length; i < availMsgs; i++) cRows.push('');
    cRows.push(...tail);
    cRows.push(truncateVisible(`${chat.canSend ? 'canSend=true' : 'canSend=false'}${chat.bound ? ' bound' : ''}${chat.error ? ' err:' + safeText(chat.error, ascii).slice(0, 14) : ''}`, rInnerW));
    if (state.inputMode === 'chat') cRows.push(truncateVisible(`> ${safeText(state.chatInput || '', ascii)}_ (${String(state.chatInput || '').length}/${MAX_CHAT_LEN})`, rInnerW));
    else cRows.push(truncateVisible('[Tab] chat (120 max)', rInnerW));
  }
  const chatBox = borderBox(cRows.slice(0, innerCH), rightW, chatH, { title: `Chat (${chat.messages.length})`, ascii, p });

  const rightAll = infoBox.concat(legalBox, chatBox).slice(0, mainH);
  while (rightAll.length < mainH) rightAll.push(' '.repeat(rightW));

  for (let i = 0; i < mainH; i++) {
    lines.push(padVisible(leftAll[i] || '', leftW) + ' ' + padVisible(rightAll[i] || '', rightW));
  }
  lines.push(...renderFooterLines(state, o));
  return composeScreenGrid(lines, cols, rows, ascii);
}

function renderCompactBottomLine(state, o) {
  const { cols, ascii } = o;
  if (state.resignConfirm) return truncateVisible('RESIGN? y=yes n/Esc=no', cols);
  if (state.cancelConfirm) return truncateVisible('CANCEL? y=yes n/Esc=no', cols);
  if (state.inputMode === 'move') return truncateVisible(safeText(`Mv:${state.moveInput || ''}_ Enter/Esc`, ascii), cols);
  if (state.inputMode === 'promo') return truncateVisible(`Promo q/r/b/n(=q):${state.promoInput || ''}_`, cols);
  if (state.inputMode === 'chat') return truncateVisible(safeText(`Chat:${state.chatInput || ''}_ (${String(state.chatInput || '').length}/120)`, ascii), cols);
  return truncateVisible(safeText(`Status: ${state.busy ? '[busy] ' : ''}${state.statusLine || 'Ready.'}`, ascii), cols);
}

function renderCompactChessMulti(state, view, o, legalMoves, targets) {
  const { cols, rows, ascii, p } = o;
  const board = boardOf(view) || [];
  const curIdx = cursorIndex(state);
  const selIdx = selectedIndex(state);
  const st = (view && view.state) || {};
  const turnC = st.turn !== undefined ? st.turn : view.turn;
  const seatC = view && view.seat !== undefined && view.seat !== null ? Number(view.seat) : null;
  const colors = gameColors(view);
  const elimList = eliminatedColors(view);
  const chat = normalizeChat(state);
  const lines = [];

  const miniW = Math.max(8, cols - 32);
  const miniRows = [];
  miniRows.push(truncateVisible(`CM ${safeText((view && view.status) || '?', ascii)} v${(view && view.version) ?? '?'}`, miniW));
  miniRows.push(truncateVisible(`Turn:${turnC === undefined ? '?' : turnC} You:${seatC === null ? '?' : seatC}${turnC === seatC && seatC !== null ? '*' : ''}`, miniW));
  miniRows.push(truncateVisible(`Cur:${cursorSquare(state)} S:${selectedSquare(state) || '-'}`, miniW));
  for (const c of colors) {
    const pl = playerForColor(view, c) || {};
    const nm = safeText(pl.name || pl.username || ('c' + c), ascii);
    const tagPart = p.noColor ? `${c}:` : colorWrap(c, `${c}:`, p);
    miniRows.push(truncateVisible(tagPart + nm + (pl.isBot ? '(b)' : '') + (isEliminated(view, c) ? 'x' : ''), miniW));
  }
  miniRows.push(truncateVisible(`legal:${legalMoves.length} elim:${elimList.length}`, miniW));
  for (const m of chat.messages.slice(-4)) miniRows.push(chatLineText(m, miniW, ascii));
  miniRows.push(truncateVisible(`chat:${chat.messages.length} ${chat.canSend ? 'can' : 'no'}`, miniW));
  miniRows.push(truncateVisible(':move Tab chat', miniW));
  while (miniRows.length < BOARD_SIZE) miniRows.push('');
  const mini14 = miniRows.slice(0, BOARD_SIZE);

  for (let y = 0; y < BOARD_SIZE; y++) {
    const rankLabel = String(14 - y).padStart(2, ' ') + ' ';
    const cells = [];
    for (let x = 0; x < BOARD_SIZE; x++) {
      const idx = y * BOARD_SIZE + x;
      const playable = isPlayableAt(view, idx);
      const cellObj = board[idx] || null;
      const cc = cellObj ? cellColor(cellObj, view) : null;
      const ch = cellObj ? pieceGlyph(cellObj.type, cc === null ? 0 : cc, ascii) : null;
      const tInfo = selIdx !== null ? targets.get(idx) : null;
      const tag = cc !== null ? String(cc) : ' ';
      cells.push(renderCell2({
        playable,
        ch,
        tag,
        c: cc,
        isCur: idx === curIdx && playable,
        isSel: idx === selIdx && playable,
        isTarget: Boolean(tInfo) && playable,
        isCap: Boolean(tInfo && tInfo.isCap),
      }, p));
    }
    lines.push(rankLabel + cells.join('') + ' ' + mini14[y]);
  }

  const fileRowPlain = '   ' + FILES.split('').join(' ') + '  tag=#';
  lines.push(truncateVisible(padVisible(fileRowPlain, cols), cols));
  lines.push(renderCompactBottomLine(state, o));

  return composeScreenGrid(lines, cols, rows, ascii);
}

function renderChessMulti(state = {}, opts = {}) {
  const o = resolveRenderOpts(opts);
  const { cols, rows, ascii, p } = o;
  const view = state.game || state.view || null;
  if (!view) {
    if (cols < 72 || rows < 22) {
      const lines = [renderHeader(state, null, o)];
      lines.push('No Chess-Multi game loaded.');
      lines.push(truncateVisible(`Cur:${cursorSquare(state)} Sel:${selectedSquare(state) || '-'}`, cols));
      lines.push(...renderFooterLines({ ...state, statusLine: state.statusLine || 'Open or create a game from lobby (M).' }, o));
      return composeScreenGrid(lines, cols, rows, ascii);
    }
    const lines = [renderHeader(state, null, o)];
    while (lines.length < rows - 3) lines.push(padVisible(lines.length === 2 ? 'No Chess-Multi game loaded.' : '', cols));
    lines.push(...renderFooterLines({ ...state, statusLine: state.statusLine || 'Open or create a game from lobby (M).' }, o));
    return composeScreenGrid(lines, cols, rows, ascii);
  }

  const legalMoves = Array.isArray(state.legalNowMoves)
    ? state.legalNowMoves
    : (typeof opts.legalNow === 'function' ? opts.legalNow(view) : legalFromView(view));
  const selIdx = selectedIndex(state);
  const targets = targetsForSelection(view, legalMoves, selIdx);

  if (cols < 72 || rows < 22) return renderCompactChessMulti(state, view, o, legalMoves, targets);
  return renderFullChessMulti(state, view, o, legalMoves, targets);
}

function fullCellAt(out, x, y) {
  const lines = String(out).split('\n');
  const rowIdx = 3 + y;
  if (rowIdx < 0 || rowIdx >= lines.length) return null;
  const { stripAnsi } = require('../ansi.cjs');
  const plain = stripAnsi(lines[rowIdx]);
  return plain.slice(4 + 3 * x, 7 + 3 * x);
}

function compactCellAt(out, x, y) {
  const lines = String(out).split('\n');
  if (y < 0 || y >= lines.length) return null;
  const { stripAnsi } = require('../ansi.cjs');
  const plain = stripAnsi(lines[y]);
  return plain.slice(3 + 2 * x, 5 + 2 * x);
}

function createChessMultiScreen(ctx, options = {}) {
  const { backend } = ctx || {};
  let handle = options.handle || null;
  const clientProvided = !handle && options.client ? options.client : null;
  if (!handle) {
    const { makeChessMultiHandle } = require('../backend.cjs');
    if (clientProvided) {
      handle = makeChessMultiHandle(backend || { isStaging: true, transport: clientProvided.transport }, clientProvided, {
        ownsClient: options.ownsClient === true,
      });
    } else if (backend && typeof backend.openChessMulti === 'function') {
      handle = backend.openChessMulti({ connectPush: options.connectPush !== false });
    }
  }
  if (!handle) throw new Error('createChessMultiScreen requires handle, client, or staging backend.openChessMulti');

  const supportsChat = typeof handle.getChat === 'function' && typeof handle.sendChat === 'function';
  let _closed = false;
  let _actionBusy = false;
  let _chatTimer = null;
  let _lastChatFetchMs = 0;
  let _chatBoundFor = null;
  let unsubState = null;

  const state = {
    gameId: options.gameId || handle.gameId || null,
    game: (handle.store && handle.store.game) || null,
    joinable: Boolean(options.joinable),
    supportsChat,
    chat: { messages: [], canSend: false, loaded: false, error: null, bound: false },
    inputMode: 'none',
    moveInput: '',
    chatInput: '',
    promoInput: '',
    pendingPromo: null,
    selected: null,
    cursor: { x: 4, y: 12 },
    busy: false,
    resignConfirm: false,
    cancelConfirm: false,
    cleanupOnExit: Boolean(options.cleanupOnExit),
    statusLine: 'Initializing Chess-Multi...',
    lastError: null,
    closed: false,
  };

  function requestRender() {
    try { if (ctx && typeof ctx.requestRender === 'function') ctx.requestRender(); } catch (_) {}
  }

  function currentGame() {
    return state.game || (handle.store && handle.store.game) || null;
  }

  function applyGame(g) {
    if (g && typeof g === 'object' && (g.id || g.state || Array.isArray(g.map))) {
      state.game = g;
      if (g.id) state.gameId = g.id;
    }
  }

  function getLegalNow(view = currentGame()) {
    if (!view) return [];
    if (typeof handle.legalNow === 'function') {
      try { return handle.legalNow(view) || []; } catch (_) {}
    }
    return legalFromView(view);
  }

  function render(opts = {}) {
    const defaults = (ctx && typeof ctx.renderDefaults === 'function') ? ctx.renderDefaults() : {};
    return renderChessMulti({ ...state, legalNowMoves: getLegalNow() }, { ...defaults, ...opts });
  }

  async function refreshChat({ force = false } = {}) {
    if (_closed || !supportsChat || !state.gameId) return { ok: false, error: 'no_game_id' };
    const gid = state.gameId;
    const now = Date.now();
    if (!force && now - _lastChatFetchMs < 2000) return { ok: true, skipped: true };
    _lastChatFetchMs = now;
    try {
      let r;
      if (force || _chatBoundFor !== gid) {
        if (typeof handle.bindChat === 'function') {
          r = await handle.bindChat(gid, {});
          if (r && r.ok !== false) _chatBoundFor = gid;
        }
      } else if (typeof handle.getChat === 'function') {
        r = await handle.getChat({ gameId: gid });
        if (r && r.ok === false && typeof handle.bindChat === 'function') r = await handle.bindChat(gid, {});
      }
      if (!r && typeof handle.getChat === 'function') r = await handle.getChat({ gameId: gid });
      if (_closed) return r || { ok: false };
      if (r && r.ok !== false) {
        const msgs = Array.isArray(r.messages) ? r.messages : ((handle.client && handle.client.chatStore && handle.client.chatStore.messages) || state.chat.messages || []);
        state.chat = {
          messages: msgs,
          canSend: r.canSend !== undefined ? Boolean(r.canSend) : state.chat.canSend,
          loaded: true,
          error: null,
          bound: Boolean(r.bound !== undefined ? r.bound : r.verified),
        };
      } else {
        state.chat.error = (r && (r.error || r.message)) || 'chat_error';
      }
      requestRender();
      return r;
    } catch (e) {
      state.chat.error = String((e && e.message) || e);
      return { ok: false, error: state.chat.error };
    }
  }

  async function doMove(fromOrSpec, toArg, promotionOrOpts, maybeOpts) {
    if (_closed) return { ok: false, error: 'screen_closed' };
    let specObj;
    let callOpts = {};
    if (typeof fromOrSpec === 'object' && fromOrSpec !== null && !Array.isArray(fromOrSpec) && fromOrSpec.from !== undefined) {
      specObj = { from: fromOrSpec.from, to: fromOrSpec.to, promotion: fromOrSpec.promotion !== undefined ? fromOrSpec.promotion : fromOrSpec.promoteTo };
      callOpts = { ...(toArg && typeof toArg === 'object' ? toArg : {}) };
    } else if (typeof fromOrSpec === 'string' && (toArg === undefined || (toArg && typeof toArg === 'object') || typeof toArg === 'string' && /^[qrbn]$/i.test(toArg))) {
      const extraOpts = (toArg && typeof toArg === 'object') ? toArg : (maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {});
      specObj = { str: fromOrSpec, promoOverride: typeof toArg === 'string' ? toArg : (typeof promotionOrOpts === 'string' ? promotionOrOpts : undefined) };
      callOpts = { ...extraOpts };
    } else {
      specObj = { from: fromOrSpec, to: toArg };
      const ps = [promotionOrOpts, maybeOpts].find(a => typeof a === 'string');
      if (ps !== undefined) specObj.promotion = ps;
      const po = [promotionOrOpts, maybeOpts].find(a => a && typeof a === 'object');
      if (po) callOpts = { ...po };
    }

    let parsed;
    if (specObj.str !== undefined) {
      parsed = parseMoveArguments(specObj.str, specObj.promoOverride);
    } else {
      parsed = parseMoveArguments(specObj.from, specObj.to, specObj.promotion);
    }
    if (!parsed.ok || parsed.fromIdx === null || parsed.toIdx === null || parsed.firstMode) {
      const msg = `Invalid move notation "${specObj.str || (String(specObj.from) + String(specObj.to))}" — use e2e4 (files a-n, ranks 1-14)${parsed.error ? ': ' + parsed.error : ''}.`;
      state.statusLine = msg;
      state.lastError = parsed.error || 'invalid_move_notation';
      requestRender();
      return { ok: false, error: parsed.error || 'invalid_move_notation', message: msg, local: true, postsSent: 0 };
    }

    const fromIdx = parsed.fromIdx;
    const toIdx = parsed.toIdx;
    const fromSq = indexToSquare(fromIdx);
    const toSq = indexToSquare(toIdx);
    const view = currentGame();

    if (!callOpts.skipLocalCheck) {
      const targets = getLegalNow(view).filter(m => m && Number(m.from) === fromIdx).map(m => Number(m.to));
      if (!targets.includes(toIdx)) {
        const msg = `Illegal or not-your-turn move ${fromSq}>${toSq} (${targets.length} legal targets from ${fromSq}; 0 POSTs).`;
        state.statusLine = msg;
        state.lastError = 'illegal_move';
        requestRender();
        return { ok: false, error: 'illegal_move', local: true, source: 'screen_legal_now_guard', postsSent: 0 };
      }
    }

    const promoNeeded = isPawnPromotion(view, fromIdx, toIdx);
    let promo = parsed.promotion || 'q';
    if (promoNeeded && !parsed.promoExplicit && !callOpts.promotionConfirmed) {
      state.inputMode = 'promo';
      state.promoInput = '';
      state.pendingPromo = { from: fromIdx, to: toIdx };
      state.statusLine = `Promotion ${fromSq}->${toSq}: press q/r/b/n then Enter (Enter alone = default q); core handles confirmPromotion.`;
      requestRender();
      return { ok: true, prompt: 'promotion', promotionPrompt: true, from: fromIdx, to: toIdx, postsSent: 0 };
    }

    if (_actionBusy) {
      state.statusLine = 'Move already in flight...';
      requestRender();
      return { ok: false, error: 'busy', local: true, postsSent: 0 };
    }

    state.inputMode = 'none';
    state.moveInput = '';
    state.promoInput = '';
    state.pendingPromo = null;

    _actionBusy = true;
    state.busy = true;
    state.statusLine = `Moving ${fromSq}${toSq}${promo ? promo : ''}...`;
    requestRender();
    let r;
    try {

      r = await handle.move(fromIdx, toIdx, promo || 'q', { gameId: callOpts.gameId || state.gameId });
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) };
    } finally {
      _actionBusy = false;
      state.busy = false;
    }
    if (_closed) return r;
    applyGame((r && r.game) || (handle.store && handle.store.game));
    const g = currentGame() || {};
    const tag = `${fromSq}${toSq}${promo ? promo : ''}`;
    if (r && r.ok) {
      state.statusLine = `Move ok: ${tag} v${g.version ?? '?'} turn=${g.state ? g.state.turn : '?'} status=${g.status || '?'} legalNow=${getLegalNow(g).length}`;
      state.lastError = null;
      state.selected = null;
    } else {
      state.statusLine = `Move failed: ${(r && (r.error || 'error')) || 'unknown'}${r && r.message ? ' | ' + r.message : ''}`;
      state.lastError = state.statusLine;
    }
    requestRender();
    refreshChat({ force: false }).catch(() => {});
    return r;
  }

  async function submitMoveInput(text) {
    const raw = String(text === undefined ? state.moveInput : text || '').trim();
    if (!raw) {
      state.statusLine = 'Move input empty — type e2e4 (files a-n, ranks 1-14).';
      requestRender();
      return { ok: false, error: 'move_not_specified', local: true, postsSent: 0 };
    }
    return doMove(raw);
  }

  async function submitPromotionNow(piece) {
    if (state.inputMode !== 'promo' || !state.pendingPromo) {
      return { ok: false, error: 'no_pending_promotion', local: true, postsSent: 0 };
    }
    const p = String(piece !== undefined ? piece : (state.promoInput || 'q')).trim().toLowerCase() || 'q';
    if (!['q', 'r', 'b', 'n'].includes(p)) {
      state.statusLine = `Invalid promotion "${p}" — choose q, r, b or n (0 POSTs).`;
      requestRender();
      return { ok: false, error: 'invalid_promotion', local: true, postsSent: 0 };
    }
    const { from, to } = state.pendingPromo;
    return doMove(from, to, p, { promotionConfirmed: true });
  }

  async function handleBoardEnter() {
    const g = currentGame();
    if (state.joinable && g && g.status === 'waiting') return joinNow();
    const curIdx = cursorIndex(state);
    const curSq = indexToSquare(curIdx);
    const view = currentGame();
    if (!view) {
      state.statusLine = 'No game loaded.';
      requestRender();
      return { ok: false, error: 'no_game' };
    }
    if (!isPlayableAt(view, curIdx)) {
      state.statusLine = `Square ${curSq} is unplayable on this map (blank).`;
      requestRender();
      return { ok: false, error: 'unplayable_square', local: true, postsSent: 0 };
    }
    if (!state.selected) {
      state.selected = curSq;
      const nTargets = getLegalNow(view).filter(m => m && Number(m.from) === curIdx).length;
      state.statusLine = `Selected ${curSq} (${nTargets} legal targets) — Enter target or type move.`;
      requestRender();
      return { ok: true, selected: curSq, targets: nTargets };
    }
    const selIdx = coordToIndex(state.selected);
    if (selIdx === curIdx) {
      state.selected = null;
      state.statusLine = `Deselected ${state.selected || curSq}.`;
      requestRender();
      return { ok: true, deselected: curSq };
    }
    const targets = getLegalNow(view).filter(m => m && Number(m.from) === Number(selIdx)).map(m => Number(m.to));
    if (!targets.includes(curIdx)) {
      const b = boardOf(view) || [];
      const occ = b[curIdx];
      const occC = occ ? cellColor(occ, view) : null;
      const seatC = view.seat !== undefined && view.seat !== null ? Number(view.seat) : null;
      if (occ && occC !== null && seatC !== null && occC === seatC) {
        state.selected = curSq;
        state.statusLine = `Switched selection to ${curSq} (${indexToSquare(selIdx)}->${curSq} not legal).`;
      } else {
        state.statusLine = `Illegal target ${indexToSquare(selIdx)}>${curSq} — pick a marked target (0 POSTs).`;
        state.lastError = 'illegal_target';
      }
      requestRender();
      return { ok: false, error: 'illegal_target', local: true, postsSent: 0 };
    }
    return doMove(selIdx, curIdx);
  }

  async function sendChatNow() {
    if (_closed) return { ok: false, error: 'screen_closed' };
    if (!supportsChat) {
      state.statusLine = 'Table chat is not supported by this handle.';
      requestRender();
      return { ok: false, error: 'chat_unsupported' };
    }
    const text = String(state.chatInput || '');
    const clean = text.trim();
    if (!clean || clean.length > MAX_CHAT_LEN) {
      state.statusLine = clean ? `Chat too long (${clean.length}/${MAX_CHAT_LEN}) — not sent (0 POSTs).` : 'Chat text empty — nothing sent (0 POSTs).';
      requestRender();
      return { ok: false, error: clean ? 'chat_text_too_long' : 'chat_text_empty', local: true, postsSent: 0 };
    }
    state.statusLine = 'Sending table chat...';
    requestRender();
    let r;
    try {
      r = await handle.sendChat(text, { gameId: state.gameId });
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) };
    }
    if (_closed) return r;
    if (r && r.ok) {
      const msgs = Array.isArray(r.messages) && r.messages.length ? r.messages : state.chat.messages;
      state.chat = { messages: msgs, canSend: r.canSend !== undefined ? Boolean(r.canSend) : state.chat.canSend, loaded: true, error: null, bound: state.chat.bound };
      state.chatInput = '';
      state.statusLine = `Chat sent (${text.length}/${MAX_CHAT_LEN} chars).`;
    } else {
      state.statusLine = `Chat not sent: ${(r && (r.message || r.error)) || 'error'}`;
      state.lastError = (r && r.error) || 'chat_send_failed';
    }
    requestRender();
    if (r && r.ok) await refreshChat({ force: true }).catch(() => ({}));
    return r;
  }

  async function refreshAll() {
    if (_closed) return { ok: false, error: 'screen_closed' };
    state.statusLine = 'Refreshing Chess-Multi position and chat...';
    requestRender();
    let r = { ok: false };
    try {
      if (typeof handle.getState === 'function') {
        r = await handle.getState({ gameId: state.gameId || handle.gameId });
      } else if (typeof handle.show === 'function') {
        r = await handle.show(state.gameId || handle.gameId);
      }
      if (r && r.ok && r.game) {
        applyGame(r.game);
        const g = currentGame() || {};
        state.statusLine = `Refreshed v${g.version ?? '?'} status=${g.status || '?'} turn=${g.state ? g.state.turn : '?'} legalNow=${getLegalNow(g).length}.`;
      } else {
        state.statusLine = `Refresh failed: ${(r && (r.error || r.message)) || 'error'}`;
      }
    } catch (e) {
      state.statusLine = 'Refresh error: ' + String((e && e.message) || e);
    }
    await refreshChat({ force: true }).catch(() => ({}));
    requestRender();
    return r;
  }

  async function open(gameIdOrOpts, maybeOpts) {
    if (_closed) return { ok: false, error: 'screen_closed' };
    const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? { ...gameIdOrOpts } : { ...(maybeOpts || {}) };
    const target = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || opts.gameId || state.gameId || handle.gameId;
    if (!target) {
      state.statusLine = 'No Chess-Multi game id — create or open from lobby (M).';
      requestRender();
      return { ok: false, error: 'no_game_id' };
    }
    state.gameId = target;
    if (opts.joinable !== undefined) state.joinable = Boolean(opts.joinable);
    let r;
    try {
      if (typeof handle.open === 'function') r = await handle.open(target, { connectPush: options.connectPush !== false, ...opts });
      else r = await handle.load(target, { connectPush: options.connectPush !== false, ...opts });
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) };
    }
    if (_closed) return r;
    applyGame((r && r.game) || (handle.store && handle.store.game));
    const g = currentGame();
    if (r && r.ok && g) {
      state.gameId = g.id || target;
      const boundTag = r.boundVerified || r.verified || r.bound ? 'bound (verified)' : 'unbound/poll';
      state.statusLine = g.status === 'waiting'
        ? `Waiting table ${boundTag} — status=waiting${state.joinable ? ' (Enter or J joins free table)' : ''}.`
        : `Loaded ${boundTag} v${g.version ?? '?'} | status=${g.status} | turn=${g.state ? g.state.turn : '?'} | legalNow=${getLegalNow(g).length}`;
      state.lastError = null;
    } else {
      state.statusLine = `Open failed: ${(r && (r.message || r.error)) || 'state_fetch_failed'}`;
      state.lastError = state.statusLine;
    }
    requestRender();
    await refreshChat({ force: true }).catch(() => ({}));
    return { ...(r || {}), ok: Boolean(r && r.ok && g), game: g || (r && r.game) || null };
  }

  async function joinNow(opts = {}) {
    const gid = state.gameId || handle.gameId;
    if (!gid || typeof handle.join !== 'function') return { ok: false, error: 'join_unavailable', postsSent: 0 };
    let r;
    try { r = await handle.join(gid, { confirmBuyIn: 0, ...opts }); }
    catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    if (_closed) return r;
    applyGame((r && r.game) || (handle.store && handle.store.game));
    const g = currentGame() || {};
    state.statusLine = r && r.ok
      ? `Joined free practice table -> status=${g.status} seat=${g.seat} v${g.version}.`
      : `Join failed: ${(r && (r.error || r.message)) || 'error'}`;
    requestRender();
    return r;
  }

  async function resignNow(opts = {}) {
    const gid = opts.gameId || state.gameId || handle.gameId;
    if (!gid || typeof handle.resign !== 'function') return { ok: false, error: 'resign_unavailable', postsSent: 0 };
    state.resignConfirm = false;
    state.busy = true;
    state.statusLine = 'Resigning...';
    requestRender();
    let r;
    try { r = await handle.resign({ ...opts, gameId: gid }); }
    catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    finally { state.busy = false; }
    if (_closed) return r;
    applyGame((r && r.game) || (handle.store && handle.store.game));
    const g = currentGame() || {};
    if (r && r.ok) {
      state.statusLine = g.status === 'finished'
        ? `Resign ok -> game finished (reason=${g.reason || (g.state && g.state.eliminated && g.state.eliminated.length ? 'elimination' : '-')}).`
        : `Resign accepted (your color eliminated); game still ${g.status || 'active'} — other players/bots remain.`;
      state.lastError = null;
    } else {
      state.statusLine = `Resign failed: ${(r && (r.error || r.message)) || 'error'}`;
      state.lastError = state.statusLine;
    }
    requestRender();
    return r;
  }

  async function cancelNow(opts = {}) {
    const gid = opts.gameId || state.gameId || handle.gameId;
    if (!gid || typeof handle.cancel !== 'function') return { ok: false, error: 'cancel_unavailable', postsSent: 0 };
    state.cancelConfirm = false;
    state.busy = true;
    state.statusLine = 'Cancelling waiting table...';
    requestRender();
    let r;
    try { r = await handle.cancel({ ...opts, gameId: gid }); }
    catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    finally { state.busy = false; }
    if (_closed) return r;
    applyGame((r && r.game) || (handle.store && handle.store.game));
    const g = currentGame() || {};
    if (r && r.ok) {
      state.statusLine = `Cancel ok -> status=${g.status || '?'} (reason=${g.reason || '-'}).`;
      state.lastError = null;
    } else {
      state.statusLine = `Cancel failed: ${(r && (r.error || r.message)) || 'error'}`;
      state.lastError = state.statusLine;
    }
    requestRender();
    return r;
  }

  async function cleanupCurrentGame(opts = {}) {
    if (_closed && !opts.allowWhenClosed) return { ok: false, error: 'screen_closed' };
    const gid = opts.gameId || state.gameId || handle.gameId;
    if (!gid) return { ok: false, error: 'no_game_id' };
    let r;
    try {
      if (typeof handle.cleanupGame === 'function') {
        r = await handle.cleanupGame({ ...opts, gameId: gid });
      } else {
        const fresh = typeof handle.getState === 'function' ? await handle.getState({ gameId: gid }) : { ok: false };
        const g = (fresh && fresh.game) || currentGame();
        if (g && g.status === 'finished') r = { ok: true, alreadyFinished: true, status: 'finished', game: g };
        else if (g && (g.status === 'waiting' || g.status === 'ready')) r = await cancelNow({ gameId: gid });
        else r = await resignNow({ gameId: gid });
      }
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) };
    }
    if (r && r.game) applyGame(r.game);
    const fg = (r && r.game) || currentGame();
    state.statusLine = `Cleanup: ok=${Boolean(r && r.ok)} status=${(fg && fg.status) || (r && r.status) || '?'}${r && r.actionTaken ? ' action=' + r.actionTaken : ''}${r && r.error ? ' err=' + r.error : ''}`;
    requestRender();
    return r;
  }

  async function close(opts = {}) {
    if (_closed) return;
    if (opts && opts.cleanupGame) {
      try { await cleanupCurrentGame({ timeoutMs: 8000 }); } catch (_) {}
    }
    _closed = true;
    state.closed = true;
    state.cleanupDone = true;
    if (_chatTimer) { clearInterval(_chatTimer); _chatTimer = null; }
    if (typeof unsubState === 'function') { try { unsubState(); } catch (_) {} unsubState = null; }
    if (handle && typeof handle.unbind === 'function') { try { handle.unbind(); } catch (_) {} }
    if (handle && typeof handle.unbindChat === 'function') { try { handle.unbindChat(); } catch (_) {} }
    if (handle && options.ownsHandle !== false && typeof handle.close === 'function') {
      try { await handle.close('chess_multi_screen_close'); } catch (_) {}
    }
  }

  async function leaveToLobby(opts = {}) {
    if (state.cleanupOnExit || opts.cleanupGame) {
      try { await cleanupCurrentGame(opts); } catch (_) {}
    }
    await close();
    if (ctx && typeof ctx.goLobby === 'function') await ctx.goLobby({ quiet: true, forceRefresh: true });
    else if (ctx && typeof ctx.closeGame === 'function') await ctx.closeGame();
  }

  function leaveWithCleanup(opts = {}) {
    return leaveToLobby({ ...opts, cleanupGame: true });
  }

  function startChatTimer() {
    if (_chatTimer || options.chatPollMs === 0 || !supportsChat) return;
    const ms = Math.max(8000, Number(options.chatPollMs) || 15000);
    _chatTimer = setInterval(() => {
      if (!_closed && state.inputMode !== 'chat') refreshChat({ force: false }).catch(() => {});
    }, ms);
    if (typeof _chatTimer.unref === 'function') _chatTimer.unref();
  }

  if (typeof handle.onState === 'function') {
    unsubState = handle.onState(() => {
      if (_closed) return;
      if (handle.store && handle.store.game) applyGame(handle.store.game);
      requestRender();
      refreshChat({ force: false }).catch(() => {});
    });
  } else if (handle.client && typeof handle.client.on === 'function') {
    const listener = () => {
      if (_closed) return;
      if (handle.client.store && handle.client.store.game) applyGame(handle.client.store.game);
      requestRender();
    };
    handle.client.on('state', listener);
    const prevUnsub = unsubState;
    unsubState = () => {
      if (prevUnsub) prevUnsub();
      try { handle.client.removeListener('state', listener); } catch (_) {}
    };
  }

  function moveCursor(dx, dy) {
    const c = state.cursor && typeof state.cursor === 'object' && state.cursor.x !== undefined
      ? { x: Number(state.cursor.x) || 0, y: Number(state.cursor.y) || 0 }
      : (indexToCoord(cursorIndex(state)) || { x: 4, y: 12 });
    const nx = Math.max(0, Math.min(BOARD_SIZE - 1, c.x + dx));
    const ny = Math.max(0, Math.min(BOARD_SIZE - 1, c.y + dy));
    state.cursor = { x: nx, y: ny };
    requestRender();
  }

  function cancelActiveInput() {
    state.inputMode = 'none';
    state.moveInput = '';
    state.promoInput = '';
    state.pendingPromo = null;
    state.statusLine = 'Input cancelled (0 POSTs).';
    requestRender();
  }

  async function handleKey(ev = {}) {
    if (_closed || !ev) return undefined;
    const name = ev.name || ev.key || (ev.type === 'key' ? '' : ev.type) || '';
    const key = (ev.type === 'key' || ev.type === 'char' || !ev.type) ? name : (ev.name || ev.key || name);

    if (ev.type === 'paste') {
      const txt = String(ev.text || '').replace(/[\u0000-\u001f\u007f]/g, ' ');
      if (state.inputMode === 'move') state.moveInput = (state.moveInput + txt).slice(0, 20);
      else if (state.inputMode === 'chat') state.chatInput = (state.chatInput + txt).replace(/\s+/g, ' ').slice(0, 200);
      else if (/^[a-n][1-9][0-4]?[-\s]?[a-n]/i.test(txt.trim())) {
        state.inputMode = 'move';
        state.moveInput = txt.trim().slice(0, 20);
      }
      requestRender();
      return undefined;
    }

    if (state.resignConfirm) {
      if (key === 'esc' || (key === 'char' && (ev.ch === 'n' || ev.ch === 'N'))) {
        state.resignConfirm = false;
        state.statusLine = 'Resign cancelled — 0 POSTs sent.';
        requestRender();
        return undefined;
      }
      if (key === 'char' && (ev.ch === 'y' || ev.ch === 'Y')) { await resignNow(); return undefined; }
      return undefined;
    }
    if (state.cancelConfirm) {
      if (key === 'esc' || (key === 'char' && (ev.ch === 'n' || ev.ch === 'N'))) {
        state.cancelConfirm = false;
        state.statusLine = 'Cancel aborted — 0 POSTs sent.';
        requestRender();
        return undefined;
      }
      if (key === 'char' && (ev.ch === 'y' || ev.ch === 'Y')) { await cancelNow(); return undefined; }
      return undefined;
    }

    if (key === 'esc') {
      if (state.inputMode !== 'none') cancelActiveInput();
      else await leaveToLobby();
      return undefined;
    }

    if (state.inputMode === 'move') {
      if (key === 'enter') { await submitMoveInput(state.moveInput); return undefined; }
      if (key === 'backspace') { state.moveInput = Array.from(state.moveInput).slice(0, -1).join(''); requestRender(); return undefined; }
      if (key === 'char' && ev.ch) {
        state.moveInput = (state.moveInput + String(ev.ch).replace(/[\u0000-\u001f\u007f]/g, '')).slice(0, 20);
        requestRender();
      }
      return undefined;
    }

    if (state.inputMode === 'promo') {
      if (key === 'enter') { await submitPromotionNow(state.promoInput || 'q'); return undefined; }
      if (key === 'backspace') { state.promoInput = ''; requestRender(); return undefined; }
      if (key === 'char' && ev.ch && /^[qrbn]$/i.test(ev.ch)) {
        state.promoInput = ev.ch.toLowerCase();
        requestRender();
      }
      return undefined;
    }

    if (state.inputMode === 'chat') {
      if (key === 'enter') { await sendChatNow(); return undefined; }
      if (key === 'backspace') { state.chatInput = Array.from(state.chatInput).slice(0, -1).join(''); requestRender(); return undefined; }
      if (key === 'char' && ev.ch) {
        state.chatInput = (state.chatInput + String(ev.ch).replace(/[\u0000-\u001f\u007f]/g, '')).slice(0, 200);
        requestRender();
      }
      return undefined;
    }

    if (key === 'up') { moveCursor(0, -1); return undefined; }
    if (key === 'down') { moveCursor(0, 1); return undefined; }
    if (key === 'left') { moveCursor(-1, 0); return undefined; }
    if (key === 'right') { moveCursor(1, 0); return undefined; }
    if (key === 'enter') { await handleBoardEnter(); return undefined; }
    if (key === 'tab') {
      if (supportsChat) { state.inputMode = 'chat'; state.chatInput = ''; state.statusLine = ''; requestRender(); }
      return undefined;
    }
    if (key === 'backspace') {
      if (state.selected) { state.selected = null; state.statusLine = 'Selection cleared.'; requestRender(); }
      return undefined;
    }

    if (key === 'char' && ev.ch) {
      const c = ev.ch;

      if (/^[a-n]$/i.test(c)) {
        state.inputMode = 'move';
        state.moveInput = c.toLowerCase();
        state.statusLine = '';
        requestRender();
        return undefined;
      }
      if (c === ':') { state.inputMode = 'move'; state.moveInput = ''; state.statusLine = ''; requestRender(); return undefined; }
      if (c === '/') {
        if (supportsChat) { state.inputMode = 'chat'; state.chatInput = ''; requestRender(); }
        return undefined;
      }
      if (c === 'r' || c === 'u') { await refreshAll(); return undefined; }
      if (c === 'R') {
        const g = currentGame();
        if (!g || g.status !== 'active') { state.statusLine = `Resign only in active games (status=${g ? g.status : 'none'}).`; requestRender(); return undefined; }
        state.resignConfirm = true;
        state.statusLine = 'RESIGN? y confirm / n or Esc cancel (0 POSTs)';
        requestRender();
        return undefined;
      }
      if (c === 'X') {
        const g = currentGame();
        if (!g || g.status !== 'waiting') { state.statusLine = `Cancel only in waiting games (status=${g ? g.status : 'none'}).`; requestRender(); return undefined; }
        state.cancelConfirm = true;
        state.statusLine = 'CANCEL waiting table? y confirm / n or Esc cancel (0 POSTs)';
        requestRender();
        return undefined;
      }
      if (c === 'x') {
        if (state.selected) { state.selected = null; state.statusLine = 'Selection cleared.'; requestRender(); }
        return undefined;
      }
      if (c === 't') { if (ctx && ctx.cycleTheme) ctx.cycleTheme(); return undefined; }
      if (c === '?') { if (ctx && ctx.showHelp) ctx.showHelp('chess-multi'); return undefined; }
      if (c === 'q') { if (ctx && ctx.quitKeepSession) ctx.quitKeepSession(); return undefined; }
    }
    return undefined;
  }

  return {
    id: 'chess-multi',
    state,
    handle,
    client: handle.client || null,
    render,
    open,
    isEditing: () => !_closed && (state.inputMode !== 'none' || state.resignConfirm || state.cancelConfirm),
    cursorSquare: () => cursorSquare(state),
    legalNow: (view) => getLegalNow(view),
    move: doMove,
    submitMoveInput,
    submitPromotion: submitPromotionNow,
    choosePromotion: submitPromotionNow,
    sendChat: sendChatNow,
    refreshChat,
    refreshAll,
    join: joinNow,
    resign: resignNow,
    cancel: cancelNow,
    cleanupGame: cleanupCurrentGame,
    cleanupCurrentGame,
    leaveToLobby,
    leaveWithCleanup,
    onEnter(params = {}) {
      if (params.joinable !== undefined) state.joinable = Boolean(params.joinable);
      if (params.gameId) state.gameId = params.gameId;
      state.closed = false;
      startChatTimer();
      if (params.skipOpen) {
        applyGame(handle.store && handle.store.game);
        requestRender();
        refreshChat({ force: true }).catch(() => {});
        return Promise.resolve({ ok: true, game: currentGame() });
      }
      if (state.gameId) return open(state.gameId, { joinable: state.joinable });
      state.statusLine = 'No game id — create or open a Chess-Multi game from lobby (M).';
      requestRender();
      return Promise.resolve({ ok: false, error: 'no_game_id' });
    },
    onResume() {
      refreshChat({ force: true }).catch(() => {});
      requestRender();
    },
    onLeave() {},
    close,
    handleKey,
  };
}

module.exports = {
  renderChessMulti,
  createChessMultiScreen,
  pieceGlyph,
  asciiLetter,
  pieceTypeCode,
  isPlayableAt,
  playableMapOf,
  cellColor,
  gameColors,
  playerForColor,
  isEliminated,
  eliminatedColors,
  colorLabelText,
  cursorIndex,
  cursorSquare,
  selectedIndex,
  selectedSquare,
  fullCellAt,
  compactCellAt,
  renderCell3,
  renderCell2,
  COLOR_ANSI,
  COLOR_NAMES,
  FILES,
  BOARD_SIZE,
  BOARD_CELLS,
  MAX_CHAT_LEN,
};
