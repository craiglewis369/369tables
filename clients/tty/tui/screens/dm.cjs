'use strict';

const { cleanText, truncateVisible, padVisible, composeGrid } = require('../ansi.cjs');
const { resolveRenderOpts, leftRight, hr, screenHeader } = require('./common.cjs');

function threadPeer(t) {
  const p = (t && t.person) || {};
  const nid = t && (t.networkId || t.peerNetworkId || p.networkId) || '';
  return { networkId: nid, name: cleanText(p.name || p.displayName || p.username || nid || 'unknown') };
}

function formatDmError(r) {
  if (!r) return 'DM error: no result';
  if (r.error === 'dm_account_wait') {
    const iso = r.sendAvailableAtIso || (r.sendAvailableAt ? new Date(Number(r.sendAvailableAt)).toISOString() : null);
    return `dm_account_wait (HTTP ${r.status || 403}): DM sending unlocks 24h after account creation${iso ? ' at ' + iso : ''}. Draft kept.`;
  }
  if (r.error === 'dm_pacing_wait') return `dm_pacing_wait: wait ${Math.ceil(Number(r.retryAfterMs || 0) / 1000)}s before sending again.`;
  if (r.error === 'dm_text_too_long') return 'dm_text_too_long: message exceeds 4000 characters.';
  if (r.error === 'dm_text_empty') return 'Message is empty.';
  return `DM failed: ${cleanText(r.error || 'error')}${r.status ? ' (HTTP ' + r.status + ')' : ''}`;
}

function renderDm(state = {}, opts = {}) {
  const o = resolveRenderOpts(opts);
  const { cols, rows, ascii, p } = o;
  const lines = [];
  const title = state.view === 'thread' ? 'Direct Messages / Thread' : 'Direct Messages';
  lines.push(...screenHeader(title, `Server: ${state.serverUrl || ''}`, o, p).slice(0, 2));
  lines.push(hr(cols, ascii, p));

  const isnap = state.inbox || {};
  const pol = `canSend=${isnap.canSend !== false ? 'yes' : 'no'}${isnap.sendAvailableAtIso ? ' availableAt=' + cleanText(isnap.sendAvailableAtIso) : ''}`;
  lines.push(truncateVisible(`Policy: ${pol}`, cols));

  if (state.view === 'thread') {
    const who = cleanText(state.peerName || state.networkId || '?');
    lines.push(truncateVisible(`Thread with ${who} (${cleanText(state.networkId || '')}) messages=${(state.messages || []).length}`, cols));
    const bodyH = Math.max(2, rows - 9);
    const msgs = Array.isArray(state.messages) ? state.messages : [];
    const slice = msgs.slice(-bodyH);
    if (!slice.length) lines.push(p.muted ? p.muted('  (no messages yet)') : '  (no messages yet)');
    for (const m of slice) {
      const mine = state.selfNetworkId && m.from === state.selfNetworkId;
      const whoTag = mine ? 'me' : (cleanText(m.fromName || state.peerName || 'them'));
      lines.push(truncateVisible(`  [${mine ? 'me' : whoTag}] ${cleanText(m.text || m.body || '')}`, cols));
    }
  } else {
    const threads = Array.isArray(state.threads) ? state.threads : [];
    const bodyH = Math.max(2, rows - 9);
    const sel = Math.max(0, Math.min(Math.max(0, threads.length - 1), Number(state.selected) || 0));
    const start = Math.max(0, Math.min(Math.max(0, threads.length - bodyH), sel - bodyH + 1));
    lines.push(truncateVisible(`Inbox threads (${threads.length}) — Enter opens, or type to search recipient:`, cols));
    if (!threads.length) lines.push('  (no DM threads yet — open a player from Lobby Players pane and press Enter)');
    for (let i = start; i < Math.min(threads.length, start + bodyH); i++) {
      const t = threads[i];
      const peer = threadPeer(t);
      const marker = i === sel ? '>' : ' ';
      const row = `${marker} ${peer.name} (${peer.networkId}) unread=${t.unread || 0}`;
      lines.push(truncateVisible(row, cols));
    }
  }

  lines.push(hr(cols, ascii, p));
  if (state.recipientMode) {
    lines.push(truncateVisible(`Recipient username or networkId: ${state.recipientInput}_`, cols));
  }
  const composing = state.composing;
  const draft = String(state.draft || '');
  lines.push(truncateVisible(composing ? `To (${draft.length}/4000): ${draft}_` : `Draft: ${draft ? truncateVisible(draft, 50) + ' (Enter/i compose)' : '(press i or Enter to write DM)'}`, cols));
  lines.push(truncateVisible(`Status: ${cleanText(state.statusLine || '')}`, cols));
  lines.push(truncateVisible('Esc:back i:write n:recipient l:list r:refresh t:theme q:quit', cols));
  return composeGrid(lines, cols, rows);
}

function createDmScreen(ctx) {
  const { backend } = ctx;
  const social = backend.getSocial();
  const state = {
    view: 'list',
    inbox: {},
    threads: [],
    selected: 0,
    networkId: '',
    peerName: '',
    selfNetworkId: '',
    messages: [],
    composing: false,
    recipientMode: false,
    recipientInput: '',
    draft: '',
    statusLine: 'Ready',
    serverUrl: backend.baseUrl,
    lastError: null,
  };
  let _closed = false;

  function syncInbox() {
    const snap = social.getInboxSnapshot();
    state.inbox = snap || {};
    state.threads = (snap && snap.threads) || [];
    if (snap && snap.self) state.selfNetworkId = snap.self.networkId || '';
    state.selected = Math.max(0, Math.min(Math.max(0, state.threads.length - 1), state.selected));
  }

  async function loadList({ force = true } = {}) {
    state.statusLine = 'Loading DM inbox...';
    ctx.requestRender();
    const r = await social.getInbox({ forceRefresh: force });
    syncInbox();
    state.statusLine = (r && r.ok === false) ? ('Inbox error: ' + (r.error || 'error')) : `Inbox loaded (${state.threads.length} threads)`;
    ctx.requestRender();
  }

  async function openThreadById(networkId, peerName = '') {
    if (!networkId) return;
    state.view = 'thread';
    state.networkId = networkId;
    state.peerName = peerName || networkId;
    state.statusLine = 'Loading thread...';
    ctx.requestRender();
    const r = await social.getThread(networkId, {});
    if (_closed || state.networkId !== networkId) return;
    if (r && r.ok) {
      state.messages = r.messages || [];
      state.peerName = cleanText((r.person && (r.person.name || r.person.username)) || peerName || networkId);
      const snap = social.getInboxSnapshot();
      state.selfNetworkId = (snap && snap.self && snap.self.networkId) || state.selfNetworkId;
      if (typeof social.markThreadRead === 'function') {
        try { await social.markThreadRead(networkId); } catch (_) {}
      }
      state.statusLine = `Loaded ${state.messages.length} messages (non-destructive read).`;
    } else {
      state.messages = [];
      state.statusLine = 'Thread error: ' + ((r && (r.error || r.message)) || 'error');
    }
    syncInbox();
    ctx.requestRender();
  }

  async function sendCurrentDraft() {
    const text = state.draft;
    const to = state.networkId;
    if (!to) { state.statusLine = 'Select or open a thread recipient first.'; ctx.requestRender(); return { ok: false, error: 'no_recipient' }; }
    if (!text.trim()) { state.statusLine = 'Cannot send empty DM.'; ctx.requestRender(); return { ok: false, error: 'dm_text_empty' }; }
    if (text.length > 4000) { state.statusLine = formatDmError({ error: 'dm_text_too_long' }); ctx.requestRender(); return { ok: false, error: 'dm_text_too_long' }; }
    state.statusLine = 'Sending DM...';
    ctx.requestRender();
    const r = await social.sendDm({ to, text }, {});
    if (r && r.ok) {
      state.draft = '';
      state.composing = false;
      state.statusLine = `DM sent (id=${r.id || ''}).`;
      await openThreadById(to, state.peerName);
    } else {

      state.statusLine = formatDmError(r);
      state.lastError = r && r.error;
      if (state.inbox) {
        if (r && r.error === 'dm_account_wait') {
          state.inbox = { ...state.inbox, canSend: false, sendAvailableAt: r.sendAvailableAt, sendAvailableAtIso: r.sendAvailableAtIso };
        }
      }
      ctx.requestRender();
    }
    return r;
  }

  return {
    id: 'dm',
    state,
    render: (opts = {}) => renderDm(state, { ...ctx.renderDefaults(), ...opts }),
    isEditing: () => state.composing || state.recipientMode,
    async onEnter(params = {}) {
      state.composing = false;
      if (params && params.thread && params.thread.networkId) {
        const t = params.thread;
        await openThreadById(t.networkId, (t.person && (t.person.name || t.person.username)) || t.name || t.username || '');
      } else if (params && params.networkId) {
        await openThreadById(params.networkId, params.name || params.username || '');
      } else {
        state.view = 'list';
        await loadList({ force: true });
      }
    },
    onLeave() { state.composing = false; state.recipientMode = false; },
    async close() { _closed = true; },
    async handleKey(ev) {
      if (!ev) return;
      if (ev.type === 'paste') {
        if (state.composing) {
          state.draft = (state.draft + String(ev.text || ev.data || '')).slice(0, 4000);
          ctx.requestRender();
        }
        return;
      }
      const isEsc = ev.name === 'esc' || ev.name === 'escape';
      if (state.recipientMode) {
        if (isEsc) { state.recipientMode = false; state.statusLine = 'Recipient entry cancelled.'; ctx.requestRender(); return; }
        if (ev.name === 'enter') {
          const q = state.recipientInput.trim();
          state.recipientMode = false;
          if (!q) { state.statusLine = 'Empty recipient.'; ctx.requestRender(); return; }
          state.statusLine = 'Resolving recipient...';
          ctx.requestRender();
          const r = await social.resolvePerson(q);
          if (r && r.ok) {
            state.networkId = r.networkId;
            state.peerName = (r.person && (r.person.name || r.person.username)) || r.name || q;
            state.composing = true;
            state.statusLine = 'Recipient resolved — type message and press Enter to send.';
          } else {
            state.statusLine = 'Could not resolve recipient: ' + ((r && (r.error || r.message)) || q);
          }
          ctx.requestRender();
          return;
        }
        if (ev.name === 'backspace') { state.recipientInput = state.recipientInput.slice(0, -1); ctx.requestRender(); return; }
        if (ev.name === 'char' && ev.ch) { state.recipientInput = (state.recipientInput + ev.ch).slice(0, 80); ctx.requestRender(); return; }
        return;
      }
      if (state.composing) {
        if (isEsc) { state.composing = false; state.statusLine = 'Compose cancelled (draft kept).'; ctx.requestRender(); return; }
        if (ev.name === 'enter') { await sendCurrentDraft(); return; }
        if (ev.name === 'backspace') { state.draft = state.draft.slice(0, -1); ctx.requestRender(); return; }
        if (ev.name === 'char' && ev.ch) { state.draft = (state.draft + ev.ch).slice(0, 4000); ctx.requestRender(); return; }
        return;
      }
      if (isEsc) {
        if (state.view === 'thread') { state.view = 'list'; await loadList({ force: false }); }
        else await ctx.goLobby({ focus: 'dm', quiet: true });
        return;
      }
      if (ev.name === 'up' || (ev.name === 'char' && ev.ch === 'k')) { state.selected = Math.max(0, state.selected - 1); ctx.requestRender(); return; }
      if (ev.name === 'down' || (ev.name === 'char' && ev.ch === 'j')) { state.selected = Math.min(Math.max(0, state.threads.length - 1), state.selected + 1); ctx.requestRender(); return; }
      if (ev.name === 'char' && (ev.ch === 'n' || ev.ch === '/')) {
        state.recipientMode = true; state.recipientInput = ''; ctx.requestRender(); return;
      }
      if (ev.name === 'enter' || (ev.name === 'char' && ev.ch === 'i')) {
        if (state.view === 'list') {
          const t = state.threads[state.selected];
          if (t) {
            const peer = threadPeer(t);
            if (ev.name === 'enter') { await openThreadById(peer.networkId, peer.name); return; }
            state.networkId = peer.networkId; state.peerName = peer.name;
          } else if (ev.name === 'enter') { state.statusLine = 'No thread selected — type a username with N or pick one from Players pane.'; ctx.requestRender(); return; }
        }
        state.composing = true; ctx.requestRender(); return;
      }
      if (ev.name === 'char') {
        const c = ev.ch;
        if (c === 'q') { ctx.quitKeepSession(); return; }
        if (c === 't') { if (ctx.cycleTheme) ctx.cycleTheme(); return; }
        if (c === '?') { if (ctx.showHelp) ctx.showHelp('dm'); return; }
        if (c === 'r') { if (state.view === 'thread') await openThreadById(state.networkId, state.peerName); else await loadList({ force: true }); return; }
        if (c === 'l') { state.view = 'list'; await loadList({ force: false }); return; }
      }
    },

    openThreadById,
    sendCurrentDraft,
    loadList,
  };
}

module.exports = { renderDm, createDmScreen, formatDmError };
