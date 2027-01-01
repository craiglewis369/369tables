'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const { visibleWidth, stripAnsi } = require('../tui/ansi.cjs');
const { renderLogin } = require('../tui/screens/login.cjs');
const { renderLobby } = require('../tui/screens/lobby.cjs');
const { renderBackgammon } = require('../tui/screens/backgammon.cjs');
const { renderChess } = require('../tui/screens/chess.cjs');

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
  login: { phase: 'username', usernameInput: 'player', passwordLen: 4, serverUrl: 'https://369tables.app', statusMessage: 'Ready' },
  lobby: {
    account: { username: 'player', displayName: 'Player' }, bankBalance: 1250, bank: { balance: 1250, currency: 'credits' },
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

const { createBackgammonScreen, cubeLineText } = require('../tui/screens/backgammon.cjs');

test('Backgammon Cube line renders value, owner, pending offer by whom in 80x24 and 50x16 ascii/noColor grids', () => {
  const base = bgFixture();

  const plain = renderBackgammon({ game: base, statusLine: 'Ready' }, { cols: 80, rows: 24, ascii: true, noColor: true, theme: 'Midnight', env: {} });
  assertGrid(plain, 80, 24, 'bg cube default 80x24');
  assertAsciiOnly(plain, 'bg cube default 80x24');
  assert.ok(stripAnsi(plain).includes('Cube: 1 centered'));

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

  await scr.handleKey({ name: 'char', ch: 'd' });
  assert.equal(handle.calls.double, 1);
  assert.ok(scr.state.statusLine.includes('Double offered'), scr.state.statusLine);
  assert.ok(scr.state.statusLine.includes('cube='), scr.state.statusLine);

  handle.replies.double = { ok: false, status: 409, error: 'cannot_double', raw: { ok: false, error: 'cannot_double' } };
  await scr.handleKey({ name: 'char', ch: 'd' });
  assert.equal(handle.calls.double, 2);
  assert.equal(scr.state.statusLine, 'Double failed: cannot_double');
  const rendered = scr.render({ cols: 80, rows: 24, ascii: true, noColor: true });
  assertGrid(rendered, 80, 24, 'bg status error 80x24');
  assert.ok(stripAnsi(rendered).includes('Status: Double failed: cannot_double'));

  handle.replies.acceptDouble = { ok: false, status: 409, error: 'no_double_offer', raw: { ok: false, error: 'no_double_offer' } };
  await scr.handleKey({ name: 'char', ch: 'a' });
  assert.equal(handle.calls.acceptDouble, 1);
  assert.equal(scr.state.statusLine, 'Accept failed: no_double_offer');

  handle.replies.acceptDouble = { ok: true, game: { ...handle.store.game, cube: 2, cubeOwner: 1, doubleOffer: null, version: 10 } };
  const ra = await scr.acceptDouble();
  assert.equal(ra.ok, true);
  assert.equal(handle.calls.acceptDouble, 2);
  assert.ok(scr.state.statusLine.includes('Double accepted') && scr.state.statusLine.includes('cube=2'), scr.state.statusLine);

  handle.replies.declineDouble = { ok: false, status: 409, error: 'no_double_offer', raw: { ok: false, error: 'no_double_offer' } };
  await scr.handleKey({ name: 'char', ch: 'x' });
  assert.equal(handle.calls.declineDouble, 1);
  assert.equal(scr.state.statusLine, 'Decline failed: no_double_offer');

  handle.replies.declineDouble = { ok: true, game: { ...handle.store.game, status: 'finished', winner: 0, doubleOffer: null, version: 11 } };
  const rx = await scr.declineDouble();
  assert.equal(rx.ok, true);
  assert.equal(handle.calls.declineDouble, 2);
  assert.ok(scr.state.statusLine.includes('finished') && scr.state.statusLine.includes('winner=0'), scr.state.statusLine);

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

  await scr.handleKey({ name: 'esc' });
  assert.equal(handle.calls.close, 1);
  assert.equal(lobbyCalls, 1);
  assert.ok(renders > 0);
});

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

  const fullAscii = measureLeftBoardBox(renderChess(chessStateFixture(), { cols: 80, rows: 24, ascii: true, env: {} }), true);
  assert.ok(fullAscii.width >= 44 && fullAscii.height >= 14);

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
  g.board[4][5] = { type: 'n', color: 'b' };
  g.legal = [
    { from: 'e2', to: 'e3' }, { from: 'e2', to: 'e4' }, { from: 'e2', to: 'f4' },
    { from: 'a2', to: 'a3' },
  ];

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
