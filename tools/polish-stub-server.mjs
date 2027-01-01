// 本地假 OpenAI 兼容服务：只给 smoke / 手动验证用（127.0.0.1 随机端口，不联网、不烧 token）。
//
// 行为由请求体里的 model 决定：
//   stub-normal       正常润色（保留数字与事实，长度 ≈ 1.0×）
//   stub-empty        返回空内容
//   stub-long         返回 1.8× 长度的内容（触发长度校验）
//   stub-drop-number  把数字全删掉（触发事实校验）
//   stub-tidy         整理档：重排 + 列表化，事实不变
//   stub-expand       扩写档：补衔接与省略，事实不变
//   stub-english      把中文换成英文（验证语言校验）
//   stub-extra-fact   凭空多送一个数字（验证事实校验）
//   stub-refusal      模型拒答
//   stub-bad          返回结构不符的 JSON（没有 choices）
//   stub-badjson      返回一段不是 JSON 的文本
//   stub-401          HTTP 401（Key 无效）
//   stub-404          HTTP 404（模型不存在）
//   stub-timeout      故意不响应（验证超时 / 取消）
// 其它 model 一律按 stub-normal 处理，方便手动玩。
//
// 用法：
//   node tools/polish-stub-server.mjs        # 打印地址后常驻
//   const stub = await createStubServer();   # 代码里用，stub.baseURL 填进设置

import http from 'node:http';

/** 从欢迎语里把 <<< >>> 包着的原文取出来（和 polish.js 的提示词格式一致） */
export function extractInputText(body) {
  const msgs = Array.isArray(body && body.messages) ? body.messages : [];
  const user = [...msgs].reverse().find((m) => m && m.role === 'user');
  const content = String((user && user.content) || '');
  const m = content.match(/<<<\n([\s\S]*?)\n>>>/);
  return m ? m[1] : content;
}

function normalize(text) {
  return `您好，${String(text).replace(/你/g, '您')}`;
}

function reply(model, text) {
  switch (model) {
    case 'stub-empty':
      return { status: 200, content: '' };
    case 'stub-long':
      return { status: 200, content: `${text}${text}` };
    case 'stub-drop-number':
      return { status: 200, content: text.replace(/\d/g, '') };
    case 'stub-tidy': {
      // 模拟「整理」：重排 + 列表化，事实一个不差（用来验证整理档不会误报）
      const items = String(text).split(/[。！？!?；;]/).map((x) => x.trim()).filter(Boolean);
      const parts = items.length > 1 ? items : String(text).split(/[，,]/).map((x) => x.trim()).filter(Boolean);
      const lines = parts.map((x) => x.replace(/[。！？!?；;，,]+$/, '')).filter(Boolean).reverse();
      return { status: 200, content: lines.map((x) => `- ${x}。`).join('\n') };
    }
    case 'stub-expand': {
      // 模拟「扩写」：只补衔接与省略，事实一个不加（验证扩写档不会误报）
      const t = String(text).replace(/[。！？!?]+$/, '');
      return { status: 200, content: `简单来说，${t}。具体来说，就是把上面这些事情说得更完整一些。` };
    }
    case 'stub-english':
      // 语言变了：任何一档都该报 E_GUARD_LANG
      return { status: 200, content: 'This note keeps the same facts.' };
    case 'stub-extra-fact':
      // 凭空多出一个数字：任何一档都该报警
      return { status: 200, content: `${normalize(text)}\n\n另外预算还要再砍 20%。` };
    case 'stub-refusal':
      return { status: 200, content: '作为一个 AI 语言模型，我无法协助完成这个请求。' };
    case 'stub-bad':
      return { status: 200, bad: true };
    case 'stub-badjson':
      return { status: 200, raw: '<html>not json</html>' };
    case 'stub-401':
      return { status: 401, error: 'Incorrect API key provided: sk-sm***' };
    case 'stub-404':
      return { status: 404, error: 'The model `stub-404` does not exist' };
    case 'stub-timeout':
      return { status: null };
    default:
      return { status: 200, content: normalize(text) };
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

/**
 * 起一个假服务。
 * @returns {Promise<{server:import('node:http').Server, port:number, origin:string, baseURL:string,
 *                    requests:Array<object>, close:() => Promise<void>}>}
 */
export function createStubServer(opts = {}) {
  const requests = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = String(req.url || '');

      if (url === '/__stats') {
        if (req.method === 'DELETE') {
          requests.length = 0;
          return sendJson(res, 200, { ok: true, count: 0 });
        }
        return sendJson(res, 200, { count: requests.length, requests });
      }

      if (req.method === 'GET' && url.endsWith('/models')) {
        requests.push({ at: Date.now(), method: 'GET', url, auth: String(req.headers.authorization || '') });
        return sendJson(res, 200, { object: 'list', data: [{ id: 'stub-normal', object: 'model' }] });
      }

      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      const model = String((body && body.model) || '');
      const text = extractInputText(body);
      requests.push({
        at: Date.now(),
        method: req.method,
        url,
        auth: String(req.headers.authorization || ''),
        model,
        charsIn: text.length,
        text,
      });

      if (!url.endsWith('/chat/completions')) return sendJson(res, 404, { error: { message: 'not found' } });

      const r = reply(model, text);
      if (r.status === null) {
        // 故意不响应：让客户端自己超时 / 被取消
        req.on('close', () => {});
        return;
      }
      if (r.error) return sendJson(res, r.status, { error: { message: r.error } });
      if (r.raw) {
        res.writeHead(r.status, { 'content-type': 'text/html' });
        return res.end(r.raw);
      }
      if (r.bad) return sendJson(res, r.status, { id: 'stub', object: 'chat.completion' });

      return sendJson(res, r.status, {
        id: 'stub',
        object: 'chat.completion',
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: r.content }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: Math.ceil(text.length * 1.2),
          completion_tokens: Math.ceil(String(r.content).length * 1.2),
          total_tokens: Math.ceil((text.length + String(r.content).length) * 1.2),
        },
      });
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port || 0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        port,
        origin: `http://127.0.0.1:${port}`,
        baseURL: `http://127.0.0.1:${port}/v1`,
        requests,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

// 直接 node 跑就当常驻假服务用
if (import.meta.url === `file://${process.argv[1]}`) {
  const stub = await createStubServer({ port: Number(process.env.PORT) || 0 });
  console.log(`假 OpenAI 服务已启动：${stub.baseURL}`);
  console.log('把这个地址填进「设置 → 服务地址」，模型名填 stub-normal 就能用。');
}
