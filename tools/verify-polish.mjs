// 润色纯函数单测（不启动 Electron、不联网）：
// 校验提示词、切块、结果清洗、长度/事实/语言三重校验、拒答检测。
// 用法：npm run verify:polish

import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const polish = require(path.join(process.cwd(), 'src/main/polish.js'));
const styles = require(path.join(process.cwd(), 'src/main/styles.js'));

const results = [];
const ok = (m) => {
  results.push(['✓', m]);
  console.log('✓ ' + m);
};
const bad = (m) => {
  results.push(['✗', m]);
  console.log('✗ ' + m);
};

function check(name, fn) {
  try {
    fn();
    ok(name);
  } catch (err) {
    bad(`${name} —— ${err && err.message ? err.message : err}`);
  }
}

function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${label || ''}期望 ${b}，实际 ${a}`);
}

function truthy(v, label) {
  if (!v) throw new Error(label || '断言失败');
}

// ---------- 风格 ----------

check('内置 5 档风格（3 组：文本润色 / 整理概括 / 扩写内容），字段齐全', () => {
  const list = styles.list();
  eq(list.map((s) => s.id), ['business', 'playful', 'gentle', 'tidy', 'expand']);
  eq(list.map((s) => s.label), ['商务', '俏皮', '温和', '整理概括', '扩写']);
  eq(list.map((s) => s.verb), ['润色', '润色', '润色', '整理', '扩写']);
  // 菜单分组：前三档一组、整理一档、扩写一档（分组只是视觉，档位 id / 提示词不变）
  eq(list.map((s) => s.group), ['polish', 'polish', 'polish', 'organize', 'expand']);
  eq([...new Set(list.map((s) => s.groupLabel))], ['文本润色', '整理概括', '扩写内容']);
  for (const s of list) truthy(typeof s.temperature === 'number' && s.temperature > 0, `${s.id} 缺 temperature`);
});

check('未知风格 id 退回第一档（不把乱填的 id 发出去）', () => {
  eq(styles.byId('nope').id, 'business');
  eq(styles.has('business'), true);
  eq(styles.has('nope'), false);
});

// ---------- 提示词 ----------

check('提示词带硬约束 + 风格 instruction + <<< >>> 包裹原文', () => {
  const text = '我们明天下午三点开会。';
  const msgs = polish.buildMessages(text, 'gentle');
  eq(msgs.length, 2);
  eq(msgs[0].role, 'system');
  truthy(msgs[0].content.includes('事实零改动'), '系统提示缺事实规则');
  truthy(msgs[0].content.includes('85%–115%'), '系统提示缺长度区间');
  truthy(msgs[0].content.includes('优先于任何风格要求'), '系统提示缺优先级声明');
  eq(msgs[1].role, 'user');
  truthy(msgs[1].content.includes('温和'), 'user 里没有风格 instruction');
  truthy(msgs[1].content.includes(`<<<\n${text}\n>>>`), '原文没有被 <<< >>> 包住');
});

check('语言标签按中英文自动切换', () => {
  truthy(polish.langLabel('今天天气不错').includes('中文'));
  truthy(polish.langLabel('hello world this is a test').includes('English'));
});

check('「整理」用单独一套 system prompt（允许重排，不再要求结构不变）', () => {
  const biz = polish.buildMessages('一段话。', 'business');
  const tidy = polish.buildMessages('一段话。', 'tidy');
  eq(biz[0].content, polish.SYSTEM_PROMPT);
  eq(tidy[0].content, polish.SYSTEM_PROMPT_TIDY);
  truthy(tidy[0].content.includes('调整顺序') && tidy[0].content.includes('合并重复'), '整理提示词缺重排说明');
  truthy(!tidy[0].content.includes('结构尽量不变'), '整理档不该再要求结构不变');
  truthy(biz[0].content.includes('结构尽量不变'), '商务档应保留结构不变');
  truthy(tidy[1].content.includes('待整理文本：'), '整理档 user 文案不对');
  truthy(biz[1].content.includes('待润色文本：'), '润色档 user 文案不对');
  truthy(tidy[1].content.includes(`<<<\n一段话。\n>>>`), '原文没被 <<< >>> 包住');
});

check('「扩写」用第三套 system prompt（要求变长、禁止新增事实）', () => {
  const ex = polish.buildMessages('一段话。', 'expand');
  eq(ex[0].content, polish.SYSTEM_PROMPT_EXPAND);
  truthy(ex[0].content.includes('130%–200%'), '扩写提示词缺长度区间');
  truthy(ex[0].content.includes('事实零新增'), '扩写提示词缺事实约束');
  truthy(ex[0].content.includes('立场不变'), '扩写提示词缺立场约束');
  truthy(!ex[0].content.includes('结构尽量不变'), '扩写档不该要求结构不变');
  truthy(ex[1].content.includes('待扩写文本：'), '扩写档 user 文案不对');
  truthy(ex[1].content.includes(`<<<\n一段话。\n>>>`), '原文没被 <<< >>> 包住');
  for (const id of ['business', 'playful', 'gentle']) {
    eq(polish.buildMessages('一段话。', id)[0].content, polish.SYSTEM_PROMPT, id + ' 的 system prompt 被改动了');
  }
});

// ---------- 切块 ----------

check('短文本不切块', () => {
  const t = '一句话。';
  eq(polish.chunkText(t), [t]);
});

check('长文本切块：拼回去等于原文，且每块不超上限', () => {
  const t = '第一句话讲的是需求。'.repeat(120); // 约 1200 字
  const chunks = polish.chunkText(t, 800);
  truthy(chunks.length > 1, '没切块');
  eq(chunks.join(''), t, '拼回去和原文不一致：');
  for (const c of chunks) truthy(c.length <= 800, `块长度 ${c.length} 超过 800`);
  for (const c of chunks) truthy(c.endsWith('。'), `块没有在句末切开：${JSON.stringify(c.slice(-6))}`);
});

check('5000 字上限的文本块数不超过 8', () => {
  const chips = polish.chunkText('字'.repeat(5000), 800);
  truthy(chips.length <= polish.MAX_CHUNKS, `块数 ${chips.length} 超过 ${polish.MAX_CHUNKS}`);
  eq(chips.join(''), '字'.repeat(5000));
});

check('硬切不切在 URL 中间', () => {
  const prefix = '啊'.repeat(780);
  const url = 'https://example.com/path/to/very/long/resource?id=12345';
  const t = `${prefix} ${url} 结束`;
  const chunks = polish.chunkText(t, 800);
  eq(chunks.join(''), t, '拼回去和原文不一致：');
  truthy(!chunks[0].includes('http'), '第一块把 URL 切断了');
  truthy(chunks[1].startsWith('https://'), '第二块不是从 URL 开头起');
});

check('段落之间切块时保留换行', () => {
  const a = '甲'.repeat(500);
  const b = '乙'.repeat(500);
  const t = `${a}\n\n${b}`;
  const chunks = polish.chunkText(t, 800);
  eq(chunks.join(''), t, '拼回去和原文不一致：');
  eq(polish.sepBetween(chunks[0], chunks[1]), '\n\n');
});

// ---------- 结果清洗 ----------

check('清洗：去代码围栏 / 「润色后：」前缀 / 整段引号', () => {
  eq(polish.sanitizeOutput('```text\n润色后：你好呀。\n```'), '你好呀。');
  eq(polish.sanitizeOutput('润色结果：「你好呀。」'), '你好呀。');
  eq(polish.sanitizeOutput('“你好呀。”'), '你好呀。');
  eq(polish.sanitizeOutput('  多行\n\n\n\n空行  '), '多行\n\n空行');
});

check('清洗：正文内部的引号不被吃掉', () => {
  const t = '他说「明天见」，然后就走了。';
  eq(polish.sanitizeOutput(t), t);
});

check('多块结果按原文分隔符拼回去', () => {
  const chunks = ['第一段。', '\n\n第二段。'];
  eq(polish.joinPolished(chunks, ['第一段变体。', '第二段变体。']), '第一段变体。\n\n第二段变体。');
});

check('空块结果直接跳过，不留下多余分隔符', () => {
  eq(polish.joinPolished(['甲。', '乙。'], ['', '乙变体。']), '乙变体。');
});

// ---------- 三重校验 ----------

const ZH = '我们明天下午三点开会，讨论 2026 年的预算，大概 35% 要砍掉。';

check('正常润色：长度 / 事实 / 语言都通过', () => {
  const out = `您好，${ZH}`;
  const r = polish.validate(ZH, out);
  eq(r.ok, true, '不该报错：');
  eq(r.code, null);
});

check('长度 1.8×：报 E_GUARD_LENGTH', () => {
  const t = '今天天气不错我们出去走走吧顺便买点东西回来';
  const r = polish.validate(t, `${t}${t}`);
  eq(r.ok, false);
  truthy(r.issues.some((i) => i.code === 'E_GUARD_LENGTH'), '没报长度异常');
  eq(r.code, 'E_GUARD_LENGTH');
});

check('长度被砍掉一半：报 E_GUARD_LENGTH', () => {
  const t = '今天天气不错我们出去走走吧顺便买点东西回来';
  const r = polish.validate(t, t.slice(0, Math.floor(t.length * 0.5)));
  truthy(r.issues.some((i) => i.code === 'E_GUARD_LENGTH'), '没报长度异常');
});

check('丢了数字：报 E_GUARD_FACT 并点名少了什么', () => {
  const r = polish.validate(ZH, ZH.replace(/\d/g, ''));
  eq(r.ok, false);
  eq(r.code, 'E_GUARD_FACT');
  truthy(r.issues[0].label.includes('少了'), '提示里没说少了什么：' + r.issues[0].label);
});

check('凭空多了数字：报 E_GUARD_FACT', () => {
  const r = polish.validate('预算要砍掉一些。', '预算要砍掉 35%。');
  eq(r.code, 'E_GUARD_FACT');
  truthy(r.issues[0].label.includes('多了'), '提示里没说明多了什么：' + r.issues[0].label);
});

check('丢了链接：报 E_GUARD_FACT', () => {
  const inText = '看这个 https://example.com/a?b=1 里面有说明。';
  const r = polish.validate(inText, '看这个页面里面有说明。');
  eq(r.code, 'E_GUARD_FACT');
  const fact = r.issues.find((i) => i.type === 'fact');
  truthy(fact && fact.label.includes('链接'), '没点名链接：' + JSON.stringify(r.issues));
});

check('日期换个写法（2026-12-31 / 2026年12月31日）不算事实变化', () => {
  const r = polish.validate('会议定在 2026-12-31 上午十点。', '会议定在 2026年12月31日上午十点。');
  eq(r.ok, true, '误报了：' + JSON.stringify(r.issues));
});

check('语言被换掉：报语言不一致', () => {
  const r = polish.validate('今天天气不错我们出去走走吧', 'The weather is really nice today, why not go out for a walk.');
  truthy(r.issues.some((i) => i.type === 'lang'), '没报语言不一致：' + JSON.stringify(r.issues));
});

check('列表项变少：报事实异常', () => {
  const inText = '- 第一项\n- 第二项\n- 第三项';
  const r = polish.validate(inText, '- 第一项\n- 第二项');
  truthy(r.issues.some((i) => i.type === 'fact'), '没报列表项变少');
});

check('纯文本差异不乱报（空行 / 空格抖动）', () => {
  const r = polish.validate('你好 我是 测试。', '你好，我是测试。');
  eq(r.ok, true, '误报了：' + JSON.stringify(r.issues));
});

check('「整理」允许重排：顺序 / 结构变了但事实一致 → 不报警', () => {
  const inText = '明天三点开会。预算要砍掉 35%。会议在 2026-12-31 上午。';
  const out = '2026-12-31 上午开会，三点开始。\n\n- 预算要砍掉 35%';
  const r = polish.validate(inText, out, 'tidy');
  eq(r.ok, true, '整理档误报了：' + JSON.stringify(r.issues));
});

check('长度阈值按档分开：1.4× 在「整理」档通过、在商务档报警', () => {
  const t = '今天天气不错我们出去走走吧顺便买点东西回来';
  const out = `${t}已经按主题分组。`;
  const tidy = polish.validate(t, out, 'tidy');
  eq(tidy.ok, true, '整理档不该报长度：' + JSON.stringify(tidy.issues));
  const biz = polish.validate(t, out, 'business');
  eq(biz.code, 'E_GUARD_LENGTH');
});

check('「整理」档事实与语言校验照旧保留', () => {
  const lost = polish.validate('预算要砍掉 35%。', '预算要砍掉。', 'tidy');
  eq(lost.code, 'E_GUARD_FACT');
  const extra = polish.validate('预算要砍掉一些。', '预算要砍掉 20%。', 'tidy');
  eq(extra.code, 'E_GUARD_FACT');
  const lang = polish.validate('今天天气不错我们出去走走吧', 'The weather is nice today, let us go out for a walk.', 'tidy');
  truthy(lang.issues.some((i) => i.type === 'lang'), '没报语言不一致');
});

check('「扩写」长度区间独立：2× 通过，商务 / 整理都报警', () => {
  const t = '今天天气不错我们出去走走吧顺便买点东西回来';
  const out = `${t}，把前后意思说完整一些，也把省略的主语补上`;
  const ex = polish.validate(t, out, 'expand');
  eq(ex.ok, true, '扩写档误报了：' + JSON.stringify(ex.issues));
  eq(polish.validate(t, out, 'business').code, 'E_GUARD_LENGTH');
  eq(polish.validate(t, out, 'tidy').code, 'E_GUARD_LENGTH');
});

check('「扩写」短句展开到 2.9× 也算正常，3.5× 才报警', () => {
  const t = '明天下午三点开会，讨论预算。'; // 13 字
  const short = polish.validate(t, '简单来说，明天下午三点开会，讨论预算。具体来说，就是把上面这些事情说得更完整一些。', 'expand');
  truthy(short.ratio > 2.8, '这条用例没到 2.8×：' + short.ratio);
  eq(short.ok, true, '短句展开被误报：' + JSON.stringify(short.issues));
  const fat = `${t}${'把话说得更完整一些，让前后的意思连起来。'.repeat(5)}`;
  eq(polish.validate(t, fat, 'expand').code, 'E_GUARD_LENGTH');
});

check('「扩写」新增数字 / 丢数字 / 换语言都要报警', () => {
  const inText = '明天下午三点开会，讨论 2026 年的预算。';
  eq(polish.validate(inText, '明天下午三点开会，讨论 2026 年的预算，大概要砍掉 35%。', 'expand').code, 'E_GUARD_FACT');
  eq(polish.validate(inText, '明天下午开会，讨论预算的事情，需要说清楚。', 'expand').code, 'E_GUARD_FACT');
  const lang = polish.validate('今天天气不错我们出去走走吧', 'This note keeps the same facts.', 'expand');
  truthy(lang.issues.some((i) => i.type === 'lang'), '没报语言不一致：' + JSON.stringify(lang.issues));
  eq(lang.code, 'E_GUARD_LANG');
});

// ---------- 拒答 / token ----------

check('拒答文案能识别，正常长文不误判', () => {
  eq(polish.isRefusal('作为一个 AI 语言模型，我无法协助完成这个请求。'), true);
  eq(polish.isRefusal('很抱歉，我无法协助处理这段内容。'), true);
  eq(polish.isRefusal('会议纪要：讨论了预算与排期。'), false);
  // 正文里真的谈论「无法协助」这件事，但文本很长，不能被当成拒答
  const long = `会议里提到有人担心系统可能无法协助新同事上手，${'这个议题聊了很久。'.repeat(30)}`;
  truthy(long.length > 200, '测试文本不够长');
  eq(polish.isRefusal(long), false, '长文本不该判成拒答');
});

check('token 估算与输出上限', () => {
  eq(polish.estimateTokens('你好'), 3);
  truthy(polish.estimateTokens('hello world') >= 2, '英文估算异常');
  eq(polish.maxTokensFor('字'.repeat(5000)), polish.MAX_OUTPUT_TOKENS);
  truthy(polish.maxTokensFor('短文本') < 200, '短文本的输出上限不该这么大');
});

const failed = results.filter((r) => r[0] === '✗').length;
console.log(`\n润色纯函数测试：${results.length - failed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
