import fs from "node:fs";
import path from "node:path";

export const BACKUP_DIR = "_backup";

export const HOT_FILES = new Set([
  "LEDGER.md",
  "DECISIONS.md",
  "JOURNAL.md",
  "LESSONS.md",
  "GOALS.md",
  "PRINCIPLES.md",
  "SECURITY.md",
]);

export function backupPathOf(memBase, rel) {
  if (typeof memBase !== "string" || memBase === "") return undefined;
  if (typeof rel !== "string" || rel.trim() === "") return undefined;

  if (/^[A-Za-z]:[\\/]|^[\\/]/.test(rel)) return undefined;
  const clean = rel.replace(/\\/g, "/");
  if (clean === "" || clean.split("/").some((p) => p === "" || p === "." || p === "..")) return undefined;
  const baseAbs = path.resolve(memBase, BACKUP_DIR);
  const abs = path.resolve(baseAbs, `${clean}.bak`);
  const relToBackup = path.relative(baseAbs, abs);
  if (relToBackup === "" || relToBackup.startsWith("..") || path.isAbsolute(relToBackup)) return undefined;
  return abs;
}

function verifyBackupPathReal(memBase, abs) {
  let realBase;
  try {
    realBase = fs.realpathSync(path.resolve(memBase));
  } catch {
    return { ok: false, reason: "记忆根目录不存在或无法解析真实路径" };
  }
  const baseResolved = path.resolve(memBase);
  const relFromBase = path.relative(baseResolved, abs);
  if (relFromBase === "" || relFromBase.startsWith("..") || path.isAbsolute(relFromBase)) {
    return { ok: false, reason: "备份落点越出记忆根" };
  }
  const segs = relFromBase.split(path.sep).filter(Boolean);
  let cur = baseResolved;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (e) {
      if (e && e.code === "ENOENT") continue;
      return { ok: false, reason: `备份路径状态检查失败：${String((e && e.message) || e)}` };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, reason: `备份路径含符号链接（拒绝越界跟随）：${cur}` };
    }
    try {
      const realCur = fs.realpathSync(cur);
      const r = path.relative(realBase, realCur);
      if (r.startsWith("..") || path.isAbsolute(r)) {
        return { ok: false, reason: `备份真实路径越出记忆根：${realCur}` };
      }
    } catch (e) {
      return { ok: false, reason: `备份真实路径解析失败：${String((e && e.message) || e)}` };
    }
  }
  return { ok: true };
}

export function isHotFile(rel) {
  if (typeof rel !== "string" || rel === "") return false;
  const base = path.basename(rel.replace(/\\/g, "/"));
  return HOT_FILES.has(base);
}

export function backupBeforeWrite(p) {
  const memBase = p?.memBase;
  const rawRel = p?.rel;
  const rel = typeof rawRel === "string" ? rawRel.replace(/^(?:\.[\\/])+/, "") : rawRel;
  const prevText = p?.prevText;
  const forceHot = p?.forceHot === true;

  if (!forceHot && isHotFile(rel) !== true) return { ok: false, skipped: true, reason: "不是热文件（按白名单）" };

  if (typeof prevText !== "string" || prevText === "") {
    return { ok: false, skipped: true, reason: "旧文件不存在或为空 ⇒ 没有上一版可备份" };
  }
  const abs = backupPathOf(memBase, rel);
  if (abs === undefined) return { ok: false, reason: "备份落点算不出来（路径不合法）" };
  const preReal = verifyBackupPathReal(memBase, abs);
  if (!preReal.ok) return { ok: false, reason: preReal.reason };
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
  } catch (e) {
    return { ok: false, reason: `建备份目录失败：${String((e && e.message) || e)}` };
  }
  const postDirReal = verifyBackupPathReal(memBase, abs);
  if (!postDirReal.ok) return { ok: false, reason: postDirReal.reason };

  const rand = Math.random().toString(36).slice(2, 8);
  const tmp = `${abs}.tmp-${process.pid}-${Date.now().toString(36)}-${rand}`;
  try {
    fs.writeFileSync(tmp, prevText, { encoding: "utf8", flag: "wx" });
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {

    }
    return { ok: false, reason: `写备份临时文件失败：${String((e && e.message) || e)}` };
  }
  try {
    fs.renameSync(tmp, abs);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {

    }
    return { ok: false, reason: `备份改名失败：${String((e && e.message) || e)}` };
  }

  try {
    const got = fs.readFileSync(abs, "utf8");
    if (got !== prevText) {
      return { ok: false, path: abs, reason: "备份读回与旧内容**不一致** ⇒ 这份备份不可信" };
    }
  } catch (e) {
    return { ok: false, path: abs, reason: `备份读回失败：${String((e && e.message) || e)}` };
  }
  return { ok: true, path: abs, rel: `${BACKUP_DIR}/${rel.replace(/\\/g, "/")}.bak`, bytes: Buffer.byteLength(prevText, "utf8") };
}

export function readBackup(memBase, rawRel) {
  const rel = typeof rawRel === "string" ? rawRel.replace(/^(?:\.[\\/])+/, "") : rawRel;
  const abs = backupPathOf(memBase, rel);
  if (abs === undefined) return { exists: false, reason: "备份落点算不出来" };
  const realChk = verifyBackupPathReal(memBase, abs);
  if (!realChk.ok) return { exists: false, path: abs, reason: realChk.reason };
  let text;
  try {
    text = fs.readFileSync(abs, "utf8");
  } catch (e) {
    return { exists: false, path: abs, reason: String((e && e.code) || e) };
  }
  const lines = text === "" ? 0 : text.split("\n").length;
  return { exists: true, path: abs, text, lines };
}
