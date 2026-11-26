'use strict';
/**
 * Filesystem layout for SiteApp.
 *
 * Deliberately dependency-free and Electron-free so the CLI (cli/siteapp.js)
 * can resolve the exact same locations without booting the app.
 *
 * Per docs section 6:
 *   Windows  %APPDATA%/SiteApp
 *   macOS    ~/Library/Application Support/SiteApp
 *   Linux    ~/.local/share/siteapp
 */
const os = require('os');
const path = require('path');
const fs = require('fs');

function rootDir() {
  if (process.env.SITEAPP_HOME) return path.resolve(process.env.SITEAPP_HOME);
  const home = os.homedir();
  switch (process.platform) {
    case 'win32':
      return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'SiteApp');
    case 'darwin':
      return path.join(home, 'Library', 'Application Support', 'SiteApp');
    default:
      return path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'siteapp');
  }
}

const ROOT = rootDir();

const paths = {
  root: ROOT,
  // Registry of every installed site-app.
  registry: path.join(ROOT, 'registry.json'),
  // Browser-mode state (history, bookmarks, prefs) — separate from site-apps.
  browserState: path.join(ROOT, 'browser.json'),
  // One directory per installed site-app.
  apps: path.join(ROOT, 'apps'),
  logs: path.join(ROOT, 'logs'),

  appDir: (id) => path.join(ROOT, 'apps', id),
  /** Manifest as installed (the source of truth for that app). */
  appManifest: (id) => path.join(ROOT, 'apps', id, 'siteapp.config.json'),
  /** Chromium partition data (cookies, localStorage, IndexedDB, cache). */
  appProfile: (id) => path.join(ROOT, 'apps', id, 'profile'),
  /** Icons rendered to every size/format the OS needs. */
  appIcons: (id) => path.join(ROOT, 'apps', id, 'icons'),
  /** Offline response cache, when the app opts into a caching strategy. */
  appCache: (id) => path.join(ROOT, 'apps', id, 'offline-cache'),
  /** Per-app runtime stats (launch count, last opened). */
  appStats: (id) => path.join(ROOT, 'apps', id, 'stats.json'),
};

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Create the directory skeleton for a single app. */
function ensureAppDirs(id) {
  ensureDir(paths.appDir(id));
  ensureDir(paths.appProfile(id));
  ensureDir(paths.appIcons(id));
  return paths.appDir(id);
}

function ensureRoot() {
  ensureDir(ROOT);
  ensureDir(paths.apps);
  return ROOT;
}

module.exports = { paths, ensureDir, ensureAppDirs, ensureRoot, rootDir };
