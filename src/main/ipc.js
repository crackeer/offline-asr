'use strict';
// 主进程的 IPC：模型目录信息、打开模型目录、macOS 麦克风权限、复制到剪贴板、历史记录。
// 单独一个文件是为了让 tools/smoke-electron.js 能复用同一套 handler（它不经过 main.js）。

const { ipcMain, shell, systemPreferences, clipboard } = require('electron');

const models = require('./models');
const history = require('./history');

function setupIpc() {
  ipcMain.handle('models:info', async () => models.list());

  ipcMain.handle('models:open-dir', async () => {
    const dir = await models.ensureDir();
    const err = await shell.openPath(dir);
    return err || null;
  });

  // macOS 上点“开始录音”前显式申请一次麦克风权限（Windows / Linux 不需要）
  ipcMain.handle('app:ensure-mic', async () => {
    if (process.platform !== 'darwin') return { granted: true };
    try {
      const granted = await systemPreferences.askForMediaAccess('microphone');
      return { granted, status: systemPreferences.getMediaAccessStatus('microphone') };
    } catch (err) {
      return { granted: false, status: String(err && err.message) };
    }
  });

  ipcMain.handle('app:info', () => ({
    platform: process.platform,
    versions: { electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node },
    modelDir: models.modelDir(),
  }));

  // 复制走主进程：渲染进程在 sandbox + app:// 下用 navigator.clipboard 不保证可用，
  // 而 Electron 的 clipboard 模块在任何环境都写得到系统剪贴板。
  ipcMain.handle('clipboard:write', (_e, text) => {
    const s = typeof text === 'string' ? text : '';
    clipboard.writeText(s);
    return { ok: true, length: s.length };
  });

  ipcMain.handle('history:list', () => history.list());
  ipcMain.handle('history:add', (_e, input) => history.add(input || {}));
  ipcMain.handle('history:update', (_e, id, text) => history.update(String(id || ''), typeof text === 'string' ? text : ''));
  ipcMain.handle('history:remove', (_e, id) => history.remove(String(id || '')));
  ipcMain.handle('history:file', () => history.file());
}

module.exports = { setupIpc };
