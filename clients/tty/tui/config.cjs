'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { normalizeThemeName } = require('./ansi.cjs');

const DEFAULT_CONFIG_SUBPATH = path.join('.config', '369tables-tty');
const CONFIG_FILE_NAME = 'config.json';
const COOKIE_FILE_NAME = 'cookies.json';

function defaultConfigDir(env = process.env) {
  const home = (env && env.HOME) || os.homedir();
  return path.join(home, DEFAULT_CONFIG_SUBPATH);
}

function ensureConfigDir(dir) {
  if (!dir || typeof dir !== 'string') throw new Error('configDir required');
  const abs = path.resolve(dir);
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) throw new Error(`config-dir must not be a symlink: ${abs}`);
    if (!st.isDirectory()) throw new Error(`config-dir is not a directory: ${abs}`);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      fs.mkdirSync(abs, { recursive: true, mode: 0o700 });
    } else {
      throw e;
    }
  }
  try { fs.chmodSync(abs, 0o700); } catch (_) {}
  return abs;
}

function atomicWrite0600(filePath, content) {
  const abs = path.resolve(filePath);
  const dir = path.dirname(abs);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) throw new Error(`refusing to write symlink config/cookie file: ${abs}`);
  } catch (e) {
    if (e && e.code !== 'ENOENT') throw e;
  }
  const tmp = path.join(dir, `.${path.basename(abs)}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, abs);
    fs.chmodSync(abs, 0o600);
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
  }
  return abs;
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    ...src,
    theme: normalizeThemeName(src.theme || 'Midnight'),
    ascii: Boolean(src.ascii),
  };
}

function configFilePath(configDir) {
  return path.join(path.resolve(configDir), CONFIG_FILE_NAME);
}

function cookieFilePath(configDir) {
  return path.join(path.resolve(configDir), COOKIE_FILE_NAME);
}

function loadConfig(configDir) {
  const dir = ensureConfigDir(configDir);
  const file = configFilePath(dir);
  let cfg = normalizeConfig({});
  let needWrite = true;
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) throw new Error(`config file is a symlink: ${file}`);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg = normalizeConfig(parsed);
    if ((st.mode & 0o777) !== 0o600) {
      try { fs.chmodSync(file, 0o600); } catch (_) {}
    }
    needWrite = false;
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      needWrite = true;
    } else {

      needWrite = true;
    }
  }
  if (needWrite) saveConfig(dir, cfg);
  return { ...loadRawConfig(file), configFile: file, cookieFile: cookieFilePath(dir), configDir: dir };
}

function loadRawConfig(file) {
  try {
    return normalizeConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (_) {
    return normalizeConfig({});
  }
}

function saveConfig(configDir, partial = {}) {
  const dir = ensureConfigDir(configDir);
  const file = configFilePath(dir);
  const merged = normalizeConfig({ ...loadRawConfig(file), ...partial });
  atomicWrite0600(file, JSON.stringify(merged, null, 2) + '\n');
  return { ...merged, configFile: file, cookieFile: cookieFilePath(dir), configDir: dir };
}

module.exports = {
  DEFAULT_CONFIG_SUBPATH,
  CONFIG_FILE_NAME,
  COOKIE_FILE_NAME,
  defaultConfigDir,
  ensureConfigDir,
  atomicWrite0600,
  loadConfig,
  saveConfig,
  configFilePath,
  cookieFilePath,
};
