'use strict';

const { cleanText, truncateVisible, borderBox } = require('../ansi.cjs');
const { resolveRenderOpts, leftRight, screenHeader, composeScreenGrid } = require('./common.cjs');
const {
  BankClient,
  formatChips,
  formatSignedAmount,
  describeBankTransaction,
} = require('../../bank-core.cjs');

const SECTIONS = ['overview', 'transfer', 'shop'];

function windowSlice(arr, sel, winSize) {
  const n = arr.length;
  const w = Math.max(0, winSize);
  if (w === 0) return { slice: [], start: 0 };
  if (n <= w) return { slice: arr.slice(), start: 0 };
  const start = Math.max(0, Math.min(n - w, sel >= w ? sel - w + 1 : 0));
  return { slice: arr.slice(start, start + w), start };
}

function unlockText(elig) {
  if (!elig || typeof elig !== 'object') return '';
  const ms = elig.unlockAt !== undefined && elig.unlockAt !== null ? elig.unlockAt : null;
  const iso = elig.unlockAtIso || (ms ? (() => { try { return new Date(Number(ms)).toISOString(); } catch (_) { return ''; } })() : '');
  if (!ms && !iso) return '';
  return `unlockAt: ${ms !== null ? ms : '?'}${iso ? ' (' + iso + ')' : ''}`;
}

function transferHoldLines(confirm) {
  if (!confirm) return [];
  const elig = confirm.transferEligibility || null;
  const out = [];
  const canRecv = confirm.canReceiveFunds === null || confirm.canReceiveFunds === undefined ? '?' : String(confirm.canReceiveFunds);
  const blocked = elig ? String(Boolean(elig.blocked)) : '?';
  out.push(`Eligibility: canReceiveFunds=${canRecv} blocked=${blocked}`);
  if (elig && (elig.error || elig.message)) {
    const code = elig.error || 'transfer_account_hold';
    const msg = elig.message || '';
    out.push(`Hold: ${code}`);
    if (msg) {
      const m = cleanText(msg);
      for (let i = 0; i < m.length; i += 72) out.push(m.slice(i, i + 72));
    }
    const u = unlockText(elig);
    if (u) out.push(u);
  } else if (confirm.eligibilityError) {
    out.push(`Eligibility lookup error: ${cleanText(confirm.eligibilityError)}`);
  } else {
    out.push('Eligibility: no policy hold reported by profile lookup.');
  }
  return out;
}

function formatTxRow(tx, width, p, isSel) {
  const d = describeBankTransaction(tx);
  const line = truncateVisible(`${d.description}  ${d.amountText}`, width);
  if (isSel && p && !p.noColor) return p.sel(line);
  if (p && !p.noColor && d.direction === 'up') return p.good(line);
  if (p && !p.noColor && d.direction === 'down') return p.warn(line);
  return line;
}

function formatShopRow(it, width, p, isSel) {
  const owned = it.access === 'owned' || it.available === true;
  const tag = owned ? 'owned' : (it.access || (Number(it.price) === 0 ? 'free' : 'locked'));
  const line = truncateVisible(`${it.name} [${it.type || 'item'}] price=${formatChips(it.price)} ${tag}`, width);
  if (isSel && p && !p.noColor) return p.sel(line);
  if (owned && p && !p.noColor) return p.muted(line);
  return line;
}

function renderBank(state = {}, opts = {}) {
  const o = resolveRenderOpts(opts);
  const { cols, rows, ascii, p } = o;
  const bank = state.bank || {};
  const section = SECTIONS.includes(state.section) ? state.section : 'overview';
  const balance = bank.balance !== undefined && bank.balance !== null ? bank.balance : (state.bankBalance ?? 'n/a');
  const currency = bank.currency || 'credits';
  const txs = Array.isArray(state.transactions)
    ? state.transactions
    : (Array.isArray(bank.transactions) ? bank.transactions : []);

  const lines = [];
  lines.push(...screenHeader('Bank', '', o, p).slice(0, 1));
  lines.push(truncateVisible(`Balance: ${typeof balance === 'number' ? formatChips(balance) : balance} ${currency} | Lifetime won: ${formatChips(bank.lifetimeWinnings || 0)} | Tournament: ${formatChips(bank.tournamentWinnings || 0)} | Cash net: ${formatSignedAmount(bank.cashGameNet || 0)}`, cols));
  const tabLine = SECTIONS.map((s, i) => (s === section ? `[${i + 1} ${s.toUpperCase()}]` : `${i + 1} ${s}`)).join('  ')
    + ` | lifetimeCashWinnings=${formatChips(bank.lifetimeCashWinnings || 0)}`;
  lines.push(truncateVisible(tabLine, cols));

  const footerH = 3;
  const bodyH = Math.max(3, rows - 3 - footerH);
  let bodyLines = [];

  if (section === 'overview') {
    const sel = Number(state.txSel || 0);
    const rawWin = Math.max(1, bodyH - 2);
    const winSize = txs.length > rawWin ? Math.max(1, rawWin - 1) : rawWin;
    const { slice, start } = windowSlice(txs, sel, winSize);
    const rowsIn = slice.map((tx, i) => {
      const idx = start + i;
      return (idx === sel ? '> ' : '  ') + formatTxRow(tx, cols - 6, p, idx === sel);
    });
    if (!txs.length) rowsIn.push('  (no transactions yet)');
    if (txs.length > rawWin) rowsIn.push(`  (${Math.min(sel + 1, txs.length)}/${txs.length})`);
    bodyLines = borderBox(rowsIn, cols, bodyH, { title: `Recent transactions (${txs.length}) — bank.transactions`, ascii, p });
  } else if (section === 'transfer') {
    if (state.transferConfirm) {
      const c = state.transferConfirm;
      const innerW = Math.max(10, cols - 4);
      const rLines = [
        truncateVisible(`Recipient: ${c.recipientName || '?'} (${c.targetKey})`, innerW),
        truncateVisible(`Amount: ${formatChips(c.amount)} ${c.currency || currency} | Balance before: ${formatChips(c.balance)} | Balance after: ${formatChips(c.balanceAfter)}`, innerW),
        truncateVisible(`sufficientBalance=${c.sufficientBalance} requestId=${c.requestId || ''}`, innerW),
        ...transferHoldLines(c).map(s => truncateVisible(s, innerW)),
        'POST /transfer ONLY on y (single POST, never auto-retried).',
        c.sending ? 'Sending transfer POST...' : '[y] Confirm send transfer   [n / Esc] Cancel (no POST)',
      ];
      bodyLines = borderBox(rLines, cols, bodyH, { title: 'Confirm transfer', ascii, p });
    } else {
      const people = Array.isArray(state.people) ? state.people : [];
      const sel = Number(state.recipientSel || 0);
      const winSize = Math.max(1, bodyH - 5);
      const { slice, start } = windowSlice(people, sel, winSize);
      const rLines = [];
      if (state.amountInput && state.amountInput.active) {
        rLines.push(truncateVisible(`Amount for ${state.amountInput.recipientName || 'recipient'}: ${state.amountInput.value || ''}_  (Enter = preview & confirm, Esc = cancel)`, cols - 4));
      } else {
        rLines.push(truncateVisible('Select recipient with j/k, press Enter or t to type amount:', cols - 4));
      }
      for (let i = 0; i < slice.length; i++) {
        const idx = start + i;
        const rec = slice[i];
        const name = cleanText(rec.name || rec.username || rec.networkId || '?');
        const s = truncateVisible(`${idx === sel ? '>' : ' '} ${name} @${cleanText(rec.username || '')} (${rec.targetKey || ''})`, cols - 4);
        rLines.push(idx === sel && p && !p.noColor ? p.sel(s) : s);
      }
      if (!people.length) rLines.push(state.loading ? '  Loading recipients...' : '  (no other human players returned)');
      bodyLines = borderBox(rLines, cols, bodyH, { title: `Transfer — recipients (${people.length})`, ascii, p });
    }
  } else {
    const items = Array.isArray(state.items) ? state.items : [];
    const sel = Number(state.itemSel || 0);
    const innerW = Math.max(10, cols - 4);
    if (state.purchaseConfirm) {
      const pc = state.purchaseConfirm;
      const it = pc.item || {};
      const owned = it.access === 'owned' || it.available === true;
      const rLines = [
        truncateVisible(`Item: ${cleanText(it.name || '')} (${it.id || ''}) type=${it.type || ''}`, innerW),
        truncateVisible(`Price: ${formatChips(pc.price)} | Balance before: ${formatChips(pc.balance)} | Balance after: ${formatChips(pc.balanceAfter)}`, innerW),
        owned ? 'Status: ALREADY OWNED — confirming is a no-op (0 purchase POSTs, 0 debit).' : `Access: ${it.access || 'locked'}`,
        pc.sending ? 'Sending purchase POST...' : '[y] Confirm buy   [n / Esc] Cancel (no POST)',
      ];
      bodyLines = borderBox(rLines, cols, bodyH, { title: 'Confirm shop purchase', ascii, p });
    } else {
      const winSize = Math.max(1, bodyH - 3);
      const { slice, start } = windowSlice(items, sel, winSize);
      const rLines = [];
      for (let i = 0; i < slice.length; i++) {
        const idx = start + i;
        rLines.push(formatShopRow(slice[i], innerW, p, idx === sel));
      }
      if (!items.length) rLines.push(state.loading ? '  Loading shop inventory...' : '  (shop inventory not loaded — press r)');
      rLines.push(`Items: ${items.length}${items.length > winSize ? ` (showing from ${start + 1})` : ''} · Enter = buy selected (with confirm)`);
      bodyLines = borderBox(rLines, cols, bodyH, { title: `Shop inventory (prices / owned)`, ascii, p });
    }
  }
  lines.push(...bodyLines.slice(0, bodyH));
  while (lines.length < rows - footerH) lines.push('');

  const status = cleanText(state.loading ? (state.statusLine || 'Loading...') : (state.statusLine || state.lastResultText || 'Ready.'));
  lines.push(truncateVisible(`Status: ${status}`, cols));
  lines.push(truncateVisible('1:Bank/Tx 2:Transfer 3:Shop  j/k:move  Enter:select  r:refresh  Esc/B:lobby  q:quit', cols));
  lines.push(truncateVisible('Transfer: recipient -> type amount -> confirm (y) shows hold/unlockAt. Shop: select -> confirm (y).', cols));
  return composeScreenGrid(lines, cols, rows, ascii);
}

function createBankScreen(ctx) {
  const { backend } = ctx;
  let bankClient = null;
  let clientInitError = null;
  try {
    bankClient = new BankClient({
      baseUrl: backend.baseUrl,
      core: backend.core || null,
      transport: backend.transport || null,
      session: backend.session || null,
    });
  } catch (e) {
    clientInitError = String((e && e.message) || e);
  }

  const state = {
    section: 'overview',
    bank: null,
    bankBalance: null,
    transactions: [],
    people: [],
    items: [],
    txSel: 0,
    recipientSel: 0,
    itemSel: 0,
    amountInput: null,
    transferConfirm: null,
    purchaseConfirm: null,
    loading: false,
    statusLine: '',
    lastResultText: '',
    lastError: null,
  };
  let _closing = false;

  async function loadBank() {
    if (!bankClient) return { ok: false, error: clientInitError || 'bank_client_unavailable' };
    const r = await bankClient.getBank();
    if (r && r.ok) {
      state.bank = r.bank;
      state.bankBalance = r.balance;
      state.transactions = r.transactions || (r.bank && r.bank.transactions) || [];
    }
    return r;
  }

  async function loadRecipients() {
    if (!bankClient) return { ok: false };
    const r = await bankClient.listRecipients();
    if (r && r.ok) state.people = r.people || [];
    return r;
  }

  async function loadShop() {
    if (!bankClient) return { ok: false };
    const r = await bankClient.getInventory();
    if (r && r.ok) state.items = r.items || (r.inventory && r.inventory.items) || [];
    return r;
  }

  async function refresh() {
    if (_closing || !bankClient) return;
    state.loading = true;
    ctx.requestRender();
    try {
      const tasks = [loadBank()];
      if (state.section === 'transfer') tasks.push(loadRecipients());
      if (state.section === 'shop') tasks.push(loadShop());
      await Promise.all(tasks);
      state.statusLine = `Updated ${new Date().toISOString().slice(11, 19)} · balance ${state.bank ? formatChips(state.bank.balance) : '?'} ${state.bank ? state.bank.currency : ''}`;
    } catch (e) {
      state.statusLine = 'Refresh error: ' + String((e && e.message) || e);
    } finally {
      state.loading = false;
      ctx.requestRender();
    }
  }

  function setSection(s) {
    if (!SECTIONS.includes(s)) return;
    state.section = s;
    state.amountInput = null;
    state.transferConfirm = null;
    state.purchaseConfirm = null;
    if (s === 'transfer' && !state.people.length) loadRecipients().then(() => ctx.requestRender()).catch(() => {});
    if (s === 'shop' && !state.items.length) loadShop().then(() => ctx.requestRender()).catch(() => {});
    ctx.requestRender();
  }

  async function startAmountForSelected() {
    const rec = state.people[state.recipientSel];
    if (!rec) { state.statusLine = 'No recipient selected.'; ctx.requestRender(); return; }
    state.amountInput = { active: true, value: '', targetKey: rec.targetKey, recipientName: rec.name || rec.username || rec.networkId };
    state.transferConfirm = null;
    state.statusLine = 'Type whole-chip amount, then Enter to preview (0 transfer POSTs).';
    ctx.requestRender();
  }

  async function submitAmountPreview() {
    const ai = state.amountInput;
    if (!ai || !bankClient) return;
    const amount = Number(ai.value);
    if (!ai.value || !Number.isSafeInteger(amount) || amount < 1) {
      state.statusLine = 'Enter a whole number of chips >= 1.';
      ctx.requestRender();
      return;
    }
    state.loading = true;
    state.statusLine = 'Previewing transfer eligibility (0 /transfer POSTs)...';
    ctx.requestRender();
    const prev = await bankClient.previewTransfer({ targetKey: ai.targetKey, amount });
    state.loading = false;
    state.amountInput = null;
    if (!prev.ok) {
      state.lastResultText = `Preview failed: ${prev.error || ''} ${prev.message || ''}`.trim();
      state.statusLine = state.lastResultText;
    } else {
      state.transferConfirm = prev;
      state.statusLine = 'Review transfer confirm (y to send POST, n/Esc to cancel).';
    }
    ctx.requestRender();
  }

  async function confirmTransferSend() {
    const c = state.transferConfirm;
    if (!c || c.sending || !bankClient) return;
    c.sending = true;
    state.statusLine = 'Sending single POST /api/poker/bank/transfer...';
    ctx.requestRender();
    const r = await bankClient.transfer({ targetKey: c.targetKey, amount: c.amount, requestId: c.requestId });
    state.transferConfirm = null;
    if (r && r.ok) {
      const unlock = r.unlockAtIso ? ` unlockAt=${r.unlockAtIso}` : '';
      state.lastResultText = `Transfer ok=true amount=${c.amount} balance=${r.balance}${r.duplicate ? ' duplicate=true' : ''}${unlock}`;
      state.statusLine = state.lastResultText;
      await loadBank();
    } else {
      const err = (r && r.error) || 'transfer_failed';
      const msg = (r && r.message) || '';
      const iso = r && r.unlockAtIso ? ` unlockAt=${r.unlockAtIso}` : (r && r.raw && r.raw.unlockAt ? ` unlockAt=${r.raw.unlockAt}` : '');
      state.lastResultText = `Transfer refused status=${(r && r.status) || 0} error=${err} message="${msg}"${iso}`;
      state.statusLine = state.lastResultText;
    }
    ctx.requestRender();
  }

  function openPurchaseConfirm() {
    const it = state.items[state.itemSel];
    if (!it || !state.bank) { state.statusLine = 'Select an item (bank balance must be loaded).'; ctx.requestRender(); return; }
    state.purchaseConfirm = {
      item: it,
      price: Number(it.price) || 0,
      balance: state.bank.balance,
      balanceAfter: state.bank.balance - (Number(it.price) || 0),
      sending: false,
    };
    ctx.requestRender();
  }

  async function confirmPurchase() {
    const pc = state.purchaseConfirm;
    if (!pc || pc.sending || !bankClient) return;
    pc.sending = true;
    state.statusLine = 'Sending purchase request...';
    ctx.requestRender();
    const r = await bankClient.purchaseInventoryItem({ id: pc.item.id, price: pc.price });
    state.purchaseConfirm = null;
    if (r && r.alreadyOwned) {
      state.lastResultText = `Shop buy: already owned — ${r.message || 'no purchase POST sent'} (postsSent=${r.postsSent || 0})`;
      state.statusLine = state.lastResultText;
    } else if (r && r.ok && r.purchased) {
      state.lastResultText = `Shop buy: purchased ${pc.item.name} price=${pc.price} balance ${r.previousBalance} -> ${r.balance}`;
      state.statusLine = state.lastResultText;
      await Promise.all([loadBank(), loadShop()]);
    } else {
      const err = (r && r.error) || 'purchase_failed';
      const msg = (r && r.message) || '';
      state.lastResultText = `Shop buy failed (HTTP ${(r && r.status) || 0}) error=${err} message="${msg}"`;
      state.statusLine = state.lastResultText;
    }
    ctx.requestRender();
  }

  function moveSel(delta) {
    if (state.section === 'overview') {
      const n = state.transactions.length;
      if (n) state.txSel = Math.max(0, Math.min(n - 1, (state.txSel || 0) + delta));
    } else if (state.section === 'transfer') {
      const n = state.people.length;
      if (n) state.recipientSel = Math.max(0, Math.min(n - 1, (state.recipientSel || 0) + delta));
    } else if (state.section === 'shop') {
      const n = state.items.length;
      if (n) state.itemSel = Math.max(0, Math.min(n - 1, (state.itemSel || 0) + delta));
    }
    ctx.requestRender();
  }

  return {
    id: 'bank',
    state,
    render: (opts = {}) => renderBank(state, { ...ctx.renderDefaults(), ...opts }),
    isEditing: () => Boolean(state.amountInput && state.amountInput.active),
    refresh,
    onEnter() {
      if (clientInitError) {
        state.lastResultText = 'Bank client unavailable: ' + clientInitError;
        state.statusLine = state.lastResultText;
        ctx.requestRender();
        return;
      }
      refresh();
    },
    onResume() { refresh(); },
    onLeave() {},
    async close() { _closing = true; },
    async handleKey(ev) {
      if (ev.type === 'paste') return;

      if (state.transferConfirm) {
        if (ev.name === 'esc' || (ev.name === 'char' && (ev.ch === 'n' || ev.ch === 'N'))) {
          state.transferConfirm = null;
          state.statusLine = 'Transfer cancelled (0 /transfer POSTs sent).';
          ctx.requestRender();
          return;
        }
        if (ev.name === 'char' && (ev.ch === 'y' || ev.ch === 'Y')) { await confirmTransferSend(); return; }
        return;
      }
      if (state.purchaseConfirm) {
        if (ev.name === 'esc' || (ev.name === 'char' && (ev.ch === 'n' || ev.ch === 'N'))) {
          state.purchaseConfirm = null;
          state.statusLine = 'Purchase cancelled (0 purchase POSTs sent).';
          ctx.requestRender();
          return;
        }
        if (ev.name === 'char' && (ev.ch === 'y' || ev.ch === 'Y')) { await confirmPurchase(); return; }
        return;
      }
      if (state.amountInput && state.amountInput.active) {
        if (ev.name === 'esc') {
          state.amountInput = null;
          state.statusLine = 'Amount entry cancelled (0 POSTs).';
          ctx.requestRender();
          return;
        }
        if (ev.name === 'backspace') {
          state.amountInput.value = state.amountInput.value.slice(0, -1);
          ctx.requestRender();
          return;
        }
        if (ev.name === 'enter') { await submitAmountPreview(); return; }
        if (ev.name === 'char' && /^[0-9]$/.test(ev.ch)) {
          if (state.amountInput.value.length < 8) state.amountInput.value += ev.ch;
          ctx.requestRender();
          return;
        }
        return;
      }

      if (ev.name === 'esc' || (ev.name === 'char' && ev.ch === 'B')) { ctx.goLobby(); return; }
      if (ev.name === 'up' || (ev.name === 'char' && ev.ch === 'k')) { moveSel(-1); return; }
      if (ev.name === 'down' || (ev.name === 'char' && ev.ch === 'j')) { moveSel(1); return; }
      if (ev.name === 'tab' || ev.name === 'right') {
        const i = SECTIONS.indexOf(state.section);
        setSection(SECTIONS[(i + 1) % SECTIONS.length]);
        return;
      }
      if (ev.name === 'enter') {
        if (state.section === 'transfer') await startAmountForSelected();
        else if (state.section === 'shop') openPurchaseConfirm();
        return;
      }
      if (ev.name === 'char') {
        const c = ev.ch;
        if (c === '1') { setSection('overview'); return; }
        if (c === '2') { setSection('transfer'); return; }
        if (c === '3') { setSection('shop'); return; }
        if (c === 'r' || c === 'R') { await refresh(); return; }
        if (c === 't') { setSection('transfer'); return; }
        if (c === 's') { setSection('shop'); return; }
        if (c === 'b' && state.section === 'shop') { openPurchaseConfirm(); return; }
        if (c === 'q') { ctx.quitKeepSession(); return; }
        if (c === '?') { if (ctx.showHelp) ctx.showHelp('bank'); return; }
      }
    },
  };
}

module.exports = { renderBank, createBankScreen, SECTIONS };
