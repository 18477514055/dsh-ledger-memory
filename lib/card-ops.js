import fs from "node:fs";
import path from "node:path";

import { MANIFEST_REL } from "./defs.js";
import {
  ensureDir,
  isAbsoluteAnywhere,
  refuseIfMemoryRootUnsafe,
  isUnder,
  isUnderReal,
  lossless,
  memoryBaseOf,
  readTextSafe,
  realpathOf,
  stamp,
  toGitRel,
  writeFileAtomic,
} from "./base.js";

import { fnv1a, weightBlocks } from "./part1.js";
import { readManifest } from "./part2.js";

import { writeManifestSynced } from "./manifest-mirror.js";

import { applyFingerprint3, decodeKey, projectOf, resolveByIdentity, readFingerprint3 } from "./fingerprint.js";
import { applyV5HeaderToText, parseV5Header } from "./v5-protocol.js";
import { backupBeforeWrite } from './backup.js';
import { checkedBody } from './work-storage.js';

export function v5CardText(text, goalStatus, previous) {
  const current = parseV5Header(text);
  if (current.isV5 && (!previous || !goalStatus)) return text;
  const prior = previous ? parseV5Header(previous) : undefined;
  const status = { root: 'active', active: 'in_progress', done: 'done', paused: 'deferred', dropped: 'deprecated' }[goalStatus];
  const metadata = current.isV5 ? {} : prior?.isV5 ? { ...prior, updated: undefined } : { confidence: 'unverified' };
  return applyV5HeaderToText(text, status ? { ...metadata, status } : metadata);
}

export function cardHeadingOf(text) {
  const clean = applyFingerprint3(typeof text === "string" ? text : "", undefined, { strip: true }).text;
  return (clean.split(/\r?\n/).find((l) => l.trim() !== "") ?? "")
    .replace(/^#+\s*/, "")
    .replace(/\s*<!--\s*(?:dsh-id|ledger-id):[^>]*-->\s*$/, "")
    .trim();
}

export function isSafeCardKey(key) {
  if (typeof key !== "string") return false;
  const k = key.trim();
  if (k === "" || k === "." || k === "..") return false;
  if (!/^[A-Za-z0-9._-]+$/.test(k)) return false;
  if (k.startsWith("..")) return false;

  if (/\.md$/i.test(k)) return false;
  if (/^(?:INDEX|README|SECURITY)$/i.test(k)) return false;
  return true;
}

export function cardDirAbs(root, dirRel) {
  return path.resolve(root, dirRel);
}

export function cardDirIsSafe(root, dirRel) {
  if (typeof root !== "string" || root.trim() === "") {
    return { ok: false, why: "卡片基准根是空的" };
  }
  if (typeof dirRel !== "string" || dirRel.trim() === "") {
    return { ok: false, why: "卡片目录名是空的" };
  }
  if (isAbsoluteAnywhere(dirRel)) {
    return { ok: false, why: `卡片目录必须是**相对路径**，不能用绝对路径：${dirRel}` };
  }
  const rootAbs = path.resolve(root);
  const abs = cardDirAbs(root, dirRel);
  if (abs === rootAbs || (fs.existsSync(abs) && realpathOf(abs) === realpathOf(rootAbs))) {
    return { ok: false, why: `卡片目录不能指向记忆根本身（会混入核心记忆文件）：${dirRel}` };
  }
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) {
      return { ok: false, why: `卡片目录本身不能是符号链接：${dirRel}` };
    }
  } catch {

  }
  const r = isUnderReal(root, abs);
  if (r.ok !== true) return { ok: false, why: r.why };
  return { ok: true };
}

export function cardFileAbs(root, dirRel, key) {
  if (!isSafeCardKey(key)) return undefined;
  const abs = path.resolve(cardDirAbs(root, dirRel), `${key.trim()}.md`);

  if (!isUnderReal(cardDirAbs(root, dirRel), abs).ok) return undefined;
  return abs;
}

export function listCards(root, dirRel) {
  if (cardDirIsSafe(root, dirRel).ok !== true) return [];
  const dir = cardDirAbs(root, dirRel);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (e.isSymbolicLink() || !e.isFile()) continue;
    if (!e.name.endsWith(".md")) continue;

    if (/^(?:INDEX|README|SECURITY)\.md$/i.test(e.name)) continue;
    const key = e.name.slice(0, -3);
    if (!isSafeCardKey(key)) continue;
    let chars = 0;
    try {
      const rawCard = fs.readFileSync(path.join(dir, e.name), "utf8");
      const cleanCard = readFingerprint3(rawCard).ok
        ? applyFingerprint3(rawCard, undefined, { strip: true }).text
        : rawCard;
      chars = cleanCard.length;
    } catch {

    }
    out.push({ key, chars });
  }

  return out.sort((a, b) => {
    const na = Number((/(\d+)$/.exec(a.key) ?? [])[1] ?? NaN);
    const nb = Number((/(\d+)$/.exec(b.key) ?? [])[1] ?? NaN);
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
    return a.key.localeCompare(b.key);
  });
}

export function readCard(root, dirRel, key) {
  if (cardDirIsSafe(root, dirRel).ok !== true) return undefined;
  const abs = cardFileAbs(root, dirRel, key);
  if (abs === undefined) return undefined;
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) return undefined;
  } catch {
    return undefined;
  }
  return readTextSafe(abs);
}

function resolveCardKind(root, dirRel, explicitKind) {
  if (explicitKind === "decisions" || explicitKind === "lessons" || explicitKind === "goals") {
    return explicitKind;
  }
  const byLeaf = { decisions: "decisions", lessons: "lessons", goals: "goals" }[
    String(dirRel ?? "").split(/[\\/]/).pop()
  ];
  if (byLeaf !== undefined) return byLeaf;
  const norm = (s) => String(s ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").replace(/^(?:\.\/)+/, "");
  const target = norm(dirRel);
  if (target === "") return undefined;
  const rootAbs = path.resolve(String(root ?? ""));
  for (const cand of [rootAbs, path.dirname(rootAbs)]) {
    try {
      const raw = readTextSafe(path.join(cand, ".dsh-ledger.json"));
      if (raw === undefined) continue;
      const mf = JSON.parse(raw);
      if (norm(mf?.decisionsDir) === target) return "decisions";
      if (norm(mf?.lessonsDir) === target) return "lessons";
      if (norm(mf?.goalsDir) === target) return "goals";
    } catch {

    }
  }
  return undefined;
}

export function writeCard(root, dirRel, key, text, opts) {
  const abs = cardFileAbs(root, dirRel, key);
  if (abs === undefined) return { ok: false, reason: `卡片键不合法（只允许字母数字与 . _ -）：${key}` };

  const safe = cardDirIsSafe(root, dirRel);
  if (safe.ok !== true) {
    return {
      ok: false,
      reason: `卡片目录 \`${dirRel}\` 不安全，一个字节都没写：${safe.why}`,
      unsafeCardDir: true,
    };
  }

  const kindOfDir = resolveCardKind(root, dirRel, opts?.kind);
  const projId = typeof opts?.project === "string" && opts.project !== "" ? opts.project : projectOf(root);
  const fp = kindOfDir === undefined ? undefined : { kind: kindOfDir, key: String(key), project: projId };
  const w = writeFileAtomic(abs, text, fp === undefined || fp.project === undefined ? undefined : { fp });
  if (w.ok !== true) return { ok: false, reason: `写卡片 ${key} 失败：${w.reason}`, atomic: true };
  return { ok: true, path: abs, relative: toGitRel(root, abs) };
}

export function removeCard(root, dirRel, key) {

  if (cardDirIsSafe(root, dirRel).ok !== true) return false;
  const abs = cardFileAbs(root, dirRel, key);
  if (abs === undefined || !fs.existsSync(abs)) return false;
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  fs.unlinkSync(abs);
  return true;
}

export function renderCardToc(root, dirRel, limit = 120, label = "卡片") {
  const cards = listCards(root, dirRel);
  const shown = cards.slice(0, limit);
  const lines = shown.map((c) => {
    const text = readCard(root, dirRel, c.key) ?? "";
    const title = cardHeadingOf(text);
    return { key: c.key, title, chars: c.chars };
  });
  return {
    dir: dirRel,
    count: cards.length,
    shown: lines.length,
    cards: lines,
    ...(cards.length > limit ? { more: `另有 ${cards.length - limit} 张未列出` } : {}),
    label,
  };
}

export function buildCardBlocks(root, dirRel) {
  return listCards(root, dirRel).map((c) => {
    const raw = readCard(root, dirRel, c.key) ?? "";
    const text = applyFingerprint3(raw, undefined, { strip: true }).text;
    const heading = cardHeadingOf(text);
    return {
      key: c.key,
      heading,
      hash: fnv1a(text),
      lines: text === "" ? 0 : text.split(/\r?\n/).length,
      text,
      chars: text.length,
    };
  });
}

export function renderCardIndex(root, dirRel, opts) {
  const blocks = buildCardBlocks(root, dirRel);
  if (blocks.length === 0) return { ok: true, count: 0, markdown: "", rows: [] };
  const weighted = weightBlocks(blocks, opts?.modelAnswers, opts?.histByHash, opts?.nowMs);

  const rows = weighted
    .map((w) => ({
      key: w.key,
      heading: w.heading ?? w.key,
      lines: w.lines,
      chars: w.chars,
      hash: w.hash,
      score: Math.round(w.weight?.score ?? 0),
      why: (w.weight?.why ?? []).join("；"),
    }))
    .sort((a, b) => {
      const diff = b.score - a.score;
      if (diff !== 0) return diff;
      const na = Number((/(\d+)$/.exec(a.key) ?? [])[1] ?? NaN);
      const nb = Number((/(\d+)$/.exec(b.key) ?? [])[1] ?? NaN);
      if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
      return a.key.localeCompare(b.key);
    });
  const limit = Number.isFinite(opts?.limit) ? opts.limit : 200;
  const shown = rows.slice(0, limit);
  const md = [
    `| 卡 | 标题 | 行 | 分 | 为什么这个位置 |`,
    `|---|---|---|---|---|`,
    ...shown.map((r) => `| \`${r.key}\` | ${r.heading.replace(/\|/g, "/").slice(0, 60)} | ${r.lines} | **${r.score}** | ${r.why.replace(/\|/g, "/")} |`),
    ...(rows.length > limit ? [`| … | 另有 ${rows.length - limit} 张未列出 | | | |`] : []),
  ].join("\n");
  return { ok: true, count: rows.length, shown: shown.length, markdown: md, rows };
}

export function writeCardIndex(root, dirRel, label, extra) {
  const safe = cardDirIsSafe(root, dirRel);
  if (safe.ok !== true) {
    return { ok: false, reason: `卡片目录 \`${dirRel}\` 不安全：${safe.why}`, unsafeCardDir: true };
  }
  const r = renderCardIndex(root, dirRel, extra);
  if (r.count === 0) return { ok: false, reason: "没有卡片可索引。" };
  const md =
    `# 索引 · ${label}\n\n` +
    `> ★ 这张表由插件在**每次写卡后**自动重算（当前 ${stamp(new Date())}）。\n` +
    "> ★★ **它只是缓存**：插件从*不读它*来做决定（它可能过期、可能被你手改）——\n" +
    "> 权威永远是**卡片文件本身**；要最新排序就用 `ledger_index` 重算或`ledger_read` 现算。\n" +
    "> ★ 打分维度 = **模型判分 3.0 · 时间 1.5 · 稳定 0.8 · 星值 1.0**（四维秩融合，\n" +
    "> 相对位置 ⇒ 同一张卡在别的目录里分数可能不同，那是**故意的**）。\n\n" +
    r.markdown +
    "\n";
  const abs = path.resolve(cardDirAbs(root, dirRel), "INDEX.md");
  if (!isUnderReal(cardDirAbs(root, dirRel), abs).ok) return { ok: false, reason: "索引路径逃出目录" };
  ensureDir(path.dirname(abs));
  const _w = writeFileAtomic(abs, md);
  if (_w.ok !== true) return { ok: false, path: abs, reason: String(_w.reason ?? "原子写失败") };
  return { ok: true, path: abs, count: r.count, shown: r.shown };
}

export function cardModeOf(info, kind) {

  if (kind !== "decisions" && kind !== "lessons" && kind !== "goals") {
    return { card: false, fileRel: kindToRel(info, kind) };
  }
  const dirRel =
    kind === "decisions" ? info.decisionsDir : kind === "lessons" ? info.lessonsDir : info.goalsDir;
  if (typeof dirRel !== "string" || dirRel === "") return { card: false, fileRel: kindToRel(info, kind) };
  return { card: true, dirRel };
}

export function kindToRel(info, kind) {
  switch (kind) {
    case "active":
      return info.activeRel;
    case "decisions":
      return info.decisionsRel;
    case "journal":
      return info.journalRel;
    case "lessons":
      return info.lessonsRel;
    case "goals":
      return info.goalsRel;
    case "principles":
      return info.principlesRel;
    default:
      return undefined;
  }
}

function fingerprintMismatchOf(memBase, dirRel, entry, text, root, wantKind) {
  if (typeof text !== "string") return undefined;
  try {
    const p = readFingerprint3(text);
    if (p.ok !== true) {

      if (String(p.reason).includes("损坏") || String(p.reason).includes("不一致") || String(p.reason).includes("自证位")) {
        return `\`${dirRel}/${entry}.md\` 的指纹自相矛盾（${p.reason}）⇒ 拒绝据此认它`;
      }
      return undefined;
    }
    const project = projectOf(root);
    if (project !== undefined && p.id.project !== project) {
      return (
        `\`${dirRel}/${entry}.md\` 的 project=${p.id.project}，与清单的 ${project} 不符 ` +
        `⇒ 这不是本项目的卡片（可能被别的项目的同名文件覆盖了）`
      );
    }
    if (
      p.id.kind !== undefined &&
      p.id.kind !== "decisions" &&
      p.id.kind !== "lessons" &&
      p.id.kind !== "goals"
    ) {
      return `\`${dirRel}/${entry}.md\` 的指纹说它是 kind=${p.id.kind}，不是卡片 ⇒ 拒绝据此认它`;
    }
    if (wantKind !== undefined && p.id.kind !== undefined && p.id.kind !== wantKind) {
      return `\`${dirRel}/${entry}.md\` 的指纹 kind=${p.id.kind} 与请求的 ${wantKind} 不符 ⇒ 拒绝据此认它`;
    }
    const wantKey = String(entry ?? "");
    if (
      wantKey !== "" &&
      typeof p.id.key === "string" &&
      p.id.key !== "" &&
      p.id.key !== wantKey &&
      decodeKey(p.id.key) !== wantKey
    ) {
      return (
        `\`${dirRel}/${entry}.md\` 的指纹 key=${p.id.key} 与文件名请求的 ${wantKey} 不符 ` +
        `⇒ 拒绝据此认它（可能被同项目的其它卡片覆盖了）`
      );
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function readCardByFingerprint(root, info, kind, entry) {
  try {
    const memBase = memoryBaseOf(info, root);
    const project = projectOf(root);
    if (project === undefined) return undefined;
    const r = resolveByIdentity(memBase, { name: "", kind, project, key: String(entry), scan: true });
    if (r?.ok !== true) return undefined;
    const text = readTextSafe(r.abs);
    if (text === undefined) return undefined;

    const relFromMem = path.relative(memBase, r.abs).split(path.sep).join("/");
    return { text, rel: relFromMem === "" ? r.rel : relFromMem, abs: r.abs };
  } catch {
    return undefined;
  }
}

export function readEntryUnified(root, info, kind, entry) {
  const mode = cardModeOf(info, kind);
  if (mode.card) {

    const memBase = memoryBaseOf(info, root);
    const text = readCard(memBase, mode.dirRel, entry);

    const nameReject = fingerprintMismatchOf(memBase, mode.dirRel, entry, text, root, kind);

    if (info.ledgerAccessOnly && (nameReject !== undefined || text === undefined)) {
      return {ok:true,found:false,entry,mode:'card',dir:mode.dirRel,
        reason:nameReject ?? '未按原键读取到卡片。请用 ledger_search 核对当前编号与位置。'};
    }
    if (nameReject !== undefined) {
      return {
        ok: true,
        found: false,
        entry,
        mode: "card",
        dir: mode.dirRel,
        reason: nameReject,
        toc: renderCardToc(memBase, mode.dirRel, 120, kind),
      };
    }

    if (text === undefined) {
      const byFp = readCardByFingerprint(root, info, kind, entry);
      if (byFp !== undefined) {
        const cleanFpText = readFingerprint3(byFp.text).ok
          ? applyFingerprint3(byFp.text, undefined, { strip: true }).text
          : byFp.text;
        return {
          ok: true,
          found: true,
          entry,
          mode: "card",
          dir: mode.dirRel,
          heading: cardHeadingOf(cleanFpText),
          chars: cleanFpText.length,
          text: cleanFpText,
          fromCard: true,

          resolvedBy: "fingerprint",

          actualRel: byFp.rel,
          note:
            `按名字 \`${mode.dirRel}/${entry}.md\` 找不到；` +
            `**按指纹找到它在 \`${byFp.rel}\`**（文件被改过名或搬过家）`,
        };
      }
    }
    if (text === undefined) {
      return {
        ok: true, found: false, entry, mode: "card",
        dir: mode.dirRel,
        reason: `卡片目录 \`${mode.dirRel}\` 里没有「${entry}」这张卡。`,
        toc: renderCardToc(memBase, mode.dirRel, 120, kind),
      };
    }
    const cleanCardText = readFingerprint3(text).ok
      ? applyFingerprint3(text, undefined, { strip: true }).text
      : text;
    const heading = cardHeadingOf(cleanCardText);
    return {
      ok: true, found: true, entry, mode: "card", fromCard: true,
      dir: mode.dirRel,
      path: cardFileAbs(memBase, mode.dirRel, entry),
      heading,
      chars: cleanCardText.length,
      text: cleanCardText,
    };
  }

  const rel = mode.fileRel;
  if (rel === undefined) return { ok: true, found: false, entry, reason: "这一类记忆没有登记（既无目录也无文件）" };

  const mBaseE = memoryBaseOf(info, root);
  const abs = path.resolve(mBaseE, rel);
  if (!isUnderReal(mBaseE, abs).ok) return { ok: true, found: false, entry, reason: "路径逃出项目根" };
  const raw = readTextSafe(abs);
  if (raw === undefined) return { ok: true, found: false, entry, reason: `文件读不到：${rel}` };
  const seg = sliceEntryByKey(raw, entry);
  if (seg === undefined) {
    return {
      ok: true, found: false, entry, mode: "file", relative: rel,
      reason: `没有找到条目「${entry}」。★ 认：\`D<n>\` · \`L<n>\`/\`E<n>\` · \`g<n>\` · 或小标题关键字。`,
      toc: entryTocOf(raw),
    };
  }
  return {
    ok: true, found: true, entry, mode: "file",
    path: abs, relative: rel, heading: seg.heading,
    startLine: seg.startLine, endLine: seg.endLine,
    chars: seg.text.length, text: seg.text,
  };
}

export function cardDirLabel(kind) {
  return kind === "decisions" ? "关键决策" : kind === "lessons" ? "经验与教训" : "目标树";
}

export function readKindRaw(root, info, kind) {
  const mode = cardModeOf(info, kind);

  const memBase = memoryBaseOf(info, root);
  if (mode.card === true) {
    const cards = listCards(memBase, mode.dirRel);
    const chunks = [];
    for (const c of cards) {
      const t = readCard(memBase, mode.dirRel, c.key);
      if (t === undefined) continue;
      const stripped = applyFingerprint3(t, undefined, { strip: true }).text;
      chunks.push(stripped.replace(/\s+$/, ""));
    }
    return {
      mode: "card",
      dirRel: mode.dirRel,
      cardCount: cards.length,
      raw: chunks.length === 0 ? "" : `${chunks.join("\n\n")}\n`,
    };
  }
  const rel = mode.fileRel;
  if (typeof rel !== "string" || rel === "") return { mode: "none", raw: "", cardCount: 0 };
  const abs = path.resolve(memBase, rel);
  if (!isUnderReal(memBase, abs).ok) return { mode: "none", raw: "", cardCount: 0 };
  const rawDisk = readTextSafe(abs) ?? "";
  const raw = readFingerprint3(rawDisk).ok ? applyFingerprint3(rawDisk, undefined, { strip: true }).text : rawDisk;
  return { mode: "file", rel, abs, raw };
}

export function writeKindCard(root, info, kind, key, text) {
  const mode = cardModeOf(info, kind);
  if (mode.card !== true) return null;

  const memBase = memoryBaseOf(info, root);
  const r = writeCard(memBase, mode.dirRel, key, text, { kind });
  if (r.ok !== true) return { ok: false, reason: r.reason, card: key };

  let indexed = false;
  try {
    indexed = writeCardIndex(memBase, mode.dirRel, cardDirLabel(kind), {}).ok === true;
  } catch {

  }
  return { ok: true, card: key, dirRel: mode.dirRel, path: r.path, indexRefreshed: indexed };
}

export function removeKindCard(root, info, kind, key) {
  const mode = cardModeOf(info, kind);
  if (mode.card !== true) return null;

  const memBase = memoryBaseOf(info, root);
  if (info.ledgerAccessOnly) {
    const raw = readCard(memBase,mode.dirRel,key);
    if (!raw) return {ok:false,removed:false,reason:'未读到卡片原件，不删除。'};
    try { checkedBody(info,raw,kind,key); }
    catch { return {ok:false,removed:false,reason:'卡片归属或封印不符，不删除。'}; }
    const saved = backupBeforeWrite({memBase,rel:path.join(mode.dirRel,`${key}.md`),prevText:raw,forceHot:true});
    if (!saved.ok || raw !== readCard(memBase,mode.dirRel,key)) return {ok:false,removed:false,reason:'备份未确认或卡片已变化，不删除。'};
  }
  const gone = removeCard(memBase, mode.dirRel, key);
  if (gone === true) {
    try {
      writeCardIndex(memBase, mode.dirRel, cardDirLabel(kind), {});
    } catch {

    }
  }
  return { ok: true, removed: gone, card: key, dirRel: mode.dirRel };
}

export function kindLocationOf(info, kind) {
  const mode = cardModeOf(info, kind);
  if (mode.card === true) return { card: true, rel: mode.dirRel };
  const rel = mode.fileRel;
  return typeof rel === "string" && rel !== "" ? { card: false, rel } : { card: false, rel: undefined };
}

export function splitFileIntoCards(root, info, kind, opts) {

  const unsafeSplit = refuseIfMemoryRootUnsafe(info);
  if (unsafeSplit !== undefined) return unsafeSplit;
  const apply = opts?.apply === true;
  const mode = cardModeOf(info, kind);
  if (mode.card) {
    return { ok: false, reason: `这一类已经是卡片模式（目录：${mode.dirRel}），无需迁移。` };
  }
  const rel = mode.fileRel;
  if (typeof rel !== "string" || rel === "") {
    return { ok: false, reason: `这一类没有登记单文件，无法迁移（kind=${kind}）。` };
  }

  const mBaseS = memoryBaseOf(info, root);
  const srcAbs = path.resolve(mBaseS, rel);
  if (!isUnderReal(mBaseS, srcAbs).ok) return { ok: false, reason: "源文件逃出项目根。" };
  const raw = readTextSafe(srcAbs);
  if (raw === undefined) return { ok: false, reason: `源文件读不到：${rel}` };

  const defaultDir =
    kind === "decisions" ? "decisions" : kind === "lessons" ? "lessons" : "goals";
  const dirRel = typeof opts?.dir === "string" && opts.dir.trim() !== "" ? opts.dir.trim() : defaultDir;

  const dirAbs = cardDirAbs(mBaseS, dirRel);
  if (!isUnderReal(mBaseS, dirAbs).ok) return { ok: false, reason: `目标目录逃出项目根：${dirRel}` };

  if (fs.existsSync(dirAbs)) {
    let n = 0;
    try { n = fs.readdirSync(dirAbs).length; } catch { n = 0; }
    if (n > 0) {
      return { ok: false, reason: `目标目录 \`${dirRel}\` 已存在且非空（${n} 项）—— 拒绝覆盖。请换一个目录名，或先人工确认。`, dir: dirRel };
    }
  }

  const parts = splitIntoCardParts(raw, kind);
  if (parts.length === 0) return { ok: false, reason: `按 ${kind} 的形状切不出任何卡片（文件格式可能不合预期）。` };

  const plan = parts.map((p) => ({
    key: p.key,
    text: p.text,
    chars: p.text.length,
    line: p.lineNo,
  }));
  const badKeys = plan.filter((c) => !isSafeCardKey(c.key)).map((c) => c.key);
  if (badKeys.length > 0) return { ok: false, reason: `有不合法的卡片键（会变成文件名）：${badKeys.join(", ")}` };

  const seen = new Map();
  const dups = [];
  for (const c of plan) {
    if (seen.has(c.key)) dups.push({ key: c.key, first: seen.get(c.key), second: c.line });
    else seen.set(c.key, c.line);
  }
  if (dups.length > 0) {
    const detail = dups.map((d) => `\`${d.key}\`（第 ${d.first} 行 与 第 ${d.second} 行）`).join(" · ");
    return {
      ok: false,
      reason:
        `切片后出现**重复编号** ⇒ 拒绝写入（覆盖 = 静默丢一张卡）：${detail}\n` +
        "★★ 这是**源文件自己的缺陷**（同一编号出现两次），不是切片错 —— 而「引用必达」守卫查不出它（它去重）。\n" +
        "★ 两条修法（二选一，都很快）：\n" +
        "  ① 若后一条是**同一决策的续写** ⇒ 把它的 `## D189 · …` 改成 `### D189 补遗 · …`（降级成子标题）；\n" +
        "  ② 若它其实是另一条决策 ⇒ 给它一个**未用过**的编号。\n" +
        "改完再跑一次 `op:\"split\"`。",
      duplicates: dups,
      dir: dirRel,
    };
  }

  const nonBlank = (s) => s.split(/\r?\n/).map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim() !== "");
  const cleanRaw = readFingerprint3(raw).ok ? applyFingerprint3(raw, undefined, { strip: true }).text : raw;
  const aLines = nonBlank(cleanRaw);
  const bLines = nonBlank(plan.map((c) => c.text).join("\n"));
  const verify = {
    parts: parts.length,
    cards: plan.length,
    srcChars: cleanRaw.length,
    cardChars: plan.reduce((a, c) => a + c.chars, 0),
    srcLines: aLines.length,
    cardLines: bLines.length,
    lossless: aLines.length === bLines.length && aLines.every((l, i) => l === bLines[i]),
  };

  if (!apply) {
    return { ok: true, dryRun: true, kind, dir: dirRel, from: rel, cards: plan.length, verify,
      sample: plan.slice(0, 5).map((c) => c.key),
      note: "这是**预览**（没有写任何东西）。★ 原文件**不会被删**，它会作为迁移前的快照留着。" };
  }

  let written = 0;
  for (const c of plan) {
    const r = writeCard(mBaseS, dirRel, c.key, c.text, { kind });
    if (r.ok !== true) return { ok: false, reason: `写卡片 ${c.key} 失败：${r.reason}`, written, dir: dirRel };
    written++;
  }

  const idx = writeCardIndex(mBaseS, dirRel, kind === "decisions" ? "关键决策" : kind === "lessons" ? "经验与教训" : "目标树", {});

  {
    let reg;
    try {
      reg = registerCardDirInManifest(root, info, kind, dirRel);
    } catch (e) {

      reg = { ok: false, reason: String(e?.message ?? e) };
    }
    if (reg?.ok !== true) {
      return {
        ok: false,
        partial: true,
        reason:
          `卡片已写 **${written} 张**（在 \`${dirRel}/\`），但**清单登记失败** ⇒ 它们**还不是读取来源**。` +
          `原因：${String(reg?.reason ?? "未给原因").slice(0, 200)}` +
          `\n★ 已写出的卡片**保留**（没有回滚）；修好权限/占用问题后**直接重试**即可（登记是幂等的）。` +
          `\n★ 也可人工在清单里加 \`${kind}Dir: "${dirRel}"\`。`,
        written,
        dir: dirRel,
        verify,
        manifestWrite: { ok: false, reason: reg?.reason ?? null },
      };
    }
  }
  return { ok: true, dryRun: false, kind, dir: dirRel, from: rel, written, cards: plan.length, verify,
    index: idx.ok === true ? { path: idx.path, count: idx.count } : { error: idx.reason },
    note: `已拆成 ${written} 张卡片（在 \`${dirRel}/\`），并生成了索引表 \`${dirRel}/INDEX.md\`。★ **原文件 \`${rel}\` 原样留着**（迁移前快照）—— 确认无误后你可以自己删，我不替你删。` };
}

export function splitIntoCardParts(raw, kind) {
  const rawStr = typeof raw === "string" ? raw : "";
  const src = readFingerprint3(rawStr).ok ? applyFingerprint3(rawStr, undefined, { strip: true }).text : rawStr;
  const lines = src.split(/\r?\n/);
  const re =
    kind === "decisions"
      ? /^##\s*D(\d+)(?![\dA-Za-z])/
      : kind === "lessons"
        ? /^##\s*(经验|教训)\s+([LE]\d+)(?![\dA-Za-z])/i
        : /^##\s*目标\s+([A-Za-z0-9._-]+)/;
  const starts = [];
  let inFence = false;
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    const m = re.exec(l);
    if (m !== null) {
      const key = kind === "lessons" ? m[2] : kind === "decisions" ? `D${m[1]}` : m[1];

      starts.push({ key, line: i, lineNo: i + 1 });
    }
  });
  if (starts.length === 0) return [];
  const parts = [];

  for (let i = 0; i < starts.length; i++) {
    const from = starts[i].line;
    const to = i + 1 < starts.length ? starts[i + 1].line : lines.length;
    let text = lines.slice(from, to).join("\n").replace(/\s+$/, "");
    if (i === 0 && starts[0].line > 0) {
      const intro = lines.slice(0, starts[0].line).join("\n").replace(/\s+$/, "");
      if (intro.trim() !== "") text = `${intro}\n\n${text}`;
    }
    parts.push({ key: starts[i].key, text, lineNo: starts[i].lineNo });
  }
  return parts;
}

export function registerCardDirInManifest(root, info, kind, dirRel) {
  const cur = readManifest(root) ?? {};
  const field = kind === "decisions" ? "decisionsDir" : kind === "lessons" ? "lessonsDir" : "goalsDir";

  if (typeof cur[field] === "string" && cur[field] !== "") {
    return { ok: true, skipped: true, reason: `\`${field}\` 已登记为 \`${cur[field]}\`` };
  }
  const next = { ...cur, [field]: dirRel };

  const w = writeManifestSynced(root, next);
  if (w?.ok !== true) {
    return { ok: false, reason: w?.reason ?? "清单写入失败（未给原因）" };
  }
  return { ok: true, skipped: false, mirror: w.mirror };
}

export function sliceEntryByKey(raw, key) {
  const rawStr = typeof raw === "string" ? raw : "";
  const src = readFingerprint3(rawStr).ok ? applyFingerprint3(rawStr, undefined, { strip: true }).text : rawStr;
  const lines = src.split(/\r?\n/);
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  let matcher;
  const mD = /^D(\d+)$/i.exec(key);
  const mL = /^([LE])(\d+)$/i.exec(key);
  const mG = /^g([A-Za-z0-9._-]+)$/i.exec(key);
  if (mD !== null) {

    matcher = new RegExp(`^##\\s*D${esc(mD[1])}(?![\\dA-Za-z])`);
  } else if (mL !== null) {
    const word = mL[1].toUpperCase() === "L" ? "教训" : "经验";
    matcher = new RegExp(`^##\\s*${word}\\s+${mL[1]}${esc(mL[2])}(?![\\dA-Za-z])`, "i");
  } else if (mG !== null) {

    matcher = new RegExp(`^##\\s*目标\\s+${esc(key)}(?![A-Za-z0-9._-])`);
  } else {
    matcher = new RegExp(`^#{2,4}\\s*.*${esc(key)}`);
  }

  let start = -1;
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && matcher.test(lines[i])) {
      start = i;
      break;
    }
  }
  if (start < 0) return undefined;
  const level = (/^(#{2,4})/.exec(lines[start])?.[1] ?? "##").length;

  let end = lines.length;
  inFence = false;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const hm = /^(#{2,4})\s/.exec(lines[i]);
    if (hm !== null && hm[1].length <= level) { end = i; break; }
  }
  while (
    end > start + 1 &&
    (lines[end - 1].trim() === "" ||
      /^\s*\[(?:dsh-fp-link|ledger-fp-link)\]:\s*(?:dsh-ledger-fp|ledger-memory-fp)\b/.test(lines[end - 1]) ||
      /^\s*<!--\s*(?:dsh-ledger-fp|ledger-memory-fp):[\s\S]*?-->\s*$/.test(lines[end - 1]))
  ) {
    end -= 1;
  }
  const cleanHead = lines[start].replace(/\s*<!--\s*(?:dsh-id|ledger-id):[^>]*-->\s*$/, "").trim();
  const slicedLines = lines.slice(start, end);
  if (slicedLines.length > 0) {
    slicedLines[0] = slicedLines[0].replace(/\s*<!--\s*(?:dsh-id|ledger-id):[^>]*-->\s*$/, "");
  }
  const text = slicedLines.join("\n").replace(/\s+$/, "");
  return { heading: cleanHead, startLine: start + 1, endLine: end, text };
}

export function entryTocOf(raw, limit = 120) {
  const lines = (typeof raw === "string" ? raw : "").split(/\r?\n/);
  const heads = [];
  let all = 0;
  let inFence = false;
  for (const l of lines) {
    if (/^\s*(```|~~~)/.test(l)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^#{2,4}\s/.test(l)) {
      all += 1;
      if (heads.length < limit) heads.push(l.replace(/\s*<!--\s*(?:dsh-id|ledger-id):[^>]*-->\s*$/, "").trim());
    }
  }
  return {
    count: all,
    shown: Math.min(heads.length, limit),
    entries: heads.slice(0, limit),
    ...(all > limit ? { more: `另有 ${all - limit} 条未列出` } : {}),
  };
}
