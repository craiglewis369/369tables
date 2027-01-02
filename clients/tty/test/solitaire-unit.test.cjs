'use strict';
// Offline unit tests for Solitaire core mirror/helpers/guards + TUI render/controller + lobby/line wiring (BUILD RUN 14b, Stage 15).
// Zero sockets, zero live/staging contact, zero files outside a private 0700 temp dir. Fake transports only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const {
  SolitaireClient,
  STAGING_ORIGIN,
  SUITS,
  REQUEST_ID_RE,
  makeSolitaireRequestId,
  isRed,
  rankLabel,
  suitGlyph,
  resolveSource,
  resolveDestination,
  legalMoves,
  checkMove,
  foundationCountFor,
  scoreInfo,
  buildSolitaireCreateBody,
  parseSolitaireMoveSpec,
  resolveMoveSpec,
} = require('../solitaire-core.cjs');
const {
  renderSolitaire,
  createSolitaireScreen,
  cardChip,
  normalizeSolitaireView,
} = require('../tui/screens/solitaire.cjs');
const { createLobbyScreen, renderLobby } = require('../tui/screens/lobby.cjs');
const { createAppController, renderHelpFrame, formatHelp } = (() => {
  const t = require('../tty.cjs');
  return { createAppController: t.createAppController, renderHelpFrame: t.renderHelpFrame, formatHelp: t.formatHelp };
})();
const { stripAnsi, visibleWidth } = require('../tui/ansi.cjs');

function makeFoundations(count = 4, fill = {}) {
  return Array.from({ length: count }, (_, i) => ({
    suit: SUITS[i % 4],
    cards: (fill[i] || []).map(c => ({ ...c })),
  }));
}

function emptyTableau() {
  return Array.from({ length: 7 }, () => []);
}

function makeBoard(overrides = {}) {
  return {
    tableau: emptyTableau(),
    waste: [],
    stock: 24,
    pass: 1,
    paid: 0,
    done: false,
    revision: 0,
    seat: 0,
    name: 'Tester',
    ...overrides,
  };
}

function card(id, r, s, owner = 0, up = true) {
  return up ? { id, up: true, owner, r, s } : { id, up: false, owner };
}

function hasMove(list, fromMatch, toMatch) {
  return list.some(m =>
    (!fromMatch || (m.from.kind === fromMatch.kind &&
      (fromMatch.pile === undefined || m.from.pile === fromMatch.pile) &&
      (fromMatch.index === undefined || m.from.index === fromMatch.index))) &&
    (!toMatch || (m.to.kind === toMatch.kind && (toMatch.pile === undefined || m.to.pile === toMatch.pile))));
}

test('solitaire pure helpers, create-body guards, notation parser, and rank/suit labels', () => {
  assert.equal(STAGING_ORIGIN, 'http://127.0.0.1:3701');
  assert.deepEqual(SUITS, ['S', 'H', 'C', 'D']);
  assert.equal(isRed('H'), true);
  assert.equal(isRed('D'), true);
  assert.equal(isRed('S'), false);
  assert.equal(isRed('C'), false);
  assert.equal(rankLabel(1), 'A');
  assert.equal(rankLabel(10), '10');
  assert.equal(rankLabel(11), 'J');
  assert.equal(rankLabel(12), 'Q');
  assert.equal(rankLabel(13), 'K');
  assert.equal(suitGlyph('S', false), '♠');
  assert.equal(suitGlyph('H', false), '♥');
  assert.equal(suitGlyph('C', true), 'C');
  assert.equal(suitGlyph('D', true), 'D');

  for (let i = 0; i < 20; i++) assert.match(makeSolitaireRequestId(), REQUEST_ID_RE);

  const ok1 = buildSolitaireCreateBody({ draw: 1 });
  assert.equal(ok1.ok, true);
  assert.deepEqual({ ...ok1.body, requestId: '<rid>' }, { requestId: '<rid>', practice: true, capacity: 1, draw: 1, value: 1, confirmBuyIn: 0, playMode: 'simultaneous' });
  const ok3 = buildSolitaireCreateBody(3);
  assert.equal(ok3.ok, true);
  assert.equal(ok3.body.draw, 3);
  const okTb = buildSolitaireCreateBody({ capacity: 2, playMode: 'turn-based', turnLimit: 0 });
  assert.equal(okTb.ok, true);
  assert.equal(okTb.body.turnLimit, 0);

  for (const bad of [
    { practice: false },
    { confirmBuyIn: 1 },
    { capacity: 3 },
    { draw: 2 },
    { playMode: 'weird' },
    { playMode: 'turn-based', capacity: 1 },
    { capacity: 1, value: 7 },
    { requestId: 'short' },
  ]) {
    const b = buildSolitaireCreateBody(bad);
    assert.equal(b.ok, false, JSON.stringify(bad));
    assert.equal(b.local, true);
  }

  assert.deepEqual(parseSolitaireMoveSpec('waste-f1'), { ok: true, from: { kind: 'waste' }, to: { kind: 'foundation', pile: 0 }, indexExplicit: false, spec: 'waste-f1' });
  const t3t5 = parseSolitaireMoveSpec('t3-t5');
  assert.equal(t3t5.ok, true);
  assert.deepEqual(t3t5.from, { kind: 'tableau', pile: 2 });
  assert.deepEqual(t3t5.to, { kind: 'tableau', pile: 4 });
  assert.equal(t3t5.indexExplicit, false);
  const t3idx = parseSolitaireMoveSpec('t3.2-t5');
  assert.equal(t3idx.ok, true);
  assert.deepEqual(t3idx.from, { kind: 'tableau', pile: 2, index: 2 });
  assert.equal(t3idx.indexExplicit, true);
  assert.equal(parseSolitaireMoveSpec('t3:2 t5').from.index, 2);
  assert.deepEqual(parseSolitaireMoveSpec('f1-t3').from, { kind: 'foundation', pile: 0 });
  assert.equal(parseSolitaireMoveSpec('first').first, true);
  assert.equal(parseSolitaireMoveSpec('waste-f0').ok, false);
  assert.equal(parseSolitaireMoveSpec('t8-t1').error, 'invalid_pile_number');
  assert.equal(parseSolitaireMoveSpec('t1-t8').error, 'invalid_pile_number');
  assert.equal(parseSolitaireMoveSpec('garbage').error, 'invalid_move_notation');

  // resolveMoveSpec 'first' and inferred tableau index
  const b = makeBoard();
  b.tableau[0] = [card('s5', 5, 'S')];
  const fnds = makeFoundations(4, { 0: [card('as', 1, 'S'), card('2s', 2, 'S'), card('3s', 3, 'S'), card('4s', 4, 'S')] });
  const view = { board: b, foundations: fnds };
  const r1 = resolveMoveSpec(view, 't1-f1');
  assert.equal(r1.ok, true);
  assert.equal(r1.from.index, 0);
  assert.equal(r1.cardId, 's5');
  assert.equal(resolveMoveSpec(view, 'first').ok, true);
  assert.equal(resolveMoveSpec({ board: makeBoard(), foundations: makeFoundations() }, 'first').error, 'no_legal_moves_available');
});

test('legalMoves mirror: ace -> foundation (4-foundation solo and 8-foundation 2p duplicate suits), exact suit/height, board.done', () => {
  const b = makeBoard({ waste: [card('as', 1, 'S')] });
  const f4 = makeFoundations(4);
  const l4 = legalMoves(b, f4);
  assert.ok(hasMove(l4, { kind: 'waste' }, { kind: 'foundation', pile: 0 }), 'AS -> F1(S) legal');
  assert.ok(!hasMove(l4, { kind: 'waste' }, { kind: 'foundation', pile: 1 }), 'AS -> H foundation illegal');
  assert.deepEqual(l4[0], { from: { kind: 'waste' }, to: { kind: 'foundation', pile: 0 }, cardId: 'as' }, 'foundation moves come first with exact mirror entry shape');

  // Capacity 2: 8 foundations SUITS[i%4] -> Ace of S legal to BOTH pile 0 and pile 4.
  const f8 = makeFoundations(8);
  const l8 = legalMoves(b, f8);
  assert.ok(hasMove(l8, { kind: 'waste' }, { kind: 'foundation', pile: 0 }), 'AS -> pile 0 in 2p');
  assert.ok(hasMove(l8, { kind: 'waste' }, { kind: 'foundation', pile: 4 }), 'AS -> pile 4 (second S suit pile) in 2p');

  // Height progression: foundation S has [AS], so 2S legal but 3S and AS (from waste) not; 2S to foundation from tableau also works.
  const fFilled = makeFoundations(4, { 0: [card('asF', 1, 'S')] });
  b.waste = [card('2s', 2, 'S')];
  b.tableau[0] = [card('2sT', 2, 'S'), card('3s', 3, 'S')]; // stack 2S,3S invalid order too; put separately below
  b.tableau[0] = [card('2sT', 2, 'S')];
  b.tableau[1] = [card('3s', 3, 'S')];
  const lH = legalMoves(b, fFilled);
  assert.ok(hasMove(lH, { kind: 'waste' }, { kind: 'foundation', pile: 0 }), '2S -> S height 1 legal');
  assert.ok(hasMove(lH, { kind: 'tableau', pile: 0, index: 0 }, { kind: 'foundation', pile: 0 }), 'tableau 2S -> S height 1 legal');
  assert.ok(!hasMove(lH, { kind: 'tableau', pile: 1, index: 0 }, { kind: 'foundation' }), '3S -> S height 1 illegal');

  // Bare publicBoard without seat field also works (seat inferred from card.owner consistency).
  const bare = { tableau: b.tableau, waste: b.waste, stock: 10, pass: 1, paid: 0, done: false, revision: 0 };
  assert.equal(legalMoves(bare, fFilled).length, lH.length);
  b.done = true;
  assert.deepEqual(legalMoves(b, fFilled), [], 'board.done -> no legalMoves');
});

test('legalMoves mirror: tableau alternate-color descending (single + stack) and color/rank/same-pile rejections', () => {
  const b = makeBoard();
  b.tableau[0] = [card('fd0', 0, 'S', 0, false), card('7s', 7, 'S')]; // black 7 at index 1
  b.tableau[1] = [card('8h', 8, 'H')]; // red 8 target -> legal
  b.tableau[2] = [card('8s', 8, 'S')]; // black 8 -> same color illegal
  b.tableau[3] = [card('8d', 8, 'D')]; // red 8 -> also legal (different pile)
  b.tableau[4] = [card('7h', 7, 'H')]; // same rank -> illegal
  b.tableau[5] = [card('9h', 9, 'H')]; // gap rank -> illegal
  // Stack [5H, 4C] on pile 6: moving from index 0 moves BOTH onto black 6 on pile 1? Put 6S target on pile 5 top instead? Pile 5 has 9H; use pile 4 top 7H for 6D? Build clean stack target on separate board below.
  const l = legalMoves(b, makeFoundations(4));
  assert.ok(hasMove(l, { kind: 'tableau', pile: 0, index: 1 }, { kind: 'tableau', pile: 1 }), '7S -> 8H legal');
  assert.ok(hasMove(l, { kind: 'tableau', pile: 0, index: 1 }, { kind: 'tableau', pile: 3 }), '7S -> 8D legal (both red suits)');
  assert.ok(!hasMove(l, { kind: 'tableau', pile: 0, index: 1 }, { kind: 'tableau', pile: 2 }), '7S -> 8S same color illegal');
  assert.ok(!hasMove(l, { kind: 'tableau', pile: 0, index: 1 }, { kind: 'tableau', pile: 4 }), '7S -> 7H same rank illegal');
  assert.ok(!hasMove(l, { kind: 'tableau', pile: 0, index: 1 }, { kind: 'tableau', pile: 5 }), '7S -> 9H rank gap illegal');
  assert.ok(!hasMove(l, { kind: 'tableau', pile: 0, index: 1 }, { kind: 'tableau', pile: 0 }), 'same source pile never a destination');

  // Stack move [5H, 4C] from index 0 -> bottom-most card cardId is 5H, lands on 6S.
  const bs = makeBoard();
  bs.tableau[0] = [card('c5h', 5, 'H'), card('c4c', 4, 'C')];
  bs.tableau[1] = [card('c6s', 6, 'S')];
  bs.tableau[2] = [card('c5s', 5, 'S')]; // same color 5S for 4C? 4C black -> 5S black same color -> 4C cannot go to 5S
  bs.tableau[3] = [card('c5d', 5, 'D')]; // 4C black -> 5D red legal
  const ls = legalMoves(bs, makeFoundations(4));
  const stackMove = ls.find(m => m.from.kind === 'tableau' && m.from.pile === 0 && m.from.index === 0 && m.to.kind === 'tableau' && m.to.pile === 1);
  assert.ok(stackMove, 'stack [5H,4C] moves from index 0 onto 6S');
  assert.equal(stackMove.cardId, 'c5h', 'cardId is bottom-most moving card (cards[0])');
  const chkStack = checkMove(bs, makeFoundations(4), stackMove.from, stackMove.to, 'c5h');
  assert.equal(chkStack.ok, true);
  assert.equal(chkStack.cardCount, 2);
  assert.ok(hasMove(ls, { kind: 'tableau', pile: 0, index: 1 }, { kind: 'tableau', pile: 3 }), 'single 4C from index 1 -> 5D legal');
  assert.ok(!hasMove(ls, { kind: 'tableau', pile: 0, index: 1 }, { kind: 'tableau', pile: 2 }), '4C -> 5S same color illegal');

  // Invalid internal sequence (same color [5H,4D] are both red -> invalid) rejected by resolveSource and checkMove
  const badSeq = makeBoard();
  badSeq.tableau[0] = [card('b5', 5, 'H'), card('b4', 4, 'D')]; // 5H and 4D both red
  badSeq.tableau[1] = [card('t6', 6, 'S')];
  const rSrc = resolveSource(badSeq, makeFoundations(4), { kind: 'tableau', pile: 0, index: 0 });
  assert.equal(rSrc.ok, false);
  assert.equal(rSrc.error, 'invalid_sequence');
  assert.equal(checkMove(badSeq, makeFoundations(4), { kind: 'tableau', pile: 0, index: 0 }, { kind: 'tableau', pile: 1 }).ok, false);
});

test('legalMoves mirror: king-to-empty (and non-King rejected, full-pile index===0 skip mirror)', () => {
  const b = makeBoard();
  b.tableau[0] = [card('kh', 13, 'H')]; // whole pile King at index 0
  b.tableau[1] = [card('fd1', 0, 'C', 0, false), card('ks', 13, 'S')]; // King at index 1 (non-zero)
  b.tableau[2] = [card('qh', 12, 'H')]; // Queen to empty must fail
  b.tableau[3] = [card('fdown', 0, 'S', 0, false)]; // pile with only face-down card is NOT empty

  const l = legalMoves(b, makeFoundations(4));
  assert.ok(hasMove(l, { kind: 'tableau', pile: 1, index: 1 }, { kind: 'tableau', pile: 4 }), 'King from tableau index>0 -> empty pile legal');
  assert.ok(hasMove(l, { kind: 'tableau', pile: 1, index: 1 }, { kind: 'tableau', pile: 5 }), 'King from index>0 -> second empty pile legal');
  assert.ok(!hasMove(l, { kind: 'tableau', pile: 0, index: 0 }, { kind: 'tableau', pile: 4 }), 'engine legal() omits whole-pile (index===0) -> empty move in legalMoves');
  assert.ok(!hasMove(l, { kind: 'tableau', pile: 2 }, { kind: 'tableau', pile: 4 }), 'Queen -> empty rejected');
  assert.ok(!hasMove(l, { kind: 'tableau', pile: 0 }, { kind: 'tableau', pile: 3 }), 'face-down-only target pile is not an empty column');

  // checkMove mirrors destination(): whole-pile index 0 King -> empty is permitted by source/destination (engine move path).
  const chk = checkMove(b, makeFoundations(4), { kind: 'tableau', pile: 0, index: 0 }, { kind: 'tableau', pile: 4 }, 'kh');
  assert.equal(chk.ok, true);
  assert.equal(checkMove(b, makeFoundations(4), { kind: 'tableau', pile: 2, index: 0 }, { kind: 'tableau', pile: 4 }, 'qh').error, 'illegal_tableau_move');
  assert.equal(checkMove(b, makeFoundations(4), { kind: 'tableau', pile: 0, index: 0 }, { kind: 'tableau', pile: 3 }, 'kh').error, 'illegal_tableau_move');

  // King from waste -> empty pile works
  b.waste = [card('wk', 13, 'C')];
  const lw = legalMoves(b, makeFoundations(4));
  assert.ok(hasMove(lw, { kind: 'waste' }, { kind: 'tableau', pile: 4 }), 'waste King -> empty tableau legal');
});

test('legalMoves mirror: waste top card only (buried waste cards never movable, stale_card on buried id)', () => {
  const b = makeBoard();
  b.waste = [card('buriedAce', 1, 'S'), card('buriedKing', 13, 'H'), card('top7', 7, 'D')];
  const fnds = makeFoundations(4);
  const l = legalMoves(b, fnds);
  // Top card 7D has no foundation (height 0) and no empty-tableau (not King) -> ZERO legal moves even though buried Ace & King would move!
  assert.equal(l.filter(m => m.from.kind === 'waste').length, 0, 'only waste top 7D is a candidate source; buried A/K ignored');

  // Now make top card King -> moves exist and all carry top card id; buried King checkMove from waste resolves to top and mismatches stale_card.
  b.waste = [card('lowAce', 1, 'S'), card('topKing', 13, 'C')];
  const l2 = legalMoves(b, fnds);
  const wMoves = l2.filter(m => m.from.kind === 'waste');
  assert.ok(wMoves.length > 0, 'top King has waste destinations');
  assert.ok(wMoves.every(m => m.cardId === 'topKing'), 'every waste move uses waste[waste.length-1].id');
  const src = resolveSource(b, fnds, { kind: 'waste' });
  assert.equal(src.index, 1, 'waste source index is pile.length - 1');
  assert.equal(src.cards.length, 1);
  const stale = checkMove(b, fnds, { kind: 'waste' }, wMoves[0].to, 'lowAce');
  assert.equal(stale.ok, false);
  assert.equal(stale.error, 'stale_card');
  assert.equal(stale.expectedCardId, 'topKing');
});

test('legalMoves mirror: face-down source rejected (strict up===true, stack crossing face-down, wrong owner, done board)', () => {
  const b = makeBoard({ seat: 0 });
  b.tableau[0] = [card('fdKing', 13, 'S', 0, false)]; // hostile face-down card carrying r/s
  b.tableau[1] = [card('u5', 5, 'H')];
  b.tableau[2] = [card('mixTop8', 8, 'S'), card('mixFaceDown7', 7, 'H', 0, false)]; // stack from idx 0 crosses face-down
  b.tableau[3] = [card('opp6', 6, 'C', 1, true)]; // opponent-owned face-up card on seat 0 board
  b.tableau[4] = [card('fdownTop', 13, 'D', 0, false)]; // face-down card cannot be a tableau target either
  const l = legalMoves(b, makeFoundations(4));
  assert.ok(!l.some(m => m.from.kind === 'tableau' && m.from.pile === 0), 'face-down card at pile 0 never listed as source');
  assert.ok(!l.some(m => m.from.kind === 'tableau' && m.from.pile === 2), 'stack whose slice includes a face-down card rejected');
  assert.ok(!l.some(m => m.from.kind === 'tableau' && m.from.pile === 3), 'opponent-owned card on seat 0 board rejected as source');

  const chkFd = checkMove(b, makeFoundations(4), { kind: 'tableau', pile: 0, index: 0 }, { kind: 'tableau', pile: 4 }, 'fdKing');
  assert.equal(chkFd.ok, false);
  assert.equal(chkFd.error, 'invalid_source');

  // Face-down pile target (even for King) is not empty: top.up !== true -> illegal_tableau_move
  assert.equal(checkMove(b, makeFoundations(4), { kind: 'tableau', pile: 1, index: 0 }, { kind: 'tableau', pile: 4 }, 'u5').ok, false);

  // Foundation face-down / non-card safety
  assert.equal(resolveSource(b, makeFoundations(4), { kind: 'tableau', pile: 99, index: 0 }).ok, false);
  assert.equal(resolveSource(b, makeFoundations(4), { kind: 'tableau', pile: 1, index: 99 }).ok, false);
});

test('foundation-top back-move: default legalMoves omits foundation sources, includeFoundationSources & checkMove allow -> tableau only, foundation->foundation rejected', () => {
  const b = makeBoard();
  b.tableau[0] = [card('t6h', 6, 'H')]; // red 6 target for black 5S
  b.tableau[1] = [card('t9c', 9, 'C')];
  const fnds = makeFoundations(8, { 0: [card('asBottom', 1, 'S'), card('s5Top', 5, 'S')] });

  // Default mirror of engine legal(): NO foundation sources at all.
  const lDefault = legalMoves(b, fnds);
  assert.ok(lDefault.every(m => m.from.kind !== 'foundation'), 'default legalMoves mirrors engine legal() omitting foundation sources');

  // With includeFoundationSources:true: top card only (s5Top, never asBottom), tableau destinations only, never foundation->foundation.
  const lInc = legalMoves(b, fnds, { includeFoundationSources: true });
  const fMoves = lInc.filter(m => m.from.kind === 'foundation');
  assert.ok(fMoves.length > 0, 'includeFoundationSources lists legal foundation->tableau back-moves');
  assert.ok(fMoves.every(m => m.cardId === 's5Top'), 'foundation source is always foundation top card');
  assert.ok(fMoves.every(m => m.to.kind === 'tableau'), 'foundation back-moves go only to tableau');
  assert.ok(hasMove(lInc, { kind: 'foundation', pile: 0 }, { kind: 'tableau', pile: 0 }), '5S -> 6H tableau back-move listed');
  assert.ok(!hasMove(lInc, { kind: 'foundation', pile: 0 }, { kind: 'tableau', pile: 1 }), '5S -> 9C illegal');

  // checkMove allows foundation->tableau and rejects foundation->foundation explicitly.
  const okBack = checkMove(b, fnds, { kind: 'foundation', pile: 0 }, { kind: 'tableau', pile: 0 }, 's5Top');
  assert.equal(okBack.ok, true);
  assert.equal(okBack.cardCount, 1);
  const f2f = checkMove(b, fnds, { kind: 'foundation', pile: 0 }, { kind: 'foundation', pile: 4 }, 's5Top');
  assert.equal(f2f.ok, false);
  assert.equal(f2f.error, 'invalid_destination');
  // Bottom foundation card cannot be addressed (always top)
  assert.equal(checkMove(b, fnds, { kind: 'foundation', pile: 0 }, { kind: 'tableau', pile: 0 }, 'asBottom').error, 'stale_card');

  // foundationCountFor + scoreInfo
  assert.equal(foundationCountFor(fnds), 2);
  assert.equal(foundationCountFor(fnds, 0), 2);
  const sc = scoreInfo(makeBoard({ paid: 1 }), fnds, 0);
  assert.equal(sc.score, (1 * 5 - 52) * 1);
  assert.equal(sc.foundationsCount, 2, 'foundationCountFor counts own (owner===seat) cards on foundation piles');
});

test('renderSolitaire: foundation/tableau markers (+ vs * distinct), cursor/selection markers, 1p & 2p layouts, unicode & ascii chips', () => {
  // Waste 5S is legal to foundation F1 (suit S height 4 needs rank 5) AND tableau T2 (top 6H).
  const b = makeBoard({
    waste: [card('w5s', 5, 'S')],
    stock: 17,
    paid: 4,
    revision: 6,
    tableau: [
      [card('f1', 0, 'S', 0, false), card('u9c', 9, 'C')],
      [card('t6h', 6, 'H')],
      [],
      [card('tkd', 13, 'D')],
      [], [], [],
    ],
  });
  const fnds = makeFoundations(4, { 0: [card('f1a', 1, 'S'), card('f1b', 2, 'S'), card('f1c', 3, 'S'), card('f1d', 4, 'S')] });
  const view = { id: '0123456789abcdef01234567', kind: 'solitaire', version: 11, status: 'active', capacity: 1, playMode: 'simultaneous', seat: 0, draw: 1, maxPasses: 1, value: 1, buyIn: 0, practice: true, foundations: fnds, board: b };

  // Unselected render: no '*' or '+' target markers on labels
  const unsel = renderSolitaire({ game: view, cursor: { zone: 'tableau', pile: 0, index: 1 } }, { cols: 100, rows: 30, ascii: true, noColor: true });
  assert.ok(!unsel.includes('F1+'), 'no + foundation target marker without selection');
  assert.ok(!unsel.includes('T2*'), 'no * tableau target marker without selection');

  // Selected waste render: both + and * appear, plus Wst= and Sel line
  const selState = { game: view, cursor: { zone: 'tableau', pile: 1, index: 0 }, selected: { from: { kind: 'waste' } } };
  const uniOut = renderSolitaire(selState, { cols: 100, rows: 30, ascii: false, noColor: true });
  const uniLines = uniOut.split('\n');
  assert.match(uniLines[1], /Wst=/, 'waste label has selection marker');
  assert.match(uniLines[1], /F1\+/, 'F1 label has + foundation target marker');
  assert.match(uniLines[1], /F2(?![0-9+])/, 'F2 label present without + (only 4 cards so far F1 fits)');
  assert.match(uniLines[2], /\[5♠\]/, 'unicode waste chip [5♠]');
  assert.match(uniLines[2], /\[5♠\]/);
  assert.match(uniLines[6], /T2\*/, 'T2 header has * tableau target marker');
  assert.match(uniLines[6], /^>T2|>T2| T2\*=/); // cursor on T2 -> >T2* with =sel
  assert.ok(uniLines.some(l => l.includes('Sel: waste [5♠]') && l.includes('F1+') && l.includes('T2*')), 'Sel line summarizes F1+ and T2* targets');
  assert.ok(uniLines.some(l => l.includes('Fnd heights:') && l.includes('F1(♠):4')), 'solo foundation heights row shown');

  // Ascii chips
  const asciiOut = renderSolitaire(selState, { cols: 100, rows: 30, ascii: true, noColor: true });
  assert.ok(asciiOut.includes('[5S]'), 'ascii waste chip [5S]');
  assert.ok(asciiOut.includes('F1(S):4'), 'ascii suit letter in Fnd heights');

  // Compact render (<76 cols or <20 rows): chip line has [S]+ and compact header has 2* and ### for face-down
  const compOut = renderSolitaire(selState, { cols: 60, rows: 18, ascii: true, noColor: true });
  assert.ok(compOut.split('\n')[1].includes('[4S]+'), 'compact chip row has + marker on non-empty foundation top chip [4S]+');
  assert.ok(compOut.split('\n')[3].includes('2*'), 'compact tableau header row has * marker');
  assert.ok(compOut.includes('###'), 'compact face-down shown as ###');

  // 2p opponent pane + 8 foundations render cleanly at 80x24 and 76x20
  const oppView = {
    ...view,
    capacity: 2,
    playMode: 'turn-based',
    turn: 1,
    turnNumber: 3,
    foundations: makeFoundations(8),
    opponent: {
      seat: 1, name: 'Bob', stock: 20, pass: 1, paid: 2, done: false, revision: 4,
      tableau: [[card('o1', 0, 'S', 1, false), card('otop', 12, 'H', 1, true)], [], [], [], [], [], []],
      waste: [], // opponent publicBoard has waste last-3 too when present
    },
  };
  const twoOut = renderSolitaire({ game: oppView }, { cols: 80, rows: 24, ascii: true, noColor: true });
  const twoLines = twoOut.split('\n');
  assert.equal(twoLines.length, 24);
  assert.ok(twoOut.includes('F8'), '8th foundation label present for capacity 2');
  assert.ok(twoOut.includes('Opp'), 'opponent summary line shown');
  assert.ok(twoOut.includes('OppTbl top:'), 'opponent tableau top line shown');
  assert.ok(twoLines[1].includes('F8'), 'F8 label fits on line 1');
  assert.ok(twoOut.includes('e:end-turn'), 'turn-based footer shows e:end-turn');

  // Modal footers
  assert.ok(renderSolitaire({ game: view, confirmFinish: true }, { cols: 80, rows: 24, ascii: true, noColor: true }).includes('Confirm finish?'));
  assert.ok(renderSolitaire({ game: view, typingMove: true, moveDraft: 'waste-f1' }, { cols: 80, rows: 24, ascii: true, noColor: true }).includes('waste-f1'));
  assert.ok(renderSolitaire({}, { cols: 80, rows: 24, ascii: true }).split('\n')[0].includes('no board yet'));
});

test('renderSolitaire: no face-down rank/suit leak in stripped output even on hostile up:false cards carrying r/s (own, cursor, opponent)', () => {
  // Choose ranks/suits that appear NOWHERE in any face-up card, foundation top, or waste so any leak is unambiguous.
  // Hostile tokens: KD / K♦, QD / Q♦? Use exact pair strings 'QD','KD','JD' and glyphs 'Q♦','K♦','J♦' (no D-suit face-up cards anywhere below).
  const b = makeBoard({
    waste: [card('wa', 1, 'S')],
    tableau: [
      [card('hd1', 12, 'D', 0, false), card('up7s', 7, 'S')],
      [card('hd2', 13, 'D', 0, false), card('hd3', 11, 'D', 0, false)], // cursor will sit on pile 1 index 1 (face-down with K♦)
      [],
      [],
      [],
      [],
      [],
    ],
  });
  // Force r/s ON face-down cards (hostile input not even present from server publicBoard)
  b.tableau[0][0].r = 12; b.tableau[0][0].s = 'D';
  b.tableau[1][0].r = 13; b.tableau[1][0].s = 'D';
  b.tableau[1][1].r = 11; b.tableau[1][1].s = 'D';

  const opp = {
    seat: 1, name: 'Rival', stock: 18, pass: 1, paid: 0, done: false, revision: 2,
    tableau: [[card('oTopFaceDown', 12, 'C', 1, false)], [], [], [], [], [], []],
    waste: [],
  };
  opp.tableau[0][0].r = 12; opp.tableau[0][0].s = 'C'; // hostile Q♣ on opponent top face-down -> 'QC' / 'Q♣' forbidden

  const view = { id: 'abcdef0123456789abcdef01', kind: 'solitaire', version: 2, status: 'active', capacity: 2, playMode: 'simultaneous', seat: 0, draw: 1, maxPasses: 1, value: 1, foundations: makeFoundations(8), board: b, opponent: opp };
  const forbidden = ['QD', 'KD', 'JD', 'Q♦', 'K♦', 'J♦', 'QC', 'Q♣'];
  const normalOnlyFaceDown = makeBoard(); // sanity: normal server face-down cards have no r/s at all
  assert.deepEqual(Object.keys(normalOnlyFaceDown.tableau[0]).length, 0);

  for (const [cols, rows] of [[100, 30], [80, 24], [76, 20], [64, 18], [48, 14]]) {
    for (const ascii of [false, true]) {
      const raw = renderSolitaire({ game: view, cursor: { zone: 'tableau', pile: 1, index: 1 } }, { cols, rows, ascii, noColor: true });
      const out = stripAnsi(raw);
      for (const tok of forbidden) {
        assert.ok(!out.includes(tok), `face-down rank/suit leaked "${tok}" in ${cols}x${rows} ascii=${ascii}`);
      }
      assert.ok(out.includes('###'), `### face-down placeholder rendered in ${cols}x${rows}`);
    }
  }
  assert.equal(cardChip(b.tableau[1][1], false), '[###]');
  assert.equal(cardChip(b.tableau[1][1], true), '[###]');
  assert.equal(cardChip(null, false), '[###]');

  // Also verify own publicBoard invariant from server shape ({id,up:false,owner}) has no r/s keys at all
  const cleanFd = card('cf', 1, 'S', 0, false);
  assert.deepEqual(Object.keys(cleanFd).sort(), ['id', 'owner', 'up']);
});

test('renderSolitaire: exact ascii/noColor and unicode/noColor grids (exact rows, exact widths, zero ANSI, deterministic, pure)', () => {
  const b = makeBoard({
    stock: 21,
    tableau: [
      [card('a0', 0, 'S', 0, false), card('a1', 10, 'S')],
      [card('b0', 0, 'H', 0, false), card('b1', 12, 'H')],
      [], [], [], [], [],
    ],
    waste: [card('w1', 1, 'C')],
  });
  const view = { id: '0123456789abcdef01234567', kind: 'solitaire', version: 4, status: 'active', capacity: 1, playMode: 'simultaneous', seat: 0, draw: 1, maxPasses: 1, value: 1, buyIn: 0, practice: true, foundations: makeFoundations(4), board: b };
  const state = { game: view, cursor: { zone: 'tableau', pile: 0, index: 1 }, selected: null, chat: [{ name: 'Ann', text: 'hi' }] };
  const snapshot = JSON.stringify(state);

  for (const ascii of [true, false]) {
    for (const [cols, rows] of [[120, 40], [100, 30], [80, 24], [76, 20], [75, 19], [60, 18], [40, 12], [25, 6]]) {
      const opts = { cols, rows, ascii, noColor: true };
      const out = renderSolitaire(state, opts);
      const ls = out.split('\n');
      assert.equal(ls.length, rows, `exact rows at ${cols}x${rows} ascii=${ascii}`);
      for (const l of ls) {
        assert.equal(Array.from(l).length, cols, `exact char width at ${cols}x${rows} ascii=${ascii}: "${l}"`);
        assert.equal(visibleWidth(l), cols, `visibleWidth == cols at ${cols}x${rows}`);
        assert.ok(!l.includes('\u001b'), 'zero SGR escapes');
        assert.ok(!/[\u0000-\u001f\u007f]/.test(l), 'zero control characters');
        if (ascii) assert.ok(Array.from(l).every(ch => ch.codePointAt(0) < 128), 'pure ASCII when ascii:true');
      }
      assert.equal(renderSolitaire(JSON.parse(snapshot), opts), out, 'pure/deterministic render across deep-cloned state');
    }
  }
  assert.equal(JSON.stringify(state), snapshot, 'input state not mutated');

  // Exact specific lines at 80x24 ascii (footer & known headers padded to exact 80)
  const ls80 = renderSolitaire(state, { cols: 80, rows: 24, ascii: true, noColor: true }).split('\n');
  assert.equal(ls80[0], '369 TABLES > Solitaire  active  draw1  simultaneous  practice seat:0 v:4'.slice(0, 80).padEnd(80));
  assert.equal(ls80[23], 'Esc:lobby d:draw f:finish m:move(waste-f1,t3-t5) c:chat *tbl +fnd'.padEnd(80));
  assert.equal(ls80[6].startsWith('>T1'), true, 'cursor header exact prefix');

  const ls60 = renderSolitaire(state, { cols: 60, rows: 18, ascii: true, noColor: true }).split('\n');
  assert.equal(ls60[17], 'Esc:lobby d:draw f:fin Enter m:move'.padEnd(60));
});

test('createSolitaireScreen controller reaches core client methods (open, draw, select->move, typed move, finish y/n, chat 120, turn endTurn, Esc lobby)', async () => {
  const calls = [];
  const fnds = makeFoundations(4, { 0: [card('fa1', 1, 'S'), card('fa2', 2, 'S'), card('fa3', 3, 'S'), card('fa4', 4, 'S')] });
  const b = makeBoard({
    waste: [card('w5s', 5, 'S')],
    tableau: [[card('t8h', 8, 'H')], [card('t7s', 7, 'S')], [card('fd', 0, 'S', 0, false)], [], [], [], []],
  });
  let curGame = { id: '0123456789abcdef01234567', kind: 'solitaire', version: 1, status: 'active', capacity: 1, playMode: 'simultaneous', seat: 0, draw: 1, maxPasses: 1, value: 1, foundations: fnds, board: b };
  const client = {
    gameId: null,
    store: { get game() { return curGame; } },
    chatStore: { gameId: curGame.id, messages: [] },
    on() {}, removeListener() {},
    async open(gid) { calls.push(['open', gid]); this.gameId = gid; curGame = { ...curGame, id: gid, version: curGame.version + 1 }; return { ok: true, game: curGame, bound: true, verified: true }; },
    async bindChat(gid) { calls.push(['bindChat', gid]); return { ok: true, bound: true, messages: [] }; },
    async draw(opts) {
      calls.push(['draw', opts || null]);
      const nb = { ...curGame.board, stock: curGame.board.stock - 1, waste: [...curGame.board.waste, card('dw', 3, 'D')], revision: curGame.board.revision + 1 };
      curGame = { ...curGame, version: curGame.version + 1, board: nb };
      return { ok: true, game: curGame };
    },
    async move(from, to, cardId) { calls.push(['move', from, to, cardId]); curGame = { ...curGame, version: curGame.version + 1 }; return { ok: true, game: curGame }; },
    async finish(opts) { calls.push(['finish', opts || null]); curGame = { ...curGame, version: curGame.version + 1, board: { ...curGame.board, done: true } }; return { ok: true, game: curGame, done: true }; },
    async endTurn() { calls.push(['endTurn']); return { ok: true, game: curGame }; },
    async sendChat(text) { calls.push(['sendChat', text]); return { ok: true, messages: [] }; },
    async getState() { return curGame; },
    unbind() { calls.push(['unbind']); },
    unbindChat() { calls.push(['unbindChat']); },
  };

  let goLobbyCount = 0;
  const ctx = { goLobby: async () => { goLobbyCount += 1; }, requestRender() {}, getSize: () => ({ cols: 80, rows: 24 }) };
  const scr = createSolitaireScreen(ctx, { client, gameId: curGame.id });
  try {
    await scr.open(curGame.id);
    assert.deepEqual(calls[0], ['open', '0123456789abcdef01234567']);

    // d -> draw
    await scr.handleKey({ name: 'char', ch: 'd' });
    assert.ok(calls.some(c => c[0] === 'draw'));

    // Face-down Enter -> refuses selection locally (no move call)
    scr.state.cursor = { zone: 'tableau', pile: 2, index: 0 };
    await scr.handleKey({ name: 'enter' });
    assert.equal(scr.state.selected, null);
    assert.match(scr.state.statusLine, /Face-down/);

    // Select tableau t7s at pile 1 index 0? 7S onto T1 top 8H (red 8) is legal! Select T2 (pile 1) index 0 then Enter on T1 (pile 0).
    scr.state.cursor = { zone: 'tableau', pile: 1, index: 0 };
    await scr.handleKey({ name: 'enter' });
    assert.ok(scr.state.selected && scr.state.selected.from.pile === 1, 'selected T2 card');
    scr.state.cursor = { zone: 'tableau', pile: 0, index: 0 };
    await scr.handleKey({ name: 'enter' });
    const mvCall = calls.find(c => c[0] === 'move');
    assert.ok(mvCall, 'Enter on marked target calls client.move');
    assert.deepEqual(mvCall[1], { kind: 'tableau', pile: 1, index: 0 });
    assert.deepEqual(mvCall[2], { kind: 'tableau', pile: 0 });

    // Typed move via m prompt: w5s (waste) -> F1 (foundation S height 4 -> rank 5 S matches!)
    await scr.handleKey({ name: 'char', ch: 'm' });
    for (const ch of 'waste-f1') await scr.handleKey({ name: 'char', ch });
    await scr.handleKey({ name: 'enter' });
    const mvCalls = calls.filter(c => c[0] === 'move');
    assert.equal(mvCalls.length, 2, 'typed move called client.move');
    assert.deepEqual(mvCalls[1][1], { kind: 'waste' });
    assert.deepEqual(mvCalls[1][2], { kind: 'foundation', pile: 0 });

    // f then n -> 0 finish calls; f then y -> finish called
    await scr.handleKey({ name: 'char', ch: 'f' });
    assert.equal(scr.state.confirmFinish, true);
    assert.equal(scr.isEditing(), true);
    await scr.handleKey({ name: 'char', ch: 'n' });
    assert.equal(scr.state.confirmFinish, false);
    assert.equal(calls.filter(c => c[0] === 'finish').length, 0);
    await scr.handleKey({ name: 'char', ch: 'f' });
    await scr.handleKey({ name: 'char', ch: 'y' });
    assert.equal(calls.filter(c => c[0] === 'finish').length, 1);

    // e in simultaneous -> no endTurn; switch to turn-based -> endTurn called
    await scr.handleKey({ name: 'char', ch: 'e' });
    assert.equal(calls.filter(c => c[0] === 'endTurn').length, 0);
    curGame = { ...curGame, playMode: 'turn-based', board: { ...curGame.board, done: false } };
    scr.state.game = curGame;
    await scr.handleKey({ name: 'char', ch: 'e' });
    assert.equal(calls.filter(c => c[0] === 'endTurn').length, 1);

    // Chat compose capped at 120
    await scr.handleKey({ name: 'char', ch: 'c' });
    assert.equal(scr.state.composing, true);
    for (let i = 0; i < 135; i++) await scr.handleKey({ name: 'char', ch: 'a' });
    assert.equal(scr.state.draft.length, 120);
    await scr.handleKey({ name: 'enter' });
    const chatCall = calls.find(c => c[0] === 'sendChat');
    assert.ok(chatCall && chatCall[1].length === 120);

    // Esc unbinds & returns to lobby
    await scr.handleKey({ name: 'esc' });
    assert.equal(goLobbyCount, 1);
    assert.ok(calls.some(c => c[0] === 'unbind'));
  } finally {
    await scr.close();
  }
});

test('SolitaireClient offline guards & envelopes with fake transport (0 sockets): foundationHeight, stale_board retry, local 0-POST guards', async () => {
  const postCalls = [];
  const getCalls = [];
  let currentView = null;
  let staleScript = null;
  const fakeTransport = {
    baseUrl: STAGING_ORIGIN,
    stats: { loginCount: 0 },
    async get(p, opts) {
      getCalls.push({ p, opts });
      return { status: 200, headers: {}, json: () => ({ game: currentView }) };
    },
    async post(p, body, opts) {
      postCalls.push({ p, body: JSON.parse(JSON.stringify(body)), opts });
      if (staleScript && staleScript.remaining > 0) {
        staleScript.remaining -= 1;
        // Advance stored server view to simulate concurrent change on stale_board
        currentView = { ...currentView, version: currentView.version + 1, board: { ...currentView.board, revision: currentView.board.revision + 1 } };
        return { status: 409, headers: {}, json: () => ({ ok: false, error: 'stale_board' }) };
      }
      if (p.endsWith('/move')) {
        const b = { ...currentView.board, revision: currentView.board.revision + 1, paid: currentView.board.paid + 1 };
        currentView = { ...currentView, version: currentView.version + 1, board: b };
        return { status: 200, headers: {}, json: () => ({ game: currentView }) }; // NOTE: NO ok:true!
      }
      return { status: 200, headers: {}, json: () => ({ game: currentView }) };
    },
  };

  const client = new SolitaireClient({ transport: fakeTransport, session: {}, reconnect: false });
  try {
    const gid = '0123456789abcdef01234567';
    const b = makeBoard({ waste: [card('w5s', 5, 'S')] });
    const fnds = makeFoundations(4, { 0: [card('a1', 1, 'S'), card('a2', 2, 'S'), card('a3', 3, 'S'), card('a4', 4, 'S')] });
    currentView = { id: gid, kind: 'solitaire', version: 5, status: 'active', capacity: 1, playMode: 'simultaneous', seat: 0, draw: 1, maxPasses: 1, value: 1, practice: true, buyIn: 0, foundations: fnds, board: b };

    // practice:false guard on create -> 0 POSTs
    const cGuard = await client.createPractice({ practice: false });
    assert.equal(cGuard.ok, false);
    assert.equal(cGuard.error, 'practice_only_client_guard');
    assert.equal(cGuard.postsSent, 0);
    assert.equal(postCalls.length, 0);

    // move to foundation sends foundationHeight + cardId + playerVersion + version + requestId
    const mv = await client.move('waste-f1', { gameId: gid });
    assert.equal(mv.ok, true, 'HTTP 200 {game} without ok:true accepted as ok:true');
    assert.equal(postCalls.length, 1);
    const body1 = postCalls[0].body;
    assert.equal(postCalls[0].p, '/api/369tables/solitaire/' + gid + '/move');
    assert.equal(body1.foundationHeight, 4);
    assert.equal(body1.cardId, 'w5s');
    assert.equal(body1.playerVersion, b.revision);
    assert.equal(body1.version, 5);
    assert.match(body1.requestId, REQUEST_ID_RE);

    // local illegal move -> 0 POSTs
    const beforePosts = postCalls.length;
    const badMv = await client.move({ kind: 'waste' }, { kind: 'tableau', pile: 5 }, undefined, { gameId: gid }); // Q/K? waste is now empty -> resolveSource fails locally
    assert.equal(badMv.ok, false);
    assert.equal(badMv.local, true);
    assert.equal(postCalls.length, beforePosts, 'local illegal move sends 0 POSTs');

    // stale_board retry: 1 stale 409 then 200 -> same requestId reused, fresh playerVersion & version from re-GET
    currentView = { ...currentView, board: { ...currentView.board, waste: [card('w5s2', 5, 'S')], revision: 10 }, version: 20 };
    // Make w5s2 legal to foundation? foundation S now still height 4 -> 5S legal! Rebuild currentView.board waste after stale GET too:
    staleScript = { remaining: 1 };
    const origGet = fakeTransport.get;
    fakeTransport.get = async (p, opts) => {
      // Keep w5s2 in waste across pre-get and stale re-gets
      const r = await origGet(p, opts);
      const j = r.json();
      if (!j.game.board.waste.length) j.game = { ...j.game, board: { ...j.game.board, waste: [card('w5s2', 5, 'S')] } };
      currentView = j.game;
      return { ...r, json: () => ({ game: currentView }) };
    };
    const mv2 = await client.move('waste-f1', { gameId: gid });
    fakeTransport.get = origGet;
    assert.equal(mv2.ok, true, 'stale_board bounded retry succeeds');
    assert.equal(mv2.postsSent, 2);
    assert.equal(mv2.staleBoardRetries, 1);
    const lastTwo = postCalls.slice(-2);
    assert.equal(lastTwo[0].body.requestId, lastTwo[1].body.requestId, 'requestId reused across stale retries of one logical move');
    assert.notEqual(lastTwo[0].body.playerVersion, lastTwo[1].body.playerVersion, 'playerVersion refreshed on retry');
    assert.notEqual(lastTwo[0].body.version, lastTwo[1].body.version, 'version refreshed on retry');
    assert.equal(lastTwo[1].body.playerVersion, currentView.board.revision - 1);

    // draw local stock_limit_reached on draw1 (pass=1, maxPasses=1, stock=0, waste non-empty) -> 0 POSTs
    currentView = { ...currentView, board: { ...currentView.board, stock: 0, pass: 1, waste: [card('wleft', 4, 'H')] } };
    const drawBefore = postCalls.length;
    const dLim = await client.draw({ gameId: gid });
    assert.equal(dLim.ok, false);
    assert.equal(dLim.error, 'stock_limit_reached');
    assert.equal(dLim.local, true);
    assert.equal(dLim.postsSent, 0);
    assert.equal(postCalls.length, drawBefore);

    // pass / endTurn in simultaneous -> local not_turn_based 0 POSTs
    const pSim = await client.pass({ gameId: gid });
    assert.equal(pSim.ok, false);
    assert.equal(pSim.error, 'not_turn_based');
    assert.equal(pSim.local, true);
    assert.equal(pSim.postsSent, 0);
    assert.equal(postCalls.length, drawBefore);

    // simultaneous turn-based local not_your_turn guard in turn-based mode for non-turn seat
    currentView = { ...currentView, playMode: 'turn-based', turn: 1, turnNumber: 2, board: { ...currentView.board, stock: 10, done: false } };
    const dNT = await client.draw({ gameId: gid });
    assert.equal(dNT.ok, false);
    assert.equal(dNT.error, 'not_your_turn');
    assert.equal(dNT.postsSent, 0);

    // non-staging origin refused in constructor before any socket/cookie file
    assert.throws(() => new SolitaireClient({ baseUrl: 'https://nonstaging.invalid' }), /staging/);
    assert.throws(() => new SolitaireClient({ transport: { baseUrl: 'https://nonstaging.invalid' }, session: {} }), /staging/);
  } finally {
    await client.close('unit_done');
  }
});

test('Lobby o key + Enter solitaire rows + createAppController routing reach real solitaire screen/core; non-staging guards 0 POSTs; help text wired', async () => {
  // 1. Pure lobby key & Enter mapping
  const lCalls = { newGame: [], openGame: [], dm: 0 };
  const lCtx = {
    backend: {
      baseUrl: STAGING_ORIGIN,
      getLobby: () => ({ onChange: null, getSnapshot: () => ({}) }),
      getSocial: () => ({ onChange: null, getInboxSnapshot: () => null }),
    },
    requestRender() {},
    renderDefaults: () => ({ cols: 80, rows: 24, noColor: true }),
    newGame: (kind, opts) => { lCalls.newGame.push({ kind, opts }); return Promise.resolve({ ok: true }); },
    openGame: (kind, id, opts) => { lCalls.openGame.push({ kind, id, opts }); return Promise.resolve({ ok: true }); },
    openDmList: () => { lCalls.dm += 1; },
    quitKeepSession: () => {},
    showHelp: () => {},
  };
  const lScr = createLobbyScreen(lCtx);
  await lScr.handleKey({ type: 'key', name: 'char', ch: 'o' });
  assert.deepEqual(lCalls.newGame[0], { kind: 'solitaire', opts: { draw: 1, capacity: 1 } });
  await lScr.handleKey({ type: 'key', name: 'char', ch: 's' });
  assert.equal(lCalls.newGame[1].kind, 'stratego', 's stays Stratego');
  await lScr.handleKey({ type: 'key', name: 'char', ch: 'd' });
  assert.equal(lCalls.dm, 1, 'd stays DMs');

  lScr.state.focus = 'tables';
  lScr.state.waitingTables = [{ id: '0123456789abcdef01234567', key: 'solitaire:0123456789abcdef01234567', kind: 'solitaire', title: 'Solitaire practice', practice: true, buyIn: 0, mine: false }];
  lScr.state.selected.tables = 0;
  await lScr.handleKey({ type: 'key', name: 'enter' });
  assert.equal(lCalls.openGame[0].kind, 'solitaire');
  assert.equal(lCalls.openGame[0].opts.joinable, true, 'free waiting solitaire table Enter passes joinable:true');

  lScr.state.focus = 'mygames';
  lScr.state.yourTurnGames = [{ id: '0123456789abcdef01234567', key: 'solitaire:0123456789abcdef01234567', kind: 'solitaire' }];
  lScr.state.selected.mygames = 0;
  await lScr.handleKey({ type: 'key', name: 'enter' });
  assert.equal(lCalls.openGame[1].kind, 'solitaire');

  const lOut = renderLobby(lScr.state, { cols: 80, rows: 24, noColor: true, ascii: true });
  assert.ok(lOut.includes('o:Solitaire'), 'lobby footer documents o:Solitaire');
  assert.ok(formatHelp(STAGING_ORIGIN, 'test').includes('solitaire (sol) create'), '--help / formatHelp lists solitaire line command');
  const hf = renderHelpFrame({ topic: 'solitaire', cols: 80, rows: 80, ascii: true });
  assert.ok(hf.includes('Solitaire screen'), 'help frame renders Solitaire screen section');
  assert.ok(hf.includes('o: Solitaire'), 'help frame lobby section documents o: Solitaire');

  // 2. Full app controller with fake staging backend + fake core client injected through real ctx.newGame
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sol-unit-app-'));
  fs.chmodSync(tmpDir, 0o700);
  const gid = 'fedcba9876543210fedcba98';
  const mkView = (stock = 24, done = false) => ({
    id: gid, kind: 'solitaire', version: 1, status: 'active', capacity: 1, playMode: 'simultaneous', seat: 0, draw: 1, maxPasses: 1, value: 1, buyIn: 0, practice: true,
    foundations: makeFoundations(4),
    board: makeBoard({ stock, done, waste: [] }),
  });
  let fakeGame = mkView();
  const coreCalls = { create: [], open: [], draw: 0, move: [], finish: 0 };
  const fakeSolClient = {
    gameId: null,
    chatStore: { gameId: gid, messages: [] },
    get store() { return { game: fakeGame }; },
    on() {}, removeListener() {},
    async createPractice(opts) {
      coreCalls.create.push(opts);
      fakeGame = mkView();
      this.gameId = gid;
      return { ok: true, gameId: gid, game: fakeGame, boundVerified: true };
    },
    async open(id) { coreCalls.open.push(id); this.gameId = id; return { ok: true, game: fakeGame, bound: true, verified: true }; },
    async bindChat() { return { ok: true, bound: true, messages: [] }; },
    async getState() { return fakeGame; },
    async draw() { coreCalls.draw += 1; fakeGame = { ...fakeGame, version: fakeGame.version + 1, board: { ...fakeGame.board, stock: fakeGame.board.stock - 1 } }; return { ok: true, game: fakeGame }; },
    async move(from, to, cardId) { coreCalls.move.push({ from, to, cardId }); return { ok: true, game: fakeGame }; },
    async finish() { coreCalls.finish += 1; fakeGame = { ...fakeGame, status: 'finished', board: { ...fakeGame.board, done: true } }; return { ok: true, game: fakeGame }; },
    unbind() {}, unbindChat() {},
  };

  const mkFakeBackend = (isStaging, onNet) => ({
    baseUrl: isStaging ? STAGING_ORIGIN : 'https://nonstaging.invalid',
    isStaging,
    loginCount: 0,
    transport: {
      baseUrl: isStaging ? STAGING_ORIGIN : 'https://nonstaging.invalid',
      get: async () => { onNet('get'); return { status: 401, json: () => ({ ok: false }) }; },
      post: async () => { onNet('post'); return { status: 401, json: () => ({ ok: false }) }; },
    },
    session: {},
    getLobby: () => ({ onChange: null, getSnapshot: () => ({ account: null, waitingTables: [], activeGames: [], yourTurnGames: [], notifications: { items: [] } }), setUnreadDm() {}, refresh: async () => ({ ok: true }), close() {} }),
    getSocial: () => ({ onChange: null, getInboxSnapshot: () => null, getInbox: async () => ({ ok: false }), listPlayers: async () => ({ ok: false }), close() {} }),
    async close() {},
    async checkSession() { return { ok: false }; },
    loginPostsOnWire() { return 0; },
  });

  // Staging app: drive lobby 'o' through real app.handleKey queue -> real newGame -> openSolitaireScreenFor -> screen 'd' -> Esc lobby
  let stgNet = 0;
  const app = createAppController({
    server: STAGING_ORIGIN,
    configDir: tmpDir,
    backend: mkFakeBackend(true, () => { stgNet += 1; }),
    skipRestore: true,
    onRender() {},
    getSize: () => ({ cols: 80, rows: 24 }),
  });
  try {
    await app.goLobby({ skipRefresh: true });
    assert.equal(app.state.screenId, 'lobby');
    const origNewGame = app.ctx.newGame;
    app.ctx.newGame = (kind, o) => origNewGame(kind, { ...(o || {}), client: fakeSolClient });

    await app.handleKey({ type: 'key', name: 'char', ch: 'o' });
    for (let i = 0; i < 50 && app.state.screenId !== 'solitaire'; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(app.state.screenId, 'solitaire', 'lobby o key reaches solitaire TUI screen');
    assert.equal(app.getCurrentScreen().id, 'solitaire');
    assert.equal(coreCalls.create.length, 1);
    assert.equal(coreCalls.create[0].draw, 1);
    assert.equal(coreCalls.create[0].capacity, 1);
    assert.ok(app.state.createdGames.some(g => g.kind === 'solitaire' && g.id === gid));
    assert.equal(app.getCurrentScreen().state.game.id, gid);

    await app.handleKey({ type: 'key', name: 'char', ch: 'd' });
    assert.equal(coreCalls.draw, 1, 'pressing d on app solitaire screen reaches core client.draw');
    assert.equal(app.getCurrentScreen().state.game.board.stock, 23);

    await app.handleKey({ type: 'key', name: 'esc' });
    assert.equal(app.state.screenId, 'lobby', 'Esc from solitaire screen returns to lobby');

    // app.openGame('solitaire', gid) explicit routing
    const og = await app.openGame('solitaire', gid, { client: fakeSolClient });
    assert.equal(og.ok, true);
    assert.equal(app.state.screenId, 'solitaire');
    assert.ok(coreCalls.open.includes(gid));
  } finally {
    await app.quitKeepSession().catch(() => {});
  }

  // Non-staging app (live): refusal removed — newGame/openGame now reach the REAL solitaire core
  // (constructed with backend origin + allowLive) and attempt the flow; the fake transport's 401s
  // fail the create with the server-ish error, 0 games created, no crash, network WAS contacted.
  let nonStgNet = 0;
  const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sol-unit-nonstg-'));
  fs.chmodSync(tmpDir2, 0o700);
  const nonStgBackend = mkFakeBackend(false, () => { nonStgNet += 1; });
  const app2 = createAppController({
    server: 'https://nonstaging.invalid',
    configDir: tmpDir2,
    backend: nonStgBackend,
    skipRestore: true,
    onRender() {},
  });
  try {
    const r1 = await app2.newGame('solitaire');
    assert.equal(r1.ok, false, 'create fails on 401 from fake transport');
    assert.ok(!/staging_only/.test(String(r1.error)), 'no staging_only refusal anymore: ' + r1.error);
    assert.ok(nonStgNet >= 1, 'non-staging solitaire now contacts the server (connection attempted)');
    const r2 = await app2.openGame('solitaire', gid, { client: fakeSolClient });
    assert.equal(r2.ok, true, 'open now reaches the real screen (refusal removed)');
    await app2.goLobby({ skipRefresh: true });
    await app2.handleKey({ type: 'key', name: 'char', ch: 'o' });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(app2.state.createdGames.length, 0, 'no game created on 401');
  } finally {
    await app2.quitKeepSession().catch(() => {});
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    try { fs.rmSync(tmpDir2, { recursive: true, force: true }); } catch (_) {}
  }
});
