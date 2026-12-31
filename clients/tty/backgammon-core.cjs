'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');
const {
  ClientCore,
  PushFlags,
  PushConnection,
  BindingLedger,
} = require('./client-core/index.cjs');

const LOCAL_DEV_ORIGIN = 'http://127.0.0.1:3701';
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
    baseUrl = LOCAL_DEV_ORIGIN,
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
    random = Math.random,
  } = {}) {
    super();

    const origin = new URL(baseUrl).origin;
    if (origin !== LOCAL_DEV_ORIGIN) {
      throw new Error(`BackgammonClient is local-dev-only: baseUrl must be ${LOCAL_DEV_ORIGIN} (got ${origin})`);
    }
    this.baseUrl = origin;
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
        allowHosts: ['127.0.0.1'],
        allowPorts: [3701],
        allowLive: false,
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
      if (tOrigin !== LOCAL_DEV_ORIGIN) {
        throw new Error(`BackgammonClient transport guard: transport baseUrl ${tOrigin} != local dev ${LOCAL_DEV_ORIGIN}`);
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
    if (this._closed) return { ok: false, error: 'client_closed' };
    if (opts.buyIn !== undefined && Number(opts.buyIn) !== 0) {
      return { ok: false, error: 'buy_in_not_allowed_in_run_1', message: 'createPracticeVsBot hard-locks buyIn: 0 (practice, zero chips)' };
    }
    const requestId = opts.requestId || makeRequestId();
    if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
      return { ok: false, error: 'invalid_request_id', message: 'requestId must match /^[a-zA-Z0-9_-]{16,100}$/' };
    }

    const body = {
      requestId,
      mode: 'practice',
      bot: true,
      buyIn: 0,
      freePlay: true,
      confirmBuyIn: 0,
      turnLimit: 0,
    };
    if (opts.botId !== undefined) body.botId = opts.botId;

    let res;
    try {
      res = await this.transport.post('/api/369tables/backgammon', body, { timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    } catch (err) {

      return { ok: false, error: 'network_error_on_create', message: String((err && err.message) || err), requestId, retryableWithSameRequestId: true };
    }
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (res.status !== 200 || !j || !j.ok || !j.game) {
      return { ok: false, status: res.status, error: (j && j.error) || 'create_failed', body: (j && j.message) || null, requestId };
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
      game: this.store.game,
      createdGame: game,
      buyIn: game.buyIn,
      mode: game.mode,
      freePlay: game.freePlay,
      bind: bindOut,
      boundVerified: Boolean(bindOut && bindOut.verified),
    };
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

module.exports = {
  BackgammonClient,
  LOCAL_DEV_ORIGIN,
  makeRequestId,
  checkerCount,
  reviewActiveMs,
};
