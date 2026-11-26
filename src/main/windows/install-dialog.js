'use strict';
/**
 * The "Install as App" / "Edit app" dialog (section 4.2).
 *
 * A modal child window that collects name, icon, window size, permissions,
 * offline strategy and category, then hands the result to the installer.
 * Opened either from browser mode (with a draft discovered from the page) or
 * from the launcher (with an installed app's current settings).
 */
const path = require('path');
const { BrowserWindow } = require('electron');
const log = require('./../core/logger');

/** token -> {window, draft, resolve} for in-flight dialogs. */
const sessions = new Map();
let nextToken = 1;

/**
 * @param {object} draft prefilled manifest-ish values
 * @param {object} opts  {parent, mode: 'install'|'edit', iconSuggestions}
 * @returns {Promise<object|null>} the installed record, or null if cancelled
 */
function open(draft, opts = {}) {
  const token = String(nextToken++);

  const window = new BrowserWindow({
    width: 620,
    height: 720,
    minWidth: 520,
    minHeight: 520,
    parent: opts.parent && !opts.parent.isDestroyed() ? opts.parent : undefined,
    modal: Boolean(opts.parent),
    title: opts.mode === 'edit' ? 'App settings' : 'Install as App',
    backgroundColor: '#f5f6fa',
    show: false,
    minimizable: false,
    maximizable: false,
    webPreferences: {
      preload: path.join(__dirname, '..', '..', 'preload', 'install.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      additionalArguments: [`--install-token=${token}`],
    },
  });

  window.setMenuBarVisibility(false);
  window.loadFile(path.join(__dirname, '..', '..', 'renderer', 'install', 'index.html'));
  window.once('ready-to-show', () => window.show());

  return new Promise((resolve) => {
    const session = {
      window,
      token,
      draft: { ...draft, mode: opts.mode || 'install', iconSuggestions: opts.iconSuggestions || [] },
      resolve,
      settled: false,
    };
    sessions.set(token, session);

    window.on('closed', () => {
      sessions.delete(token);
      if (!session.settled) {
        session.settled = true;
        log.info('install-dialog: cancelled');
        resolve(null);
      }
    });
  });
}

function get(token) {
  return sessions.get(token) || null;
}

/** Settle a dialog with a result and close it. */
function settle(token, result) {
  const session = sessions.get(token);
  if (!session || session.settled) return;
  session.settled = true;
  session.resolve(result);
  if (!session.window.isDestroyed()) session.window.close();
}

module.exports = { open, get, settle };
