'use strict';

const { EventEmitter } = require('events');

const RESOURCES = ['game5c', 'account', 'lounge', 'notice'];

class PushFlags extends EventEmitter {
  constructor({
    onTransition = null,
    onFallbackTick = null,
    fallbackCadenceMs = { game5c: 2800, account: 15000, lounge: 15000, notice: 15000 },
  } = {}) {
    super();
    this.push = { game5c: null, account: null, lounge: null, notice: null };
    this.tableLink = { on: false, token: null, known: false };
    this.enabled = new Set();
    this.bindingManaged = new Set();
    this.degraded = new Map();
    this.pendingRebind = new Set();
    this.verifiedHealthy = new Set();
    this.authBlocked = false;
    this.sseUnavailable = false;

    this.fallbackTimers = new Map();
    this.inFlight = new Set();
    this.fallbackHandlers = new Map();
    this.fallbackCadenceMs = fallbackCadenceMs;
    this.onTransition = onTransition;
    this.onFallbackTick = onFallbackTick;
    this.disposed = false;

    this.stats = {
      eventsHandled: 0,
      transitions: 0,
      fallbackStarts: {},
      fallbackStops: {},
      fallbackTicks: {},
      skippedInFlightTicks: {},
      duplicatesIgnored: 0,
      headerLossTriggers: 0,
    };
    for (const r of RESOURCES) {
      this.stats.fallbackStarts[r] = 0;
      this.stats.fallbackStops[r] = 0;
      this.stats.fallbackTicks[r] = 0;
      this.stats.skippedInFlightTicks[r] = 0;
    }
  }

  _emitTransition(info) {
    this.stats.transitions += 1;
    const rec = { tIso: new Date().toISOString(), activeFallbacks: this.fallbackTimers.size, ...info };
    if (typeof this.onTransition === 'function') { try { this.onTransition(rec); } catch (_) {} }
    this.emit('transition', rec);
  }

  enableResource(res) {
    if (!RESOURCES.includes(res)) throw new Error(`unknown push resource: ${res}`);
    if (this.disposed) return;
    this.enabled.add(res);
    this._reconcile(res);
  }

  disableResource(res) {
    this.enabled.delete(res);
    this.degraded.delete(res);
    this.pendingRebind.delete(res);
    this.verifiedHealthy.delete(res);
    this._reconcile(res);
  }

  isEnabled(res) { return this.enabled.has(res); }

  setBindingManaged(res, managed = true) {
    if (managed) this.bindingManaged.add(res);
    else {
      this.bindingManaged.delete(res);
      this.pendingRebind.delete(res);
    }
    this._reconcile(res);
  }

  setFallbackHandler(res, fn) {
    if (fn == null) this.fallbackHandlers.delete(res);
    else this.fallbackHandlers.set(res, fn);
  }

  isPushEffectiveOn(res) {
    if (this.authBlocked || this.sseUnavailable) return false;
    if (this.push[res] !== true) return false;
    if (this.tableLink.known && !this.tableLink.on) return false;
    if (this.degraded.has(res)) return false;
    return true;
  }

  _shouldFallback(res) {
    if (this.disposed || this.authBlocked || !this.enabled.has(res)) return false;
    if (this.sseUnavailable) return true;
    if (this.push[res] === false) return true;
    if (this.degraded.has(res)) return true;
    if (this.pendingRebind.has(res)) return true;
    if (this.bindingManaged.has(res) && this.tableLink.known && !this.tableLink.on) return true;
    return false;
  }

  _reconcile(res) {
    const want = this._shouldFallback(res);
    const has = this.fallbackTimers.has(res);
    if (want && !has) {
      const ms = this.fallbackCadenceMs[res] || 15000;
      const iv = setInterval(() => { this._tick(res, 'interval'); }, ms);
      iv.unref?.();
      this.fallbackTimers.set(res, iv);
      this.stats.fallbackStarts[res] += 1;
      return 'fallback_started';
    }
    if (!want && has) {
      clearInterval(this.fallbackTimers.get(res));
      this.fallbackTimers.delete(res);
      this.stats.fallbackStops[res] += 1;
      return 'fallback_stopped';
    }
    return has ? 'fallback_kept_single' : 'none';
  }

  _reconcileAll() {
    for (const r of RESOURCES) this._reconcile(r);
  }

  _tick(res, reason = 'interval') {
    if (!this._shouldFallback(res)) return Promise.resolve({ skipped: true, reason: 'push_active_or_disabled' });
    if (this.inFlight.has(res)) {
      this.stats.skippedInFlightTicks[res] += 1;
      return Promise.resolve({ skipped: true, reason: 'in_flight' });
    }
    this.inFlight.add(res);
    this.stats.fallbackTicks[res] += 1;
    const info = { resource: res, reason, tIso: new Date().toISOString() };
    this.emit('fallback-tick', info);

    const handler = this.fallbackHandlers.get(res);
    let work;
    try {
      if (typeof handler === 'function') work = Promise.resolve(handler(info));
      else if (typeof this.onFallbackTick === 'function') work = Promise.resolve(this.onFallbackTick(res, info));
      else work = Promise.resolve(null);
    } catch (e) {
      work = Promise.reject(e);
    }
    return work
      .then(result => ({ skipped: false, result }))
      .catch(err => ({ skipped: false, error: String((err && err.message) || err) }))
      .finally(() => { this.inFlight.delete(res); });
  }

  tickNow(res, reason = 'manual') { return this._tick(res, reason); }

  handleEvent(ev) {
    if (this.disposed || !ev) return false;
    this.stats.eventsHandled += 1;

    if (ev.event === 'tableLink5') {
      const next = (ev.data && ev.data !== 'off')
        ? { on: true, token: String(ev.data), known: true }
        : { on: false, token: null, known: true };
      const tokenChanged = next.token !== this.tableLink.token || next.on !== this.tableLink.on;
      const prevOn = this.tableLink.on;
      this.tableLink = next;

      if (tokenChanged || !next.on) {
        this.verifiedHealthy.clear();
        for (const res of this.bindingManaged) {
          if (!next.on) {
            this.pendingRebind.delete(res);
          } else if (prevOn) {

            this.pendingRebind.add(res);
          }
        }
      }
      const actionInfo = [];
      for (const r of RESOURCES) {
        const a = this._reconcile(r);
        if (a !== 'none') actionInfo.push({ resource: r, action: a });
      }
      if (tokenChanged) {
        const info = { kind: 'tableLink5', tablePushOn: next.on, tokenChanged: true, prevTablePushOn: prevOn };
        this._emitTransition(info);
        this.emit('tableLink', { on: next.on, token: next.token, tokenChanged: true });
      }
      return true;
    }

    const map = {
      gameOn5c: ['game5c', true], gameOff5c: ['game5c', false],
      accountOn: ['account', true], accountOff: ['account', false],
      loungeOn: ['lounge', true], loungeOff: ['lounge', false],
      noticeOn: ['notice', true], noticeOff: ['notice', false],
    };
    const m = map[ev.event];
    if (!m) return false;
    const [res, pushOn] = m;
    const prev = this.push[res];
    this.push[res] = pushOn;

    if (pushOn === false) {
      this.degraded.delete(res);
      this.pendingRebind.delete(res);
      this.verifiedHealthy.delete(res);
      const action = this._reconcile(res);
      if (prev === false) {
        this.stats.duplicatesIgnored += 1;
        return true;
      }
      this._emitTransition({ kind: ev.event, resource: res, pushOn, prevPush: prev, fallbackAction: action });
      return true;
    }

    if (this.bindingManaged.has(res)) {
      if (prev === false || this.degraded.has(res)) {
        this.pendingRebind.add(res);
      }
    } else {
      this.pendingRebind.delete(res);
    }
    const action = this._reconcile(res);
    if (prev === true) {
      this.stats.duplicatesIgnored += 1;
      return true;
    }
    this._emitTransition({ kind: ev.event, resource: res, pushOn, prevPush: prev, fallbackAction: action });
    return true;
  }

  reportBindHeaderLoss(res = 'game5c', reason = 'missing_bind_headers') {
    if (this.disposed || this.authBlocked) return { activeFallback: false, ignored: true };
    if (!this.enabled.has(res)) this.enableResource(res);
    const existing = this.degraded.get(res);
    const isNew = !existing;
    this.degraded.set(res, {
      reason,
      sinceIso: existing ? existing.sinceIso : new Date().toISOString(),
      count: existing ? existing.count + 1 : 1,
    });
    this.verifiedHealthy.delete(res);
    this.stats.headerLossTriggers += 1;
    const action = this._reconcile(res);
    const info = { resource: res, reason, isNew, fallbackAction: action, activeFallbacks: this.fallbackTimers.size };
    this.emit('bind-header-loss', info);
    if (isNew) this._emitTransition({ kind: 'bind_header_loss', resource: res, reason, fallbackAction: action });
    return { activeFallback: this.fallbackTimers.has(res), isNew };
  }

  reportBindHealthy(res = 'game5c') {
    if (this.disposed) return false;
    const wasUnhealthy = this.degraded.has(res) || this.pendingRebind.has(res) || !this.verifiedHealthy.has(res);
    this.degraded.delete(res);
    this.pendingRebind.delete(res);
    this.verifiedHealthy.add(res);
    const action = this._reconcile(res);
    if (wasUnhealthy) {
      this._emitTransition({ kind: 'bind_healthy', resource: res, fallbackAction: action });
      this.emit('bind-healthy', { resource: res });
    }
    return !this.fallbackTimers.has(res);
  }

  setAuthBlocked(blocked = true) {
    if (this.authBlocked === Boolean(blocked)) return;
    this.authBlocked = Boolean(blocked);
    if (this.authBlocked) {
      this.degraded.clear();
      this.pendingRebind.clear();
      this.verifiedHealthy.clear();
    }
    this._reconcileAll();
  }

  setSseUnavailable(unavailable = true) {
    if (this.sseUnavailable === Boolean(unavailable)) return;
    this.sseUnavailable = Boolean(unavailable);
    this._reconcileAll();
  }

  activeFallbacks() { return Array.from(this.fallbackTimers.keys()); }
  activeFallbackCount() { return this.fallbackTimers.size; }

  dispose() {
    for (const [, iv] of this.fallbackTimers) clearInterval(iv);
    this.fallbackTimers.clear();
    this.inFlight.clear();
    this.fallbackHandlers.clear();
    this.degraded.clear();
    this.pendingRebind.clear();
    this.enabled.clear();
    this.disposed = true;
    return this.fallbackTimers.size;
  }
}

module.exports = { PushFlags, RESOURCES };
