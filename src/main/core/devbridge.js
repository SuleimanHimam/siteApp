'use strict';
/**
 * Project Mode live reload (section 4.4).
 *
 * Watches the paths a manifest lists under `dev.watch` and reloads the running
 * site-app window when they change. Deliberately a plain fs.watch rather than a
 * dependency: dev servers already handle their own HMR, and this only needs to
 * catch the cases where they do not (static folders, template changes).
 */
const fs = require('fs');
const path = require('path');
const registry = require('./registry');
const log = require('./logger');

const DEBOUNCE_MS = 180;
/** Noise that would otherwise trigger a reload on every build. */
const IGNORED = [/node_modules/, /[\\/]\.git[\\/]/, /[\\/]\.cache[\\/]/, /~$/, /\.tmp$/, /\.swp$/, /\.log$/];

/** id -> {watchers, timer, paths} */
const watching = new Map();

function shouldIgnore(filename) {
  if (!filename) return false;
  return IGNORED.some((pattern) => pattern.test(filename));
}

/** Which directories to watch for an app. */
function resolveWatchPaths(record) {
  const dev = record.manifest.dev;
  const explicit = (dev && dev.watch) || [];
  if (explicit.length) {
    return explicit
      .map((p) => path.resolve(p))
      .filter((p) => {
        if (fs.existsSync(p)) return true;
        log.warn(`devbridge: watch path does not exist: ${p}`);
        return false;
      });
  }
  // A file:// app implies its own directory.
  if (record.manifest.start_url.startsWith('file:')) {
    try {
      const file = require('url').fileURLToPath(record.manifest.start_url);
      return [path.dirname(file)];
    } catch {
      return [];
    }
  }
  return [];
}

function start(id) {
  if (watching.has(id)) return status(id);
  const record = registry.get(id);
  if (!record) throw new Error(`No installed app with id ${id}.`);

  const targets = resolveWatchPaths(record);
  if (!targets.length) {
    return { watching: false, paths: [], reason: 'Nothing to watch. Add dev.watch to the manifest.' };
  }

  const entry = { watchers: [], timer: null, paths: targets };

  const trigger = (filename) => {
    if (shouldIgnore(filename)) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      const siteapp = require('./../windows/siteapp');
      const win = siteapp.getOpen(id);
      if (win) {
        log.info(`devbridge: reloading ${record.name} (${filename || 'change'})`);
        win.reload();
      }
    }, DEBOUNCE_MS);
  };

  for (const target of targets) {
    try {
      const watcher = fs.watch(target, { recursive: true }, (_eventType, filename) => trigger(filename));
      watcher.on('error', (err) => log.warn(`devbridge: watcher error on ${target}: ${err.message}`));
      entry.watchers.push(watcher);
    } catch (err) {
      log.warn(`devbridge: cannot watch ${target}: ${err.message}`);
    }
  }

  if (!entry.watchers.length) {
    return { watching: false, paths: targets, reason: 'The watcher could not start on those paths.' };
  }

  watching.set(id, entry);
  log.info(`devbridge: watching ${targets.length} path(s) for ${record.name}`);
  return status(id);
}

function stop(id) {
  const entry = watching.get(id);
  if (!entry) return status(id);
  clearTimeout(entry.timer);
  for (const watcher of entry.watchers) {
    try {
      watcher.close();
    } catch {
      /* already closed */
    }
  }
  watching.delete(id);
  log.info(`devbridge: stopped watching ${id}`);
  return status(id);
}

function toggle(id) {
  return watching.has(id) ? stop(id) : start(id);
}

function status(id) {
  const entry = watching.get(id);
  return { watching: Boolean(entry), paths: entry ? entry.paths : [] };
}

function stopAll() {
  for (const id of [...watching.keys()]) stop(id);
}

module.exports = { start, stop, toggle, status, stopAll, resolveWatchPaths };
