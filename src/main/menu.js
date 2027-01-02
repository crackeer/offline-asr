'use strict';
// 应用菜单模板：main.js 用它装菜单，tools/smoke-electron.js 也直接 require 它来断言结构。
// 只有 macOS 会装（其它平台用 Electron 默认菜单）；「编辑」菜单必须在，否则编辑框里的 ⌘C / ⌘V 不生效。

/**
 * @param {{ appName: string }} opts
 */
function buildTemplate({ appName }) {
  return [
    {
      label: appName,
      submenu: [
        { role: 'about', label: `关于${appName}` },
        { type: 'separator' },
        { role: 'hide', label: `隐藏${appName}` },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: `退出${appName}` },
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
  ];
}

module.exports = { buildTemplate };
