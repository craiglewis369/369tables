'use strict';

const { cleanText, truncateVisible, padVisible, composeGrid, borderBox, visibleWidth, wrapPlain } = require('../ansi.cjs');
const {resolveRenderOpts, leftRight, screenHeader, composeScreenGrid} = require('./common.cjs');

const LOBBY_PANES = ['tables', 'mygames', 'dm', 'players', 'notices'];
const PANE_TITLES = {
  tables: 'Waiting tables',
  mygames: 'My games / Your turn',
  dm: 'DM + Announcements',
  players: 'Players',
  notices: 'Notifications',
};

function rowKey(g) {
  return String((g && (g.key || g.id)) || '');
}

function splitKeyKindId(g) {
  if (!g) return { kind: '', id: '' };
  const key = String(g.key || g.id || '');
  const colon = key.indexOf(':');
  let kind = String(g.kind || (colon > 0 ? key.slice(0, colon) : ''));
  let id = colon > 0 ? key.slice(colon + 1) : key;
  if (kind && key.startsWith(kind + ':')) id = key.slice(kind.length + 1);
  else if (g.url && !id) {
    const m = /\/(chess|backgammon)\/(?:#([^\s?]+)|games\/([^\s?]+))/.exec(String(g.url));
    if (m) { kind = kind || m[1]; id = m[2] || m[3] || ''; }
  }
  return { kind, id };
}

function buildLobbyPanes(state = {}) {
  const tables = Array.isArray(state.waitingTables) ? state.waitingTables.filter(Boolean) : [];
  const yourTurn = Array.isArray(state.yourTurnGames) ? state.yourTurnGames.filter(Boolean) : [];
  const active = Array.isArray(state.activeGames) ? state.activeGames.filter(Boolean) : [];
  const seen = new Set();
  const mygames = [];
  for (const g of yourTurn) {
    const k = rowKey(g) || JSON.stringify(g.label || '');
    if (!seen.has(k)) { seen.add(k); mygames.push({ ...g, yourTurn: true }); }
  }
  for (const g of active) {
    const k = rowKey(g) || JSON.stringify(g.label || '');
    if (!seen.has(k)) { seen.add(k); mygames.push(g); }
  }
  const threads = Array.isArray(state.threads) ? state.threads.filter(Boolean).map(t => ({ itemKind: 'thread', thread: t })) : [];
  const anns = Array.isArray(state.announcements) ? state.announcements.filter(Boolean).map(a => ({ itemKind: 'announcement', ann: a })) : [];
  const dm = threads.concat(anns);
  const players = Array.isArray(state.players) ? state.players.filter(Boolean) : [];
  const notifItems = Array.isArray(state.notifications)
    ? state.notifications
    : (state.notifications && Array.isArray(state.notifications.items) ? state.notifications.items : []);
  const notices = notifItems.filter(Boolean);
  return { tables, mygames, dm, players, notices };
}

function windowSlice(arr, sel, winSize) {
  const n = arr.length;
  const w = Math.max(0, winSize);
  if (w === 0) return { slice: [], start: 0 };
  if (n <= w) return { slice: arr.slice(), start: 0 };
  const start = Math.max(0, Math.min(n - w, sel >= w ? sel - w + 1 : 0));
  return { slice: arr.slice(start, start + w), start };
}

function tableBadges(t) {
  const b = [];
  if (t.mine) b.push('mine');
  if (t.practice) b.push('prac');
  else if (t.freePlay || Number(t.buyIn) === 0) b.push('free');
  if (Number(t.buyIn) > 0) b.push('buy:' + t.buyIn);
  return b.join(',');
}

function formatWaitingRow(t, w, p, isSel) {
  const title = cleanText(t.title || t.kind || 'Table');
  const se = `${t.seated !== undefined ? t.seated : '?'}/${t.capacity !== undefined ? t.capacity : '?'}`;
  const meta = `[${tableBadges(t)}]`;
  const kindTag = t.kind && title.toLowerCase() !== String(t.kind).toLowerCase() ? ` ${cleanText(t.kind)}` : '';

  const plain = `${se} ${title}${kindTag} ${meta}`;
  const line = truncateVisible(plain, w);
  return isSel && p && !p.noColor ? p.sel(line) : line;
}

function formatMyGameRow(g, w, p, isSel) {
  const turn = g.yourTurn || g.yourTurn === true;
  const label = cleanText(g.label || g.title || g.key || g.id || 'game');
  const tag = turn ? '[YOUR TURN] ' : '[game] ';
  const text = tag + label;
  if (turn) {
    const t = truncateVisible(text, w);
    return p && !p.noColor ? (isSel ? p.sel(p.warn(t)) : p.warn(t)) : t;
  }
  return isSel && p && !p.noColor ? p.sel(truncateVisible(text, w)) : truncateVisible(text, w);
}

function formatDmItem(row, w, p, isSel) {
  let text;
  if (row.itemKind === 'announcement') {
    const a = row.ann || {};
    text = 'ANN: ' + cleanText(a.title || a.text || a.body || a.message || 'announcement');
  } else {
    const t = row.thread || {};
    const person = t.person || {};
    const name = cleanText(person.name || person.displayName || person.username || t.username || 'contact');
    const last = t.last && typeof t.last === 'object' ? t.last.text : (t.last !== undefined ? t.last : '');
    const unread = Number(t.unread || 0);
    text = (unread > 0 ? `*(${unread}) ` : '') + name + (last ? ': ' + cleanText(last) : '');
  }
  const s = truncateVisible(text, w);
  return isSel && p && !p.noColor ? p.sel(s) : s;
}

function formatPlayerRow(pl, w, p, isSel) {
  const st = pl.idle ? 'idle' : (pl.online ? 'online' : 'offline');
  const name = cleanText(pl.displayName || pl.name || pl.username || '?');
  const user = pl.username && name !== pl.username ? ` @${cleanText(pl.username)}` : '';
  const text = `${name}${user} [${st}]`;
  const s = truncateVisible(text, w);
  if (isSel && p && !p.noColor) return p.sel(s);
  if (pl.online && !pl.idle && p && !p.noColor) return p.good(s);
  return s;
}

function formatNoticeRow(n, w, p, isSel) {
  const kind = cleanText(n.kind || 'note');
  const title = cleanText(n.title || n.text || n.label || n.key || 'notification');
  const text = (n.read ? '  ' : '* ') + `[${kind}] ` + title;
  const s = truncateVisible(text, w);
  return isSel && p && !p.noColor ? p.sel(s) : s;
}

function renderPaneBox(paneKey, panes, state, width, height, o, formatFn) {
  const { ascii, p } = o;
  const arr = panes[paneKey] || [];
  const focused = (state.focus || 'tables') === paneKey;
  const sel = (state.selected && state.selected[paneKey]) || 0;
  const rawWin = Math.max(0, height - 2);
  const winSize = arr.length > rawWin ? Math.max(1, rawWin - 1) : rawWin;
  const { slice, start } = windowSlice(arr, sel, winSize);
  const rows = slice.map((item, i) => {
    const idx = start + i;
    const isCur = focused && idx === sel;
    const prefix = (focused ? (isCur ? '> ' : '  ') : (isCur ? '* ' : '  '));
    const innerW = Math.max(1, width - 2 - prefix.length);
    return prefix + formatFn(item, innerW, p, isCur);
  });
  if (!arr.length) {
    rows.push(p.muted ? p.muted('  (none)') : '  (none)');
  } else if (arr.length > rawWin) {
    rows.push(truncateVisible(`  (${Math.min(sel + 1, arr.length)}/${arr.length})`, width - 2));
  }
  const title = `${focused ? '▸ ' : ''}${PANE_TITLES[paneKey]} (${arr.length})`;
  const boxTitle = o.ascii ? `${focused ? '> ' : ''}${PANE_TITLES[paneKey]} (${arr.length})` : title;
  return borderBox(rows, width, height, { title: boxTitle, ascii, p });
}

function renderCompactLobby(state, panes, o) {
  const { cols, ascii, p } = o;
  const lines = [];
  const user = cleanText((state.account && (state.account.username || state.account.displayName)) || 'unknown');
  const bank = state.bank ? `${state.bank.balance} ${state.bank.currency || ''}`.trim() : 'n/a';
  lines.push(leftRight(p.title('369 TABLES - Lobby (compact)'), `[${p.theme}]`, cols));
  lines.push(truncateVisible(`User: ${user} | Bank: ${bank} | Online: ${state.onlineCount ?? '?'}`, cols));
  lines.push('');
  lines.push(truncateVisible(`Focus: ${state.focus || 'tables'} (Tab changes pane; Enter opens)`, cols));
  const curPanes = buildLobbyPanes(state);
  for (const pk of LOBBY_PANES) {
    lines.push(`== ${PANE_TITLES[pk]} (${curPanes[pk].length}) ==`);
    for (let i = 0; i < Math.min(3, curPanes[pk].length); i++) {
      lines.push(`  ${cleanText(JSON.stringify(curPanes[pk][i])).slice(0, Math.max(10, cols - 4))}`);
    }
  }
  lines.push('arrows/jk move · Tab pane · r refresh · Enter open · q quit');
  return composeScreenGrid(lines, cols, o.rows, o.ascii);
}

function renderLobby(state = {}, opts = {}) {
  const o = resolveRenderOpts(opts);
  const { cols, rows, ascii, p } = o;
  const panes = buildLobbyPanes(state);
  if (cols < 64 || rows < 20) {
    return renderCompactLobby(state, panes, o);
  }

  const acct = state.account || {};
  const uname = cleanText(acct.username || acct.displayName || 'unknown');
  const dname = cleanText(acct.displayName || '');
  const userLabel = dname && dname !== uname ? `${dname} (@${uname})` : uname;
  const bankBal = state.bankBalance !== null && state.bankBalance !== undefined
    ? state.bankBalance
    : (state.bank && state.bank.balance !== undefined ? state.bank.balance : 'n/a');
  const currency = state.bank && state.bank.currency ? state.bank.currency : 'credits';
  const online = state.onlineCount !== undefined && state.onlineCount !== null ? state.onlineCount : '?';
  const unreadDm = state.unreadDm !== undefined && state.unreadDm !== null ? state.unreadDm : (state.unread || 0);

  const lines = [];
  lines.push(...screenHeader('Lobby', '', o, p).slice(0, 1));

  const userPart = p.accent ? p.accent(`User: ${userLabel}`) : `User: ${userLabel}`;
  const bankPart = `Bank: ${bankBal} ${currency}`;
  const onPart = `Online: ${online}`;
  const dmPart = `DM unread: ${unreadDm}`;
  const header2 = truncateVisible(`${userPart} | ${bankPart} | ${onPart} | ${dmPart}`, cols);
  lines.push(header2);

  lines.push(p.muted ? p.muted(truncateVisible(`Your-turn: ${panes.mygames.filter(g => g.yourTurn).length} · Active: ${panes.mygames.length} · Waiting: ${panes.tables.length} · ${state.serverUrl || ''}`, cols)) : `Your-turn: ${panes.mygames.length}`);

  const footerLines = 3;
  const mainH = Math.max(6, rows - 3 - footerLines);
  const leftW = Math.floor(cols / 2);
  const rightW = cols - leftW;

  const hTables = Math.max(5, Math.floor(mainH * 0.46));
  const hMine = Math.max(3, mainH - hTables);
  const leftBox1 = renderPaneBox('tables', panes, state, leftW, hTables, o, formatWaitingRow);
  const leftBox2 = renderPaneBox('mygames', panes, state, leftW, hMine, o, formatMyGameRow);
  const leftAll = leftBox1.concat(leftBox2).slice(0, mainH);
  while (leftAll.length < mainH) leftAll.push(' '.repeat(leftW));

  const remH = mainH;
  const hDm = Math.max(5, Math.round(remH * 0.38));
  const hPl = Math.max(4, Math.round(remH * 0.28));
  const hNo = Math.max(3, remH - hDm - hPl);

  let sumR = hDm + hPl + hNo;
  const hNoFixed = hNo + (remH - sumR);
  const rightB1 = renderPaneBox('dm', panes, state, rightW, hDm, o, formatDmItem);
  const rightB2 = renderPaneBox('players', panes, state, rightW, hPl, o, formatPlayerRow);
  const rightB3 = renderPaneBox('notices', panes, state, rightW, hNoFixed >= 3 ? hNoFixed : 3, o, formatNoticeRow);
  const rightAll = rightB1.concat(rightB2).concat(rightB3).slice(0, mainH);
  while (rightAll.length < mainH) rightAll.push(' '.repeat(rightW));

  for (let i = 0; i < mainH; i++) {
    lines.push(padVisible(leftAll[i], leftW) + padVisible(rightAll[i], rightW));
  }

  const status = cleanText(state.loading ? (state.statusLine || 'Refreshing lobby...') : (state.statusLine || (state.lastError || 'Ready.')));
  if (state.joinConfirm) {
    const jc = state.joinConfirm;
    const box = [
      truncateVisible(`Table: ${cleanText(jc.title || 'Backgammon')} (${jc.id}) mode=${jc.mode || '?'}`, cols - 4),
      truncateVisible(`Buy-in / join amount: ${jc.buyIn} | Your balance before: ${jc.balance === null || jc.balance === undefined ? '?' : jc.balance} | after: ${jc.balanceAfter === null || jc.balanceAfter === undefined ? '?' : jc.balanceAfter}`, cols - 4),
      jc.cubeRules ? truncateVisible(`confirmCube echo: ${JSON.stringify(jc.cubeRules).slice(0, cols - 22)}`, cols - 4) : 'Cube: off',
      jc.loading ? 'Checking table & balance...' : (jc.joining ? 'Joining (POST /join)...' : '[y] Confirm join   [n / Esc] Cancel (no join POST)'),
    ];
    if (jc.error) box.splice(3, 0, truncateVisible(`Error: ${cleanText(jc.error)}`, cols - 4));
    const bh = Math.min(rows - 4, box.length + 2);
    const bStart = Math.max(3, Math.floor((rows - bh) / 2));
    const bordered = borderBox(box, cols, bh, { title: 'Confirm buy-in table join', ascii, p });
    for (let i = 0; i < bordered.length && bStart + i < lines.length; i++) {
      lines[bStart + i] = bordered[i];
    }
  }
  if (state.createInput) {
    const box = borderBox([
      `Fixed buy-in amount (1..100000): ${state.createInput.value || ''}_`,
      'Enter: create fixed buy-in cube game (confirmBuyIn = buyIn) · Esc: cancel',
    ], cols, 4, { title: 'Create fixed buy-in cube game', ascii, p });
    lines[5] = box[0]; lines[6] = box[1]; lines[7] = box[2]; lines[8] = box[3];
  }

  lines.push(truncateVisible(`Status: ${status}`, cols));
  lines.push(truncateVisible('arrows Enter r:ref b:BG c:Chess o:Solitaire M:ChessM D:Dominoes x:BJ ?:help', cols));
  lines.push(truncateVisible('s:Stratego g:Aggr j:RJ f:fix1 F:fix B:Bank d/m:DM p:Plr t:theme q:quit', cols));

  return composeScreenGrid(lines, cols, rows, (typeof ascii !== "undefined" ? ascii : o.ascii));
}

function createLobbyScreen(ctx) {
  const { backend } = ctx;
  const social = backend.getSocial();
  const lobbyFacade = backend.getLobby();

  const state = {
    account: null,
    bank: null,
    bankBalance: null,
    onlineCount: null,
    unreadDm: 0,
    waitingTables: [],
    activeGames: [],
    yourTurnGames: [],
    threads: [],
    announcements: [],
    players: [],
    notifications: { items: [] },
    focus: 'tables',
    selected: { tables: 0, mygames: 0, dm: 0, players: 0, notices: 0 },
    statusLine: 'Loading lobby...',
    lastError: null,
    loading: false,
    serverUrl: backend.baseUrl,
    joinConfirm: null,
    createInput: null,
  };

  let _refreshPromise = null;
  let _closing = false;

  function syncFromSnapshots() {
    const ls = lobbyFacade.getSnapshot();
    state.account = ls.account || state.account;
    state.bank = ls.bank || state.bank;
    state.bankBalance = ls.bankBalance !== undefined ? ls.bankBalance : state.bankBalance;
    state.onlineCount = ls.onlineCount !== undefined && ls.onlineCount !== null ? ls.onlineCount : state.onlineCount;
    state.waitingTables = ls.waitingTables || [];
    state.activeGames = ls.activeGames || [];
    state.yourTurnGames = ls.yourTurnGames || [];
    state.notifications = ls.notifications || { items: [] };
    const isnap = social.getInboxSnapshot();
    if (isnap) {
      state.threads = isnap.threads || [];
      state.announcements = isnap.announcements || [];
      state.unreadDm = Number(isnap.unread || 0);
      lobbyFacade.setUnreadDm(state.unreadDm);
    }
    clampSelections();
  }

  function clampSelections() {
    const panes = buildLobbyPanes(state);
    for (const pk of LOBBY_PANES) {
      const max = Math.max(0, panes[pk].length - 1);
      if (!Number.isFinite(state.selected[pk]) || state.selected[pk] < 0) state.selected[pk] = 0;
      if (state.selected[pk] > max) state.selected[pk] = max;
    }
  }

  async function refresh({ force = true, quiet = false } = {}) {
    if (_closing) return state;
    if (_refreshPromise) return _refreshPromise;
    if (!quiet) {
      state.loading = true;
      state.statusLine = 'Refreshing lobby, DMs, and players...';
      ctx.requestRender();
    }
    _refreshPromise = (async () => {
      try {
        const tasks = [
          lobbyFacade.refresh({ force }),
          social.getInbox({ forceRefresh: force }).then(r => r, e => ({ ok: false, error: String(e && e.message || e) })),
          social.listPlayers({ withNetworkIds: true }).then(r => r, e => ({ ok: false, error: String(e && e.message || e) })),
        ];
        const [ls, inboxR, plR] = await Promise.all(tasks);
        syncFromSnapshots();
        if (plR && plR.ok !== false && Array.isArray(plR.players)) {
          state.players = plR.players.slice();
        }
        const errs = [];
        if (state.lastError || (ls && ls.lastRefreshErrors && ls.lastRefreshErrors.length)) {
          errs.push(...((ls && ls.lastRefreshErrors) || [state.lastError]).filter(Boolean));
        }
        if (inboxR && inboxR.ok === false) errs.push('inbox: ' + (inboxR.error || 'error'));
        if (plR && plR.ok === false) errs.push('players: ' + (plR.error || 'error'));
        state.lastError = errs.length ? errs.join('; ') : null;
        const unread = state.unreadDm || 0;
        state.statusLine = `Updated ${new Date().toISOString().slice(11, 19)} · waiting ${state.waitingTables.length} · your-turn ${buildLobbyPanes(state).mygames.filter(g => g.yourTurn).length} · unread DM ${unread}${errs.length ? ' · some panels had errors (see help/?)' : ''}`;
        clampSelections();
      } catch (e) {
        state.lastError = String((e && e.message) || e);
        state.statusLine = 'Refresh failed: ' + state.lastError;
      } finally {
        state.loading = false;
        _refreshPromise = null;
        ctx.requestRender();
      }
      return state;
    })();
    return _refreshPromise;
  }

  const unsubLobby = lobbyFacade.onChange ? lobbyFacade.onChange(() => {
    if (!_closing && !state.loading) { syncFromSnapshots(); ctx.requestRender(); }
  }) : null;

  async function openSelected() {
    const pk = state.focus;
    const panes = buildLobbyPanes(state);
    const list = panes[pk] || [];
    const item = list[state.selected[pk]];
    if (!item) { state.statusLine = 'Nothing selected in this pane.'; ctx.requestRender(); return; }

    if (pk === 'tables') {
      const { kind, id } = splitKeyKindId(item);
      if (!id || (kind !== 'backgammon' && kind !== 'chess' && kind !== 'aggravation' && kind !== 'rolling-jokers' && kind !== 'dominoes' && kind !== 'stratego' && kind !== 'solitaire' && kind !== 'chess-multi' && kind !== 'blackjack')) {
        state.statusLine = `Table kind "${kind || '?'}" is not supported in TTY v0.1 (open in web).`;
        ctx.requestRender();
        return;
      }
      if (kind === 'blackjack') { ctx.openGame('blackjack', id, { joinable: true }); return; }
      if (!item.mine) {
        const buyIn = Number(item.buyIn || 0);
        const isFree = Boolean(item.practice || item.freePlay || buyIn === 0);
        if (isFree) {
          ctx.openGame(kind, id, { joinable: true });
          return;
        }
        if (kind !== 'backgammon') {
          state.statusLine = 'Buy-in join confirm is implemented for Backgammon tables (use web for others).';
          ctx.requestRender();
          return;
        }

        state.joinConfirm = {
          id, kind, title: item.title || item.kind || 'Backgammon', mode: item.mode || '',
          buyIn, balance: state.bankBalance, balanceAfter: (state.bankBalance !== null && state.bankBalance !== undefined ? state.bankBalance - buyIn : null),
          cubeRules: null, confirmBuyIn: buyIn, handle: null, loading: true, joining: false, error: null,
        };
        state.statusLine = 'Confirm buy-in join: review amount and balance before/after.';
        ctx.requestRender();
        try {
          const handle = backend.openBackgammon({ connectPush: false });
          if (state.joinConfirm) state.joinConfirm.handle = handle;
          const loaded = await handle.load(id, { connectPush: false });
          const g = loaded && loaded.game;
          const bal = await fetchFreshBalance();
          if (!state.joinConfirm || state.joinConfirm.id !== id) {
            try { await handle.close('join_confirm_superseded'); } catch (_) {}
            return;
          }
          if (g) {
            const cb = g.freePlay ? 0 : (Number.isInteger(Number(g.buyIn)) ? Number(g.buyIn) : buyIn);
            state.joinConfirm = {
              ...state.joinConfirm, handle,
              buyIn: cb, confirmBuyIn: cb, mode: g.mode || state.joinConfirm.mode,
              cubeRules: g.cubeRules || null, balance: bal,
              balanceAfter: bal !== null && bal !== undefined ? bal - cb : null,
              loading: false,
            };
          } else {
            state.joinConfirm.loading = false;
            state.joinConfirm.error = 'Could not load table: ' + ((loaded && (loaded.error || loaded.message)) || 'error');
          }
        } catch (e) {
          if (state.joinConfirm) { state.joinConfirm.loading = false; state.joinConfirm.error = String((e && e.message) || e); }
        }
        ctx.requestRender();
        return;
      }
      ctx.openGame(kind, id);
      return;
    }

    if (pk === 'mygames') {
      const { kind, id } = splitKeyKindId(item);
      if (id && (kind === 'backgammon' || kind === 'chess' || kind === 'aggravation' || kind === 'rolling-jokers' || kind === 'dominoes' || kind === 'stratego' || kind === 'solitaire' || kind === 'chess-multi')) {
        ctx.openGame(kind, id);
      } else {
        state.statusLine = `Cannot open game key "${rowKey(item)}" in TTY (kind ${kind || '?'}).`;
        ctx.requestRender();
      }
      return;
    }

    if (pk === 'dm') {
      if (item.itemKind === 'announcement') {
        state.statusLine = 'Marking announcements read...';
        ctx.requestRender();
        const r = await social.markAnnouncementsRead();
        state.statusLine = r && r.ok ? 'Announcements marked read.' : `Announcements mark-read returned ${r ? (r.error || r.status) : 'error'}.`;
        await refresh({ quiet: true });
        return;
      }
      const t = item.thread || {};
      const person = t.person || {};
      const networkId = person.networkId || t.networkId;
      ctx.openDmThread({ networkId, person, username: person.username, name: person.name || person.username });
      return;
    }

    if (pk === 'players') {
      await openDmWithPlayer(item);
      return;
    }

    if (pk === 'notices') {

      state.statusLine = 'Opening notification...';
      ctx.requestRender();
      if (item.id && !item.read) {
        try { await social.markNotificationsSeen([item.id]); } catch (_) {}
      }
      const { kind, id } = splitKeyKindId(item);
      let gKind = kind, gId = id;
      if (!gId && item.url) {
        const m = /\/(backgammon|chess)\/(?:#|games\/)?([A-Za-z0-9_-]{6,})/.exec(String(item.url));
        if (m) { gKind = m[1]; gId = m[2]; }
      }
      if (gId && (gKind === 'backgammon' || gKind === 'chess')) {
        ctx.openGame(gKind, gId);
      } else {
        await refresh({ quiet: true });
        state.statusLine = 'Notification marked seen (non-destructive).';
        ctx.requestRender();
      }
      return;
    }
  }

  async function openDmWithPlayer(pl) {
    if (!pl) return;
    let networkId = pl.networkId || null;
    if (!networkId) {
      state.statusLine = `Resolving networkId for @${pl.username || ''}...`;
      ctx.requestRender();
      const r = await social.resolvePerson(pl.username || pl.displayName || pl.name);
      if (r && r.ok) networkId = r.networkId;
    }
    if (!networkId) {
      state.statusLine = `Could not resolve @${pl.username || '?'} to networkId for DM.`;
      ctx.requestRender();
      return;
    }
    ctx.openDmThread({
      networkId,
      person: { networkId, username: pl.username, name: pl.displayName || pl.name || pl.username },
      username: pl.username,
      name: pl.displayName || pl.name || pl.username,
    });
  }

  function moveCursor(delta) {
    const panes = buildLobbyPanes(state);
    const arr = panes[state.focus] || [];
    if (!arr.length) return;
    const next = Math.max(0, Math.min(arr.length - 1, (state.selected[state.focus] || 0) + delta));
    state.selected[state.focus] = next;
    ctx.requestRender();
  }

  function moveFocus(delta) {
    const idx = LOBBY_PANES.indexOf(state.focus);
    const next = (idx + delta + LOBBY_PANES.length) % LOBBY_PANES.length;
    state.focus = LOBBY_PANES[next];
    clampSelections();
    ctx.requestRender();
  }

  async function fetchFreshBalance() {
    try {
      const res = await backend.transport.get('/api/poker/bank', { unbound: true, timeoutMs: 10000 });
      const j = res && typeof res.json === 'function' ? res.json() : null;
      if (res && res.status === 200 && j && j.ok && j.bank && j.bank.balance !== undefined) return Number(j.bank.balance);
    } catch (_) {}
    return state.bankBalance;
  }

  async function confirmJoinYes() {
    const jc = state.joinConfirm;
    if (!jc || jc.loading || jc.joining) return;
    jc.joining = true;
    jc.error = null;
    ctx.requestRender();
    const handle = jc.handle || backend.openBackgammon({ connectPush: false });
    const r = await handle.join(jc.id, {
      confirmBuyIn: jc.confirmBuyIn,
      ...(jc.cubeRules ? { confirmCube: jc.cubeRules } : {}),
    });
    if (r && r.ok) {
      state.joinConfirm = null;
      state.statusLine = `Joined buy-in table ${jc.id} (buyIn ${jc.confirmBuyIn}).`;
      await ctx.openGame(jc.kind, jc.id, { handle, joinable: false });
    } else {
      jc.joining = false;
      jc.error = `${(r && (r.error || 'join_failed')) || 'join_failed'}${r && r.message ? ': ' + r.message : ''} (HTTP ${(r && r.status) || 0})`;
      state.statusLine = 'Join failed: ' + jc.error;
      const freshBal = await fetchFreshBalance();
      if (freshBal !== null) { state.bankBalance = freshBal; jc.balance = freshBal; jc.balanceAfter = freshBal - jc.buyIn; }
    }
    ctx.requestRender();
  }

  function cancelJoinConfirm() {
    const jc = state.joinConfirm;
    state.joinConfirm = null;
    state.statusLine = 'Join cancelled (0 join POSTs sent).';
    if (jc && jc.handle) Promise.resolve(jc.handle.close('join_confirm_cancel')).catch(() => {});
    ctx.requestRender();
  }

  return {
    id: 'lobby',
    state,
    render: (opts = {}) => renderLobby(state, { ...ctx.renderDefaults(), ...opts }),
    isEditing: () => Boolean(state.createInput),
    refresh,
    onEnter(params = {}) {
      if (params.focus) state.focus = params.focus;
      refresh({ quiet: params.quiet }).catch(() => {});
    },
    onResume() {
      refresh({ quiet: true }).catch(() => {});
    },
    onLeave() {},
    async close() {
      _closing = true;
      if (typeof unsubLobby === 'function') unsubLobby();
    },
    async handleKey(ev) {
      if (ev.type === 'paste') return;
      if (state.joinConfirm) {
        if (ev.name === 'esc' || (ev.name === 'char' && (ev.ch === 'n' || ev.ch === 'N'))) { cancelJoinConfirm(); return; }
        if (ev.name === 'char' && (ev.ch === 'y' || ev.ch === 'Y')) { await confirmJoinYes(); return; }
        return;
      }
      if (state.createInput) {
        if (ev.name === 'esc') { state.createInput = null; state.statusLine = 'Create cancelled.'; ctx.requestRender(); return; }
        if (ev.name === 'backspace') { state.createInput.value = state.createInput.value.slice(0, -1); ctx.requestRender(); return; }
        if (ev.name === 'enter') {
          const n = Number(state.createInput.value);
          if (!Number.isSafeInteger(n) || n < 1 || n > 100000) {
            state.statusLine = 'Fixed buy-in must be an integer 1..100000.';
            ctx.requestRender();
            return;
          }
          state.createInput = null;
          if (ctx.newGame) await ctx.newGame('backgammon', { mode: 'fixed', buyIn: n, cube: true });
          return;
        }
        if (ev.name === 'char' && /^[0-9]$/.test(ev.ch)) {
          if (state.createInput.value.length < 6) state.createInput.value += ev.ch;
          ctx.requestRender();
        }
        return;
      }
      if (ev.name === 'up' || (ev.name === 'char' && ev.ch === 'k')) { moveCursor(-1); return; }
      if (ev.name === 'down') { moveCursor(1); return; }
      if (ev.name === 'left') { moveFocus(-1); return; }
      if (ev.name === 'right' || ev.name === 'tab') { moveFocus(1); return; }
      if (ev.name === 'enter') { await openSelected(); return; }
      if (ev.name === 'char') {
        const c = ev.ch;
        if (c === 'r' || c === 'R') { await refresh({ force: true }); return; }
        if (c === 'q') { ctx.quitKeepSession(); return; }
        if (c === 't') { if (ctx.cycleTheme) ctx.cycleTheme(); return; }
        if (c === '?') { if (ctx.showHelp) ctx.showHelp('lobby'); return; }
        if (c === 'p') { if (ctx.openPlayers) ctx.openPlayers(); return; }
        if (c === 'd' || c === 'm') { if (ctx.openDmList) ctx.openDmList(); return; }
        if (c === 'b') { if (ctx.newGame) ctx.newGame('backgammon', { cube: true }); return; }
        if (c === 'B') { if (ctx.openBank) ctx.openBank(); return; }
        if (c === 'f') { if (ctx.newGame) ctx.newGame('backgammon', { mode: 'fixed', buyIn: 1, cube: true }); return; }
        if (c === 'F') { state.createInput = { kind: 'fixedBuyIn', value: '1' }; state.statusLine = 'Type fixed buy-in (1..100000), Enter to create.'; ctx.requestRender(); return; }
        if (c === 'c') { if (ctx.newGame) ctx.newGame('chess'); return; }
        if (c === 'g') { if (ctx.newGame) ctx.newGame('aggravation'); return; }
        if (c === 'j') { if (ctx.newGame) ctx.newGame('rolling-jokers'); return; }
        if (c === 'D') { if (ctx.newGame) ctx.newGame('dominoes'); return; }
        if (c === 's') { if (ctx.newGame) ctx.newGame('stratego'); return; }
        if (c === 'o') { if (ctx.newGame) ctx.newGame('solitaire', { draw: 1, capacity: 1 }); return; }
        if (c === 'M') { if (ctx.newGame) ctx.newGame('chess-multi', { playerCount: 3, bots: 2 }); return; }
        if (c === 'x') { if (ctx.newGame) ctx.newGame('blackjack', { seat: 0, buyin: 100, bet: 2 }); return; }
        if (c === 'L') { if (ctx.requestLogout) ctx.requestLogout(); return; }
      }
    },
  };
}

module.exports = {
  renderLobby,
  createLobbyScreen,
  buildLobbyPanes,
  LOBBY_PANES,
  splitKeyKindId,
};
