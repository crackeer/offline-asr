'use strict';
// 主进程：窗口 + 菜单 + app:// 协议 + 模型目录 + IPC（保存文本 / 复制 / 历史记录 / 麦克风权限）。
// 骨架阶段的取舍：没有托盘、没有设置页，只有一个窗口和一个 Worker；历史记录是 userData 下的一个 json。

const { app, BrowserWindow, session, Menu } = require('electron');
const path = require('node:path');

const { SCHEME, HOST, registerScheme, registerHandler, origin } = require('./protocol');
const models = require('./models');
const { setupIpc } = require('./ipc');

// 显示名统一在这里：窗口标题、菜单栏、安装包名都用「离线语音转文字」，appId 仍是 dev.tinyasr.desktop
const APP_NAME = '离线语音转文字';

// 必须在 ready 之前注册
registerScheme();

const roots = () => ({
  // 渲染进程的根是 src（页面地址 app://tinyasr/renderer/index.html），worker / wasm / models 各有自己的前缀
  rendererDir: path.join(__dirname, '..'),
  workerDir: path.join(__dirname, '..', 'worker'),
  // 打包后 wasm 在 resources/wasm（见 package.json 的 extraResources）；开发时在项目根的 resources/wasm
  wasmDir: app.isPackaged ? path.join(process.resourcesPath, 'wasm') : path.join(__dirname, '..', '..', 'resources', 'wasm'),
  modelDir: models.modelDir(),
});

/** @type {BrowserWindow|null} */
let win = null;

// 菜单项只发命令，具体做什么由渲染进程决定（润色状态机在 app.js 里）
function sendCommand(focused, cmd) {
  const target = focused || win;
  if (target && !target.isDestroyed()) target.webContents.send('menu:command', cmd);
}

// macOS 菜单栏左上角显示的是 app bundle 的名字（打包后 = productName）；这里只保证菜单结构对，
// 并且「编辑」菜单存在——否则编辑框里的 ⌘C / ⌘V 快捷键不生效。
function setupMenu() {
  if (process.platform !== 'darwin') return; // Windows / Linux 用 Electron 默认菜单
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: APP_NAME,
        submenu: [
          { role: 'about', label: `关于${APP_NAME}` },
          { type: 'separator' },
          {
            label: '设置…',
            accelerator: 'CmdOrCtrl+,',
            click: (_item, focused) => sendCommand(focused, 'settings'),
          },
          { type: 'separator' },
          { role: 'hide', label: `隐藏${APP_NAME}` },
          { role: 'hideOthers', label: '隐藏其他' },
          { role: 'unhide', label: '全部显示' },
          { type: 'separator' },
          { role: 'quit', label: `退出${APP_NAME}` },
        ],
      },
      {
        label: '编辑',
        submenu: [
          { role: 'undo', label: '撤销' },
          { role: 'redo', label: '重做' },
          { type: 'separator' },
          { role: 'cut', label: '剪切' },
          { role: 'copy', label: '复制' },
          { role: 'paste', label: '粘贴' },
          { role: 'selectAll', label: '全选' },
          { type: 'separator' },
          {
            // 键盘党不必去工具栏找按钮
            label: '润色当前文本',
            accelerator: 'CmdOrCtrl+Shift+P',
            click: (_item, focused) => sendCommand(focused, 'polish'),
          },
        ],
      },
      {
        label: '窗口',
        submenu: [
          { role: 'minimize', label: '最小化' },
          { role: 'zoom', label: '缩放' },
          { role: 'close', label: '关闭窗口' },
        ],
      },
    ])
  );
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 820,
    minHeight: 520,
    title: APP_NAME,
    backgroundColor: '#11161d',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  // 页面只允许待在 app://tinyasr 里
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(origin + '/')) event.preventDefault();
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  win.loadURL(`${origin}/renderer/index.html`);

  if (process.env.TINYASR_DEVTOOLS === '1') win.webContents.openDevTools({ mode: 'detach' });
}

// 只给自己页面放麦克风权限（骨架版：不做按来源的细粒度授权 UI）
function setupPermissions() {
  const ses = session.defaultSession;
  const ours = (url) => typeof url === 'string' && url.startsWith(`${SCHEME}://${HOST}/`);
  ses.setPermissionRequestHandler((webContents, permission, callback) => {
    callback(permission === 'media' && ours(webContents.getURL()));
  });
  ses.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    return permission === 'media' && requestingOrigin.startsWith(`${SCHEME}://${HOST}`);
  });
}

app.whenReady().then(async () => {
  const r = roots();
  await models.ensureDir();
  registerHandler(r);
  setupPermissions();
  setupIpc();
  setupMenu();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
