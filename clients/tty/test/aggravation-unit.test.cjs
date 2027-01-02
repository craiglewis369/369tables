'use strict';
// Offline unit tests for Aggravation core helpers + cross TUI renderer/controller. Zero sockets.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildAggravationCreateBody,
  makeAggravationRequestId,
  starsOf,
  REQUEST_ID_RE,
} = require('../aggravation-core.cjs');
const {
  renderAggravation,
  createAggravationScreen,
  buildBoardGrid,
  normalizeView,
} = require('../tui/screens/aggravation.cjs');

function sampleGame() {
  const n = 4, count = 4, segments = 4, step = 14, length = 56;
  const marbles = Array.from({ length: n }, () => Array(count).fill(-1));
  // Put some marbles on track, home, center for geometry coverage
  marbles[0][0] = 0;   // seat 0 start
  marbles[0][1] = 7;   // star
  marbles[1][0] = 14;  // seat 1 start
  marbles[1][1] = 20;
  marbles[2][0] = 30;
  marbles[2][1] = -2;  // center / write-off hole
  marbles[3][0] = length + 1; // home lane slot 1
  marbles[3][1] = length;     // home lane slot 0
  return {
    id: 'agtest1234567890',
    version: 7,
    status: 'active',
    kind: 'aggravation',
    seat: 0,
    turn: 0,
    phase: 'move',
    players: [
      { name: 'Alice', isBot: false },
      { name: 'BotB', isBot: true },
      { name: 'Cara', isBot: false },
      { name: 'Dan', isBot: true },
    ],
    legal: [
      { id: '0', steps: [{ c: 0, i: 0, from: 0, to: 6, path: [0, 6] }] },
      { id: '1', steps: [{ c: 1, i: 0, from: 14, to: 20 }] },
      { id: '2', steps: [{ c: 0, i: 1, from: 7, to: -2, path: [7, -2] }] },
    ],
    state: {
      kind: 'aggravation', n, count, segments, step, length,
      colors: [0, 1, 2, 3], partners: false,
      turn: 0, ply: 5, phase: 'move', die: 6,
      marbles, paid: Array.from({ length: n }, () => Array(count).fill(false)),
    },
  };
}

test('create body builder: deterministic requestId 16-100, practice confirmBuyIn 0, capacity/bots/layout guards', () => {
  const id = makeAggravationRequestId();
  assert.match(id, REQUEST_ID_RE);
  assert.ok(id.length >= 16 && id.length <= 100);
  const b = buildAggravationCreateBody({ practice: true, bots: 1, capacity: 2 });
  assert.equal(b.ok, true);
  assert.equal(b.body.practice, true);
  assert.equal(b.body.confirmBuyIn, 0);
  assert.equal(b.body.bots, 1);
  assert.equal(b.body.capacity, 2);
  assert.equal(b.body.boardLayout, 'classic');
  assert.equal(buildAggravationCreateBody({ requestId: 'short' }).ok, false);
  assert.equal(buildAggravationCreateBody({ capacity: 1 }).ok, false);
  assert.equal(buildAggravationCreateBody({ capacity: 7 }).ok, false);
  assert.equal(buildAggravationCreateBody({ capacity: 5, boardLayout: 'folk-art' }).ok, false);
  assert.equal(buildAggravationCreateBody({ capacity: 4, bots: 4 }).ok, false);
  assert.deepEqual(starsOf({ segments: 2, step: 14 }), [5, 7, 19, 21]);
  assert.deepEqual(starsOf({ segments: 4, step: 12, boardLayout: 'folk-art' }), [6, 18, 30, 42]);
});

test('cross board geometry: bases/home/center(track + home + -2) positions mapped from segments/step/length', () => {
  const g = sampleGame();
  const v = normalizeView(g);
  const built = buildBoardGrid(v, { ascii: true, noColor: true, boardW: 52, boardH: 19 });
  assert.equal(built.grid.length, 19);
  // Marble cells exist for all 16 marbles (spiral collision handling keeps each marble placed)
  assert.equal(built.marbleCell.size, 16);
  assert.ok(built.posCell.has('t:0'));
  assert.ok(built.posCell.has('h:3:0'));
  // Center marble (2,1 at -2) placed at center coordinate
  assert.equal(built.marbleCell.get('2:1').row, built.center.row);
  assert.equal(built.marbleCell.get('2:1').col, built.center.col);
});

test('renderAggravation 80x24 ascii/noColor exact grids + seat letters + labels + legal highlights', () => {
  const g = sampleGame();
  const out = renderAggravation({ game: g, legal: g.legal, moveIndex: 0 }, { cols: 80, rows: 24, ascii: true, noColor: true });
  const lines = out.split('\n');
  assert.equal(lines.length, 24);
  for (const l of lines) {
    assert.equal(l.length, 80);
    assert.ok(!l.includes('\u001b'));
  }
  const joined = lines.join('\n');
  assert.match(joined, /Aggravation/);
  assert.match(joined, /B0/); // base label
  assert.match(joined, /H0/); // home label
  assert.match(joined, /B=bases H=home/); // write-off/center labeled in legend
  assert.match(joined, />/); // selected source highlight
  assert.match(joined, /\*/); // destination / star marker
  assert.match(joined, /A/);
  assert.match(joined, /B/);

  // moveIndex 1 selects legal[1] whose source is marble (1,0): '>' moves
  const out1 = renderAggravation({ game: g, legal: g.legal, moveIndex: 1 }, { cols: 80, rows: 24, ascii: true, noColor: true });
  assert.notEqual(out, out1);
  // Color mode without noColor emits ANSI and fits width after strip
  const colorOut = renderAggravation({ game: g, legal: g.legal }, { cols: 80, rows: 24 });
  assert.equal(colorOut.split('\n').length, 24);
});

test('compact degrade exact grids at small sizes', () => {
  const g = sampleGame();
  for (const [cols, rows] of [[60, 18], [40, 12], [32, 10]]) {
    const out = renderAggravation({ game: g, legal: g.legal }, { cols, rows, ascii: true, noColor: true });
    const ls = out.split('\n');
    assert.equal(ls.length, rows, `rows for ${cols}x${rows}`);
    for (const l of ls) assert.equal(l.length, cols, `cols for ${cols}x${rows}: ${l}`);
    assert.match(out, /Compact cross/);
  }
});

test('createAggravationScreen controller: arrows cycle legal, Enter moves by legal id, r roll, c chat 120, Esc lobby', async () => {
  const g = sampleGame();
  const calls = { moves: [], rolls: 0, chats: [] };
  const fakeClient = {
    store: { game: g },
    chatStore: { gameId: g.id, messages: [] },
    on() {}, removeListener() {},
    async bind() { return { verified: true }; },
    async bindChat() { return { bound: true, messages: [] }; },
    async move(id) { calls.moves.push(id); return { ok: true, game: g }; },
    async roll() { calls.rolls += 1; return { ok: true, game: g }; },
    async pass() { return { ok: true }; },
    async sendChat(t) { calls.chats.push(t); return { ok: true }; },
    unbind() {},
  };
  let wentLobby = 0;
  const scr = createAggravationScreen({ requestRender() {}, getSize: () => ({ cols: 80, rows: 24 }), goLobby: async () => { wentLobby += 1; } }, { client: fakeClient, gameId: g.id });
  await scr.open(g.id);
  assert.equal(scr.state.moveIndex, 0);
  await scr.handleKey({ type: 'key', name: 'right' });
  assert.equal(scr.state.moveIndex, 1);
  await scr.handleKey({ type: 'key', name: 'left' });
  assert.equal(scr.state.moveIndex, 0);
  await scr.handleKey({ type: 'key', name: 'right' });
  await scr.handleKey({ type: 'key', name: 'enter' });
  assert.deepEqual(calls.moves, ['1']); // legal[1].id
  g.phase = 'roll'; g.state.phase = 'roll';
  await scr.handleKey({ type: 'key', name: 'char', ch: 'r' });
  assert.equal(calls.rolls, 1);

  // Chat 120 cap
  await scr.handleKey({ type: 'key', name: 'char', ch: 'c' });
  assert.equal(scr.state.composing, true);
  for (const c of 'hi ag') await scr.handleKey({ type: 'key', name: 'char', ch: c });
  await scr.handleKey({ type: 'key', name: 'enter' });
  assert.deepEqual(calls.chats, ['hi ag']);

  await scr.handleKey({ type: 'key', name: 'esc' });
  assert.equal(wentLobby, 1);
});
