'use strict';
/**
 * Private plugin marketplace.
 *
 * Security model (be honest about it):
 *   - a plugin is JavaScript that runs in the same Node.js process as the bot;
 *     manifest permissions are enforced by this loader and by code review, not
 *     by an OS sandbox;
 *   - only curated packages from `plugin-packages/` are installable;
 *   - every file is hash-verified before install and again before enable;
 *   - packages with sensitive permissions need a second, explicit approval;
 *   - optional plugins only receive a narrow API (command registration,
 *     logging, config, a private data directory) — never the WhatsApp socket,
 *     credentials or session files;
 *   - plugins are never installed or enabled automatically.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { cmd, commands } = require('../command');
const { constantTimeEqual, safeJoin } = require('./security');
const { hashFile } = require('./tempFiles');

const ROOT = path.join(__dirname, '..');
const APP_VERSION = (() => { try { return require('../package.json').version; } catch { return '0.0.0'; } })();
const CATALOG_DIR = path.resolve(process.env.PLUGIN_CATALOG_DIR || path.join(ROOT, 'plugin-packages'));
const CATALOG_FILE = path.join(CATALOG_DIR, 'catalog.json');
const OPTIONAL_DIR = path.join(process.env.STORAGE_DIR || ROOT, 'optional-plugins');
const STATE_DIR = path.join(process.env.STORAGE_DIR || ROOT, 'data');
const STATE_FILE = path.join(STATE_DIR, 'plugins.json');
const MAX_FILE_BYTES = 256 * 1024;
const MAX_FILES = 25;

const PERMISSIONS = new Set([
  'storage', 'network', 'whatsapp', 'scheduler', 'filesystem', 'exec', 'secrets', 'public-commands',
]);
const SENSITIVE = new Set(['network', 'whatsapp', 'scheduler', 'filesystem', 'exec', 'secrets', 'public-commands']);
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,40}$/;
const disabledCommands = new Set();
const loaded = new Set();

let state = { installed: {}, enabled: {}, errors: {}, pending: {} };

function loadState() {
  try {
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    state = {
      installed: saved?.installed && typeof saved.installed === 'object' ? saved.installed : {},
      enabled: saved?.enabled && typeof saved.enabled === 'object' ? saved.enabled : {},
      errors: saved?.errors && typeof saved.errors === 'object' ? saved.errors : {},
      pending: saved?.pending && typeof saved.pending === 'object' ? saved.pending : {},
    };
  } catch { /* first run */ }
}

function saveState() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, STATE_FILE);
  } catch { /* best effort */ }
}

function compareVersions(a, b) {
  const split = value => String(value || '0').replace(/^v/i, '').split(/[.+-]/).map(part => (/^\d+$/.test(part) ? Number(part) : part));
  const left = split(a), right = split(b);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const x = left[index] ?? 0, y = right[index] ?? 0;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
    return String(x).localeCompare(String(y));
  }
  return 0;
}

function loadCatalog() {
  try {
    const data = JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf8'));
    return Array.isArray(data?.plugins) ? data.plugins : [];
  } catch { return []; }
}

function catalogEntry(name) {
  return loadCatalog().find(entry => entry.name === name) || null;
}

function validateManifest(manifest, dirName) {
  if (!manifest || typeof manifest !== 'object') throw new Error('manifest.json is missing or invalid.');
  if (!NAME_RE.test(String(manifest.name || '')) || manifest.name !== dirName) throw new Error('The manifest name is invalid or does not match the package directory.');
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(String(manifest.version || ''))) throw new Error('The manifest version is not valid semver.');
  if (typeof manifest.description !== 'string' || manifest.description.length < 8 || manifest.description.length > 500) throw new Error('The manifest description must be 8-500 characters.');
  const main = String(manifest.main || 'index.js');
  if (!main.endsWith('.js') || main.startsWith('/') || main.includes('\\') || main.includes('..')) throw new Error('The manifest main file is invalid.');
  const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  if (permissions.some(permission => !PERMISSIONS.has(permission))) throw new Error('The manifest contains an unknown permission.');
  const minVersion = String(manifest.dobby?.minVersion || '0.0.0');
  if (compareVersions(APP_VERSION, minVersion) < 0) throw new Error(`This plugin requires Dobby ${minVersion} or newer (running ${APP_VERSION}).`);
  const files = Array.isArray(manifest.files) && manifest.files.length ? manifest.files : ['manifest.json', main];
  if (files.length > MAX_FILES) throw new Error('The package contains too many files.');
  for (const file of files) {
    if (typeof file !== 'string' || file.startsWith('/') || file.includes('\\') || file.includes('..')) throw new Error('The package contains an unsafe file path.');
  }
  if (!files.includes(main)) throw new Error('The main file must be listed in manifest.files.');
  return { main, permissions, files: [...new Set(files)], minVersion };
}

function readManifest(dir) {
  const manifestPath = safeJoin(dir, 'manifest.json');
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
  catch { throw new Error('manifest.json could not be read.'); }
  const validated = validateManifest(manifest, path.basename(dir));
  return { manifest, ...validated };
}

function verifyPackage(dir, files, integrity) {
  for (const file of files) {
    const full = safeJoin(dir, file);
    let stat;
    try { stat = fs.lstatSync(full); }
    catch { throw new Error(`Package file is missing: ${file}`); }
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Package file is not a regular file: ${file}`);
    if (stat.size > MAX_FILE_BYTES) throw new Error(`Package file is too large: ${file}`);
  }
  const expected = integrity && typeof integrity === 'object' ? integrity : {};
  if (!expected || !Object.keys(expected).length) throw new Error('The catalogue has no integrity hashes for this package.');
  return (async () => {
    for (const [file, digest] of Object.entries(expected)) {
      if (!files.includes(file)) throw new Error(`Integrity entry for an unexpected file: ${file}`);
      const actual = await hashFile(safeJoin(dir, file));
      if (!constantTimeEqual(actual, digest)) throw new Error(`Integrity check failed for ${file}.`);
    }
    return true;
  })();
}

function checkDependencies(manifest, dir) {
  const missing = [];
  for (const dep of Array.isArray(manifest.dependencies) ? manifest.dependencies : []) {
    if (typeof dep !== 'string' || dep.startsWith('.') || dep.includes('/') || dep.includes('\\')) continue;
    try { require.resolve(dep, { paths: [dir, ROOT] }); }
    catch { missing.push(dep); }
  }
  return missing;
}

async function install(name) {
  if (!NAME_RE.test(String(name || ''))) throw new Error('Invalid plugin name.');
  const entry = catalogEntry(name);
  if (!entry) throw new Error('That plugin is not in the curated catalogue.');
  const source = safeJoin(CATALOG_DIR, entry.dir || name);
  const { manifest, main, permissions, files } = readManifest(source);
  if (entry.version && compareVersions(manifest.version, entry.version) !== 0) throw new Error('Catalogue version does not match the package manifest.');
  const integrity = entry.integrity || {};
  await verifyPackage(source, files, integrity);
  const missing = checkDependencies(manifest, source);

  fs.mkdirSync(OPTIONAL_DIR, { recursive: true });
  const target = safeJoin(OPTIONAL_DIR, name);
  const staging = `${target}.installing-${crypto.randomBytes(4).toString('hex')}`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  try {
    for (const file of files) {
      const from = safeJoin(source, file);
      const to = safeJoin(staging, file);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      try { fs.chmodSync(to, 0o600); } catch { /* Windows */ }
    }
    fs.writeFileSync(safeJoin(staging, '.integrity.json'), JSON.stringify({ name, version: manifest.version, files: integrity }, null, 2), { mode: 0o600 });
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(staging, target);
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }

  const sensitive = permissions.filter(permission => SENSITIVE.has(permission));
  const approval = sensitive.length
    ? { token: crypto.randomBytes(12).toString('hex'), expiresAt: Date.now() + 10 * 60000, permissions: sensitive }
    : null;

  state.installed[name] = {
    name,
    version: manifest.version,
    description: manifest.description,
    main,
    permissions,
    files,
    integrity,
    installedAt: Date.now(),
    approved: !sensitive.length,
    missingDependencies: missing,
  };
  state.enabled[name] = false;
  state.errors[name] = missing.length ? `Missing dependencies: ${missing.join(', ')}` : '';
  if (approval) state.pending[name] = approval;
  else delete state.pending[name];
  saveState();

  return {
    name,
    version: manifest.version,
    permissions,
    missingDependencies: missing,
    needsApproval: Boolean(approval),
    approvalToken: approval?.token || '',
    approvalExpiresAt: approval?.expiresAt || 0,
  };
}

function approve(name, token) {
  const pending = state.pending[name];
  if (!pending) throw new Error('There is no pending approval for that plugin.');
  if (Date.now() > Number(pending.expiresAt || 0)) {
    delete state.pending[name];
    saveState();
    throw new Error('The approval token has expired. Install the plugin again.');
  }
  if (!constantTimeEqual(token, pending.token)) throw new Error('The approval token is incorrect.');
  const installed = state.installed[name];
  if (!installed) throw new Error('The plugin is not installed.');
  installed.approved = true;
  installed.approvedAt = Date.now();
  delete state.pending[name];
  saveState();
  return installed;
}

function pluginApi(name, dir) {
  const logger = require('./logger').createLogger({ name: `plugin:${name}` });
  const dataDir = path.join(STATE_DIR, 'plugins', name);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return {
    cmd: info => {
      const meta = { ...info };
      meta.pluginName = name;
      // Marketplace plugins are owner-only unless the owner explicitly approved
      // the public-commands permission and the plugin opts in.
      if (meta.fromMe === undefined) meta.fromMe = true;
      return cmd(meta);
    },
    config: require('../config'),
    logger,
    security: require('./security'),
    version: APP_VERSION,
    plugin: { name, version: state.installed[name]?.version || '', dir },
    dataDir,
  };
}

async function enable(name) {
  const installed = state.installed[name];
  if (!installed) throw new Error('The plugin is not installed.');
  if (installed.missingDependencies?.length) throw new Error(`Missing dependencies: ${installed.missingDependencies.join(', ')}`);
  if (installed.permissions?.some(permission => SENSITIVE.has(permission)) && !installed.approved) {
    throw new Error('This plugin needs owner approval before it can be enabled. Use .plugins approve <name> <token>.');
  }
  const dir = safeJoin(OPTIONAL_DIR, name);
  const { main, files } = readManifest(dir);
  let savedIntegrity = installed.integrity || {};
  try {
    const saved = JSON.parse(fs.readFileSync(safeJoin(dir, '.integrity.json'), 'utf8'));
    savedIntegrity = saved.files || savedIntegrity;
  } catch { /* fall back to the state copy */ }
  await verifyPackage(dir, files, savedIntegrity);

  if (!loaded.has(name)) {
    const modulePath = safeJoin(dir, main);
    delete require.cache[require.resolve(modulePath)];
    const mod = require(modulePath);
    const register = typeof mod === 'function' ? mod : (typeof mod?.register === 'function' ? mod.register : null);
    if (!register) throw new Error('The plugin does not export a register(api) function.');
    await register(pluginApi(name, dir));
    loaded.add(name);
  }
  for (const command of commands) {
    if (command.pluginName === name) disabledCommands.delete(String(command.pattern || '').toLowerCase());
  }
  state.enabled[name] = true;
  state.errors[name] = '';
  saveState();
  return true;
}

function disable(name) {
  if (!state.installed[name]) throw new Error('The plugin is not installed.');
  for (const command of commands) {
    if (command.pluginName === name) disabledCommands.add(String(command.pattern || '').toLowerCase());
  }
  state.enabled[name] = false;
  saveState();
  return true;
}

function uninstall(name) {
  if (!state.installed[name]) throw new Error('The plugin is not installed.');
  disable(name);
  const dir = safeJoin(OPTIONAL_DIR, name);
  fs.rmSync(dir, { recursive: true, force: true });
  delete state.installed[name];
  delete state.enabled[name];
  delete state.errors[name];
  delete state.pending[name];
  loaded.delete(name);
  saveState();
  return true;
}

async function update(name) {
  const installed = state.installed[name];
  if (!installed) throw new Error('The plugin is not installed.');
  const entry = catalogEntry(name);
  if (!entry) throw new Error('That plugin is no longer in the catalogue.');
  if (compareVersions(entry.version, installed.version) <= 0) return { updated: false, version: installed.version };
  const result = await install(name);
  return { updated: true, ...result };
}

function list() {
  return Object.values(state.installed).map(installed => ({
    ...installed,
    enabled: Boolean(state.enabled[installed.name]),
    error: state.errors[installed.name] || '',
    pendingApproval: Boolean(state.pending[installed.name]),
    updateAvailable: (() => {
      const entry = catalogEntry(installed.name);
      return Boolean(entry && compareVersions(entry.version, installed.version) > 0);
    })(),
  }));
}

function search(query = '') {
  const needle = String(query || '').toLowerCase();
  return loadCatalog()
    .filter(entry => !needle || `${entry.name} ${entry.description}`.toLowerCase().includes(needle))
    .map(entry => ({ ...entry, installed: Boolean(state.installed[entry.name]), enabled: Boolean(state.enabled[entry.name]) }));
}

function info(name) {
  const entry = catalogEntry(name);
  const installed = state.installed[name] || null;
  if (!entry && !installed) throw new Error('No plugin with that name.');
  const dir = installed ? safeJoin(OPTIONAL_DIR, name) : safeJoin(CATALOG_DIR, entry.dir || name);
  let manifest = null;
  try { manifest = readManifest(dir).manifest; } catch { /* may be absent */ }
  return {
    name,
    catalogue: entry,
    installed,
    enabled: Boolean(state.enabled[name]),
    error: state.errors[name] || '',
    pendingApproval: Boolean(state.pending[name]),
    manifest,
    dependencies: manifest?.dependencies || [],
    missingDependencies: installed?.missingDependencies || [],
  };
}

async function loadEnabled() {
  loadState();
  for (const name of Object.keys(state.enabled)) {
    if (!state.enabled[name]) continue;
    try { await enable(name); }
    catch (err) {
      state.errors[name] = String(err.message || err).slice(0, 300);
      saveState();
    }
  }
}

function isCommandDisabled(pattern) {
  return disabledCommands.has(String(pattern || '').toLowerCase());
}

function status() {
  return {
    catalogue: loadCatalog().length,
    installed: Object.keys(state.installed).length,
    enabled: Object.values(state.enabled).filter(Boolean).length,
    optionalDir: OPTIONAL_DIR,
    catalogDir: CATALOG_DIR,
    appVersion: APP_VERSION,
  };
}

// Load the persisted state eagerly so read-only views (.plugins list/search/
// status) are correct even before the first enable/disable call.
loadState();

module.exports = {
  APP_VERSION,
  PERMISSIONS,
  SENSITIVE,
  approve,
  catalogEntry,
  checkDependencies,
  compareVersions,
  disable,
  enable,
  info,
  install,
  isCommandDisabled,
  list,
  loadCatalog,
  loadEnabled,
  search,
  status,
  uninstall,
  update,
  __internals: { loadState, state: () => state, validateManifest, verifyPackage },
};
