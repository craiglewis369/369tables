'use strict';

const { wrapPlain, cleanText, truncateVisible, composeGrid, borderBox, visibleWidth } = require('../ansi.cjs');
const { formatLoginError, extractRetryAfterSeconds, fmtDateTime } = require('../format.cjs');
const {resolveRenderOpts, leftRight, hr, screenHeader, renderInlineInput, composeScreenGrid} = require('./common.cjs');

function renderLogin(state = {}, opts = {}) {
  const o = resolveRenderOpts(opts);
  const { cols, rows, ascii, p } = o;
  const phase = state.phase || 'username';
  const nowMs = state.nowMs || Date.now();
  const lines = [];

  lines.push(...screenHeader(
    'Login / Session',
    state.serverUrl ? `Server: ${state.serverUrl}` : '',
    o,
    p,
  ));
  lines.push('');

  const innerW = Math.max(10, cols - 6);
  const body = [];
  const account = state.account;

  if (phase === 'checking') {
    body.push(p.accent('Checking saved session...'));
    body.push('GET /api/369tables/session with your saved 0600 cookie (restore-only, no /login POST).');
    body.push('');
    body.push('Please wait. If no valid cookie exists you will be prompted for username and password.');
  } else if (phase === 'logging-in') {
    body.push(p.accent('Signing in...'));
    body.push(`Username: ${cleanText(state.usernameInput || state.username || '')}`);
    body.push('Password: ******** (sending explicit login request)');
  } else if (phase === 'authenticated' || (phase === 'logged-in' && account)) {
    const name = cleanText((account && (account.displayName || account.name || account.username)) || state.usernameInput || 'user');
    body.push(p.good(`Session active: ${name}`));
    if (account && account.username) body.push(`Account: @${cleanText(account.username)}${account.networkId ? '  ' + cleanText(account.networkId) : ''}`);
    body.push(`Session cookie persisted at mode ${state.cookieMode || '0600'} (loginCount this session: ${state.loginCount !== undefined ? state.loginCount : 0}).`);
    body.push('');
    body.push('Press Enter to open the lobby.');
    body.push('Press F2 (or L) to Log out and revoke the server session.');
  } else {
    if (state.statusMessage) {
      for (const l of wrapPlain(cleanText(state.statusMessage), innerW)) body.push(p.accent(l));
      body.push('');
    }
    body.push('Log in to your existing 369 Tables account (registration stays on web).');
    body.push('Restore of a valid cookie happens automatically on launch; password login is manual.');
    body.push('');
    const uActive = phase === 'username';
    const pActive = phase === 'password';
    const uVal = cleanText(state.usernameInput !== undefined ? state.usernameInput : (state.username || ''));
    const uLabel = uActive ? '> Username: ' : '  Username: ';
    body.push(truncateVisible(uActive && !p.noColor ? uLabel + p.sel(uVal || '_') : uLabel + uVal + (uActive ? '_' : ''), innerW));

    const stars = '*'.repeat(Math.max(0, Math.min(120, Number(state.passwordLen) || 0)));
    const pLabel = pActive ? '> Password: ' : '  Password: ';
    body.push(truncateVisible(
      pActive && !p.noColor
        ? pLabel + p.sel(stars || '_')
        : pLabel + stars + (pActive ? '_' : ''),
      innerW,
    ));

    body.push('  ' + (uActive ? 'Enter -> go to password' : pActive ? 'Enter -> sign in · Tab -> username' : ''));
    body.push('');
    body.push(p.muted ? p.muted('Note: signing in may claim daily login rewards. Cookie saved 0600 for restore on next launch.') : 'Note: signing in may claim daily login rewards. Cookie saved 0600 for restore on next launch.');
  }

  if (state.error) {
    body.push('');
    const errLines = wrapPlain(String(state.error), innerW);
    for (const l of errLines.slice(0, 5)) body.push(p.bad ? p.bad(l) : l);
    if (state.retryUntilMs && state.retryUntilMs > nowMs) {
      const secs = Math.max(1, Math.ceil((state.retryUntilMs - nowMs) / 1000));
      body.push((p.warn ? p.warn : x => x)(`Cooldown remaining: ${secs}s — avoid retrying until then (until ${fmtDateTime(state.retryUntilMs)}).`));
    } else if (state.error.includes('rate_limited')) {
      body.push('Tip: wait for the Retry-After cooldown before trying again; repeated tries can extend rate limits.');
    }
  }

  const footerReserved = 6;
  const maxBoxH = Math.max(6, rows - 5 - footerReserved);
  const boxH = Math.min(maxBoxH, Math.max(10, body.length + 2));
  const box = borderBox(body.slice(0, boxH - 2), cols, boxH, {
    title: phase === 'username' || phase === 'password' || phase === 'logging-in' ? 'Authentication' : 'Session',
    ascii,
    p,
  });
  lines.push(...box);
  lines.push('');
  lines.push(ascii ? `Status: ${cleanText(state.statusLine || '')}` : `Status: ${cleanText(state.statusLine || '')}`);
  lines.push(truncateVisible('Enter: submit/next · Tab: field · F2: Log out (revoke) · F3/Ctrl+C: Quit (keep session)', cols));
  lines.push(truncateVisible('Quit keeps cookie (never revokes) · [q] Quit outside input · [t] Theme · [?] Help', cols));

  return composeScreenGrid(lines, cols, rows, (typeof ascii !== "undefined" ? ascii : o.ascii));
}

function createLoginScreen(ctx, options = {}) {
  const { backend } = ctx;
  let _password = '';
  const state = {
    phase: options.skipRestore ? 'username' : 'checking',
    usernameInput: '',
    username: '',
    passwordLen: 0,
    error: null,
    retryUntilMs: null,
    statusMessage: options.initialMessage || '',
    statusLine: 'Starting session check...',
    serverUrl: backend.baseUrl,
    account: null,
    loginCount: backend.loginCount,
    cookieMode: '0600',
  };
  let closed = false;

  function render(opts = {}) {
    return renderLogin(state, { ...ctx.renderDefaults(), ...opts });
  }

  async function doLogin() {
    const u = String(state.usernameInput || state.username || '').trim();
    if (!u) {
      state.error = 'Username is required.';
      state.phase = 'username';
      ctx.requestRender();
      return;
    }
    if (!_password) {
      state.error = 'Password is required (press Tab to switch between username and password).';
      state.phase = 'password';
      ctx.requestRender();
      return;
    }
    state.username = u;
    state.phase = 'logging-in';
    state.error = null;
    state.retryUntilMs = null;
    state.statusLine = 'Posting explicit login...';
    ctx.requestRender();

    let res;
    try {
      res = await backend.loginExplicit(u, _password);
    } finally {

      _password = '';
      state.passwordLen = 0;
    }
    if (closed) return;
    state.loginCount = backend.loginCount;
    if (res && res.ok) {
      state.account = res.account || null;
      state.authenticated = true;
      state.phase = 'authenticated';
      state.error = null;
      state.statusLine = `Logged in as ${res.account ? (res.account.username || res.account.displayName) : u} (loginCount=${res.loginCount}).`;
      state.statusMessage = res.loginRewardsGranted
        ? 'Daily login reward claimed on sign-in: ' + JSON.stringify(res.loginRewardsGranted)
        : 'Session restored. Sign-in may also claim daily login rewards.';
      ctx.requestRender();
      if (ctx.onAuthenticated) ctx.onAuthenticated(state.account, { restored: false, loginRewardsGranted: res.loginRewardsGranted });
    } else {
      const formatted = res.formatted || formatLoginError(res || {});
      state.error = formatted;
      const secs = extractRetryAfterSeconds(res || {});
      state.retryUntilMs = secs !== null ? Date.now() + secs * 1000 : null;
      state.phase = 'password';
      state.statusLine = `Login failed (${res ? (res.error || 'error') : 'error'}). Edit password, press Tab for username, or F3 to quit.`;
      state.statusMessage = '';
      ctx.requestRender();
    }
  }

  async function doExplicitLogout() {
    state.statusLine = 'Revoking session via POST /logout...';
    ctx.requestRender();
    const r = await backend.logout({ revoke: true });
    _password = '';
    state.passwordLen = 0;
    state.account = null;
    state.authenticated = false;
    state.phase = 'username';
    state.error = null;
    state.statusMessage = r.hadSession
      ? (r.ok || r.httpStatus === 200 ? 'Logged out — session revoked on server and local cookie cleared.' : `Local cookie cleared; server logout returned HTTP ${r.httpStatus}.`)
      : 'Local session cookie cleared (no active session to revoke).';
    state.statusLine = 'Logged out.';
    state.loginCount = backend.loginCount;
    ctx.requestRender();
    return r;
  }

  const screen = {
    id: 'login',
    state,
    render,
    isEditing() { return !closed && (state.phase === 'username' || state.phase === 'password'); },
    async doExplicitLogout() { return doExplicitLogout(); },
    async doLogin() { return doLogin(); },

    async onEnter() {
      if (closed) return;
      if (options.skipRestore) {
        state.phase = 'username';
        ctx.requestRender();
        return;
      }
      state.phase = 'checking';
      state.statusLine = 'Restoring session (GET /session only, no /login)...';
      ctx.requestRender();
      let res;
      try {
        res = await backend.restoreOnly();
      } catch (e) {
        res = { ok: false, status: 'network_error', error: String((e && e.message) || e) };
      }
      if (closed) return;
      state.loginCount = backend.loginCount;
      if (res && res.ok) {
        state.authenticated = true;
        state.account = res.account || null;
        state.phase = 'authenticated';
        state.statusMessage = `Session restored for ${(res.account && (res.account.username || res.account.displayName)) || 'account'}.`;
        state.statusLine = `Session restored (loginCount=${res.loginCount}).`;
        ctx.requestRender();
        if (ctx.onAuthenticated) ctx.onAuthenticated(state.account, { restored: true });
      } else {
        state.authenticated = false;
        state.phase = 'username';
        if (res && res.status === 'no_cookie') {
          state.statusMessage = 'No saved session cookie found — log in below.';
        } else if (res && (res.status === 'needsAuth' || res.httpStatus === 401 || res.httpStatus === 403)) {
          state.statusMessage = 'Saved session expired or rejected by server — log in below.';
        } else {
          state.statusMessage = `Could not verify saved session (${(res && (res.error || res.status)) || 'network error'}). You can still log in below.`;
        }
        state.statusLine = `Restore check finished (loginCount=${res && res.loginCount !== undefined ? res.loginCount : backend.loginCount}, 0 auto /login).`;
        ctx.requestRender();
      }
    },

    async handleKey(ev) {
      if (closed) return;
      if (ev.type === 'paste') {
        const txt = String(ev.text || '').replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '');
        if (state.phase === 'username') state.usernameInput = (state.usernameInput + txt).slice(0, 100);
        else if (state.phase === 'password') { _password = (_password + txt).slice(0, 256); state.passwordLen = _password.length; }
        ctx.requestRender();
        return;
      }
      if (ev.name === 'ctrl-c' || (ev.name === 'ctrl' && ev.ch === 'q')) {
        ctx.quitKeepSession();
        return;
      }
      if (ev.name === 'f2') {
        await doExplicitLogout();
        return;
      }
      if (ev.name === 'f3') {
        ctx.quitKeepSession();
        return;
      }

      if (state.phase === 'username' || state.phase === 'password') {
        if (ev.name === 'tab') {
          if (state.phase === 'username') {
            state.username = String(state.usernameInput || '').trim();
            if (state.username) { state.phase = 'password'; }
          } else {
            state.phase = 'username';
          }
          ctx.requestRender();
          return;
        }
        if (ev.name === 'esc') {
          if (state.phase === 'password') {
            _password = '';
            state.passwordLen = 0;
            state.phase = 'username';
            ctx.requestRender();
          } else {
            ctx.quitKeepSession();
          }
          return;
        }
        if (ev.name === 'backspace') {
          if (state.phase === 'username') {
            const arr = Array.from(state.usernameInput || '');
            arr.pop();
            state.usernameInput = arr.join('');
          } else {
            const arr = Array.from(_password);
            arr.pop();
            _password = arr.join('');
            state.passwordLen = _password.length;
          }
          ctx.requestRender();
          return;
        }
        if (ev.name === 'enter') {
          if (state.phase === 'username') {
            const u = String(state.usernameInput || '').trim();
            if (!u) {
              state.error = 'Username is required before password.';
              ctx.requestRender();
              return;
            }
            state.username = u;
            state.phase = 'password';
            state.error = null;
            ctx.requestRender();
          } else {
            await doLogin();
          }
          return;
        }
        if (ev.name === 'char' && ev.ch) {
          const ch = ev.ch.replace(/[\u0000-\u001f\u007f]/g, '');
          if (state.phase === 'username') {
            state.usernameInput = (state.usernameInput + ch).slice(0, 100);
          } else {
            _password = (_password + ch).slice(0, 256);
            state.passwordLen = _password.length;
          }
          ctx.requestRender();
          return;
        }
        return;
      }

      if (ev.name === 'enter') {
        if (state.phase === 'authenticated' && ctx.goLobby) ctx.goLobby();
        return;
      }
      if (ev.name === 'char') {
        const k = ev.ch;
        if (k === 'q') { ctx.quitKeepSession(); return; }
        if (k === 'L' || k === 'l') { await doExplicitLogout(); return; }
        if (k === 't') { if (ctx.cycleTheme) ctx.cycleTheme(); return; }
        if (k === '?') { if (ctx.showHelp) ctx.showHelp('login'); return; }
      }
    },

    async close() {
      closed = true;
      _password = '';
      state.passwordLen = 0;
    },
  };

  return screen;
}

module.exports = { renderLogin, createLoginScreen };
