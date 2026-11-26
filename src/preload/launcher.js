'use strict';
/** Preload for the Program Launcher dashboard. */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('launcher', {
  list: () => ipcRenderer.invoke('launcher:list'),
  categories: () => ipcRenderer.invoke('launcher:categories'),
  usage: (id) => ipcRenderer.invoke('launcher:usage', id),
  meta: () => ipcRenderer.invoke('launcher:meta'),

  launch: (id) => ipcRenderer.invoke('launcher:launch', id),
  edit: (id) => ipcRenderer.invoke('launcher:edit', id),
  uninstall: (id) => ipcRenderer.invoke('launcher:uninstall', id),
  resyncIcon: (id) => ipcRenderer.invoke('launcher:resync-icon', id),
  clearCache: (id) => ipcRenderer.invoke('launcher:clear-cache', id),
  passwords: (id) => ipcRenderer.invoke('launcher:passwords', id),
  forgetPasswords: (id) => ipcRenderer.invoke('launcher:forgetPasswords', id),
  reveal: (id) => ipcRenderer.invoke('launcher:reveal', id),
  exportManifest: (id) => ipcRenderer.invoke('launcher:export-manifest', id),
  toggleWatch: (id) => ipcRenderer.invoke('launcher:toggle-watch', id),
  watchStatus: (id) => ipcRenderer.invoke('launcher:watch-status', id),

  newApp: (url) => ipcRenderer.invoke('launcher:new-app', url),
  importManifest: () => ipcRenderer.invoke('launcher:import-manifest'),
  openBrowser: (url) => ipcRenderer.invoke('launcher:open-browser', url),

  onRefresh(callback) {
    const handler = () => callback();
    ipcRenderer.on('launcher:refresh', handler);
    return () => ipcRenderer.removeListener('launcher:refresh', handler);
  },
});
