'use strict';
/**
 * Deferred deletions.
 *
 * Section 8 requires that uninstalling removes an app's storage completely.
 * On Windows, Chromium keeps a handle on parts of a profile (the DIPS
 * database, LevelDB write-ahead logs) for as long as its session object exists
 * - which is until the process exits. So a delete issued moments after closing
 * the window can fail with EBUSY through no fault of ours.
 *
 * Anything that cannot be deleted now is recorded here and swept on the next
 * start, before any session has had a chance to touch it.
 */
const fs = require('fs');
const path = require('path');
const { paths, ensureRoot } = require('./paths');
const log = require('./logger');

const FILE = () => path.join(paths.root, 'pending-deletions.json');

function read() {
  try {
    const json = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
    return Array.isArray(json) ? json : [];
  } catch {
    return [];
  }
}

function write(entries) {
  try {
    ensureRoot();
    if (!entries.length) {
      fs.rmSync(FILE(), { force: true });
      return;
    }
    fs.writeFileSync(FILE(), `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
  } catch (err) {
    log.warn(`pending: could not record deletions: ${err.message}`);
  }
}

/**
 * Try hard to delete a directory, backing off between attempts.
 * @returns {Promise<boolean>} true if it is gone
 */
async function removeWithRetry(target, { attempts = [0, 120, 300, 700] } = {}) {
  for (const delay of attempts) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      fs.rmSync(target, { recursive: true, force: true });
      if (!fs.existsSync(target)) return true;
    } catch {
      /* locked - try again after the next backoff */
    }
  }
  return !fs.existsSync(target);
}

/** Record a path to be deleted on the next start. */
function schedule(target, reason = '') {
  const entries = read();
  if (entries.some((e) => e.path === target)) return;
  entries.push({ path: target, reason, scheduledAt: Date.now() });
  write(entries);
  log.info(`pending: ${target} will be removed on next start`);
}

/**
 * Delete everything recorded earlier. Safe to call at any time; entries that
 * are still locked stay on the list for the run after this one.
 * @returns {{removed: string[], remaining: string[]}}
 */
function sweep() {
  const entries = read();
  if (!entries.length) return { removed: [], remaining: [] };

  const removed = [];
  const remaining = [];
  for (const entry of entries) {
    try {
      fs.rmSync(entry.path, { recursive: true, force: true });
      if (fs.existsSync(entry.path)) remaining.push(entry);
      else removed.push(entry.path);
    } catch (err) {
      log.warn(`pending: still cannot remove ${entry.path}: ${err.message}`);
      remaining.push(entry);
    }
  }
  write(remaining);
  if (removed.length) log.info(`pending: swept ${removed.length} leftover director(ies)`);
  return { removed, remaining: remaining.map((e) => e.path) };
}

const list = () => read().map((e) => e.path);

module.exports = { schedule, sweep, removeWithRetry, list };
