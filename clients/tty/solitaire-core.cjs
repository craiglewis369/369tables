'use strict';

const crypto = require('crypto');
const { BackgammonClient, STAGING_ORIGIN } = require('./backgammon-core.cjs');
const { BindingLedger } = require('./client-core/index.cjs');
const { normalizeTableChatText } = require('./chess-core.cjs');

const SOLITAIRE_PATH = '/api/369tables/solitaire';
const SOLITAIRE_LOBBY_BIND_KEY = 'solitaire:';
const LOBBY_BIND_KEY = SOLITAIRE_LOBBY_BIND_KEY;
const HINT_EVENT = 'gameHint5c';
const CHAT_HINT_EVENT = 'chatHint5';
const MAX_CHAT_LEN = 120;
const REQUEST_ID_RE = /^[\w-]{16,100}$/;
const SUITS = Object.freeze(['S', 'H', 'C', 'D']);
const SOLO_VALUES = Object.freeze([1, 10, 25, 50, 100]);
const MAX_CHAT_TEXT_LEN = MAX_CHAT_LEN;

function makeSolitaireRequestId() {
  return 'ttysol_' + crypto.randomBytes(12).toString('hex');
}

function sleep(ms, timerSet = null) {
  return new Promise(resolve => {
    const entry = { t: null, done: null };
    const finish = () => {
      if (timerSet) timerSet.delete(entry);
      resolve();
    };
    entry.done = finish;
    entry.t = setTimeout(finish, Math.max(0, ms));
    if (timerSet) timerSet.add(entry);
    else if (entry.t && typeof entry.t.unref === 'function') entry.t.unref();
  });
}

function isRed(cardOrSuit) {
  const s = typeof cardOrSuit === 'string' ? cardOrSuit : (cardOrSuit && cardOrSuit.s);
  return s === 'H' || s === 'D';
}

function rankLabel(r) {
  const n = Number(r);
  if (n === 1) return 'A';
  if (n === 11) return 'J';
  if (n === 12) return 'Q';
  if (n === 13) return 'K';
  return Number.isFinite(n) ? String(n) : '?';
}

function suitGlyph(s, ascii = false) {
  if (ascii) return s === 'S' ? 'S' : s === 'H' ? 'H' : s === 'D' ? 'D' : s === 'C' ? 'C' : '?';
  return s === 'S' ? '♠' : s === 'H' ? '♥' : s === 'D' ? '♦' : s === 'C' ? '♣' : '?';
}

function boardSeat(board, opts = {}) {
  if (opts && opts.seat !== undefined && opts.seat !== null && Number.isInteger(Number(opts.seat)) && Number(opts.seat) >= 0) return Number(opts.seat);
  if (board && board.seat !== undefined && board.seat !== null && Number.isInteger(Number(board.seat)) && Number(board.seat) >= 0) return Number(board.seat);
  return null;
}

function resolveSource(board, foundations, from, opts = {}) {
  if (!board || typeof board !== 'object' || !from || typeof from !== 'object') return { ok: false, error: 'invalid_source' };
  const seat = boardSeat(board, opts);
  let pile = null, index = -1, cleanFrom = null;
  if (from.kind === 'tableau') {
    if (!Number.isInteger(from.pile) || from.pile < 0 || from.pile > 6 || !Number.isInteger(from.index)) return { ok: false, error: 'invalid_source' };
    if (!Array.isArray(board.tableau) || !Array.isArray(board.tableau[from.pile])) return { ok: false, error: 'invalid_source' };
    pile = board.tableau[from.pile];
    index = from.index;
    cleanFrom = { kind: 'tableau', pile: from.pile, index: from.index };
  } else if (from.kind === 'waste') {
    pile = Array.isArray(board.waste) ? board.waste : [];
    index = pile.length - 1;
    cleanFrom = { kind: 'waste' };
  } else if (from.kind === 'foundation') {
    if (!Number.isInteger(from.pile) || !Array.isArray(foundations) || !foundations[from.pile]) return { ok: false, error: 'invalid_source' };
    pile = Array.isArray(foundations[from.pile].cards) ? foundations[from.pile].cards : [];
    index = pile.length - 1;
    cleanFrom = { kind: 'foundation', pile: from.pile };
  } else {
    return { ok: false, error: 'invalid_source' };
  }

  const cards = Array.isArray(pile) && index >= 0 ? pile.slice(index) : [];
  if (index < 0 || !cards.length || !cards[0] || cards[0].up !== true) return { ok: false, error: 'invalid_source' };
  if (cards.some(c => !c || (seat !== null ? c.owner !== seat : c.owner !== cards[0].owner))) {
    return { ok: false, error: 'invalid_source' };
  }
  if (from.kind === 'foundation' && cards.length !== 1) return { ok: false, error: 'invalid_source' };
  for (let i = 1; i < cards.length; i++) {
    if (!cards[i] || cards[i].up !== true || cards[i - 1].r !== cards[i].r + 1 || isRed(cards[i - 1]) === isRed(cards[i])) {
      return { ok: false, error: 'invalid_sequence' };
    }
  }
  return { ok: true, pile, index, cards, cleanFrom, seat: seat !== null ? seat : cards[0].owner };
}

function resolveDestination(board, foundations, src, to) {
  if (!to || typeof to !== 'object') return { ok: false, error: 'invalid_destination' };
  const card = src.cards[0];
  if (to.kind === 'tableau') {
    if (!Number.isInteger(to.pile) || to.pile < 0 || to.pile > 6 || !Array.isArray(board.tableau) || !Array.isArray(board.tableau[to.pile])) {
      return { ok: false, error: 'invalid_destination' };
    }
    if (src.cleanFrom.kind === 'tableau' && src.cleanFrom.pile === to.pile) return { ok: false, error: 'invalid_destination' };
    const target = board.tableau[to.pile];
    const top = target.length ? target[target.length - 1] : null;
    if (top) {
      if (top.up !== true || top.r !== card.r + 1 || isRed(top) === isRed(card)) return { ok: false, error: 'illegal_tableau_move' };
    } else if (card.r !== 13) {
      return { ok: false, error: 'illegal_tableau_move' };
    }
    return { ok: true, target, cleanTo: { kind: 'tableau', pile: to.pile } };
  }
  if (to.kind === 'foundation') {
    const f = Array.isArray(foundations) && Number.isInteger(to.pile) ? foundations[to.pile] : null;
    if (!f || src.cards.length !== 1 || src.cleanFrom.kind === 'foundation') return { ok: false, error: 'invalid_destination' };
    if (!Array.isArray(f.cards)) return { ok: false, error: 'invalid_destination' };
    if (card.s !== f.suit || card.r !== f.cards.length + 1) return { ok: false, error: 'illegal_foundation_move' };
    return { ok: true, target: f.cards, cleanTo: { kind: 'foundation', pile: to.pile }, foundation: f };
  }
  return { ok: false, error: 'invalid_destination' };
}

function legalMoves(board, foundations, opts = {}) {
  opts = opts || {};
  if (!board || typeof board !== 'object' || board.done) return [];
  const fnds = Array.isArray(foundations) ? foundations : (Array.isArray(board.foundations) ? board.foundations : []);
  const tableau = Array.isArray(board.tableau) ? board.tableau : [];
  const waste = Array.isArray(board.waste) ? board.waste : [];
  const froms = [];
  if (waste.length) froms.push({ kind: 'waste' });
  for (let pile = 0; pile < tableau.length && pile < 7; pile++) {
    const p = Array.isArray(tableau[pile]) ? tableau[pile] : [];
    for (let index = 0; index < p.length; index++) {
      if (p[index] && p[index].up === true) froms.push({ kind: 'tableau', pile, index });
    }
  }
  if (opts.includeFoundationSources === true) {
    for (let pile = 0; pile < fnds.length; pile++) {
      const cards = fnds[pile] && Array.isArray(fnds[pile].cards) ? fnds[pile].cards : [];
      if (cards.length) froms.push({ kind: 'foundation', pile });
    }
  }

  const out = [];
  for (const from of froms) {
    const src = resolveSource(board, fnds, from, opts);
    if (!src.ok) continue;
    for (const kind of ['foundation', 'tableau']) {
      const count = kind === 'tableau' ? 7 : fnds.length;
      for (let pile = 0; pile < count; pile++) {
        const to = { kind, pile };
        const dst = resolveDestination(board, fnds, src, to);
        if (!dst.ok) continue;
        if (kind === 'tableau' && from.kind === 'tableau' && from.index === 0 && dst.target.length === 0) continue;
        out.push({ from: src.cleanFrom, to, cardId: src.cards[0].id });
      }
    }
  }
  return out;
}

function checkMove(board, foundations, from, to, cardId, opts = {}) {
  const src = resolveSource(board, foundations, from, opts);
  if (!src.ok) return src;
  const dst = resolveDestination(board, foundations, src, to);
  if (!dst.ok) return dst;
  const actualCardId = src.cards[0].id;
  if (cardId !== undefined && cardId !== null && cardId !== actualCardId) {
    return { ok: false, error: 'stale_card', expectedCardId: actualCardId, givenCardId: cardId };
  }
  return { ok: true, from: src.cleanFrom, to: dst.cleanTo, cardId: actualCardId, cardCount: src.cards.length };
}

function foundationCountFor(foundations, seat) {
  if (!Array.isArray(foundations)) return 0;
  const s = Number(seat);
  let n = 0;
  for (const f of foundations) {
    const cards = f && Array.isArray(f.cards) ? f.cards : [];
    if (!Number.isInteger(s) || s < 0) n += cards.length;
    else n += cards.filter(c => c && Number(c.owner) === s).length;
  }
  return n;
}

function scoreInfo(viewOrBoard, foundationsArg, seatArg) {
  const isView = Boolean(viewOrBoard && viewOrBoard.board && typeof viewOrBoard.board === 'object');
  const board = isView ? viewOrBoard.board : (viewOrBoard || {});
  const foundations = isView ? (viewOrBoard.foundations || foundationsArg || []) : (foundationsArg || []);
  const seat = seatArg !== undefined ? Number(seatArg) : Number(isView ? viewOrBoard.seat : (board.seat !== undefined ? board.seat : 0));
  const value = Number(isView ? (viewOrBoard.value !== undefined ? viewOrBoard.value : 1) : 1) || 1;
  const paid = Number(board.paid !== undefined ? board.paid : 0) || 0;
  const foundationsCount = foundationCountFor(foundations, seat);
  const score = (paid * 5 - 52) * value;
  return {
    paid,
    foundationsCount,
    value,
    score,
    scoreFormula: `(paid*5-52)*value = (${paid}*5-52)*${value} = ${score}`,
    pass: Number(board.pass !== undefined ? board.pass : 1),
    stock: Number(board.stock !== undefined ? board.stock : 0),
  };
}

function buildSolitaireCreateBody(opts = {}, defaultRequestId = makeSolitaireRequestId()) {
  if (typeof opts === 'number') opts = { draw: opts };
  opts = opts || {};
  const requestId = String(opts.requestId || defaultRequestId);
  if (!REQUEST_ID_RE.test(requestId)) {
    return { ok: false, error: 'invalid_request_id', message: 'requestId must match ^[\\w-]{16,100}$', local: true };
  }
  if (opts.practice === false) {
    return { ok: false, error: 'practice_only_client_guard', message: 'SolitaireClient is practice-only (practice:true, confirmBuyIn:0)', local: true };
  }
  if (opts.confirmBuyIn !== undefined && Number(opts.confirmBuyIn) !== 0) {
    return { ok: false, error: 'practice_only_client_guard', message: 'confirmBuyIn must be 0 for practice', local: true };
  }
  const capacity = opts.capacity !== undefined ? Number(opts.capacity) : 1;
  const draw = opts.draw !== undefined ? Number(opts.draw) : 1;
  const value = opts.value !== undefined ? Number(opts.value) : 1;
  const playMode = opts.playMode !== undefined ? String(opts.playMode) : 'simultaneous';
  if (capacity !== 1 && capacity !== 2) return { ok: false, error: 'invalid_setup', field: 'capacity', local: true };
  if (draw !== 1 && draw !== 3) return { ok: false, error: 'invalid_setup', field: 'draw', local: true };
  if (playMode !== 'simultaneous' && playMode !== 'turn-based') return { ok: false, error: 'invalid_play_mode', local: true };
  if (playMode === 'turn-based' && capacity !== 2) return { ok: false, error: 'invalid_play_mode', reason: 'turn-based requires capacity 2', local: true };
  if (!Number.isSafeInteger(value) || value < 1 || value > 10000 || (capacity === 1 && !SOLO_VALUES.includes(value))) {
    return { ok: false, error: 'invalid_card_value', local: true };
  }
  const body = { requestId, practice: true, capacity, draw, value, confirmBuyIn: 0, playMode };
  if (playMode === 'turn-based' && opts.turnLimit !== undefined && opts.turnLimit !== null) {
    const tl = Number(opts.turnLimit);
    if (!Number.isInteger(tl) || tl < 0) return { ok: false, error: 'invalid_turn_limit', local: true };
    body.turnLimit = tl;
  }
  return { ok: true, body, requestId };
}

function parseSolitaireMoveSpec(input) {
  const raw = String(input == null ? '' : input).trim();
  if (!raw) return { ok: false, error: 'invalid_move_notation', input: raw };
  if (/^first$/i.test(raw)) return { ok: true, first: true, spec: 'first' };
  const parts = raw.split(/\s*(?:->|-|\s+)\s*/).filter(Boolean);
  if (parts.length !== 2) return { ok: false, error: 'invalid_move_notation', input: raw };

  const s = parts[0].toLowerCase();
  const d = parts[1].toLowerCase();
  let from = null, to = null, indexExplicit = false;

  if (s === 'waste' || s === 'w') {
    from = { kind: 'waste' };
  } else {
    const m = /^t([1-9]\d*)(?:[.:](\d+))?$/.exec(s);
    if (m) {
      const n = Number(m[1]);
      if (n < 1 || n > 7) return { ok: false, error: 'invalid_pile_number', side: 'from', input: raw };
      from = { kind: 'tableau', pile: n - 1 };
      if (m[2] !== undefined) {
        indexExplicit = true;
        from.index = Number(m[2]);
      }
    } else {
      const mf = /^f([1-9]\d*)$/.exec(s);
      if (mf) from = { kind: 'foundation', pile: Number(mf[1]) - 1 };
    }
  }
  if (!from) return { ok: false, error: 'invalid_move_notation', side: 'from', input: raw };

  const mt = /^t([1-9]\d*)$/.exec(d);
  const mf2 = /^f([1-9]\d*)$/.exec(d);
  if (mt) {
    const n = Number(mt[1]);
    if (n < 1 || n > 7) return { ok: false, error: 'invalid_pile_number', side: 'to', input: raw };
    to = { kind: 'tableau', pile: n - 1 };
  } else if (mf2) {
    to = { kind: 'foundation', pile: Number(mf2[1]) - 1 };
  } else {
    return { ok: false, error: 'invalid_move_notation', side: 'to', input: raw };
  }
  return { ok: true, from, to, indexExplicit, spec: raw };
}

function sameFromLocation(a, b) {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'waste') return true;
  if (a.pile !== b.pile) return false;
  if (a.kind === 'tableau' && a.index !== undefined && b.index !== undefined) return a.index === b.index;
  return true;
}

function resolveMoveSpec(view, specInput, opts = {}) {
  const board = view && view.board;
  const foundations = (view && view.foundations) || [];
  const isFirst = specInput === 'first' || (specInput && typeof specInput === 'object' && specInput.first === true);
  if (isFirst) {
    let legal = legalMoves(board, foundations);
    if (typeof opts.filter === 'function') legal = legal.filter(m => opts.filter(m, view));
    let chosen = typeof opts.pick === 'function' ? opts.pick(legal, view) : null;
    if (!chosen) chosen = legal[0] || null;
    if (!chosen) return { ok: false, error: 'no_legal_moves_available' };
    return { ok: true, from: chosen.from, to: chosen.to, cardId: chosen.cardId, first: true };
  }

  let parsed = null;
  if (typeof specInput === 'string') {
    const p = parseSolitaireMoveSpec(specInput);
    if (!p.ok) return p;
    parsed = p;
  } else if (specInput && typeof specInput === 'object' && specInput.from && specInput.to) {
    parsed = {
      from: { ...specInput.from },
      to: { ...specInput.to },
      cardId: specInput.cardId,
      indexExplicit: specInput.from.index !== undefined && specInput.from.index !== null,
    };
  } else {
    return { ok: false, error: 'invalid_move_spec' };
  }

  let { from, to } = parsed;
  const cardId = parsed.cardId !== undefined ? parsed.cardId : opts.cardId;
  if (!from || !to) return { ok: false, error: 'invalid_move_spec' };

  if (from.kind === 'tableau' && (from.index === undefined || from.index === null)) {
    const legal = legalMoves(board, foundations);
    const matches = legal.filter(m => sameFromLocation(m.from, from) && m.to.kind === to.kind && m.to.pile === to.pile);
    if (!matches.length) return { ok: false, error: 'illegal_move', from, to, reason: 'no_legal_moves_for_typed_source_target' };
    const chosen = matches[0];
    from = { kind: 'tableau', pile: chosen.from.pile, index: chosen.from.index };
    return { ok: true, from, to: { ...to }, cardId: cardId !== undefined ? cardId : chosen.cardId };
  }
  return { ok: true, from: { ...from }, to: { ...to }, cardId };
}

function extractChatView(json) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.messages)) return null;
  return {
    ok: Boolean(json.ok),
    messages: json.messages.slice(),
    canSend: Boolean(json.canSend),
    hasOlder: Boolean(json.hasOlder),
    allowBotTableTalk: json.allowBotTableTalk !== false,
    serverNow: Number.isFinite(Number(json.serverNow)) ? Number(json.serverNow) : null,
  };
}

class SolitaireClient extends BackgammonClient {
  constructor(opts = {}) {
    super({ ...opts, baseUrl: opts.baseUrl || STAGING_ORIGIN, hintEvent: HINT_EVENT });
    this.hintEvent = HINT_EVENT;
    this.chatHintEvent = CHAT_HINT_EVENT;
    this.chatHintCoalesceMs = Math.max(0, Number(opts.chatHintCoalesceMs !== undefined ? opts.chatHintCoalesceMs : 160) || 0);
    this.chatFallbackCadenceMs = Math.max(250, Number(opts.chatFallbackCadenceMs) || 5000);
    this.maxStaleAttempts = opts.maxStaleAttempts !== undefined ? Math.max(0, Number(opts.maxStaleAttempts)) : 4;

    this.ownsChatLedger = !opts.chatLedger;
    this.chatLedger = opts.chatLedger || new BindingLedger({
      transport: this.transport,
      push: this.push,
      flags: this.flags,
      leaseMs: opts.leaseMs || 70000,
      renewIntervalMs: opts.renewIntervalMs || 25000,
      reprobeBackoffMs: opts.reprobeBackoffMs || [1000, 3000, 8000, 15000],
      manageFlags: false,
      slotPerPeer: 1,
      random: this.random,
    });

    this.chatGameId = null;
    this.chatStore = this._emptyChatStore(null);
    this._ownedChatKeys = new Set();
    this._chatHintTimer = null;
    this._chatRefetchInFlight = false;
    this._chatRefetchInFlightPromise = null;
    this._chatRefetchQueued = false;
    this._chatFallbackTimer = null;
    this._chatFallbackInFlight = false;
    this._solClosePromise = null;

    this.opponentBoard = null;
    this.ownBoard = null;
    this.foundations = [];

    Object.assign(this.stats, {
      chatHintsReceived: 0,
      chatHintsCoalesced: 0,
      chatRefetchesStarted: 0,
      chatRefetchesCompleted: 0,
      chatRefetchesFailed: 0,
      chatFallbackStarts: 0,
      chatFallbackStops: 0,
      chatFallbackPollsStarted: 0,
      chatFallbackPollsOk: 0,
      chatFallbackPollsSkippedInFlight: 0,
      chatPosts: 0,
      chatBlockedLocal: 0,
      nonAuth403Ignored: 0,
      staleBoardConflicts: 0,
      foundationChangedConflicts: 0,
    });

    this._onChatLedgerBound = (out) => {
      if (this._closed || !out) return;
      if (out.key === this._chatLedgerKey(this.chatGameId) && out.verified && out.bound) {
        this.stopChatFallback('chat_bind_verified');
      }
      this.emit('chat-bind', {
        verified: Boolean(out && out.verified),
        bound: Boolean(out && out.bound),
        key: out ? out.key : null,
        seq: out ? out.seq : null,
        epoch: out ? out.epoch : null,
        reason: out ? out.reason : null,
      });
    };
    this.chatLedger.on('bound', this._onChatLedgerBound);

    this._onSolChatPushEvent = (ev) => {
      if (this._closed || !ev || ev.event !== CHAT_HINT_EVENT) return;
      if (ev.epoch !== undefined && this.push && typeof this.push.epoch === 'number' && ev.epoch !== this.push.epoch) return;
      this._onChatHint(ev);
    };
    if (this.push && typeof this.push.on === 'function') this.push.on('event', this._onSolChatPushEvent);

    this._onSolFlagsTransition = (t) => {
      if (this._closed || !t) return;
      if (t.kind === 'tableLink5' && t.tablePushOn === false && this.chatGameId) this.startChatFallback('tableLink_off');
    };
    if (this.flags && typeof this.flags.on === 'function') this.flags.on('transition', this._onSolFlagsTransition);
  }

  get opponent() { return this.opponentBoard; }

  getOpponentBoard() { return this.opponentBoard; }
  getOwnBoard() { return this.store.game ? this.store.game.board : this.ownBoard; }

  gamePath(gameId = this.gameId) {
    if (!gameId || typeof gameId !== 'string') throw new Error('gameId required');
    return SOLITAIRE_PATH + '/' + encodeURIComponent(gameId);
  }

  gameKey(gameId = this.gameId) {
    if (!gameId || typeof gameId !== 'string') throw new Error('gameId required');
    return 'solitaire:' + gameId;
  }

  chatPath(gameId = this.gameId, opts = {}) {
    const base = this.gamePath(gameId) + '/chat';
    return opts.before ? base + '?before=' + encodeURIComponent(String(opts.before)) : base;
  }

  _chatLedgerKey(gameId) {
    return gameId ? 'chat:solitaire:' + gameId : null;
  }

  _handleAuthStatus(status) {
    if (status === 401) return super._handleAuthStatus(status);
    if (status === 403) this.stats.nonAuth403Ignored += 1;
  }

  _resetStoreForNewGame(gameId) {
    super._resetStoreForNewGame(gameId);
    this.opponentBoard = null;
    this.ownBoard = null;
    this.foundations = [];
  }

  _applyGame(game, meta = {}) {

    const looksSolitaire = Boolean(game && typeof game === 'object' && (
      game.kind === 'solitaire' ||
      (game.board && Array.isArray(game.board.tableau) && Array.isArray(game.foundations))
    ));
    if (!looksSolitaire || !Number.isFinite(Number(game.version))) {
      return { applied: false, reason: 'not_solitaire_game_view' };
    }
    const r = super._applyGame(game, meta);
    if (r && (r.applied || game === this.store.game)) {
      this.ownBoard = this.store.game ? (this.store.game.board || null) : null;
      this.opponentBoard = this.store.game ? (this.store.game.opponent || null) : null;
      this.foundations = this.store.game && Array.isArray(this.store.game.foundations) ? this.store.game.foundations : [];
      this.store.opponent = this.opponentBoard;
    }
    return r;
  }

  async fetchAuthoritativeGame(gameId = this.gameId, opts = {}) {
    if (!gameId) throw new Error('fetchAuthoritativeGame requires gameId');
    const res = await this.transport.get(this.gamePath(gameId), { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    return {
      status: res.status,
      ok: res.status === 200 && Boolean(j && j.game && j.ok !== false),
      game: j && j.game ? j.game : null,
      xTableLink: (res.headers && (res.headers['x-table-link'] || res.headers['X-Table-Link'])) || null,
      xTableTag: (res.headers && (res.headers['x-table-tag'] || res.headers['X-Table-Tag'])) || null,
      loginCount: this.loginCount,
    };
  }

  legalMoves(viewOrOpts = null, maybeOpts = {}) {

    if (viewOrOpts && typeof viewOrOpts === 'object' && Array.isArray(viewOrOpts.tableau)) {
      const fnds = Array.isArray(maybeOpts) ? maybeOpts : this.foundations;
      const o = Array.isArray(maybeOpts) ? {} : (maybeOpts || {});
      return legalMoves(viewOrOpts, fnds, o);
    }
    let view = this.store.game;
    let opts = maybeOpts || {};
    if (viewOrOpts && typeof viewOrOpts === 'object') {
      if (viewOrOpts.board && Array.isArray(viewOrOpts.board.tableau)) view = viewOrOpts;
      else {
        opts = viewOrOpts;
        if (opts.view) view = opts.view;
      }
    }
    if (!view || !view.board) return [];
    return legalMoves(view.board, view.foundations || this.foundations || [], opts);
  }

  legal(viewOrOpts, maybeOpts) { return this.legalMoves(viewOrOpts, maybeOpts); }

  async _ensurePush(opts = {}) {
    if (opts.ensurePush === false) return null;
    if (this.push && !['open', 'ready'].includes(this.push.state)) {
      try { return await this.connectPush({ waitReady: true, timeoutMs: opts.pushTimeoutMs || 8000 }); } catch (_) { return null; }
    }
    if (this.push && typeof this.push.waitForReady === 'function' && this.push.state && !['open', 'ready'].includes(this.push.state)) {
      try { await this.push.waitForReady({ timeoutMs: 4000 }); } catch (_) {}
    }
    return null;
  }

  async list(opts = {}) {
    const wantBind = opts.bind !== false;
    const unboundRead = async (extra = {}) => {
      const res = await this.transport.get(SOLITAIRE_PATH, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
      this._handleAuthStatus(res.status);
      const j = typeof res.json === 'function' ? res.json() : null;
      return {
        ok: res.status === 200 && Boolean(j && j.ok !== false && Array.isArray(j.games)),
        status: res.status,
        bank: j && j.bank !== undefined ? j.bank : null,
        stats: (j && j.stats) || null,
        games: (j && j.games) || [],
        raw: j || null,
        error: j && j.error ? j.error : (res.status === 200 ? null : 'http_' + res.status),
        boundVerified: false,
        isBoundLobby: false,
        boundKey: null,
        ...extra,
      };
    };

    if (wantBind && this.ledger) {
      if (opts.ensurePush !== false) await this._ensurePush(opts);
      this._ownedBindingKeys.add(SOLITAIRE_LOBBY_BIND_KEY);
      let out = await this.ledger.bind(SOLITAIRE_LOBBY_BIND_KEY, {
        path: SOLITAIRE_PATH,
        focus: opts.focus !== false,
        reason: opts.reason || 'solitaire_lobby_list',
        timeoutMs: opts.timeoutMs,
      });
      if (!(out && out.verified) && opts.retryBind !== false && !this._closed) {
        out = await this.ledger.bind(SOLITAIRE_LOBBY_BIND_KEY, {
          path: SOLITAIRE_PATH,
          focus: true,
          reason: 'solitaire_lobby_reprobe',
          forceProbe: true,
          timeoutMs: opts.timeoutMs,
        });
      }
      const envelope = (out && out.game && Array.isArray(out.game.games)) ? out.game
        : (out && out.raw && Array.isArray(out.raw.games)) ? out.raw
          : (out && Array.isArray(out.games)) ? out : null;
      if (envelope) {
        return {
          ok: true,
          status: out.status || 200,
          bank: envelope.bank !== undefined ? envelope.bank : null,
          stats: envelope.stats || null,
          games: envelope.games || [],
          raw: envelope,
          bind: out,
          boundVerified: Boolean(out && out.verified),
          isBoundLobby: Boolean(out && out.verified && out.bound),
          boundKey: SOLITAIRE_LOBBY_BIND_KEY,
          viaUnboundRead: false,
        };
      }
      return unboundRead({ bind: out, boundVerified: Boolean(out && out.verified), viaUnboundRead: true });
    }
    return unboundRead({ viaUnboundRead: true });
  }

  async create(opts = {}) { return this.createPractice(opts); }
  async createPracticeVsBot(opts = {}) { return this.createPractice(opts); }

  async createPracticeH2H(opts = {}) {
    return this.createPractice({ playMode: 'simultaneous', ...(opts || {}), capacity: 2 });
  }

  async createPractice(optsOrDraw = {}) {
    const opts = typeof optsOrDraw === 'number' ? { draw: optsOrDraw } : { ...(optsOrDraw || {}) };
    return this._createSolitaire(opts, 'createPractice');
  }

  async _createSolitaire(opts, callerLabel) {
    if (this._closed) return { ok: false, error: 'client_closed', local: true, status: 0, postsSent: 0 };
    const built = buildSolitaireCreateBody(opts, makeSolitaireRequestId());
    if (!built.ok) return { ...built, status: 0, postsSent: 0, callerLabel };
    const { body, requestId } = built;
    let res;
    try {
      res = await this.transport.post(SOLITAIRE_PATH, body, { timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    } catch (err) {

      return { ok: false, error: 'network_error_on_create', message: String((err && err.message) || err), requestId, retryableWithSameRequestId: true, postsSent: 1 };
    }
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (res.status !== 200 || !j || j.ok === false || !j.game) {
      return { ok: false, status: res.status, error: (j && j.error) || 'create_failed', raw: j || null, requestId, postsSent: 1, callerLabel };
    }
    const game = j.game;
    if (this.store.gameId !== game.id) this._resetStoreForNewGame(game.id);
    this.gameId = game.id;
    this.store.gameId = game.id;
    this._applyGame(game, { source: 'create', localSeq: ++this._reqSeq });

    let bindOut = null;
    if (opts.bind !== false) {
      if (opts.ensurePush !== false) await this._ensurePush(opts);
      bindOut = await this.bind(game.id, { focus: true, reason: 'after_create_bind', timeoutMs: opts.timeoutMs });
      if (!(bindOut && bindOut.verified) && opts.retryBind !== false && !this._closed) {
        try { bindOut = await this.bind(game.id, { focus: true, reason: 'after_create_reprobe', forceProbe: true, timeoutMs: opts.timeoutMs }); } catch (_) {}
      }
    }
    if (opts.chat !== false && !this._closed) {
      try { await this.bindChat(game.id, { timeoutMs: opts.timeoutMs }); } catch (_) {}
    }
    const cur = this.store.game || game;
    return {
      ok: true,
      callerLabel,
      gameId: game.id,
      requestId,
      game: cur,
      createdGame: game,
      status: cur.status,
      practice: game.practice,
      buyIn: game.buyIn,
      capacity: game.capacity,
      draw: game.draw,
      maxPasses: game.maxPasses,
      playMode: game.playMode || 'simultaneous',
      seat: cur.seat,
      board: cur.board,
      foundations: cur.foundations || [],
      opponentBoard: this.opponentBoard,
      bind: bindOut,
      bound: Boolean(bindOut && bindOut.verified && bindOut.bound),
      verified: Boolean(bindOut && bindOut.verified),
      boundVerified: Boolean(bindOut && bindOut.verified),
      postsSent: 1,
      legal: legalMoves(cur.board, cur.foundations || []),
    };
  }

  async open(gameIdOrOpts = null, maybeOpts = {}) {
    const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? { ...gameIdOrOpts } : { ...(maybeOpts || {}) };
    const gameId = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || opts.gameId || opts.id || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, postsSent: 0 };
    if (this._closed) return { ok: false, error: 'client_closed', local: true, postsSent: 0 };
    if (this.store.gameId !== gameId || !this.store.game) this._resetStoreForNewGame(gameId);
    this.gameId = gameId;
    this.store.gameId = gameId;
    if (opts.connectPush !== false) await this._ensurePush(opts);
    let b;
    try {
      b = await this.bind(gameId, { focus: opts.focus !== false, reason: opts.reason || 'open_bind', timeoutMs: opts.timeoutMs });
      if (!(b && b.verified) && opts.retryBind !== false) {
        b = await this.bind(gameId, { focus: true, reason: 'open_bind_reprobe', forceProbe: true, timeoutMs: opts.timeoutMs });
      }
    } catch (e) {
      return { ok: false, error: 'bind_failed', message: String((e && e.message) || e), gameId, postsSent: 0 };
    }
    let g = this.store.game || (b && b.game) || null;
    if (!g || opts.refresh !== false) {
      try { g = (await this.getState({ gameId, forceUnbound: Boolean(opts.unboundRefresh !== undefined ? opts.unboundRefresh : true), source: 'open_get' })) || g; } catch (_) {}
    }
    if (opts.chat !== false && !this._closed) {
      try { await this.bindChat(gameId, { timeoutMs: opts.timeoutMs }); } catch (_) {}
    }
    const cur = this.store.game || g;
    const fnds = (cur && cur.foundations) || [];
    const brd = (cur && cur.board) || null;
    return {
      ok: Boolean(cur),
      gameId,
      bound: Boolean(b && b.verified && b.bound),
      verified: Boolean(b && b.verified),
      boundVerified: Boolean(b && b.verified),
      isBound: this.isBound(gameId),
      bind: b,
      game: cur,
      status: cur && cur.status,
      version: cur && cur.version,
      seat: cur && cur.seat,
      turn: cur && cur.turn,
      board: brd,
      foundations: fnds,
      opponent: cur && cur.opponent ? cur.opponent : null,
      opponentBoard: this.opponentBoard,
      legal: brd ? legalMoves(brd, fnds) : [],
    };
  }

  async show(gameIdOrOpts = null, maybeOpts = {}) {
    const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? { ...gameIdOrOpts } : { ...(maybeOpts || {}) };
    const gameId = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || opts.gameId || opts.id || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, game: null };
    const f = await this.fetchAuthoritativeGame(gameId, opts);
    if (opts.apply !== false && f.game && Number(f.game.seat) >= 0) {
      if (this.store.gameId !== gameId || this.gameId !== gameId) this._resetStoreForNewGame(gameId);
      this.gameId = gameId;
      this.store.gameId = gameId;
      this._applyGame(f.game, { source: 'show_unbound', localSeq: ++this._reqSeq });
    } else if (opts.apply !== false && f.game) {

      this.gameId = gameId;
    }
    const g = f.game;
    const fnds = (g && g.foundations) || [];
    const brd = (g && g.board) || null;
    return {
      ...f,
      gameId,
      game: g,
      status: g && g.status,
      version: g && g.version,
      turn: g && g.turn,
      seat: g && g.seat,
      board: brd,
      foundations: fnds,
      opponent: (g && g.opponent) || null,
      opponentBoard: this.opponentBoard,
      score: brd ? scoreInfo(g) : null,
      legal: brd ? legalMoves(brd, fnds) : [],
    };
  }

  async join(gameIdOrOpts = null, maybeOpts = {}) {
    const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? { ...gameIdOrOpts } : { ...(maybeOpts || {}) };
    const gameId = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || opts.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, status: 0, postsSent: 0 };
    const r = await this._runSolitaireAction('join', (view, version) => {
      if (!view) return { localReject: { ok: false, error: 'no_view', local: true, status: 0, postsSent: 0 } };
      if (!opts.force) {
        if (view.practice !== true || Number(view.buyIn || 0) !== 0) {
          return { localReject: { ok: false, error: 'practice_only_client_guard', local: true, status: 0, postsSent: 0, buyIn: view.buyIn } };
        }
        if (view.status !== 'waiting') {
          return { localReject: { ok: false, error: 'cannot_join', statusValue: view.status, local: true, status: 0, postsSent: 0 } };
        }
      }
      const confirmBuyIn = opts.confirmBuyIn !== undefined ? Number(opts.confirmBuyIn) : Number(view.buyIn || 0);
      if (!opts.force && confirmBuyIn !== 0) {
        return { localReject: { ok: false, error: 'practice_only_client_guard', local: true, status: 0, postsSent: 0, confirmBuyIn } };
      }
      return { body: { version, confirmBuyIn } };
    }, { ...opts, gameId });

    if (r.ok && opts.bind !== false) {
      try {
        await this._ensurePush(opts);
        let b = await this.bind(gameId, { focus: true, reason: 'after_join_bind', timeoutMs: opts.timeoutMs });
        if (!(b && b.verified) && !this._closed) b = await this.bind(gameId, { focus: true, reason: 'after_join_reprobe', forceProbe: true });
        r.bind = b;
        r.bound = Boolean(b && b.verified && b.bound);
        r.verified = Boolean(b && b.verified);
        r.boundVerified = Boolean(b && b.verified);
        r.isBound = this.isBound(gameId);
      } catch (_) {}
    }
    if (r.ok && opts.chat !== false && !this._closed) {
      try { await this.bindChat(gameId, { timeoutMs: opts.timeoutMs }); } catch (_) {}
    }
    const g = this.store.game || r.game;
    return { ...r, game: g, seat: g && g.seat, status: g && g.status, board: g && g.board, opponentBoard: this.opponentBoard };
  }

  draw(optsOrGameId = {}) {
    let opts = {};
    if (typeof optsOrGameId === 'string') opts = { gameId: optsOrGameId };
    else opts = { ...(optsOrGameId || {}) };
    let firstBefore = null;
    return this._runSolitaireAction('draw', (view, version) => {
      if (!opts.force && view) {
        if (view.status !== 'active') return { localReject: { ok: false, error: 'not_active', statusValue: view.status, local: true, status: 0, postsSent: 0 } };
        if (!view.board || view.board.done) return { localReject: { ok: false, error: 'deal_already_finished', local: true, status: 0, postsSent: 0 } };
        if (view.playMode === 'turn-based') {
          if (Number(view.turn) !== Number(view.seat)) return { localReject: { ok: false, error: 'not_your_turn', turn: view.turn, seat: view.seat, local: true, status: 0, postsSent: 0 } };
          if (view.drawUsed) return { localReject: { ok: false, error: 'draw_used_this_turn', local: true, status: 0, postsSent: 0 } };
        }
        const maxPasses = Number(view.maxPasses || (Number(view.draw) === 3 ? 3 : 1));
        const pass = Number(view.board.pass !== undefined ? view.board.pass : 1);
        const stock = Number(view.board.stock || 0);
        const wasteShown = Array.isArray(view.board.waste) ? view.board.waste.length : 0;
        if (stock <= 0 && !(wasteShown > 0 && pass < maxPasses)) {
          return {
            localReject: {
              ok: false, error: 'stock_limit_reached', local: true, status: 0, postsSent: 0,
              pass, maxPasses, stock, wasteShown,
              reason: stock <= 0 ? (wasteShown <= 0 ? 'stock_and_waste_empty' : 'pass_limit_reached') : 'stock_positive',
            },
          };
        }
      }
      const b = view && view.board ? view.board : { stock: 0, pass: 1, waste: [], revision: 0 };
      if (!firstBefore) firstBefore = { stock: Number(b.stock || 0), pass: Number(b.pass || 1), wasteShown: Array.isArray(b.waste) ? b.waste.length : 0, revision: b.revision, version: view.version };
      const body = { version, playerVersion: b.revision };
      if (view && view.playMode === 'turn-based') body.turnNumber = view.turnNumber;
      return { body };
    }, opts).then(r => {
      const g = r.game || (r.raw && r.raw.game) || null;
      const ab = g && g.board ? g.board : null;
      if (firstBefore && ab) {
        const passAfter = Number(ab.pass || 1);
        r.stockBefore = firstBefore.stock;
        r.stockAfter = Number(ab.stock || 0);
        r.passBefore = firstBefore.pass;
        r.passAfter = passAfter;
        r.wasteBeforeShown = firstBefore.wasteShown;
        r.wasteAfterShown = Array.isArray(ab.waste) ? ab.waste.length : 0;
        r.wasteDelta = r.wasteAfterShown - firstBefore.wasteShown;
        r.recycled = Boolean(r.ok && passAfter > firstBefore.pass);
        r.revisionBefore = firstBefore.revision;
        r.revisionAfter = ab.revision;
      }
      r.drawSetting = g && g.draw !== undefined ? g.draw : undefined;
      r.maxPassesAfter = g && g.maxPasses !== undefined ? g.maxPasses : undefined;
      return r;
    });
  }

  move(fromOrSpec, toOrOpts, cardIdOrOpts, maybeOpts) {
    let from = null, to = null, cardId = null, opts = {}, specStr = null;
    if (typeof fromOrSpec === 'string') {
      specStr = fromOrSpec;
      opts = (toOrOpts && typeof toOrOpts === 'object') ? { ...toOrOpts } : {};
    } else if (fromOrSpec && typeof fromOrSpec === 'object' && fromOrSpec.from && fromOrSpec.to) {
      opts = (toOrOpts && typeof toOrOpts === 'object') ? { ...toOrOpts } : {};
      from = { ...fromOrSpec.from };
      to = { ...fromOrSpec.to };
      cardId = fromOrSpec.cardId !== undefined ? fromOrSpec.cardId : null;
    } else {
      from = fromOrSpec && typeof fromOrSpec === 'object' ? { ...fromOrSpec } : fromOrSpec;
      to = toOrOpts && typeof toOrOpts === 'object' ? { ...toOrOpts } : toOrOpts;
      if (typeof cardIdOrOpts === 'string') {
        cardId = cardIdOrOpts;
        opts = { ...(maybeOpts || {}) };
      } else {
        opts = { ...(cardIdOrOpts || {}) };
      }
      if (cardId === null && opts.cardId !== undefined) cardId = opts.cardId;
    }

    let beforeMeta = null;
    return this._runSolitaireAction('move', (view, version, iteration) => {
      if (!opts.force && view) {
        if (view.status !== 'active') return { localReject: { ok: false, error: 'not_active', statusValue: view.status, local: true, status: 0, postsSent: 0 } };
        if (!view.board || view.board.done) return { localReject: { ok: false, error: 'deal_already_finished', local: true, status: 0, postsSent: 0 } };
        if (view.playMode === 'turn-based' && Number(view.turn) !== Number(view.seat)) {
          return { localReject: { ok: false, error: 'not_your_turn', turn: view.turn, seat: view.seat, local: true, status: 0, postsSent: 0 } };
        }
      }
      const board = view && view.board;
      const foundations = (view && view.foundations) || [];
      const inputSpec = specStr !== null ? specStr : { from, to, cardId: cardId !== undefined && cardId !== null ? cardId : undefined };
      const resolved = resolveMoveSpec(view, inputSpec, opts);
      if (!resolved.ok) {
        return { localReject: { ok: false, error: resolved.error || 'illegal_move', reason: resolved.reason, local: true, status: 0, postsSent: 0, from, to } };
      }
      const wantedCardId = resolved.cardId !== undefined && resolved.cardId !== null ? resolved.cardId : cardId;
      const chk = checkMove(board, foundations, resolved.from, resolved.to, wantedCardId, { seat: view.seat });
      if (!chk.ok) {
        return { localReject: { ok: false, error: chk.error, local: true, status: 0, postsSent: 0, from: resolved.from, to: resolved.to, detail: chk } };
      }
      if (!beforeMeta) {
        beforeMeta = {
          from: chk.from, to: chk.to, cardId: chk.cardId, cardCount: chk.cardCount,
          paidBefore: Number(board.paid || 0), revisionBefore: board.revision, versionBefore: view.version,
        };
      }
      const body = {
        version,
        playerVersion: board.revision,
        from: chk.from,
        to: chk.to,
        cardId: chk.cardId,
      };
      if (chk.to.kind === 'foundation') {
        const explicitHeight = opts.foundationHeight !== undefined && iteration === 0;
        body.foundationHeight = explicitHeight ? Number(opts.foundationHeight) : foundations[chk.to.pile].cards.length;
      }
      if (view.playMode === 'turn-based') body.turnNumber = view.turnNumber;
      return { body };
    }, opts).then(r => {
      const g = r.game || null;
      if (beforeMeta) {
        r.from = beforeMeta.from;
        r.to = beforeMeta.to;
        r.cardId = beforeMeta.cardId;
        r.cardCount = beforeMeta.cardCount;
        r.paidBefore = beforeMeta.paidBefore;
        r.paidAfter = g && g.board ? Number(g.board.paid || 0) : null;
        r.revisionBefore = beforeMeta.revisionBefore;
        r.revisionAfter = g && g.board ? g.board.revision : null;
      }
      r.score = g && g.board ? scoreInfo(g) : null;
      return r;
    });
  }

  moveFirst(opts = {}) { return this.move('first', opts); }

  finish(optsOrGameId = {}) {
    const opts = typeof optsOrGameId === 'string' ? { gameId: optsOrGameId } : { ...(optsOrGameId || {}) };
    return this._runSolitaireAction('finish', (view, version) => {
      if (view && view.board && view.board.done && !opts.force) {
        return { localReject: { ok: true, alreadyDone: true, local: true, status: 0, postsSent: 0 } };
      }
      if (view && view.status === 'finished' && !opts.force) {
        return { localReject: { ok: true, alreadyFinished: true, local: true, status: 0, postsSent: 0 } };
      }
      if (!opts.force && view && view.status !== 'active') {
        return { localReject: { ok: false, error: 'not_active', statusValue: view.status, local: true, status: 0, postsSent: 0 } };
      }
      const b = (view && view.board) || {};
      const body = {
        version,
        playerVersion: b.revision,
        playerSeat: opts.playerSeat !== undefined ? Number(opts.playerSeat) : Number(view && view.seat),
      };
      if (view && view.playMode === 'turn-based') body.turnNumber = view.turnNumber;
      return { body };
    }, opts).then(r => {
      r.done = Boolean(r.game && r.game.board && r.game.board.done);
      return r;
    });
  }

  resign(opts = {}) { return this.finish(opts); }

  cancel(optsOrGameId = {}) {
    const opts = typeof optsOrGameId === 'string' ? { gameId: optsOrGameId } : { ...(optsOrGameId || {}) };
    return this._runSolitaireAction('cancel', (view, version) => {
      if (!opts.force && view) {
        if (view.status !== 'waiting') return { localReject: { ok: false, error: 'cannot_cancel', reason: 'status_' + view.status, local: true, status: 0, postsSent: 0 } };
        if (Number(view.seat) !== 0) return { localReject: { ok: false, error: 'cannot_cancel', reason: 'host_seat_0_only', local: true, status: 0, postsSent: 0 } };
      }
      return { body: { version } };
    }, opts);
  }

  _runTurnEndAction(action, optsOrGameId) {
    const opts = typeof optsOrGameId === 'string' ? { gameId: optsOrGameId } : { ...(optsOrGameId || {}) };
    return this._runSolitaireAction(action, (view, version) => {
      if (!opts.force && view) {
        if (view.playMode !== 'turn-based') return { localReject: { ok: false, error: 'not_turn_based', playMode: view.playMode, local: true, status: 0, postsSent: 0 } };
        if (view.status !== 'active') return { localReject: { ok: false, error: 'not_active', local: true, status: 0, postsSent: 0 } };
        if (view.board && view.board.done) return { localReject: { ok: false, error: 'deal_already_finished', local: true, status: 0, postsSent: 0 } };
        if (Number(view.turn) !== Number(view.seat)) return { localReject: { ok: false, error: 'not_your_turn', turn: view.turn, seat: view.seat, local: true, status: 0, postsSent: 0 } };
      }
      const b = (view && view.board) || {};
      return { body: { version, playerVersion: b.revision, turnNumber: view.turnNumber } };
    }, opts);
  }

  pass(opts = {}) { return this._runTurnEndAction('pass', opts); }
  endTurn(opts = {}) { return this._runTurnEndAction('end-turn', opts); }

  async cleanupGame(opts = {}, maybeOtherClients = null) {
    if (typeof opts === 'string') opts = { gameId: opts };
    const otherClients = maybeOtherClients || opts.otherClients || [];
    const gameId = opts.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true };

    let g = null;
    try {
      const f = await this.fetchAuthoritativeGame(gameId);
      if (f.game) g = f.game;
    } catch (_) {}
    if (!g) return { ok: false, error: 'game_not_found_or_fetch_failed', gameId, status: 0 };
    if (g.status === 'finished') return { ok: true, alreadyFinished: true, status: 'finished', finalStatus: 'finished', game: g, actionTaken: 'none' };
    if (Number(g.seat) < 0) {
      return { ok: false, error: 'not_seated_cannot_cleanup', status: g.status, game: g, actionTaken: 'none' };
    }

    let r = null;
    let actionTaken = null;
    if (g.status === 'waiting') {
      r = await this.cancel({ ...opts, gameId });
      actionTaken = 'cancel';
    } else if (g.status === 'active') {
      if (g.board && g.board.done) {
        r = { ok: true, alreadyDone: true, postsSent: 0, game: g };
        actionTaken = 'already_done';
      } else {
        r = await this.finish({ ...opts, gameId });
        actionTaken = 'finish';
      }
    } else {
      return { ok: false, error: 'unknown_status_for_cleanup', status: g.status, game: g };
    }

    let finalGame = (r && r.game) || g;
    try {
      const f = await this.fetchAuthoritativeGame(gameId);
      if (f.game) finalGame = f.game;
    } catch (_) {}

    if (finalGame && finalGame.status === 'active' && Array.isArray(otherClients) && otherClients.length) {
      for (const oc of otherClients) {
        if (!oc || typeof oc.cleanupGame !== 'function') continue;
        if (finalGame.status === 'finished') break;
        try {
          await oc.cleanupGame({ gameId, otherClients: [this] });
          const f = await this.fetchAuthoritativeGame(gameId);
          if (f.game) finalGame = f.game;
        } catch (_) {}
      }
    }

    return {
      ok: Boolean(finalGame && finalGame.status === 'finished'),
      actionTaken,
      status: finalGame && finalGame.status,
      finalStatus: finalGame && finalGame.status,
      reason: finalGame && finalGame.reason,
      ownDone: Boolean(finalGame && finalGame.board && finalGame.board.done),
      awaitingOtherPlayersFinish: Boolean(finalGame && finalGame.status === 'active'),
      game: finalGame,
      actionResult: r && { ok: r.ok, error: r.error || null, postsSent: r.postsSent },
    };
  }

  async _runSolitaireAction(action, buildPayload, opts = {}) {
    const gameId = opts.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, postsSent: 0 };
    if (this._closed) return { ok: false, error: 'client_closed', local: true, postsSent: 0 };

    const requestId = opts.requestId !== undefined ? String(opts.requestId) : makeSolitaireRequestId();
    if (!REQUEST_ID_RE.test(requestId)) {
      return { ok: false, error: 'invalid_request_id', local: true, status: 0, postsSent: 0, action };
    }

    if (this.store.gameId !== gameId) this._resetStoreForNewGame(gameId);
    this.gameId = gameId;
    this.store.gameId = gameId;

    const maxStale = opts.maxStaleAttempts !== undefined ? Math.max(0, Number(opts.maxStaleAttempts)) : this.maxStaleAttempts;
    const maxIterations = 1 + maxStale;

    let postsSent = 0, staleRetries = 0, reGets = 0, iterations = 0;
    const conflicts = [];

    let view = null;
    if (opts.view && iterations === 0) {
      view = opts.view;
    } else if (opts.refresh !== false || !this.store.game || this.store.game.id !== gameId) {
      try {
        view = await this.getState({ gameId, forceUnbound: Boolean(opts.unboundRefresh !== undefined ? opts.unboundRefresh : true), source: action + '_pre_get' });
        reGets += 1;
      } catch (err) {
        view = (this.store.game && this.store.game.id === gameId) ? this.store.game : null;
        if (!view) {
          return { ok: false, error: 'initial_state_fetch_failed', message: String((err && err.message) || err), action, postsSent: 0, local: true, requestId };
        }
      }
    } else {
      view = this.store.game;
    }

    while (iterations < maxIterations) {
      if (this._closed) return { ok: false, error: 'client_closed', action, postsSent, requestId, attempts: postsSent };
      const version = (iterations === 0 && opts.version !== undefined) ? opts.version : view.version;
      const built = buildPayload(view, version, iterations) || {};
      const iterationIndex = iterations;
      iterations += 1;

      if (built.localReject) {
        const lr = built.localReject;
        return {
          ...lr,
          action,
          requestId,
          game: (this.store.game && this.store.game.id === gameId) ? this.store.game : (lr.game || view),
          version: (this.store.game && this.store.game.id === gameId) ? this.store.version : view.version,
          postsSent,
          attempts: postsSent,
          reGets,
          staleRetries,
          conflicts,
          iterations,
          iterationIndex,
        };
      }

      const body = { ...(built.body || {}) };
      if (body.requestId === undefined) body.requestId = requestId;
      if (body.version === undefined) body.version = version;

      const path = this.gamePath(gameId) + '/' + action;
      postsSent += 1;
      this.stats.actionPosts += 1;

      let res;
      try {
        res = await this.transport.post(path, body, { timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
      } catch (err) {
        this.stats.ambiguousNetworkRegets += 1;
        let fresh = null;
        try { fresh = await this.getState({ gameId, forceUnbound: true, source: action + '_ambiguous_reget' }); reGets += 1; } catch (_) {}
        return {
          ok: false,
          error: 'network_error_after_post',
          message: String((err && err.message) || err),
          action,
          requestId,
          versionBefore: body.version,
          versionAfter: fresh ? fresh.version : null,
          versionAdvanced: Boolean(fresh && Number(fresh.version) > Number(body.version)),
          reFetched: Boolean(fresh),
          postsSent,
          attempts: postsSent,
          reGets,
          game: this.store.game,
        };
      }

      this._handleAuthStatus(res.status);
      const j = typeof res.json === 'function' ? res.json() : null;
      const errCode = j && j.error;

      if (res.status === 200 && j && j.game && j.ok !== false) {
        const applyRes = this._applyGame(j.game, { source: action + '_post', localSeq: ++this._reqSeq });
        const current = this.store.game || j.game;
        return {
          ok: true,
          action,
          requestId,
          game: current,
          actionGame: j.game,
          versionBefore: body.version,
          versionAfter: j.game.version,
          storeVersion: this.store.version,
          storeAppliedFromPost: applyRes.applied,
          status: current && current.status,
          board: current && current.board,
          foundations: current && current.foundations,
          opponent: current && current.opponent ? current.opponent : null,
          opponentBoard: this.opponentBoard,
          turn: current && current.turn,
          turnNumber: current && current.turnNumber,
          postsSent,
          attempts: postsSent,
          reGets,
          staleGameRetries: staleRetries,
          staleBoardRetries: staleRetries,
          conflicts,
        };
      }

      const conflictCodes = ['stale_board', 'foundation_changed', 'stale_game', 'stale_turn'];
      if (conflictCodes.includes(errCode)) {
        if (staleRetries >= maxStale) {
          return {
            ok: false, error: errCode, status: res.status, exhausted: true, action, requestId,
            attempts: postsSent, postsSent, reGets, staleGameRetries: staleRetries,
            version: view.version, game: this.store.game, conflicts,
          };
        }
        staleRetries += 1;
        if (errCode === 'stale_board') this.stats.staleBoardConflicts += 1;
        if (errCode === 'foundation_changed') this.stats.foundationChangedConflicts += 1;
        this.stats.staleGameConflicts += 1;
        conflicts.push({ type: errCode, httpStatus: res.status, versionSent: body.version, playerVersionSent: body.playerVersion, attempt: staleRetries });
        await sleep(Math.min(600, 80 * staleRetries), this._sleepTimers);
        try {
          const fresh = await this.getState({ gameId, forceUnbound: true, source: action + '_stale_reget' });
          if (fresh) view = fresh;
          reGets += 1;
        } catch (_) {
          if (this.store.game && this.store.game.id === gameId) view = this.store.game;
        }
        continue;
      }

      return {
        ok: false,
        status: res.status,
        error: errCode || ('http_' + res.status),
        raw: j,
        action,
        requestId,
        versionBefore: body.version,
        version: this.store.version,
        postsSent,
        attempts: postsSent,
        reGets,
        staleGameRetries: staleRetries,
        game: this.store.game,
        conflicts,
      };
    }

    return { ok: false, error: 'action_attempt_cap_reached', action, requestId, attempts: postsSent, postsSent, iterations, game: this.store.game, conflicts };
  }

  _emptyChatStore(gameId) {
    return {
      gameId, messages: [], canSend: false, hasOlder: false, allowBotTableTalk: true,
      serverNow: null, lastFetchAtIso: null, lastSource: null,
    };
  }

  _applyChat(view, gameId, source = 'unknown') {
    if (!view) return { applied: false };
    const prevCount = this.chatStore && this.chatStore.gameId === gameId && Array.isArray(this.chatStore.messages) ? this.chatStore.messages.length : 0;
    this.chatStore = { ...view, gameId, lastFetchAtIso: new Date().toISOString(), lastSource: source };
    const info = { gameId, ...this.chatStore, messages: this.chatStore.messages.slice(), prevCount };
    this.emit('chat', info);
    return { applied: true, count: view.messages.length, prevCount };
  }

  getChatSnapshot() {
    return { ...this.chatStore, messages: (this.chatStore.messages || []).slice(), isChatBound: this.isChatBound(this.chatStore.gameId || this.chatGameId) };
  }

  isChatBound(gameId = this.chatGameId) {
    if (!gameId || this._closed) return false;
    const key = this._chatLedgerKey(gameId);
    const entry = this.chatLedger.getEntry(key);
    if (!entry || !entry.bound) return false;
    const tokenNow = this.push ? this.push.token5 : (entry.boundToken || null);
    const epochNow = this.push && typeof this.push.epoch === 'number' ? this.push.epoch : entry.boundEpoch;
    if (tokenNow && entry.boundToken !== tokenNow) return false;
    if (epochNow !== null && epochNow !== undefined && entry.boundEpoch !== epochNow) return false;
    if (this.flags.tableLink.known && !this.flags.tableLink.on) return false;
    return true;
  }

  _waitForPushOpen(timeoutMs) {
    if (this.push && ['open', 'ready'].includes(this.push.state)) return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
      const done = (ok) => {
        clearTimeout(timer);
        if (this.push && typeof this.push.removeListener === 'function') {
          this.push.removeListener('group', onOpen);
          this.push.removeListener('status', onStatus);
        }
        resolve(ok);
      };
      const onOpen = () => done(true);
      const onStatus = (s) => { if (s && ['open', 'ready'].includes(s.state)) done(true); };
      if (this.push && typeof this.push.on === 'function') {
        this.push.on('group', onOpen);
        this.push.on('status', onStatus);
      } else {
        done(false);
      }
    });
  }

  async bindChat(gameId = this.chatGameId || this.gameId, opts = {}) {
    if (!gameId) return { ok: false, bound: false, verified: false, reason: 'no_game_id_for_chat' };
    if (this._closed) return { ok: false, bound: false, verified: false, reason: 'client_closed' };
    if (opts.ensurePush !== false) {
      await this._ensurePush(opts);
      if (opts.waitForPushMs || (this.push && this.push.state && !['open', 'ready'].includes(this.push.state))) {
        await this._waitForPushOpen(Number(opts.waitForPushMs || 4000));
      }
    }
    this.chatGameId = gameId;
    const key = this._chatLedgerKey(gameId);
    this._ownedChatKeys.add(key);
    const path = this.chatPath(gameId);
    let out = await this.chatLedger.bind(key, { path, focus: true, reason: opts.reason || 'chat_bind', timeoutMs: opts.timeoutMs, forceProbe: opts.forceProbe });
    if (!(out && out.verified) && opts.retryBind !== false && !this._closed) {
      out = await this.chatLedger.bind(key, { path, focus: true, reason: 'chat_bind_reprobe', forceProbe: true, timeoutMs: opts.timeoutMs });
    }

    let chatRead = null;
    if (opts.read !== false) {
      try { chatRead = await this.getChat({ gameId, forceUnbound: true, source: 'chat_bind_read' }); }
      catch (e) { chatRead = { ok: false, error: String((e && e.message) || e) }; }
    }
    if (!out || !out.verified || !out.bound) this.startChatFallback('chat_bind_not_verified');
    else this.stopChatFallback('chat_bind_verified');

    return {
      ...out,
      ok: Boolean(out && out.verified && out.bound && chatRead && chatRead.ok !== false),
      chatBoundVerified: Boolean(out && out.verified && out.bound),
      isChatBound: this.isChatBound(gameId),
      chat: this.chatStore,
      messages: this.chatStore.messages,
      canSend: this.chatStore.canSend,
      chatReadOk: Boolean(chatRead && chatRead.ok !== false),
      chatReadError: chatRead && chatRead.error ? chatRead.error : null,
    };
  }

  chatBind(gameId = this.chatGameId || this.gameId, opts = {}) {
    if (gameId && typeof gameId === 'object') return this.bindChat(gameId.gameId || this.gameId, gameId);
    return this.bindChat(gameId, opts);
  }

  unbindChat() {
    const had = Boolean(this.chatGameId || this._ownedChatKeys.size);
    if (this.chatGameId) {
      const key = this._chatLedgerKey(this.chatGameId);
      this._ownedChatKeys.delete(key);
      try { this.chatLedger.unbind(key); } catch (_) {}
    }
    for (const key of Array.from(this._ownedChatKeys)) {
      try { this.chatLedger.unbind(key); } catch (_) {}
      this._ownedChatKeys.delete(key);
    }
    this.stopChatFallback('unbind_chat');
    return had;
  }

  async getChat(opts = {}) {
    const o = (typeof opts === 'string' ? { gameId: opts } : opts) || {};
    const gameId = o.gameId || this.chatGameId || this.gameId;
    if (!gameId) throw new Error('getChat requires a gameId');
    if (this._closed) throw new Error('SolitaireClient is closed');
    const res = await this.transport.get(this.chatPath(gameId, { before: o.before }), { unbound: true, timeoutMs: o.timeoutMs || this.requestTimeoutMs });
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (res.status !== 200 || !j || !Array.isArray(j.messages)) {
      return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), gameId };
    }
    const view = extractChatView(j);
    if (o.apply !== false && !o.before) {
      this.chatGameId = gameId;
      this._applyChat(view, gameId, o.source || 'getChat');
    }
    return { ...view, status: res.status, gameId, loginCount: this.loginCount };
  }

  _onChatHint(ev) {
    this.stats.chatHintsReceived += 1;
    this.emit('chat-hint', { id: ev.id, epoch: ev.epoch, data: ev.data, atIso: new Date().toISOString() });
    const gameId = this.chatGameId || this.gameId;
    if (!gameId || this.flags.authBlocked || this._closed) return;
    if (this._chatRefetchInFlight || this._chatHintTimer) {
      if (this._chatRefetchInFlight) this._chatRefetchQueued = true;
      this.stats.chatHintsCoalesced += 1;
      return;
    }
    this._chatHintTimer = setTimeout(() => {
      this._chatHintTimer = null;
      this._startChatRefetch(gameId).catch(() => {});
    }, this.chatHintCoalesceMs);
    if (this._chatHintTimer.unref) this._chatHintTimer.unref();
  }

  async _startChatRefetch(gameId = this.chatGameId || this.gameId) {
    if (this._closed || !gameId || this.flags.authBlocked) return null;
    if (this._chatRefetchInFlight) {
      this._chatRefetchQueued = true;
      return this._chatRefetchInFlightPromise;
    }
    this._chatRefetchInFlight = true;
    this.stats.chatRefetchesStarted += 1;
    this._chatRefetchInFlightPromise = (async () => {
      try {
        const out = await this.getChat({ gameId, forceUnbound: true, source: 'chat_hint_refetch' });
        if (out && out.ok !== false && Array.isArray(out.messages)) {
          this.stats.chatRefetchesCompleted += 1;
          return { ok: true, messages: out.messages };
        }
        this.stats.chatRefetchesFailed += 1;
        return { ok: false, status: out ? out.status : 0 };
      } catch (err) {
        this.stats.chatRefetchesFailed += 1;
        return { ok: false, error: String((err && err.message) || err) };
      } finally {
        this._chatRefetchInFlight = false;
        this._chatRefetchInFlightPromise = null;
        if (this._chatRefetchQueued && !this._closed) {
          this._chatRefetchQueued = false;
          const t = setImmediate(() => { if (!this._closed && !this._chatRefetchInFlight) this._startChatRefetch(gameId).catch(() => {}); });
          if (t && t.unref) t.unref();
        }
      }
    })();
    return this._chatRefetchInFlightPromise;
  }

  startChatFallback(reason = 'manual') {
    if (this._closed || this._chatFallbackTimer || this.flags.authBlocked || !(this.chatGameId || this.gameId)) return false;
    if (!this.chatGameId) this.chatGameId = this.gameId;
    this.stats.chatFallbackStarts += 1;
    this._chatFallbackTimer = setInterval(() => { this._runChatFallbackPoll('interval').catch(() => {}); }, this.chatFallbackCadenceMs);
    if (this._chatFallbackTimer.unref) this._chatFallbackTimer.unref();
    this.emit('chat-fallback', { active: true, reason, cadenceMs: this.chatFallbackCadenceMs });
    return true;
  }

  stopChatFallback(reason = 'stop') {
    if (!this._chatFallbackTimer) return false;
    clearInterval(this._chatFallbackTimer);
    this._chatFallbackTimer = null;
    this.stats.chatFallbackStops += 1;
    this.emit('chat-fallback', { active: false, reason });
    return true;
  }

  async _runChatFallbackPoll(reason = 'manual_chat_poll') {
    if (this._closed || this.flags.authBlocked || !(this.chatGameId || this.gameId)) return { skipped: true, reason: 'disabled_or_closed' };
    if (this._chatFallbackInFlight) {
      this.stats.chatFallbackPollsSkippedInFlight += 1;
      return { skipped: true, reason: 'in_flight' };
    }
    this._chatFallbackInFlight = true;
    this.stats.chatFallbackPollsStarted += 1;
    try {
      const out = await this.getChat({ gameId: this.chatGameId || this.gameId, forceUnbound: true, source: 'chat_fallback_poll' });
      if (out && out.ok !== false) this.stats.chatFallbackPollsOk += 1;
      return { skipped: false, ...out };
    } catch (err) {
      return { skipped: false, ok: false, error: String((err && err.message) || err) };
    } finally {
      this._chatFallbackInFlight = false;
    }
  }

  async sendChat(text, opts = {}) {
    opts = opts || {};
    const gameId = opts.gameId || this.chatGameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, status: 0, postsSent: 0 };
    if (this._closed) return { ok: false, error: 'client_closed', local: true, status: 0, postsSent: 0 };

    const norm = normalizeTableChatText(text);
    if (norm.empty) return { ok: false, error: 'chat_text_empty', local: true, status: 0, postsSent: 0, length: norm.length, maxLength: MAX_CHAT_LEN };
    if (norm.tooLong) {
      this.stats.chatBlockedLocal += 1;
      return {
        ok: false, error: 'chat_text_too_long', local: true, status: 0, postsSent: 0,
        length: norm.length, maxLength: MAX_CHAT_LEN, truncated: false,
        message: 'Table chat is limited to 120 characters (UTF-16 length); text was not sent or truncated.',
      };
    }

    let view = null;
    if (opts.refresh !== false || this.chatStore.gameId !== gameId || !this.chatStore.lastFetchAtIso) {
      try {
        const fresh = await this.getChat({ gameId, forceUnbound: true, source: 'sendChat_pre_get' });
        if (fresh && fresh.ok !== false) view = fresh;
      } catch (e) {
        return { ok: false, error: 'chat_state_fetch_failed', message: String((e && e.message) || e), postsSent: 0 };
      }
    }
    const canSend = view ? view.canSend : this.chatStore.canSend;
    if (canSend !== true && !opts.forceServerCheck) {
      this.stats.chatBlockedLocal += 1;
      return { ok: false, error: 'chat_send_not_allowed', reason: 'canSend_false', canSend: Boolean(canSend), local: true, status: 0, postsSent: 0, text: norm.text };
    }

    this.stats.chatPosts += 1;
    let res;
    try {
      res = await this.transport.post(this.chatPath(gameId), { text: norm.text }, { timeoutMs: opts.timeoutMs || this.requestTimeoutMs, unbound: true });
    } catch (err) {
      let fresh = null;
      try { fresh = await this.getChat({ gameId, forceUnbound: true, source: 'sendChat_ambiguous_reget' }); } catch (_) {}
      return { ok: false, error: 'network_error_after_chat_post', message: String((err && err.message) || err), text: norm.text, postsSent: 1, reFetched: Boolean(fresh), messages: this.chatStore.messages };
    }
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (res.status !== 200 || !j || j.ok === false || !Array.isArray(j.messages)) {
      return { ok: false, status: res.status, error: (j && (j.error || j.message)) || ('http_' + res.status), raw: j, canSend: j && typeof j.canSend === 'boolean' ? j.canSend : canSend, text: norm.text, postsSent: 1, messages: this.chatStore.messages };
    }
    const appliedView = extractChatView(j);
    this.chatGameId = gameId;
    this._applyChat(appliedView, gameId, 'sendChat_post');
    const ownLast = appliedView.messages.slice().reverse().find(m => m && m.text === norm.text) || appliedView.messages[appliedView.messages.length - 1] || null;
    return { ok: true, status: res.status, text: norm.text, length: norm.length, message: ownLast, messages: appliedView.messages, canSend: appliedView.canSend, postsSent: 1, loginCount: this.loginCount };
  }

  chatSend(text, opts = {}) { return this.sendChat(text, opts); }

  async close(reason = 'client_close') {
    if (this._solClosePromise) return this._solClosePromise;
    this._closed = true;
    const rStr = typeof reason === 'string' ? reason : 'solitaire_close';
    this._solClosePromise = (async () => {
      if (this._chatHintTimer) { clearTimeout(this._chatHintTimer); this._chatHintTimer = null; }
      this._chatRefetchQueued = false;
      this.stopChatFallback('client_close');
      try { if (this.flags && typeof this.flags.removeListener === 'function') this.flags.removeListener('transition', this._onSolFlagsTransition); } catch (_) {}
      try { if (this.push && typeof this.push.removeListener === 'function') this.push.removeListener('event', this._onSolChatPushEvent); } catch (_) {}
      try { this.chatLedger.removeListener('bound', this._onChatLedgerBound); } catch (_) {}
      for (const key of Array.from(this._ownedChatKeys)) {
        try { this.chatLedger.unbind(key); } catch (_) {}
      }
      this._ownedChatKeys.clear();
      if (this.chatGameId) {
        try { this.chatLedger.unbind(this._chatLedgerKey(this.chatGameId)); } catch (_) {}
      }
      if (this.ownsChatLedger && typeof this.chatLedger.dispose === 'function') {
        try { await this.chatLedger.dispose(); } catch (_) {}
      }
      const base = await super.close(rStr);
      return { ...base, chatClosed: true, chatActiveFallbackTimer: Boolean(this._chatFallbackTimer) };
    })();
    return this._solClosePromise;
  }
}

module.exports = {
  SolitaireClient,
  STAGING_ORIGIN,
  SOLITAIRE_PATH,
  SOLITAIRE_LOBBY_BIND_KEY,
  LOBBY_BIND_KEY,
  HINT_EVENT,
  CHAT_HINT_EVENT,
  MAX_CHAT_LEN,
  MAX_CHAT_TEXT_LEN,
  REQUEST_ID_RE,
  SUITS,
  SOLO_VALUES,
  makeSolitaireRequestId,
  isRed,
  rankLabel,
  suitGlyph,
  resolveSource,
  resolveDestination,
  legalMoves,
  checkMove,
  foundationCountFor,
  scoreInfo,
  buildSolitaireCreateBody,
  parseSolitaireMoveSpec,
  resolveMoveSpec,
  sameFromLocation,
};
