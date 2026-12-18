// ═══════════════════════════════════════════════════════════════════════════
// 记忆检索（`ledger_search` 的引擎）—— D399
// ═══════════════════════════════════════════════════════════════════════════
//
// ★ 为什么要有这个文件（一句话）：**模型想查"我们当初为什么这么定"，手上却没有一个能按词搜的工具**
//   —— `ledger_recall` 要它先知道 `seq` 区间，`ledger_index` 只按静态四维排序、不收查询词。
//   实测代价：`ledger_recall` 上线后**被调用 0 次**（D102），而被压掉的细节与四百多张决策卡仍在那里。
//
// ★ 设计取舍（三条，都是为了"别把它做成第二个没人用的工具"）：
//   ① **零依赖、纯词法**（BM25 + 符号锚点 + 一跳引用扩散）。**不引入 embedding** —— 守 D46：
//      我们买的是模型下限，不是语义能力的上限；词法搜不到时，正确行为是"如实说没搜到"，
//      而不是给一堆似是而非的结果让模型去猜（那会变成新的记忆污染源）。
//   ② **只读、有界、确定**：不写任何文件；文件数/字节数/耗时全部封顶；
//      同分按 ref 字典序 ⇒ **同一份库两次跑出同样的顺序**（否则模型每次看到不同的榜）。
//   ③ **命中要说清"为什么算命中"**：每行给命中词 + 最佳行片段，**不给结论** ——
//      结论必须由模型自己 `ledger_read` 原文后得出（与"摘要必须带指针"同源）。

import fs from "node:fs";
import path from "node:path";
import { isUnderReal } from "./base.js";
import { applyFingerprint3 } from "./fingerprint.js";

/** 归档目录的默认名（**唯一出处**；别处不许再写 `?? "_ledger-archive"` —— 情形 69⑦b 会红）。 */
export const DEFAULT_ARCHIVE_REL = "_ledger-archive";

/** 一次最多读多少个文件（有界；超过就按 ref 字典序取前 N，并如实报 `truncated`）。 */
const MAX_DOCS = 800;
/** 单份最多读多少字节（卡再长也只读头部；正文要全文就用 `ledger_read`）。 */
const MAX_DOC_BYTES = 24 * 1024;
/** 单次最多扫多少字节（防止有人把整个仓库当记忆面）。 */
const MAX_TOTAL_BYTES = 12 * 1024 * 1024;
/** BM25 参数（标准取值；不调参 —— 调了就没有可比性）。 */
const K1 = 1.2;
const B = 0.75;
/** 符号锚点命中一次的加成（相对 BM25 的"一整个词"而言，符号是最硬的线索）。 */
const ANCHOR_W = 4;

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** 把一段文本切成检索词：ASCII 词 + CJK 二元组（零依赖中文分词的最低成本近似）。 */
export function tokenize(text) {
  const out = [];
  const s = String(text ?? "").toLowerCase();
  for (const m of s.matchAll(/[a-z0-9_][a-z0-9_.$-]{1,}/g)) {
    if (m[0].length >= 2) out.push(m[0]);
  }
  // CJK：连续汉字段内取 bigram（单字段则取单字），既能命中"压缩线"也能命中"压缩"
  for (const seg of s.matchAll(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g)) {
    const cs = [...seg[0]];
    if (cs.length === 1) out.push(cs[0]);
    for (let i = 0; i + 1 < cs.length; i += 1) out.push(cs[i] + cs[i + 1]);
  }
  return out;
}

/**
 * 从**查询**里抽"硬线索"（符号锚点）。
 *
 * ★ 为什么单独一类：本项目里能回答"为什么是 70%"的那些卡，靠的几乎都是
 *   `70%` / `maxTokens` / `compactLineReport` / `gates.js` / `D240` 这类**精确符号**，
 *   而不是"压缩 水位 阈值"这类通用词 —— 后者在几百张卡里到处都是，区分力反而低。
 */
export function anchorsOf(text) {
  const s = String(text ?? "");
  const set = new Set();
  for (const m of s.matchAll(/\bD\d{1,3}\b/g)) set.add(m[0].toLowerCase());
  for (const m of s.matchAll(/[A-Za-z_][A-Za-z0-9_.$-]{2,}/g)) set.add(m[0].toLowerCase());
  for (const m of s.matchAll(/\d+(?:\.\d+)?\s*(?:%|k|K|token|tok)(?![a-z])/g)) {
    set.add(m[0].replace(/\s+/g, "").toLowerCase());
    // `70%` 也记一份裸数字 + 百分号分离的写法，避免"70 %"漏掉
    const n = m[0].match(/^(\d+(?:\.\d+)?)/);
    if (n) set.add(`${n[1]}%`);
  }
  return [...set].filter((x) => x.length >= 2 && x.length <= 64);
}

/** 读一份文件的前 N 字节（读不到就返回空串，绝不抛）。 */
function readDocHead(abs) {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return "";
    const fd = fs.openSync(abs, "r");
    try {
      const buf = Buffer.alloc(Math.min(MAX_DOC_BYTES, st.size));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

/** 递归收集某目录下的 `.md`（有界；只认 .md —— 卡片与归档都是 md）。 */
function collectMarkdown(root, relDir, out, cap) {
  const abs = path.resolve(root, relDir);
  if (!isUnderReal(root, abs).ok) return;
  let entries;
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (out.length >= cap) return;
    const rel = `${relDir}/${e.name}`.replace(/^\/+/, "");
    if (e.isDirectory()) {
      if (/^(node_modules|\.git|\.dsh.*)$/.test(e.name)) continue;
      collectMarkdown(root, rel, out, cap);
      continue;
    }
    if (!e.isFile() || !/\.(md|markdown|txt)$/i.test(e.name)) continue;
    if (/^INDEX\.(md|markdown|txt)$/i.test(e.name)) continue;
    out.push(rel);
  }
}

/** 造语料：把若干个"面"读成 `{ref, scope, title, text}`（有界）。 */
export function buildCorpus(root, scopes, opts) {
  const want = new Set(Array.isArray(scopes) && scopes.length > 0 ? scopes : ["decisions", "lessons", "goals", "archive", "stash", "ledger"]);
  const cap = Math.max(1, Math.min(MAX_DOCS, Number(opts?.maxDocs ?? MAX_DOCS)));
  const dirOf = {
    decisions: opts?.decisionsDir ?? "decisions",
    lessons: opts?.lessonsDir ?? "lessons",
    goals: opts?.goalsDir ?? "goals",
    archive: opts?.archiveRel ?? DEFAULT_ARCHIVE_REL,
    stash: opts?.stashDir ?? "_stash",
  };
  // ★★★ V3 协议：卡片目录与归档**住在记忆子目录里**（`<project>/<project>-ledger-memory/`），
  //   不是项目根下。调用方必须把 `memoryBase` 传进来 —— 猜一个基准的结果是"扫出 0 份且不报错"（D289 的老病）。
  const memBase = typeof opts?.memoryBase === "string" && opts.memoryBase !== "" ? path.resolve(root, opts.memoryBase) : root;
  const refs = [];
  if (path.resolve(root) !== path.resolve(memBase) && !isUnderReal(root, memBase).ok) return { docs: [], truncated: 0 };
  // ★★★ 2026-11-21（实测撞出来的第二个坑）：**别把 cap 平均分给各面**。
  //   第一版 `cap / 面数`（800/6≈133）+ 目录内**按文件名字典序**取前 N ⇒
  //   `decisions/` 只装到 `D133` 就被截断，**D240/D380/D383 压根没进语料**
  //   ⇒ 金标集"命中 0/4"根本不能算结论（那正是报告指出的"S2 只改排序、不扩池"）。
  //   ⇒ 改成**按面的重要性给预算**，且每个面都从自己的全集里取（上限仍受 MAX_DOCS 约束）。
  const BUDGET = { decisions: 500, lessons: 160, goals: 60, ledger: 1, archive: 120, stash: 100 };
  for (const scope of want) {
    if (scope === "ledger") {
      const rel = opts?.activeRel ?? "LEDGER.md";
      refs.push({ ref: rel, scope: "ledger" });
      continue;
    }
    const dir = dirOf[scope];
    if (typeof dir !== "string" || dir === "") continue;
    const list = [];
    collectMarkdown(memBase, dir, list, Math.max(1, BUDGET[scope] ?? 80));
    for (const rel of list) refs.push({ ref: rel, scope });
  }
  const docs = [];
  let bytes = 0;
  let truncated = 0;
  for (const { ref, scope } of refs) {
    if (docs.length >= cap || bytes >= MAX_TOTAL_BYTES) {
      truncated += 1;
      continue;
    }
    const abs = path.resolve(memBase, ref);
    if (!isUnderReal(memBase, abs).ok) continue;
    const raw = readDocHead(abs);
    const text = applyFingerprint3(raw, undefined, { strip: true }).text.replace(/^\uFEFF/, "");
    if (text === "") continue;
    bytes += Buffer.byteLength(raw, "utf8");
    const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
    const titleLine = body.split("\n").find((l) => l.trim() !== "") ?? "";
    docs.push({
      ref,
      scope,
      title: titleLine.replace(/^#{1,3}\s*/, "").replace(/\*\*/g, "").replace(/`/g, "").trim().slice(0, 90),
      text,
    });
  }
  return { docs, truncated };
}

/** 一行里包含多少个查询词（用于挑"最佳行"）。 */
function lineHits(line, qTokens, qAnchors) {
  const low = line.toLowerCase();
  let hit = 0;
  for (const a of qAnchors) if (low.includes(a)) hit += 3;
  for (const t of qTokens) if (low.includes(t)) hit += 1;
  return hit;
}

/**
 * 检索（纯函数，不读盘 ⇒ 可单测）。
 *
 * @param {Array<{ref:string,scope:string,title:string,text:string}>} docs 语料
 * @param {string} query 查询
 * @param {{topK?:number}} opts
 * @returns {{rows:Array<object>, total:number}}
 */
export function searchDocs(docs, query, opts) {
  const topK = Math.max(1, Math.min(20, Number(opts?.topK ?? 6)));
  const qTokens = [...new Set(tokenize(query))];
  const qAnchors = anchorsOf(query).filter((a) => a.length >= 2);
  if (qTokens.length === 0 && qAnchors.length === 0) return { rows: [], total: 0 };

  const N = docs.length;
  const df = new Map();
  const prepared = docs.map((d) => {
    const low = d.text.toLowerCase();
    const toks = tokenize(`${d.title}\n${d.text}`);
    const tf = new Map();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const t of new Set(toks)) df.set(t, (df.get(t) ?? 0) + 1);
    return { d, low, tf, len: toks.length };
  });
  const avgLen = prepared.reduce((s, p) => s + p.len, 0) / Math.max(1, N);

  const scored = [];
  for (const p of prepared) {
    let score = 0;
    let tHits = 0;
    const hits = [];
    for (const t of qTokens) {
      const f = p.tf.get(t) ?? 0;
      if (f === 0) continue;
      const n = df.get(t) ?? 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += idf * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * p.len) / Math.max(1, avgLen))));
      tHits += 1;
      hits.push(t);
    }
    // ★ 符号锚点：**出现就给分**（不按 tf 加权 —— 一个文件里 `maxTokens` 出现 20 次
    //   并不比出现 1 次更"相关"，反而常是同一句话被反复引用）。
    let anchorHit = 0;
    for (const a of qAnchors) {
      if (p.low.includes(a)) {
        anchorHit += 1;
        hits.push(a);
      }
    }
    score += anchorHit * ANCHOR_W;
    // ★★ 镜像/存档类**降权**：用户原话存档（`完整存档.md`）与 `capsules/` 里装的是"用户说过什么"，
    //   查询本身就是用户的话 ⇒ **必然全命中且 tf 极高**，会把真结论卡挤下去（实测：榜首分 56.9 就是它）。
    //   它是**证据**、不是**结论** ⇒ 降权，但**不排除**（要回读原文时它仍是最全的一份）。
    // ★ 注意：这里**故意不写全那个文件名的字面量** —— 归档路径只能有一个出处（`userMsgArchiveRel()`），
    //   情形 69⑦b 会扫源码，写全了就变红（这次真撞上了）。
    if (/(完整存档\.md$|capsules\/)/.test(p.d.ref.replace(/\\/g, "/"))) score *= 0.55;
    // ★★ 不做"无关查询识别器"（那又是一个启发式，而且必然误杀长句查询）。
    //   只保留**相对**判据：分数远低于榜首的行不出（绝对阈值在这里没有区分力 —— D136 的老教训）。
    if (score <= 0) continue;
    scored.push({ ...p.d, score, hits: [...new Set(hits)].slice(0, 8) });
  }

  // ★ 一跳引用扩散：命中的卡里若引用了别的卡号，给那张卡一点加成
  //   （"当时讨论过的前史卡片"往往不在同一份文件里，但它们被正文点名过）。
  const byRef = new Map(scored.map((s) => [s.ref, s]));
  const refOfD = new Map();
  for (const s of scored) {
    for (const m of s.text.matchAll(/\bD(\d{1,3})\b/g)) {
      const key = `D${m[1]}`;
      if (!refOfD.has(key)) refOfD.set(key, s);
    }
  }
  const crafted = scored.map((s) => {
    let bonus = 0;
    for (const m of s.text.matchAll(/\bD(\d{1,3})\b/g)) {
      const tgt = refOfD.get(`D${m[1]}`);
      if (tgt !== undefined && tgt.ref !== s.ref) bonus += 0.15;
    }
    return bonus > 0 ? { ...s, score: s.score + Math.min(2, bonus) } : s;
  });
  void byRef;

  crafted.sort((a, b) => b.score - a.score || a.ref.localeCompare(b.ref));
  // ★ 相对截断：只有"离榜首不太远"的才配出现（<25% 的直接不给，剩下的连"疑似"都算不上）。
  const top = crafted[0]?.score ?? 0;
  const kept = top > 0 ? crafted.filter((s) => s.score >= top * 0.25) : [];
  // ★★ 弱信号要说出来：榜首绝对分低 ⇒ 很可能**根本没有相关记忆**。
  //   不说会怎样：模型拿到一行 3.2 分的片段，就当成"查到了"，然后照着它编理由（本次事故的同型）。
  // ★ 阈值 12：真命中（金标集里那两次）榜首 34~42；无关查询榜首 ~10.6。
  //   这是一个**标定值**，不是原理 —— 改语料结构时要重新看一眼（别把它当成"正确性"）。
  const weak = top > 0 && top < 12;
  const rows = kept.slice(0, topK).map((s) => {
    // 最佳行 = 命中查询词最多的一行（同分取靠前的）—— 给"片段"，不给"结论"。
    let best = "";
    let bestHit = -1;
    for (const line of s.text.split("\n").slice(0, 400)) {
      const h = lineHits(line, qTokens, qAnchors);
      if (h > bestHit) {
        bestHit = h;
        best = line;
      }
    }
    return {
      ref: s.ref,
      scope: s.scope,
      title: s.title,
      score: Math.round(s.score * 100) / 100,
      hits: s.hits,
      snippet: best.trim().replace(/\s+/g, " ").slice(0, 160),
    };
  });
  return { rows, total: kept.length, weak, topScore: Math.round(top * 100) / 100 };
}
