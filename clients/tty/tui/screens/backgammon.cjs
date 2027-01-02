'use strict';

const { cleanText, truncateVisible, padVisible, visibleWidth, composeGrid, borderBox } = require('../ansi.cjs');
const {resolveRenderOpts, leftRight, hr, composeScreenGrid} = require('./common.cjs');
const { isBgBarFrom, isBgOffTo, formatBgMoveLabel, formatBgMoveLine, parseBgMoveInput } = require('../format.cjs');
const { cubeState, cubeViewInfo, cubeDeadlineRemainingMs, formatCubeRatio, formatCubeRatios } = require('../../backgammon-core.cjs');

function fmtSigned(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 'n/a';
  return v > 0 ? '+' + String(v) : String(v);
}

function fmtInt(n) {
  const v = Number(n);
  return Number.isFinite(v) ? String(v) : 'n/a';
}

function playersArr(g) {
  if (!g || !g.players) return [];
  if (Array.isArray(g.players)) return g.players.filter(Boolean);
  if (typeof g.players === 'object') return Object.values(g.players).filter(Boolean);
  return [];
}

function playerName(p, fallback) {
  if (!p || typeof p !== 'object') return fallback;
  return cleanText(p.name || p.displayName || p.username || fallback);
}

function barVal(g, seat) {
  return Array.isArray(g && g.bar) && g.bar[seat] !== undefined ? Number(g.bar[seat]) || 0 : 0;
}

function offVal(g, seat) {
  return Array.isArray(g && g.off) && g.off[seat] !== undefined ? Number(g.off[seat]) || 0 : 0;
}

function reviewRemainingMs(g, nowMs = Date.now()) {
  if (!g || !g.rollReview) return 0;
  const until = Number(g.rollReview.until);
  return Number.isFinite(until) && until > nowMs ? until - nowMs : 0;
}

function bgTurnLabel(g) {
  if (!g) return 'unknown';
  const players = playersArr(g);
  const n0 = playerName(players[0], 'Player 0');
  const n1 = playerName(players[1], 'Player 1');
  if (g.status === 'waiting') return 'Waiting for opponent';
  if (g.status && g.status !== 'active') return `Game ${g.status}`;
  if (g.opening) {
    const seat = g.seat;
    if (seat === 0 || seat === 1) return `Opening roll (your die ${g.opening.dice && g.opening.dice[seat] != null ? g.opening.dice[seat] : '-'})`;
    return 'Opening roll';
  }
  if (g.turn === 0 || g.turn === 1) {
    const isYou = g.seat === g.turn;
    const who = g.turn === 0 ? n0 : n1;
    return isYou ? `You (seat ${g.turn})` : `${who} (seat ${g.turn})`;
  }
  return `turn=${String(g.turn)}`;
}

function diceLabel(g, ascii) {
  if (!g) return '(none)';
  if (g.opening && Array.isArray(g.opening.dice) && !Array.isArray(g.dice)) {
    return 'open ' + g.opening.dice.map(d => `[${d == null ? '-' : d}]`).join('');
  }
  const d = Array.isArray(g.dice) ? g.dice : [];
  if (!d.length) {
    if (g.opening && Array.isArray(g.opening.dice)) return 'open ' + g.opening.dice.map(x => `[${x == null ? '-' : x}]`).join('');
    return ascii ? '(not rolled)' : '(not rolled)';
  }
  return d.map(x => `[${x}]`).join('');
}

function cubeOwnerText(g, c) {
  const cs = c || cubeState(g || {});
  if (cs.owner === null || cs.owner === undefined) return 'centered';
  if (cs.ownerSeat === 0 || cs.ownerSeat === 1) {
    const players = playersArr(g || {});
    const nm = playerName(players[cs.ownerSeat], '');
    return nm ? `seat ${cs.ownerSeat} (${nm})` : `seat ${cs.ownerSeat}`;
  }
  return String(cs.owner);
}

function cubeRulesSummary(g, ascii = true) {
  const r = g && g.cubeRules;
  if (!r || typeof r !== 'object') return '';
  const x = ascii ? 'x' : '×';
  return `cap ${r.limit}${x} first=${r.first} funds=${r.funds} timeout=${r.timeout}(${r.seconds}s) min=${r.minimum}${r.unit === 'percent' ? '%' : 'c'} pause=${r.pause}s`;
}

function cubeAnchorForState(g, state) {

  if (g && g.clockServerNow !== undefined && g.clockServerNow !== null && state && Number.isFinite(state.cubeAnchorLocalMs)) {
    return state.cubeAnchorLocalMs;
  }
  return null;
}

function cubeLineText(g, maxW = 60, ascii = true, state = null) {
  const game = g || {};
  if (game.cubeRules && typeof game.cubeRules === 'object') {
    const nowMs = (state && Number.isFinite(state.cubeNowMs)) ? state.cubeNowMs : Date.now();
    const info = cubeViewInfo(game, nowMs, cubeAnchorForState(game, state));
    const ownerLabel = info.owner === null ? 'center' : `s${info.owner}`;
    const parts = [];
    if (game.status === 'waiting') {
      parts.push(`rules ${cubeRulesSummary(game, ascii)}`);
    } else {
      const rArr = info.ratios || (info.event && info.event.ratios) || [1, 1];
      const rTxt = (Array.isArray(rArr) && rArr[0] === rArr[1])
        ? formatCubeRatio(rArr[0], ascii)
        : `${rArr[0]}x/${rArr[1]}x`;
      parts.push(`${ownerLabel} ${rTxt}`);
      if (info.pendingOffer) {
        parts.push(`offer:s${info.offeredBy !== null ? info.offeredBy : '?'}`);
      } else {
        parts.push('noOffer');
      }
    }
    if (info.spectator) {

      if (info.proposal) parts.push(`prop:${formatCubeRatios(info.proposal, ascii)}`);
    } else if (info.account) {

      parts.push(`Net:${fmtSigned(info.account.net)} Liab:${info.account.liability}`);
    }

    if (info.pendingOffer && info.remainingMs !== null && info.deadlineMs !== null) {
      const secs = Math.max(0, Math.ceil(info.remainingMs / 1000));
      parts.push(`${secs}s`);
    }
    if (state && state.cubeBanner && state.cubeBannerGameId && state.cubeBannerGameId === game.id) {
      parts.push(state.cubeBanner);
    }
    let s = cleanText('Cube: ' + parts.join(' '));
    if (ascii) s = s.replace(/[^\x20-\x7e]/g, '');
    return truncateVisible(s, Math.max(8, Number(maxW) || 60));
  }

  const c = cubeState(game);
  let s = `Cube: ${c.value} ${cubeOwnerText(game, c)}`;
  if (c.pendingOffer) {
    const ov = c.offer && Number(c.offer.value) > 0 ? c.offer.value : c.value * 2;
    let by = c.offeredBySeat !== null && c.offeredBySeat !== undefined
      ? `seat ${c.offeredBySeat}`
      : (c.offeredBy !== null && c.offeredBy !== undefined ? String(c.offeredBy) : 'unknown');
    if (c.offeredBySeat === 0 || c.offeredBySeat === 1) {
      const players = playersArr(game || {});
      const nm = playerName(players[c.offeredBySeat], '');
      if (nm) by += ` ${nm}`;
    }
    s += ` | offer ${ov} by ${by}`;
  } else {
    s += ' | no offer';
  }
  s = cleanText(s);
  if (ascii) s = s.replace(/[^\x20-\x7e]/g, '');
  return truncateVisible(s, Math.max(8, Number(maxW) || 60));
}

function cubePreviewPanelLines(g, state = {}, ascii = true) {
  const game = g || {};
  const info = cubeViewInfo(game, Date.now(), cubeAnchorForState(game, state));
  const p = info.preview;
  const rAscii = (n) => formatCubeRatio(n, true);
  if (info.spectator) {
    return [
      'Spectator view (public cubeProposal only)',
      info.pendingOffer ? `Offer pending by seat ${info.offeredBy}` : 'No offer pending',
      info.proposal ? `Public proposal: ${formatCubeRatios(info.proposal, true)}` : 'No public proposal',
      'No quote/decision/account for spectators',
      'Close preview: n or Esc',
    ].map(s => ascii ? s.replace(/[^\x20-\x7e]/g, '') : s);
  }
  if (!game.cubeRules || !p) {
    const why = game.doubleOffer != null
      ? 'Offer already pending'
      : game.status !== 'active'
        ? `Table status ${game.status || '?'} (not active)`
        : game.opening
          ? 'Opening roll not finished'
          : Array.isArray(game.dice) && game.dice.length
            ? 'Dice already rolled this turn'
            : (game.rollReview && Number(game.rollReview.until) > Date.now())
              ? 'Roll review in progress'
              : (game.seat !== game.turn ? 'Not your turn' : 'Rules eligibility not met (first/cap/attempts)');
    return [
      `No double preview now (v${game.version ?? '?'})`,
      `Reason: ${why}`,
      'No quote key from server — cannot send double.',
      'Close preview: n or Esc',
    ].map(s => ascii ? s.replace(/[^\x20-\x7e]/g, '') : s);
  }
  const rows = [];
  const tag = p.forced ? 'FORCED PASS (ends game!)' : (p.partial ? 'PARTIAL RAISE preview' : 'Double preview');
  rows.push(`${tag} [v${game.version ?? '?'}]`);
  if (Array.isArray(p.add)) {
    rows.push(`Add by payer s0=${fmtInt(p.add[0])} s1=${fmtInt(p.add[1])}`);
  } else rows.push('Add: n/a');
  rows.push(`You add ${fmtInt(p.youAdd)} | opp ${fmtInt(p.opponentAdd)}`);
  if (Array.isArray(p.ratios)) {
    rows.push(`Collect s0=${rAscii(p.ratios[0])} s1=${rAscii(p.ratios[1])}`);
  } else rows.push('Collect ratios: n/a');
  rows.push(`Pass (your net): ${fmtSigned(p.pass)}`);
  rows.push(`Liab now ${fmtInt(p.liabilityNow)} -> ${fmtInt(p.liabilityAfter)}`);
  rows.push(`Quote key: ${p.key || '(none)'}`);
  if (p.forced) {
    rows.push('Sends pass immediately on confirm!');
  } else {
    rows.push(game.freePlay ? 'Simulated chips (bank untouched)' : 'Each side pays its add on accept');
  }
  if (p.canOffer) {
    rows.push('Confirm: y or Enter (sends quote)');
    rows.push('Cancel: n or Esc (no offer sent)');
  } else {
    rows.push(`Blocked: ${p.blocked || 'no quote key'}`);
    rows.push('Close: n or Esc (confirm disabled)');
  }
  return rows.map(s => ascii ? s.replace(/[^\x20-\x7e]/g, '') : s);
}

function cubeOfferPanelLines(g, state = {}, ascii = true) {
  const game = g || {};
  const info = cubeViewInfo(game, Date.now(), cubeAnchorForState(game, state));
  const d = info.decision;
  const rows = [];
  const clean = s => ascii ? s.replace(/[^\x20-\x7e]/g, '') : s;
  if (info.spectator) {
    rows.push('Spectator view (public cube info only)');
    rows.push(info.pendingOffer ? `Offer by seat ${info.offeredBy}` : 'No offer pending');
    rows.push(info.proposal ? `Public proposal: ${formatCubeRatios(info.proposal, true)}` : `Ratios: ${formatCubeRatios(info.ratios, true)}`);
    if (info.pendingOffer && info.remainingMs !== null) {
      rows.push(`Deadline: ${Math.max(0, Math.ceil(info.remainingMs / 1000))}s (server resolves)`);
    }
    rows.push('No seat keys (spectator)');
    return rows.map(clean);
  }
  const title = d && d.revised ? 'Revised cube quote' : `Cube offer by seat ${info.offeredBy !== null ? info.offeredBy : '?'}`;
  rows.push(`${title} [v${game.version ?? '?'}]`);
  if (d && Array.isArray(d.add)) rows.push(`Add by payer s0=${fmtInt(d.add[0])} s1=${fmtInt(d.add[1])}`);
  if (d) {
    rows.push(`You add ${fmtInt(d.youAdd)} | opp ${fmtInt(d.opponentAdd)}`);
    if (Array.isArray(d.ratios)) rows.push(`Collect s0=${formatCubeRatio(d.ratios[0], true)} s1=${formatCubeRatio(d.ratios[1], true)}`);
    rows.push(`Pass (your net): ${fmtSigned(d.pass)}`);
    rows.push(`Liab now ${fmtInt(d.liabilityNow)} -> ${fmtInt(d.liabilityAfter)}`);
  }
  if (info.remainingMs !== null) {
    rows.push(`Deadline: ${Math.max(0, Math.ceil(info.remainingMs / 1000))}s (server resolves expiry)`);
  } else {
    rows.push('Deadline: none (no countdown)');
  }
  if (info.canRespond && d) {
    if (d.revised) {
      rows.push(d.isOfferer ? 'a:Approve x:Withdraw (respond=true)' : 'a:Approve x:Decline (respond=true)');
    } else {
      rows.push('a:Accept x:Decline (respond=true)');
    }
  } else {
    rows.push(d && d.revised
      ? 'Keys disabled: cubeDecision.respond=false'
      : (d && d.isOfferer ? 'Waiting for opponent (respond=false)' : 'Keys disabled (respond=false)'));
  }
  return rows.map(clean);
}

function cubeErrorStatus(verb, r) {
  const code = (r && r.error) || (r && r.raw && r.raw.error) || 'error';
  const srvMsg = r && r.raw && typeof r.raw.message === 'string'
    ? r.raw.message
    : (r && typeof r.message === 'string' && r.message !== code ? r.message : '');
  return `${verb} failed: ${code}${srvMsg ? ' | ' + srvMsg : ''}`;
}

function checkerGlyph(seat, ascii) {
  if (seat === 0) return ascii ? 'O' : '●';
  return ascii ? 'X' : '○';
}

const BG_VIEW_MODES = Object.freeze(['checkers', 'values', 'counts']);
const BG_BAR_W = 5;
const BG_OFF_W = 5;

function bgViewMode(state = {}) {
  const st = state || {};
  const raw = st.viewMode !== undefined && st.viewMode !== null ? st.viewMode
    : (st.bgViewMode !== undefined && st.bgViewMode !== null ? st.bgViewMode : st.boardView);
  if (typeof raw === 'number') return BG_VIEW_MODES[raw] || 'checkers';
  const s = String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase();
  if (s === '1' || s === 'checkers' || s === 'checker') return 'checkers';
  if (s === '2' || s === 'values' || s === 'value' || s === 'chip values' || s === 'chips') return 'values';
  if (s === '3' || s === 'counts' || s === 'count') return 'counts';
  return 'checkers';
}

function nextBgViewMode(cur) {
  const m = BG_VIEW_MODES.includes(cur) ? cur : bgViewMode({ viewMode: cur });
  const i = BG_VIEW_MODES.indexOf(m);
  return BG_VIEW_MODES[(i + 1) % BG_VIEW_MODES.length];
}

function asciiClean(str, ascii) {
  const s = cleanText(str === undefined || str === null ? '' : str);
  return ascii ? s.replace(/[^\x20-\x7e]/g, '') : s;
}

function fitCell(str, w) {
  const ww = Math.max(1, Math.floor(Number(w) || 1));
  return padVisible(truncateVisible(String(str === undefined || str === null ? '' : str), ww), ww);
}

function slotFit(str, slotW) {
  const w = Math.max(1, slotW);
  const t = truncateVisible(String(str === undefined || str === null ? '' : str), w);
  const tw = visibleWidth(t);
  const pad = Math.max(0, w - tw);
  const left = Math.floor(pad / 2);
  return ' '.repeat(left) + t + ' '.repeat(pad - left);
}

function numFromItem(item) {
  if (item === null || item === undefined) return null;
  if (typeof item === 'number') return Number.isFinite(item) ? item : null;
  if (typeof item === 'string') {
    const s = item.trim().replace(/^\$/, '').replace(/,/g, '');
    const m = /^([0-9]+(?:\.[0-9]+)?)\s*([kKmM])?$/.exec(s);
    if (!m) return null;
    const base = Number(m[1]);
    if (!Number.isFinite(base)) return null;
    const mult = m[2] ? (m[2].toUpperCase() === 'M' ? 1e6 : 1e3) : 1;
    return base * mult;
  }
  if (typeof item === 'object') {
    for (const k of ['value', 'denomination', 'chipValue', 'amount', 'val']) {
      if (item[k] !== undefined && item[k] !== null) {
        const n = numFromItem(item[k]);
        if (n !== null) return n;
      }
    }
  }
  return null;
}

function fmtChipVal(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '';
  if (n === 0) return '0';
  const abs = Math.abs(n);
  if (abs >= 1e6) {
    const v = n / 1e6;
    return (Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/\.?0+$/, '')) + 'M';
  }
  if (abs >= 1000) {
    const v = n / 1000;
    return (Number.isInteger(v) ? String(v) : v.toFixed(1).replace(/\.0$/, '')) + 'K';
  }
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)));
}

function fmtTotalVal(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '';
  if (Number.isInteger(n) && Math.abs(n) < 1e6) return String(n);
  return fmtChipVal(n);
}

function labelFromItem(item, ascii) {
  if (item === null || item === undefined) return '';
  if (typeof item === 'object' && !Array.isArray(item)) {
    for (const k of ['label', 'shortLabel', 'denomLabel', 'text']) {
      if (typeof item[k] === 'string' && item[k].trim()) {
        const s = asciiClean(item[k], ascii);
        if (s) return s;
      }
    }
  }
  if (typeof item === 'string') return asciiClean(item, ascii);
  const n = numFromItem(item);
  return n !== null ? asciiClean(fmtChipVal(n), ascii) : '';
}

function normValEntry(item, ascii) {
  const value = numFromItem(item);
  const label = labelFromItem(item, ascii);
  const effValue = value !== null ? value : numFromItem(label);
  return { value: effValue, label };
}

function entryEmpty(it) {
  return !it || (it.value === null && !it.label);
}

function resolveSeatUnitSpec(g, state, s, ascii) {
  for (const mapField of ['checkerValues', 'chipValues']) {
    const m = g && g[mapField];
    if (m && typeof m === 'object') {
      const e = Array.isArray(m) ? m[s] : (m[s] !== undefined ? m[s] : m['seat' + s]);
      if (e !== undefined && e !== null) {
        const spec = { value: numFromItem(e), label: labelFromItem(e, ascii) };
        if (spec.value !== null) spec.label = spec.label || asciiClean(fmtChipVal(spec.value), ascii);
        if (spec.value !== null || spec.label) return spec;
      }
    }
  }
  const cs = g && g.checkerStyles;
  let e;
  if (Array.isArray(cs)) e = cs[s];
  else if (cs && typeof cs === 'object') e = cs[s] !== undefined ? cs[s] : cs['seat' + s];
  if (e === undefined || e === null) return null;

  let styleKey = null;
  if (typeof e === 'number') {
    return { value: e, label: asciiClean(fmtChipVal(e), ascii) };
  } else if (typeof e === 'string') {
    const es = e.trim();
    if (!es) return null;
    if (/^\$?\d/.test(es)) {
      return { value: numFromItem(es), label: asciiClean(es, ascii) };
    }
    styleKey = es;
  } else if (typeof e === 'object') {
    const spec = { value: numFromItem(e), label: labelFromItem(e, ascii) };
    if (spec.value !== null) spec.label = spec.label || asciiClean(fmtChipVal(spec.value), ascii);
    if (spec.value !== null || spec.label) return spec;
    styleKey = e.id || e.key || null;
  }
  if (!styleKey) return null;
  const maps = [
    g && g.checkerStyleValues, g && g.styleValues, g && g.checkerStylesMeta, g && g.styles,
    state && state.checkerStyleValues, state && state.styleValues, state && state.styles,
  ];
  for (const src of maps) {
    if (!src || typeof src !== 'object') continue;
    const def = Array.isArray(src)
      ? src.find(x => x && typeof x === 'object' && (x.id === styleKey || x.key === styleKey))
      : src[styleKey];
    if (def === undefined || def === null) continue;
    if (typeof def === 'number') return { value: def, label: asciiClean(fmtChipVal(def), ascii) };
    const dspec = { value: numFromItem(def), label: labelFromItem(def, ascii) };
    if (dspec.value !== null) dspec.label = dspec.label || asciiClean(fmtChipVal(dspec.value), ascii);
    if (dspec.value !== null || dspec.label) return dspec;
  }

  const cubeStakeCandidates = [
    g && g.cubeAccount && g.cubeAccount.stake,
    g && g.cubeStake,
    (g && g.cubeRules && typeof g.cubeRules === 'object') ? g.baseStake : undefined,
  ];
  for (const cs of cubeStakeCandidates) {
    if (cs === undefined || cs === null || cs === '') continue;
    const n = Number(cs);
    if (Number.isFinite(n) && n > 0) return { value: n, label: asciiClean(fmtChipVal(n), ascii) };
  }
  return null;
}

function bgOnBoardCount(g, s) {
  const board = g && Array.isArray(g.board) ? g.board : [];
  let n = 0;
  for (let i = 0; i < 24; i++) {
    const v = Number(board[i]) || 0;
    if ((s === 0 && v > 0) || (s === 1 && v < 0)) n += Math.abs(v);
  }
  return n;
}

function bgPipsForSeat(g, s) {
  const board = g && Array.isArray(g.board) ? g.board : [];
  let pips = barVal(g, s) * 25;
  for (let i = 0; i < 24; i++) {
    const v = Number(board[i]) || 0;
    if ((s === 0 && v > 0) || (s === 1 && v < 0)) {
      const dist = s === 0 ? (i + 1) : (24 - i);
      pips += dist * Math.abs(v);
    }
  }
  return pips;
}

function deriveBgValues(g, state, ascii) {
  g = g || {};
  const board = Array.isArray(g.board) ? g.board : new Array(24).fill(0);
  const pointVals = Array.from({ length: 24 }, () => []);
  const barFromCheckers = [[], []];
  const seatUnits = [resolveSeatUnitSpec(g, state, 0, ascii), resolveSeatUnitSpec(g, state, 1, ascii)];
  let anyReal = Boolean(seatUnits[0] || seatUnits[1]);

  const noteReal = arr => { if (Array.isArray(arr) && arr.some(it => !entryEmpty(it))) anyReal = true; };

  const fillPointEntry = (i, entry) => {
    const v = Number(board[i]) || 0;
    const cnt = Math.max(1, Math.abs(v));
    if (Array.isArray(entry)) {
      pointVals[i] = entry.map(it => normValEntry(it, ascii));
      noteReal(pointVals[i]);
    } else if (entry && typeof entry === 'object' && Array.isArray(entry.values)) {
      pointVals[i] = entry.values.map(it => normValEntry(it, ascii));
      noteReal(pointVals[i]);
    } else if (entry !== null && entry !== undefined && entry !== '' && entry !== false) {
      const it = normValEntry(entry, ascii);
      if (!entryEmpty(it)) {
        pointVals[i] = Array.from({ length: cnt }, () => it);
        anyReal = true;
      }
    }
  };

  const fillSeatList = (s, list) => {
    if (!Array.isArray(list)) return;
    const hasLoc = list.some(it => it && typeof it === 'object' && !Array.isArray(it) && (
      Number.isFinite(Number(it.point)) || Number.isFinite(Number(it.pos)) || Number.isFinite(Number(it.index)) ||
      it.bar === true || it.onBar === true
    ));
    if (hasLoc) {
      for (const it of list) {
        if (!it || typeof it !== 'object') continue;
        const pt = Number(it.point !== undefined ? it.point : (it.pos !== undefined ? it.pos : it.index));
        const e = normValEntry(it, ascii);
        if (it.bar === true || it.onBar === true || !Number.isInteger(pt) || pt < 0 || pt > 23) barFromCheckers[s].push(e);
        else pointVals[pt].push(e);
      }
      noteReal(barFromCheckers[s]);
      for (let i = 0; i < 24; i++) noteReal(pointVals[i]);
      return;
    }

    let cur = 0;
    for (let i = 0; i < 24; i++) {
      const v = Number(board[i]) || 0;
      const seat = v > 0 ? 0 : (v < 0 ? 1 : -1);
      if (seat !== s) continue;
      const cnt = Math.abs(v);
      for (let k = 0; k < cnt && cur < list.length; k++, cur++) {
        pointVals[i].push(normValEntry(list[cur], ascii));
      }
    }
    while (cur < list.length) barFromCheckers[s].push(normValEntry(list[cur++], ascii));
    for (let i = 0; i < 24; i++) noteReal(pointVals[i]);
    noteReal(barFromCheckers[s]);
  };

  const ck = g.checkers;
  const ckSrc = (ck && !Array.isArray(ck) && typeof ck === 'object' && (Array.isArray(ck.board) || Array.isArray(ck.points)))
    ? (ck.board || ck.points) : ck;

  if (Array.isArray(ckSrc)) {
    if (ckSrc.length === 24) {
      for (let i = 0; i < 24; i++) fillPointEntry(i, ckSrc[i]);
    } else if (ckSrc.length === 2 && (Array.isArray(ckSrc[0]) || Array.isArray(ckSrc[1]))) {
      fillSeatList(0, ckSrc[0]);
      fillSeatList(1, ckSrc[1]);
    } else {

      let placedAny = false;
      for (const it of ckSrc) {
        if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
        const rawSeat = it.seat !== undefined ? it.seat : (it.player !== undefined ? it.player : it.side);
        const s = Number(rawSeat);
        if (s !== 0 && s !== 1) continue;
        placedAny = true;
        const pt = Number(it.point !== undefined ? it.point : (it.pos !== undefined ? it.pos : it.index));
        const e = normValEntry(it, ascii);
        if (it.bar === true || it.onBar === true || !Number.isInteger(pt) || pt < 0 || pt > 23) barFromCheckers[s].push(e);
        else pointVals[pt].push(e);
      }
      if (placedAny) anyReal = true;
    }
  } else if (ckSrc && typeof ckSrc === 'object') {
    const keys = Object.keys(ckSrc);
    const looksPointMap = keys.some(k => /^\d+$/.test(k) && Number(k) >= 2 && Number(k) <= 23);
    if (looksPointMap) {
      for (let i = 0; i < 24; i++) if (ckSrc[i] !== undefined) fillPointEntry(i, ckSrc[i]);
    } else {
      if (ckSrc[0] !== undefined || ckSrc.seat0 !== undefined) fillSeatList(0, ckSrc[0] || ckSrc.seat0);
      if (ckSrc[1] !== undefined || ckSrc.seat1 !== undefined) fillSeatList(1, ckSrc[1] || ckSrc.seat1);
    }
  }

  const barValLists = [null, null];
  const barValTotals = [null, null];
  for (const s of [0, 1]) {
    const bv = g.barValues !== undefined ? g.barValues : g.barCheckerValues;
    const be = Array.isArray(bv) ? bv[s] : (bv && typeof bv === 'object' ? (bv[s] !== undefined ? bv[s] : bv['seat' + s]) : undefined);
    const bc = barVal(g, s);
    if (Array.isArray(be)) {
      barValLists[s] = be.map(it => normValEntry(it, ascii));
      noteReal(barValLists[s]);
    } else if (be && typeof be === 'object') {
      if (Array.isArray(be.values)) {
        barValLists[s] = be.values.map(it => normValEntry(it, ascii));
        noteReal(barValLists[s]);
      } else if (numFromItem(be.total) !== null) {
        barValTotals[s] = numFromItem(be.total);
        anyReal = true;
      } else {
        const e = normValEntry(be, ascii);
        if (!entryEmpty(e)) { barValLists[s] = Array.from({ length: Math.max(1, bc) }, () => e); anyReal = true; }
      }
    } else if (typeof be === 'number' && Number.isFinite(be)) {
      barValLists[s] = Array.from({ length: Math.max(1, bc) }, () => ({ value: be, label: asciiClean(fmtChipVal(be), ascii) }));
      anyReal = true;
    }
  }

  const earnedLabels = ['', ''];
  for (const s of [0, 1]) {
    const ev = Array.isArray(g.earned) ? g.earned[s] : (g.earned && typeof g.earned === 'object' ? g.earned[s] : undefined);
    if (Array.isArray(ev) && ev.length) earnedLabels[s] = labelFromItem(ev[0], ascii);
    else if (ev !== undefined && ev !== null) earnedLabels[s] = labelFromItem(ev, ascii);
  }

  const seatLabel = ['', ''];
  const seatInfo = [];
  for (const s of [0, 1]) {
    const su = seatUnits[s];
    let lbl = su && su.label ? su.label : '';
    if (!lbl) {
      for (let i = 0; i < 24 && !lbl; i++) {
        const v = Number(board[i]) || 0;
        const seat = v > 0 ? 0 : (v < 0 ? 1 : -1);
        if (seat !== s) continue;
        const arr = pointVals[i];
        for (const it of arr) if (it.label) { lbl = it.label; break; }
      }
    }
    if (!lbl && barValLists[s]) {
      for (const it of barValLists[s]) if (it.label) { lbl = it.label; break; }
    }
    if (!lbl && barFromCheckers[s].length) lbl = barFromCheckers[s][0].label || '';
    seatLabel[s] = lbl;

    let boardSum = 0, boardKnown = true;
    for (let i = 0; i < 24; i++) {
      const v = Number(board[i]) || 0;
      const seat = v > 0 ? 0 : (v < 0 ? 1 : -1);
      if (seat !== s) continue;
      const cnt = Math.abs(v);
      for (let k = 0; k < cnt; k++) {
        let item = null;
        if (pointVals[i].length) item = pointVals[i][Math.min(k, pointVals[i].length - 1)];
        else if (su && (su.value !== null || su.label)) item = su;
        const n = item ? item.value : null;
        if (typeof n === 'number' && Number.isFinite(n)) boardSum += n;
        else boardKnown = false;
      }
    }

    const bc = barVal(g, s);
    let barSum = 0, barKnown = true;
    if (barValTotals[s] !== null) {
      barSum = barValTotals[s];
    } else if (bc > 0) {
      const bList = (barValLists[s] && barValLists[s].length) ? barValLists[s] : (barFromCheckers[s].length ? barFromCheckers[s] : null);
      for (let k = 0; k < bc; k++) {
        const item = bList ? bList[Math.min(k, bList.length - 1)] : su;
        const n = item ? item.value : null;
        if (typeof n === 'number' && Number.isFinite(n)) barSum += n;
        else barKnown = false;
      }
    }

    const totalNum = (boardKnown && barKnown) ? (boardSum + barSum) : null;
    if (anyReal) {
      seatInfo.push({ label: lbl, totalStr: totalNum !== null ? fmtTotalVal(totalNum) : 'n/a', cosmetic: false });
    } else {

      seatInfo.push({ label: '-', totalStr: '0', cosmetic: true });
    }
  }

  const pointStackLabel = (i, sIdx) => {
    const arr = pointVals[i];
    if (anyReal && arr && arr.length) {
      const it = arr[Math.min(Math.max(0, sIdx), arr.length - 1)];
      if (it && (it.label || it.value !== null)) return it.label || asciiClean(fmtChipVal(it.value), ascii);
    }
    const seat = (Number(board[i]) || 0) > 0 ? 0 : ((Number(board[i]) || 0) < 0 ? 1 : -1);
    if (seat === 0 || seat === 1) {
      if (anyReal && seatLabel[seat]) return seatLabel[seat];
      return seatInfo[seat].label;
    }
    return anyReal ? '' : seatInfo[0].label;
  };

  const barStackLabel = (s, sIdx) => {
    const list = (barValLists[s] && barValLists[s].length) ? barValLists[s] : barFromCheckers[s];
    if (anyReal && list && list.length) {
      const it = list[Math.min(Math.max(0, sIdx), list.length - 1)];
      if (it && (it.label || it.value !== null)) return it.label || asciiClean(fmtChipVal(it.value), ascii);
    }
    return seatInfo[s].label;
  };

  const offStackLabel = (s) => {
    if (anyReal && earnedLabels[s]) return earnedLabels[s];
    return seatInfo[s].label;
  };

  return {
    available: anyReal,
    fallback: !anyReal,
    seatInfo,
    pointStackLabel,
    barStackLabel,
    offStackLabel,
  };
}

function pointStackCell(count, seat, stackIdx, fromTop, slotW, ascii, p) {
  const w = Math.max(1, slotW);
  if (count === 0) return ' '.repeat(w);
  if (stackIdx === 0 && count > 5) {
    const badge = `(${count})`;
    const plain = slotFit(badge, w);
    return p && !p.noColor ? (seat === 0 ? p.accent(plain) : p.warn(plain)) : plain;
  }
  if (stackIdx >= 5) return ' '.repeat(w);
  const glyph = checkerGlyph(seat, ascii);
  const cell = slotFit(glyph, w);
  if (p && !p.noColor) return seat === 0 ? p.accent(cell) : p.warn(cell);
  return cell;
}

function paintSeat(text, seat, isSel, p) {
  if (!p || p.noColor) return text;
  if (isSel) return p.sel(text);
  return seat === 0 ? p.accent(text) : (seat === 1 ? p.warn(text) : p.muted(text));
}

function boardInnerLines(g, innerW, ascii, p, state = {}) {
  const board = g && Array.isArray(g.board) ? g.board : new Array(24).fill(0);
  const iw = Math.max(10, Math.floor(Number(innerW) || 46));
  const slotW = Math.max(3, Math.floor((iw - BG_BAR_W - BG_OFF_W) / 12));
  const viewMode = bgViewMode(state);
  const vals = viewMode === 'values' ? deriveBgValues(g || {}, state, ascii) : null;

  const legal = g && Array.isArray(g.legal) ? g.legal : [];
  const selIdx = Math.max(0, Math.min(Math.max(0, legal.length - 1), Number(state.selectedMove) || 0));
  const selMove = legal[selIdx] || null;
  const moverSeat = (g && (g.turn === 0 || g.turn === 1)) ? g.turn
    : ((g && (g.seat === 0 || g.seat === 1)) ? g.seat : (barVal(g, 1) > 0 && barVal(g, 0) === 0 ? 1 : 0));

  const selFrom = selMove && !isBgBarFrom(selMove.from) ? Number(selMove.from) : null;
  const selTo = selMove && !isBgOffTo(selMove.to) ? Number(selMove.to) : null;
  const barSourceSel = Boolean(selMove && isBgBarFrom(selMove.from));
  const barSourceSeat = barSourceSel ? moverSeat : -1;
  const offTargetSel = Boolean(selMove && isBgOffTo(selMove.to));
  const offTargetSeat = offTargetSel ? moverSeat : -1;

  const legalSources = new Set();
  let barInLegalSources = false;
  for (const m of legal) {
    if (!m || m.from === undefined || m.from === null) continue;
    if (isBgBarFrom(m.from)) barInLegalSources = true;
    else legalSources.add(Number(m.from));
  }

  const pointMark = i => {
    if (selFrom !== null && i === selFrom) return '>';
    if (selTo !== null && i === selTo) return '*';
    if (legalSources.has(i)) return '+';
    return '';
  };

  const topL = [12, 13, 14, 15, 16, 17];
  const topR = [18, 19, 20, 21, 22, 23];
  const botL = [11, 10, 9, 8, 7, 6];
  const botR = [5, 4, 3, 2, 1, 0];
  const gridRawW = 12 * slotW + BG_BAR_W + BG_OFF_W;
  const leftMargin = ' '.repeat(Math.max(0, Math.floor((iw - gridRawW) / 2)));

  const labelCellForPoint = i => {
    const mk = pointMark(i);
    const raw = mk + String(i + 1);
    const plain = mk ? fitCell(raw, slotW) : slotFit(String(i + 1), slotW);
    if (!p || p.noColor) return plain;
    if (mk === '>' || mk === '*') return p.sel(plain);
    if (mk === '+') return p.accent(plain);
    return p.muted ? p.muted(plain) : plain;
  };

  const barLabelCell = bs => {
    const isSelBar = barSourceSeat === bs;
    const isPlayBar = !isSelBar && barInLegalSources && (barVal(g, bs) > 0 || moverSeat === bs);
    const plain = isSelBar ? fitCell('>BAR', BG_BAR_W) : (isPlayBar ? fitCell('+BAR', BG_BAR_W) : slotFit('BAR', BG_BAR_W));
    if (!p || p.noColor) return plain;
    if (isSelBar) return p.sel(plain);
    if (isPlayBar) return p.accent(plain);
    return p.muted ? p.muted(plain) : plain;
  };

  const offLabelCell = os => {
    const isSelOff = offTargetSeat === os;
    const plain = isSelOff ? fitCell('*OFF', BG_OFF_W) : slotFit('OFF', BG_OFF_W);
    if (!p || p.noColor) return plain;
    return isSelOff ? p.sel(plain) : (p.muted ? p.muted(plain) : plain);
  };

  const labelRow = (lArr, barSeat, rArr, offSeat) =>
    leftMargin + lArr.map(labelCellForPoint).join('') + barLabelCell(barSeat) + rArr.map(labelCellForPoint).join('') + offLabelCell(offSeat);

  const stackCellForPoint = (i, sIdx) => {
    const v = Number(board[i]) || 0;
    const n = Math.abs(v);
    const seat = v > 0 ? 0 : (v < 0 ? 1 : -1);
    const mk = pointMark(i);
    const prefix = mk === '>' || mk === '*' ? mk : '';
    const isSel = Boolean(prefix);

    if (viewMode === 'checkers') {
      if (sIdx === 0 && n > 5) {
        const plain = fitCell(prefix ? prefix + String(n) : `(${n})`, slotW);
        return paintSeat(plain, seat, isSel, p);
      }
      if (sIdx < Math.min(n, 5)) {
        const plain = prefix ? fitCell(prefix + checkerGlyph(seat, ascii), slotW) : slotFit(checkerGlyph(seat, ascii), slotW);
        return paintSeat(plain, seat, isSel, p);
      }
      if (prefix && sIdx === 0) {
        const plain = fitCell(prefix + checkerGlyph(seat === -1 ? moverSeat : seat, ascii), slotW);
        return paintSeat(plain, seat === -1 ? moverSeat : seat, true, p);
      }
      return ' '.repeat(slotW);
    }

    if (viewMode === 'values') {
      if (sIdx < Math.min(n, 5)) {
        const lbl = vals.pointStackLabel(i, sIdx);
        const plain = prefix ? fitCell(prefix + lbl, slotW) : slotFit(lbl, slotW);
        return paintSeat(plain, seat, isSel, p);
      }
      if (prefix && sIdx === 0) {
        const plain = fitCell(prefix + checkerGlyph(seat === -1 ? moverSeat : seat, ascii), slotW);
        return paintSeat(plain, seat === -1 ? moverSeat : seat, true, p);
      }
      return ' '.repeat(slotW);
    }

    if (sIdx === 0) {
      if (n > 0) {
        const plain = slotFit(`${seat === 0 ? 'O' : 'X'}x${n}`, slotW);
        return paintSeat(plain, seat, false, p);
      }
      return ' '.repeat(slotW);
    }
    if (prefix && sIdx === 1) {
      const plain = fitCell(prefix + checkerGlyph(seat === -1 ? moverSeat : seat, ascii), slotW);
      return paintSeat(plain, seat === -1 ? moverSeat : seat, true, p);
    }
    return ' '.repeat(slotW);
  };

  const barStackCell = (bs, sIdx) => {
    const bc = barVal(g, bs);
    const isSelBar = barSourceSeat === bs;
    const prefix = isSelBar ? '>' : '';
    if (viewMode === 'checkers') {
      if (sIdx === 0 && bc > 5) return paintSeat(fitCell(prefix ? '>' + bc : `(${bc})`, BG_BAR_W), bs, isSelBar, p);
      if (sIdx < Math.min(bc, 5)) {
        const txt = prefix ? prefix + checkerGlyph(bs, ascii) : checkerGlyph(bs, ascii);
        return paintSeat(prefix ? fitCell(txt, BG_BAR_W) : slotFit(txt, BG_BAR_W), bs, isSelBar, p);
      }
      if (isSelBar && sIdx === 0) return paintSeat(fitCell('>' + checkerGlyph(bs, ascii), BG_BAR_W), bs, true, p);
      return ' '.repeat(BG_BAR_W);
    }
    if (viewMode === 'values') {
      if (sIdx < Math.min(bc, 5)) {
        const lbl = vals.barStackLabel(bs, sIdx);
        return paintSeat(fitCell(prefix + lbl, BG_BAR_W), bs, isSelBar, p);
      }
      if (isSelBar && sIdx === 0) return paintSeat(fitCell('>' + vals.barStackLabel(bs, 0), BG_BAR_W), bs, true, p);
      return ' '.repeat(BG_BAR_W);
    }
    if (sIdx === 0 && (bc > 0 || isSelBar)) {
      const txt = `${prefix}${bs === 0 ? 'O' : 'X'}x${bc}`;
      return paintSeat(fitCell(txt, BG_BAR_W), bs, isSelBar, p);
    }
    return ' '.repeat(BG_BAR_W);
  };

  const offStackCell = (os, sIdx) => {
    const oc = offVal(g, os);
    const isSelOff = offTargetSeat === os;
    const prefix = isSelOff ? '*' : '';
    if (viewMode === 'checkers') {
      if (sIdx === 0 && oc > 5) return paintSeat(fitCell(prefix ? '*' + oc : `(${oc})`, BG_OFF_W), os, isSelOff, p);
      if (sIdx < Math.min(oc, 5)) {
        const txt = prefix ? prefix + checkerGlyph(os, ascii) : checkerGlyph(os, ascii);
        return paintSeat(prefix ? fitCell(txt, BG_OFF_W) : slotFit(txt, BG_OFF_W), os, isSelOff, p);
      }
      if (isSelOff && sIdx === 0) return paintSeat(fitCell('*' + checkerGlyph(os, ascii), BG_OFF_W), os, true, p);
      return ' '.repeat(BG_OFF_W);
    }
    if (viewMode === 'values') {
      if (sIdx < Math.min(oc, 5) || (isSelOff && sIdx === 0)) {
        const lbl = vals.offStackLabel(os) || checkerGlyph(os, ascii);
        return paintSeat(fitCell(prefix + lbl, BG_OFF_W), os, isSelOff, p);
      }
      return ' '.repeat(BG_OFF_W);
    }
    if (sIdx === 0 && (oc > 0 || isSelOff)) {
      return paintSeat(fitCell(`${prefix}${os === 0 ? 'O' : 'X'}x${oc}`, BG_OFF_W), os, isSelOff, p);
    }
    return ' '.repeat(BG_OFF_W);
  };

  const stackRow = (lArr, barSeat, rArr, offSeat, sIdx) =>
    leftMargin + lArr.map(i => stackCellForPoint(i, sIdx)).join('') + barStackCell(barSeat, sIdx) +
    rArr.map(i => stackCellForPoint(i, sIdx)).join('') + offStackCell(offSeat, sIdx);

  const textRow = s => padVisible(truncateVisible(s, iw), iw);

  const lines = [];
  lines.push(labelRow(topL, 0, topR, 1));
  for (let s = 0; s < 5; s++) lines.push(stackRow(topL, 0, topR, 1, s));

  if (viewMode === 'values') {
    lines.push(textRow(seatHeaderLine(g, vals, 0, ascii)));
  } else {
    let bo = `Bar: ${barVal(g, 0)}/${barVal(g, 1)}   Off: ${offVal(g, 0)}/${offVal(g, 1)}`;
    if (barSourceSel) bo += '  >BAR';
    if (offTargetSel) bo += '  *OFF';
    lines.push(textRow(bo));
  }

  if (viewMode === 'values') {
    lines.push(textRow(`Dice: ${diceLabel(g, ascii)}  VALUES${vals.fallback ? ' (no chip values)' : ''}`));
  } else if (viewMode === 'counts') {
    lines.push(textRow(`Dice: ${diceLabel(g, ascii)}  COUNTS`));
  } else {
    lines.push(textRow(`Dice: ${diceLabel(g, ascii)}`));
  }

  const reviewTag = reviewRemainingMs(g) > 0 ? ' [review]' : '';
  lines.push(textRow(cubeLineText(g, reviewTag ? iw - reviewTag.length : iw, ascii, state) + reviewTag));

  for (let s = 4; s >= 0; s--) lines.push(stackRow(botL, 1, botR, 0, s));
  lines.push(labelRow(botL, 1, botR, 0));

  if (viewMode === 'values') {
    lines.push(textRow(seatHeaderLine(g, vals, 1, ascii)));
  } else {
    const players = playersArr(g || {});
    const n0 = asciiClean(truncateVisible(playerName(players[0], 'seat0'), 10), ascii);
    const n1 = asciiClean(truncateVisible(playerName(players[1], 'seat1'), 10), ascii);
    lines.push(textRow(`${checkerGlyph(0, ascii)}=${n0} ${checkerGlyph(1, ascii)}=${n1} >src *tgt +play`));
  }

  return lines.slice(0, 16).map(l => fitCell(l, iw));
}

function seatHeaderLine(g, vals, s, ascii) {
  const players = playersArr(g || {});
  const nm = asciiClean(playerName(players[s], 'seat' + s), ascii).slice(0, 8) || ('seat' + s);
  const info = vals.seatInfo[s];
  const lbl = asciiClean(info.label || '', ascii).slice(0, 5);
  const ch = checkerGlyph(s, ascii);
  const base = `${ch} ${nm} [${lbl}] Total:${info.totalStr} Bar:${barVal(g, s)} Off:${offVal(g, s)} Pips:${bgPipsForSeat(g, s)}`;
  let line = base;
  if (g && g.spectator !== true && (g.seat === 0 || g.seat === 1) && s === g.seat && g.cubeAccount && typeof g.cubeAccount === 'object') {
    const an = Number(g.cubeAccount.net), al = Number(g.cubeAccount.liability);
    if (Number.isFinite(an) && Number.isFinite(al)) line += ` Net:${fmtSigned(an)} Liab:${fmtInt(al)}`;
  }
  return line;
}

function chatLineSafe(m, innerW, ascii) {
  const raw = (() => {
    if (!m || typeof m !== 'object') return cleanText(m);
    const who = cleanText(m.name || m.username || m.senderName || m.displayName || '?');
    const text = cleanText(m.text !== undefined ? m.text : (m.body !== undefined ? m.body : m.message));
    return (who && who !== '?' ? who + ': ' : '') + text;
  })();
  const s = truncateVisible(raw, Math.max(4, innerW));
  return ascii ? s.replace(/…/g, '...') : s;
}

function windowSlice(arr, sel, winSize) {
  const n = arr.length;
  const w = Math.max(0, winSize);
  if (w === 0) return { slice: [], start: 0 };
  if (n <= w) return { slice: arr.slice(), start: 0 };
  const start = Math.max(0, Math.min(n - w, sel >= w ? sel - w + 1 : 0));
  return { slice: arr.slice(start, start + w), start };
}

function buildChatBoxLines(state, innerW, innerH, ascii, p) {
  const chat = state.chat || { messages: [], canSend: false };
  const msgs = Array.isArray(chat.messages) ? chat.messages : [];
  const supports = state.supportsChat !== false;
  const rows = [];
  if (!supports) {
    rows.push('(chat not supported by handle)');
  } else {
    const availForMsgs = Math.max(1, innerH - 2);
    const tail = msgs.slice(-availForMsgs);
    for (const m of tail) rows.push(chatLineSafe(m, innerW, ascii));
    while (rows.length < innerH - 2) rows.unshift('');

    while (rows.length > innerH - 2) rows.shift();
    const canSendStr = chat.canSend ? 'canSend=true' : 'canSend=false';
    rows.push(truncateVisible(`${canSendStr}${chat.error ? ' err:' + cleanText(chat.error).slice(0, 12) : ''}`, innerW));
    if (state.inputMode === 'chat') {
      const inLen = String(state.chatInput || '').length;
      const inp = `> ${state.chatInput || ''}_ (${inLen}/120)`;
      rows.push(truncateVisible(inLen > 120 && p.bad ? p.bad(inp) : inp, innerW));
    } else {
      rows.push(truncateVisible('[Tab] chat input', innerW));
    }
  }
  return rows.slice(0, innerH);
}

function renderCompactBackgammon(state, o) {
  const { cols, rows, ascii, p } = o;
  const g = state.game || {};
  const b = Array.isArray(g.board) ? g.board : [];
  const legal = Array.isArray(g.legal) ? g.legal : [];
  const sel = Math.max(0, Math.min(Math.max(0, legal.length - 1), Number(state.selectedMove) || 0));
  const selMove = legal[sel] || null;
  const selFrom = selMove && !isBgBarFrom(selMove.from) ? Number(selMove.from) : null;
  const selTo = selMove && !isBgOffTo(selMove.to) ? Number(selMove.to) : null;
  const barSrc = Boolean(selMove && isBgBarFrom(selMove.from));
  const offTgt = Boolean(selMove && isBgOffTo(selMove.to));

  const lines = [];
  lines.push(leftRight(p.title('369 TABLES > Backgammon (compact)'), `[${p.theme}]`, cols));
  lines.push(truncateVisible(`ID:${cleanText(g.id || state.gameId || '?')} st:${g.status || '?'} v:${g.version ?? '?'} seat:${g.seat ?? '?'}`, cols));
  lines.push(truncateVisible(`Turn: ${bgTurnLabel(g)} | Dice: ${diceLabel(g, ascii)}`, cols));
  lines.push(truncateVisible(cubeLineText(g, cols, ascii, state), cols));
  if (state.cubePreviewOpen) {
    for (const pl of cubePreviewPanelLines(g, state, true).slice(0, 6)) {
      lines.push(truncateVisible(ascii ? pl : pl, cols));
    }
  }

  const barPlain = `Bar ${barVal(g, 0)}/${barVal(g, 1)} Off ${offVal(g, 0)}/${offVal(g, 1)} | ${checkerGlyph(0, ascii)}=+ seat0 ${checkerGlyph(1, ascii)}=- seat1`;
  let barMarked = `Bar ${barVal(g, 0)}/${barVal(g, 1)} Off ${offVal(g, 0)}/${offVal(g, 1)}`;
  if (barSrc) barMarked += ' >BAR';
  if (offTgt) barMarked += ' *OFF';
  barMarked += ` | ${checkerGlyph(0, ascii)}=+ seat0 ${checkerGlyph(1, ascii)}=- seat1`;
  lines.push(truncateVisible(visibleWidth(barMarked) <= cols ? barMarked : barPlain, cols));

  for (let r = 0; r < 4; r++) {
    const segPlain = [];
    const segMark = [];
    for (let i = r * 6; i < r * 6 + 6; i++) {
      const v = Number(b[i]) || 0;
      const cntStr = v > 0 ? '+' + v : String(v);
      segPlain.push(`${i + 1}:${cntStr}`);
      const mk = (selFrom !== null && i === selFrom) ? '>' : ((selTo !== null && i === selTo) ? '*' : '');
      segMark.push(`${mk}${i + 1}:${cntStr}`);
    }
    const markedRow = segMark.join(' ');
    lines.push(truncateVisible(visibleWidth(markedRow) <= cols ? markedRow : segPlain.join(' '), cols));
  }
  lines.push(truncateVisible(`Legal (${legal.length}) [sel ${sel + 1}] ${bgViewMode(state).toUpperCase()}:`, cols));
  for (let i = 0; i < Math.min(3, legal.length); i++) {
    lines.push(truncateVisible(` ${i === sel ? '>' : ' '} ${formatBgMoveLine(legal[i], i + 1)}`, cols));
  }
  if (state.inputMode === 'move') lines.push(truncateVisible(`Move: ${state.moveInput}_`, cols));
  else if (state.inputMode === 'chat') lines.push(truncateVisible(`Chat: ${state.chatInput}_ (${String(state.chatInput || '').length}/120)`, cols));
  lines.push(truncateVisible(`Status: ${cleanText(state.statusLine || '')}`, cols));
  lines.push(truncateVisible(state.cubePreviewOpen ? 'Cube preview: y/Enter send quote  n/Esc cancel (nothing sent)' : 'r:roll m:type v:view d/a/x:cube Tab:chat Esc:lobby', cols));
  return composeScreenGrid(lines, cols, rows, ascii);
}

const BG_PROTO_PALETTES = Object.freeze({
  Midnight: [81, 221, 114, 210, 235, 239, 153],
  Phosphor: [120, 194, 157, 84, 22, 28, 151],
  Amber: [215, 229, 223, 209, 235, 237, 180],
});

function bgProtoColor(text, fgIdx, bgIdx, p) {
  if (!p || p.noColor) return text;
  const pal = BG_PROTO_PALETTES[p.theme] || BG_PROTO_PALETTES.Midnight;
  const fg = pal[fgIdx] !== undefined ? pal[fgIdx] : 153;
  const bg = bgIdx !== undefined && bgIdx !== null && bgIdx >= 0 ? (pal[bgIdx] !== undefined ? pal[bgIdx] : 235) : null;
  return `\x1b[38;5;${fg}${bg === null ? '' : ';48;5;' + bg}m${text}\x1b[0m`;
}

function bgAsciiClean(str, ascii) {
  const s = String(str === undefined || str === null ? '' : str).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
  return ascii ? s.replace(/[^\x20-\x7e]/g, '') : s;
}

function bgFitPad(str, w) {
  return padVisible(truncateVisible(String(str === undefined || str === null ? '' : str), w), w);
}

function bgSeatTag(seat) {
  return seat === 1 ? 'O' : 'X';
}

function bgCosChipLabel(seat) {
  return '-';
}

function bgIsBarFromLocal(from) {
  if (typeof from === 'string' && from.trim().toLowerCase() === 'bar') return true;
  return isBgBarFrom(from);
}

function bgIsOffToLocal(to) {
  if (typeof to === 'string' && to.trim().toLowerCase() === 'off') return true;
  return isBgOffTo(to);
}

function bgPointOrNull(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n < 24 ? n : null;
}

function bgTurnCounter(g) {
  for (const k of ['turnNumber', 'turnCount', 'moveNumber', 'ply']) {
    const n = Number(g && g[k]);
    if (Number.isFinite(n) && n >= 1) return Math.floor(n);
  }
  if (g && Array.isArray(g.moves) && g.moves.length) return g.moves.length;
  return 1;
}

function renderFullPrototypeBackgammon(state, o, g) {
  const { ascii, p } = o;

  const panels = o.cols >= 110 && o.rows >= 24;
  const cols = panels ? o.cols : Math.min(o.cols, o.cols >= 110 ? 115 : 100);
  const rows = o.rows;
  const margin = ' '.repeat(Math.floor((o.cols - cols) / 2));
  const board = Array.isArray(g.board) ? g.board : new Array(24).fill(0);
  const players = playersArr(g);
  const viewMode = bgViewMode(state);
  const vals = deriveBgValues(g, state, ascii);

  const legal = Array.isArray(g.legal) ? g.legal : [];
  const sel = legal.length ? Math.max(0, Math.min(legal.length - 1, Number(state.selectedMove) || 0)) : 0;
  const selMove = legal[sel] || null;

  const turnSeat = (g.turn === 0 || g.turn === 1) ? g.turn : ((g.seat === 0 || g.seat === 1) ? g.seat : 0);
  const rolled = typeof g.rolled === 'boolean'
    ? g.rolled
    : (Array.isArray(g.dice) && g.dice.length > 0 && !g.opening);
  const diceArr = Array.isArray(g.dice) ? g.dice.map(d => String(d)) : [];

  const selFromIdx = selMove && !bgIsBarFromLocal(selMove.from) ? bgPointOrNull(selMove.from) : null;
  const selToIdx = selMove && !bgIsOffToLocal(selMove.to) ? bgPointOrNull(selMove.to) : null;

  const hasRight = cols >= 110;
  const rightW = panels ? Math.max(34, Math.round(cols * .34)) : hasRight ? cols - 77 : 0;
  const boardAreaW = panels ? cols - rightW - 3 : hasRight ? (cols - rightW - 1) : cols;

  const cellW = boardAreaW === 80 ? 5 : Math.floor(boardAreaW / 13);
  const inset = ' '.repeat(Math.floor((boardAreaW - cellW * 13) / 2));
  const cell = text => {
    const fit = truncateVisible(text, cellW);
    return padVisible(' '.repeat(Math.floor((cellW - visibleWidth(fit)) / 2)) + fit, cellW);
  };

  const chipLabelForSeat = s => {
    const raw = vals.available ? (vals.seatInfo[s].label || bgCosChipLabel(s)) : bgCosChipLabel(s);
    return truncateVisible(bgAsciiClean(raw, ascii), 6);
  };
  const pointValLabel = (i, seat, stackIdx) => {
    const raw = vals.available
      ? (vals.pointStackLabel(i, stackIdx) || vals.seatInfo[seat].label || bgCosChipLabel(seat))
      : bgCosChipLabel(seat);
    return asciiClean(raw || bgCosChipLabel(seat), ascii);
  };
  const barValLabel = (seat, stackIdx) => {
    const raw = vals.available
      ? (vals.barStackLabel(seat, stackIdx) || vals.seatInfo[seat].label || bgCosChipLabel(seat))
      : bgCosChipLabel(seat);
    return asciiClean(raw || bgCosChipLabel(seat), ascii);
  };

  const headerLine = (seat) => {
    const name = bgAsciiClean(playerName(players[seat], `Player ${seat}`), ascii) || `Player ${seat}`;
    const chipStr = `${chipLabelForSeat(seat)} chips`;
    const pips = bgPipsForSeat(g, seat);
    const s = ` ${bgSeatTag(seat)}  ${bgFitPad(name, 8)}${bgFitPad(chipStr, 11)}Pips ${bgFitPad(String(pips), 5)}Bar ${barVal(g, seat)}   Off ${bgFitPad(String(offVal(g, seat)), 4)}${seat === 0 ? '24 -> 1' : '1 -> 24'}${g.status === 'active' && !g.opening && turnSeat === seat ? '   < TURN' : ''}`;
    return bgProtoColor(s, seat === 0 ? 1 : 0, -1, p);
  };

  const checkerText = seat => `(${bgSeatTag(seat)})`;

  const boardRow = (top, h, depth = 5) => {
    const stride = Math.floor(depth / 5);
    const padding = h && (h-1) % stride !== Math.floor(stride / 2);
    if (h) h = h > 5 * stride ? 99 : Math.ceil(h / stride);
    const leftIds = top ? [12, 13, 14, 15, 16, 17] : [11, 10, 9, 8, 7, 6];
    const rightIds = top ? [18, 19, 20, 21, 22, 23] : [5, 4, 3, 2, 1, 0];
    const barSeat = top ? 0 : 1;
    let str = inset;

    const emitBar = () => {
      const bc = barVal(g, barSeat);
      if (h === 0) {
        const barSel = Boolean(selMove && bgIsBarFromLocal(selMove.from) &&
          (turnSeat === barSeat || barVal(g, barSeat) > 0));
        const fg = barSel ? 4 : 6;
        str += bgProtoColor(cell(barSel ? '>BAR' : 'BAR'), fg, barSel ? 2 : -1, p);
        return;
      }
      const draw = bc > 0 && (viewMode === 'counts' ? h === 1 : h <= bc);
      if (draw) {
        const tag = bgSeatTag(barSeat);
        let txt;
        if (viewMode === 'counts' || (h === 5 && bc > 5)) txt = `${tag}x${bc}`;
        else if (viewMode === 'values') txt = tag + barValLabel(barSeat, h - 1);
        else txt = checkerText(barSeat);
        str += bgProtoColor(cell(padding ? '' : txt), 4, barSeat === 0 ? 1 : 0, p);
      } else {
        str += bgProtoColor(cell('|'), 6, -1, p);
      }
    };

    const emitPoint = (i) => {
      const label = i + 1;
      const v = Number(board[i]) || 0;
      const n = Math.abs(v);
      const seat = v > 0 ? 0 : (v < 0 ? 1 : -1);
      const isSrc = selFromIdx !== null && i === selFromIdx;
      const isTgt = !isSrc && selToIdx !== null && i === selToIdx;
      if (h === 0) {
        const mk = isSrc ? '>' : (isTgt ? '*' : '');
        str += bgProtoColor(cell(mk + String(label)), mk ? 4 : 6, mk ? 2 : 4, p);
        return;
      }
      const draw = n > 0 && (viewMode === 'counts' ? h === 1 : h <= n);
      if (draw && seat !== -1) {
        const tag = bgSeatTag(seat);
        let txt;
        if (viewMode === 'counts' || (h === 5 && n > 5)) txt = `${tag}x${n}`;
        else if (viewMode === 'values') txt = tag + pointValLabel(i, seat, h - 1);
        else txt = checkerText(seat);
        str += bgProtoColor(cell(padding ? '' : txt), 4, seat === 0 ? 1 : 0, p);
      } else {
        const empty = h === 1 && !padding ? '.' : ' ';
        str += bgProtoColor(cell(empty), 6, label % 2 ? 4 : 5, p);
      }
    };

    leftIds.forEach(emitPoint);
    emitBar();
    rightIds.forEach(emitPoint);
    return truncateVisible(str, boardAreaW);
  };

  const dicePart = rolled
    ? (diceArr.length ? diceArr.join(' ') : 'used')
    : (diceArr.length ? diceArr.join(' ') : '-');
  const centerBase = `Turn ${bgTurnCounter(g)}  Dice ${dicePart}  > source  * target`;
  const cosNote = vals.fallback ? ' (no chip values)' : '';
  const cubeShort = cubeLineText(g, Math.max(12, Math.min(44, boardAreaW)), ascii, state);
  const showCube = g.cubeRules || g.doubleOffer != null || Number(g.cubeLimit) > 1;
  const centerText = bgAsciiClean(showCube
    ? `Turn ${bgTurnCounter(g)}  Dice ${dicePart}  ${cubeShort}`
    : centerBase + cosNote, ascii);
  const centerLine = bgProtoColor(' '.repeat(Math.max(0, Math.floor((boardAreaW - visibleWidth(centerText)) / 2))) +
    truncateVisible(centerText, boardAreaW), 6, -1, p);

  let statusMsg;
  const isFinished = g.status === 'finished' || Boolean(g.win) || g.winner === 0 || g.winner === 1;
  if (isFinished) {
    const w = (g.winner === 0 || g.winner === 1) ? g.winner : turnSeat;
    const wName = bgAsciiClean(playerName(players[w], `Player ${w + 1}`), ascii);
    statusMsg = `${wName} wins!`;
  } else if (legal.length && selMove) {
    const fromTxt = bgIsBarFromLocal(selMove.from) ? 'BAR' : String(Number(selMove.from) + 1);
    const toTxt = bgIsOffToLocal(selMove.to) ? 'OFF' : String(Number(selMove.to) + 1);
    const dieTxt = selMove.die !== undefined && selMove.die !== null ? String(selMove.die) : '?';
    statusMsg = `Move ${sel + 1}/${legal.length}   ${fromTxt}/${toTxt} (${dieTxt})     Left/Right  Select    Enter  Play`;
  } else if (rolled) {
    statusMsg = (diceArr.length ? (barVal(g, turnSeat) > 0 ? 'Bar entry blocked.  ' : 'Blocked.  ') : '') + 'Enter  End turn';
  } else {
    const curName = bgAsciiClean(playerName(players[turnSeat], `Player ${turnSeat + 1}`), ascii);
    statusMsg = `Enter  Roll for ${curName}`;
  }
  const statusLine = bgProtoColor(' ' + bgAsciiClean(statusMsg, ascii), 2, -1, p);

  const chatStripLines = (chatH) => {
    const chatObj = state.chat && typeof state.chat === 'object' && !Array.isArray(state.chat) ? state.chat : null;
    const msgs = Array.isArray(state.chat) ? state.chat : (chatObj && Array.isArray(chatObj.messages) ? chatObj.messages : []);
    const supports = state.supportsChat !== false;
    const out = [];
    if (chatH <= 0) return out;
    const inputRow = () => {
      if (state.inputMode === 'move') {
        const t = `Move: ${bgAsciiClean(state.moveInput || '', ascii)}_ (Enter submit, Esc cancel)`;
        return truncateVisible(bgAsciiClean(t, ascii), boardAreaW);
      }
      if (state.inputMode === 'chat') {
        const raw = String(state.chatInput || '');
        const t = bgAsciiClean(`Chat: ${raw}_ (${raw.length}/120)`, ascii);
        const fit = truncateVisible(t, boardAreaW);
        return (!p.noColor && raw.length > 120 && p.bad) ? p.bad(fit) : fit;
      }
      const promptTxt = supports ? 'Chat: [Tab] input (120 max)' : 'Chat: (not supported by handle)';
      return truncateVisible(promptTxt, boardAreaW);
    };
    const msgSlots = chatH - 1;
    const msgRows = [];
    if (!supports) {
      msgRows.push('(chat not supported)');
    } else if (msgs.length) {
      for (const m of msgs.slice(-msgSlots)) msgRows.push(' ' + chatLineSafe(m, Math.max(8, boardAreaW - 2), ascii));
    } else {
      msgRows.push(' Chat (no messages yet)');
    }
    while (msgRows.length < msgSlots) msgRows.unshift('');
    while (msgRows.length > msgSlots) msgRows.shift();
    for (const r of msgRows) out.push(truncateVisible(bgAsciiClean(r, ascii), boardAreaW));
    out.push(inputRow());
    return out;
  };

  const modeNames = { checkers: 'CHECKERS', values: 'CHIP VALUES', counts: 'COUNTS' };
  const titleLeft = bgProtoColor(' 369 ', 4, 1, p) + bgProtoColor(' TABLES / ', 0, -1, p) + p.title(`BACKGAMMON / ${modeNames[viewMode] || 'CHECKERS'}`);
  const titleRight = p.accent(`[${p.theme}]`);
  if (panels) {
    const { wrapPlain } = require('../ansi.cjs');
    const height = rows - 5;
    const panel = (content, w, h, title) => borderBox(content, w, h, {
      title, ascii, p: { ...p, border: s => bgProtoColor(s, 6, -1, p) }
    });
    const info = cubeViewInfo(g, Date.now(), cubeAnchorForState(g, state));
    const offers = info.enabled && info.pendingOffer
      ? cubeOfferPanelLines(g, state, ascii).map(s => bgAsciiClean(s, ascii)) : [];
    const boardLines = [headerLine(0), headerLine(1)];
    const depth = Math.max(5, Math.floor((height - 9 - offers.length) / 2));
    boardLines.push(boardRow(true, 0));
    for (let i = 1; i <= depth; i++) boardLines.push(boardRow(true, i, depth));
    boardLines.push(centerLine);
    for (let i = depth; i >= 1; i--) boardLines.push(boardRow(false, i, depth));
    boardLines.push(boardRow(false, 0));
    const turnHint = legal.length ? statusMsg.replace('Left/Right', 'Up/Down')
      : isFinished ? statusMsg : bgTurnLabel(g) + (g.seat === g.turn && !rolled ? '   R Roll' : '');
    boardLines.push(bgProtoColor(' ' + bgAsciiClean(turnHint, ascii), 2, -1, p));
    if (boardLines.length + offers.length <= height - 2) boardLines.push(...offers);
    else boardLines.splice(height - 2 - offers.length, offers.length, ...offers);
    const left = panel(boardLines, boardAreaW + 2, height, 'Board (points 1-24)');
    const moveHeight = Math.min(height - 5, Math.max(6, legal.length + 2, Math.floor(height * .4)));
    const chatHeight = height - moveHeight;
    const moves = windowSlice(legal, sel, Math.min(legal.length, moveHeight - 2));
    const moveRows = moves.slice.map((m,i) => {
      const n = i + moves.start;
      const label = bgFitPad(bgAsciiClean((n === sel ? '> ' : '  ') + formatBgMoveLine(m,n+1), ascii), rightW-2);
      return n === sel ? bgProtoColor(label, 4, 2, p) : label;
    });
    if (!legal.length) moveRows.push(' No moves available');
    const msgs = Array.isArray(state.chat) ? state.chat : state.chat?.messages || [];
    const history = msgs.slice(-chatHeight).flatMap(m =>
      wrapPlain(bgAsciiClean(chatLineSafe(m, 1024, ascii), ascii), rightW-4, {ascii}).map(line=>' '+line));
    const chat = history.slice(-(chatHeight-3));
    while (chat.length < chatHeight-3) chat.unshift('');
    chat.push(state.supportsChat === false ? ' Chat unavailable' : ' [Tab] Chat input');
    const side = [...panel(moveRows, rightW, moveHeight, 'Legal ('+legal.length+')'),
      ...panel(chat, rightW, chatHeight, 'Table chat ('+msgs.length+')')];
    const meta = bgAsciiClean(`Game ${g.id || '-'} | ${g.status} | Seat ${g.seat} | Turn: ${bgTurnLabel(g)} | v${g.version ?? '-'} | U Refresh`, ascii);
    const footer = state.inputMode === 'chat' || state.inputMode === 'move'
      ? bgAsciiClean(state.inputMode === 'chat' ? `Chat: ${state.chatInput || ''}_` : `Move: ${state.moveInput || ''}_`,ascii) : bgAsciiClean('Status: '+(state.busy ? '[busy] ' : '')+(state.statusLine || 'Ready.'), ascii);
    const screen = [leftRight(titleLeft,titleRight,cols),meta,...left.map((l,i)=>l+' '+side[i]),
      footer, leftRight('Mode: '+viewMode.toUpperCase()+'  |  Up/Down Select   Enter Play   M Type move',cubeLineText(g,cols-65,ascii,state),cols),
      'V Views  R Roll  D Double  A Accept  X Pass  Tab Chat  U Refresh  T Theme  ? Help  Esc Lobby  Q Quit'];
    if (state.cubePreviewOpen) {
      const content = cubePreviewPanelLines(g,state,ascii).map(s=>bgAsciiClean(s,ascii));
      const box = panel(content,boardAreaW+2,Math.min(height,content.length+2),'Cube preview (no POST until y/Enter)');
      box.forEach((l,i)=>{screen[i+2]=l+' '+side[i];});
    }
    return composeScreenGrid(screen,cols,rows,ascii);
  }

  const lines = [];
  lines.push(truncateVisible(leftRight(titleLeft, titleRight, boardAreaW), boardAreaW));
  lines.push(headerLine(0));
  lines.push(headerLine(1));
  lines.push(boardRow(true, 0));
  for (let h = 1; h <= 5; h++) lines.push(boardRow(true, h));
  lines.push(centerLine);
  for (let h = 5; h >= 1; h--) lines.push(boardRow(false, h));
  lines.push(boardRow(false, 0));
  lines.push(truncateVisible(statusLine, cols));

  if (hasRight) {
    const cView = cubeViewInfo(g, Date.now(), cubeAnchorForState(g, state));
    const rightRows = [];
    rightRows.push(`Legal (${legal.length})  [sel ${legal.length ? sel + 1 : 0}]`);
    const rLegalRows = cView.enabled && cView.pendingOffer ? 4 : 13;
    const winSize = Math.min(rLegalRows, legal.length);
    const { slice, start } = windowSlice(legal, sel, winSize);
    slice.forEach((m, i) => {
      const idx = start + i;
      const t = `${idx === sel ? '>' : ' '} ${formatBgMoveLine(m, idx + 1)}`;
      rightRows.push(truncateVisible(t, rightW));
    });
    if (!legal.length) rightRows.push(' (none)');
    if (cView.enabled && cView.pendingOffer) {
      rightRows.push('-- cube offer --');
      for (const l of cubeOfferPanelLines(g, state, ascii).slice(0, 10)) rightRows.push(l);
    }
    while (rightRows.length < 15) rightRows.push('');
    for (let i = 1; i <= 15; i++) {
      const leftPart = bgFitPad(lines[i], boardAreaW);
      const row = bgFitPad(bgAsciiClean(rightRows[i - 1] || '', ascii), rightW);
      const rightPart = row.startsWith('> ') ? bgProtoColor(row, 4, 2, p)
        : i === 1 ? bgProtoColor(row, 0, -1, p) : row;
      lines[i] = leftPart + ' ' + rightPart;
    }
  }

  const twoBottom = rows >= 23;
  const chatH = twoBottom ? (rows - 19) : (rows - 18);
  for (const cl of chatStripLines(chatH)) lines.push(truncateVisible(cl, cols));

  const keysText = cols >= 78
    ? 'v:views r:roll m:move d/a/x:cube u:refetch Tab:chat Esc:lobby q:quit'
    : 'v:view r:roll d/a/x:cube u:ref Tab:chat Esc:lobby q:quit';
  lines.push(truncateVisible(keysText, cols));

  if (twoBottom) {
    const busyTag = state.busy ? '[busy] ' : '';
    const stFull = bgAsciiClean(`Status: ${busyTag}${state.statusLine || 'Ready.'}`, ascii);
    const cubeFull = cubeLineText(g, Math.max(24, Math.min(44, cols)), ascii, state);
    const stPart = truncateVisible(stFull, 38);
    const cbPart = truncateVisible(cubeFull, Math.max(0, Math.min(42, cols - visibleWidth(stPart) - 1)));
    lines.push(truncateVisible(leftRight(stPart, cbPart, cols), cols));
  }

  const fitted = lines.slice(0, rows).map(l => padVisible(l, cols));

  if (state.cubePreviewOpen) {
    const pLines = cubePreviewPanelLines(g, state, ascii).map(s => bgAsciiClean(s, ascii));
    const boxW = Math.max(20, Math.min(cols, 76));
    const box = borderBox(pLines, boxW, pLines.length + 2, { title: 'Cube preview (no POST until y/Enter)', ascii, p });
    const maxStart = Math.max(1, Math.min(3, fitted.length - box.length - 1));
    const startIdx = Math.max(1, Math.min(3, maxStart));
    const padL = Math.max(0, Math.floor((cols - boxW) / 2));
    for (let k = 0; k < box.length; k++) {
      const idx = startIdx + k;
      if (idx >= 0 && idx < fitted.length) {
        fitted[idx] = ' '.repeat(padL) + box[k] + ' '.repeat(Math.max(0, cols - padL - boxW));
      }
    }
  }

  const top = Array(Math.floor((o.rows - rows) / 2)).fill('');
  return composeScreenGrid([...top, ...fitted.map(line => margin + line)], o.cols, o.rows, ascii);
}

function renderBackgammon(state = {}, opts = {}) {
  const o = resolveRenderOpts(opts);
  const { cols, rows } = o;
  const g = state.game || null;

  if (cols < 62 || rows < 20 || !g) {

    return renderCompactBackgammon(state, o);
  }

  return renderFullPrototypeBackgammon(state, o, g);
}

function createBackgammonScreen(ctx, options = {}) {
  const { backend } = ctx;
  const handle = options.handle || backend.openBackgammon({ connectPush: options.connectPush !== false });
  const supportsChat = Boolean(handle && typeof handle.getChat === 'function' && typeof handle.sendChat === 'function');
  let _closed = false;
  let _actionBusy = false;
  let _chatTimer = null;
  let _cubeTimer = null;
  let _cubeExpiryTimer = null;
  let _cubeExpiryRefetchedFor = null;
  let _lastChatFetchMs = 0;
  let unsubState = null;

  const state = {
    gameId: options.gameId || (handle && handle.gameId) || null,
    game: (handle && handle.store && handle.store.game) || null,
    syncText: handle && typeof handle.syncLabel === 'function' ? handle.syncLabel() : '',
    isRest: Boolean(handle && handle.isRest),
    supportsChat,
    chat: { messages: [], canSend: false, loaded: false, error: null },
    inputMode: 'none',
    cubePreviewOpen: false,
    cubeAnchorLocalMs: null,
    cubeAnchorServerNow: null,
    cubeAnchorGameId: null,
    cubeBanner: null,
    cubeBannerGameId: null,
    cubeBannerCount: 0,
    cubeEventKey: null,
    cubeEventVersionsSeen: Object.create(null),
    moveInput: '',
    chatInput: '',
    selectedMove: 0,
    viewMode: 'values',
    busy: false,
    statusLine: 'Initializing Backgammon...',
    lastError: null,
  };

  function currentGame() {
    return state.game || (handle && handle.store && handle.store.game) || null;
  }

  function legalList() {
    const g = currentGame();
    return g && Array.isArray(g.legal) ? g.legal : [];
  }

  function clampSelection() {
    const n = legalList().length;
    if (!n) state.selectedMove = 0;
    else if (state.selectedMove < 0 || state.selectedMove >= n) state.selectedMove = Math.max(0, Math.min(n - 1, state.selectedMove));
  }

  function updateCubeClock(g) {
    if (g && g.clockServerNow !== undefined && g.clockServerNow !== null && Number.isFinite(Number(g.clockServerNow))) {
      if (g.clockServerNow !== state.cubeAnchorServerNow || (g.id && g.id !== state.cubeAnchorGameId)) {
        state.cubeAnchorServerNow = g.clockServerNow;
        state.cubeAnchorLocalMs = Date.now();
        state.cubeAnchorGameId = g.id || state.gameId || null;
      }
    } else {
      state.cubeAnchorLocalMs = null;
      state.cubeAnchorServerNow = null;
    }
  }

  function noteCubeEvent(g) {
    if (!g || !g.cubeEvent || typeof g.cubeEvent !== 'object') return null;
    const evVer = Number(g.cubeEvent.version);
    if (!Number.isFinite(evVer)) return null;
    const gid = String(g.id || state.gameId || '');
    if (!state.cubeEventVersionsSeen || typeof state.cubeEventVersionsSeen !== 'object') state.cubeEventVersionsSeen = Object.create(null);
    const prev = state.cubeEventVersionsSeen[gid];
    if (prev !== undefined && evVer <= prev) return null;
    state.cubeEventVersionsSeen[gid] = evVer;
    state.cubeEventKey = gid + ':' + evVer;
    const rArr = Array.isArray(g.cubeEvent.ratios) ? g.cubeEvent.ratios : (Array.isArray(g.cubeRatios) ? g.cubeRatios : null);
    const rShort = rArr ? (rArr[0] === rArr[1] ? formatCubeRatio(rArr[0], true) : formatCubeRatios(rArr, true)) : '';
    state.cubeBanner = ((g.cubeEvent.partial ? 'partial ' : '') + (rShort || 'cube') + '!').trim();
    state.cubeBannerGameId = g.id || state.gameId || null;
    state.cubeBannerCount = (Number(state.cubeBannerCount) || 0) + 1;
    const ownerTxt = (g.cubeOwner === 0 || g.cubeOwner === 1) ? ' owner=seat ' + g.cubeOwner : '';
    const msg = (g.cubeEvent.partial ? 'Cube partial raise! ' : 'Cube raised! ')
      + (rArr ? 'ratios ' + formatCubeRatios(rArr, true) : '')
      + ownerTxt + ' | v' + (g.version !== undefined ? g.version : '?');
    return msg;
  }

  function clearCubeTickTimer() {
    if (_cubeTimer) { clearInterval(_cubeTimer); _cubeTimer = null; }
  }

  function syncCubeTimer() {
    if (_closed) { clearCubeTickTimer(); return; }
    const g = currentGame();
    const info = cubeViewInfo(g || {}, Date.now(), cubeAnchorForState(g, state));
    const activePending = Boolean(g && g.status === 'active' && info.pendingOffer && info.remainingMs !== null && info.remainingMs > 0);
    if (!activePending) { clearCubeTickTimer(); return; }
    if (_cubeTimer) return;
    _cubeTimer = setInterval(() => {
      if (_closed) { clearCubeTickTimer(); return; }
      const gg = currentGame();
      if (!gg) { clearCubeTickTimer(); return; }
      const ii = cubeViewInfo(gg, Date.now(), cubeAnchorForState(gg, state));
      if (!ii.pendingOffer || ii.remainingMs === null || gg.status !== 'active') {
        clearCubeTickTimer();
        ctx.requestRender();
        return;
      }
      ctx.requestRender();
      if (ii.remainingMs <= 0) {

        clearCubeTickTimer();
        const dlKey = String(ii.deadlineMs);
        if (_cubeExpiryRefetchedFor !== dlKey) {
          _cubeExpiryRefetchedFor = dlKey;
          if (_cubeExpiryTimer) clearTimeout(_cubeExpiryTimer);
          _cubeExpiryTimer = setTimeout(() => {
            _cubeExpiryTimer = null;
            if (_closed || typeof handle.getState !== 'function') return;
            Promise.resolve(handle.getState({ gameId: state.gameId || handle.gameId, forceUnbound: true })).then(r => {
              if (_closed) return;
              if (r && r.game) applyGame(r.game);
              ctx.requestRender();
            }).catch(() => {});
          }, 700);
          if (typeof _cubeExpiryTimer.unref === 'function') _cubeExpiryTimer.unref();
        }
      }
    }, 250);
    if (typeof _cubeTimer.unref === 'function') _cubeTimer.unref();
  }

  function applyGame(g) {
    if (g && typeof g === 'object' && (Array.isArray(g.board) || g.id)) {
      state.game = g;
      if (g.id) state.gameId = g.id;
      clampSelection();
    } else if (handle && handle.store && handle.store.game) {
      state.game = handle.store.game;
      clampSelection();
    }
    const cur = currentGame();
    updateCubeClock(cur);

    if (state.cubePreviewOpen && cur) {
      const vi = cubeViewInfo(cur, Date.now(), cubeAnchorForState(cur, state));
      if (vi.pendingOffer || cur.status !== 'active') state.cubePreviewOpen = false;
    }
    const cel = noteCubeEvent(cur);
    if (cel && !_actionBusy) state.statusLine = cel;
    syncCubeTimer();
    return { newCubeEvent: Boolean(cel), cubeEventMessage: cel || null };
  }

  async function refreshChat({ force = false } = {}) {
    if (_closed || !supportsChat || !state.gameId) return { ok: false };
    const now = Date.now();
    if (!force && now - _lastChatFetchMs < 2000) return { ok: true, skipped: true };
    _lastChatFetchMs = now;
    try {
      const r = await handle.getChat({});
      if (_closed) return r;
      if (r && r.ok) {
        state.chat = { messages: r.messages || [], canSend: Boolean(r.canSend), loaded: true, error: null };
      } else {
        state.chat.error = (r && (r.error || r.message)) || 'chat_error';

      }
      ctx.requestRender();
      return r;
    } catch (e) {
      state.chat.error = String((e && e.message) || e);
      return { ok: false, error: state.chat.error };
    }
  }

  function render(opts = {}) {
    return renderBackgammon(state, { ...ctx.renderDefaults(), ...opts });
  }

  async function doRoll() {
    if (_closed) return { ok: false, error: 'screen_closed' };
    if (_actionBusy) { state.statusLine = 'Action already in flight...'; ctx.requestRender(); return { ok: false, error: 'busy' }; }
    _actionBusy = true;
    state.busy = true;
    state.statusLine = 'Rolling dice...';
    ctx.requestRender();
    let r;
    try {
      r = await handle.roll({});
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) };
    } finally {
      _actionBusy = false;
      state.busy = false;
    }
    if (_closed) return r;
    applyGame((r && (r.game || r.actionGame)) || null);
    const g = currentGame() || {};
    if (r && r.ok) {
      const dl = Array.isArray(g.dice) ? g.dice.join(',') : (r.dice ? JSON.stringify(r.dice) : '');
      state.statusLine = `Rolled! Dice: ${dl || '(see board)'} | legal=${Array.isArray(g.legal) ? g.legal.length : 0} | v${g.version}`;
      state.lastError = null;
    } else {
      state.statusLine = `Roll failed: ${(r && (r.error || 'error')) || 'unknown'}${r && r.message ? ' | ' + r.message : ''}`;
      state.lastError = state.statusLine;
    }
    state.inputMode = 'none';
    ctx.requestRender();
    refreshChat({ force: false }).catch(() => {});
    return r;
  }

  async function doMove(moveSpec) {
    if (_closed) return { ok: false, error: 'screen_closed' };
    if (!moveSpec || moveSpec.from === undefined || moveSpec.to === undefined) {
      state.statusLine = 'Move requires from/to (or a legal move index).';
      ctx.requestRender();
      return { ok: false, error: 'move_not_specified' };
    }
    if (_actionBusy) { state.statusLine = 'Action already in flight...'; ctx.requestRender(); return { ok: false, error: 'busy' }; }
    _actionBusy = true;
    state.busy = true;
    state.statusLine = `Moving ${formatBgMoveLabel(moveSpec)}...`;
    ctx.requestRender();
    let r;
    try {
      r = await handle.move({ from: moveSpec.from, to: moveSpec.to, die: moveSpec.die });
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) };
    } finally {
      _actionBusy = false;
      state.busy = false;
    }
    if (_closed) return r;
    applyGame((r && (r.game || r.actionGame)) || null);
    const g = currentGame() || {};
    if (r && r.ok) {
      state.statusLine = `Move ok: ${formatBgMoveLabel(moveSpec)} | v${g.version} | legal=${Array.isArray(g.legal) ? g.legal.length : 0} | dice=${diceLabel(g, true)}`;
      state.lastError = null;
      state.selectedMove = 0;
    } else {
      state.statusLine = `Move failed: ${(r && (r.error || 'error')) || 'unknown'}${r && r.message ? ' | ' + r.message : ''}`;
      state.lastError = state.statusLine;
    }
    ctx.requestRender();
    refreshChat({ force: false }).catch(() => {});
    return r;
  }

  async function submitMoveInput(text) {
    const legal = legalList();
    const p = parseBgMoveInput(text, legal);
    if (!p.ok) {
      state.statusLine = `Move input: ${p.message || p.error} (legal list has ${legal.length} moves)`;
      state.lastError = p.error;
      ctx.requestRender();
      return p;
    }
    state.inputMode = 'none';
    state.moveInput = '';
    return doMove(p.move);
  }

  async function sendChatNow() {
    if (_closed) return { ok: false, error: 'screen_closed' };
    if (!supportsChat) {
      state.statusLine = 'Table chat is not supported by this game client.';
      ctx.requestRender();
      return { ok: false, error: 'chat_unsupported' };
    }
    const text = String(state.chatInput || '');
    state.statusLine = 'Sending table chat...';
    ctx.requestRender();
    let r;
    try {
      r = await handle.sendChat(text, {});
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) };
    }
    if (_closed) return r;
    if (r && r.ok) {
      state.chat = { messages: r.messages || state.chat.messages, canSend: r.canSend !== undefined ? Boolean(r.canSend) : state.chat.canSend, loaded: true, error: null };
      state.chatInput = '';
      state.statusLine = `Chat sent (${text.length}/120 chars).`;
    } else {
      state.statusLine = `Chat not sent: ${(r && (r.message || r.error)) || 'error'}`;
      state.lastError = (r && r.error) || 'chat_send_failed';
    }
    ctx.requestRender();
    return r;
  }

  function isCubeGame(g) {
    return Boolean(g && g.cubeRules && typeof g.cubeRules === 'object');
  }

  function cubeAnchorMs(g) { return cubeAnchorForState(g, state); }

  async function runCubeAction(kind, opts = {}) {
    if (_closed) return { ok: false, error: 'screen_closed' };
    const callOpts = (opts && typeof opts === 'object') ? opts : {};
    const g0 = currentGame() || {};
    const onCubeRules = isCubeGame(g0);

    if (kind === 'double' && onCubeRules && (callOpts.quote === undefined || callOpts.quote === null || callOpts.quote === '')) {
      return openCubePreview();
    }

    let verb = kind === 'double' ? 'Double' : (kind === 'accept' ? 'Accept' : 'Decline');
    let busyMsg = kind === 'double' ? 'Offering double...' : (kind === 'accept' ? 'Accepting double...' : 'Declining double...');
    let info = null;
    if (onCubeRules && (kind === 'accept' || kind === 'decline')) {
      info = cubeViewInfo(g0, Date.now(), cubeAnchorMs(g0));

      if (!info.canRespond) {
        state.statusLine = info.spectator
          ? 'Cube response disabled: spectator view (public cubeProposal only).'
          : (info.pendingOffer
            ? 'Cube response disabled: cubeDecision.respond is false for your seat (waiting for other approvals).'
            : 'Cube response disabled: no pending cubeDecision for your seat (respond=false).');
        state.lastError = 'cube_respond_not_enabled';
        ctx.requestRender();
        return { ok: false, local: true, error: 'cube_respond_not_enabled', postsSent: 0, cubeDecision: info.decision, game: g0 };
      }
      if (info.decision && info.decision.revised) {
        verb = kind === 'accept' ? 'Approve' : 'Withdraw';
        busyMsg = kind === 'accept' ? 'Approving revised quote...' : 'Withdrawing from offer...';
      }
    }

    const useCubeRespond = onCubeRules && kind !== 'double' && typeof handle.cubeRespond === 'function';
    const fnName = kind === 'double' ? 'double' : (useCubeRespond ? 'cubeRespond' : (kind === 'accept' ? 'acceptDouble' : 'declineDouble'));
    if (!handle || typeof handle[fnName] !== 'function') {
      state.statusLine = `${verb} not supported by this handle.`;
      state.lastError = 'cube_unsupported';
      ctx.requestRender();
      return { ok: false, error: 'cube_unsupported' };
    }
    if (_actionBusy) { state.statusLine = 'Action already in flight...'; ctx.requestRender(); return { ok: false, error: 'busy' }; }

    const reqArgs = { version: callOpts.version !== undefined ? callOpts.version : g0.version };
    if (callOpts.quote !== undefined) reqArgs.quote = callOpts.quote;

    _actionBusy = true;
    state.busy = true;
    state.statusLine = busyMsg;
    ctx.requestRender();
    let r;
    try {
      r = useCubeRespond ? await handle.cubeRespond(kind === 'accept' ? 'accept' : 'decline', reqArgs) : await handle[fnName](reqArgs);
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e), raw: { error: String((e && e.message) || e) } };
    } finally {
      _actionBusy = false;
      state.busy = false;
    }
    if (_closed) return r;
    if (kind === 'double') state.cubePreviewOpen = false;
    const ap = applyGame((r && (r.game || r.actionGame)) || null);
    const g = currentGame() || {};
    if (r && r.ok) {
      const c = (r.cube && typeof r.cube === 'object' && r.cube.value !== undefined) ? r.cube : cubeState(g);
      state.lastError = null;
      if (!(ap && ap.newCubeEvent)) {
        if (kind === 'decline' || g.status === 'finished') {
          const winnerSeat = g.winner !== undefined && g.winner !== null ? g.winner : (g.winnerSeat !== undefined && g.winnerSeat !== null ? g.winnerSeat : null);
          const netTxt = g.result && Array.isArray(g.result.net) ? ` | net=${JSON.stringify(g.result.net)}` : '';
          state.statusLine = `Double declined: game ${g.status || 'finished'}${winnerSeat !== null && winnerSeat !== undefined ? ' | winner=' + cleanText(winnerSeat) : ''}${netTxt} | v${g.version ?? '?'}`;
        } else if (kind === 'accept' && info && info.decision && info.decision.revised) {
          state.statusLine = `Revised quote approved: cube=${c.value} owner=${cubeOwnerText(g, c)} | v${g.version ?? '?'}`;
        } else {
          const rTxt = onCubeRules && Array.isArray(g.cubeRatios) ? ` ratios=${formatCubeRatios(g.cubeRatios, true)}` : '';
          state.statusLine = `${kind === 'double' ? 'Double offered' : 'Double accepted'}: cube=${c.value} owner=${cubeOwnerText(g, c)}${rTxt} | v${g.version ?? '?'}`;
        }
      }
    } else {

      state.statusLine = cubeErrorStatus(verb, r);
      state.lastError = state.statusLine;
    }
    ctx.requestRender();
    syncCubeTimer();
    refreshChat({ force: false }).catch(() => {});
    return r;
  }

  function openCubePreview() {
    if (_closed) return Promise.resolve({ ok: false, error: 'screen_closed' });
    const g = currentGame() || {};
    const info = cubeViewInfo(g, Date.now(), cubeAnchorMs(g));
    if (info.spectator) {
      state.statusLine = 'Spectators cannot offer the cube (public cubeProposal only).';
      state.lastError = 'spectator_cannot_offer';
      ctx.requestRender();
      return Promise.resolve({ ok: false, local: true, error: 'spectator_cannot_offer', postsSent: 0 });
    }
    if (!isCubeGame(g)) {

      return runCubeAction('double');
    }
    if (info.pendingOffer) {
      state.cubePreviewOpen = false;
      state.statusLine = 'Offer already pending — respond with a/x only when cubeDecision.respond is true for your seat.';
      ctx.requestRender();
      return Promise.resolve({ ok: false, local: true, error: 'offer_already_pending', postsSent: 0 });
    }
    state.cubePreviewOpen = true;
    state.lastError = null;
    state.statusLine = 'Double preview: check add/ratios/pass/liability. y/Enter sends quote key; n/Esc cancels (sends nothing).';
    syncCubeTimer();
    ctx.requestRender();
    return Promise.resolve({ ok: true, opened: true, postsSent: 0, preview: info.preview });
  }

  function cancelCubePreview() {
    if (_closed) return { ok: false, error: 'screen_closed' };
    state.cubePreviewOpen = false;
    state.lastError = null;
    state.statusLine = 'Double preview cancelled — nothing sent.';
    ctx.requestRender();
    return { ok: true, cancelled: true, postsSent: 0 };
  }

  async function confirmCubePreview() {
    if (_closed) return { ok: false, error: 'screen_closed' };
    if (!state.cubePreviewOpen) return { ok: false, local: true, error: 'cube_preview_not_open', postsSent: 0 };
    const g = currentGame() || {};
    const info = cubeViewInfo(g, Date.now(), cubeAnchorMs(g));
    const p = info.preview;
    if (info.spectator || !p || !p.canOffer || !p.key) {
      state.cubePreviewOpen = false;
      const why = info.spectator ? 'spectator view' : ((p && p.blocked) ? p.blocked : 'no quote key from server');
      state.statusLine = `Double not sent: ${why} (no offer POST sent).`;
      state.lastError = state.statusLine;
      ctx.requestRender();
      return { ok: false, local: true, error: 'cube_quote_unavailable', message: why, postsSent: 0 };
    }

    state.cubePreviewOpen = false;
    return runCubeAction('double', { quote: p.key, version: g.version });
  }

  async function doDouble(opts = {}) {
    const o = (opts && typeof opts === 'object') ? opts : {};
    if (o.quote !== undefined) return runCubeAction('double', { quote: o.quote, version: o.version });
    if (o.openPreview !== false && isCubeGame(currentGame())) return openCubePreview();
    return runCubeAction('double');
  }
  async function doAcceptDouble(opts = {}) { return runCubeAction('accept', opts); }
  async function doDeclineDouble(opts = {}) { return runCubeAction('decline', opts); }
  async function doCubeRespond(action, opts = {}) {
    if (action !== 'accept' && action !== 'decline') return { ok: false, local: true, error: 'invalid_cube_action', postsSent: 0 };
    return runCubeAction(action, opts);
  }

  function cycleViewMode() {
    state.viewMode = nextBgViewMode(bgViewMode(state));
    const label = state.viewMode === 'values' ? 'VALUES' : (state.viewMode === 'counts' ? 'COUNTS' : 'CHECKERS');
    state.statusLine = `Board view: ${label}${state.viewMode === 'values' ? ' (v cycles CHECKERS -> VALUES -> COUNTS)' : ''}`;
    ctx.requestRender();
    return state.viewMode;
  }

  async function joinGame() {
    if (_closed || typeof handle.join !== 'function') return { ok: false };
    const gj = currentGame() || {};
    const ruleHint = isCubeGame(gj) ? ` (rules ${cubeRulesSummary(gj, true)})` : '';
    state.statusLine = 'Joining seat' + ruleHint + '...';
    ctx.requestRender();
    try {
      const r = await handle.join(state.gameId);
      const ap = applyGame(r && r.game);
      if (!(ap && ap.newCubeEvent)) {
        state.statusLine = r && r.ok
          ? `Joined seat (seat=${state.game && state.game.seat}).${isCubeGame(state.game || {}) ? ' confirmCube echoed unchanged.' : ''}`
          : `Join failed: ${(r && r.error) || 'error'}${r && r.raw && r.raw.message ? ' | ' + r.raw.message : ''}`;
      }
      state.lastError = r && r.ok ? null : ((r && r.error) || 'join_failed');
      ctx.requestRender();
      return r;
    } catch (e) {
      state.statusLine = 'Join error: ' + String((e && e.message) || e);
      ctx.requestRender();
      return { ok: false };
    }
  }

  function celebrationStatusStillCurrent() {
    const g = currentGame();
    if (!g || !g.cubeEvent || !state.cubeEventKey) return false;
    const curKey = String(g.id || state.gameId || '') + ':' + Number(g.cubeEvent.version);
    return Boolean(curKey === state.cubeEventKey && state.statusLine && /Cube (partial raise|raised)!/.test(state.statusLine));
  }

  async function refreshAll() {
    if (_closed) return;

    const priorCelebrationStatus = celebrationStatusStillCurrent() ? state.statusLine : null;
    state.statusLine = 'Refreshing game state and chat...';
    ctx.requestRender();
    try {
      const r = await handle.getState({ gameId: state.gameId || handle.gameId, forceUnbound: true });
      if (r && r.ok) {
        const ap = applyGame(r.game);

        if (!(ap && ap.newCubeEvent) && priorCelebrationStatus) {
          state.statusLine = priorCelebrationStatus;
        } else if (!(ap && ap.newCubeEvent) && !celebrationStatusStillCurrent()) {
          state.statusLine = `Refreshed v${state.game ? state.game.version : '?'} (${handle.syncLabel ? handle.syncLabel() : ''}).`;
        }
      } else {
        state.statusLine = `Refresh failed: ${(r && (r.error || r.message)) || 'error'}`;
      }
    } catch (e) {
      state.statusLine = 'Refresh error: ' + String((e && e.message) || e);
    }
    await refreshChat({ force: true });
    syncCubeTimer();
    ctx.requestRender();
  }

  async function leaveToLobby() {
    if (_closed) {
      if (ctx.goLobby) await ctx.goLobby({ quiet: true, forceRefresh: true });
      return;
    }
    await close();
    if (ctx.goLobby) await ctx.goLobby({ quiet: true, forceRefresh: true });
  }

  async function close() {
    if (_closed) return;
    _closed = true;
    state.cubePreviewOpen = false;
    if (_chatTimer) { clearInterval(_chatTimer); _chatTimer = null; }
    if (_cubeTimer) { clearInterval(_cubeTimer); _cubeTimer = null; }
    if (_cubeExpiryTimer) { clearTimeout(_cubeExpiryTimer); _cubeExpiryTimer = null; }
    if (typeof unsubState === 'function') { try { unsubState(); } catch (_) {} unsubState = null; }
    if (handle && options.ownsHandle !== false) {
      try { await handle.close('bg_screen_close'); } catch (_) {}
    }
  }

  updateCubeClock(state.game);

  if (typeof handle.onState === 'function') {
    unsubState = handle.onState(() => {
      if (_closed) return;
      if (handle.store && handle.store.game) applyGame(handle.store.game);
      if (typeof handle.syncLabel === 'function') {
        try { state.syncText = handle.syncLabel(); } catch (_) {}
      }
      ctx.requestRender();
      refreshChat({ force: false }).catch(() => {});
    });
  }

  return {
    id: 'backgammon',
    state,
    handle,
    render,
    isEditing: () => !_closed && (state.inputMode !== 'none' || state.cubePreviewOpen),
    roll: doRoll,
    move: doMove,
    double: doDouble,
    acceptDouble: doAcceptDouble,
    declineDouble: doDeclineDouble,
    cubeRespond: doCubeRespond,
    openCubePreview,
    confirmCubePreview,
    cancelCubePreview,
    applyGame,
    cycleViewMode,
    submitMoveInput,
    sendChat: sendChatNow,
    refreshChat,
    refreshAll,
    joinGame,
    leaveToLobby,
    onEnter(params = {}) {
      if (params.gameId) state.gameId = params.gameId;
      state.statusLine = state.gameId ? 'Loading Backgammon game...' : 'No game id — create or open a game from lobby.';
      ctx.requestRender();
      (async () => {
        if (state.gameId) {
          try {
            const r = await handle.load(state.gameId, { connectPush: options.connectPush !== false });
            applyGame(r && r.game);
            if (r && r.ok) {
              const g = currentGame() || {};
              if (!celebrationStatusStillCurrent()) {
                state.statusLine = g.status === 'waiting'
                  ? (isCubeGame(g)
                    ? `Waiting table (cube rules: ${cubeRulesSummary(g, true)}) — J joins with confirmCube echo.`
                    : 'Waiting table — press J to join a seat (chip-free only) or watch.')
                  : `Loaded v${g.version} | ${bgTurnLabel(g)} | ${isCubeGame(g) ? 'd:double preview' : 'r:roll, m/type:move'}`;
              }
            } else {
              state.statusLine = `Load warning: ${(r && (r.message || r.error)) || 'state_fetch_failed'} (showing cached state if any)`;
            }
          } catch (e) {
            state.statusLine = 'Load error: ' + String((e && e.message) || e);
          }
          await refreshChat({ force: true });
        }
        syncCubeTimer();
        ctx.requestRender();
      })().catch(() => {});

      if (options.chatPollMs !== 0) {
        const ms = Math.max(8000, Number(options.chatPollMs) || 15000);
        _chatTimer = setInterval(() => {
          if (!_closed && state.inputMode !== 'chat') refreshChat({ force: false }).catch(() => {});
        }, ms);
        if (typeof _chatTimer.unref === 'function') _chatTimer.unref();
      }
    },
    onResume() {
      syncCubeTimer();
      refreshChat({ force: true }).catch(() => {});
      ctx.requestRender();
    },
    onLeave() { clearCubeTickTimer(); },
    close,
    async handleKey(ev) {
      if (_closed || !ev) return;

      if (state.cubePreviewOpen) {
        if (ev.name === 'esc') { cancelCubePreview(); return; }
        if (ev.name === 'enter' || ev.name === 'return') { await confirmCubePreview(); return; }
        if (ev.name === 'char' && ev.ch) {
          if (ev.ch === 'n' || ev.ch === 'N') { cancelCubePreview(); return; }
          if (ev.ch === 'y' || ev.ch === 'Y') { await confirmCubePreview(); return; }
        }
        if (ev.name === 'y') { await confirmCubePreview(); return; }
        if (ev.name === 'n') { cancelCubePreview(); return; }
        ctx.requestRender();
        return;
      }
      if (ev.type === 'paste') {
        const txt = String(ev.text || '').replace(/[\u0000-\u001f\u007f]/g, ' ');
        if (state.inputMode === 'move') state.moveInput = (state.moveInput + txt).slice(0, 60);
        else if (state.inputMode === 'chat') state.chatInput = (state.chatInput + txt).replace(/\s+/g, ' ').slice(0, 200);
        ctx.requestRender();
        return;
      }
      if (ev.name === 'esc') {
        if (state.inputMode !== 'none') {
          state.inputMode = 'none';
          state.moveInput = '';
          state.statusLine = 'Input cancelled.';
          ctx.requestRender();
        } else {
          await leaveToLobby();
        }
        return;
      }

      if (state.inputMode === 'move') {
        if (ev.name === 'enter') { await submitMoveInput(state.moveInput); return; }
        if (ev.name === 'backspace') { state.moveInput = Array.from(state.moveInput).slice(0, -1).join(''); ctx.requestRender(); return; }
        if (ev.name === 'char' && ev.ch) {
          state.moveInput = (state.moveInput + ev.ch.replace(/[\u0000-\u001f\u007f]/g, '')).slice(0, 60);
          ctx.requestRender();
        }
        return;
      }

      if (state.inputMode === 'chat') {
        if (ev.name === 'enter') { await sendChatNow(); return; }
        if (ev.name === 'backspace') { state.chatInput = Array.from(state.chatInput).slice(0, -1).join(''); ctx.requestRender(); return; }
        if (ev.name === 'char' && ev.ch) {
          state.chatInput = (state.chatInput + ev.ch.replace(/[\u0000-\u001f\u007f]/g, ' ')).slice(0, 200);
          ctx.requestRender();
        }
        return;
      }

      if (ev.name === 'up' || (ev.name === 'char' && ev.ch === 'k')) {
        state.selectedMove = Math.max(0, state.selectedMove - 1);
        ctx.requestRender();
        return;
      }
      if (ev.name === 'down' || (ev.name === 'char' && ev.ch === 'j')) {
        state.selectedMove = Math.min(Math.max(0, legalList().length - 1), state.selectedMove + 1);
        ctx.requestRender();
        return;
      }
      if (ev.name === 'enter') {
        const legal = legalList();
        clampSelection();
        if (legal[state.selectedMove]) await doMove(legal[state.selectedMove]);
        else { state.statusLine = 'No legal moves listed — press r to roll on your turn.'; ctx.requestRender(); }
        return;
      }
      if (ev.name === 'char' && ev.ch) {
        const c = ev.ch;
        if (c === 'r' || c === 'R') { await doRoll(); return; }
        if (c === 'd' || c === 'D') { await doDouble(); return; }
        if (c === 'a' || c === 'A') { await doAcceptDouble(); return; }
        if (c === 'x' || c === 'X') { await doDeclineDouble(); return; }
        if (c === 'v' || c === 'V') { cycleViewMode(); return; }
        if (c === 'm' || c === ':') { state.inputMode = 'move'; state.moveInput = ''; ctx.requestRender(); return; }
        if (/^[0-9]$/.test(c)) { state.inputMode = 'move'; state.moveInput = c; ctx.requestRender(); return; }
        if (c === 't') { if (ctx.cycleTheme) ctx.cycleTheme(); return; }
        if (c === '?') { if (ctx.showHelp) ctx.showHelp('backgammon'); return; }
        if (c === 'q') { if (ctx.quitKeepSession) ctx.quitKeepSession(); return; }
        if (c === 'u' || c === 'U') { await refreshAll(); return; }
        if (c === 'J' || c === 'g' || c === 'G') { await joinGame(); return; }
        if (c === 'Tab') { if (supportsChat) { state.inputMode = 'chat'; ctx.requestRender(); } return; }
        if (c === '/' || c === 'c' || c === 'C') {
          if (supportsChat) { state.inputMode = 'chat'; ctx.requestRender(); }
          else { state.statusLine = 'Chat not supported on this handle.'; ctx.requestRender(); }
          return;
        }
      }
      if (ev.name === 'tab' || (ev.name === 'char' && ev.ch === '/')) {
        if (supportsChat) { state.inputMode = 'chat'; ctx.requestRender(); }
        return;
      }
    },
  };
}

module.exports = {
  renderBackgammon,
  createBackgammonScreen,
  bgTurnLabel,
  cubeLineText,
  cubeOwnerText,
  cubeRulesSummary,
  cubePreviewPanelLines,
  cubeOfferPanelLines,
  bgViewMode,
  nextBgViewMode,
  deriveBgValues,
  boardInnerLines,
};
