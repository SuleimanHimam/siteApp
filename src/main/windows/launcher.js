'use strict';
/**
 * The Program Launcher (section 4.3): one dashboard listing every installed
 * site-app, with search, category filters, usage stats, and per-app actions
 * (launch, edit, re-sync icon, uninstall).
 */
const path = require('path');
const { BrowserWindow, nativeImage } = require('electron');
const log = require('./../core/logger');

let window = null;

function open() {
  if (window && !window.isDestroyed()) {
    if (window.isMinimized()) window.restore();
    window.focus();
    return window;
  }

  window = new BrowserWindow({
    width: 1060,
    height: 740,
    minWidth: 640,
    minHeight: 480,
    title: 'SiteApp - Program Launcher',
    backgroundColor: '#f5f6fa',
    icon: appIcon(),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', '..', 'preload', 'launcher.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  window.loadFile(path.join(__dirname, '..', '..', 'renderer', 'launcher', 'index.html'));
  window.once('ready-to-show', () => window.show());
  window.on('closed', () => {
    window = null;
  });

  log.info('launcher: dashboard opened');
  return window;
}

/** Tell the dashboard to reload its list (after an install or uninstall). */
function refresh() {
  if (window && !window.isDestroyed()) window.webContents.send('launcher:refresh');
}

function appIcon() {
  try {
    const image = nativeImage.createFromPath(path.join(__dirname, '..', '..', '..', 'assets', 'icon.png'));
    return image.isEmpty() ? undefined : image;
  } catch {
    return undefined;
  }
}

const current = () => window;

module.exports = { open, refresh, current };
