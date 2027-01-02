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
const REQUEST_ID_RE = /^[a-zA-Z0-9_-]{16,100}$/;
const APPLIED_BY_LEDGER_EVENT = Symbol('bgClientAppliedByLedgerBoundEvent');

function makeRequestId() {
  return 'ttybg_' + crypto.randomBytes(12).toString('hex');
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

function isUuid(v) {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

function checkerCount(g, seat) {
  if (!g || !Array.isArray(g.board)) return null;
  const z = seat === 0 ? 1 : -1;
  const onBoard = g.board.reduce((acc, n) => acc + (n * z > 0 ? Math.abs(n) : 0), 0);
  return onBoard + ((g.bar && g.bar[seat]) || 0) + ((g.off && g.off[seat]) || 0);
}

function reviewActiveMs(g, nowMs = Date.now()) {
  if (!g || !g.rollReview) return 0;
  const until = Number(g.rollReview.until);
  return Number.isFinite(until) && until > nowMs ? until - nowMs : 0;
}

class BackgammonClient extends EventEmitter {
  constructor({
    baseUrl = STAGING_ORIGIN,
    cookieFile = null,
    core = null,
    transport = null,
    session = null,
    flags = null,
    push = null,
    ledger = null,
    fallbackCadenceMs = 2800,
    leaseMs = 70000,
    renewIntervalMs = 25000,
    reprobeBackoffMs = [1000, 3000, 8000, 15000],
    hintCoalesceMs = 160,
    actionBackoffMs = [200, 500, 1200, 2500],
    maxStaleGameAttempts = 3,
    maxViewingRollAttempts = 4,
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
      throw new Error(`BackgammonClient origin policy: ${origin} not allowed (staging, loopback, or https + allowLive:true)`);
    }
    this.baseUrl = origin;
    this.allowLive = liveAllowed;
    this.random = random;

    this.ownsCore = false;
    this.ownsFlags = false;
    this.ownsPush = false;
    this.ownsLedger = false;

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
      if (!cookieFile) throw new Error('BackgammonClient requires an explicit cookieFile path (0600 jar) when constructing Transport');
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
        throw new Error(`BackgammonClient transport guard: transport baseUrl ${tOrigin} != client origin ${this.baseUrl}`);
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

    this.hintCoalesceMs = Math.max(0, Number(hintCoalesceMs) || 0);
    this.actionBackoffMs = Array.isArray(actionBackoffMs) && actionBackoffMs.length ? actionBackoffMs.slice() : [200, 500, 1200];
    this.maxStaleGameAttempts = Math.max(0, Number(maxStaleGameAttempts));
    this.maxViewingRollAttempts = Math.max(0, Number(maxViewingRollAttempts));
    this.maxActionWaitMs = Math.max(50, Number(maxActionWaitMs) || 2500);
    this.requestTimeoutMs = requestTimeoutMs;

    this.gameId = null;
    this.store = {
      gameId: null,
      game: null,
      version: -1,
      lastAppliedLocalSeq: 0,
      lastAppliedAtIso: null,
      lastAppliedSource: null,
    };
    this._reqSeq = 0;
    this._hintTimer = null;
    this._refetchInFlight = false;
    this._refetchInFlightPromise = null;
    this._refetchQueued = false;
    this._refetchConcurrent = 0;
    this._fallbackGetInFlight = false;
    this._fallbackGetCount = 0;
    this._ownedBindingKeys = new Set();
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
      staleGameConflicts: 0,
      viewingRollConflicts: 0,
      ambiguousNetworkRegets: 0,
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
      });
    };
    this._onLedgerStale = (info) => this.emit('stale-epoch-discarded', info);
    this.ledger.on('bound', this._onLedgerBound);
    this.ledger.on('stale-epoch-discarded', this._onLedgerStale);

    this._onPushEvent = (ev) => {
      if (this._closed || !ev) return;
      if (ev.event !== 'gameHint5c') return;
      if (ev.epoch !== undefined && this.push && this.push.epoch !== undefined && ev.epoch !== this.push.epoch) {
        this.stats.hintsDroppedStaleEpoch += 1;
        return;
      }
      this._onGameHint(ev);
    };
    if (this.push && typeof this.push.on === 'function') this.push.on('event', this._onPushEvent);

    this._onPushGroup = (g) => {
      if (this._closed || !this.gameId) return;
      if (g && typeof g.epoch === 'number' && this.push && g.epoch !== this.push.epoch) return;
      this.emit('push-group', { epoch: this.push ? this.push.epoch : null, gameId: this.gameId });
    };
    if (this.push && typeof this.push.on === 'function') this.push.on('group', this._onPushGroup);
  }

  get loginCount() {
    return this.transport && this.transport.stats ? this.transport.stats.loginCount : 0;
  }

  async checkSession(opts = {}) { return this.restore(opts); }

  async restore(opts = {}) {
    if (!this.session) throw new Error('No SessionManager attached to this BackgammonClient');
    const r = await this.session.restore(opts);
    if (r && r.status === 'needsAuth') this.flags.setAuthBlocked(true);
    else if (r && r.ok) this.flags.setAuthBlocked(false);
    return { ...r, loginCount: this.loginCount };
  }

  async login(username, password, opts = {}) {
    if (!this.session) throw new Error('No SessionManager attached to this BackgammonClient');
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
    if (this._closed) throw new Error('BackgammonClient is closed');
    if (this.push.flags && this.push.flags !== this.flags && this.ownsPush) {

    }
    const r = await this.push.connect();
    if (waitReady && typeof this.push.waitForReady === 'function') {
      try {
        await this.push.waitForReady({ timeoutMs });
      } catch (err) {
        if (err && err.code === 'push_disabled') {
          return { ok: true, state: this.push.state, pushDisabled: true, fallbackActive: this.flags.activeFallbackCount(), epoch: this.push.epoch, token5: this.push.token5 || null };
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
      result: r || null,
    };
  }

  gamePath(gameId = this.gameId) {
    if (!gameId || typeof gameId !== 'string') throw new Error('gameId required');
    return '/api/369tables/backgammon/' + gameId;
  }

  gameKey(gameId = this.gameId) {
    return 'backgammon:' + gameId;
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

  bindingStatus() {
    const entry = this.gameId ? this.ledger.getEntry(this.gameKey(this.gameId)) : null;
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
    this.gameId = gameId;
    const key = this.gameKey(gameId);
    this._ownedBindingKeys.add(key);
    const path = this.gamePath(gameId);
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

  getSnapshot() {
    return {
      gameId: this.gameId,
      game: this.store.game,
      version: this.store.version,
      lastAppliedSource: this.store.lastAppliedSource,
      lastAppliedAtIso: this.store.lastAppliedAtIso,
      isBound: this.isBound(),
    };
  }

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
    const prevGame = this.store.game;
    this.store.game = game;
    this.store.version = v;
    this.store.gameId = game.id || this.gameId || this.store.gameId;
    if (this.store.gameId && !this.gameId) this.gameId = this.store.gameId;
    this.store.lastAppliedLocalSeq = localSeq !== undefined ? localSeq : ++this._reqSeq;
    this.store.lastAppliedAtIso = new Date().toISOString();
    this.store.lastAppliedSource = source;

    this.stats.appliedCount += 1;
    this.stats.appliedBySource[source] = (this.stats.appliedBySource[source] || 0) + 1;
    if (prevVersion === -1 || v > prevVersion) {
      this.stats.versionAdvancesBySource[source] = (this.stats.versionAdvancesBySource[source] || 0) + 1;
    }

    const info = { game, version: v, prevVersion, versionChanged: v !== prevVersion, source, gameId: this.gameId };
    this.emit('state', info);
    if (prevVersion === -1 || v > prevVersion) this.emit('state-changed', info);
    if (prevVersion !== -1 && prevGame && prevGame.turn !== game.turn) this.emit('turn', { turn: game.turn, prevTurn: prevGame.turn, game, version: v });
    return { applied: true, version: v, prevVersion, versionChanged: v !== prevVersion };
  }

  async getState(opts = {}) {
    const gameId = opts.gameId || this.gameId;
    if (!gameId) throw new Error('getState requires a gameId (bind/create a game first)');
    if (this._closed) throw new Error('BackgammonClient is closed');
    this.gameId = gameId;
    this.store.gameId = this.store.gameId || gameId;
    const localSeq = ++this._reqSeq;
    const epochAtStart = this.push && typeof this.push.epoch === 'number' ? this.push.epoch : undefined;
    const source = opts.source || (opts.forceUnbound || opts.unbound ? 'getState_unbound' : 'getState');

    if (!opts.forceUnbound && !opts.unbound && this._shouldUseBoundGet()) {
      const key = this.gameKey(gameId);
      this._ownedBindingKeys.add(key);
      const path = this.gamePath(gameId);
      const out = opts.focus === false
        ? await this.ledger.bind(key, { path, focus: false, reason: opts.reason || 'get_state' })
        : await this.ledger.rebind({ key, path, focus: true, reason: opts.reason || 'get_state' });
      if (out && out.status !== undefined && out.status !== null) {
        this._handleAuthStatus(out.status);
        if (out.game && !out.discarded && !out[APPLIED_BY_LEDGER_EVENT]) {

          this._applyGame(out.game, { source, epoch: opts.focus === false ? undefined : out.epoch, localSeq });
          return this.store.game;
        }
        if (out.discarded && out.reason === 'stale_epoch') return this.store.game;
        if (out.status === 200 && out.game === undefined) return this.store.game;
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
    this._applyGame(j.game, { source, epoch: epochAtStart, localSeq });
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

  _handleAuthStatus(status) {
    if (status === 401 || status === 403) {
      this.flags.setAuthBlocked(true);
      if (this.session && typeof this.session.markNeedsAuth === 'function') {
        try { this.session.markNeedsAuth(status, 'http_' + status); } catch (_) {}
      }
      this.emit('needsAuth', { httpStatus: status });
    }
  }

  async createPracticeVsBot(opts = {}) {
    return this._createInternal({ ...opts, mode: 'practice', bot: true, freePlay: true, lockZeroBuyIn: true }, 'createPracticeVsBot');
  }

  async create(opts = {}) {
    return this._createInternal({ ...opts }, 'create');
  }

  async createPractice(opts = {}) {
    return this._createInternal({ ...opts, mode: 'practice', bot: opts.bot === true, freePlay: true }, 'createPractice');
  }

  async _createInternal(opts = {}, callerLabel = 'create') {
    if (this._closed) return { ok: false, error: 'client_closed' };
    const built = buildBackgammonCreateBody(opts, makeRequestId(), callerLabel);
    if (!built.ok) return { ...built, local: true, status: 0 };
    const { body, requestId } = built;

    let res;
    try {
      res = await this.transport.post('/api/369tables/backgammon', body, { timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    } catch (err) {

      return { ok: false, error: 'network_error_on_create', message: String((err && err.message) || err), requestId, retryableWithSameRequestId: true };
    }
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (res.status !== 200 || !j || !j.ok || !j.game) {
      return { ok: false, status: res.status, error: (j && j.error) || 'create_failed', message: (j && j.message) || null, body: (j && j.message) || null, raw: j || null, requestId };
    }

    const game = j.game;
    if (this.gameId !== game.id) this._resetStoreForNewGame(game.id);
    this.gameId = game.id;
    this.store.gameId = game.id;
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
      gameId: game.id,
      requestId,
      bodySent: body,
      game: this.store.game,
      createdGame: game,
      buyIn: game.buyIn,
      mode: game.mode,
      freePlay: game.freePlay,
      cubeRules: game.cubeRules || null,
      bind: bindOut,
      boundVerified: Boolean(bindOut && bindOut.verified),
    };
  }

  async join(gameIdOrOpts = null, maybeOpts = {}) {
    const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? { ...gameIdOrOpts } : { ...(maybeOpts || {}) };
    const gameId = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || opts.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, status: 0 };
    if (this._closed) return { ok: false, error: 'client_closed', local: true, status: 0 };
    if (this.store.gameId !== gameId) this._resetStoreForNewGame(gameId);
    this.gameId = gameId;
    this.store.gameId = gameId;

    const r = await this._runAction('join', (view, version) => {
      if (!view || view.id !== gameId) {
        return { localReject: { ok: false, error: 'join_state_fetch_failed', local: true, status: 0 } };
      }
      const body = {
        version,
        confirmBuyIn: opts.confirmBuyIn !== undefined ? opts.confirmBuyIn : (view.freePlay ? 0 : view.buyIn),
        confirmCrapsStake: opts.confirmCrapsStake !== undefined
          ? opts.confirmCrapsStake
          : (view.craps && Number.isInteger(view.craps.stake) ? view.craps.stake : 0),
      };

      if (opts.confirmCube !== undefined) {
        body.confirmCube = opts.confirmCube === null ? null : JSON.parse(JSON.stringify(opts.confirmCube));
      } else if (view.cubeRules !== undefined && view.cubeRules !== null) {
        body.confirmCube = JSON.parse(JSON.stringify(view.cubeRules));
      }
      return { body };
    }, opts);

    let refreshedAfter409 = false;
    if (!r.ok && r.status === 409) {
      try { await this.getState({ gameId, forceUnbound: true, source: 'join_409_refresh' }); refreshedAfter409 = true; } catch (_) {}
    }
    const game = refreshedAfter409 ? (this.store.game || r.game) : (r.game || this.store.game);
    return { ...r, game, refreshedAfter409, cubeRules: (game && game.cubeRules) || null };
  }

  async resign(opts = {}) {
    const r = await this._runAction('resign', (view, version) => ({ body: { version } }), opts);
    if (!r.ok && r.status === 409) { try { await this.getState({ gameId: opts.gameId || this.gameId, forceUnbound: true }); } catch (_) {} }
    return { ...r, game: this.store.game || r.game };
  }

  async cancel(opts = {}) {
    const r = await this._runAction('cancel', (view, version) => ({ body: { version } }), opts);
    if (!r.ok && r.status === 409) { try { await this.getState({ gameId: opts.gameId || this.gameId, forceUnbound: true }); } catch (_) {} }
    return { ...r, game: this.store.game || r.game };
  }

  _resetStoreForNewGame(gameId) {
    this.store = {
      gameId,
      game: null,
      version: -1,
      lastAppliedLocalSeq: 0,
      lastAppliedAtIso: null,
      lastAppliedSource: null,
    };
  }

  async roll(opts = {}) {
    return this._runAction('roll', (view, version, attempt) => {
      if (!opts.force && reviewActiveMs(view, Date.now()) > 0) {
        return { skipPost: true, conflict: 'viewing_roll', retryAfterMs: reviewActiveMs(view, Date.now()) };
      }
      const body = { version };
      if (opts.extraBody && typeof opts.extraBody === 'object') Object.assign(body, opts.extraBody);
      return { body };
    }, opts);
  }

  async move(moveSpec = {}, opts = {}) {
    const spec = (moveSpec && typeof moveSpec === 'object') ? moveSpec : {};
    const callOpts = { ...(opts || {}) };
    if (callOpts.version === undefined && spec.version !== undefined) callOpts.version = spec.version;
    if (moveSpec !== null && moveSpec !== undefined && typeof moveSpec !== 'object') {
      return { ok: false, error: 'invalid_move_argument', message: 'move expects { from, to, die } (or a legal entry object)' };
    }

    return this._runAction('move', (view, version, attempt) => {
      if (reviewActiveMs(view, Date.now()) > 0 && !callOpts.force) {
        return { skipPost: true, conflict: 'viewing_roll', retryAfterMs: reviewActiveMs(view, Date.now()) };
      }
      const legal = Array.isArray(view.legal) ? view.legal : [];
      let from = spec.from, to = spec.to, die = spec.die;

      if ((from === undefined || to === undefined || die === undefined)) {
        if (typeof callOpts.pick === 'function') {
          const picked = callOpts.pick(legal, view);
          if (picked) { from = picked.from; to = picked.to; die = picked.die; }
        } else if (spec.from === undefined && spec.to === undefined && spec.die === undefined && callOpts.first !== false) {
          const first = legal[0];
          if (first) { from = first.from; to = first.to; die = first.die; }
        }
      }

      if (from === undefined || to === undefined || die === undefined) {
        return { localReject: { ok: false, error: legal.length ? 'move_not_specified' : 'no_legal_moves_available', local: true, status: 0, legal } };
      }

      if (!callOpts.skipLocalCheck && legal.length > 0) {
        const match = legal.find(m => m.from === from && m.to === to && m.die === die);
        if (!match) {
          return { localReject: { ok: false, error: 'illegal_move', local: true, source: 'client_legal_guard', status: 0, from, to, die, legal } };
        }
      }
      return { body: { from, to, die, version } };
    }, callOpts);
  }

  async moveFirst(opts = {}) {
    return this.move(null, { ...opts, first: true });
  }

  _cubeAction(action, opts = {}) {
    const callOpts = { ...(opts || {}) };
    const requestId = callOpts.requestId || makeRequestId();
    if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
      return Promise.resolve({ ok: false, error: 'invalid_request_id', message: 'requestId must match /^[a-zA-Z0-9_-]{16,100}$/', local: true, status: 0 });
    }
    delete callOpts.requestId;
    return this._runAction(action, (view, version) => {
      if (action === 'double' && view && view.cubeRules && (callOpts.quote === undefined || callOpts.quote === null || callOpts.quote === '')) {
        return {
          localReject: {
            ok: false,
            error: 'quote_required',
            message: 'Cube game double requires explicit quote: cubePreview.key confirmed by the user (no auto-confirm).',
            local: true,
            status: 0,
            preview: cubePreviewInfo(view),
          },
        };
      }
      const body = { version, requestId };
      if (callOpts.extraBody && typeof callOpts.extraBody === 'object') Object.assign(body, callOpts.extraBody);
      body.version = version;
      body.requestId = requestId;
      if (callOpts.quote !== undefined) body.quote = callOpts.quote;
      return { body };
    }, callOpts).then(async (r) => {
      let refreshedAfter409 = false;
      if (!r.ok && (r.status === 409 || (r.status === undefined && CUBE_409_REFRESH_ERRORS.has(r.error)))) {
        try {
          await this.getState({ gameId: r.game && r.game.id ? r.game.id : (callOpts.gameId || this.gameId), forceUnbound: true, source: action + '_cube_409_refresh' });
          refreshedAfter409 = true;
        } catch (_) {}
      }
      const game = refreshedAfter409 ? (this.store.game || r.game) : (r.game || (this.store && this.store.game));
      return {
        ...r,
        game,
        refreshedAfter409,
        requestId,
        cube: cubeState(game),
      };
    });
  }

  async double(opts = {}) {
    return this._cubeAction('double', opts);
  }

  async acceptDouble(opts = {}) {
    return this._cubeAction('accept', opts);
  }

  async declineDouble(opts = {}) {
    return this._cubeAction('decline', opts);
  }

  async cubeRespond(action, opts = {}) {
    if (action !== 'accept' && action !== 'decline') {
      return { ok: false, error: 'invalid_cube_action', message: "action must be 'accept' or 'decline' (server route names)", local: true, status: 0 };
    }
    return this._cubeAction(action, opts);
  }

  async _runAction(action, buildPayload, opts = {}) {
    const gameId = opts.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id' };
    if (this._closed) return { ok: false, error: 'client_closed' };
    this.gameId = gameId;

    const maxStale = opts.maxStaleGameAttempts !== undefined ? Math.max(0, opts.maxStaleGameAttempts) : this.maxStaleGameAttempts;
    const maxViewing = opts.maxViewingRollAttempts !== undefined ? Math.max(0, opts.maxViewingRollAttempts) : this.maxViewingRollAttempts;
    const maxTotalIterations = 1 + maxStale + maxViewing + 4;

    let staleRetries = 0;
    let viewingRetries = 0;
    let iterations = 0;
    let postsSent = 0;
    let reGets = 0;
    const conflicts = [];

    let view = null;
    if (opts.refresh !== false || !this.store.game || this.store.game.id !== gameId) {
      try {
        view = await this.getState({ gameId, forceUnbound: Boolean(opts.unboundRefresh), source: action + '_pre_get' });
      } catch (err) {
        view = this.store.game;
        if (!view) return { ok: false, error: 'initial_state_fetch_failed', message: String((err && err.message) || err), action };
      }
    } else {
      view = this.store.game;
    }

    while (iterations < maxTotalIterations) {
      iterations += 1;
      if (this._closed) return { ok: false, error: 'client_closed', action, attempts: postsSent };

      const useExplicitVersion = iterations === 1 && opts.version !== undefined;
      const version = useExplicitVersion ? opts.version : view.version;
      const built = buildPayload(view, version, postsSent);

      if (built.localReject) {
        return {
          ...built.localReject,
          action,
          game: this.store.game,
          version: this.store.game ? this.store.game.version : view.version,
          storeVersionAtSend: version,
          postsSent,
          attempts: postsSent,
          reGets,
          conflicts,
        };
      }

      if (built.skipPost) {
        if (built.conflict === 'viewing_roll') {
          if (viewingRetries >= maxViewing) {
            return {
              ok: false, error: 'viewing_roll', exhausted: true, source: 'pre_post_review_guard',
              action, attempts: postsSent, postsSent, reGets, viewingRollRetries: viewingRetries, staleGameRetries: staleRetries,
              version: view.version, game: this.store.game, conflicts,
            };
          }
          viewingRetries += 1;
          this.stats.viewingRollConflicts += 1;
          conflicts.push({ type: 'viewing_roll', source: 'pre_post_review_guard', version: view.version, attempt: viewingRetries });
          await this._boundedBackoff(built.retryAfterMs, viewingRetries);
          const fresh = await this._safeReGet(gameId, opts, action);
          reGets += 1;
          if (!fresh) return { ok: false, error: 'reget_failed_during_viewing_roll', action, attempts: postsSent, postsSent, reGets, version: view.version };
          view = fresh;
          continue;
        }
      }

      const body = built.body;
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

      if (res.status === 200 && j && j.ok && j.game) {
        const applyRes = this._applyGame(j.game, { source: action + '_post', localSeq: ++this._reqSeq });
        const current = this.store.game || j.game;
        return {
          ok: true,
          action,
          game: current,
          actionGame: j.game,
          versionBefore: body.version,
          versionAfter: j.game.version,
          storeVersion: this.store.version,
          storeAppliedFromPost: applyRes.applied,
          dice: j.game.dice,
          legal: Array.isArray(j.game.legal) ? j.game.legal : [],
          lastMove: j.game.lastMove || null,
          postsSent,
          attempts: postsSent,
          reGets,
          staleGameRetries: staleRetries,
          viewingRollRetries: viewingRetries,
          conflicts,
        };
      }

      if (errCode === 'viewing_roll') {
        if (viewingRetries >= maxViewing) {
          return {
            ok: false, error: 'viewing_roll', status: res.status, exhausted: true,
            action, attempts: postsSent, postsSent, reGets, viewingRollRetries: viewingRetries, staleGameRetries: staleRetries,
            version: this.store.version, game: this.store.game, conflicts,
          };
        }
        viewingRetries += 1;
        this.stats.viewingRollConflicts += 1;
        conflicts.push({ type: 'viewing_roll', httpStatus: res.status, version: body.version, attempt: viewingRetries });
        await this._boundedBackoff(this._viewingDelayFromBody(j, viewingRetries), viewingRetries);
        const fresh = await this._safeReGet(gameId, opts, action);
        reGets += 1;
        if (fresh) { view = fresh; continue; }

        if (viewingRetries >= maxViewing) break;
        continue;
      }

      if (errCode === 'stale_game' || errCode === 'game_changed') {
        if (staleRetries >= maxStale) {
          return {
            ok: false, error: errCode, status: res.status, exhausted: true,
            action, attempts: postsSent, postsSent, reGets, staleGameRetries: staleRetries, viewingRollRetries: viewingRetries,
            version: this.store.version, game: this.store.game, conflicts,
          };
        }
        staleRetries += 1;
        this.stats.staleGameConflicts += 1;
        conflicts.push({ type: 'stale_game', httpStatus: res.status, versionSent: body.version, attempt: staleRetries });
        await this._boundedBackoff(null, staleRetries);
        const fresh = await this._safeReGet(gameId, opts, action);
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
        action,
        versionBefore: body.version,
        version: this.store.version,
        postsSent,
        attempts: postsSent,
        reGets,
        staleGameRetries: staleRetries,
        viewingRollRetries: viewingRetries,
        game: this.store.game,
        conflicts,
      };
    }

    return {
      ok: false,
      error: 'action_attempt_cap_reached',
      action,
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

  _viewingDelayFromBody(j, step) {
    const now = Date.now();
    let delay = null;
    if (j && j.until !== undefined) {
      const until = Number(j.until);
      if (Number.isFinite(until) && until > now) delay = until - now + 25;
    }
    if (delay === null && j && j.rollReview && j.rollReview.until !== undefined) {
      const until = Number(j.rollReview.until);
      if (Number.isFinite(until) && until > now) delay = until - now + 25;
    }
    if (delay === null) return null;
    return Math.min(this.maxActionWaitMs, Math.max(25, delay));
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
          const key = this.gameKey(gameId);
          this._ownedBindingKeys.add(key);
          const path = this.gamePath(gameId);
          const out = await this.ledger.rebind({ key, path, focus: true, reason: 'hint_refetch' });
          if (out && out.status !== undefined && out.status !== null) {
            this._handleAuthStatus(out.status);
            if (out.game && !out.discarded && !out[APPLIED_BY_LEDGER_EVENT]) {
              this._applyGame(out.game, { source: 'hint_refetch', epoch: out.epoch, localSeq: ++this._reqSeq });
            }
            this.stats.hintRefetchesCompleted += 1;
            return { ok: true, via: 'ledger', verified: Boolean(out.verified), game: this.store.game, version: this.store.version };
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

  async whenIdle({ timeoutMs = 5000 } = {}) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (!this._hintTimer && !this._refetchInFlight && !this._refetchQueued) {

        await new Promise(r => setImmediate(r));
        if (!this._hintTimer && !this._refetchInFlight && !this._refetchQueued) return true;
      }
      await sleep(20, this._sleepTimers);
    }
    return !this._hintTimer && !this._refetchInFlight && !this._refetchQueued;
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
    this._fallbackGetCount += 1;
    this.stats.maxConcurrentFallbackGets = Math.max(this.stats.maxConcurrentFallbackGets, this._fallbackGetCount);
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
      this._fallbackGetCount = Math.max(0, this._fallbackGetCount - 1);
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
        maxConcurrentGets: this.stats.maxConcurrentFallbackGets,
      },
    };
  }

  close(reason = 'client_close') {
    if (this._closePromise) return this._closePromise;
    this._closed = true;
    this._refetchQueued = false;
    if (this._hintTimer) { clearTimeout(this._hintTimer); this._hintTimer = null; }
    for (const entry of Array.from(this._sleepTimers)) {
      try { clearTimeout(entry.t); } catch (_) {}
      try { entry.done(); } catch (_) {}
    }
    this._sleepTimers.clear();

    this._closePromise = (async () => {

      try { this.flags.setFallbackHandler('game5c', null); } catch (_) {}
      for (const key of Array.from(this._ownedBindingKeys)) {
        try { this.ledger.unbind(key); } catch (_) {}
      }
      this._ownedBindingKeys.clear();
      if (this.gameId) {
        try { this.ledger.unbind(this.gameKey(this.gameId)); } catch (_) {}
      }
      try { this.ledger.removeListener('bound', this._onLedgerBound); } catch (_) {}
      try { this.ledger.removeListener('stale-epoch-discarded', this._onLedgerStale); } catch (_) {}
      if (this.push && typeof this.push.removeListener === 'function') {
        try { this.push.removeListener('event', this._onPushEvent); } catch (_) {}
        try { this.push.removeListener('group', this._onPushGroup); } catch (_) {}
      }
      if (this.ownsLedger && typeof this.ledger.dispose === 'function') {
        try { await this.ledger.dispose(); } catch (_) {}
      }

      if (this.push && typeof this.push.close === 'function') {
        try { await this.push.close('backgammon_' + reason); } catch (_) {}
      }
      if (this.ownsPush && typeof this.push.dispose === 'function') {
        try { await this.push.dispose(); } catch (_) {}
      }

      try { this.flags.disableResource('game5c'); } catch (_) {}
      if (this.ownsFlags) {
        try { this.flags.dispose(); } catch (_) {}
      }
      this.removeAllListeners();
      return {
        closed: true,
        activeRenewalTimers: typeof this.ledger.activeRenewalTimers === 'function' ? this.ledger.activeRenewalTimers() : 0,
        activeReprobeTimers: typeof this.ledger.activeReprobeTimers === 'function' ? this.ledger.activeReprobeTimers() : 0,
        activeFallbackCount: typeof this.flags.activeFallbackCount === 'function' ? this.flags.activeFallbackCount() : 0,
      };
    })();
    return this._closePromise;
  }

  dispose(reason) { return this.close(reason || 'dispose'); }
}

const DEFAULT_PRACTICE_CUBE_RULES = Object.freeze({
  limit: 4,
  first: 'both',
  funds: 'partial',
  timeout: 'cancel',
  seconds: 30,
  pause: 60,
  minimum: 1,
  unit: 'chips',
});

function defaultPracticeCubeRules() {
  return { ...DEFAULT_PRACTICE_CUBE_RULES };
}

const PRACTICE_PLAYABLE_CUBE_RULES = Object.freeze({
  limit: 4,
  first: 'opening',
  funds: 'partial',
  timeout: 'cancel',
  seconds: 30,
  pause: 60,
  minimum: 1,
  unit: 'chips',
});

function defaultPracticePlayableCubeRules() {
  return { ...PRACTICE_PLAYABLE_CUBE_RULES };
}

const CUBE_409_REFRESH_ERRORS = new Set([
  'stale_game', 'review_cube_quote', 'cannot_double', 'no_double_offer', 'cube_offer_expired', 'turn_timer_expired',
]);

function isPlainObj(v) { return Boolean(v) && typeof v === 'object' && !Array.isArray(v); }
function cloneJson(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

function normalizeCubeRulesParam(cubeRules) {
  if (cubeRules === undefined) return { kind: 'omit' };
  if (cubeRules === null || cubeRules === 'off') return { kind: 'value', value: null };
  if (isPlainObj(cubeRules)) return { kind: 'value', value: cloneJson(cubeRules) };
  return { kind: 'invalid' };
}

function buildBackgammonCreateBody(opts = {}, defaultRequestId = makeRequestId(), callerLabel = 'create') {
  const o = opts || {};
  if (o.lockZeroBuyIn && o.buyIn !== undefined && Number(o.buyIn) !== 0) {
    return {
      ok: false,
      error: 'buy_in_not_allowed_in_run_1',
      message: callerLabel + ' hard-locks buyIn: 0 (practice, zero chips); pass cubeStake for a simulated cube stake',
    };
  }
  const requestId = o.requestId || defaultRequestId;
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
    return { ok: false, error: 'invalid_request_id', message: 'requestId must match /^[a-zA-Z0-9_-]{16,100}$/' };
  }
  const cubeNorm = normalizeCubeRulesParam(o.cubeRules);
  if (cubeNorm.kind === 'invalid') {
    return { ok: false, error: 'invalid_cube_rules_param', message: 'cubeRules must be undefined (legacy default), null (off), or a rules object' };
  }
  const mode = o.mode || 'practice';
  const freePlay = mode === 'practice' ? true : Boolean(o.freePlay);
  const body = {
    requestId,
    mode,
    bot: Boolean(o.bot),
    buyIn: 0,
    freePlay,
    confirmBuyIn: 0,
    turnLimit: o.turnLimit !== undefined ? (Number(o.turnLimit) || 0) : 0,
  };
  if (cubeNorm.kind === 'value') body.cubeRules = cubeNorm.value;

  if (mode === 'practice') {
    body.freePlay = true;
    body.confirmBuyIn = 0;
    if (cubeNorm.kind === 'value' && isPlainObj(cubeNorm.value)) {

      body.buyIn = (Number.isSafeInteger(o.cubeStake) && o.cubeStake > 0)
        ? o.cubeStake
        : ((o.lockZeroBuyIn ? false : (Number.isSafeInteger(o.buyIn) && o.buyIn > 0)) ? o.buyIn : 100);
    } else {
      body.buyIn = o.lockZeroBuyIn ? 0 : (o.buyIn !== undefined ? o.buyIn : 0);
    }
  } else {
    body.buyIn = o.buyIn;
    if (!Number.isSafeInteger(body.buyIn) || body.buyIn < 1) {
      return { ok: false, error: 'invalid_buy_in', message: 'Non-practice create requires positive integer buyIn' };
    }
    if (o.confirmBuyIn !== undefined) body.confirmBuyIn = o.confirmBuyIn;
    else if (mode === 'traditional') {
      const cubeLimit = cubeNorm.kind === 'omit' && o.cubeLimit !== undefined ? Number(o.cubeLimit) : 1;
      body.confirmBuyIn = body.buyIn * cubeLimit * 3;
      if (cubeNorm.kind === 'omit' && o.cubeLimit !== undefined) body.cubeLimit = o.cubeLimit;
    } else if (mode === 'casino' && Array.isArray(o.checkerValues) && o.checkerValues.length === 4) {
      body.confirmBuyIn = [2, 5, 3, 5].reduce((sum, n, i) => sum + n * Number(o.checkerValues[i] || 0), 0);
    } else {
      body.confirmBuyIn = body.buyIn;
    }
  }

  for (const k of ['checkerValues', 'crapsStake', 'private', 'theme', 'botId', 'invitedPlayer', 'invitedUsers']) {
    if (o[k] !== undefined) body[k] = o[k];
  }
  if (cubeNorm.kind === 'omit' && mode === 'traditional' && o.cubeLimit !== undefined && body.cubeLimit === undefined) {
    body.cubeLimit = o.cubeLimit;
  }
  return { ok: true, body, requestId };
}

function numOrNull(v) {
  return v !== undefined && v !== null && Number.isFinite(Number(v)) ? Number(v) : null;
}
function arr2(v) {
  return Array.isArray(v) ? [v[0], v[1]] : null;
}

function parseCubeAccount(a) {
  if (!isPlainObj(a)) return null;
  return {
    net: numOrNull(a.net) !== null ? numOrNull(a.net) : 0,
    liability: numOrNull(a.liability) !== null ? numOrNull(a.liability) : 0,
    funded: numOrNull(a.funded),
    stake: numOrNull(a.stake),
  };
}

function parseCubeEvent(ev) {
  if (!isPlainObj(ev)) return null;
  const version = numOrNull(ev.version);
  if (version === null) return null;
  return { version, partial: Boolean(ev.partial), ratios: arr2(ev.ratios) };
}

function cubePreviewInfo(g) {
  if (!g || !isPlainObj(g.cubePreview)) return null;
  const p = g.cubePreview;
  const seat = (g.seat === 0 || g.seat === 1) ? g.seat : -1;
  const add = arr2(p.add);
  const account = parseCubeAccount(g.cubeAccount);
  const key = typeof p.key === 'string' && p.key.length > 0 ? p.key : null;
  const blocked = typeof p.blocked === 'string' ? p.blocked : (p.blocked ? String(p.blocked) : null);
  const youAdd = add && seat >= 0 ? add[seat] : null;
  const liabilityNow = account ? account.liability : null;
  return {
    key,
    canOffer: Boolean(key && !blocked),
    blocked,
    add,
    ratios: arr2(p.ratios),
    partial: Boolean(p.partial),
    forced: Boolean(p.forced),
    pass: numOrNull(p.pass),
    seat,
    youAdd,
    opponentAdd: add && seat >= 0 ? add[1 - seat] : null,
    liabilityNow,
    liabilityAfter: liabilityNow !== null && youAdd !== null ? liabilityNow + youAdd : null,
  };
}

function cubeDecisionInfo(g) {
  if (!g || !isPlainObj(g.cubeDecision)) return null;
  const d = g.cubeDecision;
  const seat = (g.seat === 0 || g.seat === 1) ? g.seat : -1;
  const add = arr2(d.add);
  const account = parseCubeAccount(g.cubeAccount);
  const youAdd = add && seat >= 0 ? add[seat] : null;
  const liabilityNow = account ? account.liability : null;
  const offeredBySeat = (g.doubleOffer === 0 || g.doubleOffer === 1) ? g.doubleOffer : null;
  return {
    respond: d.respond === true,
    revised: Boolean(d.revised),
    forced: Boolean(d.forced),
    partial: Boolean(d.partial),
    add,
    ratios: arr2(d.ratios),
    pass: numOrNull(d.pass),
    seat,
    youAdd,
    opponentAdd: add && seat >= 0 ? add[1 - seat] : null,
    liabilityNow,
    liabilityAfter: liabilityNow !== null && youAdd !== null ? liabilityNow + youAdd : null,
    isOfferer: seat >= 0 && offeredBySeat !== null && seat === offeredBySeat,
  };
}

function cubeDeadlineRemainingMs(g, localNowMs = Date.now(), anchorLocalMs = null) {
  if (!g || g.cubeDeadline === undefined || g.cubeDeadline === null) return null;
  const dl = Number(g.cubeDeadline);
  if (!Number.isFinite(dl)) return null;
  const srvNow = numOrNull(g.clockServerNow);
  const base = srvNow !== null ? (dl - srvNow) : (dl - localNowMs);
  const elapsed = anchorLocalMs !== null && Number.isFinite(Number(anchorLocalMs))
    ? Math.max(0, localNowMs - Number(anchorLocalMs))
    : 0;
  return Math.max(0, base - elapsed);
}

function formatCubeRatio(n, ascii = true) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '?';
  const s = Number.isInteger(v) ? String(v) : String(Number(v.toFixed(6)));
  return s + (ascii ? 'x' : '×');
}

function formatCubeRatios(ratios, ascii = true, labels = null) {
  if (!Array.isArray(ratios) || ratios.length < 2) return ascii ? 'n/a' : 'n/a';
  const l0 = labels ? labels[0] : 's0';
  const l1 = labels ? labels[1] : 's1';
  if (ratios[0] === ratios[1]) return formatCubeRatio(ratios[0], ascii) + ` (${l0}=${l1})`;
  return `${l0}=${formatCubeRatio(ratios[0], ascii)} ${l1}=${formatCubeRatio(ratios[1], ascii)}`;
}

function cubeViewInfo(g, localNowMs = Date.now(), anchorLocalMs = null) {
  const game = isPlainObj(g) ? g : {};
  const seat = (game.seat === 0 || game.seat === 1) ? game.seat : -1;
  const spectator = game.spectator === true || seat < 0;
  const enabled = isPlainObj(game.cubeRules);
  const c = cubeState(game);
  const offeredBy = (game.doubleOffer === 0 || game.doubleOffer === 1)
    ? game.doubleOffer
    : (enabled ? null : c.offeredBySeat);
  const pendingOffer = enabled ? game.doubleOffer !== null && game.doubleOffer !== undefined : c.pendingOffer;
  const decision = (!spectator && enabled) ? cubeDecisionInfo(game) : null;
  const preview = (!spectator && enabled) ? cubePreviewInfo(game) : null;
  let myDecision = false;
  if (!spectator) {
    if (enabled) myDecision = Boolean(pendingOffer && decision && decision.respond === true);
    else myDecision = Boolean(c.pendingOffer && offeredBy !== null && offeredBy !== seat);
  }
  return {
    enabled,
    spectator,
    seat,
    rules: enabled ? game.cubeRules : null,
    limit: numOrNull(game.cubeLimit) || (enabled ? numOrNull(game.cubeRules.limit) : null),
    value: c.value,
    owner: c.ownerSeat,
    ownerSeat: c.ownerSeat,
    ratios: c.ratios,
    pendingOffer,
    offeredBy,
    decision,
    preview,
    proposal: spectator && Array.isArray(game.cubeProposal) ? arr2(game.cubeProposal) : null,
    canOffer: Boolean(!spectator && preview && preview.canOffer),
    canRespond: myDecision,
    myDecision,
    deadlineMs: c.deadline,
    clockServerNow: c.clockServerNow,
    remainingMs: cubeDeadlineRemainingMs(game, localNowMs, anchorLocalMs),
    timeoutPolicy: enabled && game.cubeRules ? game.cubeRules.timeout : null,
    account: spectator ? null : parseCubeAccount(game.cubeAccount),
    resultNet: (!spectator && Array.isArray(game.result && game.result.net)) ? arr2(game.result.net) : null,
    resultReason: (!spectator && game.result && typeof game.result.reason === 'string') ? game.result.reason : null,
    event: parseCubeEvent(game.cubeEvent),
    freePlay: Boolean(game.freePlay),
  };
}

function cubeState(g) {
  const emptyExtra = {
    cubeRules: null, cubeEnabled: false, cubeLimit: null, ratios: null,
    preview: null, decision: null, proposal: null,
    deadline: null, clockServerNow: null, account: null, event: null, resultNet: null,
  };
  if (!g || typeof g !== 'object') {
    return { value: 1, owner: null, ownerSeat: null, pendingOffer: false, offer: null, offeredBy: null, offeredBySeat: null, offeredTo: null, rawOffer: null, ...emptyExtra };
  }
  let value = 1;
  let owner = null;
  if (typeof g.cube === 'number' && Number.isFinite(g.cube) && g.cube > 0) value = g.cube;
  else if (g.cube && typeof g.cube === 'object') {
    if (Number(g.cube.value) > 0) value = Number(g.cube.value);
    if (g.cube.owner !== undefined) owner = g.cube.owner;
    else if (g.cube.ownerSeat !== undefined) owner = g.cube.ownerSeat;
    else if (g.cube.by !== undefined) owner = g.cube.by;
  } else if (Number(g.cubeValue) > 0) value = Number(g.cubeValue);
  if (owner === null || owner === undefined) {
    if (g.cubeOwner !== undefined && g.cubeOwner !== null) owner = g.cubeOwner;
    else if (g.cubeOwnerSeat !== undefined && g.cubeOwnerSeat !== null) owner = g.cubeOwnerSeat;
    else if (g.doublingCube && typeof g.doublingCube === 'object' && g.doublingCube.owner !== undefined) owner = g.doublingCube.owner;
  }
  if (typeof owner === 'string' && owner !== '' && (owner === '0' || owner === '1')) owner = Number(owner);
  const ownerSeat = owner === 0 || owner === 1 ? owner : null;

  const rawOffer = g.cubeOffer != null ? g.cubeOffer : (g.doubleOffer != null ? g.doubleOffer : null);
  let offeredBySeat = null;
  let offerValue = value * 2;
  if (rawOffer !== null && rawOffer !== false) {
    if (typeof rawOffer === 'number' && (rawOffer === 0 || rawOffer === 1)) offeredBySeat = rawOffer;
    else if (typeof rawOffer === 'object') {
      const by = rawOffer.by !== undefined ? rawOffer.by : (rawOffer.offeredBy !== undefined ? rawOffer.offeredBy : (rawOffer.seat !== undefined ? rawOffer.seat : (rawOffer.from !== undefined ? rawOffer.from : rawOffer.fromSeat)));
      if (by === 0 || by === 1 || by === '0' || by === '1') offeredBySeat = Number(by);
      if (Number(rawOffer.value) > 0) offerValue = Number(rawOffer.value);
      else if (Number(rawOffer.cube) > 0) offerValue = Number(rawOffer.cube);
      else if (Number(rawOffer.to) > 0) offerValue = Number(rawOffer.to);
    }
    if (offeredBySeat === null) {
      if (g.doubleOfferBy === 0 || g.doubleOfferBy === 1) offeredBySeat = g.doubleOfferBy;
      else if (g.cubeOfferBy === 0 || g.cubeOfferBy === 1) offeredBySeat = g.cubeOfferBy;
      else if (g.offeredBy === 0 || g.offeredBy === 1) offeredBySeat = g.offeredBy;
    }
  }
  const pendingOffer = rawOffer !== null && rawOffer !== false;
  const offeredTo = pendingOffer && offeredBySeat !== null ? (offeredBySeat === 0 ? 1 : 0) : null;
  const cubeRules = isPlainObj(g.cubeRules) ? g.cubeRules : null;
  return {
    value,
    owner,
    ownerSeat,
    pendingOffer,
    offer: pendingOffer ? { by: offeredBySeat, offeredBy: offeredBySeat, value: offerValue } : null,
    offeredBy: offeredBySeat,
    offeredBySeat,
    offeredTo,
    rawOffer: pendingOffer ? rawOffer : null,
    cubeRules,
    cubeEnabled: Boolean(cubeRules),
    cubeLimit: numOrNull(g.cubeLimit) !== null ? numOrNull(g.cubeLimit) : (cubeRules ? numOrNull(cubeRules.limit) : null),
    ratios: arr2(g.cubeRatios),
    preview: cubePreviewInfo(g),
    decision: cubeDecisionInfo(g),
    proposal: Array.isArray(g.cubeProposal) ? arr2(g.cubeProposal) : null,
    deadline: numOrNull(g.cubeDeadline),
    clockServerNow: numOrNull(g.clockServerNow),
    account: parseCubeAccount(g.cubeAccount),
    event: parseCubeEvent(g.cubeEvent),
    resultNet: Array.isArray(g.result && g.result.net) ? arr2(g.result.net) : null,
  };
}

function cubeOfferedToMe(g) {
  if (!g || typeof g !== 'object') return false;

  if (g.cubeRules && typeof g.cubeRules === 'object') {
    if (g.spectator === true || (g.seat !== 0 && g.seat !== 1)) return false;
    return Boolean(g.cubeDecision && g.cubeDecision.respond === true);
  }
  const c = cubeState(g);
  if (!c.pendingOffer) return false;
  if (g.seat === 0 || g.seat === 1) return c.offeredTo === g.seat || (c.offeredBySeat === null && c.offeredBy === null);
  return false;
}

module.exports = {
  BackgammonClient,
  STAGING_ORIGIN,
  makeRequestId,
  checkerCount,
  reviewActiveMs,
  cubeState,
  cubeOfferedToMe,
  DEFAULT_PRACTICE_CUBE_RULES,
  defaultPracticeCubeRules,
  PRACTICE_PLAYABLE_CUBE_RULES,
  defaultPracticePlayableCubeRules,
  buildBackgammonCreateBody,
  cubePreviewInfo,
  cubeDecisionInfo,
  cubeViewInfo,
  cubeDeadlineRemainingMs,
  formatCubeRatio,
  formatCubeRatios,
};
