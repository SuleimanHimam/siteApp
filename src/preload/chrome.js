'use strict';
/**
 * Preload for browser-mode chrome (tab strip + toolbar).
 *
 * The renderer gets a small, fixed API rather than raw ipcRenderer, so the
 * chrome page can never reach a channel it was not meant to use.
 */
const { contextBridge, ipcRenderer } = require('electron');

const COMMANDS = [
  'navigate',
  'back',
  'forward',
  'reload',
  'stop',
  'home',
  'new-tab',
  'close-tab',
  'activate-tab',
  'devtools',
  'bookmark',
  'new-window',
];

contextBridge.exposeInMainWorld('browser', {
  command(type, payload) {
    if (!COMMANDS.includes(type)) throw new Error(`unsupported command: ${type}`);
    ipcRenderer.send('browser:command', { type, payload });
  },
  onState(callback) {
    const handler = (_event, state) => callback(state);
    ipcRenderer.on('browser:state', handler);
    return () => ipcRenderer.removeListener('browser:state', handler);
  },
  /** Ctrl+L pressed while the page had focus - put the caret in the omnibox. */
  onFocusAddress(callback) {
    const handler = () => callback();
    ipcRenderer.on('browser:focus-address', handler);
    return () => ipcRenderer.removeListener('browser:focus-address', handler);
  },
  /** Open the "Install as App" dialog for the active tab (section 4.2). */
  installActiveTab: () => ipcRenderer.invoke('browser:install-active-tab'),
  openLauncher: () => ipcRenderer.invoke('launcher:open'),
  history: (query) => ipcRenderer.invoke('browser:history', query),
  bookmarks: () => ipcRenderer.invoke('browser:bookmarks'),
  clearHistory: () => ipcRenderer.invoke('browser:clear-history'),
});
