'use strict';
// Stage 2 unit tests: client-core hardening. ZERO network sockets are opened (all HTTP seams are in-memory fakes;
// loopback URLs are strings only). Temp files live under /tmp/opencode and are cleaned up.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { spawnSync } = require('child_process');

const CORE = path.join(__dirname, '..', 'client-core');
const {
  ClientCore, SessionManager, CookieJar, Transport,
  SSEParser, SseStream, PushFlags, PushConnection, BindingLedger,
} = require(CORE);

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitUntil(fn, timeoutMs = 2000, intervalMs = 10) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(intervalMs);
  }
  return Boolean(fn());
}

function mkTmpDir(tag) {
  const base = '/tmp/opencode';
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, `tty-core-${tag}-`));
}

function cleanupDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

const UUID_TAG_1 = '11111111-2222-4333-8444-555555555555';
const UUID_TAG_2 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

// In-memory fake ClientRequest / IncomingMessage for SseStream requestImpl seam.
function makeSseHttpHarness() {
  const calls = [];
  return {
    calls,
    requestImpl(mod, opts, onResponse) {
      const req = new EventEmitter();
      req.ended = false;
      req.destroyedByCaller = false;
      req.write = () => {};
      req.end = () => { req.ended = true; };
      req.destroy = (err) => {
        req.destroyedByCaller = true;
        if (err) queueMicrotask(() => req.emit('error', err));
      };
      const rec = { mod, opts, req, res: null };
      rec.respond = (status = 200, headers = {}) => {
        const res = new PassThrough();
        res.statusCode = status;
        res.headers = headers;
        rec.res = res;
        onResponse(res);
      };
      rec.push = (s) => rec.res.write(Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8'));
      rec.endRemote = () => rec.res.end();
      calls.push(rec);
      return req;
    },
  };
}

function sixFrameGroup(id, token, gameEvent = 'gameOn5c') {
  const rest = ['accountOn', 'loungeOn', 'noticeOn'];
  return [
    `id: ${id}\nevent: ready\ndata: 1\n\n`,
    `id: ${id}\nevent: tableLink5\ndata: ${token}\n\n`,
    `id: ${id}\nevent: ${gameEvent}\ndata: 1\n\n`,
    ...rest.map(e => `id: ${id}\nevent: ${e}\ndata: 1\n\n`),
  ];
}

class FakeStream extends EventEmitter {
  constructor() {
    super();
    this.closed = false;
    this.connectCalls = 0;
    this.closeReasons = [];
  }
  connect() { this.connectCalls += 1; }
  close(reason) {
    this.closeReasons.push(reason);
    if (!this.closed) {
      this.closed = true;
      queueMicrotask(() => this.emit('closed', { reason }));
    }
    return { closed: true, deferred: false };
  }
  emitEvent(ev) {
    if (this.closed) return; // stream-level closed drops like real SseStream; epoch test calls _emitRaw below
    this.emit('event', ev);
  }
  emitRawEvent(ev) { this.emit('event', ev); }
}

function okBind(link, game = { id: 'g1', version: 1 }) {
  return {
    status: 200,
    headers: { 'x-table-link': link, 'x-table-tag': UUID_TAG_1 },
    json: () => ({ ok: true, game }),
  };
}

function makeFakeTransport(handler) {
  const calls = [];
  return {
    calls,
    async get(p, opts = {}) {
      const headers = opts.headers || {};
      const rec = {
        p,
        opts,
        path: p,
        seq: headers['X-Game-Seq'] ? Number(headers['X-Game-Seq']) : null,
        link: headers['X-Table-Link'] || null,
        startedAt: Date.now(),
        finishedAt: null,
      };
      calls.push(rec);
      let out;
      if (handler) out = await handler(rec, calls);
      if (out === undefined) out = okBind(rec.link);
      rec.finishedAt = Date.now();
      return out;
    },
  };
}

test('importing client-core has zero side effects (no sockets, timers, or files)', () => {
  const code = `
    const r0 = process.getActiveResourcesInfo().slice().sort();
    const m = require(${JSON.stringify(path.join(CORE, 'index.cjs'))});
    const r1 = process.getActiveResourcesInfo().slice().sort();
    process.stdout.write(JSON.stringify({ same: JSON.stringify(r0) === JSON.stringify(r1), keys: Object.keys(m).length }));
  `;
  const res = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 5000 });
  assert.strictEqual(res.status, 0, res.stderr);
  const j = JSON.parse(res.stdout);
  assert.strictEqual(j.same, true, 'active resources changed on require()');
  assert.ok(j.keys >= 10);
});

test('Transport guard: loopback allowed with allowPorts; non-loopback blocked by default pre-socket', async () => {
  let spyCalls = 0;
  const requestImpl = () => { spyCalls += 1; throw new Error('socket must never be opened'); };

  const tLoop = new Transport({ baseUrl: 'http://127.0.0.1:3701', allowPorts: [3701], requestImpl });
  assert.doesNotThrow(() => tLoop.assertAllowed(new URL('http://127.0.0.1:3701/healthz')));
  await assert.rejects(() => tLoop.get('http://localhost:3701/api/x'), /cross-origin/);
  assert.strictEqual(spyCalls, 0, 'cross-origin (localhost vs 127.0.0.1) rejected pre-socket');

  const tLoopWrongPort = new Transport({ baseUrl: 'http://127.0.0.1:3701', allowPorts: [3701], requestImpl });
  await assert.rejects(
    () => tLoopWrongPort.request('GET', 'http://127.0.0.1:3702/api/x'),
    /transport guard/
  );
  assert.strictEqual(spyCalls, 0);

  // Default baseUrl is live, allowLive defaults to false -> MUST refuse pre-socket.
  const tLiveDefault = new Transport({ baseUrl: 'https://369tables.app', requestImpl });
  await assert.rejects(() => tLiveDefault.get('/api/369tables/session'), /non-loopback host .* blocked/);
  await assert.rejects(() => tLiveDefault.get('https://104.131.181.132/api/x'), /cross-origin|non-loopback/);
  assert.strictEqual(spyCalls, 0);

  // Constructor with allowLive:true + http live baseUrl refuses (https required).
  assert.throws(() => new Transport({ baseUrl: 'http://369tables.app', allowLive: true }), /requires https/);

  // Non-loopback explicit live URL allowed ONLY when allowLive:true AND baseUrl matches https origin.
  let httpsCalled = 0;
  const httpsSpy = (mod, opts, cb) => {
    httpsCalled += 1;
    assert.strictEqual(mod, https);
    const req = new EventEmitter();
    req.write = () => {}; req.end = () => {};
    req.destroy = () => {};
    process.nextTick(() => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = {};
      cb(res);
      res.end('{"ok":true}');
    });
    return req;
  };
  const tLiveOk = new Transport({ baseUrl: 'https://369tables.app', allowLive: true, requestImpl: httpsSpy });
  const r = await tLiveOk.get('/api/369tables/session');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(httpsCalled, 1);
  await assert.rejects(() => tLiveOk.get('https://369tables.app.evil.example/x'), /cross-origin/);
  assert.strictEqual(httpsCalled, 1);
});

test('Transport header discipline, unbound strip, and request log fields', async () => {
  const seen = [];
  const requestImpl = (mod, opts, cb) => {
    seen.push(opts);
    const req = new EventEmitter();
    let body = '';
    req.write = (b) => { body += b.toString(); };
    req.end = () => {
      process.nextTick(() => {
        const res = new PassThrough();
        res.statusCode = 200;
        res.headers = {};
        cb(res);
        res.end('{"ok":true}');
      });
    };
    req.destroy = () => {};
    return req;
  };
  const t = new Transport({ baseUrl: 'http://127.0.0.1:3701', requestImpl });
  for (const badHeader of ['Origin', 'origin', 'sec-fetch-site', 'Sec-Fetch-Site', 'Host']) {
    await assert.rejects(() => t.get('/x', { headers: { [badHeader]: 'http://evil' } }), /transport guard/);
  }
  assert.strictEqual(seen.length, 0, 'forbidden headers rejected before requestImpl');

  await t.get('/api/369tables/backgammon/abc', { headers: { 'X-Table-Link': 'tok', 'X-Game-Seq': '5' } });
  assert.strictEqual(seen[0].headers['X-Table-Link'], 'tok');
  assert.strictEqual(seen[0].headers['X-Game-Seq'], '5');
  assert.strictEqual(t.stats.requests[0].sentXTableLink, true);
  assert.strictEqual(t.stats.requests[0].sentXGameSeq, 5);

  await t.get('/api/369tables/backgammon/abc', { unbound: true, headers: { 'x-table-link': 'tok', 'x-game-seq': '6' } });
  const h2 = Object.keys(seen[1].headers).map(k => k.toLowerCase());
  assert.ok(!h2.includes('x-table-link') && !h2.includes('x-game-seq'), 'unbound GET must not send bind headers');
  assert.ok(!h2.includes('origin') && !h2.includes('sec-fetch-site'));
  assert.strictEqual(t.stats.requests[1].sentXTableLink, false);
  assert.strictEqual(t.stats.requests[1].sentXGameSeq, null);
});

test('CookieJar 0600 enforcement, repair, symlink refusal, origin binding, corrupt JSON safety', () => {
  const dir = mkTmpDir('jar');
  try {
    const file = path.join(dir, 'session.json');
    fs.writeFileSync(file, JSON.stringify({ origin: 'http://127.0.0.1:3701', cookies: { tables369_session: 'abc123' } }), { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    const jar = new CookieJar(file, 'http://127.0.0.1:3701');
    assert.strictEqual(jar.load(), true);
    assert.strictEqual(jar.modeString(), '600', 'insecure 0644 jar repaired to 0600');

    jar.applySetCookie(['tables369_session=def456; Path=/; HttpOnly; Max-Age=3600'], 'http://127.0.0.1:3701');
    assert.strictEqual(jar.header(), 'tables369_session=def456');
    assert.strictEqual(jar.modeString(), '600');

    // Wrong-origin Set-Cookie ignored
    jar.applySetCookie(['tables369_session=evil; Path=/'], 'http://other.example');
    assert.strictEqual(jar.header(), 'tables369_session=def456');

    // Cross-origin file rejected
    const jarOther = new CookieJar(file, 'http://127.0.0.1:9999');
    assert.strictEqual(jarOther.load(), false);
    assert.strictEqual(jarOther.hasSession(), false);
    assert.match(jarOther.lastLoadWarning, /origin mismatch/);

    // Max-Age=0 deletion persists empty jar
    jar.applySetCookie(['tables369_session=; Path=/; Max-Age=0'], 'http://127.0.0.1:3701');
    assert.strictEqual(jar.hasSession(), false);
    assert.strictEqual(jar.modeString(), '600');

    // Corrupt JSON returns false with warning instead of throwing
    fs.writeFileSync(file, '{not json', { mode: 0o600 });
    assert.strictEqual(jar.load(), false);
    assert.match(jar.lastLoadWarning, /JSON parse failed/);

    // Symlink refused
    const target = path.join(dir, 'target.json');
    fs.writeFileSync(target, JSON.stringify({ cookies: { tables369_session: 'steal' } }), { mode: 0o600 });
    const linkPath = path.join(dir, 'link.json');
    fs.symlinkSync(target, linkPath);
    const jarLink = new CookieJar(linkPath, 'http://127.0.0.1:3701');
    assert.strictEqual(jarLink.load(), false);
    assert.match(jarLink.lastLoadWarning, /symlink/);
    assert.strictEqual(jarLink.hasSession(), false);
  } finally {
    cleanupDir(dir);
  }
});

test('CookieJar Windows NTFS 666 parity vs POSIX 600 enforcement (simulated win32/posix modes)', () => {
  const { shouldEnforcePosixMode } = require(path.join(CORE, 'cookie-jar.cjs'));
  assert.strictEqual(shouldEnforcePosixMode('win32'), false);
  assert.strictEqual(shouldEnforcePosixMode('linux'), true);
  assert.strictEqual(shouldEnforcePosixMode('darwin'), true);
  assert.strictEqual(shouldEnforcePosixMode(), process.platform !== 'win32');

  // NTFS simulator: chmod is a no-op on mode bits and files always report 0666.
  const ntfsChmods = [];
  const ntfsHooks = {
    chmodSync(p, m) { ntfsChmods.push([p, m]); },
    statSync(p) {
      const st = fs.statSync(p);
      return { ...st, mode: (st.mode & ~0o777) | 0o666, isDirectory: () => st.isDirectory(), isFile: () => st.isFile() };
    },
  };

  // 1. win32 + 666: save/applySetCookie/load all succeed, no chmod calls, session round-trips.
  const winDir = mkTmpDir('jar-win32');
  try {
    const f = path.join(winDir, 'cookies.json');
    const jarWin = new CookieJar(f, 'http://127.0.0.1:3701', { platform: 'win32', fsHooks: ntfsHooks });
    assert.strictEqual(jarWin.posixModeEnforced, false);
    assert.doesNotThrow(() => {
      jarWin.applySetCookie(['tables369_session=win-cookie-1; Path=/; HttpOnly'], 'http://127.0.0.1:3701');
    });
    assert.strictEqual(jarWin.save !== undefined, true);
    const jarWinReload = new CookieJar(f, 'http://127.0.0.1:3701', { platform: 'win32', fsHooks: ntfsHooks });
    assert.strictEqual(jarWinReload.load(), true);
    assert.strictEqual(jarWinReload.header(), 'tables369_session=win-cookie-1');
    assert.strictEqual(jarWinReload.lastLoadWarning, null, 'no mode warning on win32 666');
    assert.strictEqual(ntfsChmods.length, 0, 'win32 never chmods cookie file or config dir');

    // Even on real Linux fs with 0666 on disk, win32 load skips mode repair and leaves file untouched.
    const real666 = path.join(winDir, 'real666.json');
    fs.writeFileSync(real666, JSON.stringify({ origin: 'http://127.0.0.1:3701', cookies: { tables369_session: 'real666' } }));
    fs.chmodSync(real666, 0o666);
    const jarWinReal = new CookieJar(real666, 'http://127.0.0.1:3701', { platform: 'win32' });
    assert.strictEqual(jarWinReal.load(), true);
    assert.strictEqual(jarWinReal.lastLoadWarning, null);
    assert.strictEqual((fs.statSync(real666).mode & 0o777).toString(8), '666');
  } finally {
    cleanupDir(winDir);
  }

  // 2. posix + 600: default Linux construction passes and writes real 0600.
  const posixDir = mkTmpDir('jar-posix');
  try {
    const f = path.join(posixDir, 'cookies.json');
    const jarPosix = new CookieJar(f, 'http://127.0.0.1:3701', { platform: 'linux' });
    assert.strictEqual(jarPosix.posixModeEnforced, true);
    jarPosix.applySetCookie(['tables369_session=posix-cookie; Path=/'], 'http://127.0.0.1:3701');
    assert.strictEqual(jarPosix.modeString(), '600');
    const jarPosixReload = new CookieJar(f, 'http://127.0.0.1:3701');
    assert.strictEqual(jarPosixReload.posixModeEnforced, process.platform !== 'win32');
    assert.strictEqual(jarPosixReload.load(), true);
    assert.strictEqual(jarPosixReload.header(), 'tables369_session=posix-cookie');

    // Also verify default real-fs Linux jar is 0600 on disk (POSIX 600 enforcement NOT weakened).
    if (process.platform !== 'win32') {
      const realJar = new CookieJar(path.join(posixDir, 'real.json'), 'http://127.0.0.1:3701');
      realJar.applySetCookie(['tables369_session=real; Path=/'], 'http://127.0.0.1:3701');
      assert.strictEqual(realJar.modeString(), '600');
    }

    // 3. posix + 666 (chmod ineffective / mode stays 666): post-save verification MUST throw.
    const posix666Hooks = {
      chmodSync() {}, // simulate chmod failing to tighten bits
      statSync(p) {
        const st = fs.statSync(p);
        return { ...st, mode: (st.mode & ~0o777) | (st.isDirectory() ? 0o700 : 0o666), isDirectory: () => st.isDirectory(), isFile: () => st.isFile() };
      },
    };
    const jarBad = new CookieJar(path.join(posixDir, 'strict', 'cookies.json'), 'http://127.0.0.1:3701', { platform: 'linux', fsHooks: posix666Hooks });
    assert.throws(() => jarBad.save(), /cookie file mode after save is 666, expected 600/);
  } finally {
    cleanupDir(posixDir);
  }
});

test('SessionManager restore-only never calls /login; explicit login single-flight; logout clears jar', async () => {
  const dir = mkTmpDir('session');
  try {
    const jarFile = path.join(dir, 's.json');
    let cookieVal = null;
    let failLogoutNetwork = false;
    const fakeTransport = {
      jar: null,
      stats: { loginCount: 0, total: 0 },
      posts: [],
      gets: [],
      async get(p) {
        this.gets.push(p);
        if (p === '/api/369tables/session') {
          if (cookieVal === 'valid-cookie') return { status: 200, json: () => ({ ok: true, account: { username: 'u1' } }) };
          return { status: 401, json: () => ({ ok: false, error: 'unauthorized' }) };
        }
        return { status: 404, json: () => null };
      },
      async post(p, body) {
        this.posts.push({ p, body });
        if (p === '/api/369tables/logout' && failLogoutNetwork) throw new Error('network down');
        if (p === '/api/369tables/login') {
          this.stats.loginCount += 1;
          if (body.password === 'right-pass') {
            cookieVal = 'valid-cookie';
            jar.cookies.tables369_session = 'valid-cookie';
            jar.save();
            return { status: 200, json: () => ({ ok: true, loginReward: { chips: 100 } }) };
          }
          return { status: 401, json: () => ({ ok: false, error: 'invalid_login' }) };
        }
        if (p === '/api/369tables/logout') {
          cookieVal = null;
          return { status: 200, json: () => ({ ok: true }) };
        }
        return { status: 404, json: () => null };
      },
    };
    const jar = new CookieJar(jarFile, 'http://127.0.0.1:3701');
    fakeTransport.jar = jar;
    const sm = new SessionManager({ transport: fakeTransport, jar });

    // 1. no cookie -> no_cookie, zero /login
    let r = await sm.restore();
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.status, 'no_cookie');
    assert.strictEqual(fakeTransport.posts.filter(x => x.p.endsWith('/login')).length, 0);

    // 2. explicit bad login -> needsAuth, no retry storm
    const lBad = await sm.login('u1', 'wrong-pass');
    assert.strictEqual(lBad.ok, false);
    assert.strictEqual(fakeTransport.posts.filter(x => x.p.endsWith('/login')).length, 1);

    // 3. explicit good login (two concurrent calls single-flighted -> 1 extra /login)
    const [l1, l2] = await Promise.all([sm.login('u1', 'right-pass'), sm.login('u1', 'right-pass')]);
    assert.strictEqual(l1.ok, true);
    assert.strictEqual(l2.ok, true);
    assert.strictEqual(fakeTransport.stats.loginCount, 2, '2 single logins total (bad + good single-flight), concurrent call merged');
    assert.strictEqual(jar.modeString(), '600');

    // 4. restore with valid cookie in fresh SessionManager never touches /login
    const sm2 = new SessionManager({ transport: fakeTransport, jar: new CookieJar(jarFile, 'http://127.0.0.1:3701') });
    const rr = await sm2.restore();
    assert.strictEqual(rr.ok, true);
    assert.strictEqual(rr.loginCount, 2);
    assert.strictEqual(fakeTransport.posts.filter(x => x.p.endsWith('/login')).length, 2);

    // 5. invalidated cookie -> needsAuth with no auto-login
    cookieVal = 'revoked';
    const rr2 = await sm2.restore();
    assert.strictEqual(rr2.status, 'needsAuth');
    assert.strictEqual(fakeTransport.stats.loginCount, 2);

    // 6. logout network failure still clears local cookie
    cookieVal = 'valid-cookie';
    await sm2.restore();
    failLogoutNetwork = true;
    const lo = await sm2.logout();
    assert.strictEqual(lo.localCookiePresentAfter, false);
    assert.strictEqual(jar.hasSession(), false);
    assert.strictEqual(sm2.status, 'needsAuth');
  } finally {
    cleanupDir(dir);
  }
});

test('SSEParser survives every byte-split boundary, CRLF, UTF-8 multibyte, multi-line data, comments, id', () => {
  const raw =
    ': heartbeat comment\r\n' +
    'id: 10\nevent: ready\r\ndata: 1\r\n\r\n' +
    'id: 11\nevent: message\r\ndata: first line\r\ndata: ♔♛🎲 second\r\n\r\n' +
    'id: 12:weird\ndata: idless colon field\n\n' +
    'event: tableLink5\ndata: tok-abc\n\n' +
    'id: 13\nevent: partial\ndata: NEVER_DISPATCHED_AT_EOF';

  const collect = (chunks) => {
    const events = [];
    let comments = 0;
    const p = new SSEParser({ onEvent: e => events.push(e), onComment: () => { comments += 1; } });
    for (const c of chunks) p.feed(c);
    p.end();
    return { events, comments };
  };

  const ref = collect([Buffer.from(raw, 'utf8')]);
  assert.strictEqual(ref.events.length, 4);
  assert.strictEqual(ref.events[0].event, 'ready');
  assert.strictEqual(ref.events[1].data, 'first line\n♔♛🎲 second');
  assert.strictEqual(ref.events[1].id, '11');
  assert.strictEqual(ref.events[2].id, '12:weird'); // field name is 'id:weird'? no: split at first colon -> field 'id', value '12:weird'
  assert.strictEqual(ref.events[3].id, '12:weird', 'lastEventId persists across events without id');

  const buf = Buffer.from(raw, 'utf8');
  for (let size = 1; size <= buf.length; size++) {
    const chunks = [];
    for (let i = 0; i < buf.length; i += size) chunks.push(buf.subarray(i, i + size));
    const got = collect(chunks);
    assert.deepStrictEqual(got.events, ref.events, `chunk size ${size} event mismatch`);
    assert.strictEqual(got.comments, ref.comments, `chunk size ${size} comment mismatch`);
  }
  // Random arbitrary splits (30 trials)
  for (let trial = 0; trial < 30; trial++) {
    const chunks = [];
    let i = 0;
    while (i < buf.length) {
      const n = 1 + Math.floor(Math.random() * 23);
      chunks.push(buf.subarray(i, i + n));
      i += n;
    }
    assert.deepStrictEqual(collect(chunks).events, ref.events);
  }
});

test('SseStream watchdog fires and closes stream; non-200 emits once with Retry-After; guard blocks pre-socket', async () => {
  const h = makeSseHttpHarness();
  const transport = new Transport({ baseUrl: 'http://127.0.0.1:3701' });
  const sse = new SseStream({ baseUrl: 'http://127.0.0.1:3701', transport, watchdogMs: 60, closeGraceMs: 50, requestImpl: h.requestImpl });
  const order = [];
  sse.on('watchdog', () => order.push('watchdog'));
  sse.on('closed', () => order.push('closed'));
  sse.connect();
  h.calls[0].respond(200, {});
  await waitUntil(() => order.includes('closed'), 1000);
  assert.deepStrictEqual(order, ['watchdog', 'closed']);
  assert.strictEqual(sse.closed, true);

  // 401 non-200 with retry-after
  const h2 = makeSseHttpHarness();
  const sse2 = new SseStream({ baseUrl: 'http://127.0.0.1:3701', transport, watchdogMs: 1000, requestImpl: h2.requestImpl });
  const non200s = [];
  let closedCount = 0;
  sse2.on('non200', i => non200s.push(i));
  sse2.on('closed', () => { closedCount += 1; });
  sse2.connect();
  h2.calls[0].respond(401, { 'retry-after': '3' });
  h2.calls[0].res.end('unauthorized');
  await waitUntil(() => closedCount === 1, 500);
  assert.strictEqual(non200s.length, 1);
  assert.strictEqual(non200s[0].status, 401);
  assert.strictEqual(non200s[0].retryAfter, 3);
  assert.strictEqual(closedCount, 1);

  // Non-loopback guard rejects before requestImpl
  const h3 = makeSseHttpHarness();
  const liveT = new Transport({ baseUrl: 'https://369tables.app' });
  assert.throws(() => new SseStream({ baseUrl: 'https://369tables.app', transport: liveT, requestImpl: h3.requestImpl }), /non-loopback/);
  assert.strictEqual(h3.calls.length, 0);
});

test('SseStream close() never truncates a 6-frame group across chunks and bounds stalled partial groups', async () => {
  const h = makeSseHttpHarness();
  const transport = new Transport({ baseUrl: 'http://127.0.0.1:3701' });
  const sse = new SseStream({ baseUrl: 'http://127.0.0.1:3701', transport, watchdogMs: 0, closeGraceMs: 500, requestImpl: h.requestImpl });
  const frames = sixFrameGroup('77', 'tok-77');
  const seen = [];
  let closedAfterEvents = null;
  let closeDeferredInfo = null;
  sse.on('closeDeferred', info => { closeDeferredInfo = info; });
  sse.on('event', ev => {
    seen.push(ev);
    if (ev.event === 'ready') sse.close('close_requested_on_ready');
  });
  sse.on('closed', () => { closedAfterEvents = seen.length; });

  sse.connect();
  h.calls[0].respond(200, {});

  // First chunk: primary + 1 trailing frame (2 of 6).
  h.calls[0].push(frames[0] + frames[1]);
  assert.strictEqual(seen.length, 2);
  assert.strictEqual(sse.closed, false, 'must stay open while group incomplete');
  assert.strictEqual(h.calls[0].req.destroyedByCaller, false, 'underlying socket must not be destroyed mid-group');
  assert.ok(closeDeferredInfo && closeDeferredInfo.framesSeen === 1);

  // Second chunk: remaining 4 frames.
  h.calls[0].push(frames.slice(2).join(''));
  await new Promise(r => setImmediate(r));
  assert.strictEqual(sse.closed, true, 'closes after 6th frame');
  assert.strictEqual(closedAfterEvents, 6, 'all 6 frames dispatched before closed');
  assert.deepStrictEqual(seen.map(e => e.event), ['ready', 'tableLink5', 'gameOn5c', 'accountOn', 'loungeOn', 'noticeOn']);
  assert.ok(seen.every(e => e.id === '77'));
  assert.strictEqual(h.calls[0].req.destroyedByCaller, true);

  // Stalled partial group still closes after closeGraceMs (never hangs forever).
  const h2 = makeSseHttpHarness();
  const sse2 = new SseStream({ baseUrl: 'http://127.0.0.1:3701', transport, watchdogMs: 0, closeGraceMs: 50, requestImpl: h2.requestImpl });
  sse2.connect();
  h2.calls[0].respond(200, {});
  h2.calls[0].push(frames[0] + frames[1] + frames[2]);
  const r = sse2.close('stalled_partial');
  assert.strictEqual(r.deferred, true);
  await sleep(110);
  assert.strictEqual(sse2.closed, true, 'stalled partial group force-closed after grace');
});

test('PushFlags: enabled-only single fallback timers, in-flight skip, header-loss trigger, verified-bind stop, auth block', async () => {
  const flags = new PushFlags({ fallbackCadenceMs: { game5c: 40, account: 1000, lounge: 1000, notice: 1000 } });
  try {
    // Unenabled resources do NOT start timers on Off
    flags.handleEvent({ event: 'loungeOff', data: '1' });
    flags.handleEvent({ event: 'accountOff', data: '1' });
    assert.strictEqual(flags.activeFallbackCount(), 0, 'no idle pollers for non-enabled resources');

    // Enabled game5c: duplicate Off keeps exactly 1 timer
    flags.enableResource('game5c');
    flags.handleEvent({ event: 'tableLink5', data: 'tok-f' });
    flags.handleEvent({ event: 'gameOff5c', data: '1' });
    assert.deepStrictEqual(flags.activeFallbacks(), ['game5c']);
    flags.handleEvent({ event: 'gameOff5c', data: '1' });
    assert.strictEqual(flags.activeFallbackCount(), 1);
    assert.strictEqual(flags.stats.fallbackStarts.game5c, 1);
    assert.strictEqual(flags.stats.duplicatesIgnored >= 1, true);

    // In-flight tick de-duplication (deterministic concurrent tickNow)
    let inFlightRuns = 0;
    let releaseFirst;
    flags.setFallbackHandler('game5c', () => {
      inFlightRuns += 1;
      return new Promise(r => { releaseFirst = r; });
    });
    const t1 = flags.tickNow('game5c', 'test1');
    const t2 = await flags.tickNow('game5c', 'test2');
    assert.strictEqual(t2.skipped, true);
    assert.strictEqual(t2.reason, 'in_flight');
    assert.strictEqual(inFlightRuns, 1);
    releaseFirst('done');
    await t1;
    assert.ok(flags.stats.skippedInFlightTicks.game5c >= 1);

    // Bind-header-loss trigger while SSE flag still says gameOn5c (silent-gap window)
    flags.setFallbackHandler('game5c', null);
    flags.handleEvent({ event: 'gameOn5c', data: '1' });
    await new Promise(r => setTimeout(r, 10));
    // binding-managed isn't set yet in this test -> check header loss directly while push flag true:
    flags.reportBindHealthy('game5c');
    assert.strictEqual(flags.activeFallbackCount(), 0, 'fallback stopped only after healthy report');
    flags.push.game5c = true; // push flag claims On
    const hl = flags.reportBindHeaderLoss('game5c', 'test_missing_headers');
    assert.strictEqual(hl.activeFallback, true);
    assert.deepStrictEqual(flags.activeFallbacks(), ['game5c'], 'header-loss starts fallback while push.game5c still true');
    flags.reportBindHealthy('game5c');
    assert.strictEqual(flags.activeFallbackCount(), 0, 'verified bind headers stop header-loss fallback');

    // Auth block stops everything immediately
    flags.handleEvent({ event: 'gameOff5c', data: '1' });
    assert.strictEqual(flags.activeFallbackCount(), 1);
    flags.setAuthBlocked(true);
    assert.strictEqual(flags.activeFallbackCount(), 0);
    flags.setAuthBlocked(false);
    flags.handleEvent({ event: 'tableLink5', data: 'tok-f' });
    assert.strictEqual(flags.activeFallbackCount(), 1, 'unblocked off resource resumes fallback');
  } finally {
    flags.dispose();
  }
  assert.strictEqual(flags.activeFallbackCount(), 0);
});

test('PushFlags: binding-managed gameOn5c keeps fallback until reportBindHealthy', () => {
  const flags = new PushFlags();
  try {
    flags.setBindingManaged('game5c', true);
    flags.enableResource('game5c');
    flags.handleEvent({ event: 'tableLink5', data: 'tok-pm' });
    flags.handleEvent({ event: 'gameOff5c', data: '1' });
    assert.strictEqual(flags.activeFallbackCount(), 1);
    flags.handleEvent({ event: 'gameOn5c', data: '1' });
    assert.strictEqual(flags.activeFallbackCount(), 1, 'fallback must NOT stop on bare gameOn5c flag before headers verified');
    flags.reportBindHealthy('game5c');
    assert.strictEqual(flags.activeFallbackCount(), 0, 'stops once rebind headers verified');
  } finally {
    flags.dispose();
  }
});

test('PushConnection: caller-controlled reconnect default off; opt-in backoff reconnects with 1 live stream & epoch guard', async () => {
  // Default manual reconnect
  const made1 = [];
  const flags1 = new PushFlags();
  const transport = new Transport({ baseUrl: 'http://127.0.0.1:3701' });
  const p1 = new PushConnection({
    transport,
    flags: flags1,
    reconnect: false,
    streamFactory: () => { const s = new FakeStream(); made1.push(s); return s; },
  });
  await p1.connect();
  assert.strictEqual(made1.length, 1);
  made1[0].emitEvent({ event: 'ready', data: '1', id: '1' });
  made1[0].emitEvent({ event: 'tableLink5', data: 'tok-pc1', id: '1' });
  made1[0].closed = true;
  made1[0].emit('end', { reason: 'server_end' });
  await sleep(80);
  assert.strictEqual(made1.length, 1, 'no automatic reconnect when reconnect policy off');
  assert.strictEqual(p1.state, 'disconnected');
  await p1.reconnectNow();
  assert.strictEqual(made1.length, 2, 'explicit caller reconnectNow opens new stream');
  assert.strictEqual(p1.stats.maxConcurrentStreams, 1, 'old stream closed before new one');
  await p1.close();
  flags1.dispose();

  // Opt-in reconnect with backoff + stale epoch events ignored
  const made2 = [];
  const flags2 = new PushFlags();
  const p2 = new PushConnection({
    transport,
    flags: flags2,
    reconnect: { enabled: true, baseMs: 30, maxMs: 120, jitterRatio: 0 },
    random: () => 0.5,
    streamFactory: () => { const s = new FakeStream(); made2.push(s); return s; },
  });
  await p2.connect();
  const sendGroup = (s, tok, gameFlag = 'gameOn5c') => {
    s.emitEvent({ event: 'ready', data: '1', id: '1' });
    s.emitEvent({ event: 'tableLink5', data: tok, id: '1' });
    s.emitEvent({ event: gameFlag, data: '1', id: '1' });
    s.emitEvent({ event: 'accountOn', data: '1', id: '1' });
    s.emitEvent({ event: 'loungeOn', data: '1', id: '1' });
    s.emitEvent({ event: 'noticeOn', data: '1', id: '1' });
  };
  sendGroup(made2[0], 'tok-epoch-1');
  assert.strictEqual(p2.token5, 'tok-epoch-1');
  const epoch1 = p2.epoch;

  made2[0].closed = true;
  made2[0].emit('end', { reason: 'server_end' });
  assert.strictEqual(p2.state, 'reconnect_wait');
  assert.ok(p2.reconnectTimer, 'single reconnect timer armed');
  const okReconnected = await waitUntil(() => made2.length === 2, 1000);
  assert.strictEqual(okReconnected, true, 'opt-in reconnect fired after backoff');
  assert.strictEqual(p2.epoch, epoch1 + 1);
  sendGroup(made2[1], 'tok-epoch-2');
  assert.strictEqual(p2.token5, 'tok-epoch-2');

  // Late event from old stream must be ignored (epoch guard)
  const beforeGamePush = flags2.push.game5c;
  made2[0].emitRawEvent({ event: 'gameOff5c', data: '1', id: '99' });
  assert.strictEqual(flags2.push.game5c, beforeGamePush, 'stale epoch event did not mutate PushFlags');
  assert.ok(p2.stats.staleEpochEventsIgnored >= 1);
  assert.strictEqual(p2.stats.maxConcurrentStreams, 1);

  await p2.close();
  assert.strictEqual(p2.reconnectTimer, null);
  assert.strictEqual(p2.state, 'closed');
  flags2.dispose();
});

test('PushConnection: 401/403 halt to needsAuth with zero retries; 204 enters push_disabled with 1 game fallback and no SSE storm; 429 obeys Retry-After', async () => {
  const transport = new Transport({ baseUrl: 'http://127.0.0.1:3701' });

  for (const status of [401, 403]) {
    const made = [];
    const flags = new PushFlags({ fallbackCadenceMs: { game5c: 20 } });
    flags.setBindingManaged('game5c', true);
    flags.enableResource('game5c');
    flags.handleEvent({ event: 'gameOff5c', data: '1' });
    assert.strictEqual(flags.activeFallbackCount(), 1);

    let markedAuth = null;
    const sessionManager = { markNeedsAuth(s) { markedAuth = s; } };
    const p = new PushConnection({
      transport, flags, sessionManager,
      reconnect: { enabled: true, baseMs: 20, jitterRatio: 0 },
      streamFactory: () => { const s = new FakeStream(); made.push(s); return s; },
    });
    await p.connect();
    made[0].emit('non200', { status, retryAfter: null });
    await sleep(80);
    assert.strictEqual(p.state, 'needsAuth');
    assert.strictEqual(made.length, 1, `HTTP ${status} must never auto-reconnect`);
    assert.strictEqual(p.reconnectTimer, null);
    assert.strictEqual(markedAuth, status);
    assert.strictEqual(flags.authBlocked, true);
    assert.strictEqual(flags.activeFallbackCount(), 0, 'no fallback polling while unauthenticated');
    await p.close();
    flags.dispose();
  }

  // 204 path
  {
    const made = [];
    const flags = new PushFlags({ fallbackCadenceMs: { game5c: 30 } });
    flags.enableResource('game5c');
    const p = new PushConnection({
      transport, flags,
      reconnect: { enabled: true, baseMs: 20, jitterRatio: 0 },
      streamFactory: () => { const s = new FakeStream(); made.push(s); return s; },
    });
    await p.connect();
    made[0].emit('non200', { status: 204 });
    await sleep(90);
    assert.strictEqual(p.state, 'push_disabled');
    assert.strictEqual(made.length, 1, '204 must not spin SSE reconnects');
    assert.deepStrictEqual(flags.activeFallbacks(), ['game5c'], '204 activates exactly one fallback poller for enabled game5c');
    await p.close();
    assert.strictEqual(flags.activeFallbackCount(), 0);
    flags.dispose();
  }

  // 429 Retry-After honored
  {
    const made = [];
    const flags = new PushFlags();
    const p = new PushConnection({
      transport, flags,
      reconnect: { enabled: true, baseMs: 20, jitterRatio: 0 },
      random: () => 0.5,
      streamFactory: () => { const s = new FakeStream(); made.push(s); return s; },
    });
    await p.connect();
    made[0].emit('non200', { status: 429, retryAfter: 2 });
    assert.strictEqual(p.state, 'reconnect_wait');
    await sleep(70);
    assert.strictEqual(made.length, 1, 'must wait >= Retry-After 2s, not 20ms base backoff');
    await p.close();
    assert.strictEqual(p.reconnectTimer, null);
    flags.dispose();
  }
});

test('PushConnection + real SseStream: close() inside pulse callback processes whole 6-frame group before socket closes', async () => {
  const h = makeSseHttpHarness();
  const transport = new Transport({ baseUrl: 'http://127.0.0.1:3701' });
  const flags = new PushFlags({ fallbackCadenceMs: { game5c: 5000 } });
  flags.setBindingManaged('game5c', true);
  flags.enableResource('game5c');

  const streams = [];
  const p = new PushConnection({
    transport, flags,
    closeGraceMs: 300,
    streamFactory: (opts) => {
      const s = new SseStream({ ...opts, watchdogMs: 0, requestImpl: h.requestImpl });
      streams.push(s);
      return s;
    },
  });

  p.on('event', ev => {
    if (ev.event === 'pulse') p.close('close_during_pulse');
  });

  await p.connect();
  h.calls[0].respond(200, {});
  const g1 = sixFrameGroup('1', 'tok-live', 'gameOn5c');
  h.calls[0].push(g1.join(''));
  await new Promise(r => setImmediate(r));
  assert.strictEqual(flags.push.game5c, true);

  // Next pulse group turns all flags Off. Close is requested on frame 1 ('pulse').
  const lines = [];
  lines.push('id: 2\nevent: pulse\ndata: 1\n\n');
  lines.push('id: 2\nevent: tableLink5\ndata: tok-live\n\n');
  lines.push('id: 2\nevent: gameOff5c\ndata: 1\n\n');
  lines.push('id: 2\nevent: accountOff\ndata: 1\n\n');
  lines.push('id: 2\nevent: loungeOff\ndata: 1\n\n');
  lines.push('id: 2\nevent: noticeOff\ndata: 1\n\n');
  // Split right after frame 1 to prove close does not kill socket before frames 2..6 arrive later
  h.calls[0].push(lines[0]);
  assert.strictEqual(p.flags.push.game5c, true, 'still mid-group (only pulse seen so far)');

  h.calls[0].push(lines.slice(1).join(''));
  await waitUntil(() => p.state === 'closed' && streams[0].closed, 1000);

  assert.strictEqual(flags.push.game5c, false, 'gameOff5c from frame 3 processed before close');
  assert.strictEqual(flags.push.account, false);
  assert.strictEqual(flags.push.lounge, false);
  assert.strictEqual(flags.push.notice, false);
  assert.strictEqual(flags.tableLink.token, 'tok-live');
  assert.deepStrictEqual(flags.activeFallbacks(), ['game5c'], 'fallback state consistent with complete off group');

  await p.close();
  flags.dispose();
});

test('BindingLedger: header-verified bind, monotonic X-Game-Seq, serialized wire GETs, 70s lease & renewal timers', async () => {
  const flags = new PushFlags({ fallbackCadenceMs: { game5c: 40 } });
  const push = new EventEmitter();
  push.epoch = 1; push.token5 = 'tok-L1'; push.state = 'open';
  let releaseFirst;
  let maxInFlight = 0, inFlight = 0;
  let idx = 0;
  const t = makeFakeTransport(async (rec) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    idx += 1;
    if (idx === 1) await new Promise(r => { releaseFirst = r; });
    inFlight -= 1;
    return { status: 200, headers: { 'x-table-link': rec.link, 'x-table-tag': idx === 1 ? UUID_TAG_1 : UUID_TAG_2 }, json: () => ({ ok: true, game: { id: 'g1', version: idx } }) };
  });

  const ledger = new BindingLedger({ transport: t, push, flags, leaseMs: 70000, renewIntervalMs: 25000, reprobeBackoffMs: [5000] });
  try {
    const pA = ledger.bind('backgammon:g1', { path: '/api/369tables/backgammon/g1' });
    const pB = ledger.rebind({ reason: 'explicit_second' });
    await sleep(20);
    assert.strictEqual(t.calls.length, 1, 'second bound GET must not start while first is in flight');
    releaseFirst();
    const [rA, rB] = await Promise.all([pA, pB]);

    assert.strictEqual(rA.verified, true);
    assert.strictEqual(rB.verified, true);
    assert.strictEqual(maxInFlight, 1, 'header-bearing GETs serialized');
    assert.deepStrictEqual(t.calls.map(c => c.seq), [1, 2]);
    assert.deepStrictEqual(t.calls.map(c => c.link), ['tok-L1', 'tok-L1']);
    assert.strictEqual(rB.tag, UUID_TAG_2);
    const entry = ledger.getEntry('backgammon:g1');
    assert.strictEqual(entry.leaseExpiresAtMono - entry.lastBoundAtMono, 70000);
    assert.strictEqual(flags.activeFallbackCount(), 0, 'push bound healthy -> zero fallback timers');
    assert.strictEqual(ledger.activeRenewalTimers(), 1);

    // Non-loopback/origin invalid? bind never sends wrong token when token rotates mid-flight (covered below)
  } finally {
    await ledger.dispose();
    flags.dispose();
  }
  assert.strictEqual(ledger.activeRenewalTimers(), 0);
});

test('BindingLedger: lease renewal fires on cadence, stops immediately on gameOff5c, rebinds header-verified on gameOn5c without dropping fallback early', async () => {
  const flags = new PushFlags({ fallbackCadenceMs: { game5c: 35 } });
  const push = new EventEmitter();
  push.epoch = 1; push.token5 = 'tok-R'; push.state = 'open';
  let delayResponses = false;
  let releaseDelayed = [];
  const t = makeFakeTransport(async (rec) => {
    if (delayResponses) {
      await new Promise(r => releaseDelayed.push(r));
    }
    return { status: 200, headers: { 'x-table-link': rec.link, 'x-table-tag': UUID_TAG_1 }, json: () => ({ ok: true, game: { id: 'g1', version: 5 } }) };
  });
  const ledger = new BindingLedger({ transport: t, push, flags, leaseMs: 300, renewIntervalMs: 35, reprobeBackoffMs: [5000] });
  try {
    flags.handleEvent({ event: 'tableLink5', data: 'tok-R' });
    flags.handleEvent({ event: 'gameOn5c', data: '1' });
    await ledger.bind('backgammon:g1', { path: '/api/369tables/backgammon/g1' });
    assert.strictEqual(ledger.activeRenewalTimers(), 1);
    await sleep(90);
    assert.ok(t.calls.length >= 3, `expected periodic lease renewals (~35ms), got ${t.calls.length}`);
    assert.ok(t.calls.every(c => c.seq !== null));
    const seqs = t.calls.map(c => c.seq);
    for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i] > seqs[i - 1], 'seqs strictly increasing across renewals');

    // gameOff5c stops lease timers immediately and starts single fallback
    const callsAtOff = t.calls.length;
    flags.handleEvent({ event: 'gameOff5c', data: '1' });
    assert.strictEqual(ledger.activeRenewalTimers(), 0, 'renewal timer cleared synchronously on gameOff5c');
    assert.strictEqual(ledger.activeReprobeTimers(), 0);
    assert.strictEqual(flags.activeFallbackCount(), 1);
    await sleep(90);
    assert.strictEqual(t.calls.length, callsAtOff, 'zero bound GETs sent while push flag Off');

    // gameOn5c: fallback stays until delayed rebind headers verified
    delayResponses = true;
    flags.handleEvent({ event: 'gameOn5c', data: '1' });
    await waitUntil(() => releaseDelayed.length === 1, 1000);
    assert.strictEqual(flags.activeFallbackCount(), 1, 'fallback still running while rebind GET in flight');
    delayResponses = false;
    releaseDelayed.forEach(r => r());
    await waitUntil(() => flags.activeFallbackCount() === 0, 1000);
    assert.strictEqual(flags.activeFallbackCount(), 0, 'fallback stopped after verified rebind headers');
    assert.strictEqual(ledger.activeRenewalTimers(), 1, 'lease renewal resumed after verified rebind');
  } finally {
    await ledger.dispose();
    flags.dispose();
  }
});

test('BindingLedger: header-less 200 refusal triggers header-loss fallback + bounded re-probe; monotonic seq survives failures; stale epoch discarded', async () => {
  const flags = new PushFlags({ fallbackCadenceMs: { game5c: 50 } });
  const push = new EventEmitter();
  push.epoch = 1; push.token5 = 'tok-H'; push.state = 'open';
  let mode = 'ok';
  let rejectFirst = null;
  let deferredArmed = false;
  const t = makeFakeTransport(async (rec) => {
    if (mode === 'network_fail') throw new Error('simulated socket drop');
    if (mode === 'headerless') return { status: 200, headers: {}, json: () => ({ ok: true, game: { id: 'g1', version: 9 } }) };
    if (mode === 'deferred' && !deferredArmed) {
      deferredArmed = true; // hold ONLY the single old-epoch GET; post-reconnect rebind GETs must be answered (proof §1.D)
      await new Promise(r => { rejectFirst = r; });
      return okBind(rec.link, { id: 'g1', version: 10 });
    }
    return okBind(rec.link, { id: 'g1', version: 11 });
  });

  const ledger = new BindingLedger({ transport: t, push, flags, leaseMs: 1000, renewIntervalMs: 400, reprobeBackoffMs: [50, 100], reprobeJitterRatio: 0 });
  try {
    // Network failure consumes seq 1 and does NOT mark bound
    mode = 'network_fail';
    const r1 = await ledger.bind('backgammon:g1', { path: '/api/369tables/backgammon/g1' });
    assert.strictEqual(r1.bound, false);
    assert.strictEqual(r1.seq, 1);

    // Header-less 200 consumes seq 2 (reprobe of seq1? No: next fresh seq), triggers header-loss fallback while push flag null/true
    mode = 'headerless';
    const r2 = await ledger.rebind({ reason: 'probe2' });
    assert.strictEqual(r2.bound, false);
    assert.strictEqual(r2.verified, false);
    assert.strictEqual(r2.seq, 2);
    assert.deepStrictEqual(ledger.stats.seqs, [1, 2], 'seq never reused after failure/refusal');
    assert.strictEqual(flags.degraded.has('game5c'), true, 'header-loss marked degraded');
    assert.deepStrictEqual(flags.activeFallbacks(), ['game5c'], 'fallback poller active from header loss');

    // Recovery via bounded re-probe (seq 3 > 2) clears degraded and stops fallback
    mode = 'ok';
    const recovered = await waitUntil(() => flags.degraded.has('game5c') === false, 2000);
    assert.strictEqual(recovered, true, 're-probe recovered binding and cleared header-loss');
    assert.strictEqual(flags.activeFallbackCount(), 0);
    assert.ok(t.calls[t.calls.length - 1].seq > 2);
    const maxSeqBeforeStale = ledger.seq;

    // Stale epoch response discarded (late pre-reconnect bind response with old token)
    mode = 'deferred';
    const pOld = ledger.rebind({ reason: 'slow_old_epoch' });
    await waitUntil(() => typeof rejectFirst === 'function', 1000);
    push.epoch = 2;
    push.token5 = 'tok-H2';
    flags.handleEvent({ event: 'tableLink5', data: 'tok-H2' });
    // Respond to old request (rejectFirst is resolver of deferred)
    rejectFirst();
    const rOld = await pOld;
    assert.strictEqual(rOld.discarded, true);
    assert.strictEqual(rOld.reason, 'stale_epoch');
    assert.strictEqual(rOld.bound, false);
    assert.strictEqual(ledger.stats.discardedStaleEpoch, 1);
    const ent = ledger.getEntry('backgammon:g1');
    assert.notStrictEqual(ent.boundToken, 'tok-H', 'stale token bind never recorded as current binding');

    // Rebind on new epoch continues monotonic seq above pre-change value (never resets to 1)
    await ledger.rebind({ reason: 'after_new_epoch' });
    assert.ok(ledger.seq > maxSeqBeforeStale);
  } finally {
    await ledger.dispose();
    flags.dispose();
  }
});

test('ClientCore facade works with hardened Transport/SessionManager and opens no sockets until called', () => {
  const dir = mkTmpDir('facade');
  try {
    const c = new ClientCore({ baseUrl: 'http://127.0.0.1:3701', cookieFile: path.join(dir, 'c.json'), allowPorts: [3701] });
    assert.equal(typeof c.checkSession, 'function');
    assert.equal(c.transport.baseUrl, 'http://127.0.0.1:3701');
    assert.strictEqual(c.transport.stats.total, 0);
  } finally {
    cleanupDir(dir);
  }
});
