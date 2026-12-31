'use strict';

const { cleanText } = require('./ansi.cjs');

function fmtTime(isoOrMs) {
  if (isoOrMs === null || isoOrMs === undefined || isoOrMs === '') return '';
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return cleanText(String(isoOrMs));
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function fmtDateTime(value) {
  if (value === null || value === undefined || value === '') return '';
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return cleanText(String(value));
  return d.toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}

function formatDurationMs(ms) {
  const s = Math.max(0, Math.ceil(Number(ms) / 1000) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(sec).padStart(2, '0')}s`;
  return `${sec}s`;
}

function extractRetryAfterSeconds(res = {}, nowMs = Date.now()) {
  const body = res.body || res.raw || {};
  const header = res.retryAfter !== undefined && res.retryAfter !== null
    ? res.retryAfter
    : (res.retryAfterHeader !== undefined && res.retryAfterHeader !== null ? res.retryAfterHeader : null);

  const fromVal = v => {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number' || /^\d+(\.\d+)?$/.test(String(v).trim())) {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0) return Math.ceil(n);
      return null;
    }
    const t = Date.parse(String(v));
    if (!Number.isNaN(t)) return Math.max(0, Math.ceil((t - nowMs) / 1000));
    return null;
  };

  const hSecs = fromVal(header);
  if (hSecs !== null) return hSecs;
  if (body.retryAfterMs !== undefined && body.retryAfterMs !== null) {
    const ms = Number(body.retryAfterMs);
    if (Number.isFinite(ms)) return Math.max(0, Math.ceil(ms / 1000));
  }
  const bSecs = fromVal(body.retryAfter !== undefined ? body.retryAfter : body.retry_after);
  if (bSecs !== null) return bSecs;
  if (body.retryAt || body.availableAt) {
    const t = Number(new Date(body.retryAt || body.availableAt));
    if (!Number.isNaN(t)) return Math.max(0, Math.ceil((t - nowMs) / 1000));
  }
  return null;
}

function extractUntilIso(res = {}) {
  const body = res.body || res.raw || {};
  const cand = res.until || body.until || body.retryAt || body.availableAt || body.timeoutUntil || body.lockUntil || res.sendAvailableAt || null;
  if (cand === null || cand === undefined || cand === '') return null;
  const d = typeof cand === 'number' || /^\d+$/.test(String(cand)) ? new Date(Number(cand)) : new Date(cand);
  return Number.isNaN(d.getTime()) ? cleanText(String(cand)) : d.toISOString();
}

function formatLoginError(res = {}, nowMs = Date.now()) {
  const body = res.body || res.raw || {};
  const status = res.httpStatus !== undefined && res.httpStatus !== null ? res.httpStatus : (res.status || 0);
  const code = String(res.error || (body && body.error) || (status === 0 ? 'network_error' : 'http_' + status));
  const low = code.toLowerCase();
  const msg = cleanText(res.message || (body && (body.message || body.detail)) || '');
  const extra = msg && msg !== code ? ` — ${msg}` : '';

  if (low === 'rate_limited' || low === 'too_many_requests' || low.includes('rate_limit') || status === 429) {
    const secs = extractRetryAfterSeconds(res, nowMs);
    const retryText = secs !== null
      ? `Retry in ${secs}s (Retry-After: ${secs}).`
      : 'Retry after the server cooldown.';
    return `rate_limited: Too many login attempts (HTTP ${status || 429}). ${retryText}${extra}`.trim();
  }
  if (low === 'account_timeout' || low === 'account_locked' || low === 'login_timeout' || low === 'timeout_locked') {
    const until = extractUntilIso(res);
    return `account_timeout: Login temporarily locked (HTTP ${status}).${until ? ` Try again after ${until}.` : ''}${extra}`;
  }
  if (low === 'account_disabled' || low === 'disabled' || low === 'account_suspended') {
    return `account_disabled: Account is disabled (HTTP ${status}).${extra || ' Contact an administrator.'}`;
  }
  if (low === 'invalid_login' || low === 'invalid_credentials' || low === 'unauthorized' || status === 401) {
    return `invalid_login: Invalid username or password (HTTP ${status || 401}).${extra}`;
  }
  if (status === 0 || low === 'network_error' || low.startsWith('network_error')) {
    return `network_error: Could not reach server${msg ? `: ${msg}` : '.'}`;
  }
  return `${code} (HTTP ${status})${extra}`;
}

function isBgBarFrom(from) { const n = Number(from); return Number.isFinite(n) && (n < 0 || n > 23); }
function isBgOffTo(to) { const n = Number(to); return Number.isFinite(n) && (n < 0 || n > 23); }

function bgFromLabel(from) {
  return isBgBarFrom(from) ? 'bar' : String(Number(from) + 1);
}

function bgToLabel(to) {
  return isBgOffTo(to) ? 'off' : String(Number(to) + 1);
}

function formatBgMoveLabel(m) {
  if (!m || typeof m !== 'object') return String(m || '');
  return `${bgFromLabel(m.from)}>${bgToLabel(m.to)} (d${m.die})`;
}

function formatBgMoveLine(m, n) {
  return `[${n}] ${formatBgMoveLabel(m)}`;
}

function tokenMatchesFrom(token, m, legal) {
  const t = String(token || '').trim().toLowerCase();
  if (t === 'bar' || t === 'b') return isBgBarFrom(m.from);
  if (!/^\d+$/.test(t)) return false;
  const n = Number(t);

  if (m.from === n - 1 && n >= 1 && n <= 24) return true;
  return false;
}

function tokenMatchesTo(token, m, legal) {
  const t = String(token || '').trim().toLowerCase();
  if (t === 'off' || t === 'o') return isBgOffTo(m.to);
  if (!/^\d+$/.test(t)) return false;
  const n = Number(t);
  return m.to === n - 1 && n >= 1 && n <= 24;
}

function parseBgMoveInput(input, legal = []) {
  const arr = Array.isArray(legal) ? legal : [];
  const raw = String(input === undefined || input === null ? '' : input).trim();
  if (!raw) return { ok: false, error: 'move_required', message: 'Type a legal move number [1..N] or from/to (e.g. 8/3 or 8 3, bar/3, 5/off).' };
  const s = raw.replace(/^move\s+/i, '').trim();

  if (/^#?\d+$/.test(s)) {
    const n = Number(s.replace(/^#/, ''));
    if (n >= 1 && n <= arr.length) {
      return { ok: true, move: arr[n - 1], index: n - 1, source: 'index' };
    }
    return { ok: false, error: 'move_index_out_of_range', message: `Move index ${n} out of range (legal list has ${arr.length} moves).` };
  }

  let fromTok = null, toTok = null, dieTok = null;
  const sepMatch = /^([a-zA-Z]+|\d+)\s*[/:]\s*([a-zA-Z]+|\d+)(?:\s*(?:d|:|\/)\s*(\d+))?$/.exec(s);
  if (sepMatch) {
    fromTok = sepMatch[1]; toTok = sepMatch[2]; dieTok = sepMatch[3] || null;
  } else {
    const parts = s.split(/\s+/);
    if (parts.length >= 2) {
      fromTok = parts[0]; toTok = parts[1]; dieTok = parts[2] || null;
    }
  }
  if (!fromTok || !toTok) {
    return { ok: false, error: 'invalid_move_syntax', message: `Could not parse "${s}". Use [index] or from/to (e.g. 8/3, bar/4, 5/off).` };
  }

  let matches = arr.filter(m => tokenMatchesFrom(fromTok, m, arr) && tokenMatchesTo(toTok, m, arr));

  if (matches.length === 0 && /^\d+$/.test(fromTok) && /^\d+$/.test(toTok)) {
    matches = arr.filter(m => Number(m.from) === Number(fromTok) && Number(m.to) === Number(toTok));
  }
  const dieN = dieTok !== null ? Number(dieTok) : null;
  const withDie = dieN !== null ? matches.filter(m => Number(m.die) === dieN) : matches;
  const finalMatches = withDie.length ? withDie : matches;
  if (!finalMatches.length) {
    return { ok: false, error: 'move_not_in_legal_list', message: `No legal move matching ${fromTok}>${toTok}${dieTok ? ' die ' + dieTok : ''}. Pick from the server legal list.` };
  }
  const move = finalMatches[0];
  return {
    ok: true,
    move,
    index: arr.indexOf(move),
    source: 'from_to',
    ambiguousDice: dieN === null && finalMatches.length > 1,
  };
}

const CHESS_UNICODE = Object.freeze({
  w: Object.freeze({ k: '♔', q: '♕', r: '♖', b: '♗', n: '♘', p: '♙' }),
  b: Object.freeze({ k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' }),
});
const CHESS_ASCII = Object.freeze({
  w: Object.freeze({ k: 'K', q: 'Q', r: 'R', b: 'B', n: 'N', p: 'P' }),
  b: Object.freeze({ k: 'k', q: 'q', r: 'r', b: 'b', n: 'n', p: 'p' }),
});

function chessPieceGlyph(type, color, ascii = false) {
  const t = String(type || '').toLowerCase()[0] || '';
  const c = color === 'b' ? 'b' : 'w';
  if (ascii) return CHESS_ASCII[c][t] || '?';
  return CHESS_UNICODE[c][t] || '?';
}

const INITIAL_MATERIAL = Object.freeze({ p: 8, n: 2, b: 2, r: 2, q: 1, k: 1 });
const MATERIAL_ORDER = ['q', 'r', 'b', 'n', 'p'];

function computeCapturedPieces(board) {
  const onBoard = { w: { p: 0, n: 0, b: 0, r: 0, q: 0, k: 0 }, b: { p: 0, n: 0, b: 0, r: 0, q: 0, k: 0 } };
  if (Array.isArray(board)) {
    for (const row of board) {
      if (!Array.isArray(row)) continue;
      for (const cell of row) {
        if (cell && cell.type && (cell.color === 'w' || cell.color === 'b')) {
          const t = String(cell.type).toLowerCase();
          if (onBoard[cell.color] && onBoard[cell.color][t] !== undefined) onBoard[cell.color][t] += 1;
        }
      }
    }
  }
  const whiteLost = [];
  const blackLost = [];
  for (const t of MATERIAL_ORDER) {
    const wMiss = Math.max(0, INITIAL_MATERIAL[t] - onBoard.w[t]);
    const bMiss = Math.max(0, INITIAL_MATERIAL[t] - onBoard.b[t]);
    for (let i = 0; i < wMiss; i++) whiteLost.push(t);
    for (let i = 0; i < bMiss; i++) blackLost.push(t);
  }
  return {
    whiteLost,
    blackLost,
    capturedByWhite: blackLost.slice(),
    capturedByBlack: whiteLost.slice(),
  };
}

function formatSanCompact(history, maxChars = 200) {
  if (!Array.isArray(history) || !history.length) return '(no moves yet)';
  const out = [];
  for (let i = 0; i < history.length; i += 2) {
    const n = Math.floor(i / 2) + 1;
    const w = history[i] !== undefined ? String(history[i]) : '';
    const b = history[i + 1] !== undefined ? String(history[i + 1]) : '';
    out.push(`${n}.${w}${b ? ' ' + b : ''}`);
  }
  let s = out.join(' ');
  if (s.length > maxChars) {
    const tail = s.slice(s.length - Math.max(1, maxChars - 2));
    const sp = tail.indexOf(' ');
    s = '… ' + (sp >= 0 ? tail.slice(sp + 1) : tail);
  }
  return s;
}

function chessPlayersList(players) {
  if (!players) return [];
  if (Array.isArray(players)) return players.filter(Boolean).map(p => ({ ...p }));
  if (typeof players === 'object') {
    return Object.keys(players).filter(k => players[k]).map(k => ({ ...players[k], color: players[k].color || k }));
  }
  return [];
}

function formatPlayerName(p, fallback = '') {
  if (!p || typeof p !== 'object') return fallback || '';
  return cleanText(p.name || p.displayName || p.username || fallback || '');
}

function formatChatLine(m, { maxLen = 200, selfName = '' } = {}) {
  if (!m || typeof m !== 'object') return cleanText(m).slice(0, maxLen);
  const who = cleanText(m.name || m.username || m.senderName || m.displayName || (m.fromName) || m.from || m.author || '?');
  const botTag = m.isBot || m.bot === true ? ' [bot]' : '';
  const text = cleanText(m.text !== undefined ? m.text : (m.body !== undefined ? m.body : m.message));
  const prefix = (who && who !== '?' ? who : '') + botTag + (who && who !== '?' ? ': ' : '');
  const full = prefix + text;
  return full.length > maxLen ? full.slice(0, maxLen - 1) + '…' : full;
}

module.exports = {
  fmtTime,
  fmtDateTime,
  formatDurationMs,
  extractRetryAfterSeconds,
  formatLoginError,
  isBgBarFrom,
  isBgOffTo,
  bgFromLabel,
  bgToLabel,
  formatBgMoveLabel,
  formatBgMoveLine,
  parseBgMoveInput,
  chessPieceGlyph,
  computeCapturedPieces,
  formatSanCompact,
  chessPlayersList,
  formatPlayerName,
  formatChatLine,
};
