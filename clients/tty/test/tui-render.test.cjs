'use strict';
// Offline render contract tests for the zero-dep TUI screens (no sockets, no files written).
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const { visibleWidth, stripAnsi } = require('../tui/ansi.cjs');
const { renderLogin } = require('../tui/screens/login.cjs');
const { renderLobby } = require('../tui/screens/lobby.cjs');
const { renderBackgammon } = require('../tui/screens/backgammon.cjs');
const { renderChess } = require('../tui/screens/chess.cjs');
const {
  renderStratego,
  createStrategoScreen,
  cellDisplayType,
  cellHiddenInfo,
  countPieces,
  RANK_LETTER,
} = require('../tui/screens/stratego.cjs');
const { DEFAULT_ARMY, LAKES } = require('../stratego-core.cjs');

const SGR_RE = /\x1b\[[0-9;]*m/g;

function initialChessBoard() {
  const back = ['r', 'n', 'b', 'q', 'k', 'b', 'n', 'r'];
  const rows = [];
  rows.push(back.map(type => ({ type, color: 'b' })));
  rows.push(back.map(() => ({ type: 'p', color: 'b' })));
  for (let i = 0; i < 4; i++) rows.push(Array.from({ length: 8 }, () => null));
  rows.push(back.map(() => ({ type: 'p', color: 'w' })));
  rows.push(back.map(type => ({ type, color: 'w' })));
  return rows;
}

function bgFixture() {
  const board = new Array(24).fill(0);
  board[0] = 2; board[5] = -5; board[7] = 3; board[11] = 5;
  board[12] = -5; board[16] = 3; board[18] = -5; board[23] = -2;
  return {
    id: 'bg_render_fixture', status: 'active', version: 4, seat: 0, turn: 0,
    board, bar: [0, 0], off: [2, 0], dice: [3, 5], rolled: true, opening: false,
    mode: 'practice', buyIn: 0, freePlay: true,
    players: [{ name: 'Alice', username: 'alice', isBot: false }, { name: 'Bot', username: 'bot', isBot: true }],
    legal: [
      { from: 7, to: 4, die: 3 }, { from: 7, to: 2, die: 5 },
      { from: 11, to: 8, die: 3 }, { from: 11, to: 6, die: 5 },
    ],
  };
}

function chessFixture() {
  return {
    id: 'ch_render_fixture', status: 'active', variant: 'standard', version: 2,
    color: 'w', turn: 'w', check: false, board: initialChessBoard(),
    legal: ['a3', 'a4', 'b3', 'b4', 'c3', 'c4', 'd3', 'd4', 'e3', 'e4', 'f3', 'f4', 'g3', 'g4', 'h3', 'h4'].map(to => ({ from: to[0] + '2', to })),
    history: ['e4', 'e5'], movesCount: 2,
  };
}

const FIXTURES = {
  login: { phase: 'username', usernameInput: 'playerx', passwordLen: 4, serverUrl: 'https://369tables.app', statusMessage: 'Ready' },
  lobby: {
    account: { username: 'playerx', displayName: 'Playerx' }, bankBalance: 1250, bank: { balance: 1250, currency: 'credits' },
    onlineCount: 7, unreadDm: 1, serverUrl: 'https://369tables.app', focus: 'tables',
    selected: { tables: 0, mygames: 0, dm: 0, players: 0, notices: 0 },
    waitingTables: [{ id: 't1', key: 'backgammon:t1', kind: 'backgammon', title: 'Friendly BG', seated: 1, capacity: 2, buyIn: 0, freePlay: true }],
    activeGames: [{ id: 'g1', key: 'chess:g1', kind: 'chess', label: 'Chess vs Bot', yourTurn: true }],
    yourTurnGames: [{ id: 'g1', key: 'chess:g1', kind: 'chess', label: 'Chess vs Bot' }],
    threads: [{ networkId: '369_peer', person: { networkId: '369_peer', name: 'Bob', username: 'bob' }, unread: 1, last: { text: 'hi' } }],
    players: [{ username: 'bob', displayName: 'Bob', networkId: '369_peer', online: true }],
    notifications: { items: [{ id: 'n1', kind: 'turn', text: 'Your turn in Chess', read: false }] },
    statusLine: 'Ready',
  },
  backgammon: { game: bgFixture(), gameId: 'bg_render_fixture', selectedMove: 0, chat: [{ name: 'Bot', text: 'Good luck' }], statusLine: 'Your turn', chatInput: '' },
  chess: { game: chessFixture(), gameId: 'ch_render_fixture', cursorRow: 6, cursorCol: 4, selected: null, statusLine: 'White to move', chat: [] },
};

const RENDERERS = { login: renderLogin, lobby: renderLobby, backgammon: renderBackgammon, chess: renderChess };

function assertGrid(out, cols, rows, label) {
  const split = String(out).split('\n');
  assert.equal(split.length, rows, `${label}: expected ${rows} rows, got ${split.length}`);
  for (let i = 0; i < split.length; i++) {
    assert.equal(visibleWidth(split[i]), cols, `${label}: row ${i} visibleWidth != ${cols} (got ${visibleWidth(split[i])})`);
  }
}

function assertAsciiOnly(out, label) {
  const stripped = String(out).replace(SGR_RE, '');
  for (const ch of stripped) {
    const code = ch.codePointAt(0);
    assert.ok(ch === '\n' || (code >= 0x20 && code <= 0x7e), `${label}: non-ASCII char U+${code.toString(16)} outside SGR: ${JSON.stringify(stripped.slice(0, 120))}`);
  }
}

test('all four screens render exact 80x24 and compact degrade grid sizes (color, ascii, noColor)', () => {
  for (const [name, fn] of Object.entries(RENDERERS)) {
    for (const [cols, rows] of [[80, 24], [50, 16]]) {
      for (const variant of [{}, { ascii: true }, { noColor: true }]) {
        const out = fn(FIXTURES[name], { cols, rows, theme: 'Midnight', env: {}, ...variant });
        assertGrid(out, cols, rows, `${name} ${cols}x${rows} ${JSON.stringify(variant)}`);
      }
    }
  }
});

test('ascii mode has zero non-ASCII code points outside SGR for all four screens', () => {
  for (const [name, fn] of Object.entries(RENDERERS)) {
    for (const [cols, rows] of [[80, 24], [50, 16]]) {
      for (const theme of ['Midnight', 'Phosphor', 'Amber', 'Monochrome']) {
        const out = fn(FIXTURES[name], { cols, rows, theme, ascii: true, noColor: false, env: {} });
        assertGrid(out, cols, rows, `${name} ascii`);
        assertAsciiOnly(out, `${name} ascii ${theme}`);
      }
    }
  }
});

test('NO_COLOR=1 in spawned child produces zero SGR escapes even when render options omit noColor', () => {
  const script = `
    const { renderLogin } = require(${JSON.stringify(path.join(__dirname, '../tui/screens/login.cjs'))});
    const { renderLobby } = require(${JSON.stringify(path.join(__dirname, '../tui/screens/lobby.cjs'))});
    const { renderBackgammon } = require(${JSON.stringify(path.join(__dirname, '../tui/screens/backgammon.cjs'))});
    const { renderChess } = require(${JSON.stringify(path.join(__dirname, '../tui/screens/chess.cjs'))});
    const st = ${JSON.stringify(FIXTURES)};
    const outs = [
      renderLogin(st.login, { cols: 80, rows: 24 }),
      renderLobby(st.lobby, { cols: 80, rows: 24 }),
      renderBackgammon(st.backgammon, { cols: 80, rows: 24 }),
      renderChess(st.chess, { cols: 80, rows: 24 }),
      renderLogin(st.login, { cols: 80, rows: 24, theme: 'Phosphor' }),
    ];
    process.stdout.write(JSON.stringify(outs));
  `;
  const envOn = { ...process.env, NO_COLOR: '1' };
  const rOn = spawnSync(process.execPath, ['-e', script], { env: envOn, encoding: 'utf8' });
  assert.equal(rOn.status, 0, rOn.stderr);
  const outsOn = JSON.parse(rOn.stdout);
  assert.equal(outsOn.length, 5);
  for (let i = 0; i < outsOn.length; i++) {
    assert.ok(!outsOn[i].includes('\x1b'), `NO_COLOR=1 child output ${i} contained ESC/SGR escape`);
  }

  const envOff = { ...process.env };
  delete envOff.NO_COLOR;
  const rOff = spawnSync(process.execPath, ['-e', script], { env: envOff, encoding: 'utf8' });
  assert.equal(rOff.status, 0, rOff.stderr);
  const outsOff = JSON.parse(rOff.stdout);
  for (let i = 0; i < outsOff.length; i++) {
    assert.ok((outsOff[i].match(SGR_RE) || []).length > 0, `expected SGR when NO_COLOR is unset (item ${i})`);
  }
});

test('theme cycle returns different SGR for Midnight vs Phosphor with NO_COLOR unset (pure + controller)', async () => {
  const envClean = { ...process.env };
  delete envClean.NO_COLOR;
  const a = renderLogin(FIXTURES.login, { cols: 80, rows: 24, theme: 'Midnight', env: {} });
  const b = renderLogin(FIXTURES.login, { cols: 80, rows: 24, theme: 'Phosphor', env: {} });
  assert.notEqual(a, b);
  const sgrA = a.match(SGR_RE) || [];
  const sgrB = b.match(SGR_RE) || [];
  assert.ok(sgrA.length > 0 && sgrB.length > 0);
  assert.notDeepEqual(sgrA, sgrB);

  const { nextTheme, makePainter } = require('../tui/ansi.cjs');
  assert.equal(nextTheme('Midnight'), 'Phosphor');
  assert.notEqual(makePainter({ theme: 'Midnight', env: {} }).accent('x'), makePainter({ theme: 'Phosphor', env: {} }).accent('x'));

  const fs = require('node:fs');
  const os = require('node:os');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tty-theme-unit-'));
  try {
    const prevNoColor = process.env.NO_COLOR;
    delete process.env.NO_COLOR;
    try {
      const { createAppController } = require('../tty.cjs');
      const app = createAppController({ server: 'http://127.0.0.1:3701', configDir: tmpDir, skipRestore: true, onRender: () => {} });
      app.state.theme = 'Midnight';
      const next = app.cycleTheme();
      assert.equal(next, 'Phosphor');
      const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, 'config.json'), 'utf8'));
      assert.equal(saved.theme, 'Phosphor');
      assert.equal(fs.statSync(path.join(tmpDir, 'config.json')).mode & 0o777, 0o600);
      await app.quitKeepSession();
    } finally {
      if (prevNoColor !== undefined) process.env.NO_COLOR = prevNoColor;
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
});

// ---------------------------------------------------------------------------
// BUILD RUN 5 — Backgammon cube render + d/a/x key controller tests (offline)
// ---------------------------------------------------------------------------
const { createBackgammonScreen, cubeLineText } = require('../tui/screens/backgammon.cjs');

test('Backgammon Cube line renders value, owner, pending offer by whom in 80x24 and 50x16 ascii/noColor grids', () => {
  const base = bgFixture();
  // default absent cube keys -> value 1 centered
  const plain = renderBackgammon({ game: base, statusLine: 'Ready' }, { cols: 80, rows: 24, ascii: true, noColor: true, theme: 'Midnight', env: {} });
  assertGrid(plain, 80, 24, 'bg cube default 80x24');
  assertAsciiOnly(plain, 'bg cube default 80x24');
  assert.ok(stripAnsi(plain).includes('Cube: 1 centered'));

  // owned cube + pending offer
  const withCube = { ...base, cube: 2, cubeOwner: 1, doubleOffer: { by: 0, value: 4 } };
  for (const [cols, rows] of [[80, 24], [50, 16]]) {
    for (const variant of [{}, { ascii: true }, { noColor: true }]) {
      const out = renderBackgammon({ game: withCube, statusLine: 'Cube update' }, { cols, rows, theme: 'Midnight', env: {}, ...variant });
      assertGrid(out, cols, rows, `bg cube owned ${cols}x${rows} ${JSON.stringify(variant)}`);
      const s = stripAnsi(out);
      assert.ok(s.includes('Cube: 2'), `cube value rendered: ${s}`);
      assert.ok(s.includes('seat 1'), `cube owner seat rendered: ${s}`);
      assert.ok(s.includes('offer 4 by seat 0'), `pending offer value + by rendered: ${s}`);
    }
  }
  const asciiOut = renderBackgammon({ game: { ...withCube, players: [{ name: 'Ålice' }, { name: 'Bób' }] }, statusLine: '' }, { cols: 80, rows: 24, ascii: true, theme: 'Midnight', env: {} });
  assertGrid(asciiOut, 80, 24, 'bg cube non-ascii names 80x24 grid');
  const cubeRow = asciiOut.split('\n').find(l => stripAnsi(l).includes('Cube:'));
  assertAsciiOnly(cubeRow, 'Cube line itself is ASCII even with non-ASCII player names');
  assertAsciiOnly(renderBackgammon({ game: withCube }, { cols: 50, rows: 16, ascii: true, theme: 'Monochrome', env: {} }), 'compact cube ascii');
  assert.equal(cubeLineText({ cube: { value: 8, owner: 0 }, cubeOffer: 1 }, 80, true).includes('offer 16 by seat 1'), true);
});

function makeCubeFakeHandle(initialGame) {
  const calls = { double: 0, acceptDouble: 0, declineDouble: 0, roll: 0, move: 0, close: 0 };
  const replies = { double: null, acceptDouble: null, declineDouble: null };
  const handle = {
    kind: 'backgammon',
    isRest: true,
    gameId: initialGame.id,
    store: { game: initialGame, version: initialGame.version },
    calls,
    replies,
    syncLabel: () => 'REST (u=refresh)',
    onState() { return () => {}; },
    async load(id) { return { ok: true, game: handle.store.game }; },
    async close() { calls.close++; },
    async getChat() { return { ok: true, messages: [], canSend: true }; },
    async sendChat() { return { ok: true, messages: [], canSend: true }; },
    async roll() { calls.roll++; return { ok: true, game: { ...handle.store.game, dice: [3, 4], version: handle.store.game.version + 1 } }; },
    async move(m) { calls.move++; return { ok: true, game: handle.store.game }; },
    async double() { calls.double++; return replies.double || { ok: true, game: { ...handle.store.game, doubleOffer: { by: handle.store.game.seat ?? 0, value: 2 }, version: handle.store.game.version + 1 } }; },
    async acceptDouble() { calls.acceptDouble++; return replies.acceptDouble || { ok: true, game: { ...handle.store.game, cube: 2, cubeOwner: 1 - (handle.store.game.seat ?? 0), doubleOffer: null, version: handle.store.game.version + 1 } }; },
    async declineDouble() { calls.declineDouble++; return replies.declineDouble || { ok: true, game: { ...handle.store.game, status: 'finished', winner: handle.store.game.seat ?? 0, doubleOffer: null, version: handle.store.game.version + 1 } }; },
  };
  return handle;
}

test('Backgammon screen d/a/x keys call cube handles, surface exact server errors in status, leave chat/roll/move/Esc intact', async () => {
  const g = { ...bgFixture(), seat: 0, turn: 0 };
  const handle = makeCubeFakeHandle(g);
  let lobbyCalls = 0, renders = 0;
  const ctx = {
    backend: { openBackgammon: () => handle },
    requestRender() { renders++; },
    renderDefaults() { return { cols: 80, rows: 24, theme: 'Midnight', ascii: true, noColor: true, env: {} }; },
    async goLobby() { lobbyCalls++; },
  };
  const scr = createBackgammonScreen(ctx, { handle, chatPollMs: 0 });
  assert.equal(typeof scr.double, 'function');
  assert.equal(typeof scr.acceptDouble, 'function');
  assert.equal(typeof scr.declineDouble, 'function');

  // 1. d offer success
  await scr.handleKey({ name: 'char', ch: 'd' });
  assert.equal(handle.calls.double, 1);
  assert.ok(scr.state.statusLine.includes('Double offered'), scr.state.statusLine);
  assert.ok(scr.state.statusLine.includes('cube='), scr.state.statusLine);

  // 2. d offer server 409 cannot_double surfaced verbatim in statusLine + rendered frame
  handle.replies.double = { ok: false, status: 409, error: 'cannot_double', raw: { ok: false, error: 'cannot_double' } };
  await scr.handleKey({ name: 'char', ch: 'd' });
  assert.equal(handle.calls.double, 2);
  assert.equal(scr.state.statusLine, 'Double failed: cannot_double');
  const rendered = scr.render({ cols: 80, rows: 24, ascii: true, noColor: true });
  assertGrid(rendered, 80, 24, 'bg status error 80x24');
  assert.ok(stripAnsi(rendered).includes('Status: Double failed: cannot_double'));

  // 3. a accept: error verbatim then success cube=2
  handle.replies.acceptDouble = { ok: false, status: 409, error: 'no_double_offer', raw: { ok: false, error: 'no_double_offer' } };
  await scr.handleKey({ name: 'char', ch: 'a' });
  assert.equal(handle.calls.acceptDouble, 1);
  assert.equal(scr.state.statusLine, 'Accept failed: no_double_offer');

  handle.replies.acceptDouble = { ok: true, game: { ...handle.store.game, cube: 2, cubeOwner: 1, doubleOffer: null, version: 10 } };
  const ra = await scr.acceptDouble();
  assert.equal(ra.ok, true);
  assert.equal(handle.calls.acceptDouble, 2);
  assert.ok(scr.state.statusLine.includes('Double accepted') && scr.state.statusLine.includes('cube=2'), scr.state.statusLine);

  // 4. x decline: error verbatim then success finished winner offerer
  handle.replies.declineDouble = { ok: false, status: 409, error: 'no_double_offer', raw: { ok: false, error: 'no_double_offer' } };
  await scr.handleKey({ name: 'char', ch: 'x' });
  assert.equal(handle.calls.declineDouble, 1);
  assert.equal(scr.state.statusLine, 'Decline failed: no_double_offer');

  handle.replies.declineDouble = { ok: true, game: { ...handle.store.game, status: 'finished', winner: 0, doubleOffer: null, version: 11 } };
  const rx = await scr.declineDouble();
  assert.equal(rx.ok, true);
  assert.equal(handle.calls.declineDouble, 2);
  assert.ok(scr.state.statusLine.includes('finished') && scr.state.statusLine.includes('winner=0'), scr.state.statusLine);

  // 5. move input still types d/a/x literally and Esc cancels input first without calling cube
  handle.replies.double = null;
  await scr.handleKey({ name: 'char', ch: 'm' });
  assert.equal(scr.state.inputMode, 'move');
  await scr.handleKey({ name: 'char', ch: 'd' });
  await scr.handleKey({ name: 'char', ch: 'a' });
  await scr.handleKey({ name: 'char', ch: 'x' });
  assert.equal(scr.state.moveInput, 'dax');
  assert.equal(handle.calls.double, 2);
  assert.equal(handle.calls.acceptDouble, 2);
  assert.equal(handle.calls.declineDouble, 2);
  await scr.handleKey({ name: 'esc' });
  assert.equal(scr.state.inputMode, 'none');
  assert.equal(handle.calls.close, 0, 'first Esc only cancels input');
  assert.equal(lobbyCalls, 0);

  // 6. chat input unaffected by d/a/x and roll r still rolls
  await scr.handleKey({ name: 'tab' });
  assert.equal(scr.state.inputMode, 'chat');
  await scr.handleKey({ name: 'char', ch: 'd' });
  assert.equal(scr.state.chatInput, 'd');
  assert.equal(handle.calls.double, 2);
  await scr.handleKey({ name: 'esc' });
  assert.equal(scr.state.inputMode, 'none');

  handle.store.game = { ...handle.store.game, status: 'active', dice: [] };
  scr.state.game = handle.store.game;
  await scr.handleKey({ name: 'char', ch: 'r' });
  assert.equal(handle.calls.roll, 1);
  assert.ok(scr.state.statusLine.startsWith('Rolled!'), scr.state.statusLine);

  // 7. second Esc (outside input) leaves to lobby
  await scr.handleKey({ name: 'esc' });
  assert.equal(handle.calls.close, 1);
  assert.equal(lobbyCalls, 1);
  assert.ok(renders > 0);
});

// ---------------------------------------------------------------------------
// BUILD RUN 17 — Backgammon prototype-layout board (369tty.cjs board() visual spec)
// ---------------------------------------------------------------------------

test('Backgammon prototype full layout: row slots, headers, >/* labels, views, center, status, chat strip, keys (no undo)', () => {
  const fixtureState = () => ({
    ...FIXTURES.backgammon,
    game: bgFixture(), // legal[0] = {from:7, to:4, die:3} -> point label 8 > prefix, point label 5 * prefix
    selectedMove: 0,
    inputMode: 'none',
    viewMode: 'checkers',
    chat: { messages: [{ name: 'Bot', text: 'Good luck' }], canSend: true },
    supportsChat: true,
  });

  const out = renderBackgammon(fixtureState(), { cols: 80, rows: 24, theme: 'Midnight', env: {} });
  assertGrid(out, 80, 24, 'prototype 80x24 color');
  const lines = out.split('\n');
  const plain = lines.map(l => stripAnsi(l));
  const s = stripAnsi(out);

  // r1 title; no boxed board frame anymore.
  assert.ok(plain[0].includes('BACKGAMMON'), 'r1 title present');
  assert.ok(!plain.some(l => /[┌┐└┘]/.test(l)), 'no unicode box borders around board');
  assert.ok(!s.includes('Board (points'), 'obsolete boxed board title removed');
  assert.ok(!s.includes('Legal ('), 'no right-pane legal list below width 110');

  // r2-r3 player headers like prototype line 89: tag + name + chips + Pips + Bar + Off + direction + < TURN.
  assert.ok(plain[1].startsWith(' X  '), `r2 seat0 tag X header: ${plain[1]}`);
  assert.ok(plain[1].includes('Pips ') && plain[1].includes('< TURN'), 'r2 header has Pips and < TURN');
  assert.ok(plain[1].includes('24 -> 1') && plain[1].includes('- chips'), 'r2 direction and neutral chip label when no real values');
  assert.ok(plain[2].startsWith(' O  '), `r3 seat1 tag O header: ${plain[2]}`);
  assert.ok(plain[2].includes('Pips ') && plain[2].includes('1 -> 24') && !plain[2].includes('< TURN'), 'r3 seat1 not turn');

  const cellsOf = row => Array.from({ length: 13 }, (_, k) => row.slice(7 + k * 5, 7 + (k + 1) * 5).trim());
  assert.deepEqual(cellsOf(plain[3]), ['13', '14', '15', '16', '17', '18', 'BAR', '19', '20', '21', '22', '23', '24']);

  // r16 label row mirrored 12-7 BAR 6-1 with >srcNum and *tgtNum for selected legal move.
  assert.deepEqual(cellsOf(plain[15]), ['12', '11', '10', '9', '>8', '7', 'BAR', '6', '*5', '4', '3', '2', '1']);
  assert.ok(plain[15].includes('>8') && plain[15].includes('*5'), 'label row has >srcNum and *tgtNum');
  assert.ok(out.includes('48;5;114'), 'selected label uses prototype green bg (palette idx 2 = 114)');

  const slotAt = (row, k) => row.slice(7 + k * 5, 7 + (k + 1) * 5);
  assert.ok(slotAt(plain[14], 4).includes('X'), 'h=1 (r15) checker on point 8');
  assert.ok(slotAt(plain[12], 4).includes('X'), 'h=3 (r13) checker on point 8');
  assert.equal(slotAt(plain[11], 4).trim(), '', 'h=4 (r12) blank on 3-stack');
  assert.equal(slotAt(plain[10], 4).trim(), '', 'h=5 (r11) blank on 3-stack');

  // r10 center row, r17 status, r18-r22 chat strip, r23 keys footer.
  assert.ok(plain[9].includes('Dice') && plain[9].includes('> source') && plain[9].includes('* target'), `center row: ${plain[9]}`);
  assert.ok(plain[9].includes('Turn ') && plain[9].includes('no chip values'), 'center row Turn + no-values note');
  assert.ok(plain[16].includes('Move 1/'), `status Move i/n: ${plain[16]}`);
  assert.ok(plain[16].includes('8/5') && plain[16].includes('(3)'), 'status from/to (die)');
  const chatStrip = plain.slice(17, 22).join('\n');
  assert.ok(chatStrip.includes('Chat') && chatStrip.includes('Good luck') && chatStrip.includes('Tab'), `chat strip r18-r22: ${chatStrip}`);
  assert.ok(plain[22].includes('v:') && plain[22].includes('d/a/x') && plain[22].includes('u:refetch') && plain[22].includes('Tab') && plain[22].includes('Esc') && plain[22].includes('q:quit'), `keys footer: ${plain[22]}`);
  assert.ok(!/undo/i.test(s) && !plain[22].includes('U:'), 'no undo in footer (live server has none)');

  // Chat input prompt has /120 counter; typing prompt replaces Tab hint.
  const typing = renderBackgammon({ ...fixtureState(), inputMode: 'chat', chatInput: 'gg wp' }, { cols: 80, rows: 24, noColor: true, env: {} });
  const typingLines = stripAnsi(typing).split('\n');
  assert.ok(typingLines.slice(17, 22).join('\n').includes('(5/120)'), 'chat input shows 120 counter');

  // Status alternatives: BAR/OFF formatting, end turn, roll, win.
  const barLegal = { ...fixtureState(), game: { ...bgFixture(), legal: [{ from: 24, to: 4, die: 2 }, { from: 4, to: 24, die: 1 }] } };
  const barOut = stripAnsi(renderBackgammon(barLegal, { cols: 80, rows: 24, noColor: true, env: {} })).split('\n')[16];
  assert.ok(barOut.includes('BAR/5 (2)'), `BAR/5 format: ${barOut}`);
  const offOut = stripAnsi(renderBackgammon({ ...barLegal, selectedMove: 1 }, { cols: 80, rows: 24, noColor: true, env: {} })).split('\n')[16];
  assert.ok(offOut.includes('5/OFF (1)'), `5/OFF format: ${offOut}`);
  const endTurn = stripAnsi(renderBackgammon({ ...fixtureState(), game: { ...bgFixture(), legal: [], dice: [2], rolled: true } }, { cols: 80, rows: 24, noColor: true, env: {} }));
  assert.ok(endTurn.includes('Enter  End turn'), 'end turn when rolled+no legal');
  const rollOut = stripAnsi(renderBackgammon({ ...fixtureState(), game: { ...bgFixture(), legal: [], dice: [], rolled: false } }, { cols: 80, rows: 24, noColor: true, env: {} }));
  assert.ok(rollOut.includes('Enter  Roll for Alice'), 'roll for name when not rolled');
  const winOut = stripAnsi(renderBackgammon({ ...fixtureState(), game: { ...bgFixture(), status: 'finished', winner: 0 } }, { cols: 80, rows: 24, noColor: true, env: {} }));
  assert.ok(winOut.includes('Alice wins!'), 'win text when finished');

  // Width >= 110 alone enables right pane.
  const wide = stripAnsi(renderBackgammon(fixtureState(), { cols: 120, rows: 30, noColor: true, env: {} }));
  assert.ok(wide.includes('Legal ('), 'right pane shown at width >= 110');
  const w100 = stripAnsi(renderBackgammon(fixtureState(), { cols: 100, rows: 30, noColor: true, env: {} }));
  assert.ok(!w100.includes('Legal ('), 'no right pane at width 100 (<110)');
});

test('Backgammon prototype VALUES (X5K/O1K + real denominations) and COUNTS (Xx5/XxN + >5 cap) views', () => {
  const baseState = { ...FIXTURES.backgammon, game: bgFixture(), selectedMove: 0, inputMode: 'none', chat: [] };

  const vOut = renderBackgammon({ ...baseState, viewMode: 'values' }, { cols: 80, rows: 24, theme: 'Midnight', env: {} });
  assertGrid(vOut, 80, 24, 'values 80x24');
  const vPlain = stripAnsi(vOut);
  assert.ok(vPlain.includes('X-') && vPlain.includes('O-'), 'VALUES shows neutral X-/O- cells when no real values');
  assert.ok(vPlain.split('\n')[1].includes('- chips'), 'header contains - chips when no real values');
  assert.ok(vPlain.includes('(no chip values)'), 'no-values note in center row when values absent');
  assert.ok(!vPlain.includes('X5K') && !vPlain.includes('O1K'), 'no invented 5K/1K values in fallback');

  // Real denominations from state (checkerValues) replace cosmetic labels via deriveBgValues.
  const realState = { ...baseState, viewMode: 'values', game: { ...bgFixture(), checkerValues: [2000, 500] } };
  const rOut = renderBackgammon(realState, { cols: 80, rows: 24, theme: 'Midnight', env: {} });
  const rPlain = stripAnsi(rOut);
  assert.ok(rPlain.includes('X2K') && rPlain.includes('O500'), 'VALUES uses real per-checker values from state');
  assert.ok(rPlain.split('\n')[1].includes('2K chips'), 'header uses real denomination chips label');
  assert.ok(!rPlain.includes('no chip values') && !rPlain.includes('cosmetic'), 'no fallback note when real denominations present');

  const cOut = renderBackgammon({ ...baseState, viewMode: 'counts' }, { cols: 80, rows: 24, noColor: true, env: {} });
  const cPlain = stripAnsi(cOut);
  assert.ok(cPlain.includes('Xx5') && /Xx\d/.test(cPlain), `COUNTS contains Xx5 / XxN: ${cPlain.split('\n')[14]}`);

  // h==5 && n>5 cap shows tag+'x'+N in checkers & values modes (stack of 6 on point 14, board index 13).
  const b6 = new Array(24).fill(0);
  b6[13] = 6; b6[2] = -7;
  const g6 = { ...bgFixture(), board: b6, bar: [0, 0], legal: [] };
  for (const vm of ['checkers', 'values']) {
    const o6 = stripAnsi(renderBackgammon({ game: g6, viewMode: vm }, { cols: 80, rows: 24, ascii: vm === 'checkers', noColor: true, env: {} }));
    assert.ok(o6.includes('Xx6'), `${vm} h=5 cap Xx6 present`);
    assert.ok(o6.includes('Ox7'), `${vm} h=5 cap Ox7 present`);
  }
  // ascii checkers cells are (X)/(O) and pure ASCII; unicode checkers use prototype ● X / ○ O cells.
  const ckAscii = stripAnsi(renderBackgammon({ ...baseState, viewMode: 'checkers' }, { cols: 80, rows: 24, ascii: true, env: {} }));
  assert.ok(ckAscii.includes('(X)') && ckAscii.includes('(O)'), 'ascii (X)/(O) cells present');
  assertAsciiOnly(ckAscii, 'ascii checkers board');
  const ckUni = stripAnsi(renderBackgammon({ ...baseState, viewMode: 'checkers' }, { cols: 80, rows: 24, ascii: false, env: {} }));
  assert.ok(ckUni.includes('(X)') && ckUni.includes('(O)') && !/[●○]/.test(ckUni), 'PowerShell-safe checker labels in both modes');
});

test('Backgammon prototype exact grids at 80x24, 100x30, 76x22, 64x20, 50x16 + compact below 62x20, noColor zero SGR, ascii zero unicode', () => {
  const sizes = [[80, 24], [100, 30], [76, 22], [64, 20], [50, 16], [62, 20], [120, 30]];
  const hostileGame = {
    ...bgFixture(),
    players: [{ name: 'Ålîcë~é', username: 'a' }, { name: 'Bó·t●', username: 'b' }],
    legal: [{ from: 7, to: 4, die: 3 }, { from: -1, to: 23, die: 6 }, { from: 5, to: 25, die: 2 }],
    bar: [2, 3],
  };
  const states = [
    { game: hostileGame, selectedMove: 0, viewMode: 'checkers', chat: { messages: [{ name: 'Bó·t●', text: 'héllo — 世界 ● ·' }], canSend: true }, statusLine: 'státus ✓', inputMode: 'none' },
    { game: hostileGame, selectedMove: 1, viewMode: 'values', chat: [{ name: 'Å', text: 'é' }], statusLine: '', inputMode: 'chat', chatInput: 'héllo wörld ●' },
    { game: hostileGame, selectedMove: 2, viewMode: 'counts', chat: [], statusLine: 'x', inputMode: 'move', moveInput: '8/5' },
    { game: { ...hostileGame, status: 'finished', winner: 1 }, viewMode: 'values', chat: [] },
  ];
  const themes = ['Midnight', 'Phosphor', 'Amber', 'Monochrome'];

  for (const [cols, rows] of sizes) {
    for (let si = 0; si < states.length; si++) {
      for (const variant of [{}, { noColor: true }, { ascii: true }, { ascii: true, noColor: true }, { theme: 'Monochrome' }, { env: { NO_COLOR: '1' } }]) {
        const theme = variant.theme || 'Midnight';
        const env = variant.env || {};
        const out = renderBackgammon(states[si], { cols, rows, theme, env, ...variant });
        const label = `bg ${cols}x${rows} st${si} ${JSON.stringify(variant)}`;
        assertGrid(out, cols, rows, label);
        if (variant.noColor || variant.theme === 'Monochrome' || (variant.env && variant.env.NO_COLOR === '1')) {
          assert.equal((out.match(SGR_RE) || []).length, 0, `${label}: zero SGR in noColor/NO_COLOR`);
          assert.ok(!out.includes('\x1b'), `${label}: zero ESC in noColor/NO_COLOR`);
        }
        if (variant.ascii && cols >= 62 && rows >= 20) {
          assertAsciiOnly(out, label);
          assert.ok(!/[^\x20-\x7e\n]/.test(out.replace(SGR_RE, '')), `${label}: zero unicode outside SGR`);
        }
      }
    }
  }

  // noColor still keeps >/* prefixes on label row and chat prompt/strip structure intact.
  const nc = renderBackgammon({ ...FIXTURES.backgammon, game: bgFixture(), selectedMove: 0, viewMode: 'checkers', chat: { messages: [{ name: 'Bot', text: 'hi' }] } }, { cols: 64, rows: 20, noColor: true, env: {} });
  const ncPlain = stripAnsi(nc);
  assert.ok(!nc.includes('\x1b'), '64x20 noColor zero SGR');
  assert.ok(ncPlain.includes('>8') && ncPlain.includes('*5'), 'noColor >8 and *5 prefixes remain at 64x20');

  const ncEnv = renderBackgammon({ ...FIXTURES.backgammon, game: bgFixture(), selectedMove: 0 }, { cols: 80, rows: 24, env: { NO_COLOR: '1' } });
  assert.ok(!ncEnv.includes('\x1b'), 'env NO_COLOR=1 respected with zero SGR');

  // Compact renderer unchanged below 62x20 thresholds.
  const comp = renderBackgammon({ ...FIXTURES.backgammon, game: bgFixture() }, { cols: 50, rows: 16, noColor: true, env: {} });
  assertGrid(comp, 50, 16, 'compact 50x16');
  assert.ok(stripAnsi(comp).includes('Backgammon (compact)'), '50x16 uses unchanged compact renderer');
  const compBoundary = renderBackgammon({ ...FIXTURES.backgammon, game: bgFixture() }, { cols: 61, rows: 24, noColor: true, env: {} });
  assert.ok(stripAnsi(compBoundary).includes('Backgammon (compact)'), 'cols 61 (<62) uses compact renderer');
  const fullBoundary = renderBackgammon({ ...FIXTURES.backgammon, game: bgFixture() }, { cols: 62, rows: 20, noColor: true, env: {} });
  assert.ok(!stripAnsi(fullBoundary).includes('Backgammon (compact)'), '62x20 enters prototype full renderer');
  assertGrid(fullBoundary, 62, 20, 'full boundary 62x20');

  // Cube preview still overlays board when open in prototype full mode.
  const prevGame = {
    ...bgFixture(),
    cubeRules: { limit: 4, first: 'opening', funds: 'partial', timeout: 'cancel', seconds: 30, pause: 60, minimum: 1, unit: 'chips' },
    cubeAccount: { net: 0, liability: 100, stake: 100 },
    cubePreview: { add: [100, 100], ratios: [2, 2], pass: 100, liabilityNow: 100, liabilityAfter: 200, key: 'qk-preview-1', canOffer: true },
  };
  for (const [cols, rows] of [[80, 24], [100, 30], [64, 20]]) {
    for (const variant of [{}, { ascii: true }, { noColor: true }]) {
      const pv = renderBackgammon({ game: prevGame, cubePreviewOpen: true, statusLine: 'preview' }, { cols, rows, theme: 'Midnight', env: {}, ...variant });
      assertGrid(pv, cols, rows, `preview overlay ${cols}x${rows} ${JSON.stringify(variant)}`);
      const ps = stripAnsi(pv);
      assert.ok(ps.includes('Cube preview') && ps.includes('Pass (your net): +100') && ps.includes('Confirm'), 'preview rows rendered over board');
      if (variant.ascii) assertAsciiOnly(pv, 'preview ascii');
    }
  }
});

// ---------------------------------------------------------------------------
// Stage 9 (BUILD RUN 7b) — Chess board enlargement, piece icons & target markers
// ---------------------------------------------------------------------------
const CHESS_GLYPH_RE = /[\u2654-\u265f]/;
const { createChessScreen } = require('../tui/screens/chess.cjs');

function chessStateFixture(overrides = {}) {
  return {
    game: chessFixture(), gameId: 'ch_render_fixture',
    cursor: { dr: 6, dc: 4 }, selected: null, flipped: false,
    statusLine: 'White to move', inputMode: 'none', moveInput: '', chatInput: '',
    chat: { messages: [{ name: 'Bot', text: 'Good luck' }], canSend: true },
    ...overrides,
  };
}

function measureLeftBoardBox(out, ascii = false) {
  const plainLines = String(out).split('\n').map(l => stripAnsi(l));
  const tl = ascii ? '+' : '┌';
  const bl = ascii ? '+' : '└';
  const tr = ascii ? '+' : '┐';
  const topIdx = plainLines.findIndex(l => l.startsWith(tl) && l.includes('Board'));
  assert.ok(topIdx >= 0, 'board top border found at left edge');
  let botIdx = -1;
  for (let i = topIdx + 1; i < plainLines.length; i++) {
    if (plainLines[i].startsWith(bl)) botIdx = i;
  }
  assert.ok(botIdx > topIdx, 'board bottom border found below top border');
  const topLine = plainLines[topIdx];
  const trIdx = topLine.indexOf(tr, 1);
  assert.ok(trIdx > 0, 'board top-right corner found');
  return { width: visibleWidth(topLine.slice(0, trIdx + 1)), height: botIdx - topIdx + 1, topIdx, botIdx, plainLines };
}

test('Chess full 80x24 board box >=44 wide and >=14 rows tall, 5-wide cells, 2-line ranks, unicode rook/king glyphs + subline letters', () => {
  for (const variant of [{}, { noColor: true }, { theme: 'Amber', env: {} }]) {
    const out = renderChess(chessStateFixture(), { cols: 80, rows: 24, theme: 'Midnight', env: {}, ...variant });
    assertGrid(out, 80, 24, `chess 80x24 ${JSON.stringify(variant)}`);
    const box = measureLeftBoardBox(out, false);
    assert.ok(box.width >= 44, `board box visible width ${box.width} >= 44`);
    assert.ok(box.height >= 14, `board box height ${box.height} >= 14`);
    assert.equal(box.width, 46, 'board box width 46');
    assert.equal(box.height, 20, 'board box height 20 at 80x24 (2-line ranks fill main height)');

    const s = stripAnsi(out);
    for (const g of ['♜', '♖', '♔', '♚']) assert.ok(s.includes(g), `default mode contains unicode glyph ${g}`);
    // Rank 8 glyph line: topIdx + 2; check 5-column pitch between consecutive piece glyphs.
    const rank8 = box.plainLines[box.topIdx + 2];
    const firstGlyphCol = rank8.indexOf('♜');
    assert.ok(firstGlyphCol > 0, 'rank 8 black rook glyph present');
    const cols = [];
    let pos = 0;
    for (let i = 0; i < 8; i++) {
      const idx = rank8.indexOf(chessPieceGlyphAt(i), pos);
      assert.ok(idx >= firstGlyphCol, `glyph ${i} found in order on rank 8`);
      cols.push(idx);
      pos = idx + 1;
    }
    assert.deepEqual(cols.map((c, i) => i === 0 ? 0 : c - cols[i - 1]), [0, 5, 5, 5, 5, 5, 5, 5], 'glyph centers spaced 5 visible cols apart');
    // Subline directly below rank 8 carries piece letters K/Q/R/B/N/P by color (black back rank lowercase).
    const sub8 = box.plainLines[box.topIdx + 3];
    for (const ch of ['r', 'n', 'b', 'q', 'k']) assert.ok(sub8.includes(ch), `subline has letter ${ch}`);
    const sub1 = box.plainLines[box.botIdx - 2];
    for (const ch of ['R', 'N', 'B', 'Q', 'K']) assert.ok(sub1.includes(ch), `white subline has uppercase ${ch}`);
  }

  function chessPieceGlyphAt(i) { return ['♜', '♞', '♝', '♛', '♚', '♝', '♞', '♜'][i]; }
});

test('Chess ascii opt uses letters only with zero unicode chess glyphs; compact 50x16 default uses unicode in 3-char [glyph] cells', () => {
  for (const [cols, rows] of [[80, 24], [76, 22], [50, 16]]) {
    for (const theme of ['Midnight', 'Monochrome']) {
      const out = renderChess(chessStateFixture({ selected: 'e2' }), { cols, rows, ascii: true, theme, env: {} });
      assertGrid(out, cols, rows, `ascii ${cols}x${rows} ${theme}`);
      assertAsciiOnly(out, `ascii ${cols}x${rows} ${theme}`);
      assert.ok(!CHESS_GLYPH_RE.test(out), 'ascii mode contains zero unicode chess glyphs');
      const s = stripAnsi(out);
      for (const ch of ['K', 'Q', 'R', 'B', 'N', 'P', 'k', 'q', 'r']) assert.ok(s.includes(ch), `ascii letters present: ${ch}`);
    }
  }

  // Full ascii still has 5-wide cells and 2-line sublines at 80x24.
  const fullAscii = measureLeftBoardBox(renderChess(chessStateFixture(), { cols: 80, rows: 24, ascii: true, env: {} }), true);
  assert.ok(fullAscii.width >= 44 && fullAscii.height >= 14);

  // Compact default: unicode glyphs in 3-char [glyph] cells (no forced ASCII).
  const comp = renderChess(chessStateFixture(), { cols: 50, rows: 16, env: {} });
  assertGrid(comp, 50, 16, 'compact default 50x16');
  const compPlain = stripAnsi(comp);
  assert.ok(compPlain.includes('♜') && compPlain.includes('♔') && compPlain.includes('[♜]'), 'compact default contains unicode glyphs');
  assert.ok(!compPlain.includes('[r]'), 'compact default does not force ascii letters');
  const rank8Line = compPlain.split('\n').find(l => l.startsWith('8 '));
  const cells = rank8Line.match(/\[.\]/g) || [];
  assert.equal(cells.length, 8, '8 bracketed cells on compact rank 8');
  for (const c of cells) assert.equal(visibleWidth(c), 3, 'each compact cell is 3 visible chars');
  assert.deepEqual(cells, ['[♜]', '[♞]', '[♝]', '[♛]', '[♚]', '[♝]', '[♞]', '[♜]']);
});

test('Chess legal-target markers distinguish quiet, capture, cursor brackets and selected reverse', () => {
  const g = chessFixture();
  g.board = g.board.map(r => r.map(c => (c ? { ...c } : null)));
  g.board[4][5] = { type: 'n', color: 'b' }; // black knight on f4 -> capture target for e2 pawn fixture
  g.legal = [
    { from: 'e2', to: 'e3' }, { from: 'e2', to: 'e4' }, { from: 'e2', to: 'f4' },
    { from: 'a2', to: 'a3' },
  ];
  // Cursor on a2 (dr 6, dc 0), selected e2 -> e3 (quiet), e4 (quiet), f4 (capture) marked.
  const st = chessStateFixture({ game: g, cursor: { dr: 6, dc: 0 }, selected: 'e2' });
  for (const variant of [{}, { noColor: true }, { ascii: true }, { ascii: true, noColor: true }]) {
    const out = renderChess(st, { cols: 80, rows: 24, theme: 'Midnight', env: {}, ...variant });
    assertGrid(out, 80, 24, `legal markers ${JSON.stringify(variant)}`);
    const s = stripAnsi(out);
    assert.ok(s.includes('( . )'), `quiet target marker present (${JSON.stringify(variant)})`);
    const capMarker = variant.ascii ? '* n *' : '* ♞ *';
    assert.ok(s.includes(capMarker), `capture target marker ${capMarker} present (${JSON.stringify(variant)})`);
    assert.ok(s.includes('( . )') && capMarker && !capMarker.includes('('), 'capture marker differs from quiet marker');
    const curGlyph = variant.ascii ? '[ P ]' : '[ ♙ ]';
    assert.ok(s.includes(curGlyph), `cursor brackets cell ${curGlyph} present`);
    assert.ok(!curGlyph.includes('(') && !curGlyph.includes('*'), 'cursor brackets differ from target markers');
    assert.ok(s.includes('Legal from e2'), 'right column shows legal-from-selected box');
    if (!variant.ascii && !variant.noColor) assert.ok(out.includes('\x1b[7m'), 'selected square uses reverse video in color mode');
  }
  // Cursor standing on a legal target still leaves other targets marked and grid exact.
  const onTarget = renderChess(chessStateFixture({ game: g, cursor: { dr: 5, dc: 4 }, selected: 'e2' }), { cols: 76, rows: 22, noColor: true, env: {} });
  assertGrid(onTarget, 76, 22, 'cursor on target 76x22');
  assert.ok(stripAnsi(onTarget).includes('( . )') || stripAnsi(onTarget).includes('(   )'));
});

test('Chess exact grid at all tested sizes (full 76x22..120x40 and compact small sizes) and input/flip/chat states', () => {
  const sizes = [
    [120, 40], [100, 30], [80, 30], [80, 25], [80, 24], [76, 24], [76, 23], [76, 22],
    [75, 22], [70, 20], [50, 16], [40, 12], [36, 12], [30, 10], [20, 10],
  ];
  const variants = [{}, { ascii: true }, { noColor: true }, { ascii: true, noColor: true }];
  const states = [
    chessStateFixture(),
    chessStateFixture({ flipped: true, selected: 'e7', cursor: { dr: 1, dc: 4 } }),
    chessStateFixture({ inputMode: 'move', moveInput: 'e2e4' }),
    chessStateFixture({ inputMode: 'chat', chatInput: 'gl hf', game: null }),
  ];
  for (const [cols, rows] of sizes) {
    for (const variant of variants) {
      for (let si = 0; si < states.length; si++) {
        const out = renderChess(states[si], { cols, rows, theme: 'Midnight', env: {}, ...variant });
        const label = `chess ${cols}x${rows} st${si} ${JSON.stringify(variant)}`;
        assertGrid(out, cols, rows, label);
        if (variant.ascii) {
          assertAsciiOnly(out, label);
          assert.ok(!CHESS_GLYPH_RE.test(out), `${label}: no unicode chess glyphs in ascii`);
        }
      }
    }
  }
  // 76x22 full mode retains 5-wide cell pitch on rank glyph line.
  const b22 = measureLeftBoardBox(renderChess(chessStateFixture(), { cols: 76, rows: 22, env: {} }), false);
  const r8 = b22.plainLines[b22.topIdx + 2];
  const firstRook = r8.indexOf('♜');
  assert.ok(firstRook > 0 && r8.indexOf('♞', firstRook) - firstRook === 5, '76x22 keeps 5-wide cells');
});

test('Chess controller cursor/selection/flip/input/chat/Esc behavior unchanged (offline fake handle)', async () => {
  const g0 = chessFixture();
  const moved = [];
  const handle = {
    kind: 'chess', gameId: g0.id, store: { game: g0 },
    onState() { return () => {}; },
    syncLabel() { return 'REST'; },
    async load() { return { ok: true, game: g0 }; },
    async close() { handle.closed = (handle.closed || 0) + 1; },
    async getChat() { return { ok: true, messages: [], canSend: true }; },
    async sendChat(text) { return { ok: true, messages: [{ name: 'me', text }], canSend: true }; },
    async move(spec) { moved.push(spec); return { ok: true, game: { ...g0, version: g0.version + 1 } }; },
  };
  let lobbyCalls = 0;
  const ctx = {
    backend: { openChess: () => handle },
    requestRender() {},
    renderDefaults() { return { cols: 80, rows: 24, theme: 'Midnight', env: {} }; },
    async goLobby() { lobbyCalls++; },
  };
  const scr = createChessScreen(ctx, { handle, chatPollMs: 0 });
  try {
    assert.equal(scr.cursorSquare(), 'e2');
    await scr.handleKey({ name: 'enter' });
    assert.equal(scr.state.selected, 'e2', 'Enter selects cursor square');
    await scr.handleKey({ name: 'up' });
    assert.equal(scr.cursorSquare(), 'e3');
    await scr.handleKey({ name: 'enter' });
    assert.deepEqual(moved[0], { from: 'e2', to: 'e3', promotion: '' }, 'Enter on legal target moves selected->cursor');
    assert.equal(scr.state.selected, null, 'selection cleared after successful move');

    await scr.handleKey({ name: 'char', ch: 'v' });
    assert.equal(scr.state.flipped, true, 'v flips board');
    await scr.handleKey({ name: 'char', ch: 'V' });
    assert.equal(scr.state.flipped, false, 'V flips back');

    await scr.handleKey({ name: 'tab' });
    assert.equal(scr.state.inputMode, 'chat');
    await scr.handleKey({ name: 'char', ch: 'h' });
    assert.equal(scr.state.chatInput, 'h');
    await scr.handleKey({ name: 'esc' });
    assert.equal(scr.state.inputMode, 'none', 'Esc unfocuses chat first');
    assert.equal(lobbyCalls, 0);

    await scr.handleKey({ name: 'char', ch: 'm' });
    assert.equal(scr.state.inputMode, 'move');
    await scr.handleKey({ name: 'esc' });
    assert.equal(scr.state.inputMode, 'none', 'Esc cancels move input first');
    assert.equal(lobbyCalls, 0);

    await scr.handleKey({ name: 'esc' });
    assert.equal(lobbyCalls, 1, 'Esc outside input returns to lobby');
  } finally {
    await scr.close();
  }
});

// ---------------- Stratego (Stage 14 Run 13c) — REAL server view/store shape fixtures ----------------
// Shared builder's top-level view keys & board cell keys are cross-asserted against a live staging GET in
// test/stratego-staging.test.cjs (subtest 3). Positions are invented; NO chess {color:'w'} shape.

const { buildStrategoRealShapeFixture, strategoRealCell } = require('./helpers/stratego-real-shape-fixture.cjs');
function strategoActiveFixture() { return buildStrategoRealShapeFixture({ setup: false, seat: 0 }); }
function strategoSetupFixture(seat = 0) { return buildStrategoRealShapeFixture({ setup: true, seat }); }

function strategoFullCell(out, idx, flipped = false) {
  const lines = stripAnsi(String(out)).split('\n');
  const br = Math.floor(idx / 10), bc = idx % 10;
  const dr = flipped ? 9 - br : br;
  const dc = flipped ? 9 - bc : bc;
  const gLine = lines[2 + dr * 2];
  const sLine = lines[3 + dr * 2];
  assert.equal(gLine.slice(1, 3), String(10 - br).padStart(2, ' '), 'board glyph row rank label sanity');
  const start = 4 + dc * 5;
  return {
    glyph: gLine.slice(start, start + 5),
    sub: sLine.slice(start, start + 5),
    glyphCh: gLine[start + 2],
    subCh: sLine[start + 2],
  };
}

function strategoCompactCell(out, idx) {
  const lines = stripAnsi(String(out)).split('\n');
  const br = Math.floor(idx / 10), bc = idx % 10;
  const line = lines[2 + br];
  assert.equal(line.slice(0, 2), String(10 - br).padStart(2, ' '), 'compact row rank label sanity');
  const start = 3 + bc * 3;
  return line.slice(start, start + 3);
}

test('Stratego real-shape view fixture: own glyphs/letters, hidden enemy ?, lakes, quiet vs attack legal markers', () => {
  const g = strategoActiveFixture();
  assert.equal(g.board.length, 100);
  for (const c of g.board.filter(Boolean)) {
    assert.deepEqual(Object.keys(c).sort(), ['c', 'id', 'moved', 'revealed', 't'], 'exact real board cell keys, no color/type aliases');
    assert.ok(c.c === 0 || c.c === 1);
  }
  for (const lake of LAKES) assert.equal(g.board[lake], null, `lake ${lake} is null in real board`);
  assert.equal(LAKES.length, 8);

  // Full 80x24 and 100x30, unicode & ascii.
  for (const [cols, rows] of [[80, 24], [100, 30]]) {
    for (const variant of [{}, { ascii: true }]) {
      const out = renderStratego({ game: g, cursor: 87, selected: 84, statusLine: 'real shape' }, { cols, rows, env: {}, noColor: true, ...variant });
      assertGrid(out, cols, rows, `stratego ${cols}x${rows} ${JSON.stringify(variant)}`);
      if (variant.ascii) assertAsciiOnly(out, `stratego ascii ${cols}x${rows}`);

      // Own pieces at 84/90/94 (+ real Flag at 93): glyphs and subline letters both present.
      const c84 = strategoFullCell(out, 84);
      assert.equal(c84.glyphCh, variant.ascii ? 'T' : '○', 'own 84 Scout glyph visible (not empty / not ?)');
      assert.equal(c84.subCh, 'T', 'own 84 Scout letter T on subline');
      for (const idx of [90, 94]) {
        const c = strategoFullCell(out, idx);
        assert.equal(c.glyphCh, variant.ascii ? 'B' : '✖', `own ${idx} Bomb glyph visible`);
        assert.equal(c.subCh, 'B', `own ${idx} Bomb letter B`);
      }
      const c93 = strategoFullCell(out, 93);
      assert.equal(c93.glyphCh, variant.ascii ? 'F' : '⚑', 'own 93 Flag glyph visible');
      assert.equal(c93.subCh, 'F', 'own 93 Flag letter F');

      // Enemy unrevealed pieces: uniform ? glyph and blank subline (no rank letter leaked).
      for (const idx of [4, 14, 24, 35]) {
        const c = strategoFullCell(out, idx);
        assert.equal(c.glyph, '  ?  ', `unrevealed enemy ${idx} renders ?`);
        assert.equal(c.sub, '     ', `unrevealed enemy ${idx} subline has no type letter`);
      }

      // Lakes render water tiles at all 8 real lake indices.
      for (const lake of LAKES) {
        const c = strategoFullCell(out, lake);
        assert.equal(c.glyphCh, variant.ascii ? '~' : '≈', `lake ${lake} water glyph`);
        assert.equal(c.sub, '     ', `lake ${lake} blank subline`);
      }

      // Legal target markers: quiet ( ) vs attack * * vs cursor [ ] vs non-legal square (no wrapper).
      const q = strategoFullCell(out, 83);
      const atk = strategoFullCell(out, 85);
      assert.equal(q.glyph, '( . )', 'quiet legal target 83 uses ( ) around empty square');
      assert.equal(atk.glyph, variant.ascii ? '* J *' : '* ▲ *', 'attack legal target 85 uses * * around revealed enemy');
      assert.equal(atk.sub, '  J  ', 'revealed enemy attack target subline shows its letter');
      const cur = strategoFullCell(out, 87);
      assert.ok(cur.glyph[0] === '[' && cur.glyph[4] === ']', 'cursor uses [ ] distinct from quiet and attack');
      const nonLegal = strategoFullCell(out, 86);
      assert.ok(nonLegal.glyph[0] === ' ' && nonLegal.glyph[4] === ' ', 'non-legal adjacent 86 has no target marker');

      // Piece counts in right info box match exact real board counts (no own:0 and no 2-digit foe truncation).
      const expected = countPieces(g);
      assert.ok(expected.own > 0 && expected.enemy > 0);
      const infoLine = stripAnsi(out).split('\n').find(l => /own:\d+ foe:\d+/.test(l)) || '';
      const m = /own:(\d+) foe:(\d+)/.exec(infoLine);
      assert.ok(m, `info line has own/foe counts: ${infoLine}`);
      assert.equal(Number(m[1]), expected.own, 'info own count exact');
      assert.equal(Number(m[2]), expected.enemy, 'info foe count exact (untruncated 2-digit)');
      assert.equal(expected.lakes, 8);
    }
  }

  // Colored render emits SGR when env clean and still preserves markers once ANSI stripped.
  const savedNoColor = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  try {
    const colored = renderStratego({ game: g, cursor: 87, selected: 84 }, { cols: 100, rows: 30, theme: 'Midnight', env: {} });
    assert.ok(SGR_RE.test(colored), 'colored Stratego render emits SGR when NO_COLOR unset');
    assertGrid(colored, 100, 30, 'stratego colored 100x30');
  } finally {
    if (savedNoColor !== undefined) process.env.NO_COLOR = savedNoColor;
  }

  // Without selection, no target markers are drawn even for squares in view.legal.
  const noSel = renderStratego({ game: g, cursor: 87, selected: null }, { cols: 80, rows: 24, ascii: true, noColor: true, env: {} });
  assert.ok(strategoFullCell(noSel, 83).glyph[0] !== '(');
  assert.ok(strategoFullCell(noSel, 85).glyph[0] !== '*');
});

test('Stratego hidden-info guard + compact grids (64x20, 50x16) on real cell shape', () => {
  assert.equal(cellDisplayType({ id: '1:4', c: 1, t: null, revealed: false, moved: false }, 0), null);
  assert.equal(cellHiddenInfo({ id: '1:4', c: 1, t: null, revealed: false, moved: false }, 0), true);
  // Defense in depth: revealed===false suppresses t even if a caller handed a non-null t; own ignores revealed flag.
  assert.equal(cellDisplayType({ id: '1:4', c: 1, t: '10', revealed: false, moved: false }, 0), null);
  assert.equal(cellDisplayType(strategoRealCell(0, '2', 84, false), 0), '2');
  assert.equal(rankLetterSafe('F'), 'F');
  assert.equal(RANK_LETTER['10'], 'M');

  const g = strategoActiveFixture();
  const expected = countPieces(g);
  for (const [cols, rows] of [[64, 20], [50, 16]]) {
    for (const variant of [{}, { ascii: true }]) {
      const out = renderStratego({ game: g, cursor: 87, selected: 84 }, { cols, rows, env: {}, noColor: true, ...variant });
      assertGrid(out, cols, rows, `stratego compact ${cols}x${rows} ${JSON.stringify(variant)}`);
      if (variant.ascii) assertAsciiOnly(out, `stratego compact ascii ${cols}x${rows}`);
      assert.ok(strategoCompactCell(out, 4).includes('?'), 'compact hidden enemy ?');
      assert.equal(strategoCompactCell(out, 83), '(.)', 'compact quiet target (.)');
      assert.equal(strategoCompactCell(out, 85), variant.ascii ? '*J*' : '*▲*', 'compact attack target *J*');
      assert.ok(strategoCompactCell(out, 42).includes(variant.ascii ? '~' : '≈'), 'compact lake tile');
      if (cols === 64) {
        const plain = stripAnsi(out);
        assert.ok(plain.includes(`Own:${expected.own} Opp:${expected.enemy}`), 'compact summary has exact own/opp counts');
      }
    }
  }
});

function rankLetterSafe(t) {
  return RANK_LETTER[String(t)] || '?';
}

test('Stratego setup preset disclosure renders on real-shape setup view (seat 0 and seat 1)', () => {
  for (const [seat, coord, idx] of [[0, 'D1', 93], [1, 'G10', 6]]) {
    const g = strategoSetupFixture(seat);
    const out = renderStratego({ game: g, presetArmy: DEFAULT_ARMY.slice() }, { cols: 100, rows: 30, ascii: true, noColor: true, env: {} });
    assertGrid(out, 100, 30, `stratego setup 100x30 seat ${seat}`);
    assertAsciiOnly(out, `stratego setup ascii seat ${seat}`);
    assert.ok(out.includes('Manual placement: NOT implemented'), 'explicit manual placement disclosure');
    assert.ok(out.includes('Preset convenience only') && out.includes('NOT an auto-win claim'), 'not a web preset / not auto-win disclosure');
    assert.ok(out.includes(`Flag at ${coord} (idx ${idx})`), `Flag square ${coord} (idx ${idx}) for seat ${seat}`);
    assert.ok(out.includes('autoSetupAndReady'), 'preset autoSetupAndReady action shown');

    const compact64 = renderStratego({ game: g, presetArmy: DEFAULT_ARMY.slice() }, { cols: 64, rows: 20, ascii: true, noColor: true, env: {} });
    assertGrid(compact64, 64, 20, `stratego setup compact 64x20 seat ${seat}`);
    assertAsciiOnly(compact64, 'stratego setup compact ascii');
    assert.ok(compact64.includes('Preset DEFAULT_ARMY') && compact64.includes('manual placement n/a'), 'compact setup disclosure');
    assert.ok(compact64.includes('A') && compact64.includes('J'), 'compact setup keeps full A..J files (no clipped J)');
  }
});

test('Stratego full/compact breakpoints never clip board rows or columns (71x24, 72x23, 72x24, 64x20, 50x16)', () => {
  const active = strategoActiveFixture();
  for (const [cols, rows] of [[71, 24], [72, 23], [80, 23], [64, 24], [64, 20], [50, 16]]) {
    for (const isSetup of [false, true]) {
      const g = isSetup ? strategoSetupFixture(0) : active;
      const out = renderStratego({ game: g, cursor: 87, selected: isSetup ? null : 84 }, { cols, rows, ascii: true, noColor: true, env: {} });
      assertGrid(out, cols, rows, `${isSetup ? 'setup' : 'active'} boundary ${cols}x${rows}`);
      assertAsciiOnly(out, `boundary ${cols}x${rows}`);
    }
  }
  // Full breakpoint 72x24 active renders all 10 ranks including rank 1 glyph+subline and column J file letter.
  const f72 = renderStratego({ game: active, cursor: 87, selected: 84 }, { cols: 72, rows: 24, ascii: true, noColor: true, env: {} });
  const lines72 = stripAnsi(f72).split('\n');
  assert.equal(lines72.length, 24);
  const lastGlyph = strategoFullCell(f72, 90); // row 9 (rank 1) col A
  assert.equal(lastGlyph.glyphCh, 'B', '72x24 full renders rank 1 back-rank Bomb glyph at 90 (not clipped by box slice)');
  assert.ok(lines72[1].includes('J'), '72x24 full file header includes J');
  // Setup 80x24 full keeps manual-placement and non-auto-win disclosures intact.
  const s80 = renderStratego({ game: strategoSetupFixture(0) }, { cols: 80, rows: 24, ascii: true, noColor: true, env: {} });
  assert.ok(s80.includes('Manual placement: NOT implemented') && s80.includes('NOT an auto-win claim'), '80x24 full setup keeps all disclosures');
});

test('Stratego controller parses real store cells {c,t,revealed} for select/move, illegal 0-move guard, and u preset setup', async () => {
  const gActive = strategoActiveFixture();
  const moved = [];
  const handle = {
    gameId: gActive.id,
    store: { game: gActive },
    chatStore: { messages: [], canSend: true },
    on() {},
    removeListener() {},
    async getChat() { return { ok: true, messages: [], canSend: true }; },
    async move(from, to, opts) {
      moved.push({ from, to, gameId: opts && opts.gameId });
      const next = { ...handle.store.game, version: handle.store.game.version + 1, legal: [] };
      handle.store.game = next;
      return { ok: true, game: next };
    },
  };
  const scr = createStrategoScreen({ requestRender() {} }, { client: handle, chatPollMs: 0 });
  try {
    scr.state.cursor = 84;
    const sel = await scr.handleBoardEnter();
    assert.deepEqual(sel, { ok: true, selected: 84 }, 'Enter on real {c:0} own piece selects it (not not_own_piece)');
    assert.equal(scr.state.selected, 84);

    scr.state.cursor = 85;
    const mv = await scr.handleBoardEnter();
    assert.equal(mv.ok, true, `legal move 84->85 via controller succeeds: ${mv.error || ''}`);
    assert.deepEqual(moved, [{ from: 84, to: 85, gameId: gActive.id }], 'move sent integer from/to from view.legal');
    assert.equal(scr.state.selected, null);

    // Re-select 84 on fresh legal view then try non-legal target: 0 additional move calls.
    handle.store.game = gActive;
    scr.state.game = gActive;
    scr.state.cursor = 84;
    await scr.handleBoardEnter();
    scr.state.cursor = 86;
    const bad = await scr.handleBoardEnter();
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'illegal_target');
    assert.equal(moved.length, 1, 'illegal target sent 0 moves');
  } finally {
    await scr.close();
  }

  const gSetup = strategoSetupFixture(0);
  const gAfter = { ...strategoActiveFixture(), version: 3, id: gSetup.id };
  const setupCalls = [];
  const setupHandle = {
    gameId: gSetup.id,
    store: { game: gSetup },
    chatStore: { messages: [], canSend: true },
    on() {},
    removeListener() {},
    async getChat() { return { ok: true, messages: [], canSend: true }; },
    async autoSetupAndReady(army, opts) {
      setupCalls.push({ len: army.length, gameId: opts && opts.gameId });
      setupHandle.store.game = gAfter;
      return { ok: true, status: 'active', game: gAfter };
    },
  };
  const scr2 = createStrategoScreen({ requestRender() {} }, { client: setupHandle, chatPollMs: 0 });
  try {
    const r = await scr2.handleKey('u');
    assert.equal(r.ok, true, `u preset autoSetupAndReady ok: ${r && r.error}`);
    assert.deepEqual(setupCalls, [{ len: 40, gameId: gSetup.id }], 'u sent preset 40 army once for current gameId');
    assert.equal(scr2.state.game.status, 'active', 'screen applied returned active view');
    assert.ok(scr2.state.statusLine.includes('ACTIVE'), 'status line reports ACTIVE');
  } finally {
    await scr2.close();
  }
});

test('Midnight fills complete player cells and keeps both end points in view', () => {
  const state = { game: bgFixture(), viewMode: 'values' };
  for (const cols of [62, 65, 80, 110, 170]) {
    const grid = renderBackgammon(state, { cols, rows: 24, theme: 'Midnight', env: {} });
    assertGrid(grid, cols, 24, 'Midnight ' + cols);
    const lines = grid.split('\n');
    const labels = stripAnsi(lines[cols >= 110 ? 5 : 3]);
    assert.match(labels, /13.*BAR.*24/);
    assert.match(stripAnsi(lines[cols >= 110 ? 17 : 15]), /12.*>8.*BAR.*\*5.*\s1\s/);
    assert.match(grid, /48;5;221m *X- /);
    assert.match(grid, /48;5;81m *O- /);
    assert.match(lines[cols >= 110 ? 17 : 15], /48;5;114m *>8 /);
  }
});

test('Full console keeps game details, board, legal moves, chat and footer visible', () => {
  const state = {game:bgFixture(), statusLine:'Loaded v4', chat:[{name:'Bot',text:'Hello '.repeat(16)+'end_of_chat'}]};
  for (const [cols,rows] of [[110,24],[120,30],[230,74]]) {
    const out = renderBackgammon(state,{cols,rows,ascii:true,noColor:true});
    assertGrid(out, cols, rows, 'wide table');
    for (const label of ['Game bg_render_fixture','Board (points 1-24)','Legal (4)','Table chat (1)','end_of_chat','Status: Loaded v4','Esc Lobby','Q Quit']) assert.ok(out.includes(label),label);
    assert.ok(out.split('\n')[rows-1].includes('Tab Chat'));
  }
});
