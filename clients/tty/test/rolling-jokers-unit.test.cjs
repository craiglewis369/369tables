'use strict';
// Offline unit tests for Rolling Jokers core helpers + TUI card-tile renderer/controller. Zero sockets.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  RollingJokersClient,
  buildRjCreateBody,
  makeRjRequestId,
  normalizeDrawSource,
  playableCardIndices,
  cardFaceLabel,
  RJ_PATH,
  RJ_LOBBY_BIND_KEY,
  REQUEST_ID_RE,
} = require('../rolling-jokers-core.cjs');
const {
  renderRollingJokers,
  createRollingJokersScreen,
} = require('../tui/screens/rolling-jokers.cjs');

function sampleGame(overrides = {}) {
  const hand = [
    { rank: 1, suit: 0 },
    { rank: 7, suit: 1 },
    { rank: 14, suit: 0 },
    { rank: 15, suit: 0 },
    { rank: 13, suit: 2 },
    { rank: 12, suit: 3 },
  ];
  return {
    id: 'rjtest1234567890',
    version: 9,
    status: 'active',
    kind: 'rolling-jokers',
    seat: 0,
    turn: 0,
    phase: 'play',
    players: [
      { name: 'Alice', isBot: false },
      { name: 'BotB', isBot: true },
      { name: 'Cara', isBot: true },
    ],
    legal: [
      { id: '0:0', card: 0, steps: [{ c: 0, i: 0, from: -1, to: 0 }] },
      { id: '1:0', card: 1, steps: [{ c: 0, i: 1, from: 7, to: 14 }] },
      { id: '4:0', card: 4, steps: [{ c: 0, i: 2, from: 20, to: 30 }] },
    ],
    pending: null,
    cardPlays: [{ seq: 1, text: 'BotB played 5S' }],
    state: {
      kind: 'rolling-jokers', n: 3, count: 5, segments: 3, step: 18, length: 54,
      colors: [0, 1, 2], partners: false, turn: 0, ply: 4, phase: 'play', die: null,
      marbles: [[0, -1, -1, -1, -1], [14, 3, -1, -1, -1], [-1, -1, 25, -1, -1]],
      paid: [[false, false, false, false, false], [false, false, false, false, false], [false, false, false, false, false]],
      market: [{ rank: 2, suit: 0 }, { rank: 9, suit: 1 }, null, { rank: 14, suit: 1 }],
      deckCount: 88,
      discard: { rank: 5, suit: 0 },
      hand,
      handCounts: [6, 5, 7],
      ...overrides.state,
    },
    ...overrides,
  };
}

test('RJ core helpers: create body bounds, requestId, draw source normalization, labels, routes/keys', () => {
  const id = makeRjRequestId();
  assert.match(id, REQUEST_ID_RE);
  const b = buildRjCreateBody({ practice: true, bots: 2, capacity: 3 });
  assert.equal(b.ok, true);
  assert.equal(b.body.practice, true);
  assert.equal(b.body.confirmBuyIn, 0);
  assert.equal(b.body.homeValue, 0);
  assert.equal(b.body.bots, 2);
  assert.equal(b.body.capacity, 3);
  assert.equal(buildRjCreateBody({ capacity: 1 }).ok, false);
  assert.equal(buildRjCreateBody({ capacity: 9 }).ok, false);
  assert.equal(buildRjCreateBody({ capacity: 4, bots: 4 }).ok, false);
  assert.equal(buildRjCreateBody({ reactionSeconds: 5 }).ok, false);
  assert.equal(buildRjCreateBody({ requestId: 'bad' }).ok, false);

  assert.equal(normalizeDrawSource('deck'), -1);
  assert.equal(normalizeDrawSource(-1), -1);
  assert.equal(normalizeDrawSource(undefined), -1);
  assert.equal(normalizeDrawSource(0), 0);
  assert.equal(normalizeDrawSource('3'), 3);
  assert.equal(normalizeDrawSource(4), null);
  assert.equal(normalizeDrawSource(-2), null);

  assert.equal(cardFaceLabel({ rank: 14, suit: 0 }, true), 'JOKER');
  assert.equal(cardFaceLabel({ rank: 15, suit: 0 }, true), 'GUARD');
  assert.equal(cardFaceLabel({ rank: 1, suit: 1 }, true), 'AH');
  assert.equal(cardFaceLabel({ rank: 13, suit: 3 }, false), 'K♣');
  assert.deepEqual([...playableCardIndices([{ card: 2 }, { card: 0 }, { card: 2 }])].sort(), [0, 2]);
  assert.equal(RJ_PATH, '/api/369tables/rolling-jokers');
  assert.equal(RJ_LOBBY_BIND_KEY, 'rolling-jokers:');
  const c = new RollingJokersClient({ transport: { baseUrl: 'http://127.0.0.1:3701', get() {}, post() {} }, session: {} });
  assert.equal(c.gamePath('abc'), '/api/369tables/rolling-jokers/abc');
  assert.equal(c.gameKey('abc'), 'rolling-jokers:abc');
  assert.equal(c.loginCount, 0);
  assert.ok(typeof c._onFallbackTick === 'function', 'inherits fallback poller from BackgammonClient');
});

test('renderRollingJokers: 7-wide hand tiles, rank+suit glyphs, playable markers, pending banner, exact ascii grid', () => {
  const g = sampleGame();
  const out = renderRollingJokers({ game: g, legal: g.legal, cardCursor: 0, chat: [{ name: 'BotB', text: 'gl hf' }] }, { cols: 100, rows: 30, ascii: true, noColor: true });
  const lines = out.split('\n');
  assert.equal(lines.length, 30);
  for (const l of lines) {
    assert.equal(Array.from(l).length, 100, 'exact width');
    assert.ok(!l.includes('\u001b'), 'no ANSI under ascii/noColor');
  }
  const joined = lines.join('\n');
  assert.ok(joined.includes('+-----+'), '7-wide card tile border +-----+ present');
  assert.ok(joined.includes('A'), 'ace rank rendered');
  assert.ok(joined.includes('S'), 'ascii suit rendered');
  assert.match(joined, /\*/); // playable marker
  assert.ok(/Deck|deck/i.test(joined));
  assert.ok(/Market|market/i.test(joined));
  assert.ok(/5S|Discard/i.test(joined));
  assert.ok(joined.includes('BotB'));

  // Unicode suits default (noColor only, ascii false)
  const uni = renderRollingJokers({ game: g, legal: g.legal }, { cols: 100, rows: 30 }).replace(/\u001b\[[0-9;]*m/g, '');
  assert.ok(uni.includes('♠') || uni.includes('♥'), 'unicode suit glyph when not ascii');

  // Cursor movement changes output
  const outCur = renderRollingJokers({ game: g, legal: g.legal, cardCursor: 1 }, { cols: 100, rows: 30, ascii: true, noColor: true });
  assert.notEqual(out, outCur, 'cardCursor changes selection render');

  // Pending defend banner + countdown
  const pGame = sampleGame({ pending: { actor: 1, steps: [{ c: 1, i: 0, from: 3, to: 5 }], card: { rank: 5, suit: 0 }, until: Date.now() + 12000, canDefend: true } });
  const pOut = renderRollingJokers({ game: pGame, legal: [], cardCursor: 0, now: Date.now() }, { cols: 100, rows: 30, ascii: true, noColor: true });
  assert.match(pOut, /DEFEND|Defend|defend/);
  assert.match(pOut, /GUARD|Joker|rank-15|15/i);
  assert.match(pOut, /12s|11s|13s/);
});

test('renderRollingJokers compact degrade exact grids + pending banner survives compact', () => {
  const pGame = sampleGame({ pending: { actor: 1, steps: [], card: { rank: 3, suit: 2 }, until: Date.now() + 8000, canDefend: true } });
  for (const [cols, rows] of [[70, 20], [56, 16], [40, 12], [32, 10]]) {
    const out = renderRollingJokers({ game: pGame, legal: pGame.legal, cardCursor: 0 }, { cols, rows, ascii: true, noColor: true });
    const ls = out.split('\n');
    assert.equal(ls.length, rows, `rows ${cols}x${rows}`);
    for (const l of ls) assert.equal(Array.from(l).length, cols, `cols ${cols}x${rows}: ${l}`);
  }
  const compact = renderRollingJokers({ game: pGame, legal: [] }, { cols: 60, rows: 18, ascii: true, noColor: true });
  assert.match(compact, /DEFEND|Defend/);
});

test('createRollingJokersScreen controller: cursor arrows, Enter play, d draw, p discard, f defend, c chat, Esc lobby', async () => {
  const g = sampleGame();
  const calls = { moves: [], draws: [], discards: [], defends: [], chats: [] };
  const fakeClient = {
    store: { game: g },
    chatStore: { gameId: g.id, messages: [] },
    on() {}, removeListener() {},
    async bind() { return { verified: true }; },
    async bindChat() { return { bound: true, messages: [] }; },
    async move(id) { calls.moves.push(id); return { ok: true, game: g }; },
    async draw(s) { calls.draws.push(s); return { ok: true, game: g }; },
    async discard(c) { calls.discards.push(c); return { ok: true, game: g }; },
    async pass(o) { calls.discards.push(o && o.card !== undefined ? o.card : o); return { ok: true, game: g }; },
    async defend(s) { calls.defends.push(s === undefined ? -1 : s); return { ok: true, game: g }; },
    async sendChat(t) { calls.chats.push(t); return { ok: true }; },
    unbind() {},
  };
  let wentLobby = 0;
  const scr = createRollingJokersScreen({ requestRender() {}, getSize: () => ({ cols: 100, rows: 30 }), goLobby: async () => { wentLobby += 1; } }, { client: fakeClient, gameId: g.id });
  await scr.open(g.id);

  // Move cursor right -> index 1; find a legal move for card 1 and press Enter
  await scr.handleKey({ type: 'key', name: 'right' });
  assert.equal(scr.state.cardCursor, 1);
  await scr.handleKey({ type: 'key', name: 'enter' });
  assert.ok(calls.moves.length >= 1, 'Enter triggered play');
  assert.ok(g.legal.some(m => m.id === calls.moves[0]));

  // Draw deck
  await scr.handleKey({ type: 'key', name: 'char', ch: 'd' });
  assert.deepEqual(calls.draws, [-1]);

  // Discard when no legal
  const savedLegal = g.legal;
  g.legal = [];
  await scr.handleKey({ type: 'key', name: 'char', ch: 'p' });
  assert.equal(calls.discards.length, 1);
  g.legal = savedLegal;

  // Defend when pending.canDefend
  g.pending = { actor: 1, steps: [], card: { rank: 4, suit: 0 }, until: Date.now() + 10000, canDefend: true };
  await scr.handleKey({ type: 'key', name: 'char', ch: 'f' });
  assert.equal(calls.defends.length, 1);
  g.pending = null;

  // Chat
  await scr.handleKey({ type: 'key', name: 'char', ch: 'c' });
  assert.equal(scr.state.composing, true);
  for (const ch of 'rj go') await scr.handleKey({ type: 'key', name: 'char', ch });
  await scr.handleKey({ type: 'key', name: 'enter' });
  assert.deepEqual(calls.chats, ['rj go']);

  await scr.handleKey({ type: 'key', name: 'esc' });
  assert.equal(wentLobby, 1);
});
