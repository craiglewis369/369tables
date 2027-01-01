#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { URL } = require('url');

const { nextTheme, normalizeThemeName, makePainter, cleanText, truncateVisible, composeGrid, borderBox, wrapPlain } = require('./tui/ansi.cjs');
const { defaultConfigDir, ensureConfigDir, loadConfig, saveConfig, cookieFilePath } = require('./tui/config.cjs');
const { KeyDecoder } = require('./tui/keys.cjs');
const { formatDurationMs, fmtDateTime, parseBgMoveInput, chessPieceGlyph } = require('./tui/format.cjs');
const { createBackend, STAGING_ORIGIN } = require('./tui/backend.cjs');
const { cubeState, cubeViewInfo, cubePreviewInfo, defaultPracticePlayableCubeRules, formatCubeRatios } = require('./backgammon-core.cjs');
const { cleanupTrackedGame, cleanupAllStagingBotGames } = require('./tui/cleanup.cjs');
const { createLoginScreen, renderLogin } = require('./tui/screens/login.cjs');
const { createLobbyScreen, buildLobbyPanes } = require('./tui/screens/lobby.cjs');
const { screenHeader } = require('./tui/screens/common.cjs');

const DEFAULT_SERVER = 'https://369tables.app';
const ENV_SERVER_KEY = 'TABLES369_SERVER';

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch (_) {
    return '0.0.0';
  }
}

function parseArgs(argv = process.argv.slice(2), env = process.env) {
  const result = {
    help: false,
    version: false,
    server: null,
    serverSource: 'default',
    configDir: null,
    configDirSource: 'default',
    ascii: false,
    asciiFromFlag: false,
    line: false,
    errors: [],
  };

  let envServer = null;
  if (env && typeof env[ENV_SERVER_KEY] === 'string' && env[ENV_SERVER_KEY].trim() !== '') {
    envServer = env[ENV_SERVER_KEY].trim();
    result.server = envServer;
    result.serverSource = 'env';
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      result.help = true;
    } else if (arg === '--version' || arg === '-V') {
      result.version = true;
    } else if (arg === '--line') {
      result.line = true;
    } else if (arg === '--ascii') {
      result.ascii = true;
      result.asciiFromFlag = true;
    } else if (arg === '--server') {
      const val = argv[i + 1];
      if (val === undefined || val === '' || val.startsWith('--')) {
        result.errors.push('--server requires a URL value (e.g. --server http://127.0.0.1:3701)');
      } else {
        result.server = val;
        result.serverSource = 'flag';
        i += 1;
      }
    } else if (arg.startsWith('--server=')) {
      const val = arg.slice('--server='.length);
      if (!val) result.errors.push('--server= requires a non-empty URL value');
      else {
        result.server = val;
        result.serverSource = 'flag';
      }
    } else if (arg === '--config-dir') {
      const val = argv[i + 1];
      if (val === undefined || val === '' || val.startsWith('--')) {
        result.errors.push('--config-dir requires a directory path value');
      } else {
        result.configDir = path.resolve(val);
        result.configDirSource = 'flag';
        i += 1;
      }
    } else if (arg.startsWith('--config-dir=')) {
      const val = arg.slice('--config-dir='.length);
      if (!val) result.errors.push('--config-dir= requires a non-empty directory path');
      else {
        result.configDir = path.resolve(val);
        result.configDirSource = 'flag';
      }
    } else {
      result.errors.push(`unknown argument: ${arg}`);
    }
  }

  const candidate = result.server === null ? DEFAULT_SERVER : result.server;
  try {
    const u = new URL(candidate);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      result.errors.push(`--server URL must use http or https (got ${u.protocol})`);
    } else if (u.username || u.password) {
      result.errors.push('--server URL must not embed username/password credentials');
    } else {
      result.server = u.origin;
    }
  } catch (_) {
    result.errors.push(`invalid --server URL: ${String(candidate)}`);
  }

  if (!result.configDir) {
    result.configDir = path.resolve(defaultConfigDir(env));
  }
  return result;
}

function formatHelp(server, serverSource, extra = {}) {
  const configDir = extra.configDir || defaultConfigDir();
  return [
    '369 Tables TTY client — zero-dependency terminal client (Backgammon, Chess, Lobby, DMs, Players)',
    '',
    'Usage: node tty.cjs [options]',
    '',
    'Options:',
    '  --server <url>     Server base URL (also --server=<url>). Overrides ' + ENV_SERVER_KEY + '.',
    `                     Default when neither is set: ${DEFAULT_SERVER}`,
    '  --config-dir <dir> Directory for 0600 config.json and 0600 cookies.json (dir mode 0700).',
    `                     Default: ${defaultConfigDir()} (resolved: ${configDir})`,
    '  --ascii            Use ASCII-only borders and board glyphs (no box-drawing or chess symbols).',
    '  --line             Line mode: read text commands on stdin, print plain text on stdout (no raw TTY).',
    `  ${ENV_SERVER_KEY}    Environment variable for server base URL.`,
    '  -h, --help         Show this help (includes resolved server URL and source). Zero network I/O.',
    '  -V, --version      Print version and exit. Zero network I/O.',
    '',
    'Session & safety rules:',
    '  - Boot performs restore-only GET /api/369tables/session with saved 0600 cookie; NEVER auto POST /login.',
    '  - Password login is manual (TUI login form, or explicit `login <username> <password>` in --line mode).',
    '  - Quit keeps your session cookie on disk and on the server (q where not typing, Ctrl+C, F3, line `quit`).',
    '  - F2 explicitly logs out (revokes server session via POST /api/369tables/logout and clears local cookie).',
    '  - Live default URL is only contacted when you run the client with a saved cookie or explicit login; ',
    '    --help and --version never open sockets.',
    '',
    'TUI global keys:',
    '  F2: log out (revoke)   F3 / Ctrl+C: quit (keep session)   F1 / ?: help   t: theme cycle (persisted)',
    '  Game screens: Esc returns to lobby (keeps session).',
    '',
    '--line mode commands:',
    '  help | status | lobby | players [query]',
    '  backgammon create [cube [bot]|cube-off|off|bot] | open <id> | bg [show] | roll | move <index|from/to>',
    '  cube preview | offer [confirm|<quoteKey>] | accept | decline | approve | withdraw (bg cube ... too)',
    '  chess create [w|b] | chess open <id> | chess [show] | chess move <e2e4|first> | move <e2e4>',
    '  chat [text]   dm [<networkId> | send <networkId> <text>]   cleanup [backgammon|chess] [gameId]',
    '  theme [name]  login <username> <password>   logout (revoke)   quit (keep session)',
    '',
    `Resolved server: ${server} (source: ${serverSource})`,
  ].join('\n');
}

function renderHelpFrame({ topic = 'general', cols = 80, rows = 24, ascii = false, theme = 'Midnight', noColor = false, env = process.env, serverUrl = '' } = {}) {
  const p = makePainter({ theme, noColor, ascii, env });
  const o = { cols, rows, ascii, theme: p.theme, p };
  const lines = [];
  lines.push(...screenHeader('Help - ' + String(topic || 'general'), ascii ? '' : '', o, p));
  const body = [
    `Server: ${serverUrl} (staging features on ${STAGING_ORIGIN})`,
    '',
    'Session & global keys:',
    '  Boot restores saved cookie via GET /session ONLY (never automatic /login).',
    '  F2: Log out now (revokes server session, clears cookie, returns to Login).',
    '  q (outside text input) / F3 / Ctrl+C: Quit keeping session cookie (never revokes).',
    '  t: Cycle theme Midnight -> Phosphor -> Amber -> Monochrome (persisted 0600 config.json).',
    '  F1 or ?: Open this help. Esc closes help.',
    '',
    'Lobby:',
    '  Arrows / j,k: move cursor   Left/Right/Tab: switch pane   Enter: open selected item',
    '  r: refresh   b: new free Backgammon vs bot (cube off)   B: new cube practice (opening first)',
    '  c: new free Chess vs bot   p: Players view   d / m: DM list view   q: quit keeping session',
    '',
    'Backgammon screen:',
    '  r: roll dice   Up/Down (j/k): highlight legal move   Enter: play highlighted legal move',
    '  m or : or a digit: type move (legal index like 3, or 8/3, bar/4, 5/off) then Enter',
    '  Tab or / or c: focus table chat input (120 chars max; Enter sends, Esc unfocuses)',
    '  Cube tables: d opens preview -> y/Enter sends exact quote key, n/Esc cancels (sends nothing).',
    '  a/x accept/decline (or approve/withdraw on revised quote) ONLY when cubeDecision.respond=true.',
    '  Cube-off legacy tables: d/a/x legacy cube routes.  u:refresh  Esc:lobby',
    '',
    'Chess screen:',
    '  Arrows: move board cursor   Enter: select piece / move to cursor square',
    '  Type a square (e.g. e2e4 or e7e8q) then Enter to move   m or :: open move prompt',
    '  Tab or /: chat input (120 max)   r: refresh   u: refresh too   Esc: back to lobby',
    '',
    'DM view:',
    '  Arrows/jk select thread (or compose row)   Enter opens thread / starts compose',
    '  Tab or / or i: focus compose input   Enter sends   Esc: list (or back to lobby)',
    '  Server dm_account_wait (account <24h) is surfaced with sendAvailableAt timestamp.',
    '',
    'Players view:',
    '  Arrows/jk select player   / or s or typing letters: filter   Enter: DM with player',
    '  r: refresh   Esc: back to lobby',
  ];
  const innerW = Math.max(10, cols - 6);
  const wrapped = [];
  for (const b of body) {
    if (!b) { wrapped.push(''); continue; }
    for (const w of wrapPlain(b, innerW)) wrapped.push(w);
  }
  const boxH = Math.max(6, rows - 4);
  const title = ascii ? `Help (${topic}) - Esc closes` : `Help (${topic}) — Esc closes`;
  lines.push(...borderBox(wrapped, cols, boxH, { title, ascii, p }));
  lines.push(truncateVisible('Press Esc, Enter, q or ? to return.', cols));
  return composeGrid(lines, cols, rows);
}

function createAppController(opts = {}) {
  const env = opts.env || process.env;
  const configDir = ensureConfigDir(opts.configDir || defaultConfigDir(env));
  let cfg = loadConfig(configDir);
  if (opts.ascii) {
    cfg = saveConfig(configDir, { ascii: true });
  }

  const state = {
    configDir,
    cookieFile: cookieFilePath(configDir),
    server: opts.server || DEFAULT_SERVER,
    theme: normalizeThemeName(opts.theme || cfg.theme || 'Midnight'),
    ascii: Boolean(opts.ascii || cfg.ascii),
    noColor: Boolean(opts.noColor),
    screenId: 'login',
    helpTopic: null,
    sessionEpoch: 0,
    createdGames: [],
    closed: false,
    lastError: null,
  };

  const backend = opts.backend || createBackend({
    server: state.server,
    configDir,
    cookieFile: state.cookieFile,
    onRequestLog: opts.onRequestLog || null,
  });
  state.server = backend.baseUrl;

  let cols = 80, rows = 24;
  function size() {
    if (typeof opts.getSize === 'function') {
      const s = opts.getSize() || {};
      return { cols: Math.max(20, Number(s.cols) || 80), rows: Math.max(10, Number(s.rows) || 24) };
    }
    return { cols, rows };
  }

  const screens = { login: null, lobby: null, dm: null, players: null };
  let gameScreen = null;
  let current = null;
  let renderScheduled = false;
  let quitPromise = null;
  let keyQueue = Promise.resolve();

  function renderDefaults() {
    const s = size();
    return { cols: s.cols, rows: s.rows, ascii: state.ascii, theme: state.theme, noColor: state.noColor, env };
  }

  function renderCurrent() {
    const s = size();
    if (state.helpTopic !== null) {
      return renderHelpFrame({ topic: state.helpTopic || 'general', ...renderDefaults(), serverUrl: state.server });
    }
    if (current && typeof current.render === 'function') {
      try {
        return current.render(renderDefaults());
      } catch (e) {
        state.lastError = String((e && e.message) || e);
      }
    }
    return renderLogin({ phase: 'username', error: state.lastError, serverUrl: state.server }, renderDefaults());
  }

  function emitRender() {
    renderScheduled = false;
    if (state.closed) return;
    const frame = renderCurrent();
    if (typeof opts.onRender === 'function') {
      try { opts.onRender(frame); } catch (_) {}
    }
  }

  function requestRender() {
    if (state.closed || renderScheduled) return;
    renderScheduled = true;
    if (typeof opts.onRender === 'function') {
      const t = setImmediate(() => emitRender());
      if (typeof t.unref === 'function' && opts.unrefRenderTimer) t.unref();
    }
  }

  function renderNow() {
    renderScheduled = false;
    emitRender();
  }

  async function safeLeaveScreen(s, { closeController = false } = {}) {
    if (!s) return;
    try { if (typeof s.onLeave === 'function') s.onLeave(); } catch (_) {}
    if (closeController || s === gameScreen) {
      try { if (typeof s.close === 'function') await s.close(); } catch (_) {}
    }
  }

  function clearSessionScreenCache() {
    for (const k of ['lobby', 'dm', 'players']) {
      const sc = screens[k];
      screens[k] = null;
      if (sc) { try { Promise.resolve(sc.close()).catch(() => {}); } catch (_) {} }
    }
  }

  function ensureLogin(options = {}) {
    if (!screens.login) {
      screens.login = createLoginScreen(ctx, {
        skipRestore: options.skipRestore !== undefined ? options.skipRestore : Boolean(opts.skipRestore),
        initialMessage: options.initialMessage || '',
      });
    }
    return screens.login;
  }

  function ensureLobby() {
    if (!screens.lobby) screens.lobby = createLobbyScreen(ctx);
    return screens.lobby;
  }

  function setCurrent(screen, id) {
    current = screen;
    state.screenId = id;
    requestRender();
  }

  async function goLobby(params = {}) {
    if (state.closed) return;
    state.helpTopic = null;
    const prev = current;
    const isGamePrev = prev && gameScreen && prev === gameScreen;
    if (isGamePrev) {
      gameScreen = null;
      await safeLeaveScreen(prev, { closeController: true });
    } else {
      await safeLeaveScreen(prev, { closeController: false });
    }
    const lobby = ensureLobby();
    if (params.focus) lobby.state.focus = params.focus;
    if (params.statusLine) lobby.state.statusLine = params.statusLine;
    setCurrent(lobby, 'lobby');
    if (params.skipRefresh) {
      requestRender();
    } else if (isGamePrev || prev !== lobby || params.forceRefresh) {
      lobby.onEnter({ quiet: params.quiet !== false, focus: params.focus });
    } else if (typeof lobby.onResume === 'function') {
      lobby.onResume(params);
    }
    requestRender();
  }

  function resolveGameScreenModule(kind) {
    if (kind === 'backgammon') return require('./tui/screens/backgammon.cjs');
    if (kind === 'chess') return require('./tui/screens/chess.cjs');
    throw new Error(`Unsupported TTY game kind: ${kind}`);
  }

  async function openGame(kind, id, options = {}) {
    if (state.closed) return { ok: false, error: 'app_closed' };
    state.helpTopic = null;
    const mod = resolveGameScreenModule(kind);
    const createFn = kind === 'backgammon' ? mod.createBackgammonScreen : mod.createChessScreen;
    const handle = options.handle || (kind === 'backgammon'
      ? backend.openBackgammon({ connectPush: options.connectPush !== false })
      : backend.openChess({ connectPush: options.connectPush !== false }));

    const prev = current;
    const prevWasGame = prev && gameScreen && prev === gameScreen;
    if (prevWasGame) gameScreen = null;
    await safeLeaveScreen(prev, { closeController: prevWasGame });

    const scr = createFn(ctx, {
      handle,
      gameId: id || options.gameId || null,
      connectPush: options.connectPush !== false,
      joinable: Boolean(options.joinable),
      created: Boolean(options.created),
    });
    gameScreen = scr;
    setCurrent(scr, kind);
    try {
      if (typeof scr.onEnter === 'function') await scr.onEnter({ gameId: id || options.gameId || handle.gameId });
    } catch (e) {
      scr.state.statusLine = 'Open error: ' + String((e && e.message) || e);
      scr.state.lastError = scr.state.statusLine;
    }
    requestRender();
    return { ok: true, screen: scr, handle };
  }

  async function newGame(kind, options = {}) {
    const opts = (options && typeof options === 'object') ? options : {};
    const wantCubeOn = kind === 'backgammon' && (opts.cube === true || Boolean(opts.cubeRules && typeof opts.cubeRules === 'object'));
    const wantCubeOffExplicit = kind === 'backgammon' && !wantCubeOn && (opts.cube === false || opts.cubeRules === null || opts.cubeRules === 'off');
    const cubeRulesToSend = wantCubeOn
      ? ((opts.cubeRules && typeof opts.cubeRules === 'object') ? opts.cubeRules : defaultPracticePlayableCubeRules())
      : null;
    const lobby = screens.lobby;
    if (lobby && state.screenId === 'lobby') {
      lobby.state.statusLine = kind === 'backgammon'
        ? (wantCubeOn ? 'Creating cube-enabled Backgammon practice...' : (wantCubeOffExplicit ? 'Creating cube-off Backgammon practice...' : 'Creating free Backgammon practice vs bot (cube off)...'))
        : 'Creating free Chess standard game vs bot...';
      lobby.state.loading = true;
      requestRender();
    }
    const handle = kind === 'backgammon'
      ? backend.openBackgammon({ connectPush: true })
      : backend.openChess({ connectPush: true });
    let r;
    try {
      if (kind === 'backgammon') {
        if (wantCubeOn) {
          const crOpts = { bot: opts.bot === true, cubeRules: cubeRulesToSend, connectPush: true };
          if (opts.cubeStake !== undefined) crOpts.cubeStake = opts.cubeStake;
          r = await handle.createPractice(crOpts);
        } else if (wantCubeOffExplicit) {
          r = await handle.createPractice({ bot: opts.bot === true, cubeRules: null, connectPush: true });
        } else {

          r = await handle.createPracticeVsBot({});
        }
      } else {
        r = await handle.createStandardVsBot({});
      }
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) };
    } finally {
      if (lobby) lobby.state.loading = false;
    }
    const gid = (r && (r.gameId || (r.game && r.game.id))) || handle.gameId || null;
    if (!r || !r.ok || !gid) {
      try { await handle.close('create_failed'); } catch (_) {}
      const msg = 'Create failed: ' + ((r && (r.message || r.error)) || 'unknown error');
      if (lobby) lobby.state.statusLine = msg;
      else state.lastError = msg;
      requestRender();
      return { ok: false, error: (r && r.error) || 'create_failed', result: r };
    }
    state.createdGames.push({ kind, id: gid });
    const res = await openGame(kind, gid, { handle, created: true });
    return { ok: true, gameId: gid, ...res };
  }

  function ensureDmScreen() {
    if (!screens.dm) {
      const { createDmScreen } = require('./tui/screens/dm.cjs');
      screens.dm = createDmScreen(ctx);
    }
    return screens.dm;
  }

  async function openDmThread(info = null, params = {}) {
    if (state.closed) return;
    state.helpTopic = null;
    const prev = current;
    const prevWasGame = prev && gameScreen && prev === gameScreen;
    if (prevWasGame) gameScreen = null;
    await safeLeaveScreen(prev, { closeController: prevWasGame });
    const scr = ensureDmScreen();
    setCurrent(scr, 'dm');
    if (typeof scr.onEnter === 'function') {
      await scr.onEnter(info && info.networkId ? { thread: info } : { view: 'list' });
    }
    requestRender();
  }

  async function openPlayers() {
    if (state.closed) return;
    state.helpTopic = null;
    return goLobby({ focus: 'players', quiet: true });
  }

  function cycleTheme() {
    state.theme = nextTheme(state.theme);
    saveConfig(state.configDir, { theme: state.theme });
    requestRender();
    return state.theme;
  }

  function showHelp(topic) {
    state.helpTopic = topic || state.screenId || 'general';
    requestRender();
  }

  function closeHelp() {
    state.helpTopic = null;
    requestRender();
  }

  async function requestLogout() {
    if (state.closed) return { ok: false, error: 'app_closed' };
    state.helpTopic = null;
    const prev = current;
    const prevIsLogin = prev && prev.id === 'login';
    if (prev && prevIsLogin) {

      clearSessionScreenCache();
      state.sessionEpoch += 1;
      const r = await prev.doExplicitLogout();
      if (gameScreen && gameScreen !== prev) {
        const gs = gameScreen; gameScreen = null;
        await safeLeaveScreen(gs, { closeController: true });
      }
      setCurrent(prev, 'login');
      return r;
    }

    if (gameScreen) {
      const gs = gameScreen;
      gameScreen = null;
      try { if (typeof gs.close === 'function') await gs.close(); } catch (_) {}
    }
    const r = await backend.logout({ revoke: true });
    clearSessionScreenCache();
    screens.login = null;
    state.sessionEpoch += 1;
    const freshLogin = ensureLogin({
      skipRestore: true,
      initialMessage: r && r.hadSession
        ? 'Logged out — session revoked on server and local cookie cleared.'
        : 'No active session was present; local cookie ensured cleared.',
    });
    freshLogin.state.statusLine = 'Logged out (F2 explicit revoke).';
    freshLogin.state.loginCount = backend.loginCount;
    setCurrent(freshLogin, 'login');
    return r;
  }

  async function quitKeepSession() {
    if (quitPromise) return quitPromise;
    quitPromise = (async () => {
      state.closed = true;
      state.helpTopic = null;

      const all = [gameScreen, screens.login, screens.lobby, screens.dm, screens.players].filter(Boolean);
      gameScreen = null;
      for (const k of Object.keys(screens)) screens[k] = null;
      for (const s of all) {
        try { if (typeof s.close === 'function') await s.close(); } catch (_) {}
      }
      try { await backend.close(); } catch (_) {}
      return { ok: true, keptSession: true, loginCount: backend.loginCount, loginPosts: backend.loginPostsOnWire() };
    })();
    return quitPromise;
  }

  async function dispatchKey(ev) {
    if (state.closed || !ev) return;
    if (ev.name === 'ctrl-c' || (ev.name === 'ctrl' && ev.ch === 'c')) {
      await quitKeepSession();
      return;
    }
    if (state.helpTopic !== null) {
      if (ev.name === 'esc' || ev.name === 'enter' || ev.name === 'f1' || (ev.name === 'char' && (ev.ch === 'q' || ev.ch === '?')) || ev.name === 'f3') {
        if (ev.name === 'f3') await quitKeepSession();
        else closeHelp();
      }
      return;
    }
    if (ev.name === 'f3') { await quitKeepSession(); return; }
    if (ev.name === 'f2') { await requestLogout(); return; }
    if (ev.name === 'f1') { showHelp(state.screenId); return; }

    if (current && typeof current.handleKey === 'function') {
      try {
        await current.handleKey(ev);
      } catch (e) {
        state.lastError = String((e && e.message) || e);
        if (current.state) current.state.statusLine = 'Error: ' + state.lastError;
        requestRender();
      }
    }
  }

  function handleKey(ev) {
    keyQueue = keyQueue.then(() => dispatchKey(ev)).catch(() => {});
    return keyQueue;
  }

  async function boot() {
    const login = ensureLogin({ skipRestore: Boolean(opts.skipRestore) });
    setCurrent(login, 'login');
    renderNow();
    if (typeof login.onEnter === 'function') {
      await login.onEnter();
    }

    return { screenId: state.screenId, phase: login.state.phase, loginCount: backend.loginCount };
  }

  const ctx = {
    backend,
    get state() { return state; },
    get screenId() { return state.screenId; },
    renderDefaults,
    requestRender,
    renderNow,
    handleKey,
    quitKeepSession,
    cycleTheme,
    showHelp,
    closeHelp,
    goLobby: (params) => goLobby(params || {}),
    openGame: (kind, id, o) => openGame(kind, id, o || {}),
    newGame: (kind, o) => newGame(kind, o || {}),
    openDmThread: (info, o) => openDmThread(info, o || {}),
    openDmList: () => openDmThread(null, { view: 'list' }),
    openPlayers: () => openPlayers(),
    requestLogout: () => requestLogout(),
    goLogin: async (options = {}) => {
      clearSessionScreenCache();
      screens.login = null;
      const login = ensureLogin(options);
      setCurrent(login, 'login');
      return login;
    },
    onAuthenticated: (account, info) => {

      Promise.resolve().then(() => {
        if (!state.closed && state.screenId === 'login') {
          goLobby({ quiet: false, forceRefresh: true, skipRefresh: false }).catch(() => {});
        }
      });
    },
  };

  return {
    id: 'app',
    state,
    backend,
    ctx,
    render: renderCurrent,
    renderDefaults,
    requestRender,
    renderNow,
    handleKey,
    boot,
    goLobby,
    openGame,
    newGame,
    openDmThread,
    openPlayers,
    cycleTheme,
    showHelp,
    closeHelp,
    requestLogout,
    quitKeepSession,
    getCurrentScreen: () => current,
  };
}

async function runTui(opts = {}) {
  const input = opts.input || process.stdin;
  const output = opts.output || process.stdout;
  const isTty = Boolean(input.isTTY && output.isTTY && typeof input.setRawMode === 'function');

  let app = opts.app || null;
  let closedTerm = false;
  function enterTerminal() {
    if (!isTty || closedTerm) return;
    input.setRawMode(true);
    input.resume();
    output.write('\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[2J\x1b[H');
  }
  function restoreTerminal() {
    if (!isTty || closedTerm) return;
    closedTerm = true;
    try { output.write('\x1b[?2004l\x1b[?25h\x1b[?1049l'); } catch (_) {}
    try { input.setRawMode(false); } catch (_) {}
    try { input.pause(); } catch (_) {}
  }

  if (!app) {
    app = createAppController({
      ...opts,
      onRender: opts.onRender || ((frame) => {
        if (!isTty) return;
        output.write('\x1b[H' + String(frame).split('\n').join('\r\n') + '\x1b[J');
      }),
      getSize: opts.getSize || (() => ({ cols: output.columns || 80, rows: output.rows || 24 })),
    });
  }

  if (!isTty) {
    restoreTerminal();
    throw new Error('runTui requires a TTY on stdin and stdout (use --line for pipe/line mode)');
  }

  const decoder = new KeyDecoder({
    onEvent: ev => { app.handleKey(ev).catch(() => {}); },
  });
  const onData = chunk => { try { decoder.feed(chunk); } catch (_) {} };
  const onResize = () => { app.requestRender(); };
  let resolveDone;
  const donePromise = new Promise(r => { resolveDone = r; });

  const onSignal = () => { app.quitKeepSession().then(() => resolveDone(0)).catch(() => resolveDone(1)); };
  const onUncaught = (err) => {
    try { restoreTerminal(); } catch (_) {}
    process.stderr.write('Fatal TTY error: ' + String((err && err.stack) || err) + '\n');
    app.quitKeepSession().finally(() => { process.exitCode = 1; resolveDone(1); });
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.once('uncaughtException', onUncaught);

  try {
    enterTerminal();
    input.on('data', onData);
    output.on('resize', onResize);
    await app.boot();
    app.renderNow();

    const poll = setInterval(() => {
      if (app.state.closed) resolveDone(0);
    }, 250);
    if (typeof poll.unref === 'function') poll.unref();

    const code = await donePromise;
    clearInterval(poll);
    return code;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('uncaughtException', onUncaught);
    input.removeListener('data', onData);
    output.removeListener('resize', onResize);
    try { decoder.dispose(); } catch (_) {}
    try { await app.quitKeepSession(); } catch (_) {}
    restoreTerminal();
  }
}

function tokenizeLine(line) {
  const s = String(line || '').trim();
  const tokens = [];
  let cur = '';
  let quote = null;
  let started = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (ch === '\\' && i + 1 < s.length && (s[i + 1] === quote || s[i + 1] === '\\')) { cur += s[++i]; continue; }
      cur += ch;
    } else {
      if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
      if (/\s/.test(ch)) {
        if (started || cur) { tokens.push(cur); cur = ''; started = false; }
        continue;
      }
      cur += ch;
    }
  }
  if (started || cur) tokens.push(cur);
  return tokens;
}

function cubeSummaryText(g, playersOverride) {
  const game = g || {};
  const c = cubeState(game);
  const players = playersOverride || (Array.isArray(game.players) ? game.players : Object.values(game.players || {})) || [];
  if (game.cubeRules && typeof game.cubeRules === 'object') {
    const ownerLabel = (game.cubeOwner === 0 || game.cubeOwner === 1) ? `seat${game.cubeOwner}` : 'centered';
    const off = game.doubleOffer !== null && game.doubleOffer !== undefined
      ? `pending offeredBy=seat${game.doubleOffer}`
      : 'none';
    const info = cubeViewInfo(game, Date.now(), null);
    let s = `value=${c.value} owner=${ownerLabel} offer=${off} ratios=${JSON.stringify(info.ratios || [1, 1])}`;
    if (info.spectator) {
      s += ` proposal=${info.proposal ? JSON.stringify(info.proposal) : 'none'}`;
    } else if (info.account) {
      s += ` net=${info.account.net} liab=${info.account.liability} respond=${info.decision ? String(info.decision.respond) : 'false'}`;
    }
    if (info.pendingOffer && info.deadlineMs !== null && info.remainingMs !== null) {
      s += ` deadlineInMs=${Math.max(0, Math.round(info.remainingMs))}`;
    }
    if (info.resultNet) s += ` resultNet=${JSON.stringify(info.resultNet)}`;
    return s;
  }
  const ownerLabel = c.owner === null || c.owner === undefined
    ? 'centered'
    : (c.ownerSeat !== null ? `seat${c.ownerSeat} (${cleanText((players[c.ownerSeat] && (players[c.ownerSeat].name || players[c.ownerSeat].username)) || '')})` : String(c.owner));
  let offerLabel = 'none';
  if (c.pendingOffer) {
    const byName = c.offeredBySeat !== null ? `seat${c.offeredBySeat}` : (c.offeredBy !== null ? String(c.offeredBy) : 'unknown');
    offerLabel = `pending value=${c.offer ? c.offer.value : c.value * 2} offeredBy=${byName}${c.offeredTo !== null ? ' offeredTo=seat' + c.offeredTo : ''}`;
  }
  return `value=${c.value} owner=${ownerLabel} offer=${offerLabel}`;
}

function bgSummaryLines(g, { ascii = true } = {}) {
  if (!g) return ['(no game state loaded)'];
  const b = Array.isArray(g.board) ? g.board : [];
  const pts = [];
  for (let i = 0; i < 24; i++) {
    const v = Number(b[i]) || 0;
    pts.push(`${i + 1}:${v === 0 ? '.' : v > 0 ? '+' + v : String(v)}`);
  }
  const players = Array.isArray(g.players) ? g.players : Object.values(g.players || {});
  const p0 = cleanText((players[0] && (players[0].name || players[0].username)) || 'p0');
  const p1 = cleanText((players[1] && (players[1].name || players[1].username)) || 'p1');
  const bar = Array.isArray(g.bar) ? g.bar : [0, 0];
  const off = Array.isArray(g.off) ? g.off : [0, 0];
  const dice = Array.isArray(g.dice) ? g.dice.join(',') : String(g.dice || '-');
  const legal = Array.isArray(g.legal) ? g.legal : [];
  const turnName = g.turn === 0 ? p0 : (g.turn === 1 ? p1 : String(g.turn));
  return [
    `Points: ${pts.join(' ')}`,
    `Bar: ${bar[0]}/${bar[1]} Off: ${off[0]}/${off[1]} (+0 seat0=${p0}, -0 seat1=${p1})`,
    `Dice: ${dice || '-'} rolled=${Boolean(g.rolled)} turn=${g.turn} (${turnName}) seat=${g.seat !== undefined ? g.seat : '?'} opening=${g.opening ? 'yes' : 'no'} review=${g.rollReview && Number(g.rollReview.until) > Date.now() ? 'active' : 'no'}`,
    `Legal moves (${legal.length}): ${legal.slice(0, 16).map((m, i) => `[${i + 1}] ${Number(m.from) < 0 || Number(m.from) > 23 ? 'bar' : Number(m.from) + 1}>${Number(m.to) < 0 || Number(m.to) > 23 ? 'off' : Number(m.to) + 1}(d${m.die})`).join(' ')}${legal.length > 16 ? ' ...' : ''}`,
    `Cube: ${cubeSummaryText(g, players)}`,
  ];
}

function chessSummaryLines(g) {
  if (!g) return ['(no game state loaded)'];
  const rows = [];
  const board = Array.isArray(g.board) ? g.board : [];
  for (let r = 0; r < 8; r++) {
    const rank = 8 - r;
    const cells = [];
    for (let c = 0; c < 8; c++) {
      const cell = Array.isArray(board[r]) ? board[r][c] : null;
      const ch = cell ? chessPieceGlyph(cell.type, cell.color, true) : '.';
      cells.push(ch);
    }
    rows.push(`  ${rank} ${cells.join(' ')}`);
  }
  rows.push('    a b c d e f g h');
  const hist = Array.isArray(g.history) ? g.history : [];
  const legal = Array.isArray(g.legal) ? g.legal : [];
  rows.push(`Turn: ${g.turn} color=${g.color || '?'} check=${Boolean(g.check)} status=${g.status} version=${g.version} legal=${legal.length} moves=${g.movesCount !== undefined ? g.movesCount : hist.length}`);
  rows.push(`SAN: ${hist.length ? hist.slice(-8).join(' ') : '(none)'}`);
  return rows;
}

async function runLineMode(opts = {}) {
  const env = opts.env || process.env;
  const input = opts.input || process.stdin;
  const output = opts.output || process.stdout;
  const configDir = ensureConfigDir(opts.configDir || defaultConfigDir(env));
  let cfg = loadConfig(configDir);
  if (opts.ascii) cfg = saveConfig(configDir, { ascii: true });

  const backend = opts.backend || createBackend({
    server: opts.server || DEFAULT_SERVER,
    configDir,
    cookieFile: cookieFilePath(configDir),
  });

  const lineState = {
    theme: normalizeThemeName(opts.theme || cfg.theme),
    ascii: Boolean(opts.ascii || cfg.ascii),
    account: null,
    handles: { backgammon: null, chess: null },
    lastKind: null,
    createdIds: { backgammon: new Set(), chess: new Set() },
    commandsRun: 0,
    quitDone: false,
    quitReason: null,
  };

  const writeRaw = s => { try { output.write(String(s) + '\n'); } catch (_) {} };
  function line(s = '') { writeRaw(String(s).replace(/[\r\n]+/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')); }

  async function closeHandles() {
    for (const k of ['backgammon', 'chess']) {
      const h = lineState.handles[k];
      lineState.handles[k] = null;
      if (h) { try { await h.close('line_close'); } catch (_) {} }
    }
  }

  let quitPromise = null;
  let rl = null;
  let resolveOuter = null;
  const outerDone = new Promise(r => { resolveOuter = r; });

  function doQuit(reason = 'quit') {
    if (quitPromise) return quitPromise;
    lineState.quitDone = true;
    lineState.quitReason = reason;
    quitPromise = (async () => {
      await closeHandles();
      try { await backend.close(); } catch (_) {}
      const summary = {
        code: 0,
        reason,
        keptSession: true,
        loginCount: backend.loginCount,
        loginPosts: backend.loginPostsOnWire(),
        commandsRun: lineState.commandsRun,
      };
      if (reason !== 'eof_silent') {
        line(`quit: session kept (cookie NOT revoked) · loginCount=${summary.loginCount} loginPosts=${summary.loginPosts}`.replace('·', '-'));
      }
      try { if (rl) rl.close(); } catch (_) {}
      resolveOuter(summary);
      return summary;
    })();
    return quitPromise;
  }

  function getHandle(kind) {
    return lineState.handles[kind] || null;
  }

  async function printBgState(g) {
    for (const l of bgSummaryLines(g, { ascii: lineState.ascii })) line(l);
  }
  async function printChessState(g) {
    for (const l of chessSummaryLines(g)) line(l);
  }

  function surfaceDmError(r) {
    if (!r) return 'no result';
    if (r.error === 'dm_account_wait') {
      const iso = r.sendAvailableAtIso || (r.sendAvailableAt ? new Date(Number(r.sendAvailableAt)).toISOString() : null);
      return `dm_account_wait (HTTP ${r.status || 403}): account age < 24h; sendAvailableAt=${r.sendAvailableAt || ''}${iso ? ' (' + iso + ')' : ''}`;
    }
    if (r.error === 'dm_pacing_wait') return `dm_pacing_wait: ${r.message || 'pacing wait'} retryAfterMs=${r.retryAfterMs}`;
    return `${r.error || 'error'}${r.message && r.message !== r.error ? ': ' + r.message : ''} (HTTP ${r.status || 0})`;
  }

  async function execLine(rawLine) {
    if (lineState.quitDone) return;
    const trimmed = String(rawLine || '').trim();
    if (!trimmed) { promptIfTty(); return; }
    lineState.commandsRun += 1;
    const toks = tokenizeLine(trimmed);
    const cmd = String(toks[0] || '').toLowerCase();
    const rest = toks.slice(1);

    try {
      if (cmd === 'quit' || cmd === 'exit' || cmd === 'q') {
        await doQuit('quit');
        return;
      }
      if (cmd === 'help' || cmd === 'h' || cmd === '?') {
        for (const l of [
          'Line commands: help, status, lobby, players [q], theme [name], cleanup [backgammon|chess] [id],',
          '  backgammon create [cube [bot]|cube-off] | open <id> | show (or bg ...), roll, move <index|from/to>, chat [text]',
          '  cube preview | offer [confirm|<quoteKey>] | accept | decline | approve | withdraw',
          '  (bg cube ... aliases: double -> cube offer, accept-double, decline-double; cube offer bare on cube game never POSTs)',
          '  chess create [w|b] | open <id> | show, chess move <e2e4|first>, move <e2e4>',
          '  dm [networkId | send <networkId> <text>], login <user> <pass> (explicit only), logout (revoke), quit (keep session)',
        ]) line(l);
        promptIfTty();
        return;
      }
      if (cmd === 'status') {
        const r = await backend.checkSession();
        line(`Server: ${backend.baseUrl} (staging=${backend.isStaging})`);
        if (r && r.ok) {
          lineState.account = r.account || lineState.account;
          const a = lineState.account || {};
          line(`Session: ok (HTTP ${r.httpStatus || 200}) | Account: ${a.username || '?'} (${a.displayName || a.name || a.username || '?'}) | networkId=${a.networkId || '?'}`);
        } else {
          line(`Session: ${(r && r.status) || 'unknown'} error=${(r && (r.error || '')) || '-'} HTTP=${(r && r.httpStatus) || 0} Account: (none)`);
        }
        line(`loginCount: ${backend.loginCount} (POST /login wire count: ${backend.loginPostsOnWire()}) | theme=${lineState.theme} ascii=${lineState.ascii} cookieMode=${(r && r.cookieFileMode) || '0600'}`);
        promptIfTty();
        return;
      }
      if (cmd === 'theme') {
        if (rest[0]) {
          const n = normalizeThemeName(rest[0]);
          lineState.theme = n;
        } else {
          lineState.theme = nextTheme(lineState.theme);
        }
        cfg = saveConfig(configDir, { theme: lineState.theme });
        line(`Theme set to ${lineState.theme} (saved to config.json, mode 0600)`);
        promptIfTty();
        return;
      }
      if (cmd === 'login') {
        const u = rest[0], pass = rest.slice(1).join(' ') || '';
        if (!u || !pass) {
          line('Usage: login <username> <password>  (explicit user command only; never automatic)');
        } else {
          const r = await backend.loginExplicit(u, pass);
          line(`Explicit login: ok=${Boolean(r && r.ok)} status=${r && r.status} error=${(r && r.error) || '-'} ${r && r.formatted ? r.formatted : ''} loginCount=${backend.loginCount}`);
          if (r && r.ok) lineState.account = r.account;
        }
        promptIfTty();
        return;
      }
      if (cmd === 'logout') {
        await closeHandles();
        const r = await backend.logout({ revoke: true });
        lineState.account = null;
        line(`logout: revoked session on server ok=${Boolean(r && r.ok)} hadSession=${r && r.hadSession} httpStatus=${r && r.httpStatus} loginCount=${backend.loginCount}`);
        promptIfTty();
        return;
      }
      if (cmd === 'lobby' || cmd === 'l' || cmd === 'refresh') {
        const lf = backend.getLobby();
        const sf = backend.getSocial();
        const snap = await lf.refresh({ force: true });
        await sf.getInbox({ forceRefresh: true }).catch(() => null);
        const s2 = lf.getSnapshot();
        const isnap = sf.getInboxSnapshot ? sf.getInboxSnapshot() : {};
        const acct = s2.account || backend.session.account || lineState.account || {};
        const bankBal = s2.bankBalance !== null && s2.bankBalance !== undefined ? s2.bankBalance : (s2.bank ? s2.bank.balance : 'n/a');
        const cur = s2.bank && s2.bank.currency ? s2.bank.currency : 'credits';
        const unread = Number((isnap && isnap.unread) || s2.unreadDm || 0);
        line(`Lobby: User: ${cleanText(acct.username || acct.displayName || '?')} | Bank: ${bankBal} ${cur} | Online: ${s2.onlineCount !== null && s2.onlineCount !== undefined ? s2.onlineCount : '?'} | DM unread: ${unread} | loginCount=${backend.loginCount}`);

        const panes = buildLobbyPanes({
          waitingTables: s2.waitingTables || [],
          activeGames: s2.activeGames || [],
          yourTurnGames: s2.yourTurnGames || [],
        });
        line(`Waiting tables (${panes.tables.length}):`);
        for (const t of panes.tables.slice(0, 25)) {
          line(`  ${t.id} [${t.kind}] ${cleanText(t.title)} ${t.seated}/${t.capacity} buyIn=${t.buyIn} ${t.mine ? 'mine' : ''}${t.practice ? ' practice' : (t.freePlay || Number(t.buyIn) === 0) ? ' free' : ''}`);
        }
        if (!panes.tables.length) line('  (none)');
        line(`My games / Your turn (${panes.mygames.length}):`);
        for (const g of panes.mygames.slice(0, 25)) {
          line(`  ${g.key || g.id} ${g.yourTurn ? '[YOUR TURN] ' : '[game] '}${cleanText(g.label || g.title || g.key)}`);
        }
        if (!panes.mygames.length) line('  (none)');
        if (s2.lastError) line('Lobby warnings: ' + cleanText(s2.lastError));
        promptIfTty();
        return;
      }
      if (cmd === 'players') {
        const sf = backend.getSocial();
        const r = await sf.listPlayers({ q: rest.join(' ') || '', withNetworkIds: false });
        if (!r || r.ok === false) {
          line('Players error: ' + ((r && (r.error || r.message)) || 'unknown'));
        } else {
          line(`Players (${r.players.length}):`);
          for (const p of r.players.slice(0, 30)) {
            const st = p.idle ? 'idle' : (p.online ? 'online' : 'offline');
            line(`  ${cleanText(p.displayName || p.username)} (@${cleanText(p.username)}) [${st}]`);
          }
          if (!r.players.length) line('  (none)');
        }
        promptIfTty();
        return;
      }
      if (cmd === 'dm') {
        const sf = backend.getSocial();
        if (rest[0] === 'send' && rest[1] && rest.length >= 3) {
          const to = rest[1];
          const text = rest.slice(2).join(' ');
          const r = await sf.sendDm({ to, text }, {});
          if (r && r.ok) line(`DM send: ok=true id=${r.id || ''} to=${to} length=${String(text).length}`);
          else line('DM send: ok=false ' + surfaceDmError(r));
        } else if (rest[0]) {
          const r = await sf.getThread(rest[0], {});
          if (!r || r.ok === false) line('DM thread error: ' + surfaceDmError(r));
          else {
            line(`DM thread ${rest[0]} (${(r.person && (r.person.name || r.person.username)) || ''}) messages=${r.messages.length}:`);
            for (const m of r.messages.slice(-15)) line(`  ${m.from === (sf.getInboxSnapshot().self && sf.getInboxSnapshot().self.networkId) ? 'me' : 'them'}: ${cleanText(m.text)}`);
          }
        } else {
          const r = await sf.getInbox({});
          const snap = sf.getInboxSnapshot();
          line(`DM inbox: threads=${(snap.threads || []).length} unread=${snap.unread || 0} canSend=${snap.canSend} sendAvailableAt=${snap.sendAvailableAt || '-'}${snap.sendAvailableAtIso ? ' (' + snap.sendAvailableAtIso + ')' : ''}`);
          if (snap.canSend === false || snap.sendAvailableAt) {
            line(`DM policy: dm_account_wait or send disabled - available at ${snap.sendAvailableAtIso || snap.sendAvailableAt || 'unknown'}`);
          }
          for (const t of (snap.threads || []).slice(0, 20)) {
            const p = t.person || {};
            line(`  ${p.networkId || t.networkId || '?'} ${cleanText(p.name || p.username || '')} unread=${t.unread || 0} last=${cleanText((t.last && t.last.text) || '')}`);
          }
          if (r && r.ok === false) line('DM inbox error: ' + (r.error || ''));
        }
        promptIfTty();
        return;
      }
      if (cmd === 'cleanup') {
        if (!backend.isStaging) {
          line('cleanup skipped: staging-only (' + backend.baseUrl + ' != ' + STAGING_ORIGIN + ')');
        } else if (rest[0] === 'backgammon' || rest[0] === 'chess') {
          const kind = rest[0];
          const gid = rest[1];
          if (gid) {

            if (lineState.handles[kind]) {
              try { await lineState.handles[kind].close('pre_cleanup'); } catch (_) {}
              lineState.handles[kind] = null;
            }
            const r = await cleanupTrackedGame({ transport: backend.transport, kind, gameId: gid });
            line(`Cleanup ${kind} ${gid}: finishedOk=${Boolean(r && r.finishedOk)} action=${(r && r.action) || '-'} statusBefore=${(r && r.statusBefore) || '-'} statusAfter=${(r && r.statusAfter) || '-'} error=${(r && r.apiError) || '-'} loginCount=${backend.loginCount}`);
          } else {
            line(`Usage: cleanup ${kind} <gameId> (or bare 'cleanup' to sweep all own chip-free bot games)`);
          }
        } else {
          const acct = lineState.account || backend.session.account;
          await closeHandles();
          const r = await cleanupAllStagingBotGames({ transport: backend.transport, account: acct });
          line(`Cleanup all bot games: ok=${r.ok} bgCleaned=${r.backgammon.cleanedCount} chessCleaned=${r.chess.cleanedCount} bgRemaining=${r.backgammon.remainingEligible.length} chessRemaining=${r.chess.remainingEligible.length} loginCount=${backend.loginCount}`);
        }
        promptIfTty();
        return;
      }

      let kind = null, sub = null, args = [];
      if (cmd === 'backgammon' || cmd === 'bg') {
        kind = 'backgammon';
        sub = (rest[0] || 'show').toLowerCase();
        args = rest.slice(1);
      } else if (cmd === 'chess') {
        kind = 'chess';
        sub = (rest[0] || 'show').toLowerCase();
        args = rest.slice(1);
      } else if (cmd === 'roll' || cmd === 'r') {
        kind = 'backgammon'; sub = 'roll'; args = rest;
      } else if (cmd === 'cube') {
        kind = 'backgammon'; sub = 'cube'; args = rest;
      } else if (cmd === 'double') {
        kind = 'backgammon'; sub = 'cube'; args = ['offer', ...rest];
      } else if (cmd === 'accept-double') {
        kind = 'backgammon'; sub = 'cube'; args = ['accept', ...rest];
      } else if (cmd === 'decline-double') {
        kind = 'backgammon'; sub = 'cube'; args = ['decline', ...rest];
      } else if (cmd === 'approve-double') {
        kind = 'backgammon'; sub = 'cube'; args = ['approve', ...rest];
      } else if (cmd === 'withdraw-double') {
        kind = 'backgammon'; sub = 'cube'; args = ['withdraw', ...rest];
      } else if (cmd === 'move' || cmd === 'm') {
        if (lineState.lastKind === 'chess' && !lineState.handles.backgammon) { kind = 'chess'; sub = 'move'; args = rest; }
        else if (lineState.lastKind === 'chess' && !rest[0]) { kind = 'chess'; sub = 'move'; args = rest; }
        else if (lineState.lastKind === 'chess' && /^[a-h][1-8]/i.test(rest[0] || '')) { kind = 'chess'; sub = 'move'; args = rest; }
        else { kind = 'backgammon'; sub = 'move'; args = rest; }
      } else if (cmd === 'chat') {
        const h = (lineState.lastKind && lineState.handles[lineState.lastKind]) || lineState.handles.backgammon || lineState.handles.chess;
        if (!h || typeof h.getChat !== 'function') { line('Chat: no game handle open (open a game first).'); promptIfTty(); return; }
        if (!rest.length) {
          const r = await h.getChat({});
          if (!r || r.ok === false) line('Chat read error: ' + ((r && (r.message || r.error)) || 'error'));
          else {
            line(`Chat (${r.messages.length} msgs, canSend=${r.canSend}):`);
            for (const m of r.messages.slice(-12)) line('  ' + cleanText(m.text !== undefined ? ((m.name || m.username || m.senderName || '?') + ': ' + m.text) : JSON.stringify(m)));
          }
        } else {
          const text = rest.join(' ');
          const r = await h.sendChat(text, {});
          line(`Chat send: ok=${Boolean(r && r.ok)} len=${text.length}/120 ${r && r.ok ? '' : 'error=' + ((r && (r.error || r.message)) || 'error')}`);
        }
        promptIfTty();
        return;
      }

      if (!kind) {
        line(`Unknown command: ${cmd} (type 'help' for commands, 'quit' to exit)`);
        promptIfTty();
        return;
      }

      lineState.lastKind = kind;
      if (sub === 'create' || sub === 'new') {
        if (lineState.handles[kind]) {
          try { await lineState.handles[kind].close('replace_create'); } catch (_) {}
        }
        const h = kind === 'backgammon' ? backend.openBackgammon({ connectPush: false }) : backend.openChess({ connectPush: false });
        lineState.handles[kind] = h;
        const argLow = args.map(a => String(a).toLowerCase());
        const bgCubeOn = argLow.includes('cube') || argLow.includes('--cube');
        const bgCubeOffExplicit = !bgCubeOn && (argLow.includes('off') || argLow.includes('cube-off') || argLow.includes('--no-cube') || argLow.includes('--cube-off'));
        const bgBotFlag = argLow.includes('bot');
        let r;
        if (kind === 'backgammon') {
          if (bgCubeOn) {

            r = await h.createPractice({ bot: bgBotFlag, cubeRules: defaultPracticePlayableCubeRules(), cubeStake: 100, connectPush: false, waitForPushMs: 0 });
          } else if (bgCubeOffExplicit) {

            r = await h.createPractice({ bot: bgBotFlag, cubeRules: null, connectPush: false, waitForPushMs: 0 });
          } else {

            r = await h.createPracticeVsBot({ connectPush: false, waitForPushMs: 0 });
          }
        } else {
          r = await h.createStandardVsBot({ color: (args[0] === 'b' || args[0] === 'black') ? 'b' : 'w', connectPush: false, waitForPushMs: 0 });
        }
        const gid = (r && (r.gameId || (r.game && r.game.id))) || h.gameId || null;
        if (r && r.ok && gid) {
          lineState.createdIds[kind].add(gid);
          const g = r.game || h.store.game;
          if (kind === 'backgammon') {
            const crTxt = g && g.cubeRules && typeof g.cubeRules === 'object' ? JSON.stringify(g.cubeRules) : 'off';
            line(`Backgammon created: ok=true id=${gid} status=${g && g.status} version=${g && g.version} buyIn=${g && g.buyIn} seat=${g && g.seat} loginCount=${backend.loginCount} cubeRules=${crTxt}`);
            await printBgState(g);
          } else {
            line(`Chess created: ok=true id=${gid} status=${g && g.status} color=${g && g.color} turn=${g && g.turn} version=${g && g.version} buyIn=${g && (g.buyIn || 0)} loginCount=${backend.loginCount}`);
            await printChessState(g);
          }
        } else {
          line(`${kind === 'backgammon' ? 'Backgammon' : 'Chess'} created: ok=false error=${(r && (r.error || r.message)) || 'create_failed'}`);
        }
        promptIfTty();
        return;
      }

      if (sub === 'open') {
        const gid = args[0];
        if (!gid) { line(`Usage: ${kind} open <gameId>`); promptIfTty(); return; }
        if (lineState.handles[kind]) {
          try { await lineState.handles[kind].close('replace_open'); } catch (_) {}
        }
        const h = kind === 'backgammon' ? backend.openBackgammon({ connectPush: false }) : backend.openChess({ connectPush: false });
        lineState.handles[kind] = h;
        const r = await h.load(gid, { connectPush: false });
        const g = r.game || h.store.game;
        if (r && r.ok && g) {
          line(`${kind === 'backgammon' ? 'Backgammon' : 'Chess'} opened: ok=true id=${gid} status=${g.status} version=${g.version}`);
          if (kind === 'backgammon') await printBgState(g); else await printChessState(g);
        } else {
          line(`${kind} open failed: ${(r && (r.message || r.error)) || 'unknown'}`);
        }
        promptIfTty();
        return;
      }

      const h = getHandle(kind);
      if (!h) {
        line(`No ${kind} game open — run '${kind} create' or '${kind} open <id>' first.`);
        promptIfTty();
        return;
      }

      if (sub === 'show' || sub === 'board' || sub === 'state' || sub === 'info') {
        if (sub === 'state' || args[0] === 'refresh' || sub === 'board' || sub === 'show') {
          const gr = await h.getState({ gameId: h.gameId, forceUnbound: true });
          const g = (gr && gr.game) || h.store.game;
          if (kind === 'backgammon') {
            line(`Backgammon ${h.gameId}: ok=${gr ? gr.ok : true} status=${g && g.status} version=${g && g.version}`);
            await printBgState(g);
          } else {
            line(`Chess ${h.gameId}: ok=${gr ? gr.ok : true} status=${g && g.status} version=${g && g.version}`);
            await printChessState(g);
          }
        }
        promptIfTty();
        return;
      }

      if (kind === 'backgammon' && sub === 'cube') {
        const opRaw = String(args[0] || '').toLowerCase();
        const isPreview = opRaw === 'preview' || opRaw === 'show';
        const isOffer = opRaw === 'offer';
        const routeAction = (opRaw === 'accept' || opRaw === 'approve') ? 'accept'
          : (opRaw === 'decline' || opRaw === 'withdraw') ? 'decline' : null;
        if (!isPreview && !isOffer && !routeAction) {
          line('Usage: cube preview | cube offer [confirm|<quoteKey>] | cube accept | cube decline | cube approve | cube withdraw');
          promptIfTty();
          return;
        }
        const gr = await h.getState({ gameId: h.gameId, forceUnbound: true }).catch(() => null);
        const gPre = (gr && gr.game) || (h.store && h.store.game) || {};
        const onCubeRules = Boolean(gPre.cubeRules && typeof gPre.cubeRules === 'object');
        const label = isPreview ? 'preview' : (isOffer ? 'offer' : (opRaw === 'approve' || opRaw === 'withdraw' ? opRaw : routeAction));

        if (isPreview) {

          const info = cubeViewInfo(gPre, Date.now(), null);
          if (info.spectator) {
            line(`Cube preview: spectator=true proposal=${info.proposal ? JSON.stringify(info.proposal) : 'none'} ratios=${JSON.stringify(info.ratios || null)} (public only, 0 POSTs)`);
          } else if (info.preview) {
            const p = info.preview;
            line(`Cube preview: key=${p.key || 'none'} canOffer=${p.canOffer} add=${JSON.stringify(p.add)} ratios=${JSON.stringify(p.ratios)} passNet=${p.pass} youAdd=${p.youAdd} liabNow=${p.liabilityNow} liabAfter=${p.liabilityAfter}${p.blocked ? ' blocked=' + p.blocked : ''} (0 POSTs sent)`);
          } else {
            const why = !onCubeRules ? 'cube_rules_off' : (gPre.doubleOffer != null ? 'offer_pending' : 'not_eligible');
            line(`Cube preview: key=none canOffer=false reason=${why} (0 POSTs sent)`);
          }
          promptIfTty();
          return;
        }

        let r = null;
        if (isOffer) {
          const arg1 = args[1] !== undefined ? String(args[1]) : '';
          const a1Low = arg1.toLowerCase();
          if (!onCubeRules) {

            r = await h.double({ version: gPre.version });
          } else if (a1Low === 'confirm' || a1Low === 'yes') {
            const p = cubePreviewInfo(gPre);
            if (p && p.canOffer && p.key) {
              r = await h.double({ version: gPre.version, quote: p.key });
            } else {
              line(`Cube offer: ok=false error=${(p && p.blocked) || 'no_cube_quote'} key=none (0 POSTs sent) version=${gPre.version}`);
              promptIfTty();
              return;
            }
          } else if (arg1) {

            r = await h.double({ version: gPre.version, quote: arg1 });
          } else {

            const p = cubePreviewInfo(gPre);
            line(`Cube offer: ok=false error=quote_required detail=run cube offer confirm or cube offer <quoteKey> key=${p && p.key ? p.key : 'none'} add=${p && p.add ? JSON.stringify(p.add) : 'null'} ratios=${p && p.ratios ? JSON.stringify(p.ratios) : 'null'} passNet=${p ? p.pass : 'null'} (0 POSTs sent) version=${gPre.version}`);
            promptIfTty();
            return;
          }
        } else {

          if (onCubeRules) {
            const info = cubeViewInfo(gPre, Date.now(), null);
            if (!info.canRespond) {
              const d = info.decision;
              line(`Cube ${label}: ok=false error=cube_respond_not_enabled respond=${d ? String(d.respond) : 'none'} doubleOffer=${gPre.doubleOffer !== undefined && gPre.doubleOffer !== null ? gPre.doubleOffer : 'null'} (0 POSTs sent) version=${gPre.version}`);
              promptIfTty();
              return;
            }
          }
          if (!onCubeRules) {
            r = routeAction === 'accept' ? await h.acceptDouble({}) : await h.declineDouble({});
          } else if (typeof h.cubeRespond === 'function') {
            r = await h.cubeRespond(routeAction, { version: gPre.version });
          } else {
            r = routeAction === 'accept' ? await h.acceptDouble({ version: gPre.version }) : await h.declineDouble({ version: gPre.version });
          }
        }

        const g = (r && (r.game || r.actionGame)) || h.store.game || {};
        const c = cubeSummaryText(g);
        if (r && r.ok) {
          const extra = (g.result && Array.isArray(g.result.net) ? ` net=${JSON.stringify(g.result.net)}` : '')
            + (g.winner !== undefined && g.winner !== null ? ` winner=${g.winner}` : '');
          line(`Cube ${label}: ok=true cube=${c} version=${g.version} status=${g.status}${extra}`);
        } else {
          const srvMsg = r && r.raw && typeof r.raw.message === 'string' ? r.raw.message : null;
          line(`Cube ${label}: ok=false error=${(r && r.error) || 'error'}${srvMsg ? ' message=' + srvMsg : ''}${r && r.message ? ' detail=' + r.message : ''} httpStatus=${(r && r.status) || 0} cube=${c} version=${g.version}${r && r.refreshedAfter409 ? ' refreshedAfter409=true' : ''}`);
        }
        promptIfTty();
        return;
      }

      if (kind === 'backgammon' && sub === 'roll') {
        const r = await h.roll({});
        const g = r.game || h.store.game || {};
        const legal = Array.isArray(g.legal) ? g.legal : [];
        line(`Roll: ok=${Boolean(r && r.ok)} dice=${JSON.stringify(g.dice || [])} legal=${legal.length} turn=${g.turn} version=${g.version} status=${g.status}${r && !r.ok ? ' error=' + (r.error || '') + ' ' + (r.message || '') : ''}`);
        promptIfTty();
        return;
      }

      if (sub === 'move') {
        const argText = args.join(' ').trim();
        if (kind === 'backgammon') {
          const gr = await h.getState({ gameId: h.gameId, forceUnbound: true });
          const g = (gr && gr.game) || h.store.game || {};
          const legal = Array.isArray(g.legal) ? g.legal : [];
          const p = parseBgMoveInput(argText, legal);
          if (!p.ok) {
            line(`BG move: ok=false parseError=${p.error} ${p.message || ''} legalCount=${legal.length}`);
          } else {
            const r = await h.move({ from: p.move.from, to: p.move.to, die: p.move.die });
            const g2 = r.game || h.store.game || {};
            line(`BG move: ok=${Boolean(r && r.ok)} move=${p.move.from}>${p.move.to}(d${p.move.die}) version=${g2.version} status=${g2.status}${r && !r.ok ? ' error=' + (r.error || '') + ' ' + (r.message || '') : ''}`);
          }
        } else {
          if (!argText) { line('Usage: chess move <e2e4>'); promptIfTty(); return; }
          const r = argText.toLowerCase() === 'first' || argText.toLowerCase() === 'auto'
            ? await h.moveFirst({})
            : await h.move(argText, {});
          const gr = await h.getState({ gameId: h.gameId, forceUnbound: true }).catch(() => ({ game: h.store.game }));
          const g = (gr && gr.game) || r.game || h.store.game || {};
          const lm = g.lastMove ? (g.lastMove.san || `${g.lastMove.from}${g.lastMove.to}`) : ((Array.isArray(g.history) && g.history.length) ? g.history[g.history.length - 1] : '-');
          line(`Chess move: ok=${Boolean(r && r.ok)} input=${argText} san=${lm} turn=${g.turn} check=${Boolean(g.check)} version=${g.version} status=${g.status}${r && !r.ok ? ' error=' + (r.error || '') + ' ' + (r.message || '') : ''}`);
        }
        promptIfTty();
        return;
      }

      line(`Unknown ${kind} subcommand: ${sub}`);
      promptIfTty();
    } catch (e) {
      line(`Command error (${cmd}): ${String((e && e.message) || e)}`);
      promptIfTty();
    }
  }

  const isTtyInput = Boolean(input.isTTY);
  function promptIfTty() {
    if (isTtyInput && !lineState.quitDone && rl) {
      try { rl.prompt(); } catch (_) {}
    }
  }

  line(`369tables TTY --line mode | Server: ${backend.baseUrl} | config-dir: ${configDir} (0700)`);
  line(`Session rule: restore-only GET /session on boot; never auto POST /login. Default live URL is not contacted here.`);

  let queue = Promise.resolve();
  rl = readline.createInterface({
    input,
    output: isTtyInput ? output : undefined,
    terminal: isTtyInput,
    crlfDelay: Infinity,
  });

  let sawClose = false;
  rl.on('line', rawLine => {
    queue = queue.then(() => execLine(rawLine)).catch(e => {
      line('Unhandled line error: ' + String((e && e.message) || e));
    });
  });
  rl.on('close', () => {
    if (sawClose) return;
    sawClose = true;
    queue = queue.then(async () => {
      if (!lineState.quitDone) await doQuit('eof');
    }).catch(() => {});
  });

  if (opts.autoRestore !== false) {
    try {
      const r = await backend.restoreOnly();
      if (r && r.ok) {
        lineState.account = r.account || null;
        line(`Session restored (GET /session only): Account=${r.account && (r.account.username || r.account.displayName)} loginCount=${backend.loginCount}`);
      } else {
        line(`Session restore: ${(r && r.status) || 'failed'} (loginCount=${backend.loginCount}) - no auto login performed.`);
      }
    } catch (e) {
      line(`Session restore exception: ${String((e && e.message) || e)} (loginCount=${backend.loginCount})`);
    }
  }

  if (isTtyInput) {
    try { rl.setPrompt('369> '); rl.prompt(); } catch (_) {}
  }

  return outerDone;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const parsed = parseArgs(argv, env);
  if (parsed.errors.length > 0) {
    for (const e of parsed.errors) process.stderr.write(`error: ${e}\n`);
    process.stderr.write('Run with --help for usage. No network requests were made.\n');
    return 2;
  }
  if (parsed.help) {
    process.stdout.write(formatHelp(parsed.server, parsed.serverSource, { configDir: parsed.configDir }) + '\n');
    return 0;
  }
  if (parsed.version) {
    process.stdout.write(readVersion() + '\n');
    return 0;
  }

  const isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY && typeof process.stdin.setRawMode === 'function');
  if (parsed.line || !isTty) {
    if (!parsed.line) {
      process.stderr.write('stdin/stdout is not a TTY; running in --line mode (pass --line explicitly to silence this notice).\n');
    }
    const summary = await runLineMode({
      server: parsed.server,
      configDir: parsed.configDir,
      ascii: parsed.ascii,
      env,
    });
    return summary && typeof summary.code === 'number' ? summary.code : 0;
  }

  return runTui({
    server: parsed.server,
    configDir: parsed.configDir,
    ascii: parsed.ascii,
    env,
  });
}

if (require.main === module) {
  Promise.resolve(main())
    .then(code => { process.exitCode = typeof code === 'number' ? code : 0; })
    .catch(err => {
      try { process.stdout.write('\x1b[?2004l\x1b[?25h\x1b[?1049l'); } catch (_) {}
      try { if (process.stdin.isTTY) process.stdin.setRawMode(false); } catch (_) {}
      process.stderr.write('tty client error: ' + String((err && err.stack) || err) + '\n');
      process.exitCode = 1;
    });
}

module.exports = {
  DEFAULT_SERVER,
  ENV_SERVER_KEY,
  STAGING_ORIGIN,
  parseArgs,
  formatHelp,
  renderHelpFrame,
  createAppController,
  runTui,
  runLineMode,
  tokenizeLine,
  main,
};
