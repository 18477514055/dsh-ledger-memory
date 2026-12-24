/**
 * 尾置自检钩子（Transient Epilogue Hook）—— **零 AI 成本的 L-1**。
 *
 * ★ 要解决的问题（用户 2026-11-18 亲口指出的那件事）：
 *   *"看样子我们的插件还是有点缺陷…无法让模型真正无感的记住所有细节，持续推进，
 *    你看现在就需要我提醒了。"*
 *   具体形态：注入里明明写着「全量压缩线 70%」，模型却在压缩后把它当**任意值**去推理，
 *   "发现"了一个不存在的缺陷 —— **不是记不住数字，是没记住"为什么是这个数字"**
 *   这件事该发生在**决定要不要开口之前**，而它发生在了**开口之后**。
 *
 * ★★ 为什么是"条件触发"而不是"每回合常驻"（这条有实测依据，不是我的偏好）：
 *   报告 001 引的消融实验（Meta，`Always inject` vs `Selective reminder / silence`）
 *   在 Airline 域上**强制每步提醒比选择性静默低 6.0 个点**（72.0% vs 78.0），
 *   作者的结论是 *"unnecessary interventions can be harmful rather than merely redundant"*
 *   —— 多余的干预**不只是冗余，是有害的**：它会凭空提出一个"你该核查"的疑虑。
 *   ⇒ 所以本模块**只在命中的那一回合**开口，并且**一回合最多一次**、**查过就静默**。
 *
 * ★★★ 为什么不能挂在 `renderInjection` 的末尾（这是工程上的硬约束）：
 *   `renderInjection` 整段受**指纹去重**保护 —— 台账没变时它一个字都不发。
 *   把钩子拼在那里面，等于「台账越稳，钩子越不出现」，正好把最需要它的那些回合漏掉。
 *   ⇒ 本钩子**必须独立于指纹**：大块不动（保住 prompt 缓存），只在末尾追加这一小段。
 *   ★ 这也正是 D150 实测过的那条物理定律：**追加型注入只为自己付费**。
 *
 * ★★ 与「第二个 AI」的关系（D397 的 I1/I2）：
 *   本模块**零外部模型调用**、零依赖、纯函数 + 一次正则匹配（< 1 ms）。
 *   它是 I2 里那个「机械等价物」的**主线实现**，不是增量 —— 判官（P4）永远是旁路。
 */

/** 钩子正文的硬上限（字符）。超了就是文案写胖了，自检会红。 */
export const EPILOGUE_MAX_CHARS = 420;

/**
 * 四类高危触发信号。
 *
 * ★ 判据只吃**用户本人这一回合说的话**（`source.kind === "user"`），
 *   绝不扫我们自己的注入 —— 我们每一份注入里都写着「默认」「水位」，
 *   拿它当输入等于**每回合必触发**，那就退化成 Q3 里那个有害的 Always-on。
 *
 * ★ 正则宁可**宽**（多开一次嘴的代价是一百来个字符），不可窄：
 *   漏掉一次的代价是模型又"发现"一个不存在的缺陷（用户得再提醒一次）。
 */
export const EPILOGUE_TRIGGERS = [
  {
    id: "correction",
    label: "用户纠正",
    // 用户明确指出"你错了/我早说过" —— 这类回合几乎必然涉及"当初为什么这么定"。
    re: /(不对|忘了|忘记|记不住|之前不是|我们已经|怎么又|你没回答|你到底|不是这样|记错|早就|我说过|提醒)/,
  },
  {
    id: "threshold",
    label: "阈值口径",
    // 数字 + 单位、或本项目里那些**有专门含义**的词。
    // ★★ 这里**刻意不用 `\b`**（情形 86① 的守卫要求：含中文的字面量正则里不许出现 `\b`）：
    //   改用否定前瞻 `(?![A-Za-z0-9])` —— 语义等价，且不会因为"汉字不属于 `\w`"而恒不匹配。
    re: /(\d{1,3}\s*%|\d+\s*[kK](?![A-Za-z0-9])|\d+\s*[万兆]|水位|阈值|分母|内核线|压缩线|默认值|上限|maxTokens|window|窗口)/i,
  },
  {
    id: "precedent",
    label: "历史决策",
    // "之前不是这么定的吧 / 哪一次决定的 / 为什么要这么设" —— 要答案只有台账里有。
    re: /(之前|以前|上次|哪一次|哪次|哪个决策|为什么设|为什么是|当初|原来|早先|先例|D\d{1,3}(?![0-9A-Za-z]))/i,
  },
];

/** 一旦本回合已经查过记忆面，钩子就该闭嘴（报告 Q3 的要求：查过即静默）。 */
export const MEMORY_QUERY_TOOLS = new Set([
  "ledger_search",
  "ledger_read",
  "ledger_recall",
  "ledger_log",
  "ledger_extension",
  "ledger_goals",
  "ledger_lessons",
  "ledger_status",
  "ledger_map",
  "ledger_opinions",
]);

/**
 * 判这一回合要不要开口。**纯函数**（自检直接喂它，不碰 state、不碰磁盘）。
 *
 * @param {object} o
 * @param {string|undefined} o.userText 用户这一回合本人说的最后一条（已过滤插件注入）
 * @param {boolean} o.afterCompaction  本步是不是"压缩后的第一拍"
 * @param {boolean} [o.alreadyQueried]  本回合是否已经调过记忆面工具
 * @param {boolean} [o.sent]           本回合是否已经发过钩子
 * @param {boolean} [o.enabled]        设置项 `epilogueHook`
 * @returns {{ids: string[], labels: string[]}} 空数组 ⇒ **一个字都不发**
 */
export function detectEpilogueTriggers(o) {
  const empty = { ids: [], labels: [] };
  if (o === undefined || o === null) return empty;
  if (o.enabled === false) return empty;
  if (o.sent === true) return empty;
  if (o.alreadyQueried === true) return empty;
  const ids = [];
  const labels = [];
  const text = typeof o.userText === "string" ? o.userText : "";
  for (const t of EPILOGUE_TRIGGERS) {
    if (text !== "" && t.re.test(text)) {
      ids.push(t.id);
      labels.push(t.label);
    }
  }
  // ★ 压缩后第一拍**独立成一条**判据：那一刻台账刚被折叠过，
  //   "为什么这么定"正是最容易掉的那一层（用户 11-18 那次就是这个时刻）。
  if (o.afterCompaction === true) {
    ids.push("compaction");
    labels.push("刚压缩完");
  }
  return { ids, labels };
}

/**
 * 渲染钩子正文。`ids` 为空 ⇒ 返回 `undefined`（**"不发"必须是一个明确的值**，
 * 不能靠调用方"看到空串就懂" —— 空串会被当成"要发一条空消息"）。
 *
 * ★ 文案三条硬要求（每一条都对应一次真实的翻车）：
 *   ① **给动作，不给口号**：「先去核对原文」，不是「请保持严谨」；
 *   ② **点名那个具体的坑**（两条阈值线 / 看着不合理的旧设计）——
 *      用户那次栽的就是它，泛泛而谈的"多核查"救不了；
 *   ③ **明写"查不到就说没查到"** —— 否则模型会用"编一个理由"来满足第①②条。
 */
export function renderEpilogueHook(labels) {
  if (!Array.isArray(labels) || labels.length === 0) return undefined;
  const line =
    "⚡ **【本回合记忆核查钩子】**（本回合只出现这一次；已经查过就不用再查）\n" +
    `检测到本回合涉及「${labels.join(" / ")}」。开口之前先做两件事：\n` +
    "1. **不许凭通用先验猜原因**：要谈某个数字、某条阈值、某个旧设计为什么这么定，" +
    "先 `ledger_search`（或 `ledger_read`）核对原文。\n" +
    "2. **见到两条阈值线、或一个看着不合理的旧设计时**：先查前面那条是不是**刻意设下的防御线**" +
    "（Chesterton's Fence）—— 没读到原文之前，不许判定它是「缺陷」。\n" +
    "★ 查到了就按原文说；**查不到就说「没查到」**，不许编一个理由补上。\n";
  const t = line.trimEnd();
  // ★ 超长就地裁到上限并**如实标注**：静默截断会让人以为文案本来就这么短。
  return t.length > EPILOGUE_MAX_CHARS
    ? `${t.slice(0, EPILOGUE_MAX_CHARS)}…（钩子已截断，原文 ${t.length} 字符）`
    : t;
}
