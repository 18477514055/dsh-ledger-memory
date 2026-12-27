import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { inCrossProject, recordVisitorAudit } from './project-access.js';
import { AUDIT_KINDS, AUDIT_KIND_ARCHIVE, AUDIT_KIND_GOALS, AUDIT_KIND_JOURNAL, AUDIT_KIND_LESSONS, AUDIT_KIND_PRINCIPLE, AUDIT_KIND_WRITE, CHECKPOINT_TOOL, CONFORMANCE, DEFAULT_IGNORE_LINES, DEFAULT_READ_LEVELS, LOG_DEFAULT_LIMIT, LOG_LEVEL_NAMES, LOG_MAX_LIMIT, MANIFEST_REL, MAX_ARCHIVE_LIST, MAX_READ_CHARS, NOTE_KINDS, OK_SCHEMA, PRECEDENCE_PROJECT, PRESERVE_HEADING, PRINCIPLE_GRANT_TOOL, PROTOCOL_REQUIREMENTS, PROTOCOL_VERSION, satisfiedProtocolVersion, ROOT_PARAM, name } from "./defs.js";

import { archiveSegmentOf, bodyLineCount, bumpRevision, changeRegisterLine, changeRegisterMaxOf, currentSettings, fnv1a, lockStorePath, lockedRootOf, lostEntries, lostLines, manifestRevision, numOf, precedenceIsProject, precedenceValue, recordBlockHistory, sessionTag, setProjectLock, skeletonOf, splitChangeRegister, tagOfId, weightBlocks, withChangeRegister } from "./part1.js";
import { archiveStamp, conformanceOf, consumePrincipleGrant, countLines, defaultLogLevels, ensureDir, fail, findWorkspaceRoot, git, gitAdd, goalStampMs, handoffFileName, ignoreStateOf, inspect, isAbsoluteAnywhere, isUnder, isUnderReal, logDirOf, logFileRel, lossless, memoryBaseOf, memoryRootIgnoreLines, mergeGitignore, noteFileName, parseGoalCards, parseLevels, parseLogLine, principleGrantOf, projectRootOf, readManifest, readTextSafe, refuseIfMemoryRootUnsafe, renderNote, shouldAutoStage, stageOutcomeOf, stamp, stampSec, toGitRel, writeFileAtomic, writePrinciples } from "./part2.js";
import { noteLedgerTouched, renderResult, rootFromExec } from "./part3.js";
import { migrateToV3, writeSecurityMd } from "./part7.js";

import { evidenceScopes, searchEvidence } from './continuity-evidence.js';
import { inspectReadDecorations } from './memory-map-delivery.js';
import { lookupRuleNotes } from './memory-map-engine.js';

import { syncManifestMirror, writeManifestSynced } from "./manifest-mirror.js";
import { detectManifestRel, preserveManifestFileTag } from "./daemon-bridge.js";
import { applyFingerprint3, clearProjectCache, ensureProjectId, projectOf, readFingerprint3 } from "./fingerprint.js";
import { backupBeforeWrite } from "./backup.js";
import { refuseMemoryRoleCollision } from "./memory-role-guard.js";
import { workItemSchema, workActions, writeItem, runWorkAction, capOf, planCooling, saveCooling, pressure } from './work-items.js';
import { withWorkLock, holdDraft, failWork, checkedBody } from './work-storage.js';
export { renderPendingWork, listOpenWork } from './work-items.js';
import {
  V5_PROTOCOL_VERSION,
  V5_STATUS_LIST,
  applyV5HeaderToText,
  commitV5UpgradeBatch,
  markV5CardSuperseded,
  nextV5UpgradeBatch,
  rebindV5ProjectCards,
  v5NormalizeList,
} from "./v5-protocol.js";
import {
  buildV5BlockArchivePlan,
  evaluateV5CoolingCandidates,
  extractV5ActiveBlocks,
  readV5WorkMeter,
  touchV5BlockUsage,
} from "./v5-cooling.js";
import { updateV5SessionHotState } from "./v5-state.js";

import {
  cardDirLabel,
  v5CardText,
  cardDirAbs,
  cardModeOf,

  entryTocOf,
  isSafeCardKey,
  kindLocationOf,
  listCards,
  readEntryUnified,
  readKindRaw,
  renderCardIndex,
  sliceEntryByKey,
  splitFileIntoCards,
  splitIntoCardParts,
  writeCard,
  writeCardIndex,
  writeKindCard,
} from "./card-ops.js";

export { sliceEntryByKey, entryTocOf } from "./card-ops.js";

import { defineInitTool } from "./init-tool.js";
export { defineInitTool } from "./init-tool.js";

export function repairConformance(root, opts) {
  const apply = opts?.apply === true;
  const info = inspect(root);

  if (apply) {
    const unsafeConf = refuseIfMemoryRootUnsafe(info);
    if (unsafeConf !== undefined) return { ...unsafeConf, conformance: conformanceOf(info) };
  }
  const conf = conformanceOf(info);
  const actions = [];
  const skipped = [];

  if (apply && conf.verdict === CONFORMANCE.NONE) {

    return {
      ok: false,
      reason:
        "这个项目还没有台账结构。补字段式的修复对它没有意义 —— 需要 AI 用 `ledger_init` " +
        "按项目类型**设计**一套，所以请走那条路。",
      conformance: conf,
      hint: "ledger_init",
    };
  }
  if (conf.verdict === CONFORMANCE.OK) {
    return { ok: true, changed: false, conformance: conf, actions: [], note: "本来就合规，无需改动。" };
  }

  const manifestPath = path.join(root, detectManifestRel(root));
  const prev = readManifest(root) ?? {};
  const nextManifest = preserveManifestFileTag(prev, { ...prev });
  let manifestTouched = false;

  if (prev.active === undefined && typeof info.activeRel === "string" && info.activeRel !== "") {
    nextManifest.active = info.activeRel;
    manifestTouched = true;
    actions.push(`清单补登记 \`active: "${info.activeRel}"\``);
  }
  if ((info.manifest !== undefined || manifestTouched) && prev.revision === undefined) {
    nextManifest.revision = 0;
    manifestTouched = true;
    actions.push("清单补 `revision: 0`");
  }

  const decMode = cardModeOf(info, "decisions");
  if (decMode.card === true) {
    const mBase = memoryBaseOf(info, root);
    const dirAbs = path.resolve(mBase, decMode.dirRel);
    if (!isUnderReal(mBase, dirAbs).ok) {
      skipped.push(`决策卡片目录路径逃出项目根，跳过：${decMode.dirRel}`);
    } else if (!fs.existsSync(dirAbs)) {
      if (apply) {
        ensureDir(dirAbs);
        actions.push(`创建卡片目录 \`${decMode.dirRel}\``);
      } else {
        actions.push(`将创建卡片目录 \`${decMode.dirRel}\``);
      }
    }
    if (isUnderReal(mBase, dirAbs).ok && info.decisionsRel !== undefined) {
      const legacyAbs = path.resolve(mBase, info.decisionsRel);
      const existingCards = fs.existsSync(dirAbs) ? listCards(mBase, decMode.dirRel).length : 0;
      if (existingCards === 0 && isUnderReal(mBase, legacyAbs).ok && fs.existsSync(legacyAbs)) {
        const legacyParts = splitIntoCardParts(readTextSafe(legacyAbs) ?? "", "decisions");
        if (legacyParts.length > 0) {
          if (apply) {
            ensureDir(dirAbs);
            for (const p of legacyParts) writeCard(mBase, decMode.dirRel, p.key, p.text, { kind: "decisions" });
            writeCardIndex(mBase, decMode.dirRel, cardDirLabel("decisions"));
            actions.push(`往卡片目录 \`${decMode.dirRel}\` 里补决策卡（共 ${legacyParts.length} 张）`);
          } else {
            actions.push(`将往卡片目录 \`${decMode.dirRel}\` 里补决策卡（共 ${legacyParts.length} 张）`);
          }
        }
      }
    }
  }
  const hasDecisionCards = (() => {
    if (decMode.card !== true) return false;
    const mBase = memoryBaseOf(info, root);
    const dirAbs = path.resolve(mBase, decMode.dirRel);
    return isUnderReal(mBase, dirAbs).ok && fs.existsSync(dirAbs) && listCards(mBase, decMode.dirRel).length > 0;
  })();
  if (info.decisionsRel === undefined) {
    if (decMode.card !== true) skipped.push("连候选名都没找到决策记录：它该叫什么需要 AI 决定（结构问题），本次不动");
  } else if (!hasDecisionCards) {
    const mBase = memoryBaseOf(info, root);
    const abs = path.resolve(mBase, info.decisionsRel);
    let hasLstat = false;
    try {
      fs.lstatSync(abs);
      hasLstat = true;
    } catch {
      hasLstat = false;
    }
    if (!isUnderReal(mBase, abs).ok || (!fs.existsSync(abs) && hasLstat)) {
      skipped.push(`决策记录路径逃出项目根，跳过：${info.decisionsRel}`);
    } else if (fs.existsSync(abs)) {
      if (info.decisionsSource !== "manifest") {
        nextManifest.decisions = info.decisionsRel;
        manifestTouched = true;
        actions.push(`把已存在的决策记录 \`${info.decisionsRel}\` 登记进清单（不改文件内容）`);
      }
    } else if (apply) {
      ensureDir(path.dirname(abs));
      writeFileAtomic(abs, `# 关键决策记录\n\n> 长期决策记在这里，**不参与归档、永久保留**。\n`);
      nextManifest.decisions = info.decisionsRel;
      manifestTouched = true;
      actions.push(`新建空的决策记录 \`${info.decisionsRel}\` 并登记进清单`);
    } else {
      actions.push(`将新建空的决策记录 \`${info.decisionsRel}\` 并登记进清单`);
    }
  }

  if (info.archiveRel === undefined) {
    skipped.push("连候选名都没找到归档目录：它该叫什么需要 AI 决定（结构问题），本次不动");
  } else {

    const mBase = memoryBaseOf(info, root);
    const abs = path.resolve(mBase, info.archiveRel);
    if (!isUnderReal(mBase, abs).ok) {
      skipped.push(`归档目录路径逃出项目根，跳过：${info.archiveRel}`);
    } else if (fs.existsSync(abs)) {
      if (info.archiveSource !== "manifest") {
        nextManifest.archiveDir = info.archiveRel;
        manifestTouched = true;
        actions.push(`把已存在的归档目录 \`${info.archiveRel}\` 登记进清单（不动目录）`);
      }
    } else if (apply) {
      ensureDir(abs);
      nextManifest.archiveDir = info.archiveRel;
      manifestTouched = true;
      actions.push(`新建归档目录 \`${info.archiveRel}\` 并登记进清单`);
    } else {
      actions.push(`将新建归档目录 \`${info.archiveRel}\` 并登记进清单`);
    }
  }

  const protoNow = conf.protocol;
  if (protoNow !== undefined) {
    for (const g of protoNow.missing) {
      if (g.mechanical !== true) {
        skipped.push(`协议缺口「${g.label}」**需要 AI 判断**（先 ledger_migrate 再登记键），本工具不动`);
        continue;
      }

      for (const key of g.keys) {

        const dirRel = key === "logDir" ? "_ledger-log" : key;

        const mBaseRc = memoryBaseOf(info, root);
        const abs = path.resolve(mBaseRc, dirRel);
        if (!isUnderReal(mBaseRc, abs).ok) {
          skipped.push(`协议缺口 ${key} 的目录路径逃出项目根，跳过：${dirRel}`);
          continue;
        }
        if (fs.existsSync(abs)) {
          if (fs.statSync(abs).isDirectory()) {
            nextManifest[key] = dirRel;
            manifestTouched = true;
            actions.push(`把已存在的日志目录 \`${dirRel}\` 登记进清单（不动目录内容）`);
          } else {
            skipped.push(`${dirRel} 已存在但不是目录，跳过（不擅自改名或删除）`);
          }
        } else if (apply) {
          ensureDir(abs);
          nextManifest[key] = dirRel;
          manifestTouched = true;
          actions.push(`新建日志目录 \`${dirRel}\` 并登记进清单`);
        } else {
          actions.push(`将新建日志目录 \`${dirRel}\` 并登记进清单`);
        }
      }
    }
  }

  let mirrorRepairEarly;
  const v3Now = (() => {
    if (typeof info.memoryRoot !== "string" || info.memoryRoot === "") return undefined;
    const mBase = memoryBaseOf(info, root);
    return isUnderReal(root, mBase).ok === true ? mBase : undefined;
  })();
  if (v3Now !== undefined) {

    const v3Reasons = Array.isArray(conf.reasons) ? conf.reasons : [];
    const wantsSec = v3Reasons.some((r) => String(r).includes("SECURITY.md"));
    const wantsIgnore = v3Reasons.some((r) => String(r).includes(".gitignore"));
    const wantsMirror = v3Reasons.some((r) => String(r).includes("镜像"));

    if (wantsSec) {
      const secAbs = path.resolve(v3Now, "SECURITY.md");
      if (isUnderReal(v3Now, secAbs).ok === true && !fs.existsSync(secAbs)) {
        if (apply) {
          ensureDir(v3Now);
          if (writeSecurityMd(v3Now)) {
            actions.push(`写入 \`${info.memoryRoot}/SECURITY.md\`（正文为插件内置模板）`);
          }
        } else {
          actions.push(`将写入 \`${info.memoryRoot}/SECURITY.md\``);
        }
      }
    }

    if (wantsIgnore) {
      const lines2 = memoryRootIgnoreLines(info);
      if (Array.isArray(lines2) && lines2.length > 0) {
        const giAbs = path.join(root, ".gitignore");
        const cur = fs.existsSync(giAbs) ? fs.readFileSync(giAbs, "utf8") : "";
        const curLines = cur.split("\n");
        const need = lines2.filter((ln) => !curLines.some((l) => l.trim() === ln.trim()));

        const needForNegation = lines2.filter((ln) => {
          const st = ignoreStateOf(ln.replace(/^\/+/, "").replace(/\/+$/, ""), cur);
          return st.ignored !== true;
        });

        if (need.length > 0) {
          if (apply) {
            mergeGitignore(root, lines2);
            actions.push(`往 \`.gitignore\` 追加 ${need.map((x) => `\`${x}\``).join("、")}`);
          } else {
            actions.push(`将往 \`.gitignore\` 追加 ${need.map((x) => `\`${x}\``).join("、")}`);
          }
        } else if (needForNegation.length > 0) {

          const extra = needForNegation;
          if (apply) {

            let next = cur;
            if (next !== "" && !next.endsWith("\n")) next += "\n";
            next += "\n# 由 dsh-ledger-memory 追加（覆盖上面的 ! 反选行）\n";
            for (const l of extra) next += l + "\n";
            const _wGi = writeFileAtomic(giAbs, next);
            if (_wGi.ok !== true) return { ok: false, reason: "repairConformance: .gitignore 修复失败: " + String(_wGi.reason ?? "原子写失败") };
            actions.push(
              `在 \`.gitignore\` 末尾重新压回 ${extra.map((x) => `\`${x}\``).join("、")}` +
                "（原有那条被后面的 `!` 反选行覆盖，Git 只认最后一条匹配）",
            );
          } else {
            actions.push(
              `将在 \`.gitignore\` 末尾重新压回 ${extra.map((x) => `\`${x}\``).join("、")}` +
                "（原有那条被后面的 `!` 反选行覆盖，Git 只认最后一条匹配）",
            );
          }
        }
      }
    }

    if (wantsMirror && apply && !manifestTouched) {
      if (!nextManifest.projectId) nextManifest.projectId = ensureProjectId(nextManifest).projectId;
      const text = JSON.stringify(nextManifest, null, 2) + "\n";
      const mr = syncManifestMirror(root, nextManifest, text);
      if (mr !== undefined && mr.skipped !== true) {
        mirrorRepairEarly = mr;
        if (mr.ok !== false && mr.changed === true) {
          actions.push(`用权威清单重写镜像 \`${info.memoryRoot}/${detectManifestRel(root)}\``);
        }
      }
    } else if (wantsMirror && !apply) {
      actions.push(`将用权威清单重写镜像 \`${info.memoryRoot}/${detectManifestRel(root)}\``);
    }
  }

  if (conf.needsAI.length > 0) {
    for (const n of conf.needsAI) skipped.push(`留给 AI：${n}`);
  }

  let wroteManifest = false;

  let mirrorRepair = mirrorRepairEarly;
  if (apply && manifestTouched) {
    if (!nextManifest.projectId) nextManifest.projectId = ensureProjectId(nextManifest).projectId;
    const w = writeManifestSynced(root, nextManifest);
    clearProjectCache();
    if (w.ok !== true) {
      return {
        ok: false,
        reason: `改写权威清单失败（这一次**什么都没改成**）：${w.reason || "未知"}`,
        conformance: conf,
        actions,
        skipped,
      };
    }
    wroteManifest = true;
    mirrorRepair = w.mirror;
    if (
      v3Now !== undefined &&
      Array.isArray(conf.reasons) &&
      conf.reasons.some((r) => String(r).includes("镜像")) &&
      w.mirror !== undefined &&
      w.mirror.ok !== false &&
      w.mirror.changed === true
    ) {
      actions.push(`用权威清单重写镜像 \`${info.memoryRoot}/${detectManifestRel(root)}\``);
    }
  }

  return {
    ok: true,
    applied: apply,
    changed: apply ? actions.length > 0 : false,

    actions,
    skipped,
    wroteManifest,
    conformance: conf,

    ...(mirrorRepair === undefined || mirrorRepair.skipped === true
      ? {}
      : {
          manifestMirror: {
            path: mirrorRepair.path,
            changed: mirrorRepair.changed === true,
            ...(mirrorRepair.failed === undefined ? {} : { failed: mirrorRepair.failed }),
          },
        }),
    ...(apply
      ? {}
      : { note: "这是**预览**（没有写任何东西）。要真正执行请传 `apply: true`。" }),
  };
}

export function migrationSignals() {
  return [
    {
      key: "dateFlow",
      label: "**日期流水**（以日期开头的条目行 —— 旧台账习惯把「发生过什么」记在状态文件里）",
      re: /^\s*[-*|]?\s*\d{4}-\d{2}-\d{2}/,

      target: "journal",
      why: "它是**历史**，该搬到 `JOURNAL.md`（只追加、不注入）",
    },
    {
      key: "datedSection",
      label: "**日期节标题**（`## <日期> …` —— 旧台账按天分节，一节就是一批已完成）",
      re: /^#{2,4}\s*\d{4}-\d{2}-\d{2}/,
      target: "archive",
      why: "它是**已完成的历史**，该用 `ledger_archive` 移进归档目录",
    },
    {
      key: "doneChecklist",
      label: "**已完成勾选清单**（`- [x] …` —— 旧台账把「已完成明细」直接列在状态文件里）",
      re: /^\s*[-*]\s*\[[xX]\]/,
      target: "archive",
      why: "它是**已有结论的历史**，该用 `ledger_archive` 移进归档目录（正文一个字不改）",
    },
    {
      key: "inlineDecisions",
      label: "**散落的决策**（同一文件里既讲状态又逐条记决策 —— 旧架构没有独立的决策文件）",

      re: /^#{2,4}\s*(?:决策|决定|D\d+(?![\dA-Za-z]))/m,
      target: "decisions",
      why: "它该拆进 `DECISIONS.md`（长决策**不参与归档、永久保留**）",
    },
  ];
}

export function detectMigration(root) {
  const info = inspect(root);
  const files = [];
  const notes = [];
  const steps = [];

  const candidates = [
    { rel: info.activeRel, role: "active" },
    { rel: info.decisionsRel, role: "decisions" },
    { rel: info.journalRel, role: "journal" },
    { rel: info.goalsRel, role: "goals" },
    { rel: info.lessonsRel, role: "lessons" },
  ].filter((c) => typeof c.rel === "string" && c.rel !== "");

  const mBase = memoryBaseOf(info, root);
  for (const c of candidates) {
    const abs = path.resolve(mBase, c.rel);
    if (!isUnderReal(mBase, abs).ok) continue;
    const rawText = readTextSafe(abs);
    if (rawText === undefined) continue;
    const text = readFingerprint3(rawText).ok
      ? applyFingerprint3(rawText, undefined, { strip: true }).text
      : rawText;
    const lines = text.split(/\r?\n/);
    const total = lines.length;
    const hits = [];
    for (const s of migrationSignals()) {
      const n = lines.filter((l) => s.re.test(l)).length;
      if (n > 0) hits.push({ key: s.key, label: s.label, count: n, pct: Math.round((n / Math.max(1, total)) * 100), target: s.target, why: s.why });
    }
    files.push({ rel: c.rel, role: c.role, lines: total, hits });
  }

  const THRESHOLD_PCT = 10;
  const THRESHOLD_LINES = 20;
  const problem = [];
  for (const f of files) {

    for (const h of f.hits) {
      const misplaced =
        (f.role === "active" && (h.key === "dateFlow" || h.key === "datedSection" || h.key === "doneChecklist" || h.key === "inlineDecisions")) ||
        (f.role === "decisions" && h.key === "dateFlow") ||
        (f.role === "journal" && h.key === "doneChecklist");
      if (!misplaced) continue;
      if (h.pct >= THRESHOLD_PCT || h.count >= THRESHOLD_LINES) {
        problem.push({ ...h, rel: f.rel, role: f.role, total: f.lines });
      }
    }
  }

  {
    const gLoc = kindLocationOf(info, "goals");
    const gRaw = gLoc.rel !== undefined ? readKindRaw(root, info, "goals").raw : "";
    if (gRaw.trim() !== "") {
      const cards = parseGoalCards(gRaw);
      const noTime = cards.filter((c) => goalStampMs(c.updatedAt) === undefined);
      if (noTime.length > 0) {
        const missing = {
          key: "goalNoTime",
          label: "**目标卡缺 `更新于` 字段**（无法按更新时间调整权重，注入时显示「未知」）",
          count: noTime.length,
          pct: Math.round((noTime.length / Math.max(1, cards.length)) * 100),
          target: "goals",
          why: "用 `ledger_goals({op:\"upsert\", id:…})` **重写那张卡** ⇒ 插件会自动打上真实时间（★ 插件**不能替你补**：它不知道那张卡何时被改过，乱补一个「现在」就是伪造事实）",
          ids: noTime.map((c) => c.id),
        };
        let gf = files.find((f) => f.rel === gLoc.rel);
        if (gf === undefined) {
          gf = { rel: gLoc.rel, role: "goals", lines: countLines(gRaw), hits: [] };
          files.push(gf);
        }
        gf.hits.push(missing);
        problem.push({ ...missing, rel: gLoc.rel, role: "goals", total: cards.length });
      }
    }
  }

  if (problem.length > 0) {
    const toJournal = problem.filter((p) => p.target === "journal");
    const toArchive = problem.filter((p) => p.target === "archive");
    const toDecisions = problem.filter((p) => p.target === "decisions");
    const toGoals = problem.filter((p) => p.target === "goals");

    if (toJournal.length > 0) {
      steps.push(
        `**先搬历史**（${toJournal.map((p) => `\`${p.rel}\` 的 ${p.count} 行${p.label.replace(/\*\*/g, "")}`).join("；")}）：\n` +
          "  ⇒ 用 `ledger_write({target:\"journal\", mode:\"append\"})` 把那些段**逐字**搬进 `JOURNAL.md`" +
          "（★ 只追加、不改旧条目；搬完再从活跃台账里删掉这些**已搬走**的段）。\n" +
          "  ★★ 顺序必须是**先写后删**：先 append 进 journal，**确认写成功**，再回去删台账里的那几段 —— 反过来会丢内容。"
      );
    }
    if (toArchive.length > 0) {
      steps.push(
        `**再归档已完成**（${toArchive.map((p) => `\`${p.rel}\` 的 ${p.count} 行${p.label.replace(/\*\*/g, "")}`).join("；")}）：\n` +
          "  ⇒ 用 `ledger_archive` 把那些段移进归档目录（**它自己会写进只追加的归档**，不用手抄）。\n" +
          "  ★ 若超过行数上限，`ledger_archive` 会**拒绝**并告诉你还差几行 —— 那是设计如此，不是故障。"
      );
    }
    if (toDecisions.length > 0) {
      steps.push(
        `**把决策拆出来**（${toDecisions.map((p) => `\`${p.rel}\` 里约 ${p.count} 条${p.label.replace(/\*\*/g, "")}`).join("；")}）：\n` +
          "  ⇒ 逐条写成 `## D<n> · <标题>`（n 递增不重用）追加进 `DECISIONS.md`；\n" +
          "  ★★ 台账里若引用了 `D<n>`，**必须有对应正文**（自检会核「引用必达」，引用了没正文 ⇒ 当场变红）。"
      );
    }
    if (toGoals.length > 0) {
      const ids = toGoals.flatMap((p) => p.ids ?? []).slice(0, 20);
      steps.push(
        `**给目标卡补时间**（${toGoals.length} 处）：\n` +
          `  ⇒ 用 \`ledger_goals({op:"upsert", id:"<卡id>", …})\` **逐张重写**（${ids.join("、")}${ids.length >= 20 ? " …" : ""}）——\n` +
          "  插件写卡时会自动打上**真实**的 `- 更新于:`。★ 别手写时间：插件不知道那张卡何时被改过，\n" +
          "  不能确认更新时间时，请保留未知。"
      );
    }
    steps.push(
      "**最后**：跑一次 `ledger_status` 看行数是否已回到上限内；★ **每做一步就落一次盘**" +
        "（`ledger_write`），别攒到最后 —— 中途出错时，没落盘的那部分就是唯一副本。"
    );
  }

  if (files.length === 0) {
    notes.push("这个项目**还没有登记任何记忆文件** ⇒ 谈不上「迁移」（该走 `ledger_init` 建一套）。");
  }
  notes.push(
    "★ 本检测**只读**（一个字节都没写）。它报的是「**这份文件承担了它不该承担的职责**」，" +
      "不是「文件坏了」 —— 拆与不拆由你判断。"
  );
  if (problem.length === 0 && files.length > 0) {
    notes.push("✅ 这些文件里**没有**发现「职责错位」的证据（占比都低于阈值）—— **不需要迁移**。");
  }

  return {
    ok: true,
    needsMigration: problem.length > 0,
    files,
    problemCount: problem.length,
    steps,
    notes,
  };
}

export function defineMigrateTool() {
  return {
    name: "ledger_migrate",
    description:
      "Detect whether an EXISTING project's memory files still use an OLD architecture, and emit " +
      "the concrete split/upgrade steps to bring them to the current spec. " +
      "op=\"detect\" (the default) is READ-ONLY and writes nothing. " +
      "op=\"split\" moves a single-file memory into a card folder; op=\"v3\" moves all memory into the " +
      "private subdirectory `<project>-ledger-memory/` (protocol generation 3). " +
      "★ Both split and v3 DEFAULT TO A DRY RUN — pass apply:true to actually do it — and neither " +
      "code path ever deletes your originals (split keeps the source as a snapshot; v3 retires old " +
      "files instead of removing them). Use this when a project was set up by an older version of " +
      "this plugin, when the active ledger has grown to hold history it should not hold, or when the " +
      "project should move its memory inside the project for generation 3. " +
      "For purely additive repairs (missing manifest fields, missing empty files) use ledger_conform instead.",
    parameters: {
      type: "object",
      properties: {
        root: ROOT_PARAM,

        op: {
          type: "string",
          enum: ["detect", "split", "v3", "v5", "v5_commit", "rebind_project"],
          description:
            "detect (default) = read-only detection of old-format layout. " +
            "split = move a single-file memory into a card folder (ONE CARD PER FILE). " +
            "v3 = move all memory files into the private subdirectory `<project>-ledger-memory/` (protocol generation 3). " +
            "v5 = fetch the next resumable batch (15-20 cards) of legacy cards missing V5 11-state headers (pre-screens foreign projectIds / bad seals so tokens are never wasted). " +
            "v5_commit = atomically write the V5 headers for the current batch (with pre-write backups & fingerprint re-seal); upgrades manifest protocolVersion to 5 once backlog reaches 0. " +
            "rebind_project = explicitly re-sign cards stamped with an old historical `fromProjectId` onto the current manifest `projectId` (defaults to dry run; requires apply:true and optional allowStaleSeal:true).",
        },
        kind: {
          type: "string",
          enum: ["decisions", "lessons", "goals"],
          description: "For op:\"split\": which memory to split into cards. Required for split.",
        },
        dir: {
          type: "string",
          description: "For op:\"split\": target folder (default: decisions / lessons / goals). Refused if it already exists and is non-empty.",
        },
        apply: {
          type: "boolean",
          description: "For op:\"split\" / op:\"v3\" / op:\"rebind_project\": default false = dry run (writes nothing). Set true to actually perform the change.",
        },
        fromProjectId: {
          type: "string",
          description: "For op:\"rebind_project\": exact 16-hex historical projectId to claim and re-sign onto the current projectId.",
        },
        allowStaleSeal: {
          type: "boolean",
          description: "For op:\"rebind_project\": default false (only re-signs cards with intact old seals). Set true after review to also re-sign old-projectId cards whose body was edited without re-sealing.",
        },
        batchSize: {
          type: "number",
          description: "For op:\"v5\": number of legacy cards to fetch in this resumable batch (default 20, max 30).",
        },
        updates: {
          type: "array",
          description: "For op:\"v5_commit\": batch of V5 header objects to write back to legacy cards.",
          items: {
            type: "object",
            properties: {
              relPath: { type: "string" },
              kind: { type: "string", enum: ["decisions", "lessons", "goals"] },
              key: { type: "string" },
              status: { type: "string", enum: V5_STATUS_LIST },
              customLabel: { type: "string" },
              confidence: { type: "string", enum: ["verified", "inferred", "unverified"] },
              title: { type: "string" },
              scope: { type: "array", items: { type: "string" } },
              triggers: { type: "array", items: { type: "string" } },
              files: { type: "array", items: { type: "string" } },
              supersedes: { type: "array", items: { type: "string" } },
              replacedBy: { type: "string" },
              summary: { type: "string" },
              progress: { type: "string" },
              rationale: { type: "string" },
            },
            required: ["status"],
          },
        },
      },
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const root = rootFromExec(exec, args);

      if (args?.op === "split") {
        const kind = typeof args?.kind === "string" ? args.kind : "";
        if (kind !== "decisions" && kind !== "lessons" && kind !== "goals") {
          return {
            ok: false,
            reason: "`op:\"split\"` 需要 `kind`（decisions / lessons / goals）—— 一次拆一类，不混着拆。",
          };
        }
        const info = inspect(root);
        return splitFileIntoCards(root, info, kind, {
          apply: args?.apply === true,
          dir: typeof args?.dir === "string" ? args.dir : undefined,
        });
      }

      if (args?.op === "v3") {
        return migrateToV3(root, { apply: args?.apply === true });
      }

      if (args?.op === "rebind_project") {
        const info = inspect(root);
        const unsafeMem = refuseIfMemoryRootUnsafe(info, ["decisionsDir", "lessonsDir", "goalsDir"]);
        if (unsafeMem !== undefined) return unsafeMem;
        if (info.activeRel === undefined) {
          return { ok: false, reason: "该项目尚未初始化台账，无法重签。", hint: "ledger_init" };
        }
        const memBase = memoryBaseOf(info, root);
        const res = rebindV5ProjectCards(root, memBase, info, {
          fromProjectId: args?.fromProjectId,
          apply: args?.apply === true,
          allowStaleSeal: args?.allowStaleSeal === true,
        });
        if (res.ok && res.dryRun === false && res.reboundCount > 0) {
          const mf = readManifest(root);
          if (mf) {
            const prevIds = Array.isArray(mf.previousProjectIds)
              ? mf.previousProjectIds.filter((x) => typeof x === "string" && x.trim() !== "")
              : [];
            if (!prevIds.includes(res.fromProjectId)) {
              mf.previousProjectIds = [...prevIds, res.fromProjectId];
              mf.updatedAt = stamp(new Date());
              const wrMf = writeManifestSynced(root, mf);
              if (wrMf.ok) res.previousProjectIdsRecorded = mf.previousProjectIds;
              else res.manifestWarning = wrMf.reason ?? "清单 previousProjectIds 写入失败";
            }
          }
        }
        return res;
      }

      if (args?.op === "v5" || args?.op === "v5_commit") {
        const info = inspect(root);
        const unsafeMem = refuseIfMemoryRootUnsafe(info, ["decisionsDir", "lessonsDir", "goalsDir"]);
        if (unsafeMem !== undefined) return unsafeMem;
        if (info.activeRel === undefined) {
          return { ok: false, reason: "该项目尚未初始化台账，无需升级 V5。", hint: "ledger_init" };
        }
        const memBase = memoryBaseOf(info, root);
        const res = args.op === "v5"
          ? nextV5UpgradeBatch(memBase, info, { batchSize: args?.batchSize, projectId: projectOf(root) })
          : commitV5UpgradeBatch(root, memBase, info, args?.updates);
        if (res.ok && !res.failed?.length && (res.done === true || res.allCompleted === true)) {
          const mf = readManifest(root);
          const manifestError = reason => ({ ...res, ok: false, manifestUpgradedToV5: false,
            reason: `卡片已处理，但清单未升级：${reason}。修复后重试 op:v5，勿重提已写卡片。` });
          if (!mf) return manifestError('清单读取失败');
          if (!Number.isFinite(mf.protocolVersion) || mf.protocolVersion < V5_PROTOCOL_VERSION) {
            mf.protocolVersion = V5_PROTOCOL_VERSION;
            mf.updatedAt = stamp(new Date());
            const written = writeManifestSynced(root, mf);
            if (!written.ok) return manifestError(written.reason);
            res.manifestUpgradedToV5 = true;
            if (written.mirror?.ok === false && !written.mirror.skipped) res.mirrorWarning = written.mirror.reason ?? '镜像同步失败';
          }
        }
        return res;
      }
      return detectMigration(root);
    },
  };
}

export function defineConformTool() {
  return {
    name: "ledger_conform",
    description:
      "Check whether an EXISTING project's ledger matches what this plugin expects, and repair " +
      "the parts that can be repaired safely. \"Safe\" means ADDITIVE ONLY: it adds missing " +
      "manifest fields and creates missing EMPTY files/dirs — it never rewrites or deletes " +
      "existing content. Things that need judgement (the ledger being over its line budget, or a " +
      "project with no ledger at all) are reported for you to do with ledger_archive / " +
      "ledger_init. Defaults to a DRY RUN: pass apply:true to actually write. Use this when the " +
      "user has a pre-existing project and you are unsure whether its ledger fits.",
    parameters: {
      type: "object",
      properties: {
        root: ROOT_PARAM,
        apply: {
          type: "boolean",
          description:
            "Default false = dry run, reporting what WOULD change and writing nothing. Set true " +
            "to perform the additive repairs.",
        },
      },
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      return repairConformance(rootFromExec(exec, args), { apply: args?.apply === true });
    },
  };
}

export function defineReadTool() {
  return {
    name: "ledger_read",
    description:
      "Read a project ledger file. target \"active\" reads the active ledger, \"decisions\" the " +
      "long-lived decisions record, \"manifest\" the pointer manifest, and \"archive\" lists the " +
      "archive directory (or reads one archive file when archiveFile is given). Read-only. " +
      "★★★ IMPORTANT: a long file (e.g. DECISIONS.md, 474K chars) EXCEEDS the single-read limit, " +
      "so the bare read returns only the beginning. For any file that may be long, pass `entry` " +
      "to fetch ONE entry in full — `entry:\"D195\"` (decision), `\"L1\"`/`\"E7\"` (lesson/experience), " +
      "`\"g4\"` (goal card), or a section-title keyword. Never try to read such a file whole: " +
      "read the returned `toc` (one line per entry) and then fetch the entries you need.",
    parameters: {
      type: "object",
      properties: {
        root: ROOT_PARAM,
        target: {
          type: "string",
          enum: ["active", "decisions", "principles", "journal", "goals", "lessons", "manifest", "archive"],
          description:
            "Which part of the ledger to read. ★ \"journal\" is the append-only turn journal " +
            "(dated per-session history — read it when you need to look up what happened earlier). " +
            "★ \"goals\"/\"lessons\" read the goal tree / lessons file here too, so `ledger_read` " +
            "covers EVERY memory file (one place to look, instead of guessing which tool reads what).",
        },
        entry: {
          type: "string",
          description:
            "★ Fetch ONE entry by its key instead of reading the file from the top. Accepts " +
            "`D<n>` (decision, e.g. \"D195\"), `L<n>`/`E<n>` (lesson/experience), `g<n>` (goal card), " +
            "or a section-title keyword. Returns that entry's full text plus its line range. " +
            "This is the correct way to resolve a reference like «see D195».",
        },
        archiveFile: {
          type: "string",
          description:
            "With target \"archive\": relative path of one archive file to read instead of listing.",
        },
        editable: {
          type: "boolean",
          description: "Read the same editor snapshot as the project board: exact entry keys, fields and etag. Use its etag as ledger_write.ifMatch for conflict-checked edits. Read-only; principles remain protected and journal history cannot be replaced.",
        },
      },
      required: ["target"],
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const root = rootFromExec(exec, args);
      const info = inspect(root);
      const target = String(args?.target ?? "active");

      if (args?.editable === true) {
        try {
          const editorService = await import("./board-model.js");
          const selected = editorService.boardRead(root, target, args?.entry ?? "");

          const entries = info.ledgerAccessOnly && args.entry?.trim() && cardModeOf(info,target).card
            ? (selected.ok ? [{key:selected.entry,title:selected.editor.fields.title || selected.entry,chars:selected.text.length,ok:true}] : [])
            : editorService.boardInventory(root,target).rows.find((row) => row.kind === target)?.items ?? [];
          if (typeof selected.text === "string" && selected.text.length > numOf("maxReadChars", MAX_READ_CHARS)) {
            return { ok: false, reason: "编辑快照超过单次回读预算。请用 entries 中的精确 key 指定一条；不会给截断正文发放可保存的 etag。", entries };
          }
          const result = { ...selected, entries };

          if (result.reason == null) delete result.reason;
          return lossless(result);
        } catch (error) {
          return { ok: false, reason: String(error?.message ?? error), status: error?.status ?? 400 };
        }
      }

      if (target === "manifest") {
        const raw = readTextSafe(info.manifestPath);
        return { ok: true, target, path: info.manifestPath, found: raw !== undefined, text: raw ?? null };
      }
      const watchFields =
        target === "archive"
          ? ["archiveDir"]
          : target === "decisions"
            ? ["decisionsDir", "decisions"]
            : target === "lessons"
              ? ["lessonsDir", "lessons"]
              : target === "goals"
                ? ["goalsDir", "goals"]
                : [target];
      const unsafeRead = refuseIfMemoryRootUnsafe(info, watchFields);
      if (unsafeRead !== undefined) return unsafeRead;
      if (target === "archive") {
        if (info.archiveRel === undefined) {
          return { ok: true, target, found: false, reason: "no archive directory registered" };
        }

        const mBase = memoryBaseOf(info, root);
        const dir = path.resolve(mBase, info.archiveRel);
        if (!isUnderReal(mBase, dir).ok) throw fail("ledger_read: 归档目录逃出了项目根");

        const arcMax = numOf("maxReadChars", MAX_READ_CHARS);
        const arcListMax = numOf("maxArchiveList", MAX_ARCHIVE_LIST);

        const rel = typeof args?.archiveFile === "string" ? args.archiveFile.trim() : "";
        if (rel !== "") {
          if (isAbsoluteAnywhere(rel)) throw fail(`ledger_read: 归档文件必须是相对路径：${rel}`);
          let file = path.resolve(mBase, rel);
          if (!fs.existsSync(file) && typeof info.memoryRoot === "string" && info.memoryRoot !== "") {
            const normRel = rel.replace(/\\/g, "/");
            const normMem = info.memoryRoot.replace(/\\/g, "/").replace(/\/+$/, "");
            if (normRel.startsWith(`${normMem}/`)) {
              const alt = path.resolve(mBase, normRel.slice(normMem.length + 1));
              if (isUnderReal(dir, alt).ok && fs.existsSync(alt)) file = alt;
            }
          }
          if (!isUnderReal(dir, file).ok) {
            const inArchiveDir = path.resolve(dir, rel);
            if (isUnderReal(dir, inArchiveDir).ok && fs.existsSync(inArchiveDir)) {
              file = inArchiveDir;
            }
          }
          if (!isUnderReal(dir, file).ok || path.resolve(file) === path.resolve(dir)) {
            throw fail(`ledger_read: 归档文件不在归档目录之内：${rel}`);
          }
          const rawOnDisk = readTextSafe(file);
          if (rawOnDisk === undefined) return { ok: true, target, found: false, path: file };
          const raw = readFingerprint3(rawOnDisk).ok
            ? applyFingerprint3(rawOnDisk, undefined, { strip: true }).text
            : rawOnDisk;
          return {
            ok: true,
            target,
            found: true,
            path: file,
            lines: countLines(raw),
            text: raw.length > arcMax ? raw.slice(0, arcMax) : raw,
            ...revisionNoticeForText(info, raw.slice(0, arcMax), rel),
            truncated: raw.length > arcMax,
          };
        }

        const files = [];
        const walk = (d, depth) => {
          if (files.length >= arcListMax || depth > 4) return;
          let entries;
          try {
            entries = fs.readdirSync(d, { withFileTypes: true });
          } catch {
            return;
          }
          for (const e of entries) {
            if (files.length >= arcListMax) return;
            if (e.isSymbolicLink()) continue;
            const p = path.join(d, e.name);
            if (!isUnderReal(dir, p).ok) continue;
            if (e.isDirectory()) walk(p, depth + 1);
            else {
              let bytes = 0;
              try {
                bytes = fs.statSync(p).size;
              } catch {

              }
              files.push({ path: toGitRel(mBase, p), bytes });
            }
          }
        };
        walk(dir, 0);
        return { ok: true, target, found: true, archiveDir: info.archiveRel, count: files.length, files };
      }

      const readKind =
        target === "decisions" ? "decisions" : target === "lessons" ? "lessons" : target === "goals" ? "goals" : undefined;
      const cMode = readKind === undefined ? { card: false } : cardModeOf(info, readKind);

      const entry = typeof args?.entry === "string" ? args.entry.trim() : "";
      const cardWhole = readKind !== undefined && cMode.card === true ? (entry ? {raw:''} : readKindRaw(root, info, readKind)) : undefined;

      const relPath =
        target === "decisions"
          ? info.decisionsRel
          : target === "journal"
            ? info.journalRel
            : target === "principles"
              ? info.principlesRel

              : target === "goals"
                ? info.goalsRel
                : target === "lessons"
                  ? info.lessonsRel
                  : info.activeRel;
      if (cardWhole === undefined && relPath === undefined) {
        return { ok: true, target, found: false, reason: "no such ledger file is registered" };
      }

      const mBaseR = memoryBaseOf(info, root);
      const abs = cardWhole !== undefined ? cardDirAbs(mBaseR, cMode.dirRel) : path.resolve(mBaseR, relPath);
      if (!isUnderReal(mBaseR, abs).ok) throw fail("ledger_read: 目标逃出了项目根");
      const fileMax = numOf("maxReadChars", MAX_READ_CHARS);

      const rawOnDisk = cardWhole !== undefined ? cardWhole.raw : readTextSafe(abs);
      if (rawOnDisk === undefined) return { ok: true, target, found: false, path: abs };
      const raw =
        cardWhole === undefined && readFingerprint3(rawOnDisk).ok
          ? applyFingerprint3(rawOnDisk, undefined, { strip: true }).text
          : rawOnDisk;

      if (entry !== "") {

        const kind = target === "decisions" ? "decisions" : target === "lessons" ? "lessons" : target === "goals" ? "goals" : undefined;
        if (kind !== undefined) {
          const r = readEntryUnified(root, info, kind, entry);
          if (r.found === true) {

            const deco = inspectReadDecorations(info, {
              cardKey: entry,
              ref: r.relative || "",
              sessionId: exec?.agent?.session?.header?.id || null,
              model: typeof exec?.agent?.model?.id === "string" ? exec.agent.model.id : null,
            });
            return {
              ...r,
              target,
              revision: manifestRevision(info.manifest),
              ...(deco.hasNotice
                ? {
                    mapNotice: deco.noticeText,
                    hasRevision: deco.hasRevision,

                    hasRevisionCandidate: deco.hasRevisionCandidate === true,
                    revisionCandidateCount: Array.isArray(deco.candidates) ? deco.candidates.length : 0,
                    hasConflict: deco.hasConflict,
                    openOpinionsCount: deco.openOpinions.length,
                  }
                : {}),
            };
          }

          return { ...r, target, revision: manifestRevision(info.manifest) };
        }
        const seg = sliceEntryByKey(raw, entry);
        if (seg === undefined) {
          return {
            ok: true,
            target,
            found: false,
            path: abs,
            relative: relPath,
            lines: countLines(raw),
            chars: raw.length,
            entry,
            reason:
              `没有找到条目「${entry}」。★ 本工具按「条目」切片，认这些形状：` +
              "`D<n>`（决策）· `L<n>`/`E<n>`（教训/经验）· `g<n>`（目标卡）· 或某段小标题的名字。",

            toc: entryTocOf(raw),
          };
        }
        return {
          ok: true,
          target,
          found: true,
          path: abs,
          relative: relPath,
          entry,
          heading: seg.heading,
          startLine: seg.startLine,
          endLine: seg.endLine,
          chars: seg.text.length,
          text: seg.text,

          truncated: seg.text.length > fileMax,
          ...(seg.text.length > fileMax ? { text: seg.text.slice(0, fileMax) } : {}),
          totalLines: countLines(raw),
          revision: manifestRevision(info.manifest),
        };
      }

      return {
        ok: true,
        target,
        found: true,
        path: abs,
        relative: cardWhole !== undefined ? cMode.dirRel : relPath,

        ...(cardWhole !== undefined
          ? {
              mode: "card",
              dir: cMode.dirRel,
              cardCount: cardWhole.cardCount,
              note:
                `★ 这一类是**卡片模式** ⇒ 上面这份是插件按文件名序**拼出来的视图**（${cardWhole.cardCount} 张卡），` +
                `不是某个文件的内容。要**单条**取用 \`entry\`（如 \`entry:"D195"\`）—— 那才是卡片化真正省的地方。`,
            }
          : {}),
        lines: countLines(raw),
        chars: raw.length,
        text: raw.length > fileMax ? raw.slice(0, fileMax) : raw,
        truncated: raw.length > fileMax,

        ...(raw.length > fileMax
          ? {
              hint:
                `★ 这份文件 ${raw.length} 字符，**超过单次读取上限 ${fileMax}** ⇒ 上面只是开头一部分。` +
                "要继续读：**用 `entry` 按条目取**（如 `entry:\"D195\"`），比读整份更省、也更准。" +
                "下面是它的目录（只列标题行）。",
              toc: entryTocOf(raw),
            }
          : {}),

        revision: manifestRevision(info.manifest),
      };
    },
  };
}

export {
  isSafeCardKey,
  cardDirAbs,
  cardDirIsSafe,
  cardFileAbs,
  listCards,
  readCard,
  writeCard,
  removeCard,
  renderCardToc,
  buildCardBlocks,
  renderCardIndex,
  writeCardIndex,
  cardModeOf,
  kindToRel,
  readEntryUnified,
  cardDirLabel,
  readKindRaw,
  writeKindCard,
  removeKindCard,
  kindLocationOf,
  splitFileIntoCards,
  splitIntoCardParts,
  registerCardDirInManifest,
} from "./card-ops.js";

export function defineIndexTool() {
  return {
    name: "ledger_index",
    description:
      "Build the multi-dimension index table for a card folder (one card per file). The score fuses " +
      "four relative-rank dimensions: model judgement (3.0), recency (1.5), stability (0.8), " +
      "star value (1.0). Defaults to a READ-ONLY recompute; pass op:\"write\" to also persist it as " +
      "<dir>/INDEX.md. ★ The persisted file is only a CACHE — the plugin never reads it to make " +
      "decisions, so recompute whenever you need a trustworthy ordering.",
    parameters: {
      type: "object",
      properties: {
        root: ROOT_PARAM,
        kind: {
          type: "string",
          enum: ["decisions", "lessons", "goals"],
          description: "Which card folder to index. Required if the project has more than one.",
        },
        op: {
          type: "string",
          enum: ["show", "write"],
          description: "show (default) = recompute and return the table. write = also persist INDEX.md.",
        },
        limit: { type: "number", description: "Max rows to return (default 200)." },
      },
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const root = rootFromExec(exec, args);
      const info = inspect(root);
      const want = typeof args?.kind === "string" ? args.kind : "";
      const avail = ["decisions", "lessons", "goals"].filter((k) => {
        const m = cardModeOf(info, k);
        return m.card === true;
      });
      if (avail.length === 0) {
        return {
          ok: false,
          reason:
            "这个项目**没有卡片目录**（三类记忆都还是单文件模式）⇒ 没有可索引的卡片。\n" +
            "★ 先用 `ledger_migrate({op:\"split\", kind:…})` 把它拆成卡片（一卡一文件），" +
            "索引表才有意义（单文件模式用 `ledger_read` 的 `toc` 就够）。",
          cardKinds: [],
        };
      }
      const kind = want !== "" ? want : avail.length === 1 ? avail[0] : "";
      if (kind === "" || !avail.includes(kind)) {
        return { ok: false, reason: `请指定 kind（可选：${avail.join(" / ")}）—— 本项目有多于一个卡片目录。`, cardKinds: avail };
      }
      const mode = cardModeOf(info, kind);
      const limit = Number.isFinite(args?.limit) ? Math.max(1, Math.min(2000, args.limit)) : 200;

      const memBase = memoryBaseOf(info, root);

      const r = renderCardIndex(memBase, mode.dirRel, { limit });

      const base = {
        ok: true, kind, dir: mode.dirRel,
        count: r.count, shown: r.shown,
        markdown: r.markdown,
        rows: r.rows.slice(0, limit),
        ...(r.count > limit ? { more: `另有 ${r.count - limit} 张未列出（用更大的 limit 或按 kind 取单条）` } : {}),
      };
      const unsafeIdx = refuseIfMemoryRootUnsafe(info);
      if (args?.op === "write" && unsafeIdx !== undefined) {
        return { ...base, wrote: false, writeError: unsafeIdx.reason };
      }
      if (args?.op === "write") {
        const label = kind === "decisions" ? "关键决策" : kind === "lessons" ? "经验与教训" : "目标树";
        const w = writeCardIndex(memBase, mode.dirRel, label, { limit });
        return { ...base, wrote: w.ok === true, indexPath: w.path, ...(w.ok === true ? {} : { writeError: w.reason }) };
      }
      return base;
    },
  };
}

function revisionNoticeForText(info, text, ref = '') {
  if (!text) return {};
  try {
    const check = lookupRuleNotes(info, {text, ref});
    if (check.ok === false) return {mapWarning:'沿革暂不可核实，请查原件再判断适用性。'};
    return check.noticeText ? {mapNotice:check.noticeText,mapVersion:check.version,readAt:check.readAt} : {};
  } catch { return {mapWarning:'沿革读取失败，保留原始结果。'}; }
}
export function defineSearchTool() {
  return {
    name: "ledger_search",
    description:
      "Search project evidence across memory, docs, working-tree code and available visible session events. Check coverage before inferring absence. " +
      "the low-friction way to answer \"did we already decide this, and why?\". Read-only, deterministic, no AI.\n" +
      "\n★ WHEN TO USE (this is the point of the tool): before you claim \"this looks wrong / we should change it\", " +
      "or before you assert \"we always did it this way\", check earlier decisions and any corrections.\n" +
      "★ HOW TO QUERY: exact symbols beat prose — file names (gates.js), function names (compactLineReport), " +
      "setting keys (maxTokens), numbers (70%/800000), card ids (D240). Chinese keywords work too (水位, 压缩线).\n" +
      "★ HOW TO READ THE RESULT: each row gives ref + score + hits + a one-line snippet. **The score is only " +
      "a relevance hint, NOT evidence that the card answers your question.** Verify with ledger_read or pass a hit's ref, version, offset and scope to this tool. " +
      "If evidence is weak or missing, say so instead of inventing a reason.",
    parameters: {
      type: "object",
      properties: {
        root: ROOT_PARAM,
        query: { type: "string", description: "Keywords or a sentence. Symbols (file/function/constant/card id) rank highest." },
        scopes: {
          type: "array",
          items: { type: "string", enum: evidenceScopes },
          description: "Default all available scopes. For a segment use [hit.scope].",
        },
        ref:{type:'string',description:'Exact ref from a result. No arbitrary filesystem paths.'},
        version:{type:'string',description:'Exact evidence version from the result row.'},
        offset:{type:'integer',minimum:0,description:'Segment offset from the hit or next object.'},
        topK: { type: "number", description: "Max rows to return (default 6, max 20)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      try {
        const root = rootFromExec(exec, args);
        const info = inspect(root);
        const query = typeof args?.query === "string" ? args.query.trim() : "";
        if (query === "") {
          return { ok: false, reason: "query 不能为空 —— 这是检索；要列清单请用 ledger_index" };
        }
        if(!info.activeExists || info.memoryRootUnsafe || info.manifestBroken)return {ok:false,reason:'未确认项目记忆根；不扫描未登记工程。'};
        const result = searchEvidence(info,exec?.agent,args,event=>{
          if(event.phase==='index' && event.files%512===0)exec?.onProgress?.({message:`正在核对本地证据 · ${event.files} 份`});
        });
        if (!result.ok) return result;
        const excerpts = result.text || result.rows?.filter(row => ['archive','docs','ledger','journal','decisions','capsules'].includes(row.scope))
          .map(row => `${row.title || ''}\n${row.snippet || ''}`).join('\n');
        return {...result, ...revisionNoticeForText(info, excerpts, result.ref)};
      } catch (e) {

        return { ok: false, reason: `检索失败（已吞掉，不影响其它功能）：${e instanceof Error ? e.message : String(e)}` };
      }
    },
  };
}
export function defineWriteTool(state) {
  return {
    name: "ledger_write",
    description:
      "Write the active ledger or the decisions record. target \"active\" replaces or appends the " +
      "active ledger. For ongoing work use workItem instead of content: update one stable ID, journal the process, link a decision. " +
      "Safe completed items cool only under pressure; line budget can briefly reach 120%, then drafts are saved pending ledger_archive merge. target \"decisions\" appends a long-lived decision and is never " +
      "archived. The content format is entirely yours: this plugin stores what you write. " +
      "Staged with `git add -- <path>` when autoGitAdd is on. " +
      "For an existing single entry, first ledger_read(editable:true), then pass its etag as ifMatch and the exact entry key. " +
      "This shares the board editor, validates fields and rejects conflicts without overwriting. " +
      "preview:true validates and returns formatted text without writing; goals/lessons require this editor path. Principles are never writable through the editor.",
    parameters: {
      type: "object",
      properties: {
        root: ROOT_PARAM,
        target: {
          type: "string",
          enum: ["active", "decisions", "principles", "journal", "goals", "lessons"],
          description:
            "Which ledger file to write. ★ \"journal\" is the APPEND-ONLY turn journal " +
            "(dated per-session history). ★ It is **append-only, enforced**: passing " +
            "`mode:\"replace\"` is IGNORED for journal (the result tells you so) — a " +
            "history file that can be wiped by a parameter is not append-only. " +
            "use \"active\" for CURRENT STATE (which may be overwritten/condensed). " +
            "★ \"principles\" is the FUNDAMENTAL PRINCIPLES file: " +
            "it CANNOT be written from a tool call at all — the only ways are the user clicking " +
            "the authorization card (`" +
            PRINCIPLE_GRANT_TOOL +
            "`) or the user running `/ledger principles`. A string parameter used to be accepted " +
            "here and that was a hole (anyone can type a string); it was removed in 1.2.8.",
        },
        content: { type: "string", description: "The content to write. In the conflict-checked editor, supply either content or fields, never both." },
        workItem: workItemSchema,
        entry: { type: "string", description: "Exact editor entry key from ledger_read(editable:true). Requires ifMatch. Omit for the whole singleton file; card collections cannot be overwritten as a whole." },
        ifMatch: { type: "string", description: "Exact etag from the editor snapshot. A stale token is rejected, not merged. Never obtain a fresh token and replay an old draft without reviewing the changes." },
        preview: { type: "boolean", description: "With ifMatch, validate and format without writing. Not an authorization grant." },
        fields: {
          type: "object",
          description: "Structured editor fields from ledger_read(editable:true). Format is generated by the shared board service. IDs and storage paths cannot be changed here.",
          properties: {
            title: { type: "string" }, body: { type: "string" },
            parent: { type: "string" }, status: { type: "string", enum: ["root", "active", "paused", "done", "dropped"] },
            kr: { type: "array", items: { type: "string" } }, lessons: { type: "array", items: { type: "string" } },
            type: { type: "string", enum: ["经验", "教训"] }, kind: { type: "string" },
            symptom: { type: "string" }, cause: { type: "string" }, source: { type: "string" },
            fix: { type: "string" }, scope: { type: "string" }, files: { type: "array", items: { type: "string" } },
          },
          additionalProperties: false,
        },
        mode: {
          type: "string",
          enum: ["replace", "append"],
          description: "Legacy defaults: active replaces, decisions/journal append. With ifMatch, explicitly choose replace or append; replace edits only the selected entry, and journal replacement is rejected.",
        },
        force: {
          type: "boolean",
          description:
            "Explicitly confirm deliberate replacement. Never lifts the temporary 120% ceiling.",
        },
        createIfMissing: {
          type: "boolean",
          description: "Create the file when it does not exist. Default true.",
        },
        ifRevision: {
          type: "number",
          description:
            "Cross-project full replacement requires explicit replace and the target revision. The ledger revision you are writing FROM (get it from `ledger_read` or " +
            "`ledger_status`). Required for updating an existing workItem. Review any conflicts, preserved entries and pending work before retrying; never replay a stale snapshot with a new revision.",
        },
        v5: {
          type: "object",
          description:
            "V5 optional standard header metadata for target=\"decisions\" (11-state status, triggers, scope, summary, supersedes).",
          properties: {
            status: { type: "string", enum: V5_STATUS_LIST },
            customLabel: { type: "string" },
            confidence: { type: "string", enum: ["verified", "inferred", "unverified"] },
            scope: { type: "array", items: { type: "string" } },
            triggers: { type: "array", items: { type: "string" } },
            files: { type: "array", items: { type: "string" } },
            supersedes: { type: "array", items: { type: "string" } },
            summary: { type: "string" },
            progress: { type: "string" },
            rationale: { type: "string" },
          },
          additionalProperties: false,
        },
        hotState: {
          type: "object",
          description:
            "V5 optional: update the current session's hot working-set slot in STATE.md alongside this write (zero extra turn cost).",
          properties: {
            cursor: { type: "string" },
            did: { type: "string" }, issues: { type: "string" }, files: { type: "string" },
            nextAction: { type: "string" },
            deadEnds: { type: "array", items: { type: "string" } },
            tempRules: { type: "array", items: { type: "string" } },
          },
          additionalProperties: false,
        },
        // authorizedBy is not an input; authorization is granted separately.

      },
      required: ["target"],
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const editor = args?.ifMatch !== undefined || args?.fields !== undefined || args?.entry !== undefined || args?.preview === true;
      let r;
      if (args?.workItem !== undefined) {
        if (editor) return { ok: false, reason: 'workItem 与编辑器参数分开使用。' };
        r = writeLedger(rootFromExec(exec, args), args, exec, state);
      } else if (editor) {
        try {
          const editorService = await import("./board-model.js");
          const root = rootFromExec(exec, args);
          const input = { ...args, kind: args.target };
          r = args?.preview === true ? editorService.boardPreview(root, input) : editorService.boardWrite(root, input, state, exec);
        } catch (error) {
          return { ok: false, reason: String(error?.message ?? error), status: error?.status ?? 400 };
        }
      } else {
        if (args?.target === "goals" || args?.target === "lessons") {
          return { ok: false, reason: "目标和经验教训的编辑必须先 ledger_read(editable:true)，带 ifMatch 保存；新增请用 ledger_goals / ledger_lessons。" };
        }
        if (typeof args?.content !== "string") return { ok: false, reason: "content 必须是字符串；结构化 fields 仅适用于带 ifMatch 的编辑入口。" };
        r = writeLedger(rootFromExec(exec, args), args, exec, state);
      }

      if (r.ok === true && r.changed !== false && args?.preview !== true) noteLedgerTouched(state, exec, r);
      return r;
    },
  };
}

export function writeLedger(root, args, exec, state) {
  const info = inspect(root);
  const target = String(args?.target ?? 'active');
  const unsafe = refuseIfMemoryRootUnsafe(info, target === 'decisions' ? ['decisionsDir', 'decisions'] : [target]);
  if (unsafe !== undefined) return unsafe;
  return withWorkLock(info, () => writeLedgerCore(root, args, exec, state));
}

function workContext(root, exec, state) {
  return { inspect: () => inspect(root), session: exec?.agent?.session?.header?.id,
    write: (args, internal) => writeLedgerCore(root, args, exec, state, internal) };
}

function writeLedgerCore(root, args, exec, state, internal = {}) {
  const info = inspect(root);
  const target = String(args?.target ?? "active");

  const memBase = memoryBaseOf(info, root);

  const watchFields = target === "decisions" ? ["decisionsDir", "decisions"] : [target];
  const unsafeMem = refuseIfMemoryRootUnsafe(info, watchFields);
  if (unsafeMem !== undefined) return { ...unsafeMem, unsafeManifestPath: unsafeMem.unsafeManifestPath };
  const roleCollision = refuseMemoryRoleCollision(root, info, target);
  if (roleCollision !== undefined) return roleCollision;
  if (args?.workItem !== undefined) {
    if (target !== 'active' || ['content', 'fields', 'entry', 'ifMatch', 'mode', 'v5'].some(k => args[k] !== undefined) || args.preview === true)
      return { ok: false, reason: 'workItem 仅适用于 active；不要同时传 content、mode 或编辑器参数。' };
    return writeItem(workContext(root, exec, state), info, args);
  }

  const explicitMode = args?.mode === "append" ? "append" : args?.mode === "replace" ? "replace" : undefined;

  const journalAppendOnly = target === "journal";
  const requestedMode = explicitMode;
  const mode =
    journalAppendOnly ? "append" : explicitMode ?? (target === "decisions" ? "append" : "replace");
  const modeIgnored = journalAppendOnly && requestedMode === "replace";
  const content = typeof args?.content === "string" ? args.content : "";
  const createIfMissing = args?.createIfMissing !== false;
  const tag = sessionTag(exec?.agent);

  if (inCrossProject()) {
    const revision = manifestRevision(info.manifest);
    if (mode === 'replace' && (explicitMode !== 'replace' || args.ifRevision === undefined)) {
      return {ok:false,nothingWritten:true,reason:'请用 mode:"append" 追加；整份替换须显式 replace 并传目标台账的 ifRevision。'};
    }
    if (args.ifRevision !== undefined && args.ifRevision !== revision) {
      return {ok:false,stale:true,nothingWritten:true,currentRevision:revision,reason:'目标项目修订号不匹配，请回读目标台账并合并，未覆盖。'};
    }
    if (!content.trim() && mode === 'replace') return {ok:false,nothingWritten:true,reason:'不能用空白正文覆盖目标台账。'};
    if (!internal.managed) {
      try { checkedBody(info,content,target); }
      catch { return {ok:false,nothingWritten:true,reason:'提交内容的项目、角色或封印不符，未写入。请使用目标项目的编辑快照。'}; }
    }
  }

  const relPath =
    target === "decisions"
      ? info.decisionsRel
      : target === "journal"
        ? info.journalRel
        : info.activeRel;

  if (target === "decisions" && cardModeOf(info, "decisions").card === true) {
    const cmode = cardModeOf(info, "decisions");
    if (mode === "replace") {
      return {
        ok: false,
        mode: "card",
        dir: cmode.dirRel,
        reason:
          `关键决策是**卡片模式**（\`${cmode.dirRel}/\`）⇒ **不能整份 replace**（一个目录无法被一次写入替换）。\n` +
          `★ 要改某一条 ⇒ 读出来改它那张卡（\`${cmode.dirRel}/D195.md\`）；★ 要新增 ⇒ 用默认的 append（写一张新卡）。`,
      };
    }
    if (content.trim() === "") return { ok: false, reason: "content 不能为空。" };
    const parts = splitIntoCardParts(content, "decisions");
    if (parts.length === 0) {
      return {
        ok: false,
        mode: "card",
        dir: cmode.dirRel,
        reason:
          "卡片模式下写入**必须自带条目编号**（每条以 `## D<n> · <标题>` 开头）—— " +
          "因为**编号就是文件名**（那是卡片化唯一能给、单文件给不了的收益）。\n" +
          "★ 编号取「现有最大 +1」即可。",
      };
    }
    const existingKeys = new Set(listCards(memBase, cmode.dirRel).map((c) => c.key));
    const clash = parts.filter((p) => existingKeys.has(p.key)).map((p) => p.key);
    if (clash.length > 0) {
      return {
        ok: false,
        mode: "card",
        dir: cmode.dirRel,
        reason:
          `这些编号**已经有一张卡了**：${clash.join(" · ")} ⇒ 拒绝覆盖（覆盖 = 静默丢掉原来那张）。\n` +
          "★ 想改它就先 `ledger_read({target:\"decisions\", entry})` 读出来，或换一个**未用过**的编号。",
        duplicates: clash,
      };
    }

    const seenInBatch = new Set();
    const dupInBatch = [];
    for (const p of parts) {
      if (seenInBatch.has(p.key)) dupInBatch.push(p.key);
      seenInBatch.add(p.key);
    }
    if (dupInBatch.length > 0) {
      return {
        ok: false,
        mode: "card",
        dir: cmode.dirRel,
        reason:
          `这一批里**自己就重号了**：${[...new Set(dupInBatch)].join(" · ")} ⇒ **整批拒绝，一张都没写**。\n` +
          "★ 为什么必须整批拒绝：编号就是文件名，同批两条同一个编号 ⇒ 后一条会**静默覆盖**前一条，\n" +
          "  而旧实现会回 `written:2` —— 报告写了两条、磁盘只剩一条，**丢了还报成功**。\n" +
          "★ 请给每条换成不同的编号（例如依次 +1）再重试。",
        duplicates: [...new Set(dupInBatch)],
        batchDuplicates: true,
      };
    }

    const badKeys = parts.filter((p) => !isSafeCardKey(p.key)).map((p) => p.key);
    if (badKeys.length > 0) {
      return {
        ok: false,
        mode: "card",
        dir: cmode.dirRel,
        reason:
          `这些编号不能变成文件名（只允许字母数字与 . _ -）：${badKeys.join(" · ")} ⇒ **整批拒绝，一张都没写**。\n` +
          "★ 原来这条是在写入循环里查的 ⇒ 前面几张已经落地、到这一张才报错，会留下**半批**。",
        invalidKeys: badKeys,
      };
    }
    const writtenKeys = [];
    const supersededOld = [];
    const v5Meta = args?.v5 && typeof args.v5 === "object" ? args.v5 : undefined;
    const pidDec = projectOf(root);
    for (const p of parts) {
      let cardBody = !v5Meta && info.manifest?.protocolVersion === V5_PROTOCOL_VERSION ? v5CardText(p.text) : p.text;
      if (v5Meta !== undefined) {
        cardBody = applyV5HeaderToText(
          cardBody,
          {
            status: v5Meta.status ?? "active",
            customLabel: v5Meta.customLabel,
            confidence: v5Meta.confidence,
            scope: v5Meta.scope,
            triggers: v5Meta.triggers,
            files: v5Meta.files,
            supersedes: v5Meta.supersedes,
            summary: v5Meta.summary,
            progress: v5Meta.progress,
            rationale: v5Meta.rationale,
          },
          pidDec ? { kind: "decisions", project: pidDec, key: p.key } : undefined
        );
      }
      const w = writeCard(memBase, cmode.dirRel, p.key, cardBody, { kind: "decisions" });
      if (w.ok !== true) return { ok: false, reason: `写卡片 ${p.key} 失败：${w.reason}`, mode: "card", written: writtenKeys };
      writtenKeys.push(p.key);
      if (v5Meta?.supersedes) {
        for (const oldKey of v5NormalizeList(v5Meta.supersedes, 8)) {
          const sr = markV5CardSuperseded({
            memBase,
            dirRel: cmode.dirRel,
            oldKey,
            newKey: p.key,
            kind: "decisions",
            projectId: pidDec,
          });
          if (sr.ok) supersededOld.push(oldKey);
        }
      }
    }
    if (!inCrossProject() && args?.hotState && typeof args.hotState === "object") {
      try {
        updateV5SessionHotState(root, memBase, info, exec?.agent?.session?.header?.id, args.hotState);
      } catch {

      }
    }
    let indexed = false;
    try {
      indexed = writeCardIndex(memBase, cmode.dirRel, cardDirLabel("decisions"), {}).ok === true;
    } catch {

    }
    const newRevision = bumpRevision(root, exec?.agent?.session?.header?.id);
    if (info.logRel !== undefined) {
      try {
        appendAudit(root, info, {
          tag,
          target: "decisions",
          mode,
          relPath: cmode.dirRel,
          lines: writtenKeys.length,
          revision: newRevision,
          sessionId: exec?.agent?.session?.header?.id,
        });
      } catch {

      }
    }
    return {
      ok: true,
      mode: "card",
      target: "decisions",
      dir: cmode.dirRel,
      written: writtenKeys.length,
      cards: writtenKeys,
      indexRefreshed: indexed,
      ...(newRevision === undefined ? { revisionWarning: '正文已写入但修订号未确认，请回读，不要重复追加。' } : { revision: newRevision }),
      note: `已写成 ${writtenKeys.length} 张卡（在 \`${cmode.dirRel}/\`）。★ 键就是地址：\`${cmode.dirRel}/${writtenKeys[0]}.md\`。`,
    };
  }

  if (relPath === undefined) {
    return {
      ok: false,
      reason:
        "这个项目还没有登记台账结构。请先调用 ledger_init（或让用户执行 /ledger init）。",
      hint: "ledger_init",
    };
  }

  if (target === "principles") {

    const forged = typeof args?.authorizedBy === "string" && args.authorizedBy.trim() !== "";

    const sidForGrant = String(exec?.agent?.session?.header?.id ?? "");
    const grant = sidForGrant === "" ? undefined : principleGrantOf(state, sidForGrant);
    const authorizedBy = grant === undefined ? "" : grant.authorizedBy;
    if (authorizedBy === "") {
      return {
        ok: false,
        reason:
          "**根本原则条例只能由用户授权后写入** —— 这次调用没有携带**由用户动作产生**的授权，所以一个字节都没写。\n" +
          (forged
            ? "★ 注意：你（或调用方）传了 `authorizedBy`，但**那个字符串从来就不是授权凭据** ——\n" +
              "  任何人都能写一个字符串，所以它证明不了任何事（v1.2.8 起已把它从工具参数里彻底移除）。\n"
            : "") +
          "★ 正确流程（两条，任选）：\n" +
          `  ① 用 \`${PRINCIPLE_GRANT_TOOL}\` 弹一张**授权卡片**，用户点了"授权"即可（一次一授权）；\n` +
          "  ② 用 `ledger_propose_principle` 登记**一条具体提议**，" +
          "再请用户敲 `/ledger principles approve` —— ★ 批准**只在命令行层**，你调不到。",
        refused: true,
        ...(forged ? { selfAssertedAuthIgnored: true } : {}),
        hint: PRINCIPLE_GRANT_TOOL,
      };
    }
    const r = writePrinciples(root, {
      content,
      mode: explicitMode ?? "append",
      authorizedBy,
      exec,
      tag,
    });

    if (r.ok === true && grant !== undefined) {
      consumePrincipleGrant(state, sidForGrant);
    }
    return r;
  }

  const abs = path.resolve(memBase, relPath);
  if (!isUnderReal(memBase, abs).ok) return { ok: false, target, reason: "ledger_write: 目标逃出了项目根", path: abs, unsafePath: true };

  const readPrior = () => {
    try { return fs.readFileSync(abs, 'utf8'); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
  };
  let rawExisting;
  try { rawExisting = readPrior(); }
  catch (err) { return { ok: false, target, reason: `原文件读取失败，未覆盖：${err.message}` }; }
  if (internal.managed && (rawExisting !== internal.expectedRaw || args.ifRevision !== manifestRevision(info.manifest)))
    return { ok: false, stale: true, reason: '活跃台账或清单在提交前变化，请核对最新版本。' };
  if (rawExisting === undefined && !createIfMissing) {
    return { ok: false, reason: `文件不存在且 createIfMissing 为假：${relPath}` };
  }
  const r3Ex = rawExisting !== undefined ? readFingerprint3(rawExisting) : { ok: false };
  if (inCrossProject() && rawExisting !== undefined) {
    try { checkedBody(info,rawExisting,target,'-'); }
    catch { return {ok:false,nothingWritten:true,reason:'原文件的项目、角色或封印不符，保留原件。'}; }
  }
  const existing = rawExisting !== undefined && r3Ex.ok
    ? applyFingerprint3(rawExisting, undefined, { strip: true }).text
    : rawExisting;
  const r3In = readFingerprint3(content);
  const cleanContent = r3In.ok ? applyFingerprint3(content, undefined, { strip: true }).text : content;

  let next;
  if (mode === "append") {

    const base = target === 'active' ? splitChangeRegister(existing ?? "").body : (existing ?? '');
    if (base === "") next = cleanContent;
    else next = (base.endsWith("\n") ? base : base + "\n") + (cleanContent === "" ? "" : "\n" + cleanContent);
  } else {
    next = cleanContent;
  }

  const modeWasExplicit = args?.mode === "append" || args?.mode === "replace";
  if (
    target === "active" &&
    mode === "replace" &&
    !modeWasExplicit &&
    args?.force !== true &&
    existing !== undefined
  ) {
    const wasLines = countLines(existing);
    const willLines = countLines(next);
    const dropped = wasLines - willLines;
    if (wasLines >= 40 && willLines < wasLines * 0.5 && dropped >= 30) {
      return {
        ok: false,
        refused: true,
        reason:
          `★ **拒绝写入**：这会是一次**整份替换**，而且行数**从 ${wasLines} 掉到 ${willLines}**（少了 ${dropped} 行）。\n` +
          "★ 为什么拦：这次调用**没有显式声明 `mode`** —— 而 `target:\"active\"` 的**默认就是 `replace`**。\n" +
          "  ⇒ 这个形状正是「**本想追加、却漏了 `mode:\"append\"`**」（本项目真发生过一次：330 → 38 行，`LEDGER.md` 还被 git 忽略、没有备份）。\n" +
          "★ 三条出路（**任选一条即可放行，绝不卡住有意的操作**）：\n" +
          "  ① 你本来就想**追加** ⇒ 传 `mode:\"append\"`（这是最常见的情形）；\n" +
          "  ② 你确实想**整份替换/精简** ⇒ 显式传 `mode:\"replace\"`（**说了就放行**）；\n" +
          "  ③ 你确认要这样 ⇒ 传 `force:true`。\n" +
          "★ 一个字节都没写。",
        stats: { wasLines, willLines, dropped },
        hint: "mode:\"append\" | mode:\"replace\" | force:true",
      };
    }
  }

  let preserved = [];
  const declaredRev = args?.ifRevision;
  const currentRev = manifestRevision(info.manifest);
  const declaredStale = Number.isFinite(declaredRev) && Math.floor(declaredRev) !== currentRev;
  const rescue = failure => internal.managed || target !== 'active' ? failure :
    holdDraft(info, { mode, content, stale: declaredStale }, rawExisting, failure, exec?.agent?.session?.header?.id);
  if (target === "active" && mode === "replace" && existing !== undefined && existing !== next && declaredStale) {

    if (existing.includes('<!-- work:')) return rescue({ ok: false, stale: true, currentRevision: currentRev,
      reason: '旧版整体替换会拆散已编号现场，请先审阅新版后合并。' });
    const lost = lostEntries(existing, next);
    if (lost.length > 0) {
      preserved = lost;

      const existingBlock = existing.includes(PRESERVE_HEADING)
        ? existing.slice(existing.indexOf(PRESERVE_HEADING))
        : "";
      const block =
        `\n\n${PRESERVE_HEADING}\n\n` +
        `> 下面是**别的会话**写进台账、而这次重写没包含的条目。插件自动留在这里，` +
        `合并进正文后可以整段删掉。行首的 \`[xxxx]\` 是写入者的会话编号。\n\n` +
        preserved.join("\n") +
        "\n";
      next = next.replace(/\s+$/, "") + "\n" + (existingBlock === "" ? "" : `\n${existingBlock}\n`) + block;
    }
  }

  const beforeLines = target === 'active' ? bodyLineCount(existing ?? "") : countLines(existing ?? '');
  let bodyLines = countLines(next);
  let moves = [];
  if (target === "active") {
    const when = new Date();
    const register = body => {
      const lines = countLines(body);
      const line = changeRegisterLine(when, { mode: internal.maintenance ? 'archive' : mode, tag,
        delta: lines - beforeLines, lines, revision: currentRev + 1 });
      return withChangeRegister(body, line, existing, changeRegisterMaxOf(info));
    };
    let cooling;
    try { cooling = planCooling(info, existing, next, register, exec?.taskContext); }
    catch (err) { return rescue(failWork(err)); }
    moves = cooling.moves;
    if (internal.maintenance && !moves.length) return { ok: true, changed: false, overThreshold: info.overThreshold };
    bodyLines = countLines(cooling.body);
    next = cooling.text;
  }

  const finalLines = countLines(next);
  if (target === 'active' && finalLines > capOf(info) && finalLines >= info.activeLines) {
    const failure = {
      ok: false,
      reason: `活跃台账将变成 ${finalLines} 行，超过临时上限 ${capOf(info)}，请用 ledger_archive 先整理。`,
      lines: finalLines,
      temporaryMax: capOf(info),
      maxActiveLines: info.maxActiveLines,
      ...(preserved.length === 0 ? {} : { preservedEntries: preserved.length }),
      hint: "ledger_archive",
    };
    return rescue(failure);
  }
  const onCoolingFailure = failure => moves.length ? rescue(failure) : failure;
  let cooled;
  try { cooled = saveCooling(info, moves, true); }
  catch (err) { return onCoolingFailure(failWork(err)); }

  const backup = target === "journal" || target === "decisions" || target === "active"
    ? backupBeforeWrite({ memBase, rel: relPath, prevText: rawExisting, forceHot: true })
    : { ok: false, skipped: true, reason: "非单例目标" };
  const rawFpW = r3Ex.ok
    ? { kind: target, project: r3Ex.id.project ?? projectOf(root), key: "-" }
    : r3In.ok
      ? { project: projectOf(root) ?? r3In.id.project }
      : undefined;
  const fpIdW =
    rawFpW !== undefined
      ? { kind: rawFpW.kind ?? target, project: projectOf(root) ?? rawFpW.project, key: rawFpW.key ?? "-" }
      : undefined;
  const cleanChars = next.length;
  if (fpIdW !== undefined && fpIdW.project !== undefined) next = applyFingerprint3(next, fpIdW, {
    brand: /^ledger-fp-front:/m.test(r3Ex.ok ? rawExisting : content) ? 'v4' : undefined,
  }).text;
  try {
    if (inCrossProject() && !backup.ok && !backup.skipped) return {ok:false,reason:'未能核实目标备份，原文件未覆盖。',backupFailed:true};
    if (moves.length && !backup.ok) return onCoolingFailure({ ok: false, target, reason: '整理前快照未成功，原件未移除。', backupFailed: backup.reason ?? '未知' });
    internal.prepare?.(next);
    if (moves.length) saveCooling(info, moves, false);
    if ((moves.length || internal.managed || inCrossProject()) && JSON.stringify(readManifest(root)) !== JSON.stringify(info.manifest))
      return onCoolingFailure({ ok: false, stale: true, reason: '清单在写前发生变化，未覆盖现场。' });
    if (readPrior() !== rawExisting) return onCoolingFailure({ok:false, target, stale:true, reason:'原文件已变化，未覆盖，请重新读取。'});
  } catch (err) { return onCoolingFailure({ok:false, target, reason:`原文件复核失败，未覆盖：${err.message}`}); }
  const writeResult = writeFileAtomic(abs, next);
  if (writeResult.ok !== true) {
    return onCoolingFailure({
      ok: false,
      target,
      mode,
      reason:
        `写台账失败（**旧内容完好，一个字节都没动**）：${writeResult.reason ?? "未知原因"}\n` +
        "★ 这是原子写：新内容要么整体落地，要么完全不落 —— 不会留下半截文件。",
      atomic: true,
      path: abs,
    });
  }

  if (target === "active" && !inCrossProject()) {
    try {
      recordBlockHistory(root, next, Date.now());
      const previous = new Set(extractV5ActiveBlocks(splitChangeRegister(existing).body).map(b => b.text));
      const cleanNext = fpIdW ? applyFingerprint3(next, undefined, { strip: true }).text : next;
      const activeBlocksNow = extractV5ActiveBlocks(splitChangeRegister(cleanNext).body)
        .filter(b => !b.isPointerSection && !b.isChangeRegister && !previous.has(b.text)).map(b => b.heading);
      touchV5BlockUsage(memBase, activeBlocksNow, "edit");
    } catch {

    }
  }
  if (!inCrossProject() && args?.hotState && typeof args.hotState === "object") {
    try {
      updateV5SessionHotState(root, memBase, info, exec?.agent?.session?.header?.id, args.hotState);
    } catch {

    }
  }

  const newRevision = bumpRevision(root, exec?.agent?.session?.header?.id);
  const lines2 = finalLines;

  let auditLine;
  if (info.logRel !== undefined) {
    try {
      for (const entry of cooled) appendAudit(root, info, { tag, target: 'active', mode: 'archive', relPath: entry.path,
        lines: lines2, revision: newRevision, sessionId: exec?.agent?.session?.header?.id });
      auditLine = appendAudit(root, info, {

        ...(target === "journal" ? { kind: AUDIT_KIND_JOURNAL } : {}),
        tag,
        target,
        mode,
        relPath,
        lines: lines2,
        revision: newRevision,
        sessionId: exec?.agent?.session?.header?.id,
      });
    } catch {

      auditLine = undefined;
    }
  }

  let staged;
  let staging;

  if (shouldAutoStage(info).allow) {
    const r = gitAdd(root, [relPath]);
    staging = stageOutcomeOf(r, [relPath]);
    staged = staging.staged;
  }

  return {
    ok: true,
    target,
    mode,
    path: abs,
    relative: relPath,

    lines: finalLines,

    changedBy: bodyLines - beforeLines,
    chars: cleanChars,

    ...(tag === undefined ? {} : { sessionTag: tag }),
    ...(newRevision === undefined ? { revisionWarning: '正文已写入但修订号未确认，请回读，不要重复追加。' } : { revision: newRevision }),

    ...(preserved.length === 0
      ? {}
      : {
          preservedEntries: preserved.length,
          preservedNote:
            `本次重写没包含 ${preserved.length} 条**别的会话**写的条目，插件已自动保留在 ` +
            `「${PRESERVE_HEADING}」小节里（带它们的会话编号）。**你不需要重写** —— ` +
            "但下次维护这份台账时，请把保留区的内容合并进正文，并删掉那个小节。",
        }),
    overThreshold: target === "active" && finalLines > info.maxActiveLines,
    ...(target === 'active' && finalLines > info.maxActiveLines ? { temporaryMax: capOf(info), maxActiveLines: info.maxActiveLines } : {}),
    ...(target === 'active' && !internal.managed && (/(?:过程|测试流水|设计理由|长期理由)\s*[：:]/.test(content) || countLines(content) > 30)
      ? { organizationHint: '自由稿按原意保存，未猜测拆分；请以稳定 workItem 编号标清现场、process、reason 和 conditions。' } : {}),
    ...(cooled.length ? { changed: true, autoArchived: cooled } : {}),

    ...(backup?.ok === true ? { backup: backup.rel } : {}),
    ...(backup?.ok === true || backup?.skipped === true ? {} : { backupFailed: backup?.reason ?? "未知" }),

    ...(modeIgnored
      ? {
          modeIgnored: "replace",
          modeNote:
            "★ 你传了 `mode:\"replace\"`，但 `target:\"journal\"` **只能追加** —— 这个参数被忽略了，" +
            "历史完整保留，本次内容接在末尾。\n" +
            "★ 为什么：流水是「只追加的历史」，这条承诺写在 README、工具描述和台账里。\n" +
            "  只留一个显式出口，等于这条承诺**只对不传参数的调用成立** —— 想清空的人一定会去传它。\n" +
            "★ 若确实需要整理历史：那应当是一次**单独的、有预览与备份的迁移操作**，不是日常写入的后门。",
        }
      : {}),

    ...(staged === undefined ? {} : { staged }),

    ...(staging === undefined || staging.stagedPaths.length === 0
      ? {}
      : { stagedPaths: staging.stagedPaths }),

    ...(staging === undefined || staging.stagedSkipped.length === 0
      ? {}
      : { stagedSkipped: staging.stagedSkipped }),
    ...(staging === undefined || staging.stagedNote === undefined
      ? {}
      : { stagedNote: staging.stagedNote }),
  };
}

export function defineArchiveTool(state) {
  return {
    name: "ledger_archive",
    description:
      "Move entries out of the active ledger into the append-only archive, under " +
      "`<archiveDir>/YYYY-MM/weekN`. YOU choose which entries to archive and supply both the " +
      "text being archived and the trimmed active ledger. Existing archive files are never " +
      "rewritten: the entries are appended to the current period's file, so history is kept. " +
      "★ THE ONLY REQUIREMENT (the sole content gate): `entries` must be a CONTIGUOUS VERBATIM " +
      "SLICE of the current active ledger — copy it out as-is, do not reword, do not merge " +
      "non-adjacent pieces, do not invent lines. If it is, the call succeeds and reports " +
      "`archivedSegment` (the line range it came from) so the batch is traceable. " +
      "★★ THE ACTIVE LEDGER ITSELF IS YOUR OWN DRAFT: edit it, trim it, rewrite old lines in " +
      "place, delete finished sections — none of that blocks archiving. You are NOT required to " +
      "preserve every old line elsewhere; the only thing that has to be genuine is the slice " +
      "you archive. Leading/trailing blank lines in `entries` are tolerated as formatting noise. " +
      "★ Pass `ifRevision` (the revision you read) to guard against another session writing " +
      "meanwhile — if it no longer matches, nothing is written and you are asked to re-read. " +
      "Re-sending the same `entries` will not duplicate an already committed archive batch. " +
      "Use workAction:list/read for pending drafts and work versions, merge/restore with current ifRevision, or maintain for conservative cooling.",
    parameters: {
      type: "object",
      properties: {
        root: ROOT_PARAM,
        ...workActions,
        entries: {
          type: "string",
          description:
            "A CONTIGUOUS VERBATIM SLICE of the active ledger, to append to the archive. " +
            "Copy it from the file exactly; do not reword, reorder, merge non-adjacent pieces, " +
            "or invent lines. (Leading/trailing blank lines are ok.)",
        },
        newActive: {
          type: "string",
          description:
            "The full new content of the active ledger, with the archived slice removed. " +
            "★ You may freely edit, trim, condense or rewrite the remaining lines — this is " +
            "your working draft, so it does NOT have to be a mere deletion of `entries`.",
        },
        label: {
          type: "string",
          description: "Optional short label for this archive batch, written as a heading.",
        },
        ifRevision: {
          type: "number",
          description:
            "The revision you read the active ledger at (from ledger_read/ledger_status). " +
            "If it no longer matches the manifest's revision, the call is refused and " +
            "NOTHING is written.",
        },
        force: {
          type: "boolean",
          description:
            "Allow deliberate manual selection of pinned blocks. Never raises the temporary line limit.",
        },
        blocks: {
          type: "array",
          items: { type: "string" },
          description:
            "V5 BLOCK ARCHIVE: pass IDs (e.g. [\"B2\"]) or unique ## heading snippets. Pass the revision from plan:true as ifRevision because IDs change after every removal. Unmatched or ambiguous selectors cancel the whole batch. Default: leave a tier-2 pointer.",
        },
        tier: {
          type: "number",
          enum: [1, 2, 3],
          description:
            "For blocks mode: target cooling tier — 1 = L1 folded summary in place, 2 = L2 one-line pointer at bottom section (default), 3 = L3 pure archive pool.",
        },
        pointer: {
          type: "string",
          description: "For blocks mode (tier 2): optional custom one-line pointer text.",
        },
        summary: {
          type: "string",
          description: "For blocks mode (tier 1): optional concise summary line kept in place.",
        },
        plan: {
          type: "boolean",
          description:
            "V5 READ-ONLY: set true to list all addressable blocks (B1..Bn) and outputTokens-based cooling candidates without writing anything.",
        },
        taskContext: {
          type: "string",
          description: "Optional current task keywords for plan:true so high-relevance blocks are protected from cooling.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const r = archiveLedger(rootFromExec(exec, args), args, exec);
      if (r.ok === true && r.mode !== 'plan' && r.changed !== false) noteLedgerTouched(state, exec, r);
      return r;
    },
  };
}

export function archiveLedger(root, args, exec) {
  const start = inspect(root);
  const unsafe = refuseIfMemoryRootUnsafe(start, ['active', 'archiveDir']);
  if (unsafe !== undefined) return unsafe;
  const run = () => archiveLedgerCore(root, args, exec);
  if (['list', 'read'].includes(args?.workAction) || (args?.plan === true && args?.workAction === undefined)) {
    try { return run(); } catch (e) { return failWork(e); }
  }
  return withWorkLock(start, run);
}

export function maintainWorkItems(root, exec) {
  try {
    const info = inspect(root);
    if (!info.manifest || !info.activeExists || !info.archiveRel ||
        (typeof info.activeText === 'string' && (!pressure(info, info.activeText) || !info.activeText.includes('<!-- work:'))))
      return { ok: true, changed: false, overThreshold: info.overThreshold };
    return archiveLedger(root, { workAction: 'maintain' }, exec);
  } catch (e) { return failWork(e); }
}

function archiveLedgerCore(root, args, exec) {
  const info = inspect(root);

  const unsafeMem = refuseIfMemoryRootUnsafe(info, ["active", "archiveDir"]);
  if (unsafeMem !== undefined) return unsafeMem;
  const roleCollision = refuseMemoryRoleCollision(root, info, "active");
  if (roleCollision !== undefined) return roleCollision;
  if (args?.workAction !== undefined) return runWorkAction(workContext(root, exec), info, args);
  if (inCrossProject() && args.plan !== true && args.ifRevision !== manifestRevision(info.manifest)) {
    return {ok:false,nothingWritten:true,stale:args.ifRevision !== undefined,reason:'跨项目归档请先读取目标 plan，再传同一版本的 ifRevision。'};
  }
  if (info.activeRel === undefined || info.archiveRel === undefined) {
    return { ok: false, reason: "这个项目还没有登记台账结构，先 ledger_init。", hint: "ledger_init" };
  }
  const memBase = memoryBaseOf(info, root);
  const archiveAbs = path.resolve(memBase, info.archiveRel);
  const activeAbs = path.resolve(memBase, info.activeRel);
  if (!isUnderReal(memBase, archiveAbs).ok) return { ok: false, reason: "ledger_archive: 归档目录逃出了项目根", path: archiveAbs, unsafePath: true };
  if (!isUnderReal(memBase, activeAbs).ok) return { ok: false, reason: "ledger_archive: 活跃台账逃出了项目根", path: activeAbs, unsafePath: true };

  const rawPriorActive = readTextSafe(activeAbs);
  if (rawPriorActive === undefined) return { ok: false, reason: '活跃台账不存在或读取失败。', nothingWritten: true };
  const r3Prior = readFingerprint3(rawPriorActive);
  if (inCrossProject() && args.plan !== true) {
    try { checkedBody(info,rawPriorActive,'active','-'); }
    catch { return {ok:false,nothingWritten:true,reason:'活跃台账身份或封印不符，尚未归档。'}; }
  }
  const priorActive = r3Prior.ok ? applyFingerprint3(rawPriorActive, undefined, { strip: true }).text : rawPriorActive;

  const registerMarker = '## 变更登记（插件自动维护）';
  if (priorActive.includes(registerMarker) && (priorActive.indexOf(registerMarker) !== priorActive.lastIndexOf(registerMarker) ||
      !extractV5ActiveBlocks(priorActive).some(b => b.heading === registerMarker))) {
    return { ok: false, reason: '变更登记标题重复或出现在正文示例中，请先核实。', nothingWritten: true };
  }
  const bodyOnly = splitChangeRegister(priorActive).body;

  if (args?.plan === true) {
    const meter = readV5WorkMeter(memBase);
    const evalRes = evaluateV5CoolingCandidates(bodyOnly, meter, { taskContext: args?.taskContext });
    const allBlocks = extractV5ActiveBlocks(bodyOnly)
      .filter((b) => !b.isChangeRegister && !b.isPointerSection)
      .map((b) => ({
        id: b.id,
        heading: b.heading,
        lines: b.lines,
        isPinned: b.isPinned,
        isDone: b.isDone,
        isFoldedSummary: b.isFoldedSummary,
      }));
    return {
      ok: true,
      mode: "plan",
      revision: manifestRevision(info.manifest),
      lines: countLines(priorActive),
      maxActiveLines: info.maxActiveLines,
      cumOutputTokens: evalRes.cumOutputTokens,
      blocks: allBlocks,
      coolingCandidates: evalRes.candidates,
      protectedBlocks: evalRes.protectedBlocks,
    };
  }

  const now = new Date();
  const { dir, label: periodLabel } = archiveStamp(now, info.manifest?.archiveWeekMode);
  const periodDir = path.join(archiveAbs, dir);

  const stem = path.basename(info.activeRel, path.extname(info.activeRel)) || "ledger";
  const archiveFile = path.join(periodDir, `${stem}-archive.md`);
  if (!isUnderReal(archiveAbs, archiveFile).ok || path.relative(activeAbs, archiveFile) === '') {
    return { ok: false, reason: '归档文件路径越界或与活跃台账重合。', unsafePath: true, nothingWritten: true };
  }

  let entries = "";
  let newActive = "";
  let r3NewActive = { ok: false };
  let v5BlockMeta;
  if (args?.blocks !== undefined) {
    const planRes = buildV5BlockArchivePlan(bodyOnly, args.blocks, {
      tier: args?.tier,
      pointer: args?.pointer,
      summary: args?.summary,
      force: args?.force === true,
      archiveRelHint: toGitRel(memBase, archiveFile),
    });
    if (planRes.ok !== true) return planRes;
    entries = planRes.entries;
    newActive = planRes.newActive;
    v5BlockMeta = {
      blockArchive: true,
      tier: planRes.tier,
      tierLabel: planRes.tierLabel,
      archivedBlocks: planRes.selected,
      ...(planRes.notFound.length > 0 ? { notFound: planRes.notFound } : {}),
    };
  } else {
    if (typeof args?.newActive !== 'string') return { ok: false, reason: '未传 newActive，已取消归档。', nothingWritten: true };
    const rawEntries = typeof args?.entries === "string" ? args.entries : "";
    entries = readFingerprint3(rawEntries).ok ? applyFingerprint3(rawEntries, undefined, { strip: true }).text : rawEntries;
    const rawNewActive = typeof args?.newActive === "string" ? args.newActive : "";
    r3NewActive = readFingerprint3(rawNewActive);
    newActive = r3NewActive.ok ? applyFingerprint3(rawNewActive, undefined, { strip: true }).text : rawNewActive;
  }
  if (entries.trim() === "") {
    return { ok: false, reason: "entries 为空 —— 没有东西要归档（或使用 V5 低门槛 blocks 参数指定区块 ID）。" };
  }

  const declaredRev = args?.ifRevision;
  const currentRev = manifestRevision(info.manifest);
  if (declaredRev !== undefined && !Number.isSafeInteger(declaredRev)) return { ok: false, reason: 'ifRevision 必须为整数。', nothingWritten: true };
  if (Number.isFinite(declaredRev) && Math.floor(declaredRev) !== currentRev) {
    return {
      ok: false,
      reason:
        `ifRevision 是 ${Math.floor(declaredRev)}，而当前是 ${currentRev} —— ` +
        "你手上的活跃台账**不是最新版**，直接归档会丢掉别的会话刚写的条目。" +
        "请先 `ledger_read` 重取最新内容，再重新归档。",
      currentRevision: currentRev,
      stale: true,
    };
  }

  const tag = sessionTag(exec?.agent);
  const beforeLines = bodyLineCount(priorActive);
  const bodyLines = countLines(newActive);
  let registered = withChangeRegister(
    newActive,
    changeRegisterLine(now, {
      mode: "archive",
      tag,
      delta: bodyLines - beforeLines,
      lines: bodyLines,
      revision: currentRev + 1,
    }),
    priorActive,
    changeRegisterMaxOf(info),
  );
  const lines = countLines(registered);
  if (lines > capOf(info) && lines >= info.activeLines) {
    return {
      ok: false,
      reason:
        `newActive 仍有 ${lines} 行（临时上限 ${capOf(info)}）—— **归档没有写入、` +
        "活跃台账也没有改动**，一个字节都没动。请保留草稿并多归档一些旧条目。",
      archiveFile: toGitRel(memBase, archiveFile),
      lines,
      maxActiveLines: info.maxActiveLines,
      nothingWritten: true,
    };
  }

  const priorBodyForArchive = splitChangeRegister(priorActive).body;

  let seg;
  if (v5BlockMeta === undefined) {
    seg = archiveSegmentOf(priorBodyForArchive, entries);
  } else {
    const source = priorBodyForArchive.split(/\r?\n/);
    const ranges = v5BlockMeta.archivedBlocks;
    const expected = ranges.map(b => source.slice(b.startLine - 1, b.endLine).join('\n')).join('\n\n');
    if (expected !== entries) return { ok: false, reason: '选块与原文不一致。', nothingWritten: true };
    seg = { ok: true, startLine: ranges[0].startLine, endLine: ranges.at(-1).endLine,
      lineCount: ranges.reduce((sum, b) => sum + b.endLine - b.startLine + 1, 0) };
  }
  if (seg.ok !== true) {
    return {
      ok: false,
      reason: seg.why,
      hint: seg.hint,
      nothingWritten: true,

      contract:
        "归档要求（唯一一条）：`entries` 必须是**旧的活跃台账里一整段连续的真实内容**，" +
        "逐字复制、不许改写、不许拼接。★ 活跃台账本身你怎么改都可以，那是你自己的底稿 —— " +
        "**只有进归档的这一段必须是真的**。",
    };
  }

  const goneLines = lostLines(
    priorBodyForArchive,
    splitChangeRegister(newActive).body + "\n" + splitChangeRegister(entries).body,
  );

  const batchBody = entries.replace(/(?:\r?\n)+$/, '');
  const bodySha = createHash("sha256")
    .update(batchBody, "utf8")
    .digest("hex")
    .slice(0, 12);
  const batchMark = `<!-- batch:${bodySha} -->`;
  let rawPrevArchive;
  try { rawPrevArchive = fs.readFileSync(archiveFile, 'utf8'); }
  catch (e) {
    if (e.code !== 'ENOENT') return { ok: false, reason: `旧归档读取失败：${e.message}`, nothingWritten: true };
    rawPrevArchive = '';
  }
  const r3Arch = readFingerprint3(rawPrevArchive);
  if (inCrossProject()) {
    try {
      checkedBody(info,rawPrevArchive,'archive');
      if (typeof args.newActive === 'string') checkedBody(info,args.newActive,'active','-');
    } catch { return {ok:false,nothingWritten:true,reason:'归档或新台账身份、封印不符，保留原件。'}; }
  }
  const prevArchive = r3Arch.ok ? applyFingerprint3(rawPrevArchive, undefined, { strip: true }).text : rawPrevArchive;
  const alreadyArchived = prevArchive.includes(`${batchMark}\n\n${batchBody}\n`);

  const stale = () => readTextSafe(activeAbs) !== rawPriorActive || manifestRevision(readManifest(root)) !== currentRev;
  if (stale()) return { ok: false, stale: true, reason: '台账已变化，请重新选块。', nothingWritten: true };
  const backup = backupBeforeWrite({ memBase, rel: info.activeRel, prevText: rawPriorActive, forceHot: true });
  if (inCrossProject() && !backup.ok && !backup.skipped) return {ok:false,reason:'目标备份未核实，未执行归档。',nothingWritten:true};
  if (!alreadyArchived) {

    const heading =
      `\n\n## ${stamp(now)} 归档` +
      `${typeof args?.label === "string" && args.label !== "" ? `（${args.label}）` : ""} ` +
      `${batchMark}\n\n`;
    const prefix = prevArchive === "" ? `# 台账归档 · ${periodLabel}\n` : "";

    const fpArchProj = r3Arch.ok ? (projectOf(root) ?? r3Arch.id.project) : undefined;
    const fpOptArch =
      r3Arch.ok && fpArchProj !== undefined
        ? { fp: { kind: r3Arch.id.kind ?? "archive", project: fpArchProj, key: r3Arch.id.key ?? "-" } }
        : undefined;
    const archWrite = writeFileAtomic(archiveFile, prevArchive + prefix + heading + batchBody + "\n", fpOptArch);
    if (archWrite.ok !== true) {
      return { ok: false, reason: `写归档文件失败（活跃台账尚未改动）：${archWrite.reason ?? "未知"}`, atomic: true };
    }
  }

  const rawFpAct = r3Prior.ok
    ? { kind: "active", project: projectOf(root) ?? r3Prior.id.project, key: "-" }
    : r3NewActive.ok
      ? { project: projectOf(root) ?? r3NewActive.id.project }
      : undefined;
  const fpIdAct =
    rawFpAct !== undefined
      ? { kind: rawFpAct.kind ?? "active", project: rawFpAct.project, key: rawFpAct.key ?? "-" }
      : undefined;
  if (fpIdAct !== undefined && fpIdAct.project !== undefined) registered = applyFingerprint3(registered, fpIdAct, {
    brand: /^ledger-fp-front:/m.test(rawPriorActive) ? 'v4' : undefined,
  }).text;
  const archivedRaw = readTextSafe(archiveFile);
  const archivedClean = r3Arch.ok ? applyFingerprint3(archivedRaw, undefined, { strip: true }).text : archivedRaw;
  if (stale() || !archivedClean?.includes(`${batchMark}\n\n${batchBody}\n`)) {
    return { ok: false, reason: '归档回读不一致或台账已变化，未覆盖活跃台账。请重新巡检。', archivedTo: toGitRel(memBase, archiveFile) };
  }
  const activeWrite = writeFileAtomic(activeAbs, registered);
  if (activeWrite.ok !== true) {
    return {
      ok: false,
      reason:
        `写活跃台账失败（**旧内容完好**）：${activeWrite.reason ?? "未知"}\n` +
        "★ 归档文件已写入（只追加，不会丢），但 active 没动 ⇒ 这批条目**还在台账里**，可以原样重试。",
      atomic: true,
      archivedTo: info?.archiveRel,
    };
  }

  try {
    if (!inCrossProject()) {
      recordBlockHistory(root, registered, Date.now());
      if (v5BlockMeta?.tier === 1) touchV5BlockUsage(memBase, v5BlockMeta.archivedBlocks.map(b => b.key), 'edit');
    }
  } catch {

  }

  const newRevision = bumpRevision(root, exec?.agent?.session?.header?.id);
  if (info.logRel !== undefined) {
    try {
      appendAudit(root, info, {
        tag,
        target: "active",
        mode: "archive",
        relPath: info.activeRel,
        lines,
        revision: newRevision,
        sessionId: exec?.agent?.session?.header?.id,
      });
    } catch {

    }
  }

  let staged;
  let staging;

  if (shouldAutoStage(info).allow) {

    const wanted = [toGitRel(root, archiveFile), info.activeRel];
    const r = gitAdd(root, wanted);
    staging = stageOutcomeOf(r, wanted);
    staged = staging.staged;
  }

  return {
    ok: true,
    archivedTo: toGitRel(memBase, archiveFile),
    period: periodLabel,
    activeLines: lines,
    activeWriteTo: info.activeRel,
    appended: prevArchive !== "",

    archivedSegment: {
      startLine: seg.startLine,
      endLine: seg.endLine,
      lineCount: seg.lineCount,
      note: v5BlockMeta ? '这是旧台账正文中的总范围，具体分段见 archivedBlocks（1 基、含两端）。' : "这是 entries 在**旧活跃台账**里所处的行号区间（1 基、含两端）。",
    },
    ...(v5BlockMeta === undefined ? {} : v5BlockMeta),
    ...(backup?.ok === true ? { backup: backup.rel } : {}),
    ...(backup?.ok === true || backup?.skipped === true ? {} : { backupFailed: backup?.reason ?? "未知" }),

    ...(goneLines.length === 0
      ? {}
      : {
          goneFromActive: goneLines.length,
          goneSample: goneLines.slice(0, 3).map((l) => l.slice(0, 80)),
          goneNote:
            "这些行不在新台账、也不在本批 entries 里。★ **这不影响归档成功** —— " +
            "活跃台账是你可以随意编辑的底稿。列出来只是让你知道这次带走了多少、留下了多少；" +
            "如果其中有你以为已经归档的内容，再补一次 ledger_archive 即可。",
        }),
    ...(tag === undefined ? {} : { sessionTag: tag }),
    ...(newRevision === undefined ? { revisionWarning: '归档已写入但修订号未确认，请重新读取台账。' } : { revision: newRevision }),
    ...(staged === undefined ? {} : { staged }),
    ...(staging === undefined || staging.stagedPaths.length === 0
      ? {}
      : { stagedPaths: staging.stagedPaths }),
    ...(staging === undefined || staging.stagedSkipped.length === 0
      ? {}
      : { stagedSkipped: staging.stagedSkipped }),
    ...(staging === undefined || staging.stagedNote === undefined
      ? {}
      : { stagedNote: staging.stagedNote }),
  };
}

export function auditFileRel(info, now) {

  const l0Rel = logFileRel(info, "L0", now);
  if (typeof l0Rel !== "string" || l0Rel === "") return undefined;
  const l0Name = path.basename(l0Rel);
  const l0Num = /-(\d{3})\.md$/.exec(l0Name)?.[1];
  return l0Rel.replace(/L0-.*\.md$/, l0Num === undefined ? "L0-ledger-changes.md" : `L0-ledger-changes-${l0Num}.md`);
}

export function appendAudit(root, info, rec) {
  const now = new Date();
  const fileRel = auditFileRel(info, now);
  if (!fileRel) return undefined;

  const memBase = memoryBaseOf(info, root);
  const abs = path.resolve(memBase, fileRel);
  if (!isUnderReal(memBase, abs).ok) return undefined;
  const who = rec.tag === undefined ? "(无编号)" : rec.tag;

  const kind =
    rec.kind === AUDIT_KIND_PRINCIPLE ||
    rec.kind === AUDIT_KIND_GOALS ||
    rec.kind === AUDIT_KIND_JOURNAL ||
    rec.kind === AUDIT_KIND_LESSONS
      ? rec.kind
      : rec.mode === "archive"
        ? AUDIT_KIND_ARCHIVE
        : AUDIT_KIND_WRITE;
  const line =
    `- ${stampSec(now)} (${kind}) [${who}] ${rec.target} ${rec.mode} → \`${rec.relPath}\` ` +
    `${rec.lines} 行` +
    (rec.revision === undefined ? "" : ` · revision→${rec.revision}`) +
    (inCrossProject() ? ' · 跨项目' : '') +
    (typeof rec.sessionId === "string" && rec.sessionId !== "" ? ` · \`${rec.sessionId}\`` : "");
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || (inCrossProject() && (!st.isFile() || st.nlink !== 1))) return undefined;
  } catch (e) {
    if (e.code !== 'ENOENT') return undefined;
  }
  ensureDir(path.dirname(abs));
  fs.appendFileSync(abs, line + "\n", "utf8");
  recordVisitorAudit(root);
  void info;
  return { path: abs, relative: fileRel };
}

export function logFileList(info) {
  if (info.logAbs === undefined) return [];
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const abs = path.join(dir, e.name);
      if (!isUnderReal(info.logAbs, abs).ok) continue;
      if (e.isDirectory()) {
        walk(abs, depth + 1);
        continue;
      }
      const m = /^(L[0-4])-.*\.md$/.exec(e.name);
      if (m === null) continue;
      let bytes = 0;
      try {
        bytes = fs.statSync(abs).size;
      } catch {

      }
      const rel = toGitRel(memoryBaseOf(info, info.projectRoot), abs);

      const period = /(\d{4}-\d{2})/.exec(toGitRel(info.logAbs, abs))?.[1];
      out.push({ level: m[1], abs, rel, period, bytes });
    }
  };
  walk(info.logAbs, 0);

  const shardNo = (rel) => {
    const m = /-(\d{3})\.md$/.exec(path.basename(rel));
    return m === null ? 1 : Number(m[1]);
  };
  const logicalOf = (rel) => {
    const b = path.basename(rel);
    const m = /^(.*?)-\d{3}(\.md)$/.exec(b);
    return m === null ? b : `${m[1]}${m[2]}`;
  };
  return out.sort((a, b) => {
    const da = path.dirname(a.rel);
    const db = path.dirname(b.rel);
    if (da !== db) return da < db ? -1 : 1;
    const la = logicalOf(a.rel);
    const lb = logicalOf(b.rel);
    if (la !== lb) return la < lb ? -1 : 1;
    return shardNo(a.rel) - shardNo(b.rel);
  });
}

export function normTime(raw, isEnd) {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  if (s === "") return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return isEnd ? `${s} 23:59:59` : `${s} 00:00:00`;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s)) return `${s}:${isEnd ? "59" : "00"}`;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return s;
  if (/^\d{4}-\d{2}$/.test(s)) return isEnd ? `${s}-31 23:59:59` : `${s}-01 00:00:00`;
  return undefined;
}

export function aggregateFiles(entries) {
  const map = new Map();
  for (const e of entries) {
    if (e.level !== "L2") continue;

    const text = e.text.replace(/\s+\[[^\]]*\]\s*$/, "").trim();
    const op = e.kind ?? "?";
    let rec = map.get(text);
    if (rec === undefined) {
      rec = { path: text, ops: new Set(), count: 0, first: e.at, last: e.at };
      map.set(text, rec);
    }
    rec.ops.add(op);
    rec.count += 1;
    if (e.at !== undefined) rec.last = e.at;
    if (rec.first === undefined) rec.first = e.at;
  }
  return [...map.values()]
    .sort((a, b) => b.count - a.count)
    .map((r) => ({ path: r.path, ops: [...r.ops].sort().join(""), count: r.count, first: r.first, last: r.last }));
}

export function logRead(root, args) {  const info = inspect(root);
  if (logDirOf(info) === undefined) {

    const guess = info.logGuess;
    return {
      ok: false,
      reason:
        guess === undefined
          ? "这个项目还没有启用活动日志。用 `ledger_init` 传 `logDir` 登记（例如 `_ledger-log`），" +
            "或先写一次台账再重试。"
          : `项目里有 \`${guess}\` 目录，但它**没有登记进清单**，所以日志并没在采集 —— ` +
            "本插件不擅自往项目里写任何东西。要启用它，让 AI 把清单的 `logDir` 设成 " +
            `\`${guess}\`（用 \`ledger_init\` 或 \`ledger_conform\`）。`,
      ...(guess === undefined ? {} : { logDirFoundButNotEnabled: guess }),
      hint: "ledger_init",
    };
  }

  const view0 = typeof args?.view === "string" ? args.view : "timeline";
  const levels =
    Array.isArray(args?.levels) && args.levels.length > 0
      ? new Set(args.levels.filter((l) => LOG_LEVEL_NAMES.includes(l)))
      : view0 === "users"
        ? new Set(["L4"])
        : new Set(DEFAULT_READ_LEVELS);

  if (view0 === "audit") levels.add("L0");

  if (view0 === "users") levels.add("L4");

  const since = normTime(args?.since, false);
  const until = normTime(args?.until, true);
  const sincePeriod = since?.slice(0, 7);
  const untilPeriod = until?.slice(0, 7);
  const needle = typeof args?.grep === "string" && args.grep !== "" ? args.grep.toLowerCase() : undefined;

  const files = logFileList(info).filter((f) => {
    if (!levels.has(f.level)) return false;

    if (view0 === 'users' && /^L4-questions(?:-\d+)?\.md$/i.test(path.basename(f.abs))) return false;
    if (f.period !== undefined) {
      if (sincePeriod !== undefined && f.period < sincePeriod) return false;
      if (untilPeriod !== undefined && f.period > untilPeriod) return false;
    }
    return true;
  });

  const entries = [];
  let scannedLines = 0;
  let unreadable = 0;
  for (const f of files) {
    const raw = readTextSafe(f.abs);
    if (raw === undefined) {
      unreadable += 1;
      continue;
    }
    for (const line of raw.split("\n")) {
      if (line.trim() === "" || line.startsWith("#")) continue;
      const e = parseLogLine(f.level, line);
      if (e.at !== undefined) {
        if (since !== undefined && e.at < since) continue;
        if (until !== undefined && e.at > until) continue;
      }
      if (needle !== undefined && !line.toLowerCase().includes(needle)) continue;
      scannedLines += 1;
      entries.push(e);
    }
  }

  const view = typeof args?.view === "string" ? args.view : "timeline";
  const limit =
    Number.isFinite(args?.limit) && args.limit > 0
      ? Math.min(Math.floor(args.limit), LOG_MAX_LIMIT)
      : numOf("logDefaultLimit", LOG_DEFAULT_LIMIT);

  if (view === "raw") {
    const slice = entries.slice(0, limit);
    return {
      ok: true,
      view,
      logDir: info.logRel,
      files: files.map((f) => f.rel),
      matched: entries.length,
      returned: slice.length,
      truncated: entries.length > slice.length,
      nextCursor: slice.length > 0 ? slice.at(-1).at ?? null : null,
      lines: slice.map((e) => e.raw),
    };
  }

  if (view === "files") {
    const agg = aggregateFiles(entries);
    return {
      ok: true,
      view,
      logDir: info.logRel,
      files: files.map((f) => f.rel),
      matched: entries.length,
      returned: agg.length,
      truncated: false,

      touched: agg.filter((a) => /[AM]/.test(a.ops)),
      readOnly: agg.filter((a) => a.ops === "R"),
    };
  }

  if (view === "audit") {

    const rows = entries.filter((e) => AUDIT_KINDS.includes(e.kind));
    const slice = rows.slice(0, limit);

    const byTag = new Map();
    for (const r of rows) {
      const m = /\[([^\]]+)\]/.exec(r.text);
      const tag = m === null ? "(无编号)" : m[1];
      byTag.set(tag, (byTag.get(tag) ?? 0) + 1);
    }
    return {
      ok: true,
      view,
      logDir: info.logRel,
      matched: rows.length,
      returned: slice.length,
      truncated: rows.length > slice.length,
      nextCursor: slice.length > 0 ? slice.at(-1).at ?? null : null,

      bySession: [...byTag.entries()].map(([tag, count]) => ({ tag, count })),
      changes: slice.map((e) => ({ at: e.at, text: e.text })),
      ...(rows.length === 0
        ? { note: "还没有台账改动审计记录（第一次有会话写台账后就会出现）。" }
        : {}),
    };
  }

  if (view === "users") {
    entries.sort((a, b) => {
      const x = a.at ?? "";
      const y = b.at ?? "";
      return x < y ? -1 : x > y ? 1 : 0;
    });
    const slice = entries.slice(0, limit);
    const skipped = entries.length - slice.length;
    const byTag = new Map();
    for (const e of entries) {

      const m = /^user(?::([0-9a-z]+))?$/.exec(e.kind ?? "");
      const tag = m?.[1] ?? "(无编号)";
      byTag.set(tag, (byTag.get(tag) ?? 0) + 1);
    }
    return {
      ok: true,
      view,
      logDir: info.logRel,
      files: files.map((f) => f.rel),
      filesUnreadable: unreadable,
      matched: entries.length,
      returned: slice.length,
      truncated: skipped > 0,
      nextCursor: slice.length > 0 ? slice.at(-1).at ?? null : null,
      bySession: [...byTag.entries()].map(([tag, count]) => ({ tag, count })),
      messages: slice.map((e) => ({ at: e.at ?? null, kind: e.kind ?? null, text: e.text })),
      ...(entries.length === 0
        ? {
            note:
              "还没有用户消息记录。若 L4 是关着的（清单 `logLevels.L4:false`），打开它才会开始记；" +
              "另外它**只记本插件启用之后**的消息 —— 之前的会话没有回溯补写（那些原话在官方会话日志里）。",
          }
        : {}),
    };
  }

  if (view === "failures") {
    const fails = entries.filter((e) => e.level === "L3" && e.text.includes("[失败]"));
    const slice = fails.slice(0, limit);

    const hint =
      fails.length > 0
        ? "失败详情不在本日志里：本插件只记「哪一步失败」。要看当时的报错全文，" +
          "去读官方会话日志 `$DSH_HOME/sessions/<编码后的 cwd>/<session-id>/session.v4.jsonl.zstd`" +
          "（多帧 zstd；cwd 的编码规则见 README）。"
        : undefined;
    return {
      ok: true,
      view,
      logDir: info.logRel,
      matched: fails.length,
      returned: slice.length,
      truncated: fails.length > slice.length,
      nextCursor: slice.length > 0 ? slice.at(-1).at ?? null : null,
      failures: slice.map((e) => ({ at: e.at, text: e.text })),
      ...(hint === undefined ? {} : { hint }),
    };
  }

  entries.sort((a, b) => {
    const x = a.at ?? "";
    const y = b.at ?? "";
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const slice = entries.slice(0, limit);

  const skipped = entries.length - slice.length;
  return {
    ok: true,
    view: "timeline",
    logDir: info.logRel,
    files: files.map((f) => f.rel),
    filesUnreadable: unreadable,
    scannedLines,
    matched: entries.length,
    returned: slice.length,
    truncated: skipped > 0,
    nextCursor: slice.length > 0 ? slice.at(-1).at ?? null : null,
    entries: slice.map((e) => ({ at: e.at ?? null, level: e.level, kind: e.kind ?? null, text: e.text })),
  };
}

export { defineNoteTool, defineHandoffTool, defineLockTool } from "./workspace-tools.js";
