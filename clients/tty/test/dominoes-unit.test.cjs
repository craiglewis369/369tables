'use strict';
// Offline unit tests for Dominoes core helpers/guards + TUI snake chain/hand/controller/lobby key. Zero sockets.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DominoesClient,
  buildDominoesCreateBody,
  makeDominoesRequestId,
  legalFromView,
  chainEndsOf,
  trackConsecutivePasses,
  canDrawView,
  canPassView,
  DOMINOES_PATH,
  DOMINOES_LOBBY_BIND_KEY,
  REQUEST_ID_RE,
} = require('../dominoes-core.cjs');
const {
  renderDominoes,
  createDominoesScreen,
  tileCell,
  buildChainSnakeRows,
  chainTouchingValid,
} = require('../tui/screens/dominoes.cjs');
const { createLobbyScreen, renderLobby } = require('../tui/screens/lobby.cjs');
const { createAppController } = require('../tty.cjs');

function sampleDrawGame(overrides = {}) {
  const chain = overrides.chain !== undefined ? overrides.chain : [
    [2, 5], [5, 3], [3, 3], [3, 6], [6, 1], [1, 4],
  ];
  const hand = overrides.hand !== undefined ? overrides.hand : [
    [4, 2], [5, 0], [6, 6], [1, 1], [4, 4],
  ];
  return {
    id: 'domtest123456789012345678',
    version: 12,
    kind: 'dominoes',
    mode: 'draw',
    status: 'active',
    practice: true,
    buyIn: 0,
    pot: 0,
    rounds: 10,
    round: 1,
    seat: 0,
    turn: 0,
    players: [
      { name: 'Alice', isBot: false, funded: 0, earned: 0 },
      { name: 'BotB', isBot: true, funded: 0, earned: 0 },
    ],
    chain,
    hand,
    counts: overrides.counts || [hand.length, 6],
    pool: overrides.pool !== undefined ? overrides.pool : 14,
    legal: overrides.legal !== undefined ? overrides.legal : [
      { index: 0, end: 'left' },
      { index: 0, end: 'right' },
      { index: 3, end: 'left' },
    ],
    scores: overrides.scores !== undefined ? overrides.scores : undefined,
    totals: overrides.totals || null,
    passes: overrides.passes,
    lastMove: { actor: 1, tile: [1, 4], index: 2, end: 'right', ply: 9 },
    winners: overrides.winners || [],
    reason: overrides.reason || '',
    ...overrides,
  };
}

// Offline transport simulating domino-server's exact envelope: 200 {game} WITHOUT ok:true, errors {ok:false,error}.
function makeFakeServerTransport(initialGame, applyFn = null) {
  let cur = JSON.parse(JSON.stringify(initialGame));
  const calls = { gets: [], posts: [] };
  const script = { postQueue: [] };
  const transport = {
    baseUrl: 'http://127.0.0.1:3701',
    stats: { loginCount: 0 },
    calls,
    setGame(g) {
      // Server versions are monotonic: bump above current to simulate a real new server state.
      const next = JSON.parse(JSON.stringify(g));
      next.version = Math.max(Number(next.version) || 0, Number(cur.version) + 1);
      cur = next;
    },
    getGame() { return JSON.parse(JSON.stringify(cur)); },
    queuePost(res) { script.postQueue.push(res); },
    async get(p) {
      calls.gets.push(p);
      return { status: 200, headers: {}, json: () => ({ game: JSON.parse(JSON.stringify(cur)) }) };
    },
    async post(p, body) {
      calls.posts.push({ path: p, body: JSON.parse(JSON.stringify(body)) });
      if (script.postQueue.length) {
        const r = script.postQueue.shift();
        if (r.status !== 200) return { status: r.status, headers: {}, json: () => r.json };
        cur = r.game;
        return { status: 200, headers: {}, json: () => ({ game: JSON.parse(JSON.stringify(cur)) }) };
      }
      if (body.version !== cur.version) {
        return { status: 409, headers: {}, json: () => ({ ok: false, error: 'stale_game' }) };
      }
      const action = p.split('/').pop();
      if (applyFn) {
        const out = applyFn(cur, action, body);
        if (out.error) return { status: out.status || 409, headers: {}, json: () => ({ ok: false, error: out.error }) };
        cur = out.game || out;
      } else {
        cur = { ...cur, version: cur.version + 1 };
      }
      return { status: 200, headers: {}, json: () => ({ game: JSON.parse(JSON.stringify(cur)) }) };
    },
  };
  return transport;
}

function offlineClient(transport) {
  return new DominoesClient({ transport, session: {}, reconnect: false });
}

test('Dominoes core create body bounds, practice-only guard, requestId, routes/keys, legal/ends helpers', () => {
  const rid = makeDominoesRequestId();
  assert.match(rid, REQUEST_ID_RE);
  assert.match(rid, /^[\w-]{16,100}$/);

  const def = buildDominoesCreateBody({});
  assert.equal(def.ok, true);
  assert.equal(def.body.mode, 'draw');
  assert.equal(def.body.practice, true);
  assert.equal(def.body.confirmBuyIn, 0);
  assert.equal(def.body.bots, 1);
  assert.equal(def.body.capacity, 2);
  assert.ok(!('rounds' in def.body), 'draw body omits chickenfoot rounds');

  const cf = buildDominoesCreateBody({ mode: 'chickenfoot', rounds: 1, bots: 1, capacity: 2 });
  assert.equal(cf.ok, true);
  assert.equal(cf.body.rounds, 1);
  assert.equal(buildDominoesCreateBody({ mode: 'chickenfoot', rounds: 10 }).body.rounds, 10);
  assert.equal(buildDominoesCreateBody({ mode: 'chickenfoot', rounds: 5 }).error, 'invalid_round_count');
  assert.equal(buildDominoesCreateBody({ mode: 'mexican', capacity: 4, bots: 3 }).ok, true);
  assert.equal(buildDominoesCreateBody({ mode: 'mexican', capacity: 4, bots: 3 }).body.rounds, undefined);
  assert.equal(buildDominoesCreateBody({ mode: 'all-fives' }).error, 'invalid_mode');
  assert.equal(buildDominoesCreateBody({ capacity: 1 }).error, 'invalid_capacity');
  assert.equal(buildDominoesCreateBody({ capacity: 5 }).error, 'invalid_capacity');
  assert.equal(buildDominoesCreateBody({ capacity: 2, bots: 2 }).error, 'invalid_bots');
  assert.equal(buildDominoesCreateBody({ capacity: 2, bots: -1 }).error, 'invalid_bots');
  assert.equal(buildDominoesCreateBody({ practice: false }).error, 'practice_only_client_guard');
  assert.equal(buildDominoesCreateBody({ requestId: 'bad' }).error, 'invalid_request_id');
  assert.equal(buildDominoesCreateBody({ turnLimit: 17 }).error, 'invalid_turn_limit');
  assert.equal(buildDominoesCreateBody({ turnLimit: 30 }).body.turnLimit, 30);

  const view = { legal: [{ index: 2, end: 'left' }, { index: 2, end: 'right' }] };
  assert.deepEqual(legalFromView(view), view.legal);
  assert.deepEqual(legalFromView({}), []);
  assert.deepEqual(chainEndsOf([[2, 5], [5, 3], [3, 6]]), { left: 2, right: 6, empty: false });
  assert.deepEqual(chainEndsOf([]), { left: null, right: null, empty: true });
  assert.equal(chainTouchingValid([[2, 5], [5, 3]]), true);
  assert.equal(chainTouchingValid([[2, 5], [4, 3]]), false);
  assert.equal(tileCell([3, 5]), '[3|5]');

  // pass tracking: pass (+1, turn changes only), draw resets, play resets
  const g0 = { id: 'g', turn: 0, chain: [[1, 2]], pool: 5, passes: undefined };
  const g1 = { ...g0, turn: 1 };
  assert.equal(trackConsecutivePasses(g0, g1, 0), 1);
  const g2 = { ...g1, turn: 0, pool: 4 };
  assert.equal(trackConsecutivePasses(g1, g2, 2), 0, 'draw (pool drop) resets consecutive passes');
  const g3 = { ...g0, turn: 1, chain: [[2, 6], [1, 2]] };
  assert.equal(trackConsecutivePasses(g0, g3, 3), 0, 'play (chain growth) resets passes');

  assert.equal(canDrawView({ status: 'active', turn: 0, seat: 0, legal: [], pool: 3 }), true);
  assert.equal(canDrawView({ status: 'active', turn: 0, seat: 0, legal: [{ index: 0, end: 'left' }], pool: 3 }), false);
  assert.equal(canPassView({ status: 'active', turn: 0, seat: 0, legal: [], pool: 0 }), true);
  assert.equal(canPassView({ status: 'active', turn: 0, seat: 0, legal: [], pool: 2 }), false);

  assert.equal(DOMINOES_PATH, '/api/369tables/dominoes');
  assert.equal(DOMINOES_LOBBY_BIND_KEY, 'dominoes:');
  const c = offlineClient({ baseUrl: 'http://127.0.0.1:3701', get() {}, post() {} });
  assert.equal(c.gamePath('abc'), '/api/369tables/dominoes/abc');
  assert.equal(c.gameKey('abc'), 'dominoes:abc');
  assert.equal(c.loginCount, 0);
  assert.equal(typeof c._onFallbackTick, 'function', 'inherits fallback poller');
  assert.equal(typeof c.bindChat, 'function');
  assert.equal(typeof c.sendChat, 'function');
  // Non-staging baseUrl refused by inherited staging guard.
  assert.throws(() => new DominoesClient({ baseUrl: 'https://369tables.app', cookieFile: '/tmp/x.json' }), /origin policy/);
});

test('DominoesClient local guards make 0 POSTs; {game} envelope without ok:true works; retries bounded', async () => {
  const g = sampleDrawGame();
  const t = makeFakeServerTransport(g, (cur, action, body) => {
    const next = JSON.parse(JSON.stringify(cur));
    if (action === 'play') {
      const m = next.legal.find(x => x.index === body.index && x.end === body.end);
      if (!m) return { error: 'illegal_move' };
      const tile = next.hand.splice(body.index, 1)[0];
      if (body.end === 'left') next.chain.unshift(tile[1] === next.chain[0][0] ? tile : [tile[1], tile[0]]);
      else next.chain.push(tile[0] === next.chain[next.chain.length - 1][1] ? tile : [tile[1], tile[0]]);
      next.version += 1;
      next.turn = 1;
      next.legal = [];
      return { game: next };
    }
    next.version += 1;
    return { game: next };
  });
  const c = offlineClient(t);
  c.gameId = g.id;
  c.store.gameId = g.id;

  // Local guards with 0 POSTs
  const r1 = await c.play(0, 'left', { gameId: g.id });
  assert.equal(r1.ok, true); // (0,'left') is legal in sample
  assert.equal(r1.postsSent, 1);
  assert.equal(t.calls.posts.length, 1);
  assert.deepEqual(t.calls.posts[0].body, { version: 12, index: 0, end: 'left' });

  // Now turn=1 (not our turn, legal=[]) — local pass/draw guards on turn or pool
  t.setGame({ ...g, turn: 0, legal: [{ index: 3, end: 'left' }], pool: 5 });
  let before = t.calls.posts.length;
  const badDraw = await c.draw({ gameId: g.id, unboundRefresh: true });
  assert.equal(badDraw.ok, false);
  assert.equal(badDraw.local, true);
  assert.equal(badDraw.postsSent, 0);
  assert.equal(badDraw.error, 'legal_moves_exist');
  assert.equal(t.calls.posts.length, before);

  const badPass = await c.pass({ gameId: g.id, unboundRefresh: true });
  assert.equal(badPass.error, 'legal_moves_exist');
  assert.equal(badPass.postsSent, 0);

  const badPlayEnd = await c.play(3, 'right', { gameId: g.id, unboundRefresh: true });
  assert.equal(badPlayEnd.error, 'illegal_move');
  assert.equal(badPlayEnd.postsSent, 0);
  assert.equal(t.calls.posts.length, before);

  // pool > 0, no legal -> pass locally rejected pool_not_empty, draw allowed
  t.setGame({ ...g, turn: 0, legal: [], pool: 4 });
  const passPool = await c.pass({ gameId: g.id, unboundRefresh: true });
  assert.equal(passPool.ok, false);
  assert.equal(passPool.error, 'pool_not_empty');
  assert.equal(passPool.postsSent, 0);
  assert.equal(t.calls.posts.length, before);

  // pool === 0, no legal -> draw locally rejected pool_empty, pass allowed
  t.setGame({ ...g, turn: 0, legal: [], pool: 0 });
  const drawEmpty = await c.draw({ gameId: g.id, unboundRefresh: true });
  assert.equal(drawEmpty.error, 'pool_empty');
  assert.equal(drawEmpty.postsSent, 0);
  const okPass = await c.pass({ gameId: g.id, unboundRefresh: true });
  assert.equal(okPass.ok, true, 'pass POST accepted and {game} envelope parsed without j.ok');
  assert.equal(t.calls.posts[t.calls.posts.length - 1].path, '/api/369tables/dominoes/' + g.id + '/pass');
  assert.deepEqual(t.calls.posts[t.calls.posts.length - 1].body, { version: okPass.versionBefore });

  // play by index only (end omitted) picks matching legal end
  t.setGame({ ...g, turn: 0, legal: [{ index: 2, end: 'right' }, { index: 1, end: 'left' }], pool: 9 });
  const pByIdx = await c.play(2, { gameId: g.id, unboundRefresh: true });
  assert.equal(pByIdx.ok, true);
  assert.deepEqual(t.calls.posts[t.calls.posts.length - 1].body, { version: pByIdx.versionBefore, index: 2, end: 'right' });

  // fetchAuthoritativeGame handles {game} without ok
  const f = await c.fetchAuthoritativeGame(g.id);
  assert.equal(f.ok, true);
  assert.equal(f.game.id, g.id);
  const sh = await c.show(g.id);
  assert.equal(sh.ok, true);
  assert.equal(sh.mode, 'draw');

  // 121-char chat rejected locally with 0 POSTs
  before = t.calls.posts.length;
  const longChat = await c.sendChat('x'.repeat(121));
  assert.equal(longChat.ok, false);
  assert.equal(longChat.error, 'chat_text_too_long');
  assert.equal(longChat.local, true);
  assert.equal(t.calls.posts.length, before);

  // animation_in_progress retried once then succeeds (bounded retry + re-GET)
  const t2 = makeFakeServerTransport({ ...g, version: 20 });
  const c2 = offlineClient(t2);
  t2.queuePost({ status: 409, json: { ok: false, error: 'animation_in_progress' } });
  t2.queuePost({ status: 200, game: { ...g, version: 21 } });
  const ar = await c2.play({ index: 0, end: 'left' }, { gameId: g.id, unboundRefresh: true });
  assert.equal(ar.ok, true);
  assert.equal(ar.animationRetries, 1);
  assert.equal(ar.postsSent, 2);

  // stale_game retried after re-GET with fresh version
  const t3 = makeFakeServerTransport({ ...g, version: 30 });
  const c3 = offlineClient(t3);
  t3.queuePost({ status: 409, json: { ok: false, error: 'stale_game' } });
  t3.queuePost({ status: 200, game: { ...g, version: 32 } });
  const sr = await c3.play(0, 'left', { gameId: g.id, unboundRefresh: true });
  assert.equal(sr.ok, true);
  assert.equal(sr.staleGameRetries, 1);
  assert.equal(sr.postsSent, 2);
});

test('renderDominoes: chain ends, touching [a|b] cells, snake turn alignment, hand markers, scores/passes/turn, ascii exact grids', () => {
  const g = sampleDrawGame();
  const out = renderDominoes({ game: g, legal: g.legal, cardCursor: 0, chat: [{ name: 'BotB', text: 'gl hf' }] }, { cols: 100, rows: 30, ascii: true, noColor: true });
  const lines = out.split('\n');
  assert.equal(lines.length, 30);
  for (const l of lines) {
    assert.equal(Array.from(l).length, 100, 'exact 100 width');
    assert.ok(!l.includes('\u001b'), 'no ANSI');
    assert.ok(Array.from(l).every(ch => ch.codePointAt(0) < 128), 'pure ascii');
  }
  const joined = lines.join('\n');
  assert.ok(joined.includes('<L:2'), 'left end marker <L:2 present');
  assert.ok(joined.includes('R:4>'), 'right end marker R:4> present');
  assert.ok(joined.includes('[2|5][5|3][3|3][3|6]'), 'chain tiles touching with equal joining numbers adjacent');
  assert.ok(joined.includes('>[4|2]*'), 'cursor + legal marker on selected playable hand tile');
  assert.ok(joined.includes('*') && joined.includes('>'), 'cursor and legal markers present');
  assert.ok(/Boneyard/i.test(joined));
  assert.ok(joined.includes('Scores:'));
  assert.ok(joined.includes('Passes:'));
  assert.ok(/Turn:/.test(joined));
  assert.ok(/tiles:\d+/.test(joined), 'opponent tile counts present');
  assert.ok(joined.includes('BotB: gl hf'), 'chat pane message rendered');

  // Star on legal end marker when selected hand tile (index 0 -> [4,2]) plays on left end (legal has end:'left' for index 0)
  const snake = buildChainSnakeRows(g.chain, { width: 74, leftPlayable: true, rightPlayable: false, maxCols: 10 });
  assert.ok(snake.lines[0].includes('<L:2*'), 'left end marked * when selected tile can play left');
  assert.ok(snake.lines[snake.rowsData.length - 1].includes('R:4>'), 'right end R:4> marker without star when not playable');
  assert.equal(snake.adjacentTouching, true);

  // Cursor change changes output
  const out2 = renderDominoes({ game: g, legal: g.legal, cardCursor: 1 }, { cols: 100, rows: 30, ascii: true, noColor: true });
  assert.notEqual(out, out2);

  // Empty chain render still has L/R markers and valid grid
  const emptyOut = renderDominoes({ game: sampleDrawGame({ chain: [] }) }, { cols: 80, rows: 24, ascii: true, noColor: true });
  assert.match(emptyOut, /<L:-/);
  assert.match(emptyOut, /R:->/);
  assert.match(emptyOut, /empty chain/i);
  assert.equal(emptyOut.split('\n').length, 24);
  for (const l of emptyOut.split('\n')) assert.equal(Array.from(l).length, 80);

  // Snake turn geometry check: long chain with maxCols=5 -> vertical turn column values match and horizontal neighbors touch
  const longChain = [];
  for (let i = 0; i < 17; i++) longChain.push(i === 0 ? [6, 3] : [(longChain[i - 1][1]), (longChain[i - 1][1] + i) % 7]);
  // Fix chain to be strictly touching by construction:
  longChain.length = 0;
  let curEnd = 4;
  for (let i = 0; i < 17; i++) { const next = (curEnd * 3 + i + 1) % 7; longChain.push([curEnd, next]); curEnd = next; }
  assert.equal(chainTouchingValid(longChain), true);
  const sn = buildChainSnakeRows(longChain, { width: 60, maxCols: 5, connectors: true });
  assert.equal(sn.rowsData.length, 4, '17 tiles at 5 per row -> 4 snake rows');
  // Check horizontal touching on each row's bodyStr across adjacent non-blank slots
  for (const rd of sn.rowsData) {
    const slotsTiles = rd.slots.filter(s => s.trim().length > 0);
    for (let i = 1; i < slotsTiles.length; i++) {
      // bodyStr slots are contiguous cellW strings; compare last numeric half of slot i-1 with first numeric half of slot i
      const prevCell = rd.slots.filter(s => s.trim())[i - 1];
      const nextCell = rd.slots.filter(s => s.trim())[i];
      const m1 = /\|(\d+)\]$/.exec(prevCell);
      const m2 = /^\[(\d+)\|/.exec(nextCell);
      assert.ok(m1 && m2 && m1[1] === m2[1], `adjacent slots touch on row ${rd.r}: ${prevCell} ${nextCell}`);
    }
  }
  // Check vertical turn alignment: last slot of row r and corresponding turning slot of row r+1 share identical half value
  for (let r = 0; r < sn.rowsData.length - 1; r++) {
    const rowA = sn.rowsData[r];
    const rowB = sn.rowsData[r + 1];
    const turnSlot = rowA.isRev ? 0 : (sn.perRow - 1);
    const halfOffset = rowA.isRev ? 1 : 3;
    const halfCharA = rowA.line[sn.prefixW + turnSlot * sn.cellW + halfOffset];
    const halfCharB = rowB.line[sn.prefixW + turnSlot * sn.cellW + halfOffset];
    assert.equal(halfCharA, halfCharB, `snake turn column values match between row ${r} and ${r + 1}`);
    // Connector '|' in sn.lines[2*r+1] sits at that exact column
    assert.equal(sn.lines[2 * r + 1][sn.prefixW + turnSlot * sn.cellW + halfOffset], '|');
  }
  // Connector '|' lines sit in gaps between snake row lines and point at turn column
  assert.equal(sn.lines.length, sn.rowsData.length * 2 - 1);
  assert.equal(sn.lines[1][sn.prefixW + (sn.perRow - 1) * sn.cellW + 3], '|');
});

test('renderDominoes compact degrade exact grids (ascii/noColor/default) + non-draw modes smoke', () => {
  const g = sampleDrawGame();
  for (const asciiFlag of [true, false]) {
    for (const [cols, rows] of [[120, 40], [100, 30], [80, 24], [76, 20], [75, 19], [70, 20], [56, 16], [40, 12], [32, 10]]) {
      const out = renderDominoes({ game: g, legal: g.legal, cardCursor: 0 }, { cols, rows, ascii: asciiFlag, noColor: true });
      const ls = out.split('\n');
      assert.equal(ls.length, rows, `rows ${cols}x${rows} ascii=${asciiFlag}`);
      for (const l of ls) {
        assert.equal(Array.from(l).length, cols, `cols ${cols}x${rows} ascii=${asciiFlag}: "${l}"`);
        assert.ok(!l.includes('\u001b'));
        if (asciiFlag) assert.ok(Array.from(l).every(ch => ch.codePointAt(0) < 128));
      }
      const txt = ls.join('\n');
      assert.ok(txt.includes('14'), 'boneyard count visible in compact');
      assert.ok(txt.includes('>'), 'cursor marker visible');
      assert.match(txt, /Esc|lobby/i, 'Esc/lobby hint visible');
    }
  }

  // Chickenfoot + Mexican views render exact grids
  const cf = {
    ...sampleDrawGame(),
    mode: 'chickenfoot', starter: 9, round: 1, rounds: 1, activeFoot: 0, scores: [0, 0], roundOver: false,
    chain: [[9, 9]], nodes: [{ id: 0, tile: [9, 9], parent: null, slot: 0 }],
    ends: [{ id: '0:0', node: 0, slot: 0, value: 9 }, { id: '0:1', node: 0, slot: 1, value: 9 }],
    legal: [{ index: 0, end: '0:0' }, { index: 1, end: '0:1' }],
  };
  const mx = {
    ...sampleDrawGame(),
    mode: 'mexican', starter: 12, round: 1, rounds: 13, scores: [0, 0], trains: [[[12, 5], [5, 7]], [], [[12, 8]]],
    openTrains: [false, false, false], pendingTrain: null, chain: [],
    legal: [{ index: 0, end: 'train-0' }],
  };
  for (const gm of [cf, mx]) {
    for (const [cols, rows] of [[100, 30], [80, 24], [60, 18], [40, 12]]) {
      const out = renderDominoes({ game: gm, legal: gm.legal, cardCursor: 0 }, { cols, rows, ascii: true, noColor: true });
      const ls = out.split('\n');
      assert.equal(ls.length, rows);
      for (const l of ls) assert.equal(Array.from(l).length, cols);
    }
  }
  const mxFull = renderDominoes({ game: mx, legal: mx.legal, cardCursor: 0 }, { cols: 100, rows: 30, ascii: true, noColor: true });
  assert.ok(mxFull.includes('[12|5][5|7]'), 'mexican train rendered as touching [a|b] cells');
});

test('createDominoesScreen controller: cursor, end cycling, Enter play(index,end), d draw, p pass, c chat 120, Esc lobby', async () => {
  const g = sampleDrawGame();
  const calls = { plays: [], draws: 0, passes: 0, chats: [], joins: 0, unbinds: 0 };
  const fakeClient = {
    store: { game: g },
    chatStore: { gameId: g.id, messages: [] },
    on() {}, removeListener() {},
    async open(id) { return { ok: true, bound: true, game: g }; },
    async bind() { return { verified: true, game: g }; },
    async bindChat() { return { bound: true, messages: [] }; },
    async getState() { return g; },
    async play(i, e) { calls.plays.push([i, e]); return { ok: true, game: g }; },
    async draw() { calls.draws += 1; return { ok: true, game: g }; },
    async pass() { calls.passes += 1; return { ok: true, game: g }; },
    async join() { calls.joins += 1; return { ok: true, game: g }; },
    async sendChat(t) { calls.chats.push(t); return { ok: true }; },
    async unbind() { calls.unbinds += 1; },
  };
  let wentLobby = 0;
  const scr = createDominoesScreen({ requestRender() {}, getSize: () => ({ cols: 100, rows: 30 }), goLobby: async () => { wentLobby += 1; } }, { client: fakeClient, gameId: g.id });
  const op = await scr.open(g.id);
  assert.equal(op.ok, true);
  assert.equal(op.bound, true);

  // cursor on index 0 has legal ends left & right; move target selection -> 'right', Enter plays (0,'right')
  assert.equal(scr.state.cardCursor, 0);
  await scr.handleKey({ type: 'key', name: 'down' });
  assert.equal(scr.state.moveIndex, 1);
  await scr.handleKey({ type: 'key', name: 'enter' });
  assert.deepEqual(calls.plays[0], [0, 'right']);

  // Move card cursor right to tile index 3 ([1,1], legal on 'left') and play with Enter -> (3,'left')
  await scr.handleKey({ type: 'key', name: 'right' });
  assert.equal(scr.state.cardCursor, 1);
  await scr.handleKey({ type: 'key', name: 'right' });
  await scr.handleKey({ type: 'key', name: 'right' });
  assert.equal(scr.state.cardCursor, 3);
  await scr.handleKey({ type: 'key', name: 'enter' });
  assert.deepEqual(calls.plays[1], [3, 'left']);

  // Tile 1 ([5,0]) is NOT in legal -> Enter makes 0 extra play calls
  const playCount = calls.plays.length;
  await scr.handleKey({ type: 'key', name: 'left' });
  assert.equal(scr.state.cardCursor, 2);
  await scr.handleKey({ type: 'key', name: 'enter' });
  assert.equal(calls.plays.length, playCount, 'Enter on non-playable cursor tile does not POST play');

  await scr.handleKey({ type: 'key', name: 'char', ch: 'd' });
  assert.equal(calls.draws, 1);
  await scr.handleKey({ type: 'key', name: 'char', ch: 'p' });
  assert.equal(calls.passes, 1);

  // Chat compose, Esc cancels compose WITHOUT leaving to lobby
  await scr.handleKey({ type: 'key', name: 'char', ch: 'c' });
  assert.equal(scr.state.composing, true);
  await scr.handleKey({ type: 'key', name: 'char', ch: 'x' });
  await scr.handleKey({ type: 'key', name: 'esc' });
  assert.equal(scr.state.composing, false);
  assert.equal(wentLobby, 0, 'first Esc cancels compose only');

  await scr.handleKey({ type: 'key', name: 'char', ch: 'c' });
  for (const ch of 'nice play') await scr.handleKey({ type: 'key', name: 'char', ch });
  await scr.handleKey({ type: 'key', name: 'enter' });
  assert.deepEqual(calls.chats, ['nice play']);

  await scr.handleKey({ type: 'key', name: 'esc' });
  assert.equal(wentLobby, 1);
  assert.ok(calls.unbinds >= 1);
  assert.ok(Array.from(scr.render()).every(() => true));
  const frame = scr.render();
  assert.equal(frame.split('\n').length, 30);
});

test('Lobby D key chooses Dominoes (d stays DMs), D menu/newGame/openGame wiring works offline', async () => {
  const calls = { newGame: [], openGame: [], openDm: 0, openPlayers: 0 };
  const ctx = {
    backend: {
      baseUrl: 'http://127.0.0.1:3701',
      getLobby: () => ({ onChange: null, getSnapshot: () => ({}) }),
      getSocial: () => ({ onChange: null, getInboxSnapshot: () => null }),
      transport: { get: async () => ({ status: 200, json: () => ({ ok: true }) }) },
    },
    requestRender() {},
    renderDefaults: () => ({ cols: 80, rows: 24, noColor: true }),
    newGame: (kind, opts) => { calls.newGame.push({ kind, opts }); return Promise.resolve({ ok: true }); },
    openGame: (kind, id, opts) => { calls.openGame.push({ kind, id, opts }); return Promise.resolve({ ok: true }); },
    openDmList: () => { calls.openDm += 1; },
    openPlayers: () => { calls.openPlayers += 1; },
    quitKeepSession: () => {},
  };
  const scr = createLobbyScreen(ctx);
  await scr.handleKey({ type: 'key', name: 'char', ch: 'D' });
  assert.equal(calls.newGame.length, 1);
  assert.equal(calls.newGame[0].kind, 'dominoes');

  // lowercase d still opens DMs (not Dominoes)
  await scr.handleKey({ type: 'key', name: 'char', ch: 'd' });
  assert.equal(calls.openDm, 1);
  assert.equal(calls.newGame.length, 1);

  // Enter on a waiting dominoes free practice table opens via ctx.openGame('dominoes', id)
  scr.state.focus = 'tables';
  scr.state.waitingTables = [{ id: 'domwait1', key: 'dominoes:domwait1', kind: 'dominoes', title: 'Dominoes practice', practice: true, buyIn: 0, mine: false }];
  scr.state.selected.tables = 0;
  await scr.handleKey({ type: 'key', name: 'enter' });
  assert.equal(calls.openGame.length, 1);
  assert.equal(calls.openGame[0].kind, 'dominoes');
  assert.equal(calls.openGame[0].id, 'domwait1');

  // Enter on own active dominoes game in My games pane
  scr.state.focus = 'mygames';
  scr.state.waitingTables = [];
  scr.state.yourTurnGames = [{ id: 'dommy1', key: 'dominoes:dommy1', kind: 'dominoes' }];
  scr.state.selected.mygames = 0;
  await scr.handleKey({ type: 'key', name: 'enter' });
  assert.equal(calls.openGame.length, 2);
  assert.equal(calls.openGame[1].kind, 'dominoes');
  assert.equal(calls.openGame[1].id, 'dommy1');

  const lOut = renderLobby(scr.state, { cols: 80, rows: 24, noColor: true, ascii: true });
  assert.ok(lOut.includes('D:Dominoes'), 'lobby footer documents D:Dominoes');

  // App-level newGame/openGame('dominoes') offline routing
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dom-tui-unit-'));
  fs.chmodSync(tmpDir, 0o700);
  const g = sampleDrawGame({ id: 'appdom1234567890123456789' });
  const fakeDomClient = {
    store: { game: g },
    chatStore: { gameId: g.id, messages: [] },
    on() {}, removeListener() {},
    async createPractice(opts) { assert.equal(opts.mode, 'draw'); return { ok: true, gameId: g.id, game: g }; },
    async open() { return { ok: true, bound: true, game: g }; },
    async bindChat() { return { bound: true, messages: [] }; },
    async getState() { return g; },
    unbind() {},
  };
  const fakeBackend = {
    baseUrl: 'http://127.0.0.1:3701',
    isStaging: true,
    loginCount: 0,
    transport: { baseUrl: 'http://127.0.0.1:3701', get: async () => ({ status: 401, json: () => ({ ok: false }) }) },
    session: {},
    getLobby: () => ({ onChange: null, getSnapshot: () => ({}), setUnreadDm() {}, refresh: async () => ({ ok: true }) }),
    getSocial: () => ({ onChange: null, getInboxSnapshot: () => null, getInbox: async () => ({ ok: false }), listPlayers: async () => ({ ok: false }) }),
    async close() {},
    async checkSession() { return { ok: false, status: 'none' }; },
    loginPostsOnWire: () => 0,
  };
  const app = createAppController({ server: 'http://127.0.0.1:3701', configDir: tmpDir, backend: fakeBackend, skipRestore: true, onRender() {}, getSize: () => ({ cols: 80, rows: 24 }) });
  try {
    const r = await app.newGame('dominoes', { client: fakeDomClient, mode: 'draw', bots: 1 });
    assert.equal(r.ok, true);
    assert.equal(app.state.screenId, 'dominoes');
    assert.equal(app.getCurrentScreen().id, 'dominoes');
    const frame = app.render();
    assert.equal(frame.split('\n').length, 24);
    for (const l of frame.split('\n')) assert.equal(Array.from(l).length, 80);
    // Lobby route with ctx key simulation
    await app.goLobby({ skipRefresh: true });
    assert.equal(app.state.screenId, 'lobby');
    const r2 = await app.openGame('dominoes', g.id, { client: fakeDomClient });
    assert.equal(r2.ok, true);
    assert.equal(app.state.screenId, 'dominoes');
    await app.handleKey({ type: 'key', name: 'esc' });
    assert.equal(app.state.screenId, 'lobby', 'Esc on Dominoes TUI screen returns to app lobby');
  } finally {
    await app.quitKeepSession().catch(() => {});
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});
