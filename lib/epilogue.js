export const EPILOGUE_MAX_CHARS = 420;

export const EPILOGUE_TRIGGERS = [
  {
    id: "correction",
    label: "用户纠正",

    re: /(不对|忘了|忘记|记不住|之前不是|我们已经|怎么又|你没回答|你到底|不是这样|记错|早就|我说过|提醒)/,
  },
  {
    id: "threshold",
    label: "阈值口径",

    re: /(\d{1,3}\s*%|\d+\s*[kK](?![A-Za-z0-9])|\d+\s*[万兆]|水位|阈值|分母|内核线|压缩线|默认值|上限|maxTokens|window|窗口)/i,
  },
  {
    id: "precedent",
    label: "历史决策",

    re: /(之前|以前|上次|哪一次|哪次|哪个决策|为什么设|为什么是|当初|原来|早先|先例|D\d{1,3}(?![0-9A-Za-z]))/i,
  },
];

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

  if (o.afterCompaction === true) {
    ids.push("compaction");
    labels.push("刚压缩完");
  }
  return { ids, labels };
}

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

  return t.length > EPILOGUE_MAX_CHARS
    ? `${t.slice(0, EPILOGUE_MAX_CHARS)}…（钩子已截断，原文 ${t.length} 字符）`
    : t;
}
