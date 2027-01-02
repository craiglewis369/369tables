'use strict';
// BUILD RUN 9 Part 1 — bank-core pure parsers/builders + BankClient offline unit tests.
// Zero sockets, zero files, zero live/staging network I/O (injected fake transport only).

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  STAGING_ORIGIN,
  MAX_TRANSFER_AMOUNT,
  BankClient,
  isValidBankFull,
  normalizeBankTransaction,
  normalizeBankFull,
  describeBankTransaction,
  formatBankTxLine,
  formatChips,
  formatSignedAmount,
  pokerTargetKeyForNetworkId,
  makeTransferRequestId,
  buildTransferBody,
  parseTransferResult,
  parseInventoryState,
  selectCheapestCosmeticPurchase,
  buildPurchaseBody,
  parseLoginReward,
} = require('../bank-core.cjs');

function resObj(status, j) {
  return { status, headers: {}, json: () => j };
}

function sampleBank(over = {}) {
  return {
    currency: 'credits',
    balance: 25001,
    lifetimeWinnings: 12,
    tournamentWinnings: 7,
    lifetimeCashWinnings: 3,
    cashGameNet: -2,
    transactions: [
      { id: 'tx2', type: 'bank_transfer_in', amount: 10, createdAt: '2026-12-31T10:00:00.000Z', senderName: 'Alice', status: 'completed', note: 'hi' },
      { id: 'tx1', type: 'opening_grant', amount: 25000, createdAt: '2026-12-30T00:00:00.000Z' },
    ],
    ...over,
  };
}

test('normalizeBankFull preserves all server fields + extra keys and normalizes transactions; rejects bad shape', () => {
  const raw = sampleBank({ cashTableReturns: { abc: { amount: 50 } }, customServerField: { keep: true } });
  raw.transactions.push({ id: 'bad-null-amt', type: 'x', amount: null });
  const b = normalizeBankFull(raw);
  assert.ok(b);
  assert.equal(isValidBankFull(raw), true);
  assert.deepEqual(Object.keys(raw).sort(), Object.keys(b).filter(k => k !== 'customServerField' || true).filter(k => Object.prototype.hasOwnProperty.call(raw, k)).sort());
  assert.deepEqual(b.cashTableReturns, { abc: { amount: 50 } });
  assert.deepEqual(b.customServerField, { keep: true });
  assert.equal(b.balance, 25001);
  assert.equal(b.currency, 'credits');
  assert.equal(b.cashGameNet, -2);
  assert.equal(b.transactions.length, 3);
  assert.equal(b.transactions[0].senderName, 'Alice');
  assert.equal(b.transactions[0].status, 'completed');
  assert.equal(b.transactions[0].note, 'hi');
  assert.equal(b.transactions[2].amount, 0);
  // Inputs are not mutated
  assert.equal(raw.transactions[2].amount, null);

  assert.equal(normalizeBankFull(null), null);
  assert.equal(normalizeBankFull({}), null);
  assert.equal(normalizeBankFull({ currency: 'credits', balance: 10 }), null); // missing transactions array
  assert.equal(normalizeBankFull({ currency: '', balance: 10, transactions: [] }), null);
  assert.equal(isValidBankFull([]), false);
  assert.equal(normalizeBankTransaction(null), null);
  assert.equal(normalizeBankTransaction({ id: 'a', type: 't', amount: '15' }).amount, 15);
});

test('describeBankTransaction / formatBankTxLine mirror web bank.js labels and deterministic chip formatting', () => {
  assert.equal(formatChips(1250000), '1,250,000');
  assert.equal(formatChips(-1234), '-1,234');
  assert.equal(formatSignedAmount(100), '+100');
  assert.equal(formatSignedAmount(-100), '-100');
  assert.equal(formatSignedAmount(0), '0');

  const outTx = { type: 'bank_transfer_out', amount: -10, targetName: 'Bob', note: 'for game' };
  const d1 = describeBankTransaction(outTx);
  assert.equal(d1.description, 'Sent to Bob · for game');
  assert.equal(d1.amountText, '-10');
  assert.equal(d1.direction, 'down');

  const inTx = { type: 'bank_transfer_in', amount: 10, senderName: 'Alice' };
  assert.equal(describeBankTransaction(inTx).description, 'Received from Alice');
  assert.equal(describeBankTransaction(inTx).direction, 'up');

  const eqTx = { type: 'equipment_purchase', amount: -1000, description: 'Marble · Aurora' };
  assert.equal(formatBankTxLine(eqTx), 'Marble · Aurora  -1,000');

  const pokerTx = { type: 'cash_game_cashout', amount: 50, tableName: 'Table 7' };
  assert.equal(describeBankTransaction(pokerTx).description, 'Table 7 · cash game cashout');
  const short = formatBankTxLine(pokerTx, 12);
  assert.equal(short.length, 12);
});

test('pokerTargetKeyForNetworkId matches server pokerStatsKey slug rules', () => {
  assert.equal(pokerTargetKeyForNetworkId('369_kimittyb005f5aa2_9d34527f636efde7'), 'human:369_kimittyb005f5aa2_9d34527f636efde7');
  assert.equal(pokerTargetKeyForNetworkId('  Abc DEF!  '), 'human:abc_def');
  assert.equal(pokerTargetKeyForNetworkId(''), null);
  assert.equal(pokerTargetKeyForNetworkId(null), null);
});

test('buildTransferBody validates amounts/keys/requestId, generates valid idempotency requestId, trims note to 160', () => {
  const tk = 'human:369_target_1';
  const auto = buildTransferBody({ targetKey: tk, amount: 10 });
  assert.equal(auto.ok, true);
  assert.match(auto.body.requestId, /^[a-z0-9_-]{8,120}$/i);
  assert.deepEqual(Object.keys(auto.body).sort(), ['amount', 'requestId', 'targetKey']);

  const explicit = buildTransferBody({ targetKey: ' ' + tk + ' ', amount: '25', requestId: 'req-1234_abcd', note: '  hello\nworld  ' });
  assert.equal(explicit.ok, true);
  assert.deepEqual(explicit.body, { targetKey: tk, amount: 25, requestId: 'req-1234_abcd', note: 'hello world' });

  const longNote = buildTransferBody({ targetKey: tk, amount: 1, note: 'x'.repeat(200) });
  assert.equal(longNote.body.note.length, 160);

  for (const amount of [0, -1, 1.5, NaN, Infinity, '', 'abc', null, undefined, true]) {
    const r = buildTransferBody({ targetKey: tk, amount });
    assert.equal(r.ok, false, `amount ${String(amount)} must be rejected`);
    assert.equal(r.error, 'bank_amount_required');
  }
  const tooBig = buildTransferBody({ targetKey: tk, amount: MAX_TRANSFER_AMOUNT + 1 });
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.error, 'transfer_amount_too_large');
  assert.equal(tooBig.maximum, MAX_TRANSFER_AMOUNT);

  assert.equal(buildTransferBody({ targetKey: 'bot:alice', amount: 10 }).error, 'transfer_humans_only');
  assert.equal(buildTransferBody({ targetKey: 'not a key', amount: 10 }).error, 'invalid_target_key');
  assert.equal(buildTransferBody({ targetKey: '', amount: 10 }).ok, false);
  assert.equal(buildTransferBody({ targetKey: tk, amount: 10, requestId: 'short' }).error, 'invalid_request_id');
  assert.equal(buildTransferBody({ targetKey: tk, amount: 10, requestId: 'bad space id 123' }).error, 'invalid_request_id');
});

test('parseTransferResult handles success, duplicate, hold unlockAt ISO, insufficient balance fields', () => {
  const okR = parseTransferResult({ ok: true, completed: true, pending: false, duplicate: true, transferId: 'abc123', balance: 24990, transaction: { id: 't', type: 'bank_transfer_out', amount: -10 }, recipient: { key: 'human:x', name: 'X' } }, 200);
  assert.equal(okR.ok, true);
  assert.equal(okR.duplicate, true);
  assert.equal(okR.completed, true);
  assert.equal(okR.balance, 24990);
  assert.equal(okR.transaction.amount, -10);
  assert.deepEqual(okR.recipient, { key: 'human:x', name: 'X' });

  const hold = parseTransferResult({ ok: false, error: 'transfer_account_hold', unlockAt: 1799903289520, message: 'Player-to-player transfers unlock in 14 days (recipient account).' }, 409);
  assert.equal(hold.ok, false);
  assert.equal(hold.status, 409);
  assert.equal(hold.error, 'transfer_account_hold');
  assert.equal(hold.unlockAt, 1799903289520);
  assert.equal(hold.unlockAtIso, new Date(1799903289520).toISOString());
  assert.ok(hold.message.includes('14 days'));

  const insuff = parseTransferResult({ ok: false, error: 'insufficient_bank_balance', balance: 5, required: 100 }, 409);
  assert.equal(insuff.error, 'insufficient_bank_balance');
  assert.equal(insuff.balance, 5);
  assert.equal(insuff.required, 100);
  assert.equal(insuff.unlockAtIso, null);
});

test('parseInventoryState + selectCheapestCosmeticPurchase pick cheapest unowned non-subscription item deterministically', () => {
  const raw = {
    schemaVersion: 2,
    games: ['backgammon', 'marbles'],
    bank: 25001,
    equipment: { backgammon: { checkers: 'default-ivory' } },
    favorites: ['x'],
    items: [
      { id: 'free-board', name: 'Walnut', type: 'board', price: 0, access: 'included', available: true },
      { id: 'owned-cheap', name: 'Owned', type: 'dice', price: 100, access: 'owned', available: true },
      { id: 'orig-item', name: 'Original', type: 'marbles', price: 50, access: 'locked', original: true },
      { id: 'sub-item', name: 'Sub', type: 'chessset', price: 200, access: 'subscription', available: false },
      { id: 'b-marble', name: 'B Marble', type: 'marbles', price: 1000, access: 'locked', available: false },
      { id: 'a-marble', name: 'A Marble', type: 'marbles', price: 1000, access: 'locked', available: false },
      { id: 'dice-cheap', name: 'Dice', type: 'dice', price: 1500, access: 'locked', available: false },
    ],
  };
  const inv = parseInventoryState(raw);
  assert.ok(inv);
  assert.equal(inv.bank, 25001);
  assert.deepEqual(inv.equipment, { backgammon: { checkers: 'default-ivory' } });
  assert.equal(inv.items.length, raw.items.length);

  const sel = selectCheapestCosmeticPurchase(inv);
  assert.equal(sel.ok, true);
  assert.equal(sel.item.id, 'a-marble', 'tie at 1000 broken deterministically by id');
  assert.equal(sel.candidateCount, 3);

  const selEx = selectCheapestCosmeticPurchase(inv, { excludeIds: ['a-marble', 'b-marble'] });
  assert.equal(selEx.item.id, 'dice-cheap');

  const empty = selectCheapestCosmeticPurchase([{ id: 'free', price: 0, access: 'included' }]);
  assert.equal(empty.ok, false);
  assert.equal(empty.error, 'no_purchasable_cosmetic');
  assert.equal(parseInventoryState({}), null);

  assert.deepEqual(buildPurchaseBody('a-marble', 1000), { ok: true, body: { id: 'a-marble', price: 1000 } });
  assert.equal(buildPurchaseBody({ id: 'a-marble', price: 0 }).error, 'invalid_purchase_price');
  assert.equal(buildPurchaseBody({ id: '', price: 10 }).error, 'invalid_purchase_id');
  assert.equal(buildPurchaseBody({ id: 'x', price: 1.5 }).error, 'invalid_purchase_price');
});

test('parseLoginReward handles active claim, idempotent repeat, inactive program, and server error body', () => {
  const fresh = parseLoginReward({ active: true, fresh: true, celebrate: false, presentationPending: true, entry: { date: '2026-12-31', day: 2, amount: 120 }, tomorrow: 150, history: [{ date: '2026-12-31' }] }, 200);
  assert.equal(fresh.ok, true);
  assert.equal(fresh.active, true);
  assert.equal(fresh.fresh, true);
  assert.equal(fresh.entry.amount, 120);
  assert.equal(fresh.entry.day, 2);
  assert.equal(fresh.tomorrow, 150);

  const repeat = parseLoginReward({ active: true, fresh: false, entry: { date: '2026-12-31', day: 2, amount: 120 }, history: [] }, 200);
  assert.equal(repeat.fresh, false);

  const inactive = parseLoginReward({ active: false }, 200);
  assert.equal(inactive.ok, true);
  assert.equal(inactive.active, false);

  const err = parseLoginReward({ error: 'Rewards unavailable. Please retry.' }, 503);
  assert.equal(err.ok, false);
  assert.equal(err.status, 503);
  assert.equal(err.error, 'Rewards unavailable. Please retry.');
  assert.equal(err.message, 'Rewards unavailable. Please retry.');
});

// ---------------- Fake transport BankClient tests ----------------

function makeFakeTransport(handlers = {}) {
  const calls = [];
  const state = {
    bank: sampleBank({ balance: 25001 }),
    profile: { key: 'human:369_target_1', name: 'Target One', canReceiveFunds: true, transferEligibility: { blocked: true, error: 'transfer_account_hold', unlockAt: 1799903289520, message: 'Hold until unlock.' } },
    inventory: {
      schemaVersion: 2,
      bank: 25001,
      equipment: { marbles: { ball: 'orig' } },
      items: [
        { id: 'm1', name: 'Marble 1', type: 'marbles', price: 1000, access: 'locked', available: false },
        { id: 'm2', name: 'Marble 2', type: 'marbles', price: 1000, access: 'locked', available: false },
        { id: 'd1', name: 'Dice 1', type: 'dice', price: 2000, access: 'locked', available: false },
      ],
    },
  };
  const t = {
    baseUrl: STAGING_ORIGIN,
    calls,
    state,
    stats: { loginCount: 0, byKey: {} },
    async get(p, opts) {
      calls.push({ method: 'GET', path: p, opts });
      assert.equal(opts && opts.unbound, true, 'every request must be unbound');
      t.stats.byKey['GET ' + p] = (t.stats.byKey['GET ' + p] || 0) + 1;
      if (handlers.get) { const r = handlers.get(p, opts, state); if (r) return r; }
      if (p === '/api/poker/bank') return resObj(200, { ok: true, bank: state.bank });
      if (p === '/api/369tables/inventory') return resObj(200, state.inventory);
      if (p === '/api/369tables/session') return resObj(200, { ok: true, account: { networkId: 'self_nid', username: 'self' } });
      if (p === '/api/369tables/social/people') {
        return resObj(200, { ok: true, people: [
          { networkId: 'self_nid', username: 'self', name: 'Self' },
          { networkId: '369_target_1', username: 'target1', name: 'Target One' },
        ] });
      }
      return resObj(404, { error: 'not_found' });
    },
    async post(p, body, opts) {
      calls.push({ method: 'POST', path: p, body, opts });
      assert.equal(opts && opts.unbound, true, 'every request must be unbound');
      t.stats.byKey['POST ' + p] = (t.stats.byKey['POST ' + p] || 0) + 1;
      if (handlers.post) { const hr = handlers.post(p, body, opts, state); if (hr) return hr; }
      if (p === '/api/poker/profile') return resObj(200, { ok: true, profile: state.profile });
      return resObj(500, { error: 'unexpected_post_' + p });
    },
  };
  return t;
}

test('BankClient origin policy: live https needs allowLive, loopback allowed, remote http refused', () => {
  assert.throws(() => new BankClient({ baseUrl: 'https://369tables.app' }), /origin policy/);
  assert.throws(() => new BankClient({ transport: { baseUrl: 'https://369tables.app' } }), /transport guard/);
  const c = new BankClient({ transport: makeFakeTransport() });
  assert.equal(c.baseUrl, STAGING_ORIGIN);
});

test('BankClient getBank + listTransactions + listRecipients preserve fields, send unbound GETs, surface HTTP errors', async () => {
  const t = makeFakeTransport();
  const bc = new BankClient({ transport: t });
  const gb = await bc.getBank();
  assert.equal(gb.ok, true);
  assert.equal(gb.balance, 25001);
  assert.equal(gb.bank.tournamentWinnings, 7);
  assert.equal(bc.store.bankBalance, 25001);

  const lt = await bc.listTransactions({ limit: 1 });
  assert.equal(lt.ok, true);
  assert.equal(lt.count, 1);
  assert.equal(lt.totalAvailable, 2);
  assert.equal(lt.transactions[0].id, 'tx2');
  assert.equal(lt.endpoint, '/api/poker/bank');

  const rec = await bc.listRecipients();
  assert.equal(rec.ok, true);
  assert.equal(rec.people.length, 1, 'self excluded by default');
  assert.equal(rec.people[0].targetKey, 'human:369_target_1');
  assert.equal(rec.people[0].username, 'target1');

  const tErr = makeFakeTransport({ get: () => resObj(401, { ok: false, error: 'not_authenticated' }) });
  const bcErr = new BankClient({ transport: tErr });
  const r = await bcErr.getBank();
  assert.equal(r.ok, false);
  assert.equal(r.status, 401);
  assert.equal(r.error, 'not_authenticated');
  assert.equal(tErr.stats.byKey['POST /api/369tables/login'] || 0, 0);
});

test('BankClient previewTransfer sends 0 transfer POSTs and computes balanceAfter + eligibility block', async () => {
  const t = makeFakeTransport();
  const bc = new BankClient({ transport: t });
  const p = await bc.previewTransfer({ targetKey: 'human:369_target_1', amount: 10, note: 'preview only' });
  assert.equal(p.ok, true);
  assert.equal(p.transferPostsSent, 0);
  assert.equal(t.stats.byKey['POST /api/poker/bank/transfer'] || 0, 0);
  assert.equal(p.balance, 25001);
  assert.equal(p.balanceAfter, 24991);
  assert.equal(p.sufficientBalance, true);
  assert.equal(p.eligibilityBlocked, true);
  assert.equal(p.transferEligibility.error, 'transfer_account_hold');
  assert.equal(p.transferEligibility.unlockAtIso, new Date(1799903289520).toISOString());
  assert.ok(typeof p.requestId === 'string' && p.requestId.length >= 8);
});

test('BankClient transfer: local reject 0 POSTs; single POST exact body; 409 hold no retry; network error explicit same-requestId idempotent retry', async () => {
  const tLocal = makeFakeTransport();
  const bcLocal = new BankClient({ transport: tLocal });
  const bad = await bcLocal.transfer({ targetKey: 'human:x_1', amount: 0 });
  assert.equal(bad.ok, false);
  assert.equal(bad.postsSent, 0);
  assert.equal(tLocal.calls.filter(c => c.method === 'POST').length, 0);

  // 409 hold refusal: exactly 1 POST, no bank refresh mutation, exact error + unlockAtIso
  const tHold = makeFakeTransport({
    post: (p) => {
      if (p === '/api/poker/bank/transfer') return resObj(409, { ok: false, error: 'transfer_account_hold', message: 'Player-to-player transfers unlock in 14 days (recipient account).', unlockAt: 1799903289520 });
      return null;
    },
  });
  const bcHold = new BankClient({ transport: tHold });
  const rh = await bcHold.transfer({ targetKey: 'human:369_target_1', amount: 10, requestId: 'hold_req_123456' });
  assert.equal(rh.ok, false);
  assert.equal(rh.status, 409);
  assert.equal(rh.error, 'transfer_account_hold');
  assert.equal(rh.unlockAtIso, new Date(1799903289520).toISOString());
  assert.equal(rh.postsSent, 1);
  assert.equal(rh.retryableWithSameRequestId, false);
  const transferPostsH = tHold.calls.filter(c => c.path === '/api/poker/bank/transfer');
  assert.equal(transferPostsH.length, 1, '409 must NOT be retried');
  assert.deepEqual(transferPostsH[0].body, { targetKey: 'human:369_target_1', amount: 10, requestId: 'hold_req_123456' });

  // Network ambiguity -> caller explicit retry with SAME requestId -> server dedupes (duplicate:true)
  const seenReq = new Map();
  let shouldDropResponse = true;
  const tIdem = makeFakeTransport({
    post: (p, body, opts, st) => {
      if (p !== '/api/poker/bank/transfer') return null;
      if (seenReq.has(body.requestId)) {
        const first = seenReq.get(body.requestId);
        return resObj(200, { ok: true, completed: true, pending: false, duplicate: true, transferId: 'tid_' + body.requestId.slice(0, 8), balance: first.balanceAfter, transaction: { id: 'out1', type: 'bank_transfer_out', amount: -body.amount } });
      }
      const balAfter = st.bank.balance - body.amount;
      st.bank = { ...st.bank, balance: balAfter, transactions: [{ id: 'out1', type: 'bank_transfer_out', amount: -body.amount }, ...st.bank.transactions] };
      seenReq.set(body.requestId, { balanceAfter: balAfter });
      if (shouldDropResponse) {
        shouldDropResponse = false;
        throw new Error('simulated socket hangup after server commit');
      }
      return resObj(200, { ok: true, completed: true, pending: false, transferId: 'tid_' + body.requestId.slice(0, 8), balance: balAfter });
    },
  });
  const bcIdem = new BankClient({ transport: tIdem });
  const r1 = await bcIdem.transfer({ targetKey: 'human:369_target_1', amount: 10, requestId: 'idempotent_req_001' });
  assert.equal(r1.ok, false);
  assert.equal(r1.error, 'network_error_after_transfer_post');
  assert.equal(r1.retryableWithSameRequestId, true);
  assert.equal(r1.postsSent, 1);
  assert.equal(tIdem.calls.filter(c => c.path === '/api/poker/bank/transfer').length, 1, 'never blind-retried by client');

  const r2 = await bcIdem.transfer({ targetKey: 'human:369_target_1', amount: 10, requestId: r1.requestId });
  assert.equal(r2.ok, true);
  assert.equal(r2.duplicate, true);
  assert.equal(r2.balance, 24991);
  const posts = tIdem.calls.filter(c => c.path === '/api/poker/bank/transfer');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].body.requestId, posts[1].body.requestId, 'explicit retry reused identical requestId');
});

test('BankClient purchaseInventoryItem & buyCheapestCosmetic: guards, exact POST, balance/inventory delta, verbatim server errors, no retry', async () => {
  // Owned skip -> 0 POST
  const tOwned = makeFakeTransport();
  tOwned.state.inventory.items[0].access = 'owned';
  tOwned.state.inventory.items[0].available = true;
  const bcOwned = new BankClient({ transport: tOwned });
  const ro = await bcOwned.purchaseInventoryItem({ id: 'm1', price: 1000 });
  assert.equal(ro.ok, true);
  assert.equal(ro.alreadyOwned, true);
  assert.equal(ro.purchased, false);
  assert.equal(ro.postsSent, 0);
  assert.equal(tOwned.calls.filter(c => c.method === 'POST').length, 0);

  // Price mismatch -> 0 purchase POST
  const tPrice = makeFakeTransport();
  const bcPrice = new BankClient({ transport: tPrice });
  const rp = await bcPrice.purchaseInventoryItem({ id: 'm1', price: 999 });
  assert.equal(rp.ok, false);
  assert.equal(rp.error, 'price_changed_refresh_shop');
  assert.equal(rp.postsSent, 0);
  assert.equal(tPrice.calls.filter(c => c.path === '/api/369tables/inventory/purchase').length, 0);

  // Free price-0 item -> local invalid_purchase_price 0 POST
  const rfree = await bcPrice.purchaseInventoryItem({ id: 'free-board', price: 0 });
  assert.equal(rfree.ok, false);
  assert.equal(rfree.error, 'invalid_purchase_price');
  assert.equal(rfree.postsSent, 0);

  // Happy path buyCheapestCosmetic -> m1 at 1000, balance 25001 -> 24001, item owned, inventory bank updated
  const tOk = makeFakeTransport({
    post: (p, body, opts, st) => {
      if (p !== '/api/369tables/inventory/purchase') return null;
      st.inventory = {
        ...st.inventory,
        bank: st.bank.balance - body.price,
        items: st.inventory.items.map(it => it.id === body.id ? { ...it, access: 'owned', available: true } : it),
      };
      st.bank = { ...st.bank, balance: st.bank.balance - body.price, transactions: [{ id: 'appearance:' + body.id, type: 'equipment_purchase', amount: -body.price, createdAt: '2026-12-31T12:00:00.000Z' }, ...st.bank.transactions] };
      return resObj(200, st.inventory);
    },
  });
  const bcOk = new BankClient({ transport: tOk });
  const rb = await bcOk.buyCheapestCosmetic();
  assert.equal(rb.ok, true);
  assert.equal(rb.purchased, true);
  assert.equal(rb.selectedItem.id, 'm1');
  assert.equal(rb.previousBalance, 25001);
  assert.equal(rb.balance, 24001);
  assert.equal(rb.balanceDelta, -1000);
  assert.equal(rb.expectedBalanceDelta, -1000);
  assert.equal(rb.postsSent, 1);
  assert.equal(rb.item.access, 'owned');
  assert.equal(tOk.calls.filter(c => c.path === '/api/369tables/inventory/purchase').length, 1);
  assert.deepEqual(tOk.calls.find(c => c.path === '/api/369tables/inventory/purchase').body, { id: 'm1', price: 1000 });
  assert.equal(bcOk.store.bankBalance, 24001);

  // Verbatim server error strings on 400 / 409 without retry
  for (const [status, msg] of [[400, 'Not enough bank chips.'], [409, 'Price changed. Refresh the shop.']]) {
    const tErr = makeFakeTransport({
      post: (p) => p === '/api/369tables/inventory/purchase' ? resObj(status, { error: msg }) : null,
    });
    const bcE = new BankClient({ transport: tErr });
    const r = await bcE.purchaseInventoryItem({ id: 'm1', price: 1000 });
    assert.equal(r.ok, false);
    assert.equal(r.status, status);
    assert.equal(r.error, msg, 'server error string surfaced verbatim');
    assert.equal(r.message, msg);
    assert.equal(r.postsSent, 1);
    assert.equal(r.purchased, false);
    assert.equal(r.balance, 25001);
    assert.equal(tErr.calls.filter(c => c.path === '/api/369tables/inventory/purchase').length, 1);
  }
});

test('BankClient claimLoginReward posts JSON {present:false}, refreshes bank on success, idempotent repeat, no retry on error', async () => {
  let dayClaimed = false;
  const t = makeFakeTransport({
    post: (p, body, opts, st) => {
      assert.equal(p, '/api/369tables/login-rewards');
      assert.deepEqual(body, { present: false });
      if (!dayClaimed) {
        dayClaimed = true;
        st.bank = {
          ...st.bank,
          balance: st.bank.balance + 125,
          transactions: [{ id: 'login-reward:2026-12-31', type: 'login_reward', amount: 125, createdAt: '2026-12-31T12:00:00.000Z' }, ...st.bank.transactions],
        };
        return resObj(200, { active: true, fresh: true, entry: { date: '2026-12-31', day: 2, amount: 125 }, tomorrow: 150, history: [{ date: '2026-12-31', amount: 125 }] });
      }
      return resObj(200, { active: true, fresh: false, entry: { date: '2026-12-31', day: 2, amount: 125 }, tomorrow: 150, history: [{ date: '2026-12-31', amount: 125 }] });
    },
  });
  const bc = new BankClient({ transport: t });
  const r1 = await bc.claimLoginReward();
  assert.equal(r1.ok, true);
  assert.equal(r1.fresh, true);
  assert.equal(r1.balance, 25126);
  assert.equal(r1.postsSent, 1);

  const r2 = await bc.checkLoginReward();
  assert.equal(r2.ok, true);
  assert.equal(r2.fresh, false);
  assert.equal(r2.balance, 25126);
  const rposts = t.calls.filter(c => c.path === '/api/369tables/login-rewards');
  assert.equal(rposts.length, 2, 'one POST per explicit call, never auto-retried');

  const tErr = makeFakeTransport({ post: () => resObj(403, { error: 'Request blocked.' }) });
  const bcErr = new BankClient({ transport: tErr });
  const re = await bcErr.claimLoginReward();
  assert.equal(re.ok, false);
  assert.equal(re.status, 403);
  assert.equal(re.error, 'Request blocked.');
  assert.equal(re.postsSent, 1);
  assert.equal(tErr.calls.filter(c => c.method === 'POST').length, 1);
});
