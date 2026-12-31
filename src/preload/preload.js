'use strict';
// preload：只暴露最小 API 给渲染进程（contextIsolation 开着，渲染进程拿不到 Node）。
// 注意：这里**没有任何方法会返回明文 API Key**——setKey 只收不进，getSettings 只给 hasKey / masked。

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tinyasr', {
  info: () => ipcRenderer.invoke('app:info'),
  getModelsInfo: () => ipcRenderer.invoke('models:info'),
  openModelDir: () => ipcRenderer.invoke('models:open-dir'),
  ensureMic: () => ipcRenderer.invoke('app:ensure-mic'),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
  historyList: () => ipcRenderer.invoke('history:list'),
  historyAdd: (item) => ipcRenderer.invoke('history:add', item),
  historyUpdate: (id, text, meta) => ipcRenderer.invoke('history:update', id, text, meta),
  historyRemove: (id) => ipcRenderer.invoke('history:remove', id),
  historyFile: () => ipcRenderer.invoke('history:file'),

  // 润色（联网，默认关闭：没配 Key 时只会引导去设置）
  polishStyles: () => ipcRenderer.invoke('polish:styles'),
  polishRun: (input) => ipcRenderer.invoke('polish:run', input),
  polishCancel: () => ipcRenderer.invoke('polish:cancel'),

  // 设置 / 用量
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),
  setKey: (key) => ipcRenderer.invoke('settings:set-key', key),
  clearKey: () => ipcRenderer.invoke('settings:clear-key'),
  testConnection: () => ipcRenderer.invoke('settings:test'),
  getUsage: () => ipcRenderer.invoke('usage:get'),
  resetUsage: () => ipcRenderer.invoke('usage:reset'),

  // 菜单栏命令（润色当前文本 / 设置…）
  onMenu: (cb) => {
    if (typeof cb !== 'function') return;
    ipcRenderer.on('menu:command', (_e, cmd) => cb(String(cmd || '')));
  },
});
