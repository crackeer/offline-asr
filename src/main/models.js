'use strict';
// 模型目录：优先级 TINYASR_MODEL_DIR > 项目根 ./models（开发 / tools 里跑） > 打包后安装包内 Resources/models > 用户数据目录。

const { app } = require('electron');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');

// 需要出现在模型目录里的文件后缀
const MODEL_EXTS = new Set(['.tzf', '.onnx', '.tpar', '.bin']);

function dirExists(dir) {
  try {
    return fsSync.existsSync(dir);
  } catch {
    return false;
  }
}

function modelDir() {
  const fromEnv = process.env.TINYASR_MODEL_DIR;
  if (fromEnv) return path.resolve(fromEnv);
  // 开发时（含 tools/ 里的脚本）项目根目录下有 models/ 就直接用它，省得每次设环境变量。
  // 打包后 __dirname 在 app.asar 里，这个路径不存在，自然落到安装包自带的模型。
  const local = path.join(__dirname, '..', '..', 'models');
  if (dirExists(local)) return local;
  // 安装包内自带的模型（extraResources: models -> Resources/models）
  if (app.isPackaged) {
    const bundled = path.join(process.resourcesPath, 'models');
    if (dirExists(bundled)) return bundled;
  }
  return path.join(app.getPath('userData'), 'models');
}

async function ensureDir() {
  const dir = modelDir();
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

/** @returns {Promise<{dir:string, files:{name:string,size:number}[]}>} */
async function list() {
  const dir = await ensureDir();
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const files = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    if (!MODEL_EXTS.has(path.extname(e.name).toLowerCase())) continue;
    let size = 0;
    try {
      size = (await fs.stat(path.join(dir, e.name))).size;
    } catch {
      continue;
    }
    files.push({ name: e.name, size });
  }
  files.sort((a, b) => a.name.localeCompare(b.name));
  return { dir, files };
}

module.exports = { modelDir, ensureDir, list };
