'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');
const { ClientCore } = require('./client-core/index.cjs');

const STAGING_ORIGIN = 'http://127.0.0.1:3701';
const PROFILE_KEY_RE = /^(?:human|bot|guest):[a-z0-9_-]+(?::[a-z0-9_-]+)?$/;
const TRANSFER_REQUEST_ID_RE = /^[a-zA-Z0-9_-]{8,120}$/;
const MAX_TRANSFER_AMOUNT = 10000000;

function isPlainObj(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function numOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function numOrZero(v) {
  const n = numOrNull(v);
  return n === null ? 0 : n;
}

function cleanInline(s) {
  return String(s === undefined || s === null ? '' : s).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
}

function formatChips(n) {
  const v = numOrZero(n);
  const neg = v < 0;
  const absInt = Math.abs(Math.round(v));
  const grouped = String(absInt).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (neg ? '-' : '') + grouped;
}

function formatSignedAmount(n) {
  const v = numOrZero(n);
  return (v > 0 ? '+' : '') + formatChips(v);
}

function toIsoOrNull(msOrDate) {
  if (msOrDate === undefined || msOrDate === null || msOrDate === '') return null;
  const t = typeof msOrDate === 'number' || /^\d+$/.test(String(msOrDate)) ? Number(msOrDate) : Date.parse(String(msOrDate));
  if (!Number.isFinite(t) || t <= 0) return null;
  try { return new Date(t).toISOString(); } catch (_) { return null; }
}

function isValidBankFull(bank) {
  return Boolean(
    isPlainObj(bank)
    && typeof bank.currency === 'string' && bank.currency.length > 0
    && numOrNull(bank.balance) !== null
    && Array.isArray(bank.transactions)
  );
}

function normalizeBankTransaction(tx) {
  if (!isPlainObj(tx)) return null;
  return {
    ...tx,
    type: tx.type === undefined || tx.type === null ? 'unknown' : String(tx.type),
    amount: numOrZero(tx.amount),
  };
}

function normalizeBankFull(bank) {
  if (!isValidBankFull(bank)) return null;
  return {
    ...bank,
    currency: String(bank.currency),
    balance: Number(bank.balance),
    lifetimeWinnings: numOrZero(bank.lifetimeWinnings),
    tournamentWinnings: numOrZero(bank.tournamentWinnings),
    lifetimeCashWinnings: numOrZero(bank.lifetimeCashWinnings),
    cashGameNet: numOrZero(bank.cashGameNet),
    transactions: bank.transactions.map(normalizeBankTransaction).filter(Boolean),
  };
}

function describeBankTransaction(tx) {
  const t = normalizeBankTransaction(tx) || { type: 'unknown', amount: 0 };
  let desc;
  if (typeof t.description === 'string' && t.description.length > 0) {
    desc = t.description;
  } else if (t.type === 'bank_transfer_out') {
    desc = 'Sent to ' + (t.targetName || 'player') + (t.note ? ' · ' + t.note : '');
  } else if (t.type === 'bank_transfer_in') {
    desc = 'Received from ' + (t.senderName || 'player') + (t.note ? ' · ' + t.note : '');
  } else {
    const label = [t.tableName || t.tournamentName, String(t.type || 'Transaction').replace(/_/g, ' ')].filter(Boolean).join(' · ');
    desc = label || 'Transaction';
  }
  const amountText = formatSignedAmount(t.amount);
  return {
    description: cleanInline(desc),
    amountText,
    amount: Number(t.amount) || 0,
    direction: Number(t.amount) > 0 ? 'up' : (Number(t.amount) < 0 ? 'down' : 'flat'),
    type: t.type,
    createdAt: t.createdAt || null,
    status: t.status || null,
  };
}

function formatBankTxLine(tx, width = null) {
  const d = describeBankTransaction(tx);
  const s = d.description + '  ' + d.amountText;
  if (Number.isInteger(width) && width > 0 && s.length > width) return s.slice(0, Math.max(0, width - 1)) + '…';
  return s;
}

function pokerTargetKeyForNetworkId(networkId) {
  if (typeof networkId !== 'string' || !networkId.trim()) return null;
  const slug = networkId.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 100) || 'unknown';
  return 'human:' + slug;
}

function makeTransferRequestId() {

  return 'ttytr_' + crypto.randomBytes(12).toString('hex');
}

function parseTransferAmount(amount) {
  if (typeof amount === 'string' && /^\d+$/.test(amount.trim())) return Number(amount.trim());
  return amount;
}

function buildTransferBody(input = {}, defaultRequestId = null) {
  const i = isPlainObj(input) ? input : {};
  const tk = String(i.targetKey || '').trim();
  if (!PROFILE_KEY_RE.test(tk)) {
    return { ok: false, error: 'invalid_target_key', message: 'targetKey must be a profile key like human:<networkId>.', local: true, status: 0 };
  }
  if (!tk.startsWith('human:')) {
    return { ok: false, error: 'transfer_humans_only', message: 'Only human accounts can receive transfers.', local: true, status: 0 };
  }
  const val = parseTransferAmount(i.amount);
  if (!Number.isSafeInteger(val) || val < 1) {
    return { ok: false, error: 'bank_amount_required', message: 'Transfer amount must be a whole number of chips >= 1.', local: true, status: 0 };
  }
  if (val > MAX_TRANSFER_AMOUNT) {
    return { ok: false, error: 'transfer_amount_too_large', message: 'Maximum transfer amount is ' + MAX_TRANSFER_AMOUNT + ' chips.', maximum: MAX_TRANSFER_AMOUNT, local: true, status: 0 };
  }
  const requestId = i.requestId || defaultRequestId || makeTransferRequestId();
  if (typeof requestId !== 'string' || !TRANSFER_REQUEST_ID_RE.test(requestId)) {
    return { ok: false, error: 'invalid_request_id', message: 'requestId must match /^[a-zA-Z0-9_-]{8,120}$/.', local: true, status: 0 };
  }
  const body = { targetKey: tk, amount: val, requestId };
  if (i.note !== undefined && i.note !== null) {
    const note = cleanInline(String(i.note)).slice(0, 160);
    if (note) body.note = note;
  }
  return { ok: true, body };
}

function parseTransferResult(j, httpStatus = 0) {
  const o = isPlainObj(j) ? j : {};
  const status = Number(httpStatus) || 0;
  const ok = status >= 200 && status < 300 && o.ok !== false && !o.error;
  const unlockAtRaw = o.unlockAt !== undefined ? o.unlockAt : (o.transferEligibility && o.transferEligibility.unlockAt);
  return {
    ok,
    status,
    error: ok ? null : (o.error || ('http_' + status)),
    message: typeof o.message === 'string' && o.message ? o.message : (o.error ? String(o.error) : (ok ? null : 'Transfer failed')),
    balance: numOrNull(o.balance),
    completed: o.completed === true,
    pending: o.pending === true,
    duplicate: o.duplicate === true,
    transferId: o.transferId ? String(o.transferId) : null,
    transaction: o.transaction ? normalizeBankTransaction(o.transaction) : null,
    recipient: o.recipient || null,
    unlockAt: numOrNull(unlockAtRaw),
    unlockAtIso: toIsoOrNull(unlockAtRaw),
    required: numOrNull(o.required),
    maximum: numOrNull(o.maximum),
    raw: j || null,
  };
}

function parseInventoryState(json) {
  if (!isPlainObj(json) || !Array.isArray(json.items)) return null;
  const items = json.items
    .filter(it => isPlainObj(it) && it.id !== undefined && it.id !== null)
    .map(it => ({
      ...it,
      id: String(it.id),
      name: String(it.name !== undefined && it.name !== null ? it.name : it.id),
      type: it.type === undefined || it.type === null ? '' : String(it.type),
      price: it.price === undefined || it.price === null || it.price === '' ? 0 : numOrZero(it.price),
      available: Boolean(it.available),
      access: it.access === undefined || it.access === null ? null : String(it.access),
      original: Boolean(it.original),
    }));
  return {
    ...json,
    schemaVersion: json.schemaVersion === undefined ? null : json.schemaVersion,
    items,
    equipment: isPlainObj(json.equipment) ? json.equipment : {},
    favorites: Array.isArray(json.favorites) ? json.favorites.slice() : [],
    bank: numOrNull(json.bank),
  };
}

function selectCheapestCosmeticPurchase(inventoryOrItems, opts = {}) {
  const items = Array.isArray(inventoryOrItems)
    ? inventoryOrItems
    : (isPlainObj(inventoryOrItems) && Array.isArray(inventoryOrItems.items) ? inventoryOrItems.items : []);
  const rawEx = opts.excludeIds;
  const excl = new Set(Array.isArray(rawEx) ? rawEx.map(String) : (rawEx !== undefined && rawEx !== null ? [String(rawEx)] : []));
  const candidates = items.filter(it => (
    isPlainObj(it)
    && it.id !== undefined && it.id !== null && it.id !== ''
    && !excl.has(String(it.id))
    && !it.original
    && Number.isSafeInteger(Number(it.price)) && Number(it.price) > 0
    && it.access !== 'owned'
    && it.access !== 'subscription'
    && it.available !== true
    && it.premium !== true
    && (!it.access || it.access === 'locked')
  ));
  candidates.sort((a, b) => {
    const d = Number(a.price) - Number(b.price);
    if (d !== 0) return d;
    return String(a.id) < String(b.id) ? -1 : (String(a.id) > String(b.id) ? 1 : 0);
  });
  if (!candidates.length) {
    return { ok: false, error: 'no_purchasable_cosmetic', reason: 'No unowned positive-price non-subscription cosmetic items available.', postsSent: 0 };
  }
  return { ok: true, item: candidates[0], candidateCount: candidates.length, postsSent: 0 };
}

function buildPurchaseBody(input, maybePrice = null) {
  const src = isPlainObj(input) ? input : { id: input, price: maybePrice };
  const id = src.id === undefined || src.id === null ? '' : String(src.id).trim();
  const price = parseTransferAmount(src.price);
  if (!id || id.length > 200) {
    return { ok: false, error: 'invalid_purchase_id', message: 'Item id is required (max 200 chars).', local: true, status: 0 };
  }
  if (!Number.isSafeInteger(price) || price < 1) {
    return { ok: false, error: 'invalid_purchase_price', message: 'Purchase price must be a positive whole number of chips (free items cannot be bought via /purchase).', local: true, status: 0 };
  }
  return { ok: true, body: { id, price } };
}

function parseLoginReward(json, httpStatus = 0) {
  const o = isPlainObj(json) ? json : {};
  const status = Number(httpStatus) || 0;
  const ok = status >= 200 && status < 300 && typeof o.error !== 'string';
  return {
    ok,
    status,
    active: Boolean(o.active),
    fresh: o.fresh === true,
    celebrate: o.celebrate === true,
    presentationPending: o.presentationPending === true,
    entry: isPlainObj(o.entry) ? { ...o.entry, amount: numOrZero(o.entry.amount), day: numOrNull(o.entry.day), date: o.entry.date ? String(o.entry.date) : null } : null,
    tomorrow: numOrNull(o.tomorrow),
    next: o.next === undefined ? null : o.next,
    history: Array.isArray(o.history) ? o.history.slice() : [],
    error: ok ? null : (o.error || 'reward_unavailable'),
    message: ok ? null : (typeof o.message === 'string' ? o.message : (o.error ? String(o.error) : 'Reward unavailable.')),
    raw: jOrNull(json),
  };
}

function jOrNull(v) { return isPlainObj(v) ? v : null; }

class BankClient extends EventEmitter {
  constructor({
    baseUrl = STAGING_ORIGIN,
    cookieFile = null,
    core = null,
    transport = null,
    session = null,
    requestTimeoutMs = 15000,
    onRequestLog = null,
    allowLive = false,
  } = {}) {
    super();
    const origin = new URL(baseUrl || STAGING_ORIGIN).origin;
    const originUrl = new URL(origin);
    const isLoopbackOrigin = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(originUrl.hostname);
    const liveAllowed = originUrl.protocol === 'https:' && allowLive === true;
    if (origin !== STAGING_ORIGIN && !isLoopbackOrigin && !liveAllowed) {
      throw new Error(`BankClient origin policy: ${origin} not allowed (staging, loopback, or https + allowLive:true)`);
    }
    this.baseUrl = origin;
    this.allowLive = liveAllowed;
    this.ownsCore = false;
    this._closed = false;
    this.requestTimeoutMs = requestTimeoutMs;

    if (core) {
      this.core = core;
      this.transport = transport || core.transport;
      this.session = session || core.session || null;
      this.jar = core.jar || (this.transport && this.transport.jar) || null;
    } else if (transport) {
      this.core = null;
      this.transport = transport;
      this.session = session || null;
      this.jar = transport.jar || null;
    } else {
      if (!cookieFile) throw new Error('BankClient requires cookieFile (0600 jar) or shared core/transport');
      this.core = new ClientCore({
        baseUrl: STAGING_ORIGIN,
        cookieFile,
        allowHosts: [originUrl.hostname],
        allowPorts: [Number(originUrl.port) || (originUrl.protocol === 'https:' ? 443 : 80)],
        allowLive: this.allowLive,
        timeoutMs: requestTimeoutMs,
        onRequestLog,
      });
      this.ownsCore = true;
      this.transport = this.core.transport;
      this.session = this.core.session;
      this.jar = this.core.jar;
    }

    if (this.transport && this.transport.baseUrl) {
      const tOrigin = new URL(this.transport.baseUrl).origin;
      const tLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(new URL(tOrigin).hostname);
      if (tOrigin !== this.baseUrl && !tLoopback && !this.allowLive) {
        throw new Error(`BankClient transport guard: transport baseUrl ${tOrigin} != client origin ${this.baseUrl}`);
      }
    }

    this.store = {
      bank: null,
      bankBalance: null,
      inventory: null,
      lastBankFetchAtIso: null,
      lastInventoryFetchAtIso: null,
    };
    this.stats = {
      bankFetches: 0,
      inventoryFetches: 0,
      transferPosts: 0,
      purchasePosts: 0,
      rewardPosts: 0,
      profilePosts: 0,
    };
  }

  get loginCount() {
    return (this.transport && this.transport.stats && this.transport.stats.loginCount) || 0;
  }

  _checkOpen() {
    if (this._closed) return { ok: false, status: 0, error: 'client_closed', message: 'BankClient is closed.', local: true };
    return null;
  }

  async restore(opts = {}) {
    if (this.session && typeof this.session.restore === 'function') {
      const r = await this.session.restore(opts);
      if (r && r.account) this.store.account = r.account;
      return r;
    }
    try {
      const res = await this.transport.get('/api/369tables/session', { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
      const j = res.json();
      if (res.status === 200 && j && j.ok !== false) {
        const acct = j.account || null;
        this.store.account = acct;
        return { ok: true, account: acct, httpStatus: res.status };
      }
      return { ok: false, status: res.status, httpStatus: res.status, error: (j && j.error) || 'session_failed' };
    } catch (e) {
      return { ok: false, status: 0, httpStatus: 0, error: 'network_error', message: String((e && e.message) || e) };
    }
  }

  async getBank(opts = {}) {
    const closed = this._checkOpen();
    if (closed) return closed;
    this.stats.bankFetches += 1;
    let res;
    try {
      res = await this.transport.get('/api/poker/bank', { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    } catch (e) {
      return { ok: false, status: 0, error: 'network_error', message: String((e && e.message) || e), loginCount: this.loginCount };
    }
    const j = typeof res.json === 'function' ? res.json() : null;
    if (res.status !== 200 || !j || !j.ok || !j.bank) {
      return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), message: (j && (j.message || j.error)) || null, raw: j || null, loginCount: this.loginCount };
    }
    const bank = normalizeBankFull(j.bank);
    if (!bank) {
      return { ok: false, status: res.status, error: 'unexpected_bank_shape', rawBankKeys: isPlainObj(j.bank) ? Object.keys(j.bank) : null, loginCount: this.loginCount };
    }
    this.store.bank = bank;
    this.store.bankBalance = bank.balance;
    this.store.lastBankFetchAtIso = new Date().toISOString();
    const out = { ok: true, status: res.status, bank, balance: bank.balance, currency: bank.currency, transactions: bank.transactions, loginCount: this.loginCount };
    this.emit('bank', out);
    return out;
  }

  async listTransactions(opts = {}) {
    const useCache = opts.refresh === false && this.store.bank;
    let bank = useCache ? this.store.bank : null;
    if (!bank) {
      const gb = await this.getBank(opts);
      if (!gb.ok) return { ok: false, status: gb.status, error: gb.error, message: gb.message || null, transactions: [], count: 0 };
      bank = gb.bank;
    }
    const all = bank.transactions.slice();
    const limit = Number.isInteger(opts.limit) && opts.limit >= 0 ? opts.limit : all.length;
    const txs = all.slice(0, limit);
    return {
      ok: true,
      status: 200,
      endpoint: '/api/poker/bank',
      currency: bank.currency,
      balance: bank.balance,
      transactions: txs,
      totalAvailable: all.length,
      count: txs.length,
    };
  }

  async listRecipients(opts = {}) {
    const closed = this._checkOpen();
    if (closed) return closed;
    let selfNid = (this.store.account && this.store.account.networkId) || null;
    if (!selfNid && opts.excludeSelf !== false) {
      try {
        const sres = await this.transport.get('/api/369tables/session', { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
        const sj = sres.json();
        if (sres.status === 200 && sj && sj.account) { selfNid = sj.account.networkId || null; this.store.account = sj.account; }
      } catch (_) {}
    }
    let res;
    try {
      res = await this.transport.get('/api/369tables/social/people', { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    } catch (e) {
      return { ok: false, status: 0, error: 'network_error', message: String((e && e.message) || e), people: [] };
    }
    const j = res.json();
    if (res.status !== 200 || !j || !Array.isArray(j.people)) {
      return { ok: false, status: res.status, error: (j && j.error) || 'people_unavailable', message: (j && j.error) || 'People unavailable.', people: [] };
    }
    const people = j.people
      .filter(p => isPlainObj(p) && p.networkId)
      .filter(p => !(opts.excludeSelf !== false && selfNid && p.networkId === selfNid))
      .map(p => ({
        networkId: String(p.networkId),
        username: p.username || '',
        name: p.name || p.username || '',
        admin: Boolean(p.admin),
        targetKey: pokerTargetKeyForNetworkId(p.networkId),
      }));
    return { ok: true, status: 200, selfNetworkId: selfNid, people };
  }

  async getTransferEligibility(targetKey, opts = {}) {
    const closed = this._checkOpen();
    if (closed) return closed;
    const tk = String(targetKey || '').trim();
    if (!PROFILE_KEY_RE.test(tk)) {
      return { ok: false, local: true, status: 0, error: 'invalid_target_key', message: 'Invalid profile targetKey.', postsSent: 0 };
    }
    this.stats.profilePosts += 1;
    let res;
    try {
      res = await this.transport.post('/api/poker/profile', { targetKey: tk }, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    } catch (e) {
      return { ok: false, status: 0, error: 'network_error', message: String((e && e.message) || e), postsSent: 1 };
    }
    const j = res.json();
    if (res.status !== 200 || !j || !j.ok || !isPlainObj(j.profile)) {
      return { ok: false, status: res.status, error: (j && j.error) || 'profile_failed', message: (j && (j.message || j.error)) || 'Profile lookup failed.', postsSent: 1, raw: j || null };
    }
    const p = j.profile;
    const te = isPlainObj(p.transferEligibility)
      ? { ...p.transferEligibility, unlockAtIso: toIsoOrNull(p.transferEligibility.unlockAt) }
      : null;
    return {
      ok: true,
      status: res.status,
      profile: p,
      targetKey: p.key || tk,
      name: p.name ? String(p.name) : null,
      canReceiveFunds: p.canReceiveFunds === true,
      transferEligibility: te,
      postsSent: 1,
    };
  }

  async previewTransfer(input = {}, opts = {}) {
    const built = buildTransferBody(input, opts.requestId || null);
    if (!built.ok) return { ...built, postsSent: 0, transferPostsSent: 0 };
    const gb = await this.getBank(opts);
    if (!gb.ok) return { ok: false, status: gb.status, error: gb.error, message: gb.message || null, postsSent: 0, transferPostsSent: 0 };
    const elig = await this.getTransferEligibility(built.body.targetKey, opts);
    return {
      ok: true,
      targetKey: built.body.targetKey,
      recipientName: elig.ok ? elig.name : null,
      amount: built.body.amount,
      requestId: built.body.requestId,
      note: built.body.note || null,
      body: built.body,
      balance: gb.balance,
      currency: gb.currency,
      balanceAfter: gb.balance - built.body.amount,
      sufficientBalance: gb.balance >= built.body.amount,
      canReceiveFunds: elig.ok ? elig.canReceiveFunds : null,
      eligibilityChecked: elig.ok,
      eligibilityBlocked: elig.ok && elig.transferEligibility ? elig.transferEligibility.blocked === true : false,
      transferEligibility: elig.ok ? elig.transferEligibility : null,
      eligibilityError: elig.ok ? null : elig.error,
      transferPostsSent: 0,
    };
  }

  async transfer(input = {}, opts = {}) {
    const closed = this._checkOpen();
    if (closed) return { ...closed, postsSent: 0 };
    const built = buildTransferBody(input, opts.requestId || null);
    if (!built.ok) return { ...built, postsSent: 0 };
    this.stats.transferPosts += 1;
    let res;
    try {
      res = await this.transport.post('/api/poker/bank/transfer', built.body, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    } catch (e) {
      return {
        ok: false, status: 0, error: 'network_error_after_transfer_post', message: String((e && e.message) || e),
        requestId: built.body.requestId, bodySent: built.body, postsSent: 1, retryableWithSameRequestId: true, raw: null,
      };
    }
    const j = res.json();
    const parsed = parseTransferResult(j, res.status);
    let freshGb = null;
    if (parsed.ok) {
      try { freshGb = await this.getBank(opts); } catch (_) {}
    }
    return {
      ...parsed,
      balance: (freshGb && freshGb.ok) ? freshGb.balance : parsed.balance,
      requestId: built.body.requestId,
      bodySent: built.body,
      postsSent: 1,
      retryableWithSameRequestId: false,
      freshBank: freshGb,
      loginCount: this.loginCount,
    };
  }

  async getInventory(opts = {}) {
    const closed = this._checkOpen();
    if (closed) return closed;
    this.stats.inventoryFetches += 1;
    let res;
    try {
      res = await this.transport.get('/api/369tables/inventory', { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    } catch (e) {
      return { ok: false, status: 0, error: 'network_error', message: String((e && e.message) || e) };
    }
    const j = res.json();
    const inv = res.status === 200 ? parseInventoryState(j) : null;
    if (!inv) {
      return { ok: false, status: res.status, error: (j && j.error) || (res.status === 200 ? 'unexpected_inventory_shape' : ('http_' + res.status)), message: (j && (j.message || j.error)) || 'Inventory unavailable.', raw: j || null };
    }
    this.store.inventory = inv;
    this.store.lastInventoryFetchAtIso = new Date().toISOString();
    return { ok: true, status: res.status, inventory: inv, items: inv.items, bank: inv.bank, equipment: inv.equipment };
  }

  async purchaseInventoryItem(input, opts = {}) {
    const closed = this._checkOpen();
    if (closed) return { ...closed, purchased: false, postsSent: 0 };
    const built = buildPurchaseBody(input, opts.price !== undefined ? opts.price : null);
    if (!built.ok) return { ...built, purchased: false, postsSent: 0 };

    let preInv = null;
    if (opts.preloadedInventory && isPlainObj(opts.preloadedInventory) && Array.isArray(opts.preloadedInventory.items)) {
      preInv = opts.preloadedInventory;
    } else {
      const gi = await this.getInventory(opts);
      if (!gi.ok) return { ok: false, status: gi.status, error: gi.error, message: gi.message || null, purchased: false, postsSent: 0 };
      preInv = gi.inventory;
    }

    const preItem = preInv.items.find(it => it.id === built.body.id);
    if (!preItem) {
      return { ok: false, local: true, status: 0, error: 'item_not_in_inventory_catalog', message: 'Item not found in current inventory catalog.', purchased: false, postsSent: 0 };
    }
    if (preItem.access === 'owned' || preItem.available === true) {
      return {
        ok: true, alreadyOwned: true, purchased: false, item: preItem,
        previousBalance: preInv.bank, balance: preInv.bank, balanceDelta: 0,
        inventory: preInv, postsSent: 0, message: 'Item already owned; no purchase POST sent.',
      };
    }
    if (opts.strictPrice !== false && preItem.price !== built.body.price) {
      return {
        ok: false, local: true, status: 0, error: 'price_changed_refresh_shop',
        message: `Catalog price (${preItem.price}) differs from requested price (${built.body.price}); refresh shop before buying.`,
        expectedPrice: preItem.price, purchased: false, postsSent: 0, balance: preInv.bank,
      };
    }

    this.stats.purchasePosts += 1;
    let res;
    try {
      res = await this.transport.post('/api/369tables/inventory/purchase', built.body, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    } catch (e) {
      return {
        ok: false, status: 0, error: 'network_error_after_purchase_post', message: String((e && e.message) || e),
        postsSent: 1, purchased: null, ambiguous: true, item: preItem, previousBalance: preInv.bank, balance: preInv.bank,
        note: 'Ambiguous POST outcome; re-GET inventory and check owned status before any explicit retry.',
      };
    }
    const j = res.json();
    if (res.status !== 200 || !j || j.error) {
      return {
        ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status),
        message: (j && (j.message || j.error)) || 'Purchase failed.',
        postsSent: 1, purchased: false, item: preItem, previousBalance: preInv.bank, balance: preInv.bank,
        raw: j || null,
      };
    }
    const postInv = parseInventoryState(j);
    if (!postInv) {
      return { ok: false, status: res.status, error: 'unexpected_inventory_shape', message: 'Purchase returned 200 but response was not an inventory state.', postsSent: 1, purchased: null, previousBalance: preInv.bank };
    }
    const postItem = postInv.items.find(it => it.id === built.body.id) || null;
    const purchased = Boolean(postItem && postItem.access === 'owned');
    this.store.inventory = postInv;
    this.store.lastInventoryFetchAtIso = new Date().toISOString();
    let freshGb = null;
    try { freshGb = await this.getBank(opts); } catch (_) {}
    const balanceAfter = (freshGb && freshGb.ok) ? freshGb.balance : postInv.bank;
    return {
      ok: true,
      alreadyOwned: false,
      purchased,
      item: postItem || preItem,
      previousItem: preItem,
      price: built.body.price,
      previousBalance: preInv.bank,
      balance: balanceAfter,
      balanceDelta: (balanceAfter !== null && preInv.bank !== null) ? balanceAfter - preInv.bank : null,
      expectedBalanceDelta: -built.body.price,
      inventory: postInv,
      freshBank: freshGb,
      postsSent: 1,
    };
  }

  async buyCheapestCosmetic(opts = {}) {
    const gi = await this.getInventory(opts);
    if (!gi.ok) return { ok: false, status: gi.status, error: gi.error, message: gi.message || null, purchased: false, postsSent: 0 };
    const sel = selectCheapestCosmeticPurchase(gi.inventory, { excludeIds: opts.excludeIds });
    if (!sel.ok) return { ...sel, purchased: false, previousBalance: gi.bank, balance: gi.bank };
    const r = await this.purchaseInventoryItem(sel.item, { ...opts, preloadedInventory: gi.inventory });
    return { ...r, selectedItem: { id: sel.item.id, name: sel.item.name, type: sel.item.type, price: sel.item.price } };
  }

  async claimLoginReward({ present = false, timeoutMs } = {}) {
    const closed = this._checkOpen();
    if (closed) return closed;
    this.stats.rewardPosts += 1;
    let res;
    try {
      res = await this.transport.post('/api/369tables/login-rewards', { present: Boolean(present) }, { unbound: true, timeoutMs: timeoutMs || this.requestTimeoutMs });
    } catch (e) {
      return { ok: false, status: 0, error: 'network_error_after_reward_post', message: String((e && e.message) || e), postsSent: 1, retryable: false };
    }
    const j = res.json();
    const parsed = parseLoginReward(j, res.status);
    let freshGb = null;
    if (parsed.ok) {
      try { freshGb = await this.getBank({ timeoutMs }); } catch (_) {}
    }
    return { ...parsed, postsSent: 1, balance: this.store.bankBalance, freshBank: freshGb };
  }

  async checkLoginReward(opts = {}) {
    return this.claimLoginReward({ present: false, timeoutMs: opts.timeoutMs });
  }

  async close() {
    this._closed = true;

  }
}

module.exports = {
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
};
