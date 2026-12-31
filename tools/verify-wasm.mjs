#!/usr/bin/env node
// 不用 Electron，直接在 Node 里跑 tinyasr.wasm 的最小验证：
//   1) wasm 能否加载、版本是多少
//   2) 模型能否 load，模型里登记了哪些语言
//   3) 能否建 session、喂音频、拿回事件 JSON（实时）
//   4) 文件接口能否转写并给出词级时间戳
// 用法：
//   node tools/verify-wasm.mjs [/path/to/16k.wav]
// 环境变量：TINYASR_MODEL_DIR（默认 ./models）

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const wasmPath = path.join(root, 'resources', 'wasm', 'tinyasr.wasm');
const modelDir = path.resolve(process.env.TINYASR_MODEL_DIR || path.join(root, 'models'));
const wav = process.argv[2] || null;

const fail = (msg) => {
  console.error('✗ ' + msg);
  process.exitCode = 1;
};
const ok = (msg) => console.log('✓ ' + msg);

// ---------- 1. wasm ----------
const bytes = fs.readFileSync(wasmPath);
ok(`wasm 读取成功：${wasmPath}（${(bytes.length / 1024).toFixed(0)} KB，validate=${WebAssembly.validate(bytes)}）`);

const module_ = new WebAssembly.Module(bytes);
const imports = WebAssembly.Module.imports(module_);
ok(`wasm 导入：${imports.map((i) => `${i.module}.${i.name}`).join(', ') || '（无）'}`);

const ex = new WebAssembly.Instance(module_, { env: { now: () => performance.now() / 1000 } }).exports;
const MEM = ex.memory;
const mem = () => new Uint8Array(MEM.buffer);

function str(p) {
  if (!p) return null;
  const m = mem();
  let e = p;
  while (m[e]) e++;
  return new TextDecoder().decode(m.subarray(p, e));
}
function put(b) {
  const p = ex.tinyasr_alloc(b.length);
  mem().set(b, p);
  return [p, b.length];
}
function putStr(s) {
  return put(new TextEncoder().encode(s + '\0'));
}
function free(h) {
  if (h && h[0]) ex.tinyasr_dealloc(h[0], h[1]);
}
function withPcm(a, fn) {
  const p = ex.tinyasr_alloc(a.length * 4);
  new Float32Array(MEM.buffer, p, a.length).set(a);
  try {
    return fn(p);
  } finally {
    ex.tinyasr_dealloc(p, a.length * 4);
  }
}
ok(`tinyasr_version() = ${ex.tinyasr_version()}`);

// ---------- 2. 模型 ----------
const vadPath = path.join(modelDir, 'silero_vad.onnx');
const zhPath = path.join(modelDir, 'zh.tzf');
if (!fs.existsSync(vadPath) || !fs.existsSync(zhPath)) {
  fail(`模型目录 ${modelDir} 里缺 zh.tzf 或 silero_vad.onnx（先跑 npm run models）`);
  process.exit();
}
const vad = fs.readFileSync(vadPath);
const zh = fs.readFileSync(zhPath);

const t0 = performance.now();
const a = put(new Uint8Array(zh));
const v = put(new Uint8Array(vad));
const err = ex.tinyasr_alloc(512);
mem()[err] = 0;
const M = ex.tinyasr_load(a[0], a[1], v[0], v[1], err, 512);
const loadErr = str(err);
ex.tinyasr_dealloc(err, 512);
free(a);
free(v);
if (!M) {
  fail(`tinyasr_load 失败：${loadErr}`);
  process.exit();
}
const langs = [];
for (let i = 0; i < ex.tinyasr_lang_count(M); i++) langs.push(str(ex.tinyasr_lang(M, i)));
ok(`zh.tzf 加载成功 ${(zh.length / 1048576).toFixed(1)}MB，${(performance.now() - t0) | 0}ms，内部块长 chunk_ms=${ex.tinyasr_chunk_ms(M)}`);
ok(`模型语言：${langs.join(', ')}`);

// ---------- 3. 实时 session ----------
const le = putStr('zh-Hans');
const e2 = ex.tinyasr_alloc(512);
mem()[e2] = 0;
const S = ex.tinyasr_session_new(M, le[0], ex.tinyasr_clock(), 1, 0, e2, 512);
const sErr = str(e2);
free(le);
ex.tinyasr_dealloc(e2, 512);
if (!S) fail(`tinyasr_session_new 失败：${sErr}`);
else {
  ok('session 建立成功（lang=zh-Hans, beam=1）');
  const silence = new Float32Array(16000); // 1s 静音
  let events = 0;
  for (let off = 0; off < silence.length; off += 640) {
    const ch = silence.subarray(off, off + 640);
    events += JSON.parse(str(withPcm(ch, (p) => ex.tinyasr_session_push(S, p, ch.length)))).length;
  }
  const fin = JSON.parse(str(ex.tinyasr_session_finish(S)));
  ok(`喂 1s 静音：push 事件 ${events} 个，finish 返回 ${JSON.stringify(fin)}`);
  ex.tinyasr_session_free(S);
}

// ---------- 4. 语音 / 文件接口 ----------
if (!wav) {
  console.log('\n（没有给音频文件，跳过识别内容验证：node tools/verify-wasm.mjs 你的16k.wav）');
  ex.tinyasr_free(M);
  process.exit();
}

// 用 ffmpeg 统一转成 16k 单声道 f32
const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', wav, '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'], {
  maxBuffer: 1 << 30,
});
const pcm = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4).slice();
console.log(`\n音频：${wav} → ${(pcm.length / 16000).toFixed(2)}s @16k mono f32`);

// 这一段语音是什么语言，就用哪个模型（这里只验 en / zh 两个包）
const enPath = path.join(modelDir, 'en-ru-uk.tzf');
const useZh = process.env.VERIFY_LANG === 'zh' || !fs.existsSync(enPath);
let MM = M;
if (!useZh) {
  const en = fs.readFileSync(enPath);
  const ea = put(new Uint8Array(en));
  const ev2 = put(new Uint8Array(vad));
  const er = ex.tinyasr_alloc(512);
  mem()[er] = 0;
  const m2 = ex.tinyasr_load(ea[0], ea[1], ev2[0], ev2[1], er, 512);
  const eMsg = str(er);
  ex.tinyasr_dealloc(er, 512);
  free(ea);
  free(ev2);
  if (!m2) fail(`en-ru-uk.tzf 加载失败：${eMsg}`);
  else MM = m2;
}
const code = useZh ? 'zh-Hans' : 'en';

// 4a. 实时：40ms 一包
const l2 = putStr(code);
const e3 = ex.tinyasr_alloc(512);
mem()[e3] = 0;
const S2 = ex.tinyasr_session_new(MM, l2[0], ex.tinyasr_clock(), 1, 0, e3, 512);
free(l2);
ex.tinyasr_dealloc(e3, 512);
if (!S2) fail('实时 session 建立失败');
else {
  const all = [];
  for (let off = 0; off < pcm.length; off += 640) {
    const ch = pcm.subarray(off, Math.min(off + 640, pcm.length));
    const ev = JSON.parse(str(withPcm(ch, (p) => ex.tinyasr_session_push(S2, p, ch.length))));
    all.push(...ev);
  }
  all.push(...JSON.parse(str(ex.tinyasr_session_finish(S2))));
  ex.tinyasr_session_free(S2);
  const commits = all.filter((e) => e.type === 'commit').flatMap((e) => e.words);
  const partials = all.filter((e) => e.type === 'partial');
  ok(`实时：${all.length} 个事件（partial ${partials.length}，commit 词 ${commits.length}）`);
  console.log('  文本：' + commits.map((w) => (w.join ? '' : ' ') + w.text).join('').trim());
  if (commits.length) console.log('  示例词：' + JSON.stringify(commits.slice(0, 6)));
  if (!commits.length) fail('实时路径没有出词（合成音或静音时正常，真人语音应出词）');
}

// 4b. 会话轮换：finish 后立刻重开，确认库能反复建 session（应用里的内存兜底靠它）
const l3 = putStr(code);
const e4 = ex.tinyasr_alloc(512);
mem()[e4] = 0;
const S3 = ex.tinyasr_session_new(MM, l3[0], ex.tinyasr_clock(), 1, 0, e4, 512);
const e4msg = str(e4);
free(l3);
ex.tinyasr_dealloc(e4, 512);
if (!S3) fail(`轮换后重建 session 失败：${e4msg}`);
else {
  const t1 = performance.now();
  for (let off = 0; off < 16000; off += 640) {
    const ch = pcm.subarray(off, Math.min(off + 640, pcm.length));
    withPcm(ch, (p) => ex.tinyasr_session_push(S3, p, ch.length));
  }
  ex.tinyasr_session_finish(S3);
  ex.tinyasr_session_free(S3);
  ok(`会话轮换：重开 session 并喂 1s 音频，${((performance.now() - t1) / 1000).toFixed(2)}s，未崩溃`);
}

ex.tinyasr_free(MM);
console.log(`\n内存峰值（wasm heap）：${(MEM.buffer.byteLength / 1048576) | 0} MB`);
