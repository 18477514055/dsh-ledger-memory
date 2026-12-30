/**
 * memory-map-delivery.js —— 大记忆地图的模型侧送达策略（零额外模型 · 推而不强迫）
 *
 * 落实访谈送达与可见性规则：
 *   - M13 / M18 / M19 / M73 / M75：新开局给全貌概览，压后优先停点与时间差并排 + 全图入口
 *   - M15：用户明确的主焦点 A 保持中心，B 仅补局部资料
 *   - M16 / M92 / M93（修订第一二阶段 Q21）：普通低把握弱候选只给标题、关联理由与一键展开入口
 *   - M17 / M94：仍可见且未变时不重发正文；可见性不可确认时先给短入口
 *   - M20 / M90：命中**已证实**被改旧句时标「此处已改」；未证实关系只作「候选待核」（M23 / M24）
 *   - M63 / M67：存在未处理意见时模型可见原意见，但不主动向用户发问或擅自改记忆
 *   - M85：用户直接追问演变/现行结论时，直接给现行结论、旧说法、变更依据、例外与原文地址
 *   - M109：出现**明确**误用旧规则信号（草稿动作 / 读过旧卡后动手）才补关键差异和出处，不拦动作；
 *           绝不把用户提问本身当成误用信号
 *   - M110：L4 用户**明确改口**原话即使无正式卡也作为有出处的纠正证据；临时指令、否定句不算改口
 *   - M95 / M103 / M104 / M108：构造、选中、实际投递、采用**分开记**；查审计不触发新审计（不自激）
 *
 * ★ 审计口径（本次返工的核心）：
 *   `buildMapDeliveryPacket` 只写「已构造」一行（deliveryOk 恒为 null），
 *   **实际是否送出**由宿主在真正注入成功后调 `finalizeMapDelivery` 追加一行 `delivery_confirm`；
 *   采用/接续结果仍走 `recordAuditOutcome`（M108）。任何一行都不许先记送达再筛掉。
 */
import { memoryBaseOf } from "./base.js";
import {
  MAP_AUDIT_STAGES,
  appendMapAudit,
  findOpenOpinionsFor,
  normRel,
  sha256Hex,
} from "./memory-map-store.js";
import {
  buildMapOverview,
  buildMemoryMapGraph,
  lookupRuleNotes,
  queryMemoryMap,
  revisionsForTarget,
} from "./memory-map-engine.js";

const DIRECT_EVOLUTION_QUERY_RE = /现在到底|还要不要|为什么改|为何改|怎么改的|什么时候改|哪些没变|哪些变了|改了哪|原来是|当初为什|现行结论|是否还默认|为何是\s*70%|为什么是\s*70%|何时内核先压/i;

// M109：只有「正在按旧规则动手」才算误用信号；提问、历史回看、明确禁止动作一律不算。
const ACTION_INTENT_RE = /准备|将要|打算|我会|我先|我现在|接下来|开始|执行|发送|修改|改成|写入|调用|部署|提交|发布|启用|应用|按\s*[DELG]\d+|按照\s*[DELG]\d+/i;
const NEGATED_ACTION_RE = /(?:不|别|勿|无需|不用|不要|不应|不得|禁止|只读|仅参考|只参考)[^。；\n]{0,14}(?:执行|修改|发送|改动|改|做|用|写入|部署|提交|发布|推翻|撤销)/i;
const QUESTION_OR_HISTORY_RE = /为什么|为何|当初|原来|之前|上次|历史|解释|查询|查一下|看看|检查|是否|吗|？|\?|只读|仅参考|只参考|不要修改|不应推翻|不可撤销|不是要改|只问/i;

// M110：只有明确改口才算纠正证据；临时指令 / 局部要求 / 否定句一律排除。
const ORAL_EXPLICIT_RE = /改口|更正|纠正|我纠正|以后(?:都|别|不要|不再|不用)|别再|不要再|不再(?:用|采用|默认|按)|改为|改成|不是那样|说错了|错了|不对/i;
const ORAL_TEMP_RE = /本次|这次|只读|仅参考|只参考|不要修改任何文件|不要修改|不要改动|不要动|临时|暂时|先不要|只问|只是问|检查一下|核对一下|仅供|只用于/i;
const ORAL_NEGATION_RE = /不应推翻|不要推翻|不推翻|不要撤销|不可撤销|不是要改|没有改|并未改|不用改|不改/i;

const stageOr = (name, fallback) => (MAP_AUDIT_STAGES.includes(name) ? name : fallback);

/** M110：这条用户原话是不是**明确改口**（不是临时指令、不是否定句、不是局部要求）。 */
export function isExplicitOralCorrection(text) {
  const t = String(text || "");
  if (!t.trim()) return false;
  if (ORAL_TEMP_RE.test(t) || /这(?:一)?版|本版|当前版本|这个版本|此版本|[?？]|是否|能否/.test(t)) return false;
  if (ORAL_NEGATION_RE.test(t)) return false;
  return ORAL_EXPLICIT_RE.test(t);
}

/**
 * 一条关系能不能当「已生效变更」用。
 * ★ 未证实（confirmed === false）只能作候选；用户原话改口还要再过一遍明确改口判据。
 */
function relationIsEffective(r) {
  if (!r || typeof r !== "object") return false;
  if (r.confirmed !== true) return false;
  if (r.source === "user_oral_correction") {
    return isExplicitOralCorrection(r.evidenceSnippet || "");
  }
  return true;
}

function splitRels(list) {
  const confirmed = [];
  const candidates = [];
  for (const r of Array.isArray(list) ? list : []) {
    (relationIsEffective(r) ? confirmed : candidates).push(r);
  }
  return { confirmed, candidates };
}

/** 兼容旧引擎（未证实混在 effectChanging 里）与新引擎（candidates 单列）。 */
function splitRevs(rev) {
  const base = splitRels(rev?.effectChanging || []);
  const extra = splitRels(rev?.candidates || []);
  return {
    confirmed: base.confirmed,
    candidates: [...base.candidates, ...extra.candidates],
  };
}

function kindLabelOf(kind) {
  return kind === "corrects_error"
    ? "纠正误记"
    : kind === "contradicts"
      ? "存在未决冲突"
      : kind === "supersedes"
        ? "整卡替代"
        : kind === "revokes"
          ? "撤销"
          : "此处已改";
}

/** 候选（未证实）绝不能复用「此处已改」这类已生效措辞。 */
function candidateKindLabelOf(kind) {
  return kind === "corrects_error"
    ? "疑似纠正误记"
    : kind === "contradicts"
      ? "疑似未决冲突"
      : kind === "supersedes"
        ? "疑似整卡替代"
        : kind === "revokes"
          ? "疑似撤销"
          : "疑似修订";
}

function peerTitleOf(graph, r) {
  const peerKey = r.fromCard || r.fromRef || "后续记录";
  // ★ 引擎契约：fromCard 保留**原始大小写**，cardsByKey 以归一化大写为键 ⇒ 必须用 lookup 键查。
  const lookup = String(r.fromLookupKey || r.fromCard || "").trim().toUpperCase();
  const peerCard = lookup ? graph.cardsByKey?.get(lookup) : null;
  return { peerKey, peerTitle: peerCard?.title || r.scopeNote || peerKey };
}

/** M93：弱候选只给短标题，绝不把正文当标题灌出去。 */
function shortLabel(item) {
  const raw = String(item?.title || "").replace(/\s+/g, " ").trim();
  const base = item?.cardKey ? `${item.cardKey}` : String(item?.ref || "");
  if (!raw) return base;
  const clipped = raw.length > 60 ? `${raw.slice(0, 60)}…` : raw;
  return base && !clipped.toUpperCase().startsWith(base.toUpperCase()) ? `${base} ${clipped}` : clipped;
}

function emptyDecoration() {
  return {
    hasNotice: false,
    hasRevision: false,
    hasRevisionCandidate: false,
    hasConflict: false,
    revisions: [],
    candidates: [],
    nonEffect: [],
    candidateNonEffect: [],
    mergedInto: null,
    openOpinions: [],
    noticeText: "",
  };
}

/**
 * M20 / M23 / M24 / M64 / M67 / M90：在 `ledger_read` 读回旧卡或文件时，附加非破坏性的修订注记与静默意见透出。
 * ★ 只有**已证实**关系才写「此处已改」；未证实的一律标「候选待核」，不当作已生效。
 */
export function inspectReadDecorations(info, { cardKey = "", ref = "", sessionId = null, model = null } = {}) {
  try {
    const memBase = memoryBaseOf(info, info.projectRoot);
    const graph = buildMemoryMapGraph(info, { scopes: ["decisions", "goals", "lessons", "ledger", "logs", "extensions"] });
    if (!graph || graph.ok === false || !Array.isArray(graph.docs)) return emptyDecoration();
    const rev = revisionsForTarget(graph, { cardKey, ref });
    const review = lookupRuleNotes(info,{graph,cardKey,ref});
    const { confirmed, candidates } = splitRevs(rev);
    const openOpinions = findOpenOpinionsFor(memBase, { ref, cardKey });

    const revisionLines = [];
    if (review.noticeText) revisionLines.push(`- 核对版本 ${graph.version.slice(0,12)} · 读取 ${graph.readAt}\n${review.noticeText}`);
    for (const r of confirmed.slice(0, 6)) {
      const { peerKey, peerTitle } = peerTitleOf(graph, r);
      const rangeTag = r.rangeKnown === false ? "（精确影响范围不明，请核对原文）" : "";
      revisionLines.push(
        `- ⚠️ **${kindLabelOf(r.kind)}** → \`${peerKey}\`（${peerTitle}）${rangeTag}：${r.scopeNote || r.evidenceSnippet || ""} · 展开：\`ledger_map({op:"expand", ref:${JSON.stringify(r.evidenceRef || r.fromRef || "")}, line:${r.evidenceLine || 1}})\``
      );
      if (r.unchangedNote) revisionLines.push(`  · 未被取消/仍保留：${r.unchangedNote}`);
    }
    for (const r of candidates.slice(0, 4)) {
      const { peerKey, peerTitle } = peerTitleOf(graph, r);
      revisionLines.push(
        `- ❓ **候选待核（${candidateKindLabelOf(r.kind)} · 未证实，不当作已生效）** → \`${peerKey}\`（${peerTitle}）：${r.scopeNote || r.evidenceSnippet || ""} · 核对原文：\`ledger_map({op:"expand", ref:${JSON.stringify(r.evidenceRef || r.fromRef || "")}, line:${r.evidenceLine || 1}})\``
      );
    }
    if (Array.isArray(rev?.nonEffect) && rev.nonEffect.length) {
      for (const r of rev.nonEffect.slice(0, 3)) {
        const peer = r.fromCard || r.fromRef;
        revisionLines.push(`- 📎 关联沿革（不改变原效力 · ${r.kind}）：\`${peer}\` — ${r.scopeNote || r.evidenceSnippet || ""}`);
      }
    }
    if (Array.isArray(rev?.candidateNonEffect) && rev.candidateNonEffect.length) {
      for (const r of rev.candidateNonEffect.slice(0, 3)) {
        const peer = r.fromCard || r.fromRef;
        revisionLines.push(`- 📎 关联沿革（未证实 · 不改变原效力 · ${r.kind}）：\`${peer}\` — ${r.scopeNote || r.evidenceSnippet || ""}`);
      }
    }
    if (rev?.mergedInto) {
      revisionLines.push(
        `- 🔀 已合并条目（M38）：该卡已合并至 \`${rev.mergedInto.canonicalKey}\`（合并号 \`${rev.mergedInto.id}\`），可按现行或历史视角切换查看。`
      );
    }

    const opinionLines = openOpinions.slice(0, 4).map(
      (o) => `- 💬 暂存不同意见（\`${o.id}\` · ${o.createdAt} · 来源 ${o.sourceSurface}）：${String(o.text || "").slice(0, 200)}`
    );
    if (opinionLines.length) {
      opinionLines.push("  （规则 M63/M67：用户未主动询问或点名处理前，请勿主动向用户发问或擅自改写记忆。）");
    }

    // 随 ledger_read 结果一并返回 ⇒ 这一次确实送到了模型；采用情况仍未知（M95 / M108）
    if (!info.ledgerAccessOnly && (revisionLines.length || opinionLines.length)) {
      appendMapAudit(memBase, {
        sessionId,
        kind: "read_check",
        query: cardKey || ref,
        scopes: ["decisions", "logs"],
        versions: {map:graph.version,...Object.fromEntries(review.notes.flatMap(n=>[[n.ref,n.version],...n.evidence.map(r=>[r.ref,r.version])]))},
        coverageComplete: graph.coverage?.complete !== false,
        gapCount: Number.isFinite(graph.coverage?.gapCount) ? graph.coverage.gapCount : 0,
        hits: [
          ...confirmed.map((r) => ({ ref: r.evidenceRef || r.fromRef, kind: r.kind, mode: "read_confirmed_revision" })),
          ...candidates.map((r) => ({ ref: r.evidenceRef || r.fromRef, kind: r.kind, mode: "read_revision_candidate" })),
        ],
        stage: "delivered_visibility_unknown",
        deliveryOk: true,
        continuationOk: null,
        adoption: "unknown",
        constructed: true,
        selected: true,
        model,
        visibility: "unknown",
        note: `读卡附带已证实修订 ${confirmed.length} 条、候选待核 ${candidates.length} 条、暂存意见 ${openOpinions.length} 条（随 ledger_read 结果返回）`,
      });
    }

    return {
      hasNotice: revisionLines.length > 0 || opinionLines.length > 0,
      hasRevision: confirmed.length > 0,
      hasRevisionCandidate: candidates.length > 0,
      hasConflict: confirmed.some((r) => r.kind === "contradicts"),
      revisions: confirmed,
      ruleNotes:review.notes,
      version:graph.version,
      readAt:graph.readAt,
      candidates,
      nonEffect: rev?.nonEffect || [],
      candidateNonEffect: rev?.candidateNonEffect || [],
      mergedInto: rev?.mergedInto || null,
      openOpinions,
      noticeText: [
        ...(revisionLines.length ? ["### 大记忆地图 · 变更与沿革提示（M20 / M90）", ...revisionLines] : []),
        ...(opinionLines.length ? ["### 关联暂存意见（M64 / M67 · 仅参考，用户不问不管）", ...opinionLines] : []),
      ].join("\n"),
    };
  } catch {
    return emptyDecoration();
  }
}

/**
 * M18：新会话开局的大记忆地图紧凑全貌（只给类型分布、主线轮廓、覆盖缺口与入口，不塞正文，不规定工作流）。
 */
export function renderOpeningMapOverview(info) {
  try {
    const ov = buildMapOverview(info, { scopes: ["decisions", "goals", "lessons", "ledger", "journal", "principles", "state", "archive", "stash", "handoff", "extensions", "logs", "capsules"] });
    if (!ov || ov.ok === false) return "";
    const typeLine = (ov.typeDistribution || [])
      .filter((t) => t.files > 0 || !t.complete)
      .map((t) => `${t.scope}:${t.files}${t.complete ? "" : `(缺${t.gaps})`}`)
      .join(" · ");
    const threadLines = (ov.threads || [])
      .slice(0, 6)
      .map((t) => `  - ${t.title}（\`${t.id}\` · ${t.itemCount} 项/${t.relationCount} 关系${t.pending ? ' · 待核' : ''}${t.status === "conflict_unresolved" ? " · ⚠️冲突未决" : ""}）`);
    const lines = [
      "### 大记忆地图 · 全貌入口（M18 · STATE 给停点，地图给来路）",
      `- 覆盖：${ov.coverage?.complete ? "完整" : `存在 ${ov.coverage?.gapCount ?? 0} 处缺口（不能据此断言无记录）`} · 类型：${typeLine || "暂无"}`,
      `- 语义整理进度：${ov.curation?.processed ?? 0}/${ov.curation?.totalManageable ?? 0}（已收录原件均可直查；整理进度见 M48）${ov.counts?.openOpinions ? ` · 项目意见暂存：${ov.counts.openOpinions} 条（用户不问不主动提）` : ""}`,
      ...(ov.originConflict ? [`- ⚠️ 同项目标识多目录提醒（M98a）：${ov.originConflict.prompt}`] : []),
      ...(threadLines.length ? ["- 问题演变主线轮廓：", ...threadLines] : []),
      "- 按需操作：`ledger_map({op:\"query\"|\"expand\"|\"overview\"})`；仅在用户问起意见时查 `ledger_opinions({op:\"list\"})`。",
    ];
    return lines.join("\n");
  } catch {
    return "";
  }
}

/**
 * M19 / M73 / M75：压缩后恢复的紧凑定位注记（上轮停点与最新答复并排标时间差 + 全图入口）。
 */
export function renderPostCompactMapNote(info, { summary = '', priorStopPoint = "", priorStopAt = "", latestUserReply = "", latestReplyAt = "", modelChanged = false } = {}) {
  const lines = ["### 压后现场与大记忆地图入口（M19 / M73 / M75）"];
  if (priorStopPoint || latestUserReply) {
    lines.push(`- 上轮停点${priorStopAt ? `（${priorStopAt}）` : ""}：${priorStopPoint || "见 STATE.md"}`);
    if (latestUserReply) {
      const latest = String(latestUserReply);
      lines.push(`- 最新用户原话${latestReplyAt ? `（${latestReplyAt}）` : ""}：${latest.length>260 ? latest.slice(0,260)+'…（节选，有省略，条件请回查原文）' : latest}`);
      lines.push("  （上轮停点与最新答复并排展示，请先核对时间差，再继续推进。）");
    }
  }
  const text = [summary,priorStopPoint,latestUserReply].filter(Boolean).join('\n');
  if (info && text) {
    const review = lookupRuleNotes(info,{text,automatic:true});
    if (review.noticeText) lines.push(`- 压后旧说法核对 · 版本 ${review.version.slice(0,12)} · 读取 ${review.readAt}\n${review.noticeText}`);
  }
  if (modelChanged) {
    lines.push("- 本步检测到模型/端已更换：此前投递过的材料**可见性未知**，按 M94 先给短入口，需要时再取原文。");
  }
  lines.push("- 全图与连续原讨论翻页：`ledger_map({op:\"overview\"})` / `ledger_map({op:\"expand\", address:\"ev:...\"})`。");
  return lines.join("\n");
}

/**
 * M109：检测**草稿/动作**里是否出现明确沿用已修订旧规则的信号。
 * ★ 不再接受「用户提问」当信号：只有动作意图 + 点名旧卡 + 未提新卡 才算。
 */
export function detectMisuseSignals(graph, text, { requireIntent = true } = {}) {
  const src = String(text || "");
  if (!src.trim()) return [];
  if (requireIntent && (NEGATED_ACTION_RE.test(src) || QUESTION_OR_HISTORY_RE.test(src) || !ACTION_INTENT_RE.test(src))) {
    return [];
  }
  const signals = [];
  const mentionedCards = [...new Set((src.match(/\b[DELG]\d+\b/gi) || []).map((k) => k.toUpperCase()))];
  for (const key of mentionedCards) {
    const rev = revisionsForTarget(graph, { cardKey: key });
    const { confirmed } = splitRevs(rev);
    if (!confirmed.length) continue;
    // 若同时已经提到新卡号，则认为已知晓修订，不触发误用预警
    const newCards = confirmed.map((r) => r.fromCard).filter(Boolean).map((k) => String(k).toUpperCase());
    if (newCards.some((nk) => mentionedCards.includes(nk))) continue;
    const top = confirmed[0];
    signals.push({
      oldCard: key,
      newCard: top.fromCard || top.fromRef,
      kind: top.kind,
      diffSummary: top.scopeNote || top.evidenceSnippet || `${key} 已被后续记录修改`,
      evidenceRef: top.evidenceRef || top.fromRef || "",
      evidenceLine: top.evidenceLine || 1,
      mode: "misuse_supplement_m109",
    });
  }
  return signals;
}

/**
 * M109（读后动手）：模型刚读过一张已被证改的旧卡、随后开始动手（改文件/提交），
 * 且没有读过对应新卡 —— 这是「已经在拟用旧规则」的明确信号。只补差异与出处，不拦动作。
 */
export function detectReadThenActMisuse(graph, { readCards = null, actionText = "" } = {}) {
  const action = String(actionText || "");
  if (!action.trim() || !readCards || typeof readCards.has !== "function" || readCards.size === 0) return [];
  if (NEGATED_ACTION_RE.test(action) || QUESTION_OR_HISTORY_RE.test(action)) return [];
  const signals = [];
  for (const rawKey of readCards) {
    const key = String(rawKey || "").toUpperCase();
    if (!key) continue;
    const rev = revisionsForTarget(graph, { cardKey: key });
    const { confirmed } = splitRevs(rev);
    if (!confirmed.length) continue;
    const newCards = confirmed.map((r) => r.fromCard).filter(Boolean).map((k) => String(k).toUpperCase());
    if (newCards.some((nk) => readCards.has(nk))) continue;
    const top = confirmed[0];
    signals.push({
      oldCard: key,
      newCard: top.fromCard || top.fromRef,
      kind: top.kind,
      diffSummary: top.scopeNote || top.evidenceSnippet || `${key} 已被后续记录修改`,
      evidenceRef: top.evidenceRef || top.fromRef || "",
      evidenceLine: top.evidenceLine || 1,
      mode: "read_old_then_act",
    });
  }
  return signals;
}

/**
 * M15 / M16 / M17 / M20 / M85 / M92 / M93 / M94 / M109 / M110：
 * 按分层次规则**构造**大记忆地图主动送达块。
 * ★ 本函数只写「已构造」审计（deliveryOk 恒为 null）；是否真的送出由宿主调 `finalizeMapDelivery` 追加。
 */
export function buildMapDeliveryPacket(info, { userText = "", focus = null, sessionId = null, afterCompaction = false, draftActionText = "", model = null, readCards = null } = {}) {
  const q = String(userText || "").trim();
  if (!q) return null;

  const memBase = memoryBaseOf(info, info.projectRoot);
  // M15：保持用户明确主焦点 A 为中心，不让中途排查对象 B 淹没 A
  const anchorTask = focus?.task && focus.task !== q ? focus.task : q;

  let graph;
  let res;
  try {
    graph = buildMemoryMapGraph(info, {
      scopes: ["decisions", "goals", "lessons", "ledger", "logs", "archive", "stash", "extensions"],
      query: q,
      automatic: true,
    });
    if (!graph || graph.ok === false || !Array.isArray(graph.docs)) {
      throw new Error(String(graph?.reason || "地图不可用（存储读取失败）"));
    }
    res = queryMemoryMap(info, { graph, query: q, limit: 6 });
    if (!res || res.ok === false) throw new Error(String(res?.reason || "地图查询失败"));
  } catch (e) {
    appendMapAudit(memBase, {
      sessionId,
      kind: "retrieval_delivery",
      query: q,
      stage: "not_retrieved",
      deliveryOk: false,
      continuationOk: null,
      adoption: "unknown",
      model,
      note: `构造失败，未投递：${String(e?.message || e).slice(0, 200)}`,
    });
    return null;
  }

  const isDirectEvolution = DIRECT_EVOLUTION_QUERY_RE.test(q);
  const deliveredMap = focus?.mapDelivered instanceof Map ? focus.mapDelivered : null;
  const lines = [];
  const auditHits = [];
  const excludedReasons = [];
  const deliveredVersions = [];

  // U12/14：旧卡自身没变，不代表别人没有补录新卡或原话。单独追踪关联证据版本；
  // 压后允许短入口，但条件和限定语不能随旧摘要被裁掉。明确旧句才走这里，弱相似词不触发。
  const reviewKeys = new Set();
  const review = lookupRuleNotes(info,{graph,text:[q,draftActionText].filter(Boolean).join('\n')});
  const addRuleNotes = notes => {
    for (const n of notes) {
      if (reviewKeys.has(n.subjectCard)) continue;
      reviewKeys.add(n.subjectCard);
      const marker = `rule:${n.subjectCard}`;
      const token = sha256Hex(JSON.stringify(n));
      if (deliveredMap?.get(marker)===token && !afterCompaction && !isDirectEvolution) continue;
      const note = lookupRuleNotes(info,{graph,cardKey:n.subjectCard});
      const confirmed = n.evidence.some(r=>r.confirmed);
      lines.push(`- ${afterCompaction ? '短入口 · ' : ''}旧说法核对 · 版本 ${graph.version.slice(0,12)} · 读取 ${graph.readAt}\n${note.noticeText}`);
      auditHits.push({ref:n.ref,version:n.version,address:n.address,mode:confirmed?'revised_marker':'revision_candidate',
        linked:n.evidence.slice(0,6).map(r=>({ref:r.ref,version:r.version,address:r.address,confirmed:r.confirmed}))});
      deliveredVersions.push([marker,token]);
    }
  };
  addRuleNotes(review.notes);
  if (readCards && (draftActionText || focus?.action)) {
    for (const key of readCards) addRuleNotes(lookupRuleNotes(info,{graph,cardKey:key}).notes);
  }

  for (const item of res.items || []) {
    if (item.confidence==='exact' || (isDirectEvolution && item.confidence!=='weak')) addRuleNotes(item.ruleNotes || []);
    const incoming = splitRels(item.revisions || []);
    const outgoing = splitRels(item.outgoingRevisions || []);
    const extraCandidates = splitRels(item.revisionCandidates || []).candidates;
    const confirmedRels = [...incoming.confirmed, ...outgoing.confirmed];
    const candidateRels = [...incoming.candidates, ...outgoing.candidates, ...extraCandidates];
    const hasConfirmedEvo = confirmedRels.length > 0;
    const hasAnyEvo = hasConfirmedEvo || candidateRels.length > 0;
    const scoreFloor = isDirectEvolution ? 1.5 : 8;
    if (item.score < scoreFloor && !hasAnyEvo) {
      excludedReasons.push({ ref: item.ref, reason: "low-score" });
      continue;
    }

    // M17 / M94：检查是否仍在可见上下文且版本未变
    const prevVer = deliveredMap?.get(item.ref);
    if (prevVer && prevVer === item.version && !afterCompaction && !isDirectEvolution) {
      excludedReasons.push({ ref: item.ref, reason: "already-visible-unchanged" });
      continue;
    }
    if (prevVer && afterCompaction) {
      // M94：压缩/换模型后无法确认是否仍可见 ⇒ 先给短入口，缺什么再取
      lines.push(`- 🔖 [可见性未知·短入口 M94] \`${item.cardKey || item.ref}\` ${shortLabel(item)}（版本 \`${item.version}\` · \`${item.address}\`）`);
      auditHits.push({ ref: item.ref, mode: "short_pointer_after_compact", version: item.version, address: item.address });
      deliveredVersions.push([item.ref, item.version]);
      continue;
    }

    // M85：用户直接追问演变/现行结论 ⇒ 直接给现行结论、旧说法、变更依据、例外与原文地址
    if (isDirectEvolution && (hasAnyEvo || (item.relatedNonEffect || []).length)) {
      lines.push(`- 📌 **直接演进依据（M85）** \`${item.cardKey || item.ref}\` — ${item.title}（状态：${item.status} · 地址：\`${item.address}\`）`);
      for (const r of confirmedRels) {
        const tag = r.kind === "corrects_error" ? "纠正误记" : r.kind === "contradicts" ? "未决冲突" : "修订变更";
        lines.push(`  · [${tag} · 已证实 · ${r.source}] \`${r.fromCard || r.fromRef}\` → \`${r.toCard || r.toRef}\`：${r.scopeNote || r.evidenceSnippet}（原文：\`${r.evidenceRef || r.fromRef}:${r.evidenceLine || 1}\`）`);
        if (r.unchangedNote) lines.push(`  · [未改/例外] ${r.unchangedNote}`);
      }
      for (const r of candidateRels) {
        lines.push(`  · [候选待核 · 未证实 · ${r.source}] \`${r.fromCard || r.fromRef}\` → \`${r.toCard || r.toRef}\`：${r.scopeNote || r.evidenceSnippet}（核对原文：\`${r.evidenceRef || r.fromRef}:${r.evidenceLine || 1}\`）`);
      }
      for (const r of item.relatedNonEffect || []) {
        lines.push(`  · [关联/沿用 · ${r.kind}] \`${r.fromCard || r.fromRef}\`：${r.scopeNote || r.evidenceSnippet}`);
      }
      auditHits.push({ ref: item.ref, mode: "direct_evolution_full", version: item.version, address: item.address });
      deliveredVersions.push([item.ref, item.version]);
      continue;
    }

    // M93（修订第一二阶段 Q21）：普通低把握候选只给标题、关联理由和一键展开入口，不塞正文
    if (item.confidence === "weak" && !hasConfirmedEvo) {
      lines.push(`- 🧭 [弱候选·M93] ${shortLabel(item)}（理由：${item.why} · 展开：\`ledger_map({op:"expand", address:${JSON.stringify(item.address)}})\`）`);
      auditHits.push({ ref: item.ref, mode: "weak_title_reason_entry", version: item.version, address: item.address });
      deliveredVersions.push([item.ref, item.version]);
      continue;
    }

    // M20 / M90：命中带**已证实**修订的旧卡 ⇒ 紧贴标「此处已改 + 新卡标题」
    if (incoming.confirmed.length) {
      const topRev = incoming.confirmed[0];
      const { peerKey, peerTitle } = peerTitleOf(graph, topRev);
      lines.push(
        `- ⚠️ **${kindLabelOf(topRev.kind)}（M20）** \`${item.cardKey || item.ref}\` ${item.title} → 后续 \`${peerKey}\`（${peerTitle}${topRev.rangeKnown === false ? " · 范围不明" : ""}）· 展开：\`ledger_map({op:"expand", address:${JSON.stringify(item.address)}})\``
      );
      auditHits.push({ ref: item.ref, mode: "revised_marker", version: item.version, address: item.address });
      deliveredVersions.push([item.ref, item.version]);
      continue;
    }

    // 只有未证实候选：不报「已改」，只标候选待核（M23 / M24）
    if (candidateRels.length) {
      const top = candidateRels[0];
      const { peerKey, peerTitle } = peerTitleOf(graph, top);
      lines.push(
        `- ❓ **候选待核（M23/M24 · 未证实，不当作已生效）** \`${item.cardKey || item.ref}\` ${item.title} ↔ \`${peerKey}\`（${peerTitle}）· 核对：\`ledger_map({op:"expand", address:${JSON.stringify(item.address)}})\``
      );
      auditHits.push({ ref: item.ref, mode: "revision_candidate", version: item.version, address: item.address });
      deliveredVersions.push([item.ref, item.version]);
      continue;
    }

    // 常规高相关命中：给精简定位 + 地址
    lines.push(`- 📄 \`${item.cardKey || item.ref}\` ${item.title}（${item.why} · \`${item.address}\`）`);
    auditHits.push({ ref: item.ref, mode: "standard_hit", version: item.version, address: item.address });
    deliveredVersions.push([item.ref, item.version]);
  }

  // M110：L4 用户**明确改口**（即使漏建正式卡也直接作为有出处的纠正证据）
  const itemKeys = new Set((res.items || []).map((it) => String(it.cardKey || "").toUpperCase()).filter(Boolean));
  let oralCount = 0;
  for (const oral of res.oralCorrections || []) {
    if (oralCount >= 2) break;
    const text = String(oral.text || "");
    if (oral.confirmed !== true || !isExplicitOralCorrection(text)) {
      excludedReasons.push({ ref: oral.ref, reason: "oral-not-explicit-correction" });
      continue;
    }
    const cited = (oral.citedCards || []).map((c) => String(c).toUpperCase());
    const mentioned = cited.some((c) => q.toUpperCase().includes(c));
    const related = cited.some((c) => itemKeys.has(c));
    if (!(mentioned || related || isDirectEvolution)) {
      excludedReasons.push({ ref: oral.ref, reason: "oral-not-relevant" });
      continue;
    }
    lines.push(`- 🗣️ **用户原话改口证据（M110 · 按原话范围，不自动改长期决定）** \`${oral.address}\`：${text}`);
    auditHits.push({ ref: oral.ref, mode: "oral_correction_m110", version: oral.version, address: oral.address });
    oralCount++;
  }

  // M109：明确误用信号（草稿动作 / 读过旧卡后动手），绝不拿用户提问当信号
  const misuseWarnings = [
    ...detectMisuseSignals(graph, draftActionText),
    ...detectReadThenActMisuse(graph, { readCards, actionText: focus?.action || draftActionText }),
  ];
  for (const mw of misuseWarnings) {
    lines.push(`- 🚨 **误用预警补充（M109 · 不拦动作）** 检测到可能沿用已改旧规则 \`${mw.oldCard}\`：${mw.diffSummary}（出处：\`${mw.evidenceRef}:${mw.evidenceLine}\`）`);
    auditHits.push({ ref: mw.evidenceRef, mode: mw.mode || "misuse_supplement_m109" });
  }

  const scopes = Object.keys(graph.coverage?.scopes || {});
  const coverageComplete = graph.coverage?.complete !== false;
  const gapCount = Number.isFinite(graph.coverage?.gapCount) ? graph.coverage.gapCount : 0;

  if (!lines.length) {
    appendMapAudit(memBase, {
      sessionId,
      kind: "retrieval_delivery",
      query: q,
      scopes,
      coverageComplete,
      gapCount,
      hits: [],
      excludedReasons,
      stage: (res.items || []).length ? "filtered_out" : "not_retrieved",
      deliveryOk: false,
      continuationOk: null,
      adoption: "unknown",
      model,
      note: "已检索但无可送达内容（未投递）",
    });
    return null;
  }

  // M79：仅当当前覆盖有缺口时，随检索结果附简短缺口提示
  if (!coverageComplete) {
    lines.push(`- ⚠️ 覆盖缺口（M79）：本次有 ${gapCount} 处路径未覆盖，不能据此断言不存在。`);
  }

  const header = `### 大记忆地图 · 相关沿革与入口（主焦点：${anchorTask.slice(0, 80)}）`;
  const text = `${header}\n${lines.join("\n")}`;

  // ★ 只记「已构造」：deliveryOk 恒为 null，等宿主真正送出后再由 finalizeMapDelivery 追加
  const constructed = appendMapAudit(memBase, {
    sessionId,
    kind: "retrieval_delivery",
    query: q,
    scopes,
    coverageComplete,
    gapCount,
    hits: auditHits,
    excludedReasons,
    versions: {map:graph.version,...Object.fromEntries(deliveredVersions)},
    stage: stageOr("retrieved", "adoption_unknown"),
    deliveryOk: null,
    continuationOk: null,
    adoption: "unknown",
    constructed: true,
    selected: false,
    model,
    visibility: "unknown",
    note: "已构造未投递（constructed）；实际投递由 finalizeMapDelivery 追加，送达与接续分开记（M95/M103/M108）",
  });

  return {
    text,
    version:graph.version,
    readAt:graph.readAt,
    auditId: constructed?.record?.id || null,
    constructed: true,
    selected: false,
    query: q,
    scopes,
    coverage: { complete: coverageComplete, gapCount },
    sessionId,
    model,
    deliveredVersions,
    hits: auditHits,
    excludedReasons,
    isDirectEvolution,
    misuseWarnings,
  };
}

/**
 * ★ 实际投递确认（M95 / M103 / M108）：宿主在**真正把文本送出去之后**（或确认没送出去时）调用。
 *   只追加一行 `delivery_confirm`，绝不改写已构造那一行；采用结果仍走 `recordAuditOutcome`。
 */
export function finalizeMapDelivery(info, packet, { delivered = false, reason = "", sessionId = null, model = null } = {}) {
  if (!packet || typeof packet !== "object") return { ok: false, reason: "缺少已构造的送达包" };
  try {
    const memBase = memoryBaseOf(info, info.projectRoot);
    const res = appendMapAudit(memBase, {
      sessionId: sessionId ?? packet.sessionId ?? null,
      kind: "delivery_confirm",
      query: packet.query || "",
      scopes: Array.isArray(packet.scopes) ? packet.scopes : [],
      coverageComplete: packet.coverage?.complete !== false,
      gapCount: Number.isFinite(packet.coverage?.gapCount) ? packet.coverage.gapCount : 0,
      hits: Array.isArray(packet.hits) ? packet.hits : [],
      excludedReasons: Array.isArray(packet.excludedReasons) ? packet.excludedReasons : [],
      versions: {map:packet.version,...Object.fromEntries(packet.deliveredVersions || [])},
      stage: delivered === true ? "delivered_visibility_unknown" : stageOr("delivery_failed", "filtered_out"),
      deliveryOk: delivered === true,
      continuationOk: null,
      adoption: "unknown",
      constructed: true,
      selected: packet.selected === true || delivered === true,
      model: model || packet.model || null,
      visibility: "unknown",
      note: `构造审计 ${packet.auditId || "未知"} · ${delivered === true ? "实际投递" : "未投递"}${reason ? `：${String(reason).slice(0, 200)}` : ""}`,
    });
    if (!res?.ok) return { ok: false, reason: res?.reason || "审计写入失败" };
    return { ok: true, auditId: res.record.id, baseAuditId: packet.auditId || null };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e) };
  }
}

/**
 * 开局全貌 / 压后注记的投递审计（同样只在真正送出后记 delivered）。
 */
export function auditMapOrientation(info, { sessionId = null, model = null, kind = "opening_overview", delivered = false, reason = "" } = {}) {
  try {
    const memBase = memoryBaseOf(info, info.projectRoot);
    const res = appendMapAudit(memBase, {
      sessionId,
      kind: "orientation",
      query: kind,
      stage: delivered === true ? "delivered_visibility_unknown" : stageOr("delivery_failed", "filtered_out"),
      deliveryOk: delivered === true,
      continuationOk: null,
      adoption: "unknown",
      constructed: true,
      selected: true,
      model,
      visibility: "unknown",
      note: `${kind} · ${delivered === true ? "实际投递" : "未投递"}${reason ? `：${String(reason).slice(0, 200)}` : ""}`,
    });
    return res?.ok ? { ok: true, auditId: res.record.id } : { ok: false, reason: res?.reason || "审计写入失败" };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e) };
  }
}
