/**
 * V5 低门槛选块归档 + outputTokens 净产出刻度 + 4 级渐进防误下沉引擎（独立叶子模块 · 零额外 AI）
 *
 * 核心约束（用户对齐 Q3 / Q8 / Q13 / Q19）：
 *   1. 绝不按对话回合数、也绝不按含 cacheReadTokens 的 totalTokens 计算冷却；
 *      唯一主刻度 = 跨会话累加的净模型产出 `outputTokens`（缺 usage 时按输出字符 ÷ 2 兜底）；
 *   2. 防误下沉铁律：绝不让任何正在使用的条目仅因“未修改”被下沉！
 *      同时计入「被阅读 / 被引用 / 被对话词法命中频次」+「与当前任务的相关度」；
 *      相关度越高越不下沉，任意下沉层一旦被高相关命中立刻重置冷却并支持上浮；
 *   3. 4 级渐进下沉梯队：
 *      L0 活跃全文 → L1 折叠精简摘要 → L2 底部极简单行指针 → L3 纯归档/卡片池（永不丢失，随时找回）；
 *   4. 低门槛选块摘除：模型只需传区块 ID（如 B2）或标题片段，插件代切原文、自动留快照、自动搬进只追加归档。
 */

import fs from "node:fs";
import path from "node:path";

import { ensureDir, isUnderReal, stamp, writeFileAtomic } from "./base.js";

/** 跨会话项目级净产出工作量与活跃块触达记录文件（落在 memoryBase 内）。 */
export const V5_WORK_METER_REL = "_v5-work-meter.json";

/** 活跃台账底部的统一极简指针区标题。 */
export const V5_POINTER_SECTION_HEADING = "## 已下沉极简指针（可随时按指纹/检索找回）";

/** 4 级渐进下沉梯队常量。 */
export const V5_COOLING_TIERS = Object.freeze({
  0: { tier: 0, code: "L0", label: "活跃全文" },
  1: { tier: 1, code: "L1", label: "折叠精简摘要" },
  2: { tier: 2, code: "L2", label: "底部极简单行指针" },
  3: { tier: 3, code: "L3", label: "纯归档/卡片池" },
});

/** 默认净产出冷却阈值（单位：净 outputTokens，严格剔除 cacheReadTokens）。 */
export const V5_DEFAULT_DONE_COOL_OUTPUT_TOKENS = 50000;
export const V5_DEFAULT_IDLE_COOL_OUTPUT_TOKENS = 200000;

/** 轻量词元切分（ASCII 词 + CJK bigram，用于计算与当前任务的词法相关度）。 */
export function v5CoolingTokensOf(text) {
  const out = new Set();
  const s = String(text ?? "").toLowerCase();
  for (const m of s.matchAll(/[a-z0-9_][a-z0-9_.$-]{1,}/g)) {
    if (m[0].length >= 2) out.add(m[0]);
  }
  for (const seg of s.matchAll(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g)) {
    const cs = [...seg[0]];
    if (cs.length === 1) out.add(cs[0]);
    for (let i = 0; i + 1 < cs.length; i++) out.add(cs[i] + cs[i + 1]);
  }
  return out;
}

/** 计算两个文本集合的 Jaccard / 覆盖率相关度（0..1）。 */
export function v5TaskRelevanceOf(blockText, taskContextText) {
  const taskToks = v5CoolingTokensOf(taskContextText);
  if (taskToks.size === 0) return 0;
  const blkToks = v5CoolingTokensOf(blockText);
  if (blkToks.size === 0) return 0;
  let overlap = 0;
  for (const t of taskToks) {
    if (blkToks.has(t)) overlap++;
  }
  // 用对当前任务词的覆盖比例为主，避免长区块被稀释
  const denom = Math.min(taskToks.size, Math.max(6, blkToks.size));
  return Math.min(1, overlap / Math.max(1, denom));
}

/** 读取或初始化项目级净产出工作量表。 */
export function readV5WorkMeter(memBase) {
  const fallback = {
    version: 5,
    cumOutputTokens: 0,
    updatedAt: stamp(new Date()),
    blocks: {},
  };
  if (typeof memBase !== "string" || memBase === "") return fallback;
  const abs = path.join(memBase, V5_WORK_METER_REL);
  const failed = { ...fallback, ok: false, reason: '工作量表无法安全读取，已保留原文件' };
  if (!isUnderReal(memBase,abs).ok) return failed;
  try {
    const j = JSON.parse(fs.readFileSync(abs,'utf8'));
    if (!Number.isSafeInteger(j?.cumOutputTokens) || j.cumOutputTokens < 0 ||
        !j.blocks || typeof j.blocks !== 'object' || Array.isArray(j.blocks) ||
        Object.values(j.blocks).some(b=>!b || typeof b !== 'object' || Array.isArray(b))) return failed;
    return {
      version: 5,
      cumOutputTokens: Number.isFinite(j.cumOutputTokens) && j.cumOutputTokens >= 0 ? Math.floor(j.cumOutputTokens) : 0,
      updatedAt: typeof j.updatedAt === "string" ? j.updatedAt : fallback.updatedAt,
      blocks: j.blocks && typeof j.blocks === "object" ? j.blocks : {},
    };
  } catch (err) {
    return err.code === 'ENOENT' ? fallback : failed;
  }
}

/** 原子保存工作量表。 */
export function writeV5WorkMeter(memBase, meter) {
  if (typeof memBase !== "string" || memBase === "") return { ok: false };
  try {
    ensureDir(memBase);
    const abs = path.join(memBase, V5_WORK_METER_REL);
    const next = {
      version: 5,
      cumOutputTokens: Math.max(0, Math.floor(Number(meter?.cumOutputTokens ?? 0))),
      updatedAt: stamp(new Date()),
      blocks: meter?.blocks && typeof meter.blocks === "object" ? meter.blocks : {},
    };
    return writeFileAtomic(abs, `${JSON.stringify(next, null, 2)}\n`);
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e) };
  }
}

/**
 * 累加净模型产出 outputTokens（严格剔除 cacheReadTokens！）。
 * 若宿主偶发缺 usage.outputTokens，可通过 fallbackChars 按 `Math.ceil(chars / 2)` 兜底。
 */
export function recordV5WorkOutput(memBase, deltaOutputTokens, opts = {}) {
  let delta = Number.isFinite(deltaOutputTokens) && deltaOutputTokens > 0 ? Math.floor(deltaOutputTokens) : 0;
  if (!Number.isFinite(deltaOutputTokens) && Number.isFinite(opts.fallbackChars) && opts.fallbackChars > 0) {
    delta = Math.ceil(opts.fallbackChars / 2);
  }
  if (delta <= 0) return readV5WorkMeter(memBase);
  const meter = readV5WorkMeter(memBase);
  if (meter.ok === false) return meter;
  meter.cumOutputTokens += delta;
  const saved = writeV5WorkMeter(memBase, meter);
  return saved.ok ? meter : { ...readV5WorkMeter(memBase), ...saved };
}

/**
 * 刷新指定区块/条目的「使用触达」记录（阅读/引用/对话命中都会刷新，绝不仅看修改！）。
 */
export function touchV5BlockUsage(memBase, blockTitles, reason = "hit") {
  if (!Array.isArray(blockTitles) || blockTitles.length === 0) return undefined;
  const meter = readV5WorkMeter(memBase);
  if (meter.ok === false) return meter;
  const now = stamp(new Date());
  for (const rawTitle of blockTitles) {
    const key = v5NormalizeBlockKey(rawTitle);
    if (key === "") continue;
    const prev = Object.hasOwn(meter.blocks, key) ? meter.blocks[key] : {
      firstSeenAt: now,
      lastTouchOutputTokens: meter.cumOutputTokens,
      readHits: 0,
      refHits: 0,
      editHits: 0,
      tier: 0,
    };
    prev.lastTouchOutputTokens = meter.cumOutputTokens;
    prev.lastTouchedAt = now;
    if (reason === "edit") prev.editHits = (prev.editHits ?? 0) + 1;
    else if (reason === "ref") prev.refHits = (prev.refHits ?? 0) + 1;
    else prev.readHits = (prev.readHits ?? 0) + 1;
    Object.defineProperty(meter.blocks, key, { value: prev, enumerable: true, configurable: true, writable: true });
  }
  const saved = writeV5WorkMeter(memBase, meter);
  return saved.ok ? meter : { ...readV5WorkMeter(memBase), ...saved };
}

/** 归一化区块键（去掉 Markdown 井号、星级与多余空白，保持稳定跨编辑匹配）。 */
export function v5NormalizeBlockKey(heading) {
  return String(heading ?? "")
    .replace(/^#+\s*/, "")
    .replace(/[★☆⚠️⛔✅⬜🔴]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

/**
 * 按 Markdown 二级标题（`## `，避开代码块内与变更登记区）稳定切分活跃台账区块。
 * 每块返回 `{ id: "B1", heading, key, startLine, endLine, text, lines, isPinned, isDone, isPointerSection, isFoldedSummary }`。
 */
export function extractV5ActiveBlocks(activeText) {
  const lines = String(activeText ?? "").split(/\r?\n/);
  const blocks = [];
  let fence = null;
  let current = null;
  let seq = 0;

  const flush = (endIdx) => {
    if (!current) return;
    const sliceLines = lines.slice(current.startIdx, endIdx);
    const text = sliceLines.join("\n").replace(/\n+$/, "");
    const heading = current.heading;
    const key = v5NormalizeBlockKey(heading);
    const isChangeRegister = /^##\s+变更登记（插件自动维护）/.test(heading);
    const isPointerSection = heading.replace(/^##\s+/, "## ") === V5_POINTER_SECTION_HEADING;
    const isPinned =
      /<!--\s*v5:pinned\s*-->/i.test(text) ||
      /总纲|硬规矩|红线|根本原则|发布前\*\*必做\*\*/.test(heading);
    const isDone =
      /<!--\s*v5:done\s*-->/i.test(text) ||
      /(?:已完成|已交付|已归档|已作废|\[done\])/i.test(heading);
    const isFoldedSummary = /<!--\s*v5:tier=1\s*-->/.test(text);
    blocks.push({
      id: `B${++seq}`,
      heading,
      key,
      startIdx: current.startIdx,
      endIdx,
      lines: sliceLines.length,
      text,
      isChangeRegister,
      isPointerSection,
      isPinned,
      isDone,
      isFoldedSummary,
    });
    current = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (fence) {
      if (fence.test(l)) fence = null;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = new RegExp(`^ {0,3}${open[1][0]}{${open[1].length},}\\s*$`);
      continue;
    }
    if (/^ {0,3}##\s+/.test(l)) {
      flush(i);
      current = { startIdx: i, heading: l.trim() };
    }
  }
  flush(lines.length);
  return blocks;
}

/**
 * 评估活跃台账各区块的 4 级渐进冷却候选清单（绝不私自修改正文，只给主模型推荐候选）。
 * 防误沉铁律：
 *   1. `isPinned` 铁律区块永不进候选；
 *   2. 与 `taskContextText` 相关度高（≥ 0.25）的区块强制保护、重置冷却，绝不因没修改而下沉；
 *   3. 综合「净 outputTokens 推进量」与「阅读/引用命中」分层建议 L0→L1→L2→L3。
 */
export function evaluateV5CoolingCandidates(activeText, meter, opts = {}) {
  const blocks = extractV5ActiveBlocks(activeText);
  const doneThreshold =
    Number.isFinite(opts.doneThreshold) && opts.doneThreshold > 0
      ? opts.doneThreshold
      : V5_DEFAULT_DONE_COOL_OUTPUT_TOKENS;
  const idleThreshold =
    Number.isFinite(opts.idleThreshold) && opts.idleThreshold > 0
      ? opts.idleThreshold
      : V5_DEFAULT_IDLE_COOL_OUTPUT_TOKENS;
  const taskContext = typeof opts.taskContext === "string" ? opts.taskContext : "";
  const cum = Math.max(0, Number(meter?.cumOutputTokens ?? 0));

  const candidates = [];
  const protectedBlocks = [];

  for (const b of blocks) {
    if (b.isChangeRegister || b.isPointerSection) continue;
    if (b.isPinned) {
      protectedBlocks.push({ id: b.id, key: b.key, reason: "pinned 铁律永不下沉" });
      continue;
    }
    const rec = meter?.blocks?.[b.key];
    const lastTouch = Number.isFinite(rec?.lastTouchOutputTokens) ? rec.lastTouchOutputTokens : 0;
    const idleDelta = Math.max(0, cum - lastTouch);
    const relevance = v5TaskRelevanceOf(b.text, taskContext);
    const currentTier = b.isFoldedSummary ? 1 : Number.isFinite(rec?.tier) ? rec.tier : 0;

    // ★ 高相关保护：与当前任务相关度高 ⇒ 绝不下沉；若处于 L1 折叠态还应建议上浮
    if (relevance >= 0.25) {
      protectedBlocks.push({
        id: b.id,
        key: b.key,
        relevance: Number(relevance.toFixed(2)),
        reason: "与当前任务高相关（防误沉保护）",
        suggestPromote: currentTier > 0,
      });
      continue;
    }

    // 使用频次缓冲：高频被读/被引用的区块，阈值自动放大（最多 2.5 倍），绝不因“没被修改”被误沉
    const usageBonus = Math.min(2.5, 1 + ((rec?.readHits ?? 0) + (rec?.refHits ?? 0)) * 0.25);
    // 任务相关度线性抬升抗下沉门槛
    const relBonus = 1 + relevance * 2;
    const effDoneThreshold = Math.round(doneThreshold * usageBonus * relBonus);
    const effIdleThreshold = Math.round(idleThreshold * usageBonus * relBonus);

    if (b.isDone && idleDelta >= effDoneThreshold) {
      const nextTier = currentTier === 0 ? 2 : Math.min(3, currentTier + 1);
      candidates.push({
        id: b.id,
        heading: b.heading,
        key: b.key,
        lines: b.lines,
        currentTier,
        suggestedTier: nextTier,
        suggestedLabel: V5_COOLING_TIERS[nextTier].label,
        idleOutputTokens: idleDelta,
        relevance: Number(relevance.toFixed(2)),
        reason: `已标完成且累计推进 ${idleDelta} 净产出 token 未再触及`,
      });
    } else if (!b.isDone && idleDelta >= effIdleThreshold) {
      // 未标完成项采取保守渐进：先建议 L0→L1（折叠精简摘要），再 L1→L2（底部单行指针），绝不一步蒸发
      const nextTier = Math.min(2, currentTier + 1);
      candidates.push({
        id: b.id,
        heading: b.heading,
        key: b.key,
        lines: b.lines,
        currentTier,
        suggestedTier: nextTier,
        suggestedLabel: V5_COOLING_TIERS[nextTier].label,
        idleOutputTokens: idleDelta,
        relevance: Number(relevance.toFixed(2)),
        reason: `连续推进 ${idleDelta} 净产出 token 未被引用/阅读且与当前任务低相关（建议先渐进降级至 ${V5_COOLING_TIERS[nextTier].code}）`,
      });
    }
  }

  return {
    cumOutputTokens: cum,
    totalBlocks: blocks.filter((b) => !b.isChangeRegister && !b.isPointerSection).length,
    candidates,
    protectedBlocks,
  };
}

/**
 * 低门槛「选块摘除归档」纯变换器：
 * 根据 selectors（支持区块 ID 如 `"B3"` 或标题子串）切出原文切片，
 * 并按目标梯队 tier（1=原地折叠摘要 / 2=底部极简单行指针 / 3=纯移走）构造新活跃台账。
 */
export function buildV5BlockArchivePlan(activeText, selectors, opts = {}) {
  if (!Array.isArray(selectors) || selectors.length === 0) {
    return { ok: false, reason: "blocks 不能为空 —— 请传区块 ID（如 B2）或二级标题片段。" };
  }
  const blocks = extractV5ActiveBlocks(activeText);
  const selected = [];
  const notFound = [];
  const usedIds = new Set();
  const available = blocks.filter((b) => !b.isChangeRegister && !b.isPointerSection);
  if (opts.tier !== undefined && ![1, 2, 3].includes(opts.tier)) return { ok: false, reason: "tier 必须为 1、2 或 3。" };
  if ([opts.pointer, opts.summary].some((s) => s !== undefined && (typeof s !== 'string' || /[\r\n]|## 变更登记（插件自动维护）/.test(s)))) {
    return { ok: false, reason: "pointer 和 summary 必须为单行，不能含变更登记标题。" };
  }

  for (const rawSel of selectors) {
    const sel = typeof rawSel === 'string' ? rawSel.trim() : '';
    if (!sel || /^#+$/.test(sel)) return { ok: false, reason: '区块选择器无效。' };
    // ID 不回退到标题；完整标题优先，片段与归一化键必须唯一。
    const byId = /^B\d+$/i.test(sel);
    let hits = available.filter((b) => byId ? b.id === sel.toUpperCase() : b.heading === sel || b.heading.replace(/^##\s+/, '') === sel);
    if (!byId && !hits.length) {
      const key = v5NormalizeBlockKey(sel);
      hits = available.filter((b) => b.heading.includes(sel) || (key && key.length < 80 && b.key === key));
    }
    if (hits.length > 1) return { ok: false, reason: `标题「${sel}」匹配多个区块，请使用 ID：${hits.map(b => b.id).join('、')}` };
    const [hit] = hits;
    if (!hit) {
      notFound.push(sel);
      continue;
    }
    if (hit.isPinned && opts.force !== true) {
      return {
        ok: false,
        reason: `区块 ${hit.id}（${hit.heading}）属于常驻铁律，默认禁止下沉；若确需归档请传 force: true。`,
      };
    }
    if (!usedIds.has(hit.id)) {
      usedIds.add(hit.id);
      selected.push(hit);
    }
  }

  if (notFound.length > 0 || selected.length === 0) {
    return {
      ok: false,
      notFound,
      reason: `未匹配全部活跃台账区块（未找到：${notFound.join(" · ")}）。可用区块：${available
        .map((b) => `${b.id}:${b.key}`)
        .join(" | ")}`,
    };
  }

  const tier = opts.tier === 1 || opts.tier === 2 || opts.tier === 3 ? opts.tier : 2;
  const archiveRelHint = typeof opts.archiveRelHint === "string" ? opts.archiveRelHint : "_ledger-archive/";
  const userPointer = typeof opts.pointer === "string" ? opts.pointer.trim() : "";
  const userSummary = typeof opts.summary === "string" ? opts.summary.trim() : "";

  // 选中的原文按文档顺序排列
  selected.sort((a, b) => a.startIdx - b.startIdx);
  const entriesSlice = selected.map((b) => b.text).join("\n\n");

  const lines = String(activeText ?? "").split(/\r?\n/);
  const removeRanges = selected.map((b) => ({
    start: b.startIdx,
    end: b.endIdx,
    block: b,
  }));

  const pointerLinesToAdd = [];
  const outLines = [];
  let cursor = 0;

  for (const r of removeRanges) {
    // 保留前面的内容
    for (let i = cursor; i < r.start; i++) outLines.push(lines[i]);
    if (tier === 1) {
      // L1：原地保留折叠精简摘要
      const oneLine =
        userSummary ||
        r.block.text
          .split(/\r?\n/)
          .slice(1)
          .map((l) => l.trim())
          .find((l) => l !== "" && !l.startsWith("#")) ||
        "已精简，全文见归档";
      outLines.push(`${r.block.heading}`);
      outLines.push(`<!-- v5:tier=1 -->`);
      outLines.push(`> **[L1 折叠摘要]** ${oneLine.slice(0, 120)}（原文已归档至 \`${archiveRelHint}\`，随时可找回）`);
      outLines.push("");
    } else if (tier === 2) {
      // L2：移走正文，统一在底部极简指针区留一行
      const ptrText =
        userPointer ||
        `- **${r.block.key}**（${stamp(new Date()).slice(0, 10)} 下沉至 L2 · 原文在 \`${archiveRelHint}\`）`;
      pointerLinesToAdd.push(ptrText.startsWith("-") ? ptrText : `- ${ptrText}`);
    }
    // tier === 3：纯移走不留行
    cursor = r.end;
  }
  for (let i = cursor; i < lines.length; i++) outLines.push(lines[i]);

  if (pointerLinesToAdd.length > 0) {
    const remaining = extractV5ActiveBlocks(outLines.join('\n'));
    const ptr = remaining.find(b => b.isPointerSection);
    let pos = ptr?.endIdx ?? remaining.find(b => b.isChangeRegister)?.startIdx ?? outLines.length;
    while (pos > 0 && outLines[pos - 1] === '') pos--;
    const header = ptr ? [] : [...(pos ? [''] : []), V5_POINTER_SECTION_HEADING];
    outLines.splice(pos, 0, ...header, ...pointerLinesToAdd, '');
  }

  return {
    ok: true,
    tier,
    tierLabel: V5_COOLING_TIERS[tier].label,
    selected: selected.map((b) => ({ id: b.id, key: b.key, lines: b.lines, startLine: b.startIdx + 1, endLine: b.startIdx + b.text.split('\n').length })),
    notFound,
    entries: entriesSlice,
    newActive: outLines.join('\n').replace(/\n*$/, '\n'),
  };
}
