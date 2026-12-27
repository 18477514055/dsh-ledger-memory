import fs from "node:fs";
import path from "node:path";
import * as mapStore from "./memory-map-store.js";
import { ensureDir, isUnderReal, readTextSafe, writeFileAtomic } from "./base.js";
import { applyFingerprint3, decodeKey, readFingerprint3, verifySeal } from "./fingerprint.js";
import { sleepSync } from "./map-origin.js";

const LOCK_REL = "_memory-map/_lock/curation.lock";
const BACKUP_DIR_REL = "_memory-map/_backups";

export function normKey(key) {
  return String(key ?? "").trim().toUpperCase();
}

export function originalKeyOfRef(ref) {
  const base = path.posix.basename(mapStore.normRel(ref));
  return base.endsWith(".md") ? base.slice(0, -3) : base;
}

export function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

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

export function removeOnce(haystack, needle) {
  const h = String(haystack ?? "");
  const n = String(needle ?? "");
  const idx = h.indexOf(n);
  if (idx < 0) return null;
  return h.slice(0, idx) + h.slice(idx + n.length);
}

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

    signKey: rawKey || String(want.key ?? ""),
    kind: idKind || String(want.kind ?? ""),
    project: idProject || String(want.projectId ?? ""),
  };
}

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

      }
      return { ok: true, abs: loc.abs };
    } catch (e) {
      if (e?.code !== "EEXIST") return { ok: false, reason: `加锁失败：${String(e?.code || e?.message || e)}` };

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

        }
        continue;
      }
      if (Date.now() > deadline) return { ok: false, reason: "等待地图互斥锁超时（另一个会话正在整理/撤销）" };
      sleepSync(25);
    }
  }
}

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

    }
  }
}

export function absOfTarget(graph, info, target) {
  const memBase = graph?.memoryBase || info?.memoryBase || "";
  const baseDir = target?.outsideMemory === true ? info?.projectRoot : memBase;
  if (typeof baseDir !== "string" || baseDir === "") return { ok: false, reason: "基准目录为空" };
  const abs = path.resolve(baseDir, mapStore.normRel(target.ref));
  if (!isUnderReal(baseDir, abs).ok) return { ok: false, reason: `路径越界：${target.ref}` };
  return { ok: true, abs, baseDir };
}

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
