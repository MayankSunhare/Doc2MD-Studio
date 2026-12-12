'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('api', {
  appInfo: () => ipcRenderer.invoke('app:info'),

  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),

  checkBackend: (force) => ipcRenderer.invoke('backend:check', !!force),

  selectFiles: () => ipcRenderer.invoke('dialog:selectFiles'),
  selectFolder: (recursive) => ipcRenderer.invoke('dialog:selectFolder', !!recursive),
  selectOutputFolder: () => ipcRenderer.invoke('dialog:selectOutput'),

  startConversion: (files, options) => ipcRenderer.invoke('convert:start', files, options),
  cancelConversion: () => ipcRenderer.invoke('convert:cancel'),
  onProgress: (cb) => subscribe('convert:progress', cb),
  onDone: (cb) => subscribe('convert:done', cb),
  onBackendLog: (cb) => subscribe('backend:log', cb),

  openPath: (p) => ipcRenderer.invoke('shell:openPath', p),
  showItemInFolder: (p) => ipcRenderer.invoke('shell:showItem', p),
  openFolderOf: (p) => ipcRenderer.invoke('shell:openFolderOf', p),
  readMarkdown: (p) => ipcRenderer.invoke('file:readMarkdown', p),

  getHistory: () => ipcRenderer.invoke('history:get'),
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  exportReport: (runId) => ipcRenderer.invoke('report:export', runId),
});
