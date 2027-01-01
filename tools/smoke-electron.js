'use strict';
// Electron 冒烟测试（不是应用入口）：把真正的窗口开起来，检查
//   1) app:// 响应头里有没有 COOP/COEP，页面是不是 crossOriginIsolated
//   2) 窗口标题是「离线语音转文字」
//   3) 页面能加载、Worker 能初始化 wasm、模型能按需加载
//   4) 语言选项只有 简体 / 繁体 / English，默认简体中文
//   5) 把 wav 按 40ms 一包灌给 Worker，停止录音后：文本可编辑、复制进剪贴板、历史记录落盘
//   6) 改字后历史记录同步、历史记录能再复制和删除
//   7) AI 修改：本地假 OpenAI 服务跑通「分组菜单 → 无模型 Toast → 润色中 → 采用 → 撤销」，以及整理档 / 变长 / 丢数字 / 401 / 空返回 / 拒答 / 网络 / 限额
//   8) 会话轮换、缺模型提示
// 用法：
//   npx electron tools/smoke-electron.js [音频文件]
//   TINYASR_EXPECT_MISSING=1 TINYASR_MODEL_DIR=/tmp/empty-models npx electron tools/smoke-electron.js   # 缺模型模式
// 截图输出到 /tmp/tinyasr-smoke-*.png
// 历史记录写到临时 userData 目录，不会污染你本机真实的历史记录。

const { app, BrowserWindow, session, clipboard } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');

const { registerScheme, registerHandler, origin } = require('../src/main/protocol');
const models = require('../src/main/models');
const { setupIpc } = require('../src/main/ipc');

registerScheme();

const SHOT_DIR = process.env.TINYASR_SHOT_DIR || '/tmp';
const wavArg = process.argv.find((a) => /\.(wav|mp3|m4a|ogg|flac)$/i.test(a));
const APP_TITLE = '离线语音转文字';

// 每次跑都用一个干净的 userData：历史记录从空开始，也不碰真实数据
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tinyasr-smoke-user-'));
app.setPath('userData', userData);
const historyFile = path.join(userData, 'history.json');

// 润色的假 Key 走环境变量（产品本身支持的覆盖方式）：smoke 不碰 macOS 钥匙串，也不会弹系统授权框
const SMOKE_KEY = 'sk-smoke-test-key-4321';
process.env.OFFLINE_ASR_LLM_KEY = SMOKE_KEY;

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

  let failed = 0;
  try {
    await win.loadURL(`${origin}/renderer/index.html`);
    ok('页面加载：app://tinyasr/renderer/index.html');

    // 0) 显示名：窗口标题跟着改
    const titles = await win.webContents.executeJavaScript(`JSON.stringify({ doc: document.title, brand: document.querySelector('.brand').textContent.trim() })`);
    const T = JSON.parse(titles);
    win.getTitle() === APP_TITLE && T.doc === APP_TITLE
      ? ok(`窗口标题：${win.getTitle()}（document.title 一致）`)
      : bad(`窗口标题不对：win=${win.getTitle()} doc=${T.doc}`);
    T.brand.startsWith(APP_TITLE) ? ok('页面品牌名：' + T.brand) : bad('页面品牌名不对：' + T.brand);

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

    // 6) 润色：起一个本地假 OpenAI 服务，验证「预览 → 采用 → 撤销」与各类失败（不联网、不烧 token）
    {
      const { createStubServer } = await import(pathToFileURL(path.join(__dirname, 'polish-stub-server.mjs')).href);
      const stub = await createStubServer();
      const evalPage = (js) => win.webContents.executeJavaScript(js);
      const P = '我们明天下午三点开会，讨论 2026 年的预算，大概 35% 要砍掉。';
      const WANT = `您好，${P.replace(/你/g, '您')}`;
      try {
        // 6a) 分组菜单结构 + 没配模型时只弹 Toast（不跳设置页、不发请求）
        const noCfg = JSON.parse(await evalPage(`
          (async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            enterEditMode('先随便放一段文字，用来点菜单。');
            updateButtons();
            document.getElementById('polishCaret').click();
            await wait(200);
            const list = document.getElementById('polishMenuList');
            const shape = {
              groups: [...list.querySelectorAll('.menu-group')].map((x) => x.textContent),
              items: [...list.querySelectorAll('.menu-item')].map((x) => x.textContent),
            };
            const item = [...list.querySelectorAll('.menu-item')].find((b) => b.dataset.style === 'business');
            if (item) item.click();
            await wait(300);
            return JSON.stringify({
              ...shape,
              buttonText: document.getElementById('polish').textContent,
              toastHidden: document.getElementById('toast').hidden,
              toastText: document.getElementById('toast').textContent,
              settingsHidden: document.getElementById('settingsModal').hidden,
              polishModalHidden: document.getElementById('polishModal').hidden,
              status: polish.status,
            });
          })()
        `));
        noCfg.buttonText === 'AI 修改' ? ok('入口按钮改名为「AI 修改」') : bad('按钮文案不对：' + noCfg.buttonText);
        json(noCfg.groups) === json(['文本润色', '整理概括', '扩写内容'])
          ? ok('分组标题：文本润色 / 整理概括 / 扩写内容')
          : bad('分组标题不对：' + json(noCfg.groups));
        json(noCfg.items) === json(['商务', '俏皮', '温和', '整理概括', '扩写'])
          ? ok('分档标签：商务 / 俏皮 / 温和 / 整理概括 / 扩写')
          : bad('分档标签不对：' + json(noCfg.items));
        !noCfg.toastHidden && /还没配置 AI 模型/.test(noCfg.toastText)
          ? ok(`没配模型时点档位只弹 Toast：${noCfg.toastText.slice(0, 20)}…`)
          : bad(`没配模型时没有 Toast：${json(noCfg)}`);
        noCfg.settingsHidden ? ok('没配模型时不会跳去设置页') : bad('没配模型时把设置页打开了');
        noCfg.polishModalHidden && noCfg.status === 'idle' ? ok('没配模型时不开弹窗、不发请求') : bad(`没配模型时状态不对：${json(noCfg)}`);
        stub.requests.filter((r) => r.url.endsWith('/chat/completions')).length === 0
          ? ok('没配模型时一条请求都没发')
          : bad('没配模型却发了请求');

        // 6b) preload 暴露面：不能有任何读回明文 Key 的方法
        const names = JSON.parse(await evalPage(`JSON.stringify(Object.keys(window.tinyasr))`));
        const leaky = names.filter((k) => /key/i.test(k) && k !== 'setKey' && k !== 'clearKey');
        leaky.length
          ? bad('preload 里有可疑的 Key 方法：' + leaky.join(', '))
          : ok(`preload 暴露 ${names.length} 个方法，没有能读回明文 Key 的入口`);

        // 6c) 配置指向假服务（回环地址 = 不出本机，所以不会弹外发确认）
        const cfgStr = await evalPage(`
          (async () => {
            await window.tinyasr.saveSettings({ llm: { preset: 'custom', baseURL: ${json(stub.baseURL)}, model: 'stub-normal' }, limits: { perMinute: 20, perDay: 100 } });
            return JSON.stringify(await window.tinyasr.getSettings());
          })()
        `);
        cfgStr.includes(SMOKE_KEY) ? bad('设置接口把明文 Key 返回给了渲染进程') : ok('设置接口只给 hasKey / masked，没有明文 Key');
        const cfg = JSON.parse(cfgStr);
        cfg.isLocal && cfg.targetHost === `127.0.0.1:${stub.port}`
          ? ok(`回环地址判为本机（不出本机）：${cfg.targetHost}`)
          : bad(`目标地址识别不对：${json({ host: cfg.targetHost, isLocal: cfg.isLocal })}`);
        cfg.hasKey && cfg.fromEnv && cfg.canClear === false
          ? ok(`Key 来自环境变量，只下发掩码 ${cfg.masked}`)
          : bad(`Key 状态不对：${json({ hasKey: cfg.hasKey, source: cfg.keySource })}`);

        // 6d) 造一段可编辑文本 + 一条历史记录（不依赖音频）
        const setup = JSON.parse(await evalPage(`
          (async () => {
            enterEditMode(${json(P)});
            const item = await window.tinyasr.historyAdd({ at: new Date().toISOString(), lang: 'zh-Hans', langLabel: '简体中文', text: ${json(P)} });
            session.historyId = item.id;
            await reloadHistory();
            updateButtons();
            return JSON.stringify({ id: item.id, disabled: document.getElementById('polish').disabled });
          })()
        `));
        setup.disabled === false ? ok('可编辑且有文本时「AI 修改」可点') : bad('有文本但「AI 修改」不可点');

        // 6e) 正常润色：只出预览，不动原文
        stub.requests.length = 0;
        const p1 = JSON.parse(await evalPage(`
          (async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            document.getElementById('polish').click();
            for (let i = 0; i < 80 && polish.status === 'requesting'; i++) await wait(100);
            await wait(150);
            return JSON.stringify({
              status: polish.status,
              code: polish.error && polish.error.code,
              preview: document.getElementById('polishBody').textContent,
              applyText: document.getElementById('polishApply').textContent,
              paneHidden: document.getElementById('polishModal').hidden,
              target: document.getElementById('polishTarget').textContent,
              tooltip: document.getElementById('polish').title,
              guardHidden: document.getElementById('polishGuard').hidden,
              guardOk: polish.result && polish.result.guard && polish.result.guard.ok,
              editor: document.getElementById('editor').value,
              statusText: document.getElementById('status').textContent,
            });
          })()
        `));
        console.log('  状态栏：' + p1.statusText);
        p1.status === 'done' ? ok('润色成功（状态 done）') : bad(`润色没成功：${json(p1)}`);
        p1.preview === WANT ? ok(`预览显示润色结果：${p1.preview.slice(0, 34)}…`) : bad(`预览内容不对：${json(p1.preview)}`);
        p1.editor === P ? ok('预览阶段原文一个字都没改（不直接替换）') : bad(`原文被直接改了：${json(p1.editor)}`);
        !p1.paneHidden ? ok('弹出润色结果窗口（不占版面）') : bad('润色结果窗口没出现');
        p1.guardOk === true && p1.guardHidden === true ? ok('三重校验通过，没有误报') : bad(`校验误报：${json({ ok: p1.guardOk, hidden: p1.guardHidden })}`);
        p1.applyText === '采用' ? ok('校验通过时按钮是「采用」') : bad('按钮文案不对：' + p1.applyText);
        /127\.0\.0\.1/.test(p1.target) && /127\.0\.0\.1/.test(p1.tooltip)
          ? ok(`目标地址始终可见：${p1.target}`)
          : bad(`目标地址没显示出来：${json({ target: p1.target, tooltip: p1.tooltip })}`);

        const chats = stub.requests.filter((r) => r.url.endsWith('/chat/completions'));
        chats.length === 1 ? ok('只发了 1 次请求（没有偷偷重试）') : bad(`请求次数不对：${chats.length}`);
        chats[0] && chats[0].auth === `Bearer ${SMOKE_KEY}`
          ? ok('Key 由主进程拼进 Authorization 头（渲染进程看不到）')
          : bad(`请求头不对：${json(chats[0] && chats[0].auth)}`);
        chats[0] && chats[0].charsIn === P.length
          ? ok(`发出去的就是编辑框里的文本（${chats[0].charsIn} 字）`)
          : bad(`发出去的文本不对：${json(chats[0] && chats[0].charsIn)}`);

        // 6f) 采用：写回编辑框 + 并进同一条历史记录（不新增条目）
        const p2 = JSON.parse(await evalPage(`
          (async () => {
            document.getElementById('polishApply').click();
            await new Promise((r) => setTimeout(r, 800));
            const list = await window.tinyasr.historyList();
            const tag = document.querySelector('#histlist .hist-tag');
            return JSON.stringify({
              editor: document.getElementById('editor').value,
              undoHidden: document.getElementById('undoPolish').hidden,
              paneHidden: document.getElementById('polishModal').hidden,
              statusText: document.getElementById('status').textContent,
              count: list.length,
              hist: list[0],
              tag: tag ? tag.textContent : '',
            });
          })()
        `));
        p2.editor === WANT ? ok('点「采用」后编辑框变成润色结果') : bad(`采用没写回编辑框：${json(p2.editor)}`);
        p2.count === 1 && p2.hist.text === WANT
          ? ok('历史记录并成同一条（没有多出重复条目）')
          : bad(`历史记录不对：${json({ count: p2.count, text: p2.hist && p2.hist.text })}`);
        p2.hist.original === P ? ok('历史记录留了润色前的原文（original）') : bad(`没留 original：${json(p2.hist && p2.hist.original)}`);
        p2.hist.polish && p2.hist.polish.style === 'business' ? ok('历史记录带了润色元数据（风格：商务）') : bad('历史记录没带润色元数据');
        p2.tag === '商务' ? ok('历史面板上出现风格标签') : bad('历史面板没有风格标签：' + p2.tag);
        !p2.undoHidden ? ok('出现「撤销润色」入口') : bad('没有撤销入口');
        p2.paneHidden ? ok('采用后自动关闭润色窗口') : bad('采用后润色窗口没关闭');

        const diskP = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
        diskP.length === 1 && diskP[0].polish && diskP[0].polish.style === 'business' && diskP[0].original === P
          ? ok('历史记录落盘时也带上了 original / polish')
          : bad(`落盘内容不对：${json(diskP)}`);

        // 6g) 撤销：编辑框和历史记录一起回滚，风格标签一起摘掉
        const p3 = JSON.parse(await evalPage(`
          (async () => {
            document.getElementById('undoPolish').click();
            await new Promise((r) => setTimeout(r, 800));
            const list = await window.tinyasr.historyList();
            return JSON.stringify({
              editor: document.getElementById('editor').value,
              undoHidden: document.getElementById('undoPolish').hidden,
              hist: list[0],
              tag: document.querySelector('#histlist .hist-tag') ? 'yes' : '',
            });
          })()
        `));
        p3.editor === P && p3.hist.text === P ? ok('「撤销润色」把编辑框和历史记录都回滚到原文') : bad(`撤销没回滚：${json(p3)}`);
        !p3.hist.polish && !p3.tag ? ok('撤销后风格标签一起去掉') : bad('撤销后还留着风格标签');
        p3.undoHidden ? ok('撤销后入口收起（只留一级撤销）') : bad('撤销入口没收起');

        // 6h) 长文本切块：约 830 字 → 分 2 次请求，段落分隔在拼回来时保留
        const LONG = `${'这是一段用来测试切块的中文文本，里面有 2026 年的数字。'.repeat(16)}\n\n${'第二段继续说别的事情，也带一个 35% 的百分比。'.repeat(16)}`;
        await evalPage(`
          (async () => {
            enterEditMode(${json(LONG)});
            session.historyId = null;
            updateButtons();
          })()
        `);
        stub.requests.length = 0;
        const pc = JSON.parse(await evalPage(`
          (async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            document.getElementById('polish').click();
            for (let i = 0; i < 120 && polish.status === 'requesting'; i++) await wait(100);
            await wait(150);
            const out = {
              status: polish.status,
              chunks: polish.result && polish.result.chunks,
              preview: polish.result && polish.result.text,
              guardOk: polish.result && polish.result.guard && polish.result.guard.ok,
              editor: document.getElementById('editor').value,
            };
            document.getElementById('polishDiscard').click();
            await wait(150);
            return JSON.stringify(out);
          })()
        `));
        const chunksSent = stub.requests.filter((r) => r.url.endsWith('/chat/completions')).length;
        pc.status === 'done' && pc.chunks >= 2 && chunksSent === pc.chunks
          ? ok(`长文本切成 ${pc.chunks} 段串行请求（实际发了 ${chunksSent} 次）`)
          : bad(`切块请求不对：${json({ status: pc.status, chunks: pc.chunks, sent: chunksSent })}`);
        pc.preview && pc.preview.includes('\n\n')
          ? ok('多段结果拼回来时段落分隔还在（没被粘成一行）')
          : bad('多段结果丢了段落分隔：' + json(pc.preview && pc.preview.slice(0, 40)));
        pc.guardOk === true ? ok('切块后事实校验仍通过') : bad('切块后校验有误报');
        pc.editor === LONG ? ok('切块润色同样不改原文') : bad('切块润色改了原文');

        // 恢复成单段文本，后面的校验用例都基于它
        await evalPage(`
          (async () => {
            enterEditMode(${json(P)});
            session.historyId = null;
            updateButtons();
          })()
        `);

        // 6i) 「润色中」状态：弹窗立刻出现、可以取消，取消后原文不变
        await evalPage(`window.tinyasr.saveSettings({ llm: { model: 'stub-timeout' } })`);
        const during = JSON.parse(await evalPage(`
          (async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            document.getElementById('polish').click();
            await wait(700);
            const out = {
              status: polish.status,
              modalHidden: document.getElementById('polishModal').hidden,
              title: document.getElementById('polishTitle').textContent,
              discardText: document.getElementById('polishDiscard').textContent,
              applyHidden: document.getElementById('polishApply').hidden,
              bodyText: document.getElementById('polishBody').textContent,
              editor: document.getElementById('editor').value,
            };
            document.getElementById('polishDiscard').click();
            await wait(500);
            out.afterCancelStatus = polish.status;
            out.afterCancelHidden = document.getElementById('polishModal').hidden;
            out.afterCancelEditor = document.getElementById('editor').value;
            return JSON.stringify(out);
          })()
        `));
        during.status === 'requesting' && during.modalHidden === false
          ? ok('点「润色」立刻弹出「润色中」窗口（不再占右侧版面）')
          : bad(`润色中状态不对：${json(during)}`);
        /润色中/.test(during.title) && during.discardText === '取消' && during.applyHidden
          ? ok(`润色中：可以取消（按钮「取消」，标题「${during.title}」，无「采用」）`)
          : bad(`润色中的按钮不对：${json({ title: during.title, discard: during.discardText, apply: during.applyHidden })}`);
        during.editor === P ? ok('润色中原文不动') : bad('润色中原文被改了');
        during.afterCancelStatus === 'idle' && during.afterCancelHidden && during.afterCancelEditor === P
          ? ok('取消生效：窗口关闭、原文不变')
          : bad(`取消没生效：${json({ status: during.afterCancelStatus, hidden: during.afterCancelHidden })}`);

        // 6j) 校验兜底：变长 / 丢数字 → 展示结果但默认不建议采用，「放弃」后原文不变
        for (const [model, wantCode, label] of [
          ['stub-long', '', '返回 1.8× 变长'],
          ['stub-drop-number', 'E_GUARD_FACT', '丢了数字'],
        ]) {
          await evalPage(`window.tinyasr.saveSettings({ llm: { model: ${json(model)} } })`);
          const g = JSON.parse(await evalPage(`
            (async () => {
              const wait = (ms) => new Promise((r) => setTimeout(r, ms));
              document.getElementById('polish').click();
              for (let i = 0; i < 80 && polish.status === 'requesting'; i++) await wait(100);
              await wait(150);
              const out = {
                status: polish.status,
                code: (polish.result && polish.result.guard && polish.result.guard.code) || (polish.error && polish.error.code),
                guardHidden: document.getElementById('polishGuard').hidden,
                guardText: document.getElementById('polishGuard').textContent,
                applyText: document.getElementById('polishApply').textContent,
                editor: document.getElementById('editor').value,
              };
              document.getElementById('polishDiscard').click();
              await wait(200);
              out.afterDiscard = document.getElementById('editor').value;
              out.paneHidden = document.getElementById('polishModal').hidden;
              return JSON.stringify(out);
            })()
          `));
          console.log('  校验提示：' + g.guardText);
          g.status === 'done' && g.guardHidden === false
            ? ok(`${label}：结果照常展示，但明确标了校验警告`)
            : bad(`${label}：没触发校验 ${json(g)}`);
          !wantCode || g.code === wantCode ? ok(`${label}：校验码 ${g.code}`) : bad(`${label}：校验码不对 ${g.code}`);
          g.applyText === '仍要采用' ? ok(`${label}：按钮变成「仍要采用」（默认不采用）`) : bad(`${label}：按钮文案不对 ${g.applyText}`);
          g.editor === P && g.afterDiscard === P && g.paneHidden ? ok(`${label}：「放弃」后原文不变、窗口关闭`) : bad(`${label}：放弃后状态不对 ${json(g)}`);
        }

        // 6k) 各类失败：一律不改原文，并给出可读的错误
        for (const [model, wantCode, label] of [
          ['stub-empty', 'E_EMPTY', '模型返回空内容'],
          ['stub-bad', 'E_BAD_RESPONSE', '返回结构不符'],
          ['stub-refusal', 'E_REFUSAL', '模型拒答'],
          ['stub-401', 'E_AUTH', 'Key 无效（401）'],
          ['stub-404', 'E_MODEL', '模型不存在（404）'],
        ]) {
          await evalPage(`window.tinyasr.saveSettings({ llm: { model: ${json(model)} } })`);
          const f = JSON.parse(await evalPage(`
            (async () => {
              const wait = (ms) => new Promise((r) => setTimeout(r, ms));
              document.getElementById('polish').click();
              for (let i = 0; i < 80 && polish.status === 'requesting'; i++) await wait(100);
              await wait(150);
              const out = {
                status: polish.status,
                code: polish.error && polish.error.code,
                msg: document.getElementById('polishBody').textContent,
                editor: document.getElementById('editor').value,
                applyHidden: document.getElementById('polishApply').hidden,
              };
              document.getElementById('polishDiscard').click();
              await wait(150);
              return JSON.stringify(out);
            })()
          `));
          f.status === 'failed' && f.code === wantCode
            ? ok(`${label}：失败并给出 ${wantCode}`)
            : bad(`${label}：错误码不对 ${json({ status: f.status, code: f.code })}`);
          f.editor === P ? ok(`${label}：原文未改动`) : bad(`${label}：原文被改了`);
          f.applyHidden ? ok(`${label}：没有可点的「采用」`) : bad(`${label}：失败状态还能点「采用」`);
          console.log('  错误文案：' + f.msg.split('\n')[0]);
        }

        // 6l) 地址校验与网络错误
        const badUrl = JSON.parse(
          await evalPage(`
            (async () => {
              await window.tinyasr.saveSettings({ llm: { model: 'stub-normal', baseURL: 'http://example.com/v1' } });
              return JSON.stringify(await window.tinyasr.polishRun({ text: ${json(P)}, styleId: 'business' }));
            })()
          `)
        );
        badUrl.code === 'E_BAD_URL' ? ok('http 非本机地址被拒（E_BAD_URL，Key 不会明文发出去）') : bad(`地址校验不对：${json(badUrl)}`);

        const net = JSON.parse(
          await evalPage(`
            (async () => {
              await window.tinyasr.saveSettings({ llm: { baseURL: 'http://127.0.0.1:1/v1' } });
              return JSON.stringify(await window.tinyasr.polishRun({ text: ${json(P)}, styleId: 'business' }));
            })()
          `)
        );
        net.code === 'E_NETWORK' ? ok('本机服务连不上时报 E_NETWORK') : bad(`网络错误映射不对：${json(net)}`);

        // 6m) 没配 Key：不发请求，直接引导去设置
        delete process.env.OFFLINE_ASR_LLM_KEY;
        const noKey = JSON.parse(
          await evalPage(`(async () => JSON.stringify(await window.tinyasr.polishRun({ text: ${json(P)}, styleId: 'business' })))()`)
        );
        process.env.OFFLINE_ASR_LLM_KEY = SMOKE_KEY;
        noKey.code === 'E_NO_KEY' ? ok('没配 Key 时直接 E_NO_KEY（不发请求）') : bad(`E_NO_KEY 映射不对：${json(noKey)}`);

        // 6n) 限额：本分钟已成功 3 次，上限压到 1 就该被拦住
        const usage1 = JSON.parse(await evalPage(`(async () => JSON.stringify(await window.tinyasr.getUsage()))()`));
        usage1.dayUsed >= 3 ? ok(`用量计数：今日 ${usage1.dayUsed} 次 · 约 ${usage1.tokensToday} tokens`) : bad(`用量计数不对：${json(usage1)}`);
        const rl = JSON.parse(
          await evalPage(`
            (async () => {
              await window.tinyasr.saveSettings({ llm: { baseURL: ${json(stub.baseURL)}, model: 'stub-normal' }, limits: { perMinute: 1, perDay: 100 } });
              return JSON.stringify(await window.tinyasr.polishRun({ text: ${json(P)}, styleId: 'business' }));
            })()
          `)
        );
        rl.code === 'E_RATE_LIMIT' && rl.retryAfterSec > 0 ? ok(`限流生效：${rl.message}`) : bad(`限流没生效：${json(rl)}`);
        const usage2 = JSON.parse(await evalPage(`(async () => JSON.stringify(await window.tinyasr.resetUsage()))()`));
        usage2.minuteUsed === 0 && usage2.dayUsed === 0 ? ok('「清零今日计数」生效') : bad(`清零没生效：${json(usage2)}`);

        // 6o) 「整理」档：允许重排 + 列表化，事实必须不变
        await evalPage(`window.tinyasr.saveSettings({ llm: { model: 'stub-tidy' }, limits: { perMinute: 20, perDay: 100 } })`);
        const menuCount = await evalPage(`document.querySelectorAll('#polishMenuList .menu-item').length`);
        menuCount === 5 ? ok('「AI 修改 ▾」里有 5 档、分 3 组（文本润色 / 整理概括 / 扩写内容）') : bad('菜单里的风格数不对：' + menuCount);
        // 前面切块用例把 session.historyId 置空了，这里重新造一条，才能验证「并进同一条记录 + 风格标签」
        await evalPage(`
          (async () => {
            enterEditMode(${json(P)});
            const item = await window.tinyasr.historyAdd({ at: new Date().toISOString(), lang: 'zh-Hans', langLabel: '简体中文', text: ${json(P)} });
            session.historyId = item.id;
            await reloadHistory();
            updateButtons();
          })()
        `);
        const td = JSON.parse(await evalPage(`
          (async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            document.getElementById('polishCaret').click();
            await wait(150);
            const item = [...document.querySelectorAll('#polishMenuList .menu-item')].find((b) => b.dataset.style === 'tidy');
            const label = item ? item.textContent : '';
            if (item) item.click();
            for (let i = 0; i < 80 && polish.status === 'requesting'; i++) await wait(100);
            await wait(200);
            return JSON.stringify({
              label,
              status: polish.status,
              title: document.getElementById('polishTitle').textContent,
              preview: document.getElementById('polishBody').textContent,
              guardHidden: document.getElementById('polishGuard').hidden,
              applyText: document.getElementById('polishApply').textContent,
              editor: document.getElementById('editor').value,
            });
          })()
        `));
        td.label === '整理概括' ? ok('菜单里有「整理概括」这一档') : bad('没找到「整理概括」菜单项：' + json(td.label));
        td.status === 'done' && td.guardHidden === true
          ? ok('整理档：重排 + 列表化但事实一致 → 不报警')
          : bad(`整理档误报了：${json(td)}`);
        /^- /.test(td.preview) ? ok(`整理结果用列表体现层次（${td.preview.split('\n').length} 条）`) : bad('整理结果没有列表：' + json(td.preview));
        td.editor === P ? ok('整理预览阶段原文不动') : bad('整理预览阶段原文被改了');

        const ta = JSON.parse(await evalPage(`
          (async () => {
            document.getElementById('polishApply').click();
            await new Promise((r) => setTimeout(r, 800));
            const list = await window.tinyasr.historyList();
            const tag = document.querySelector('#histlist .hist-tag');
            return JSON.stringify({
              editor: document.getElementById('editor').value,
              style: list[0].polish && list[0].polish.style,
              tag: tag ? tag.textContent : '',
              histText: list[0].text,
            });
          })()
        `));
        ta.editor === td.preview ? ok('整理结果采用后替换编辑框') : bad('采用整理结果没写回编辑框');
        ta.style === 'tidy' && ta.tag === '整理概括' ? ok('历史记录里标成「整理概括」') : bad(`历史标签不对：${json({ style: ta.style, tag: ta.tag })}`);
        ta.histText === td.preview ? ok('整理结果并进了同一条历史记录') : bad('历史记录没同步整理结果');

        const tu = JSON.parse(await evalPage(`
          (async () => {
            document.getElementById('undoPolish').click();
            await new Promise((r) => setTimeout(r, 800));
            const list = await window.tinyasr.historyList();
            return JSON.stringify({ editor: document.getElementById('editor').value, histText: list[0].text });
          })()
        `));
        tu.editor === P && tu.histText === P ? ok('整理结果也能一键撤销回原文') : bad(`整理撤销没生效：${json(tu)}`);

        // 整理档同样要拦住「凭空多出的事实」
        await evalPage(`window.tinyasr.saveSettings({ llm: { model: 'stub-extra-fact' } })`);
        const tf = JSON.parse(await evalPage(`
          (async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            document.getElementById('polish').click();
            for (let i = 0; i < 80 && polish.status === 'requesting'; i++) await wait(100);
            await wait(200);
            const out = {
              status: polish.status,
              code: polish.result && polish.result.guard && polish.result.guard.code,
              guardText: document.getElementById('polishGuard').textContent,
              applyText: document.getElementById('polishApply').textContent,
              editor: document.getElementById('editor').value,
            };
            document.getElementById('polishDiscard').click();
            await wait(200);
            return JSON.stringify(out);
          })()
        `));
        tf.code === 'E_GUARD_FACT' && tf.applyText === '仍要采用'
          ? ok('整理档凭空多出数字 → 报警并要求二次确认')
          : bad(`整理档没拦住新事实：${json(tf)}`);
        tf.editor === P ? ok('整理档报警时原文不动') : bad('整理档报警时原文被改了');

        // 6p) 「扩写」档：必须变长，但事实一个都不许新增
        await evalPage(`window.tinyasr.saveSettings({ llm: { model: 'stub-expand' }, limits: { perMinute: 20, perDay: 100 } })`);
        const ex = JSON.parse(await evalPage(`
          (async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            document.getElementById('polishCaret').click();
            await wait(150);
            const item = [...document.querySelectorAll('#polishMenuList .menu-item')].find((b) => b.dataset.style === 'expand');
            const label = item ? item.textContent : '';
            if (item) item.click();
            for (let i = 0; i < 80 && polish.status === 'requesting'; i++) await wait(100);
            await wait(200);
            return JSON.stringify({
              label,
              status: polish.status,
              title: document.getElementById('polishTitle').textContent,
              preview: document.getElementById('polishBody').textContent,
              guardHidden: document.getElementById('polishGuard').hidden,
              ratio: polish.result && polish.result.guard && polish.result.guard.ratio,
              editor: document.getElementById('editor').value,
            });
          })()
        `));
        ex.label === '扩写' ? ok('菜单里有「扩写」这一档') : bad('没找到「扩写」菜单项：' + json(ex.label));
        ex.status === 'done' && ex.guardHidden === true
          ? ok(`扩写档：正常展开（${ex.ratio}×）不报警`)
          : bad(`扩写档误报了：${json(ex)}`);
        ex.preview.length > P.length && /^简单来说，/.test(ex.preview)
          ? ok('扩写结果确实比原文长')
          : bad('扩写结果没变长：' + json(ex.preview));
        /扩写结果/.test(ex.title) ? ok('弹窗标题写「扩写结果」') : bad('弹窗标题不对：' + ex.title);
        ex.editor === P ? ok('扩写预览阶段原文不动') : bad('扩写预览阶段原文被改了');

        const exa = JSON.parse(await evalPage(`
          (async () => {
            document.getElementById('polishApply').click();
            await new Promise((r) => setTimeout(r, 800));
            const list = await window.tinyasr.historyList();
            const tag = document.querySelector('#histlist .hist-tag');
            return JSON.stringify({
              editor: document.getElementById('editor').value,
              style: list[0].polish && list[0].polish.style,
              tag: tag ? tag.textContent : '',
              histText: list[0].text,
            });
          })()
        `));
        exa.style === 'expand' && exa.tag === '扩写' ? ok('历史记录里标成「扩写」') : bad(`扩写标签不对：${json({ style: exa.style, tag: exa.tag })}`);
        exa.histText === ex.preview ? ok('扩写结果并进了同一条历史记录') : bad('历史记录没同步扩写结果');
        const exu = JSON.parse(await evalPage(`
          (async () => {
            document.getElementById('undoPolish').click();
            await new Promise((r) => setTimeout(r, 800));
            const list = await window.tinyasr.historyList();
            return JSON.stringify({ editor: document.getElementById('editor').value, histText: list[0].text });
          })()
        `));
        exu.editor === P && exu.histText === P ? ok('扩写结果也能一键撤销回原文') : bad(`扩写撤销没生效：${json(exu)}`);

        // 扩写档：凭空多出数字 / 语言被换掉，都要拦住
        await evalPage(`window.tinyasr.saveSettings({ llm: { model: 'stub-extra-fact' } })`);
        const exf = JSON.parse(await evalPage(`
          (async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            document.getElementById('polish').click();
            for (let i = 0; i < 80 && polish.status === 'requesting'; i++) await wait(100);
            await wait(200);
            const out = {
              code: polish.result && polish.result.guard && polish.result.guard.code,
              guardText: document.getElementById('polishGuard').textContent,
              applyText: document.getElementById('polishApply').textContent,
              editor: document.getElementById('editor').value,
            };
            document.getElementById('polishDiscard').click();
            await wait(200);
            return JSON.stringify(out);
          })()
        `));
        exf.code === 'E_GUARD_FACT' && exf.applyText === '仍要采用'
          ? ok('扩写档凭空多出数字 → 报警并要求二次确认')
          : bad(`扩写档没拦住新数字：${json(exf)}`);
        exf.editor === P ? ok('扩写档报警时原文不动') : bad('扩写档报警时原文被改了');

        await evalPage(`window.tinyasr.saveSettings({ llm: { model: 'stub-english' } })`);
        const exl = JSON.parse(await evalPage(`
          (async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            document.getElementById('polish').click();
            for (let i = 0; i < 80 && polish.status === 'requesting'; i++) await wait(100);
            await wait(200);
            const out = {
              code: polish.result && polish.result.guard && polish.result.guard.code,
              guardText: document.getElementById('polishGuard').textContent,
              editor: document.getElementById('editor').value,
            };
            document.getElementById('polishDiscard').click();
            await wait(200);
            return JSON.stringify(out);
          })()
        `));
        /语言/.test(exl.guardText) ? ok('扩写档语言被换掉 → 报警') : bad(`扩写档没报语言问题：${json(exl)}`);
        exl.editor === P ? ok('语言报警时原文不动') : bad('语言报警时原文被改了');

        // 6p) 日志只记元信息：不能有正文，也不能有 Key
        const usageRaw = fs.readFileSync(path.join(userData, 'usage.json'), 'utf8');
        const logRaw = fs.readFileSync(path.join(userData, 'polish-log.jsonl'), 'utf8');
        !logRaw.includes(P.slice(0, 8)) && !usageRaw.includes(P.slice(0, 8))
          ? ok('polish-log.jsonl / usage.json 里没有正文')
          : bad('日志里出现了正文');
        !logRaw.includes(SMOKE_KEY) && !usageRaw.includes(SMOKE_KEY) ? ok('polish-log.jsonl / usage.json 里没有 Key') : bad('日志里出现了 Key');
      } finally {
        await stub.close();
      }
    }

    // 7) 会话轮换（长会话内存兜底）：直接给 Worker 发 start / audio / rotate / stop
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
