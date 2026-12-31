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
