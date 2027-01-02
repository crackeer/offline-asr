'use strict';
// Electron 冒烟测试（不是应用入口）：把真正的窗口开起来，检查
//   1) app:// 响应头里有没有 COOP/COEP，页面是不是 crossOriginIsolated
//   2) 窗口标题是「离线语音转文字」
//   3) 页面能加载、Worker 能初始化 wasm、模型能按需加载
//   4) 语言选项只有 简体 / 繁体 / English，默认简体中文
//   5) 把 wav 按 40ms 一包灌给 Worker，停止录音后：文本可编辑、复制进剪贴板、历史记录落盘
//   6) 改字后历史记录同步、历史记录能再复制和删除
//   6) AI 修改相关的东西全都不在：页面上没有按钮 / 弹窗 / 设置页 / 撤销润色，菜单栏没有「AI 修改」和 ⌘⇧P
//   7) 会话轮换、缺模型提示
// 用法：
//   npx electron tools/smoke-electron.js [音频文件]
//   TINYASR_EXPECT_MISSING=1 TINYASR_MODEL_DIR=/tmp/empty-models npx electron tools/smoke-electron.js   # 缺模型模式
// 截图输出到 /tmp/tinyasr-smoke-*.png
// 历史记录写到临时 userData 目录，不会污染你本机真实的历史记录。

const { app, BrowserWindow, session, clipboard, Menu } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { registerScheme, registerHandler, origin } = require('../src/main/protocol');
const models = require('../src/main/models');
const { setupIpc } = require('../src/main/ipc');
const { buildTemplate: buildMenuTemplate } = require('../src/main/menu');

registerScheme();

const SHOT_DIR = process.env.TINYASR_SHOT_DIR || '/tmp';
const wavArg = process.argv.find((a) => /\.(wav|mp3|m4a|ogg|flac)$/i.test(a));
const APP_TITLE = '离线语音转文字';

// 每次跑都用一个干净的 userData：历史记录从空开始，也不碰真实数据
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tinyasr-smoke-user-'));
app.setPath('userData', userData);
const historyFile = path.join(userData, 'history.json');

const results = [];
const ok = (m) => {
  results.push(['✓', m]);
  console.log('✓ ' + m);
};
const bad = (m) => {
  results.push(['✗', m]);
  console.log('✗ ' + m);
};

async function shot(win, name) {
  const img = await win.capturePage();
  const file = path.join(SHOT_DIR, `tinyasr-smoke-${name}.png`);
  await fsp.writeFile(file, img.toPNG());
  console.log(`  截图：${file}`);
}

async function waitFor(fn, ms, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`等待超时：${label}`);
}

const json = (v) => JSON.stringify(v);

app.whenReady().then(async () => {
  const roots = {
    rendererDir: path.join(__dirname, '..', 'src'),
    workerDir: path.join(__dirname, '..', 'src', 'worker'),
    wasmDir: path.join(__dirname, '..', 'resources', 'wasm'),
    modelDir: models.modelDir(),
  };
  await models.ensureDir();
  registerHandler(roots);
  setupIpc();

  // 和 main.js 一样的权限策略
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(permission === 'media'));

  const win = new BrowserWindow({
    width: 1180,
    height: 760,
    show: true,
    title: APP_TITLE,
    webPreferences: {
      preload: path.join(__dirname, '..', 'src', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.on('console-message', (...args) => {
    const d = args[1] && typeof args[1] === 'object' ? args[1] : { level: args[1], message: args[2], lineNumber: args[3], sourceId: args[4] };
    console.log(`  [console ${d.level}] ${d.message} @ ${String(d.sourceId || '').replace(/^.*\//, '')}:${d.lineNumber}`);
  });
  win.webContents.on('render-process-gone', (_e, d) => console.log('  [renderer gone] ' + JSON.stringify(d)));

  // 应用菜单：装的是和 main.js 完全同一个模板（下面断言菜单里没有「AI 修改」和 ⌘⇧P）
  const appMenu = Menu.buildFromTemplate(buildMenuTemplate({ appName: APP_TITLE }));
  Menu.setApplicationMenu(appMenu);

  let failed = 0;
  try {
    await win.loadURL(`${origin}/renderer/index.html`);
    ok('页面加载：app://tinyasr/renderer/index.html');

    // 0) 显示名：窗口标题跟着改；页面里没有顶栏 / 底栏
    const titles = await win.webContents.executeJavaScript(`JSON.stringify({
      doc: document.title,
      top: !!document.querySelector('.top'),
      brand: !!document.querySelector('.brand'),
      tag: !!document.querySelector('.tag'),
      bottom: !!document.querySelector('.bottom'),
      modeldir: !!document.getElementById('modeldir'),
      opendir: !!document.getElementById('opendir'),
      engineInStatusbar: !!document.querySelector('.statusbar #engine'),
    })`);
    const T = JSON.parse(titles);
    win.getTitle() === APP_TITLE && T.doc === APP_TITLE
      ? ok(`窗口标题：${win.getTitle()}（document.title 一致）`)
      : bad(`窗口标题不对：win=${win.getTitle()} doc=${T.doc}`);
    !T.top && !T.brand && !T.tag ? ok('页面上没有顶部标题 / 品牌区（.top / .brand / .tag 都不存在）') : bad(`顶部标题区还在：${json(T)}`);
    !T.bottom && !T.modeldir && !T.opendir
      ? ok('页面上没有底部一行（.bottom / #modeldir / #opendir 都不存在）')
      : bad(`底部那一行还在：${json(T)}`);
    T.engineInStatusbar ? ok('引擎信息移到状态栏右侧（.statusbar #engine）') : bad('状态栏里没有引擎信息');

    // 1) 协议头 + 跨源隔离
    const probe = await win.webContents.executeJavaScript(`
      (async () => {
        const r = await fetch('/wasm/tinyasr.wasm');
        return {
          status: r.status,
          type: r.headers.get('content-type'),
          coop: r.headers.get('cross-origin-opener-policy'),
          coep: r.headers.get('cross-origin-embedder-policy'),
          isolated: crossOriginIsolated,
          sab: typeof SharedArrayBuffer,
          bytes: (await r.arrayBuffer()).byteLength,
        };
      })()
    `);
    probe.coop === 'same-origin' && probe.coep === 'require-corp'
      ? ok(`协议头：COOP=${probe.coop} COEP=${probe.coep}`)
      : bad(`协议头不对：COOP=${probe.coop} COEP=${probe.coep}`);
    probe.isolated ? ok(`crossOriginIsolated=${probe.isolated}，SharedArrayBuffer=${probe.sab}`) : bad('页面不是跨源隔离');
    probe.status === 200 && probe.bytes > 800000
      ? ok(`wasm 可下载：${probe.status} ${probe.type} ${(probe.bytes / 1024).toFixed(0)}KB`)
      : bad(`wasm 下载异常：${probe.status} ${probe.bytes}B`);

    // 2) 缺模型模式（TINYASR_EXPECT_MISSING=1，配一个空的模型目录跑）：界面必须点名缺哪个包
    if (process.env.TINYASR_EXPECT_MISSING === '1') {
      const n = await waitFor(
        () =>
          win.webContents.executeJavaScript(`(() => {
            const el = document.getElementById('notice');
            if (el.hidden) return null;
            return {
              text: el.textContent,
              status: document.getElementById('status').textContent,
              options: document.getElementById('lang').options.length,
              copyDisabled: document.getElementById('copy').disabled,
              historyEmpty: !document.getElementById('histempty').hidden,
              editorHidden: document.getElementById('editor').hidden,
            };
          })()`),
        15000,
        '缺模型提示'
      );
      const want = ['zh.tzf', 'en-ru-uk.tzf', 'silero_vad.onnx'];
      const missingNames = want.filter((w) => !n.text.includes(w));
      missingNames.length ? bad('缺模型提示没点名：' + missingNames.join(', ')) : ok('缺模型提示点名了 zh.tzf / en-ru-uk.tzf / silero_vad.onnx');
      n.text.includes('npm run models') ? ok('提示里给了补模型的办法（npm run models）') : bad('提示里没有补模型的办法');
      n.options === 0 ? ok('没有可用模型时不提供语言选项（避免误导）') : bad('没有模型却仍有语言选项：' + n.options);
      n.copyDisabled ? ok('没有模型时「复制」不可点') : bad('没有模型却可以点「复制」');
      n.historyEmpty ? ok('历史记录区是空态') : bad('历史记录区不是空态');
      console.log('  状态栏：' + n.status);
      await shot(win, '0-no-models');
      throw { skipRest: true };
    }

    // 3) 等引擎起来（Worker 里 wasm 加载完）
    const engineText = await waitFor(
      () => win.webContents.executeJavaScript(`document.getElementById('engine').textContent`).then((t) => (/启动中/.test(t) ? null : t)),
      30000,
      '引擎初始化'
    );
    ok('引擎就绪：' + engineText);
    const status0 = await win.webContents.executeJavaScript(`document.getElementById('status').textContent`);
    console.log('  状态栏：' + status0);

    if (/单线程/.test(engineText) && process.argv.includes('--mt')) bad('期望多线程，实际单线程');

    await shot(win, '1-ready');

    // 4) 语言选项：只能是 简体 / 繁体 / English
    const langs = await win.webContents.executeJavaScript(
      `JSON.stringify({ values: [...document.getElementById('lang').options].map(o => o.value), current: document.getElementById('lang').value })`
    );
    const L = JSON.parse(langs);
    const expected = ['zh-Hans|zh.tzf', 'zh-Hant|zh.tzf', 'en|en-ru-uk.tzf'];
    JSON.stringify(L.values) === JSON.stringify(expected)
      ? ok(`语言选项正确：${L.values.join(' / ')}`)
      : bad(`语言选项不对：${langs}`);
    L.current === 'zh-Hans|zh.tzf' ? ok('默认选中简体中文') : bad('默认不是简体中文：' + L.current);

    // 5) 实时识别：把 wav 按 40ms 一包直接灌给 Worker（等价于 AudioWorklet 的输出，麦克风不在本环境测）
    if (wavArg) {
      const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', wavArg, '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'], {
        maxBuffer: 1 << 30,
      });
      const pcmB64 = raw.toString('base64');
      const hasEn = fs.existsSync(path.join(roots.modelDir, 'en-ru-uk.tzf'));
      const lang = hasEn ? 'en|en-ru-uk.tzf' : 'zh-Hans|zh.tzf';
      const code = hasEn ? 'en' : 'zh-Hans';
      const res = await win.webContents.executeJavaScript(`
        (async () => {
          document.getElementById('lang').value = ${json(lang)};
          const bytes = Uint8Array.from(atob(${json(pcmB64)}), c => c.charCodeAt(0));
          const pcm = new Float32Array(bytes.buffer);
          const [, file] = document.getElementById('lang').value.split('|');

          await loadModel(file);                 // app.js 里的函数（同一个全局词法作用域）
          await startSession(${json(code)});
          recording.on = true;                   // 让状态栏/按钮和真实录音一致（不接麦克风）
          recording.lang = ${json(code)};
          recording.langLabel = document.getElementById('lang').selectedOptions[0].textContent;

          const t0 = performance.now();
          for (let off = 0; off < pcm.length; off += 640) {
            const ch = pcm.slice(off, Math.min(off + 640, pcm.length));
            worker.postMessage({ type: 'audio', x: ch }, [ch.buffer]);
            await new Promise((r) => setTimeout(r, 25));   // 比实时快一点，模拟连续输入
          }
          const feedMs = performance.now() - t0;
          await stopRecording();                 // 走真实的停止流程：收尾 → 可编辑 → 写历史
          const ed = document.getElementById('editor');
          return {
            feedMs,
            sec: pcm.length / 16000,
            words: transcript.words.length,
            edithidden: ed.hidden,
            captionHidden: document.getElementById('caption').hidden,
            readOnly: ed.readOnly,
            text: ed.value,
            copyDisabled: document.getElementById('copy').disabled,
            status: document.getElementById('status').textContent,
          };
        })()
      `);
      res.words > 0
        ? ok(`实时出词 ${res.words} 个（${res.sec.toFixed(1)}s 音频 / ${(res.feedMs / 1000).toFixed(1)}s 处理）`)
        : bad(`实时路径没有出词（${json(res)}）`);

      // 5a) 停止后：文本从只读变成可编辑
      !res.edithidden && res.captionHidden ? ok('停止后字幕区切成可编辑文本框') : bad(`停止后没有切到编辑态（${json(res)}）`);
      res.readOnly === false ? ok('编辑框 readOnly=false（可改）') : bad('编辑框仍是只读');
      res.text && res.text.length > 0 ? ok(`编辑框里有文本：${res.text.slice(0, 80)}`) : bad('编辑框是空的');
      res.copyDisabled === false ? ok('有文本时「复制」可点') : bad('有文本但「复制」不可点');
      console.log('  状态栏：' + res.status);
      await shot(win, '2-editable');

      // 5b) 一键复制：点按钮 → 系统剪贴板里就是这段文本，且有明确反馈
      const copyRes = await win.webContents.executeJavaScript(`
        (async () => {
          document.getElementById('copy').click();
          await new Promise((r) => setTimeout(r, 600));
          const t = document.getElementById('toast');
          return { toast: t.textContent, shown: !t.hidden, editor: document.getElementById('editor').value };
        })()
      `);
      const clipText = clipboard.readText();
      clipText.trim() && clipText.trim() === copyRes.editor.trim()
        ? ok(`复制生效：剪贴板内容与编辑框一致（${clipText.length} 字符）`)
        : bad(`剪贴板与编辑框不一致：clip=${json(clipText.slice(0, 60))} editor=${json(copyRes.editor.slice(0, 60))}`);
      copyRes.shown && /已复制/.test(copyRes.toast)
        ? ok(`复制反馈：${copyRes.toast}`)
        : bad(`没有复制成功反馈：${json(copyRes)}`);

      // 5c) 历史记录：面板里有一条，磁盘上也有一条（重开应用要还在，所以必须落盘）
      const hist = await win.webContents.executeJavaScript(`
        (async () => {
          await new Promise((r) => setTimeout(r, 500));
          const list = await window.tinyasr.historyList();
          const first = document.querySelector('#histlist .hist-item');
          return {
            list,
            domCount: document.querySelectorAll('#histlist .hist-item').length,
            domText: first ? first.querySelector('.hist-text').textContent : '',
            domLang: first ? first.querySelector('.hist-lang').textContent : '',
            domTime: first ? first.querySelector('.hist-meta span').textContent : '',
            count: document.getElementById('histcount').textContent,
            emptyHidden: document.getElementById('histempty').hidden,
            editor: document.getElementById('editor').value,
          };
        })()
      `);
      const disk = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
      hist.list.length === 1 && hist.domCount === 1
        ? ok(`历史记录 1 条（面板 ${hist.domCount} 条，计数「${hist.count}」）`)
        : bad(`历史记录条数不对：${json({ ipc: hist.list.length, dom: hist.domCount })}`);
      hist.list[0] && hist.list[0].text === hist.editor.trim()
        ? ok('历史记录文本与编辑框一致')
        : bad(`历史记录文本不一致：${json(hist.list[0] && hist.list[0].text)}`);
      hist.domLang && hist.domLang !== '未知语言' ? ok(`历史记录带语言：${hist.domLang}`) : bad('历史记录没带语言');
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(hist.domTime) ? ok(`历史记录带时间：${hist.domTime}`) : bad('历史记录时间格式不对：' + hist.domTime);
      Array.isArray(disk) && disk.length === 1 && disk[0].text
        ? ok(`历史记录已落盘：${historyFile}`)
        : bad(`历史记录没落盘：${json(disk)}`);
      await shot(win, '3-history');

      // 5d) 改字要让历史记录跟着变（后续复制 / 历史记录都取到改完的）
      const fixed = res.text.trim() + '（人工修正）';
      const editRes = await win.webContents.executeJavaScript(`
        (async () => {
          const ed = document.getElementById('editor');
          ed.value = ${json(fixed)};
          ed.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise((r) => setTimeout(r, 1000));
          const list = await window.tinyasr.historyList();
          return { list, domText: document.querySelector('#histlist .hist-text').textContent, copyDisabled: document.getElementById('copy').disabled };
        })()
      `);
      editRes.list[0] && editRes.list[0].text === fixed && editRes.domText === fixed
        ? ok('改字后历史记录同步更新（内存 / 磁盘 / 面板都对）')
        : bad(`改字没有同步到历史记录：${json({ ipc: editRes.list[0] && editRes.list[0].text, dom: editRes.domText })}`);

      // 5e) 历史记录里能再次复制
      const histCopy = await win.webContents.executeJavaScript(`
        (async () => {
          document.querySelector('#histlist .hist-item button[data-act="copy"]').click();
          await new Promise((r) => setTimeout(r, 600));
          return document.getElementById('toast').textContent;
        })()
      `);
      clipboard.readText() === fixed ? ok(`历史记录再复制生效（${histCopy}）`) : bad(`历史记录再复制失败：剪贴板=${json(clipboard.readText().slice(0, 60))}`);

      // 5f) 接着录：编辑框里已有文字时不能被清空，新识别的文本要接在后面
      const append = await win.webContents.executeJavaScript(`
        (async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const before = document.getElementById('editor').value;
          const bytes = Uint8Array.from(atob(${json(pcmB64)}), (c) => c.charCodeAt(0));
          const pcm = new Float32Array(bytes.buffer);
          const half = Math.min(pcm.length, 16000 * 3); // 只喂 3 秒，够出几个词

          await startSession(${json(code)});
          beginTranscript();               // 真实「开始录音」里也会调它：保留已有文本、只清本次字幕
          recording.on = true;
          recording.lang = ${json(code)};
          recording.langLabel = document.getElementById('lang').selectedOptions[0].textContent;

          let baseShown = null;
          for (let off = 0; off < half; off += 640) {
            const ch = pcm.slice(off, Math.min(off + 640, half));
            worker.postMessage({ type: 'audio', x: ch }, [ch.buffer]);
            await wait(25);
            if (baseShown === null && off >= 640 * 25) baseShown = document.getElementById('base').textContent;
          }
          await stopRecording();
          const list = await window.tinyasr.historyList();
          return {
            before,
            baseShown,
            after: document.getElementById('editor').value,
            count: list.length,
            histText: list[0] && list[0].text,
            histId: list[0] && list[0].id,
            domCount: document.querySelectorAll('#histlist .hist-item').length,
            status: document.getElementById('status').textContent,
          };
        })()
      `);
      append.baseShown && append.baseShown.startsWith(append.before.slice(0, 20))
        ? ok('录音中：原有文本仍显示在字幕区最上面（#base）')
        : bad(`录音中没看到原有文本：${json({ before: append.before.slice(0, 30), baseShown: append.baseShown })}`);
      append.after.startsWith(append.before) && append.after.length > append.before.length
        ? ok(`停止后：新文本直接拼在已有文本末尾、没有换行（${append.before.length} → ${append.after.length} 字符）`)
        : bad(`已有文本被破坏：${json({ before: append.before.slice(0, 40), after: append.after.slice(0, 60) })}`);
      append.after.slice(append.before.length, append.before.length + 1) !== '\n'
        ? ok('追加处首字符不是换行（直接续写在同一行）')
        : bad('追加时被插入了换行：' + json(append.after.slice(-40)));
      append.count === 1 && append.histText === append.after && append.domCount === 1
        ? ok('接在后面录的内容并进了原历史记录（不多出一条重复记录）')
        : bad(`历史记录合并失败：${json({ count: append.count, dom: append.domCount, histText: append.histText && append.histText.slice(0, 40) })}`);
      console.log('  状态栏：' + append.status);
      await shot(win, '5-appended');

      // 5g) 历史记录能删
      const del = await win.webContents.executeJavaScript(`
        (async () => {
          document.querySelector('#histlist .hist-item button[data-act="delete"]').click();
          await new Promise((r) => setTimeout(r, 900));
          const list = await window.tinyasr.historyList();
          return { list, dom: document.querySelectorAll('#histlist .hist-item').length, empty: !document.getElementById('histempty').hidden };
        })()
      `);
      const disk2 = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
      del.list.length === 0 && del.dom === 0 && disk2.length === 0
        ? ok('删除历史记录生效（面板 / 磁盘都清空）')
        : bad(`删除历史记录失败：${json({ ipc: del.list.length, dom: del.dom, disk: disk2.length })}`);
      del.empty ? ok('删空后历史记录区回到空态') : bad('删空后历史记录区没有回到空态');
      await shot(win, '4-after-delete');

      // 5h) 清空：文本区回到空态，历史记录不受影响（这里历史已经删空，只验文本区）
      const cleared = await win.webContents.executeJavaScript(`
        (async () => {
          document.getElementById('clear').click();
          await new Promise((r) => setTimeout(r, 300));
          return {
            editorHidden: document.getElementById('editor').hidden,
            caption: document.getElementById('caption').textContent,
            copyDisabled: document.getElementById('copy').disabled,
          };
        })()
      `);
      cleared.editorHidden && cleared.copyDisabled ? ok('「清空」后回到只读空态，「复制」变灰') : bad(`「清空」没回到空态：${json(cleared)}`);
    } else {
      console.log('（没给音频文件，跳过实时出词 / 编辑 / 复制 / 历史记录验证）');
    }

    // 6) AI 修改相关的东西全都不在：页面上没有按钮 / 弹窗 / 设置页 / 撤销润色，菜单栏也没有「AI 修改」和 ⌘⇧P
    {
      const gone = JSON.parse(await win.webContents.executeJavaScript(`
        JSON.stringify({
          ids: [
            'polish', 'polishCaret', 'polishMenu', 'polishModal', 'polishBody', 'polishApply',
            'undoPolish', 'settingsModal', 'privacyModal', 'setKey', 'setBase',
          ].filter((id) => document.getElementById(id)),
          modals: document.querySelectorAll('.modal').length,
          toolbar: [...document.querySelectorAll('.toolbar button')].map((b) => b.textContent.trim()),
          statusbarButtons: document.querySelectorAll('.statusbar button').length,
          top: !!document.querySelector('.top'),
          bottom: !!document.querySelector('.bottom'),
        })
      `));
      gone.ids.length === 0 ? ok('页面上没有 AI 修改/设置的任何元素（按钮 / 弹窗 / 输入框都查不到）') : bad('页面还留着这些元素：' + json(gone.ids));
      gone.modals === 0 ? ok('页面上没有任何模态框（润色 / 设置 / 隐私确认都删了）') : bad('还剩 ' + gone.modals + ' 个模态框');
      gone.statusbarButtons === 0 ? ok('状态栏没有「撤销润色」按钮') : bad('状态栏还有按钮：' + gone.statusbarButtons);
      !gone.top && !gone.bottom ? ok('顶栏 / 底栏都不在（页面只剩工具条 + 字幕区 + 历史 + 状态栏）') : bad('顶栏或底栏还在：' + json(gone));
      json(gone.toolbar) === json(['开始录音', '复制', '清空'])
        ? ok(`工具栏只剩：${gone.toolbar.join(' / ')}`)
        : bad('工具栏按钮不对：' + json(gone.toolbar));

      const labels = appMenu.items.map((i) => i.label);
      !labels.includes('AI 修改') ? ok('菜单栏里没有「AI 修改」菜单') : bad('菜单栏还有「AI 修改」：' + json(labels));
      const edit = appMenu.items.find((i) => i.label === '编辑');
      const items = edit && edit.submenu ? edit.submenu.items : [];
      const accels = items.map((i) => String(i.accelerator || '')).filter(Boolean);
      !accels.some((a) => a.includes('Shift+P')) && !items.some((i) => /AI 修改|设置/.test(i.label))
        ? ok('编辑菜单里没有「AI 修改当前文本 ⌘⇧P」，也没有「设置…」')
        : bad('编辑菜单还留着 AI 相关项：' + json(items.map((i) => i.label + (i.accelerator ? ' · ' + i.accelerator : ''))));

      const apiKeys = JSON.parse(await win.webContents.executeJavaScript(`JSON.stringify(Object.keys(window.tinyasr))`));
      !apiKeys.some((k) => /polish|settings|usage|key/i.test(k))
        ? ok(`preload 只暴露识别/历史相关 API：${apiKeys.join(', ')}`)
        : bad('preload 还暴露了 AI 相关 API：' + json(apiKeys));
    }

    const rot = await win.webContents.executeJavaScript(`
      (async () => {
        const out = { errors: [], rotated: 0, started: 0 };
        const orig = worker.onmessage;
        worker.onmessage = (ev) => {
          const m = ev.data;
          if (m.type === 'error') out.errors.push(m.text);
          if (m.type === 'rotated') out.rotated++;
          if (m.type === 'started') out.started++;
          orig(ev);
        };
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        worker.postMessage({ type: 'start', lang: ${json('en')} });
        await wait(300);
        for (let i = 0; i < 25; i++) worker.postMessage({ type: 'audio', x: new Float32Array(640) });
        await wait(600);
        worker.postMessage({ type: 'rotate' });
        await wait(900);
        worker.postMessage({ type: 'stop' });
        await wait(400);
        worker.onmessage = orig;
        return out;
      })()
    `);
    rot.errors.length
      ? bad('会话轮换报错：' + rot.errors[0].split('\n')[0])
      : rot.rotated === 1
        ? ok('会话轮换正常（finish → 新 session，时间戳加偏移）')
        : bad(`会话轮换状态异常：${json(rot)}`);

    // 8) 模型齐全时不应出现缺模型警告
    const notice = await win.webContents.executeJavaScript(
      `JSON.stringify({ hidden: document.getElementById('notice').hidden, text: document.getElementById('notice').textContent })`
    );
    const N = JSON.parse(notice);
    N.hidden ? ok('模型齐全：界面没有缺模型警告') : bad('模型齐全却报了缺模型：' + N.text.replace(/\s+/g, ' ').slice(0, 120));
  } catch (err) {
    if (!err || !err.skipRest) bad(String(err && err.stack ? err.stack : err));
  }

  failed = results.filter((r) => r[0] === '✗').length;
  console.log(`\n冒烟测试：${results.length - failed} 通过 / ${failed} 失败`);
  await new Promise((r) => setTimeout(r, 300));
  app.exit(failed ? 1 : 0);
});

app.on('window-all-closed', () => app.quit());
