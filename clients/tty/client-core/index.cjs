'use strict';

const { EventEmitter } = require('events');
const { CookieJar, COOKIE_NAME, shouldEnforcePosixMode } = require('./cookie-jar.cjs');
const { Transport } = require('./transport.cjs');
const { SessionManager } = require('./session-manager.cjs');
const { SSEParser, SseStream } = require('./sse.cjs');
const { PushFlags, RESOURCES } = require('./flags.cjs');
const { PushConnection } = require('./push-connection.cjs');
const { BindingLedger } = require('./binding-ledger.cjs');

class ClientCore extends EventEmitter {
  constructor({
    baseUrl,
    cookieFile,
    allowPorts = null,
    allowLive = false,
    allowHosts = null,
    timeoutMs = 15000,
    onRequestLog = null,
    requestImpl = null,
  } = {}) {
    super();
    this.baseUrl = new (require('url').URL)(baseUrl).origin;
    this.cookieFile = require('path').resolve(cookieFile);
    this.jar = new CookieJar(this.cookieFile, this.baseUrl);
    this.transport = new Transport({
      baseUrl: this.baseUrl,
      jar: this.jar,
      allowPorts,
      allowHosts,
      allowLive,
      timeoutMs,
      onLog: onRequestLog,
      requestImpl,
    });
    this.session = new SessionManager({ transport: this.transport, jar: this.jar });
    this.session.on('state', info => this.emit('auth', info));
  }

  get lastAuthStatus() { return this.session.status; }
  get lastAuth() { return this.session.status; }

  async login(username, password) { return this.session.login(username, password); }
  async checkSession(opts) { return this.session.restore(opts); }
  async restore(opts) { return this.session.restore(opts); }
  async logout(opts) { return this.session.logout(opts); }

  get(p, opts) { return this.transport.get(p, opts); }
  post(p, body, opts) { return this.transport.post(p, body, opts); }

  openSse(opts = {}) {
    return new SseStream({
      baseUrl: this.baseUrl,
      transport: this.transport,
      watchdogMs: 46000,
      ...opts,
    });
  }
}

module.exports = {
  ClientCore,
  SessionManager,
  CookieJar,
  COOKIE_NAME,
  shouldEnforcePosixMode,
  Transport,
  SSEParser,
  SseStream,
  PushFlags,
  RESOURCES,
  PushConnection,
  BindingLedger,
};
