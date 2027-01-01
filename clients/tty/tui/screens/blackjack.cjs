'use strict';

const {
  cleanText, padVisible, truncateVisible, visibleWidth,
} = require('../ansi.cjs');
const { resolveRenderOpts, leftRight, composeScreenGrid } = require('./common.cjs');
const { cardLabel, handTotal, isBlackjack, isValidCard } = require('../../blackjack-core.cjs');

const SEAT_COUNT = 6;
const MIN_BET = 2;
const MAX_BET = 100000;
const MAX_CHAT = 400;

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

function cardTile(c, ascii = false, p = null) {
  const label = isValidCard(c) ? cardLabel(c, { ascii: Boolean(ascii) }) : null;
  if (!label) return '[??]';
  const tile = '[' + label + ']';
  if (p && !p.noColor) {
    const suit = Math.floor(c / 13);
    if (suit === 1 || suit === 2) return p.bad(tile);
  }
  return tile;
}

function cardsLine(cards, ascii, p, emptyText = '(none)') {
  if (!Array.isArray(cards) || cards.length === 0) return emptyText;
  return cards.map(c => cardTile(c, ascii, p)).join(' ');
}

function resolveMySeatIndex(view, state = {}, opts = {}) {
  if (!view || !Array.isArray(view.seats)) return -1;
  if (Number.isInteger(state.mySeatIndex) && state.mySeatIndex >= 0 && state.mySeatIndex < SEAT_COUNT) {
    const s = view.seats[state.mySeatIndex];
    if (s) return state.mySeatIndex;
  }
  const me = opts.me || state.me || view.me || null;
  if (me) return view.seats.findIndex(s => s && !s.bot && s.id === me);
  return -1;
}

function isMyTurnPure(view, mySeatIdx, state = {}, opts = {}) {
  if (!view || view.phase !== 'playing') return false;
  if (typeof state.myTurn === 'boolean' && opts.trustStateMyTurn) return state.myTurn;
  if (mySeatIdx >= 0 && view.seats[mySeatIdx]) return view.turn === view.seats[mySeatIdx].id;
  const me = opts.me || state.me || view.me || null;
  return Boolean(me && view.turn === me);
}

function countdownSeconds(view, nowMs) {
  if (!view || view.phase !== 'playing' || !Number.isFinite(Number(view.deadline))) return null;
  return Math.max(0, Math.ceil((Number(view.deadline) - nowMs) / 1000));
}

function activeHandIndex(view, mySeat, myTurn, state = {}) {
  if (!mySeat || !Array.isArray(mySeat.hands) || mySeat.hands.length === 0) return -1;
  if (myTurn && Number.isInteger(view && view.hand) && view.hand >= 0 && view.hand < mySeat.hands.length) return view.hand;
  const fh = Number.isInteger(state.focusHand) ? state.focusHand : 0;
  return Math.max(0, Math.min(mySeat.hands.length - 1, fh));
}

function phaseBannerText(view, ctxInfo, opts = {}) {
  const { myTurn, activeIdx, mySeat, now, ascii } = ctxInfo;
  const phase = (view && view.phase) || 'unknown';
  const sep = ' — ';
  if (phase === 'betting') {
    return 'BETTING' + sep + 'enter bet [b] (even 2+)' + (mySeat ? '' : ' after joining [j]') + ' then deal [d]';
  }
  if (phase === 'playing') {
    const secs = countdownSeconds(view, now);
    const cd = secs === null ? 'countdown --' : `countdown ${secs}s`;
    if (myTurn) return `PLAYING${sep}YOUR TURN hand${activeIdx + 1}${sep}${cd} (deadline)`;
    const seats = (view && view.seats) || [];
    const tIdx = seats.findIndex(s => s && s.id === view.turn);
    const tLabel = tIdx >= 0 ? `s${tIdx} ${safeText(seats[tIdx].name || (seats[tIdx].bot ? 'bot' : 'player'), ascii)}` : 'table';
    return `PLAYING${sep}waiting turn ${tLabel}${sep}${cd}`;
  }
  if (phase === 'settled') {
    const hands = (mySeat && Array.isArray(mySeat.hands)) ? mySeat.hands : [];
    const wins = hands.filter(h => h && (h.result === 'Win' || h.result === 'Blackjack')).length;
    const resSummary = hands.length ? `your results: ${hands.map((h, i) => `hand${i + 1}:${(h && h.result) || '-'}`).join(' ')}` : `round results in`;
    return `SETTLED${sep}results (${wins} won) ${resSummary}${sep}next round bet [b] / buyin [y]`;
  }
  if (phase === 'closed') return 'CLOSED' + sep + 'table closed (Esc returns to lobby)';
  return `PHASE ${safeText(phase, ascii)}`;
}

function buildContext(state = {}, opts = {}, o) {
  const view = state.game || state.view || (state.id && state.phase ? state : null) || null;
  const now = Number.isFinite(Number(opts.now !== undefined ? opts.now : state.now)) ? Number(opts.now !== undefined ? opts.now : state.now) : Date.now();
  const mySeatIdx = resolveMySeatIndex(view, state, opts);
  const mySeat = mySeatIdx >= 0 && view && Array.isArray(view.seats) ? view.seats[mySeatIdx] : null;
  const myTurn = isMyTurnPure(view, mySeatIdx, state, opts);
  const activeIdx = activeHandIndex(view, mySeat, myTurn, state);
  const bannerPlain = view ? phaseBannerText(view, { myTurn, activeIdx, mySeat, now, ascii: o.ascii }, opts) : 'NO TABLE LOADED';
  return { view, now, mySeatIdx, mySeat, myTurn, activeIdx, bannerPlain };
}

function styleBanner(text, view, myTurn, p) {
  if (!p || p.noColor) return text;
  const phase = view && view.phase;
  if (phase === 'playing' && myTurn) return p.good(text);
  if (phase === 'playing') return p.warn(text);
  if (phase === 'settled') return p.accent(text);
  if (phase === 'betting') return p.title(text);
  return p.muted(text);
}

function seatSlotText(seat, idx, view, mySeatIdx, ascii, slotW) {
  if (!seat) return padVisible(`s${idx}:open`, slotW);
  const botTag = seat.bot ? '[BOT]' : '';
  const isMe = idx === mySeatIdx ? '*' : '';
  const turnTag = view && view.phase === 'playing' && view.turn && view.turn === seat.id ? '>' : '';
  const nm = safeText(seat.name || (seat.bot ? 'Bot' : 'Player'), ascii);
  const bet = Number(seat.bet || 0);
  const txt = `s${idx}${isMe}${turnTag}${botTag}:${nm} b:${bet}`;
  return padVisible(txt, slotW);
}

function handLineParts(h, i, isActive, myTurn, view, ascii, compact) {
  const hands = Array.isArray(myHandsOf(view)) ? null : null; void hands;
  const label = `hand${i + 1}`;
  const cards = (h && Array.isArray(h.cards)) ? h.cards : [];
  const tot = handTotal(cards);
  const bet = h && h.bet !== undefined ? Number(h.bet) : 0;
  const prefix = isActive ? '> ' : '  ';
  const activeTag = isActive ? '[ACTIVE]' : (h && h.done && view && view.phase === 'playing' ? '[done]' : '');
  let resPart = '';
  if (h && h.result) resPart = compact ? ` res:${safeText(h.result, true)} ret:${h.returned !== undefined ? h.returned : 0}` : ` result:${safeText(h.result, ascii)} returned:${h.returned !== undefined ? h.returned : 0}`;
  const head = `${prefix}${label}${activeTag ? ' ' + activeTag : ''} bet:${bet} total:${tot}${resPart}`;
  return { head, cardsTxt: cardsLine(cards, ascii, null), plainHead: head, label, tot, bet };
}
function myHandsOf(v) { return v && v.myHands; }

function normalizeChatItems(view) {
  const raw = view && Array.isArray(view.chat) ? view.chat : [];
  return raw.filter(m => m && typeof m === 'object').map(m => ({
    name: String(m.name || 'P'),
    text: String(m.text !== undefined ? m.text : ''),
    at: m.at,
  }));
}

function statusOrInputText(state, view, mySeat, compact) {
  if (state.leaveConfirm) return compact ? 'Leave & cash out? y=yes n/Esc=no' : 'Leave table & cash out rack to bank? y = yes (POST leave)   n / Esc = cancel (0 POSTs)';
  if (state.closeConfirm) return compact ? 'Close table? y=yes n/Esc=no' : 'Close table for everyone? y = yes (POST close)   n / Esc = cancel (0 POSTs)';
  const mode = state.inputMode || 'none';
  if (mode === 'bet') {
    const d = state.betInput !== undefined ? state.betInput : '';
    return compact ? `Bet(even 2+): ${d}_` : `Bet amount (even ${MIN_BET}-${MAX_BET}, Enter bets, Esc cancels — 0 POSTs until Enter): ${d}_`;
  }
  if (mode === 'buyin') {
    const d = state.buyinInput !== undefined ? state.buyinInput : '';
    return compact ? `Buyin(bank>rack): ${d}_` : `Buy-in amount (bank -> rack chips, Enter buys, Esc cancels — 0 POSTs until Enter): ${d}_`;
  }
  if (mode === 'chat') {
    const d = state.chatInput !== undefined ? state.chatInput : '';
    return compact ? `Chat(${Array.from(d).length}/${MAX_CHAT}): ${d}_` : `Chat op draft (Enter send, Esc cancel, ${Array.from(d).length}/${MAX_CHAT}): ${d}_`;
  }
  if (state.statusLine) return String(state.statusLine);
  if (!mySeat) return 'Not seated — press j to join first open seat (then y buyin, b bet). Esc lobby keeps seat.';
  return 'Bet is held on seat until deal (rack debited at deal); Esc lobby detaches without leaving seat.';
}

function renderFullBlackjack(state, ctxInfo, o) {
  const { cols, rows, ascii, p } = o;
  const { view, mySeatIdx, mySeat, myTurn, activeIdx, bannerPlain } = ctxInfo;
  const g = view || {};
  const lines = [];

  const nameTxt = safeText(g.name || 'Blackjack', ascii);
  const headLeft = (ascii ? '369 TABLES > Blackjack  ' : '369 TABLES ▸ Blackjack  ') + nameTxt;
  const headRight = `v${g.version !== undefined ? g.version : '-'}${g.round !== undefined ? ' r' + g.round : ''}`;
  lines.push(leftRight(p.title(truncateVisible(headLeft, Math.max(0, cols - visibleWidth(headRight) - 2))), p.accent(headRight), cols));
  lines.push(padVisible(styleBanner(truncateVisible(bannerPlain, cols), g, myTurn, p), cols));

  const dealerCards = Array.isArray(g.dealer) ? g.dealer : [];
  const holeHidden = dealerCards.some(c => c === null || c === undefined);
  const dTiles = dealerCards.length ? cardsLine(dealerCards, ascii, p) : '(no cards yet)';
  const visibleTotal = handTotal(dealerCards);
  const dTotalTxt = !dealerCards.length
    ? 'Total: -- (dealer deals on deal [d])'
    : holeHidden
      ? `Up-card value: ${visibleTotal} (hole hidden — full total after reveal)`
      : `Total: ${visibleTotal}${isBlackjack(dealerCards, 1) ? ' [BLACKJACK]' : ''} (hole revealed)`;
  const dealerInner = [
    truncateVisible(`Cards: ${dTiles}`, cols - 4),
    truncateVisible(dTotalTxt, cols - 4),
    truncateVisible(holeHidden ? 'Hole card is hidden during play (null on wire; never shown).' : `Dealer cards: ${dealerCards.length}  phase: ${g.phase || '-'}`, cols - 4),
  ];
  const dealerBox = borderBoxSafe(dealerInner, cols, 5, `Dealer ${holeHidden && dealerCards.length ? '(up card + hole hidden)' : ''}`.trim(), ascii, p);
  lines.push(...dealerBox);

  const bottomReserve = 4;
  const seatBoxH = 5;
  const midStart = lines.length;
  const availForOwnAndSeat = Math.max(0, rows - bottomReserve - midStart - seatBoxH);

  const myHands = mySeat && Array.isArray(mySeat.hands) ? mySeat.hands : [];
  const handSlots = Math.max(1, myHands.length);
  let innerPerHand = (availForOwnAndSeat - 2 - 1) >= handSlots * 2 ? 2 : 1;
  if (myHands.length > 4) innerPerHand = 1;
  let ownInnerCount = 1 + handSlots * innerPerHand;
  let ownBoxH = Math.min(availForOwnAndSeat, ownInnerCount + 2);
  if (ownBoxH < 4) ownBoxH = Math.max(0, Math.min(availForOwnAndSeat, 4));
  let ownInnerH = Math.max(0, ownBoxH - 2);

  const seatLine = mySeat
    ? `You s${mySeatIdx} ${safeText(mySeat.name || 'you', ascii)} | rack:${mySeat.session && mySeat.session.rack !== undefined ? mySeat.session.rack : '-'} seatBet:${Number(mySeat.bet || 0)}`
    : 'You: not seated (j joins open seat)';
  const sess = mySeat && mySeat.session ? mySeat.session : null;
  const ownInner = [seatLine];
  if (ownInnerH >= 2 && !sess) {

  } else if (ownInnerH >= 3) {
    ownInner.push(truncateVisible(sess
      ? `Session rack:${sess.rack} buy:${sess.buy} wagered:${sess.wagered} returned:${sess.returned}  (bet held until deal)`
      : 'Session chips: legacy/no session object; bet shown on seat.', cols - 4));
  }

  ownInner.length = 0;
  ownInner.push(seatLine);
  const handLines2 = [];
  if (myHands.length === 0) {
    handLines2.push('  No hands yet — bet [b] between hands, buy-in [y] to rack, then deal [d].');
  } else {
    myHands.forEach((h, i) => {
      const cards = Array.isArray(h && h.cards) ? h.cards : [];
      const tot = handTotal(cards);
      const bet = h && h.bet !== undefined ? Number(h.bet) : 0;
      const isAct = i === activeIdx;
      const tag = isAct ? '[ACTIVE]' : (h && h.done && g.phase === 'playing' ? '[done]' : '');
      const prefix = isAct ? '> ' : '  ';
      const resTxt = h && h.result ? `  result: ${safeText(h.result, ascii)}  returned: ${h.returned !== undefined ? h.returned : 0}` : '';
      if (innerPerHand === 2) {
        const lineA = `${prefix}hand${i + 1}${tag ? ' ' + tag : ''} bet:${bet} total:${tot}${resTxt}`;
        const lineB = `${isAct ? '  ' : '  '}   cards: ${cardsLine(cards, ascii, p, '(none)')}`;
        handLines2.push(lineA, lineB);
      } else {
        const line1 = `${prefix}hand${i + 1}${tag ? ' ' + tag : ''} bet:${bet} total:${tot}${h && h.result ? ' res:' + safeText(h.result, ascii) + ' ret:' + (h.returned !== undefined ? h.returned : 0) : ''} cards: ${cardsLine(cards, ascii, p, '(none)')}`;
        handLines2.push(line1);
      }
    });
  }
  const usedHandLines = Math.max(0, ownInnerH - 1);
  let trimmedHandLines = handLines2.slice(0, usedHandLines);

  if (myHands.length && activeIdx >= 0 && ownInnerH >= 2 && trimmedHandLines.length < handLines2.length) {

    const compactHandLines = myHands.map((h, i) => {
      const cards = Array.isArray(h && h.cards) ? h.cards : [];
      return `${i === activeIdx ? '> ' : '  '}hand${i + 1} b:${h ? h.bet : 0} t:${handTotal(cards)}${h && h.result ? ' ' + safeText(h.result, ascii) : ''} ${cardsLine(cards, ascii, p, '')}`;
    });
    const start = Math.max(0, Math.min(myHands.length - ownInnerH, activeIdx - Math.floor(ownInnerH / 2)));
    ownInner.push(...compactHandLines.slice(start, start + ownInnerH));
  } else {
    ownInner.push(...trimmedHandLines);
  }
  void innerPerHand;
  const ownTitle = mySeat ? `Your hands (s${mySeatIdx})${myHands.length > 1 ? ' split x' + myHands.length : ''}` : 'Your hands';
  lines.push(...borderBoxSafe(ownInner.slice(0, ownInnerH), cols, ownBoxH, ownTitle, ascii, p));

  const innerW = Math.max(2, cols - 2);
  const halfW = Math.max(8, Math.floor(innerW / 2));
  const seatInner = [];
  const seatsArr = Array.isArray(g.seats) ? g.seats : [];
  for (let r = 0; r < 3; r++) {
    const a = seatSlotText(seatsArr[r * 2], r * 2, g, mySeatIdx, ascii, halfW);
    const b = seatSlotText(seatsArr[r * 2 + 1], r * 2 + 1, g, mySeatIdx, ascii, halfW);
    seatInner.push(a + b);
  }
  if (rows - bottomReserve - lines.length >= seatBoxH) {
    lines.push(...borderBoxSafe(seatInner, cols, seatBoxH, 'Seats (6)  [BOT]=bot  *=you  >=turn', ascii, p));
  }

  const chatItems = normalizeChatItems(g);
  const leftover = Math.max(0, rows - bottomReserve - lines.length);
  if (leftover > 0) {
    const older = chatItems.slice(-(leftover + 1), chatItems.length ? chatItems.length - 1 : 0).slice(-leftover);
    const filler = [];
    if (older.length) {
      for (const m of older) filler.push(padVisible(truncateVisible(p.muted('Chat ') + safeText(m.name, ascii) + ': ' + safeText(m.text, ascii), cols), cols));
    }
    const padCount = Math.max(0, leftover - filler.length);
    lines.push(...filler.slice(0, leftover));
    for (let k = 0; k < padCount; k++) lines.push(' '.repeat(cols));
  }

  const lastChat = chatItems.length ? chatItems[chatItems.length - 1] : null;
  const chatSummary = lastChat
    ? `Chat: ${safeText(lastChat.name, ascii)}: ${safeText(lastChat.text, ascii)}`
    : (mySeat ? 'Chat: no op chat yet (press t to chat, <=400 chars)' : 'Chat: seat first to chat (t)');

  const f1 = '[b] bet  [d] deal  [h] hit  [s] stand  [l] double  [p] split';
  const f2 = '[y] buyin [t] chat [x] leave(confirm) Esc:lobby(no leave) j:join r:ref';

  lines.push(padVisible(truncateVisible(statusOrInputText(state, g, mySeat, false), cols), cols));
  lines.push(padVisible(truncateVisible(chatSummary, cols), cols));
  lines.push(padVisible(p.accent ? p.accent(f1) : f1, cols));
  lines.push(padVisible(p.accent ? p.accent(f2) : f2, cols));

  const out = new Array(rows);
  for (let i = 0; i < rows; i++) out[i] = lines[i] !== undefined ? lines[i] : ' '.repeat(cols);

  const tail = lines.slice(-4);
  for (let k = 0; k < 4; k++) out[rows - 4 + k] = tail[k];

  const headPart = lines.slice(0, Math.max(0, lines.length - 4));
  const finalLines = headPart.slice(0, rows - 4).concat(tail);
  return composeScreenGrid(finalLines, cols, rows, ascii);
}

function borderBoxSafe(inner, width, height, title, ascii, p) {
  const { borderBox } = require('../ansi.cjs');
  return borderBox(inner, width, height, { title: ascii ? title : title, ascii, p });
}

function renderCompactBlackjack(state, ctxInfo, o) {
  const { cols, rows, ascii, p } = o;
  const { view, mySeatIdx, mySeat, myTurn, activeIdx, bannerPlain } = ctxInfo;
  const g = view || {};
  const cLines = [];
  const nameShort = safeText(g.name || 'BJ', ascii).slice(0, Math.max(4, Math.floor(cols / 2)));
  cLines.push(p.title(truncateVisible((ascii ? 'BJ> ' : 'BJ▸ ') + nameShort + ` v${g.version !== undefined ? g.version : '-'}`, cols)));
  let bTxt = bannerPlain;
  if (g.phase === 'playing') {
    const secs = countdownSeconds(g, ctxInfo.now);
    const cd = secs === null ? '--s' : `${secs}s`;
    bTxt = myTurn ? `PLAYING YOUR TURN hand${activeIdx + 1} ${cd}` : `PLAYING turn ${cd}`;
  } else if (g.phase === 'betting') bTxt = 'BETTING: b bet then d deal';
  else if (g.phase === 'settled') bTxt = 'SETTLED: results (bet b next)';
  else if (g.phase === 'closed') bTxt = 'CLOSED (Esc lobby)';
  cLines.push(padVisible(styleBanner(truncateVisible(bTxt, cols), g, myTurn, p), cols));

  const dealerCards = Array.isArray(g.dealer) ? g.dealer : [];
  const holeHidden = dealerCards.some(c => c === null || c === undefined);
  cLines.push(padVisible(truncateVisible(`Dlr: ${cardsLine(dealerCards, ascii, p, '(none)')}`, cols), cols));
  const dTotTxt = !dealerCards.length ? 'D tot: --' : holeHidden ? `D up:${handTotal(dealerCards)} hole hidden` : `D tot:${handTotal(dealerCards)}${isBlackjack(dealerCards, 1) ? ' BJ' : ''}`;
  cLines.push(padVisible(truncateVisible(dTotTxt, cols), cols));

  const myHands = mySeat && Array.isArray(mySeat.hands) ? mySeat.hands : [];
  cLines.push(padVisible(truncateVisible(mySeat
    ? `You s${mySeatIdx} rack:${mySeat.session && mySeat.session.rack !== undefined ? mySeat.session.rack : '-'} b:${Number(mySeat.bet || 0)}`
    : 'Not seated (j join)', cols), cols));

  const seatRowW = Math.max(2, Math.floor(cols / 3));
  const seatsArr = Array.isArray(g.seats) ? g.seats : [];
  const mkSeatRow = (start) => [0, 1, 2].map(k => {
    const idx = start + k;
    const s = seatsArr[idx];
    const txt = !s ? `s${idx}:-` : `s${idx}${idx === mySeatIdx ? '*' : ''}${s.bot ? '[B]' : ''}:${safeText(s.name || 'p', ascii).slice(0, 5)} b${Number(s.bet || 0)}`;
    return padVisible(txt, seatRowW);
  }).join('');
  const bottom5 = [
    padVisible(mkSeatRow(0), cols),
    padVisible(mkSeatRow(3), cols),
    padVisible(truncateVisible(statusOrInputText(state, g, mySeat, true), cols), cols),
    padVisible('b:bet d:deal h:hit s:stand l:double p:split', cols),
    padVisible('y:buyin t:chat x:leave Esc:lobby j:join', cols),
  ];

  const handAreaCap = Math.max(0, rows - bottom5.length - cLines.length);
  const handLines = [];
  if (!myHands.length) handLines.push('No hands (b bet, d deal)');
  else {
    for (let i = 0; i < myHands.length; i++) {
      const h = myHands[i] || {};
      const cards = Array.isArray(h.cards) ? h.cards : [];
      const isAct = i === activeIdx;
      handLines.push(`${isAct ? '>' : ' '}hand${i + 1} b:${h.bet !== undefined ? h.bet : 0} t:${handTotal(cards)}${h.result ? ' ' + safeText(h.result, ascii) + '/' + (h.returned !== undefined ? h.returned : 0) : ''} ${cardsLine(cards, true, null)}`);
    }
  }
  if (handLines.length < handAreaCap) {
    const chatItems = normalizeChatItems(g);
    if (chatItems.length) {
      const m = chatItems[chatItems.length - 1];
      handLines.push(`Chat ${safeText(m.name, ascii).slice(0, 8)}: ${safeText(m.text, ascii)}`);
    }
  }
  const all = cLines.concat(handLines.slice(0, handAreaCap));
  const finalLines = all.slice(0, rows - bottom5.length).concat(bottom5);
  return composeScreenGrid(finalLines, cols, rows, ascii);
}

function renderBlackjack(state = {}, opts = {}) {
  state = state || {}; opts = opts || {};
  const o = resolveRenderOpts(opts);
  const ctxInfo = buildContext(state, opts, o);
  if (opts.compact === true || o.cols < 72 || o.rows < 22 || !ctxInfo.view) {
    if (!ctxInfo.view) {
      const lines = [
        p_title(o, asciiTitle(o)),
        o.p.warn('No Blackjack table loaded.'),
        truncateVisible(state.statusLine || 'Open or create a table from lobby (x) or line blackjack create.', o.cols),
      ];
      const tail = ['Esc: lobby', 'q: quit keep session'];
      return composeScreenGrid(lines.concat(tail), o.cols, o.rows, o.ascii);
    }
    return renderCompactBlackjack(state, ctxInfo, o);
  }
  return renderFullBlackjack(state, ctxInfo, o);
}
function p_title(o, s) { return o.p.title(truncateVisible(s, o.cols)); }
function asciiTitle(o) { return o.ascii ? '369 TABLES > Blackjack' : '369 TABLES ▸ Blackjack'; }

function normalizeKey(ev = {}) {
  ev = ev || {};
  if (ev.type === 'paste') return { name: 'paste', ch: '', text: String(ev.text || '') };
  let name = String(ev.name || ev.key || '').toLowerCase();
  let ch = typeof ev.ch === 'string' ? ev.ch : (typeof ev.char === 'string' ? ev.char : '');
  if (name === 'return') name = 'enter';
  if (name === 'escape') name = 'esc';
  if (name === 'delete' || name === 'del') name = 'backspace';
  if (!ch && name.length === 1 && name !== ' ') ch = name;
  return { name, ch };
}

function createBlackjackScreen(ctx = {}, options = {}) {
  ctx = ctx || {}; options = options || {};
  const { backend } = ctx;
  let handle = options.handle || null;
  if (!handle) {
    const { makeBlackjackHandle } = require('../backend.cjs');
    const client = options.client || (backend && typeof backend.getBlackjackClient === 'function' ? backend.getBlackjackClient() : null);
    if (client) {
      handle = makeBlackjackHandle(backend || { isStaging: true, baseUrl: client.baseUrl }, client, {
        ownsClient: Boolean(options.ownsClient),
        connectPush: options.connectPush !== false,
      });
    } else if (backend && typeof backend.openBlackjack === 'function') {
      handle = backend.openBlackjack({ connectPush: options.connectPush !== false });
    }
  }
  if (!handle) throw new Error('createBlackjackScreen requires handle, client, or staging backend.openBlackjack');
  const client = options.client || handle.client || null;

  const state = {
    gameId: options.gameId || handle.gameId || null,
    game: (handle.store && handle.store.game) || null,
    me: options.me || (client && client.me) || null,
    mySeatIndex: -1,
    myTurn: false,
    focusHand: 0,
    joinable: Boolean(options.joinable),
    inputMode: 'none',
    betInput: '',
    buyinInput: '',
    chatInput: '',
    betDraftDefault: String(options.betDraft !== undefined ? options.betDraft : (options.bet !== undefined ? options.bet : 2)),
    buyinDraftDefault: String(options.buyinDraft !== undefined ? options.buyinDraft : (options.buyin !== undefined ? options.buyin : 100)),
    leaveConfirm: false,
    closeConfirm: false,
    statusLine: options.statusLine || 'Blackjack: b bet (2 default), d deal, h hit, s stand, l double, p split, y buyin, t chat, x leave',
    lastError: null,
    busy: false,
    closed: false,
  };

  let _closed = false;
  let _busy = false;
  let unsubState = null;
  let _tickTimer = null;
  let _lastFocusVersion = -1;
  let _expiryCheckedDeadline = null;

  function requestRender() { try { if (ctx && ctx.requestRender) ctx.requestRender(); } catch (_) {} }
  function currentGame() { return state.game || (handle.store && handle.store.game) || null; }

  function syncIdentity(g) {
    try {
      if (client) {
        if (client.me) state.me = client.me;
        const idx = typeof client.mySeatIndex === 'function' ? client.mySeatIndex(g) : -1;
        state.mySeatIndex = Number.isInteger(idx) ? idx : -1;
        state.myTurn = typeof client.isMyTurn === 'function' ? Boolean(client.isMyTurn(g)) : false;
      }
    } catch (_) {}
    if (state.mySeatIndex < 0) state.mySeatIndex = resolveMySeatIndex(g, state, { me: state.me });
  }

  function applyGame(g) {
    if (!g || typeof g !== 'object') return;
    state.game = g;
    if (g.id) state.gameId = g.id;
    syncIdentity(g);
    const s = state.mySeatIndex >= 0 && Array.isArray(g.seats) ? g.seats[state.mySeatIndex] : null;
    const len = s && Array.isArray(s.hands) ? s.hands.length : 0;
    if (g.phase === 'playing' && state.myTurn && Number.isInteger(g.hand) && (g.version !== _lastFocusVersion || state.focusHand >= len)) {
      state.focusHand = g.hand;
      _lastFocusVersion = g.version;
    } else if (state.focusHand >= Math.max(1, len)) {
      state.focusHand = Math.max(0, len - 1);
    }
  }

  function applyResult(r) {
    if (r && r.game) applyGame(r.game);
    else if (handle.store && handle.store.game) applyGame(handle.store.game);
    if (r && r.ok === false) {
      state.lastError = r.error || 'action_failed';
      state.statusLine = `${r.error || 'error'}${r.message && r.message !== r.error ? ': ' + r.message : ''}${r.local ? ' (local, 0 POSTs)' : ''}`;
    } else if (r && r.ok === true) {
      state.lastError = null;
    }
  }

  async function runOp(fn, label) {
    if (_closed) return { ok: false, error: 'screen_closed', local: true, postsSent: 0 };
    if (_busy) { state.statusLine = `${label || 'action'} already in flight...`; requestRender(); return { ok: false, error: 'busy', local: true, postsSent: 0 }; }
    _busy = true; state.busy = true;
    try {
      const r = await fn();
      applyResult(r);
      if (r && r.ok && (!state.statusLine || state.statusLine.startsWith(label))) state.statusLine = `${label} ok`;
      if (r && r.ok) state.statusLine = `${label} ok — phase=${(currentGame() || {}).phase || '-'} v=${(currentGame() || {}).version ?? '-'}`;
      requestRender();
      return r;
    } catch (e) {
      state.statusLine = `${label} error: ${String((e && e.message) || e)}`;
      requestRender();
      return { ok: false, error: state.statusLine };
    } finally {
      _busy = false; state.busy = false;
      requestRender();
    }
  }

  const opOpts = () => (state.gameId ? { gameId: state.gameId } : {});

  function doBet(n) { return runOp(() => handle.bet(n, opOpts()), 'bet'); }
  function doDeal() { return runOp(() => handle.deal(opOpts()), 'deal'); }
  function doHit() { return runOp(() => handle.hit(opOpts()), 'hit'); }
  function doStand() { return runOp(() => handle.stand(opOpts()), 'stand'); }
  function doDouble() { return runOp(() => handle.double(opOpts()), 'double'); }
  function doSplit() { return runOp(() => handle.split(opOpts()), 'split'); }
  function doBuyin(n) { return runOp(() => handle.buyin(n, opOpts()), 'buyin'); }
  function doLeave() { return runOp(() => handle.leave(opOpts()), 'leave'); }
  function doCloseTable() { return runOp(() => (typeof handle.closeTable === 'function' ? handle.closeTable(opOpts()) : handle.close(opOpts())), 'close'); }

  async function sendChatText(text) {
    const clean = String(text === undefined ? state.chatInput : text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (!clean || clean.length > MAX_CHAT) {
      state.statusLine = clean ? `Chat too long (${clean.length}/${MAX_CHAT}) — 0 POSTs` : 'Chat empty — 0 POSTs';
      requestRender();
      return { ok: false, error: clean ? 'chat_text_too_long' : 'chat_text_empty', local: true, postsSent: 0 };
    }
    state.inputMode = 'none'; state.chatInput = '';
    return runOp(() => handle.chat(clean, opOpts()), 'chat');
  }

  async function joinSeat(seatArg) {
    const g = currentGame();
    const seats = (g && Array.isArray(g.seats)) ? g.seats : [];
    let seat = seatArg;
    if (seat === undefined || seat === null) seat = seats.findIndex(s => !s);
    if (!Number.isInteger(seat) || seat < 0 || seat >= SEAT_COUNT) {
      state.statusLine = 'No open seat to join (all 6 seats taken or invalid seat).';
      requestRender();
      return { ok: false, error: 'no_open_seat', local: true, postsSent: 0 };
    }
    return runOp(() => handle.join({ seat, ...opOpts() }), `join s${seat}`);
  }

  async function refresh(opts = {}) {
    if (_closed) return { ok: false, error: 'screen_closed' };
    try {
      const r = typeof handle.getState === 'function' ? await handle.getState({ ...opOpts(), forceUnbound: opts.forceUnbound !== false }) : { ok: false };
      if (r && r.game) applyGame(r.game);
      else if (handle.store && handle.store.game) applyGame(handle.store.game);
      if (!opts.quiet) state.statusLine = r && r.ok !== false ? `Refreshed v${(currentGame() || {}).version ?? '-'}` : `Refresh failed: ${(r && r.error) || 'error'}`;
      requestRender();
      return r;
    } catch (e) {
      if (!opts.quiet) state.statusLine = 'Refresh error: ' + String((e && e.message) || e);
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  async function open(gameIdOrOpts, maybeOpts) {
    if (_closed) return { ok: false, error: 'screen_closed' };
    const o = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? { ...gameIdOrOpts } : { ...(maybeOpts || {}) };
    const target = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || o.gameId || state.gameId || handle.gameId;
    if (!target) { state.statusLine = 'No Blackjack table id — create from lobby (x) or line blackjack create.'; requestRender(); return { ok: false, error: 'no_game_id' }; }
    state.gameId = target;
    if (o.joinable !== undefined) state.joinable = Boolean(o.joinable);
    state.statusLine = `Opening Blackjack table ${target}...`;
    requestRender();
    let r;
    try {
      r = await handle.open(target, { connectPush: options.connectPush !== false, ...o });
    } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    if (_closed) return r;
    applyGame((r && r.game) || (handle.store && handle.store.game));
    syncIdentity(currentGame());
    const g = currentGame();
    if (g) {
      state.statusLine = `Loaded "${cleanText(g.name || 'table')}" phase=${g.phase} v=${g.version}${state.mySeatIndex >= 0 ? ' seated s' + state.mySeatIndex : ' (unseated — j join)'}`;
      if (o.statusLine) state.statusLine = o.statusLine;
      else if (options.statusLineAfterOpen) state.statusLine = options.statusLineAfterOpen;
    } else {
      state.statusLine = `Open failed: ${(r && (r.message || r.error)) || 'error'}`;
    }
    requestRender();
    return { ...(r || {}), ok: Boolean(g), game: g };
  }

  async function close() {
    if (_closed) return;
    _closed = true;
    state.closed = true;
    if (_tickTimer) { clearInterval(_tickTimer); _tickTimer = null; }
    if (typeof unsubState === 'function') { try { unsubState(); } catch (_) {} unsubState = null; }
    try { if (handle && typeof handle.unbind === 'function') handle.unbind(); } catch (_) {}
    if (handle && typeof handle.close === 'function') {
      try { await handle.close('blackjack_screen_detach'); } catch (_) {}
    }
  }

  async function leaveToLobby() {
    await close();
    try {
      if (ctx && typeof ctx.goLobby === 'function') await ctx.goLobby({ quiet: true });
      else if (ctx && typeof ctx.closeGame) await ctx.closeGame();
    } catch (_) {}
  }

  async function handleKey(ev = {}) {
    if (_closed) return undefined;
    const { name, ch, text } = normalizeKey(ev);
    const c = ch || '';

    if (name === 'paste') {
      if (state.inputMode === 'bet' || state.inputMode === 'buyin') {
        const digits = String(text || '').replace(/[^0-9]/g, '').slice(0, 6);
        if (state.inputMode === 'bet') state.betInput = (state.betInput + digits).slice(0, 6);
        else state.buyinInput = (state.buyinInput + digits).slice(0, 6);
        requestRender();
      } else if (state.inputMode === 'chat') {
        state.chatInput = (state.chatInput + String(text || '').replace(/[\u0000-\u001f\u007f]/g, ' ')).slice(0, MAX_CHAT);
        requestRender();
      }
      return undefined;
    }

    if (state.leaveConfirm) {
      if (name === 'esc' || c === 'n' || c === 'N') {
        state.leaveConfirm = false;
        state.statusLine = 'Leave cancelled (0 POSTs) — still seated.';
        requestRender(); return undefined;
      }
      if (c === 'y' || c === 'Y') {
        state.leaveConfirm = false;
        await doLeave();
        return undefined;
      }
      return undefined;
    }
    if (state.closeConfirm) {
      if (name === 'esc' || c === 'n' || c === 'N') {
        state.closeConfirm = false;
        state.statusLine = 'Close table cancelled (0 POSTs).';
        requestRender(); return undefined;
      }
      if (c === 'y' || c === 'Y') {
        state.closeConfirm = false;
        await doCloseTable();
        return undefined;
      }
      return undefined;
    }

    if (name === 'esc') {
      if (state.inputMode !== 'none') {
        state.inputMode = 'none'; state.betInput = ''; state.buyinInput = ''; state.chatInput = '';
        state.statusLine = 'Input cancelled (0 POSTs).';
        requestRender();
      } else {
        await leaveToLobby();
      }
      return undefined;
    }

    if (state.inputMode === 'bet' || state.inputMode === 'buyin') {
      const isBet = state.inputMode === 'bet';
      const field = isBet ? 'betInput' : 'buyinInput';
      if (name === 'enter') {
        const raw = String(state[field] || '').trim();
        const n = Number(raw);
        if (!raw || !Number.isSafeInteger(n)) {
          state.statusLine = isBet ? 'Enter a whole-number even bet (2..100000) — 0 POSTs' : 'Enter a positive whole-chip buy-in — 0 POSTs';
          requestRender(); return { ok: false, local: true, postsSent: 0 };
        }
        if (isBet && (n < MIN_BET || n > MAX_BET || n % 2 !== 0)) {
          state.statusLine = `Bet must be an even integer ${MIN_BET}-${MAX_BET} (got ${n}) — 0 POSTs`;
          requestRender(); return { ok: false, error: 'invalid_bet', local: true, postsSent: 0 };
        }
        if (!isBet && n <= 0) {
          state.statusLine = 'Buy-in must be a positive integer — 0 POSTs';
          requestRender(); return { ok: false, error: 'invalid_buyin', local: true, postsSent: 0 };
        }
        state.inputMode = 'none'; state[field] = '';
        if (isBet) return doBet(n);
        return doBuyin(n);
      }
      if (name === 'backspace') { state[field] = Array.from(state[field]).slice(0, -1).join(''); requestRender(); return undefined; }
      if (c && /^[0-9]$/.test(c) && state[field].length < 6) { state[field] += c; requestRender(); }
      return undefined;
    }

    if (state.inputMode === 'chat') {
      if (name === 'enter') { return sendChatText(state.chatInput); }
      if (name === 'backspace') { state.chatInput = Array.from(state.chatInput).slice(0, -1).join(''); requestRender(); return undefined; }
      if (c && c >= ' ' && c !== '\x7f') {
        state.chatInput = Array.from(state.chatInput + c).slice(0, MAX_CHAT).join('');
        requestRender();
      }
      return undefined;
    }

    const lc = c.toLowerCase();
    if (lc === 'b') {
      state.inputMode = 'bet';
      const g = currentGame();
      const s = state.mySeatIndex >= 0 && g && Array.isArray(g.seats) ? g.seats[state.mySeatIndex] : null;
      state.betInput = state.betDraftDefault || (s && Number(s.bet) > 0 ? String(s.bet) : '2');
      if (!state.betDraftDefault && s && Number(s.bet) > 0) state.betInput = String(s.bet);
      state.statusLine = '';
      requestRender(); return undefined;
    }
    if (lc === 'd') return doDeal();
    if (lc === 'h') return doHit();
    if (lc === 's') return doStand();
    if (lc === 'l') return doDouble();
    if (lc === 'p') return doSplit();
    if (lc === 't') { state.inputMode = 'chat'; state.chatInput = ''; state.statusLine = ''; requestRender(); return undefined; }
    if (lc === 'y') { state.inputMode = 'buyin'; state.buyinInput = state.buyinDraftDefault || '100'; state.statusLine = ''; requestRender(); return undefined; }
    if (lc === 'x') { state.leaveConfirm = true; state.statusLine = ''; requestRender(); return undefined; }
    if (lc === 'j') { return joinSeat(); }
    if (c === 'C') { state.closeConfirm = true; state.statusLine = ''; requestRender(); return undefined; }
    if (name === 'tab') {
      const g = currentGame();
      const s = state.mySeatIndex >= 0 && g && Array.isArray(g.seats) ? g.seats[state.mySeatIndex] : null;
      const n = s && Array.isArray(s.hands) ? s.hands.length : 0;
      if (n > 1) state.focusHand = (state.focusHand + 1) % n;
      requestRender(); return undefined;
    }
    if (lc === 'r' || lc === 'u') { return refresh(); }
    if (c === 'T') { if (ctx && ctx.cycleTheme) ctx.cycleTheme(); return undefined; }
    if (c === '?') { if (ctx && ctx.showHelp) ctx.showHelp('blackjack'); return undefined; }
    if (lc === 'q') { if (ctx && ctx.quitKeepSession) ctx.quitKeepSession(); return undefined; }
    return undefined;
  }

  if (typeof handle.onState === 'function') {
    unsubState = handle.onState(() => {
      if (_closed) return;
      if (handle.store && handle.store.game) applyGame(handle.store.game);
      syncIdentity(currentGame());
      requestRender();
    });
  } else if (client && typeof client.on === 'function') {
    const fn = () => { if (_closed) return; if (client.store && client.store.game) applyGame(client.store.game); syncIdentity(currentGame()); requestRender(); };
    client.on('state', fn);
    unsubState = () => { try { client.removeListener('state', fn); } catch (_) {} };
  }

  function startTickTimer() {
    if (_tickTimer || options.tickMs === 0) return;
    _tickTimer = setInterval(() => {
      if (_closed) return;
      const g = currentGame();
      if (g && g.phase === 'playing') {
        requestRender();
        const d = Number(g.deadline);
        if (Number.isFinite(d) && Date.now() > d + 1500 && _expiryCheckedDeadline !== d) {
          _expiryCheckedDeadline = d;
          refresh({ quiet: true }).catch(() => {});
        }
      }
    }, 1000);
    if (typeof _tickTimer.unref === 'function') _tickTimer.unref();
  }

  applyGame(state.game);
  startTickTimer();

  return {
    id: 'blackjack',
    state,
    handle,
    client,
    render(opts = {}) {
      const defaults = (ctx && typeof ctx.renderDefaults === 'function') ? ctx.renderDefaults() : {};
      return renderBlackjack({ ...state, game: currentGame() }, { ...defaults, ...opts });
    },
    open,
    refresh,
    refreshAll: refresh,
    isEditing: () => !_closed && (state.inputMode !== 'none' || state.leaveConfirm || state.closeConfirm),
    handleKey,
    bet: doBet,
    deal: doDeal,
    hit: doHit,
    stand: doStand,
    double: doDouble,
    split: doSplit,
    buyin: doBuyin,
    leave: doLeave,
    closeTable: doCloseTable,
    chat: sendChatText,
    sendChat: sendChatText,
    join: joinSeat,
    close,
    onEnter(params = {}) {
      startTickTimer();
      if (params.joinable !== undefined) state.joinable = Boolean(params.joinable);
      if (params.gameId) state.gameId = params.gameId;
      if (params.skipOpen) {
        applyGame((handle.store && handle.store.game) || state.game);
        syncIdentity(currentGame());
        requestRender();
        return Promise.resolve({ ok: Boolean(currentGame()), game: currentGame() });
      }
      if (state.gameId && !state.game) return open(state.gameId, { joinable: state.joinable });
      applyGame((handle.store && handle.store.game) || state.game);
      requestRender();
      return Promise.resolve({ ok: Boolean(currentGame()), game: currentGame() });
    },
    onResume() { syncIdentity(currentGame()); requestRender(); },
    onLeave() {},
  };
}

module.exports = {
  renderBlackjack,
  createBlackjackScreen,
  cardTile,
  cardsLine,
  countdownSeconds,
  activeHandIndex,
  phaseBannerText,
  resolveMySeatIndex,
  normalizeKey,
  SEAT_COUNT,
  MIN_BET,
  MAX_BET,
  MAX_CHAT,
};
