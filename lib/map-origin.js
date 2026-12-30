/**
 * map-origin.js —— 项目身份与地图存储的**共享底层**（纯叶子模块）
 *
 * ★ 依赖边界（Core 适配器要原样复制本文件，故必须守住）：
 *   只允许 `node:*` 内建 + `./base.js` + `./fingerprint.js`。
 *   **绝不** import 任何 partN / manifest-mirror / daemon-bridge / memory-map-store（否则成环）。
 *
 * 负责四件事：
 *   ① **跨进程写锁** `withMapLock()` —— 地图目录 `_memory-map/.write.lock`，
 *      `openSync(...,'wx')` 独占创建；**绝不按时间抢锁**（宁可报 busy 让人回读），
 *      只删自己令牌对应的锁文件（与 `work-storage.js#withWorkLock` 同一判据）。
 *   ② **清单读写 + 镜像同步**（根那份是唯一权威；先写根成功才碰镜像；镜像失败如实回报）。
 *   ③ **独立副本分家** `forkProjectIdentity()` —— M98a：换地图 ID 不算分开，
 *      必须让**清单身份、清单镜像、现役可管理条目**一起换；**封存/受保护原件逐字不动**，
 *      只登记"同源 + 逐文件版本绑定"的兼容读取凭据；任一步失败整体回滚。
 *   ④ **兼容读取判据** `originCompatAllows()` —— 只对"清单所载同源 + 逐文件 sha256 绑定 +
 *      指纹自洽（含自证位与内容校验位）"的未改写文件放行；**不放宽任何封印保护**。
 */
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { ensureDir, isAbsoluteAnywhere, isUnderReal, readTextSafe, stampSec, writeFileAtomic } from "./base.js";
import { applyFingerprint3, readFingerprint3, verifySeal } from "./fingerprint.js";

export const MEMORY_MAP_DIR = "_memory-map";
export const MAP_LOCK_REL = `${MEMORY_MAP_DIR}/.write.lock`;
export const MAP_ORIGIN_COMPAT_REL = `${MEMORY_MAP_DIR}/origin-compat.json`;
export const MAP_ORIGIN_BACKUP_DIR = `${MEMORY_MAP_DIR}/_origin-fork-backups`;

const MANIFEST_V4 = ".ledger-memory.json";
const MANIFEST_LEGACY = ".dsh-ledger.json";
const PROJECT_ID_RE = /^[0-9a-f]{16}$/i;

/** 受保护只读原件的 scope（与 `memory-map-store.js#isProtectedOriginal` 同一张表，单一出处）。 */
const PROTECTED_SCOPES = new Set([
  "principles",
  "logs",
  "log",
  "capsules",
  "archive",
  "stash",
  "handoff",
  "journal",
  "sessions",
  "docs",
  "code",
  "security",
]);

/** 现役可管理条目 —— 只有这些允许在分家时重签（M32a / M45）。 */
const RESIGN_KINDS = new Set(["active", "decisions", "lessons", "goals"]);

/** 扫描时永不进入的目录（备份与地图自身产物不属于记忆内容）。 */
const SKIP_DIRS = new Set(["_backup", MEMORY_MAP_DIR, ".git", "node_modules"]);

export function sha256Hex(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

export function normRel(p) {
  return String(p ?? "").replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
}

/**
 * M29 / M34：判断一个记忆引用是否为**受保护只读原件**（绝不允许整理 / 规范化 / 重签）。
 * ★ 单一出处：`memory-map-store.js#isProtectedOriginal` 也调用它（另加自由笔记登记判据）。
 */
export function isProtectedMemoryRef(ref, scope) {
  const cleanRef = normRel(ref);
  if (PROTECTED_SCOPES.has(scope)) return true;
  if (/(?:^|\/)_temporary-items(?:\/|$)/i.test(cleanRef)) return true;
  if (/(?:^|\/)PRINCIPLES\.md$/i.test(cleanRef)) return true;
  if (/^_?(?:ledger-log|ledger-archive|stash|handoff|work-items|backup|memory-map)\b/i.test(cleanRef)) return true;
  if (/^_backup\//i.test(cleanRef)) return true;
  return false;
}

// ═══════════════════════════════════════════════════════════════════════════
// ① 跨进程写锁
// ═══════════════════════════════════════════════════════════════════════════

/** 本进程内的重入深度（同一进程同一 memBase 允许嵌套加锁，避免自锁）。 */
const lockDepth = new Map();

function lockKey(memBase) {
  const abs = path.resolve(String(memBase || ""));
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

/** 同步睡眠（Atomics.wait，不忙等）。★ 单一出处：`map-curation.js` 也 import 它（不再各写一份）。 */
export function sleepSync(ms) {
  if (!(ms > 0)) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* 没有 SharedArrayBuffer 就退化为忙等上限 */
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin */ }
  }
}

/** 读锁文件里的持有者信息（诊断用；读不到返回 undefined）。 */
export function readMapLockOwner(memBase) {
  const abs = path.resolve(String(memBase || ""), MAP_LOCK_REL);
  const raw = readTextSafe(abs);
  if (raw === undefined) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : { raw: raw.slice(0, 200) };
  } catch {
    return { raw: raw.slice(0, 200), unparsable: true };
  }
}

/**
 * 同步跨进程互斥：整个"读 → 改 → 写"事务必须包在里面。
 *
 * @param {string} memBase 记忆目录
 * @param {() => any} fn 事务体（同步）
 * @param {{waitMs?:number, retryMs?:number}} [opts] waitMs>0 时在预算内重试（默认 0 = 立即报 busy）
 * @returns fn 的返回值；拿不到锁 ⇒ `{ok:false, busy:true, reason, lockFile, owner}`
 *          fn 抛错 ⇒ `{ok:false, reason}`（**不吞异常语义**，但保证锁一定释放）
 */
export function withMapLock(memBase, fn, opts = {}) {
  if (typeof memBase !== "string" || memBase.trim() === "") {
    return { ok: false, reason: "memBase 为空，无法加锁" };
  }
  const key = lockKey(memBase);
  const depth = lockDepth.get(key) ?? 0;
  if (depth > 0) {
    // 重入：本进程已持有 ⇒ 直接执行（外层负责释放）
    lockDepth.set(key, depth + 1);
    try {
      return fn();
    } finally {
      lockDepth.set(key, lockDepth.get(key) - 1);
    }
  }

  const lockAbs = path.resolve(memBase, MAP_LOCK_REL);
  const token = JSON.stringify({
    pid: process.pid,
    nonce: randomUUID(),
    since: new Date().toISOString(),
    host: process.env.COMPUTERNAME || process.env.HOSTNAME || "",
  });
  const waitMs = Number.isFinite(opts.waitMs) ? Math.max(0, Number(opts.waitMs)) : 0;
  const retryMs = Number.isFinite(opts.retryMs) ? Math.max(5, Number(opts.retryMs)) : 25;
  const deadline = Date.now() + waitMs;

  let fd;
  try {
    ensureDir(path.dirname(lockAbs));
  } catch (e) {
    return { ok: false, reason: `创建地图目录失败：${String(e?.message || e)}` };
  }

  for (;;) {
    try {
      fd = fs.openSync(lockAbs, "wx", 0o600);
      break;
    } catch (e) {
      if (e?.code !== "EEXIST") {
        return { ok: false, reason: `无法创建写锁：${String(e?.message || e)}` };
      }
      if (Date.now() >= deadline) {
        // ★ 绝不按时间抢锁：残锁必须由人核实后移走（与 work-storage 同判据）
        return {
          ok: false,
          busy: true,
          lockFile: lockAbs,
          owner: readMapLockOwner(memBase),
          reason:
            "同项目地图写锁正在使用，请回读重试；若宿主异常退出，核实 .write.lock 中进程已结束后再移走残锁。",
        };
      }
      sleepSync(retryMs);
    }
  }

  lockDepth.set(key, 1);
  try {
    try {
      fs.writeFileSync(fd, token, "utf8");
    } catch (e) {
      // 独占持有者：写令牌失败（ENOSPC 等）不能留下永久空锁
      try {
        const st = fs.fstatSync(fd);
        const again = fs.lstatSync(lockAbs);
        if (st.dev === again.dev && st.ino === again.ino) fs.unlinkSync(lockAbs);
      } catch { /* 清理失败不掩盖真因 */ }
      return { ok: false, reason: `写锁令牌写入失败：${String(e?.message || e)}` };
    }
    return fn();
  } catch (e) {
    return { ok: false, reason: String(e?.message || e), threw: true };
  } finally {
    lockDepth.set(key, 0);
    try {
      fs.closeSync(fd);
    } catch { /* 已关闭 */ }
    try {
      // 只删**自己**的锁：内容必须与令牌逐字相同
      if (readTextSafe(lockAbs) === token) fs.unlinkSync(lockAbs);
    } catch { /* 绝不删别人的锁 */ }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// ② 清单（根权威 + 记忆子目录镜像）
// ═══════════════════════════════════════════════════════════════════════════

export function detectManifestFileName(projectRoot) {
  if (typeof projectRoot !== "string" || projectRoot === "") return MANIFEST_LEGACY;
  try {
    if (fs.existsSync(path.join(projectRoot, MANIFEST_V4))) return MANIFEST_V4;
  } catch { /* 探查失败按旧名 */ }
  return MANIFEST_LEGACY;
}

/**
 * 读**权威清单**（项目根那份）。严格区分：不存在 / 存在但读不出 / JSON 损坏 / 缺必填字段。
 * @returns {{ok:boolean, exists:boolean, abs?:string, fileName?:string, text?:string,
 *            manifest?:object, corrupt?:boolean, unreadable?:boolean, reason?:string}}
 */
export function readAuthoritativeManifest(projectRoot) {
  if (typeof projectRoot !== "string" || projectRoot === "") {
    return { ok: false, exists: false, reason: "projectRoot 为空" };
  }
  const fileName = detectManifestFileName(projectRoot);
  const abs = path.join(projectRoot, fileName);
  let lstatOk = false;
  let isLink = false;
  try {
    const st = fs.lstatSync(abs);
    lstatOk = true;
    isLink = st.isSymbolicLink();
  } catch { lstatOk = false; }
  if (!lstatOk) return { ok: true, exists: false, abs, fileName };
  if (isLink) {
    return { ok: false, exists: true, abs, fileName, unreadable: true, reason: "清单文件是符号链接，拒绝读取" };
  }
  const text = readTextSafe(abs);
  if (text === undefined) {
    return { ok: false, exists: true, abs, fileName, unreadable: true, reason: "清单文件存在但无法读取" };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { ok: false, exists: true, abs, fileName, text, corrupt: true, reason: `清单 JSON 损坏：${String(e?.message || e)}` };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, exists: true, abs, fileName, text, corrupt: true, reason: "清单顶层不是对象" };
  }
  if (typeof parsed.active !== "string" || parsed.active === "") {
    return { ok: false, exists: true, abs, fileName, text, corrupt: true, reason: "清单缺少必填字段 active" };
  }
  return { ok: true, exists: true, abs, fileName, text, manifest: parsed };
}

/** 镜像该落在哪（V2 / 非法 memoryRoot ⇒ undefined）。 */
export function manifestMirrorAbs(projectRoot, manifest, fileName) {
  if (typeof projectRoot !== "string" || projectRoot === "") return undefined;
  const raw = typeof manifest?.memoryRoot === "string" ? manifest.memoryRoot.trim() : "";
  if (raw === "" || isAbsoluteAnywhere(raw)) return undefined;
  const norm = raw.replace(/\\/g, "/").replace(/^(?:\.\/+)+/, "").replace(/\/+$/, "");
  if (norm === "" || norm === ".") return undefined;
  if (norm.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return undefined;
  return path.join(projectRoot, ...norm.split("/"), fileName || detectManifestFileName(projectRoot));
}

function serializeManifest(manifest) {
  const clean = manifest && typeof manifest === "object" ? { ...manifest } : manifest;
  if (clean && typeof clean === "object") delete clean._manifestFile;
  return `${JSON.stringify(clean, null, 2)}\n`;
}

/**
 * 写权威清单并同步镜像（**先根后镜像，顺序不可颠倒**；镜像失败如实回报，不回滚根）。
 * @param {{expectText?:string|null}} [opts] expectText 给定时做 CAS（与磁盘现值逐字比较）
 */
export function writeAuthoritativeManifest(projectRoot, manifest, opts = {}) {
  const read = readAuthoritativeManifest(projectRoot);
  if (!read.ok) return { ok: false, reason: `权威清单不可用：${read.reason}`, corrupt: read.corrupt, unreadable: read.unreadable };
  if (opts.expectText !== undefined) {
    const cur = read.exists ? read.text : null;
    if (cur !== opts.expectText) {
      return { ok: false, stale: true, reason: "权威清单在读取之后已被改动，拒绝覆盖（请回读重试）" };
    }
  }
  const abs = read.exists ? read.abs : path.join(projectRoot, detectManifestFileName(projectRoot));
  const text = serializeManifest(manifest);
  try {
    if (fs.existsSync(abs) && fs.lstatSync(abs).isSymbolicLink()) {
      return { ok: false, reason: "拒绝写入：清单文件是符号链接" };
    }
  } catch { /* 交给写入路径 */ }
  if (!isUnderReal(projectRoot, abs).ok) {
    return { ok: false, reason: "拒绝写入：清单文件路径逃出了项目根" };
  }
  const w = writeFileAtomic(abs, text);
  if (w?.ok !== true) return { ok: false, reason: w?.reason || "写权威清单失败" };
  const mirror = syncManifestMirrorFile(projectRoot, manifest, text, read.fileName);
  return { ok: true, abs, fileName: read.fileName, text, mirror };
}

/** 同步镜像（幂等；**绝不抛**；越界 / 链接一律拒写并如实回报）。 */
export function syncManifestMirrorFile(projectRoot, manifest, text, fileName) {
  const target = manifestMirrorAbs(projectRoot, manifest, fileName);
  if (target === undefined) return { skipped: true, reason: "V2（清单里没有 memoryRoot）⇒ 没有镜像" };
  const chk = isUnderReal(projectRoot, target);
  if (chk.ok !== true) {
    return { skipped: false, path: target, created: false, changed: false, failed: `镜像目标越界（真实路径解析）：${chk.why}` };
  }
  try {
    if (
      (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) ||
      (fs.existsSync(path.dirname(target)) && fs.lstatSync(path.dirname(target)).isSymbolicLink())
    ) {
      return { skipped: false, path: target, created: false, changed: false, failed: "拒绝写入：镜像文件或其父目录是符号链接" };
    }
  } catch { /* 探查失败按可写处理，后续写入再判 */ }
  const body = typeof text === "string" && text !== "" ? text : serializeManifest(manifest);
  try {
    const prev = readTextSafe(target);
    const created = prev === undefined;
    if (prev === body) return { skipped: false, path: target, created: false, changed: false };
    ensureDir(path.dirname(target));
    const w = writeFileAtomic(target, body);
    if (w?.ok !== true) return { skipped: false, path: target, created, changed: false, failed: w?.reason || "写镜像失败" };
    return { skipped: false, path: target, created, changed: true };
  } catch (e) {
    return { skipped: false, path: target, created: false, changed: false, failed: String(e?.message || e) };
  }
}

/** 核对镜像与权威是否一致（只读，不修）。 */
export function verifyManifestMirrorState(projectRoot, manifest, text, fileName) {
  const target = manifestMirrorAbs(projectRoot, manifest, fileName);
  if (target === undefined) return { hasMirror: false, state: "v2" };
  const chk = isUnderReal(projectRoot, target);
  if (chk.ok !== true) return { hasMirror: false, path: target, state: "unsafe", detail: chk.why };
  const body = typeof text === "string" && text !== "" ? text : serializeManifest(manifest);
  const got = readTextSafe(target);
  if (got === undefined) {
    let exists = false;
    try { exists = fs.existsSync(target); } catch { exists = false; }
    return exists
      ? { hasMirror: true, path: target, state: "unreadable", detail: "文件存在但读不出内容" }
      : { hasMirror: false, path: target, state: "missing" };
  }
  if (got === body) return { hasMirror: true, path: target, state: "in-sync" };
  return { hasMirror: true, path: target, state: "stale", detail: `镜像 ${Buffer.byteLength(got)} B / 权威 ${Buffer.byteLength(body)} B` };
}

// ═══════════════════════════════════════════════════════════════════════════
// ③ 独立副本分家（M98a）
// ═══════════════════════════════════════════════════════════════════════════

function listMemoryFiles(memBase) {
  const out = [];
  const baseAbs = path.resolve(memBase);
  const walk = (dirAbs, relDir) => {
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const rel = relDir === "" ? ent.name : `${relDir}/${ent.name}`;
      if (ent.isSymbolicLink()) continue; // 链接一律不碰（不读不写不登记）
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(path.join(dirAbs, ent.name), rel);
        continue;
      }
      if (!ent.isFile()) continue;
      out.push({ rel, abs: path.join(dirAbs, ent.name) });
    }
  };
  walk(baseAbs, "");
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

const HAS_CARRIER_RE = /(?:dsh|ledger)-fp-(?:front|link)|<!--(?:dsh|ledger)-id:|<!--\s*(?:dsh-ledger|ledger-memory)-fp:/;

/**
 * 盘点分家影响面（**只读**）：谁重签、谁登记兼容凭据、谁必须原样不动并报给人。
 *
 * @param {{memBase:string, prevProjectId:string, nextProjectId:string,
 *          registeredNotes?:Array<{relPath:string, management?:string}>}} input
 */
export function planOriginFork(input) {
  const memBase = input?.memBase;
  const prev = String(input?.prevProjectId || "");
  const next = String(input?.nextProjectId || "");
  if (typeof memBase !== "string" || memBase.trim() === "") return { ok: false, reason: "memBase 为空" };
  if (!PROJECT_ID_RE.test(prev)) return { ok: false, reason: `旧项目标识非法：${prev}` };
  if (!PROJECT_ID_RE.test(next)) return { ok: false, reason: `新项目标识非法：${next}` };
  if (prev.toLowerCase() === next.toLowerCase()) return { ok: false, reason: "新旧项目标识相同，无需分家" };

  const notes = Array.isArray(input?.registeredNotes) ? input.registeredNotes : [];
  const resign = [];
  const bind = [];
  const flagged = [];
  const skipped = [];

  for (const f of listMemoryFiles(memBase)) {
    let raw;
    try {
      const st = fs.lstatSync(f.abs);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      raw = fs.readFileSync(f.abs, "utf8");
    } catch (e) {
      flagged.push({ rel: f.rel, reason: `不可读：${String(e?.message || e)}` });
      continue;
    }
    if (!HAS_CARRIER_RE.test(raw.slice(0, 4096))) {
      skipped.push({ rel: f.rel, reason: "无指纹载体（非身份文件）" });
      continue;
    }
    const fp = readFingerprint3(raw);
    if (!fp.ok) {
      if (fp.all || fp.corrupt) flagged.push({ rel: f.rel, reason: `指纹损坏或冲突：${fp.reason}` });
      else skipped.push({ rel: f.rel, reason: "无指纹载体" });
      continue;
    }
    const proj = String(fp.id?.project || "");
    if (proj.toLowerCase() === next.toLowerCase()) {
      skipped.push({ rel: f.rel, reason: "已是新项目标识" });
      continue;
    }
    if (proj.toLowerCase() !== prev.toLowerCase()) {
      flagged.push({ rel: f.rel, reason: `属于其它项目标识 ${proj}，与旧标识 ${prev} 不符` });
      continue;
    }
    const seal = fp.seal ? verifySeal(raw, fp) : { ok: true };
    if (!seal.ok) {
      flagged.push({ rel: f.rel, reason: `内容校验位不符（${seal.reason}）⇒ 原件已被改动，不重签也不登记` });
      continue;
    }
    const kind = typeof fp.id?.kind === "string" ? fp.id.kind : undefined;
    const reg = notes.find((n) => normRel(n?.relPath) === f.rel);
    const protectedRef =
      isProtectedMemoryRef(f.rel, kind) || (reg !== undefined && reg.management !== "managed");
    const entry = {
      rel: f.rel,
      abs: f.abs,
      kind: kind ?? null,
      key: typeof fp.id?.key === "string" ? fp.id.key : null,
      projectId: proj,
      sha256: sha256Hex(raw),
      size: Buffer.byteLength(raw),
    };
    if (protectedRef) {
      bind.push({ ...entry, scope: kind ?? "protected" });
      continue;
    }
    if (kind !== undefined && RESIGN_KINDS.has(kind) && entry.key !== null) {
      resign.push(entry);
      continue;
    }
    flagged.push({
      rel: f.rel,
      reason: `现役但不可自动重签（kind=${kind ?? "未知"}）⇒ 原样保留，需人工确认`,
    });
  }

  return { ok: true, prevProjectId: prev, nextProjectId: next, resign, bind, flagged, skipped };
}

function resignText(raw, entry, nextProjectId) {
  const stripped = applyFingerprint3(raw, undefined, { strip: true }).text;
  const isV4Brand = /^\uFEFF?---\r?\n[\s\S]*?ledger-fp-front:/m.test(raw);
  const next = applyFingerprint3(
    stripped,
    { kind: entry.kind, project: nextProjectId, key: entry.key },
    isV4Brand ? { brand: "v4" } : undefined
  ).text;
  const check = readFingerprint3(next);
  if (!check.ok) return { ok: false, reason: `重签后指纹不可读：${check.reason}` };
  if (String(check.id?.project || "").toLowerCase() !== nextProjectId.toLowerCase()) {
    return { ok: false, reason: "重签后项目标识不符" };
  }
  if (check.id?.kind !== entry.kind || check.id?.key !== entry.key) {
    return { ok: false, reason: "重签后身份（kind/key）漂移" };
  }
  if (!verifySeal(next, check).ok) return { ok: false, reason: "重签后内容校验位不自洽" };
  if (applyFingerprint3(next, undefined, { strip: true }).text !== stripped) {
    return { ok: false, reason: "重签后正文与原文不逐字一致" };
  }
  return { ok: true, text: next };
}

/**
 * 执行独立副本分家（**必须在 withMapLock 内调用**）。
 *
 * 事务顺序：备份 → 重签现役可管理条目 → 写权威清单（含 originCompat）→ 同步镜像
 *          → 调用方提交地图存储（extras.commit）→ 全面复核；任一步失败整体回滚。
 *
 * @param {{
 *   projectRoot:string, memBase:string, nextProjectId:string, prevProjectId?:string,
 *   registeredNotes?:Array, now?:string,
 *   extras?:{ commit:() => ({ok:boolean, reason?:string}), rollback:() => ({ok:boolean, reason?:string}) }
 * }} input
 */
export function forkProjectIdentity(input) {
  const projectRoot = input?.projectRoot;
  const memBase = input?.memBase;
  const nextId = String(input?.nextProjectId || "");
  if (typeof projectRoot !== "string" || projectRoot === "") return { ok: false, reason: "projectRoot 为空" };
  if (typeof memBase !== "string" || memBase === "") return { ok: false, reason: "memBase 为空" };
  if (!PROJECT_ID_RE.test(nextId)) return { ok: false, reason: `新项目标识非法：${nextId}` };
  if (!isUnderReal(projectRoot, memBase).ok) return { ok: false, reason: "记忆目录不在项目内" };

  const man = readAuthoritativeManifest(projectRoot);
  if (!man.ok) return { ok: false, reason: `权威清单不可用：${man.reason}`, corrupt: man.corrupt, unreadable: man.unreadable };
  if (!man.exists) return { ok: false, reason: "项目根没有权威清单，无法确认台账身份" };
  const manifest = man.manifest;
  const prevId = String(input?.prevProjectId || manifest.projectId || "");
  if (!PROJECT_ID_RE.test(prevId)) return { ok: false, reason: `清单缺少合法的 16 位 projectId（现为 ${manifest.projectId ?? "空"}）` };
  if (String(manifest.projectId).toLowerCase() !== prevId.toLowerCase()) {
    return { ok: false, identityDrift: true, reason: `清单 projectId=${manifest.projectId} 与待分家的旧标识 ${prevId} 不一致` };
  }
  if (prevId.toLowerCase() === nextId.toLowerCase()) return { ok: false, reason: "新旧项目标识相同" };

  const now = typeof input?.now === "string" && input.now !== "" ? input.now : stampSec(new Date());
  const plan = planOriginFork({
    memBase,
    prevProjectId: prevId,
    nextProjectId: nextId,
    registeredNotes: input?.registeredNotes,
  });
  if (!plan.ok) return plan;

  // ── 备份（分家可回滚的唯一依据；备份本身落在地图目录，不碰封存原件）──
  const backupRel = `${MAP_ORIGIN_BACKUP_DIR}/${now.replace(/[:\s]/g, "-")}-${randomUUID().slice(0, 8)}`;
  const backupAbs = path.resolve(memBase, backupRel);
  const backups = [];
  const restore = [];
  try {
    ensureDir(backupAbs);
  } catch (e) {
    return { ok: false, reason: `创建分家备份目录失败：${String(e?.message || e)}` };
  }
  const saveBackup = (rel, text) => {
    const abs = path.join(backupAbs, "files", rel);
    ensureDir(path.dirname(abs));
    fs.writeFileSync(abs, text, "utf8");
    backups.push({ rel, backupAbs: abs });
  };

  const mirrorBefore = (() => {
    const target = manifestMirrorAbs(projectRoot, manifest, man.fileName);
    if (target === undefined) return { state: "v2" };
    let st;
    try { st = fs.lstatSync(target); } catch { st = undefined; }
    if (st === undefined) return { state: "missing", path: target };
    // ★ 目标位置被目录 / 链接占着 ⇒ 本次一个字节都没写进去，回滚时**不许**去动它
    if (st.isSymbolicLink() || !st.isFile()) return { state: "blocked", path: target };
    const text = readTextSafe(target);
    return text === undefined ? { state: "blocked", path: target } : { state: "present", path: target, text };
  })();

  try {
    fs.writeFileSync(
      path.join(backupAbs, "plan.json"),
      `${JSON.stringify({ at: now, prevProjectId: prevId, nextProjectId: nextId, plan, manifestFile: man.fileName }, null, 2)}\n`,
      "utf8"
    );
    fs.writeFileSync(path.join(backupAbs, "manifest.orig.json"), man.text, "utf8");
  } catch (e) {
    return { ok: false, reason: `写分家备份失败：${String(e?.message || e)}` };
  }

  const rollbackAll = (why) => {
    const problems = [];
    for (const item of restore.reverse()) {
      try {
        if (item.kind === "delete") {
          if (fs.existsSync(item.abs)) fs.unlinkSync(item.abs);
        } else {
          const w = writeFileAtomic(item.abs, item.text);
          if (w?.ok !== true) problems.push(`${item.rel || item.abs}：${w?.reason || "回滚写入失败"}`);
        }
      } catch (e) {
        problems.push(`${item.rel || item.abs}：${String(e?.message || e)}`);
      }
    }
    let extrasRollback = { ok: true };
    if (typeof input?.extras?.rollback === "function") {
      try {
        extrasRollback = input.extras.rollback() ?? { ok: true };
      } catch (e) {
        extrasRollback = { ok: false, reason: String(e?.message || e) };
      }
      if (extrasRollback.ok !== true) problems.push(`地图存储回滚失败：${extrasRollback.reason || "未知"}`);
    }
    return {
      ok: false,
      rolledBack: problems.length === 0,
      rollbackProblems: problems,
      reason: why,
      backupRel,
    };
  };

  // ── ① 重签现役可管理条目（受保护原件与异常文件一个字节都不碰）──
  const resigned = [];
  for (const entry of plan.resign) {
    let raw;
    try {
      raw = fs.readFileSync(entry.abs, "utf8");
    } catch (e) {
      return rollbackAll(`重签前读取失败：${entry.rel}（${String(e?.message || e)}）`);
    }
    if (sha256Hex(raw) !== entry.sha256) {
      return rollbackAll(`重签前原件已变化：${entry.rel}`);
    }
    const signed = resignText(raw, entry, nextId);
    if (!signed.ok) return rollbackAll(`重签失败：${entry.rel}（${signed.reason}）`);
    try {
      saveBackup(entry.rel, raw);
    } catch (e) {
      return rollbackAll(`备份失败：${entry.rel}（${String(e?.message || e)}）`);
    }
    restore.push({ kind: "write", abs: entry.abs, rel: entry.rel, text: raw });
    const w = writeFileAtomic(entry.abs, signed.text);
    if (w?.ok !== true) return rollbackAll(`重签写入失败：${entry.rel}（${w?.reason || "未知"}）`);
    resigned.push({ rel: entry.rel, kind: entry.kind, key: entry.key });
  }

  // ── ② 兼容凭据（只登记同源 + 逐文件 sha256 绑定的未改写受保护文件）──
  const compatPayload = {
    schemaVersion: 1,
    fromProjectId: prevId,
    toProjectId: nextId,
    forkedAt: now,
    files: Object.fromEntries(
      plan.bind.map((b) => [b.rel, { projectId: b.projectId, sha256: b.sha256, size: b.size, scope: b.scope }])
    ),
  };
  const compatAbs = path.resolve(memBase, MAP_ORIGIN_COMPAT_REL);
  const compatBefore = readTextSafe(compatAbs);
  restore.push(
    compatBefore === undefined
      ? { kind: "delete", abs: compatAbs, rel: MAP_ORIGIN_COMPAT_REL }
      : { kind: "write", abs: compatAbs, rel: MAP_ORIGIN_COMPAT_REL, text: compatBefore }
  );
  {
    const w = writeFileAtomic(compatAbs, `${JSON.stringify(compatPayload, null, 2)}\n`);
    if (w?.ok !== true) return rollbackAll(`写兼容凭据失败：${w?.reason || "未知"}`);
  }

  // ── ③ 权威清单 + 镜像（先根后镜像）──
  const nextManifest = {
    ...manifest,
    projectId: nextId,
    originCompat: {
      fromProjectId: prevId,
      toProjectId: nextId,
      forkedAt: now,
      file: MAP_ORIGIN_COMPAT_REL,
      boundCount: plan.bind.length,
    },
  };
  restore.push({ kind: "write", abs: man.abs, rel: man.fileName, text: man.text });
  if (mirrorBefore.state === "present") {
    restore.push({ kind: "write", abs: mirrorBefore.path, rel: "mirror", text: mirrorBefore.text });
  } else if (mirrorBefore.state === "missing") {
    restore.push({ kind: "delete", abs: mirrorBefore.path, rel: "mirror" });
  }
  const manWrite = writeAuthoritativeManifest(projectRoot, nextManifest, { expectText: man.text });
  if (!manWrite.ok) return rollbackAll(`写权威清单失败：${manWrite.reason}`);
  if (manWrite.mirror?.failed) {
    // 身份必须两端一致 ⇒ 镜像失败即整体回滚（与"根写成功镜像失败不回滚"的通用纪律不同：
    //   这里是**身份分家**，镜像不同步会让"两份清单"给出两个项目身份）
    return rollbackAll(`清单镜像同步失败：${manWrite.mirror.failed}`);
  }

  // ── ④ 调用方提交地图存储（store.json 换 ID + 记录来历）──
  if (typeof input?.extras?.commit === "function") {
    let committed;
    try {
      committed = input.extras.commit() ?? { ok: false, reason: "commit 未返回结果" };
    } catch (e) {
      committed = { ok: false, reason: String(e?.message || e) };
    }
    if (committed.ok !== true) return rollbackAll(`地图存储提交失败：${committed.reason || "未知"}`);
  }

  // ── ⑤ 全面复核（不通过即回滚，绝不报成功）──
  const verify = verifyForkResult({
    projectRoot,
    memBase,
    nextProjectId: nextId,
    resigned,
    manifestFileName: man.fileName,
  });
  if (!verify.ok) return rollbackAll(`分家复核失败：${verify.reason}`);

  return {
    ok: true,
    prevProjectId: prevId,
    projectId: nextId,
    forkedAt: now,
    resigned,
    bound: plan.bind.map((b) => ({ rel: b.rel, projectId: b.projectId, sha256: b.sha256, scope: b.scope })),
    flagged: plan.flagged,
    skippedCount: plan.skipped.length,
    compatFile: MAP_ORIGIN_COMPAT_REL,
    backupRel,
    manifestMirror: manWrite.mirror,
    identity: verify.identity,
  };
}

/** 复核分家结果：清单 / 镜像 / 重签文件 / 兼容凭据四处必须自洽。 */
export function verifyForkResult(input) {
  const { projectRoot, memBase, nextProjectId } = input || {};
  const man = readAuthoritativeManifest(projectRoot);
  if (!man.ok || !man.exists) return { ok: false, reason: `权威清单不可读：${man.reason || "不存在"}` };
  if (String(man.manifest.projectId || "").toLowerCase() !== String(nextProjectId).toLowerCase()) {
    return { ok: false, reason: `清单 projectId=${man.manifest.projectId} ≠ ${nextProjectId}` };
  }
  const mirror = verifyManifestMirrorState(projectRoot, man.manifest, man.text, man.fileName);
  if (mirror.state === "stale" || mirror.state === "missing" || mirror.state === "unsafe" || mirror.state === "unreadable") {
    return { ok: false, reason: `清单镜像不同步（${mirror.state}${mirror.detail ? `：${mirror.detail}` : ""}）` };
  }
  for (const item of input?.resigned || []) {
    const abs = path.resolve(memBase, item.rel);
    const raw = readTextSafe(abs);
    if (raw === undefined) return { ok: false, reason: `重签文件不可读：${item.rel}` };
    const fp = readFingerprint3(raw);
    if (!fp.ok) return { ok: false, reason: `重签文件指纹不可读：${item.rel}` };
    if (String(fp.id?.project || "").toLowerCase() !== String(nextProjectId).toLowerCase()) {
      return { ok: false, reason: `重签文件项目标识不符：${item.rel}` };
    }
    if (!verifySeal(raw, fp).ok) return { ok: false, reason: `重签文件内容校验位不自洽：${item.rel}` };
  }
  const compat = readOriginCompatFromDisk(memBase);
  if (compat.ok && compat.toProjectId && String(compat.toProjectId).toLowerCase() !== String(nextProjectId).toLowerCase()) {
    return { ok: false, reason: "兼容凭据指向的新项目标识与清单不一致" };
  }
  return {
    ok: true,
    identity: {
      manifestProjectId: man.manifest.projectId,
      mirrorState: mirror.state,
      compatFromProjectId: compat.ok ? compat.fromProjectId : null,
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// ④ 兼容读取判据（清单所载同源 + 逐文件版本绑定 + 未改写）
// ═══════════════════════════════════════════════════════════════════════════

export function readOriginCompatFromDisk(memBase) {
  if (typeof memBase !== "string" || memBase === "") return { ok: false, reason: "memBase 为空" };
  const abs = path.resolve(memBase, MAP_ORIGIN_COMPAT_REL);
  const raw = readTextSafe(abs);
  if (raw === undefined) return { ok: true, exists: false, files: {} };
  try {
    const parsed = JSON.parse(raw);
    const files = parsed && typeof parsed.files === "object" && parsed.files ? parsed.files : {};
    return {
      ok: true,
      exists: true,
      abs,
      fromProjectId: parsed?.fromProjectId ?? null,
      toProjectId: parsed?.toProjectId ?? null,
      forkedAt: parsed?.forkedAt ?? null,
      files,
    };
  } catch (e) {
    return { ok: false, exists: true, abs, reason: `兼容凭据 JSON 损坏：${String(e?.message || e)}`, files: {} };
  }
}

/**
 * 读"清单所载"的兼容凭据（清单里没有 `originCompat` ⇒ 一律不放行）。
 * @param {{manifest?:object, memoryBase?:string}} info
 */
export function readOriginCompat(info) {
  const decl = info?.manifest?.originCompat;
  if (!decl || typeof decl !== "object") return { ok: true, declared: false, files: {} };
  const memBase = info?.memoryBase;
  const disk = readOriginCompatFromDisk(memBase);
  if (!disk.ok) return { ok: false, declared: true, reason: disk.reason, files: {} };
  if (!disk.exists) return { ok: true, declared: true, exists: false, files: {} };
  if (
    String(disk.fromProjectId || "").toLowerCase() !== String(decl.fromProjectId || "").toLowerCase() ||
    String(disk.toProjectId || "").toLowerCase() !== String(decl.toProjectId || "").toLowerCase()
  ) {
    return { ok: false, declared: true, reason: "兼容凭据与清单登记不一致", files: {} };
  }
  return { ok: true, declared: true, exists: true, ...disk };
}

/**
 * ★ 兼容读取的唯一判据（**不放宽任何封印保护**）。
 *
 * 放行必须同时满足：
 *   ① 清单里登记了 `originCompat`（同源声明），且凭据文件与登记一致；
 *   ② 该文件在凭据里有**逐文件绑定**（rel → {projectId, sha256}）；
 *   ③ 磁盘现内容 sha256 与绑定值**逐字相同**（分家之后未被改写）；
 *   ④ 指纹自洽：身份自证位通过、项目标识等于绑定值、内容校验位通过。
 *
 * @returns {{ok:boolean, reason:string, projectId?:string, rel?:string}}
 */
export function originCompatAllows(info, absPath, rawText) {
  const memBase = info?.memoryBase;
  if (typeof memBase !== "string" || memBase === "") return { ok: false, reason: "缺少 memoryBase" };
  const compat = readOriginCompat(info);
  if (!compat.ok) return { ok: false, reason: compat.reason || "兼容凭据不可用" };
  if (!compat.declared || !compat.exists) return { ok: false, reason: "清单未登记同源兼容凭据" };
  const rel = normRel(path.relative(path.resolve(memBase), path.resolve(String(absPath || ""))));
  const bind = compat.files?.[rel];
  if (!bind || typeof bind !== "object") return { ok: false, reason: `未登记逐文件绑定：${rel}` };
  const raw = typeof rawText === "string" ? rawText : readTextSafe(absPath);
  if (raw === undefined) return { ok: false, reason: `文件不可读：${rel}` };
  if (sha256Hex(raw) !== String(bind.sha256 || "")) {
    return { ok: false, reason: `文件在分家后已被改动（sha256 与绑定不符）：${rel}` };
  }
  const fp = readFingerprint3(raw);
  if (!fp.ok) return { ok: false, reason: `指纹不可读：${fp.reason}` };
  if (String(fp.id?.project || "").toLowerCase() !== String(bind.projectId || "").toLowerCase()) {
    return { ok: false, reason: `指纹项目标识与绑定不符：${rel}` };
  }
  if (!verifySeal(raw, fp).ok) return { ok: false, reason: `内容校验位不符：${rel}` };
  return { ok: true, reason: "同源且逐文件版本绑定的未改写文件", rel, projectId: bind.projectId };
}

/**
 * 同上，但**不要求调用方给出路径**（用于已把正文读进内存的读路径，如 `checkedBody` / 事项解码）。
 * 判据完全一样：清单登记同源 + 逐文件 sha256 绑定 + 指纹自洽（含自证位与内容校验位）。
 * 绑定按内容哈希匹配 ⇒ 文件在记忆目录内被改名仍可放行，改过一个字节即拒绝。
 */
export function originCompatAllowsRaw(info, rawText) {
  const compat = readOriginCompat(info);
  if (!compat.ok) return { ok: false, reason: compat.reason || "兼容凭据不可用" };
  if (!compat.declared || !compat.exists) return { ok: false, reason: "清单未登记同源兼容凭据" };
  const raw = typeof rawText === "string" ? rawText : "";
  const hash = sha256Hex(raw);
  const matches = Object.entries(compat.files ?? {}).filter(([, b]) => String(b?.sha256 || "") === hash);
  if (matches.length === 0) return { ok: false, reason: "没有逐文件版本绑定（内容与分家时不一致）" };
  const fp = readFingerprint3(raw);
  if (!fp.ok) return { ok: false, reason: `指纹不可读：${fp.reason}` };
  const proj = String(fp.id?.project || "").toLowerCase();
  const hit = matches.find(([, b]) => String(b?.projectId || "").toLowerCase() === proj);
  if (!hit) return { ok: false, reason: "指纹项目标识与绑定不符" };
  if (!verifySeal(raw, fp).ok) return { ok: false, reason: "内容校验位不符" };
  return { ok: true, reason: "同源且逐文件版本绑定的未改写文件", rel: hit[0], projectId: hit[1].projectId };
}
