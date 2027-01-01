'use strict';

const SEAT_LETTERS = 'ABCDEF';
const SEAT_GLYPHS = ['●', '◆', '▲', '■', '✦', '✚'];
const PALETTE = ['#e24f4a', '#3c9de8', '#efbe40', '#47b986', '#bc78e3', '#ef873c'];

function ansi(color, on, s, code) {
  if (!on) return s;
  const codes = { red: 31, blue: 34, yellow: 33, green: 32, magenta: 35, cyan: 36 };
  const c = codes[color] || 36;
  return `\u001b[${code || c}m${s}\u001b[0m`;
}

function colorNameForSeat(c) {
  return ['red', 'blue', 'yellow', 'green', 'magenta', 'cyan'][c % 6];
}

function stripAnsi(s) {
  return String(s).replace(/\u001b\[[0-9;]*m/g, '');
}

function visibleWidth(s) {

  return Array.from(stripAnsi(s)).length;
}

function fitLine(s, cols, colorOn, padColor) {
  const str = String(s);
  let out = '';
  let w = 0;
  const clean = stripAnsi(str);
  for (const ch of Array.from(clean)) {
    if (w >= cols) break;
    out += ch;
    w += 1;
  }
  void colorOn; void padColor;
  return out + ' '.repeat(Math.max(0, cols - w));
}

function starPositions(s) {
  if (Array.isArray(s.stars) && s.stars.length) return s.stars.slice();
  if (s.boardLayout === 'folk-art') return [6, 18, 30, 42];
  if (s.segments === 2) return [5, 7, 19, 21];
  const step = s.step || 14;
  return Array.from({ length: s.segments || 0 }, (_, q) => q * step + Math.floor(step / 2));
}

function startPositions(s) {
  const out = new Map();
  const colors = Array.isArray(s.colors) ? s.colors : Array.from({ length: s.n || 4 }, (_, i) => i);
  const step = s.step || 14;
  const offset = s.boardLayout === 'folk-art' ? 1 : 0;
  for (let c = 0; c < (s.n || 1); c++) {
    const pos = (Array.isArray(s.starts) && s.starts[c] !== undefined)
      ? (typeof s.starts[c] === 'object' ? s.starts[c].pos : s.starts[c])
      : colors[c] * step + offset;
    if (Number.isInteger(pos)) out.set(pos, c);
  }
  return out;
}

function pointXZ(s, c, p, i = 0) {
  const segments = s.segments || s.n || 4;
  const step = s.step || 14;
  const length = s.length || segments * step;
  const count = s.count || 4;
  const colors = Array.isArray(s.colors) && s.colors.length ? s.colors : Array.from({ length: s.n || 4 }, (_, k) => k);
  const angle = k => (k / segments) * Math.PI * 2 - Math.PI / 2;
  if (p === -2) return { x: 0, z: 0, area: 'center' };
  if (p < 0) {
    const a = angle(colors[c] !== undefined ? colors[c] : c);
    const r = 6.6;
    const t = (i - (count - 1) / 2) * 1.05;
    return { x: Math.cos(a) * r - Math.sin(a) * t, z: Math.sin(a) * r + Math.cos(a) * t, area: 'base' };
  }
  if (p >= length) {
    const a = angle(colors[c] !== undefined ? colors[c] : c);
    const r = 4.25 - (p - length) * 0.62;
    return { x: Math.cos(a) * r, z: Math.sin(a) * r, area: 'home' };
  }
  if (s.boardLayout === 'folk-art' || segments < 6) {

    const half = Math.max(3, Math.floor(step / 2));
    const armEnd = half - 2;
    const sector = Math.floor(p / step);
    const k = p % step;
    let a, rad, lat;
    if (k <= armEnd) {
      a = angle(sector);
      rad = 5.6 - k * (3.2 / Math.max(1, armEnd));
      lat = 0.62;
    } else if (k === armEnd + 1) {
      a = angle(sector + 0.5);
      rad = segments === 2 ? 2.6 : 2.9;
      lat = 0;
    } else {
      a = angle(sector + 1);
      rad = 2.35 + Math.min(k - armEnd - 2, armEnd) * (3.2 / Math.max(1, armEnd));
      lat = k === step - 1 ? 0 : -0.62;
    }
    return { x: Math.cos(a) * rad - Math.sin(a) * lat, z: Math.sin(a) * rad + Math.cos(a) * lat, area: 'track' };
  }
  const a = (p / length) * Math.PI * 2 - Math.PI / 2;
  return { x: Math.cos(a) * 5.45, z: Math.sin(a) * 5.45, area: 'track' };
}

function gridCoord(boardW, boardH, x, z) {
  const cx = (boardW - 1) / 2;
  const cy = (boardH - 1) / 2;
  const col = Math.round(cx + x * ((boardW - 6) / 14.5));
  const row = Math.round(cy + z * ((boardH - 3) / 14.5));
  return { row: Math.max(0, Math.min(boardH - 1, row)), col: Math.max(0, Math.min(boardW - 1, col)) };
}

function normalizeView(state = {}) {
  const game = state.game && typeof state.game === 'object' ? state.game : state;
  const s = (game.state && typeof game.state === 'object') ? game.state : game;
  const legal = Array.isArray(state.legal) ? state.legal
    : (Array.isArray(game.legal) ? game.legal : (Array.isArray(s.legal) ? s.legal : []));
  const turn = game.turn !== undefined ? game.turn : s.turn;
  const phase = game.phase || s.phase || 'roll';
  return {
    game,
    s,
    legal,
    seat: game.seat !== undefined ? game.seat : state.seat,
    turn,
    phase,
    status: game.status || state.status || 'active',
    die: s.die !== undefined ? s.die : game.die,
    players: Array.isArray(game.players) ? game.players : (state.players || []),
    marbles: Array.isArray(s.marbles) ? s.marbles : [],
    opening: s.opening || null,
    length: s.length || (s.segments || 4) * (s.step || 14),
  };
}

function buildBoardGrid(v, opts = {}) {
  const { s, marbles, length, legal } = v;
  const ascii = Boolean(opts.ascii || opts.noColor);
  const boardW = Math.max(24, opts.boardW || 52);
  const boardH = Math.max(11, opts.boardH || 19);
  const grid = Array.from({ length: boardH }, () => Array(boardW).fill(' '));
  const posCell = new Map();
  const stars = new Set(starPositions(s));
  const starts = startPositions(s);
  const dot = ascii ? '.' : '·';
  const starCh = ascii ? '*' : '☆';

  for (let p = 0; p < length; p++) {
    const { x, z } = pointXZ(s, 0, p, 0);
    const { row, col } = gridCoord(boardW, boardH, x, z);
    posCell.set('t:' + p, { row, col });
    let ch = dot;
    if (starts.has(p)) ch = ascii ? 's' : '○';
    if (stars.has(p)) ch = starCh;
    grid[row][col] = ch;
  }

  const count = s.count || 4;
  for (let c = 0; c < (s.n || marbles.length || 1); c++) {
    for (let j = 0; j < count; j++) {
      const p = length + j;
      const { x, z } = pointXZ(s, c, p, j);
      const { row, col } = gridCoord(boardW, boardH, x, z);
      posCell.set(`h:${c}:${j}`, { row, col });
      if (grid[row][col] === ' ') grid[row][col] = ascii ? 'h' : '·';
    }

    const hp = pointXZ(s, c, length, 0);
    const hx = hp.x * 1.48, hz = hp.z * 1.48;
    const hl = gridCoord(boardW, boardH, hx, hz);
    const hLabel = `H${c}`;
    for (let k = 0; k < hLabel.length; k++) {
      if (hl.col + k < boardW) grid[hl.row][hl.col + k] = hLabel[k];
    }

    const colors = Array.isArray(s.colors) ? s.colors : [c];
    const a = ((colors[c] !== undefined ? colors[c] : c) / (s.segments || s.n || 4)) * Math.PI * 2 - Math.PI / 2;
    const bl = gridCoord(boardW, boardH, Math.cos(a) * 8.2, Math.sin(a) * 8.2);
    const bLabel = `B${c}`;
    for (let k = 0; k < bLabel.length; k++) {
      if (bl.col + k < boardW) grid[bl.row][bl.col + k] = bLabel[k];
    }
  }

  const center = gridCoord(boardW, boardH, 0, 0);
  const centerCells = [];

  posCell.set('center', center);

  const marbleCell = new Map();
  const occupied = new Set();
  const marbleAtCell = new Map();
  const usedKeys = new Set();
  for (let c = 0; c < marbles.length; c++) {
    const rowArr = Array.isArray(marbles[c]) ? marbles[c] : [];
    for (let i = 0; i < rowArr.length; i++) {
      const p = rowArr[i];
      let target;
      if (p === -1) {
        const pt = pointXZ(s, c, -1, i);
        target = gridCoord(boardW, boardH, pt.x, pt.z);
      } else if (p === -2) {
        target = { row: center.row, col: center.col };
      } else if (p >= length) {
        const j = Math.min(count - 1, p - length);
        target = posCell.get(`h:${c}:${j}`) || gridCoord(boardW, boardH, pointXZ(s, c, p, i).x, pointXZ(s, c, p, i).z);
      } else {
        target = posCell.get('t:' + p) || gridCoord(boardW, boardH, pointXZ(s, c, p, i).x, pointXZ(s, c, p, i).z);
      }
      let { row, col } = target;
      if (occupied.has(row + ':' + col)) {

        outer: for (let rad = 1; rad <= 4; rad++) {
          for (let dr = -rad; dr <= rad; dr++) {
            for (let dc = -rad; dc <= rad; dc++) {
              if (Math.abs(dr) !== rad && Math.abs(dc) !== rad) continue;
              const rr = row + dr, cc = col + dc;
              if (rr >= 0 && rr < boardH && cc >= 0 && cc < boardW && !occupied.has(rr + ':' + cc)) {
                row = rr; col = cc; break outer;
              }
            }
          }
        }
      }
      occupied.add(row + ':' + col);
      marbleCell.set(`${c}:${i}`, { row, col, p });
      const g = (ascii || opts.noColor) ? SEAT_LETTERS[c % 6] : (SEAT_GLYPHS[c % 6] || SEAT_LETTERS[c % 6]);
      grid[row][col] = g;
      marbleAtCell.set(row + ':' + col, { c, i, g });
    }
  }

  if (!marbleAtCell.has(center.row + ':' + center.col)) {
    grid[center.row][center.col] = ascii ? 'w' : '◎';
  }

  for (let c = 0; c < (s.n || 1); c++) { const rr = 1 + c * 2, cc = boardW - 3; if (rr < boardH && cc >= 0) { const lbl = `H${c}`; for (let k=0;k<lbl.length && cc+k<boardW;k++) grid[rr][cc+k]=lbl[k]; } }

  const moveIndex = Math.max(0, Math.min(legal.length - 1, opts.moveIndex || 0));
  const current = legal.length ? legal[moveIndex] : null;
  const fallbackDestMarkers = [];
  if (current && Array.isArray(current.steps)) {
    const firstStep = current.steps[0];
    if (firstStep) {
      const fromP = (marbles[firstStep.c] && marbles[firstStep.c][firstStep.i] !== undefined) ? marbles[firstStep.c][firstStep.i] : firstStep.from;
      const sc = marbleCell.get(`${firstStep.c}:${firstStep.i}`);
      const srcPos = sc || (fromP !== undefined ? posCell.get('t:' + fromP) : null);
      if (srcPos) grid[srcPos.row][srcPos.col] = '>';
      for (const st of current.steps) {
        const to = st.to;
        if (to === -2) {
          grid[center.row][center.col] = '*';
        } else if (to >= 0 && to < length) {
          const dc = posCell.get('t:' + to);
          if (dc) grid[dc.row][dc.col] = '*'; else fallbackDestMarkers.push(to);
        } else if (to >= length) {
          const hc = posCell.get(`h:${st.c}:${to - length}`);
          if (hc) grid[hc.row][hc.col] = '*'; else fallbackDestMarkers.push(to);
        } else {
          fallbackDestMarkers.push(to);
        }
      }
    }
  }

  void usedKeys;
  return { grid, boardW, boardH, marbleCell, posCell, center, current, moveIndex, fallbackDestMarkers, ascii };
}

function seatColorize(text, c, opts) {
  if (opts.noColor || opts.color === false || !PALETTE[c % PALETTE.length]) return text;
  return ansi(colorNameForSeat(c), true, text);
}

function renderBoardBox(built, opts, boxW, boxH) {
  const { grid, boardW, boardH } = built;
  const innerW = boxW - 2;
  const innerH = boxH - 2;
  const offR = Math.max(0, Math.floor((boardH - innerH) / 2));
  const offC = Math.max(0, Math.floor((boardW - innerW) / 2));
  const lines = [];
  lines.push('+' + '-'.repeat(innerW) + '+');
  for (let r = 0; r < innerH; r++) {
    const gr = Math.min(boardH - 1, r + offR);
    let rowStr = '';
    for (let c = 0; c < innerW; c++) {
      const gc = Math.min(boardW - 1, c + offC);
      const ch = grid[gr][gc];
      rowStr += ch;
    }
    lines.push('|' + rowStr + '|');
  }
  lines.push('+' + '-'.repeat(innerW) + '+');
  while (lines.length < boxH) lines.push('|' + ' '.repeat(innerW) + '|');
  return lines.slice(0, boxH).map(l => fitLine(l, boxW));
}

function describeLegalMove(m, idx) {
  if (!m) return '';
  const parts = (m.steps || []).map(st => {
    const from = st.from === -1 ? 'base' : st.from === -2 ? 'ctr' : String(st.from);
    const to = st.to === -1 ? 'base' : st.to === -2 ? 'ctr' : st.to >= 0 ? `s${Math.floor(st.to / 14)}:${st.to}` : String(st.to);
    return `${SEAT_LETTERS[st.c] || st.c}${(st.i || 0) + 1}:${from}>${to}`;
  });
  return `${idx + 1}. id=${m.id} ${parts.join(' ')}`;
}

function renderCompact(v, built, opts, cols, rows, chatLines, statusText) {
  const { s, legal, marbles } = v;
  const ascii = built.ascii;
  const lines = [];
  lines.push(fitLine(statusText, cols));
  lines.push(fitLine(`Compact cross: seg=${s.segments} step=${s.step} len=${v.length} die=${v.die == null ? '-' : v.die} phase=${v.phase}`, cols));
  const legend = `Seats: ${Array.from({ length: s.n || marbles.length }, (_, c) => `${SEAT_LETTERS[c]}=${(v.players[c] && v.players[c].name) || 'P' + (c + 1)}`).join(' ')}`;
  lines.push(fitLine(legend, cols));
  lines.push(fitLine(`Bases: ${marbles.map((r, c) => `${SEAT_LETTERS[c]}[${r.filter(p => p === -1).length}]`).join(' ')}  Home: ${marbles.map((r, c) => `${SEAT_LETTERS[c]}[${r.filter(p => p >= v.length).length}]`).join(' ')}  Center/write-off(W): ${marbles.flat().filter(p => p === -2).length}`, cols));
  for (let r = 0; r < built.grid.length && lines.length < rows - 5; r += 1) {
    const line = built.grid[r].join('').trimEnd();
    if (line.trim()) lines.push(fitLine('B|' + line.slice(0, Math.max(0, cols - 2)), cols));
  }
  if (built.current) lines.push(fitLine('Sel ' + describeLegalMove(built.current, built.moveIndex) + (built.fallbackDestMarkers.length ? ` segDst=${built.fallbackDestMarkers.join(',')}` : ''), cols));
  else lines.push(fitLine(`Legal: ${legal.length} (arrows cycle, Enter play, r roll)`, cols));
  for (const cl of chatLines.slice(-2)) { if (lines.length < rows - 1) lines.push(fitLine(cl, cols)); }
  while (lines.length < rows - 1) lines.push('');
  lines.push(fitLine('</> cycle Enter play r roll c chat Esc lobby', cols));
  return lines.slice(0, rows).map(l => fitLine(l, cols));
}

function renderAggravation(state = {}, opts = {}) {
  const cols = Math.max(20, opts.cols || (opts.width || 80));
  const rows = Math.max(6, opts.rows || (opts.height || 24));
  const ascii = Boolean(opts.ascii || opts.noColor);
  const v = normalizeView(state);
  const moveIndex = state.moveIndex || opts.moveIndex || 0;
  const built = buildBoardGrid(v, { ...opts, ascii, moveIndex });
  const chatMessages = Array.isArray(state.chat) ? state.chat : (Array.isArray(state.chatMessages) ? state.chatMessages : []);
  const chatLines = chatMessages.map(m => `${m.name || ('P' + (m.seat !== undefined ? m.seat : ''))}: ${String(m.text || '')}`);
  const playersLabel = v.players.map((p, i) => `${SEAT_LETTERS[i]}:${(p && p.name ? p.name : 'P' + (i + 1)).slice(0, 10)}${p && p.isBot ? '(bot)' : ''}${i === v.turn ? '*' : ''}`).join(' ');
  const statusText = `Aggravation ${v.game.id ? String(v.game.id).slice(0, 8) : ''} ${v.status} | ${playersLabel}`.trim();

  if (cols < 70 || rows < 20) {
    return renderCompact(v, built, opts, cols, rows, chatLines, statusText).join('\n');
  }

  const bodyH = rows - 3;
  const totalLines = [];
  totalLines.push(fitLine(statusText, cols));

  const leftW = Math.min(56, Math.floor(cols * 0.68));
  const rightW = cols - leftW - 1;
  const boardBox = renderBoardBox(built, opts, leftW, bodyH);
  const rightLines = [];
  rightLines.push(fitLine(`Turn: ${v.players[v.turn]?.name || SEAT_LETTERS[v.turn] || v.turn} (${v.turn})${v.turn === v.seat ? ' YOU' : ''}`, rightW));
  rightLines.push(fitLine(`Phase: ${v.phase}  Die: ${v.die == null ? '-' : v.die}  Seat: ${v.seat}`, rightW));
  if (v.opening) rightLines.push(fitLine(`Opening rolls: ${(v.opening.rolls || []).map(r => `${SEAT_LETTERS[r.seat]}=${r.die}`).join(',') || 'none'}`, rightW));
  rightLines.push(fitLine(`Bases B0-B${(v.s.n || 1) - 1} Home H* Write-off W/◎ center`, rightW));
  rightLines.push(fitLine(`Legal moves: ${v.legal.length}  Sel: ${v.legal.length ? (moveIndex % v.legal.length) + 1 : 0}`, rightW));
  if (built.current) {
    const desc = describeLegalMove(built.current, built.moveIndex);
    for (let i = 0; i < desc.length; i += Math.max(8, rightW)) rightLines.push(fitLine(i === 0 ? desc.slice(0, rightW) : desc.slice(i, i + rightW), rightW));
  } else {
    rightLines.push(fitLine(v.phase === 'move' ? 'No legal moves (pass auto/server)' : 'Roll (r) when your turn', rightW));
  }
  if (built.fallbackDestMarkers.length) rightLines.push(fitLine('Seg dst: ' + built.fallbackDestMarkers.join(','), rightW));
  rightLines.push(fitLine('--- Chat ---', rightW));
  const maxChat = Math.max(0, bodyH - rightLines.length - (state.composing ? 2 : 0));
  const shown = chatLines.slice(-maxChat);
  for (const cl of shown) rightLines.push(fitLine(cl, rightW));
  while (rightLines.length < bodyH - (state.composing ? 1 : 0)) rightLines.push(' '.repeat(rightW));
  if (state.composing) rightLines.push(fitLine(`Chat: ${String(state.draft || '').slice(0, rightW - 6)}_`, rightW));

  for (let r = 0; r < bodyH; r++) {
    const l = boardBox[r] || ('|' + ' '.repeat(leftW - 2) + '|');
    const rr = rightLines[r] || '';
    totalLines.push(fitLine(l + ' ' + rr, cols));
  }

  totalLines.push(fitLine(`B=bases H=home W/◎=center(write-off) ○/s=start ${ascii ? '*' : '☆'}=star > src * dst | chat: ${state.chatStatus || (chatMessages.length + ' msgs')}`, cols));
  totalLines.push(fitLine(`←/→ cycle legal  Enter move  r roll  p pass  c chat  Esc lobby`, cols));

  return totalLines.slice(0, rows).map(l => fitLine(l, cols)).join('\n');
}

function createAggravationScreen(ctx = {}, options = {}) {
  const client = options.client || (ctx.backend && typeof ctx.backend.getAggravation === 'function' ? ctx.backend.getAggravation() : null) || options.createClient?.();
  const state = {
    game: null,
    gameId: options.gameId || null,
    legal: [],
    moveIndex: 0,
    chat: [],
    chatStatus: '',
    composing: false,
    draft: '',
    statusLine: '',
    busy: false,
    closed: false,
  };

  function myTurn(g) {
    return Boolean(g && g.status === 'active' && g.turn === g.seat && g.seat >= 0);
  }

  async function syncFromClient() {
    if (client && client.store && client.store.game) {
      state.game = client.store.game;
      state.gameId = state.game.id || state.gameId;
      state.legal = Array.isArray(state.game.legal) ? state.game.legal : [];
      if (state.moveIndex >= state.legal.length) state.moveIndex = 0;
    }
    if (client && client.chatStore && client.chatStore.gameId === state.gameId) {
      state.chat = client.chatStore.messages || [];
    }
    ctx.requestRender?.();
  }

  const onState = () => { syncFromClient().catch(() => {}); };
  if (client && typeof client.on === 'function') client.on('state', onState);

  async function open(target = state.gameId, opts = {}) {
    if (!client) return { ok: false, error: 'no_aggravation_client' };
    if (!target) return { ok: false, error: 'no_game_id' };
    state.statusLine = 'Binding Aggravation table...';
    ctx.requestRender?.();
    const b = await client.bind(target, { focus: true, reason: 'tui_open' });
    state.gameId = target;
    await syncFromClient();
    try {
      const ch = await client.bindChat(target);
      state.chatStatus = ch.bound ? 'bound' : 'unbound';
      state.chat = ch.messages || [];
    } catch (e) {
      state.chatStatus = 'chat error';
    }
    state.statusLine = b && b.verified ? 'Bound' : 'Bound refused (polling fallback)';
    ctx.requestRender?.();
    return { ok: Boolean(b && (b.verified || b.game || state.game)), bound: Boolean(b && b.verified) };
  }

  async function handleKey(ev = {}) {
    if (state.closed) return;
    const name = ev.name || ev.type;
    const ch = ev.ch !== undefined ? ev.ch : (name === 'char' ? '' : '');
    const key = (ev.type === 'key' ? (ev.name === 'char' ? ch : ev.name) : (name === 'char' ? ch : name));

    if (state.composing) {
      if (key === 'esc') { state.composing = false; state.draft = ''; ctx.requestRender?.(); return; }
      if (key === 'enter') {
        const text = state.draft.trim();
        state.composing = false;
        state.draft = '';
        if (text && client) {
          const r = await client.sendChat(text);
          state.chatStatus = r.ok ? 'sent' : (r.error || 'chat failed');
          await syncFromClient();
        }
        ctx.requestRender?.();
        return;
      }
      if (key === 'backspace') { state.draft = state.draft.slice(0, -1); ctx.requestRender?.(); return; }
      if (ch && typeof ch === 'string' && ch.length === 1) { state.draft = (state.draft + ch).slice(0, 120); ctx.requestRender?.(); }
      return;
    }

    if (key === 'esc') {
      state.closed = true;
      if (client && typeof client.unbind === 'function') client.unbind();
      if (ctx.goLobby) await ctx.goLobby();
      else if (ctx.closeGame) ctx.closeGame();
      return { closed: true };
    }
    if (!client || state.busy) return;
    const g = state.game;
    const legalLen = state.legal.length;
    if (key === 'left' || (key === 'h') || (key === 'up') || ch === 'h') {
      if (legalLen) state.moveIndex = (state.moveIndex - 1 + legalLen) % legalLen;
      ctx.requestRender?.(); return;
    }
    if (key === 'right' || key === 'l' || key === 'down' || ch === 'l') {
      if (legalLen) state.moveIndex = (state.moveIndex + 1) % legalLen;
      ctx.requestRender?.(); return;
    }
    if (ch === 'c') { state.composing = true; state.draft = ''; ctx.requestRender?.(); return; }
    if (ch === 'r') {
      if (g && g.phase === 'roll') {
        state.busy = true;
        try { const r = await client.roll(); state.statusLine = r.ok ? '' : (r.error || 'roll failed'); await syncFromClient(); }
        finally { state.busy = false; ctx.requestRender?.(); }
      }
      return;
    }
    if (ch === 'p') {
      if (g && (g.phase === 'move' || g.phase === 'play') && !state.legal.length) {
        state.busy = true;
        try { const r = await client.pass(); state.statusLine = r.ok ? '' : (r.error || 'pass failed'); await syncFromClient(); }
        finally { state.busy = false; ctx.requestRender?.(); }
      }
      return;
    }
    if (key === 'enter') {
      if (g && state.legal.length && myTurn(g)) {
        const m = state.legal[state.moveIndex % state.legal.length];
        state.busy = true;
        try { const r = await client.move(m.id); state.statusLine = r.ok ? '' : (r.error || 'move failed'); await syncFromClient(); }
        finally { state.busy = false; ctx.requestRender?.(); }
      } else if (g && g.phase === 'roll' && g.turn === g.seat) {
        state.busy = true;
        try { const r = await client.roll(); state.statusLine = r.ok ? '' : (r.error || 'roll failed'); await syncFromClient(); }
        finally { state.busy = false; ctx.requestRender?.(); }
      }
      return;
    }
  }

  async function refresh(opts = {}) {
    if (!client || !state.gameId) return state.game;
    try { await client.getState(opts.forceUnbound ? { forceUnbound: true } : {}); } catch (_) {}
    await syncFromClient();
    return state.game;
  }

  async function close() {
    state.closed = true;
    if (client && typeof client.removeListener === 'function') client.removeListener('state', onState);
    if (client && typeof client.unbind === 'function') client.unbind();
  }

  return {
    id: 'aggravation',
    state,
    render(opts = {}) {
      const size = opts.cols ? opts : (ctx.getSize ? ctx.getSize() : { cols: 80, rows: 24 });
      return renderAggravation({ ...state, statusLine: state.statusLine }, { ...opts, cols: size.cols, rows: size.rows });
    },
    handleKey,
    open,
    refresh,
    close,
  };
}

module.exports = {
  renderAggravation,
  createAggravationScreen,
  buildBoardGrid,
  normalizeView,
  pointXZ,
  starPositions,
  startPositions,
  SEAT_LETTERS,
  SEAT_GLYPHS,
};
