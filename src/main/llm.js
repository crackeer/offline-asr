'use strict';
// OpenAI 兼容客户端（唯一发网络请求的地方，且在主进程里发）：
// 云端（OpenAI / DeepSeek / 豆包 / Moonshot …）和本地（Ollama / LM Studio / llama.cpp / vLLM）
// 用的是同一段代码，区别只有 baseURL 与模型名。
// 渲染进程 CSP 是 connect-src 'self'，请求放这里也就不用放宽 CSP。

class LlmError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.name = 'LlmError';
    this.code = code;
    Object.assign(this, extra || {});
  }
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isLoopback(hostname) {
  return LOOPBACK.has(String(hostname || '').toLowerCase());
}

/** Key / token 绝对不进错误文案与日志：一律打码 */
function maskSecrets(text, key) {
  let s = String(text == null ? '' : text);
  if (key && key.length >= 8) s = s.split(key).join('***');
  return s.replace(/\b(?:sk|pk|api)[-_][A-Za-z0-9_-]{8,}/gi, '***');
}

/**
 * 校验并归一化服务地址：
 * - 只允许 http / https，http 只允许回环地址（防止把 Key 明文发到任意 http 主机）
 * - 去掉尾部斜杠，请求路径自己拼 /chat/completions（不自动补 /v1）
 */
function normalizeBaseURL(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new LlmError('E_NO_CONFIG', '还没填服务地址');
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new LlmError('E_BAD_URL', '服务地址不合法');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new LlmError('E_BAD_URL', '服务地址只能是 http 或 https');
  }
  if (u.protocol === 'http:' && !isLoopback(u.hostname)) {
    throw new LlmError('E_BAD_URL', 'http 只允许本机地址（127.0.0.1 / localhost），别把 Key 明文发出去');
  }
  if (u.username || u.password) throw new LlmError('E_BAD_URL', '服务地址里不要带账号密码');
  u.search = '';
  u.hash = '';
  const base = u.toString().replace(/\/+$/, '');
  return { base, host: u.host, isLocal: isLoopback(u.hostname), protocol: u.protocol };
}

function statusToCode(status) {
  if (status === 401 || status === 403) return 'E_AUTH';
  if (status === 404) return 'E_MODEL';
  if (status === 429) return 'E_RATE_LIMIT';
  if (status === 400 || status === 422) return 'E_MODEL';
  return 'E_BAD_RESPONSE';
}

const CODE_TEXT = {
  E_AUTH: 'API Key 无效或没有权限',
  E_MODEL: '模型名不可用（服务端说找不到这个模型）',
  E_BAD_RESPONSE: '服务端返回的内容看不懂',
  E_RATE_LIMIT: '服务端限流了（429）',
  E_NETWORK: '连不上服务地址',
  E_TIMEOUT: '等太久了，已取消',
  E_CANCELLED: '已取消',
};

function messageFor(code, detail) {
  const base = CODE_TEXT[code] || '润色请求失败';
  return detail ? `${base}：${detail}` : base;
}

async function readBody(res) {
  try {
    return await res.text();
  } catch {
    return '';
  }
}

/** 把服务端返回体里的人类可读错误提出来（截断 + 打码） */
function errorDetail(body, key) {
  const s = maskSecrets(body, key).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  try {
    const data = JSON.parse(s);
    const msg = data && data.error && (data.error.message || data.error.code);
    if (msg) return String(msg).slice(0, 200);
  } catch {
    /* 不是 json 就直接截断 */
  }
  return s.slice(0, 200);
}

/**
 * 发一次 chat completions。
 * @param {{base:string, apiKey:string, model:string, messages:Array, temperature?:number,
 *          maxTokens?:number, timeoutMs?:number, signal?:AbortSignal}} o
 * @returns {Promise<{text:string, usage:object|null, ms:number}>}
 */
async function chatCompletions(o) {
  const {
    base,
    apiKey,
    model,
    messages,
    temperature = 0.4,
    maxTokens = 512,
    timeoutMs = 30000,
    signal,
  } = o;

  const url = `${base}/chat/completions`;
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, Math.max(1000, timeoutMs));
  const onOuterAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) onOuterAbort();
    else signal.addEventListener('abort', onOuterAbort, { once: true });
  }

  const t0 = Date.now();
  try {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages,
          temperature,
          max_tokens: maxTokens,
          stream: false,
        }),
        signal: ctrl.signal,
      });
    } catch (err) {
      if (timedOut) throw new LlmError('E_TIMEOUT', messageFor('E_TIMEOUT', `${Math.round(timeoutMs / 1000)} 秒`));
      if (signal && signal.aborted) throw new LlmError('E_CANCELLED', messageFor('E_CANCELLED'));
      throw new LlmError('E_NETWORK', messageFor('E_NETWORK', maskSecrets(err && err.message, apiKey)));
    }

    if (!res.ok) {
      const body = await readBody(res);
      const code = statusToCode(res.status);
      const retryAfter = Number(res.headers.get('retry-after')) || null;
      throw new LlmError(code, messageFor(code, `${res.status} ${errorDetail(body, apiKey)}`.trim()), {
        status: res.status,
        retryAfter,
      });
    }

    let data;
    try {
      data = await res.json();
    } catch {
      throw new LlmError('E_BAD_RESPONSE', messageFor('E_BAD_RESPONSE', '不是合法 JSON'));
    }
    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (typeof content !== 'string') {
      throw new LlmError('E_BAD_RESPONSE', messageFor('E_BAD_RESPONSE', '缺少 choices[0].message.content'));
    }
    return { text: content, usage: data.usage || null, ms: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * 「测试连接」：先 GET /models（多数服务都实现），
 * 404 / 405 这类「没这个路由」的情况退化成一次 max_tokens=1 的最小 chat。
 */
async function testConnection(o) {
  const { base, apiKey, model, timeoutMs = 15000 } = o;
  const t0 = Date.now();

  const once = async (fn) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(1000, timeoutMs));
    let timedOut = false;
    const mark = setTimeout(() => {
      timedOut = true;
    }, Math.max(1000, timeoutMs));
    try {
      return await fn(ctrl.signal);
    } catch (err) {
      if (timedOut || ctrl.signal.aborted) {
        throw new LlmError('E_TIMEOUT', messageFor('E_TIMEOUT', `${Math.round(timeoutMs / 1000)} 秒`));
      }
      if (err instanceof LlmError) throw err;
      throw new LlmError('E_NETWORK', messageFor('E_NETWORK', maskSecrets(err && err.message, apiKey)));
    } finally {
      clearTimeout(timer);
      clearTimeout(mark);
    }
  };

  try {
    const res = await once((signal) =>
      fetch(`${base}/models`, { headers: { authorization: `Bearer ${apiKey}` }, signal })
    );
    if (res.ok) {
      return { ok: true, code: null, message: '连通（/models 可访问）', ms: Date.now() - t0, via: 'models' };
    }
    if (res.status === 401 || res.status === 403) {
      const code = 'E_AUTH';
      throw new LlmError(code, messageFor(code, errorDetail(await readBody(res), apiKey)));
    }
    if (![404, 405, 501].includes(res.status)) {
      const code = statusToCode(res.status);
      throw new LlmError(code, messageFor(code, `${res.status} ${errorDetail(await readBody(res), apiKey)}`.trim()));
    }
    // 没有 /models 路由：退化成一个最小 chat
    const r = await once((signal) =>
      fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }),
        signal,
      })
    );
    if (!r.ok) {
      const code = statusToCode(r.status);
      throw new LlmError(code, messageFor(code, `${r.status} ${errorDetail(await readBody(r), apiKey)}`.trim()));
    }
    return { ok: true, code: null, message: '连通（最小 chat 成功）', ms: Date.now() - t0, via: 'chat' };
  } catch (err) {
    const code = err && err.code ? err.code : 'E_NETWORK';
    return {
      ok: false,
      code,
      message: err && err.message ? err.message : messageFor(code),
      ms: Date.now() - t0,
    };
  }
}

module.exports = {
  LlmError,
  CODE_TEXT,
  normalizeBaseURL,
  isLoopback,
  maskSecrets,
  chatCompletions,
  testConnection,
};
