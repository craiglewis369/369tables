'use strict';

const STAGING_ORIGIN = 'http://127.0.0.1:3701';
const SAFE_GAME_ID_RE = /^[a-zA-Z0-9_-]+$/;
const UNFINISHED_GAME_STATUSES = new Set(['active', 'waiting', 'ready']);

function assertStagingTransport(transport) {
  const origin = new URL(transport.baseUrl || '').origin;
  if (origin !== STAGING_ORIGIN) {
    throw new Error(`cleanup is staging-only: transport baseUrl ${origin} != ${STAGING_ORIGIN}`);
  }
}

function bgPlayersList(g) {
  if (!g || !g.players) return [];
  if (Array.isArray(g.players)) return g.players.filter(Boolean);
  if (typeof g.players === 'object') return Object.values(g.players).filter(Boolean);
  return [];
}

function isOwnHumanPlayer(p, account) {
  if (!p || p.isBot === true || !account) return false;
  if (account.networkId && p.networkId) return p.networkId === account.networkId;
  return Boolean(account.username && (p.username === account.username || p.name === account.displayName || p.name === account.username));
}

function bgPracticeCleanupEligibility(g, account) {
  if (!g || typeof g.id !== 'string' || !SAFE_GAME_ID_RE.test(g.id)) return { eligible: false, why: 'bad_id' };
  if (!UNFINISHED_GAME_STATUSES.has(g.status)) return { eligible: false, why: 'not_unfinished' };
  if (g.spectator === true) return { eligible: false, why: 'spectator' };
  if (g.mode !== 'practice') return { eligible: false, why: 'not_practice_mode' };
  if (Number(g.buyIn || 0) !== 0 || Number(g.pot || 0) !== 0 || g.freePlay !== true) return { eligible: false, why: 'not_chip_free_practice' };
  const players = bgPlayersList(g);
  const humans = players.filter((p) => p && p.isBot !== true);
  const bots = players.filter((p) => p && p.isBot === true);
  if (humans.length !== 1 || !isOwnHumanPlayer(humans[0], account)) return { eligible: false, why: 'not_sole_seated_human' };
  if (g.status === 'active' && bots.length < 1) return { eligible: false, why: 'no_bot_opponent' };
  return { eligible: true, reason: 'ok' };
}

function chessStandardCleanupEligibility(g, account) {
  if (!g || typeof g.id !== 'string' || !SAFE_GAME_ID_RE.test(g.id)) return { eligible: false, why: 'bad_id' };
  if (!UNFINISHED_GAME_STATUSES.has(g.status)) return { eligible: false, why: 'not_unfinished' };
  if (g.spectator === true) return { eligible: false, why: 'spectator' };
  if (g.variant !== 'standard' || g.casino != null) return { eligible: false, why: 'not_standard_chip_free' };
  if (g.freePlay !== true || Number(g.buyIn || 0) !== 0) return { eligible: false, why: 'not_free_play' };
  const players = bgPlayersList(g);
  const humans = players.filter((p) => p && p.isBot !== true);
  const bots = players.filter((p) => p && p.isBot === true);
  if (humans.length !== 1 || !isOwnHumanPlayer(humans[0], account)) return { eligible: false, why: 'not_sole_seated_human' };
  if (g.status === 'active' && bots.length < 1) return { eligible: false, why: 'no_bot_opponent' };
  return { eligible: true, reason: 'ok' };
}

function sleep(ms) {
  return new Promise(resolve => {
    const t = setTimeout(resolve, Math.max(0, ms));
    if (typeof t.unref === 'function') t.unref();
  });
}

function makeTransportIo(transport) {
  async function getGameUnbound(kind, id) {
    const p = kind === 'chess'
      ? '/api/369tables/chess/games/' + encodeURIComponent(id)
      : '/api/369tables/backgammon/' + encodeURIComponent(id);
    const res = await transport.get(p, { unbound: true, timeoutMs: 10000 });
    const j = res.json();
    return { status: res.status, game: j && j.game ? j.game : null, ok: Boolean(j && j.ok) };
  }

  async function postActionUnbound(kind, id, action, version) {
    const p = kind === 'chess'
      ? '/api/369tables/chess/games/' + encodeURIComponent(id) + '/action'
      : '/api/369tables/backgammon/' + encodeURIComponent(id) + '/' + action;
    const body = kind === 'chess' ? { type: action, version } : { version };
    const res = await transport.post(p, body, { unbound: true, timeoutMs: 10000 });
    const j = res.json();
    return { httpStatus: res.status, ok: Boolean(j && j.ok), error: (j && j.error) || null, game: (j && j.game) || null };
  }

  return { getGameUnbound, postActionUnbound };
}

async function cleanupTrackedGame({ transport, kind, gameId }) {
  assertStagingTransport(transport);
  if (!SAFE_GAME_ID_RE.test(String(gameId || ''))) return { gameId, finishedOk: false, skipped: true, why: 'bad_id' };
  const io = makeTransportIo(transport);
  let lastInfo = null;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const curRes = await io.getGameUnbound(kind, gameId);
    const cur = curRes.game;
    if (curRes.status === 404 || !cur || !UNFINISHED_GAME_STATUSES.has(cur.status)) {
      lastInfo = { gameId, statusAfter: cur && cur.status, action: 'none_already_terminal', finishedOk: true, attempt };
      break;
    }

    const isSimCubePractice = kind === 'backgammon'
      && cur.mode === 'practice'
      && cur.freePlay === true
      && Boolean(cur.cubeRules && typeof cur.cubeRules === 'object')
      && Number.isSafeInteger(Number(cur.buyIn)) && Number(cur.buyIn) >= 0;
    if ((!isSimCubePractice && (Number(cur.buyIn || 0) !== 0 || Number(cur.pot || 0) !== 0))
      || (kind === 'chess' && (cur.variant !== 'standard' || cur.casino != null))
      || (kind === 'backgammon' && cur.mode !== 'practice')) {
      lastInfo = { gameId, finishedOk: false, skipped: true, why: 'not_chip_free_scoped_kind', statusAfter: cur.status };
      break;
    }
    const action = cur.status === 'active' ? 'resign' : 'cancel';
    let r = await io.postActionUnbound(kind, gameId, action, cur.version);
    if (kind === 'backgammon' && action === 'cancel' && !r.ok && (r.error === 'cannot_cancel' || r.httpStatus === 409)) {
      const fresh = await io.getGameUnbound(kind, gameId);
      if (fresh.game && UNFINISHED_GAME_STATUSES.has(fresh.game.status)) {
        r = await io.postActionUnbound(kind, gameId, 'resign', fresh.game.version);
      }
    }
    const after = await io.getGameUnbound(kind, gameId);
    const terminal = Boolean(after.game && !UNFINISHED_GAME_STATUSES.has(after.game.status));
    lastInfo = {
      gameId, action, apiOk: r.ok, apiError: r.error, httpStatus: r.httpStatus,
      statusBefore: cur.status, statusAfter: after.game && after.game.status,
      finishedOk: terminal, attempt,
    };
    if (terminal) break;
    await sleep(80 * attempt);
  }
  return lastInfo || { gameId, finishedOk: false };
}

async function discoverBackgammonIds(transport) {
  const byId = new Set();
  const getJ = async p => {
    const res = await transport.get(p, { unbound: true, timeoutMs: 10000 });
    return res.status === 200 ? res.json() : null;
  };
  const bg = await getJ('/api/369tables/backgammon');
  for (const g of (bg && Array.isArray(bg.games) ? bg.games : [])) {
    if (g && typeof g.id === 'string' && SAFE_GAME_ID_RE.test(g.id)) byId.add(g.id);
  }
  const notif = await getJ('/api/369tables/notifications');
  for (const t of (notif && Array.isArray(notif.tables) ? notif.tables : [])) {
    if (t && typeof t.key === 'string' && t.key.startsWith('backgammon:')) {
      const id = t.key.slice('backgammon:'.length);
      if (SAFE_GAME_ID_RE.test(id)) byId.add(id);
    }
  }
  const wt = await getJ('/api/369tables/waiting-tables');
  for (const row of (wt && Array.isArray(wt.tables) ? wt.tables : [])) {
    if (row && row.kind === 'backgammon' && row.mine === true) {
      const rawId = String(row.id || '');
      const id = rawId.startsWith('backgammon:') ? rawId.slice('backgammon:'.length) : rawId;
      if (SAFE_GAME_ID_RE.test(id)) byId.add(id);
    }
  }
  return Array.from(byId);
}

async function discoverChessIds(transport) {
  const byId = new Set();
  const getJ = async p => {
    const res = await transport.get(p, { unbound: true, timeoutMs: 10000 });
    return res.status === 200 ? res.json() : null;
  };
  for (const filter of ['mine', 'open']) {
    for (let page = 0; page < 10; page++) {
      const j = await getJ(`/api/369tables/chess/games?filter=${filter}&offset=${page * 50}`);
      const games = j && Array.isArray(j.games) ? j.games : [];
      for (const g of games) {
        if (g && typeof g.id === 'string' && SAFE_GAME_ID_RE.test(g.id)) byId.add(g.id);
      }
      const total = j && Number.isFinite(Number(j.total)) ? Number(j.total) : 0;
      if (!games.length || (page + 1) * 50 >= total) break;
    }
  }
  const notif = await getJ('/api/369tables/notifications');
  for (const t of (notif && Array.isArray(notif.tables) ? notif.tables : [])) {
    if (t && typeof t.key === 'string' && t.key.startsWith('chess:')) {
      const id = t.key.slice('chess:'.length);
      if (SAFE_GAME_ID_RE.test(id)) byId.add(id);
    }
  }
  const wt = await getJ('/api/369tables/waiting-tables');
  for (const row of (wt && Array.isArray(wt.tables) ? wt.tables : [])) {
    if (row && row.kind === 'chess' && row.mine === true) {
      const rawId = String(row.id || '');
      const id = rawId.startsWith('chess:') ? rawId.slice('chess:'.length) : rawId;
      if (SAFE_GAME_ID_RE.test(id)) byId.add(id);
    }
  }
  return Array.from(byId);
}

async function sweepCleanup({ transport, kind, account }) {
  assertStagingTransport(transport);
  if (!account || (!account.networkId && !account.username)) throw new Error('cleanup requires account identity');
  const ids = kind === 'chess' ? await discoverChessIds(transport) : await discoverBackgammonIds(transport);
  const io = makeTransportIo(transport);
  const cleaned = [];
  const failed = [];
  const skippedByReason = {};

  for (const id of ids) {
    const auth0 = await io.getGameUnbound(kind, id);
    if (auth0.status === 404 || !auth0.game) continue;
    const elig0 = kind === 'chess'
      ? chessStandardCleanupEligibility(auth0.game, account)
      : bgPracticeCleanupEligibility(auth0.game, account);
    if (!elig0.eligible) { skippedByReason[elig0.why] = (skippedByReason[elig0.why] || 0) + 1; continue; }

    let lastInfo = null;
    let done = false;
    const maxAttempts = kind === 'chess' ? 3 : 4;
    for (let attempt = 1; attempt <= maxAttempts && !done; attempt++) {
      const curRes = await io.getGameUnbound(kind, id);
      const cur = curRes.game;
      if (!cur || !UNFINISHED_GAME_STATUSES.has(cur.status)) {
        lastInfo = { gameId: id, finishedOk: true, action: 'none_already_terminal', statusAfter: cur && cur.status };
        done = true;
        break;
      }
      const elig = kind === 'chess'
        ? chessStandardCleanupEligibility(cur, account)
        : bgPracticeCleanupEligibility(cur, account);
      if (!elig.eligible) {
        skippedByReason['became_' + elig.why] = (skippedByReason['became_' + elig.why] || 0) + 1;
        lastInfo = { gameId: id, skipped: true, finishedOk: false };
        done = true;
        break;
      }
      const action = cur.status === 'active' ? 'resign' : 'cancel';
      let r = await io.postActionUnbound(kind, id, action, cur.version);
      if (kind === 'backgammon' && action === 'cancel' && !r.ok && (r.error === 'cannot_cancel' || r.httpStatus === 409)) {
        const fresh = await io.getGameUnbound(kind, id);
        if (fresh.game && UNFINISHED_GAME_STATUSES.has(fresh.game.status) && bgPracticeCleanupEligibility(fresh.game, account).eligible) {
          r = await io.postActionUnbound(kind, id, 'resign', fresh.game.version);
        }
      }
      const after = await io.getGameUnbound(kind, id);
      const terminal = Boolean(after.game && !UNFINISHED_GAME_STATUSES.has(after.game.status));
      lastInfo = { gameId: id, action, apiOk: r.ok, apiError: r.error, statusBefore: cur.status, statusAfter: after.game && after.game.status, finishedOk: terminal, attempt };
      if (terminal) { done = true; break; }
      const retryable = r.error === 'stale_game' || r.error === 'game_changed' || r.error === 'cannot_cancel' || r.error === 'viewing_roll' || r.httpStatus === 409;
      if (!retryable) break;
      await sleep(80 * attempt);
    }
    if (lastInfo && lastInfo.finishedOk) cleaned.push(lastInfo);
    else if (lastInfo && lastInfo.skipped) {               }
    else failed.push(lastInfo || { gameId: id, finishedOk: false });
  }

  const afterIds = kind === 'chess' ? await discoverChessIds(transport) : await discoverBackgammonIds(transport);
  const remainingEligible = [];
  for (const id of afterIds) {
    const auth = await io.getGameUnbound(kind, id);
    if (auth.status === 200 && auth.game && UNFINISHED_GAME_STATUSES.has(auth.game.status)) {
      const elig = kind === 'chess'
        ? chessStandardCleanupEligibility(auth.game, account)
        : bgPracticeCleanupEligibility(auth.game, account);
      if (elig.eligible) remainingEligible.push(id);
    }
  }
  return { kind, cleanedCount: cleaned.length, cleaned, failed, remainingEligible, skippedByReason };
}

async function cleanupAllStagingBotGames({ transport, account }) {
  assertStagingTransport(transport);
  const bg = await sweepCleanup({ transport, kind: 'backgammon', account });
  const chess = await sweepCleanup({ transport, kind: 'chess', account });
  return { backgammon: bg, chess, ok: bg.remainingEligible.length === 0 && chess.remainingEligible.length === 0 && bg.failed.length === 0 && chess.failed.length === 0 };
}

module.exports = {
  STAGING_ORIGIN,
  UNFINISHED_GAME_STATUSES,
  bgPracticeCleanupEligibility,
  chessStandardCleanupEligibility,
  cleanupTrackedGame,
  sweepCleanup,
  cleanupAllStagingBotGames,
};
