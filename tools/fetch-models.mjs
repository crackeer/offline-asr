#!/usr/bin/env node
// 从 tinyasr 仓库的 models/ 目录下载模型（仓库里存的是 .gz，解压后约 33–50MB/个）。
// 模型体积大，不放进本项目仓库；默认下到 ./models，也可以用 TINYASR_MODEL_DIR 或 --dir 指到别处，
// 再把同一个路径告诉应用（环境变量 TINYASR_MODEL_DIR）。
//
//   node tools/fetch-models.mjs                 # zh + en-ru-uk + silero_vad
//   node tools/fetch-models.mjs ja ko           # 追加别的语言包
//   node tools/fetch-models.mjs --dir ~/.config/tinyasr-desktop/models zh

import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const REPO = 'https://raw.githubusercontent.com/dkaraush/tinyasr/main/models';

// 总是要的：VAD（tinyasr_load 必需）+ 段落模型（可选，没有就不断段）
const ALWAYS = ['silero_vad.onnx', 'tinypar.tpar'];
const DEFAULT_MODELS = ['zh', 'en-ru-uk'];

function parseArgs(argv) {
  const models = [];
  let dir = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dir') dir = argv[++i];
    else models.push(argv[i]);
  }
  return { dir, models: models.length ? models : DEFAULT_MODELS };
}

const { dir, models } = parseArgs(process.argv.slice(2));
const target = path.resolve(process.env.TINYASR_MODEL_DIR || dir || 'models');
await fsp.mkdir(target, { recursive: true });

const files = [...models.map((m) => (m.endsWith('.tzf') ? m : `${m}.tzf`)), ...ALWAYS];

console.log(`模型目录：${target}`);

for (const name of files) {
  const out = path.join(target, name);
  try {
    const st = await fsp.stat(out);
    if (st.size > 1000) {
      console.log(`跳过 ${name}（已存在，${(st.size / 1048576).toFixed(1)} MB）`);
      continue;
    }
  } catch {
    // 不存在，继续下
  }

  const url = `${REPO}/${name}.gz`;
  process.stdout.write(`下载 ${name} … `);
  const t0 = Date.now();
  let buf;
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    buf = Buffer.from(await r.arrayBuffer());
  } catch (err) {
    console.log(`失败：${err.message}\n  可手动下载：${url}`);
    continue;
  }
  const raw = zlib.gunzipSync(buf);
  await fsp.writeFile(out, raw);
  console.log(`${(raw.length / 1048576).toFixed(1)} MB，${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

console.log('\n完成。把应用指到这个目录：');
console.log(`  TINYASR_MODEL_DIR=${target} npm start`);
