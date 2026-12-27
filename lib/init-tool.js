import fs from "node:fs";
import path from "node:path";
import { DEFAULT_IGNORE_LINES, OK_SCHEMA, PROTOCOL_REQUIREMENTS, PROTOCOL_VERSION, ROOT_PARAM, name, satisfiedProtocolVersion } from "./defs.js";
import { detectManifestRel, manifestFileNameFor, MANIFEST_REL_CANDIDATES } from "./daemon-bridge.js";
import { V5_PROTOCOL_VERSION, V5_UPGRADE_PROGRESS_REL, scanV5LegacyBacklog } from "./v5-protocol.js";
import { V5_STATE_MD_REL, V5_STATE_JSON_REL, refreshV5StateFile } from "./v5-state.js";
import { V5_WORK_METER_REL } from "./v5-cooling.js";
import { parseGoalCards } from "./part2.js";
import { bumpRevision, currentSettings, manifestRevision, precedenceIsProject, precedenceValue, skeletonOf } from "./part1.js";
import { defaultLogLevels, ensureDir, fail, git, gitAdd, inspect, isAbsoluteAnywhere, isUnder, isUnderReal, lossless, memoryRootIgnoreLines, mergeGitignore, parseLevels, readManifest, realpathOf, shouldAutoStage, stageOutcomeOf, stamp, toGitRel, writeFileAtomic } from "./part2.js";
import { renderResult, rootFromExec } from "./part3.js";
import { migrateToV3, writeSecurityMd } from "./part7.js";
import { writeManifestSynced } from "./manifest-mirror.js";
import { clearProjectCache, ensureProjectId, verifySeal, readFingerprint3 } from "./fingerprint.js";

import { cardDirLabel, cardModeOf, isSafeCardKey, listCards, splitIntoCardParts, v5CardText, writeCard, writeCardIndex } from "./card-ops.js";

export function defineInitTool() {
  return {
    name: "ledger_init",
    description:
      "Register the ledger structure YOU designed for this project, and optionally initialize " +
      "Git. This does not impose any template: you choose the file names, how many files there " +
      "are, and what fields they hold. It writes the pointer manifest, runs `git init` when " +
      "asked, merges (never overwrites) .gitignore, and can write your initial file contents. " +
      "The structure must satisfy: one active ledger, one separate long-lived decisions record, " +
      "and one append-only archive directory.",
    parameters: {
      type: "object",
      properties: {
        active: {
          type: "string",
          description: "Relative path of the ACTIVE ledger file you designed, e.g. \"LEDGER.md\".",
        },
        decisions: {
          type: "string",
          description: "Relative path of the long-lived decisions record, e.g. \"DECISIONS.md\".",
        },
        archiveDir: {
          type: "string",
          description:
            "Relative path of the append-only archive directory, e.g. \"_ledger-archive\".",
        },
        maxActiveLines: {
          type: "number",
          description: "Project line budget. The settings panel takes precedence by default. Up to 20% temporary overflow is allowed; check ledger_status for the effective limit.",
        },
        initialActive: {
          type: "string",
          description:
            "Optional initial content for the active ledger. Written only if it does not already exist.",
        },
        initialDecisions: {
          type: "string",
          description:
            "Optional initial content for the decisions record. Written only if it does not already exist.",
        },
        journal: {
          type: "string",
          description:
            "Optional relative path of the APPEND-ONLY TURN JOURNAL, e.g. \"JOURNAL.md\". Keep " +
            "dated per-session history here instead of in the active ledger: the active ledger " +
            "is CURRENT STATE (may be condensed/archived) while the journal is HISTORY (append-only). " +
            "Omit to skip registering a new journal path.",
        },
        initialJournal: {
          type: "string",
          description:
            "Optional initial content for the journal. Written only if it does not already exist.",
        },

        goals: {
          type: "string",
          description:
            "Optional relative path of the GOAL TREE, e.g. \"GOALS.md\". Goals are cards linked " +
            "into a tree (maintained via the `ledger_goals` tool): for what objective, which " +
            "sub-objectives, and WHICH PATHS WORKED / WHICH DID NOT (lessons). The plugin MAY " +
            "create this file. Omitting this file does not disable the default goal card directory.",
        },
        initialGoals: {
          type: "string",
          description:
            "Optional initial content for the goal tree. Written only if it does not already exist.",
        },
        principles: {
          type: "string",
          description:
            "Optional relative path of the FUNDAMENTAL PRINCIPLES file, e.g. \"PRINCIPLES.md\". " +
            "★ This call only REGISTERS the path — it NEVER creates or writes that file. The " +
            "principles are the USER's, not yours: they come into existence and change ONLY " +
            "through explicit user authorization (`/ledger principles <text>` typed by the user, " +
            "an approved proposal or a user-granted write window). Registering the path is what makes " +
            "that authorized path usable.",
        },

        lessons: {
          type: "string",
          description:
            "Optional relative path of the LESSONS file, e.g. \"LESSONS.md\". Holds the pitfalls " +
            "YOU hit (wrong measuring stick, bad fixture, misplaced guard, unverified assumption, " +
            "wrongly recorded value), each with symptom / root cause / fix. The plugin MAY create " +
            "this file. Omitting this file does not disable the default lesson card directory.",
        },
        initialLessons: {
          type: "string",
          description:
            "Optional initial content for the lessons file. Written only if it does not already exist.",
        },

        decisionsDir: {
          type: "string",
          description:
            "Optional relative directory for ONE-CARD-PER-FILE decisions, e.g. \"decisions\". " +
            "New V3 layouts include card directories by default. Registers and creates the directory if needed, but does " +
            "NOT migrate an existing single-file `decisions` record; use `ledger_migrate` for that.",
        },
        lessonsDir: {
          type: "string",
          description:
            "Optional relative directory for ONE-CARD-PER-FILE lessons (`L<n>` pitfalls / `E<n>` " +
            "experience), e.g. \"lessons\". Same semantics as `decisionsDir`.",
        },
        goalsDir: {
          type: "string",
          description:
            "Optional relative directory for ONE-CARD-PER-FILE goal-tree cards (`g<n>`), e.g. " +
            "\"goals\". Same semantics as `decisionsDir`.",
        },
        gitInit: {
          type: "boolean",
          description:
            "Set true to run `git init` when the project is not already a repository. " +
            "**Default is FALSE** — the plugin will NOT create a repository for you. " +
            "Rationale: `git init` turns the directory into a repo, and everything placed there " +
            "afterwards may end up in a later `git add`/`push`. That decision belongs to the user. " +
            "Pass `gitInit: true` only when you are sure this project should be version-controlled.",
        },
        gitignore: {
          type: "boolean",
          description: "Create/merge .gitignore. Default true.",
        },
        gitignoreLines: {
          type: "array",
          items: { type: "string" },
          description: "Extra lines to ensure are present in .gitignore.",
        },
        autoGitAdd: {
          type: "boolean",
          description:
            "Allow automatic Git staging for local flat layouts (default true there). V3 memory directories and cross-project writes are never auto-staged, even if true.",
        },
        archiveWeekMode: {
          type: "string",
          enum: ["month", "year"],
          description:
            "Whether the weekN segment of YYYY-MM/weekN means week-of-month (default) or week-of-year.",
        },
        allowContainer: {
          type: "boolean",
          description:
            "Set true to initialize a ledger in a CONTAINER workspace (a directory that is not " +
            "itself a repo but holds sub-projects, e.g. one with AGENTS.md or nested .git dirs). " +
            "Refused by default, because `git init` there would swallow every sub-project into one " +
            "wrong parent repo. Prefer switching the session's working directory to the sub-project.",
        },
        root: ROOT_PARAM,

        layout: {
          type: "string",
          enum: ["v3", "flat"],
          description:
            "Memory layout. BRAND-NEW projects default to V5 protocol with generation 3 layout: memory files go " +
            "into a private subdirectory `<project-name>-ledger-memory/`, and the card dirs + log dir " +
            "are created there so the project is born conformant. Existing projects are never " +
            "silently upgraded. `\"flat\"` = keep the legacy V2 layout (memory files directly in the " +
            "project root). `\"v3\"` = force generation 3 even when re-running on an existing project.",
        },
        memoryRoot: {
          type: "string",
          description:
            "V3: optional relative directory that holds ALL memory files (e.g. " +
            "\"<project-name>-ledger-memory\"). When set, `active` / `decisions` / `archiveDir` / " +
            "`logDir` / the card dirs / journal / goals / lessons / principles are all resolved " +
            "INSIDE it, while the manifest (new: `.ledger-memory.json`) and `.gitignore` stay at the project root. " +
            "OMIT on a brand-new project to get generation 3 by default; pass `layout:\"flat\"` " +
            "to get the legacy V2 layout instead.",
        },
        logDir: {
          type: "string",
          description:
            "Relative ACTIVITY LOG directory. New V3 layouts default to \"_ledger-log\"; omitting it does not disable logs. " +
            "Existing registrations are retained when reusing an existing layout. Logs use the same weekly buckets as the archive. " +
            "Relevant excerpts may surface in recovery and recall.",
        },
        logLevels: {
          type: "object",
          description:
            "L0 milestones, L1 turn summaries (ledger_log_write), L2 file flow, L3 tool flow, L4 user messages and question/answer evidence. " +
            "Factory defaults: L0/L1/L2/L4 on, L3 off. The settings panel takes precedence by default. Capsule collection is separate.",
          properties: {
            L0: { type: "boolean" },
            L1: { type: "boolean" },
            L2: { type: "boolean" },
            L3: { type: "boolean" },
            L4: { type: "boolean" },
          },
          additionalProperties: false,
        },
      },
      required: ["active", "decisions", "archiveDir"],
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const root = rootFromExec(exec, args);

      const layoutArg = typeof args?.layout === "string" ? args.layout.trim().toLowerCase() : "";
      if (layoutArg !== "" && layoutArg !== "v3" && layoutArg !== "flat") {
        throw fail(`ledger_init: 'layout' 只能是 "v3" 或 "flat"（收到 "${layoutArg}"）`);
      }
      for (const name of MANIFEST_REL_CANDIDATES) {
        const entry = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
        if (entry && !entry.isFile()) throw fail(`ledger_init: ${name} 不是普通清单文件，请先核实原件。`);
      }
      const manifestBefore = readManifest(root);
      const priorName = detectManifestRel(root);
      if (manifestBefore === undefined && fs.existsSync(path.join(root, priorName))) {
        throw fail(`ledger_init: 拒绝覆盖 —— \`${priorName}\` 已存在但无法解析为合法 JSON，请先修复或备份后再重试。`);
      }
      const isBrandNew = manifestBefore === undefined || Object.keys(manifestBefore ?? {}).length === 0;
      const explicitMemoryRoot = typeof args?.memoryRoot === "string" ? args.memoryRoot.trim() : "";
      const prevMemoryRoot = typeof manifestBefore?.memoryRoot === "string" ? manifestBefore.memoryRoot.trim() : "";

      const defaultMemDirName = `${path.basename(root)}-ledger-memory`;

      const wantV3ByDefault = explicitMemoryRoot === "" && layoutArg !== "flat" && (isBrandNew || layoutArg === "v3");
      const memoryRootArg = explicitMemoryRoot !== ""
        ? explicitMemoryRoot
        : prevMemoryRoot !== "" && layoutArg !== "flat"
          ? prevMemoryRoot
          : wantV3ByDefault
            ? defaultMemDirName
            : "";

      const wantsV3Now = memoryRootArg !== "";
      const dflt = (v, name) => (v !== "" ? v : wantsV3Now && (isBrandNew || layoutArg === "v3") ? name : v);
      let memRootRel;
      let memRootAbs = root;
      if (memoryRootArg !== "") {
        if (isAbsoluteAnywhere(memoryRootArg)) {
          throw fail(`ledger_init: 'memoryRoot' 必须是相对路径：${memoryRootArg}`);
        }
        const cand = path.resolve(root, memoryRootArg);
        const rootResolved = path.resolve(root);
        if (cand === rootResolved || (fs.existsSync(cand) && realpathOf(cand) === realpathOf(rootResolved))) {
          throw fail(`ledger_init: 'memoryRoot' 不能指向项目根目录本身：${memoryRootArg}`);
        }
        const r = isUnderReal(root, cand);
        if (r.ok !== true) {
          throw fail(`ledger_init: 'memoryRoot' 逃出了项目根：${memoryRootArg}（${r.why}）`);
        }
        memRootRel = toGitRel(root, cand);
        memRootAbs = cand;
      }

      const active = typeof args?.active === "string" ? args.active.trim() : "";
      const decisions = typeof args?.decisions === "string" ? args.decisions.trim() : "";
      const archiveDir = typeof args?.archiveDir === "string" ? args.archiveDir.trim() : "";

      const logDir = dflt(typeof args?.logDir === "string" ? args.logDir.trim() : "", "_ledger-log");

      const decisionsDir = dflt(typeof args?.decisionsDir === "string" ? args.decisionsDir.trim() : "", "decisions");
      const lessonsDir = dflt(typeof args?.lessonsDir === "string" ? args.lessonsDir.trim() : "", "lessons");
      const goalsDir = dflt(typeof args?.goalsDir === "string" ? args.goalsDir.trim() : "", "goals");

      const memBaseResolved = path.resolve(memRootAbs);
      for (const [label, value] of [
        ["decisionsDir", decisionsDir],
        ["lessonsDir", lessonsDir],
        ["goalsDir", goalsDir],
      ]) {
        if (value === "") continue;
        if (isAbsoluteAnywhere(value)) throw fail(`ledger_init: '${label}' 必须是相对路径：${value}`);
        const abs = path.resolve(memRootAbs, value);
        if (abs === memBaseResolved) {
          throw fail(`ledger_init: '${label}' 不能指向项目/记忆根目录本身：${value}`);
        }

        const chk = isUnderReal(memRootAbs, abs);
        if (chk.ok !== true) throw fail(`ledger_init: '${label}' 逃出了项目根：${value}（${chk.why}）`);
      }

      if (decisionsDir !== "" && decisions !== "" && decisionsDir === decisions) {
        throw fail("ledger_init: 'decisionsDir' 与 'decisions' 不能是同一个路径");
      }
      for (const [label, value] of [
        ["active", active],
        ["decisions", decisions],
        ["archiveDir", archiveDir],
      ]) {
        if (value === "") throw fail(`ledger_init: '${label}' 必须是非空字符串`);
        if (isAbsoluteAnywhere(value)) throw fail(`ledger_init: '${label}' 必须是相对路径：${value}`);
        const abs = path.resolve(memRootAbs, value);
        if (abs === memBaseResolved) {
          throw fail(`ledger_init: '${label}' 不能指向项目/记忆根目录本身：${value}`);
        }

        const chk = isUnderReal(memRootAbs, abs);
        if (chk.ok !== true) throw fail(`ledger_init: '${label}' 逃出了项目根：${value}（${chk.why}）`);
      }

      const fileIdentityOf = (rel) => {
        if (typeof rel !== "string" || rel.trim() === "") return undefined;

        const abs = path.resolve(memRootAbs, rel.trim());

        return process.platform === "win32" || process.platform === "darwin" ? abs.toLowerCase() : abs;
      };
      const prevManifestForRoles = readManifest(root) ?? {};
      const isValidInheritedRel = (v) => {
        if (typeof v !== "string" || v.trim() === "") return false;
        const t = v.trim();
        if (isAbsoluteAnywhere(t)) return false;
        const abs = path.resolve(memRootAbs, t);
        return abs !== memBaseResolved && isUnderReal(memRootAbs, abs).ok === true;
      };
      const effRole = (argVal, prevVal) =>
        typeof argVal === "string" && argVal.trim() !== ""
          ? argVal.trim()
          : isValidInheritedRel(prevVal)
            ? prevVal.trim()
            : "";
      {

        const roles = [
          ["active", active],
          ["decisions", decisions],
          ["journal", effRole(args?.journal, prevManifestForRoles.journal)],
          ["goals", effRole(args?.goals, prevManifestForRoles.goals)],
          ["principles", effRole(args?.principles, prevManifestForRoles.principles)],
          ["lessons", effRole(args?.lessons, prevManifestForRoles.lessons)],
        ].filter(([, v]) => v !== "");
        const seen = new Map();
        const clashes = [];
        for (const [label, rel] of roles) {
          const id = fileIdentityOf(rel);
          if (id === undefined) continue;
          const prev = seen.get(id);
          if (prev !== undefined) {
            clashes.push(`${prev.label}(${prev.rel}) 与 ${label}(${rel})`);
          } else {
            seen.set(id, { label, rel });
          }
        }
        if (clashes.length > 0) {
          throw fail(
            `ledger_init: 这几个**角色指向同一个文件** ⇒ 拒绝：\n  · ${clashes.join("\n  · ")}\n` +
              "★ 为什么必须拒：每种记忆的**语义不同**（状态 / 历史 / 决策 / 原则 / 目标 / 教训），\n" +
              "  两个角色落在一个文件上 ⇒ 一边写就是把另一边覆盖掉，而且**看起来都正常**。\n" +
              "★ 判据按**规范化后的绝对路径**比（`LEDGER.md` 与 `./LEDGER.md` 是同一个文件）：\n" +
              "  原始字符串比较会放过 `./x`、`a//b`、`x/../y` 这些写法" +
              (process.platform === "win32" || process.platform === "darwin" ? "，以及大小写差异" : "") +
              "。\n" +
              "★ 修法：给每个角色一个**不同的相对路径**再重试。",
            { roleClashes: clashes },
          );
        }
      }
      if (active === decisions) {
        throw fail("ledger_init: 活跃台账与决策记录必须是两个不同的文件（需求硬约束）。");
      }

      {

        const norm = (rel) => (typeof rel === "string" && rel.trim() !== "" ? path.resolve(memRootAbs, rel.trim()).toLowerCase() : undefined);
        const prevManifest = readManifest(root) ?? {};
        const prevPrinciplesAbs = norm(prevManifest.principles);
        const defaultPrinciplesDisk = path.resolve(memRootAbs, "PRINCIPLES.md");
        const diskPrinciplesAbs = fs.existsSync(defaultPrinciplesDisk) ? defaultPrinciplesDisk.toLowerCase() : undefined;

        const nextPrinciplesAbs =
          typeof args?.principles === "string" && args.principles.trim() !== ""
            ? norm(args.principles.trim())
            : prevPrinciplesAbs ?? diskPrinciplesAbs;
        const protectedPrinciplesSet = new Set(
          [prevPrinciplesAbs, diskPrinciplesAbs, nextPrinciplesAbs].filter((x) => x !== undefined),
        );
        if (protectedPrinciplesSet.size > 0) {
          const otherRoles = [
            ["active", active],
            ["decisions", decisions],
            ["archiveDir", archiveDir],
            ["logDir", logDir],
            ["decisionsDir", decisionsDir],
            ["lessonsDir", lessonsDir],
            ["goalsDir", goalsDir],
            ["journal", typeof args?.journal === "string" ? args.journal.trim() : prevManifest.journal],
            ["goals", typeof args?.goals === "string" ? args.goals.trim() : prevManifest.goals],
            ["lessons", typeof args?.lessons === "string" ? args.lessons.trim() : prevManifest.lessons],
          ];
          const hits = otherRoles
            .filter(([, rel]) => {
              const n = norm(rel);
              return n !== undefined && protectedPrinciplesSet.has(n);
            })
            .map(([label]) => label);
          if (hits.length > 0) {
            const hitTarget = nextPrinciplesAbs ?? prevPrinciplesAbs ?? diskPrinciplesAbs;
            throw fail(
              `ledger_init: 拒绝 —— **原则文件不能被登记成普通角色**。\n` +
                `  · 原则文件：\`${path.relative(root, hitTarget)}\`\n` +
                `   · 被撞上的角色：${hits.join(" · ")}\n` +
                `★ 为什么必须拒：一旦它同时是 active/journal 之类的普通角色，\n` +
                `  此后**每一次普通 ledger_write 都会合法地改到原则文件** —— 保护就形同虚设。\n` +
                `★ 「改变原则路径 / 解除原则保护」本身**是需要用户明确同意**的操作，\n` +
                `  不能用一次 ledger_init 悄悄完成。\n` +
                `★ 若你确实想换原则文件：先把新路径**显式**传进 \`principles\`（不与任何角色重合），再重试。`,
            );
          }
        }
      }

      if (logDir !== "") {
        if (isAbsoluteAnywhere(logDir)) throw fail(`ledger_init: 'logDir' 必须是相对路径：${logDir}`);
        const logAbsCheck = path.resolve(memRootAbs, logDir);
        if (logAbsCheck === memBaseResolved) {
          throw fail(`ledger_init: 'logDir' 不能指向项目/记忆根目录本身：${logDir}`);
        }

        {
          const chk = isUnderReal(memRootAbs, logAbsCheck);
          if (chk.ok !== true) throw fail(`ledger_init: 'logDir' 逃出了项目根：${logDir}（${chk.why}）`);
        }

        const archAbs = path.resolve(memRootAbs, archiveDir);
        if (isUnderReal(archAbs, logAbsCheck).ok || isUnderReal(logAbsCheck, archAbs).ok) {
          throw fail("ledger_init: 日志目录与归档目录不能互相包含（两者都按周分桶，嵌套会混淆）。");
        }
      }

      {
        const dirRoles = [
          ["decisionsDir", effRole(decisionsDir, prevManifestForRoles.decisionsDir)],
          ["lessonsDir", effRole(lessonsDir, prevManifestForRoles.lessonsDir)],
          ["goalsDir", effRole(goalsDir, prevManifestForRoles.goalsDir)],
          ["archiveDir", archiveDir],
          ["logDir", effRole(logDir, prevManifestForRoles.logDir)],
        ].filter(([, v]) => typeof v === "string" && v !== "");
        const dirSeen = new Map();
        const dirClashes = [];
        for (const [label, rel] of dirRoles) {
          const id = fileIdentityOf(rel);
          if (id === undefined) continue;
          const prev = dirSeen.get(id);
          if (prev !== undefined) {
            dirClashes.push(`${prev.label}(${prev.rel}) 与 ${label}(${rel})`);
          } else {
            dirSeen.set(id, { label, rel });
          }
        }
        if (dirClashes.length > 0) {
          throw fail(`ledger_init: 这几个**目录角色指向同一个目录** ⇒ 拒绝：\n  · ${dirClashes.join("\n  · ")}`, {
            dirRoleClashes: dirClashes,
          });
        }
        const fileRolesForCross = [
          ["active", active],
          ["decisions", decisions],
          ["journal", effRole(args?.journal, prevManifestForRoles.journal)],
          ["goals", effRole(args?.goals, prevManifestForRoles.goals)],
          ["principles", effRole(args?.principles, prevManifestForRoles.principles)],
          ["lessons", effRole(args?.lessons, prevManifestForRoles.lessons)],
        ].filter(([, v]) => v !== "");
        const fileDirClashes = [];
        for (const [fLabel, fRel] of fileRolesForCross) {
          const fId = fileIdentityOf(fRel);
          if (fId === undefined) continue;
          const dHit = dirSeen.get(fId);
          if (dHit !== undefined) {
            fileDirClashes.push(`${dHit.label}(${dHit.rel}) 与 ${fLabel}(${fRel})`);
          }
        }
        if (fileDirClashes.length > 0) {
          throw fail(
            `ledger_init: **目录角色与文件角色不能指向同一个路径** ⇒ 拒绝：\n  · ${fileDirClashes.join("\n  · ")}`,
            { fileDirClashes },
          );
        }
      }
      const activeAbs = path.resolve(memRootAbs, active);
      const decisionsAbs = path.resolve(memRootAbs, decisions);
      const archiveAbs = path.resolve(memRootAbs, archiveDir);
      if (isUnderReal(archiveAbs, activeAbs).ok || isUnderReal(archiveAbs, decisionsAbs).ok) {
        throw fail("ledger_init: 活跃台账/决策记录不能位于归档目录之内（归档只追加，会互相干扰）。");
      }

      const prevForLimit = readManifest(root) ?? {};
      const maxActiveLines =
        Number.isFinite(args?.maxActiveLines) && args.maxActiveLines > 0
          ? Math.floor(args.maxActiveLines)
          : Number.isFinite(prevForLimit.maxActiveLines) && prevForLimit.maxActiveLines > 0
            ? Math.floor(prevForLimit.maxActiveLines)
            : currentSettings().maxActiveLines;

      const notes = [];

      // BEGIN read-only preflight

      const journal = typeof args?.journal === "string" ? args.journal.trim() : "";
      if (journal !== "") {
        if (isAbsoluteAnywhere(journal)) throw fail(`ledger_init: 'journal' 必须是相对路径：${journal}`);
        const jAbs = path.resolve(memRootAbs, journal);
        if (jAbs === memBaseResolved) {
          throw fail(`ledger_init: 'journal' 不能指向项目/记忆根目录本身：${journal}`);
        }

        {
          const chk = isUnderReal(memRootAbs, jAbs);
          if (chk.ok !== true) throw fail(`ledger_init: 'journal' 逃出了项目根：${journal}（${chk.why}）`);
        }
        if (journal === active || journal === decisions) {
          throw fail("ledger_init: 流水与活跃台账/决策记录必须是不同的文件（三种记忆语义不同）。");
        }

      }

      const goals = typeof args?.goals === "string" ? args.goals.trim() : "";
      const principles = typeof args?.principles === "string" ? args.principles.trim() : "";

      const lessons = typeof args?.lessons === "string" ? args.lessons.trim() : "";
      for (const [label, value] of [
        ["goals", goals],
        ["principles", principles],
        ["lessons", lessons],
      ]) {
        if (value === "") continue;
        if (isAbsoluteAnywhere(value)) throw fail(`ledger_init: '${label}' 必须是相对路径：${value}`);
        const abs = path.resolve(memRootAbs, value);
        if (abs === memBaseResolved) {
          throw fail(`ledger_init: '${label}' 不能指向项目/记忆根目录本身：${value}`);
        }

        {
          const chk = isUnderReal(memRootAbs, abs);
          if (chk.ok !== true) throw fail(`ledger_init: '${label}' 逃出了项目根：${value}（${chk.why}）`);
        }
        if (value === active || value === decisions) {
          throw fail(`ledger_init: '${label}' 与活跃台账/决策记录必须是不同的文件（记忆语义不同）。`);
        }
      }
      if (goals !== "" && principles !== "" && goals === principles) {
        throw fail("ledger_init: 目标树与根本原则必须是不同的文件（一个是目标、一个是底线）。");
      }

      const newV5 = isBrandNew && wantsV3Now && layoutArg !== "flat";
      const seedGroups = [
        [decisionsDir, args?.initialDecisions, "decisions"],
        [lessonsDir, args?.initialLessons, "lessons"],
        [goalsDir, args?.initialGoals, "goals"],
      ];
      if (newV5 || manifestBefore?.protocolVersion === V5_PROTOCOL_VERSION) {
        const reserved = [V5_STATE_MD_REL, V5_STATE_JSON_REL, V5_WORK_METER_REL, V5_UPGRADE_PROGRESS_REL, ...MANIFEST_REL_CANDIDATES].map(fileIdentityOf);
        const roles = [active, decisions, journal, goals, lessons, principles, logDir, archiveDir, decisionsDir, lessonsDir, goalsDir].filter(Boolean);
        if (roles.some(rel => reserved.some(id => id === fileIdentityOf(rel) || fileIdentityOf(rel).startsWith(id + path.sep)))) {
          throw fail('ledger_init: 记忆路径与清单或 V5 状态文件（如 STATE.md）冲突。');
        }
      }
      if (newV5) {
        if (fs.existsSync(path.resolve(root, active)) || fs.existsSync(path.resolve(root, decisions)) ||
            (fs.existsSync(memRootAbs) && fs.readdirSync(memRootAbs).length)) {
          throw fail('ledger_init: 未找到根清单，但已有记忆文件或卡片。请先核对原清单、镜像和记忆目录，不按空项目初始化。');
        }
        for (const [, raw, kind] of seedGroups) {
          const keys = splitIntoCardParts(raw, kind).map(p => p.key.toLowerCase());
          if (keys.some(key => !isSafeCardKey(key))) throw fail(`ledger_init: ${kind} 初始卡编号不合法。`);
          if (new Set(keys).size !== keys.length) throw fail(`ledger_init: ${kind} 初始卡编号重复。`);
        }
      }
      // END read-only preflight

      if (args?.allowContainer !== true) {
        const probe = inspect(root);
        const containerWhy =
          probe.containerMarker !== undefined
            ? `本目录有工作区标志文件 \`${probe.containerMarker}\``
            : probe.nestedRepo !== undefined
              ? `本目录的子目录里有 Git 仓库（如 \`${probe.nestedRepo}\`）`
              : undefined;
        if (containerWhy !== undefined && !probe.isGitRepo) {
          throw fail(
            `ledger_init: 拒绝在容器工作区里初始化 —— ${containerWhy}。\n` +
              "这个目录是装着多个项目的总工作区，不是一个新项目；在此 `git init` 会把" +
              "下面所有子项目卷进一个错误的父仓库。\n" +
              "正确做法：把会话工作目录切到你要管理的那个**子项目**里，再在那里 `/ledger init`。\n" +
              "若你确实要在这个容器里建台账（例如给整个工作区做一份总台账），" +
              "请显式传 `allowContainer: true`，并考虑传 `gitInit: false`。"
          );
        }
      }

      const wantsGitInit = args?.gitInit === true;
      let gitInitDone = false;
      if (!wantsGitInit) {

        if (!fs.existsSync(path.join(root, ".git"))) {
          notes.push(
            "未执行 `git init`（**默认不建仓库**）。这不会影响台账本身。" +
              "★ 若你确实要把这个项目纳入 Git，请显式传 `gitInit: true` 后重跑，或自行 `git init`。"
          );
        }
      } else if (fs.existsSync(path.join(root, ".git"))) {
        notes.push("已经是 Git 仓库，跳过 git init。");
      } else {
        const r = git(root, ["init"]);
        if (r.ok) {
          gitInitDone = true;
          notes.push("已执行 git init（**你显式要求**的）。");
        } else {
          notes.push(`git init 失败（不影响台账本身）：${r.stderr || r.error || "未知原因"}`);
        }
      }

      let ignoreResult;
      if (args?.gitignore !== false) {
        const extra = Array.isArray(args?.gitignoreLines)
          ? args.gitignoreLines.filter((l) => typeof l === "string")
          : [];

        const v3Lines = memoryRootIgnoreLines({ memoryRoot: memRootRel, projectRoot: root });
        ignoreResult = mergeGitignore(root, [...DEFAULT_IGNORE_LINES, ...v3Lines, ...extra]);
      }

      const written = [];
      const skel = [];

      const ensureFile = (abs, rel, given, skelKey) => {
        if (!isUnderReal(memRootAbs, abs).ok) return;
        let hasEntry = false;
        try {
          fs.lstatSync(abs);
          hasEntry = true;
        } catch {
          hasEntry = false;
        }
        if (hasEntry || fs.existsSync(abs)) {
          if (typeof given === "string" && given !== "") notes.push(`${rel} 已存在，未覆盖。`);
          return;
        }
        const content = typeof given === "string" && given !== "" ? given : skeletonOf(skelKey);
        if (content === "") return;
        ensureDir(path.dirname(abs));
        if (writeFileAtomic(abs, content).ok === true) {
          written.push(rel);
          if (!(typeof given === "string" && given !== "")) skel.push(rel);
        }
      };
      ensureFile(activeAbs, active, args?.initialActive, "active");
      ensureFile(decisionsAbs, decisions, args?.initialDecisions, "decisions");

      if (journal !== "") ensureFile(path.resolve(memRootAbs, journal), journal, args?.initialJournal, "journal");
      if (goals !== "") ensureFile(path.resolve(memRootAbs, goals), goals, args?.initialGoals, "goals");
      if (lessons !== "") ensureFile(path.resolve(memRootAbs, lessons), lessons, args?.initialLessons, "lessons");

      ensureDir(archiveAbs);

      if (memRootRel !== undefined) {
        if (writeSecurityMd(memRootAbs)) {
          written.push("SECURITY.md");
          skel.push("SECURITY.md");
        }
      }

      if (logDir !== "") ensureDir(path.resolve(memRootAbs, logDir));

      const prev = readManifest(root) ?? {};
      const { projectId } = ensureProjectId(prev);
      for (const [dirRel, initRaw, kindKey] of seedGroups) {
        if (dirRel === "") continue;
        const dirAbs = path.resolve(memRootAbs, dirRel);
        ensureDir(dirAbs);
        if (typeof initRaw === "string" && initRaw.trim() !== "" && listCards(memRootAbs, dirRel).length === 0) {
          const split = splitIntoCardParts(initRaw, kindKey);
          for (const p of split) {
            const goal = kindKey === 'goals' ? parseGoalCards(p.text)[0] : undefined;
            const text = newV5 || prev.protocolVersion === V5_PROTOCOL_VERSION ? v5CardText(p.text, goal?.status) : p.text;
            const w = writeCard(memRootAbs, dirRel, p.key, text, { kind: kindKey, project: projectId });
            if (!w.ok) throw fail(`ledger_init: ${w.reason}`);
            if (newV5) {
              const saved = fs.readFileSync(w.path, 'utf8');
              if (readFingerprint3(saved).id?.project !== projectId || !verifySeal(saved).ok) throw fail(`ledger_init: ${p.key} 身份或封印复验失败。`);
            }
          }
          if (split.length > 0) writeCardIndex(memRootAbs, dirRel, cardDirLabel(kindKey));
        }
      }

      const now = new Date();

      const hadPrevManifest = Object.keys(prev).length > 0;

      if (principles !== "") {
        const pAbs = path.resolve(memRootAbs, principles);
        notes.push(
          fs.existsSync(pAbs)
            ? `根本原则 ${principles} 已登记（文件已存在）。`
            : `根本原则 ${principles} 已登记路径 —— 但**没有创建文件**（它只能由用户授权产生：` +
              `让用户敲 \`/ledger principles <内容>\`）。`
        );
      }

      const protoFacts = {

        decisionsDir: decisionsDir !== "" ? decisionsDir
          : typeof prev.decisionsDir === "string" ? prev.decisionsDir : undefined,
        lessonsDir: lessonsDir !== "" ? lessonsDir
          : typeof prev.lessonsDir === "string" ? prev.lessonsDir : undefined,
        goalsDir: goalsDir !== "" ? goalsDir
          : typeof prev.goalsDir === "string" ? prev.goalsDir : undefined,

        logDir: logDir !== "" ? logDir : typeof prev.logDir === "string" ? prev.logDir : undefined,

        memoryRoot: memRootRel !== undefined
          ? memRootRel
          : typeof prev.memoryRoot === "string" && prev.memoryRoot !== "" ? prev.memoryRoot : undefined,
      };
      const layoutGeneration = satisfiedProtocolVersion(protoFacts);
      if (newV5) {
        const errors = [];
        const backlog = scanV5LegacyBacklog(memRootAbs, protoFacts, errors);
        if (layoutGeneration !== PROTOCOL_VERSION || errors.length || backlog.length ||
            ![activeAbs, decisionsAbs].every(f => fs.statSync(f).isFile()) ||
            ![archiveAbs, path.resolve(memRootAbs, logDir)].every(d => fs.statSync(d).isDirectory())) {
          throw fail(`ledger_init: V5 结构或卡片校验失败，未登记清单。${errors.join('；')}`);
        }
      }
      const honestProtoVersion = Math.max(
        newV5 ? V5_PROTOCOL_VERSION : layoutGeneration,
        Number.isFinite(prev.protocolVersion) ? Math.floor(prev.protocolVersion) : 1
      );

      const manifest = {
        ...prev,
        version: 1,
        projectId,
        active,
        decisions,
        archiveDir,

        ...(Number.isFinite(args?.maxActiveLines) && args.maxActiveLines > 0
          ? { maxActiveLines: Math.floor(args.maxActiveLines) }
          : precedenceIsProject()
            ? { maxActiveLines }
            : Number.isFinite(prev.maxActiveLines) && prev.maxActiveLines > 0
              ? { maxActiveLines: Math.floor(prev.maxActiveLines) }
              : {}),

        ...(journal !== "" ? { journal } : {}),

        ...(decisionsDir !== "" ? { decisionsDir }
          : typeof prev.decisionsDir === "string" ? { decisionsDir: prev.decisionsDir } : {}),
        ...(lessonsDir !== "" ? { lessonsDir }
          : typeof prev.lessonsDir === "string" ? { lessonsDir: prev.lessonsDir } : {}),
        ...(goalsDir !== "" ? { goalsDir }
          : typeof prev.goalsDir === "string" ? { goalsDir: prev.goalsDir } : {}),

        ...(goals !== "" ? { goals } : {}),
        ...(principles !== "" ? { principles } : {}),
        ...(lessons !== "" ? { lessons } : {}),

        ...(Number.isFinite(args?.changeRegisterMax) && args.changeRegisterMax > 0
          ? { changeRegisterMax: Math.floor(args.changeRegisterMax) }
          : precedenceIsProject()
            ? {
                changeRegisterMax:
                  Number.isFinite(prev.changeRegisterMax) && prev.changeRegisterMax > 0
                    ? Math.floor(prev.changeRegisterMax)
                    : currentSettings().changeRegisterMax,
              }
            : Number.isFinite(prev.changeRegisterMax) && prev.changeRegisterMax > 0
              ? { changeRegisterMax: Math.floor(prev.changeRegisterMax) }
              : {}),

        autoGitAdd:
          args?.autoGitAdd === true
            ? true
            : args?.autoGitAdd === false
              ? false
              : memRootRel === undefined && typeof prev.memoryRoot !== "string",
        archiveWeekMode: args?.archiveWeekMode === "year" ? "year" : "month",

        ...(memRootRel !== undefined
          ? { memoryRoot: memRootRel }
          : typeof prev.memoryRoot === "string" && prev.memoryRoot !== ""
            ? { memoryRoot: prev.memoryRoot }
            : {}),
        createdAt: typeof prev.createdAt === "string" ? prev.createdAt : stamp(now),

        protocolVersion: honestProtoVersion,
        updatedAt: stamp(now),
      };

      if (logDir !== "") {
        manifest.logDir = logDir;
        if (
          args?.logLevels !== undefined ||
          precedenceIsProject() ||
          prev.logLevels !== undefined
        ) {
          manifest.logLevels = parseLevels(args?.logLevels ?? prev.logLevels, defaultLogLevels());
        }
      } else if (typeof prev.logDir === "string" && prev.logDir !== "") {

        manifest.logDir = prev.logDir;
        manifest.logLevels = parseLevels(args?.logLevels ?? prev.logLevels, defaultLogLevels());
      }

      manifest.revision = hadPrevManifest ? manifestRevision(prev) + 1 : 0;

      const manifestName = manifestFileNameFor(root, manifest);
      const mw = writeManifestSynced(root, manifest);
      if (mw.ok !== true) {
        throw fail(
          `ledger_init: 写清单失败 —— 文件已建好但**没有登记**，请修好权限后重试：${mw.reason ?? "未知"}`,
        );
      }

      clearProjectCache();
      const mirrorInit = mw.mirror;
      if (newV5) {
        const snapshot = refreshV5StateFile(root, memRootAbs, inspect(root));
        if (!snapshot.ok) notes.push('STATE.md 暂未生成，下一次状态刷新时重试。');
      }

      let staged;
      let staging;

      if (shouldAutoStage(inspect(root)).allow) {
        const wanted = [
          manifestName,
          active,
          decisions,

          ...(written.includes(journal) ? [journal] : []),
          ...(written.includes(goals) ? [goals] : []),
          ...(written.includes(lessons) ? [lessons] : []),
          ...(ignoreResult?.created ? [".gitignore"] : []),
        ];
        const r = gitAdd(root, wanted);
        staging = stageOutcomeOf(r, wanted);
        staged = staging.staged;
      }

      return {
        ok: true,
        projectRoot: root,

        ...(memRootRel !== undefined ? { memoryRoot: memRootRel } : {}),
        structure: {
          active,
          decisions,
          archiveDir,
          maxActiveLines,
          ...(journal !== "" ? { journal } : {}),
          ...(goals !== "" ? { goals } : {}),
          ...(principles !== "" ? { principles } : {}),
          ...(lessons !== "" ? { lessons } : {}),

          ...(decisionsDir !== "" ? { decisionsDir } : {}),
          ...(lessonsDir !== "" ? { lessonsDir } : {}),
          ...(goalsDir !== "" ? { goalsDir } : {}),
        },

        protocol: {
          builtGeneration: honestProtoVersion,
          currentGeneration: V5_PROTOCOL_VERSION,
          layoutGeneration,

          ...(wantsV3Now
            ? {
                layout: "v3",
                memoryDir: memRootRel,
                note:
                  `记忆文件在 \`${memRootRel}/\` 子目录（V3 布局，内容协议 V${honestProtoVersion}）。` +
                  "如果你其实想用**老布局**（记忆文件直接躺在项目根），" +
                  "请在 `ledger_init` 里传 `layout:\"flat\"` —— 但那只对**全新项目**有效；" +
                  "已有项目要改布局请用 `ledger_migrate`。",
              }
            : {
                layout: "flat",
                note:
                  "记忆文件直接躺在项目根（V2 老布局）。" +
                  "若不传 `layout` 或传 `layout:\"v3\"` 在**全新项目**上初始化，会默认建 V5 协议、V3 布局" +
                  "（记忆全部收进 `<项目名>-ledger-memory/` 子目录）。",
              }),
          ...(layoutGeneration >= PROTOCOL_VERSION
            ? {}
            : {

                stillMissing: PROTOCOL_REQUIREMENTS
                  .filter((r) => r.keys.some((k) => typeof protoFacts[k] !== "string" || protoFacts[k] === ""))
                  .map((r) => r.label),
                howToUpgrade: (() => {

                  const miss = PROTOCOL_REQUIREMENTS.filter((r) =>
                    r.keys.some((k) => typeof protoFacts[k] !== "string" || protoFacts[k] === "")
                  );
                  const parts = [];
                  if (miss.some((r) => r.since === 3)) {
                    parts.push(
                      "**第 3 代（记忆集中到子目录）**：`ledger_init` 时传 `memoryRoot`（例如 `\"<项目名>-ledger-memory\"`）" +
                        "可以给**新项目**直接建成；**已有内容的项目**必须先 `ledger_migrate({op:\"v3\"})` " +
                        "（事务化搬迁 + 校验 + 旧文件进 `_retired`），**迁完再登记** —— " +
                        "直接给老项目补 `memoryRoot` 会让项目根目录里已有的记忆**从视野里消失**（文件仍在，但读取位置已改变）。"
                    );
                  }
                  if (miss.some((r) => r.since === 2 && r.keys.includes("decisionsDir"))) {
                    parts.push(
                      "**第 2 代（卡片化）**：`ledger_init` 时用 `decisionsDir` / `lessonsDir` / `goalsDir` 传入" +
                        "（只对**新项目**成立）。已有单文件内容的老项目先 `ledger_migrate` 按卡切分，再登记目录键 —— " +
                        "直接登记空目录同样会让旧内容从视野里消失。"
                    );
                  }
                  if (miss.some((r) => r.since === 2 && r.keys.includes("logDir"))) {
                    parts.push("**日志分片**：传 `logDir` 即可（新建空目录 + 登记键，**不搬任何已有内容**）。");
                  }
                  return parts.length === 0 ? "没有缺口。" : parts.join(" ");
                })(),
              }),
        },
        manifestPath: path.join(root, manifestName),

        ...(mirrorInit === undefined || mirrorInit.skipped === true
          ? {}
          : {
              manifestMirror: {
                path: mirrorInit.path,
                created: mirrorInit.created === true,
                changed: mirrorInit.changed === true,
                ...(mirrorInit.failed === undefined ? {} : { failed: mirrorInit.failed }),
              },
            }),
        gitInit: gitInitDone,

        ...(ignoreResult === undefined ? {} : { gitignore: ignoreResult }),
        wroteInitial: written,

        wroteSkeletons: skel,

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
        notes,
      };
    },
  };
}
