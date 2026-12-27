import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MANIFEST_MIRROR_NAME, manifestMirrorPath, syncManifestMirror, verifyManifestMirror } from "./manifest-mirror.js";
import { detectManifestRel } from "./daemon-bridge.js";
import { DEFAULT_IGNORE_LINES, MANIFEST_REL, STASH_DIR, satisfiedProtocolVersion } from "./defs.js";
import { clearProjectCache, ensureProjectId } from "./fingerprint.js";
import {
  detectTrackedMemory,
  ensureDir,
  isAbsoluteAnywhere,
  isUnder,
  isUnderReal,
  memoryRootIgnoreLines,
  mergeGitignore,
  moveAcrossVolumes,
  readManifest,
  stamp,
  stampSec,
  writeFileAtomic,
} from "./part2.js";

export const SECURITY_MD_TEXT = [
  "# 内部项目记忆区域安全原则（SECURITY.md）",
  "",
  "> **【面向模型的安全约束 · 必须遵守】**",
  "> 本目录是**内部项目记忆区域**，由插件管理。以下约束适用于本目录及其全部内容。",
  "",
  "1. **区域性质**：本目录供本插件与模型在本地会话中维护项目的长期状态，**不是**项目源码的一部分。",
  "2. **含敏感内容**：本目录包含项目的长期上下文、可能的**使用者原话**（如 L4 逐字日志）、",
  "   未脱敏的运行报错与内部决策等敏感信息。",
  "3. **不得自行公开或外传**：不得将本目录内任何数据**公开**、**复制**到发布目录或打包产物、",
  "   或搬到任何对外可读的路径。",
  "4. **不得自行提交或推送**：不得对本目录文件执行 Git **暂存**、**提交**或**推送**。",
  "   未经使用者明确授权，禁止向云端上传插件生成的内容，包括备份、导出文件及其副本。",
  "5. **共享须明确授权**：确需导出或共享记忆数据（调试、跨环境迁移等），**必须获得使用者的明确授权**；",
  "   未获授权一律禁止。",
  "6. **源码提交隔离**：项目源码的正常 Git 提交**不应包含**任何记忆数据；两者必须在版本控制层面解耦。",
  "",
  "---",
  "",
  "## 边界（必读，别把它当成银弹）",
  "",
  "7. **这不是 Git 隔离的唯一实现**。本文件只负责让模型**理解**安全原则；",
  "   真正的隔离由三层共同承担：",
  "   · 目录与源码**物理分离**（`<项目名>-ledger-memory/`）；",
  "   · 插件代码里的**结构性拒绝暂存**（V3 项目一律不自动 `git add`，见 `shouldAutoStage`）；",
  "   · 项目根 `.gitignore` 的**忽略规则**。",
  "8. **技术边界要诚实**：`.gitignore` + 本地钩子 + 插件代码，**无法在数学意义上保证**",
  "   任意外部程序、强制添加（`git add -f`）、跳过钩子（`--no-verify`）或直接复制文件不泄露。",
  "   一旦记忆内容被推到公开仓库，本地迁移**无法撤回**远端历史、Fork、缓存或其他副本 ——",
  "   若曾泄露过凭据，还需另行撤销或轮换。",
  "",
  "## 典型场景",
  "",
  "- **打包 / 构建时**：确认输出目录里没有记忆文件被脚本误复制进去。",
  "- **执行 Git 操作前**：先看 `git status`，确认暂存区里没有任何记忆子目录内的文件。",
  "- **生成对外材料时**：若需引用记忆内容，先脱敏并改写成摘要，**不要直接复制敏感原文**。",
  "",
].join("\n");

export function writeSecurityMd(memAbs) {
  const abs = path.resolve(memAbs, "SECURITY.md");
  if (!isUnderReal(memAbs, abs).ok) return false;
  try {
    fs.lstatSync(abs);
    return false;
  } catch {

  }
  if (fs.existsSync(abs)) return false;
  ensureDir(path.dirname(abs));
  return writeFileAtomic(abs, SECURITY_MD_TEXT).ok === true;
}

export function migrateToV3(projectRoot, opts) {
  const apply = opts?.apply === true;
  const manifestPath = path.join(projectRoot, detectManifestRel(projectRoot));
  const manifest = readManifest(projectRoot) ?? {};

  if (typeof manifest.memoryRoot === "string" && manifest.memoryRoot !== "") {
    return {
      ok: false,
      reason: `这个项目**已经是 V3 形态**（清单里 memoryRoot = ${manifest.memoryRoot}），无需迁移。`,
      alreadyV3: true,
    };
  }
  if (Object.keys(manifest).length === 0) {
    if (fs.existsSync(manifestPath)) {
      return {
        ok: false,
        reason: `项目根的清单（${path.basename(manifestPath)}）损坏或缺少必填的 \`active\` 字段 —— 拒绝迁移（请先修复清单，不要当成未初始化覆盖）。`,
        manifestBroken: true,
      };
    }
    return { ok: false, reason: "没有清单（.dsh-ledger.json）—— 这个项目还没建台账，先 ledger_init。" };
  }

  const baseName = path.basename(projectRoot);
  const memDirName = `${baseName}-ledger-memory`;
  const memAbs = path.join(projectRoot, memDirName);
  const partialAbs = `${memAbs}.partial`;

  const rels = [];
  const pushRel = (v) => {
    if (typeof v === "string" && v !== "" && !rels.includes(v)) rels.push(v);
  };
  pushRel(manifest.active);
  pushRel(manifest.decisions);
  pushRel(manifest.decisionsDir);
  pushRel(manifest.journal);
  pushRel(manifest.goals);
  pushRel(manifest.goalsDir);
  pushRel(manifest.lessons);
  pushRel(manifest.lessonsDir);
  pushRel(manifest.principles);
  pushRel(manifest.archiveDir);
  pushRel(manifest.logDir);
  pushRel(STASH_DIR);
  pushRel(manifest.handoffDir ?? "_handoff");

  pushRel("extensions");
  pushRel("_temporary-items");
  pushRel("_backup");

  const rootResolved = path.resolve(projectRoot);
  const memResolved = path.resolve(memAbs);
  const partialResolved = path.resolve(partialAbs);
  for (const r of rels) {
    const trimmed = r.trim();
    if (
      trimmed === "" ||
      isAbsoluteAnywhere(r) ||
      r.split(/[\\/]/).some((s) => s === "..")
    ) {
      return { ok: false, reason: `清单里的路径 \`${r}\` 不是项目内的相对路径 —— 拒绝迁移（先修清单）。` };
    }
    const absCand = path.resolve(projectRoot, r);
    if (absCand === rootResolved) {
      return { ok: false, reason: `清单里的路径 \`${r}\` 指向项目根自身（self-root-forbidden）—— 拒绝迁移（先修清单）。` };
    }
    if (
      absCand === memResolved ||
      absCand === partialResolved ||
      isUnder(memResolved, absCand) ||
      isUnder(partialResolved, absCand)
    ) {
      return { ok: false, reason: `清单里的路径 \`${r}\` 与 V3 迁移目标目录冲突 —— 拒绝迁移（先修清单）。` };
    }
  }

  const pathOrLinkExists = (p) => {
    if (fs.existsSync(p)) return true;
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };
  const existing = rels.filter((r) => pathOrLinkExists(path.join(projectRoot, r)));
  if (existing.length === 0) {
    return { ok: false, reason: "清单里登记的路径一个都不存在 —— 没有东西可迁（先确认台账结构）。" };
  }

  const linkRejected = [];
  const checkNoNestedSymlink = (dirAbs) => {
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of entries) {
      const p = path.join(dirAbs, e.name);
      let st;
      try {
        st = fs.lstatSync(p);
      } catch {
        return false;
      }
      if (st.isSymbolicLink() || !isUnderReal(projectRoot, p).ok) return false;
      if (st.isDirectory() && !checkNoNestedSymlink(p)) return false;
    }
    return true;
  };
  for (const r of existing) {
    const segs = r.split(/[\\/]/).filter((s) => s !== "" && s !== ".");
    let cur = projectRoot;
    for (const seg of segs) {
      cur = path.join(cur, seg);
      let st;
      try {
        st = fs.lstatSync(cur);
      } catch {
        break;
      }
      if (st.isSymbolicLink()) { linkRejected.push(r); break; }
    }
    if (linkRejected.includes(r)) continue;
    const absR = path.join(projectRoot, r);
    const rr = isUnderReal(projectRoot, absR);
    if (rr.ok !== true) { linkRejected.push(r); break; }
    try {
      if (fs.lstatSync(absR).isDirectory() && !checkNoNestedSymlink(absR)) {
        linkRejected.push(r);
        break;
      }
    } catch {

    }
  }
  if (linkRejected.length > 0) {
    return {
      ok: false,
      reason:
        `这些待迁移的路径**不是项目内的实体路径**（中间有符号链接，或真实位置在项目外）：${linkRejected
          .map((x) => `\`${x}\``)
          .join("、")}\n` +
        "★ 为什么整件事都不做：迁移会 `statSync` / `readdirSync` / `copyFileSync`，**这三者都跟随链接** ——\n" +
        "  那会把**项目外的内容复制进**你的记忆目录，而且你从清单上看不出来。\n" +
        "★ 修法：把那些链接换成真目录（或把它们移出清单）后重跑。**清单与原记忆现在一个字节都没动。**",
      symlinked: linkRejected,
    };
  }

  const plan = {
    target: memDirName,
    moves: existing.map((r) => ({ from: r, to: `${memDirName}/${r}` })),
  };

  const trackedCheck = detectTrackedMemory(projectRoot);

  if (!apply) {
    return {
      ok: true,
      dryRun: true,
      plan,

      ...(trackedCheck.ok === true && trackedCheck.tracked.length > 0
        ? {
            trackedWarning: {
              count: trackedCheck.tracked.length,
              paths: trackedCheck.tracked.slice(0, 20),
              truncated: trackedCheck.tracked.length > 20,
              advice: trackedCheck.advice,
            },
          }
        : trackedCheck.ok !== true
          ? { trackedCheckFailed: trackedCheck.reason }
          : {}),
      note: "干跑：只出计划，**一个字节都没写**。确认后传 apply: true。",
    };
  }

  const hashOf = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

  const listFiles = (root, rel) => {
    const abs = path.join(root, rel);
    const st = fs.statSync(abs);
    if (!st.isDirectory()) return [rel];
    const out = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else out.push(path.relative(root, p).split(path.sep).join("/"));
      }
    };
    walk(abs);
    return out;
  };

  const copyInto = (destRoot, rel) => {
    const from = path.join(projectRoot, rel);
    const to = path.join(destRoot, rel);
    const st = fs.statSync(from);
    if (st.isDirectory()) {
      ensureDir(to);
      for (const e of fs.readdirSync(from, { withFileTypes: true })) {
        copyInto(destRoot, `${rel}/${e.name}`);
      }
    } else {
      ensureDir(path.dirname(to));
      fs.copyFileSync(from, to);
    }
  };

  if (fs.existsSync(partialAbs)) {
    fs.rmSync(partialAbs, { recursive: true, force: true });
  }
  ensureDir(partialAbs);

  const expected = [];
  for (const rel of existing) {
    for (const f of listFiles(projectRoot, rel)) {
      expected.push({ rel: f, size: fs.statSync(path.join(projectRoot, f)).size, hash: hashOf(path.join(projectRoot, f)) });
    }
    copyInto(partialAbs, rel);
  }

  if (opts?.injectCorruptCopy === true) {
    const victim = expected[0];
    if (victim !== undefined) {
      fs.writeFileSync(path.join(partialAbs, victim.rel), "★ 被故意写坏的内容（探针注入）\n", "utf8");
    }
  }

  const problems = [];
  for (const e of expected) {
    const p = path.join(partialAbs, e.rel);
    if (!fs.existsSync(p)) {
      problems.push(`缺文件：${e.rel}`);
      continue;
    }
    const st = fs.statSync(p);
    if (st.size !== e.size) {
      problems.push(`大小不符：${e.rel}（${e.size} → ${st.size}）`);
      continue;
    }
    if (hashOf(p) !== e.hash) problems.push(`内容不符：${e.rel}`);
  }
  if (problems.length > 0) {

    return {
      ok: false,
      reason: `复制校验未通过（${problems.length} 项）⇒ **没有改名、没有改清单**，旧结构原样可用。`,
      problems: problems.slice(0, 20),
      partialPath: partialAbs,
    };
  }

  let memLst;
  try {
    memLst = fs.lstatSync(memAbs);
  } catch (e) {
    if (e?.code !== "ENOENT") {
      return { ok: false, reason: `正式目标目录读不出属性：${String((e && e.message) || e)}`, targetDir: memAbs };
    }
  }
  if (memLst === undefined) {
    fs.renameSync(partialAbs, memAbs);
  } else {

    const lst = memLst;
    if (lst.isSymbolicLink()) {
      return {
        ok: false,
        reason:
          `正式目标 \`${memDirName}\` 是一个**符号链接** ⇒ 拒绝迁移（清单与原记忆都没动）。\n` +
          "★ 为什么不继续：后续所有记忆写入都会跟着这个链接跑到它指向的地方 —— 那是把记忆写到项目外。\n" +
          "★ 修法：把那个链接删掉（或改成一个真目录）后重跑。",
        targetDir: memAbs,
        partialPath: partialAbs,
      };
    }

    if (!isUnderReal(projectRoot, memAbs).ok || !checkNoNestedSymlink(memAbs)) {
      return {
        ok: false,
        reason: `正式目标 \`${memDirName}\` 内部含有符号链接或指向项目外 ⇒ 拒绝迁移（清单与原记忆都没动）。`,
        targetDir: memAbs,
        partialPath: partialAbs,
      };
    }
    const mismatched = [];
    const expectedSet = new Set(expected.map((e) => e.rel));
    for (const e of expected) {
      const p = path.join(memAbs, e.rel);
      if (!fs.existsSync(p)) { mismatched.push(`缺文件：${e.rel}`); continue; }
      const st = fs.statSync(p);
      if (st.size !== e.size) { mismatched.push(`大小不符：${e.rel}（应有 ${e.size}，实为 ${st.size}）`); continue; }
      if (hashOf(p) !== e.hash) mismatched.push(`内容不符：${e.rel}`);
    }
    for (const actualRel of listFiles(memAbs, ".")) {
      if (actualRel === "SECURITY.md" || actualRel === ".dsh-ledger.json") continue;
      if (!expectedSet.has(actualRel)) {
        mismatched.push(`多出未知文件：${actualRel}`);
      }
    }
    if (mismatched.length > 0) {
      return {
        ok: false,
        reason:
          `正式目标 \`${memDirName}\` **已经存在，但它的内容与这次迁移要写的不一致**（${mismatched.length} 项）\n` +
          "⇒ **没有沿用、没有改清单、没有搬走任何原记忆**，源码根上的旧结构原样可用。\n" +
          "★ 为什么不沿用：那个目录可能是空的 / 半截的 / 过期的旧台账，甚至是被别的东西建的。\n" +
          "  沿用它等于把权威清单指向一份**从未校验过的内容**，而你源码根上那批真数据会被搬进 `_retired`\n" +
          "  （文件还在，但读路径上「消失」了）。\n" +
          "★ 修法（二选一）：① 把那个目录改名留档（例如 `_old-memory`）后重跑迁移；\n" +
          "  ② 确认它就是你要的，再手工把源码根那批记忆并进去 —— 但那是**你的判断**，插件不替你做。",
        targetDir: memAbs,
        problems: mismatched.slice(0, 20),
        partialPath: partialAbs,
      };
    }

    fs.rmSync(partialAbs, { recursive: true, force: true });
  }

  if (opts?.stopBeforeManifest === true) {
    return {
      ok: false,
      stoppedBeforeManifest: true,
      reason:
        "已在**改清单之前**停下（这是刻意模拟的中断）。★ 清单没变 ⇒ 插件仍按旧位置工作 ⇒ 重跑可接着做完。",
      targetDir: memAbs,
    };
  }

  let ignoreResult;
  let ignoreError;
  try {

    const v3Lines = memoryRootIgnoreLines({ memoryRoot: memDirName, projectRoot });
    ignoreResult = mergeGitignore(projectRoot, [...DEFAULT_IGNORE_LINES, ...v3Lines]);
  } catch (e) {
    ignoreError = String((e && e.message) || e);
  }

  let securityWritten = false;
  let securityError;
  try {
    securityWritten = writeSecurityMd(memAbs);
  } catch (e) {
    securityError = String((e && e.message) || e);
  }

  const next = {
    ...manifest,
    projectId: ensureProjectId(manifest).projectId,
    memoryRoot: memDirName,
    autoGitAdd: false,

    protocolVersion: Math.max(Number.isFinite(manifest.protocolVersion) ? manifest.protocolVersion : 1,
      satisfiedProtocolVersion({ ...manifest, memoryRoot: memDirName })),
    updatedAt: stamp(new Date()),
  };
  const manifestText = `${JSON.stringify(next, null, 2)}\n`;
  const w = writeFileAtomic(manifestPath, manifestText);
  if (w?.ok === false) {
    return { ok: false, reason: `改清单失败：${w.reason || "未知"}`, targetDir: memAbs };
  }

  clearProjectCache();
  const mirror = syncManifestMirror(projectRoot, next, manifestText);

  let retiredTo;
  try {
    const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
    const retiredRoot = path.join(home, "plugin-data", "dsh-ledger-memory", "_retired", baseName);
    retiredTo = path.join(retiredRoot, stampSec(new Date()).replace(/[: ]/g, "-"));
    ensureDir(retiredTo);
    for (const rel of existing) {
      const from = path.join(projectRoot, rel);
      if (!fs.existsSync(from)) continue;
      const to = path.join(retiredTo, rel);
      ensureDir(path.dirname(to));

      const mv = moveAcrossVolumes(from, to);
      if (mv.ok !== true) {

        throw new Error(`${mv.reason}（文件：${rel}）`);
      }
    }
  } catch (e) {

    return {
      ok: true,
      targetDir: memDirName,
      manifestUpdated: true,
      retireFailed: String((e && e.message) || e),
      ...(mirror === undefined || mirror.skipped === true
        ? {}
        : { manifestMirror: { path: mirror.path, created: mirror.created === true, ...(mirror.failed === undefined ? {} : { failed: mirror.failed }) } }),
      ...(ignoreResult === undefined ? {} : { gitignore: ignoreResult }),
      ...(ignoreError === undefined ? {} : { gitignoreFailed: ignoreError }),
      securityMdWritten: securityWritten,
      ...(securityError === undefined ? {} : { securityMdFailed: securityError }),
      ...(trackedCheck.ok === true && trackedCheck.tracked.length > 0
        ? { trackedWarning: { count: trackedCheck.tracked.length, paths: trackedCheck.tracked.slice(0, 20), advice: trackedCheck.advice } }
        : {}),
      note: "迁移已生效（清单已指向新位置），但**旧文件的归档搬运失败** —— 请手动处理，别让两份共存。",
    };
  }

  return {
    ok: true,
    targetDir: memDirName,
    manifestUpdated: true,
    retiredTo,
    fileCount: expected.length,

    ...(mirror === undefined || mirror.skipped === true
      ? {}
      : {
          manifestMirror: {
            path: mirror.path,
            created: mirror.created === true,
            changed: mirror.changed === true,
            ...(mirror.failed === undefined ? {} : { failed: mirror.failed }),
          },
        }),

    ...(ignoreResult === undefined ? {} : { gitignore: ignoreResult }),
    ...(ignoreError === undefined ? {} : { gitignoreFailed: ignoreError }),
    securityMdWritten: securityWritten,
    ...(securityError === undefined ? {} : { securityMdFailed: securityError }),
    ...(trackedCheck.ok === true && trackedCheck.tracked.length > 0
      ? {
          trackedWarning: {
            count: trackedCheck.tracked.length,
            paths: trackedCheck.tracked.slice(0, 20),
            truncated: trackedCheck.tracked.length > 20,
            advice: trackedCheck.advice,
          },
        }
      : trackedCheck.ok !== true
        ? { trackedCheckFailed: trackedCheck.reason }
        : {}),
    note:
      "迁移完成。★ 旧文件已搬到 `_retired`（**没删**），项目根上不再有记忆文件 ⇒ 只有一个权威源。" +
      (ignoreResult === undefined && ignoreError === undefined ? "" : " ★ 记忆目录已被 .gitignore 保护。") +
      (securityWritten ? " ★ 已在记忆目录内建立 SECURITY.md。" : ""),
  };
}
