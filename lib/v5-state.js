/**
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

import { ensureDir, isUnderReal, stamp, writeFileAtomic } from "./base.js";
import { scanV5LegacyBacklog } from "./v5-protocol.js";
import { clipField, readRecoveryL1, recoveryScope, RECOVERY_CHECK } from './recovery-state.js';
import { evaluateV5CoolingCandidates, readV5WorkMeter } from "./v5-cooling.js";
import { temporaryContext, temporaryHistoryFilter } from './temporary-items.js';

/** 状态文件名与热现场结构化存储文件名（落在 memoryBase 内）。 */
export const V5_STATE_MD_REL = "STATE.md";
export const V5_STATE_JSON_REL = "_v5-state-sessions.json";
const V5_MAX_HOT_SESSIONS = 3;

/** 安全读取当前 git 分支与近期变更文件摘要（只读、短超时、绝不抛错）。 */
function v5GitSnapshot(projectRoot) {
  if (typeof projectRoot !== "string" || projectRoot === "") return { branch: "", dirtyFiles: [] };
  const opts = { cwd: projectRoot, encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } };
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

// Do not apply presentation caps before scanning. The same guarded pass as
// migration counts legacy cards and collects all explicitly unfinished work.
function workCards(memBase, info) {
  const cards = [], errors = [];
  let scanned = 0;
  const legacy = scanV5LegacyBacklog(memBase, info, errors, ({ key, dirRel, header: h }) => {
    scanned++;
    if (h.status === 'in_progress' || h.status === 'blocked') {
      cards.push({ key, dirRel, status: h.status, label: h.statusLabel, title: h.title || key,
        progress: h.progress || h.summary || '', updated: h.updated || '' });
    }
  }).length;
  cards.sort((a, b) => Number(b.status === 'blocked') - Number(a.status === 'blocked') ||
    b.updated.localeCompare(a.updated) || b.key.localeCompare(a.key, 'en', {numeric:true}));
  return { cards, errors, scanned, legacy };
}

/** 读取多会话热现场槽位 JSON。 */
export function readV5HotSessions(memBase, strict = false) {
  const abs = path.join(memBase, V5_STATE_JSON_REL);
  const invalid = strict ? undefined : [];
  if (!isUnderReal(memBase, abs).ok) return invalid;
  try {
    const j = JSON.parse(fs.readFileSync(abs, 'utf8'));
    if (!Array.isArray(j?.sessions)) return invalid;
    const seen = new Set();
    const rows = j.sessions.filter(s => {
      if (typeof s?.sessionId !== 'string' || !s.sessionId.trim() || seen.has(s.sessionId)) return false;
      if (['cursor','nextAction','files','did','issues'].some(k => s[k] !== undefined && typeof s[k] !== 'string')) return false;
      if (['deadEnds','tempRules'].some(k => s[k] !== undefined && (!Array.isArray(s[k]) || s[k].some(v => typeof v !== 'string')))) return false;
      seen.add(s.sessionId);
      return true;
    });
    if (strict && (rows.length !== j.sessions.length || rows.length > V5_MAX_HOT_SESSIONS)) return invalid;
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
  if (typeof sid !== 'string' || !sid.trim()) return { ok: false, reason: '缺少会话 ID，未合并到共享槽位' };
  const sessionId = sid;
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
      ? v.map((s) => String(s ?? "").trim()).filter(Boolean)
      : typeof v === "string" && v.trim() !== ""
        ? [v.trim()]
        : fallback;

  // Omitted fields survive partial saves. Explicit empty strings clear stale
  // actions or blockers without requiring the caller to invent filler text.
  const text = key => typeof patch[key] === 'string' ? patch[key].trim() : existing[key] || '';
  const now = stamp(new Date());
  const updated = {
    sessionId,
    updatedAt: now,
    cursor: text('cursor'), did: text('did'), issues: text('issues'), files: text('files'),
    deadEnds: patch.deadEnds !== undefined ? normArr(patch.deadEnds, []) : existing.deadEnds,
    tempRules: patch.tempRules !== undefined ? normArr(patch.tempRules, []) : existing.tempRules,
    tempRulesAt: patch.tempRules !== undefined ? now : existing.tempRulesAt || existing.updatedAt,
    nextAction: text('nextAction'),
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
  const gitSnap = v5GitSnapshot(info?.isGitRepo === false ? '' : projectRoot);
  const { cards: activeCards, errors, scanned, legacy } = workCards(memBase, info);
  const history = readRecoveryL1(memBase, info, opts.currentSid);
  const latest = history.rows[0];
  const meter = readV5WorkMeter(memBase);
  const slots = Array.isArray(opts.sessions) ? opts.sessions : readV5HotSessions(memBase, true);
  const sessions = slots || [];
  const warnings = [!slots && '热现场源不可读，保留原 STATE', errors.length && `卡片缺口 ${errors.length} 处`,
    history.unreadable && `L1 未读 ${history.unreadable} 处`, history.invalid && `L1 无效 ${history.invalid} 行`].filter(Boolean);
  const now = stamp(new Date());
  const pv = Number.isFinite(info?.manifest?.protocolVersion) ? Math.floor(info.manifest.protocolVersion) : 1;
  const coverage = `已读 ${scanned} 卡，待补 V5 抬头 ${legacy} 张`;
  const coolingEval =
    typeof info?.activeText === "string" && info.activeText !== ""
      ? evaluateV5CoolingCandidates(info.activeText, meter)
      : { candidates: [] };

  const lines = [
    `# 当前状态（STATE · 自动刷新于 ${now}）`,
    "",
    "## 一、项目此刻全貌（插件 0 AI 自动聚合）",
    `- **协议与刻度**：V${pv}（${coverage}） · **分支**：${gitSnap.branch || "（非 Git 或未检出）"} · **累计净产出**：${meter.ok === false ? meter.reason : meter.cumOutputTokens.toLocaleString("en-US") + ' outputTokens'}`,
    `- ${RECOVERY_CHECK}`,
  ];
  if (warnings.length) lines.push(`- **覆盖缺口**：${warnings.join('；')}`, ...errors.map(e => `  - ${e}`));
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
  if (latest) {
    // Shared file must never identify its last reader as the current user.
    lines.push(`- **最近 L1 焦点**（项目参考，非主线判定）：${latest.at} ${latest.title} · 会话：${latest.sessionId || '未知'} · \`${latest.rel}:${latest.line}\``,
      `  - 已做：${latest.did || '未记录'} · 未完/卡点：${latest.issues || '未记录'} · 当时下一步：${latest.next || '未记录'} · 文件：${latest.files || '未记录'}`);
  }
  if (activeCards.length > 0) {
    lines.push(`- **推进中 / 受阻卡片**：${activeCards.length} 张`);
    for (const c of activeCards) {
      lines.push(`  - \`${c.key}\` [${c.label}] ${c.title}${c.progress ? ` —— ${clipField(c.progress, 80)}` : ""} · \`${c.dirRel}/${c.key}.md\``);
    }
  } else {
    lines.push("- **推进中 / 受阻卡片**：已读卡片中未见显式标记 `in_progress` / `blocked`。");
  }

  const overview = lines.join("\n");
  const retired = temporaryHistoryFilter(info);
  lines.push("");
  lines.push("## 二、最近会话热现场（按会话隔离 · 保留最近 3 场；临时约束仅属原会话原轮，不是跨会话授权）");
  if (sessions.length === 0) {
    lines.push("- （尚无会话热现场记录；可在 `ledger_write` / `ledger_log_write` 传 `hotState` 顺带刷新）");
  } else {
    for (const s of sessions) {
      const shortId = sessionLabel(s.sessionId, sessions);
      lines.push(`### 会话 \`${shortId}\`（${s.updatedAt || ""}）`);
      if (s.cursor) lines.push(`- **当前游标**：${s.cursor}`);
      lines.push(`- **已做**：${s.did || '未记录'}`, `- **未完/卡点**：${s.issues || '未记录'}`);
      if (s.files) lines.push(`- **文件/证据**：${s.files}`);
      if (s.nextAction) lines.push(`- **当时下一步**：${s.nextAction}`);
      if (Array.isArray(s.deadEnds) && s.deadEnds.length > 0) {
        lines.push(`- **刚排除的死路（别重踩）**：${s.deadEnds.join("；")}`);
      }
      const legacy = Array.isArray(s.tempRules) ? s.tempRules.filter(rule => !retired(rule)) : [];
      if (legacy.length) {
        lines.push(`- **原轮临时约束**（${s.tempRulesAt || s.updatedAt || '时间未知'}）：${legacy.join("；")}`);
      }
      const related = temporaryContext(info,{sessionId:s.sessionId,client:'dsh',query:s.cursor || ''});
      if (related) lines.push(`- **相关临时事项**（仅为索引，非授权）：${related.replace(/\n/g, '；')} · ledger_map → temporary.read`);
    }
  }

  const md = `${lines.join("\n")}\n`;
  ensureDir(memBase);
  const abs = path.join(memBase, V5_STATE_MD_REL);
  const wr = slots && writeFileAtomic(abs, md);
  if (slots && !wr.ok) warnings.push('STATE.md 未刷新');
  return { ok: wr?.ok === true, relPath: V5_STATE_MD_REL, text: md, overview, sessions,
    warnings, activeCards, latest, latestOwn: history.rows.find(e => e.mine), gitSnap, scanned,
    cooling: coolingEval.candidates.slice(0, 4).map(c => `${c.id}「${c.key}」`), outputTokens: meter.cumOutputTokens };
}

// Give each nonempty field its own share of the remaining space. Unused space
// from short values goes to longer ones; do not cut a fully assembled slot.
function fitFields(fields, budget) {
  const parts = fields.filter(([,v]) => v).map(([key,value]) => ({ label: ` · ${key}：`, value }));
  let left = budget - parts.reduce((sum, p) => sum + p.label.length, 0);
  let n = parts.length;
  for (const p of [...parts].sort((a,b) => a.value.length - b.value.length)) {
    p.text = clipField(p.value, Math.floor(left / n--));
    left -= p.text.length;
  }
  return parts.map(p => p.label + p.text).join('');
}

export function renderV5StateInjectionBlock(projectRoot, memBase, info, currentSid) {
  const res = refreshV5StateFile(projectRoot, memBase, info, {currentSid});
  if (typeof res.text !== 'string') return '';
  const { latest, latestOwn, warnings, activeCards, gitSnap } = res;
  const retired = temporaryHistoryFilter(info);
  const sessions = [...res.sessions].sort((a,b) => Number(b.sessionId === currentSid) - Number(a.sessionId === currentSid));
  const hot = sessions.map(s => {
    const own = s.sessionId === currentSid;
    const prefix = `- ${own ? '当前会话' : '交接参考'} #${res.sessions.indexOf(s)+1} \`${clipField(sessionLabel(s.sessionId, sessions), 24)}\` ${clipField(s.updatedAt, 19)}`;
    return prefix + fitFields([
      ['游标', s.cursor], ['已做', s.did || '未记录'], ['未完', s.issues || '未记录'], ['下一步', s.nextAction],
      ['文件', s.files], ['死路', Array.isArray(s.deadEnds) && s.deadEnds.join('；')],
      ['原轮临时约束', own && Array.isArray(s.tempRules) && s.tempRules.filter(rule => !retired(rule)).join('；')],
    ], (own ? 395 : 166) - prefix.length);
  });
  const title = '\n\n### 此刻状态锚点\n' + RECOVERY_CHECK +
    '\n临时约束仅原会话原轮，续接核实是否仍有效；交接不作授权。… 见记忆根 STATE.md、_v5-state-sessions.json（# 槽序）。\n' +
    (warnings.length ? `覆盖缺口：${warnings.join('；')}\n` : '');
  const tail = hot.length ? `\n## 二、最近会话热现场\n${hot.join('\n')}` : '';
  const status = `分支：${clipField(gitSnap.branch, 30) || '未知'} · 已读 ${res.scanned} 卡，推进中/受阻 ${activeCards.length}`;
  const focus = latest ? `\n最近 L1（${recoveryScope(latest)} ${latest.at}）` : '';
  const budget = 1200 - title.length - tail.length - status.length - focus.length;
  const project = fitFields([
    ['卡号', activeCards.slice(0, 8).map(c => `${c.key}[${c.label}]`).join('、') + (activeCards.length > 8 ? '…' : '')],
    ['变动', gitSnap.dirtyFiles.join('、')],
    ['冷却候选', res.cooling.join('、')], ['累计净产出', res.outputTokens && `${res.outputTokens} outputTokens`],
  ], latest ? Math.floor(budget * 0.4) : budget);
  const details = fitFields([
    ['焦点', latest?.title], ['已做', latest?.did], ['未完', latest?.issues], ['当时下一步', latest?.next],
    ['本会话另见', latestOwn && latestOwn !== latest && `${latestOwn.title} ${latestOwn.rel}:${latestOwn.line}`],
  ], budget - project.length);
  return title + status + project + focus + details + tail;
}
