'use strict';
// 润色风格是**数据不是代码**：加一档风格只改这个数组，渲染进程的风格菜单会自动多一项。
// 这里是纯数据，不 require electron，tools/verify-polish.mjs 能直接用 node 跑。

const STYLES = [
  {
    id: 'business',
    label: '商务',
    temperature: 0.4,
    // 长度比允许区间：0.85–1.15 是提示词的要求，这里留一点余量给模型
    lengthRange: [0.8, 1.3],
    instruction:
      '把文本改写为商务书面表达：措辞克制、专业、结论先行；去掉口头语、语气词、重复与犹豫；' +
      '句子完整、主语清晰；不使用夸张、感叹、网络用语、表情符号。适合邮件、汇报、会议纪要。',
  },
  {
    id: 'playful',
    label: '俏皮',
    temperature: 0.6,
    lengthRange: [0.8, 1.3],
    instruction:
      '在信息完全不变的前提下把语气改得轻松俏皮：可以用口语化短句、轻微幽默和活泼标点（感叹号最多 2 个）；' +
      '不得嘲讽、不得玩梗解释、不得加表情符号、不得为了好笑而改动事实或专业信息。',
  },
  {
    id: 'gentle',
    label: '温和',
    temperature: 0.4,
    lengthRange: [0.8, 1.3],
    instruction:
      '把语气改得温和、体贴、有分寸：多用缓和表达（可以 / 建议 / 不妨 / 或许），减少命令式与绝对化措辞' +
      '（必须 / 一定 / 绝对 / 马上）；保留礼貌但不过度客套，不撒娇、不夸张。',
  },
  {
    id: 'tidy',
    label: '整理',
    temperature: 0.3,
    // 「整理」要重排 / 分组 / 列表，长度本来就该浮动更大：合并重复会变短，加条目符号会变长
    lengthRange: [0.6, 1.8],
    // 允许调整结构与顺序 → 用另一套 system prompt（不再要求「结构尽量不变」）
    restructure: true,
    instruction:
      '把口述内容整理得有条理：调整顺序、合并重复、按语义分组成短段落，' +
      '并列的要点可以用「- 」或「1. 」一行一条来体现层次；语气保持中性，不加工修辞。',
  },
];

/** 渲染进程能拿到的字段（instruction 是提示词，不必下发，但也不敏感） */
function list() {
  return STYLES.map((s) => ({ id: s.id, label: s.label, temperature: s.temperature, restructure: !!s.restructure }));
}

function has(id) {
  return STYLES.some((s) => s.id === id);
}

/** 未知名一律退回第一档，避免渲染进程传个乱七八糟的 id 就把请求发出去 */
function byId(id) {
  return STYLES.find((s) => s.id === id) || STYLES[0];
}

function labelOf(id) {
  return byId(id).label;
}

module.exports = { list, has, byId, labelOf, STYLES };
