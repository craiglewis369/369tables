'use strict';

const crypto = require('crypto');
const { BackgammonClient, STAGING_ORIGIN } = require('./backgammon-core.cjs');

const AGGRAVATION_PATH = '/api/369tables/aggravation';
const LOBBY_BIND_KEY = 'aggravation:';
const HINT_EVENT = 'gameHint5c';
const CHAT_HINT_EVENT = 'chatHint5';
const MAX_CHAT_LEN = 120;
const REQUEST_ID_RE = /^[a-zA-Z0-9_-]{16,100}$/;

function makeAggravationRequestId() {
  return 'ttyag_' + crypto.randomBytes(12).toString('hex');
}

function sleep(ms) {
  return new Promise(resolve => { const t = setTimeout(resolve, Math.max(0, ms)); t.unref?.(); });
}

function unwrapState(game) {
  if (!game || typeof game !== 'object') return null;
  return (game.state && typeof game.state === 'object') ? game.state : game;
}

function legalMovesOf(game) {
  if (!game || typeof game !== 'object') return [];
  if (Array.isArray(game.legal)) return game.legal;
  if (game.state && Array.isArray(game.state.legal)) return game.state.legal;
  return [];
}

function starsOf(s) {
  if (Array.isArray(s.stars) && s.stars.length) return s.stars.slice();
  if (s.boardLayout === 'folk-art') return [6, 18, 30, 42];
  if (s.segments === 2) return [5, 7, 19, 21];
  return Array.from({ length: s.segments || 0 }, (_, q) => q * (s.step || 14) + 7);
}

function buildAggravationCreateBody(opts = {}, defaultRequestId = makeAggravationRequestId()) {
  const requestId = String(opts.requestId || defaultRequestId);
  if (!REQUEST_ID_RE.test(requestId)) {
    return { ok: false, error: 'invalid_request_id', message: 'requestId must match ^[a-zA-Z0-9_-]{16,100}$', local: true };
  }
  const practice = opts.practice !== false;
  const capacity = opts.capacity !== undefined ? Number(opts.capacity) : (opts.bots ? Math.min(6, Math.max(2, Number(opts.bots) + 1)) : 4);
  if (!Number.isInteger(capacity) || capacity < 2 || capacity > 6) {
    return { ok: false, error: 'invalid_capacity', message: 'capacity must be an integer 2-6', local: true };
  }
  const bots = opts.bots !== undefined ? Number(opts.bots) : 0;
  if (!Number.isInteger(bots) || bots < 0 || bots >= capacity) {
    return { ok: false, error: 'invalid_bots', message: `bots must be integer 0..${capacity - 1}`, local: true };
  }
  const boardLayout = opts.boardLayout || 'classic';
  if (boardLayout !== 'classic' && boardLayout !== 'folk-art') {
    return { ok: false, error: 'invalid_board_layout', local: true };
  }
  if (boardLayout === 'folk-art' && (capacity < 2 || capacity > 4)) {
    return { ok: false, error: 'folk_art_requires_two_to_four_players', local: true };
  }
  const partners = Boolean(opts.partners);
  const body = {
    requestId,
    capacity,
    partners,
    ...(partners && opts.team !== undefined ? { team: Number(opts.team) } : {}),
    bots,
    boardLayout,
    practice,
    homeValue: practice ? 0 : Number(opts.homeValue || 0),
    captureValue: practice ? 0 : Number(opts.captureValue || 0),
    houseBonus: practice ? 0 : Number(opts.houseBonus || 0),
    bonus: practice ? 0 : Number(opts.bonus || 0),
    confirmBuyIn: practice ? 0 : Number(opts.confirmBuyIn !== undefined ? opts.confirmBuyIn : opts.buyIn || 0),
    minutes: Number(opts.minutes || 0),
    turnLimit: Number(opts.turnLimit || 0),
    turnSeconds: opts.turnSeconds !== undefined ? Number(opts.turnSeconds) : 30,
  };
  return { ok: true, body, requestId };
}

class AggravationClient extends BackgammonClient {
  constructor(opts = {}) {
    super({ hintEvent: HINT_EVENT, ...opts });
    this.hintEvent = HINT_EVENT;
    this.chatHintEvent = CHAT_HINT_EVENT;
    this.maxAnimationAttempts = opts.maxAnimationAttempts !== undefined ? Number(opts.maxAnimationAttempts) : 16;
  }

  gamePath(gameId = this.gameId) {
    if (!gameId || typeof gameId !== 'string') throw new Error('gameId required');
    return AGGRAVATION_PATH + '/' + gameId;
  }

  gameKey(gameId = this.gameId) {
    return 'aggravation:' + gameId;
  }

  async list(opts = {}) {
    const wantBind = opts.bind !== false;
    let out = null;
    if (wantBind && this.ledger) {
      this._ownedBindingKeys.add(LOBBY_BIND_KEY);
      out = await this.ledger.bind(LOBBY_BIND_KEY, {
        path: AGGRAVATION_PATH,
        focus: opts.focus !== false,
        reason: opts.reason || 'aggravation_lobby_list',
        timeoutMs: opts.timeoutMs,
      });
      const j = out && (out.data || out.json || out.raw);
      let games = out && (out.games || (Array.isArray(out.body) ? out.body : null));
      if (!games && j && typeof j === 'object') games = j.games;
      if (!games) {

        const res = await this.transport.get(AGGRAVATION_PATH, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
        const parsed = typeof res.json === 'function' ? res.json() : null;
        games = (parsed && parsed.games) || [];
        this._handleAuthStatus(res.status);
        return {
          ok: res.status === 200 && Boolean(parsed && parsed.ok),
          status: res.status,
          games: games || [],
          raw: parsed,
          bind: out,
          boundVerified: Boolean(out && out.verified),
          isBoundLobby: Boolean(out && out.verified),
          boundKey: LOBBY_BIND_KEY,
          viaUnboundRead: true,
        };
      }
      return {
        ok: true,
        games,
        bind: out,
        boundVerified: Boolean(out && out.verified),
        boundKey: LOBBY_BIND_KEY,
      };
    }
    const res = await this.transport.get(AGGRAVATION_PATH, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    return {
      ok: res.status === 200 && Boolean(j && j.ok),
      status: res.status,
      games: (j && j.games) || [],
      raw: j,
      boundVerified: false,
      boundKey: null,
      xTableLink: res.headers && (res.headers['x-table-link'] || res.headers['X-Table-Link']) || null,
    };
  }

  async create(opts = {}) {
    return this._createAggravation({ ...opts }, 'create');
  }

  async createPractice(opts = {}) {
    return this._createAggravation({ ...opts, practice: true, bots: opts.bots !== undefined ? opts.bots : 0 }, 'createPractice');
  }

  async createPracticeVsBot(opts = {}) {
    const bots = opts.bots !== undefined ? Number(opts.bots) : 1;
    return this._createAggravation({
      ...opts,
      practice: true,
      bots,
      capacity: opts.capacity !== undefined ? opts.capacity : Math.max(2, bots + 1),
    }, 'createPracticeVsBot');
  }

  async createPracticeH2HWithBots(opts = {}) {
    const bots = opts.bots !== undefined ? Number(opts.bots) : 1;
    const capacity = opts.capacity !== undefined ? Number(opts.capacity) : Math.max(2, bots + 1);
    const created = await this.createPractice({ ...opts, bots: 0, capacity, bind: opts.bind });
    if (!created.ok) return created;
    let last = created;
    if (bots > 0) {
      for (let i = 0; i < bots; i++) {
        last = await this.addBot(opts.botNames && opts.botNames[i] ? { botName: opts.botNames[i] } : {}, { gameId: created.gameId });
        if (!last.ok) break;
      }
    }
    if (opts.fillBots) {
      last = await this.fillBots({ gameId: created.gameId });
    }
    return { ...created, addBotsLast: last, botsRequested: bots, game: this.store.game || last.game || created.game };
  }

  async _createAggravation(opts, callerLabel) {
    if (this._closed) return { ok: false, error: 'client_closed' };
    const built = buildAggravationCreateBody(opts, makeAggravationRequestId());
    if (!built.ok) return { ...built, status: 0, callerLabel };
    const { body, requestId } = built;
    let res;
    try {
      res = await this.transport.post(AGGRAVATION_PATH, body, { timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    } catch (err) {
      return { ok: false, error: 'network_error_on_create', message: String((err && err.message) || err), requestId, retryableWithSameRequestId: true };
    }
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (res.status !== 200 || !j || !j.ok || !j.game) {
      return { ok: false, status: res.status, error: (j && j.error) || 'create_failed', message: (j && j.message) || null, raw: j || null, requestId, bodySent: body };
    }
    const game = j.game;
    if (this.gameId !== game.id) this._resetStoreForNewGame(game.id);
    this.gameId = game.id;
    this.store.gameId = game.id;
    this._applyGame(game, { source: 'create', localSeq: ++this._reqSeq });

    let bindOut = null;
    if (opts.bind !== false) {
      bindOut = await this.bind(game.id, { focus: true, reason: 'after_create_bind', timeoutMs: opts.timeoutMs });
    }

    const autoStart = opts.autoStart !== undefined ? Boolean(opts.autoStart) : (Number(body.bots) > 0);
    let startResult = null;
    if (autoStart && game.status === 'waiting') {
      const cur = this.store.game || game;
      if (Array.isArray(cur.players) && cur.players.length >= cur.capacity) {
        startResult = await this.startTable({ gameId: game.id });
      }
    }
    return {
      ok: true,
      gameId: game.id,
      requestId,
      bodySent: body,
      game: this.store.game,
      createdGame: game,
      practice: game.practice,
      status: this.store.game ? this.store.game.status : game.status,
      bind: bindOut,
      boundVerified: Boolean(bindOut && bindOut.verified),
      startResult,
    };
  }

  async join(gameIdOrOpts = null, maybeOpts = {}) {
    const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? { ...gameIdOrOpts } : { ...(maybeOpts || {}) };
    const gameId = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || opts.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, status: 0 };
    if (this.store.gameId !== gameId) this._resetStoreForNewGame(gameId);
    this.gameId = gameId;
    this.store.gameId = gameId;
    const r = await this._runAgAction('join', (view, version) => ({
      body: { version, ...(opts.confirmBuyIn !== undefined ? { confirmBuyIn: opts.confirmBuyIn } : {}), ...(opts.team !== undefined ? { team: opts.team } : {}) },
    }), opts);
    const game = this.store.game || r.game;
    if (r.ok && opts.bind !== false) {
      try { r.bind = await this.bind(gameId, { focus: true, reason: 'after_join_bind' }); r.boundVerified = Boolean(r.bind && r.bind.verified); } catch (_) {}
    }
    return { ...r, game };
  }

  async ready(opts = {}) {
    return this._runAgAction('ready', (view, version) => ({ body: { version } }), opts);
  }

  async startTable(opts = {}) {

    const r = await this._runAgAction('start-table', (view, version) => ({ body: { version } }), opts);
    if (!r.ok && (r.status === 404 || r.error === 'unknown_action' || r.error === 'invalid_action' || r.error === 'not_found')) {
      return this._runAgAction('ready', (view, version) => ({ body: { version } }), opts);
    }
    return r;
  }

  async addBot(opts = {}, callOpts = {}) {
    const o = (typeof opts === 'string') ? { botName: opts } : (opts || {});
    const extra = { ...o };
    delete extra.gameId;
    return this._runAgAction('add-bot', (view, version) => {
      const body = { version, ...extra };
      return { body };
    }, { ...callOpts, ...(o.gameId ? { gameId: o.gameId } : {}) });
  }

  async fillBots(opts = {}) {
    return this._runAgAction('fill-bots', (view, version) => ({ body: { version } }), opts);
  }

  async roll(opts = {}) {
    return this._runAgAction('roll', (view, version) => {
      if (!opts.force && view && view.phase && view.phase !== 'roll') {
        return { localReject: { ok: false, error: 'not_roll_phase', phase: view.phase, local: true, status: 0 } };
      }
      return { body: { version, ...(opts.extraBody || {}) } };
    }, opts);
  }

  async move(moveSpec = null, opts = {}) {
    const callOpts = { ...(opts || {}) };
    if (typeof moveSpec === 'string' && callOpts.version === undefined) {

    }
    return this._runAgAction('move', (view, version) => {
      const legal = legalMovesOf(view);
      let id = null;
      if (typeof moveSpec === 'string' || typeof moveSpec === 'number') id = String(moveSpec);
      else if (moveSpec && typeof moveSpec === 'object') {
        const cand = moveSpec.move !== undefined ? moveSpec.move : moveSpec.id;
        if (cand !== undefined && cand !== null) id = String(cand);
      }
      if (id === null && typeof callOpts.pick === 'function') {
        const picked = callOpts.pick(legal, view);
        if (picked) id = String(picked.move !== undefined ? picked.move : picked.id);
      }
      if (id === null && callOpts.first !== false && legal.length) id = String(legal[0].id);
      if (id === null) {
        return { localReject: { ok: false, error: 'no_legal_moves_available', local: true, status: 0, legal } };
      }
      if (!callOpts.skipLocalCheck && legal.length && !legal.some(m => String(m.id) === id)) {
        return { localReject: { ok: false, error: 'illegal_move', local: true, source: 'client_legal_guard', status: 0, move: id, legal } };
      }
      return { body: { version, move: id } };
    }, callOpts);
  }

  async moveFirst(opts = {}) {
    return this.move(null, { ...opts, first: true });
  }

  async pass(opts = {}) {
    return this._runAgAction('pass', (view, version) => {
      const legal = legalMovesOf(view);
      if (!opts.force) {
        if (view.phase && view.phase !== 'move' && view.phase !== 'play') {
          return { localReject: { ok: false, error: 'not_pass_phase', phase: view.phase, local: true, status: 0 } };
        }
        if (legal.length > 0) {
          return { localReject: { ok: false, error: 'legal_moves_exist', legalCount: legal.length, local: true, status: 0 } };
        }
      }
      return { body: { version } };
    }, opts);
  }

  async resign(opts = {}) {
    const r = await this._runAgAction('resign', (view, version) => ({ body: { version } }), opts);
    return { ...r, game: this.store.game || r.game };
  }

  async cancel(opts = {}) {
    const r = await this._runAgAction('cancel', (view, version) => ({ body: { version } }), opts);
    return { ...r, game: this.store.game || r.game };
  }

  async cleanupGame(opts = {}) {
    let g = this.store.game;
    try { g = (await this.getState({ forceUnbound: true })) || g; } catch (_) {}
    if (!g) return { ok: false, error: 'no_game' };
    if (g.status === 'finished') return { ok: true, alreadyFinished: true, status: 'finished', game: g };
    let r;
    if (g.status === 'waiting' || g.status === 'ready') r = await this.cancel(opts);
    else r = await this.resign(opts);
    let finalGame = r.game || this.store.game || g;
    try { finalGame = (await this.getState({ forceUnbound: true })) || finalGame; } catch (_) {}
    return { ok: Boolean(r.ok && finalGame && finalGame.status === 'finished'), actionTaken: r.action || r.error, status: finalGame && finalGame.status, game: finalGame, raw: r };
  }

  async _runAgAction(action, buildPayload, opts = {}) {
    const maxAnim = opts.maxAnimationAttempts !== undefined ? Number(opts.maxAnimationAttempts) : this.maxAnimationAttempts;
    const gameId = opts.gameId || this.gameId;
    let attempt = 0;
    while (true) {
      attempt += 1;
      const r = await super._runAction(action, buildPayload, opts);
      if (r && !r.ok && r.error === 'animation_in_progress' && attempt <= maxAnim && !this._closed) {
        await sleep(Math.min(1500, 180 * attempt));
        try { await this.getState({ gameId, forceUnbound: true, source: action + '_anim_wait' }); } catch (_) {}
        continue;
      }
      return { ...r, animationRetries: attempt - 1 };
    }
  }

  _gameBoundToken(gameId = this.gameId) {
    if (!gameId) return null;
    const entry = this.ledger && typeof this.ledger.getEntry === 'function' ? this.ledger.getEntry(this.gameKey(gameId)) : null;
    return (entry && entry.bound && entry.boundToken) || (this.push && this.push.token5) || null;
  }

  async bindChat(gameId = this.gameId, opts = {}) {
    if (!gameId) return { ok: false, bound: false, verified: false, error: 'no_game_id' };
    if (!this.isBound(gameId) && opts.ensureGameBind !== false) {
      try { await this.bind(gameId, { focus: true, reason: 'before_chat_bind' }); } catch (_) {}
    }
    const token = this._gameBoundToken(gameId);
    const headers = token ? { 'x-table-link': token } : {};
    const finalRes = await this.transport.get(this.gamePath(gameId) + '/chat', { headers, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    this._handleAuthStatus(finalRes.status);
    const j = typeof finalRes.json === 'function' ? finalRes.json() : null;
    const echoed = (finalRes.headers && (finalRes.headers['x-table-link'] || finalRes.headers['X-Table-Link'])) || null;
    const bound = Boolean(token && echoed && echoed === token);
    const tag = (finalRes.headers && (finalRes.headers['x-table-tag'] || finalRes.headers['X-Table-Tag'])) || null;
    this.chatStore = {
      gameId,
      messages: (j && Array.isArray(j.messages)) ? j.messages : [],
      canSend: Boolean(j && j.canSend),
      bound,
      token,
      tag,
      lastReadAtIso: new Date().toISOString(),
    };
    return { ok: finalRes.status === 200 && Boolean(j && j.ok), status: finalRes.status, bound, verified: bound, tokenPresent: Boolean(token), echoedMatches: bound, tag, messages: this.chatStore.messages, canSend: this.chatStore.canSend, raw: j };
  }

  async getChat(opts = {}) {
    if (!this.chatStore || this.chatStore.gameId !== (opts.gameId || this.gameId) || opts.rebind) {
      return this.bindChat(opts.gameId || this.gameId, opts);
    }
    const token = this._gameBoundToken(opts.gameId || this.gameId);
    const res = await this.transport.get(this.gamePath(opts.gameId || this.gameId) + '/chat', {
      headers: token ? { 'x-table-link': token } : {},
      timeoutMs: opts.timeoutMs || this.requestTimeoutMs,
    });
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (j && Array.isArray(j.messages)) this.chatStore.messages = j.messages;
    if (j) this.chatStore.canSend = Boolean(j.canSend);
    const echoed = (res.headers && (res.headers['x-table-link'] || res.headers['X-Table-Link'])) || null;
    this.chatStore.bound = Boolean(token && echoed === token);
    return { ok: res.status === 200 && Boolean(j && j.ok), status: res.status, bound: this.chatStore.bound, verified: this.chatStore.bound, messages: this.chatStore.messages, canSend: this.chatStore.canSend, raw: j };
  }

  async sendChat(text, opts = {}) {
    const gameId = opts.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, status: 0 };
    const clean = String(text === undefined || text === null ? '' : text).trim();
    if (!clean) return { ok: false, error: 'chat_text_empty', local: true, status: 0 };
    if (clean.length > MAX_CHAT_LEN) {
      return { ok: false, error: 'chat_text_too_long', message: `Chat message exceeds ${MAX_CHAT_LEN} chars`, length: clean.length, max: MAX_CHAT_LEN, local: true, status: 0 };
    }
    let res;
    try {
      res = await this.transport.post(this.gamePath(gameId) + '/chat', { text: clean }, { timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    } catch (err) {
      return { ok: false, error: 'network_error_on_chat_post', message: String((err && err.message) || err) };
    }
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (res.status === 200 && j && j.ok) {
      if (j.messages && this.chatStore && this.chatStore.gameId === gameId) this.chatStore.messages = j.messages;
      else if (this.chatStore && this.chatStore.gameId === gameId) {
        try { await this.getChat({ gameId }); } catch (_) {}
      }
    }
    return {
      ok: res.status === 200 && Boolean(j && j.ok),
      status: res.status,
      error: (j && j.error) || (res.status === 200 ? null : 'chat_send_failed'),
      message: (j && j.message) || null,
      raw: j,
      sentText: clean,
      messages: this.chatStore && this.chatStore.gameId === gameId ? this.chatStore.messages : ((j && j.messages) || []),
    };
  }
}

module.exports = {
  AggravationClient,
  STAGING_ORIGIN,
  AGGRAVATION_PATH,
  LOBBY_BIND_KEY,
  HINT_EVENT,
  CHAT_HINT_EVENT,
  MAX_CHAT_LEN,
  REQUEST_ID_RE,
  makeAggravationRequestId,
  buildAggravationCreateBody,
  unwrapState,
  legalMovesOf,
  starsOf,
};
