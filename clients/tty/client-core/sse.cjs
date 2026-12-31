'use strict';

const http = require('http');
const https = require('https');
const { URL } = require('url');
const { EventEmitter } = require('events');
const { isLoopbackHostname } = require('./transport.cjs');

const TRAILING_GROUP_EVENTS = new Set([
  'tableLink5', 'gameOn5c', 'gameOff5c',
  'accountOn', 'accountOff', 'loungeOn', 'loungeOff', 'noticeOn', 'noticeOff',
]);

class SSEParser {
  constructor({ onEvent, onComment, onOverflow, maxBufferBytes = 2 * 1024 * 1024 } = {}) {
    this.onEvent = onEvent || (() => {});
    this.onComment = onComment || (() => {});
    this.onOverflow = onOverflow || (() => {});
    this.maxBufferBytes = maxBufferBytes;
    this.decoder = new (require('util').TextDecoder)('utf-8', { fatal: false });
    this.textBuf = '';
    this.eventType = '';
    this.dataLines = [];
    this.lastEventId = '';
    this.retryMs = null;
    this.counts = { events: 0, comments: 0, bytes: 0, overflows: 0 };
  }

  feed(chunk) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    this.counts.bytes += buf.length;
    this.textBuf += this.decoder.decode(buf, { stream: true });
    this._drain(false);
  }

  end() {
    this.textBuf += this.decoder.decode(Buffer.alloc(0));
    this._drain(true);

    this.textBuf = '';
    this.eventType = '';
    this.dataLines = [];
  }

  _drain(isEnd) {
    while (this.textBuf.length > 0) {
      let idx = -1, termLen = 0;
      for (let i = 0; i < this.textBuf.length; i++) {
        const ch = this.textBuf[i];
        if (ch === '\n') { idx = i; termLen = 1; break; }
        if (ch === '\r') {
          if (i + 1 === this.textBuf.length && !isEnd) return;
          idx = i; termLen = (this.textBuf[i + 1] === '\n') ? 2 : 1; break;
        }
      }
      if (idx === -1) {
        if (!isEnd) {
          if (Buffer.byteLength(this.textBuf, 'utf8') > this.maxBufferBytes) {
            this.counts.overflows += 1;
            this.textBuf = '';
            this.onOverflow('sse line exceeded maxBufferBytes');
          }
          return;
        }
        const line = this.textBuf;
        this.textBuf = '';
        this._line(line);
        return;
      }
      const line = this.textBuf.slice(0, idx);
      this.textBuf = this.textBuf.slice(idx + termLen);
      this._line(line);
    }
  }

  _line(line) {
    if (line === '') { this._dispatch(); return; }
    if (line[0] === ':') {
      this.counts.comments += 1;
      this.onComment(line.slice(1));
      return;
    }
    let field, value;
    const colon = line.indexOf(':');
    if (colon === -1) { field = line; value = ''; }
    else {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
    }
    if (field === 'event') this.eventType = value;
    else if (field === 'data') this.dataLines.push(value);
    else if (field === 'id') { if (!value.includes('\0')) this.lastEventId = value; }
    else if (field === 'retry') {
      if (/^\d+$/.test(value)) this.retryMs = Number(value);
    }
  }

  _dispatch() {
    if (this.dataLines.length > 0) {
      const ev = { event: this.eventType || 'message', data: this.dataLines.join('\n'), id: this.lastEventId };
      this.counts.events += 1;
      this.onEvent(ev);
    }
    this.eventType = '';
    this.dataLines = [];
  }
}

class SseStream extends EventEmitter {
  constructor({
    baseUrl,
    transport = null,
    path = '/api/369tables/social/events',
    watchdogMs = 46000,
    closeGraceMs = 500,
    extraHeaders = {},
    requestImpl = null,
    allowLive = false,
    maxBufferBytes = 2 * 1024 * 1024,
  } = {}) {
    super();
    if (!baseUrl) throw new Error('SseStream baseUrl required');
    this.baseUrl = new URL(baseUrl).origin;
    this.url = new URL(path, this.baseUrl);
    if (this.url.origin !== this.baseUrl) throw new Error('SseStream path must stay on baseUrl origin');
    this.transport = transport;
    this.allowLive = Boolean(allowLive);
    this._assertUrlAllowed(this.url);

    this.path = path;
    this.watchdogMs = watchdogMs;
    this.closeGraceMs = closeGraceMs;
    this.extraHeaders = { ...extraHeaders };
    this.requestImpl = requestImpl;
    this.maxBufferBytes = maxBufferBytes;

    this.epoch = 0;
    this.req = null;
    this.res = null;
    this.parser = null;
    this.watchdogTimer = null;
    this._closeGraceTimer = null;
    this._closePending = null;
    this._group = null;
    this.connected = false;
    this.closed = true;
    this.status = null;
    this.lastByteAt = 0;
    this.bytesIn = 0;
    this.eventsIn = 0;
    this.parserEvents = [];
    this.lastCloseReason = null;
  }

  _assertUrlAllowed(url) {
    if (this.transport) {
      if (url.origin !== this.transport.baseUrl) {
        throw new Error(`SseStream guard: url origin ${url.origin} != transport baseUrl ${this.transport.baseUrl}`);
      }
      this.transport.assertAllowed(url);
      return true;
    }
    if (isLoopbackHostname(url.hostname)) return true;
    if (this.allowLive && url.protocol === 'https:' && url.origin === this.baseUrl) return true;
    throw new Error(`SseStream guard: non-loopback host "${url.hostname}" blocked without allowLive:true`);
  }

  connect() {
    this._assertUrlAllowed(this.url);
    for (const k of Object.keys(this.extraHeaders)) {
      const lk = k.toLowerCase();
      if (lk === 'origin' || lk === 'sec-fetch-site') throw new Error(`SseStream guard: forbidden header ${k}`);
      if (lk === 'host') throw new Error('SseStream guard: caller-supplied Host header refused');
    }

    if (!this.closed) {

      this._finalizeClose('superseded_by_connect');
    }

    const myEpoch = ++this.epoch;
    this.closed = false;
    this._endedEmitted = false;
    this.connected = false;
    this.status = null;
    this.parserEvents = [];
    this.eventsIn = 0;
    this.bytesIn = 0;
    this._group = null;
    this._closePending = null;

    const headers = { Accept: 'text/event-stream', 'Cache-Control': 'no-cache' };
    for (const [k, v] of Object.entries(this.extraHeaders)) headers[k] = String(v);
    if (this.transport && this.transport.jar) {
      if (!this.transport.jar.loaded) { try { this.transport.jar.load(); } catch (_) {} }
      const cookie = this.transport.jar.header();
      if (cookie) headers['Cookie'] = cookie;
    }

    this.parser = new SSEParser({
      maxBufferBytes: this.maxBufferBytes,
      onOverflow: () => {
        if (this.epoch !== myEpoch || this.closed) return;
        this.close('sse_buffer_overflow');
      },
      onEvent: (ev) => {
        if (this.epoch !== myEpoch || this.closed) return;
        this.eventsIn += 1;
        this.parserEvents.push(ev);

        let groupJustCompleted = false;
        let abortCloseDeferral = false;
        if (ev.event === 'ready' || ev.event === 'pulse') {
          if (this._group && !this._group.complete && this._closePending) abortCloseDeferral = true;
          this._group = { id: ev.id, seen: 1, complete: false };
        } else if (this._group && !this._group.complete) {
          if (ev.id === this._group.id && TRAILING_GROUP_EVENTS.has(ev.event)) {
            this._group.seen += 1;
            if (this._group.seen === 6) {
              this._group.complete = true;
              groupJustCompleted = true;
            }
          } else {
            this._group.complete = true;
            if (this._closePending) abortCloseDeferral = true;
          }
        }

        this.emit('event', { ...ev, epoch: myEpoch });

        if (groupJustCompleted && this.epoch === myEpoch) {
          this.emit('groupComplete', { id: ev.id, epoch: myEpoch, frames: this._group.seen });
        }
        if (this._closePending && (groupJustCompleted || abortCloseDeferral) && this.epoch === myEpoch && !this.closed) {
          const reason = this._closePending.reason;
          this._closePending = null;
          clearTimeout(this._closeGraceTimer);
          this._closeGraceTimer = null;
          queueMicrotask(() => {
            if (this.epoch === myEpoch && !this.closed) this._finalizeClose(reason);
          });
        }
      },
    });

    const mod = this.url.protocol === 'https:' ? https : http;
    const reqOpts = {
      hostname: this.url.hostname.replace(/^\[|\]$/g, ''),
      port: Number(this.url.port || (this.url.protocol === 'https:' ? 443 : 80)),
      path: this.url.pathname + this.url.search,
      method: 'GET',
      headers,
      agent: false,
    };

    const onResponse = (res) => {
      if (this.epoch !== myEpoch || this.closed) { try { res.destroy(); } catch (_) {} return; }
      this.status = res.statusCode;
      this.res = res;
      this.emit('response', { epoch: myEpoch, status: res.statusCode, headers: res.headers });

      if (res.statusCode !== 200) {
        const chunks = [];
        let size = 0;
        res.on('data', c => {
          if (size < 65536) { chunks.push(Buffer.from(c)); size += c.length; }
        });
        res.on('end', () => {
          if (this.epoch !== myEpoch || this.closed) return;
          const bodySnippet = Buffer.concat(chunks).toString('utf8').slice(0, 500);
          const retryAfter = res.headers && res.headers['retry-after'] ? Number(res.headers['retry-after']) : null;
          this.emit('non200', { epoch: myEpoch, status: res.statusCode, retryAfter: Number.isFinite(retryAfter) ? retryAfter : null, bodySnippet });
          if (!this.closed) this._finalizeClose(`non200_${res.statusCode}`);
        });
        res.on('error', () => { if (this.epoch === myEpoch && !this.closed) this._finalizeClose('non200_error'); });
        return;
      }

      this.connected = true;
      this.lastByteAt = Date.now();
      this._armWatchdog(myEpoch);
      res.on('data', chunk => {
        if (this.epoch !== myEpoch || this.closed) return;
        this.lastByteAt = Date.now();
        this.bytesIn += chunk.length;
        this._armWatchdog(myEpoch);
        try {
          this.parser.feed(chunk);
        } catch (err) {
          this.emit('parseError', { epoch: myEpoch, error: String((err && err.message) || err) });
          this.close('parser_error');
        }
      });
      const endHandler = (reason) => () => {
        if (this.epoch !== myEpoch || this.closed || this._endedEmitted) return;
        this._endedEmitted = true;
        try { this.parser.end(); } catch (_) {}
        if (!this.closed) {
          this.emit('end', { epoch: myEpoch, reason });
          if (!this.closed) this._finalizeClose(reason);
        }
      };
      res.on('end', endHandler('server_end'));
      res.on('close', endHandler('socket_close'));
      res.on('error', (err) => {
        if (this.epoch !== myEpoch || this.closed || this._endedEmitted) return;
        this._endedEmitted = true;
        this.emit('end', { epoch: myEpoch, reason: 'socket_error', error: String((err && err.message) || err) });
        if (!this.closed) this._finalizeClose('socket_error');
      });
    };

    this.emit('connecting', { epoch: myEpoch });
    try {
      this.req = this.requestImpl
        ? this.requestImpl(mod, reqOpts, onResponse)
        : mod.request(reqOpts, onResponse);
    } catch (err) {
      this.emit('end', { epoch: myEpoch, reason: 'connect_throw', error: String((err && err.message) || err) });
      this._finalizeClose('connect_throw');
      return;
    }

    this.req.on('error', err => {
      if (this.epoch !== myEpoch || this.closed || this._endedEmitted) return;
      this._endedEmitted = true;
      this.emit('end', { epoch: myEpoch, reason: 'req_error', error: String((err && err.message) || err) });
      if (!this.closed) this._finalizeClose('req_error');
    });
    this.req.end();
  }

  _armWatchdog(myEpoch) {
    clearTimeout(this.watchdogTimer);
    if (!this.watchdogMs || this.watchdogMs <= 0) return;
    this.watchdogTimer = setTimeout(() => {
      if (this.epoch !== myEpoch || this.closed) return;
      this.emit('watchdog', { epoch: myEpoch, silentMs: Date.now() - this.lastByteAt });
      if (!this.closed) this.close('watchdog_timeout');
    }, this.watchdogMs);
    this.watchdogTimer.unref?.();
  }

  _destroyHandles() {
    clearTimeout(this.watchdogTimer);
    this.watchdogTimer = null;
    clearTimeout(this._closeGraceTimer);
    this._closeGraceTimer = null;
    this._closePending = null;
    this.connected = false;
    if (this.res) { try { this.res.destroy(); } catch (_) {} this.res = null; }
    if (this.req) { try { this.req.destroy(); } catch (_) {} this.req = null; }
  }

  _finalizeClose(reason) {
    if (this.closed && !this.req && !this.res) {
      this.lastCloseReason = reason || this.lastCloseReason;
      return;
    }
    const prevClosed = this.closed;
    this.lastCloseReason = reason;
    this._destroyHandles();
    this.closed = true;
    if (!prevClosed) this.emit('closed', { epoch: this.epoch, reason });
  }

  close(reason = 'closed', opts = {}) {
    this.lastCloseReason = reason;
    if (this.closed) return { closed: true, deferred: false };
    if (opts.force || !this._group || this._group.complete) {
      this._finalizeClose(reason);
      return { closed: true, deferred: false };
    }

    if (!this._closePending) {
      this._closePending = { reason, requestedAt: Date.now() };
      this.emit('closeDeferred', { epoch: this.epoch, reason, framesSeen: this._group.seen, closeGraceMs: this.closeGraceMs });
      this._closeGraceTimer = setTimeout(() => {
        this._closeGraceTimer = null;
        if (!this.closed) this._finalizeClose(this._closePending ? this._closePending.reason : reason);
      }, Math.max(10, this.closeGraceMs));
      this._closeGraceTimer.unref?.();
    }
    return { closed: false, deferred: true, framesSeen: this._group.seen };
  }
}

module.exports = { SSEParser, SseStream, TRAILING_GROUP_EVENTS };
