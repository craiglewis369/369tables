'use strict';

const { cleanText, truncateVisible, padVisible, composeGrid, borderBox } = require('../ansi.cjs');
const {resolveRenderOpts, leftRight, hr, composeScreenGrid} = require('./common.cjs');
const { chessPieceGlyph, computeCapturedPieces, chessPlayersList, formatPlayerName } = require('../format.cjs');
const { parseCoordinateMove } = require('../../chess-core.cjs');

const FILES = 'abcdefgh';

function squareName(row, col) {
  if (row < 0 || row > 7 || col < 0 || col > 7) return null;
  return FILES[col] + String(8 - row);
}

function squareToRowCol(sq) {
  if (typeof sq !== 'string' || !/^[a-h][1-8]$/i.test(sq)) return null;
  const s = sq.toLowerCase();
  return { row: 8 - Number(s[1]), col: s.charCodeAt(0) - 97 };
}

function cursorSquare(state) {
  const cur = state.cursor || { dr: 4, dc: 4 };
  const row = state.flipped ? (7 - cur.dr) : cur.dr;
  const col = state.flipped ? (7 - cur.dc) : cur.dc;
  return squareName(Math.max(0, Math.min(7, row)), Math.max(0, Math.min(7, col)));
}

function chessTurnText(g) {
  if (!g) return '?';
  const t = g.turn === 'b' ? 'Black (b)' : (g.turn === 'w' ? 'White (w)' : String(g.turn || '?'));
  const mine = (g.turn === 'w' || g.turn === 'b') && g.turn === g.color;
  return mine ? t + ' (you)' : t;
}

function capGlyphs(types, color, ascii) {
  if (!Array.isArray(types) || !types.length) return '(none)';
  return types.map(t => chessPieceGlyph(t, color, ascii)).join('');
}

function sanWrappedLines(history, innerW, maxLines) {
  if (!Array.isArray(history) || !history.length) return ['(no moves yet)'];
  const chunks = [];
  for (let i = 0; i < history.length; i += 2) {
    const n = Math.floor(i / 2) + 1;
    const w = history[i] !== undefined ? String(history[i]) : '';
    const b = history[i + 1] !== undefined ? String(history[i + 1]) : '';
    chunks.push(`${n}.${w}${b ? ' ' + b : ''}`);
  }
  const maxC = Math.max(16, innerW);
  const lines = [];
  let cur = '';
  for (const c of chunks) {
    const cand = cur ? cur + ' ' + c : c;
    if (cand.length <= maxC) { cur = cand; continue; }
    if (cur) lines.push(cur);
    cur = c.length > maxC ? c.slice(0, maxC) : c;
  }
  if (cur) lines.push(cur);
  if (lines.length <= maxLines) return lines;
  const tail = lines.slice(lines.length - maxLines);
  tail[0] = '...' + tail[0].slice(0, Math.max(0, maxC - 3));
  return tail;
}

function chatLineSafe(m, innerW, ascii) {
  let raw;
  if (!m || typeof m !== 'object') raw = cleanText(m);
  else {
    const who = cleanText(m.name || m.username || m.senderName || m.displayName || '?');
    const text = cleanText(m.text !== undefined ? m.text : (m.body !== undefined ? m.body : m.message));
    raw = (who && who !== '?' ? who + ': ' : '') + text;
  }
  return truncateVisible(raw, Math.max(4, innerW));
}

function chatBoxRows(state, innerW, innerH, ascii) {
  const chat = state.chat || { messages: [], canSend: false };
  const msgs = Array.isArray(chat.messages) ? chat.messages : [];
  const supports = state.supportsChat !== false;
  if (!supports) return ['(chat not supported)'].concat(new Array(Math.max(0, innerH - 1)).fill('')).slice(0, innerH);
  const availForMsgs = Math.max(1, innerH - 2);
  const tail = msgs.slice(-availForMsgs).map(m => chatLineSafe(m, innerW, ascii));
  const rows = [];
  for (let i = tail.length; i < availForMsgs; i++) rows.push('');
  rows.push(...tail);
  rows.push(truncateVisible(`${chat.canSend ? 'canSend=true' : 'canSend=false'}${chat.error ? ' err:' + cleanText(chat.error).slice(0, 12) : ''}`, innerW));
  if (state.inputMode === 'chat') {
    const len = String(state.chatInput || '').length;
    rows.push(truncateVisible(`> ${state.chatInput || ''}_ (${len}/120)`, innerW));
  } else {
    rows.push(truncateVisible('[Tab] chat (120 max)', innerW));
  }
  return rows.slice(0, innerH);
}

function renderCompactChess(state, o) {
  const { cols, rows, ascii, p } = o;
  const g = state.game || {};
  const board = Array.isArray(g.board) ? g.board : [];
  const lines = [];
  lines.push(leftRight(p.title('369 TABLES > Chess (compact)'), p.accent ? p.accent(`[${p.theme}]`) : `[${p.theme}]`, cols));
  lines.push(truncateVisible(`ID:${cleanText(g.id || state.gameId || '?')} ${g.status || '?'} v${g.version ?? '?'}`, cols));
  lines.push(truncateVisible(`Turn: ${chessTurnText(g)} Check:${g.check ? 'yes' : 'no'}`, cols));
  for (let r = 0; r < 8; r++) {
    const rowArr = Array.isArray(board[r]) ? board[r] : [];
    const cells = [];
    for (let c = 0; c < 8; c++) {
      const cell = rowArr[c];

      const ch = cell ? chessPieceGlyph(cell.type, cell.color, ascii) : ((r + c) % 2 === 1 ? '.' : ' ');
      cells.push(`[${ch}]`);
    }
    lines.push(truncateVisible(`${8 - r} ${cells.join(' ')}`, cols));
  }

  lines.push(truncateVisible('   ' + FILES.split('').join('   '), cols));
  if (state.inputMode === 'move') lines.push(truncateVisible(`Move: ${state.moveInput}_`, cols));
  else if (state.inputMode === 'chat') lines.push(truncateVisible(`Chat: ${state.chatInput}_ (${String(state.chatInput || '').length}/120)`, cols));
  else lines.push(truncateVisible(`Cur:${cursorSquare(state)} Sel:${state.selected || '-'}`, cols));
  lines.push(truncateVisible(`Status: ${cleanText(state.statusLine || '')}`, cols));
  lines.push(truncateVisible('e2e4+Enter Arrows+Enter Tab:chat Esc:lobby q:quit', cols));
  return composeScreenGrid(lines, cols, rows, ascii);
}

function cell5(l, ch, r) {
  return `${l} ${ch} ${r}`;
}

function isChessCaptureTarget(movesToSq, occupant, moverColor) {
  if (Array.isArray(movesToSq) && movesToSq.some(m => m && (
    m.capture || m.captured || m.capturedPiece ||
    (typeof m.flags === 'string' && (m.flags.includes('c') || m.flags.includes('e')))
  ))) return true;
  return Boolean(occupant && occupant.color && (!moverColor || occupant.color !== moverColor));
}

function renderChess(state = {}, opts = {}) {
  const o = resolveRenderOpts(opts);
  const { cols, rows, ascii, p } = o;
  const g = state.game || null;
  if (cols < 76 || rows < 22 || !g) {
    return renderCompactChess(state, o);
  }

  const board = Array.isArray(g.board) ? g.board : [];
  const flipped = Boolean(state.flipped);
  const curSq = cursorSquare(state);
  const selSq = state.selected || null;
  const legal = Array.isArray(g.legal) ? g.legal : [];

  const fromLegal = selSq ? legal.filter(m => m && m.from === selSq) : [];
  const targetMoves = new Map();
  for (const m of fromLegal) {
    if (!m || !m.to) continue;
    if (!targetMoves.has(m.to)) targetMoves.set(m.to, []);
    targetMoves.get(m.to).push(m);
  }
  const selRc = selSq ? squareToRowCol(selSq) : null;
  const selRowArr = selRc && Array.isArray(board[selRc.row]) ? board[selRc.row] : null;
  const selPiece = selRowArr ? (selRowArr[selRc.col] || null) : null;
  const moverColor = (selPiece && selPiece.color) || g.color || null;

  const lines = [];
  const youColor = g.color === 'b' ? 'Black' : (g.color === 'w' ? 'White' : '?');
  const headTitle = p.title(ascii ? '369 TABLES > Chess' : '369 TABLES ▸ Chess');
  const headInfo = `${cleanText(g.status || '?')} You:${youColor} v${g.version ?? '?'}`;
  lines.push(leftRight(headTitle + ' ' + (p.muted ? p.muted(headInfo) : headInfo), p.accent(`[${p.theme}]`), cols));

  const footerLines = 3;
  const mainH = rows - 1 - footerLines;
  const leftW = 46;
  const rightW = cols - leftW - 1;
  const cellInnerW = leftW - 2;

  const twoLine = mainH >= 20;
  const boardBoxH = twoLine ? Math.min(mainH, 20) : Math.min(mainH, 12);

  const fileLetters = [];
  for (let i = 0; i < 8; i++) fileLetters.push(FILES[flipped ? 7 - i : i]);

  const fileRowPlain = padVisible('    ' + fileLetters.join('    '), cellInnerW);
  const fileRow = p.muted ? p.muted(fileRowPlain) : fileRowPlain;

  const rankLines = [];
  for (let dr = 0; dr < 8; dr++) {
    const br = flipped ? (7 - dr) : dr;
    const rankLabel = String(8 - br);
    const rowArr = Array.isArray(board[br]) ? board[br] : [];
    const glyphCells = [];
    const subCells = [];
    for (let dc = 0; dc < 8; dc++) {
      const bc = flipped ? (7 - dc) : dc;
      const sq = squareName(br, bc);
      const cellObj = rowArr[bc] || null;
      const glyph = cellObj ? chessPieceGlyph(cellObj.type, cellObj.color, ascii) : ((br + bc) % 2 === 1 ? '.' : ' ');
      const sub = cellObj ? chessPieceGlyph(cellObj.type, cellObj.color, true) : ' ';
      const isCur = sq === curSq;
      const isSel = sq === selSq;
      const tMoves = targetMoves.get(sq);
      const isTarget = Boolean(selSq && tMoves && tMoves.length);
      const isCap = isTarget && isChessCaptureTarget(tMoves, cellObj, moverColor);

      let gRaw, sRaw;
      if (isCur) {
        gRaw = cell5('[', glyph, ']');
        sRaw = cell5('[', sub, ']');
      } else if (isTarget && !isSel) {
        gRaw = isCap ? cell5('*', glyph, '*') : cell5('(', glyph, ')');
        sRaw = cell5(' ', sub, ' ');
      } else {
        gRaw = cell5(' ', glyph, ' ');
        sRaw = cell5(' ', sub, ' ');
      }

      let styleFn = s => s;
      if (isSel) {
        styleFn = s => p.sel(s);
      } else if (isCur) {
        styleFn = s => (!p.noColor && p.bold ? p.bold(s) : s);
      } else if (isTarget) {
        styleFn = s => (!p.noColor ? (isCap && p.warn ? p.warn(s) : p.good(s)) : s);
      } else if (cellObj) {
        styleFn = s => (!p.noColor ? (cellObj.color === 'w' ? p.title(s) : (p.accent2 ? p.accent2(s) : p.muted(s))) : s);
      } else if (glyph === '.' && !p.noColor && p.dim) {
        styleFn = s => p.dim(s);
      }
      glyphCells.push(styleFn(gRaw));
      subCells.push(styleFn(sRaw));
    }
    rankLines.push({ glyph: `${rankLabel} ${glyphCells.join('')} ${rankLabel}`, sub: `${rankLabel} ${subCells.join('')} ${rankLabel}` });
  }

  const boardInner = [fileRow];
  for (const r of rankLines) {
    boardInner.push(r.glyph);
    if (twoLine) boardInner.push(r.sub);
  }
  boardInner.push(fileRow);
  const boardBox = borderBox(boardInner, leftW, boardBoxH, { title: flipped ? 'Board (flipped)' : 'Board', ascii, p });

  const leftAll = boardBox.slice(0, mainH);
  const leftExtra = mainH - leftAll.length;
  if (leftExtra >= 4) {
    const legendRows = [
      '[ ] cursor   rev=sel',
      '( ) quiet target',
      '* * capture',
      'sub: K white k black',
      '     (K/Q/R/B/N/P)',
      'ascii: letters only',
    ];
    const legendBox = borderBox(legendRows, leftW, leftExtra, { title: 'Markers', ascii, p });
    leftAll.push(...legendBox);
  }
  while (leftAll.length < mainH) leftAll.push(' '.repeat(leftW));

  const legalH = mainH >= 24 ? 6 : 4;
  const infoH = Math.max(8, Math.min(10, mainH - legalH - 5));
  const chatH = mainH - infoH - legalH;
  const players = chessPlayersList(g.players);
  const whiteP = players.find(pl => pl.color === 'w') || players[0] || {};
  const blackP = players.find(pl => pl.color === 'b') || players[1] || {};
  const cap = computeCapturedPieces(board);
  const hist = Array.isArray(g.history) ? g.history : [];
  const sanBudget = Math.max(1, (infoH - 2) - 5);
  const sanLines = sanWrappedLines(hist, rightW - 4, sanBudget);
  const iRows = [];
  const turnName = g.turn === 'b' ? 'Black' : (g.turn === 'w' ? 'White' : String(g.turn || '?'));
  const myTurn = (g.turn === 'w' || g.turn === 'b') && g.turn === g.color;
  iRows.push(truncateVisible(`Turn: ${turnName}${myTurn ? ' (you)' : ''} Check: ${g.check ? 'YES' : 'no'}`, rightW - 2));
  iRows.push(truncateVisible(`W: ${formatPlayerName(whiteP, '?')} B: ${formatPlayerName(blackP, '?')}${g.botThinking ? ' ..bot' : ''}`, rightW - 2));
  iRows.push(truncateVisible(`Captured by White: ${capGlyphs(cap.capturedByWhite, 'b', ascii)}`, rightW - 2));
  iRows.push(truncateVisible(`Captured by Black: ${capGlyphs(cap.capturedByBlack, 'w', ascii)}`, rightW - 2));
  iRows.push(truncateVisible(`SAN (${hist.length}):`, rightW - 2));
  for (const sl of sanLines) iRows.push(truncateVisible('  ' + sl, rightW - 2));
  while (iRows.length < infoH - 2) iRows.push('');
  const infoBox = borderBox(iRows.slice(0, infoH - 2), rightW, infoH, { title: 'Info / SAN / Captured', ascii, p });

  const lInnerW = rightW - 2;
  const lInnerH = Math.max(1, legalH - 2);
  const lRows = [];
  if (selSq) {
    const targets = Array.from(targetMoves.keys());
    const qCount = targets.filter(t => {
      const rc = squareToRowCol(t);
      const occ = rc && Array.isArray(board[rc.row]) ? board[rc.row][rc.col] : null;
      return !isChessCaptureTarget(targetMoves.get(t), occ, moverColor);
    }).length;
    const capCount = targets.length - qCount;
    lRows.push(truncateVisible(`From ${selSq}: ${targets.length ? targets.join(' ') : '(no legal targets)'}`, lInnerW));
    if (lInnerH >= 2 && targets.length) {
      lRows.push(truncateVisible(`quiet:${qCount} cap:${capCount}`, lInnerW));
    }
    for (const m of fromLegal) {
      if (lRows.length >= lInnerH) break;
      lRows.push(truncateVisible(`  ${m.from}${m.to}${m.promotion ? '=' + m.promotion : ''}`, lInnerW));
    }
  } else {
    lRows.push(truncateVisible(`Legal moves: ${legal.length}`, lInnerW));
    for (const m of legal) {
      if (lRows.length >= lInnerH) break;
      lRows.push(truncateVisible(`  ${m.from}${m.to}${m.promotion ? '=' + m.promotion : ''}`, lInnerW));
    }
  }
  while (lRows.length < lInnerH) lRows.push('');
  const legalBox = borderBox(lRows.slice(0, lInnerH), rightW, legalH, { title: selSq ? `Legal from ${selSq}` : 'Legal preview', ascii, p });

  const cRows = chatBoxRows(state, lInnerW, Math.max(1, chatH - 2), ascii);
  const chatBox = borderBox(cRows, rightW, chatH, { title: `Chat (${(state.chat && state.chat.messages ? state.chat.messages.length : 0)})`, ascii, p });
  const rightAll = infoBox.concat(legalBox, chatBox).slice(0, mainH);
  while (rightAll.length < mainH) rightAll.push(' '.repeat(rightW));

  for (let i = 0; i < mainH; i++) {
    lines.push(padVisible(leftAll[i] || '', leftW) + ' ' + padVisible(rightAll[i] || '', rightW));
  }

  const busyTag = state.busy ? '[busy] ' : '';
  lines.push(truncateVisible(`Status: ${busyTag}${cleanText(state.statusLine || 'Ready.')}`, cols));
  if (state.inputMode === 'move') {
    lines.push(truncateVisible(`Move input: ${cleanText(state.moveInput || '')}_  (Enter: move e2e4 | Esc: cancel)`, cols));
  } else if (state.inputMode === 'chat') {
    const len = String(state.chatInput || '').length;
    const s = `Chat input: ${cleanText(state.chatInput || '')}_  (${len}/120 | Enter: send | Esc: unfocus)`;
    lines.push(truncateVisible(len > 120 && p.bad ? p.bad(s) : s, cols));
  } else {
    lines.push(truncateVisible(`Cur:${curSq} Sel:${selSq || '-'}  []=cur rev=sel ()=quiet *=cap`, cols));
  }
  lines.push(truncateVisible('Arrows:cur Enter:sel e2e4 Tab:chat r:ref v:flip Esc:lobby t:theme q:quit', cols));

  return composeScreenGrid(lines, cols, rows, ascii);
}

function createChessScreen(ctx, options = {}) {
  const { backend } = ctx;
  const handle = options.handle || backend.openChess({ connectPush: options.connectPush !== false });
  const supportsChat = Boolean(handle && typeof handle.getChat === 'function' && typeof handle.sendChat === 'function');
  let _closed = false;
  let _actionBusy = false;
  let _chatTimer = null;
  let _lastChatFetchMs = 0;
  let unsubState = null;

  const state = {
    gameId: options.gameId || (handle && handle.gameId) || null,
    game: (handle && handle.store && handle.store.game) || null,
    syncText: handle && typeof handle.syncLabel === 'function' ? handle.syncLabel() : '',
    supportsChat,
    chat: { messages: [], canSend: false, loaded: false, error: null },
    inputMode: 'none',
    moveInput: '',
    chatInput: '',
    selected: null,
    cursor: { dr: 6, dc: 4 },
    flipped: false,
    autoFlippedOnce: false,
    busy: false,
    statusLine: 'Initializing Chess...',
    lastError: null,
  };

  state.cursor = { dr: 6, dc: 4 };

  function currentGame() {
    return state.game || (handle && handle.store && handle.store.game) || null;
  }

  function applyGame(g) {
    const gg = (g && typeof g === 'object' && (Array.isArray(g.board) || g.id)) ? g : (handle && handle.store && handle.store.game);
    if (gg) {
      state.game = gg;
      if (!state.autoFlippedOnce && gg.color) {
        state.flipped = gg.color === 'b';
        if (state.flipped) {

          const curB = squareToRowCol('e7') || { row: 1, col: 4 };
          state.cursor = { dr: state.flipped ? 7 - curB.row : curB.row, dc: state.flipped ? 7 - curB.col : curB.col };
        }
        state.autoFlippedOnce = true;
      }
    }
  }

  function render(opts = {}) {
    return renderChess(state, { ...ctx.renderDefaults(), ...opts });
  }

  async function refreshChat({ force = false } = {}) {
    if (_closed || !supportsChat || !state.gameId) return { ok: false };
    const now = Date.now();
    if (!force && now - _lastChatFetchMs < 2000) return { ok: true, skipped: true };
    _lastChatFetchMs = now;
    try {
      const r = await handle.getChat({});
      if (_closed) return r;
      if (r && r.ok) {
        state.chat = { messages: r.messages || [], canSend: Boolean(r.canSend), loaded: true, error: null };
      } else {
        state.chat.error = (r && (r.error || r.message)) || 'chat_error';
      }
      ctx.requestRender();
      return r;
    } catch (e) {
      state.chat.error = String((e && e.message) || e);
      return { ok: false, error: state.chat.error };
    }
  }

  async function doMove(moveSpec) {
    if (_closed) return { ok: false, error: 'screen_closed' };
    let spec = moveSpec;
    if (typeof moveSpec === 'string') {
      const p = parseCoordinateMove(moveSpec);
      if (!p.ok) {
        state.statusLine = `Invalid move notation "${moveSpec}": use e2e4 (or e7e8q).`;
        state.lastError = p.error;
        ctx.requestRender();
        return { ok: false, error: p.error, message: state.statusLine };
      }
      spec = { from: p.from, to: p.to, promotion: p.promotion || '' };
    }
    if (!spec || !spec.from || !spec.to) {
      state.statusLine = 'Move needs from and to squares (e.g. e2e4).';
      ctx.requestRender();
      return { ok: false, error: 'move_not_specified' };
    }
    if (_actionBusy) {
      state.statusLine = 'Move already in flight...';
      ctx.requestRender();
      return { ok: false, error: 'busy' };
    }

    const legal = Array.isArray(currentGame() && currentGame().legal) ? currentGame().legal : [];
    if (!spec.promotion) {
      const promos = legal.filter(m => m.from === spec.from && m.to === spec.to && m.promotion).map(m => m.promotion);
      if (promos.length && !promos.includes('')) spec.promotion = 'q';
    }

    _actionBusy = true;
    state.busy = true;
    state.statusLine = `Moving ${spec.from}${spec.to}${spec.promotion ? spec.promotion : ''}...`;
    ctx.requestRender();
    let r;
    try {
      r = await handle.move({ from: spec.from, to: spec.to, promotion: spec.promotion || '' }, {});
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) };
    } finally {
      _actionBusy = false;
      state.busy = false;
    }
    if (_closed) return r;
    applyGame(r && r.game);
    const g = currentGame() || {};
    const tag = `${spec.from}${spec.to}${spec.promotion ? spec.promotion : ''}`;
    if (r && r.ok) {
      state.statusLine = `Move ok: ${tag} | v${g.version} | turn=${g.turn || '?'}${g.check ? ' | CHECK' : ''} | history=${Array.isArray(g.history) ? g.history.length : '?'}`;
      state.lastError = null;
      state.selected = null;
    } else {
      state.statusLine = `Move failed: ${(r && (r.error || 'error')) || 'unknown'}${r && r.message ? ' | ' + r.message : ''}`;
      state.lastError = state.statusLine;
    }
    ctx.requestRender();
    refreshChat({ force: false }).catch(() => {});
    return r;
  }

  async function submitMoveInput(text) {
    const raw = String(text === undefined ? state.moveInput : text || '').trim();
    const p = parseCoordinateMove(raw);
    if (!p.ok) {
      state.statusLine = `Move input: could not parse "${raw}" — use e2e4 or e7e8q.`;
      state.lastError = p.error || 'invalid_move';
      ctx.requestRender();
      return { ok: false, error: p.error };
    }
    state.inputMode = 'none';
    state.moveInput = '';
    return doMove({ from: p.from, to: p.to, promotion: p.promotion || '' });
  }

  async function handleBoardEnter() {
    const curSq = cursorSquare(state);
    if (!state.selected) {
      state.selected = curSq;
      const legal = Array.isArray(currentGame() && currentGame().legal) ? currentGame().legal : [];
      const nTargets = new Set(legal.filter(m => m.from === curSq).map(m => m.to)).size;
      state.statusLine = `Selected ${curSq} (${nTargets} legal targets) — move cursor & Enter, or Esc to lobby.`;
      ctx.requestRender();
      return { ok: true, selected: curSq };
    }
    const sel = state.selected;
    if (sel === curSq) {
      state.selected = null;
      state.statusLine = `Deselected ${sel}.`;
      ctx.requestRender();
      return { ok: true, deselected: sel };
    }
    const legal = Array.isArray(currentGame() && currentGame().legal) ? currentGame().legal : [];
    const match = legal.find(m => m.from === sel && m.to === curSq);
    if (!match && legal.length > 0) {

      const g = currentGame() || {};
      const rc = squareToRowCol(curSq);
      const occupant = rc && Array.isArray(g.board) && Array.isArray(g.board[rc.row]) ? g.board[rc.row][rc.col] : null;
      if (occupant && occupant.color === g.color) {
        state.selected = curSq;
        state.statusLine = `Switched selection to ${curSq} (${sel}>${curSq} not legal).`;
      } else {
        state.statusLine = `Illegal target ${sel}>${curSq} — pick a legal destination or type coordinate move.`;
        state.lastError = 'illegal_target';
      }
      ctx.requestRender();
      return { ok: false, error: 'illegal_target' };
    }
    const promotion = match && match.promotion ? match.promotion : undefined;
    return doMove({ from: sel, to: curSq, promotion });
  }

  async function sendChatNow() {
    if (_closed) return { ok: false, error: 'screen_closed' };
    if (!supportsChat) {
      state.statusLine = 'Table chat is not supported by this game client.';
      ctx.requestRender();
      return { ok: false, error: 'chat_unsupported' };
    }
    const text = String(state.chatInput || '');
    state.statusLine = 'Sending table chat...';
    ctx.requestRender();
    let r;
    try {
      r = await handle.sendChat(text, {});
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) };
    }
    if (_closed) return r;
    if (r && r.ok) {
      state.chat = { messages: r.messages || state.chat.messages, canSend: r.canSend !== undefined ? Boolean(r.canSend) : state.chat.canSend, loaded: true, error: null };
      state.chatInput = '';
      state.statusLine = `Chat sent (${text.length}/120 chars).`;
    } else {
      state.statusLine = `Chat not sent: ${(r && (r.message || r.error)) || 'error'}`;
      state.lastError = (r && r.error) || 'chat_send_failed';
    }
    ctx.requestRender();
    return r;
  }

  async function refreshAll() {
    if (_closed) return;
    state.statusLine = 'Refreshing chess position and chat...';
    ctx.requestRender();
    try {
      const r = await handle.getState({ gameId: state.gameId || handle.gameId, forceUnbound: true });
      if (r && r.ok) {
        applyGame(r.game);
        state.statusLine = `Refreshed v${state.game ? state.game.version : '?'} (turn ${state.game && state.game.turn}).`;
      } else {
        state.statusLine = `Refresh failed: ${(r && (r.error || r.message)) || 'error'}`;
      }
    } catch (e) {
      state.statusLine = 'Refresh error: ' + String((e && e.message) || e);
    }
    await refreshChat({ force: true });
    ctx.requestRender();
  }

  async function leaveToLobby() {
    await close();
    if (ctx.goLobby) await ctx.goLobby({ quiet: true, forceRefresh: true });
  }

  async function close() {
    if (_closed) return;
    _closed = true;
    if (_chatTimer) { clearInterval(_chatTimer); _chatTimer = null; }
    if (typeof unsubState === 'function') { try { unsubState(); } catch (_) {} unsubState = null; }
    if (handle && options.ownsHandle !== false) {
      try { await handle.close('chess_screen_close'); } catch (_) {}
    }
  }

  if (typeof handle.onState === 'function') {
    unsubState = handle.onState(() => {
      if (_closed) return;
      if (handle.store && handle.store.game) applyGame(handle.store.game);
      if (typeof handle.syncLabel === 'function') {
        try { state.syncText = handle.syncLabel(); } catch (_) {}
      }
      ctx.requestRender();
      refreshChat({ force: false }).catch(() => {});
    });
  }

  function moveCursor(drDelta, dcDelta) {
    const c = state.cursor || { dr: 6, dc: 4 };
    state.cursor = {
      dr: Math.max(0, Math.min(7, c.dr + drDelta)),
      dc: Math.max(0, Math.min(7, c.dc + dcDelta)),
    };
    ctx.requestRender();
  }

  return {
    id: 'chess',
    state,
    handle,
    render,
    isEditing: () => !_closed && state.inputMode !== 'none',
    cursorSquare: () => cursorSquare(state),
    move: doMove,
    submitMoveInput,
    sendChat: sendChatNow,
    refreshChat,
    refreshAll,
    leaveToLobby,
    onEnter(params = {}) {
      if (params.gameId) state.gameId = params.gameId;
      state.statusLine = state.gameId ? 'Loading Chess game...' : 'No game id — create or open a Chess game from lobby.';
      ctx.requestRender();
      (async () => {
        if (state.gameId) {
          try {
            const r = await handle.load(state.gameId, { connectPush: options.connectPush !== false });
            applyGame(r && r.game);
            if (r && r.ok) {
              const g = currentGame() || {};
              state.statusLine = g.status === 'waiting'
                ? 'Waiting for opponent — share table or play bot from lobby (c).'
                : `Loaded v${g.version} | Turn: ${chessTurnText(g)} | type e2e4 or arrows+Enter`;
            } else {
              state.statusLine = `Load warning: ${(r && (r.message || r.error)) || 'state_fetch_failed'}`;
            }
          } catch (e) {
            state.statusLine = 'Load error: ' + String((e && e.message) || e);
          }
          await refreshChat({ force: true });
        }
        ctx.requestRender();
      })().catch(() => {});

      if (options.chatPollMs !== 0) {
        const ms = Math.max(8000, Number(options.chatPollMs) || 15000);
        _chatTimer = setInterval(() => {
          if (!_closed && state.inputMode !== 'chat') refreshChat({ force: false }).catch(() => {});
        }, ms);
        if (typeof _chatTimer.unref === 'function') _chatTimer.unref();
      }
    },
    onResume() {
      refreshChat({ force: true }).catch(() => {});
      ctx.requestRender();
    },
    onLeave() {},
    close,
    async handleKey(ev) {
      if (_closed || !ev) return;
      if (ev.type === 'paste') {
        const txt = String(ev.text || '').replace(/[\u0000-\u001f\u007f]/g, ' ');
        if (state.inputMode === 'move') state.moveInput = (state.moveInput + txt).slice(0, 16);
        else if (state.inputMode === 'chat') state.chatInput = (state.chatInput + txt).replace(/\s+/g, ' ').slice(0, 200);
        else if (/^[a-h][1-8][a-h][1-8][qrbnQRBN]?$/i.test(txt.trim())) {
          state.inputMode = 'move';
          state.moveInput = txt.trim().slice(0, 16);
        }
        ctx.requestRender();
        return;
      }
      if (ev.name === 'esc') {
        if (state.inputMode !== 'none') {
          state.inputMode = 'none';
          state.moveInput = '';
          state.statusLine = 'Input cancelled.';
          ctx.requestRender();
        } else {
          await leaveToLobby();
        }
        return;
      }

      if (state.inputMode === 'move') {
        if (ev.name === 'enter') { await submitMoveInput(state.moveInput); return; }
        if (ev.name === 'backspace') { state.moveInput = Array.from(state.moveInput).slice(0, -1).join(''); ctx.requestRender(); return; }
        if (ev.name === 'char' && ev.ch) {
          state.moveInput = (state.moveInput + ev.ch.replace(/[\u0000-\u001f\u007f]/g, '')).slice(0, 16);
          ctx.requestRender();
        }
        return;
      }

      if (state.inputMode === 'chat') {
        if (ev.name === 'enter') { await sendChatNow(); return; }
        if (ev.name === 'backspace') { state.chatInput = Array.from(state.chatInput).slice(0, -1).join(''); ctx.requestRender(); return; }
        if (ev.name === 'char' && ev.ch) {
          state.chatInput = (state.chatInput + ev.ch.replace(/[\u0000-\u001f\u007f]/g, ' ')).slice(0, 200);
          ctx.requestRender();
        }
        return;
      }

      if (ev.name === 'up') { moveCursor(-1, 0); return; }
      if (ev.name === 'down') { moveCursor(1, 0); return; }
      if (ev.name === 'left') { moveCursor(0, -1); return; }
      if (ev.name === 'right') { moveCursor(0, 1); return; }
      if (ev.name === 'enter') { await handleBoardEnter(); return; }
      if (ev.name === 'tab') { if (supportsChat) { state.inputMode = 'chat'; ctx.requestRender(); } return; }

      if (ev.name === 'char' && ev.ch) {
        const c = ev.ch;

        if (/^[a-hA-H]$/.test(c)) {
          state.inputMode = 'move';
          state.moveInput = c.toLowerCase();
          ctx.requestRender();
          return;
        }
        if (c === 'm' || c === ':') { state.inputMode = 'move'; state.moveInput = ''; ctx.requestRender(); return; }
        if (c === '/') { if (supportsChat) { state.inputMode = 'chat'; ctx.requestRender(); } return; }
        if (c === 't') { if (ctx.cycleTheme) ctx.cycleTheme(); return; }
        if (c === '?') { if (ctx.showHelp) ctx.showHelp('chess'); return; }
        if (c === 'q') { if (ctx.quitKeepSession) ctx.quitKeepSession(); return; }
        if (c === 'r' || c === 'R' || c === 'u' || c === 'U') { await refreshAll(); return; }
        if (c === 'v' || c === 'V') {
          state.flipped = !state.flipped;
          state.statusLine = `Board ${state.flipped ? 'flipped (Black view)' : 'unflipped (White view)'}.`;
          ctx.requestRender();
          return;
        }
      }
    },
  };
}

module.exports = {
  renderChess,
  createChessScreen,
  squareName,
  squareToRowCol,
  cursorSquare,
};
