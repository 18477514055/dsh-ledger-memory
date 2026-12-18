/**
 * V5 当前状态锚点 `STATE.md`（独立叶子模块 · 零额外 AI）
 *
 * 按用户对齐 Q7 落定双段合一设计（每项目一份，位于 `<memoryBase>/STATE.md`）：
 *   上半段「项目此刻全貌」：由插件脚本 0 AI 自动聚合（当前 Git 分支、最近改动文件、
 *     处于 in_progress / blocked 的 V5 卡片列表、最新 L1 焦点、累计净产出 outputTokens 与冷却候选数）；
 *   下半段「最近会话热现场」：按 conversationId 分条保留最近 3 场会话的游标、刚排除的死路与临时约束，
 *     由收尾工具（ledger_write / ledger_log_write）顺带更新，零新增模型步数，多对话并行互不覆盖！
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { ensureDir, isUnderReal, readTextSafe, stamp, writeFileAtomic } from "./base.js";
import { parseV5Header, scanV5LegacyBacklog } from "./v5-protocol.js";
import { evaluateV5CoolingCandidates, readV5WorkMeter } from "./v5-cooling.js";

/** 状态文件名与热现场结构化存储文件名（落在 memoryBase 内）。 */
export const V5_STATE_MD_REL = "STATE.md";
export const V5_STATE_JSON_REL = "_v5-state-sessions.json";
const V5_MAX_HOT_SESSIONS = 3;

/** 安全读取当前 git 分支与近期变更文件摘要（只读、短超时、绝不抛错）。 */
function v5GitSnapshot(projectRoot) {
  if (typeof projectRoot !== "string" || projectRoot === "") return { branch: "", dirtyFiles: [] };
  const opts = { cwd: projectRoot, encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] };
  let branch = "";
  let dirtyFiles = [];
  try {
    branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], opts).trim();
  } catch {
    branch = "";
  }
  try {
    const raw = execFileSync("git", ["status", "--porcelain"], opts).trim();
    if (raw !== "") {
      dirtyFiles = raw
        .split(/\r?\n/)
        .slice(0, 8)
        .map((l) => l.trim());
    }
  } catch {
    dirtyFiles = [];
  }
  return { branch, dirtyFiles };
}

/** 扫描当前处于 in_progress / blocked 状态的 V5 卡片（decisions / goals / lessons）。 */
function v5ActiveWorkCards(memBase, info) {
  const out = [];
  const dirs = [
    { kind: "decision", dirRel: info?.decisionsDir },
    { kind: "goal", dirRel: info?.goalsDir },
    { kind: "lesson", dirRel: info?.lessonsDir },
  ];
  for (const d of dirs) {
    if (typeof d.dirRel !== "string" || d.dirRel === "") continue;
    const dirAbs = path.resolve(memBase, d.dirRel);
    if (!isUnderReal(memBase, dirAbs).ok || !fs.existsSync(dirAbs)) continue;
    let names = [];
    try {
      names = fs
        .readdirSync(dirAbs)
        .filter((f) => f.endsWith(".md") && !/^(?:INDEX|README|SECURITY)\.md$/i.test(f))
        .sort()
        .reverse()
        .slice(0, 200);
    } catch {
      continue;
    }
    for (const fileName of names) {
      const abs = path.join(dirAbs, fileName);
      if (!isUnderReal(memBase, abs).ok) continue;
      const txt = readTextSafe(abs);
      if (txt === undefined) continue;
      const h = parseV5Header(txt);
      if (h.status !== "in_progress" && h.status !== "blocked") continue;
      out.push({
        key: fileName.replace(/\.md$/i, ""),
        status: h.status,
        statusLabel: h.statusLabel,
        title: h.title || fileName.replace(/\.md$/i, ""),
        progress: h.progress || h.summary || "",
      });
      if (out.length >= 8) return out;
    }
  }
  return out;
}

/** 读取最新一条 L1 回合小结（零外部依赖直接扫最新 week 文件尾行）。 */
function v5LatestL1Line(memBase, info) {
  const logRel = info?.logRel || "_ledger-log";
  const logAbs = path.resolve(memBase, logRel);
  if (!isUnderReal(memBase, logAbs).ok || !fs.existsSync(logAbs)) return "";
  try {
    const months = fs.readdirSync(logAbs).filter((d) => /^\d{4}-\d{2}$/.test(d)).sort().reverse();
    for (const m of months) {
      const mAbs = path.join(logAbs, m);
      if (!isUnderReal(memBase, mAbs).ok) continue;
      const weeks = fs.readdirSync(mAbs).filter((d) => /^week\d+$/i.test(d)).sort((a,b) => Number(b.slice(4)) - Number(a.slice(4)));
      for (const w of weeks) {
        const fAbs = path.join(mAbs, w, "L1-turns.md");
        if (!fs.existsSync(fAbs) || !isUnderReal(memBase, fAbs).ok) continue;
        const txt = readTextSafe(fAbs) ?? "";
        const lines = txt
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.startsWith("- "));
        if (lines.length > 0) return lines[lines.length - 1].slice(0, 200);
      }
    }
  } catch {
    /* ignore */
  }
  return "";
}

/** 读取多会话热现场槽位 JSON。 */
export function readV5HotSessions(memBase, strict = false) {
  const abs = path.join(memBase, V5_STATE_JSON_REL);
  const invalid = strict ? undefined : [];
  if (!isUnderReal(memBase, abs).ok) return invalid;
  try {
    const j = JSON.parse(fs.readFileSync(abs, 'utf8'));
    if (!Array.isArray(j?.sessions)) return invalid;
    const rows = j.sessions.filter(s => typeof s?.sessionId === 'string' && s.sessionId);
    if (strict && rows.length !== j.sessions.length) return invalid;
    return rows.slice(0, V5_MAX_HOT_SESSIONS);
  } catch (err) {
    return err.code === 'ENOENT' ? [] : invalid;
  }
}

/**
 * 写入/更新某个会话的热现场槽位（按 conversationId 隔离，保留最近 3 场会话）并同步刷新 STATE.md。
 */
export function updateV5SessionHotState(projectRoot, memBase, info, sid, patch = {}) {
  if (typeof memBase !== "string" || memBase === "") return { ok: false, reason: "memBase 为空" };
  const sessionId = String(sid || "default");
  const prevList = readV5HotSessions(memBase, true);
  if (!prevList) return {ok:false,reason:'会话热现场无法安全读取，已保留原文件'};
  const existing = prevList.find((x) => x.sessionId === sessionId) ?? {
    sessionId,
    cursor: "",
    deadEnds: [],
    tempRules: [],
    nextAction: "",
  };
  const normArr = (v, fallback) =>
    Array.isArray(v)
      ? v.map((s) => String(s ?? "").trim()).filter(Boolean).slice(0, 6)
      : typeof v === "string" && v.trim() !== ""
        ? [v.trim()]
        : fallback;

  const updated = {
    sessionId,
    updatedAt: stamp(new Date()),
    cursor: typeof patch.cursor === "string" && patch.cursor.trim() !== "" ? patch.cursor.trim() : existing.cursor,
    deadEnds: patch.deadEnds !== undefined ? normArr(patch.deadEnds, []) : existing.deadEnds,
    tempRules: patch.tempRules !== undefined ? normArr(patch.tempRules, []) : existing.tempRules,
    nextAction:
      typeof patch.nextAction === "string" && patch.nextAction.trim() !== ""
        ? patch.nextAction.trim()
        : existing.nextAction,
  };

  const nextList = [updated, ...prevList.filter((x) => x.sessionId !== sessionId)].slice(0, V5_MAX_HOT_SESSIONS);
  ensureDir(memBase);
  const saved = writeFileAtomic(
    path.join(memBase, V5_STATE_JSON_REL),
    `${JSON.stringify({ version: 5, updatedAt: updated.updatedAt, sessions: nextList }, null, 2)}\n`
  );
  if (!saved.ok) return saved;
  return refreshV5StateFile(projectRoot, memBase, info, { sessions: nextList });
}

// DSH 的会话 ID 常共享 session- 前缀；显示至可区分为止，匹配始终用完整 ID。
function sessionLabel(id, sessions) {
  let n = id.startsWith('session-') ? 16 : 8;
  while (n < id.length && sessions.some(s => s.sessionId !== id && s.sessionId.startsWith(id.slice(0,n)))) n++;
  return id.slice(0,n);
}

/**
 * 0 AI 刷新 `<memoryBase>/STATE.md`（双段合一：上半段脚本自动聚合全貌 + 下半段最近会话热现场）。
 */
export function refreshV5StateFile(projectRoot, memBase, info, opts = {}) {
  if (typeof memBase !== "string" || memBase === "") return { ok: false };
  const gitSnap = v5GitSnapshot(projectRoot);
  const activeCards = v5ActiveWorkCards(memBase, info);
  const latestL1 = v5LatestL1Line(memBase, info);
  const meter = readV5WorkMeter(memBase);
  const sessions = Array.isArray(opts.sessions) ? opts.sessions : readV5HotSessions(memBase);
  const now = stamp(new Date());
  const pv = Number.isFinite(info?.manifest?.protocolVersion) ? Math.floor(info.manifest.protocolVersion) : 1;
  const legacyBacklogCount = scanV5LegacyBacklog(memBase, info).length;
  const coolingEval =
    typeof info?.activeText === "string" && info.activeText !== ""
      ? evaluateV5CoolingCandidates(info.activeText, meter)
      : { candidates: [] };

  const lines = [
    `# 当前状态（STATE · 自动刷新于 ${now}）`,
    "",
    "## 一、项目此刻全貌（插件 0 AI 自动聚合）",
    `- **协议与刻度**：V${pv}${legacyBacklogCount > 0 ? `（待补 V5 抬头 ${legacyBacklogCount} 张，可用 \`ledger_migrate({op:"v5"})\`）` : "（V5 抬头已齐）"} · **分支**：${gitSnap.branch || "（非 Git 或未检出）"} · **累计净产出**：${meter.ok === false ? meter.reason : meter.cumOutputTokens.toLocaleString("en-US") + ' outputTokens'}`,
  ];
  if (coolingEval.candidates.length > 0) {
    lines.push(
      `- **冷却候选（可用 \`ledger_archive({blocks:[...]})\` 低门槛下沉）**：${coolingEval.candidates
        .slice(0, 4)
        .map((c) => `${c.id}「${c.key}」→${c.suggestedLabel}`)
        .join(" · ")}`
    );
  }
  if (gitSnap.dirtyFiles.length > 0) {
    lines.push(`- **工作区近期变动**：${gitSnap.dirtyFiles.join(" · ")}`);
  }
  if (latestL1 !== "") {
    lines.push(`- **最近 L1 焦点**：${latestL1.replace(/^-\s*/, "")}`);
  }
  if (activeCards.length > 0) {
    lines.push("- **推进中 / 受阻卡片**：");
    for (const c of activeCards) {
      lines.push(`  - \`${c.key}\` [${c.statusLabel}] ${c.title}${c.progress ? ` —— ${c.progress.slice(0, 80)}` : ""}`);
    }
  } else {
    lines.push("- **推进中 / 受阻卡片**：（暂无显式标记 `in_progress` / `blocked` 的 V5 卡片）");
  }

  const overview = lines.join("\n");
  lines.push("");
  lines.push("## 二、最近会话热现场（按会话隔离 · 保留最近 3 场）");
  if (sessions.length === 0) {
    lines.push("- （尚无会话热现场记录；可在 `ledger_write` / `ledger_log_write` 传 `hotState` 顺带刷新）");
  } else {
    for (const s of sessions) {
      const shortId = sessionLabel(s.sessionId, sessions);
      lines.push(`### 会话 \`${shortId}\`（${s.updatedAt || ""}）`);
      if (s.cursor) lines.push(`- **当前游标**：${s.cursor}`);
      if (s.nextAction) lines.push(`- **紧接着做**：${s.nextAction}`);
      if (Array.isArray(s.deadEnds) && s.deadEnds.length > 0) {
        lines.push(`- **刚排除的死路（别重踩）**：${s.deadEnds.join("；")}`);
      }
      if (Array.isArray(s.tempRules) && s.tempRules.length > 0) {
        lines.push(`- **本轮临时约束**：${s.tempRules.join("；")}`);
      }
    }
  }

  const md = `${lines.join("\n")}\n`;
  ensureDir(memBase);
  const abs = path.join(memBase, V5_STATE_MD_REL);
  const wr = writeFileAtomic(abs, md);
  return { ok: wr.ok === true, relPath: V5_STATE_MD_REL, text: md, overview, sessions };
}

/** 渲染供开局/注入拼接的紧凑当前态锚点块（≤ 1,200 字符）。 */
export function renderV5StateInjectionBlock(projectRoot, memBase, info, currentSid) {
  const res = refreshV5StateFile(projectRoot, memBase, info);
  if (res.ok !== true || typeof res.text !== "string") return "";
  // 磁盘仍保留三场完整记录；注入仅本场带临时约束，其他会话作交接参考。
  const clip = (s,n) => s.length > n ? `${s.slice(0,n-1)}…` : s;
  const sessions = [...res.sessions].sort((a,b) => Number(b.sessionId === currentSid) - Number(a.sessionId === currentSid));
  const hot = sessions.map(s => {
    const own = s.sessionId === currentSid;
    const fields = [`- ${own ? '当前会话' : '交接参考'} \`${sessionLabel(s.sessionId, sessions)}\``];
    if (s.cursor) fields.push(`游标：${s.cursor}`);
    if (s.nextAction) fields.push(`下一步：${s.nextAction}`);
    if (s.deadEnds?.length && Array.isArray(s.deadEnds)) fields.push(`死路：${s.deadEnds.join('；')}`);
    if (own && Array.isArray(s.tempRules) && s.tempRules.length) fields.push(`本轮临时约束：${s.tempRules.join('；')}`);
    return clip(fields.join(' · ').replace(/[\r\n]+/g,' '), own ? 340 : 160);
  });
  const title = '\n\n### 此刻状态锚点\n';
  const tail = hot.length ? `\n## 二、最近会话热现场\n${hot.join('\n')}` : '';
  return title + clip(res.overview, 1200 - title.length - tail.length) + tail;
}
