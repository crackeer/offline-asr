'use strict';
// 润色相关的配置与用量：
// - userData/settings.json：服务地址 / 模型 / 上次风格 / 限额 / 外发确认时间（**不含 Key**）
// - userData/usage.json：限流计数（只有时间戳与字符数，**不含文本**）
// - userData/polish-log.jsonl：每次调用的元信息（不含正文，且不含 Key）
// 写盘套路和 history.js 一致：串行队列 + 先写临时文件再 rename。

const { app } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_PER_MINUTE = 30; // 设置里能填的上限
const MAX_PER_DAY = 1000;
const LOG_MAX_BYTES = 2 * 1024 * 1024; // polish-log.jsonl 超过 2MB 就轮转

const DEFAULT_SETTINGS = {
  llm: { baseURL: '', model: '', preset: 'custom', timeoutMs: 30000 },
  style: 'business',
  privacyAckAt: '',
  limits: { perMinute: 6, perDay: 100 },
};

// ---------- 配置 ----------

let cache = null;
let queue = Promise.resolve();

function file() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function enqueue(fn) {
  const run = queue.then(fn);
  queue = run.then(
    () => {},
    () => {}
  );
  return run;
}

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function intIn(v, lo, hi, fallback) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

function str(v, max) {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

/** 只认识这些字段，别的字段一律丢掉（渲染进程递上来的东西不可信） */
function normalize(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const llm = src.llm && typeof src.llm === 'object' ? src.llm : {};
  const limits = src.limits && typeof src.limits === 'object' ? src.limits : {};
  return {
    llm: {
      baseURL: str(llm.baseURL, 500).trim(),
      model: str(llm.model, 200).trim(),
      preset: str(llm.preset, 40) || 'custom',
      timeoutMs: intIn(llm.timeoutMs, 3000, 120000, DEFAULT_SETTINGS.llm.timeoutMs),
    },
    style: str(src.style, 40) || DEFAULT_SETTINGS.style,
    privacyAckAt: str(src.privacyAckAt, 40),
    limits: {
      perMinute: intIn(limits.perMinute, 1, MAX_PER_MINUTE, DEFAULT_SETTINGS.limits.perMinute),
      perDay: intIn(limits.perDay, 1, MAX_PER_DAY, DEFAULT_SETTINGS.limits.perDay),
    },
  };
}

async function readAll() {
  if (cache) return cache;
  try {
    cache = normalize(JSON.parse(await fs.readFile(file(), 'utf8')));
  } catch {
    cache = clone(DEFAULT_SETTINGS);
  }
  return cache;
}

async function writeJson(f, data, mode) {
  await fs.mkdir(path.dirname(f), { recursive: true });
  const tmp = `${f}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode });
  await fs.rename(tmp, f);
}

function get() {
  return enqueue(async () => clone(await readAll()));
}

/** 局部更新：llm / limits 都是浅合并，其余字段整体替换 */
function save(patch) {
  return enqueue(async () => {
    const cur = await readAll();
    const p = patch && typeof patch === 'object' ? patch : {};
    const next = normalize({
      ...cur,
      ...p,
      llm: { ...cur.llm, ...(p.llm && typeof p.llm === 'object' ? p.llm : {}) },
      limits: { ...cur.limits, ...(p.limits && typeof p.limits === 'object' ? p.limits : {}) },
    });
    cache = next;
    await writeJson(file(), next, 0o644);
    return clone(next);
  });
}

// ---------- 用量 / 限流 ----------

let usageCache = null;
let usageQueue = Promise.resolve();

function usageFile() {
  return path.join(app.getPath('userData'), 'usage.json');
}

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function pruneUsage(events) {
  const cut = Math.min(Date.now() - 24 * 3600 * 1000, startOfToday());
  return events.filter((e) => e && typeof e.at === 'number' && e.at >= cut).slice(-500);
}

async function readUsage() {
  if (usageCache) return usageCache;
  try {
    const data = JSON.parse(await fs.readFile(usageFile(), 'utf8'));
    usageCache = { events: pruneUsage(Array.isArray(data && data.events) ? data.events : []) };
  } catch {
    usageCache = { events: [] };
  }
  return usageCache;
}

function enqueueUsage(fn) {
  const run = usageQueue.then(fn);
  usageQueue = run.then(
    () => {},
    () => {}
  );
  return run;
}

function summarize(events, limits) {
  const now = Date.now();
  const dayStart = startOfToday();
  const lastMinute = events.filter((e) => e.at > now - 60000);
  const today = events.filter((e) => e.at >= dayStart);
  const tokensToday = today.reduce((n, e) => n + (Number(e.tokens) || 0), 0);
  const oldestMinute = lastMinute.length ? Math.min(...lastMinute.map((e) => e.at)) : 0;
  const retryAfterSec = lastMinute.length >= limits.perMinute ? Math.max(1, Math.ceil((oldestMinute + 60000 - now) / 1000)) : 0;
  return {
    perMinute: limits.perMinute,
    perDay: limits.perDay,
    minuteUsed: lastMinute.length,
    dayUsed: today.length,
    tokensToday,
    retryAfterSec,
    remainingDay: Math.max(0, limits.perDay - today.length),
  };
}

function getUsage() {
  return enqueueUsage(async () => {
    const { events } = await readUsage();
    const st = await readAll();
    return summarize(events, st.limits);
  });
}

/** 超限时给出可直接展示的中文文案与等待秒数 */
function checkLimit() {
  return enqueueUsage(async () => {
    const { events } = await readUsage();
    const st = await readAll();
    const s = summarize(events, st.limits);
    if (s.minuteUsed >= st.limits.perMinute) {
      return { ok: false, retryAfterSec: s.retryAfterSec, message: `太频繁了，${s.retryAfterSec} 秒后再试（每分钟最多 ${st.limits.perMinute} 次）` };
    }
    if (s.dayUsed >= st.limits.perDay) {
      return { ok: false, retryAfterSec: 0, message: `今天已经用满 ${st.limits.perDay} 次了，明天再润色` };
    }
    return { ok: true, retryAfterSec: 0, message: '' };
  });
}

function recordUsage(input) {
  return enqueueUsage(async () => {
    const { events } = await readUsage();
    events.push({
      at: Date.now(),
      charsIn: intIn(input && input.charsIn, 0, 1000000, 0),
      charsOut: intIn(input && input.charsOut, 0, 1000000, 0),
      tokens: intIn(input && input.tokens, 0, 10000000, 0),
    });
    usageCache = { events: pruneUsage(events) };
    await writeJson(usageFile(), usageCache, 0o644);
    const st = await readAll();
    return summarize(usageCache.events, st.limits);
  });
}

function resetUsage() {
  return enqueueUsage(async () => {
    usageCache = { events: [] };
    await writeJson(usageFile(), usageCache, 0o644);
    const st = await readAll();
    return summarize(usageCache.events, st.limits);
  });
}

// ---------- 调用日志（绝不记正文） ----------

function logFile() {
  return path.join(app.getPath('userData'), 'polish-log.jsonl');
}

function appendPolishLog(entry) {
  return enqueue(async () => {
    const line = `${JSON.stringify({
      at: new Date().toISOString(),
      host: str(entry.host, 120),
      model: str(entry.model, 200),
      style: str(entry.style, 40),
      chunks: intIn(entry.chunks, 0, 999, 0),
      charsIn: intIn(entry.charsIn, 0, 1000000, 0),
      charsOut: intIn(entry.charsOut, 0, 1000000, 0),
      ms: intIn(entry.ms, 0, 3600000, 0),
      ok: !!entry.ok,
      code: str(entry.code, 40),
    })}\n`;
    const f = logFile();
    try {
      const st = await fs.stat(f).catch(() => null);
      if (st && st.size > LOG_MAX_BYTES) await fs.writeFile(f, '', 'utf8');
      await fs.appendFile(f, line, 'utf8');
    } catch {
      /* 日志写不进去不影响主流程 */
    }
  });
}

module.exports = {
  get,
  save,
  file,
  usageFile,
  logFile,
  getUsage,
  checkLimit,
  recordUsage,
  resetUsage,
  appendPolishLog,
  DEFAULT_SETTINGS,
};
