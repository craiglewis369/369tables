'use strict';

const { cleanText, truncateVisible, padVisible, borderBox, visibleWidth } = require('../ansi.cjs');
const { resolveRenderOpts, leftRight, composeScreenGrid } = require('./common.cjs');
const {
  DEFAULT_ARMY,
  isLake,
  homeIndices,
  coordName,
  coordToIndex,
  normalizeSquareIndex,
  parseCoordinateMove,
  legalFromView,
  isCombatTarget,
} = require('../../stratego-core.cjs');

const MAX_CHAT = 120;

const RANK_LETTER = Object.freeze({
  '10': 'M',
  '9': 'G',
  '8': 'C',
  '7': 'J',
  '6': 'P',
  '5': 'L',
  '4': 'S',
  '3': 'N',
  '2': 'T',
  '1': 'Y',
  'B': 'B',
  'F': 'F',
});

const TYPE_GLYPH_UNICODE = Object.freeze({
  '10': '♛',
  '9': '♜',
  '8': '◆',
  '7': '▲',
  '6': '●',
  '5': '■',
  '4': '▪',
  '3': '◉',
  '2': '○',
  '1': '•',
  'B': '✖',
  'F': '⚑',
});

function rankLetter(t) {
  if (t === null || t === undefined) return '?';
  return RANK_LETTER[String(t)] || '?';
}

function pieceGlyph(t, ascii = false) {
  if (t === null || t === undefined) return '?';
  const key = String(t);
  if (ascii) return RANK_LETTER[key] || '?';
  return TYPE_GLYPH_UNICODE[key] || RANK_LETTER[key] || '?';
}

function lakeGlyph(ascii = false) {
  return ascii ? '~' : '≈';
}

function cellIsOwn(cell, seat) {
  if (!cell || typeof cell !== 'object') return false;
  const s = Number(seat);
  return Number.isFinite(s) && s >= 0 && Number(cell.c) === s;
}

function cellHiddenInfo(cell, seat) {
  if (!cell || typeof cell !== 'object') return false;
  if (cellIsOwn(cell, seat)) return cell.t === null || cell.t === undefined;
  return cell.t === null || cell.t === undefined || cell.revealed === false;
}

function cellDisplayType(cell, seat) {
  if (!cell || typeof cell !== 'object') return null;
  if (cellHiddenInfo(cell, seat)) return null;
  if (cell.t === null || cell.t === undefined) return null;
  return String(cell.t);
}

function viewFromState(state = {}) {
  if (state.game && typeof state.game === 'object') return state.game;
  if (state.view && typeof state.view === 'object') return state.view;
  if (Array.isArray(state.board)) return state;
  return null;
}

function countPieces(g) {
  const out = { own: 0, enemy: 0, empty: 0, lakes: 0 };
  const seat = g && g.seat !== undefined ? Number(g.seat) : -1;
  const board = g && Array.isArray(g.board) ? g.board : [];
  for (let i = 0; i < 100; i++) {
    if (isLake(i)) { out.lakes += 1; continue; }
    const c = board[i];
    if (!c) { out.empty += 1; continue; }
    if (seat >= 0 && Number(c.c) === seat) out.own += 1;
    else out.enemy += 1;
  }
  return out;
}

function normalizeCursorIndex(cursor, fallback = 60) {
  if (typeof cursor === 'number' && Number.isInteger(cursor) && cursor >= 0 && cursor < 100) return cursor;
  if (typeof cursor === 'string') {
    const n = normalizeSquareIndex(cursor);
    if (n !== null) return n;
  }
  if (cursor && typeof cursor === 'object') {
    if (Number.isInteger(cursor.x) && Number.isInteger(cursor.y) && cursor.x >= 0 && cursor.x < 10 && cursor.y >= 0 && cursor.y < 10) {
      return cursor.y * 10 + cursor.x;
    }
    if (Number.isInteger(cursor.dr) && Number.isInteger(cursor.dc)) {
      const y = Math.max(0, Math.min(9, cursor.dr));
      const x = Math.max(0, Math.min(9, cursor.dc));
      return y * 10 + x;
    }
  }
  return fallback;
}

function selectedIndexOf(state = {}) {
  if (state.selected === null || state.selected === undefined || state.selected === '') return null;
  const n = normalizeSquareIndex(state.selected);
  return n === null ? null : n;
}

function parseMoveInput(input) {
  if (input && typeof input === 'object') {
    const f = normalizeSquareIndex(input.from);
    const t = normalizeSquareIndex(input.to);
    if (f === null || t === null) return { ok: false, error: 'invalid_square' };
    return { ok: true, from: f, to: t, fromCoord: coordName(f), toCoord: coordName(t) };
  }
  const s = String(input === undefined || input === null ? '' : input).trim();
  if (!s) return { ok: false, error: 'empty_move_input' };
  if (/^first$/i.test(s)) return { ok: true, first: true };
  const pc = parseCoordinateMove(s);
  if (pc.ok) return pc;
  const mIdx = /^(\d{1,2})\s*(?:,|>|-|\/|\s+)\s*(\d{1,2})$/.exec(s);
  if (mIdx) {
    const f = Number(mIdx[1]), t = Number(mIdx[2]);
    if (f >= 0 && f < 100 && t >= 0 && t < 100) {
      return { ok: true, from: f, to: t, fromCoord: coordName(f), toCoord: coordName(t) };
    }
    return { ok: false, error: 'square_out_of_range' };
  }
  if (/^\d{4}$/.test(s)) {
    const f = Number(s.slice(0, 2)), t = Number(s.slice(2, 4));
    if (f < 100 && t < 100) return { ok: true, from: f, to: t, fromCoord: coordName(f), toCoord: coordName(t) };
  }
  return { ok: false, error: 'invalid_move_notation' };
}

function buildDeploymentRows(seatNum, army, flipped = false) {
  const seat = seatNum === 1 ? 1 : 0;
  const list = Array.isArray(army) && army.length === 40 ? army : DEFAULT_ARMY;
  const home = homeIndices(seat);
  const posBySquare = new Map();
  home.forEach((sq, n) => posBySquare.set(sq, n));
  const backY = seat === 1 ? 0 : 9;
  const roleForDist = d => (d === 0 ? 'Back' : d === 1 ? '2nd' : d === 2 ? '3rd' : 'Front');
  const byY = new Map();
  for (let n = 0; n < 40; n++) {
    const sq = home[n];
    const y = Math.floor(sq / 10);
    if (!byY.has(y)) byY.set(y, []);
    byY.get(y).push(n);
  }
  const ys = Array.from(byY.keys()).sort((a, b) => {
    const da = flipped ? (9 - a) : a;
    const db = flipped ? (9 - b) : b;
    return da - db;
  });
  return ys.map(y => {
    const role = roleForDist(Math.abs(y - backY));
    const cells = [];
    for (let dc = 0; dc < 10; dc++) {
      const x = flipped ? (9 - dc) : dc;
      const sq = y * 10 + x;
      const armyIdx = posBySquare.get(sq);
      const type = armyIdx !== undefined ? String(list[armyIdx]) : null;
      cells.push({ sq, x, y, dc, armyIdx, type });
    }
    const labelRank = String(10 - y);
    return { y, role, rank: labelRank, firstCoord: coordName(cells[0].sq), lastCoord: coordName(cells[cells.length - 1].sq), cells };
  });
}

function flagSquareInfo(seatNum, army) {
  const home = homeIndices(seatNum === 1 ? 1 : 0);
  const list = Array.isArray(army) ? army : DEFAULT_ARMY;
  const fi = list.indexOf('F');
  const idx = fi >= 0 ? home[fi] : null;
  return { index: idx, coord: idx !== null ? coordName(idx) : null, armyIndex: fi };
}

function fileLettersRow(dcCount, innerW, cellWidth, firstCellOffset, flipped, ascii, p, colsCharOverride) {
  const colsLetters = 'ABCDEFGHIJ'.split('');
  const arr = new Array(innerW).fill(' ');
  for (let dc = 0; dc < dcCount; dc++) {
    const pos = firstCellOffset + dc * cellWidth + colsCharOverride;
    if (pos >= 0 && pos < innerW) arr[pos] = colsLetters[flipped ? (9 - dc) : dc];
  }
  const plain = arr.join('').replace(/\s+$/, '');
  const padded = padVisible(arr.join(''), innerW);
  return p && p.muted && !p.noColor ? p.muted(padded) : padded;
}

function cell5(l, ch, r) {
  return `${l} ${ch} ${r}`;
}

function chatMessagesOf(state) {
  const c = state && state.chat;
  if (Array.isArray(c)) return c;
  if (c && Array.isArray(c.messages)) return c.messages;
  return [];
}

function chatCanSend(state) {
  const c = state && state.chat;
  if (c && !Array.isArray(c) && typeof c.canSend === 'boolean') return c.canSend;
  return false;
}

function chatLineSafe(m, innerW) {
  let raw;
  if (!m || typeof m !== 'object') raw = cleanText(m);
  else {
    const who = cleanText(m.name || m.username || m.senderName || m.displayName || '?');
    const text = cleanText(m.text !== undefined ? m.text : (m.body !== undefined ? m.body : m.message));
    raw = (who && who !== '?' ? who + ': ' : '') + text;
  }
  return truncateVisible(raw, Math.max(4, innerW));
}

function chatBoxInner(state, innerW, innerH) {
  const msgs = chatMessagesOf(state);
  const canSend = chatCanSend(state);
  const err = (state.chat && !Array.isArray(state.chat) && state.chat.error) || state.chatError || null;
  if (innerH <= 0) return [];
  if (innerH === 1) {
    if (state.inputMode === 'chat') return [truncateVisible(`> ${state.chatInput || ''}_ (${String(state.chatInput || '').length}/120)`, innerW)];
    return [truncateVisible(`Chat(${msgs.length}) ${canSend ? 'canSend' : 'noSend'} [c]`, innerW)];
  }
  const availMsgs = Math.max(1, innerH - 2);
  const tail = msgs.slice(-availMsgs).map(m => chatLineSafe(m, innerW));
  while (tail.length < availMsgs) tail.unshift('');
  const rows = tail;
  const errTag = err ? ' err:' + cleanText(err).slice(0, 10) : '';
  rows.push(truncateVisible(`canSend=${canSend} n=${msgs.length}${errTag}`, innerW));
  if (state.inputMode === 'chat') {
    const len = String(state.chatInput || '').length;
    rows.push(truncateVisible(`> ${state.chatInput || ''}_ (${len}/120)`, innerW));
  } else {
    rows.push(truncateVisible('[Tab/c] chat (120 max)', innerW));
  }
  return rows.slice(0, innerH);
}

function turnSummary(g) {
  if (!g) return '?';
  const t = g.turn !== undefined && g.turn !== null ? String(g.turn) : '?';
  const mine = Number(g.seat) >= 0 && Number(g.turn) === Number(g.seat);
  return `${t}${mine ? '(you)' : ''}`;
}

function drawOfferSummary(g) {
  if (!g || g.drawOffer === null || g.drawOffer === undefined) return '-';
  const mine = Number(g.seat) >= 0 && Number(g.drawOffer) === Number(g.seat);
  const toMe = Number(g.seat) >= 0 && Number(g.drawOffer) === (1 - Number(g.seat));
  return mine ? `${g.drawOffer}(by you)` : (toMe ? `${g.drawOffer}(TO YOU!)` : String(g.drawOffer));
}

function lastTurnSummary(g, ascii) {
  if (!g || !g.lastTurn || typeof g.lastTurn !== 'object') return '-';
  const lt = g.lastTurn;
  const f = coordName(Number(lt.from)) || String(lt.from);
  const t = coordName(Number(lt.to)) || String(lt.to);
  const res = lt.result === null || lt.result === undefined ? 'quiet' : (lt.result === 1 ? 'atkWin' : (lt.result === -1 ? 'defHold' : (lt.result === 0 ? 'bothFall' : String(lt.result))));
  return `${f}${ascii ? '->' : '→'}${t} ${res}`;
}

function defaultCursorFor(g) {
  const legal = legalFromView(g);
  if (legal.length && Number.isInteger(Number(legal[0].from))) return Number(legal[0].from);
  const seat = Number(g && g.seat);
  if (seat >= 0 && Array.isArray(g.board)) {
    const home = homeIndices(seat === 1 ? 1 : 0);
    for (const sq of home) {
      if (g.board[sq] && Number(g.board[sq].c) === seat) return sq;
    }
  }
  return seat === 1 ? 30 : 60;
}

function targetMapFor(g, selIdx) {
  const map = new Map();
  if (selIdx === null) return map;
  const legal = legalFromView(g);
  for (const m of legal) {
    if (!m || Number(m.from) !== selIdx) continue;
    const to = Number(m.to);
    if (!Number.isInteger(to) || to < 0 || to >= 100) continue;
    map.set(to, { attack: isCombatTarget(g, to) });
  }
  return map;
}

function boardCellVisual(g, idx, seat, ascii) {
  if (isLake(idx)) return { kind: 'lake', glyph: lakeGlyph(ascii), sub: ' ', type: null };
  const board = g && Array.isArray(g.board) ? g.board : [];
  const cell = board[idx] || null;
  if (!cell) {
    const dark = (Math.floor(idx / 10) + (idx % 10)) % 2 === 1;
    return { kind: 'empty', glyph: dark ? '.' : ' ', sub: ' ', type: null };
  }
  const t = cellDisplayType(cell, seat);
  if (t === null) return { kind: 'hidden', glyph: '?', sub: ' ', type: null };
  const own = cellIsOwn(cell, seat);
  return { kind: own ? 'own' : 'revealedEnemy', glyph: pieceGlyph(t, ascii), sub: rankLetter(t), type: t };
}

function renderSetupFullExact(state, g, o, curIdx, mainH) {
  const { cols, rows, ascii, p } = o;
  const seatNum = g && Number(g.seat) === 1 ? 1 : 0;
  const army = Array.isArray(state.presetArmy) && state.presetArmy.length === 40 ? state.presetArmy : DEFAULT_ARMY;
  const flipped = Boolean(state.flipped);
  const rowsDep = buildDeploymentRows(seatNum, army, flipped);
  const leftW = 58;
  const rightW = Math.max(13, cols - leftW - 1);
  const innerW = leftW - 2;
  const fileRow = fileLettersRow(10, innerW, 5, 3, flipped, ascii, p, 2);

  const depInner = [fileRow];
  for (const row of rowsDep) {
    const gCells = [], sCells = [];
    for (const c of row.cells) {
      const glyph = pieceGlyph(c.type, ascii);
      const sub = rankLetter(c.type);
      const isCur = curIdx === c.sq;
      const gRaw = isCur ? cell5('[', glyph, ']') : cell5(' ', glyph, ' ');
      const sRaw = isCur ? cell5('[', sub, ']') : cell5(' ', sub, ' ');
      const isSpecial = c.type === 'F' || c.type === 'B';
      const style = s => (p.noColor ? s : (isSpecial ? p.accent(s) : (p.title ? p.title(s) : s)));
      gCells.push(style(gRaw));
      sCells.push(style(sRaw));
    }
    const rl = String(row.rank).padStart(2, ' ');
    depInner.push(`${rl} ${gCells.join('')} ${rl}`);
    depInner.push(`${rl} ${sCells.join('')} ${rl}`);
  }
  const depBoxH = Math.min(mainH, 11);
  const leftAll = borderBox(depInner.slice(0, Math.max(0, depBoxH - 2)), leftW, depBoxH, { title: flipped ? 'Own deployment (flipped)' : 'Own home deployment (preset)', ascii, p });

  const leftExtra = mainH - depBoxH;
  if (leftExtra >= 3) {
    const fInfo = flagSquareInfo(seatNum, army);
    const iw = leftW - 2;
    const pRows = [];
    pRows.push(truncateVisible(`Preset DEFAULT_ARMY (40 pcs) | Flag at ${fInfo.coord} (idx ${fInfo.index})`, iw));
    const backFirst = rowsDep.slice().sort((a, b) => Math.abs(a.y - (seatNum === 1 ? 0 : 9)) - Math.abs(b.y - (seatNum === 1 ? 0 : 9)));
    for (const r of backFirst) {
      const types = r.cells.map(c => String(c.type || '?')).join(' ');
      pRows.push(truncateVisible(`${r.role} r${r.rank} (${r.firstCoord}-${r.lastCoord}): ${types}`, iw));
    }
    pRows.push('Manual placement: NOT implemented');
    pRows.push('Preset convenience only (not a web fixed preset,');
    pRows.push('NOT an auto-win claim). [u] autoSetupAndReady');
    const infoBox = borderBox(pRows.slice(0, leftExtra - 2), leftW, leftExtra, { title: 'Preset / Setup disclosure', ascii, p });
    leftAll.push(...infoBox);
  }
  while (leftAll.length < mainH) leftAll.push(' '.repeat(leftW));
  const leftTrim = leftAll.slice(0, mainH);

  const players = g && Array.isArray(g.players) ? g.players : [];
  const me = players[seatNum] || {};
  const opp = players[1 - seatNum] || {};
  const meReady = Boolean(me && me.ready);
  const oppReady = Boolean(opp && opp.ready);
  const status = String((g && g.status) || (state.gameId ? 'loading' : 'none'));
  const iRows = [];
  iRows.push(truncateVisible(`Status: ${status} v${g && g.version !== undefined ? g.version : '?'}`, rightW - 2));
  iRows.push(truncateVisible(`You ready:${meReady ? 'YES' : 'no'} Opp:${oppReady ? 'YES' : 'no'}${opp.isBot ? '(bot)' : ''}`, rightW - 2));
  iRows.push(truncateVisible(`You: ${cleanText(me.name || '?')}`, rightW - 2));
  iRows.push(truncateVisible(`Opp: ${cleanText(opp.name || '?')}`, rightW - 2));
  iRows.push(truncateVisible(`buyIn=${g && g.buyIn !== undefined ? g.buyIn : 0} prac=${g && g.practice !== undefined ? g.practice : '-'}`, rightW - 2));
  iRows.push(truncateVisible('Letters: M G C J P L S N T Y B F', rightW - 2));
  iRows.push(truncateVisible('M10 G9 C8 J7 P6 L5 S4 N3 T2 Y1', rightW - 2));
  iRows.push(truncateVisible('B=Bomb F=Flag ?=hidden foe', rightW - 2));
  const safeInfoH = Math.max(3, Math.min(10, mainH - 3));
  const infoBox = borderBox(iRows.slice(0, safeInfoH - 2), rightW, safeInfoH, { title: 'Setup status', ascii, p });
  const chatH = Math.max(2, mainH - safeInfoH);
  const rightAll = infoBox.concat(borderBox(chatBoxInner(state, rightW - 2, chatH - 2), rightW, chatH, { title: `Chat (${chatMessagesOf(state).length})`, ascii, p })).slice(0, mainH);
  while (rightAll.length < mainH) rightAll.push(' '.repeat(rightW));

  const lines = [leftRight(p.title(ascii ? '369 TABLES > Stratego Setup' : '369 TABLES ▸ Stratego Setup'), p.accent(`[${p.theme}]`), cols)];
  for (let i = 0; i < mainH; i++) {
    lines.push(padVisible(leftTrim[i] || '', leftW) + ' ' + padVisible(rightAll[i] || '', rightW));
  }

  if (state.inputMode === 'move') lines.push(truncateVisible(`Move: ${cleanText(state.moveInput || '')}_  (Enter: move | Esc: cancel input)`, cols));
  else if (state.inputMode === 'chat') lines.push(truncateVisible(`Chat: ${cleanText(state.chatInput || '')}_  (${String(state.chatInput || '').length}/120 | Enter: send | Esc: unfocus)`, cols));
  else lines.push(truncateVisible(`Status: ${cleanText(state.statusLine || '') || 'Setup: press u for preset autoSetupAndReady.'}`, cols));
  lines.push(truncateVisible('u:autoSetup Enter:ready Tab/c:chat r:ref v:flip Esc:lobby q:quit', cols));
  return composeScreenGrid(lines, cols, rows, ascii);
}

function renderSetupCompact(state, g, o, curIdx) {
  const { cols, rows, ascii, p } = o;
  const seatNum = g && Number(g.seat) === 1 ? 1 : 0;
  const army = Array.isArray(state.presetArmy) && state.presetArmy.length === 40 ? state.presetArmy : DEFAULT_ARMY;
  const rowsDep = buildDeploymentRows(seatNum, army, Boolean(state.flipped));

  const header = leftRight(p.title(ascii ? '369 TABLES > Stratego Setup' : '369 TABLES ▸ Stratego Setup'), p.accent(`[${p.theme}]`), cols);
  const players = g && Array.isArray(g.players) ? g.players : [];
  const me = players[seatNum] || {};
  const opp = players[1 - seatNum] || {};
  const status = String((g && g.status) || 'setup');
  const summary = truncateVisible(`St:${status} YouRdy:${me.ready ? 'Y' : 'n'} OppRdy:${opp.ready ? 'Y' : 'n'} v${g && g.version !== undefined ? g.version : '?'}`, cols);

  const topLines = [header, summary];
  for (const row of rowsDep) {
    const c3 = row.cells.map(c => {
      const raw = compactCell3(pieceGlyph(c.type, ascii), c.sq === curIdx, false, false, false);
      return c.sq === curIdx && !p.noColor ? p.sel(raw) : raw;
    });
    const rl = String(row.rank).padStart(2, ' ');
    topLines.push(truncateVisible(`${rl} ${c3.join('')} ${row.role}`, cols));
  }
  topLines.push(truncateVisible(fileLettersRow(10, 32, 3, 0, Boolean(state.flipped), ascii, null, 1), cols));

  const tail = compactFooterAndChat(state, g, o, topLines, { setupHint: true });
  return composeScreenGrid(topLines.concat(tail).slice(0, rows), cols, rows, ascii);
}

function compactCell3(ch, isCur, isSel, target, attack) {
  const c = String(ch || ' ').slice(0, 1) || ' ';
  if (isCur) return `[${c}]`;
  if (target) return attack ? `*${c}*` : `(${c})`;
  if (isSel) return `<${c}>`;
  return ` ${c} `;
}

function compactFooterAndChat(state, g, o, topLines, { setupHint = false } = {}) {
  const { cols, rows, ascii } = o;
  const topCount = topLines.length;
  const avail = Math.max(0, rows - topCount);
  if (avail === 0) return [];
  const out = [];

  const midBudget = avail > 3 ? avail - 3 : 0;
  if (midBudget > 0) {
    const msgs = chatMessagesOf(state);
    const tail = msgs.slice(-Math.max(0, midBudget - 1)).map(m => chatLineSafe(m, cols));
    const chatHead = setupHint
      ? `Preset DEFAULT_ARMY | manual placement n/a | u:autoSetup`
      : `Legal:${legalFromView(g).length} Own:${countPieces(g).own} Opp:${countPieces(g).enemy} | Chat(${msgs.length})`;
    out.push(truncateVisible(chatHead, cols));
    while (out.length < midBudget) {
      if (tail.length) out.push(truncateVisible(tail.shift(), cols));
      else out.push(truncateVisible(`canSend=${chatCanSend(state)} [c]chat(120)`, cols));
    }
  }

  const footerCount = avail > 3 ? 3 : avail;
  const footer = [];
  if (state.inputMode === 'move') footer.push(truncateVisible(`Move: ${cleanText(state.moveInput || '')}_ (${String(state.moveInput || '').length} | Enter:go Esc:cancel)`, cols));
  else if (state.inputMode === 'chat') footer.push(truncateVisible(`Chat: ${cleanText(state.chatInput || '')}_ (${String(state.chatInput || '').length}/120)`, cols));
  else if (state.resignConfirm) footer.push(truncateVisible('RESIGN? [y] confirm resign  [n/Esc] cancel (0 POSTs)', cols));
  else footer.push(truncateVisible(`Status: ${cleanText(state.statusLine || '')}`, cols));

  if (setupHint) {
    footer.push(truncateVisible('u=autoSetupAndReady preset (manual place not implemented)', cols));
  } else {
    const selIdx = selectedIndexOf(state);
    const tm = targetMapFor(g, selIdx);
    let tInfo = `Legal:${legalFromView(g).length}`;
    if (selIdx !== null) tInfo = `Sel:${coordName(selIdx)} targets:${tm.size}`;
    const dr = drawOfferSummary(g);
    footer.push(truncateVisible(`${tInfo} Draw:${dr}${Number(g && g.drawOffer) === (1 - Number(g && g.seat)) && Number(g && g.seat) >= 0 ? ' [d]accept [x]decl' : ''} Cur:${coordName(normalizeCursorIndex(state.cursor, 60))}`, cols));
  }
  footer.push(truncateVisible(setupHint
    ? 'u:autoSetup c:chat Esc:lobby q:quit r:refresh'
    : 'Arrows Enter u:auto d:draw x:decl R:res m:move c:chat Esc:lobby', cols));

  const midAllowed = Math.max(0, rows - topCount - footer.length);
  const midKept = out.slice(0, midAllowed);
  return midKept.concat(footer);
}

function renderActiveFull(state, g, o, curIdx, selIdx) {
  const { cols, rows, ascii, p } = o;
  const flipped = Boolean(state.flipped);
  const seat = g && g.seat !== undefined ? Number(g.seat) : -1;
  const legal = legalFromView(g);
  const tMap = targetMapFor(g, selIdx);

  const mainH = Math.max(10, rows - 1);
  const leftW = 58;
  const rightW = Math.max(10, cols - leftW - 1);
  const innerW = leftW - 2;
  const fileRow = fileLettersRow(10, innerW, 5, 3, flipped, ascii, p, 2);

  const boardInner = [fileRow];
  for (let dr = 0; dr < 10; dr++) {
    const br = flipped ? (9 - dr) : dr;
    const rl = String(10 - br).padStart(2, ' ');
    const gCells = [], sCells = [];
    for (let dc = 0; dc < 10; dc++) {
      const bc = flipped ? (9 - dc) : dc;
      const idx = br * 10 + bc;
      const vis = boardCellVisual(g, idx, seat, ascii);
      const glyph = vis.glyph, sub = vis.sub;
      const isCur = idx === curIdx;
      const isSel = selIdx !== null && idx === selIdx;
      const tgt = tMap.get(idx) || null;

      let gRaw, sRaw;
      if (isCur) {
        gRaw = cell5('[', glyph, ']');
        sRaw = cell5('[', sub, ']');
      } else if (tgt) {
        gRaw = tgt.attack ? cell5('*', glyph, '*') : cell5('(', glyph, ')');
        sRaw = cell5(' ', sub, ' ');
      } else {
        gRaw = cell5(' ', glyph, ' ');
        sRaw = cell5(' ', sub, ' ');
      }

      let styleFn = s => s;
      if (isSel) styleFn = s => p.sel(s);
      else if (isCur) styleFn = s => (!p.noColor && p.bold ? p.bold(s) : s);
      else if (tgt) styleFn = s => (!p.noColor ? (tgt.attack && p.warn ? p.warn(s) : p.good(s)) : s);
      else if (vis.kind === 'lake') styleFn = s => (!p.noColor && p.accent2 ? p.accent2(s) : s);
      else if (vis.kind === 'own') styleFn = s => (!p.noColor && p.title ? p.title(s) : s);
      else if (vis.kind === 'revealedEnemy') styleFn = s => (!p.noColor && p.muted ? p.muted(s) : s);
      else if (vis.kind === 'empty' && glyph === '.') styleFn = s => (!p.noColor && p.dim ? p.dim(s) : s);

      gCells.push(styleFn(gRaw));
      sCells.push(styleFn(sRaw));
    }
    boardInner.push(`${rl} ${gCells.join('')} ${rl}`);
    boardInner.push(`${rl} ${sCells.join('')} ${rl}`);
  }

  const boardBoxH = Math.min(mainH, 23);
  const boxTitle = `${flipped ? 'Board (flipped)' : 'Board'} ${statusShort(g)}`;
  const leftAll = borderBox(boardInner.slice(0, Math.max(0, boardBoxH - 2)), leftW, boardBoxH, { title: boxTitle, ascii, p });
  const leftExtra = mainH - boardBoxH;
  if (leftExtra >= 3) {
    const legend = [
      '[ ] cursor   rev / < > sel',
      '( ) quiet target (empty)',
      '* * attack target (foe)',
      '~ water lake (blocked)',
      '? hidden enemy (no type)',
      'Letters: M G C J P L S N T Y B F',
      'M=10 G=9 C=8 J=7 P=6 L=5',
      'S=4 N=3 T=2 Y=1 B=Bomb F=Flag',
    ];
    leftAll.push(...borderBox(legend.slice(0, leftExtra - 2), leftW, leftExtra, { title: 'Markers / letters', ascii, p }));
  }
  while (leftAll.length < mainH) leftAll.push(' '.repeat(leftW));
  const leftTrim = leftAll.slice(0, mainH);

  const legalH = mainH >= 26 ? 5 : 4;
  const safeChatH = Math.max(4, Math.min(mainH - legalH - 6, 10));
  const infoH = Math.max(3, mainH - legalH - safeChatH);
  const counts = countPieces(g);
  const players = Array.isArray(g.players) ? g.players : [];
  const meP = seat >= 0 ? (players[seat] || {}) : {};
  const oppP = seat >= 0 ? (players[1 - seat] || {}) : {};
  const nowMs = Number(g.serverNow) || Date.now();
  const readyIn = g.readyAt ? Math.max(0, Number(g.readyAt) - nowMs) : 0;
  const myTurn = seat >= 0 && Number(g.turn) === seat;

  const iRows = [];
  iRows.push(truncateVisible(`Turn: ${turnSummary(g)} ply:${g.ply !== undefined ? g.ply : '-'}`, rightW - 2));
  iRows.push(truncateVisible(`You:${cleanText(meP.name || seat)} Opp:${cleanText(oppP.name || '?')}${oppP.isBot ? '(bot)' : ''}`, rightW - 2));

  const countsFullText = `Pieces own:${counts.own} foe:${counts.enemy}`;
  const countsShortText = `Pcs own:${counts.own} foe:${counts.enemy}`;
  iRows.push(truncateVisible(countsFullText.length <= rightW - 2 ? countsFullText : countsShortText, rightW - 2));
  iRows.push(truncateVisible(`readyIn:${readyIn}ms draw:${drawOfferSummary(g)}`, rightW - 2));
  iRows.push(truncateVisible(`Last: ${lastTurnSummary(g, ascii)}`, rightW - 2));
  iRows.push(truncateVisible(`Result: ${g.winner !== undefined && g.winner !== null ? 'winner=' + g.winner : '-'} ${g.reason ? 'reason=' + cleanText(g.reason) : ''}`, rightW - 2));
  iRows.push(truncateVisible(`Status: ${cleanText(state.statusLine || '')}`, rightW - 2));

  const infoBox = borderBox(iRows.slice(0, infoH - 2), rightW, infoH, { title: `Info v${g.version !== undefined ? g.version : '?'}`, ascii, p });

  const lInnerW = rightW - 2, lInnerH = Math.max(1, legalH - 2);
  const lRows = [];
  if (selIdx !== null) {
    const list = [];
    for (const [to, info] of tMap) list.push(`${coordName(to)}${info.attack ? '*' : ''}`);
    lRows.push(truncateVisible(`Sel ${coordName(selIdx)}: ${list.length ? list.join(' ') : '(none)'}`, lInnerW));
    const qCount = Array.from(tMap.values()).filter(v => !v.attack).length;
    const aCount = tMap.size - qCount;
    lRows.push(truncateVisible(`quiet:${qCount} attack:${aCount} Legal:${legal.length}`, lInnerW));
  } else {
    lRows.push(truncateVisible(`Legal moves (server): ${legal.length}`, lInnerW));
    const sample = legal.slice(0, 3).map(m => `${coordName(Number(m.from)) || m.from}-${coordName(Number(m.to)) || m.to}`).join(' ');
    lRows.push(truncateVisible(sample || '(no legal now / not your turn)', lInnerW));
  }
  const legalBox = borderBox(lRows.slice(0, lInnerH), rightW, legalH, { title: selIdx !== null ? `Legal ${coordName(selIdx)}` : 'Legal', ascii, p });

  const chatBox = borderBox(chatBoxInner(state, lInnerW, safeChatH - 2), rightW, safeChatH, { title: `Chat (${chatMessagesOf(state).length})`, ascii, p });

  const rightAll = infoBox.concat(legalBox, chatBox).slice(0, mainH);
  while (rightAll.length < mainH) rightAll.push(' '.repeat(rightW));

  const lines = [];
  for (let i = 0; i < mainH; i++) {
    lines.push(padVisible(leftTrim[i] || '', leftW) + ' ' + padVisible(rightAll[i] || '', rightW));
  }

  if (state.inputMode === 'move') lines.push(truncateVisible(`Move: ${cleanText(state.moveInput || '')}_  (e2e4 / 60 70 / first | Enter:go Esc:cancel)`, cols));
  else if (state.inputMode === 'chat') lines.push(truncateVisible(`Chat: ${cleanText(state.chatInput || '')}_  (${String(state.chatInput || '').length}/120 | Enter:send Esc:cancel)`, cols));
  else if (state.resignConfirm) lines.push(truncateVisible('RESIGN game? [y] confirms resign (POST)   [n / Esc] cancels (0 POSTs)', cols));
  else {
    const st = `Cur:${coordName(curIdx)}(${curIdx}) Sel:${selIdx !== null ? coordName(selIdx) : '-'}`;
    const keys = 'm:move d:draw x:decl R:res c:chat Esc:lobby';
    lines.push(truncateVisible(leftRight(st, keys, cols), cols));
  }
  return composeScreenGrid(lines, cols, rows, ascii);
}

function statusShort(g) {
  const st = String((g && g.status) || '?');
  return st === 'active' ? '' : st;
}

function renderActiveCompact(state, g, o, curIdx, selIdx) {
  const { cols, rows, ascii, p } = o;
  const flipped = Boolean(state.flipped);
  const seat = g && g.seat !== undefined ? Number(g.seat) : -1;
  const tMap = targetMapFor(g, selIdx);

  const header = leftRight(p.title(ascii ? '369 TABLES > Stratego' : '369 TABLES ▸ Stratego'), p.accent(`[${p.theme}]`), cols);
  const summary = truncateVisible(`St:${g.status || '?'} You:${seat} Turn:${turnSummary(g)} ply:${g.ply !== undefined ? g.ply : '-'} v${g.version !== undefined ? g.version : '?'}`, cols);

  const topLines = [header, summary];
  for (let dr = 0; dr < 10; dr++) {
    const br = flipped ? (9 - dr) : dr;
    const rl = String(10 - br).padStart(2, ' ');
    const cells = [];
    for (let dc = 0; dc < 10; dc++) {
      const bc = flipped ? (9 - dc) : dc;
      const idx = br * 10 + bc;
      const vis = boardCellVisual(g, idx, seat, ascii);
      const isCur = idx === curIdx;
      const isSel = selIdx !== null && idx === selIdx;
      const tgt = tMap.get(idx) || null;
      const raw = compactCell3(vis.glyph, isCur, isSel, Boolean(tgt), tgt ? tgt.attack : false);
      cells.push(isSel && !isCur && !p.noColor ? p.sel(raw) : raw);
    }
    topLines.push(truncateVisible(`${rl} ${cells.join('')}`, cols));
  }
  topLines.push(truncateVisible(fileLettersRow(10, 32, 3, 0, flipped, ascii, null, 1), cols));

  const tail = compactFooterAndChat(state, g, o, topLines, { setupHint: false });
  return composeScreenGrid(topLines.concat(tail).slice(0, rows), cols, rows, ascii);
}

function renderStratego(state = {}, opts = {}) {
  state = state || {};
  const o = resolveRenderOpts(opts);
  const { cols, rows } = o;
  const g = viewFromState(state);
  const status = g && g.status ? String(g.status) : '';
  const isSetupPhase = state.forceSetup === true || !g || status === 'setup' || status === 'waiting' || status === 'lobby' || state.viewMode === 'setup';
  const curIdx = normalizeCursorIndex(state.cursor, g ? defaultCursorFor(g) : (Number(state.seat) === 1 ? 30 : 60));
  const selIdx = selectedIndexOf(state);

  if (isSetupPhase) {
    if (cols >= 72 && rows >= 24) return renderSetupFullExact(state, g, o, curIdx, rows - 3);
    return renderSetupCompact(state, g, o, curIdx);
  }
  if (cols >= 72 && rows >= 24) return renderActiveFull(state, g, o, curIdx, selIdx);
  return renderActiveCompact(state, g, o, curIdx, selIdx);
}

function normalizeKey(ev) {
  if (ev === null || ev === undefined) return { key: '', char: '' };
  if (typeof ev === 'string') {
    const ch = ev.length === 1 ? ev : '';
    return { key: (ev || '').toLowerCase(), char: ch };
  }
  let name = ev.name || ev.key || ev.code || '';
  let ch = ev.ch !== undefined && ev.ch !== null ? String(ev.ch) : '';
  if (!ch && typeof ev.character === 'string') ch = ev.character;
  if (name === 'char' && !ch && typeof ev.sequence === 'string') ch = ev.sequence;
  const raw = name === 'char' ? ch : (name || ch);
  let key = String(raw || '').toLowerCase();
  if (key.startsWith('arrow')) key = key.slice(5);
  if (key === 'return') key = 'enter';
  if (key === 'escape') key = 'esc';
  if (key === 'delete' || key === 'del') key = 'backspace';
  let char = '';
  if (ch && Array.from(ch).length === 1) char = ch;
  else if (typeof raw === 'string' && Array.from(raw).length === 1) char = raw;
  if (!char && key === 'space') char = ' ';
  if (key.length === 1 && !char) char = raw;
  if (!key && char) key = char.toLowerCase();
  return { key, char };
}

function errBrief(r, fallback = 'error') {
  if (!r) return fallback;
  const e = r.error || (r.raw && r.raw.error) || null;
  const msg = r.message && r.message !== e ? ': ' + cleanText(r.message).slice(0, 60) : '';
  const local = r.local ? ` (local, postsSent=${r.postsSent !== undefined ? r.postsSent : 0})` : '';
  return `${e || (r.ok ? 'ok' : fallback)}${msg}${local}`;
}

function createStrategoScreen(ctx = {}, options = {}) {
  ctx = ctx || {};
  options = options || {};
  let client = options.client || options.handle || ctx.client || null;
  let ownsClient = options.ownsClient === true || options.ownsHandle === true;
  if (!client && options.cookieFile) {
    const { StrategoClient } = require('../../stratego-core.cjs');
    client = new StrategoClient({ cookieFile: options.cookieFile, reconnect: options.reconnect !== false });
    ownsClient = true;
  }

  const initialGame = client && client.store && client.store.game ? client.store.game : null;
  const state = {
    game: initialGame,
    gameId: options.gameId || (client && client.gameId) || (initialGame && initialGame.id) || null,
    legal: legalFromView(initialGame),
    cursor: defaultCursorFor(initialGame || { seat: 0 }),
    selected: null,
    presetArmy: Array.isArray(options.presetArmy) && options.presetArmy.length === 40 ? options.presetArmy.slice() : DEFAULT_ARMY.slice(),
    flipped: Boolean(options.flipped),
    autoOriented: false,
    inputMode: 'none',
    moveInput: '',
    chatInput: '',
    chat: { messages: [], canSend: false, loaded: false, error: null },
    supportsChat: Boolean(client && typeof client.sendChat === 'function'),
    resignConfirm: false,
    busy: false,
    statusLine: 'Initializing Stratego...',
    lastError: null,
    closed: false,
    joinable: Boolean(options.joinable),
  };

  let _closed = false;
  let _actionBusy = false;
  let _chatTimer = null;
  let _lastChatFetchMs = 0;
  let unsubState = null;
  let stateListener = null;
  let chatListener = null;

  function requestRender() {
    try { if (typeof ctx.requestRender === 'function') ctx.requestRender(); } catch (_) {}
  }

  function currentGame() {
    return state.game || (client && client.store && client.store.game) || null;
  }

  function applyGame(g) {
    if (!g || typeof g !== 'object') return;
    if (!Array.isArray(g.board) && !g.id) return;
    state.game = g;
    if (g.id) state.gameId = g.id;
    state.legal = legalFromView(g);
    if (!state.autoOriented && Number(g.seat) === 1 && options.autoFlip !== false) {
      state.flipped = true;
      state.autoOriented = true;
    }
  }

  function syncChatFromClient() {
    try {
      const cs = client && client.chatStore;
      if (cs && Array.isArray(cs.messages)) {
        state.chat = { messages: cs.messages.slice(), canSend: Boolean(cs.canSend), loaded: true, error: null };
      }
    } catch (_) {}
  }

  async function runAction(fn, label = 'action') {
    if (_closed) return { ok: false, error: 'screen_closed' };
    if (_actionBusy) {
      state.statusLine = `${label} already in flight (busy)...`;
      requestRender();
      return { ok: false, error: 'busy', local: true, postsSent: 0 };
    }
    _actionBusy = true;
    state.busy = true;
    requestRender();
    let r;
    try {
      r = await fn();
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) };
    } finally {
      _actionBusy = false;
      state.busy = false;
    }
    if (r && typeof r === 'object' && r.game && typeof r.game === 'object') applyGame(r.game);
    else if (client && client.store && client.store.game) applyGame(client.store.game);
    requestRender();
    return r;
  }

  async function refreshChat({ force = false } = {}) {
    if (_closed || !client || typeof client.getChat !== 'function') return { ok: false, error: 'chat_unavailable' };
    const gid = state.gameId || client.gameId;
    if (!gid) return { ok: false, error: 'no_game_id' };
    const now = Date.now();
    if (!force && now - _lastChatFetchMs < 2000) return { ok: true, skipped: true };
    _lastChatFetchMs = now;
    try {
      const r = await client.getChat({ gameId: gid });
      if (_closed) return r;
      if (r && r.ok !== false && Array.isArray(r.messages)) {
        state.chat = { messages: r.messages, canSend: Boolean(r.canSend), loaded: true, error: null };
      } else {
        state.chat = { ...state.chat, error: (r && (r.error || r.message)) || 'chat_error' };
      }
      requestRender();
      return r;
    } catch (e) {
      state.chat = { ...state.chat, error: String((e && e.message) || e) };
      requestRender();
      return { ok: false, error: state.chat.error };
    }
  }

  async function doMove(specOrFrom, maybeTo) {
    const gid = state.gameId || (client && client.gameId);
    if (!client || typeof client.move !== 'function') return { ok: false, error: 'move_unavailable' };
    let call;
    let tag;
    if (maybeTo !== undefined) {
      const f = normalizeSquareIndex(specOrFrom), t = normalizeSquareIndex(maybeTo);
      if (f === null || t === null) {
        state.statusLine = 'Invalid move squares (need coords like e2e4 or indices 0..99).';
        requestRender();
        return { ok: false, error: 'invalid_square', local: true, postsSent: 0 };
      }
      call = () => client.move(f, t, { gameId: gid });
      tag = `${coordName(f)}${coordName(t)} (${f}->${t})`;
    } else if (typeof specOrFrom === 'string') {
      const p = parseMoveInput(specOrFrom);
      if (!p.ok) {
        state.statusLine = `Invalid move "${cleanText(specOrFrom)}" — use e2e4, 60 70, or first.`;
        state.lastError = p.error;
        requestRender();
        return { ok: false, error: p.error, local: true, postsSent: 0 };
      }
      if (p.first) {
        call = () => client.move('first', { gameId: gid });
        tag = 'first legal';
      } else {
        call = () => client.move(p.from, p.to, { gameId: gid });
        tag = `${p.fromCoord}${p.toCoord} (${p.from}->${p.to})`;
      }
    } else if (specOrFrom && typeof specOrFrom === 'object') {
      const p = parseMoveInput(specOrFrom);
      if (!p.ok) {
        state.statusLine = `Invalid move object — from/to must be coords or indices 0..99.`;
        requestRender();
        return { ok: false, error: p.error, local: true, postsSent: 0 };
      }
      call = () => client.move(p.from, p.to, { gameId: gid });
      tag = `${p.fromCoord}${p.toCoord} (${p.from}->${p.to})`;
    } else {
      return { ok: false, error: 'move_not_specified', local: true, postsSent: 0 };
    }

    const gPre = currentGame();
    const r = await runAction(async () => {
      state.statusLine = `Moving ${tag}...`;
      requestRender();
      return call();
    }, 'move');
    if (_closed) return r;
    if (r && r.ok) {
      const g = currentGame() || {};
      state.selected = null;
      state.statusLine = `Move ok: ${tag} | v${g.version} turn=${turnSummary(g)} ply=${g.ply} status=${g.status}`;
      state.lastError = null;
    } else {
      state.statusLine = `Move failed: ${errBrief(r, 'move_failed')}`;
      state.lastError = state.statusLine;
    }
    requestRender();
    refreshChat({ force: false }).catch(() => {});
    return r;
  }

  async function submitMoveInput(text) {
    const raw = String(text === undefined ? state.moveInput : text || '').trim();
    const p = parseMoveInput(raw);
    if (!p.ok) {
      state.statusLine = `Move input invalid ("${cleanText(raw)}") — use e2e4 or from/to indices like 60 70.`;
      state.lastError = p.error || 'invalid_move';
      requestRender();
      return { ok: false, error: p.error, local: true, postsSent: 0 };
    }
    state.inputMode = 'none';
    state.moveInput = '';
    if (p.first) return doMove('first');
    return doMove(p.from, p.to);
  }

  async function handleBoardEnter() {
    const g = currentGame();
    const curIdx = normalizeCursorIndex(state.cursor, 60);
    if (!g || g.status !== 'active') {
      if (g && (g.status === 'setup' || g.status === 'waiting')) {
        const me = g.players && g.players[g.seat];
        if (me && !me.ready && g.status === 'setup') return autoSetupAndReadyNow();
        state.statusLine = g.status === 'setup'
          ? (me && me.ready ? 'You are ready — waiting for opponent to ready up.' : 'Setup phase: press u to autoSetupAndReady preset (manual placement not implemented).')
          : 'Waiting for opponent to join — press u to save preset setup.';
      } else {
        state.statusLine = `Board select/move needs status active (current ${g ? g.status : 'none'}).`;
      }
      requestRender();
      return { ok: false, error: 'not_active', local: true, postsSent: 0 };
    }

    const sel = selectedIndexOf(state);
    const board = Array.isArray(g.board) ? g.board : [];
    const curCell = board[curIdx] || null;
    const curIsOwn = cellIsOwn(curCell, g.seat);

    if (sel === null) {
      if (!curIsOwn) {
        state.statusLine = `Cursor ${coordName(curIdx)} is not one of your pieces — move cursor to your piece and press Enter.`;
        requestRender();
        return { ok: false, error: 'not_own_piece', local: true, postsSent: 0 };
      }
      state.selected = curIdx;
      const tMap = targetMapFor(g, curIdx);
      state.statusLine = `Selected ${coordName(curIdx)} (index ${curIdx}): ${tMap.size} legal targets from server view.legal.`;
      requestRender();
      return { ok: true, selected: curIdx };
    }

    if (sel === curIdx) {
      state.selected = null;
      state.statusLine = `Deselected ${coordName(sel)}.`;
      requestRender();
      return { ok: true, deselected: sel };
    }

    const legal = legalFromView(g);
    const match = legal.find(m => m && Number(m.from) === sel && Number(m.to) === curIdx);
    if (!match) {
      if (curIsOwn) {
        state.selected = curIdx;
        state.statusLine = `Switched selection to own piece ${coordName(curIdx)} (${coordName(sel)}>${coordName(curIdx)} not in view.legal).`;
      } else {
        state.statusLine = `Illegal target ${coordName(sel)}->${coordName(curIdx)} (not in server view.legal) — 0 POSTs sent.`;
        state.lastError = 'illegal_target';
      }
      requestRender();
      return { ok: false, error: 'illegal_target', local: true, postsSent: 0 };
    }
    return doMove(sel, curIdx);
  }

  async function autoSetupAndReadyNow() {
    if (!client || typeof client.autoSetupAndReady !== 'function') {
      state.statusLine = 'autoSetupAndReady unavailable on this client.';
      requestRender();
      return { ok: false, error: 'auto_setup_unavailable' };
    }
    const gid = state.gameId || client.gameId;
    const r = await runAction(() => client.autoSetupAndReady(state.presetArmy.slice(), { gameId: gid }), 'autoSetupAndReady');
    if (_closed) return r;
    const g = currentGame() || {};
    if (r && r.ok) {
      if (r.waitingForOpponent || g.status === 'waiting') {
        state.statusLine = 'Preset setup saved in waiting (0 ready POSTs). When opponent joins (status setup), press u again to ready.';
      } else if (g.status === 'active') {
        state.statusLine = `Preset autoSetupAndReady OK -> ACTIVE v${g.version}, turn=${turnSummary(g)} (u=auto preset done).`;
      } else {
        state.statusLine = `Preset setup saved; you ready=${r.readyFlag ? 'YES' : 'no'} status=${g.status} — waiting for opponent ready (or press u again).`;
      }

      const leg = legalFromView(g);
      if (leg.length && Number.isInteger(Number(leg[0].from))) state.cursor = Number(leg[0].from);
      state.selected = null;
      state.lastError = null;
    } else {
      state.statusLine = `autoSetupAndReady failed at stage=${(r && r.stage) || '?'}: ${errBrief(r && r.readyResult && !r.readyResult.ok ? r.readyResult : (r && r.setupResult && !r.setupResult.ok ? r.setupResult : r))}`;
      state.lastError = state.statusLine;
    }
    requestRender();
    return r;
  }

  async function drawActionNow() {
    const gid = state.gameId || (client && client.gameId);
    const gPre = currentGame();
    if (gPre && gPre.drawOffer !== null && gPre.drawOffer !== undefined && Number(gPre.seat) >= 0 && Number(gPre.drawOffer) === (1 - Number(gPre.seat))) {
      state.statusLine = 'Opponent draw offer present — d accepts via server draw (agreement).';
    }
    const r = await runAction(() => client.draw({ gameId: gid }), 'draw');
    if (_closed) return r;
    const g = currentGame() || {};
    if (r && r.ok) {
      if (g.status === 'finished') state.statusLine = `Draw settled by server: status=finished reason=${g.reason} winner=${g.winner === null ? 'null' : g.winner} (drawOffer=${g.drawOffer === null ? 'null' : g.drawOffer}).`;
      else state.statusLine = `Draw action ok: drawOffer=${g.drawOffer === null ? 'null' : g.drawOffer} status=${g.status} v${g.version}.`;
      state.lastError = null;
    } else {
      state.statusLine = `Draw refused/failed: ${errBrief(r, 'draw_failed')}`;
      state.lastError = state.statusLine;
    }
    requestRender();
    return r;
  }

  async function declineDrawNow() {
    const gid = state.gameId || (client && client.gameId);
    const r = await runAction(() => client.declineDraw({ gameId: gid }), 'declineDraw');
    if (_closed) return r;
    const g = currentGame() || {};
    if (r && r.ok) {
      state.statusLine = `Decline draw ok: drawOffer=${g.drawOffer === null ? 'null' : g.drawOffer} status=${g.status} v${g.version}.`;
      state.lastError = null;
    } else {
      state.statusLine = `Decline draw refused: ${errBrief(r, 'decline_failed')}`;
      state.lastError = state.statusLine;
    }
    requestRender();
    return r;
  }

  function requestResign() {
    const g = currentGame();
    if (!g || g.status !== 'active') {
      state.statusLine = `Resign only in active games (status=${g ? g.status : 'none'}); setup/waiting use cancel/cleanup.`;
      requestRender();
      return { ok: false, error: 'not_active', local: true, postsSent: 0 };
    }
    state.resignConfirm = true;
    state.statusLine = 'RESIGN game? Press y to confirm (POST resign) or n / Esc to cancel (0 POSTs).';
    requestRender();
    return { ok: true, confirm: true, postsSent: 0 };
  }

  async function confirmResignNow(yes) {
    if (!state.resignConfirm) return { ok: false, error: 'no_resign_confirm', local: true, postsSent: 0 };
    state.resignConfirm = false;
    if (!yes) {
      state.statusLine = 'Resign cancelled — no POST sent.';
      requestRender();
      return { ok: true, cancelled: true, postsSent: 0 };
    }
    const gid = state.gameId || (client && client.gameId);
    const r = await runAction(() => client.resign({ gameId: gid }), 'resign');
    if (_closed) return r;
    const g = currentGame() || {};
    state.statusLine = r && r.ok
      ? `Resigned -> status=${g.status} reason=${g.reason || '-'} winner=${g.winner === undefined ? '-' : g.winner}.`
      : `Resign failed: ${errBrief(r, 'resign_failed')}`;
    requestRender();
    return r;
  }

  async function joinNow() {
    if (!client || typeof client.join !== 'function') return { ok: false, error: 'join_unavailable' };
    const gid = state.gameId || client.gameId;
    const r = await runAction(() => client.join(gid, { confirmBuyIn: 0 }), 'join');
    if (_closed) return r;
    const g = currentGame() || {};
    state.statusLine = r && r.ok
      ? `Joined free practice table -> status=${g.status} seat=${g.seat} bound=${Boolean(r.boundVerified !== undefined ? r.boundVerified : true)}. Press u for preset setup/ready.`
      : `Join failed: ${errBrief(r, 'join_failed')}`;
    requestRender();
    return r;
  }

  async function sendChatNow() {
    if (_closed || !client || typeof client.sendChat !== 'function') {
      state.statusLine = 'Table chat is not available.';
      requestRender();
      return { ok: false, error: 'chat_unavailable' };
    }
    const text = String(state.chatInput || '').slice(0, MAX_CHAT);
    if (!text.trim()) {
      state.statusLine = 'Chat text empty — nothing sent (0 POSTs).';
      requestRender();
      return { ok: false, error: 'chat_text_empty', local: true, postsSent: 0 };
    }
    const gid = state.gameId || client.gameId;
    const r = await runAction(() => client.sendChat(text, { gameId: gid }), 'chat');
    if (_closed) return r;
    if (r && r.ok) {
      const msgs = Array.isArray(r.messages) ? r.messages : chatMessagesOf(state);
      state.chat = { messages: msgs.slice(), canSend: r.canSend !== undefined ? Boolean(r.canSend) : state.chat.canSend, loaded: true, error: null };
      state.chatInput = '';
      state.statusLine = `Chat sent (${text.length}/120 chars).`;
      state.lastError = null;
    } else {
      state.chat = { ...state.chat, error: (r && (r.error || r.message)) || 'chat_error' };
      state.statusLine = `Chat not sent: ${errBrief(r, 'chat_failed')} (draft kept)`;
      state.lastError = state.statusLine;
    }
    requestRender();
    return r;
  }

  async function refreshAll() {
    if (_closed || !client) return { ok: false, error: 'closed' };
    const gid = state.gameId || client.gameId;
    state.statusLine = 'Refreshing Stratego view + chat...';
    requestRender();
    let r = { ok: false };
    try {
      const game = typeof client.getState === 'function' ? await client.getState({ gameId: gid, forceUnbound: true, source: 'tui_refresh' }) : null;
      if (game) {
        applyGame(game);
        const g = currentGame() || {};
        r = { ok: true, game };
        state.statusLine = `Refreshed v${g.version} status=${g.status} turn=${turnSummary(g)} legal=${legalFromView(g).length}.`;
      } else {
        state.statusLine = 'Refresh returned no game view (kept last view).';
      }
    } catch (e) {
      state.statusLine = 'Refresh error: ' + String((e && e.message) || e);
    }
    await refreshChat({ force: true });
    requestRender();
    return r;
  }

  async function leaveToLobby() {
    await close();
    if (typeof ctx.goLobby === 'function') await ctx.goLobby({ quiet: true, forceRefresh: true });
  }

  async function open(target, opts = {}) {
    if (target && typeof target === 'object') { opts = { ...target }; target = target.gameId || target.id || null; }
    target = target || state.gameId || options.gameId;
    if (!client) return { ok: false, error: 'no_client' };
    if (!target) { state.statusLine = 'No Stratego game id — create or open one from lobby (s).'; requestRender(); return { ok: false, error: 'no_game_id' }; }
    _closed = false;
    state.closed = false;
    state.gameId = target;
    state.statusLine = 'Opening & binding Stratego table (stratego:<id>)...';
    requestRender();

    let bound = false;
    let openRes = null;
    try {
      if (typeof client.open === 'function') {
        openRes = await client.open(target, { focus: opts.focus !== false, reason: opts.reason || 'tui_open' });
        bound = Boolean(openRes && (openRes.bound || openRes.verified || openRes.boundVerified));
        if (openRes && openRes.game) applyGame(openRes.game);
      } else if (typeof client.load === 'function') {
        openRes = await client.load(target, { connectPush: opts.connectPush !== false });
        if (openRes && openRes.game) applyGame(openRes.game);
      } else if (typeof client.getState === 'function') {
        const g = await client.getState({ gameId: target });
        if (g) applyGame(g);
      }
      if (!state.game && client.store && client.store.game) applyGame(client.store.game);
    } catch (e) {
      state.statusLine = 'Open error: ' + String((e && e.message) || e);
      requestRender();
      return { ok: false, error: state.statusLine };
    }

    const wantJoinable = opts.joinable !== undefined ? Boolean(opts.joinable) : Boolean(state.joinable);
    let g = currentGame();
    if (wantJoinable && g && g.status === 'waiting' && Number(g.seat) < 0 && g.practice === true && Number(g.buyIn || 0) === 0 && typeof client.join === 'function') {
      try {
        const jr = await client.join(g.id || target, { confirmBuyIn: 0 });
        if (jr && jr.game) applyGame(jr.game);
        state.joinable = false;
      } catch (e) {
        state.statusLine = 'Join failed: ' + String((e && e.message) || e);
      }
    }

    syncChatFromClient();
    if (client && typeof client.bindChat === 'function') {
      try {
        await client.bindChat(target, { timeoutMs: opts.chatTimeoutMs || 8000 });
        syncChatFromClient();
      } catch (_) {}
    }
    await refreshChat({ force: true });

    g = currentGame();
    if (g) {
      const leg = legalFromView(g);
      state.cursor = leg.length && Number.isInteger(Number(leg[0].from)) ? Number(leg[0].from) : defaultCursorFor(g);
      if (g.status === 'setup' || g.status === 'waiting') {
        state.statusLine = `${bound ? 'Bound (verified)' : 'Loaded (unverified bind)'} | status=${g.status}: preset deployment shown — press u = autoSetupAndReady.`;
      } else if (g.status === 'active') {
        state.statusLine = `${bound ? 'Bound (verified)' : 'Loaded (unverified bind)'} | ACTIVE v${g.version} turn=${turnSummary(g)} legal=${legalFromView(g).length} (Arrows+Enter or m e2e4).`;
      } else {
        state.statusLine = `${bound ? 'Bound (verified)' : 'Loaded'} | status=${g.status} reason=${g.reason || '-'} winner=${g.winner === null || g.winner === undefined ? '-' : g.winner}`;
      }
    } else {
      state.statusLine = bound ? 'Bound but view not loaded yet (r refresh).' : 'Could not load game view (r retry).';
    }
    requestRender();
    return { ok: Boolean(openRes ? openRes.ok || state.game : state.game), bound, game: state.game };
  }

  async function close() {
    if (_closed) return;
    _closed = true;
    state.closed = true;
    state.resignConfirm = false;
    if (_chatTimer) { clearInterval(_chatTimer); _chatTimer = null; }
    if (typeof unsubState === 'function') { try { unsubState(); } catch (_) {} unsubState = null; }
    if (client && typeof client.removeListener === 'function') {
      try { if (stateListener) client.removeListener('state', stateListener); } catch (_) {}
      try { if (chatListener) client.removeListener('chat', chatListener); } catch (_) {}
    }
    stateListener = null;
    chatListener = null;
    if (client) {
      try { if (typeof client.unbindChat === 'function') client.unbindChat(); } catch (_) {}
      if (ownsClient) {
        try { if (typeof client.close === 'function') await client.close('stratego_screen_close'); } catch (_) {}
      }
    }
  }

  if (client) {
    stateListener = () => {
      if (_closed) return;
      if (client.store && client.store.game) applyGame(client.store.game);
      requestRender();
      refreshChat({ force: false }).catch(() => {});
    };
    chatListener = (info) => {
      if (_closed) return;
      if (info && Array.isArray(info.messages)) {
        state.chat = { messages: info.messages.slice(), canSend: info.canSend !== undefined ? Boolean(info.canSend) : state.chat.canSend, loaded: true, error: null };
      } else syncChatFromClient();
      requestRender();
    };
    try {
      if (typeof client.on === 'function') {
        client.on('state', stateListener);
        client.on('chat', chatListener);
      } else if (typeof client.onState === 'function') {
        unsubState = client.onState(stateListener);
      }
    } catch (_) {}
  }

  function moveCursor(dx, dy) {
    const cur = normalizeCursorIndex(state.cursor, 60);
    const mul = state.flipped ? -1 : 1;
    const x = Math.max(0, Math.min(9, (cur % 10) + dx * mul));
    const y = Math.max(0, Math.min(9, Math.floor(cur / 10) + dy * mul));
    state.cursor = y * 10 + x;
    requestRender();
  }

  async function handleKey(ev) {
    if (_closed || !ev) return undefined;
    if (ev.type === 'paste') {
      const txt = String(ev.text || '').replace(/[\u0000-\u001f\u007f]/g, ' ');
      if (state.inputMode === 'move') state.moveInput = (state.moveInput + txt).slice(0, 32);
      else if (state.inputMode === 'chat') state.chatInput = (state.chatInput + txt.replace(/\s+/g, ' ')).slice(0, MAX_CHAT);
      else {
        const p = parseMoveInput(txt.trim());
        if (p.ok || txt.trim()) {
          state.inputMode = 'move';
          state.moveInput = txt.trim().slice(0, 32);
        }
      }
      requestRender();
      return undefined;
    }

    const { key, char } = normalizeKey(ev);
    const c = char || '';

    if (state.resignConfirm) {
      if (key === 'esc' || c === 'n' || c === 'N') { await confirmResignNow(false); return { cancelled: true, postsSent: 0 }; }
      if (c === 'y' || c === 'Y') { return confirmResignNow(true); }
      requestRender();
      return { ignored: true, postsSent: 0 };
    }

    if (key === 'esc') {
      if (state.inputMode !== 'none') {
        state.inputMode = 'none';
        state.moveInput = '';
        state.chatInput = '';
        state.statusLine = 'Input cancelled (Esc again returns to lobby).';
        requestRender();
        return { cancelledInput: true };
      }
      await leaveToLobby();
      return { closed: true, toLobby: true };
    }

    if (state.inputMode === 'move') {
      if (key === 'enter') return submitMoveInput(state.moveInput);
      if (key === 'backspace') { state.moveInput = Array.from(state.moveInput).slice(0, -1).join(''); requestRender(); return undefined; }
      if (c && c >= ' ') {
        state.moveInput = (state.moveInput + c).slice(0, 32);
        requestRender();
      }
      return undefined;
    }

    if (state.inputMode === 'chat') {
      if (key === 'enter') return sendChatNow();
      if (key === 'backspace') { state.chatInput = Array.from(state.chatInput).slice(0, -1).join(''); requestRender(); return undefined; }
      if (c && c >= ' ') {
        state.chatInput = (String(state.chatInput || '') + c).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, MAX_CHAT);
        requestRender();
      }
      return undefined;
    }

    if (key === 'up') { moveCursor(0, -1); return undefined; }
    if (key === 'down') { moveCursor(0, 1); return undefined; }
    if (key === 'left') { moveCursor(-1, 0); return undefined; }
    if (key === 'right') { moveCursor(0, 1); return undefined; }
    if (key === 'enter') return handleBoardEnter();
    if (key === 'tab' || c === '/' || c === 'c') {
      state.inputMode = 'chat';
      requestRender();
      return undefined;
    }

    if (c === 'm' || c === ':') { state.inputMode = 'move'; state.moveInput = ''; requestRender(); return undefined; }
    if (c === 'u' || c === 'U') {
      const g = currentGame();
      if (g && (g.status === 'setup' || g.status === 'waiting')) return autoSetupAndReadyNow();
      if (!g) return autoSetupAndReadyNow();
      return refreshAll();
    }
    if (c === 'r') return refreshAll();
    if (c === 'd') return drawActionNow();
    if (c === 'x' || c === 'X') return declineDrawNow();
    if (c === 'R') { requestResign(); return undefined; }
    if (c === 'J') return joinNow();
    if (c === 'v' || c === 'V') {
      state.flipped = !state.flipped;
      state.statusLine = `Board ${state.flipped ? 'flipped' : 'unflipped'} (v toggles).`;
      requestRender();
      return undefined;
    }
    if (c === 't') { if (typeof ctx.cycleTheme === 'function') ctx.cycleTheme(); return undefined; }
    if (c === '?') { if (typeof ctx.showHelp === 'function') ctx.showHelp('stratego'); return undefined; }
    if (c === 'q') { if (typeof ctx.quitKeepSession === 'function') ctx.quitKeepSession(); return undefined; }
    return undefined;
  }

  const api = {
    id: 'stratego',
    state,
    client,
    get handle() { return client; },
    render(opts = {}) {
      const base = typeof ctx.renderDefaults === 'function' ? ctx.renderDefaults() : {};
      return renderStratego(state, { ...base, ...opts });
    },
    isEditing: () => !_closed && (state.inputMode !== 'none' || Boolean(state.resignConfirm)),
    cursorIndex: () => normalizeCursorIndex(state.cursor, 60),
    cursorCoord: () => coordName(normalizeCursorIndex(state.cursor, 60)),
    open,
    onEnter(params = {}) {
      params = params || {};
      if (params.gameId) state.gameId = params.gameId;
      if (params.joinable !== undefined) state.joinable = Boolean(params.joinable);
      const gid = state.gameId || (client && client.gameId);
      if (gid && !params.skipOpen) {
        open(gid, { joinable: state.joinable, connectPush: options.connectPush !== false }).catch(e => {
          state.statusLine = 'Open error: ' + String((e && e.message) || e);
          requestRender();
        });
      } else {
        state.statusLine = 'No Stratego game id — open from lobby (s) or line stratego open <id>.';
        requestRender();
      }
      if (options.chatPollMs !== 0 && !_chatTimer) {
        const ms = Math.max(8000, Number(options.chatPollMs) || 15000);
        _chatTimer = setInterval(() => {
          if (!_closed && state.inputMode !== 'chat') {
            refreshChat({ force: false }).catch(() => {});

            const g = currentGame();
            if (g && (g.status === 'active' || g.status === 'setup') && !_actionBusy && typeof client.getState === 'function') {
              client.getState({ gameId: state.gameId || client.gameId, source: 'tui_poll' }).then(got => {
                if (!_closed && got) { applyGame(got); requestRender(); }
              }).catch(() => {});
            }
          }
        }, ms);
        if (typeof _chatTimer.unref === 'function') _chatTimer.unref();
      }
    },
    onResume() { refreshChat({ force: true }).catch(() => {}); requestRender(); },
    onLeave() {},
    close,
    leaveToLobby,
    handleKey,
    move: doMove,
    submitMoveInput,
    handleBoardEnter,
    autoSetupAndReady: autoSetupAndReadyNow,
    draw: drawActionNow,
    declineDraw: declineDrawNow,
    requestResign,
    confirmResign: confirmResignNow,
    join: joinNow,
    sendChat: sendChatNow,
    refreshChat,
    refreshAll,
  };
  return api;
}

module.exports = {
  renderStratego,
  createStrategoScreen,
  RANK_LETTER,
  TYPE_GLYPH_UNICODE,
  pieceGlyph,
  rankLetter,
  cellDisplayType,
  cellHiddenInfo,
  buildDeploymentRows,
  parseMoveInput,
  normalizeCursorIndex,
  countPieces,
  MAX_CHAT,
};
