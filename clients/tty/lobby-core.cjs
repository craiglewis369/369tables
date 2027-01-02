'use strict';

const { EventEmitter } = require('events');
const {
  ClientCore,
  PushFlags,
  PushConnection,
} = require('./client-core/index.cjs');

const STAGING_ORIGIN = 'http://127.0.0.1:3701';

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

function isValidBank(bank) {
  return Boolean(
    bank && typeof bank === 'object' &&
    typeof bank.currency === 'string' && bank.currency.length > 0 &&
    Number.isFinite(Number(bank.balance)) &&
    Array.isArray(bank.transactions)
  );
}

function normalizeBank(bank) {
  if (!isValidBank(bank)) return null;
  return {
    ...bank,
    currency: bank.currency,
    balance: Number(bank.balance),
    lifetimeWinnings: Number(bank.lifetimeWinnings || 0),
    tournamentWinnings: Number(bank.tournamentWinnings || 0),
    lifetimeCashWinnings: Number(bank.lifetimeCashWinnings || 0),
    cashGameNet: Number(bank.cashGameNet || 0),
    transactions: bank.transactions.slice(),
  };
}

function isValidWaitingTable(t) {
  if (!t || typeof t !== 'object') return false;
  return Boolean(
    typeof t.id === 'string' && t.id.length > 0 &&
    typeof t.kind === 'string' && t.kind.length > 0 &&
    typeof t.title === 'string' &&
    typeof t.variant === 'string' &&
    Array.isArray(t.players) && t.players.every(p => p && typeof p.name === 'string') &&
    Number.isFinite(Number(t.seated)) &&
    Number.isFinite(Number(t.capacity)) &&
    Number.isFinite(Number(t.buyIn)) &&
    (t.freePlay === undefined || typeof t.freePlay === 'boolean') &&
    typeof t.practice === 'boolean' &&
    typeof t.mine === 'boolean' &&
    typeof t.url === 'string'
  );
}

function normalizeWaitingTable(t) {
  if (!isValidWaitingTable(t)) return null;
  return {
    ...t,
    id: t.id,
    kind: t.kind,
    title: t.title,
    variant: t.variant,
    details: t.details !== undefined ? t.details : null,
    players: t.players.map(p => ({ ...p, name: String(p.name), isBot: Boolean(p.isBot) })),
    seated: Number(t.seated),
    capacity: Number(t.capacity),
    buyIn: Number(t.buyIn),
    freePlay: Boolean(t.freePlay),
    practice: Boolean(t.practice),
    premium: Boolean(t.premium),
    mine: Boolean(t.mine),
    createdAt: Number(t.createdAt || 0),
    url: t.url,
  };
}

function tableKeyParts(key) {
  const s = String(key || '');
  const idx = s.indexOf(':');
  if (idx < 0) return { key: s, kind: s, id: '' };
  return { key: s, kind: s.slice(0, idx), id: s.slice(idx + 1) };
}

function activeGamesFromNotifications(input) {
  const tables = Array.isArray(input) ? input
    : (input && Array.isArray(input.tables) ? input.tables
      : (input && input.notifications && Array.isArray(input.notifications.tables) ? input.notifications.tables : []));
  return tables.filter(Boolean).map(t => {
    const parts = tableKeyParts(t.key);
    return {
      key: parts.key,
      kind: parts.kind,
      id: parts.id,
      label: t.label !== undefined ? String(t.label) : '',
      url: t.url !== undefined ? String(t.url) : '',
      turnToken: t.turnToken !== undefined ? t.turnToken : '',
      yourTurn: Boolean(t.yourTurn),
    };
  });
}

function yourTurnGamesFromNotifications(input) {
  return activeGamesFromNotifications(input).filter(g => g.yourTurn === true);
}

function partitionNotificationItems(items) {
  const arr = Array.isArray(items) ? items.filter(Boolean) : [];
  const unread = arr.filter(n => !n.read && !n.expired);
  return {
    all: arr.slice(),
    unread,
    unreadCount: unread.length,
    invites: arr.filter(n => n.kind === 'invite'),
    turns: arr.filter(n => n.kind === 'turn'),
    buzzes: arr.filter(n => n.kind === 'buzz'),
    other: arr.filter(n => !['invite', 'turn', 'buzz'].includes(n.kind)),
  };
}

class LobbyClient extends EventEmitter {
  constructor({
    baseUrl = STAGING_ORIGIN,
    cookieFile = null,
    core = null,
    transport = null,
    session = null,
    flags = null,
    push = null,
    fallbackCadenceMs = 15000,
    hintCoalesceMs = 200,
    requestTimeoutMs = 15000,
    reconnect = false,
    onRequestLog = null,
    allowLive = false,
    enableOnStart = ['lounge', 'notice', 'account'],
  } = {}) {
    super();

    const origin = new URL(baseUrl).origin;
    const originUrl = new URL(origin);
    const isLoopbackOrigin = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(originUrl.hostname);
    const liveAllowed = originUrl.protocol === 'https:' && allowLive === true;
    if (origin !== STAGING_ORIGIN && !isLoopbackOrigin && !liveAllowed) {
      throw new Error(`LobbyClient origin policy: ${origin} not allowed (staging, loopback, or https + allowLive:true)`);
    }
    this.baseUrl = origin;
    this.allowLive = liveAllowed;

    this.ownsCore = false;
    this.ownsFlags = false;
    this.ownsPush = false;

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
      if (!cookieFile) throw new Error('LobbyClient requires an explicit cookieFile path (0600 jar) when constructing Transport');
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
        throw new Error(`LobbyClient transport guard: transport baseUrl ${tOrigin} != client origin ${this.baseUrl}`);
      }
    }

    const fbMs = Number(fallbackCadenceMs) || 15000;
    this.ownsFlags = !flags;
    this.flags = flags || new PushFlags({
      fallbackCadenceMs: { game5c: 2800, account: fbMs, lounge: fbMs, notice: fbMs },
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

    this.hintCoalesceMs = Math.max(0, Number(hintCoalesceMs) || 0);
    this.requestTimeoutMs = requestTimeoutMs;
    this.enableOnStart = Array.isArray(enableOnStart) ? enableOnStart.slice() : ['lounge', 'notice', 'account'];

    this.store = {
      account: null,
      accountLastFetchAtIso: null,
      bank: null,
      bankBalance: null,
      bankLastFetchAtIso: null,
      waitingTables: null,
      waitingUpdatedAt: null,
      waitingLastFetchAtMs: 0,
      notifications: null,
      onlineCount: null,
      notificationsLastFetchAtIso: null,
    };

    this._dedupInFlight = Object.create(null);
    this._refetch = Object.create(null);
    for (const kind of ['waiting', 'notice', 'bank']) {
      this._refetch[kind] = { timer: null, inFlight: false, queued: false, promise: null };
    }
    this._watchKeepaliveTimer = null;
    this._sleepTimers = new Set();
    this._closed = false;
    this._closePromise = null;

    this.stats = {
      bankFetches: 0,
      waitingFetches: 0,
      notificationFetches: 0,
      bankFallbackRuns: 0,
      waitingFallbackRuns: 0,
      noticeFallbackRuns: 0,
      hintsSeen: Object.create(null),
      coalescedSkips: Object.create(null),
    };

    this._handlers = {
      lounge: (info) => this._onLoungeFallback(info),
      notice: (info) => this._onNoticeFallback(info),
      account: (info) => this._onAccountFallback(info),
    };
    this._installedFallbackHandlers = [];
    for (const res of ['lounge', 'notice', 'account']) {
      this.flags.setFallbackHandler(res, this._handlers[res]);
      this._installedFallbackHandlers.push(res);
    }

    this._onPushEvent = (ev) => {
      if (this._closed || !ev) return;
      if (ev.epoch !== undefined && this.push && this.push.epoch !== undefined && ev.epoch !== this.push.epoch) return;
      const name = ev.event;
      if (name === 'waitingList' || name === 'tableCount' || name === 'directoryUpdate') {
        this.stats.hintsSeen[name] = (this.stats.hintsSeen[name] || 0) + 1;
        this.scheduleRefresh('waiting', this.hintCoalesceMs);
      } else if (name === 'notice' || name === 'presence') {
        this.stats.hintsSeen[name] = (this.stats.hintsSeen[name] || 0) + 1;
        this.scheduleRefresh('notice', this.hintCoalesceMs);
      } else if (name === 'bankChanged') {
        this.stats.hintsSeen.bankChanged = (this.stats.hintsSeen.bankChanged || 0) + 1;
        this.scheduleRefresh('bank', this.hintCoalesceMs);
      } else if (name === 'themeUpdate') {
        this.stats.hintsSeen.themeUpdate = (this.stats.hintsSeen.themeUpdate || 0) + 1;
        this.emit('theme-update', { atIso: new Date().toISOString() });
      }
    };
    if (this.push && typeof this.push.on === 'function') this.push.on('event', this._onPushEvent);

    this._onFlagsTransition = (t) => {
      if (this._closed || !t) return;
      if (t.kind === 'loungeOn') this.scheduleRefresh('waiting', this.hintCoalesceMs);
      else if (t.kind === 'noticeOn') this.scheduleRefresh('notice', this.hintCoalesceMs);
      else if (t.kind === 'accountOn') this.scheduleRefresh('bank', this.hintCoalesceMs);
    };
    this.flags.on('transition', this._onFlagsTransition);

    this.start({ enable: this.enableOnStart });
  }

  get loginCount() {
    return this.transport && this.transport.stats ? this.transport.stats.loginCount : 0;
  }

  async checkSession(opts = {}) { return this.restore(opts); }

  async restore(opts = {}) {
    if (!this.session) throw new Error('No SessionManager attached to this LobbyClient');
    const r = await this.session.restore(opts);
    if (r && r.ok && r.account) {
      this.store.account = r.account;
      this.store.accountLastFetchAtIso = new Date().toISOString();
      this.flags.setAuthBlocked(false);
    } else if (r && r.status === 'needsAuth') {
      this.flags.setAuthBlocked(true);
    }
    return { ...r, loginCount: this.loginCount };
  }

  async login(username, password, opts = {}) {
    if (!this.session) throw new Error('No SessionManager attached to this LobbyClient');
    const r = await this.session.login(username, password, opts);
    if (r && r.ok) {
      if (r.account) this.store.account = r.account;
      this.flags.setAuthBlocked(false);
    }
    return r;
  }

  async logout(opts = {}) {
    await this.close('logout');
    if (!this.session) return { ok: false, error: 'no_session_manager' };
    return this.session.logout(opts);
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

  start({ enable = this.enableOnStart } = {}) {
    const allowed = new Set(['lounge', 'notice', 'account']);
    const enabled = [];
    for (const res of enable) {
      if (!allowed.has(res)) continue;
      this.flags.enableResource(res);
      enabled.push(res);
    }
    return { ok: true, enabled, activeFallbacks: this.flags.activeFallbacks() };
  }

  stopFallbacks() {
    for (const res of ['lounge', 'notice', 'account']) {
      this.flags.disableResource(res);
    }
    return { ok: true, activeFallbacks: this.flags.activeFallbacks() };
  }

  async connectPush({ waitReady = true, timeoutMs = 10000 } = {}) {
    if (this._closed) throw new Error('LobbyClient is closed');
    await this.push.connect();
    if (waitReady && typeof this.push.waitForReady === 'function') {
      try {
        await this.push.waitForReady({ timeoutMs });
      } catch (err) {
        if (err && err.code === 'push_disabled') {
          return { ok: true, state: this.push.state, pushDisabled: true, activeFallbacks: this.flags.activeFallbacks(), epoch: this.push.epoch };
        }
        throw err;
      }
    }
    return {
      ok: true,
      state: this.push.state,
      epoch: this.push.epoch,
      token5: this.push.token5 || null,
      pushFlags: { ...this.flags.push },
      activeFallbacks: this.flags.activeFallbacks(),
    };
  }

  _dedup(key, fn) {
    if (this._dedupInFlight[key]) return this._dedupInFlight[key];
    const p = Promise.resolve().then(fn).finally(() => {
      if (this._dedupInFlight[key] === p) delete this._dedupInFlight[key];
    });
    this._dedupInFlight[key] = p;
    return p;
  }

  scheduleRefresh(kind, delayMs = this.hintCoalesceMs) {
    const st = this._refetch[kind];
    if (!st || this._closed || this.flags.authBlocked) return false;
    if (st.inFlight) {
      if (!st.queued) {
        st.queued = true;
        this.stats.coalescedSkips[kind + '_queued'] = (this.stats.coalescedSkips[kind + '_queued'] || 0) + 1;
      }
      return true;
    }
    if (st.timer) {
      this.stats.coalescedSkips[kind] = (this.stats.coalescedSkips[kind] || 0) + 1;
      return true;
    }
    st.timer = setTimeout(() => {
      st.timer = null;
      this._runScheduledRefresh(kind).catch(() => {});
    }, Math.max(0, delayMs));
    st.timer.unref?.();
    return true;
  }

  _runScheduledRefresh(kind) {
    const st = this._refetch[kind];
    if (!st || this._closed || this.flags.authBlocked) return Promise.resolve(null);
    if (st.inFlight) { st.queued = true; return st.promise; }
    st.inFlight = true;
    const fn = kind === 'waiting'
      ? () => this.getWaitingTables({ source: 'hint_refetch' })
      : kind === 'notice'
        ? () => this.getNotifications({ source: 'hint_refetch' })
        : () => this.getBank({ source: 'hint_refetch' });
    st.promise = Promise.resolve().then(fn).catch(err => ({
      ok: false, error: String((err && err.message) || err),
    })).finally(() => {
      st.inFlight = false;
      st.promise = null;
      if (st.queued && !this._closed) {
        st.queued = false;
        setImmediate(() => {
          if (!this._closed && !st.inFlight) this._runScheduledRefresh(kind).catch(() => {});
        }).unref?.();
      }
    });
    return st.promise;
  }

  async whenIdle({ timeoutMs = 5000 } = {}) {
    const start = Date.now();
    const busy = () => Object.keys(this._dedupInFlight).length > 0 ||
      ['waiting', 'notice', 'bank'].some(k => {
        const st = this._refetch[k];
        return st.timer || st.inFlight || st.queued;
      });
    while (Date.now() - start < timeoutMs) {
      if (!busy()) {
        await new Promise(r => setImmediate(r));
        if (!busy()) return true;
      }
      await sleep(20, this._sleepTimers);
    }
    return !busy();
  }

  async _onLoungeFallback() {
    if (this._closed || this.flags.authBlocked) return { skipped: true, reason: 'closed_or_auth_blocked' };
    this.stats.waitingFallbackRuns += 1;
    return this.getWaitingTables({ source: 'lounge_fallback_poll' });
  }

  async _onNoticeFallback() {
    if (this._closed || this.flags.authBlocked) return { skipped: true, reason: 'closed_or_auth_blocked' };
    this.stats.noticeFallbackRuns += 1;
    return this.getNotifications({ source: 'notice_fallback_poll' });
  }

  async _onAccountFallback() {
    if (this._closed || this.flags.authBlocked) return { skipped: true, reason: 'closed_or_auth_blocked' };
    this.stats.bankFallbackRuns += 1;
    return this.getBank({ source: 'account_fallback_poll' });
  }

  async getSessionAccount(opts = {}) {
    if (this._closed) throw new Error('LobbyClient is closed');
    return this._dedup('session', async () => {
      const res = await this.transport.get('/api/369tables/session', { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
      this._handleAuthStatus(res.status);
      const j = typeof res.json === 'function' ? res.json() : null;
      if (res.status === 200 && j && j.ok) {
        const account = j.account || j.user || null;
        this.store.account = account;
        this.store.accountLastFetchAtIso = new Date().toISOString();
        return { ok: true, status: res.status, account, loginCount: this.loginCount };
      }
      return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), loginCount: this.loginCount };
    });
  }

  async getBank(opts = {}) {
    if (this._closed) throw new Error('LobbyClient is closed');
    return this._dedup('bank', async () => {
      this.stats.bankFetches += 1;
      const res = await this.transport.get('/api/poker/bank', { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
      this._handleAuthStatus(res.status);
      const j = typeof res.json === 'function' ? res.json() : null;
      if (res.status !== 200 || !j || !j.ok) {
        return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), loginCount: this.loginCount };
      }
      const bank = normalizeBank(j.bank);
      if (!bank) {
        return { ok: false, status: res.status, error: 'unexpected_bank_shape', rawBankKeys: j.bank && typeof j.bank === 'object' ? Object.keys(j.bank) : null, loginCount: this.loginCount };
      }
      this.store.bank = bank;
      this.store.bankBalance = bank.balance;
      this.store.bankLastFetchAtIso = new Date().toISOString();
      const out = { ok: true, status: res.status, bank, balance: bank.balance, currency: bank.currency, loginCount: this.loginCount, source: opts.source || 'explicit' };
      this.emit('bank', out);
      return out;
    });
  }

  async getWaitingTables(opts = {}) {
    if (this._closed) throw new Error('LobbyClient is closed');
    return this._dedup('waiting', async () => {
      this.stats.waitingFetches += 1;
      const res = await this.transport.get('/api/369tables/waiting-tables', { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
      this._handleAuthStatus(res.status);
      const j = typeof res.json === 'function' ? res.json() : null;
      if (res.status !== 200 || !j || !j.ok || !Array.isArray(j.tables)) {
        return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), loginCount: this.loginCount };
      }
      const tables = [];
      let rawValidCount = 0;
      for (const row of j.tables) {
        if (isValidWaitingTable(row)) rawValidCount += 1;
        const n = normalizeWaitingTable(row);
        if (n) tables.push(n);
      }
      this.store.waitingTables = tables;
      this.store.waitingUpdatedAt = j.updatedAt !== undefined ? j.updatedAt : null;
      this.store.waitingLastFetchAtMs = Date.now();
      const out = {
        ok: true,
        status: res.status,
        tables,
        rawCount: j.tables.length,
        validRawCount: rawValidCount,
        normalizedCount: tables.length,
        count: tables.length,
        updatedAt: this.store.waitingUpdatedAt,
        fetchedAtMs: this.store.waitingLastFetchAtMs,
        watchExpiresAtMs: this.store.waitingLastFetchAtMs + 180000,
        loginCount: this.loginCount,
      };
      this.emit('waiting-tables', out);
      return out;
    });
  }

  startWaitingWatchKeepalive({ intervalMs = 60000 } = {}) {
    if (this._closed || this._watchKeepaliveTimer) return false;
    const iv = Math.max(10000, Number(intervalMs) || 60000);
    this._watchKeepaliveTimer = setInterval(() => {
      if (this._closed || this.flags.authBlocked) return;
      this.getWaitingTables({ source: 'watch_keepalive' }).catch(() => {});
    }, iv);
    this._watchKeepaliveTimer.unref?.();
    return true;
  }

  stopWaitingWatchKeepalive() {
    if (!this._watchKeepaliveTimer) return false;
    clearInterval(this._watchKeepaliveTimer);
    this._watchKeepaliveTimer = null;
    return true;
  }

  async getNotifications(opts = {}) {
    if (this._closed) throw new Error('LobbyClient is closed');
    return this._dedup('notifications', async () => {
      this.stats.notificationFetches += 1;
      const res = await this.transport.get('/api/369tables/notifications', { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
      this._handleAuthStatus(res.status);
      const j = typeof res.json === 'function' ? res.json() : null;
      if (res.status !== 200 || !j || !j.ok) {
        return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), loginCount: this.loginCount };
      }
      const items = Array.isArray(j.items) ? j.items : [];
      const tables = Array.isArray(j.tables) ? j.tables : [];
      const sources = Array.isArray(j.sources) ? j.sources : [];
      const onlineCount = Number.isFinite(Number(j.onlineCount)) ? Number(j.onlineCount) : null;
      this.store.notifications = { items, tables, sources, onlineCount };
      this.store.onlineCount = onlineCount;
      this.store.notificationsLastFetchAtIso = new Date().toISOString();
      const out = {
        ok: true,
        status: res.status,
        onlineCount,
        items,
        tables,
        sources,
        activeGames: activeGamesFromNotifications(tables),
        yourTurnGames: yourTurnGamesFromNotifications(tables),
        itemSummary: partitionNotificationItems(items),
        loginCount: this.loginCount,
      };
      this.emit('notifications', out);
      return out;
    });
  }

  async getMyActiveAndTurnGames(opts = {}) {
    const r = await this.getNotifications(opts);
    if (!r.ok) return r;
    return {
      ok: true,
      status: r.status,
      activeGames: r.activeGames,
      yourTurnGames: r.yourTurnGames,
      onlineCount: r.onlineCount,
      items: r.items,
      loginCount: this.loginCount,
    };
  }

  async getOnlineCount(opts = {}) {
    const r = await this.getNotifications(opts);
    return r.ok ? { ok: true, onlineCount: r.onlineCount, status: r.status, loginCount: this.loginCount } : r;
  }

  async sendViewingBeat({ tab, key = '', lastActivity = Date.now(), mobile = false } = {}) {
    if (this._closed) throw new Error('LobbyClient is closed');
    const tabStr = String(tab || '').slice(0, 100);
    if (!tabStr) return { ok: false, error: 'tab_required', local: true, status: 0 };
    const res = await this.transport.post('/api/369tables/notifications/viewing', {
      tab: tabStr,
      key: String(key || ''),
      lastActivity: Number.isFinite(Number(lastActivity)) ? Number(lastActivity) : Date.now(),
      mobile: Boolean(mobile),
    }, { unbound: true, timeoutMs: this.requestTimeoutMs });
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    return { ok: Boolean(res.status === 200 && j && j.ok), status: res.status, raw: j, loginCount: this.loginCount };
  }

  getLobbySnapshot() {
    const notif = this.store.notifications;
    return {
      account: this.store.account,
      bank: this.store.bank,
      bankBalance: this.store.bankBalance,
      waitingTables: this.store.waitingTables ? this.store.waitingTables.slice() : null,
      onlineCount: this.store.onlineCount,
      activeGames: notif ? activeGamesFromNotifications(notif.tables) : [],
      yourTurnGames: notif ? yourTurnGamesFromNotifications(notif.tables) : [],
      notifications: notif,
      pushState: this.push ? this.push.state : null,
      pushFlags: { ...this.flags.push },
      activeFallbacks: this.flags.activeFallbacks(),
      activeFallbackCount: this.flags.activeFallbackCount(),
      watchKeepaliveActive: Boolean(this._watchKeepaliveTimer),
      loginCount: this.loginCount,
    };
  }

  close(reason = 'client_close') {
    if (this._closePromise) return this._closePromise;
    this._closed = true;
    for (const kind of Object.keys(this._refetch)) {
      const st = this._refetch[kind];
      if (st.timer) { clearTimeout(st.timer); st.timer = null; }
      st.queued = false;
    }
    this.stopWaitingWatchKeepalive();
    for (const entry of Array.from(this._sleepTimers)) {
      try { clearTimeout(entry.t); } catch (_) {}
      try { entry.done(); } catch (_) {}
    }
    this._sleepTimers.clear();

    this._closePromise = (async () => {
      if (this.push && typeof this.push.removeListener === 'function') {
        try { this.push.removeListener('event', this._onPushEvent); } catch (_) {}
      }
      try { this.flags.removeListener('transition', this._onFlagsTransition); } catch (_) {}

      for (const res of ['lounge', 'notice', 'account']) {
        try {
          if (this.flags.fallbackHandlers.get(res) === this._handlers[res]) {
            this.flags.setFallbackHandler(res, null);
          }
        } catch (_) {}
        if (this.ownsFlags) {
          try { this.flags.disableResource(res); } catch (_) {}
        }
      }

      if (this.ownsPush) {
        if (this.push && typeof this.push.close === 'function') {
          try { await this.push.close('lobby_' + reason); } catch (_) {}
        }
        if (this.push && typeof this.push.dispose === 'function') {
          try { await this.push.dispose(); } catch (_) {}
        }
      }
      if (this.ownsFlags && typeof this.flags.dispose === 'function') {
        try { this.flags.dispose(); } catch (_) {}
      }
      this.removeAllListeners();
      return {
        closed: true,
        activeFallbackCount: typeof this.flags.activeFallbackCount === 'function' ? this.flags.activeFallbackCount() : 0,
        watchKeepaliveActive: Boolean(this._watchKeepaliveTimer),
      };
    })();
    return this._closePromise;
  }

  dispose(reason) { return this.close(reason || 'dispose'); }
}

module.exports = {
  LobbyClient,
  STAGING_ORIGIN,
  isValidBank,
  normalizeBank,
  isValidWaitingTable,
  normalizeWaitingTable,
  tableKeyParts,
  activeGamesFromNotifications,
  yourTurnGamesFromNotifications,
  partitionNotificationItems,
};
