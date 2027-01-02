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
const { createBankScreen } = require('./tui/screens/bank.cjs');
const { BankClient, formatBankTxLine, formatChips } = require('./bank-core.cjs');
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
    '  stratego (strat) create [h2h] | open <id> | show [id] | setup [id] | ready [id] | move <e2e4|from to|first> [id] | draw [id] | decline [id] (local server only)',
    '  solitaire (sol) create <draw1|draw3|1|3> [capacity 2] | open [id] | show [id] | draw [id] | move <waste-f1|t3-t5|first> [id] | finish [id] (local server only)',
    '  chess-multi (multi) create [3|4] [botsN] | open [id] | show | move <e2e4> | resign [id] (local server only)',
    '  blackjack (bj) create [name] | open [id] | tables | join <seat> | buyin <n> | bet <n> | deal | hit | stand | double | split | chat <text> | leave | close (local server only)',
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
    `Server: ${serverUrl} (local server features on ${STAGING_ORIGIN})`,
    '',
    'Session & global keys:',
    '  Boot restores saved cookie via GET /session ONLY (never automatic /login).',
    '  F2: Log out now (revokes server session, clears cookie, returns to Login).',
    '  q (outside text input) / F3 / Ctrl+C: Quit keeping session cookie (never revokes).',
    '  t: Cycle theme Midnight -> Phosphor -> Amber -> Monochrome (persisted 0600 config.json).',
    '  F1 or ?: Open this help. Esc closes help.',
    '',
    'Lobby:',
    '  Arrows / k (or Down) : move cursor (j = Rolling Jokers)   Left/Right/Tab: pane   Enter: open',
    '  Enter on buy-in BG table: confirm dialog (amount, balance before/after) -> y joins / n cancels',
    '  r: refresh   b: practice cube BG   B: Bank view (local server)   f: fixed buyIn 1 cube BG   F: fixed buy-in typed',
    '  c: new free Chess vs bot   g: Aggravation   j: Rolling Jokers   D: Dominoes   s: Stratego (local server)   o: Solitaire (local server)   M: Chess-Multi   x: Blackjack (local server)   p: Players   d/m: DMs   q: quit',
    '',
    'Stratego screen (local server only, lobby s or line stratego):',
    '  Setup: own preset deployment rows (DEFAULT_ARMY, manual placement not implemented); u = autoSetupAndReady preset',
    '  Active: Arrows cursor Enter select/move ( ) quiet * * attack; m or : type e2e4 or from/to indices (e.g. 60 70)',
    '  d: draw offer / accept (core draw)   x: decline draw (core declineDraw)   R: resign (y confirm / n or Esc cancel)',
    '  Tab / / / c: chat (120 max, Enter sends, Esc cancels)   r: refresh   v: flip   J: join free waiting   Esc: lobby',
    '',
    'Dominoes screen (lobby D or line dominoes):',
    '  Left/Right (h/l): hand tile cursor   Up/Down (k/j or [ ]) or e: target end for selected tile   Tab: next/end',
    '  Enter: play selected legal (index, end)   d: draw from boneyard (0 legal, pool>0)   p: pass (0 legal, pool=0)',
    '  J: join free waiting practice   r: refresh   c: chat (120 max, Enter sends, Esc cancels)   Esc: lobby',
    '',
    'Solitaire screen (local server only, lobby o or line solitaire):',
    '  Arrows/hjkl move cursor (zone pile + card index), Tab/w row jump, 1-7 jump column, w waste; d draw/recycle',
    '  Enter on face-up card/waste selects source stack; Enter on marked target moves (* tableau, + foundation, > cursor, = selected)',
    '  Backspace/x cancels selection   m or : typed move (waste-f1, t3-t5, t3.2-t5, f1-t3, first)   f finish (y/n confirm)',
    '  c chat (table chat registered for solitaire; 120 max)   r refresh   Esc: lobby',
    '',
    'Blackjack screen (local server only, lobby x or line blackjack/bj):',
    '  b bet (even 2+, default 2)   d deal   h hit   s stand   l double (label double)   p split   y buyin (default 100)   t chat (<=400 op chat)',
    '  x leave with y/n confirm (only y POSTs leave)   j join open seat   C close table (y/n)   Tab focus own hand   r refresh   q quit',
    '  Esc: cancels input/confirm first, else detaches to lobby WITHOUT leaving seat (leave is never automatic).',
    '  Lobby x: create + auto join seat 0 + auto buy-in 100 chips to rack (visible amounts), bet prompt prefilled 2; then b Enter, d deal.',
    '',
    'Chess-Multi screen (local server only, lobby M or line multi):',
    '  Absolute 14x14 board (files a-n, ranks 1-14); map=false cells blank, playable empty dot, 3-char cells (2-char compact)',
    '  Color = tag 0..3 + ANSI per color + case/parity (even UPPER/outline, odd lower/solid); legend maps tag -> player name',
    '  Arrows cursor, Enter select/move ( [] cursor, rev or {} sel, ( ) quiet target, * capture * from core legalNow )',
    '  Type a-n starts coordinate move (files a-n; m is file m, use : for blank prompt): e2e4 / e2e4q + Enter',
    '  Promotion prompt on core isPawnPromotion: q/r/b/n + Enter or bare Enter = default q (core computes confirmPromotion)',
    '  Tab or / chat (120 max via handle chat)   r refresh   R resign (y/n)   X cancel waiting (y/n)   q quit   Esc: lobby',
    '',
    'Bank screen (local server only, B from lobby):',
    '  1: balance/lifetime fields + bank.transactions   2/t: Transfer   3/s: Shop   j/k: move   r: refresh',
    '  Transfer: select recipient -> type amount -> Enter previews eligibility -> y sends single POST / n cancels',
    '  Shop: select item -> Enter -> confirm price & balance after -> y buys (already-owned never re-POSTs)',
    '  Esc or B: back to lobby   q: quit keeping session',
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

  const screens = { login: null, lobby: null, bank: null, dm: null, players: null };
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
    if (kind === 'aggravation') return require('./tui/screens/aggravation.cjs');
    if (kind === 'rolling-jokers') return require('./tui/screens/rolling-jokers.cjs');
    if (kind === 'dominoes') return require('./tui/screens/dominoes.cjs');
    if (kind === 'stratego') return require('./tui/screens/stratego.cjs');
    if (kind === 'solitaire') return require('./tui/screens/solitaire.cjs');
    if (kind === 'chess-multi') return require('./tui/screens/chess-multi.cjs');
    if (kind === 'blackjack') return require('./tui/screens/blackjack.cjs');
    throw new Error(`Unsupported TTY game kind: ${kind}`);
  }

  let sharedAgClient = null;
  function getAggravationClient() {
    if (sharedAgClient) return sharedAgClient;
    const { AggravationClient } = require('./aggravation-core.cjs');
    sharedAgClient = new AggravationClient({
      core: backend.core || null,
      transport: backend.transport,
      session: backend.session,
      flags: backend.flags || null,
    });
    return sharedAgClient;
  }

  async function openAggravationScreenFor(client, gameId, options = {}) {
    if (state.closed) return { ok: false, error: 'app_closed' };
    state.helpTopic = null;
    const prev = current;
    await safeLeaveScreen(prev, { closeController: Boolean(prev && prev.id === 'aggravation' && prev !== screens.aggravation) });
    const { createAggravationScreen } = require('./tui/screens/aggravation.cjs');
    const scr = createAggravationScreen(ctx, { client, gameId: gameId || null });
    screens.aggravation = scr;
    setCurrent(scr, 'aggravation');
    if (gameId) await scr.open(gameId, options);
    requestRender();
    return { ok: true, screen: scr, client };
  }

  let sharedRjClient = null;
  function getRollingJokersClient() {
    if (sharedRjClient) return sharedRjClient;
    const { RollingJokersClient } = require('./rolling-jokers-core.cjs');
    sharedRjClient = new RollingJokersClient({
      core: backend.core || null,
      transport: backend.transport,
      session: backend.session,
      flags: backend.flags || null,
    });
    return sharedRjClient;
  }

  async function openRollingJokersScreenFor(client, gameId, options = {}) {
    if (state.closed) return { ok: false, error: 'app_closed' };
    state.helpTopic = null;
    const prev = current;
    await safeLeaveScreen(prev, { closeController: Boolean(prev && prev.id === 'rolling-jokers' && prev !== screens.rollingJokers) });
    const { createRollingJokersScreen } = require('./tui/screens/rolling-jokers.cjs');
    const scr = createRollingJokersScreen(ctx, { client, gameId: gameId || null });
    screens.rollingJokers = scr;
    setCurrent(scr, 'rolling-jokers');
    if (gameId) await scr.open(gameId, options);
    requestRender();
    return { ok: true, screen: scr, client };
  }

  let sharedDomClient = null;
  function getDominoesClient() {
    if (sharedDomClient) return sharedDomClient;
    const { DominoesClient } = require('./dominoes-core.cjs');

    sharedDomClient = new DominoesClient({
      core: backend.core || null,
      transport: backend.transport,
      session: backend.session,
    });
    return sharedDomClient;
  }

  async function openDominoesScreenFor(client, gameId, options = {}) {
    if (state.closed) return { ok: false, error: 'app_closed' };
    state.helpTopic = null;
    const prev = current;
    const prevWasGame = Boolean(prev && ((gameScreen && prev === gameScreen) || prev.id === 'dominoes'));
    if (prevWasGame) gameScreen = null;
    await safeLeaveScreen(prev, { closeController: prevWasGame });
    const { createDominoesScreen } = require('./tui/screens/dominoes.cjs');
    const scr = createDominoesScreen(ctx, { client, gameId: gameId || null, joinable: Boolean(options && options.joinable) });
    screens.dominoes = scr;
    gameScreen = scr;
    setCurrent(scr, 'dominoes');
    if (gameId) await scr.open(gameId, options || {});
    requestRender();
    return { ok: true, screen: scr, client };
  }

  let sharedStratClient = null;
  function getStrategoClient() {
    if (!backend.isStaging) return null;
    if (sharedStratClient) return sharedStratClient;
    const { StrategoClient } = require('./stratego-core.cjs');

    sharedStratClient = new StrategoClient({
      core: backend.core || null,
      transport: backend.transport,
      session: backend.session,
    });
    return sharedStratClient;
  }

  async function openStrategoScreenFor(client, gameId, options = {}) {
    if (state.closed) return { ok: false, error: 'app_closed' };
    if (!backend.isStaging) {
      const msg = 'Stratego TTY screen is local-server-only (http://127.0.0.1:3701); current server is ' + backend.baseUrl + ' (0 POSTs sent).';
      const lobby = screens.lobby;
      if (lobby) { lobby.state.statusLine = msg; requestRender(); }
      return { ok: false, error: 'stratego_staging_only', message: msg, postsSent: 0 };
    }
    if (!client) client = getStrategoClient();
    if (!client) return { ok: false, error: 'stratego_client_unavailable', postsSent: 0 };
    state.helpTopic = null;
    const prev = current;
    const prevWasGame = Boolean(prev && ((gameScreen && prev === gameScreen) || prev.id === 'stratego'));
    if (prevWasGame) gameScreen = null;
    await safeLeaveScreen(prev, { closeController: prevWasGame || (prev && prev.id === 'stratego') });
    const { createStrategoScreen } = require('./tui/screens/stratego.cjs');
    const scr = createStrategoScreen(ctx, {
      client,
      gameId: gameId || null,
      joinable: Boolean(options && options.joinable),
      presetArmy: options && options.presetArmy,
      ownsClient: Boolean(options && options.ownsClient),
    });
    screens.stratego = scr;
    gameScreen = scr;
    setCurrent(scr, 'stratego');
    if (gameId) await scr.open(gameId, options || {});
    scr.onEnter({ gameId: gameId || null, skipOpen: true });
    requestRender();
    return { ok: true, screen: scr, client };
  }

  let sharedSolClient = null;
  function getSolitaireClient() {
    if (!backend.isStaging) return null;
    if (sharedSolClient) return sharedSolClient;
    const { SolitaireClient } = require('./solitaire-core.cjs');

    sharedSolClient = new SolitaireClient({
      transport: backend.transport,
      session: backend.session,
      reconnect: false,
    });
    return sharedSolClient;
  }

  async function openSolitaireScreenFor(client, gameId, options = {}) {
    if (state.closed) return { ok: false, error: 'app_closed' };
    if (!backend.isStaging) {
      const msg = 'Solitaire TTY screen is local-server-only (http://127.0.0.1:3701); current server is ' + backend.baseUrl + ' (0 POSTs sent).';
      const lobby = screens.lobby;
      if (lobby) { lobby.state.statusLine = msg; requestRender(); }
      return { ok: false, error: 'solitaire_staging_only', message: msg, postsSent: 0 };
    }
    if (!client) client = getSolitaireClient();
    if (!client) return { ok: false, error: 'solitaire_client_unavailable', postsSent: 0 };
    state.helpTopic = null;
    const prev = current;
    const prevWasGame = Boolean(prev && ((gameScreen && prev === gameScreen) || prev.id === 'solitaire'));
    if (prevWasGame) gameScreen = null;
    await safeLeaveScreen(prev, { closeController: prevWasGame || (prev && prev.id === 'solitaire') });
    const { createSolitaireScreen } = require('./tui/screens/solitaire.cjs');
    const scr = createSolitaireScreen(ctx, {
      client,
      gameId: gameId || null,
      joinable: Boolean(options && options.joinable),
      ownsClient: Boolean(options && options.ownsClient),
    });
    screens.solitaire = scr;
    gameScreen = scr;
    setCurrent(scr, 'solitaire');
    if (gameId) await scr.open(gameId, options || {});
    if (typeof scr.onEnter === 'function') await scr.onEnter({ gameId: gameId || null });
    requestRender();
    return { ok: true, screen: scr, client };
  }

  let sharedBlackjackClient = null;
  function getBlackjackClient() {
    if (!backend.isStaging) return null;
    if (sharedBlackjackClient) return sharedBlackjackClient;
    const { BlackjackClient } = require('./blackjack-core.cjs');
    sharedBlackjackClient = new BlackjackClient({ transport: backend.transport, session: backend.session, reconnect: false });
    return sharedBlackjackClient;
  }

  async function openBlackjackScreenFor(client, gameId, options = {}) {
    const opts = options || {};
    if (state.closed) return { ok: false, error: 'app_closed', postsSent: 0 };
    if (!backend.isStaging) {
      const msg = 'Blackjack TTY screen is local-server-only (http://127.0.0.1:3701); current server is ' + backend.baseUrl + ' (0 POSTs sent).';
      const lobby = screens.lobby;
      if (lobby) { lobby.state.statusLine = msg; requestRender(); }
      return { ok: false, error: 'blackjack_staging_only', message: msg, postsSent: 0 };
    }
    if (!client) client = opts.client || getBlackjackClient();
    if (!client) return { ok: false, error: 'blackjack_client_unavailable', postsSent: 0 };
    state.helpTopic = null;
    const prev = current;
    const prevWasGame = Boolean(prev && ((gameScreen && prev === gameScreen) || prev.id === 'blackjack'));
    if (prevWasGame) gameScreen = null;
    await safeLeaveScreen(prev, { closeController: prevWasGame || Boolean(prev && prev.id === 'blackjack') });
    const { createBlackjackScreen } = require('./tui/screens/blackjack.cjs');
    const scr = createBlackjackScreen(ctx, {
      client,
      gameId: gameId || null,
      joinable: Boolean(opts.joinable),
      ownsClient: Boolean(opts.ownsClient),
      bet: opts.bet,
      buyin: opts.buyin,
      statusLineAfterOpen: opts.statusLineAfterOpen,
    });
    screens.blackjack = scr;
    gameScreen = scr;
    setCurrent(scr, 'blackjack');
    if (gameId) await scr.open(gameId, { joinable: Boolean(opts.joinable) });
    if (typeof scr.onEnter === 'function') await scr.onEnter({ gameId: gameId || null, skipOpen: true });
    if (opts.statusLineAfterOpen) scr.state.statusLine = opts.statusLineAfterOpen;
    requestRender();
    return { ok: Boolean(scr.state.game), screen: scr, client: scr.client };
  }

  let sharedChessMultiClient = null;
  function getChessMultiClient() {
    if (!backend.isStaging) return null;
    if (sharedChessMultiClient) return sharedChessMultiClient;
    const { ChessMultiClient } = require('./chess-multi-core.cjs');

    sharedChessMultiClient = new ChessMultiClient({
      transport: backend.transport,
      session: backend.session,
      reconnect: false,
    });
    return sharedChessMultiClient;
  }

  async function openChessMultiScreenFor(client, gameId, options = {}) {
    const opts = options || {};
    if (state.closed) return { ok: false, error: 'app_closed', postsSent: 0 };
    if (!backend.isStaging) {
      const msg = 'Chess-Multi TTY screen is local-server-only (http://127.0.0.1:3701); current server is ' + backend.baseUrl + ' (0 POSTs sent).';
      const lobby = screens.lobby;
      if (lobby) { lobby.state.statusLine = msg; requestRender(); }
      return { ok: false, error: 'chess_multi_staging_only', message: msg, postsSent: 0 };
    }
    if (!opts.handle) {
      if (!client) client = opts.client || getChessMultiClient();
      if (!client) return { ok: false, error: 'chess_multi_client_unavailable', postsSent: 0 };
    }
    state.helpTopic = null;
    const prev = current;
    const prevWasGame = Boolean(prev && ((gameScreen && prev === gameScreen) || prev.id === 'chess-multi'));
    if (prevWasGame) gameScreen = null;
    await safeLeaveScreen(prev, { closeController: prevWasGame || Boolean(prev && prev.id === 'chess-multi') });
    const { createChessMultiScreen } = require('./tui/screens/chess-multi.cjs');
    const scrOpts = {
      gameId: gameId || null,
      joinable: Boolean(opts.joinable),
      chatPollMs: opts.chatPollMs,
      cleanupOnExit: Boolean(opts.cleanupOnExit),
    };
    if (opts.handle) {
      scrOpts.handle = opts.handle;
      if (opts.ownsHandle !== undefined) scrOpts.ownsHandle = opts.ownsHandle;
    } else {
      scrOpts.client = client;
      scrOpts.ownsClient = false;
      scrOpts.ownsHandle = true;
    }
    const scr = createChessMultiScreen(ctx, scrOpts);
    screens['chess-multi'] = scr;
    gameScreen = scr;
    setCurrent(scr, 'chess-multi');
    if (gameId) await scr.open(gameId, { joinable: Boolean(opts.joinable) });
    if (typeof scr.onEnter === 'function') scr.onEnter({ gameId: gameId || null, skipOpen: true });
    requestRender();
    return { ok: Boolean(scr.state.game), screen: scr, client: scr.client, handle: scr.handle };
  }

  async function openGame(kind, id, options = {}) {
    if (state.closed) return { ok: false, error: 'app_closed' };
    if (kind === 'blackjack') {
      return openBlackjackScreenFor((options && options.client) || null, id, options || {});
    }
    if (kind === 'chess-multi') {
      return openChessMultiScreenFor((options && options.client) || null, id, options || {});
    }
    if (kind === 'solitaire') {
      return openSolitaireScreenFor((options && options.client) || getSolitaireClient(), id, options || {});
    }
    if (kind === 'stratego') {
      if (!backend.isStaging) return openStrategoScreenFor(null, id, options || {});
      return openStrategoScreenFor((options && options.client) || getStrategoClient(), id, options || {});
    }
    if (kind === 'dominoes') return openDominoesScreenFor((options && options.client) || getDominoesClient(), id, options || {});
    if (kind === 'rolling-jokers') return openRollingJokersScreenFor((options && options.client) || getRollingJokersClient(), id, options || {});
    if (kind === 'aggravation') return openAggravationScreenFor((options && options.client) || getAggravationClient(), id, options || {});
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
    if (kind === 'blackjack') {
      if (!backend.isStaging) {
        const msg = 'Blackjack TTY is local-server-only (http://127.0.0.1:3701); current server is ' + backend.baseUrl + ' (0 POSTs sent).';
        const lobby = screens.lobby;
        if (lobby) { lobby.state.statusLine = msg; requestRender(); }
        return { ok: false, error: 'blackjack_staging_only', message: msg, postsSent: 0 };
      }
      const client = opts.client || getBlackjackClient();
      try { if (!client.me || client.admin === null || client.admin === undefined) await client.list({ bind: false, ensurePush: false }); } catch (_) {}
      const name = opts.name || ('BJ TTY ' + new Date().toISOString().slice(11, 19));
      let r;
      try { r = await client.create({ name, bind: opts.connectPush !== false }); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      if (!r || !r.ok || !(r.gameId || (r.game && r.game.id))) {
        const msg = (r && (r.error || r.message)) || 'blackjack_create_failed';
        const lobby = screens.lobby;
        if (lobby) { lobby.state.statusLine = 'Blackjack create failed: ' + msg; requestRender(); }
        return { ok: false, error: (r && r.error) || msg, result: r, postsSent: (r && r.postsSent) || 0 };
      }
      const gid = r.gameId || r.game.id;
      const seat = Number.isInteger(opts.seat) ? opts.seat : 0;
      const buyinAmt = opts.buyin !== undefined ? opts.buyin : 100;
      const jr = await client.join({ seat, gameId: gid });
      const br = jr && jr.ok ? await client.buyin(buyinAmt, { gameId: gid }) : { ok: false, error: 'join_failed' };
      const gAfter = (br && br.game) || client.store.game || {};
      const myS = client.mySeat ? client.mySeat(gAfter) : null;
      const rack = myS && myS.session ? myS.session.rack : '?';
      state.createdGames.push({ kind: 'blackjack', id: gid });
      const betDefault = opts.bet !== undefined ? opts.bet : 2;
      const summary = 'Created "' + name + '" (' + gid + '): auto join s' + seat + ' ' + (jr && jr.ok ? 'ok' : 'FAILED(' + ((jr && jr.error) || '') + ')') + ' + auto buyin ' + buyinAmt + ' ' + (br && br.ok ? 'ok' : 'FAILED(' + ((br && br.error) || '') + ')') + ' -> rack ' + rack + '. Bet ' + betDefault + ' prompt ready: press b then Enter, then d deal.';
      const opened = await openBlackjackScreenFor(client, gid, { joinable: false, bet: betDefault, buyin: buyinAmt, statusLineAfterOpen: summary });
      return { ok: Boolean(opened.ok), gameId: gid, joinResult: jr, buyinResult: br, ...opened };
    }
    if (kind === 'chess-multi') {
      if (!backend.isStaging) {
        const msg = 'Chess-Multi TTY is local-server-only (http://127.0.0.1:3701); current server is ' + backend.baseUrl + ' (0 POSTs sent).';
        const lobby = screens.lobby;
        if (lobby) { lobby.state.statusLine = msg; requestRender(); }
        return { ok: false, error: 'chess_multi_staging_only', message: msg, postsSent: 0 };
      }
      const client = opts.client || getChessMultiClient();
      const playerCount = opts.playerCount !== undefined ? opts.playerCount : 3;
      const bots = opts.bots !== undefined ? opts.bots : 2;
      let r;
      try {
        if (opts.vsBots === true) r = await client.createPracticeVsBot({ ...opts, playerCount, bots: opts.bots !== undefined ? opts.bots : (playerCount - 1) });
        else r = await client.createPractice({ ...opts, playerCount, bots, freePlay: true, confirmBuyIn: 0 });
      } catch (e) {
        r = { ok: false, error: String((e && e.message) || e) };
      }
      if (!r || !r.ok || !(r.gameId || (r.game && r.game.id))) {
        const msg = (r && (r.error || r.message)) || 'chess_multi_create_failed';
        const lobby = screens.lobby;
        if (lobby) { lobby.state.statusLine = 'Chess-Multi create failed: ' + msg; requestRender(); }
        return { ok: false, error: (r && r.error) || msg, result: r, postsSent: (r && r.postsSent) || 0 };
      }
      const gid = r.gameId || r.game.id;
      state.createdGames.push({ kind: 'chess-multi', id: gid });
      const opened = await openChessMultiScreenFor(client, gid, { joinable: false, handle: undefined });
      return { ok: Boolean(opened.ok), gameId: gid, ...opened };
    }
    if (kind === 'solitaire') {
      if (!backend.isStaging) {
        const msg = 'Solitaire TTY is local-server-only (http://127.0.0.1:3701); current server is ' + backend.baseUrl + ' (0 POSTs sent).';
        const lobby = screens.lobby;
        if (lobby) { lobby.state.statusLine = msg; requestRender(); }
        return { ok: false, error: 'solitaire_staging_only', message: msg, postsSent: 0 };
      }
      const client = opts.client || getSolitaireClient();
      let r;
      try {
        r = await client.createPractice({
          draw: opts.draw !== undefined ? opts.draw : 1,
          capacity: opts.capacity !== undefined ? opts.capacity : 1,
          playMode: opts.playMode || 'simultaneous',
          value: opts.value !== undefined ? opts.value : 1,
        });
      } catch (e) {
        r = { ok: false, error: String((e && e.message) || e) };
      }
      if (!r || !r.ok || !(r.gameId || (r.game && r.game.id))) {
        const msg = (r && (r.error || r.message)) || 'solitaire_create_failed';
        const lobby = screens.lobby;
        if (lobby) { lobby.state.statusLine = 'Solitaire create failed: ' + msg; requestRender(); }
        return { ok: false, error: (r && r.error) || msg, result: r };
      }
      const gid = r.gameId || r.game.id;
      state.createdGames.push({ kind: 'solitaire', id: gid });
      const opened = await openSolitaireScreenFor(client, gid, { joinable: false });
      return { ok: true, gameId: gid, ...opened };
    }
    if (kind === 'stratego') {
      if (!backend.isStaging) {
        const msg = 'Stratego TTY is local-server-only (http://127.0.0.1:3701); current server is ' + backend.baseUrl + ' (0 POSTs sent).';
        const lobby = screens.lobby;
        if (lobby) { lobby.state.statusLine = msg; requestRender(); }
        return { ok: false, error: 'stratego_staging_only', message: msg, postsSent: 0 };
      }
      const client = opts.client || getStrategoClient();
      let r;
      try {
        r = (opts.h2h === true || opts.bots === 0)
          ? await client.createPracticeH2H({ turnLimit: opts.turnLimit !== undefined ? opts.turnLimit : 0 })
          : await client.createPracticeVsBot({ turnLimit: opts.turnLimit !== undefined ? opts.turnLimit : 0 });
      } catch (e) {
        r = { ok: false, error: String((e && e.message) || e) };
      }
      if (!r || !r.ok || !(r.gameId || (r.game && r.game.id))) {
        const msg = (r && (r.error || r.message)) || 'stratego_create_failed';
        const lobby = screens.lobby;
        if (lobby) { lobby.state.statusLine = 'Stratego create failed: ' + msg; requestRender(); }
        return { ok: false, error: (r && r.error) || msg, result: r };
      }
      const gid = r.gameId || r.game.id;
      state.createdGames.push({ kind: 'stratego', id: gid });
      const opened = await openStrategoScreenFor(client, gid, { joinable: false, presetArmy: opts.presetArmy });
      return { ok: true, gameId: gid, ...opened };
    }
    if (kind === 'dominoes') {
      const client = opts.client || getDominoesClient();
      const r = opts.h2h === true || opts.bots === 0
        ? await client.createPractice({ mode: opts.mode || 'draw', bots: 0, capacity: opts.capacity || 2, rounds: opts.rounds, autoStart: false })
        : await client.createPractice({ mode: opts.mode || 'draw', bots: opts.bots !== undefined ? opts.bots : 1, capacity: opts.capacity, rounds: opts.rounds });
      if (!r || !r.ok) {
        const msg = (r && (r.error || r.message)) || 'dominoes_create_failed';
        const lobby = screens.lobby;
        if (lobby) { lobby.state.statusLine = 'Dominoes create failed: ' + msg; requestRender(); }
        return { ok: false, error: msg, result: r };
      }
      const gid = r.gameId || r.game.id;
      state.createdGames.push({ kind: 'dominoes', id: gid });
      const opened = await openDominoesScreenFor(client, gid, { joinable: false });
      return { ok: true, gameId: gid, ...opened };
    }
    if (kind === 'rolling-jokers') {
      const client = opts.client || getRollingJokersClient();
      const r = opts.bots === 0 || opts.h2h === true
        ? await client.createPractice({ bots: 0, capacity: opts.capacity || 2, partners: Boolean(opts.partners), reactionSeconds: opts.reactionSeconds !== undefined ? opts.reactionSeconds : 15 })
        : await client.createPracticeVsBot({ bots: opts.bots !== undefined ? opts.bots : 1, capacity: opts.capacity || undefined, partners: Boolean(opts.partners), reactionSeconds: opts.reactionSeconds !== undefined ? opts.reactionSeconds : 15 });
      if (!r || !r.ok) return { ok: false, error: (r && (r.error || r.message)) || 'rolling_jokers_create_failed', result: r };
      const gid = r.gameId || r.game.id;
      state.createdGames.push({ kind: 'rolling-jokers', id: gid });
      const opened = await openRollingJokersScreenFor(client, gid);
      return { ok: true, gameId: gid, ...opened };
    }
    if (kind === 'aggravation') {
      const client = opts.client || getAggravationClient();
      const r = opts.bots === 0
        ? await client.createPractice({ bots: 0, capacity: opts.capacity || 2, boardLayout: opts.boardLayout || 'classic' })
        : await client.createPracticeVsBot({ bots: opts.bots !== undefined ? opts.bots : 1, capacity: opts.capacity || undefined, boardLayout: opts.boardLayout || 'classic' });
      if (!r || !r.ok) return { ok: false, error: (r && (r.error || r.message)) || 'aggravation_create_failed', result: r };
      const gid = r.gameId || r.game.id;
      state.createdGames.push({ kind: 'aggravation', id: gid });
      const opened = await openAggravationScreenFor(client, gid);
      return { ok: true, gameId: gid, ...opened };
    }
    const wantCubeOn = kind === 'backgammon' && (opts.cube === true || Boolean(opts.cubeRules && typeof opts.cubeRules === 'object'));
    const wantCubeOffExplicit = kind === 'backgammon' && !wantCubeOn && (opts.cube === false || opts.cubeRules === null || opts.cubeRules === 'off');
    const cubeRulesToSend = wantCubeOn
      ? ((opts.cubeRules && typeof opts.cubeRules === 'object') ? opts.cubeRules : defaultPracticePlayableCubeRules())
      : null;
    const wantFixedBuyIn = kind === 'backgammon' && opts.mode === 'fixed';
    const lobby = screens.lobby;
    if (lobby && state.screenId === 'lobby') {
      lobby.state.statusLine = kind === 'backgammon'
        ? (wantFixedBuyIn
          ? `Creating fixed buy-in Backgammon cube game (buyIn ${opts.buyIn}, confirmBuyIn ${opts.buyIn})...`
          : (wantCubeOn ? 'Creating cube-enabled Backgammon practice...' : (wantCubeOffExplicit ? 'Creating cube-off Backgammon practice...' : 'Creating free Backgammon practice vs bot (cube off)...')))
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
        if (wantFixedBuyIn) {
          const buyIn = Number(opts.buyIn);
          r = await handle.create({
            mode: 'fixed', buyIn, confirmBuyIn: buyIn, freePlay: false, bot: false,
            cubeRules: (opts.cubeRules && typeof opts.cubeRules === 'object') ? opts.cubeRules : defaultPracticePlayableCubeRules(),
            connectPush: true,
          });
        } else if (wantCubeOn) {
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

  async function openBank() {
    if (state.closed) return { ok: false, error: 'app_closed' };
    state.helpTopic = null;
    const prev = current;
    const prevWasGame = prev && gameScreen && prev === gameScreen;
    if (prevWasGame) gameScreen = null;
    await safeLeaveScreen(prev, { closeController: prevWasGame });
    if (!screens.bank) screens.bank = createBankScreen(ctx);
    const scr = screens.bank;
    setCurrent(scr, 'bank');
    if (typeof scr.onEnter === 'function') scr.onEnter();
    requestRender();
    return { ok: true, screen: scr };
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

      const all = [gameScreen, screens.login, screens.lobby, screens.bank, screens.dm, screens.players].filter(Boolean);
      gameScreen = null;
      for (const k of Object.keys(screens)) screens[k] = null;
      for (const s of all) {
        try { if (typeof s.close === 'function') await s.close(); } catch (_) {}
      }
      if (sharedDomClient) { try { await sharedDomClient.close('app_quit'); } catch (_) {} sharedDomClient = null; }
      if (sharedStratClient) { try { await sharedStratClient.close('app_quit'); } catch (_) {} sharedStratClient = null; }
      if (sharedSolClient) { try { await sharedSolClient.close('app_quit'); } catch (_) {} sharedSolClient = null; }
      if (sharedChessMultiClient) { try { await sharedChessMultiClient.close('app_quit'); } catch (_) {} sharedChessMultiClient = null; }
      if (sharedBlackjackClient) { try { await sharedBlackjackClient.dispose('app_quit'); } catch (_) {} sharedBlackjackClient = null; }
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
    openBank: () => openBank(),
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
    openBank,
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

  let lineBankClient = null;
  function getLineBankClient() {
    if (!backend.isStaging) return null;
    if (!lineBankClient) {
      lineBankClient = new BankClient({
        baseUrl: backend.baseUrl,
        core: backend.core || null,
        transport: backend.transport || null,
        session: backend.session || null,
      });
    }
    return lineBankClient;
  }

  async function closeHandles() {
    for (const k of ['backgammon', 'chess']) {
      const h = lineState.handles[k];
      lineState.handles[k] = null;
      if (h) { try { await h.close('line_close'); } catch (_) {} }
    }
    if (lineBankClient) { try { await lineBankClient.close(); } catch (_) {} lineBankClient = null; }
    if (backend._lineRjClient) { try { await backend._lineRjClient.close({ logout: false }); } catch (_) {} backend._lineRjClient = null; }
    if (backend._lineDominoesClient) { try { await backend._lineDominoesClient.close('line_close'); } catch (_) {} backend._lineDominoesClient = null; }
    if (backend._lineStrategoClient) { try { await backend._lineStrategoClient.close('line_close'); } catch (_) {} backend._lineStrategoClient = null; }
    if (backend._lineSolitaireClient) { try { await backend._lineSolitaireClient.close('line_close'); } catch (_) {} backend._lineSolitaireClient = null; }
    if (backend._lineChessMultiClient) { try { await backend._lineChessMultiClient.close('line_close'); } catch (_) {} backend._lineChessMultiClient = null; }
    if (backend._lineBlackjackClient) { try { await backend._lineBlackjackClient.dispose('line_close'); } catch (_) {} backend._lineBlackjackClient = null; }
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
          '  bg create practice [cube|bot] | bg create fixed <buyIn 1..100000> [cube-off] | bg create traditional <buyIn 1..100000> (reserve 3x confirm)',
          '  bg create casino [v1,v2,v3,v4] [buyIn] (checkerValues default 10,10,10,10, cubeRules first:either default)',
          '  bank | bank tx [n] | bank transfer <targetKey> <amount> | bank shop | bank buy <id> (staging bank-core, existing session cookie)',
          '  aggravation create [bots N|h2h] [capacity] [folk-art] | aggravation open <id> | aggravation show [id] | aggravation roll [id] | aggravation move <legalId|first> [id]',
          '  rj create [bots N|h2h] [capacity] [partners] | rj open <id> | rj show [id] | rj draw <deck|-1|0..3> [id] | rj play <legalId|first> [id] | rj discard <cardIdx> [id] | rj defend [source] [id]',
          '  dominoes (dom) create [draw|chickenfoot|mexican] [bots N|h2h] [capacity N] [rounds 1|10] | open [id] | show [id] | play <index|first> [end] [id] | draw [id] | pass [id]',
          '  stratego (strat) create [h2h] | open <id> | show [id] | setup [id] | ready [id] | move <e2e4|from to|first> [id] | draw [id] | decline [id] (local server only)',
          '  solitaire (sol) create <draw1|draw3|1|3> [capacity 2] | open [id] | show [id] | draw [id] | move <waste-f1|t3-t5|first> [id] | finish [id]',
          '  multi (chess-multi) create [3|4] [botsN] | open [id] | show [id] | move <e2e4> | resign [id] (local server only)',
          '  blackjack (bj) create [name] | open [id] | tables | join <seat> | buyin <n> | bet <n> | deal | hit | stand | double | split | chat <text> | leave | close',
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

      if (cmd === 'bank') {
        const bc = getLineBankClient();
        if (!bc) { line('Bank: unavailable — bank-core BankClient is staging-only (' + backend.baseUrl + ' != ' + STAGING_ORIGIN + ').'); promptIfTty(); return; }
        const subB = String(rest[0] || '').toLowerCase();
        if (!subB || subB === 'show' || subB === 'balance') {
          const r = await bc.getBank();
          if (!r || !r.ok) {
            line(`Bank: ok=false status=${(r && r.status) || 0} error=${(r && r.error) || 'bank_failed'} message="${(r && r.message) || ''}" loginCount=${backend.loginCount}`);
          } else {
            const b = r.bank;
            line(`Bank: ok=true balance=${b.balance} currency=${b.currency} lifetimeWinnings=${b.lifetimeWinnings} tournamentWinnings=${b.tournamentWinnings} lifetimeCashWinnings=${b.lifetimeCashWinnings} cashGameNet=${b.cashGameNet} txCount=${b.transactions.length} loginCount=${backend.loginCount}`);
            for (const t of b.transactions.slice(0, 5)) line('  tx: ' + formatBankTxLine(t) + ' type=' + t.type);
          }
        } else if (subB === 'tx') {
          const nRaw = Number(rest[1]);
          const limit = Number.isSafeInteger(nRaw) && nRaw > 0 ? Math.min(60, nRaw) : 10;
          const r = await bc.listTransactions({ limit });
          if (!r || !r.ok) {
            line(`Bank tx: ok=false error=${(r && r.error) || 'tx_failed'} message="${(r && r.message) || ''}" loginCount=${backend.loginCount}`);
          } else {
            line(`Bank tx: ok=true count=${r.count} totalAvailable=${r.totalAvailable} balance=${r.balance} currency=${r.currency} endpoint=${r.endpoint} loginCount=${backend.loginCount}`);
            r.transactions.forEach((t, i) => line(`  [${i + 1}] ${formatBankTxLine(t)} type=${t.type}`));
          }
        } else if (subB === 'transfer') {
          const targetKey = rest[1];
          const amount = rest[2] !== undefined ? Number(rest[2]) : NaN;
          if (!targetKey || !Number.isSafeInteger(amount) || amount < 1) {
            line('Usage: bank transfer <targetKey> <amount> (amount integer >= 1; POST sent once)');
          } else {
            const prev = await bc.previewTransfer({ targetKey, amount });
            if (prev && prev.ok) {
              const te = prev.transferEligibility;
              line(`Bank transfer preview: targetKey=${prev.targetKey} amount=${prev.amount} balanceBefore=${prev.balance} balanceAfter=${prev.balanceAfter} canReceiveFunds=${prev.canReceiveFunds} blocked=${prev.eligibilityBlocked}${te && te.error ? ' eligibilityError=' + te.error : ''}${te && te.unlockAt ? ' unlockAt=' + te.unlockAt : ''}${te && te.unlockAtIso ? ' unlockAtIso=' + te.unlockAtIso : ''} transferPostsInPreview=0`);
            } else {
              line(`Bank transfer preview: ok=false error=${(prev && prev.error) || 'preview_failed'} message="${(prev && prev.message) || ''}" (no /transfer POST in preview)`);
            }
            const r = await bc.transfer({ targetKey, amount, ...(prev && prev.ok && prev.requestId ? { requestId: prev.requestId } : {}) });
            if (r && r.ok) {
              line(`Bank transfer: ok=true status=${r.status} amount=${amount} balance=${r.balance} duplicate=${Boolean(r.duplicate)} completed=${Boolean(r.completed)} pending=${Boolean(r.pending)} postsSent=${r.postsSent} loginCount=${backend.loginCount}`);
            } else {
              const uAt = r && r.raw && r.raw.unlockAt !== undefined ? r.raw.unlockAt : (r && r.unlockAt);
              line(`Bank transfer: ok=false status=${(r && r.status) || 0} error=${(r && r.error) || 'transfer_failed'} message="${(r && r.message) || ''}"${uAt !== undefined && uAt !== null ? ' unlockAt=' + uAt : ''}${r && r.unlockAtIso ? ' unlockAtIso=' + r.unlockAtIso : ''} postsSent=${(r && r.postsSent) || 0} loginCount=${backend.loginCount}`);
            }
          }
        } else if (subB === 'shop') {
          const r = await bc.getInventory();
          if (!r || !r.ok) {
            line(`Bank shop: ok=false status=${(r && r.status) || 0} error=${(r && r.error) || 'shop_failed'} message="${(r && r.message) || ''}" loginCount=${backend.loginCount}`);
          } else {
            const filter = rest[1] ? String(rest[1]).toLowerCase() : null;
            const items = filter ? r.items.filter(it => String(it.id).toLowerCase().includes(filter) || String(it.name).toLowerCase().includes(filter)) : r.items;
            line(`Bank shop: ok=true count=${r.items.length} matched=${items.length} bank=${r.bank} loginCount=${backend.loginCount}`);
            for (const it of items.slice(0, 40)) {
              const tag = (it.access === 'owned' || it.available === true) ? 'owned' : (it.access || 'locked');
              line(`  ${it.id} | ${it.name} | type=${it.type} | price=${it.price} | ${tag}`);
            }
          }
        } else if (subB === 'buy') {
          const id = rest[1] ? String(rest[1]).trim() : '';
          if (!id) {
            line('Usage: bank buy <id>');
          } else {
            const gi = await bc.getInventory();
            if (!gi || !gi.ok) {
              line(`Bank buy: ok=false error=${(gi && gi.error) || 'inventory_unavailable'} postsSent=0 loginCount=${backend.loginCount}`);
            } else {
              const item = gi.items.find(it => it.id === id);
              if (!item) {
                line(`Bank buy: ok=false local=true error=item_not_in_inventory_catalog id=${id} postsSent=0 loginCount=${backend.loginCount}`);
              } else if (item.access === 'owned' || item.available === true) {
                line(`Bank buy: ok=true alreadyOwned=true purchased=false postsSent=0 id=${id} balance=${gi.bank} message="Item already owned; no purchase POST sent." loginCount=${backend.loginCount}`);
              } else {
                const r = await bc.purchaseInventoryItem({ id, price: item.price }, { preloadedInventory: gi.inventory });
                if (r && r.alreadyOwned) {
                  line(`Bank buy: ok=true alreadyOwned=true purchased=false postsSent=${r.postsSent} id=${id} balance=${r.balance} message="${r.message || ''}" loginCount=${backend.loginCount}`);
                } else if (r && r.ok && r.purchased) {
                  line(`Bank buy: ok=true alreadyOwned=false purchased=true postsSent=${r.postsSent} id=${id} price=${r.price} balanceBefore=${r.previousBalance} balanceAfter=${r.balance} balanceDelta=${r.balanceDelta} loginCount=${backend.loginCount}`);
                } else {
                  line(`Bank buy: ok=false alreadyOwned=false purchased=${Boolean(r && r.purchased)} postsSent=${(r && r.postsSent) || 0} status=${(r && r.status) || 0} error=${(r && r.error) || 'purchase_failed'} message="${(r && r.message) || ''}" loginCount=${backend.loginCount}`);
                }
              }
            }
          }
        } else {
          line('Usage: bank | bank tx [n] | bank transfer <targetKey> <amount> | bank shop | bank buy <id>');
        }
        promptIfTty();
        return;
      }

      if (cmd === 'aggravation' || cmd === 'ag') {
        const { AggravationClient } = require('./aggravation-core.cjs');
        if (!backend._lineAggravationClient) {
          backend._lineAggravationClient = new AggravationClient({
            core: backend.core || null,
            transport: backend.transport,
            session: backend.session,
          });
        }
        const client = backend._lineAggravationClient;
        const sub0 = String(rest[0] || 'show').toLowerCase();
        const arg1 = rest[1];
        const clean = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 120);
        try {
          if (sub0 === 'create') {

            const h2h = arg1 === 'h2h';
            const boardLayout = rest.includes('folk-art') ? 'folk-art' : 'classic';
            const capTok = rest.slice(1).find(t => /^\d+$/.test(t) && !(t === arg1 && !h2h && Number(t) >= 2 && Number(t) <= 6 && false));
            let capacity, bots;
            if (h2h) { capacity = Number(capTok || 2); bots = 0; }
            else {
              const b = arg1 !== undefined && /^\d+$/.test(arg1) ? Number(arg1) : 1;
              bots = b;
              const afterBots = rest.slice(arg1 !== undefined && /^\d+$/.test(arg1) ? 2 : 1).find(t => /^\d+$/.test(t));
              capacity = afterBots ? Number(afterBots) : Math.max(2, bots + 1);
            }
            void capTok;
            const r = h2h
              ? await client.createPractice({ bots: 0, capacity, boardLayout, bind: false, autoStart: false })
              : await client.createPracticeVsBot({ bots, capacity, boardLayout, bind: false, autoStart: true });
            line(`aggravation create ok=${r.ok} id=${r.gameId || '-'} status=${r.status || (r.game && r.game.status) || '-'} phase=${(r.game && r.game.phase) || '-'} err=${clean(r.error || '')}`);
          } else if (sub0 === 'open') {
            const id = arg1 || client.gameId;
            if (!id) { line('aggravation open requires <id>'); promptIfTty(); return; }
            client.gameId = id;
            const b = await client.bind(id, { reason: 'line_open' });
            const g = await client.getState({ forceUnbound: false }) || client.store.game;
            line(`aggravation open id=${id} bound=${Boolean(b && b.verified)} status=${g && g.status} turn=${g && g.turn} seat=${g && g.seat} phase=${g && g.phase} legal=${g && g.legal ? g.legal.length : 0}`);
          } else if (sub0 === 'show') {
            const id = arg1 || client.gameId;
            if (!id) { line('aggravation show requires <id>'); promptIfTty(); return; }
            const f = await client.fetchAuthoritativeGame(id);
            const g = f.game;
            const s = (g && g.state) || {};
            line(`aggravation show id=${id} ok=${f.ok} status=${g && g.status} v=${g && g.version} turn=${g && g.turn} seat=${g && g.seat} phase=${g && g.phase} die=${s.die} legal=${g && g.legal ? g.legal.length : 0} len=${s.length} seg=${s.segments} step=${s.step} marbles=${JSON.stringify(s.marbles || [])}`);
          } else if (sub0 === 'roll') {
            const id = arg1 || client.gameId;
            if (id) { client.gameId = id; client.store.gameId = id; }
            const r = await client.roll({ unboundRefresh: true });
            const s = (r.game && r.game.state) || {};
            line(`aggravation roll ok=${r.ok} phase=${(r.game && r.game.phase) || '-'} die=${s.die} turn=${r.game && r.game.turn} legal=${r.game && r.game.legal ? r.game.legal.length : 0} err=${clean(r.error || '')}`);
          } else if (sub0 === 'move') {
            const mv = arg1 !== undefined ? arg1 : 'first';
            const gid = rest[2] || client.gameId;
            if (gid) { client.gameId = gid; client.store.gameId = gid; }
            const r = await client.move(mv === 'first' ? null : mv, { unboundRefresh: true });
            line(`aggravation move ok=${r.ok} move=${clean(mv)} turn=${r.game && r.game.turn} phase=${r.game && r.game.phase} status=${r.game && r.game.status} err=${clean(r.error || '')}`);
          } else if (sub0 === 'pass') {
            if (arg1) { client.gameId = arg1; client.store.gameId = arg1; }
            const r = await client.pass({ unboundRefresh: true });
            line(`aggravation pass ok=${r.ok} turn=${r.game && r.game.turn} phase=${r.game && r.game.phase} err=${clean(r.error || '')}`);
          } else if (sub0 === 'cancel' || sub0 === 'resign') {
            if (arg1) { client.gameId = arg1; client.store.gameId = arg1; }
            const r = await client.cleanupGame();
            line(`aggravation ${sub0} ok=${r.ok} status=${r.status || '-'} err=${clean(r.error || '')}`);
          } else {
            line('Usage: aggravation create [bots N | h2h] [capacity 2-6] [folk-art] | aggravation open <id> | aggravation show [id] | aggravation roll [id] | aggravation move <legalId|first> [id] | aggravation pass [id] | aggravation cancel [id]');
          }
        } catch (e) {
          line(`aggravation ${sub0} exception=${clean(e && e.message)}`);
        }
        promptIfTty();
        return;
      }

      if (cmd === 'rj' || cmd === 'rolling-jokers') {
        const { RollingJokersClient, normalizeDrawSource, cardFaceLabel } = require('./rolling-jokers-core.cjs');
        if (!backend._lineRjClient) {
          backend._lineRjClient = new RollingJokersClient({
            core: backend.core || null,
            transport: backend.transport,
            session: backend.session,
          });
        }
        const client = backend._lineRjClient;
        const sub0 = String(rest[0] || 'show').toLowerCase();
        const arg1 = rest[1];
        const clean = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 200);
        try {
          if (sub0 === 'create') {
            const h2h = arg1 === 'h2h' || rest.includes('h2h');
            const bIdx = rest.indexOf('bots');
            const bots = bIdx >= 0 ? Number(rest[bIdx + 1]) : (arg1 !== undefined && /^\d+$/.test(arg1) ? Number(arg1) : 1);
            const nums = rest.slice(1).filter((tok, idx, arr) => /^\d+$/.test(tok) && !(bIdx >= 0 && (rest.slice(1).indexOf(tok) === bIdx - 1)) && !(arg1 !== undefined && /^\d+$/.test(arg1) && tok === arg1));
            let capacity = Math.max(2, (h2h ? 0 : bots) + 1);
            if (bIdx >= 0) { const after = rest.slice(bIdx + 2).find(tok => /^\d+$/.test(tok)); if (after) capacity = Number(after); }
            else if (arg1 === 'h2h') { const c = rest.slice(2).find(tok => /^\d+$/.test(tok)); if (c) capacity = Number(c); }
            else if (/^\d+$/.test(arg1 || '') && rest[2] && /^\d+$/.test(rest[2])) capacity = Number(rest[2]);
            void nums;
            const partners = rest.includes('partners');
            const rtIdx = rest.indexOf('rt');
            const reactionSeconds = rtIdx >= 0 ? Number(rest[rtIdx + 1]) : 15;
            const r = h2h
              ? await client.createPractice({ bots: 0, capacity, partners, reactionSeconds, bind: false, autoStart: false })
              : await client.createPracticeVsBot({ bots, capacity, partners, reactionSeconds, bind: false, autoStart: true });
            line(`rj create ok=${r.ok} id=${r.gameId || '-'} status=${r.status || (r.game && r.game.status) || '-'} phase=${(r.game && r.game.phase) || '-'} players=${r.game && r.game.players ? r.game.players.length : '-'} err=${clean(r.error || '')}`);
          } else if (sub0 === 'open') {
            const id = arg1 || client.gameId;
            if (!id) { line('rj open requires <id>'); promptIfTty(); return; }
            client.gameId = id; client.store.gameId = id;
            try { await client.connectPush(); } catch (_) {}
            let b = await client.bind(id, { reason: 'line_open' });
            if (!(b && b.verified)) b = await client.bind(id, { reason: 'line_open_retry', forceProbe: true });
            const g = await client.getState({ forceUnbound: false }) || client.store.game;
            line(`rj open id=${id} bound=${Boolean(b && b.verified)} status=${g && g.status} turn=${g && g.turn} seat=${g && g.seat} phase=${g && g.phase} legal=${g && g.legal ? g.legal.length : 0}`);
          } else if (sub0 === 'show') {
            const id = arg1 || client.gameId;
            if (!id) { line('rj show requires <id>'); promptIfTty(); return; }
            const f = await client.fetchAuthoritativeGame(id);
            const g = f.game, s = (g && g.state) || {};
            line(`rj show id=${id} ok=${f.ok} status=${g && g.status} v=${g && g.version} turn=${g && g.turn} seat=${g && g.seat} phase=${g && g.phase || s.phase} legal=${g && g.legal ? g.legal.length : 0} hand=${(s.hand || []).map(c => cardFaceLabel(c, true)).join(',')} handCounts=${JSON.stringify(s.handCounts || [])} deck=${s.deckCount} discard=${cardFaceLabel(s.discard, true)} market=${(s.market || []).map(c => cardFaceLabel(c, true)).join(',')} pending=${g && g.pending ? 'canDefend:' + g.pending.canDefend : 'none'}`);
          } else if (sub0 === 'draw') {
            const src = normalizeDrawSource(arg1 !== undefined ? arg1 : -1);
            const gid = rest[2] || client.gameId;
            if (gid) { client.gameId = gid; client.store.gameId = gid; }
            const r = await client.draw(src === null ? arg1 : src, { unboundRefresh: true });
            line(`rj draw ok=${r.ok} source=${src} phase=${(r.game && r.game.phase) || '-'} hand=${r.game && r.game.state && r.game.state.hand ? r.game.state.hand.length : '-'} turn=${r.game && r.game.turn} err=${clean(r.error || '')}`);
          } else if (sub0 === 'play' || sub0 === 'move') {
            const mv = arg1 !== undefined ? arg1 : 'first';
            const gid = rest[2] || client.gameId;
            if (gid) { client.gameId = gid; client.store.gameId = gid; }
            const r = await client.play(mv === 'first' ? null : mv, { unboundRefresh: true });
            line(`rj play ok=${r.ok} move=${clean(mv)} turn=${r.game && r.game.turn} phase=${r.game && r.game.phase} status=${r.game && r.game.status} pending=${r.game && r.game.pending ? 'yes' : 'no'} err=${clean(r.error || '')}`);
          } else if (sub0 === 'discard' || sub0 === 'pass') {
            const ci = Number(arg1 !== undefined ? arg1 : 0);
            const gid = rest[2] || client.gameId;
            if (gid) { client.gameId = gid; client.store.gameId = gid; }
            const r = await client.discard(Number.isFinite(ci) ? ci : arg1, { unboundRefresh: true });
            line(`rj discard ok=${r.ok} card=${clean(arg1 || 0)} turn=${r.game && r.game.turn} phase=${r.game && r.game.phase} err=${clean(r.error || '')}`);
          } else if (sub0 === 'defend') {
            const src = arg1 !== undefined ? normalizeDrawSource(arg1) : -1;
            const gid = rest[2] || client.gameId;
            if (gid) { client.gameId = gid; client.store.gameId = gid; }
            const r = await client.defend(src === null ? arg1 : src, { unboundRefresh: true });
            line(`rj defend ok=${r.ok} source=${src} turn=${r.game && r.game.turn} phase=${r.game && r.game.phase} pending=${r.game && r.game.pending ? 'yes' : 'no'} err=${clean(r.error || '')}`);
          } else if (sub0 === 'ready') {
            if (arg1) { client.gameId = arg1; client.store.gameId = arg1; }
            const r = await client.ready({ ready: true });
            line(`rj ready ok=${r.ok} status=${r.game && r.game.status} err=${clean(r.error || '')}`);
          } else if (sub0 === 'join') {
            if (arg1) { client.gameId = arg1; client.store.gameId = arg1; }
            const r = await client.join(arg1 || client.gameId);
            line(`rj join ok=${r.ok} seat=${r.game && r.game.seat} status=${r.game && r.game.status} err=${clean(r.error || '')}`);
          } else if (sub0 === 'cancel' || sub0 === 'resign') {
            if (arg1) { client.gameId = arg1; client.store.gameId = arg1; }
            const r = await client.cleanupGame();
            line(`rj ${sub0} ok=${r.ok} status=${r.status || '-'} err=${clean(r.error || '')}`);
          } else {
            line('Usage: rj create [bots N|h2h] [capacity 2-8] [partners] | rj open <id> | rj show [id] | rj draw <deck|-1|0..3> [id] | rj play <legalId|first> [id] | rj discard <cardIdx> [id] | rj defend [source -1|0..3] [id]');
          }
        } catch (e) {
          line(`rj ${sub0} exception=${clean(e && e.message)}`);
        }
        promptIfTty();
        return;
      }

      if (cmd === 'dominoes' || cmd === 'dom') {
        const { DominoesClient, MODES, chainEndsOf } = require('./dominoes-core.cjs');
        if (!backend._lineDominoesClient) {
          backend._lineDominoesClient = new DominoesClient({
            core: backend.core || null,
            transport: backend.transport,
            session: backend.session,
          });
        }
        const client = backend._lineDominoesClient;
        const sub0 = String(rest[0] || 'show').toLowerCase();
        const arg1 = rest[1];
        const arg2 = rest[2];
        const clean = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 200);
        const tileTxt = (t) => (Array.isArray(t) && t.length >= 2 ? String(t[0]) + '|' + String(t[1]) : '?');
        const isEndToken = (t) => typeof t === 'string' && (t === 'left' || t === 'right' || t === 'start' || t.startsWith('train-') || /^\d+:\d+$/.test(t));
        try {
          if (sub0 === 'create') {
            const subArgs = rest.slice(1);
            const h2h = subArgs.includes('h2h');
            let mode = 'draw';
            for (let i = 0; i < subArgs.length; i++) {
              if (MODES.includes(String(subArgs[i]).toLowerCase())) mode = String(subArgs[i]).toLowerCase();
              if (subArgs[i] === 'mode' && MODES.includes(String(subArgs[i + 1] || '').toLowerCase())) mode = String(subArgs[i + 1]).toLowerCase();
            }
            const bIdx = subArgs.indexOf('bots');
            let bots;
            if (h2h) bots = 0;
            else if (bIdx >= 0 && subArgs[bIdx + 1] !== undefined && /^\d+$/.test(subArgs[bIdx + 1])) bots = Number(subArgs[bIdx + 1]);
            else {
              const bare = subArgs.find((t, i) => /^\d+$/.test(t) && !['capacity', 'bots', 'rounds', 'mode'].includes(subArgs[i - 1]));
              bots = bare !== undefined ? Number(bare) : 1;
            }
            let capacity = Math.max(2, bots + 1);
            const cIdx = subArgs.indexOf('capacity');
            if (cIdx >= 0 && subArgs[cIdx + 1] !== undefined && /^\d+$/.test(subArgs[cIdx + 1])) capacity = Number(subArgs[cIdx + 1]);
            else {
              const bareAll = subArgs.filter((t, i) => /^\d+$/.test(t) && !['capacity', 'bots', 'rounds', 'mode'].includes(subArgs[i - 1]));
              if (bareAll.length >= 2) capacity = Number(bareAll[1]);
            }
            const opts = { mode, bots, capacity, bind: false, autoStart: !h2h && bots >= 0 };
            const rIdx = subArgs.indexOf('rounds');
            if (rIdx >= 0 && subArgs[rIdx + 1] !== undefined) opts.rounds = Number(subArgs[rIdx + 1]);
            if (h2h) opts.autoStart = false;
            const r = await client.createPractice(opts);
            line(`dominoes create ok=${r.ok} id=${r.gameId || '-'} mode=${r.mode || (r.game && r.game.mode) || mode} status=${r.status || '-'} turn=${r.game && r.game.turn} seat=${r.game && r.game.seat} players=${r.game && r.game.players ? r.game.players.length : '-'} err=${clean(r.error || '')}`);
          } else if (sub0 === 'open') {
            const id = arg1 || client.gameId;
            if (!id) { line('dominoes open requires <id>'); promptIfTty(); return; }
            client._resetStoreForNewGame(id);
            client.gameId = id; client.store.gameId = id;
            try { await client.connectPush({ timeoutMs: 8000 }); } catch (_) {}
            let b = await client.bind(id, { reason: 'line_open' });
            if (!(b && b.verified)) b = await client.bind(id, { reason: 'line_open_retry', forceProbe: true });
            const g = await client.getState({ forceUnbound: false }) || client.store.game;
            line(`dominoes open id=${id} bound=${Boolean(b && b.verified)} status=${g && g.status} mode=${g && g.mode} turn=${g && g.turn} seat=${g && g.seat} pool=${g && g.pool} legal=${g && g.legal ? g.legal.length : 0}`);
          } else if (sub0 === 'show') {
            const id = arg1 || client.gameId;
            if (!id) { line('dominoes show id=- ok=false err=no_game_id'); promptIfTty(); return; }
            const f = await client.show(id);
            const g = f.game || {};
            const ends = chainEndsOf(g.chain || []);
            const legal = Array.isArray(g.legal) ? g.legal : [];
            const hand = Array.isArray(g.hand) ? g.hand : [];
            const chain = Array.isArray(g.chain) ? g.chain : [];
            line(`dominoes show id=${id} ok=${f.ok} mode=${g.mode || '-'} status=${g.status || '-'} v=${g.version} turn=${g.turn} seat=${g.seat} pool=${g.pool} legal=${legal.length} hand=${hand.map(tileTxt).join(',')} chainLen=${chain.length} counts=${JSON.stringify(g.counts || [])} scores=${JSON.stringify(g.scores || g.totals || null)} passes=${g.passes !== undefined ? g.passes : '-'} ends=L:${ends.left === null ? '-' : ends.left}/R:${ends.right === null ? '-' : ends.right}`);
          } else if (sub0 === 'play' || sub0 === 'move') {
            let indexArg = arg1;
            let endArg;
            let gid;
            if (indexArg !== undefined && indexArg !== 'first' && isEndToken(indexArg)) {

              endArg = indexArg;
              indexArg = 'first';
              gid = arg2 || client.gameId;
            } else {
              if (isEndToken(arg2)) { endArg = arg2; gid = rest[3] || client.gameId; }
              else { gid = arg2 || client.gameId; }
            }
            if (gid) { client.gameId = gid; client.store.gameId = gid; }
            let r;
            if (indexArg === undefined || indexArg === 'first') {
              const spec = endArg ? { end: endArg } : null;
              r = await client.play(spec, { gameId: gid || client.gameId, unboundRefresh: true });
            } else {
              const idx = Number(indexArg);
              r = endArg
                ? await client.play(idx, endArg, { gameId: gid || client.gameId, unboundRefresh: true })
                : await client.play(Number.isFinite(idx) ? idx : indexArg, { gameId: gid || client.gameId, unboundRefresh: true });
            }
            const ng = r.game || {};
            const lastEnd = r.actionGame && r.actionGame.lastMove && r.actionGame.lastMove.end !== undefined ? r.actionGame.lastMove.end : (endArg || '');
            line(`dominoes play ok=${r.ok} index=${clean(indexArg !== undefined ? indexArg : 'first')} end=${clean(lastEnd)} turn=${ng.turn} legal=${Array.isArray(ng.legal) ? ng.legal.length : '-'} status=${ng.status || '-'} err=${clean(r.error || '')}`);
          } else if (sub0 === 'draw') {
            const gid = arg1 || client.gameId;
            if (gid) { client.gameId = gid; client.store.gameId = gid; }
            const r = await client.draw({ gameId: gid || client.gameId, unboundRefresh: true });
            line(`dominoes draw ok=${r.ok} pool=${r.game ? r.game.pool : '-'} hand=${r.game && r.game.hand ? r.game.hand.length : '-'} turn=${r.game && r.game.turn} status=${(r.game && r.game.status) || '-'} err=${clean(r.error || '')}`);
          } else if (sub0 === 'pass') {
            const gid = arg1 || client.gameId;
            if (gid) { client.gameId = gid; client.store.gameId = gid; }
            const r = await client.pass({ gameId: gid || client.gameId, unboundRefresh: true });
            line(`dominoes pass ok=${r.ok} turn=${r.game && r.game.turn} status=${(r.game && r.game.status) || '-'} pool=${r.game ? r.game.pool : '-'} err=${clean(r.error || '')}`);
          } else if (sub0 === 'join') {
            const gid = arg1 || client.gameId;
            if (!gid) { line('dominoes join requires <id>'); promptIfTty(); return; }
            const r = await client.join({ gameId: gid, unboundRefresh: true });
            line(`dominoes join ok=${r.ok} seat=${r.game && r.game.seat} status=${(r.game && r.game.status) || '-'} err=${clean(r.error || '')}`);
          } else if (sub0 === 'list') {
            const l = await client.list({ bind: arg1 !== 'unbound' });
            line(`dominoes list ok=${l.ok} count=${l.games.length} bound=${Boolean(l.boundVerified)}`);
          } else if (sub0 === 'cancel' || sub0 === 'resign' || sub0 === 'cleanup') {
            if (arg1) { client.gameId = arg1; client.store.gameId = arg1; }
            const r = await client.cleanupGame({ gameId: arg1 || client.gameId });
            line(`dominoes ${sub0} ok=${r.ok} status=${r.status || '-'} err=${clean((r.raw && r.raw.error) || r.error || '')}`);
          } else {
            line('Usage: dominoes (dom) create [draw|chickenfoot|mexican] [bots N|h2h] [capacity N] [rounds 1|10] | open [id] | show [id] | play <index|first> [end] [id] | draw [id] | pass [id] | join <id> | cancel|resign|cleanup [id]');
          }
        } catch (e) {
          line(`dominoes ${sub0} exception=${clean(e && e.message)}`);
        }
        promptIfTty();
        return;
      }

      if (cmd === 'stratego' || cmd === 'strat') {
        if (!backend.isStaging) {
          line('Stratego line commands are staging-only (http://127.0.0.1:3701); current server is ' + backend.baseUrl + ' (0 POSTs sent).');
          promptIfTty();
          return;
        }
        const { StrategoClient, DEFAULT_ARMY } = require('./stratego-core.cjs');
        const { parseMoveInput } = require('./tui/screens/stratego.cjs');
        const { coordName: coordNameSafe } = require('./stratego-core.cjs');
        if (!backend._lineStrategoClient) {
          backend._lineStrategoClient = new StrategoClient({
            core: backend.core || null,
            transport: backend.transport,
            session: backend.session,
          });
        }
        const client = backend._lineStrategoClient;
        const sub0 = String(rest[0] || 'show').toLowerCase();
        const clean = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 200);
        const isGameIdTok = (t) => typeof t === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(t);
        const extractGid = (tokens) => {
          const arr = Array.isArray(tokens) ? tokens.slice() : [];
          for (let i = arr.length - 1; i >= 0; i--) {
            if (isGameIdTok(arr[i])) { const id = arr[i]; arr.splice(i, 1); return { gid: id, restToks: arr }; }
          }
          return { gid: client.gameId || null, restToks: arr };
        };
        const briefErr = (r) => clean((r && (r.error || (r.raw && r.raw.error))) || '') + (r && r.local ? ` (local postsSent=${r.postsSent !== undefined ? r.postsSent : 0})` : '');
        try {
          if (sub0 === 'create') {
            const subArgs = rest.slice(1).map(a => String(a).toLowerCase());
            const h2h = subArgs.includes('h2h') || subArgs.includes('human') || subArgs.includes('open');
            const tlIdx = subArgs.indexOf('turnlimit');
            const turnLimit = tlIdx >= 0 && subArgs[tlIdx + 1] !== undefined ? Number(subArgs[tlIdx + 1]) : 0;
            const r = h2h
              ? await client.createPracticeH2H({ turnLimit })
              : await client.createPracticeVsBot({ turnLimit });
            line(`stratego create ok=${r.ok} id=${r.gameId || '-'} mode=${h2h ? 'h2h' : 'bot'} status=${r.status || '-'} seat=${r.seat} turn=${r.game && r.game.turn} bound=${Boolean(r.boundVerified)} buyIn=${r.buyIn} err=${briefErr(r)}`);
          } else if (sub0 === 'open') {
            const id = arg1 || client.gameId;
            if (!id) { line('stratego open requires <id>'); promptIfTty(); return; }
            const r = await client.open(id, { focus: true });
            const g = r.game || client.store.game || {};
            line(`stratego open id=${id} ok=${r.ok} bound=${Boolean(r.bound)} verified=${Boolean(r.verified)} status=${g.status} v=${g.version} turn=${g.turn} seat=${g.seat} ply=${g.ply} legal=${Array.isArray(r.legal) ? r.legal.length : 0} chatBound=${client.isChatBound(id)} drawOffer=${g.drawOffer === null || g.drawOffer === undefined ? 'null' : g.drawOffer}`);
          } else if (sub0 === 'show') {
            const id = arg1 || client.gameId;
            if (!id) { line('stratego show id=- ok=false err=no_game_id'); promptIfTty(); return; }
            const f = await client.show(id, { apply: true });
            const g = f.game || {};
            const pc = f.pieceCounts || client.pieceCounts(g);
            const readyFlags = Array.isArray(g.players) ? g.players.map(p => Boolean(p && p.ready)) : [];
            line(`stratego show id=${id} ok=${f.ok} status=${g.status || '-'} v=${g.version} turn=${g.turn} seat=${g.seat} ply=${g.ply} legal=${f.legal.length} drawOffer=${f.drawOffer === null ? 'null' : f.drawOffer} ready=${JSON.stringify(readyFlags)} own=${pc.own} foe=${pc.enemy} lakes=${pc.lakes} unrevealedFoe=${pc.unrevealedEnemyT} reason=${g.reason || '-'} winner=${g.winner === null || g.winner === undefined ? 'null' : g.winner}`);
          } else if (sub0 === 'setup') {
            const { gid } = extractGid(rest.slice(1));
            const r = await client.setup(DEFAULT_ARMY.slice(), gid ? { gameId: gid } : {});
            const g = r.game || client.store.game || {};
            const pc = client.pieceCounts(g);
            line(`stratego setup ok=${r.ok} id=${gid || client.gameId || '-'} status=${g.status} v=${g.version} own=${pc.own} preset=DEFAULT_ARMY err=${briefErr(r)}`);
          } else if (sub0 === 'ready') {
            const subArgs = rest.slice(1);
            const usePreset = subArgs.some(a => String(a).toLowerCase() === 'preset');
            const { gid } = extractGid(subArgs.filter(a => String(a).toLowerCase() !== 'preset'));
            const r = usePreset
              ? await client.ready({ army: DEFAULT_ARMY.slice(), ...(gid ? { gameId: gid } : {}) })
              : await client.ready({ ...(gid ? { gameId: gid } : {}) });
            const g = r.game || client.store.game || {};
            line(`stratego ready ok=${r.ok} id=${gid || client.gameId || '-'} status=${g.status || r.status || '-'} readyFlag=${Boolean(r.readyFlag)} turn=${g.turn} v=${g.version} preset=${usePreset} err=${briefErr(r)}`);
          } else if (sub0 === 'auto' || sub0 === 'u') {
            const { gid } = extractGid(rest.slice(1));
            const r = await client.autoSetupAndReady(DEFAULT_ARMY.slice(), gid ? { gameId: gid } : {});
            const g = r.game || client.store.game || {};
            line(`stratego auto ok=${r.ok} stage=${r.stage || '-'} status=${g.status || r.status || '-'} readyFlag=${Boolean(r.readyFlag)} waitingForOpponent=${Boolean(r.waitingForOpponent)} turn=${g.turn} v=${g.version}`);
          } else if (sub0 === 'move') {
            const { gid, restToks } = extractGid(rest.slice(1));
            if (!restToks.length) { line('Usage: stratego move <e2e4 | from to indices | first> [id]'); promptIfTty(); return; }
            const specStr = restToks.join(' ');
            const p = parseMoveInput(specStr);
            if (!p.ok) {
              line(`stratego move ok=false err=${clean(p.error || 'invalid_move_notation')} input=${clean(specStr)} postsSent=0`);
              promptIfTty();
              return;
            }
            const r = p.first
              ? await client.move('first', gid ? { gameId: gid } : {})
              : await client.move(p.from, p.to, gid ? { gameId: gid } : {});
            const g = r.game || client.store.game || {};
            const fromTxt = p.first ? 'first' : (coordNameSafe(p.from) + '(' + p.from + ')');
            const toTxt = p.first ? '-' : (coordNameSafe(p.to) + '(' + p.to + ')');
            line(`stratego move ok=${r.ok} from=${fromTxt} to=${toTxt} ply=${g.ply} turn=${g.turn} status=${g.status || '-'} v=${g.version} legal=${Array.isArray(g.legal) ? g.legal.length : 0} err=${briefErr(r)}`);
          } else if (sub0 === 'draw') {
            const { gid } = extractGid(rest.slice(1));
            const r = await client.draw(gid ? { gameId: gid } : {});
            const g = r.game || client.store.game || {};
            line(`stratego draw ok=${r.ok} status=${g.status || '-'} drawOffer=${g.drawOffer === null || g.drawOffer === undefined ? 'null' : g.drawOffer} reason=${g.reason || '-'} winner=${g.winner === null || g.winner === undefined ? 'null' : g.winner} v=${g.version} err=${briefErr(r)}`);
          } else if (sub0 === 'decline') {
            const { gid } = extractGid(rest.slice(1));
            const r = await client.declineDraw(gid ? { gameId: gid } : {});
            const g = r.game || client.store.game || {};
            line(`stratego decline ok=${r.ok} status=${g.status || '-'} drawOffer=${g.drawOffer === null || g.drawOffer === undefined ? 'null' : g.drawOffer} v=${g.version} err=${briefErr(r)}`);
          } else if (sub0 === 'join') {
            const id = arg1 || client.gameId;
            if (!id) { line('stratego join requires <id>'); promptIfTty(); return; }
            const r = await client.join(id, { confirmBuyIn: 0 });
            const g = r.game || client.store.game || {};
            line(`stratego join ok=${r.ok} id=${id} seat=${g.seat} status=${g.status || '-'} bound=${Boolean(r.boundVerified)} err=${briefErr(r)}`);
          } else if (sub0 === 'list') {
            const l = await client.list({ bind: arg1 !== 'unbound' });
            const openGames = (l.games || []).filter(g => g && g.status !== 'finished').map(g => `${g.id}:${g.status}`);
            line(`stratego list ok=${l.ok} count=${(l.games || []).length} unfinished=${openGames.length} bound=${Boolean(l.boundVerified)} open=${openGames.join(',') || '-'}`);
          } else if (sub0 === 'chat') {
            const text = rest.slice(1).join(' ');
            const gid = client.chatGameId || client.gameId;
            if (!text) {
              const r = await client.getChat({ gameId: gid });
              const msgs = (r && r.messages) || [];
              line(`stratego chat ok=${r && r.ok !== false} count=${msgs.length} canSend=${Boolean(r && r.canSend)}`);
              for (const m of msgs.slice(-8)) line('  ' + cleanText(m && m.name ? m.name + ': ' + m.text : (m && m.text !== undefined ? m.text : JSON.stringify(m))));
            } else {
              const r = await client.sendChat(text, gid ? { gameId: gid } : {});
              line(`stratego chat send ok=${Boolean(r && r.ok)} len=${text.length}/120 postsSent=${r && r.postsSent} err=${briefErr(r)}`);
            }
          } else if (sub0 === 'cancel' || sub0 === 'resign' || sub0 === 'cleanup') {
            const id = arg1 || client.gameId;
            if (!id) { line(`stratego ${sub0} requires <id>`); promptIfTty(); return; }
            let r;
            if (sub0 === 'cancel') r = await client.cancel({ gameId: id });
            else if (sub0 === 'resign') r = await client.resign({ gameId: id });
            else r = await client.cleanupGame({ gameId: id });
            const post = await client.show(id);
            line(`stratego ${sub0} ok=${r.ok} status=${post.game ? post.game.status : (r.status || '-')} reason=${post.game && post.game.reason || '-'} err=${briefErr(r)}`);
          } else {
            line('Usage: stratego (strat) create [h2h] | open <id> | show [id] | setup [id] | ready [preset] [id] | auto [id] | move <e2e4|from to indices|first> [id] | draw [id] | decline [id] | join <id> | list | chat [text] | cancel|resign|cleanup [id]');
          }
        } catch (e) {
          line(`stratego ${sub0} exception=${clean(e && e.message)}`);
        }
        promptIfTty();
        return;
      }

      if (cmd === 'solitaire' || cmd === 'sol') {
        if (!backend.isStaging) {
          line('Solitaire line commands are staging-only (http://127.0.0.1:3701); current server is ' + backend.baseUrl + ' (0 POSTs sent).');
          promptIfTty();
          return;
        }
        const { SolitaireClient, parseSolitaireMoveSpec } = require('./solitaire-core.cjs');
        if (!backend._lineSolitaireClient) {
          backend._lineSolitaireClient = new SolitaireClient({
            transport: backend.transport,
            session: backend.session,
            reconnect: false,
          });
        }
        const client = backend._lineSolitaireClient;
        const sub0 = String(rest[0] || 'show').toLowerCase();
        const clean = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 200);
        const briefErr = (r) => clean((r && (r.error || (r.raw && r.raw.error))) || '') + (r && r.local ? ' (local)' : '');
        const isSolId = (t) => typeof t === 'string' && /^[a-f0-9]{24}$/i.test(t);
        const extractGid = (tokens) => {
          const arr = Array.isArray(tokens) ? tokens.slice() : [];
          for (let i = arr.length - 1; i >= 0; i--) {
            if (isSolId(arr[i])) { const id = arr[i]; arr.splice(i, 1); return { gid: id, restToks: arr }; }
          }
          return { gid: client.gameId || null, restToks: arr };
        };
        try {
          if (sub0 === 'create') {
            const args = rest.slice(1).map(a => String(a).toLowerCase());
            let draw = 1, capacity = 1, playMode = 'simultaneous';
            for (let i = 0; i < args.length; i++) {
              const a = args[i];
              if (a === 'draw1' || a === 'd1' || a === '1') draw = 1;
              else if (a === 'draw3' || a === 'd3' || a === '3') draw = 3;
              else if (a === 'h2h' || a === '2p' || a === 'two') capacity = 2;
              else if (a === 'solo' || a === '1p') capacity = 1;
              else if (a === 'capacity' && args[i + 1] !== undefined) { capacity = Number(args[++i]); }
              else if (a === 'turn-based' || a === 'turnbased') { playMode = 'turn-based'; capacity = 2; }
              else if (a === 'simultaneous') playMode = 'simultaneous';
            }
            const r = await client.createPractice({ draw, capacity, playMode, chat: false });
            const g = r.game || {};
            line(`solitaire create ok=${r.ok} id=${r.gameId || '-'} draw=${g.draw} capacity=${g.capacity} mode=${g.playMode || '-'} status=${r.status || '-'} seat=${r.seat} stock=${g.board ? g.board.stock : '-'} maxPasses=${g.maxPasses} bound=${Boolean(r.boundVerified)} buyIn=${r.buyIn} loginCount=${client.loginCount} err=${briefErr(r)}`);
          } else if (sub0 === 'open') {
            const { gid } = extractGid(rest.slice(1));
            if (!gid) { line('solitaire open requires <id> (or prior create/open in this session)'); promptIfTty(); return; }
            const r = await client.open(gid, { focus: true, chat: false });
            const g = r.game || {};
            const b = g.board || {};
            line(`solitaire open id=${gid} ok=${r.ok} bound=${Boolean(r.bound)} verified=${Boolean(r.verified)} status=${g.status || '-'} v=${g.version} draw=${g.draw} stock=${b.stock} waste=${Array.isArray(b.waste) ? b.waste.length : '-'} pass=${b.pass}/${g.maxPasses} paid=${b.paid} legal=${Array.isArray(r.legal) ? r.legal.length : 0} seat=${g.seat} loginCount=${client.loginCount}`);
          } else if (sub0 === 'show') {
            const { gid } = extractGid(rest.slice(1));
            if (!gid) { line('solitaire show id=- ok=false err=no_game_id'); promptIfTty(); return; }
            const f = await client.show(gid, { apply: true });
            const g = f.game || {};
            const b = g.board || {};
            const sc = f.score || { paid: '-', foundationsCount: '-', score: '-' };
            line(`solitaire show id=${gid} ok=${f.ok} status=${g.status || '-'} v=${g.version} draw=${g.draw} stock=${b.stock !== undefined ? b.stock : '-'} waste=${Array.isArray(b.waste) ? b.waste.length : '-'} pass=${b.pass !== undefined ? b.pass : '-'}/${g.maxPasses} paid=${sc.paid} fnd=${sc.foundationsCount} score=${sc.score} done=${b.done !== undefined ? b.done : '-'} legal=${f.legal ? f.legal.length : 0} turn=${g.turn} turnNumber=${g.turnNumber} reason=${g.reason || '-'} loginCount=${client.loginCount}`);
          } else if (sub0 === 'draw') {
            const { gid } = extractGid(rest.slice(1));
            const r = await client.draw(gid ? { gameId: gid } : {});
            const g = r.game || {};
            const b = g.board || {};
            line(`solitaire draw ok=${r.ok} status=${g.status || '-'} stock=${r.stockBefore !== undefined ? r.stockBefore : '-'}->${r.stockAfter !== undefined ? r.stockAfter : (b.stock !== undefined ? b.stock : '-')} wasteShown=${r.wasteAfterShown !== undefined ? r.wasteAfterShown : '-'} pass=${r.passBefore !== undefined ? r.passBefore : '-'}->${r.passAfter !== undefined ? r.passAfter : b.pass} recycled=${Boolean(r.recycled)} rev=${b.revision} v=${g.version} local=${Boolean(r.local)} postsSent=${r.postsSent} loginCount=${client.loginCount} err=${briefErr(r)}`);
          } else if (sub0 === 'move') {
            const { gid, restToks } = extractGid(rest.slice(1));
            if (!restToks.length) { line('Usage: solitaire move <waste-f1 | t3-t5 | t3.2-t5 | f1-t3 | first> [id]'); promptIfTty(); return; }
            const specStr = restToks.join(' ');
            const p = specStr.trim().toLowerCase() === 'first' ? { ok: true, first: true } : parseSolitaireMoveSpec(specStr);
            if (!p.ok) {
              line(`solitaire move ok=false err=${clean(p.error || 'invalid_move_notation')} input=${clean(specStr)} local=true postsSent=0`);
              promptIfTty();
              return;
            }
            const r = await client.move(specStr, gid ? { gameId: gid } : {});
            const g = r.game || {};
            line(`solitaire move ok=${r.ok} spec=${clean(specStr)} to=${r.to ? r.to.kind + ':' + r.to.pile : '-'} status=${g.status || '-'} paid=${g.board ? g.board.paid : '-'} rev=${g.board ? g.board.revision : '-'} v=${g.version} local=${Boolean(r.local)} postsSent=${r.postsSent} loginCount=${client.loginCount} err=${briefErr(r)}`);
          } else if (sub0 === 'finish') {
            const { gid } = extractGid(rest.slice(1));
            const r = await client.finish(gid ? { gameId: gid } : {});
            const g = r.game || {};
            line(`solitaire finish ok=${r.ok} status=${g.status || r.status || '-'} done=${r.done !== undefined ? r.done : (g.board ? g.board.done : '-')} reason=${g.reason || '-'} v=${g.version} local=${Boolean(r.local)} postsSent=${r.postsSent} loginCount=${client.loginCount} err=${briefErr(r)}`);
          } else if (sub0 === 'pass' || sub0 === 'endturn' || sub0 === 'end-turn') {
            const { gid } = extractGid(rest.slice(1));
            const r = sub0 === 'pass' ? await client.pass(gid ? { gameId: gid } : {}) : await client.endTurn(gid ? { gameId: gid } : {});
            const g = r.game || {};
            line(`solitaire pass ok=${r.ok} turn=${g.turn} turnNumber=${g.turnNumber} status=${g.status || '-'} local=${Boolean(r.local)} postsSent=${r.postsSent} err=${briefErr(r)}`);
          } else if (sub0 === 'join') {
            const { gid } = extractGid(rest.slice(1));
            if (!gid) { line('solitaire join requires <id>'); promptIfTty(); return; }
            const r = await client.join(gid, { confirmBuyIn: 0, chat: false });
            const g = r.game || {};
            line(`solitaire join ok=${r.ok} id=${gid} seat=${g.seat} status=${g.status || '-'} bound=${Boolean(r.boundVerified)} err=${briefErr(r)}`);
          } else if (sub0 === 'list') {
            const l = await client.list({ bind: rest[1] !== 'unbound' });
            const openGames = (l.games || []).filter(g => g && g.status !== 'finished').map(g => `${g.id}:${g.status}:${g.seat}`);
            line(`solitaire list ok=${l.ok} count=${(l.games || []).length} unfinished=${openGames.length} bound=${Boolean(l.boundVerified)} open=${openGames.join(',') || '-'}`);
          } else if (sub0 === 'chat') {
            const text = rest.slice(1).join(' ');
            const gid = client.gameId;
            if (!text) {
              const r = await client.getChat({ gameId: gid });
              line(`solitaire chat ok=${r && r.ok !== false} count=${((r && r.messages) || []).length} canSend=${Boolean(r && r.canSend)}`);
            } else {
              const r = await client.sendChat(text, gid ? { gameId: gid } : {});
              line(`solitaire chat send ok=${Boolean(r && r.ok)} len=${text.length}/120 postsSent=${r && r.postsSent} err=${briefErr(r)}`);
            }
          } else if (sub0 === 'cancel' || sub0 === 'resign' || sub0 === 'cleanup') {
            const { gid } = extractGid(rest.slice(1));
            if (!gid) { line(`solitaire ${sub0} requires <id>`); promptIfTty(); return; }
            let r;
            if (sub0 === 'cancel') r = await client.cancel({ gameId: gid });
            else if (sub0 === 'resign') r = await client.resign({ gameId: gid });
            else r = await client.cleanupGame({ gameId: gid });
            const f = await client.fetchAuthoritativeGame(gid);
            line(`solitaire ${sub0} ok=${r.ok} status=${f.game ? f.game.status : (r.status || '-')} reason=${f.game && f.game.reason || '-'} local=${Boolean(r.local)} err=${briefErr(r)}`);
          } else {
            line('Usage: solitaire (sol) create <draw1|draw3|1|3> [capacity 2] | open [id] | show [id] | draw [id] | move <waste-f1|t3-t5|first> [id] | finish [id] | pass | join <id> | list | chat [text] | cancel|resign|cleanup [id]');
          }
        } catch (e) {
          line(`solitaire ${sub0} exception=${clean(e && e.message)}`);
        }
        promptIfTty();
        return;
      }

      if (cmd === 'multi' || cmd === 'chess-multi' || cmd === 'cm') {
        if (!backend.isStaging) {
          line('Chess-Multi line commands are staging-only (http://127.0.0.1:3701); current server is ' + backend.baseUrl + ' (0 POSTs sent).');
          promptIfTty();
          return;
        }
        const { ChessMultiClient } = require('./chess-multi-core.cjs');
        if (!backend._lineChessMultiClient) {
          backend._lineChessMultiClient = new ChessMultiClient({
            transport: backend.transport,
            session: backend.session,
            reconnect: false,
          });
        }
        const client = backend._lineChessMultiClient;
        const sub0 = String(rest[0] || 'show').toLowerCase();
        const clean = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 200);
        const briefErr = (r) => clean((r && (r.error || (r.raw && r.raw.error))) || '') + (r && r.local ? ' (local)' : '');
        const isGameId = (t) => typeof t === 'string' && /^[a-f0-9]{24}$/i.test(t);
        const extractGid = (tokens) => {
          const arr = Array.isArray(tokens) ? tokens.slice() : [];
          for (let i = arr.length - 1; i >= 0; i--) {
            if (isGameId(arr[i])) { const id = arr[i]; arr.splice(i, 1); return { gid: id, restToks: arr }; }
          }
          return { gid: client.gameId || null, restToks: arr };
        };
        const summarize = (g) => {
          const st = (g && g.state) || {};
          const colors = Array.isArray(st.colors) ? st.colors : [];
          const elim = Array.isArray(st.eliminated) ? st.eliminated.map(e => (e && typeof e === 'object') ? e.color : e) : [];
          return {
            status: (g && g.status) || '-',
            v: (g && g.version) ?? '-',
            seat: g && g.seat !== undefined && g.seat !== null ? g.seat : '-',
            turn: st.turn !== undefined ? st.turn : '-',
            playerCount: colors.length || (Array.isArray(g && g.players) ? g.players.length : '-'),
            players: Array.isArray(g && g.players) ? g.players.length : '-',
            elim: elim.join(',') || '-',
          };
        };
        try {
          if (sub0 === 'create') {
            const args = rest.slice(1);
            let playerCount = 3;
            if (args[0] !== undefined && args[0] !== '') {
              const m = /^(\d)(?:p)?$/i.exec(String(args[0]));
              if (!m || (Number(m[1]) !== 3 && Number(m[1]) !== 4)) {
                line(`multi create ok=false err=invalid_player_count arg=${clean(args[0])} postsSent=0 loginCount=${client.loginCount}`);
                promptIfTty();
                return;
              }
              playerCount = Number(m[1]);
            }
            let bots = playerCount - 1;
            if (args[1] !== undefined && args[1] !== '') {
              const bRaw = String(args[1]).trim().toLowerCase();
              if (bRaw === 'h2h') bots = 0;
              else {
                const bm = /^(?:bots)?(\d+)$/.exec(bRaw);
                bots = bm ? Number(bm[1]) : NaN;
              }
            }
            if (!Number.isInteger(bots) || bots < 0 || bots >= playerCount) {
              line(`multi create ok=false err=invalid_bots playerCount=${playerCount} bots=${clean(args[1])} postsSent=0 loginCount=${client.loginCount}`);
              promptIfTty();
              return;
            }
            const r = await client.createPractice({ playerCount, bots, freePlay: true, confirmBuyIn: 0 });
            const g = r.game || {};
            const s = summarize(g);
            line(`multi create ok=${r.ok} id=${r.gameId || '-'} playerCount=${playerCount} bots=${bots} status=${s.status} v=${s.v} seat=${s.seat} turn=${s.turn} players=${s.players} bound=${Boolean(r.boundVerified)} freePlay=${g.freePlay} buyIn=${g.buyIn} loginCount=${client.loginCount} err=${briefErr(r)}`);
          } else if (sub0 === 'open') {
            const { gid } = extractGid(rest.slice(1));
            if (!gid) { line('multi open requires <id> (or prior create/open in this session)'); promptIfTty(); return; }
            const r = await client.open(gid, { focus: true, chat: false });
            const s = summarize(r.game);
            line(`multi open id=${gid} ok=${r.ok} bound=${Boolean(r.bound)} verified=${Boolean(r.verified)} status=${s.status} v=${s.v} seat=${s.seat} turn=${s.turn} playerCount=${s.playerCount} players=${s.players} legal=${Array.isArray(r.legal) ? r.legal.length : 0} loginCount=${client.loginCount} err=${briefErr(r)}`);
          } else if (sub0 === 'show') {
            const { gid } = extractGid(rest.slice(1));
            if (!gid) { line('multi show id=- ok=false err=no_game_id'); promptIfTty(); return; }
            const f = await client.show(gid, { apply: true });
            const g = f.game || {};
            const s = summarize(g);
            line(`multi show id=${gid} ok=${f.ok} status=${s.status} v=${s.v} seat=${s.seat} turn=${s.turn} playerCount=${s.playerCount} players=${s.players} elim=${s.elim} legal=${Array.isArray(f.legal) ? f.legal.length : 0} freePlay=${g.freePlay} buyIn=${g.buyIn} loginCount=${client.loginCount}`);
          } else if (sub0 === 'move') {
            const { gid, restToks } = extractGid(rest.slice(1));
            if (!restToks.length) { line('Usage: multi move <e2e4|e2e4q|first> [id]'); promptIfTty(); return; }
            let specStr;
            if (restToks.length >= 3 && /^[qrbn]$/i.test(restToks[restToks.length - 1]) && /^[a-n]/i.test(restToks[restToks.length - 3])) {
              specStr = restToks.slice(0, -2).join(' ') + restToks[restToks.length - 2] + restToks[restToks.length - 1];

              specStr = String(restToks[0]) + String(restToks[1]) + String(restToks[2]);
            } else if (restToks.length === 2) {
              specStr = String(restToks[0]) + String(restToks[1]);
            } else {
              specStr = restToks.join(' ');
            }
            const r = await client.move(specStr, gid ? { gameId: gid } : {});
            const g = r.game || {};
            const s = summarize(g);
            line(`multi move ok=${r.ok} move=${clean(specStr)} status=${s.status} v=${s.v} turn=${s.turn} legal=${client.legalNow(g).length} local=${Boolean(r.local)} postsSent=${r.postsSent !== undefined ? r.postsSent : '-'} loginCount=${client.loginCount} err=${briefErr(r)}`);
          } else if (sub0 === 'resign') {
            const { gid } = extractGid(rest.slice(1));
            if (!gid) { line('multi resign requires <id> (or prior create/open in this session)'); promptIfTty(); return; }
            const r = await client.resign({ gameId: gid });
            const f = await client.fetchAuthoritativeGame(gid);
            const g = f.game || r.game || {};
            const s = summarize(g);
            line(`multi resign ok=${r.ok} id=${gid} status=${s.status} elim=${s.elim} v=${s.v} local=${Boolean(r.local)} postsSent=${r.postsSent !== undefined ? r.postsSent : '-'} loginCount=${client.loginCount} err=${briefErr(r)}`);
          } else if (sub0 === 'cancel') {
            const { gid } = extractGid(rest.slice(1));
            if (!gid) { line('multi cancel requires <id> (or prior create/open in this session)'); promptIfTty(); return; }
            const r = await client.cancel({ gameId: gid });
            const f = await client.fetchAuthoritativeGame(gid);
            const s = summarize(f.game || r.game || {});
            line(`multi cancel ok=${r.ok} id=${gid} status=${s.status} local=${Boolean(r.local)} err=${briefErr(r)} loginCount=${client.loginCount}`);
          } else if (sub0 === 'join') {
            const { gid } = extractGid(rest.slice(1));
            if (!gid) { line('multi join requires <id>'); promptIfTty(); return; }
            const r = await client.join(gid, { confirmBuyIn: 0 });
            const s = summarize(r.game || {});
            line(`multi join ok=${r.ok} id=${gid} seat=${s.seat} status=${s.status} bound=${Boolean(r.boundVerified)} loginCount=${client.loginCount} err=${briefErr(r)}`);
          } else if (sub0 === 'list') {
            const l = await client.list({ bind: false });
            const openGames = (l.games || []).filter(g => g && g.status !== 'finished').map(g => `${g.id}:${g.status}`);
            line(`multi list ok=${l.ok} count=${(l.games || []).length} open=${openGames.length} ids=${openGames.map(x => x.split(':')[0]).join(',') || '-'} loginCount=${client.loginCount}`);
          } else if (sub0 === 'chat') {
            const text = rest.slice(1).join(' ');
            if (!text) {
              const r = await client.getChat({ gameId: client.gameId });
              line(`multi chat ok=${Boolean(r && r.ok)} count=${((r && r.messages) || []).length} canSend=${Boolean(r && r.canSend)} loginCount=${client.loginCount}`);
            } else {
              const r = await client.sendChat(text, { gameId: client.gameId });
              line(`multi chat send ok=${Boolean(r && r.ok)} len=${text.length}/120 loginCount=${client.loginCount} err=${briefErr(r)}`);
            }
          } else {
            line('Usage: multi (chess-multi) create [3|4] [botsN] | open [id] | show [id] | move <e2e4> | resign [id] (also cancel/join/list/chat)');
          }
        } catch (e) {
          line(`multi ${sub0} exception=${clean(e && e.message)}`);
        }
        promptIfTty();
        return;
      }

      if (cmd === 'blackjack' || cmd === 'bj') {
        if (!backend.isStaging) {
          line('Blackjack line commands are staging-only (http://127.0.0.1:3701); current server is ' + backend.baseUrl + ' (0 POSTs sent).');
          promptIfTty();
          return;
        }
        const { BlackjackClient, cardLabel } = require('./blackjack-core.cjs');
        if (!backend._lineBlackjackClient) {
          backend._lineBlackjackClient = new BlackjackClient({ transport: backend.transport, session: backend.session, reconnect: false });
        }
        const client = backend._lineBlackjackClient;
        const sub0 = String(rest[0] || '').toLowerCase();
        const clean = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 120);
        const briefErr = (r) => clean((r && (r.error || r.message)) || '') + (r && r.local ? ' (local)' : '');
        const opOpts = (toksArr) => { const cand = toksArr.find(t => /^[a-f0-9]{24}$/i.test(t)); return cand ? { gameId: cand } : {}; };
        const myInfo = (g) => {
          const idx = g ? client.mySeatIndex(g) : -1;
          const s = idx >= 0 && Array.isArray(g.seats) ? g.seats[idx] : null;
          const hands = s && Array.isArray(s.hands) ? s.hands.map((h, i) => 'hand' + (i + 1) + ':b' + h.bet + ':t' + (require('./blackjack-core.cjs').handTotal(h.cards)) + (h.result ? ':' + h.result + '/' + h.returned : '')).join(',') : '';
          return { idx, s, hands: hands || '-' };
        };
        const reportOp = (label, r) => {
          const g = (r && r.game) || client.store.game || {};
          const mi = myInfo(g);
          const dTxt = Array.isArray(g.dealer) ? g.dealer.map(c => c === null ? '??' : (cardLabel(c, { ascii: true }) || '??')).join(',') : '';
          line('blackjack ' + label + ' ok=' + Boolean(r && r.ok) + ' id=' + (g.id || client.gameId || '-') + ' phase=' + (g.phase || '-') + ' v=' + (g.version ?? '-') + ' mySeat=' + mi.idx + ' rack=' + (mi.s && mi.s.session ? mi.s.session.rack : '-') + ' seatBet=' + (mi.s ? Number(mi.s.bet || 0) : '-') + ' hands=' + mi.hands + ' dealer=' + (dTxt || '-') + ' myTurn=' + Boolean(client.isMyTurn(g)) + ' local=' + Boolean(r && r.local) + ' postsSent=' + (r && r.postsSent !== undefined ? r.postsSent : '-') + ' loginCount=' + client.loginCount + ' err=' + briefErr(r));
        };
        try {
          if (!client.me) await client.list({ bind: false, ensurePush: false }).catch(() => {});
          if (sub0 === 'create') {
            const name = rest.slice(1).join(' ') || ('BJ line ' + Date.now().toString(36));
            const r = await client.create({ name });
            reportOp('create', r);
            line('  name=' + clean(name));
          } else if (sub0 === 'open') {
            const gid = rest[1] || client.gameId;
            if (!gid) line('blackjack open requires <id> (or prior create/open in this session)');
            else { const r = await client.open(gid, { focus: true }); reportOp('open', r); }
          } else if (sub0 === 'tables' || sub0 === 'list') {
            const l = await client.list({ bind: false });
            line('blackjack tables ok=' + Boolean(l && l.ok) + ' count=' + ((l && l.tables) || []).length + ' loginCount=' + client.loginCount + ' err=' + briefErr(l));
            for (const t of ((l && l.tables) || []).slice(0, 30)) line('  bjtable id=' + t.id + ' name=' + clean(t.name) + ' phase=' + t.phase + ' count=' + t.count + ' bots=' + t.bots + ' mine=' + Boolean(t.mine) + ' canClose=' + Boolean(t.canClose));
          } else if (sub0 === 'join') {
            if (rest[1] === undefined) line('Usage: blackjack join <seat 0..5> (postsSent=0)');
            else reportOp('join', await client.join({ seat: Number(rest[1]), ...opOpts(rest.slice(2)) }));
          } else if (sub0 === 'buyin') reportOp('buyin', await client.buyin(Number(rest[1]), opOpts(rest.slice(2))));
          else if (sub0 === 'bet') reportOp('bet', await client.bet(Number(rest[1]), opOpts(rest.slice(2))));
          else if (sub0 === 'deal') reportOp('deal', await client.deal(opOpts(rest.slice(1))));
          else if (sub0 === 'hit') reportOp('hit', await client.hit(opOpts(rest.slice(1))));
          else if (sub0 === 'stand') reportOp('stand', await client.stand(opOpts(rest.slice(1))));
          else if (sub0 === 'double') reportOp('double', await client.double(opOpts(rest.slice(1))));
          else if (sub0 === 'split') reportOp('split', await client.split(opOpts(rest.slice(1))));
          else if (sub0 === 'chat') reportOp('chat', await client.chat(rest.slice(1).join(' '), opOpts([])));
          else if (sub0 === 'leave') reportOp('leave', await client.leave(opOpts(rest.slice(1))));
          else if (sub0 === 'close') reportOp('close', await client.closeTable(opOpts(rest.slice(1))));
          else line('Usage: blackjack (bj) create [name] | open [id] | tables | join <seat> | buyin <n> | bet <n> | deal | hit | stand | double | split | chat <text> | leave | close');
        } catch (e) {
          line('blackjack ' + sub0 + ' exception=' + clean(e && e.message));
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
        let createExtra = '';
        const bgVariant = argLow[0] || '';
        if (kind === 'backgammon' && ['practice', 'fixed', 'traditional', 'casino'].includes(bgVariant)) {
          const cubeOffArg = argLow.includes('cube-off') || argLow.includes('--no-cube') || argLow.includes('off');
          const cubeOnArg = argLow.includes('cube') || argLow.includes('--cube');
          if (bgVariant === 'practice') {
            if (cubeOnArg) {
              r = await h.createPractice({ bot: bgBotFlag, cubeRules: defaultPracticePlayableCubeRules(), cubeStake: 100, connectPush: false, waitForPushMs: 0 });
              createExtra = `variant=practice cube=on buyIn=0 freePlay=true`;
            } else {
              r = await h.createPracticeVsBot({ connectPush: false, waitForPushMs: 0 });
              createExtra = `variant=practice default=cube-off buyIn=0 freePlay=true`;
            }
          } else if (bgVariant === 'fixed') {
            const buyIn = args[1] !== undefined ? Number(args[1]) : 1;
            if (!Number.isSafeInteger(buyIn) || buyIn < 1 || buyIn > 100000) {
              line('Usage: bg create fixed <buyIn 1..100000> [cube-off] (buyIn must be integer 1..100000; 0 POSTs sent)');
              await h.close('invalid_fixed_buyin');
              lineState.handles[kind] = null;
              promptIfTty();
              return;
            }
            const cubeRules = cubeOffArg ? null : defaultPracticePlayableCubeRules();
            r = await h.create({ mode: 'fixed', buyIn, confirmBuyIn: buyIn, freePlay: false, bot: false, cubeRules, connectPush: false, waitForPushMs: 0 });
            createExtra = `variant=fixed buyIn=${buyIn} confirmBuyIn=${buyIn} cube=${cubeRules ? 'on(first:opening)' : 'off'}`;
          } else if (bgVariant === 'traditional') {
            const buyIn = args[1] !== undefined ? Number(args[1]) : 1;
            if (!Number.isSafeInteger(buyIn) || buyIn < 1 || buyIn > 100000) {
              line('Usage: bg create traditional <buyIn 1..100000> [cube-off] (reserve confirm = 3*buyIn; 0 POSTs sent)');
              await h.close('invalid_traditional_buyin');
              lineState.handles[kind] = null;
              promptIfTty();
              return;
            }
            const confirmBuyIn = buyIn * 3;
            const cubeRules = cubeOffArg ? null : defaultPracticePlayableCubeRules();
            r = await h.create({ mode: 'traditional', buyIn, confirmBuyIn, freePlay: false, bot: false, cubeRules, connectPush: false, waitForPushMs: 0 });
            createExtra = `variant=traditional buyInBase=${buyIn} reserveConfirm=${confirmBuyIn} confirmBuyIn=${confirmBuyIn} cube=${cubeRules ? 'on(first:opening)' : 'off'}`;
          } else if (bgVariant === 'casino') {
            let checkerValues = [10, 10, 10, 10];
            if (args[1] !== undefined) {
              const partsV = String(args[1]).split(',').map(Number);
              if (partsV.length !== 4 || partsV.some(v => !Number.isSafeInteger(v) || v < 1 || v > 1000000)) {
                line('Usage: bg create casino [v1,v2,v3,v4 (1..1000000 each)] [buyIn] [cube-off] (0 POSTs sent)');
                await h.close('invalid_casino_checkers');
                lineState.handles[kind] = null;
                promptIfTty();
                return;
              }
              checkerValues = partsV;
            }
            const fund = [2, 5, 3, 5].reduce((s, m, i) => s + m * checkerValues[i], 0);
            const buyIn = args[2] !== undefined ? Number(args[2]) : fund;
            if (!Number.isSafeInteger(buyIn) || buyIn < 1 || buyIn > 1000000) {
              line('Usage: bg create casino [v1,v2,v3,v4] [buyIn 1..1000000] (invalid buyIn; 0 POSTs sent)');
              await h.close('invalid_casino_buyin');
              lineState.handles[kind] = null;
              promptIfTty();
              return;
            }
            const cubeRules = cubeOffArg ? null : { ...defaultPracticePlayableCubeRules(), first: 'either' };
            r = await h.create({ mode: 'casino', buyIn, confirmBuyIn: fund, freePlay: false, bot: false, checkerValues, cubeRules, connectPush: false, waitForPushMs: 0 });
            createExtra = `variant=casino checkerValues=${JSON.stringify(checkerValues)} buyIn=${buyIn} confirmBuyIn=${fund} cube=${cubeRules ? 'first:either' : 'off'}`;
          }
        } else if (kind === 'backgammon') {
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
            line(`Backgammon created: ok=true id=${gid} status=${g && g.status} version=${g && g.version} mode=${(g && g.mode) || '-'} buyIn=${g && g.buyIn} seat=${g && g.seat} loginCount=${backend.loginCount} cubeRules=${crTxt}`);
            if (createExtra) line('Backgammon create terms: ' + createExtra);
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
