import fs from "node:fs";
import path from "node:path";

import { isAbsoluteAnywhere, isUnderReal } from "./base.js";
import { manifestFileNameFor } from "./daemon-bridge.js";

export function writeManifestSynced(projectRoot, manifest) {
  const fileName = manifestFileNameFor(projectRoot, manifest);
  const clean = manifest && typeof manifest === "object" ? { ...manifest } : manifest;
  if (clean && typeof clean === "object") delete clean._manifestFile;
  const text = `${JSON.stringify(clean, null, 2)}\n`;
  const abs = path.join(projectRoot, fileName);
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) {
      return { ok: false, reason: `拒绝写入：清单文件 ${fileName} 是符号链接` };
    }
  } catch {}
  if (!isUnderReal(projectRoot, abs).ok) {
    return { ok: false, reason: "拒绝写入：清单文件路径逃出了项目根" };
  }

  const tmp = `${abs}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(tmp, text, { encoding: "utf8", flag: "wx" });
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {   }
    return { ok: false, reason: `写清单临时文件失败：${String((e && e.message) || e)}` };
  }
  try {
    fs.renameSync(tmp, abs);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {   }
    return { ok: false, reason: `清单原子替换失败：${String((e && e.message) || e)}` };
  }

  const mirror = syncManifestMirror(projectRoot, manifest, text);
  return { ok: true, mirror };
}

export const MANIFEST_MIRROR_NAME = ".dsh-ledger.json";

export function manifestMirrorPath(projectRoot, manifest) {
  if (typeof projectRoot !== "string" || projectRoot === "") return undefined;
  const raw = typeof manifest?.memoryRoot === "string" ? manifest.memoryRoot.trim() : "";
  if (raw === "") return undefined;
  if (isAbsoluteAnywhere(raw)) return undefined;
  const norm = raw.replace(/\\/g, "/").replace(/^(?:\.\/+)+/, "").replace(/\/+$/, "");
  if (norm === "" || norm === ".") return undefined;

  if (norm.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return undefined;
  const fileName = manifestFileNameFor(projectRoot, manifest);
  return path.join(projectRoot, ...norm.split("/"), fileName);
}

function readSafe(abs) {
  try {
    if (!fs.existsSync(abs)) return undefined;
    return fs.readFileSync(abs, "utf8");
  } catch {
    return undefined;
  }
}

export function syncManifestMirror(projectRoot, manifest, text) {
  const target = manifestMirrorPath(projectRoot, manifest);
  if (target === undefined) {
    return { skipped: true, reason: "V2（清单里没有 memoryRoot）⇒ 没有镜像，行为与改造前逐字一致" };
  }

  {
    const chk = isUnderReal(projectRoot, target);
    if (chk.ok !== true) {
      return {
        skipped: false,
        path: target,
        created: false,
        changed: false,
        failed: `镜像目标越界（真实路径解析）：${chk.why}`,
      };
    }
    try {
      if (
        (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) ||
        (fs.existsSync(path.dirname(target)) && fs.lstatSync(path.dirname(target)).isSymbolicLink())
      ) {
        return {
          skipped: false,
          path: target,
          created: false,
          changed: false,
          failed: "拒绝写入：镜像文件或其父目录是符号链接",
        };
      }
    } catch {}
  }
  const body = typeof text === "string" && text !== "" ? text : `${JSON.stringify(manifest, null, 2)}\n`;
  try {
    const prev = readSafe(target);
    const created = prev === undefined;

    if (prev === body) {
      return { skipped: false, path: target, created: false, changed: false };
    }

    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      fs.writeFileSync(tmp, body, { encoding: "utf8", flag: "wx" });
      fs.renameSync(tmp, target);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {   }
      throw err;
    }
    return { skipped: false, path: target, created, changed: true };
  } catch (e) {
    return { skipped: false, path: target, created: false, changed: false, failed: String((e && e.message) || e) };
  }
}

export function verifyManifestMirror(projectRoot, manifest, text) {
  const target = manifestMirrorPath(projectRoot, manifest);
  if (target === undefined) return { hasMirror: false, state: "v2" };

  {
    const chk = isUnderReal(projectRoot, target);
    if (chk.ok !== true) {
      return {
        hasMirror: false,
        path: target,
        state: "unsafe",
        detail: `镜像目标越界（真实路径解析）：${chk.why}`,
      };
    }
    try {
      if (
        (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) ||
        (fs.existsSync(path.dirname(target)) && fs.lstatSync(path.dirname(target)).isSymbolicLink())
      ) {
        return {
          hasMirror: false,
          path: target,
          state: "unsafe",
          detail: "镜像文件或其父目录是符号链接",
        };
      }
    } catch {}
  }
  const body = typeof text === "string" && text !== "" ? text : `${JSON.stringify(manifest, null, 2)}\n`;
  const got = readSafe(target);
  if (got === undefined) {

    let exists = false;
    try {
      exists = fs.existsSync(target);
    } catch {
      exists = false;
    }
    return exists
      ? { hasMirror: true, path: target, state: "unreadable", detail: "文件存在但读不出内容" }
      : { hasMirror: false, path: target, state: "missing" };
  }
  if (got === body) return { hasMirror: true, path: target, state: "in-sync" };
  return {
    hasMirror: true,
    path: target,
    state: "stale",
    detail: `镜像 ${Buffer.byteLength(got)} B / 权威 ${Buffer.byteLength(body)} B`,
  };
}
