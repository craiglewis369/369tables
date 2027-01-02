'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');
const {
  ClientCore,
  PushFlags,
  PushConnection,
} = require('./client-core/index.cjs');

const STAGING_ORIGIN = 'http://127.0.0.1:3701';
const SOCIAL_BASE = '/api/369tables/social';
const DM_REQUEST_ID_RE = /^[-\w]{8,100}$/;
const DM_MAX_LEN = 4000;
const SERVER_DM_MIN_INTERVAL_MS = 1000;
const RECOMMENDED_DM_PACING_MS = 1100;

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

function makeDmRequestId() {
  return crypto.randomUUID();
}

function isValidDmRequestId(v) {
  return typeof v === 'string' && DM_REQUEST_ID_RE.test(v);
}

function normalizeDmText(text) {
  const raw = text === undefined || text === null ? '' : String(text);
  const t = raw.trim();
  return {
    text: t,
    length: t.length,
    empty: t.length === 0,
    tooLong: t.length > DM_MAX_LEN,
    valid: t.length >= 1 && t.length <= DM_MAX_LEN,
    hasNewlines: /\r?\n/.test(t),
  };
}

function normalizeReadAt(at, now = Date.now()) {
  const n = at === undefined || at === null ? now : Number(at);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(now, n);
}

function normalizeMessageList(messages) {
  if (!Array.isArray(messages)) return [];
  const byId = new Map();
  for (const m of messages) {
    if (!m || typeof m !== 'object' || m.id === undefined || m.id === null) continue;
    byId.set(String(m.id), m);
  }
  return Array.from(byId.values()).sort((a, b) => {
    const atDiff = Number(a.at || 0) - Number(b.at || 0);
    if (atDiff !== 0) return atDiff;
    return String(a.id).localeCompare(String(b.id));
  });
}

function filterWithdrawn(messages, withdrawnIds) {
  const wd = new Set(Array.isArray(withdrawnIds) ? withdrawnIds.map(String) : []);
  return normalizeMessageList(messages).filter(m => !m.withdrawn && !wd.has(String(m.id)));
}

function computeLastOwnMessageId(messages, selfNetworkId) {
  if (!Array.isArray(messages) || !selfNetworkId) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] && messages[i].from === selfNetworkId) return messages[i].id;
  }
  return null;
}

function mergeThreadMessages(current, incoming, withdrawnIds = [], { cap = 100, replace = false } = {}) {
  const base = replace ? [] : (Array.isArray(current) ? current : []);
  const combined = normalizeMessageList(base.concat(Array.isArray(incoming) ? incoming : []));
  const clean = filterWithdrawn(combined, withdrawnIds);
  return clean.length > cap ? clean.slice(clean.length - cap) : clean;
}

function mergePlayersWithPeople(players, people) {
  const byUsername = new Map();
  if (Array.isArray(people)) {
    for (const p of people) {
      if (p && p.username) byUsername.set(String(p.username).toLowerCase(), p);
    }
  }
  const arr = Array.isArray(players) ? players : [];
  return arr.filter(Boolean).map(pl => {
    const match = pl.username ? byUsername.get(String(pl.username).toLowerCase()) : null;
    return {
      username: pl.username,
      displayName: pl.displayName || pl.name || pl.username || '',
      online: Boolean(pl.online),
      idle: Boolean(pl.idle),
      networkId: match && match.networkId ? match.networkId : null,
      hasNetworkId: Boolean(match && match.networkId),
    };
  });
}

function findPersonByQuery(people, query) {
  if (!Array.isArray(people) || query === undefined || query === null) return null;
  const q = String(query).trim();
  if (!q) return null;
  const exactId = people.find(p => p && p.networkId === q);
  if (exactId) return exactId;
  const lq = q.toLowerCase();
  return people.find(p => p && p.username && String(p.username).toLowerCase() === lq) ||
    people.find(p => p && p.name && String(p.name).toLowerCase() === lq) || null;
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

function dmPacingInfo(lastSentAtMs, now = Date.now(), minIntervalMs = RECOMMENDED_DM_PACING_MS) {
  const last = Number.isFinite(Number(lastSentAtMs)) ? Number(lastSentAtMs) : 0;
  const minMs = Math.max(SERVER_DM_MIN_INTERVAL_MS, Number(minIntervalMs) || RECOMMENDED_DM_PACING_MS);
  const nextAllowedAtMs = last > 0 ? last + minMs : 0;
  const waitMs = Math.max(0, nextAllowedAtMs - now);
  return {
    lastSentAtMs: last || null,
    minIntervalMs: minMs,
    serverMinIntervalMs: SERVER_DM_MIN_INTERVAL_MS,
    nextAllowedAtMs: nextAllowedAtMs || null,
    waitMs,
    canAttemptNow: waitMs === 0,
  };
}

class SocialClient extends EventEmitter {
  constructor({
    baseUrl = STAGING_ORIGIN,
    cookieFile = null,
    core = null,
    transport = null,
    session = null,
    flags = null,
    push = null,
    hintCoalesceMs = 160,
    requestTimeoutMs = 15000,
    reconnect = false,
    onRequestLog = null,
    allowLive = false,
    dmPacingMs = RECOMMENDED_DM_PACING_MS,
  } = {}) {
    super();

    const origin = new URL(baseUrl).origin;
    const originUrl = new URL(origin);
    const isLoopbackOrigin = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(originUrl.hostname);
    const liveAllowed = originUrl.protocol === 'https:' && allowLive === true;
    if (origin !== STAGING_ORIGIN && !isLoopbackOrigin && !liveAllowed) {
      throw new Error(`SocialClient origin policy: ${origin} not allowed (staging, loopback, or https + allowLive:true)`);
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
      if (!cookieFile) throw new Error('SocialClient requires an explicit cookieFile path (0600 jar) when constructing Transport');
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
        throw new Error(`SocialClient transport guard: transport baseUrl ${tOrigin} != client origin ${this.baseUrl}`);
      }
    }

    this.ownsFlags = !flags;
    this.flags = flags || new PushFlags({
      fallbackCadenceMs: { game5c: 2800, account: 15000, lounge: 15000, notice: 15000 },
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
    this.dmPacingMs = Math.max(SERVER_DM_MIN_INTERVAL_MS, Number(dmPacingMs) || RECOMMENDED_DM_PACING_MS);

    this.store = {
      self: null,
      contacts: [],
      threads: [],
      unread: 0,
      canSend: false,
      sendAvailableAt: null,
      preferences: null,
      announcements: [],
      popup: null,
      socialLastFetchAtIso: null,
      openThreadNetworkId: null,
      thread: null,
      notifications: null,
      notificationsLastFetchAtIso: null,
      people: null,
      peopleLastFetchAtIso: null,
    };

    this._lastDmSendAt = new Map();

    this._peopleByUsername = new Map();
    this._dmInFlight = new Set();
    this._coalesceTimer = null;
    this._socialRefreshInFlight = false;
    this._socialRefreshQueued = false;
    this._sleepTimers = new Set();
    this._closed = false;
    this._closePromise = null;

    this.stats = {
      socialFetches: 0,
      threadFetches: 0,
      dmSendAttempts: 0,
      dmSentOk: 0,
      dmBlockedAccountWait: 0,
      dmRateLimited: 0,
      dmBlockedLocal: 0,
      markReadCalls: 0,
      peopleFetches: 0,
      playersFetches: 0,
      notificationFetches: 0,
      changeHintsReceived: 0,
      noticeHintsReceived: 0,
    };

    this._onPushEvent = (ev) => {
      if (this._closed || !ev || this.flags.authBlocked) return;
      if (ev.epoch !== undefined && this.push && this.push.epoch !== undefined && ev.epoch !== this.push.epoch) return;
      if (ev.event === 'change') {
        this.stats.changeHintsReceived += 1;
        this._scheduleSocialSync('change_hint');
      } else if (ev.event === 'notice' || ev.event === 'presence') {
        this.stats.noticeHintsReceived += 1;
        this.emit('notice-hint', { event: ev.event, epoch: ev.epoch, atIso: new Date().toISOString() });
      }
    };
    if (this.push && typeof this.push.on === 'function') this.push.on('event', this._onPushEvent);
  }

  get loginCount() {
    return this.transport && this.transport.stats ? this.transport.stats.loginCount : 0;
  }

  async checkSession(opts = {}) { return this.restore(opts); }

  async restore(opts = {}) {
    if (!this.session) throw new Error('No SessionManager attached to this SocialClient');
    const r = await this.session.restore(opts);
    if (r && r.ok && r.account) {
      this.store.self = this.store.self || null;
      this.flags.setAuthBlocked(false);
    } else if (r && r.status === 'needsAuth') {
      this.flags.setAuthBlocked(true);
    }
    return { ...r, loginCount: this.loginCount };
  }

  async login(username, password, opts = {}) {
    if (!this.session) throw new Error('No SessionManager attached to this SocialClient');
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
    if (this._closed) throw new Error('SocialClient is closed');
    await this.push.connect();
    if (waitReady && typeof this.push.waitForReady === 'function') {
      try {
        await this.push.waitForReady({ timeoutMs });
      } catch (err) {
        if (err && err.code === 'push_disabled') {
          return { ok: true, state: this.push.state, pushDisabled: true, epoch: this.push.epoch };
        }
        throw err;
      }
    }
    return { ok: true, state: this.push.state, epoch: this.push.epoch, token5: this.push.token5 || null };
  }

  _handleReadAuthStatus(res, j) {
    if (res.status === 401 || (res.status === 403 && j && (j.error === 'not_authenticated' || j.error === 'origin_not_allowed'))) {
      this.flags.setAuthBlocked(true);
      if (this.session && typeof this.session.markNeedsAuth === 'function') {
        try { this.session.markNeedsAuth(res.status, j.error); } catch (_) {}
      }
      this.emit('needsAuth', { httpStatus: res.status });
    }
  }

  _rememberPerson(p) {
    if (p && p.username && p.networkId) {
      this._peopleByUsername.set(String(p.username).toLowerCase(), {
        username: p.username,
        networkId: p.networkId,
        name: p.name || p.displayName || p.username,
      });
    }
  }

  _applySocialJson(j) {
    this._rememberPerson(j.self);
    this.store.self = j.self || this.store.self;
    this.store.contacts = Array.isArray(j.contacts) ? j.contacts : [];
    for (const c of this.store.contacts) this._rememberPerson(c);
    this.store.threads = Array.isArray(j.threads) ? j.threads : [];
    for (const t of this.store.threads) { if (t && t.person) this._rememberPerson(t.person); }
    this.store.unread = Number.isFinite(Number(j.unread)) ? Number(j.unread) : 0;
    this.store.canSend = Boolean(j.canSend);
    this.store.sendAvailableAt = Number.isFinite(Number(j.sendAvailableAt)) ? Number(j.sendAvailableAt) : null;
    this.store.preferences = j.preferences || null;
    this.store.announcements = Array.isArray(j.announcements) ? j.announcements.filter(m => m && !m.withdrawn) : [];
    this.store.popup = j.popup !== undefined ? j.popup : null;
    this.store.socialLastFetchAtIso = new Date().toISOString();
  }

  async getSocial(opts = {}) {
    if (this._closed) throw new Error('SocialClient is closed');
    this.stats.socialFetches += 1;
    const res = await this.transport.get(SOCIAL_BASE, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    this._handleReadAuthStatus(res, typeof res.json === 'function' ? res.json() : null);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (res.status !== 200 || !j || !j.ok) {
      return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), loginCount: this.loginCount };
    }
    this._applySocialJson(j);
    const out = this.getInboxSnapshot();
    out.status = res.status;
    out.loginCount = this.loginCount;
    this.emit('social', out);
    return out;
  }

  getInboxSnapshot() {
    return {
      ok: true,
      self: this.store.self,
      contacts: this.store.contacts.slice(),
      threads: this.store.threads.slice(),
      unread: this.store.unread,
      canSend: this.store.canSend,
      sendAvailableAt: this.store.sendAvailableAt,
      sendAvailableAtIso: this.store.sendAvailableAt !== null ? new Date(this.store.sendAvailableAt).toISOString() : null,
      preferences: this.store.preferences,
      announcements: this.store.announcements.slice(),
      popup: this.store.popup,
      lastFetchAtIso: this.store.socialLastFetchAtIso,
    };
  }

  async getInbox(opts = {}) {
    if (opts.refresh === false) return this.getInboxSnapshot();
    return this.getSocial(opts);
  }

  async getAnnouncements(opts = {}) {
    if (opts.refresh !== false || !this.store.socialLastFetchAtIso) {
      const r = await this.getSocial(opts);
      if (!r.ok) return r;
    }
    return {
      ok: true,
      announcements: this.store.announcements.slice(),
      count: this.store.announcements.length,
      popup: this.store.popup,
      totalUnreadIncludingDm: this.store.unread,
      loginCount: this.loginCount,
    };
  }

  async getThread(networkId, opts = {}) {
    if (!networkId || typeof networkId !== 'string') {
      return { ok: false, error: 'networkId_required', local: true, status: 0 };
    }
    if (this._closed) throw new Error('SocialClient is closed');
    this.stats.threadFetches += 1;
    const before = opts.before !== undefined && opts.before !== null ? '?before=' + encodeURIComponent(String(opts.before)) : '';
    const res = await this.transport.get(SOCIAL_BASE + '/thread/' + encodeURIComponent(networkId) + before, {
      unbound: true,
      timeoutMs: opts.timeoutMs || this.requestTimeoutMs,
    });
    const j = typeof res.json === 'function' ? res.json() : null;
    this._handleReadAuthStatus(res, j);
    if (res.status !== 200 || !j || !j.ok || !Array.isArray(j.messages)) {
      return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), networkId, loginCount: this.loginCount };
    }

    this._rememberPerson(j.person);
    const withdrawnIds = Array.isArray(j.withdrawnIds) ? j.withdrawnIds.slice() : [];
    const selfId = (this.store.self && this.store.self.networkId) || opts.selfNetworkId || null;
    let messages;
    if (opts.before !== undefined && opts.before !== null && this.store.openThreadNetworkId === networkId && this.store.thread) {

      messages = mergeThreadMessages(this.store.thread.messages, j.messages, withdrawnIds);
    } else {
      messages = mergeThreadMessages([], j.messages, withdrawnIds, { replace: true });
    }

    if (opts.apply !== false) {
      this.store.openThreadNetworkId = networkId;
      this.store.thread = {
        networkId,
        person: j.person || null,
        messages,
        lastOwnMessageId: j.lastOwnMessageId !== undefined ? j.lastOwnMessageId : computeLastOwnMessageId(messages, selfId),
        withdrawnIds,
        hasMore: Boolean(j.hasMore),
        fetchedAtIso: new Date().toISOString(),
      };
      this.emit('thread', { ...this.store.thread, messages: messages.slice() });
    }

    return {
      ok: true,
      status: res.status,
      networkId,
      person: j.person || null,
      messages,
      rawMessages: j.messages.slice(),
      lastOwnMessageId: j.lastOwnMessageId !== undefined ? j.lastOwnMessageId : null,
      withdrawnIds,
      hasMore: Boolean(j.hasMore),
      loginCount: this.loginCount,
    };
  }

  async sendDm(arg1 = {}, arg2, arg3, arg4) {
    let input, opts;
    if (typeof arg1 === 'string') {
      input = { to: arg1, text: arg2, requestId: arg3 };
      opts = (arg4 && typeof arg4 === 'object') ? arg4 : {};
    } else {
      input = (arg1 && typeof arg1 === 'object') ? arg1 : {};
      opts = (arg2 && typeof arg2 === 'object') ? arg2 : {};
    }

    const to = input.to || input.networkId || opts.to || null;
    if (!to || typeof to !== 'string') {
      this.stats.dmBlockedLocal += 1;
      return { ok: false, error: 'to_networkId_required', local: true, status: 0, postsSent: 0 };
    }

    const norm = normalizeDmText(input.text !== undefined ? input.text : opts.text);
    const requestId = input.requestId !== undefined && input.requestId !== null ? String(input.requestId) : (opts.requestId || makeDmRequestId());

    if (!isValidDmRequestId(requestId)) {
      this.stats.dmBlockedLocal += 1;
      return { ok: false, error: 'invalid_request_id', message: 'requestId must match /^[-\\w]{8,100}$/', local: true, status: 0, postsSent: 0, requestId, to };
    }
    if (!norm.valid) {
      this.stats.dmBlockedLocal += 1;
      return {
        ok: false,
        error: norm.empty ? 'empty_message' : 'message_too_long',
        serverErrorCode: 'invalid_message',
        local: true,
        status: 0,
        postsSent: 0,
        length: norm.length,
        maxLength: DM_MAX_LEN,
        requestId,
        to,
      };
    }

    const flightKey = to + ':' + requestId;
    if (this._dmInFlight.has(flightKey)) {
      return { ok: false, error: 'send_already_in_flight', local: true, status: 0, postsSent: 0, requestId, to };
    }

    this._dmInFlight.add(flightKey);
    this.stats.dmSendAttempts += 1;
    const sentText = norm.text;
    try {
      let res;
      try {
        res = await this.transport.post(SOCIAL_BASE + '/send', { to, text: sentText, requestId }, {
          unbound: true,
          timeoutMs: opts.timeoutMs || this.requestTimeoutMs,
        });
      } catch (err) {
        return {
          ok: false,
          error: 'network_error_after_send',
          message: String((err && err.message) || err),
          status: 0,
          postsSent: 1,
          ambiguous: true,
          requestId,
          to,
          text: sentText,
          retryableWithSameRequestId: true,
        };
      }

      const j = typeof res.json === 'function' ? res.json() : null;
      if (res.status !== 200) this._handleReadAuthStatus(res, j);

      if (res.status === 200 && j && j.ok && j.message) {
        this.stats.dmSentOk += 1;
        this._lastDmSendAt.set(to, Date.now());

        if (this.store.openThreadNetworkId === to && this.store.thread) {
          const merged = mergeThreadMessages(this.store.thread.messages, [j.message], this.store.thread.withdrawnIds);
          this.store.thread = {
            ...this.store.thread,
            messages: merged,
            lastOwnMessageId: (this.store.self && j.message.from === this.store.self.networkId) ? j.message.id : this.store.thread.lastOwnMessageId,
          };
        }
        if (opts.refreshSocial === true) {
          try { await this.getSocial(); } catch (_) {}
        }
        const out = {
          ok: true,
          status: 200,
          message: j.message,
          id: j.message.id,
          requestId: j.message.requestId !== undefined ? j.message.requestId : requestId,
          sentRequestId: requestId,
          to,
          text: sentText,
          postsSent: 1,
          pacing: this.sendPacingInfo(to),
          loginCount: this.loginCount,
        };
        this.emit('dm-sent', out);
        return out;
      }

      const errCode = (j && j.error) || ('http_' + res.status);
      if (errCode === 'dm_account_wait') {
        this.stats.dmBlockedAccountWait += 1;
        this.store.canSend = false;
        if (j.sendAvailableAt !== undefined && Number.isFinite(Number(j.sendAvailableAt))) {
          this.store.sendAvailableAt = Number(j.sendAvailableAt);
        }
      } else if (res.status === 429) {
        this.stats.dmRateLimited += 1;
      }

      return {
        ok: false,
        status: res.status,
        error: errCode,
        sendAvailableAt: j && j.sendAvailableAt !== undefined ? j.sendAvailableAt : null,
        sendAvailableAtIso: j && Number.isFinite(Number(j.sendAvailableAt)) ? new Date(Number(j.sendAvailableAt)).toISOString() : null,
        messageText: j && typeof j.error === 'string' ? j.error : null,
        raw: j,
        requestId,
        to,
        text: sentText,
        postsSent: 1,
        retryableWithSameRequestId: res.status >= 500,
      };
    } finally {
      this._dmInFlight.delete(flightKey);
    }
  }

  async sendDmToUsername(username, text, opts = {}) {
    const peopleRes = await this.listPeople(opts);
    if (!peopleRes.ok) return { ok: false, error: 'people_lookup_failed', detail: peopleRes, local: true, status: 0, postsSent: 0 };
    const person = findPersonByQuery(peopleRes.people, username);
    if (!person) {
      return { ok: false, error: 'person_not_found', query: username, local: true, status: 0, postsSent: 0 };
    }
    return this.sendDm({ to: person.networkId, text, requestId: opts.requestId }, opts);
  }

  async retrySendDm(previousResult, opts = {}) {
    if (!previousResult || typeof previousResult !== 'object') {
      return { ok: false, error: 'previous_result_required', local: true, postsSent: 0 };
    }
    if (!isValidDmRequestId(previousResult.requestId) || !previousResult.to || previousResult.text === undefined) {
      return { ok: false, error: 'previous_result_missing_retry_fields', local: true, postsSent: 0 };
    }
    if (previousResult.retryableWithSameRequestId !== true && !opts.allowNonRetryable) {
      return { ok: false, error: 'previous_result_not_marked_retryable', local: true, postsSent: 0, requestId: previousResult.requestId };
    }
    return this.sendDm({
      to: previousResult.to,
      text: previousResult.text,
      requestId: previousResult.requestId,
    }, opts);
  }

  sendPacingInfo(to) {
    return dmPacingInfo(this._lastDmSendAt.get(to) || 0, Date.now(), this.dmPacingMs);
  }

  async markThreadRead(networkId, at = Date.now()) {
    if (!networkId || typeof networkId !== 'string') return { ok: false, error: 'networkId_required', local: true, status: 0 };
    const normAt = normalizeReadAt(at);
    if (normAt === null) return { ok: false, error: 'invalid_time', local: true, status: 0 };
    this.stats.markReadCalls += 1;
    const res = await this.transport.post(SOCIAL_BASE + '/read', { networkId, at: normAt }, {
      unbound: true,
      timeoutMs: this.requestTimeoutMs,
    });
    const j = typeof res.json === 'function' ? res.json() : null;
    this._handleReadAuthStatus(res, j);
    if (res.status === 200 && j && j.ok) {

      if (this.store.threads.length) {
        this.store.threads = this.store.threads.map(t => {
          if (t && t.person && t.person.networkId === networkId && Number(t.unread) > 0) {
            return { ...t, unread: 0 };
          }
          return t;
        });
      }
    }
    return {
      ok: Boolean(res.status === 200 && j && j.ok),
      status: res.status,
      networkId,
      at: normAt,
      raw: j,
      loginCount: this.loginCount,
    };
  }

  async markAnnouncementsRead(at = Date.now()) {
    return this.markThreadRead('broadcast', at);
  }

  async listPeople(opts = {}) {
    if (this._closed) throw new Error('SocialClient is closed');
    this.stats.peopleFetches += 1;
    const res = await this.transport.get(SOCIAL_BASE + '/people', { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    const j = typeof res.json === 'function' ? res.json() : null;
    this._handleReadAuthStatus(res, j);
    if (res.status !== 200 || !j || !j.ok || !Array.isArray(j.people)) {
      return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), loginCount: this.loginCount };
    }
    for (const p of j.people) this._rememberPerson(p);
    this.store.people = j.people.slice();
    this.store.peopleLastFetchAtIso = new Date().toISOString();
    return { ok: true, status: res.status, people: this.store.people, count: this.store.people.length, loginCount: this.loginCount };
  }

  async listPlayers({ q = '', offset = 0, withNetworkIds = true, knownPeople = null } = {}) {
    if (this._closed) throw new Error('SocialClient is closed');
    this.stats.playersFetches += 1;
    const params = [];
    if (q) params.push('q=' + encodeURIComponent(String(q).slice(0, 100)));
    if (offset) params.push('offset=' + encodeURIComponent(String(Math.max(0, Math.floor(Number(offset)) || 0))));
    const qs = params.length ? '?' + params.join('&') : '';
    const res = await this.transport.get('/api/369tables/notifications/players' + qs, {
      unbound: true,
      timeoutMs: this.requestTimeoutMs,
    });
    const j = typeof res.json === 'function' ? res.json() : null;
    this._handleReadAuthStatus(res, j);
    if (res.status !== 200 || !j || !j.ok || !Array.isArray(j.players)) {
      return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), loginCount: this.loginCount };
    }

    let people = withNetworkIds ? this.store.people : null;
    if (withNetworkIds && !people) {
      const pr = await this.listPeople();
      if (pr.ok) people = pr.people;
    }

    const learnedPeople = [];
    for (const p of this._peopleByUsername.values()) learnedPeople.push(p);
    if (Array.isArray(knownPeople)) {
      for (const p of knownPeople) { this._rememberPerson(p); if (p && p.username) learnedPeople.push(p); }
    }

    const players = withNetworkIds
      ? mergePlayersWithPeople(j.players, learnedPeople.concat(people || []))
      : j.players.map(p => ({
        username: p.username, displayName: p.displayName, online: Boolean(p.online), idle: Boolean(p.idle),
        networkId: null, hasNetworkId: false,
      }));

    return {
      ok: true,
      status: res.status,
      players,
      rawPlayers: j.players.slice(),
      count: players.length,
      more: Boolean(j.more),
      sourceEndpoint: '/api/369tables/notifications/players',
      loginCount: this.loginCount,
    };
  }

  async getOnlineCount() {
    const r = await this.listNotifications();
    if (!r.ok) return { ok: false, status: r.status, error: r.error };
    return { ok: true, onlineCount: r.onlineCount, status: r.status, loginCount: this.loginCount };
  }

  async touchPresence({ tab = null, key = '', lastActivity = Date.now(), mobile = false } = {}) {
    const tabId = String(tab || ('tty-social-' + process.pid)).slice(0, 100);
    if (!tabId) return { ok: false, error: 'tab_required', local: true, status: 0 };
    const res = await this.transport.post('/api/369tables/notifications/viewing', {
      tab: tabId,
      key: String(key || ''),
      lastActivity: Number.isFinite(Number(lastActivity)) ? Number(lastActivity) : Date.now(),
      mobile: Boolean(mobile),
    }, { unbound: true, timeoutMs: this.requestTimeoutMs });
    const j = typeof res.json === 'function' ? res.json() : null;
    this._handleReadAuthStatus(res, j);
    return { ok: Boolean(res.status === 200 && j && j.ok), status: res.status, tab: tabId, raw: j, loginCount: this.loginCount };
  }

  async listNotifications() {
    if (this._closed) throw new Error('SocialClient is closed');
    this.stats.notificationFetches += 1;
    const res = await this.transport.get('/api/369tables/notifications', {
      unbound: true,
      timeoutMs: this.requestTimeoutMs,
    });
    const j = typeof res.json === 'function' ? res.json() : null;
    this._handleReadAuthStatus(res, j);
    if (res.status !== 200 || !j || !j.ok) {
      return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), loginCount: this.loginCount };
    }
    const items = Array.isArray(j.items) ? j.items : [];
    const tables = Array.isArray(j.tables) ? j.tables : [];
    const sources = Array.isArray(j.sources) ? j.sources : [];
    const summary = partitionNotificationItems(items);
    this.store.notifications = { items, tables, sources, onlineCount: j.onlineCount };
    this.store.notificationsLastFetchAtIso = new Date().toISOString();
    return {
      ok: true,
      status: res.status,
      items,
      invites: summary.invites,
      invitesList: summary.invites,
      turns: summary.turns,
      buzzes: summary.buzzes,
      unreadCount: summary.unreadCount,
      summary,
      tables,
      sources,
      onlineCount: Number.isFinite(Number(j.onlineCount)) ? Number(j.onlineCount) : null,
      loginCount: this.loginCount,
    };
  }

  async markNotificationsSeen(ids) {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) {
      return { ok: false, error: 'invalid_notice_ids', local: true, status: 0 };
    }
    const res = await this.transport.post('/api/369tables/notifications/seen', { ids }, {
      unbound: true,
      timeoutMs: this.requestTimeoutMs,
    });
    const j = typeof res.json === 'function' ? res.json() : null;
    this._handleReadAuthStatus(res, j);
    return { ok: Boolean(res.status === 200 && j && j.ok), status: res.status, idsCount: ids.length, raw: j, loginCount: this.loginCount };
  }

  async dismissNotification(id) {
    if (typeof id !== 'string' || !id) return { ok: false, error: 'id_required', local: true, status: 0 };
    const res = await this.transport.post('/api/369tables/notifications/read', { id }, {
      unbound: true,
      timeoutMs: this.requestTimeoutMs,
    });
    const j = typeof res.json === 'function' ? res.json() : null;
    this._handleReadAuthStatus(res, j);
    return { ok: Boolean(res.status === 200 && j && j.ok), status: res.status, id, removedSemantics: true, raw: j, loginCount: this.loginCount };
  }

  async dismissAllNotifications() {
    return this.dismissNotification('all');
  }

  _scheduleSocialSync(reason = 'change_hint') {
    if (this._closed || this.flags.authBlocked) return;
    if (this._socialRefreshInFlight) {
      this._socialRefreshQueued = true;
      return;
    }
    if (this._coalesceTimer) return;
    this._coalesceTimer = setTimeout(() => {
      this._coalesceTimer = null;
      this._runSocialSync(reason).catch(() => {});
    }, this.hintCoalesceMs);
    this._coalesceTimer.unref?.();
  }

  async _runSocialSync(reason) {
    if (this._closed || this.flags.authBlocked) return null;
    this._socialRefreshInFlight = true;
    try {
      const social = await this.getSocial({ source: reason });
      let thread = null;
      if (this.store.openThreadNetworkId) {
        thread = await this.getThread(this.store.openThreadNetworkId);
      }
      return { ok: social.ok !== false, social, thread };
    } finally {
      this._socialRefreshInFlight = false;
      if (this._socialRefreshQueued && !this._closed) {
        this._socialRefreshQueued = false;
        setImmediate(() => {
          if (!this._closed) this._runSocialSync('queued_change_hint').catch(() => {});
        }).unref?.();
      }
    }
  }

  async whenIdle({ timeoutMs = 5000 } = {}) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (!this._coalesceTimer && !this._socialRefreshInFlight && !this._socialRefreshQueued) {
        await new Promise(r => setImmediate(r));
        if (!this._coalesceTimer && !this._socialRefreshInFlight && !this._socialRefreshQueued) return true;
      }
      await sleep(20, this._sleepTimers);
    }
    return !this._coalesceTimer && !this._socialRefreshInFlight && !this._socialRefreshQueued;
  }

  getSocialSnapshot() {
    return {
      ...this.getInboxSnapshot(),
      openThreadNetworkId: this.store.openThreadNetworkId,
      thread: this.store.thread ? { ...this.store.thread, messages: this.store.thread.messages.slice() } : null,
      notifications: this.store.notifications,
      onlineCount: this.store.notifications ? this.store.notifications.onlineCount : null,
    };
  }

  close(reason = 'client_close') {
    if (this._closePromise) return this._closePromise;
    this._closed = true;
    if (this._coalesceTimer) { clearTimeout(this._coalesceTimer); this._coalesceTimer = null; }
    this._socialRefreshQueued = false;
    for (const entry of Array.from(this._sleepTimers)) {
      try { clearTimeout(entry.t); } catch (_) {}
      try { entry.done(); } catch (_) {}
    }
    this._sleepTimers.clear();

    this._closePromise = (async () => {
      if (this.push && typeof this.push.removeListener === 'function') {
        try { this.push.removeListener('event', this._onPushEvent); } catch (_) {}
      }
      if (this.ownsPush) {
        if (this.push && typeof this.push.close === 'function') {
          try { await this.push.close('social_' + reason); } catch (_) {}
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
        coalesceTimerActive: Boolean(this._coalesceTimer),
      };
    })();
    return this._closePromise;
  }

  dispose(reason) { return this.close(reason || 'dispose'); }
}

module.exports = {
  SocialClient,
  STAGING_ORIGIN,
  SOCIAL_BASE,
  DM_REQUEST_ID_RE,
  DM_MAX_LEN,
  SERVER_DM_MIN_INTERVAL_MS,
  RECOMMENDED_DM_PACING_MS,
  makeDmRequestId,
  isValidDmRequestId,
  normalizeDmText,
  normalizeReadAt,
  normalizeMessageList,
  filterWithdrawn,
  computeLastOwnMessageId,
  mergeThreadMessages,
  mergePlayersWithPeople,
  findPersonByQuery,
  partitionNotificationItems,
  dmPacingInfo,
};
