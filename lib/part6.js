// ═══════════════════════════════════════════════════════════════════════════
// part6.js —— ★★★★★ D234「文件级多参数锚定」（2026-10-17）
// ═══════════════════════════════════════════════════════════════════════════
//
// 用户原话（逐字）：
//   *"这么看来可以像给卡片打分一样，给文件也提供类似的多参数锚定"*
//
// ★★★ 要治的病（D234 §根因，**第四类检索失败**）：
//   「取得到、但没去取」—— 模型查到一份**看起来够用**的材料就停了，
//   不再往别的记忆面看一眼。★ D46 的「推」只解决"不知道去哪找"，
//   不解决"找到了就不再找"；而「推」的副作用正是：**推过去的东西成了检索终止符**。
//
// ★★★ 与 D136 / D202 的关系（**不另造一套**）：
//   ① `fuseWeight`（part1.js:2649）服务**台账区块**（时间维喂的是块的 `lastChangedAt`）；
//   ② `renderCardIndex`（part4.js:1549）服务**卡片目录**（把卡当块喂给同一套）；
//   ③ 本文件服务**任意文件**（docs / _stash / _handoff / _ledger-archive / 根目录调研稿…）。
//   三者**共用同一把尺子**：相对位置秩融合（`ranksOf` + 线性铺满 [0,1]）。
//
// ★★★★★ 三条硬纪律（每条都对应一次真实的失败）：
//   ① **全是相对秩，没有绝对阈值** —— 绝对判据在"大家都满足"时无区分力（D136）。
//   ② **缺值不惩罚** —— 拿不到某个维度 ⇒ 只对**已有**维度求平均，不按 0 计
//      （D198 `更新于` 那条同型：把"信息缺失"当成"最差"是凭空扣分）。
//   ③ ★★★ **不许用"密度代理"冒充语义维度** —— 见下面 `一手性` 的教训留档。
//
// ★★★★★ 一次真实的尺子错（**第 26 次**，必须留档，别再犯）：
//   我本来打算用「引用密度」（`文件:行号` + URL 的出现次数 ÷ 体积）作"一手性"的机械代理。
//   **实测结果正好相反**（`_probe-d234-ruler.mjs`）：
//     · `_调研-billion-context.md`（**二手**，正是今天害我停下的那份）⇒ 密度 **2.10/KB**
//     · `02-参照物精读-billion-context.md`（**一手**，12 处 `[本地一手]`）⇒ 密度 **0.50/KB**
//   ⇒ 按密度排序会**把二手排在一手前面** —— 正好**强化** D234 这个病。
//   ★ 根因：密度测的是**写作风格**（爱不爱写路径），不是**证据等级**。
//   ⇒ 正解：一手性**只认显式标注**（`[本地一手]` / `[官方一手]` / `[未证实]`），
//     且**没有标注 = 无值**（不是"二手"）。★ 巧合但正确：今天那两份因此**恰好排对了**。
//     —— 这不是"碰巧能用"，而是"不知道就不惩罚"这条纪律的正确后果。

import fs from "node:fs";
import path from "node:path";

import { STASH_DIR, WEIGHT_MUST_INJECT } from "./defs.js";
import { fnv1a, ranksOf, starValueOf } from "./part1.js";
import { parseV5Header, v5StatusSpecOf } from "./v5-protocol.js";

/**
 * ★ 2026-10-23：项目**自己的**文档目录名（记忆面地图里的「内部文档」那一面）。
 *
 * ★ 为什么是常量、不再从 `info` 读：`inspect()` **从来没有** `docsDir` 字段
 *   （实测 `Object.keys(info)` 全量比对 + `git log -S 'docsDir'` 在 part2 里 0 命中）。
 *   原来那一行 `push(info?.docsDir, …)` 拿到 `undefined` ⇒ `push` 静默丢弃
 *   ⇒ **「内部文档」这一面从 D234 起就没进过榜**，而它正是"调研稿 / 审计报告 / 验收报告"
 *   那一批 —— 也就是 D234 立这个功能时**最想列出来**的材料。
 * ★ 为什么用约定名而不是去扩展 `inspect()`：`docs/` 是**项目自己的**约定目录，
 *   不由本插件维护、没有"登记"这回事；扫描器读不到就自然跳过，不需要契约。
 */
const DOCS_DIR = "docs";
/**
 * ★ 2026-10-23（D306 · 审计员 010 的 C-02）：**扩展记忆的目录名**。
 *
 * 🔴 010 报"`memorySurfaces` 没收录 `extensions/`"——**成立**：
 *    `part8.js:40` 定义 `EXT_DIR = "extensions"`，而本文件里 `EXT_DIR`/`extensions` **0 命中**
 *    ⇒ 用户在设置面板存了自定义扩展之后，**模型从"记忆面地图"里看不到它存在**
 *    （任务书 §6.6 明确要求"保存后必须让模型知道当前项目存在这种新记忆"）。
 *
 * ★ 为什么不从 `part8.js` import 那个 `EXT_DIR`：本文件只依赖 `defs`/`part1`/`part2`，
 *   而 `part8` 依赖 `part2`/`part4` —— 引进来会把一条单向边变成环，不值得。
 *   这里给**同一个字面量**，并用探针 `_probe-surfaces-extensions.mjs` 钉住"两处必须相同"
 *   （口径分叉只有在有人去比对时才不会发生）。
 */
const EXTENSIONS_DIR = "extensions";
// ★ V3（D289）：记忆面的解析基准。`part2` 不 import `part6` ⇒ 不构成循环（已核）。
import { isAbsoluteAnywhere, isUnderReal, memoryBaseOf } from "./part2.js";

// ═══════════════════════════════════════════════════════════════════════════
// 一、维度定义（**单一出处** —— 注入文案、工具输出、自检都从这里读）
// ═══════════════════════════════════════════════════════════════════════════

/**
 * ★★★ 六维（用户 2026-10-17 拍板"六维全做"）。
 *
 * ★ `weight` 是**相对重要性**，不是绝对分数；六维之和不必是 100
 *   （融合时按 `Σw` 归一，所以加维度不会把总分挤爆）。
 * ★★ `label` / `why` 会给**模型看** ⇒ 必须说人话，不能印内部键。
 * ★ `missing` 说明**这一维拿不到时怎么办** —— 一律「不惩罚」，唯独 `cited` 是"真的没人引"。
 */
export function fileAnchorDims() {
  return [
    {
      key: "firsthand",
      name: "一手性",
      weight: 3.0,
      label: "一手 / 二手",
      missing: "文件没有任何证据等级标注 ⇒ 本维**不计分**（不知道就不惩罚）",
      why:
        "文件里有没有 `[本地一手]` / `[官方一手]` 这类**显式证据标注**，" +
        "`[未证实]` 扣分。★ 只认显式标注：**密度、字数、引用条数都不算**（实测会把二手排到一手前面）。",
    },
    {
      key: "recency",
      name: "时效",
      weight: 2.0,
      label: "多新",
      missing: "既没有文件内日期、也读不到 mtime ⇒ 本维不计分",
      why:
        "文件自己写的**日期**（`调研日期` / `日期` / `更新于` …）优先，" +
        "找不到才用 **mtime**。★ 用相对秩（谁比谁新），**不是**绝对时长。",
    },
    {
      key: "cited",
      name: "被引用度",
      weight: 1.5,
      label: "被谁引过",
      missing: "★ 这一维**缺就是真的 0**（没人引 ≠ 拿不到）",
      why:
        "别的文件（决策卡 / 台账 / 交接单）提到这份文件名的次数 —— " +
        "**被决策卡点名过**的材料，通常正是该读的那一份。",
    },
    {
      key: "generation",
      name: "代际",
      weight: 2.5,
      label: "是不是老一代",
      missing: "文件里没有任何 `D<n>` 编号 ⇒ 本维不计分",
      why:
        "★ **这一维是今天这个坑的解药**：文件正文里出现的**最大 `D<n>`**，" +
        "与全库当前最大 `D` 比 —— 差得越多 ⇒ 它越可能**已被后来者推翻**。" +
        "★ 它回答的正是「这份是不是已经被历史追过去了」。",
    },
    {
      key: "size",
      name: "体量",
      weight: 0.5,
      label: "读得完吗",
      missing: "读不到大小 ⇒ 本维不计分",
      why:
        "是否落在回读预算内（D79：`R* ≈ 31K tok ≈ 125 KB`）。" +
        "★ 超预算的材料**不是「不重要」，而是「不能整份塞」** ⇒ 只降一点权重，" +
        "并建议按段读，绝不当成「没有价值」。",
    },
    {
      key: "star",
      name: "星",
      weight: 1.0,
      label: "强调程度",
      missing: "没有 ★ ⇒ 0 分（与区块口径一致）",
      why: "数与卡片/区块同一口径的 `★` 星值 —— **用户自己的强调**是他亲手标的权重。",
    },
  ];
}

/** 维度权重之和（自检与文案共用，避免两处各写一遍）。 */
export function fileAnchorTotalWeight() {
  return fileAnchorDims().reduce((s, d) => s + d.weight, 0);
}

// ═══════════════════════════════════════════════════════════════════════════
// 二、从文件正文里抽各维的**原始值**（纯函数、只读、可单测）
// ═══════════════════════════════════════════════════════════════════════════

/** 一手 / 官方一手的标注（**只认显式标注** —— 见头部第 26 次尺子错的留档）。 */
const FIRSTHAND_RE = /\[(?:本地一手|官方一手)\]/g;
/** 明确标注「未证实」的段落 —— 它是**减分项**，不是加分项。 */
const UNVERIFIED_RE = /\[未证实\]/g;

/**
 * 从正文里读「证据等级」：`一手标注数 − 未证实数`。
 *
 * ★ 两个都是**计数**（不是布尔）：一篇里有 12 处一手标注，比只有 1 处的可信度高。
 * ★★ 没有任何标注 ⇒ 返回 `undefined`（**不是 0** —— 见纪律②「缺值不惩罚」）。
 */
export function evidenceLevelOf(text) {
  const t = String(text ?? "");
  const first = (t.match(FIRSTHAND_RE) ?? []).length;
  const unver = (t.match(UNVERIFIED_RE) ?? []).length;
  if (first === 0 && unver === 0) return undefined;
  return first - unver;
}

/**
 * 从正文**开头**读文件自称的日期（`调研日期` / `日期` / `更新于` / `最后更新`…）。
 *
 * ★ 只读**前 60 行**：文件名里的日期是给人看的，**正文头部的自述才是作者认的**。
 *   （全文扫会把"某段提到的历史日期"误当成文件的日期 —— 那是另一次尺子错。）
 * ★ 认不出 ⇒ `undefined`（**绝不猜**：猜成 1970 会让它看起来"极旧"而被多扣分，D198 同型）。
 */
export function declaredDateMs(text) {
  const head = String(text ?? "").split(/\r?\n/).slice(0, 60).join("\n");
  const re =
    /(?:调研日期|更新于|最后更新|生成日期|日期|时间)\s*[：:]\s*\**\s*(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/;
  const m = re.exec(head);
  if (m === null) return undefined;
  const t = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    m[4] === undefined ? 0 : Number(m[4]),
    m[5] === undefined ? 0 : Number(m[5])
  ).getTime();
  return Number.isFinite(t) ? t : undefined;
}

/**
 * 文件正文里出现的**最大 `D<n>`**（决策卡编号）。
 *
 * ★★ 这是「代际」维的原料：一份 10-09 的调研稿引用的最大决策号是 D89，
 *   而全库已到 D234 ⇒ 它落后 145 代 ⇒ **它之后发生的事，它一个字都不知道**
 *   （今天那份 `_调研-billion-context.md` 正是如此：D90 后来推翻了它的结论）。
 * ★ 一个 D 号都没有 ⇒ `undefined`（不是 0）。
 */
export function maxDecisionRefOf(text) {
  let max = undefined;
  for (const m of String(text ?? "").matchAll(/\bD(\d+)\b/g)) {
    const n = Number(m[1]);
    if (!Number.isFinite(n)) continue;
    if (max === undefined || n > max) max = n;
  }
  return max;
}

// ═══════════════════════════════════════════════════════════════════════════
// 三、扫描记忆面（哪些文件**算候选**）
// ═══════════════════════════════════════════════════════════════════════════

/** 单个文件读多少字节来算各维（**只读头部** —— 不让扫描本身吃掉预算）。 */
const SCAN_HEAD_BYTES = 64 * 1024;
/** 一次最多扫多少个文件（有界，防止大仓库把一次注入拖死）。 */
const SCAN_MAX_FILES = 400;
/**
 * ★★★★★ D403：**每个 kind 各自一份预算** —— 不再让「先到先得」的全局配额把后面的面饿死。
 *
 *   🔴 病（2026-12-16 实测）：`memorySurfaces` 的顺序是
 *      docs → 交接单 → 根目录稿 → _stash → 归档 → 决策卡 → lessons → goals → extensions，
 *      而 `walkMarkdown` 只认 `out.length >= SCAN_MAX_FILES`（400，全局共享）⇒
 *      前四面 94(material) + 306(_stash) = 400 正好打满 ⇒ **后面 5 个面全部扫不到**（conclusion = 0）。
 *      后果：`renderSurfaceMap` 的「③ 已有的结论与历史」整段不出现；`corpus`（= conclusion 的 head）
 *      也为空 ⇒ 六维里的「被引用度」「代际」两维同时失效。
 *   ⇒ 现在 material / fragment / conclusion+history **各用各的预算**（单类仍是有界的）。
 */
const SCAN_MAX_CONCLUSION_FILES = 800;
const SCAN_MAX_FRAGMENT_FILES = 400;
/** 目录递归深度上限。 */
const SCAN_MAX_DEPTH = 3;

// ★★★★★ 2026-11-19（D398）：「**自动生成 / 临时产物不进待读榜**」。
//
//   🔴 病（实测，不是估计）：本项目 `docs/` 全树 **323 份**里，**170 份（52.6%）是
//     `docs/board-validation-*/` 下跑测试留下的 `*.stdout.log` / `*.stderr.log` / `summary.json`**；
//     再算上根目录那批 `_tmp-*` / `_arch-*` / `_recover-*`，**15,860 字符/轮的材料榜过半是垃圾**
//     （榜首三条全是 `selftest.stdout.log`）。它们**不是"该读的材料"**，却把真材料挤到看不见的地方。
//   ★ 为什么必须**扫的时候就排除**（而不是排序时降权）：① 每回合都要读它们头部 64 KB 算六维，
//     纯属白烧 I/O；② 降权后它们仍在榜里占行（D261「全列」会把 170 行全推出去）。
//   ★★ 但**不许静默消失**（D261 的反面教训）：`stats` 如实记账，调用方必须报出「折叠了多少份」。
//   ★ 判据守在哪：`tools/_probe-d398-wakeup.mjs`（正向 + 反向 + 不过度排除三组）。
const AUTO_GEN_DIR_RE = /^(board-validation-|coverage$|evidence$|\.cache$)/i;
const AUTO_GEN_FILE_RE = /(^_tmp-|^_arch-|^_recover-|\.(stdout|stderr)\.log$|^summary\.json$)/i;

/**
 * ★ 记忆面 = 「模型该知道它存在、但**不会自动注入**的那些地方」。
 *
 * ★★★ 判据：**只看"按需查"的面** —— 已经每回合注入的东西（台账正文）不需要锚定，
 *   它一直在视野里。锚定要治的是"**看不见、于是忘了去查**"。
 * ★ `rel` 由调用方给（来自 `info`），这里**不猜路径**（本文件不 import inspect）。
 *
 * ★★★★★ `kind` 是**必须的第三列**（这是第一版栽出来的）：
 *   第一版把 `decisions/`、`_ledger-archive/`、`docs/` **塞进同一把尺子混排**，
 *   实测结果是：**前 6 名全是归档片段与刚写的决策卡，而真正的一手精读排到第 158/402**。
 *   ⇒ 根因不是权重错，是**把三类性质不同的东西当成了同一类**：
 *     · `conclusion` = **权威结论**（决策卡 / 经验教训 / 目标树）—— 它是**判据**，不是候选材料；
 *     · `history`    = **历史归档**（已移出活跃台账）—— 它变了**过去**，不是"该先读什么"；
 *     · `material`   = **待读材料**（调研稿 / 审计报告 / 问题报告 / 交接单 / 分流细节）
 *       —— ★★ **D234 的病发地就在这一类里**。
 *   ★★★★★ **第二次栽（必须一起记住）**：加上 `kind` 之后前 6 名仍然有 5 个是
 *   `_stash/` 的周记碎片，一手精读还是只排到 **53/116**。
 *   ⇒ 根因同型：`_stash/` 是**按时间分桶的碎片流**（本项目 91 个），
 *     与 `docs/` 的**成篇材料**性质也不同 —— 碎片不该跟成篇材料抢榜首。
 *   ⇒ 于是 `fragment` 独立成类：它是**按需查的细节**，不是"该先读的那份"。
 *   ★ 教训（值得记）：**"同类"这件事要一层层问到底** —— 第一次分三类还不够，
 *     因为 `material` 里面还混着两种粒度。**混类的代价是排序失去意义**，
 *     而排序失去意义时，模型就会回到"停在第一份看起来像样的东西上"（= D234 原病）。
 *
 *   ★ 判据一句话：**"该读哪份材料"这个问题，只能在同类材料之间问。**
 *   （这正是台账纪律 15：「统计某一类东西前，必须先把它与同类但不同源的分开」。）
 */
export function memorySurfaces(info) {
  const out = [];
  // ★★ `rel === ""` 是**合法值**（= 项目根），不是"没配置"。
  //   ★ 第一版守卫写成 `rel !== ""` ⇒ 把根面整个挡掉了 ⇒ 根上那份 `_调研-*.md`
  //     **一份都扫不到**，而它正是今天害我停下的东西。⇒ 判据：**守卫要挡的是 `undefined`，
  //     不是空串** —— 这两件事在小数组上看起来一样，在语义上完全不同（纪律 12 同型）。
  //
  // ★★★★★ 2026-10-21（D289 · V3）：每个面多一个 **`base`** —— 它决定这个面用哪个基准解析。
  //   · `"memory"`（默认）⇒ 本插件产生的记忆，V3 下住在记忆子目录里；
  //   · `"project"` ⇒ 项目**自己的**文档（调研稿 / 项目文档 / 根目录稿），**不跟着搬**。
  //   ★ 判据一句话：**「这是本插件写的东西，还是项目本来就有的东西？」**
  //     —— 前者跟着 `memoryRoot` 走，后者永远在项目根。
  //   ★ 漏标会导致**静默扫空**（不报错），所以这个字段不是可选的装饰。
  // ★★★★★ 2026-10-23：`push` 现在**也收绝对路径**（`notesAbs` / `handoffAbs` 这类"落点"字段）。
  //   为什么需要：`notesRel` 是相对**工作区根**的，而 `ledger_note` 实际写在 `notesAbs`；
  //   两者在"工作区根 ≠ 项目根"时会分叉 ⇒ 只有拿**落点**才敢说"扫的就是写的那个"。
  //   ★ 转成相对是必须的：`walkMarkdown` 用 `rel` 当展示名与去重键，
  //     直接把绝对路径塞进去会让「记忆面地图」里出现一屏本机绝对路径（还泄露用户名/盘符）。
  //   ★ 基准按 `base` 选（project ⇒ 项目根；memory ⇒ 记忆基准）—— 与扫描那一段**同一套规则**，
  //     否则"转相对用的基准"与"扫描用的基准"又不是同一个（那正是本轮在修的病）。
  const projBaseOf = typeof info?.projectRoot === "string" ? info.projectRoot : undefined;
  const memBaseOf2 = memoryBaseOf(info, projBaseOf);
  const push = (rel, label, kind, why, base = "memory") => {
    if (typeof rel !== "string" || (rel === "" && label !== "根目录稿")) return;
    let outRel = rel;
    if (path.isAbsolute(rel)) {
      const anchor = base === "project" ? projBaseOf : memBaseOf2;
      if (typeof anchor !== "string" || anchor === "") return;
      outRel = path.relative(anchor, rel).split(path.sep).join("/");
      // 落在基准之外 ⇒ **如实丢弃**（不是本面该扫的东西），不硬塞一个 .. 或 ../ 路径进榜
      if (outRel === "" || outRel === ".." || outRel.startsWith("../") || isAbsoluteAnywhere(outRel)) return;
    }
    out.push({ rel: outRel, label, kind, why, base });
  };
  // ★ `material` = **成篇的材料**（D234 的病发地就在这里）。
  //
  // ═══════════════════════════════════════════════════════════════════════════
  // 🔴🔴 2026-10-23 就地大修：**这一段原来有 4 个面一个都没进过榜**（不是标错基准，是整条丢掉）。
  //
  //   病：`push()` 只收字符串，`undefined` 被**静默跳过**（`if (typeof rel === "string")`）。
  //   而这里读的 4 个字段**在 `inspect()` 里根本不存在** —— 实测 `Object.keys(info)` 全量比对：
  //     · `info.notesDir`    ❌ 不存在（真名是 `notesRel`）
  //     · `info.docsDir`     ❌ **从未存在过**（`inspect()` 里搜 `docsDir` 0 命中）
  //     · `info.handoffDir`  ❌ 不存在（真名是 `handoffRel`）
  //     · `info.archiveDir`  ❌ 不存在（真名是 `archiveRel`）
  //   后果：**「问题报告 / 内部文档 / 交接单 / 归档」四个面从来没出现在记忆面地图里**，
  //     而 D234 立这个功能的全部理由就是「**治"查到一份够用的就停手"**」——
  //     最该被列出来的那批材料（调研稿 / 审计报告 / 交接单）恰好全都不在榜上。
  //   ★ 时间线：`git log -S 'info?.docsDir'` ⇒ **v1.2.4（be86ad8 / D234）引入时就这样**，
  //     **不是 V3 引入的**，也不是本轮引入的 —— 它一直没被任何探针量到。
  //   ★★ 为什么以前全绿：判据只验"这张表**有条目**"，没验"**该有的面都在**"。
  //     ⇒ 判据已补：`_audit-v3-tools2.mjs` 的「面覆盖」一节逐面核存在性 + 基准正确性。
  //
  //   基准（用户 2026-10-23 拍板）：**问题记录 = 项目自己的文档，永远在项目根**。
  // ═══════════════════════════════════════════════════════════════════════════
  //
  // ★ `notesAbs`：`ledger_note` 的**写入端**用的是 `info.notesAbs`（`part4.js:4245`），
  //   而它由 `findWorkspaceRoot(projectRoot) ?? projectRoot`（`part2.js:4302`）拼出 ⇒ **项目根**。
  //   ⇒ 面必须标 `"project"`，否则就是"写一处、扫另一处"（V3 下实测三条夹具全不一致）。
  //   ★ 用 `notesAbs` 而不是 `notesRel`：这两者在"工作区根 ≠ 项目根"时会分叉
  //     （`notesRel` 是相对**工作区根**的，`notesAbs` 才是绝对落点）⇒ 取**落点**才敢说"扫的就是写的那个"。
  push(info?.notesAbs, "问题报告", "material", "排查某件事时先看这里有没有人踩过", "project");
  // ⚠️ `docs/` 是**项目自己的**文档目录（调研稿 / 审计报告 / 验收报告）——
  //    它不是本插件产生的记忆 ⇒ 永远留在项目根。**这是本函数里最容易标错的一个面。**
  //   ★★ 修法：`inspect()` 从来没有 `docsDir` 字段，也不再新增一个（那要动 `inspect` 契约）。
  //     这里直接给**约定目录名** `docs` —— 它本来就是"项目自己的、约定俗成的"那个目录，
  //     扫描器扫不到就自然跳过（`walkMarkdown` 读盘失败返回，不报错）。
  //     ★ 不再读 `info.docsDir`：那个字段永远 undefined，读它等于这一面永远不存在。
  push(DOCS_DIR, "内部文档", "material", "调研稿 / 审计报告 / 验收报告 —— **这类文件不在注入里，最容易成为检索终止符**", "project");
  // ★ V5（Q2）：交接单降级为可选外部导出件（归 history 面，不再与核心材料抢榜首）
  push(info?.handoffAbs, "外部交接摘要（可选）", "history", "仅导出给外部对话/他人查看的独立摘要");
  // ★★★ 项目**根**这一面（`""`）：`_调研-*.md` 这类"放在表面"的稿子都在这里。
  //   ★ 今天的失败恰恰是「只看了根上那一份」—— 所以根必须在榜上，
  //     但它**不许独占**：真正的深度材料在 `docs/` 之下（那里才是病发处）。
  //   ★ 根面当然是项目自己的内容 ⇒ `"project"`。
  push("", "根目录稿", "material", "摊在项目根上的调研稿 / 计划 —— ★ **最容易成为检索终止符的地方**", "project");
  // ★ `fragment` = **碎片/细节**（按需查，不与成篇材料争榜首）。
  push(STASH_DIR, "分流细节", "fragment", "分流时判为「以后可能要查」的碎片 —— 按需 grep，不是「该先读的那份」");  // ★ 下面三类**不参与**材料排序，但仍然要出现在「面地图」里（模型得知道它们存在）。
  push(info?.archiveRel, "归档", "history", "已移出活跃台账的历史条目");
  push(info?.decisionsDir, "决策卡", "conclusion", "定了就不该变的架构/协议决定");
  push(info?.lessonsDir, "经验与教训", "conclusion", "踩过的坑 + 花代价探查的机制");
  push(info?.goalsDir, "目标树", "conclusion", "目标与教训");
  // ★★★★★ 2026-10-23（D306 · 010 的 C-02）：**扩展记忆**。
  //
  //   🔴 原来这里没有它 ⇒ 用户在面板里存了自定义扩展，模型**从地图上看不见**。
  //     而任务书 §6.6 的说法很直接：*"用户保存扩展后，必须让模型知道当前项目存在这种新记忆。"*
  //
  //   ★ 归到 `conclusion`（权威结论）而不是 `material`：扩展是**用户定义的判据型记忆**
  //     （决策型 / 目标树型 / 经验教训型 / 流水型 …），它的性质与决策卡、经验教训同一类 ——
  //     是"该照着办的东西"，不是"待读的稿子"。放错类会让它去跟调研稿抢排序（D234 那个坑）。
  //
  //   ★ `base` 用默认的 `"memory"`：扩展是**本插件写的**记忆（`part8.js` 落在 `memBase/extensions`）
  //     ⇒ 跟着 `memoryRoot` 走。V2 下 `memoryBase === projectRoot` ⇒ 行为与改造前一致。
  //
  //   ★ 只在**真的存在**时才进榜：`push` 只收字符串，这里先探一下目录；
  //     不存在就整条不进 —— 否则"面地图"会给每个项目都列一个空的 extensions/，
  //     那会稀释"哪些面真有材料"这个信号（D234 的排序意义就没了）。
  (() => {
    const memBase = memoryBaseOf(info, info?.projectRoot);
    if (typeof memBase !== "string" || memBase === "") return;
    const abs = path.join(memBase, EXTENSIONS_DIR);
    let exists = false;
    try {
      exists = fs.existsSync(abs) && fs.statSync(abs).isDirectory() && isUnderReal(memBase, abs).ok;
    } catch {
      exists = false;
    }
    if (exists) {
      // ★ 2026-10-23（D311）：举例里**不能再写「原则型」** —— 那个扩展模式已被用户拍板删除
      //   （6 种模式：决策型 / 活跃台账型 / 流水记录型 / 目标树型 / 经验教训型 / 普通独立记忆型）。
      //   ★ 这是**每回合注入给模型看的文案**，正是 D224 证明旧探针漏掉的那个面。
      push(EXTENSIONS_DIR, "扩展记忆", "conclusion", "用户在面板里自定义的记忆单元（决策型 / 目标树型 / 经验教训型 / 流水型 …）");
    }
  })();
  return out;
}

/**
 * 扫描一个目录下的 `.md`（有界：深度 + 文件数）。
 *
 * ★ 只收 `.md`：记忆是给人读的文本，二进制/构建产物不该进来。
 * ★ 跳过 `INDEX.md`（派生物不是内容 —— 与 `listCards` 同一条口径）。
 * ★ 任何读盘异常都**吞掉并继续**（一个坏文件不该让整个面扫不出来）。
 */
function walkMarkdown(root, dirRel, depth, out, seen, stats, cap = SCAN_MAX_FILES, start = 0) {
  if (depth > SCAN_MAX_DEPTH || out.length - start >= cap) return;
  // ★★★ `""` = **项目根**（本函数第三次栽出来的）：根目录上那几份 `_调研-*.md`
  //   不属于任何子目录，第一版把它们整个漏掉了 —— 而**今天害我停下的
  //   `_调研-billion-context.md` 正躺在根上**。⇒ 要扫的面必须包含"根"这一面。
  //   ★ 放进"根"面时**只收文件、不递归子目录**：子目录各有各的面，重复扫会算两遍。
  //
  // ★★★★★ 2026-10-21（D289 · V3）：**两个基准，两种面**。
  //   `root` 是**前面逐层传下来的基准**（调用方已经决定用哪个：记忆面传 `memoryBase`，
  //   项目面传 `projectRoot`）—— 所以这里**只做一件事：别再自己挑基准**。
  //   ★ 为什么必须由调用方决定：`memorySurfaces` 返回的面**混着两类**
  //     （`notesDir`/`handoffDir`/`archiveDir` 是记忆；`""`/`docsDir` 是项目自己的文档材料）。
  //     在这里统一换成某个基准，必然把其中一类扫错地方，而且**扫不到不报错**。
  if (dirRel === ".." || dirRel.startsWith("../") || isAbsoluteAnywhere(dirRel)) return;
  const isRoot = dirRel === "";
  const abs = isRoot ? path.resolve(root) : path.resolve(root, dirRel);
  if (!isUnderReal(root, abs).ok) return;
  let entries;
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch {
    return;
  }
  // ★ 目录内按名字排序 ⇒ 结果稳定（不依赖文件系统返回顺序，否则同一份库两次排序不同）
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (out.length - start >= cap) return;
    if (e.isSymbolicLink()) continue;
    const rel = isRoot ? e.name : path.posix.join(dirRel, e.name);
    if (e.isDirectory()) {
      if (isRoot) continue; // ★ 根面只看根上的文件，不递归（子目录各有各的面）
      // ★ 不钻进 node_modules / .git / 以 `.` 开头的内部目录（那是实现细节，不是记忆）
      if (/^(node_modules|\.git|\.dsh.*)$/.test(e.name)) continue;
      // ★ D398：自动生成目录（测试产物 / 报告取证）整目录不进榜，但**记账**。
      if (AUTO_GEN_DIR_RE.test(e.name)) {
        if (stats) stats.autoGenDirs += 1;
        continue;
      }
      walkMarkdown(root, rel, depth + 1, out, seen, stats, cap, start);
      continue;
    }
    // ★★★★ 2026-10-29（D364 · 用户要求「不仅兼容 md，也可以兼容 txt / json 之类」）：
    //   原来这里硬编码 `/\.md$/i` ⇒ **用户在记忆根里放的 .txt / .json 一律扫不到**
    //   （实测 `_probe-d363-survey` ②：`我的笔记/想法.md` 连 7 个面都进不去）。
    //   ⇒ 现在按"**文本类**"放行，但仍然**排除**两类：
    //     · 二进制（不可能靠扩展名穷举 ⇒ 用**白名单**而不是黑名单，宁可漏不可错）；
    //     · `_ledger-log` / `_ledger-archive` 下的流水（数量级太大，会把锚定榜淹没
    //       —— 实测本项目 L0/L1 逐周分桶后已有数千条，它们本来就"永不注入"）。
    if (e.name.startsWith(".")) continue;
    if (!e.isFile() || !/(\.(md|markdown|txt|text|log|rst|org|csv|tsv|json|ya?ml))$/i.test(e.name)) continue;
    // ★ D398：临时产物 / 测试日志（`_tmp-*` / `_arch-*` / `*.stdout.log` / `summary.json`…）不进榜。
    if (AUTO_GEN_FILE_RE.test(e.name)) {
      if (stats) stats.autoGenFiles += 1;
      continue;
    }
    // ★ INDEX / README / SECURITY / registry.json 是缓存、说明与内部注册表，不是"待读材料"
    if (/^(INDEX|README|SECURITY)\.(md|markdown|txt)$/i.test(e.name)) continue;
    if (/^registry\.json$/i.test(e.name)) continue;
    if (
      isRoot &&
      (/^(LEDGER|DECISIONS|GOALS|LESSONS|README|JOURNAL|LICENSE|PRINCIPLES|SECURITY)\.(md|markdown|txt)$/i.test(e.name) ||
        /^(package(-lock)?|tsconfig(\.[\w.-]+)?|jsconfig(\.[\w.-]+)?|composer|cargo|pipfile|pyproject)\.(json|ya?ml)$/i.test(e.name) ||
        /^cordis[\w.-]*\.ya?ml$/i.test(e.name))
    )
      continue;
    const absFile = path.resolve(root, rel);
    if (seen.has(absFile)) continue;
    seen.add(absFile);
    out.push(rel);
  }
}

/**
 * 把整个记忆面扫成**候选清单**（每个文件读一段头部，抽六维原料）。
 *
 * @param {string} root 项目根
 * @param {object} info `inspect(root)` 的结果（只用它给的 rel 字段）
 * @returns {Array<object>} 每个：`{ rel, surface, label, text头部, sizeBytes, mtimeMs, ...原始值 }`
 *
 * ★ 性能：读的是**头部前 64 KB**（不是全文）—— `02-参照物精读` 这类 849 KB 的大卷
 *   如果整份读进来，光扫描就会超 D79 的回读预算。★ 头部足够算六维：
 *   日期在头部、证据标注在头部、`D<n>` 在头部、大小来自 `stat`。
 */
export function scanMemorySurface(root, info, stats) {
  // ★ D398：`stats` 是可选的**记账本**（`{autoGenFiles, autoGenDirs}`）——
  //   调用方传了才数，但**传了就必须把数报出去**（折叠不许静默，D261 的反面）。
  if (stats) {
    stats.autoGenFiles = 0;
    stats.autoGenDirs = 0;
  }
  const seen = new Set();
  const surfaces = memorySurfaces(info);
  const files = [];
  // ★★★★★ 2026-10-21（D289 · V3）：**每个面各自决定用哪个基准**（分类见 `memorySurfaces`）。
  //   · `base: "memory"` ⇒ 记忆面（`notesDir` / `handoffDir` / `_stash` / 归档 / 卡片目录…）
  //     ⇒ 基准 `memoryBase`（V3 下在记忆子目录里）。
  //   · `base: "project"` ⇒ 项目**自己的**文档面（项目根那批 `_调研-*.md` 与 `docs/`）
  //     ⇒ 基准 `projectRoot`（它们不是本插件产生的记忆，不跟着搬）。
  //   ★ 为什么必须分开：V3 迁移只搬"本插件管的记忆"，项目自己的文档留在原地。
  //     若两类都按记忆基准解析，`docs/` 面会**扫到一个不存在的目录** ⇒ 静默扫出 0 份
  //     ⇒ 文件锚定里那些"材料地图"条目**集体消失**，而**不报任何错**。
  const memBase = memoryBaseOf(info, root);
  const projBase = typeof info?.projectRoot === "string" ? info.projectRoot : root;
  // 只在本项目的记忆根排除自动生成文件，保留 docs/STATE.md 等同名材料。
  for (const name of ['STATE.md', '_v5-state-sessions.json', '_v5-work-meter.json', '_v5-upgrade-progress.json']) {
    seen.add(path.resolve(memBase, name));
  }
  for (const s of surfaces) {
    const before = files.length;
    const base = s.base === "project" ? projBase : memBase;
    // ★ D403：按 kind 各自给预算（conclusion/history 不再被 material/fragment 的 400 池饿死）
    const cap = s.kind === "conclusion" || s.kind === "history" ? SCAN_MAX_CONCLUSION_FILES : s.kind === "fragment" ? SCAN_MAX_FRAGMENT_FILES : SCAN_MAX_FILES;
    walkMarkdown(base, s.rel, 0, files, seen, stats, cap, before);
    for (let i = before; i < files.length; i += 1) files[i] = { rel: files[i], surfaceRaw: s };
  }
  if (
    typeof memBase === "string" &&
    memBase !== "" &&
    (typeof projBase !== "string" || projBase === "" || path.resolve(memBase) !== path.resolve(projBase))
  ) {
    const sysDirs = new Set(
      [
        "_ledger-log",
        "_ledger-archive",
        // ★ 2026-10-30（D366）：备份是"上一版原样的副本"，**不是待读材料**。
        //   不排除它 ⇒ 每次备份的旧台账都会进「记忆目录稿」参与六维打分，
        //   把锚定榜的榜首变成"你上一版台账"（垃圾进榜，而且是每回合都进）。
        "_backup",
        STASH_DIR,
        EXTENSIONS_DIR,
        "_handoff",
        info?.decisionsDir,
        info?.lessonsDir,
        info?.goalsDir,
        info?.archiveRel,
        info?.logRel,
        info?.handoffRel,
      ]
        .filter((x) => typeof x === "string" && x !== "")
        .map((x) => x.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").split("/")[0])
    );
    const customSurface = {
      rel: "",
      label: "记忆目录稿",
      kind: "material",
      why: "放在专用记忆目录里的自定义笔记与资料",
      base: "memory",
    };
    const beforeCustom = files.length;
    walkMarkdown(memBase, "", 0, files, seen, stats, SCAN_MAX_FILES, beforeCustom);
    try {
      const topEntries = fs.readdirSync(memBase, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const e of topEntries) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue;
        if (/^(node_modules|\.git|\.dsh.*)$/.test(e.name) || sysDirs.has(e.name)) continue;
        walkMarkdown(memBase, e.name, 1, files, seen, stats, SCAN_MAX_FILES, beforeCustom);
      }
    } catch {
      /* ignore */
    }
    for (let i = beforeCustom; i < files.length; i += 1) files[i] = { rel: files[i], surfaceRaw: customSurface };
  }
  const out = [];
  for (const item of files) {
    const rel = typeof item === "string" ? item : item.rel;
    const surfaceRaw = typeof item === "string" ? undefined : item.surfaceRaw;
    // ★ 与上面同一条判据：基准跟着**面**走，不跟着函数走。
    const base = surfaceRaw?.base === "project" ? projBase : memBase;
    const abs = path.resolve(base, rel);
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      continue;
    }
    let head = "";
    try {
      const fd = fs.openSync(abs, "r");
      try {
        const buf = Buffer.alloc(Math.min(SCAN_HEAD_BYTES, st.size));
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        head = buf.subarray(0, n).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      /* 读不到 ⇒ head 空 ⇒ 各维都拿不到 ⇒ 不惩罚 */
    }
    out.push({
      rel,
      surface: surfaceRaw?.label ?? "",
      surfaceWhy: surfaceRaw?.why ?? "",
      // ★★★ `kind` 必须一路带到融合那一步 —— 少了它，"只在同类内比较"就是一句空话。
      kind: surfaceRaw?.kind ?? "material",
      head,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      hash: fnv1a(head),
    });
  }
  return out;
}

/**
 * 数「别的文件提到了这份文件」多少次（**被引用度**）。
 *
 * ★ 用**文件名**（不含目录、去掉 `.md`）匹配，因为人写引用时常常只写文件名
 *   （实测：D90:147 写的是 `_调研-billion-context.md`，不带目录）。
 * ★ 只在**决策卡 + 台账 + 交接单**里数 —— 那是"权威引用"，
 *   在别的调研稿里互相提及不算（那会形成"互相抬高"的假信号）。
 */
export function citationCountOf(rel, corpus) {
  const base = path.basename(rel).replace(/\.(md|markdown|txt|text|log|rst|org|csv|tsv|json|ya?ml)$/i, "");
  // ★ 太短的名字（< 6 字符）不参与：`README` / `D90` 这类会到处假命中。
  if (base.length < 6) return 0;
  let n = 0;
  for (const doc of corpus ?? []) {
    if (doc.rel === rel) continue; // 自己不数自己
    if (doc.text.includes(base)) n += 1;
  }
  return n;
}

// ═══════════════════════════════════════════════════════════════════════════
// 四、六维相对秩融合（与 `fuseWeight` **同一条尺子**）
// ═══════════════════════════════════════════════════════════════════════════

/**
 * ★★★★★ 六维融合 ⇒ 每个文件一个 0~100 的**相对位置分**。
 *
 * @param {Array} files `scanMemorySurface` 的输出
 * @param {object} ctx `{ maxDecision, corpus }`
 *   · `maxDecision` = 全库当前最大 D 号（代际维的分母）
 *   · `corpus` = 用于数被引用度的文档（`[{rel,text}]`）
 * @returns {Array} 每项追加 `{ anchor: { score, why, dims, missing } }`
 *
 * ★★★ 与 `fuseWeight` 完全同构的四步：
 *   ① 每维取**原始值**；② `ranksOf` 排成名次；③ 名次线性铺满 [0,1]；
 *   ④ 加权平均（**只对拿得到的维求平均**）+ 四舍五入到 100。
 * ★ 多一维就多一条**独立的相对标尺** ⇒ 融合位置更准，且**单维出错不会定生死**（RRF 的抗性）。
 */
export function anchorFiles(files, ctx) {
  const all = Array.isArray(files) ? files.slice() : [];
  if (all.length === 0) return [];

  // ★★★★★ 先按 `kind` 分组，**在各组内部各自求相对秩**（第一版的教训见 `memorySurfaces`）。
  //   ★ 为什么不是"算完分再排序时过滤"：那样归档片段的高分仍会把
  //     **材料组的相对位置**挤压（秩是组内算的，混组算等于用错分母）。
  //   ⇒ 判据：**分母必须与分子同类**（纪律 15 的正面写法）。
  const groups = new Map();
  for (const f of all) {
    const k = typeof f.kind === "string" && f.kind !== "" ? f.kind : "material";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  }
  const out = [];
  for (const [kind, list] of groups) {
    for (const scored of anchorWithinKind(list, ctx)) out.push({ ...scored, kind });
  }
  return out;
}

/**
 * ★ 在**一组同类文件内**做六维相对秩融合（`anchorFiles` 的唯一实现体）。
 *
 * ★ 单独抽出来是为了让自检能直接断言"组内才算秩"这条性质，
 *   而不必构造一个完整的项目目录。
 */
export function anchorWithinKind(list, ctx) {
  const maxD = Number.isFinite(ctx?.maxDecision) ? ctx.maxDecision : undefined;
  // ★★★ 「配了就该跑」不是证据 —— 要有可查判据（台账纪律）。
  //   `corpus` 没给 ⇒ 被引用度**一维全体算 0**，而"0"和"真的没人引"长得一模一样。
  //   ⇒ 必须**显式区分**：`hasCorpus === false` ⇒ 这一维进 `missing`（未计分），
  //     而不是悄悄按 0 参与平均（那会让所有文件在这一维上同分，等于白算还看不出来）。
  const hasCorpus = Array.isArray(ctx?.corpus) && ctx.corpus.length > 0;

  // ── ① 抽每维的原始值（`undefined` = 这一维拿不到）──
  const raw = list.map((f) => {
    const text = f.head ?? "";
    const declared = declaredDateMs(text);
    const maxRef = maxDecisionRefOf(text);
    return {
      f,
      firsthand: evidenceLevelOf(text),
      recency: declared !== undefined ? declared : Number.isFinite(f.mtimeMs) ? f.mtimeMs : undefined,
      // ★ 被引用度：**有语料才算**；没语料 ⇒ undefined（未计分，不是 0）
      cited: hasCorpus ? citationCountOf(f.rel, ctx.corpus) : undefined,
      // ★ 代际：落后多少代 ⇒ 越小越"老"。用 `maxD - maxRef`（缺席者不计分）
      generation:
        maxRef !== undefined && maxD !== undefined ? maxD - maxRef : maxRef !== undefined ? maxRef : undefined,
      size: Number.isFinite(f.sizeBytes) ? f.sizeBytes : undefined,
      star: starValueOf(text),
    };
  });

  // ── ② 各维折成相对位置（1 = 最好，0 = 最差）──
  //   ★ 必须除以 `n-1` 才能铺满 [0,1]。
  //   ★★★ 但**"只有一个文件"不能全给 1**（D260 修的就是这一条）：
  //     纯相对秩在 n=1 / 全体同值时**退化成按绝对量给分**，而且方向是反的 ——
  //     一份落后 227 代的孤本会拿 **100 分**、三份一样老的稿子白拿**并列中点 0.5**。
  //     ⇒ 判据：**这一维没有区分力时，就不能记分**（进 `missing`，与"取不到值"同等待遇）。
  //     这正是本项目自己的纪律：**绝对判据在没有参照时无区分力**（D136 同型），
  //     而"无区分力却给了分"比"没给分"更危险 —— 它看起来像有依据。
  const n = raw.length;
  const span = n > 1 ? n - 1 : 1;
  const keyOf = (i) => String(i);
  const dims = [
    // ① 一手性：标注越多越好（`[未证实]` 已在 `evidenceLevelOf` 里减掉）
    { name: "一手", weight: 3.0, get: (r) => r.firsthand, better: (a, b) => b - a },
    // ② 时效：越新越好（相对序）
    { name: "时效", weight: 2.0, get: (r) => r.recency, better: (a, b) => b - a },
    // ③ 被引用度：被点名越多越好
    { name: "被引用", weight: 1.5, get: (r) => r.cited, better: (a, b) => b - a },
    // ④ 代际：落后**越少**越好 ⇒ 升序（★ 这是唯一一维"数值小=更好"）
    { name: "代际", weight: 2.5, get: (r) => r.generation, better: (a, b) => a - b },
    // ⑤ 体量：越小越容易**整份读完**（超预算的只降一点，不是判死）
    { name: "体量", weight: 0.5, get: (r) => r.size, better: (a, b) => a - b },
    // ⑥ 星值：越多越好
    { name: "星", weight: 1.0, get: (r) => r.star, better: (a, b) => b - a },
  ].map((d) => {
    const entries = raw.map((r, i) => ({ key: keyOf(i), value: d.get(r) }));
    const ranks = ranksOf(entries, d.better);
    const pos = new Map();
    // ★★★ D260：**只有一个取值** ⇒ 这一维没有区分力 ⇒ 一个都不给分（进 missing）。
    //   判据用"**排过序之后的取值全等**"，而不是 `n === 1` ——
    //   三份一样老的稿子与单份孤本是**同一个病**，只挡 n===1 会漏掉前者（探针实测过）。
    const finiteValues = entries.map((e) => e.value).filter((v) => Number.isFinite(v));
    const noDiscrimination = finiteValues.length < 2 || finiteValues.every((v) => v === finiteValues[0]);
    if (!noDiscrimination) for (const [k, rk] of ranks) pos.set(k, 1 - rk / span);
    return { ...d, ranks, pos, noDiscrimination };
  });

  // ── ③ 加权平均（**只对拿得到的维求平均**）──
  return raw.map((r, i) => {
    let sum = 0;
    let w = 0;
    const why = [];
    const missing = [];
    // ★ D260：「取不到值」与「有值但没区分力」是**两件事**，但待遇相同（都不计分），
    //   所以分两个名单记下来 —— 不然排查时会把"这一维没数据"误读成"这一维算过了"。
    const flat = [];
    for (const d of dims) {
      const p = d.pos.get(keyOf(i));
      if (p === undefined) {
        if (d.noDiscrimination) flat.push(d.name);
        else missing.push(d.name);
        continue;
      }
      sum += d.weight * p;
      w += d.weight;
      const rk = d.ranks.get(keyOf(i));
      why.push(`${d.name}第${Math.round((rk ?? 0) + 1)}/${n}`);
    }
    // ★★★ 缺值不惩罚：**只对自己已有的维度求平均**（D198 同型纪律）。
    //   若一维都拿不到 ⇒ 0 分，且如实说"没有任何一维可用"（不假装它好或坏）。
    const baseScore = w > 0 ? Math.round((sum / w) * 100) : 0;
    // ★ V5 11 态硬过滤：带 V5 抬头的文件按状态乘数调权（superseded/deprecated/failed/rejected 硬退出常规推荐榜）
    //   同时兼容情形 103 单独 eval 抽取 anchorWithinKind 的沙箱环境（typeof 兜底）
    const v5Hdr = typeof parseV5Header === "function" ? parseV5Header(r.f?.text ?? "") : { isV5: false };
    const v5Spec = v5Hdr.isV5 && typeof v5StatusSpecOf === "function" ? v5StatusSpecOf(v5Hdr.status) : undefined;
    const score = v5Spec !== undefined ? Math.min(100, Math.round(baseScore * v5Spec.weightMultiplier)) : baseScore;
    if (v5Hdr.isV5) {
      why.unshift(`V5:${v5Hdr.statusLabel}${v5Hdr.replacedBy ? `→${v5Hdr.replacedBy}` : ""}`);
    }
    // ★★★★★ 一条**必须承认的取舍**（不是 bug，但会被人问，所以写在这里）：
    //   「缺值不计分」意味着**没有标注 ≥ 有少量标注**。
    //   例：A 文件一处 `[本地一手]`（名次靠后 ⇒ 一手维得分很低）、B 文件一处标注都没有
    //   ⇒ B 在这一维**免评**，A 反而被自己那处标注拖累。
    //   ★ 为什么仍然这么做：反过来（无标注按 0 计）会把**所有没写标注的老文件**一律判死，
    //     那正是 D198 已经否掉的那条（"不知道就不惩罚"）。
    //   ★ 但**必须让它可被发现**：所以 `missing` 里如实列出来，注入里也就带得出来
    //     （渲染时写「一手无值·未计分」）。**不许让它看起来像"它一手性好"**。
    //   ⇒ 一句话：**缺值不惩罚，但缺值必须可见**。
    return {
      ...r.f,
      anchor: {
        score,
        why,
        missing,
        // ★ D260：有值但同组内**没有区分力**的维（n=1 / 全体同值）。
        //   与 `missing` 一样不计分，但分开记 —— 两者排查时含义完全不同。
        flat,
        usedDims: w,
        // ★ 原始值留档（排查用：分数怪的时候能看见是哪个数把它抬上去的）
        raw: {
          firsthand: r.firsthand,
          recency: r.recency,
          cited: r.cited,
          generation: r.generation,
          size: r.size,
          star: r.star,
        },
      },
    };
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// 五、渲染（**小索引，可常驻** —— D46：索引推行，细节按需拉）
// ═══════════════════════════════════════════════════════════════════════════

/** 默认推行几条（★ 有界：D79 回读预算下，索引必须小到能每回合推）。 */
export const FILE_ANCHOR_TOP = 6;
/** 注入里每行标题截断长度。 */
const TITLE_CHARS = 48;

/**
 * ★★★★★ 渲染「文件锚定」那一段 —— **这是本机制真正的交付物**。
 *
 * ★★★ 它与"一个排序列表"的区别（**这是全部价值所在**）：
 *   它不只说"该读哪份"，它**必须说清"为什么你手上那份不是最好的一份"**。
 *   ⇒ 今天的失败不是"我没有搜索能力"（`docs/` 一个 glob 就列出来了），
 *     而是**没有任何东西告诉我"还有更权威的"**。
 *   ⇒ 所以：只要存在**同面内分差显著**的文件，就必须点名告警。
 *
 * @param {Array} anchored `anchorFiles` 的输出
 * @param {object} opts `{ top, surfaceLabel, minScore }`
 */
export function renderFileAnchor(anchored, opts) {
  const list = Array.isArray(anchored) ? anchored.slice() : [];
  if (list.length === 0) return "";
  const top = Number.isFinite(opts?.top) ? Math.max(1, opts.top) : FILE_ANCHOR_TOP;

  // ★★★ 只渲染 `material` 那一类：**"该读哪份材料"这个问题只能在同类材料之间问**
  //   （第一版把归档片段与决策卡一起排，结果榜首全是它们 —— 见 `memorySurfaces` 的留档）。
  //   ★ `conclusion` / `history` 由 `renderSurfaceMap` 报"存在多少"，不排进这份榜。
  const material = list.filter((f) => (f.kind ?? "material") === "material");
  if (material.length === 0) return "";
  // ★ 按分降序；同分按路径字典序 ⇒ **结果稳定**（否则同一份库两次注入顺序不同会打穿缓存）
  const sorted = material.sort((a, b) => (b.anchor?.score ?? 0) - (a.anchor?.score ?? 0) || a.rel.localeCompare(b.rel));

  // ★ 每行：分数 + 路径 + 为什么在这个位置（**why 不许省** —— 没有理由的排序无法被质疑）
  //   ★★ 截断策略：**保目录、截文件名**。第一版从左截（`…36-模型侧压缩合同…`）⇒
  //     模型的困惑恰恰来自"这是哪个面里的"，**目录名就是那个信息**，绝不能砍掉。
  const lineOf = (f) => {
    const a = f.anchor ?? {};
    const dir = f.rel.includes("/") ? `${f.rel.slice(0, f.rel.lastIndexOf("/"))}/` : "";
    const base = f.rel.slice(dir.length);
    const name = dir.length > TITLE_CHARS ? `…${dir.slice(-(TITLE_CHARS - 2))}${base}` : dir + (base.length > TITLE_CHARS ? `${base.slice(0, TITLE_CHARS - 1)}…` : base);
    const why = (a.why ?? []).slice(0, 4).join(" · ");
    const miss = (a.missing ?? []).length > 0 ? `（${a.missing.join("/")}无值·未计分）` : "";
    // ★ D260：同组内**没有区分力**的维也要说出来（n=1 或全体同值）。
    //   不说的后果：分数悄悄变低，没人知道为什么 —— 与 D167「谎报成功」镜像的谎言（沉默地少算）。
    const fl = (a.flat ?? []).length > 0 ? `（${a.flat.join("/")}无区分力·未计分）` : "";
    return `- **${a.score ?? 0}** \`${name}\` — ${why}${miss}${fl}`;
  };

  const shown = sorted.slice(0, top);
  const rest = sorted.length - shown.length;

  // ★★★★★ D261（用户 2026-10-18 亲口纠正）：**「有哪些」与「先看哪个」是两件事。**
  //
  //   用户原话：*"模型依旧应该去查所有的文本 —— 看不看取决于分数高低，但得让模型知道相关的有哪些文件"*
  //
  //   ★ 我原来的设计把第 `top` 名之后**折成一行「另有 N 份未被列出」** ——
  //     那等于**模型根本不知道它们存在**，分数于是变成了"可见性"而不是"顺序"。
  //     这是把一个排序问题做成了筛选问题，而**筛选是最危险的那一步**：
  //     被判掉的那份，模型连"要不要读"的机会都没有。
  //
  //   ★ 正确形态（两档，实测过体积）：
  //     · **该读的材料（material）⇒ 全列**。本项目实测 25 条 ≈ 1.7K 字符，
  //       而只列 6 条 ≈ 0.4K ⇒ **多花 1.3K 换掉"不知道有 19 份存在"，极其划算**。
  //     · 碎片 / 归档 / 结论 ⇒ **不逐条列**（合计 ≈ 2.5 万字符，全列会把真材料淹掉），
  //       由 `renderSurfaceMap` 报"各面存在多少份"。
  //   ★ 判据：**分数只决定顺序与标注，绝不决定是否可见。**
  //     （若将来某面材料多到全列超预算，就按面分档 + 明写"该面共 N 份、此处列前 K"——
  //       **永远不许出现"有 N 份你连名字都看不到"**。）
  const fullList = opts?.fullList === true;
  const listed = fullList ? sorted : shown;
  const hidden = sorted.length - listed.length;

  // ★★★ 告警：**榜首与次席分差**说明"你手上那份可能不是最好的一份"。
  //   阈值取 `WEIGHT_MUST_INJECT` 那套的相对含义：分差 ≥ 15 才算"显著不同档"。
  const gapWarn =
    sorted.length >= 2 && (sorted[0].anchor?.score ?? 0) - (sorted[1].anchor?.score ?? 0) >= 15
      ? `\n★ **榜首明显高于次席**（${sorted[0].anchor?.score ?? 0} vs ${sorted[1].anchor?.score ?? 0}）` +
        ` ⇒ 先读它；★ 但**次席也要知道存在** —— 只读榜首就可能停在它上面（D234 那个坑）。`
      : "";

  // ★★ 老一代告警：**这是今天真正能救我的那一句**。
  //   条件：存在某文件的"代际"维落后（raw.generation > 0），且它分数不低（进了前 top）
  //   ⇒ 明说"它之后还有 N 代决策，它并不知道"。
  const staleNotes = listed
    .filter((f) => Number.isFinite(f.anchor?.raw?.generation) && f.anchor.raw.generation > 0)
    .slice(0, 3)
    .map((f) => {
      const g = f.anchor.raw.generation;
      return `- \`${path.basename(f.rel)}\` 提到的最新决策比当前落后 **${g} 代** ⇒ **它之后发生了什么，它一个字都不知道**（读它之前先看更新的材料）。`;
    });

  return (
    "\n### ★ 文件锚定（哪个记忆面里有材料、该先读哪份）\n" +
    "★ 这份列表治的是**「查到一份够用的就停手」**（D234）—— 它不只告诉你**该读什么**，" +
    "也告诉你**还有哪些没读**。\n" +
    // ★★★ D261：把「分数只是顺序」这句话写进注入本身，防止模型把低分读成"不用看"。
    "★ **分数只决定顺序，不决定要不要看** —— 下面**全部**都是同类待读材料，" +
    "分数低只表示**可以稍后再读**，不表示可以不读。\n" +
    "★ 六维全是**相对位置**（一手性 3.0 · 时效 2.0 · 代际 2.5 · 被引用 1.5 · 星 1.0 · 体量 0.5），" +
    "**同一份文件在别的项目里分数会不同，那是故意的**；拿不到的维度**不计分**（不惩罚）。\n" +
    listed.map(lineOf).join("\n") +
    // ★ D261：只剩"真的没列出来"时才会走到这里，且必须说清是**哪一类**没列 ——
    //   绝不写成「另有 N 份未被列出」那种让模型以为"剩下的不重要"的说法。
    (hidden > 0
      ? `\n- ……本面共 **${sorted.length}** 份，此处只列前 **${listed.length}** 份（其余同类材料同样存在，只是没在此逐条展开）`
      : "") +
    gapWarn +
    (staleNotes.length > 0 ? `\n★ **老一代材料提醒**：\n${staleNotes.join("\n")}` : "") +
    "\n"
  );
}

/**
 * 「记忆面地图」 —— D46 说的"索引推行"的最小形态。
 *
 * ★ 与 `renderFileAnchor` 分工：那个说**具体文件**，这个说**有哪些面、各多少**。
 * ★ 为什么两样都要：只有文件列表 ⇒ 模型不知道"**还有别的面我没看**"（本次的根因正是这个）；
 *   只有面地图 ⇒ 知道有面但不知道里面有什么。
 *
 * ★★ 按 `kind` 分两节（**这个分组本身就是信息**）：
 *   · `material`  = **该去哪找材料**（D234 的病发地）；
 *   · `conclusion`/`history` = **已有的结论与历史**（查"以前定过什么"用它们，
 *     但它们**不该**跟材料一起排序 —— 那会让归档片段淹没一手材料）。
 */
export function renderSurfaceMap(counts) {
  const rows = Array.isArray(counts) ? counts.filter((c) => c.count > 0) : [];
  if (rows.length === 0) return "";
  const mat = rows.filter((c) => (c.kind ?? "material") === "material");
  const frag = rows.filter((c) => (c.kind ?? "material") === "fragment");
  const other = rows.filter((c) => (c.kind ?? "material") !== "material" && (c.kind ?? "material") !== "fragment");
  const lineOf = (c) => `- **${c.label}** \`${c.rel}\` — ${c.count} 份｜${c.why}`;
  return (
    "\n### ★ 记忆面地图（**除台账外，这些地方都不会自动进你的视野**）\n" +
    (mat.length > 0 ? `**① 找材料的去处**（问「查过没 / 有没有别的说法」时看这里）：\n${mat.map(lineOf).join("\n")}\n` : "") +
    (frag.length > 0
      ? `**② 碎片与细节**（按需查；★ **不与成篇材料争先后** —— 它们是"某个时刻的一小段"）：\n${frag.map(lineOf).join("\n")}\n`
      : "") +
    (other.length > 0
      ? `**③ 已有的结论与历史**（问「以前定过什么 / 这条从哪来」时看这里；\n` +
        `　★ 它们不参与材料排序 —— 归档是**过去**，决策是**判据**，都不是"该读的材料"）：\n` +
        other.map(lineOf).join("\n") +
        "\n"
      : "") +
    "\n★ 判据：**回答「有没有做过 / 怎么决定的」之前，先扫一遍相关的面** —— " +
    "只看一个面就下结论，正是 D234 那个坑。\n"
  );
}


// ═══════════════════════════════════════════════════════════════════════════
// ★★★★★ 2026-10-24（用户口述规范第 13 点）：**"用户已决定不要台账" ⇒ 一个字都不发**
// ═══════════════════════════════════════════════════════════════════════════
//
// ★ 为什么住在 part6：这组判据与"渲染"无关，是**纯粹的"发不发"决定**；
//   而 part3.js 已到 262144 B 硬上限（本轮一度 265,715 B，被自检体积守卫当场抓红）。
//   搬到依赖更轻、有余量的 part6，**不改变任何语义**。
// ★ 依赖方向已核：part3 → part6 已存在；没有任何模块从 part6 import part3 ⇒ 不成环。

/**
 * ★★★★★ 2026-10-24（用户口述规范第 13 点）：**"用户已经决定不要台账" ⇒ 一个字都不发。**
 *
 * 用户原话（逐字）：
 *   *"如果选择了只作为一个问题记录的话（或者是选择什么都不做），
 *     那么我们这个插件将不会向模型发送任何东西"*
 *
 * ── 判据（必须能证伪，所以写成纯函数 + 显式入参）──────────────────────
 *   `silentBecauseDecided(info)` 为真 ⇔ **下面三条同时成立**：
 *     ① `info.activeRel === undefined` —— 这个目录**没有台账**；
 *     ② `info.isGitRepo !== true`      —— 也不是一个（我们该管的）代码仓库；
 *     ③ 会话对"这个目录"**已有定论** —— 见 `decidedProjects` 集合。
 *
 *   ★ 为什么需要 ③：全新项目同样是"没有台账"，而那时**必须问一句**
 *     （用户的第 10/11 点）。⇒ 只凭 ① 就静默，会把"该问的那一次"也吞掉。
 *
 *   ★ 定论从哪来：`markProjectDecided(root)` 由 `firstTurnNext` 的调用方在
 *     用户选 `note` / `none` 时调用（`part3:2552` 那条 `none` 分支已经是"不注入"，
 *     但**后续回合**的常规注入没有人管 —— 那才是本缺陷）。
 *
 * ★★★ 已知边界（写下来，不假装没有）：
 *   本判据依赖**进程内**的 `decidedProjects`。重启后集合清空 ⇒ 同一个"什么问题都没有"
 *   的目录会被**再问一次**。这**不是**缺陷放大：`projectAsked` 本来就是会话级，
 *   重启 = 新会话 = 再问一次是可接受的最小代价；而把定论落盘需要新文件，
 *   那与本插件"不擅自往项目里加文件"的红线冲突（尤其这种"什么都不做"的项目）。
 *   ⇒ 取舍：**宁可重启后再问一次，也不在用户明确说"不要"的目录里留下文件。**
 */
const decidedProjects = new Set();

/** 记下"这台会话对 <root> 已有定论：不要台账"。★ 只在用户明确选 note / none 时调用。 */
function markProjectDecided(root) {
  if (typeof root === "string" && root !== "") decidedProjects.add(root);
}

/** 测试用：清空（避免探针之间互相污染）。★ 不导出给产品代码用。 */
function clearDecidedProjectsForTest() {
  decidedProjects.clear();
}

/**
 * 用户是否已经决定"这个目录不要台账" ⇒ 按他的要求，此时**不发任何东西**。
 * @param {object} info `inspect()` 的结果
 */
function silentBecauseDecided(info) {
  if (info === undefined || info === null) return false;
  // ① 有台账（或清单损坏/路径越界需告警）⇒ 当然要正常注入（这是主路径，最常走）
  if (info.activeRel !== undefined) return false;
  if (info.manifestBroken !== undefined || (info.unsafePaths?.length ?? 0) > 0) return false;
  // ② 是 Git 仓库 ⇒ 它是个"正经项目"，仍该给"要不要建台账"的机会
  if (info.isGitRepo === true) return false;
  // ③ 已定论 ⇒ 静默
  const root = info.projectRoot;
  return typeof root === "string" && root !== "" && decidedProjects.has(root);
}

export { WEIGHT_MUST_INJECT };
export { markProjectDecided, clearDecidedProjectsForTest, silentBecauseDecided };

// ═══════════════════════════════════════════════════════════════════════════
// ★★★★★ 2026-10-25（D315）：「补完收尾工具后不要再复述回答」的那段话
// ═══════════════════════════════════════════════════════════════════════════
//
// 用户原话（逐字）：*"本来模型做完所有回答之后，准备结束回合的时候会自动触发台账落实和分流等
// 工具嘛，但是触发完这些工具之后，模型有时候又会把前面给我的回答（有点累赘了）。"*
//
// ── 根因（不是模型不听话，是这条注入**长得像一次新的用户提问**）────────────
//   `pullTurnEndObligation` 用 `agent.steer()` 往 `next-step` 塞消息，其 `role` 是 `"user"`
//   ⇒ 模型看到一个"新请求"进入新一轮生成 ⇒ 按对话习惯**把结论再讲一遍**。
//   用户那边看到的就是"同一段话说了两次"。
//
// ── 为什么以前那句「不必向我汇报这件事本身」挡不住 ─────────────────────
//   它只排除了"汇报**补工具的过程**"，**没有排除"把**工作结论**再说一遍"** ——
//   而后者才是用户看到的累赘。★★ **两种"不必说"是两件事，只写一种等于没写。**
//
// ── 判据（写死边界）────────────────────────────────────────────
//   **只许报工具结果，不许重述工作结论。** 宁可什么都不说。
//
// ★ 为什么放 part6 而不是 part3：`part3.js` 已到 STORE 单文件上限附近（余量 < 1.3 KB），
//   而这段是**纯文案**、与 part3 的状态机逻辑无关 ⇒ 按"就近放会挤爆"移过来。
//   不是"part6 有空位所以往里塞"。
export const NO_RESTATE_AFTER_OBLIGATION =
  "★★ **补完之后不要再把这一轮的工作结论重述一遍** —— 用户已经看到那条回答了，重述算噪音。\n" +
  "  可以什么都不说；若要交代，**最多一行**，只讲「台账 + 分流已补」这类工具结果（可顺带在 `hotState` 里刷新 `STATE.md` 热现场，零新增步数），\n" +
  "  **不要**重新总结改了什么、验了什么、下一步是什么（上一条回复里已经有了）。\n";
