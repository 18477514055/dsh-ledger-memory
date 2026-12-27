import fs from "node:fs";
import path from "node:path";

import { STASH_DIR, WEIGHT_MUST_INJECT } from "./defs.js";
import { fnv1a, ranksOf, starValueOf } from "./part1.js";
import { parseV5Header, v5StatusSpecOf } from "./v5-protocol.js";

const DOCS_DIR = "docs";

const EXTENSIONS_DIR = "extensions";

import { isAbsoluteAnywhere, isUnderReal, memoryBaseOf } from "./part2.js";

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
        "是否落在当前回读预算内。" +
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

export function fileAnchorTotalWeight() {
  return fileAnchorDims().reduce((s, d) => s + d.weight, 0);
}

const FIRSTHAND_RE = /\[(?:本地一手|官方一手)\]/g;

const UNVERIFIED_RE = /\[未证实\]/g;

export function evidenceLevelOf(text) {
  const t = String(text ?? "");
  const first = (t.match(FIRSTHAND_RE) ?? []).length;
  const unver = (t.match(UNVERIFIED_RE) ?? []).length;
  if (first === 0 && unver === 0) return undefined;
  return first - unver;
}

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

export function maxDecisionRefOf(text) {
  let max = undefined;
  for (const m of String(text ?? "").matchAll(/\bD(\d+)\b/g)) {
    const n = Number(m[1]);
    if (!Number.isFinite(n)) continue;
    if (max === undefined || n > max) max = n;
  }
  return max;
}

const SCAN_HEAD_BYTES = 64 * 1024;

const SCAN_MAX_FILES = 400;

const SCAN_MAX_CONCLUSION_FILES = 800;
const SCAN_MAX_FRAGMENT_FILES = 400;

const SCAN_MAX_DEPTH = 3;

const AUTO_GEN_DIR_RE = /^(board-validation-|coverage$|evidence$|\.cache$)/i;
const AUTO_GEN_FILE_RE = /(^_tmp-|^_arch-|^_recover-|\.(stdout|stderr)\.log$|^summary\.json$)/i;

export function memorySurfaces(info) {
  const out = [];

  const projBaseOf = typeof info?.projectRoot === "string" ? info.projectRoot : undefined;
  const memBaseOf2 = memoryBaseOf(info, projBaseOf);
  const push = (rel, label, kind, why, base = "memory") => {
    if (typeof rel !== "string" || (rel === "" && label !== "根目录稿")) return;
    let outRel = rel;
    if (path.isAbsolute(rel)) {
      const anchor = base === "project" ? projBaseOf : memBaseOf2;
      if (typeof anchor !== "string" || anchor === "") return;
      outRel = path.relative(anchor, rel).split(path.sep).join("/");

      if (outRel === "" || outRel === ".." || outRel.startsWith("../") || isAbsoluteAnywhere(outRel)) return;
    }
    out.push({ rel: outRel, label, kind, why, base });
  };

  push(info?.notesAbs, "问题报告", "material", "排查某件事时先看这里有没有人踩过", "project");

  push(DOCS_DIR, "内部文档", "material", "调研稿 / 审计报告 / 验收报告 —— **这类文件不在注入里，最容易成为检索终止符**", "project");

  push(info?.handoffAbs, "外部交接摘要（可选）", "history", "仅导出给外部对话/他人查看的独立摘要");

  push("", "根目录稿", "material", "摊在项目根上的调研稿 / 计划 —— ★ **最容易成为检索终止符的地方**", "project");

  push(STASH_DIR, "分流细节", "fragment", "分流时判为「以后可能要查」的碎片 —— 按需 grep，不是「该先读的那份」");
  push(info?.archiveRel, "归档", "history", "已移出活跃台账的历史条目");
  push(info?.decisionsDir, "决策卡", "conclusion", "定了就不该变的架构/协议决定");
  push(info?.lessonsDir, "经验与教训", "conclusion", "踩过的坑 + 花代价探查的机制");
  push(info?.goalsDir, "目标树", "conclusion", "目标与教训");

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

      push(EXTENSIONS_DIR, "扩展记忆", "conclusion", "用户在面板里自定义的记忆单元（决策型 / 目标树型 / 经验教训型 / 流水型 …）");
    }
  })();
  return out;
}

function walkMarkdown(root, dirRel, depth, out, seen, stats, cap = SCAN_MAX_FILES, start = 0) {
  if (depth > SCAN_MAX_DEPTH || out.length - start >= cap) return;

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

  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (out.length - start >= cap) return;
    if (e.isSymbolicLink()) continue;
    const rel = isRoot ? e.name : path.posix.join(dirRel, e.name);
    if (e.isDirectory()) {
      if (isRoot) continue;

      if (/^(node_modules|\.git|\.dsh.*)$/.test(e.name)) continue;

      if (AUTO_GEN_DIR_RE.test(e.name)) {
        if (stats) stats.autoGenDirs += 1;
        continue;
      }
      walkMarkdown(root, rel, depth + 1, out, seen, stats, cap, start);
      continue;
    }

    if (e.name.startsWith(".")) continue;
    if (!e.isFile() || !/(\.(md|markdown|txt|text|log|rst|org|csv|tsv|json|ya?ml))$/i.test(e.name)) continue;

    if (AUTO_GEN_FILE_RE.test(e.name)) {
      if (stats) stats.autoGenFiles += 1;
      continue;
    }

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

export function scanMemorySurface(root, info, stats) {

  if (stats) {
    stats.autoGenFiles = 0;
    stats.autoGenDirs = 0;
  }
  const seen = new Set();
  const surfaces = memorySurfaces(info);
  const files = [];

  const memBase = memoryBaseOf(info, root);
  const projBase = typeof info?.projectRoot === "string" ? info.projectRoot : root;

  for (const name of ['STATE.md', '_v5-state-sessions.json', '_v5-work-meter.json', '_v5-upgrade-progress.json']) {
    seen.add(path.resolve(memBase, name));
  }
  for (const s of surfaces) {
    const before = files.length;
    const base = s.base === "project" ? projBase : memBase;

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
        "_temporary-items",
        "_work-items",
        "_memory-map",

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

    }
    for (let i = beforeCustom; i < files.length; i += 1) files[i] = { rel: files[i], surfaceRaw: customSurface };
  }
  const out = [];
  for (const item of files) {
    const rel = typeof item === "string" ? item : item.rel;
    const surfaceRaw = typeof item === "string" ? undefined : item.surfaceRaw;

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

    }
    out.push({
      rel,
      surface: surfaceRaw?.label ?? "",
      surfaceWhy: surfaceRaw?.why ?? "",

      kind: surfaceRaw?.kind ?? "material",
      head,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      hash: fnv1a(head),
    });
  }
  return out;
}

export function citationCountOf(rel, corpus) {
  const base = path.basename(rel).replace(/\.(md|markdown|txt|text|log|rst|org|csv|tsv|json|ya?ml)$/i, "");

  if (base.length < 6) return 0;
  let n = 0;
  for (const doc of corpus ?? []) {
    if (doc.rel === rel) continue;
    if (doc.text.includes(base)) n += 1;
  }
  return n;
}

export function anchorFiles(files, ctx) {
  const all = Array.isArray(files) ? files.slice() : [];
  if (all.length === 0) return [];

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

export function anchorWithinKind(list, ctx) {
  const maxD = Number.isFinite(ctx?.maxDecision) ? ctx.maxDecision : undefined;

  const hasCorpus = Array.isArray(ctx?.corpus) && ctx.corpus.length > 0;

  const raw = list.map((f) => {
    const text = f.head ?? "";
    const declared = declaredDateMs(text);
    const maxRef = maxDecisionRefOf(text);
    return {
      f,
      firsthand: evidenceLevelOf(text),
      recency: declared !== undefined ? declared : Number.isFinite(f.mtimeMs) ? f.mtimeMs : undefined,

      cited: hasCorpus ? citationCountOf(f.rel, ctx.corpus) : undefined,

      generation:
        maxRef !== undefined && maxD !== undefined ? maxD - maxRef : maxRef !== undefined ? maxRef : undefined,
      size: Number.isFinite(f.sizeBytes) ? f.sizeBytes : undefined,
      star: starValueOf(text),
    };
  });

  const n = raw.length;
  const span = n > 1 ? n - 1 : 1;
  const keyOf = (i) => String(i);
  const dims = [

    { name: "一手", weight: 3.0, get: (r) => r.firsthand, better: (a, b) => b - a },

    { name: "时效", weight: 2.0, get: (r) => r.recency, better: (a, b) => b - a },

    { name: "被引用", weight: 1.5, get: (r) => r.cited, better: (a, b) => b - a },

    { name: "代际", weight: 2.5, get: (r) => r.generation, better: (a, b) => a - b },

    { name: "体量", weight: 0.5, get: (r) => r.size, better: (a, b) => a - b },

    { name: "星", weight: 1.0, get: (r) => r.star, better: (a, b) => b - a },
  ].map((d) => {
    const entries = raw.map((r, i) => ({ key: keyOf(i), value: d.get(r) }));
    const ranks = ranksOf(entries, d.better);
    const pos = new Map();

    const finiteValues = entries.map((e) => e.value).filter((v) => Number.isFinite(v));
    const noDiscrimination = finiteValues.length < 2 || finiteValues.every((v) => v === finiteValues[0]);
    if (!noDiscrimination) for (const [k, rk] of ranks) pos.set(k, 1 - rk / span);
    return { ...d, ranks, pos, noDiscrimination };
  });

  return raw.map((r, i) => {
    let sum = 0;
    let w = 0;
    const why = [];
    const missing = [];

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

    const baseScore = w > 0 ? Math.round((sum / w) * 100) : 0;

    const v5Hdr = typeof parseV5Header === "function" ? parseV5Header(r.f?.text ?? "") : { isV5: false };
    const v5Spec = v5Hdr.isV5 && typeof v5StatusSpecOf === "function" ? v5StatusSpecOf(v5Hdr.status) : undefined;
    const score = v5Spec !== undefined ? Math.min(100, Math.round(baseScore * v5Spec.weightMultiplier)) : baseScore;
    if (v5Hdr.isV5) {
      why.unshift(`V5:${v5Hdr.statusLabel}${v5Hdr.replacedBy ? `→${v5Hdr.replacedBy}` : ""}`);
    }

    return {
      ...r.f,
      anchor: {
        score,
        why,
        missing,

        flat,
        usedDims: w,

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

export const FILE_ANCHOR_TOP = 6;

const TITLE_CHARS = 48;

export function renderFileAnchor(anchored, opts) {
  const list = Array.isArray(anchored) ? anchored.slice() : [];
  if (list.length === 0) return "";
  const top = Number.isFinite(opts?.top) ? Math.max(1, opts.top) : FILE_ANCHOR_TOP;

  const material = list.filter((f) => (f.kind ?? "material") === "material");
  if (material.length === 0) return "";

  const sorted = material.sort((a, b) => (b.anchor?.score ?? 0) - (a.anchor?.score ?? 0) || a.rel.localeCompare(b.rel));

  const lineOf = (f) => {
    const a = f.anchor ?? {};
    const dir = f.rel.includes("/") ? `${f.rel.slice(0, f.rel.lastIndexOf("/"))}/` : "";
    const base = f.rel.slice(dir.length);
    const name = dir.length > TITLE_CHARS ? `…${dir.slice(-(TITLE_CHARS - 2))}${base}` : dir + (base.length > TITLE_CHARS ? `${base.slice(0, TITLE_CHARS - 1)}…` : base);
    const why = (a.why ?? []).slice(0, 4).join(" · ");
    const miss = (a.missing ?? []).length > 0 ? `（${a.missing.join("/")}无值·未计分）` : "";

    const fl = (a.flat ?? []).length > 0 ? `（${a.flat.join("/")}无区分力·未计分）` : "";
    return `- **${a.score ?? 0}** \`${name}\` — ${why}${miss}${fl}`;
  };

  const shown = sorted.slice(0, top);
  const rest = sorted.length - shown.length;

  const fullList = opts?.fullList === true;
  const listed = fullList ? sorted : shown;
  const hidden = sorted.length - listed.length;

  const gapWarn =
    sorted.length >= 2 && (sorted[0].anchor?.score ?? 0) - (sorted[1].anchor?.score ?? 0) >= 15
      ? `\n★ **榜首明显高于次席**（${sorted[0].anchor?.score ?? 0} vs ${sorted[1].anchor?.score ?? 0}）` +
        ` ⇒ 可先读它，再核对其他相关材料。`
      : "";

  const staleNotes = listed
    .filter((f) => Number.isFinite(f.anchor?.raw?.generation) && f.anchor.raw.generation > 0)
    .slice(0, 3)
    .map((f) => {
      const g = f.anchor.raw.generation;
      return `- \`${path.basename(f.rel)}\` 提到的最新决策比当前落后 **${g} 代** ⇒ **它之后发生了什么，它一个字都不知道**（读它之前先看更新的材料）。`;
    });

  return (
    "\n### ★ 文件锚定（哪个记忆面里有材料、该先读哪份）\n" +
    "此处按相关性列出候选材料，不代表已读全文。\n" +

    "★ **分数只决定顺序，不决定要不要看** —— 下面**全部**都是同类待读材料，" +
    "分数低只表示**可以稍后再读**，不表示可以不读。\n" +
    "★ 六维全是**相对位置**（一手性 3.0 · 时效 2.0 · 代际 2.5 · 被引用 1.5 · 星 1.0 · 体量 0.5），" +
    "**同一份文件在别的项目里分数会不同，那是故意的**；拿不到的维度**不计分**（不惩罚）。\n" +
    listed.map(lineOf).join("\n") +

    // 不用“未被列出”替代候选目录。
    (hidden > 0
      ? `\n- ……本面共 **${sorted.length}** 份，此处只列前 **${listed.length}** 份（其余同类材料同样存在，只是没在此逐条展开）`
      : "") +
    gapWarn +
    (staleNotes.length > 0 ? `\n★ **老一代材料提醒**：\n${staleNotes.join("\n")}` : "") +
    "\n"
  );
}

export function renderSurfaceMap(counts) {
  const rows = Array.isArray(counts) ? counts.filter((c) => c.count > 0) : [];
  if (rows.length === 0) return "";
  const mat = rows.filter((c) => (c.kind ?? "material") === "material");
  const frag = rows.filter((c) => (c.kind ?? "material") === "fragment");
  const other = rows.filter((c) => (c.kind ?? "material") !== "material" && (c.kind ?? "material") !== "fragment");
  const lineOf = (c) => `- **${c.label}** \`${c.rel}\` — ${c.count} 份｜${c.why}`;
  return (
    "\n### ★ 记忆面地图（候选目录不是全文，相关证据可按需摘录）\n" +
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
    "避免仅凭一个来源下结论。\n"
  );
}

const decidedProjects = new Set();

function markProjectDecided(root) {
  if (typeof root === "string" && root !== "") decidedProjects.add(root);
}

function clearDecidedProjectsForTest() {
  decidedProjects.clear();
}

function silentBecauseDecided(info) {
  if (info === undefined || info === null) return false;

  if (info.activeRel !== undefined) return false;
  if (info.manifestBroken !== undefined || (info.unsafePaths?.length ?? 0) > 0) return false;

  if (info.isGitRepo === true) return false;

  const root = info.projectRoot;
  return typeof root === "string" && root !== "" && decidedProjects.has(root);
}

export { WEIGHT_MUST_INJECT };
export { markProjectDecided, clearDecidedProjectsForTest, silentBecauseDecided };

export { NO_RESTATE_AFTER_OBLIGATION } from './recovery-state.js';
