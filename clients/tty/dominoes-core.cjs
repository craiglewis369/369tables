'use strict';

const crypto = require('crypto');
const { AggravationClient, STAGING_ORIGIN } = require('./aggravation-core.cjs');

const DOMINOES_PATH = '/api/369tables/dominoes';
const DOMINOES_LOBBY_BIND_KEY = 'dominoes:';
const LOBBY_BIND_KEY = DOMINOES_LOBBY_BIND_KEY;
const HINT_EVENT = 'gameHint5c';
const CHAT_HINT_EVENT = 'chatHint5';
const MAX_CHAT_LEN = 120;
const REQUEST_ID_RE = /^[a-zA-Z0-9_-]{16,100}$/;
const MODES = ['draw', 'chickenfoot', 'mexican'];
const VALID_TURN_LIMITS = [0, 15, 30, 60, 120];

function makeDominoesRequestId() {
  return 'ttydom_' + crypto.randomBytes(12).toString('hex');
}

function sleep(ms) {
  return new Promise(resolve => {
    const t = setTimeout(resolve, Math.max(0, ms));
    if (t && typeof t.unref === 'function') t.unref();
  });
}

function normalizeCreateOpts(modeOrOpts, maybeBots) {
  if (typeof modeOrOpts === 'string') {
    const o = { mode: modeOrOpts };
    if (maybeBots !== undefined && maybeBots !== null && typeof maybeBots !== 'object') o.bots = Number(maybeBots);
    else if (maybeBots && typeof maybeBots === 'object') Object.assign(o, maybeBots);
    return o;
  }
  return { ...(modeOrOpts || {}) };
}

function buildDominoesCreateBody(opts = {}, defaultRequestId = makeDominoesRequestId()) {
  const requestId = String(opts.requestId || defaultRequestId);
  if (!REQUEST_ID_RE.test(requestId)) {
    return { ok: false, error: 'invalid_request_id', message: 'requestId must match ^[a-zA-Z0-9_-]{16,100}$', local: true };
  }
  if (opts.practice === false) {
    return { ok: false, error: 'practice_only_client_guard', message: 'DominoesClient is practice-only (practice:true, confirmBuyIn:0)', local: true };
  }
  const mode = opts.mode !== undefined && opts.mode !== null ? String(opts.mode) : 'draw';
  if (!MODES.includes(mode)) {
    return { ok: false, error: 'invalid_mode', message: `mode must be one of ${MODES.join('|')}`, local: true };
  }
  const bots = opts.bots !== undefined ? Number(opts.bots) : 1;
  const capacity = opts.capacity !== undefined ? Number(opts.capacity) : Math.max(2, (Number.isFinite(bots) ? bots : 1) + 1);
  if (!Number.isInteger(capacity) || capacity < 2 || capacity > 4) {
    return { ok: false, error: 'invalid_capacity', message: 'capacity must be an integer 2-4', local: true };
  }
  if (!Number.isInteger(bots) || bots < 0 || bots >= capacity) {
    return { ok: false, error: 'invalid_bots', message: `bots must be integer 0..${capacity - 1}`, local: true };
  }
  const body = { requestId, mode, capacity, bots, practice: true, confirmBuyIn: 0 };
  if (mode === 'chickenfoot') {
    const rounds = opts.rounds !== undefined ? Number(opts.rounds) : 10;
    if (rounds !== 1 && rounds !== 10) {
      return { ok: false, error: 'invalid_round_count', message: 'chickenfoot rounds must be 1 or 10', local: true };
    }
    body.rounds = rounds;
  }
  if (opts.turnLimit !== undefined && opts.turnLimit !== null) {
    const tl = Number(opts.turnLimit);
    if (!VALID_TURN_LIMITS.includes(tl)) {
      return { ok: false, error: 'invalid_turn_limit', message: 'turnLimit must be 0, 15, 30, 60 or 120', local: true };
    }
    body.turnLimit = tl;
  }
  return { ok: true, body, requestId };
}

function normalizeTile(tile) {
  if (Array.isArray(tile) && tile.length >= 2) return [Number(tile[0]), Number(tile[1])];
  if (tile && typeof tile === 'object' && Array.isArray(tile.tile)) return normalizeTile(tile.tile);
  return null;
}

function legalFromView(view) {
  if (!view || typeof view !== 'object') return [];
  if (Array.isArray(view.legal)) return view.legal;
  return [];
}

function legalForIndex(legal, index) {
  const idx = Number(index);
  return (legal || []).filter(m => m && Number(m.index) === idx);
}

function chainEndsOf(chainOrView) {
  const chain = Array.isArray(chainOrView) ? chainOrView
    : (chainOrView && Array.isArray(chainOrView.chain) ? chainOrView.chain : []);
  const first = chain.length ? normalizeTile(chain[0]) : null;
  const last = chain.length ? normalizeTile(chain[chain.length - 1]) : null;
  return {
    left: first ? first[0] : null,
    right: last ? last[1] : null,
    empty: chain.length === 0,
  };
}

function playableHandIndices(viewOrLegal) {
  const legal = Array.isArray(viewOrLegal) ? viewOrLegal : legalFromView(viewOrLegal);
  return new Set(legal.map(m => Number(m && m.index)).filter(Number.isInteger));
}

function trackConsecutivePasses(prevGame, nextGame, prevObserved = 0) {
  if (!nextGame || typeof nextGame !== 'object') return prevObserved || 0;
  if (typeof nextGame.passes === 'number') return nextGame.passes;
  if (!prevGame || prevGame.id !== nextGame.id) return 0;
  const prevChainLen = Array.isArray(prevGame.chain) ? prevGame.chain.length : 0;
  const nextChainLen = Array.isArray(nextGame.chain) ? nextGame.chain.length : 0;
  const chainChanged = prevChainLen !== nextChainLen || (prevGame.mode === 'chickenfoot' && (prevGame.nodes?.length || 0) !== (nextGame.nodes?.length || 0));
  const poolChanged = Number(prevGame.pool || 0) !== Number(nextGame.pool || 0);
  const turnChanged = prevGame.turn !== nextGame.turn;
  if (!chainChanged && !poolChanged && turnChanged) return (prevObserved || 0) + 1;
  if (!chainChanged && !poolChanged && !turnChanged) return prevObserved || 0;
  return 0;
}

function canDrawView(view) {
  if (!view || view.status !== 'active' || view.roundOver) return false;
  if (legalFromView(view).length > 0) return false;
  return Number(view.pool || 0) > 0;
}

function canPassView(view) {
  if (!view || view.status !== 'active' || view.roundOver) return false;
  if (legalFromView(view).length > 0) return false;
  return Number(view.pool || 0) === 0;
}

class DominoesClient extends AggravationClient {
  constructor(opts = {}) {
    super({ ...opts, hintEvent: HINT_EVENT });
    this.hintEvent = HINT_EVENT;
    this.chatHintEvent = CHAT_HINT_EVENT;
    this.maxAnimationAttempts = opts.maxAnimationAttempts !== undefined ? Number(opts.maxAnimationAttempts) : 30;
    this.mode = opts.mode || 'draw';
  }

  gamePath(gameId = this.gameId) {
    if (!gameId || typeof gameId !== 'string') throw new Error('gameId required');
    return DOMINOES_PATH + '/' + gameId;
  }

  gameKey(gameId = this.gameId) {
    return 'dominoes:' + gameId;
  }

  async _ensurePush(opts = {}) {
    if (opts.ensurePush === false) return null;
    if (this.push && !['open', 'ready'].includes(this.push.state)) {
      try { return await this.connectPush({ waitReady: true, timeoutMs: opts.pushTimeoutMs || 8000 }); } catch (_) { return null; }
    }
    return null;
  }

  async list(opts = {}) {
    const wantBind = opts.bind !== false;
    if (wantBind && this.ledger) {
      if (opts.ensurePush !== false) await this._ensurePush(opts);
      this._ownedBindingKeys.add(DOMINOES_LOBBY_BIND_KEY);
      const out = await this.ledger.bind(DOMINOES_LOBBY_BIND_KEY, {
        path: DOMINOES_PATH,
        focus: opts.focus !== false,
        reason: opts.reason || 'dominoes_lobby_list',
        timeoutMs: opts.timeoutMs,
      });
      const envelope = (out && out.game && Array.isArray(out.game.games)) ? out.game
        : (out && out.raw && Array.isArray(out.raw.games)) ? out.raw
        : (out && Array.isArray(out.games)) ? out : null;
      if (envelope) {
        return {
          ok: true,
          status: out.status || 200,
          games: envelope.games || [],
          bank: envelope.bank !== undefined ? envelope.bank : null,
          raw: envelope,
          bind: out,
          boundVerified: Boolean(out && out.verified),
          isBoundLobby: Boolean(out && out.verified),
          boundKey: DOMINOES_LOBBY_BIND_KEY,
          viaUnboundRead: false,
        };
      }

      const res = await this.transport.get(DOMINOES_PATH, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
      this._handleAuthStatus(res.status);
      const j = typeof res.json === 'function' ? res.json() : null;
      return {
        ok: res.status === 200 && Boolean(j && j.ok),
        status: res.status,
        games: (j && j.games) || [],
        bank: j && j.bank !== undefined ? j.bank : null,
        raw: j,
        bind: out,
        boundVerified: Boolean(out && out.verified),
        isBoundLobby: Boolean(out && out.verified),
        boundKey: DOMINOES_LOBBY_BIND_KEY,
        viaUnboundRead: true,
      };
    }
    const res = await this.transport.get(DOMINOES_PATH, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    return {
      ok: res.status === 200 && Boolean(j && j.ok),
      status: res.status,
      games: (j && j.games) || [],
      bank: j && j.bank !== undefined ? j.bank : null,
      raw: j,
      boundVerified: false,
      boundKey: null,
    };
  }

  async create(opts = {}) {
    return this._createDom({ ...opts }, 'create');
  }

  async createPractice(modeOrOpts = {}, maybeBots) {
    const o = normalizeCreateOpts(modeOrOpts, maybeBots);
    if (o.bots === undefined) o.bots = 1;
    return this._createDom({ ...o, practice: true }, 'createPractice');
  }

  async createPracticeVsBot(opts = {}) {
    const bots = opts.bots !== undefined ? Number(opts.bots) : 1;
    return this._createDom({
      ...opts,
      practice: true,
      bots,
      capacity: opts.capacity !== undefined ? opts.capacity : Math.max(2, bots + 1),
    }, 'createPracticeVsBot');
  }

  async createPracticeH2HWithBots(opts = {}) {
    const bots = opts.bots !== undefined ? Number(opts.bots) : 1;
    const capacity = opts.capacity !== undefined ? Number(opts.capacity) : Math.max(2, bots + 1);
    const created = await this.createPractice({ ...opts, bots: 0, capacity, bind: opts.bind, autoStart: false });
    if (!created.ok) return created;
    const fillResult = bots > 0 || opts.fillBots ? await this.fillBots({ gameId: created.gameId }) : null;
    return { ...created, fillResult, addBotsLast: fillResult, botsRequested: bots, game: this.store.game || created.game };
  }

  async _createDom(opts, callerLabel) {
    if (this._closed) return { ok: false, error: 'client_closed', local: true, status: 0, postsSent: 0 };
    const built = buildDominoesCreateBody(opts, makeDominoesRequestId());
    if (!built.ok) return { ...built, status: 0, postsSent: 0, callerLabel };
    const { body, requestId } = built;
    this.mode = body.mode;
    let res;
    try {
      res = await this.transport.post(DOMINOES_PATH, body, { timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    } catch (err) {
      return { ok: false, error: 'network_error_on_create', message: String((err && err.message) || err), requestId, retryableWithSameRequestId: true, postsSent: 1 };
    }
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;

    if (res.status !== 200 || !j || !j.game) {
      return { ok: false, status: res.status, error: (j && j.error) || 'create_failed', message: (j && j.message) || null, raw: j || null, requestId, bodySent: body, postsSent: 1 };
    }
    const game = j.game;
    if (this.store.gameId !== game.id) this._resetStoreForNewGame(game.id);
    this.gameId = game.id;
    this.store.gameId = game.id;
    this._applyGame(game, { source: 'create', localSeq: ++this._reqSeq });

    let bindOut = null;
    if (opts.bind !== false) {
      if (opts.ensurePush !== false) await this._ensurePush(opts);
      bindOut = await this.bind(game.id, { focus: true, reason: 'after_create_bind', timeoutMs: opts.timeoutMs });
    }

    let setupResult = null;
    const cur = this.store.game || game;
    const wantAutoStart = opts.autoStart !== undefined
      ? Boolean(opts.autoStart)
      : (Number(body.bots) > 0 || opts.fillBots === true);
    if (wantAutoStart && cur && cur.status === 'waiting' && cur.practice !== false) {
      if (Array.isArray(cur.players) && cur.players.length < cur.capacity) {
        setupResult = await this.fillBots({ gameId: game.id });
      }
    }

    return {
      ok: true,
      gameId: game.id,
      requestId,
      bodySent: body,
      game: this.store.game,
      createdGame: game,
      mode: body.mode,
      practice: game.practice,
      status: this.store.game ? this.store.game.status : game.status,
      bind: bindOut,
      boundVerified: Boolean(bindOut && bindOut.verified),
      setupResult,
      startResult: setupResult,
      postsSent: 1,
    };
  }

  async ensureActive(opts = {}) {
    const gameId = opts.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true };
    let g = this.store.game;
    try { g = await this.getState({ gameId, forceUnbound: true, source: 'ensure_active_get' }) || g; } catch (_) {}
    let fillResult = null;
    if (g && g.status === 'waiting' && g.practice !== false) {
      fillResult = await this.fillBots({ ...opts, gameId });
      g = fillResult.game || this.store.game || g;
    }
    return { ok: Boolean(g && g.status === 'active'), status: g && g.status, fillResult, game: g };
  }

  async fillBots(opts = {}) {
    return this._runDomAction('fill-bots', (view, version) => ({ body: { version } }), opts);
  }

  async addBot(opts = {}) {
    const o = typeof opts === 'string' ? { gameId: opts } : { ...(opts || {}) };
    return this.fillBots(o);
  }

  async join(gameIdOrOpts = null, maybeOpts = {}) {
    const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? { ...gameIdOrOpts } : { ...(maybeOpts || {}) };
    const gameId = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || opts.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, status: 0, postsSent: 0 };
    if (this.store.gameId !== gameId) this._resetStoreForNewGame(gameId);
    this.gameId = gameId;
    this.store.gameId = gameId;
    const r = await this._runDomAction('join', (view, version) => ({
      body: { version, confirmBuyIn: opts.confirmBuyIn !== undefined ? Number(opts.confirmBuyIn) : Number((view && view.buyIn) || 0) },
    }), opts);
    if (r.ok && opts.bind !== false) {
      try { r.bind = await this.bind(gameId, { focus: true, reason: 'after_join_bind' }); r.boundVerified = Boolean(r.bind && r.bind.verified); } catch (_) {}
    }
    return { ...r, game: this.store.game || r.game };
  }

  async open(gameIdOrOpts = null, maybeOpts = {}) {
    const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? { ...gameIdOrOpts } : { ...(maybeOpts || {}) };
    const gameId = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || opts.gameId || opts.id || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true };
    if (this.store.gameId !== gameId || !this.store.game) this._resetStoreForNewGame(gameId);
    this.gameId = gameId;
    this.store.gameId = gameId;
    if (opts.connectPush !== false) await this._ensurePush(opts);
    let b;
    try {
      b = await this.bind(gameId, { focus: opts.focus !== false, reason: opts.reason || 'open_bind', timeoutMs: opts.timeoutMs });
    } catch (e) {
      return { ok: false, error: 'bind_failed', message: String((e && e.message) || e), gameId };
    }
    if (!(b && b.verified) && opts.retryBind !== false && !this._closed) {
      try { b = await this.bind(gameId, { focus: true, reason: 'open_bind_reprobe', forceProbe: true, timeoutMs: opts.timeoutMs }); } catch (_) {}
    }
    let g = this.store.game || (b && b.game) || null;
    if (!g || opts.refresh !== false) {
      try { g = (await this.getState({ gameId, forceUnbound: Boolean(opts.unboundRefresh), source: 'open_get' })) || g; } catch (_) {}
    }
    if (opts.chat !== false && !this._closed) {
      try { await this.bindChat(gameId, { timeoutMs: opts.timeoutMs }); } catch (_) {}
    }
    return {
      ok: Boolean(g || (b && b.game)),
      gameId,
      bound: Boolean(b && b.verified),
      verified: Boolean(b && b.verified),
      boundVerified: Boolean(b && b.verified),
      isBound: this.isBound(gameId),
      bind: b,
      game: this.store.game || g,
      status: (this.store.game || g) && (this.store.game || g).status,
      version: (this.store.game || g) && (this.store.game || g).version,
    };
  }

  async fetchAuthoritativeGame(gameId = this.gameId, opts = {}) {
    if (!gameId) throw new Error('fetchAuthoritativeGame requires gameId');
    const res = await this.transport.get(this.gamePath(gameId), { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    return {
      status: res.status,
      ok: res.status === 200 && Boolean(j && j.game),
      game: (j && j.game) || null,
      xTableLink: (res.headers && (res.headers['x-table-link'] || res.headers['X-Table-Link'])) || null,
      xTableTag: (res.headers && (res.headers['x-table-tag'] || res.headers['X-Table-Tag'])) || null,
      loginCount: this.loginCount,
    };
  }

  async show(gameIdOrOpts = null, maybeOpts = {}) {
    const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? { ...gameIdOrOpts } : { ...(maybeOpts || {}) };
    const gameId = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || opts.gameId || opts.id || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true };
    const f = await this.fetchAuthoritativeGame(gameId, opts);
    if (opts.apply === true && f.game) {
      if (this.store.gameId !== gameId) this._resetStoreForNewGame(gameId);
      this.gameId = gameId;
      this.store.gameId = gameId;
      this._applyGame(f.game, { source: 'show_unbound', localSeq: ++this._reqSeq });
    }
    const g = f.game;
    return {
      ...f,
      gameId,
      game: g,
      mode: (g && g.mode) || 'draw',
      status: g && g.status,
      version: g && g.version,
      turn: g && g.turn,
      seat: g && g.seat,
      legal: legalFromView(g),
      hand: (g && Array.isArray(g.hand)) ? g.hand : [],
      chain: (g && Array.isArray(g.chain)) ? g.chain : [],
      pool: g ? g.pool : null,
      counts: (g && Array.isArray(g.counts)) ? g.counts : [],
    };
  }

  async legal(opts = {}) {
    if (opts && opts.view) return legalFromView(opts.view);
    if (opts && opts.refresh) {
      try { await this.getState({ gameId: opts.gameId || this.gameId }); } catch (_) {}
    }
    return legalFromView(this.store.game);
  }

  legalNow(view = this.store.game) {
    return legalFromView(view);
  }

  async play(indexOrSpec = null, endOrOpts, maybeOpts) {
    let index = null;
    let end;
    let opts = {};

    if (indexOrSpec && typeof indexOrSpec === 'object' && !Array.isArray(indexOrSpec)) {
      opts = { ...(endOrOpts && typeof endOrOpts === 'object' ? endOrOpts : {}) };
      const rawIdx = indexOrSpec.index !== undefined ? indexOrSpec.index : indexOrSpec.handIndex;
      index = rawIdx !== undefined && rawIdx !== null ? Number(rawIdx) : null;
      if (indexOrSpec.end !== undefined && indexOrSpec.end !== null) end = indexOrSpec.end;
      else if (typeof endOrOpts === 'string') end = endOrOpts;
    } else if (typeof indexOrSpec === 'number' || (typeof indexOrSpec === 'string' && indexOrSpec !== 'first' && indexOrSpec.trim() !== '' && /^-?\d+$/.test(indexOrSpec.trim()))) {
      index = Number(indexOrSpec);
      if (typeof endOrOpts === 'string') {
        end = endOrOpts;
        opts = { ...(maybeOpts || {}) };
      } else {
        opts = { ...(endOrOpts && typeof endOrOpts === 'object' ? endOrOpts : {}) };
      }
    } else {

      opts = { ...(endOrOpts && typeof endOrOpts === 'object' ? endOrOpts : (maybeOpts || {})) };
      if (typeof endOrOpts === 'string' && endOrOpts !== 'first') end = endOrOpts;
      index = null;
    }

    return this._runDomAction('play', (view, version) => {
      const legal = legalFromView(view);
      if (!opts.force && view && view.roundOver) {
        return { localReject: { ok: false, error: 'round_over', local: true, status: 0, postsSent: 0 } };
      }
      let chosen = null;

      if (index === null) {
        if (typeof opts.pick === 'function') {
          const picked = opts.pick(legal, view);
          if (picked && typeof picked === 'object') {
            if (opts.skipLocalCheck) {
              return { body: { version, index: Number(picked.index), end: picked.end } };
            }
            chosen = legal.find(m => Number(m.index) === Number(picked.index) && m.end === picked.end) || null;
          } else if (picked !== undefined && picked !== null) {
            chosen = legal.find(m => Number(m.index) === Number(picked)) || null;
          }
        }
        if (!chosen && end !== undefined) chosen = legal.find(m => m.end === end) || null;
        if (!chosen && opts.first !== false && legal.length) chosen = legal[0];
        if (!chosen) {
          if (opts.skipLocalCheck && index !== null && end !== undefined) {
            return { body: { version, index, end } };
          }
          return { localReject: { ok: false, error: 'no_legal_moves_available', local: true, status: 0, postsSent: 0, legal } };
        }
      } else {
        if (!Number.isInteger(index) || index < 0) {
          return { localReject: { ok: false, error: 'invalid_index', index, local: true, status: 0, postsSent: 0 } };
        }
        if (opts.skipLocalCheck) {
          if (end === undefined || end === null) {
            return { localReject: { ok: false, error: 'end_required', index, local: true, status: 0, postsSent: 0 } };
          }
          return { body: { version, index, end } };
        }
        const forIndex = legalForIndex(legal, index);
        if (end !== undefined && end !== null) {
          chosen = forIndex.find(m => String(m.end) === String(end)) || null;
        } else {
          chosen = forIndex[0] || null;
        }
        if (!chosen) {
          return { localReject: { ok: false, error: 'illegal_move', local: true, source: 'client_legal_guard', status: 0, postsSent: 0, index, end: end === undefined ? null : end, legal } };
        }
      }

      return { body: { version, index: Number(chosen.index), end: chosen.end } };
    }, opts);
  }

  async moveFirst(opts = {}) {
    return this.play(null, { ...(opts || {}), first: true });
  }

  async draw(opts = {}) {
    if (typeof opts === 'string') opts = { gameId: opts };
    return this._runDomAction('draw', (view, version) => {
      if (!opts.force) {
        if (!view || view.status !== 'active') return { localReject: { ok: false, error: 'not_active', statusValue: view && view.status, local: true, status: 0, postsSent: 0 } };
        if (view.roundOver) return { localReject: { ok: false, error: 'round_over', local: true, status: 0, postsSent: 0 } };
        if (Number(view.seat) >= 0 && view.turn !== view.seat) return { localReject: { ok: false, error: 'not_your_turn', turn: view.turn, seat: view.seat, local: true, status: 0, postsSent: 0 } };
        const legal = legalFromView(view);
        if (legal.length > 0) return { localReject: { ok: false, error: 'legal_moves_exist', legalCount: legal.length, local: true, status: 0, postsSent: 0 } };
        if (Number(view.pool || 0) <= 0) return { localReject: { ok: false, error: 'pool_empty', local: true, status: 0, postsSent: 0 } };
      }
      return { body: { version } };
    }, opts);
  }

  async pass(opts = {}) {
    if (typeof opts === 'string') opts = { gameId: opts };
    return this._runDomAction('pass', (view, version) => {
      if (!opts.force) {
        if (!view || view.status !== 'active') return { localReject: { ok: false, error: 'not_active', statusValue: view && view.status, local: true, status: 0, postsSent: 0 } };
        if (view.roundOver) return { localReject: { ok: false, error: 'round_over', local: true, status: 0, postsSent: 0 } };
        if (Number(view.seat) >= 0 && view.turn !== view.seat) return { localReject: { ok: false, error: 'not_your_turn', turn: view.turn, seat: view.seat, local: true, status: 0, postsSent: 0 } };
        const legal = legalFromView(view);
        if (legal.length > 0) return { localReject: { ok: false, error: 'legal_moves_exist', legalCount: legal.length, local: true, status: 0, postsSent: 0 } };
        if (Number(view.pool || 0) > 0) return { localReject: { ok: false, error: 'pool_not_empty', pool: view.pool, local: true, status: 0, postsSent: 0 } };
      }
      return { body: { version } };
    }, opts);
  }

  async resign(opts = {}) {
    if (typeof opts === 'string') opts = { gameId: opts };
    const r = await this._runDomAction('resign', (view, version) => ({ body: { version } }), opts);
    return { ...r, game: this.store.game || r.game };
  }

  async cancel(opts = {}) {
    if (typeof opts === 'string') opts = { gameId: opts };
    const r = await this._runDomAction('cancel', (view, version) => ({ body: { version } }), opts);
    return { ...r, game: this.store.game || r.game };
  }

  async cleanupGame(opts = {}) {
    const gameId = opts.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true };
    let g = this.store.gameId === gameId ? this.store.game : null;
    try { g = (await this.getState({ gameId, forceUnbound: true, source: 'cleanup_pre_get' })) || g; } catch (_) {
      try { const f = await this.fetchAuthoritativeGame(gameId); g = f.game || g; } catch (_) {}
    }
    if (!g) return { ok: false, error: 'no_game' };
    if (g.status === 'finished') {
      return { ok: true, alreadyFinished: true, status: 'finished', game: g };
    }
    let r = g.status === 'waiting' ? await this.cancel({ ...opts, gameId }) : await this.resign({ ...opts, gameId });
    if (!r.ok && r.error === 'cannot_cancel') {
      try { await this.getState({ gameId, forceUnbound: true }); } catch (_) {}
      r = await this.resign({ ...opts, gameId });
    } else if (!r.ok && (r.error === 'not_active' || r.status === 409)) {
      try {
        const cur = await this.getState({ gameId, forceUnbound: true });
        if (cur && cur.status === 'waiting') r = await this.cancel({ ...opts, gameId });
      } catch (_) {}
    }
    let finalGame = r.game || this.store.game || g;
    try {
      const f = await this.fetchAuthoritativeGame(gameId);
      if (f.game) finalGame = f.game;
    } catch (_) {}
    return {
      ok: Boolean(r.ok && finalGame && finalGame.status === 'finished'),
      actionTaken: r.action || r.error,
      status: finalGame && finalGame.status,
      game: finalGame,
      raw: r,
    };
  }

  async _runDomAction(action, buildPayload, opts = {}) {
    const gameId = opts.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, postsSent: 0 };
    if (this._closed) return { ok: false, error: 'client_closed', local: true, postsSent: 0 };
    if (this.store.gameId !== gameId) this._resetStoreForNewGame(gameId);
    this.gameId = gameId;
    this.store.gameId = gameId;

    const maxStale = opts.maxStaleGameAttempts !== undefined ? Math.max(0, Number(opts.maxStaleGameAttempts)) : this.maxStaleGameAttempts;
    const maxAnim = opts.maxAnimationAttempts !== undefined ? Math.max(0, Number(opts.maxAnimationAttempts)) : this.maxAnimationAttempts;
    const maxTotalIterations = 1 + maxStale + maxAnim + 4;

    let staleRetries = 0, animRetries = 0, iterations = 0, postsSent = 0, reGets = 0;
    const conflicts = [];

    let view = null;
    if (opts.refresh !== false || !this.store.game || this.store.game.id !== gameId) {
      try {
        view = await this.getState({ gameId, forceUnbound: Boolean(opts.unboundRefresh), source: action + '_pre_get' });
      } catch (err) {
        view = this.store.game;
        if (!view) return { ok: false, error: 'initial_state_fetch_failed', message: String((err && err.message) || err), action, postsSent: 0, local: true };
      }
    } else {
      view = this.store.game;
    }

    while (iterations < maxTotalIterations) {
      iterations += 1;
      if (this._closed) return { ok: false, error: 'client_closed', action, postsSent, attempts: postsSent };

      const useExplicitVersion = iterations === 1 && opts.version !== undefined;
      const version = useExplicitVersion ? opts.version : view.version;
      const built = buildPayload(view, version, postsSent);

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
        res = await this.transport.post(path, body, { timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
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

      this._handleAuthStatus(res.status);
      const j = typeof res.json === 'function' ? res.json() : null;
      const errCode = j && j.error;

      if (res.status === 200 && j && j.game) {
        const applyRes = this._applyGame(j.game, { source: action + '_post', localSeq: ++this._reqSeq });
        const current = this.store.game || j.game;
        return {
          ok: true,
          action,
          game: current,
          actionGame: j.game,
          versionBefore: body.version,
          versionAfter: j.game.version,
          storeVersion: this.store.version,
          storeAppliedFromPost: applyRes.applied,
          legal: legalFromView(current),
          lastMove: j.game.lastMove || null,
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
          return { ok: false, error: errCode, status: res.status, exhausted: true, action, attempts: postsSent, postsSent, reGets, animationRetries: animRetries, version: view.version, game: this.store.game, conflicts };
        }
        animRetries += 1;
        conflicts.push({ type: 'animation_in_progress', httpStatus: res.status, version: body.version, attempt: animRetries });
        let delay = Math.min(1600, 250 * animRetries);
        if (j && Number.isFinite(Number(j.retryAfterMs))) delay = Math.min(2000, Math.max(50, Number(j.retryAfterMs)));
        else if (j && Number.isFinite(Number(j.until))) delay = Math.min(2000, Math.max(50, Number(j.until) - Date.now() + 40));
        await sleep(delay);
        try {
          const fresh = await this.getState({ gameId, forceUnbound: Boolean(opts.unboundRefresh), source: action + '_anim_reget' });
          if (fresh) view = fresh;
          reGets += 1;
        } catch (_) { view = this.store.game || view; }
        continue;
      }

      if (errCode === 'stale_game' || errCode === 'game_changed') {
        if (staleRetries >= maxStale) {
          return { ok: false, error: errCode, status: res.status, exhausted: true, action, attempts: postsSent, postsSent, reGets, staleGameRetries: staleRetries, animationRetries: animRetries, version: this.store.version, game: this.store.game, conflicts };
        }
        staleRetries += 1;
        this.stats.staleGameConflicts += 1;
        conflicts.push({ type: 'stale_game', httpStatus: res.status, versionSent: body.version, attempt: staleRetries });
        await sleep(Math.min(800, 120 * staleRetries));
        try {
          const fresh = await this.getState({ gameId, forceUnbound: Boolean(opts.unboundRefresh), source: action + '_stale_reget' });
          if (fresh) view = fresh;
          reGets += 1;
        } catch (_) {
          if (staleRetries >= maxStale) break;
          continue;
        }
        continue;
      }

      return {
        ok: false,
        status: res.status,
        error: errCode || ('http_' + res.status),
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

  async chatBind(gameId = this.gameId, opts = {}) { return this.bindChat(gameId, opts); }
  async chatSend(text, opts = {}) { return this.sendChat(text, opts); }
}

module.exports = {
  DominoesClient,
  STAGING_ORIGIN,
  DOMINOES_PATH,
  DOMINOES_LOBBY_BIND_KEY,
  LOBBY_BIND_KEY,
  HINT_EVENT,
  CHAT_HINT_EVENT,
  MAX_CHAT_LEN,
  REQUEST_ID_RE,
  MODES,
  VALID_TURN_LIMITS,
  makeDominoesRequestId,
  buildDominoesCreateBody,
  normalizeTile,
  legalFromView,
  legalMovesOfDom: legalFromView,
  legalForIndex,
  chainEndsOf,
  playableHandIndices,
  trackConsecutivePasses,
  canDrawView,
  canPassView,
};
