'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');
const {
  ClientCore,
  PushFlags,
  PushConnection,
  BindingLedger,
} = require('./client-core/index.cjs');

const STAGING_ORIGIN = 'http://127.0.0.1:3701';
const CHESS_PREFIX = '/api/369tables/chess';
const PROMOTIONS = Object.freeze(['q', 'r', 'b', 'n']);
const APPLIED_BY_LEDGER_EVENT = Symbol('chessClientAppliedByLedgerBoundEvent');

function isUuid(v) {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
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
  });
}

function isValidSquare(sq) {
  return typeof sq === 'string' && /^[a-h][1-8]$/i.test(sq);
}

function normalizeSquare(sq) {
  if (typeof sq !== 'string') throw new TypeError('square must be a string like "e4"');
  const s = sq.trim().toLowerCase();
  if (!isValidSquare(s)) throw new TypeError(`invalid chess square: ${JSON.stringify(sq)}`);
  return s;
}

function normalizePromotion(p, { defaultWhenMissing = '' } = {}) {
  if (p === undefined || p === null || p === '') return defaultWhenMissing;
  if (typeof p !== 'string') throw new TypeError('promotion must be one of q, r, b, n');
  const s = p.trim().toLowerCase();
  if (PROMOTIONS.includes(s)) return s;
  const words = { queen: 'q', rook: 'r', bishop: 'b', knight: 'n' };
  if (words[s]) return words[s];
  throw new TypeError(`invalid promotion piece: ${JSON.stringify(p)} (expected q, r, b, or n)`);
}

function parseCoordinateMove(input) {
  if (typeof input === 'string') {
    const s = input.trim();
    const m = /^([a-h][1-8])(?:[- ]?)([a-h][1-8])(?:=?([qrbnQRBN]))?$/i.exec(s);
    if (!m) return { ok: false, error: 'invalid_coordinate_notation', input };
    try {
      const from = normalizeSquare(m[1]);
      const to = normalizeSquare(m[2]);
      const promotion = m[3] ? normalizePromotion(m[3]) : '';
      return { ok: true, from, to, promotion };
    } catch (e) {
      return { ok: false, error: 'invalid_square_or_promotion', message: String((e && e.message) || e), input };
    }
  }
  if (input && typeof input === 'object') {
    try {
      const from = normalizeSquare(input.from);
      const to = normalizeSquare(input.to);
      const promotion = normalizePromotion(input.promotion, { defaultWhenMissing: '' });
      return { ok: true, from, to, promotion };
    } catch (e) {
      return { ok: false, error: 'invalid_square_or_promotion', message: String((e && e.message) || e), input };
    }
  }
  return { ok: false, error: 'invalid_move_spec', input };
}

function encodeMoveAction(moveSpec, version) {
  const parsed = parseCoordinateMove(moveSpec);
  if (!parsed.ok) return { ok: false, error: parsed.error || 'invalid_move_spec', detail: parsed };
  if (!Number.isInteger(version) || version < 1) {
    return { ok: false, error: 'invalid_version', version };
  }
  const body = { type: 'move', from: parsed.from, to: parsed.to, version };
  if (parsed.promotion) body.promotion = parsed.promotion;
  return { ok: true, body };
}

function knownSignature(game) {
  if (!game || typeof game !== 'object') return null;
  const v = Number(game.version);
  if (!Number.isFinite(v)) return null;
  return [v, game.color || '', game.botThinking ? 1 : 0, game.botError ? 1 : 0].join(',');
}

function findLegalMove(legal, spec) {
  if (!Array.isArray(legal) || !legal.length) return null;
  const parsed = parseCoordinateMove(spec);
  if (!parsed.ok) return null;
  return legal.find(m => {
    if (!m || m.from !== parsed.from || m.to !== parsed.to) return false;
    if (parsed.promotion) {
      const mp = m.promotion || '';
      return mp === parsed.promotion;
    }
    return true;
  }) || null;
}

function pickLegalMove(view, preferredSpec = null) {
  const legal = view && Array.isArray(view.legal) ? view.legal : [];
  if (preferredSpec) {
    const hit = findLegalMove(legal, preferredSpec);
    if (hit) return { ok: true, move: hit };
  }
  if (!legal.length) return { ok: false, error: 'no_legal_moves_available' };
  return { ok: true, move: legal[0] };
}

function pickIllegalMove(view) {
  const legal = view && Array.isArray(view.legal) ? view.legal : [];
  if (!legal.length || view.status !== 'active') return { ok: false, error: 'no_active_turn_legal_context' };
  const from = legal[0].from;
  const legalTargets = new Set(legal.filter(m => m && m.from === from).map(m => m.to));
  for (let rank = 1; rank <= 8; rank++) {
    for (let file = 97; file <= 104; file++) {
      const sq = String.fromCharCode(file) + String(rank);
      if (!legalTargets.has(sq) && sq !== from) return { ok: true, move: { from, to: sq } };
    }
  }
  return { ok: false, error: 'could_not_construct_illegal_pair' };
}

function pieceAtSquare(board, square) {
  if (!Array.isArray(board) || !isValidSquare(square)) return undefined;
  const sq = square.toLowerCase();
  const row = 8 - Number(sq[1]);
  const col = sq.charCodeAt(0) - 97;
  if (row < 0 || row > 7 || col < 0 || col > 7 || !Array.isArray(board[row])) return undefined;
  const p = board[row][col];
  if (!p) return null;
  return { square: p.square || sq, type: p.type, color: p.color };
}

function formatSanPairs(history) {
  if (!Array.isArray(history)) return [];
  const pairs = [];
  for (let i = 0; i < history.length; i += 2) {
    pairs.push({
      n: Math.floor(i / 2) + 1,
      white: history[i] !== undefined ? String(history[i]) : null,
      black: history[i + 1] !== undefined ? String(history[i + 1]) : null,
    });
  }
  return pairs;
}

function normalizeTableChatText(text) {
  const raw = text === undefined || text === null ? '' : String(text);
  const normalized = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return {
    text: normalized,
    length: normalized.length,
    rawLength: raw.length,
    normalizedChanged: normalized !== raw,
    empty: normalized.length === 0,
    tooLong: normalized.length > 120,
  };
}

function extractChatView(json) {
  if (!json || typeof json !== 'object') return null;
  if (!Array.isArray(json.messages)) return null;
  return {
    ok: Boolean(json.ok),
    messages: json.messages.slice(),
    canSend: Boolean(json.canSend),
    hasOlder: Boolean(json.hasOlder),
    allowBotTableTalk: json.allowBotTableTalk !== false,
    serverNow: Number.isFinite(Number(json.serverNow)) ? Number(json.serverNow) : null,
  };
}

class ChessClient extends EventEmitter {
  constructor({
    baseUrl = STAGING_ORIGIN,
    cookieFile = null,
    core = null,
    transport = null,
    session = null,
    flags = null,
    push = null,
    ledger = null,
    chatLedger = null,
    fallbackCadenceMs = 2800,
    chatFallbackCadenceMs = 5000,
    leaseMs = 70000,
    renewIntervalMs = 25000,
    reprobeBackoffMs = [1000, 3000, 8000, 15000],
    hintCoalesceMs = 160,
    chatHintCoalesceMs = 160,
    useKnownOnHint = true,
    actionBackoffMs = [200, 500, 1200, 2500],
    maxGameChangedAttempts = 3,
    maxActionWaitMs = 2500,
    requestTimeoutMs = 15000,
    reconnect = false,
    onRequestLog = null,
    allowLive = false,
    random = Math.random,
  } = {}) {
    super();

    const origin = new URL(baseUrl).origin;
    const originUrl = new URL(origin);
    const isLoopbackOrigin = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(originUrl.hostname);
    const liveAllowed = originUrl.protocol === 'https:' && allowLive === true;
    if (origin !== STAGING_ORIGIN && !isLoopbackOrigin && !liveAllowed) {
      throw new Error(`ChessClient origin policy: ${origin} not allowed (staging, loopback, or https + allowLive:true)`);
    }
    this.baseUrl = origin;
    this.allowLive = liveAllowed;
    this.random = random;

    this.ownsCore = false;
    this.ownsFlags = false;
    this.ownsPush = false;
    this.ownsLedger = false;
    this.ownsChatLedger = false;

    if (core) {
      this.core = core;
      this.transport = transport || core.transport;
      this.session = session || core.session;
      this.jar = core.jar || this.transport.jar || null;
    } else if (transport && (session || !cookieFile)) {
      this.core = null;
      this.transport = transport;
      this.session = session || null;
      this.jar = transport.jar || null;
    } else {
      if (!cookieFile) throw new Error('ChessClient requires an explicit cookieFile path (0600 jar) when constructing Transport');
      this.core = new ClientCore({
        baseUrl: this.baseUrl,
        cookieFile,
        allowHosts: [originUrl.hostname],
        allowPorts: [Number(originUrl.port) || (originUrl.protocol === 'https:' ? 443 : 80)],
        allowLive: this.allowLive,
        timeoutMs: requestTimeoutMs,
        onRequestLog,
      });
      this.ownsCore = true;
      this.transport = this.core.transport;
      this.session = this.core.session;
      this.jar = this.core.jar;
    }

    if (this.transport.baseUrl) {
      const tOrigin = new URL(this.transport.baseUrl).origin;
      const tLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(new URL(tOrigin).hostname);
      if (tOrigin !== this.baseUrl && !tLoopback && !this.allowLive) {
        throw new Error(`ChessClient transport guard: transport baseUrl ${tOrigin} != client origin ${this.baseUrl}`);
      }
    }

    this.ownsFlags = !flags;
    this.flags = flags || new PushFlags({
      fallbackCadenceMs: { game5c: fallbackCadenceMs, account: 15000, lounge: 15000, notice: 15000 },
    });

    this.ownsPush = !push;
    this.push = push || new PushConnection({
      baseUrl: this.baseUrl,
      transport: this.transport,
      sessionManager: this.session,
      flags: this.flags,
      path: '/api/369tables/social/events',
      watchdogMs: 46000,
      closeGraceMs: 500,
      reconnect,
    });

    this.ownsLedger = !ledger;
    this.ledger = ledger || new BindingLedger({
      transport: this.transport,
      push: this.push,
      flags: this.flags,
      leaseMs,
      renewIntervalMs,
      reprobeBackoffMs,
      manageFlags: true,
      slotPerPeer: 1,
      random: this.random,
    });

    this.ownsChatLedger = !chatLedger;
    this.chatLedger = chatLedger || new BindingLedger({
      transport: this.transport,
      push: this.push,
      flags: this.flags,
      leaseMs,
      renewIntervalMs,
      reprobeBackoffMs,
      manageFlags: false,
      slotPerPeer: 1,
      random: this.random,
    });

    this.fallbackCadenceMs = fallbackCadenceMs;
    this.chatFallbackCadenceMs = Math.max(250, Number(chatFallbackCadenceMs) || 5000);
    this.hintCoalesceMs = Math.max(0, Number(hintCoalesceMs) || 0);
    this.chatHintCoalesceMs = Math.max(0, Number(chatHintCoalesceMs) || 0);
    this.useKnownOnHint = Boolean(useKnownOnHint);
    this.actionBackoffMs = Array.isArray(actionBackoffMs) && actionBackoffMs.length ? actionBackoffMs.slice() : [200, 500, 1200];
    this.maxGameChangedAttempts = Math.max(0, Number(maxGameChangedAttempts));
    this.maxActionWaitMs = Math.max(50, Number(maxActionWaitMs) || 2500);
    this.requestTimeoutMs = requestTimeoutMs;

    this.gameId = null;
    this.chatGameId = null;
    this.store = this._emptyGameStore(null);
    this.chatStore = this._emptyChatStore(null);

    this._reqSeq = 0;
    this._hintTimer = null;
    this._refetchInFlight = false;
    this._refetchInFlightPromise = null;
    this._refetchQueued = false;
    this._refetchConcurrent = 0;

    this._chatHintTimer = null;
    this._chatRefetchInFlight = false;
    this._chatRefetchInFlightPromise = null;
    this._chatRefetchQueued = false;
    this._chatRefetchConcurrent = 0;

    this._fallbackGetInFlight = false;
    this._fallbackConcurrent = 0;
    this._chatFallbackTimer = null;
    this._chatFallbackInFlight = false;
    this._ownedBindingKeys = new Set();
    this._ownedChatKeys = new Set();
    this._closed = false;
    this._closePromise = null;
    this._sleepTimers = new Set();

    this.stats = {
      hintsReceived: 0,
      hintsCoalesced: 0,
      hintsDroppedStaleEpoch: 0,
      hintsWithoutGameFocus: 0,
      hintRefetchesStarted: 0,
      hintRefetchesCompleted: 0,
      hintRefetchesFailed: 0,
      knownUnchangedResponses: 0,
      maxConcurrentRefetches: 0,
      refetchesQueuedFollowUp: 0,
      fallbackPollsStarted: 0,
      fallbackPollsOk: 0,
      fallbackPollsSkippedInFlight: 0,
      maxConcurrentFallbackGets: 0,
      appliedCount: 0,
      droppedOlderVersion: 0,
      droppedStaleLocalSeq: 0,
      droppedStaleEpoch: 0,
      droppedWrongGame: 0,
      invalidGamePayload: 0,
      appliedBySource: Object.create(null),
      versionAdvancesBySource: Object.create(null),
      actionPosts: 0,
      gameChangedConflicts: 0,
      ambiguousNetworkRegets: 0,
      chatHintsReceived: 0,
      chatHintsCoalesced: 0,
      chatHintsDroppedStaleEpoch: 0,
      chatRefetchesStarted: 0,
      chatRefetchesCompleted: 0,
      chatRefetchesFailed: 0,
      chatFallbackPollsStarted: 0,
      chatFallbackPollsOk: 0,
      chatFallbackPollsSkippedInFlight: 0,
      chatFallbackStarts: 0,
      chatFallbackStops: 0,
      chatPosts: 0,
      chatBlockedLocal: 0,
    };

    this._fallbackHandler = (info) => this._onFallbackTick(info);
    this.flags.setFallbackHandler('game5c', this._fallbackHandler);

    this._onLedgerBound = (out) => {
      if (this._closed || !out) return;
      if (out.game) {
        const src = out.reason === 'hint_refetch'
          ? 'hint_refetch'
          : (out.reason && (out.reason.startsWith('get_state') || out.reason.startsWith('getState')) ? 'getState' : 'bind:' + (out.reason || 'ledger'));
        const r = this._applyGame(out.game, { source: src, epoch: out.epoch, localSeq: ++this._reqSeq });
        if (r && r.applied) out[APPLIED_BY_LEDGER_EVENT] = true;
      }
      this.emit('bind', {
        verified: Boolean(out && out.verified),
        bound: Boolean(out && out.bound),
        seq: out ? out.seq : null,
        tag: out ? out.tag : null,
        epoch: out ? out.epoch : null,
        reason: out ? out.reason : null,
        hasTagUuid: Boolean(out && isUuid(out.tag)),
        unchanged: Boolean(out && out.verified && !out.game && out.status === 200),
      });
    };
    this._onLedgerStale = (info) => this.emit('stale-epoch-discarded', info);
    this.ledger.on('bound', this._onLedgerBound);
    this.ledger.on('stale-epoch-discarded', this._onLedgerStale);

    this._onChatLedgerBound = (out) => {
      if (this._closed || !out) return;
      if (out.key === this._chatLedgerKey(this.chatGameId) && out.verified && out.bound) {
        this.stopChatFallback('chat_bind_verified');
      }
      this.emit('chat-bind', {
        verified: Boolean(out && out.verified),
        bound: Boolean(out && out.bound),
        seq: out ? out.seq : null,
        tag: out ? out.tag : null,
        epoch: out ? out.epoch : null,
        reason: out ? out.reason : null,
        hasTagUuid: Boolean(out && isUuid(out.tag)),
      });
    };
    this.chatLedger.on('bound', this._onChatLedgerBound);

    this._onFlagsTransition = (t) => {
      if (this._closed || !t) return;

      if (t.kind === 'tableLink5' && t.tablePushOn === false && this.chatGameId && !this._closed) {
        this.startChatFallback('tableLink_off');
      }
      if (t.kind === 'bind_header_loss' && this.chatGameId) {

      }
    };
    this.flags.on('transition', this._onFlagsTransition);

    this._onPushEvent = (ev) => {
      if (this._closed || !ev) return;
      if (ev.event !== 'gameHint5c' && ev.event !== 'chatHint5') return;
      if (ev.epoch !== undefined && this.push && this.push.epoch !== undefined && ev.epoch !== this.push.epoch) {
        if (ev.event === 'gameHint5c') this.stats.hintsDroppedStaleEpoch += 1;
        else this.stats.chatHintsDroppedStaleEpoch += 1;
        return;
      }
      if (ev.event === 'gameHint5c') this._onGameHint(ev);
      else this._onChatHint(ev);
    };
    if (this.push && typeof this.push.on === 'function') this.push.on('event', this._onPushEvent);
  }

  get loginCount() {
    return this.transport && this.transport.stats ? this.transport.stats.loginCount : 0;
  }

  async checkSession(opts = {}) { return this.restore(opts); }

  async restore(opts = {}) {
    if (!this.session) throw new Error('No SessionManager attached to this ChessClient');
    const r = await this.session.restore(opts);
    if (r && r.status === 'needsAuth') this.flags.setAuthBlocked(true);
    else if (r && r.ok) this.flags.setAuthBlocked(false);
    return { ...r, loginCount: this.loginCount };
  }

  async login(username, password, opts = {}) {
    if (!this.session) throw new Error('No SessionManager attached to this ChessClient');
    const r = await this.session.login(username, password, opts);
    if (r && r.ok) this.flags.setAuthBlocked(false);
    return r;
  }

  async logout(opts = {}) {
    await this.close('logout');
    if (!this.session) return { ok: false, error: 'no_session_manager' };
    return this.session.logout(opts);
  }

  async connectPush({ waitReady = true, timeoutMs = 10000 } = {}) {
    if (this._closed) throw new Error('ChessClient is closed');
    await this.push.connect();
    if (waitReady && typeof this.push.waitForReady === 'function') {
      try {
        await this.push.waitForReady({ timeoutMs });
      } catch (err) {
        if (err && err.code === 'push_disabled') {
          return {
            ok: true, state: this.push.state, pushDisabled: true,
            fallbackActive: this.flags.activeFallbackCount(), epoch: this.push.epoch, token5: this.push.token5 || null,
          };
        }
        throw err;
      }
    }
    return {
      ok: true,
      state: this.push.state,
      epoch: this.push.epoch,
      token5: this.push.token5 || null,
      gamePushOn: this.flags.push.game5c,
      activeFallbacks: this.flags.activeFallbacks(),
    };
  }

  gamePath(gameId = this.gameId, knownSig = null) {
    if (!gameId || typeof gameId !== 'string') throw new Error('gameId required');
    const base = CHESS_PREFIX + '/games/' + encodeURIComponent(gameId);
    return knownSig !== null && knownSig !== undefined ? base + '?known=' + encodeURIComponent(String(knownSig)) : base;
  }

  gameKey(gameId = this.gameId) {
    if (!gameId || typeof gameId !== 'string') throw new Error('gameId required');
    return 'chess:' + gameId;
  }

  chatPath(gameId = this.gameId, opts = {}) {
    if (!gameId || typeof gameId !== 'string') throw new Error('gameId required');
    const base = this.gamePath(gameId) + '/chat';
    return opts.before ? base + '?before=' + encodeURIComponent(String(opts.before)) : base;
  }

  _chatLedgerKey(gameId) {
    return gameId ? 'chat:chess:' + gameId : null;
  }

  isBound(gameId = this.gameId) {
    if (!gameId || this._closed) return false;
    const entry = this.ledger.getEntry(this.gameKey(gameId));
    if (!entry || !entry.bound) return false;
    const tokenNow = this.push ? this.push.token5 : (entry.boundToken || null);
    const epochNow = this.push && typeof this.push.epoch === 'number' ? this.push.epoch : entry.boundEpoch;
    if (tokenNow && entry.boundToken !== tokenNow) return false;
    if (epochNow !== null && epochNow !== undefined && entry.boundEpoch !== epochNow) return false;
    if (this.flags.degraded.has('game5c') || this.flags.pendingRebind.has('game5c')) return false;
    return true;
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

  bindingStatus() {
    const entry = this.gameId ? this.ledger.getEntry(this.gameKey(this.gameId)) : null;
    const chatEntry = this.chatGameId ? this.chatLedger.getEntry(this._chatLedgerKey(this.chatGameId)) : null;
    const tokenNow = this.push ? this.push.token5 : null;
    const epochNow = this.push && typeof this.push.epoch === 'number' ? this.push.epoch : null;
    const healthy = this.isBound();
    return {
      gameId: this.gameId,
      bound: Boolean(healthy && entry && entry.bound),
      isBound: healthy,
      boundTokenMatchesCurrent: Boolean(entry && entry.bound && entry.boundToken === tokenNow),
      boundEpochMatchesCurrent: Boolean(entry && entry.bound && entry.boundEpoch === epochNow),
      boundToken: healthy && entry ? entry.boundToken : null,
      boundEpoch: healthy && entry ? entry.boundEpoch : null,
      lastSeq: entry ? entry.lastSeq : 0,
      ledgerSeq: this.ledger.seq,
      lastTag: healthy && entry ? entry.lastTag : null,
      leaseExpiresAtMono: healthy && entry ? entry.leaseExpiresAtMono : 0,
      activeRenewalTimers: this.ledger.activeRenewalTimers(),
      activeReprobeTimers: this.ledger.activeReprobeTimers(),
      activeFallbacks: this.flags.activeFallbacks(),
      pushDegraded: this.flags.degraded.has('game5c'),
      chat: {
        gameId: this.chatGameId,
        bound: this.isChatBound(),
        chatLedgerBound: Boolean(chatEntry && chatEntry.bound),
        chatLedgerSeq: this.chatLedger.seq,
        chatLastSeq: chatEntry ? chatEntry.lastSeq : 0,
        chatLastTag: chatEntry && chatEntry.bound ? chatEntry.lastTag : null,
        chatRenewalTimers: this.chatLedger.activeRenewalTimers(),
        chatReprobeTimers: this.chatLedger.activeReprobeTimers(),
        chatFallbackActive: Boolean(this._chatFallbackTimer),
        chatFallbackInFlight: this._chatFallbackInFlight,
      },
    };
  }

  async bind(gameId = this.gameId, opts = {}) {
    const id = typeof gameId === 'object' && gameId !== null ? (gameId.gameId || gameId.id || this.gameId) : gameId;
    const bOpts = (typeof gameId === 'object' && gameId !== null) ? gameId : opts;
    if (!id) throw new Error('bind requires a gameId');
    if (this._closed) return { ok: false, bound: false, verified: false, reason: 'client_closed' };

    if (bOpts.waitForPushMs && this.push && this.push.state && !['open', 'ready'].includes(this.push.state)) {
      await this._waitForPushOpen(Number(bOpts.waitForPushMs));
    }

    if (this.gameId !== id || this.store.gameId !== id) this._resetStoreForNewGame(id);
    this.gameId = id;
    this.flags.enableResource('game5c');
    const key = this.gameKey(id);
    this._ownedBindingKeys.add(key);
    const path = this.gamePath(id);
    const out = await this.ledger.bind(key, {
      path,
      focus: bOpts.focus !== false,
      reason: bOpts.reason || 'client_bind',
      timeoutMs: bOpts.timeoutMs,
      forceProbe: bOpts.forceProbe,
    });

    if (out && out.game && !out.discarded && !out[APPLIED_BY_LEDGER_EVENT]) {
      this._applyGame(out.game, { source: 'bind:' + (out.reason || bOpts.reason || 'client_bind'), epoch: out.epoch, localSeq: ++this._reqSeq });
    }
    return out;
  }

  async rebind(opts = {}) {
    const gameId = opts.gameId || this.gameId;
    if (!gameId) return { bound: false, verified: false, reason: 'no_game_id' };
    if (this._closed) return { ok: false, bound: false, verified: false, reason: 'client_closed' };
    if (this.store.gameId !== gameId) this._resetStoreForNewGame(gameId);
    this.gameId = gameId;
    const key = this.gameKey(gameId);
    this._ownedBindingKeys.add(key);
    const path = opts.useKnown && this.store.game && this.store.game.id === gameId
      ? this.gamePath(gameId, knownSignature(this.store.game))
      : this.gamePath(gameId);
    const out = await this.ledger.rebind({
      ...opts,
      key,
      path,
      focus: opts.focus !== false,
      reason: opts.reason || 'client_rebind',
    });
    if (out && out.game && !out.discarded && !out[APPLIED_BY_LEDGER_EVENT]) {
      this._applyGame(out.game, { source: 'bind:' + (out.reason || 'client_rebind'), epoch: out.epoch, localSeq: ++this._reqSeq });
    }
    return out;
  }

  unbind() {
    if (!this.gameId) return false;
    const key = this.gameKey(this.gameId);
    this._ownedBindingKeys.delete(key);
    this.ledger.unbind(key);
    return true;
  }

  _waitForPushOpen(timeoutMs) {
    if (this.push && ['open', 'ready'].includes(this.push.state)) return Promise.resolve(true);
    return new Promise(resolve => {
      const done = (ok) => {
        clearTimeout(timer);
        if (this.push && typeof this.push.removeListener === 'function') {
          this.push.removeListener('group', onOpen);
          this.push.removeListener('status', onStatus);
        }
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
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

  _shouldUseBoundGet() {
    if (!this.gameId || this._closed) return false;
    if (this.flags.authBlocked) return false;
    if (this.flags.degraded.has('game5c') || this.flags.pendingRebind.has('game5c')) return false;
    if (this.flags.push.game5c === false) return false;
    if (this.flags.tableLink.known && !this.flags.tableLink.on) return false;
    const token = this.push
      ? (this.push.token5 || (this.flags.tableLink.on ? this.flags.tableLink.token : null))
      : (this.flags.tableLink.on ? this.flags.tableLink.token : null);
    if (!token) return false;
    if (this.push && this.push.state !== undefined && !['open', 'ready'].includes(this.push.state)) return false;
    return true;
  }

  _emptyGameStore(gameId) {
    return {
      gameId,
      game: null,
      version: -1,
      fen: null,
      board: null,
      turn: null,
      color: null,
      status: null,
      check: null,
      history: [],
      lastMove: null,
      movesCount: 0,
      legal: [],
      players: null,
      clock: null,
      minutes: 0,
      increment: 0,
      variant: null,
      result: null,
      reason: '',
      winner: '',
      canJoin: false,
      botThinking: false,
      lastAppliedLocalSeq: 0,
      lastAppliedAtIso: null,
      lastAppliedSource: null,
    };
  }

  _resetStoreForNewGame(gameId) {
    this.store = this._emptyGameStore(gameId);
  }

  getSnapshot() {
    const s = this.store;
    return {
      gameId: this.gameId,
      version: s.version,
      fen: s.fen,
      board: s.board,
      turn: s.turn,
      color: s.color,
      status: s.status,
      check: s.check,
      history: s.history ? s.history.slice() : [],
      lastMove: s.lastMove,
      movesCount: s.movesCount,
      legal: Array.isArray(s.legal) ? s.legal.slice() : [],
      sanPairs: formatSanPairs(s.history),
      game: s.game,
      lastAppliedSource: s.lastAppliedSource,
      lastAppliedAtIso: s.lastAppliedAtIso,
      isBound: this.isBound(),
      isChatBound: this.isChatBound(),
    };
  }

  getSanHistory() { return formatSanPairs(this.store.history); }
  getPieceAt(square) { return pieceAtSquare(this.store.board, square); }

  _applyGame(game, { source = 'unknown', epoch, localSeq } = {}) {
    if (!game || typeof game !== 'object') {
      this.stats.invalidGamePayload += 1;
      return { applied: false, reason: 'invalid_game_payload' };
    }
    const v = Number(game.version);
    if (!Number.isFinite(v)) {
      this.stats.invalidGamePayload += 1;
      return { applied: false, reason: 'missing_version' };
    }
    if (this.gameId && game.id && game.id !== this.gameId) {
      this.stats.droppedWrongGame += 1;
      return { applied: false, reason: 'wrong_game_id' };
    }
    if (epoch !== undefined && epoch !== null && this.push && typeof this.push.epoch === 'number' && epoch !== this.push.epoch) {
      this.stats.droppedStaleEpoch += 1;
      return { applied: false, reason: 'stale_epoch' };
    }
    if (v < this.store.version) {
      this.stats.droppedOlderVersion += 1;
      return { applied: false, reason: 'older_version', currentVersion: this.store.version, rejectedVersion: v };
    }
    if (v === this.store.version && localSeq !== undefined && localSeq < this.store.lastAppliedLocalSeq) {
      this.stats.droppedStaleLocalSeq += 1;
      return { applied: false, reason: 'stale_local_seq', currentVersion: this.store.version };
    }

    const prevVersion = this.store.version;
    const prevTurn = this.store.turn;
    const nextStore = {
      ...this._emptyGameStore(game.id || this.gameId || this.store.gameId),
      game,
      version: v,
      fen: typeof game.fen === 'string' ? game.fen : null,
      board: Array.isArray(game.board) ? game.board : null,
      turn: game.turn || null,
      color: game.color !== undefined ? game.color : null,
      status: game.status || null,
      check: typeof game.check === 'boolean' ? game.check : null,
      history: Array.isArray(game.history) ? game.history.slice() : [],
      lastMove: game.lastMove || null,
      movesCount: Number.isFinite(Number(game.movesCount)) ? Number(game.movesCount) : (Array.isArray(game.history) ? game.history.length : 0),
      legal: Array.isArray(game.legal) ? game.legal.slice() : [],
      players: game.players || null,
      clock: game.clock || null,
      minutes: Number.isFinite(Number(game.minutes)) ? Number(game.minutes) : 0,
      increment: Number.isFinite(Number(game.increment)) ? Number(game.increment) : 0,
      variant: game.variant || 'standard',
      result: game.result || '*',
      reason: game.reason || '',
      winner: game.winner || '',
      canJoin: Boolean(game.canJoin),
      botThinking: Boolean(game.botThinking),
      lastAppliedLocalSeq: localSeq !== undefined ? localSeq : ++this._reqSeq,
      lastAppliedAtIso: new Date().toISOString(),
      lastAppliedSource: source,
    };
    this.store = nextStore;
    if (this.store.gameId) this.gameId = this.store.gameId;

    this.stats.appliedCount += 1;
    this.stats.appliedBySource[source] = (this.stats.appliedBySource[source] || 0) + 1;
    if (prevVersion === -1 || v > prevVersion) {
      this.stats.versionAdvancesBySource[source] = (this.stats.versionAdvancesBySource[source] || 0) + 1;
    }

    const info = {
      game, version: v, prevVersion, versionChanged: v !== prevVersion, source, gameId: this.gameId,
      fen: nextStore.fen, board: nextStore.board, turn: nextStore.turn, status: nextStore.status,
      check: nextStore.check, history: nextStore.history,
    };
    this.emit('state', info);
    if (prevVersion === -1 || v > prevVersion) this.emit('state-changed', info);
    if (prevTurn !== null && prevTurn !== nextStore.turn) this.emit('turn', { turn: nextStore.turn, prevTurn, game, version: v });
    return { applied: true, version: v, prevVersion, versionChanged: v !== prevVersion };
  }

  async getState(opts = {}) {
    const gameId = opts.gameId || this.gameId;
    if (!gameId) throw new Error('getState requires a gameId (bind/create a game first)');
    if (this._closed) throw new Error('ChessClient is closed');
    if (this.store.gameId !== gameId) this._resetStoreForNewGame(gameId);
    this.gameId = gameId;
    const localSeq = ++this._reqSeq;
    const epochAtStart = this.push && typeof this.push.epoch === 'number' ? this.push.epoch : undefined;
    const useKnown = Boolean(opts.useKnown) && this.store.game && this.store.game.id === gameId && Number.isFinite(Number(this.store.version));

    if (!opts.forceUnbound && !opts.unbound && this._shouldUseBoundGet()) {
      const key = this.gameKey(gameId);
      this._ownedBindingKeys.add(key);
      const path = this.gamePath(gameId, useKnown ? knownSignature(this.store.game) : null);
      const out = opts.focus === false
        ? await this.ledger.bind(key, { path, focus: false, reason: opts.reason || (useKnown ? 'get_state_known' : 'get_state') })
        : await this.ledger.rebind({ key, path, focus: true, reason: opts.reason || (useKnown ? 'get_state_known' : 'get_state') });
      if (out && out.status !== undefined && out.status !== null) {
        this._handleAuthStatus(out.status);
        if (out.game && !out.discarded && !out[APPLIED_BY_LEDGER_EVENT]) {
          this._applyGame(out.game, { source: opts.source || 'getState', epoch: opts.focus === false ? undefined : out.epoch, localSeq });
          return this.store.game;
        }
        if (out.discarded && out.reason === 'stale_epoch') return this.store.game;
        if (out.status === 200 && out.game === null) {

          if (useKnown && out.verified && opts.applyUnchangedClock !== false) {
            this.stats.knownUnchangedResponses += 1;
            this.emit('unchanged', { gameId, version: this.store.version, epoch: out.epoch, seq: out.seq });
            return this.store.game;
          }
          if (!useKnown) {

          } else if (!out.verified) {

          }
        }
      }

    }

    const path = this.gamePath(gameId);
    const res = await this.transport.get(path, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (res.status !== 200 || !j || !j.game) {
      const err = new Error(`getState failed: HTTP ${res.status} ${(j && j.error) || ''}`.trim());
      err.status = res.status;
      err.code = (j && j.error) || 'http_error';
      throw err;
    }
    this._applyGame(j.game, { source: opts.source || (opts.forceUnbound || opts.unbound ? 'getState_unbound' : 'getState'), epoch: epochAtStart, localSeq });
    return this.store.game;
  }

  async fetchAuthoritativeGame(gameId = this.gameId, opts = {}) {
    if (!gameId) throw new Error('fetchAuthoritativeGame requires gameId');
    const res = await this.transport.get(this.gamePath(gameId), { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    return {
      status: res.status,
      ok: res.status === 200 && Boolean(j && j.ok),
      game: j && j.game ? j.game : null,
      xTableLink: (res.headers && (res.headers['x-table-link'] || res.headers['X-Table-Link'])) || null,
      xTableTag: (res.headers && (res.headers['x-table-tag'] || res.headers['X-Table-Tag'])) || null,
      loginCount: this.loginCount,
    };
  }

  async listGames({ filter = 'open', offset = 0 } = {}) {
    const qs = '?filter=' + encodeURIComponent(String(filter)) + (offset ? '&offset=' + encodeURIComponent(String(offset)) : '');
    const res = await this.transport.get(CHESS_PREFIX + '/games' + qs, { unbound: true, timeoutMs: this.requestTimeoutMs });
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (res.status !== 200 || !j || !j.ok) {
      return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status) };
    }
    return {
      ok: true,
      status: res.status,
      games: Array.isArray(j.games) ? j.games : [],
      total: Number.isFinite(Number(j.total)) ? Number(j.total) : 0,
      stats: j.stats || null,
      bankBalance: j.bankBalance !== undefined ? j.bankBalance : null,
      account: j.account || null,
      loginCount: this.loginCount,
    };
  }

  _handleAuthStatus(status) {
    if (status === 401 || status === 403) {
      this.flags.setAuthBlocked(true);
      if (this.session && typeof this.session.markNeedsAuth === 'function') {
        try { this.session.markNeedsAuth(status, 'http_' + status); } catch (_) {}
      }
      this.emit('needsAuth', { httpStatus: status });
    }
  }

  _assertChipFreeOptions(opts = {}, { allowBotFlag = true } = {}) {
    if (opts.variant !== undefined && opts.variant !== 'standard') {
      return { ok: false, error: 'non_standard_variant_blocked', message: 'ChessClient supports variant "standard" only (casino/ladder out of scope)' };
    }
    if (opts.buyIn !== undefined && Number(opts.buyIn) !== 0) {
      return { ok: false, error: 'buy_in_not_allowed', message: 'ChessClient only creates chip-free standard games (no buy-in)' };
    }
    if (opts.casino || opts.rungId !== undefined || opts.bonus !== undefined) {
      return { ok: false, error: 'casino_or_ladder_options_blocked', message: 'Casino/ladder options are not supported by ChessClient' };
    }
    if (!allowBotFlag && opts.bot === true) {
      return { ok: false, error: 'unexpected_bot_flag' };
    }
    if (opts.color !== undefined && !['w', 'b'].includes(opts.color)) {
      return { ok: false, error: 'invalid_color', message: 'color must be "w" or "b" when provided' };
    }
    return { ok: true };
  }

  async createStandardVsBot(opts = {}) {
    if (this._closed) return { ok: false, error: 'client_closed' };
    const chk = this._assertChipFreeOptions(opts);
    if (!chk.ok) return chk;
    if (opts.invited) return { ok: false, error: 'choose_bot_or_invited_human', message: 'Cannot combine bot:true with invited opponent' };

    const body = {
      variant: 'standard',
      minutes: 0,
      increment: 0,
      bot: true,
      freePlay: true,
    };
    if (opts.color) body.color = opts.color;
    if (opts.theme) body.theme = opts.theme;

    let res;
    try {
      res = await this.transport.post(CHESS_PREFIX + '/games', body, { timeoutMs: opts.timeoutMs || this.requestTimeoutMs, unbound: true });
    } catch (err) {
      return {
        ok: false,
        error: 'network_error_on_create_no_retry',
        message: String((err && err.message) || err),
        retryable: false,
        note: 'Standard chess POST /games is not requestId-idempotent on server; re-check GET /games?filter=mine before retrying manually.',
      };
    }
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if ((res.status !== 201 && res.status !== 200) || !j || !j.ok || !j.game) {
      return { ok: false, status: res.status, error: (j && j.error) || 'create_failed', raw: j };
    }
    const game = j.game;
    if (game.casino || game.variant !== 'standard') {
      return { ok: false, error: 'unexpected_non_standard_game_returned', gameId: game.id || null };
    }

    if (this.gameId !== game.id) this._resetStoreForNewGame(game.id);
    this.gameId = game.id;
    this._applyGame(game, { source: 'create', localSeq: ++this._reqSeq });

    let bindOut = null;
    if (opts.bind !== false) {
      bindOut = await this.bind(game.id, {
        focus: true,
        reason: 'after_create_bind',
        waitForPushMs: opts.waitForPushMs || 0,
        timeoutMs: opts.timeoutMs,
      });
    }

    return {
      ok: true,
      status: res.status,
      gameId: game.id,
      game: this.store.game,
      createdGame: game,
      variant: game.variant,
      buyIn: 0,
      noBuyIn: !game.casino,
      mode: 'standard',
      minutes: game.minutes,
      unclocked: !game.clock && game.minutes === 0,
      bind: bindOut,
      boundVerified: Boolean(bindOut && bindOut.verified),
      loginCount: this.loginCount,
    };
  }

  async createOpenStandard(opts = {}) {
    if (this._closed) return { ok: false, error: 'client_closed' };
    const chk = this._assertChipFreeOptions(opts);
    if (!chk.ok) return chk;

    const body = {
      variant: 'standard',
      minutes: 0,
      increment: 0,
      bot: false,
      freePlay: true,
    };
    if (opts.color) body.color = opts.color;
    if (opts.invited) body.invited = String(opts.invited).trim().toLowerCase();
    if (opts.theme) body.theme = opts.theme;

    let res;
    try {
      res = await this.transport.post(CHESS_PREFIX + '/games', body, { timeoutMs: opts.timeoutMs || this.requestTimeoutMs, unbound: true });
    } catch (err) {
      return { ok: false, error: 'network_error_on_create_no_retry', message: String((err && err.message) || err), retryable: false };
    }
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if ((res.status !== 201 && res.status !== 200) || !j || !j.ok || !j.game) {
      return { ok: false, status: res.status, error: (j && j.error) || 'create_failed', raw: j };
    }
    const game = j.game;
    if (game.casino || game.variant !== 'standard') {
      return { ok: false, error: 'unexpected_non_standard_game_returned', gameId: game.id || null };
    }
    if (this.gameId !== game.id) this._resetStoreForNewGame(game.id);
    this.gameId = game.id;
    this._applyGame(game, { source: 'create_open', localSeq: ++this._reqSeq });

    let bindOut = null;
    if (opts.bind !== false) {
      bindOut = await this.bind(game.id, { focus: true, reason: 'after_create_open_bind', timeoutMs: opts.timeoutMs });
    }
    return {
      ok: true,
      status: res.status,
      gameId: game.id,
      game: this.store.game,
      createdGame: game,
      buyIn: 0,
      noBuyIn: !game.casino,
      canJoinByOther: Boolean(game.canJoin),
      bind: bindOut,
      boundVerified: Boolean(bindOut && bindOut.verified),
    };
  }

  async join(gameIdOrOpts = null, opts = {}) {
    let gameId = this.gameId;
    let callOpts = opts || {};
    if (typeof gameIdOrOpts === 'string') gameId = gameIdOrOpts;
    else if (gameIdOrOpts && typeof gameIdOrOpts === 'object') {
      gameId = gameIdOrOpts.gameId || gameIdOrOpts.id || this.gameId;
      callOpts = { ...gameIdOrOpts, ...opts };
    }
    if (!gameId) return { ok: false, error: 'no_game_id' };
    return this._runAction('join', (view, version) => {
      if (view.status && view.status !== 'waiting' && !callOpts.skipLocalCheck) {
        return { localReject: { ok: false, error: 'game_not_joinable', local: true, status: 0, viewStatus: view.status } };
      }
      return { body: { type: 'join', version } };
    }, { ...callOpts, gameId, actionType: 'join' });
  }

  async joinGame(gameId, opts = {}) { return this.join(gameId, opts); }

  async ready(readyFlag = true, opts = {}) {
    return this._runAction('ready', (view, version) => ({ body: { type: 'ready', ready: Boolean(readyFlag), version } }), { ...opts, actionType: 'ready' });
  }

  async resign(opts = {}) {
    return this._runAction('resign', (view, version) => ({ body: { type: 'resign', version } }), { ...opts, actionType: 'resign' });
  }

  async cancel(opts = {}) {
    return this._runAction('cancel', (view, version) => {
      if (!callOptsSkip(opts) && !['waiting', 'ready'].includes(view.status)) {
        return { localReject: { ok: false, error: 'game_already_started', local: true, status: 0, viewStatus: view.status } };
      }
      return { body: { type: 'cancel', version } };
    }, { ...opts, actionType: 'cancel' });
  }

  async offerDraw(opts = {}) {
    return this._runAction('offer_draw', (view, version) => ({ body: { type: 'offer_draw', version } }), { ...opts, actionType: 'offer_draw' });
  }

  async acceptDraw(opts = {}) {
    return this._runAction('accept_draw', (view, version) => ({ body: { type: 'accept_draw', version } }), { ...opts, actionType: 'accept_draw' });
  }

  async declineDraw(opts = {}) {
    return this._runAction('decline_draw', (view, version) => ({ body: { type: 'decline_draw', version } }), { ...opts, actionType: 'decline_draw' });
  }

  async move(moveSpec = null, opts = {}) {
    let spec = moveSpec;
    const callOpts = { ...(opts || {}) };
    if (typeof spec === 'string') spec = parseCoordinateMove(spec);
    if (spec === null || spec === undefined) spec = {};
    if (typeof spec !== 'object' || (spec && spec.ok === false)) {
      return { ok: false, error: (spec && spec.error) || 'invalid_move_argument', message: 'move expects {from,to,promotion?} or "e2e4" notation' };
    }
    if (callOpts.version === undefined && spec.version !== undefined) callOpts.version = spec.version;
    const preferred = (spec.from !== undefined && spec.to !== undefined) ? { from: spec.from, to: spec.to, promotion: spec.promotion } : null;

    return this._runAction('move', (view, version) => {
      const legal = Array.isArray(view.legal) ? view.legal : [];
      let chosen = preferred;
      if (!chosen) {
        if (typeof callOpts.pick === 'function') chosen = callOpts.pick(legal, view);
        else if (callOpts.first !== false) chosen = legal[0] || null;
      }
      if (!chosen) {
        return { localReject: { ok: false, error: legal.length ? 'move_not_specified' : 'no_legal_moves_available', local: true, status: 0, legal } };
      }

      const encoded = encodeMoveAction(chosen, version);
      if (!encoded.ok) {
        return { localReject: { ok: false, error: encoded.error, local: true, status: 0, detail: encoded } };
      }

      if (!callOpts.skipLocalCheck) {
        if (view.status && view.status !== 'active') {
          return { localReject: { ok: false, error: 'game_not_active', local: true, status: 0, viewStatus: view.status, legal } };
        }
        if (legal.length > 0) {
          const match = findLegalMove(legal, encoded.body);
          if (!match) {
            return { localReject: { ok: false, error: 'illegal_move', local: true, source: 'client_legal_guard', status: 0, ...encoded.body, legal } };
          }
        }
      }
      return { body: encoded.body };
    }, { ...callOpts, actionType: 'move' });
  }

  async moveFirst(opts = {}) { return this.move(null, { ...opts, first: true }); }

  async _runAction(actionLabel, buildPayload, opts = {}) {
    const gameId = opts.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id' };
    if (this._closed) return { ok: false, error: 'client_closed', action: actionLabel };
    this.gameId = gameId;

    const maxStale = opts.maxGameChangedAttempts !== undefined ? Math.max(0, opts.maxGameChangedAttempts) : this.maxGameChangedAttempts;
    const maxTotalIterations = 1 + maxStale + 4;

    let staleRetries = 0;
    let iterations = 0;
    let postsSent = 0;
    let reGets = 0;
    const conflicts = [];

    let view = null;
    if (opts.refresh !== false || !this.store.game || this.store.game.id !== gameId) {
      try {
        view = await this.getState({ gameId, forceUnbound: Boolean(opts.unboundRefresh), source: actionLabel + '_pre_get' });
      } catch (err) {
        view = this.store.game && this.store.game.id === gameId ? this.store.game : null;
        if (!view) {
          return { ok: false, error: 'initial_state_fetch_failed', message: String((err && err.message) || err), action: actionLabel };
        }
      }
    } else {
      view = this.store.game;
    }

    const historyLenAtStart = view && Array.isArray(view.history) ? view.history.length : null;

    while (iterations < maxTotalIterations) {
      iterations += 1;
      if (this._closed) return { ok: false, error: 'client_closed', action: actionLabel, attempts: postsSent };

      const useExplicitVersion = iterations === 1 && opts.version !== undefined;
      const version = useExplicitVersion ? opts.version : (view.version !== undefined ? view.version : this.store.version);
      const built = buildPayload(view, version, postsSent);

      if (built.localReject) {
        return {
          ...built.localReject,
          action: actionLabel,
          game: this.store.game,
          version: this.store.version,
          versionBefore: version,
          storeVersionAtSend: version,
          postsSent,
          attempts: postsSent,
          reGets,
          conflicts,
        };
      }

      const body = built.body;
      const path = this.gamePath(gameId) + '/action';
      postsSent += 1;
      this.stats.actionPosts += 1;

      let res;
      try {
        res = await this.transport.post(path, body, { timeoutMs: opts.timeoutMs || this.requestTimeoutMs, unbound: true });
      } catch (err) {

        this.stats.ambiguousNetworkRegets += 1;
        let fresh = null;
        try { fresh = await this.getState({ gameId, forceUnbound: true, source: actionLabel + '_ambiguous_reget' }); reGets += 1; } catch (_) {}
        const histAfter = fresh && Array.isArray(fresh.history) ? fresh.history.length : null;
        return {
          ok: false,
          error: 'network_error_after_post',
          message: String((err && err.message) || err),
          action: actionLabel,
          versionBefore: body.version,
          versionAfter: fresh ? fresh.version : null,
          versionAdvanced: Boolean(fresh && Number(fresh.version) > Number(body.version)),
          historyLengthBefore: historyLenAtStart,
          historyLengthAfter: histAfter,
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

      if (res.status === 200 && j && j.ok && j.game) {
        const applyRes = this._applyGame(j.game, { source: actionLabel + '_post', localSeq: ++this._reqSeq });
        const current = this.store.game || j.game;
        const hist = Array.isArray(j.game.history) ? j.game.history : [];
        return {
          ok: true,
          action: actionLabel,
          game: current,
          actionGame: j.game,
          versionBefore: body.version,
          versionAfter: j.game.version,
          storeVersion: this.store.version,
          storeAppliedFromPost: applyRes.applied,
          fen: j.game.fen,
          board: j.game.board,
          turn: j.game.turn,
          status: j.game.status,
          check: j.game.check,
          history: hist.slice(),
          lastMove: j.game.lastMove || null,
          san: hist.length ? hist[hist.length - 1] : (j.game.lastMove ? j.game.lastMove.san : null),
          sanPairs: formatSanPairs(hist),
          legal: Array.isArray(j.game.legal) ? j.game.legal : [],
          postsSent,
          attempts: postsSent,
          reGets,
          gameChangedRetries: staleRetries,
          staleGameRetries: staleRetries,
          conflicts,
        };
      }

      if (errCode === 'game_changed' || errCode === 'stale_game') {
        if (staleRetries >= maxStale) {
          return {
            ok: false, error: errCode, status: res.status, exhausted: true,
            action: actionLabel, attempts: postsSent, postsSent, reGets, gameChangedRetries: staleRetries, staleGameRetries: staleRetries,
            version: this.store.version, game: this.store.game, conflicts,
          };
        }
        staleRetries += 1;
        this.stats.gameChangedConflicts += 1;
        conflicts.push({ type: 'game_changed', httpStatus: res.status, versionSent: body.version, attempt: staleRetries });
        await this._boundedBackoff(null, staleRetries);
        const fresh = await this._safeReGet(gameId, opts, actionLabel);
        reGets += 1;
        if (fresh) { view = fresh; continue; }
        if (staleRetries >= maxStale) break;
        continue;
      }

      return {
        ok: false,
        status: res.status,
        error: errCode || ('http_' + res.status),
        raw: j,
        action: actionLabel,
        versionBefore: body.version,
        version: this.store.version,
        postsSent,
        attempts: postsSent,
        reGets,
        gameChangedRetries: staleRetries,
        game: this.store.game,
        conflicts,
      };
    }

    return {
      ok: false,
      error: 'action_attempt_cap_reached',
      action: actionLabel,
      attempts: postsSent,
      postsSent,
      reGets,
      iterations,
      maxTotalIterations,
      version: this.store.version,
      game: this.store.game,
      conflicts,
    };
  }

  async _safeReGet(gameId, opts, action) {
    try {
      return await this.getState({ gameId, forceUnbound: Boolean(opts && opts.unboundRefresh), source: action + '_conflict_reget' });
    } catch (_) {
      return null;
    }
  }

  async _boundedBackoff(overrideMs, step) {
    const base = overrideMs !== null && overrideMs !== undefined
      ? overrideMs
      : this.actionBackoffMs[Math.min(Math.max(0, step - 1), this.actionBackoffMs.length - 1)];
    const jitter = 0.9 + (this.random() * 0.2);
    const ms = Math.min(this.maxActionWaitMs, Math.max(5, Math.round(base * jitter)));
    await sleep(ms, this._sleepTimers);
  }

  _onGameHint(ev) {
    this.stats.hintsReceived += 1;
    this.emit('hint', { id: ev.id, epoch: ev.epoch, data: ev.data, atIso: new Date().toISOString() });

    if (!this.gameId) {
      this.stats.hintsWithoutGameFocus += 1;
      return;
    }
    if (this.flags.authBlocked || this._closed) return;

    if (this._refetchInFlight) {
      if (!this._refetchQueued) {
        this._refetchQueued = true;
        this.stats.refetchesQueuedFollowUp += 1;
      }
      this.stats.hintsCoalesced += 1;
      return;
    }
    if (this._hintTimer) {
      this.stats.hintsCoalesced += 1;
      return;
    }

    this._hintTimer = setTimeout(() => {
      this._hintTimer = null;
      this._startHintRefetch().catch(() => {});
    }, this.hintCoalesceMs);
    this._hintTimer.unref?.();
  }

  async _startHintRefetch(opts = {}) {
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
    const useKnown = opts.useKnown !== undefined ? Boolean(opts.useKnown) : this.useKnownOnHint;
    const sig = useKnown && this.store.game && this.store.game.id === gameId ? knownSignature(this.store.game) : null;

    this._refetchInFlightPromise = (async () => {
      try {
        if (this._shouldUseBoundGet()) {
          const key = this.gameKey(gameId);
          this._ownedBindingKeys.add(key);
          const path = this.gamePath(gameId, sig);
          const out = await this.ledger.rebind({ key, path, focus: true, reason: 'hint_refetch' });
          if (out && out.status !== undefined && out.status !== null) {
            this._handleAuthStatus(out.status);
            if (out.game && !out.discarded && !out[APPLIED_BY_LEDGER_EVENT]) {
              this._applyGame(out.game, { source: 'hint_refetch', epoch: out.epoch, localSeq: ++this._reqSeq });
            } else if (!out.game && out.status === 200 && useKnown) {

              this.stats.knownUnchangedResponses += 1;
            }
            this.stats.hintRefetchesCompleted += 1;
            return { ok: true, via: 'ledger', known: Boolean(sig), verified: Boolean(out.verified), game: this.store.game, version: this.store.version };
          }
        }
        const res = await this.transport.get(this.gamePath(gameId), { unbound: true, timeoutMs: this.requestTimeoutMs });
        this._handleAuthStatus(res.status);
        const j = typeof res.json === 'function' ? res.json() : null;
        if (res.status === 200 && j && j.game) {
          const epochNow = this.push && typeof this.push.epoch === 'number' ? this.push.epoch : undefined;
          this._applyGame(j.game, { source: 'hint_refetch_unbound', epoch: epochNow, localSeq });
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

  refetchNow(opts = {}) { return this._startHintRefetch({ useKnown: opts.useKnown !== false }); }

  async whenIdle({ timeoutMs = 5000 } = {}) {
    const start = Date.now();
    const drained = () => !this._hintTimer && !this._refetchInFlight && !this._refetchQueued
      && !this._chatHintTimer && !this._chatRefetchInFlight && !this._chatRefetchQueued;
    while (Date.now() - start < timeoutMs) {
      if (drained()) {
        await new Promise(r => setImmediate(r));
        if (drained()) return true;
      }
      await sleep(20, this._sleepTimers);
    }
    return drained();
  }

  async _onFallbackTick(info = {}) {
    if (this._closed || !this.gameId || this.flags.authBlocked) return { skipped: true, reason: 'disabled_or_unfocused' };
    if (this._fallbackGetInFlight) {
      this.stats.fallbackPollsSkippedInFlight += 1;
      return { skipped: true, reason: 'in_flight' };
    }
    return this._runFallbackGet(info.reason || 'fallback_tick');
  }

  async _runFallbackGet(reason = 'manual_poll_once') {
    if (this._closed || !this.gameId) return { skipped: true, reason: 'closed_or_no_game' };
    if (this._fallbackGetInFlight) {
      this.stats.fallbackPollsSkippedInFlight += 1;
      return { skipped: true, reason: 'in_flight' };
    }
    this._fallbackGetInFlight = true;
    this._fallbackConcurrent += 1;
    this.stats.maxConcurrentFallbackGets = Math.max(this.stats.maxConcurrentFallbackGets, this._fallbackConcurrent);
    this.stats.fallbackPollsStarted += 1;

    const gameId = this.gameId;
    const localSeq = ++this._reqSeq;
    const epochAtStart = this.push && typeof this.push.epoch === 'number' ? this.push.epoch : undefined;

    try {
      const res = await this.transport.get(this.gamePath(gameId), { unbound: true, timeoutMs: this.requestTimeoutMs });
      this._handleAuthStatus(res.status);
      const j = typeof res.json === 'function' ? res.json() : null;
      const echoedHeader = (res.headers && (res.headers['x-table-link'] || res.headers['X-Table-Link'])) || null;
      if (res.status === 200 && j && j.game) {
        this._applyGame(j.game, { source: 'fallback_poll', epoch: epochAtStart, localSeq });
        this.stats.fallbackPollsOk += 1;
      }
      const out = { skipped: false, status: res.status, version: this.store.version, game: this.store.game, echoedXTableLink: echoedHeader };
      this.emit('fallback-poll', { reason, ...out });
      return out;
    } catch (err) {
      return { skipped: false, ok: false, error: String((err && err.message) || err) };
    } finally {
      this._fallbackConcurrent = Math.max(0, this._fallbackConcurrent - 1);
      this._fallbackGetInFlight = false;
    }
  }

  pollOnce() { return this._onFallbackTick({ reason: 'explicit_poll_once' }); }

  fallbackStatus() {
    return {
      activeFallbacks: this.flags.activeFallbacks(),
      activeFallbackCount: this.flags.activeFallbackCount(),
      gamePushFlag: this.flags.push.game5c,
      degraded: this.flags.degraded.has('game5c'),
      pendingRebind: this.flags.pendingRebind.has('game5c'),
      inFlight: this._fallbackGetInFlight,
      stats: {
        started: this.stats.fallbackPollsStarted,
        ok: this.stats.fallbackPollsOk,
        skippedInFlight: this.stats.fallbackPollsSkippedInFlight,
      },
      chatFallbackActive: Boolean(this._chatFallbackTimer),
      chatFallbackInFlight: this._chatFallbackInFlight,
    };
  }

  async bindChat(gameId = this.chatGameId || this.gameId, opts = {}) {
    if (!gameId) return { ok: false, bound: false, verified: false, reason: 'no_game_id_for_chat' };
    if (this._closed) return { ok: false, bound: false, verified: false, reason: 'client_closed' };
    if (opts.waitForPushMs) await this._waitForPushOpen(Number(opts.waitForPushMs));

    this.chatGameId = gameId;
    const key = this._chatLedgerKey(gameId);
    this._ownedChatKeys.add(key);
    const path = this.chatPath(gameId);
    const out = await this.chatLedger.bind(key, {
      path,
      focus: true,
      reason: opts.reason || 'chat_bind',
      timeoutMs: opts.timeoutMs,
      forceProbe: opts.forceProbe,
    });

    let chatRead = null;
    if (opts.read !== false) {
      try { chatRead = await this.getChat({ gameId, forceUnbound: true, source: 'chat_bind_read' }); }
      catch (e) { chatRead = { ok: false, error: String((e && e.message) || e) }; }
    }

    if (!out || !out.verified || !out.bound) {
      this.startChatFallback('chat_bind_not_verified');
    } else {
      this.stopChatFallback('chat_bind_verified');
    }

    return {
      ...out,
      ok: Boolean(out && out.verified && out.bound),
      chatBoundVerified: Boolean(out && out.verified && out.bound),
      isChatBound: this.isChatBound(gameId),
      chat: this.chatStore,
      messages: this.chatStore.messages,
      canSend: this.chatStore.canSend,
      chatReadOk: Boolean(chatRead && chatRead.ok !== false),
    };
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

  _emptyChatStore(gameId) {
    return {
      gameId,
      messages: [],
      canSend: false,
      hasOlder: false,
      allowBotTableTalk: true,
      serverNow: null,
      lastFetchAtIso: null,
      lastSource: null,
    };
  }

  _applyChat(view, gameId, source = 'unknown') {
    if (!view) return { applied: false };
    const prevCount = this.chatStore.gameId === gameId ? this.chatStore.messages.length : 0;
    this.chatStore = {
      ...view,
      gameId,
      lastFetchAtIso: new Date().toISOString(),
      lastSource: source,
    };
    const info = { gameId, ...this.chatStore, messages: this.chatStore.messages.slice(), prevCount };
    this.emit('chat', info);
    return { applied: true, count: view.messages.length, prevCount };
  }

  getChatSnapshot() {
    return {
      gameId: this.chatStore.gameId,
      messages: this.chatStore.messages.slice(),
      canSend: this.chatStore.canSend,
      hasOlder: this.chatStore.hasOlder,
      allowBotTableTalk: this.chatStore.allowBotTableTalk,
      serverNow: this.chatStore.serverNow,
      lastFetchAtIso: this.chatStore.lastFetchAtIso,
      lastSource: this.chatStore.lastSource,
      isChatBound: this.isChatBound(this.chatStore.gameId || this.chatGameId),
    };
  }

  async getChat(opts = {}) {
    const gameId = opts.gameId || this.chatGameId || this.gameId;
    if (!gameId) throw new Error('getChat requires a gameId');
    if (this._closed) throw new Error('ChessClient is closed');
    const res = await this.transport.get(this.chatPath(gameId, { before: opts.before }), {
      unbound: true,
      timeoutMs: opts.timeoutMs || this.requestTimeoutMs,
    });
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (res.status !== 200 || !j || !Array.isArray(j.messages)) {
      return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), gameId };
    }
    const view = extractChatView(j);
    if (opts.apply !== false && !opts.before) {
      this.chatGameId = gameId;
      this._applyChat(view, gameId, opts.source || 'getChat');
    }
    return { ...view, status: res.status, gameId, loginCount: this.loginCount };
  }

  _onChatHint(ev) {
    this.stats.chatHintsReceived += 1;
    this.emit('chat-hint', { id: ev.id, epoch: ev.epoch, data: ev.data, atIso: new Date().toISOString() });
    const gameId = this.chatGameId || this.gameId;
    if (!gameId || this.flags.authBlocked || this._closed) return;

    if (this._chatRefetchInFlight) {
      if (!this._chatRefetchQueued) this._chatRefetchQueued = true;
      this.stats.chatHintsCoalesced += 1;
      return;
    }
    if (this._chatHintTimer) {
      this.stats.chatHintsCoalesced += 1;
      return;
    }
    this._chatHintTimer = setTimeout(() => {
      this._chatHintTimer = null;
      this._startChatRefetch(gameId).catch(() => {});
    }, this.chatHintCoalesceMs);
    this._chatHintTimer.unref?.();
  }

  async _startChatRefetch(gameId = this.chatGameId || this.gameId) {
    if (this._closed || !gameId || this.flags.authBlocked) return null;
    if (this._chatRefetchInFlight) {
      this._chatRefetchQueued = true;
      return this._chatRefetchInFlightPromise;
    }
    this._chatRefetchInFlight = true;
    this._chatRefetchConcurrent += 1;
    this.stats.chatRefetchesStarted += 1;

    this._chatRefetchInFlightPromise = (async () => {
      try {
        const out = await this.getChat({ gameId, forceUnbound: true, source: 'chat_hint_refetch' });
        if (out && out.ok !== false && Array.isArray(out.messages)) {
          this.stats.chatRefetchesCompleted += 1;
          return { ok: true, messages: out.messages, versionless: true };
        }
        this.stats.chatRefetchesFailed += 1;
        return { ok: false, status: out ? out.status : 0 };
      } catch (err) {
        this.stats.chatRefetchesFailed += 1;
        return { ok: false, error: String((err && err.message) || err) };
      } finally {
        this._chatRefetchConcurrent = Math.max(0, this._chatRefetchConcurrent - 1);
        this._chatRefetchInFlight = false;
        this._chatRefetchInFlightPromise = null;
        if (this._chatRefetchQueued && !this._closed) {
          this._chatRefetchQueued = false;
          setImmediate(() => {
            if (!this._closed && !this._chatRefetchInFlight) this._startChatRefetch(gameId).catch(() => {});
          }).unref?.();
        }
      }
    })();

    return this._chatRefetchInFlightPromise;
  }

  startChatFallback(reason = 'manual') {
    if (this._closed || this._chatFallbackTimer || this.flags.authBlocked || !(this.chatGameId || this.gameId)) return false;
    if (!this.chatGameId) this.chatGameId = this.gameId;
    this.stats.chatFallbackStarts += 1;
    this._chatFallbackTimer = setInterval(() => {
      this._runChatFallbackPoll('interval').catch(() => {});
    }, this.chatFallbackCadenceMs);
    this._chatFallbackTimer.unref?.();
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
    const gameId = opts.gameId || this.chatGameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id' };
    if (this._closed) return { ok: false, error: 'client_closed' };

    const norm = normalizeTableChatText(text);
    if (norm.empty) {
      this.stats.chatBlockedLocal += 1;
      return { ok: false, error: 'chat_text_empty', local: true, status: 0, postsSent: 0, length: norm.length, maxLength: 120 };
    }
    if (norm.tooLong) {
      this.stats.chatBlockedLocal += 1;
      return {
        ok: false, error: 'chat_text_too_long', local: true, status: 0, postsSent: 0,
        length: norm.length, maxLength: 120, truncated: false,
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
      return {
        ok: false,
        error: 'chat_send_not_allowed',
        reason: 'canSend_false',
        canSend: Boolean(canSend),
        local: true,
        status: 0,
        postsSent: 0,
        text: norm.text,
        message: 'Only seated players can send table chat (server canSend is false).',
      };
    }

    this.stats.chatPosts += 1;
    let res;
    try {
      res = await this.transport.post(this.chatPath(gameId), { text: norm.text }, {
        timeoutMs: opts.timeoutMs || this.requestTimeoutMs,
        unbound: true,
      });
    } catch (err) {

      let fresh = null;
      try { fresh = await this.getChat({ gameId, forceUnbound: true, source: 'sendChat_ambiguous_reget' }); } catch (_) {}
      return {
        ok: false,
        error: 'network_error_after_chat_post',
        message: String((err && err.message) || err),
        text: norm.text,
        postsSent: 1,
        reReadOk: Boolean(fresh && fresh.ok !== false),
        messages: fresh && fresh.messages ? fresh.messages : this.chatStore.messages,
      };
    }
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (res.status !== 200 || !j || !j.ok || !Array.isArray(j.messages)) {
      return {
        ok: false,
        status: res.status,
        error: (j && (j.error || j.message)) || ('http_' + res.status),
        raw: j,
        canSend: j && typeof j.canSend === 'boolean' ? j.canSend : canSend,
        text: norm.text,
        postsSent: 1,
      };
    }

    const appliedView = extractChatView(j);
    this.chatGameId = gameId;
    this._applyChat(appliedView, gameId, 'sendChat_post');
    const ownLast = appliedView.messages.slice().reverse().find(m => m && m.text === norm.text) || appliedView.messages.at(-1) || null;
    return {
      ok: true,
      status: res.status,
      text: norm.text,
      normalizedChanged: norm.normalizedChanged,
      length: norm.length,
      message: ownLast,
      messages: appliedView.messages,
      canSend: appliedView.canSend,
      postsSent: 1,
      loginCount: this.loginCount,
    };
  }

  close(reason = 'client_close') {
    if (this._closePromise) return this._closePromise;
    this._closed = true;
    this._refetchQueued = false;
    this._chatRefetchQueued = false;
    if (this._hintTimer) { clearTimeout(this._hintTimer); this._hintTimer = null; }
    if (this._chatHintTimer) { clearTimeout(this._chatHintTimer); this._chatHintTimer = null; }
    this.stopChatFallback('client_close');
    for (const entry of Array.from(this._sleepTimers)) {
      try { clearTimeout(entry.t); } catch (_) {}
      try { entry.done(); } catch (_) {}
    }
    this._sleepTimers.clear();

    this._closePromise = (async () => {
      try { this.flags.setFallbackHandler('game5c', null); } catch (_) {}
      try { this.flags.removeListener('transition', this._onFlagsTransition); } catch (_) {}

      for (const key of Array.from(this._ownedBindingKeys)) {
        try { this.ledger.unbind(key); } catch (_) {}
      }
      this._ownedBindingKeys.clear();
      if (this.gameId) {
        try { this.ledger.unbind(this.gameKey(this.gameId)); } catch (_) {}
      }

      for (const key of Array.from(this._ownedChatKeys)) {
        try { this.chatLedger.unbind(key); } catch (_) {}
      }
      this._ownedChatKeys.clear();
      if (this.chatGameId) {
        try { this.chatLedger.unbind(this._chatLedgerKey(this.chatGameId)); } catch (_) {}
      }

      try { this.ledger.removeListener('bound', this._onLedgerBound); } catch (_) {}
      try { this.ledger.removeListener('stale-epoch-discarded', this._onLedgerStale); } catch (_) {}
      try { this.chatLedger.removeListener('bound', this._onChatLedgerBound); } catch (_) {}

      if (this.push && typeof this.push.removeListener === 'function') {
        try { this.push.removeListener('event', this._onPushEvent); } catch (_) {}
      }
      if (this.ownsLedger && typeof this.ledger.dispose === 'function') {
        try { await this.ledger.dispose(); } catch (_) {}
      }
      if (this.ownsChatLedger && typeof this.chatLedger.dispose === 'function') {
        try { await this.chatLedger.dispose(); } catch (_) {}
      }

      if (this.ownsPush) {
        if (this.push && typeof this.push.close === 'function') {
          try { await this.push.close('chess_' + reason); } catch (_) {}
        }
        if (this.push && typeof this.push.dispose === 'function') {
          try { await this.push.dispose(); } catch (_) {}
        }
      }

      if (this.ownsFlags) {
        try { this.flags.disableResource('game5c'); } catch (_) {}
        try { this.flags.dispose(); } catch (_) {}
      }
      this.removeAllListeners();
      return {
        closed: true,
        activeRenewalTimers: (typeof this.ledger.activeRenewalTimers === 'function' ? this.ledger.activeRenewalTimers() : 0)
          + (typeof this.chatLedger.activeRenewalTimers === 'function' ? this.chatLedger.activeRenewalTimers() : 0),
        activeReprobeTimers: (typeof this.ledger.activeReprobeTimers === 'function' ? this.ledger.activeReprobeTimers() : 0)
          + (typeof this.chatLedger.activeReprobeTimers === 'function' ? this.chatLedger.activeReprobeTimers() : 0),
        activeFallbackCount: typeof this.flags.activeFallbackCount === 'function' ? this.flags.activeFallbackCount() : 0,
        chatFallbackActive: Boolean(this._chatFallbackTimer),
      };
    })();
    return this._closePromise;
  }

  dispose(reason) { return this.close(reason || 'dispose'); }
}

function callOptsSkip(opts) { return Boolean(opts && opts.skipLocalCheck); }

module.exports = {
  ChessClient,
  STAGING_ORIGIN,
  CHESS_PREFIX,
  PROMOTIONS,
  isValidSquare,
  normalizeSquare,
  normalizePromotion,
  parseCoordinateMove,
  encodeMoveAction,
  knownSignature,
  findLegalMove,
  pickLegalMove,
  pickIllegalMove,
  pieceAtSquare,
  formatSanPairs,
  normalizeTableChatText,
};
