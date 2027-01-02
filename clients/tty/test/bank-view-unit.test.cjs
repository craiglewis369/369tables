'use strict';
// Offline unit tests for Part 3A Bank view + Part 3B lobby buy-in create/join + line create variants.
// Zero sockets (injected fake transports/backends only).

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable, Writable } = require('node:stream');

const { visibleWidth, stripAnsi } = require('../tui/ansi.cjs');
const { renderBank, createBankScreen } = require('../tui/screens/bank.cjs');
const { renderLobby, createLobbyScreen } = require('../tui/screens/lobby.cjs');
const { runLineMode } = require('../tty.cjs');

function bankFixture() {
  return {
    currency: 'credits',
    balance: 24001,
    lifetimeWinnings: 1500,
    tournamentWinnings: 600,
    lifetimeCashWinnings: 900,
    cashGameNet: -120,
    transactions: [
      { id: 'tx1', type: 'backgammon_settlement', amount: 4, description: 'Backgammon — settlement · Alice vs Bob', createdAt: '2026-12-31T22:53:47.509Z' },
      { id: 'tx2', type: 'equipment_purchase', amount: -1000, description: 'Shop cosmetic purchase', createdAt: '2026-12-31T21:00:00.000Z' },
    ],
  };
}

function assert80x24(text) {
  const plain = stripAnsi(text);
  const lines = plain.split('\n');
  assert.equal(lines.length, 24, 'expected exactly 24 rows');
  for (const l of lines) assert.equal(visibleWidth(l), 80, `row width != 80: ${JSON.stringify(l)} (w=${visibleWidth(l)})`);
  return plain;
}

test('bank view render: 80x24 exact, balance/lifetime fields and bank.transactions markers', () => {
  const bank = bankFixture();
  const out = assert80x24(renderBank({ section: 'overview', bank, bankBalance: bank.balance, transactions: bank.transactions }, { cols: 80, rows: 24, noColor: true }));
  assert.match(out, /Balance: 24,001 credits/);
  assert.match(out, /Lifetime won: 1,500/);
  assert.match(out, /Tournament: 600/);
  assert.match(out, /lifetimeCashWinnings=900/);
  assert.match(out, /Cash net: -120/);
  assert.match(out, /Recent transactions \(2\)/);
  assert.match(out, /bank\.transactions/);
  assert.match(out, /Backgammon — settlement · Alice vs Bob {2}\+4/);
  assert.match(out, /Shop cosmetic purchase {2}-1,000/);
});

test('bank view render: transfer_account_hold fixture shows unlockAt + verbatim message, 80x24 exact', () => {
  const bank = bankFixture();
  const state = {
    section: 'transfer',
    bank,
    bankBalance: bank.balance,
    transactions: bank.transactions,
    transferConfirm: {
      targetKey: 'human:369_kimittyb005f5aa2_9d34527f636efde7',
      recipientName: 'TTY Social Staging B',
      amount: 10,
      currency: 'credits',
      requestId: 'ttytr_abcdef0123456789abcdef01',
      balance: 24999,
      balanceAfter: 24989,
      sufficientBalance: true,
      canReceiveFunds: true,
      eligibilityBlocked: true,
      transferEligibility: {
        blocked: true,
        error: 'transfer_account_hold',
        message: 'Player-to-player transfers unlock in 14 days (recipient account).',
        unlockAt: 1799903289520,
        unlockAtIso: '2027-01-14T05:08:09.520Z',
      },
      transferPostsSent: 0,
    },
  };
  const out = assert80x24(renderBank(state, { cols: 80, rows: 24, noColor: true }));
  assert.match(out, /Confirm transfer/);
  assert.match(out, /transfer_account_hold/);
  assert.match(out, /Player-to-player transfers unlock in 14 days \(recipient account\)\./);
  assert.match(out, /1799903289520/);
  assert.match(out, /2027-01-14T05:08:09\.520Z/);
  assert.match(out, /Balance before: 24,999/);
  assert.match(out, /Balance after: 24,989/);
});

test('bank view render: shop list prices/owned + purchase confirm balance after', () => {
  const bank = bankFixture();
  const items = [
    { id: 'owned-1', name: 'Black – White', type: 'marbles', price: 1000, access: 'owned', available: false },
    { id: 'lock-1', name: 'Aurora Ribbon', type: 'marbles', price: 1000, access: 'locked', available: false },
  ];
  const listOut = assert80x24(renderBank({ section: 'shop', bank, items, itemSel: 1 }, { cols: 80, rows: 24, noColor: true }));
  assert.match(listOut, /Shop inventory \(prices \/ owned\)/);
  assert.match(listOut, /price=1,000 owned/);
  assert.match(listOut, /Aurora Ribbon \[marbles\] price=1,000 locked/);
  const confOut = assert80x24(renderBank({
    section: 'shop', bank, items, itemSel: 1,
    purchaseConfirm: { item: items[1], price: 1000, balance: 24001, balanceAfter: 23001 },
  }, { cols: 80, rows: 24, noColor: true }));
  assert.match(confOut, /Confirm shop purchase/);
  assert.match(confOut, /Price: 1,000/);
  assert.match(confOut, /Balance before: 24,001/);
  assert.match(confOut, /Balance after: 23,001/);
});

test('bank screen controller: POST /transfer ONLY on y, n sends 0; shop already-owned 0 POSTs', async () => {
  const bank = bankFixture();
  const posts = [];
  const fakeTransport = {
    baseUrl: 'http://127.0.0.1:3701',
    async get(path) {
      if (path === '/api/poker/bank') return { status: 200, json: () => ({ ok: true, bank }) };
      if (path === '/api/369tables/social/people') return { status: 200, json: () => ({ people: [{ networkId: '369_b_1', username: 'buser', name: 'B User' }] }) };
      if (path === '/api/369tables/inventory') return { status: 200, json: () => ({ bank: bank.balance, items: [{ id: 'owned-x', name: 'Owned X', type: 'marbles', price: 1000, access: 'owned', available: false }] }) };
      throw new Error('unexpected GET ' + path);
    },
    async post(path, body) {
      posts.push({ path, body });
      if (path === '/api/poker/profile') return { status: 200, json: () => ({ ok: true, profile: { key: body.targetKey, name: 'B User', canReceiveFunds: true, transferEligibility: { blocked: true, error: 'transfer_account_hold', message: 'Player-to-player transfers unlock in 14 days (recipient account).', unlockAt: 1799903289520 } } }) };
      if (path === '/api/poker/bank/transfer') return { status: 409, json: () => ({ ok: false, error: 'transfer_account_hold', message: 'Player-to-player transfers unlock in 14 days (recipient account).', unlockAt: 1799903289520 }) };
      throw new Error('unexpected POST ' + path);
    },
  };
  const renders = [];
  const ctx = {
    backend: { baseUrl: 'http://127.0.0.1:3701', transport: fakeTransport, core: null, session: null },
    renderDefaults: () => ({ cols: 80, rows: 24, noColor: true }),
    requestRender: () => { renders.push(1); },
    goLobby: () => {},
    quitKeepSession: () => {},
  };
  const scr = createBankScreen(ctx);
  await scr.refresh();
  await scr.handleKey({ name: 'char', ch: '2' });
  await scr.refresh();
  assert.equal(scr.state.people.length, 1);
  await scr.handleKey({ name: 'enter' });
  for (const ch of '25') await scr.handleKey({ name: 'char', ch });
  await scr.handleKey({ name: 'enter' }); // preview only
  assert.ok(scr.state.transferConfirm, 'confirm screen shown after preview');
  assert.equal(posts.filter(p => p.path === '/api/poker/bank/transfer').length, 0, '0 /transfer POSTs before confirm');
  await scr.handleKey({ name: 'char', ch: 'n' });
  assert.equal(scr.state.transferConfirm, null);
  assert.equal(posts.filter(p => p.path === '/api/poker/bank/transfer').length, 0, 'n sent 0 /transfer POSTs');

  await scr.handleKey({ name: 'enter' });
  await scr.handleKey({ name: 'char', ch: '1' });
  await scr.handleKey({ name: 'char', ch: '0' });
  await scr.handleKey({ name: 'enter' });
  await scr.handleKey({ name: 'char', ch: 'y' }); // confirm -> 1 POST, 409 surfaced verbatim
  const tPosts = posts.filter(p => p.path === '/api/poker/bank/transfer');
  assert.equal(tPosts.length, 1, 'y sent exactly 1 /transfer POST');
  assert.equal(tPosts[0].body.amount, 10);
  assert.match(scr.state.statusLine, /status=409 error=transfer_account_hold/);
  assert.match(scr.state.statusLine, /Player-to-player transfers unlock in 14 days \(recipient account\)\./);

  // Shop already-owned item: y -> 0 purchase POSTs
  await scr.handleKey({ name: 'char', ch: '3' });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(scr.state.items.length, 1);
  await scr.handleKey({ name: 'enter' });
  assert.ok(scr.state.purchaseConfirm);
  await scr.handleKey({ name: 'char', ch: 'y' });
  assert.equal(posts.filter(p => p.path === '/api/369tables/inventory/purchase').length, 0, 'already-owned purchase sent 0 POSTs');
  assert.match(scr.state.statusLine, /already owned/i);
  await scr.close();
});

test('lobby TUI keys: B opens Bank, b practice cube, f/F fixed buy-in create, buy-in Enter y/n confirm', async () => {
  const bank = bankFixture();
  const calls = { openBank: 0, newGame: [], openGame: [], joins: [], posts: [] };
  const fakeHandle = {
    gameId: null,
    async load(id) {
      this.gameId = id;
      return { ok: true, game: { id, buyIn: 5, freePlay: false, mode: 'fixed', status: 'waiting', version: 1, cubeRules: { limit: 4, first: 'opening' } } };
    },
    async join(id, body) {
      calls.joins.push({ id, body });
      return { ok: true, game: { id, buyIn: 5, status: 'active', cubeRules: body.confirmCube } };
    },
    async close() {},
  };
  const backend = {
    baseUrl: 'http://127.0.0.1:3701',
    getSocial: () => ({ onChange: null, getInboxSnapshot: () => null }),
    getLobby: () => ({ onChange: null, getSnapshot: () => ({}) }),
    openBackgammon: () => fakeHandle,
    transport: {
      async get(path) { calls.posts.push({ method: 'GET', path }); return { status: 200, json: () => ({ ok: true, bank }) }; },
      async post(path, body) { calls.posts.push({ method: 'POST', path, body }); return { status: 200, json: () => ({ ok: true }) }; },
    },
  };
  const ctx = {
    backend,
    renderDefaults: () => ({ cols: 80, rows: 24, noColor: true }),
    requestRender: () => {},
    openBank: () => { calls.openBank += 1; },
    newGame: (k, o) => { calls.newGame.push({ k, o }); return Promise.resolve({ ok: true }); },
    openGame: (k, id, o) => { calls.openGame.push({ k, id, o }); return Promise.resolve({ ok: true }); },
    quitKeepSession: () => {},
  };
  const scr = createLobbyScreen(ctx);
  scr.state.waitingTables = [
    { key: 'backgammon:tbl-buyin-5', id: 'backgammon:tbl-buyin-5', title: 'Fixed table', buyIn: 5, practice: false, freePlay: false, mine: false },
  ];
  scr.state.bankBalance = bank.balance;
  scr.state.focus = 'tables';
  scr.state.selected.tables = 0;

  await scr.handleKey({ name: 'char', ch: 'B' });
  assert.equal(calls.openBank, 1, 'B opens Bank view');
  await scr.handleKey({ name: 'char', ch: 'b' });
  assert.deepEqual(calls.newGame[0], { k: 'backgammon', o: { cube: true } });
  await scr.handleKey({ name: 'char', ch: 'f' });
  assert.deepEqual(calls.newGame[1], { k: 'backgammon', o: { mode: 'fixed', buyIn: 1, cube: true } });
  await scr.handleKey({ name: 'char', ch: 'F' });
  assert.ok(scr.state.createInput);
  await scr.handleKey({ name: 'backspace' });
  for (const ch of '25') await scr.handleKey({ name: 'char', ch });
  await scr.handleKey({ name: 'enter' });
  assert.deepEqual(calls.newGame[2], { k: 'backgammon', o: { mode: 'fixed', buyIn: 25, cube: true } });

  // Practice/free join unchanged (no confirm dialog).
  scr.state.waitingTables = [{ key: 'backgammon:free-1', id: 'backgammon:free-1', title: 'Practice', buyIn: 0, practice: true, freePlay: true, mine: false }];
  await scr.handleKey({ name: 'enter' });
  assert.equal(calls.openGame.length, 1);
  assert.equal(calls.openGame[0].id, 'free-1');
  assert.equal(scr.state.joinConfirm, null);

  // Buy-in waiting table Enter -> confirm dialog with amount + balance before/after, 0 join POSTs until y.
  scr.state.waitingTables = [{ key: 'backgammon:tbl-buyin-5', id: 'backgammon:tbl-buyin-5', title: 'Fixed table', buyIn: 5, practice: false, freePlay: false, mine: false }];
  await scr.handleKey({ name: 'enter' });
  assert.ok(scr.state.joinConfirm, 'buy-in Enter opens confirm dialog');
  assert.equal(scr.state.joinConfirm.buyIn, 5);
  assert.equal(scr.state.joinConfirm.balance, 24001);
  assert.equal(scr.state.joinConfirm.balanceAfter, 23996);
  assert.equal(calls.joins.length, 0, '0 join calls before y');
  const dlgOut = assert80x24(renderLobby(scr.state, { cols: 80, rows: 24, noColor: true }));
  assert.match(dlgOut, /Confirm buy-in table join/);
  assert.match(dlgOut, /Buy-in \/ join amount: 5/);
  assert.match(dlgOut, /before: 24001 \| after: 23996/);

  // n cancels with 0 join POSTs.
  await scr.handleKey({ name: 'char', ch: 'n' });
  assert.equal(scr.state.joinConfirm, null);
  assert.equal(calls.joins.length, 0);

  // Re-open and press y -> exactly 1 join with confirmBuyIn + confirmCube echo.
  await scr.handleKey({ name: 'enter' });
  await scr.handleKey({ name: 'char', ch: 'y' });
  assert.equal(calls.joins.length, 1);
  assert.equal(calls.joins[0].body.confirmBuyIn, 5);
  assert.deepEqual(calls.joins[0].body.confirmCube, { limit: 4, first: 'opening' });
  assert.equal(calls.openGame.length, 2, 'after y opens the joined game');
  assert.equal(calls.posts.filter(p => p.method === 'POST' && p.path.includes('/join')).length, 0, 'raw transport never POSTed /join directly');
  await scr.close();
});

test('line mode bg create variants (offline fake backend): practice/fixed/traditional/casino bodies + bounds', async () => {
  const createdOpts = [];
  const fakeHandle = () => ({
    gameId: null,
    store: { game: null },
    async create(opts) {
      createdOpts.push(opts);
      const g = { id: 'g_' + createdOpts.length, status: 'waiting', version: 1, mode: opts.mode, buyIn: opts.buyIn, seat: 0, cubeRules: opts.cubeRules || null };
      this.gameId = g.id;
      this.store.game = g;
      return { ok: true, gameId: g.id, game: g, buyIn: g.buyIn, mode: g.mode, cubeRules: g.cubeRules };
    },
    async createPractice(opts) { return this.create({ ...opts, mode: 'practice' }); },
    async createPracticeVsBot(opts) { return this.create({ ...opts, mode: 'practice', bot: true }); },
    async close() {},
  });
  const fakeBackend = {
    baseUrl: 'http://127.0.0.1:3701',
    isStaging: true,
    loginCount: 0,
    loginPostsOnWire: () => 0,
    openBackgammon: () => fakeHandle(),
    openChess: () => fakeHandle(),
    async close() {},
  };
  let out = '';
  const output = new Writable({ write(chunk, _enc, cb) { out += chunk.toString(); cb(); } });
  const cmds = [
    'bg create practice',
    'bg create fixed 7',
    'bg create fixed 0',
    'bg create fixed 100001',
    'bg create traditional 2',
    'bg create casino',
    'quit',
  ].join('\n') + '\n';
  const summary = await runLineMode({ server: 'http://127.0.0.1:3701', backend: fakeBackend, input: Readable.from([cmds]), output });
  assert.equal(summary.code, 0);
  assert.equal(createdOpts.length, 4, `expected 4 valid creates (2 invalid rejected locally), got ${createdOpts.length}: ${out}`);
  assert.equal(createdOpts[0].mode, 'practice');
  assert.equal(createdOpts[1].mode, 'fixed');
  assert.equal(createdOpts[1].buyIn, 7);
  assert.equal(createdOpts[1].confirmBuyIn, 7);
  assert.equal(createdOpts[2].mode, 'traditional');
  assert.equal(createdOpts[2].buyIn, 2);
  assert.equal(createdOpts[2].confirmBuyIn, 6, 'traditional reserve confirm = 3 * buyIn');
  assert.equal(createdOpts[3].mode, 'casino');
  assert.deepEqual(createdOpts[3].checkerValues, [10, 10, 10, 10]);
  assert.equal(createdOpts[3].confirmBuyIn, 150, 'casino confirmBuyIn = 10*(2+5+3+5)');
  assert.equal(createdOpts[3].cubeRules.first, 'either');
  assert.match(out, /Backgammon create terms: variant=traditional buyInBase=2 reserveConfirm=6/);
  assert.match(out, /Backgammon create terms: variant=casino checkerValues=\[10,10,10,10\]/);
  assert.equal(summary.loginCount, 0);
});
