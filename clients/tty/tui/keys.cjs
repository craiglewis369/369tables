'use strict';

const CSI_FINAL_RE = /^\x1b\[([0-9;?]*)([A-Za-z~@])/;

const KEY_MAP = {
  A: 'up', B: 'down', C: 'right', D: 'left',
  H: 'home', F: 'end',
};

const TILDE_MAP = {
  '1': 'home', '2': 'insert', '3': 'delete', '4': 'end', '5': 'pageup', '6': 'pagedown', '7': 'home', '8': 'end',
  '15': 'f5', '17': 'f6', '18': 'f7', '19': 'f8', '20': 'f9', '21': 'f10', '23': 'f11', '24': 'f12',
};

const SS3_MAP = {
  A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end',
  P: 'f1', Q: 'f2', R: 'f3', S: 'f4',
};

function decodeInputBuffer(input, { final = true } = {}) {
  const s = Buffer.isBuffer(input) ? input.toString('utf8') : String(input || '');
  const events = [];
  let i = 0;

  while (i < s.length) {
    const ch = s[i];
    if (ch === '\x1b') {

      if (s.startsWith('\x1b[200~', i)) {
        const end = s.indexOf('\x1b[201~', i + 6);
        if (end < 0) {
          if (!final) return { events, rest: s.slice(i) };
          events.push({ type: 'paste', text: s.slice(i + 6) });
          break;
        }
        events.push({ type: 'paste', text: s.slice(i + 6, end) });
        i = end + 6;
        continue;
      }
      if (i + 1 >= s.length) {
        if (!final) return { events, rest: s.slice(i) };
        events.push({ type: 'key', name: 'esc' });
        i += 1;
        continue;
      }
      const next = s[i + 1];
      if (next === '[') {
        const m = CSI_FINAL_RE.exec(s.slice(i));
        if (!m) {

          if (!final && /^\x1b\[[0-9;?]*$/.test(s.slice(i))) return { events, rest: s.slice(i) };

          if (!final) return { events, rest: s.slice(i) };
          events.push({ type: 'key', name: 'esc' });
          i += 1;
          continue;
        }
        const params = m[1];
        const fin = m[2];
        const raw = s.slice(i, i + m[0].length);
        if (params === '200' && fin === '~') {

          i += m[0].length;
          continue;
        }
        if (fin === '~') {
          const first = params.split(';')[0];
          events.push({ type: 'key', name: TILDE_MAP[first] || 'unknown', seq: raw });
        } else {
          events.push({ type: 'key', name: KEY_MAP[fin] || 'unknown', seq: raw });
        }
        i += m[0].length;
        continue;
      }
      if (next === 'O') {
        if (i + 2 >= s.length) {
          if (!final) return { events, rest: s.slice(i) };
          events.push({ type: 'key', name: 'esc' });
          i += 1;
          continue;
        }
        const code = s[i + 2];
        events.push({ type: 'key', name: SS3_MAP[code] || 'unknown', seq: s.slice(i, i + 3) });
        i += 3;
        continue;
      }

      events.push({ type: 'key', name: 'esc' });
      i += 1;
      continue;
    }

    if (ch === '\r') {
      if (s[i + 1] === '\n') i += 1;
      events.push({ type: 'key', name: 'enter' });
      i += 1;
      continue;
    }
    if (ch === '\n') {
      events.push({ type: 'key', name: 'enter' });
      i += 1;
      continue;
    }
    if (ch === '\t') { events.push({ type: 'key', name: 'tab' }); i += 1; continue; }
    if (ch === '\x7f' || ch === '\x08') { events.push({ type: 'key', name: 'backspace' }); i += 1; continue; }
    if (ch === '\x03') { events.push({ type: 'key', name: 'ctrl-c' }); i += 1; continue; }
    if (ch === '\x04') { events.push({ type: 'key', name: 'ctrl-d' }); i += 1; continue; }
    const cc = s.charCodeAt(i);
    if (cc < 0x20) {
      events.push({ type: 'key', name: 'ctrl', ch: String.fromCharCode(cc + 96) });
      i += 1;
      continue;
    }
    const cp = s.codePointAt(i);
    const str = String.fromCodePoint(cp);
    events.push({ type: 'key', name: 'char', ch: str });
    i += cp > 0xffff ? 2 : 1;
  }
  return { events, rest: '' };
}

class KeyDecoder {
  constructor({ onEvent = null, escTimeoutMs = 35 } = {}) {
    this.buf = '';
    this.onEvent = onEvent;
    this.escTimeoutMs = escTimeoutMs;
    this._timer = null;
  }

  _emit(ev) {
    if (typeof this.onEvent === 'function') {
      try { this.onEvent(ev); } catch (_) {}
    }
  }

  feed(chunk) {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    this.buf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
    const r = decodeInputBuffer(this.buf, { final: false });
    this.buf = r.rest || '';
    for (const ev of r.events) this._emit(ev);
    if (this.buf) {
      this._timer = setTimeout(() => {
        this._timer = null;
        const flushed = decodeInputBuffer(this.buf, { final: true });
        this.buf = '';
        for (const ev of flushed.events) this._emit(ev);
      }, this.escTimeoutMs);
      if (typeof this._timer.unref === 'function') this._timer.unref();
    }
  }

  dispose() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    this.buf = '';
  }
}

module.exports = { decodeInputBuffer, KeyDecoder };
