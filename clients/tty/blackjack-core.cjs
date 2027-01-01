'use strict';

const { BackgammonClient, STAGING_ORIGIN } = require('./backgammon-core.cjs');

const BLACKJACK_PATH = '/api/369tables/blackjack';
const BLACKJACK_LOBBY_BIND_KEY = 'blackjack:';
const LOBBY_BIND_KEY = BLACKJACK_LOBBY_BIND_KEY;
const HINT_EVENT = 'gameHint5c';
const CHAT_HINT_EVENT = 'chatHint5';
const MAX_TABLE_CHAT_LEN = 120;
const MAX_CHAT_LEN = MAX_TABLE_CHAT_LEN;
const MAX_OP_CHAT_LEN = 400;
const MIN_BET = 2;
const MAX_BET = 100000;
const SEAT_COUNT = 6;
const MAX_SPLIT_HANDS = 4;

const RANK_LABELS = Object.freeze(['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K']);
const SUITS_ASCII = Object.freeze(['S', 'H', 'D', 'C']);
const SUITS_UNICODE = Object.freeze(['♠', '♥', '♦', '♣']);

function isValidCard(c) {
  return Number.isInteger(c) && c >= 0 && c < 52;
}

function cardRank(c) {
  return isValidCard(c) ? c % 13 : null;
}

function cardSuit(c) {
  return isValidCard(c) ? Math.floor(c / 13) : null;
}

function cardLabel(c, opts) {
  if (!isValidCard(c)) return null;
  const r = RANK_LABELS[c % 13];
  const s = Math.floor(c / 13);
  const ascii = opts === true || opts === 'ascii' || Boolean(opts && typeof opts === 'object' && opts.ascii);
  return r + (ascii ? SUITS_ASCII[s] : SUITS_UNICODE[s]);
}

function handTotal(cards) {
  if (!Array.isArray(cards)) return 0;
  let sum = 0;
  let aces = 0;
  for (const c of cards) {
    if (!isValidCard(c)) continue;
    const rank = c % 13;
    sum += Math.min(rank + 1, 10);
    if (rank === 0) aces += 1;
  }
  return sum + (aces > 0 && sum <= 11 ? 10 : 0);
}

function isBlackjack(cards, handCount) {
  return Boolean(
    Array.isArray(cards) &&
    cards.length === 2 &&
    handTotal(cards) === 21 &&
    (handCount === undefined || handCount === null || handCount === 1)
  );
}

function extractBlackjackView(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  if (j.error) return null;
  if (j.id && typeof j.id === 'string') return j;
  if (j.game && typeof j.game === 'object' && !Array.isArray(j.game) && j.game.id) return j.game;
  return null;
}

function extractErrorText(res, j) {
  if (j && typeof j.error === 'string' && j.error) return j.error;
  if (j && (typeof j.error === 'number' || typeof j.error === 'boolean')) return String(j.error);
  if (j && typeof j.message === 'string' && j.message) return j.message;
  if (res && typeof res.text === 'string' && res.text.trim()) return res.text.trim();
  return 'HTTP ' + (res && res.status !== undefined ? res.status : 0);
}

function localErr(error, message, extra = {}) {
  return {
    ok: false,
    error,
    message,
    local: true,
    source: 'client_phase_guard',
    status: 0,
    postsSent: 0,
    ...extra,
  };
}

class BlackjackClient extends BackgammonClient {
  constructor(opts = {}) {
    super({ ...opts, hintEvent: HINT_EVENT });
    this.hintEvent = HINT_EVENT;
    this.chatHintEvent = CHAT_HINT_EVENT;
    this.me = (opts && typeof opts.me === 'string' && opts.me) || null;
    this.admin = (opts && typeof opts.admin === 'boolean') ? opts.admin : null;
    this.chatGameId = null;
    this.chatStore = null;
  }

  gamePath(gameId = this.gameId) {
    if (!gameId || typeof gameId !== 'string') throw new Error('gameId required');
    return BLACKJACK_PATH + '/' + gameId;
  }

  gameKey(gameId = this.gameId) {
    return 'blackjack:' + gameId;
  }

  setMe(networkId) {
    this.me = networkId ? String(networkId) : null;
    return this.me;
  }

  _handleAuthStatus(status, j, res) {
    if (status === 401) return super._handleAuthStatus(status);
    if (status === 403) {
      const code = j && typeof j.error === 'string'
        ? j.error
        : (res && typeof res.text === 'string' ? res.text : '');
      if (code && !/auth|session|login|csrf|forbidden|origin|unauthorized/i.test(code)) return undefined;
      return super._handleAuthStatus(status);
    }
    return undefined;
  }

  async _ensurePush(opts = {}) {
    if (opts.ensurePush === false || opts.connectPush === false) return null;
    if (!this.push || typeof this.push.connect !== 'function') return null;
    if (this.push.state !== undefined && ['open', 'ready'].includes(this.push.state)) return null;
    try {
      return await this.connectPush({ waitReady: true, timeoutMs: opts.pushTimeoutMs || 8000 });
    } catch (_) {
      return null;
    }
  }

  myNetworkId(view = this.store.game) {
    if (this.me) return this.me;
    if (view && typeof view.me === 'string' && view.me) return view.me;
    const acct = this.session && this.session.account;
    if (acct) {
      const id = acct.networkId || acct.id;
      if (id) return String(id);
    }
    return null;
  }

  mySeatIndex(view = this.store.game) {
    const me = this.myNetworkId(view);
    if (!me || !view || !Array.isArray(view.seats)) return -1;
    return view.seats.findIndex(s => s && !s.bot && s.id === me);
  }

  mySeat(view = this.store.game) {
    const i = this.mySeatIndex(view);
    return i >= 0 && Array.isArray(view.seats) ? view.seats[i] : null;
  }

  currentHand(view = this.store.game) {
    const s = this.mySeat(view);
    if (!s || !Array.isArray(s.hands)) return null;
    const hi = Number.isInteger(view.hand) ? view.hand : 0;
    return s.hands[hi] || null;
  }

  isMyTurn(view = this.store.game) {
    if (!view || view.phase !== 'playing') return false;
    const s = this.mySeat(view);
    if (s) return view.turn === s.id;
    const me = this.myNetworkId(view);
    return Boolean(me && view.turn === me);
  }

  turnInfo(view = this.store.game) {
    const phase = (view && view.phase) || null;
    const deadline = phase === 'playing' && view && Number.isFinite(Number(view.deadline)) ? Number(view.deadline) : null;
    const now = Date.now();
    const s = this.mySeat(view);
    const h = this.currentHand(view);
    return {
      phase,
      myTurn: this.isMyTurn(view),
      myId: this.myNetworkId(view),
      seatIndex: this.mySeatIndex(view),
      seat: s,
      handIndex: view && Number.isInteger(view.hand) ? view.hand : null,
      hand: h,
      turn: view ? (view.turn ?? null) : null,
      deadline,
      expiresAt: deadline,
      expiresInMs: deadline !== null ? Math.max(0, deadline - now) : null,
      expired: deadline !== null ? deadline <= now : false,
      dealerUpCard: view && Array.isArray(view.dealer) ? (view.dealer[0] ?? null) : null,
      dealerUpLabel: view && Array.isArray(view.dealer) && view.dealer.length ? cardLabel(view.dealer[0]) : null,
    };
  }

  bindingStatus() {
    const base = super.bindingStatus();
    const g = this.store.game;
    const deadline = g && g.phase === 'playing' && Number.isFinite(Number(g.deadline)) ? Number(g.deadline) : null;
    const now = Date.now();
    return {
      ...base,
      expiresAt: deadline,
      deadline,
      expiresInMs: deadline !== null ? Math.max(0, deadline - now) : null,
      expired: deadline !== null ? deadline <= now : false,
      phase: (g && g.phase) || null,
      turn: g ? (g.turn ?? null) : null,
      hand: g && g.hand !== undefined ? g.hand : null,
      myTurn: this.isMyTurn(g),
    };
  }

  async list(opts = {}) {
    const wantBind = opts.bind !== false;
    let bindOut = null;
    let bindError = null;
    if (wantBind && this.ledger && typeof this.ledger.bind === 'function') {
      if (opts.ensurePush !== false) await this._ensurePush(opts);
      this._ownedBindingKeys.add(LOBBY_BIND_KEY);
      try {
        bindOut = await this.ledger.bind(LOBBY_BIND_KEY, {
          path: BLACKJACK_PATH,
          focus: opts.focus !== false,
          reason: opts.reason || 'blackjack_lobby_list',
          timeoutMs: opts.timeoutMs,
        });
      } catch (err) {
        bindError = String((err && err.message) || err);
      }
      const embedded = (bindOut && bindOut.game && Array.isArray(bindOut.game.tables)) ? bindOut.game
        : (bindOut && bindOut.raw && Array.isArray(bindOut.raw.tables) ? bindOut.raw : null);
      if (embedded) {
        if (typeof embedded.me === 'string') this.me = embedded.me;
        if (typeof embedded.admin === 'boolean') this.admin = embedded.admin;
        return {
          ok: true,
          status: bindOut.status || 200,
          me: embedded.me !== undefined ? embedded.me : null,
          admin: Boolean(embedded.admin),
          tables: embedded.tables,
          games: embedded.tables,
          raw: embedded,
          bind: bindOut,
          bindError: null,
          boundVerified: Boolean(bindOut.verified),
          isBoundLobby: Boolean(bindOut.verified),
          boundKey: LOBBY_BIND_KEY,
          viaUnboundRead: false,
        };
      }
    }

    const res = await this.transport.get(BLACKJACK_PATH, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    let j = null;
    try { j = typeof res.json === 'function' ? res.json() : null; } catch (_) { j = null; }
    this._handleAuthStatus(res.status, j, res);
    const tables = (j && Array.isArray(j.tables)) ? j.tables : [];
    const ok = res.status === 200 && Boolean(j && Array.isArray(j.tables));
    if (ok) {
      if (typeof j.me === 'string') this.me = j.me;
      if (typeof j.admin === 'boolean') this.admin = j.admin;
    }
    const errText = ok ? null : extractErrorText(res, j);
    return {
      ok,
      status: res.status,
      me: (j && j.me !== undefined) ? j.me : this.me,
      admin: Boolean(j && j.admin),
      tables,
      games: tables,
      raw: j,
      bind: bindOut,
      bindError,
      boundVerified: Boolean(bindOut && bindOut.verified),
      isBoundLobby: Boolean(bindOut && bindOut.verified),
      boundKey: wantBind ? LOBBY_BIND_KEY : null,
      viaUnboundRead: true,
      xTableLink: (res.headers && (res.headers['x-table-link'] || res.headers['X-Table-Link'])) || null,
      error: errText,
      message: errText,
    };
  }

  async create(opts = {}) {
    const o = (typeof opts === 'string') ? { name: opts } : (opts || {});
    if (this._closed) return localErr('client_closed', 'BlackjackClient is closed', { source: undefined, postsSent: 0 });
    const body = (o.name !== undefined && o.name !== null) ? { name: String(o.name).slice(0, 48) } : {};

    let res;
    try {
      res = await this.transport.post(BLACKJACK_PATH, body, { timeoutMs: o.timeoutMs || this.requestTimeoutMs });
    } catch (err) {
      return {
        ok: false,
        error: 'network_error_on_create',
        message: String((err && err.message) || err),
        status: 0,
        ambiguous: true,
        retryable: false,
        postsSent: 0,
        bodySent: body,
      };
    }
    let j = null;
    try { j = typeof res.json === 'function' ? res.json() : null; } catch (_) { j = null; }
    this._handleAuthStatus(res.status, j, res);
    const view = extractBlackjackView(j);
    if (res.status !== 200 || !view) {
      const errText = extractErrorText(res, j);
      return { ok: false, status: res.status, error: errText, message: errText, raw: j, bodySent: body, postsSent: 1 };
    }

    this._resetStoreForNewGame(view.id);
    this.gameId = view.id;
    this.store.gameId = view.id;
    this._applyGame(view, { source: 'create', localSeq: ++this._reqSeq });

    let bindOut = null;
    if (o.bind !== false) {
      if (o.ensurePush !== false) await this._ensurePush(o);
      try {
        bindOut = await this.bind(view.id, { focus: o.focus !== false, reason: 'after_create_bind', timeoutMs: o.timeoutMs });
      } catch (err) {
        bindOut = { ok: false, verified: false, bound: false, error: 'bind_failed', message: String((err && err.message) || err) };
      }
    }
    const cur = this.store.game || view;
    return {
      ok: true,
      status: res.status,
      gameId: view.id,
      game: cur,
      view: cur,
      table: cur,
      createdGame: view,
      phase: cur && cur.phase,
      bodySent: body,
      bind: bindOut,
      boundVerified: Boolean(bindOut && bindOut.verified),
      postsSent: 1,
    };
  }

  async open(gameIdOrOpts = null, maybeOpts = {}) {
    const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? { ...gameIdOrOpts } : { ...(maybeOpts || {}) };
    const gameId = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || opts.gameId || opts.id || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, status: 0, postsSent: 0 };
    if (this._closed) return { ok: false, error: 'client_closed', local: true, status: 0, postsSent: 0 };
    if (opts.me) this.me = String(opts.me);
    if (this.store.gameId !== gameId) this._resetStoreForNewGame(gameId);
    this.gameId = gameId;
    this.store.gameId = gameId;

    await this._ensurePush(opts);

    let b = null;
    let bindError = null;
    if (opts.bind !== false) {
      try {
        b = await this.bind(gameId, { focus: opts.focus !== false, reason: opts.reason || 'open_bind', timeoutMs: opts.timeoutMs });
      } catch (e) {
        bindError = String((e && e.message) || e);
      }
    }

    let g = this.store.game || null;
    if (!g || opts.refresh !== false) {
      try {
        g = (await this.getState({
          gameId,
          forceUnbound: opts.forceUnbound !== undefined ? Boolean(opts.forceUnbound) : true,
          source: 'open_get',
          timeoutMs: opts.timeoutMs,
        })) || g;
      } catch (_) {                                             }
    }
    if (opts.chat === true && !this._closed) {
      try { await this.bindChat(gameId, { timeoutMs: opts.timeoutMs }); } catch (_) {}
    }
    const cur = this.store.game || g;
    return {
      ok: Boolean(cur),
      gameId,
      bound: Boolean(b && b.verified),
      verified: Boolean(b && b.verified),
      boundVerified: Boolean(b && b.verified),
      isBound: this.isBound(gameId),
      bind: b,
      bindError,
      game: cur,
      view: cur,
      phase: cur && cur.phase,
      version: cur && cur.version,
      postsSent: 0,
    };
  }

  async getState(opts = {}) {
    const gameId = opts.gameId || this.gameId;
    if (!gameId) throw new Error('getState requires a gameId (bind/create a game first)');
    if (this._closed) throw new Error('BlackjackClient is closed');
    this.gameId = gameId;
    if (!this.store.gameId) this.store.gameId = gameId;
    const localSeq = ++this._reqSeq;
    const epochAtStart = this.push && typeof this.push.epoch === 'number' ? this.push.epoch : undefined;
    const source = opts.source || (opts.forceUnbound || opts.unbound ? 'getState_unbound' : 'getState');

    if (!opts.forceUnbound && !opts.unbound && this._shouldUseBoundGet() && this.ledger && typeof this.ledger.rebind === 'function') {
      const key = this.gameKey(gameId);
      this._ownedBindingKeys.add(key);
      const path = this.gamePath(gameId);
      try {
        const out = opts.focus === false
          ? await this.ledger.bind(key, { path, focus: false, reason: opts.reason || 'get_state', timeoutMs: opts.timeoutMs })
          : await this.ledger.rebind({ key, path, focus: true, reason: opts.reason || 'get_state', timeoutMs: opts.timeoutMs });
        if (out && out.status !== undefined && out.status !== null) {
          this._handleAuthStatus(out.status);
          const v = (out.game && out.game.id) ? out.game : null;
          if (v && !out.discarded) {
            if (this.store.gameId !== gameId) this._resetStoreForNewGame(gameId);
            this.store.gameId = gameId;
            this._applyGame(v, { source, epoch: opts.focus === false ? undefined : out.epoch, localSeq });
            return this.store.game || v;
          }
          if (out.discarded && out.reason === 'stale_epoch') return this.store.game;
        }
      } catch (_) {                                        }

    }

    const res = await this.transport.get(this.gamePath(gameId), { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    let j = null;
    try { j = typeof res.json === 'function' ? res.json() : null; } catch (_) { j = null; }
    this._handleAuthStatus(res.status, j, res);
    const view = extractBlackjackView(j);
    if (res.status !== 200 || !view) {
      const msg = extractErrorText(res, j);
      const err = new Error(msg);
      err.status = res.status;
      err.code = (j && j.error) || 'http_' + res.status;
      err.error = msg;
      err.raw = j;
      throw err;
    }
    if (this.store.gameId !== gameId) this._resetStoreForNewGame(gameId);
    this.gameId = gameId;
    this.store.gameId = gameId;
    this._applyGame(view, { source, epoch: epochAtStart, localSeq });
    return this.store.game || view;
  }

  async fetchAuthoritativeGame(gameId = this.gameId, opts = {}) {
    if (!gameId) throw new Error('fetchAuthoritativeGame requires gameId');
    const res = await this.transport.get(this.gamePath(gameId), { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    let j = null;
    try { j = typeof res.json === 'function' ? res.json() : null; } catch (_) { j = null; }
    this._handleAuthStatus(res.status, j, res);
    const view = extractBlackjackView(j);
    return {
      status: res.status,
      ok: res.status === 200 && Boolean(view),
      game: view,
      view,
      error: view ? null : extractErrorText(res, j),
      xTableLink: (res.headers && (res.headers['x-table-link'] || res.headers['X-Table-Link'])) || null,
      xTableTag: (res.headers && (res.headers['x-table-tag'] || res.headers['X-Table-Tag'])) || null,
      loginCount: this.loginCount,
    };
  }

  async _startHintRefetch() {
    if (this._closed || !this.gameId || this.flags.authBlocked) return null;
    if (this._refetchInFlight) {
      this._refetchQueued = true;
      return this._refetchInFlightPromise;
    }

    this._refetchInFlight = true;
    this._refetchConcurrent += 1;
    this.stats.hintRefetchesStarted += 1;
    this.stats.maxConcurrentRefetches = Math.max(this.stats.maxConcurrentRefetches, this._refetchConcurrent);
    const gameId = this.gameId;
    const localSeq = ++this._reqSeq;

    this._refetchInFlightPromise = (async () => {
      try {
        if (this._shouldUseBoundGet()) {
          try {
            const key = this.gameKey(gameId);
            this._ownedBindingKeys.add(key);
            const out = await this.ledger.rebind({ key, path: this.gamePath(gameId), focus: true, reason: 'hint_refetch' });
            const v = out && out.game && out.game.id ? out.game : null;
            if (v && !out.discarded) {
              this._applyGame(v, { source: 'hint_refetch', epoch: out.epoch, localSeq: ++this._reqSeq });
              this.stats.hintRefetchesCompleted += 1;
              return { ok: true, via: 'ledger', verified: Boolean(out.verified), game: this.store.game, version: this.store.version };
            }
          } catch (_) {                              }
        }
        const res = await this.transport.get(this.gamePath(gameId), { unbound: true, timeoutMs: this.requestTimeoutMs });
        let j = null;
        try { j = typeof res.json === 'function' ? res.json() : null; } catch (_) { j = null; }
        this._handleAuthStatus(res.status, j, res);
        const v = extractBlackjackView(j);
        if (res.status === 200 && v) {
          const epochNow = this.push && typeof this.push.epoch === 'number' ? this.push.epoch : undefined;
          this._applyGame(v, { source: 'hint_refetch_unbound', epoch: epochNow, localSeq });
          this.stats.hintRefetchesCompleted += 1;
          return { ok: true, via: 'unbound_get', verified: false, game: this.store.game, version: this.store.version };
        }
        this.stats.hintRefetchesFailed += 1;
        return { ok: false, status: res.status };
      } catch (err) {
        this.stats.hintRefetchesFailed += 1;
        this.emit('refetch-error', { message: String((err && err.message) || err) });
        return { ok: false, error: String((err && err.message) || err) };
      } finally {
        this._refetchConcurrent = Math.max(0, this._refetchConcurrent - 1);
        this._refetchInFlight = false;
        this._refetchInFlightPromise = null;
        if (this._refetchQueued && !this._closed) {
          this._refetchQueued = false;
          setImmediate(() => {
            if (!this._closed && !this._refetchInFlight) this._startHintRefetch().catch(() => {});
          }).unref?.();
        }
      }
    })();

    return this._refetchInFlightPromise;
  }

  async _runFallbackGet(reason = 'manual_poll_once') {
    if (this._closed || !this.gameId) return { skipped: true, reason: 'closed_or_no_game' };
    if (this._fallbackGetInFlight) {
      this.stats.fallbackPollsSkippedInFlight += 1;
      return { skipped: true, reason: 'in_flight' };
    }
    this._fallbackGetInFlight = true;
    this._fallbackGetCount += 1;
    this.stats.maxConcurrentFallbackGets = Math.max(this.stats.maxConcurrentFallbackGets, this._fallbackGetCount);
    this.stats.fallbackPollsStarted += 1;

    const localSeq = ++this._reqSeq;
    const epochAtStart = this.push && typeof this.push.epoch === 'number' ? this.push.epoch : undefined;
    try {
      const res = await this.transport.get(this.gamePath(this.gameId), { unbound: true, timeoutMs: this.requestTimeoutMs });
      let j = null;
      try { j = typeof res.json === 'function' ? res.json() : null; } catch (_) { j = null; }
      this._handleAuthStatus(res.status, j, res);
      const v = extractBlackjackView(j);
      const echoedHeader = (res.headers && (res.headers['x-table-link'] || res.headers['X-Table-Link'])) || null;
      if (res.status === 200 && v) {
        this._applyGame(v, { source: 'fallback_poll', epoch: epochAtStart, localSeq });
        this.stats.fallbackPollsOk += 1;
      }
      const out = { skipped: false, status: res.status, version: this.store.version, game: this.store.game, echoedXTableLink: echoedHeader };
      this.emit('fallback-poll', { reason, ...out });
      return out;
    } catch (err) {
      return { skipped: false, ok: false, error: String((err && err.message) || err) };
    } finally {
      this._fallbackGetCount = Math.max(0, this._fallbackGetCount - 1);
      this._fallbackGetInFlight = false;
    }
  }

  async _runOp(op, body = {}, opts = {}) {
    const callOpts = opts || {};
    const payload = (body && typeof body === 'object' && !Array.isArray(body)) ? { ...body } : {};

    if (typeof op !== 'string' || !op) return localErr('invalid_op', 'op must be a non-empty string', { source: undefined });
    if (this._closed) return localErr('client_closed', 'BlackjackClient is closed', { source: undefined });
    const gameId = callOpts.gameId || this.gameId;
    if (!gameId) return localErr('no_game_id', 'gameId required (open/create or pass opts.gameId)', { source: undefined });
    this.gameId = gameId;
    if (!this.store.gameId) this.store.gameId = gameId;

    let view = (callOpts.view && callOpts.view.id === gameId)
      ? callOpts.view
      : ((this.store.game && this.store.game.id === gameId) ? this.store.game : null);

    if (!view) {
      if (callOpts.version !== undefined && callOpts.version !== null) {
        view = { id: gameId, version: callOpts.version };
      } else {
        try {
          view = await this.getState({ gameId, forceUnbound: true, source: op + '_pre_get', timeoutMs: callOpts.timeoutMs });
        } catch (err) {
          const msg = (err && (err.error || err.message)) || 'initial_state_fetch_failed';
          return { ok: false, error: msg, message: msg, status: (err && err.status) || 0, op, action: op, postsSent: 0, attempts: 0, local: !(err && err.status) };
        }
      }
    }

    if (!callOpts.skipLocalCheck) {
      const lg = this._localOpGuard(op, payload, view, callOpts);
      if (lg) {
        return {
          ...lg,
          op,
          action: op,
          game: this.store.game || (view && view.id ? view : null),
          version: view && view.version !== undefined ? view.version : null,
          postsSent: 0,
          attempts: 0,
          reGets: 0,
        };
      }
    }

    const version = (callOpts.version !== undefined && callOpts.version !== null) ? callOpts.version : (view && view.version);
    if (!Number.isFinite(Number(version))) {
      return localErr('no_version', 'No table version available for op', { source: undefined, op, action: op, attempts: 0, reGets: 0 });
    }

    const postBody = { version, op, ...payload };
    postBody.version = version;
    postBody.op = op;
    const path = this.gamePath(gameId);

    let res;
    try {
      res = await this.transport.post(path, postBody, { timeoutMs: callOpts.timeoutMs || this.requestTimeoutMs });
    } catch (err) {

      this.stats.ambiguousNetworkRegets += 1;
      let fresh = null;
      try { fresh = await this.getState({ gameId, forceUnbound: true, source: op + '_ambiguous_reget' }); } catch (_) {}
      return {
        ok: false,
        error: 'network_error_after_post',
        message: String((err && err.message) || err),
        status: 0,
        op,
        action: op,
        versionBefore: version,
        versionAfter: fresh ? fresh.version : null,
        versionAdvanced: Boolean(fresh && Number(fresh.version) > Number(version)),
        reFetched: Boolean(fresh),
        postsSent: 1,
        attempts: 1,
        reGets: fresh ? 1 : 0,
        game: this.store.game,
      };
    }

    let j = null;
    try { j = typeof res.json === 'function' ? res.json() : null; } catch (_) { j = null; }
    this._handleAuthStatus(res.status, j, res);
    const viewOut = res.status === 200 ? extractBlackjackView(j) : null;

    if (viewOut && (j && j.id || viewOut.id)) {
      if (this.store.gameId !== viewOut.id || !this.store.game) this._resetStoreForNewGame(viewOut.id);
      this.gameId = viewOut.id;
      this.store.gameId = viewOut.id;
      const applyRes = this._applyGame(viewOut, { source: 'op_' + op + '_post', localSeq: ++this._reqSeq });
      const current = this.store.game || viewOut;
      return {
        ok: true,
        op,
        action: op,
        status: res.status,
        game: current,
        view: current,
        actionGame: viewOut,
        table: current,
        phase: current && current.phase,
        turn: current ? (current.turn ?? null) : null,
        hand: current && current.hand !== undefined ? current.hand : null,
        dealer: current ? current.dealer : null,
        versionBefore: version,
        versionAfter: viewOut.version,
        storeVersion: this.store.version,
        storeAppliedFromPost: Boolean(applyRes && applyRes.applied),
        postsSent: 1,
        attempts: 1,
        reGets: 0,
        error: null,
        raw: j,
      };
    }

    const errText = extractErrorText(res, j);
    return {
      ok: false,
      status: res.status,
      error: errText,
      message: errText,
      code: null,
      raw: j,
      local: false,
      op,
      action: op,
      bodySent: postBody,
      versionBefore: version,
      version: this.store.version,
      game: this.store.game,
      postsSent: 1,
      attempts: 1,
      reGets: 0,
    };
  }

  _localOpGuard(op, body, view, opts) {
    const mk = (error, message, extra = {}) => localErr(error, message, { op, phase: (view && view.phase) || null, ...extra });
    const phase = view ? view.phase : undefined;
    const me = this.myNetworkId(view);
    const hasSeats = Boolean(view && Array.isArray(view.seats));
    const seatIdx = (me && hasSeats) ? this.mySeatIndex(view) : -1;
    const s = seatIdx >= 0 ? view.seats[seatIdx] : null;
    const knownUnseated = Boolean(me && hasSeats && seatIdx === -1);

    if (phase === 'closed') return mk('table_closed', 'Table closed');

    switch (op) {
      case 'join': {
        if (!Number.isInteger(body.seat) || body.seat < 0 || body.seat >= SEAT_COUNT) {
          return mk('invalid_seat', 'seat must be an integer 0-5', { seat: body.seat ?? null });
        }
        if (hasSeats && view.seats[body.seat]) return mk('seat_unavailable', 'Seat unavailable', { seat: body.seat });
        if (s) return mk('already_seated', 'Already seated at this table', { seatIndex: seatIdx });
        return null;
      }
      case 'buyin': {
        if (!Number.isSafeInteger(body.amount) || body.amount <= 0) {
          return mk('invalid_buyin', 'Choose a positive whole-chip buy-in between hands', { amount: body.amount ?? null });
        }
        if (knownUnseated) return mk('not_seated', 'Take a seat first');
        if (s && phase === 'playing' && Array.isArray(s.hands) && s.hands.length > 0) {
          return mk('between_hands_only', 'Choose a positive whole-chip buy-in between hands');
        }
        return null;
      }
      case 'bet': {
        if (!Number.isSafeInteger(body.bet) || body.bet < MIN_BET || body.bet > MAX_BET || body.bet % 2 !== 0) {
          return mk('invalid_bet', 'Choose an affordable even wager (2–100,000)', { bet: body.bet ?? null });
        }
        if (phase === 'playing') return mk('betting_closed', 'Betting is closed');
        if (knownUnseated) return mk('not_seated', 'Take a seat first');
        if (s && s.session && Number.isFinite(Number(s.session.rack)) && Number(s.session.rack) < body.bet) {
          return mk('insufficient_table_chips', 'Insufficient table chips', { rack: Number(s.session.rack), bet: body.bet });
        }
        return null;
      }
      case 'clear': {
        if (phase === 'playing') return mk('betting_closed', 'Betting is closed');
        if (knownUnseated) return mk('not_seated', 'Take a seat first');
        return null;
      }
      case 'deal': {
        if (phase === 'playing') return mk('hand_in_progress', 'Hand already in progress');
        if (knownUnseated) return mk('not_seated', 'Take a seat first');
        if (s && !(Number(s.bet) > 0)) return mk('no_bet', 'Place your wager first', { bet: Number(s.bet) || 0 });
        return null;
      }
      case 'stand':
      case 'hit':
      case 'double':
      case 'split': {
        if (phase !== undefined && phase !== 'playing') {
          return mk('not_playing', 'No hand is currently playing (hand ops require phase playing)', { phase });
        }
        if (knownUnseated) return mk('not_seated', 'Take a seat first');
        if (s && view.turn !== undefined && view.turn !== s.id) {
          return mk('not_your_turn', 'Not your turn', { turn: view.turn, myId: s.id, seatIndex: seatIdx });
        }
        const hands = (s && Array.isArray(s.hands)) ? s.hands : null;
        const hIdx = (view && Number.isInteger(view.hand)) ? view.hand : 0;
        const h = hands ? hands[hIdx] : null;
        if (s && hands && (!h || h.done)) {
          return mk('hand_not_active', 'Current hand is not active', { handIndex: hIdx });
        }
        if (op === 'double' && s && h) {
          if (!Array.isArray(h.cards) || h.cards.length !== 2) return mk('double_two_cards_only', 'Double on two cards');
          if (s.session && Number.isFinite(Number(s.session.rack)) && Number(s.session.rack) < Number(h.bet)) {
            return mk('insufficient_table_chips', 'Insufficient table chips', { rack: Number(s.session.rack), bet: Number(h.bet) });
          }
        }
        if (op === 'split' && s && h) {
          const r0 = Array.isArray(h.cards) ? cardRank(h.cards[0]) : null;
          const r1 = Array.isArray(h.cards) ? cardRank(h.cards[1]) : null;
          if (!Array.isArray(h.cards) || h.cards.length !== 2 || r0 === null || r0 !== r1) {
            return mk('cannot_split', 'Split matching ranks, up to four hands');
          }
          if (hands.length >= MAX_SPLIT_HANDS) {
            return mk('split_max_hands', 'Split matching ranks, up to four hands', { handsCount: hands.length });
          }
          if (s.session && Number.isFinite(Number(s.session.rack)) && Number(s.session.rack) < Number(h.bet)) {
            return mk('insufficient_table_chips', 'Insufficient table chips', { rack: Number(s.session.rack), bet: Number(h.bet) });
          }
        }
        return null;
      }
      case 'chat': {
        const rawText = body.text === undefined || body.text === null ? '' : String(body.text);
        if (!rawText.trim()) return mk('chat_text_empty', 'Enter a message');
        if (rawText.length > MAX_OP_CHAT_LEN) {
          return mk('chat_text_too_long', 'Chat message exceeds 400 characters', { length: rawText.length, max: MAX_OP_CHAT_LEN });
        }
        if (knownUnseated) return mk('not_seated', 'Take a seat to chat');
        return null;
      }
      case 'leave': {
        if (knownUnseated) return mk('not_seated', 'Not seated at this table');
        if (s && phase === 'playing' && Array.isArray(s.hands) && s.hands.length > 0) {
          return mk('between_hands_only', 'Finish this hand first');
        }
        return null;
      }
      case 'close': {
        if (phase === 'playing') return mk('between_hands_only', 'Finish the current hand before closing the table');
        if (view && view.owner && me && view.owner !== me && this.admin === false) {
          return mk('not_table_owner', 'Only the host or an admin can close this table');
        }
        return null;
      }
      default:
        return null;
    }
  }

  async join(optsOrSeat = {}, maybeOpts = {}) {
    let opts = {};
    let seat;
    if (typeof optsOrSeat === 'number') {
      seat = optsOrSeat;
      opts = { ...(maybeOpts || {}) };
    } else if (typeof optsOrSeat === 'string') {
      opts = (maybeOpts && typeof maybeOpts === 'object') ? { ...maybeOpts } : { seat: maybeOpts };
      if (opts.gameId === undefined) opts.gameId = optsOrSeat;
      seat = opts.seat;
    } else {
      opts = { ...(optsOrSeat || {}), ...((maybeOpts && typeof maybeOpts === 'object') ? maybeOpts : {}) };
      seat = opts.seat;
    }
    delete opts.seat;
    if (!opts.skipLocalCheck && (!Number.isInteger(seat) || seat < 0 || seat >= SEAT_COUNT)) {
      return localErr('invalid_seat', 'seat must be an integer 0-5', { seat: seat ?? null, action: 'join', op: 'join' });
    }
    const r = await this._runOp('join', { seat }, opts);
    if (r.ok) {

      const sJoined = r.game && Array.isArray(r.game.seats) ? r.game.seats[seat] : null;
      if (sJoined && sJoined.id && !sJoined.bot) this.me = String(sJoined.id);
    }
    if (r.ok && opts.bind !== false && !this._closed) {
      try {
        r.bind = await this.bind(opts.gameId || this.gameId, { focus: true, reason: 'after_join_bind', timeoutMs: opts.timeoutMs });
        r.boundVerified = Boolean(r.bind && r.bind.verified);
      } catch (err) {
        r.bind = { ok: false, verified: false, error: 'bind_failed', message: String((err && err.message) || err) };
        r.boundVerified = false;
      }
    }
    return r;
  }

  async buyin(amountOrOpts, maybeOpts) {
    const isObj = amountOrOpts && typeof amountOrOpts === 'object';
    const opts = isObj ? { ...amountOrOpts, ...(maybeOpts || {}) } : { ...(maybeOpts || {}) };
    const amount = isObj ? opts.amount : amountOrOpts;
    delete opts.amount;
    if (!opts.skipLocalCheck && (!Number.isSafeInteger(amount) || amount <= 0)) {
      return localErr('invalid_buyin', 'Choose a positive whole-chip buy-in between hands', { amount: amount ?? null, action: 'buyin', op: 'buyin' });
    }
    return this._runOp('buyin', { amount }, opts);
  }

  async bet(amountOrOpts, maybeOpts) {
    const isObj = amountOrOpts && typeof amountOrOpts === 'object';
    const opts = isObj ? { ...amountOrOpts, ...(maybeOpts || {}) } : { ...(maybeOpts || {}) };
    const amount = isObj ? (opts.bet !== undefined ? opts.bet : opts.amount) : amountOrOpts;
    delete opts.bet;
    delete opts.amount;
    if (!opts.skipLocalCheck && (!Number.isSafeInteger(amount) || amount < MIN_BET || amount > MAX_BET || amount % 2 !== 0)) {
      return localErr('invalid_bet', 'Choose an affordable even wager (2–100,000)', { bet: amount ?? null, action: 'bet', op: 'bet' });
    }
    return this._runOp('bet', { bet: amount }, opts);
  }

  async clearBet(opts = {}) {
    return this._runOp('clear', {}, opts || {});
  }

  async clear(opts = {}) {
    return this.clearBet(opts);
  }

  async deal(opts = {}) {
    return this._runOp('deal', {}, opts || {});
  }

  async hit(opts = {}) {
    return this._runOp('hit', {}, opts || {});
  }

  async stand(opts = {}) {
    return this._runOp('stand', {}, opts || {});
  }

  async double(opts = {}) {
    return this._runOp('double', {}, opts || {});
  }

  async split(opts = {}) {
    return this._runOp('split', {}, opts || {});
  }

  async chat(textOrOpts, maybeOpts) {
    const isObj = textOrOpts && typeof textOrOpts === 'object';
    const opts = isObj ? { ...textOrOpts, ...(maybeOpts || {}) } : { ...(maybeOpts || {}) };
    const rawVal = isObj ? opts.text : textOrOpts;
    delete opts.text;
    const rawText = rawVal === undefined || rawVal === null ? '' : String(rawVal);
    if (!opts.skipLocalCheck) {
      if (!rawText.trim()) {
        return localErr('chat_text_empty', 'Enter a message', { action: 'chat', op: 'chat' });
      }
      if (rawText.length > MAX_OP_CHAT_LEN) {
        return localErr('chat_text_too_long', 'Chat message exceeds 400 characters', { length: rawText.length, max: MAX_OP_CHAT_LEN, action: 'chat', op: 'chat' });
      }
    }
    return this._runOp('chat', { text: rawText.trim() }, opts);
  }

  async leave(opts = {}) {
    return this._runOp('leave', {}, opts || {});
  }

  closeTable(opts = {}) {
    return this._runOp('close', {}, opts || {});
  }

  close(arg) {
    if (typeof arg === 'string' || (arg && typeof arg === 'object' && (arg.lifecycle === true || arg.dispose === true || arg.shutdown === true))) {
      const reason = typeof arg === 'string' ? arg : (arg.reason || 'client_close');
      return BackgammonClient.prototype.close.call(this, reason);
    }
    return this.closeTable(arg || {});
  }

  dispose(reason = 'blackjack_dispose') {
    return BackgammonClient.prototype.close.call(this, reason || 'blackjack_dispose');
  }

  closeClient(reason = 'client_close') {
    return BackgammonClient.prototype.close.call(this, reason || 'client_close');
  }

  async logout(opts = {}) {
    await BackgammonClient.prototype.close.call(this, 'logout');
    if (!this.session) return { ok: false, error: 'no_session_manager' };
    return this.session.logout(opts);
  }

  resign() {
    return Promise.resolve({
      ok: false,
      error: 'no_resign',
      message: 'Blackjack has no resign; leave is only allowed between hands',
      local: true,
      status: 0,
      postsSent: 0,
    });
  }

  cancel() {
    return Promise.resolve({
      ok: false,
      error: 'unsupported_op',
      message: 'Blackjack has no cancel op; owner/admin may close between hands',
      local: true,
      status: 0,
      postsSent: 0,
    });
  }

  async cleanupGame(opts = {}) {
    let g = this.store.game;
    try { g = (await this.getState({ forceUnbound: true })) || g; } catch (_) {}
    if (!g) return { ok: false, error: 'no_game' };
    if (g.phase === 'closed') return { ok: true, alreadyClosed: true, phase: 'closed', game: g };

    if (g.phase === 'playing' && opts.stand === true && this.isMyTurn(g)) {
      await this.stand(opts);
      try { g = (await this.getState({ forceUnbound: true })) || g; } catch (_) {}
    }
    if (g.phase === 'playing') {
      const s = this.mySeat(g);
      const activeHand = s && Array.isArray(s.hands) && s.hands.length > 0;
      if (activeHand || !opts.ignoreActiveHands) {
        return {
          ok: false,
          awaitingHandEnd: true,
          phase: g.phase,
          game: g,
          postsSent: 0,
          message: 'Blackjack hand in progress; leave is between hands only (no resign)',
        };
      }
    }

    let r = null;
    if (this.mySeat(g)) r = await this.leave(opts);
    let rc = null;
    if (opts.close === true) rc = await this.closeTable(opts);
    const finalGame = (rc && rc.game) || (r && r.game) || this.store.game || g;
    return {
      ok: Boolean(!r || r.ok) && Boolean(!rc || rc.ok),
      action: r ? 'leave' : (rc ? 'close' : 'none'),
      phase: finalGame && finalGame.phase,
      game: finalGame,
      leave: r,
      closeResult: rc,
    };
  }

  _gameBoundToken(gameId = this.gameId) {
    if (!gameId) return null;
    const entry = this.ledger && typeof this.ledger.getEntry === 'function' ? this.ledger.getEntry(this.gameKey(gameId)) : null;
    return (entry && entry.bound && entry.boundToken) || (this.push && this.push.token5) || null;
  }

  _chatUrl(gameId, opts = {}) {
    const base = this.gamePath(gameId) + '/chat';
    return opts.before !== undefined && opts.before !== null && opts.before !== ''
      ? base + '?before=' + encodeURIComponent(opts.before)
      : base;
  }

  async bindChat(gameId = this.chatGameId || this.gameId, opts = {}) {
    if (gameId && typeof gameId === 'object') {
      opts = { ...gameId, ...opts };
      gameId = opts.gameId || this.gameId;
    }
    if (!gameId) return { ok: false, bound: false, verified: false, error: 'no_game_id', status: 0 };
    if (!this.isBound(gameId) && opts.ensureGameBind !== false) {
      try { await this.bind(gameId, { focus: true, reason: 'before_chat_bind', timeoutMs: opts.timeoutMs }); } catch (_) {}
    }
    const token = this._gameBoundToken(gameId);
    const headers = token ? { 'x-table-link': token } : {};
    const res = await this.transport.get(this._chatUrl(gameId, opts), { headers, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    let j = null;
    try { j = typeof res.json === 'function' ? res.json() : null; } catch (_) { j = null; }
    this._handleAuthStatus(res.status, j, res);
    const echoed = (res.headers && (res.headers['x-table-link'] || res.headers['X-Table-Link'])) || null;
    const bound = Boolean(token && echoed && echoed === token);
    const tag = (res.headers && (res.headers['x-table-tag'] || res.headers['X-Table-Tag'])) || null;
    this.chatGameId = gameId;
    this.chatStore = {
      gameId,
      messages: (j && Array.isArray(j.messages)) ? j.messages : [],
      canSend: Boolean(j && j.canSend),
      hasOlder: Boolean(j && j.hasOlder),
      serverNow: (j && j.serverNow !== undefined) ? j.serverNow : null,
      bound,
      token,
      tag,
      lastReadAtIso: new Date().toISOString(),
    };
    const ok = res.status === 200 && Boolean(j && j.ok);
    const errText = ok ? null : extractErrorText(res, j);
    return {
      ok,
      status: res.status,
      bound,
      verified: bound,
      tokenPresent: Boolean(token),
      echoedMatches: bound,
      tag,
      messages: this.chatStore.messages,
      canSend: this.chatStore.canSend,
      hasOlder: this.chatStore.hasOlder,
      error: errText,
      message: errText,
      raw: j,
    };
  }

  async getChat(opts = {}) {
    const o = opts || {};
    const gameId = o.gameId || this.chatGameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', status: 0 };
    if (!this.chatStore || this.chatStore.gameId !== gameId || o.rebind) {
      return this.bindChat(gameId, o);
    }
    const token = this._gameBoundToken(gameId);
    const res = await this.transport.get(this._chatUrl(gameId, o), {
      headers: token ? { 'x-table-link': token } : {},
      timeoutMs: o.timeoutMs || this.requestTimeoutMs,
    });
    let j = null;
    try { j = typeof res.json === 'function' ? res.json() : null; } catch (_) { j = null; }
    this._handleAuthStatus(res.status, j, res);
    if (!o.before && j && Array.isArray(j.messages)) this.chatStore.messages = j.messages;
    if (j) this.chatStore.canSend = Boolean(j.canSend);
    const echoed = (res.headers && (res.headers['x-table-link'] || res.headers['X-Table-Link'])) || null;
    this.chatStore.bound = Boolean(token && echoed === token);
    const ok = res.status === 200 && Boolean(j && j.ok);
    const errText = ok ? null : extractErrorText(res, j);
    const messages = o.before ? ((j && j.messages) || []) : this.chatStore.messages;
    return {
      ok,
      status: res.status,
      bound: this.chatStore.bound,
      verified: this.chatStore.bound,
      messages,
      canSend: this.chatStore.canSend,
      hasOlder: Boolean(j && j.hasOlder),
      error: errText,
      message: errText,
      raw: j,
    };
  }

  async sendChat(text, opts = {}) {
    const o = opts || {};
    const gameId = o.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, status: 0, postsSent: 0 };
    const clean = String(text === undefined || text === null ? '' : text).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (!clean) return { ok: false, error: 'chat_text_empty', message: 'Enter a message', local: true, status: 0, postsSent: 0 };
    if (clean.length > MAX_TABLE_CHAT_LEN) {
      return {
        ok: false,
        error: 'chat_text_too_long',
        message: 'Messages must be 1–120 characters.',
        length: clean.length,
        max: MAX_TABLE_CHAT_LEN,
        local: true,
        status: 0,
        postsSent: 0,
      };
    }
    let res;
    try {
      res = await this.transport.post(this.gamePath(gameId) + '/chat', { text: clean }, { timeoutMs: o.timeoutMs || this.requestTimeoutMs });
    } catch (err) {
      return { ok: false, error: 'network_error_on_chat_post', message: String((err && err.message) || err), postsSent: 1, ambiguous: true };
    }
    let j = null;
    try { j = typeof res.json === 'function' ? res.json() : null; } catch (_) { j = null; }
    this._handleAuthStatus(res.status, j, res);
    const ok = res.status === 200 && Boolean(j && j.ok);
    if (ok && j && Array.isArray(j.messages)) {
      this.chatStore = {
        ...(this.chatStore && this.chatStore.gameId === gameId ? this.chatStore : { gameId }),
        gameId,
        messages: j.messages,
        canSend: Boolean(j.canSend),
        lastReadAtIso: new Date().toISOString(),
      };
      this.chatGameId = gameId;
    }
    const errText = ok ? null : extractErrorText(res, j);
    return {
      ok,
      status: res.status,
      error: errText,
      message: errText,
      raw: j,
      sentText: clean,
      postsSent: 1,
      messages: (this.chatStore && this.chatStore.gameId === gameId) ? this.chatStore.messages : ((j && j.messages) || []),
      canSend: (j && j.canSend !== undefined) ? Boolean(j.canSend) : Boolean(this.chatStore && this.chatStore.canSend),
    };
  }

  chatBind(gameId, opts) { return this.bindChat(gameId, opts); }
  chatSend(text, opts) { return this.sendChat(text, opts); }
}

module.exports = {
  BlackjackClient,
  STAGING_ORIGIN,
  BLACKJACK_PATH,
  BLACKJACK_LOBBY_BIND_KEY,
  LOBBY_BIND_KEY,
  HINT_EVENT,
  CHAT_HINT_EVENT,
  MAX_TABLE_CHAT_LEN,
  MAX_CHAT_LEN,
  MAX_OP_CHAT_LEN,
  MIN_BET,
  MAX_BET,
  SEAT_COUNT,
  MAX_SPLIT_HANDS,
  RANK_LABELS,
  SUITS_ASCII,
  SUITS_UNICODE,
  cardRank,
  cardSuit,
  cardLabel,
  handTotal,
  isBlackjack,
  isValidCard,
  extractBlackjackView,
  extractErrorText,
};
