'use strict';
// 渲染进程：界面 + 麦克风采集 + 三段式字幕 + 停止后可编辑 / 一键复制 / 历史记录 / 润色。
// 识别全在 Worker 里（wasm），这里只做：把 16k / 单声道 / f32 的音频喂进去，把事件渲染成字幕。
// 润色不直接改原文：先弹出「润色中」→ 结果弹窗，用户点「采用」才写回，并且可以撤销（主进程负责真正发请求）。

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
  // 润色
  polish: $('polish'),
  polishCaret: $('polishCaret'),
  polishMenu: $('polishMenu'),
  polishMenuNote: $('polishMenuNote'),
  polishMenuList: $('polishMenuList'),
  polishModal: $('polishModal'),
  polishTitle: $('polishTitle'),
  polishTarget: $('polishTarget'),
  polishBody: $('polishBody'),
  polishGuard: $('polishGuard'),
  polishApply: $('polishApply'),
  polishDiscard: $('polishDiscard'),
  polishRetry: $('polishRetry'),
  undoPolish: $('undoPolish'),
  // 设置 / 隐私确认
  settingsModal: $('settingsModal'),
  setPreset: $('setPreset'),
  setBase: $('setBase'),
  setModel: $('setModel'),
  setKey: $('setKey'),
  setKeyState: $('setKeyState'),
  setPerMin: $('setPerMin'),
  setPerDay: $('setPerDay'),
  setUsage: $('setUsage'),
  setTest: $('setTest'),
  setTestBtn: $('setTestBtn'),
  setResetUsage: $('setResetUsage'),
  setCancel: $('setCancel'),
  setSave: $('setSave'),
  privacyModal: $('privacyModal'),
  privacyHost: $('privacyHost'),
  privacyAck: $('privacyAck'),
  privacyOk: $('privacyOk'),
  privacyCancel: $('privacyCancel'),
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
  // 润色：只在可编辑、有文本、且没有请求在跑时可点（录音中文本还在变，润色没有意义）
  const canPolish = canUse && mode === 'edit' && !busy && !!currentText() && polish.status !== 'requesting';
  ui.polish.disabled = !canPolish;
  ui.polishCaret.disabled = busy || mode !== 'edit';
  ui.polish.title = polishTitleText();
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
    // 这条记录被润色过：右上角标一个风格小标签（复制的仍是润色后的正文）
    if (it.polish && it.polish.style) {
      const tag = document.createElement('span');
      tag.className = 'hist-tag';
      tag.textContent = styleName(it.polish.style);
      meta.append(tag);
    }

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
  resetPolish(); // 开始新录音：已有的润色预览/撤销点全部作废
  exitEditMode();
  session.historyId = null;
  clearTranscript();
}

// ---------- 润色 ----------

// 预设只用来当**输入框的占位提示**，不给默认值：用哪个服务、填什么模型由用户自己决定。
const PRESETS = [
  { id: 'custom', label: '自定义', base: 'https://…/v1', model: '模型名' },
  { id: 'openai', label: 'OpenAI', base: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'deepseek', label: 'DeepSeek', base: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'doubao', label: '豆包（火山方舟）', base: 'https://ark.cn-beijing.volces.com/api/v3', model: '你的 endpoint id' },
  { id: 'ollama', label: 'Ollama（本机）', base: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
  { id: 'lmstudio', label: 'LM Studio（本机）', base: 'http://127.0.0.1:1234/v1', model: '本地模型名' },
  { id: 'llamacpp', label: 'llama.cpp（本机）', base: 'http://127.0.0.1:8080/v1', model: '本地模型名' },
];

let polishStyles = [];
let settingsCache = null;

// 润色状态机：idle → requesting → done / failed。结果只进预览，采用与否由用户点。
const polish = { status: 'idle', styleId: '', result: null, error: null, sourceHash: '', undo: null, seq: 0 };

// 32 位 FNV-1a：只用来判断「请求发出时的原文」和「现在编辑框里的」是不是同一段
function hashText(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}

function styleName(id) {
  const s = polishStyles.find((x) => x.id === id);
  return s ? s.label : id || '';
}

/** 每档的动词由主进程下发：商务 / 俏皮 / 温和 = 润色，整理 = 整理，扩写 = 扩写 */
function verbOf(id) {
  const s = polishStyles.find((x) => x.id === id);
  return (s && s.verb) || '润色';
}

function targetText() {
  const s = settingsCache;
  if (!s || !s.hasKey || !s.targetHost) return '';
  return s.isLocal ? `发送到本机服务（${s.targetHost}）` : `发送到 ${s.targetHost}`;
}

function polishTitleText() {
  const s = settingsCache;
  const where = !hasModelConfig(s) ? '还没配置 AI 模型' : s.targetHost ? targetText() : '还没填服务地址';
  return `AI 修改当前文本（${where}）`;
}

/** 服务地址 / 模型名 / Key 三样齐了才算配置完成 */
function hasModelConfig(s) {
  return !!(s && s.hasKey && s.llm && s.llm.baseURL && s.llm.model);
}

async function loadPolishConfig() {
  try {
    polishStyles = (await api.polishStyles()) || [];
  } catch {
    polishStyles = [];
  }
  await refreshSettings();
  if (!polish.styleId) {
    polish.styleId = (settingsCache && settingsCache.style) || (polishStyles[0] && polishStyles[0].id) || 'business';
  }
  renderPolishMenu();
  updateButtons();
}

/** 重新拉一次设置（含 hasKey / targetHost），润色前后都刷，按钮 tooltip 才不会过期 */
async function refreshSettings() {
  try {
    settingsCache = await api.getSettings();
  } catch {
    settingsCache = null;
  }
  return settingsCache;
}

function renderPolishMenu() {
  ui.polishMenuList.textContent = '';
  let group = '';
  for (const st of polishStyles) {
    // 分组标题只是视觉分组：选中后仍然走这一档自己的 id 和提示词
    if (st.group !== group) {
      group = st.group;
      const title = document.createElement('div');
      title.className = 'menu-group';
      title.textContent = st.groupLabel || '';
      ui.polishMenuList.append(title);
    }
    const b = document.createElement('button');
    b.className = 'menu-item' + (st.id === polish.styleId ? ' active' : '');
    b.dataset.style = st.id;
    b.textContent = st.label;
    ui.polishMenuList.append(b);
  }
  const s = settingsCache;
  if (!s || !s.hasKey) ui.polishMenuNote.textContent = '还没配置 AI 模型的 Key，先去设置里填。';
  else if (!s.llm || !s.llm.baseURL || !s.llm.model) ui.polishMenuNote.textContent = '还没填服务地址或模型名，先去设置里填。';
  else ui.polishMenuNote.textContent = `上次用的风格：${styleName(polish.styleId)}`;
}

function openPolishMenu() {
  renderPolishMenu();
  ui.polishMenu.hidden = false;
}

function closePolishMenu() {
  ui.polishMenu.hidden = true;
}

/** 润色弹窗（润色中 / 结果 / 失败三种状态都走这里重画） */
function renderPolish() {
  ui.polishTarget.textContent = targetText();

  if (polish.status === 'requesting') {
    ui.polishModal.hidden = false;
    ui.polishTitle.textContent = `${verbOf(polish.styleId)}中 · ${styleName(polish.styleId)}`;
    ui.polishBody.className = 'polish-body loading';
    ui.polishBody.textContent = '正在请求模型，原文暂时不动，可以取消…';
    ui.polishGuard.hidden = true;
    ui.polishApply.hidden = true;
    ui.polishApply.disabled = true;
    ui.polishDiscard.textContent = '取消';
    ui.polishRetry.hidden = true;
    return;
  }

  if (polish.status === 'failed') {
    const e = polish.error || {};
    ui.polishModal.hidden = false;
    ui.polishTitle.textContent = `${verbOf(polish.styleId)}失败（原文未改动）`;
    ui.polishBody.className = 'polish-body error';
    ui.polishBody.textContent = e.message || '润色失败';
    if (['E_NO_KEY', 'E_NO_CONFIG', 'E_BAD_URL', 'E_AUTH', 'E_MODEL'].includes(e.code)) {
      const go = document.createElement('button');
      go.className = 'inline-action';
      go.textContent = '去设置…';
      go.addEventListener('click', () => openSettings(''));
      ui.polishBody.append(go);
    }
    ui.polishGuard.hidden = true;
    ui.polishApply.hidden = true;
    ui.polishDiscard.textContent = '关闭';
    ui.polishRetry.hidden = !(e.code === 'E_NETWORK' || e.code === 'E_TIMEOUT');
    return;
  }

  if (polish.status === 'done' && polish.result) {
    const r = polish.result;
    const g = r.guard || { ok: true, issues: [] };
    ui.polishModal.hidden = false;
    ui.polishTitle.textContent = `${verbOf(r.styleId)}结果 · ${r.styleLabel}`;
    ui.polishBody.className = 'polish-body';
    ui.polishBody.textContent = r.text;
    if (g.ok) {
      ui.polishGuard.hidden = true;
    } else {
      ui.polishGuard.hidden = false;
      ui.polishGuard.textContent = `${g.issues.map((i) => i.label).join('；')}。默认不建议采用，确认无误再点「仍要采用」。`;
    }
    ui.polishApply.hidden = false;
    ui.polishApply.disabled = false;
    ui.polishApply.textContent = g.ok ? '采用' : '仍要采用';
    ui.polishDiscard.textContent = '放弃';
    ui.polishRetry.hidden = true;
    return;
  }

  ui.polishModal.hidden = true;
}

function resetPolish() {
  polish.status = 'idle';
  polish.result = null;
  polish.error = null;
  polish.sourceHash = '';
  polish.undo = null;
  polish.seq += 1;
  ui.undoPolish.hidden = true;
  ui.polishModal.hidden = true;
  ui.polishBody.textContent = '';
  ui.polishGuard.hidden = true;
}

async function runPolish(styleId) {
  closePolishMenu();
  const sid = styleId || polish.styleId || (polishStyles[0] && polishStyles[0].id) || 'business';
  polish.styleId = sid;
  if (mode !== 'edit') {
    toast('停止录音后才能用 AI 修改');
    return;
  }
  const text = currentText();
  if (!text) {
    toast('没有可修改的文本');
    return;
  }
  if (polish.status === 'requesting') return;

  await refreshSettings(); // 目标域名 / Key 状态都以主进程为准
  // 没配模型就只弹一个 Toast：不跳设置页、不发请求、不开弹窗
  if (!hasModelConfig(settingsCache)) {
    toast('还没配置 AI 模型：点「设置模型…」填一下服务地址、模型名和 Key');
    return;
  }

  // 先把当前文本落盘：历史记录里必须是「修改前」的原文
  if (session.historyId) await syncEdit(session.historyId, text);

  polish.result = null;
  polish.error = null;
  polish.sourceHash = hashText(text);
  polish.status = 'requesting';
  polish.seq += 1;
  const seq = polish.seq;
  renderPolish();
  updateButtons();
  setStatus(`正在润色 · ${styleName(sid)} · ${text.length} 字…`);

  let res = null;
  try {
    res = await api.polishRun({ text, styleId: sid });
  } catch (err) {
    res = { ok: false, code: 'E_BAD_RESPONSE', message: String(err && err.message ? err.message : err) };
  }
  if (seq !== polish.seq) return; // 期间被取消 / 被新请求取代

  if (res && res.ok) {
    polish.status = 'done';
    polish.result = res.result;
    if (settingsCache) settingsCache.style = sid;
    renderPolish();
    const g = res.result.guard || {};
    setStatus(
      g.ok === false
        ? `${verbOf(res.result.styleId)}完成 · ${res.result.styleLabel} · 有 ${(g.issues || []).length} 项校验提示，见弹窗`
        : `${verbOf(res.result.styleId)}完成 · ${res.result.styleLabel}${res.result.chunks > 1 ? ` · ${res.result.chunks} 段` : ''} · ${(res.result.ms / 1000).toFixed(1)}s`
    );
  } else if (res && res.code === 'E_NEED_ACK') {
    polish.status = 'idle';
    polish.error = null;
    polish.result = null;
    ui.polishModal.hidden = true;
    openPrivacyModal(sid, res.host);
    setStatus('润色前需要确认一次：文字会发到 ' + (res.host || '云端服务'));
  } else {
    polish.status = 'failed';
    polish.error = res || { code: 'E_BAD_RESPONSE', message: '润色失败' };
    renderPolish();
    setStatus('润色失败（原文未改动）：' + polish.error.message);
  }
  updateButtons();
}

/** 改字 + 带上润色元数据（original 只写第一次，polish 传 null 表示清掉风格标签） */
async function syncEditMeta(id, text, meta) {
  if (!id) return;
  try {
    await api.historyUpdate(id, text, meta);
    const it = historyItems.find((x) => x.id === id);
    if (it) {
      it.text = text;
      if (meta && typeof meta.original === 'string' && !it.original) it.original = meta.original;
      if (meta && meta.polish === null) delete it.polish;
      else if (meta && meta.polish) it.polish = meta.polish;
      renderHistory();
    }
  } catch (err) {
    setStatus('历史记录同步失败：' + (err && err.message ? err.message : err));
  }
}

async function applyPolishResult() {
  const r = polish.result;
  if (!r) return;
  const before = currentText();
  if (hashText(before) !== polish.sourceHash) {
    toast('原文已改动，请重新润色');
    return;
  }
  polish.undo = { text: before, historyId: session.historyId };
  ui.editor.value = r.text;
  await syncEditMeta(session.historyId, r.text, {
    original: before,
    polish: { style: r.styleId, model: r.model, at: new Date().toISOString() },
  });
  polish.result = null;
  polish.status = 'idle';
  polish.sourceHash = '';
  ui.polishModal.hidden = true;
  ui.undoPolish.hidden = false;
  updateButtons();
  setStatus(`已采用润色（${r.styleLabel}）· 不满意可以点「撤销润色」`);
}

async function discardPolish() {
  const wasRequesting = polish.status === 'requesting';
  polish.seq += 1; // 让还在飞的那次请求回来后直接丢弃
  if (wasRequesting) {
    try {
      await api.polishCancel();
    } catch {
      /* 已经结束了 */
    }
  }
  polish.status = 'idle';
  polish.result = null;
  polish.error = null;
  polish.sourceHash = '';
  ui.polishModal.hidden = true;
  updateButtons();
  setStatus(wasRequesting ? '已取消，原文未改动。' : '已放弃，原文未改动。');
}

async function undoAppliedPolish() {
  const u = polish.undo;
  if (!u) return;
  polish.undo = null;
  ui.undoPolish.hidden = true;
  ui.editor.value = u.text;
  await syncEditMeta(u.historyId, u.text, { polish: null });
  updateButtons();
  setStatus('已撤销润色，回到原文。');
}

// ---------- 设置 / 隐私确认 ----------

function presetOf(id) {
  return PRESETS.find((p) => p.id === id) || PRESETS[0];
}

function fillPresetOptions() {
  ui.setPreset.textContent = '';
  for (const p of PRESETS) {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.label;
    ui.setPreset.append(o);
  }
}

function applyPresetPlaceholders(id) {
  const p = presetOf(id);
  ui.setBase.placeholder = p.base;
  ui.setModel.placeholder = p.model;
}

function keyStateText(s) {
  if (!s) return '读不到设置。';
  if (!s.hasKey) {
    // 没配 Key 时不去探测系统密钥库（探测本身会碰钥匙串），文案保持中性
    return '还没配置 Key。Key 会加密保存在本机（系统没有可用密钥库时只在本次运行的内存里），不进历史记录、不进日志。';
  }
  const bits = [`已配置 ${s.masked}`];
  if (s.fromEnv) bits.push('来自环境变量 OFFLINE_ASR_LLM_KEY（这里删不掉）');
  else if (s.keySource === 'session') bits.push('只在本进程内存里（系统没有可用密钥库）');
  else if (s.keySource === 'broken') bits.push('本地密文解不开，请重新填一次');
  else bits.push('已加密保存在本机');
  return bits.join(' · ');
}

function usageText(u) {
  if (!u) return '';
  return `今日已用 ${u.dayUsed}/${u.perDay} 次，本分钟 ${u.minuteUsed}/${u.perMinute} 次，约 ${u.tokensToday} tokens。`;
}

async function refreshUsageText() {
  try {
    const u = await api.getUsage();
    if (settingsCache) settingsCache.usage = u;
    ui.setUsage.textContent = usageText(u);
  } catch {
    /* 用量读不到不影响设置 */
  }
}

async function openSettings(notice) {
  fillPresetOptions();
  let s = null;
  try {
    s = await api.getSettings();
  } catch {
    s = null;
  }
  settingsCache = s;
  const llm = (s && s.llm) || {};
  ui.setPreset.value = llm.preset || 'custom';
  applyPresetPlaceholders(ui.setPreset.value);
  ui.setBase.value = llm.baseURL || '';
  ui.setModel.value = llm.model || '';
  ui.setKey.value = '';
  ui.setKey.placeholder = s && s.hasKey ? `已保存 ${s.masked}（留空表示不改）` : 'sk-…';
  ui.setPerMin.value = (s && s.limits && s.limits.perMinute) || 6;
  ui.setPerDay.value = (s && s.limits && s.limits.perDay) || 100;
  ui.setKeyState.textContent = keyStateText(s);
  ui.setTest.textContent = notice || '';
  ui.setUsage.textContent = usageText(s && s.usage);
  ui.settingsModal.hidden = false;
  refreshUsageText();
  ui.setBase.focus();
}

async function saveSettingsModal() {
  try {
    const typed = ui.setKey.value.trim();
    if (typed) {
      const r = await api.setKey(typed);
      if (!r || !r.ok) throw new Error((r && r.message) || 'Key 保存失败');
    }
    settingsCache = await api.saveSettings({
      llm: { preset: ui.setPreset.value || 'custom', baseURL: ui.setBase.value.trim(), model: ui.setModel.value.trim() },
      limits: { perMinute: Number(ui.setPerMin.value), perDay: Number(ui.setPerDay.value) },
    });
    ui.settingsModal.hidden = true;
    renderPolishMenu();
    updateButtons();
    toast('已保存');
    setStatus(
      settingsCache && settingsCache.targetHost
        ? `润色配置已保存 · ${settingsCache.llm.model} · ${targetText()}`
        : '润色配置已保存（服务地址或模型名为空，润色仍不可用）'
    );
  } catch (err) {
    ui.setTest.textContent = '保存失败：' + (err && err.message ? err.message : err);
  }
}

async function testConnection() {
  ui.setTest.textContent = '正在测试…';
  try {
    // 先把界面上这套配置存下去，测的就是「保存后会用的那套」
    if (ui.setKey.value.trim()) await api.setKey(ui.setKey.value.trim());
    settingsCache = await api.saveSettings({
      llm: { preset: ui.setPreset.value || 'custom', baseURL: ui.setBase.value.trim(), model: ui.setModel.value.trim() },
    });
  } catch {
    /* 存不下去也让测试自己报错 */
  }
  let r = null;
  try {
    r = await api.testConnection();
  } catch (err) {
    r = { ok: false, message: String(err && err.message ? err.message : err) };
  }
  ui.setTest.textContent = `${r && r.ok ? '✓' : '✗'} ${(r && r.message) || '测试失败'}${r && r.ms ? `（${r.ms}ms）` : ''}`;
  ui.setKeyState.textContent = keyStateText(settingsCache);
  renderPolishMenu();
  updateButtons();
}

function openPrivacyModal(styleId, host) {
  ui.privacyModal.dataset.style = styleId || polish.styleId;
  ui.privacyHost.textContent = host || (settingsCache && settingsCache.targetHost) || '你配置的服务';
  ui.privacyAck.checked = false;
  ui.privacyModal.hidden = false;
}

async function confirmPrivacy() {
  const styleId = ui.privacyModal.dataset.style || polish.styleId;
  if (ui.privacyAck.checked) {
    try {
      settingsCache = await api.saveSettings({ privacyAckAt: new Date().toISOString() });
    } catch {
      /* 记不下来就下次再问 */
    }
  }
  ui.privacyModal.hidden = true;
  renderPolishMenu();
  runPolish(styleId);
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
  resetPolish();
  clearTranscript();
  session.historyId = null;
  exitEditMode();
  setStatus('已清空（历史记录不受影响）。');
});

// 编辑框：改字时同步到当前这条历史记录
ui.editor.addEventListener('input', () => {
  // 采用润色后用户又手动改字：撤销点作废，避免把用户的编辑滚掉
  if (polish.undo) {
    polish.undo = null;
    ui.undoPolish.hidden = true;
  }
  updateButtons();
  const id = session.historyId;
  if (!id) return;
  clearTimeout(editTimer);
  editTimer = setTimeout(() => syncEdit(id, currentText()), 400);
});

// ---------- 润色相关的交互 ----------

ui.polish.addEventListener('click', () => runPolish(polish.styleId));

ui.polishCaret.addEventListener('click', (ev) => {
  ev.stopPropagation();
  if (ui.polishMenu.hidden) openPolishMenu();
  else closePolishMenu();
});

ui.polishMenu.addEventListener('click', (ev) => {
  const styleBtn = ev.target.closest('button[data-style]');
  if (styleBtn) {
    runPolish(styleBtn.dataset.style);
    return;
  }
  const actBtn = ev.target.closest('button[data-act]');
  if (actBtn && actBtn.dataset.act === 'settings') {
    closePolishMenu();
    openSettings('');
  }
});

// 点菜单/模态框以外的空白处就收起来
document.addEventListener('click', (ev) => {
  if (!ui.polishMenu.hidden && !ev.target.closest('.polish-wrap')) closePolishMenu();
});

ui.polishApply.addEventListener('click', () => applyPolishResult());
ui.polishDiscard.addEventListener('click', () => discardPolish());
ui.polishRetry.addEventListener('click', () => runPolish(polish.styleId));

// Esc = 关闭润色弹窗（润色中就是取消）
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !ui.polishModal.hidden) {
    ev.preventDefault();
    discardPolish();
  }
});
ui.undoPolish.addEventListener('click', () => undoAppliedPolish());

ui.setPreset.addEventListener('change', () => applyPresetPlaceholders(ui.setPreset.value));
ui.setSave.addEventListener('click', () => saveSettingsModal());
ui.setCancel.addEventListener('click', () => {
  ui.settingsModal.hidden = true;
});
ui.setTestBtn.addEventListener('click', () => testConnection());
ui.setResetUsage.addEventListener('click', async () => {
  try {
    const u = await api.resetUsage();
    ui.setUsage.textContent = usageText(u);
    toast('今日计数已清零');
  } catch (err) {
    ui.setTest.textContent = '清零失败：' + (err && err.message ? err.message : err);
  }
});

ui.privacyOk.addEventListener('click', () => confirmPrivacy());
ui.privacyCancel.addEventListener('click', () => {
  ui.privacyModal.hidden = true;
  setStatus('已取消，原文未改动。');
});

if (api.onMenu) {
  api.onMenu((cmd) => {
    if (cmd === 'polish') runPolish(polish.styleId);
    else if (cmd === 'settings') openSettings('');
  });
}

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
  await loadPolishConfig();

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
