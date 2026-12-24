/**
 * memory-map-store.js —— 大记忆地图持久化存储层（纯叶子模块 · 零第三方依赖）
 *
 * 落盘目录：`<memoryBase>/_memory-map/`（随项目台账走，绝不修改工程文件 —— M98 / M99a）
 *   - `store.json`               主线、已证实关系、负面关联、自由笔记登记、合并与撤销记录、整理进度、离线文档校验
 *   - `opinions.json`            项目级共用意见暂存（DSH 插件页 + 记忆枢纽桌面控制台读写同一份 —— M57 / M66）
 *   - `audit.jsonl`              只追加运行与投递审计（送达与实际接续分开记；防自激循环 —— M95 / M103 / M104 / M108）
 *   - `MAP.md` & `threads/*.md`  离线只读总图与问题沿革页（严禁直接批注，手改先保全 —— M52 / M56 / M97）
 */
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { ensureDir, isUnderReal, readTextSafe, stampSec, writeFileAtomic } from "./base.js";
import { projectOf } from "./fingerprint.js";
import {
  MAP_LOCK_REL,
  MAP_ORIGIN_COMPAT_REL,
  MEMORY_MAP_DIR,
  forkProjectIdentity,
  isProtectedMemoryRef,
  normRel,
  readAuthoritativeManifest,
  readMapLockOwner,
  sha256Hex,
  verifyManifestMirrorState,
  withMapLock,
} from "./map-origin.js";

// ★ 共享底层（锁 / 清单 / 分家 / 兼容读取）统一从 map-origin.js 再导出，Core 端按同一契约实现。
export {
  MAP_LOCK_REL,
  MAP_ORIGIN_COMPAT_REL,
  MEMORY_MAP_DIR,
  forkProjectIdentity,
  isProtectedMemoryRef,
  normRel,
  originCompatAllows,
  originCompatAllowsRaw,
  planOriginFork,
  readAuthoritativeManifest,
  readMapLockOwner,
  readOriginCompat,
  readOriginCompatFromDisk,
  sha256Hex,
  syncManifestMirrorFile,
  verifyForkResult,
  verifyManifestMirrorState,
  withMapLock,
  writeAuthoritativeManifest,
} from "./map-origin.js";

// ★ `MEMORY_MAP_DIR` / `sha256Hex` / `normRel` 的**单一出处**是叶子模块 `map-origin.js`
//   （上面已 import 并再导出，导出名与语义逐字不变）。
export const MAP_STORE_REL = `${MEMORY_MAP_DIR}/store.json`;
export const MAP_OPINIONS_REL = `${MEMORY_MAP_DIR}/opinions.json`;
export const MAP_AUDIT_REL = `${MEMORY_MAP_DIR}/audit.jsonl`;
export const MAP_DOC_REL = `${MEMORY_MAP_DIR}/MAP.md`;
export const MAP_THREADS_DIR = `${MEMORY_MAP_DIR}/threads`;
export const MAP_HAND_EDITED_DIR = `${MEMORY_MAP_DIR}/_hand-edited-backups`;

export const MAP_RELATION_KINDS = Object.freeze([
  "revises",         // 明确修订（改决定：当时用 A，后来改为 B）
  "corrects_error",  // 纠正误记（当时记作 A，后核实实际为 B —— M41）
  "supersedes",      // 整卡/整条替代
  "revokes",         // 撤销/废止某项决定
  "extends",         // 沿用/补充条件或理由（不改变原效力）
  "same_origin",     // 共同依据/同源（仅展示来路，绝不推断替代 —— M24）
  "contradicts",     // 互相矛盾且尚未判定（先查原依据，仍不能判则并列未决 —— M43）
  "unrelated",       // 明确负面关联：阻止同一证据下再次错连（M55 / M58）
  "merged_into",     // 确认同一判断后合并指向规范条目（M37 / M38）
  "alias_of",        // 同一对象的历史别称与出处（M71）
]);

export const MAP_RELATION_SOURCES = Object.freeze([
  "structured_tag",       // 明确结构标记（如 [corrects:...] / supersedes）直接连
  "model_verified",       // 主模型结合原文证据确认
  "user_confirmed",       // 用户本人确认
  "user_oral_correction", // L4 原话明确改口但尚未建正式卡（M110）
]);

export const MAP_EFFECT_CHANGING_KINDS = new Set([
  "revises",
  "corrects_error",
  "supersedes",
  "revokes",
  "contradicts",
]);

export const MAP_AUDIT_STAGES = Object.freeze([
  "not_indexed",
  "not_retrieved",
  "retrieved",
  "filtered_out",
  "delivery_failed",
  "delivered_visibility_unknown",
  "fetched_original",
  "cited",
  "verified",
  "adoption_unknown",
]);

export function resolveMapPath(memBase, rel) {
  if (typeof memBase !== "string" || !memBase.trim()) return { ok: false, reason: "memBase 为空" };
  const clean = normRel(rel);
  if (!clean || clean.includes("..") || path.isAbsolute(clean)) {
    return { ok: false, reason: `非法相对路径：${rel}` };
  }
  const abs = path.resolve(memBase, clean);
  const guard = isUnderReal(memBase, abs);
  if (!guard.ok) return { ok: false, reason: `路径越出记忆目录：${rel}` };
  return { ok: true, abs, rel: clean };
}

/**
 * M29 / M34：判断对象是否为受保护只读原件（绝不允许整理/规范化改写原文）。
 */
export function isProtectedOriginal(ref, scope, store = null) {
  const cleanRef = normRel(ref);
  // ★ 受保护判据只有一个出处（map-origin.js），这里只补"自由笔记登记"这一条。
  if (isProtectedMemoryRef(cleanRef, scope)) return true;
  if (store && Array.isArray(store.registeredNotes)) {
    const reg = store.registeredNotes.find((n) => normRel(n.relPath) === cleanRef);
    if (reg) return reg.management !== "managed";
  }
  return false;
}

export function emptyMapStore(projectId = "", projectRoot = "") {
  const now = stampSec(new Date());
  return {
    schemaVersion: 1,
    projectId: projectId || "",
    createdAt: now,
    updatedAt: now,
    originAnchor: {
      projectId: projectId || "",
      firstSeenRoot: projectRoot ? path.resolve(projectRoot) : "",
      knownRoots: projectRoot
        ? [{ root: path.resolve(projectRoot), firstSeenAt: now, lastSeenAt: now, mode: "primary" }]
        : [],
    },
    registeredNotes: [],
    threads: [],
    relations: [],
    merges: [],
    curation: {
      status: "not_started",
      totalManageable: 0,
      processedKeys: [],
      batches: [],
      flaggedQuestions: [],
      skippedProtected: [],
      staleAfterExternalEdit: [],
      updatedAt: now,
    },
    offlineHashes: {},
  };
}

function normalizeStore(raw, projectId, projectRoot) {
  const base = emptyMapStore(projectId, projectRoot);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const out = {
    ...base,
    ...raw,
    schemaVersion: 1,
    projectId: raw.projectId || projectId || base.projectId,
    originAnchor: {
      ...(raw.originAnchor && typeof raw.originAnchor === "object" ? raw.originAnchor : {}),
      projectId: raw.originAnchor?.projectId || raw.projectId || projectId || "",
      firstSeenRoot: raw.originAnchor?.firstSeenRoot || (projectRoot ? path.resolve(projectRoot) : ""),
      knownRoots: Array.isArray(raw.originAnchor?.knownRoots) ? raw.originAnchor.knownRoots : base.originAnchor.knownRoots,
    },
    registeredNotes: Array.isArray(raw.registeredNotes) ? raw.registeredNotes : [],
    threads: Array.isArray(raw.threads) ? raw.threads : [],
    relations: Array.isArray(raw.relations) ? raw.relations : [],
    merges: Array.isArray(raw.merges) ? raw.merges : [],
    curation: {
      ...base.curation,
      ...(raw.curation && typeof raw.curation === "object" ? raw.curation : {}),
      processedKeys: Array.isArray(raw.curation?.processedKeys) ? raw.curation.processedKeys : [],
      batches: Array.isArray(raw.curation?.batches) ? raw.curation.batches : [],
      flaggedQuestions: Array.isArray(raw.curation?.flaggedQuestions) ? raw.curation.flaggedQuestions : [],
      skippedProtected: Array.isArray(raw.curation?.skippedProtected) ? raw.curation.skippedProtected : [],
      staleAfterExternalEdit: Array.isArray(raw.curation?.staleAfterExternalEdit) ? raw.curation.staleAfterExternalEdit : [],
    },
    offlineHashes: raw.offlineHashes && typeof raw.offlineHashes === "object" ? raw.offlineHashes : {},
  };
  return out;
}

/**
 * 写事务统一用"有限等待"的锁：并发写者排队而不是失败（不丢更新），
 * 等待预算用完仍拿不到才如实报 busy（绝不按时间抢锁）。
 */
const LOCK_WAIT = Object.freeze({ waitMs: 5000, retryMs: 20 });
function locked(memBase, fn) {
  return withMapLock(memBase, fn, LOCK_WAIT);
}

/** 读到的 store 对象 → 读取凭据（CAS 用）。克隆后的对象没有凭据，退回"本进程最后见过的磁盘值"。 */
const readTokens = new WeakMap();/** 本进程对每个地图文件的"最后见过的磁盘 sha256"（null = 当时不存在）。 */
const lastSeen = new Map();

/**
 * 区分磁盘四态：missing / unreadable / unsafe（链接或非普通文件）/ present。
 * ★ 复验 P0：「损坏 / 读不出」绝不能被当成"空库"再写回去。
 */
function diskState(abs) {
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return { state: "missing" };
  }
  if (st.isSymbolicLink()) return { state: "unsafe", reason: "地图存储文件是符号链接，拒绝读写" };
  if (!st.isFile()) return { state: "unsafe", reason: "地图存储路径不是普通文件，拒绝读写" };
  const text = readTextSafe(abs);
  if (text === undefined) return { state: "unreadable", reason: "地图存储文件存在但无法读取" };
  return { state: "present", text, sha256: sha256Hex(text) };
}

/** 测试与诊断用：清掉本进程的读取凭据。 */
export function clearMapReadTokens() {
  lastSeen.clear();
}

export function readMapStore(memBase, info = {}) {
  const pid = info?.manifest?.projectId || (info?.projectRoot ? projectOf(info.projectRoot) : "") || "";
  const root = info?.projectRoot || "";
  const loc = resolveMapPath(memBase, MAP_STORE_REL);
  if (!loc.ok) return { ok: false, reason: loc.reason, store: emptyMapStore(pid, root), storeIsFallback: true };
  const disk = diskState(loc.abs);
  // ① 首次不存在 —— 唯一允许"当空库"的情况
  if (disk.state === "missing") {
    const store = emptyMapStore(pid, root);
    readTokens.set(store, { abs: loc.abs, sha256: null });
    lastSeen.set(loc.abs, null);
    return { ok: true, exists: false, abs: loc.abs, store };
  }
  // ② 存在但读不出 / 是链接 / 不是普通文件 —— 异常保全原件，绝不当空库
  if (disk.state !== "present") {
    const store = emptyMapStore(pid, root);
    readTokens.set(store, { abs: loc.abs, corrupt: true, reason: disk.reason });
    return { ok: false, exists: true, abs: loc.abs, unreadable: true, corrupt: true, reason: disk.reason, store, storeIsFallback: true };
  }
  // ③ 存在且可读但 JSON 损坏 —— 同样保全原件、停止写入
  let parsed;
  try {
    parsed = JSON.parse(disk.text);
  } catch (e) {
    const store = emptyMapStore(pid, root);
    const reason = `地图存储 JSON 损坏：${e.message}`;
    readTokens.set(store, { abs: loc.abs, corrupt: true, reason });
    return { ok: false, exists: true, abs: loc.abs, corrupt: true, reason, store, storeIsFallback: true, sha256: disk.sha256 };
  }
  const store = normalizeStore(parsed, pid, root);
  readTokens.set(store, { abs: loc.abs, sha256: disk.sha256 });
  lastSeen.set(loc.abs, disk.sha256);
  return { ok: true, exists: true, abs: loc.abs, store, sha256: disk.sha256 };
}

export function writeMapStore(memBase, store, info = {}, opts = {}) {
  const loc = resolveMapPath(memBase, MAP_STORE_REL);
  if (!loc.ok) return { ok: false, reason: loc.reason };
  const pid = store.projectId || info?.manifest?.projectId || (info?.projectRoot ? projectOf(info.projectRoot) : "") || "";
  return locked(memBase, () => {
    const disk = diskState(loc.abs);
    if (disk.state === "unsafe" || disk.state === "unreadable") {
      return { ok: false, corrupt: true, reason: `${disk.reason}；原件已保全，拒绝覆盖` };
    }
    if (disk.state === "present") {
      try {
        JSON.parse(disk.text);
      } catch {
        return { ok: false, corrupt: true, reason: "磁盘上的地图存储已损坏，拒绝覆盖（原件保全，请先人工核对）" };
      }
    }
    // ★ CAS：只允许覆盖"本进程读过、且此后没人改过"的那一份
    const token = opts.token ?? readTokens.get(store) ??
      (lastSeen.has(loc.abs) ? { abs: loc.abs, sha256: lastSeen.get(loc.abs) } : undefined);
    if (token === undefined) {
      if (disk.state === "present") {
        return { ok: false, unverified: true, reason: "未在本进程读取过地图存储，拒绝覆盖（请先 readMapStore）" };
      }
    } else {
      const expected = token.corrupt === true ? "__corrupt__" : token.sha256 ?? null;
      const actual = disk.state === "present" ? disk.sha256 : null;
      if (expected !== actual) {
        return {
          ok: false,
          stale: true,
          reason: token.corrupt === true
            ? "地图存储读取失败/损坏，拒绝把空库写回去（原件保全）"
            : "地图存储在读取之后已被改动，拒绝覆盖（请回读重试）",
          expected,
          actual,
        };
      }
    }
    const next = normalizeStore(store, pid, info?.projectRoot || "");
    next.updatedAt = stampSec(new Date());
    const manifestId = info?.manifest?.projectId || (info?.projectRoot ? projectOf(info.projectRoot) : "") || "";
    if (
      manifestId && next.projectId &&
      String(manifestId).toLowerCase() !== String(next.projectId).toLowerCase() &&
      opts.allowIdentityMismatch !== true
    ) {
      return {
        ok: false,
        identityDrift: true,
        reason: `地图 projectId=${next.projectId} 与清单 ${manifestId} 不一致，拒绝写入（身份必须两端同一个）`,
      };
    }
    try {
      ensureDir(path.dirname(loc.abs));
      const text = JSON.stringify(next, null, 2) + "\n";
      const w = writeFileAtomic(loc.abs, text);
      if (w?.ok !== true) return { ok: false, reason: w?.reason || "写入 store.json 失败" };
      const sha = sha256Hex(text);
      lastSeen.set(loc.abs, sha);
      readTokens.set(next, { abs: loc.abs, sha256: sha });
      // ★ 调用方手里的那个对象也要更新凭据：否则"同一个对象连写两次"会被自己的第一次写入判成 stale
      if (store && typeof store === "object") readTokens.set(store, { abs: loc.abs, sha256: sha });
      return { ok: true, abs: loc.abs, rel: loc.rel, store: next, sha256: sha };
    } catch (e) {
      return { ok: false, reason: String(e?.message || e) };
    }
  });
}

function normRootKey(p) {
  const resolved = path.resolve(String(p || ""));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * M98a：检测同 projectId 是否在多个目录同时活动。
 * 返回冲突提醒，但不擅自合并或改写工程文件。
 */
export function checkProjectOriginConflict(projectRoot, memBase, info = {}) {
  const res = readMapStore(memBase, info);
  if (!res.ok) {
    return { ok: false, conflict: false, reason: res.reason, corrupt: res.corrupt === true, unreadable: res.unreadable === true };
  }
  const store = res.store;
  // ★ 身份一致性：地图 ID 必须与清单 ID 是同一个（复验 M98a/M99a：只换地图 ID 不算分开）
  const man = projectRoot ? readAuthoritativeManifest(projectRoot) : { ok: true, exists: false };
  const manifestProjectId = man.ok && man.exists ? String(man.manifest.projectId || "") : "";
  const manifestMirror = man.ok && man.exists ? verifyManifestMirrorState(projectRoot, man.manifest, man.text, man.fileName) : { state: "unknown" };
  const identityDrift = Boolean(
    manifestProjectId && store.projectId &&
    manifestProjectId.toLowerCase() !== String(store.projectId).toLowerCase()
  );
  const base = {
    ok: true,
    projectId: store.projectId,
    manifestProjectId,
    manifestMirror: manifestMirror.state,
    identityDrift,
    knownRoots: store.originAnchor.knownRoots,
  };
  if (identityDrift) {
    return { ...base, conflict: false, reason: `地图 projectId=${store.projectId} 与清单 ${manifestProjectId} 不一致，需先人工核对` };
  }
  if (!projectRoot) return { ...base, conflict: false };
  const curKey = normRootKey(projectRoot);
  const known = store.originAnchor.knownRoots || [];
  if (known.length === 0) {
    return { ...base, conflict: false, knownRoots: [] };
  }
  const matched = known.find((r) => normRootKey(r.root) === curKey);
  if (matched) {
    return { ...base, conflict: false, mode: matched.mode || "primary" };
  }
  // 检查旧目录是否仍存在（若旧目录不存在，多为搬家；若仍存在且同项目 ID，更可能是复制副本）
  const alivePrevious = known.filter((r) => {
    try { return fs.existsSync(r.root); } catch { return false; }
  });
  return {
    ok: true,
    conflict: true,
    projectId: store.projectId,
    currentRoot: path.resolve(projectRoot),
    previousRoots: known,
    likelyMoved: alivePrevious.length === 0,
    choices: [
      { mode: "branch", label: "同项目分支（保留来源，按分支/位置区分证据）" },
      { mode: "independent_copy", label: "独立副本（保留来历，生成独立项目标识并分开演进）" },
      { mode: "moved", label: "项目搬家（更新主目录地址，延续原有项目身份）" },
    ],
    prompt: "检测到相同的项目标识出现在新的目录位置。请明确选择：同项目分支、独立副本，还是项目搬家（未确认前不自动合并进展）。",
  };
}

export function resolveOriginConflict(projectRoot, memBase, info, mode) {
  if (!["branch", "independent_copy", "moved"].includes(mode)) {
    return { ok: false, reason: "mode 必须是 branch、independent_copy 或 moved" };
  }
  if (typeof projectRoot !== "string" || projectRoot === "") {
    return { ok: false, reason: "projectRoot 为空，无法确认台账身份" };
  }
  return locked(memBase, () => {
    const read = readMapStore(memBase, info);
    if (!read.ok) {
      return { ok: false, reason: `地图存储不可用：${read.reason}`, corrupt: read.corrupt === true, unreadable: read.unreadable === true };
    }
    const man = readAuthoritativeManifest(projectRoot);
    if (!man.ok) {
      return { ok: false, reason: `权威清单不可用：${man.reason}`, corrupt: man.corrupt === true, unreadable: man.unreadable === true };
    }
    if (!man.exists) return { ok: false, reason: "项目根没有权威清单，无法确认台账身份" };
    const manifestId = String(man.manifest.projectId || "");
    const store = read.store;
    const storeId = String(store.projectId || "");
    if (manifestId && storeId && manifestId.toLowerCase() !== storeId.toLowerCase()) {
      return {
        ok: false,
        identityDrift: true,
        reason: `地图 projectId=${storeId} 与清单 ${manifestId} 已不一致，先人工核对再决定`,
      };
    }
    const now = stampSec(new Date());
    const absRoot = path.resolve(projectRoot);
    const curKey = normRootKey(absRoot);
    const known = [...(store.originAnchor.knownRoots || [])];

    if (mode === "independent_copy") {
      // ★ M98a：独立副本必须**台账身份真的分开** —— 清单、清单镜像、现役可管理条目、
      //   地图存储一起换；封存/受保护原件逐字不动，只登记同源 + 逐文件版本绑定的兼容读取凭据。
      const prevId = manifestId || storeId;
      if (!/^[0-9a-f]{16}$/i.test(prevId)) {
        return { ok: false, reason: `缺少合法的 16 位项目标识（清单 ${manifestId || "空"} / 地图 ${storeId || "空"}）` };
      }
      const nextId = createHash("sha256").update(`${prevId}:${absRoot}:${now}`).digest("hex").slice(0, 16);
      const prevText = readTextSafe(read.abs) ?? "";
      const nextStore = {
        ...store,
        projectId: nextId,
        originAnchor: {
          ...store.originAnchor,
          projectId: nextId,
          forkedFromProjectId: prevId,
          forkedAt: now,
          knownRoots: [{ root: absRoot, firstSeenAt: now, lastSeenAt: now, mode: "independent_copy" }],
        },
      };
      const forked = forkProjectIdentity({
        projectRoot,
        memBase,
        nextProjectId: nextId,
        prevProjectId: prevId,
        now,
        registeredNotes: store.registeredNotes,
        extras: {
          commit: () =>
            writeMapStore(
              memBase,
              nextStore,
              { ...info, manifest: { ...(info?.manifest ?? {}), projectId: nextId } },
              { allowIdentityMismatch: true }
            ),
          rollback: () => {
            const w = writeFileAtomic(read.abs, prevText);
            if (w?.ok !== true) return { ok: false, reason: w?.reason || "回滚写入失败" };
            lastSeen.set(read.abs, sha256Hex(prevText));
            return { ok: true };
          },
        },
      });
      if (!forked.ok) return { ...forked, mode };
      const after = readMapStore(memBase, { ...info, manifest: { ...(info?.manifest ?? {}), projectId: nextId } });
      if (!after.ok || String(after.store.projectId || "").toLowerCase() !== nextId.toLowerCase()) {
        return { ok: false, mode, reason: "分家后地图存储标识复核失败", backupRel: forked.backupRel };
      }
      return { ...forked, ok: true, mode, store: after.store };
    }

    if (mode === "moved") {
      for (const item of known) {
        if (item.mode === "primary") item.mode = "moved_from";
      }
      const existing = known.find((r) => normRootKey(r.root) === curKey);
      if (existing) { existing.mode = "primary"; existing.lastSeenAt = now; }
      else known.push({ root: absRoot, firstSeenAt: now, lastSeenAt: now, mode: "primary" });
    } else {
      const existing = known.find((r) => normRootKey(r.root) === curKey);
      if (existing) { existing.mode = "branch"; existing.lastSeenAt = now; }
      else known.push({ root: absRoot, firstSeenAt: now, lastSeenAt: now, mode: "branch" });
    }
    store.originAnchor.knownRoots = known;
    const w = writeMapStore(memBase, store, info);
    if (!w.ok) return { ...w, mode };
    return { ...w, mode };
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// 项目级共用意见暂存（M56 / M57 / M61–M70）
// DSH 插件看板 + 记忆枢纽桌面控制台读写同一份 `<memoryBase>/_memory-map/opinions.json`
// ═══════════════════════════════════════════════════════════════════════════

export function readOpinions(memBase) {
  const loc = resolveMapPath(memBase, MAP_OPINIONS_REL);
  if (!loc.ok) return { ok: false, reason: loc.reason, opinions: [] };
  const disk = diskState(loc.abs);
  if (disk.state === "missing") return { ok: true, exists: false, abs: loc.abs, opinions: [] };
  // ★ 存在但读不出 / 是链接 ⇒ 异常保全原件，绝不当"没有意见"
  if (disk.state !== "present") {
    return { ok: false, exists: true, abs: loc.abs, unreadable: true, corrupt: true, reason: disk.reason, opinions: [] };
  }
  try {
    const parsed = JSON.parse(disk.text);
    const list = Array.isArray(parsed?.opinions) ? parsed.opinions : Array.isArray(parsed) ? parsed : [];
    return { ok: true, exists: true, abs: loc.abs, opinions: list, sha256: disk.sha256 };
  } catch (e) {
    return { ok: false, exists: true, abs: loc.abs, corrupt: true, reason: `意见暂存 JSON 损坏：${e.message}`, opinions: [] };
  }
}

function writeOpinionsList(memBase, opinions, projectId = "") {
  const loc = resolveMapPath(memBase, MAP_OPINIONS_REL);
  if (!loc.ok) return { ok: false, reason: loc.reason };
  // ★ 损坏 / 读不出时绝不覆盖（否则等于把已有意见清空）
  const disk = diskState(loc.abs);
  if (disk.state === "unsafe" || disk.state === "unreadable") {
    return { ok: false, corrupt: true, reason: `${disk.reason}；原件已保全，拒绝覆盖` };
  }
  if (disk.state === "present") {
    try {
      JSON.parse(disk.text);
    } catch {
      return { ok: false, corrupt: true, reason: "磁盘上的意见暂存已损坏，拒绝覆盖（原件保全）" };
    }
  }
  const payload = {
    schemaVersion: 1,
    projectId: projectId || "",
    updatedAt: stampSec(new Date()),
    opinions,
  };
  try {
    ensureDir(path.dirname(loc.abs));
    const w = writeFileAtomic(loc.abs, JSON.stringify(payload, null, 2) + "\n");
    if (w?.ok !== true) return { ok: false, reason: w?.reason || "写入 opinions.json 失败" };
    return { ok: true, abs: loc.abs, rel: loc.rel, count: opinions.length };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e) };
  }
}

/**
 * M62 / M69：新增一条暂存意见。选项目即可提交，具体对象与会话均允许为空。
 */
export function addOpinion(memBase, info = {}, input = {}) {
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!text) return { ok: false, reason: "意见内容不能为空。" };
  if (text.length > 8000) return { ok: false, reason: "单条意见超过 8000 字上限。" };
  // ★ 整个"读 → 改 → 写"包在跨进程锁里（并发下不丢意见）
  return locked(memBase, () => {
  const cur = readOpinions(memBase);
  if (!cur.ok) return cur;
  const pid = info?.manifest?.projectId || (info?.projectRoot ? projectOf(info.projectRoot) : "") || "";
  const item = {
    id: `op_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
    projectId: pid,
    text,
    createdAt: stampSec(new Date()),
    sourceSurface: typeof input.sourceSurface === "string" && input.sourceSurface.trim() ? input.sourceSurface.trim() : "tool",
    targetRef: typeof input.targetRef === "string" && input.targetRef.trim() ? normRel(input.targetRef) : null,
    targetCard: typeof input.targetCard === "string" && input.targetCard.trim() ? input.targetCard.trim() : null,
    selectedText: typeof input.selectedText === "string" && input.selectedText.trim() ? input.selectedText.trim().slice(0, 1200) : null,
    page: typeof input.page === "string" && input.page.trim() ? input.page.trim().slice(0, 200) : null,
    sessionId: typeof input.sessionId === "string" && input.sessionId.trim() ? input.sessionId.trim().slice(0, 120) : null,
    returnLocation: typeof input.returnLocation === "string" && input.returnLocation.trim() ? input.returnLocation.trim().slice(0, 300) : null,
    targetVersion: typeof input.targetVersion === "string" && input.targetVersion.trim() ? input.targetVersion.trim().slice(0, 80) : null,
    contextSnippet: typeof input.contextSnippet === "string" && input.contextSnippet.trim() ? input.contextSnippet.trim().slice(0, 600) : null,
    status: "open",
    resolution: null,
  };
  const next = [...cur.opinions, item];
  const w = writeOpinionsList(memBase, next, pid);
  if (!w.ok) return w;
  return { ok: true, opinion: item, total: next.length };
  });
}

/**
 * M65：模型向用户询问并得到明确答复后，结束该条意见并保留问答与对应关系。
 */
export function resolveOpinion(memBase, info = {}, id, resolution = {}) {
  return locked(memBase, () => {
  const cur = readOpinions(memBase);
  if (!cur.ok) return cur;
  const idx = cur.opinions.findIndex((o) => o.id === id);
  if (idx < 0) return { ok: false, reason: `未找到意见：${id}` };
  const status = resolution.status === "dismissed" ? "dismissed" : "resolved";
  const updated = {
    ...cur.opinions[idx],
    status,
    resolution: {
      answeredAt: stampSec(new Date()),
      userReply: typeof resolution.userReply === "string" ? resolution.userReply.trim().slice(0, 4000) : "",
      actionTaken: typeof resolution.actionTaken === "string" ? resolution.actionTaken.trim().slice(0, 1000) : "",
      appliedTargets: Array.isArray(resolution.appliedTargets) ? resolution.appliedTargets.map(normRel).filter(Boolean) : [],
      sessionId: typeof resolution.sessionId === "string" ? resolution.sessionId : null,
    },
  };
  const next = cur.opinions.slice();
  next[idx] = updated;
  const pid = info?.manifest?.projectId || cur.opinions[idx].projectId || "";
  const w = writeOpinionsList(memBase, next, pid);
  if (!w.ok) return w;
  return { ok: true, opinion: updated };
  });
}

export function deleteOpinion(memBase, info = {}, id) {
  return locked(memBase, () => {
  const cur = readOpinions(memBase);
  if (!cur.ok) return cur;
  const next = cur.opinions.filter((o) => o.id !== id);
  if (next.length === cur.opinions.length) return { ok: false, reason: `未找到意见：${id}` };
  const pid = info?.manifest?.projectId || "";
  const w = writeOpinionsList(memBase, next, pid);
  if (!w.ok) return w;
  return { ok: true, deleted: id, remaining: next.length };
  });
}

/**
 * M64 / M67：找出与某对象或查询相关的未处理意见（只供展示/静默透出，不触发主动提问）。
 */
export function findOpenOpinionsFor(memBase, { ref = "", cardKey = "", query = "" } = {}) {
  const cur = readOpinions(memBase);
  if (!cur.ok || !cur.opinions.length) return [];
  const cleanRef = normRel(ref).toLowerCase();
  const cleanCard = String(cardKey || "").trim().toLowerCase();
  const q = String(query || "").trim().toLowerCase();
  return cur.opinions.filter((o) => {
    if (o.status !== "open") return false;
    if (cleanCard && o.targetCard && o.targetCard.toLowerCase() === cleanCard) return true;
    if (cleanRef && o.targetRef && normRel(o.targetRef).toLowerCase() === cleanRef) return true;
    if (cleanCard && o.targetRef && normRel(o.targetRef).toLowerCase().includes(cleanCard)) return true;
    if (q && q.length >= 2) {
      const hay = `${o.text || ""} ${o.selectedText || ""} ${o.targetCard || ""} ${o.targetRef || ""}`.toLowerCase();
      if (hay.includes(q)) return true;
    }
    return false;
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// 运行与投递审计（M95 / M99a / M103 / M104 / M105 / M108）
// ═══════════════════════════════════════════════════════════════════════════

/**
 * M103 / M104：只追加审计行。
 * ★ 防无限循环硬守卫：当 opts.isAuditQuery === true 或 entry.isAuditMeta === true 时绝不写入新审计。
 */
export function appendMapAudit(memBase, entry = {}, opts = {}) {
  if (opts?.isAuditQuery === true || entry?.isAuditMeta === true) {
    return { ok: true, skipped: true, reason: "audit-no-recursion" };
  }
  const loc = resolveMapPath(memBase, MAP_AUDIT_REL);
  if (!loc.ok) return { ok: false, reason: loc.reason };
  const tri = (v) => (v === true ? true : v === false ? false : null);
  const record = {
    id: entry.id || `aud_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
    at: entry.at || stampSec(new Date()),
    sessionId: entry.sessionId || null,
    kind: entry.kind || "retrieval_delivery", // retrieval_delivery | read_check | curation | outcome_update
    query: typeof entry.query === "string" ? entry.query.slice(0, 400) : "",
    scopes: Array.isArray(entry.scopes) ? entry.scopes : [],
    coverageComplete: entry.coverageComplete !== false,
    gapCount: Number.isFinite(entry.gapCount) ? entry.gapCount : 0,
    hits: Array.isArray(entry.hits) ? entry.hits.slice(0, 20) : [],
    excludedReasons: Array.isArray(entry.excludedReasons) ? entry.excludedReasons.slice(0, 20) : [],
    versions: entry.versions && typeof entry.versions === "object" ? entry.versions : {},
    projectId: typeof entry.projectId === "string" && entry.projectId.trim() ? entry.projectId.trim().slice(0, 64) : null,
    // ★ M95 / M103：构造、选中、投递、采用必须**分别**记录（复验：先记送达后筛掉 = 假阳性）
    constructed: tri(entry.constructed),
    selected: tri(entry.selected),
    model: typeof entry.model === "string" && entry.model.trim() ? entry.model.trim().slice(0, 120) : null,
    visibility: typeof entry.visibility === "string" && entry.visibility.trim() ? entry.visibility.trim().slice(0, 40) : "unknown",
    // M95 / M108：明确区分收录/找回/送达/可见/取读/采用，送达成功与接续成功分开记
    stage: MAP_AUDIT_STAGES.includes(entry.stage) ? entry.stage : "adoption_unknown",
    deliveryOk: entry.deliveryOk === true ? true : entry.deliveryOk === false ? false : null,
    continuationOk: entry.continuationOk === true ? true : entry.continuationOk === false ? false : null,
    adoption: entry.adoption || "unknown", // unknown | fetched | cited | verified
    note: typeof entry.note === "string" ? entry.note.slice(0, 500) : "",
  };
  return locked(memBase, () => {
    try {
      ensureDir(path.dirname(loc.abs));
      // ★ 尾部半截行保护：文件不以换行结尾时先补一个换行，绝不把新记录接在半截行后面
      let prefix = "";
      try {
        const st = fs.statSync(loc.abs);
        if (st.size > 0) {
          const fd = fs.openSync(loc.abs, "r");
          try {
            const buf = Buffer.alloc(1);
            fs.readSync(fd, buf, 0, 1, st.size - 1);
            if (buf[0] !== 0x0a) prefix = "\n";
          } finally {
            fs.closeSync(fd);
          }
        }
      } catch { /* 文件不存在 ⇒ 无需补 */ }
      fs.appendFileSync(loc.abs, prefix + JSON.stringify(record) + "\n", "utf8");
      return { ok: true, record, rel: loc.rel, repairedTail: prefix !== "" };
    } catch (e) {
      return { ok: false, reason: String(e?.message || e) };
    }
  });
}

/**
 * 读取审计记录（本调用本身标记为只读审计查询，绝不触发新审计 —— M104）。
 */
export function queryMapAudit(memBase, opts = {}) {
  const loc = resolveMapPath(memBase, MAP_AUDIT_REL);
  if (!loc.ok) return { ok: false, reason: loc.reason, records: [], total: 0, auditTriggered: false };
  const raw = readTextSafe(loc.abs);
  // ★ M104：空结果也必须显式标注"本查询不产生新审计"
  if (raw === undefined) {
    return { ok: true, rel: loc.rel, records: [], total: 0, returned: 0, badLines: 0, audited: false, auditTriggered: false };
  }
  const limit = Math.max(1, Math.min(200, Number(opts.limit) || 50));
  const targetRef = typeof opts.ref === "string" && opts.ref.trim() ? normRel(opts.ref).toLowerCase() : "";
  const targetSession = typeof opts.sessionId === "string" && opts.sessionId.trim() ? opts.sessionId.trim() : "";
  const targetStage = typeof opts.stage === "string" && opts.stage.trim() ? opts.stage.trim() : "";
  const onlyMismatch = opts.onlyDeliveryMismatch === true;

  const parsed = [];
  let badLines = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object") parsed.push(obj);
    } catch {
      badLines++;
    }
  }
  // 合并 outcome_update 事件到原审计记录的视图（只追加不改写原行）
  const outcomes = new Map();
  for (const r of parsed) {
    if (r.kind === "outcome_update" && r.targetAuditId) {
      const list = outcomes.get(r.targetAuditId);
      if (list) list.push(r);
      else outcomes.set(r.targetAuditId, [r]);
    }
  }
  const merged = parsed
    .filter((r) => r.kind !== "outcome_update")
    .map((r) => {
      const list = outcomes.get(r.id);
      const upd = list ? list[list.length - 1] : undefined;
      return upd
        ? {
            ...r,
            continuationOk: upd.continuationOk ?? r.continuationOk,
            adoption: upd.adoption || r.adoption,
            stage: upd.stage || r.stage,
            outcomeNote: upd.note || "",
            outcomeAt: upd.at,
            // ★ 更新只补它自己带的字段，绝不覆盖原记录的独立字段（constructed / selected / model / visibility / deliveryOk）
            outcomeUpdates: list.map((u) => ({
              id: u.id,
              at: u.at,
              continuationOk: u.continuationOk ?? null,
              adoption: u.adoption || "unknown",
              stage: u.stage ?? null,
              note: u.note || "",
            })),
          }
        : r;
    });

  const filtered = merged.filter((r) => {
    if (targetSession && r.sessionId !== targetSession) return false;
    if (targetStage && r.stage !== targetStage) return false;
    if (onlyMismatch && !(r.deliveryOk === true && r.continuationOk === false)) return false;
    if (targetRef) {
      const hitMatch = (r.hits || []).some((h) => String(h?.ref || h || "").toLowerCase().includes(targetRef));
      const exMatch = (r.excludedReasons || []).some((x) => String(x?.ref || x || "").toLowerCase().includes(targetRef));
      if (!hitMatch && !exMatch && !String(r.query || "").toLowerCase().includes(targetRef)) return false;
    }
    return true;
  });

  const sliced = filtered.slice(-limit).reverse();
  return {
    ok: true,
    rel: loc.rel,
    total: filtered.length,
    returned: sliced.length,
    badLines,
    records: sliced,
    // M104：显式标注本查询不产生新审计
    auditTriggered: false,
  };
}

/**
 * M108：分开登记实际接续/采用结果（追加 outcome_update 记录，绝不篡改历史行）。
 */
export function recordAuditOutcome(memBase, targetAuditId, { continuationOk, adoption, stage, note, sessionId } = {}) {
  if (!targetAuditId) return { ok: false, reason: "缺少 targetAuditId" };
  const loc = resolveMapPath(memBase, MAP_AUDIT_REL);
  if (!loc.ok) return { ok: false, reason: loc.reason };
  return locked(memBase, () => {
    // ★ 目标必须真实存在：不存在的审计号一律拒绝（否则会造出"更新丢失先前独立字段"的孤儿行）
    const raw = readTextSafe(loc.abs);
    if (raw === undefined) {
      return { ok: false, reason: `未找到审计记录：${targetAuditId}（审计文件不存在）` };
    }
    let found = false;
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && obj.id === targetAuditId && obj.kind !== "outcome_update") { found = true; break; }
      } catch { /* 坏行跳过，不因此放行 */ }
    }
    if (!found) {
      return { ok: false, reason: `未找到审计记录：${targetAuditId}（不写无目标的更新）` };
    }
    const record = {
      id: `aud_out_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
      at: stampSec(new Date()),
      kind: "outcome_update",
      targetAuditId,
      sessionId: sessionId || null,
      continuationOk: continuationOk === true ? true : continuationOk === false ? false : null,
      adoption: adoption || "unknown",
      stage: MAP_AUDIT_STAGES.includes(stage) ? stage : undefined,
      note: typeof note === "string" ? note.slice(0, 500) : "",
    };
    try {
      ensureDir(path.dirname(loc.abs));
      fs.appendFileSync(loc.abs, JSON.stringify(record) + "\n", "utf8");
      return { ok: true, record };
    } catch (e) {
      return { ok: false, reason: String(e?.message || e) };
    }
  });
}
