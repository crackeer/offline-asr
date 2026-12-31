'use strict';
// preload：只暴露最小 API 给渲染进程（contextIsolation 开着，渲染进程拿不到 Node）

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tinyasr', {
  info: () => ipcRenderer.invoke('app:info'),
  getModelsInfo: () => ipcRenderer.invoke('models:info'),
  openModelDir: () => ipcRenderer.invoke('models:open-dir'),
  ensureMic: () => ipcRenderer.invoke('app:ensure-mic'),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
  historyList: () => ipcRenderer.invoke('history:list'),
  historyAdd: (item) => ipcRenderer.invoke('history:add', item),
  historyUpdate: (id, text) => ipcRenderer.invoke('history:update', id, text),
  historyRemove: (id) => ipcRenderer.invoke('history:remove', id),
  historyFile: () => ipcRenderer.invoke('history:file'),
});
