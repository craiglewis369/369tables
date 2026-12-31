'use strict';

const http = require('http');
const https = require('https');
const { URL } = require('url');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function normalizePort(u) {
  if (u.port) return Number(u.port);
  return u.protocol === 'https:' ? 443 : 80;
}

function isLoopbackHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  return LOOPBACK_HOSTS.has(h) || LOOPBACK_HOSTS.has(h.replace(/^\[|\]$/g, ''));
}

function normalizeOrigin(origin) {
  if (!origin) return null;
  return new URL(origin).origin;
}

class Transport {
  constructor({
    baseUrl,
    jar = null,
    allowPorts = null,
    allowHosts = null,
    allowLive = false,
    timeoutMs = 15000,
    onLog = null,
    requestImpl = null,
  } = {}) {
    if (!baseUrl) throw new Error('baseUrl required');
    const u = new URL(baseUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('only http/https supported');
    if (u.username || u.password) throw new Error('baseUrl must not embed credentials');
    this.baseUrl = u.origin;
    this.urlObj = u;
    this.allowPorts = allowPorts ? allowPorts.map(Number) : null;
    this.allowHosts = allowHosts ? allowHosts.map(h => String(h).toLowerCase()) : null;
    this.allowLive = Boolean(allowLive);
    this.jar = jar;
    this.timeoutMs = timeoutMs;
    this.onLog = onLog;
    this.requestImpl = requestImpl;

    if (isLoopbackHostname(u.hostname) || this.allowLive) {
      this.assertAllowed(u);
    }
    this.stats = {
      total: 0,
      loginCount: 0,
      byKey: Object.create(null),
      requests: [],
    };
  }

  assertAllowed(u) {
    const url = u instanceof URL ? u : new URL(String(u));
    const h = url.hostname.toLowerCase();
    const p = normalizePort(url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`transport guard: protocol "${url.protocol}" not allowed; request aborted before socket open`);
    }

    if (isLoopbackHostname(h)) {
      if (this.allowPorts && !this.allowPorts.includes(p)) {
        throw new Error(`transport guard: loopback port ${p} not in allowPorts (${this.allowPorts.join(',')}); request aborted before socket open`);
      }
      return true;
    }

    if (!this.allowLive) {
      throw new Error(`transport guard: non-loopback host "${h}" blocked by default loopback-only guard (explicit allowLive:true required); request aborted before socket open`);
    }
    if (url.protocol !== 'https:') {
      throw new Error(`transport guard: non-loopback host "${h}" requires https:; request aborted before socket open`);
    }
    if (url.origin !== this.baseUrl) {
      throw new Error(`transport guard: non-loopback origin ${url.origin} must equal configured baseUrl ${this.baseUrl}; request aborted before socket open`);
    }
    if (this.allowHosts && !this.allowHosts.includes(h)) {
      throw new Error(`transport guard: host "${h}" not in configured allowHosts (${this.allowHosts.join(',')}); request aborted before socket open`);
    }
    if (this.allowPorts && !this.allowPorts.includes(p)) {
      throw new Error(`transport guard: port ${p} not in allowPorts (${this.allowPorts.join(',')}); request aborted before socket open`);
    }
    return true;
  }

  _guardUrl(u) { return this.assertAllowed(u); }

  async request(method, reqPath, opts = {}) {
    const upperMethod = String(method || 'GET').toUpperCase();
    const url = new URL(reqPath, this.baseUrl);
    if (url.origin !== this.baseUrl) {
      throw new Error(`transport guard: cross-origin path ${url.origin} != ${this.baseUrl}; request aborted before socket open`);
    }
    this.assertAllowed(url);

    const headers = {};
    for (const [k, v] of Object.entries(opts.headers || {})) {
      const lk = k.toLowerCase();
      if (lk === 'origin' || lk === 'sec-fetch-site') {
        throw new Error(`transport guard: refusing to send forbidden header "${k}"`);
      }
      if (lk === 'host') {
        throw new Error('transport guard: refusing caller-supplied Host header');
      }
      if (opts.unbound && (lk === 'x-table-link' || lk === 'x-game-seq')) {
        continue;
      }
      if (v === undefined || v === null) continue;
      headers[k] = String(v);
    }

    if (this.jar && opts.loadJar !== false && !this.jar.loaded) {
      try { this.jar.load(); } catch (_) {}
    }

    let cookieVal = opts.cookie !== undefined ? opts.cookie : undefined;
    if (cookieVal === undefined && this.jar) cookieVal = this.jar.header();
    if (cookieVal) headers['Cookie'] = cookieVal;

    const bodyBuf = opts.body !== undefined && opts.body !== null
      ? (Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body), 'utf8'))
      : null;
    if (bodyBuf) {
      if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(bodyBuf.length);
    }

    if (opts.signal && opts.signal.aborted) {
      throw new Error(`aborted before request (${upperMethod} ${url.pathname})`);
    }

    const mod = url.protocol === 'https:' ? https : http;
    const timeoutMs = opts.timeoutMs || this.timeoutMs;
    const sentLink = headers['X-Table-Link'] || headers['x-table-link'] || null;
    const sentSeqRaw = headers['X-Game-Seq'] || headers['x-game-seq'] || null;

    const key = `${upperMethod} ${url.pathname}`;
    const t0 = Date.now();
    this.stats.total += 1;
    this.stats.byKey[key] = (this.stats.byKey[key] || 0) + 1;
    if (upperMethod === 'POST' && url.pathname === '/api/369tables/login') this.stats.loginCount += 1;

    return new Promise((resolve, reject) => {
      let settled = false;
      let req = null;
      const onAbort = () => {
        if (req && typeof req.destroy === 'function') req.destroy(new Error('aborted'));
      };

      const finishError = (err) => {
        if (settled) return;
        settled = true;
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
        const entry = {
          t: new Date(t0).toISOString(),
          method: upperMethod,
          path: url.pathname + url.search,
          status: 0,
          error: String((err && err.message) || err),
          durMs: Date.now() - t0,
          sentCookie: Boolean(cookieVal),
          sentXTableLink: Boolean(sentLink),
          sentXGameSeq: sentSeqRaw !== null ? Number(sentSeqRaw) : null,
          respXTableLink: null,
          respXTableTag: null,
        };
        this.stats.requests.push(entry);
        if (this.onLog) { try { this.onLog(entry); } catch (_) {} }
        reject(err);
      };

      const onResponse = (res) => {
        const chunks = [];
        res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('error', finishError);
        res.on('end', () => {
          if (settled) return;
          settled = true;
          if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          if (this.jar && res.headers && res.headers['set-cookie']) {
            this.jar.applySetCookie(res.headers['set-cookie'], url.origin);
          }
          const entry = {
            t: new Date(t0).toISOString(),
            method: upperMethod,
            path: url.pathname + url.search,
            status: res.statusCode,
            durMs: Date.now() - t0,
            reqBytes: bodyBuf ? bodyBuf.length : 0,
            respBytes: buf.length,
            sentCookie: Boolean(cookieVal),
            sentOrigin: false,
            sentSecFetchSite: false,
            sentXTableLink: Boolean(sentLink),
            sentXGameSeq: sentSeqRaw !== null ? Number(sentSeqRaw) : null,
            respXTableLink: (res.headers && res.headers['x-table-link']) || null,
            respXTableTag: (res.headers && res.headers['x-table-tag']) || null,
          };
          this.stats.requests.push(entry);
          if (this.onLog) { try { this.onLog(entry); } catch (_) {} }
          resolve({
            status: res.statusCode,
            headers: res.headers || {},
            text,
            bytes: buf,
            json() { try { return JSON.parse(text); } catch { return null; } },
          });
        });
      };

      try {
        const reqOpts = {
          hostname: url.hostname.replace(/^\[|\]$/g, ''),
          port: normalizePort(url),
          path: url.pathname + url.search,
          method: upperMethod,
          headers,
          agent: false,
          timeout: timeoutMs,
        };
        req = this.requestImpl
          ? this.requestImpl(mod, reqOpts, onResponse)
          : mod.request(reqOpts, onResponse);
      } catch (err) {
        finishError(err);
        return;
      }

      req.on('timeout', () => {
        req.destroy(new Error(`request timeout after ${timeoutMs}ms (${upperMethod} ${url.pathname})`));
      });
      req.on('error', finishError);
      if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }

  get(p, opts) { return this.request('GET', p, opts); }
  post(p, body, opts = {}) { return this.request('POST', p, { ...opts, body }); }
}

module.exports = { Transport, isLoopbackHostname, normalizeOrigin, normalizePort };
