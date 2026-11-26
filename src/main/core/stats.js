'use strict';
/**
 * Per-app usage stats for the launcher dashboard (section 4.3):
 * last opened, launch count, and how much disk the app's profile is using.
 */
const fs = require('fs');
const path = require('path');
const { paths } = require('./paths');

function readStats(id) {
  try {
    const json = JSON.parse(fs.readFileSync(paths.appStats(id), 'utf8'));
    return { launches: 0, lastOpenedAt: null, totalMs: 0, ...json };
  } catch {
    return { launches: 0, lastOpenedAt: null, totalMs: 0 };
  }
}

function writeStats(id, stats) {
  try {
    fs.mkdirSync(paths.appDir(id), { recursive: true });
    fs.writeFileSync(paths.appStats(id), `${JSON.stringify(stats, null, 2)}\n`, 'utf8');
  } catch (err) {
    console.error(`[stats] could not write stats for ${id}: ${err.message}`);
  }
}

function recordLaunch(id) {
  const stats = readStats(id);
  stats.launches += 1;
  stats.lastOpenedAt = Date.now();
  writeStats(id, stats);
  return stats;
}

/** Add a completed session's duration, so the dashboard can show time-in-app. */
function recordSession(id, startedAt) {
  if (!startedAt) return null;
  const stats = readStats(id);
  stats.totalMs += Math.max(0, Date.now() - startedAt);
  writeStats(id, stats);
  return stats;
}

/**
 * Recursive directory size in bytes. Walks iteratively so a deep profile tree
 * cannot blow the stack, and skips anything it is not allowed to read.
 */
function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          /* vanished mid-walk */
        }
      }
    }
  }
  return total;
}

/** Disk used by one app, split into the parts a user might want to clear. */
function diskUsage(id) {
  const profile = dirSize(paths.appProfile(id));
  const cache = dirSize(paths.appCache(id));
  const icons = dirSize(paths.appIcons(id));
  return { profile, cache, icons, total: profile + cache + icons };
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** exp;
  return `${value >= 10 || exp === 0 ? Math.round(value) : value.toFixed(1)} ${units[exp]}`;
}

module.exports = { readStats, writeStats, recordLaunch, recordSession, diskUsage, dirSize, formatBytes };
