'use strict';
// API Key 的存取：safeStorage 加密后单独存 userData/secrets.json（0600）。
// - 环境变量 OFFLINE_ASR_LLM_KEY 优先级最高（方便 CI / 脚本），UI 里删不掉；
// - 系统没有可用密钥保护（例如 Linux 没装 keyring）时**不落盘**，只留在本次运行的内存里；
// - 渲染进程只能拿到 { hasKey, masked, source }，拿不到明文。

const { app, safeStorage } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');

const ENV_KEY = 'OFFLINE_ASR_LLM_KEY';
const MAX_KEY_LEN = 4096;

let sessionKey = ''; // 系统没有密钥保护时的兜底：只活到进程退出

function file() {
  return path.join(app.getPath('userData'), 'secrets.json');
}

// 探测「系统有没有可用密钥库」这件事本身会碰钥匙串，macOS 上还可能弹一次系统授权框。
// 所以只在真正要加密 / 解密时探一次，然后缓存；没配 Key 的用户永远不碰它。
let encAvailable = null;

function encryptionAvailable() {
  if (encAvailable !== null) return encAvailable;
  try {
    encAvailable = safeStorage.isEncryptionAvailable();
  } catch {
    encAvailable = false;
  }
  return encAvailable;
}

function mask(key) {
  if (!key) return '';
  const tail = key.length >= 4 ? key.slice(-4) : '';
  return tail ? `••••${tail}` : '••••';
}

async function readFile() {
  try {
    const data = JSON.parse(await fs.readFile(file(), 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

async function writeFile(data) {
  const f = file();
  await fs.mkdir(path.dirname(f), { recursive: true });
  const tmp = `${f}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, f);
  await fs.chmod(f, 0o600).catch(() => {});
}

/**
 * 只在主进程内部用（llm.js 拼 Authorization 头）。
 * @returns {Promise<{key:string, source:'env'|'file'|'session'|'none'|'broken'}>}
 */
async function getKey() {
  const env = process.env[ENV_KEY];
  if (env) return { key: env, source: 'env' };
  if (sessionKey) return { key: sessionKey, source: 'session' };
  const data = await readFile();
  const enc = typeof data.llmApiKey === 'string' ? data.llmApiKey : '';
  if (!enc) return { key: '', source: 'none' };
  try {
    return { key: safeStorage.decryptString(Buffer.from(enc, 'base64')), source: 'file' };
  } catch {
    // 换了机器 / keychain 变了，密文解不开就当没配
    return { key: '', source: 'broken' };
  }
}

/** 能安全下发给渲染进程的状态（不含明文） */
async function status() {
  const { key, source } = await getKey();
  // 只有「已经碰过密钥库」的情况才给出可用性（null = 还没探过，UI 用中性文案）
  const touched = source === 'file' || source === 'session' || source === 'broken';
  return {
    hasKey: !!key,
    masked: mask(key),
    source,
    encryptionAvailable: touched ? encryptionAvailable() : null,
    fromEnv: source === 'env',
    canClear: source !== 'env',
  };
}

async function setKey(raw) {
  const key = String(raw == null ? '' : raw).trim();
  if (!key) throw new Error('Key 不能为空');
  if (key.length > MAX_KEY_LEN) throw new Error('Key 太长了，看起来不像一个 key');

  if (!encryptionAvailable()) {
    sessionKey = key;
    return status();
  }
  const enc = safeStorage.encryptString(key).toString('base64');
  const data = await readFile();
  data.llmApiKey = enc;
  await writeFile(data);
  sessionKey = '';
  return status();
}

async function clearKey() {
  sessionKey = '';
  const data = await readFile();
  if ('llmApiKey' in data) {
    delete data.llmApiKey;
    await writeFile(data);
  }
  return status();
}

module.exports = { ENV_KEY, file, getKey, status, setKey, clearKey, mask, encryptionAvailable };
