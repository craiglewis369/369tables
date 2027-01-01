'use strict';

const crypto = require('crypto');
const { BackgammonClient, STAGING_ORIGIN } = require('./backgammon-core.cjs');
const { BindingLedger } = require('./client-core/index.cjs');
const { normalizeTableChatText } = require('./chess-core.cjs');

const STRATEGO_PATH = '/api/369tables/stratego';
const STRATEGO_LOBBY_BIND_KEY = 'stratego:';
const LOBBY_BIND_KEY = STRATEGO_LOBBY_BIND_KEY;
const HINT_EVENT = 'gameHint5c';
const CHAT_HINT_EVENT = 'chatHint5';
const MAX_CHAT_LEN = 120;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{16,100}$/;
const VALID_TURN_LIMITS = Object.freeze([0, 15, 30, 60, 120]);
const TYPES = Object.freeze({
  '10': Object.freeze({ name: 'Marshal', count: 1, value: 1000 }),
  '9': Object.freeze({ name: 'General', count: 1, value: 900 }),
  '8': Object.freeze({ name: 'Colonel', count: 2, value: 800 }),
  '7': Object.freeze({ name: 'Major', count: 3, value: 700 }),
  '6': Object.freeze({ name: 'Captain', count: 4, value: 600 }),
  '5': Object.freeze({ name: 'Lieutenant', count: 4, value: 500 }),
  '4': Object.freeze({ name: 'Sergeant', count: 4, value: 400 }),
  '3': Object.freeze({ name: 'Miner', count: 5, value: 300 }),
  '2': Object.freeze({ name: 'Scout', count: 8, value: 100 }),
  '1': Object.freeze({ name: 'Spy', count: 1, value: 500 }),
  'B': Object.freeze({ name: 'Bomb', count: 6, value: 200 }),
  'F': Object.freeze({ name: 'Flag', count: 1, value: 0 }),
});

function isLake(i) {
  const n = Number(i);
  if (!Number.isInteger(n) || n < 0 || n >= 100) return false;
  const y = Math.floor(n / 10), x = n % 10;
  return (y === 4 || y === 5) && (x === 2 || x === 3 || x === 6 || x === 7);
}
const LAKES = Object.freeze(Array.from({ length: 100 }, (_, i) => i).filter(isLake));

function homeIndices(seat) {
  const c = Number(seat) === 1 ? 1 : 0;
  return Array.from({ length: 40 }, (_, i) => (c === 0 ? 60 + i : 39 - i));
}

const DEFAULT_ARMY = Object.freeze([

  '2', '2', '4', '6', '7', '6', '4', '2', '2', '5',

  '8', '10', '9', '7', '3', '3', '3', '5', '4', '1',

  '6', '8', '7', '6', '5', '3', '3', '4', '5', '2',

  'B', 'B', 'B', 'F', 'B', 'B', 'B', '2', '2', '2',
]);

function makeStrategoRequestId() {
  return 'ttystr_' + crypto.randomBytes(12).toString('hex');
}

function sleep(ms, timerSet = null) {
  return new Promise(resolve => {
    const entry = { t: null, done: null };
    const finish = () => {
      if (timerSet) timerSet.delete(entry);
      resolve();
    };
    entry.done = finish;
    entry.t = setTimeout(finish, Math.max(0, ms));
    if (timerSet) timerSet.add(entry);
    else if (entry.t && typeof entry.t.unref === 'function') entry.t.unref();
  });
}

function cloneTypes(src) {
  const out = {};
  for (const [k, v] of Object.entries(src || TYPES)) {
    out[k] = { name: v.name, count: Number(v.count), value: Number(v.value) };
  }
  return out;
}

function validateArmy(army, types = TYPES) {
  const counts = {};
  if (Array.isArray(army)) {
    for (const x of army) {
      const k = typeof x === 'string' ? x : String(x);
      counts[k] = (counts[k] || 0) + 1;
    }
  }
  if (!Array.isArray(army)) {
    return { ok: false, error: 'invalid_army', reason: 'not_array', length: army == null ? null : undefined, counts };
  }
  if (army.length !== 40) {
    return { ok: false, error: 'invalid_army', reason: 'length_not_40', length: army.length, counts };
  }
  for (const x of army) {
    if (typeof x !== 'string' || !Object.prototype.hasOwnProperty.call(types, x)) {
      return { ok: false, error: 'invalid_army', reason: 'non_string_or_unknown_type', length: army.length, badType: x, counts };
    }
  }
  for (const [t, v] of Object.entries(types)) {
    const got = army.filter(x => x === t).length;
    if (got !== Number(v.count)) {
      return { ok: false, error: 'invalid_army', reason: 'count_mismatch', type: t, expected: Number(v.count), got, length: army.length, counts };
    }
  }
  return { ok: true, length: 40, counts };
}

function armySummary(army = DEFAULT_ARMY, types = TYPES) {
  const v = validateArmy(army, types);
  const counts = v.counts || {};
  const order = ['10', '9', '8', '7', '6', '5', '4', '3', '2', '1', 'B', 'F'];
  const parts = order.filter(t => counts[t]).map(t => `${(types[t] && types[t].name) || t}:${counts[t]}`);
  const homeList = homeIndices(0);
  return {
    valid: v.ok,
    total: Array.isArray(army) ? army.length : 0,
    counts: { ...counts },
    text: parts.join(' '),
    flagBackRankIndex: Array.isArray(army) ? army.lastIndexOf('F') : -1,
    flagHomeSquareSeat0: Array.isArray(army) && army.indexOf('F') >= 0 ? homeList[army.indexOf('F')] : -1,
    bombCount: counts['B'] || 0,
  };
}

function buildStrategoCreateBody(opts = {}, defaultRequestId = makeStrategoRequestId()) {
  const requestId = String(opts.requestId || defaultRequestId);
  if (!REQUEST_ID_RE.test(requestId)) {
    return { ok: false, error: 'invalid_request_id', message: 'requestId must match ^[A-Za-z0-9_-]{16,100}$', local: true };
  }
  if (opts.practice === false) {
    return { ok: false, error: 'practice_only_client_guard', message: 'StrategoClient is practice-only (practice:true, confirmBuyIn:0)', local: true };
  }
  const body = {
    requestId,
    practice: true,
    bot: opts.bot === true,
    confirmBuyIn: 0,
    turnLimit: 0,
  };
  if (opts.turnLimit !== undefined && opts.turnLimit !== null) {
    const tl = Number(opts.turnLimit);
    if (!VALID_TURN_LIMITS.includes(tl)) {
      return { ok: false, error: 'invalid_turn_limit', message: 'turnLimit must be 0, 15, 30, 60 or 120', local: true };
    }
    body.turnLimit = tl;
  }
  return { ok: true, body, requestId };
}

function coordName(index) {
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= 100) return null;
  return String.fromCharCode(65 + (i % 10)) + String(10 - Math.floor(i / 10));
}

function coordToIndex(coord) {
  if (typeof coord !== 'string') return null;
  const m = /^([a-j])(10|[1-9])$/i.exec(coord.trim());
  if (!m) return null;
  const x = m[1].toUpperCase().charCodeAt(0) - 65;
  const y = 10 - Number(m[2]);
  const i = y * 10 + x;
  return i >= 0 && i < 100 ? i : null;
}

function normalizeSquareIndex(v) {
  if (typeof v === 'number') return Number.isInteger(v) && v >= 0 && v < 100 ? v : null;
  if (typeof v === 'string') {
    const s = v.trim();
    if (/^\d{1,2}$/.test(s)) {
      const n = Number(s);
      return n >= 0 && n < 100 ? n : null;
    }
    return coordToIndex(s);
  }
  return null;
}

function parseCoordinateMove(input) {
  if (typeof input === 'string') {
    const s = input.trim();
    const m = /^([a-j](?:10|[1-9]))(?:[-\s]?)([a-j](?:10|[1-9]))$/i.exec(s);
    if (!m) return { ok: false, error: 'invalid_coordinate_notation', input };
    const from = coordToIndex(m[1]);
    const to = coordToIndex(m[2]);
    if (from === null || to === null) return { ok: false, error: 'invalid_square', input };
    return { ok: true, from, to, fromCoord: coordName(from), toCoord: coordName(to) };
  }
  if (input && typeof input === 'object') {
    const from = normalizeSquareIndex(input.from);
    const to = normalizeSquareIndex(input.to);
    if (from === null || to === null) return { ok: false, error: 'invalid_square', input };
    return { ok: true, from, to, fromCoord: coordName(from), toCoord: coordName(to) };
  }
  return { ok: false, error: 'invalid_move_spec', input };
}

function legalFromView(view) {
  if (!view || typeof view !== 'object') return [];
  return Array.isArray(view.legal) ? view.legal : [];
}

function legalForFrom(legal, from) {
  const f = normalizeSquareIndex(from);
  if (f === null) return [];
  return (Array.isArray(legal) ? legal : []).filter(m => m && Number(m.from) === f);
}

function legalTargetsFrom(legal, from) {
  return legalForFrom(legal, from).map(m => Number(m.to)).filter(Number.isInteger);
}

function isCombatTarget(view, to) {
  const t = Number(to);
  if (!view || !Array.isArray(view.board) || !Number.isInteger(t) || t < 0 || t >= 100) return false;
  const cell = view.board[t];
  if (!cell || typeof cell !== 'object') return false;
  if (view.seat !== undefined && view.seat !== null && Number(view.seat) >= 0) return Number(cell.c) !== Number(view.seat);
  return true;
}

function extractChatView(json) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.messages)) return null;
  return {
    ok: Boolean(json.ok),
    messages: json.messages.slice(),
    canSend: Boolean(json.canSend),
    hasOlder: Boolean(json.hasOlder),
    allowBotTableTalk: json.allowBotTableTalk !== false,
    serverNow: Number.isFinite(Number(json.serverNow)) ? Number(json.serverNow) : null,
  };
}

function parseArmyAndOpts(armyOrOpts, maybeOpts) {
  if (Array.isArray(armyOrOpts)) {
    return { army: armyOrOpts.slice(), opts: { ...(maybeOpts || {}) }, armyExplicit: true };
  }
  const opts = (armyOrOpts && typeof armyOrOpts === 'object') ? { ...armyOrOpts } : { ...(maybeOpts || {}) };
  const explicit = Object.prototype.hasOwnProperty.call(opts, 'army') && opts.army !== undefined && opts.army !== null;
  return { army: explicit ? opts.army : DEFAULT_ARMY.slice(), opts, armyExplicit: explicit };
}

class StrategoClient extends BackgammonClient {
  constructor(opts = {}) {
    super({ baseUrl: STAGING_ORIGIN, ...opts, hintEvent: HINT_EVENT });
    this.hintEvent = HINT_EVENT;
    this.chatHintEvent = CHAT_HINT_EVENT;
    this.chatHintCoalesceMs = Math.max(0, Number(opts.chatHintCoalesceMs !== undefined ? opts.chatHintCoalesceMs : 160) || 0);
    this.chatFallbackCadenceMs = Math.max(250, Number(opts.chatFallbackCadenceMs) || 5000);
    this.maxAnimationAttempts = opts.maxAnimationAttempts !== undefined ? Number(opts.maxAnimationAttempts) : 16;
    this.types = cloneTypes(TYPES);

    this.ownsChatLedger = !opts.chatLedger;
    this.chatLedger = opts.chatLedger || new BindingLedger({
      transport: this.transport,
      push: this.push,
      flags: this.flags,
      leaseMs: opts.leaseMs || 70000,
      renewIntervalMs: opts.renewIntervalMs || 25000,
      reprobeBackoffMs: opts.reprobeBackoffMs || [1000, 3000, 8000, 15000],
      manageFlags: false,
      slotPerPeer: 1,
      random: this.random,
    });

    this.chatGameId = null;
    this.chatStore = this._emptyChatStore(null);
    this._ownedChatKeys = new Set();
    this._chatHintTimer = null;
    this._chatRefetchInFlight = false;
    this._chatRefetchInFlightPromise = null;
    this._chatRefetchQueued = false;
    this._chatFallbackTimer = null;
    this._chatFallbackInFlight = false;
    this._stratClosePromise = null;

    Object.assign(this.stats, {
      chatHintsReceived: 0,
      chatHintsCoalesced: 0,
      chatRefetchesStarted: 0,
      chatRefetchesCompleted: 0,
      chatRefetchesFailed: 0,
      chatFallbackStarts: 0,
      chatFallbackStops: 0,
      chatFallbackPollsStarted: 0,
      chatFallbackPollsOk: 0,
      chatFallbackPollsSkippedInFlight: 0,
      chatPosts: 0,
      chatBlockedLocal: 0,
      nonAuth403Ignored: 0,
      readyWaitSleeps: 0,
    });

    this._onChatLedgerBound = (out) => {
      if (this._closed || !out) return;
      if (out.key === this._chatLedgerKey(this.chatGameId) && out.verified && out.bound) {
        this.stopChatFallback('chat_bind_verified');
      }
      this.emit('chat-bind', {
        verified: Boolean(out && out.verified),
        bound: Boolean(out && out.bound),
        key: out ? out.key : null,
        seq: out ? out.seq : null,
        epoch: out ? out.epoch : null,
        reason: out ? out.reason : null,
      });
    };
    this.chatLedger.on('bound', this._onChatLedgerBound);

    this._onStratPushEvent = (ev) => {
      if (this._closed || !ev || ev.event !== CHAT_HINT_EVENT) return;
      if (ev.epoch !== undefined && this.push && typeof this.push.epoch === 'number' && ev.epoch !== this.push.epoch) return;
      this._onChatHint(ev);
    };
    if (this.push && typeof this.push.on === 'function') this.push.on('event', this._onStratPushEvent);

    this._onStratFlagsTransition = (t) => {
      if (this._closed || !t) return;
      if (t.kind === 'tableLink5' && t.tablePushOn === false && this.chatGameId) this.startChatFallback('tableLink_off');
    };
    this.flags.on('transition', this._onStratFlagsTransition);
  }

  gamePath(gameId = this.gameId) {
    if (!gameId || typeof gameId !== 'string') throw new Error('gameId required');
    return STRATEGO_PATH + '/' + encodeURIComponent(gameId);
  }

  gameKey(gameId = this.gameId) {
    if (!gameId || typeof gameId !== 'string') throw new Error('gameId required');
    return 'stratego:' + gameId;
  }

  chatPath(gameId = this.gameId, opts = {}) {
    const base = this.gamePath(gameId) + '/chat';
    return opts.before ? base + '?before=' + encodeURIComponent(String(opts.before)) : base;
  }

  _chatLedgerKey(gameId) {
    return gameId ? 'chat:stratego:' + gameId : null;
  }

  _handleAuthStatus(status) {
    if (status === 401) return super._handleAuthStatus(status);
    if (status === 403) this.stats.nonAuth403Ignored += 1;
  }

  _applyGame(game, meta = {}) {

    if (!game || typeof game !== 'object' || !Number.isFinite(Number(game.version)) || !Array.isArray(game.board)) {
      return { applied: false, reason: 'not_stratego_game_view' };
    }
    return super._applyGame(game, meta);
  }

  async _ensurePush(opts = {}) {
    if (opts.ensurePush === false) return null;
    if (this.push && !['open', 'ready'].includes(this.push.state)) {
      try { return await this.connectPush({ waitReady: true, timeoutMs: opts.pushTimeoutMs || 8000 }); } catch (_) { return null; }
    }
    if (this.push && typeof this.push.waitForReady === 'function' && this.push.state && !['open', 'ready'].includes(this.push.state)) {
      try { await this.push.waitForReady({ timeoutMs: 4000 }); } catch (_) {}
    }
    return null;
  }

  async list(opts = {}) {
    const wantBind = opts.bind !== false;
    if (wantBind && this.ledger) {
      if (opts.ensurePush !== false) await this._ensurePush(opts);
      this._ownedBindingKeys.add(STRATEGO_LOBBY_BIND_KEY);
      let out = await this.ledger.bind(STRATEGO_LOBBY_BIND_KEY, {
        path: STRATEGO_PATH,
        focus: true,
        reason: opts.reason || 'stratego_lobby_list',
        timeoutMs: opts.timeoutMs,
      });
      if (!(out && out.verified) && opts.retryBind !== false && !this._closed) {
        out = await this.ledger.bind(STRATEGO_LOBBY_BIND_KEY, {
          path: STRATEGO_PATH,
          focus: true,
          reason: 'stratego_lobby_reprobe',
          forceProbe: true,
          timeoutMs: opts.timeoutMs,
        });
      }
      const envelope = (out && out.game && Array.isArray(out.game.games)) ? out.game
        : (out && out.raw && Array.isArray(out.raw.games)) ? out.raw
          : (out && Array.isArray(out.games)) ? out : null;
      if (envelope) {
        if (envelope.types && typeof envelope.types === 'object') this.types = envelope.types;
        return {
          ok: true,
          status: out.status || 200,
          premium: envelope.premium !== undefined ? envelope.premium : null,
          bank: envelope.bank !== undefined ? envelope.bank : null,
          types: envelope.types || cloneTypes(TYPES),
          games: envelope.games || [],
          raw: envelope,
          bind: out,
          boundVerified: Boolean(out && out.verified),
          isBoundLobby: Boolean(out && out.verified),
          boundKey: STRATEGO_LOBBY_BIND_KEY,
          viaUnboundRead: false,
        };
      }
      const res = await this.transport.get(STRATEGO_PATH, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
      this._handleAuthStatus(res.status);
      const j = typeof res.json === 'function' ? res.json() : null;
      if (j && j.types && typeof j.types === 'object') this.types = j.types;
      return {
        ok: res.status === 200 && Boolean(j && j.ok),
        status: res.status,
        premium: j && j.premium !== undefined ? j.premium : null,
        bank: j && j.bank !== undefined ? j.bank : null,
        types: (j && j.types) || cloneTypes(TYPES),
        games: (j && j.games) || [],
        raw: j,
        bind: out,
        boundVerified: Boolean(out && out.verified),
        isBoundLobby: Boolean(out && out.verified),
        boundKey: STRATEGO_LOBBY_BIND_KEY,
        viaUnboundRead: true,
      };
    }
    const res = await this.transport.get(STRATEGO_PATH, { unbound: true, timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (j && j.types && typeof j.types === 'object') this.types = j.types;
    return {
      ok: res.status === 200 && Boolean(j && j.ok),
      status: res.status,
      premium: j && j.premium !== undefined ? j.premium : null,
      bank: j && j.bank !== undefined ? j.bank : null,
      types: (j && j.types) || cloneTypes(TYPES),
      games: (j && j.games) || [],
      raw: j,
      boundVerified: false,
      boundKey: null,
      viaUnboundRead: true,
    };
  }

  async create(opts = {}) {
    return this._createStratego(opts, 'create');
  }

  async createPracticeVsBot(opts = {}) {
    return this._createStratego({ ...opts, practice: true, bot: true }, 'createPracticeVsBot');
  }

  async createPracticeH2H(opts = {}) {
    return this._createStratego({ ...opts, practice: true, bot: false }, 'createPracticeH2H');
  }

  async _createStratego(opts, callerLabel) {
    if (this._closed) return { ok: false, error: 'client_closed', local: true, status: 0, postsSent: 0 };
    const built = buildStrategoCreateBody(opts, makeStrategoRequestId());
    if (!built.ok) return { ...built, status: 0, postsSent: 0, callerLabel };
    const { body, requestId } = built;
    let res;
    try {
      res = await this.transport.post(STRATEGO_PATH, body, { timeoutMs: opts.timeoutMs || this.requestTimeoutMs });
    } catch (err) {

      return { ok: false, error: 'network_error_on_create', message: String((err && err.message) || err), requestId, retryableWithSameRequestId: true, postsSent: 1 };
    }
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (res.status !== 200 || !j || j.ok === false || !j.game) {
      return { ok: false, status: res.status, error: (j && j.error) || 'create_failed', message: (j && j.message) || null, raw: j || null, requestId, postsSent: 1 };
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
      if (!(bindOut && bindOut.verified) && opts.retryBind !== false && !this._closed) {
        try {
          bindOut = await this.bind(game.id, { focus: true, reason: 'after_create_reprobe', forceProbe: true, timeoutMs: opts.timeoutMs });
        } catch (_) {}
      }
    }

    return {
      ok: true,
      callerLabel,
      gameId: game.id,
      requestId,
      game: this.store.game || game,
      createdGame: game,
      status: (this.store.game || game).status,
      practice: game.practice,
      buyIn: game.buyIn,
      seat: game.seat,
      bind: bindOut,
      boundVerified: Boolean(bindOut && bindOut.verified),
      postsSent: 1,
    };
  }

  async join(gameIdOrOpts = null, maybeOpts = {}) {
    const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? { ...gameIdOrOpts } : { ...(maybeOpts || {}) };
    const gameId = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || opts.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, status: 0, postsSent: 0 };
    const r = await this._runStrategoAction('join', (view, version) => {
      const buyIn = Number((view && view.buyIn) || 0);
      if (!opts.force) {
        if (view && view.practice !== true) {
          return { localReject: { ok: false, error: 'practice_only_client_guard', local: true, status: 0, postsSent: 0 } };
        }
        if (buyIn !== 0 || (opts.confirmBuyIn !== undefined && Number(opts.confirmBuyIn) !== 0)) {
          return { localReject: { ok: false, error: 'practice_only_client_guard', local: true, status: 0, postsSent: 0, buyIn } };
        }
      }
      const confirmBuyIn = opts.confirmBuyIn !== undefined ? Number(opts.confirmBuyIn) : buyIn;
      return { body: { version, confirmBuyIn } };
    }, { ...opts, gameId });
    if (r.ok && opts.bind !== false) {
      try {
        await this._ensurePush(opts);
        let b = await this.bind(gameId, { focus: true, reason: 'after_join_bind', timeoutMs: opts.timeoutMs });
        if (!(b && b.verified) && !this._closed) b = await this.bind(gameId, { focus: true, reason: 'after_join_reprobe', forceProbe: true });
        r.bind = b;
        r.boundVerified = Boolean(b && b.verified);
      } catch (_) {}
    }
    return { ...r, game: this.store.game || r.game };
  }

  async open(gameIdOrOpts = null, maybeOpts = {}) {
    const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? { ...gameIdOrOpts } : { ...(maybeOpts || {}) };
    const gameId = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || opts.gameId || opts.id || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true };
    if (this._closed) return { ok: false, error: 'client_closed', local: true };
    if (this.store.gameId !== gameId || !this.store.game) this._resetStoreForNewGame(gameId);
    this.gameId = gameId;
    this.store.gameId = gameId;
    if (opts.connectPush !== false) await this._ensurePush(opts);
    let b;
    try {
      b = await this.bind(gameId, { focus: opts.focus !== false, reason: opts.reason || 'open_bind', timeoutMs: opts.timeoutMs });
      if (!(b && b.verified) && opts.retryBind !== false) {
        b = await this.bind(gameId, { focus: true, reason: 'open_bind_reprobe', forceProbe: true, timeoutMs: opts.timeoutMs });
      }
    } catch (e) {
      return { ok: false, error: 'bind_failed', message: String((e && e.message) || e), gameId };
    }
    let g = this.store.game || (b && b.game) || null;
    if (!g || opts.refresh !== false) {
      try { g = (await this.getState({ gameId, forceUnbound: Boolean(opts.unboundRefresh), source: 'open_get' })) || g; } catch (_) {}
    }
    if (opts.chat !== false && !this._closed) {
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
      game: cur,
      status: cur && cur.status,
      version: cur && cur.version,
      seat: cur && cur.seat,
      turn: cur && cur.turn,
      legal: legalFromView(cur),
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
      status: g && g.status,
      version: g && g.version,
      turn: g && g.turn,
      seat: g && g.seat,
      readyAt: g && g.readyAt,
      drawOffer: g && g.drawOffer !== undefined ? g.drawOffer : null,
      legal: legalFromView(g),
      pieceCounts: this.pieceCounts(g),
    };
  }

  pieceCounts(view = this.store.game) {
    const out = { own: 0, enemy: 0, empty: 0, lakes: LAKES.length, unrevealedEnemyT: 0 };
    if (!view || !Array.isArray(view.board)) return out;
    for (let i = 0; i < 100; i++) {
      if (isLake(i)) continue;
      const p = view.board[i];
      if (!p) { out.empty += 1; continue; }
      if (Number(view.seat) >= 0 && Number(p.c) === Number(view.seat)) out.own += 1;
      else {
        out.enemy += 1;
        if (p.t === null || p.t === undefined) out.unrevealedEnemyT += 1;
      }
    }
    return out;
  }

  setup(armyOrOpts, maybeOpts) {
    const { army, opts } = parseArmyAndOpts(armyOrOpts, maybeOpts);
    return this._runStrategoAction('setup', (view, version) => {
      if (!opts.force && view) {
        if (!['waiting', 'setup'].includes(view.status)) {
          return { localReject: { ok: false, error: 'setup_locked', local: true, status: 0, postsSent: 0, statusValue: view.status } };
        }
        const me = view.players && view.players[view.seat];
        if (me && me.ready) {
          return { localReject: { ok: false, error: 'setup_locked', reason: 'already_ready', local: true, status: 0, postsSent: 0 } };
        }
      }
      if (!opts.skipLocalCheck) {
        const v = validateArmy(army, TYPES);
        if (!v.ok) {
          return { localReject: { ok: false, error: 'invalid_army', reason: v.reason, local: true, status: 0, postsSent: 0 } };
        }
      }
      return { body: { version, army: Array.isArray(army) ? army.slice() : army } };
    }, opts);
  }

  setAppearance(ref, opts = {}) {
    return this._runStrategoAction('appearance', (view, version) => {
      if (!opts.force && view) {
        const me = view.players && view.players[view.seat];
        if (!['waiting', 'setup'].includes(view.status) || (me && me.ready)) {
          return { localReject: { ok: false, error: 'army_appearance_locked', local: true, status: 0, postsSent: 0 } };
        }
      }
      return { body: { version, ref: String(ref) } };
    }, opts);
  }

  _availableColorRef(view) {
    const seat = Number(view && view.seat);
    const taken = new Set();
    if (view && Array.isArray(view.players)) {
      view.players.forEach((p, idx) => {
        if (idx !== seat && p && p.armyAppearance && p.armyAppearance.color) taken.add(p.armyAppearance.color);
      });
    }
    if (!taken.has('blue')) return 'original-blue';
    if (!taken.has('red')) return 'original-red';
    return seat === 1 ? 'original-blue' : 'original-red';
  }

  async ready(armyOrOpts, maybeOpts) {
    const { army, opts, armyExplicit } = parseArmyAndOpts(armyOrOpts, maybeOpts);
    if (armyExplicit && !opts.skipLocalCheck) {
      const v = validateArmy(army, TYPES);
      if (!v.ok) return { ok: false, error: 'invalid_army', reason: v.reason, local: true, status: 0, postsSent: 0 };
    }
    const callOpts = { ...opts };
    const gid = callOpts.gameId || this.gameId;
    if (gid && !opts.force) {
      try {
        const view = await this.getState({ gameId: gid, forceUnbound: Boolean(opts.unboundRefresh !== false), source: 'ready_pre_get' });
        if (view && view.status === 'setup' && Array.isArray(view.players)) {
          const me = view.players[view.seat];
          if (me && !me.ready && opts.ensureColor !== false) {
            const myColor = me.armyAppearance && me.armyAppearance.color;
            const takenByOther = myColor && view.players.some((pl, idx) => idx !== view.seat && pl && pl.armyAppearance && pl.armyAppearance.color === myColor);
            if (!myColor || takenByOther) {
              await this.setAppearance(this._availableColorRef(view), { gameId: gid });
            }
          }
        }
      } catch (_) {}
    }

    const runOnce = (extraOpts) => this._runStrategoAction('ready', (view, version) => {
      if (!extraOpts.force && view) {
        const me = view.players && view.players[view.seat];
        if (me && me.ready) return { localReject: { ok: true, alreadyReady: true, local: true, status: 0, postsSent: 0 } };
        if (view.status !== 'setup') {
          return { localReject: { ok: false, error: 'cannot_ready', reason: 'status_' + view.status, local: true, status: 0, postsSent: 0 } };
        }
      }
      const body = { version };
      if (armyExplicit) body.army = Array.isArray(army) ? army.slice() : army;
      return { body };
    }, { ...callOpts, ...extraOpts, gameId: gid });

    let r = await runOnce(callOpts);
    if (!r.ok && (r.error === 'choose_available_army_color' || r.error === 'army_color_already_taken') && opts.retryColor !== false) {
      const cur = this.store.game || r.game;
      try {
        const ap = await this.setAppearance(this._availableColorRef(cur), { gameId: gid });
        if (ap.ok) r = await runOnce({ ...callOpts, _colorRetried: true });
      } catch (_) {}
    }
    return { ...r, readyFlag: Boolean(r.game && r.game.players && r.game.players[r.game.seat] && r.game.players[r.game.seat].ready) };
  }

  async autoSetupAndReady(armyOrOpts, maybeOpts) {
    const { army, opts } = parseArmyAndOpts(armyOrOpts, maybeOpts);
    const gameId = opts.gameId || this.gameId;
    const setupRes = await this.setup(army, { ...opts, gameId });
    if (!setupRes.ok) {
      return { ok: false, stage: 'setup', setupResult: setupRes, readyResult: null, status: setupRes.game && setupRes.game.status, game: setupRes.game };
    }
    let view = this.store.game || setupRes.game;
    try { view = (await this.getState({ gameId, forceUnbound: true, source: 'auto_setup_after' })) || view; } catch (_) {}
    if (view && view.status === 'waiting') {
      return { ok: true, stage: 'waiting_for_opponent', setupResult: setupRes, readyResult: null, setupDone: true, readyDone: false, waitingForOpponent: true, status: 'waiting', game: view };
    }
    const me = view && view.players && view.players[view.seat];
    if (me && me.ready) {
      return { ok: true, stage: 'already_ready', setupResult: setupRes, readyResult: null, setupDone: true, readyDone: true, alreadyReady: true, status: view.status, game: view };
    }
    const readyRes = await this.ready({ ...opts, gameId });
    const g = readyRes.game || this.store.game || view;
    return {
      ok: Boolean(readyRes.ok),
      stage: readyRes.ok ? 'ready' : 'ready_failed',
      setupResult: setupRes,
      readyResult: readyRes,
      setupDone: true,
      readyDone: Boolean(readyRes.ok),
      status: g && g.status,
      readyFlag: Boolean(g && g.players && g.players[g.seat] && g.players[g.seat].ready),
      game: g,
    };
  }

  setupAndReady(armyOrOpts, maybeOpts) {
    return this.autoSetupAndReady(armyOrOpts, maybeOpts);
  }

  async legal(fromOrOpts = undefined, maybeOpts = {}) {
    let opts = {};
    let fromFilter;
    if (fromOrOpts && typeof fromOrOpts === 'object' && !Array.isArray(fromOrOpts)) {
      opts = { ...fromOrOpts };
      fromFilter = opts.from !== undefined ? opts.from : (opts.fromIndex !== undefined ? opts.fromIndex : undefined);
    } else if (fromOrOpts !== undefined && fromOrOpts !== null) {
      fromFilter = fromOrOpts;
      opts = { ...(maybeOpts || {}) };
    }
    if (opts.view) {
      const list = legalFromView(opts.view);
      return fromFilter !== undefined ? legalForFrom(list, fromFilter) : list;
    }
    if (opts.refresh) {
      try { await this.getState({ gameId: opts.gameId || this.gameId, forceUnbound: Boolean(opts.forceUnbound) }); } catch (_) {}
    }
    const list = legalFromView(this.store.game);
    return fromFilter !== undefined ? legalForFrom(list, fromFilter) : list;
  }

  legalNow(view = this.store.game, from) {
    const list = legalFromView(view);
    return from !== undefined && from !== null ? legalForFrom(list, from) : list;
  }

  legalTargets(from, view = this.store.game) {
    return legalTargetsFrom(legalFromView(view), from);
  }

  async move(fromOrSpec, toOrOpts, maybeOpts) {
    let opts = {};
    let spec = null;
    let firstMode = false;

    if (fromOrSpec === null || fromOrSpec === undefined || fromOrSpec === 'first') {
      opts = { ...((toOrOpts && typeof toOrOpts === 'object') ? toOrOpts : (maybeOpts || {})) };
      firstMode = true;
    } else if (typeof fromOrSpec === 'string' && /^(first)$/i.test(fromOrSpec.trim())) {
      opts = { ...((toOrOpts && typeof toOrOpts === 'object') ? toOrOpts : {}) };
      firstMode = true;
    } else if (typeof toOrOpts === 'number' || typeof toOrOpts === 'string') {

      opts = { ...(maybeOpts || {}) };
      const f = normalizeSquareIndex(fromOrSpec);
      const t = normalizeSquareIndex(toOrOpts);
      if (f === null || t === null) {
        return { ok: false, error: 'invalid_square', local: true, status: 0, postsSent: 0 };
      }
      spec = { from: f, to: t };
    } else if (fromOrSpec && typeof fromOrSpec === 'object') {
      opts = { ...((toOrOpts && typeof toOrOpts === 'object') ? toOrOpts : {}) };
      if (fromOrSpec.gameId && !opts.gameId) opts.gameId = fromOrSpec.gameId;
      const p = parseCoordinateMove(fromOrSpec);
      if (!p.ok) return { ok: false, error: p.error, local: true, status: 0, postsSent: 0 };
      spec = { from: p.from, to: p.to };
    } else if (typeof fromOrSpec === 'string') {
      opts = { ...((toOrOpts && typeof toOrOpts === 'object') ? toOrOpts : {}) };
      const p = parseCoordinateMove(fromOrSpec);
      if (!p.ok) return { ok: false, error: p.error, local: true, status: 0, postsSent: 0 };
      spec = { from: p.from, to: p.to };
    } else {
      return { ok: false, error: 'invalid_move_spec', local: true, status: 0, postsSent: 0 };
    }

    return this._runStrategoAction('move', (view, version) => {
      const legal = legalFromView(view);
      if (!opts.force) {
        if (!view || view.status !== 'active') {
          return { localReject: { ok: false, error: 'not_active', statusValue: view && view.status, local: true, status: 0, postsSent: 0 } };
        }
        if (Number(view.seat) >= 0 && view.turn !== view.seat) {
          return { localReject: { ok: false, error: 'not_your_turn', turn: view.turn, seat: view.seat, local: true, status: 0, postsSent: 0 } };
        }
      }
      let chosen = null;
      if (firstMode) {
        if (typeof opts.pick === 'function') {
          const picked = opts.pick(legal, view);
          if (picked) {
            const pf = normalizeSquareIndex(picked.from), pt = normalizeSquareIndex(picked.to);
            chosen = legal.find(m => Number(m.from) === pf && Number(m.to) === pt) || null;
          }
        }
        if (!chosen) chosen = legal[0] || null;
        if (!chosen) {
          return { localReject: { ok: false, error: 'no_legal_moves_available', local: true, status: 0, postsSent: 0 } };
        }
      } else {
        if (!opts.skipLocalCheck) {
          chosen = legal.find(m => Number(m.from) === spec.from && Number(m.to) === spec.to) || null;
          if (!chosen) {
            return { localReject: { ok: false, error: 'illegal_move', source: 'server_legal_list_guard', from: spec.from, to: spec.to, local: true, status: 0, postsSent: 0 } };
          }
        } else {
          chosen = spec;
        }
      }
      return { body: { version, from: Number(chosen.from), to: Number(chosen.to) } };
    }, opts);
  }

  moveFirst(opts = {}) {
    return this.move(null, opts || {});
  }

  draw(opts = {}) {
    if (typeof opts === 'string') opts = { gameId: opts };
    return this._runStrategoAction('draw', (view, version) => {
      if (!opts.force && view && view.status !== 'active') {
        return { localReject: { ok: false, error: 'not_active', statusValue: view.status, local: true, status: 0, postsSent: 0 } };
      }
      return { body: { version } };
    }, opts);
  }

  drawOffer(opts = {}) { return this.draw(opts); }
  acceptDraw(opts = {}) { return this.draw(opts); }

  declineDraw(opts = {}) {
    if (typeof opts === 'string') opts = { gameId: opts };
    return this._runStrategoAction('decline', (view, version) => {
      if (!opts.force && view) {
        const oppOfferToMe = Number(view.seat) >= 0 && view.drawOffer === (1 - Number(view.seat));
        if (!oppOfferToMe) {
          return { localReject: { ok: false, error: 'no_draw_offer', local: true, status: 0, postsSent: 0, drawOffer: view.drawOffer } };
        }
      }
      return { body: { version } };
    }, opts);
  }

  decline(opts = {}) { return this.declineDraw(opts); }

  resign(opts = {}) {
    if (typeof opts === 'string') opts = { gameId: opts };
    return this._runStrategoAction('resign', (view, version) => {
      if (!opts.force && view && view.status !== 'active') {
        return { localReject: { ok: false, error: 'not_active', statusValue: view.status, local: true, status: 0, postsSent: 0 } };
      }
      return { body: { version } };
    }, opts);
  }

  cancel(opts = {}) {
    if (typeof opts === 'string') opts = { gameId: opts };
    return this._runStrategoAction('cancel', (view, version) => {
      if (!opts.force && view && !['waiting', 'setup'].includes(view.status)) {
        return { localReject: { ok: false, error: 'cannot_cancel', statusValue: view.status, local: true, status: 0, postsSent: 0 } };
      }
      return { body: { version } };
    }, opts);
  }

  async cleanupGame(opts = {}) {
    if (typeof opts === 'string') opts = { gameId: opts };
    const gameId = opts.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true };
    let g = null;
    try {
      const f = await this.fetchAuthoritativeGame(gameId);
      if (f.game) g = f.game;
    } catch (_) {}
    if (!g) {
      try { g = await this.getState({ gameId, forceUnbound: true, source: 'cleanup_pre_get' }); } catch (_) {}
    }
    if (!g) return { ok: false, error: 'no_game', gameId };
    if (g.status === 'finished') return { ok: true, alreadyFinished: true, status: 'finished', game: g, actionTaken: 'none' };
    if (Number(g.seat) < 0 && !opts.force) {
      return { ok: false, error: 'not_seated_cannot_cleanup', status: g.status, game: g, actionTaken: 'none' };
    }

    let r = null;
    if (g.status === 'waiting' || g.status === 'setup') {
      r = await this.cancel({ ...opts, gameId });
      if (!r.ok && (r.error === 'cannot_cancel' || r.status === 409)) {
        try { g = (await this.getState({ gameId, forceUnbound: true, source: 'cleanup_cancel_race_get' })) || g; } catch (_) {}
        if (g.status === 'active') r = await this.resign({ ...opts, gameId });
      }
    } else if (g.status === 'active') {
      r = await this.resign({ ...opts, gameId });
      if (!r.ok && (r.error === 'not_active' || r.status === 409)) {
        try { g = (await this.getState({ gameId, forceUnbound: true, source: 'cleanup_resign_race_get' })) || g; } catch (_) {}
        if (g.status === 'waiting' || g.status === 'setup') r = await this.cancel({ ...opts, gameId });
      }
    } else {
      return { ok: false, error: 'unknown_status_for_cleanup', status: g.status, game: g };
    }

    let finalGame = r.game || this.store.game || g;
    try {
      const f = await this.fetchAuthoritativeGame(gameId);
      if (f.game) finalGame = f.game;
    } catch (_) {}
    return {
      ok: Boolean(finalGame && finalGame.status === 'finished'),
      actionTaken: (r && r.action) || (r && r.error) || null,
      status: finalGame && finalGame.status,
      reason: finalGame && finalGame.reason,
      game: finalGame,
    };
  }

  async _runStrategoAction(action, buildPayload, opts = {}) {
    const gameId = opts.gameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, postsSent: 0 };
    if (this._closed) return { ok: false, error: 'client_closed', local: true, postsSent: 0 };
    if (this.store.gameId !== gameId) this._resetStoreForNewGame(gameId);
    this.gameId = gameId;
    this.store.gameId = gameId;

    const maxStale = opts.maxStaleGameAttempts !== undefined ? Math.max(0, Number(opts.maxStaleGameAttempts)) : this.maxStaleGameAttempts;
    const maxAnim = opts.maxAnimationAttempts !== undefined ? Math.max(0, Number(opts.maxAnimationAttempts)) : this.maxAnimationAttempts;
    const maxTotalIterations = 1 + maxStale + maxAnim + 6;

    let staleRetries = 0, animRetries = 0, iterations = 0, postsSent = 0, reGets = 0, readyWaits = 0;
    const conflicts = [];

    let view = null;
    if (opts.refresh !== false || !this.store.game || this.store.game.id !== gameId) {
      try {
        view = await this.getState({ gameId, forceUnbound: Boolean(opts.unboundRefresh !== undefined ? opts.unboundRefresh : true), source: action + '_pre_get' });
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

      if (action === 'move' && opts.waitForReadyAt !== false && view) {
        const skew = Number(view.serverNow) || Date.now();
        const remaining = Number(view.readyAt || 0) - skew;
        if (remaining > 0 && remaining <= 5000) {
          readyWaits += 1;
          this.stats.readyWaitSleeps += 1;
          await sleep(Math.min(5000, remaining + 90), this._sleepTimers);
          try {
            view = (await this.getState({ gameId, forceUnbound: Boolean(opts.unboundRefresh !== false), source: action + '_readyAt_get' })) || view;
            reGets += 1;
          } catch (_) {}
        }
      }

      const useExplicitVersion = iterations === 1 && opts.version !== undefined;
      const version = useExplicitVersion ? opts.version : view.version;
      const built = buildPayload(view, version, postsSent);

      if (built.localReject) {
        const lr = built.localReject;

        return {
          ...lr,
          action,
          game: this.store.game || view,
          version: this.store.game ? this.store.game.version : view.version,
          storeVersionAtSend: version,
          postsSent,
          attempts: postsSent,
          reGets,
          readyWaits,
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

      if (res.status === 200 && j && j.game && j.ok !== false) {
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
          status: current && current.status,
          turn: current && current.turn,
          legal: legalFromView(current),
          lastTurn: (j.game && j.game.lastTurn) || null,
          postsSent,
          attempts: postsSent,
          reGets,
          readyWaits,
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
        await sleep(Math.min(2000, 220 * animRetries), this._sleepTimers);
        try {
          const fresh = await this.getState({ gameId, forceUnbound: true, source: action + '_anim_reget' });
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
        await sleep(Math.min(600, 100 * staleRetries), this._sleepTimers);
        try {
          const fresh = await this.getState({ gameId, forceUnbound: true, source: action + '_stale_reget' });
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

  _emptyChatStore(gameId) {
    return {
      gameId,
      messages: [],
      canSend: false,
      hasOlder: false,
      allowBotTableTalk: true,
      serverNow: null,
      lastFetchAtIso: null,
      lastSource: null,
    };
  }

  _applyChat(view, gameId, source = 'unknown') {
    if (!view) return { applied: false };
    const prevCount = this.chatStore && this.chatStore.gameId === gameId && Array.isArray(this.chatStore.messages) ? this.chatStore.messages.length : 0;
    this.chatStore = {
      ...view,
      gameId,
      lastFetchAtIso: new Date().toISOString(),
      lastSource: source,
    };
    const info = { gameId, ...this.chatStore, messages: this.chatStore.messages.slice(), prevCount };
    this.emit('chat', info);
    return { applied: true, count: view.messages.length, prevCount };
  }

  getChatSnapshot() {
    return {
      ...this.chatStore,
      messages: (this.chatStore.messages || []).slice(),
      isChatBound: this.isChatBound(this.chatStore.gameId || this.chatGameId),
    };
  }

  isChatBound(gameId = this.chatGameId) {
    if (!gameId || this._closed) return false;
    const key = this._chatLedgerKey(gameId);
    const entry = this.chatLedger.getEntry(key);
    if (!entry || !entry.bound) return false;
    const tokenNow = this.push ? this.push.token5 : (entry.boundToken || null);
    const epochNow = this.push && typeof this.push.epoch === 'number' ? this.push.epoch : entry.boundEpoch;
    if (tokenNow && entry.boundToken !== tokenNow) return false;
    if (epochNow !== null && epochNow !== undefined && entry.boundEpoch !== epochNow) return false;
    if (this.flags.tableLink.known && !this.flags.tableLink.on) return false;
    return true;
  }

  _waitForPushOpen(timeoutMs) {
    if (this.push && ['open', 'ready'].includes(this.push.state)) return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
      const done = (ok) => {
        clearTimeout(timer);
        if (this.push && typeof this.push.removeListener === 'function') {
          this.push.removeListener('group', onOpen);
          this.push.removeListener('status', onStatus);
        }
        resolve(ok);
      };
      const onOpen = () => done(true);
      const onStatus = (s) => { if (s && ['open', 'ready'].includes(s.state)) done(true); };
      if (this.push && typeof this.push.on === 'function') {
        this.push.on('group', onOpen);
        this.push.on('status', onStatus);
      } else {
        done(false);
      }
    });
  }

  async bindChat(gameId = this.chatGameId || this.gameId, opts = {}) {
    if (!gameId) return { ok: false, bound: false, verified: false, reason: 'no_game_id_for_chat' };
    if (this._closed) return { ok: false, bound: false, verified: false, reason: 'client_closed' };
    if (opts.ensurePush !== false) {
      await this._ensurePush(opts);
      if (opts.waitForPushMs || (this.push && this.push.state && !['open', 'ready'].includes(this.push.state))) {
        await this._waitForPushOpen(Number(opts.waitForPushMs || 4000));
      }
    }

    this.chatGameId = gameId;
    const key = this._chatLedgerKey(gameId);
    this._ownedChatKeys.add(key);
    const path = this.chatPath(gameId);
    let out = await this.chatLedger.bind(key, {
      path,
      focus: true,
      reason: opts.reason || 'chat_bind',
      timeoutMs: opts.timeoutMs,
      forceProbe: opts.forceProbe,
    });
    if (!(out && out.verified) && opts.retryBind !== false && !this._closed) {
      out = await this.chatLedger.bind(key, { path, focus: true, reason: 'chat_bind_reprobe', forceProbe: true, timeoutMs: opts.timeoutMs });
    }

    let chatRead = null;
    if (opts.read !== false) {
      try { chatRead = await this.getChat({ gameId, forceUnbound: true, source: 'chat_bind_read' }); }
      catch (e) { chatRead = { ok: false, error: String((e && e.message) || e) }; }
    }

    if (!out || !out.verified || !out.bound) this.startChatFallback('chat_bind_not_verified');
    else this.stopChatFallback('chat_bind_verified');

    return {
      ...out,
      ok: Boolean(out && out.verified && out.bound && chatRead && chatRead.ok !== false),
      chatBoundVerified: Boolean(out && out.verified && out.bound),
      isChatBound: this.isChatBound(gameId),
      chat: this.chatStore,
      messages: this.chatStore.messages,
      canSend: this.chatStore.canSend,
      chatReadOk: Boolean(chatRead && chatRead.ok !== false),
    };
  }

  chatBind(gameId = this.chatGameId || this.gameId, opts = {}) {
    if (gameId && typeof gameId === 'object') return this.bindChat(gameId.gameId || this.gameId, gameId);
    return this.bindChat(gameId, opts);
  }

  unbindChat() {
    const had = Boolean(this.chatGameId || this._ownedChatKeys.size);
    if (this.chatGameId) {
      const key = this._chatLedgerKey(this.chatGameId);
      this._ownedChatKeys.delete(key);
      try { this.chatLedger.unbind(key); } catch (_) {}
    }
    for (const key of Array.from(this._ownedChatKeys)) {
      try { this.chatLedger.unbind(key); } catch (_) {}
      this._ownedChatKeys.delete(key);
    }
    this.stopChatFallback('unbind_chat');
    return had;
  }

  async getChat(opts = {}) {
    const gameId = (typeof opts === 'string' ? opts : null) || opts.gameId || this.chatGameId || this.gameId;
    if (!gameId) throw new Error('getChat requires a gameId');
    if (this._closed) throw new Error('StrategoClient is closed');
    const o = typeof opts === 'string' ? {} : opts;
    const res = await this.transport.get(this.chatPath(gameId, { before: o.before }), {
      unbound: true,
      timeoutMs: o.timeoutMs || this.requestTimeoutMs,
    });
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (res.status !== 200 || !j || !Array.isArray(j.messages)) {
      return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), gameId };
    }
    const view = extractChatView(j);
    if (o.apply !== false && !o.before) {
      this.chatGameId = gameId;
      this._applyChat(view, gameId, o.source || 'getChat');
    }
    return { ...view, status: res.status, gameId, loginCount: this.loginCount };
  }

  _onChatHint(ev) {
    this.stats.chatHintsReceived += 1;
    this.emit('chat-hint', { id: ev.id, epoch: ev.epoch, data: ev.data, atIso: new Date().toISOString() });
    const gameId = this.chatGameId || this.gameId;
    if (!gameId || this.flags.authBlocked || this._closed) return;

    if (this._chatRefetchInFlight) {
      if (!this._chatRefetchQueued) this._chatRefetchQueued = true;
      this.stats.chatHintsCoalesced += 1;
      return;
    }
    if (this._chatHintTimer) {
      this.stats.chatHintsCoalesced += 1;
      return;
    }
    this._chatHintTimer = setTimeout(() => {
      this._chatHintTimer = null;
      this._startChatRefetch(gameId).catch(() => {});
    }, this.chatHintCoalesceMs);
    if (this._chatHintTimer.unref) this._chatHintTimer.unref();
  }

  async _startChatRefetch(gameId = this.chatGameId || this.gameId) {
    if (this._closed || !gameId || this.flags.authBlocked) return null;
    if (this._chatRefetchInFlight) {
      this._chatRefetchQueued = true;
      return this._chatRefetchInFlightPromise;
    }
    this._chatRefetchInFlight = true;
    this.stats.chatRefetchesStarted += 1;
    this._chatRefetchInFlightPromise = (async () => {
      try {
        const out = await this.getChat({ gameId, forceUnbound: true, source: 'chat_hint_refetch' });
        if (out && out.ok !== false && Array.isArray(out.messages)) {
          this.stats.chatRefetchesCompleted += 1;
          return { ok: true, messages: out.messages };
        }
        this.stats.chatRefetchesFailed += 1;
        return { ok: false, status: out ? out.status : 0 };
      } catch (err) {
        this.stats.chatRefetchesFailed += 1;
        return { ok: false, error: String((err && err.message) || err) };
      } finally {
        this._chatRefetchInFlight = false;
        this._chatRefetchInFlightPromise = null;
        if (this._chatRefetchQueued && !this._closed) {
          this._chatRefetchQueued = false;
          const t = setImmediate(() => {
            if (!this._closed && !this._chatRefetchInFlight) this._startChatRefetch(gameId).catch(() => {});
          });
          if (t && t.unref) t.unref();
        }
      }
    })();
    return this._chatRefetchInFlightPromise;
  }

  startChatFallback(reason = 'manual') {
    if (this._closed || this._chatFallbackTimer || this.flags.authBlocked || !(this.chatGameId || this.gameId)) return false;
    if (!this.chatGameId) this.chatGameId = this.gameId;
    this.stats.chatFallbackStarts += 1;
    this._chatFallbackTimer = setInterval(() => {
      this._runChatFallbackPoll('interval').catch(() => {});
    }, this.chatFallbackCadenceMs);
    if (this._chatFallbackTimer.unref) this._chatFallbackTimer.unref();
    this.emit('chat-fallback', { active: true, reason, cadenceMs: this.chatFallbackCadenceMs });
    return true;
  }

  stopChatFallback(reason = 'stop') {
    if (!this._chatFallbackTimer) return false;
    clearInterval(this._chatFallbackTimer);
    this._chatFallbackTimer = null;
    this.stats.chatFallbackStops += 1;
    this.emit('chat-fallback', { active: false, reason });
    return true;
  }

  async _runChatFallbackPoll(reason = 'manual_chat_poll') {
    if (this._closed || this.flags.authBlocked || !(this.chatGameId || this.gameId)) return { skipped: true, reason: 'disabled_or_closed' };
    if (this._chatFallbackInFlight) {
      this.stats.chatFallbackPollsSkippedInFlight += 1;
      return { skipped: true, reason: 'in_flight' };
    }
    this._chatFallbackInFlight = true;
    this.stats.chatFallbackPollsStarted += 1;
    try {
      const out = await this.getChat({ gameId: this.chatGameId || this.gameId, forceUnbound: true, source: 'chat_fallback_poll' });
      if (out && out.ok !== false) this.stats.chatFallbackPollsOk += 1;
      return { skipped: false, ...out };
    } catch (err) {
      return { skipped: false, ok: false, error: String((err && err.message) || err) };
    } finally {
      this._chatFallbackInFlight = false;
    }
  }

  async sendChat(text, opts = {}) {
    const gameId = opts.gameId || this.chatGameId || this.gameId;
    if (!gameId) return { ok: false, error: 'no_game_id', local: true, status: 0, postsSent: 0 };
    if (this._closed) return { ok: false, error: 'client_closed', local: true, status: 0, postsSent: 0 };

    const norm = normalizeTableChatText(text);
    if (norm.empty) {
      this.stats.chatBlockedLocal += 1;
      return { ok: false, error: 'chat_text_empty', local: true, status: 0, postsSent: 0, length: norm.length, maxLength: MAX_CHAT_LEN };
    }
    if (norm.tooLong) {
      this.stats.chatBlockedLocal += 1;
      return {
        ok: false, error: 'chat_text_too_long', local: true, status: 0, postsSent: 0,
        length: norm.length, maxLength: MAX_CHAT_LEN, truncated: false,
        message: 'Table chat is limited to 120 characters (UTF-16 length); text was not sent or truncated.',
      };
    }

    let view = null;
    if (opts.refresh !== false || this.chatStore.gameId !== gameId || !this.chatStore.lastFetchAtIso) {
      try {
        const fresh = await this.getChat({ gameId, forceUnbound: true, source: 'sendChat_pre_get' });
        if (fresh && fresh.ok !== false) view = fresh;
      } catch (e) {
        return { ok: false, error: 'chat_state_fetch_failed', message: String((e && e.message) || e), postsSent: 0 };
      }
    }
    const canSend = view ? view.canSend : this.chatStore.canSend;
    if (canSend !== true && !opts.forceServerCheck) {
      this.stats.chatBlockedLocal += 1;
      return {
        ok: false, error: 'chat_send_not_allowed', reason: 'canSend_false', canSend: Boolean(canSend),
        local: true, status: 0, postsSent: 0, text: norm.text,
      };
    }

    this.stats.chatPosts += 1;
    let res;
    try {
      res = await this.transport.post(this.chatPath(gameId), { text: norm.text }, { timeoutMs: opts.timeoutMs || this.requestTimeoutMs, unbound: true });
    } catch (err) {
      let fresh = null;
      try { fresh = await this.getChat({ gameId, forceUnbound: true, source: 'sendChat_ambiguous_reget' }); } catch (_) {}
      return {
        ok: false, error: 'network_error_after_chat_post', message: String((err && err.message) || err),
        text: norm.text, postsSent: 1, reFetched: Boolean(fresh), messages: this.chatStore.messages,
      };
    }
    this._handleAuthStatus(res.status);
    const j = typeof res.json === 'function' ? res.json() : null;
    if (res.status !== 200 || !j || j.ok === false || !Array.isArray(j.messages)) {
      return {
        ok: false, status: res.status,
        error: (j && (j.error || j.message)) || ('http_' + res.status),
        raw: j, canSend: j && typeof j.canSend === 'boolean' ? j.canSend : canSend,
        text: norm.text, postsSent: 1, messages: this.chatStore.messages,
      };
    }
    const appliedView = extractChatView(j);
    this.chatGameId = gameId;
    this._applyChat(appliedView, gameId, 'sendChat_post');
    const ownLast = appliedView.messages.slice().reverse().find(m => m && m.text === norm.text) || appliedView.messages[appliedView.messages.length - 1] || null;
    return {
      ok: true,
      status: res.status,
      text: norm.text,
      length: norm.length,
      message: ownLast,
      messages: appliedView.messages,
      canSend: appliedView.canSend,
      postsSent: 1,
      loginCount: this.loginCount,
    };
  }

  chatSend(text, opts = {}) { return this.sendChat(text, opts); }

  async close(reason = 'client_close') {
    if (this._stratClosePromise) return this._stratClosePromise;
    this._closed = true;
    const rStr = typeof reason === 'string' ? reason : 'stratego_close';

    this._stratClosePromise = (async () => {
      if (this._chatHintTimer) { clearTimeout(this._chatHintTimer); this._chatHintTimer = null; }
      this._chatRefetchQueued = false;
      this.stopChatFallback('client_close');
      try { this.flags.removeListener('transition', this._onStratFlagsTransition); } catch (_) {}
      try { if (this.push && typeof this.push.removeListener === 'function') this.push.removeListener('event', this._onStratPushEvent); } catch (_) {}
      try { this.chatLedger.removeListener('bound', this._onChatLedgerBound); } catch (_) {}
      for (const key of Array.from(this._ownedChatKeys)) {
        try { this.chatLedger.unbind(key); } catch (_) {}
      }
      this._ownedChatKeys.clear();
      if (this.chatGameId) {
        try { this.chatLedger.unbind(this._chatLedgerKey(this.chatGameId)); } catch (_) {}
      }
      if (this.ownsChatLedger && typeof this.chatLedger.dispose === 'function') {
        try { await this.chatLedger.dispose(); } catch (_) {}
      }
      const base = await super.close(rStr);
      return { ...base, chatClosed: true, chatActiveFallbackTimer: Boolean(this._chatFallbackTimer) };
    })();
    return this._stratClosePromise;
  }
}

module.exports = {
  StrategoClient,
  STAGING_ORIGIN,
  STRATEGO_PATH,
  STRATEGO_LOBBY_BIND_KEY,
  LOBBY_BIND_KEY,
  HINT_EVENT,
  CHAT_HINT_EVENT,
  MAX_CHAT_LEN,
  REQUEST_ID_RE,
  VALID_TURN_LIMITS,
  TYPES,
  LAKES,
  isLake,
  homeIndices,
  DEFAULT_ARMY,
  makeStrategoRequestId,
  validateArmy,
  armySummary,
  buildStrategoCreateBody,
  coordName,
  coordToIndex,
  normalizeSquareIndex,
  parseCoordinateMove,
  legalFromView,
  legalForFrom,
  legalTargetsFrom,
  isCombatTarget,
  normalizeTableChatText,
};
