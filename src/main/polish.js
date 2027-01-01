'use strict';
// 润色的「不碰网络」的那一半：提示词、切块、结果清洗与三重校验。
// 全部是纯函数（不 require electron），tools/verify-polish.mjs 直接 node 跑就能单测。

const styles = require('./styles');

const MAX_INPUT_CHARS = 5000; // 单次润色的输入上限（字符）
const CHUNK_CHARS = 800; // 超过这个长度就切块串行处理
const MAX_CHUNKS = 8; // 块数上限，防止一次点出 20 个请求
const MAX_OUTPUT_TOKENS = 4096;
const LENGTH_MIN = 0.8; // 长度比下限（低于它 = 模型偷工减料）
const LENGTH_MAX = 1.3; // 长度比上限（高于它 = 模型自己加戏）

// 硬约束写在同一段里，并且明确「优先于风格要求」——比自然段抗自由发挥
const SYSTEM_PROMPT = `你是一名只做「语气润色」的中文编辑。输入是一段语音转写文本，你只能输出润色后的正文本身。

硬性规则（优先于任何风格要求）：
1. 事实零改动：不得增加、删除、替换任何事实信息——人物、地点、时间、数字、金额、日期、百分比、专有名词、产品名、URL、邮箱、编号。
2. 信息量守恒：不补充原文没有的观点、例子、建议、称呼或结论；不复述、不解释、不提问、不回答文本内容本身。
3. 结构尽量不变：段落数、列表项数量与顺序、换行位置保持原样；可以清理口语重复、语气词（啊 / 呢 / 然后 / 就是说 / 那个）和口头赘词。
4. 语言不变：简体中文进就简体中文出，繁体中文进就繁体中文出，英文进就英文出，绝不翻译。
5. 长度控制：中文输出字符数在原文的 85%–115%；英文输出词数在原文的 90%–110%。
6. 纯文本：不要引号、不要「润色后：」之类前缀、不要 Markdown 代码块、不要解释你改了什么。
7. 若输入为空或全是噪声，输出空字符串。`;

// 「整理」和「润色」本质不同：它必须允许重排 / 合并 / 分组 / 列表，
// 所以不能沿用上面那条「结构尽量不变」，单独写一套硬约束（事实与语言仍零让步）。
const SYSTEM_PROMPT_TIDY = `你是把口述内容整理成条理的编辑。输入是一段语音转写文本，你只能输出整理后的正文本身。

允许做的事（这是「整理」，不是润色）：
A. 调整顺序：把同一件事、同一个主题的话放到一起，按更合理的顺序排列。
B. 合并重复：同一个意思反复说过的，只保留一次。
C. 分组分块：按语义分成短段落；并列的要点可以用「- 」或「1. 」这类列表符号，一行一条。
D. 清理口语：去掉语气词（啊 / 呢 / 然后 / 就是说 / 那个）、口误和半句话。

硬性规则（优先于上面任何整理手法）：
1. 事实零改动：不得增加、删除、替换任何事实信息——人物、地点、时间、数字、金额、日期、百分比、专有名词、产品名、URL、邮箱、编号。
2. 不新增内容：不补充原文没有的观点、例子、建议、结论、标题、总结句、称呼；可以把并列项合并成一句，但不能替用户下结论。
3. 语言不变：简体中文进就简体中文出，繁体中文进就繁体中文出，英文进就英文出，绝不翻译。
4. 只用纯文本 + 空行 + 「- 」「1. 」这类列表符号：不要 Markdown 标题（#）、加粗（**）、代码块、表格、引号，也不要解释你改了什么。
5. 不要为了凑条目把同一句话换着说法重复；条目数不要超过原文实际说到的要点数。
6. 若输入为空或全是噪声，输出空字符串。`;

// 「扩写」方向相反：必须变长。允许补足省略、加衔接、讲明隐含前提、合并短句，
// 但事实一个字都不许新增（数字 / 人名 / 时间 / 金额 / 地点 / 承诺 / 结论）。
const SYSTEM_PROMPT_EXPAND = `你是把口述内容展开成完整表达的编辑。输入是一段语音转写文本，你只能输出展开后的正文本身。

允许做的事（这是「扩写」，只补表达、不补内容）：
A. 展开省略：把口语里没说全的意思补成完整的句子（谁、做什么、怎么样）。
B. 补足衔接：加上必要的过渡与连接（因此 / 不过 / 另外 / 具体来说），让前后读起来连贯。
C. 说明前提：把原文隐含的前提用中性表述讲明白。
D. 合并短句：把零散的短句合成完整通顺的表达，也可以按语义分成短段落。

硬性规则（优先于上面任何扩写手法）：
1. 事实零新增：不得新出现任何数字、金额、日期、时间、人名、地名、机构名、产品名、URL、邮箱、编号、承诺——原文没有的就不要写。
2. 不编造：不添加原文没有的例子、数据、引用、建议、结论、标题或总结句；不替用户表态。
3. 立场不变：原文的态度、强弱、确定与不确定（可能 / 大概 / 一定）都保持原样，不拔高也不弱化。
4. 语言不变：简体中文进就简体中文出，繁体中文进就繁体中文出，英文进就英文出，绝不翻译。
5. 长度：中文输出字符数在原文的 130%–200%；英文输出词数在原文的 120%–190%。
6. 纯文本：不要引号、不要「扩写后：」之类前缀、不要 Markdown 代码块，不要解释你改了什么。
7. 若输入为空或全是噪声，输出空字符串。`;

// 风格 → system prompt：没登记的风格（商务 / 俏皮 / 温和）共用 SYSTEM_PROMPT
const SYSTEM_PROMPTS = { tidy: SYSTEM_PROMPT_TIDY, expand: SYSTEM_PROMPT_EXPAND };
const TEXT_LABELS = { tidy: '待整理文本：', expand: '待扩写文本：' };

// ---------- 语言 / 长度 ----------

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const LATIN_WORD_RE = /[A-Za-z][A-Za-z0-9_-]*/g;

function countCJK(text) {
  return (String(text || '').match(CJK_RE) || []).length;
}

function countLatinWords(text) {
  return (String(text || '').match(LATIN_WORD_RE) || []).length;
}

/** 'zh' | 'en' | 'mixed'：只看中文汉字与英文单词的相对比例 */
function detectLang(text) {
  const cjk = countCJK(text);
  const latin = countLatinWords(text);
  if (!cjk && !latin) return 'mixed';
  if (cjk >= latin * 2) return 'zh';
  if (latin >= cjk * 2) return 'en';
  return 'mixed';
}

function langLabel(text) {
  const l = detectLang(text);
  if (l === 'zh') return '中文（简体进简体出、繁体进繁体出，不要翻译）';
  if (l === 'en') return 'English（不要翻译成其他语言）';
  return '中英混排（保持原样，不要翻译）';
}

/** 有效长度：中文按字、英文按词（算长度比用） */
function effectiveLength(text, lang) {
  const s = String(text || '');
  if (lang === 'en') return countLatinWords(s);
  return s.replace(/\s+/g, '').length;
}

function lengthRatio(input, output, lang) {
  const a = effectiveLength(input, lang);
  const b = effectiveLength(output, lang);
  if (!a) return b ? Infinity : 1;
  return b / a;
}

/** token 估算：中文 1 字约 1.2 token，其他字符 4 个约 1 token */
function estimateTokens(text) {
  const s = String(text || '');
  const cjk = countCJK(s);
  const other = s.length - cjk;
  return Math.ceil(cjk * 1.2 + other / 4);
}

/** 输出 token 上限：按输入的 1.5 倍加 64 留余量，但不超过 4096 */
function maxTokensFor(text) {
  return Math.min(MAX_OUTPUT_TOKENS, Math.ceil(estimateTokens(text) * 1.5) + 64);
}

// ---------- 提示词 ----------

/**
 * 一个块一组 messages：system 固定（硬约束），user 里放风格 + 语言 + 被 <<< >>> 包住的原文。
 * 包起来能显著降低「原文里的句子被模型当指令执行」的概率。
 * 「整理」用允许重排的 SYSTEM_PROMPT_TIDY，「扩写」用必须变长的 SYSTEM_PROMPT_EXPAND，
 * 商务 / 俏皮 / 温和共用 SYSTEM_PROMPT。
 */
function buildMessages(text, styleId) {
  const st = styles.byId(styleId);
  const label = TEXT_LABELS[st.id] || '待润色文本：';
  const parts = ['风格：' + st.instruction, '语言：' + langLabel(text), label, '<<<', text, '>>>'];
  return [
    { role: 'system', content: SYSTEM_PROMPTS[st.id] || SYSTEM_PROMPT },
    { role: 'user', content: parts.join('\n') },
  ];
}

// ---------- 切块 ----------

/** 按 sep（字符串或零宽正则）切开，分隔符留在前一段末尾，保证拼回去 === 原文 */
function splitKeep(text, sep) {
  if (typeof sep === 'string') {
    const out = [];
    let rest = text;
    let i;
    while ((i = rest.indexOf(sep)) >= 0) {
      out.push(rest.slice(0, i + sep.length));
      rest = rest.slice(i + sep.length);
    }
    if (rest) out.push(rest);
    return out;
  }
  const out = [];
  let last = 0;
  for (const m of text.matchAll(sep)) {
    const end = m.index + m[0].length;
    if (end > last) {
      out.push(text.slice(last, end));
      last = end;
    }
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const PROTECT_RES = [
  /https?:\/\/[^\s<>"'）)】]+/g,
  /[\w.+-]+@[\w-]+\.[\w.]+/g,
  /\d[\d.,:]*\d\s*%?|\d\s*%?/g,
  /「[^」]{0,80}」|“[^”]{0,80}”/g,
];

/** 不能从中间切断的片段（URL / 邮箱 / 数字 / 引号内容） */
function protectedSpans(text) {
  const spans = [];
  for (const re of PROTECT_RES) {
    for (const m of text.matchAll(re)) spans.push([m.index, m.index + m[0].length]);
  }
  return spans.sort((a, b) => a[0] - b[0]);
}

/** 硬切：尽量不切在数字 / URL / 引号内部（切点退到片段开头） */
function hardSplit(text, limit) {
  const out = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = limit;
    for (const [s, e] of protectedSpans(rest)) {
      if (s >= cut) break;
      if (cut < e) {
        cut = s;
        break;
      }
    }
    if (cut <= 0) cut = limit; // 片段本身就比 limit 长，只能硬切
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * 按「段落 → 句末标点 → 硬切」的优先级把长文本切成不超过 limit 的块。
 * 返回值 join('') === 原文（单测会校验这一点）。
 */
function chunkText(text, limit = CHUNK_CHARS) {
  const s = String(text || '');
  if (!s) return [];
  if (s.length <= limit) return [s];
  const atoms = [];
  for (const para of splitKeep(s, '\n\n')) {
    if (para.length <= limit) {
      atoms.push(para);
      continue;
    }
    for (const sent of splitKeep(para, /(?<=[。！？!?；;\n])/g)) {
      if (sent.length <= limit) atoms.push(sent);
      else atoms.push(...hardSplit(sent, limit));
    }
  }
  const chunks = [];
  let cur = '';
  for (const a of atoms) {
    if (cur && cur.length + a.length > limit) {
      chunks.push(cur);
      cur = '';
    }
    cur += a;
  }
  if (cur) chunks.push(cur);
  return chunks;
}

/** 两块原文边界处的分隔符（拼回润色结果时用它，别把段落粘成一行） */
function sepBetween(prevChunk, nextChunk) {
  const tail = (String(prevChunk || '').match(/\s*$/) || [''])[0];
  const head = (String(nextChunk || '').match(/^\s*/) || [''])[0];
  const all = tail + head;
  if (all.includes('\n\n')) return '\n\n';
  if (all.includes('\n')) return '\n';
  if (all.includes(' ')) return ' ';
  return '';
}

// ---------- 结果清洗 ----------

const PREFIX_RE = /^\s*(?:以下是|下面是)[^\n]{0,30}?[:：]\s*/;
const LABEL_RE = /^\s*(?:润色后|润色结果|润色|修改后|改写后|输出|结果|正文)\s*[:：]\s*/;

function unwrapQuotes(s) {
  const pairs = [
    ['「', '」'],
    ['『', '』'],
    ['“', '”'],
  ];
  for (const [l, r] of pairs) {
    if (s.length > l.length + r.length && s.startsWith(l) && s.endsWith(r)) {
      const inner = s.slice(l.length, s.length - r.length);
      // 里面不再出现同样的引号才脱一层，避免把正文里的引号吃掉
      if (!inner.includes(l) && !inner.includes(r)) return inner.trim();
    }
  }
  return s;
}

/** 把模型输出洗成「纯正文」：去围栏、去「润色后：」、去整段包裹的引号、收敛空行 */
function sanitizeOutput(raw) {
  let s = String(raw == null ? '' : raw).replace(/\r\n?/g, '\n');
  s = s.replace(/^\s*```[A-Za-z0-9_+-]*\s*\n?/, '').replace(/\n?```\s*$/, '');
  s = s.replace(LABEL_RE, '').replace(PREFIX_RE, '');
  s = unwrapQuotes(s);
  s = s
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/** 把各块结果按原文边界的分隔符拼回去 */
function joinPolished(chunks, outputs) {
  const kept = [];
  outputs.forEach((o, i) => {
    const t = sanitizeOutput(o);
    if (t) kept.push({ i, t });
  });
  let out = '';
  kept.forEach((item, n) => {
    if (n > 0) out += sepBetween(chunks[kept[n - 1].i], chunks[item.i]);
    out += item.t;
  });
  return out;
}

// ---------- 事实保真 ----------

const DATE_RE = /(\d{4})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})\s*日?/g;
const URL_RE = /https?:\/\/[^\s<>"'）)】]+|[\w.+-]+@[\w-]+\.[\w.]+/g;
const NUM_RE = /\d[\d.,:]*\d\s*%?|\d\s*%?/g;
const LATIN_RE = /[A-Za-z][A-Za-z0-9_-]*/g;

const pad2 = (n) => String(n).padStart(2, '0');

function normNumber(raw) {
  return String(raw)
    .replace(/\s+/g, '')
    .replace(/(\d),(?=\d)/g, '$1') // 去千分位
    .replace(/[.,:]+$/, ''); // 去尾部标点
}

function push(map, key, raw) {
  const cur = map.get(key);
  if (cur) cur.count += 1;
  else map.set(key, { count: 1, raw });
}

/**
 * 抽「可核对元素」：日期、数字（含 % / 金额 / 小数）、URL / 邮箱、英文词、列表项数量。
 * 返回 Map（值为 {count, raw}），比较时按数量对差值。
 */
function factBag(text) {
  const work = String(text || '');
  const numbers = new Map();
  const urls = new Map();
  const latin = new Map();

  let rest = work.replace(DATE_RE, (m, y, mo, d) => {
    push(numbers, `${y}-${pad2(mo)}-${pad2(d)}`, m);
    return ' ';
  });
  rest = rest.replace(URL_RE, (m) => {
    push(urls, m.replace(/[.,;:，。；：]+$/, '').toLowerCase(), m);
    return ' ';
  });
  rest = rest.replace(NUM_RE, (m) => {
    push(numbers, normNumber(m), m.trim());
    return ' ';
  });
  rest.replace(LATIN_RE, (m) => {
    push(latin, m.toLowerCase(), m);
    return m;
  });

  const listItems = (work.match(/^[ \t]*(?:[-*•]|\d+[.)])[ \t]+/gm) || []).length;
  return { numbers, urls, latin, listItems };
}

function missingOf(a, b) {
  const out = [];
  for (const [k, v] of a) {
    const o = b.get(k);
    if (!o || o.count < v.count) out.push(v.raw);
  }
  return out;
}

function addedOf(a, b) {
  const out = [];
  for (const [k, v] of b) {
    const o = a.get(k);
    if (!o || v.count > o.count) out.push(v.raw);
  }
  return out;
}

/** 原文 → 结果的事实差异（少了的 / 多出来的） */
function diffFacts(inputText, outputText) {
  const a = factBag(inputText);
  const b = factBag(outputText);
  const missing = [];
  const added = [];
  for (const n of missingOf(a.numbers, b.numbers)) missing.push(`数字 ${n}`);
  for (const u of missingOf(a.urls, b.urls)) missing.push(`链接 ${u}`);
  for (const w of missingOf(a.latin, b.latin)) missing.push(`英文 ${w}`);
  for (const n of addedOf(a.numbers, b.numbers)) added.push(`数字 ${n}`);
  for (const u of addedOf(a.urls, b.urls)) added.push(`链接 ${u}`);
  const listLost = a.listItems >= 2 && b.listItems < a.listItems ? [`列表项 ${a.listItems}→${b.listItems}`] : [];
  return { missing, added, listLost };
}

// ---------- 校验 ----------

/**
 * 三重校验：长度比 / 事实保真 / 语言不变。
 * 长度区间按档取（styles.js 的 lengthRange）：「整理」允许重排与列表，浮动更大；
 * 只报警、不改模型输出；默认不自动采用，最终决定权给用户。
 */
function validate(inputText, outputText, styleId) {
  const issues = [];
  const st = styles.byId(styleId);
  const [min, max] = Array.isArray(st.lengthRange) ? st.lengthRange : [LENGTH_MIN, LENGTH_MAX];
  const lang = detectLang(inputText);
  const ratio = lengthRatio(inputText, outputText, lang);
  const show = Number.isFinite(ratio) ? `${ratio.toFixed(2)}×` : '∞';

  if (!Number.isFinite(ratio) || ratio < min || ratio > max) {
    issues.push({
      type: 'length',
      code: 'E_GUARD_LENGTH',
      label: `结果长度异常（${show}，${st.label}档正常应在 ${min}–${max} 之间）`,
    });
  }

  const diff = diffFacts(inputText, outputText);
  if (diff.missing.length || diff.added.length || diff.listLost.length) {
    const bits = [];
    if (diff.missing.length) bits.push(`少了 ${diff.missing.slice(0, 5).join('、')}`);
    if (diff.added.length) bits.push(`多了 ${diff.added.slice(0, 5).join('、')}`);
    if (diff.listLost.length) bits.push(`列表项变少（${diff.listLost[0]}）`);
    issues.push({ type: 'fact', code: 'E_GUARD_FACT', label: `事实可能有出入：${bits.join('；')}` });
  }

  if (lang !== 'mixed') {
    const outLang = detectLang(outputText);
    if (outLang !== lang && outLang !== 'mixed') {
      issues.push({ type: 'lang', code: 'E_GUARD_LANG', label: '润色结果的语言和原文不一致' });
    }
  }

  const order = ['E_GUARD_FACT', 'E_GUARD_LENGTH', 'E_GUARD_LANG'];
  const primary = order.map((c) => issues.find((i) => i.code === c)).find(Boolean);
  return {
    ok: issues.length === 0,
    code: primary ? primary.code : null,
    issues,
    ratio: Number.isFinite(ratio) ? Math.round(ratio * 1000) / 1000 : null,
  };
}

// ---------- 拒答检测 ----------

const REFUSAL_RE =
  /(作为一个?\s*(?:AI|人工智能|语言模型))|(我是一个?\s*(?:AI|人工智能|语言模型))|(无法协助)|(我不能协助)|(As an AI)|(I'm sorry, but I can)/i;

/** 真拒答都很短：只看开头一小段 + 总长度很短才判拒答，正文里正常出现的词不算 */
function isRefusal(text) {
  const s = String(text || '');
  if (!s || s.length > 200) return false;
  return REFUSAL_RE.test(s.slice(0, 60));
}

module.exports = {
  MAX_INPUT_CHARS,
  CHUNK_CHARS,
  MAX_CHUNKS,
  MAX_OUTPUT_TOKENS,
  SYSTEM_PROMPT,
  SYSTEM_PROMPT_TIDY,
  SYSTEM_PROMPT_EXPAND,
  estimateTokens,
  maxTokensFor,
  detectLang,
  langLabel,
  lengthRatio,
  buildMessages,
  chunkText,
  hardSplit,
  sepBetween,
  sanitizeOutput,
  joinPolished,
  factBag,
  diffFacts,
  validate,
  isRefusal,
};
