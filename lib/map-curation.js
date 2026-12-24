/**
 * map-curation.js —— 大记忆地图「整理 / 合并 / 撤销」的**安全底座**（纯叶子模块 · 零第三方依赖）
 *
 * 只做四件事，全部为同步函数（与 `lib/memory-map-engine.js` 的同步入口一致）：
 *   1. **原件验证**：写任何字节之前，先核身份（project）、类型（kind）、键（key，逐字）、内容封印（seal）
 *      与"最新版本"（写前再读一次比对哈希）。任何一项不合格 ⇒ 不改正文、不重签、不计已整理。
 *   2. **备份与冲突**：备份逐字落盘并**写后读回比对**；备份目标已存在且内容不同 ⇒ 判冲突、拒绝覆盖。
 *   3. **写入与回滚**：`writeVerifiedText` 写后读回逐字比对；不一致立即把**写前内容**写回（原子写）。
 *   4. **互斥**：`withMapLockSafe` 优先用 `memory-map-store.js` 的 `withMapLock`（同步）；
 *      没有时用本模块自带的跨进程目录锁（mkdir 原子性 + 属主存活检测 + 超时），**绝不静默跳过互斥**。
 *
 * 依据：《大记忆地图第三阶段独立复验-20261224》P0-1（撤销合并丢后改）、P0-2（损坏存储当空库）、
 * P0-3（不合格内容被重新盖章）、P1（整理后按原键读不回来）。
 */
import fs from "node:fs";
import path from "node:path";
import * as mapStore from "./memory-map-store.js";
import { ensureDir, isUnderReal, readTextSafe, writeFileAtomic } from "./base.js";
import { applyFingerprint3, decodeKey, readFingerprint3, verifySeal } from "./fingerprint.js";
import { sleepSync } from "./map-origin.js";

const LOCK_REL = "_memory-map/_lock/curation.lock";
const BACKUP_DIR_REL = "_memory-map/_backups";

/** 键的**归一化**（仅用于查找与集合成员判断；**写回一律用原始键**）。 */
export function normKey(key) {
  return String(key ?? "").trim().toUpperCase();
}

/** 从相对地址取**原始键**（逐字，不改大小写 —— 看板按原键逐字校验）。 */
export function originalKeyOfRef(ref) {
  const base = path.posix.basename(mapStore.normRel(ref));
  return base.endsWith(".md") ? base.slice(0, -3) : base;
}

/** 正则转义（用于按涉及键拼"整词"匹配）。 */
export function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 在文本里数某个子串出现的次数（逐字，不重叠）。 */
export function countOccurrences(haystack, needle) {
  const h = String(haystack ?? "");
  const n = String(needle ?? "");
  if (n === "") return 0;
  let count = 0;
  let idx = h.indexOf(n);
  while (idx >= 0) {
    count += 1;
    idx = h.indexOf(n, idx + n.length);
  }
  return count;
}

/** 去掉一处**逐字**子串（只删这一处，其余一个字节都不动）。 */
export function removeOnce(haystack, needle) {
  const h = String(haystack ?? "");
  const n = String(needle ?? "");
  const idx = h.indexOf(n);
  if (idx < 0) return null;
  return h.slice(0, idx) + h.slice(idx + n.length);
}

/** 按行做多重集比较（用于证明"只删了本次增量、其余一字未动"）。 */
export function sameLineMultiset(a, b) {
  const norm = (s) =>
    String(s ?? "")
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((l) => l.replace(/\s+$/, ""))
      .filter((l) => l.trim() !== "")
      .sort();
  const la = norm(a);
  const lb = norm(b);
  if (la.length !== lb.length) return false;
  for (let i = 0; i < la.length; i += 1) if (la[i] !== lb[i]) return false;
  return true;
}

/**
 * ★ 原件验证（P0-3）：写前必须核**身份 / 项目 / 类型 / 键 / 内容封印**。
 * 任何一项不合格都返回 `{ok:false, kind}`，调用方据此**不改正文、不重签、不计已整理**。
 *
 * @param {string} raw 原件全文
 * @param {{projectId?:string, kind?:string, key?:string, allowUnsealed?:boolean}} want
 */
export function inspectOriginal(raw, want = {}) {
  const text = typeof raw === "string" ? raw : "";
  const fp = readFingerprint3(text);
  if (!fp.ok) {
    const noCarrier = /三处载体都没有/.test(String(fp.reason || ""));
    if (noCarrier && want.allowUnsealed === true) {
      return {
        ok: true,
        unsealed: true,
        fp: null,
        originalKey: String(want.key ?? ""),
        signKey: String(want.key ?? ""),
        kind: String(want.kind ?? ""),
        project: String(want.projectId ?? ""),
      };
    }
    return {
      ok: false,
      kind: noCarrier ? "no_identity" : "corrupt_seal",
      reason: noCarrier
        ? "原件没有指纹载体，无法核身份/项目/类型/内容 ⇒ 拒绝改写与重签（需要显式 allowUnsealed）"
        : `指纹/保护标记异常：${fp.reason}`,
    };
  }
  const seal = verifySeal(text, fp);
  if (!seal.ok) {
    return { ok: false, kind: "seal_mismatch", reason: `内容封印校验失败：${seal.reason}` };
  }
  const idProject = String(fp.id?.project ?? "");
  if (want.projectId && idProject && idProject !== want.projectId) {
    return {
      ok: false,
      kind: "identity_mismatch",
      reason: `指纹 project=${idProject} 与当前项目 ${want.projectId} 不符 ⇒ 拒绝改写`,
    };
  }
  const idKind = String(fp.id?.kind ?? "");
  if (want.kind && idKind && idKind !== want.kind) {
    return {
      ok: false,
      kind: "identity_mismatch",
      reason: `指纹 kind=${idKind} 与预期 ${want.kind} 不符 ⇒ 拒绝改写`,
    };
  }
  const rawKey = String(fp.id?.key ?? "");
  const decoded = decodeKey(rawKey);
  if (want.key && decoded !== String(want.key)) {
    return {
      ok: false,
      kind: "key_mismatch",
      reason: `指纹 key=${rawKey}（解码 ${decoded}）与文件键 ${want.key} 不符 ⇒ 拒绝改写（按原键读回需要逐字一致）`,
    };
  }
  return {
    ok: true,
    unsealed: false,
    fp,
    originalKey: decoded || String(want.key ?? ""),
    /** 重签时**逐字沿用原件的 key 载体**（不因归一化而改键 —— P1） */
    signKey: rawKey || String(want.key ?? ""),
    kind: idKind || String(want.kind ?? ""),
    project: idProject || String(want.projectId ?? ""),
  };
}

/** 备份一份原件：逐字落盘 + 写后读回比对 + **拒绝覆盖内容不同的已有备份**。 */
export function backupOriginal(memBase, abs, tag) {
  const raw = readTextSafe(abs);
  if (raw === undefined) return { ok: false, reason: "待备份原件不可读" };
  const safeTag = String(tag || "bak").replace(/[^A-Za-z0-9._-]+/g, "_");
  const rel = `${BACKUP_DIR_REL}/${safeTag}.bak`;
  const loc = mapStore.resolveMapPath(memBase, rel);
  if (!loc.ok) return { ok: false, reason: loc.reason };
  const existing = readTextSafe(loc.abs);
  if (existing !== undefined && existing !== raw) {
    return {
      ok: false,
      conflict: true,
      reason: `备份目标已存在且内容不同，拒绝覆盖已有备份：${loc.rel}`,
    };
  }
  try {
    ensureDir(path.dirname(loc.abs));
  } catch (e) {
    return { ok: false, reason: `创建备份目录失败：${String(e?.message ?? e)}` };
  }
  const w = writeFileAtomic(loc.abs, raw);
  if (w?.ok !== true) return { ok: false, reason: w?.reason || "备份写入失败" };
  const back = readTextSafe(loc.abs);
  if (back !== raw) {
    return { ok: false, verifyFailed: true, reason: `备份写后读回与原件不一致：${loc.rel}` };
  }
  return { ok: true, rel: loc.rel, abs: loc.abs, hash: mapStore.sha256Hex(raw), bytes: raw.length };
}

/**
 * 写文本并**写后读回逐字比对**；不一致（或写失败）时把 `prevText` 写回。
 * 返回 `{ok:false, rolledBack:true}` 表示目标文件已恢复到写前内容。
 */
export function writeVerifiedText(abs, nextText, prevText) {
  const w = writeFileAtomic(abs, nextText);
  if (w?.ok !== true) {
    return { ok: false, reason: w?.reason || "写入失败", rolledBack: false };
  }
  const back = readTextSafe(abs);
  if (back !== nextText) {
    let restored = false;
    if (typeof prevText === "string") {
      const r = writeFileAtomic(abs, prevText);
      const back2 = readTextSafe(abs);
      restored = r?.ok === true && back2 === prevText;
    }
    return {
      ok: false,
      reason: restored
        ? "写后读回不一致，已回滚为写前内容"
        : "写后读回不一致，且回滚未能确认（原内容可能已丢失，请立刻查备份）",
      rolledBack: restored,
      rollbackFailed: !restored,
    };
  }
  return { ok: true };
}

/** 把"双方都留着"的证据另存到备份区（用于后改无法无损分离时保全双方）。 */
export function preserveBoth(memBase, tag, currentText, backupText) {
  const out = [];
  const safeTag = String(tag || "preserved").replace(/[^A-Za-z0-9._-]+/g, "_");
  const put = (suffix, text) => {
    if (typeof text !== "string") return;
    const loc = mapStore.resolveMapPath(memBase, `${BACKUP_DIR_REL}/${safeTag}.${suffix}`);
    if (!loc.ok) return;
    try {
      ensureDir(path.dirname(loc.abs));
      const w = writeFileAtomic(loc.abs, text);
      if (w?.ok === true) out.push(loc.rel);
    } catch {
      /* 保全失败不掩盖主流程的结论 */
    }
  };
  put("current.md", currentText);
  put("backup.md", backupText);
  return out;
}

const localLockDepth = new Map();

function acquireDirLock(memBase, timeoutMs) {
  const loc = mapStore.resolveMapPath(memBase, LOCK_REL);
  if (!loc.ok) return { ok: false, reason: loc.reason };
  try {
    ensureDir(path.dirname(loc.abs));
  } catch (e) {
    return { ok: false, reason: `创建锁目录失败：${String(e?.message ?? e)}` };
  }
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.mkdirSync(loc.abs);
      try {
        fs.writeFileSync(path.join(loc.abs, "owner.txt"), `${process.pid}:${Date.now()}`, "utf8");
      } catch {
        /* 属主标记写不上不影响互斥本身 */
      }
      return { ok: true, abs: loc.abs };
    } catch (e) {
      if (e?.code !== "EEXIST") return { ok: false, reason: `加锁失败：${String(e?.code || e?.message || e)}` };
      // 属主已死 / 锁太老 ⇒ 判为陈旧锁，清掉重试（不无限等待）
      let stale = false;
      try {
        const txt = readTextSafe(path.join(loc.abs, "owner.txt")) || "";
        const [pidStr, tsStr] = txt.split(":");
        const pid = Number(pidStr);
        const age = Date.now() - Number(tsStr || 0);
        let alive = true;
        if (Number.isFinite(pid) && pid > 0) {
          try {
            process.kill(pid, 0);
          } catch {
            alive = false;
          }
        } else {
          alive = false;
        }
        if (!alive || age > 120000) stale = true;
      } catch {
        stale = false;
      }
      if (stale) {
        try {
          fs.rmSync(loc.abs, { recursive: true, force: true });
        } catch {
          /* 别人刚抢到 ⇒ 下一轮再试 */
        }
        continue;
      }
      if (Date.now() > deadline) return { ok: false, reason: "等待地图互斥锁超时（另一个会话正在整理/撤销）" };
      sleepSync(25);
    }
  }
}

/**
 * ★ 互斥入口。优先用 `memory-map-store.js` 的**同步** `withMapLock`（可重入，带有限等待）；
 * 没有（或它返回异步结果 ⇒ 同步入口无法保证互斥）时用本模块的跨进程目录锁。
 * **绝不静默跳过互斥**：拿不到锁就返回 `{ok:false, ...}`。
 */
export function withMapLockSafe(memBase, fn, opts = {}) {
  const key = path.resolve(String(memBase || "."));
  const depth = localLockDepth.get(key) || 0;
  const ext = mapStore.withMapLock;
  const waitMs = Number.isFinite(opts.waitMs) ? Number(opts.waitMs) : 5000;
  const retryMs = Number.isFinite(opts.retryMs) ? Number(opts.retryMs) : 20;
  if (typeof ext === "function" && depth === 0) {
    let res;
    try {
      res = ext(memBase, fn, { waitMs, retryMs });
    } catch (e) {
      return { ok: false, reason: `地图互斥锁异常：${String(e?.message ?? e)}` };
    }
    if (res && typeof res.then === "function") {
      return { ok: false, reason: "withMapLock 返回异步结果，同步入口拒绝执行以免失去互斥" };
    }
    return res;
  }
  if (depth > 0) {
    localLockDepth.set(key, depth + 1);
    try {
      return fn();
    } finally {
      localLockDepth.set(key, depth);
    }
  }
  const lock = acquireDirLock(memBase, Number(opts.timeoutMs) || Math.max(waitMs, 8000));
  if (!lock.ok) return lock;
  localLockDepth.set(key, 1);
  try {
    return fn();
  } finally {
    localLockDepth.set(key, 0);
    try {
      fs.rmSync(lock.abs, { recursive: true, force: true });
    } catch {
      /* 释放失败由陈旧锁检测兜底 */
    }
  }
}

/**
 * 目标条目的绝对路径（登记在记忆目录外的自由笔记以 `projectRoot` 为基准）。
 */
export function absOfTarget(graph, info, target) {
  const memBase = graph?.memoryBase || info?.memoryBase || "";
  const baseDir = target?.outsideMemory === true ? info?.projectRoot : memBase;
  if (typeof baseDir !== "string" || baseDir === "") return { ok: false, reason: "基准目录为空" };
  const abs = path.resolve(baseDir, mapStore.normRel(target.ref));
  if (!isUnderReal(baseDir, abs).ok) return { ok: false, reason: `路径越界：${target.ref}` };
  return { ok: true, abs, baseDir };
}

/**
 * 读一份备份并核对其内容哈希（缺备份 / 哈希不符 / 身份不符都算不可用）。
 *
 * ★★ 身份不符（备份带**分家前的旧项目标识**）时**一律不放行写回**（与 store 判据一致）：
 *   把旧项目标识的内容写回现行卡，会让该卡在正式读路径上变成"指纹与项目不符"
 *   （看板 409 / 索引 foreign-or-invalid-identity）—— 等于用一次撤销制造一次读不回来的事故；
 *   而且那已经不是"撤销一次整理"，而是**改项目身份**。
 *   ⇒ **单卡级 undo 永远不写跨身份内容**；跨身份只能走整体 un-fork 事务
 *     （清单 + 镜像 + 地图存储 + 每一个被重签的现役文件一起回滚、事后 `verifyForkResult` 复核、
 *      逐文件 sha256 绑定逐字一致、受保护原件被改即整体拒绝、回退前先备份当前状态），且须用户明确发起。
 *   这里对 `originCompatAllowsRaw` 的调用**只用于诊断理由**（区分"未登记同源"与"分家后被改过"），
 *   **不用它放行任何写回**。
 */
export function readVerifiedBackup(memBase, backupRel, expectHash, want = {}) {
  const loc = mapStore.resolveMapPath(memBase, backupRel);
  if (!loc.ok) return { ok: false, reason: loc.reason };
  const raw = readTextSafe(loc.abs);
  if (raw === undefined) return { ok: false, reason: `备份不可读：${backupRel}` };
  const hash = mapStore.sha256Hex(raw);
  if (expectHash && hash !== expectHash) {
    return { ok: false, reason: `备份内容与记录不符（存 ${String(expectHash).slice(0, 12)}，实 ${hash.slice(0, 12)}）：${backupRel}` };
  }
  if (want.projectId || want.key || want.kind) {
    const v = inspectOriginal(raw, want);
    if (!v.ok) {
      let compatNote = "";
      if (v.kind === "identity_mismatch" && want.info && typeof mapStore.originCompatAllowsRaw === "function") {
        try {
          const c = mapStore.originCompatAllowsRaw(want.info, raw);
          compatNote = c?.ok
            ? "（同源兼容凭据判定为未改写，但为避免把旧项目标识写回现行卡，仍拒绝自动回滚）"
            : `（同源兼容凭据亦不放行：${c?.reason || "未知"}）`;
        } catch {
          compatNote = "";
        }
      }
      return { ok: false, reason: `备份身份不可用：${v.reason}${compatNote}` };
    }
    return { ok: true, raw, hash, verified: v };
  }
  return { ok: true, raw, hash, verified: null };
}
