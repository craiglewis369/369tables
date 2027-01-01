'use strict';

const { URL } = require('url');
const { ClientCore } = require('../client-core/index.cjs');
const { LobbyClient, normalizeBank, normalizeWaitingTable, activeGamesFromNotifications, yourTurnGamesFromNotifications } = require('../lobby-core.cjs');
const {
  SocialClient, makeDmRequestId, normalizeDmText, filterWithdrawn, findPersonByQuery,
} = require('../social-core.cjs');
const { BackgammonClient, makeRequestId, cubeState, buildBackgammonCreateBody } = require('../backgammon-core.cjs');
const { ChessClient, parseCoordinateMove, normalizeTableChatText } = require('../chess-core.cjs');
const { ChessMultiClient, isPawnPromotion, legalFromView } = require('../chess-multi-core.cjs');
const { BlackjackClient } = require('../blackjack-core.cjs');
const { formatLoginError, fmtDateTime } = require('./format.cjs');

const STAGING_ORIGIN = 'http://127.0.0.1:3701';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function isLoopbackHostname(h) {
  return LOOPBACK_HOSTS.has(String(h || '').toLowerCase().replace(/^\[|\]$/g, ''));
}

function httpResult(res, fallbackError = 'request_failed') {
  const j = typeof res.json === 'function' ? res.json() : null;
  return { status: res.status, j, ok: res.status >= 200 && res.status < 300 && Boolean(j && j.ok !== false) };
}

function isoOrNull(ms) {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
}

function makeTableChat(transport, getGameId, basePathFn) {
  let last = { messages: [], canSend: false, hasOlder: false, serverNow: null, loaded: false };

  async function getChat(opts = {}) {
    const gid = getGameId();
    if (!gid) return { ok: false, error: 'no_game_id', local: true, messages: [] };
    const path = basePathFn(gid) + '/chat' + (opts.before ? '?before=' + encodeURIComponent(String(opts.before)) : '');
    let res;
    try {
      res = await transport.get(path, { unbound: true, timeoutMs: opts.timeoutMs || 12000 });
    } catch (e) {
      return { ok: false, error: 'network_error', message: String((e && e.message) || e), status: 0, messages: last.messages, canSend: last.canSend };
    }
    const j = res.json();
    if (res.status !== 200 || !j || !Array.isArray(j.messages)) {
      const err = (j && j.error) || ('http_' + res.status);
      return { ok: false, status: res.status, error: err, message: (j && typeof j.message === 'string' ? j.message : null) || err, gameId: gid, messages: last.messages, canSend: last.canSend };
    }
    last = {
      messages: j.messages.slice(),
      canSend: Boolean(j.canSend),
      hasOlder: Boolean(j.hasOlder),
      serverNow: Number.isFinite(Number(j.serverNow)) ? Number(j.serverNow) : null,
      allowBotTableTalk: j.allowBotTableTalk !== false,
      loaded: true,
    };
    return { ok: true, status: res.status, gameId: gid, ...last, messages: last.messages.slice() };
  }

  async function sendChat(text, opts = {}) {
    const gid = getGameId();
    if (!gid) return { ok: false, error: 'no_game_id', local: true, postsSent: 0 };
    const norm = normalizeTableChatText(text);
    if (norm.empty) return { ok: false, error: 'chat_text_empty', local: true, status: 0, postsSent: 0, length: norm.length, maxLength: 120, message: 'Message is empty.' };
    if (norm.tooLong) {
      return {
        ok: false, error: 'chat_text_too_long', local: true, status: 0, postsSent: 0,
        length: norm.length, maxLength: 120, truncated: false,
        message: `Table chat is limited to 120 characters (${norm.length}/120); not sent or truncated.`,
      };
    }
    if (last.loaded && last.canSend !== true && !opts.forceServerCheck) {
      return { ok: false, error: 'chat_send_not_allowed', reason: 'canSend_false', canSend: false, local: true, status: 0, postsSent: 0, message: 'Table chat send is disabled for your seat (server canSend=false).' };
    }
    const path = basePathFn(gid) + '/chat';
    let res;
    try {
      res = await transport.post(path, { text: norm.text }, { timeoutMs: opts.timeoutMs || 12000, unbound: true });
    } catch (e) {

      return { ok: false, error: 'network_error_after_chat_post', message: String((e && e.message) || e), text: norm.text, postsSent: 1, messages: last.messages };
    }
    const j = res.json();
    if (res.status !== 200 || !j || !j.ok || !Array.isArray(j.messages)) {
      const err = (j && (j.error || (typeof j.message === 'string' ? j.message : null))) || ('http_' + res.status);
      return { ok: false, status: res.status, error: err, canSend: j && typeof j.canSend === 'boolean' ? j.canSend : last.canSend, messages: last.messages, postsSent: 1, message: (j && typeof j.message === 'string') ? j.message : err };
    }
    last = { ...last, messages: j.messages.slice(), canSend: typeof j.canSend === 'boolean' ? j.canSend : last.canSend, loaded: true };
    return { ok: true, status: res.status, text: norm.text, messages: last.messages.slice(), canSend: last.canSend, normalizedChanged: norm.normalizedChanged, length: norm.length };
  }

  return { getChat, sendChat, getSnapshot: () => ({ ...last, messages: last.messages.slice() }) };
}

class StagingLobbyFacade {
  constructor(backend) {
    this.backend = backend;
    this.client = new LobbyClient({ baseUrl: backend.baseUrl, core: backend.core, reconnect: false });
    this._listeners = new Set();
    for (const ev of ['bank', 'waiting-tables', 'notifications']) {
      this.client.on(ev, () => this._syncFromStore());
    }
    this._inboxUnread = 0;
  }

  onChange(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }
  _emit() { for (const fn of this._listeners) { try { fn(this.getSnapshot()); } catch (_) {} } }
  _syncFromStore() {
    this._snapshot = { ...this.client.getLobbySnapshot(), unreadDm: this._inboxUnread };
  }

  getSnapshot() {
    const s = this._snapshot || { ...this.client.getLobbySnapshot() };
    return { ...s, unreadDm: this._inboxUnread };
  }

  setUnreadDm(n) { this._inboxUnread = Number(n) || 0; }

  async refresh(opts = {}) {
    const results = await Promise.allSettled([
      this.client.getSessionAccount(),
      this.client.getBank(),
      this.client.getWaitingTables({ force: opts.force !== false }),
      this.client.getNotifications({ force: opts.force !== false }),
    ]);
    const errs = [];
    results.forEach((r, i) => {
      const names = ['session', 'bank', 'waiting-tables', 'notifications'];
      if (r.status === 'rejected') errs.push(`${names[i]}: ${r.reason && r.reason.message ? r.reason.message : 'error'}`);
      else if (r.value && r.value.ok === false) errs.push(`${names[i]}: ${r.value.error || 'error'} (HTTP ${r.value.status || '?'})`);
    });
    this._syncFromStore();
    const snap = this.getSnapshot();
    snap.lastRefreshErrors = errs;
    snap.lastError = errs.length ? errs.join('; ') : null;
    snap.lastRefreshAtIso = new Date().toISOString();
    snap.loading = false;
    this._snapshot = snap;
    this._emit();
    return snap;
  }

  async close() {
    this._listeners.clear();
    try { await this.client.close('facade_close'); } catch (_) {}
  }
}

class RestLobbyFacade {
  constructor(backend) {
    this.backend = backend;
    this.transport = backend.transport;
    this._listeners = new Set();
    this._snapshot = {
      account: null, bank: null, bankBalance: null, waitingTables: [], onlineCount: null,
      activeGames: [], yourTurnGames: [], notifications: { items: [], tables: [] },
      unreadDm: 0, loading: false, lastError: null, lastRefreshAtIso: null, pushState: 'rest',
    };
  }

  onChange(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }
  _emit() { for (const fn of this._listeners) { try { fn(this.getSnapshot()); } catch (_) {} } }
  getSnapshot() { return this._snapshot; }
  setUnreadDm(n) { this._snapshot = { ...this._snapshot, unreadDm: Number(n) || 0 }; }

  async refresh(opts = {}) {
    const get = async p => {
      try {
        const res = await this.transport.get(p, { unbound: true, timeoutMs: 12000 });
        return httpResult(res);
      } catch (e) {
        return { status: 0, j: null, ok: false, error: String((e && e.message) || e) };
      }
    };
    const [ses, bankR, wtR, noR] = await Promise.all([
      get('/api/369tables/session'),
      get('/api/poker/bank'),
      get('/api/369tables/waiting-tables'),
      get('/api/369tables/notifications'),
    ]);
    const errs = [];
    if (!ses.ok) errs.push('session: ' + ((ses.j && ses.j.error) || ses.error || ('HTTP ' + ses.status)));
    if (!bankR.ok) errs.push('bank: ' + ((bankR.j && bankR.j.error) || bankR.error || ('HTTP ' + bankR.status)));
    if (!wtR.ok) errs.push('waiting-tables: ' + ((wtR.j && wtR.j.error) || wtR.error || ('HTTP ' + wtR.status)));
    if (!noR.ok) errs.push('notifications: ' + ((noR.j && noR.j.error) || noR.error || ('HTTP ' + noR.status)));

    const bank = bankR.ok && bankR.j.bank ? (normalizeBank(bankR.j.bank) || bankR.j.bank) : this._snapshot.bank;
    const tables = wtR.ok && Array.isArray(wtR.j.tables)
      ? wtR.j.tables.map(normalizeWaitingTable).filter(Boolean)
      : (wtR.ok && Array.isArray(wtR.j.tables) ? wtR.j.tables : this._snapshot.waitingTables);
    const notif = noR.ok ? (noR.j || { items: [], tables: [] }) : this._snapshot.notifications;
    const notifTables = Array.isArray(notif.tables) ? notif.tables : [];
    const onlineCount = (noR.ok && Number.isFinite(Number(noR.j.onlineCount))) ? Number(noR.j.onlineCount) : this._snapshot.onlineCount;

    this._snapshot = {
      ...this._snapshot,
      account: ses.ok ? (ses.j.account || ses.j.user || this._snapshot.account) : this._snapshot.account,
      bank,
      bankBalance: bank && Number.isFinite(Number(bank.balance)) ? Number(bank.balance) : null,
      waitingTables: tables || [],
      onlineCount,
      activeGames: activeGamesFromNotifications(notifTables),
      yourTurnGames: yourTurnGamesFromNotifications(notifTables),
      notifications: { ...notif, items: Array.isArray(notif.items) ? notif.items : [], tables: notifTables },
      lastError: errs.length ? errs.join('; ') : null,
      lastRefreshErrors: errs,
      lastRefreshAtIso: new Date().toISOString(),
      loading: false,
      pushState: 'rest',
    };
    this._emit();
    return this._snapshot;
  }

  async close() { this._listeners.clear(); }
}

class StagingSocialFacade {
  constructor(backend) {
    this.backend = backend;
    this.client = new SocialClient({ baseUrl: backend.baseUrl, core: backend.core, reconnect: false });
    this._inboxLoaded = false;
  }

  getInbox(opts = {}) { return this.client.getInbox(opts); }
  getInboxSnapshot() {
    const s = this.client.getInboxSnapshot();
    return { ...s, loaded: this._inboxLoaded || Boolean(s.lastFetchAtIso) };
  }
  async fetchInbox(opts = {}) {
    const r = await this.client.getInbox(opts);
    this._inboxLoaded = true;
    return this.getInboxSnapshot();
  }
  getThread(networkId, opts) { return this.client.getThread(networkId, opts); }
  getThreadSnapshot() { return this.client.getSocialSnapshot().thread; }
  sendDm(arg1, arg2) { return this.client.sendDm(arg1, arg2); }
  sendDmToUsername(username, text, opts) { return this.client.sendDmToUsername(username, text, opts); }
  retrySendDm(prev, opts) { return this.client.retrySendDm(prev, opts); }
  markThreadRead(networkId, at) { return this.client.markThreadRead(networkId, at); }
  markAnnouncementsRead(at) { return this.client.markAnnouncementsRead(at); }
  listPeople(opts) { return this.client.listPeople(opts); }
  listPlayers(opts) { return this.client.listPlayers(opts); }
  getOnlineCount() { return this.client.getOnlineCount(); }
  listNotifications() { return this.client.listNotifications(); }
  markNotificationsSeen(ids) { return this.client.markNotificationsSeen(ids); }

  async resolvePerson(query) {
    const q = String(query || '').trim().replace(/^@/, '');
    if (!q) return { ok: false, error: 'person_required' };
    if (q.startsWith('369_') || q.startsWith('$')) return { ok: true, networkId: q, person: { networkId: q } };
    const pr = await this.client.listPeople();
    const people = pr && pr.ok && Array.isArray(pr.people) ? pr.people : [];
    let person = people.find(p => p && p.networkId === q) || people.find(p => p && p.username && p.username.toLowerCase() === q.toLowerCase()) || null;
    if (!person) {
      const lq = q.toLowerCase();
      person = people.find(p => p && p.name && String(p.name).toLowerCase() === lq) || null;
    }
    if (!person) return { ok: false, error: 'person_not_found', message: `Could not resolve "${q}" to a networkId via /social/people.` };
    return { ok: true, networkId: person.networkId, person, username: person.username, name: person.name };
  }

  async close() { try { await this.client.close('facade_close'); } catch (_) {} }
}

class RestSocialFacade {
  constructor(backend) {
    this.backend = backend;
    this.transport = backend.transport;
    this._inbox = { ok: true, self: null, contacts: [], threads: [], unread: 0, canSend: true, sendAvailableAt: null, sendAvailableAtIso: null, preferences: { mode: 'all', users: [] }, announcements: [], popup: null, loaded: false };
    this._thread = null;
    this._people = null;
    this._lastDmSendAt = new Map();
  }

  getInboxSnapshot() { return { ...this._inbox }; }

  async fetchInbox() { return this.getInbox(); }

  async getInbox(opts = {}) {
    if (opts.refresh === false) return this.getInboxSnapshot();
    try {
      const res = await this.transport.get('/api/369tables/social', { unbound: true, timeoutMs: 12000 });
      const j = res.json();
      if (res.status !== 200 || !j || !j.ok) {
        return { ...this.getInboxSnapshot(), ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status) };
      }
      const sendAt = j.sendAvailableAt !== undefined && j.sendAvailableAt !== null ? Number(j.sendAvailableAt) : null;
      this._inbox = {
        ok: true,
        status: res.status,
        self: j.self || null,
        contacts: Array.isArray(j.contacts) ? j.contacts.slice() : [],
        threads: Array.isArray(j.threads) ? j.threads.slice() : [],
        unread: Number(j.unread || 0),
        canSend: Boolean(j.canSend),
        sendAvailableAt: sendAt,
        sendAvailableAtIso: isoOrNull(sendAt),
        preferences: j.preferences || { mode: 'all', users: [] },
        announcements: Array.isArray(j.announcements) ? j.announcements.slice() : [],
        popup: j.popup || null,
        loaded: true,
        lastFetchAtIso: new Date().toISOString(),
      };
      return { ...this.getInboxSnapshot() };
    } catch (e) {
      return { ...this.getInboxSnapshot(), ok: false, error: 'network_error', message: String((e && e.message) || e) };
    }
  }

  getThreadSnapshot() { return this._thread; }

  async getThread(networkId, opts = {}) {
    if (!networkId || typeof networkId !== 'string') return { ok: false, error: 'networkId_required', local: true };
    const before = opts.before !== undefined && opts.before !== null ? '?before=' + encodeURIComponent(String(opts.before)) : '';
    try {
      const res = await this.transport.get('/api/369tables/social/thread/' + encodeURIComponent(networkId) + before, { unbound: true, timeoutMs: 12000 });
      const j = res.json();
      if (res.status !== 200 || !j || !j.ok || !Array.isArray(j.messages)) {
        return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), networkId };
      }
      const withdrawnIds = Array.isArray(j.withdrawnIds) ? j.withdrawnIds.slice() : [];
      const messages = filterWithdrawn(j.messages, withdrawnIds);
      this._thread = {
        networkId,
        person: j.person || null,
        messages,
        lastOwnMessageId: j.lastOwnMessageId !== undefined ? j.lastOwnMessageId : null,
        withdrawnIds,
        hasMore: Boolean(j.hasMore),
        fetchedAtIso: new Date().toISOString(),
      };
      return { ok: true, status: res.status, networkId, person: j.person || null, messages: messages.slice(), withdrawnIds, hasMore: Boolean(j.hasMore), lastOwnMessageId: this._thread.lastOwnMessageId };
    } catch (e) {
      return { ok: false, status: 0, error: 'network_error', message: String((e && e.message) || e), networkId };
    }
  }

  async sendDm(arg1 = {}, arg2) {
    let input, opts;
    if (typeof arg1 === 'string') { input = { to: arg1, text: arg2 }; opts = arguments[2] || {}; }
    else { input = arg1 || {}; opts = arg2 || {}; }
    const to = input.to;
    if (typeof to !== 'string' || !to) return { ok: false, error: 'to_required', local: true, postsSent: 0 };
    const norm = normalizeDmText(input.text);
    if (!norm.valid) {
      return { ok: false, error: norm.empty ? 'dm_text_empty' : 'dm_text_too_long', local: true, postsSent: 0, message: norm.empty ? 'Message is empty.' : `DM is too long (${norm.length}/4000 characters).` };
    }
    const requestId = input.requestId || opts.requestId || makeDmRequestId();
    const last = this._lastDmSendAt.get(to) || 0;
    const waitMs = Math.max(0, (last + 1100) - Date.now());
    if (waitMs > 0 && !opts.forcePacing) {
      return { ok: false, error: 'dm_pacing_wait', local: true, status: 0, postsSent: 0, retryAfterMs: waitMs, message: `Please wait ${(waitMs / 1000).toFixed(1)}s before sending another DM to this thread.` };
    }

    let res;
    try {
      res = await this.transport.post('/api/369tables/social/send', { to, text: norm.text, requestId }, { unbound: true, timeoutMs: 15000 });
    } catch (e) {
      return { ok: false, error: 'network_error_after_send', message: String((e && e.message) || e), status: 0, postsSent: 1, ambiguous: true, requestId, to, text: norm.text, retryableWithSameRequestId: true };
    }
    const j = res.json();
    if (res.status === 200 && j && j.ok && j.message) {
      this._lastDmSendAt.set(to, Date.now());
      return { ok: true, status: 200, message: j.message, id: j.message.id, requestId: j.message.requestId || requestId, sentRequestId: requestId, to, text: norm.text, postsSent: 1 };
    }
    const sendAvailableAt = j && j.sendAvailableAt !== undefined ? j.sendAvailableAt : null;
    return {
      ok: false,
      status: res.status,
      error: (j && j.error) || ('http_' + res.status),
      sendAvailableAt,
      sendAvailableAtIso: isoOrNull(sendAvailableAt),
      messageText: j && typeof j.error === 'string' ? j.error : null,
      raw: j,
      requestId,
      to,
      text: norm.text,
      postsSent: 1,
      retryableWithSameRequestId: res.status >= 500,
    };
  }

  async sendDmToUsername(username, text, opts = {}) {
    const r = await this.resolvePerson(username);
    if (!r.ok) return { ok: false, error: r.error || 'person_not_found', local: true, postsSent: 0, message: r.message };
    return this.sendDm({ to: r.networkId, text }, opts);
  }

  async retrySendDm(prev, opts = {}) {
    if (!prev || !prev.requestId) return { ok: false, error: 'no_previous_request_id', local: true, postsSent: 0 };
    return this.sendDm({ to: prev.to, text: prev.text !== undefined ? prev.text : opts.text, requestId: prev.requestId }, { ...opts, forcePacing: true });
  }

  async markThreadRead(networkId, at = Date.now()) {
    try {
      const res = await this.transport.post('/api/369tables/social/read', { networkId, at: Number(at) || Date.now() }, { unbound: true });
      const j = res.json();
      return { ok: Boolean(res.status === 200 && j && j.ok), status: res.status, raw: j };
    } catch (e) {
      return { ok: false, status: 0, error: 'network_error' };
    }
  }

  async markAnnouncementsRead(at = Date.now()) {
    return this.markThreadRead('broadcast', at);
  }

  async listPeople(opts = {}) {
    try {
      const res = await this.transport.get('/api/369tables/social/people', { unbound: true, timeoutMs: 12000 });
      const j = res.json();
      if (res.status !== 200 || !j || !Array.isArray(j.people)) return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), people: [] };
      this._people = j.people.slice();
      return { ok: true, status: res.status, people: this._people, count: this._people.length };
    } catch (e) {
      return { ok: false, status: 0, error: 'network_error', people: this._people || [] };
    }
  }

  async listPlayers({ q = '', offset = 0, withNetworkIds = true } = {}) {
    const params = [];
    if (q) params.push('q=' + encodeURIComponent(String(q).slice(0, 100)));
    if (offset) params.push('offset=' + encodeURIComponent(String(Math.max(0, Math.floor(Number(offset)) || 0))));
    const qs = params.length ? '?' + params.join('&') : '';
    try {
      const res = await this.transport.get('/api/369tables/notifications/players' + qs, { unbound: true, timeoutMs: 12000 });
      const j = res.json();
      if (res.status !== 200 || !j || !Array.isArray(j.players)) return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), players: [] };
      let players;
      if (withNetworkIds) {
        if (!this._people) await this.listPeople();
        const { mergePlayersWithPeople } = require('../social-core.cjs');
        players = mergePlayersWithPeople(j.players, this._people || []);
      } else {
        players = j.players.map(p => ({ username: p.username, displayName: p.displayName, online: Boolean(p.online), idle: Boolean(p.idle), networkId: null, hasNetworkId: false }));
      }
      return { ok: true, status: res.status, players, count: players.length, more: Boolean(j.more) };
    } catch (e) {
      return { ok: false, status: 0, error: 'network_error', message: String((e && e.message) || e), players: [] };
    }
  }

  async getOnlineCount() {
    try {
      const res = await this.transport.get('/api/369tables/notifications', { unbound: true });
      const j = res.json();
      return { ok: Boolean(res.status === 200 && j && j.ok), onlineCount: j ? j.onlineCount : null, status: res.status };
    } catch (_) {
      return { ok: false, error: 'network_error' };
    }
  }

  async listNotifications() {
    try {
      const res = await this.transport.get('/api/369tables/notifications', { unbound: true });
      const j = res.json();
      return { ok: Boolean(res.status === 200 && j && j.ok), status: res.status, items: j && Array.isArray(j.items) ? j.items : [], onlineCount: j ? j.onlineCount : null };
    } catch (e) {
      return { ok: false, error: 'network_error' };
    }
  }

  async markNotificationsSeen(ids) {
    try {
      const res = await this.transport.post('/api/369tables/notifications/seen', { ids: Array.isArray(ids) ? ids : [] }, { unbound: true });
      const j = res.json();
      return { ok: Boolean(res.status === 200 && j && j.ok), status: res.status };
    } catch (_) {
      return { ok: false, error: 'network_error' };
    }
  }

  async resolvePerson(query) {
    const q = String(query || '').trim().replace(/^@/, '');
    if (!q) return { ok: false, error: 'person_required' };
    if (q.startsWith('369_') || q.startsWith('$')) return { ok: true, networkId: q, person: { networkId: q } };
    const pr = await this.listPeople();
    const people = pr && pr.ok ? pr.people : (this._people || []);
    const person = people.find(p => p && p.networkId === q) || people.find(p => p && p.username && p.username.toLowerCase() === q.toLowerCase()) || people.find(p => p && p.name && String(p.name).toLowerCase() === q.toLowerCase());
    if (!person) return { ok: false, error: 'person_not_found', message: `Could not resolve "${q}" to a networkId.` };
    return { ok: true, networkId: person.networkId, person, username: person.username, name: person.name };
  }

  async close() { this._people = null; }
}

function bgBasePath(gameId) { return '/api/369tables/backgammon/' + encodeURIComponent(gameId); }
function chessBasePath(gameId) { return '/api/369tables/chess/games/' + encodeURIComponent(gameId); }

function makeRestGameHandle(kind, backend) {
  const transport = backend.transport;
  const isBg = kind === 'backgammon';
  const basePath = isBg ? bgBasePath : chessBasePath;
  const chat = makeTableChat(transport, () => handle.gameId, basePath);
  const store = { game: null, version: -1 };
  const listeners = new Set();
  const emit = info => { for (const fn of listeners) { try { fn(info); } catch (_) {} } };

  async function fetchGame(gameId) {
    const gid = gameId || handle.gameId;
    const res = await transport.get(basePath(gid), { unbound: true, timeoutMs: 15000 });
    const j = res.json();
    if (res.status !== 200 || !j || !j.game) {
      return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), message: (j && j.message) || null };
    }
    if (gid === handle.gameId) {
      store.game = j.game;
      store.version = Number(j.game.version);
    }
    return { ok: true, status: res.status, game: j.game };
  }

  async function postActionRaw(subpath, body) {
    const gid = handle.gameId;
    if (!gid) return { ok: false, error: 'no_game_id', local: true };
    let res;
    try {
      res = await transport.post(basePath(gid) + subpath, body, { unbound: true, timeoutMs: 15000 });
    } catch (e) {
      return { ok: false, error: 'network_error_after_post', message: String((e && e.message) || e), game: store.game };
    }
    const j = res.json();
    if (res.status === 200 && j && j.ok && j.game) {
      store.game = j.game;
      store.version = Number(j.game.version);
      emit({ game: store.game, version: store.version, source: 'rest_action' });
      return { ok: true, game: j.game, actionGame: j.game, raw: j, versionAfter: j.game.version };
    }
    return { ok: false, status: res.status, error: (j && j.error) || ('http_' + res.status), message: (j && typeof j.message === 'string' ? j.message : null), game: store.game, raw: j };
  }

  const handle = {
    kind,
    isRest: true,
    client: null,
    gameId: null,
    store,
    onState(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    isBound() { return false; },
    syncLabel() { return 'REST (u=refresh)'; },

    async load(gameId, opts = {}) {
      handle.gameId = gameId || handle.gameId;
      if (!handle.gameId) return { ok: false, error: 'game_id_required' };
      const r = await fetchGame(handle.gameId);
      if (r.ok) {
        handle.gameId = r.game.id || handle.gameId;
        store.game = r.game;
        store.version = Number(r.game.version);
      }
      return { ok: r.ok, game: store.game, error: r.error, message: r.message, status: r.status };
    },

    async _bgCreate(bodyOpts) {
      const built = buildBackgammonCreateBody(bodyOpts, makeRequestId(), bodyOpts.callerLabel || 'create');
      if (!built.ok) return { ...built, local: true, status: 0 };
      const body = built.body;
      let res;
      try {
        res = await transport.post('/api/369tables/backgammon', body, { unbound: true, timeoutMs: 20000 });
      } catch (e) {
        return { ok: false, error: 'network_error_on_create', message: String((e && e.message) || e), requestId: built.requestId };
      }
      const j = res.json();
      if (res.status !== 200 || !j || !j.ok || !j.game) {
        return { ok: false, status: res.status, error: (j && j.error) || 'create_failed', message: (j && j.message) || null, requestId: built.requestId };
      }
      handle.gameId = j.game.id;
      store.game = j.game;
      store.version = Number(j.game.version);
      emit({ game: store.game, version: store.version, source: 'create' });
      return { ok: true, gameId: handle.gameId, game: j.game, buyIn: j.game.buyIn, mode: j.game.mode, freePlay: j.game.freePlay, cubeRules: j.game.cubeRules || null, requestId: built.requestId, bodySent: body };
    },

    async createPracticeVsBot(opts = {}) {
      if (!isBg) return { ok: false, error: 'wrong_game_kind' };
      return this._bgCreate({ ...opts, mode: 'practice', bot: true, freePlay: true, lockZeroBuyIn: true, callerLabel: 'createPracticeVsBot' });
    },

    async create(opts = {}) {
      if (!isBg) return { ok: false, error: 'wrong_game_kind' };
      return this._bgCreate({ ...opts, callerLabel: 'create' });
    },

    async createPractice(opts = {}) {
      if (!isBg) return { ok: false, error: 'wrong_game_kind' };
      return this._bgCreate({ ...opts, mode: 'practice', bot: opts.bot === true, freePlay: true, callerLabel: 'createPractice' });
    },

    async createStandardVsBot(opts = {}) {
      const body = { variant: 'standard', minutes: 0, increment: 0, bot: true, freePlay: true };
      if (opts.color) body.color = opts.color;
      let res;
      try {
        res = await transport.post('/api/369tables/chess/games', body, { unbound: true, timeoutMs: 20000 });
      } catch (e) {
        return { ok: false, error: 'network_error_on_create_no_retry', message: String((e && e.message) || e) };
      }
      const j = res.json();
      if ((res.status !== 200 && res.status !== 201) || !j || !j.ok || !j.game) return { ok: false, status: res.status, error: (j && j.error) || 'create_failed', message: j && j.message };
      handle.gameId = j.game.id;
      store.game = j.game;
      store.version = Number(j.game.version);
      return { ok: true, gameId: handle.gameId, game: j.game, buyIn: 0, status: res.status };
    },

    async getState(opts = {}) {
      return fetchGame(opts.gameId || handle.gameId);
    },

    async roll(opts = {}) {
      if (opts.refresh !== false && store.game) await fetchGame(handle.gameId);
      const ver = opts.version !== undefined ? opts.version : (store.game && store.game.version);
      return postActionRaw('/roll', { version: ver });
    },

    async move(moveSpec = {}, opts = {}) {
      if (isBg) {
        if (opts.refresh !== false) await fetchGame(handle.gameId);
        const legal = (store.game && Array.isArray(store.game.legal)) ? store.game.legal : [];
        let { from, to, die } = moveSpec || {};
        if ((from === undefined || to === undefined || die === undefined) && legal[0]) {
          ({ from, to, die } = legal[0]);
        }
        if (from === undefined || to === undefined || die === undefined) return { ok: false, error: 'move_not_specified', game: store.game };
        if (legal.length && !legal.some(m => m.from === from && m.to === to && m.die === die)) {
          return { ok: false, error: 'illegal_move', local: true, message: 'Move is not in server legal list.', game: store.game };
        }
        const ver = opts.version !== undefined ? opts.version : (store.game && store.game.version);
        return postActionRaw('/move', { from, to, die, version: ver });
      }

      const parsed = typeof moveSpec === 'string' ? parseCoordinateMove(moveSpec) : (moveSpec || {});
      if (parsed.ok === false || !parsed.from || !parsed.to) return { ok: false, error: parsed.error || 'invalid_move_argument', message: 'Use coordinate notation like e2e4 (or e2e8q).', game: store.game };
      const fresh = await fetchGame(handle.gameId);
      const view = (fresh.ok && fresh.game) || store.game;
      if (!view) return { ok: false, error: 'state_fetch_failed', message: fresh.error };
      const legal = Array.isArray(view.legal) ? view.legal : [];
      const promo = String(parsed.promotion || '').toLowerCase();
      const legalMatch = legal.find(l => l.from === parsed.from && l.to === parsed.to && (promo ? String(l.promotion || '') === promo : true));
      if (legal.length && !legalMatch) return { ok: false, error: 'illegal_move', local: true, message: `Move ${parsed.from}${parsed.to} is not in server legal list.`, game: view };
      const body = { type: 'move', from: parsed.from, to: parsed.to, version: view.version };
      const pr = promo || (parsed.promotion ? String(parsed.promotion) : '');
      if (pr) body.promotion = pr;
      else if (legalMatch && legalMatch.promotion) body.promotion = legalMatch.promotion;
      const r = await postActionRaw('/action', body);
      if (!r.ok && (r.error === 'game_changed' || r.status === 409)) {
        await fetchGame(handle.gameId);
        r.message = 'Position changed on server (game_changed); board refreshed — try your move again.';
      }
      return r;
    },

    async double(opts = {}) {
      if (!isBg) return { ok: false, error: 'wrong_game_kind' };
      return this._bgCubePost('/double', opts);
    },
    async acceptDouble(opts = {}) {
      if (!isBg) return { ok: false, error: 'wrong_game_kind' };
      return this._bgCubePost('/accept', opts);
    },
    async declineDouble(opts = {}) {
      if (!isBg) return { ok: false, error: 'wrong_game_kind' };
      return this._bgCubePost('/decline', opts);
    },
    async cubeRespond(action, opts = {}) {
      if (!isBg) return { ok: false, error: 'wrong_game_kind' };
      if (action !== 'accept' && action !== 'decline') return { ok: false, error: 'invalid_cube_action', local: true, status: 0 };
      return this._bgCubePost('/' + action, opts);
    },

    async _bgCubePost(sub, opts = {}) {
      if (!handle.gameId) return { ok: false, error: 'no_game_id', local: true };
      if (opts.refresh !== false) { try { await fetchGame(handle.gameId); } catch (_) {} }
      const cur = store.game || {};
      if (sub === '/double' && cur.cubeRules && (opts.quote === undefined || opts.quote === null || opts.quote === '')) {
        return { ok: false, error: 'quote_required', local: true, status: 0, game: cur, message: 'Pass quote: cubePreview.key after explicit preview confirmation.' };
      }
      const body = { version: opts.version !== undefined ? opts.version : cur.version, requestId: opts.requestId || makeRequestId() };
      if (opts.quote !== undefined) body.quote = opts.quote;
      const r = await postActionRaw(sub, body);
      if (!r.ok && r.status === 409) {
        try { await fetchGame(handle.gameId); } catch (_) {}
        return { ...r, game: store.game, refreshedAfter409: true, cube: cubeState(store.game) };
      }
      return { ...r, cube: cubeState(r.game || store.game) };
    },

    async moveFirst(opts = {}) {
      if (isBg) return this.move({}, opts);
      const view = store.game;
      const first = view && Array.isArray(view.legal) && view.legal[0];
      if (!first) return { ok: false, error: 'no_legal_moves_available', game: view };
      return this.move({ from: first.from, to: first.to, promotion: first.promotion || '' }, opts);
    },

    async join(gameIdOrOpts = handle.gameId, maybeOpts = {}) {
      if (!isBg) {
        const gid = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || handle.gameId;
        if (gid) handle.gameId = gid;
        const fresh = await fetchGame(handle.gameId);
        if (!fresh.ok) return fresh;
        return postActionRaw('/action', { type: 'join', version: fresh.game.version });
      }
      const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? gameIdOrOpts : (maybeOpts || {});
      const gid = (typeof gameIdOrOpts === 'string' && gameIdOrOpts) || opts.gameId || handle.gameId;
      if (gid) handle.gameId = gid;
      const fresh = await fetchGame(handle.gameId);
      if (!fresh.ok) return fresh;
      const g = fresh.game;
      const body = {
        version: opts.version !== undefined ? opts.version : g.version,
        confirmBuyIn: opts.confirmBuyIn !== undefined ? opts.confirmBuyIn : (g.freePlay ? 0 : g.buyIn),
        confirmCrapsStake: opts.confirmCrapsStake !== undefined ? opts.confirmCrapsStake : (g.craps && Number.isInteger(g.craps.stake) ? g.craps.stake : 0),
      };
      if (opts.confirmCube !== undefined) body.confirmCube = opts.confirmCube;
      else if (g.cubeRules !== undefined && g.cubeRules !== null) body.confirmCube = g.cubeRules;
      const r = await postActionRaw('/join', body);
      if (!r.ok && r.status === 409) {
        try { await fetchGame(handle.gameId); } catch (_) {}
        return { ...r, game: store.game, refreshedAfter409: true };
      }
      return r;
    },

    async resign(opts = {}) {
      if (!isBg) return postActionRaw('/action', { type: 'resign', version: store.game && store.game.version });
      const r = await postActionRaw('/resign', { version: opts.version !== undefined ? opts.version : (store.game && store.game.version) });
      if (!r.ok && r.status === 409) { await fetchGame(handle.gameId).catch(() => {}); return { ...r, game: store.game }; }
      return r;
    },
    async cancel(opts = {}) {
      if (!isBg) return postActionRaw('/action', { type: 'cancel', version: store.game && store.game.version });
      const r = await postActionRaw('/cancel', { version: opts.version !== undefined ? opts.version : (store.game && store.game.version) });
      if (!r.ok && r.status === 409) { await fetchGame(handle.gameId).catch(() => {}); return { ...r, game: store.game }; }
      return r;
    },
    getChat: (opts) => chat.getChat(opts),
    sendChat: (text, opts) => chat.sendChat(text, opts),
    getChatSnapshot: () => chat.getSnapshot(),
    async close() { listeners.clear(); },
  };

  return handle;
}

function makeStagingGameHandle(kind, backend, client) {
  const isBg = kind === 'backgammon';
  const basePath = isBg ? bgBasePath : chessBasePath;
  const chat = makeTableChat(backend.transport, () => client.gameId, basePath);
  const listeners = new Set();
  const onStateChanged = info => { for (const fn of listeners) { try { fn(info); } catch (_) {} } };
  client.on('state-changed', onStateChanged);

  const handle = {
    kind,
    isRest: false,
    client,
    get gameId() { return client.gameId; },
    set gameId(v) { client.gameId = v; },
    store: { get game() { return client.store && client.store.game; }, get version() { return client.store ? client.store.version : -1; } },
    onState(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    isBound() { try { return Boolean(client.isBound()); } catch (_) { return false; } },
    syncLabel() { return client.isBound() ? 'bound (push)' : 'poll/unbound'; },

    async load(gameId, opts = {}) {
      const gid = gameId || client.gameId;
      if (!gid) return { ok: false, error: 'game_id_required' };
      const wantPush = opts.connectPush !== undefined ? Boolean(opts.connectPush) : handle.defaultConnectPush !== false;
      if (wantPush) {
        try {
          if (!client.push || !['open', 'ready'].includes(client.push.state)) {
            await client.connectPush({ waitReady: true, timeoutMs: opts.pushTimeoutMs || 8000 });
          }
        } catch (_) {}
        try {
          await client.bind(gid, { focus: true, waitForPushMs: 1500 });
        } catch (_) {}
      } else {

        client.gameId = gid;
        if (client.store && client.store.gameId !== gid) {
          try { client._resetStoreForNewGame(gid); } catch (_) {}
        }
      }
      try {
        const g = await client.getState({ gameId: gid, forceUnbound: !client.isBound() });
        return { ok: Boolean(g), game: client.store.game || g, error: null };
      } catch (e) {
        return { ok: false, error: e.code || 'state_fetch_failed', message: String((e && e.message) || e), status: e.status || 0, game: client.store.game || null };
      }
    },

    async _ensurePushForCreate(opts = {}) {
      if (opts.connectPush === false) return;
      try {
        if (!client.push || !['open', 'ready'].includes(client.push.state)) {
          try { await client.connectPush({ waitReady: true, timeoutMs: opts.pushTimeoutMs || 8000 }); } catch (_) {}
        }
      } catch (_) {}
    },

    async createPracticeVsBot(opts = {}) {
      if (!isBg) return { ok: false, error: 'wrong_game_kind' };
      await this._ensurePushForCreate(opts);
      try {
        const bindOpt = opts.connectPush === false ? false : opts.bind;
        const r = await client.createPracticeVsBot({ waitForPushMs: 1500, ...opts, bind: bindOpt });
        return { ...r, game: r.game || (client.store && client.store.game) || r.createdGame || null };
      } catch (e) {
        return { ok: false, error: 'create_exception', message: String((e && e.message) || e) };
      }
    },

    async create(opts = {}) {
      if (!isBg) return { ok: false, error: 'wrong_game_kind' };
      await this._ensurePushForCreate(opts);
      try {
        const bindOpt = opts.connectPush === false ? false : opts.bind;
        const r = await client.create({ ...opts, bind: bindOpt });
        return { ...r, game: r.game || (client.store && client.store.game) || r.createdGame || null };
      } catch (e) {
        return { ok: false, error: 'create_exception', message: String((e && e.message) || e) };
      }
    },

    async createPractice(opts = {}) {
      if (!isBg) return { ok: false, error: 'wrong_game_kind' };
      await this._ensurePushForCreate(opts);
      try {
        const bindOpt = opts.connectPush === false ? false : opts.bind;
        const r = await client.createPractice({ ...opts, bind: bindOpt });
        return { ...r, game: r.game || (client.store && client.store.game) || r.createdGame || null };
      } catch (e) {
        return { ok: false, error: 'create_exception', message: String((e && e.message) || e) };
      }
    },

    async createStandardVsBot(opts = {}) {
      if (isBg) return { ok: false, error: 'wrong_game_kind' };
      try {
        if (!client.push || !['open', 'ready'].includes(client.push.state)) {
          try { await client.connectPush({ waitReady: true, timeoutMs: opts.pushTimeoutMs || 8000 }); } catch (_) {}
        }
      } catch (_) {}
      try {
        const r = await client.createStandardVsBot(opts);
        return { ...r, game: r.game || (client.store && client.store.game) || r.createdGame || null };
      } catch (e) {
        return { ok: false, error: 'create_exception', message: String((e && e.message) || e) };
      }
    },

    async getState(opts = {}) {
      try {
        const g = await client.getState(opts);
        return { ok: true, game: g || client.store.game };
      } catch (e) {
        return { ok: false, error: e.code || 'get_state_failed', message: String((e && e.message) || e), status: e.status || 0, game: client.store.game || null };
      }
    },

    async roll(opts = {}) {
      try {
        const r = await client.roll(opts);
        return { ...r, game: r.game || (client.store && client.store.game), error: r.ok ? null : r.error };
      } catch (e) {
        return { ok: false, error: 'roll_exception', message: String((e && e.message) || e), game: client.store.game || null };
      }
    },

    async move(moveSpec = {}, opts = {}) {
      try {
        const r = await client.move(moveSpec, opts);
        return { ...r, game: r.game || (client.store && client.store.game), error: r.ok ? null : r.error };
      } catch (e) {
        return { ok: false, error: 'move_exception', message: String((e && e.message) || e), game: client.store.game || null };
      }
    },

    async double(opts = {}) {
      if (!isBg) return { ok: false, error: 'wrong_game_kind' };
      try { const r = await client.double(opts); return { ...r, game: r.game || client.store.game, error: r.ok ? null : r.error }; }
      catch (e) { return { ok: false, error: 'double_exception', message: String((e && e.message) || e), game: client.store.game || null }; }
    },
    async acceptDouble(opts = {}) {
      if (!isBg) return { ok: false, error: 'wrong_game_kind' };
      try { const r = await client.acceptDouble(opts); return { ...r, game: r.game || client.store.game, error: r.ok ? null : r.error }; }
      catch (e) { return { ok: false, error: 'accept_exception', message: String((e && e.message) || e), game: client.store.game || null }; }
    },
    async declineDouble(opts = {}) {
      if (!isBg) return { ok: false, error: 'wrong_game_kind' };
      try { const r = await client.declineDouble(opts); return { ...r, game: r.game || client.store.game, error: r.ok ? null : r.error }; }
      catch (e) { return { ok: false, error: 'decline_exception', message: String((e && e.message) || e), game: client.store.game || null }; }
    },
    async cubeRespond(action, opts = {}) {
      if (!isBg) return { ok: false, error: 'wrong_game_kind' };
      try { const r = await client.cubeRespond(action, opts); return { ...r, game: r.game || client.store.game, error: r.ok ? null : r.error }; }
      catch (e) { return { ok: false, error: 'cube_action_exception', message: String((e && e.message) || e), game: client.store.game || null }; }
    },

    async moveFirst(opts = {}) {
      try {
        const r = isBg ? await client.moveFirst(opts) : await client.moveFirst(opts);
        return { ...r, game: r.game || (client.store && client.store.game), error: r.ok ? null : r.error };
      } catch (e) {
        return { ok: false, error: 'move_exception', message: String((e && e.message) || e), game: client.store.game || null };
      }
    },

    async join(gameIdOrOpts = client.gameId, maybeOpts = {}) {
      try {
        const opts = (gameIdOrOpts && typeof gameIdOrOpts === 'object') ? gameIdOrOpts : { ...(maybeOpts || {}), gameId: gameIdOrOpts };
        const r = isBg ? await client.join(opts) : await client.join(opts.gameId || client.gameId || {});
        return { ...r, game: r.game || (client.store && client.store.game), error: r.ok ? null : r.error };
      } catch (e) {
        return { ok: false, error: 'join_exception', message: String((e && e.message) || e) };
      }
    },

    async resign(opts = {}) {
      try { const r = await client.resign(opts); return { ...r, game: r.game || client.store.game }; }
      catch (e) { return { ok: false, error: e.code || 'resign_failed', message: String((e && e.message) || e) }; }
    },
    async cancel(opts = {}) {
      try { const r = await client.cancel(opts); return { ...r, game: r.game || client.store.game }; }
      catch (e) { return { ok: false, error: e.code || 'cancel_failed', message: String((e && e.message) || e) }; }
    },

    getChat: (opts) => chat.getChat(opts),
    sendChat: (text, opts) => chat.sendChat(text, opts),
    getChatSnapshot: () => chat.getSnapshot(),

    async close(reason = 'handle_close') {
      listeners.clear();
      client.removeListener('state-changed', onStateChanged);
      try { await client.close(reason); } catch (_) {}
    },
  };

  return handle;
}

const CHESS_MULTI_STAGING_ONLY_MSG = 'Chess-Multi TTY handle is staging-only (http://127.0.0.1:3701); current server is ';
const CHESS_MULTI_STAGING_ONLY_ERR = 'chess_multi_staging_only';

function makeChessMultiStagingOnlyHandle(baseUrl) {
  const msg = CHESS_MULTI_STAGING_ONLY_MSG + baseUrl + ' (0 POSTs sent).';
  const fail = () => Promise.resolve({
    ok: false, error: CHESS_MULTI_STAGING_ONLY_ERR, message: msg,
    status: 0, local: true, postsSent: 0, stagingOnly: true,
  });
  const handle = {
    kind: 'chess-multi',
    ok: false,
    error: CHESS_MULTI_STAGING_ONLY_ERR,
    message: msg,
    stagingOnly: true,
    isRest: false,
    client: null,
    gameId: null,
    store: { game: null, version: -1 },
    defaultConnectPush: false,
    onState: () => () => {},
    on() {}, off() {}, removeListener() {},
    isBound: () => false,
    syncLabel: () => 'staging-only (' + baseUrl + ')',
    legalNow: () => [],
    legalTargets: () => [],
    isPawnPromotion: () => false,
    unbind: () => false,
    unbindChat: () => {},
    getChatSnapshot: () => ({ messages: [], canSend: false }),
    async close() { return { ok: true, stagingOnly: true, postsSent: 0 }; },
  };
  for (const m of [
    'createPracticeVsBot', 'create', 'createPractice', 'open', 'load', 'show', 'getState', 'list',
    'move', 'moveFirst', 'join', 'resign', 'cancel', 'cleanupGame',
    'bindChat', 'getChat', 'sendChat', 'bind',
  ]) handle[m] = fail;
  return handle;
}

function makeChessMultiHandle(backend, client, opts = {}) {
  const ownsClient = opts.ownsClient !== false;
  const listeners = new Set();
  const notify = info => { for (const fn of listeners) { try { fn(info); } catch (_) {} } };
  if (client && typeof client.on === 'function') {
    client.on('state', notify);
  }

  function errWrap(err, fallbackCode, gameFallback) {
    return {
      ok: false,
      error: (err && (err.code || err.error)) || fallbackCode,
      message: String((err && err.message) || err),
      status: (err && err.status) || 0,
      game: gameFallback !== undefined ? gameFallback : ((client && client.store && client.store.game) || null),
    };
  }

  const handle = {
    kind: 'chess-multi',
    isRest: false,
    client,
    ownsClient,
    defaultConnectPush: opts.connectPush !== false,
    get gameId() { return client.gameId; },
    set gameId(v) { client.gameId = v; },
    get loginCount() { return client.loginCount || 0; },
    get chatStore() { return client.chatStore || null; },
    store: {
      get game() { return client.store && client.store.game; },
      get version() { return client.store ? client.store.version : -1; },
      get gameId() { return client.store ? client.store.gameId : client.gameId; },
    },

    onState(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    on(ev, fn) { if (client && typeof client.on === 'function') client.on(ev, fn); return handle; },
    off(ev, fn) { if (client && typeof client.removeListener === 'function') client.removeListener(ev, fn); return handle; },
    removeListener(ev, fn) { if (client && typeof client.removeListener === 'function') client.removeListener(ev, fn); return handle; },
    isBound(gameId) { try { return Boolean(client.isBound(gameId)); } catch (_) { return false; } },
    syncLabel() { try { return client.isBound() ? 'bound (push)' : 'poll/unbound'; } catch (_) { return 'poll/unbound'; } },

    async _ensurePushForCreate(createOpts = {}) {
      const wantPush = createOpts.connectPush !== undefined ? Boolean(createOpts.connectPush) : handle.defaultConnectPush !== false;
      if (!wantPush) return;
      try {
        if (!client.push || !['open', 'ready'].includes(client.push.state)) {
          await client.connectPush({ waitReady: true, timeoutMs: createOpts.pushTimeoutMs || 8000 });
        }
      } catch (_) {}
    },

    async createPracticeVsBot(createOpts = {}) {
      try {
        await handle._ensurePushForCreate(createOpts);
        const noPush = createOpts.connectPush === false || (createOpts.connectPush === undefined && handle.defaultConnectPush === false);
        const r = await client.createPracticeVsBot({ ...createOpts, ...(noPush ? { connectPush: false, ensurePush: false } : {}) });
        return { ...r, game: r.game || (client.store && client.store.game) || r.createdGame || null, error: r.ok ? null : r.error };
      } catch (e) { return errWrap(e, 'create_exception'); }
    },

    async create(createOpts = {}) {
      try {
        await handle._ensurePushForCreate(createOpts);
        const r = await client.create(createOpts);
        return { ...r, game: r.game || (client.store && client.store.game) || null, error: r.ok ? null : r.error };
      } catch (e) { return errWrap(e, 'create_exception'); }
    },

    async createPractice(createOpts = {}) {
      try {
        await handle._ensurePushForCreate(createOpts);
        const noPush = createOpts.connectPush === false || (createOpts.connectPush === undefined && handle.defaultConnectPush === false);
        const r = await client.createPractice({ ...createOpts, ...(noPush ? { connectPush: false, ensurePush: false } : {}) });
        return { ...r, game: r.game || (client.store && client.store.game) || null, error: r.ok ? null : r.error };
      } catch (e) { return errWrap(e, 'create_exception'); }
    },

    async open(gameIdOrOpts = null, maybeOpts = {}) {
      try {
        const r = await client.open(gameIdOrOpts, maybeOpts);
        return { ...r, game: r.game || (client.store && client.store.game) || null, error: r.ok ? null : (r.error || 'open_failed') };
      } catch (e) { return errWrap(e, 'open_exception'); }
    },

    async load(gameId, loadOpts = {}) {
      const gid = gameId || client.gameId;
      const wantPush = loadOpts.connectPush !== undefined ? Boolean(loadOpts.connectPush) : handle.defaultConnectPush !== false;
      return handle.open(gid, { ...loadOpts, connectPush: wantPush });
    },

    async show(gameIdOrOpts = null, maybeOpts = {}) {
      try {
        const r = await client.show(gameIdOrOpts, maybeOpts);
        return { ...r, game: r.game || (client.store && client.store.game) || null };
      } catch (e) { return errWrap(e, 'show_exception'); }
    },

    async getState(getOpts = {}) {
      try {
        const g = await client.getState(getOpts);
        return { ok: true, game: g || (client.store && client.store.game) || null };
      } catch (e) { return errWrap(e, 'get_state_failed'); }
    },

    async list(listOpts = {}) {
      try { return await client.list(listOpts); } catch (e) { return errWrap(e, 'list_exception'); }
    },

    async join(gameIdOrOpts = null, maybeOpts = {}) {
      try {
        const r = await client.join(gameIdOrOpts, maybeOpts);
        return { ...r, game: r.game || (client.store && client.store.game) || null, error: r.ok ? null : r.error };
      } catch (e) { return errWrap(e, 'join_exception'); }
    },

    async move(...args) {
      try {
        const r = await client.move(...args);
        return { ...r, game: r.game || (client.store && client.store.game) || null, error: r.ok ? null : r.error };
      } catch (e) { return errWrap(e, 'move_exception'); }
    },

    async moveFirst(moveOpts = {}) {
      try {
        const r = await client.moveFirst(moveOpts);
        return { ...r, game: r.game || (client.store && client.store.game) || null, error: r.ok ? null : r.error };
      } catch (e) { return errWrap(e, 'move_exception'); }
    },

    legalNow(viewOrFrom, fromArg) {
      if (viewOrFrom === undefined) return client.legalNow();
      if (fromArg !== undefined) return client.legalNow(viewOrFrom, fromArg);
      return client.legalNow(viewOrFrom);
    },

    legalTargets(from, view) {
      return view === undefined ? client.legalTargets(from) : client.legalTargets(from, view);
    },

    isPawnPromotion(view, from, to) {
      return isPawnPromotion(view || (client.store && client.store.game), from, to);
    },

    async resign(resignOpts = {}) {
      try {
        const r = await client.resign(resignOpts);
        return { ...r, game: r.game || (client.store && client.store.game) || null, error: r.ok ? null : r.error };
      } catch (e) { return errWrap(e, 'resign_failed'); }
    },

    async cancel(cancelOpts = {}) {
      try {
        const r = await client.cancel(cancelOpts);
        return { ...r, game: r.game || (client.store && client.store.game) || null, error: r.ok ? null : r.error };
      } catch (e) { return errWrap(e, 'cancel_failed'); }
    },

    async cleanupGame(cleanupOpts = {}) {
      const gid = cleanupOpts.gameId || client.gameId;
      if (!gid) return { ok: false, error: 'no_game_id', local: true, status: 0 };
      try {
        if (client.store && client.store.gameId !== gid) {
          if (typeof client._resetStoreForNewGame === 'function') client._resetStoreForNewGame(gid);
        }
        client.gameId = gid;
        if (client.store) client.store.gameId = gid;
        try { await client.getState({ gameId: gid, forceUnbound: true, source: 'handle_cleanup_pre_get' }); } catch (_) {}
        const r = await client.cleanupGame({ ...cleanupOpts, gameId: gid });
        let finalG = (client.store && client.store.game) || r.game || null;
        try {
          const f = await client.fetchAuthoritativeGame(gid);
          if (f && f.game) finalG = f.game;
        } catch (_) {}
        const finished = Boolean(finalG && finalG.status === 'finished');
        return {
          ...r,
          ok: Boolean(r.ok && finished),
          status: finalG ? finalG.status : r.status,
          game: finalG,
          gameStillActive: !finished,
          ...(finished ? {} : { error: r.error || 'game_still_active_after_cleanup' }),
        };
      } catch (e) { return errWrap(e, 'cleanup_failed'); }
    },

    async bindChat(gameIdOrOpts, maybeOpts) {
      try {
        const isObj = gameIdOrOpts && typeof gameIdOrOpts === 'object';
        const gid = isObj ? (gameIdOrOpts.gameId || client.gameId) : (gameIdOrOpts || client.gameId);
        const cOpts = isObj ? gameIdOrOpts : (maybeOpts || {});
        const r = await client.bindChat(gid, cOpts);
        return { canSend: client.chatStore ? client.chatStore.canSend : undefined, ...r };
      } catch (e) { return errWrap(e, 'bind_chat_failed', null); }
    },

    async getChat(chatOpts = {}) {
      try {
        const opts = typeof chatOpts === 'string' ? { gameId: chatOpts } : (chatOpts || {});
        const r = await client.getChat(opts);
        return { canSend: client.chatStore ? client.chatStore.canSend : undefined, ...r };
      } catch (e) { return errWrap(e, 'get_chat_failed', null); }
    },

    async sendChat(text, chatOpts = {}) {
      try {
        const opts = typeof chatOpts === 'string' ? { gameId: chatOpts } : (chatOpts || {});
        const r = await client.sendChat(text, opts);
        return { canSend: client.chatStore ? client.chatStore.canSend : undefined, ...r };
      } catch (e) { return errWrap(e, 'send_chat_failed', null); }
    },

    getChatSnapshot() {
      const cs = client.chatStore || {};
      return { messages: Array.isArray(cs.messages) ? cs.messages.slice() : [], canSend: Boolean(cs.canSend), bound: Boolean(cs.bound) };
    },

    bind(gameId, bindOpts) { return client.bind(gameId, bindOpts); },
    unbind() { try { return client.unbind(); } catch (_) { return false; } },

    async close(reason = 'chess_multi_handle_close') {
      listeners.clear();
      if (client && typeof client.removeListener === 'function') client.removeListener('state', notify);
      try { if (typeof handle.unbind === 'function') handle.unbind(); } catch (_) {}
      if (ownsClient) {
        try { await client.close(reason); } catch (_) {}
      }
    },
  };

  return handle;
}

function isBlackjackLifecycleCloseArg(arg) {
  return typeof arg === 'string' || Boolean(arg && typeof arg === 'object' && (arg.lifecycle === true || arg.dispose === true || arg.shutdown === true));
}

function makeBlackjackStagingOnlyHandle(baseUrl) {
  const msg = 'Blackjack TTY handle is staging-only (http://127.0.0.1:3701); current server is ' + baseUrl + ' (0 POSTs sent).';
  const fail = () => Promise.resolve({ ok: false, error: 'blackjack_staging_only', message: msg, status: 0, local: true, postsSent: 0, stagingOnly: true });
  const handle = {
    kind: 'blackjack', ok: false, error: 'blackjack_staging_only', message: msg, stagingOnly: true, isRest: false,
    client: null, gameId: null, store: { game: null, version: -1 }, defaultConnectPush: false,
    onState: () => () => {}, on() {}, off() {}, removeListener() {}, isBound: () => false,
    syncLabel: () => 'staging-only (' + baseUrl + ')', unbind: () => false,
    getChatSnapshot: () => ({ messages: [], canSend: false }),
    async close(arg) { return isBlackjackLifecycleCloseArg(arg) || arg === undefined ? { ok: true, stagingOnly: true, postsSent: 0, closed: true } : fail(); },
    async dispose() { return { ok: true, stagingOnly: true, postsSent: 0, closed: true }; },
  };
  for (const m of ['list', 'create', 'open', 'load', 'show', 'getState', 'join', 'buyin', 'bet', 'clearBet', 'clear', 'deal', 'hit', 'stand', 'double', 'split', 'chat', 'sendChat', 'getChat', 'bindChat', 'leave', 'closeTable', 'closeOp', 'cleanupGame']) handle[m] = fail;
  handle.close = async (arg) => isBlackjackLifecycleCloseArg(arg) ? handle.dispose(arg) : fail();
  return handle;
}

function makeBlackjackHandle(backend, client, opts = {}) {
  const ownsClient = Boolean(opts.ownsClient);
  const listeners = new Set();
  const notify = info => { for (const fn of listeners) { try { fn(info); } catch (_) {} } };
  if (client && typeof client.on === 'function') client.on('state', notify);
  function errWrap(err, fallbackCode) {
    return { ok: false, error: (err && (err.error || err.code)) || fallbackCode, message: String((err && (err.message || err.error)) || err), status: (err && err.status) || 0, game: (client && client.store && client.store.game) || null };
  }
  function wrapR(r) { return { ...r, game: (r && r.game) || (client.store && client.store.game) || null, error: r && r.ok ? null : ((r && (r.error || r.message)) || null) }; }
  async function ensureIdentity() {
    if (client && (client.me === null || client.me === undefined || client.admin === null || client.admin === undefined) && typeof client.list === 'function') {
      try { await client.list({ bind: false, ensurePush: false }); } catch (_) {}
    }
  }
  async function teardown(reason = 'blackjack_handle_close') {
    for (const fn of Array.from(listeners)) void fn;
    listeners.clear();
    try { if (client && typeof client.removeListener === 'function') client.removeListener('state', notify); } catch (_) {}
    try { if (client && typeof client.unbind === 'function') client.unbind(); } catch (_) {}
    if (ownsClient && client) {
      try { if (typeof client.dispose === 'function') await client.dispose(String(reason)); else await client.close(String(reason)); } catch (_) {}
    }
    return { ok: true, closed: true, postsSent: 0 };
  }
  const handle = {
    kind: 'blackjack', isRest: false, client, ownsClient,
    defaultConnectPush: opts.connectPush !== false,
    get gameId() { return client.gameId; }, set gameId(v) { client.gameId = v; },
    get loginCount() { return (client && client.loginCount) || 0; },
    get chatStore() { return client.chatStore || null; },
    store: {
      get game() { return client.store && client.store.game; },
      get version() { return client.store ? client.store.version : -1; },
      get gameId() { return client.store ? client.store.gameId : client.gameId; },
    },
    onState(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    on(ev, fn) { if (client && typeof client.on === 'function') client.on(ev, fn); return handle; },
    off(ev, fn) { if (client && typeof client.removeListener === 'function') client.removeListener(ev, fn); return handle; },
    removeListener(ev, fn) { if (client && typeof client.removeListener === 'function') client.removeListener(ev, fn); return handle; },
    isBound(gid) { try { return Boolean(client.isBound(gid)); } catch (_) { return false; } },
    syncLabel() { try { return client.isBound() ? 'bound (push)' : 'poll/unbound'; } catch (_) { return 'poll/unbound'; } },
    unbind() { try { return client.unbind(); } catch (_) { return false; } },
    bind(gid, o) { return client.bind(gid, o); },
    mySeat: v => client.mySeat(v || handle.store.game),
    mySeatIndex: v => client.mySeatIndex(v || handle.store.game),
    isMyTurn: v => client.isMyTurn(v || handle.store.game),
    turnInfo: v => client.turnInfo(v || handle.store.game),
    bindingStatus: () => client.bindingStatus(),
    setMe: id => client.setMe(id),

    async list(o = {}) { try { return await client.list(o); } catch (e) { return errWrap(e, 'list_exception'); } },
    async create(o = {}) {
      try {
        await handle._ensurePushForCreate(o);
        const r = await client.create(o);
        await ensureIdentity();
        return wrapR(r);
      } catch (e) { return errWrap(e, 'create_exception'); }
    },
    async open(gidOrOpts = null, maybeOpts = {}) {
      try {
        const r = await client.open(gidOrOpts, maybeOpts);
        await ensureIdentity();
        return wrapR(r);
      } catch (e) { return errWrap(e, 'open_exception'); }
    },
    async load(gid, o = {}) { return handle.open(gid || client.gameId, o); },
    async show(gidOrOpts = null, maybeOpts = {}) {
      const o = (gidOrOpts && typeof gidOrOpts === 'object') ? gidOrOpts : { ...(maybeOpts || {}), gameId: gidOrOpts || client.gameId };
      return handle.getState({ ...o, forceUnbound: true });
    },
    async getState(o = {}) {
      try { const g = await client.getState(o); return { ok: true, game: g || (client.store && client.store.game) || null }; }
      catch (e) { return errWrap(e, 'get_state_failed'); }
    },
    async join(a = {}, b) { try { return wrapR(await (b !== undefined ? client.join(a, b) : client.join(a))); } catch (e) { return errWrap(e, 'join_exception'); } },
    async buyin(a, b) { try { return wrapR(await (b !== undefined ? client.buyin(a, b) : client.buyin(a))); } catch (e) { return errWrap(e, 'buyin_exception'); } },
    async bet(a, b) { try { return wrapR(await (b !== undefined ? client.bet(a, b) : client.bet(a))); } catch (e) { return errWrap(e, 'bet_exception'); } },
    async clearBet(o = {}) { try { return wrapR(await client.clearBet(o)); } catch (e) { return errWrap(e, 'clear_exception'); } },
    async clear(o = {}) { return handle.clearBet(o); },
    async deal(o = {}) { try { return wrapR(await client.deal(o)); } catch (e) { return errWrap(e, 'deal_exception'); } },
    async hit(o = {}) { try { return wrapR(await client.hit(o)); } catch (e) { return errWrap(e, 'hit_exception'); } },
    async stand(o = {}) { try { return wrapR(await client.stand(o)); } catch (e) { return errWrap(e, 'stand_exception'); } },
    async double(o = {}) { try { return wrapR(await client.double(o)); } catch (e) { return errWrap(e, 'double_exception'); } },
    async split(o = {}) { try { return wrapR(await client.split(o)); } catch (e) { return errWrap(e, 'split_exception'); } },
    async chat(t, o) { try { return wrapR(await (o !== undefined ? client.chat(t, o) : client.chat(t))); } catch (e) { return errWrap(e, 'chat_exception'); } },
    async leave(o = {}) { try { return wrapR(await client.leave(o)); } catch (e) { return errWrap(e, 'leave_exception'); } },
    async closeTable(o = {}) { try { return wrapR(await client.closeTable(o)); } catch (e) { return errWrap(e, 'close_table_exception'); } },
    async closeOp(o = {}) { return handle.closeTable(o); },
    async cleanupGame(o = {}) { try { return await client.cleanupGame(o); } catch (e) { return errWrap(e, 'cleanup_exception'); } },
    async bindChat(a, b) { try { return await client.bindChat(a, b); } catch (e) { return errWrap(e, 'bind_chat_failed'); } },
    async getChat(o = {}) { try { return await client.getChat(o); } catch (e) { return errWrap(e, 'get_chat_failed'); } },
    async sendChat(t, o = {}) { try { return await client.sendChat(t, o); } catch (e) { return errWrap(e, 'send_chat_failed'); } },
    getChatSnapshot() { const cs = client.chatStore || {}; return { messages: Array.isArray(cs.messages) ? cs.messages.slice() : [], canSend: Boolean(cs.canSend) }; },
    async _ensurePushForCreate(co = {}) {
      const want = co.connectPush !== undefined ? Boolean(co.connectPush) : handle.defaultConnectPush !== false;
      if (!want) return;
      try { if (!client.push || !['open', 'ready'].includes(client.push.state)) await client.connectPush({ waitReady: true, timeoutMs: co.pushTimeoutMs || 8000 }); } catch (_) {}
    },

    async close(arg) {
      if (!isBlackjackLifecycleCloseArg(arg)) return handle.closeTable(arg || {});
      return teardown(arg);
    },
    async dispose(reason = 'blackjack_handle_dispose') { return teardown(reason); },
  };
  return handle;
}

function createBackend(opts = {}) {
  const serverUrl = opts.server || opts.baseUrl || 'https://369tables.app';
  const u = new URL(serverUrl);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`server URL must use http or https (got ${u.protocol})`);
  if (u.username || u.password) throw new Error('server URL must not embed credentials');
  const origin = u.origin;
  const loopback = isLoopbackHostname(u.hostname);
  if (!loopback && u.protocol !== 'https:') {
    throw new Error(`non-loopback server URL must use https:// (got ${origin}); refusing before opening any socket`);
  }

  const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
  const allowHosts = [u.hostname.toLowerCase()];
  const allowPorts = [port];
  const cookieFile = opts.cookieFile || require('path').join(require('path').resolve(opts.configDir || require('./config.cjs').defaultConfigDir()), 'cookies.json');

  const core = new ClientCore({
    baseUrl: origin,
    cookieFile,
    allowHosts,
    allowPorts,
    allowLive: !loopback,
    timeoutMs: opts.timeoutMs || 15000,
    onRequestLog: opts.onRequestLog || null,
  });

  const transport = core.transport;
  const session = core.session;
  const jar = core.jar;
  const isStaging = origin === STAGING_ORIGIN;
  let lobbyFacade = null;
  let socialFacade = null;
  let openGames = new Set();
  let _loginPromise = null;
  let _closed = false;

  const backend = {
    baseUrl: origin,
    origin,
    isStaging,
    isLoopback: loopback,
    configDir: opts.configDir ? require('path').resolve(opts.configDir) : null,
    cookieFile,
    core,
    transport: core.transport,
    session: core.session,
    jar: core.jar,

    get loginCount() { return core.transport.stats.loginCount || 0; },
    loginPostsOnWire() { return core.transport.stats.byKey['POST /api/369tables/login'] || 0; },

    async restoreOnly(o = {}) {
      return core.checkSession(o);
    },
    checkSession(o = {}) { return core.checkSession(o); },

    async loginExplicit(username, password, o = {}) {
      if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password) {
        return { ok: false, httpStatus: 0, status: 0, error: 'username_and_password_required', formatted: 'Enter both username and password.', loginCount: this.loginCount };
      }
      if (_loginPromise) return _loginPromise;
      _loginPromise = (async () => {
        let r;
        try {
          r = await core.transport.post('/api/369tables/login', { username: username.trim(), password }, { timeoutMs: o.timeoutMs || 15000 });
        } catch (e) {
          const info = { ok: false, httpStatus: 0, status: 0, error: 'network_error', message: String((e && e.message) || e), loginCount: backend.loginCount };
          info.formatted = formatLoginError(info);
          return info;
        }
        const j = r.json();
        jar.load();
        if (r.status === 200 && j && j.ok && jar.hasSession()) {
          const s = await session.restore();
          if (s && s.ok) {
            return {
              ok: true,
              status: 'ok',
              httpStatus: r.status,
              account: s.account || j.account || null,
              loginStatus: r.status,
              sessionStatus: s.httpStatus,
              loginCount: backend.loginCount,
              loginRewardsGranted: j.loginReward || j.rewards || null,
            };
          }
          const info = {
            ok: false, httpStatus: s ? s.httpStatus || 0 : 0, status: s ? s.httpStatus || 0 : 0,
            error: (s && s.error) || 'session_check_failed_after_login',
            message: 'Session cookie issued, but GET /session did not confirm.',
            loginCount: backend.loginCount,
          };
          info.formatted = formatLoginError(info);
          return info;
        }

        const err = (j && j.error) || (r.status === 0 ? 'network_error' : 'login_failed');
        const info = {
          ok: false,
          httpStatus: r.status,
          status: r.status,
          error: err,
          message: (j && (j.message || j.detail)) || null,
          retryAfter: (r.headers && r.headers['retry-after']) || (j && (j.retryAfter ?? j.retry_after)) || null,
          until: (j && (j.until || j.availableAt || j.timeoutUntil)) || null,
          body: j,
          loginCount: backend.loginCount,
        };
        info.formatted = formatLoginError(info);
        try { session.markNeedsAuth(r.status, err); } catch (_) {}
        return info;
      })().finally(() => { _loginPromise = null; });
      return _loginPromise;
    },

    async logout({ revoke = true } = {}) {
      for (const h of Array.from(openGames)) {
        try { await h.close('logout'); } catch (_) {}
        openGames.delete(h);
      }
      if (lobbyFacade) { try { await lobbyFacade.close(); } catch (_) {} lobbyFacade = null; }
      if (socialFacade) { try { await socialFacade.close(); } catch (_) {} socialFacade = null; }
      const r = await core.logout({ revoke });
      return { ...r, loginCount: backend.loginCount };
    },

    getLobby() {
      if (!lobbyFacade) lobbyFacade = isStaging ? new StagingLobbyFacade(backend) : new RestLobbyFacade(backend);
      return lobbyFacade;
    },

    getSocial() {
      if (!socialFacade) socialFacade = isStaging ? new StagingSocialFacade(backend) : new RestSocialFacade(backend);
      return socialFacade;
    },

    openBackgammon({ connectPush = true } = {}) {
      const h = isStaging
        ? makeStagingGameHandle('backgammon', backend, new BackgammonClient({ baseUrl: STAGING_ORIGIN, core: core, reconnect: false }))
        : makeRestGameHandle('backgammon', backend);
      h.defaultConnectPush = connectPush;
      openGames.add(h);
      const origClose = h.close.bind(h);
      h.close = async (reason = 'wrapper_close') => {
        openGames.delete(h);
        return origClose(reason);
      };
      return h;
    },

    openChess({ connectPush = true } = {}) {
      const h = isStaging
        ? makeStagingGameHandle('chess', backend, new ChessClient({ baseUrl: STAGING_ORIGIN, core: core, reconnect: false }))
        : makeRestGameHandle('chess', backend);
      h.defaultConnectPush = connectPush;
      openGames.add(h);
      const origClose = h.close.bind(h);
      h.close = async (reason = 'wrapper_close') => {
        openGames.delete(h);
        return origClose(reason);
      };
      return h;
    },

    openChessMulti({ connectPush = true } = {}) {
      if (!isStaging) return makeChessMultiStagingOnlyHandle(origin);
      const client = new ChessMultiClient({
        baseUrl: STAGING_ORIGIN,
        transport: backend.transport,
        session: backend.session,
        reconnect: false,
      });
      const h = makeChessMultiHandle(backend, client, { ownsClient: true, connectPush });
      h.defaultConnectPush = connectPush;
      openGames.add(h);
      const origClose = h.close.bind(h);
      h.close = async (reason = 'wrapper_close') => {
        openGames.delete(h);
        return origClose(reason);
      };
      return h;
    },

    getChessMulti(opts = {}) {
      if (!backend._sharedChessMultiHandle) {
        const h = backend.openChessMulti(opts);
        if (!isStaging) return h;
        backend._sharedChessMultiHandle = h;
        const origClose = h.close.bind(h);
        h.close = async (reason = 'shared_handle_close') => {
          backend._sharedChessMultiHandle = null;
          return origClose(reason);
        };
      }
      return backend._sharedChessMultiHandle;
    },

    openBlackjack({ connectPush = true, client = null } = {}) {
      if (!isStaging && !client) return makeBlackjackStagingOnlyHandle(origin);
      const c = client || new BlackjackClient({ baseUrl: STAGING_ORIGIN, transport: backend.transport, session: backend.session, reconnect: false });
      const h = makeBlackjackHandle(backend, c, { ownsClient: Boolean(client ? false : true), connectPush });
      h.defaultConnectPush = connectPush;
      openGames.add(h);
      const origClose = h.close.bind(h);
      h.close = (arg) => {
        if (!isBlackjackLifecycleCloseArg(arg)) return origClose(arg);
        openGames.delete(h);
        return origClose(arg);
      };
      const origDispose = h.dispose.bind(h);
      h.dispose = (reason) => { openGames.delete(h); return origDispose(reason); };
      return h;
    },
    getBlackjack(opts = {}) {
      if (!backend._sharedBlackjackHandle) {
        const h = backend.openBlackjack(opts);
        if (h && h.stagingOnly) return h;
        backend._sharedBlackjackHandle = h;
      }
      return backend._sharedBlackjackHandle;
    },

    async openExistingGame(kind, gameId, opts = {}) {
      if (kind === 'backgammon') {
        const h = backend.openBackgammon(opts);
        await h.load(gameId, { connectPush: opts.connectPush !== false });
        return h;
      }
      if (kind === 'chess') {
        const h = backend.openChess(opts);
        await h.load(gameId, { connectPush: opts.connectPush !== false });
        return h;
      }
      if (kind === 'blackjack') {
        const h = backend.openBlackjack(opts);
        if (h && h.ok === false && h.stagingOnly) return h;
        await h.open(gameId, { connectPush: opts.connectPush !== false });
        return h;
      }
      if (kind === 'chess-multi') {
        const h = backend.openChessMulti(opts);
        if (h && h.ok === false && h.stagingOnly) return h;
        await h.open(gameId, { connectPush: opts.connectPush !== false });
        return h;
      }
      throw new Error(`unsupported game kind for TTY: ${kind}`);
    },

    async close() {
      if (_closed) return;
      _closed = true;
      for (const h of Array.from(openGames)) {
        try { await h.close('backend_close'); } catch (_) {}
      }
      openGames.clear();
      if (lobbyFacade) { try { await lobbyFacade.close(); } catch (_) {} lobbyFacade = null; }
      if (socialFacade) { try { await socialFacade.close(); } catch (_) {} socialFacade = null; }
    },
  };

  return backend;
}

module.exports = {
  createBackend,
  STAGING_ORIGIN,
  isLoopbackHostname,
  makeChessMultiHandle,
  makeChessMultiStagingOnlyHandle,
  makeBlackjackHandle,
  makeBlackjackStagingOnlyHandle,
  formatChatError: (r) => (r && (r.message || r.error)) || 'error',
};
