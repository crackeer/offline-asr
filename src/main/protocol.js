'use strict';
// 自定义协议 app://tinyasr/...
//
// 为什么必须走自定义协议而不是 file://：
//   SharedArrayBuffer 只在 cross-origin isolated（跨源隔离）的环境里可用，而这需要页面响应同时带上
//   Cross-Origin-Opener-Policy: same-origin 和 Cross-Origin-Embedder-Policy: require-corp。
//   file:// 拿不到响应头，所以只能跑单线程。这里我们把两个头加在所有响应上。
//
// 一个 origin 里挂三块内容（同源，避免 COEP 下跨源子资源的 CORP 麻烦）：
//   /renderer/*  ->  src/renderer（界面）
//   /worker/*    ->  src/worker（识别 Worker）
//   /wasm/*      ->  resources/wasm（tinyasr.wasm、tinyasr-mt.wasm）
//   /models/*    ->  运行时的模型目录（用户数据目录下的 models/ 或 TINYASR_MODEL_DIR）

const { protocol } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');

const SCHEME = 'app';
const HOST = 'tinyasr';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  // 模型文件（.tzf / .onnx / .tpar / .bin）按二进制流返回
};

// 必须在 app ready 之前调用。
function registerScheme() {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ]);
}

// 每个响应都要带：跨源隔离 + 不缓存（骨架阶段，改文件后刷新即生效）
function headers(extra) {
  return {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'no-store',
    ...extra,
  };
}

function inside(root, target) {
  const r = path.resolve(root);
  const t = path.resolve(target);
  return t === r || t.startsWith(r + path.sep);
}

function notFound(what) {
  return new Response(`not found: ${what}`, { status: 404, headers: headers({ 'Content-Type': 'text/plain; charset=utf-8' }) });
}

/**
 * 注册 app:// 的处理器。
 * @param {{rendererDir:string, workerDir:string, wasmDir:string, modelDir:string}} roots
 */
function registerHandler(roots) {
  protocol.handle(SCHEME, async (request) => {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return notFound(request.url);
    }
    if (url.host !== HOST) return notFound(url.host);

    let base;
    let rel;
    const p = decodeURIComponent(url.pathname);
    if (p.startsWith('/wasm/')) {
      base = roots.wasmDir;
      rel = p.slice('/wasm/'.length);
    } else if (p.startsWith('/models/')) {
      base = roots.modelDir;
      rel = p.slice('/models/'.length);
    } else if (p.startsWith('/worker/')) {
      base = roots.workerDir;
      rel = p.slice('/worker/'.length);
    } else {
      base = roots.rendererDir;
      rel = p === '/' ? 'index.html' : p.slice(1);
    }

    const file = path.join(base, rel);
    if (!inside(base, file)) return notFound(file); // 目录穿越

    let body;
    try {
      body = await fs.readFile(file);
    } catch (err) {
      return notFound(`${file} (${err.code || err.message})`);
    }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    return new Response(body, {
      status: 200,
      headers: headers({ 'Content-Type': type, 'Content-Length': String(body.length) }),
    });
  });
}

module.exports = { SCHEME, HOST, registerScheme, registerHandler, origin: `${SCHEME}://${HOST}` };
