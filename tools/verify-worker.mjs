#!/usr/bin/env node
// 在 Node 里直接跑「真正的」src/worker/asr.worker.js（不改一行代码），只为它补上浏览器 Worker 的
// 几个全局（self / postMessage / onmessage / app:// 的 fetch）。
// 目的：确认 Worker 里的 wasm 加载、模型加载、session 建立、事件回传这条链路是通的。
// AudioWorklet / 麦克风不在这里验证（见 tools/smoke-electron.js）。
//
//   node tools/verify-worker.mjs [/path/to/16k.wav]

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const wav = process.argv[2] || null;

const roots = {
  workerScript: path.join(root, 'src', 'worker', 'asr.worker.js'),
  harness: path.join(os.tmpdir(), 'tinyasr-worker-harness.cjs'),
  wasm: path.join(root, 'resources', 'wasm'),
  models: path.resolve(process.env.TINYASR_MODEL_DIR || path.join(root, 'models')),
};

fs.writeFileSync(
  roots.harness,
  `
'use strict';
const { parentPort } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const R = ${JSON.stringify(roots)};

// 浏览器 Worker 全局的垫片
globalThis.self = globalThis;
globalThis.crossOriginIsolated = false;      // Node 里没有跨源隔离，多线程路径会自然跳过
globalThis.postMessage = (m) => parentPort.postMessage(m);
globalThis.onmessage = null;

// app://<host>/<dir>/... 的 fetch：直接读盘
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = new URL(url);
  if (u.protocol !== 'app:') return realFetch(url);
  const p = decodeURIComponent(u.pathname);
  let file;
  if (p.startsWith('/wasm/')) file = path.join(R.wasm, p.slice('/wasm/'.length));
  else if (p.startsWith('/models/')) file = path.join(R.models, p.slice('/models/'.length));
  else file = path.join(R.workerScript, '..', p.slice(1));
  return new Response(fs.readFileSync(file));
};

// 跑真正的 worker 源码（它是严格模式，所以 onmessage 必须先在 globalThis 上存在）
eval(fs.readFileSync(R.workerScript, 'utf8'));
parentPort.on('message', (m) => globalThis.onmessage({ data: m }));
`
);

const w = new Worker(roots.harness);
const log = (...a) => console.log(...a);
let failures = 0;
const ok = (m) => log('✓ ' + m);
const bad = (m) => {
  failures++;
  log('✗ ' + m);
};

const inbox = [];
let waiter = null;
w.on('message', (m) => {
  inbox.push(m);
  if (waiter) {
    const fn = waiter;
    waiter = null;
    fn();
  }
});
w.on('error', (e) => {
  bad('worker 崩溃：' + (e && e.stack ? e.stack : e));
  process.exit(1);
});

// 等到某类消息出现（按消息类型匹配）
function waitFor(type, ms = 120000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + ms;
    const tick = () => {
      const i = inbox.findIndex((m) => m.type === type);
      if (i >= 0) return resolve(inbox.splice(i, 1)[0]);
      if (Date.now() > deadline) return reject(new Error(`等待 ${type} 超时`));
      waiter = tick;
    };
    tick();
  });
}

const post = (m) => w.postMessage(m);

const pcmOf = (file) => {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'], {
    maxBuffer: 1 << 30,
  });
  return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4).slice();
};

const base = 'app://tinyasr';

try {
  post({
    type: 'init',
    wasmUrl: `${base}/wasm/tinyasr.wasm`,
    mtUrl: null, // Node 里没有跨源隔离，只验单线程
    vadUrl: `${base}/models/silero_vad.onnx`,
    paraUrl: fs.existsSync(path.join(roots.models, 'tinypar.tpar')) ? `${base}/models/tinypar.tpar` : null,
    threads: 1,
  });
  const ready = await waitFor('ready');
  ok(`init：tinyasr v${ready.version}，${ready.threads} 线程（mt=${ready.mt}）`);

  post({ type: 'load', file: 'zh.tzf', url: `${base}/models/zh.tzf` });
  const zh = await waitFor('loaded');
  ok(`load zh.tzf：${zh.langs.join(', ')}，${(zh.ms / 1000).toFixed(2)}s`);

  post({ type: 'start', lang: 'zh-Hans' });
  const started = await waitFor('started');
  ok(`start：lang=${started.lang}，chunk_ms=${started.chunkMs}`);

  const silence = new Float32Array(16000);
  for (let off = 0; off < silence.length; off += 640) {
    const ch = silence.subarray(off, off + 640);
    post({ type: 'audio', x: ch.slice() });
  }
  post({ type: 'stop' });
  await waitFor('stopped');
  const silenceEvents = inbox.filter((m) => m.type === 'events').length;
  ok(`1s 静音：${silenceEvents} 条事件消息，无异常`);

  if (!wav) {
    log('\n（没有给音频文件，跳过出词验证）');
  } else {
    post({ type: 'load', file: 'en-ru-uk.tzf', url: `${base}/models/en-ru-uk.tzf` });
    const en = await waitFor('loaded');
    ok(`切换模型 en-ru-uk.tzf：${en.langs.join(', ')}，${(en.ms / 1000).toFixed(2)}s`);

    const pcm = pcmOf(wav);
    post({ type: 'start', lang: 'en' });
    await waitFor('started');
    const words = [];
    const partials = [];
    for (let off = 0; off < pcm.length; off += 640) {
      post({ type: 'audio', x: pcm.slice(off, Math.min(off + 640, pcm.length)) });
      await new Promise((r) => setImmediate(r));
      for (const m of inbox.splice(0)) {
        if (m.type !== 'events') continue;
        for (const e of m.ev) {
          if (e.type === 'commit') words.push(...e.words);
          else if (e.type === 'partial') partials.push(e);
        }
      }
    }
    post({ type: 'stop' });
    await waitFor('stopped');
    for (const m of inbox.splice(0)) {
      if (m.type !== 'events') continue;
      for (const e of m.ev) if (e.type === 'commit') words.push(...e.words);
    }
    ok(`实时（en）：partial ${partials.length} 次，commit ${words.length} 个词`);
    log('  文本：' + words.map((w) => (w.join ? '' : ' ') + w.text).join('').trim());
    if (!words.length) bad('实时路径没出词');

    // 会话轮换：同一段音频再来一遍，验证 finish → 新 session 的路子
    post({ type: 'start', lang: 'en' });
    await waitFor('started');
    post({ type: 'rotate' });
    await new Promise((r) => setTimeout(r, 500));
    post({ type: 'audio', x: new Float32Array(640) });
    post({ type: 'stop' });
    await waitFor('stopped');
    const errs = inbox.filter((m) => m.type === 'error');
    errs.length ? bad('会话轮换报错：' + errs[0].text.split('\n')[0]) : ok('会话轮换：rotate 后仍可继续推音频、stop 正常');
  }
} catch (err) {
  bad(String(err && err.stack ? err.stack : err));
}

await w.terminate();
log(failures ? `\n${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
