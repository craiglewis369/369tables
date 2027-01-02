'use strict';
// Offline unit tests for ChessMultiClient core (BUILD RUN 15c Stage 16 Part 1).
// ZERO sockets, ZERO real timers, ZERO staging contact: fake transport only (+ fake ledger/push/flags, no timers).

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  ChessMultiClient,
  STAGING_ORIGIN,
  CHESS_MULTI_PATH,
  CHESS_MULTI_LOBBY_BIND_KEY,
  LOBBY_BIND_KEY,
  HINT_EVENT,
  REQUEST_ID_RE,
  BOARD_SIZE,
  BOARD_CELLS,
  DEFAULT_VALUES,
  makeChessMultiRequestId,
  buildChessMultiCreateBody,
  indexToCoord,
  coordToIndex,
  localCoord,
  rotate,
  indexToSquare,
  squareToIndex,
  isPromotionCoord,
  isPawnPromotion,
  legalFromView,
} = require('../chess-multi-core.cjs');
const { AggravationClient } = require('../aggravation-core.cjs');
const { BackgammonClient } = require('../backgammon-core.cjs');

const GAME_ID = 'cmunittests0123456789';

function emptyLegal() {
  return Array.from({ length: BOARD_CELLS }, () => []);
}

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function makeView(overrides = {}) {
  const base = {
    id: GAME_ID,
    version: 4,
    kind: 'chess-multi',
    status: 'active',
    playerCount: 3,
    freePlay: true,
    buyIn: 0,
    seat: 'red',
    bank: 25000,
    serverNow: 1800000000000,
    map: Array(BOARD_CELLS).fill(true),
    players: [
      { name: 'Alice', color: 'red', isBot: false },
      { name: 'Bot1', color: 'blue', isBot: true },
      { name: 'Bot2', color: 'green', isBot: true },
    ],
    values: { ...DEFAULT_VALUES },
    legal: emptyLegal(),
    state: {
      board: Array(BOARD_CELLS).fill(null),
      colors: ['red', 'blue', 'green', 'yellow'],
      turn: 'red',
      active: true,
      eliminated: [],
      history: [],
      finished: false,
      draw: false,
    },
  };
  const out = { ...base, ...overrides };
  if (overrides.state) out.state = { ...base.state, ...overrides.state };
  return out;
}

function placePiece(view, xy, cell) {
  const idx = coordToIndex(xy);
  assert.notEqual(idx, null, `valid square ${JSON.stringify(xy)}`);
  view.state.board[idx] = cell ? { ...cell } : null;
  return idx;
}

function setLegal(view, pairs) {
  view.legal = emptyLegal();
  for (const [from, tos] of pairs) {
    const f = Array.isArray(from) ? coordToIndex(from) : from;
    view.legal[f] = tos.map(t => (Array.isArray(t) ? coordToIndex(t) : t));
  }
}

function makeFakeLedger() {
  const em = new EventEmitter();
  const binds = [];
  const unbinds = [];
  const entries = new Map();
  em.binds = binds;
  em.unbinds = unbinds;
  em.bind = async (key, opts) => {
    binds.push({ key, ...opts });
    return {
      status: 200,
      verified: true,
      bound: true,
      game: { ok: true, games: [{ id: GAME_ID, status: 'active' }], bank: 25000 },
    };
  };
  em.rebind = async (opts) => {
    binds.push({ rebind: true, ...opts });
    return { status: 200, verified: true, bound: true, game: null };
  };
  em.unbind = (key) => { unbinds.push(key); entries.delete(key); return true; };
  em.getEntry = (key) => entries.get(key) || null;
  em.setEntry = (key, val) => entries.set(key, val);
  em.activeRenewalTimers = () => 0;
  em.activeReprobeTimers = () => 0;
  em.dispose = async () => {};
  return em;
}

function makeFakeFlags() {
  return {
    authBlocked: false,
    degraded: new Set(),
    pendingRebind: new Set(),
    push: { game5c: true },
    tableLink: { known: false, on: false, token: null },
    setFallbackHandler() {},
    setAuthBlocked(v) { this.authBlocked = Boolean(v); },
    enableResource() {},
    disableResource() {},
    activeFallbacks() { return 0; },
    activeFallbackCount() { return 0; },
    dispose() {},
  };
}

function makeFakePush() {
  const em = new EventEmitter();
  em.state = 'open';
  em.epoch = 1;
  em.token5 = 'tok_chess_multi_unit';
  em.connectCalls = 0;
  em.connect = async () => {
    em.connectCalls += 1;
    throw new Error('SOCKETS_FORBIDDEN_IN_UNIT_TESTS');
  };
  em.close = async () => ({ closed: true });
  em.dispose = async () => {};
  return em;
}

// Offline fake server transport. Zero network. Supports configurable envelopes and scripted conflicts.
function makeFakeTransport(initialView, opts = {}) {
  let cur = clone(initialView);
  const calls = { gets: [], posts: [] };
  const script = { postQueue: [] };
  const chatMessages = opts.chatMessages || [{ user: 'Bot1', text: 'glhf', at: 1 }];
  const token = 'tok_chess_multi_unit';
  const includeOkOnPost = opts.includeOkOnPost !== undefined ? opts.includeOkOnPost : true;
  const barePostView = opts.barePostView === true;

  function okEnvelope(g) {
    if (barePostView) return clone(g);
    return includeOkOnPost ? { ok: true, game: clone(g) } : { game: clone(g) };
  }

  const transport = {
    baseUrl: STAGING_ORIGIN,
    stats: { loginCount: 0 },
    calls,
    getGame() { return clone(cur); },
    setGame(g) { cur = clone(g); },
    queuePost(entry) { script.postQueue.push(entry); },
    async get(path, getOpts = {}) {
      calls.gets.push({ path, opts: clone(getOpts) || {} });
      if (path === CHESS_MULTI_PATH) {
        return { status: 200, headers: {}, json: () => ({ ok: true, games: [{ id: cur.id, status: cur.status }], bank: 25000 }) };
      }
      if (path === CHESS_MULTI_PATH + '/' + cur.id + '/chat') {
        const reqTok = getOpts.headers && getOpts.headers['x-table-link'];
        return {
          status: 200,
          headers: reqTok ? { 'x-table-link': reqTok } : {},
          json: () => ({ ok: true, messages: clone(chatMessages), canSend: true }),
        };
      }
      if (path === CHESS_MULTI_PATH + '/' + cur.id) {
        return { status: 200, headers: {}, json: () => ({ game: clone(cur) }) }; // {game} without ok:true on GET
      }
      return { status: 404, headers: {}, json: () => ({ ok: false, error: 'not_found' }) };
    },
    async post(path, body) {
      const sent = clone(body);
      calls.posts.push({ path, body: sent });
      if (script.postQueue.length) {
        const s = script.postQueue.shift();
        if (s.bumpVersion) cur.version += 1;
        return { status: s.status, headers: {}, json: () => clone(s.json) };
      }
      if (path === CHESS_MULTI_PATH) {
        const g = clone(cur);
        g.id = 'cmcreated000000000001';
        g.version = 1;
        g.status = body.bots > 0 ? 'active' : 'waiting';
        g.freePlay = body.freePlay;
        g.playerCount = body.playerCount;
        if (body.values) g.values = clone(body.values);
        cur = g;
        return { status: 200, headers: {}, json: () => ({ ok: true, game: clone(cur) }) };
      }
      const prefix = CHESS_MULTI_PATH + '/' + cur.id;
      if (!path.startsWith(prefix)) {
        return { status: 404, headers: {}, json: () => ({ ok: false, error: 'bad_path' }) };
      }
      const sub = path.slice(prefix.length);
      if (sub === '/chat') {
        if (typeof body.text !== 'string' || body.text.length < 1 || body.text.length > 120) {
          return { status: 400, headers: {}, json: () => ({ ok: false, error: 'chat_text_too_long' }) };
        }
        chatMessages.push({ user: 'Alice', text: body.text, at: chatMessages.length + 1 });
        return { status: 200, headers: {}, json: () => ({ ok: true, messages: clone(chatMessages), canSend: true }) };
      }
      if (body.version !== cur.version) {
        return { status: 409, headers: {}, json: () => ({ ok: false, error: 'stale_game' }) };
      }
      if (sub === '/join') {
        if (body.confirmBuyIn !== 0) {
          return { status: 400, headers: {}, json: () => ({ ok: false, error: 'buy_in_confirmation_required' }) };
        }
        cur.status = 'active';
        cur.state.active = true;
      } else if (sub === '/move') {
        if (!Number.isInteger(body.from) || !Number.isInteger(body.to)) {
          return { status: 400, headers: {}, json: () => ({ ok: false, error: 'invalid_move' }) };
        }
        if (opts.applyMove) {
          opts.applyMove(cur, body);
        } else {
          cur.state.history.push({ color: cur.state.turn, from: body.from, to: body.to, piece: 'p', promotion: body.promotion || null });
        }
      } else if (sub === '/resign' || sub === '/cancel') {
        cur.status = 'finished';
        cur.state.finished = true;
        cur.legal = emptyLegal();
      } else {
        return { status: 404, headers: {}, json: () => ({ ok: false, error: 'unknown_action' }) };
      }
      cur.version += 1;
      return { status: 200, headers: {}, json: () => okEnvelope(cur) };
    },
  };
  return transport;
}

async function makeClient(t, view, transportOpts = {}, clientOpts = {}) {
  const transport = makeFakeTransport(view || makeView(), transportOpts);
  const ledger = makeFakeLedger();
  const flags = makeFakeFlags();
  const push = makeFakePush();
  const client = new ChessMultiClient({
    transport,
    ledger,
    flags,
    push,
    session: { markNeedsAuth() {} },
    reconnect: false,
    maxActionWaitMs: 60,
    ...clientOpts,
  });
  if (view && view.id) {
    client.gameId = view.id;
    client.store.gameId = view.id;
  }
  t.after(async () => {
    await client.close('unit_test_done');
    assert.equal(push.connectCalls, 0, 'unit test must never open a push socket');
  });
  return { client, transport, ledger, flags, push };
}

// ---------------------------------------------------------------------------

test('class inheritance, gamePath/gameKey/hint, staging-only constructor guards, pure helpers', (t) => {
  assert.ok(ChessMultiClient.prototype instanceof AggravationClient);
  assert.ok(ChessMultiClient.prototype instanceof BackgammonClient);
  assert.equal(ChessMultiClient.prototype.resign, AggravationClient.prototype.resign);
  assert.equal(ChessMultiClient.prototype.cancel, AggravationClient.prototype.cancel);
  assert.equal(ChessMultiClient.prototype.cleanupGame, AggravationClient.prototype.cleanupGame);
  assert.equal(ChessMultiClient.prototype.bind, BackgammonClient.prototype.bind);
  assert.equal(ChessMultiClient.prototype.sendChat, AggravationClient.prototype.sendChat);
  assert.equal(CHESS_MULTI_PATH, '/api/369tables/chess-multi');
  assert.equal(LOBBY_BIND_KEY, 'chess-multi:');
  assert.equal(CHESS_MULTI_LOBBY_BIND_KEY, 'chess-multi:');
  assert.equal(HINT_EVENT, 'gameHint5c');

  const fakeTransport = { baseUrl: STAGING_ORIGIN, get: async () => { throw new Error('no'); }, post: async () => { throw new Error('no'); } };
  const probe = new ChessMultiClient({ transport: fakeTransport, session: {} });
  t.after(() => probe.close('unit_test_done'));
  assert.equal(probe.gamePath('abc123'), '/api/369tables/chess-multi/abc123');
  assert.equal(probe.gameKey('abc123'), 'chess-multi:abc123');
  assert.equal(probe.baseUrl, STAGING_ORIGIN);

  assert.throws(() => new ChessMultiClient({ baseUrl: 'https://369tables.app', transport: fakeTransport, session: {} }), /origin policy/);
  // live https with allowLive:true now constructs (inherited policy)
  const liveOk = new ChessMultiClient({ baseUrl: 'https://369tables.app', allowLive: true, transport: fakeTransport, session: {} });
  assert.equal(liveOk.baseUrl, 'https://369tables.app');
  // loopback-to-loopback mismatch tolerated by origin policy (all local)
  const mismatchOk = new ChessMultiClient({ transport: { ...fakeTransport, baseUrl: 'http://127.0.0.1:3000' }, session: {} });
  assert.equal(mismatchOk.transport.baseUrl, 'http://127.0.0.1:3000');
});

test('coord roundtrip for all 196 indices, bounds, algebraic mapping and rotate/local rotation spot checks', () => {
  assert.equal(BOARD_SIZE, 14);
  assert.equal(BOARD_CELLS, 196);
  for (let i = 0; i < BOARD_CELLS; i += 1) {
    const expected = [i % 14, Math.floor(i / 14)];
    const xy = indexToCoord(i);
    assert.deepEqual(xy, expected);
    assert.equal(coordToIndex(xy), i);
    assert.equal(coordToIndex({ x: xy[0], y: xy[1] }), i);
    assert.equal(coordToIndex(`${xy[0]},${xy[1]}`), i);
    assert.equal(coordToIndex(indexToSquare(i)), i);
    assert.equal(squareToIndex(indexToSquare(i)), i);
    for (let c = 0; c < 4; c += 1) {
      const lc = localCoord(i, c);
      assert.deepEqual(lc, localCoord(xy, c));
      assert.deepEqual(rotate(lc, c), xy, `local frame c=${c} inverts at i=${i}`);
      assert.deepEqual(localCoord(i, c), rotate(xy, (4 - c) % 4));
    }
  }

  assert.equal(indexToCoord(-1), null);
  assert.equal(indexToCoord(196), null);
  assert.equal(indexToCoord(2.5), null);
  assert.equal(coordToIndex([-1, 0]), null);
  assert.equal(coordToIndex([14, 0]), null);
  assert.equal(coordToIndex('z1'), null);
  assert.equal(coordToIndex('a15'), null);
  assert.equal(coordToIndex('a0'), null);

  // Algebraic convention: files a..n -> x 0..13, ranks 1..14 -> y = 14 - rank.
  assert.deepEqual(indexToCoord(coordToIndex('e2')), [4, 12]);
  assert.equal(coordToIndex('a14'), 0);
  assert.equal(coordToIndex('n1'), 195);
  assert.equal(indexToSquare(0), 'a14');
  assert.equal(indexToSquare(195), 'n1');

  // rotate table: c0 [x,y], c1 [y,13-x], c2 [13-x,13-y], c3 [13-y,x]
  assert.deepEqual(rotate([2, 5], 0), [2, 5]);
  assert.deepEqual(rotate([2, 5], 1), [5, 11]);
  assert.deepEqual(rotate([2, 5], 2), [11, 8]);
  assert.deepEqual(rotate([2, 5], 3), [8, 2]);

  // Color 0 pawn at y=1 promotes (local-to-rank = local[1] = y <= 6).
  assert.deepEqual(localCoord([5, 1], 0), [5, 1]);
  assert.equal(isPromotionCoord([5, 1], 0), true);
  assert.equal(isPromotionCoord([5, 6], 0), true);
  assert.equal(isPromotionCoord([5, 7], 0), false);

  // Color 1 pawn promotes at x<=6 edge (local = [13-y, x], local-to-rank = x).
  assert.deepEqual(localCoord([6, 9], 1), [4, 6]);
  assert.equal(isPromotionCoord([0, 9], 1), true);
  assert.equal(isPromotionCoord([6, 9], 1), true);
  assert.equal(isPromotionCoord([7, 9], 1), false);

  // Color 2 (y>=7) and color 3 (x>=7) spot checks.
  assert.equal(isPromotionCoord([4, 7], 2), true);
  assert.equal(isPromotionCoord([4, 6], 2), false);
  assert.equal(isPromotionCoord([7, 4], 3), true);
  assert.equal(isPromotionCoord([6, 4], 3), false);
});

test('legalNow flattening fixture, from filter and legalTargets', async (t) => {
  const view = makeView();
  setLegal(view, [
    [17, [31, 45]],
    [42, [56]],
    [195, [10, 180]],
  ]);
  const { client } = await makeClient(t, view);
  client.gameId = view.id;
  client.store.gameId = view.id;
  client.store.game = view;

  assert.deepEqual(client.legalNow(view), [
    { from: 17, to: 31 },
    { from: 17, to: 45 },
    { from: 42, to: 56 },
    { from: 195, to: 10 },
    { from: 195, to: 180 },
  ]);
  assert.deepEqual(client.legalNow(), client.legalNow(view));
  assert.deepEqual(client.legalNow(view, 17), [{ from: 17, to: 31 }, { from: 17, to: 45 }]);
  assert.deepEqual(client.legalNow(42), [{ from: 42, to: 56 }]);
  assert.deepEqual(client.legalTargets(17, view), [31, 45]);
  assert.deepEqual(client.legalTargets(indexToCoord(42), view), [56]);
  assert.deepEqual(client.legalNow(makeView({ legal: emptyLegal() })), []);
  assert.deepEqual(client.legalNow(null), []);
  assert.deepEqual(legalFromView({ legal: [] }), []);
  assert.deepEqual(await client.legal({ view, from: 42 }), [{ from: 42, to: 56 }]);
});

test('create body builder (confirmBuyIn 0, freePlay true) and local guards', () => {
  const rid = makeChessMultiRequestId();
  assert.match(rid, REQUEST_ID_RE);

  const def = buildChessMultiCreateBody({});
  assert.equal(def.ok, true);
  assert.deepEqual(def.body, {
    playerCount: 3,
    requestId: def.body.requestId,
    freePlay: true,
    bots: 0,
    confirmBuyIn: 0,
    seconds: 0,
  });
  assert.ok(!('values' in def.body), 'values omitted so server applies pinned defaults');

  const c4 = buildChessMultiCreateBody({ playerCount: 4, bots: 3, values: { q: 1200 } });
  assert.equal(c4.ok, true);
  assert.equal(c4.body.playerCount, 4);
  assert.equal(c4.body.bots, 3);
  assert.equal(c4.body.confirmBuyIn, 0);
  assert.equal(c4.body.freePlay, true);
  assert.deepEqual(c4.body.values, { p: 100, n: 300, b: 300, r: 400, q: 1200 });

  assert.equal(buildChessMultiCreateBody({ playerCount: 4, bots: 4 }).ok, false);
  assert.equal(buildChessMultiCreateBody({ playerCount: 3, bots: 3 }).error, 'invalid_bots');
  assert.equal(buildChessMultiCreateBody({ bots: -1 }).error, 'invalid_bots');
  assert.equal(buildChessMultiCreateBody({ playerCount: 2 }).error, 'invalid_player_count');
  assert.equal(buildChessMultiCreateBody({ playerCount: 5 }).error, 'invalid_player_count');
  assert.equal(buildChessMultiCreateBody({ playerCount: 3.5 }).error, 'invalid_player_count');
  assert.equal(buildChessMultiCreateBody({ practice: false }).error, 'practice_only_client_guard');
  assert.equal(buildChessMultiCreateBody({ freePlay: false }).error, 'practice_only_client_guard');
  assert.equal(buildChessMultiCreateBody({ confirmBuyIn: 100 }).error, 'practice_only_client_guard');
  assert.equal(buildChessMultiCreateBody({ requestId: 'short' }).error, 'invalid_request_id');
  assert.equal(buildChessMultiCreateBody({ seconds: -5 }).error, 'invalid_seconds');
  assert.equal(buildChessMultiCreateBody({ values: { q: 0 } }).error, 'invalid_values');
});

test('createPractice, createPracticeVsBot, list binding and join body over fake transport', async (t) => {
  // createPractice defaults {playerCount:3, bots:0}, freePlay:true, confirmBuyIn:0, seconds:0
  {
    const { client, transport } = await makeClient(t, makeView());
    const r = await client.createPractice({ bind: false });
    assert.equal(r.ok, true);
    assert.equal(transport.calls.posts.length, 1);
    const p = transport.calls.posts[0];
    assert.equal(p.path, CHESS_MULTI_PATH);
    assert.equal(p.body.freePlay, true);
    assert.equal(p.body.confirmBuyIn, 0);
    assert.equal(p.body.playerCount, 3);
    assert.equal(p.body.bots, 0);
    assert.equal(p.body.seconds, 0);
    assert.ok(REQUEST_ID_RE.test(p.body.requestId));
    assert.deepEqual(Object.keys(p.body).sort(), ['bots', 'confirmBuyIn', 'freePlay', 'playerCount', 'requestId', 'seconds']);
    assert.equal(r.status, 'waiting');
  }
  // createPractice custom playerCount/bots + createPracticeVsBot defaults
  {
    const { client, transport } = await makeClient(t, makeView());
    const r = await client.createPractice({ playerCount: 4, bots: 1, bind: false });
    assert.equal(r.ok, true);
    assert.equal(r.bodySent.playerCount, 4);
    assert.equal(r.bodySent.bots, 1);
    assert.equal(r.bodySent.confirmBuyIn, 0);
    assert.equal(r.bodySent.freePlay, true);
    assert.equal(transport.calls.posts[0].body.playerCount, 4);

    const vs = await client.createPracticeVsBot({ bind: false });
    assert.equal(vs.ok, true);
    assert.equal(vs.bodySent.playerCount, 3);
    assert.equal(vs.bodySent.bots, 2); // playerCount - 1 default fills remaining seats
    assert.equal(vs.bodySent.confirmBuyIn, 0);

    const vs4 = await client.createPracticeVsBot({ playerCount: 4, bind: false });
    assert.equal(vs4.ok, true);
    assert.equal(vs4.bodySent.playerCount, 4);
    assert.equal(vs4.bodySent.bots, 3);

    // Guarded non-practice create: 0 POSTs
    const before = transport.calls.posts.length;
    const bad = await client.createPractice({ playerCount: 4, practice: false });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'practice_only_client_guard');
    assert.equal(bad.postsSent, 0);
    assert.equal(transport.calls.posts.length, before);
  }
  // list binds 'chess-multi:' and open binds 'chess-multi:<id>'
  {
    const { client, ledger } = await makeClient(t, makeView());
    const l = await client.list();
    assert.equal(l.ok, true);
    assert.equal(l.boundKey, 'chess-multi:');
    assert.equal(l.boundVerified, true);
    assert.ok(Array.isArray(l.games) && l.games.length === 1);
    assert.equal(ledger.binds[0].key, 'chess-multi:');
    assert.equal(ledger.binds[0].path, CHESS_MULTI_PATH);
    assert.equal(ledger.binds[0].focus, true);

    const unbound = await client.list({ bind: false });
    assert.equal(unbound.viaUnboundRead, true);
    assert.equal(unbound.boundKey, null);

    const opened = await client.open(GAME_ID);
    assert.equal(opened.ok, true);
    assert.equal(opened.verified, true);
    assert.ok(ledger.binds.some(b => b.key === 'chess-multi:' + GAME_ID && b.path === CHESS_MULTI_PATH + '/' + GAME_ID));
    assert.ok(client._ownedBindingKeys.has('chess-multi:' + GAME_ID));
  }
  // join {version, confirmBuyIn:0} -> active when full; non-zero confirmBuyIn refused 0 POSTs
  {
    const waiting = makeView({ status: 'waiting', version: 9 });
    waiting.state.active = false;
    const { client, transport } = await makeClient(t, waiting);
    const r = await client.join(GAME_ID, { confirmBuyIn: 0, bind: false });
    assert.equal(r.ok, true);
    assert.equal(r.game.status, 'active');
    const joinPosts = transport.calls.posts.filter(p => p.path.endsWith('/join'));
    assert.equal(joinPosts.length, 1);
    assert.deepEqual(joinPosts[0].body, { version: 9, confirmBuyIn: 0 });

    const bad = await client.join(GAME_ID, { confirmBuyIn: 50, bind: false });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'practice_only_client_guard');
    assert.equal(transport.calls.posts.filter(p => p.path.endsWith('/join')).length, 1);
  }
});

test('move local legal guard: illegal targets and not-my-turn reject with 0 POSTs', async (t) => {
  const fromXY = [2, 10];
  const toXY = [2, 8];
  const badToXY = [2, 6]; // intentionally NOT in view.legal[from]
  const fromIdx = coordToIndex(fromXY);
  const toIdx = coordToIndex(toXY);
  const badToIdx = coordToIndex(badToXY);

  const view = makeView();
  placePiece(view, fromXY, { c: 0, type: 'n', moved: false });
  setLegal(view, [[fromIdx, [toIdx]]]);

  // Default refresh mode (GET allowed to refresh view, 0 POSTs on reject).
  {
    const { client, transport } = await makeClient(t, view);
    await client.getState({ gameId: view.id, forceUnbound: true });
    const beforePosts = transport.calls.posts.length;
    const r = await client.move(fromIdx, badToIdx);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'illegal_move');
    assert.equal(r.local, true);
    assert.equal(r.source, 'client_legal_guard');
    assert.equal(r.postsSent, 0);
    assert.equal(transport.calls.posts.length, beforePosts);

    const r2 = await client.move(fromXY, badToXY);
    assert.equal(r2.ok, false);
    assert.equal(r2.error, 'illegal_move');
    assert.equal(transport.calls.posts.length, beforePosts);
  }

  // Not my turn (legal all []) -> 0 POSTs; also test opts.view path with 0 GETs and 0 POSTs.
  {
    const notMine = makeView({ legal: emptyLegal() });
    placePiece(notMine, fromXY, { c: 0, type: 'n', moved: false });
    const { client, transport } = await makeClient(t, notMine);
    const r = await client.move(fromIdx, toIdx, { view: notMine, gameId: view.id });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'illegal_move');
    assert.equal(r.postsSent, 0);
    assert.equal(transport.calls.posts.length, 0);
    assert.equal(transport.calls.gets.length, 0);
  }

  // Pure syntax / bounds / invalid promotion rejects: 0 POSTs and 0 GETs.
  {
    const { client, transport } = await makeClient(t, view);
    for (const call of [
      () => client.move(999, toIdx),
      () => client.move(-1, toIdx),
      () => client.move('not-a-move'),
      () => client.move('zz99', toIdx),
      () => client.move(fromIdx, toIdx, 'k'),
      () => client.move(fromIdx, toIdx, 'bogus'),
    ]) {
      const r = await call();
      assert.equal(r.ok, false);
      assert.equal(r.postsSent, 0);
      assert.equal(r.local, true);
    }
    assert.equal(transport.calls.posts.length, 0);
    assert.equal(transport.calls.gets.length, 0);
  }
});

test('move input forms (ints, [x,y] coords, algebraic squares, e2e4 strings, object) send integer body', async (t) => {
  const fromXY = [2, 10];
  const toXY = [2, 8];
  const fromIdx = coordToIndex(fromXY); // 142
  const toIdx = coordToIndex(toXY);     // 114

  const forms = [
    ['ints', [fromIdx, toIdx]],
    ['coord arrays', [fromXY, toXY]],
    ['coord objects', [{ x: 2, y: 10 }, { x: 2, y: 8 }]],
    ['algebraic square strings', [indexToSquare(fromIdx), indexToSquare(toIdx)]],
    ['combined e2e4-style string', [`${indexToSquare(fromIdx)}${indexToSquare(toIdx)}`]],
    ['hyphenated string with promotion suffix', [`${indexToSquare(fromIdx)}-${indexToSquare(toIdx)}q`]],
    ['spec object', [{ from: indexToSquare(fromIdx), to: indexToSquare(toIdx), promotion: 'q' }]],
  ];

  for (const [label, args] of forms) {
    const view = makeView();
    placePiece(view, fromXY, { c: 0, type: 'n', moved: false });
    setLegal(view, [[fromIdx, [toIdx]]]);
    const { client, transport } = await makeClient(t, view);
    const r = await client.move(...args);
    assert.equal(r.ok, true, `${label} move ok`);
    assert.equal(transport.calls.posts.length, 1, `${label} exactly 1 POST`);
    const p = transport.calls.posts[0];
    assert.equal(p.path, `${CHESS_MULTI_PATH}/${view.id}/move`);
    assert.deepEqual(p.body, { version: view.version, from: fromIdx, to: toIdx, promotion: 'q' }, `${label} body`);
    assert.equal('confirmPromotion' in p.body, false, `${label} non-promotion omits confirmPromotion`);
  }

  // 'first' shorthand picks first flattened legal move.
  {
    const view = makeView();
    placePiece(view, fromXY, { c: 0, type: 'n', moved: false });
    setLegal(view, [[fromIdx, [toIdx]]]);
    const { client, transport } = await makeClient(t, view);
    const r = await client.move('first');
    assert.equal(r.ok, true);
    assert.deepEqual(transport.calls.posts[0].body, { version: view.version, from: fromIdx, to: toIdx, promotion: 'q' });
  }
});

test('move promotion body rules: local-to-rank<=6 for all 4 colors, extra = values[promo]-values.p, confirmPromotion only then', async (t) => {
  async function runCase({ cell, fromXY, toXY, extraArgs = [], viewValues, label }) {
    const view = makeView(viewValues ? { values: { ...viewValues } } : {});
    const fromIdx = placePiece(view, fromXY, cell);
    const toIdx = coordToIndex(toXY);
    setLegal(view, [[fromIdx, [toIdx]]]);
    const { client, transport } = await makeClient(t, view);
    const r = await client.move(fromXY, toXY, ...extraArgs);
    assert.equal(r.ok, true, `${label}: legal move posts ok`);
    assert.equal(transport.calls.posts.length, 1, `${label}: 1 POST`);
    return transport.calls.posts[0].body;
  }

  // Color 0 pawn promotes at y<=6 (test y=1 destination from y=3).
  {
    const b = await runCase({ label: 'c0 y=1 promo q default', cell: { c: 0, type: 'p', moved: true }, fromXY: [4, 3], toXY: [4, 1] });
    assert.equal(b.promotion, 'q');
    assert.equal(b.confirmPromotion, 1000 - 100);
  }
  // Underpromotions and custom values.
  {
    const b = await runCase({ label: 'underpromo n', cell: { c: 0, type: 'p', moved: true }, fromXY: [4, 3], toXY: [4, 1], extraArgs: ['n'] });
    assert.equal(b.promotion, 'n');
    assert.equal(b.confirmPromotion, 300 - 100);
  }
  {
    const b = await runCase({ label: 'underpromo r string move', cell: { c: 0, type: 'p', moved: true }, fromXY: [4, 3], toXY: [4, 1], extraArgs: [] });
    assert.equal(b.confirmPromotion, 900);
    const v = makeView({ values: { p: 50, n: 200, b: 220, r: 350, q: 950 } });
    const fIdx = placePiece(v, [4, 3], { c: 0, type: 'p', moved: true });
    const tIdx = coordToIndex([4, 1]);
    setLegal(v, [[fIdx, [tIdx]]]);
    const { client, transport } = await makeClient(t, v);
    const r = await client.move({ from: fIdx, to: tIdx, promotion: 'r' });
    assert.equal(r.ok, true);
    assert.equal(transport.calls.posts[0].body.promotion, 'r');
    assert.equal(transport.calls.posts[0].body.confirmPromotion, 350 - 50);
  }

  // Non-promotion pawn move (local y > 6) omits confirmPromotion even with explicit promotion arg.
  {
    const b = await runCase({ label: 'c0 y=7 not promo', cell: { c: 0, type: 'p', moved: true }, fromXY: [4, 9], toXY: [4, 7], extraArgs: ['q'] });
    assert.equal(b.promotion, 'q');
    assert.equal('confirmPromotion' in b, false);
  }

  // Color 1 pawn promotes at x<=6 edge, not x=7.
  {
    const b6 = await runCase({ label: 'c1 x=6 edge promo', cell: { c: 1, type: 'p', moved: true }, fromXY: [8, 5], toXY: [6, 5] });
    assert.equal(b6.confirmPromotion, 900);
    const b7 = await runCase({ label: 'c1 x=7 not promo', cell: { c: 1, type: 'p', moved: true }, fromXY: [8, 5], toXY: [7, 5] });
    assert.equal('confirmPromotion' in b7, false);
  }

  // Color 2 pawn promotes at y>=7 (local y = 13-y <= 6).
  {
    const bPromo = await runCase({ label: 'c2 y=7 promo', cell: { c: 2, type: 'p', moved: true }, fromXY: [4, 5], toXY: [4, 7] });
    assert.equal(bPromo.confirmPromotion, 900);
    const bNo = await runCase({ label: 'c2 y=6 not promo', cell: { c: 2, type: 'p', moved: true }, fromXY: [4, 5], toXY: [4, 6] });
    assert.equal('confirmPromotion' in bNo, false);
  }

  // Color 3 pawn promotes at x>=7 (local y = 13-x <= 6).
  {
    const bPromo = await runCase({ label: 'c3 x=7 promo', cell: { c: 3, type: 'p', moved: true }, fromXY: [5, 4], toXY: [7, 4] });
    assert.equal(bPromo.confirmPromotion, 900);
    const bNo = await runCase({ label: 'c3 x=6 not promo', cell: { c: 3, type: 'p', moved: true }, fromXY: [5, 4], toXY: [6, 4] });
    assert.equal('confirmPromotion' in bNo, false);
  }

  // Non-pawn piece moving into local y<=6 is NOT pawn promotion -> confirmPromotion omitted.
  {
    const bRook = await runCase({ label: 'rook into y=1 not promo', cell: { c: 0, type: 'r', moved: true }, fromXY: [4, 9], toXY: [4, 1] });
    assert.equal('confirmPromotion' in bRook, false);
    assert.equal(isPawnPromotion(makeView(), 0, 1), false);
  }

  // Pure isPawnPromotion agrees on board cell color c.
  {
    const v = makeView();
    const f = placePiece(v, [6, 5], { c: 1, type: 'p', moved: true });
    assert.equal(isPawnPromotion(v, f, coordToIndex([8, 5])), false); // c1 x=8 > 6 outside promo zone
    assert.equal(isPawnPromotion(v, f, coordToIndex([5, 5])), true); // c1 local y = x = 5 <= 6
    assert.equal(isPawnPromotion(v, f, coordToIndex([7, 5])), false);
  }
});

test('inherited resign/cancel/cleanupGame, envelope tolerance, stale_game & animation retries, and table chat', async (t) => {
  // Inherited resign works on {game} (no ok:true) envelope via ChessMultiClient._runAgAction.
  {
    const v = makeView({ status: 'active' });
    const { client, transport } = await makeClient(t, v, { includeOkOnPost: false });
    await client.getState({ gameId: GAME_ID, forceUnbound: true });
    const r = await client.resign({ gameId: GAME_ID });
    assert.equal(r.ok, true);
    assert.equal(r.action, 'resign');
    assert.equal(r.game.status, 'finished');
    assert.deepEqual(transport.calls.posts[0].body, { version: v.version });
    assert.equal(transport.calls.posts[0].path, `${CHESS_MULTI_PATH}/${GAME_ID}/resign`);
  }
  // Inherited cancel.
  {
    const v = makeView({ status: 'waiting' });
    const { client, transport } = await makeClient(t, v);
    await client.getState({ gameId: GAME_ID, forceUnbound: true });
    const r = await client.cancel({ gameId: GAME_ID });
    assert.equal(r.ok, true);
    assert.equal(transport.calls.posts[0].path, `${CHESS_MULTI_PATH}/${GAME_ID}/cancel`);
    assert.deepEqual(transport.calls.posts[0].body, { version: v.version });
  }
  // Inherited cleanupGame: active -> resign to finished; waiting -> cancel to finished; already finished -> 0 POSTs.
  // (AggravationClient.cleanupGame uses this.gameId for its initial getState and forwards opts to cancel/resign.)
  {
    const active = makeView({ status: 'active' });
    const { client, transport } = await makeClient(t, active);
    await client.getState({ gameId: GAME_ID, forceUnbound: true }); // sets this.gameId for inherited cleanupGame
    const r = await client.cleanupGame({ bind: false });
    assert.equal(r.ok, true);
    assert.equal(r.actionTaken, 'resign');
    assert.equal(r.status, 'finished');
    assert.equal(transport.calls.posts.at(-1).path, `${CHESS_MULTI_PATH}/${GAME_ID}/resign`);
  }
  {
    const waiting = makeView({ status: 'waiting' });
    const { client, transport } = await makeClient(t, waiting);
    await client.getState({ gameId: GAME_ID, forceUnbound: true });
    const r = await client.cleanupGame({ bind: false });
    assert.equal(r.ok, true);
    assert.equal(r.actionTaken, 'cancel');
    assert.equal(transport.calls.posts.at(-1).path, `${CHESS_MULTI_PATH}/${GAME_ID}/cancel`);
  }
  {
    const finished = makeView({ status: 'finished' });
    finished.state.finished = true;
    const { client, transport } = await makeClient(t, finished);
    await client.getState({ gameId: GAME_ID, forceUnbound: true });
    const r = await client.cleanupGame({ bind: false });
    assert.equal(r.ok, true);
    assert.equal(r.alreadyFinished, true);
    assert.equal(transport.calls.posts.length, 0);
  }

  // Bounded stale_game retry rebuilds body with fresh version & view.legal.
  {
    const v = makeView({ version: 10 });
    const f = placePiece(v, [2, 10], { c: 0, type: 'n', moved: false });
    const to = coordToIndex([2, 8]);
    setLegal(v, [[f, [to]]]);
    const { client, transport } = await makeClient(t, v);
    transport.queuePost({ status: 409, bumpVersion: true, json: { ok: false, error: 'stale_game' } });
    const r = await client.move(f, to);
    assert.equal(r.ok, true);
    assert.equal(r.staleGameRetries, 1);
    assert.equal(r.postsSent, 2);
    assert.equal(transport.calls.posts[0].body.version, 10);
    assert.equal(transport.calls.posts[1].body.version, 11);
    assert.equal(transport.calls.posts[1].body.from, f);
    assert.equal(transport.calls.posts[1].body.to, to);
  }

  // animation_in_progress bounded retry.
  {
    const v = makeView({ version: 3 });
    const f = placePiece(v, [2, 10], { c: 0, type: 'n', moved: false });
    const to = coordToIndex([2, 8]);
    setLegal(v, [[f, [to]]]);
    const { client, transport } = await makeClient(t, v);
    transport.queuePost({ status: 409, json: { ok: false, error: 'animation_in_progress', retryAfterMs: 5 } });
    const r = await client.move(f, to);
    assert.equal(r.ok, true);
    assert.equal(r.animationRetries, 1);
    assert.equal(r.postsSent, 2);
  }

  // Non-conflict server refusal with skipLocalCheck: NO retry (1 POST only).
  {
    const v = makeView({ version: 3 });
    const f = placePiece(v, [2, 10], { c: 0, type: 'n', moved: false });
    const to = coordToIndex([2, 8]);
    setLegal(v, [[f, [to]]]);
    const { client, transport } = await makeClient(t, v);
    transport.queuePost({ status: 400, json: { ok: false, error: 'illegal_move' } });
    const r = await client.move(f, to, { skipLocalCheck: true });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'illegal_move');
    assert.equal(r.postsSent, 1);
    assert.equal(transport.calls.posts.length, 1);
  }

  // Table chat inherited from AggravationClient: /:id/chat path, bound token echo, 120-char local guard.
  {
    const { client, transport, ledger } = await makeClient(t, makeView());
    await client.getState({ gameId: GAME_ID, forceUnbound: true });
    ledger.setEntry('chess-multi:' + GAME_ID, { key: 'chess-multi:' + GAME_ID, bound: true, boundToken: 'tok_chess_multi_unit', boundEpoch: 1 });
    const cb = await client.bindChat(GAME_ID);
    assert.equal(cb.ok, true);
    assert.equal(cb.bound, true);
    assert.equal(cb.verified, true);
    assert.equal(cb.messages.length, 1);

    const s = await client.sendChat('hello chess-multi');
    assert.equal(s.ok, true);
    assert.equal(transport.calls.posts.at(-1).path, `${CHESS_MULTI_PATH}/${GAME_ID}/chat`);
    assert.deepEqual(transport.calls.posts.at(-1).body, { text: 'hello chess-multi' });

    const beforePosts = transport.calls.posts.length;
    const long = await client.sendChat('x'.repeat(121));
    assert.equal(long.ok, false);
    assert.equal(long.error, 'chat_text_too_long');
    const empty = await client.sendChat('   ');
    assert.equal(empty.ok, false);
    assert.equal(empty.error, 'chat_text_empty');
    assert.equal(transport.calls.posts.length, beforePosts, '121-char and empty chat send 0 POSTs');

    const ok120 = await client.chatSend('y'.repeat(120));
    assert.equal(ok120.ok, true);
    assert.equal(transport.calls.posts.at(-1).body.text.length, 120);
  }
});

test('show, bare-view envelope support and close() cleanup (0 timers)', async (t) => {
  const v = makeView({ version: 77 });
  const { client, transport } = await makeClient(t, v);
  const shown = await client.show(GAME_ID);
  assert.equal(shown.ok, true);
  assert.equal(shown.game.version, 77);
  assert.equal(shown.gameId, GAME_ID);

  // Bare view envelope on move POST (no {game} wrapper at all).
  const f = placePiece(v, [2, 10], { c: 0, type: 'n', moved: false });
  const to = coordToIndex([2, 8]);
  setLegal(v, [[f, [to]]]);
  transport.setGame(v); // sync board + legal into fake server store before pre-GET
  transport.queuePost({ status: 200, json: { ...clone(v), version: v.version + 1 } }); // bare view body
  const r = await client.move(f, to);
  assert.equal(r.ok, true);
  assert.equal(r.actionGame.version, v.version + 1);

  const closed = await client.close('explicit_test_close');
  assert.equal(closed.closed, true);
  assert.equal(closed.activeRenewalTimers, 0);
  assert.equal(closed.activeReprobeTimers, 0);
});
