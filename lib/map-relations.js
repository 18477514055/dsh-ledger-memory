/**
 * map-relations.js —— 大记忆地图「关系 / 沿革 / 双时点」纯规则模块
 *
 * ★ 纯函数、零 IO、零副作用：DSH 引擎与记忆枢纽（Ledger Core）共用同一份规则，
 *   避免两端各写一套正则导致结论不一致（复验 2026-12-24 §二）。
 * ★ 唯一的 import 是叶子模块 `map-origin.js` 的纯字符串工具 `normRel`（单一出处；
 *   Core 同源拷贝里 `map-origin.js` 同目录存在，导出名与语义逐字不变）。
 *
 * 覆盖的硬规则（对应《问答报告-大记忆地图-20261223》与独立复验反例）：
 *   R1 原始行：证据行号一律按「原文件真实行号」报告，绝不先剥离文件头再按新位置报（复验 §二 M80）。
 *   R2 双日期：effectiveAt（实际生效）只取证据里写明的日期；没有就标 unknown，
 *      绝不把 recordedAt（补记日）静默当成生效日（M80 / M41）。
 *   R3 否定：否定式（不应推翻 / 不要修改 / 不可撤销 / 未改 …）不得判为效力变更（M04 / M23）。
 *   R4 无卡改口：用户原话改口必须有明确变更信号 + 可定位对象；只读指令、提问、否定一律不作为改口（M110 / M04）。
 *   R5 未确认不得判有效：explicit_text_evidence 永远 confirmed:false，只能作为候选（M23 / M24）。
 *   R6 主线非大组：主线围绕「一个具体问题的演变」，按演变主体聚合，不做全图连通分量（M22 / M82 / M83）。
 *   R7 当前事项：只把仍在进行的事项算「正在做什么」，已结束/非法状态单列（复验 §三 M12）。
 */

import { normRel } from "./map-origin.js";
export { normRel } from "./map-origin.js";

// ───────────────────────────── 基础工具 ─────────────────────────────

/** 确定性短 id（纯 JS，无 node:crypto，跨端可直接复用）。 */
export function stableId(text, len = 10) {
  const s = String(text ?? "");
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((c + (i & 0xff)) & 0xffff), 0x85ebca6b) >>> 0;
  }
  const hex = h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
  return hex.slice(0, Math.max(4, Math.min(16, len)));
}

/**
 * 卡号解析：key 保留文件名的**原始大小写**（写回与指纹必须逐字一致），
 * lookup 为归一化大写（仅用于查找）。修复「查找可归一化、写回却大写」的 409（复验 P1）。
 */
export function cardKeyInfo(ref) {
  const base = normRel(ref).split("/").pop() || "";
  const m = /^([A-Za-z]\d+)\.md$/i.exec(base);
  if (!m) return null;
  return { key: m[1], lookup: m[1].toUpperCase() };
}

/** 兼容旧调用：只要归一化大写键。 */
export function cardLookupKey(ref) {
  return cardKeyInfo(ref)?.lookup || "";
}

export function extractDateFromText(text, fallback = "") {
  const m = /\b(20\d{2}-\d{2}-\d{2})\b/.exec(String(text ?? ""));
  return m ? m[1] : fallback;
}

export const RELATION_BLOCK_START = "<!-- ledger-map-relations:start -->";
export const RELATION_BLOCK_END = "<!-- ledger-map-relations:end -->";

export const EFFECT_CHANGING_KINDS = new Set([
  "revises",
  "corrects_error",
  "supersedes",
  "revokes",
  "contradicts",
]);

export const RELATION_KINDS = Object.freeze([
  "revises",
  "corrects_error",
  "supersedes",
  "revokes",
  "extends",
  "same_origin",
  "contradicts",
  "unrelated",
  "merged_into",
  "alias_of",
]);

export const OPEN_WORK_STATUSES = new Set(["active", "blocked", "paused"]);
export const ENDED_WORK_STATUSES = new Set(["done", "cancelled"]);

// ───────────────────────────── R1 原始行映射 ─────────────────────────────

const V5_HEADER_LINE_RE =
  /^>\s*\*\*(?:V5抬头|范围与触发|替代关系|结论与边界|进度与去向|为何如此[^*]*)\*\*/;

/**
 * 按**原文件真实行号**建立行索引；被跳过的行（文件头 / 指纹锚 / 代码围栏 / 插件关系区 /
 * 卡片自身标题行）仍然保留行号，只是不参与证据匹配 —— 修复「先剥离文件头再按新位置报行号」。
 */
export function buildLineIndex(raw, baseLine = 1) {
  const src = String(raw ?? "").replace(/^\uFEFF/, "");
  const lines = src.split(/\r\n?|\n/);
  const out = [];
  let inFrontmatter = false;
  let inFence = false;
  let inRelBlock = false;
  let titleSeen = false;
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    const n = baseLine + i;
    let skip = false;
    let why = "";
    if (i === 0 && /^---\s*$/.test(text)) {
      inFrontmatter = true;
      skip = true;
      why = "frontmatter";
    } else if (inFrontmatter) {
      skip = true;
      why = "frontmatter";
      if (/^---\s*$/.test(text)) inFrontmatter = false;
    } else if (inRelBlock) {
      skip = true;
      why = "relation-block";
      if (text.includes(RELATION_BLOCK_END)) inRelBlock = false;
    } else if (text.includes(RELATION_BLOCK_START)) {
      inRelBlock = true;
      skip = true;
      why = "relation-block";
    } else if (/^ {0,3}(?:`{3,}|~{3,})/.test(text)) {
      inFence = !inFence;
      skip = true;
      why = "fence";
    } else if (inFence) {
      skip = true;
      why = "fence";
    } else if (/^\s*\[(?:dsh|ledger)-fp-link\]:/.test(text) || /^\s*(?:dsh|ledger)-fp-front:/.test(text)) {
      skip = true;
      why = "fingerprint-anchor";
    } else if (V5_HEADER_LINE_RE.test(text)) {
      skip = true;
      why = "v5-header";
    } else if (!titleSeen && /^#{1,3}\s/.test(text)) {
      titleSeen = true;
      skip = true;
      why = "card-title";
    }
    out.push({ n, i, text, skip, why });
  }
  return out;
}

// ───────────────────────────── R3 否定与信号 ─────────────────────────────

const REVISE_HINT_RE =
  /改为|改按|改成|不再默认|不再采用|仅在.{0,12}才|已变|修订|推翻|废止|替代|取代|改口|撤销|取消|停止使用|明确反转|整条删掉/;
const ERROR_FIX_HINT_RE =
  /误记|写反|读反|就地更正|纠错|(?:纠正|更正)\s*[*`]*[DELG]\d+|纠正.{0,24}(?:错|误|漏|那条|事实)|其实当时已有|不是没有|当时已有|旧事实|事实错误|记错/i;
const EXTEND_HINT_RE =
  /沿用|同一风险|补充|延续|保留.{0,12}(?:防|隔离|原则|措施)|未改|未取消|原话就是|见\s*[DELG]\d+|参考|援引|引用/;
const UNCHANGED_HINT_RE = /未取消|未改|仍保留|不变|依旧|依然|保留|不改变|并未改变/;

/** 否定词：出现在提示词之前的窗口内即视为「明确声明不发生该变更」。 */
const NEGATION_RE = /(?:不应|不要|不得|不会|不能|不可|无法|不是|并非|并未|没有|未|别|勿|禁止|严禁|只读|仅参考|只参考|不用|无需|不)/;

/** 会话级临时指令（不是对记忆的改口）—— M04：历史里的临时要求不得拿来约束现在。 */
const SESSION_INSTRUCTION_RE =
  /(?:只读|仅阅读|只查看|只参考|仅参考|不要(?:修改|改动|动|写|改)(?:任何)?(?:文件|内容|记忆|台账|代码|东西)?|别(?:改|动)(?:任何)?文件|禁止修改|不要动)/;

/** 用户原话里的「变更既有决定」信号。 */
const ORAL_CHANGE_RE =
  /(?:以后|从现在起|今后|以后都|别再|不要再|不再|改为|改成|换成|取消|撤销|废止|停止|不用再|恢复为)/;
/** 用户原话里的「纠正误记」信号。 */
const ORAL_ERROR_FIX_RE = /(?:记错|写错|说错|其实当时|当时其实|不是没有|纠正一下|我纠正|错了)/;
const QUESTION_RE = /(?:[?？]\s*$)|(?:^(?:为什么|怎么|如何|是否|能不能|请问|我想问|问一下|帮我查|查一下))/;
/** 禁止的是「编辑动作」而不是改变既有决定 —— 「以后不要修改 D2」不是改口。 */
const PROHIBIT_EDIT_RE = /(?:不要|别|禁止|严禁|不得|不用|无需)\s*(?:修改|改动|改|动|编辑|重写|删)/;
const REPLACEMENT_VERB_RE = /(?:改为|改成|换成|恢复为|调整为)/;

const NEGATION_WINDOW = 12;
const NEGATION_MAX_GAP = 8;
const CLAUSE_BOUNDARY_RE = /[，,。；;、|（）()【】\[\]—–\-:：]/;
/** 否定词紧挨提示词（前面有多少字都不影响）——「公开 git 历史不可撤销」必须算否定。 */
const ADJACENT_NEGATION_RE =
  /(?:不应|不要|不得|不会|不能|不可|无法|不是|并非|并未|没有|未|别|勿|禁止|严禁|不用|无需|不)$/;

function firstHintIndex(re, line) {
  const m = re.exec(line);
  return m ? m.index : -1;
}

function negatedBefore(line, index) {
  if (index < 0) return false;
  const before = line.slice(Math.max(0, index - NEGATION_WINDOW), index);
  // 只认「同一分句里、并且管得住这个提示词」的否定：
  //   「不要默认开了，改为按需」——否定的是旧做法，改为 引入新做法 ⇒ 不算否定（M110 明确改口）；
  //   「不应推翻 D1」「公开 git 历史不可撤销」——否定直接管住提示词 ⇒ 算否定。
  const seg = before.split(CLAUSE_BOUNDARY_RE).pop() || "";
  if (!seg) return false;
  if (ADJACENT_NEGATION_RE.test(seg)) return true;
  return seg.length <= NEGATION_MAX_GAP && NEGATION_RE.test(seg);
}

function hintWithNegation(re, line) {
  const idx = firstHintIndex(re, line);
  if (idx < 0) return { hit: false, negated: false, index: -1 };
  return { hit: true, negated: negatedBefore(line, idx), index: idx };
}

const STRUCTURED_MARKER_RE = /^ {0,3}(?:[-*]\s+)?\[(claim|corrects|review):([\w.-]{1,80})\]\s*(.*)$/;
const INLINE_MARKER_RE = /\[(claim|corrects|review):([\w.-]{1,80})\]/;
const SUPPORT_PREFIX_RE = /^[\s>*|\-]*(?:依据|来源|证据|(?:用户)?原话|出处|理由|背景|实际生效(?:日|时间)?|生效日期)[*\s]*[:：]/;
const CONDITION_RE = /仅在|仅当|仅限|只有|除非|例外|限定|条件[:：]|不适用|仍然|保持|依旧|不变|保留|未改|未取消|并未改变|不影响|前提|范围[:：]/;
const RULE_RE = /改为|改按|改成|不再|只有|仅在|仅当|仅限|才(?:做|用|能|会|允许|启用|进入)|应当|必须|禁止|不得|一律|恢复为|默认(?:为|不|将|只|用|关闭|开启)|当时(?:已|就)|实际(?:上|是|从)|(?:现行|新规则|正解|结论)[:：]/;
const UNCERTAIN_RE = /[?？]|是否|建议|考虑|拟议|可能|待核|待定|待确认|方向不明|方向不清|尚未|假设|如果要|要不要|能否|讨论稿/;
const TEMPORARY_RE = /这次|本次|仅这一次|暂时|临时|先不要|仅供|只用于/;
const VERSION_LIMIT_RE = /这(?:一)?版|本版|当前版本|这个版本|此版本/;

// U11：同一行里的其它卡可以是时间分界、证据、甚至转述中的主语。
// 只给能定位宾语的断言定方向；其它引用保留原句但不进效力链。
function classifyCitation(line, target, cited, title, self) {
  const plain = line.replace(/[*`]/g, '');
  const id = `\\b${target}\\b`;
  const has = pattern => new RegExp(pattern, 'i').test(plain);
  const changeVerb = '(?:纠正|更正|修订|推翻|取代|替代|撤销|废止)';
  const boundary = has(`(?:以|自|从)\\s*${id}\\s*(?:为界|起|前|后|开始|以来)|${id}\\s*(?:之?[前后]|以来|时期|时代|[^，,。；;]{0,8}(?:分界|为界|分水岭))`);
  const reported = has(`\\b(?!${self}\\b)[DELG]\\d+\\b\\s*(?:已|曾|已经|也)?\\s*${changeVerb}了?\\s*\\b[DELG]\\d+\\b`);
  const direct = has(`${changeVerb}了?\\s*(?:旧卡|决策卡)?\\s*${id}`);
  // 并列宾语必须自身带明确动作，不能借前一个分句的“改成”或一个泛指“有错”。
  const shared = plain.split(/[，,。；;]/).some(s => new RegExp(id,'i').test(s) &&
    /\b[DELG]\d+(?:\s*[/、]\s*[DELG]\d+)+\s*(?:那套|那条|的)?[^，,。；;]{0,48}整条删掉/i.test(s));
  const clauses = plain.split(/[，,。；;（）()]/).filter(s => new RegExp(id,'i').test(s));
  const local = clauses.find(s => !s.replace(new RegExp(id,'gi'), '').match(/\b[DELG]\d+\b/i) && classifyStatement(s).kind);
  const titleCitesTarget = new RegExp(id, 'i').test(title) && !/\b[DELG]\d+\b/i.test(title.replace(new RegExp(id, 'gi'), ''));
  const scoped = cited.length > 1 && local ? local : line;
  const own = classifyStatement(scoped);
  const score = own.negated ? own : classifyStatement(scoped, {titleCitesTarget,cardTitle:title});
  const ambiguous = boundary || reported || UNCERTAIN_RE.test(plain) || (cited.length > 1 && !direct && !shared && !local && !titleCitesTarget);
  if (ambiguous && (EFFECT_CHANGING_KINDS.has(score.kind) || !score.kind)) {
    return {kind:'same_origin',strength:'text',reason:'reference-only',referenceOnly:true};
  }
  return shared ? {...score,shared:true} : score;
}

/**
 * 判断一行文字对某个被引用旧卡属于什么关系。
 * 返回 { kind, negated, strength, reason }；kind 为 null 表示这一行不构成关系。
 */
export function classifyStatement(line, { titleCitesTarget = false, cardTitle = "" } = {}) {
  const text = String(line ?? "");
  const marker = INLINE_MARKER_RE.exec(text);
  const rev = hintWithNegation(REVISE_HINT_RE, text);
  const err = hintWithNegation(ERROR_FIX_HINT_RE, text);
  const ext = hintWithNegation(EXTEND_HINT_RE, text);

  const titleRev = titleCitesTarget ? hintWithNegation(REVISE_HINT_RE, cardTitle) : { hit: false, negated: false };
  const titleErr = titleCitesTarget ? hintWithNegation(ERROR_FIX_HINT_RE, cardTitle) : { hit: false, negated: false };

  const errorFix = (err.hit && !err.negated) || (titleErr.hit && !titleErr.negated);
  const revise = (rev.hit && !rev.negated) || (titleRev.hit && !titleRev.negated);
  const extend = ext.hit && !ext.negated;
  const negatedChange = (err.hit && err.negated) || (rev.hit && rev.negated);

  if (errorFix) return { kind: "corrects_error", negated: false, strength: marker ? "marker" : "text", reason: "error-fix-hint" };
  if (revise) return { kind: "revises", negated: false, strength: marker ? "marker" : "text", reason: "revise-hint" };
  if (extend) {
    return {
      kind: "extends",
      negated: negatedChange,
      strength: marker ? "marker" : "text",
      reason: negatedChange ? "extend-with-negated-change" : "extend-hint",
    };
  }
  if (negatedChange) {
    return { kind: "same_origin", negated: true, strength: "text", reason: "negated-change" };
  }
  if (marker && marker[1] !== "claim") {
    // 有结构标记但正文无变更提示词：仍是一条「声明有变更」的证据，性质按修订处理（不自动确认）
    return { kind: "revises", negated: false, strength: "marker", reason: "structured-marker" };
  }
  return { kind: null, negated: false, strength: "", reason: "no-signal" };
}

/** 这一行是否可作为同一条证据的支撑行（用于把证据范围从单行扩到 D406:10–12 这种块）。 */
export function isEvidenceSupportLine(line, targetLookup = "") {
  const text = String(line ?? "");
  if (!text.trim()) return false;
  if (/^#{1,6}\s/.test(text)) return false;
  if (INLINE_MARKER_RE.test(text)) return true;
  if (SUPPORT_PREFIX_RE.test(text)) return true;
  if (CONDITION_RE.test(text) || /(?:实际)?生效(?:日|日期)?[:：]|(?:现行|新规则|正解|结论)[:：]/.test(text)) return true;
  if (targetLookup && new RegExp(`\\b${targetLookup}\\b`, "i").test(text)) return true;
  return false;
}

/** 向后扩展证据块：只吃「同一条目里的支撑行」，遇到空行 / 标题 / 非支撑行即停。 */
export function extendEvidenceBlock(index, startIdx, targetLookup = "", maxSpan = 6) {
  const start = index[startIdx];
  let endLine = start.n;
  const block = [start];
  for (let j = startIdx + 1; j < index.length && j <= startIdx + maxSpan; j++) {
    const L = index[j];
    if (L.skip) {
      if (L.why === "fence" || L.why === "relation-block" || L.why === "card-title") break;
      continue;
    }
    if (!L.text.trim()) break;
    const marker = STRUCTURED_MARKER_RE.exec(L.text);
    if (marker && !(marker[1] === 'claim' && CONDITION_RE.test(L.text))) break;
    if (!SUPPORT_PREFIX_RE.test(L.text) && (L.text.match(/\b[DELG]\d+\b/gi) || []).some(k => k.toUpperCase() !== targetLookup)) break;
    // 纠错说明常跨多行；抄到同段再次指明旧卡的句子为止。不能跨空行、标题、其它卡。
    const correction = ERROR_FIX_HINT_RE.test(start.text) && !/^\s*(?:#+|[-*]\s|\d+\.)/.test(L.text);
    if (!correction && !isEvidenceSupportLine(L.text, targetLookup)) break;
    block.push(L);
    endLine = L.n;
  }
  return { startLine: start.n, endLine, block };
}

/**
 * R2 双日期：从证据块里取「实际生效日」。
 * 显式生效日优先，其次看原话依据。上下文中的孤立时间不证明生效；多日冲突也不猜。
 * 绝不回退到卡片补记日（recordedAt）。
 */
export function effectiveDateOf(block, primary) {
  const matches = [];
  for (const L of block) {
    for (const m of L.text.matchAll(/\b20\d{2}-\d{2}-\d{2}\b/g)) {
      const before = L.text.slice(0,m.index).replace(/[*`]/g,'').trimEnd();
      const after = L.text.slice(m.index+10).replace(/[*`]/g,'').trimStart();
      const explicit = /(?:生效(?:日|时间|日期)?|实际改口)(?:于|是|为|[:：])?$/.test(before) || /^(?:起|开始)?生效/.test(after);
      if (!explicit && (/(?:补录|补记|创建|记录|登记|更新)(?:日|日期|于|时间)?[:：]?$/.test(before) || /^(?:补录|补记|创建|登记|更新)/.test(after))) continue;
      const support = SUPPORT_PREFIX_RE.test(L.text) && /依据|原话|改口|用户|决定/.test(L.text);
      if (!explicit && !support && L.n !== primary.n) continue;
      matches.push({priority:explicit?3:support?2:1,date:m[0],source:L.n===primary.n?'evidence-line':'support-line',line:L.n});
    }
  }
  const best = matches.sort((a,b)=>b.priority-a.priority)[0];
  if (best && !matches.some(x=>x.priority===best.priority && x.date!==best.date)) return {date:best.date,source:best.source,line:best.line};
  return { date: "", source: "unknown", line: null };
}

// ───────────────────────────── 卡片关系抽取 ─────────────────────────────

function cardIndexOf(cards) {
  const idx = new Map();
  for (const c of cards || []) {
    const info = cardKeyInfo(c.ref) || { key: c.key, lookup: String(c.lookupKey || c.key || "").toUpperCase() };
    if (!info.lookup) continue;
    idx.set(info.lookup, { ...c, key: c.key || info.key, lookupKey: info.lookup });
  }
  return idx;
}

function headerOf(card) {
  return card?.header && typeof card.header === "object" ? card.header : {};
}

function recordedAtOf(card) {
  const h = headerOf(card);
  return String(h.created || h.updated || '').slice(0, 10);
}

function baseLineOf(card) {
  return Number(card?.startLine || 1) || 1;
}

/**
 * 从一组卡片抽取全部关系（结构标记 + 明确文字证据）。
 * cards: Array<{ key, lookupKey?, ref, scope, text(完整原文件), version, title, header, startLine? }>
 * 返回 relation[]；explicit_text_evidence 一律 confirmed:false（候选，不判有效）。
 */
export function extractCardRelations(cards, opts = {}) {
  const index = cardIndexOf(cards);
  const relations = [];
  const seen = new Set();
  const push = (r) => {
    const k = `${r.kind}|${r.fromCard || r.fromRef}|${r.toCard || r.toRef}|${r.evidenceRef}|${r.evidenceLine}`;
    if (seen.has(k)) return;
    seen.add(k);
    relations.push(r);
  };

  // ── 1. V5 supersedes / replaced_by 结构标记（直接连，M23）
  for (const card of index.values()) {
    const h = headerOf(card);
    if (h.replacedBy) {
      const targetLookup = String(h.replacedBy).toUpperCase();
      const target = index.get(targetLookup);
      push({
        id: `tag_sup_${targetLookup}_${card.lookupKey}`,
        fromCard: target?.key || targetLookup,
        fromRef: target?.ref || `decisions/${targetLookup}.md`,
        toCard: card.key,
        toRef: card.ref,
        kind: "supersedes",
        source: "structured_tag",
        confirmed: true,
        strength: "marker",
        rangeKnown: true,
        scopeNote: `${targetLookup} 替代 ${card.lookupKey}`,
        effectiveAt: "",
        effectiveAtKnown: false,
        effectiveAtSource: "unknown",
        recordedAt: recordedAtOf(card),
        evidenceRef: card.ref,
        evidenceLine: baseLineOf(card),
        evidenceEndLine: baseLineOf(card),
        evidenceLines: [baseLineOf(card)],
        evidenceSnippet: `replaced_by: ${targetLookup}`,
        subjectCard: card.lookupKey,
      });
    }
    for (const oldRaw of h.supersedes || []) {
      const oldLookup = String(oldRaw).toUpperCase();
      const oldCard = index.get(oldLookup);
      push({
        id: `tag_sup_${card.lookupKey}_${oldLookup}`,
        fromCard: card.key,
        fromRef: card.ref,
        toCard: oldCard?.key || oldLookup,
        toRef: oldCard?.ref || `decisions/${oldLookup}.md`,
        kind: "supersedes",
        source: "structured_tag",
        confirmed: true,
        strength: "marker",
        rangeKnown: true,
        scopeNote: `${card.lookupKey} 替代 ${oldLookup}`,
        effectiveAt: "",
        effectiveAtKnown: false,
        effectiveAtSource: "unknown",
        recordedAt: recordedAtOf(card),
        evidenceRef: card.ref,
        evidenceLine: baseLineOf(card),
        evidenceEndLine: baseLineOf(card),
        evidenceLines: [baseLineOf(card)],
        evidenceSnippet: `supersedes: ${oldLookup}`,
        subjectCard: oldLookup,
      });
    }
  }

  // ── 2. 显式判断标记 [claim:id] / [corrects:id]（跨卡配对，直接连）
  const claimMap = new Map();
  for (const card of index.values()) {
    if (card.scope && card.scope !== "decisions") continue;
    const lineIndex = buildLineIndex(card.text, baseLineOf(card));
    for (const L of lineIndex) {
      if (L.skip) continue;
      const m = STRUCTURED_MARKER_RE.exec(L.text);
      if (!m) continue;
      const item = {
        kind: m[1],
        claimId: m[2],
        text: m[3].trim(),
        ref: normRel(card.ref),
        cardKey: card.key,
        lookup: card.lookupKey,
        line: L.n,
        lineRef: L,
        version: card.version,
        card,
      };
      if (!claimMap.has(item.claimId)) claimMap.set(item.claimId, []);
      claimMap.get(item.claimId).push(item);
    }
  }
  for (const [claimId, items] of claimMap.entries()) {
    const baseClaims = items.filter((i) => i.kind === "claim");
    const edits = items.filter((i) => i.kind === "corrects");
    for (const ed of edits) {
      for (const base of baseClaims) {
        if (base.ref === ed.ref) continue;
        const lineIndex = buildLineIndex(ed.card.text, baseLineOf(ed.card));
        const startIdx = lineIndex.findIndex((L) => L.n === ed.line);
        const blk = startIdx >= 0 ? extendEvidenceBlock(lineIndex, startIdx, base.lookup) : { startLine: ed.line, endLine: ed.line, block: [ed.lineRef] };
        const eff = effectiveDateOf(blk.block, ed.lineRef);
        push({
          id: `tag_claim_${ed.lookup}_${base.lookup}_${claimId}`,
          fromCard: ed.cardKey,
          fromRef: ed.ref,
          fromClaim: claimId,
          toCard: base.cardKey,
          toRef: base.ref,
          toClaim: claimId,
          kind: ERROR_FIX_HINT_RE.test(ed.text) ? "corrects_error" : "revises",
          source: "structured_tag",
          confirmed: true,
          strength: "marker",
          rangeKnown: true,
          scopeNote: `判断 [${claimId}]：${ed.text.slice(0, 140)}`,
          effectiveAt: eff.date,
          effectiveAtKnown: Boolean(eff.date),
          effectiveAtSource: eff.source,
          effectiveAtLine: eff.line,
          recordedAt: recordedAtOf(ed.card),
          evidenceRef: ed.ref,
          evidenceLine: blk.startLine,
          evidenceEndLine: blk.endLine,
          evidenceLines: blk.block.map((L) => L.n),
          evidenceSnippet: ed.text.slice(0, 220),
          markerClaimId: claimId,
          subjectCard: base.lookup,
        });
      }
    }
    if (edits.length > 1) {
      for (let i = 0; i < edits.length; i++) {
        for (let j = i + 1; j < edits.length; j++) {
          push({
            id: `tag_conflict_${edits[i].lookup}_${edits[j].lookup}_${claimId}`,
            fromCard: edits[i].cardKey,
            fromRef: edits[i].ref,
            fromClaim: claimId,
            toCard: edits[j].cardKey,
            toRef: edits[j].ref,
            toClaim: claimId,
            kind: "contradicts",
            source: "structured_tag",
            confirmed: true,
            strength: "marker",
            rangeKnown: true,
            scopeNote: `同一判断 [${claimId}] 存在两条并发修订，未确认主次`,
            effectiveAt: "",
            effectiveAtKnown: false,
            effectiveAtSource: "unknown",
            recordedAt: recordedAtOf(edits[i].card),
            evidenceRef: edits[i].ref,
            evidenceLine: edits[i].line,
            evidenceEndLine: edits[i].line,
            evidenceLines: [edits[i].line],
            evidenceSnippet: `${edits[i].lookup} vs ${edits[j].lookup}`,
            subjectCard: edits[i].lookup,
          });
        }
      }
    }
  }

  // ── 3. 明确卡号引用的自然语言证据（候选，永不自动确认）
  const grouped = new Map();
  for (const card of index.values()) {
    if (card.scope && card.scope !== "decisions") continue;
    const lineIndex = buildLineIndex(card.text, baseLineOf(card));
    const title = String(card.title || '').replace(new RegExp(`\\b${card.lookupKey}\\b`,'ig'),'');
    for (let i = 0; i < lineIndex.length; i++) {
      const L = lineIndex[i];
      if (L.skip) continue;
      const line = L.text;
      if (!line.trim()) continue;
      const cited = [...new Set((line.match(/\b[DELG]\d+\b/gi) || []).map((k) => k.toUpperCase()))].filter(
        (k) => k !== card.lookupKey
      );
      if (!cited.length) continue;
      for (const targetLookup of cited) {
        const target = index.get(targetLookup);
        if (!target) continue;
        const verdict = classifyCitation(line, targetLookup, cited, title, card.lookupKey);
        if (!verdict.kind) continue;
        const blk = extendEvidenceBlock(lineIndex, i, targetLookup);
        const eff = EFFECT_CHANGING_KINDS.has(verdict.kind) ? effectiveDateOf(blk.block, L) : {date:'',source:'unknown',line:null};
        const ownNum = Number(String(card.lookupKey).slice(1));
        const tgtNum = Number(String(targetLookup).slice(1));
        let kind = verdict.kind;
        if (Number.isFinite(ownNum) && Number.isFinite(tgtNum) && ownNum < tgtNum && kind !== "extends") {
          kind = "same_origin";
        }
        const hasSpecificClause = /§|第\s*\d|条|项|默认|字段|条件|[“「]/.test(line);
        const unchangedNote = UNCHANGED_HINT_RE.test(line) ? line.trim().slice(0, 180) : "";
        const rel = {
          id: `txt_${kind}_${card.lookupKey}_${targetLookup}_L${L.n}`,
          fromCard: card.key,
          fromRef: card.ref,
          toCard: target.key,
          toRef: target.ref,
          kind,
          source: "explicit_text_evidence",
          confirmed: false, // R5：候选，未核实前不得判有效
          strength: verdict.strength,
          negatedChange: verdict.negated === true,
          rangeKnown: false,
          sharedTarget: verdict.shared === true,
          reason: verdict.reason,
          scopeNote: verdict.referenceOnly ? `仅保留引用，未推断修订方向：${line.trim().slice(0,180)}` : verdict.negated
            ? `明确声明不改变 ${targetLookup}（否定式，不构成效力变更）：${line.trim().slice(0, 140)}`
            : hasSpecificClause
              ? line.trim().slice(0, 180)
              : `提及变更 ${targetLookup}，但受影响的具体句段仍需核对。`,
          unchangedNote,
          effectiveAt: eff.date,
          effectiveAtKnown: Boolean(eff.date),
          effectiveAtSource: eff.source,
          effectiveAtLine: eff.line,
          recordedAt: recordedAtOf(card),
          evidenceRef: card.ref,
          evidenceLine: blk.startLine,
          evidenceEndLine: blk.endLine,
          evidenceLines: blk.block.map((x) => x.n),
          evidenceSnippet: line.trim().slice(0, 220),
          evidenceContext: blk.block.map(x => x.text.trim()).join('\n'),
          subjectCard: targetLookup,
        };
        const gk = `${kind}|${card.lookupKey}|${targetLookup}`;
        if (!grouped.has(gk)) grouped.set(gk, []);
        grouped.get(gk).push(rel);
      }
    }
  }
  // 同一 (kind, from, to) 只保留最早一条为主证据，其余行号并入 evidenceLines
  for (const rows of grouped.values()) {
    rows.sort((a, b) => a.evidenceLine - b.evidenceLine);
    const primary = { ...rows[0] };
    const allLines = [...new Set(rows.flatMap((r) => r.evidenceLines))].sort((a, b) => a - b);
    primary.evidenceLines = allLines;
    primary.supportingCount = rows.length;
    // 不跨断言借日期；同卡另有互异生效日时留给各段原文核对。
    if (rows.some(r => r.effectiveAt && r.effectiveAt !== primary.effectiveAt)) {
      Object.assign(primary,{effectiveAt:'',effectiveAtKnown:false,effectiveAtSource:'unknown',effectiveAtLine:null});
    }
    push(primary);
  }

  if (opts.includeNegated === false) {
    return relations.filter((r) => r.negatedChange !== true);
  }
  return relations;
}

// ───────────────────────────── R4 用户原话改口 ─────────────────────────────

/**
 * 从 L4 用户原话里抽取「有出处的改口」（M110）。
 * userMessages: Array<{ ref, text, version, startLine? }>
 * 返回 { oralCorrections, rejected, relations }。
 *   oralCorrections 只含「有变更信号 + 对象可定位」的可执行改口；
 *   临时只读指令、提问、否定式一律进 rejected，绝不当作改口或已确认修订。
 */
export function extractUserRelations(userMessages, cards, opts = {}) {
  const index = cardIndexOf(cards);
  const oralCorrections = [];
  const rejected = [];
  const relations = [];
  const seen = new Set();

  for (const d of userMessages || []) {
    const ref = normRel(d.ref);
    const lines = String(d.text ?? "").split(/\r\n?|\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim() || line.startsWith("#")) continue;
      const lineNo = (Number(d.startLine || 1) || 1) + i;
      const change = ORAL_CHANGE_RE.test(line);
      const errFix = ORAL_ERROR_FIX_RE.test(line);
      const cited = [...new Set((line.match(/\b[DELG]\d+\b/gi) || []).map((k) => k.toUpperCase()))];
      const resolved = cited.filter((k) => index.has(k));
      const unresolvedCards = cited.filter((k) => !index.has(k));
      const at = extractDateFromText(line, "");
      const base = {
        id: `oral_${stableId(`${ref}:${lineNo}:${line}`)}`,
        ref,
        line: lineNo,
        version: d.version || "",
        address: `ev:logs:${ref}${d.version ? `@${String(d.version).slice(0, 12)}` : ""}#L${lineNo}`,
        at,
        citedCards: cited,
        unresolvedCards,
        text: line.trim().length > 640 ? `${line.trim().slice(0, 640)}…（节选，有省略）` : line.trim(),
        source: "user_oral_correction",
      };

      if (!change && !errFix) {
        // 没有变更信号：点到卡片时也留一条「明确不算改口」的审计记录（复验：仅询问历史也触发误用预警）
        if (cited.length) {
          const nrev = hintWithNegation(REVISE_HINT_RE, line);
          const nerr = hintWithNegation(ERROR_FIX_HINT_RE, line);
          if ((nrev.hit && nrev.negated) || (nerr.hit && nerr.negated)) {
            rejected.push({ ...base, rejectedReason: "negated", note: "原话明确否定该变更，不构成改口。" });
          } else if (QUESTION_RE.test(line.trim())) {
            rejected.push({ ...base, rejectedReason: "question", note: "提问不是改口，不得据此判旧卡失效。" });
          } else if (SESSION_INSTRUCTION_RE.test(line) || PROHIBIT_EDIT_RE.test(line)) {
            rejected.push({
              ...base,
              rejectedReason: "session_instruction",
              note: "会话级临时指令（只读/不要改文件）不是对记忆的改口，不得拿来约束现在（M04）。",
            });
          }
        }
        continue;
      }

      const utterance = line.replace(/^\s*-?\s*20\d\d-\d\d-\d\d\s+[\d:]+\s*(?:\([^)]*\))?\s*/, '');
      if (QUESTION_RE.test(utterance.trim()) || UNCERTAIN_RE.test(utterance)) {
        rejected.push({ ...base, rejectedReason: "question", note: "提问不是改口，不得据此判旧卡失效。" });
        continue;
      }
      const rev = hintWithNegation(REVISE_HINT_RE, line);
      const err = hintWithNegation(ERROR_FIX_HINT_RE, line);
      if ((rev.hit && rev.negated) || (err.hit && err.negated)) {
        rejected.push({ ...base, rejectedReason: "negated", note: "原话明确否定该变更，不构成改口。" });
        continue;
      }
      if (SESSION_INSTRUCTION_RE.test(utterance) || TEMPORARY_RE.test(utterance)) {
        rejected.push({
          ...base,
          rejectedReason: "session_instruction",
          note: "会话级临时指令（只读/不要改文件）不是对记忆的改口，不得拿来约束现在（M04）。",
        });
        continue;
      }
      // 「以后不要修改 D2」禁止的是编辑动作，不是改变既有决定；只有同时给出新做法才算改口
      if (PROHIBIT_EDIT_RE.test(line) && !REPLACEMENT_VERB_RE.test(line)) {
        rejected.push({
          ...base,
          rejectedReason: "session_instruction",
          note: "原话禁止的是编辑动作（不要修改/不要动），不是对既有决定的改口。",
        });
        continue;
      }
      if (!resolved.length || cited.length !== 1) {
        rejected.push({
          ...base,
          rejectedReason: unresolvedCards.length ? "unresolved_object" : "no_object",
          needsScopeCheck: true,
          note: "有变更信号但对象无法定位到具体卡片，按未核实依据保留，不自动判任何卡失效（M110）。",
        });
        continue;
      }

      const kind = errFix ? 'corrects_error' : 'revises';
      const versionLimited = VERSION_LIMIT_RE.test(utterance);
      // 时间副词本身不等于变更（「以后再看 D1」）。限定在一版的原话只保留为线索。
      if (!errFix && !/(?:别再|不要再|不再|改为|改成|换成|取消|撤销|废止|停止|不用再|恢复为|今后都|以后都)/.test(utterance)) {
        rejected.push({...base,rejectedReason:'no_change',note:'未明确给出变更。'});
        continue;
      }
      const item = {
        ...base,
        changeKind: kind,
        confirmed: !versionLimited,
        versionLimited,
        rangeKnown: false,
        needsScopeCheck: true,
        note: versionLimited ? '版本及适用范围待核，不自动改变长期规则。' : '用户原话直接改口（M110）；仅按原话范围理解，不自动写成长期决定。',
      };
      oralCorrections.push(item);

      for (const targetLookup of resolved) {
        const target = index.get(targetLookup);
        const rid = `oral_${item.id}_${targetLookup}`;
        if (seen.has(rid)) continue;
        seen.add(rid);
        relations.push({
          id: rid,
          fromCard: null,
          fromRef: ref,
          toCard: target.key,
          toRef: target.ref,
          kind,
          source: "user_oral_correction",
          confirmed: item.confirmed,
          versionLimited,
          address: item.address,
          version: item.version,
          strength: "user-oral",
          rangeKnown: false,
          scopeNote: `${item.note} ${item.text}`,
          effectiveAt: versionLimited ? '' : at,
          effectiveAtKnown: !versionLimited && Boolean(at),
          effectiveAtSource: !versionLimited && at ? "user-message" : "unknown",
          effectiveAtLine: !versionLimited && at ? lineNo : null,
          recordedAt: at,
          evidenceRef: ref,
          evidenceLine: lineNo,
          evidenceEndLine: lineNo,
          evidenceLines: [lineNo],
          evidenceSnippet: item.text,
          subjectCard: targetLookup,
        });
      }
    }
  }
  return { oralCorrections, rejected, relations };
}

// ───────────────────────────── R2 双时点汇总 ─────────────────────────────

/**
 * M41 / M80：把一批效力变更关系按 asOf 归类。
 * ★ 未确认（confirmed !== true）的关系永远进 candidates，绝不进 applicableAtDate。
 * ★ 生效日未知的关系进 unknownEffectiveAt，绝不拿补记日顶替。
 */
export function summarizeAsOf(relations, asOf) {
  const date = String(asOf || "").slice(0, 10);
  const applicableAtDate = [];
  const backfilled = [];
  const errorFixes = [];
  const laterChanges = [];
  const unknownEffectiveAt = [];
  const candidates = [];

  for (const r of relations || []) {
    const eff = String(r.effectiveAt || "").slice(0, 10);
    const rec = String(r.recordedAt || "").slice(0, 10);
    const known = r.effectiveAtKnown !== false && Boolean(eff);
    const isBackfilled = Boolean(known && rec && rec > date);
    const entry = {
      ...r,
      effectiveAt: eff,
      recordedAt: rec,
      effectiveAtKnown: known,
      backfilled: isBackfilled,
      dateBasis: known ? "effective" : "unknown",
    };
    if (r.confirmed !== true) {
      candidates.push({
        ...entry,
        note: known
          ? `候选待核：文本证据指向 ${eff} 生效${isBackfilled ? `（于 ${rec} 补录，M80）` : ""}；未确认前不得判为已生效。`
          : "候选待核：文本证据未写明生效日期；未确认前不得判为已生效。",
      });
      continue;
    }
    if (r.kind === "corrects_error") {
      errorFixes.push({
        ...entry,
        note: `当时记作旧说法，后于 ${rec || "后来"} 核实当时实际情况有误（纠正误记，M41）；对 ${date} 之前的时点同样成立。`,
      });
      continue;
    }
    if (!known) {
      unknownEffectiveAt.push({
        ...entry,
        note: "该变更没有可核实的生效日期，既不能判为当时已生效，也不能判为后来才发生（M80）。",
      });
      continue;
    }
    if (eff <= date) {
      const withNote = {
        ...entry,
        note: isBackfilled
          ? `发生于 ${eff}（于 ${rec} 补录，M80），在 ${date} 时已实际生效。`
          : `在 ${date} 时已生效。`,
      };
      applicableAtDate.push(withNote);
      if (isBackfilled) backfilled.push(withNote);
    } else {
      laterChanges.push({ ...entry, note: `发生于 ${eff}，晚于 ${date}。` });
    }
  }

  return {
    asOf: date,
    applicableAtDate,
    backfilled,
    errorFixes,
    laterChanges,
    unknownEffectiveAt,
    candidates,
    note: "applicableAtDate 只含已确认关系；未确认的文本证据一律在 candidates，生效日不明的在 unknownEffectiveAt。",
  };
}

// ───────────────────────────── R6 主线聚合 ─────────────────────────────

function relationDate(rows) {
  const dates = new Set(rows.filter(r => r.effectiveAtKnown !== false && r.effectiveAt).map(r => r.effectiveAt.slice(0,10)));
  return dates.size === 1 ? [...dates][0] : '';
}

// U09：仅摘录能直接复核的新卡，不把新卡号、修改时间、标题、相似词或关系类别当作结论。
// 这里的 current 不参与关系确认、整理写回或按时间判定。多来源时绝不依赖迭代顺序选赢家。
export function currentRuleFor(index, coreRels) {
  const sources = new Set(coreRels.filter(r => r.fromCard).map(r => r.fromCard.toUpperCase()));
  if (sources.size !== 1 || coreRels.some(r => r.kind === 'contradicts' || r.kind === 'revokes')) return null;
  const card = index.get([...sources][0]);
  const h = headerOf(card);
  if (!card || (card.scope && card.scope !== 'decisions') || h.replacedBy ||
      !['active','legacy_active','legacy'].includes(card.status || h.status || 'active') ||
      (!h.legacy && h.confidence && h.confidence !== 'verified')) return null;
  const links = coreRels.filter(r => r.fromCard);
  const basis = links.find(r => r.evidenceContext) || links.find(r => r.evidenceRef === card.ref && r.evidenceLine);
  const context = basis?.evidenceContext || (basis?.fromClaim ? basis.evidenceSnippet : '') || '';
  const lines = context.split('\n').filter(Boolean);
  if (basis?.sharedTarget) return null;
  const stated = lines.find(s => RULE_RE.test(s) && !SUPPORT_PREFIX_RE.test(s) && !UNCERTAIN_RE.test(s));
  const summary = stated || (RULE_RE.test(h.summary || '') ? h.summary : '');
  if (!summary || UNCERTAIN_RE.test(summary) || TEMPORARY_RE.test(summary) || VERSION_LIMIT_RE.test(summary) || /(?:改为|改成)?按[新旧](?:规则|口径|方案)?[。！;；\s]*$/.test(summary)) return null;
  const conditions = [...new Set([...lines.filter(s => s !== summary && (CONDITION_RE.test(s) || SUPPORT_PREFIX_RE.test(s))),
    ...links.flatMap(r => [r.condition,r.unchangedNote]), ...(Array.isArray(h.scope) ? h.scope : []),
    ...(h.summary && CONDITION_RE.test(h.summary) ? [h.summary] : [])].filter(Boolean))];
  const start = basis?.evidenceLine || card.startLine || 1;
  const end = basis?.evidenceEndLine || start;
  const scope = card.scope || 'decisions';
  const ver = card.version ? `@${String(card.version).slice(0,12)}` : '';
  const address = `ev:${scope}:${normRel(card.ref)}${ver}#L${start}${end>start ? `-L${end}` : ''}`;
  return {
    cardKey:card.key, summary, conditions, effectiveAt:relationDate(links), recordedAt:recordedAtOf(card),
    ref:card.ref, address:stated ? address : card.address || address, scope,
    rangePending:!links.some(r => r.confirmed === true && r.rangeKnown === true),
  };
}

/** 线程 id → 安全文件名（确定性、不越界、保留可读）。 */
export function safeThreadFileName(id) {
  const raw = String(id ?? "");
  const cleaned = raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  if (cleaned && cleaned === raw) return cleaned;
  return `${cleaned || "thread"}-${stableId(raw, 8)}`;
}

/**
 * M22 / M82 / M83：按「演变主体」聚合问题主线。
 * 主体 = 被效力变更（修订/纠错/替代/撤销/矛盾）指向的那张卡；
 * 主线只收该主体的一跳邻居，绝不做全图连通分量（避免「主线变成大组」）。
 */
export function deriveThreads(cards, relations, registeredThreads = [], opts = {}) {
  const maxItems = Number(opts.maxItems) > 0 ? Number(opts.maxItems) : 25;
  const index = cardIndexOf(cards);
  const threads = [];
  const usedIds = new Set();

  for (const t of registeredThreads || []) {
    const id = String(t.id || "");
    if (!id || usedIds.has(id)) continue;
    usedIds.add(id);
    // 手工主线也要让概览、详情与离线页得到相同关系；不能只因某个端点在主线里就纳入。
    const items = Array.isArray(t.items) ? t.items : [];
    const keys = new Set(items.flatMap(i => [i.cardKey, i.ref]).filter(Boolean).map(k => String(k).toUpperCase()));
    const inside = (card, ref) => [card, ref].some(k => k && keys.has(String(k).toUpperCase()));
    const links = (relations || []).filter(r => r.kind !== 'unrelated' && inside(r.fromCard,r.fromRef) && inside(r.toCard,r.toRef));
    const coreRelations = links.filter(r => EFFECT_CHANGING_KINDS.has(r.kind));
    const pending = coreRelations.some(r => r.confirmed !== true || r.rangeKnown === false || r.kind === 'contradicts');
    threads.push({ ...t, id, source:t.source || 'registered', relations:links, coreRelations, pending,
      current:currentRuleFor(index,coreRelations), items:items.map(it => {
        const key = String(it.cardKey || '').toUpperCase();
        const card = index.get(key);
        const known = card && (!it.ref || normRel(it.ref) === normRel(card.ref));
        const bySource = coreRelations.filter(r => key && String(r.fromCard || '').toUpperCase() === key);
        return {...it, title:it.title || (known ? card.title : it.ref),
          recordedAt:(known && recordedAtOf(card)) || it.recordedAt || '',
          effectiveAt:it.effectiveAt || relationDate(bySource)};
      }) });
  }
  const registeredSubjects = new Set();
  for (const t of threads) {
    for (const it of t.items || []) {
      const k = String(it.cardKey || "").toUpperCase();
      if (k) registeredSubjects.add(k);
    }
  }

  const bySubject = new Map();
  for (const r of relations || []) {
    if (r.kind === "unrelated" || r.kind === "alias_of" || r.kind === "merged_into") continue;
    if (!EFFECT_CHANGING_KINDS.has(r.kind)) continue;
    const subject = String(r.toCard || r.subjectCard || r.toRef || "").toUpperCase();
    if (!subject) continue;
    if (!bySubject.has(subject)) bySubject.set(subject, []);
    bySubject.get(subject).push(r);
  }

  for (const [subject, coreRels] of [...bySubject.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (registeredSubjects.has(subject)) continue;
    const subjectCard = index.get(subject);
    if (!subjectCard) continue;
    const involved = new Map();
    involved.set(subject, subjectCard);
    const rels = [];
    const seenRel = new Set();
    const addRel = (r) => {
      if (seenRel.has(r.id)) return;
      seenRel.add(r.id);
      rels.push(r);
    };
    for (const r of coreRels) addRel(r);
    // 一跳邻居：与主体直接相关的其它关系（沿用/同源等）
    for (const r of relations || []) {
      if (r.kind === "unrelated" || r.kind === "alias_of") continue;
      const a = String(r.fromCard || r.fromRef || "").toUpperCase();
      const b = String(r.toCard || r.toRef || "").toUpperCase();
      if (a !== subject && b !== subject) continue;
      addRel(r);
      for (const k of [a, b]) {
        if (k && k !== subject && index.has(k)) involved.set(k, index.get(k));
      }
    }

    let items = [...involved.values()];
    let partial = false;
    let omittedCount = 0;
    if (items.length > maxItems) {
      const keep = new Set([subject]);
      for (const r of coreRels) {
        const a = String(r.fromCard || r.fromRef || "").toUpperCase();
        const b = String(r.toCard || r.toRef || "").toUpperCase();
        if (a) keep.add(a);
        if (b) keep.add(b);
      }
      const kept = items.filter((c) => keep.has(c.lookupKey));
      omittedCount = items.length - kept.length;
      partial = true;
      items = kept;
    }

    const id = `auto-${subject.toLowerCase()}`;
    if (usedIds.has(id)) continue;
    usedIds.add(id);
    const conflict = coreRels.some(r => r.kind === 'contradicts');
    const current = currentRuleFor(index,coreRels);
    const pending = conflict || coreRels.some(r => r.confirmed !== true || r.rangeKnown === false);
    threads.push({
      id,
      title: `${subjectCard.title || subject} 的沿革`,
      source: "derived_relations",
      status: conflict ? 'conflict_unresolved' : pending ? 'pending' : 'active',
      pending,
      current,
      subjectCard: subject,
      aliases: [],
      partial,
      omittedCount,
      items: items.map((c) => ({
        cardKey: c.key,
        lookupKey: c.lookupKey,
        ref: c.ref,
        scope: c.scope,
        title: c.title,
        status: c.status,
        version: c.version,
        address: c.address || "",
        at: String(headerOf(c).created || '').slice(0,10), // 兼容创建日字段，不作为生效日
        updated: String(headerOf(c).updated || '').slice(0,10),
        effectiveAt: relationDate(coreRels.filter(r => r.fromCard?.toUpperCase() === c.lookupKey)),
        recordedAt: recordedAtOf(c),
      })),
      coreRelations: coreRels,
      relations: rels,
    });
  }
  return threads;
}

// ───────────────────────────── 时间对比（纯函数版） ─────────────────────────────

export function diffRelationsBetweenDates(cards, relations, fromDate, toDate, opts = {}) {
  const t1 = String(fromDate || "").slice(0, 10);
  const t2 = String(toDate || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t1) || !/^\d{4}-\d{2}-\d{2}$/.test(t2)) {
    return { ok: false, reason: "请提供 YYYY-MM-DD 格式的两个日期（fromDate / toDate）。" };
  }
  const thread = opts.threadId ? (opts.threads || []).find((x) => x.id === opts.threadId) : null;
  if (opts.threadId && !thread) return { ok: false, reason: `未找到问题主线：${opts.threadId}` };
  const allowed = thread ? new Set((thread.items || []).map((i) => String(i.lookupKey || i.cardKey || "").toUpperCase())) : null;

  const added = [];
  const revised = [];
  const revoked = [];
  const errorCorrected = [];
  const unknownEffectiveAt = [];
  const candidates = [];

  for (const card of cards || []) {
    const lookup = String(card.lookupKey || card.key || "").toUpperCase();
    if (allowed && !allowed.has(lookup)) continue;
    const d = String(headerOf(card).created || "").slice(0, 10);
    if (d && d > t1 && d <= t2) {
      added.push({ cardKey: card.key, ref: card.ref, title: card.title, date: d, address: card.address || "" });
    }
  }
  for (const r of relations || []) {
    const a = String(r.fromCard || r.fromRef || "").toUpperCase();
    const b = String(r.toCard || r.toRef || "").toUpperCase();
    if (thread?.coreRelations && b !== thread.subjectCard) continue;
    if (allowed && !allowed.has(a) && !allowed.has(b)) continue;
    if (r.confirmed !== true) {
      candidates.push(r);
      continue;
    }
    const eff = String(r.effectiveAt || "").slice(0, 10);
    const rec = String(r.recordedAt || "").slice(0, 10);
    const known = r.effectiveAtKnown !== false && Boolean(eff);
    if (!known) {
      // 生效日不明 ⇒ 单列，绝不按补记日算作「这段时间内发生的变更」（M80）
      unknownEffectiveAt.push({
        ...r,
        dateBasis: "unknown",
        recordedAt: rec,
        note: rec
          ? `生效日未写明；补记于 ${rec}，不得当作生效日。`
          : "生效日与补记日都不可核实。",
      });
      continue;
    }
    const row = { ...r, dateBasis: "effective", date: eff };
    const d = eff;
    if (d <= t1 || d > t2) continue;
    if (r.kind === "corrects_error") errorCorrected.push(row);
    else if (r.kind === "revokes" || r.kind === "supersedes") revoked.push(row);
    else if (r.kind === "revises") revised.push(row);
  }
  return {
    ok: true,
    fromDate: t1,
    toDate: t2,
    threadId: opts.threadId || null,
    added,
    revised,
    revoked,
    errorCorrected,
    unknownEffectiveAt,
    unknownDate: unknownEffectiveAt, // 兼容旧字段名
    candidates,
    note: "candidates 为未确认的文本证据，不计入已发生的变更；unknownEffectiveAt 为生效日不明的关系（不按补记日顶替）。",
  };
}

// ───────────────────────────── R7 当前事项 ─────────────────────────────

/**
 * 从活跃台账正文解析事项块，只把仍在进行的事项算「正在做什么」。
 * 已结束（done/cancelled）与非法状态（如 workItem 枚举外的 in_progress）单列，绝不冒充当前工作。
 */
export function activeLedgerItems(text, ref = "", baseLine = 1) {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  const lines = src.split(/\r\n?|\n/);
  const open = [];
  const ended = [];
  const issues = [];
  let inFence = false;
  let cur = null;

  const flush = () => {
    if (!cur) return;
    const rawStatus = String(cur.fields["状态"] || "").replace(/<!--.*?-->/g, "").trim();
    const status = (rawStatus.split(/[·\s|]/)[0] || "").trim().toLowerCase();
    const item = {
      workId: cur.workId,
      title: cur.title,
      ref: normRel(ref),
      line: cur.line,
      status: status || "unknown",
      rawStatus,
      progress: cur.fields["进展"] || "",
      gap: cur.fields["缺口"] || "",
      next: cur.fields["下一步"] || "",
      evidence: cur.fields["证据"] || "",
    };
    if (OPEN_WORK_STATUSES.has(status)) open.push(item);
    else if (ENDED_WORK_STATUSES.has(status)) ended.push(item);
    else {
      issues.push({
        ...item,
        statusValid: false,
        reason: status
          ? `事项状态「${status}」不在受支持枚举（active/blocked/paused/done/cancelled）内，未当作当前工作。`
          : "事项缺少状态行，无法判断是否仍在进行，未当作当前工作。",
      });
    }
    cur = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^ {0,3}(?:`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const h = /^##\s+事项\s+\[([^\]]+)\]\s*·\s*(.+)$/.exec(line);
    if (h) {
      flush();
      cur = { workId: h[1].trim(), title: h[2].trim(), line: baseLine + i, fields: {} };
      continue;
    }
    if (/^##\s/.test(line)) {
      flush();
      continue;
    }
    if (cur) {
      const f = /^-\s*([^：:]{1,12})[：:]\s*(.*)$/.exec(line);
      if (f) cur.fields[f[1].trim()] = f[2].trim();
    }
  }
  flush();
  return { open, ended, issues };
}

// ───────────────────────────── 标题来源（防正文冒充标题） ─────────────────────────────

/**
 * 弱候选的标题不得用正文首行冒充：只有卡片标题 / 真实 Markdown 标题才算标题，
 * 否则回退到文件名，并标明来源（M93 / 复验 §三）。
 */
export function resolveTitle({ cardTitle = "", docTitle = "", ref = "", docText = "" } = {}) {
  if (cardTitle && cardTitle.trim()) return { title: cardTitle.trim(), titleSource: "card" };
  const head = String(docTitle || "").trim();
  const firstLine = String(docText || "").split(/\r\n?|\n/).find((l) => l.trim()) || "";
  const looksLikeHeading = /^#{1,6}\s+\S/.test(firstLine);
  if (head && (looksLikeHeading || head !== firstLine.trim().slice(0, 120))) {
    return { title: head, titleSource: "heading" };
  }
  if (head && head.length <= 60 && !/[。；;]/.test(head)) return { title: head, titleSource: "heading" };
  return { title: normRel(ref).split("/").pop() || normRel(ref) || "（无标题）", titleSource: "filename" };
}
