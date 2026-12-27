import fs from "node:fs";
import path from "node:path";

import { countLines, ensureDir, isUnderReal, readTextSafe, writeFileAtomic } from "./base.js";

export function findDeFactoLedger(projectRoot) {
  const EXCLUDE = /^(readme|agents|claude|changelog|changes|license|handoff|交接|说明|index)\./i;
  let entries;
  try {
    entries = fs.readdirSync(projectRoot, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const e of entries) {
    if (!e.isFile()) continue;
    if (!/\.(md|markdown|txt)$/i.test(e.name)) continue;
    if (EXCLUDE.test(e.name)) continue;

    if (!/(台账|ledger|进度|状态|status|progress)/i.test(e.name)) continue;
    let lines = 0;
    try {
      lines = countLines(readTextSafe(path.join(projectRoot, e.name)) ?? "");
    } catch {

    }
    return { name: e.name, lines };
  }
  return undefined;
}

export function mergeGitignore(projectRoot, lines) {
  const file = path.join(projectRoot, ".gitignore");
  try {
    if (fs.lstatSync(file).isSymbolicLink()) {
      throw new Error("拒绝写入：.gitignore 是符号链接");
    }
  } catch (e) {
    if (String(e?.message ?? "").includes("符号链接")) throw e;
  }
  if (!isUnderReal(projectRoot, file).ok) {
    throw new Error("拒绝写入：.gitignore 路径逃出了项目根");
  }
  const existing = readTextSafe(file);
  const had = existing === undefined ? "" : existing;
  const present = new Set(
    had
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((l) => l.trim())
  );
  const missing = lines.filter((l) => l !== "" && !present.has(l));
  if (existing !== undefined && missing.length === 0) {
    return { changed: false, added: [], path: file, created: false };
  }
  let next = had;
  if (next !== "" && !next.endsWith("\n")) next += "\n";
  if (missing.length > 0) {
    if (next !== "") next += "\n";
    next += "# 由 dsh-ledger-memory 追加\n";
    for (const l of missing) next += l + "\n";
  } else if (next === "") {
    next = "# 由 dsh-ledger-memory 创建\n";
  }
  ensureDir(path.dirname(file));
  const _w = writeFileAtomic(file, next);
  if (_w.ok !== true) throw new Error(String(_w.reason ?? "原子写失败"));
  return { changed: true, added: missing, path: file, created: existing === undefined };
}

export function stageOutcomeOf(r, wanted) {
  const wantedList = Array.isArray(wanted) ? wanted.filter((p) => typeof p === "string" && p !== "") : [];
  const skipped = Array.isArray(r?.skipped) ? r.skipped : [];
  const attempted = wantedList.filter((p) => !skipped.includes(p));
  const really = r?.ok === true && attempted.length > 0;

  return {
    staged: really,
    stagedPaths: really ? attempted : [],
    stagedSkipped: skipped,
    stagedNote:
      really
        ? skipped.length > 0
          ? `已 stage：${attempted.join("、")}；被 .gitignore 挡住（预期）：${skipped.join("、")}`
          : undefined
        : skipped.length > 0
          ? `全部被 .gitignore 挡住（预期行为）：${skipped.join("、")}`
          : r?.stderr || r?.error || r?.note || "git add 没有加进任何路径",
  };
}
