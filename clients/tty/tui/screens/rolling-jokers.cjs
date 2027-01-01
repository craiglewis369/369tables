'use strict';

const SUITS_U = ['\u2660', '\u2665', '\u2666', '\u2663'];
const SUITS_A = ['S', 'H', 'D', 'C'];
const RANK_LABEL = { 1: 'A', 2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9', 10: '10', 11: 'J', 12: 'Q', 13: 'K', 14: 'Joker', 15: 'Guard' };
const RANK_SHORT = { 1: 'A', 2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9', 10: '10', 11: 'J', 12: 'Q', 13: 'K', 14: 'Jk', 15: 'Gd' };

function stripAnsi(s) { return String(s).replace(/\u001b\[[0-9;]*m/g, ''); }
function visibleLen(s) { return Array.from(stripAnsi(s)).length; }
function sanitize(s) { return String(s == null ? '' : s).replace(/[\r\n]+/g, ' '); }

function fitLine(s, cols) {
  const str = sanitize(s);
  let out = '', w = 0, i = 0, hasAnsi = false;
  while (i < str.length && w < cols) {
    if (str[i] === '\u001b') {
      const m = /^\u001b\[[0-9;]*m/.exec(str.slice(i));
      if (m) { out += m[0]; hasAnsi = true; i += m[0].length; continue; }
    }
    const ch = String.fromCodePoint(str.codePointAt(i));
    out += ch; i += ch.length; w += 1;
  }
  const truncated = i < str.length && Array.from(stripAnsi(str.slice(i))).length > 0;
  if (truncated && hasAnsi) out += '\u001b[0m';
  return out + ' '.repeat(Math.max(0, cols - w));
}
function padVisible(s, w) {
  const v = visibleLen(s);
  if (v >= w) return fitLine(s, w);
  return String(s) + ' '.repeat(w - v);
}
function wrapText(text, width) {
  const t = sanitize(text);
  if (width <= 0) return [];
  const out = [];
  let rest = t;
  while (rest.length > width) {
    let cut = rest.lastIndexOf(' ', width);
    if (cut < Math.floor(width / 2)) cut = width;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^ /, '');
  }
  if (rest.length || !out.length) out.push(rest);
  return out;
}
function reverse(s, colorOn) { return colorOn ? `\u001b[7m${s}\u001b[0m` : s; }

function cardRank(card) {
  if (!card || typeof card !== 'object') return null;
  const r = card.rank !== undefined ? card.rank : (card.r !== undefined ? card.r : card.value);
  return r == null ? null : Number(r);
}
function cardLabel(card, ascii) {
  if (!card || typeof card !== 'object') return '--';
  const rank = cardRank(card);
  if (rank == null || !RANK_LABEL[rank]) return String(card.label || card.name || '--');
  if (rank >= 14) return RANK_LABEL[rank];
  const suitIdx = Number(card.suit || 0);
  const suit = ascii ? (SUITS_A[suitIdx % 4] || 'S') : (SUITS_U[suitIdx % 4] || SUITS_U[0]);
  return RANK_LABEL[rank] + suit;
}
function makeTile(card, o = {}) {
  const ascii = Boolean(o.ascii);
  const playable = Boolean(o.playable);
  if (!card || typeof card !== 'object') {
    return ['+-----+', '|     |', '|  -- |', '|     |', '+-----+'];
  }
  const rank = cardRank(card);
  const short = RANK_SHORT[rank] || String(card.label || '?').slice(0, 2) || '?';
  const top = [' ', ' ', ' ', ' ', ' '];
  Array.from(short).forEach((c, i) => { if (i < 5) top[i] = c; });
  if (playable) top[4] = '*';
  let mid;
  if (rank === 14) mid = 'Joker';
  else if (rank === 15) mid = 'Guard';
  else {
    const suitIdx = Number(card.suit || 0);
    const suit = ascii ? (SUITS_A[suitIdx % 4] || 'S') : (SUITS_U[suitIdx % 4] || SUITS_U[0]);
    mid = '  ' + suit + '  ';
  }
  const bot = [' ', ' ', ' ', ' ', ' '];
  const sArr = Array.from(short);
  sArr.forEach((c, i) => { const p = 5 - sArr.length + i; if (p >= 0 && p < 5) bot[p] = c; });
  return ['+-----+', '|' + top.join('') + '|', '|' + mid + '|', '|' + bot.join('') + '|', '+-----+'];
}

function renderTileRows(items, width, o = {}) {
  const colorOn = Boolean(o.colorOn);
  const perRow = Math.max(1, Math.floor((Math.max(7, width) + 1) / 8));
  const lines = [];
  for (let start = 0; start < items.length; start += perRow) {
    const group = items.slice(start, start + perRow);

    const ptrSegs = group.map(it => {
      if (it.marketIndex !== undefined && it.marketIndex !== null) {
        const lbl = 'M' + it.marketIndex;
        const seg = (it.selected ? '>' : ' ') + lbl;
        return seg + ' '.repeat(Math.max(0, 7 - Array.from(seg).length));
      }
      return it.selected ? '   >   ' : '       ';
    });
    lines.push(ptrSegs.join(' '));
    const tiles = group.map(it => makeTile(it.card, { ascii: o.ascii, playable: it.playable }));
    for (let r = 0; r < 5; r++) {
      const segs = group.map((it, idx) => (it.selected && colorOn) ? reverse(tiles[idx][r], true) : tiles[idx][r]);
      lines.push(segs.join(' '));
    }
  }
  return lines;
}

function legalCardIndex(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (Number.isInteger(entry.card)) return entry.card;
  if (Number.isInteger(entry.cardIndex)) return entry.cardIndex;
  if (Number.isInteger(entry.handIndex)) return entry.handIndex;
  if (Number.isInteger(entry.hand)) return entry.hand;
  return null;
}
function describeSteps(entry) {
  const steps = Array.isArray(entry && entry.steps) ? entry.steps : [];
  if (!steps.length) return 'steps: -';
  const parts = steps.map(st => {
    if (!st || typeof st !== 'object') return String(st);
    const c = st.c !== undefined ? st.c : (st.seat !== undefined ? st.seat : '?');
    const seatCh = 'ABCDEF'[Number(c)] !== undefined ? 'ABCDEF'[Number(c)] : String(c);
    const i = st.i !== undefined ? st.i : 0;
    const from = st.from === -1 ? 'base' : st.from === -2 ? 'ctr' : String(st.from);
    const to = st.to === -1 ? 'base' : st.to === -2 ? 'ctr' : String(st.to);
    return `${seatCh}${Number(i) + 1}:${from}>${to}`;
  });
  return 'steps: ' + parts.join(' ');
}
function describeMove(entry, idx, hand, ascii) {
  if (!entry) return '';
  const ci = legalCardIndex(entry);
  const card = ci != null ? hand[ci] : null;
  const idPart = entry.id !== undefined ? ` id=${entry.id}` : '';
  return `Move ${idx + 1}: card ${ci == null ? '-' : ci} ${card ? cardLabel(card, ascii) : ''}${idPart} ${describeSteps(entry)}`.replace(/\s+/g, ' ').trim();
}

function normalizeChatList(state) {
  const raw = Array.isArray(state.chatMessages) && state.chatMessages.length ? state.chatMessages
    : Array.isArray(state.chat) ? state.chat
    : Array.isArray(state.chatMessages) ? state.chatMessages : [];
  return raw.map(m => {
    if (typeof m === 'string') return sanitize(m);
    if (!m || typeof m !== 'object') return sanitize(String(m == null ? '' : m));
    const name = m.name || m.from || m.author || m.player ||
      (m.seat !== undefined && m.seat !== null ? 'P' + (Number(m.seat) + 1) : 'P');
    const text = m.text !== undefined ? m.text : (m.message !== undefined ? m.message : (m.body || ''));
    return sanitize(`${name}: ${text == null ? '' : text}`);
  }).filter(l => l.length);
}
function normalizePlays(list) {
  if (!Array.isArray(list)) return [];
  return list.map(p => {
    if (typeof p === 'string') return sanitize(p);
    if (!p || typeof p !== 'object') return sanitize(String(p == null ? '' : p));
    const txt = p.text || p.label || p.description || p.action || '';
    const seq = p.seq !== undefined ? `${p.seq}: ` : '';
    return sanitize(seq + txt);
  }).filter(Boolean);
}

function normalizeView(state = {}) {
  const game = state.game && typeof state.game === 'object' ? state.game : (state.state && typeof state.state === 'object' ? state : {});
  const s = game.state && typeof game.state === 'object' ? game.state : game;
  let hand = Array.isArray(s.hand) ? s.hand : (Array.isArray(state.hand) ? state.hand : []);
  const legal = Array.isArray(state.legal) ? state.legal
    : (Array.isArray(game.legal) ? game.legal : (Array.isArray(s.legal) ? s.legal : []));
  const players = Array.isArray(game.players) ? game.players : (Array.isArray(state.players) ? state.players : []);
  const handCounts = Array.isArray(state.handCounts) ? state.handCounts
    : (Array.isArray(s.handCounts) ? s.handCounts : (Array.isArray(game.handCounts) ? game.handCounts : null));
  let market = Array.isArray(s.market) ? s.market.slice(0, 4) : [];
  while (market.length < 4) market.push(null);
  let discard = s.discard !== undefined ? s.discard : (game.discard !== undefined ? game.discard : null);
  if (Array.isArray(discard)) discard = discard.length ? discard[discard.length - 1] : null;
  let deckCount = s.deckCount !== undefined ? s.deckCount
    : (game.deckCount !== undefined ? game.deckCount
    : (Array.isArray(s.deck) ? s.deck.length : (Array.isArray(game.deck) ? game.deck.length : '--')));
  const cardPlaysRaw = Array.isArray(state.cardPlays) ? state.cardPlays
    : (Array.isArray(game.cardPlays) ? game.cardPlays : (Array.isArray(s.cardPlays) ? s.cardPlays : []));
  return {
    game, s, hand, legal, players, handCounts, market, discard, deckCount,
    cardPlays: normalizePlays(cardPlaysRaw),
    phase: game.phase || s.phase || state.phase || '',
    turn: game.turn !== undefined ? game.turn : (s.turn !== undefined ? s.turn : state.turn),
    seat: game.seat !== undefined ? game.seat : (s.seat !== undefined ? s.seat : state.seat),
    status: game.status || state.status || 'active',
    pending: game.pending !== undefined ? game.pending : (s.pending !== undefined ? s.pending : (state.pending || null)),
    length: s.length,
  };
}

function actorLabel(pending, players) {
  const a = pending ? pending.actor : null;
  if (a === null || a === undefined) return '?';
  if (typeof a === 'number') {
    const p = players[a];
    const nm = p && (p.name || p.playerName) ? String(p.name || p.playerName) : 'P' + (a + 1);
    return `${nm} (seat ${a})`;
  }
  if (typeof a === 'string') return a;
  if (typeof a === 'object') return String(a.name || a.playerName || ('P' + ((a.seat || 0) + 1)));
  return String(a);
}
function pendingBanner(v, state, opts, ascii) {
  const pending = v.pending;
  if (!pending) return null;
  const card = pending.card !== undefined ? pending.card : null;
  const cardPart = card && typeof card === 'object' ? cardLabel(card, ascii) : (card != null ? String(card) : (pending.cardLabel || '--'));
  const actor = actorLabel(pending, v.players);
  let timer;
  if (pending.until === null || pending.until === undefined) timer = 'no timer';
  else {
    const now = opts.now !== undefined && opts.now !== null ? Number(opts.now)
      : (state.now !== undefined && state.now !== null ? Number(state.now) : Date.now());
    const diff = Number(pending.until) - now;
    const secs = Math.max(0, Math.ceil(diff / 1000));
    timer = `${secs}s`;
  }
  const defendPart = pending.canDefend === false ? '' : ' DEFEND [f]';
  return fitBanner(`PENDING: ${actor} played ${cardPart}${defendPart} ${timer}`);
}
function fitBanner(t) { return sanitize(t); }

function paidFor(c, v) {
  const paid = v.s.paid;
  if (Array.isArray(paid)) {
    const x = paid[c];
    if (typeof x === 'number') return x;
    if (Array.isArray(x)) return x.length;
    if (x && typeof x === 'object') return (x.count !== undefined ? x.count : '?');
    return '?';
  }
  if (typeof paid === 'number') return c === v.seat ? paid : '?';
  return '?';
}
function homeFor(c, v) {
  const marbles = v.s.marbles;
  if (Array.isArray(marbles) && Array.isArray(marbles[c])) {
    const len = v.length;
    if (len == null) return '?';
    return marbles[c].filter(p => typeof p === 'number' && p >= len).length;
  }
  if (Array.isArray(marbles) && typeof marbles[c] === 'number' && v.length != null) return marbles[c] >= v.length ? 1 : 0;
  return '?';
}

function selectedMoveInfo(v, state) {
  const handLen = v.hand.length;
  let cardCursor = state.cardCursor !== undefined && state.cardCursor !== null ? Number(state.cardCursor) : 0;
  if (!Number.isFinite(cardCursor)) cardCursor = 0;
  if (handLen > 0) cardCursor = Math.max(0, Math.min(handLen - 1, cardCursor));
  else cardCursor = Math.max(0, cardCursor);
  const playable = new Set();
  for (const e of v.legal) { const ci = legalCardIndex(e); if (ci != null) playable.add(ci); }
  const forCard = v.legal.filter(e => legalCardIndex(e) === cardCursor);
  let moveIndex = state.moveIndex !== undefined && state.moveIndex !== null ? Number(state.moveIndex) : 0;
  if (!Number.isFinite(moveIndex) || moveIndex < 0) moveIndex = 0;
  let current = null, currentIdx = 0;
  if (forCard.length) { currentIdx = Math.min(moveIndex, forCard.length - 1); current = forCard[currentIdx]; }
  else if (v.legal.length) { current = v.legal[0]; currentIdx = 0; }
  return { cardCursor, playable, forCard, moveIndex: currentIdx, current };
}

function handSummaryLine(v, sel, ascii) {
  if (!v.hand.length) return 'Hand: (empty)';
  const parts = v.hand.map((card, i) => {
    const mark = i === sel.cardCursor ? '>' : ' ';
    const star = sel.playable.has(i) ? '*' : '';
    return `${mark}${i}:${cardLabel(card, ascii)}${star}`;
  });
  return 'Hand: ' + parts.join(' ');
}

function renderCompact(v, state, opts, cols, rows, chatLines, sel, ascii) {
  const banner = pendingBanner(v, state, opts, ascii);
  const playersLabel = v.players.map((p, i) => `${p && p.name ? p.name : 'P' + (i + 1)}${p && (p.isBot || p.bot) ? '(bot)' : ''}${i === v.turn ? '*' : ''}`).join(' ');
  const header = `Rolling Jokers ${v.game.id ? String(v.game.id).slice(0, 8) : ''} ${v.status} ${playersLabel}` + (state.statusLine ? ` | ${state.statusLine}` : '');
  const body = [];
  body.push(fitLine(header, cols));
  if (banner) body.push(fitLine(banner, cols));
  else body.push(fitLine(`Turn: ${v.turn !== undefined ? v.turn : '-'} Phase: ${v.phase || '-'} Deck: ${v.deckCount} Discard: ${cardLabel(v.discard, ascii)}`, cols));
  body.push(...wrapText(handSummaryLine(v, sel, ascii), cols).map(l => fitLine(l, cols)));

  if (v.hand.length) {
    const items = v.hand.map((card, i) => ({ card, playable: sel.playable.has(i), selected: i === sel.cardCursor }));
    const tiles = renderTileRows(items, cols, { ascii, colorOn: !ascii });
    const perRow = Math.max(1, Math.floor((cols + 1) / 8));
    const firstGroup = tiles.slice(0, 6);
    void perRow;
    body.push(...firstGroup.map(l => fitLine(l, cols)));
    if (v.hand.length > perRow && tiles.length > 6) {
      body.push(fitLine(`+${v.hand.length - perRow} more cards (see Hand line)`, cols));
    }
  } else {
    body.push(fitLine('(no cards)', cols));
  }
  const marketPart = v.market.map((card, i) => `M${i}:${cardLabel(card, ascii)}`).join(' ');
  body.push(fitLine(`${marketPart} Deck: ${v.deckCount} Discard: ${cardLabel(v.discard, ascii)}${Number(state.marketCursor) >= 0 ? ' >M' + state.marketCursor : ''}`, cols));
  if (sel.current) body.push(fitLine(describeMove(sel.current, sel.moveIndex, v.hand, ascii) + ` | legal:${v.legal.length}`, cols));
  else body.push(fitLine(`Legal: ${v.legal.length} [playable]`, cols));
  if (v.cardPlays.length) body.push(fitLine('Last: ' + v.cardPlays[v.cardPlays.length - 1], cols));
  for (const cl of chatLines.slice(-2)) body.push(fitLine(cl, cols));
  if (state.composing) body.push(fitLine(`Chat: ${String(state.draft || '').slice(0, 120)}_`, cols));
  else if (state.chatStatus) body.push(fitLine(`chat: ${state.chatStatus}`, cols));
  const footer = fitLine('Arrows card [/] move d draw(-1) 1-4 draw Enter play p discard f/v defend c chat Esc lobby', cols);
  const out = body.slice(0, Math.max(0, rows - 1));
  while (out.length < rows - 1) out.push(' '.repeat(cols));
  out.push(footer);
  return out.slice(0, rows).map(l => fitLine(l, cols)).join('\n');
}

function renderRollingJokers(state = {}, opts = {}) {
  state = state || {}; opts = opts || {};
  const cols = Math.max(1, Math.floor(Number(opts.cols || opts.width || 80)) || 80);
  const rows = Math.max(1, Math.floor(Number(opts.rows || opts.height || 24)) || 24);
  const ascii = Boolean(opts.ascii || opts.noColor);
  const v = normalizeView(state);
  const sel = selectedMoveInfo(v, state);
  const chatLines = normalizeChatList(state);
  const banner = pendingBanner(v, state, opts, ascii);

  if (cols < 76 || rows < 20) return renderCompact(v, state, opts, cols, rows, chatLines, sel, ascii);

  const rightW = cols >= 110 ? 30 : 24;
  const leftW = cols - rightW - 1;
  const playersLabel = v.players.map((p, i) => `${p && p.name ? p.name : 'P' + (i + 1)}${p && (p.isBot || p.bot) ? '(bot)' : ''}${i === v.turn ? '*' : ''}`).join(' ');
  const header = `Rolling Jokers ${v.game.id ? String(v.game.id).slice(0, 10) : ''} ${v.status} | ${playersLabel}` + (state.statusLine ? ` | ${state.statusLine}` : '');

  const bodyH = Math.max(0, rows - 4);

  const handItems = v.hand.map((card, i) => ({ card, playable: sel.playable.has(i), selected: i === sel.cardCursor }));
  const allTiles = v.hand.length ? renderTileRows(handItems, leftW, { ascii, colorOn: !ascii }) : ['(no cards)'];
  const firstTiles = allTiles.slice(0, 6);
  const restTiles = allTiles.slice(6);
  const summaryLines = wrapText(handSummaryLine(v, sel, ascii), leftW).map(l => fitLine(l, leftW));
  let moveLines = [];
  if (sel.current) {
    const desc = `${describeMove(sel.current, sel.moveIndex, v.hand, ascii)} (legal:${v.legal.length} for-card:${sel.forCard.length})`;
    moveLines = wrapText(desc, leftW).map(l => fitLine(l, leftW));
  } else {
    moveLines = [fitLine('No legal moves for selected card [playable]', leftW)];
  }
  const marketCursor = state.marketCursor !== undefined && state.marketCursor !== null ? Number(state.marketCursor) : -1;
  const marketItems = v.market.map((card, i) => ({ card, playable: false, selected: i === marketCursor, marketIndex: i }));
  const marketTiles = renderTileRows(marketItems, leftW, { ascii, colorOn: !ascii });
  const marketSummary = `M0:${cardLabel(v.market[0], ascii)} M1:${cardLabel(v.market[1], ascii)} M2:${cardLabel(v.market[2], ascii)} M3:${cardLabel(v.market[3], ascii)}`;
  const marketLines = [
    fitLine(`Market  Deck: ${v.deckCount}  Discard: ${cardLabel(v.discard, ascii)}`, leftW),
    ...marketTiles.map(l => fitLine(l, leftW)),
    fitLine(marketSummary, leftW),
  ];
  const handHead = fitLine(`Your Hand (${v.hand.length}) [playable] *=playable > selected`, leftW);
  let leftLines = [handHead, ...firstTiles, ...summaryLines, ...moveLines, ...marketLines];
  if (leftLines.length <= bodyH && restTiles.length) {

    const extra = restTiles.slice(0, Math.max(0, bodyH - leftLines.length));
    leftLines = [handHead, ...firstTiles, ...extra, ...summaryLines, ...moveLines, ...marketLines];
  }
  while (leftLines.length < bodyH) leftLines.push(' '.repeat(leftW));
  leftLines = leftLines.slice(0, bodyH);

  const rightLines = [];
  const turnName = v.turn !== undefined && v.players[v.turn] ? (v.players[v.turn].name || v.players[v.turn].playerName || 'P' + (Number(v.turn) + 1)) : String(v.turn !== undefined ? v.turn : '-');
  rightLines.push(fitLine(`Turn: ${turnName} (${v.turn})${v.turn === v.seat ? ' YOU' : ''}`, rightW));
  rightLines.push(fitLine(`Phase: ${v.phase || '-'}  Seat: ${v.seat !== undefined ? v.seat : '-'}`, rightW));
  rightLines.push(fitLine('--- Players ---', rightW));
  const playerRows = [];
  const nPlayers = Math.max(v.players.length, v.handCounts ? v.handCounts.length : 0);
  for (let c = 0; c < nPlayers; c++) {
    const p = v.players[c] || {};
    const name = p.name || p.playerName || 'P' + (c + 1);
    const bot = (p.isBot || p.bot) ? '(bot)' : '';
    const star = c === v.turn ? '*' : '';
    const hc = v.handCounts && v.handCounts[c] !== undefined ? v.handCounts[c] : (c === v.seat ? v.hand.length : '?');
    playerRows.push(`${name}${bot}${star} hand:${hc} paid:${paidFor(c, v)} home:${homeFor(c, v)}`);
  }
  if (!playerRows.length) playerRows.push('(no players)');
  for (const pr of playerRows) for (const wl of wrapText(pr, rightW)) rightLines.push(fitLine(wl, rightW));
  if (v.s.pot !== undefined || v.s.house !== undefined || v.game.pot !== undefined || v.game.house !== undefined) {
    rightLines.push(fitLine(`Pot: ${v.s.pot !== undefined ? v.s.pot : v.game.pot} House: ${v.s.house !== undefined ? v.s.house : v.game.house}`, rightW));
  }
  if (v.s.marketCount !== undefined) rightLines.push(fitLine(`Market count: ${v.s.marketCount}`, rightW));
  if (typeof state.lastTurn === 'string' && state.lastTurn) rightLines.push(fitLine('Last: ' + state.lastTurn, rightW));
  else if (v.game.lastTurn && typeof v.game.lastTurn === 'string') rightLines.push(fitLine('Last: ' + v.game.lastTurn, rightW));
  if (v.cardPlays.length) {
    rightLines.push(fitLine('--- Card plays ---', rightW));
    for (const cl of v.cardPlays.slice(-4)) for (const wl of wrapText(cl, rightW)) rightLines.push(fitLine(wl, rightW));
  }
  rightLines.push(fitLine(`--- Chat --- ${state.chatStatus || ''}`.trim(), rightW));
  const composeReserve = state.composing ? 1 : 0;
  const maxChatLines = Math.max(0, bodyH - rightLines.length - composeReserve);
  const shownChat = [];
  for (const cl of chatLines.slice(-Math.max(1, maxChatLines))) {
    for (const wl of wrapText(cl, rightW)) shownChat.push(wl);
  }
  for (const wl of shownChat.slice(-maxChatLines)) rightLines.push(fitLine(wl, rightW));
  while (rightLines.length < bodyH - composeReserve) rightLines.push(' '.repeat(rightW));
  if (state.composing) rightLines.push(fitLine(`Chat: ${String(state.draft || '').slice(0, 120)}_`, rightW));
  const rightTrimmed = rightLines.slice(0, bodyH);
  while (rightTrimmed.length < bodyH) rightTrimmed.push(' '.repeat(rightW));

  const lines = [];
  lines.push(fitLine(header, cols));
  lines.push(fitLine(banner || `Turn: ${turnName} Phase: ${v.phase || '-'} | Left/Right card, [/] ./, move, Enter play`, cols));
  for (let r = 0; r < bodyH; r++) {
    lines.push(fitLine(padVisible(leftLines[r] || '', leftW) + ' ' + padVisible(rightTrimmed[r] || '', rightW), cols));
  }
  lines.push(fitLine(`*=playable [playable] > selected | Deck: ${v.deckCount} Discard: ${cardLabel(v.discard, ascii)} | chat: ${state.chatStatus || (chatLines.length + ' msgs')}`, cols));
  lines.push(fitLine(`Left/Right card  [/],. up/down move  d draw deck  1-4 market  Enter play  p discard/pass  f/v defend  c chat  Esc lobby`, cols));
  while (lines.length < rows) lines.push(' '.repeat(cols));
  return lines.slice(0, rows).map(l => fitLine(l, cols)).join('\n');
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
  let raw = name === 'char' ? ch : (name || ch);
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

function createRollingJokersScreen(ctx = {}, options = {}) {
  ctx = ctx || {}; options = options || {};
  let client = options.client || ctx.client || null;
  if (!client) {
    try {
      if (ctx.backend && typeof ctx.backend.getRollingJokers === 'function') client = ctx.backend.getRollingJokers();
      else if (ctx.backend && typeof ctx.backend.getRollingJoker === 'function') client = ctx.backend.getRollingJoker();
      else if (ctx.backend && typeof ctx.backend.getRolling === 'function') client = ctx.backend.getRolling();
    } catch (_) {}
  }
  if (!client && typeof options.createClient === 'function') { try { client = options.createClient(); } catch (_) {} }

  const state = {
    game: null,
    gameId: options.gameId || null,
    legal: [],
    cardCursor: 0,
    moveIndex: 0,
    marketCursor: -1,
    chat: [],
    chatMessages: [],
    chatStatus: '',
    composing: false,
    draft: '',
    statusLine: '',
    busy: false,
    closed: false,
  };

  function renderState() { return { ...state }; }

  function handLen() {
    const g = state.game;
    if (!g) return 0;
    const s = g.state && typeof g.state === 'object' ? g.state : g;
    if (Array.isArray(s.hand)) return s.hand.length;
    if (Array.isArray(g.hand)) return g.hand.length;
    return 0;
  }
  function clampCursor() {
    const n = handLen();
    if (n > 0) state.cardCursor = Math.max(0, Math.min(n - 1, state.cardCursor || 0));
    else if (!state.cardCursor || state.cardCursor < 0) state.cardCursor = 0;
  }
  function movesForSelected() {
    return (state.legal || []).filter(e => legalCardIndex(e) === state.cardCursor);
  }
  function selectedLegalEntry() {
    const forCard = movesForSelected();
    if (forCard.length) return forCard[Math.min(Math.max(0, state.moveIndex || 0), forCard.length - 1)];
    return state.legal && state.legal.length ? state.legal[0] : null;
  }
  function cycleMove(dir) {
    const forCard = movesForSelected();
    const pool = forCard.length ? forCard : (state.legal || []);
    if (pool.length) state.moveIndex = ((state.moveIndex || 0) + dir + pool.length) % pool.length;
    else state.moveIndex = 0;
  }
  function cycleMarket() {
    state.marketCursor = state.marketCursor >= 3 ? -1 : (state.marketCursor || 0) + 1;
    if (state.marketCursor > 3) state.marketCursor = -1;
  }

  function applyGame(g) {
    if (!g || typeof g !== 'object') return;
    state.game = g;
    state.gameId = g.id || state.gameId;
    state.legal = Array.isArray(g.legal) ? g.legal : (g.state && Array.isArray(g.state.legal) ? g.state.legal : state.legal || []);
    if (state.moveIndex >= (state.legal.length || 1) && state.legal.length) {

      if (!movesForSelected().length) state.moveIndex = 0;
    }
    clampCursor();
  }
  function applyResult(r) {
    if (r && typeof r === 'object' && r.game && typeof r.game === 'object') applyGame(r.game);
    if (r && typeof r === 'object' && Array.isArray(r.messages)) { state.chat = r.messages; state.chatMessages = r.messages; }
    if (r && typeof r === 'object' && r.ok === false) state.statusLine = String(r.error || 'action failed');
    else if (r && typeof r === 'object' && (r.ok === true)) state.statusLine = '';
  }

  async function syncFromClient() {
    try {
      if (client && client.store && client.store.game) applyGame(client.store.game);
    } catch (_) {}
    try {
      const cs = client && client.chatStore;
      if (cs && Array.isArray(cs.messages) && (cs.gameId === undefined || cs.gameId === null || !state.gameId || cs.gameId === state.gameId)) {
        state.chat = cs.messages; state.chatMessages = cs.messages;
      }
    } catch (_) {}
    try { ctx.requestRender && ctx.requestRender(); } catch (_) {}
  }

  let unsubscribe = null;
  const onState = () => { syncFromClient().catch(() => {}); };
  if (client && typeof client.on === 'function') {
    try { const r = client.on('state', onState); if (typeof r === 'function') unsubscribe = r; } catch (_) {}
  }

  async function runAction(fn, failLabel) {
    if (state.busy) return undefined;
    state.busy = true;
    try {
      const r = await fn();
      applyResult(r);
      if (r && typeof r === 'object' && r.ok === false && !state.statusLine) state.statusLine = failLabel;
      await syncFromClient();
      return r;
    } catch (e) {
      state.statusLine = String((e && e.message) || failLabel || 'action failed');
      return undefined;
    } finally {
      state.busy = false;
      try { ctx.requestRender && ctx.requestRender(); } catch (_) {}
    }
  }

  async function open(target, opts = {}) {
    if (target && typeof target === 'object') { opts = target; target = target.gameId || target.id || null; }
    target = target || state.gameId || options.gameId;
    if (!client) return { ok: false, error: 'no_client' };
    if (!target) return { ok: false, error: 'no_game_id' };
    state.statusLine = 'Binding Rolling Jokers table...';
    state.closed = false;
    try { ctx.requestRender && ctx.requestRender(); } catch (_) {}
    let b;
    try {
      b = await client.bind(target, { focus: true, reason: 'tui_open' });
      state.gameId = target;
    } catch (e) {
      state.statusLine = String((e && e.message) || 'bind failed');
      return { ok: false, error: state.statusLine };
    }
    applyResult(b);
    await syncFromClient();
    if (typeof client.bindChat === 'function') {
      try {
        const ch = await client.bindChat(target);
        if (ch && typeof ch === 'object') {
          if (Array.isArray(ch.messages)) { state.chat = ch.messages; state.chatMessages = ch.messages; }
          if (ch.bound !== undefined) state.chatStatus = ch.bound ? 'bound' : 'unbound';
        }
      } catch (e) {
        state.chatStatus = 'chat error';
      }
    }
    await syncFromClient();
    if (!state.statusLine || state.statusLine.startsWith('Binding')) {
      state.statusLine = b && b.verified ? 'Bound' : 'Bound';
    }
    try { ctx.requestRender && ctx.requestRender(); } catch (_) {}
    return { ok: Boolean(b && (b.verified || b.game || state.game) || state.game), bound: Boolean(b && b.verified) };
  }

  async function handleKey(ev = {}) {
    if (state.closed) return undefined;
    const { key, char } = normalizeKey(ev);
    const c = char || '';

    if (state.composing) {
      if (key === 'esc' || key === 'escape') { state.composing = false; state.draft = ''; try { ctx.requestRender && ctx.requestRender(); } catch (_) {} return undefined; }
      if (key === 'enter' || key === 'return') {
        const text = String(state.draft || '').trim();
        state.composing = false; state.draft = '';
        if (text && client && typeof client.sendChat === 'function') {
          state.busy = true;
          try {
            const r = await client.sendChat(text);
            applyResult(r);
            state.chatStatus = r && r.ok === false ? String(r.error || 'chat failed') : 'sent';
            await syncFromClient();
          } catch (e) {
            state.chatStatus = String((e && e.message) || 'chat failed');
            state.statusLine = state.chatStatus;
          } finally { state.busy = false; }
        }
        try { ctx.requestRender && ctx.requestRender(); } catch (_) {}
        return undefined;
      }
      if (key === 'backspace') { state.draft = Array.from(state.draft || '').slice(0, -1).join(''); try { ctx.requestRender && ctx.requestRender(); } catch (_) {} return undefined; }
      if (c && c >= ' ' && c !== '\x7f') { state.draft = Array.from(String(state.draft || '') + c).slice(0, 120).join(''); try { ctx.requestRender && ctx.requestRender(); } catch (_) {} }
      return undefined;
    }

    if (key === 'esc' || key === 'escape') {
      state.closed = true;
      try { if (client && typeof client.unbind === 'function') await client.unbind(); } catch (_) {}
      try {
        if (ctx.goLobby) await ctx.goLobby();
        else if (ctx.closeGame) await ctx.closeGame();
      } catch (_) {}
      return { closed: true };
    }

    if (key === 'left' || c === 'h') {
      const n = handLen();
      if (n > 0) state.cardCursor = ((state.cardCursor || 0) - 1 + n) % n;
      else state.cardCursor = Math.max(0, (state.cardCursor || 0) - 1);
      state.moveIndex = 0;
      try { ctx.requestRender && ctx.requestRender(); } catch (_) {}
      return undefined;
    }
    if (key === 'right' || c === 'l') {
      const n = handLen();
      if (n > 0) state.cardCursor = ((state.cardCursor || 0) + 1) % n;
      else state.cardCursor = (state.cardCursor || 0) + 1;
      state.moveIndex = 0;
      try { ctx.requestRender && ctx.requestRender(); } catch (_) {}
      return undefined;
    }
    if (key === 'up' || c === 'k' || c === '[' || c === ',') {
      cycleMove(-1);
      try { ctx.requestRender && ctx.requestRender(); } catch (_) {}
      return undefined;
    }
    if (key === 'down' || c === 'j' || c === ']' || c === '.') {
      cycleMove(1);
      try { ctx.requestRender && ctx.requestRender(); } catch (_) {}
      return undefined;
    }
    if (c === 'm' || c === 'M') {
      cycleMarket();
      cycleMove(1);
      try { ctx.requestRender && ctx.requestRender(); } catch (_) {}
      return undefined;
    }
    if (key === 'tab') {
      cycleMarket();
      try { ctx.requestRender && ctx.requestRender(); } catch (_) {}
      return undefined;
    }

    if (c === 'c' && key === 'c') { state.composing = true; state.draft = ''; try { ctx.requestRender && ctx.requestRender(); } catch (_) {} return undefined; }

    if (!client || state.busy) return undefined;

    if (c === 'f' || c === 'v') {
      if (typeof client.defend === 'function') return runAction(() => client.defend(), 'defend failed');
      state.statusLine = 'defend unavailable';
      return undefined;
    }
    if (c === 'd') {
      if (typeof client.draw === 'function') return runAction(() => client.draw(state.marketCursor < 0 ? -1 : state.marketCursor), 'draw failed');
      state.statusLine = 'draw unavailable'; return undefined;
    }
    if (c >= '1' && c <= '4') {
      const idx = Number(c) - 1;
      if (typeof client.draw === 'function') return runAction(() => client.draw(idx), 'draw failed');
      state.statusLine = 'draw unavailable'; return undefined;
    }
    if (c === 'p') {
      clampCursor();
      if (typeof client.discard === 'function') return runAction(() => client.discard(state.cardCursor), 'discard failed');
      if (typeof client.pass === 'function') return runAction(() => client.pass({ card: state.cardCursor }), 'pass failed');
      state.statusLine = 'discard unavailable'; return undefined;
    }
    if (key === 'enter' || key === 'return') {
      const g = state.game;
      const gs = g && g.state && typeof g.state === 'object' ? g.state : g;
      const phase = (g && g.phase) || (gs && gs.phase) || '';
      if (phase === 'draw') {
        if (typeof client.draw === 'function') return runAction(() => client.draw(state.marketCursor < 0 ? -1 : state.marketCursor), 'draw failed');
        return undefined;
      }
      const entry = selectedLegalEntry();
      if (entry && typeof client.move === 'function') {
        const id = entry.id;
        return runAction(() => client.move(id), 'move failed');
      }
      if (phase && phase !== 'draw' && !state.legal.length) {

        return undefined;
      }
      return undefined;
    }
    return undefined;
  }

  async function refresh(opts = {}) {
    if (!client || !state.gameId) { await syncFromClient(); return state.game; }
    try {
      if (typeof client.getState === 'function') await client.getState(opts && opts.forceUnbound ? { forceUnbound: true } : {});
      else if (typeof client.refresh === 'function') await client.refresh(opts);
    } catch (_) {}
    await syncFromClient();
    return state.game;
  }

  async function close() {
    state.closed = true;
    try {
      if (client && typeof client.removeListener === 'function') client.removeListener('state', onState);
      else if (client && typeof client.off === 'function') client.off('state', onState);
      else if (typeof unsubscribe === 'function') unsubscribe();
    } catch (_) {}
    try { if (client && typeof client.unbind === 'function') await client.unbind(); } catch (_) {}
  }

  return {
    id: 'rolling-jokers',
    state,
    render(opts = {}) {
      let size = {};
      try { if (ctx.getSize) size = ctx.getSize() || {}; } catch (_) {}
      return renderRollingJokers(renderState(), { ...size, ...opts, now: (opts && opts.now !== undefined ? opts.now : (size && size.now)) });
    },
    handleKey,
    open,
    refresh,
    close,
  };
}

module.exports = {
  renderRollingJokers,
  createRollingJokersScreen,
  cardLabel,
  makeTile,
  normalizeView,
};
