'use strict';

const { EventEmitter } = require('events');
const { SseStream, TRAILING_GROUP_EVENTS } = require('./sse.cjs');
const { PushFlags } = require('./flags.cjs');
const { Transport } = require('./transport.cjs');

function normalizeReconnectPolicy(reconnect) {
  if (!reconnect) return { enabled: false, baseMs: 1000, maxMs: 30000, jitterRatio: 0.25 };
  if (reconnect === true) return { enabled: true, baseMs: 1000, maxMs: 30000, jitterRatio: 0.25 };
  return {
    enabled: reconnect.enabled !== false,
    baseMs: Number.isFinite(reconnect.baseMs) ? reconnect.baseMs : 1000,
    maxMs: Number.isFinite(reconnect.maxMs) ? reconnect.maxMs : 30000,
    jitterRatio: Number.isFinite(reconnect.jitterRatio) ? reconnect.jitterRatio : 0.25,
  };
}

class PushConnection extends EventEmitter {
  constructor({
    baseUrl,
    transport = null,
    sessionManager = null,
    flags = null,
    path = '/api/369tables/social/events',
    watchdogMs = 46000,
    closeGraceMs = 500,
    reconnect = false,
    streamFactory = null,
    random = Math.random,
    extraHeaders = {},
  } = {}) {
    super();
    this.transport = transport || new Transport({ baseUrl });
    this.baseUrl = new URL(baseUrl || this.transport.baseUrl).origin;
    this.sessionManager = sessionManager;
    this.flags = flags || new PushFlags();
    this.ownsFlags = !flags;
    this.path = path;
    this.watchdogMs = watchdogMs;
    this.closeGraceMs = closeGraceMs;
    this.reconnectPolicy = normalizeReconnectPolicy(reconnect);
    this.streamFactory = streamFactory;
    this.random = random;
    this.extraHeaders = extraHeaders;

    this.state = 'idle';
    this.epoch = 0;
    this.token5 = null;
    this.stream = null;
    this.reconnectTimer = null;
    this._closing = false;
    this._disposed = false;
    this.backoffAttempt = 0;
    this._group = null;
    this._lifecycle = Promise.resolve();
    this._countedStreams = new Set();

    this.stats = {
      connectAttempts: 0,
      reconnectsScheduled: 0,
      eventsIn: 0,
      groupsComplete: 0,
      watchdogs: 0,
      non200: 0,
      staleEpochEventsIgnored: 0,
      concurrentStreams: 0,
      maxConcurrentStreams: 0,
    };
  }

  get connected() { return this.state === 'open'; }

  _enqueueLifecycle(fn) {
    const run = this._lifecycle.then(fn, fn);
    this._lifecycle = run.then(() => undefined, () => undefined);
    return run;
  }

  start() { return this.connect(); }

  connect() {
    return this._enqueueLifecycle(() => this._openNow('caller_connect', true));
  }

  reconnectNow() {
    this.backoffAttempt = 0;
    return this._enqueueLifecycle(() => this._openNow('caller_reconnect_now', true));
  }

  _openNow(reason, explicit) {
    if (this._disposed) return { ok: false, state: this.state, reason: 'disposed' };
    if (explicit) {
      this._closing = false;
      this.flags.setAuthBlocked(false);
      this.flags.setSseUnavailable(false);
    }

    const existing = this.stream;
    const openAfterOldClosed = () => {
      if (this._disposed || (this._closing && !explicit)) return { ok: false, state: this.state };
      if (existing && this.stream === existing) this.stream = null;
      return this._spawnStream(reason, explicit);
    };

    if (existing && this._countedStreams.has(existing) && existing.closed) {

      this._countedStreams.delete(existing);
      this.stats.concurrentStreams = this._countedStreams.size;
    }
    if (existing && !existing.closed) {
      return this._closeStreamInstance(existing, 'superseded_before_new_connect')
        .then(openAfterOldClosed, openAfterOldClosed);
    }
    return Promise.resolve(openAfterOldClosed());
  }

  _closeStreamInstance(stream, reason) {
    if (!stream) return Promise.resolve();
    if (stream.closed) return Promise.resolve();
    return new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
      const timer = setTimeout(() => {
        try { stream.close(reason, { force: true }); } catch (_) {}
        finish();
      }, Math.max(50, this.closeGraceMs + 250));
      timer.unref?.();
      stream.once('closed', finish);
      try {
        const r = stream.close(reason);
        if (r && r.deferred === false && stream.closed) finish();
      } catch (_) { finish(); }
    });
  }

  _spawnStream(reason, explicit) {
    const myEpoch = ++this.epoch;
    this.token5 = null;
    this._group = null;
    this._attemptFailureHandled = false;

    const opts = {
      baseUrl: this.baseUrl,
      transport: this.transport,
      path: this.path,
      watchdogMs: this.watchdogMs,
      closeGraceMs: this.closeGraceMs,
      extraHeaders: this.extraHeaders,
    };

    let stream;
    try {
      stream = this.streamFactory ? this.streamFactory(opts) : new SseStream(opts);
    } catch (err) {
      this._handleSpawnError(myEpoch, err);
      return { ok: false, state: this.state, error: String((err && err.message) || err) };
    }

    this.stream = stream;
    let counted = true;
    let failureHandled = false;
    this._countedStreams.add(stream);
    this.stats.concurrentStreams = this._countedStreams.size;
    this.stats.maxConcurrentStreams = Math.max(this.stats.maxConcurrentStreams, this.stats.concurrentStreams);
    this.stats.connectAttempts += 1;
    const releaseCount = () => {
      if (counted) {
        counted = false;
        this._countedStreams.delete(stream);
        this.stats.concurrentStreams = this._countedStreams.size;
      }
    };

    const handleGoneOnce = (why, info) => {
      if (myEpoch !== this.epoch || failureHandled || this._disposed) return;
      failureHandled = true;
      this._handleStreamGone(myEpoch, why, info);
    };

    stream.on('response', info => {
      if (myEpoch !== this.epoch) return;
      this.emit('response', { ...(info || {}), epoch: myEpoch });
    });
    stream.on('event', ev => this._onStreamEvent(myEpoch, ev));
    stream.on('non200', info => {
      if (myEpoch !== this.epoch || failureHandled || this._disposed) return;
      failureHandled = true;
      this._handleNon200(myEpoch, info || {});
    });
    stream.on('end', info => {
      releaseCount();
      handleGoneOnce((info && info.reason) || 'end', info);
    });
    stream.on('closed', info => {
      releaseCount();
      if (myEpoch !== this.epoch || this._disposed) return;
      if (!failureHandled) {
        failureHandled = true;
        if (this._closing) {
          this.token5 = null;
          this._setState('closed', { reason: (info && info.reason) || 'closed' });
        } else {
          this._handleStreamGone(myEpoch, (info && info.reason) || 'closed', info);
        }
      }
    });
    stream.on('watchdog', info => {
      if (myEpoch !== this.epoch) return;
      this.stats.watchdogs += 1;
      this.emit('watchdog', { ...(info || {}), epoch: myEpoch });
    });
    stream.on('closeDeferred', info => {
      if (myEpoch !== this.epoch) return;
      this.emit('closeDeferred', { ...(info || {}), epoch: myEpoch });
    });

    this._setState('connecting', { reason, epoch: myEpoch });
    try {
      stream.connect();
    } catch (err) {
      this._handleSpawnError(myEpoch, err);
      return { ok: false, state: this.state, error: String((err && err.message) || err) };
    }
    return { ok: true, state: this.state, epoch: myEpoch };
  }

  _handleSpawnError(myEpoch, err) {
    const msg = String((err && err.message) || err);
    if (myEpoch !== this.epoch) return;
    if (/guard/i.test(msg)) {
      this._setState('guard_blocked', { error: msg });
      this.emit('guardError', { epoch: myEpoch, error: msg });
      return;
    }
    this._handleStreamGone(myEpoch, 'spawn_error', { error: msg });
  }

  _onStreamEvent(myEpoch, ev) {
    if (this._disposed || myEpoch !== this.epoch) {
      this.stats.staleEpochEventsIgnored += 1;
      return;
    }
    this.stats.eventsIn += 1;

    try { this.flags.handleEvent(ev); } catch (_) {}

    if (ev.event === 'tableLink5') {
      this.token5 = (this.flags.tableLink.on && this.flags.tableLink.token)
        ? this.flags.tableLink.token
        : (ev.data && ev.data !== 'off' ? String(ev.data) : null);
    } else if (!this.token5 && this.flags.tableLink.on) {
      this.token5 = this.flags.tableLink.token;
    }

    let groupDone = false;
    if (ev.event === 'ready' || ev.event === 'pulse') {
      this._group = { id: ev.id, seen: 1, events: [ev], complete: false, isReady: ev.event === 'ready' };
    } else if (this._group && !this._group.complete) {
      if (ev.id === this._group.id && TRAILING_GROUP_EVENTS.has(ev.event)) {
        this._group.events.push(ev);
        this._group.seen += 1;
        if (this._group.seen === 6) {
          this._group.complete = true;
          groupDone = true;
        }
      } else {
        this._group.complete = true;
      }
    }

    this.emit('event', { ...ev, epoch: myEpoch });

    if (groupDone) {
      const g = this._group;
      this.backoffAttempt = 0;
      this.stats.groupsComplete += 1;
      this._setState('open', { epoch: myEpoch, token5: this.token5 });
      this.emit('group', {
        id: g.id,
        epoch: myEpoch,
        token5: this.token5,
        events: g.events.map(e => ({ event: e.event, id: e.id })),
      });
    }
  }

  _handleNon200(myEpoch, info) {
    const status = info.status || 0;
    this.stats.non200 += 1;
    this._clearReconnectTimer();
    this.token5 = null;

    if (status === 401 || status === 403) {
      this.flags.setAuthBlocked(true);
      if (this.sessionManager && typeof this.sessionManager.markNeedsAuth === 'function') {
        try { this.sessionManager.markNeedsAuth(status, 'sse_auth_' + status); } catch (_) {}
      }
      if (this.stream && !this.stream.closed) { try { this.stream.close('non200_auth'); } catch (_) {} }
      this._setState('needsAuth', { httpStatus: status });
      this.emit('needsAuth', { httpStatus: status, epoch: myEpoch });
      return;
    }

    if (status === 204) {
      this.flags.setSseUnavailable(true);
      if (this.stream && !this.stream.closed) { try { this.stream.close('push_disabled_204'); } catch (_) {} }
      this._setState('push_disabled', { httpStatus: 204 });
      this.emit('pushDisabled', { httpStatus: 204, epoch: myEpoch });
      return;
    }

    if (this.stream && !this.stream.closed) { try { this.stream.close('non200_' + status); } catch (_) {} }
    if (this._closing || !this.reconnectPolicy.enabled) {
      this._setState('disconnected', { httpStatus: status, reason: 'non200' });
      return;
    }

    const retryAfterMs = status === 429 && Number.isFinite(info.retryAfter) && info.retryAfter > 0
      ? info.retryAfter * 1000 : 0;
    this._scheduleReconnect(myEpoch, retryAfterMs, `non200_${status}`, true);
  }

  _handleStreamGone(myEpoch, reason) {
    this.token5 = null;
    if (this._closing || this._disposed) {
      this._setState('closed', { reason });
      return;
    }
    if (!this.reconnectPolicy.enabled) {
      this._setState('disconnected', { reason });
      return;
    }
    this._scheduleReconnect(myEpoch, null, reason, false);
  }

  _scheduleReconnect(myEpoch, explicitFloorMs = null, reason = 'drop', keepBackoffAttempt = false) {
    if (this._disposed || this._closing) return;
    this._clearReconnectTimer();

    const base = this.reconnectPolicy.baseMs * Math.pow(2, Math.min(this.backoffAttempt, 10));
    const capped = Math.min(this.reconnectPolicy.maxMs, base);
    const jitter = 1 + ((this.random() * 2) - 1) * this.reconnectPolicy.jitterRatio;
    let delay = Math.max(20, Math.round(capped * jitter));
    if (explicitFloorMs !== null && explicitFloorMs > 0) delay = Math.max(delay, explicitFloorMs);
    if (!keepBackoffAttempt) this.backoffAttempt += 1;

    this.stats.reconnectsScheduled += 1;
    this._setState('reconnect_wait', { delayMs: delay, reason });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this._disposed || this._closing) return;
      this._enqueueLifecycle(() => this._openNow('reconnect_timer', false));
    }, delay);
    this.reconnectTimer.unref?.();
  }

  _clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  _setState(state, extra = {}) {
    const prev = this.state;
    this.state = state;
    this.emit('status', { state, prevState: prev, epoch: this.epoch, token5: this.token5, ...extra });
  }

  reconnectAfterAuth() {
    this.flags.setAuthBlocked(false);
    this.backoffAttempt = 0;
    return this._enqueueLifecycle(() => this._openNow('caller_reauth', true));
  }

  close(reason = 'caller_close') {
    this._closing = true;
    this._clearReconnectTimer();

    if (this.flags && typeof this.flags.setSseUnavailable === 'function') {
      this.flags.setSseUnavailable(false);
    }
    const stream = this.stream;
    return new Promise(resolve => {
      const finish = () => {
        if (!this._disposed) {
          this.token5 = null;
          if (this.state !== 'closed') this._setState('closed', { reason });
        }
        resolve({ state: this.state });
      };
      if (!stream || stream.closed) {
        finish();
        return;
      }
      let done = false;
      const onceDone = () => { if (!done) { done = true; clearTimeout(safety); finish(); } };
      const safety = setTimeout(() => {
        try { stream.close(reason, { force: true }); } catch (_) {}
        onceDone();
      }, Math.max(100, this.closeGraceMs + 1000));
      safety.unref?.();
      stream.once('closed', onceDone);
      try {
        const r = stream.close(reason);
        if (stream.closed || (r && r.deferred === false)) onceDone();
      } catch (_) { onceDone(); }
    });
  }

  async dispose() {
    if (this._disposed) return;
    await this.close('dispose');
    this._disposed = true;
    this._clearReconnectTimer();
    this._countedStreams.clear();
    this.stats.concurrentStreams = 0;
    this.stream = null;
    if (this.ownsFlags) this.flags.dispose();
    this.removeAllListeners();
  }

  waitForReady({ timeoutMs = 10000 } = {}) {
    if (this.state === 'open' && this.token5) {
      return Promise.resolve({ ok: true, epoch: this.epoch, token5: this.token5, state: this.state });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`PushConnection ready timeout after ${timeoutMs}ms (state=${this.state})`));
      }, timeoutMs);
      timer.unref?.();
      const cleanup = () => {
        clearTimeout(timer);
        this.removeListener('group', onGroup);
        this.removeListener('status', onStatus);
        this.removeListener('needsAuth', onNeedsAuth);
        this.removeListener('pushDisabled', onPushDisabled);
      };
      const onGroup = (g) => {
        if (this.token5 && g.epoch === this.epoch) {
          cleanup();
          resolve({ ok: true, epoch: this.epoch, token5: this.token5, state: this.state });
        }
      };
      const onStatus = (s) => {
        if (s.state === 'open' && this.token5) {
          cleanup();
          resolve({ ok: true, epoch: this.epoch, token5: this.token5, state: this.state });
        } else if (s.state === 'guard_blocked') {
          cleanup();
          reject(new Error('PushConnection guard_blocked: ' + (s.error || '')));
        }
      };
      const onNeedsAuth = (info) => {
        cleanup();
        reject(Object.assign(new Error(`PushConnection needsAuth (${info.httpStatus})`), { code: 'needsAuth', httpStatus: info.httpStatus }));
      };
      const onPushDisabled = () => {
        cleanup();
        reject(Object.assign(new Error('PushConnection SSE push disabled (204); fallback polling active'), { code: 'push_disabled', httpStatus: 204 }));
      };
      this.on('group', onGroup);
      this.on('status', onStatus);
      this.on('needsAuth', onNeedsAuth);
      this.on('pushDisabled', onPushDisabled);
    });
  }
}

module.exports = { PushConnection };
