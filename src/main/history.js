'use strict';
// 历史记录：每段转写会话结束（停止录音）后留一条，存在 userData/history.json。
// 只有几百条小文本，单个 json 就够；写入串行化 + 先写临时文件再 rename，避免写到一半留下坏文件。

const { app } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_ITEMS = 200; // 只留最近 200 条，文件不会无限长大
const MAX_TEXT = 50000; // 单条文本上限（约 5 万字符），防止一条超长记录把文件撑爆

let cache = null; // 内存里就是磁盘的内容，读一次以后直接用
let queue = Promise.resolve(); // 所有写操作排队，避免并发 rename 互相踩

function file() {
  return path.join(app.getPath('userData'), 'history.json');
}

function isItem(it) {
  return it && typeof it.id === 'string' && typeof it.text === 'string' && typeof it.at === 'string';
}

function clip(text) {
  const s = typeof text === 'string' ? text : '';
  return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) : s;
}

async function readAll() {
  if (cache) return cache;
  try {
    const data = JSON.parse(await fs.readFile(file(), 'utf8'));
    // 文件被手改坏 / 版本不对时不要让整个应用起不来，能用的条目留着
    cache = Array.isArray(data) ? data.filter(isItem) : [];
  } catch {
    cache = [];
  }
  return cache;
}

async function persist() {
  const f = file();
  await fs.mkdir(path.dirname(f), { recursive: true });
  const tmp = `${f}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(cache, null, 2), 'utf8');
  await fs.rename(tmp, f);
}

// 串行执行：读改写都在同一条链上，不会丢更新
function enqueue(fn) {
  const run = queue.then(fn);
  queue = run.then(
    () => {},
    () => {}
  );
  return run;
}

/** 最新的在前 */
function list() {
  return enqueue(async () => (await readAll()).map((it) => ({ ...it })));
}

/** @param {{at?:string, lang?:string, langLabel?:string, text:string}} input */
function add(input) {
  return enqueue(async () => {
    const all = await readAll();
    const item = {
      id: crypto.randomUUID(),
      at: typeof input.at === 'string' && input.at ? input.at : new Date().toISOString(),
      lang: typeof input.lang === 'string' ? input.lang : '',
      langLabel: typeof input.langLabel === 'string' ? input.langLabel : '',
      text: clip(input.text),
    };
    all.unshift(item);
    if (all.length > MAX_ITEMS) all.length = MAX_ITEMS;
    await persist();
    return { ...item };
  });
}

/**
 * 用户停止后手工改字 / 采用润色：覆盖这条记录的文本。
 * meta 是可选的润色元数据（isItem 不校验它们，旧文件照读）：
 *   original：第一次润色前的原文，只在第一次采用时写入，供「对比原文 / 回滚」；
 *   polish：{style, model, at}，传 null 表示撤销/清掉风格标签。
 */
function update(id, text, meta) {
  return enqueue(async () => {
    const all = await readAll();
    const it = all.find((x) => x.id === id);
    if (!it) return null;
    it.text = clip(text);
    if (meta && typeof meta === 'object') {
      if (typeof meta.original === 'string' && meta.original && !it.original) {
        it.original = clip(meta.original);
      }
      if (meta.polish === null) {
        delete it.polish;
      } else if (meta.polish && typeof meta.polish === 'object') {
        it.polish = {
          style: typeof meta.polish.style === 'string' ? meta.polish.style : '',
          model: typeof meta.polish.model === 'string' ? meta.polish.model : '',
          at: typeof meta.polish.at === 'string' ? meta.polish.at : new Date().toISOString(),
        };
      }
    }
    await persist();
    return { ...it };
  });
}

function remove(id) {
  return enqueue(async () => {
    const all = await readAll();
    const i = all.findIndex((x) => x.id === id);
    if (i < 0) return false;
    all.splice(i, 1);
    await persist();
    return true;
  });
}

module.exports = { list, add, update, remove, file };
