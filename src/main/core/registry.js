'use strict';
/**
 * The registry of installed site-apps.
 *
 * One JSON document on disk (registry.json) holding a record per installed app.
 * Writes are atomic (temp file + rename) so a crash mid-install cannot leave a
 * half-written registry behind. Electron-free so the CLI shares it.
 */
const fs = require('fs');
const path = require('path');
const { paths, ensureRoot } = require('./paths');

const SCHEMA_VERSION = 2;
const EMPTY = { version: SCHEMA_VERSION, apps: {} };

let cache = null;

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function readRaw() {
  try {
    const text = fs.readFileSync(paths.registry, 'utf8');
    const json = JSON.parse(text);
    if (!json || typeof json !== 'object' || typeof json.apps !== 'object' || json.apps === null) {
      return clone(EMPTY);
    }
    // A registry with no version predates versioning: treat it as the oldest
    // so core/migrate.js still gets a chance at it.
    return { version: Number(json.version) || 1, apps: json.apps };
  } catch (err) {
    if (err.code !== 'ENOENT') {
      // A corrupt registry should not brick the app: move it aside and start clean.
      try {
        const backup = `${paths.registry}.corrupt-${Date.now()}`;
        fs.renameSync(paths.registry, backup);
        console.error(`[registry] unreadable (${err.message}); moved to ${backup}`);
      } catch {
        /* nothing more we can do */
      }
    }
    return clone(EMPTY);
  }
}

function load({ fresh = false } = {}) {
  if (!cache || fresh) cache = readRaw();
  return cache;
}

function persist(data) {
  ensureRoot();
  const tmp = `${paths.registry}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, paths.registry);
  cache = data;
}

/** Every installed app, newest install first. */
function list() {
  const data = load();
  return Object.values(data.apps)
    .map(clone)
    .sort((a, b) => (b.installedAt || 0) - (a.installedAt || 0));
}

function get(id) {
  const data = load();
  return data.apps[id] ? clone(data.apps[id]) : null;
}

function has(id) {
  return Boolean(load().apps[id]);
}

/** Look up an app by its slug, or by id if the slug misses. */
function find(idOrSlug) {
  if (!idOrSlug) return null;
  const direct = get(idOrSlug);
  if (direct) return direct;
  const needle = String(idOrSlug).toLowerCase();
  return list().find((app) => app.slug === needle || app.name.toLowerCase() === needle) || null;
}

/**
 * Insert or replace a record.
 * @param {object} record must carry at least {id, manifest}
 */
function put(record) {
  if (!record || !record.id) throw new Error('registry.put requires a record with an id');
  const data = load({ fresh: true });
  const existing = data.apps[record.id];
  data.apps[record.id] = {
    ...existing,
    ...record,
    installedAt: existing?.installedAt || record.installedAt || Date.now(),
    updatedAt: Date.now(),
  };
  persist(data);
  return clone(data.apps[record.id]);
}

/** Stamp the schema version and flush whatever is currently in memory. */
function setVersion(version) {
  const data = load();
  data.version = version;
  persist(data);
  return data.version;
}

/** Shallow-merge a patch into an existing record. */
function update(id, patch) {
  const data = load({ fresh: true });
  if (!data.apps[id]) return null;
  data.apps[id] = { ...data.apps[id], ...patch, updatedAt: Date.now() };
  persist(data);
  return clone(data.apps[id]);
}

function remove(id) {
  const data = load({ fresh: true });
  if (!data.apps[id]) return false;
  delete data.apps[id];
  persist(data);
  return true;
}

/** The distinct categories in use, for the launcher filter chips. */
function categories() {
  const counts = new Map();
  for (const app of list()) {
    const key = app.manifest?.category || 'uncategorised';
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Drop the in-memory copy; the next read hits disk. Used by tests and the CLI. */
function invalidate() {
  cache = null;
}

module.exports = {
  list,
  get,
  has,
  find,
  put,
  setVersion,
  update,
  remove,
  categories,
  invalidate,
  load,
  SCHEMA_VERSION,
};
