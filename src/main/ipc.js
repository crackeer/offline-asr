'use strict';
// 主进程的 IPC：模型目录信息、打开模型目录、macOS 麦克风权限、复制到剪贴板、历史记录、润色。
// 单独一个文件是为了让 tools/smoke-electron.js 能复用同一套 handler（它不经过 main.js）。

const { ipcMain, shell, systemPreferences, clipboard } = require('electron');

const models = require('./models');
const history = require('./history');
const styles = require('./styles');
const settings = require('./settings');
const secrets = require('./secrets');
const llm = require('./llm');
const polish = require('./polish');

/** 统一的失败返回：渲染进程只看 code + message，原文一律不动 */
function fail(code, message, extra) {
  return { ok: false, code, message, ...(extra || {}) };
}

// 同一时刻只允许一个润色请求（E_BUSY）
let inflight = null;

async function settingsView() {
  const st = await settings.get();
  const keyState = await secrets.status();
  let target = null;
  try {
    const info = llm.normalizeBaseURL(st.llm.baseURL);
    target = { host: info.host, isLocal: info.isLocal };
  } catch {
    target = null; // 还没填 / 填了个不合法的地址
  }
  const usage = await settings.getUsage();
  return {
    llm: { baseURL: st.llm.baseURL, model: st.llm.model, preset: st.llm.preset, timeoutMs: st.llm.timeoutMs },
    style: st.style,
    limits: { ...st.limits },
    privacyAckAt: st.privacyAckAt,
    hasKey: keyState.hasKey,
    masked: keyState.masked,
    keySource: keyState.source,
    fromEnv: keyState.fromEnv,
    canClear: keyState.canClear,
    encryptionAvailable: keyState.encryptionAvailable,
    targetHost: target ? target.host : '',
    isLocal: target ? target.isLocal : false,
    usage,
  };
}

/**
 * 润色：配置检查 → 限额 → 切块 → 逐块请求 → 清洗 + 校验。
 * 任何失败都返回 {ok:false, code, message}，绝不写历史、绝不改原文。
 */
async function runPolish(input) {
  if (inflight) return fail('E_BUSY', '上一次还在处理，先等一下');

  const text = typeof (input && input.text) === 'string' ? input.text.trim() : '';
  if (!text) return fail('E_EMPTY', '没有可润色的文本');
  if (text.length > polish.MAX_INPUT_CHARS) {
    return fail('E_TOO_LONG', `文本太长（${text.length} 字），单次最多 ${polish.MAX_INPUT_CHARS} 字，请先分成两次`);
  }

  const st = await settings.get();
  const styleId = styles.has(input && input.styleId) ? input.styleId : st.style;
  const style = styles.byId(styleId);

  let info;
  try {
    info = llm.normalizeBaseURL(st.llm.baseURL);
  } catch (err) {
    return fail(err.code || 'E_BAD_URL', err.message);
  }
  const model = String(st.llm.model || '').trim();
  if (!model) return fail('E_NO_CONFIG', '还没填模型名，去「设置模型…」里填一个');

  const keyInfo = await secrets.getKey();
  if (!keyInfo.key) return fail('E_NO_KEY', '还没配置 API Key', { host: info.host });

  // 云端地址首次调用前必须知情确认；回环地址视为不出本机
  if (!info.isLocal && !st.privacyAckAt) {
    return fail('E_NEED_ACK', `润色会把文字发送到 ${info.host}`, { host: info.host });
  }

  const limit = await settings.checkLimit();
  if (!limit.ok) return fail('E_RATE_LIMIT', limit.message, { retryAfterSec: limit.retryAfterSec });

  const chunks = polish.chunkText(text, polish.CHUNK_CHARS);
  if (chunks.length > polish.MAX_CHUNKS) {
    return fail('E_TOO_LONG', `文本需要切成 ${chunks.length} 段，超过上限 ${polish.MAX_CHUNKS} 段，请先分成两次`);
  }

  const ctrl = new AbortController();
  inflight = { ctrl };
  const t0 = Date.now();
  let charsOut = 0;
  let tokens = polish.estimateTokens(text);

  try {
    const outputs = [];
    for (const chunk of chunks) {
      const r = await llm.chatCompletions({
        base: info.base,
        apiKey: keyInfo.key,
        model,
        messages: polish.buildMessages(chunk, styleId),
        temperature: style.temperature,
        maxTokens: polish.maxTokensFor(chunk),
        timeoutMs: st.llm.timeoutMs,
        signal: ctrl.signal,
      });
      outputs.push(r.text);
      charsOut += r.text.length;
      tokens += (r.usage && Number(r.usage.completion_tokens)) || polish.estimateTokens(r.text);
    }

    const joined = polish.joinPolished(chunks, outputs);
    if (!joined.trim()) {
      await settings.appendPolishLog({ host: info.host, model, style: styleId, chunks: chunks.length, charsIn: text.length, ms: Date.now() - t0, ok: false, code: 'E_EMPTY' });
      return fail('E_EMPTY', '模型没返回内容，原文未改动');
    }
    if (polish.isRefusal(joined)) {
      await settings.appendPolishLog({ host: info.host, model, style: styleId, chunks: chunks.length, charsIn: text.length, charsOut: joined.length, ms: Date.now() - t0, ok: false, code: 'E_REFUSAL' });
      return fail('E_REFUSAL', '模型拒绝处理这段文本，原文未改动');
    }

    const guard = polish.validate(text, joined, styleId);
    const ms = Date.now() - t0;

    await settings.recordUsage({ charsIn: text.length, charsOut: joined.length, tokens });
    // 记住上次风格（只改 style，不动别的配置）
    if (st.style !== styleId) await settings.save({ style: styleId });
    await settings.appendPolishLog({
      host: info.host,
      model,
      style: styleId,
      chunks: chunks.length,
      charsIn: text.length,
      charsOut: joined.length,
      ms,
      ok: true,
      code: guard.ok ? '' : guard.code,
    });

    return {
      ok: true,
      result: {
        text: joined,
        styleId,
        styleLabel: style.label,
        model,
        host: info.host,
        isLocal: info.isLocal,
        chunks: chunks.length,
        ms,
        estTokens: { in: polish.estimateTokens(text), out: polish.estimateTokens(joined) },
        guard,
      },
    };
  } catch (err) {
    const code = (err && err.code) || 'E_BAD_RESPONSE';
    const message = err && err.message ? err.message : '润色请求失败';
    await settings.appendPolishLog({
      host: info.host,
      model,
      style: styleId,
      chunks: chunks.length,
      charsIn: text.length,
      charsOut,
      ms: Date.now() - t0,
      ok: false,
      code,
    });
    return fail(code, message);
  } finally {
    inflight = null;
  }
}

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
  ipcMain.handle('history:update', (_e, id, text, meta) =>
    history.update(String(id || ''), typeof text === 'string' ? text : '', meta)
  );
  ipcMain.handle('history:remove', (_e, id) => history.remove(String(id || '')));
  ipcMain.handle('history:file', () => history.file());

  // ---------- 润色 ----------

  ipcMain.handle('polish:styles', () => styles.list());
  ipcMain.handle('polish:run', (_e, input) => runPolish(input || {}));
  ipcMain.handle('polish:cancel', () => {
    if (!inflight) return { ok: false, code: 'E_IDLE' };
    inflight.ctrl.abort();
    return { ok: true };
  });

  // ---------- 设置（永远不含明文 Key） ----------

  ipcMain.handle('settings:get', () => settingsView());

  ipcMain.handle('settings:save', async (_e, patch) => {
    const p = patch && typeof patch === 'object' ? patch : {};
    // 只透传认识的字段；llm 是**局部**更新（只改传上来的那几个），否则一次改模型名会把地址清空
    const clean = {};
    if (p.llm && typeof p.llm === 'object') {
      clean.llm = {};
      for (const k of ['baseURL', 'model', 'preset']) {
        if (p.llm[k] !== undefined) clean.llm[k] = String(p.llm[k] == null ? '' : p.llm[k]);
      }
    }
    if (p.limits && typeof p.limits === 'object') {
      clean.limits = {};
      if (p.limits.perMinute !== undefined) clean.limits.perMinute = p.limits.perMinute;
      if (p.limits.perDay !== undefined) clean.limits.perDay = p.limits.perDay;
    }
    if (typeof p.style === 'string') clean.style = p.style;
    if (typeof p.privacyAckAt === 'string') clean.privacyAckAt = p.privacyAckAt;
    await settings.save(clean);
    return settingsView();
  });

  ipcMain.handle('settings:set-key', async (_e, key) => {
    try {
      await secrets.setKey(typeof key === 'string' ? key : '');
      return { ok: true, ...(await settingsView()) };
    } catch (err) {
      return { ok: false, message: String(err && err.message ? err.message : err) };
    }
  });

  ipcMain.handle('settings:clear-key', async () => {
    await secrets.clearKey();
    return { ok: true, ...(await settingsView()) };
  });

  ipcMain.handle('settings:test', async () => {
    const st = await settings.get();
    let info;
    try {
      info = llm.normalizeBaseURL(st.llm.baseURL);
    } catch (err) {
      return { ok: false, code: err.code || 'E_BAD_URL', message: err.message, ms: 0 };
    }
    const model = String(st.llm.model || '').trim();
    if (!model) return { ok: false, code: 'E_NO_CONFIG', message: '先填模型名再测试', ms: 0 };
    const keyInfo = await secrets.getKey();
    if (!keyInfo.key) return { ok: false, code: 'E_NO_KEY', message: '还没配置 API Key', ms: 0 };
    const r = await llm.testConnection({
      base: info.base,
      apiKey: keyInfo.key,
      model,
      timeoutMs: Math.min(st.llm.timeoutMs, 20000),
    });
    return { ...r, host: info.host, isLocal: info.isLocal };
  });

  ipcMain.handle('usage:get', () => settings.getUsage());
  ipcMain.handle('usage:reset', async () => {
    await settings.resetUsage();
    return settings.getUsage();
  });
}

module.exports = { setupIpc };
