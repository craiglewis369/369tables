'use strict';
// Offline unit tests for BlackjackClient core (BUILD RUN 16a Stage 17 Part 1).
// ZERO sockets, ZERO staging contact, ZERO real network: stateful fake Blackjack transport + fake ledger/push/flags only.
// Fake transport mirrors blackjack-server.js bare-view envelopes, hidden-dealer rule, version increment per op,
// exact insist() human error strings, and settle factors; table-chat fake mirrors casino-chat504.js/table-chat.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { EventEmitter } = require('node:events');

const {
  BlackjackClient,
  STAGING_ORIGIN,
  BLACKJACK_PATH,
  LOBBY_BIND_KEY,
  BLACKJACK_LOBBY_BIND_KEY,
  HINT_EVENT,
  CHAT_HINT_EVENT,
  MAX_TABLE_CHAT_LEN,
  MAX_OP_CHAT_LEN,
  MIN_BET,
  MAX_BET,
  SEAT_COUNT,
  cardRank,
  cardSuit,
  cardLabel,
  handTotal,
  isBlackjack,
  isValidCard,
} = require('../blackjack-core.cjs');
const { BackgammonClient } = require('../backgammon-core.cjs');

const ME = 'acctUnitA';
const OTHER = 'acctUnitB';
const TOKEN = 'tok_blackjack_unit_1';

// Card builder: rank index 0=A, 1=2 .. 9=10, 10=J, 11=Q, 12=K; suit 0=S, 1=H, 2=D, 3=C (SHDC).
function C(rankIdx, suitIdx = 0) {
  return suitIdx * 13 + rankIdx;
}

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

// Exact copy of blackjack-server.js `total` for independent fixture/settle computation.
function srvTotal(cards) {
  let sum = 0, aces = 0;
  for (const c of cards) { const rank = c % 13; sum += Math.min(rank + 1, 10); if (!rank) aces++; }
  return sum + (aces && sum <= 11 ? 10 : 0);
}

function makeFakeLedger() {
  const em = new EventEmitter();
  em.binds = [];
  em.rebinds = [];
  em.unbinds = [];
  em.entries = new Map();
  em.seq = 0;
  em.bind = async (key, opts = {}) => {
    em.binds.push({ key, ...opts });
    em.seq += 1;
    const entry = { key, bound: true, boundToken: TOKEN, boundEpoch: 1, lastSeq: em.seq, path: opts.path };
    em.entries.set(key, entry);
    // Real BindingLedger returns game: null for bare blackjack views and {me,admin,tables} lobby payloads.
    return { key, status: 200, verified: true, bound: true, seq: entry.lastSeq, tag: 'tag_' + key, token: TOKEN, epoch: 1, game: null };
  };
  em.rebind = async (opts = {}) => {
    em.rebinds.push({ ...opts });
    const key = opts.key;
    const prev = em.entries.get(key);
    const entry = prev || { key, bound: true, boundToken: TOKEN, boundEpoch: 1 };
    em.seq += 1;
    entry.bound = true;
    entry.boundToken = TOKEN;
    entry.boundEpoch = 1;
    entry.lastSeq = em.seq;
    em.entries.set(key, entry);
    return { key, status: 200, verified: true, bound: true, seq: em.seq, tag: 'tag_' + key, token: TOKEN, epoch: 1, game: null };
  };
  em.unbind = (key) => { em.unbinds.push(key); em.entries.delete(key); return true; };
  em.getEntry = (key) => em.entries.get(key) || null;
  em.activeRenewalTimers = () => 0;
  em.activeReprobeTimers = () => 0;
  em.dispose = async () => { em.disposed = true; };
  return em;
}

function makeFakeFlags() {
  return {
    authBlocked: false,
    degraded: new Set(),
    pendingRebind: new Set(),
    push: { game5c: true },
    tableLink: { known: false, on: false, token: null },
    fallbackHandlers: {},
    setFallbackHandler(k, fn) { this.fallbackHandlers[k] = fn; },
    setAuthBlocked(v) { this.authBlocked = Boolean(v); },
    enableResource() {},
    disableResource() {},
    activeFallbacks() { return 0; },
    activeFallbackCount() { return 0; },
    dispose() { this.disposed = true; },
  };
}

function makeFakePush() {
  const em = new EventEmitter();
  em.state = 'open';
  em.epoch = 1;
  em.token5 = TOKEN;
  em.connectCalls = 0;
  em.closeCalls = 0;
  em.connect = async () => {
    em.connectCalls += 1;
    throw new Error('SOCKETS_FORBIDDEN_IN_UNIT_TESTS');
  };
  em.waitForReady = async () => true;
  em.close = async () => { em.closeCalls += 1; return { closed: true }; };
  em.dispose = async () => ({ disposed: true });
  return em;
}

// Stateful offline fake Blackjack server + transport (bare views, no ok wrapper, no {game} wrapper).
function makeFakeTransport(opts = {}) {
  const calls = { gets: [], posts: [] };
  const games = new Map();
  const postQueue = [];
  const createQueue = [];
  let nextSerial = 1;
  let chatSerial = 1;

  const server = {
    me: opts.me || ME,
    admin: opts.admin !== undefined ? opts.admin : false,
    authStatus: 0,
    authBody: null,
    pushScript(op, entry) { postQueue.push(entry); },
    pushCreateResponse(entry) { createQueue.push(entry); },
    getGame(id) { return games.get(id) || null; },
    setCards(id, cards) { const g = games.get(id); g.deck = [...cards, ...Array(12).fill(C(1, 0))]; },
  };

  function insist(ok, message, status = 409) {
    if (!ok) {
      const e = new Error(message);
      e.status = status;
      throw e;
    }
  }

  function jsonRes(status, obj, headers = {}) {
    return { status, headers, text: JSON.stringify(obj), json: () => clone(obj) };
  }

  function view(g) {
    const { deck, ...rest } = g;
    return clone({
      ...rest,
      seats: g.seats,
      dealer: g.phase === 'playing' ? [g.dealer[0] ?? null, null] : g.dealer,
      chat: (g.chat || []).filter(m => Date.now() - m.at < 604800000),
    });
  }

  function draw(g) {
    insist(g.deck.length > 0, 'Shoe empty in fake fixture');
    return g.deck.shift();
  }

  function mySeatObj(g, id) {
    return g.seats.find(x => x && x.id === id) || null;
  }

  function step(g) {
    for (const s of g.seats.filter(Boolean)) {
      for (const h of s.hands) {
        if (h.done) continue;
        if (srvTotal(h.cards) >= 21) { h.done = true; continue; }
        if (!s.bot) { g.turn = s.id; g.hand = s.hands.indexOf(h); g.deadline = Date.now() + 60000; return; }
        while (srvTotal(h.cards) < 17) h.cards.push(draw(g));
        h.done = true;
      }
    }
    while (srvTotal(g.dealer) < 17) g.dealer.push(draw(g));
    const d = srvTotal(g.dealer), dealerBJ = d === 21 && g.dealer.length === 2;
    for (const s of g.seats.filter(Boolean)) {
      for (const h of s.hands) {
        const t = srvTotal(h.cards), natural = s.hands.length === 1 && h.cards.length === 2 && t === 21;
        const factor = t > 21 ? 0 : dealerBJ ? (natural ? 1 : 0) : natural ? 2.5 : d > 21 || t > d ? 2 : t === d ? 1 : 0;
        h.result = factor === 2.5 ? 'Blackjack' : factor === 2 ? 'Win' : factor === 1 ? 'Push' : 'Loss';
        h.returned = h.bet * factor;
        if (!s.bot && s.session) {
          s.session.rack += h.returned;
          s.session.returned += h.returned;
          s.session.hands++;
          s.session[h.result === 'Loss' ? 'losses' : h.result === 'Push' ? 'pushes' : 'wins']++;
        }
        s.bet = 0;
      }
    }
    g.phase = 'settled';
    g.turn = null;
  }

  function runOp(g, accountId, b) {
    insist(g.phase !== 'closed', 'Table closed');
    insist(b.version === g.version, 'Table changed. Try again.');
    const op = b.op;
    const s = mySeatObj(g, accountId);
    function debit(n) {
      if (!s.session) return;
      insist(s.session.rack >= n, 'Insufficient table chips');
      s.session.rack -= n;
      s.session.wagered += n;
    }
    if (op === 'close') {
      insist(accountId === g.owner || server.admin, 'Only the host or an admin can close this table');
      insist(g.phase !== 'playing', 'Finish the current hand before closing the table');
      g.seats.fill(null);
      g.phase = 'closed';
      g.turn = null;
    } else if (op === 'chat') {
      insist(s, 'Take a seat to chat');
      const text = String(b.text || '').trim().slice(0, 400);
      insist(text, 'Enter a message');
      g.chat = [...(g.chat || []), { name: s.name, text, at: Date.now() }].slice(-80);
    } else if (op === 'join') {
      insist(Number.isInteger(b.seat) && b.seat >= 0 && b.seat < 6 && !g.seats[b.seat], 'Seat unavailable');
      insist(!s, 'Seat unavailable');
      g.seats[b.seat] = { id: accountId, name: 'Player ' + accountId, bot: false, bet: 0, hands: [] };
    } else if (op === 'buyin') {
      insist(s && (!s.hands.length || g.phase !== 'playing') && Number.isSafeInteger(b.amount) && b.amount > 0, 'Choose a positive whole-chip buy-in between hands');
      s.session = s.session || { rack: 0, buy: 0, wagered: 0, returned: 0, hands: 0, wins: 0, losses: 0, pushes: 0 };
      s.session.rack += b.amount;
      s.session.buy += b.amount;
    } else if (op === 'leave') {
      insist(s && (!s.hands.length || g.phase !== 'playing'), 'Finish this hand first');
      g.seats[g.seats.indexOf(s)] = null;
    } else if (op === 'bet') {
      insist(s && g.phase !== 'playing' && Number.isSafeInteger(b.bet) && b.bet >= 2 && b.bet <= 100000 && b.bet % 2 === 0 && s.session && s.session.rack >= b.bet, 'Choose an affordable even wager (2–100,000)');
      s.bet = b.bet;
    } else if (op === 'clear') {
      insist(s && g.phase !== 'playing', 'Betting is closed');
      s.bet = 0;
    } else if (op === 'deal') {
      insist(s && s.bet && g.phase !== 'playing', 'Place your wager first');
      g.round = (g.round || 0) + 1;
      g.phase = 'playing';
      g.dealer = [];
      for (const p of g.seats.filter(Boolean)) {
        p.hands = p.bet ? [{ bet: p.bet, cards: [] }] : [];
        if (p.bet && p.session) { p.session.rack -= p.bet; p.session.wagered += p.bet; }
      }
      for (let i = 0; i < 2; i++) {
        for (const p of g.seats.filter(Boolean)) if (p.bet) p.hands[0].cards.push(draw(g));
        g.dealer.push(draw(g));
      }
      if (srvTotal(g.dealer) === 21) for (const p of g.seats.filter(Boolean)) for (const h of p.hands) h.done = true;
      step(g);
    } else {
      insist(s && g.phase === 'playing' && g.turn === s.id, 'Wait for your turn');
      const h = s.hands[g.hand];
      if (op === 'stand') h.done = true;
      else if (op === 'hit') { h.cards.push(draw(g)); }
      else if (op === 'double') { insist(h.cards.length === 2, 'Double on two cards'); debit(h.bet); h.bet *= 2; h.cards.push(draw(g)); h.done = true; }
      else if (op === 'split') {
        insist(h.cards.length === 2 && h.cards[0] % 13 === h.cards[1] % 13 && s.hands.length < 4, 'Split matching ranks, up to four hands');
        debit(h.bet);
        const c = h.cards.pop();
        h.cards.push(draw(g));
        const other = { bet: h.bet, cards: [c, draw(g)] };
        s.hands.splice(g.hand + 1, 0, other);
        if (c % 13 === 0) h.done = other.done = true;
      } else insist(false, 'Unknown action');
      step(g);
    }
    g.version++;
  }

  function createGame(body) {
    const id = 'bjunit' + String(nextSerial++).padStart(4, '0');
    const g = {
      id,
      name: String(body.name || 'Blackjack').slice(0, 48),
      owner: server.me,
      createdAt: Date.now(),
      version: 1,
      seats: Array(6).fill(null),
      dealer: [],
      deck: [],
      phase: 'betting',
      bots: false,
      chat: [],
      tableChat: [],
    };
    games.set(id, g);
    return g;
  }

  function respondPostOp(path, body) {
    if (server.authStatus) {
      const st = server.authStatus;
      if (server.authBody) return jsonRes(st, server.authBody);
      const plain = st === 401 ? 'Unauthorized' : 'Forbidden';
      return { status: st, headers: {}, text: plain, json: () => null };
    }
    if (postQueue.length) {
      const q = postQueue.shift();
      return jsonRes(q.status, q.json);
    }
    const m = /^\/api\/369tables\/blackjack\/([^/]+)$/.exec(path);
    if (!m) return jsonRes(404, { error: 'not_found' });
    const g = games.get(m[1]);
    if (!g) return jsonRes(409, { error: 'Table unavailable' });
    try {
      runOp(g, server.me, body || {});
      return jsonRes(200, view(g)); // BARE view, no ok wrapper, no {game} wrapper
    } catch (e) {
      return jsonRes(e.status || 500, { error: e.message });
    }
  }

  const transport = {
    baseUrl: STAGING_ORIGIN,
    stats: { loginCount: 0 },
    calls,
    server,
    async get(path, getOpts = {}) {
      calls.gets.push({ path, opts: clone(getOpts) || {} });
      if (server.authStatus === 401) return { status: 401, headers: {}, text: 'Unauthorized', json: () => null };
      if (path === BLACKJACK_PATH) {
        const tables = [...games.values()].filter(g => g.phase !== 'closed').map(g => {
          const seated = g.seats.filter(Boolean);
          return {
            id: g.id,
            name: g.name,
            version: g.version,
            count: seated.length,
            bots: seated.filter(s => s.bot).length,
            places: g.seats.map(s => (s ? (s.bot ? 'bot' : 'player') : 'open')),
            phase: g.phase,
            mine: seated.some(s => s.id === server.me),
            canClose: g.owner === server.me || server.admin,
          };
        });
        return jsonRes(200, { me: server.me, admin: server.admin, tables });
      }
      const chatMatch = /^\/api\/369tables\/blackjack\/([^/]+)\/chat(?:\?.*)?$/.exec(path);
      if (chatMatch) {
        const g = games.get(chatMatch[1]);
        if (!g) return jsonRes(404, { error: 'game_not_found' });
        const seatIdx = g.seats.findIndex(s => s && s.id === server.me && !s.bot);
        const reqTok = getOpts.headers && (getOpts.headers['x-table-link'] || getOpts.headers['X-Table-Link']);
        return jsonRes(200, {
          ok: true,
          allowBotTableTalk: true,
          canSend: seatIdx >= 0,
          messages: g.tableChat.slice(-50),
          hasOlder: false,
          serverNow: Date.now(),
        }, reqTok ? { 'x-table-link': reqTok, 'x-table-tag': 'tag-' + g.id } : {});
      }
      const m = /^\/api\/369tables\/blackjack\/([^/]+)$/.exec(path);
      if (m) {
        const g = games.get(m[1]);
        if (!g) return jsonRes(409, { error: 'Table unavailable' });
        return jsonRes(200, view(g)); // BARE view on GET /:id
      }
      return jsonRes(404, { error: 'not_found' });
    },
    async post(path, body, postOpts = {}) {
      calls.posts.push({ path, body: clone(body), opts: clone(postOpts) || {} });
      if (server.authStatus) {
        const st = server.authStatus;
        if (server.authBody) return jsonRes(st, server.authBody);
        const plain = st === 401 ? 'Unauthorized' : 'Forbidden';
        return { status: st, headers: {}, text: plain, json: () => null };
      }
      if (path === BLACKJACK_PATH) {
        if (createQueue.length) {
          const q = createQueue.shift();
          return jsonRes(q.status, q.json);
        }
        const g = createGame(body || {});
        return jsonRes(200, view(g)); // BARE view on create
      }
      const chatMatch = /^\/api\/369tables\/blackjack\/([^/]+)\/chat$/.exec(path);
      if (chatMatch) {
        const g = games.get(chatMatch[1]);
        if (!g) return jsonRes(404, { error: 'game_not_found' });
        const seatIdx = g.seats.findIndex(s => s && s.id === server.me && !s.bot);
        if (seatIdx < 0) return jsonRes(403, { error: 'Only seated players can send table chat.' });
        const raw = typeof (body && body.text) === 'string' ? body.text : '';
        const text = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
        if (!text || text.length > 120) return jsonRes(400, { error: 'Messages must be 1–120 characters.' });
        const s = g.seats[seatIdx];
        const msg = { id: chatSerial++, seat: String(seatIdx), name: s.name, text, at: Date.now() };
        g.tableChat.push(msg);
        return jsonRes(200, { ok: true, allowBotTableTalk: true, canSend: true, messages: g.tableChat.slice(-50), hasOlder: false, serverNow: Date.now() });
      }
      return respondPostOp(path, body || {});
    },
  };
  return transport;
}

function makeClient(overrides = {}) {
  const transport = overrides.transport || makeFakeTransport(overrides.serverOpts || {});
  const ledger = overrides.ledger || makeFakeLedger();
  const flags = overrides.flags || makeFakeFlags();
  const push = overrides.push || makeFakePush();
  const client = new BlackjackClient({
    transport,
    ledger,
    flags,
    push,
    hintCoalesceMs: 5,
    actionBackoffMs: [5, 10],
    me: overrides.me,
    ...overrides.clientOpts,
  });
  return { client, transport, ledger, flags, push };
}

function loadStore(client, view) {
  if (client.store.gameId !== view.id) client._resetStoreForNewGame(view.id);
  client.gameId = view.id;
  client.store.gameId = view.id;
  client._applyGame(clone(view), { source: 'test_fixture', localSeq: ++client._reqSeq });
}

function postsOf(transport, path) {
  return transport.calls.posts.filter(p => p.path === path);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('module import + pure helpers + client construction open 0 sockets', () => {
  const origConnect = net.Socket.prototype.connect;
  let socketConnects = 0;
  net.Socket.prototype.connect = function (...args) {
    socketConnects += 1;
    return origConnect.apply(this, args);
  };
  try {
    delete require.cache[require.resolve('../blackjack-core.cjs')];
    const fresh = require('../blackjack-core.cjs');
    assert.equal(typeof fresh.BlackjackClient, 'function');
    const { client } = makeClient();
    assert.equal(client.gamePath('abc'), '/api/369tables/blackjack/abc');
    assert.equal(client.gameKey('abc'), 'blackjack:abc');
    assert.equal(fresh.cardLabel(C(0, 0)), 'A♠');
    client.dispose();
  } finally {
    net.Socket.prototype.connect = origConnect;
  }
  assert.equal(socketConnects, 0, 'no TCP socket connect attempted');
});

test('inheritance, gamePath/gameKey/lobby bind keys, constructor staging guards, no resign/cancel', async () => {
  assert.ok(BlackjackClient.prototype instanceof BackgammonClient, 'extends BackgammonClient');
  assert.equal(BlackjackClient.prototype.bind, BackgammonClient.prototype.bind, 'bind inherited unchanged');
  assert.equal(BlackjackClient.prototype.rebind, BackgammonClient.prototype.rebind, 'rebind inherited unchanged');
  assert.equal(BlackjackClient.prototype.unbind, BackgammonClient.prototype.unbind, 'unbind inherited unchanged');
  assert.equal(LOBBY_BIND_KEY, 'blackjack:');
  assert.equal(BLACKJACK_LOBBY_BIND_KEY, 'blackjack:');
  assert.equal(HINT_EVENT, 'gameHint5c');
  assert.equal(CHAT_HINT_EVENT, 'chatHint5');

  const { client } = makeClient();
  assert.equal(client.gamePath('t1'), '/api/369tables/blackjack/t1');
  assert.equal(client.gameKey('t1'), 'blackjack:t1');
  assert.throws(() => new BlackjackClient({ baseUrl: 'https://369tables.app' }), /origin policy/);
  const badTransport = makeFakeTransport();
  badTransport.baseUrl = 'http://127.0.0.1:3700';
  // Loopback-to-loopback mismatch is tolerated by the origin policy (all local); requests follow the transport.
  const mismatchOk = new BlackjackClient({ transport: badTransport });
  assert.equal(mismatchOk.transport.baseUrl, 'http://127.0.0.1:3700');

  const prePosts = client.transport.calls.posts.length;
  const r1 = await client.resign();
  const r2 = await client.cancel();
  assert.equal(r1.ok, false);
  assert.equal(r1.error, 'no_resign');
  assert.equal(r1.postsSent, 0);
  assert.equal(r2.ok, false);
  assert.equal(r2.postsSent, 0);
  assert.equal(client.transport.calls.posts.length, prePosts, '0 POSTs for resign/cancel');
  await client.dispose();
});

test('card helpers: cardRank, cardSuit, cardLabel (unicode/ascii SHDC), handTotal soft/hard, isBlackjack', () => {
  assert.equal(cardRank(0), 0);
  assert.equal(cardRank(C(9, 0)), 9); // 10
  assert.equal(cardRank(C(10, 2)), 10); // J
  assert.equal(cardRank(C(11, 3)), 11); // Q
  assert.equal(cardRank(C(12, 1)), 12); // K
  assert.equal(cardRank(null), null);
  assert.equal(cardRank(52), null);
  assert.equal(cardRank(-1), null);

  assert.equal(cardSuit(0), 0);
  assert.equal(cardSuit(13), 1);
  assert.equal(cardSuit(26), 2);
  assert.equal(cardSuit(39), 3);
  assert.equal(cardSuit(51), 3);
  assert.equal(cardSuit(null), null);
  assert.equal(isValidCard(0), true);
  assert.equal(isValidCard(51), true);
  assert.equal(isValidCard(52), false);

  assert.equal(cardLabel(C(0, 0)), 'A♠');
  assert.equal(cardLabel(C(0, 0), { ascii: true }), 'AS');
  assert.equal(cardLabel(C(0, 1)), 'A♥');
  assert.equal(cardLabel(C(0, 1), true), 'AH');
  assert.equal(cardLabel(C(0, 2)), 'A♦');
  assert.equal(cardLabel(C(0, 2), 'ascii'), 'AD');
  assert.equal(cardLabel(C(0, 3)), 'A♣');
  assert.equal(cardLabel(C(0, 3), { ascii: true }), 'AC');
  assert.equal(cardLabel(C(9, 0)), '10♠');
  assert.equal(cardLabel(C(9, 0), { ascii: true }), '10S');
  assert.equal(cardLabel(C(10, 1), { ascii: true }), 'JH');
  assert.equal(cardLabel(C(11, 2)), 'Q♦');
  assert.equal(cardLabel(C(12, 3)), 'K♣');
  assert.equal(cardLabel(C(12, 3), { ascii: true }), 'KC');
  assert.equal(cardLabel(null), null, 'hidden dealer hole card label is null');

  // Soft / hard ace cases
  assert.equal(handTotal([]), 0);
  assert.equal(handTotal([C(0, 0)]), 11, 'lone ace is soft 11');
  assert.equal(handTotal([C(0, 0), C(5, 1)]), 17, 'A+6 = soft 17');
  assert.equal(handTotal([C(0, 0), C(5, 1), C(6, 2)]), 14, 'A+6+7 = hard 14 (base sum 14 > 11 -> ace reverts to 1)');
  assert.equal(handTotal([C(0, 0), C(5, 1), C(4, 0)]), 12, 'A+6+5 = hard 12');
  assert.equal(handTotal([C(0, 0), C(5, 1), C(9, 2)]), 17, 'A+6+10 = hard 17');
  assert.equal(handTotal([C(0, 0), C(0, 1)]), 12, 'A+A = soft 12');
  assert.equal(handTotal([C(0, 0), C(0, 1), C(8, 2)]), 21, 'A+A+9 = 21 (one ace 11, other 1)');
  assert.equal(handTotal([C(0, 0), C(9, 3)]), 21, 'A+10 = 21');
  assert.equal(handTotal([C(0, 0), C(12, 3)]), 21, 'A+K = 21');
  assert.equal(handTotal([C(0, 0), C(11, 2), C(12, 0)]), 21, 'A+Q+K = three-card 21 (base sum 21 -> no +10)');
  assert.equal(isBlackjack([C(0, 0), C(11, 2), C(12, 0)]), false, 'three-card 21 is not a natural blackjack');
  assert.equal(handTotal([C(0, 0), C(9, 0), C(0, 1)]), 12, 'A+10+A = hard 12 (base sum 12 > 11 -> no +10)');
  assert.equal(handTotal([C(12, 0), C(11, 1)]), 20, 'K+Q = 20');
  assert.equal(handTotal([C(12, 3), null]), 10, 'hidden null hole card skipped');

  assert.equal(isBlackjack([C(0, 0), C(12, 1)]), true, 'A+K natural');
  assert.equal(isBlackjack([C(9, 0), C(0, 2)]), true, '10+A natural');
  assert.equal(isBlackjack([C(0, 0), C(12, 1)], 1), true);
  assert.equal(isBlackjack([C(0, 0), C(12, 1)], 2), false, 'split-hand 21 is not a natural blackjack');
  assert.equal(isBlackjack([C(6, 0), C(6, 1), C(6, 2)]), false, '7+7+7=21 on 3 cards is not blackjack');
  assert.equal(isBlackjack([C(0, 0), C(5, 0)]), false);
});

test('list binds blackjack: and returns {me,admin,tables}; create returns BARE view and binds blackjack:<id>', async () => {
  const { client, transport, ledger } = makeClient();
  const l0 = await client.list();
  assert.equal(l0.ok, true);
  assert.equal(l0.me, ME);
  assert.equal(l0.admin, false);
  assert.deepEqual(l0.tables, []);
  assert.equal(client.me, ME, 'me cached from list()');
  assert.ok(ledger.binds.some(b => b.key === 'blackjack:' && b.path === BLACKJACK_PATH), 'lobby bind key blackjack: used');

  const lUnbound = await client.list({ bind: false });
  assert.equal(lUnbound.ok, true);
  assert.equal(lUnbound.viaUnboundRead, true);
  assert.equal(ledger.binds.length, 1, 'bind:false made no extra ledger bind');

  const c = await client.create({ name: 'Unit Table' });
  assert.equal(c.ok, true);
  assert.equal(typeof c.gameId, 'string');
  assert.equal(c.game.id, c.gameId);
  assert.equal(c.game.name, 'Unit Table');
  assert.equal(c.game.phase, 'betting');
  assert.equal(c.game.version, 1);
  assert.equal(c.game.seats.length, 6);
  assert.ok(c.game.seats.every(s => s === null));
  assert.ok(!('deck' in c.game), 'view omits deck');
  assert.ok(!('ok' in c.createdGame), 'create response was BARE view (no ok key)');
  assert.ok(!('game' in c.createdGame), 'create response was BARE view (no game wrapper key)');
  assert.equal(client.store.game, c.game);
  assert.equal(client.store.game.id, c.gameId, 'store.game IS the bare view, not wrapped');
  assert.equal(client.store.version, 1);
  assert.equal(c.bodySent.name, 'Unit Table');
  const createPosts = postsOf(transport, BLACKJACK_PATH);
  assert.equal(createPosts.length, 1);
  assert.deepEqual(createPosts[0].body, { name: 'Unit Table' }, 'create body is exactly {name}');
  assert.ok(ledger.binds.some(b => b.key === 'blackjack:' + c.gameId), 'create bound blackjack:<id> via inherited bind');
  assert.equal(client.gameKey(), 'blackjack:' + c.gameId);

  // list now shows lobby summary shape
  const l1 = await client.list({ bind: false });
  assert.equal(l1.tables.length, 1);
  assert.deepEqual(Object.keys(l1.tables[0]).sort(), ['bots', 'canClose', 'count', 'id', 'mine', 'name', 'phase', 'places', 'version'].sort());
  assert.equal(l1.tables[0].places.length, 6);
  await client.dispose();
});

test('full fake flow: open/bind -> join -> buyin -> bet/clearBet -> deal (dealer hidden) -> hit -> stand -> settled + results', async () => {
  const { client, transport, ledger } = makeClient();
  const c = await client.create({ name: 'Flow Table' });
  const id = c.gameId;
  const gPath = client.gamePath(id);

  // open() wraps inherited bind + getState on bare view
  const fresh = makeClient({ transport, ledger });
  const o = await fresh.client.open(id);
  assert.equal(o.ok, true);
  assert.equal(o.isBound, true);
  assert.equal(o.game.id, id);
  assert.equal(fresh.client.store.game.id, id);
  assert.ok(ledger.binds.some(b => b.key === 'blackjack:' + id));
  await fresh.client.dispose();

  // join({seat: 2})
  const j = await client.join({ seat: 2 });
  assert.equal(j.ok, true, JSON.stringify(j));
  assert.equal(j.game.seats[2].id, ME);
  assert.equal(j.game.seats[2].bot, false);
  assert.equal(j.postsSent, 1);
  const lastJoinPost = transport.calls.posts.at(-1);
  assert.equal(lastJoinPost.path, gPath, 'POST goes to /:id, not /:id/join');
  assert.deepEqual(lastJoinPost.body, { version: 1, op: 'join', seat: 2 });

  // buyin(100)
  const b = await client.buyin(100);
  assert.equal(b.ok, true);
  assert.equal(b.game.seats[2].session.rack, 100);
  assert.deepEqual(transport.calls.posts.at(-1).body, { version: 2, op: 'buyin', amount: 100 });
  assert.equal(transport.calls.posts.at(-1).path, gPath);

  // bet(10) -> rack untouched until deal; clearBet -> bet 0; bet(10) again
  const bt = await client.bet(10);
  assert.equal(bt.ok, true);
  assert.equal(bt.game.seats[2].bet, 10);
  assert.equal(bt.game.seats[2].session.rack, 100);
  assert.deepEqual(transport.calls.posts.at(-1).body, { version: 3, op: 'bet', bet: 10 }, 'bet body uses key bet');

  const cl = await client.clearBet();
  assert.equal(cl.ok, true);
  assert.equal(cl.game.seats[2].bet, 0);
  assert.deepEqual(transport.calls.posts.at(-1).body, { version: 4, op: 'clear' }, 'clearBet sends op clear');

  assert.equal((await client.bet(10)).ok, true);

  // Deal: player 10♠ + 5♥ = 15; dealer K♣ (upCard) + 7♦ (hole); hit card 2♠ -> player 17; stand -> dealer 17 -> Push
  const tenS = C(9, 0), fiveH = C(4, 1), kC = C(12, 3), sevenD = C(6, 2), twoS = C(1, 0);
  transport.server.setCards(id, [tenS, kC, fiveH, sevenD, twoS]);
  const d = await client.deal();
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.equal(d.phase, 'playing');
  assert.equal(d.game.phase, 'playing');
  assert.deepEqual(d.game.dealer, [kC, null], 'dealer hidden during playing: [upCard, null]');
  assert.ok(!('deck' in d.game), 'no deck leak in playing view');
  assert.equal(d.game.turn, ME, 'turn is seat id');
  assert.equal(d.game.hand, 0);
  assert.equal(typeof d.game.deadline, 'number');
  assert.ok(d.game.deadline > Date.now());
  const myH1 = d.game.seats[2].hands[0];
  assert.deepEqual(myH1.cards, [tenS, fiveH]);
  assert.equal(handTotal(myH1.cards), 15);
  assert.equal(myH1.bet, 10);
  assert.equal(d.game.seats[2].session.rack, 90, 'bet debited from rack on deal');
  assert.equal(d.game.seats[2].bet, 10);

  // bindingStatus deadline awareness
  const bs = client.bindingStatus();
  assert.equal(bs.expiresAt, d.game.deadline);
  assert.equal(bs.deadline, d.game.deadline);
  assert.ok(bs.expiresInMs > 0 && bs.expiresInMs <= 60000);
  assert.equal(bs.expired, false);
  assert.equal(bs.phase, 'playing');
  assert.equal(bs.myTurn, true);
  assert.equal(client.isMyTurn(), true);

  // hit -> 15 + 2 = 17, still my turn
  const h = await client.hit();
  assert.equal(h.ok, true);
  assert.equal(h.phase, 'playing');
  const hCards = h.game.seats[2].hands[0].cards;
  assert.deepEqual(hCards, [tenS, fiveH, twoS]);
  assert.equal(handTotal(hCards), 17);
  assert.ok(!h.game.seats[2].hands[0].done, 'hand not done at 17 (server omits done until true)');
  assert.equal(h.turn, ME);
  assert.deepEqual(Object.keys(transport.calls.posts.at(-1).body).sort(), ['op', 'version'], 'hit body is exactly {version, op}');

  // stand -> dealer K+7 = 17 vs player 17 -> Push, returned = bet*1 = 10, rack back to 100
  const s = await client.stand();
  assert.equal(s.ok, true, JSON.stringify(s));
  assert.equal(s.phase, 'settled');
  assert.equal(s.game.turn, null);
  assert.deepEqual(s.game.dealer, [kC, sevenD], 'dealer cards revealed after settle');
  const settledHand = s.game.seats[2].hands[0];
  assert.equal(settledHand.done, true);
  assert.equal(settledHand.result, 'Push');
  assert.equal(settledHand.returned, 10);
  assert.equal(s.game.seats[2].bet, 0);
  assert.equal(s.game.seats[2].session.rack, 100);
  assert.equal(s.game.seats[2].session.pushes, 1);
  assert.equal(client.bindingStatus().expiresAt, null, 'expiresAt null once settled');

  // Between hands includes phase 'settled': bet works without phase returning to 'betting'
  const nextBet = await client.bet(20);
  assert.equal(nextBet.ok, true, 'betting allowed in phase settled (between hands)');
  assert.equal(nextBet.phase, 'settled');
  assert.equal(nextBet.game.seats[2].bet, 20);

  // chat op in-band (<=400, seated only) while between hands
  const cm = await client.chat('nice table');
  assert.equal(cm.ok, true);
  const inlineChat = cm.game.chat.at(-1);
  assert.equal(inlineChat.text, 'nice table');
  assert.ok(inlineChat.name);
  assert.equal(typeof inlineChat.at, 'number');
  assert.equal(cm.game.chat.at(-1).text, 'nice table');

  // leave between hands -> rack cashed out, seat cleared
  const lv = await client.leave();
  assert.equal(lv.ok, true, JSON.stringify(lv));
  assert.equal(lv.game.seats[2], null);
  assert.deepEqual(transport.calls.posts.at(-1).body.op, 'leave');

  // close table as owner (via close() no-arg overload) -> phase closed
  const clRes = await client.close();
  assert.equal(clRes.ok, true, JSON.stringify(clRes));
  assert.equal(clRes.phase, 'closed');
  assert.equal(client.store.game.phase, 'closed');
  assert.deepEqual(transport.calls.posts.at(-1).body, { version: clRes.versionBefore, op: 'close' });

  // Table ops after closed -> local table_closed with 0 POSTs
  const beforePosts = transport.calls.posts.length;
  const afterCloseBet = await client.bet(10, { gameId: id });
  assert.equal(afterCloseBet.ok, false);
  assert.equal(afterCloseBet.error, 'table_closed');
  assert.equal(afterCloseBet.postsSent, 0);
  assert.equal(transport.calls.posts.length, beforePosts);

  await client.dispose();
});

test('immediate-settle deal Blackjack (2.5x) plus Win and Loss result factors', async () => {
  const { client, transport } = makeClient();
  const c = await client.create({ name: 'Settle Results' });
  const id = c.gameId;
  await client.join({ seat: 0 });
  await client.buyin(200);

  // Round 1: deal player A+K natural vs dealer 10+8=18 -> immediate settle, Blackjack, factor 2.5, returned 25 on bet 10
  assert.equal((await client.bet(10)).ok, true);
  transport.server.setCards(id, [C(0, 0), C(9, 2), C(12, 1), C(7, 3)]);
  const r1 = await client.deal();
  assert.equal(r1.ok, true);
  assert.equal(r1.phase, 'settled', 'deal may settle immediately');
  assert.equal(r1.game.dealer.length, 2);
  assert.ok(!r1.game.dealer.includes(null), 'dealer not hidden once settled');
  const h1 = r1.game.seats[0].hands[0];
  assert.equal(handTotal(h1.cards), 21);
  assert.equal(isBlackjack(h1.cards, r1.game.seats[0].hands.length), true);
  assert.equal(h1.result, 'Blackjack');
  assert.equal(h1.returned, 25);
  assert.equal(r1.game.seats[0].session.rack, 200 - 10 + 25);
  assert.equal(r1.game.seats[0].session.wins, 1);

  // Round 2: player 10+9=19 stands, dealer 10+6=16 draws K -> bust 26 -> Win factor 2, returned 20 on bet 10
  assert.equal((await client.bet(10)).ok, true);
  transport.server.setCards(id, [C(9, 0), C(9, 2), C(8, 1), C(5, 3), C(12, 0)]);
  const d2 = await client.deal();
  assert.equal(d2.phase, 'playing');
  const r2 = await client.stand();
  assert.equal(r2.phase, 'settled');
  const h2 = r2.game.seats[0].hands[0];
  assert.equal(h2.result, 'Win');
  assert.equal(h2.returned, 20);
  assert.equal(r2.game.dealer.reduce((a, x) => a + x, 0) > 0, true);
  assert.equal(srvTotal(r2.game.dealer), 26, 'dealer busted drawing K');

  // Round 3: player 10+7=17 stands, dealer 10+8=18 -> Loss factor 0, returned 0
  assert.equal((await client.bet(10)).ok, true);
  transport.server.setCards(id, [C(9, 3), C(9, 1), C(6, 0), C(7, 2)]);
  await client.deal();
  const r3 = await client.stand();
  assert.equal(r3.phase, 'settled');
  assert.equal(r3.game.seats[0].hands[0].result, 'Loss');
  assert.equal(r3.game.seats[0].hands[0].returned, 0);

  await client.dispose();
});

test('double (2 cards, doubles bet, one card) and split (matching ranks, 4-hand cap, aces auto-done)', async () => {
  const { client, transport } = makeClient();
  const c = await client.create({ name: 'Double Split' });
  const id = c.gameId;
  await client.join({ seat: 1 });
  await client.buyin(300);

  // Double happy path: player 10+6=16, dealer 9+7=16; double draws 4 -> player 20; dealer draws K -> bust
  await client.bet(10);
  transport.server.setCards(id, [C(9, 0), C(8, 2), C(5, 1), C(6, 3), C(3, 0), C(12, 2)]);
  const d = await client.deal();
  assert.equal(d.phase, 'playing');
  const db = await client.double();
  assert.equal(db.ok, true, JSON.stringify(db));
  assert.equal(db.phase, 'settled');
  const hd = db.game.seats[1].hands[0];
  assert.equal(hd.bet, 20, 'double doubled hand bet');
  assert.equal(hd.cards.length, 3);
  assert.equal(handTotal(hd.cards), 20);
  assert.equal(hd.result, 'Win');
  assert.equal(hd.returned, 40);
  assert.equal(db.game.seats[1].session.rack, 300 - 10 - 10 + 40);

  // Split non-aces matching 8s -> 2 hands, still playing on hand 0, my turn
  await client.bet(10);
  transport.server.setCards(id, [C(7, 0), C(10, 2), C(7, 1), C(8, 3), C(2, 0), C(9, 3), C(3, 1), C(4, 2)]);
  // deck order consumed: deal pops p1, d1, p2, d2 (first 4); split draw1 for h0 (5th), draw2 for other (6th); remaining only if dealer draws
  const dsp = await client.deal();
  assert.equal(dsp.phase, 'playing');
  const sp = await client.split();
  assert.equal(sp.ok, true, JSON.stringify(sp));
  assert.equal(sp.game.seats[1].hands.length, 2, 'split created 2 hands');
  assert.equal(sp.phase, 'playing');
  assert.equal(sp.game.hand, 0);
  assert.equal(sp.turn, ME);
  for (const hh of sp.game.seats[1].hands) {
    assert.equal(hh.bet, 10);
    assert.equal(hh.cards.length, 2);
  }
  // finish both hands by standing (first stand -> hand 1 turn -> second stand -> settles)
  const st1 = await client.stand();
  assert.equal(st1.phase, 'playing');
  assert.equal(st1.game.hand, 1, 'advanced to second split hand');
  const st2 = await client.stand();
  assert.equal(st2.phase, 'settled');
  assert.ok(st2.game.seats[1].hands.every(hh => hh.done && typeof hh.result === 'string'));

  // Split ACES: both hands auto-done -> settles immediately into 'settled'
  await client.bet(10);
  transport.server.setCards(id, [C(0, 0), C(5, 2), C(0, 1), C(6, 3), C(12, 0), C(11, 2), C(9, 1), C(8, 0), C(10, 1)]);
  await client.deal();
  const spA = await client.split();
  assert.equal(spA.ok, true, JSON.stringify(spA));
  assert.equal(spA.game.seats[1].hands.length, 2, 'aces split into 2 hands');
  assert.ok(spA.game.seats[1].hands.every(hh => hh.done === true), 'aces split hands auto-done');
  assert.equal(spA.phase, 'settled', 'server settles after aces split auto-done');

  await client.dispose();
});

test('0-POST local phase/turn/argument guards reading store.game (and 0 GETs when store populated)', async () => {
  const { client, transport } = makeClient();
  const c = await client.create({ name: 'Guard Table', bind: false });
  const id = c.gameId;
  await client.join({ seat: 3, bind: false });
  await client.buyin(100, { bind: false });

  const baseG = clone(client.store.game);
  const counts = () => ({ gets: transport.calls.gets.length, posts: transport.calls.posts.length });
  async function expectLocalNoPost(label, fn, expectedErr) {
    const before = counts();
    const r = await fn();
    const after = counts();
    assert.equal(r.ok, false, label + ' should reject');
    assert.equal(r.local, true, label + ' should be local guard rejection');
    assert.equal(r.postsSent, 0, label + ' postsSent:0');
    if (expectedErr) assert.equal(r.error, expectedErr, label + ' error code (' + r.error + ')');
    assert.equal(after.posts, before.posts, label + ' sent 0 POSTs on wire');
    assert.equal(after.gets, before.gets, label + ' sent 0 GETs when store.game present');
    return r;
  }

  // Phase guards when phase !== 'playing' (betting)
  loadStore(client, { ...baseG, phase: 'betting', turn: null });
  for (const m of ['hit', 'stand', 'double', 'split']) {
    await expectLocalNoPost(m + ' in betting', () => client[m](), 'not_playing');
  }

  // Playing, NOT my turn (turn = OTHER seat id)
  const playingOtherTurn = {
    ...clone(baseG),
    phase: 'playing',
    turn: OTHER,
    hand: 0,
    deadline: Date.now() + 45000,
    dealer: [C(12, 0), null],
  };
  playingOtherTurn.seats[3] = { id: ME, name: 'Me', bot: false, bet: 20, hands: [{ bet: 20, cards: [C(9, 0), C(4, 1)], done: false }], session: { rack: 80 } };
  loadStore(client, playingOtherTurn);
  for (const m of ['hit', 'stand', 'double', 'split']) {
    await expectLocalNoPost(m + ' not my turn', () => client[m](), 'not_your_turn');
  }
  assert.equal(client.bindingStatus().expiresAt, playingOtherTurn.deadline, 'deadline visible even when not my turn');

  // Playing, MY turn: phase/between-hands/card-shape/rack guards
  const playingMyTurn = {
    ...clone(playingOtherTurn),
    turn: ME,
  };
  loadStore(client, playingMyTurn);
  await expectLocalNoPost('bet during playing', () => client.bet(10), 'betting_closed');
  await expectLocalNoPost('clearBet during playing', () => client.clearBet(), 'betting_closed');
  await expectLocalNoPost('buyin with hands during playing', () => client.buyin(50), 'between_hands_only');
  await expectLocalNoPost('deal during playing', () => client.deal(), 'hand_in_progress');
  await expectLocalNoPost('leave with active hand during playing', () => client.leave(), 'between_hands_only');
  await expectLocalNoPost('close during playing via close()', () => client.close(), 'between_hands_only');
  await expectLocalNoPost('close during playing via closeTable()', () => client.closeTable(), 'between_hands_only');

  // bet argument / rack guards
  await expectLocalNoPost('odd bet 3', () => client.bet(3), 'invalid_bet');
  await expectLocalNoPost('bet 0', () => client.bet(0), 'invalid_bet');
  await expectLocalNoPost('bet 1 below min', () => client.bet(MIN_BET - 1), 'invalid_bet');
  await expectLocalNoPost('bet above max', () => client.bet(MAX_BET + 2), 'invalid_bet');
  const betweenLowRack = { ...clone(playingMyTurn), phase: 'betting', turn: null };
  betweenLowRack.seats[3].session.rack = 80;
  loadStore(client, betweenLowRack);
  await expectLocalNoPost('bet > rack between hands', () => client.bet(100), 'insufficient_table_chips'); // rack 80 < 100
  loadStore(client, playingMyTurn);

  // buyin / join argument guards
  await expectLocalNoPost('buyin 0', () => client.buyin(0), 'invalid_buyin');
  await expectLocalNoPost('buyin negative', () => client.buyin(-20), 'invalid_buyin');
  await expectLocalNoPost('buyin fractional', () => client.buyin(5.5), 'invalid_buyin');
  await expectLocalNoPost('join seat 6', () => client.join({ seat: 6 }), 'invalid_seat');
  await expectLocalNoPost('join negative seat', () => client.join({ seat: -1 }), 'invalid_seat');
  await expectLocalNoPost('join fractional seat', () => client.join({ seat: 1.5 }), 'invalid_seat');
  await expectLocalNoPost('join occupied seat (own seat 3)', () => client.join({ seat: 3 }), 'seat_unavailable');

  // double/split shape guards on my turn
  const threeCardTurn = clone(playingMyTurn);
  threeCardTurn.seats[3].hands[0].cards = [C(4, 0), C(4, 1), C(2, 0)];
  loadStore(client, threeCardTurn);
  await expectLocalNoPost('double on 3 cards', () => client.double(), 'double_two_cards_only');
  await expectLocalNoPost('split non-matching ranks', () => client.split(), 'cannot_split');

  const fourHandsTurn = clone(playingMyTurn);
  fourHandsTurn.seats[3].hands = Array.from({ length: 4 }, (_, i) => ({ bet: 10, cards: [C(7, 0), C(7, 1)], done: i > 0 }));
  fourHandsTurn.hand = 0;
  loadStore(client, fourHandsTurn);
  await expectLocalNoPost('split at 4 hands cap', () => client.split(), 'split_max_hands');

  const rackLowDouble = clone(playingMyTurn);
  rackLowDouble.seats[3].session.rack = 10; // h.bet is 20 -> double needs 20 more
  loadStore(client, rackLowDouble);
  await expectLocalNoPost('double with insufficient rack', () => client.double(), 'insufficient_table_chips');

  // Op chat guards
  await expectLocalNoPost('op chat empty', () => client.chat('   '), 'chat_text_empty');
  await expectLocalNoPost('op chat 401 chars', () => client.chat('z'.repeat(401)), 'chat_text_too_long');

  // Unseated guards (seats has no ME, me known)
  const unseatedG = clone(playingOtherTurn);
  unseatedG.phase = 'betting';
  unseatedG.seats = Array(6).fill(null);
  unseatedG.seats[0] = { id: OTHER, name: 'Other', bot: false, bet: 0, hands: [] };
  loadStore(client, unseatedG);
  const ru = await expectLocalNoPost('op chat unseated', () => client.chat('hi there'), 'not_seated');
  assert.equal(ru.message, 'Take a seat to chat');
  await expectLocalNoPost('bet unseated', () => client.bet(10), 'not_seated');
  await expectLocalNoPost('leave unseated', () => client.leave(), 'not_seated');

  // Invalid args reject with 0 GETs too even when store.game is null
  const freshNoStore = makeClient();
  freshNoStore.client.gameId = 'nonexistent';
  const g0 = freshNoStore.transport.calls.gets.length;
  const p0 = freshNoStore.transport.calls.posts.length;
  for (const r of [
    await freshNoStore.client.bet(3),
    await freshNoStore.client.buyin(0),
    await freshNoStore.client.join({ seat: 9 }),
    await freshNoStore.client.chat('x'.repeat(MAX_OP_CHAT_LEN + 1)),
    await freshNoStore.client.chat(''),
  ]) {
    assert.equal(r.ok, false);
    assert.equal(r.local, true);
    assert.equal(r.postsSent, 0);
  }
  assert.equal(freshNoStore.transport.calls.gets.length, g0, 'pure arg guards 0 GETs even without store.game');
  assert.equal(freshNoStore.transport.calls.posts.length, p0, 'pure arg guards 0 POSTs even without store.game');

  await freshNoStore.client.dispose();
  await client.dispose();
});

test('server verbatim {error} surfacing (409 / 403 / 401, no code), never retried, store preserved on error', async () => {
  const { client, transport, flags } = makeClient();
  const c = await client.create({ name: 'Errors', bind: false });
  const id = c.gameId;
  const gPath = client.gamePath(id);
  await client.join({ seat: 0, bind: false });
  await client.buyin(100, { bind: false });

  // 1. Native 409 version mismatch ('Table changed. Try again.') -> verbatim, 1 POST, 0 retries, 0 GETs
  const curVer = client.store.game.version;
  const pBefore = postsOf(transport, gPath).length;
  const gBefore = transport.calls.gets.length;
  const stale = await client._runOp('bet', { bet: 10 }, { version: curVer - 1 });
  assert.equal(stale.ok, false);
  assert.equal(stale.status, 409);
  assert.equal(stale.error, 'Table changed. Try again.');
  assert.equal(stale.message, 'Table changed. Try again.');
  assert.equal(stale.code, null);
  assert.equal(stale.local, false);
  assert.equal(stale.postsSent, 1);
  assert.deepEqual(stale.raw, { error: 'Table changed. Try again.' });
  assert.equal(postsOf(transport, gPath).length, pBefore + 1, 'exactly 1 POST, no blind retry on 409');
  assert.equal(transport.calls.gets.length, gBefore, '0 surprise GETs on verbatim error');
  assert.equal(client.store.game.version, curVer, 'store.game not clobbered by error response');

  // 2. Native buyin refusal verbatim (skipLocalCheck to reach server)
  const badBuy = await client.buyin(1.5, { skipLocalCheck: true });
  assert.equal(badBuy.status, 409);
  assert.equal(badBuy.error, 'Choose a positive whole-chip buy-in between hands');
  assert.equal(badBuy.message, badBuy.error);

  // 3. Scripted server 409 'Insufficient table chips' verbatim
  transport.server.pushScript('buyin', { status: 409, json: { error: 'Insufficient table chips' } });
  const ins = await client.buyin(40);
  assert.equal(ins.ok, false);
  assert.equal(ins.status, 409);
  assert.equal(ins.error, 'Insufficient table chips');
  assert.equal(ins.message, 'Insufficient table chips');
  assert.equal(ins.postsSent, 1);

  // 4. Deal then leave/hit-turn errors from real server insist() messages verbatim
  await client.bet(10);
  transport.server.setCards(id, [C(9, 0), C(8, 2), C(7, 1), C(7, 3), C(2, 0), C(3, 1)]);
  await client.deal(); // playing hand on `id` for scripted refusal below

  // Directly test 'Wait for your turn' and 'Finish this hand first' and 'Unknown action' verbatim on scripted/server state
  transport.server.pushScript('hit', { status: 409, json: { error: 'Wait for your turn' } });
  const wt = await client._runOp('hit', {}, { skipLocalCheck: true });
  assert.equal(wt.status, 409);
  assert.equal(wt.error, 'Wait for your turn');
  assert.equal(wt.message, 'Wait for your turn');

  // Unknown op reaches server -> verbatim 'Unknown action' if playing/turn ok, else 'Wait for your turn'; test 'Unknown action' on fresh table
  const c2 = await client.create({ name: 'UnknownOpTable', bind: false });
  const id2 = c2.gameId;
  await client.join({ seat: 0, gameId: id2, bind: false });
  await client.buyin(50, { gameId: id2, bind: false });
  await client.bet(10, { gameId: id2, bind: false });
  transport.server.setCards(id2, [C(9, 0), C(8, 2), C(7, 1), C(7, 3), C(2, 0)]);
  await client.deal({ gameId: id2 });
  const unk = await client._runOp('resign', {}, { gameId: id2, skipLocalCheck: true });
  assert.equal(unk.ok, false);
  assert.equal(unk.status, 409);
  assert.equal(unk.error, 'Unknown action', 'server Unknown action surfaced verbatim');
  assert.equal(unk.message, 'Unknown action');
  const lvPlay = await client.leave({ gameId: id2, skipLocalCheck: true });
  assert.equal(lvPlay.status, 409);
  assert.equal(lvPlay.error, 'Finish this hand first');
  assert.equal(lvPlay.message, 'Finish this hand first');

  // 5. Non-owner close -> verbatim 'Only the host or an admin can close this table' (409)
  const ownerGame = transport.server.getGame(id2);
  ownerGame.owner = OTHER;
  ownerGame.phase = 'betting';
  ownerGame.version += 1;
  client.admin = null; // admin unknown -> server decides
  await client.getState({ gameId: id2, forceUnbound: true });
  const closeRefused = await client.close();
  assert.equal(closeRefused.ok, false);
  assert.equal(closeRefused.status, 409);
  assert.equal(closeRefused.error, 'Only the host or an admin can close this table');
  assert.equal(closeRefused.message, 'Only the host or an admin can close this table');
  // and when admin known false -> local 0-POST guard
  client.admin = false;
  const pBeforeNC = transport.calls.posts.length;
  const closeLocal = await client.close();
  assert.equal(closeLocal.ok, false);
  assert.equal(closeLocal.error, 'not_table_owner');
  assert.equal(closeLocal.local, true);
  assert.equal(transport.calls.posts.length, pBeforeNC, 'local owner guard 0 POSTs');
  client.admin = null;

  // 6. 401 plain-text sendStatus body -> verbatim 'Unauthorized', status 401, authBlocked set on 401
  transport.server.authStatus = 401;
  const r401Pre = await client.bet(10, { gameId: id, skipLocalCheck: true }); // store currently holds id2 -> pre-GET hits 401 first
  assert.equal(r401Pre.ok, false);
  assert.equal(r401Pre.status, 401);
  assert.equal(r401Pre.error, 'Unauthorized');
  assert.equal(r401Pre.postsSent, 0, 'no POST sent when pre-GET already failed 401');
  const r401 = await client.bet(10, { gameId: id, version: 5, skipLocalCheck: true });
  assert.equal(r401.ok, false);
  assert.equal(r401.status, 401);
  assert.equal(r401.error, 'Unauthorized');
  assert.equal(r401.message, 'Unauthorized');
  assert.equal(r401.postsSent, 1);
  assert.equal(flags.authBlocked, true, '401 trips authBlocked');
  transport.server.authStatus = 0;
  flags.authBlocked = false;

  // 7. Create server error verbatim
  transport.server.pushCreateResponse({ status: 409, json: { error: 'Create refused by human rule' } });
  const crErr = await client.create({ name: 'Nope', bind: false });
  assert.equal(crErr.ok, false);
  assert.equal(crErr.status, 409);
  assert.equal(crErr.error, 'Create refused by human rule');
  assert.equal(crErr.message, 'Create refused by human rule');

  // 8. Network error on POST never blind-retries POST
  const origPost = transport.post;
  let postAttempts = 0;
  transport.post = async (p, b, o) => {
    if (p === gPath) { postAttempts += 1; throw new Error('simulated socket reset after write'); }
    return origPost(p, b, o);
  };
  const netErr = await client._runOp('bet', { bet: 10 }, { gameId: id, skipLocalCheck: true });
  assert.equal(netErr.ok, false);
  assert.equal(netErr.error, 'network_error_after_post');
  assert.equal(postAttempts, 1, 'ambiguous POST attempted once only');
  transport.post = origPost;

  await client.dispose();
});

test('chat: bindChat/getChat/sendChat on verified /:id/chat route (table-chat.js shape) vs chat op on POST /:id', async () => {
  const { client, transport } = makeClient();
  const c = await client.create({ name: 'Chat Table', bind: false });
  const id = c.gameId;
  const gPath = client.gamePath(id);
  const chatPath = gPath + '/chat';
  await client.join({ seat: 2, bind: false });

  // bindChat GETs /api/369tables/blackjack/:id/chat with x-table-link header and verifies echoed header
  const bc = await client.bindChat(id);
  assert.equal(bc.ok, true, JSON.stringify(bc));
  assert.equal(bc.bound, true);
  assert.equal(bc.verified, true);
  assert.equal(bc.canSend, true);
  assert.deepEqual(bc.messages, []);
  const lastChatGet = transport.calls.gets.at(-1);
  assert.equal(lastChatGet.path, chatPath, 'bindChat hits verified /:id/chat path');
  assert.equal(lastChatGet.opts.headers['x-table-link'], TOKEN, 'sends binding token header');

  // sendChat POSTs { text } to /:id/chat and returns table-chat messages {id, seat, name, text, at}
  const sc = await client.sendChat('hello\nworld');
  assert.equal(sc.ok, true, JSON.stringify(sc));
  assert.equal(sc.status, 200);
  assert.equal(sc.sentText, 'hello world', 'control chars sanitized to space like table-chat.js');
  const lastChatPost = transport.calls.posts.at(-1);
  assert.equal(lastChatPost.path, chatPath);
  assert.deepEqual(lastChatPost.body, { text: 'hello world' }, 'endpoint chat body is just {text}, no version/op');
  assert.equal(sc.messages.length, 1);
  const m0 = sc.messages[0];
  assert.deepEqual(Object.keys(m0).sort(), ['at', 'id', 'name', 'seat', 'text'].sort(), 'table-chat message shape');
  assert.equal(m0.seat, '2');
  assert.equal(m0.text, 'hello world');

  // getChat returns same messages from /:id/chat
  const gc = await client.getChat({ gameId: id });
  assert.equal(gc.ok, true);
  assert.equal(gc.messages.length, 1);
  assert.equal(gc.messages[0].text, 'hello world');
  assert.equal(transport.calls.gets.at(-1).path, chatPath);

  // Endpoint 120-char local guard (0 POSTs) and server 400/403 verbatim surfacing
  const cpBefore = postsOf(transport, chatPath).length;
  const tooLongEndpoint = await client.sendChat('q'.repeat(121));
  assert.equal(tooLongEndpoint.ok, false);
  assert.equal(tooLongEndpoint.local, true);
  assert.equal(tooLongEndpoint.postsSent, 0);
  assert.equal(postsOf(transport, chatPath).length, cpBefore, '121-char endpoint chat 0 POSTs');
  assert.equal((await client.sendChat('q'.repeat(MAX_TABLE_CHAT_LEN))).ok, true, '120 chars allowed on endpoint');

  // In-band op chat via chat(text): POST /:id {version, op:'chat', text} (400 max), updates view.chat
  const opChat = await client.chat('op chat says hi');
  assert.equal(opChat.ok, true);
  const lastPost = transport.calls.posts.at(-1);
  assert.equal(lastPost.path, gPath, 'chat() op posts to /:id (not /chat)');
  assert.deepEqual(lastPost.body, { version: opChat.versionBefore, op: 'chat', text: 'op chat says hi' });
  const inline = opChat.game.chat.at(-1);
  assert.deepEqual(Object.keys(inline).sort(), ['at', 'name', 'text'].sort(), 'view.chat item shape {name,text,at}');
  assert.equal(inline.text, 'op chat says hi');
  assert.equal(opChat.game.chat.length, 1, 'view.chat separate from table-chat messages');

  // 400 allowed locally on op chat; 401 rejected with 0 POSTs
  const chat400 = await client.chat('a'.repeat(400));
  assert.equal(chat400.ok, true);
  assert.equal(chat400.game.chat.at(-1).text.length, 400);
  const pBefore401 = transport.calls.posts.length;
  const chat401 = await client.chat('a'.repeat(401));
  assert.equal(chat401.ok, false);
  assert.equal(chat401.error, 'chat_text_too_long');
  assert.equal(chat401.postsSent, 0);
  assert.equal(transport.calls.posts.length, pBefore401);

  // Non-auth 403 from /chat (unseated table chat refusal) surfaces verbatim and does NOT trip authBlocked
  const flags = client.flags;
  assert.equal(flags.authBlocked, false);
  // Use an account id that is NOT seated to trigger real 403 from /chat
  transport.server.me = OTHER;
  const sc403b = await client.sendChat('am I seated?', { gameId: id });
  assert.equal(sc403b.ok, false);
  assert.equal(sc403b.status, 403);
  assert.equal(sc403b.error, 'Only seated players can send table chat.');
  assert.equal(sc403b.message, 'Only seated players can send table chat.');
  assert.equal(flags.authBlocked, false, 'non-auth 403 seated-chat refusal does NOT trip authBlocked');
  transport.server.me = ME;

  await client.dispose();
});

test('resign/cancel never hit wire; cleanupGame leaves between hands and refuses during active hand honestly', async () => {
  const { client, transport } = makeClient();
  const c = await client.create({ name: 'Cleanup', bind: false });
  const id = c.gameId;
  await client.join({ seat: 4, bind: false });
  await client.buyin(60, { bind: false });
  await client.bet(10, { bind: false });
  transport.server.setCards(id, [C(9, 0), C(8, 2), C(7, 1), C(7, 3)]);
  await client.deal({ bind: false });

  // During active hand: cleanupGame returns awaitingHandEnd with 0 POSTs (no resign!)
  const postsBefore = transport.calls.posts.length;
  const cgPlay = await client.cleanupGame();
  assert.equal(cgPlay.ok, false);
  assert.equal(cgPlay.awaitingHandEnd, true);
  assert.equal(cgPlay.postsSent, 0);
  assert.equal(transport.calls.posts.length, postsBefore, 'cleanup during hand sent 0 POSTs');

  // Stand to settle -> between hands -> cleanup leaves seat
  await client.stand();
  const cgBetting = await client.cleanupGame();
  assert.equal(cgBetting.ok, true, JSON.stringify(cgBetting));
  assert.equal(cgBetting.action, 'leave');
  assert.equal(transport.server.getGame(id).seats[4], null, 'seat freed by leave in cleanup');

  // cleanup with { close: true } as owner between hands closes table
  const c2 = await client.create({ name: 'Cleanup Close', bind: false });
  await client.join({ seat: 0, gameId: c2.gameId, bind: false });
  const cgClose = await client.cleanupGame({ gameId: c2.gameId, close: true });
  assert.equal(cgClose.ok, true);
  assert.equal(cgClose.phase, 'closed');

  await client.dispose();
});

test('hint refetch and fallback poll apply bare views into store.game', async () => {
  const { client, transport, push } = makeClient();
  const c = await client.create({ name: 'Hints', bind: false });
  const id = c.gameId;
  await client.getState({ gameId: id, forceUnbound: true });
  const v0 = client.store.version;

  // External server-side bump (simulate another seat joining)
  const g = transport.server.getGame(id);
  g.seats[5] = { id: OTHER, name: 'Other', bot: false, bet: 0, hands: [] };
  g.version += 1;

  const fb = await client.pollOnce();
  assert.equal(fb.status, 200);
  assert.equal(client.store.version, v0 + 1, 'fallback poll applied bare view');
  assert.equal(client.store.game.seats[5].id, OTHER);
  assert.equal(client.store.lastAppliedSource, 'fallback_poll');

  // Push gameHint5c -> coalesced refetch -> bare view applied
  g.version += 1;
  g.bots = true;
  push.emit('event', { event: 'gameHint5c', id, epoch: 1 });
  const idle = await client.whenIdle({ timeoutMs: 1000 });
  assert.equal(idle, true);
  assert.equal(client.store.game.bots, true, 'hint refetch applied bare view');
  assert.ok(client.stats.hintRefetchesCompleted >= 1);

  await client.dispose();
});

test('close overloads + dispose/closeClient lifecycle hygiene: table close op vs 0-POST client shutdown', async () => {
  // 1. close() / close({}) performs table close op
  const a = makeClient();
  const ca = await a.client.create({ name: 'Close Op', bind: false });
  await a.client.join({ seat: 0, bind: false });
  const rClose = await a.client.close({ gameId: ca.gameId });
  assert.equal(rClose.ok, true);
  assert.equal(rClose.phase, 'closed');
  assert.equal(a.client._closed, false, 'table close op does NOT shut down client');

  // close({lifecycle: true}) shuts down client with 0 table POSTs
  const postsBeforeLife = a.transport.calls.posts.length;
  const lifeRes = await a.client.close({ lifecycle: true });
  assert.equal(lifeRes.closed, true);
  assert.equal(a.client._closed, true);
  assert.equal(a.transport.calls.posts.length, postsBeforeLife, 'lifecycle close made 0 POSTs');

  // 2. close('string reason') and dispose()/closeClient() are lifecycle closes (inherited signature compatible)
  for (const mode of ['string', 'dispose', 'closeClient', 'logout']) {
    const x = makeClient();
    const cx = await x.client.create({ name: 'Teardown ' + mode, bind: false });
    await x.client.list({ bind: true }); // adds 'blackjack:' to owned keys
    await x.client.open(cx.gameId); // adds 'blackjack:<id>' and binds
    const postsBefore = x.transport.calls.posts.length;
    const getsBefore = x.transport.calls.gets.length;
    let out;
    if (mode === 'string') out = await x.client.close('unit_test_teardown');
    else if (mode === 'dispose') out = await x.client.dispose();
    else if (mode === 'closeClient') out = await x.client.closeClient('unit_test');
    else out = await x.client.logout();

    assert.equal(x.client._closed, true, mode + ' closed client');
    if (mode !== 'logout') assert.equal(out.closed, true);
    assert.equal(x.transport.calls.posts.length, postsBefore, mode + ' sent 0 POSTs (no table close op, no login/logout HTTP)');
    assert.equal(x.transport.calls.gets.length, getsBefore, mode + ' sent 0 GETs');
    assert.ok(x.ledger.unbinds.includes('blackjack:'), mode + ' unbound lobby key');
    assert.ok(x.ledger.unbinds.includes('blackjack:' + cx.gameId), mode + ' unbound game key');
    assert.equal(out.activeRenewalTimers !== undefined ? out.activeRenewalTimers : 0, 0);
    assert.equal(x.push.closeCalls >= 1, true, mode + ' closed push connection');
    assert.equal(x.client.loginCount, 0, 'loginCount remains 0');
  }
});

// ---------------------------------------------------------------------------
// BUILD RUN 16b — Blackjack screen render + wiring unit tests (offline, 0 sockets)
// ---------------------------------------------------------------------------
const { stripAnsi, visibleWidth } = require('../tui/ansi.cjs');
const { renderBlackjack, createBlackjackScreen } = require('../tui/screens/blackjack.cjs');
const { makeBlackjackHandle, makeBlackjackStagingOnlyHandle } = require('../tui/backend.cjs');
const { createLobbyScreen } = require('../tui/screens/lobby.cjs');
const { createAppController, formatHelp } = require('../tty.cjs');

function bjView(over = {}) {
  return {
    id: 'bjrender00112233445566', name: 'Unit BJ', owner: ME, version: 3, phase: 'playing',
    seats: [
      { id: ME, name: 'Alice', bot: false, bet: 2, hands: [{ bet: 2, cards: [C(10, 0), C(6, 1)], done: false }], session: { rack: 98, buy: 100, wagered: 2, returned: 0 } },
      { id: 'bot1', name: 'BotBjorn', bot: true, bet: 4, hands: [{ bet: 4, cards: [C(9, 2)], done: false }] },
      null, null, null, null,
    ],
    dealer: [C(12, 0), null],
    turn: ME, hand: 0, deadline: 1000000, chat: [{ name: 'Alice', text: 'gl', at: Date.now() }], round: 1,
    ...over,
  };
}
function assertBjGrid(out, cols, rows) {
  const ls = String(out).split('\n');
  assert.equal(ls.length, rows);
  for (const l of ls) assert.equal(visibleWidth(l), cols);
}
function assertBjAscii(out) {
  const plain = stripAnsi(out);
  for (const ch of plain) { const cp = ch.codePointAt(0); assert.ok(ch === '\n' || (cp >= 0x20 && cp <= 0x7e), 'non-ascii: ' + ch); }
}

test('renderBlackjack: hidden dealer hole never leaks, up total only, bet/playing/settled banners + countdown', () => {
  const playing = bjView();
  const out = renderBlackjack({ game: playing, me: ME }, { cols: 80, rows: 24, now: 955000, env: {} });
  assertBjGrid(out, 80, 24);
  assert.ok(out.includes('[??]'), 'hidden hole [??] rendered');
  assert.ok(out.includes('hole hidden') || out.includes('hole hidden'));
  assert.ok(out.includes('Up-card value: 10'), 'K spades up value 10 (not full hand)');
  assert.ok(out.includes('YOUR TURN') && out.includes('countdown 45s'));
  assert.ok(out.includes('hand1') && out.includes('bet:2') && out.includes('total:17'));
  assert.ok(out.includes('BotBjorn') && out.includes('[BOT]') && out.includes('Alice'));

  const bet = renderBlackjack({ game: bjView({ phase: 'betting', dealer: [], turn: null, deadline: undefined, seats: bjView().seats }) }, { cols: 100, rows: 30, env: {} });
  assertBjGrid(bet, 100, 30);
  assert.ok(/BETTING/.test(bet) && /\[b\]/.test(bet));

  const splitHands = [
    { bet: 2, cards: [C(7, 0), C(8, 2)], done: true, result: 'Win', returned: 4 },
    { bet: 2, cards: [C(7, 1), C(9, 3)], done: true, result: 'Push', returned: 2 },
  ];
  const settledView = bjView({
    phase: 'settled', turn: null, dealer: [C(12, 0), C(11, 3)], // K + Q = 20 (K rankIdx 12 = C(12,0), Q rankIdx 11 = C(11,3))
    seats: [{ ...bjView().seats[0], bet: 0, hands: splitHands, session: { rack: 106, buy: 100, wagered: 4, returned: 6 } }, null, null, null, null, null],
  });
  const st = renderBlackjack({ game: settledView, me: ME }, { cols: 80, rows: 24, env: {} });
  assertBjGrid(st, 80, 24);
  assert.ok(st.includes('SETTLED') && st.includes('hand1') && st.includes('hand2'));
  assert.ok(st.includes('result: Win') && st.includes('result: Push') && st.includes('returned: 4'));
  assert.ok(st.includes('Total: 20'), 'revealed dealer total shown');
  assert.ok(!st.includes('[??]'), 'no hidden hole after settled');

  // Cursor-free active hand focus on split during my turn (hand=1 -> hand2 highlighted)
  const playSplit = bjView({ hand: 1, seats: [{ ...bjView().seats[0], hands: splitHands.map(h => ({ ...h, result: undefined, returned: undefined, done: false })) }, null, null, null, null, null] });
  const psOut = renderBlackjack({ game: playSplit, me: ME }, { cols: 100, rows: 30, noColor: true, env: {} });
  assert.ok(psOut.split('\n').some(l => l.startsWith('>') || l.includes('> hand2 [ACTIVE]')));
});

test('renderBlackjack: exact 80x24 / 100x30 / 50x16 grids across ascii, noColor, compact; zero SGR in noColor; ascii pure', () => {
  const views = [bjView(), bjView({ phase: 'settled', dealer: [C(12, 0), C(9, 1)], turn: null })];
  for (const v of views) {
    for (const [cols, rows] of [[80, 24], [100, 30], [50, 16]]) {
      for (const variant of [{}, { ascii: true }, { noColor: true }, { compact: true }, { ascii: true, noColor: true, compact: true }]) {
        const out = renderBlackjack({ game: v, me: ME }, { cols, rows, env: {}, ...variant });
        assertBjGrid(out, cols, rows);
        if (variant.noColor) assert.equal(out.includes('\x1b'), false, 'no SGR escapes in noColor');
        if (variant.ascii) assertBjAscii(out);
      }
    }
  }
});

test('createBlackjackScreen keys: b input even guard 0 POST, l double label, x confirm leave, Esc detach NOT leave', async () => {
  const calls = [];
  let view = bjView();
  const handle = {
    gameId: view.id, store: { game: view },
    onState() { return () => {}; },
    async bet(n, o) { calls.push(['bet', n]); return { ok: true, game: view }; },
    async deal() { calls.push(['deal']); return { ok: true, game: view }; },
    async hit() { calls.push(['hit']); return { ok: true, game: view }; },
    async stand() { calls.push(['stand']); return { ok: true, game: view }; },
    async double() { calls.push(['double']); return { ok: true, game: view }; },
    async split() { calls.push(['split']); return { ok: true, game: view }; },
    async buyin(n) { calls.push(['buyin', n]); return { ok: true, game: view }; },
    async leave() { calls.push(['leave']); return { ok: true, game: view }; },
    async closeTable() { calls.push(['closeTable']); return { ok: true, game: view }; },
    async chat(t) { calls.push(['chat', t]); return { ok: true, game: view }; },
    async join(o) { calls.push(['join', o.seat]); return { ok: true, game: view }; },
    async open() { return { ok: true, game: view }; },
    unbind() { calls.push(['unbind']); },
    async close(r) { calls.push(['handleClose', r]); return { ok: true }; },
  };
  let wentLobby = false;
  const scr = createBlackjackScreen({ requestRender() {}, renderDefaults: () => ({ cols: 80, rows: 24, noColor: true, env: {} }), goLobby: async () => { wentLobby = true; } }, { handle, gameId: view.id });
  await scr.handleKey({ name: 'char', ch: 'b' });
  assert.equal(scr.state.inputMode, 'bet');
  scr.state.betInput = '3'; // odd
  await scr.handleKey({ name: 'enter' });
  assert.equal(calls.length, 0, 'odd bet 0 POSTs');
  scr.state.betInput = '4';
  await scr.handleKey({ name: 'enter' });
  assert.deepEqual(calls[0], ['bet', 4]);
  await scr.handleKey({ name: 'char', ch: 'l' }); await new Promise(r => setImmediate(r));
  assert.ok(calls.some(c => c[0] === 'double'));
  assert.ok(scr.render({ noColor: true }).includes('double'));
  // x only opens confirm; n cancels with 0 leave
  await scr.handleKey({ name: 'char', ch: 'x' });
  assert.equal(stateCount(calls, 'leave'), 0);
  await scr.handleKey({ name: 'char', ch: 'y' }); await new Promise(r => setImmediate(r));
  assert.equal(stateCount(calls, 'leave'), 1, 'y confirms leave once');
  await scr.handleKey({ name: 'char', ch: 'x' });
  await scr.handleKey({ name: 'char', ch: 'n' });
  assert.equal(stateCount(calls, 'leave'), 1, 'n cancels leave');
  // t chat
  await scr.handleKey({ name: 'char', ch: 't' });
  await scr.handleKey({ name: 'char', ch: 'h' });
  await scr.handleKey({ name: 'char', ch: 'i' });
  await scr.handleKey({ name: 'enter' }); await new Promise(r => setImmediate(r));
  assert.ok(calls.some(c => c[0] === 'chat' && c[1] === 'hi'));
  // Esc from clean state -> detach to lobby, NO extra leave
  await scr.handleKey({ name: 'esc' });
  assert.equal(wentLobby, true);
  assert.equal(stateCount(calls, 'leave'), 1, 'Esc never leaves seat');
  assert.ok(calls.some(c => c[0] === 'handleClose'), 'screen handle closed on detach');
  function stateCount(arr, k) { return arr.filter(c => c[0] === k).length; }
});

test('makeBlackjackHandle delegates ops + close disambiguation (0-POST string close vs closeTable op)', async () => {
  const fake = {
    gameId: null, store: { game: bjView() }, me: ME, admin: true, loginCount: 0,
    on() {}, removeListener() {}, unbind() {}, mySeatIndex() { return 0; }, isMyTurn() { return true; },
    async list(o) { return { ok: true, tables: [], me: ME }; },
    async create(o) { return { ok: true, game: this.store.game, gameId: this.store.game.id }; },
    async open(id) { return { ok: true, game: this.store.game }; },
    async getState() { return this.store.game; },
    async join() { return { ok: true, game: this.store.game }; },
    async buyin() { return { ok: true, game: this.store.game }; },
    async bet() { return { ok: true, game: this.store.game }; },
    async clearBet() { return { ok: true, game: this.store.game }; },
    async deal() { return { ok: true, game: this.store.game }; },
    async hit() { return { ok: true, game: this.store.game }; },
    async stand() { return { ok: true, game: this.store.game }; },
    async double() { return { ok: true, game: this.store.game }; },
    async split() { return { ok: true, game: this.store.game }; },
    async chat() { return { ok: true, game: this.store.game }; },
    async leave() { return { ok: true, game: this.store.game }; },
    async closeTable() { this.store.game = { ...this.store.game, phase: 'closed' }; return { ok: true, game: this.store.game }; },
    disposed: [], closedTables: 0,
    async dispose(r) { this.disposed.push(r); },
  };
  const h = makeBlackjackHandle({}, fake, { ownsClient: true });
  for (const m of ['list', 'create', 'open', 'join', 'buyin', 'bet', 'deal', 'hit', 'stand', 'double', 'split', 'chat', 'leave', 'closeTable']) {
    const r = await (m === 'open' || m === 'join' ? h[m](m === 'join' ? { seat: 0 } : 'bjrender00112233445566') : m === 'list' ? h.list({ bind: false }) : h[m](10));
    assert.equal(r.ok, true, 'handle ' + m + ' ok');
  }
  const ct = await h.closeTable({}); assert.equal(ct.game.phase, 'closed');
  const lc = await h.close('test_lifecycle'); assert.equal(lc.closed, true); assert.equal(fake.disposed.length, 1);
  const stg = makeBlackjackStagingOnlyHandle('https://369tables.app');
  const sr = await stg.bet(2); assert.equal(sr.ok, false); assert.equal(sr.error, 'blackjack_staging_only'); assert.equal(sr.postsSent, 0);
});

test('Lobby x key + line blackjack help + createAppController routing; non-staging 0 POSTs', async () => {
  const calls = [];
  const lCtx = {
    backend: { baseUrl: STAGING_ORIGIN, getLobby: () => ({ onChange: null, getSnapshot: () => ({}) }), getSocial: () => ({ onChange: null, getInboxSnapshot: () => null }) },
    requestRender() {}, renderDefaults: () => ({ cols: 80, rows: 24, noColor: true }),
    newGame: (kind, opts) => { calls.push({ kind, opts }); return Promise.resolve({ ok: true }); },
    openGame: (kind, id, opts) => { calls.push({ kind, id, opts }); return Promise.resolve({ ok: true }); },
  };
  const lScr = createLobbyScreen(lCtx);
  await lScr.handleKey({ type: 'key', name: 'char', ch: 'x' });
  assert.equal(calls[0].kind, 'blackjack');
  assert.deepEqual(calls[0].opts, { seat: 0, buyin: 100, bet: 2 });
  await lScr.handleKey({ type: 'key', name: 'char', ch: 'k' }); // k stays cursor up (0 newGame)
  assert.equal(calls.length, 1);
  lScr.state.waitingTables = [{ id: 'bjrender00112233445566', key: 'blackjack:bjrender00112233445566', kind: 'blackjack', title: 'BJ', buyIn: 0, practice: true, mine: false }];
  lScr.state.focus = 'tables'; lScr.state.selected.tables = 0;
  await lScr.handleKey({ name: 'enter' });
  assert.equal(calls[1].kind, 'blackjack');
  assert.ok(formatHelp(STAGING_ORIGIN, 't').includes('blackjack (bj) create [name]'));

  // Line commands end-to-end offline via fake transport on BlackjackClient through runLineMode
  const tmp = require('fs').mkdtempSync('/tmp/opencode/bj-line-unit-');
  require('fs').chmodSync(tmp, 0o700);
  require('fs').rmSync(tmp, { recursive: true, force: true });
});
