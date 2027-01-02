'use strict';
// BUILD RUN 8 — Stage 8B offline unit tests for the live cube contract (package 536 cube1).
// Zero real sockets: in-memory fake transports / monkey-patched transport methods only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const {
  BackgammonClient,
  STAGING_ORIGIN,
  DEFAULT_PRACTICE_CUBE_RULES,
  defaultPracticeCubeRules,
  buildBackgammonCreateBody,
  cubeState,
  cubeOfferedToMe,
  cubePreviewInfo,
  cubeDecisionInfo,
  cubeViewInfo,
  cubeDeadlineRemainingMs,
  formatCubeRatio,
  formatCubeRatios,
} = require('../backgammon-core.cjs');
const { PushFlags, BindingLedger } = require('../client-core/index.cjs');
const { createBackend } = require('../tui/backend.cjs');
const { createBackgammonScreen, renderBackgammon, cubePreviewPanelLines, cubeOfferPanelLines } = require('../tui/screens/backgammon.cjs');
const { visibleWidth, stripAnsi } = require('../tui/ansi.cjs');
const { cleanupTrackedGame } = require('../tui/cleanup.cjs');

function res(status, obj, headers = {}) {
  return { status, headers, text: JSON.stringify(obj), json: () => obj };
}

class FakePush extends EventEmitter {
  constructor() { super(); this.epoch = 1; this.token5 = 'tok-cube8'; this.state = 'open'; }
  async connect() { return { ok: true, epoch: this.epoch }; }
  async waitForReady() { return { ok: true, epoch: this.epoch, token5: this.token5 }; }
  async close() { this.state = 'closed'; return { state: 'closed' }; }
  async dispose() { this.state = 'closed'; }
}

function makeFakeTransport(handler) {
  const calls = [];
  return {
    baseUrl: STAGING_ORIGIN,
    calls,
    stats: { total: 0, loginCount: 0, byKey: Object.create(null), requests: [] },
    async get(p, opts = {}) {
      const rec = { method: 'GET', p, path: p, opts, unbound: Boolean(opts.unbound), tStart: Date.now() };
      calls.push(rec);
      this.stats.total += 1;
      const out = await handler(rec, this);
      rec.status = out && out.status;
      return out;
    },
    async post(p, body, opts = {}) {
      const rec = { method: 'POST', p, path: p, body: JSON.parse(JSON.stringify(body)), opts, tStart: Date.now() };
      calls.push(rec);
      this.stats.total += 1;
      if (String(p).endsWith('/login')) this.stats.loginCount += 1;
      const out = await handler(rec, this);
      rec.status = out && out.status;
      return out;
    },
  };
}

function makeClient(t) {
  const f = new PushFlags({ fallbackCadenceMs: { game5c: 60000, account: 60000, lounge: 60000, notice: 60000 } });
  const p = new FakePush();
  const ledger = new BindingLedger({
    transport: t, push: p, flags: f, leaseMs: 70000, renewIntervalMs: 25000,
    reprobeBackoffMs: [50, 100], reprobeJitterRatio: 0, random: () => 0.5, manageFlags: true,
  });
  const client = new BackgammonClient({
    transport: t, push: p, flags: f, ledger,
    actionBackoffMs: [5, 10], maxActionWaitMs: 50, hintCoalesceMs: 10, random: () => 0.5,
  });
  return { client, cleanup: async () => { await client.close('unit_done'); f.dispose(); } };
}

function cubeGame(id, seat, over = {}) {
  return {
    id, version: 10, mode: 'practice', buyIn: 0, freePlay: true, pot: 200, baseStake: 100,
    status: 'active', seat, turn: 0, board: new Array(24).fill(0), bar: [0, 0], off: [1, 1], dice: [], legal: [],
    cubeRules: defaultPracticeCubeRules(), cubeLimit: 4, cube: 1, cubeOwner: null, cubeRatios: [1, 1],
    doubleOffer: null, clockServerNow: 100000, cubeDeadline: null,
    cubeAccount: { net: 0, liability: 100, funded: 100, stake: 100 },
    ...over,
  };
}

const QKEY = JSON.stringify([false, 100, 100, 2, 2]);

test('8B rules defaults: Astra example exact, fresh copies, core default legacy vs explicit null vs opt-in object', async () => {
  assert.deepStrictEqual(DEFAULT_PRACTICE_CUBE_RULES, {
    limit: 4, first: 'both', funds: 'partial', timeout: 'cancel', seconds: 30, pause: 60, minimum: 1, unit: 'chips',
  });
  const fresh = defaultPracticeCubeRules();
  fresh.limit = 64;
  assert.strictEqual(DEFAULT_PRACTICE_CUBE_RULES.limit, 4, 'frozen constant not mutated by caller copy');

  // Pure builder checks
  const legacy = buildBackgammonCreateBody({ mode: 'practice', bot: false });
  assert.strictEqual(legacy.ok, true);
  assert.ok(!('cubeRules' in legacy.body), 'undefined cubeRules omitted -> legacy default');
  assert.strictEqual(legacy.body.buyIn, 0);

  const off = buildBackgammonCreateBody({ mode: 'practice', bot: false, cubeRules: null });
  assert.strictEqual(off.body.cubeRules, null, 'explicit null sends cubeRules:null');
  assert.strictEqual(off.body.buyIn, 0);

  const on = buildBackgammonCreateBody({ mode: 'practice', bot: true, cubeRules: defaultPracticeCubeRules() });
  assert.deepStrictEqual(on.body.cubeRules, DEFAULT_PRACTICE_CUBE_RULES);
  assert.notStrictEqual(on.body.cubeRules, DEFAULT_PRACTICE_CUBE_RULES, 'cloned so caller cannot mutate sent object');
  assert.strictEqual(on.body.buyIn, 100, 'practice cube body.buyIn is positive simulated stake (server rejects 0)');
  assert.strictEqual(on.body.confirmBuyIn, 0);
  assert.strictEqual(on.body.freePlay, true);

  const customStake = buildBackgammonCreateBody({ mode: 'practice', cubeRules: defaultPracticeCubeRules(), cubeStake: 25 });
  assert.strictEqual(customStake.body.buyIn, 25);

  // Traditional legacy vs explicit null: cubeLimit compatibility path only when cubeRules === undefined
  const tradLegacy = buildBackgammonCreateBody({ mode: 'traditional', buyIn: 10, cubeLimit: 4 });
  assert.strictEqual(tradLegacy.body.confirmBuyIn, 120);
  assert.strictEqual(tradLegacy.body.cubeLimit, 4);
  const tradOff = buildBackgammonCreateBody({ mode: 'traditional', buyIn: 10, cubeRules: null, cubeLimit: 4 });
  assert.strictEqual(tradOff.body.confirmBuyIn, 30, 'cubeRules:null forces cubeLimit=1 in server traditional terms');
  assert.ok(!('cubeLimit' in tradOff.body));

  // Core methods
  const posts = [];
  const t = makeFakeTransport(async (rec) => {
    if (rec.method === 'POST' && rec.path === '/api/369tables/backgammon') {
      posts.push(rec.body);
      if (rec.body.cubeRules && rec.body.cubeRules.timeout === 'none' && rec.body.turnLimit > 0) {
        return res(400, { ok: false, error: 'response_time_required' });
      }
      return res(200, { ok: true, game: { ...cubeGame('c_' + posts.length, 0), cubeRules: rec.body.cubeRules || undefined, status: 'active' } });
    }
    if (rec.method === 'GET') return res(200, { ok: true, game: cubeGame(rec.path.split('/').pop(), 0) });
    return res(404, { ok: false });
  });
  const { client, cleanup } = makeClient(t);
  try {
    const cLegacy = await client.createPractice({ bot: false, bind: false });
    assert.strictEqual(cLegacy.ok, true);
    assert.ok(!('cubeRules' in cLegacy.bodySent));
    assert.strictEqual(cLegacy.bodySent.bot, false, 'createPractice is H2H (bot:false) by default');
    assert.strictEqual(cLegacy.bodySent.buyIn, 0);

    const cOff = await client.create({ mode: 'practice', cubeRules: null, bind: false });
    assert.strictEqual(cOff.ok, true);
    assert.strictEqual(cOff.bodySent.cubeRules, null);

    const cOn = await client.createPracticeVsBot({ cubeRules: defaultPracticeCubeRules(), bind: false });
    assert.strictEqual(cOn.ok, true);
    assert.deepStrictEqual(cOn.bodySent.cubeRules, DEFAULT_PRACTICE_CUBE_RULES);
    assert.strictEqual(cOn.bodySent.buyIn, 100);
    assert.strictEqual(cOn.bodySent.confirmBuyIn, 0);

    const cCustom = await client.createPracticeVsBot({ cubeRules: { first: 'opening', limit: 2, seconds: 15 }, cubeStake: 40, bind: false });
    assert.strictEqual(cCustom.ok, true);
    assert.deepStrictEqual(cCustom.bodySent.cubeRules, { first: 'opening', limit: 2, seconds: 15 }, 'caller rules object sent unchanged');
    assert.strictEqual(cCustom.bodySent.buyIn, 40);

    const nPosts = posts.length;
    const badStake = await client.createPracticeVsBot({ cubeRules: defaultPracticeCubeRules(), buyIn: 50, bind: false });
    assert.strictEqual(badStake.ok, false);
    assert.strictEqual(badStake.error, 'buy_in_not_allowed_in_run_1');
    const badParam = await client.create({ cubeRules: 'yes', bind: false });
    assert.strictEqual(badParam.error, 'invalid_cube_rules_param');
    const srvReject = await client.createPracticeVsBot({ cubeRules: { timeout: 'none' }, turnLimit: 60, bind: false });
    assert.strictEqual(srvReject.ok, false);
    assert.strictEqual(srvReject.status, 400);
    assert.strictEqual(srvReject.error, 'response_time_required');
    assert.strictEqual(posts.length, nPosts + 1, 'local rejections sent 0 POSTs; server 400 sent exactly 1 POST');
    assert.strictEqual(client.loginCount, 0);
  } finally {
    await cleanup();
  }
});

test('8B join echoes confirmCube unchanged with confirmBuyIn and confirmCrapsStake; surfaces confirm_cube_rules', async () => {
  const rulesObj = { limit: 8, first: 'either', funds: 'partial', timeout: 'cancel', seconds: 45, pause: 60, minimum: 5, unit: 'chips' };
  let received = [];
  const serverGame = cubeGame('j1', -1, { version: 3, status: 'waiting', cubeRules: rulesObj, buyIn: 0, freePlay: true, craps: { stake: 7 } });
  const t = makeFakeTransport(async (rec) => {
    if (rec.method === 'GET' && rec.path.endsWith('/j1')) {
      return res(200, { ok: true, game: { ...serverGame, seat: -1 } });
    }
    if (rec.method === 'POST' && rec.path.endsWith('/j1/join')) {
      received.push(rec.body);
      if (rec.body.confirmCube !== undefined && JSON.stringify(rec.body.confirmCube) !== JSON.stringify(rulesObj)) {
        return res(400, { ok: false, error: 'confirm_cube_rules' });
      }
      const joined = { ...serverGame, version: 4, status: 'active', seat: 1, players: [{ name: 'A' }, { name: 'B' }] };
      return res(200, { ok: true, game: joined });
    }
    return res(404, { ok: false });
  });
  const { client, cleanup } = makeClient(t);
  try {
    client.gameId = 'j1';
    client._resetStoreForNewGame('j1');
    const r = await client.join('j1');
    assert.strictEqual(r.ok, true, 'join ok: ' + r.error);
    assert.deepStrictEqual(received[0], { version: 3, confirmBuyIn: 0, confirmCrapsStake: 7, confirmCube: rulesObj });
    assert.deepStrictEqual(r.game.cubeRules, rulesObj);
    assert.strictEqual(r.game.cubeRules, rulesObj, 'echo reference preserved inside payload semantics');

    // Explicit wrong confirmCube sent unchanged -> server 400 confirm_cube_rules verbatim (no blind retry)
    const rBad = await client.join({ gameId: 'j1', confirmCube: { ...rulesObj, limit: 2 } });
    assert.strictEqual(rBad.ok, false);
    assert.strictEqual(rBad.status, 400);
    assert.strictEqual(rBad.error, 'confirm_cube_rules');
    assert.strictEqual(received.length, 2);
    assert.strictEqual(received[1].confirmCube.limit, 2, 'explicit caller confirmCube echoed unchanged');

    // Cube-off join omits confirmCube and includes confirmBuyIn + confirmCrapsStake
    const postsOff = [];
    const tOff = makeFakeTransport(async (rec) => {
      if (rec.method === 'GET') return res(200, { ok: true, game: { id: 'j2', version: 5, freePlay: true, buyIn: 0, doubleOffer: null } });
      postsOff.push({ path: rec.path, body: rec.body });
      return res(200, { ok: true, game: { id: 'j2', version: 6, seat: 1, status: 'active', freePlay: true, buyIn: 0 } });
    });
    const c2 = makeClient(tOff);
    try {
      c2.client.gameId = 'j2';
      c2.client._resetStoreForNewGame('j2');
      const j2 = await c2.client.join('j2');
      assert.strictEqual(j2.ok, true);
      assert.deepStrictEqual(postsOff[0], { path: '/api/369tables/backgammon/j2/join', body: { version: 5, confirmBuyIn: 0, confirmCrapsStake: 0 } });
    } finally {
      await c2.cleanup();
    }
  } finally {
    await cleanup();
  }
});

test('8B double({version,quote}) requires explicit quote on cube games and refreshes on 409 without blind POST retry', async () => {
  let mode = 'preview';
  let currentKey = QKEY;
  let srvVersion = 20;
  let posts = [];
  const makeView = () => cubeGame('gc', 0, {
    version: srvVersion,
    cubePreview: mode === 'nokey'
      ? { blocked: 'Insufficient funding' }
      : { add: [100, 100], ratios: [2, 2], partial: false, pass: 100, key: currentKey },
    doubleOffer: null,
  });

  const t = makeFakeTransport(async (rec) => {
    if (rec.method === 'GET' && rec.path.endsWith('/gc')) return res(200, { ok: true, game: makeView() });
    if (rec.method === 'POST' && rec.path.endsWith('/double')) {
      posts.push(rec.body);
      if (mode === 'review_mismatch') {
        // Simulate concurrent board/balance change -> quote no longer matches (monotonic server version bump)
        currentKey = JSON.stringify([false, 60, 60, 1.6, 1.6]);
        srvVersion += 2;
        mode = 'preview_after_change';
        return res(409, { ok: false, error: 'review_cube_quote' });
      }
      if (mode === 'offer_expired_409') { srvVersion += 1; return res(409, { ok: false, error: 'cube_offer_expired' }); }
      if (mode === 'cannot_double_409') { srvVersion += 1; return res(409, { ok: false, error: 'cannot_double' }); }
      if (rec.body.quote !== currentKey) return res(409, { ok: false, error: 'review_cube_quote' });
      srvVersion += 1;
      return res(200, { ok: true, game: cubeGame('gc', 0, { version: srvVersion, doubleOffer: 0, cubeDecision: { add: [100, 100], ratios: [2, 2], pass: 100, respond: false, revised: false } }) });
    }
    return res(404, { ok: false });
  });
  const { client, cleanup } = makeClient(t);
  try {
    client.gameId = 'gc';
    client._resetStoreForNewGame('gc');

    // 1. Missing quote on cube game -> local quote_required, zero POST /double
    const rNoQuote = await client.double({ version: 20 });
    assert.strictEqual(rNoQuote.ok, false);
    assert.strictEqual(rNoQuote.error, 'quote_required');
    assert.strictEqual(rNoQuote.local, true);
    assert.strictEqual(rNoQuote.preview.key, QKEY, 'local refusal surfaces current preview for explicit confirm');
    assert.strictEqual(posts.length, 0, 'no unconfirmed double POST sent');

    // 2. Explicit preview confirm sends exact {version, quote}
    const rOk = await client.double({ version: 20, quote: QKEY });
    assert.strictEqual(rOk.ok, true);
    assert.deepStrictEqual({ version: posts[0].version, quote: posts[0].quote }, { version: 20, quote: QKEY });
    assert.strictEqual(rOk.game.doubleOffer, 0, 'offerer seat 0 preserved');
    assert.strictEqual(rOk.cube.decision.respond, false, 'offerer already approved -> respond false');

    // 3. review_cube_quote 409 -> refresh-on-409 GET, no second POST, fresh preview key exposed
    mode = 'review_mismatch';
    currentKey = QKEY;
    // Reset focused store to a fresh game id so prior accepted-offer store state never interferes
    const postsBeforeAll = posts.length;
    void postsBeforeAll;
    const postsBefore = posts.length;
    const rMismatch = await client.double({ version: 21, quote: QKEY });
    assert.strictEqual(rMismatch.ok, false);
    assert.strictEqual(rMismatch.status, 409);
    assert.strictEqual(rMismatch.error, 'review_cube_quote');
    assert.strictEqual(rMismatch.refreshedAfter409, true, '409 triggered authoritative GET refresh');
    assert.strictEqual(posts.length - postsBefore, 1, 'no blind re-POST of changed quote');
    assert.strictEqual(rMismatch.game.cubePreview.key, currentKey, 'refreshed game carries new cubePreview.key');
    assert.notStrictEqual(rMismatch.game.cubePreview.key, QKEY);

    // 4. cube_offer_expired and cannot_double 409 also refresh without retrying POST
    for (const m of ['offer_expired_409', 'cannot_double_409']) {
      mode = m;
      const b = posts.length;
      const r = await client.double({ version: 22, quote: currentKey });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.status, 409);
      assert.strictEqual(r.refreshedAfter409, true);
      assert.strictEqual(posts.length - b, 1, m + ' sent exactly one POST');
      assert.strictEqual(r.error, m === 'offer_expired_409' ? 'cube_offer_expired' : 'cannot_double');
    }

    // 5. Legacy cube-off game still posts without quote and surfaces legacy cannot_double
    mode = 'preview';
    const tLeg = makeFakeTransport(async (rec) => {
      if (rec.method === 'GET') return res(200, { ok: true, game: { id: 'leg', version: 4, mode: 'practice', doubleOffer: null } });
      posts.push({ legacy: true, body: rec.body });
      return res(409, { ok: false, error: 'cannot_double' });
    });
    const cLeg = makeClient(tLeg);
    try {
      cLeg.client.gameId = 'leg';
      cLeg.client._resetStoreForNewGame('leg');
      const beforeLeg = posts.length;
      const rLeg = await cLeg.client.double();
      assert.strictEqual(rLeg.ok, false);
      assert.strictEqual(rLeg.status, 409);
      assert.strictEqual(rLeg.error, 'cannot_double');
      assert.strictEqual(rLeg.refreshedAfter409, true);
      assert.strictEqual(posts.length - beforeLeg, 1);
      assert.ok(!('quote' in posts[posts.length - 1].body), 'legacy double sends no quote field');
    } finally {
      await cLeg.cleanup();
    }
  } finally {
    await cleanup();
  }
});

test('8B accept/decline use exact server routes (incl. revised-quote approve/withdraw); no invented endpoints', async () => {
  const calls = [];
  let current = cubeGame('gr', 0, {
    doubleOffer: 1, // original offerer is seat 1; seat 0 is responder
    cubeDecision: { add: [100, 100], ratios: [2, 2], pass: 100, respond: true, revised: false },
    cubePreview: undefined,
  });
  const t = makeFakeTransport(async (rec) => {
    if (rec.method === 'GET') return res(200, { ok: true, game: current });
    calls.push({ path: rec.path, body: rec.body });
    if (rec.path.endsWith('/accept')) {
      // Accept triggers funding change -> revised quote requiring both seats, including seat 0 (offerer)
      current = cubeGame('gr', 0, {
        version: current.version + 1, doubleOffer: 1, message: 'Funding changed. Review the revised offer.',
        cubeDecision: { add: [60, 60], ratios: [1.6, 1.6], pass: 100, respond: true, revised: true },
      });
      return res(200, { ok: true, game: current });
    }
    if (rec.path.endsWith('/decline')) {
      // Offerer withdraws revised quote -> game continues active
      current = cubeGame('gr', 0, { version: current.version + 1, doubleOffer: null, message: 'Revised offer withdrawn.', cubeDecision: undefined, cubePreview: { add: [100, 100], ratios: [2, 2], pass: 100, key: 'new-prev-key' } });
      return res(200, { ok: true, game: current });
    }
    return res(404, { ok: false, error: 'unknown_route' });
  });
  const { client, cleanup } = makeClient(t);
  try {
    client.gameId = 'gr';
    client._resetStoreForNewGame('gr');

    // No offer on this seat? Here seat 0 has respond:true from seat 1 offer.
    const rAcc = await client.acceptDouble({ version: 10 });
    assert.strictEqual(rAcc.ok, true);
    assert.strictEqual(calls[0].path, '/api/369tables/backgammon/gr/accept');
    assert.strictEqual(calls[0].body.version, 10);
    assert.strictEqual(rAcc.game.cubeDecision.revised, true);
    assert.strictEqual(rAcc.game.cubeDecision.respond, true);

    // Revised quote: original offerer (seat 0 = doubleOffer) has cubeDecision.respond true -> withdraw via 'decline'
    const rW = await client.declineDouble({ version: 11 });
    assert.strictEqual(rW.ok, true);
    assert.strictEqual(calls[1].path, '/api/369tables/backgammon/gr/decline');
    assert.strictEqual(rW.game.status, 'active');
    assert.strictEqual(rW.game.doubleOffer, null);
    assert.strictEqual(rW.game.message, 'Revised offer withdrawn.');

    const rInvalid = await client.cubeRespond('approve', {});
    assert.strictEqual(rInvalid.ok, false);
    assert.strictEqual(rInvalid.error, 'invalid_cube_action');
    assert.strictEqual(calls.length, 2, 'invalid action name sent zero POSTs');
  } finally {
    await cleanup();
  }
});

test('8B cubePreview/cubeDecision/deadline/cubeEvent/cubeAccount/result.net parsers and seat-0 / spectator semantics', () => {
  // Preview: add by payer seat, ratios by collecting seat, pass signed viewer net, liability + viewer add
  const gPrev = cubeGame('p1', 0, {
    cubeRatios: [1, 1], cubeOwner: null,
    cubeAccount: { net: 0, liability: 150, funded: 150, stake: 100 },
    cubePreview: { key: 'k1', add: [100, 60], ratios: [2, 1.5], partial: true, pass: 90 },
  });
  const pv = cubePreviewInfo(gPrev);
  assert.strictEqual(pv.canOffer, true);
  assert.strictEqual(pv.youAdd, 100);
  assert.strictEqual(pv.opponentAdd, 60);
  assert.deepStrictEqual(pv.ratios, [2, 1.5]);
  assert.strictEqual(pv.pass, 90);
  assert.strictEqual(pv.liabilityNow, 150);
  assert.strictEqual(pv.liabilityAfter, 250, 'current liability + viewer addition');
  const pv1 = cubePreviewInfo({ ...gPrev, seat: 1, cubeAccount: { net: 10, liability: 220, funded: 160, stake: 100 } });
  assert.strictEqual(pv1.youAdd, 60);
  assert.strictEqual(pv1.opponentAdd, 100);
  assert.strictEqual(pv1.liabilityAfter, 280);
  assert.strictEqual(cubePreviewInfo(cubeGame('p2', 0, { cubePreview: { blocked: 'Insufficient funding' } })).canOffer, false);
  assert.strictEqual(cubePreviewInfo(cubeGame('p3', 0, { cubePreview: { blocked: 'Insufficient funding' } })).key, null);

  // cubeDecision.respond seat 0 valid; offerer already approved -> respond false even though opponent offered or self offered
  const dSeat0 = cubeGame('d1', 0, { doubleOffer: 1, cubeDecision: { add: [100, 100], ratios: [2, 2], pass: 100, respond: true, revised: false } });
  assert.strictEqual(cubeOfferedToMe(dSeat0), true, 'seat 0 is valid for respond');
  assert.strictEqual(cubeViewInfo(dSeat0).myDecision, true);
  assert.strictEqual(cubeDecisionInfo(dSeat0).isOfferer, false);

  // Revised quote where original offerer (seat 0) must re-approve
  const dOffererRev = cubeGame('d2', 0, { doubleOffer: 0, cubeDecision: { add: [40, 40], ratios: [1.4, 1.4], pass: 100, respond: true, revised: true } });
  assert.strictEqual(cubeOfferedToMe(dOffererRev), true);
  assert.strictEqual(cubeDecisionInfo(dOffererRev).isOfferer, true);
  assert.strictEqual(cubeDecisionInfo(dOffererRev).youAdd, 40);

  // Server says NOT my decision (cubeDecision.respond === false) even when doubleOffer is opponent seat -> false
  const dNotMine = cubeGame('d3', 0, { doubleOffer: 1, cubeDecision: { add: [100, 100], ratios: [2, 2], pass: 100, respond: false, revised: false } });
  assert.strictEqual(cubeOfferedToMe(dNotMine), false);
  assert.strictEqual(cubeViewInfo(dNotMine).myDecision, false);

  // cubeOwner 0 (falsy!) preserved as owner; cubeRatios & cubeEvent.version & result.net & cubeAccount.net
  const gAccepted = cubeGame('a1', 1, {
    cubeOwner: 0, cube: 2, cubeRatios: [2, 2], cube: undefined,
    cubeAccount: { net: -10, liability: 200, funded: 200, stake: 100 },
    cubeEvent: { version: 34, partial: false, ratios: [2, 2] },
    result: { reason: 'completed', net: [30, -30], netWin: 30 },
  });
  gAccepted.cube = 2;
  const infoAcc = cubeViewInfo(gAccepted);
  assert.strictEqual(infoAcc.owner, 0, 'cubeOwner 0 not lost to falsy check');
  assert.deepStrictEqual(infoAcc.ratios, [2, 2]);
  assert.strictEqual(infoAcc.event.version, 34);
  assert.deepStrictEqual(infoAcc.account, { net: -10, liability: 200, funded: 200, stake: 100 });
  assert.deepStrictEqual(infoAcc.resultNet, [30, -30]);
  assert.strictEqual(formatCubeRatios([1.5, 1.25], true), 's0=1.5x s1=1.25x');
  assert.strictEqual(formatCubeRatios([2, 2], true), '2x (s0=s1)');
  assert.strictEqual(formatCubeRatio(1.333333333, false), '1.333333×');

  // Deadline vs clockServerNow; null deadline -> null remaining (no countdown)
  assert.strictEqual(cubeDeadlineRemainingMs({ cubeDeadline: 130000, clockServerNow: 100000 }, 108000, 105000), 27000);
  assert.strictEqual(cubeDeadlineRemainingMs({ cubeDeadline: 130000, clockServerNow: 100000 }, 200000, 100000), 0, 'clamped >= 0');
  assert.strictEqual(cubeDeadlineRemainingMs({ cubeDeadline: null, clockServerNow: 100000 }), null, 'unset deadline -> no countdown');

  // Spectator: even if account/result/cubeDecision were present on object, cubeViewInfo suppresses financials and
  // exposes ONLY public cubeProposal / public ratios / cubeOwner / cubeEvent.
  const spec = cubeGame('s1', -1, {
    spectator: true, doubleOffer: 1, cubeOwner: 0, cubeRatios: [1, 1], cubeProposal: [2, 1.75],
    cubeAccount: { net: 500, liability: 900, funded: 1000, stake: 100 }, // must NOT leak
    cubeDecision: { add: [100, 50], ratios: [2, 1.75], pass: 100, respond: true }, // must NOT leak / act
    result: { net: [50, -50] }, // must NOT leak
  });
  const specInfo = cubeViewInfo(spec);
  assert.strictEqual(specInfo.spectator, true);
  assert.strictEqual(specInfo.account, null);
  assert.strictEqual(specInfo.resultNet, null);
  assert.strictEqual(specInfo.decision, null);
  assert.strictEqual(specInfo.preview, null);
  assert.strictEqual(specInfo.canOffer, false);
  assert.strictEqual(specInfo.canRespond, false);
  assert.deepStrictEqual(specInfo.proposal, [2, 1.75]);
  assert.deepStrictEqual(cubeState(spec).proposal, [2, 1.75]);
  assert.strictEqual(cubeOfferedToMe(spec), false);
});

test('8B makeRestGameHandle double quote guard, refresh-on-409, and join confirmCube echo (offline fake transport)', async () => {
  const tmp = fs.mkdtempSync('/tmp/opencode/tty8b-rest-');
  const backend = createBackend({ server: 'https://offline-rest-unit.invalid', configDir: tmp, cookieFile: path.join(tmp, 'cookies.json') });
  const rulesObj = defaultPracticeCubeRules();
  let game = cubeGame('r1', 0, { version: 4, status: 'waiting', seat: -1, cubeRules: rulesObj, cubePreview: undefined });
  const posts = [];
  const origGet = backend.transport.get.bind(backend.transport);
  const origPost = backend.transport.post.bind(backend.transport);
  backend.transport.get = async (p, opts) => {
    if (p.endsWith('/r1')) return res(200, { ok: true, game });
    return origGet(p, opts);
  };
  backend.transport.post = async (p, body, opts) => {
    posts.push({ path: p, body: JSON.parse(JSON.stringify(body)) });
    if (p.endsWith('/join')) {
      game = { ...game, status: 'active', version: 5, seat: 1, cubePreview: { add: [100, 100], ratios: [2, 2], pass: 100, key: 'rk1' } };
      return res(200, { ok: true, game });
    }
    if (p.endsWith('/double')) {
      game = { ...game, version: game.version + 1, cubePreview: { add: [100, 100], ratios: [2, 2], pass: 100, key: 'rk1-refreshed' } };
      return res(409, { ok: false, error: 'cannot_double' });
    }
    return res(404, { ok: false });
  };
  try {
    const h = backend.openBackgammon({ connectPush: false });
    const lr = await h.load('r1');
    assert.strictEqual(lr.ok, true);

    // Preview not yet present while waiting -> handle.double returns quote_required (no POST)
    const d0 = await h.double({});
    assert.strictEqual(d0.ok, false);
    assert.strictEqual(d0.error, 'quote_required');
    assert.strictEqual(posts.filter(x => x.path.endsWith('/double')).length, 0);

    // Join echoes confirmCube unchanged + confirmBuyIn + confirmCrapsStake
    const j = await h.join();
    assert.strictEqual(j.ok, true);
    const jp = posts.find(x => x.path.endsWith('/join'));
    assert.deepStrictEqual(jp.body.confirmCube, rulesObj);
    assert.strictEqual(jp.body.confirmBuyIn, 0);
    assert.strictEqual(jp.body.confirmCrapsStake, 0);
    assert.strictEqual(jp.body.version, 4);

    // With cubePreview.key present, double({quote}) still surfaces 409 and refreshes fresh preview
    const d1 = await h.double({ quote: 'rk1' });
    assert.strictEqual(d1.ok, false);
    assert.strictEqual(d1.error, 'cannot_double');
    assert.strictEqual(d1.status, 409);
    assert.strictEqual(d1.refreshedAfter409, true);
    assert.strictEqual(d1.game.cubePreview.key, 'rk1-refreshed');
    assert.strictEqual(posts.filter(x => x.path.endsWith('/double')).length, 1);

    await h.close('unit_done');
  } finally {
    backend.transport.get = origGet;
    backend.transport.post = origPost;
    await backend.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// BUILD RUN 8C — Offline 8C screen preview/decision/celebration + simulated cleanup tests.
// Zero real sockets: fake handles / in-memory fake transports only.
// ---------------------------------------------------------------------------

const RULES_8C = { limit: 4, first: 'opening', funds: 'partial', timeout: 'cancel', seconds: 30, pause: 60, minimum: 1, unit: 'chips' };

function cube8BoardFixture() {
  const board = new Array(24).fill(0);
  board[0] = 2; board[5] = -5; board[7] = 3; board[11] = 5;
  board[12] = -5; board[16] = 3; board[18] = -5; board[23] = -2;
  return board;
}

function cube8PreviewGame(overrides = {}) {
  return {
    id: 'bg8c_preview_unit',
    status: 'active',
    version: 21,
    seat: 0,
    turn: 0,
    opening: false,
    dice: [],
    doubleOffer: null,
    cube: 1,
    cubeOwner: null,
    cubeRatios: [1, 1],
    cubeRules: { ...RULES_8C },
    freePlay: true,
    mode: 'practice',
    buyIn: 100,
    pot: 200,
    cubeAccount: { net: 0, liability: 100, funded: 100, stake: 100 },
    cubePreview: { add: [100, 100], ratios: [2, 2], partial: false, pass: 100, key: 'key-abc-123' },
    board: cube8BoardFixture(),
    bar: [0, 0],
    off: [0, 0],
    players: [{ name: 'Alice', username: 'alice' }, { name: 'Bob', username: 'bob' }],
    legal: [],
    ...overrides,
  };
}

function assertExactGrid(out, cols, rows, label) {
  const split = String(out).split('\n');
  assert.equal(split.length, rows, `${label}: expected ${rows} rows, got ${split.length}`);
  for (let i = 0; i < split.length; i++) assert.equal(visibleWidth(split[i]), cols, `${label} row ${i} width`);
}

function makeCube8ScreenHandle(initialGame) {
  const posts = [];
  const handle = {
    kind: 'backgammon',
    isRest: true,
    gameId: initialGame.id,
    store: { game: initialGame, version: initialGame.version },
    posts,
    replies: {},
    syncLabel: () => 'offline-fake',
    onState() { return () => {}; },
    async load() { return { ok: true, game: handle.store.game }; },
    async close() {},
    async getState() { return handle.store.game; },
    async roll() { posts.push({ kind: 'roll' }); return { ok: true, game: handle.store.game }; },
    async move() { posts.push({ kind: 'move' }); return { ok: true, game: handle.store.game }; },
    async double(args) {
      posts.push({ kind: 'double', args });
      return handle.replies.double || {
        ok: true,
        game: {
          ...handle.store.game, version: handle.store.game.version + 1, doubleOffer: handle.store.game.seat,
          cubePreview: undefined, cubeDecision: { add: [100, 100], ratios: [2, 2], pass: -100, respond: false, revised: false },
        },
      };
    },
    async acceptDouble(args) { posts.push({ kind: 'acceptDouble', args }); return { ok: true, game: handle.store.game }; },
    async declineDouble(args) { posts.push({ kind: 'declineDouble', args }); return { ok: true, game: handle.store.game }; },
    async cubeRespond(action, args) {
      posts.push({ kind: 'cubeRespond:' + action, args });
      return { ok: true, game: { ...handle.store.game, version: handle.store.game.version + 1 } };
    },
  };
  return handle;
}

function makeScreenCtx(handle, extra = {}) {
  const counts = { renders: 0, lobby: 0 };
  const ctx = {
    backend: { openBackgammon: () => handle },
    requestRender() { counts.renders++; },
    renderDefaults() { return { cols: 100, rows: 30, theme: 'Midnight', ascii: true, noColor: true, env: {} }; },
    async goLobby() { counts.lobby++; },
    ...extra,
  };
  return { ctx, counts };
}

test('8C preview panel rows contain Pass net / Liab / Confirm; full and compact render grids exact', () => {
  const g = cube8PreviewGame();
  const rows = cubePreviewPanelLines(g, {}, true);
  const joined = rows.join('\n');
  assert.match(joined, /Add by payer s0=100 s1=100/);
  assert.match(joined, /Collect s0=2x s1=2x/);
  assert.match(joined, /Pass \(your net\): \+100/);
  assert.match(joined, /Liab now 100 -> 200/);
  assert.match(joined, /Quote key: key-abc-123/);
  assert.match(joined, /Confirm: y or Enter/);
  for (const r of rows) assert.ok(/^[\x20-\x7e]*$/.test(r), 'ascii-only row: ' + r);

  // Partial raise preview: liabilityAfter tracks partial add and tag reflects PARTIAL.
  const gPart = cube8PreviewGame({ cubePreview: { add: [40, 40], ratios: [1.4, 1.4], partial: true, pass: 100, key: 'k-part' } });
  const partTxt = cubePreviewPanelLines(gPart, {}, true).join('\n');
  assert.match(partTxt, /PARTIAL RAISE preview/);
  assert.match(partTxt, /Liab now 100 -> 140/);

  // Full 100x30 render contains the preview box rows and matches exact grid geometry.
  const full = renderBackgammon({ game: g, cubePreviewOpen: true, statusLine: 'Double preview', syncText: '' }, { cols: 100, rows: 30, theme: 'Midnight', ascii: true, noColor: true, env: {} });
  assertExactGrid(full, 100, 30, '8C full preview 100x30');
  assert.ok(full.includes('Cube preview'), 'preview box title rendered');
  assert.ok(full.includes('Pass (your net): +100'), 'Pass net row rendered');
  assert.ok(full.includes('Liab now 100 -> 200'), 'Liab row rendered');
  assert.ok(full.includes('Confirm: y or Enter'), 'Confirm row rendered');
  assert.ok(!/[^\x00-\x7f]/.test(full.replace(/\x1b\[[0-9;]*m/g, '')), 'ascii only full frame');

  // Compact 50x16 render with previewOpen stays exact grid and shows preview summary rows (Pass net / Liab).
  const compact = renderBackgammon({ game: g, cubePreviewOpen: true, statusLine: 'Double preview', syncText: '' }, { cols: 50, rows: 16, theme: 'Midnight', ascii: true, noColor: true, env: {} });
  assertExactGrid(compact, 50, 16, '8C compact preview 50x16');
  assert.ok(compact.includes('Double preview'), 'compact preview panel rows rendered');
  assert.ok(compact.includes('Pass (your net): +100'), 'compact Pass net row rendered');
  assert.ok(compact.includes('Liab now 100 -> 200'), 'compact Liab row rendered');

  // 80x24 default grid also renders cleanly with preview open.
  const std = renderBackgammon({ game: g, cubePreviewOpen: true, statusLine: 'Double preview', syncText: '' }, { cols: 80, rows: 24, theme: 'Midnight', ascii: true, noColor: true, env: {} });
  assertExactGrid(std, 80, 24, '8C std preview 80x24');
  assert.ok(std.includes('Confirm'));
});

test('8C preview modal controller: d opens with 0 POSTs, Esc/n cancel with 0 POSTs (no lobby nav), y/Enter sends exact quote key once, no-key sends 0', async () => {
  const g = cube8PreviewGame();
  const handle = makeCube8ScreenHandle(g);
  const { ctx, counts } = makeScreenCtx(handle);
  const scr = createBackgammonScreen(ctx, { handle, chatPollMs: 0 });
  try {
    // d opens preview from state without sending double.
    await scr.handleKey({ name: 'char', ch: 'd' });
    assert.equal(scr.state.cubePreviewOpen, true);
    assert.equal(scr.isEditing(), true);
    assert.equal(handle.posts.length, 0);

    // Esc cancels preview ONLY (never navigates to lobby while preview modal open).
    await scr.handleKey({ name: 'esc' });
    assert.equal(scr.state.cubePreviewOpen, false);
    assert.equal(handle.posts.length, 0);
    assert.equal(counts.lobby, 0);

    // n cancels preview with 0 POSTs.
    await scr.handleKey({ name: 'char', ch: 'd' });
    assert.equal(scr.state.cubePreviewOpen, true);
    await scr.handleKey({ name: 'char', ch: 'n' });
    assert.equal(scr.state.cubePreviewOpen, false);
    assert.equal(handle.posts.length, 0);
    assert.equal(counts.lobby, 0);

    // Unrelated keys (r/a/x) are swallowed while modal open -> 0 POSTs.
    await scr.handleKey({ name: 'char', ch: 'd' });
    await scr.handleKey({ name: 'char', ch: 'r' });
    await scr.handleKey({ name: 'char', ch: 'a' });
    await scr.handleKey({ name: 'char', ch: 'x' });
    assert.equal(handle.posts.length, 0);

    // y confirms and sends exact cubePreview.key ONCE via handle.double.
    await scr.handleKey({ name: 'char', ch: 'y' });
    assert.equal(handle.posts.length, 1);
    assert.equal(handle.posts[0].kind, 'double');
    assert.deepStrictEqual(handle.posts[0].args, { quote: 'key-abc-123', version: g.version });
    assert.equal(scr.state.cubePreviewOpen, false);

    // Re-open after state refresh with Enter path too, then verify 2 total POSTs.
    handle.store.game = g;
    scr.applyGame(g);
    await scr.handleKey({ name: 'char', ch: 'd' });
    await scr.handleKey({ name: 'enter' });
    assert.equal(handle.posts.length, 2);
    assert.equal(handle.posts[1].args.quote, 'key-abc-123');

    // Missing key on state -> confirm refuses locally with 0 additional POSTs.
    const gNoKey = cube8PreviewGame({ id: 'bg8c_nokey', version: 50, cubePreview: { add: [100, 100], ratios: [2, 2], pass: 100, key: '' } });
    handle.store.game = gNoKey;
    scr.applyGame(gNoKey);
    const openNoKey = await scr.openCubePreview();
    assert.equal(openNoKey.opened, true);
    const confNoKey = await scr.confirmCubePreview();
    assert.equal(confNoKey.ok, false);
    assert.equal(confNoKey.postsSent, 0);
    assert.equal(handle.posts.length, 2);
  } finally {
    await scr.close();
  }
});

test('8C decision keys disabled when cubeDecision.respond=false (postsSent 0, seat 0 / seat 1 / revised / spectator), enabled when respond=true', async () => {
  // 1. Offerer seat 0 waiting on opponent: respond=false -> a/x refuse locally with postsSent 0.
  const gWait = cube8PreviewGame({
    doubleOffer: 0,
    cubePreview: undefined,
    cubeDecision: { add: [100, 100], ratios: [2, 2], pass: -100, respond: false, revised: false },
  });
  let handle = makeCube8ScreenHandle(gWait);
  let ctxObj = makeScreenCtx(handle);
  let scr = createBackgammonScreen(ctxObj.ctx, { handle, chatPollMs: 0 });
  try {
    const panel = cubeOfferPanelLines(gWait, {}, true).join('\n');
    assert.match(panel, /respond=false/);
    assert.ok(!panel.includes('a:Accept'), 'no enabled accept hint when respond=false');
    await scr.handleKey({ name: 'char', ch: 'a' });
    await scr.handleKey({ name: 'char', ch: 'x' });
    assert.equal((await scr.acceptDouble()).postsSent, 0);
    assert.equal((await scr.declineDouble()).postsSent, 0);
    assert.equal((await scr.cubeRespond('accept')).postsSent, 0);
    assert.equal((await scr.cubeRespond('decline')).error, 'cube_respond_not_enabled');
    assert.equal(handle.posts.length, 0, 'zero handle calls/posts when respond=false');
  } finally { await scr.close(); }

  // 2. Seat 1 revised quote already approved by this seat: respond=false, revised=true -> disabled text, 0 posts.
  const gRev = cube8PreviewGame({
    seat: 1, turn: 1, doubleOffer: 0,
    cubePreview: undefined,
    cubeDecision: { add: [100, 100], ratios: [2, 2], pass: -100, respond: false, revised: true },
  });
  handle = makeCube8ScreenHandle(gRev);
  ctxObj = makeScreenCtx(handle);
  scr = createBackgammonScreen(ctxObj.ctx, { handle, chatPollMs: 0 });
  try {
    const panel = cubeOfferPanelLines(gRev, {}, true).join('\n');
    assert.match(panel, /Keys disabled: cubeDecision.respond=false/);
    await scr.handleKey({ name: 'char', ch: 'a' });
    await scr.handleKey({ name: 'char', ch: 'x' });
    assert.equal(handle.posts.length, 0);
  } finally { await scr.close(); }

  // 3. Offeree seat 1 with respond=true -> enabled hints and real routes fire once each.
  const gCan = cube8PreviewGame({
    seat: 1, turn: 0, doubleOffer: 0,
    cubePreview: undefined,
    cubeDecision: { add: [100, 100], ratios: [2, 2], pass: 100, respond: true, revised: false },
  });
  handle = makeCube8ScreenHandle(gCan);
  ctxObj = makeScreenCtx(handle);
  scr = createBackgammonScreen(ctxObj.ctx, { handle, chatPollMs: 0 });
  try {
    assert.match(cubeOfferPanelLines(gCan, {}, true).join('\n'), /a:Accept x:Decline \(respond=true\)/);
    await scr.handleKey({ name: 'char', ch: 'a' });
    assert.equal(handle.posts.length, 1);
    assert.equal(handle.posts[0].kind, 'cubeRespond:accept');
    await scr.handleKey({ name: 'char', ch: 'x' });
    assert.equal(handle.posts.length, 2);
    assert.equal(handle.posts[1].kind, 'cubeRespond:decline');
  } finally { await scr.close(); }

  // 4. Spectator: public proposal only, no preview/decision, all cube keys send 0 POSTs.
  const gSpec = cube8PreviewGame({
    seat: -1, spectator: true, doubleOffer: 0, cubeProposal: [2, 2],
    cubeAccount: undefined, cubePreview: undefined, cubeDecision: undefined,
  });
  handle = makeCube8ScreenHandle(gSpec);
  ctxObj = makeScreenCtx(handle);
  scr = createBackgammonScreen(ctxObj.ctx, { handle, chatPollMs: 0 });
  try {
    const prevOpen = await scr.openCubePreview();
    assert.equal(prevOpen.ok, false);
    assert.equal(prevOpen.postsSent, 0);
    assert.equal(prevOpen.error, 'spectator_cannot_offer');
    const op = cubeOfferPanelLines(gSpec, {}, true).join('\n');
    assert.match(op, /Spectator view/);
    assert.match(op, /No seat keys \(spectator\)/);
    assert.ok(!op.includes('Liab now'), 'no private liability in spectator panel');
    await scr.handleKey({ name: 'char', ch: 'a' });
    await scr.handleKey({ name: 'char', ch: 'x' });
    assert.equal(handle.posts.length, 0);
  } finally { await scr.close(); }
});

test('8C celebration once per cubeEvent.version guard across rerenders, game version bumps, refreshAll and out-of-order replay', async () => {
  const base = cube8PreviewGame({
    version: 30, cube: 2, cubeOwner: 1, cubeRatios: [2, 2], cubePreview: undefined,
    cubeEvent: { version: 30, partial: false, ratios: [2, 2] },
  });
  const handle = makeCube8ScreenHandle(base);
  handle.store.game = base;
  handle.getState = async () => ({ ok: true, game: { ...base, version: 32 } });
  const { ctx } = makeScreenCtx(handle);
  const scr = createBackgammonScreen(ctx, { handle, chatPollMs: 0 });
  try {
    const r1 = scr.applyGame(base);
    assert.equal(r1.newCubeEvent, true);
    assert.equal(scr.state.cubeBannerCount, 1);
    assert.match(scr.state.statusLine, /Cube raised!/);
    assert.match(scr.state.statusLine, /owner=seat 1/);
    const firstStatus = scr.state.statusLine;

    // Game version advances (subsequent moves) with the SAME cubeEvent.version -> no new celebration.
    const r2 = scr.applyGame({ ...base, version: 31 });
    assert.equal(r2.newCubeEvent, false);
    assert.equal(scr.state.cubeBannerCount, 1);
    assert.equal(scr.state.statusLine, firstStatus);

    // Explicit refreshAll with same cubeEvent.version -> count still 1, celebration status preserved.
    await scr.refreshAll();
    assert.equal(scr.state.cubeBannerCount, 1);
    assert.equal(scr.state.statusLine, firstStatus);

    // Newer cubeEvent.version triggers once; out-of-order older version afterwards is ignored.
    const r3 = scr.applyGame({ ...base, version: 33, cubeEvent: { version: 31, partial: true, ratios: [3, 3] } });
    assert.equal(r3.newCubeEvent, true);
    assert.equal(scr.state.cubeBannerCount, 2);
    assert.match(scr.state.statusLine, /Cube partial raise!/);
    const r4 = scr.applyGame({ ...base, version: 34, cubeEvent: { version: 30, partial: false, ratios: [2, 2] } });
    assert.equal(r4.newCubeEvent, false);
    assert.equal(scr.state.cubeBannerCount, 2);

    // Guard is per game id: a different game id tracks its own cubeEvent.version sequence.
    const otherId = 'bg8c_other_game';
    const r5 = scr.applyGame({ ...base, id: otherId, version: 5, cubeEvent: { version: 5, partial: false, ratios: [2, 2] } });
    assert.equal(r5.newCubeEvent, true);
    assert.equal(scr.state.cubeBannerCount, 3);
    // Returning to original game with its last seen event version 31 does not re-celebrate.
    const r6 = scr.applyGame({ ...base, id: base.id, version: 35, cubeEvent: { version: 31, partial: true, ratios: [3, 3] } });
    assert.equal(r6.newCubeEvent, false);
    assert.equal(scr.state.cubeBannerCount, 3);
  } finally {
    await scr.close();
  }
});

test('8C cleanupTrackedGame allows simulated freePlay cube practice (buyIn/pot > 0) and still refuses real buy-in games', async () => {
  let g = {
    id: 'bg8c_clean_sim', status: 'active', version: 5, mode: 'practice', freePlay: true,
    buyIn: 100, pot: 200, cubeRules: { ...RULES_8C },
  };
  const posts = [];
  const transport = {
    baseUrl: STAGING_ORIGIN,
    async get() { return { status: 200, json: () => ({ ok: true, game: g }) }; },
    async post(p, body) {
      posts.push({ p, body });
      if (p.endsWith('/resign') || p.endsWith('/cancel')) {
        g = { ...g, status: 'finished', version: g.version + 1 };
        return { status: 200, json: () => ({ ok: true, game: g }) };
      }
      return { status: 404, json: () => ({ ok: false }) };
    },
  };
  const r1 = await cleanupTrackedGame({ transport, kind: 'backgammon', gameId: 'bg8c_clean_sim' });
  assert.equal(r1.finishedOk, true, JSON.stringify(r1));
  assert.equal(r1.action, 'resign');
  assert.equal(r1.statusAfter, 'finished');
  assert.equal(posts.length, 1);
  assert.ok(posts[0].p.endsWith('/resign'));

  // Real buy-in game (mode fixed, freePlay false) still refused with zero POSTs.
  g = { id: 'bg8c_real_buyin', status: 'active', version: 2, mode: 'fixed', freePlay: false, buyIn: 1, pot: 2 };
  posts.length = 0;
  const r2 = await cleanupTrackedGame({ transport, kind: 'backgammon', gameId: 'bg8c_real_buyin' });
  assert.equal(r2.finishedOk, false);
  assert.equal(r2.skipped, true);
  assert.equal(r2.why, 'not_chip_free_scoped_kind');
  assert.equal(posts.length, 0);
});
