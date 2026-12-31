'use strict';

const { cleanText, truncateVisible, padVisible, composeGrid, borderBox } = require('../ansi.cjs');
const {resolveRenderOpts, leftRight, hr, composeScreenGrid} = require('./common.cjs');
const { formatBgMoveLabel, formatBgMoveLine, parseBgMoveInput } = require('../format.cjs');

function playersArr(g) {
  if (!g || !g.players) return [];
  if (Array.isArray(g.players)) return g.players.filter(Boolean);
  if (typeof g.players === 'object') return Object.values(g.players).filter(Boolean);
  return [];
}

function playerName(p, fallback) {
  if (!p || typeof p !== 'object') return fallback;
  return cleanText(p.name || p.displayName || p.username || fallback);
}

function barVal(g, seat) {
  return Array.isArray(g && g.bar) && g.bar[seat] !== undefined ? Number(g.bar[seat]) || 0 : 0;
}

function offVal(g, seat) {
  return Array.isArray(g && g.off) && g.off[seat] !== undefined ? Number(g.off[seat]) || 0 : 0;
}

function reviewRemainingMs(g, nowMs = Date.now()) {
  if (!g || !g.rollReview) return 0;
  const until = Number(g.rollReview.until);
  return Number.isFinite(until) && until > nowMs ? until - nowMs : 0;
}

function bgTurnLabel(g) {
  if (!g) return 'unknown';
  const players = playersArr(g);
  const n0 = playerName(players[0], 'Player 0');
  const n1 = playerName(players[1], 'Player 1');
  if (g.status === 'waiting') return 'Waiting for opponent';
  if (g.status && g.status !== 'active') return `Game ${g.status}`;
  if (g.opening) {
    const seat = g.seat;
    if (seat === 0 || seat === 1) return `Opening roll (your die ${g.opening.dice && g.opening.dice[seat] != null ? g.opening.dice[seat] : '-'})`;
    return 'Opening roll';
  }
  if (g.turn === 0 || g.turn === 1) {
    const isYou = g.seat === g.turn;
    const who = g.turn === 0 ? n0 : n1;
    return isYou ? `You (seat ${g.turn})` : `${who} (seat ${g.turn})`;
  }
  return `turn=${String(g.turn)}`;
}

function diceLabel(g, ascii) {
  if (!g) return '(none)';
  if (g.opening && Array.isArray(g.opening.dice) && !Array.isArray(g.dice)) {
    return 'open ' + g.opening.dice.map(d => `[${d == null ? '-' : d}]`).join('');
  }
  const d = Array.isArray(g.dice) ? g.dice : [];
  if (!d.length) {
    if (g.opening && Array.isArray(g.opening.dice)) return 'open ' + g.opening.dice.map(x => `[${x == null ? '-' : x}]`).join('');
    return ascii ? '(not rolled)' : '(not rolled)';
  }
  return d.map(x => `[${x}]`).join('');
}

function checkerGlyph(seat, ascii) {
  if (seat === 0) return ascii ? 'O' : '●';
  return ascii ? 'X' : '○';
}

function slotFit(str, slotW) {
  const s = String(str || '');
  const w = Math.max(1, slotW);
  if (s.length >= w) return s.slice(0, w);
  const pad = w - s.length;
  const left = Math.floor(pad / 2);
  return ' '.repeat(left) + s + ' '.repeat(pad - left);
}

function pointStackCell(count, seat, stackIdx, fromTop, slotW, ascii, p) {
  const w = Math.max(1, slotW);

  if (count === 0) return ' '.repeat(w);
  if (stackIdx === 0 && count > 5) {
    const badge = `(${count})`.slice(0, w);
    const plain = slotFit(badge, w);
    return p && !p.noColor ? (seat === 0 ? p.accent(plain) : p.warn(plain)) : plain;
  }
  if (stackIdx >= 5) return ' '.repeat(w);
  const glyph = checkerGlyph(seat, ascii);
  const cell = slotFit(glyph, w);
  if (p && !p.noColor) return seat === 0 ? p.accent(cell) : p.warn(cell);
  return cell;
}

function boardInnerLines(g, innerW, ascii, p) {
  const board = g && Array.isArray(g.board) ? g.board : new Array(24).fill(0);
  const slotW = Math.max(2, Math.floor((innerW - 2) / 12));

  const topIdx = [];
  for (let i = 12; i <= 23; i++) topIdx.push(i);
  const botIdx = [];
  for (let i = 11; i >= 0; i--) botIdx.push(i);

  const lines = [];

  lines.push(p.muted ? p.muted(topIdx.map(i => slotFit(String(i + 1), slotW)).join('')) : topIdx.map(i => slotFit(String(i + 1), slotW)).join(''));

  for (let s = 0; s < 5; s++) {
    const row = topIdx.map(i => {
      const v = Number(board[i]) || 0;
      const seat = v > 0 ? 0 : (v < 0 ? 1 : -1);
      return pointStackCell(Math.abs(v), seat, s, true, slotW, ascii, p);
    }).join('');
    lines.push(row);
  }

  lines.push(truncateVisible(`Bar: ${barVal(g, 0)}/${barVal(g, 1)}   Off: ${offVal(g, 0)}/${offVal(g, 1)}`, innerW));

  lines.push(truncateVisible(`Dice: ${diceLabel(g, ascii)}`, innerW));

  const legalN = g && Array.isArray(g.legal) ? g.legal.length : 0;
  const extra = g && g.doubleOffer ? ' | double offered' : (reviewRemainingMs(g) > 0 ? ' | roll review' : '');
  lines.push(truncateVisible(`Legal: ${legalN} moves${extra}`, innerW));

  for (let s = 4; s >= 0; s--) {
    const row = botIdx.map(i => {
      const v = Number(board[i]) || 0;
      const seat = v > 0 ? 0 : (v < 0 ? 1 : -1);
      return pointStackCell(Math.abs(v), seat, s, false, slotW, ascii, p);
    }).join('');
    lines.push(row);
  }

  lines.push(p.muted ? p.muted(botIdx.map(i => slotFit(String(i + 1), slotW)).join('')) : botIdx.map(i => slotFit(String(i + 1), slotW)).join(''));

  const players = playersArr(g || {});
  const n0 = truncateVisible(playerName(players[0], 'seat0'), 14);
  const n1 = truncateVisible(playerName(players[1], 'seat1'), 14);
  lines.push(truncateVisible(`${checkerGlyph(0, ascii)}=${n0}  ${checkerGlyph(1, ascii)}=${n1}`, innerW));

  return lines.slice(0, 16);
}

function chatLineSafe(m, innerW, ascii) {
  const raw = (() => {
    if (!m || typeof m !== 'object') return cleanText(m);
    const who = cleanText(m.name || m.username || m.senderName || m.displayName || '?');
    const text = cleanText(m.text !== undefined ? m.text : (m.body !== undefined ? m.body : m.message));
    return (who && who !== '?' ? who + ': ' : '') + text;
  })();
  const s = truncateVisible(raw, Math.max(4, innerW));
  return ascii ? s.replace(/…/g, '...') : s;
}

function windowSlice(arr, sel, winSize) {
  const n = arr.length;
  const w = Math.max(0, winSize);
  if (w === 0) return { slice: [], start: 0 };
  if (n <= w) return { slice: arr.slice(), start: 0 };
  const start = Math.max(0, Math.min(n - w, sel >= w ? sel - w + 1 : 0));
  return { slice: arr.slice(start, start + w), start };
}

function buildChatBoxLines(state, innerW, innerH, ascii, p) {
  const chat = state.chat || { messages: [], canSend: false };
  const msgs = Array.isArray(chat.messages) ? chat.messages : [];
  const supports = state.supportsChat !== false;
  const rows = [];
  if (!supports) {
    rows.push('(chat not supported by handle)');
  } else {
    const availForMsgs = Math.max(1, innerH - 2);
    const tail = msgs.slice(-availForMsgs);
    for (const m of tail) rows.push(chatLineSafe(m, innerW, ascii));
    while (rows.length < innerH - 2) rows.unshift('');

    while (rows.length > innerH - 2) rows.shift();
    const canSendStr = chat.canSend ? 'canSend=true' : 'canSend=false';
    rows.push(truncateVisible(`${canSendStr}${chat.error ? ' err:' + cleanText(chat.error).slice(0, 12) : ''}`, innerW));
    if (state.inputMode === 'chat') {
      const inLen = String(state.chatInput || '').length;
      const inp = `> ${state.chatInput || ''}_ (${inLen}/120)`;
      rows.push(truncateVisible(inLen > 120 && p.bad ? p.bad(inp) : inp, innerW));
    } else {
      rows.push(truncateVisible('[Tab] chat input', innerW));
    }
  }
  return rows.slice(0, innerH);
}

function renderCompactBackgammon(state, o) {
  const { cols, rows, ascii, p } = o;
  const g = state.game || {};
  const b = Array.isArray(g.board) ? g.board : [];
  const lines = [];
  lines.push(leftRight(p.title(ascii ? '369 TABLES > Backgammon (compact)' : '369 TABLES > Backgammon (compact)'), `[${p.theme}]`, cols));
  lines.push(truncateVisible(`ID:${cleanText(g.id || state.gameId || '?')} st:${g.status || '?'} v:${g.version ?? '?'} seat:${g.seat ?? '?'}`, cols));
  lines.push(truncateVisible(`Turn: ${bgTurnLabel(g)} | Dice: ${diceLabel(g, true)}`, cols));
  lines.push(truncateVisible(`Bar ${barVal(g, 0)}/${barVal(g, 1)} Off ${offVal(g, 0)}/${offVal(g, 1)} | ${checkerGlyph(0, true)}=+ seat0 ${checkerGlyph(1, true)}=- seat1`, cols));
  for (let r = 0; r < 4; r++) {
    const seg = [];
    for (let i = r * 6; i < r * 6 + 6; i++) {
      const v = Number(b[i]) || 0;
      seg.push(`${i + 1}:${v > 0 ? '+' + v : v}`);
    }
    lines.push(truncateVisible(seg.join(' '), cols));
  }
  const legal = Array.isArray(g.legal) ? g.legal : [];
  lines.push(truncateVisible(`Legal (${legal.length}) [sel ${(state.selectedMove || 0) + 1}]:`, cols));
  for (let i = 0; i < Math.min(3, legal.length); i++) {
    lines.push(truncateVisible(` ${i === (state.selectedMove || 0) ? '>' : ' '} ${formatBgMoveLine(legal[i], i + 1)}`, cols));
  }
  if (state.inputMode === 'move') lines.push(truncateVisible(`Move: ${state.moveInput}_`, cols));
  else if (state.inputMode === 'chat') lines.push(truncateVisible(`Chat: ${state.chatInput}_ (${String(state.chatInput || '').length}/120)`, cols));
  lines.push(truncateVisible(`Status: ${cleanText(state.statusLine || '')}`, cols));
  lines.push(truncateVisible('r:roll Arrows:sel Enter:move m:type Tab:chat Esc:lobby q:quit', cols));
  return composeScreenGrid(lines, cols, rows, (typeof ascii !== "undefined" ? ascii : o.ascii));
}

function renderBackgammon(state = {}, opts = {}) {
  const o = resolveRenderOpts(opts);
  const { cols, rows, ascii, p } = o;
  const g = state.game || null;

  if (cols < 78 || rows < 22 || !g) {

    return renderCompactBackgammon(state, o);
  }

  const lines = [];
  lines.push(leftRight(p.title(ascii ? '369 TABLES > Backgammon' : '369 TABLES ▸ Backgammon'), p.accent(`[${p.theme}]`), cols));
  const idShort = cleanText(g.id || state.gameId || '?');
  const sync = cleanText(state.syncText || (state.isRest ? 'REST' : ''));
  lines.push(truncateVisible(`Game ${idShort} | ${g.status || '?'} | Seat ${g.seat !== undefined && g.seat !== null ? g.seat : '?'} | Turn: ${bgTurnLabel(g)} | v${g.version ?? '?'}${sync ? ' | ' + sync : ''}`, cols));
  lines.push(hr(cols, ascii, p));

  const footerLines = 3;
  const mainH = Math.max(8, rows - 3 - footerLines);
  const boardW = Math.min(cols - 26, Math.max(40, Math.floor((cols - 1) * 0.56)));
  const rightW = cols - boardW - 1;

  const bLines = boardInnerLines(g, boardW - 2, ascii, p);
  const boardBox = borderBox(bLines, boardW, mainH, { title: 'Board (points 1-24)', ascii, p });

  const legal = Array.isArray(g.legal) ? g.legal : [];
  const sel = Math.max(0, Math.min(Math.max(0, legal.length - 1), Number(state.selectedMove) || 0));
  const legalH = Math.max(6, Math.floor(mainH * 0.56));
  const chatH = Math.max(4, mainH - legalH);

  const rawLegalWin = Math.max(0, legalH - 2);
  const legalWinSize = legal.length > rawLegalWin ? Math.max(1, rawLegalWin - 1) : rawLegalWin;
  const { slice, start } = windowSlice(legal, sel, legalWinSize);
  const lRows = slice.map((m, i) => {
    const idx = start + i;
    const isCur = idx === sel;
    const txt = `${isCur ? '>' : ' '} ${formatBgMoveLine(m, idx + 1)}`;
    const t = truncateVisible(txt, rightW - 2);
    return isCur && !p.noColor ? p.sel(t) : t;
  });
  if (!legal.length) lRows.push(p.muted ? p.muted('  (none - roll or wait)') : '  (none - roll or wait)');
  else if (legal.length > rawLegalWin) lRows.push(truncateVisible(`  (${Math.min(sel + 1, legal.length)}/${legal.length})`, rightW - 2));

  const legalBox = borderBox(lRows, rightW, legalH, { title: `Legal moves (${legal.length})`, ascii, p });
  const cRows = buildChatBoxLines(state, rightW - 2, chatH - 2, ascii, p);
  const chatBox = borderBox(cRows, rightW, chatH, { title: `Table chat (${(state.chat && state.chat.messages ? state.chat.messages.length : 0)})`, ascii, p });
  const rightAll = legalBox.concat(chatBox).slice(0, mainH);
  while (rightAll.length < mainH) rightAll.push(' '.repeat(rightW));

  for (let i = 0; i < mainH; i++) {
    lines.push(padVisible(boardBox[i] || '', boardW) + ' ' + padVisible(rightAll[i] || '', rightW));
  }

  const busyTag = state.busy ? '[busy] ' : '';
  lines.push(truncateVisible(`Status: ${busyTag}${cleanText(state.statusLine || 'Ready.')}`, cols));
  if (state.inputMode === 'move') {
    lines.push(truncateVisible(`Move input: ${cleanText(state.moveInput || '')}_  (Enter: submit | Esc: cancel | e.g. 3 or 8/3 or bar/4 or 5/off)`, cols));
  } else if (state.inputMode === 'chat') {
    const len = String(state.chatInput || '').length;
    const s = `Chat input: ${cleanText(state.chatInput || '')}_  (${len}/120 | Enter: send | Esc: unfocus)`;
    lines.push(truncateVisible(len > 120 && p.bad ? p.bad(s) : s, cols));
  } else {
    lines.push(truncateVisible('Mode: keys | Type 1-9 for move index, m for from/to, r to roll, Tab for chat', cols));
  }
  lines.push(truncateVisible('r:roll Arrows:legal Enter:move m:type Tab:chat u:ref Esc:lobby t:theme q:quit', cols));

  return composeScreenGrid(lines, cols, rows, (typeof ascii !== "undefined" ? ascii : o.ascii));
}

function createBackgammonScreen(ctx, options = {}) {
  const { backend } = ctx;
  const handle = options.handle || backend.openBackgammon({ connectPush: options.connectPush !== false });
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
    isRest: Boolean(handle && handle.isRest),
    supportsChat,
    chat: { messages: [], canSend: false, loaded: false, error: null },
    inputMode: 'none',
    moveInput: '',
    chatInput: '',
    selectedMove: 0,
    busy: false,
    statusLine: 'Initializing Backgammon...',
    lastError: null,
  };

  function currentGame() {
    return state.game || (handle && handle.store && handle.store.game) || null;
  }

  function legalList() {
    const g = currentGame();
    return g && Array.isArray(g.legal) ? g.legal : [];
  }

  function clampSelection() {
    const n = legalList().length;
    if (!n) state.selectedMove = 0;
    else if (state.selectedMove < 0 || state.selectedMove >= n) state.selectedMove = Math.max(0, Math.min(n - 1, state.selectedMove));
  }

  function applyGame(g) {
    if (g && typeof g === 'object' && (Array.isArray(g.board) || g.id)) {
      state.game = g;
      clampSelection();
    } else if (handle && handle.store && handle.store.game) {
      state.game = handle.store.game;
      clampSelection();
    }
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

  function render(opts = {}) {
    return renderBackgammon(state, { ...ctx.renderDefaults(), ...opts });
  }

  async function doRoll() {
    if (_closed) return { ok: false, error: 'screen_closed' };
    if (_actionBusy) { state.statusLine = 'Action already in flight...'; ctx.requestRender(); return { ok: false, error: 'busy' }; }
    _actionBusy = true;
    state.busy = true;
    state.statusLine = 'Rolling dice...';
    ctx.requestRender();
    let r;
    try {
      r = await handle.roll({});
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) };
    } finally {
      _actionBusy = false;
      state.busy = false;
    }
    if (_closed) return r;
    applyGame((r && (r.game || r.actionGame)) || null);
    const g = currentGame() || {};
    if (r && r.ok) {
      const dl = Array.isArray(g.dice) ? g.dice.join(',') : (r.dice ? JSON.stringify(r.dice) : '');
      state.statusLine = `Rolled! Dice: ${dl || '(see board)'} | legal=${Array.isArray(g.legal) ? g.legal.length : 0} | v${g.version}`;
      state.lastError = null;
    } else {
      state.statusLine = `Roll failed: ${(r && (r.error || 'error')) || 'unknown'}${r && r.message ? ' | ' + r.message : ''}`;
      state.lastError = state.statusLine;
    }
    state.inputMode = 'none';
    ctx.requestRender();
    refreshChat({ force: false }).catch(() => {});
    return r;
  }

  async function doMove(moveSpec) {
    if (_closed) return { ok: false, error: 'screen_closed' };
    if (!moveSpec || moveSpec.from === undefined || moveSpec.to === undefined) {
      state.statusLine = 'Move requires from/to (or a legal move index).';
      ctx.requestRender();
      return { ok: false, error: 'move_not_specified' };
    }
    if (_actionBusy) { state.statusLine = 'Action already in flight...'; ctx.requestRender(); return { ok: false, error: 'busy' }; }
    _actionBusy = true;
    state.busy = true;
    state.statusLine = `Moving ${formatBgMoveLabel(moveSpec)}...`;
    ctx.requestRender();
    let r;
    try {
      r = await handle.move({ from: moveSpec.from, to: moveSpec.to, die: moveSpec.die });
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) };
    } finally {
      _actionBusy = false;
      state.busy = false;
    }
    if (_closed) return r;
    applyGame((r && (r.game || r.actionGame)) || null);
    const g = currentGame() || {};
    if (r && r.ok) {
      state.statusLine = `Move ok: ${formatBgMoveLabel(moveSpec)} | v${g.version} | legal=${Array.isArray(g.legal) ? g.legal.length : 0} | dice=${diceLabel(g, true)}`;
      state.lastError = null;
      state.selectedMove = 0;
    } else {
      state.statusLine = `Move failed: ${(r && (r.error || 'error')) || 'unknown'}${r && r.message ? ' | ' + r.message : ''}`;
      state.lastError = state.statusLine;
    }
    ctx.requestRender();
    refreshChat({ force: false }).catch(() => {});
    return r;
  }

  async function submitMoveInput(text) {
    const legal = legalList();
    const p = parseBgMoveInput(text, legal);
    if (!p.ok) {
      state.statusLine = `Move input: ${p.message || p.error} (legal list has ${legal.length} moves)`;
      state.lastError = p.error;
      ctx.requestRender();
      return p;
    }
    state.inputMode = 'none';
    state.moveInput = '';
    return doMove(p.move);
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

  async function joinGame() {
    if (_closed || typeof handle.join !== 'function') return { ok: false };
    state.statusLine = 'Joining seat...';
    ctx.requestRender();
    try {
      const r = await handle.join(state.gameId);
      applyGame(r && r.game);
      state.statusLine = r && r.ok ? `Joined seat (seat=${state.game && state.game.seat}).` : `Join failed: ${(r && r.error) || 'error'}`;
      ctx.requestRender();
      return r;
    } catch (e) {
      state.statusLine = 'Join error: ' + String((e && e.message) || e);
      ctx.requestRender();
      return { ok: false };
    }
  }

  async function refreshAll() {
    if (_closed) return;
    state.statusLine = 'Refreshing game state and chat...';
    ctx.requestRender();
    try {
      const r = await handle.getState({ gameId: state.gameId || handle.gameId, forceUnbound: true });
      if (r && r.ok) {
        applyGame(r.game);
        state.statusLine = `Refreshed v${state.game ? state.game.version : '?'} (${handle.syncLabel ? handle.syncLabel() : ''}).`;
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
    if (_closed) {
      if (ctx.goLobby) await ctx.goLobby({ quiet: true, forceRefresh: true });
      return;
    }
    await close();
    if (ctx.goLobby) await ctx.goLobby({ quiet: true, forceRefresh: true });
  }

  async function close() {
    if (_closed) return;
    _closed = true;
    if (_chatTimer) { clearInterval(_chatTimer); _chatTimer = null; }
    if (typeof unsubState === 'function') { try { unsubState(); } catch (_) {} unsubState = null; }
    if (handle && options.ownsHandle !== false) {
      try { await handle.close('bg_screen_close'); } catch (_) {}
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

  return {
    id: 'backgammon',
    state,
    handle,
    render,
    isEditing: () => !_closed && state.inputMode !== 'none',
    roll: doRoll,
    move: doMove,
    submitMoveInput,
    sendChat: sendChatNow,
    refreshChat,
    refreshAll,
    joinGame,
    leaveToLobby,
    onEnter(params = {}) {
      if (params.gameId) state.gameId = params.gameId;
      state.statusLine = state.gameId ? 'Loading Backgammon game...' : 'No game id — create or open a game from lobby.';
      ctx.requestRender();
      (async () => {
        if (state.gameId) {
          try {
            const r = await handle.load(state.gameId, { connectPush: options.connectPush !== false });
            applyGame(r && r.game);
            if (r && r.ok) {
              const g = currentGame() || {};
              state.statusLine = g.status === 'waiting'
                ? 'Waiting table — press J to join a seat (chip-free only) or watch.'
                : `Loaded v${g.version} | ${bgTurnLabel(g)} | r:roll, m/type:move`;
            } else {
              state.statusLine = `Load warning: ${(r && (r.message || r.error)) || 'state_fetch_failed'} (showing cached state if any)`;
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
        if (state.inputMode === 'move') state.moveInput = (state.moveInput + txt).slice(0, 60);
        else if (state.inputMode === 'chat') state.chatInput = (state.chatInput + txt).replace(/\s+/g, ' ').slice(0, 200);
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
          state.moveInput = (state.moveInput + ev.ch.replace(/[\u0000-\u001f\u007f]/g, '')).slice(0, 60);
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

      if (ev.name === 'up' || (ev.name === 'char' && ev.ch === 'k')) {
        state.selectedMove = Math.max(0, state.selectedMove - 1);
        ctx.requestRender();
        return;
      }
      if (ev.name === 'down' || (ev.name === 'char' && ev.ch === 'j')) {
        state.selectedMove = Math.min(Math.max(0, legalList().length - 1), state.selectedMove + 1);
        ctx.requestRender();
        return;
      }
      if (ev.name === 'enter') {
        const legal = legalList();
        clampSelection();
        if (legal[state.selectedMove]) await doMove(legal[state.selectedMove]);
        else { state.statusLine = 'No legal moves listed — press r to roll on your turn.'; ctx.requestRender(); }
        return;
      }
      if (ev.name === 'char' && ev.ch) {
        const c = ev.ch;
        if (c === 'r' || c === 'R') { await doRoll(); return; }
        if (c === 'm' || c === ':') { state.inputMode = 'move'; state.moveInput = ''; ctx.requestRender(); return; }
        if (/^[0-9]$/.test(c)) { state.inputMode = 'move'; state.moveInput = c; ctx.requestRender(); return; }
        if (c === 't') { if (ctx.cycleTheme) ctx.cycleTheme(); return; }
        if (c === '?') { if (ctx.showHelp) ctx.showHelp('backgammon'); return; }
        if (c === 'q') { if (ctx.quitKeepSession) ctx.quitKeepSession(); return; }
        if (c === 'u' || c === 'U') { await refreshAll(); return; }
        if (c === 'J' || c === 'g' || c === 'G') { await joinGame(); return; }
        if (c === 'Tab') { if (supportsChat) { state.inputMode = 'chat'; ctx.requestRender(); } return; }
        if (c === '/' || c === 'c' || c === 'C') {
          if (supportsChat) { state.inputMode = 'chat'; ctx.requestRender(); }
          else { state.statusLine = 'Chat not supported on this handle.'; ctx.requestRender(); }
          return;
        }
      }
      if (ev.name === 'tab' || (ev.name === 'char' && ev.ch === '/')) {
        if (supportsChat) { state.inputMode = 'chat'; ctx.requestRender(); }
        return;
      }
    },
  };
}

module.exports = {
  renderBackgammon,
  createBackgammonScreen,
  bgTurnLabel,
};
