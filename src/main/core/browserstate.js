'use strict';
/**
 * Browser-mode state: history and bookmarks (section 4.1).
 *
 * Kept separate from the site-app registry - browsing history has nothing to
 * do with installed apps, and site-apps never write here.
 */
const fs = require('fs');
const { paths, ensureRoot } = require('./paths');
const log = require('./logger');

const MAX_HISTORY = 3000;
const EMPTY = { history: [], bookmarks: [], homepage: null };

let state = null;
let saveTimer = null;

function load() {
  if (state) return state;
  try {
    const json = JSON.parse(fs.readFileSync(paths.browserState, 'utf8'));
    state = {
      history: Array.isArray(json.history) ? json.history : [],
      bookmarks: Array.isArray(json.bookmarks) ? json.bookmarks : [],
      homepage: typeof json.homepage === 'string' ? json.homepage : null,
    };
  } catch {
    state = JSON.parse(JSON.stringify(EMPTY));
  }
  return state;
}

function flush() {
  saveTimer = null;
  try {
    ensureRoot();
    const tmp = `${paths.browserState}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(load(), null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, paths.browserState);
  } catch (err) {
    log.warn(`browserstate: could not save: ${err.message}`);
  }
}

/** History changes constantly, so batch writes instead of hitting disk per page. */
function save({ immediate = false } = {}) {
  if (immediate) {
    if (saveTimer) clearTimeout(saveTimer);
    return flush();
  }
  if (!saveTimer) saveTimer = setTimeout(flush, 1500);
}

function recordVisit(url, title) {
  if (!url || !/^https?:/i.test(url)) return;
  const data = load();
  const last = data.history[0];
  // Collapse reloads and in-page navigations of the same URL.
  if (last && last.url === url) {
    last.at = Date.now();
    if (title) last.title = title;
  } else {
    data.history.unshift({ url, title: title || url, at: Date.now() });
    if (data.history.length > MAX_HISTORY) data.history.length = MAX_HISTORY;
  }
  save();
}

/** Most recent entries, optionally filtered by a query. */
function history(query = '', limit = 100) {
  const data = load();
  const needle = query.trim().toLowerCase();
  const rows = needle
    ? data.history.filter(
        (h) => h.url.toLowerCase().includes(needle) || (h.title || '').toLowerCase().includes(needle),
      )
    : data.history;
  return rows.slice(0, limit);
}

function clearHistory() {
  load().history = [];
  save({ immediate: true });
}

function bookmarks() {
  return [...load().bookmarks];
}

function isBookmarked(url) {
  return load().bookmarks.some((b) => b.url === url);
}

/** Add or remove a bookmark for `url`. Returns the new state. */
function toggleBookmark(url, title) {
  if (!url || !/^https?:/i.test(url)) return false;
  const data = load();
  const index = data.bookmarks.findIndex((b) => b.url === url);
  if (index >= 0) {
    data.bookmarks.splice(index, 1);
    save({ immediate: true });
    return false;
  }
  data.bookmarks.unshift({ url, title: title || url, at: Date.now() });
  save({ immediate: true });
  return true;
}

module.exports = {
  load,
  save,
  recordVisit,
  history,
  clearHistory,
  bookmarks,
  isBookmarked,
  toggleBookmark,
  MAX_HISTORY,
};
