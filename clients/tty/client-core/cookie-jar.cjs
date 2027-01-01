'use strict';

const fs = require('fs');
const path = require('path');

const COOKIE_NAME = 'tables369_session';

function shouldEnforcePosixMode(platform = process.platform) {
  return platform !== 'win32';
}

function safeOrigin(o) {
  if (!o) return null;
  try { return new URL(o).origin; } catch { return null; }
}

class CookieJar {
  constructor(filePath, origin, opts = {}) {
    if (!filePath) throw new Error('cookie jar filePath required');
    const o = opts && typeof opts === 'object' ? opts : {};
    this.filePath = path.resolve(filePath);
    this.origin = safeOrigin(origin) || (origin ? String(origin) : null);
    this.platform = o.platform || process.platform;
    this.posixModeEnforced = shouldEnforcePosixMode(this.platform);

    const hooks = (o.fsHooks && typeof o.fsHooks === 'object') ? o.fsHooks : {};
    this._chmodSync = typeof hooks.chmodSync === 'function' ? hooks.chmodSync : (p, m) => fs.chmodSync(p, m);
    this._statSync = typeof hooks.statSync === 'function' ? hooks.statSync : (p) => fs.statSync(p);
    this.cookies = Object.create(null);
    this.meta = Object.create(null);
    this.loaded = false;
    this.lastLoadWarning = null;
  }

  load() {
    this.cookies = Object.create(null);
    this.meta = Object.create(null);
    this.lastLoadWarning = null;
    this.loaded = true;

    let st;
    try {
      st = fs.lstatSync(this.filePath);
    } catch (e) {
      if (e && e.code === 'ENOENT') return false;
      this.lastLoadWarning = `cookie file stat failed: ${String((e && e.message) || e)}`;
      return false;
    }

    if (st.isSymbolicLink()) {
      this.lastLoadWarning = 'cookie file is a symlink; refusing to read or follow';
      return false;
    }
    if (!st.isFile()) {
      this.lastLoadWarning = 'cookie path is not a regular file';
      return false;
    }

    const mode = st.mode & 0o777;

    if (this.posixModeEnforced && mode !== 0o600) {
      try {
        this._chmodSync(this.filePath, 0o600);
        this.lastLoadWarning = `cookie file mode was ${mode.toString(8)}, repaired to 600`;
      } catch (e) {
        this.lastLoadWarning = `cookie file mode is ${mode.toString(8)} and chmod failed: ${String(e.message || e)}`;
        return false;
      }
    }

    let parsed;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      parsed = JSON.parse(raw);
    } catch (e) {
      this.lastLoadWarning = `cookie file JSON parse failed: ${String((e && e.message) || e)}`;
      return false;
    }

    const parsedOrigin = safeOrigin(parsed && parsed.origin);
    if (parsedOrigin && this.origin && parsedOrigin !== this.origin) {
      this.lastLoadWarning = `cookie jar origin mismatch: file=${parsedOrigin} client=${this.origin}`;
      return false;
    }

    const src = (parsed && typeof parsed === 'object' && parsed.cookies && typeof parsed.cookies === 'object')
      ? parsed.cookies : {};
    for (const [k, v] of Object.entries(src)) {
      if (k === COOKIE_NAME && typeof v === 'string' && v.length > 0) this.cookies[k] = v;
    }
    return Boolean(this.cookies[COOKIE_NAME]);
  }

  save() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (this.posixModeEnforced) {
      try {
        const dst = this._statSync(dir);
        if (dst.isDirectory() && (dst.mode & 0o077) !== 0) this._chmodSync(dir, 0o700);
      } catch (_) {}
    }

    this.loaded = true;
    const payload = JSON.stringify({
      origin: this.origin,
      savedAt: new Date().toISOString(),
      cookies: this.cookies,
    }, null, 2);
    const tmp = path.join(dir, `.${path.basename(this.filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try {
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
    } catch (e) {
      try { fs.closeSync(fd); } catch (_) {}
      try { fs.unlinkSync(tmp); } catch (_) {}
      throw e;
    }
    fs.closeSync(fd);

    if (this.posixModeEnforced) this._chmodSync(tmp, 0o600);
    fs.renameSync(tmp, this.filePath);
    if (this.posixModeEnforced) {
      this._chmodSync(this.filePath, 0o600);
      const modeAfter = this._statSync(this.filePath).mode & 0o777;
      if (modeAfter !== 0o600) throw new Error(`cookie file mode after save is ${modeAfter.toString(8)}, expected 600`);
    }
  }

  applySetCookie(setCookieHeaders, responseOrigin) {
    if (!setCookieHeaders) return false;
    const arr = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
    const reqOrigin = safeOrigin(responseOrigin || this.origin);
    if (this.origin && reqOrigin && reqOrigin !== this.origin) return false;

    let changed = false;
    for (const line of arr) {
      if (typeof line !== 'string') continue;
      const firstSemi = line.indexOf(';');
      const pair = (firstSemi === -1 ? line : line.slice(0, firstSemi)).trim();
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (name !== COOKIE_NAME) continue;

      const attrsRaw = firstSemi === -1 ? '' : line.slice(firstSemi + 1);
      const attrs = attrsRaw.toLowerCase();
      const maxAgeMatch = /max-age\s*=\s*(-?\d+)/.exec(attrs);
      const expiresMatch = /expires\s*=\s*([^;]+)/.exec(attrs);
      let expiredByDate = false;
      if (!maxAgeMatch && expiresMatch) {
        const t = Date.parse(expiresMatch[1].trim());
        if (Number.isFinite(t) && t <= Date.now()) expiredByDate = true;
      }
      const isDelete = value === '' || (maxAgeMatch && Number(maxAgeMatch[1]) <= 0) || expiredByDate;

      let domainOk = true;
      const domainMatch = /domain\s*=\s*([^;\s]+)/.exec(attrs);
      if (domainMatch && reqOrigin) {
        const host = new URL(reqOrigin).hostname.toLowerCase();
        const dom = domainMatch[1].replace(/^\./, '').toLowerCase();
        domainOk = host === dom || host.endsWith('.' + dom);
      }
      if (!domainOk) continue;

      if (isDelete) {
        if (this.cookies[name] !== undefined) changed = true;
        delete this.cookies[name];
        delete this.meta[name];
      } else {
        if (this.cookies[name] !== value) changed = true;
        this.cookies[name] = value;
        this.meta[name] = { attrs: attrsRaw.split(';').map(s => s.trim()).filter(Boolean) };
      }
    }
    if (changed || !this.loaded) {
      this.loaded = true;
      if (changed) this.save();
    }
    return changed;
  }

  header() {
    const v = this.cookies[COOKIE_NAME];
    return v ? `${COOKIE_NAME}=${v}` : null;
  }

  hasSession() { return Boolean(this.cookies[COOKIE_NAME]); }

  clear() {
    this.cookies = Object.create(null);
    this.meta = Object.create(null);
    this.save();
  }

  modeString() {
    try {
      return (fs.statSync(this.filePath).mode & 0o777).toString(8);
    } catch {
      return null;
    }
  }
}

module.exports = { CookieJar, COOKIE_NAME, shouldEnforcePosixMode };
