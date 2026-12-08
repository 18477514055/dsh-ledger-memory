// D399 探针：`ledger_search` 的引擎 + **真语料召回**
//
// ★ 这一份同时是**第一次金标集数据**（报告 Step 0 的最小版）：
//   拿 2026-11-18 那次「70% 被当成余量不足」事故的原话当查询，
//   看零 AI 的词法检索能不能把 D240/D380/D383/D397 排进 Top-5。
//   —— 排不进就说明 P3 那条路本来就不够，加 AI 判官也救不了；排得进才谈注入。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { anchorsOf, buildCorpus, searchDocs, tokenize } from "../lib/search.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let pass = 0;
let fail = 0;
const ok = (label, cond, detail) => {
  if (cond) {
    pass += 1;
    console.log(`  ✅ ${label}${detail === undefined ? "" : `　${detail}`}`);
  } else {
    fail += 1;
    console.log(`  ❌ ${label}${detail === undefined ? "" : `　${detail}`}`);
  }
};

console.log("=== 一、分词与符号锚点（纯函数）===");
{
  ok("CJK 二元组：压缩线 → 压缩 / 缩线", tokenize("压缩线").includes("压缩") && tokenize("压缩线").includes("缩线"));
  ok("ASCII 词能被切出来", tokenize("maxTokens 与 gates.js").includes("maxtokens"));
  ok("★ 裸百分比是锚点（70%）", anchorsOf("我们定的是 70%").includes("70%"));
  ok("★ 卡号是锚点（D240）", anchorsOf("见 D240").includes("d240"));
  ok("★ 函数名/文件名是锚点", anchorsOf("compactLineReport 与 gates.js").includes("compactlinereport"));
  ok("★ 单字符不算锚点（噪声）", anchorsOf("a b c").length === 0);
}

console.log("\n=== 二、真语料召回（第一次金标集）===");
const corpus = buildCorpus(ROOT, undefined, {
  decisionsDir: "decisions",
  lessonsDir: "lessons",
  goalsDir: "goals",
  archiveRel: "_ledger-archive",
  stashDir: "_stash",
  activeRel: "LEDGER.md",
  memoryBase: "10.项目台账-ledger-memory",
});
console.log(`  语料：${corpus.docs.length} 份${corpus.truncated > 0 ? `（截断 ${corpus.truncated}）` : ""}`);
ok("语料非空", corpus.docs.length > 0, `${corpus.docs.length} 份`);

const CNS = ["D240", "D380", "D383", "D397"];
// ★ 两组查询，都来自**那场事故**：
//   ① 用户第一句原话（逐字，胶囊里那份）—— 这才是金标集该用的题面；
//   ② 我自己事后转述的说法 —— 更容易"看起来命中"，拿它出题等于泄题。
const GOLD = [
  ["① 原话", "提一下一个小改动就是模型的实际监测到的水位和我看到的水位好像不太一样，这有时候会影响台账。比如说刚刚在一个对话里面模型监测到87%，而我眼里看到的是69%。是不是因为他们的最大输出只有800多k所以是按这个算水位？"],
  ["② 转述", "模型监测到87%而我看到69%，是不是因为他们拿80%当分母，最大输出只有800多k"],
];
for (const [tag, q] of GOLD) {
  const r = searchDocs(corpus.docs, q, { topK: 5 });
  const refs = r.rows.map((x) => x.ref);
  const hit = CNS.filter((d) => refs.some((p) => p.includes(d)));
  console.log(`  ${tag}：${q.slice(0, 34)}…`);
  console.log(`    Top-5：${refs.join(" | ") || "（空）"}`);
  console.log(`    ↳ 相关卡命中 ${hit.length}/4${hit.length > 0 ? `（${hit.join(",")}）` : ""}｜榜首分 ${r.topScore}｜weak=${r.weak === true}`);
  // ★★ 这里**不断言"必须命中"** —— 命中率是**产品结论**（词法够不够），不是引擎的契约。
  //   断言的是一条硬契约：**没命中就不许装成命中了**（要么空、要么标 weak）。
  ok(`★★ ${tag}：结果必须带上"有多可信"（topScore + weak），模型才有依据不硬套`, typeof r.topScore === "number" && typeof r.weak === "boolean", `topScore=${r.topScore} weak=${r.weak}`);
}

{
  const q = "文件锚定 六维 排序 材料地图";
  const r = searchDocs(corpus.docs, q, { topK: 5 });
  const refs = r.rows.map((x) => x.ref);
  console.log(`  查询：${q}\n  Top-5：${refs.join(" | ") || "（空）"}`);
  ok("★ 第二组也命中（D234 文件锚定）", refs.some((p) => p.includes("D234")), refs[0] ?? "");
}

console.log("\n=== 三、边界（工具不能被问坏）===");
{
  const empty = searchDocs(corpus.docs, "", { topK: 5 });
  ok("空查询 ⇒ 空结果（不瞎给）", empty.rows.length === 0);

  const none = searchDocs(corpus.docs, "量子纠缠 泡利不相容 拓扑绝缘体", { topK: 5 });
  // ★★★ 这里原来断言的是"无关查询必须 weak=true" —— **那是我编的契约，引擎保证不了**
  //   （实测：无关查询榜首 12.18、真命中 34~42，中间没有一条天然分界线；把阈值调到能分开就是拟合）。
  //   ⇒ 改成**相对判据**（本项目一贯主张）：无关查询的榜首必须明显低于真命中。
  const real = searchDocs(corpus.docs, "小改动 水位 和面板不一样 最大输出 预留", { topK: 5 });
  ok(
    "★ 无关查询的榜首分必须明显低于真查询（相对判据，不拟合绝对阈值）",
    none.topScore === 0 || none.topScore < real.topScore * 0.5,
    `无关 ${none.topScore} vs 真查询 ${real.topScore}`
  );

  const a = searchDocs(corpus.docs, "70% 压缩线 内核", { topK: 6 }).rows.map((x) => x.ref);
  const b = searchDocs(corpus.docs, "70% 压缩线 内核", { topK: 6 }).rows.map((x) => x.ref);
  ok("★★ 确定性：同一查询两次顺序完全相同", JSON.stringify(a) === JSON.stringify(b));

  const cap = searchDocs(corpus.docs, "压缩", { topK: 99 });
  ok("★ topK 有上限（不会一次吐 99 行）", cap.rows.length <= 20, `${cap.rows.length} 行`);
  ok("★ 每行都带 ref + score + snippet（可用、可核）", cap.rows.every((x) => x.ref && typeof x.score === "number" && typeof x.snippet === "string"));
}

console.log(`\n===== D399：PASS ${pass} / FAIL ${fail} =====`);
console.log("PROBE-COMPLETE");
process.exit(fail === 0 ? 0 : 1);
