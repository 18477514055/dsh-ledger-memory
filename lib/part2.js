import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { detectManifestRel, MANIFEST_REL_CANDIDATES } from "./daemon-bridge.js";
import { inCrossProject } from './project-access.js';
import { clipField, readRecoveryL1, recoveryLogDir, recoveryScope, RECOVERY_CHECK } from './recovery-state.js';
import { temporaryHistoryFilter } from './temporary-items.js';

import {
  archiveStamp,
  countLines,
  ensureDir,
  fail,
  isAbsoluteAnywhere,
  isUnder,
  isUnderReal,
  lossless,
  memoryBaseOf,
  readTextSafe,

  realpathOf,
  refuseIfMemoryRootUnsafe,
  stamp,
  stampSec,
  toGitRel,
  writeFileAtomic,
} from "./base.js";
import { AUDIT_KIND_GOALS, AUDIT_KIND_LESSONS, AUDIT_KIND_PRINCIPLE, CANDIDATE_RE, CAPSULE_ARTIFACT_MAX, CAPSULE_ERROR_CHARS, CAPSULE_MAX_CHARS, CAPSULE_USER_MSG_CHARS, CAPSULE_USER_MSG_MAX, CONFORMANCE, CONTAINER_CACHE_TTL_MS, CONTAINER_MARKERS, CONTAINER_MIN_SUBDIRS, CONTAINER_SCAN_DEPTH, CONTAINER_SCAN_FANOUT, DEFAULT_GOALS_NAME, DEFAULT_HANDOFF_DIR, DEFAULT_JOURNAL_NAME, DEFAULT_LESSONS_NAME, DEFAULT_NOTES_DIR, DEFAULT_PRINCIPLES_NAME, EXPERIENCE_KINDS, GOAL_RENDER_MAX, GOAL_STATUSES, GOAL_STATUS_LABEL, HANDOFF_DIR_CANDIDATES, L2_READ_SPEC, L2_TOUCHED_SPEC, LESSON_KINDS, LESSON_TYPES, LOG_ENTRY_RE, LOG_FLUSH_DEBOUNCE_MS, LOG_LEVEL_FILES, LOG_LEVEL_NAMES, LOG_SHARD_MAX_BYTES, LOG_SHARD_MAX_COUNT, logicalLogName, shardName, MANIFEST_REL, NOTE_BAD_CHARS_RE, NOTE_DIR_CANDIDATES, NOT_A_SUBPROJECT_RE, OK_SCHEMA, PRINCIPLE_AUTH_TTL_MS, PRINCIPLE_GRANT_TOOL, protocolGapOf, ROOT_PARAM, SETTINGS_PREFIX, SETTING_GROUPS, SETTING_SPECS, USER_MSG_MAX_CHARS, USER_MSG_SOURCE_KIND, bumpSettingsBroadcast, containerCache, name, setActiveSettings } from "./defs.js";
import { activeLockFor, bumpRevision, autoFullPct, capsuleDirRel, capsuleErrorMaxOf, capsuleUserMsgMaxOf, countChildDirs, currentSettings, normalizeSettings, numOf, persistCapsuleMemory, precedenceFromManifest, precedenceValue, sessionTag, settingDefaults, settingsOf, trimErrorsInPlace, trimUserMessagesInPlace, userMsgArchiveRel } from "./part1.js";
import { headOf, renderInjectionBody, renderResult, rootFromExec, settingsBroadcastSeqOf } from "./part3.js";
import { appendAudit, cardModeOf, readKindRaw, removeKindCard, writeKindCard } from "./part4.js";

import { EXT_MODES, EXT_MODE_KEYS, createExtension, deleteExtension, listExtensions, updateExtension } from "./part8.js";

import { writeManifestSynced } from "./manifest-mirror.js";

import { ignoreStateOf, v3ConformanceGaps } from "./v3-conformance.js";
import { applyFingerprint3, encodeKey, projectOf, readFingerprint3 } from "./fingerprint.js";
import { backupBeforeWrite } from "./backup.js";
import { checkedBody } from "./work-storage.js";

export function spliceSingleFileEntry(rawText, startRe, nextRe, replacement, defaultKind) {
  const r3 = readFingerprint3(rawText);
  const clean = r3.ok ? applyFingerprint3(rawText, undefined, { strip: true }).text : rawText;
  const lines = clean.split(/\r?\n/);
  let startIdx = -1;
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*(```|~~~)/.test(lines[i])) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && startRe.test(lines[i])) {
      startIdx = i;
      break;
    }
  }
  if (startIdx < 0) return { matched: false, text: rawText, fpId: r3.ok ? r3.id : undefined };
  let endIdx = lines.length;
  inFence = false;
  for (let j = startIdx + 1; j < lines.length; j += 1) {
    if (/^\s*(```|~~~)/.test(lines[j])) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && nextRe.test(lines[j])) {
      endIdx = j;
      break;
    }
  }
  const repLines = typeof replacement === "string" && replacement !== "" ? [replacement.replace(/\n$/, "")] : [];
  const nextLines = [...lines.slice(0, startIdx), ...repLines, ...lines.slice(endIdx)];
  let nextBody = nextLines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "");
  if (nextBody !== "") nextBody += "\n";
  const fpId =
    r3.ok && (r3.id?.kind ?? defaultKind) !== undefined && typeof r3.id?.project === "string" && r3.id.project !== ""
      ? { kind: defaultKind ?? r3.id.kind, project: r3.id.project, key: "-" }
      : undefined;
  return {
    matched: true,
    text: fpId !== undefined ? applyFingerprint3(nextBody, fpId).text : nextBody,
    fpId: r3.ok ? (fpId ?? r3.id) : undefined,
  };
}

function splitDocHead(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const firstIdx = lines.findIndex((x) => x.trim() !== "");
  if (firstIdx < 0 || !/^#\s+\S/.test(lines[firstIdx])) {
    return { head: [], rest: lines, hadH1: false };
  }
  let i = firstIdx + 1;
  while (i < lines.length) {
    const t = lines[i].trim();
    if (t === "" || t.startsWith(">")) { i += 1; continue; }
    break;
  }
  return { head: lines.slice(firstIdx, i), rest: lines.slice(i), hadH1: true };
}

export function stripDuplicatePreamble(body, existing) {
  const b = typeof body === "string" ? body : "";
  const e = typeof existing === "string" ? existing : "";
  if (b.trim() === "" || e.trim() === "") return b;

  const bHead = splitDocHead(b);
  const eHead = splitDocHead(e);

  if (!bHead.hadH1 || !eHead.hadH1) return b;
  const bH1 = bHead.head.find((x) => x.trim() !== "");
  const eH1 = eHead.head.find((x) => x.trim() !== "");
  if (bH1 === undefined || eH1 === undefined || bH1 !== eH1) return b;

  const bQuote = bHead.head.filter((x) => x.trim().startsWith(">"));
  const headIsDuplicate = bQuote.every((q) => e.includes(q.trim()));

  let cores = bHead.rest;
  let strippedCore = false;

  const existCore = eHead.rest.join("\n").replace(/\s+$/, "");
  const bodyCore = cores.join("\n").replace(/\s+$/, "");
  const existCoreLines = existCore.split(/\r?\n/).filter((x) => x.trim() !== "");
  if (existCoreLines.length >= 3 && bodyCore.startsWith(existCore)) {
    cores = bodyCore.slice(existCore.length).split(/\r?\n/);
    strippedCore = true;
  }

  if (!headIsDuplicate && !strippedCore) return b;

  const out = (headIsDuplicate ? [] : bHead.head).concat(cores);
  while (out.length > 0 && out[0].trim() === "") out.shift();
  return out.join("\n");
}

export function writePrinciples(root, { content, mode, authorizedBy, exec, tag } = {}) {
  const info = inspect(root);

  const unsafePr = refuseIfMemoryRootUnsafe(info);
  if (unsafePr !== undefined) return unsafePr;
  let relPath = info.principlesRel;

  if (relPath === undefined && String(authorizedBy ?? "").trim() === "") {
    return {
      ok: false,
      reason: "写根本原则必须带用户授权（authorizedBy）。这次没有 ⇒ 一个字节都没写。",
      refused: true,
      hint: "ledger_propose_principle",
    };
  }
  const needRegisterPr = relPath === undefined;
  if (relPath === undefined) {
    if (
      (typeof info?.manifest?.principles === "string" && info.manifest.principles !== "") ||
      (Array.isArray(info?.unsafePaths) && info.unsafePaths.some((u) => u?.field === "principles"))
    ) {
      const unsafePrPath = refuseIfMemoryRootUnsafe(info, ["principles"]);
      if (unsafePrPath !== undefined) return unsafePrPath;
    }
    relPath = DEFAULT_PRINCIPLES_NAME;
  }

  const memBase = memoryBaseOf(info, root);
  const abs = path.resolve(memBase, relPath);
  const realPr = isUnderReal(memBase, abs);
  if (!realPr.ok) {
    return {
      ok: false,
      refused: true,
      nothingWritten: true,
      unsafeManifestPath: { field: "principles", value: relPath, why: realPr.why },
      reason: `拒绝写入：原则文件路径 \`${relPath}\` 越出了记忆根边界（${realPr.why}）—— 一个字节都没写。`,
    };
  }

  const rawExisting = readTextSafe(abs) ?? "";
  const r3P = readFingerprint3(rawExisting);
  const existing = r3P.ok ? applyFingerprint3(rawExisting, undefined, { strip: true }).text.replace(/\s+$/, "") : rawExisting;
  const rawBody = typeof content === "string" ? content : "";
  const r3In = readFingerprint3(rawBody);
  const body = r3In.ok ? applyFingerprint3(rawBody, undefined, { strip: true }).text.replace(/\s+$/, "") : rawBody;
  const m = mode === "append" && existing.trim() !== "" ? "append" : mode === "replace" ? "replace" : "append";

  const bodyForAppend = m === "append" ? stripDuplicatePreamble(body, existing) : body;
  const nextBody = m === "append" && existing.trim() !== "" ? `${existing.replace(/\s+$/, "")}\n\n${bodyForAppend.replace(/\s+$/, "")}\n` : `${bodyForAppend.replace(/\s+$/, "")}\n`;
  const rawFpP = r3P.ok
    ? { kind: "principles", project: r3P.id.project ?? projectOf(root), key: "-" }
    : r3In.ok
      ? { project: projectOf(root) ?? r3In.id.project }
      : undefined;
  const fpIdP =
    rawFpP !== undefined
      ? { kind: rawFpP.kind ?? "principles", project: rawFpP.project ?? projectOf(root), key: rawFpP.key ?? "-" }
      : undefined;
  const next = fpIdP !== undefined && fpIdP.project !== undefined ? applyFingerprint3(nextBody, fpIdP).text : nextBody;

  const b = backupBeforeWrite({ memBase, rel: relPath, prevText: rawExisting, forceHot: true });
  const _w = writeFileAtomic(abs, next);
  if (_w.ok !== true) return { ok: false, target: "principles", path: abs, reason: String(_w.reason ?? "原子写失败") };
  if (needRegisterPr) {

    try {
      registerPrinciplesInManifest(root, info, relPath);
    } catch {

    }
  }

  const rec = {
    kind: AUDIT_KIND_PRINCIPLE,
    tag: tag ?? "(无编号)",
    target: "principles",
    mode: m,
    relPath,
    lines: countLines(nextBody),
    sessionId: String(exec?.agent?.session?.header?.id ?? ""),
    authorizedBy: String(authorizedBy ?? "unknown"),
  };
  let audit;
  try {
    audit = appendAudit(root, info, rec);
  } catch {

  }
  return {
    ok: true,
    target: "principles",
    mode: m,
    relPath,
    lines: rec.lines,
    authorizedBy: rec.authorizedBy,
    ...(b?.ok === true ? { backup: b.rel } : {}),
    ...(b?.ok === true || b?.skipped === true ? {} : { backupFailed: b?.reason ?? "未知" }),
    ...(audit === undefined ? {} : { auditRel: audit.relative }),
  };
}

export function proposePrinciple(state, sid, proposal) {
  const key = String(sid);
  const list = state.principleProposals.get(key) ?? [];
  const rec = {
    id: `p${Date.now()}-${list.length + 1}`,
    at: Date.now(),
    op: proposal.op,
    text: proposal.text,
    reason: proposal.reason,
    proposedBy: proposal.proposedBy,
  };
  list.push(rec);

  while (list.length > 8) list.shift();
  state.principleProposals.set(key, list);
  return rec;
}

export function principleProposalOf(state, sid, id) {
  const list = state.principleProposals.get(String(sid)) ?? [];
  if (id === undefined) return list.length === 0 ? undefined : list[list.length - 1];
  return list.find((x) => x.id === id);
}

export function consumePrincipleProposal(state, sid, id) {
  const key = String(sid);
  const list = state.principleProposals.get(key) ?? [];
  const next = list.filter((x) => x.id !== id);
  state.principleProposals.set(key, next);
}

export function pendingProposals(state, sid) {
  return state.principleProposals.get(String(sid)) ?? [];
}

export function describeProposal(p, index) {
  const ageMs = Date.now() - p.at;
  const ageMin = Math.max(0, Math.round(ageMs / 60000));
  const expired = ageMs > PRINCIPLE_AUTH_TTL_MS;
  const opLabel = p.op === "add" ? "追加" : p.op === "remove" ? "删除" : "整份替换";
  const oneLine = String(p.text ?? "").replace(/\s+/g, " ").trim();
  const excerpt = oneLine.length > 72 ? `${oneLine.slice(0, 72)}…` : oneLine;
  return (
    `- **#${index + 1}** \`${p.id}\`　［${opLabel}］　${ageMin} 分钟前` +
    (expired
      ? `　⚠️ **已失效**（超过 ${Math.round(PRINCIPLE_AUTH_TTL_MS / 60000)} 分钟，approve 会被拒）`
      : "") +
    `\n  > ${excerpt === "" ? "(空)" : excerpt}` +
    (p.reason === undefined || p.reason === "" ? "" : `\n  > 理由：${p.reason}`)
  );
}

export function findPendingProposal(list, token) {
  const t = String(token ?? "").trim();
  if (list.length === 0) {
    return {
      err:
        "**现在没有待批准的原则提议。**\n\n" +
        "★ 两种可能：① 模型还没提议过；② 提议是**内存态**，**插件重启后就没了** —— " +
        "这种情况让模型重新提议一次即可（提议不写任何文件，重提没有代价）。",
    };
  }
  if (t === "") return { p: list[list.length - 1], how: "latest" };

  const asIndex = /^#?(\d+)$/.exec(t);
  if (asIndex !== null) {
    const idx = Number(asIndex[1]);
    if (idx >= 1 && idx <= list.length) return { p: list[idx - 1], how: "index" };
    return {
      err: `序号 \`#${idx}\` 超出范围 —— 现在只有 ${list.length} 条待批准（用 \`/ledger principles pending\` 看清单）。`,
    };
  }

  const exact = list.filter((x) => x.id === t);
  if (exact.length === 1) return { p: exact[0], how: "id" };

  const prefix = list.filter((x) => x.id.startsWith(t));
  if (prefix.length === 1) return { p: prefix[0], how: "prefix" };
  if (prefix.length > 1) {
    return {
      err:
        `\`${t}\` 匹配到 **${prefix.length}** 条提议 —— **不替你挑**。请给更完整的 id：\n` +
        prefix.map((p, i) => `  · \`${p.id}\`${i === 0 ? "" : ""}`).join("\n"),
      ambiguous: true,
    };
  }
  return {
    err:
      `找不到 id 为 \`${t}\` 的待批准提议。\n` +
      "用 `/ledger principles pending` 看现有清单（若清单是空的，见那里的说明）。",
  };
}

export function applyPrincipleProposal(root, state, sid, proposalId, authorizedBy, exec) {
  const p = principleProposalOf(state, sid, proposalId);
  if (p === undefined) {
    return { ok: false, reason: "找不到那条待授权的提议（可能已被写入或被新提议覆盖）。" };
  }

  if (Date.now() - p.at > PRINCIPLE_AUTH_TTL_MS) {
    consumePrincipleProposal(state, sid, p.id);
    return {
      ok: false,
      reason:
        `那条提议已放置超过 ${Math.round(PRINCIPLE_AUTH_TTL_MS / 60000)} 分钟，授权已失效 —— ` +
        "请让模型重新提议一次（宁可多问一次，也不留下一扇常开的门）。",
      expired: true,
    };
  }
  const info = inspect(root);
  const rel = info.principlesRel;

  let content = "";
  let mode = "append";
  if (p.op === "add") {
    content = p.text;
    mode = "append";
  } else if (p.op === "replace") {
    content = p.text;
    mode = "replace";
  } else if (p.op === "remove") {

    const rawExisting =
      readTextSafe(rel === undefined ? "" : path.resolve(memoryBaseOf(info, root), rel)) ?? "";
    const r3Rm = readFingerprint3(rawExisting);
    const existing = r3Rm.ok ? applyFingerprint3(rawExisting, undefined, { strip: true }).text : rawExisting;
    const needle = String(p.text ?? "").trim();
    if (needle === "" || !existing.includes(needle)) {
      return {
        ok: false,
        reason:
          "要删除的那段**在文件里找不到**（逐字匹配失败）⇒ 一个字节都没写。" +
          "★ 这是刻意的：删不到就报错，**绝不猜**（猜着删 = 可能删掉用户别的原则）。",
        notFound: true,
      };
    }
    content = existing.split(needle).join("").replace(/\n{3,}/g, "\n\n");
    mode = "replace";
  } else {
    return { ok: false, reason: `不认识的提议类型：${String(p.op)}` };
  }

  const r = writePrinciples(root, { content, mode, authorizedBy, exec, tag: p.proposedBy });
  if (r.ok === true) consumePrincipleProposal(state, sid, p.id);
  return r;
}

export function principleGrantOf(state, sid) {
  const key = String(sid);
  const g = state.principleGrants?.get(key);
  if (g === undefined) return undefined;

  if (Date.now() - g.at > PRINCIPLE_AUTH_TTL_MS) {
    state.principleGrants.delete(key);
    return undefined;
  }
  return g;
}

export function consumePrincipleGrant(state, sid) {
  state.principleGrants?.delete(String(sid));
}

export function kindsOfType(type) {
  return type === "经验" ? EXPERIENCE_KINDS : LESSON_KINDS;
}

export function idPrefixOfType(type) {
  return type === "经验" ? "E" : "L";
}

function stripCardFpAndFences(text) {
  const src = typeof text === "string" ? text.replace(/^\uFEFF/, "") : "";
  const rawLines = src.split(/\r?\n/);
  const cleaned = [];
  let inFence = false;
  let i = 0;
  while (i < rawLines.length) {
    const ln = rawLines[i];
    if (!inFence && ln.trim() === "---") {
      let endFm = -1;
      let hasFp = false;
      for (let j = i + 1; j < Math.min(rawLines.length, i + 15); j += 1) {
        const trimmed = rawLines[j].trimStart();
        if (trimmed.startsWith("dsh-fp-front:") || trimmed.startsWith("ledger-fp-front:")) hasFp = true;
        if (rawLines[j].trim() === "---") { endFm = j; break; }
      }
      if (hasFp && endFm !== -1) {
        i = endFm + 1;
        continue;
      }
    }
    if (/^\s*(```|~~~)/.test(ln)) {
      inFence = !inFence;
      i += 1;
      continue;
    }
    if (inFence) {
      i += 1;
      continue;
    }
    if (/^\[(?:dsh-fp-link|ledger-fp-link)\]:\s*(?:dsh-ledger-fp|ledger-memory-fp)\b/.test(ln)) {
      i += 1;
      continue;
    }
    const stripped = ln
      .replace(/\s*<!--\s*(?:dsh-id|ledger-id):[^>]*-->\s*$/, "")
      .replace(/<!--\s*(?:dsh-ledger-fp|ledger-memory-fp):[\s\S]*?-->/g, "");
    cleaned.push(stripped);
    i += 1;
  }
  return cleaned.join("\n");
}

export function parseLessonEntries(text) {
  const cleanText = stripCardFpAndFences(text);
  const out = [];
  const re = /^##\s*(经验|教训)\s+(\S+)\s*(?:[·|]\s*([^\n]*))?$/gm;
  const marks = [];
  let m;
  while ((m = re.exec(cleanText)) !== null) {
    marks.push({
      type: m[1],
      id: m[2],
      kind: (m[3] ?? "").trim(),
      index: m.index,
      len: m[0].length,
    });
  }
  for (let i = 0; i < marks.length; i += 1) {
    const body = cleanText.slice(marks[i].index + marks[i].len, i + 1 < marks.length ? marks[i + 1].index : cleanText.length);
    const field = (name) => {
      const r = new RegExp(`^-\\s*${name}\\s*[:：]\\s*(.*)$`, "m");
      const x = r.exec(body);
      return x === null ? "" : x[1].trim();
    };
    const listField = (name) => {
      const r = new RegExp(`^-\\s*${name}\\s*[:：]\\s*(.*)$`, "gm");
      const vals = [];
      let x;
      while ((x = r.exec(body)) !== null) vals.push(x[1].trim());
      return vals;
    };
    out.push({
      type: marks[i].type,
      id: marks[i].id,
      kind: marks[i].kind,
      title: field("标题"),
      symptom: field("现象"),
      cause: field("根因"),
      fix: field("正解"),

      source: field("出处"),
      scope: field("适用范围"),
      files: listField("相关文件"),
      at: field("时间"),
    });
  }
  return out;
}

export function renderLessonEntry(e) {
  const oneLine = (v) => String(v ?? "").replace(/\s*\r?\n\s*/g, " ").trim();
  const type = e.type === "经验" ? "经验" : "教训";
  const out = [`## ${type} ${oneLine(e.id)} · ${oneLine(e.kind)}`];
  out.push(`- 标题: ${oneLine(e.title)}`);

  if (oneLine(e.symptom) !== "") out.push(`- 现象: ${oneLine(e.symptom)}`);
  if (oneLine(e.cause) !== "") out.push(`- 根因: ${oneLine(e.cause)}`);
  if (e.source !== undefined && oneLine(e.source) !== "") out.push(`- 出处: ${oneLine(e.source)}`);
  if (oneLine(e.fix) !== "") out.push(`- 正解: ${oneLine(e.fix)}`);
  if (oneLine(e.scope) !== "") out.push(`- 适用范围: ${oneLine(e.scope)}`);
  for (const f of e.files ?? []) if (oneLine(f) !== "") out.push(`- 相关文件: ${oneLine(f)}`);
  if (oneLine(e.at) !== "") out.push(`- 时间: ${oneLine(e.at)}`);
  return out.join("\n") + "\n";
}

export function parseGoalCards(text) {
  const src = stripCardFpAndFences(text);
  const lines = src.split(/\r?\n/);
  const cards = [];
  let cur;
  const push = () => {
    if (cur !== undefined) cards.push(cur);
  };
  for (const ln of lines) {
    const m = /^##\s*目标\s+([A-Za-z0-9._-]+)\s*(?:[·|]\s*(.*))?$/.exec(ln);
    if (m !== null) {
      push();
      cur = { id: m[1], status: undefined, parent: undefined, title: "", kr: [], lessons: [], updatedAt: undefined };
      const st = (m[2] ?? "").trim();

      for (const [k, label] of Object.entries(GOAL_STATUS_LABEL)) {
        if (st === k || (st !== "" && st.includes(label))) {
          cur.status = k;
          break;
        }
      }
      continue;
    }
    if (cur === undefined) continue;

    const f = /^-\s*(parent|title|status|更新于|updated)\s*[:：]\s*(.*)$/.exec(ln);
    if (f !== null) {
      const v = f[2].trim();
      if (f[1] === "parent") cur.parent = v === "" || v === "-" || v === "无" ? null : v;
      else if (f[1] === "title") cur.title = v;
      else if (f[1] === "更新于" || f[1] === "updated") cur.updatedAt = v === "" ? undefined : v;
      else if (v !== "") {
        for (const [k, label] of Object.entries(GOAL_STATUS_LABEL)) {
          if (v === k || v.includes(label)) { cur.status = k; break; }
        }
      }
      continue;
    }
    const g = /^-\s*(关键结果|教训)\s*[:：]\s*(.*)$/.exec(ln);
    if (g !== null) {
      (g[1] === "教训" ? cur.lessons : cur.kr).push(g[2].trim());
      continue;
    }

    if (/^\s+\S/.test(ln)) {
      const last = cur.lessons.length > 0 ? cur.lessons : cur.kr;
      if (last.length > 0) last[last.length - 1] += ` ${ln.trim()}`;
    }
  }
  push();

  for (const c of cards) if (c.status === undefined) c.status = "active";

  for (const c of cards) if (c.title === "") c.title = c.id;
  return cards;
}

export function buildGoalTree(cards) {
  const list = Array.isArray(cards) ? cards : [];
  const byId = new Map(list.map((c) => [c.id, c]));
  const issues = [];
  const childrenOf = new Map();
  const roots = [];
  for (const c of list) {
    if (c.parent === null || c.parent === undefined) {
      roots.push(c.id);
      continue;
    }
    if (!byId.has(c.parent)) {
      issues.push(`「${c.id}」的 parent=「${c.parent}」**不存在** ⇒ 先按树根处理`);
      roots.push(c.id);
      continue;
    }
    const arr = childrenOf.get(c.parent) ?? [];
    arr.push(c.id);
    childrenOf.set(c.parent, arr);
  }

  const color = new Map();
  const cycle = new Set();
  const walk = (id) => {
    const st = color.get(id);
    if (st === 1) { cycle.add(id); return; }
    if (st === 2) return;
    color.set(id, 1);
    for (const kid of childrenOf.get(id) ?? []) walk(kid);
    color.set(id, 2);
  };
  for (const c of list) walk(c.id);
  for (const id of cycle) issues.push(`「${id}」处在**环**里（父子互相指）⇒ 树不完整`);
  return { cards: list, byId, childrenOf, roots, issues };
}

export function goalWeightBasis(card, scope) {
  const why = [];
  let score = 50;
  if (card.status === "root") { score = 100; why.push("根本目标 ⇒ 基准 100"); }
  else if (card.status === "active") { score = 85; why.push("进行中 ⇒ 基准 85"); }
  else if (card.status === "paused") { score = 55; why.push("搁置 ⇒ 基准 55"); }
  else if (card.status === "done") { score = 45; why.push("已完成 ⇒ 基准 45（再按相对时间下降）"); }
  else if (card.status === "dropped") { score = 30; why.push("已放弃 ⇒ 基准 30（但教训要留）"); }

  if (card.lessons.length > 0) { score += 10; why.push(`带 ${card.lessons.length} 条教训 ⇒ +10`); }

  if (
    (card.status === "done" || card.status === "dropped") &&
    Array.isArray(scope?.doneTimes)
  ) {
    const t = goalStampMs(card.updatedAt);

    const times = scope.doneTimes;
    const n = times.length;
    if (t === undefined) {
      why.push("★ 没有 `更新于` 字段（老格式或手写）⇒ **不衰减**（不知道就不惩罚）");
    } else if (n < 2) {
      why.push("本树只有这一张已收尾的卡 ⇒ **无相对可比对象**，不衰减");
    } else {
      const newer = times.filter((x) => x > t).length;
      const cut = Math.round((newer / (n - 1)) * 15);
      if (cut > 0) {
        score -= cut;
        why.push(`收尾时间在本树里排第 ${n - newer}/${n} 新 ⇒ −${cut}（相对序，不是绝对时长）`);
      } else {
        why.push("收尾时间是本树里最新的一批 ⇒ 不衰减");
      }
    }
  }

  return { score, why };
}

export function goalStampMs(text) {
  if (typeof text !== "string") return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(text.trim());
  if (m === null) return undefined;
  const d = new Date(
    Number(m[1]), Number(m[2]) - 1, Number(m[3]),
    m[4] === undefined ? 0 : Number(m[4]),
    m[5] === undefined ? 0 : Number(m[5])
  );
  const t = d.getTime();
  return Number.isFinite(t) ? t : undefined;
}

export function goalTimeScope(cards, nowMs) {
  const now = typeof nowMs === "number" ? nowMs : Date.now();
  const times = (cards ?? [])
    .filter((c) => c.status === "done" || c.status === "dropped")
    .map((c) => goalStampMs(c.updatedAt))
    .filter((t) => t !== undefined)

    .sort((a, b) => a - b);
  return { nowMs: now, doneTimes: times };
}

export function goalAgeOf(card, nowMs) {
  const t = goalStampMs(card?.updatedAt);
  if (t === undefined) return "更新于：**未知**（老格式没有该字段）";
  const now = typeof nowMs === "number" ? nowMs : Date.now();
  const mins = Math.max(0, Math.round((now - t) / 60000));
  const ago =
    mins < 60
      ? `${mins} 分钟前`
      : mins < 60 * 24
        ? `${Math.round(mins / 60)} 小时前`
        : `${Math.round(mins / (60 * 24))} 天前`;
  return `更新于 ${card.updatedAt}（${ago}）`;
}

export function renderGoalTree(tree) {
  if (tree === undefined || tree.cards.length === 0) return "";

  const nowMs = Date.now();
  const scope = goalTimeScope(tree.cards, nowMs);

  const scored = tree.cards.map((c) => ({ c, ...goalWeightBasis(c, scope) }));
  const top = scored.slice().sort((a, b) => b.score - a.score).slice(0, GOAL_RENDER_MAX);
  const shown = new Set(top.map((x) => x.c.id));
  const fmt = (c, depth) => {
    const pad = "  ".repeat(depth);
    const st = GOAL_STATUS_LABEL[c.status] ?? c.status;
    const out = [`${pad}- **${c.title}**（\`${c.id}\` · ${st} · ${goalAgeOf(c, nowMs)}）`];
    for (const k of c.kr) out.push(`${pad}  - KR: ${k}`);
    for (const l of c.lessons) out.push(`${pad}  - ★ 教训: ${l}`);
    return out.join("\n");
  };
  const lines = [];
  const seen = new Set();
  const walk = (id, depth) => {
    if (seen.has(id) || depth > 6) return;
    seen.add(id);
    const c = tree.byId.get(id);
    if (c === undefined) return;
    if (shown.has(id)) lines.push(fmt(c, depth));
    for (const kid of tree.childrenOf.get(id) ?? []) walk(kid, depth + 1);
  };
  for (const r of tree.roots) walk(r, 0);

  for (const x of top) if (!seen.has(x.c.id)) lines.push(fmt(x.c, 0) + "（⚠️ 没接进树）");
  const issues = tree.issues.length === 0 ? "" : `\n⚠️ **结构问题**：${tree.issues.join("；")}`;
  const more = tree.cards.length > top.length ? `\n（另有 ${tree.cards.length - top.length} 张目标卡未列出 —— 见 \`GOALS.md\`）` : "";
  return `\n### 目标树（**记忆的组织方式** · 非项目根时以台账为准）\n\n${lines.join("\n")}${issues}${more}\n`;
}

export function upsertGoalCard(root, relPath, card, info) {

  const memBaseG = memoryBaseOf(info, root);
  const abs = path.resolve(memBaseG, relPath);
  const realG = isUnderReal(memBaseG, abs);
  if (!realG.ok) return { ok: false, path: abs, reason: `目标文件路径越出了记忆根边界（${realG.why}）` };
  const priorGoal = readTextSafe(abs);
  if (info.ledgerAccessOnly && priorGoal === undefined && fs.existsSync(abs)) return {ok:false,reason:'目标原件未读到，未覆盖。'};
  const existing = priorGoal ?? "";
  if (info.ledgerAccessOnly) checkedBody(info,existing,'goals','-');
  const r3 = readFingerprint3(existing);
  const cleanExisting = r3.ok ? applyFingerprint3(existing, undefined, { strip: true }).text : existing;
  const block = renderGoalCard(card);
  const cards = parseGoalCards(existing);
  const has = cards.some((c) => c.id === card.id);
  const escId = card.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let next;
  if (!has) {
    next = cleanExisting.trim() === "" ? `# 目标树\n\n${block}` : `${cleanExisting.replace(/\s+$/, "")}\n\n${block}`;
  } else {
    const sp = spliceSingleFileEntry(
      cleanExisting,
      new RegExp(`^##\\s*目标\\s+${escId}\\s*(?:[·|].*)?$`),
      /^##\s*目标\s+/,
      block
    );
    next = sp.matched ? sp.text : `${cleanExisting.replace(/\s+$/, "")}\n\n${block}`;
  }
  const pidG = projectOf(root);
  const fpOptG = r3.ok
    ? { fp: { kind: "goals", project: pidG ?? r3.id.project, key: "-" } }
    : pidG !== undefined
      ? { fp: { kind: "goals", project: pidG, key: "-" } }
      : undefined;
  const bkG = backupBeforeWrite({ memBase: memBaseG, rel: relPath, prevText: existing, forceHot: true });
  if (inCrossProject() && !bkG.ok && !bkG.skipped) return {ok:false,reason:'目标备份未核实，未写入目标树。'};
  if (info.ledgerAccessOnly && readTextSafe(abs) !== priorGoal) return {ok:false,reason:'目标原件在备份期间变化，未覆盖。'};
  const _w = writeFileAtomic(abs, next, fpOptG);
  if (_w.ok !== true) return { ok: false, path: abs, reason: String(_w.reason ?? "原子写失败") };
  return {
    ok: true,
    relPath,
    created: !has,
    lines: countLines(next),
    ...(bkG?.ok === true ? { backup: bkG.rel } : {}),
    ...(bkG?.ok === true || bkG?.skipped === true ? {} : { backupFailed: bkG?.reason ?? "未知" }),
  };
}

export function renderGoalCard(card, now) {
  const oneLine = (v) => String(v ?? "").replace(/\s*\r?\n\s*/g, " ").trim();
  const out = [`## 目标 ${oneLine(card.id)} · ${GOAL_STATUS_LABEL[card.status] ?? oneLine(card.status)}`];
  out.push(`- parent: ${card.parent === null || card.parent === undefined ? "-" : oneLine(card.parent)}`);
  out.push(`- title: ${oneLine(card.title)}`);

  out.push(`- 更新于: ${stamp(now instanceof Date ? now : new Date())}`);
  for (const k of card.kr ?? []) if (oneLine(k) !== "") out.push(`- 关键结果: ${oneLine(k)}`);
  for (const l of card.lessons ?? []) if (oneLine(l) !== "") out.push(`- 教训: ${oneLine(l)}`);
  return out.join("\n") + "\n";
}

export function recordGoalsChange(root, info, rec) {
  let rev;
  try {
    rev = bumpRevision(root, rec.sessionId);
  } catch {
    rev = undefined;
  }
  try {
    appendAudit(root, info, {
      kind: AUDIT_KIND_GOALS,
      tag: rec.tag ?? "(无编号)",
      target: "goals",
      mode: rec.op,
      relPath: rec.relPath ?? info.goalsDir ?? info.goalsRel ?? DEFAULT_GOALS_NAME,
      lines: rec.lines ?? 0,
      revision: rev,
      sessionId: rec.sessionId,
    });
  } catch {

  }
  return rev;
}

export function registerGoalsInManifest(root, info, rel) {
  const cur = info?.manifest;
  if (cur === null || typeof cur !== "object") {
    return { ok: false, reason: "拿不到清单对象（info.manifest 不可用）" };
  }

  if (typeof cur.goals === "string" && cur.goals !== "") {
    return { ok: true, skipped: true, reason: `\`goals\` 已登记为 \`${cur.goals}\`` };
  }
  const next = { ...cur, goals: rel };

  const w = writeManifestSynced(root, next);
  if (w?.ok !== true) return { ok: false, reason: w?.reason ?? "清单写入失败（未给原因）" };
  return { ok: true, skipped: false, mirror: w.mirror };
}

export function registerPrinciplesInManifest(root, info, rel) {
  const cur = info?.manifest;
  if (cur === null || typeof cur !== "object") {
    return { ok: false, reason: "拿不到清单对象（info.manifest 不可用）" };
  }
  if (typeof cur.principles === "string" && cur.principles !== "") {
    return { ok: true, skipped: true, reason: `\`principles\` 已登记为 \`${cur.principles}\`` };
  }
  const next = { ...cur, principles: rel };
  const w = writeManifestSynced(root, next);
  if (w?.ok !== true) return { ok: false, reason: w?.reason ?? "清单写入失败（未给原因）" };
  return { ok: true, skipped: false, mirror: w.mirror };
}

export function handoffFileName(now, title) {
  const p = (n) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
  const time = `${p(now.getHours())}${p(now.getMinutes())}`;
  const safe = String(title ?? "")
    .replace(NOTE_BAD_CHARS_RE, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
  return `${date}-${time}-${safe === "" ? "交接" : safe}.md`;
}

export function latestHandoffIn(projectRoot, handoffAbs) {
  if (!isUnderReal(projectRoot, handoffAbs).ok) return undefined;
  let entries;
  try {
    entries = fs.readdirSync(handoffAbs, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const names = entries
    .filter((e) => !e.isSymbolicLink() && e.isFile() && /\.md$/i.test(e.name) && !e.name.startsWith("_"))
    .map((e) => e.name)
    .sort();
  if (names.length === 0) return undefined;
  return toGitRel(projectRoot, path.join(handoffAbs, names[names.length - 1]));
}

export function noteFileName(now, title) {
  const pad = (n) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const slug = String(title ?? "")
    .replace(NOTE_BAD_CHARS_RE, "-")
    .replace(/[\s\u3000]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 80);
  return `${date}-${slug === "" ? "未命名" : slug}.md`;
}

export function renderNote({ title, kind, problem, cause, conclusion, actions, files, related }, stampText) {
  const section = (head, body) =>
    body === undefined || String(body).trim() === "" ? `## ${head}\n\n（未填）\n` : `## ${head}\n\n${String(body).trim()}\n`;
  return (
    `# ${title}\n\n` +
    `> 类型：${kind} ｜ 记录于 ${stampText}\n` +
    `> 这是一份**问题记录**，不是项目台账 —— 它有终点，所以没有"下一步 / 归档"。\n\n` +
    section("现象 / 要解决什么", problem) +
    "\n" +
    section("根因", cause) +
    "\n" +
    section("结论", conclusion) +
    "\n" +
    section("做过什么", actions) +
    "\n" +
    section("涉及的文件", files) +
    "\n" +
    section("相关记录", related)
  );
}

export function findWorkspaceRoot(start, maxUp) {
  const limit = Number.isFinite(maxUp) && maxUp > 0 ? Math.floor(maxUp) : 3;
  let dir = path.resolve(start);
  let best;
  for (let i = 0; i <= limit; i += 1) {

    try {
      if (fs.existsSync(path.join(dir, ".git"))) return dir;
    } catch {

    }
    if (findContainerMarker(dir) !== undefined && countChildDirs(dir) >= CONTAINER_MIN_SUBDIRS) {
      best = dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return best;
}

export function conformanceOf(info) {
  const reasons = [];
  const fixable = [];
  const needsAI = [];

  const notes = [];

  if (info.activeRel === undefined) {
    if (info.manifestBroken !== undefined || (info.unsafePaths?.length ?? 0) > 0) {
      if (info.manifestBroken !== undefined) {
        const file = path.basename(info.manifestPath ?? MANIFEST_REL);
        reasons.push(`指针清单 \`${file}\` 损坏，无法解析（${info.manifestBroken.why ?? info.manifestBroken}）`);
        needsAI.push(`修复 \`${file}\` 的 JSON 语法错误（或从记忆目录内的镜像恢复）`);
      }
      const gaps = v3ConformanceGaps(info, { memoryBaseOf });
      for (const r of gaps.reasons) reasons.push(r);
      for (const x of gaps.fixable) fixable.push(x);
      return {
        verdict: CONFORMANCE.NONCONFORMING,
        reasons,
        fixable,
        needsAI,
        notes,
      };
    }

    const isContainer =
      info.isGitRepo !== true &&
      (info.containerMarker !== undefined || info.nestedRepo !== undefined);
    if (isContainer) {
      return {
        verdict: CONFORMANCE.NONE,
        reasons: [
          "这是**容器工作区**（装着多个项目），不是一个项目本身" +
            (info.containerMarker !== undefined ? `：有标志文件 \`${info.containerMarker}\`` : "") +
            (info.nestedRepo !== undefined ? `：子目录里有仓库 \`${info.nestedRepo}\`` : ""),
        ],
        fixable: [],
        needsAI: [
          "**不要**在这里建台账。若用户想给台账，先问清是哪个**子项目**，" +
            "再在那个子目录里初始化（或给 `ledger_init` 传 `root` 点名它）",
        ],
        notes,
      };
    }

    const deFacto = info.isGitRepo ? findDeFactoLedger(info.projectRoot) : undefined;
    return {
      verdict: CONFORMANCE.NONE,
      reasons: ["这个项目还没有登记台账结构"],
      fixable: [],
      needsAI: ["要由 AI 设计一套结构（用 ledger_init）"],
      notes,
      ...(deFacto === undefined ? {} : { deFacto }),
    };
  }

  if (!info.activeExists) {
    reasons.push(`活跃台账 \`${info.activeRel}\` 读不到`);
    needsAI.push("活跃台账文件缺失，需要重建内容");
  }

  {
    const cmode =
      typeof cardModeOf === "function" ? cardModeOf(info, "decisions") : { card: false };
    if (cmode.card === true) {

      const mBase = memoryBaseOf(info, info.projectRoot);
      const dirAbs = path.resolve(mBase, cmode.dirRel);
      let dirOk = isUnderReal(mBase, dirAbs).ok && fs.existsSync(dirAbs);
      if (dirOk) {
        try {
          dirOk = !fs.lstatSync(dirAbs).isSymbolicLink() && fs.statSync(dirAbs).isDirectory();
        } catch {
          dirOk = false;
        }
      }
      let cards = 0;
      if (dirOk) {
        try {
          cards = fs
            .readdirSync(dirAbs, { withFileTypes: true })
            .filter(
              (e) =>
                !e.isSymbolicLink() &&
                e.isFile() &&
                /\.md$/i.test(e.name) &&
                !/^(?:INDEX|README|SECURITY)\.md$/i.test(e.name)
            ).length;
        } catch {
          cards = 0;
        }
      }
      const hasUnmigratedSingleFile = (() => {
        if (!dirOk || cards > 0 || typeof info.decisionsRel !== "string" || info.decisionsRel === "") return false;
        const legacyAbs = path.resolve(mBase, info.decisionsRel);
        if (!isUnderReal(mBase, legacyAbs).ok || !fs.existsSync(legacyAbs)) return false;
        const raw = readTextSafe(legacyAbs) ?? "";
        return /^\s*##\s+D\d+\b/m.test(raw);
      })();

      if (!dirOk || cards === 0 || hasUnmigratedSingleFile) {
        reasons.push(
          dirOk
            ? hasUnmigratedSingleFile
              ? `卡片目录 \`${cmode.dirRel}\` 里**一张决策卡都没有**，而决策内容还留在旧单文件 \`${info.decisionsRel}\` 里（硬约束之一）`
              : `卡片目录 \`${cmode.dirRel}\` 里**一张决策卡都没有**（硬约束之一）`
            : `清单登记了卡片目录 \`${cmode.dirRel}\`，但**该目录不存在**（硬约束之一）`
        );
        fixable.push(
          dirOk
            ? hasUnmigratedSingleFile
              ? "把旧单文件里的决策切卡搬进卡片目录（`repairConformance` 能直接做）"
              : "往卡片目录里补决策卡"
            : `创建卡片目录 \`${cmode.dirRel}\``
        );
      }
    } else {

      const mBase = memoryBaseOf(info, info.projectRoot);
      const abs =
        info.decisionsRel === undefined ? undefined : path.resolve(mBase, info.decisionsRel);
      const exists = abs !== undefined && isUnderReal(mBase, abs).ok && fs.existsSync(abs);
      if (info.decisionsSource !== "manifest" || !exists) {
        reasons.push(
          info.decisionsRel === undefined
            ? "**没有**独立的关键决策记录（四条硬约束之一）"
            : !exists
              ? `清单登记了关键决策记录 \`${info.decisionsRel}\`，但**该文件不存在**（硬约束之一）`
              : `关键决策记录 \`${info.decisionsRel}\` **没有登记在清单里**，只是按名字猜到的（硬约束之一）`
        );
        fixable.push(
          info.decisionsRel === undefined
            ? "创建一个空的决策记录文件（不覆盖任何已有内容）"
            : exists
              ? `把 \`${info.decisionsRel}\` **登记进清单**（文件已存在，一个字都不动）`
              : `创建一个空的决策记录 \`${info.decisionsRel}\``
        );
      }
    }
  }
  {

    const mBase = memoryBaseOf(info, info.projectRoot);
    const abs =
      info.archiveRel === undefined ? undefined : path.resolve(mBase, info.archiveRel);
    const exists = abs !== undefined && isUnderReal(mBase, abs).ok && fs.existsSync(abs);
    if (info.archiveSource !== "manifest" || !exists) {
      reasons.push(
        info.archiveRel === undefined
          ? "**没有**归档目录（四条硬约束之一）"
          : !exists
            ? `清单登记了归档目录 \`${info.archiveRel}\`，但**该目录不存在**（硬约束之一）`
            : `归档目录 \`${info.archiveRel}\` **没有登记在清单里**，只是按名字猜到的（硬约束之一）`
      );
      fixable.push(
        info.archiveRel === undefined
          ? "创建归档目录（只追加不删除）"
          : exists
            ? `把 \`${info.archiveRel}\` **登记进清单**（目录已存在，不动它）`
            : `创建归档目录 \`${info.archiveRel}\``
      );
    }
  }
  if (info.overThreshold) {
    reasons.push(
      `活跃台账 ${info.activeLines} 行，**超过自己声明的上限** ${info.maxActiveLines} 行`
    );
    needsAI.push(
      `台账超限 ${info.activeLines - info.maxActiveLines} 行，需要 AI 挑最旧的已完成条目 ` +
        "用 ledger_archive 移进归档（插件不替它决定删什么）"
    );
  }

  {
    const gaps = v3ConformanceGaps(info, { memoryBaseOf });
    for (const r of gaps.reasons) reasons.push(r);
    for (const x of gaps.fixable) fixable.push(x);
  }

  if (info.manifest?.revision === undefined) {

    notes.push("清单缺 `revision` 字段（多会话写入保护靠它判新旧）—— **下次写台账会自动补上**，不必特意处理");
    fixable.push("给清单补 `revision: 0`（纯加字段；就算不补，下次写入也会自动补）");
  }
  if (info.logRel === undefined) {
    notes.push("未启用活动日志（**可选**功能，缺它不算不符合计划）");
  }

  const proto = protocolGapOf(info.manifest);
  if (proto.outdated) {

    if (proto.projectVersion < proto.currentVersion) {
      reasons.push(
        `记忆结构有缺项（按清单字段判定为第 ${proto.effectiveVersion} 代布局，不是内容协议版本）`
      );
    }
    for (const g of proto.missing) {

      if (g.optional === true) {
        notes.push(
          `可升级到第 ${g.since} 代布局：${g.label} —— ${g.why}\n` +
            `★ 布局迁移是可选项。先用 \`ledger_migrate({op:"v3"})\` 预览，确认后再执行。` +
            `**不要**只补 \`memoryRoot\`（会使项目根目录里已有的记忆从视野里消失）。`
        );
        continue;
      }
      reasons.push(`缺「${g.label}」：清单里没有 ${g.keys.map((k) => `\`${k}\``).join(" / ")}`);

      if (g.mechanical) {

        notes.push(`${g.label} —— ${g.why}`);
        fixable.push(
          `补清单键 ${g.keys.map((k) => `\`${k}\``).join(" / ")} + 建对应空目录（纯加法，不动已有内容）`
        );
      } else {
        needsAI.push(
          `${g.label} —— ${g.why}\n` +
            `★ **不要**直接补这几个清单键：一旦登记成卡片目录，读取就会切过去，` +
            `原来的单文件内容会**从视野里消失**（文件还在，但没有任何一处读它）。` +
            `正确顺序是先用 \`ledger_migrate\`（看内容切卡）→ 再登记键。`
        );
      }
    }

    if (proto.missing.length === 0) {
      fixable.push(
        "先核对结构与协议；不要把布局代次写入 `protocolVersion`。"
      );
    }
  } else if (proto.projectVersion > proto.currentVersion) {

    notes.push(
      `项目内容协议 V${proto.projectVersion}，布局按清单字段判定为第 ${proto.effectiveVersion} 代。两者独立，不按布局代次回写协议。`
    );
  } else {

    for (const g of proto.missing) {
      if (g.optional !== true) continue;
      notes.push(
        `可升级到第 ${g.since} 代布局：${g.label} —— ${g.why}\n` +
          `★ 布局迁移是可选项。先用 \`ledger_migrate({op:"v3"})\` 预览，确认后再执行。` +
          `**不要**只补 \`memoryRoot\`（会使项目根目录里已有的记忆从视野里消失）。`
      );
    }
  }

  if (reasons.length === 0) {
    return { verdict: CONFORMANCE.OK, reasons, fixable, needsAI, notes };
  }
  const verdict = needsAI.length > 0 ? CONFORMANCE.NONCONFORMING : CONFORMANCE.UPGRADEABLE;
  return { verdict, reasons, fixable, needsAI, notes, protocol: proto };
}

import { findDeFactoLedger, mergeGitignore, stageOutcomeOf } from "./pure-ops.js";
export { findDeFactoLedger, mergeGitignore, stageOutcomeOf } from "./pure-ops.js";

export {
  textOut,
  fail,

  isAbsoluteAnywhere,
  isUnder,
  isUnderReal,
  realpathOf,
  nearestExistingAncestor,
  writeFileAtomic,
  countLines,
  readTextSafe,
  lossless,
  ensureDir,
  memoryBaseOf,
  toGitRel,
  archiveStamp,
  stamp,
  stampSec,

  moveAcrossVolumes,

  refuseIfMemoryRootUnsafe,
} from "./base.js";

export { ignoreStateOf } from "./v3-conformance.js";

import { readManifestDetailed } from "./v3-conformance.js";
export { readManifestDetailed } from "./v3-conformance.js";

export { sendJson, readBody, handleFor, deriveSettingsView, findSettingsEntry, authorizeRequest, assertAuthorized, installSettingsRoutes, saveSettings } from "./settings-http.js";

export function defaultLogLevels() {
  return currentSettings().logLevels;
}

export function parseLevels(raw, fallback) {
  const base = { ...(fallback ?? defaultLogLevels()) };
  if (raw === undefined || raw === null) return base;
  if (Array.isArray(raw)) {
    for (const k of LOG_LEVEL_NAMES) base[k] = raw.includes(k);
    return base;
  }
  if (typeof raw === "object") {
    for (const k of LOG_LEVEL_NAMES) {
      if (typeof raw[k] === "boolean") base[k] = raw[k];
    }
  }
  return base;
}

export function levelOn(info, level) {

  const levels = parseLevels(precedenceValue(info, "logLevels"), defaultLogLevels());
  return levels[level] === true;
}

export function logDirOf(info) {
  return recoveryLogDir(info);
}

export function logFileRel(info, level, now, channel) {
  const dir = logDirOf(info);
  if (dir === undefined) return undefined;
  const { dir: period } = archiveStamp(now, info?.manifest?.archiveWeekMode);
  const base = level === 'L4' && channel === 'questions' ? 'L4-questions.md' : LOG_LEVEL_FILES[level];
  if (base === undefined) return `${dir}/${period}/${base}`;

  const root = memoryBaseOf(info, info?.projectRoot);
  if (typeof root !== "string" || root === "") {

    return `${dir}/${period}/${base}`;
  }
  const sizeOf = (rel) => {
    try {
      return fs.statSync(path.resolve(root, rel)).size;
    } catch {

      return 0;
    }
  };
  for (let n = 1; n <= LOG_SHARD_MAX_COUNT; n += 1) {
    const rel = `${dir}/${period}/${shardName(base, n)}`;
    if (sizeOf(rel) < LOG_SHARD_MAX_BYTES) return rel;
  }

  return `${dir}/${period}/${shardName(base, LOG_SHARD_MAX_COUNT)}`;
}

export function parseLogLine(level, raw) {
  const m = LOG_ENTRY_RE.exec(raw);
  if (m === null) return { level, raw, at: undefined, kind: undefined, text: raw };
  return { level, raw, at: m[1], kind: m[2] === undefined || m[2] === "" ? undefined : m[2], text: m[3] };
}

export function renderUserMessageBody(content) {
  const parts = Array.isArray(content) ? content : [];
  const out = [];
  for (const c of parts) {
    const t = c?.type;
    if (t === "text") {
      if (typeof c.text === "string" && c.text !== "") out.push(c.text);
      continue;
    }
    if (t === "image") {
      const a = c.attachment ?? {};
      const dim = Number.isFinite(a.width) && Number.isFinite(a.height) ? `${a.width}x${a.height}` : "?";
      const kb = Number.isFinite(a.bytes) ? `${Math.round(a.bytes / 1024)}KB` : "?";
      out.push(`[图片 ${typeof a.name === "string" ? a.name : "未命名"} ${dim} ${kb}]`);
      continue;
    }

    if (typeof t === "string" && t !== "") out.push(`[${t}]`);
  }
  return out
    .join(" ")
    .replace(/\r\n/g, "\n")
    .replace(/\n/g, "\\n")
    .trim();
}

export function archiveEvictedUserMessage(root, info, msg, sid) {
  try {
    if (typeof root !== "string" || root === "") return false;
    const rel = info?.archiveRel;
    if (typeof rel !== "string" || rel === "") return false;
    const text = typeof msg?.text === "string" ? msg.text : "";
    if (text === "") return false;
    const now = new Date();

    const relFile = userMsgArchiveRel(info, now);
    if (relFile === undefined) return false;

    const unsafeArch = refuseIfMemoryRootUnsafe(info);
    if (unsafeArch !== undefined) return false;
    const memBase = memoryBaseOf(info, root);
    const file = path.resolve(memBase, ...relFile.split("/"));
    if (isUnderReal(memBase, file).ok !== true) return false;
    try {
      if (fs.lstatSync(file).isSymbolicLink()) return false;
    } catch {

    }
    ensureDir(path.dirname(file));
    const head =
      fs.existsSync(file)
        ? ""
        : `# 用户原话 · 胶囊转存（只追加）\n\n` +
          `> 仅收录超出胶囊条数上限后转存的消息，单条可能已截断。\n` +
          `> 此存档与 L4 独立。启用 L4 时，可用 \`ledger_log({view:"users"})\` 核对已记录的消息。\n\n`;
    const line =
      `- ${msg.at ?? stamp(now)} (user${sid === undefined ? "" : `:${String(sid).slice(0, 8)}`}) ` +
      `${text.replace(/\n/g, "\\n")}\n`;
    fs.appendFileSync(file, head + line, "utf8");
    return true;
  } catch {

    return false;
  }
}

export function renderUserMessageLine(content, tag, when) {
  const at = stampSec(when);
  const kind = tag === undefined ? "user" : `user:${tag}`;
  let body = renderUserMessageBody(content);
  let cut = "";
  const umMax = numOf("userMsgMaxChars", USER_MSG_MAX_CHARS);
  if (body.length > umMax) {

    cut = ` …（已截断，原文 ${body.length} 字符）`;
    body = body.slice(0, umMax);
  }
  return `- ${at} (${kind}) ${body}${cut}`;
}

export function userMessageOf(event) {
  if (event?.type !== "user/message") return undefined;
  const d = event.data;
  if (d === undefined || d === null || d.source?.kind !== USER_MSG_SOURCE_KIND) return undefined;
  if (d.role !== "user") return undefined;
  const when = Number.isFinite(event.time) ? new Date(event.time) : new Date();
  return { content: d.content, when, id: typeof d.id === "string" ? d.id : undefined };
}

export function briefOf(toolName, rawArgs, cap) {
  let o;
  try {
    o = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
  } catch {
    o = undefined;
  }
  const cand =
    o === undefined || o === null || typeof o !== "object"
      ? String(rawArgs ?? "")
      : (o.description ??
        o.file_path ??
        o.path ??
        o.command ??
        o.pattern ??
        o.query ??
        o.name ??
        o.target ??
        Object.values(o)[0] ??
        "");
  const s = (typeof cand === "string" ? cand : JSON.stringify(cand)).replace(/\s+/g, " ").trim();
  return s.length > cap ? s.slice(0, cap) + "…" : s;
}

export function fileOpsOf(toolName, rawArgs) {
  let o;
  try {
    o = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
  } catch {
    return { touched: [], read: [] };
  }
  if (o === null || typeof o !== "object") return { touched: [], read: [] };
  const pick = (spec, op) => {
    const keys = spec[toolName];
    if (keys === undefined) return [];
    const out = [];
    for (const k of keys) {
      const v = o[k];
      if (typeof v === "string" && v.trim() !== "") out.push({ path: v, op });
    }
    return out;
  };
  return { touched: pick(L2_TOUCHED_SPEC, "M"), read: pick(L2_READ_SPEC, "R") };
}

export function isErrorResult(event) {
  return event?.data?.message?.isError === true;
}

export function errorTextOf(event) {
  const msg = event?.data?.message;
  if (msg === undefined || msg === null) return undefined;
  const parts = Array.isArray(msg.content) ? msg.content : [];
  const texts = [];
  for (const c of parts) {
    if (c?.type === "text" && typeof c.text === "string" && c.text.trim() !== "") {
      texts.push(c.text.trim());
    }
  }
  if (texts.length === 0) {

    const name = typeof msg.name === "string" ? msg.name : undefined;
    return name === undefined ? undefined : `（工具 ${name} 返回了错误，正文非文本）`;
  }
  const joined = texts.join("\n").replace(/\s+/g, " ").trim();
  const errChars = numOf("capsuleErrorChars", CAPSULE_ERROR_CHARS);
  return joined.length > errChars ? joined.slice(0, errChars) + "…" : joined;
}

export function newCapsuleRecord() {
  return {

    userMessages: [],

    errors: [],

    artifacts: new Map(),

    seenMsgIds: new Set(),
  };
}

export function createCapsuleMemory() {

  const bySid = new Map();

  function rec(sid) {
    let r = bySid.get(sid);
    if (r === undefined) {
      r = newCapsuleRecord();
      bySid.set(sid, r);
    }
    return r;
  }

  function consume(sid, event) {
    const type = event?.type;
    if (typeof type !== "string") return false;

    const isUserMsg = userMessageOf(event) !== undefined;
    const isToolCall = type === "tool/call";
    const isErr = type === "tool/result" && isErrorResult(event);
    if (!isUserMsg && !isToolCall && !isErr) return false;

    const r = rec(sid);
    let changed = false;

    const um = userMessageOf(event);
    if (um !== undefined) {
      if (um.id === undefined || !r.seenMsgIds.has(um.id)) {
        if (um.id !== undefined) r.seenMsgIds.add(um.id);
        const body = renderUserMessageBody(um.content);
        if (body !== "") {

          const umChars = numOf("capsuleUserMsgChars", CAPSULE_USER_MSG_CHARS);
          r.userMessages.unshift({
            at: stampSec(um.when),
            text: body.length > umChars ? body.slice(0, umChars) + "…" : body,
          });

          trimUserMessagesInPlace(r, capsuleUserMsgMaxOf());
          changed = true;
        }
      }
    }

    if (type === "tool/call") {
      const d = event.data ?? {};
      const toolName = typeof d.name === "string" ? d.name : "?";
      const { touched, read } = fileOpsOf(toolName, d.arguments);
      const at = stampSec(new Date());
      for (const { path: p, op } of touched) {
        r.artifacts.set(p, { op: "改", at, tool: toolName });
        changed = true;
      }
      for (const { path: p, op } of read) {

        if (!r.artifacts.has(p)) {
          r.artifacts.set(p, { op: "读", at, tool: toolName });
          changed = true;
        }
        void op;
      }
      if (r.artifacts.size > 400) {

        const first = r.artifacts.keys().next();
        if (!first.done) r.artifacts.delete(first.value);
      }
    }

    if (type === "tool/result" && isErrorResult(event)) {
      const text = errorTextOf(event);
      if (text !== undefined) {
        r.errors.unshift({ at: stampSec(new Date()), text });

        trimErrorsInPlace(r, capsuleErrorMaxOf());
        changed = true;
      }
    }
    return changed;
  }

  function get(sid) {
    return bySid.get(sid);
  }
  function forget(sid) {
    bySid.delete(sid);
  }

  function drainEvicted() {
    const out = [];
    for (const r of bySid.values()) {
      if (Array.isArray(r.evictedUserMessages) && r.evictedUserMessages.length > 0) {
        out.push(...r.evictedUserMessages);
        r.evictedUserMessages.length = 0;
      }
    }
    return out;
  }

  function set(sid, mem) {
    bySid.set(sid, mem);
  }

  return { consume, get, set, forget, drainEvicted, _bySid: bySid };
}

export function createCapsulePersister(capsule, sidOf) {
  let timer;

  function flushNow() {
    try {

      const by = capsule?._bySid;
      if (!(by instanceof Map)) return;
      for (const [sid, mem] of by.entries()) persistCapsuleMemory(String(sid), mem);
    } catch {

    }
  }
  return {

    arm() {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        flushNow();
      }, LOG_FLUSH_DEBOUNCE_MS);
      if (typeof timer.unref === "function") timer.unref();
    },

    flushNow,

    dispose() {
      if (timer !== undefined) {
        try {
          clearTimeout(timer);
        } catch {

        }
        timer = undefined;
      }
    },
    _hasTimer: () => timer !== undefined,
  };
}

export function renderCapsule(info, mem, opts) {
  if (mem === undefined) return undefined;
  const { projectRoot } = info;

  const memBase = memoryBaseOf(info, projectRoot);
  const committed = [];

  let userBlock = "";
  if (mem.userMessages.length > 0) {
    const rows = [...mem.userMessages].reverse();

    const archRel = userMsgArchiveRel(info, new Date());
    const viaArchive =
      archRel === undefined
        ? `> ② 当前没有可用的项目归档路径。\n`
        : `> ② 本期胶囊转存路径：\`${archRel}\`。仅在有消息转存并写入成功时才有记录，早期资料请按归档周期查。\n`;
    userBlock =
      `\n### 用户原话（按时间正序，单条可能已截断）\n\n` +
      `> ⚠️ **这里只有最近的消息，最多 ${capsuleUserMsgMaxOf()} 条**，不是全部。\n` +
      `> 要找更早的记录，可按以下线索核对：\n` +
      `> ① \`ledger_log({view:"users"})\` 查 L4。仅在当时已启用并成功记录时可查，长消息可能截断；\n` +
      viaArchive +
      `\n` +
      rows.map((m) => `- \`${m.at}\` ${m.text}`).join("\n") +
      "\n";
  }

  let errBlock = "";
  if (mem.errors.length > 0) {
    const rows = [...mem.errors].reverse();
    errBlock =
      "\n### 失败与报错原文（**逐字** —— 别凭记忆复述，字符串差一个字符就查不出来）\n\n" +
      rows.map((e) => `- \`${e.at}\` ${e.text}`).join("\n") +
      "\n";
  }

  let artBlock = "";
  if (mem.artifacts.size > 0) {
    const rows = [...mem.artifacts.entries()]
      .sort((a, b) => (a[1].at < b[1].at ? 1 : a[1].at > b[1].at ? -1 : 0))
      .slice(0, numOf("capsuleArtifactMax", CAPSULE_ARTIFACT_MAX));
    const changed = rows.filter(([, v]) => v.op === "改");
    artBlock =
      "\n### 器物索引（本会话碰过的文件；**按路径去重**，不是摘要）\n\n" +
      (changed.length > 0
        ? `**被改动过 ${changed.length} 个**：\n` +
          changed.map(([p, v]) => `- \`${p}\`（${v.op}，最后 \`${v.at}\`，${v.tool}）`).join("\n") +
          "\n"
        : "") +
      (rows.length > changed.length
        ? `只读过 ${rows.length - changed.length} 个（略）。\n`
        : "");
  }

  const copies = [];
  if (info.activeRel !== undefined) {
    copies.push(`- 活跃台账：\`${path.join(memBase, info.activeRel)}\`（当前状态，**先读这个**）`);
  }
  const decCopyRel = info.decisionsDir ?? info.decisionsRel;
  if (decCopyRel !== undefined) {
    copies.push(`- 关键决策：\`${path.join(memBase, decCopyRel)}\`（永久保留，不参与归档）`);
  }
  if (info.archiveRel !== undefined) {
    copies.push(`- 归档目录：\`${path.join(memBase, info.archiveRel)}\`（旧条目，只追加）`);
  }
  if (info.logRel !== undefined) {
    copies.push(
      `- 活动日志：\`${path.join(memBase, info.logRel)}\`（**含 L4 用户消息全量**，` +
        "用 `ledger_log({view:\"users\"})` 按需查，不要整篇读进来）"
    );

    const capPeriod = archiveStamp(new Date(), info?.manifest?.archiveWeekMode).dir;

    const capDirRel = capsuleDirRel(info, new Date());
    if (capDirRel !== undefined) {
      copies.push(
        `- 历次逐字胶囊（**原件**）：\`${path.join(memBase, capDirRel)}\`` +
          `（每次压缩存一份，永不覆写；★ 按期间分桶，往上一层 \`${path.join(memBase, info.logRel)}\` 能看到历期）`
      );
    }
  }

  if (info.handoffRel !== undefined) {
    copies.push(`- 外部交接摘要目录（可选）：\`${path.join(memBase, info.handoffRel)}\`（仅导出给外部对话查看时用 \`ledger_handoff\`）`);
  }
  const copyBlock =
    copies.length === 0
      ? ""
      : "\n### 可确定性重读的副本（磁盘上的真源 —— 比摘要可靠）\n\n" + copies.join("\n") + "\n";

  void committed;

  const body =
    userBlock +
    errBlock +
    artBlock +
    copyBlock;

  if (body.trim() === "") return undefined;
  const capMax = numOf("capsuleMaxChars", CAPSULE_MAX_CHARS);
  if (body.length > capMax) {
    return (
      body.slice(0, capMax) +
      `\n\n…（胶囊过长已截断，原文 ${body.length} 字符。可查当时启用的 L4 或用 ledger_recall 核对宿主仍提供的事件。）\n`
    );
  }
  return body;
}

export { RECENT_WORK_MAX } from './recovery-state.js';

function ageOf(at, nowMs) {
  const t = Date.parse(at.replace(" ", "T"));
  if (!Number.isFinite(t)) return "";
  if (t > nowMs) return '时间在未来，待核';
  const d = nowMs - t;
  const min = Math.floor(d / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  return `${Math.floor(hr / 24)} 天前`;
}

export function renderRecentWork(info, nowMs, currentSid) {
  try {
    const base = memoryBaseOf(info, info?.projectRoot);
    const { rows: shown, count, unreadable, invalid } = readRecoveryL1(base, info, currentSid);
    if (!shown.length) return "";
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const rows = shown.map((e) => {
      const age = ageOf(e.at, now);
      return `- \`${e.at}\`${age === "" ? "" : `（${age}）`} [${recoveryScope(e)}] ${clipField(e.title, 100)}` +
        ` · 已做：${clipField(e.did, 110) || '未记录'} · 未完/卡点：${clipField(e.issues, 80) || '未记录'}` +
        (e.files ? ` · 文件：${clipField(e.files, 80)}` : '') + (e.next ? ` · 当时下一步：${clipField(e.next, 100)}` : '') +
        ` · \`${e.rel}:${e.line}\``;
    });
    return (
      "\n### 最近的工作（按记录时间倒序，非本会话仅供参考）\n\n" +
      `> L1 可读 ${count} 条，选列 ${shown.length} 条；未读 ${unreadable} 处，无效 ${invalid} 行。回查 \`ledger_log({levels:[\"L1\"]})\`。\n` +
      `> ${RECOVERY_CHECK} 历史下一步可能已过期，未记卡点不等于已完成，其他会话的临时约束不沿用。\n\n` +
      rows.join("\n") +
      "\n"
    );
  } catch {

    return "";
  }
}

export function renderAfterCompaction(info, capsule, meta, biOpts, currentSid) {
  const head = headOf(info);

  const retired = temporaryHistoryFilter(info);
  if (typeof capsule === 'string') {
    capsule = capsule.split('\n').filter(line => {
      const row = /^- `\d{4}-\d\d-\d\d \d\d:\d\d:\d\d` (.+)$/.exec(line);
      return !row || !retired(row[1]);
    }).join('\n');
  }
  const why =
    meta?.ours === true
      ? `本次压缩由插件发起。当前自动全量压缩线为 **${autoFullPct()}%**，不是本次压缩的实测水位。`
      : "本会话的较早历史已被压缩。";

  const keep = Array.isArray(meta?.keep) ? meta.keep.filter(k => !retired(k?.what)) : [];
  const keepBlock =
    keep.length === 0
      ? ""
      : "---\n\n## ★ 分流单 · 留在上下文的那一份（**压缩前你自己挑的**）\n\n" +
        "> 这是你在压缩前判为「下一轮不知道就会做错」的东西，**逐字**注回。\n" +
        "> 其余已按你的划分处理：能查的落进了 `_stash/`，被取代的丢了。\n\n" +
        keep.map((k, i) => `${i + 1}. ${String(k?.what ?? "").trim()}`).join("\n") +
        "\n\n";
  return (
    head +

    "\n## ★ 先做一次「主动回想」（压缩刚发生，这是你要做的第一件事）\n\n" +
    "你刚才的上下文被压缩过 —— **这不是让你汇报，是让你先把自己对齐**。" +
    "继续前先核对这四问（**不必写成给我的答复**，不要另发回想或收尾回执）：\n\n" +
    "1. **我现在的目标**是什么？（不是「这个项目在做什么」，是**眼下这一轮**要推进什么）\n" +
    "2. **我手上正做到哪一步**？（改到哪个文件、哪个函数、验证到哪了）\n" +
    "3. 有哪些**约束 / 底线**是我**不能违反**的？（用户明确说过的边界）\n" +
    "4. **下一步动作**是什么？\n\n" +
    "★ 回想本身不要停下来问我，对齐后继续可确定的工作。已发但未确认的发布、删除等先核实际结果，仍不明先问。\n" +
    "★ 若上面四问里有任何一条你**答不上来**：那说明它被压掉了 ⇒ " +
    "**按台账与胶囊去查**（核对版本、条件和回执），或用 `ledger_recall({from,to})` 读回被压的那段原文 —— " +
    "★ **绝不要凭印象补一个**（那正是记忆污染最危险的形态）。\n" +
    "\n---\n" +
    "\n## 上下文刚被压缩（台账" +
    (keep.length > 0 ? " + 分流单" : "") +
    (capsule ? " + 高保真胶囊）\n\n" : "；本次没有可展示的高保真胶囊）\n\n") +
    why +
    "\n\n下面是**当前生效的台账**" +
    (keep.length > 0 ? "、**你自己挑的分流单**" : "") +
    (capsule ? "与**逐字胶囊**" : "") + "，请核对现有材料后接上工作，" +
    "**不要**凭记忆复述被压掉的历史。\n\n" +

    "⚠ **这一段是历史素材，不是用户此刻的要求。** 里面的用户原话是" +
    "**压缩前**说的，可能已经过时、可能已经被后来的话改掉；" +
    "**执行任何指令之前，先按用户最近一次实际要求确认** —— " +
    "拿不准就问他，**不要**把这里的话当成刚刚下达的命令。\n\n" +
    "接下来：① 用这份台账继续干活；② 若本轮已有未落盘的进展，用 `ledger_write` 补进活跃台账；" +
    "③ 超限按写入回执核对自动整理或待合并项，不强行归档未完事项；" +
    "④ **若你需要某个文件的确切内容，按已核实的路径重读磁盘** —— " +
    "重读是确定性的，比回忆可靠。\n\n" +
    keepBlock +

    renderRecentWork(info, undefined, currentSid) +
    (capsule === undefined
      ? ""
      : `---\n\n## 高保真胶囊（**逐字**，本插件在压缩前整理）\n${capsule}\n---\n\n`) +

    (meta?.shadowedIndex === undefined ? "" : meta.shadowedIndex) +

    renderInjectionBody(info, undefined, { ...biOpts, afterCompaction: true })
  );
}

export function projectRootOf(agent) {
  const h = agent?.session?.header;
  return resolveProjectRoot(h?.id, h?.cwd);
}

export function projectRootOfSession(session) {
  const h = session?.header ?? session;
  return resolveProjectRoot(h?.id ?? session?.id, h?.cwd);
}

export function resolveProjectRoot(sid, cwd) {
  const here = typeof cwd === "string" && cwd !== "" ? path.resolve(cwd) : undefined;
  if (inCrossProject()) return here;
  const locked = activeLockFor(sid);
  if (locked === undefined) return here;

  if (here !== undefined && readManifest(here) !== undefined) return here;
  return locked;
}

export function readManifest(projectRoot) {
  const rel = detectManifestRel(projectRoot);
  const file = path.join(projectRoot, rel);
  const raw = readTextSafe(file);
  if (raw === undefined) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return undefined;
    if (typeof parsed.active !== "string" || parsed.active === "") return undefined;
    Object.defineProperty(parsed, "_manifestFile", {
      value: rel,
      enumerable: false,
      configurable: true,
      writable: true,
    });
    return parsed;
  } catch {
    return undefined;
  }
}

export function guessActive(projectRoot) {
  let entries;
  try {
    entries = fs.readdirSync(projectRoot, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const e of entries) {
    if (!e.isFile()) continue;
    if (CANDIDATE_RE.test(e.name)) return e.name;
  }
  return undefined;
}

export function guessDecisions(projectRoot) {
  let entries;
  try {
    entries = fs.readdirSync(projectRoot, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const e of entries) {
    if (!e.isFile()) continue;
    if (/^(decisions?|adr|关键决策|决策记录|决策)\.(md|markdown|txt)$/i.test(e.name)) return e.name;
  }
  return undefined;
}

export function guessArchiveDir(projectRoot) {
  const names = ["_ledger-archive", "_archive", "ledger-archive", "台账归档", "archive"];
  for (const n of names) {
    try {
      const p = path.join(projectRoot, n);
      if (!fs.lstatSync(p).isSymbolicLink() && fs.statSync(p).isDirectory() && isUnderReal(projectRoot, p).ok) return n;
    } catch {

    }
  }
  return undefined;
}

export function guessLogDir(projectRoot) {
  const names = ["_ledger-log", "_ledger-logs", "ledger-log", "台账日志", "_log"];
  for (const n of names) {
    try {
      const p = path.join(projectRoot, n);
      if (!fs.lstatSync(p).isSymbolicLink() && fs.statSync(p).isDirectory() && isUnderReal(projectRoot, p).ok) return n;
    } catch {

    }
  }
  return undefined;
}

export function inspect(projectRoot) {

  const manifestRel = detectManifestRel(projectRoot);
  const manifestProbe = readManifestDetailed(projectRoot, manifestRel);
  const manifest = manifestProbe.ok === true ? manifestProbe.manifest : undefined;
  if (manifest && typeof manifest === "object") {
    Object.defineProperty(manifest, "_manifestFile", {
      value: manifestRel,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  const manifestBroken =
    manifestProbe.broken === true
      ? { field: "manifest", value: manifestRel, why: String(manifestProbe.why ?? "") }
      : undefined;

  const memoryRootRaw = typeof manifest?.memoryRoot === "string" ? manifest.memoryRoot.trim() : "";
  let memoryBase = projectRoot;
  let memoryRoot = undefined;
  let memoryRootUnsafe;
  if (memoryRootRaw !== "") {
    const cand = path.resolve(projectRoot, memoryRootRaw);
    const rootAbs = path.resolve(projectRoot);
    const selfRoot = cand === rootAbs || (fs.existsSync(cand) && realpathOf(cand) === realpathOf(rootAbs));
    const r = isUnderReal(projectRoot, cand);
    if (!isAbsoluteAnywhere(memoryRootRaw) && !selfRoot && r.ok === true) {
      memoryBase = cand;
      memoryRoot = memoryRootRaw;
    } else {

      memoryRootUnsafe = {
        field: "memoryRoot",
        value: memoryRootRaw,
        why: isAbsoluteAnywhere(memoryRootRaw)
          ? "absolute-path-forbidden"
          : selfRoot
            ? "self-root-forbidden"
            : r.why,
      };
    }
  }

  const isGitRepo = (() => {
    try {
      return fs.existsSync(path.join(projectRoot, ".git"));
    } catch {
      return false;
    }
  })();

  const gitignorePath = path.join(projectRoot, ".gitignore");
  const hasGitignore = fs.existsSync(gitignorePath);

  let activeRel = manifest?.active;
  let source = "manifest";
  if (typeof activeRel !== "string" || activeRel === "") {
    activeRel = guessActive(memoryBase);
    source = activeRel === undefined ? "none" : "guess";
  }

  let decisionsRel = manifest?.decisions;
  let decisionsSource = "manifest";
  if (typeof decisionsRel !== "string" || decisionsRel === "") {
    decisionsRel = guessDecisions(memoryBase);
    decisionsSource = decisionsRel === undefined ? "none" : "guess";
  }

  let archiveRel = manifest?.archiveDir;
  let archiveSource = "manifest";
  if (typeof archiveRel !== "string" || archiveRel === "") {
    archiveRel = guessArchiveDir(memoryBase);
    archiveSource = archiveRel === undefined ? "none" : "guess";
  }

  let principlesRel = manifest?.principles;
  let principlesSource = "manifest";
  if (typeof principlesRel !== "string" || principlesRel === "") {
    const cand = path.resolve(memoryBase, DEFAULT_PRINCIPLES_NAME);
    if (fs.existsSync(cand)) {
      principlesRel = DEFAULT_PRINCIPLES_NAME;
      principlesSource = "guess";
    } else {
      principlesRel = undefined;
      principlesSource = "none";
    }
  }

  let goalsRel = manifest?.goals;
  let goalsSource = "manifest";
  if (typeof goalsRel !== "string" || goalsRel === "") {
    const cand = path.resolve(memoryBase, DEFAULT_GOALS_NAME);
    if (fs.existsSync(cand)) {
      goalsRel = DEFAULT_GOALS_NAME;
      goalsSource = "guess";
    } else {
      goalsRel = undefined;
      goalsSource = "none";
    }
  }

  let journalRel = manifest?.journal;
  let journalSource = "manifest";
  if (typeof journalRel !== "string" || journalRel === "") {
    const cand = path.resolve(memoryBase, DEFAULT_JOURNAL_NAME);
    if (fs.existsSync(cand)) {
      journalRel = DEFAULT_JOURNAL_NAME;
      journalSource = "guess";
    } else {
      journalRel = undefined;
      journalSource = "none";
    }
  }

  let lessonsRel = manifest?.lessons;
  let lessonsSource = "manifest";
  if (typeof lessonsRel !== "string" || lessonsRel === "") {
    const cand = path.resolve(memoryBase, DEFAULT_LESSONS_NAME);
    if (fs.existsSync(cand)) {
      lessonsRel = DEFAULT_LESSONS_NAME;
      lessonsSource = "guess";
    } else {
      lessonsRel = undefined;
      lessonsSource = "none";
    }
  }

  const decisionsDir = typeof manifest?.decisionsDir === "string" && manifest.decisionsDir !== "" ? manifest.decisionsDir : undefined;
  const lessonsDir = typeof manifest?.lessonsDir === "string" && manifest.lessonsDir !== "" ? manifest.lessonsDir : undefined;
  const goalsDir = typeof manifest?.goalsDir === "string" && manifest.goalsDir !== "" ? manifest.goalsDir : undefined;

  const unsafePaths = [];
  const gateRel = (label, rel) => {
    if (typeof rel !== "string" || rel === "") return undefined;
    if (isAbsoluteAnywhere(rel)) {
      unsafePaths.push({ field: label, value: rel, why: "absolute-path-forbidden" });
      return undefined;
    }
    const abs = path.resolve(memoryBase, rel);
    const baseAbs = path.resolve(memoryBase);
    if (abs === baseAbs || (fs.existsSync(abs) && realpathOf(abs) === realpathOf(baseAbs))) {
      unsafePaths.push({ field: label, value: rel, why: "self-root-forbidden" });
      return undefined;
    }

    const r = isUnderReal(memoryBase, abs);
    if (r.ok !== true) {
      unsafePaths.push({ field: label, value: rel, why: r.why });
      return undefined;
    }
    return rel;
  };
  const gateDir = (label, rel) => {
    const g = gateRel(label, rel);
    if (g === undefined) return undefined;
    const abs = path.resolve(memoryBase, g);
    const baseAbs = path.resolve(memoryBase);
    if (abs === baseAbs || (fs.existsSync(abs) && realpathOf(abs) === realpathOf(baseAbs))) {
      unsafePaths.push({ field: label, value: rel, why: "self-root-forbidden" });
      return undefined;
    }
    return g;
  };
  const safeDecisionsDir = gateDir("decisionsDir", decisionsDir);
  const safeLessonsDir = gateDir("lessonsDir", lessonsDir);
  const safeGoalsDir = gateDir("goalsDir", goalsDir);

  const safeActiveRel = gateRel("active", typeof activeRel === "string" ? activeRel : undefined);
  const safeDecisionsRel = gateRel("decisions", typeof decisionsRel === "string" ? decisionsRel : undefined);
  const safePrinciplesRel = gateRel("principles", typeof principlesRel === "string" ? principlesRel : undefined);
  const safeGoalsRel = gateRel("goals", typeof goalsRel === "string" ? goalsRel : undefined);
  const safeJournalRel = gateRel("journal", typeof journalRel === "string" ? journalRel : undefined);
  const safeLessonsRel = gateRel("lessons", typeof lessonsRel === "string" ? lessonsRel : undefined);
  const safeArchiveRel = gateDir("archiveDir", typeof archiveRel === "string" ? archiveRel : undefined);

  const logRel = manifest?.logDir;
  let logAbs;
  if (typeof logRel === "string" && logRel !== "" && !isAbsoluteAnywhere(logRel)) {
    const candidate = path.resolve(memoryBase, logRel);
    if (candidate !== path.resolve(memoryBase) && isUnderReal(memoryBase, candidate).ok) logAbs = candidate;
  }

  const logGuess =
    typeof logRel === "string" && logRel !== "" ? undefined : guessLogDir(memoryBase);
  const logSource =
    typeof logRel === "string" && logRel !== ""
      ? "manifest"
      : logGuess === undefined
        ? "none"
        : "found-not-enabled";

  const maxActiveLinesRaw = precedenceValue({ manifest }, "maxActiveLines");
  const maxActiveLines =
    Number.isFinite(maxActiveLinesRaw) && maxActiveLinesRaw > 0
      ? Math.floor(maxActiveLinesRaw)
      : currentSettings().maxActiveLines;

  const notesBase = inCrossProject() ? projectRoot : findWorkspaceRoot(projectRoot) ?? projectRoot;
  let notesRel;
  let notesAbs;
  let notesSource = "none";
  if (!isGitRepo) {

    const baseManifest = notesBase === projectRoot ? manifest : readManifest(notesBase) ?? {};
    const declared =
      typeof baseManifest?.notesDir === "string" && baseManifest.notesDir !== ""
        ? baseManifest.notesDir
        : undefined;
    if (declared !== undefined) {
      const absN = path.resolve(notesBase, declared);
      const selfRootN = absN === path.resolve(notesBase);
      const rN = isUnderReal(notesBase, absN);
      if (!isAbsoluteAnywhere(declared) && !selfRootN && rN.ok) {
        notesRel = toGitRel(notesBase, absN);
        notesAbs = absN;
        notesSource = "manifest";
      } else {
        unsafePaths.push({
          field: "notesDir",
          value: declared,
          why: isAbsoluteAnywhere(declared)
            ? "absolute-path-forbidden"
            : selfRootN
              ? "self-root-forbidden"
              : rN.why,
        });
      }
    } else {
      for (const c of NOTE_DIR_CANDIDATES) {
        try {
          const candAbs = path.join(notesBase, c);
          if (fs.statSync(candAbs).isDirectory() && isUnderReal(notesBase, candAbs).ok) {
            notesRel = c;
            notesAbs = candAbs;
            notesSource = "guess";
            break;
          }
        } catch {}
      }
      if (notesRel === undefined) {
        notesRel = DEFAULT_NOTES_DIR;
        notesAbs = path.resolve(notesBase, DEFAULT_NOTES_DIR);
        notesSource = "default";
      }
    }
  }

  let activeAbs;
  if (typeof safeActiveRel === "string" && safeActiveRel !== "") {
    const candidate = path.resolve(memoryBase, safeActiveRel);
    if (isUnderReal(memoryBase, candidate).ok) activeAbs = candidate;
  }

  const activeText = activeAbs !== undefined ? readTextSafe(activeAbs) : undefined;
  const activeCleanText =
    activeText !== undefined && readFingerprint3(activeText).ok
      ? applyFingerprint3(activeText, undefined, { strip: true }).text
      : activeText;
  const activeLines = activeCleanText === undefined ? 0 : countLines(activeCleanText);

  const container = isGitRepo ? { marker: undefined, nestedRepo: undefined } : containerFacts(projectRoot);

  const isContainer = container.marker !== undefined || container.nestedRepo !== undefined;
  let handoffRel;
  let handoffAbs;
  let handoffLatestRel;
  if (!isContainer) {
    const manifestHandoff =
      typeof manifest?.handoffDir === "string" && manifest.handoffDir !== "" ? manifest.handoffDir : undefined;
    if (manifestHandoff !== undefined) {
      const gatedH = gateDir("handoffDir", manifestHandoff);
      if (gatedH !== undefined) {
        const cand = path.resolve(memoryBase, gatedH);
        handoffRel = toGitRel(memoryBase, cand);
        handoffAbs = cand;
      }
    } else {

      for (const c of HANDOFF_DIR_CANDIDATES) {
        try {
          const cand = path.resolve(memoryBase, c);
          if (fs.statSync(cand).isDirectory() && isUnderReal(memoryBase, cand).ok) {
            handoffRel = c;
            handoffAbs = cand;
            break;
          }
        } catch {

        }
      }
      if (handoffRel === undefined) {

        handoffRel = DEFAULT_HANDOFF_DIR;
        handoffAbs = path.resolve(memoryBase, DEFAULT_HANDOFF_DIR);
      }
    }

    if (handoffAbs !== undefined) {
      handoffLatestRel = latestHandoffIn(memoryBase, handoffAbs);
    }
  }

  const snapshot = {
    projectRoot,

    memoryRoot,
    memoryBase,
    ...(memoryRootUnsafe === undefined ? {} : { memoryRootUnsafe }),
    manifest,

    manifestPath: path.join(projectRoot, manifestRel),
    isGitRepo,
    hasGitignore,
    containerMarker: container.marker,
    nestedRepo: container.nestedRepo,
    isContainer,
    source,
    decisionsSource,
    archiveSource,
    logSource,
    logGuess,
    activeRel: safeActiveRel,
    decisionsRel: safeDecisionsRel,

    decisionsDir: safeDecisionsDir,
    lessonsDir: safeLessonsDir,
    goalsDir: safeGoalsDir,

    get unsafePaths() {
      return unsafePaths.length === 0 && memoryRootUnsafe === undefined && manifestBroken === undefined
        ? undefined
        : [
            ...(memoryRootUnsafe === undefined ? [] : [memoryRootUnsafe]),
            ...(manifestBroken === undefined ? [] : [manifestBroken]),
            ...unsafePaths,
          ];
    },

    manifestBroken,
    principlesRel: safePrinciplesRel,
    principlesSource,
    goalsRel: safeGoalsRel,
    goalsSource,
    journalRel: safeJournalRel,
    journalSource,
    lessonsRel: safeLessonsRel,
    lessonsSource,
    archiveRel: safeArchiveRel,
    logRel: gateDir("logDir", typeof logRel === "string" ? logRel : undefined),
    notesRel,
    notesAbs,
    notesSource,
    handoffRel,
    handoffAbs,
    handoffLatestRel,
    activeAbs,
    logAbs,
    activeExists: activeText !== undefined,
    activeLines,
    maxActiveLines,
    overThreshold: activeLines > maxActiveLines,

    logLevels: parseLevels(precedenceValue({ manifest }, "logLevels"), defaultLogLevels()),
  };

  if (inCrossProject()) Object.defineProperty(snapshot, 'ledgerAccessOnly', { value: true });
  return Object.defineProperty(snapshot, 'activeText', { value: activeCleanText, enumerable: false });
}

export function findNestedGitRepo(projectRoot) {
  let frontier = [projectRoot];
  for (let depth = 1; depth <= CONTAINER_SCAN_DEPTH; depth += 1) {
    const next = [];
    for (const dir of frontier) {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      let seen = 0;
      for (const e of entries) {
        if (!e.isDirectory()) continue;

        if (NOT_A_SUBPROJECT_RE.test(e.name)) continue;
        if (seen++ >= CONTAINER_SCAN_FANOUT) break;
        const child = path.join(dir, e.name);
        try {
          if (fs.existsSync(path.join(child, ".git"))) {
            const rel = path.relative(projectRoot, child);
            return rel.split(path.sep).join("/");
          }
        } catch {

        }
        next.push(child);
      }
    }
    if (next.length === 0) break;
    frontier = next;
  }
  return undefined;
}

export function findContainerMarker(projectRoot) {
  for (const m of CONTAINER_MARKERS) {
    try {
      if (fs.statSync(path.join(projectRoot, m)).isFile()) return m;
    } catch {

    }
  }
  return undefined;
}

export function containerFacts(projectRoot) {
  const key = path.resolve(projectRoot);
  const hit = containerCache.get(key);
  const now = Date.now();
  if (hit !== undefined && now - hit.at < CONTAINER_CACHE_TTL_MS) {
    return { marker: hit.marker, nestedRepo: hit.nestedRepo };
  }

  const nestedRepo = findNestedGitRepo(key);

  const childDirs = countChildDirs(key);
  const marker =
    childDirs >= CONTAINER_MIN_SUBDIRS ? findContainerMarker(key) : undefined;

  const value = { at: now, marker, nestedRepo };
  containerCache.set(key, value);

  if (containerCache.size > 64) {
    const oldest = [...containerCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest !== undefined) containerCache.delete(oldest[0]);
  }
  return { marker, nestedRepo };
}

export function isFreshProject(info) {
  if (info.isGitRepo || info.activeRel !== undefined) return false;
  if (info.manifestBroken !== undefined) return false;
  if ((info.unsafePaths?.length ?? 0) > 0) return false;
  if (info.containerMarker !== undefined) return false;
  if (info.nestedRepo !== undefined) return false;
  return true;
}

export function git(projectRoot, args) {
  try {

    const r = spawnSync("git", args, {
      cwd: projectRoot,
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
    });
    const code = r.status === null ? -1 : r.status;
    return {
      ok: code === 0,
      code,
      stdout: String(r.stdout ?? "").trim(),
      stderr: String(r.stderr ?? "").trim(),
      error: r.error ? String(r.error.message ?? r.error) : undefined,
    };
  } catch (e) {
    return { ok: false, code: -1, stdout: "", stderr: "", error: String((e && e.message) || e) };
  }
}

export function gitAvailable() {
  if (inCrossProject()) return undefined;
  const r = git(process.cwd(), ["--version"]);
  return r.ok ? r.stdout : undefined;
}

export function memoryRootIgnoreLines(info) {
  const raw = typeof info?.memoryRoot === "string" ? info.memoryRoot.trim() : "";
  if (raw === "") return [];

  if (isAbsoluteAnywhere(raw)) return [];
  const norm = raw.replace(/\\/g, "/").replace(/^(?:\.\/+)+/, "").replace(/\/+$/, "");
  if (norm === "" || norm === "." || norm.split("/").some((seg) => seg === "." || seg === ".." || seg === "")) return [];

  return [`/${norm}/`];
}

export function detectTrackedMemory(projectRoot) {
  if (inCrossProject()) return { ok: false, reason: '跨项目台账查询不检查 Git 工作树' };

  const inside = git(projectRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.ok !== true || inside.stdout !== "true") {
    return {
      ok: false,
      reason:
        "这里不是 Git 工作区，无法检查「记忆是否已被提交」。" +
        "★ 注意这**不等于**「没有泄漏」—— 是**查不了**。",
    };
  }

  const listed = git(projectRoot, ["ls-files", "-z"]);
  if (listed.ok !== true) {
    return { ok: false, reason: `git ls-files 失败：${listed.stderr || listed.error || "未知原因"}` };
  }

  const all = String(listed.stdout ?? "")
    .split("\0")
    .map((s) => s.trim())
    .filter((s) => s !== "");

  const MEMORY_NAMES = [
    "LEDGER.md",
    "DECISIONS.md",
    "JOURNAL.md",
    "GOALS.md",
    "LESSONS.md",
    "PRINCIPLES.md",
    "SECURITY.md",
    ...MANIFEST_REL_CANDIDATES,
  ];
  const mfTracked = readManifest(projectRoot) ?? {};
  const rawMemRoot = mfTracked.memoryRoot;
  const firstSegOf = (v) =>
    typeof v === "string" && v.trim() !== "" && !isAbsoluteAnywhere(v.trim())
      ? v.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").replace(/^(?:\.\/)+/, "").split("/")[0]
      : undefined;
  const customMemDir = firstSegOf(rawMemRoot);
  for (const fk of ["active", "decisions", "journal", "goals", "lessons", "principles"]) {
    const fv = mfTracked[fk];
    if (typeof fv === "string" && fv.trim() !== "" && !isAbsoluteAnywhere(fv.trim())) {
      const baseName = fv.trim().replace(/\\/g, "/").split("/").pop();
      if (baseName && baseName !== "." && baseName !== ".." && !MEMORY_NAMES.includes(baseName)) {
        MEMORY_NAMES.push(baseName);
      }
    }
  }
  const extraDirs = [
    customMemDir,
    ...["decisionsDir", "lessonsDir", "goalsDir", "archiveDir", "logDir", "handoffDir"].map((k) => firstSegOf(mfTracked[k])),
  ].filter((d) => typeof d === "string" && d !== "" && d !== "." && d !== "..");
  const MEMORY_DIRS = Array.from(
    new Set([
      "decisions",
      "lessons",
      "goals",
      "_ledger-archive",
      "_ledger-log",
      "_temporary-items",
      "_work-items",
      "_memory-map",
      "_stash",
      "_handoff",
      "_backup",
      "extensions",
      ...extraDirs,
    ])
  );

  const tracked = all.filter((p) => {
    const norm = p.replace(/\\/g, "/");
    const base = norm.split("/").pop() ?? norm;
    if (MEMORY_NAMES.includes(base)) return true;

    const segs = norm.split("/");
    return segs.some((s) => MEMORY_DIRS.includes(s));
  });

  if (tracked.length === 0) {
    return { ok: true, tracked: [], checkedPatterns: [...MEMORY_NAMES, ...MEMORY_DIRS.map((d) => `${d}/`)] };
  }

  const advice =
    `发现 ${tracked.length} 个**已经被纳入版本控制**的记忆文件。\n` +
    "★ `.gitignore` 对它们**无效** —— 一旦进入索引，规则就不再管它们了。\n" +
    "★★ 这件事只能由**你**决定怎么处理，插件不会替你动（三条路都有代价）：\n" +
    "  1) **只从索引里摘掉**（最简单，但历史里那份还在）：\n" +
    "     `git rm --cached -r -- <上面的路径>` 然后 commit。\n" +
    "     ⚠️ 这不是清除 —— clone 这个仓库的人**仍然能拿到历史里的那份**。\n" +
    "  2) **改写历史**（能真正清掉，但会改变所有 commit 的 SHA）：\n" +
    "     用 `git filter-repo`（或 `filter-branch`）把这些路径从全部历史里去掉。\n" +
    "     ⚠️ 所有协作者必须**重新 clone**；推送需要 **force push**；\n" +
    "        若仓库是公开的，**别人可能已经 fork / 缓存 / 被爬过** —— 那部分无法撤回。\n" +
    "  3) **换一个仓库**：把这些文件留在本地，远端仓库重建。\n" +
    "★ 若这些内容**已经推送到公开仓库**：先假设它已经泄露（改密钥/令牌），再处理历史。\n" +
    "★ 插件**不会**自动执行以上任何一条。";

  return {
    ok: true,
    tracked,
    advice,
    checkedPatterns: [...MEMORY_NAMES, ...MEMORY_DIRS.map((d) => `${d}/`)],
  };
}

export function installPreCommitHook(projectRoot, opts) {
  const enabled = opts?.enabled === true;

  const inside = git(projectRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.ok !== true || inside.stdout !== "true") {
    return { installed: false, reason: "这里不是 Git 工作区 —— 没有 hooks 目录可装。" };
  }

  const hp = git(projectRoot, ["rev-parse", "--git-path", "hooks"]);
  if (hp.ok !== true) {
    return { installed: false, reason: `取不到 hooks 目录：${hp.stderr || hp.error || "未知原因"}` };
  }
  const hooksDir = path.resolve(projectRoot, hp.stdout);
  const hookFile = path.join(hooksDir, "pre-commit");
  if (!isUnderReal(projectRoot, hooksDir).ok || !isUnderReal(projectRoot, hookFile).ok) {
    return {
      installed: false,
      reason: `hooks 目录逃出项目根边界（如 core.hooksPath 指向外部或含越界符号链接）⇒ 拒绝操作：${hooksDir}`,
      path: hookFile,
      unsafePath: true,
    };
  }
  try {
    if (fs.lstatSync(hooksDir).isSymbolicLink()) {
      return { installed: false, reason: `hooks 目录是符号链接 ⇒ 拒绝操作：${hooksDir}`, path: hookFile, unsafePath: true };
    }
  } catch {

  }
  try {
    if (fs.lstatSync(hookFile).isSymbolicLink()) {
      return { installed: false, reason: `pre-commit 钩子是符号链接 ⇒ 拒绝操作：${hookFile}`, path: hookFile, unsafePath: true };
    }
  } catch {

  }

  const MARK = "# dsh-ledger-memory:pre-commit:v1";
  const existing = readTextSafe(hookFile);

  if (!enabled) {
    if (existing === undefined) {
      return { installed: false, reason: "本来就没有 pre-commit 钩子（无需卸载）。", path: hookFile };
    }

    if (!existing.includes(MARK)) {
      return {
        installed: false,
        reason:
          "已有一个**不是本插件装的** `pre-commit` 钩子 —— 为免毁掉你的东西，不动它。" +
          "要卸掉本插件装的那个，请手动删掉含 `" +
          MARK +
          "` 的文件。",
        path: hookFile,
        foreign: true,
      };
    }
    try {
      fs.unlinkSync(hookFile);
      return { installed: false, removed: true, path: hookFile };
    } catch (e) {
      return { installed: false, reason: `删除失败：${String((e && e.message) || e)}`, path: hookFile };
    }
  }

  if (existing !== undefined && !existing.includes(MARK)) {
    return {
      installed: false,
      reason:
        "已有一个**不是本插件装的** `pre-commit` 钩子。**不覆盖** —— " +
        "覆盖会静默毁掉你原有的检查。若确实要装，请先自行移走那个钩子。",
      path: hookFile,
      foreign: true,
    };
  }

  const body =
    "#!/bin/sh\n" +
    MARK +
    "\n" +
    "#\n" +
    "# 在提交那一刻提醒：**记忆文件不该被提交**。\n" +
    "#\n" +
    "# ★★ 这不是安全边界：`git commit --no-verify` 会直接跳过本钩子；\n" +
    "#    改 `core.hooksPath` 也能绕开；别的提交工具根本不走这条路。\n" +
    "#    它只拦「走正常流程的人」。\n" +
    "#\n" +
    "# 卸载：直接删这个文件，或用插件的开关关掉（只删本插件装的那个）。\n" +
    "\n" +
    "bad=$(git diff --cached --name-only --diff-filter=ACMR | grep -E '(^|/)(LEDGER\\.md|DECISIONS\\.md|JOURNAL\\.md|GOALS\\.md|LESSONS\\.md|PRINCIPLES\\.md|SECURITY\\.md|\\.(dsh-ledger|ledger-memory)\\.json)$|(^|/)(decisions|lessons|goals|_ledger-archive|_ledger-log|_stash|_handoff|_backup|_temporary-items|_memory-map|_work-items|extensions)/' || true)\n" +
    "\n" +
    'if [ -n "$bad" ]; then\n' +
    '  echo "" >&2\n' +
    '  echo "✗ 这次提交里包含记忆文件（含用户原话 / 本机路径 / 私有项目名）：" >&2\n' +
    '  echo "$bad" | sed "s/^/    /" >&2\n' +
    '  echo "" >&2\n' +
    '  echo "  若确实要提交：git commit --no-verify（本钩子会被跳过）" >&2\n' +
    '  echo "  若不该提交：git restore --staged <路径>  把它移出暂存区" >&2\n' +
    '  echo "" >&2\n' +
    "  exit 1\n" +
    "fi\n" +
    "exit 0\n";

  try {
    ensureDir(hooksDir);
    fs.writeFileSync(hookFile, body, "utf8");

    let chmodOk = true;
    try {
      fs.chmodSync(hookFile, 0o755);
    } catch {
      chmodOk = false;
    }
    return {
      installed: true,
      path: hookFile,
      executable: chmodOk,
      note:
        "已装。★ 它是**提醒**，不是安全边界：`--no-verify` 会直接跳过；" +
        "`core.hooksPath` 改道也能绕开。",
    };
  } catch (e) {
    return { installed: false, reason: `写入钩子失败：${String((e && e.message) || e)}`, path: hookFile };
  }
}

export function shouldAutoStage(info) {
  if (inCrossProject()) return { allow: false, reason: '跨项目台账操作不暂存 Git 变更' };
  const projectRoot = typeof info?.projectRoot === "string" ? info.projectRoot : "";
  if (projectRoot === "") return { allow: false, reason: "没有项目根" };
  if (!fs.existsSync(path.join(projectRoot, ".git"))) {
    return { allow: false, reason: "项目不是 git 仓库" };
  }

  const mb = memoryBaseOf(info, projectRoot);
  let isV3 = false;
  try {
    isV3 = path.resolve(mb) !== path.resolve(projectRoot);
  } catch {
    isV3 = mb !== projectRoot;
  }

  if (isV3) {
    return {
      allow: false,
      v3: true,
      reason:
        "第三代目录布局（记忆在 " +
        mb +
        "）禁止自动暂存；清单里的 autoGitAdd 不能重新开启它。",
    };
  }

  const allow = info?.manifest?.autoGitAdd !== false;
  return { allow, reason: allow ? "平铺布局允许自动暂存（清单未关闭）" : "清单显式关闭" };
}

export function gitAdd(projectRoot, relPaths) {
  let unique = [...new Set(relPaths.filter((p) => typeof p === "string" && p !== ""))];
  if (unique.length === 0) return { ok: false, reason: "no paths" };

  const refused = [];
  try {
    const info = inspect(projectRoot);
    const mb = memoryBaseOf(info, projectRoot);
    const prResolved = path.resolve(projectRoot);
    const mbResolved = path.resolve(mb);

    if (mbResolved !== prResolved) {
      const kept = [];
      for (const p of unique) {
        let abs;
        try {
          abs = path.resolve(prResolved, p);
        } catch {
          abs = p;
        }
        if (abs === mbResolved || abs.startsWith(mbResolved + path.sep)) refused.push(p);
        else kept.push(p);
      }
      unique = kept;
    }
  } catch {

    return {
      ok: false,
      refused: unique,
      skipped: [],
      note: "无法确认记忆根，已拒绝暂存（fail closed，§3.1）",
    };
  }

  if (unique.length === 0) {
    return {
      ok: false,
      refused,
      skipped: [],
      note: `拒绝暂存私有记忆（§3.1）：${refused.join("、")}`,
    };
  }

  const skipped = [];
  let toAdd = unique;
  try {

    const r = git(projectRoot, ["check-ignore", "--", ...unique]);
    const marked = String(r.stdout ?? "")
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "");
    if (marked.length > 0) {
      const set = new Set(marked);
      skipped.push(...unique.filter((p) => set.has(p)));
      toAdd = unique.filter((p) => !set.has(p));
    }
  } catch {

    toAdd = unique;
  }

  if (toAdd.length === 0) {
    return { ok: true, skipped, staged: [], note: "全部被 .gitignore 挡住（这是预期行为）" };
  }

  const r = git(projectRoot, ["add", "--", ...toAdd]);

  if (r.ok !== true) {
    const msg = String(r.stderr ?? r.error ?? "");
    if (/ignored by one of your \.gitignore files/i.test(msg)) {
      return { ok: true, skipped: [...skipped, ...toAdd], staged: [], note: "git add 全部被忽略" };
    }
  }
  const out = skipped.length === 0 ? r : { ...r, skipped };

  return refused.length === 0 ? out : { ...out, refused };
}

export {
  defineGoalsTool,
  defineLessonsTool,
  definePrinciplesAccessTool,
  defineProposePrincipleTool,
} from "./part2-tools.js";
