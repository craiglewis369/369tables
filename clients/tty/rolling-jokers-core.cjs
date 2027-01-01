'use strict';

const { AggravationClient, STAGING_ORIGIN } = require('./aggravation-core.cjs');
const crypto = require('crypto');

const RJ_PATH = '/api/369tables/rolling-jokers';
const RJ_LOBBY_BIND_KEY = 'rolling-jokers:';
const RJ_HINT_EVENT = 'gameHint5c';
const RJ_CHAT_HINT_EVENT = 'chatHint5';
const MAX_CHAT_LEN = 120;
const REQUEST_ID_RE = /^[a-zA-Z0-9_-]{16,100}$/;

function makeRjRequestId() {
  return 'ttyrj_' + crypto.randomBytes(12).toString('hex');
}

function sleep(ms) {
  return new Promise(resolve => {
    const t = setTimeout(resolve, Math.max(0, ms));
    if (t && typeof t.unref === 'function') t.unref();
  });
}

function cardRankLabel(card) {
  if (!card || typeof card !== 'object') return '--';
  if (card.rank === 14) return 'JOKER';
  if (card.rank === 15) return 'GUARD';
  return ({ 1: 'A', 11: 'J', 12: 'Q', 13: 'K' })[card.rank] || String(card.rank);
}

function cardFaceLabel(card, ascii = false) {
  if (!card || typeof card !== 'object') return '--';
  const r = cardRankLabel(card);
  if (card.rank >= 14) return r;
  const suits = ascii ? ['S', 'H', 'D', 'C'] : ['♠', '♥', '♦', '♣'];
  return r + (suits[card.suit] || '?');
}

function normalizeDrawSource(source) {
  if (source === undefined || source === null || source === 'deck' || source === -1 || source === '-1') return -1;
  if (typeof source === 'string' && source.startsWith('market:')) source = source.slice(7);
  const n = Number(source);
  return Number.isInteger(n) && n >= 0 && n <= 3 ? n : null;
}

function buildRjCreateBody(opts = {}, defaultRequestId = makeRjRequestId()) {
  const requestId = String(opts.requestId || defaultRequestId);
  if (!REQUEST_ID_RE.test(requestId)) {
    return { ok: false, error: 'invalid_request_id', message: 'requestId must match ^[a-zA-Z0-9_-]{16,100}$', local: true };
  }
  const practice = opts.practice !== false;
  const bots = opts.bots !== undefined ? Number(opts.bots) : 1;
  const capacity = opts.capacity !== undefined ? Number(opts.capacity) : Math.max(2, bots + 1);
  if (!Number.isInteger(capacity) || capacity < 2 || capacity > 8) {
    return { ok: false, error: 'invalid_capacity', message: 'capacity must be an integer 2-8', local: true };
  }
  if (!Number.isInteger(bots) || bots < 0 || bots >= capacity) {
    return { ok: false, error: 'invalid_bots', message: `bots must be integer 0..${capacity - 1}`, local: true };
  }
  const reactionSeconds = opts.reactionSeconds !== undefined ? Number(opts.reactionSeconds) : 15;
  if (reactionSeconds !== 0 && reactionSeconds !== 15) {
    return { ok: false, error: 'invalid_reaction_timer', message: 'reactionSeconds must be 0 or 15', local: true };
  }
  const turnSeconds = opts.turnSeconds !== undefined ? Number(opts.turnSeconds) : 0;
  const homeValue = practice ? 0 : Number(opts.homeValue || 100);
  const bonus = practice ? 0 : Number(opts.bonus !== undefined ? opts.bonus : homeValue);
  const confirmBuyIn = practice ? 0 : Number(opts.confirmBuyIn !== undefined ? opts.confirmBuyIn : 5 * homeValue + bonus);
  const body = {
    requestId,
    capacity,
    partners: Boolean(opts.partners),
    ...(opts.partners && opts.team !== undefined ? { team: Number(opts.team) } : {}),
    bots,
    ...(Array.isArray(opts.botNames) && opts.botNames.length ? { botNames: opts.botNames } : {}),
    practice,
    homeValue,
    captureValue: practice ? 0 : Number(opts.captureValue || 0),
    houseBonus: practice ? 0 : Number(opts.houseBonus || 0),
    bonus,
    confirmBuyIn,
    minutes: Number(opts.minutes || 0),
    turnLimit: 0,
    turnSeconds,
    reactionSeconds,
  };
  return { ok: true, body, requestId };
}

function legalMovesOfRj(view) {
  if (!view || typeof view !== 'object') return [];
  if (Array.isArray(view.legal)) return view.legal;
  return [];
}

function playableCardIndices(legal) {
  const set = new Set();
  for (const m of (legal || [])) if (m && Number.isInteger(m.card)) set.add(m.card);
  return set;
}

class RollingJokersClient extends AggravationClient {
  constructor(opts = {}) {
    super({ ...opts, hintEvent: RJ_HINT_EVENT });
    this.hintEvent = RJ_HINT_EVENT;
    this.chatHintEvent = RJ_CHAT_HINT_EVENT;
    this.maxAnimationAttempts = opts.maxAnimationAttempts !== undefined ? Number(opts.maxAnimationAttempts) : 20;
  }

  gamePath(gameId = this.gameId) {
    if (!gameId || typeof gameId !== 'string') throw new Error('gameId required');
    return RJ_PATH + '/' + gameId;
  }

  gameKey(gameId = this.gameId) {
    return 'rolling-jokers:' + gameId;
  }

  async list(opts = {}) {
    const wantBind = opts.bind !== false;
    if (wantBind && this.ledger) {
      this._ownedBindingKeys.add(RJ_LOBBY_BIND_KEY);
      const out = await this.ledger.bind(RJ_LOBBY_BIND_KEY, {
        path: RJ_PATH,
        focus: opts.focus !== false,
        reason: opts.reason || 'rj_lobby_list',
        timeoutMs: opts.timeoutMs,
      });
      const games = (out && out.games) || (out && out.raw && out.raw.games) || null;
      if (games) {
        return { ok: true, status: 200, games, raw: out.raw || null, bind: out, boundVerified: Boolean(out.verified), isBoundLobby: Boolean(out.verified), boundKey: RJ_LOBBY_BIND_KEY };
      }

      const res = await this.transport.get(RJ_PATH, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
      this._handleAuthStatus(res.status);
      const j = typeof res.json === 'function' ? res.json() : null;
      return {
        ok: res.status === 200 && Boolean(j && j.ok),
        status: res.status,
        games: (j && j.games) || [],
        raw: j,
        bind: out,
        boundVerified: false,
        boundKey: RJ_LOBBY_BIND_KEY,
        viaUnboundRead: true,
      };
    }
    const res = await this.transport.get(RJ_PATH, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    return { ok: res.status === 200 && Boolean(j && j.ok), status: res.status, games: (j && j.games) || [], raw: j, boundVerified: false, boundKey: null };
  }

  async create(opts = {}) {
    return this._createRj(opts, 'create');
  }

  async createPractice(opts = {}) {
    return this._createRj({ ...opts, practice: true, bots: opts.bots !== undefined ? opts.bots : 0 }, 'createPractice');
  }

  async createPracticeVsBot(opts = {}) {
    const bots = opts.bots !== undefined ? Number(opts.bots) : 1;
    return this._createRj({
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
    for (let i = 0; i < bots; i++) {
      last = await this.addBot(opts.botNames && opts.botNames[i] ? { botName: opts.botNames[i] } : {}, { gameId: created.gameId });
      if (!last.ok) break;
    }
    return { ...created, addBotsLast: last, botsRequested: bots, game: this.store.game || last.game || created.game };
  }

  async _createRj(opts, callerLabel) {
    if (this._closed) return { ok: false, error: 'client_closed' };
    const built = buildRjCreateBody(opts, makeRjRequestId());
    if (!built.ok) return { ...built, status: 0, callerLabel };
    const { body, requestId } = built;
    let res;
    try {
      res = await this.transport.post(RJ_PATH, body, { timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    } catch (err) {
      return { ok: false, error: 'network_error_on_create', message: String((err && err.message) || err), requestId, retryableWithSameRequestId: true };
    }
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (res.status !== 200 || !j || !j.ok || !j.game) {
      return { ok: false, status: res.status, error: (j && j.error) || 'create_failed', message: (j && j.message) || null, raw: j || null, requestId };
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

    let setupResult = null;
    const autoStart = opts.autoStart !== undefined ? Boolean(opts.autoStart) : (Number(body.bots) > 0);
    if (autoStart && this.store.game && this.store.game.status === 'waiting') {
      const cur = this.store.game;
      if (Array.isArray(cur.players) && cur.players.length >= cur.capacity) {
        setupResult = await this.ensureActive({ gameId: game.id });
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
      setupResult,
      startResult: setupResult,
    };
  }

  async ensureActive(opts = {}) {
    let g = this.store.game || await this.getState({ gameId: opts.gameId, forceUnbound: true });
    let started = null, readied = null;
    if (g && g.status === 'waiting' && Array.isArray(g.players) && g.players.length >= g.capacity) {
      started = await this.startTable(opts);
      g = started.game || this.store.game || g;
    }
    if (g && g.status === 'ready') {
      readied = await this.ready({ ...opts, ready: true });
      g = readied.game || this.store.game || g;
    }
    return { ok: Boolean(g && g.status === 'active'), status: g && g.status, started, readied, game: g };
  }

  async join(gameIdOrOpts = null, maybeOpts = {}) {
    const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? { ...gameIdOrOpts } : { ...(maybeOpts || {}) };
    const gameId = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || opts.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, status: 0 };
    if (this.store.gameId !== gameId) this._resetStoreForNewGame(gameId);
    this.gameId = gameId;
    this.store.gameId = gameId;
    const cur = this.store.game;
    const buyIn = opts.confirmBuyIn !== undefined ? opts.confirmBuyIn : (cur && cur.buyIn !== undefined ? cur.buyIn : 0);
    const r = await this._runRjAction('join', (view, version) => ({
      body: { version, confirmBuyIn: buyIn, ...(opts.team !== undefined ? { team: opts.team } : {}) },
    }), opts);
    if (r.ok && opts.bind !== false) {
      try { r.bind = await this.bind(gameId, { focus: true, reason: 'after_join_bind' }); r.boundVerified = Boolean(r.bind && r.bind.verified); } catch (_) {}
    }
    return { ...r, game: this.store.game || r.game };
  }

  async ready(opts = {}) {
    return this._runRjAction('ready', (view, version) => ({ body: { version, ready: opts.ready !== false } }), opts);
  }

  async startTable(opts = {}) {
    return this._runRjAction('start-table', (view, version) => ({ body: { version } }), opts);
  }

  async addBot(opts = {}, callOpts = {}) {
    const o = (typeof opts === 'string') ? { botName: opts } : { ...(opts || {}) };
    delete o.gameId;
    return this._runRjAction('add-bot', (view, version) => ({ body: { version, ...o } }), { ...callOpts, ...(opts.gameId ? { gameId: opts.gameId } : {}) });
  }

  async fillBots(opts = {}) {
    return this._runRjAction('fill-bots', (view, version) => ({ body: { version } }), opts);
  }

  async draw(sourceOrOpts = -1, maybeOpts = {}) {
    let opts, rawSource;
    if (sourceOrOpts && typeof sourceOrOpts === 'object') { opts = { ...sourceOrOpts }; rawSource = opts.source !== undefined ? opts.source : -1; }
    else { opts = { ...(maybeOpts || {}) }; rawSource = sourceOrOpts; }
    const source = normalizeDrawSource(rawSource);
    return this._runRjAction('draw', (view, version) => {
      if (source === null) return { localReject: { ok: false, error: 'invalid_draw_source', source: rawSource, local: true, status: 0 } };
      if (!opts.force) {
        if (view.pending) return { localReject: { ok: false, error: 'pending_reaction_window', local: true, status: 0 } };
        if (view.phase !== 'draw') return { localReject: { ok: false, error: 'not_draw_phase', phase: view.phase, local: true, status: 0 } };
      }
      return { body: { version, source } };
    }, opts);
  }

  async move(moveSpec = null, opts = {}) {
    const callOpts = { ...(opts || {}) };
    return this._runRjAction('move', (view, version) => {
      const legal = legalMovesOfRj(view);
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
      if (id === null && callOpts.first !== false && legal.length) {
        const ci = callOpts.cardIndex !== undefined ? Number(callOpts.cardIndex) : null;
        const match = ci !== null ? legal.find(m => Number(m.card) === ci) : null;
        id = String((match || legal[0]).id);
      }
      if (id === null) {
        return { localReject: { ok: false, error: 'no_legal_moves_available', local: true, status: 0, legal } };
      }
      if (!callOpts.skipLocalCheck && legal.length && !legal.some(m => String(m.id) === id)) {
        return { localReject: { ok: false, error: 'illegal_move', local: true, source: 'client_legal_guard', status: 0, move: id, legal } };
      }
      return { body: { version, move: id } };
    }, callOpts);
  }

  async play(moveSpec = null, opts = {}) {
    return this.move(moveSpec, opts);
  }

  async moveFirst(opts = {}) {
    return this.move(null, { ...opts, first: true });
  }

  async discard(cardOrOpts = 0, maybeOpts = {}) {
    let opts, card;
    if (cardOrOpts && typeof cardOrOpts === 'object') { opts = { ...cardOrOpts }; card = opts.card !== undefined ? Number(opts.card) : 0; }
    else { opts = { ...(maybeOpts || {}) }; card = Number(cardOrOpts); }
    return this._runRjAction('pass', (view, version) => {
      const hand = (view.state && Array.isArray(view.state.hand)) ? view.state.hand : [];
      const legal = legalMovesOfRj(view);
      if (!Number.isInteger(card) || card < 0 || card >= Math.max(hand.length, card + 1)) {

        if (!Number.isInteger(card) || card < 0) {
          return { localReject: { ok: false, error: 'choose_discard', card, local: true, status: 0 } };
        }
      }
      if (hand.length && (card < 0 || card >= hand.length)) {
        return { localReject: { ok: false, error: 'choose_discard', card, handLength: hand.length, local: true, status: 0 } };
      }
      if (!opts.force) {
        if (view.phase !== 'play' && view.phase !== 'move') {
          return { localReject: { ok: false, error: 'not_pass_phase', phase: view.phase, local: true, status: 0 } };
        }
        if (legal.length > 0) {
          return { localReject: { ok: false, error: 'legal_moves_exist', legalCount: legal.length, local: true, status: 0 } };
        }
      }
      return { body: { version, card } };
    }, opts);
  }

  async pass(cardOrOpts = 0, maybeOpts = {}) {
    return this.discard(cardOrOpts, maybeOpts);
  }

  async defend(sourceOrOpts = -1, maybeOpts = {}) {
    let opts, rawSource;
    if (sourceOrOpts && typeof sourceOrOpts === 'object') { opts = { ...sourceOrOpts }; rawSource = opts.source !== undefined ? opts.source : -1; }
    else { opts = { ...(maybeOpts || {}) }; rawSource = sourceOrOpts; }
    const source = normalizeDrawSource(rawSource);
    return this._runRjAction('defend', (view, version) => {
      if (source === null) return { localReject: { ok: false, error: 'invalid_draw_source', source: rawSource, local: true, status: 0 } };
      if (!opts.force) {
        if (!view.pending || !view.pending.canDefend) {
          return { localReject: { ok: false, error: 'cannot_defend_locally', canDefend: Boolean(view.pending && view.pending.canDefend), hasPending: Boolean(view.pending), local: true, status: 0 } };
        }
      }
      return { body: { version, source } };
    }, opts);
  }

  async allow(opts = {}) {
    return this._runRjAction('allow', (view, version) => {
      if (!opts.force && (!view.pending || !(view.pending.canDefend || opts.forceAllowPass))) {

        if (!view.pending) return { localReject: { ok: false, error: 'no_pending_window', local: true, status: 0 } };
      }
      return { body: { version } };
    }, opts);
  }

  async resign(opts = {}) {
    const r = await this._runRjAction('resign', (view, version) => ({ body: { version } }), opts);
    return { ...r, game: this.store.game || r.game };
  }

  async cancel(opts = {}) {
    const r = await this._runRjAction('cancel', (view, version) => ({ body: { version } }), opts);
    return { ...r, game: this.store.game || r.game };
  }

  async cleanupGame(opts = {}) {
    let g = this.store.game;
    try { g = (await this.getState({ gameId: opts.gameId || this.gameId, forceUnbound: true })) || g; } catch (_) {}
    if (!g) return { ok: false, error: 'no_game' };
    if (g.status === 'finished') return { ok: true, alreadyFinished: true, status: 'finished', game: g };
    const r = (g.status === 'waiting' || g.status === 'ready') ? await this.cancel(opts) : await this.resign(opts);
    let finalGame = r.game || this.store.game || g;
    try { finalGame = (await this.getState({ gameId: opts.gameId || this.gameId, forceUnbound: true })) || finalGame; } catch (_) {}
    return { ok: Boolean(r.ok && finalGame && finalGame.status === 'finished'), actionTaken: r.action || r.error, status: finalGame && finalGame.status, game: finalGame, raw: r };
  }

  async _runRjAction(action, buildPayload, opts = {}) {
    const maxAnim = opts.maxAnimationAttempts !== undefined ? Number(opts.maxAnimationAttempts) : this.maxAnimationAttempts;
    const gameId = opts.gameId || this.gameId;
    let attempt = 0;
    while (true) {
      attempt += 1;
      const r = await super._runAction(action, buildPayload, opts);
      if (r && !r.ok && r.error === 'animation_in_progress' && attempt <= maxAnim && !this._closed) {
        await sleep(Math.min(1500, 200 * attempt));
        try { await this.getState({ gameId, forceUnbound: true, source: action + '_anim_wait' }); } catch (_) {}
        continue;
      }
      return { ...r, animationRetries: attempt - 1 };
    }
  }
}

module.exports = {
  RollingJokersClient,
  STAGING_ORIGIN,
  RJ_PATH,
  RJ_LOBBY_BIND_KEY,
  HINT_EVENT: RJ_HINT_EVENT,
  CHAT_HINT_EVENT: RJ_CHAT_HINT_EVENT,
  MAX_CHAT_LEN,
  REQUEST_ID_RE,
  makeRjRequestId,
  buildRjCreateBody,
  normalizeDrawSource,
  legalMovesOfRj,
  playableCardIndices,
  cardRankLabel,
  cardFaceLabel,
};
