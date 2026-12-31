'use strict';
// 渲染进程：界面 + 麦克风采集 + 三段式字幕 + 停止后可编辑 / 一键复制 / 历史记录。
// 识别全在 Worker 里（wasm），这里只做：把 16k / 单声道 / f32 的音频喂进去，把事件渲染成字幕。

const api = window.tinyasr;

// ---------- 常量 ----------

// 只支持两种语言：中文（同一份 zh.tzf 出简体 / 繁体）和英文。
// 语言代码是模型文件里登记的代码，tinyasr 一次识别只认一种。
const MODELS = [
  { file: 'zh.tzf', label: '中文', langs: [['zh-Hans', '简体中文'], ['zh-Hant', '繁體中文']] },
  { file: 'en-ru-uk.tzf', label: 'English', langs: [['en', 'English']] },
];

const SAMPLE_RATE = 16000;
const FRAME = 640; // 40ms：tinyasr_chunk_ms() = 40
const MAX_SESSION_MS = 8 * 60 * 1000; // 会话轮换上限（见 README「已知缺陷」）
const MAX_THREADS = 4;

// ---------- DOM ----------

const $ = (id) => document.getElementById(id);
const ui = {
  engine: $('engine'),
  lang: $('lang'),
  rec: $('rec'),
  copy: $('copy'),
  clear: $('clear'),
  notice: $('notice'),
  caption: $('caption'),
  editor: $('editor'),
  paneLabel: $('paneLabel'),
  paneHint: $('paneHint'),
  histlist: $('histlist'),
  histempty: $('histempty'),
  histcount: $('histcount'),
  status: $('status'),
  modeldir: $('modeldir'),
  opendir: $('opendir'),
  toast: $('toast'),
};

// 三段式字幕的容器：原有文本（可选）/ 已定稿 / 未定稿（open）/ 未定稿尾部（tail）
const baseEl = document.createElement('span');
baseEl.id = 'base';
const frozenEl = document.createElement('span');
frozenEl.id = 'frozen';
const openEl = document.createElement('span');
openEl.id = 'open';
const tailEl = document.createElement('span');
tailEl.id = 'tail';

// ---------- 状态 ----------

const transcript = { words: [], open: [], tail: [], sessionCommitted: 0 };
let frozenDrawn = 0; // 已经画进 frozenEl 的词数（增量渲染用）

const engine = { ready: false, threads: 0, mt: false };
const recording = { on: false, ctx: null, stream: null, node: null, src: null, startedAt: 0, rotateAt: 0, lang: '', langLabel: '' };
let loadedFile = null; // 当前已加载进 wasm 的模型文件
let busy = false;
let hasModel = false;

// 文本有两种形态：录音时是只读的实时字幕（live），停止后是可直接编辑的 textarea（edit）。
let mode = 'live';

// 开始录音时编辑框里已有的文本：不清空，当成本次的前缀，新识别的词接在它后面。
let baseText = '';
// 这段新文本要并进哪条历史记录（从编辑态接着录时 = 原来那条；否则为 null，停止时新建一条）
let appendToHistoryId = null;

// 当前这段文本对应的历史记录（停止时创建；之后改字会同步改它）
const session = { historyId: null };
let historyItems = [];
let editTimer = null; // 改字的防抖计时器

// ---------- 小工具 ----------

function setStatus(text) {
  ui.status.textContent = text;
}

let toastTimer = null;
function toast(text) {
  ui.toast.textContent = text;
  ui.toast.hidden = false;
  requestAnimationFrame(() => ui.toast.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    ui.toast.classList.remove('show');
    setTimeout(() => {
      ui.toast.hidden = true;
    }, 220);
  }, 1600);
}

// 当前文本：编辑态取文本框，只读态取刚画好的字幕。首尾空白去掉（复制 / 存历史都不想要）。
function currentText() {
  if (mode === 'edit') return ui.editor.value.trim();
  // 空态那行提示语不是文本
  if (!baseText && !transcript.words.length && !transcript.open.length && !transcript.tail.length) return '';
  return ui.caption.textContent.trim();
}

function langNow() {
  const [code, file] = ui.lang.value.split('|');
  const opt = ui.lang.selectedOptions[0];
  return { code: code || '', file: file || '', label: opt ? opt.textContent : code || '' };
}

function updateButtons() {
  const canUse = engine.ready && hasModel;
  // 录音时只留「停止录音」可点：语言会被锁住
  ui.rec.disabled = busy || (!canUse && !recording.on);
  ui.lang.disabled = busy || recording.on || !canUse;
  ui.clear.disabled = busy;
  ui.copy.disabled = busy || !currentText();
}

function setBusy(on) {
  busy = on;
  updateButtons();
}

// 词序列 → 文本：join=true 表示「和上一个词连着写」（中文），否则前面补一个空格
function joinWords(words) {
  let s = '';
  for (const w of words) {
    if (s && !w.join) s += ' ';
    s += w.text;
  }
  return s;
}

function isBreak(w) {
  return w.text === '\n' || w.text === '\n\n';
}

// ---------- 字幕渲染 ----------

function makeWordNode(w, first) {
  if (isBreak(w)) return document.createTextNode(w.text);
  const prefix = !first && !w.join ? ' ' : '';
  return document.createTextNode(prefix + w.text);
}

function renderFrozen(force) {
  if (force || frozenDrawn > transcript.words.length) {
    frozenEl.textContent = '';
    frozenDrawn = 0;
  }
  if (frozenDrawn === transcript.words.length) return;
  const frag = document.createDocumentFragment();
  for (let i = frozenDrawn; i < transcript.words.length; i++) {
    frag.append(makeWordNode(transcript.words[i], i === 0 || isBreak(transcript.words[i - 1])));
  }
  frozenEl.append(frag);
  frozenDrawn = transcript.words.length;
}

// partial 不累积：每次整体替换未定稿区，避免抖动糊成一团
function renderLive() {
  const hasFrozen = transcript.words.length > 0;
  openEl.textContent = (hasFrozen && transcript.open.length && !transcript.open[0].join ? ' ' : '') + joinWords(transcript.open);
  tailEl.textContent = transcript.tail.length
    ? ((hasFrozen || transcript.open.length) && !transcript.tail[0].join ? ' ' : '') + joinWords(transcript.tail)
    : '';
}

let follow = true; // 是否跟着最新文字滚到底
ui.caption.addEventListener('scroll', () => {
  const c = ui.caption;
  follow = c.scrollTop + c.clientHeight >= c.scrollHeight - 40;
});

function ensureThreeParts() {
  const empty = $('empty');
  if (empty) empty.remove();
  if (!ui.caption.contains(frozenEl)) ui.caption.append(baseEl, frozenEl, openEl, tailEl);
}

// 继续录音时，原有文本显示在最上面（灰色），新识别的词**直接接在它末尾**（不插换行 / 空格）
function renderBase() {
  baseEl.textContent = baseText;
}

function emptyCaption() {
  const span = document.createElement('span');
  span.className = 'empty';
  span.id = 'empty';
  span.textContent = '点「开始录音」说话，文字会实时出现在这里。';
  ui.caption.textContent = '';
  ui.caption.append(span);
}

function paint() {
  if (mode === 'edit') return; // 可编辑态由 textarea 自己管，不再重画字幕
  if (!baseText && !transcript.words.length && !transcript.open.length && !transcript.tail.length) {
    emptyCaption();
    return;
  }
  ensureThreeParts();
  renderBase();
  renderFrozen(false);
  renderLive();
  if (follow) ui.caption.scrollTop = ui.caption.scrollHeight;
}

function clearTranscript() {
  transcript.words = [];
  transcript.open = [];
  transcript.tail = [];
  transcript.sessionCommitted = 0;
  frozenDrawn = 0;
  frozenEl.textContent = '';
  paint();
}

// ---------- 只读字幕 / 可编辑文本 ----------

function enterEditMode(text) {
  mode = 'edit';
  ui.caption.hidden = true;
  ui.editor.value = text;
  ui.editor.hidden = false;
  ui.paneLabel.textContent = '识别结果（可直接编辑）';
  ui.paneHint.textContent = '改完点「复制」';
  updateButtons();
}

function exitEditMode() {
  mode = 'live';
  ui.editor.hidden = true;
  ui.editor.value = '';
  ui.caption.hidden = false;
  ui.paneLabel.textContent = '实时字幕';
  ui.paneHint.textContent = '';
  updateButtons();
}

// ---------- 历史记录 ----------

function fmtTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function renderHistory() {
  ui.histlist.textContent = '';
  for (const it of historyItems) {
    const li = document.createElement('li');
    li.className = 'hist-item';
    li.dataset.id = it.id;

    const meta = document.createElement('div');
    meta.className = 'hist-meta';
    const time = document.createElement('span');
    time.textContent = fmtTime(it.at);
    const lang = document.createElement('span');
    lang.className = 'hist-lang';
    lang.textContent = it.langLabel || it.lang || '未知语言';
    meta.append(time, lang);

    const text = document.createElement('div');
    text.className = 'hist-text';
    text.textContent = it.text;

    const acts = document.createElement('div');
    acts.className = 'hist-actions';
    const cp = document.createElement('button');
    cp.className = 'link';
    cp.dataset.act = 'copy';
    cp.textContent = '复制';
    const del = document.createElement('button');
    del.className = 'link';
    del.dataset.act = 'delete';
    del.textContent = '删除';
    acts.append(cp, del);

    li.append(meta, text, acts);
    ui.histlist.append(li);
  }
  ui.histcount.textContent = historyItems.length ? `${historyItems.length} 条` : '';
  ui.histempty.hidden = historyItems.length > 0;
  ui.histlist.hidden = historyItems.length === 0;
}

async function reloadHistory() {
  try {
    historyItems = (await api.historyList()) || [];
  } catch (err) {
    historyItems = [];
    setStatus('读取历史记录失败：' + (err && err.message ? err.message : err));
  }
  renderHistory();
}

// 改字后把这条历史记录也改掉（400ms 防抖，见下面的 input 监听）
async function syncEdit(id, text) {
  try {
    await api.historyUpdate(id, text);
    const it = historyItems.find((x) => x.id === id);
    if (it && it.text !== text) {
      it.text = text;
      renderHistory();
    }
  } catch (err) {
    setStatus('历史记录同步失败：' + (err && err.message ? err.message : err));
  }
}

async function copyToClipboard(text, okText) {
  if (!text) {
    toast('没有可复制的内容');
    return false;
  }
  try {
    const r = await api.copyText(text);
    if (r && r.ok) {
      toast(okText && okText.text ? okText.text : `已复制 ${r.length} 个字符`);
      return true;
    }
    toast('复制失败');
    return false;
  } catch (err) {
    toast('复制失败');
    setStatus('复制失败：' + (err && err.message ? err.message : err));
    return false;
  }
}

// 停止录音后的收尾：进可编辑态 + 留一条历史记录
async function finishSession() {
  const text = currentText(); // 可能是「原有文本 + 换行 + 这次新识别的文本」
  const hasNew = transcript.words.length > 0 || transcript.open.length > 0 || transcript.tail.length > 0;
  const lang = recording.lang || langNow().code;
  const langLabel = recording.langLabel || langNow().label;
  const continueId = appendToHistoryId;
  baseText = ''; // 已经并进 text 了
  appendToHistoryId = null;

  if (!text) {
    exitEditMode();
    setStatus('已停止 · 这次没有识别出文字。');
    return;
  }

  enterEditMode(text);

  if (!hasNew) {
    // 一句都没识别出来：原文原样保留，历史记录也不动
    session.historyId = continueId;
    setStatus('已停止 · 这次没有新的文字，原有文本保持不变。');
    return;
  }

  try {
    // 接着原有文本录的：并进原来那条记录，避免历史里出现两条重复内容
    let item = continueId ? await api.historyUpdate(continueId, text) : null;
    if (!item) item = await api.historyAdd({ at: new Date().toISOString(), lang, langLabel, text });
    session.historyId = item && item.id ? item.id : null;
    await reloadHistory();
  } catch (err) {
    setStatus('已停止 · 文本可编辑（历史记录写入失败：' + (err && err.message ? err.message : err) + '）');
    return;
  }
  setStatus(
    continueId
      ? `已停止 · ${langLabel || lang} · 新内容已接在原有文本后面，点「复制」带走。`
      : `已停止 · ${langLabel || lang} · 文本可直接编辑，点「复制」带走。`
  );
}

// 开始一段新的识别。编辑框里已有的文本**不清空**：记成前缀，新识别的词接在它后面（换行分隔）。
function beginTranscript() {
  const fromEdit = mode === 'edit';
  baseText = fromEdit ? ui.editor.value.trimEnd() : '';
  appendToHistoryId = fromEdit ? session.historyId : null;
  exitEditMode();
  session.historyId = null;
  clearTranscript();
}

// ---------- Worker ----------

const worker = new Worker(new URL('../worker/asr.worker.js', location.href));

let pendingLoad = null; // {file, resolve, reject}
let pendingStart = null;
let pendingStop = null; // stop 的 resolve：等 Worker 把 finish 事件发完再收尾

function onWorkerMessage(ev) {
  const m = ev.data;
  switch (m.type) {
    case 'ready':
      engine.ready = true;
      engine.threads = m.threads;
      engine.mt = m.mt;
      ui.engine.textContent = `引擎：tinyasr v${m.version} · ${m.threads} 线程${m.mt ? '' : ' · 单线程'}`;
      setBusy(false);
      setStatus(
        m.reason === 'not-cross-origin-isolated'
          ? '警告：当前不是跨源隔离环境，SharedArrayBuffer 不可用，只能单线程跑。'
          : '就绪。选好语言后点「开始录音」。'
      );
      break;

    case 'loaded':
      loadedFile = m.file;
      if (pendingLoad) {
        pendingLoad.resolve(m);
        pendingLoad = null;
      }
      break;

    case 'started':
      transcript.sessionCommitted = 0;
      if (pendingStart) {
        pendingStart.resolve(m);
        pendingStart = null;
      }
      break;

    case 'events':
      for (const e of m.ev) applyEvent(e);
      paint();
      break;

    case 'rotated':
      // 会话已轮换：新 session 的 commit 从空开始，时间戳在 Worker 里已经加上偏移
      transcript.sessionCommitted = 0;
      break;

    case 'stopped':
      if (pendingStop) {
        const done = pendingStop;
        pendingStop = null;
        done();
      }
      break;

    case 'error':
      setBusy(false);
      setStatus('出错：' + m.text.split('\n')[0]);
      console.error(m.text);
      if (pendingLoad) {
        pendingLoad.reject(new Error(m.text));
        pendingLoad = null;
      }
      if (pendingStart) {
        pendingStart.reject(new Error(m.text));
        pendingStart = null;
      }
      if (pendingStop) {
        const done = pendingStop;
        pendingStop = null;
        done();
      }
      break;

    default:
      break;
  }
}

worker.onmessage = onWorkerMessage;
worker.onerror = (e) => {
  setStatus('Worker 启动失败：' + (e.message || '未知错误'));
  console.error(e);
};

function applyEvent(e) {
  if (e.type === 'commit') {
    transcript.words.push(...e.words);
    transcript.sessionCommitted += e.words.length;
    transcript.open = [];
    transcript.tail = [];
  } else if (e.type === 'replace') {
    // tinypar 打开时 finish 会用全上下文结果替换「本会话」已定稿的词
    const keep = Math.max(0, transcript.words.length - transcript.sessionCommitted);
    transcript.words = transcript.words.slice(0, keep).concat(e.words);
    transcript.sessionCommitted = e.words.length;
    transcript.open = [];
    transcript.tail = [];
  } else if (e.type === 'partial') {
    transcript.open = e.open || [];
    transcript.tail = e.tail || [];
  }
  // eou（断句点）骨架阶段不画
}

function loadModel(file) {
  if (loadedFile === file) return Promise.resolve();
  const url = new URL(`../models/${file}`, location.href).href;
  return new Promise((resolve, reject) => {
    pendingLoad = { file, resolve, reject };
    setBusy(true);
    setStatus(`正在加载模型 ${file}（首次约 0.5–2 秒，常驻内存约 110MB）…`);
    worker.postMessage({ type: 'load', file, url });
  });
}

function startSession(lang) {
  return new Promise((resolve, reject) => {
    pendingStart = { resolve, reject };
    worker.postMessage({ type: 'start', lang });
  });
}

// 等 Worker 把 finish 产生的事件吐完（events 排在 stopped 之前），再切到编辑态
function stopWorker() {
  return new Promise((resolve) => {
    pendingStop = resolve;
    worker.postMessage({ type: 'stop' });
    setTimeout(() => {
      if (pendingStop) {
        const done = pendingStop;
        pendingStop = null;
        done();
      }
    }, 3000);
  });
}

// ---------- 麦克风 / 录音 ----------

async function startRecording() {
  const { code: lang, file, label } = langNow();
  if (!lang || !file) return;
  setBusy(true);
  try {
    await loadModel(file);

    if (api && api.ensureMic) {
      const mic = await api.ensureMic();
      if (!mic.granted) throw new Error('麦克风权限被拒绝（' + (mic.status || 'denied') + '）');
    }

    // 关掉浏览器的三件套：模型是按未处理的原始音频训练的
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
    });

    const ctx = new AudioContext();
    await ctx.audioWorklet.addModule(new URL('recorder-worklet.js', location.href).href);
    const node = new AudioWorkletNode(ctx, 'capture', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: 'explicit',
      processorOptions: { target: SAMPLE_RATE, frame: FRAME },
    });
    node.port.onmessage = (e) => worker.postMessage({ type: 'audio', x: e.data }, [e.data.buffer]);

    const src = ctx.createMediaStreamSource(stream);
    const mute = ctx.createGain(); // worklet 必须连到 destination 才会被拉数据，音量给 0 免得回放
    mute.gain.value = 0;
    src.connect(node);
    node.connect(mute);
    mute.connect(ctx.destination);
    await ctx.resume();

    await startSession(lang);

    // 新的一段从空白开始，但编辑框里已有文字时会保留下来接在后面（见 beginTranscript）
    beginTranscript();

    recording.on = true;
    recording.ctx = ctx;
    recording.stream = stream;
    recording.node = node;
    recording.src = src;
    recording.startedAt = performance.now();
    recording.rotateAt = recording.startedAt + MAX_SESSION_MS;
    recording.lang = lang;
    recording.langLabel = label;

    ui.rec.textContent = '停止录音';
    ui.rec.classList.add('recording');
    setBusy(false);
    setStatus(`正在录音 · ${label} · ${ctx.sampleRate}Hz → 16kHz`);
  } catch (err) {
    setBusy(false);
    setStatus('启动失败：' + (err && err.message ? err.message : err));
    await teardownAudio();
  }
}

async function stopRecording() {
  if (!recording.on) return;
  recording.on = false;
  await teardownAudio();
  ui.rec.textContent = '开始录音';
  ui.rec.classList.remove('recording');
  setBusy(true);
  setStatus('正在收尾…');
  await stopWorker();
  setBusy(false);
  await finishSession();
}

async function teardownAudio() {
  try {
    if (recording.node) recording.node.port.onmessage = null;
    if (recording.stream) recording.stream.getTracks().forEach((t) => t.stop());
    if (recording.ctx) await recording.ctx.close();
  } catch {
    /* 关掉就行 */
  }
  recording.ctx = null;
  recording.stream = null;
  recording.node = null;
  recording.src = null;
}

// 长会话轮换：慢设备上实时会话的内存只涨不落，到点收尾重开
setInterval(() => {
  if (!recording.on) return;
  if (performance.now() >= recording.rotateAt) {
    recording.rotateAt += MAX_SESSION_MS;
    worker.postMessage({ type: 'rotate' });
  }
}, 5000);

// ---------- 事件绑定 ----------

ui.rec.addEventListener('click', () => (recording.on ? stopRecording() : startRecording()));

ui.copy.addEventListener('click', async () => {
  const text = currentText();
  if (!text) {
    toast('没有可复制的内容');
    return;
  }
  // 先落盘再复制：历史记录里必须是改完的版本
  if (mode === 'edit' && session.historyId) await syncEdit(session.historyId, text);
  if (await copyToClipboard(text)) setStatus('已复制到剪贴板。');
});

ui.clear.addEventListener('click', () => {
  baseText = '';
  appendToHistoryId = null;
  clearTranscript();
  session.historyId = null;
  exitEditMode();
  setStatus('已清空（历史记录不受影响）。');
});

// 编辑框：改字时同步到当前这条历史记录
ui.editor.addEventListener('input', () => {
  updateButtons();
  const id = session.historyId;
  if (!id) return;
  clearTimeout(editTimer);
  editTimer = setTimeout(() => syncEdit(id, currentText()), 400);
});

ui.histlist.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button[data-act]');
  if (!btn) return;
  const li = btn.closest('.hist-item');
  const item = historyItems.find((x) => x.id === (li && li.dataset.id));
  if (!item) return;

  if (btn.dataset.act === 'copy') {
    if (await copyToClipboard(item.text)) setStatus(`已复制历史记录（${fmtTime(item.at)}）。`);
  } else if (btn.dataset.act === 'delete') {
    try {
      await api.historyRemove(item.id);
      if (session.historyId === item.id) session.historyId = null;
      historyItems = historyItems.filter((x) => x.id !== item.id);
      renderHistory();
      toast('已删除这条记录');
    } catch (err) {
      setStatus('删除失败：' + (err && err.message ? err.message : err));
    }
  }
});

ui.opendir.addEventListener('click', () => api.openModelDir());

// ---------- 启动 ----------

function showMissing(list, dir) {
  ui.notice.textContent = '';
  const title = document.createElement('div');
  title.className = 'notice-title';
  title.textContent = `缺 ${list.length} 个模型文件，对应功能用不了：`;
  const ul = document.createElement('ul');
  for (const item of list) {
    const li = document.createElement('li');
    li.textContent = item;
    ul.append(li);
  }
  const how = document.createElement('div');
  how.className = 'notice-how';
  how.append(document.createTextNode('把这些文件放进 '));
  const code = document.createElement('code');
  code.textContent = dir;
  how.append(code, document.createTextNode('，或在本项目根目录运行 '));
  const cmd = document.createElement('code');
  cmd.textContent = 'npm run models';
  how.append(cmd, document.createTextNode(' 自动下载。'));
  ui.notice.append(title, ul, how);
  ui.notice.hidden = false;
}

function buildLangOptions(present) {
  ui.lang.textContent = '';
  for (const m of MODELS) {
    if (!present.has(m.file)) continue;
    const group = document.createElement('optgroup');
    group.label = `${m.label} · ${m.file}`;
    for (const [code, name] of m.langs) {
      const o = document.createElement('option');
      o.value = `${code}|${m.file}`;
      o.textContent = name;
      group.append(o);
    }
    ui.lang.append(group);
  }
  // 默认简体中文
  const preferred = [...ui.lang.options].find((o) => o.value.startsWith('zh-Hans|'));
  if (preferred) ui.lang.value = preferred.value;
  return ui.lang.options.length > 0;
}

async function boot() {
  emptyCaption();
  updateButtons();
  await reloadHistory();

  let info;
  try {
    info = await api.getModelsInfo();
  } catch (err) {
    setStatus('读取模型目录失败：' + err.message);
    return;
  }
  ui.modeldir.textContent = info.dir;
  const present = new Set(info.files.map((f) => f.name));

  // 缺什么就明确列出什么（不因为只支持两种语言就把模型写死）
  const missing = [];
  for (const m of MODELS) {
    if (!present.has(m.file)) missing.push(`${m.file}（${m.label}）`);
  }
  const needVad = !present.has('silero_vad.onnx');
  if (needVad) missing.push('silero_vad.onnx（VAD，必需，没有它任何识别都跑不了）');
  if (missing.length) showMissing(missing, info.dir);

  hasModel = buildLangOptions(present);
  if (!hasModel || needVad) {
    ui.engine.textContent = '引擎：未启动（缺模型文件）';
    setStatus(needVad ? '缺静音检测模型 silero_vad.onnx，无法启动识别引擎。' : '缺识别模型包（.tzf），无法启动识别引擎。');
    setBusy(false);
    return;
  }

  setStatus('正在初始化 wasm…');
  worker.postMessage({
    type: 'init',
    wasmUrl: new URL('../wasm/tinyasr.wasm', location.href).href,
    mtUrl: new URL('../wasm/tinyasr-mt.wasm', location.href).href,
    vadUrl: new URL('../models/silero_vad.onnx', location.href).href,
    paraUrl: present.has('tinypar.tpar') ? new URL('../models/tinypar.tpar', location.href).href : null,
    threads: Math.min(MAX_THREADS, navigator.hardwareConcurrency || 2),
  });
}

boot();
