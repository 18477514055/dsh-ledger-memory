/**
 * memory-map-engine.js —— 大记忆地图核心引擎（纯 Node ESM · 零第三方依赖）
 *
 * 落实《问答报告-大记忆地图-20261223》（M01–M116）核心能力：
 *   - 地图管记忆，不管人的工作流程（D407 / M114）
 *   - 全量覆盖台账各类记忆，每个可读事件具备独立地址（M05–M12）
 *   - 围绕具体问题演变组织主线，同一卡不同句段可进入多条问题线（M22 / M83）
 *   - 严格区分关系来源（结构标记 / 主模型核验 / 用户确认 / 用户原话改口 / 仅共同依据）（M23 / M24 / M110）
 *   - 区分改决定与纠正误记、时间旅行视角、分支分叉、未决冲突并列（M26 / M41–M43 / M80）
 *   - 连续原文前后无缝翻页、重复原话首屏折叠与按时间全展开（M21 / M50 / M72 / M74 / M76）
 *   - 首次接入规模评估、分批断点整理、受管卡固定关系区、防误改守卫、合并与无损撤销（M27–M51）
 *   - 离线只读总图 + 问题沿革页，严禁在地图批注，手改先保全（M52 / M56 / M97）
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ensureDir, isUnderReal, memoryBaseOf, readTextSafe, stampSec, writeFileAtomic } from "./base.js";
import { backupBeforeWrite } from "./backup.js";
import { applyFingerprint3, projectOf, readFingerprint3 } from "./fingerprint.js";
import { parseV5Header } from "./v5-protocol.js";
import { CONTINUITY_SCOPES, getContinuityIndex } from "./continuity-index.js";
import { evidenceInventory } from "./continuity-evidence.js";
import { inspectSegment, queryTerms, rankedSegments } from "./search.js";
import { cardFileAbs, cardModeOf } from "./card-ops.js";
import {
  MAP_DOC_REL,
  MAP_EFFECT_CHANGING_KINDS,
  MAP_HAND_EDITED_DIR,
  MAP_RELATION_KINDS,
  MAP_RELATION_SOURCES,
  MAP_THREADS_DIR,
  checkProjectOriginConflict,
  isProtectedOriginal,
  normRel,
  queryMapAudit,
  readMapStore,
  readOpinions,
  resolveMapPath,
  sha256Hex,
  writeMapStore,
} from "./memory-map-store.js";
import {
  RELATION_BLOCK_END,
  RELATION_BLOCK_START,
  activeLedgerItems,
  buildLineIndex,
  cardKeyInfo,
  currentRuleFor,
  deriveThreads,
  diffRelationsBetweenDates,
  extractDateFromText,
  extractCardRelations,
  extractUserRelations,
  resolveTitle,
  safeThreadFileName,
  stableId,
  summarizeAsOf,
} from "./map-relations.js";

// ★ `RELATION_BLOCK_START` / `RELATION_BLOCK_END` / `extractDateFromText` 与四条提示词正则的
//   **单一出处**是 `map-relations.js`（上面已 import）；本模块原先那份副本已删除。
const OFFLINE_READONLY_BANNER =
  "> ⚠️ **只读离线地图视图（严禁在此直接批注）**：本文件由大记忆地图自动生成，供离线查阅与旧端回溯使用（M52 / M56 / M97）。\n" +
  "> 如发现错误、错连或不同意见，请使用 DSH 看板或「记忆枢纽（Ledger Core）」桌面控制台的 **项目意见暂存** 入口提交。\n";

const USER_LOG_RE = /(?:^|\/)L4-user-messages(?:-\d+)?\.(?:md|jsonl)$/i;

function userLogText(ref, raw) {
  if (!/\.jsonl$/i.test(ref)) return raw;
  // 旧格式每条记录保留一行；禁用整行 JSON 回退，以免把响应/元数据误当原话。
  return raw.split(/\r\n?|\n/).map(line => {
    try {
      const row=JSON.parse(line);
      if (typeof row?.userInput !== 'string' || (row.role && row.role!=='user')) return '';
      return row.userInput.replace(/[\r\n]+/g,' ');
    } catch { return ''; }
  }).join('\n');
}
const ABSOLUTE_TITLE_RE = /永远|始终|一律|全部|必须始终|任何情况都|绝不例外/;
const RESTRICTIVE_BODY_RE = /仅在|仅当|旧版本|离线时|例外|除非|特殊情况|不适用|临时|限于/;

export function makeEventAddress(scope, ref, version = "", startLine = 1, endLine = startLine) {
  const cleanRef = normRel(ref);
  const ver = version ? `@${String(version).slice(0, 12)}` : "";
  const linePart = endLine && endLine !== startLine ? `#L${startLine}-L${endLine}` : `#L${startLine || 1}`;
  return `ev:${scope}:${cleanRef}${ver}${linePart}`;
}

export function parseEventAddress(address) {
  const m = /^ev:([a-z0-9_-]+):([^@#]+?)(?:@([a-f0-9]+))?(?:#L(\d+)(?:-L(\d+))?)?$/i.exec(String(address || "").trim());
  if (!m) return null;
  const startLine = Number(m[4] || 1);
  const endLine = Number(m[5] || startLine);
  return {
    scope: m[1].toLowerCase(),
    ref: normRel(m[2]),
    versionPrefix: m[3] || "",
    startLine,
    endLine: Math.max(startLine, endLine),
  };
}

function cardKeyOfRef(ref) {
  const base = path.posix.basename(normRel(ref));
  const m = /^([A-Za-z]\d+)\.md$/i.exec(base);
  return m ? m[1].toUpperCase() : "";
}

function stripFingerprintAndFrontmatter(raw) {
  return String(raw || "")
    .replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
    .replace(/<!--(?:dsh|ledger)-id:.*?-->/g, "")
    .replace(/^\[(?:dsh|ledger)-fp-link\]:.*$/gm, "")
    .trim();
}

function normalizeSentenceForDedup(s) {
  return String(s || "")
    .replace(/\s+/g, " ")
    .replace(/^[-*>\s]+/, "")
    .trim();
}

function pairKey(a, b) {
  return [String(a || "").toUpperCase(), String(b || "").toUpperCase()].sort().join("<->");
}

function slugThreadId(title) {
  const base = String(title || "thread")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const hash = sha256Hex(title).slice(0, 8);
  return base ? `t-${base}-${hash}` : `t-${hash}`;
}

/**
 * 读取登记的自由格式笔记（M12：仅显式登记的才算台账记忆）。
 */
function reservedTemporaryPath(abs) {
  const reserved = p => /(?:^|[\\/])_temporary-items(?:[\\/]|$)/i.test(p);
  if (reserved(abs)) return true;
  try { return reserved(fs.realpathSync(abs)); }
  catch (e) { return e.code !== 'ENOENT'; }
}

function loadRegisteredNoteDocs(info, memBase, store) {
  const docs = [];
  const gaps = [];
  for (const reg of store.registeredNotes || []) {
    const clean = normRel(reg.relPath);
    if (!clean) continue;
    const baseDir = reg.outsideMemory === true ? info.projectRoot : memBase;
    const abs = path.resolve(baseDir, clean);
    if (!isUnderReal(baseDir, abs).ok || reservedTemporaryPath(abs)) {
      gaps.push(`registered_notes: ${clean}: unsafe-path`);
      continue;
    }
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile()) {
        gaps.push(`registered_notes: ${clean}: link-or-nonfile`);
        continue;
      }
      const text = fs.readFileSync(abs, "utf8");
      const version = sha256Hex(text).slice(0, 16);
      const lines = text.split(/\r\n?|\n/);
      docs.push({
        scope: "registered_notes",
        ref: clean,
        title: reg.title || path.posix.basename(clean),
        text,
        version,
        startOffset: 0,
        endOffset: text.length,
        startLine: 1,
        endLine: lines.length,
        startColumn: 1,
        mtimeMs: st.mtimeMs,
        management: reg.management || "readonly",
        registeredNoteId: reg.id,
      });
    } catch (e) {
      gaps.push(`registered_notes: ${clean}: ${e.code || "read-failed"}`);
    }
  }
  return { docs, gaps };
}

/**
 * 收集所有可读来源，建立大记忆地图运行时图谱（只读、零副作用）。
 * 严格区分关系来源，绝不把相似词当成已证实替代（M23 / M24）。
 */
export function buildMemoryMapGraph(info, opts = {}) {
  const memBase = memoryBaseOf(info, info.projectRoot);
  const storeRes = readMapStore(memBase, info);
  // P0：存储损坏 / 读取失败绝不能当空库继续（否则会用空对象覆盖掉原有内容）
  if (!storeRes.ok) {
    return {
      ok: false,
      corrupt: storeRes.corrupt === true,
      reason: storeRes.reason || "地图存储读取失败",
      projectRoot: info.projectRoot,
      memoryBase: memBase,
      projectId: info.manifest?.projectId || "",
      version: "",
      coverage: { complete: false, scopes: {}, files: 0, segments: 0, gaps: [], gapCount: 0 },
      docs: [],
      docsByRef: new Map(),
      cardsByKey: new Map(),
      relations: [],
      incomingByKey: new Map(),
      outgoingByKey: new Map(),
      oralCorrections: [],
      oralRejected: [],
      threads: [],
      aliases: new Map(),
      store: null,
      opinions: [],
      originConflict: null,
    };
  }
  const store = storeRes.store;
  const opinionsRes = readOpinions(memBase);
  if (!opinionsRes.ok) {
    return {
      ok: false,
      corrupt: opinionsRes.corrupt === true,
      reason: opinionsRes.reason || "意见暂存读取失败",
      projectRoot: info.projectRoot,
      memoryBase: memBase,
      projectId: store.projectId || info.manifest?.projectId || "",
      version: "",
      coverage: { complete: false, scopes: {}, files: 0, segments: 0, gaps: [], gapCount: 0 },
      docs: [],
      docsByRef: new Map(),
      cardsByKey: new Map(),
      relations: [],
      incomingByKey: new Map(),
      outgoingByKey: new Map(),
      oralCorrections: [],
      oralRejected: [],
      threads: [],
      aliases: new Map(),
      store: null,
      opinions: [],
      originConflict: null,
    };
  }
  const originConflict = checkProjectOriginConflict(info.projectRoot, memBase, info);

  const requestedScopes = Array.isArray(opts.scopes) && opts.scopes.length
    ? opts.scopes
    : [...CONTINUITY_SCOPES, ...(opts.includeExternal ? ["docs", "code"] : []), ...(opts.includeSessions ? ["sessions"] : [])];

  const validForInventory = requestedScopes.filter((s) => s !== "registered_notes" && s !== "audit");
  const idx = validForInventory.length
    ? evidenceInventory(info, opts.agent, opts.query || "", validForInventory, opts.onProgress, opts.automatic === true)
    : { docs: [], version: "", coverage: { complete: true, scopes: {}, files: 0, segments: 0, gaps: [], gapCount: 0 } };

  const noteExtra = info.ledgerAccessOnly ? {docs:[], gaps:['registered_notes: cross-project-excluded']} : loadRegisteredNoteDocs(info, memBase, store);
  const allDocs = [...idx.docs, ...noteExtra.docs];
  const coverage = {
    ...idx.coverage,
    scopes: {
      ...idx.coverage.scopes,
      registered_notes: {
        complete: noteExtra.gaps.length === 0,
        files: noteExtra.docs.length,
        segments: noteExtra.docs.length,
        gaps: noteExtra.gaps.length,
      },
    },
    gaps: [...(idx.coverage.gaps || []), ...noteExtra.gaps],
    gapCount: (idx.coverage.gapCount || 0) + noteExtra.gaps.length,
    complete: idx.coverage.complete && noteExtra.gaps.length === 0,
  };

  // 构建卡片目录与 V5 抬头映射
  const cardsByKey = new Map();
  const docsByRef = new Map();
  for (const d of allDocs) {
    const r = normRel(d.ref);
    if (!docsByRef.has(r)) docsByRef.set(r, []);
    docsByRef.get(r).push(d);
    if (["decisions", "goals", "lessons"].includes(d.scope) && !d.startOffset) {
      const keyInfo = cardKeyInfo(r);
      if (keyInfo) {
        const header = parseV5Header(d.text);
        // key 保留文件名原始大小写（写回与指纹必须逐字一致）；lookupKey 仅用于查找
        cardsByKey.set(keyInfo.lookup, {
          key: keyInfo.key,
          lookupKey: keyInfo.lookup,
          scope: d.scope,
          ref: r,
          version: d.version,
          title: header.title || d.title || keyInfo.key,
          status: header.legacy ? "legacy_active" : header.status,
          header,
          doc: d,
          startLine: d.startLine || 1,
          address: makeEventAddress(d.scope, r, d.version, d.startLine || 1, d.endLine || 1),
        });
      }
    }
  }

  // 1. 收集负面关联（unrelated）黑名单：阻止同一证据下再次错连（M55 / M58）
  const unrelatedPairs = new Set();
  for (const rel of store.relations || []) {
    if (rel.active === false) continue;
    if (rel.kind === "unrelated") {
      unrelatedPairs.add(pairKey(rel.fromCard || rel.fromRef, rel.toCard || rel.toRef));
    }
  }

  // 2. 收集所有关系（明确区分来源）
  const relations = [];
  const seenRelKey = new Set();
  const pushRelation = (r) => {
    const pk = pairKey(r.fromCard || r.fromRef, r.toCard || r.toRef);
    if (r.kind !== "unrelated" && unrelatedPairs.has(pk)) return;
    const dedup = `${r.kind}|${(r.fromCard || r.fromRef || "").toUpperCase()}|${(r.toCard || r.toRef || "").toUpperCase()}|${r.fromClaim || ""}|${r.toClaim || ""}|${r.source}|${r.source === 'user_oral_correction' ? r.evidenceLine : r.condition || ''}`;
    if (seenRelKey.has(dedup)) return;
    seenRelKey.add(dedup);
    const kindLabel = ({revises:'修订',corrects_error:'纠正误记',supersedes:'替代',revokes:'撤销',extends:'补充',same_origin:'共同依据',contradicts:'冲突',unrelated:'无关',merged_into:'并入',alias_of:'别名'})[r.kind];
    const sourceLabel = ({structured_tag:'结构标记',model_verified:'模型核对',user_confirmed:'用户确认',user_oral_correction:'用户原话',explicit_text_evidence:'原文线索'})[r.source];
    relations.push({...r,kindLabel:kindLabel || r.kind,sourceLabel:sourceLabel || ''});
  };

  // 2a. 持久化已证实关系（用户确认 / 主模型核验 / 结构标记 / 用户原话改口）
  for (const rel of store.relations || []) {
    if (rel.active === false) continue;
    pushRelation({ ...rel, confirmed: rel.confirmed !== false && MAP_RELATION_SOURCES.includes(rel.source) });
  }

  // 2b–2d. 卡片关系抽取（V5 替代标记 / [claim|corrects] 判断标记 / 明确卡号文字证据）
  // ★ 统一走同源纯规则模块 map-relations.js：原始行号、双日期、否定式、未确认不得判有效。
  const cardList = [...cardsByKey.values()].map((c) => ({
    key: c.key,
    lookupKey: c.lookupKey,
    ref: c.ref,
    scope: c.scope,
    // 索引按 6144 字 / 128 行无损分片。原行证据不能只看首片，也不能额外插换行。
    text: docsByRef.get(c.ref).filter(d => d.scope === c.scope && d.version === c.version).map(d => d.text).join(''),
    version: c.version,
    title: c.title,
    status: c.status,
    header: c.header,
    startLine: c.startLine || 1,
    address: c.address,
  }));
  for (const r of extractCardRelations(cardList)) pushRelation(r);

  // 2e. M110：L4 用户原话中的明确改口
  // ★ 必须有变更信号 + 可定位对象；只读指令 / 提问 / 否定式一律进 oralRejected，绝不当作改口。
  const userDocs = allDocs
    .filter(d => d.scope === 'logs' && !d.startOffset && USER_LOG_RE.test(d.ref))
    .map(d => ({ ref: normRel(d.ref), text: userLogText(d.ref,docsByRef.get(normRel(d.ref)).filter(x => x.scope === 'logs' && x.version === d.version).map(x=>x.text).join('')), version:d.version, startLine:d.startLine || 1 }));
  const oralRes = extractUserRelations(userDocs, cardList);
  const oralCorrections = oralRes.oralCorrections;
  const oralRejected = oralRes.rejected;
  for (const r of oralRes.relations) pushRelation(r);

  // 3. 构建双向索引：每张卡/每个 ref 的入边与出边
  const incomingByKey = new Map();
  const outgoingByKey = new Map();
  const addIdx = (map, k, r) => {
    if (!k) return;
    const u = String(k).toUpperCase();
    if (!map.has(u)) map.set(u, []);
    map.get(u).push(r);
  };
  for (const r of relations) {
    addIdx(outgoingByKey, r.fromCard || r.fromRef, r);
    addIdx(incomingByKey, r.toCard || r.toRef, r);
  }

  // 4. 问题主线（M22 / M82 / M83）：登记主线 + 按「演变主体」聚合的沿革主线
  // ★ 不再做全图连通分量（那会把主线变成一个巨大的组）；主线围绕一个具体问题如何演变。
  const registeredThreads = (store.threads || []).map((t) => ({
    ...t,
    id: t.id || slugThreadId(t.title),
    source: "registered",
  }));
  const threads = deriveThreads(cardList, relations, registeredThreads, { maxItems: opts.maxThreadItems });

  // 5. 别名索引（M71：可靠证据指向同一对象时保留多入口名与出处）
  const aliases = new Map();
  for (const r of relations) {
    if (r.kind === "alias_of") {
      const target = r.toCard || r.toRef || r.toClaim || "";
      const aliasName = r.fromClaim || r.fromCard || r.scopeNote || "";
      if (target && aliasName) {
        if (!aliases.has(aliasName.toLowerCase())) aliases.set(aliasName.toLowerCase(), []);
        aliases.get(aliasName.toLowerCase()).push({ target, sourceRef: r.evidenceRef, note: r.scopeNote });
      }
    }
  }
  for (const t of threads) {
    for (const al of t.aliases || []) {
      const nm = String(al?.name || al || "").trim().toLowerCase();
      if (!nm) continue;
      if (!aliases.has(nm)) aliases.set(nm, []);
      aliases.get(nm).push({ target: t.id, title: t.title, sourceRef: al.sourceRef || "" });
    }
  }

  return {
    ok: true,
    projectRoot: info.projectRoot,
    memoryBase: memBase,
    projectId: store.projectId || info.manifest?.projectId || projectOf(info.projectRoot) || "",
    version: sha256Hex(JSON.stringify([idx.version,store.relations,store.threads,store.merges,noteExtra.docs.map(d=>[d.ref,d.version])])),
    readAt: new Date().toISOString(),
    coverage,
    docs: allDocs,
    docsByRef,
    cardsByKey,
    relations,
    incomingByKey,
    outgoingByKey,
    oralCorrections,
    oralRejected,
    threads,
    aliases,
    store,
    opinions: opinionsRes.opinions || [],
    originConflict,
  };
}

/**
 * M20 / M90：查某张卡或某文件当前有哪些已证实/显式变更注记（用于读卡与全入口提示）。
 */
export function revisionsForTarget(graph, { cardKey = "", ref = "" } = {}) {
  const key = String(cardKey || cardKeyOfRef(ref) || "").toUpperCase();
  const cleanRef = normRel(ref);
  const incoming = [
    ...(key ? graph.incomingByKey.get(key) || [] : []),
    ...(cleanRef ? graph.incomingByKey.get(cleanRef.toUpperCase()) || [] : []),
  ];
  const unique = [...new Map(incoming.map((r) => [r.id, r])).values()];
  // R5：只有已确认（结构标记 / 用户确认 / 主模型核验 / 用户原话改口）的关系才算「已生效」；
  //     明确文字证据一律是候选，未核实前不得判有效。
  const confirmed = unique.filter((r) => r.confirmed === true);
  const unconfirmed = unique.filter((r) => r.confirmed !== true);
  const effectChanging = confirmed.filter((r) => MAP_EFFECT_CHANGING_KINDS.has(r.kind));
  const candidates = unconfirmed.filter((r) => MAP_EFFECT_CHANGING_KINDS.has(r.kind));
  const nonEffect = confirmed.filter((r) => !MAP_EFFECT_CHANGING_KINDS.has(r.kind) && r.kind !== "unrelated");
  // 未证实但也不改变原效力的沿用/补充（如 extends）：必须保持可见，否则「只沿用、不推翻」的关系会整条消失。
  const candidateNonEffect = unconfirmed.filter((r) => !MAP_EFFECT_CHANGING_KINDS.has(r.kind) && r.kind !== "unrelated");
  const conflicts = effectChanging.filter((r) => r.kind === "contradicts");
  const candidateConflicts = candidates.filter((r) => r.kind === "contradicts");
  const merges = (graph.store?.merges || []).filter((m) => !m.undoneAt && (m.mergedKeys || []).map((k) => k.toUpperCase()).includes(key));
  return {
    cardKey: key || null,
    ref: cleanRef || null,
    hasRevision: effectChanging.length > 0,
    hasCandidate: candidates.length > 0,
    hasConflict: conflicts.length > 0,
    effectChanging,
    candidates,
    candidateConflicts,
    nonEffect,
    candidateNonEffect,
    conflicts,
    mergedInto: merges[0] || null,
    candidateNote: "candidates 为未核实的文本证据候选；未确认前不得判为已生效，也不得据此判旧卡失效（M23 / M24）。candidateNonEffect 为未证实且不改变原效力的沿用/补充，仅作关联沿革展示。",
  };
}

// U09–15：独立于搜索排名的反查。只认完整卡号或可唯一落在旧卡上的原句，
// 不用相似度猜改口对象。索引仅随本次只读快照存活，不写回卡片、关系或审计。
const ruleIndexes = new WeakMap();
const keyText = s => String(s || '').normalize('NFKC').replace(/[\s*`「」“”]/g,'').toLowerCase();
const excerpt = (s,n=360) => s.length <= n ? s : `${s.slice(0,n)}…（节选，有省略）`;

function ruleIndex(graph) {
  if (ruleIndexes.has(graph)) return ruleIndexes.get(graph);
  const bySubject = new Map();
  const byPhrase = new Map();
  const auto = new Map(graph.threads.filter(t => t.source==='derived_relations').map(t => [t.subjectCard,t]));
  for (const [key,rows] of graph.incomingByKey) {
    const card = graph.cardsByKey.get(key);
    if (!card || card.scope !== 'decisions') continue;
    const changes = rows.filter(r => MAP_EFFECT_CHANGING_KINDS.has(r.kind));
    if (!changes.length) continue;
    const thread = auto.get(key);
    const current = thread ? thread.current : currentRuleFor(graph.cardsByKey, changes);
    const evidence = changes.map(r => {
      const source = graph.cardsByKey.get(String(r.fromCard || '').toUpperCase());
      const ref = r.evidenceRef || source?.ref || r.fromRef || '';
      const version = graph.docsByRef.get(ref)?.[0]?.version || r.version || '';
      const address = r.address || makeEventAddress(graph.docsByRef.get(ref)?.[0]?.scope || 'decisions',ref,version,r.evidenceLine || 1,r.evidenceEndLine || r.evidenceLine || 1);
      return {fromCard:r.fromCard,kind:r.kind,source:r.source,confirmed:r.confirmed===true,rangeKnown:r.rangeKnown===true,
        ref,version,address,reason:r.reason || r.source,effectiveAt:r.effectiveAt || '',recordedAt:r.recordedAt || '',
        text:r.evidenceContext || r.evidenceSnippet || r.scopeNote || '',condition:r.condition,unchangedNote:r.unchangedNote,
        versionLimited:r.versionLimited === true};
    });
    const note = {subjectCard:key,ref:card.ref,address:card.address,version:card.version,current,
      pending:thread?.pending ?? evidence.some(r=>!r.confirmed || !r.rangeKnown || r.kind==='contradicts'),evidence};
    bySubject.set(key,note);
    const text = graph.docsByRef.get(card.ref).filter(d=>d.scope==='decisions').map(d=>d.text).join('');
    const sentences = [card.header.summary,card.title.replace(/^[DELG]\d+\s*[·:：-]?\s*/i,''),
      ...buildLineIndex(text).filter(x=>!x.skip && !/^\s*#/.test(x.text)).map(x=>x.text)];
    for (const raw of sentences) {
      for (const part of String(raw || '').split(/[。；;！!?？\n]/)) {
        const phrase = keyText(part.replace(/^\s*[-*>\s]*(?:\[(?:claim|corrects):[^\]]+\]\s*)?(?:(?:原结论|结论|规则|旧说法|决定)[:：])?/,''));
        if (phrase.length < 8 || phrase.length > 300 || /\b[delg]\d+\b|^(?:依据|来源|日期|证据|相关文件)[:：]/i.test(phrase)) continue;
        byPhrase.set(phrase,byPhrase.has(phrase) && byPhrase.get(phrase)!==key ? null : key);
      }
    }
  }
  const idx = {bySubject,byPhrase};
  ruleIndexes.set(graph,idx);
  return idx;
}

function formatRuleNote(note) {
  const out = [`${note.subjectCard} · ${note.pending ? '待核（不据候选判旧卡失效）' : '有已确认关系'} · 旧卡地址 ${note.address}`];
  const c = note.current;
  if (c) {
    const extra = c.conditions.filter(s=>s!==c.summary);
    out.push(`新卡 ${c.cardKey} 明文：${excerpt(c.summary)}${extra.length ? ` · 条件与依据：${excerpt(extra.join('；'),520)}` : ''} · 卡载生效日 ${c.effectiveAt || '未知'} · 记录日 ${c.recordedAt || '未知'}${c.rangePending ? ' · 旧卡受影响范围待核' : ''} · ${c.address}`);
  }
  for (const r of note.evidence.slice(0,6)) {
    if (c && r.fromCard===c.cardKey && r.address===c.address && r.text.startsWith(c.summary)) continue;
    const label = r.versionLimited ? '这版原话，版本与范围待核，不自动改变长期规则' : r.confirmed ? '已确认关系' : '候选待核';
    out.push(`${label} · ${r.kind} · ${r.reason} · ${r.fromCard || r.source}：${excerpt(r.text)}${r.condition ? ` · 条件：${r.condition}` : ''}${r.unchangedNote && !r.text.includes(r.unchangedNote) ? ` · 仍保留：${r.unchangedNote}` : ''} · ${r.address}`);
  }
  if (note.evidence.length>6) out.push('其余证据省略，请展开主线核查。');
  return out.join('\n  ');
}

export function lookupRuleNotes(info,{text='',ref='',cardKey='',graph,excludeRefs=[],automatic=false}={}) {
  const snapshot = graph || buildMemoryMapGraph(info,{scopes:['decisions','logs'],automatic});
  const result = {notes:[],noticeText:'',version:snapshot.version,readAt:snapshot.readAt};
  if (!snapshot.ok) return {...result,ok:false,reason:snapshot.reason};
  const {bySubject,byPhrase} = ruleIndex(snapshot);
  const keys = new Set();
  const own = String(cardKey || cardKeyOfRef(ref)).toUpperCase();
  if (own && (!ref || bySubject.get(own)?.ref===normRel(ref) || cardKey)) keys.add(own);
  for (const key of String(text).match(/\b[DELG]\d+\b/ig) || []) keys.add(key.toUpperCase());
  if (text) {
    const low = keyText(text);
    for (const [phrase,key] of byPhrase) if (key && low.includes(phrase)) keys.add(key);
  }
  const excluded = new Set(excludeRefs.map(x=>normRel(x).toLowerCase()));
  for (const key of keys) {
    const note = bySubject.get(key);
    if (!note || excluded.has(note.ref.toLowerCase())) continue;
    const evidence = note.evidence.filter(r=>!excluded.has(r.ref.toLowerCase()));
    if (!evidence.length) continue;
    result.notes.push({...note,evidence,current:note.current && excluded.has(note.current.ref.toLowerCase()) ? null : note.current});
    if (result.notes.length>=4) break;
  }
  result.noticeText = result.notes.map(formatRuleNote).join('\n');
  return result;
}

/**
 * M06 / M21 / M74 / M76 / M78：按事件地址或文件位置一键展开原文，并支持向前/向后连续翻页（保留中途插话）。
 */
export function expandEventContext(info, opts = {}) {
  const memBase = memoryBaseOf(info, info.projectRoot);
  const parsed = opts.address ? parseEventAddress(opts.address) : null;
  const scope = parsed?.scope || opts.scope || "decisions";
  const ref = normRel(parsed?.ref || opts.ref || "");
  if (!ref) return { ok: false, reason: "缺少地址或文件路径（address / ref）。" };

  // M100：宿主临时会话只标原端可查，不额外复制
  if (scope === "sessions") {
    return {
      ok: true,
      scope,
      ref,
      hostLocalOnly: true,
      note: "该证据指向宿主允许临时查看的对话，新地图不额外复制；换端后需在原端查看（M100）。",
    };
  }

  // M12：登记的自由笔记可能落在记忆目录之外；展开必须按登记时的基准目录读取，
  //      否则「读取时识别外置目录、展开却从记忆根读」会直接读不到（复验 §三）。
  const storeRes = readMapStore(memBase, info);
  if (!storeRes.ok) {
    return { ok: false, corrupt: storeRes.corrupt === true, reason: storeRes.reason || "地图存储读取失败" };
  }
  const regNote = (storeRes.store.registeredNotes || []).find((n) => normRel(n.relPath) === ref) || null;
  if (scope === "registered_notes" && !regNote) {
    return { ok: false, reason: `该路径未显式登记为自由笔记，不能按台账记忆展开（M12）：${ref}` };
  }
  const baseDir = regNote
    ? regNote.outsideMemory === true
      ? info.projectRoot
      : memBase
    : ["docs", "code"].includes(scope)
      ? info.projectRoot
      : memBase;
  const abs = path.resolve(baseDir, ref);
  if (!isUnderReal(baseDir, abs).ok) {
    return { ok: false, reason: `拒绝越界路径：${ref}` };
  }
  if (reservedTemporaryPath(abs)) return {ok:false,reason:'临时事项请用 temporary.read 按编号显式回查。'};

  const raw = readTextSafe(abs);
  if (raw === undefined) {
    // M78：原件暂时不可读时，尝试从 store 中返回有时间戳的旧线索并明示缺口，不当作现行
    const clue = (storeRes.store.relations || []).find(
      (r) => normRel(r.evidenceRef) === ref || normRel(r.fromRef) === ref || normRel(r.toRef) === ref
    );
    return {
      ok: false,
      unavailable: true,
      scope,
      ref,
      reason: "原件当前不可读或已缺失；不能作为现行依据（M78）。",
      historicalClue: clue
        ? {
            snippet: clue.evidenceSnippet || clue.scopeNote,
            recordedAt: clue.recordedAt || clue.effectiveAt || "未知时间",
            warning: "仅为历史记录线索，原件不可核验，切勿当作现行结论。",
          }
        : null,
    };
  }

  const currentVersion = sha256Hex(raw);
  const expectedVer = parsed?.versionPrefix || opts.version || "";
  const versionChanged = Boolean(expectedVer && !currentVersion.startsWith(expectedVer));

  const lines = raw.split(/\r\n?|\n/);
  const totalLines = lines.length;
  const hasExplicitRange = Boolean(parsed && parsed.endLine > parsed.startLine && opts.beforeLines === undefined && opts.afterLines === undefined);
  const centerLine = Math.max(1, Math.min(totalLines, Number(opts.line || parsed?.startLine || 1)));
  const before = Math.max(0, Math.min(200, Number(opts.beforeLines ?? 25)));
  const after = Math.max(0, Math.min(200, Number(opts.afterLines ?? 35)));
  const startLine = Math.max(1, opts.startLine ? Number(opts.startLine) : hasExplicitRange ? parsed.startLine : centerLine - before);
  const endLine = Math.min(totalLines, opts.endLine ? Number(opts.endLine) : hasExplicitRange ? parsed.endLine : Math.max(parsed?.endLine || centerLine, centerLine + after));

  const sliceLines = lines.slice(startLine - 1, endLine);
  const numbered = sliceLines.map((ln, idx) => `${startLine + idx}: ${ln}`).join("\n");

  const pageSpan = Math.max(20, endLine - startLine + 1);
  const prevPage =
    startLine > 1
      ? {
          scope,
          ref,
          version: currentVersion,
          startLine: Math.max(1, startLine - pageSpan),
          endLine: startLine - 1,
          address: makeEventAddress(scope, ref, currentVersion, Math.max(1, startLine - pageSpan), startLine - 1),
        }
      : null;
  const nextPage =
    endLine < totalLines
      ? {
          scope,
          ref,
          version: currentVersion,
          startLine: endLine + 1,
          endLine: Math.min(totalLines, endLine + pageSpan),
          address: makeEventAddress(scope, ref, currentVersion, endLine + 1, Math.min(totalLines, endLine + pageSpan)),
        }
      : null;

  const review = lookupRuleNotes(info,{ref,text:scope==='decisions' && cardKeyOfRef(ref) ? '' : sliceLines.join('\n'),graph:opts.graph});
  return {
    ok: true,
    scope,
    ref,
    version: currentVersion,
    ruleNotes:review.notes,noticeText:review.noticeText,mapVersion:review.version,readAt:review.readAt,
    versionChanged,
    ...(versionChanged ? { versionWarning: `原件版本已变化（期望 ${expectedVer}，当前 ${currentVersion}），请核对最新原文。` } : {}),
    address: makeEventAddress(scope, ref, currentVersion, startLine, endLine),
    startLine,
    endLine,
    totalLines,
    text: numbered,
    rawText: sliceLines.join("\n"),
    prevPage,
    nextPage,
    preservedInterleavedContext: true,
  };
}

/**
 * M50 / M72：统计一段原话或关键词在全库中的全部出现，区分原件、独立验证与转存副本。
 * 首屏给代表原文 + 次数 + 时间范围；expand=true 时按时间列出全部并标注角色。
 */
export function collectEvidenceOccurrences(graph, needle, { expand = false } = {}) {
  if (graph?.ok === false) return graph;
  const q = normalizeSentenceForDedup(needle).toLowerCase();
  if (!q || q.length < 2) return { ok: false, reason: "检索短语过短（至少 2 字符）。" };
  const rows = [];
  for (const d of graph.docs) {
    const lines = (d.scope === 'logs' && USER_LOG_RE.test(d.ref) ? userLogText(d.ref,d.text) : d.text).split(/\r\n?|\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.toLowerCase().includes(q)) continue;
      const ln = (d.startLine || 1) + i;
      const role =
        d.scope === "logs" && USER_LOG_RE.test(d.ref)
          ? "primary_original"
          : d.scope === "capsules" || d.scope === "stash"
            ? "mirror_copy"
            : d.scope === "archive"
              ? "archived_copy"
              : d.scope === "code" || /test|验收|实测/i.test(d.ref + " " + line)
                ? "independent_evidence"
                : "primary_record";
      rows.push({
        scope: d.scope,
        ref: normRel(d.ref),
        line: ln,
        at: extractDateFromText(line, "") || new Date(d.mtimeMs || 0).toISOString().slice(0, 10),
        role,
        address: makeEventAddress(d.scope, d.ref, d.version, ln, ln),
        text: line.trim().slice(0, 260),
      });
    }
  }
  rows.sort((a, b) => (a.at || "").localeCompare(b.at || "") || a.ref.localeCompare(b.ref) || a.line - b.line);
  const independentCount = rows.filter((r) => r.role === "independent_evidence" || r.role === "primary_original" || r.role === "primary_record").length;
  const copyCount = rows.filter((r) => r.role === "mirror_copy" || r.role === "archived_copy").length;
  return {
    ok: true,
    query: needle,
    ...lookupRuleNotes(null,{graph,text:needle}),
    totalOccurrences: rows.length,
    independentCount,
    copyCount,
    timeRange: rows.length ? { from: rows[0].at, to: rows[rows.length - 1].at } : null,
    representative: rows[0] || null,
    occurrences: expand ? rows : rows.slice(0, 5),
    collapsed: !expand && rows.length > 5,
  };
}

/**
 * M08 / M10 / M38 / M41 / M42 / M43 / M71 / M77 / M80：统一多维地图查询。
 */
export function queryMemoryMap(info, opts = {}) {
  // 范围限制搜索结果；查旧报告也要能核对决策与原话，且两者来自同一轮快照。
  const scopes = opts.scopes?.length ? [...new Set([...opts.scopes,'decisions','logs'])] : opts.scopes;
  const graph = opts.graph || buildMemoryMapGraph(info, {...opts,scopes});
  if (graph?.ok === false) return graph;
  const query = String(opts.query || "").trim();
  const scopeFilter = Array.isArray(opts.scopes) && opts.scopes.length ? new Set(opts.scopes) : null;
  const statusFilter = typeof opts.status === "string" && opts.status.trim() ? opts.status.trim().toLowerCase() : "";
  const asOf = typeof opts.asOf === "string" && /^\d{4}-\d{2}-\d{2}/.test(opts.asOf.trim()) ? opts.asOf.trim().slice(0, 10) : "";
  const purpose = opts.purpose === "history" ? "history" : "current"; // M38
  const excludeSet = new Set((opts.excludeRefs || []).map((x) => normRel(x).toLowerCase())); // M77 仅本次排除
  const limit = Math.max(1, Math.min(30, Number(opts.limit) || 10));
  const exactThread = opts.threadId ? graph.threads.find(t=>t.id===opts.threadId) : null;
  if (opts.threadId && !exactThread) return {ok:false,reason:`未找到问题主线：${opts.threadId}`,version:graph.version,readAt:graph.readAt};
  const threadRefs = exactThread && new Set((exactThread.items || []).map(it=>it.ref || graph.cardsByKey.get(String(it.cardKey).toUpperCase())?.ref));

  // M71：通过已登记别名与常见简称扩展查询词
  const aliasHits = [];
  let expandedQuery = query;
  if (query) {
    if (/外审/.test(query)) expandedQuery += " 外部审查 审查链";
    const qLow = query.toLowerCase();
    for (const [aliasName, targets] of graph.aliases.entries()) {
      if (qLow.includes(aliasName) || aliasName.includes(qLow)) {
        for (const t of targets) {
          aliasHits.push({ alias: aliasName, ...t });
          expandedQuery += ` ${t.target} ${t.title || ""}`;
        }
      }
    }
  }

  // M38：如果精确查询一个已被合并的旧卡号，按查看目的区分首展示项
  const exactCardMatch = /^([DELG]\d+)$/i.exec(query);
  let mergeResolution = null;
  if (exactCardMatch) {
    const k = exactCardMatch[1].toUpperCase();
    const m = (graph.store?.merges || []).find((x) => !x.undoneAt && (x.mergedKeys || []).map((z) => z.toUpperCase()).includes(k));
    if (m) {
      mergeResolution = {
        queriedKey: k,
        purpose,
        canonicalKey: m.canonicalKey,
        primaryView: purpose === "history" ? "original_pre_merge" : "canonical_merged",
        switchHint:
          purpose === "history"
            ? `当前为历史视图（先看 ${k} 当时原文）；可切至现行合并条目 ${m.canonicalKey}。`
            : `当前为现行地图视图（先看合并条目 ${m.canonicalKey}）；可切回原卡 ${k} 原文。`,
        mergeRecord: m,
      };
    }
  }

  // 过滤文档集合（应用范围、临时排除）
  const pool = graph.docs.filter((d) => {
    if (threadRefs && !threadRefs.has(normRel(d.ref))) return false;
    if (scopeFilter && !scopeFilter.has(d.scope)) return false;
    if (excludeSet.has(normRel(d.ref).toLowerCase())) return false;
    return true;
  });

  // 检索与打分
  const ranked = expandedQuery ? rankedSegments(pool, expandedQuery) : pool.map((doc) => ({ doc, score: 1, own: inspectSegment(doc).own, hits: [], refs: [] }));
  const byRef = new Map();
  for (const r of ranked) {
    const ref = normRel(r.doc.ref);
    if (byRef.has(ref) && byRef.get(ref).score >= r.score) continue;
    const keyInfo = ['decisions','lessons','goals'].includes(r.doc.scope) ? cardKeyInfo(ref) : null;
    const key = keyInfo?.lookup || "";
    const card = key ? graph.cardsByKey.get(key) : null;
    const rev = revisionsForTarget(graph, { cardKey: key, ref });
    const cardStatus = card ? card.status : r.doc.scope === "archive" ? "historical" : "source";
    if (statusFilter && !String(cardStatus).toLowerCase().includes(statusFilter)) continue;

    // M41 / M80：时间点视角（asOf）——已确认关系才进 applicableAtDate；
    // 生效日不明的进 unknownEffectiveAt，未确认的文本证据只进 candidates（绝不拿补记日顶替生效日）。
    const asOfSummary = asOf ? summarizeAsOf([...rev.effectChanging, ...rev.candidates], asOf) : null;

    // M42：检测是否存在按条件分叉（例如桌面端/移动端）
    const branchRels = rev.nonEffect.filter((x) => x.condition) .concat(rev.effectChanging.filter((x) => x.condition));
    const divergence =
      branchRels.length >= 2
        ? {
            commonRule: card?.title || r.doc.title || ref,
            branchPoint: "不同端/适用条件下存在分叉（M42）",
            branches: branchRels.map((b) => ({
              condition: b.condition,
              fromCard: b.fromCard,
              fromRef: b.fromRef,
              scopeNote: b.scopeNote,
            })),
          }
        : null;

    // M48：明确区分“已收录可查原件”与“主模型已整理语义”
    const curated = key ? (graph.store?.curation?.processedKeys || []).some((k) => String(k).toUpperCase() === key) : false;
    const isProtected = isProtectedOriginal(ref, r.doc.scope, graph.store);

    // M64 / M67：关联该对象的未处理不同意见（静默附带，不主动发问）
    const openOpinions = graph.opinions.filter(
      (o) =>
        o.status === "open" &&
        ((key && o.targetCard && o.targetCard.toUpperCase() === key) ||
          (o.targetRef && normRel(o.targetRef) === ref))
    );

    const confidence = r.directId ? "exact" : (r.score >= 18 || (r.hits.length >= 4 && r.score >= 10)) ? "related" : "weak";
    const outgoingRels = key ? (graph.outgoingByKey.get(key) || []) : [];
    const titleInfo = resolveTitle({
      cardTitle: card?.title || "",
      docTitle: r.doc.title || "",
      ref,
      docText: r.doc.text || "",
    });

    byRef.set(ref, {
      scope: r.doc.scope,
      ref,
      cardKey: card?.key || keyInfo?.key || null,
      lookupKey: key || null,
      title: titleInfo.title,
      titleSource: titleInfo.titleSource,
      status: cardStatus,
      confidence,
      score: Math.round(r.score * 100) / 100,
      why: r.directId ? "精确编号/路径命中" : r.hits.length ? `命中词：${r.hits.slice(0, 4).join("、")}` : "范围收录",
      version: r.doc.version,
      address: makeEventAddress(r.doc.scope, ref, r.doc.version, r.doc.startLine || 1, r.doc.endLine || 1),
      indexed: true,
      curated,
      isProtected,
      hasRevision: rev.hasRevision,
      hasConflict: rev.hasConflict,
      revisions: rev.effectChanging.slice(0, 8),
      outgoingRevisions: outgoingRels.filter((x) => MAP_EFFECT_CHANGING_KINDS.has(x.kind) && x.confirmed === true).slice(0, 8),
      hasCandidate: rev.hasCandidate,
      revisionCandidates: rev.candidates.slice(0, 8),
      candidateNote: rev.hasCandidate ? rev.candidateNote : undefined,
      relatedNonEffect: rev.nonEffect.slice(0, 6),
      mergedInto: rev.mergedInto,
      divergence,
      asOfSummary,
      openOpinionsCount: openOpinions.length,
      openOpinions: openOpinions.map((o) => ({ id: o.id, text: o.text, createdAt: o.createdAt, sourceSurface: o.sourceSurface })),
      // M93：弱候选不灌整段原文，仅提供标题、关联理由与一键展开入口
      excerpt: confidence === "weak" ? null : String(r.doc.text || "").slice(0, 220),
    });
  }

  const items = [...byRef.values()]
    .sort((a, b) => b.score - a.score || a.ref.localeCompare(b.ref))
    .slice(0, limit);

  const review = lookupRuleNotes(info,{graph,text:query,cardKey:exactThread?.subjectCard,excludeRefs:opts.excludeRefs});
  const subjects = new Set(review.notes.map(n=>n.subjectCard));
  for (const item of items) {
    if (item.confidence==='weak' && !subjects.has(item.lookupKey)) continue;
    const matched = graph.docsByRef.get(item.ref)?.find(d=>d.scope===item.scope && makeEventAddress(d.scope,d.ref,d.version,d.startLine,d.endLine)===item.address);
    const local = lookupRuleNotes(info,{graph,ref:item.ref,cardKey:item.lookupKey,
      text:item.cardKey || item.scope==='logs' ? '' : matched?.text,excludeRefs:opts.excludeRefs});
    if (!local.notes.length) continue;
    item.noticeText = local.noticeText;
    item.ruleNotes = local.notes;
    if (item.confidence==='exact') for (const n of local.notes) subjects.add(n.subjectCard);
  }
  // 不按单个词、卡号前缀或“问沿革”本身推送无关原话。
  const matchingOral = graph.oralCorrections.filter(o=>!excludeSet.has(o.ref.toLowerCase()) && o.citedCards.some(k=>subjects.has(k)));

  // 匹配的问题主线（threadId 精确命中时返回完整主线，不再截断）
  const terms = queryTerms(expandedQuery).all;
  const matchedThreads = exactThread
    ? [exactThread]
    : graph.threads
        .filter((t) => {
          if (!query) return true;
          const low = `${t.title} ${(t.items || []).map((i) => `${i.cardKey || ""} ${i.title || ""}`).join(" ")}`.toLowerCase();
          return subjects.has(t.subjectCard) || terms.some(w=>/^[delg]\d+$/i.test(w) ? (t.items || []).some(i=>i.cardKey?.toLowerCase()===w) : low.includes(w));
        })
        .slice(0, opts.threadLimit ? Math.max(1, Number(opts.threadLimit)) : 12);

  return {
    ok: true,
    query,
    ...review,
    expandedQuery: expandedQuery !== query ? expandedQuery : undefined,
    asOf: asOf || null,
    purpose,
    excludedCount: excludeSet.size,
    aliasHits,
    mergeResolution,
    coverage: {
      complete: graph.coverage.complete,
      files: graph.coverage.files,
      segments: graph.coverage.segments,
      gapCount: graph.coverage.gapCount,
      gaps: graph.coverage.gaps.slice(0, 20),
    },
    curationProgress: {
      status: graph.store?.curation?.status || "not_started",
      processed: (graph.store?.curation?.processedKeys || []).length,
      totalManageable: graph.store?.curation?.totalManageable || 0,
      note: "已收录可查原件与主模型已核语义是两种不同进度（M48）。",
    },
    originConflict: graph.originConflict?.conflict ? graph.originConflict : null,
    items,
    oralCorrections: matchingOral.slice(0, 8),
    oralRejectedCount: (graph.oralRejected || []).length,
    threadId: opts.threadId || null,
    threads: matchedThreads,
  };
}

/**
 * M54：对比一条主线或全图在两个历史时点（fromDate → toDate）之间的变化（新增、撤销、修订、纠错）。
 */
export function diffMapBetweenDates(graph, fromDate, toDate, { threadId = "" } = {}) {
  if (graph?.ok === false) return graph;
  const cards = [...graph.cardsByKey.values()].map((c) => ({
    key: c.key,
    lookupKey: c.lookupKey,
    ref: c.ref,
    title: c.title,
    header: c.header,
    address: c.address,
  }));
  return diffRelationsBetweenDates(cards, graph.relations, fromDate, toDate, {
    threadId,
    threads: graph.threads,
  });
}

/**
 * M53：生成大记忆地图总览（首页聚焦「正在做什么 + 最近变化」+ 全部记忆类型分布与缺口 + 问题主线）。
 */
export function buildMapOverview(info, opts = {}) {
  const graph = opts.graph || buildMemoryMapGraph(info, opts);
  if (graph?.ok === false) return graph;
  const memBase = graph.memoryBase;
  const auditSummary = queryMapAudit(memBase, { limit: 15 });

  // 正在做什么：只算「仍在进行」的事项；已结束与非法状态单列，绝不冒充当前工作（复验 §三）
  const activeWork = [];
  for (const c of graph.cardsByKey.values()) {
    if (["in_progress", "blocked"].includes(c.status)) {
      activeWork.push({ cardKey: c.key, ref: c.ref, title: c.title, status: c.status, updated: c.header?.updated || "", address: c.address });
    }
  }
  const endedWork = [];
  const workIssues = [];
  const activeLedgerDoc = graph.docs.find((d) => d.scope === "ledger" && !d.startOffset);
  if (activeLedgerDoc) {
    const parsed = activeLedgerItems(activeLedgerDoc.text, activeLedgerDoc.ref, activeLedgerDoc.startLine || 1);
    for (const it of parsed.open) {
      activeWork.unshift({
        workId: it.workId,
        title: it.title,
        ref: it.ref,
        line: it.line,
        status: it.status,
        progress: it.progress,
        gap: it.gap,
        next: it.next,
        evidence: it.evidence,
      });
    }
    for (const it of parsed.ended) endedWork.push({ ...it, note: "已结束事项不计入「正在做什么」。" });
    for (const it of parsed.issues) workIssues.push(it);
  }

  // 最近变化：按修改时间排序的近期卡片/关系/意见
  const recentChanges = [...graph.cardsByKey.values()]
    .sort((a, b) => (b.doc.mtimeMs || 0) - (a.doc.mtimeMs || 0))
    .slice(0, 12)
    .map((c) => ({
      cardKey: c.key,
      ref: c.ref,
      title: c.title,
      status: c.status,
      updated: c.header?.updated || new Date(c.doc.mtimeMs || 0).toISOString().slice(0, 10),
      hasRevision: revisionsForTarget(graph, { cardKey: c.key }).hasRevision,
      hasCandidate: revisionsForTarget(graph, { cardKey: c.key }).hasCandidate,
      address: c.address,
    }));

  const typeDistribution = Object.entries(graph.coverage.scopes || {}).map(([scope, st]) => ({
    scope,
    files: st.files || 0,
    segments: st.segments || 0,
    complete: st.complete !== false,
    gaps: st.gaps || 0,
  }));

  const openOpinions = graph.opinions.filter((o) => o.status === "open");

  return {
    ok: true,
    projectId: graph.projectId,
    projectRoot: graph.projectRoot,
    version: graph.version,
    readAt: graph.readAt,
    memoryRoot: info.memoryRoot || "",
    originConflict: graph.originConflict?.conflict ? graph.originConflict : null,
    activeWork: activeWork.slice(0, 15),
    endedWork: endedWork.slice(0, 15),
    workIssues: workIssues.slice(0, 15),
    recentChanges,
    typeDistribution,
    coverage: {
      complete: graph.coverage.complete,
      files: graph.coverage.files,
      segments: graph.coverage.segments,
      gapCount: graph.coverage.gapCount,
      gaps: graph.coverage.gaps.slice(0, 30),
    },
    counts: {
      cards: graph.cardsByKey.size,
      threads: graph.threads.length,
      relations: graph.relations.length,
      confirmedRelations: graph.relations.filter((r) => r.confirmed).length,
      oralCorrections: graph.oralCorrections.length,
      registeredNotes: (graph.store?.registeredNotes || []).length,
      openOpinions: openOpinions.length,
      totalOpinions: graph.opinions.length,
      auditRecords: auditSummary.total,
    },
    curation: {
      status: graph.store?.curation?.status || "not_started",
      processed: (graph.store?.curation?.processedKeys || []).length,
      totalManageable: graph.store?.curation?.totalManageable || 0,
      flaggedQuestions: (graph.store?.curation?.flaggedQuestions || []).length,
      staleAfterExternalEdit: (graph.store?.curation?.staleAfterExternalEdit || []).length,
    },
    // 主线不再截断（离线页与总览必须能对得上）；需要细节时传 includeThreadDetails
    threads: graph.threads.map((t) => ({
      id: t.id,
      title: t.title,
      source: t.source,
      status: t.status || "active",
      subjectCard: t.subjectCard || null,
      current: t.current || null,
      pending: t.pending === true,
      coreRelationCount: (t.coreRelations || []).length,
      partial: t.partial === true,
      omittedCount: t.omittedCount || 0,
      itemCount: (t.items || []).length,
      relationCount: (t.relations || []).length,
      aliases: t.aliases || [],
      ...(opts.includeThreadDetails === true ? { items: t.items || [], coreRelations:t.coreRelations || [], relations: t.relations || [] } : {}),
    })),
    openOpinionsSummary: openOpinions.slice(0, 10).map((o) => ({
      id: o.id,
      targetCard: o.targetCard,
      targetRef: o.targetRef,
      text: o.text.slice(0, 140),
      createdAt: o.createdAt,
      sourceSurface: o.sourceSurface,
    })),
    auditPartition: {
      total: auditSummary.total,
      recent: auditSummary.records.slice(0, 5),
      note: "运行与审计独立分区，可查但不再次触发审计（M11 / M104）。",
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 关系登记、自由笔记登记、规范化整理、受管卡固定关系区、合并与撤销（M12 / M25–M51 / M81–M86）
// ═══════════════════════════════════════════════════════════════════════════

export function registerRelationOrThread(info, input = {}) {
  const memBase = memoryBaseOf(info, info.projectRoot);
  const read = readMapStore(memBase, info);
  if (!read.ok) return read;
  const store = read.store;
  const now = stampSec(new Date());
  const added = { relations: [], threads: [] };

  if (input.relation && typeof input.relation === "object") {
    const r = input.relation;
    if (!MAP_RELATION_KINDS.includes(r.kind)) {
      return { ok: false, reason: `不支持的关系类型：${r.kind}（允许：${MAP_RELATION_KINDS.join(", ")}）` };
    }
    if (r.source && !MAP_RELATION_SOURCES.includes(r.source)) return {ok:false,reason:'关系来源未核实，不能登记为已确认关系。'};
    const source = r.source || 'model_verified';
    const entry = {
      id: r.id || `rel_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
      // ★ 键一律保留**原始大小写**（写回与指纹逐字一致）；归一化键单列，查找才用它
      fromCard: r.fromCard ? String(r.fromCard).trim() : null,
      fromLookupKey: r.fromCard ? String(r.fromCard).trim().toUpperCase() : null,
      fromRef: r.fromRef ? normRel(r.fromRef) : null,
      fromClaim: r.fromClaim ? String(r.fromClaim).trim() : null,
      toCard: r.toCard ? String(r.toCard).trim() : null,
      toLookupKey: r.toCard ? String(r.toCard).trim().toUpperCase() : null,
      toRef: r.toRef ? normRel(r.toRef) : null,
      toClaim: r.toClaim ? String(r.toClaim).trim() : null,
      kind: r.kind,
      source,
      confirmed: r.confirmed !== false,
      condition: r.condition ? String(r.condition).trim() : null,
      rangeKnown: r.rangeKnown !== false,
      scopeNote: String(r.scopeNote || "").trim().slice(0, 400),
      unchangedNote: String(r.unchangedNote || "").trim().slice(0, 300),
      // ★ 生效日必须由登记方写明；没写就标未知，绝不拿登记时间顶替（M80）
      effectiveAt: r.effectiveAt ? String(r.effectiveAt).slice(0, 10) : "",
      effectiveAtKnown: Boolean(r.effectiveAt),
      effectiveAtSource: r.effectiveAt ? "registered" : "unknown",
      recordedAt: now,
      evidenceRef: r.evidenceRef ? normRel(r.evidenceRef) : null,
      evidenceLine: Number.isFinite(Number(r.evidenceLine)) ? Number(r.evidenceLine) : null,
      evidenceSnippet: String(r.evidenceSnippet || "").trim().slice(0, 400),
      active: true,
    };
    // 去重替换同 id
    store.relations = (store.relations || []).filter((x) => x.id !== entry.id);
    store.relations.push(entry);
    added.relations.push(entry);
  }

  if (input.thread && typeof input.thread === "object") {
    const t = input.thread;
    const title = String(t.title || "").trim();
    if (!title) return { ok: false, reason: "问题主线标题不能为空。" };
    const id = t.id || slugThreadId(title);
    const existingIdx = (store.threads || []).findIndex((x) => x.id === id);
    const prev = existingIdx >= 0 ? store.threads[existingIdx] : null;
    const mergedItems = [...(prev?.items || [])];
    for (const it of Array.isArray(t.items) ? t.items : []) {
      const normIt = {
        cardKey: it.cardKey ? String(it.cardKey).trim() : null,
        lookupKey: it.cardKey ? String(it.cardKey).trim().toUpperCase() : null,
        ref: it.ref ? normRel(it.ref) : null,
        scope: it.scope || "decisions",
        startLine: Number(it.startLine || 1),
        endLine: Number(it.endLine || it.startLine || 1),
        role: it.role || "evidence",
        segmentText: String(it.segmentText || "").slice(0, 260),
        at: it.at || '',
        effectiveAt: /^\d{4}-\d\d-\d\d$/.test(it.effectiveAt || '') ? it.effectiveAt : '',
        recordedAt: now,
      };
      const dup = mergedItems.some(
        (x) => x.ref === normIt.ref && x.startLine === normIt.startLine && x.endLine === normIt.endLine
      );
      if (!dup) mergedItems.push(normIt);
    }
    const mergedAliases = [...(prev?.aliases || [])];
    for (const al of Array.isArray(t.aliases) ? t.aliases : []) {
      const obj = typeof al === "string" ? { name: al.trim(), sourceRef: "", at: now } : { name: String(al?.name || "").trim(), sourceRef: normRel(al?.sourceRef || ""), at: now };
      if (obj.name && !mergedAliases.some((x) => String(x.name || "").toLowerCase() === obj.name.toLowerCase())) {
        mergedAliases.push(obj);
      }
    }
    const nextThread = {
      id,
      title,
      summary: typeof t.summary === "string" ? t.summary.trim().slice(0, 600) : prev?.summary || "",
      status: t.status || prev?.status || "active",
      aliases: mergedAliases,
      items: mergedItems,
      createdAt: prev?.createdAt || now,
      updatedAt: now,
    };
    if (existingIdx >= 0) store.threads[existingIdx] = nextThread;
    else store.threads.push(nextThread);
    added.threads.push(nextThread);
  }

  const w = writeMapStore(memBase, store, info);
  if (!w.ok) return w;
  return { ok: true, added, totalRelations: store.relations.length, totalThreads: store.threads.length };
}

/**
 * M12 / M30：显式登记自由格式笔记，并声明其管理方式（readonly / managed / extract）。
 */
export function registerFreeNote(info, { relPath, title = "", management = "readonly", outsideMemory = false, note = "" } = {}) {
  const clean = normRel(relPath);
  if (!clean) return { ok: false, reason: "缺少 relPath。" };
  if (!["readonly", "managed", "extract"].includes(management)) {
    return { ok: false, reason: "management 必须是 readonly、managed 或 extract。" };
  }
  const memBase = memoryBaseOf(info, info.projectRoot);
  const baseDir = outsideMemory ? info.projectRoot : memBase;
  const abs = path.resolve(baseDir, clean);
  if (!isUnderReal(baseDir, abs).ok || !fs.existsSync(abs)) {
    return { ok: false, reason: `文件不存在或越界：${clean}` };
  }
  if (reservedTemporaryPath(abs)) return {ok:false,reason:'临时事项不可登记为自由笔记。'};
  const read = readMapStore(memBase, info);
  if (!read.ok) return read;
  const store = read.store;
  const now = stampSec(new Date());
  const rec = {
    id: `note_${sha256Hex(`${outsideMemory ? "p:" : "m:"}${clean}`).slice(0, 10)}`,
    relPath: clean,
    title: title || path.posix.basename(clean),
    management,
    outsideMemory: Boolean(outsideMemory),
    note: String(note || "").slice(0, 300),
    registeredAt: now,
  };
  store.registeredNotes = (store.registeredNotes || []).filter((x) => normRel(x.relPath) !== clean);
  store.registeredNotes.push(rec);
  const w = writeMapStore(memBase, store, info);
  if (!w.ok) return w;
  return { ok: true, registeredNote: rec, totalRegistered: store.registeredNotes.length };
}

/**
 * M35：把全部已证实关系及对应卡号渲染进受管卡的固定区域。
 */
export function renderCardRelationBlock(cardKey, confirmedRels = []) {
  if (!confirmedRels.length) return "";
  const lines = [
    RELATION_BLOCK_START,
    "### 已证实关系与沿革（插件自动维护固定区 · M35）",
  ];
  for (const r of confirmedRels) {
    const dir = String(r.toCard || "").toUpperCase() === cardKey.toUpperCase() ? "←" : "→";
    const peer = dir === "←" ? r.fromCard || r.fromRef : r.toCard || r.toRef;
    const rangeTag = r.rangeKnown === false ? " [范围待核]" : "";
    lines.push(`- ${dir} \`${peer}\` (${r.kind} · ${r.source}${rangeTag})：${r.scopeNote || r.evidenceSnippet || "见原卡"}${r.evidenceRef ? ` · 出处 \`${r.evidenceRef}${r.evidenceLine ? ":" + r.evidenceLine : ""}\`` : ""}`);
  }
  lines.push(RELATION_BLOCK_END);
  return lines.join("\n");
}

function upsertRelationBlockInCardText(rawText, block) {
  const hasStart = rawText.indexOf(RELATION_BLOCK_START);
  const hasEnd = rawText.indexOf(RELATION_BLOCK_END);
  let stripped = rawText;
  if (hasStart >= 0 && hasEnd > hasStart) {
    stripped = (rawText.slice(0, hasStart).replace(/\n+$/, "") + "\n" + rawText.slice(hasEnd + RELATION_BLOCK_END.length).replace(/^\n+/, "")).trimEnd() + "\n";
  }
  if (!block) return stripped;
  // 插入到 [dsh-fp-link] / [ledger-fp-link] 之前，保护指纹尾锚
  const fpLinkMatch = /\n\[(?:dsh|ledger)-fp-link\]:/.exec(stripped);
  if (fpLinkMatch) {
    const idx = fpLinkMatch.index;
    return stripped.slice(0, idx).trimEnd() + "\n\n" + block + "\n" + stripped.slice(idx);
  }
  return stripped.trimEnd() + "\n\n" + block + "\n";
}

/**
 * M44：首次接入前先评估规模与必要性，供用户选择（不改写任何文件）。
 */
/**
 * M12 / M27 / M45：列出全部整理目标。
 * ★ 卡片 key 一律用**文件名原始大小写**（写回与指纹必须逐字一致，查找才归一化）。
 * ★ 自由笔记与扩展记忆只核实语义、**绝不自动改正文**（M29 / M34）。
 */
export function curationTargets(graph, info = {}) {
  if (!graph || graph.ok === false) return [];
  const store = graph.store || {};
  const out = [];
  const seen = new Set();
  const push = (t) => {
    const k = `${t.scope}|${t.ref}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(t);
  };

  for (const c of graph.cardsByKey.values()) {
    const retired = ["superseded", "deprecated", "done"].includes(c.status);
    const protectedOriginal = isProtectedOriginal(c.ref, c.scope, store);
    push({
      key: c.key,
      lookupKey: c.lookupKey,
      ref: c.ref,
      scope: c.scope,
      title: c.title,
      status: c.status,
      version: c.version,
      outsideMemory: false,
      kind: c.scope,
      fpKey: c.key,
      entryKind: "card",
      manageable: !protectedOriginal && !retired,
      protectedReason: retired ? `已退役(${c.status})` : protectedOriginal ? "受保护原件" : "",
    });
  }

  for (const d of graph.docs || []) {
    if (d.scope !== "extensions" || d.startOffset) continue;
    const ref = normRel(d.ref);
    const id = sha256Hex(ref).slice(0, 8);
    push({
      key: `ext_${id}`,
      lookupKey: `EXT_${id.toUpperCase()}`,
      ref,
      scope: "extensions",
      title: d.title || ref,
      status: "source",
      version: d.version,
      outsideMemory: false,
      kind: "extensions",
      fpKey: null,
      entryKind: "extension",
      manageable: false,
      semanticOnly: true,
      note: "扩展记忆只核实语义，不自动改正文。",
    });
  }

  for (const reg of store.registeredNotes || []) {
    const ref = normRel(reg.relPath);
    const doc = (graph.docs || []).find((d) => d.scope === "registered_notes" && normRel(d.ref) === ref);
    push({
      key: reg.id,
      lookupKey: String(reg.id).toUpperCase(),
      ref,
      scope: "registered_notes",
      title: reg.title || ref,
      status: "source",
      version: doc?.version || "",
      outsideMemory: reg.outsideMemory === true,
      kind: "registered_notes",
      fpKey: null,
      entryKind: "note",
      management: reg.management || "readonly",
      manageable: false,
      semanticOnly: true,
      note: "自由笔记按登记的管理方式处理；本阶段只核实语义，不自动改正文。",
    });
  }
  return out;
}

export function assessCurationPlan(info, opts = {}) {
  const graph = opts.graph || buildMemoryMapGraph(info, opts);
  if (!graph || graph.ok === false) return graph;
  const store = graph.store || {};
  const targets = curationTargets(graph, info);
  const progress =
    typeof curationProgress === "function" ? curationProgress(graph, info, targets) : null;
  const processedSet =
    progress?.processed instanceof Set
      ? progress.processed
      : new Set((store.curation?.processedKeys || []).map((k) => String(k).toUpperCase()));
  const versions = progress?.versions instanceof Map ? progress.versions : new Map();
  const staleExternal = progress?.staleExternal || [];

  const manageable = [];
  const semanticOnly = [];
  const protectedList = [];
  for (const t of targets) {
    const nk = String(t.key || "").toUpperCase();
    const row = {
      key: t.key,
      lookupKey: t.lookupKey || nk,
      ref: t.ref,
      scope: t.scope,
      title: t.title,
      entryKind: t.entryKind,
      outsideMemory: t.outsideMemory === true,
      kind: t.kind,
      fpKey: t.fpKey ?? null,
      processed: processedSet.has(nk),
      version: versions.get(nk) || t.version || "",
    };
    if (t.manageable) manageable.push(row);
    else if (t.semanticOnly) semanticOnly.push({ ...row, note: t.note });
    else protectedList.push({ key: t.key, ref: t.ref, reason: t.protectedReason || "受保护原件" });
  }

  const pending = manageable.filter((m) => !m.processed);
  const batchSize = Math.max(5, Math.min(30, Number(opts.batchSize) || 15));
  return {
    ok: true,
    totalCards: graph.cardsByKey.size,
    totalTargets: targets.length,
    manageableCount: manageable.length,
    processedCount: manageable.length - pending.length,
    pendingCount: pending.length,
    semanticOnlyCount: semanticOnly.length,
    protectedCount: protectedList.length,
    estimatedBatches: Math.ceil(pending.length / batchSize),
    batchSize,
    necessity:
      pending.length === 0
        ? "现役可管理条目已全部整理完毕，无需再次全量整理。"
        : `共有 ${pending.length} 条现役可管理条目尚未完成大记忆地图语义整理与固定关系区同步；另有 ${semanticOnly.length} 条笔记/扩展只核实语义不改写；受保护原件（${protectedList.length} 项及所有日志/胶囊/归档/原则）绝不改写。`,
    pendingSample: pending.slice(0, 10),
    semanticOnlySample: semanticOnly.slice(0, 10),
    staleExternal,
    curationStatus: store.curation?.status || "not_started",
  };
}

/**
 * M32a / M35 / M36 / M39 / M40 / M45 / M46 / M49 / M51：分批安全规范化整理、合并与无损撤销。
 *
 * ★ 本区（backupFileForMapOp → undoMerge）按独立复验的四条硬结论重写：
 *   - P0-2 存储损坏/读取失败 ⇒ **停止写入**，绝不把空库当现状覆盖。
 *   - P0-3 写前核**身份 / 项目 / 类型 / 键 / 内容封印 / 最新版本**；不合格 ⇒ 不改正文、不重签、不计已整理。
 *   - P1 写回一律用**原始键**（重签沿用原件的 key 载体），查找才归一化。
 *   - 事务：全部备份 → 写前复查 → 写后读回 → 写存储；任何一步失败**回滚已写文件**，且不报整体成功。
 */
import {
  absOfTarget,
  backupOriginal,
  countOccurrences,
  escapeRe,
  inspectOriginal,
  normKey,
  originalKeyOfRef,
  preserveBoth,
  readVerifiedBackup,
  removeOnce,
  sameLineMultiset,
  withMapLockSafe,
  writeVerifiedText,
} from "./map-curation.js";

const WRITABLE_CURATION_SCOPES = new Set(["decisions", "goals", "lessons"]);

function backupFileForMapOp(memBase, abs, tag) {
  return backupOriginal(memBase, abs, tag);
}

/** 回滚一组已写文件（逆序），逐条报告是否恢复成功。 */
function rollbackWritten(items) {
  const out = [];
  for (const it of [...items].reverse()) {
    if (typeof it.prevText !== "string") {
      out.push({ key: it.key, ref: it.ref, ok: false, reason: "写前内容不可得（文件原本不存在），无法回滚，请查备份" });
      continue;
    }
    const w = writeVerifiedText(it.abs, it.prevText, undefined);
    out.push({ key: it.key, ref: it.ref, ok: w?.ok === true, reason: w?.ok === true ? "" : String(w?.reason || "回滚失败") });
  }
  return out;
}

/** links 区提供 `curationTargets(graph, info)` 时用它；没有时回落为三类卡片。 */
function fallbackCurationTargets(graph) {
  const out = [];
  for (const c of graph.cardsByKey.values()) {
    out.push({
      key: c.key,
      ref: c.ref,
      scope: c.scope,
      title: c.title,
      status: c.status,
      version: c.version,
      outsideMemory: false,
      kind: c.scope,
    });
  }
  return out;
}

function resolveCurationTargets(graph, info) {
  try {
    if (typeof curationTargets === "function") {
      const t = curationTargets(graph, info);
      if (Array.isArray(t) && t.length) return t;
    }
  } catch {
    /* 回落：不得因计划枚举失败而改写任何文件 */
  }
  return fallbackCurationTargets(graph);
}

/**
 * 整理进度口径（供 `assessCurationPlan` 与本区共用）：
 *   - `processed`：已**语义核实**的键（归一化）集合；
 *   - `versions`：每个目标**当前原件全文的完整 sha256**（主模型提交 reviews 时必须逐字带上）；
 *   - `staleExternal`：上一批记录过、但原件已被别处改过的键（M49）——保留新版本并重新核对。
 */
export function curationProgress(graph, info, targets) {
  const store = graph?.store || {};
  const prev = new Map();
  for (const [k, v] of Object.entries(store.curation?.cardHashes || {})) prev.set(normKey(k), v);
  const processed = new Set((store.curation?.processedKeys || []).map(normKey));
  const versions = new Map();
  const staleExternal = [];
  for (const t of targets || []) {
    const nk = normKey(t.key);
    if (!nk) continue;
    const loc = absOfTarget(graph, info, t);
    if (!loc.ok) continue;
    const raw = readTextSafe(loc.abs);
    if (raw === undefined) continue;
    const cur = sha256Hex(raw);
    versions.set(nk, cur);
    const old = prev.get(nk);
    if (typeof old === "string" && old !== "" && old !== cur) {
      staleExternal.push({
        key: t.key,
        ref: t.ref,
        reason: "检测到另一会话或编辑器已修改，保留新版本并重新核对关联（M49）",
      });
      processed.delete(nk);
    }
  }
  return { processed, staleExternal, versions, prevHashes: prev };
}

/** 在卡片目录里按**归一化键**找到实际文件（写回必须用**原键**）。 */
function resolveCardAbsByKey(memBase, dirRel, key) {
  const want = normKey(key);
  if (!want) return null;
  const direct = cardFileAbs(memBase, dirRel, String(key).trim());
  if (direct && fs.existsSync(direct)) return { abs: direct, key: String(key).trim() };
  try {
    const dirAbs = path.resolve(memBase, dirRel);
    for (const e of fs.readdirSync(dirAbs, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith(".md")) continue;
      const base = e.name.slice(0, -3);
      if (normKey(base) === want) return { abs: path.join(dirAbs, e.name), key: base };
    }
  } catch {
    /* 目录读不到 ⇒ 交给上层报"不存在" */
  }
  return null;
}

function confirmedRelationsOf(graph, nk) {
  const card = graph.cardsByKey.get(nk);
  if (!card) return [];
  const all = [...(graph.incomingByKey.get(nk) || []), ...(graph.outgoingByKey.get(nk) || [])];
  const confirmed = all.filter((r) => r.confirmed === true && r.kind !== "unrelated");
  return [...new Map(confirmed.map((r) => [r.id, r])).values()];
}

/** 把 `writeMapStore` 的失败模式原样带出去（stale / unverified / corrupt / identityDrift 都要看得见）。 */
function storeWriteFailure(ws) {
  return {
    reason: String(ws?.reason || "未知原因"),
    stale: ws?.stale === true,
    unverified: ws?.unverified === true,
    corrupt: ws?.corrupt === true,
    identityDrift: ws?.identityDrift === true,
    busy: ws?.busy === true,
  };
}

export function curateMemoryBatch(root, info, opts = {}) {
  const memBase = memoryBaseOf(info, root);
  return withMapLockSafe(memBase, () => curateMemoryBatchLocked(root, info, memBase, opts));
}

function curateMemoryBatchLocked(root, info, memBase, opts) {
  // ① 存储必须可读且未损坏（P0-2）：坏存储一律停止，绝不把空库当现状覆盖
  const pre = readMapStore(memBase, info);
  if (!pre.ok) {
    return {
      ok: false,
      corrupt: pre.corrupt === true,
      reason: `地图存储不可用，已停止整理（一个字节都没写）：${pre.reason}`,
    };
  }
  const graph = buildMemoryMapGraph(info, opts);
  if (!graph || graph.ok === false) {
    return {
      ok: false,
      corrupt: graph?.corrupt === true,
      reason: `建图失败，已停止整理（一个字节都没写）：${graph?.reason || "未知原因"}`,
    };
  }
  const store0 = graph.store || pre.store;
  const pid = graph.projectId || projectOf(root) || info.manifest?.projectId || "";

  const targets = resolveCurationTargets(graph, info);
  const progress = curationProgress(graph, info, targets);
  const processedSet = new Set(progress.processed);
  const prevHashes = new Map(progress.prevHashes);
  const staleExternal = [...progress.staleExternal];
  for (const s of staleExternal) prevHashes.delete(normKey(s.key));

  const batchSize = Math.max(1, Math.min(30, Number(opts.batchSize) || 15));
  const dryRun = opts.dryRun === true;
  const targetKeys = Array.isArray(opts.keys) && opts.keys.length ? opts.keys.map(normKey) : null;
  const reviews = new Map();
  for (const r of Array.isArray(opts.reviews) ? opts.reviews : []) {
    if (!r || typeof r !== "object") continue;
    const nk = normKey(r.key);
    if (!nk) continue;
    reviews.set(nk, {
      version: String(r.version || ""),
      summary: typeof r.summary === "string" ? r.summary.trim() : "",
    });
  }

  const candidates = [];
  for (const t of targets) {
    const nk = normKey(t.key);
    if (!nk) continue;
    if (targetKeys && !targetKeys.includes(nk)) continue;
    if (!targetKeys && processedSet.has(nk)) continue;
    if (["superseded", "deprecated", "done"].includes(t.status)) continue;
    if (isProtectedOriginal(t.ref, t.scope, store0)) continue;
    candidates.push(t);
    if (candidates.length >= batchSize) break;
  }

  const batchId = `cur_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  const applied = [];
  const flagged = [];
  const needsReview = [];
  const plan = [];

  for (const t of candidates) {
    const nk = normKey(t.key);
    const loc = absOfTarget(graph, info, t);
    if (!loc.ok) {
      flagged.push({ key: t.key, ref: t.ref, kind: "unsafe_path", reason: `路径越界，停止改写：${loc.reason}` });
      continue;
    }
    const raw = readTextSafe(loc.abs);
    if (raw === undefined) {
      flagged.push({ key: t.key, ref: t.ref, kind: "unreadable", reason: "原件无法读取" });
      continue;
    }
    const beforeHash = sha256Hex(raw);
    const writable = WRITABLE_CURATION_SCOPES.has(t.scope);
    const fileKey = originalKeyOfRef(t.ref) || String(t.key ?? "");

    // ② 写前原件验证（P0-3）：身份 / 项目 / 类型 / 键 / 内容封印
    let verified = null;
    if (writable) {
      verified = inspectOriginal(raw, {
        projectId: pid,
        kind: t.scope,
        key: fileKey,
        allowUnsealed: opts.allowUnsealed === true,
      });
      if (!verified.ok) {
        flagged.push({
          key: t.key,
          ref: t.ref,
          kind: verified.kind,
          reason: `${verified.reason}（不改正文、不重签、不计已整理）`,
        });
        continue;
      }
    } else {
      // 笔记 / 扩展：只核实、不改正文；带指纹的仍要核项目身份；载体损坏一律拦下
      const fp = readFingerprint3(raw);
      if (fp.ok) {
        const v = inspectOriginal(raw, { projectId: pid });
        if (!v.ok) {
          flagged.push({ key: t.key, ref: t.ref, kind: v.kind, reason: `${v.reason}（不改正文、不计已整理）` });
          continue;
        }
        verified = v;
      } else if (!/三处载体都没有/.test(String(fp.reason || ""))) {
        flagged.push({
          key: t.key,
          ref: t.ref,
          kind: "corrupt_seal",
          reason: `指纹/保护标记异常：${fp.reason}（不改正文、不计已整理）`,
        });
        continue;
      }
    }

    // ③ M36 / M40：标题与正文矛盾 ⇒ 停下改写并标疑问，不替原作者改意思
    const cleanBody = stripFingerprintAndFrontmatter(raw);
    if (ABSOLUTE_TITLE_RE.test(String(t.title || "")) && RESTRICTIVE_BODY_RE.test(cleanBody)) {
      flagged.push({
        key: t.key,
        ref: t.ref,
        kind: "title_body_contradiction",
        reason: `标题「${t.title}」含绝对措辞，但正文含限定条件；保留原文并标疑问，不擅改原作者意思（M36 / M40）。`,
      });
      continue;
    }

    // ④ M35 / M40：已证实关系与影响面
    const uniqueConfirmed = confirmedRelationsOf(graph, nk);
    if (uniqueConfirmed.length > 10 && opts.allowHighImpact !== true) {
      flagged.push({
        key: t.key,
        ref: t.ref,
        kind: "high_blast_radius",
        reason: `关联涉及 ${uniqueConfirmed.length} 条关系，影响面较大，需显式确认（M40）。`,
      });
      continue;
    }

    let nextRaw = raw;
    if (writable && verified) {
      const relBlock = renderCardRelationBlock(String(t.key ?? fileKey), uniqueConfirmed);
      const bodyWithoutFp = applyFingerprint3(raw, undefined, { strip: true }).text;
      const nextBody = upsertRelationBlockInCardText(bodyWithoutFp, relBlock);
      nextRaw = pid
        ? applyFingerprint3(nextBody, { kind: verified.kind || t.scope, project: pid, key: verified.signKey }).text
        : nextBody;
    }

    const review = reviews.get(nk);
    const reviewOk = Boolean(review) && review.version === beforeHash && review.summary.length >= 4;

    plan.push({
      target: t,
      nk,
      abs: loc.abs,
      ref: t.ref,
      key: String(t.key ?? fileKey),
      beforeHash,
      nextRaw,
      changed: nextRaw !== raw,
      writable,
      reviewOk,
      reviewSummary: reviewOk ? review.summary : "",
      confirmedRelationCount: uniqueConfirmed.length,
    });
  }

  for (const p of plan) {
    applied.push({
      key: p.key,
      ref: p.ref,
      changed: p.changed,
      confirmedRelationCount: p.confirmedRelationCount,
      processed: p.reviewOk,
      version: p.beforeHash,
      reviewedVersion: p.reviewOk ? p.beforeHash : "",
      reviewSummary: p.reviewSummary,
    });
    if (!p.reviewOk) {
      needsReview.push({
        key: p.key,
        ref: p.ref,
        version: p.beforeHash,
        reason: "尚未收到主模型对本版本的语义核实：reviews[].version 必须等于该完整 sha256，summary 不得为空",
      });
    }
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      batchId,
      applied,
      flagged,
      needsReview,
      staleExternal,
      processedTotal: processedSet.size,
    };
  }

  const toWrite = plan.filter((p) => p.changed);

  // ⑤ 全部先备份（逐字 + 写后读回 + 冲突拒绝）；任何一份失败 ⇒ 整体一个字节都不写
  for (const p of toWrite) {
    const bak = backupFileForMapOp(memBase, p.abs, `curate-${batchId}-${p.nk}`);
    if (bak?.ok !== true) {
      return {
        ok: false,
        batchId,
        aborted: true,
        reason: `备份失败，已停止整批改写（一个字节都没写）：${bak?.reason || ""}`,
        applied: [],
        flagged: [...flagged, { key: p.key, ref: p.ref, kind: "backup_failed", reason: `备份失败，中止改写（M40）：${bak?.reason || ""}` }],
        needsReview,
        staleExternal,
        rolledBack: [],
      };
    }
    p.backupRel = bak.rel;
    p.backupHash = bak.hash;
  }

  // ⑥ 逐个写：写前再读一次（并发检测）+ 写后读回；失败即回滚本批已写文件
  const written = [];
  for (const p of toWrite) {
    const cur = readTextSafe(p.abs);
    if (cur === undefined || sha256Hex(cur) !== p.beforeHash) {
      const rolledBack = rollbackWritten(written);
      return {
        ok: false,
        batchId,
        aborted: true,
        reason: `写前复查发现原件已变化，已回滚本批已写文件：${p.ref}`,
        applied: [],
        flagged: [
          ...flagged,
          { key: p.key, ref: p.ref, kind: "concurrent_modification", reason: "写前复查发现原件已变化，保留新版本不覆盖（M49）" },
        ],
        needsReview,
        staleExternal,
        rolledBack,
      };
    }
    const w = writeVerifiedText(p.abs, p.nextRaw, cur);
    if (w?.ok !== true) {
      const rolledBack = rollbackWritten([...written, { abs: p.abs, prevText: cur, ref: p.ref, key: p.key }]);
      return {
        ok: false,
        batchId,
        aborted: true,
        reason: `写入失败，已回滚本批已写文件：${w?.reason || ""}`,
        applied: [],
        flagged: [...flagged, { key: p.key, ref: p.ref, kind: "write_failed", reason: w?.reason || "写入失败" }],
        needsReview,
        staleExternal,
        rolledBack,
      };
    }
    written.push({ abs: p.abs, prevText: cur, ref: p.ref, key: p.key });
    p.afterHash = sha256Hex(p.nextRaw);
  }

  // ⑦ 最后写存储；失败同样回滚文件，绝不留下"文件改了、进度没记"的半死状态
  const fin = readMapStore(memBase, info);
  if (!fin.ok) {
    const rolledBack = rollbackWritten(written);
    return {
      ok: false,
      batchId,
      corrupt: fin.corrupt === true,
      reason: `地图存储在写入前变为不可用，已回滚本批全部改写：${fin.reason}`,
      applied: [],
      flagged,
      needsReview,
      staleExternal,
      rolledBack,
    };
  }
  const store = fin.store;
  const processedKeys = new Set((store.curation?.processedKeys || []).map(normKey));
  const cardHashes = {};
  for (const [k, v] of Object.entries(store.curation?.cardHashes || {})) cardHashes[normKey(k)] = v;
  for (const s of staleExternal) {
    processedKeys.delete(normKey(s.key));
    delete cardHashes[normKey(s.key)];
  }
  for (const p of plan) {
    if (!p.reviewOk) continue;
    processedKeys.add(p.nk);
    cardHashes[p.nk] = p.changed ? p.afterHash : p.beforeHash;
  }

  let planInfo = null;
  try {
    planInfo = assessCurationPlan(info, { graph });
  } catch {
    planInfo = null;
  }
  const totalManageable = Number(planInfo?.manageableCount) || Number(store.curation?.totalManageable) || 0;
  store.curation = {
    ...(store.curation || {}),
    status: totalManageable > 0 && processedKeys.size >= totalManageable ? "completed" : "in_progress",
    totalManageable,
    processedKeys: [...processedKeys],
    cardHashes,
    batches: [
      ...(store.curation?.batches || []),
      {
        batchId,
        at: stampSec(new Date()),
        keys: applied.map((a) => a.key),
        backups: toWrite.map((p) => ({
          key: p.key,
          ref: p.ref,
          backupRel: p.backupRel,
          backupHash: p.backupHash,
          beforeHash: p.beforeHash,
          afterHash: p.afterHash,
        })),
        flaggedCount: flagged.length,
        undone: false,
      },
    ],
    flaggedQuestions: [
      ...(store.curation?.flaggedQuestions || []).filter(
        (q) => !applied.some((a) => normKey(a.key) === normKey(q.key))
      ),
      ...flagged,
    ],
    pendingReview: [
      ...(store.curation?.pendingReview || []).filter(
        (q) => !applied.some((a) => normKey(a.key) === normKey(q.key) && a.processed)
      ),
      ...needsReview,
    ],
    staleAfterExternalEdit: staleExternal,
    updatedAt: stampSec(new Date()),
  };
  const ws = writeMapStore(memBase, store, info);
  if (!ws.ok) {
    const rolledBack = rollbackWritten(written);
    return {
      ok: false,
      batchId,
      reason: `地图存储写入失败，已回滚本批全部文件改写：${ws.reason}`,
      storeWrite: storeWriteFailure(ws),
      applied: [],
      flagged,
      needsReview,
      staleExternal,
      rolledBack,
    };
  }

  return {
    ok: true,
    dryRun: false,
    batchId,
    applied,
    flagged,
    needsReview,
    staleExternal,
    processedTotal: processedKeys.size,
  };
}

/**
 * M46：撤回某一批整理。
 * - 备份不可用 / 记录缺哈希 ⇒ 停下，不报成功；
 * - 整理后有人为新改 ⇒ 保留新改不覆盖；
 * - 恢复写入逐个写后读回，任何失败回滚本批已恢复文件，且**不写存储**（批次仍可重试）。
 */
export function undoCurationBatch(root, info, batchId) {
  const memBase = memoryBaseOf(info, root);
  return withMapLockSafe(memBase, () => undoCurationBatchLocked(root, info, memBase, batchId));
}

function undoCurationBatchLocked(root, info, memBase, batchId) {
  const read = readMapStore(memBase, info);
  if (!read.ok) {
    return {
      ok: false,
      corrupt: read.corrupt === true,
      reason: `地图存储不可用，已停止撤回（一个字节都没写）：${read.reason}`,
    };
  }
  const store0 = read.store;
  const batch = (store0.curation?.batches || []).find((b) => b.batchId === batchId);
  if (!batch) return { ok: false, reason: `未找到整理批次：${batchId}` };
  if (batch.undone) return { ok: false, reason: `批次 ${batchId} 已经撤回过。` };
  const pid = projectOf(root) || info.manifest?.projectId || store0.projectId || "";

  const restored = [];
  const preservedHumanEdits = [];
  const blocked = [];
  const toRestore = [];

  for (const item of batch.backups || []) {
    const abs = path.resolve(memBase, item.ref);
    if (!isUnderReal(memBase, abs).ok) {
      blocked.push({ key: item.key, ref: item.ref, reason: `路径越界：${item.ref}` });
      continue;
    }
    if (!item.beforeHash || !item.afterHash) {
      blocked.push({
        key: item.key,
        ref: item.ref,
        reason: "批次记录缺少写前/写后哈希，无法判定备份真伪与是否有人为后改 ⇒ 停下不撤",
      });
      continue;
    }
    const bak = readVerifiedBackup(memBase, item.backupRel, item.beforeHash, {
      projectId: pid,
      key: originalKeyOfRef(item.ref) || item.key,
      info,
    });
    if (!bak.ok) {
      blocked.push({ key: item.key, ref: item.ref, reason: `备份不可用：${bak.reason}` });
      continue;
    }
    const curRaw = readTextSafe(abs);
    if (curRaw !== undefined && sha256Hex(curRaw) !== item.afterHash) {
      preservedHumanEdits.push({
        key: item.key,
        ref: item.ref,
        reason: "该文件在整理后已有新修改，已保留新修改未覆盖（M46）。",
      });
      continue;
    }
    toRestore.push({
      item,
      abs,
      bakRaw: bak.raw,
      prevText: curRaw,
      mode: curRaw === undefined ? "restored_missing" : "restored",
    });
  }

  if (blocked.length) {
    return {
      ok: false,
      batchId,
      blocked,
      restored: [],
      preservedHumanEdits,
      reason: "备份或批次记录不可用，已停止撤回（一个字节都没写）",
    };
  }

  const written = [];
  for (const r of toRestore) {
    const w = writeVerifiedText(r.abs, r.bakRaw, r.prevText);
    if (w?.ok !== true) {
      const rolledBack = rollbackWritten([...written, { abs: r.abs, prevText: r.prevText, ref: r.item.ref, key: r.item.key }]);
      return {
        ok: false,
        batchId,
        reason: `恢复失败，已回滚本批已恢复文件：${w?.reason || ""}`,
        rolledBack,
        restored: [],
        preservedHumanEdits,
        blocked: [],
      };
    }
    written.push({ abs: r.abs, prevText: r.prevText, ref: r.item.ref, key: r.item.key });
    restored.push({ key: r.item.key, ref: r.item.ref, mode: r.mode });
  }

  const fin = readMapStore(memBase, info);
  if (!fin.ok) {
    const rolledBack = rollbackWritten(written);
    return {
      ok: false,
      batchId,
      corrupt: fin.corrupt === true,
      reason: `地图存储在写入前变为不可用，已回滚本批全部恢复：${fin.reason}`,
      rolledBack,
      restored: [],
      preservedHumanEdits,
      blocked: [],
    };
  }
  const store = fin.store;
  const b2 = (store.curation?.batches || []).find((b) => b.batchId === batchId);
  if (!b2 || b2.undone) {
    const rolledBack = rollbackWritten(written);
    return {
      ok: false,
      batchId,
      reason: "批次记录状态已变化，已回滚本批全部恢复",
      rolledBack,
      restored: [],
      preservedHumanEdits,
      blocked: [],
    };
  }
  store.curation = store.curation || {};
  store.curation.processedKeys = store.curation.processedKeys || [];
  store.curation.cardHashes = store.curation.cardHashes || {};
  for (const r of restored) {
    const nk = normKey(r.key);
    store.curation.processedKeys = store.curation.processedKeys.filter((k) => normKey(k) !== nk);
    for (const k of Object.keys(store.curation.cardHashes)) {
      if (normKey(k) === nk) delete store.curation.cardHashes[k];
    }
    store.curation.pendingReview = (store.curation.pendingReview || []).filter((q) => normKey(q.key) !== nk);
  }
  b2.undone = true;
  b2.undoneAt = stampSec(new Date());
  store.curation.status = "in_progress";
  store.curation.updatedAt = stampSec(new Date());
  const ws = writeMapStore(memBase, store, info);
  if (!ws.ok) {
    const rolledBack = rollbackWritten(written);
    return {
      ok: false,
      batchId,
      reason: `地图存储写入失败，已回滚本批全部恢复：${ws.reason}`,
      storeWrite: storeWriteFailure(ws),
      rolledBack,
      restored: [],
      preservedHumanEdits,
      blocked: [],
    };
  }
  return { ok: true, batchId, restored, preservedHumanEdits, blocked: [] };
}

/**
 * M37 / M38：确认同一判断后合并条目。
 * - 全部原件先验证（身份 / 项目 / 类型 / 键 / 内容封印）并备份；任一不合格 ⇒ 整体不写；
 * - **来源卡一个字节都不改**（合并只是记录关系），撤销时因此也不需要回滚它们；
 * - 写主卡后读回校验；存储写失败 ⇒ 回滚主卡。
 */
export function mergeManagedEntries(root, info, { canonicalKey, mergeKeys = [], sources = [], reason = "", by = "model" } = {}) {
  const memBase = memoryBaseOf(info, root);
  return withMapLockSafe(memBase, () =>
    mergeManagedEntriesLocked(root, info, memBase, { canonicalKey, mergeKeys, sources, reason, by })
  );
}

function mergeManagedEntriesLocked(root, info, memBase, { canonicalKey, mergeKeys, sources, reason, by }) {
  const pre = readMapStore(memBase, info);
  if (!pre.ok) {
    return {
      ok: false,
      corrupt: pre.corrupt === true,
      reason: `地图存储不可用，已停止合并（一个字节都没写）：${pre.reason}`,
    };
  }
  const decMode = cardModeOf(info, "decisions");
  if (!decMode.card) return { ok: false, reason: "仅在卡片模式下支持合并受管决策卡。" };

  const canonReq = String(canonicalKey || "").trim();
  const othersReq = [...new Set((mergeKeys || []).map((k) => String(k || "").trim()))].filter(
    (k) => k && normKey(k) !== normKey(canonReq)
  );
  if (!canonReq || !othersReq.length) {
    return { ok: false, reason: "请提供 canonicalKey 和至少一个待合并的 mergeKeys。" };
  }

  const canonLoc = resolveCardAbsByKey(memBase, decMode.dirRel, canonReq);
  if (!canonLoc) return { ok: false, reason: `规范主卡不存在：${canonReq}` };
  const pid = projectOf(root) || info.manifest?.projectId || pre.store.projectId || "";
  const mergeId = `mrg_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;

  const entries = [{ reqKey: canonReq, loc: canonLoc }];
  for (const k of othersReq) {
    const loc = resolveCardAbsByKey(memBase, decMode.dirRel, k);
    if (!loc) return { ok: false, reason: `待合并卡不存在：${k}` };
    entries.push({ reqKey: k, loc });
  }

  // ① 全部原件验证 + 备份；任何一张不合格 ⇒ 整体不写
  const verified = [];
  for (const e of entries) {
    const raw = readTextSafe(e.loc.abs);
    if (raw === undefined) return { ok: false, reason: `原件不可读：${e.loc.key}` };
    const v = inspectOriginal(raw, { projectId: pid, kind: "decisions", key: e.loc.key });
    if (!v.ok) {
      return {
        ok: false,
        kind: v.kind,
        reason: `${e.loc.key} 原件不合格，拒绝合并（一个字节都没写）：${v.reason}`,
      };
    }
    const bak = backupOriginal(memBase, e.loc.abs, `merge-${mergeId}-${normKey(e.loc.key)}`);
    if (bak?.ok !== true) {
      return { ok: false, reason: `备份 ${e.loc.key} 失败，已停止合并（一个字节都没写）：${bak?.reason || ""}` };
    }
    verified.push({
      loc: e.loc,
      raw,
      v,
      bak,
      rel: normRel(path.relative(memBase, e.loc.abs)),
      hash: sha256Hex(raw),
      role: "merged_source",
    });
  }

  const canon = verified[0];
  const srcEntries = verified.slice(1);
  const appendedSections = srcEntries.map((s) => {
    const roleInfo = (sources || []).find((x) => normKey(x?.key) === normKey(s.loc.key));
    s.role = roleInfo?.role || "merged_source";
    const head = stripFingerprintAndFrontmatter(s.raw).split("\n").slice(0, 3).join(" ").slice(0, 220);
    return `- 来源 \`${s.loc.key}\`（角色：${s.role}，原地址：\`${s.rel}\`）：${head}`;
  });

  const canonClean = applyFingerprint3(canon.raw, undefined, { strip: true }).text;
  const nextBody = canonClean + `\n\n### 合并来源清单（${mergeId} · M37）\n- 合并理由：${reason || "确认为同一判断"}\n${appendedSections.join("\n")}\n`;
  const nextCanon = pid
    ? applyFingerprint3(nextBody, { kind: "decisions", project: pid, key: canon.v.signKey }).text
    : nextBody;
  const strippedNext = applyFingerprint3(nextCanon, undefined, { strip: true }).text;
  if (!strippedNext.startsWith(canonClean)) {
    return { ok: false, reason: "合并增量无法与原正文无损分离，已停止合并（一个字节都没写）" };
  }
  const noticeText = strippedNext.slice(canonClean.length);
  if (noticeText.trim() === "") {
    return { ok: false, reason: "合并增量为空，已停止合并（一个字节都没写）" };
  }

  // ② 写前复查 + 写后读回
  const curCanon = readTextSafe(canon.loc.abs);
  if (curCanon === undefined || sha256Hex(curCanon) !== canon.hash) {
    return { ok: false, reason: `主卡在合并前已被改动，已停止合并（一个字节都没写）：${canon.loc.key}` };
  }
  const wCanon = writeVerifiedText(canon.loc.abs, nextCanon, curCanon);
  if (wCanon?.ok !== true) {
    return { ok: false, reason: `写入合并后主卡失败：${wCanon?.reason || ""}` };
  }

  // ③ 写存储；失败回滚主卡
  const fin = readMapStore(memBase, info);
  if (!fin.ok) {
    const rolledBack = rollbackWritten([{ abs: canon.loc.abs, prevText: curCanon, ref: canon.rel, key: canon.loc.key }]);
    return { ok: false, corrupt: fin.corrupt === true, reason: `地图存储不可用，已回滚主卡：${fin.reason}`, rolledBack };
  }
  const store = fin.store;
  const now = stampSec(new Date());
  const mergeEntry = {
    id: mergeId,
    canonicalKey: canon.loc.key,
    mergedKeys: srcEntries.map((s) => s.loc.key),
    sources: srcEntries.map((s) => ({
      key: s.loc.key,
      ref: s.rel,
      role: s.role,
      backupRel: s.bak.rel,
      hashAtMerge: s.hash,
    })),
    backups: [
      {
        key: canon.loc.key,
        ref: canon.rel,
        backupRel: canon.bak.rel,
        backupHash: canon.bak.hash,
        role: "canonical",
        beforeHash: canon.hash,
        afterHash: sha256Hex(nextCanon),
      },
      ...srcEntries.map((s) => ({
        key: s.loc.key,
        ref: s.rel,
        backupRel: s.bak.rel,
        backupHash: s.bak.hash,
        role: s.role,
        beforeHash: s.hash,
        afterHash: s.hash,
      })),
    ],
    noticeText,
    canonBeforeHash: canon.hash,
    canonAfterHash: sha256Hex(nextCanon),
    projectIdAtMerge: pid,
    reason: reason || "确认为同一判断",
    by,
    mergedAt: now,
    undoneAt: null,
    undoneReason: null,
    affectedRefsAtUndo: [],
  };
  store.merges = [...(store.merges || []), mergeEntry];
  store.relations = store.relations || [];
  for (const s of srcEntries) {
    store.relations.push({
      id: `rel_mrg_${mergeId}_${normKey(s.loc.key)}`,
      fromCard: s.loc.key,
      fromRef: s.rel,
      toCard: canon.loc.key,
      toRef: canon.rel,
      kind: "merged_into",
      source: "model_verified",
      rangeKnown: true,
      scopeNote: `${s.loc.key} 已与 ${canon.loc.key} 合并（${reason || "同一判断"}）`,
      effectiveAt: now.slice(0, 10),
      recordedAt: now,
      evidenceRef: canon.rel,
      active: true,
    });
  }
  const ws = writeMapStore(memBase, store, info);
  if (!ws.ok) {
    const rolledBack = rollbackWritten([{ abs: canon.loc.abs, prevText: curCanon, ref: canon.rel, key: canon.loc.key }]);
    return {
      ok: false,
      reason: `地图存储写入失败，已回滚主卡：${ws.reason}`,
      storeWrite: storeWriteFailure(ws),
      rolledBack,
    };
  }
  return { ok: true, merge: mergeEntry };
}

/**
 * M51：撤销误合并。
 * - 主卡无后改 ⇒ 整份恢复备份；有后改 ⇒ 按逐字记录的 `noticeText` **一次性分离**，
 * - 缺备份 / 备份哈希或项目身份不符 / 写失败 ⇒ 不报整体成功。
 */
export function undoMerge(root, info, mergeId, { reason = "", by = "user" } = {}) {
  const memBase = memoryBaseOf(info, root);
  return withMapLockSafe(memBase, () => undoMergeLocked(root, info, memBase, mergeId, { reason, by }));
}

function undoMergeLocked(root, info, memBase, mergeId, { reason, by }) {
  const read = readMapStore(memBase, info);
  if (!read.ok) {
    return {
      ok: false,
      corrupt: read.corrupt === true,
      reason: `地图存储不可用，已停止撤销（一个字节都没写）：${read.reason}`,
    };
  }
  const store0 = read.store;
  const merge = (store0.merges || []).find((m) => m.id === mergeId);
  if (!merge) return { ok: false, reason: `未找到合并记录：${mergeId}` };
  if (merge.undoneAt) return { ok: false, reason: `合并 ${mergeId} 已经撤销过。` };
  const pid = projectOf(root) || info.manifest?.projectId || store0.projectId || "";
  const graph = buildMemoryMapGraph(info, {});
  if (!graph || graph.ok === false) {
    return { ok: false, reason: `建图失败，已停止撤销（一个字节都没写）：${graph?.reason || "未知原因"}` };
  }

  const blocked = [];
  const preservedPostEdits = [];
  const restored = [];
  const plan = [];
  const bakByKey = new Map();

  for (const b of merge.backups || []) {
    const abs = path.resolve(memBase, b.ref);
    if (!isUnderReal(memBase, abs).ok) {
      blocked.push({ key: b.key, ref: b.ref, reason: `路径越界：${b.ref}` });
      continue;
    }
    const expect = b.role === "canonical" ? b.beforeHash || merge.canonBeforeHash || "" : b.beforeHash || "";
    if (!expect) {
      blocked.push({ key: b.key, ref: b.ref, reason: "合并记录缺少备份内容哈希，无法核验备份真伪 ⇒ 停下保留双方" });
      continue;
    }
    const bak = readVerifiedBackup(memBase, b.backupRel, expect, {
      projectId: pid,
      key: originalKeyOfRef(b.ref) || b.key,
      info,
    });
    if (!bak.ok) {
      blocked.push({ key: b.key, ref: b.ref, reason: `备份不可用：${bak.reason}` });
      continue;
    }
    bakByKey.set(b.key, { abs, raw: bak.raw, ref: b.ref });
  }

  const canonItem = (merge.backups || []).find((b) => b.key === merge.canonicalKey) || null;
  let canonicalMode = "";

  if (!canonItem) {
    blocked.push({ key: merge.canonicalKey, reason: "合并记录缺少主卡备份项 ⇒ 停下保留双方" });
  } else if (bakByKey.has(canonItem.key)) {
    const slot = bakByKey.get(canonItem.key);
    const fileKey = originalKeyOfRef(canonItem.ref) || canonItem.key;
    const cur = readTextSafe(slot.abs);
    if (cur === undefined) {
      canonicalMode = "restored_missing";
      plan.push({ abs: slot.abs, ref: canonItem.ref, key: canonItem.key, nextText: slot.raw, prevText: undefined });
    } else if (merge.canonAfterHash && sha256Hex(cur) === merge.canonAfterHash) {
      canonicalMode = "restored_full";
      plan.push({ abs: slot.abs, ref: canonItem.ref, key: canonItem.key, nextText: slot.raw, prevText: cur });
    } else {
      const noticeText = typeof merge.noticeText === "string" ? merge.noticeText : "";
      if (noticeText === "") {
        blocked.push({
          key: canonItem.key,
          ref: canonItem.ref,
          reason: "合并记录缺少可逐字核对的增量文本（noticeText），无法无损分离后改 ⇒ 停下保留双方",
        });
      } else {
        const v = inspectOriginal(cur, { projectId: pid, kind: "decisions", key: fileKey });
        if (!v.ok) {
          blocked.push({
            key: canonItem.key,
            ref: canonItem.ref,
            reason: `主卡当前内容不合格，无法无损分离后改：${v.reason}`,
          });
        } else {
          const body = applyFingerprint3(cur, undefined, { strip: true }).text;
          const occ = countOccurrences(body, noticeText);
          if (occ !== 1) {
            blocked.push({
              key: canonItem.key,
              ref: canonItem.ref,
              reason: `本次合并增量在主卡中出现 ${occ} 次（应恰好 1 次），无法无损分离 ⇒ 停下保留双方`,
            });
          } else {
            const nextBody = removeOnce(body, noticeText);
            if (nextBody === null || !sameLineMultiset(body, `${nextBody}${noticeText}`)) {
              blocked.push({
                key: canonItem.key,
                ref: canonItem.ref,
                reason: "分离校验失败（除本次增量外还有内容差异）⇒ 停下保留双方",
              });
            } else {
              const nextText = applyFingerprint3(nextBody, {
                kind: "decisions",
                project: pid,
                key: v.signKey,
              }).text;
              const check = inspectOriginal(nextText, { projectId: pid, kind: "decisions", key: fileKey });
              if (!check.ok) {
                blocked.push({
                  key: canonItem.key,
                  ref: canonItem.ref,
                  reason: `分离后重签复验失败：${check.reason}`,
                });
              } else {
                canonicalMode = "surgical_removed_increment";
                plan.push({ abs: slot.abs, ref: canonItem.ref, key: canonItem.key, nextText, prevText: cur });
              }
            }
          }
        }
      }
    }
  }

  const sourceItems = (merge.backups || []).filter((b) => b.key !== merge.canonicalKey);
  for (const s of sourceItems) {
    const slot = bakByKey.get(s.key);
    if (!slot) continue; // 已在 blocked 里
    const cur = readTextSafe(slot.abs);
    if (cur === undefined) {
      plan.push({ abs: slot.abs, ref: s.ref, key: s.key, nextText: slot.raw, prevText: undefined });
      restored.push({ key: s.key, ref: s.ref, mode: "restored_missing" });
    } else if (sha256Hex(cur) === (s.beforeHash || "")) {
      restored.push({ key: s.key, ref: s.ref, mode: "unchanged_since_merge" });
    } else {
      preservedPostEdits.push({
        key: s.key,
        ref: s.ref,
        reason: "来源卡在合并后有新改动；合并本身未改写来源卡，故保留新改动不覆盖（M51）。",
      });
      restored.push({ key: s.key, ref: s.ref, mode: "preserved_post_edit" });
    }
  }

  if (blocked.length) {
    const preservedFiles = [];
    for (const b of blocked) {
      const item = (merge.backups || []).find((x) => x.key === b.key);
      const abs = item ? path.resolve(memBase, item.ref) : null;
      const cur = abs ? readTextSafe(abs) : undefined;
      const bakRaw = bakByKey.get(b.key)?.raw;
      preservedFiles.push(...preserveBoth(memBase, `undo-${mergeId}-${normKey(b.key)}`, cur, bakRaw));
    }
    return {
      ok: false,
      mergeId,
      blocked,
      preservedFiles,
      restored: [],
      preservedPostEdits,
      affectedSubsequentRefs: [],
      reason: "后改无法无损分离或备份不可用，已停下并保留双方（未改任何文件、未撤销关系）",
    };
  }

  const written = [];
  for (const p of plan) {
    const w = writeVerifiedText(p.abs, p.nextText, p.prevText);
    if (w?.ok !== true) {
      const rolledBack = rollbackWritten([...written, { abs: p.abs, prevText: p.prevText, ref: p.ref, key: p.key }]);
      return {
        ok: false,
        mergeId,
        reason: `撤销写入失败，已回滚本批已写文件：${w?.reason || ""}`,
        rolledBack,
        blocked: [],
        restored: [],
        preservedPostEdits,
        affectedSubsequentRefs: [],
      };
    }
    written.push({ abs: p.abs, prevText: p.prevText, ref: p.ref, key: p.key });
  }

  const fin = readMapStore(memBase, info);
  if (!fin.ok) {
    const rolledBack = rollbackWritten(written);
    return {
      ok: false,
      mergeId,
      corrupt: fin.corrupt === true,
      reason: `地图存储不可用，已回滚本批全部撤销写入：${fin.reason}`,
      rolledBack,
      blocked: [],
      restored: [],
      preservedPostEdits,
      affectedSubsequentRefs: [],
    };
  }
  const store = fin.store;
  const m2 = (store.merges || []).find((m) => m.id === mergeId);
  if (!m2 || m2.undoneAt) {
    const rolledBack = rollbackWritten(written);
    return {
      ok: false,
      mergeId,
      reason: "合并记录状态已变化，已回滚本批全部撤销写入",
      rolledBack,
      blocked: [],
      restored: [],
      preservedPostEdits,
      affectedSubsequentRefs: [],
    };
  }

  for (const r of store.relations || []) {
    if (r.id && r.id.startsWith(`rel_mrg_${mergeId}_`)) {
      r.active = false;
      r.invalidatedBy = `undo:${mergeId}`;
    }
  }

  // 列出在合并之后引用了规范卡或旧卡的后续条目（绝不替人猜归属 — M51）
  const involved = new Set([m2.canonicalKey, ...(m2.mergedKeys || [])].map(normKey));
  const keyRe = new RegExp(`(?<![A-Za-z0-9])(${[...involved].map(escapeRe).join("|")})(?![A-Za-z0-9])`, "gi");
  const affectedSubsequentRefs = [];
  for (const d of graph.docs || []) {
    const ownKey = normKey(originalKeyOfRef(d.ref));
    if (ownKey && involved.has(ownKey)) continue;
    const hits = [...new Set((String(d.text || "").match(keyRe) || []).map(normKey))].filter((k) => involved.has(k));
    if (hits.length) {
      affectedSubsequentRefs.push({
        scope: d.scope,
        ref: normRel(d.ref),
        referencedKeys: hits,
        note: "该后续引用涉及已拆开的条目，未自动猜归属，请人工或模型结合原文确认（M51）。",
      });
    }
  }
  for (const r of store.relations || []) {
    if (r.active === false) continue;
    if (r.id && r.id.startsWith(`rel_mrg_${mergeId}_`)) continue;
    const hits = [...new Set([r.fromCard, r.toCard].map(normKey).filter((k) => involved.has(k)))];
    if (hits.length) {
      affectedSubsequentRefs.push({
        scope: "store_relation",
        ref: normRel(r.evidenceRef || r.fromRef || r.toRef || ""),
        referencedKeys: hits,
        note: "已登记关系涉及已拆开的条目，未自动猜归属，请人工或模型结合原文确认（M51）。",
      });
    }
  }

  m2.undoneAt = stampSec(new Date());
  m2.undoneBy = by;
  m2.undoneReason = reason || "确认并非同一对象，撤回误合并";
  m2.affectedRefsAtUndo = affectedSubsequentRefs;
  const ws = writeMapStore(memBase, store, info);
  if (!ws.ok) {
    const rolledBack = rollbackWritten(written);
    return {
      ok: false,
      mergeId,
      reason: `地图存储写入失败，已回滚本批全部撤销写入：${ws.reason}`,
      storeWrite: storeWriteFailure(ws),
      rolledBack,
      blocked: [],
      restored: [],
      preservedPostEdits,
      affectedSubsequentRefs: [],
    };
  }

  const restoredAll = [
    ...(canonItem ? [{ key: canonItem.key, ref: canonItem.ref, mode: canonicalMode }] : []),
    ...restored,
  ];
  return {
    ok: true,
    mergeId,
    restored: restoredAll,
    preservedPostEdits,
    affectedSubsequentRefs,
    historyRecord: {
      mergedAt: m2.mergedAt,
      mergedBy: m2.by,
      mergedReason: m2.reason,
      undoneAt: m2.undoneAt,
      undoneBy: m2.undoneBy,
      undoneReason: m2.undoneReason,
    },
    wholeStoreRolledBack: false,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 离线只读总图 + 按问题分出的沿革页（M02 / M52 / M56 / M97）
// ═══════════════════════════════════════════════════════════════════════════

function safeWriteOfflineFile(memBase, rel, content, store, preservedHandEdits) {
  try {
    const loc = resolveMapPath(memBase, rel);
    if (!loc.ok) return { ok: false, reason: loc.reason };
    const existing = readTextSafe(loc.abs);
    const expectedHash = store.offlineHashes?.[rel];
    // M56：禁止在地图批注；但若检测到有人手改过离线地图文件，先保全副本并提示，不静默抹掉
    if (existing !== undefined && expectedHash && sha256Hex(existing) !== expectedHash) {
      const bakName = `${Date.now()}-${path.basename(rel)}`;
      const bakLoc = resolveMapPath(memBase, `${MAP_HAND_EDITED_DIR}/${bakName}`);
      if (bakLoc.ok) {
        ensureDir(path.dirname(bakLoc.abs));
        writeFileAtomic(bakLoc.abs, existing);
        preservedHandEdits.push({
          rel,
          backupRel: bakLoc.rel,
          reason: "检测到离线地图文档曾被手动修改（地图文档只读、禁止直接批注），已保全副本后再刷新（M56）。",
        });
      }
    }
    ensureDir(path.dirname(loc.abs));
    const w = writeFileAtomic(loc.abs, content);
    if (w?.ok !== true) return { ok: false, reason: w?.reason || `写入 ${rel} 失败` };
    if (!store.offlineHashes || typeof store.offlineHashes !== "object") store.offlineHashes = {};
    store.offlineHashes[rel] = sha256Hex(content);
    return { ok: true, rel, abs: loc.abs };
  } catch (e) {
    // 写失败必须如实报告，绝不能让整份离线地图「看起来成功」
    return { ok: false, reason: `写入 ${rel} 异常：${e?.code || e?.message || e}` };
  }
}

export function renderOfflineMemoryMap(info, opts = {}) {
  const graph = opts.graph || buildMemoryMapGraph(info, opts);
  if (!graph || graph.ok === false) return graph;
  const overview = buildMapOverview(info, { graph });
  const memBase = graph.memoryBase;
  const store = graph.store;
  const preservedHandEdits = [];
  const writtenFiles = [];
  const failedFiles = [];
  const threadEntries = [];

  // 1. 先写每条问题主线页（**不截断**：总图里列出的每一页都必须真实存在，否则就是死链）
  for (const t of graph.threads) {
    const fileName = safeThreadFileName(t.id);
    const rel = `${MAP_THREADS_DIR}/${fileName}.md`;
    const {noticeText} = lookupRuleNotes(info,{graph,cardKey:t.subjectCard,text:t.subjectCard ? '' : (t.items || []).map(it=>it.cardKey || '').join(' ')});
    const core = new Set(t.coreRelations || []);
    const tLines = [
      `# 问题沿革 · ${t.title}`,
      "",
      OFFLINE_READONLY_BANNER,
      `- 只读快照：${graph.version} · 读取：${graph.readAt} · 跨端变更后请重新生成`,
      `- 主线 ID：\`${t.id}\` · 状态：\`${t.status || "active"}\` · 来源：\`${t.source}\``,
      ...(noticeText ? ['',noticeText,''] : []),
      ...(t.subjectCard ? [`- 演变主体：\`${t.subjectCard}\``] : []),
      ...(t.partial ? [`- ⚠️ 本页只收了效力变更链，其余 ${t.omittedCount} 条邻居未展开（避免主线变成大组）。`] : []),
      ...(t.aliases?.length ? [`- 已知别称：${t.aliases.map((a) => a.name || a).join(" / ")}`] : []),
      ...(t.summary ? ["", `> 摘要：${t.summary}`] : []),
      "",
      "## 相关原件与句段定位",
      ...(t.items || []).map(
        (it) =>
          `- ${it.cardKey ? `\`${it.cardKey}\` ` : ""}${it.title || it.ref}（生效：${it.effectiveAt || '未知'} · 记录：${it.recordedAt || '未知'} · 状态：${it.status || "source"} · 地址：\`${it.address || it.ref}\`）`
      ),
      "",
      "## 演变关系与修订记录",
      ...((t.relations || []).length
        ? t.relations.map(
            (r) =>
              `- ${core.has(r) ? '核心转折' : '关联阅读'} · \`${r.fromCard || r.fromRef}\` —[${r.kind} · ${r.source}${r.rangeKnown === false ? " · 范围不明" : ""}${r.confirmed === true ? "" : " · **候选待核（未确认不得判有效）**"}]→ \`${r.toCard || r.toRef}\`：${r.scopeNote || r.evidenceSnippet || ""}${
                r.effectiveAt
                  ? `（${r.confirmed ? '生效' : '候选日期'}：${r.effectiveAt}${r.recordedAt && r.recordedAt !== r.effectiveAt ? `，补记：${r.recordedAt}` : ""}）`
                  : `（生效日期未写明，记录：${r.recordedAt || '未知'}，不得用补记日顶替）`
              }${r.evidenceRef ? ` · 出处 \`${r.evidenceRef}${r.evidenceLine ? ":" + r.evidenceLine : ""}\`` : ""}`
          )
        : ["- 暂无显式演变关系。"]),
      "",
      "[返回总图](../MAP.md)",
      "",
    ];
    const wt = safeWriteOfflineFile(memBase, rel, tLines.join("\n"), store, preservedHandEdits);
    if (wt.ok) {
      writtenFiles.push(wt.rel);
      threadEntries.push({ thread: t, rel: wt.rel, fileName, noticeText });
    } else {
      failedFiles.push({ rel, reason: wt.reason || "写入失败", threadId: t.id });
    }
  }

  // 2. 再写总图 MAP.md —— 目录里只列**确实写成功**的主线页，绝不留死链
  const mapLines = [
    `# 大记忆地图总图 · ${path.basename(info.projectRoot || "project")}`,
    "",
    OFFLINE_READONLY_BANNER,
    `- 只读快照：${graph.version} · 读取：${graph.readAt} · 跨端变更后请重新生成`,
    `- 生成时间：${stampSec(new Date())}`,
    `- 项目标识：\`${graph.projectId || "未知"}\` · 记忆目录：\`${info.memoryRoot || "."}\``,
    `- 覆盖状态：${overview.coverage.complete ? "完整" : `存在 ${overview.coverage.gapCount} 处缺口`}（共 ${overview.coverage.files} 份 / ${overview.coverage.segments} 段）`,
    `- 语义整理进度：${overview.curation.processed}/${overview.curation.totalManageable}（${overview.curation.status}） · 未处理意见：${overview.counts.openOpinions} 条`,
    "",
    "## 正在做什么与最近变化",
    ...(overview.activeWork.length
      ? overview.activeWork.map((w) => `- [${w.status}] ${w.cardKey ? `\`${w.cardKey}\` ` : ""}${w.title}（\`${w.ref}\`）`)
      : ["- 当前无显式推进中事项。"]),
    "",
    "### 最近变动条目",
    ...(overview.recentChanges.length
      ? overview.recentChanges.map((c) => `- \`${c.cardKey}\` ${c.title} · ${c.status} · ${c.updated}${c.hasRevision ? " · ⚠️有后续修订" : ""}（\`${c.ref}\`）`)
      : ["- 暂无卡片记录。"]),
    "",
    "## 全部记忆类型分布",
    "| 类型 | 文件数 | 分段数 | 覆盖状态 |",
    "|---|---:|---:|---|",
    ...overview.typeDistribution.map((t) => `| \`${t.scope}\` | ${t.files} | ${t.segments} | ${t.complete ? "完整" : `缺口 ${t.gaps}`} |`),
    "",
    "## 问题演变主线目录",
    ...(threadEntries.length
      ? threadEntries.map(
          ({ thread: t, fileName, noticeText }) =>
            `- [${t.title}](./threads/${fileName}.md)（${(t.items || []).length} 条记录 · ${(t.relations || []).length} 条关系 · 状态：${t.pending ? '待核' : t.status || "active"}）${noticeText ? `\n  ${noticeText}` : ''}`
        )
      : ["- 暂无聚合的问题主线。"]),
    "",
  ];

  if (overview.coverage.gaps.length) {
    mapLines.push("## 覆盖缺口清单", ...overview.coverage.gaps.map((g) => `- ${g}`), "");
  }

  const wMap = safeWriteOfflineFile(memBase, MAP_DOC_REL, mapLines.join("\n"), store, preservedHandEdits);
  if (wMap.ok) writtenFiles.push(wMap.rel);
  else failedFiles.push({ rel: MAP_DOC_REL, reason: wMap.reason || "写入失败", threadId: null });

  writeMapStore(memBase, store, info);
  return {
    // ★ 有任何一页没写成就不是整体成功（复验 §三：121 条主线里有一页缺失却报成功）
    ok: failedFiles.length === 0,
    mapRel: MAP_DOC_REL,
    writtenCount: writtenFiles.length,
    threadPageCount: threadEntries.length,
    threadTotal: graph.threads.length,
    failedCount: failedFiles.length,
    failedFiles,
    writtenFiles: writtenFiles.slice(0, 50),
    preservedHandEdits,
    ...(failedFiles.length
      ? { reason: `有 ${failedFiles.length} 个离线文件写入失败，不能当作整体成功。` }
      : {}),
  };
}
