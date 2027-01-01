'use strict';

const crypto = require('crypto');
const { AggravationClient, STAGING_ORIGIN } = require('./aggravation-core.cjs');

const CHESS_MULTI_PATH = '/api/369tables/chess-multi';
const CHESS_MULTI_LOBBY_BIND_KEY = 'chess-multi:';
const LOBBY_BIND_KEY = CHESS_MULTI_LOBBY_BIND_KEY;
const HINT_EVENT = 'gameHint5c';
const CHAT_HINT_EVENT = 'chatHint5';
const MAX_CHAT_LEN = 120;
const REQUEST_ID_RE = /^[a-zA-Z0-9_-]{16,100}$/;

const BOARD_SIZE = 14;
const BOARD_CELLS = 196;
const PROMOTION_LOCAL_Y_MAX = 6;
const PROMOTION_PIECES = Object.freeze(['q', 'r', 'b', 'n']);
const DEFAULT_VALUES = Object.freeze({ p: 100, n: 300, b: 300, r: 400, q: 1000 });
const VALID_PLAYER_COUNTS = Object.freeze([3, 4]);
const ALGEBRAIC_SQ_RE = /^([a-n])(1[0-4]|[1-9])$/i;
const MOVE_STRING_RE = /^\s*([a-n](?:1[0-4]|[1-9]))(?:[-\s]?)([a-n](?:1[0-4]|[1-9]))(?:=?([qrbnQRBN]))?\s*$/i;

function makeChessMultiRequestId() {
  return 'ttycm_' + crypto.randomBytes(12).toString('hex');
}

function extractViewFromPayload(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  if (j.game && typeof j.game === 'object' && !Array.isArray(j.game)) return j.game;
  if (j.state && typeof j.state === 'object' && Array.isArray(j.state.board)) return j;
  if (Array.isArray(j.board) && j.version !== undefined) return j;
  return null;
}

function rotate(coord, k = 1) {
  const xy = toXY(coord);
  const turnsRaw = Number(k);
  if (!xy || !Number.isFinite(turnsRaw)) return null;
  const turns = ((Math.trunc(turnsRaw) % 4) + 4) % 4;
  let [x, y] = xy;
  for (let t = 0; t < turns; t += 1) {
    const nx = y;
    const ny = (BOARD_SIZE - 1) - x;
    x = nx;
    y = ny;
  }
  return [x, y];
}

function isValidX(x) { return Number.isInteger(x) && x >= 0 && x < BOARD_SIZE; }
function isValidY(y) { return Number.isInteger(y) && y >= 0 && y < BOARD_SIZE; }

function algebraicToXY(str) {
  if (typeof str !== 'string') return null;
  const m = ALGEBRAIC_SQ_RE.exec(str.trim());
  if (!m) return null;
  const x = m[1].toLowerCase().charCodeAt(0) - 97;
  const rank = Number(m[2]);
  const y = BOARD_SIZE - rank;
  return isValidX(x) && isValidY(y) ? [x, y] : null;
}

function toXY(input) {
  if (Array.isArray(input)) {
    if (input.length >= 2) {
      const x = Number(input[0]);
      const y = Number(input[1]);
      if (isValidX(x) && isValidY(y)) return [x, y];
    }
    return null;
  }
  if (input && typeof input === 'object') {
    if (input.x !== undefined && input.y !== undefined) {
      const x = Number(input.x);
      const y = Number(input.y);
      if (isValidX(x) && isValidY(y)) return [x, y];
    }
    return null;
  }
  if (typeof input === 'number') {
    if (Number.isInteger(input) && input >= 0 && input < BOARD_CELLS) {
      return [input % BOARD_SIZE, Math.floor(input / BOARD_SIZE)];
    }
    return null;
  }
  if (typeof input === 'string') {
    const s = input.trim();
    const alg = algebraicToXY(s);
    if (alg) return alg;
    const cm = /^(\d{1,2})\s*,\s*(\d{1,2})$/.exec(s);
    if (cm) {
      const x = Number(cm[1]);
      const y = Number(cm[2]);
      if (isValidX(x) && isValidY(y)) return [x, y];
    }
  }
  return null;
}

function indexToCoord(index) {
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= BOARD_CELLS) return null;
  return [index % BOARD_SIZE, Math.floor(index / BOARD_SIZE)];
}

function coordToIndex(coord) {
  if (typeof coord === 'number') {
    return (Number.isInteger(coord) && coord >= 0 && coord < BOARD_CELLS) ? coord : null;
  }

  const xy = toXY(coord);
  if (!xy) return null;
  return xy[1] * BOARD_SIZE + xy[0];
}

function indexToSquare(index) {
  const xy = indexToCoord(index);
  if (!xy) return null;
  return String.fromCharCode(97 + xy[0]) + String(BOARD_SIZE - xy[1]);
}

function squareToIndex(square) {
  if (typeof square !== 'string') return null;
  const xy = algebraicToXY(square);
  return xy ? xy[1] * BOARD_SIZE + xy[0] : null;
}

function localCoord(coordOrIndex, c) {
  const xy = toXY(coordOrIndex);
  const ci = typeof c === 'string' && /^[0-3]$/.test(c.trim()) ? Number(c.trim()) : c;
  if (!xy || !Number.isInteger(ci) || ci < 0 || ci > 3) return null;
  return rotate(xy, (4 - ci) % 4);
}

function isPromotionCoord(coordOrIndex, c) {
  const lc = localCoord(coordOrIndex, c);
  return Boolean(lc && lc[1] <= PROMOTION_LOCAL_Y_MAX);
}

function colorIndexOf(c, colors) {
  if (typeof c === 'number' && Number.isInteger(c) && c >= 0 && c <= 3) return c;
  if (typeof c === 'string') {
    const s = c.trim();
    if (/^[0-3]$/.test(s)) return Number(s);
    if (Array.isArray(colors)) {
      const idx = colors.indexOf(c);
      if (idx >= 0 && idx <= 3) return idx;
    }
  }
  if (Array.isArray(colors)) {
    const idx = colors.indexOf(c);
    if (idx >= 0 && idx <= 3) return idx;
  }
  return null;
}

function boardOf(view) {
  if (!view || typeof view !== 'object') return null;
  if (view.state && Array.isArray(view.state.board)) return view.state.board;
  if (Array.isArray(view.board)) return view.board;
  return null;
}

function valuesFromView(view, fallbackValues) {
  const cand = (view && view.values && typeof view.values === 'object' && view.values)
    || (view && view.state && view.state.values && typeof view.state.values === 'object' && view.state.values)
    || fallbackValues
    || DEFAULT_VALUES;
  const out = {};
  for (const k of ['p', 'n', 'b', 'r', 'q']) {
    const n = Number(cand[k]);
    out[k] = Number.isFinite(n) ? n : DEFAULT_VALUES[k];
  }
  return out;
}

function isPawnPromotion(view, from, to) {
  const fromIdx = coordToIndex(from);
  const toIdx = coordToIndex(to);
  if (fromIdx === null || toIdx === null) return false;
  const board = boardOf(view);
  if (!board) return false;
  const cell = board[fromIdx];
  if (!cell || typeof cell !== 'object' || typeof cell.type !== 'string') return false;
  const t = cell.type.toLowerCase();
  if (t !== 'p' && t !== 'pawn') return false;
  const colors = view.state && Array.isArray(view.state.colors) ? view.state.colors : (Array.isArray(view.colors) ? view.colors : null);
  let c = colorIndexOf(cell.c, colors);
  if (c === null) c = colorIndexOf(view.seat, colors);
  if (c === null) return false;
  return isPromotionCoord(toIdx, c);
}

function legalListOf(view) {
  if (!view || typeof view !== 'object') return [];
  if (Array.isArray(view.legal)) return view.legal;
  return [];
}

function isAdjacencyLegal(legal) {
  if (!Array.isArray(legal)) return false;
  if (legal.length === BOARD_CELLS) {

    return !legal.some(e => e && typeof e === 'object' && !Array.isArray(e) && e.from !== undefined);
  }
  if (!legal.length) return false;
  return legal.every(e => e === null || e === undefined || Array.isArray(e)) && legal.some(Array.isArray);
}

function legalFromView(view, fromFilter) {
  const legal = legalListOf(view);
  const out = [];
  const fromIdxFilter = fromFilter !== undefined && fromFilter !== null ? coordToIndex(fromFilter) : null;
  if (fromFilter !== undefined && fromFilter !== null && fromIdxFilter === null) return out;

  if (!isAdjacencyLegal(legal)) {
    for (const m of legal) {
      if (!m || typeof m !== 'object') continue;
      const f = Number(m.from);
      const t = Number(m.to);
      if (!Number.isInteger(f) || !Number.isInteger(t)) continue;
      if (fromIdxFilter !== null && f !== fromIdxFilter) continue;
      out.push({ from: f, to: t });
    }
    return out;
  }

  for (let from = 0; from < legal.length; from += 1) {
    if (fromIdxFilter !== null && from !== fromIdxFilter) continue;
    if (from < 0 || from >= BOARD_CELLS) continue;
    const entry = legal[from];
    if (!Array.isArray(entry)) continue;
    for (const rawTo of entry) {
      const to = Number(rawTo && typeof rawTo === 'object' ? rawTo.to : rawTo);
      if (Number.isInteger(to) && to >= 0 && to < BOARD_CELLS) out.push({ from, to });
    }
  }
  return out;
}

function legalTargetsFromView(view, from) {
  const fromIdx = coordToIndex(from);
  if (fromIdx === null) return [];
  return legalFromView(view, fromIdx).map(m => m.to);
}

function buildChessMultiCreateBody(opts = {}, defaultRequestId = makeChessMultiRequestId()) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const requestId = String(o.requestId || defaultRequestId);
  if (!REQUEST_ID_RE.test(requestId)) {
    return { ok: false, error: 'invalid_request_id', message: 'requestId must match ^[a-zA-Z0-9_-]{16,100}$', local: true };
  }
  if (o.practice === false || o.freePlay === false || (o.confirmBuyIn !== undefined && Number(o.confirmBuyIn) !== 0)) {
    return {
      ok: false,
      error: 'practice_only_client_guard',
      message: 'ChessMultiClient is practice/freePlay-only (freePlay:true, confirmBuyIn:0); real-stakes create refused locally',
      local: true,
    };
  }

  const playerCount = o.playerCount !== undefined
    ? Number(o.playerCount)
    : (o.capacity !== undefined ? Number(o.capacity) : 3);
  if (!Number.isInteger(playerCount) || !VALID_PLAYER_COUNTS.includes(playerCount)) {
    return { ok: false, error: 'invalid_player_count', message: 'playerCount must be integer 3 or 4', local: true };
  }

  const bots = o.bots !== undefined ? Number(o.bots) : 0;
  if (!Number.isInteger(bots) || bots < 0 || bots >= playerCount) {
    return { ok: false, error: 'invalid_bots', message: `bots must be integer 0..${playerCount - 1}`, local: true };
  }

  const seconds = o.seconds !== undefined ? Number(o.seconds) : 0;
  if (!Number.isInteger(seconds) || seconds < 0) {
    return { ok: false, error: 'invalid_seconds', message: 'seconds must be a non-negative integer (0 default)', local: true };
  }

  let values;
  if (o.values !== undefined && o.values !== null) {
    if (typeof o.values !== 'object' || Array.isArray(o.values)) {
      return { ok: false, error: 'invalid_values', message: 'values must be an object {p,n,b,r,q}', local: true };
    }
    values = { ...DEFAULT_VALUES };
    for (const k of ['p', 'n', 'b', 'r', 'q']) {
      if (o.values[k] !== undefined) {
        const v = Number(o.values[k]);
        if (!Number.isInteger(v) || v <= 0) {
          return { ok: false, error: 'invalid_values', message: `values.${k} must be a positive integer`, local: true };
        }
        values[k] = v;
      }
    }
  }

  const body = {
    playerCount,
    requestId,
    freePlay: true,
    bots,
    confirmBuyIn: 0,
    seconds,
  };
  if (values) body.values = values;
  return { ok: true, body, requestId };
}

function resolveIndexInput(v) {
  if (typeof v === 'number') return indexToCoord(v) ? v : null;
  if (typeof v === 'string') {
    const s = v.trim();
    if (/^\d{1,3}$/.test(s)) {
      const n = Number(s);
      return n >= 0 && n < BOARD_CELLS ? n : null;
    }
    return coordToIndex(s);
  }
  return coordToIndex(v);
}

function parsePromotionInput(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, promotion: 'q', explicit: false };
  const p = String(raw).trim().toLowerCase();
  if (!PROMOTION_PIECES.includes(p)) {
    return { ok: false, error: 'invalid_promotion', message: `promotion must be one of ${PROMOTION_PIECES.join('|')}`, local: true };
  }
  return { ok: true, promotion: p, explicit: true };
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isCoordObject(v) {
  return isPlainObject(v) && v.x !== undefined && v.y !== undefined;
}

function parseMoveArguments(fromOrSpec, toArg, promotionOrOpts, maybeOpts) {
  const opts = {};
  for (const a of [toArg, promotionOrOpts, maybeOpts]) {
    if (isPlainObject(a) && !isCoordObject(a)) Object.assign(opts, a);
  }

  let rawFrom;
  let rawTo;
  let rawPromo;
  let promoExplicit = false;
  let firstMode = false;

  if (isPlainObject(fromOrSpec) && !isCoordObject(fromOrSpec)) {
    rawFrom = fromOrSpec.from;
    rawTo = fromOrSpec.to;
    if (fromOrSpec.gameId && !opts.gameId) opts.gameId = fromOrSpec.gameId;
    if (fromOrSpec.promotion !== undefined) { rawPromo = fromOrSpec.promotion; promoExplicit = true; }
    else if (fromOrSpec.promoteTo !== undefined) { rawPromo = fromOrSpec.promoteTo; promoExplicit = true; }
    const ps = [toArg, promotionOrOpts, maybeOpts].find(a => typeof a === 'string' && a.trim() !== '');
    if (ps !== undefined) { rawPromo = ps; promoExplicit = true; }
  } else if (typeof fromOrSpec === 'string' && MOVE_STRING_RE.test(fromOrSpec)) {
    const m = MOVE_STRING_RE.exec(fromOrSpec);
    rawFrom = m[1];
    rawTo = m[2];
    if (m[3]) { rawPromo = m[3]; promoExplicit = true; }
    const ps = [toArg, promotionOrOpts, maybeOpts].find(a => typeof a === 'string' && a.trim() !== '');
    if (ps !== undefined) { rawPromo = ps; promoExplicit = true; }
  } else if (fromOrSpec === null || fromOrSpec === undefined
    || (typeof fromOrSpec === 'string' && (fromOrSpec.trim().toLowerCase() === 'first' || fromOrSpec.trim() === ''))) {
    firstMode = true;
    const ps = [toArg, promotionOrOpts, maybeOpts].find(a => typeof a === 'string' && a.trim() !== '');
    if (ps !== undefined) { rawPromo = ps; promoExplicit = true; }
  } else {

    rawFrom = fromOrSpec;
    rawTo = toArg;
    const ps = [promotionOrOpts, maybeOpts].find(a => typeof a === 'string');
    if (ps !== undefined) { rawPromo = ps; promoExplicit = true; }
    else if (isPlainObject(promotionOrOpts) && promotionOrOpts.promotion !== undefined) {
      rawPromo = promotionOrOpts.promotion;
      promoExplicit = true;
    }
  }

  if (opts.promotion !== undefined && !promoExplicit) {
    rawPromo = opts.promotion;
    promoExplicit = true;
  }
  const pr = parsePromotionInput(rawPromo);
  if (!pr.ok) return { ok: false, error: pr.error, message: pr.message, local: true };

  if (firstMode) return { ok: true, fromIdx: null, toIdx: null, promotion: pr.promotion, promoExplicit, opts, firstMode: true };

  const fromIdx = resolveIndexInput(rawFrom);
  const toIdx = resolveIndexInput(rawTo);
  if (fromIdx === null || toIdx === null) {
    return { ok: false, error: 'invalid_square', message: 'from/to must be ints 0..195, [x,y] coords, or algebraic squares a1..n14', from: rawFrom, to: rawTo, local: true };
  }
  return { ok: true, fromIdx, toIdx, promotion: pr.promotion, promoExplicit, opts, firstMode: false };
}

class ChessMultiClient extends AggravationClient {
  constructor(opts = {}) {
    super({ ...opts, hintEvent: HINT_EVENT });
    this.hintEvent = HINT_EVENT;
    this.chatHintEvent = CHAT_HINT_EVENT;
    this.maxAnimationAttempts = opts.maxAnimationAttempts !== undefined ? Number(opts.maxAnimationAttempts) : 16;
    this.values = { ...DEFAULT_VALUES, ...(opts.values && typeof opts.values === 'object' ? opts.values : {}) };
  }

  gamePath(gameId = this.gameId) {
    if (!gameId || typeof gameId !== 'string') throw new Error('gameId required');
    return CHESS_MULTI_PATH + '/' + gameId;
  }

  gameKey(gameId = this.gameId) {
    return 'chess-multi:' + gameId;
  }

  _handleAuthStatus(status, j) {

    if (status === 403 && j && j.error) {
      const code = String(j.error);
      if (!/auth|session|login|csrf|forbidden|origin/i.test(code)) return;
    }
    return super._handleAuthStatus(status);
  }

  async _ensurePush(opts = {}) {
    if (opts.ensurePush === false || opts.connectPush === false) return null;
    if (!this.push || typeof this.push.connect !== 'function') return null;
    if (this.push.state !== undefined && ['open', 'ready'].includes(this.push.state)) return null;
    try {
      return await this.connectPush({ waitReady: true, timeoutMs: opts.pushTimeoutMs || 8000 });
    } catch (_) {
      return null;
    }
  }

  async list(opts = {}) {
    const wantBind = opts.bind !== false;
    if (wantBind && this.ledger && typeof this.ledger.bind === 'function') {
      if (opts.ensurePush !== false) await this._ensurePush(opts);
      this._ownedBindingKeys.add(LOBBY_BIND_KEY);
      const out = await this.ledger.bind(LOBBY_BIND_KEY, {
        path: CHESS_MULTI_PATH,
        focus: opts.focus !== false,
        reason: opts.reason || 'chess_multi_lobby_list',
        timeoutMs: opts.timeoutMs,
      });
      const envelope = (out && out.game && Array.isArray(out.game.games)) ? out.game
        : (out && out.raw && Array.isArray(out.raw.games)) ? out.raw
          : (out && Array.isArray(out.games)) ? out
            : (out && out.game && Array.isArray(out.game.data && out.game.data.games)) ? out.game.data : null;
      if (envelope) {
        return {
          ok: true,
          status: (out && out.status) || 200,
          games: envelope.games || [],
          bank: envelope.bank !== undefined ? envelope.bank : null,
          raw: envelope,
          bind: out,
          boundVerified: Boolean(out && out.verified),
          isBoundLobby: Boolean(out && out.verified),
          boundKey: LOBBY_BIND_KEY,
          viaUnboundRead: false,
        };
      }
      const res = await this.transport.get(CHESS_MULTI_PATH, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
      const j = typeof res.json === 'function' ? res.json() : null;
      this._handleAuthStatus(res.status, j);
      const games = (j && Array.isArray(j.games)) ? j.games : (Array.isArray(j) ? j : []);
      return {
        ok: res.status === 200 && Boolean(j && j.ok !== false),
        status: res.status,
        games,
        bank: (j && j.bank !== undefined) ? j.bank : null,
        raw: j,
        bind: out,
        boundVerified: Boolean(out && out.verified),
        isBoundLobby: Boolean(out && out.verified),
        boundKey: LOBBY_BIND_KEY,
        viaUnboundRead: true,
      };
    }
    const res = await this.transport.get(CHESS_MULTI_PATH, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    const j = typeof res.json === 'function' ? res.json() : null;
    this._handleAuthStatus(res.status, j);
    const games = (j && Array.isArray(j.games)) ? j.games : (Array.isArray(j) ? j : []);
    return {
      ok: res.status === 200 && Boolean(j && j.ok !== false),
      status: res.status,
      games,
      bank: (j && j.bank !== undefined) ? j.bank : null,
      raw: j,
      boundVerified: false,
      boundKey: null,
      isBoundLobby: false,
      viaUnboundRead: true,
      xTableLink: (res.headers && (res.headers['x-table-link'] || res.headers['X-Table-Link'])) || null,
    };
  }

  async create(opts = {}) {
    return this._createChessMulti({ ...(opts || {}) }, 'create');
  }

  async createPractice(optsOrPlayerCount = {}, maybeBots) {
    let opts;
    if (typeof optsOrPlayerCount === 'number') {
      opts = { playerCount: optsOrPlayerCount, bots: maybeBots !== undefined ? maybeBots : 0 };
    } else {
      opts = { ...(optsOrPlayerCount || {}) };
      if (opts.bots === undefined) opts.bots = 0;
    }
    return this._createChessMulti({ ...opts, freePlay: true, confirmBuyIn: 0 }, 'createPractice');
  }

  async createPracticeVsBot(optsOrPlayerCount = {}) {
    let opts;
    if (typeof optsOrPlayerCount === 'number') {
      opts = { playerCount: optsOrPlayerCount };
    } else {
      opts = { ...(optsOrPlayerCount || {}) };
    }
    const playerCount = opts.playerCount !== undefined ? opts.playerCount : 3;
    const pc = Number(playerCount);
    const bots = opts.bots !== undefined ? opts.bots : (Number.isInteger(pc) && pc >= 1 ? pc - 1 : 2);
    return this._createChessMulti({ ...opts, playerCount, bots, freePlay: true, confirmBuyIn: 0 }, 'createPracticeVsBot');
  }

  async _createChessMulti(opts = {}, callerLabel = 'createPractice') {
    if (this._closed) return { ok: false, error: 'client_closed', local: true, status: 0, postsSent: 0 };
    const built = buildChessMultiCreateBody({ ...opts, freePlay: true, confirmBuyIn: 0, ...(opts.practice === false ? { practice: false } : {}), ...(opts.freePlay === false ? { freePlay: false } : {}) }, makeChessMultiRequestId());
    if (!built.ok) return { ...built, status: 0, postsSent: 0, callerLabel };
    const { body, requestId } = built;

    let res;
    try {
      res = await this.transport.post(CHESS_MULTI_PATH, body, { timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    } catch (err) {
      return { ok: false, error: 'network_error_on_create', message: String((err && err.message) || err), requestId, retryableWithSameRequestId: true, postsSent: 0 };
    }
    const j = typeof res.json === 'function' ? res.json() : null;
    this._handleAuthStatus(res.status, j);
    const game = extractViewFromPayload(j);
    if (res.status !== 200 || !game || (j && j.ok === false)) {
      return {
        ok: false,
        status: res.status,
        error: (j && j.error) || 'create_failed',
        message: (j && j.message) || null,
        raw: j || null,
        requestId,
        bodySent: body,
        postsSent: 1,
      };
    }

    this.values = valuesFromView(game, body.values || this.values);
    if (this.store.gameId !== game.id) this._resetStoreForNewGame(game.id);
    this.gameId = game.id;
    this.store.gameId = game.id;
    if (Number.isFinite(Number(game.version))) {
      this._applyGame(game, { source: 'create', localSeq: ++this._reqSeq });
    }

    let bindOut = null;
    if (opts.bind !== false) {
      if (opts.ensurePush !== false) await this._ensurePush(opts);
      try {
        bindOut = await this.bind(game.id, { focus: true, reason: 'after_create_bind', timeoutMs: opts.timeoutMs });
      } catch (err) {
        bindOut = { ok: false, verified: false, bound: false, error: 'bind_failed', message: String((err && err.message) || err) };
      }
    }
    const cur = this.store.game || game;
    return {
      ok: true,
      gameId: game.id,
      requestId,
      bodySent: body,
      game: cur,
      createdGame: game,
      playerCount: body.playerCount,
      bots: body.bots,
      freePlay: true,
      practice: true,
      values: valuesFromView(cur, this.values),
      status: cur && cur.status,
      bind: bindOut,
      boundVerified: Boolean(bindOut && bindOut.verified),
      postsSent: 1,
    };
  }

  async join(gameIdOrOpts = null, maybeOpts = {}) {
    const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? { ...gameIdOrOpts } : { ...(maybeOpts || {}) };
    const gameId = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || opts.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, status: 0, postsSent: 0 };
    if (opts.confirmBuyIn !== undefined && Number(opts.confirmBuyIn) !== 0) {
      return { ok: false, error: 'practice_only_client_guard', message: 'join confirmBuyIn hard-locked to 0 for freePlay', local: true, status: 0, postsSent: 0 };
    }
    if (this.store.gameId !== gameId) this._resetStoreForNewGame(gameId);
    this.gameId = gameId;
    this.store.gameId = gameId;

    const r = await this._runAgAction('join', (view, version) => ({
      body: { version, confirmBuyIn: 0 },
    }), opts);

    if (r.ok && opts.bind !== false) {
      try {
        r.bind = await this.bind(gameId, { focus: true, reason: 'after_join_bind', timeoutMs: opts.timeoutMs });
        r.boundVerified = Boolean(r.bind && r.bind.verified);
      } catch (err) {
        r.bind = { ok: false, verified: false, error: 'bind_failed', message: String((err && err.message) || err) };
        r.boundVerified = false;
      }
    }
    return { ...r, game: this.store.game || r.game };
  }

  async open(gameIdOrOpts = null, maybeOpts = {}) {
    const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? { ...gameIdOrOpts } : { ...(maybeOpts || {}) };
    const gameId = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || opts.gameId || opts.id || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, postsSent: 0 };
    if (this._closed) return { ok: false, error: 'client_closed', local: true, postsSent: 0 };
    if (this.store.gameId !== gameId || !this.store.game) this._resetStoreForNewGame(gameId);
    this.gameId = gameId;
    this.store.gameId = gameId;

    if (opts.connectPush !== false) await this._ensurePush(opts);

    let b = null;
    let bindError = null;
    if (opts.bind !== false) {
      try {
        b = await this.bind(gameId, { focus: opts.focus !== false, reason: opts.reason || 'open_bind', timeoutMs: opts.timeoutMs });
        if (!(b && b.verified) && opts.retryBind === true && !this._closed) {
          b = await this.bind(gameId, { focus: true, reason: 'open_bind_reprobe', forceProbe: true, timeoutMs: opts.timeoutMs });
        }
      } catch (e) {
        bindError = String((e && e.message) || e);
      }
    }

    let g = this.store.game || (b && b.game) || null;
    if (!g || opts.refresh !== false) {
      try {
        g = (await this.getState({
          gameId,
          forceUnbound: opts.unboundRefresh !== undefined ? Boolean(opts.unboundRefresh) : true,
          source: 'open_get',
        })) || g;
      } catch (_) {}
    }
    if (opts.chat === true && !this._closed) {
      try { await this.bindChat(gameId, { timeoutMs: opts.timeoutMs }); } catch (_) {}
    }
    const cur = this.store.game || g;
    return {
      ok: Boolean(cur),
      gameId,
      bound: Boolean(b && b.verified),
      verified: Boolean(b && b.verified),
      boundVerified: Boolean(b && b.verified),
      isBound: this.isBound(gameId),
      bind: b,
      bindError,
      game: cur,
      status: cur && cur.status,
      version: cur && cur.version,
      seat: cur && cur.seat,
      turn: cur && cur.state ? cur.state.turn : (cur && cur.turn),
      legal: this.legalNow(cur),
      map: (cur && cur.map) || null,
      postsSent: 0,
    };
  }

  async show(gameIdOrOpts = null, maybeOpts = {}) {
    const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? { ...gameIdOrOpts } : { ...(maybeOpts || {}) };
    const gameId = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || opts.gameId || opts.id || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, postsSent: 0 };
    const f = await this.fetchAuthoritativeGame(gameId, opts);
    if (opts.apply !== false && f.game) {
      if (this.store.gameId !== gameId || this.gameId !== gameId) this._resetStoreForNewGame(gameId);
      this.gameId = gameId;
      this.store.gameId = gameId;
      this._applyGame(f.game, { source: 'show_unbound', localSeq: ++this._reqSeq });
    }
    return {
      ...f,
      gameId,
      game: f.game,
      status: f.game && f.game.status,
      version: f.game && f.game.version,
      seat: f.game && f.game.seat,
      legal: this.legalNow(f.game),
    };
  }

  async getState(opts = {}) {
    const gameId = opts.gameId || this.gameId;
    if (!gameId) throw new Error('getState requires a gameId (bind/create a game first)');
    if (this._closed) throw new Error('BackgammonClient is closed');
    this.gameId = gameId;
    this.store.gameId = this.store.gameId || gameId;
    const localSeq = ++this._reqSeq;
    const epochAtStart = this.push && typeof this.push.epoch === 'number' ? this.push.epoch : undefined;
    const source = opts.source || (opts.forceUnbound || opts.unbound ? 'getState_unbound' : 'getState');

    if (!opts.forceUnbound && !opts.unbound && this._shouldUseBoundGet() && this.ledger && typeof this.ledger.rebind === 'function') {
      const key = this.gameKey(gameId);
      this._ownedBindingKeys.add(key);
      const path = this.gamePath(gameId);
      const out = opts.focus === false
        ? await this.ledger.bind(key, { path, focus: false, reason: opts.reason || 'get_state' })
        : await this.ledger.rebind({ key, path, focus: true, reason: opts.reason || 'get_state' });
      if (out && out.status !== undefined && out.status !== null) {
        this._handleAuthStatus(out.status);
        if (out.game && out.game.state && !out.discarded) {
          this._applyGame(out.game, { source, epoch: opts.focus === false ? undefined : out.epoch, localSeq });
          return this.store.game || out.game;
        }
        if (out.discarded && out.reason === 'stale_epoch') return this.store.game;
      }
    }

    const path = this.gamePath(gameId);
    const res = await this.transport.get(path, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    const j = typeof res.json === 'function' ? res.json() : null;
    this._handleAuthStatus(res.status, j);
    const view = extractViewFromPayload(j);
    if (res.status !== 200 || !view || (j && j.ok === false)) {
      const err = new Error(`getState failed: HTTP ${res.status} ${(j && j.error) || ''}`.trim());
      err.status = res.status;
      err.code = (j && j.error) || 'http_error';
      throw err;
    }
    this._applyGame(view, { source, epoch: epochAtStart, localSeq });
    return this.store.game || view;
  }

  async fetchAuthoritativeGame(gameId = this.gameId, opts = {}) {
    if (!gameId) throw new Error('fetchAuthoritativeGame requires gameId');
    const res = await this.transport.get(this.gamePath(gameId), { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    const j = typeof res.json === 'function' ? res.json() : null;
    this._handleAuthStatus(res.status, j);
    const view = extractViewFromPayload(j);
    return {
      status: res.status,
      ok: res.status === 200 && Boolean(view) && !(j && j.ok === false),
      game: view,
      xTableLink: (res.headers && (res.headers['x-table-link'] || res.headers['X-Table-Link'])) || null,
      xTableTag: (res.headers && (res.headers['x-table-tag'] || res.headers['X-Table-Tag'])) || null,
      loginCount: this.loginCount,
    };
  }

  legalNow(viewOrFrom = this.store.game, fromArg) {
    let view = viewOrFrom;
    let from = fromArg;
    if (viewOrFrom !== undefined && viewOrFrom !== null
      && (typeof viewOrFrom === 'number' || Array.isArray(viewOrFrom) || typeof viewOrFrom === 'string')) {
      view = this.store.game;
      from = viewOrFrom;
    }
    return legalFromView(view, from);
  }

  legalTargets(from, view = this.store.game) {
    return legalTargetsFromView(view, from);
  }

  async legal(opts = {}) {
    const o = (opts && typeof opts === 'object') ? opts : {};
    if (!o.view && o.refresh) {
      try { await this.getState({ gameId: o.gameId || this.gameId, forceUnbound: Boolean(o.forceUnbound) }); } catch (_) {}
    }
    return legalFromView(o.view || this.store.game, o.from);
  }

  async move(fromOrSpec, toArg, promotionOrOpts, maybeOpts) {
    const parsed = parseMoveArguments(fromOrSpec, toArg, promotionOrOpts, maybeOpts);
    if (!parsed.ok) {
      return { ...parsed, status: 0, postsSent: 0 };
    }
    const callOpts = parsed.opts || {};

    return this._runAgAction('move', (view, version) => {
      let fromIdx = parsed.fromIdx;
      let toIdx = parsed.toIdx;

      if (parsed.firstMode) {
        const flat = legalFromView(view);
        if (!flat.length) {
          return { localReject: { ok: false, error: 'no_legal_moves_available', local: true, source: 'client_legal_guard', status: 0, postsSent: 0 } };
        }
        const picked = typeof callOpts.pick === 'function' ? callOpts.pick(this.legalNow(view), view) : flat[0];
        const pFrom = picked && picked.from !== undefined ? resolveIndexInput(picked.from) : null;
        const pTo = picked && picked.to !== undefined ? resolveIndexInput(picked.to) : null;
        if (pFrom === null || pTo === null) {
          return { localReject: { ok: false, error: 'invalid_pick', local: true, status: 0, postsSent: 0 } };
        }
        fromIdx = pFrom;
        toIdx = pTo;
      }

      if (!callOpts.skipLocalCheck) {
        const targets = legalTargetsFromView(view, fromIdx);
        if (!targets.includes(toIdx)) {
          return {
            localReject: {
              ok: false,
              error: 'illegal_move',
              local: true,
              source: 'client_legal_guard',
              status: 0,
              from: fromIdx,
              to: toIdx,
              legalTargets: targets,
              postsSent: 0,
            },
          };
        }
      }

      const promoNeeded = isPawnPromotion(view, fromIdx, toIdx);
      const promoPiece = parsed.promotion || 'q';
      const body = { version, from: fromIdx, to: toIdx, promotion: promoPiece };
      if (promoNeeded) {
        const vals = valuesFromView(view, callOpts.values || this.values);
        const pv = Number(vals[promoPiece]);
        const pBase = Number(vals.p);
        if (!Number.isFinite(pv) || !Number.isFinite(pBase)) {
          return { localReject: { ok: false, error: 'invalid_promotion_values', local: true, status: 0, postsSent: 0 } };
        }
        body.confirmPromotion = pv - pBase;
      }
      return { body };
    }, callOpts);
  }

  async moveFirst(opts = {}) {
    return this.move('first', { ...(opts || {}), first: true });
  }

  async chatBind(gameId = this.gameId, opts = {}) { return this.bindChat(gameId, opts); }
  async chatSend(text, opts = {}) { return this.sendChat(text, opts); }

  async _runAgAction(action, buildPayload, opts = {}) {
    const callOpts = opts || {};
    const gameId = callOpts.gameId || this.gameId || (callOpts.view && callOpts.view.id) || this.store.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, postsSent: 0 };
    if (this._closed) return { ok: false, error: 'client_closed', local: true, postsSent: 0 };
    this.gameId = gameId;

    const maxStale = callOpts.maxStaleGameAttempts !== undefined ? Math.max(0, Number(callOpts.maxStaleGameAttempts)) : this.maxStaleGameAttempts;
    const maxAnim = callOpts.maxAnimationAttempts !== undefined ? Math.max(0, Number(callOpts.maxAnimationAttempts)) : this.maxAnimationAttempts;
    const maxTotalIterations = 1 + maxStale + maxAnim + 4;

    let staleRetries = 0;
    let animRetries = 0;
    let iterations = 0;
    let postsSent = 0;
    let reGets = 0;
    const conflicts = [];

    let view = null;
    if (callOpts.view) {
      view = callOpts.view;
    } else if (callOpts.refresh !== false || !this.store.game || this.store.game.id !== gameId) {
      try {
        view = await this.getState({ gameId, forceUnbound: Boolean(callOpts.unboundRefresh), source: action + '_pre_get' });
      } catch (err) {
        view = this.store.game;
        if (!view && callOpts.version === undefined) {
          return { ok: false, error: 'initial_state_fetch_failed', message: String((err && err.message) || err), action, postsSent: 0, local: true };
        }
      }
    } else {
      view = this.store.game;
    }
    if (!view && callOpts.version !== undefined) view = { id: gameId, version: callOpts.version, legal: [] };

    while (iterations < maxTotalIterations) {
      iterations += 1;
      if (this._closed) return { ok: false, error: 'client_closed', action, postsSent, attempts: postsSent };

      const useExplicitVersion = iterations === 1 && callOpts.version !== undefined;
      const version = useExplicitVersion ? callOpts.version : view.version;
      const built = buildPayload(view, version, postsSent) || {};

      if (built.localReject) {
        return {
          ...built.localReject,
          action,
          game: this.store.game || view,
          version: this.store.game ? this.store.game.version : view.version,
          storeVersionAtSend: version,
          postsSent,
          attempts: postsSent,
          reGets,
          conflicts,
        };
      }

      const body = built.body;
      const path = this.gamePath(gameId) + '/' + action;
      postsSent += 1;
      this.stats.actionPosts += 1;

      let res;
      try {
        res = await this.transport.post(path, body, { timeoutMs: callOpts.timeoutMs || this.requestTimeoutMs });
      } catch (err) {
        this.stats.ambiguousNetworkRegets += 1;
        let fresh = null;
        try { fresh = await this.getState({ gameId, forceUnbound: true, source: action + '_ambiguous_reget' }); reGets += 1; } catch (_) {}
        return {
          ok: false,
          error: 'network_error_after_post',
          message: String((err && err.message) || err),
          action,
          versionBefore: body.version,
          versionAfter: fresh ? fresh.version : null,
          versionAdvanced: Boolean(fresh && Number(fresh.version) > Number(body.version)),
          reFetched: Boolean(fresh),
          postsSent,
          attempts: postsSent,
          reGets,
          game: this.store.game,
        };
      }

      const j = typeof res.json === 'function' ? res.json() : null;
      this._handleAuthStatus(res.status, j);
      const errCode = j && j.error;
      const viewOut = extractViewFromPayload(j);

      if (res.status === 200 && viewOut && !(j && j.ok === false)) {
        let applyRes = { applied: false };
        if (Number.isFinite(Number(viewOut.version))) {
          applyRes = this._applyGame(viewOut, { source: action + '_post', localSeq: ++this._reqSeq });
        }
        const current = this.store.game || viewOut;
        return {
          ok: true,
          action,
          game: current,
          actionGame: viewOut,
          versionBefore: body.version,
          versionAfter: viewOut.version,
          storeVersion: this.store.version,
          storeAppliedFromPost: Boolean(applyRes && applyRes.applied),
          legal: this.legalNow(current),
          postsSent,
          attempts: postsSent,
          reGets,
          staleGameRetries: staleRetries,
          animationRetries: animRetries,
          conflicts,
        };
      }

      if (errCode === 'animation_in_progress' || errCode === 'ready_timer_active') {
        if (animRetries >= maxAnim) {
          return {
            ok: false, error: errCode, status: res.status, exhausted: true, action,
            attempts: postsSent, postsSent, reGets, animationRetries: animRetries, staleGameRetries: staleRetries,
            version: view.version, game: this.store.game || view, conflicts,
          };
        }
        animRetries += 1;
        conflicts.push({ type: 'animation_in_progress', httpStatus: res.status, version: body.version, attempt: animRetries });
        let delay = Math.min(1500, 180 * animRetries);
        if (j && Number.isFinite(Number(j.retryAfterMs))) delay = Math.min(2000, Math.max(25, Number(j.retryAfterMs)));
        await this._boundedBackoff(delay, animRetries);
        try {
          const fresh = await this.getState({ gameId, forceUnbound: Boolean(callOpts.unboundRefresh), source: action + '_anim_reget' });
          if (fresh) view = fresh;
          reGets += 1;
        } catch (_) { view = this.store.game || view; }
        continue;
      }

      if (errCode === 'stale_game' || errCode === 'game_changed') {
        if (staleRetries >= maxStale) {
          return {
            ok: false, error: errCode, status: res.status, exhausted: true, action,
            attempts: postsSent, postsSent, reGets, staleGameRetries: staleRetries, animationRetries: animRetries,
            version: this.store.version, game: this.store.game || view, conflicts,
          };
        }
        staleRetries += 1;
        this.stats.staleGameConflicts += 1;
        conflicts.push({ type: 'stale_game', httpStatus: res.status, versionSent: body.version, attempt: staleRetries });
        await this._boundedBackoff(Math.min(800, 120 * staleRetries), staleRetries);
        try {
          const fresh = await this.getState({ gameId, forceUnbound: Boolean(callOpts.unboundRefresh), source: action + '_stale_reget' });
          if (fresh) view = fresh;
          reGets += 1;
        } catch (_) {
          view = this.store.game || view;
          if (!callOpts.view && staleRetries >= maxStale) break;
          continue;
        }
        continue;
      }

      return {
        ok: false,
        status: res.status,
        error: errCode || ('http_' + res.status),
        message: (j && j.message) || null,
        raw: j,
        action,
        versionBefore: body.version,
        version: this.store.version,
        postsSent,
        attempts: postsSent,
        reGets,
        staleGameRetries: staleRetries,
        animationRetries: animRetries,
        game: this.store.game,
        conflicts,
      };
    }

    return {
      ok: false,
      error: 'action_attempt_cap_reached',
      action,
      attempts: postsSent,
      postsSent,
      reGets,
      iterations,
      maxTotalIterations,
      version: this.store.version,
      game: this.store.game,
      conflicts,
    };
  }
}

module.exports = {
  ChessMultiClient,
  STAGING_ORIGIN,
  CHESS_MULTI_PATH,
  CHESS_MULTI_LOBBY_BIND_KEY,
  LOBBY_BIND_KEY,
  HINT_EVENT,
  CHAT_HINT_EVENT,
  MAX_CHAT_LEN,
  REQUEST_ID_RE,
  BOARD_SIZE,
  BOARD_CELLS,
  PROMOTION_LOCAL_Y_MAX,
  PROMOTION_PIECES,
  DEFAULT_VALUES,
  VALID_PLAYER_COUNTS,
  makeChessMultiRequestId,
  buildChessMultiCreateBody,
  buildCreateBody: buildChessMultiCreateBody,
  indexToCoord,
  coordToIndex,
  localCoord,
  rotate,
  indexToSquare,
  squareToIndex,
  isPromotionCoord,
  isPawnPromotion,
  legalFromView,
  legalTargetsFromView,
  valuesFromView,
  extractViewFromPayload,
  parseMoveArguments,
};
