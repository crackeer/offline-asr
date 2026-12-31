'use strict';
// 识别 Worker：加载 tinyasr.wasm、管模型、管 session，把 wasm 的 JSON 事件原样转回主线程。
// 这里只搬字节和 JSON，所有识别逻辑（流式一遍 + 回退重解码 + Silero VAD + 断句）都在 tinyasr 库里。
//
// 协议（进）：
//   {type:'init',   wasmUrl, mtUrl, vadUrl, paraUrl, threads}
//   {type:'load',   file, url}                      加载 / 切换模型
//   {type:'start',  lang}                           新开一个实时 session（lang: zh-Hans / zh-Hant / en）
//   {type:'audio',  x: Float32Array(640)}           40ms 一包
//   {type:'stop'}                                   结束实时 session
//   {type:'rotate'}                                 会话轮换：先收尾旧 session，再从 0 开新的（时间戳继续累加）
// 协议（出）：
//   {type:'ready'|'loaded'|'started'|'events'|'rotated'|'stopped'|'error'}

// wasm 实例（单线程 / 多线程二选一，出错自动退回单线程）
let X = null; // wasm exports
let MEM = null; // WebAssembly.Memory
let H = 0; // 辅助线程数（0 = 单线程）
let RUN_TASK = null; // 多线程版导出的 tinyasr_web_task
let CTL = null; // 多线程协调用的 Int32Array（SharedArrayBuffer）

let VAD = null; // silero_vad.onnx 的字节
let PARA = null; // tinypar.tpar 的字节（可选）
let MODEL = 0; // tinyasr_models*
let MODEL_URL = null;

const BEAM = 1; // 1 = 贪心。beam 4 在快语速长音频下可能整段不出词，且慢 ~20%
const SAMPLE_RATE = 16000; // 音频：单声道 float32、16kHz、[-1,1]；tinyasr_chunk_ms() = 40ms（640 个样本）

// 实时 session 状态
const live = { S: 0, pushed: 0, offset: 0, lang: null };

// ---------- wasm 小工具 ----------

const mem = () => new Uint8Array(MEM.buffer);

function str(p) {
  if (!p) return null;
  const m = mem();
  let e = p;
  while (m[e]) e++;
  // 多线程版的内存是 SharedArrayBuffer，TextDecoder 不接受 shared 视图，所以要 slice 拷贝一份
  return new TextDecoder().decode(m.slice(p, e));
}

// 拷进 wasm 堆（16 字节对齐由 tinyasr_alloc 保证）；返回 [ptr, len]
function put(bytes) {
  const p = X.tinyasr_alloc(bytes.length);
  mem().set(bytes, p);
  return [p, bytes.length];
}

function putStr(s) {
  return put(new TextEncoder().encode(s + '\0'));
}

function del(h) {
  if (h && h[0]) X.tinyasr_dealloc(h[0], h[1]);
}

function withPcm(a, fn) {
  const p = X.tinyasr_alloc(a.length * 4);
  new Float32Array(MEM.buffer, p, a.length).set(a);
  try {
    return fn(p);
  } finally {
    X.tinyasr_dealloc(p, a.length * 4);
  }
}

async function fetchBytes(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}：HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

// ---------- 多线程（SharedArrayBuffer + Atomics） ----------

// 辅助线程脚本：同一份 wasm 模块跑在共享内存上，各带自己的栈和 TLS，只执行被分配到的 task。
const HELPER_SRC = `
onmessage = (ev) => {
  const w = ev.data;
  const e = new WebAssembly.Instance(w.mod, {
    env: { memory: w.memory, now: () => performance.now() / 1000, parallel_for: () => { throw new Error("nested parallel_for"); } },
  }).exports;
  e.__stack_pointer.value = w.top;
  e.__wasm_init_tls(w.tls);
  postMessage("up");
  const ctl = w.ctl, runTask = e[w.name + "_web_task"];
  let seen = 0;
  for (;;) {
    for (let k = 0; Atomics.load(ctl, 0) === seen; k++) if (k > w.spin) Atomics.wait(ctl, 0, seen);
    seen = Atomics.load(ctl, 0);
    const n = ctl[1], task = ctl[4], ctx = ctl[5];
    for (;;) { const i = Atomics.add(ctl, 2, 1); if (i >= n) break; runTask(task, ctx, i); }
    Atomics.add(ctl, 3, 1); Atomics.notify(ctl, 3);
  }
};
`;

const SPIN = 2000;

// 交给 wasm 的 parallel_for：跑完 n 个 task 才返回
function parallelFor(n, task, ctx) {
  CTL[1] = n;
  CTL[4] = task;
  CTL[5] = ctx;
  Atomics.store(CTL, 2, 0); // 下一个 task 的下标
  Atomics.store(CTL, 3, 0); // 已完成的辅助线程数
  Atomics.add(CTL, 0, 1); // 第几轮
  Atomics.notify(CTL, 0);
  // 自己也算一个执行者
  for (;;) {
    const i = Atomics.add(CTL, 2, 1);
    if (i >= n) break;
    RUN_TASK(task, ctx, i);
  }
  // 等所有辅助线程跑完这一轮（ctx 在这之后才失效）
  for (let k = 0, done; (done = Atomics.load(CTL, 3)) < H; k++) if (k > SPIN) Atomics.wait(CTL, 3, done, 1);
}

async function instantiateMt(mtUrl, threads) {
  const bytes = await fetchBytes(mtUrl);
  const mod = new WebAssembly.Module(bytes);
  MEM = new WebAssembly.Memory({ initial: 1024, maximum: 16384, shared: true }); // 64MB 起，最多 1GB
  CTL = new Int32Array(new SharedArrayBuffer(64)); // [轮次, n, 下一个 task, 完成的线程数, task, ctx]
  X = new WebAssembly.Instance(mod, {
    env: { memory: MEM, now: () => performance.now() / 1000, parallel_for: parallelFor },
  }).exports;
  RUN_TASK = X.tinyasr_web_task;
  if (!RUN_TASK) throw new Error('这个 wasm 不是多线程版');

  const STACK = 1 << 20; // 每线程 1MB 栈
  const src = URL.createObjectURL(new Blob([HELPER_SRC], { type: 'text/javascript' }));
  const helpers = [];
  try {
    await new Promise((resolve, reject) => {
      let up = 0;
      const timer = setTimeout(() => reject(new Error('辅助线程启动超时')), 10000);
      for (let k = 1; k < threads; k++) {
        const w = new Worker(src);
        helpers.push(w);
        w.onerror = w.onmessageerror = () => {
          clearTimeout(timer);
          reject(new Error('辅助线程启动失败'));
        };
        w.onmessage = () => {
          if (++up === threads - 1) {
            clearTimeout(timer);
            resolve();
          }
        };
        // 每个 helper 都有自己的栈顶和 TLS 块，共享同一份会立刻踩坏栈
        w.postMessage({
          mod,
          name: 'tinyasr',
          memory: MEM,
          ctl: CTL,
          top: X.tinyasr_alloc(STACK) + STACK,
          tls: X.tinyasr_alloc(X.__tls_size.value),
          spin: SPIN,
        });
      }
    });
    H = helpers.length;
    for (const w of helpers) w.onmessage = w.onerror = w.onmessageerror = null;
    return H + 1;
  } catch (err) {
    for (const w of helpers) w.terminate();
    throw err;
  } finally {
    URL.revokeObjectURL(src);
  }
}

async function instantiateSingle(wasmUrl) {
  const bytes = await fetchBytes(wasmUrl);
  X = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
    env: { now: () => performance.now() / 1000 },
  }).exports;
  MEM = X.memory;
  H = 0;
  return 1;
}

async function instantiate({ wasmUrl, mtUrl, threads }) {
  const want = Math.max(1, Math.min(threads || 1, 8));
  const canMt = want > 1 && typeof SharedArrayBuffer === 'function' && self.crossOriginIsolated;
  if (canMt && mtUrl) {
    try {
      const n = await instantiateMt(mtUrl, want);
      return { threads: n, mt: true };
    } catch (err) {
      console.warn('多线程初始化失败，退回单线程：', err && err.message);
    }
  }
  const n = await instantiateSingle(wasmUrl);
  return { threads: n, mt: false, reason: canMt ? 'mt-failed' : self.crossOriginIsolated ? 'single-thread-requested' : 'not-cross-origin-isolated' };
}

// ---------- 模型 ----------

async function ensureModel(file, url) {
  const t0 = performance.now();
  if (MODEL && MODEL_URL === url) return { file, langs: modelLangs(), ms: 0, cached: true };

  stopLive();
  if (MODEL) {
    X.tinyasr_free(MODEL);
    MODEL = 0;
    MODEL_URL = null;
  }

  const bytes = await fetchBytes(url);
  const a = put(bytes);
  const v = VAD ? put(VAD) : [0, 0];
  const err = X.tinyasr_alloc(512);
  mem()[err] = 0;
  const m = X.tinyasr_load(a[0], a[1], v[0], v[1], err, 512);
  const e = str(err);
  X.tinyasr_dealloc(err, 512);
  del(a);
  if (VAD) del(v);
  if (!m) throw new Error(e || `${file} 加载失败`);

  MODEL = m;
  MODEL_URL = url;

  if (PARA) {
    const pb = put(PARA);
    const pe = X.tinyasr_alloc(512);
    mem()[pe] = 0;
    X.tinyasr_set_para(m, pb[0], pb[1], pe, 512);
    del(pb);
    X.tinyasr_dealloc(pe, 512);
  }
  if (H) X.tinyasr_set_parallel_for(m, X.tinyasr_web_parallel_for(), 0, H + 1);

  return { file, langs: modelLangs(), ms: performance.now() - t0 };
}

function modelLangs() {
  const out = [];
  if (!MODEL) return out;
  const n = X.tinyasr_lang_count(MODEL);
  for (let i = 0; i < n; i++) out.push(str(X.tinyasr_lang(MODEL, i)));
  return out;
}

// ---------- 事件 ----------

// 时间戳平移：会话轮换后新 session 从 0 计时，对外要保持连续
function shiftEvents(ev, offset) {
  if (!offset) return ev;
  for (const e of ev) {
    for (const k of ['words', 'open', 'tail']) {
      const ws = e[k];
      if (!ws) continue;
      for (const w of ws) {
        if (typeof w.start === 'number') w.start += offset;
        if (typeof w.end === 'number') w.end += offset;
      }
    }
    if (typeof e.at === 'number') e.at += offset;
  }
  return ev;
}

function emit(json, offset) {
  if (!json) return;
  let ev;
  try {
    ev = JSON.parse(json);
  } catch {
    return;
  }
  if (!ev || !ev.length) return;
  postMessage({ type: 'events', ev: shiftEvents(ev, offset || 0) });
}

// ---------- 实时 session ----------

function startLive(lang) {
  stopLive();
  const l = putStr(lang || '');
  const err = X.tinyasr_alloc(512);
  mem()[err] = 0;
  const S = X.tinyasr_session_new(MODEL, l[0], X.tinyasr_clock(), BEAM, 0, err, 512);
  const e = str(err);
  del(l);
  X.tinyasr_dealloc(err, 512);
  if (!S) throw new Error(e || '无法开始识别');
  live.S = S;
  live.pushed = 0;
  live.lang = lang;
  return str(X.tinyasr_session_lang(S));
}

function stopLive() {
  if (!live.S) return;
  emit(str(X.tinyasr_session_finish(live.S)), live.offset);
  X.tinyasr_session_free(live.S);
  live.S = 0;
  live.pushed = 0;
}

function pushLive(x) {
  if (!live.S) return;
  const json = withPcm(x, (p) => X.tinyasr_session_push(live.S, p, x.length));
  live.pushed += x.length;
  emit(str(json), live.offset);
}

// 会话轮换：长会话在慢设备上内存只涨不落，到点收尾重开，文本与时间戳保持连续
function rotateLive() {
  if (!live.S) return 0;
  stopLive();
  live.offset += live.pushed / SAMPLE_RATE;
  startLive(live.lang);
  postMessage({ type: 'rotated', offset: live.offset });
  return live.offset;
}

// ---------- 消息入口 ----------

onmessage = async (ev) => {
  const m = ev.data;
  try {
    if (m.type === 'init') {
      VAD = m.vadUrl ? await fetchBytes(m.vadUrl) : null;
      PARA = m.paraUrl ? await fetchBytes(m.paraUrl) : null;
      const r = await instantiate(m);
      postMessage({ type: 'ready', ...r, version: X.tinyasr_version() });
    } else if (m.type === 'load') {
      const r = await ensureModel(m.file, m.url);
      postMessage({ type: 'loaded', ...r });
    } else if (m.type === 'start') {
      if (!MODEL) throw new Error('模型还没加载');
      live.offset = 0;
      const code = startLive(m.lang);
      postMessage({ type: 'started', lang: code, chunkMs: X.tinyasr_chunk_ms(MODEL) });
    } else if (m.type === 'audio') {
      pushLive(m.x);
    } else if (m.type === 'stop') {
      stopLive();
      postMessage({ type: 'stopped' });
    } else if (m.type === 'rotate') {
      rotateLive();
    }
  } catch (err) {
    postMessage({ type: 'error', text: String((err && err.stack) || err) });
  }
};
