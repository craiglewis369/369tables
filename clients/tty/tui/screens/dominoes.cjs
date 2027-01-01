'use strict';

const MAX_CHAT = 120;

function stripAnsi(s) { return String(s == null ? '' : s).replace(/\u001b\[[0-9;]*m/g, ''); }
function visibleLen(s) { return Array.from(stripAnsi(s)).length; }
function sanitize(s) { return String(s == null ? '' : s).replace(/[\r\n]+/g, ' '); }

function fitLine(s, cols) {
  const w = Math.max(0, Math.floor(Number(cols) || 0));
  const str = sanitize(stripAnsi(s));
  let out = '', used = 0, i = 0;
  while (i < str.length && used < w) {
    const cp = str.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    out += ch;
    i += ch.length;
    used += 1;
  }
  return out + ' '.repeat(Math.max(0, w - used));
}

function padVisible(s, w) {
  const clean = sanitize(stripAnsi(s));
  const len = visibleLen(clean);
  if (len >= w) return fitLine(clean, w);
  return clean + ' '.repeat(w - len);
}

function wrapText(text, width) {
  const t = sanitize(text);
  const w = Math.max(1, Math.floor(width));
  if (!t) return [''];
  const out = [];
  let rest = t;
  while (rest.length > w) {
    let cut = rest.lastIndexOf(' ', w);
    if (cut < Math.floor(w / 2)) cut = w;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^ /, '');
  }
  if (rest.length || !out.length) out.push(rest);
  return out;
}

function normalizeTile(t) {
  if (Array.isArray(t) && t.length >= 2) return [Number(t[0]), Number(t[1])];
  if (t && typeof t === 'object' && Array.isArray(t.tile)) return normalizeTile(t.tile);
  return null;
}

function tileCell(tile) {
  const t = normalizeTile(tile);
  if (!t || !Number.isFinite(t[0]) || !Number.isFinite(t[1])) return '[?|?]';
  return '[' + t[0] + '|' + t[1] + ']';
}

function chainOpenEnds(chain) {
  if (!Array.isArray(chain) || !chain.length) return { left: null, right: null, empty: true };
  const first = normalizeTile(chain[0]);
  const last = normalizeTile(chain[chain.length - 1]);
  if (!first || !last) return { left: null, right: null, empty: true };
  return { left: first[0], right: last[1], empty: false };
}

function chainTouchingValid(chain) {
  if (!Array.isArray(chain)) return true;
  for (let i = 1; i < chain.length; i++) {
    const a = normalizeTile(chain[i - 1]);
    const b = normalizeTile(chain[i]);
    if (!a || !b || a[1] !== b[0]) return false;
  }
  return true;
}

function legalListOf(state = {}, game = {}) {
  if (Array.isArray(state.legal)) return state.legal;
  if (game && Array.isArray(game.legal)) return game.legal;
  if (game && game.state && Array.isArray(game.state.legal)) return game.state.legal;
  return [];
}

function legalForHandIndex(legal, index) {
  const idx = Number(index);
  return (legal || []).filter(m => m && Number(m.index) === idx);
}

function playableSetOf(legal) {
  const set = new Set();
  for (const m of (legal || [])) if (m && Number.isInteger(Number(m.index))) set.add(Number(m.index));
  return set;
}

function normalizeDominoesView(state = {}) {
  state = state || {};
  const game = state.game && typeof state.game === 'object' ? state.game : (state && typeof state === 'object' && (state.chain || state.hand || state.counts) ? state : {});
  const s = game.state && typeof game.state === 'object' && !Array.isArray(game.chain) && game.state.chain ? game.state : game;
  const mode = game.mode || state.mode || s.mode || 'draw';
  const chain = Array.isArray(game.chain) ? game.chain : (Array.isArray(s.chain) ? s.chain : []);
  const seat = game.seat !== undefined ? game.seat : (state.seat !== undefined ? state.seat : s.seat);
  let hand = Array.isArray(game.hand) ? game.hand : null;
  if (!hand) hand = Array.isArray(s.hand) ? s.hand : (Array.isArray(s.hands) && Number(seat) >= 0 ? (s.hands[seat] || []) : []);
  const counts = Array.isArray(game.counts) ? game.counts
    : (Array.isArray(s.counts) ? s.counts : (Array.isArray(s.hands) ? s.hands.map(h => (Array.isArray(h) ? h.length : 0)) : (Array.isArray(s.handCounts) ? s.handCounts : [])));
  let pool = game.pool;
  if (typeof pool !== 'number') pool = Array.isArray(s.pool) ? s.pool.length : (typeof s.pool === 'number' ? s.pool : 0);
  const players = Array.isArray(game.players) ? game.players : (Array.isArray(state.players) ? state.players : []);
  const trains = Array.isArray(game.trains) ? game.trains : (Array.isArray(s.trains) ? s.trains : null);
  const legal = legalListOf(state, game);
  const ends = chainOpenEnds(chain);
  const passes = typeof game.passes === 'number' ? game.passes
    : (typeof s.passes === 'number' ? s.passes
    : (typeof state.observedPasses === 'number' ? state.observedPasses : 0));
  const scores = Array.isArray(game.scores) ? game.scores : (Array.isArray(s.scores) ? s.scores : null);
  const totals = Array.isArray(game.totals) ? game.totals : (Array.isArray(s.totals) ? s.totals : null);
  const pendingTrain = game.pendingTrain !== undefined ? game.pendingTrain : (game.pending !== undefined ? game.pending : (s.pending !== undefined ? s.pending : null));
  const round = game.round !== undefined ? game.round : (s.round !== undefined ? (Number(s.round) + 1) : null);
  return {
    game, s, mode, chain, hand, counts, pool: Number(pool) || 0, players, legal, ends,
    trains, open: game.openTrains || game.open || s.open || null,
    nodes: Array.isArray(game.nodes) ? game.nodes : (s.nodes || null),
    endsList: Array.isArray(game.ends) ? game.ends : (s.ends || null),
    activeFoot: game.activeFoot !== undefined ? game.activeFoot : s.activeFoot,
    starter: game.starter !== undefined ? game.starter : s.starter,
    pendingTrain,
    roundOver: Boolean(game.roundOver || s.roundOver),
    round,
    rounds: game.rounds !== undefined ? game.rounds : s.rounds,
    scores, totals, passes,
    turn: game.turn !== undefined ? game.turn : (s.turn !== undefined ? s.turn : state.turn),
    seat,
    status: game.status || state.status || 'active',
    winners: Array.isArray(game.winners) ? game.winners : [],
    reason: game.reason || '',
    lastMove: game.lastMove !== undefined ? game.lastMove : (s.lastMove || null),
    pipValue: game.pipValue,
  };
}

function buildChainSnakeRows(chain, opts = {}) {
  const list = Array.isArray(chain) ? chain : [];
  const width = Math.max(12, Math.floor(Number(opts.width) || 60));
  const maxCols = Math.max(1, Math.floor(Number(opts.maxCols) || 10));
  const cellW = Math.max(5, ...list.map(t => tileCell(t).length));
  const prefixW = Math.max(9, String(opts.leftPrefix || '').length);
  const suffixW = 9;
  const leftVal = list.length ? (normalizeTile(list[0]) || [null])[0] : null;
  const rightVal = list.length ? (normalizeTile(list[list.length - 1]) || [null, null])[1] : null;
  const leftPlayable = Boolean(opts.leftPlayable);
  const rightPlayable = Boolean(opts.rightPlayable);
  const withConnectors = opts.connectors !== false;
  const perRow = Math.max(1, Math.min(maxCols, Math.floor((width - prefixW - suffixW) / cellW)));

  const leftMarkerRaw = `<L:${leftVal === null ? '-' : leftVal}${leftPlayable ? '*' : ''}`;
  const rightMarkerRaw = `R:${rightVal === null ? '-' : rightVal}${rightPlayable ? '*' : ''}>`;
  const prefixFirst = padVisible(leftMarkerRaw, prefixW);
  const suffixLast = fitLine(' '.repeat(Math.max(0, suffixW - leftMarkerLen(rightMarkerRaw))) + rightMarkerRaw, suffixW);

  function makeRow(r) {
    const slice = list.slice(r * perRow, (r + 1) * perRow);
    const isRev = r % 2 === 1;
    const slots = new Array(perRow).fill(null).map(() => ' '.repeat(cellW));
    for (let k = 0; k < slice.length; k++) {
      const t = normalizeTile(slice[k]) || [0, 0];
      const vals = isRev ? [t[1], t[0]] : [t[0], t[1]];
      const colIdx = isRev ? (perRow - 1 - k) : k;
      slots[colIdx] = tileCell(vals);
    }
    const bodyStr = slots.join('');
    const prefix = r === 0 ? prefixFirst : ' '.repeat(prefixW);
    const suffix = r === rowsTotal - 1 ? suffixLast : '';
    return { r, isRev, slice, slots, bodyStr, line: fitLine(prefix + bodyStr + suffix, width), prefix };
  }

  const rowsTotal = Math.max(1, Math.ceil(list.length / perRow));
  if (!list.length) {
    const line = fitLine(prefixFirst + '(empty chain - play any tile)' + suffixLast, width);
    return {
      lines: [line], rowsData: [], perRow, cellW, prefixW, suffixW,
      leftVal, rightVal, leftPlayable, rightPlayable, adjacentTouching: true, empty: true,
    };
  }

  const rowsData = [];
  const allLines = [];
  for (let r = 0; r < rowsTotal; r++) {
    const rd = makeRow(r);
    rowsData.push(rd);
    allLines.push(rd.line);
    if (withConnectors && r < rowsTotal - 1) {
      const turnSlot = rd.isRev ? 0 : (perRow - 1);
      const halfOffset = rd.isRev ? 1 : 3;
      const turnCharCol = Math.min(width - 1, prefixW + turnSlot * cellW + halfOffset);
      allLines.push(fitLine(' '.repeat(turnCharCol) + '|', width));
    }
  }
  return {
    lines: allLines, rowsData, perRow, cellW, prefixW, suffixW,
    leftVal, rightVal, leftPlayable, rightPlayable, adjacentTouching: chainTouchingValid(list), empty: false,
  };
}

function leftMarkerLen(s) { return Array.from(String(s)).length; }

function buildHandSlots(hand, sel, opts = {}) {
  const cellW = Math.max(5, ...hand.map(t => tileCell(t).length));
  const slotW = cellW + 2;
  const perRow = Math.max(1, Math.floor((Math.max(1, opts.width || 60) + 1) / (slotW + 1)));
  const groups = [];
  for (let start = 0; start < hand.length; start += perRow) {
    const items = hand.slice(start, start + perRow);
    const idxSegs = [];
    const tileSegs = [];
    items.forEach((t, k) => {
      const i = start + k;
      const playable = sel.playable.has(i);
      const selected = i === sel.cardCursor;
      const cell = fitLine(tileCell(t), cellW);
      tileSegs.push((selected ? '>' : ' ') + cell + (playable ? '*' : ' '));
      idxSegs.push(fitLine(String(i), slotW));
    });
    groups.push({ start, end: start + items.length, indexLine: idxSegs.join(' '), tileLine: tileSegs.join(' ') });
  }
  return { slotW, cellW, perRow, groups, lines: groups.flatMap(g => [g.indexLine, g.tileLine]) };
}

function normalizeChatLines(state, clientMessages) {
  const raw = Array.isArray(state.chat) && state.chat.length ? state.chat
    : Array.isArray(state.chatMessages) && state.chatMessages.length ? state.chatMessages
    : (Array.isArray(clientMessages) ? clientMessages : []);
  return raw.map(m => {
    if (typeof m === 'string') return sanitize(m);
    if (!m || typeof m !== 'object') return sanitize(String(m == null ? '' : m));
    const name = m.name || m.from || m.author || m.displayName ||
      (m.seat !== undefined && m.seat !== null ? 'P' + (Number(m.seat) + 1) : (m.sender || 'P'));
    const text = m.text !== undefined ? m.text : (m.message !== undefined ? m.message : (m.body || ''));
    return sanitize(`${name}: ${text == null ? '' : text}`);
  }).filter(Boolean);
}

function selectionInfo(v, state) {
  const handLen = v.hand.length;
  let cardCursor = Number(state.cardCursor);
  if (!Number.isFinite(cardCursor)) cardCursor = 0;
  cardCursor = handLen > 0 ? Math.max(0, Math.min(handLen - 1, Math.floor(cardCursor))) : Math.max(0, Math.floor(cardCursor));
  const playable = playableSetOf(v.legal);
  const forCard = legalForHandIndex(v.legal, cardCursor);
  let moveIndex = Number(state.moveIndex);
  if (!Number.isFinite(moveIndex) || moveIndex < 0) moveIndex = 0;
  const curIdx = forCard.length ? (moveIndex % forCard.length) : 0;
  const current = forCard.length ? forCard[curIdx] : null;
  return { cardCursor, playable, forCard, moveIndex: curIdx, current };
}

function handSummaryLine(v, sel) {
  if (!v.hand.length) return `Hand (${v.hand.length}): (empty)`;
  const parts = v.hand.map((t, i) => {
    const cur = i === sel.cardCursor ? '>' : '';
    const star = sel.playable.has(i) ? '*' : '';
    return `${cur}${i}:${tileCell(t)}${star}`;
  });
  return `Hand(${v.hand.length}): ` + parts.join(' ');
}

function targetSummary(v, sel) {
  const selTile = v.hand[sel.cardCursor] ? tileCell(v.hand[sel.cardCursor]) : '-';
  if (!v.legal.length) return `Selected #${sel.cardCursor} ${selTile}: no legal moves`;
  const parts = sel.forCard.map((m, idx) => `${idx === sel.moveIndex ? '>' : ' '}${m.end}${m.end !== undefined ? '*' : ''}`);
  if (!parts.length) return `Selected #${sel.cardCursor} ${selTile}: not playable (Tab -> * tile) | legal:${v.legal.length}`;
  return `Targets #${sel.cardCursor} ${selTile}: ${parts.join(' ')} | legal:${v.legal.length}`;
}

function scoresText(v) {
  if (v.scores) return v.scores.join('/');
  if (v.players.length) return v.players.map(p => (p && p.earned !== undefined ? p.earned : 0)).join('/');
  return '-';
}

function playerTurnName(v, idx) {
  if (idx === undefined || idx === null) return '-';
  const p = v.players[idx];
  return p && (p.name || p.playerName) ? String(p.name || p.playerName) : 'P' + (Number(idx) + 1);
}

function lastMoveText(v) {
  const lm = v.lastMove;
  if (!lm || typeof lm !== 'object') return '-';
  const actor = lm.actor !== undefined ? playerTurnName(v, lm.actor) : '?';
  if (lm.passed) return `${actor} passed`;
  if (lm.drawn) return `${actor} drew${lm.passed === false ? '' : ''}`;
  if (lm.tile) return `${actor} ${tileCell(lm.tile)} on ${lm.end}`;
  return `${actor} move`;
}

function winnersText(v) {
  if (!v.winners.length) return 'none';
  return v.winners.map(w => `${playerTurnName(v, w)}(${w})`).join(',');
}

function renderMexicanTrains(v, width, maxLines) {
  const lines = [];
  const st = v.starter !== undefined && v.starter !== null ? v.starter : '?';
  lines.push(fitLine(`Station [${st}|${st}] PendingTrain: ${v.pendingTrain == null ? '-' : v.pendingTrain}`, width));
  const trains = Array.isArray(v.trains) ? v.trains : [];
  for (let k = 0; k < trains.length && lines.length < maxLines; k++) {
    const tr = Array.isArray(trains[k]) ? trains[k] : [];
    const tip = tr.length ? (normalizeTile(tr[tr.length - 1]) || [null, st])[1] : st;
    const isOpen = Array.isArray(v.open) ? Boolean(v.open[k]) : (k === v.seat || k === trains.length - 1);
    const label = `T${k}${k === v.seat ? '(you)' : (k === trains.length - 1 ? '(mex)' : '')} tip:${tip} open:${isOpen ? 1 : 0} n:${tr.length} `;
    const maxCells = Math.max(1, Math.floor((width - label.length) / 5));
    const shown = tr.slice(-maxCells).map(t => tileCell(t)).join('');
    const prefixDots = tr.length > maxCells ? '..' : '';
    lines.push(fitLine(label + prefixDots + shown, width));
  }
  if (!trains.length) lines.push(fitLine('(no trains in view)', width));
  return lines.slice(0, maxLines);
}

function renderCompact(v, state, opts, cols, rows, chatLines, sel) {
  const leftVal = v.ends.left === null ? '-' : v.ends.left;
  const rightVal = v.ends.right === null ? '-' : v.ends.right;
  const header = `Dominoes ${v.mode} ${v.status} boneyard:${v.pool}` + (state.statusLine ? ` ${state.statusLine}` : '');
  const statusLine = `Turn:${v.turn}${v.turn === v.seat ? '(you)' : ''} <L:${leftVal}> R:${rightVal}> Pass:${v.passes} Sc:${scoresText(v)}`;
  const handLine1 = wrapText(handSummaryLine(v, sel), cols)[0] || '';
  const handSlots = buildHandSlots(v.hand, sel, { width: cols });
  const handTilesLine = handSlots.groups.length ? handSlots.groups[0].tileLine : '(hand empty)';
  const targetsLine = targetSummary(v, sel);

  const compactChain = v.mode === 'mexican' && !(v.chain && v.chain.length)
    ? renderMexicanTrains(v, cols, Math.max(1, rows))
    : buildChainSnakeRows(v.chain, {
      width: cols, maxCols: 8,
      leftPlayable: sel.forCard.some(m => m.end === 'left'),
      rightPlayable: sel.forCard.some(m => m.end === 'right'),
      connectors: false,
    }).lines;

  const playersLine = `Tiles: ${v.counts.length ? v.counts.join('/') : '-'} | R:${v.round || '-'}/${v.rounds || '-'}` + (v.roundOver ? ' ROUND OVER' : '');
  const composeLine = `Chat: ${String(state.draft || '').slice(0, MAX_CHAT)}_`;
  const lastChat = chatLines.length ? chatLines[chatLines.length - 1] : `Chat: ${state.chatStatus || '0 msgs'}`;
  const tail = state.composing ? [playersLine, fitLine(lastChat, cols), fitLine(composeLine, cols)] : [playersLine, fitLine(lastChat, cols)];

  const fixedHead = [
    fitLine(header, cols),
    fitLine(statusLine, cols),
    fitLine(handLine1, cols),
    fitLine(handTilesLine, cols),
    fitLine(targetsLine, cols),
  ].map(l => fitLine(l, cols));

  const bodyBudget = Math.max(0, rows - 1);
  const middleBudget = Math.max(0, bodyBudget - fixedHead.length - tail.length);
  const middle = compactChain.slice(0, middleBudget).map(l => fitLine(l, cols));
  const body = [...fixedHead, ...middle, ...tail].slice(0, bodyBudget).map(l => fitLine(l, cols));
  while (body.length < bodyBudget) body.push(' '.repeat(cols));

  const footer = fitLine('Esc:lobby Enter:play d:draw p:pass c:chat arrows:move', cols);
  return [...body, footer].slice(0, rows).map(l => fitLine(l, cols)).join('\n');
}

function renderDominoes(state = {}, opts = {}) {
  state = state || {}; opts = opts || {};
  const cols = Math.max(1, Math.floor(Number(opts.cols || opts.width || 80)) || 80);
  const rows = Math.max(1, Math.floor(Number(opts.rows || opts.height || 24)) || 24);
  const v = normalizeDominoesView(state);
  const sel = selectionInfo(v, state);
  const chatLines = normalizeChatLines(state, state.clientMessages);

  if (cols < 76 || rows < 20) {
    return renderCompact(v, state, opts, cols, rows, chatLines, sel);
  }

  const rightW = cols >= 110 ? 30 : 24;
  const leftW = cols - rightW - 1;
  const bodyH = Math.max(0, rows - 4);

  const leftPlayable = sel.forCard.some(m => m.end === 'left');
  const rightPlayable = sel.forCard.some(m => m.end === 'right');

  const handSlots = buildHandSlots(v.hand, sel, { width: leftW });
  const handHead = fitLine(`Your Hand (${v.hand.length}) [playable] *=playable >cursor (Tab -> next * tile)`, leftW);
  let maxGroupLines = Math.max(2, Math.floor(bodyH * 0.45) & ~1);
  if (maxGroupLines > handSlots.lines.length) maxGroupLines = handSlots.lines.length;
  const groupLines = handSlots.lines.slice(0, maxGroupLines).map(l => fitLine(l, leftW));
  const targetLines = wrapText(targetSummary(v, sel), leftW).slice(0, 2).map(l => fitLine(l, leftW));
  const handLines = [handHead, ...groupLines, ...targetLines];

  const chainBudget = Math.max(0, bodyH - handLines.length);
  const chainHead = fitLine(
    v.mode === 'mexican'
      ? `Trains (${Array.isArray(v.trains) ? v.trains.length : 0}) Starter ${v.starter} Boneyard ${v.pool}`
      : `Chain (${v.chain.length}) Ends L=${v.ends.left === null ? '-' : v.ends.left} R=${v.ends.right === null ? '-' : v.ends.right} (*=selected plays end)`,
    leftW,
  );

  let chainLines = [];
  if (chainBudget > 0) {
    if (v.mode === 'mexican' && !v.chain.length) {
      chainLines = [chainHead, ...renderMexicanTrains(v, leftW, Math.max(0, chainBudget - 1))];
    } else {
      const snakeC = buildChainSnakeRows(v.chain, {
        width: leftW, maxCols: 10, leftPlayable, rightPlayable, connectors: true,
      });
      const snakeNoC = buildChainSnakeRows(v.chain, {
        width: leftW, maxCols: 10, leftPlayable, rightPlayable, connectors: false,
      });
      if (1 + snakeC.lines.length <= chainBudget) chainLines = [chainHead, ...snakeC.lines];
      else if (1 + snakeNoC.lines.length <= chainBudget) chainLines = [chainHead, ...snakeNoC.lines];
      else {
        const room = Math.max(0, chainBudget - 2);
        chainLines = [chainHead, ...snakeNoC.rowsData.slice(0, room).map(rd => rd.line)];
        if (chainLines.length < chainBudget) {
          chainLines.push(fitLine(`... chain continues to R=${v.ends.right === null ? '-' : v.ends.right} (${snakeNoC.rowsData.length - room} more rows)`, leftW));
        }
      }

      if (v.mode === 'chickenfoot' && chainLines.length < chainBudget && v.endsList) {
        const openActive = v.endsList.filter(e => v.activeFoot == null || e.node === v.activeFoot);
        const endStr = openActive.map(e => `${e.id}:${e.value}`).join(' ');
        for (const wl of wrapText(`OpenEnds(${openActive.length}): ${endStr}`, leftW)) {
          if (chainLines.length >= chainBudget) break;
          chainLines.push(fitLine(wl, leftW));
        }
      }
    }
  }
  chainLines = chainLines.slice(0, chainBudget).map(l => fitLine(l, leftW));

  const leftLines = [...chainLines, ...handLines].map(l => fitLine(l, leftW));
  while (leftLines.length < bodyH) leftLines.push(' '.repeat(leftW));
  const leftFinal = leftLines.slice(0, bodyH);

  const rightLines = [];
  const turnName = playerTurnName(v, v.turn);
  rightLines.push(fitLine(`Turn: ${turnName} (${v.turn === undefined ? '-' : v.turn})${v.turn === v.seat ? ' YOU' : ''}`, rightW));
  rightLines.push(fitLine(`Boneyard(pool): ${v.pool}`, rightW));
  rightLines.push(fitLine(`Passes: ${v.passes}`, rightW));
  rightLines.push(fitLine(`Scores: ${scoresText(v)}`, rightW));
  if (v.totals) rightLines.push(fitLine(`Pip totals: ${v.totals.join('/')}`, rightW));
  rightLines.push(fitLine(`Mode: ${v.mode}  Round: ${v.round === null ? '-' : v.round}/${v.rounds || '-'}${v.roundOver ? ' OVER' : ''}`, rightW));
  rightLines.push(fitLine(`Tile counts: ${v.counts.length ? v.counts.join('/') : '-'}`, rightW));
  rightLines.push(fitLine('--- Players ---', rightW));
  const nPlayers = Math.max(v.players.length, v.counts.length);
  for (let c = 0; c < nPlayers; c++) {
    const p = v.players[c] || {};
    const name = p.name || p.playerName || 'P' + (c + 1);
    const bot = (p.isBot || p.bot) ? '(bot)' : '';
    const tm = c === v.turn ? '*' : ' ';
    const tc = v.counts[c] !== undefined ? v.counts[c] : (c === v.seat ? v.hand.length : '?');
    for (const wl of wrapText(`${name}${bot}${tm} tiles:${tc}${c === v.seat ? ' (you)' : ''}`, rightW)) rightLines.push(fitLine(wl, rightW));
  }
  if (v.mode === 'chickenfoot' && v.activeFoot !== undefined && v.activeFoot !== null) {
    rightLines.push(fitLine(`ActiveFoot node: ${v.activeFoot}`, rightW));
  }
  for (const wl of wrapText(`Last: ${lastMoveText(v)}`, rightW).slice(0, 2)) rightLines.push(fitLine(wl, rightW));
  if (v.status === 'finished') {
    for (const wl of wrapText(`Winners: ${winnersText(v)} (${v.reason || 'finished'})`, rightW).slice(0, 2)) rightLines.push(fitLine(wl, rightW));
  }

  rightLines.push(fitLine(`--- Chat --- ${state.chatStatus || ''}`.trim(), rightW));
  const composeReserve = state.composing ? 1 : 0;
  const maxChatLines = Math.max(0, bodyH - rightLines.length - composeReserve);
  const wrappedChat = [];
  for (const cl of chatLines.slice(-Math.max(1, maxChatLines))) for (const wl of wrapText(cl, rightW)) wrappedChat.push(wl);
  for (const wl of wrappedChat.slice(-maxChatLines)) rightLines.push(fitLine(wl, rightW));
  while (rightLines.length < bodyH - composeReserve) rightLines.push(' '.repeat(rightW));
  if (state.composing) rightLines.push(fitLine(`Chat: ${String(state.draft || '').slice(0, MAX_CHAT)}_`, rightW));
  const rightFinal = rightLines.slice(0, bodyH);
  while (rightFinal.length < bodyH) rightFinal.push(' '.repeat(rightW));

  const idShort = v.game.id ? String(v.game.id).slice(0, 10) : '-';
  const seatLabel = v.seat !== undefined && v.seat !== null ? v.seat : '-';
  const header = fitLine(`Dominoes ${v.mode} ${idShort} ${v.status} seat:${seatLabel} turn:${v.turn === undefined ? '-' : v.turn} boneyard:${v.pool}` + (state.statusLine ? ` | ${state.statusLine}` : ''), cols);

  let banner;
  if (v.status === 'finished') banner = `GAME FINISHED (${v.reason || 'completed'}) Winners: ${winnersText(v)} | Scores: ${scoresText(v)} | Esc lobby`;
  else if (v.roundOver) banner = `ROUND OVER (round ${v.round}) — next round auto-deals...`.replace('—', '-');
  else if (state.composing) banner = 'Chat compose (max 120 chars): Enter sends, Esc cancels';
  else banner = `Left end <L:${v.ends.left === null ? '-' : v.ends.left}  Right end R:${v.ends.right === null ? '-' : v.ends.right}> | Boneyard ${v.pool} | ${v.turn === v.seat && v.status === 'active' ? 'YOUR TURN' : (v.status === 'waiting' ? 'Waiting for players (J join)' : 'Opponent turn')}`;

  const lines = [header, fitLine(banner, cols)];
  for (let r = 0; r < bodyH; r++) {
    lines.push(fitLine(padVisible(leftFinal[r], leftW) + ' ' + padVisible(rightFinal[r], rightW), cols));
  }
  lines.push(fitLine(`<L / R> = left/right open ends (* selected tile legal there) | Hand: *=playable >cursor | legal ${v.legal.length} | Ends L=${v.ends.left === null ? '-' : v.ends.left} R=${v.ends.right === null ? '-' : v.ends.right}`, cols));
  lines.push(fitLine('Esc:lobby  arrows:tile/end  Enter:play  d:draw  p:pass  J:join  r:refresh  c:chat', cols));

  while (lines.length < rows) lines.push(' '.repeat(cols));
  return lines.slice(0, rows).map(l => fitLine(l, cols)).join('\n');
}

function normalizeKey(ev) {
  if (ev === null || ev === undefined) return { key: '', char: '' };
  if (typeof ev === 'string') {
    const ch = ev.length === 1 ? ev : '';
    return { key: (ev || '').toLowerCase(), char: ch };
  }
  let name = ev.name || ev.key || ev.code || '';
  let ch = ev.ch !== undefined && ev.ch !== null ? String(ev.ch) : '';
  if (!ch && typeof ev.character === 'string') ch = ev.character;
  if (name === 'char' && !ch && typeof ev.sequence === 'string') ch = ev.sequence;
  const raw = name === 'char' ? ch : (name || ch);
  let key = String(raw || '').toLowerCase();
  if (key.startsWith('arrow')) key = key.slice(5);
  if (key === 'return') key = 'enter';
  if (key === 'escape') key = 'esc';
  if (key === 'delete' || key === 'del') key = 'backspace';
  let char = '';
  if (ch && Array.from(ch).length === 1) char = ch;
  else if (typeof raw === 'string' && Array.from(raw).length === 1) char = raw;
  if (!char && key === 'space') char = ' ';
  if (key.length === 1 && !char) char = raw;
  if (!key && char) key = char.toLowerCase();
  return { key, char };
}

function createDominoesScreen(ctx = {}, options = {}) {
  ctx = ctx || {}; options = options || {};
  let client = options.client || ctx.client || null;
  if (!client) {
    try {
      if (ctx.backend && typeof ctx.backend.getDominoes === 'function') client = ctx.backend.getDominoes();
      else if (ctx.backend && typeof ctx.backend.getDominoesClient === 'function') client = ctx.backend.getDominoesClient();
    } catch (_) {}
  }
  if (!client && typeof options.createClient === 'function') {
    try { client = options.createClient(); } catch (_) {}
  }

  const state = {
    game: null,
    gameId: options.gameId || null,
    legal: [],
    cardCursor: 0,
    moveIndex: 0,
    observedPasses: 0,
    prevGameForPass: null,
    chat: [],
    chatMessages: [],
    chatStatus: '',
    composing: false,
    draft: '',
    statusLine: '',
    busy: false,
    closed: false,
  };

  function requestRender() {
    try { if (ctx.requestRender) ctx.requestRender(); } catch (_) {}
  }

  function handLen() {
    const g = state.game;
    if (!g) return 0;
    if (Array.isArray(g.hand)) return g.hand.length;
    const s = g.state || g;
    if (Array.isArray(s.hand)) return s.hand.length;
    if (Array.isArray(s.hands) && Number(g.seat) >= 0) return (s.hands[g.seat] || []).length;
    return 0;
  }

  function clampCursor() {
    const n = handLen();
    if (n > 0) state.cardCursor = Math.max(0, Math.min(n - 1, state.cardCursor || 0));
    else if (!state.cardCursor || state.cardCursor < 0) state.cardCursor = 0;
  }

  function movesForSelected() {
    return (state.legal || []).filter(m => m && Number(m.index) === Number(state.cardCursor));
  }

  function selectedLegalEntry() {
    const forCard = movesForSelected();
    if (!forCard.length) return null;
    const idx = Math.max(0, state.moveIndex || 0) % forCard.length;
    return forCard[idx];
  }

  function cycleMove(dir) {
    const pool = movesForSelected();
    if (pool.length) state.moveIndex = (((state.moveIndex || 0) + dir) % pool.length + pool.length) % pool.length;
    else state.moveIndex = 0;
  }

  function jumpNextPlayable(dir = 1) {
    const n = handLen();
    if (!n) return;
    const playable = playableSetOf(state.legal);
    for (let step = 1; step <= n; step++) {
      const cand = ((state.cardCursor + dir * step) % n + n) % n;
      if (playable.has(cand)) {
        state.cardCursor = cand;
        state.moveIndex = 0;
        return;
      }
    }
  }

  function applyGame(g) {
    if (!g || typeof g !== 'object') return;
    try {
      const prevPass = state.observedPasses;
      const nextPass = (g.passes !== undefined && typeof g.passes === 'number')
        ? g.passes
        : deriveObservedPasses(state.prevGameForPass, g, prevPass);
      state.observedPasses = nextPass;
      state.prevGameForPass = g;
    } catch (_) {}
    state.game = g;
    state.gameId = g.id || state.gameId;
    state.legal = Array.isArray(g.legal) ? g.legal : (g.state && Array.isArray(g.state.legal) ? g.state.legal : []);
    clampCursor();
    const forCard = movesForSelected();
    if (forCard.length) state.moveIndex = Math.max(0, state.moveIndex || 0) % forCard.length;
    else state.moveIndex = 0;
  }

  function deriveObservedPasses(prev, next, prevCount) {
    if (!prev || prev.id !== next.id) return 0;
    const pc = Array.isArray(prev.chain) ? prev.chain.length : 0;
    const nc = Array.isArray(next.chain) ? next.chain.length : 0;
    const nnPrev = Array.isArray(prev.nodes) ? prev.nodes.length : 0;
    const nnNext = Array.isArray(next.nodes) ? next.nodes.length : 0;
    const chainChanged = pc !== nc || (next.mode === 'chickenfoot' && nnPrev !== nnNext);
    const poolChanged = Number(prev.pool || 0) !== Number(next.pool || 0);
    const turnChanged = prev.turn !== next.turn;
    if (!chainChanged && !poolChanged && turnChanged) return (prevCount || 0) + 1;
    if (!chainChanged && !poolChanged && !turnChanged) return prevCount || 0;
    return 0;
  }

  function applyResult(r) {
    if (r && typeof r === 'object' && r.game && typeof r.game === 'object') applyGame(r.game);
    if (r && typeof r === 'object' && Array.isArray(r.messages)) { state.chat = r.messages; state.chatMessages = r.messages; }
    if (r && typeof r === 'object' && r.ok === false) state.statusLine = String(r.error || 'action failed');
    else if (r && typeof r === 'object' && r.ok === true) state.statusLine = '';
  }

  async function syncFromClient() {
    try {
      if (client && client.store && client.store.game) applyGame(client.store.game);
    } catch (_) {}
    try {
      const cs = client && client.chatStore;
      if (cs && Array.isArray(cs.messages) && (cs.gameId === undefined || cs.gameId === null || !state.gameId || cs.gameId === state.gameId)) {
        state.chat = cs.messages; state.chatMessages = cs.messages;
      }
    } catch (_) {}
    requestRender();
  }

  const onState = () => { syncFromClient().catch(() => {}); };
  if (client && typeof client.on === 'function') {
    try { client.on('state', onState); } catch (_) {}
  }

  async function runAction(fn, failLabel) {
    if (state.busy || state.closed) return undefined;
    state.busy = true;
    try {
      const r = await fn();
      applyResult(r);
      if (r && typeof r === 'object' && r.ok === false && !state.statusLine) state.statusLine = failLabel;
      await syncFromClient();
      return r;
    } catch (e) {
      state.statusLine = String((e && e.message) || failLabel || 'action failed');
      return undefined;
    } finally {
      state.busy = false;
      requestRender();
    }
  }

  async function open(target, opts = {}) {
    if (target && typeof target === 'object') { opts = { ...target }; target = target.gameId || target.id || null; }
    target = target || state.gameId || options.gameId;
    if (!client) return { ok: false, error: 'no_client' };
    if (!target) return { ok: false, error: 'no_game_id' };
    state.closed = false;
    state.statusLine = 'Binding Dominoes table...';
    requestRender();

    let bound = false;
    let openRes = null;
    try {
      if (typeof client.open === 'function') {
        openRes = await client.open(target, { focus: true, reason: 'tui_open', ...opts });
        bound = Boolean(openRes && (openRes.bound || openRes.verified || openRes.boundVerified));
        if (openRes && openRes.game) applyGame(openRes.game);
      } else if (typeof client.bind === 'function') {
        const b = await client.bind(target, { focus: true, reason: 'tui_open' });
        bound = Boolean(b && b.verified);
        if (b && b.game) applyGame(b.game);
      }
      state.gameId = target;
      if (!state.game && typeof client.getState === 'function') {
        const g = await client.getState({ gameId: target });
        if (g) applyGame(g);
      } else if (client.store && client.store.game && !state.game) {
        applyGame(client.store.game);
      }
    } catch (e) {
      state.statusLine = String((e && e.message) || 'bind failed');
      return { ok: false, error: state.statusLine };
    }

    await syncFromClient();

    const wantJoinable = opts.joinable !== undefined ? Boolean(opts.joinable) : Boolean(options.joinable);
    const g = state.game;
    if (wantJoinable && g && g.status === 'waiting' && Number(g.seat) < 0 && g.practice === true && Number(g.buyIn || 0) === 0 && typeof client.join === 'function') {
      try {
        const jr = await client.join(g.id || target, { confirmBuyIn: 0 });
        applyResult(jr);
        await syncFromClient();
      } catch (e) {
        state.statusLine = 'Join failed: ' + String((e && e.message) || e);
      }
    }

    if (typeof client.bindChat === 'function') {
      try {
        const ch = await client.bindChat(state.gameId || target);
        if (ch && typeof ch === 'object') {
          if (Array.isArray(ch.messages)) { state.chat = ch.messages; state.chatMessages = ch.messages; }
          if (ch.bound !== undefined) state.chatStatus = ch.bound ? 'bound' : 'unbound';
        }
      } catch (_) {
        state.chatStatus = 'chat error';
      }
    }

    if (!state.statusLine || state.statusLine.startsWith('Binding')) {
      state.statusLine = bound ? 'Bound' : (state.game ? 'Loaded (unverified bind)' : '');
    }
    await syncFromClient();
    return { ok: Boolean(openRes ? openRes.ok || state.game : state.game), bound, game: state.game };
  }

  async function handleKey(ev = {}) {
    if (state.closed) return undefined;
    const { key, char } = normalizeKey(ev);
    const c = char || '';

    if (state.composing) {
      if (key === 'esc') { state.composing = false; state.draft = ''; requestRender(); return undefined; }
      if (key === 'enter') {
        const text = String(state.draft || '').trim();
        state.composing = false; state.draft = '';
        if (text && client && typeof client.sendChat === 'function') {
          state.busy = true;
          try {
            const r = await client.sendChat(text);
            applyResult(r);
            state.chatStatus = r && r.ok === false ? String(r.error || 'chat failed') : 'sent';
            await syncFromClient();
          } catch (e) {
            state.chatStatus = String((e && e.message) || 'chat failed');
          } finally {
            state.busy = false;
            requestRender();
          }
        }
        requestRender();
        return undefined;
      }
      if (key === 'backspace') { state.draft = Array.from(state.draft || '').slice(0, -1).join(''); requestRender(); return undefined; }
      if (c && c >= ' ' && c !== '\x7f') {
        state.draft = Array.from(String(state.draft || '') + c).slice(0, MAX_CHAT).join('');
        requestRender();
      }
      return undefined;
    }

    if (key === 'esc') {
      state.closed = true;
      try { if (client && typeof client.unbind === 'function') await client.unbind(); } catch (_) {}
      try {
        if (ctx.goLobby) await ctx.goLobby();
        else if (ctx.closeGame) await ctx.closeGame();
      } catch (_) {}
      return { closed: true };
    }

    if (key === 'left' || c === 'h') {
      const n = handLen();
      state.cardCursor = n > 0 ? ((state.cardCursor - 1 + n) % n) : Math.max(0, state.cardCursor - 1);
      state.moveIndex = 0;
      requestRender();
      return undefined;
    }
    if (key === 'right' || c === 'l') {
      const n = handLen();
      state.cardCursor = n > 0 ? ((state.cardCursor + 1) % n) : state.cardCursor + 1;
      state.moveIndex = 0;
      requestRender();
      return undefined;
    }
    if (key === 'up' || c === '[' || c === ',') {
      cycleMove(-1); requestRender(); return undefined;
    }
    if (key === 'down' || c === ']' || c === '.') {
      cycleMove(1); requestRender(); return undefined;
    }
    if (c === 'k') { cycleMove(-1); requestRender(); return undefined; }
    if (c === 'j') { cycleMove(1); requestRender(); return undefined; }
    if (c === 'e' || key === 'tab') {
      if (key === 'tab') {

        if (movesForSelected().length > 1) cycleMove(1);
        else jumpNextPlayable(1);
      } else cycleMove(1);
      requestRender();
      return undefined;
    }
    if (key === 'backtab' || (c === 'T' && key === 't')) {
      jumpNextPlayable(-1); requestRender(); return undefined;
    }

    if (c === 'c') { state.composing = true; state.draft = ''; requestRender(); return undefined; }
    if (key === 'r' || c === 'u') return refresh();

    if (!client || state.busy) return undefined;

    if (key === 'enter') {
      const entry = selectedLegalEntry();
      if (entry && typeof client.play === 'function') {
        return runAction(() => client.play(Number(entry.index), entry.end), 'play failed');
      }
      const pool = Number(state.game && state.game.pool || 0);
      state.statusLine = state.legal.length
        ? 'Selected tile not playable - choose a * tile (Tab jumps)'
        : (pool > 0 ? 'No legal moves - press d to draw from boneyard' : 'No legal moves and boneyard empty - press p to pass');
      requestRender();
      return undefined;
    }
    if (c === 'd') {
      if (typeof client.draw !== 'function') { state.statusLine = 'draw unavailable'; return undefined; }
      return runAction(() => client.draw(), 'draw failed');
    }
    if (c === 'p') {
      if (typeof client.pass !== 'function') { state.statusLine = 'pass unavailable'; return undefined; }
      return runAction(() => client.pass(), 'pass failed');
    }
    if (c === 'J') {
      if (typeof client.join !== 'function') { state.statusLine = 'join unavailable'; return undefined; }
      const gid = state.gameId || (state.game && state.game.id);
      return runAction(() => client.join(gid, { confirmBuyIn: Number((state.game && state.game.buyIn) || 0) }), 'join failed');
    }
    return undefined;
  }

  async function refresh(opts = {}) {
    if (client && state.gameId) {
      try {
        if (typeof client.getState === 'function') await client.getState(opts.forceUnbound ? { gameId: state.gameId, forceUnbound: true } : { gameId: state.gameId });
      } catch (_) {}
    }
    await syncFromClient();
    return state.game;
  }

  async function close() {
    state.closed = true;
    try {
      if (client && typeof client.removeListener === 'function') client.removeListener('state', onState);
      else if (client && typeof client.off === 'function') client.off('state', onState);
    } catch (_) {}
    try { if (client && typeof client.unbind === 'function') await client.unbind(); } catch (_) {}
  }

  return {
    id: 'dominoes',
    state,
    render(opts = {}) {
      let size = {};
      try { if (ctx.getSize) size = ctx.getSize() || {}; } catch (_) {}
      return renderDominoes(renderState(), { ...size, ...opts });
    },
    handleKey,
    open,
    refresh,
    close,
  };

  function renderState() {
    return { ...state };
  }
}

module.exports = {
  renderDominoes,
  createDominoesScreen,
  tileCell,
  chainOpenEnds,
  chainTouchingValid,
  buildChainSnakeRows,
  buildHandSlots,
  normalizeDominoesView,
  legalForHandIndex,
  playableSetOf,
};
