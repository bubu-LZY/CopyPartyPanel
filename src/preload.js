'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  state: () => ipcRenderer.invoke('state'),
  saveConfig: (cfg) => ipcRenderer.invoke('save-config', cfg),
  start: () => ipcRenderer.invoke('start'),
  stop: () => ipcRenderer.invoke('stop'),
  setAutostart: (on) => ipcRenderer.invoke('set-autostart', on),
  mountAction: (action, payload) => ipcRenderer.invoke('mount-action', action, payload),
  installWinFsp: () => ipcRenderer.invoke('install-winfsp'),
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  qr: (text) => ipcRenderer.invoke('qr', text),
  copy: (text) => ipcRenderer.invoke('copy', text),
  openUrl: (url) => ipcRenderer.invoke('open-url', url),
  openDataDir: () => ipcRenderer.invoke('open-data-dir'),
  reveal: (p) => ipcRenderer.invoke('reveal', p),
  openShareWindow: (url) => ipcRenderer.invoke('open-share-window', url),
  onState: (cb) => ipcRenderer.on('state', (_e, s) => cb(s)),
});
