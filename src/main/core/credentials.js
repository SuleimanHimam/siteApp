'use strict';
/**
 * Saved passwords, one store per installed app.
 *
 * A site-app has no browser around it, so there is no browser password manager
 * to fall back on: signing in every single time is the whole complaint. This is
 * the smallest thing that fixes it honestly.
 *
 * What it will not do:
 *   - store anything in the clear. The password is encrypted with the OS key
 *     store through Electron's safeStorage (DPAPI on Windows, Keychain on
 *     macOS, libsecret on Linux). If that is unavailable, saving is refused
 *     rather than downgraded - a plaintext password file is worse than no
 *     feature.
 *   - let the page ask for a password. Nothing here is reachable from a site;
 *     the runtime decides to fill a form, the page never requests it. See
 *     src/main/windows/siteapp.js.
 *   - cross an origin. An entry is keyed by scheme://host:port and only ever
 *     offered back to that exact origin, so a compromised sub-page on another
 *     host cannot be filled with the login for this one.
 *
 * The file lives inside the app's own directory, so uninstalling the app takes
 * its passwords with it.
 */
const fs = require('fs');
const path = require('path');
const { safeStorage } = require('electron');
const { paths, ensureDir } = require('./paths');
const log = require('./logger');

const VERSION = 1;

/** Is the OS key store available to encrypt with? */
function available() {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

/**
 * The origin of a URL: scheme, host and port, and nothing else.
 * Paths, queries and fragments are deliberately dropped - a login is for a
 * site, not for one page of it.
 */
function originOf(url) {
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function file(id) {
  return path.join(paths.appDir(id), 'credentials.json');
}

function read(id) {
  try {
    const raw = fs.readFileSync(file(id), 'utf8');
    const data = JSON.parse(raw);
    return {
      version: data.version || VERSION,
      entries: Array.isArray(data.entries) ? data.entries : [],
      never: Array.isArray(data.never) ? data.never : [],
    };
  } catch {
    return { version: VERSION, entries: [], never: [] };
  }
}

function write(id, data) {
  ensureDir(paths.appDir(id));
  const target = file(id);
  const temp = `${target}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ ...data, version: VERSION }, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(temp, target);
}

/**
 * Remember a password.
 *
 * @param {string} id    the app it belongs to
 * @param {object} entry {url, username, password, autoSubmit}
 *   autoSubmit means "sign in without waiting to be asked" - set when someone
 *   fills the login in themselves, from the install dialog or the launcher,
 *   rather than when a password is merely observed being typed.
 * @returns {boolean} false when the OS could not encrypt it, in which case
 *   nothing at all was written.
 */
function save(id, { url, username, password, autoSubmit = false }) {
  const origin = originOf(url);
  if (!origin || typeof password !== 'string' || password === '') return false;
  if (!available()) {
    log.warn('credentials: the OS key store is unavailable, so nothing was saved');
    return false;
  }
  let secret;
  try {
    secret = safeStorage.encryptString(password).toString('base64');
  } catch (err) {
    log.warn(`credentials: could not encrypt: ${err.message}`);
    return false;
  }

  const data = read(id);
  const name = typeof username === 'string' ? username : '';
  // One entry per origin and username: signing in as somebody else adds an
  // account rather than overwriting the first one.
  const index = data.entries.findIndex((e) => e.origin === origin && e.username === name);
  const entry = { origin, username: name, secret, autoSubmit: Boolean(autoSubmit), updatedAt: Date.now() };
  if (index === -1) data.entries.push(entry);
  else data.entries[index] = { ...data.entries[index], ...entry };
  data.never = data.never.filter((o) => o !== origin);
  write(id, data);
  log.info(`credentials: saved a password for ${origin}`);
  return true;
}

/**
 * The password to offer this page, if there is one.
 * @returns {{username: string, password: string}|null}
 */
function find(id, url) {
  const origin = originOf(url);
  if (!origin) return null;
  const data = read(id);
  // Newest first: the account most recently used is the one to offer.
  const entry = data.entries
    .filter((e) => e.origin === origin)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
  if (!entry) return null;
  try {
    const password = safeStorage.decryptString(Buffer.from(entry.secret, 'base64'));
    return { username: entry.username || '', password, autoSubmit: Boolean(entry.autoSubmit) };
  } catch (err) {
    // A key store that has moved on - a restored profile, another machine.
    log.warn(`credentials: a saved password for ${origin} can no longer be read: ${err.message}`);
    return null;
  }
}

/**
 * Change the username, or whether it signs in by itself, without touching the
 * password. Editing an app should not mean typing the password again.
 *
 * @returns {boolean} whether there was an entry to change.
 */
function update(id, { url, username, autoSubmit }) {
  const origin = originOf(url);
  if (!origin) return false;
  const data = read(id);
  const entry = data.entries
    .filter((e) => e.origin === origin)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
  if (!entry) return false;
  if (typeof username === 'string') entry.username = username;
  if (autoSubmit !== undefined) entry.autoSubmit = Boolean(autoSubmit);
  entry.updatedAt = Date.now();
  write(id, data);
  return true;
}

/** Every origin with a saved password, for the launcher to show and clear. */
function list(id) {
  const data = read(id);
  return data.entries.map((e) => ({
    origin: e.origin,
    username: e.username || '',
    autoSubmit: Boolean(e.autoSubmit),
    updatedAt: e.updatedAt || 0,
  }));
}

/** "Never for this site" - remembered, so the offer stops coming back. */
function never(id, url) {
  const origin = originOf(url);
  if (!origin) return false;
  const data = read(id);
  if (!data.never.includes(origin)) data.never.push(origin);
  data.entries = data.entries.filter((e) => e.origin !== origin);
  write(id, data);
  return true;
}

function isNever(id, url) {
  const origin = originOf(url);
  if (!origin) return false;
  return read(id).never.includes(origin);
}

/** Forget one origin, or everything this app has saved. */
function forget(id, url) {
  const data = read(id);
  if (url === undefined) {
    write(id, { entries: [], never: data.never });
    return true;
  }
  const origin = originOf(url);
  if (!origin) return false;
  data.entries = data.entries.filter((e) => e.origin !== origin);
  write(id, data);
  return true;
}

module.exports = { save, update, find, list, forget, never, isNever, available, originOf };
