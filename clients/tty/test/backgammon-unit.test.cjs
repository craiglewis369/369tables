'use strict';
// Stage 3 offline unit tests for BackgammonClient. ZERO sockets opened (all HTTP via in-memory fake transport).
// Proves Run 1 BackgammonClient spec mechanics: idempotent requestId buyIn 0 create, bind/rebind header verification,
// version-guarded store, roll/move via server legal + version, stale_game/viewing_roll bounded re-GET (no blind loops),
// ambiguous-POST network error re-GET without blind retry, coalesced hint refetch (<=1 in-flight + 1 queued follow-up),
// unbound fallback poller with in-flight skip + verified-rebind stop, 401 auth block, and clean timer teardown.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const { BackgammonClient, STAGING_ORIGIN, makeRequestId, checkerCount } = require('../backgammon-core.cjs');
const { PushFlags, BindingLedger } = require('../client-core/index.cjs');

const UUID_TAG = '11111111-2222-4333-8444-555555555555';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitUntil(fn, timeoutMs = 3000, intervalMs = 10) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(intervalMs);
  }
  return Boolean(fn());
}

function makeGame(id = 'g1', over = {}) {
  return {
    id,
    version: 1,
    mode: 'practice',
    buyIn: 0,
    freePlay: true,
    pot: 0,
    status: 'active',
    seat: 0,
    turn: 0,
    board: [2, 5, 0, 0, 0, -5, 0, -3, 0, 0, 0, 5, -5, 0, 0, 0, 3, 0, 5, 0, 0, 0, -2, -5].slice(0, 24).map((v, i) => {
      // build deterministic 15/15 checker layout below instead
      return v;
    }),
    bar: [0, 0],
    off: [0, 0],
    dice: [],
    rolled: false,
    legal: [],
    players: [{ name: 'tester', isBot: false }, { name: 'Maisie', networkId: '$backgammon-house', isBot: true }],
    ...over,
  };
}

// Canonical 15-per-side starting board (matches server point convention enough for checker conservation math):
function freshBoard() {
  const b = new Array(24).fill(0);
  b[0] = 2; b[11] = 5; b[16] = 3; b[18] = 5; // seat 0 positive: 2+5+3+5 = 15
  b[23] = -2; b[12] = -5; b[7] = -3; b[5] = -5; // seat 1 negative: 2+5+3+5 = 15
  return b;
}
function baseGame(id = 'g1', version = 1, over = {}) {
  return makeGame(id, { board: freshBoard(), version, ...over });
}

function res(status, obj, headers = {}) {
  return { status, headers, text: JSON.stringify(obj), json: () => obj };
}
function okBindBody(link, game) {
  return res(200, { ok: true, game }, { 'x-table-link': link, 'x-table-tag': crypto.randomUUID() });
}

class FakePush extends EventEmitter {
  constructor({ epoch = 1, token5 = 'tok-unit-1', state = 'open' } = {}) {
    super();
    this.epoch = epoch;
    this.token5 = token5;
    this.state = state;
    this.closed = false;
  }
  async connect() { this.closed = false; this.state = 'open'; return { ok: true, epoch: this.epoch }; }
  async waitForReady() { return { ok: true, epoch: this.epoch, token5: this.token5 }; }
  async close() { this.closed = true; this.state = 'closed'; return { state: 'closed' }; }
  async dispose() { this.closed = true; this.state = 'closed'; }
}

function makeFakeTransport(handler) {
  const calls = [];
  return {
    baseUrl: STAGING_ORIGIN,
    calls,
    stats: { total: 0, loginCount: 0, byKey: Object.create(null), requests: [] },
    async get(p, opts = {}) {
      const lower = {};
      for (const [k, v] of Object.entries(opts.headers || {})) lower[k.toLowerCase()] = String(v);
      const unbound = Boolean(opts.unbound);
      if (unbound) { delete lower['x-table-link']; delete lower['x-game-seq']; } // emulate Transport strip
      const rec = {
        method: 'GET', p, path: p, opts, headers: lower,
        link: lower['x-table-link'] || null,
        seq: lower['x-game-seq'] !== undefined ? Number(lower['x-game-seq']) : null,
        unbound,
        tStart: Date.now(),
        tEnd: null,
      };
      calls.push(rec);
      this.stats.total += 1;
      this.stats.byKey['GET ' + p] = (this.stats.byKey['GET ' + p] || 0) + 1;
      const out = await handler(rec, this);
      rec.tEnd = Date.now();
      rec.status = out && out.status;
      rec.respLink = (out && out.headers && out.headers['x-table-link']) || null;
      this.stats.requests.push({ method: 'GET', path: p, sentXTableLink: Boolean(rec.link), sentXGameSeq: rec.seq, respXTableLink: rec.respLink, status: rec.status });
      return out;
    },
    async post(p, body, opts = {}) {
      const rec = { method: 'POST', p, path: p, body: JSON.parse(JSON.stringify(body)), opts, tStart: Date.now(), tEnd: null };
      calls.push(rec);
      this.stats.total += 1;
      const key = 'POST ' + p;
      this.stats.byKey[key] = (this.stats.byKey[key] || 0) + 1;
      if (p.endsWith('/login')) this.stats.loginCount += 1;
      const out = await handler(rec, this);
      rec.tEnd = Date.now();
      rec.status = out && out.status;
      this.stats.requests.push({ method: 'POST', path: p, status: rec.status });
      return out;
    },
  };
}

function makeClientWithFakes({ t, push, flags, ...clientOpts }) {
  const f = flags || new PushFlags({ fallbackCadenceMs: { game5c: 45, account: 60000, lounge: 60000, notice: 60000 } });
  const p = push || new FakePush();
  const ledger = new BindingLedger({
    transport: t,
    push: p,
    flags: f,
    leaseMs: clientOpts.leaseMs || 70000,
    renewIntervalMs: clientOpts.renewIntervalMs || 25000,
    reprobeBackoffMs: clientOpts.reprobeBackoffMs || [50, 100],
    reprobeJitterRatio: 0,
    random: () => 0.5,
    manageFlags: true,
  });
  const client = new BackgammonClient({
    transport: t,
    push: p,
    flags: f,
    ledger,
    actionBackoffMs: [10, 20],
    maxActionWaitMs: 200,
    hintCoalesceMs: 25,
    random: () => 0.5,
    ...clientOpts,
  });
  return { client, flags: f, push: p, ledger };
}

test('BackgammonClient: staging-only guard, pure import/construct, idempotent createPracticeVsBot buyIn 0 + post-create verified bind', async () => {
  // Origin policy (live capable): https requires allowLive:true; loopback any port allowed; remote plain http refused.
  assert.throws(() => new BackgammonClient({ baseUrl: 'https://369tables.app', cookieFile: '/tmp/opencode/never-x.json' }), /origin policy/);
  assert.throws(() => new BackgammonClient({ baseUrl: 'http://evil.example.com', cookieFile: '/tmp/opencode/never-x.json' }), /origin policy/);
  const loopOther = new BackgammonClient({ baseUrl: 'http://127.0.0.1:3702', cookieFile: '/tmp/opencode/never-x.json' });
  assert.equal(loopOther.baseUrl, 'http://127.0.0.1:3702');
  assert.match(makeRequestId(), /^[a-zA-Z0-9_-]{16,100}$/);

  const byReq = new Map();
  let seqSeen = 0;
  const t = makeFakeTransport(async (rec) => {
    if (rec.method === 'POST' && rec.path === '/api/369tables/backgammon') {
      if (!byReq.has(rec.body.requestId)) {
        byReq.set(rec.body.requestId, baseGame('game_' + byReq.size, 1));
      }
      return res(200, { ok: true, game: byReq.get(rec.body.requestId) });
    }
    if (rec.method === 'GET' && rec.path.startsWith('/api/369tables/backgammon/')) {
      const id = rec.path.split('/').pop();
      const g = Array.from(byReq.values()).find(x => x.id === id) || baseGame(id);
      if (rec.link === 'tok-unit-1' && rec.seq !== null && rec.seq > seqSeen) {
        seqSeen = rec.seq;
        return okBindBody(rec.link, g);
      }
      return res(200, { ok: true, game: g });
    }
    return res(404, { ok: false });
  });

  const { client, flags } = makeClientWithFakes({ t });
  try {
    assert.strictEqual(t.calls.length, 0, 'constructor opened zero requests');
    assert.strictEqual(client.isBound(), false);

    // Invalid requestId / non-zero buyIn refused before any POST
    const bad1 = await client.createPracticeVsBot({ requestId: 'short' });
    assert.strictEqual(bad1.ok, false);
    assert.strictEqual(bad1.error, 'invalid_request_id');
    const bad2 = await client.createPracticeVsBot({ buyIn: 50 });
    assert.strictEqual(bad2.ok, false);
    assert.strictEqual(t.calls.length, 0, 'invalid create inputs send zero wire requests');

    const reqId = 'run1b_unit_req_' + crypto.randomBytes(8).toString('hex');
    const c1 = await client.createPracticeVsBot({ requestId: reqId });
    assert.strictEqual(c1.ok, true);
    assert.strictEqual(c1.gameId, c1.game.id);
    assert.strictEqual(c1.game.mode, 'practice');
    assert.strictEqual(c1.game.buyIn, 0);
    assert.strictEqual(c1.game.freePlay, true);
    assert.strictEqual(c1.boundVerified, true, 'bind after create verified via headers');

    const createPost = t.calls.find(c => c.method === 'POST');
    assert.deepStrictEqual(createPost.body, {
      requestId: reqId, mode: 'practice', bot: true, buyIn: 0, freePlay: true, confirmBuyIn: 0, turnLimit: 0,
    });

    // Idempotent replay with same requestId -> same game id, fresh higher seq on post-create bind
    const c2 = await client.createPracticeVsBot({ requestId: reqId });
    assert.strictEqual(c2.ok, true);
    assert.strictEqual(c2.gameId, c1.gameId, 'idempotent requestId returns identical game id');
    assert.strictEqual(byReq.size, 1, 'only one distinct game created for repeated requestId');

    const seqs = t.calls.filter(c => c.method === 'GET' && c.seq !== null).map(c => c.seq);
    for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i] > seqs[i - 1], 'X-Game-Seq strictly increasing');
    assert.strictEqual(client.isBound(), true);
    assert.strictEqual(flags.activeFallbackCount(), 0);
  } finally {
    await client.close();
    flags.dispose();
  }
  assert.strictEqual(flags.activeFallbackCount(), 0);
});

test('BackgammonClient: version-guarded store rejects older version, wrong game id, and superseded epoch; header-less 200 never marks bound', async () => {
  let mode = 'headerless';
  let seqSeen = 0;
  const games = { g1: baseGame('g1', 10) };
  const t = makeFakeTransport(async (rec) => {
    if (mode === 'delayed_old') {
      await sleep(60);
      return okBindBody(rec.link, baseGame('g1', 5, { marker: 'old_v5' }));
    }
    if (rec.link === 'tok-unit-1' && rec.seq !== null && rec.seq > seqSeen) {
      seqSeen = rec.seq;
      if (mode === 'headerless') return res(200, { ok: true, game: games.g1 }); // silent refusal: 200 body, NO headers
      return okBindBody(rec.link, games.g1);
    }
    return res(200, { ok: true, game: games.g1 });
  });
  const { client, flags, push } = makeClientWithFakes({ t });
  try {
    client.gameId = 'g1';
    client.store.gameId = 'g1';
    const b1 = await client.bind('g1');
    assert.strictEqual(b1.status, 200);
    assert.strictEqual(b1.verified, false);
    assert.strictEqual(b1.bound, false);
    assert.strictEqual(client.isBound(), false);
    const st = client.bindingStatus();
    assert.strictEqual(st.boundToken, null, 'boundToken cleared after header-less 200 refusal');
    assert.strictEqual(st.boundEpoch, null);
    assert.strictEqual(st.bound, false);
    assert.strictEqual(client.store.version, 10, 'game body from 200 still version-applied');
    assert.strictEqual(flags.degraded.has('game5c'), true);
    assert.strictEqual(flags.activeFallbackCount(), 1, 'header loss started fallback');

    // Wrong game id rejected even with higher version
    const wrong = client._applyGame(baseGame('g2', 999), { source: 'test' });
    assert.strictEqual(wrong.applied, false);
    assert.strictEqual(wrong.reason, 'wrong_game_id');
    assert.strictEqual(client.store.version, 10);

    // Older version rejected (stale GET cannot roll board backward)
    const old = client._applyGame(baseGame('g1', 7), { source: 'test_old' });
    assert.strictEqual(old.applied, false);
    assert.strictEqual(old.reason, 'older_version');
    assert.strictEqual(client.store.version, 10);

    // Superseded epoch rejected
    const staleEp = client._applyGame(baseGame('g1', 50), { source: 'test_ep', epoch: push.epoch + 99 });
    assert.strictEqual(staleEp.applied, false);
    assert.strictEqual(staleEp.reason, 'stale_epoch');
    assert.strictEqual(client.store.version, 10);

    // Equal version with older local request seq rejected
    client._applyGame(baseGame('g1', 10, { tagField: 'newer' }), { source: 'test_local', localSeq: 1000 });
    const eqOld = client._applyGame(baseGame('g1', 10, { tagField: 'older' }), { source: 'test_local', localSeq: 999 });
    assert.strictEqual(eqOld.applied, false);
    assert.strictEqual(eqOld.reason, 'stale_local_seq');
    assert.strictEqual(client.store.game.tagField, 'newer');

    // Out-of-order in-flight old GET resolves after newer v12 applied -> dropped by version guard
    mode = 'delayed_old';
    const pSlow = client.getState({ forceUnbound: true });
    await sleep(5);
    client._applyGame(baseGame('g1', 12), { source: 'newer_update' });
    await pSlow;
    assert.strictEqual(client.store.version, 12, 'slow pre-existing v5 response never rolled store back from v12');

    // Push Off while GET in flight never marks entry bound
    mode = 'ok';
    flags.handleEvent({ event: 'gameOff5c', data: '1' });
    assert.strictEqual(client.isBound(), false);
    assert.strictEqual(flags.activeFallbackCount(), 1);
  } finally {
    await client.close();
    flags.dispose();
  }
});

test('BackgammonClient: roll posts current version and applies game with no extra GET; move uses server legal; illegal move version unchanged', async () => {
  let version = 3;
  const legalMoves = [{ from: 0, to: 4, die: 4 }, { from: 11, to: 15, die: 4 }, { from: 18, to: 22, die: 4 }];
  let movePosts = 0, rollPosts = 0;
  const t = makeFakeTransport(async (rec) => {
    if (rec.method === 'GET') {
      const g = baseGame('g1', version, { dice: version === 3 ? [] : [4, 2], rolled: version !== 3, legal: version === 3 ? [] : legalMoves });
      return okBindBody(rec.link, g);
    }
    if (rec.path.endsWith('/roll')) {
      rollPosts += 1;
      assert.deepStrictEqual(rec.body, { version }, 'roll POST body is {version} with current version');
      version += 1;
      const g = baseGame('g1', version, { dice: [4, 2], rolled: true, legal: legalMoves, turn: 0 });
      return res(200, { ok: true, game: g });
    }
    if (rec.path.endsWith('/move')) {
      movePosts += 1;
      const legalMatch = legalMoves.find(m => m.from === rec.body.from && m.to === rec.body.to && m.die === rec.body.die);
      if (rec.body.version !== version || !legalMatch) {
        return res(rec.body.version !== version ? 409 : 400, { ok: false, error: rec.body.version !== version ? 'stale_game' : 'illegal_move' });
      }
      version += 1;
      const g = baseGame('g1', version, { dice: [2], rolled: true, legal: [], lastMove: { from: rec.body.from, to: rec.body.to, die: rec.body.die }, turn: 0 });
      return res(200, { ok: true, game: g });
    }
    return res(404, { ok: false });
  });

  const { client, flags } = makeClientWithFakes({ t });
  try {
    await client.createPracticeVsBot({ requestId: 'unit_roll_move_req_001' }).catch(() => null);
    // Use explicit game bind (fake POST above returned 404 -> create returned ok:false cleanly, no crash)
    client.gameId = 'g1';
    client.store.gameId = 'g1';
    await client.getState();

    const getsBeforeRoll = t.calls.filter(c => c.method === 'GET').length;
    const r = await client.roll({ refresh: false });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.versionBefore, 3);
    assert.strictEqual(r.versionAfter, 4);
    assert.deepStrictEqual(r.actionGame.dice, [4, 2]);
    assert.strictEqual(client.store.version, 4, 'roll response game applied directly to store');
    const getsAfterRoll = t.calls.filter(c => c.method === 'GET').length;
    assert.strictEqual(getsAfterRoll, getsBeforeRoll, 'zero extra GET needed after roll success (response carries view)');

    // Local legal guard: bogus move never even POSTed, version unchanged
    const lrej = await client.move({ from: -999, to: 999, die: 6 });
    assert.strictEqual(lrej.ok, false);
    assert.strictEqual(lrej.error, 'illegal_move');
    assert.strictEqual(lrej.local, true);
    assert.strictEqual(movePosts, 0, 'local legal guard prevented bogus move POST');
    assert.strictEqual(client.store.version, 4);

    // Server-authoritative illegal move via skipLocalCheck -> HTTP 400 illegal_move, version unchanged
    const srej = await client.move({ from: -999, to: 999, die: 6 }, { skipLocalCheck: true, refresh: false });
    assert.strictEqual(srej.ok, false);
    assert.strictEqual(srej.status, 400);
    assert.strictEqual(srej.error, 'illegal_move');
    assert.strictEqual(srej.postsSent, 1, 'illegal_move never retried');
    assert.strictEqual(movePosts, 1);
    assert.strictEqual(version, 4, 'fake server version unchanged');
    assert.strictEqual(client.store.version, 4, 'client version unchanged after illegal_move');

    // Legal move from server legal list
    const m = await client.move(legalMoves[0]);
    assert.strictEqual(m.ok, true);
    assert.strictEqual(m.versionBefore, 4);
    assert.strictEqual(m.versionAfter, 5);
    assert.deepStrictEqual(m.actionGame.lastMove, { from: 0, to: 4, die: 4 });
    assert.strictEqual(client.store.version, 5);
  } finally {
    await client.close();
    flags.dispose();
  }
});

test('BackgammonClient: stale_game and viewing_roll handled by bounded re-GET (bounded counts, no double GET per retry, hard cap on alternation)', async () => {
  let serverVersion = 20;
  let rollAttempts = 0;
  let mode = 'stale_once_then_ok';
  const t = makeFakeTransport(async (rec) => {
    if (rec.method === 'GET') {
      return okBindBody(rec.link, baseGame('g1', serverVersion, { turn: 0, dice: [] }));
    }
    if (rec.path.endsWith('/roll')) {
      rollAttempts += 1;
      if (mode === 'stale_once_then_ok' && rollAttempts === 1) {
        serverVersion += 2; // external change happened -> our version 20 is stale, server now at 22
        return res(409, { ok: false, error: 'stale_game' });
      }
      if (mode === 'stale_forever') {
        serverVersion += 1;
        return res(409, { ok: false, error: 'stale_game' });
      }
      if (mode === 'viewing_once_then_ok' && rollAttempts === 1) {
        return res(409, { ok: false, error: 'viewing_roll', until: Date.now() + 30 });
      }
      if (mode === 'viewing_forever') {
        return res(409, { ok: false, error: 'viewing_roll', until: Date.now() + 30 });
      }
      if (mode === 'alternating_forever') {
        serverVersion += 1;
        return rollAttempts % 2 === 1
          ? res(409, { ok: false, error: 'stale_game' })
          : res(409, { ok: false, error: 'viewing_roll', until: Date.now() + 5 });
      }
      if (rec.body.version !== serverVersion) return res(409, { ok: false, error: 'stale_game' });
      serverVersion += 1;
      return res(200, { ok: true, game: baseGame('g1', serverVersion, { dice: [3, 5], rolled: true, turn: 0 }) });
    }
    return res(404, { ok: false });
  });

  const { client, flags } = makeClientWithFakes({ t, maxStaleGameAttempts: 2, maxViewingRollAttempts: 2 });
  try {
    client.gameId = 'g1';
    client.store.gameId = 'g1';
    client._applyGame(baseGame('g1', 20, { turn: 0, dice: [] }), { source: 'seed' });

    // 1) stale_game once -> re-GET fresh version -> second POST with fresh version succeeds, exactly 1 re-GET
    let r = await client.roll({ refresh: false });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.postsSent, 2);
    assert.strictEqual(r.staleGameRetries, 1);
    assert.strictEqual(r.reGets, 1);
    assert.strictEqual(r.versionAfter, 23);

    // 2) persistent stale_game -> bounded at 1 + maxStaleGameAttempts POSTs (never loops forever)
    mode = 'stale_forever';
    rollAttempts = 0;
    r = await client.roll({ refresh: false });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'stale_game');
    assert.strictEqual(r.exhausted, true);
    assert.strictEqual(r.postsSent, 3, '1 initial + 2 bounded re-GET retries = 3 POSTs max');
    assert.strictEqual(r.reGets, 2, 're-GET count bounded by stale retry budget');

    // 3) viewing_roll once (HTTP 409 with error viewing_roll not misclassified as stale_game) -> succeeds after bounded re-GET
    mode = 'viewing_once_then_ok';
    rollAttempts = 0;
    r = await client.roll({ refresh: false });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.viewingRollRetries, 1);
    assert.strictEqual(r.staleGameRetries, 0, 'viewing_roll not counted as stale_game');

    // 4) persistent viewing_roll -> bounded re-GET stops at budget, never tight-loops
    mode = 'viewing_forever';
    rollAttempts = 0;
    r = await client.roll({ refresh: false });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'viewing_roll');
    assert.strictEqual(r.exhausted, true);
    assert.strictEqual(r.postsSent, 3, '1 initial + 2 bounded viewing_roll retries = 3 POSTs max');

    // 5) Alternating stale_game + viewing_roll forever is still hard-bounded: per-type budgets stop it at <= 1 + maxStale + maxViewing POSTs
    mode = 'alternating_forever';
    rollAttempts = 0;
    r = await client.roll({ refresh: false });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.exhausted, true, 'bounded budget exhaustion, never unbounded loop');
    assert.ok(r.postsSent <= 1 + 2 + 2, `postsSent (${r.postsSent}) <= 1 + maxStale (2) + maxViewing (2) = 5`);
  } finally {
    await client.close();
    flags.dispose();
  }
});

test('BackgammonClient: ambiguous network error after POST re-fetches once and never blind-retries POST', async () => {
  let serverVersion = 50;
  let rollPosts = 0;
  const t = makeFakeTransport(async (rec) => {
    if (rec.method === 'GET') return okBindBody(rec.link, baseGame('g1', serverVersion, { dice: [6, 1], rolled: true }));
    if (rec.path.endsWith('/roll')) {
      rollPosts += 1;
      serverVersion += 1; // server COMMITTED the roll, but socket died before client got response
      throw new Error('socket hang up (ambiguous outcome)');
    }
    return res(404, { ok: false });
  });
  const { client, flags } = makeClientWithFakes({ t });
  try {
    client.gameId = 'g1';
    client.store.gameId = 'g1';
    client._applyGame(baseGame('g1', 50, { dice: [] }), { source: 'seed' });

    const r = await client.roll({ refresh: false });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'network_error_after_post');
    assert.strictEqual(rollPosts, 1, 'ambiguous POST must NEVER be blind-retried');
    assert.strictEqual(r.reFetched, true);
    assert.strictEqual(r.versionBefore, 50);
    assert.strictEqual(r.versionAfter, 51);
    assert.strictEqual(r.versionAdvanced, true, 're-GET discovered server already committed the roll');
    assert.strictEqual(client.store.version, 51, 'store converged via re-GET');
  } finally {
    await client.close();
    flags.dispose();
  }
});

test('BackgammonClient: coalesced hint refetch handles bursts with <=1 in-flight refetch, 1 queued follow-up, stale-epoch hints ignored', async () => {
  let version = 100;
  let boundGets = 0;
  let maxBoundInFlight = 0, boundInFlight = 0;
  const t = makeFakeTransport(async (rec) => {
    if (rec.method !== 'GET') return res(404, { ok: false });
    if (!rec.unbound) {
      boundGets += 1;
      boundInFlight += 1;
      maxBoundInFlight = Math.max(maxBoundInFlight, boundInFlight);
      await sleep(35); // simulate slow loopback response so hints overlap in-flight refetch
      boundInFlight -= 1;
    }
    return okBindBody(rec.link, baseGame('g1', version));
  });
  const { client, flags, push } = makeClientWithFakes({ t, hintCoalesceMs: 40 });
  try {
    await client.bind('g1');
    assert.strictEqual(client.isBound(), true);
    boundGets = 0;

    const totalHints = 35; // 20 in burst 1 + 15 in burst 2
    // Burst 1: 20 hints in the coalesce window -> 1 refetch after window
    for (let i = 0; i < 20; i++) {
      version += 1;
      push.emit('event', { event: 'gameHint5c', data: '1', id: String(200 + i), epoch: push.epoch });
    }
    // Stale-epoch hints injected in the middle -> ignored, do not schedule extra refetches
    for (let i = 0; i < 5; i++) {
      push.emit('event', { event: 'gameHint5c', data: '1', id: 'stale' + i, epoch: push.epoch - 1 });
    }
    await sleep(60); // refetch 1 now in flight (35ms response underway / overlapping tail)
    // Burst 2: 15 more hints while refetch is in flight or finishing -> collapse into at most 1 queued follow-up
    for (let i = 0; i < 15; i++) {
      version += 1;
      push.emit('event', { event: 'gameHint5c', data: '1', id: String(300 + i), epoch: push.epoch });
    }

    const idle = await client.whenIdle({ timeoutMs: 4000 });
    assert.strictEqual(idle, true, 'refetches drained');

    assert.strictEqual(client.stats.hintsReceived, totalHints, '35 non-stale hints seen');
    assert.strictEqual(client.stats.hintsDroppedStaleEpoch, 5, '5 stale-epoch hints discarded');
    assert.ok(client.stats.hintRefetchesStarted <= 4, `coalesced refetches (${client.stats.hintRefetchesStarted}) << hints (35)`);
    assert.ok(client.stats.hintRefetchesStarted >= 1);
    assert.strictEqual(client.stats.maxConcurrentRefetches, 1, 'at most 1 refetch in flight at any moment');
    assert.strictEqual(maxBoundInFlight, 1, 'header-bearing ledger GETs never overlap on the wire');
    assert.strictEqual(client.store.version, version, 'store converged to latest version after coalesced burst');
    assert.ok(client.stats.appliedBySource.hint_refetch >= 1, 'hint refetch results applied to store');
  } finally {
    await client.close();
    flags.dispose();
  }
});

test('BackgammonClient: push Off fallback poller uses unbound session-cookie GETs (no bind headers), single timer, converges, stops only on verified rebind', async () => {
  let version = 7;
  let lastPeerSeq = 0;
  const token = 'tok-unit-1';
  const t = makeFakeTransport(async (rec) => {
    const g = baseGame('g1', version, { dice: [2, 3], rolled: true });
    if (!rec.unbound && rec.link === token && rec.seq !== null && rec.seq > lastPeerSeq) {
      lastPeerSeq = rec.seq;
      return okBindBody(rec.link, g);
    }
    return res(200, { ok: true, game: g }); // unbound OR silent-refusal: 200 body without headers
  });

  const flags = new PushFlags({ fallbackCadenceMs: { game5c: 50, account: 60000, lounge: 60000, notice: 60000 } });
  const { client, ledger } = makeClientWithFakes({ t, flags, fallbackCadenceMs: 50 });

  try {
    flags.handleEvent({ event: 'tableLink5', data: token });
    flags.handleEvent({ event: 'gameOn5c', data: '1' });
    await client.bind('g1');
    assert.strictEqual(client.isBound(), true);
    assert.strictEqual(flags.activeFallbackCount(), 0, 'push On + verified bind -> 0 fallback timers');
    assert.strictEqual(ledger.activeRenewalTimers(), 1);

    // Push Off: renewal stops IMMEDIATELY, exactly ONE fallback poller starts
    flags.handleEvent({ event: 'gameOff5c', data: '1' });
    assert.strictEqual(ledger.activeRenewalTimers(), 0, 'lease renewals stopped immediately on gameOff5c');
    assert.strictEqual(flags.activeFallbackCount(), 1, 'exactly 1 fallback timer on gameOff5c');
    flags.handleEvent({ event: 'gameOff5c', data: '1' }); // duplicate Off must not multiply timers
    assert.strictEqual(flags.activeFallbackCount(), 1);

    // External server version advances with ZERO hints -> fallback poll converges client state
    await sleep(60); // let at least one scheduled tick run
    const callsBeforeExternal = t.calls.length;
    version = 12; // opponent/bot action while push Off (simulated locally, 0 gameHint5c emitted)
    const converged = await waitUntil(() => client.store.version >= 12, 2000);
    assert.strictEqual(converged, true, 'fallback poller converged version to 12 without any hints');

    const fallbackRequests = t.stats.requests.slice(-8).filter(r => r.method === 'GET');
    assert.ok(t.calls.length > callsBeforeExternal);
    // Verify explicit pollOnce + all fallback GETs sent zero bind headers
    const beforeExplicit = t.calls.length;
    const pr = await client.pollOnce();
    assert.strictEqual(pr.skipped, false);
    assert.strictEqual(pr.status, 200);
    assert.strictEqual(pr.echoedXTableLink, null, 'fallback poll response has no X-Table-Link');
    const lastCall = t.calls[beforeExplicit];
    assert.strictEqual(lastCall.unbound, true);
    assert.strictEqual(lastCall.link, null, 'no X-Table-Link sent on fallback poll');
    assert.strictEqual(lastCall.seq, null, 'no X-Game-Seq sent on fallback poll');

    // In-flight dedup on concurrent pollOnce while slow GET pending (deterministic)
    {
      const prevHandlerGet = t.calls.length;
      let releaseSlowGet;
      const baseGet = t.get;
      let holdUnbound = true;
      t.get = async (p, opts = {}) => {
        if (holdUnbound && opts.unbound) await new Promise(r => { releaseSlowGet = r; });
        return baseGet.call(t, p, opts);
      };
      const p1 = client.pollOnce();
      await waitUntil(() => typeof releaseSlowGet === 'function', 1000);
      const p2Result = await client.pollOnce(); // concurrent tick while first poll in flight
      assert.strictEqual(p2Result.skipped, true);
      assert.strictEqual(p2Result.reason, 'in_flight');
      holdUnbound = false;
      releaseSlowGet();
      await p1;
      t.get = baseGet;
      assert.ok(t.calls.length === prevHandlerGet + 1, 'concurrent fallback tick sent zero extra GETs');
      assert.strictEqual(client.stats.maxConcurrentFallbackGets, 1, 'fallback GETs never overlap');
    }

    // gameOn5c flag alone does NOT drop fallback before rebind headers verified:
    let releaseRebind;
    const origGet = t.get.bind(t);
    let holdNext = false;
    t.get = async (p, opts = {}) => {
      if (holdNext && opts.headers && opts.headers['X-Table-Link']) {
        await new Promise(r => { releaseRebind = r; });
      }
      return origGet(p, opts);
    };
    holdNext = true;
    flags.handleEvent({ event: 'gameOn5c', data: '1' });
    await waitUntil(() => typeof releaseRebind === 'function', 1000);
    assert.strictEqual(flags.activeFallbackCount(), 1, 'fallback kept active during rebind GET in flight');
    holdNext = false;
    releaseRebind();
    const stopped = await waitUntil(() => flags.activeFallbackCount() === 0, 2000);
    assert.strictEqual(stopped, true, 'fallback stopped after verified rebind headers');
    assert.strictEqual(client.isBound(), true);
    assert.strictEqual(ledger.activeRenewalTimers(), 1);

    const closed = await client.close('unit_done');
    assert.deepStrictEqual(closed, { closed: true, activeRenewalTimers: 0, activeReprobeTimers: 0, activeFallbackCount: 0 });
  } finally {
    await client.close();
    flags.dispose();
  }
  assert.strictEqual(flags.activeFallbackCount(), 0);
});

test('BackgammonClient: header-less 200 refusal recovery via bounded re-probe keeps seq monotonic and restores verified binding', async () => {
  let acceptBind = false;
  let lastPeerSeq = 0;
  const token = 'tok-unit-1';
  const t = makeFakeTransport(async (rec) => {
    const g = baseGame('g1', 30);
    if (!rec.unbound && acceptBind && rec.link === token && rec.seq !== null && rec.seq > lastPeerSeq) {
      lastPeerSeq = rec.seq;
      return okBindBody(rec.link, g);
    }
    return res(200, { ok: true, game: g });
  });

  const { client, flags, ledger } = makeClientWithFakes({ t, reprobeBackoffMs: [40, 80] });
  try {
    flags.handleEvent({ event: 'tableLink5', data: token });
    flags.handleEvent({ event: 'gameOn5c', data: '1' });
    const r = await client.bind('g1');
    assert.strictEqual(r.verified, false);
    assert.strictEqual(client.bindingStatus().boundToken, null);
    assert.strictEqual(flags.activeFallbackCount(), 1, 'fallback active during header-loss');
    assert.strictEqual(ledger.activeReprobeTimers(), 1, 'bounded re-probe timer armed (one max)');

    acceptBind = true; // server push recovered (before any SSE Off pulse)
    const recovered = await waitUntil(() => client.isBound() && flags.activeFallbackCount() === 0, 2500);
    assert.strictEqual(recovered, true, 'bounded re-probe recovered verified binding and stopped fallback');
    assert.strictEqual(flags.degraded.has('game5c'), false);
    assert.strictEqual(ledger.activeReprobeTimers(), 0, 'reprobe timer cleared once verified');
    assert.strictEqual(ledger.activeRenewalTimers(), 1);

    const seqs = t.calls.filter(c => c.seq !== null).map(c => c.seq);
    assert.ok(seqs.length >= 2, `at least initial refused bind + recovery re-probe ran (got ${seqs.length})`);
    for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i] > seqs[i - 1], 'seq strictly monotonic across failures and re-probes');
  } finally {
    await client.close();
    flags.dispose();
  }
});

test('BackgammonClient: 401 on read/action blocks fallback polling immediately and never calls /login; checkerCount helper', async () => {
  const t = makeFakeTransport(async (rec) => {
    if (rec.method === 'GET' && rec.path.includes('/backgammon/')) {
      return res(401, { ok: false, error: 'not_authenticated' });
    }
    return res(404, { ok: false });
  });
  const flags = new PushFlags({ fallbackCadenceMs: { game5c: 40 } });
  flags.enableResource('game5c');
  flags.handleEvent({ event: 'gameOff5c', data: '1' });
  assert.strictEqual(flags.activeFallbackCount(), 1);
  const { client } = makeClientWithFakes({ t, flags });
  try {
    client.gameId = 'g1';
    await client.pollOnce();
    assert.strictEqual(flags.authBlocked, true);
    assert.strictEqual(flags.activeFallbackCount(), 0, '401 stops all fallback timers immediately');
    await flags.tickNow('game5c', 'after_401');
    assert.strictEqual(client.stats.fallbackPollsStarted, 1, 'no further fallback polls while authBlocked');
    assert.strictEqual(t.stats.loginCount, 0, 'zero /login attempts on 401');
  } finally {
    await client.close();
    flags.dispose();
  }

  const g = baseGame('g1', 1);
  assert.strictEqual(checkerCount(g, 0), 15);
  assert.strictEqual(checkerCount(g, 1), 15);
});

// ---------------------------------------------------------------------------
// BUILD RUN 5 — Doubling cube core + pure state parser unit tests (offline, zero sockets)
// ---------------------------------------------------------------------------
const { cubeState, cubeOfferedToMe } = require('../backgammon-core.cjs');

test('cubeState + cubeOfferedToMe parse numeric/object/absent offer shapes defensively', () => {
  for (const empty of [null, undefined, {}, { cube: null, doubleOffer: null }, { doubleOffer: false }]) {
    const c = cubeState(empty);
    assert.strictEqual(c.value, 1);
    assert.strictEqual(c.owner, null);
    assert.strictEqual(c.ownerSeat, null);
    assert.strictEqual(c.pendingOffer, false);
    assert.strictEqual(c.offeredBySeat, null);
    assert.strictEqual(cubeOfferedToMe(empty), false);
  }

  const c1 = cubeState({ cube: 2, cubeOwner: 1 });
  assert.strictEqual(c1.value, 2);
  assert.strictEqual(c1.ownerSeat, 1);
  assert.strictEqual(c1.pendingOffer, false);

  const c2 = cubeState({ cube: { value: 4, owner: 0 }, cubeValue: 8 });
  assert.strictEqual(c2.value, 4);
  assert.strictEqual(c2.ownerSeat, 0);

  const c3 = cubeState({ cubeValue: 8, cubeOwnerSeat: '1' });
  assert.strictEqual(c3.value, 8);
  assert.strictEqual(c3.owner, 1);
  assert.strictEqual(c3.ownerSeat, 1);

  const offerObj = { cube: 1, seat: 1, doubleOffer: { by: 0, value: 2 } };
  const co = cubeState(offerObj);
  assert.strictEqual(co.value, 1);
  assert.strictEqual(co.pendingOffer, true);
  assert.strictEqual(co.offeredBySeat, 0);
  assert.strictEqual(co.offer.value, 2);
  assert.strictEqual(co.offeredTo, 1);
  assert.strictEqual(cubeOfferedToMe(offerObj), true);
  assert.strictEqual(cubeOfferedToMe({ ...offerObj, seat: 0 }), false);

  const offerBy1 = { seat: 0, cubeOffer: 1 };
  assert.strictEqual(cubeState(offerBy1).pendingOffer, true);
  assert.strictEqual(cubeState(offerBy1).offeredBySeat, 1);
  assert.strictEqual(cubeOfferedToMe(offerBy1), true);

  const offerBool = { seat: 0, doubleOffer: true, doubleOfferBy: 1 };
  assert.strictEqual(cubeState(offerBool).offeredBySeat, 1);
  assert.strictEqual(cubeOfferedToMe(offerBool), true);
});

test('BackgammonClient cube actions hit /double /accept /decline with version+requestId and bounded retry semantics', async () => {
  let mode = 'offer_ok';
  const state = { v: 5, game: baseGame('gcube', 5, { seat: 0, turn: 0, dice: [], cube: 1 }) };
  const t = makeFakeTransport(async (rec) => {
    if (rec.method === 'GET' && rec.path === '/api/369tables/backgammon/gcube') {
      return res(200, { ok: true, game: state.game });
    }
    if (rec.method === 'POST' && rec.path === '/api/369tables/backgammon/gcube/double') {
      if (mode === 'offer_ok') {
        state.game = { ...state.game, version: state.v = state.v + 1, doubleOffer: { by: 0, value: 2 }, cube: 1 };
        return res(200, { ok: true, game: state.game });
      }
      if (mode === 'stale_then_ok') {
        if (state.game.version < 7) {
          state.game = { ...state.game, version: 7 };
          return res(409, { ok: false, error: 'stale_game' });
        }
        state.game = { ...state.game, version: 8 };
        return res(200, { ok: true, game: state.game });
      }
      if (mode === 'viewing_then_ok') {
        if (state.game.version < 9) {
          state.game = { ...state.game, version: 9 };
          return res(409, { ok: false, error: 'viewing_roll', until: Date.now() + 5 });
        }
        return res(200, { ok: true, game: state.game });
      }
      if (mode === 'cannot_double') {
        return res(409, { ok: false, error: 'cannot_double' });
      }
    }
    if (rec.method === 'POST' && rec.path === '/api/369tables/backgammon/gcube/accept') {
      if (mode === 'accept_ok') {
        state.game = { ...state.game, version: state.game.version + 1, cube: 2, cubeOwner: 1, doubleOffer: null };
        return res(200, { ok: true, game: state.game });
      }
      return res(409, { ok: false, error: 'no_double_offer' });
    }
    if (rec.method === 'POST' && rec.path === '/api/369tables/backgammon/gcube/decline') {
      if (mode === 'decline_ok') {
        state.game = { ...state.game, version: state.game.version + 1, status: 'finished', winner: 0, doubleOffer: null };
        return res(200, { ok: true, game: state.game });
      }
      return res(409, { ok: false, error: 'no_double_offer' });
    }
    return res(404, { ok: false, error: 'not_found' });
  });

  const { client } = makeClientWithFakes({ t });
  try {
    client.gameId = 'gcube';
    client._resetStoreForNewGame('gcube');

    const rOffer = await client.double();
    assert.strictEqual(rOffer.ok, true);
    const dPosts1 = t.calls.filter(c => c.method === 'POST' && c.path.endsWith('/double'));
    assert.strictEqual(dPosts1.length, 1);
    assert.strictEqual(dPosts1[0].body.version, 5);
    assert.match(dPosts1[0].body.requestId, /^[a-zA-Z0-9_-]{16,100}$/);
    assert.strictEqual(rOffer.requestId, dPosts1[0].body.requestId);
    assert.strictEqual(rOffer.cube.pendingOffer, true);
    assert.strictEqual(rOffer.cube.offer.value, 2);

    // One requestId per call
    mode = 'cannot_double';
    const cBefore = t.calls.filter(c => c.method === 'POST' && c.path.endsWith('/double')).length;
    const rNo = await client.double({ refresh: false });
    assert.strictEqual(rNo.ok, false);
    assert.strictEqual(rNo.status, 409);
    assert.strictEqual(rNo.error, 'cannot_double');
    assert.deepStrictEqual(rNo.raw, { ok: false, error: 'cannot_double' });
    assert.strictEqual(rNo.postsSent, 1, 'cannot_double is never retried');
    const cAfterPosts = t.calls.filter(c => c.method === 'POST' && c.path.endsWith('/double'));
    assert.strictEqual(cAfterPosts.length - cBefore, 1);
    assert.notStrictEqual(cAfterPosts[cAfterPosts.length - 1].body.requestId, dPosts1[0].body.requestId, 'new requestId per call');

    // invalid requestId rejected locally without POST
    const beforeInv = t.calls.filter(c => c.method === 'POST').length;
    const rInv = await client.double({ requestId: 'bad' });
    assert.strictEqual(rInv.ok, false);
    assert.strictEqual(rInv.error, 'invalid_request_id');
    assert.strictEqual(t.calls.filter(c => c.method === 'POST').length, beforeInv);

    // stale_game bounded retry -> 200
    mode = 'stale_then_ok';
    state.game = { ...state.game, version: 6, doubleOffer: null };
    const rStale = await client.double();
    assert.strictEqual(rStale.ok, true, 'stale_game retried after re-GET: ' + JSON.stringify(rStale));
    assert.strictEqual(rStale.staleGameRetries, 1);

    // viewing_roll bounded retry -> 200
    mode = 'viewing_then_ok';
    state.game = { ...state.game, version: 8, doubleOffer: null };
    const rView = await client.double({ maxViewingRollAttempts: 3 });
    assert.strictEqual(rView.ok, true, 'viewing_roll retried after re-GET: ' + JSON.stringify(rView));
    assert.strictEqual(rView.viewingRollRetries, 1);

    // acceptDouble -> /accept, no_double_offer verbatim without retry, then cube=2 owner 1
    const rAccNo = await client.acceptDouble();
    assert.strictEqual(rAccNo.ok, false);
    assert.strictEqual(rAccNo.status, 409);
    assert.strictEqual(rAccNo.error, 'no_double_offer');
    assert.deepStrictEqual(rAccNo.raw, { ok: false, error: 'no_double_offer' });
    mode = 'accept_ok';
    const rAcc = await client.acceptDouble();
    assert.strictEqual(rAcc.ok, true);
    assert.strictEqual(rAcc.cube.value, 2);
    assert.strictEqual(rAcc.cube.ownerSeat, 1);
    const accPosts = t.calls.filter(c => c.method === 'POST' && c.path.endsWith('/accept'));
    assert.strictEqual(accPosts.length, 2);
    assert.ok(accPosts.every(p => p.body.requestId && typeof p.body.version === 'number'));

    // declineDouble -> /decline, no_double_offer verbatim, then finished winner offerer
    const rDecNo = await client.declineDouble();
    assert.strictEqual(rDecNo.ok, false);
    assert.strictEqual(rDecNo.error, 'no_double_offer');
    mode = 'decline_ok';
    const rDec = await client.declineDouble();
    assert.strictEqual(rDec.ok, true);
    assert.strictEqual(rDec.game.status, 'finished');
    assert.strictEqual(rDec.game.winner, 0);
    const decPosts = t.calls.filter(c => c.method === 'POST' && c.path.endsWith('/decline'));
    assert.strictEqual(decPosts.length, 2);
    assert.strictEqual(t.stats.loginCount, 0);
  } finally {
    await client.close('unit_cube_done');
  }
});
