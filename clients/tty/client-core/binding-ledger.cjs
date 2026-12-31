'use strict';

const { EventEmitter } = require('events');
const { performance } = require('perf_hooks');

class BindingLedger extends EventEmitter {
  constructor({
    transport,
    push,
    flags = null,
    leaseMs = 70000,
    renewIntervalMs = 25000,
    reprobeBackoffMs = [3000, 6000, 15000, 30000],
    reprobeJitterRatio = 0.1,
    manageFlags = true,
    slotPerPeer = 1,
    nowMono = null,
    random = Math.random,
  } = {}) {
    super();
    if (!transport) throw new Error('BindingLedger requires transport');
    if (!push) throw new Error('BindingLedger requires push (PushConnection)');
    if (!(renewIntervalMs > 0 && renewIntervalMs < leaseMs)) {
      throw new Error(`BindingLedger renewIntervalMs (${renewIntervalMs}) must be >0 and < leaseMs (${leaseMs})`);
    }
    this.transport = transport;
    this.push = push;
    this.flags = flags || push.flags || null;
    this.leaseMs = leaseMs;
    this.renewIntervalMs = renewIntervalMs;
    this.reprobeBackoffMs = reprobeBackoffMs.slice();
    this.reprobeJitterRatio = reprobeJitterRatio;
    this.manageFlags = Boolean(manageFlags && this.flags);
    this.slotPerPeer = slotPerPeer;
    this.nowMono = nowMono || (() => performance.now());
    this.random = random;

    this.subscriptions = new Map();
    this.activeKey = null;
    this.seq = 0;
    this._queue = Promise.resolve();
    this._rebindImmediate = null;
    this._disposed = false;

    this.stats = {
      bindsAttempted: 0,
      bindsVerified: 0,
      bindRefusals: 0,
      headerLossCount: 0,
      renewalsAttempted: 0,
      renewalsVerified: 0,
      discardedStaleEpoch: 0,
      reprobesScheduled: 0,
      rebindsTriggered: 0,
      authErrors: 0,
      seqs: [],
    };

    if (this.manageFlags) this.flags.setBindingManaged('game5c', true);
    this._bindListeners();
  }

  _bindListeners() {
    this._onFlagsTransitionBound = (t) => this._onFlagsTransition(t);
    if (this.flags) this.flags.on('transition', this._onFlagsTransitionBound);

    this._onPushGroupBound = (g) => this._onPushGroup(g);
    if (this.push && typeof this.push.on === 'function') {
      this.push.on('group', this._onPushGroupBound);
    }
  }

  _enqueue(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.then(() => undefined, () => undefined);
    return run;
  }

  _peer() {
    const epoch = typeof this.push.epoch === 'number' ? this.push.epoch : 0;
    const hasOwnToken = Object.prototype.hasOwnProperty.call(this.push, 'token5') || 'token5' in Object(this.push);
    const token = hasOwnToken
      ? this.push.token5
      : (this.flags && this.flags.tableLink.on ? this.flags.tableLink.token : null);
    return { epoch, token: token || null, state: this.push.state };
  }

  _resourceFor(entry) { return entry.resource || 'game5c'; }

  _clearBindingState(entry) {
    if (!entry) return;
    entry.bound = false;
    entry.boundToken = null;
    entry.boundEpoch = null;
    entry.leaseExpiresAtMono = 0;
  }

  _canBindNow(entry, opts = {}) {
    if (this._disposed) return { ok: false, reason: 'ledger_disposed' };
    if (!entry || !entry.desired) return { ok: false, reason: 'not_desired' };
    if (this.slotPerPeer === 1 && entry.key !== this.activeKey) return { ok: false, reason: 'slot_not_focused' };

    const peer = this._peer();
    if (!peer.token) return { ok: false, reason: 'no_peer_token' };
    if (peer.state !== undefined && !['open', 'ready'].includes(peer.state)) {
      return { ok: false, reason: 'push_not_open', pushState: peer.state };
    }
    if (this.flags && this.flags.authBlocked) return { ok: false, reason: 'auth_blocked' };

    if (!opts.forceProbe && this.flags) {
      const res = this._resourceFor(entry);
      if (this.flags.push[res] === false) return { ok: false, reason: 'push_off' };
      if (this.flags.tableLink.known && !this.flags.tableLink.on) return { ok: false, reason: 'table_push_off' };
    }
    return { ok: true, peer };
  }

  bind(key, opts = {}) {
    if (!key || typeof key !== 'string') throw new Error('BindingLedger.bind requires string key');
    if (this._disposed) return Promise.resolve({ key, bound: false, verified: false, reason: 'ledger_disposed' });

    const path = opts.path || ('/api/369tables/backgammon/' + String(key).split(':').slice(1).join(':'));
    let entry = this.subscriptions.get(key);
    if (!entry) {
      entry = {
        key,
        path,
        resource: opts.resource || 'game5c',
        desired: true,
        bound: false,
        boundToken: null,
        boundEpoch: null,
        lastTag: null,
        lastSeq: 0,
        lastBoundAtMono: 0,
        leaseExpiresAtMono: 0,
        backoffStep: 0,
        renewTimer: null,
        reprobeTimer: null,
      };
      this.subscriptions.set(key, entry);
    } else {
      entry.path = path;
      entry.desired = true;
    }

    if (opts.focus !== false) {
      const prevKey = this.activeKey;
      this.activeKey = key;
      if (prevKey && prevKey !== key) {
        this._stopLeaseTimer(this.subscriptions.get(prevKey));
        this._stopReprobeTimer(this.subscriptions.get(prevKey));
        const prev = this.subscriptions.get(prevKey);
        if (prev) this._clearBindingState(prev);
      }
      if (this.manageFlags) this.flags.enableResource(this._resourceFor(entry));
    }

    const reason = opts.reason || 'explicit_bind';
    return this._enqueue(() => this._doBind(entry, reason, opts));
  }

  rebind(opts = {}) {
    const key = opts.key || this.activeKey;
    if (!key) return Promise.resolve({ bound: false, verified: false, reason: 'no_active_key' });
    return this.bind(key, { ...opts, reason: opts.reason || 'explicit_rebind' });
  }

  async focus(key) {
    const entry = this.subscriptions.get(key);
    if (!entry) throw new Error(`focus: unknown binding key ${key}`);
    return this.bind(key, { path: entry.path, focus: true, reason: 'focus' });
  }

  unbind(key) {
    const entry = this.subscriptions.get(key);
    if (!entry) return;
    entry.desired = false;
    this._clearBindingState(entry);
    this._stopLeaseTimer(entry);
    this._stopReprobeTimer(entry);
    this.subscriptions.delete(key);
    if (this.activeKey === key) {
      const next = this.subscriptions.keys().next();
      this.activeKey = next.done ? null : next.value;
    }
    if (this.manageFlags && !this.activeKey) this.flags.disableResource('game5c');
  }

  getEntry(key = this.activeKey) { return key ? this.subscriptions.get(key) || null : null; }

  activeRenewalTimers() {
    let n = 0;
    for (const e of this.subscriptions.values()) if (e.renewTimer) n += 1;
    return n;
  }

  activeReprobeTimers() {
    let n = 0;
    for (const e of this.subscriptions.values()) if (e.reprobeTimer) n += 1;
    return n;
  }

  _scheduleLeaseTimer(entry) {
    this._stopLeaseTimer(entry);
    if (this._disposed || !entry.desired || entry.key !== this.activeKey) return;
    entry.renewTimer = setTimeout(() => {
      entry.renewTimer = null;
      if (this._disposed || !entry.desired) return;
      this._enqueue(() => this._doBind(entry, 'lease_renew', {})).catch(() => {});
    }, this.renewIntervalMs);
    entry.renewTimer.unref?.();
  }

  _stopLeaseTimer(entry) {
    if (entry && entry.renewTimer) {
      clearTimeout(entry.renewTimer);
      entry.renewTimer = null;
    }
  }

  _stopAllLeaseTimers() {
    for (const e of this.subscriptions.values()) this._stopLeaseTimer(e);
  }

  _stopReprobeTimer(entry) {
    if (entry && entry.reprobeTimer) {
      clearTimeout(entry.reprobeTimer);
      entry.reprobeTimer = null;
    }
  }

  _stopAllReprobeTimers() {
    for (const e of this.subscriptions.values()) this._stopReprobeTimer(e);
  }

  _scheduleReprobe(entry) {
    this._stopReprobeTimer(entry);
    if (this._disposed || !entry.desired || entry.key !== this.activeKey) return;
    if (this.flags && (this.flags.authBlocked || this.flags.push[entry.resource] === false ||
      (this.flags.tableLink.known && !this.flags.tableLink.on))) return;

    const idx = Math.min(entry.backoffStep, this.reprobeBackoffMs.length - 1);
    const base = this.reprobeBackoffMs[idx];
    entry.backoffStep += 1;
    const jitter = 1 + ((this.random() * 2) - 1) * this.reprobeJitterRatio;
    const delay = Math.max(25, Math.round(base * jitter));
    this.stats.reprobesScheduled += 1;

    entry.reprobeTimer = setTimeout(() => {
      entry.reprobeTimer = null;
      if (this._disposed || !entry.desired) return;
      const chk = this._canBindNow(entry, {});
      if (!chk.ok) {

        if (chk.reason === 'push_not_open' || chk.reason === 'no_peer_token') this._scheduleReprobe(entry);
        return;
      }
      this._enqueue(() => this._doBind(entry, 'header_loss_reprobe', {})).catch(() => {});
    }, delay);
    entry.reprobeTimer.unref?.();
  }

  async _doBind(entry, reason, opts = {}) {
    if (this._disposed || !entry.desired) return { key: entry.key, bound: false, verified: false, reason: 'ledger_disposed_or_undesired' };
    const chk = this._canBindNow(entry, opts);
    if (!chk.ok) {
      if (reason === 'lease_renew') this._stopLeaseTimer(entry);
      if (chk.reason === 'push_off' || chk.reason === 'table_push_off') {
        this._stopLeaseTimer(entry);
        this._stopReprobeTimer(entry);
      }
      return { key: entry.key, bound: false, verified: false, reason: chk.reason, pushState: chk.pushState || null };
    }

    const { peer } = chk;
    const myEpoch = peer.epoch;
    const token5 = peer.token;
    if (entry.boundToken !== token5 || entry.boundEpoch !== myEpoch) {
      this._clearBindingState(entry);
    }
    const seq = ++this.seq;
    const isRenewal = reason === 'lease_renew';
    if (isRenewal) this.stats.renewalsAttempted += 1;
    this.stats.bindsAttempted += 1;
    this.stats.seqs.push(seq);

    let res = null;
    let networkError = null;
    try {
      res = await this.transport.get(entry.path, {
        headers: { 'X-Table-Link': token5, 'X-Game-Seq': String(seq) },
        timeoutMs: opts.timeoutMs,
      });
    } catch (e) {
      networkError = String((e && e.message) || e);
    }

    if (this._disposed || !entry.desired) {
      return { key: entry.key, bound: false, verified: false, discarded: true, reason: 'ledger_disposed_after_get', seq, status: res ? res.status : 0 };
    }

    const nowPeer = this._peer();
    if (nowPeer.epoch !== myEpoch || nowPeer.token !== token5) {
      this.stats.discardedStaleEpoch += 1;

      if (entry.boundToken === token5 || entry.boundEpoch === myEpoch || !entry.bound) this._clearBindingState(entry);
      this.emit('stale-epoch-discarded', { key: entry.key, seq, reqEpoch: myEpoch, nowEpoch: nowPeer.epoch, reason });
      return { key: entry.key, bound: false, verified: false, discarded: true, reason: 'stale_epoch', seq, epoch: myEpoch, status: res ? res.status : 0 };
    }

    const stillOk = this._canBindNow(entry, opts);
    if (!stillOk.ok) {
      this._clearBindingState(entry);
      this._stopLeaseTimer(entry);
      return { key: entry.key, bound: false, verified: false, discarded: true, reason: 'push_state_changed_mid_flight', cause: stillOk.reason, seq, epoch: myEpoch, status: res ? res.status : 0 };
    }

    const status = res ? res.status : 0;
    const headers = (res && res.headers) || {};
    const echoed = headers['x-table-link'] || headers['X-Table-Link'] || null;
    const tag = headers['x-table-tag'] || headers['X-Table-Tag'] || null;
    const verified = status === 200 && echoed === token5 && typeof tag === 'string' && tag.length > 0;

    let json = null;
    try { json = res && typeof res.json === 'function' ? res.json() : (res && res.body !== undefined ? res.body : null); } catch (_) {}
    const game = json && json.game && typeof json.game === 'object' ? json.game : (json && Array.isArray(json.games) ? json : null);

    if (verified) {
      const tDone = this.nowMono();
      entry.bound = true;
      entry.boundToken = token5;
      entry.boundEpoch = myEpoch;
      entry.lastTag = tag;
      entry.lastSeq = seq;
      entry.lastBoundAtMono = tDone;
      entry.leaseExpiresAtMono = tDone + this.leaseMs;
      entry.backoffStep = 0;
      this._stopReprobeTimer(entry);
      this.stats.bindsVerified += 1;
      if (isRenewal) this.stats.renewalsVerified += 1;

      if (this.manageFlags) this.flags.reportBindHealthy(this._resourceFor(entry));
      this._scheduleLeaseTimer(entry);

      const out = { key: entry.key, bound: true, verified: true, seq, tag, token: token5, epoch: myEpoch, status, game, reason, leaseMs: this.leaseMs, leaseExpiresAtMono: entry.leaseExpiresAtMono };
      this.emit('bound', out);
      return out;
    }

    this._clearBindingState(entry);
    this._stopLeaseTimer(entry);
    this.stats.bindRefusals += 1;

    if (status === 401 || status === 403) {
      this.stats.authErrors += 1;
      if (this.flags) this.flags.setAuthBlocked(true);
      this._stopAllReprobeTimers();
      if (typeof this.push.handleAuthFailure === 'function') {
        try { this.push.handleAuthFailure(status); } catch (_) {}
      }
      this.emit('auth-error', { key: entry.key, status, seq });
      return { key: entry.key, bound: false, verified: false, seq, status, reason: 'auth_error', error: (json && json.error) || 'unauthorized' };
    }

    const resName = this._resourceFor(entry);
    if (this.flags && this.flags.push[resName] !== false) this.stats.headerLossCount += 1;
    if (this.manageFlags) {
      this.flags.reportBindHeaderLoss(resName, networkError ? 'bind_network_error' : (status !== 200 ? 'bind_non200_' + status : 'missing_bind_headers'));
    }
    this._scheduleReprobe(entry);

    return {
      key: entry.key, bound: false, verified: false, seq, tag: tag || null, echoedLink: echoed || null,
      token: token5, epoch: myEpoch, status, game, reason: networkError ? 'network_error' : 'headers_not_verified',
      error: networkError || (json && json.error) || null,
    };
  }

  _scheduleImmediateRebind(reason) {
    if (this._disposed || this._rebindImmediate) return;
    this._rebindImmediate = setImmediate(() => {
      this._rebindImmediate = null;
      if (this._disposed || !this.activeKey) return;
      this.stats.rebindsTriggered += 1;
      const key = this.activeKey;
      this.bind(key, { reason }).catch(() => {});
    });
    if (this._rebindImmediate && typeof this._rebindImmediate.unref === 'function') this._rebindImmediate.unref();
  }

  _onFlagsTransition(t) {
    if (this._disposed) return;
    if (t.kind === 'gameOff5c') {
      this._stopAllLeaseTimers();
      this._stopAllReprobeTimers();
      for (const e of this.subscriptions.values()) this._clearBindingState(e);
      return;
    }
    if (t.kind === 'tableLink5' && t.tablePushOn === false) {
      this._stopAllLeaseTimers();
      this._stopAllReprobeTimers();
      for (const e of this.subscriptions.values()) this._clearBindingState(e);
      return;
    }
    if (t.kind === 'gameOn5c') {

      this._scheduleImmediateRebind('gameOn5c');
      return;
    }
    if (t.kind === 'tableLink5' && t.tablePushOn === true && t.tokenChanged) {
      this._stopAllLeaseTimers();
      this._stopAllReprobeTimers();
      for (const e of this.subscriptions.values()) this._clearBindingState(e);
      this._scheduleImmediateRebind('tableLink_token_restore');
    }
  }

  _onPushGroup(g) {
    if (this._disposed || !this.activeKey) return;
    if (g && typeof g.epoch === 'number' && g.epoch !== this.push.epoch) return;
    const entry = this.subscriptions.get(this.activeKey);
    if (!entry) return;

    const chk = this._canBindNow(entry, {});
    if (!chk.ok) {
      this._stopAllLeaseTimers();
      this._stopAllReprobeTimers();
      this._clearBindingState(entry);
      return;
    }

    const alreadyHealthyOnPeer =
      entry.bound &&
      entry.boundToken === chk.peer.token &&
      entry.boundEpoch === chk.peer.epoch &&
      !(this.flags && this.flags.degraded.has(this._resourceFor(entry))) &&
      !(this.flags && this.flags.pendingRebind.has(this._resourceFor(entry)));

    if (!alreadyHealthyOnPeer) this._scheduleImmediateRebind('push_group_sync');
  }

  async dispose() {
    if (this._disposed) return;
    this._disposed = true;
    if (this._rebindImmediate) { clearImmediate(this._rebindImmediate); this._rebindImmediate = null; }
    this._stopAllLeaseTimers();
    this._stopAllReprobeTimers();
    if (this.flags && this._onFlagsTransitionBound) this.flags.removeListener('transition', this._onFlagsTransitionBound);
    if (this.push && this._onPushGroupBound && typeof this.push.removeListener === 'function') this.push.removeListener('group', this._onPushGroupBound);
    this.subscriptions.clear();
    this.activeKey = null;
    this.removeAllListeners();
  }
}

module.exports = { BindingLedger };
