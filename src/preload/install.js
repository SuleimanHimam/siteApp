'use strict';
/**
 * Preload for the "Install as App" / "App settings" dialog.
 *
 * The dialog's token is handed to it at construction time and travels with
 * every call, so one dialog can never settle another.
 */
const { contextBridge, ipcRenderer } = require('electron');

const tokenArg = process.argv.find((a) => a.startsWith('--install-token='));
const token = tokenArg ? tokenArg.slice('--install-token='.length) : null;

contextBridge.exposeInMainWorld('installer', {
  token,
  draft: () => ipcRenderer.invoke('install:draft', token),
  validate: (manifest) => ipcRenderer.invoke('install:validate', manifest),
  submit: (manifest, opts) => ipcRenderer.invoke('install:submit', token, manifest, opts),
  cancel: () => ipcRenderer.invoke('install:cancel', token),
  pickIcon: () => ipcRenderer.invoke('install:pick-icon'),
  previewIcon: (source) => ipcRenderer.invoke('install:preview-icon', source),
  pickFolder: () => ipcRenderer.invoke('install:pick-folder'),
  permissionLabels: () => ipcRenderer.invoke('install:permission-labels'),

  // Windows shell settings. Machine-wide, so the dialog states as much.
  linkArrow: () => ipcRenderer.invoke('shell:link-arrow'),
  setLinkArrow: (hidden) => ipcRenderer.invoke('shell:set-link-arrow', hidden),
  restartExplorer: () => ipcRenderer.invoke('shell:restart-explorer'),
});
