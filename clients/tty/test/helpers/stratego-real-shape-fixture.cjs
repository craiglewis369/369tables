'use strict';
// Shared sanitized REAL-shape Stratego view fixture for tui-render.test.cjs and stratego-staging.test.cjs.
// Structure (top-level view keys, cell keys/types, player/legal shapes) copied from authoritative loopback staging
// GET /api/369tables/stratego/:id captured in Run 13c (see test-results/stratego-staging.json realViewShape and build note).
// Board positions and string id values are INVENTED for render assertions; NO chess {color:'w'}/{type} board cells.
// Importing this module touches 0 sockets, timers, or files.

const { DEFAULT_ARMY, TYPES, homeIndices } = require('../../stratego-core.cjs');

function strategoRealCell(c, t, idx, revealed = false, moved = false) {
  return { id: `${c}:${idx}`, c, t, revealed, moved };
}

function buildStrategoRealShapeFixture(opts = {}) {
  const isSetup = opts.setup === true;
  const seat = Number(opts.seat) === 1 ? 1 : 0;
  const board = new Array(100).fill(null);
  const home0 = homeIndices(0);
  home0.forEach((sq, n) => { board[sq] = strategoRealCell(0, DEFAULT_ARMY[n], sq, false, false); });
  const home1 = homeIndices(1);
  home1.forEach((sq) => { board[sq] = strategoRealCell(1, null, sq, false, false); });

  // Invented positions for targeted assertions: 84 own Scout adjacent to 83 empty quiet target and 85 revealed foe;
  // 90 & 94 own Bombs (Ember probe indices with real shape); 93 real preset Flag square D1.
  board[83] = null;
  board[84] = strategoRealCell(0, '2', 84, false, false);
  board[85] = strategoRealCell(1, '7', 85, true, false);
  board[90] = strategoRealCell(0, 'B', 90, false, false);
  board[94] = strategoRealCell(0, 'B', 94, false, false);
  board[93] = strategoRealCell(0, 'F', 93, false, false);

  const values = {};
  for (const [k, v] of Object.entries(TYPES)) values[k] = Number(v.value);

  // Real players array is ordered by seat: players[0].c === 0, players[1].c === 1.
  const players = [
    {
      name: 'PlayerZero',
      c: 0,
      armyAppearance: { style: 'original', color: 'red', ref: 'original-red' },
      isBot: false,
      networkId: 'fixture-p0-network',
      reserve: 0,
      earned: 0,
      returned: 0,
      funded: 0,
      ready: isSetup ? seat === 1 : true,
    },
    {
      name: 'Vanguard',
      c: 1,
      armyAppearance: { style: 'original', color: 'blue' },
      isBot: true,
      reserve: 0,
      earned: 0,
      returned: 0,
      funded: 0,
      ready: isSetup ? seat === 0 : true,
    },
  ];

  return {
    turnLimit: 0,
    turnDeadline: null,
    clockServerNow: 1798793176000,
    private: false,
    invitedUsers: [],
    id: isSetup ? 'stratego_setup_fixture' : 'stratego_realshape_fixture',
    version: 5,
    status: isSetup ? 'setup' : 'active',
    mode: 'stratego',
    practice: true,
    buyIn: 0,
    bonus: 0,
    seat,
    players,
    turn: 0,
    createdAt: 1798793175000,
    values,
    board,
    legal: isSetup ? [] : [{ from: 84, to: 83 }, { from: 84, to: 85 }],
    captured: [],
    ply: isSetup ? 0 : 4,
    drawOffer: null,
    readyAt: 0,
    serverNow: 1798793176000,
    bank: 25000,
    lastTurn: null,
  };
}

module.exports = { buildStrategoRealShapeFixture, strategoRealCell };
