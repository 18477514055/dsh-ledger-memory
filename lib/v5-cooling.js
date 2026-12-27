import fs from "node:fs";
import path from "node:path";

import { ensureDir, isUnderReal, stamp, writeFileAtomic } from "./base.js";

export const V5_WORK_METER_REL = "_v5-work-meter.json";

export const V5_POINTER_SECTION_HEADING = "## 已下沉极简指针（可随时按指纹/检索找回）";

export const V5_COOLING_TIERS = Object.freeze({
  0: { tier: 0, code: "L0", label: "活跃全文" },
  1: { tier: 1, code: "L1", label: "折叠精简摘要" },
  2: { tier: 2, code: "L2", label: "底部极简单行指针" },
  3: { tier: 3, code: "L3", label: "纯归档/卡片池" },
});

export const V5_DEFAULT_DONE_COOL_OUTPUT_TOKENS = 50000;
export const V5_DEFAULT_IDLE_COOL_OUTPUT_TOKENS = 200000;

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

export function v5TaskRelevanceOf(blockText, taskContextText) {
  const taskToks = v5CoolingTokensOf(taskContextText);
  if (taskToks.size === 0) return 0;
  const blkToks = v5CoolingTokensOf(blockText);
  if (blkToks.size === 0) return 0;
  let overlap = 0;
  for (const t of taskToks) {
    if (blkToks.has(t)) overlap++;
  }

  const denom = Math.min(taskToks.size, Math.max(6, blkToks.size));
  return Math.min(1, overlap / Math.max(1, denom));
}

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

export function v5NormalizeBlockKey(heading) {
  return String(heading ?? "")
    .replace(/^#+\s*/, "")
    .replace(/[★☆⚠️⛔✅⬜🔴]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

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

    const usageBonus = Math.min(2.5, 1 + ((rec?.readHits ?? 0) + (rec?.refHits ?? 0)) * 0.25);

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

    for (let i = cursor; i < r.start; i++) outLines.push(lines[i]);
    if (tier === 1) {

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

      const ptrText =
        userPointer ||
        `- **${r.block.key}**（${stamp(new Date()).slice(0, 10)} 下沉至 L2 · 原文在 \`${archiveRelHint}\`）`;
      pointerLinesToAdd.push(ptrText.startsWith("-") ? ptrText : `- ${ptrText}`);
    }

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
