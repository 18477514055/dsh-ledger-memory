/**
 * V5 记忆地图 2.0 + 零 AI 统一尾置动态唤醒引擎（独立模块 · 零额外 AI · 不破前缀缓存）
 *
 * 解决的核心痛点（用户对齐 Q5 / Q15 / Q17）：
 *   1. 彻底治死“古早废稿在六维里反而权重最大”：
 *      - 先过 11 态硬过滤门：superseded 自动重定向到 replaced_by、deprecated 硬退出、
 *        failed/rejected 退常规榜进「防重踩警示池」、done/deferred 降权；
 *      - 对无 V5 抬头的 legacy 老卡取消“缺值不惩罚”偏斜红利；
 *   2. 专题地图（Topic Map）：按 scope 自动聚类，让模型一眼看全项目所有领域分布；
 *   3. 零 AI 统一尾置动态唤醒（决策/目标 ≤ 3 条 + 经验教训 lessons ≤ 2 条避坑微胶囊）：
 *      - 信号源：用户当前话 + 最近读/改的文件（匹配 files 字段）+ 近期报错串 + 抬头 triggers/scope；
 *      - 命中后直接推送 ≤80 字的自包含微胶囊（含结论与边界/为何如此），既不瞎猜又免多跑一轮 ledger_read；
 *      - 同会话已推过的同卡自动去重，无高置信度命中则返回 undefined（0 token 消耗）。
 */

import fs from "node:fs";
import path from "node:path";

import { isUnderReal, readTextSafe, toGitRel } from "./base.js";
import { anchorsOf, tokenize } from "./search.js";
import { parseV5Header, renderV5MicroCapsule, v5StatusSpecOf } from "./v5-protocol.js";

/** 动态唤醒默认配额上限（Q15 / Q17 拍板）。 */
export const V5_RECALL_MAX_DECISIONS = 3;
export const V5_RECALL_MAX_LESSONS = 2;

const V5_MAX_CARDS_PER_AREA = 600;

/** 结合 Node 22 原生 Intl.Segmenter（若可用）与 search.js 的 bigram/ASCII 分词。 */
let _v5ZhSegmenter;
function v5SegmentWords(text) {
  const out = new Set(tokenize(text));
  try {
    if (_v5ZhSegmenter === undefined && typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
      _v5ZhSegmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
    }
    if (_v5ZhSegmenter) {
      for (const seg of _v5ZhSegmenter.segment(String(text ?? ""))) {
        if (!seg.isWordLike) continue;
        const w = seg.segment.trim().toLowerCase();
        if (w.length >= 2) out.add(w);
      }
    }
  } catch {
    /* 兜底只用 tokenize */
  }
  return out;
}

/**
 * 扫描项目的三类卡片目录（decisions / lessons / goals），只读头部 3.2 KB 解析 V5 抬头。
 */
export function scanV5CardsForRecall(memBase, info) {
  const cards = [];
  if (typeof memBase !== "string" || memBase === "") return cards;
  const areas = [
    { kind: "decisions", dirRel: info?.decisionsDir },
    { kind: "lessons", dirRel: info?.lessonsDir },
    { kind: "goals", dirRel: info?.goalsDir },
  ];
  for (const a of areas) {
    if (typeof a.dirRel !== "string" || a.dirRel === "") continue;
    const dirAbs = path.resolve(memBase, a.dirRel);
    if (!isUnderReal(memBase, dirAbs).ok || !fs.existsSync(dirAbs)) continue;
    let names = [];
    try {
      names = fs
        .readdirSync(dirAbs)
        .filter((f) => f.endsWith(".md") && !/^(?:INDEX|README|SECURITY)\.md$/i.test(f))
        .sort()
        .slice(-V5_MAX_CARDS_PER_AREA);
    } catch {
      continue;
    }
    for (const fileName of names) {
      const abs = path.join(dirAbs, fileName);
      if (!isUnderReal(memBase, abs).ok) continue;
      const raw = readTextSafe(abs);
      if (raw === undefined) continue;
      const key = fileName.replace(/\.md$/i, "");
      const header = parseV5Header(raw);
      cards.push({
        kind: a.kind,
        key,
        relPath: toGitRel(memBase, abs),
        header,
        headSnippet: raw.slice(0, 2400),
      });
    }
  }
  return cards;
}

/** 顺着 superseded -> replaced_by 链重定向到最新生效卡（防环最多跳 5 次）。 */
function v5ResolveRedirect(card, byKey) {
  let cur = card;
  const seen = new Set([cur.key]);
  for (let hop = 0; hop < 5; hop++) {
    if (cur.header.status !== "superseded" || !cur.header.replacedBy) break;
    const nextKey = cur.header.replacedBy;
    if (seen.has(nextKey)) break;
    const target = byKey.get(nextKey);
    if (!target) break;
    seen.add(nextKey);
    cur = target;
  }
  return cur;
}

/**
 * 渲染「记忆地图 2.0」（专题聚类 + 11 态硬过滤 + 现行干货摘要）。
 * - superseded / deprecated 硬退出常规视野；
 * - failed / rejected 归入独立「已否决/失败防重踩计数」，不占常规榜；
 * - legacy 老卡降权，不再凭缺值不惩罚漏洞霸榜。
 */
export function renderV5MemoryMap2(memBase, info, opts = {}) {
  const cards = scanV5CardsForRecall(memBase, info);
  if (cards.length === 0) return "";

  const activeRegular = [];
  const warnings = [];
  const retiredCounts = { done: 0, superseded: 0, deferred: 0, deprecated: 0 };
  const scopeStats = new Map();

  for (const c of cards) {
    const st = c.header.status;
    const spec = v5StatusSpecOf(st);
    if (st === "done" || st === "superseded" || st === "deferred" || st === "deprecated") {
      retiredCounts[st]++;
    }
    if (spec.inWarningPool) {
      warnings.push(c);
    } else if (spec.inRegularMap) {
      activeRegular.push(c);
    }
    // 专题聚类（仅统计非废弃/非替代的卡）
    if (st !== "superseded" && st !== "deprecated") {
      const scopes = c.header.scope.length > 0 ? c.header.scope : [c.kind === "lessons" ? "经验与教训" : c.kind === "goals" ? "目标树" : "未归类专题"];
      for (const sc of scopes) {
        const prev = scopeStats.get(sc) ?? { active: 0, done: 0, warning: 0 };
        if (spec.inWarningPool) prev.warning++;
        else if (st === "done" || st === "deferred") prev.done++;
        else prev.active++;
        scopeStats.set(sc, prev);
      }
    }
  }

  // 对活跃常规池排序：V5 明确状态优先 > in_progress/blocked 优先 > 更新日期较新优先 > 编号字典序
  activeRegular.sort((a, b) => {
    const wa = v5StatusSpecOf(a.header.status).weightMultiplier;
    const wb = v5StatusSpecOf(b.header.status).weightMultiplier;
    if (wb !== wa) return wb - wa;
    const da = a.header.updated || a.header.created || "";
    const db = b.header.updated || b.header.created || "";
    if (db !== da) return db.localeCompare(da);
    return b.key.localeCompare(a.key);
  });

  const topK = Number.isFinite(opts.limit) && opts.limit > 0 ? opts.limit : 6;
  const lines = [
    "### 记忆地图 2.0（11 态硬过滤 · 去水分干货版）",
    `> 共扫 ${cards.length} 张卡：现行活跃 ${activeRegular.length} · 负向防重踩 ${warnings.length} · 历史终结（完成 ${retiredCounts.done} / 已替代 ${retiredCounts.superseded} / 搁置 ${retiredCounts.deferred} / 废弃 ${retiredCounts.deprecated}，已自动退出常规榜）`,
  ];

  // 专题目录（最多 10 个大类，1 行一个或紧凑横排）
  const topScopes = [...scopeStats.entries()]
    .sort((a, b) => b[1].active + b[1].warning - (a[1].active + a[1].warning))
    .slice(0, 10);
  if (topScopes.length > 0) {
    lines.push(
      `- **专题分布**：${topScopes
        .map(([k, v]) => `${k}(活${v.active}${v.warning ? `/警${v.warning}` : ""}${v.done ? `/完${v.done}` : ""})`)
        .join(" · ")}`
    );
  }

  // 精选高优现行卡片干货胶囊（只列 V5 明确活跃或最近卡）
  const featured = activeRegular.slice(0, topK);
  for (const c of featured) {
    lines.push(renderV5MicroCapsule(c.key, c.header, { maxLen: 68 }));
  }

  return `\n\n${lines.join("\n")}`;
}

/**
 * 零 AI 统一尾置动态唤醒（决策/目标 ≤ 3 条 + 经验与教训 ≤ 2 条避坑微胶囊）。
 * 严格零额外 AI、不破前缀缓存、同会话去重、无高置信命中返回 undefined。
 *
 * @param {string} memBase
 * @param {object} info
 * @param {{
 *   userText?: string,
 *   recentFiles?: string[],
 *   recentErrors?: string[],
 *   taskHint?: string,
 *   alreadyPushed?: Set<string>,
 *   maxDecisions?: number,
 *   maxLessons?: number,
 * }} signal
 */
export function runV5DynamicRecall(memBase, info, signal = {}) {
  const userText = String(signal.userText ?? "").trim();
  const recentFiles = Array.isArray(signal.recentFiles) ? signal.recentFiles.filter(Boolean) : [];
  const recentErrors = Array.isArray(signal.recentErrors) ? signal.recentErrors.filter(Boolean) : [];
  const taskHint = String(signal.taskHint ?? "").trim();

  if (userText === "" && recentFiles.length === 0 && recentErrors.length === 0 && taskHint === "") {
    return undefined;
  }

  const cards = scanV5CardsForRecall(memBase, info);
  if (cards.length === 0) return undefined;

  const byKey = new Map(cards.map((c) => [c.key, c]));
  // index.js 将最近的错误插在队首。
  const combinedQuery = [userText, taskHint, ...recentErrors.slice(0, 2)].filter(Boolean).join("\n");
  const queryLower = combinedQuery.toLowerCase();
  const queryPaths = queryLower.replace(/\\/g, '/');
  const explicitKeys = new Set(queryLower.match(/\b[delg]\d+\b/g) ?? []);
  const queryWords = v5SegmentWords(combinedQuery);
  const queryAnchors = new Set(anchorsOf(combinedQuery));
  const normRecentFiles = recentFiles.map((f) => String(f).replace(/\\/g, "/").toLowerCase());
  const alreadyPushed = signal.alreadyPushed instanceof Set ? signal.alreadyPushed : new Set();

  // 计算触发词全库频率（防主模型填泛词造成全库误触发：出现率 > 20% 降权）
  const triggerDocFreq = new Map();
  for (const c of cards) {
    for (const tr of c.header.triggers) {
      const k = tr.toLowerCase();
      triggerDocFreq.set(k, (triggerDocFreq.get(k) ?? 0) + 1);
    }
  }
  const maxTriggerDf = Math.max(3, Math.ceil(cards.length * 0.2));

  const scoredDecisions = [];
  const scoredLessons = [];

  for (const rawCard of cards) {
    const st = rawCard.header.status;
    // deprecated 硬屏蔽，绝不动态推送
    if (st === "deprecated") continue;
    // superseded 自动重定向到最新生效卡（仍利用旧卡的触发词帮助找回最新结论！）
    const targetCard = st === "superseded" ? v5ResolveRedirect(rawCard, byKey) : rawCard;
    if (targetCard.header.status === "deprecated" || targetCard.header.status === "superseded") continue;
    if (alreadyPushed.has(targetCard.key)) continue;

    let score = 0;
    const reasons = [];

    // ① 精确文件锚点命中（正在读/改同一文件 ⇒ 极高权重，专治踩老坑！）
    for (const cf of rawCard.header.files) {
      const cfl = cf.replace(/\\/g, "/").toLowerCase();
      const base = path.basename(cfl);
      if (
        normRecentFiles.some(
          (rf) => rf === cfl || rf.endsWith(`/${cfl}`)
        )
      ) {
        score += 12;
        reasons.push(`文件 ${path.basename(cf)}`);
        break;
      }
      if (base.length >= 5 && (queryPaths.includes(cfl) || (queryAnchors.has(base) && !queryPaths.includes(`/${base}`)))) {
        score += 7;
        reasons.push(`提及 ${path.basename(cf)}`);
        break;
      }
    }

    // ② 写入时埋下的拌雷触发词/口语别名命中（过 IDF 泛词拦截）
    for (const tr of rawCard.header.triggers) {
      const tl = tr.toLowerCase();
      if (tl.length < 2) continue;
      if (queryLower.includes(tl)) {
        const df = triggerDocFreq.get(tl) ?? 1;
        const w = df > maxTriggerDf ? 2 : 9;
        score += w;
        reasons.push(`拌雷「${tr}」`);
        if (reasons.length >= 2) break;
      }
    }

    // ③ 精确符号锚点命中（卡号 Dxxx / 百分比 70% / 函数名）
    if (explicitKeys.has(rawCard.key.toLowerCase())) {
      score += 16;
      reasons.unshift(`卡号 ${rawCard.key}`);
    }
    // 抬头键名、状态值、指纹与触发词不能再作为正文锚点绕开泛词降权。
    const body = rawCard.headSnippet.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
      .replace(/^>\s*\*\*(?:V5抬头|范围与触发|替代关系)\*\*.*$/gm, '');
    const cardAnchors = anchorsOf(`${rawCard.header.title} ${rawCard.header.summary} ${body.slice(0, 800)}`);
    let anchorHits = 0;
    for (const a of cardAnchors) {
      if (queryAnchors.has(a)) {
        anchorHits++;
        if (reasons.length < 2) reasons.push(`锚点 ${a}`);
      }
    }
    if (anchorHits > 0) score += Math.min(14, anchorHits * 6);

    // ④ 专题与标题/摘要词法重叠（兼容中文非代码文本与老卡）
    const cardText = `${rawCard.header.title} ${rawCard.header.scope.join(" ")} ${rawCard.header.summary} ${rawCard.header.rationale}`;
    const cardWords = v5SegmentWords(cardText);
    let wordOverlap = 0;
    for (const w of queryWords) {
      if (cardWords.has(w)) wordOverlap++;
    }
    if (wordOverlap >= 2) {
      score += Math.min(10, wordOverlap * 2.2);
      if (reasons.length === 0) reasons.push(`词法重叠×${wordOverlap}`);
    }

    // 状态调权：failed/rejected 命中时给予防重踩加成；done/deferred 降权；legacy 轻微折减
    const spec = v5StatusSpecOf(targetCard.header.status);
    if (spec.inWarningPool) {
      score *= 1.25; // 防重踩优先浮现！
    } else if (targetCard.header.status === "done" || targetCard.header.status === "deferred") {
      score *= 0.65;
    } else if (targetCard.header.legacy) {
      score *= 0.85;
    } else {
      score *= Math.max(0.85, spec.weightMultiplier);
    }

    // 强门槛：无高置信度命中直接过滤（宁可 0 注入，绝不硬凑噪音！）
    const minScore = targetCard.kind === "lessons" ? 7.5 : 8.5;
    if (score < minScore) continue;

    const item = {
      card: targetCard,
      score,
      why: reasons.slice(0, 2).join(" + ") || "主题匹配",
      redirectedFrom: targetCard.key !== rawCard.key ? rawCard.key : undefined,
    };

    if (targetCard.kind === "lessons") scoredLessons.push(item);
    else scoredDecisions.push(item);
  }

  // 按 key 去重（取最高分）并排序
  const dedupTop = (arr, limit) => {
    const best = new Map();
    for (const it of arr) {
      const prev = best.get(it.card.key);
      if (!prev || it.score > prev.score) best.set(it.card.key, it);
    }
    return [...best.values()]
      .sort((a, b) => b.score - a.score || a.card.key.localeCompare(b.card.key))
      .slice(0, limit);
  };

  const quota = (n, cap) => Number.isFinite(n) ? Math.max(0, Math.min(Math.floor(n), cap)) : cap;
  const maxDec = quota(signal.maxDecisions, V5_RECALL_MAX_DECISIONS);
  const maxLes = quota(signal.maxLessons, V5_RECALL_MAX_LESSONS);
  const topDecisions = dedupTop(scoredDecisions, maxDec);
  const topLessons = dedupTop(scoredLessons, maxLes);

  if (topDecisions.length === 0 && topLessons.length === 0) return undefined;

  const lines = ["\n\n> 🎯 **V5 动态记忆唤醒（零 AI · 仅命中推送，免重复查盘）**"];
  if (topDecisions.length > 0) {
    for (const it of topDecisions) {
      const redirNote = it.redirectedFrom ? `由旧卡 ${it.redirectedFrom} 自动重定向 · ` : "";
      lines.push(renderV5MicroCapsule(it.card.key, it.card.header, { maxLen: 74, why: `${redirNote}${it.why}` }));
    }
  }
  if (topLessons.length > 0) {
    for (const it of topLessons) {
      const redirNote = it.redirectedFrom ? `由旧卡 ${it.redirectedFrom} 重定向 · ` : "";
      lines.push(renderV5MicroCapsule(it.card.key, it.card.header, { maxLen: 74, why: `${redirNote}${it.why}` }));
    }
  }

  return {
    text: lines.join("\n"),
    pushedKeys: [...topDecisions.map((x) => x.card.key), ...topLessons.map((x) => x.card.key)],
    decisions: topDecisions.map((x) => ({ key: x.card.key, score: Number(x.score.toFixed(1)), why: x.why })),
    lessons: topLessons.map((x) => ({ key: x.card.key, score: Number(x.score.toFixed(1)), why: x.why })),
  };
}
