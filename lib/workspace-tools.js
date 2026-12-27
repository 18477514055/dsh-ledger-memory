import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { AUDIT_KINDS, AUDIT_KIND_ARCHIVE, AUDIT_KIND_GOALS, AUDIT_KIND_JOURNAL, AUDIT_KIND_LESSONS, AUDIT_KIND_PRINCIPLE, AUDIT_KIND_WRITE, CHECKPOINT_TOOL, CONFORMANCE, DEFAULT_IGNORE_LINES, DEFAULT_READ_LEVELS, LOG_DEFAULT_LIMIT, LOG_LEVEL_NAMES, LOG_MAX_LIMIT, MANIFEST_REL, MAX_ARCHIVE_LIST, MAX_READ_CHARS, NOTE_KINDS, OK_SCHEMA, PRECEDENCE_PROJECT, PRESERVE_HEADING, PRINCIPLE_GRANT_TOOL, PROTOCOL_REQUIREMENTS, PROTOCOL_VERSION, satisfiedProtocolVersion, ROOT_PARAM, name } from "./defs.js";
import { archiveSegmentOf, bodyLineCount, bumpRevision, changeRegisterLine, changeRegisterMaxOf, currentSettings, fnv1a, lockStorePath, lockedRootOf, lostEntries, lostLines, manifestRevision, numOf, precedenceIsProject, precedenceValue, recordBlockHistory, sessionTag, setProjectLock, skeletonOf, splitChangeRegister, tagOfId, weightBlocks, withChangeRegister } from "./part1.js";
import { archiveStamp, conformanceOf, consumePrincipleGrant, countLines, defaultLogLevels, ensureDir, fail, findWorkspaceRoot, git, gitAdd, goalStampMs, handoffFileName, ignoreStateOf, inspect, isAbsoluteAnywhere, isUnder, isUnderReal, logDirOf, logFileRel, lossless, memoryBaseOf, memoryRootIgnoreLines, mergeGitignore, noteFileName, parseGoalCards, parseLevels, parseLogLine, principleGrantOf, projectRootOf, readManifest, readTextSafe, refuseIfMemoryRootUnsafe, renderNote, shouldAutoStage, stageOutcomeOf, stamp, stampSec, toGitRel, writeFileAtomic, writePrinciples } from "./part2.js";
import { noteLedgerTouched, renderResult, rootFromExec } from "./part3.js";
import { migrateToV3, writeSecurityMd } from "./part7.js";
import { syncManifestMirror, writeManifestSynced } from "./manifest-mirror.js";
import {
  cardDirLabel,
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

export function defineNoteTool() {
  return {
    name: "ledger_note",
    description:
      "Write a PROBLEM/INVESTIGATION note — for work that is NOT a project. Use this instead of " +
      "ledger_init when the session is about solving a problem, investigating something, or " +
      "diagnosing a fault: such work has an endpoint, so it has no \"current goal / next step / " +
      "archive\" to maintain. " +

      "The note goes to the workspace's EXISTING notes channel if one is found (a registered " +
      "`notesDir`, or an existing directory by a known name); if none exists it creates `问题记录/` " +
      "at the workspace root. Files are named `YYYY-MM-DD-title.md`, and an existing file is " +
      "NEVER overwritten. If the work DOES have accumulating state that you will need to pick up " +
      "later, use ledger_init instead — that is the whole distinction.",
    parameters: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Short topic; the file becomes `YYYY-MM-DD-<title>.md`. Required.",
        },
        kind: {
          type: "string",
          enum: NOTE_KINDS,
          description: "What kind of note this is. Default 问题.",
        },
        problem: { type: "string", description: "The symptom / what needed solving." },
        cause: {
          type: "string",
          description:
            "Root cause. ★ Filling this in is the point of the tool: without it the note is a " +
            "diary and the same problem has to be re-diagnosed next time.",
        },
        conclusion: { type: "string", description: "The outcome / answer." },
        actions: { type: "string", description: "What was actually done (commands, changes)." },
        files: { type: "string", description: "Files involved, free text." },
        related: { type: "string", description: "Other notes, ledgers or links." },
        root: ROOT_PARAM,
      },
      required: ["title"],
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const root = rootFromExec(exec, args);
      const info = inspect(root);

      if (info.isGitRepo) {
        return {
          ok: false,
          reason:
            `\`${root}\` 是一个 Git 项目，不是工作区。项目里的进展请用 \`ledger_write\` 写进台账；` +
            "`ledger_note` 只用于**不是项目**的一次性问题/调研。",
          hint: "ledger_write",
        };
      }
      const unsafeNote = refuseIfMemoryRootUnsafe(info, ["notesDir"]);
      if (unsafeNote !== undefined) return unsafeNote;
      if (info.notesAbs === undefined || info.notesRel === undefined) {
        return { ok: false, reason: "解析不出问题记录目录（容器判定异常）。" };
      }
      const wsBase = findWorkspaceRoot(root) ?? root;
      if (!isUnderReal(wsBase, info.notesAbs).ok) {
        return { ok: false, reason: `问题记录目录路径越界（含符号链接或指向工作区外）：${info.notesRel}`, unsafePath: true };
      }

      const title = typeof args?.title === "string" ? args.title.trim() : "";
      if (title === "") return { ok: false, reason: "title 不能为空 —— 文件名要用它。" };

      const now = new Date();
      const fileName = noteFileName(now, title);
      const abs = path.join(info.notesAbs, fileName);

      if (!isUnderReal(info.notesAbs, abs).ok) return { ok: false, reason: "ledger_note: 目标逃出了记录目录", path: abs, unsafePath: true };

      let noteExists = fs.existsSync(abs);
      if (!noteExists) {
        try { noteExists = fs.lstatSync(abs) !== undefined; } catch { noteExists = false; }
      }
      if (noteExists) {

        return {
          ok: false,
          reason:
            `今天已经有一份同名记录：\`${toGitRel(root, abs)}\`。记录是证据，**不会被覆盖**。` +
            "请换一个更具体的 title（例如加上子主题），或直接去读那一份。",
          path: abs,
          existing: true,
        };
      }

      const kind = NOTE_KINDS.includes(args?.kind) ? args.kind : "问题";
      const body = renderNote({ title, kind, ...args }, stampSec(now));
      try {
        ensureDir(info.notesAbs);

        fs.writeFileSync(abs, body, { encoding: "utf8", flag: "wx" });
      } catch (e) {
        return { ok: false, reason: `写入问题记录失败：${String((e && e.message) || e)}`, path: abs };
      }

      return {
        ok: true,
        kind,
        path: abs,
        relative: toGitRel(root, abs),
        notesDir: info.notesRel,
        bytes: Buffer.byteLength(body, "utf8"),

        note:
          "这是一份**问题记录**，没有活跃台账、没有归档、不需要后续维护。" +
          "若这件事其实是长期项目，请改用 ledger_init。",
      };
    },
  };
}

export function defineHandoffTool() {
  return {
    name: "ledger_handoff",
    description:
      "Write a HANDOFF document so a NEW conversation can pick this work up. Use it at the end of " +
      "a session (or when changing direction) — the document goes to the project's agreed handoff " +
      "directory, and its path is what a later session is told to read first. Include: what was " +
      "done, current state, what is next, and the exact file paths that matter. An existing file " +
      "is NEVER overwritten.",
    parameters: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Short topic; the file becomes `YYYY-MM-DD-HHmm-<title>.md`. Required.",
        },
        did: { type: "string", description: "What was actually done this session." },
        state: {
          type: "string",
          description:
            "Current state — what works, what does not, what is half-done. ★ This is the field " +
            "that saves the next session the most time.",
        },
        next: { type: "string", description: "What the next step is, concretely." },
        files: {
          type: "string",
          description:
            "The exact paths that matter (changed or must be read). ★ Paths, not descriptions — " +
            "the next session will open them.",
        },
        blocked: { type: "string", description: "Anything blocking, or that must be decided by the human." },
        root: ROOT_PARAM,
      },
      required: ["title"],
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const root = rootFromExec(exec, args);
      const info = inspect(root);

      const unsafeMem = refuseIfMemoryRootUnsafe(info, ["handoffDir"]);
      if (unsafeMem !== undefined) return unsafeMem;
      if (info.handoffAbs === undefined || info.handoffRel === undefined) {
        return {
          ok: false,
          reason:
            "解析不出交接单目录。交接单是**项目**级的东西 —— " +
            "若当前目录是容器工作区，请用 `root` 点名某个具体项目。",
        };
      }
      const title = typeof args?.title === "string" ? args.title.trim() : "";
      if (title === "") return { ok: false, reason: "title 不能为空 —— 文件名要用它。" };

      const now = new Date();
      const memBase = memoryBaseOf(info, root);
      if (!isUnderReal(memBase, info.handoffAbs).ok) {
        return { ok: false, reason: `交接单目录路径越界（含符号链接或指向记忆根外）：${info.handoffRel}`, unsafePath: true };
      }
      const baseFileName = handoffFileName(now, title);
      const stem = baseFileName.replace(/\.md$/i, "");
      let fileName = baseFileName;
      let abs = path.join(info.handoffAbs, fileName);
      if (!isUnderReal(info.handoffAbs, abs).ok || !isUnderReal(memBase, abs).ok) {
        return { ok: false, reason: "ledger_handoff: 目标逃出了交接单目录", path: abs, unsafePath: true };
      }

      const at = stampSec(now);
      const sid = String(exec?.agent?.session?.header?.id ?? "");
      const sec = (label, v) =>
        typeof v === "string" && v.trim() !== "" ? `\n## ${label}\n\n${v.trim()}\n` : "";
      const body =
        `# 交接单 · ${title}\n\n` +
        `> 写于 ${at}${sid === "" ? "" : ` · 会话 \`${tagOfId(sid)}\``}\n` +
        "> **给下一个会话看的**。接手时先读这一份，再去读台账与决策记录。\n" +
        sec("这次做了什么", args?.did) +
        sec("当前状态（什么能跑、什么不能、什么是半截的）", args?.state) +
        sec("下一步", args?.next) +
        sec("关键文件路径", args?.files) +
        sec("卡点 / 需要人拍板", args?.blocked) +
        "\n---\n\n" +
        "## 去哪重读（真源，比本文件可靠）\n\n" +
        (info.activeRel === undefined
          ? ""
          : `- 活跃台账：\`${path.join(memBase, info.activeRel)}\`\n`) +
        (kindLocationOf(info, "decisions").rel === undefined
          ? ""
          : `- 关键决策：\`${path.join(memBase, kindLocationOf(info, "decisions").rel)}\`\n`) +
        (info.logRel === undefined
          ? ""
          : `- 活动日志：\`${path.join(memBase, info.logRel)}\`（用 \`ledger_log\` 按需查）\n`) +
        (info.archiveRel === undefined
          ? ""
          : `- 归档：\`${path.join(memBase, info.archiveRel)}\`\n`);
      try {
        ensureDir(info.handoffAbs);
        if (!isUnderReal(memBase, info.handoffAbs).ok) {
          return { ok: false, reason: `交接单目录路径越界：${info.handoffRel}`, path: abs };
        }
        let written = false;
        for (let i = 1; i <= 99; i += 1) {
          fileName = i === 1 ? baseFileName : `${stem}-${i}.md`;
          abs = path.join(info.handoffAbs, fileName);
          if (!isUnderReal(info.handoffAbs, abs).ok || !isUnderReal(memBase, abs).ok) {
            return { ok: false, reason: "ledger_handoff: 目标逃出了交接单目录", path: abs, unsafePath: true };
          }
          try {
            fs.writeFileSync(abs, body, { encoding: "utf8", flag: "wx" });
            written = true;
            break;
          } catch (e2) {
            if (e2?.code !== "EEXIST" || i === 99) throw e2;
          }
        }
        if (!written) throw new Error("同一分钟内同名交接单已达 99 份上限");
      } catch (e) {
        return { ok: false, reason: `写入交接单失败：${String((e && e.message) || e)}`, path: abs };
      }
      return {
        ok: true,
        path: abs,
        relative: toGitRel(root, abs),
        handoffDir: info.handoffRel,
        bytes: Buffer.byteLength(body, "utf8"),
        previous: info.handoffLatestRel ?? null,
        note:
          "已写入约定位置。**下一次会话开在这个项目时，插件会自动在注入里告诉它" +
          "「先读这一份」** —— 你不需要再做别的。",
      };
    },
  };
}

export function defineLockTool() {
  return {
    name: "ledger_lock",
    description:
      "Pin THIS conversation to one project directory, so every later tool call resolves against " +
      "it instead of the session's cwd. Use it when the conversation was started in a container " +
      "workspace (a folder holding several sub-projects) and the user wants the ledger work to land " +
      "on one specific sub-project. The lock PERSISTS across restarts (stored in DSH's own " +
      "plugin-data, never inside the user's workspace or the target directory), so it survives " +
      "closing and reopening; it is remembered per conversation, and each conversation keeps its " +
      "own. Pass no `root` (or `release: true`) to release it. Precedence: if the cwd itself " +
      "already has a ledger, that wins and the lock only takes over directories that have none.",
    parameters: {
      type: "object",
      properties: {
        root: ROOT_PARAM,
        release: {
          type: "boolean",
          description: "Set true to release the lock instead of setting one. Same as omitting `root`.",
        },
      },
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const agent = exec?.agent;
      const release = args?.release === true || (typeof args?.root !== "string" || args.root.trim() === "");
      const cur = lockedRootOf(agent);

      if (release) {
        const r = setProjectLock(agent, undefined);
        return {
          ok: true,
          locked: false,
          wasLocked: cur ?? null,
          wasLockedRoot: r.wasLockedRoot ?? null,
          note:
            cur === undefined
              ? "本来就没有锁 —— 什么都没变（工具调用一律按会话工作目录解析）。"
              : `已解锁（原锁定：\`${cur}\`）。此后按会话工作目录解析。`,

          persisted: false,
          storePath: lockStorePath(),
        };
      }

      const raw = String(args.root).trim();
      const base = projectRootOf(agent);

      const rawCwd = agent?.session?.header?.cwd;
      const cwdBase = typeof rawCwd === "string" && rawCwd.trim() !== "" ? path.resolve(rawCwd) : undefined;
      const anchorBase = base ?? cwdBase ?? process.cwd();
      const candBase = path.resolve(anchorBase, raw);
      const candCwd =
        !fs.existsSync(candBase) && cwdBase !== undefined ? path.resolve(cwdBase, raw) : undefined;
      const abs = candCwd !== undefined && fs.existsSync(candCwd) ? candCwd : candBase;
      {
        const inside = (rootAbs) => {
          if (typeof rootAbs !== "string" || rootAbs === "") return false;
          return isUnderReal(findWorkspaceRoot(rootAbs) ?? rootAbs, abs).ok === true;
        };
        if (!inside(anchorBase) && !inside(cwdBase)) {
          const why = isUnderReal(findWorkspaceRoot(anchorBase) ?? anchorBase, abs).why;
          return { ok: false, reason: `拒绝锁定：目标目录 \`${abs}\` 越出了当前会话工作区边界（${why}）。` };
        }
      }
      const r = setProjectLock(agent, abs);
      if (r.ok !== true) {
        return { ok: false, reason: r.reason };
      }
      const info = inspect(abs);
      return {
        ok: true,
        locked: true,
        root: abs,

        hasLedger: info.activeRel !== undefined,
        active: info.activeRel ?? null,
        isGitRepo: info.isGitRepo,
        containerWorkspace:
          info.isGitRepo !== true && (info.containerMarker !== undefined || info.nestedRepo !== undefined)
            ? info.containerMarker ?? info.nestedRepo ?? "?"
            : null,
        note:
          info.activeRel !== undefined
            ? `已锁定到 \`${abs}\`（这个目录有台账：\`${info.activeRel}\`）。此后本会话的工具都落在这里。`
            : `已锁定到 \`${abs}\`（它还没有台账 —— 要让这个项目有台账，接着调 \`ledger_init\`）。` +
              "此后本会话的工具都落在这里。",

        persisted: r.persisted === true,
        persistReason: r.persistReason ?? null,

        storePath: r.storePath ?? lockStorePath(),
        scope: "本场对话（已记住；重启/关掉再开都还在）",
        hint:
          "★ 锁定记在 **DSH 自己的 `plugin-data`** 里（**不在你的工作区里**：不建注册表、" +
          "不在目标目录留标记、目标目录一个字节都不多）。每场对话各记各的，互不影响。" +
          "要取消就再调一次（不传 root）或 `/ledger lock off`。",
      };
    },
  };
}
