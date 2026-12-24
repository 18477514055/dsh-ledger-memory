/**
 * V5 协议基座（独立叶子模块 · 零额外 AI）：
 *   1. 11 态反馈标签表（active / in_progress / blocked / unverified /
 *      failed / rejected / done / superseded / deferred / deprecated / custom）；
 *   2. 前 20–30 行标准 V5 抬头解析、渲染与指纹协同（完美兼容 V2/V3/V4 老卡）；
 *   3. 新卡 supersedes 自动回写旧卡状态（写前备份 + 重算三重指纹）；
 *   4. 可断点续传的老卡全量 V5 抬头分批升级进度引擎（每批 15–20 张）。
 *
 * 约束：只 import node:*、./base.js、./backup.js、./fingerprint.js，绝不成环，
 * 且所有顶层标识符均带 v5 / V5_ 前缀，避免与既有模块产生重名声明。
 */

import fs from "node:fs";
import path from "node:path";

import { isUnderReal, readTextSafe, stamp, toGitRel, writeFileAtomic } from "./base.js";
import { backupBeforeWrite } from "./backup.js";
import { applyFingerprint3, decodeKey, projectOf, readFingerprint3, verifySeal } from "./fingerprint.js";

/** V5 协议版本号常量（供温和升级与清单校验使用）。 */
export const V5_PROTOCOL_VERSION = 5;

/** 老卡分批补齐抬头的断点续传进度文件名（落在 memoryBase 内）。 */
export const V5_UPGRADE_PROGRESS_REL = "_v5-upgrade-progress.json";

/** 11 态完整规格表：每个状态都绑定明确的记忆地图过滤与唤醒行为。 */
export const V5_STATUS_SPECS = Object.freeze({
  active: Object.freeze({
    code: "active",
    label: "生效中",
    group: "active",
    inRegularMap: true,
    inWarningPool: false,
    weightMultiplier: 1.0,
    hint: "当前正在执行的规则、有效设计或现行真值",
  }),
  in_progress: Object.freeze({
    code: "in_progress",
    label: "推进中",
    group: "active",
    inRegularMap: true,
    inWarningPool: false,
    weightMultiplier: 1.25,
    hint: "正在推进的任务或方案（须写明做到哪）",
  }),
  blocked: Object.freeze({
    code: "blocked",
    label: "受阻卡住",
    group: "active",
    inRegularMap: true,
    inWarningPool: false,
    weightMultiplier: 1.2,
    hint: "明确卡在外部/内部依赖（须写明缺什么才能解）",
  }),
  unverified: Object.freeze({
    code: "unverified",
    label: "待验证",
    group: "active",
    inRegularMap: true,
    inWarningPool: false,
    weightMultiplier: 0.85,
    hint: "写下了但尚未实测核验（唤醒时强制挂 ⚠️未验证 标记）",
  }),
  failed: Object.freeze({
    code: "failed",
    label: "试错失败",
    group: "warning",
    inRegularMap: false,
    inWarningPool: true,
    weightMultiplier: 0,
    hint: "试过并证实跑不通（平时退出常规榜，踩中同方案高优弹防重踩警示）",
  }),
  rejected: Object.freeze({
    code: "rejected",
    label: "主动否决",
    group: "warning",
    inRegularMap: false,
    inWarningPool: true,
    weightMultiplier: 0,
    hint: "明确拍板不做（平时静默，再次提议同方向时弹回理由）",
  }),
  done: Object.freeze({
    code: "done",
    label: "已完成",
    group: "retired",
    inRegularMap: false,
    inWarningPool: false,
    weightMultiplier: 0.25,
    hint: "已交付并验证通过的历史事实（降权退出前排，可随时查阅）",
  }),
  superseded: Object.freeze({
    code: "superseded",
    label: "已被替代",
    group: "retired",
    inRegularMap: false,
    inWarningPool: false,
    weightMultiplier: 0,
    hint: "旧结论已被新卡推翻（硬剔除常规榜，检索命中时自动重定向到 replaced_by）",
  }),
  deferred: Object.freeze({
    code: "deferred",
    label: "暂缓搁置",
    group: "retired",
    inRegularMap: false,
    inWarningPool: false,
    weightMultiplier: 0.2,
    hint: "以后可能做、当前暂缓（注明重启条件）",
  }),
  deprecated: Object.freeze({
    code: "deprecated",
    label: "已废弃",
    group: "retired",
    inRegularMap: false,
    inWarningPool: false,
    weightMultiplier: 0,
    hint: "依赖前提已消失、不再适用（硬剔除常规榜，仅留磁盘供考古）",
  }),
  custom: Object.freeze({
    code: "custom",
    label: "自定义",
    group: "active",
    inRegularMap: true,
    inWarningPool: false,
    weightMultiplier: 1.0,
    hint: "开发者主动要求时的特别标记（需配 customLabel，默认按 active 权重正常展示）",
  }),
});

export const V5_STATUS_LIST = Object.freeze(Object.keys(V5_STATUS_SPECS));

export const V5_CONFIDENCE_LIST = Object.freeze(["verified", "inferred", "unverified"]);

/** 校验并归一化状态名（非法值返回 undefined）。 */
export function v5NormalizeStatus(raw) {
  if (typeof raw !== "string") return undefined;
  const k = raw.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(V5_STATUS_SPECS, k) ? k : undefined;
}

/** 获取状态规格（含未标注老卡 legacy 的降权规格）。 */
export function v5StatusSpecOf(status) {
  const norm = v5NormalizeStatus(status);
  if (norm !== undefined) return V5_STATUS_SPECS[norm];
  return {
    code: "legacy",
    label: "未标注",
    group: "legacy",
    inRegularMap: true,
    inWarningPool: false,
    weightMultiplier: 0.6,
    hint: "尚未补充 V5 抬头的存量旧卡（取消缺值红利，不再压过现行卡）",
  };
}

/** 把字符串或数组解析成干净去重的小数组（用于 scope / triggers / files / supersedes）。 */
export function v5NormalizeList(val, maxItems = 16) {
  if (typeof val === "string" && val.trimStart().startsWith("[")) {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) val = parsed;
    } catch {
      // 早期输出混排裸值与 JSON 引号项，只在引号之外切分。
      val = (val.slice(val.indexOf("[") + 1).replace(/\]\s*$/, "")
        .match(/"(?:\\.|[^"\\])*"|[^",，、;；|]+/g) ?? []).map((item) => {
          try { return item.startsWith('"') ? JSON.parse(item) : item; } catch { return item; }
        });
    }
  }
  const arr = Array.isArray(val)
    ? val
    : typeof val === "string"
      ? val
          .replace(/^\[/, "")
          .replace(/\]$/, "")
          .split(/[,，、;；|]/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const s = String(item ?? "")
      .trim()
      .replace(/^["'`]+|["'`]+$/g, "")
      .trim();
    if (s === "" || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** 序列化行内 YAML 列表（保持单行紧凑、人可读、零依赖）。 */
function v5FormatYamlList(items) {
  const clean = v5NormalizeList(items);
  if (clean.length === 0) return "[]";
  return clean.some((x) => /[,，、;；|\[\]:#"`\r\n]/.test(x))
    ? JSON.stringify(clean).replace(/`/g, "\\u0060") : `[${clean.join(", ")}]`;
}

/** 提取正文里的单行字段（兼容老版教训/经验卡格式）。 */
function v5ExtractLineField(headText, patterns) {
  for (const re of patterns) {
    const m = headText.match(re);
    if (m && typeof m[1] === "string" && m[1].trim() !== "") {
      return m[1].trim();
    }
  }
  return "";
}

/**
 * 解析文件前 20–30 行的 V5 标准抬头（只扫描前 3.2 KB，零 AI、毫秒级）。
 * 100% 兼容：
 *   - V5 标题下结构化抬头块（不与 dsh-fp-front / ledger-fp-front 的 --- 冲突，保留第 1 行为标题）；
 *   - 外部手写的 YAML frontmatter（含 status: 字段）；
 *   - V2/V3/V4 存量无抬头老卡（自动标 legacy: true 并温和抽取 files/scope/fix/cause）。
 */
export function parseV5Header(text) {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  const head = src.slice(0, 3200);
  const fmMatch = head.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  const fmRaw = fmMatch ? fmMatch[1] : "";
  const afterFm = fmMatch ? head.slice(fmMatch[0].length) : head;

  const kv = Object.create(null);
  if (fmRaw !== "") {
    for (const line of fmRaw.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
      if (!m) continue;
      const k = m[1].trim();
      if (k === "dsh-fp-front" || k === "ledger-fp-front") continue;
      kv[k] = m[2].trim().replace(/^["']|["']$/g, "");
    }
  }

  // 解析 V5 标题下结构化抬头行（如 `> **V5抬头**：`status: custom`（架构冻结） · `confidence: verified` ...`）
  const v5MetaLine = v5ExtractLineField(afterFm, [/^>\s*\*\*V5抬头\*\*\s*[:：]\s*(.+)$/m]);
  const v5ScopeLine = v5ExtractLineField(afterFm, [/^>\s*\*\*范围与触发\*\*\s*[:：]\s*(.+)$/m]);
  const v5RelLine = v5ExtractLineField(afterFm, [/^>\s*\*\*替代关系\*\*\s*[:：]\s*(.+)$/m]);
  const extractInlineField = (line, keyName) => {
    if (!line) return "";
    const m = line.match(new RegExp("`" + keyName + ":\\s*([^`]+)`"));
    return m ? m[1].trim() : "";
  };
  // 标准块更新后优先于外部 YAML 中的旧值，混合格式仍从 YAML 补齐缺项。
  kv.status = extractInlineField(v5MetaLine, "status") || kv.status;
  for (const [line, keys] of [[v5MetaLine, ["confidence", "created", "updated"]],
    [v5ScopeLine, ["scope", "triggers", "files"]], [v5RelLine, ["supersedes", "replaced_by"]]]) {
    for (const key of keys) kv[key] = extractInlineField(line, key) || kv[key];
  }
  if (!kv.customLabel) {
    const clm = v5MetaLine.match(/`status:\s*custom`（([^）]+)）/);
    if (clm) kv.customLabel = clm[1].trim();
    else kv.customLabel = extractInlineField(v5MetaLine, "customLabel");
  }

  const parsedStatus = v5NormalizeStatus(kv.status);
  const isV5 = parsedStatus !== undefined;
  const status = parsedStatus ?? "legacy";
  const customLabel = kv.customLabel || kv.custom_label || "";
  const confidence = V5_CONFIDENCE_LIST.includes(kv.confidence) ? kv.confidence : isV5 ? "verified" : "unverified";
  const created = kv.created || v5ExtractLineField(afterFm, [/^-\s*(?:日期|时间)\s*[:：]\s*(.+)$/m]);
  const updated = kv.updated || created;
  const scope = v5NormalizeList(
    kv.scope || [v5ExtractLineField(afterFm, [/^-\s*适用范围\s*[:：]\s*(.+)$/m])],
    12
  );
  const triggers = v5NormalizeList(kv.triggers, 16);
  const files = v5NormalizeList(
    kv.files || v5ExtractLineField(afterFm, [/^-\s*(?:相关文件|关联锚点|出处)\s*[:：]\s*(.+)$/m]),
    12
  );
  const supersedes = v5NormalizeList(kv.supersedes, 8);
  const replacedBy = (kv.replaced_by || kv.replacedBy || "").trim();

  // 解析正文顶部的三行精要块（结论与边界 / 进度与去向 / 为何如此或为何失败不做）
  const summary =
    v5ExtractLineField(afterFm, [
      /^>\s*\*\*结论与边界\*\*\s*[:：]\s*(.+)$/m,
      /^-\s*正解\s*[:：]\s*(.+)$/m,
      /^-\s*标题\s*[:：]\s*(.+)$/m,
    ]) || "";
  const progress = v5ExtractLineField(afterFm, [/^>\s*\*\*进度与去向\*\*\s*[:：]\s*(.+)$/m]);
  const rationale =
    v5ExtractLineField(afterFm, [
      /^>\s*\*\*为何如此[^*]*\*\*\s*[:：]\s*(.+)$/m,
      /^-\s*根因\s*[:：]\s*(.+)$/m,
    ]) || "";

  // 标题回退
  const headingLine = afterFm
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /^#{1,3}\s+/.test(l));
  const title =
    kv.title ||
    (/^##\s+目标\s+\S+/m.test(afterFm) ? v5ExtractLineField(afterFm, [/^-\s*title\s*[:：]\s*(.+)$/mi]) : '') ||
    (headingLine
      ? headingLine
          .replace(/^#+\s*/, "")
          .replace(/\s*<!--\s*(?:dsh-id|ledger-id):[^>]*-->\s*$/, "")
          .trim()
      : "");

  return {
    isV5,
    legacy: !isV5,
    status,
    statusLabel: status === "custom" && customLabel ? `自定义:${customLabel}` : v5StatusSpecOf(status).label,
    customLabel,
    confidence,
    title,
    created,
    updated,
    scope,
    triggers,
    files,
    supersedes,
    replacedBy,
    summary,
    progress,
    rationale,
  };
}

/** 渲染紧跟标题后的标准前 20 行 V5 抬头块（零冲突于三重指纹 YAML 载体）。 */
export function renderV5SummaryCallout(meta) {
  const lines = [];
  const st = v5NormalizeStatus(meta.status) ?? "active";
  const stPart =
    st === "custom" && meta.customLabel
      ? `\`status: custom\`（${meta.customLabel}）`
      : `\`status: ${st}\``;
  const metaParts = [
    stPart,
    `\`confidence: ${meta.confidence || "verified"}\``,
    ...(meta.created ? [`\`created: ${meta.created}\``] : []),
    ...(meta.updated ? [`\`updated: ${meta.updated}\``] : []),
  ];
  lines.push(`> **V5抬头**：${metaParts.join(" · ")}`);

  const scopeParts = [];
  if (Array.isArray(meta.scope) && meta.scope.length > 0) scopeParts.push(`\`scope: ${v5FormatYamlList(meta.scope)}\``);
  if (Array.isArray(meta.triggers) && meta.triggers.length > 0) scopeParts.push(`\`triggers: ${v5FormatYamlList(meta.triggers)}\``);
  if (Array.isArray(meta.files) && meta.files.length > 0) scopeParts.push(`\`files: ${v5FormatYamlList(meta.files)}\``);
  if (scopeParts.length > 0) lines.push(`> **范围与触发**：${scopeParts.join(" · ")}`);

  const relParts = [];
  if (Array.isArray(meta.supersedes) && meta.supersedes.length > 0) {
    relParts.push(`\`supersedes: ${v5FormatYamlList(meta.supersedes)}\``);
  }
  if (typeof meta.replacedBy === "string" && meta.replacedBy.trim() !== "") {
    relParts.push(`\`replaced_by: ${meta.replacedBy.trim()}\``);
  }
  if (relParts.length > 0) lines.push(`> **替代关系**：${relParts.join(" · ")}`);

  if (typeof meta.summary === "string" && meta.summary.trim() !== "") {
    lines.push(`> **结论与边界**：${meta.summary.trim().replace(/\r?\n+/g, " ")}`);
  }
  if (typeof meta.progress === "string" && meta.progress.trim() !== "") {
    lines.push(`> **进度与去向**：${meta.progress.trim().replace(/\r?\n+/g, " ")}`);
  }
  if (typeof meta.rationale === "string" && meta.rationale.trim() !== "") {
    lines.push(`> **为何如此 / 为何失败或不做**：${meta.rationale.trim().replace(/\r?\n+/g, " ")}`);
  }
  return lines.join("\n");
}

/**
 * 将 V5 标准抬头写入任意卡片文本的标题正下方（前 10–20 行）：
 *   1. 保留第 1 行为卡片标题（100% 兼容 cardHeadingOf / parseLessonEntries / applyFingerprint3）；
 *   2. 传入 fpIdentity 或原文本带有效指纹时，经 applyFingerprint3 自动重算三载体自证位。
 */
export function applyV5HeaderToText(rawText, patch = {}, fpIdentity = undefined) {
  const orig = String(rawText ?? "").replace(/^\uFEFF/, "");
  const r3 = readFingerprint3(orig);
  const existing = parseV5Header(orig);
  const nowDay = stamp(new Date()).slice(0, 10);

  const status = v5NormalizeStatus(patch.status) ?? (existing.isV5 ? existing.status : "active");
  const customLabel =
    typeof patch.customLabel === "string" ? patch.customLabel.trim() : existing.customLabel;
  const confidence = V5_CONFIDENCE_LIST.includes(patch.confidence)
    ? patch.confidence
    : existing.isV5
      ? existing.confidence
      : "verified";
  const title = typeof patch.title === "string" && patch.title.trim() !== "" ? patch.title.trim() : existing.title;
  const created =
    typeof patch.created === "string" && patch.created.trim() !== ""
      ? patch.created.trim()
      : existing.created || nowDay;
  const updated =
    typeof patch.updated === "string" && patch.updated.trim() !== "" ? patch.updated.trim() : nowDay;
  const scope = patch.scope !== undefined ? v5NormalizeList(patch.scope, 12) : existing.scope;
  const triggers = patch.triggers !== undefined ? v5NormalizeList(patch.triggers, 16) : existing.triggers;
  const files = patch.files !== undefined ? v5NormalizeList(patch.files, 12) : existing.files;
  const supersedes = patch.supersedes !== undefined ? v5NormalizeList(patch.supersedes, 8) : existing.supersedes;
  const replacedBy =
    typeof patch.replacedBy === "string"
      ? patch.replacedBy.trim()
      : typeof patch.replaced_by === "string"
        ? patch.replaced_by.trim()
        : existing.replacedBy;
  const summary = typeof patch.summary === "string" ? patch.summary.trim() : existing.summary;
  const progress = typeof patch.progress === "string" ? patch.progress.trim() : existing.progress;
  const rationale = typeof patch.rationale === "string" ? patch.rationale.trim() : existing.rationale;

  // 先剥离既有指纹，得到干净正文
  let clean = applyFingerprint3(orig, undefined, { strip: true }).text.replace(/^\r?\n+/, "");
  const front = clean.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (front) clean = clean.slice(front[0].length).replace(/^\n+/, "");
  const lines = clean.split(/\r?\n/);
  // 分离第一行标题（若首行是 # 标题）与剩余正文
  let headingLine = "";
  let restStart = 0;
  if (lines.length > 0 && /^#{1,3}\s+/.test(lines[0].trim())) {
    headingLine = lines[0].trimEnd();
    restStart = 1;
  } else if (title !== "") {
    headingLine = `## ${title}`;
  }
  let rest = lines.slice(restStart).join("\n");
  // 清理旧的 V5 抬头块（防多次更新堆叠重复）
  rest = rest.replace(
    /^(?:[ \t]*\n)*(?=>\s*\*\*V5抬头\*\*)(?:>\s*\*\*(?:V5抬头|范围与触发|替代关系|结论与边界|进度与去向|为何如此[^*]*)\*\*\s*[:：][^\r\n]*(?:\n|$))+(?:[ \t]*---(?:\n|$))?/,
    ""
  );
  rest = rest.replace(/^\r?\n+/, "");

  const callout = renderV5SummaryCallout({
    status,
    customLabel,
    confidence,
    created,
    updated,
    scope,
    triggers,
    files,
    supersedes,
    replacedBy,
    summary,
    progress,
    rationale,
  });

  const assembled =
    (headingLine !== "" ? `${headingLine}\n` : "") +
    `${callout}\n---\n` +
    (rest !== "" ? `${rest.replace(/\s+$/, "")}\n` : "");

  const effectiveFp =
    fpIdentity ??
    (r3.ok === true && r3.id?.kind
      ? { kind: r3.id.kind, project: r3.id.project, key: r3.id.key }
      : undefined);
  if (effectiveFp !== undefined) {
    const sealed = applyFingerprint3(assembled, effectiveFp, { brand: /^ledger-fp-front:/m.test(orig) ? "v4" : undefined }).text;
    return front ? `---\n${front[1]}\n${sealed.slice(4)}` : sealed;
  }
  return front ? `---\n${front[1]}\n---\n${assembled}` : assembled;
}

/**
 * 渲染单条 ≤80 字自包含微胶囊（供记忆地图 2.0 与零 AI 尾置动态唤醒直接输出）。
 */
export function renderV5MicroCapsule(refLabel, header, opts = {}) {
  const h = header ?? {};
  const spec = v5StatusSpecOf(h.status);
  const tag =
    h.status === "failed" || h.status === "rejected"
      ? `⚠️${spec.label}`
      : h.status === "unverified"
        ? `⚠️${spec.label}`
        : h.statusLabel || spec.label;
  const main = (h.summary || h.title || "（无摘要）").replace(/\s+/g, " ").trim();
  const extra = (h.rationale || h.progress || "").replace(/\s+/g, " ").trim();
  const maxMain = opts.maxLen ?? 72;
  let body = main;
  if (extra !== "" && body.length < maxMain - 14 && !body.includes(extra.slice(0, 10))) {
    body = `${body}｜${extra}`;
  }
  if (body.length > maxMain) body = `${body.slice(0, maxMain - 1)}…`;
  const why = opts.why ? `（命中：${opts.why}）` : "";
  return `- **[${refLabel} · ${tag}]** ${body}${why}`;
}

// 与 card-ops.isSafeCardKey 保持一致；本叶模块不倒引 card-ops。
function v5SafeKey(key) {
  return typeof key === "string" && /^[A-Za-z0-9._-]+$/.test(key) &&
    !/^(?:INDEX|README|SECURITY|\.)$|^\.\.|\.md$/i.test(key);
}

function v5SafeDir(memBase, dirRel) {
  if (typeof dirRel !== "string" || path.isAbsolute(dirRel) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(dirRel)) return false;
  const dir = path.resolve(memBase, dirRel);
  if (dir === path.resolve(memBase) || !isUnderReal(memBase, dir).ok) return false;
  try {
    for (let p = dir; p !== path.resolve(memBase); p = path.dirname(p)) {
      if (p === path.dirname(p) || !fs.lstatSync(p).isDirectory()) return false;
    }
    return true;
  } catch { return false; }
}

function v5RegularFile(memBase, file) {
  try { return fs.lstatSync(file).isFile() && isUnderReal(memBase, file).ok; } catch { return false; }
}

const V5_PROJECT_ID_RE = /^[0-9a-f]{16}$/i;

/**
 * 统一检查单张卡片的指纹健康度（供 nextV5UpgradeBatch 前置诊断与 rebindV5ProjectCards 共用）。
 */
function v5InspectCardFingerprint(raw, kind, key, pid) {
  const r = readFingerprint3(raw);
  if (!r.ok) {
    if (r.all || r.corrupt) return { state: "corrupt", reason: r.reason || "指纹载体损坏或冲突" };
    return { state: "ok", hasFp: false };
  }
  if ((r.id.kind && kind !== r.id.kind) || (key !== r.id.key && key !== decodeKey(r.id.key))) {
    return { state: "identity_mismatch", reason: "原指纹与卡类或键不符", fp: r };
  }
  const sealRes = r.seal ? verifySeal(raw, r) : { ok: true };
  if (pid && r.id.project !== pid) {
    return {
      state: sealRes.ok ? "foreign_project" : "foreign_project_stale_seal",
      oldProjectId: r.id.project,
      sealOk: sealRes.ok,
      reason: sealRes.ok ? `原指纹属于旧项目号 ${r.id.project}` : `原指纹属于旧项目号 ${r.id.project}，且${sealRes.reason}`,
      fp: r,
    };
  }
  if (!sealRes.ok) {
    return { state: "stale_seal", sealOk: false, reason: sealRes.reason || "内容校验位不符", fp: r };
  }
  return { state: "ok", hasFp: true, sealOk: true, fp: r };
}

function v5RewriteCard(memBase, rel, raw, kind, key, pid, patch) {
  try {
    const r = readFingerprint3(raw);
    if (!r.ok && (r.all || r.corrupt)) return { ok: false, reason: r.reason };
    if (r.ok) {
      if ((pid && pid !== r.id.project) || (r.id.kind && kind !== r.id.kind) ||
          (key !== r.id.key && key !== decodeKey(r.id.key))) return { ok: false, reason: "原指纹与项目、卡类或键不符" };
      if (r.seal) {
        const seal = verifySeal(raw, r);
        if (!seal.ok) return { ok: false, reason: seal.reason };
      }
    }
    const project = r.ok ? r.id.project : pid;
    const fp = project ? { kind, project, key: r.ok ? r.id.key : key } : undefined;
    const next = applyV5HeaderToText(raw, patch, fp);
    if (parseV5Header(next).status !== patch.status || (fp && !verifySeal(next).ok)) {
      return { ok: false, reason: "新抬头或指纹校验失败" };
    }
    const bk = backupBeforeWrite({ memBase, rel, prevText: raw, forceHot: true });
    if (!bk.ok) return { ok: false, reason: `备份失败：${bk.reason}` };
    const abs = path.resolve(memBase, rel);
    if (!v5RegularFile(memBase, abs) || readTextSafe(abs) !== raw) return { ok: false, reason: "原卡已变更，请重新读取" };
    const wr = writeFileAtomic(abs, next);
    return wr.ok ? { ok: true, backup: bk.rel } : wr;
  } catch (err) { return { ok: false, reason: String(err) }; }
}

/**
 * 新卡声明 supersedes 时，机械自动回写旧卡抬头为 `status: superseded` + `replaced_by: newKey`。
 * 写前强制备份上一版本，并重算三重指纹自证位。
 */
export function markV5CardSuperseded({ memBase, dirRel, oldKey, newKey, kind, projectId, reason }) {
  if (!memBase || !v5SafeDir(memBase, dirRel) || !v5SafeKey(oldKey) || !v5SafeKey(newKey) || oldKey.toLowerCase() === newKey.toLowerCase()) {
    return { ok: false, skipped: true };
  }
  const dirAbs = path.resolve(memBase, dirRel);
  const fileAbs = path.join(dirAbs, `${oldKey}.md`);
  if (!v5RegularFile(memBase, fileAbs)) {
    return { ok: false, reason: `未找到旧卡：${dirRel}/${oldKey}.md` };
  }
  const prev = readTextSafe(fileAbs);
  if (prev === undefined) return { ok: false, reason: `无法读取旧卡：${oldKey}` };
  const rel = toGitRel(memBase, fileAbs);
  const wr = v5RewriteCard(memBase, rel, prev, kind || "decisions", oldKey, projectId, {
    status: "superseded",
    replacedBy: newKey,
    progress: `已被 ${newKey} 替代${reason ? `（${reason}）` : ""}`,
  });
  if (wr.ok !== true) return { ok: false, reason: wr.reason ?? "回写旧卡失败" };
  return { ok: true, key: oldKey, replacedBy: newKey, rel, backup: wr.backup };
}

/** 扫描指定项目记忆根下所有尚未具备 V5 抬头的存量卡片（decisions / lessons / goals）。 */
export function scanV5LegacyBacklog(memBase, info, errors = [], onHeader) {
  const items = [];
  const specs = [
    { kind: "decisions", dirRel: info?.decisionsDir },
    { kind: "lessons", dirRel: info?.lessonsDir },
    { kind: "goals", dirRel: info?.goalsDir },
  ];
  const dirs = new Set();
  for (const s of specs) {
    if (typeof s.dirRel !== "string" || s.dirRel === "") continue;
    const dirAbs = path.resolve(memBase, s.dirRel);
    const id = process.platform === "win32" ? dirAbs.toLowerCase() : dirAbs;
    if (!v5SafeDir(memBase, s.dirRel) || dirs.has(id)) {
      errors.push(`卡片目录缺失、重复或不安全：${s.dirRel}`);
      continue;
    }
    dirs.add(id);
    let names = [];
    try {
      names = fs
        .readdirSync(dirAbs)
        .filter((f) => f.endsWith(".md") && v5SafeKey(f.slice(0, -3)))
        .sort();
    } catch (err) {
      errors.push(`扫描 ${s.dirRel} 失败：${err}`);
      continue;
    }
    for (const fileName of names) {
      const abs = path.join(dirAbs, fileName);
      const text = v5RegularFile(memBase, abs) ? readTextSafe(abs) : undefined;
      if (text === undefined) {
        errors.push(`卡片不可读或不安全：${s.dirRel}/${fileName}`);
        continue;
      }
      const hdr = parseV5Header(text);
      // STATE consumes all eligible headers without a second directory or body scan.
      onHeader?.({ dirRel: s.dirRel, kind: s.kind, key: fileName.slice(0, -3), header: hdr });
      if (hdr.isV5) continue;
      items.push({
        kind: s.kind,
        dirRel: s.dirRel,
        key: fileName.replace(/\.md$/i, ""),
        relPath: toGitRel(memBase, abs),
        title: hdr.title || fileName.replace(/\.md$/i, ""),
      });
    }
  }
  return items;
}

/** 读取或初始化断点续传进度文件。 */
export function readV5UpgradeProgress(memBase) {
  const abs = path.join(memBase, V5_UPGRADE_PROGRESS_REL);
  if (!v5RegularFile(memBase, abs)) return undefined;
  const raw = readTextSafe(abs);
  if (raw === undefined) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** 取下一批待补齐 V5 抬头的老卡（支持断点续传，每批默认 15–20 张；前置过滤旧项目号/坏指纹防白烧 token）。 */
export function nextV5UpgradeBatch(memBase, info, opts = {}) {
  const batchSize = Math.max(1, Math.min(30, Number.isFinite(opts.batchSize) ? Math.floor(opts.batchSize) : 20));
  const errors = [];
  const backlog = scanV5LegacyBacklog(memBase, info, errors);
  if (errors.length) return { ok: false, done: false, reason: errors.join("；"), errors, batch: [] };
  const prev = readV5UpgradeProgress(memBase);
  const pending = new Set(backlog.map((item) => item.relPath));
  const completedKeys = Array.isArray(prev?.completed) ? prev.completed.filter((p) => !pending.has(p)) : [];
  const totalEver = Math.max(backlog.length + completedKeys.length, Number(prev?.totalInitial ?? 0));
  const pid =
    typeof opts.projectId === "string" && V5_PROJECT_ID_RE.test(opts.projectId)
      ? opts.projectId
      : typeof info?.manifest?.projectId === "string" && V5_PROJECT_ID_RE.test(info.manifest.projectId)
        ? info.manifest.projectId
        : undefined;

  const eligible = [];
  const foreignMap = new Map();
  const corruptOrStale = [];
  for (const item of backlog) {
    const abs = path.resolve(memBase, item.relPath);
    const raw = v5RegularFile(memBase, abs) ? readTextSafe(abs) : undefined;
    if (raw === undefined) {
      errors.push(`预览失败：${item.relPath}`);
      continue;
    }
    const diag = v5InspectCardFingerprint(raw, item.kind, item.key, pid);
    if (diag.state === "ok") {
      eligible.push({ item, raw });
    } else if (diag.state === "foreign_project" || diag.state === "foreign_project_stale_seal") {
      const grp = foreignMap.get(diag.oldProjectId) ?? {
        projectId: diag.oldProjectId,
        total: 0,
        sealOk: 0,
        sealBad: 0,
        sample: [],
      };
      grp.total++;
      if (diag.sealOk) grp.sealOk++;
      else grp.sealBad++;
      if (grp.sample.length < 5) grp.sample.push(item.relPath);
      foreignMap.set(diag.oldProjectId, grp);
    } else {
      corruptOrStale.push({ relPath: item.relPath, key: item.key, state: diag.state, reason: diag.reason });
    }
  }

  const batch = eligible.slice(0, batchSize).map(({ item, raw }) => {
    const previewLines = raw.split(/\r?\n/).slice(0, 35).join("\n").slice(0, 1600);
    return {
      ...item,
      preview: previewLines,
    };
  });

  const foreignProjectGroups = [...foreignMap.values()].sort((a, b) => b.total - a.total);
  const blockedCount = backlog.length - eligible.length;
  const progress = {
    version: V5_PROTOCOL_VERSION,
    status: backlog.length === 0 ? "done" : "running",
    batchSize,
    totalInitial: totalEver,
    completedCount: completedKeys.length,
    remainingCount: backlog.length,
    completed: completedKeys,
    updatedAt: stamp(new Date()),
  };
  if (errors.length) return { ok: false, done: false, reason: errors.join("；"), errors, batch: [] };
  const saved = writeFileAtomic(path.join(memBase, V5_UPGRADE_PROGRESS_REL), `${JSON.stringify(progress, null, 2)}\n`);
  if (!saved.ok) return { ok: false, done: false, reason: saved.reason, batch: [] };

  let hint;
  if (foreignProjectGroups.length > 0) {
    const top = foreignProjectGroups[0];
    hint =
      `发现 ${blockedCount} 张待补老卡因指纹属于旧项目号（如 ${top.projectId}：${top.sealOk} 张 seal 完好` +
      (top.sealBad > 0 ? `、${top.sealBad} 张正文曾被修改致 seal 失配` : "") +
      `）已前置拦截，未放入 batch 以免白耗 token。请先预览：ledger_migrate({ op: "rebind_project", fromProjectId: "${top.projectId}", apply: false })` +
      `，确认无误后传 apply: true 重签（含 seal 失配卡时可按需加 allowStaleSeal: true），再继续 op:"v5"。`;
  } else if (corruptOrStale.length > 0) {
    hint = `有 ${corruptOrStale.length} 张老卡指纹损坏或内容校验位失配，已前置跳过，请先核查后再提交。`;
  }

  return {
    ok: true,
    done: backlog.length === 0,
    batchSize,
    totalInitial: totalEver,
    completedCount: completedKeys.length,
    remainingCount: backlog.length,
    eligibleCount: eligible.length,
    blockedCount,
    ...(blockedCount > 0 ? { blockedByFingerprint: true } : {}),
    ...(foreignProjectGroups.length > 0 ? { foreignProjectGroups } : {}),
    ...(corruptOrStale.length > 0 ? { corruptOrStale: corruptOrStale.slice(0, 20) } : {}),
    ...(hint ? { hint } : {}),
    batch,
    progressFile: V5_UPGRADE_PROGRESS_REL,
  };
}

/**
 * 显式授权重签历史旧项目号卡片（op: "rebind_project"）：
 *   - 必须指名道姓提供 16 位旧项目号 fromProjectId（绝不盲目认领任意外来文件）；
 *   - 默认 dryRun（apply !== true）只做盘点预览；
 *   - 默认仅重签原三载体合法且旧 seal 完好的卡；旧 seal 失配的卡默认单列跳过，
 *     仅在调用方显式传 allowStaleSeal: true 时一并写前备份并重签。
 */
export function rebindV5ProjectCards(root, memBase, info, opts = {}) {
  if (!isUnderReal(root, memBase).ok) {
    return { ok: false, reason: "记忆目录不在项目内" };
  }
  const pid = projectOf(root) || (typeof info?.manifest?.projectId === "string" ? info.manifest.projectId : undefined);
  if (!pid || !V5_PROJECT_ID_RE.test(pid)) {
    return { ok: false, reason: "当前项目清单缺少合法的 16 位 projectId，无法执行重签。" };
  }
  const fromProjectId = typeof opts.fromProjectId === "string" ? opts.fromProjectId.trim().toLowerCase() : "";
  if (!V5_PROJECT_ID_RE.test(fromProjectId)) {
    return { ok: false, reason: "必须显式传入合法的 16 位十六进制旧项目号 fromProjectId（如 986e0f12f2c76b34）。" };
  }
  if (fromProjectId === pid.toLowerCase()) {
    return { ok: false, reason: `fromProjectId（${fromProjectId}）与当前项目号相同，无需重签。` };
  }

  const apply = opts.apply === true;
  const allowStaleSeal = opts.allowStaleSeal === true;
  const specs = [
    { kind: "decisions", dirRel: info?.decisionsDir },
    { kind: "lessons", dirRel: info?.lessonsDir },
    { kind: "goals", dirRel: info?.goalsDir },
  ];

  const eligible = [];
  const staleSeal = [];
  const otherForeign = [];
  const errors = [];
  const dirs = new Set();

  for (const s of specs) {
    if (typeof s.dirRel !== "string" || s.dirRel === "") continue;
    const dirAbs = path.resolve(memBase, s.dirRel);
    const id = process.platform === "win32" ? dirAbs.toLowerCase() : dirAbs;
    if (!v5SafeDir(memBase, s.dirRel) || dirs.has(id)) {
      errors.push(`卡片目录缺失、重复或不安全：${s.dirRel}`);
      continue;
    }
    dirs.add(id);
    let names = [];
    try {
      names = fs
        .readdirSync(dirAbs)
        .filter((f) => f.endsWith(".md") && v5SafeKey(f.slice(0, -3)))
        .sort();
    } catch (err) {
      errors.push(`扫描 ${s.dirRel} 失败：${err}`);
      continue;
    }
    for (const fileName of names) {
      const abs = path.join(dirAbs, fileName);
      const raw = v5RegularFile(memBase, abs) ? readTextSafe(abs) : undefined;
      if (raw === undefined) {
        errors.push(`卡片不可读或不安全：${s.dirRel}/${fileName}`);
        continue;
      }
      const key = fileName.slice(0, -3);
      const rel = toGitRel(memBase, abs);
      const diag = v5InspectCardFingerprint(raw, s.kind, key, pid);
      if (diag.state === "foreign_project" || diag.state === "foreign_project_stale_seal") {
        if (diag.oldProjectId.toLowerCase() !== fromProjectId) {
          otherForeign.push({ relPath: rel, projectId: diag.oldProjectId });
          continue;
        }
        const entry = { kind: s.kind, key, relPath: rel, abs, raw, fpKey: diag.fp.id.key, reason: diag.reason };
        if (diag.sealOk) eligible.push(entry);
        else staleSeal.push(entry);
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, dryRun: !apply, fromProjectId, toProjectId: pid, reason: errors.join("；"), errors };
  }

  if (!apply) {
    return {
      ok: true,
      dryRun: true,
      fromProjectId,
      toProjectId: pid,
      eligibleCount: eligible.length,
      staleSealCount: staleSeal.length,
      otherForeignCount: otherForeign.length,
      eligible: eligible.slice(0, 30).map((e) => e.relPath),
      staleSeal: staleSeal.map((e) => ({ relPath: e.relPath, reason: e.reason })),
      hint:
        eligible.length === 0 && staleSeal.length === 0
          ? `未找到属于旧项目号 ${fromProjectId} 的卡片。`
          : `预览完成：${eligible.length} 张 seal 完好可立即重签` +
            (staleSeal.length > 0
              ? `；另有 ${staleSeal.length} 张旧 seal 失配（默认跳过，若确认正文可信可传 allowStaleSeal: true 一并重签）`
              : "") +
            `。确认执行请传 apply: true（每张写前自动备份到 _backup/）。`,
    };
  }

  const workList = allowStaleSeal ? [...eligible, ...staleSeal] : eligible;
  const rebound = [];
  const failed = [];

  for (const item of workList) {
    try {
      const isV4Brand = /^\uFEFF?---\r?\n[\s\S]*?ledger-fp-front:/m.test(item.raw);
      const stripped = applyFingerprint3(item.raw, undefined, { strip: true }).text;
      const next = applyFingerprint3(
        stripped,
        { kind: item.kind, project: pid, key: item.fpKey },
        isV4Brand ? { brand: "v4" } : undefined
      ).text;
      const check = readFingerprint3(next);
      if (!check.ok || check.id.project !== pid || !verifySeal(next, check).ok) {
        failed.push({ relPath: item.relPath, reason: "重签后新指纹自检失败" });
        continue;
      }
      const bk = backupBeforeWrite({ memBase, rel: item.relPath, prevText: item.raw, forceHot: true });
      if (!bk.ok) {
        failed.push({ relPath: item.relPath, reason: `备份失败：${bk.reason}` });
        continue;
      }
      if (!v5RegularFile(memBase, item.abs) || readTextSafe(item.abs) !== item.raw) {
        failed.push({ relPath: item.relPath, reason: "原卡已变更，请重试" });
        continue;
      }
      const wr = writeFileAtomic(item.abs, next);
      if (!wr.ok) {
        failed.push({ relPath: item.relPath, reason: wr.reason ?? "写入失败" });
        continue;
      }
      rebound.push({ relPath: item.relPath, backup: bk.rel });
    } catch (err) {
      failed.push({ relPath: item.relPath, reason: String(err) });
    }
  }

  const skippedStaleSeal = allowStaleSeal ? [] : staleSeal.map((e) => ({ relPath: e.relPath, reason: e.reason }));
  return {
    ok: failed.length === 0,
    dryRun: false,
    fromProjectId,
    toProjectId: pid,
    reboundCount: rebound.length,
    failedCount: failed.length,
    skippedStaleSealCount: skippedStaleSeal.length,
    rebound: rebound.slice(0, 30),
    ...(failed.length > 0 ? { failed, reason: failed[0].reason } : {}),
    ...(skippedStaleSeal.length > 0 ? { skippedStaleSeal } : {}),
    ...(otherForeign.length > 0 ? { otherForeignCount: otherForeign.length } : {}),
  };
}

/**
 * 批量落盘本批 V5 抬头（可断点续传）：每张写前自动快照 + 重算三重指纹；
 * 全部补齐后返回 `allCompleted: true`，由调用方同步将清单 protocolVersion 升至 5。
 */
export function commitV5UpgradeBatch(root, memBase, info, updates) {
  if (!isUnderReal(root, memBase).ok) {
    return { ok: false, allCompleted: false, reason: "记忆目录不在项目内" };
  }
  if (!Array.isArray(updates) || updates.length === 0) {
    return { ok: false, reason: "updates 为空 —— 请传入本批卡片的 V5 抬头数组。" };
  }
  const pid = projectOf(root);
  const prev = readV5UpgradeProgress(memBase) ?? { completed: [], totalInitial: 0 };
  const doneSet = new Set(Array.isArray(prev.completed) ? prev.completed : []);
  const applied = [];
  const failed = [];
  // 只允许本次扫描中、确实处于已登记目录下的老卡；不能用 relPath 改任意文件。
  const errors = [];
  const backlog = scanV5LegacyBacklog(memBase, info, errors);
  if (errors.length) return { ok: false, allCompleted: false, reason: errors.join("；"), errors, appliedCount: 0, applied, failedCount: 0, failed };
  const targets = new Map(backlog.map((item) => [item.relPath, item]));
  for (const rel of targets.keys()) doneSet.delete(rel);

  for (const u of updates) {
    const relPath = typeof u?.relPath === "string" ? u.relPath.trim() : "";
    const key = typeof u?.key === "string" ? u.key.trim() : "";
    const kind = typeof u?.kind === "string" ? u.kind.trim() : "decisions";
    const dirRel =
      kind === "lessons" ? info?.lessonsDir : kind === "goals" ? info?.goalsDir : info?.decisionsDir;
    const targetRel = relPath !== "" ? relPath.replace(/\\/g, "/").replace(/^\.\//, "")
      : dirRel && v5SafeKey(key) ? toGitRel(memBase, path.resolve(memBase, dirRel, `${key}.md`)) : "";
    if (targetRel === "") {
      failed.push({ key: key || "(unknown)", reason: "缺少 relPath 或 kind+key" });
      continue;
    }
    const item = targets.get(targetRel);
    if (!item || (key && key !== item.key) || (u.kind !== undefined && kind !== item.kind)) {
      failed.push({ key: key || targetRel, reason: `不在待迁移卡片中或身份不符：${targetRel}` });
      continue;
    }
    const abs = path.resolve(memBase, targetRel);
    const raw = v5RegularFile(memBase, abs) ? readTextSafe(abs) : undefined;
    if (raw === undefined || parseV5Header(raw).isV5) {
      failed.push({ key: key || targetRel, reason: "读取失败或卡片已经升级" });
      continue;
    }
    const status = v5NormalizeStatus(u.status);
    if (status === undefined) {
      failed.push({ key: key || targetRel, reason: `非法 status：${String(u.status)}（需为 11 态之一）` });
      continue;
    }
    const cardKey = item.key;
    const wr = v5RewriteCard(memBase, targetRel, raw, item.kind, cardKey, pid, { ...u, status });
    if (wr.ok !== true) {
      failed.push({ key: cardKey, reason: wr.reason ?? "写入失败" });
      continue;
    }
    doneSet.add(targetRel);
    targets.delete(targetRel);
    applied.push({ key: cardKey, relPath: targetRel, status });
  }

  const remaining = scanV5LegacyBacklog(memBase, info, errors);
  const complete = !errors.length && !failed.length && !remaining.length;
  const progress = {
    version: V5_PROTOCOL_VERSION,
    status: complete ? "done" : "running",
    totalInitial: Math.max(doneSet.size + remaining.length, Number(prev.totalInitial ?? 0)),
    completedCount: doneSet.size,
    remainingCount: remaining.length,
    completed: [...doneSet],
    updatedAt: stamp(new Date()),
  };
  const saved = writeFileAtomic(path.join(memBase, V5_UPGRADE_PROGRESS_REL), `${JSON.stringify(progress, null, 2)}\n`);
  if (!saved.ok) errors.push(`进度写入失败：${saved.reason}`);

  return {
    ok: !failed.length && !errors.length,
    ...(errors.length ? { reason: errors.join("；"), errors } : failed.length ? { reason: failed[0].reason } : {}),
    appliedCount: applied.length,
    failedCount: failed.length,
    applied,
    failed,
    remainingCount: remaining.length,
    allCompleted: complete && saved.ok,
    progressFile: V5_UPGRADE_PROGRESS_REL,
  };
}
