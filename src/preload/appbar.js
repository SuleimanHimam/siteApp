'use strict';
/**
 * Preload for the site-app window's slim app bar. The bar only ever asks the
 * main process to perform one of a fixed set of navigation actions - it can
 * never hand it an arbitrary channel or URL.
 */
const { contextBridge, ipcRenderer } = require('electron');

const ACTIONS = ['back', 'forward', 'reload', 'stop', 'home', 'open-external', 'devtools'];

contextBridge.exposeInMainWorld('appbar', {
  nav(action) {
    if (!ACTIONS.includes(action)) throw new Error(`unsupported action: ${action}`);
    ipcRenderer.send('appbar:nav', action);
  },
  onState(callback) {
    const handler = (_event, state) => callback(state);
    ipcRenderer.on('appbar:state', handler);
    return () => ipcRenderer.removeListener('appbar:state', handler);
  },
});
