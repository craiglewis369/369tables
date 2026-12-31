'use strict';

const { EventEmitter } = require('events');

class SessionManager extends EventEmitter {
  constructor({ transport, jar, onStateChange = null }) {
    super();
    if (!transport) throw new Error('SessionManager requires transport');
    this.transport = transport;
    this.jar = jar || transport.jar || null;
    if (!this.jar) throw new Error('SessionManager requires a cookie jar');
    this.status = 'unknown';
    this.account = null;
    this.lastError = null;
    this._loginPromise = null;
    this._onStateChange = onStateChange;
  }

  get loginCount() { return this.transport.stats ? this.transport.stats.loginCount : 0; }

  _setStatus(status, account = this.account, extra = {}) {
    const prev = this.status;
    this.status = status;
    this.account = account || null;
    const info = { status, prevStatus: prev, account: this.account, loginCount: this.loginCount, ...extra };
    if (typeof this._onStateChange === 'function') {
      try { this._onStateChange(info); } catch (_) {}
    }
    this.emit('state', info);
    return info;
  }

  markNeedsAuth(httpStatus = null, error = 'unauthorized') {
    this.lastError = error;
    this._setStatus('needsAuth', null, { httpStatus, error });
    return { ok: false, status: 'needsAuth', httpStatus, error };
  }

  async restore(opts = {}) {

    this.jar.load();
    if (!this.jar.hasSession()) {
      this._setStatus('no_cookie', null);
      return { ok: false, status: 'no_cookie', loginCount: this.loginCount, cookieFileMode: this.jar.modeString() };
    }
    this._setStatus('restoring', this.account);
    try {
      const s = await this.transport.get('/api/369tables/session', { unbound: true, timeoutMs: opts.timeoutMs });
      const j = s.json();
      if (s.status === 200 && j && j.ok) {
        const acct = j.account || j.user || null;
        this.lastError = null;
        this._setStatus('ok', acct, { httpStatus: s.status });
        return { ok: true, status: 'ok', account: acct, httpStatus: s.status, loginCount: this.loginCount, cookieFileMode: this.jar.modeString() };
      }
      if (s.status === 401 || s.status === 403) {
        this.lastError = (j && j.error) || 'session_unauthorized';
        this._setStatus('needsAuth', null, { httpStatus: s.status, error: this.lastError });
        return { ok: false, status: 'needsAuth', httpStatus: s.status, error: this.lastError, loginCount: this.loginCount };
      }
      this._setStatus('http_error', null, { httpStatus: s.status });
      return { ok: false, status: 'http_error', httpStatus: s.status, error: (j && j.error) || 'session_http_error', loginCount: this.loginCount };
    } catch (e) {
      const msg = String((e && e.message) || e);
      this.lastError = msg;
      this._setStatus('network_error', null, { error: msg });
      return { ok: false, status: 'network_error', error: msg, loginCount: this.loginCount };
    }
  }

  checkSession(opts = {}) { return this.restore(opts); }

  async login(username, password, opts = {}) {

    if (typeof username !== 'string' || !username || typeof password !== 'string' || !password) {
      return { ok: false, status: 'needsAuth', error: 'username_and_password_required' };
    }
    if (this._loginPromise) return this._loginPromise;
    this._loginPromise = this._doLogin(username, password, opts)
      .finally(() => { this._loginPromise = null; });
    return this._loginPromise;
  }

  async _doLogin(username, password, opts = {}) {
    this.jar.load();
    try {
      const r = await this.transport.post('/api/369tables/login', { username, password }, { timeoutMs: opts.timeoutMs });
      const j = r.json();
      if (r.status !== 200 || !j || !j.ok || !this.jar.hasSession()) {
        const err = (j && j.error) || 'login_failed';
        this.lastError = err;
        this._setStatus('needsAuth', null, { httpStatus: r.status, error: err });
        return { ok: false, status: 'needsAuth', httpStatus: r.status, error: err, loginCount: this.loginCount };
      }
      const s = await this.transport.get('/api/369tables/session', { unbound: true, timeoutMs: opts.timeoutMs });
      const sj = s.json();
      if (s.status === 200 && sj && sj.ok) {
        this.lastError = null;
        this._setStatus('ok', sj.account || sj.user || null, { httpStatus: s.status });
        return {
          ok: true,
          status: 'ok',
          account: sj.account || sj.user || null,
          loginStatus: r.status,
          sessionStatus: s.status,
          loginCount: this.loginCount,
          loginRewardsGranted: j.loginReward || j.rewards || null,
        };
      }
      const st = s.status === 401 || s.status === 403 ? 'needsAuth' : 'network_error';
      this._setStatus(st, null, { httpStatus: s.status });
      return { ok: false, status: st, httpStatus: s.status, error: (sj && sj.error) || 'session_check_failed_after_login', loginCount: this.loginCount };
    } catch (e) {
      const msg = String((e && e.message) || e);
      this._setStatus('network_error', null, { error: msg });
      return { ok: false, status: 'network_error', error: msg, loginCount: this.loginCount };
    }
  }

  async logout(opts = {}) {
    this.jar.load();
    const hadSession = this.jar.hasSession();
    let httpStatus = null, serverOk = false;
    if (hadSession && opts.revoke !== false) {
      try {
        const r = await this.transport.post('/api/369tables/logout', {}, { timeoutMs: opts.timeoutMs });
        httpStatus = r.status;
        const j = r.json();
        serverOk = Boolean(j && j.ok);
      } catch (_) {
        httpStatus = 0;
      }
    }
    this.jar.clear();

    if (this.transport && this.transport.jar && this.transport.jar !== this.jar && typeof this.transport.jar.clear === 'function') {
      try { this.transport.jar.clear(); } catch (_) {}
    }
    this._setStatus('needsAuth', null);
    return {
      ok: (serverOk && httpStatus === 200) || !hadSession || opts.revoke === false,
      hadSession,
      httpStatus,
      localCookiePresentAfter: this.jar.hasSession(),
      cookieFileMode: this.jar.modeString(),
      loginCount: this.loginCount,
    };
  }
}

module.exports = { SessionManager };
