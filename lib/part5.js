import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { DEFAULT_PRINCIPLES_NAME, DELTA_YIELD_MAX_AGE_MS, HIGH_FIDELITY_COMPACT_RATIO, INJECT_KIND, LEDGER_PICK_TIMEOUT_MS, LEDGER_SUBCOMMANDS, LOG_DEFAULT_LIMIT, LOG_L1_FIELD_CHARS, LOG_L1_LINE_CHARS, LOG_LEVEL_NAMES, LOG_MAX_LIMIT, MANIFEST_REL, MANUAL_COMPACT_SOURCES, MAX_READ_CHARS, MIN_COMPRESS_POINTS, MODES, MODE_STEADY, MODE_SURGICAL, NUDGE_MIN_RATIO, OK_SCHEMA, PRINCIPLE_APPROVE_TIMEOUT_MS, RECALL_MAX_CHARS, ROOT_PARAM, TRIAGE_KEEP_MAX, TRIAGE_KEEP_TOTAL_MAX, isSilentChoice, withSilentOption, name } from "./defs.js";
import { anchorOf, capsulePathFor, compGateDecision, compactionServiceFor, currentSettings, estimateCompressibleTokens, hydrateCapsuleMemory, lockedRootOf, modeManifestSuspect, modeOf, numOf, persistCapsule, persistCapsuleMemory, persistStash, readSessionIndex, readSessionPicked, readSessionRange, recordShadowedIndex, selectIncrementalRange, selectLastTurnRange, sessionTag, setAnchor, setProjectLock, triageRequired, writeManifestMode } from "./part1.js";
import { applyPrincipleProposal, consumePrincipleProposal, countLines, describeProposal, ensureDir, fail, findPendingProposal, findWorkspaceRoot, gitAdd, inspect, isUnder, logDirOf, logFileRel, memoryBaseOf, pendingProposals, projectRootOf, readTextSafe, refuseIfMemoryRootUnsafe, renderCapsule, shouldAutoStage, stageOutcomeOf, stampSec, writePrinciples, isUnderReal} from "./part2.js";
import { flushBeforeCompact, fullCompactDecision, measurePressure, noteFlushed, recentLedgerChanges, renderInjectionBody, renderResult, rootFromExec, triageOwed } from "./part3.js";
import { logFileList, logRead } from "./part4.js";
import { applyFingerprint3, readFingerprint3 } from "./fingerprint.js";
import { updateV5SessionHotState } from "./v5-state.js";
import { availableChars, readRecoveryPage } from "./continuity-pages.js";
export function defineTriageTool(state) {
  return {
    name: "ledger_triage",
    description:
      "Split the work done so far into three buckets before a compaction runs. Use it in the " +
      "'surgical' (反复追究) mode, or whenever you are about to lose detail you may need later. " +
      "`keep` = must be known next turn; it is re-injected VERBATIM after the compaction. " +
      "`stash` = may be needed later but should not occupy context; written into the project's " +
      "_stash/ directory for selective retrieval. `drop` = superseded. Being honest here is the whole " +
      "point: if you put everything in `keep`, nothing is compressed.",
    parameters: {
      type: "object",
      properties: {
        keep: {
          type: "array",
          description:
            "Things that MUST be known next turn — current task state, unverified assumptions, " +
            "constraints the user set. Re-injected verbatim after compaction. Keep it SHORT. " +
            `At most ${numOf("triageKeepMax", TRIAGE_KEEP_MAX)} items; extras are truncated (in your order) and reported.`,
          items: {
            type: "object",
            properties: {
              what: { type: "string", description: "The thing itself, one line." },
            },
            required: ["what"],
            additionalProperties: false,
          },
        },
        stash: {
          type: "array",
          description:
            "Worth keeping but NOT worth context — decisions and their reasons, dead ends you " +
            "already ruled out, key file locations. Written to the project's _stash/ for later grep.",
          items: {
            type: "object",
            properties: {
              what: { type: "string", description: "What it is, one line." },
              why: { type: "string", description: "Why it may be worth finding again." },
              where: {
                type: "string",
                description: "Where to look — an exact path or command. ★ Paths, not descriptions.",
              },
            },
            required: ["what"],
            additionalProperties: false,
          },
        },
        drop: {
          type: "array",
          description:
            "Superseded or finished-and-irrelevant. Listed so the split is auditable; nothing is written.",
          items: {
            type: "object",
            properties: { what: { type: "string" } },
            required: ["what"],
            additionalProperties: false,
          },
        },

        weights: {
          type: "array",
          description:
            "Optional. Per-block yes/no scoring for the ledger's memory blocks — used to decide " +
            "which blocks get injected in full (the rest only appear in the table of contents). " +
            "Answer ONLY true/false; the score is computed by this plugin (same answers ⇒ same " +
            "score, on any model). Omit entirely if you are not scoring — it degrades gracefully.",
          items: {
            type: "object",
            properties: {
              hash: {
                type: "string",
                description:
                  "The block's content-hash prefix, exactly as shown in the ledger table of contents " +
                  "(`#xxxxxxxx`). ★ Use the hash, not the title — titles change, content hashes do not.",
              },
              q1: {
                type: "boolean",
                description:
                  "Does this block contain a constraint that, if NOT followed, causes an ERROR? " +
                  "★ Judge the consequence, not the wording — 「必须/绝不/★」 are this project's house " +
                  "style and appear everywhere; only answer true when disobeying actually breaks things.",
              },
              q2: { type: "boolean", description: "Does it describe what is being done NOW / next?" },
              q3: {
                type: "boolean",
                description: "Is it impossible to derive from elsewhere (other blocks, source, common sense)?",
              },
              q4: { type: "boolean", description: "Would it still hold and still matter in a brand-new session?" },
            },
            required: ["hash"],
            additionalProperties: false,
          },
        },
        answerDelivered: {
          type: 'boolean',
          description: 'Only on an explicit end-of-turn repair wake, after the complete answer was already sent. Run this final repair alone. Never set for progress, pre-answer maintenance, new requests or mid-turn compaction.',
        },
        root: ROOT_PARAM,
      },
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const root = rootFromExec(exec, args);
      const info = inspect(root);
      const unsafeMem = refuseIfMemoryRootUnsafe(info);
      if (unsafeMem !== undefined) return unsafeMem;
      if (info.activeRel === undefined) {
        return {
          ok: false,
          reason:
            "这个项目还没有台账 ⇒ 按约定不往项目里写文件。先 `/ledger init`，" +
            "或者用 `root` 点名一个已经有台账的项目。",
        };
      }
      const arr = (v) => (Array.isArray(v) ? v.filter((x) => x !== null && typeof x === "object") : []);
      const keepAll = arr(args?.keep);
      const stash = arr(args?.stash);
      const drop = arr(args?.drop);

      const keepMax = numOf("triageKeepMax", TRIAGE_KEEP_MAX);
      const keep = keepAll.slice(0, keepMax).map((x) => ({
        what: String(x?.what ?? "").trim(),
      })).filter((x) => x.what !== "");
      const overflow = Math.max(0, keepAll.length - keepMax);

      if (keep.length === 0 && stash.length === 0 && drop.length === 0) {
        return { ok: false, reason: "三个桶都是空的 —— 没有内容可分。" };
      }

      const sid = String(exec?.agent?.session?.header?.id ?? "");
      const at = stampSec(new Date());

      const key0 = String(sid);
      if (keep.length > 0 && sid !== "") {
        const prev = state.triageKeep.get(key0);
        const merged = Array.isArray(prev?.items) ? [...prev.items] : [];
        const seen = new Set(merged.map((x) => String(x?.what ?? "").trim()));
        let added = 0;
        for (const k of keep) {
          const w = String(k?.what ?? "").trim();
          if (w === "" || seen.has(w)) continue;
          seen.add(w);
          merged.push({ what: w, at });
          added += 1;
        }

        const totalMax = numOf("triageKeepTotalMax", TRIAGE_KEEP_TOTAL_MAX);
        const droppedOld = Math.max(0, merged.length - totalMax);
        const kept = droppedOld > 0 ? merged.slice(droppedOld) : merged;
        state.triageKeep.set(key0, { at, items: kept, added, droppedOld, sessions: (prev?.sessions ?? 0) + 1 });
      }

      const weightRows = Array.isArray(args?.weights) ? args.weights : [];
      let weightAccepted = 0;
      if (weightRows.length > 0 && sid !== "") {
        const bucket = new Map();
        for (const raw of weightRows) {
          if (raw === null || typeof raw !== "object") continue;
          const hash = String(raw.hash ?? "").trim().toLowerCase().replace(/^#/, "");
          if (hash === "") continue;
          const row = {};
          for (const k of ["q1", "q2", "q3", "q4"]) {
            if (raw[k] === true) row[k] = true;
            else if (raw[k] === false) row[k] = false;

          }
          if (Object.keys(row).length === 0) continue;
          bucket.set(hash, row);
          weightAccepted += 1;
        }
        if (bucket.size > 0) state.blockWeights.set(String(sid), { at: Date.now(), root, byHash: bucket });
      }

      let stashResult = { ok: false, count: 0 };
      if (stash.length > 0) {
        stashResult = persistStash(root, info, sid, stash, {
          source: "manual",
          kept: keep.length,
          dropped: drop.length,
        });
        if (stashResult.ok !== true) {
          return {
            ok: false,
            reason: `分流只存单写入失败（未清理分流义务，数据未丢失）：${stashResult.reason || "未知原因"}`,
            stashFailed: true,
            kept: keep.length,
            stashed: 0,
            dropped: drop.length,
          };
        }
      }

      if (sid !== "") {
        const key = String(sid);
        state.triageAt.set(key, Date.now());
        state.triageOwedAt?.delete?.(key);
        state.triageBlocked?.delete?.(key);
      }

      return {
        ok: true,
        kept: keep.length,
        stashed: stashResult.ok === true ? stashResult.count : 0,
        dropped: drop.length,
        stashPath: stashResult.rel ?? null,
        overflow,
        mode: modeOf(info),

        weightsScored: weightAccepted,
        note:
          `分流完成：留 ${keep.length} 条（压缩后逐字重注） · ` +
          `落 ${stashResult.ok === true ? stashResult.count : 0} 条` +
          (stashResult.ok === true ? `到 \`${stashResult.rel}\`` : "") +
          ` · 丢 ${drop.length} 条。` +
          (weightAccepted > 0
            ? `\n★ 已收下 **${weightAccepted} 块**的是/否判分 ⇒ 它们参与"该注入哪几块"的排序`
            : "\n★ 本次**未判分**（`weights` 没传）⇒ 该维度跳过，排序退化成只看星与结构。不影响准确性。") +
          (overflow > 0
            ? `\n★ keep 超上限 ${keepMax}，**已截掉 ${overflow} 条**（按你给的顺序保留前 ${keepMax} 条）。`
            : "") +
          "\n★ 提醒：**留得太多等于没压。** keep 只放「下一轮不知道就会做错」的东西。",
      };
    },
  };
}

export function defineRecallTool(state, ctx) {
  return {
    name: "ledger_recall",
    description:
      "Read back the VERBATIM original text of a span that compaction replaced with a summary " +
      "(visible messages and tool calls offered by the current session). Use the seq ranges printed in the " +
      "'被压掉的历史' index after a compaction — do not guess from the summary. Read-only. " +
      "\n\n★ TWO-STAGE USE (cheaper, and you stop guessing what is inside a range):\n" +
      "  1) mode:'index' — returns one compact row per event (seq, type, chars, 60-char gist). " +
      "     This is the 'look before you fetch' step; it costs ~50-100 tokens per event.\n" +
      "  2) mode:'events' + seqs:[...] — returns the full text of ONLY those seqs (~500-1000 " +
      "tokens per event). Pick the few rows that actually matter from the index.\n" +
      "  Omitting mode keeps the original behaviour (whole from..to range in one go).\n" +
      "\nWhen truncated, pass the returned `next` object unchanged. Text ranges are zero-based " +
      "UTF-16 [start,end), totalChars per event. recoveryId reads a temporary injection snapshot instead.",
    parameters: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["index", "events"],
          description:
            "'index' = one compact row per event (seq/type/chars/gist) — look before fetching. " +
            "'events' = full text of ONLY the seqs you name in `seqs`. Omit both from and to " +
            "requirements change accordingly (see their descriptions).",
        },
        seqs: {
          type: "array",
          items: { type: "number" },
          description:
            "With mode:'events', the exact seqs to fetch (take them from a mode:'index' result). " +
            "Unknown/empty seqs are reported back in `skipped`, never silently dropped.",
        },
        from: { type: "number", description: "Start seq (inclusive), as printed in the index. Required unless mode:'events' with seqs." },
        to: { type: "number", description: "End seq (inclusive). Keep spans modest; page if needed. Required unless mode:'events' with seqs." },
        gistChars: {
          type: "number",
          description: "With mode:'index', how many characters of each event to show as its gist (default 60, max 200).",
        },
        maxRows: {
          type: "number",
          description: "With mode:'index', cap on how many rows to list (default 400). Rows beyond it are counted in `omitted`.",
        },
        reasoning: {
          type: "boolean",
          description:
            "Ignored legacy option. All reads are visible-only; use spans of at most 20000 sequence numbers.",
        },
        offset: { type: "integer", minimum: 0, description: "UTF-16 offset within the first requested seq or recovery snapshot; copy from next." },
        recoveryId: { type: "string", description: "Read the exact temporary injection snapshot named in a recovery gap; same session and project only." },
        maxChars: {
          type: "integer", minimum: 1,
          description: `Optional page cap (normally ${numOf("recallMaxChars", RECALL_MAX_CHARS)}). One named visible event can use the measured available window.`,
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const session = exec?.agent?.session;

      const recallCap = numOf("recallMaxChars", RECALL_MAX_CHARS);
      const mode = typeof args?.mode === "string" ? args.mode : "";
      const hasSeqs = Array.isArray(args?.seqs) && args.seqs.length > 0;
      const hasRange = Number.isFinite(Number(args?.from)) && Number.isFinite(Number(args?.to));
      const recovery = args?.recoveryId !== undefined;
      if (recovery && (mode || hasSeqs || args?.from !== undefined || args?.to !== undefined)) {
        return { ok: false, reason: "recoveryId 与事件参数不能并用" };
      }
      if (args?.offset !== undefined && (mode === "index" || !Number.isSafeInteger(args.offset) || args.offset < 0)) {
        return { ok: false, reason: "offset 仅用于正文，需非负整数" };
      }
      if (args?.maxChars !== undefined && (!Number.isSafeInteger(args.maxChars) || args.maxChars < 1)) {
        return { ok: false, reason: "maxChars 应为正整数" };
      }

      if (mode === "index") {
        if (!hasRange) {
          return { ok: false, reason: "mode:'index' 需要 from 与 to（先给区间，才谈得上索引它）" };
        }
        const idx = readSessionIndex(session, args.from, args.to, {
          gistChars: args?.gistChars,
          maxRows: args?.maxRows,
        });
        if (idx.ok !== true) return { ok: false, reason: idx.reason };
        return {
          ok: true,
          mode: "index",
          from: idx.from,
          to: idx.to,
          events: idx.events,
          totalChars: idx.totalChars,
          gistChars: idx.gistChars,
          reasoning: idx.reasoning,

          ...(idx.omitted > 0
            ? {
                omitted: idx.omitted,
                hint: `还有 ${idx.omitted} 条没列出来（maxRows=${idx.maxRows ?? "?"}）。要全看就把区间切小一点，或调大 maxRows。`,
              }
            : {}),
          hint2:
            "下一步：挑出真正相关的几条，用 mode:'events' + seqs:[...] 取它们的正文。**不要**整个区间一次取。",
          rows: idx.rows,
        };
      }

      const picked = mode === "events";
      const single = picked ? hasSeqs && new Set(args.seqs.map(Number)).size === 1 : hasRange && Number(args.from) === Number(args.to);
      const free = availableChars(exec?.agent, measurePressure(ctx, exec?.agent));
      const ceiling = single && free !== undefined ? free : recallCap;
      const maxChars = Math.min(free ?? ceiling, ceiling, args?.maxChars ?? ceiling);
      if (recovery) {
        const page = readRecoveryPage(exec?.agent, args, maxChars);
        if (page.next && args.maxChars !== undefined) page.next.maxChars = args.maxChars;
        return page;
      }
      if (picked ? !hasSeqs : !hasRange) {
        return {
          ok: false,
          reason:
            "需要 from 与 to（整段取）；或者 mode:'index'（先看有什么）· mode:'events' + seqs（按名单取正文）。",
        };
      }
      const opts = { maxChars, offset: args.offset };
      const r = picked ? readSessionPicked(session, args.seqs, opts) : readSessionRange(session, args.from, args.to, opts);
      if (r.ok !== true) return { ok: false, reason: r.reason };
      const next = r.truncated ? {
        ...(picked ? { mode, seqs: r.notFetched } : { from: r.nextFrom, to: r.to }),
        offset: r.nextOffset, reasoning: false,
        ...(args.maxChars !== undefined ? { maxChars: args.maxChars } : {}),
      } : undefined;
      return {
        ...r,
        ...(picked ? { mode } : {}),
        source: "session.eventAt",
        returned: r.events.length,
        ...(next ? { next, hint: "尚有可见正文；请将 next 原样传给 ledger_recall。范围为 UTF-16 [start,end)，不要自行把 seq 加一。" } : {}),
        events: r.events.map(({ seq, type, text, start, end, totalChars }) => ({ seq, type, text, start, end, totalChars })),
      };
    },
  };
}

export function defineLogTool() {
  return {
    name: "ledger_log",
    description:
      "Read back the project's activity log. Only relevant excerpts are surfaced — call this " +
      "only when you actually need history. Buckets are weekly (YYYY-MM/weekN) and share the " +
      "archive's period key, so one query spans the archived ledger entries and the log of the " +
      "same week. Levels: L0 milestones, L1 turn summaries (written by you), L2 file flow, " +
      "L3 tool flow. views: \"timeline\" (default, chronological), \"files\" (deduped per path), " +
      "\"failures\" (only failed tool calls), \"raw\". Read-only.",
    parameters: {
      type: "object",
      properties: {
        root: ROOT_PARAM,
        levels: {
          type: "array",
          items: { type: "string", enum: LOG_LEVEL_NAMES },
          description: "Restrict to these levels. Default: all four.",
        },
        since: {
          type: "string",
          description:
            "Only entries at or after this local time. \"YYYY-MM-DD\" or \"YYYY-MM-DD HH:MM[:SS]\". " +
            "Pass the previous call's nextCursor to page forward.",
        },
        until: {
          type: "string",
          description: "Only entries at or before this local time. Same formats as since.",
        },
        grep: { type: "string", description: "Case-insensitive substring filter on the raw line." },
        view: {
          type: "string",
          enum: ["timeline", "files", "failures", "users", "audit", "raw"],
          description:
            "How to shape the result. Default timeline. 'users' returns only the archived USER " +
            "messages (L4) grouped by session tag — use it to answer 'what did the user say about " +
            "X'. L4 is excluded from the default level set, so ask for it explicitly.",
        },
        limit: {
          type: "number",
          description: `Max entries to return (1-${LOG_MAX_LIMIT}, default ${numOf("logDefaultLimit", LOG_DEFAULT_LIMIT)}).`,
        },
      },
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      return logRead(rootFromExec(exec, args), args);
    },
  };
}

export function writeLog(root, args, sid) {
  const info = inspect(root);

  const unsafeMem = refuseIfMemoryRootUnsafe(info, ["logDir"]);
  if (unsafeMem !== undefined) return unsafeMem;
  if (logDirOf(info) === undefined) {
    return {
      ok: false,
      reason: "这个项目还没有启用活动日志。请先 `ledger_init` 并传 `logDir`（例如 `_ledger-log`）。",
      ...(info.logGuess === undefined ? {} : { logDirFoundButNotEnabled: info.logGuess }),
      hint: "ledger_init",
    };
  }
  const title = typeof args?.title === "string" ? args.title.trim() : "";
  if (title === "") return { ok: false, reason: "title 不能为空 —— 一条摘要至少要有句话说明这轮干了什么。" };

  const now = new Date();
  const cut = (v) => {
    const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
    return s.length > LOG_L1_FIELD_CHARS ? s.slice(0, LOG_L1_FIELD_CHARS) + "…" : s;
  };
  const parts = [
    ["要什么", cut(args?.goal)],
    ["做了什么", cut(args?.did)],
    ["改了", cut(args?.files)],
    ["卡点", cut(args?.issues)],
    ["下一步", cut(args?.next)],
  ]
    .filter(([, v]) => v !== "")
    .map(([k, v]) => `${k}：${v}`);

  const source = typeof sid === "string" && sid !== "" ? ` ｜ [sid:${encodeURIComponent(sid)}]` : "";
  let line = `- ${stampSec(now)} (L1) ${cut(title)}`;
  if (parts.length > 0) line += ` ｜ ${parts.join(" ｜ ")}`;
  const room = LOG_L1_LINE_CHARS - source.length;
  if (line.length > room) line = line.slice(0, room - 1) + "…";
  line += source;

  const fileRel = logFileRel(info, "L1", now);

  const memBase = memoryBaseOf(info, root);
  const abs = path.resolve(memBase, fileRel);

  if (!isUnderReal(memBase, abs).ok) return { ok: false, level: "L1", reason: "ledger_log_write: 目标逃出了项目根", path: abs, unsafePath: true };

  let created = false;
  try {
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink() || (info.ledgerAccessOnly && (!st.isFile() || st.nlink !== 1))) {
        return { ok: false, level: "L1", reason: "ledger_log_write: 目标为符号链接、共享文件或特殊文件，未追加日志", path: abs, unsafePath: true };
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    created = !fs.existsSync(abs);
    ensureDir(path.dirname(abs));
    if (created) fs.appendFileSync(abs, `# L1 回合摘要 · ${info.logRel}\n`, "utf8");

    fs.appendFileSync(abs, line + "\n", "utf8");
  } catch (e) {
    return { ok: false, reason: `写入日志失败：${String((e && e.message) || e)}`, path: abs };
  }

  let staged;
  let staging;

  if (shouldAutoStage(info).allow) {
    const r = gitAdd(root, [fileRel]);
    staging = stageOutcomeOf(r, [fileRel]);
    staged = staging.staged;
  }

  return {
    ok: true,
    level: "L1",
    path: abs,
    relative: fileRel,
    created,
    chars: Buffer.byteLength(line, "utf8"),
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

export function defineLogWriteTool(state) {
  return {
    name: "ledger_log_write",
    description:
      "Append one L1 turn summary to the project's activity log — the ONLY log level a machine " +
      "cannot fill in, because it carries intent (why, what was blocked, what is next) rather " +
      "than what merely happened. L0/L2/L3 are collected automatically and need no call. " +
      "Append-only: it never rewrites what is already in the log. When L1 is enabled, use it " +
      "after ledger_write and before ledger_triage, ahead of the final answer. Do not send a separate receipt.",
    parameters: {
      type: "object",
      properties: {
        root: ROOT_PARAM,
        title: {
          type: "string",
          description: "One short line naming what this turn was about. Required.",
        },
        goal: { type: "string", description: "What the user asked for." },
        did: { type: "string", description: "What was actually done." },
        files: { type: "string", description: "Key files added/changed (free text)." },
        issues: { type: "string", description: "What is blocked, uncertain, or half-done." },
        next: { type: "string", description: "What the next step is." },
        hotState: {
          type: "object",
          description:
            "V5 optional: update the current session's hot working-set slot in STATE.md alongside this L1 summary (zero extra turn cost).",
          properties: {
            cursor: { type: "string" },
            nextAction: { type: "string" },
            deadEnds: { type: "array", items: { type: "string" } },
            tempRules: { type: "array", items: { type: "string" } },
          },
          additionalProperties: false,
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const root = rootFromExec(exec, args);
      const sid = exec?.agent?.session?.header?.id;
      const r = writeLog(root, args, sid);

      if (r.ok === true) {
        noteFlushed(state, exec);
        if (args?.hotState && typeof args.hotState === "object") {
          try {
            const info = inspect(root);
            if (info.activeRel !== undefined) {
              updateV5SessionHotState(root, memoryBaseOf(info, root), info, sid, {
                did: args.did, issues: args.issues, files: args.files, nextAction: args.next, ...args.hotState,
              });
            }
          } catch {

          }
        }
      }
      return r;
    },
  };
}

export function commandText(summary, detail) {
  return detail === undefined ? summary : `${summary}\n\n${detail}`;
}

export function ledgerInputHint() {
  return `[回车=选择卡片 | ${LEDGER_SUBCOMMANDS.map((s) => s.sub).join(" | ")}]`;
}

export function ledgerCommandDescription() {
  return `项目台账：直接敲 /ledger 会弹可点的选择卡片（${LEDGER_SUBCOMMANDS.map((s) => s.sub).join(" / ")}）。`;
}

export function ledgerHelpText(note) {
  return (
    "**/ledger** —— 项目台账\n\n" +
    (note === undefined ? "" : `${note}\n\n`) +
    LEDGER_SUBCOMMANDS.map((s) => `- \`/ledger ${s.sub}\`　${s.description}`).join("\n") +
    "\n\n> 直接敲 `/ledger`（不带参数）会弹一张**可点的选择卡片**；" +
    "命令行本身只支持手打子命令，这是平台限制（命令的 input 只能是提示文字）。"
  );
}

export async function pickLedgerSub(ctx, invocation) {
  const uq = ctx.get("userQuestions");
  if (uq === undefined || typeof uq.ask !== "function") return undefined;
  const agent = invocation?.agent;
  try {
    const result = await uq.ask({
      questions: [
        {
          id: "ledger-subcommand",
          question: "要对这个项目做哪件事？",
          header: "项目台账",
          options: withSilentOption(LEDGER_SUBCOMMANDS.map((s) => ({ label: s.label, description: s.description }))),
        },
      ],
      ...(agent === undefined ? {} : { agent }),
      signal: AbortSignal.timeout(LEDGER_PICK_TIMEOUT_MS),
    });
    const first = Array.isArray(result?.answers) ? result.answers[0] : undefined;
    const selected = Array.isArray(first?.selected) ? first.selected[0] : undefined;

    if (isSilentChoice(selected)) return "";
    const hit = LEDGER_SUBCOMMANDS.find((s) => s.label === selected);
    if (hit !== undefined) return hit.sub;

    const custom = typeof first?.custom === "string" ? first.custom.trim().toLowerCase() : "";
    if (custom !== "") {
      const word = custom.split(/\s+/)[0];
      const byWord = LEDGER_SUBCOMMANDS.find((s) => s.sub === word);
      if (byWord !== undefined) return byWord.sub;
    }
    return undefined;
  } catch {

    return undefined;
  }
}

export async function runManualCompactNow(ctx, invocation, state, capsule, root) {
  const agent = invocation?.agent;
  const sid = agent?.session?.header?.id;
  if (typeof sid !== "string" || sid === "") {
    return { kind: "error", text: "拿不到本会话的 id，无法压缩。" };
  }
  const key = String(sid);

  const compaction = compactionServiceFor(ctx, agent);
  if (compaction === undefined) {
    return {
      kind: "error",
      text: "本机没有 `compaction` 服务，无法压缩。（台账功能不受影响。）",
    };
  }

  let capsuleChars = 0;
  try {
    const info = inspect(root);
    const snap = renderCapsule(info, capsule?.get?.(key));
    if (snap !== undefined) {
      state.capsuleSnapshot.set(key, snap);
      capsuleChars = snap.length;
    }
  } catch {

  }

  const r = await runHighFidelityCompact(ctx, state, agent, capsule, "command");

  if (r.ok === true && r.compressed === true) {
    return {
      kind: "success",
      text:
        "**已压缩**（立刻执行，未等回合结束）\n\n" +
        "- 触发：`/ledger compact`（手动）\n" +
        (capsuleChars === 0 ? "" : `- 逐字胶囊：**${capsuleChars} 字符**（下一次注入时随台账一起注回）\n`) +

        (r.capsuleRel !== undefined
          ? `- ★ 胶囊已**存盘**：\`${r.capsuleRel}\`（原件，可 diff；重启后仍在，压缩链再压也不动它）\n`
          : r.capsulePersistReason !== undefined
            ? `- ⚠ 胶囊**没存盘**：${r.capsulePersistReason}\n`
            : "") +
        (r.flushGate === undefined ? "" : `- 落盘闸门：${r.flushGate}\n`) +
        "\n★ 这是**我们的**压缩，不是内核的 `/compact`：它会先保住" +
        "**你说过的原话、报错原文、改过哪些文件、去哪重读**，压完再注回来。",
    };
  }

  const reason = String(r.reason ?? "未知原因");
  const codeBusy = r.errorCode === "busy";
  const textBusy = /busy|open turn|已有活跃|not idle|already has active work|idle agent|waking queued|compaction lock/i.test(
    reason
  );
  const busy = codeBusy || textBusy;

  if (busy) {
    state.hfCompactAfterTurn.set(key, { at: Date.now(), source: "command" });
    return {
      kind: "success",
      text:
        "**已排队：高保真压缩**\n\n" +
        "- 触发：`/ledger compact`（手动）\n" +
        "- ★ 现在**压不了**（`compaction` 要求 agent 空闲且没有打开的回合）：" +
        `${reason}\n` +
        "- 已退回队列：本回合结束后（agent 空闲时）自动执行，**你不需要再按一次**。",
    };
  }

  return {
    kind: "error",
    text:
      `压缩没有发生：${reason}` +
      (r.hint === undefined ? "" : `\n\n建议：\`${r.hint}\``) +

      (r.causeNote === undefined ? "" : `\n\n${r.causeNote}`),
  };
}

export async function runManualLightCompactNow(ctx, invocation, state, root) {
  const agent = invocation?.agent;
  const sid = agent?.session?.header?.id;
  if (typeof sid !== "string" || sid === "") {
    return { kind: "error", text: "拿不到本会话的 id，无法压缩。" };
  }
  const key = String(sid);

  const compaction = compactionServiceFor(ctx, agent);
  if (compaction === undefined || typeof compaction.compactRegion !== "function") {
    return {
      kind: "error",
      text:
        "本机没有可用的 `compaction` 服务（或它不支持 `compactRegion`），无法做轻量压缩。\n\n" +
        "（台账功能不受影响。全量压缩 `/ledger compact` 走的是另一个方法，可以另试。）",
    };
  }

  state.deltaForce.set(key, { at: Date.now(), source: "command", lastTurn: true });

  let steered = false;
  if (typeof agent.steer === "function") {
    try {
      agent.steer({
        id: randomUUID(),

        content: [
          {
            type: "text",
            text:
              "（插件指令，不是用户的话）用户刚敲了 `/ledger light`，要求立刻做一次**轻量压缩**。" +
              "插件会在本轮的 pre-step 里完成它，**你不需要做任何事**；" +
              "如果本轮结束时你看到压缩提示，照常继续手上的工作即可。",
          },
        ],
        source: { kind: INJECT_KIND, form: "instructions" },
        role: "user",
      });
      steered = true;
    } catch {
      steered = false;
    }
  }

  return {
    kind: "success",
    text:
      "**已请求：轻量（增量）压缩**\n\n" +
      "- 触发：`/ledger light`（手动）\n" +
      "- 做法：**只压最旧一段、保留最近一大块**（不碰新近细节）\n" +
      (steered
        ? "★ **立刻执行**：已把这一步推进 AI 的下一步，插件会在它的 `pre-step` 里压掉。\n"
        : "⚠ 没能唤醒 AI（它当前不便被唤醒）⇒ 这条请求会在它的下一步生效。\n") +
      "\n★ 与 `/ledger compact` 的区别：`compact` 是**全量**（压到很小、保留指针），" +
      "`light` 是**轻量**（只压最旧一段，水位小幅回落）。",
  };
}

export async function runLedgerSub(ctx, invocation, state, sub, capsule, argument) {
  const root = projectRootOf(invocation?.agent);
  if (root === undefined) {
    return { kind: "error", text: "找不到本会话的工作目录，无法定位项目。" };
  }

  if (sub === "compact") {
    return await runManualCompactNow(ctx, invocation, state, capsule, root);
  }

  if (sub === "light") {
    return await runManualLightCompactNow(ctx, invocation, state, root);
  }

  if (sub === "principles") {
    const rawArg = typeof argument === "string" ? argument.trim() : "";

    const head = rawArg.split(/\s+/)[0]?.toLowerCase() ?? "";
    const restArg = rawArg.split(/\s+/).slice(1).join(" ").trim();

    if (head === "pending" || head === "ls" || head === "list") {
      const list = pendingProposals(state, String(invocation?.agent?.session?.header?.id ?? ""));
      if (list.length === 0) {
        return {
          kind: "success",
          text:
            "**待批准的原则提议：0 条**\n\n" +
            "★ 若模型说它提议过，多半是**插件重启过** —— 提议是内存态，重启即清。" +
            "让模型重新提议一次即可（提议不写任何文件，重提没有代价）。",
        };
      }
      const infoP = inspect(root);
      return {
        kind: "success",
        text:
          `**待批准的原则提议：${list.length} 条**（\`${infoP.principlesRel ?? DEFAULT_PRINCIPLES_NAME}\`）\n\n` +
          list.map((p, i) => describeProposal(p, i)).join("\n") +
          "\n\n---\n★ 批准某一条：`/ledger principles approve <id或#序号>`" +
          "（不带参数则取**最近一条**）。\n" +
          "★ 批准后会**逐条展示**你要写进文件的那段原文 —— 落盘前你还按一次回车。\n" +
          "★ 反悔：`/ledger principles deny <id或#序号>`（只是丢掉提议，不写文件）。",
      };
    }

    if (head === "approve" || head === "deny") {
      const sid = String(invocation?.agent?.session?.header?.id ?? "");
      if (sid === "") {
        return { kind: "error", text: "拿不到本会话 id，无法批准提议。" };
      }
      const found = findPendingProposal(pendingProposals(state, sid), restArg);
      if (found.err !== undefined) return { kind: "error", text: found.err };
      const p = found.p;

      if (head === "deny") {
        consumePrincipleProposal(state, sid, p.id);
        return {
          kind: "success",
          text:
            `已**否决**并丢掉那条提议（\`${p.id}\`）。\n\n` +
            "★ **一个字节都没写** —— 否决与批准的区别就在这。\n" +
            "★ 若还想保留它（只是暂时不想批），下次请少打这一句。",
        };
      }

      const info = inspect(root);
      if (info.principlesRel === undefined) {

      }
      const opLabel = p.op === "add" ? "追加（append）" : p.op === "remove" ? "删除（replace）" : "整份替换（replace）";
      const body = String(p.text ?? "");
      const preview = body.length > 1200 ? `${body.slice(0, 1200)}\n……（共 ${body.length} 字符，这里只显示前 1200）` : body;

      const uq = ctx.get("userQuestions");
      if (uq === undefined || typeof uq.ask !== "function") {
        return {
          kind: "error",
          text:
            "**没有可用的选项卡片刻就没办法让你确认** ⇒ 这次**没有写任何文件**。\n\n" +
            "★ 要么在有客户端的会话里重试，要么**绕开提议**：你想写什么，直接\n" +
            "`/ledger principles <要追加的内容>` 亲手写（那条路不需要批准）。\n" +
            "★ 本条**故意不放行**：批准会往你的根本原则里写东西，我看不到你，就不替你按这个按钮。",
        };
      }

      let result;
      try {
        result = await uq.ask({
          questions: [
            {
              id: "ledger-principles-approve",
              question:
                `**确认把下面这段写进根本原则吗？**\n\n` +
                `· 目标文件：\`${info.principlesRel ?? DEFAULT_PRINCIPLES_NAME}\`\n` +
                `· 写入方式：**${opLabel}**\n` +
                `· 提议：\`${p.id}\`（${Math.max(0, Math.round((Date.now() - p.at) / 60000))} 分钟前）\n\n` +
                "——— 将要写入的内容（逐字）———\n\n" +
                `${preview}\n\n` +
                "——— 内容结束 ———\n\n" +
                (p.op === "remove"
                  ? "⚠️ **删除**是逐字匹配：文件里找不到这段就报错、一个字节都不写。\n"
                  : "") +
                "★ 写入会记进活动日志的审计（来源 `user-command-approve`）。",
              header: "根本原则 · 批准",
              options: withSilentOption([
                { label: "写入", description: "按上面显示的方式与内容落盘。" },
                { label: "取消", description: "什么都不写，提议留着下次再批。" },
              ]),
            },
          ],
          ...(invocation?.agent === undefined ? {} : { agent: invocation.agent }),
          signal: AbortSignal.timeout(PRINCIPLE_APPROVE_TIMEOUT_MS),
        });
        void uq;
      } catch (e) {
        return {
          kind: "error",
          text:
            `**确认卡片没能送到你**（${String((e && e.message) || e)}）⇒ 这次**没有写任何文件**。\n\n` +
            "提议还在，随时可以重打一遍这条命令。",
        };
      }

      const answers = Array.isArray(result?.answers) ? result.answers : [];
      const first = answers[0] ?? {};
      const selected = Array.isArray(first.selected) ? first.selected : [];
      const picked = String(selected[0] ?? "");

      if (isSilentChoice(picked)) return { kind: "success", text: "" };

      if (!picked.includes("写入")) {
        return {
          kind: "success",
          text:
            "**没有写入**（你点了取消，或者没有做出选择）。\n\n" +
            `提议 \`${p.id}\` 仍在待批准清单里。`,
        };
      }

      const r = applyPrincipleProposal(root, state, sid, p.id, "user-command-approve", invocation);
      if (r.ok !== true) return { kind: "error", text: `写入失败：${r.reason}` };
      return {
        kind: "success",
        text:
          `已把那段原则写入 \`${r.relPath}\`（${r.mode}，现 ${r.lines} 行）。\n\n` +
          "★ 授权来源：`user-command-approve`（**你亲手敲的这条命令 + 你在卡片上确认**）。\n" +
          "★ 那条提议已消费掉 —— 要再改请让模型**重新提议**（一次一批准）。\n" +
          "★ 本次改动已记入活动日志的审计。",
      };
    }

    const text = rawArg;
    const info = inspect(root);
    const unsafePrCmd = refuseIfMemoryRootUnsafe(info, ["principles"]);
    if (unsafePrCmd !== undefined) {
      return { kind: "error", text: unsafePrCmd.reason };
    }

    if (info.principlesRel === undefined) {
      if (text === "") {
        return {
          kind: "success",
          text:
            "**根本原则条例：还没有**\n\n" +
            `模型**无权**创建或修改它。要建立它：\n` +
            `· 敲 \`/ledger principles <你的原则内容>\` —— 你亲手写，回车即写入；\n` +
            `· 或让模型用 \`ledger_propose_principle\` 提议、你批准后写入。\n\n` +
            `（写入后会记进活动日志的审计行。）`,
        };
      }

      const r = writePrinciples(root, {
        content: text,
        mode: "append",
        authorizedBy: "user-command",
        exec: invocation,
        tag: sessionTag(invocation?.agent),
      });
      if (r.ok !== true) return { kind: "error", text: `写入失败：${r.reason}` };
      return {
        kind: "success",
        text:
          `已建立根本原则条例 \`${r.relPath}\`（${r.lines} 行）。\n\n` +
          "★ 这是**你**写的（授权来源：`user-command`），模型无法改动它 ——" +
          "它只能提议，由你批准。★ 本次改动已记入活动日志的审计。",
      };
    }

    if (text === "") {

      const abs = path.resolve(memoryBaseOf(info, root), info.principlesRel);
      const rawBody = readTextSafe(abs) ?? "";
      const body = readFingerprint3(rawBody).ok
        ? applyFingerprint3(rawBody, undefined, { strip: true }).text
        : rawBody;
      return {
        kind: "success",
        text:
          `**根本原则条例**（\`${info.principlesRel}\`，${countLines(body)} 行）\n\n` +
          (body.trim() === "" ? "（目前是空的）" : body.trim()) +
          "\n\n---\n★ 要改它：`/ledger principles <要追加的内容>`（追加）。" +
          "\n★ 删除/整份替换请让模型提议、你批准（它能逐字匹配，避免误删）。" +
          "\n★ 模型**没有**直接改它的权限。",
      };
    }

    const r = writePrinciples(root, {
      content: text,
      mode: "append",
      authorizedBy: "user-command",
      exec: invocation,
      tag: sessionTag(invocation?.agent),
    });
    if (r.ok !== true) return { kind: "error", text: `写入失败：${r.reason}` };
    return {
      kind: "success",
      text:
        `已把这段追加进根本原则条例（\`${r.relPath}\`，现 ${r.lines} 行）。\n\n` +
        "★ 授权来源：`user-command`（**你亲手写的**）。★ 本次改动已记入活动日志的审计。",
    };
  }

  if (sub === "mode") {
    const info = inspect(root);
    const want = typeof argument === "string" ? argument.trim().toLowerCase() : "";
    const cur = modeOf(info);
    const label = (m) => (m === MODE_SURGICAL ? "反复追究" : "正常推进");

    const unsafeModeCmd = refuseIfMemoryRootUnsafe(info, ["active"]);
    if (unsafeModeCmd !== undefined) {
      return { kind: "error", text: unsafeModeCmd.reason };
    }
    if (info.activeRel === undefined) {
      return {
        kind: "error",
        text:
          "这个项目还没有台账，写不了模式（模式登记在 `.dsh-ledger.json` 里）。\n\n" +
          "先 `/ledger init`，或直接给工具传 `root` 点名一个有台账的项目。",
      };
    }

    if (want === "") {
      const suspect = modeManifestSuspect(info);
      return {
        kind: "success",
        text:
          `**压缩模式：${label(cur)}**（\`${cur}\`）\n\n` +
          (suspect
            ? `⚠ 清单里的 \`mode\` 是 \`${JSON.stringify(info.manifest?.mode)}\`，**不认识** ⇒ ` +
              `当前按默认的「${label(MODE_STEADY)}」在跑。\n\n`
            : "") +
          "· `正常推进`（steady）：压缩时**按位置**只压最旧一段、保留最近一段。" +
          "省一次模型输出，适合一路向前干活。\n" +
          "· `反复追究`（surgical）：压缩**前**先让 AI 分三个桶 —— " +
          "`keep` 留上下文（压缩后逐字注回）/ `stash` 落进项目 `_stash/`（不占上下文，按需查）/ " +
          "`drop` 丢掉。适合要反复回看约束与假设的活。\n\n" +
          `切换：\`/ledger mode steady\` 或 \`/ledger mode surgical\`。` +
          (info.manifest?.mode === undefined
            ? "\n\n（当前项目清单里**没有**登记 mode ⇒ 走的是设置面板里的默认值。）"
            : `\n\n（当前项目清单里登记的 mode = \`${info.manifest.mode}\`。）`),
      };
    }
    if (!MODES.includes(want)) {
      return {
        kind: "error",
        text:
          `认不出模式 \`${want}\`。只有两个：\`steady\`（正常推进）、\`surgical\`（反复追究）。\n\n` +
          "★ 这里**故意不改**任何东西 —— 打错一个字就静默退到默认，" +
          "会让用户以为切过去了（配置类功能最难查的失败模式）。",
      };
    }
    const r = writeManifestMode(root, info, want);
    if (r.ok !== true) {
      return { kind: "error", text: `写清单失败：${r.reason}` };
    }
    return {
      kind: "success",
      text:
        `已把**这个项目**的压缩模式切到「**${label(want)}**」（\`${want}\`）。\n\n` +
        `登记位置：\`${inspect(root).manifestPath}\`\n\n` +
        (want === MODE_SURGICAL
          ? "★ 下一档水位提醒（70%）起，压缩前会要求你做一次 `ledger_triage` 分流，" +
            "压完把 `keep` 桶**逐字注回**。\n"
          : "★ 已回到常态：压缩只按位置压最旧一段，不再要求分流。\n") +
        "★ 这项**只影响本项目** —— 别的项目各按自己清单里的模式走。",
    };
  }

  if (sub === "lock") {
    const want = typeof argument === "string" ? argument.trim() : "";
    const cur = lockedRootOf(invocation?.agent);
    const show = (extra) =>
      ({
        kind: "success",
        text:
          extra +
          `\n**当前锁定**：${cur === undefined ? "（无 —— 按会话工作目录解析）" : `\`${cur}\``}\n\n` +
          "用法：\n" +
          "· `/ledger lock <路径>` —— 锁到那个目录（相对路径按当前工作目录解析）\n" +
          "· `/ledger lock off` —— 解锁，回到按会话工作目录解析\n\n" +
          "★ 锁定**会记住**：重启、关掉再开都还在；**每场对话各记各的**，互不影响。\n" +
          `★ 记录放在 **DSH 自己的家**（\`plugin-data\\dsh-ledger-memory\\locks.json\`），` +
          "**不在你的工作区里** —— 你的项目目录不会因此多出任何文件。\n" +
          "★ 要彻底取消，`/ledger lock off` 一次即可（内存与记录一起删）。",
      });

    if (want === "") return show("**锁定状态（只读）**：这条命令不带参数时什么都不改。\n");
    if (["off", "none", "clear", "unlock", "-"].includes(want.toLowerCase())) {
      const r = setProjectLock(invocation?.agent, undefined);
      return show(
        r.wasLocked === true
          ? `已**解锁**${r.wasLockedRoot ? `（原锁定：\`${r.wasLockedRoot}\`）` : ""}，记录也一并删了。`
          : "本来就**没有锁** —— 什么都没变。"
      );
    }

    const base = projectRootOf(invocation?.agent);

    const rawCwd5 = invocation?.agent?.session?.header?.cwd;
    const cwdBase5 =
      typeof rawCwd5 === "string" && rawCwd5.trim() !== "" ? path.resolve(rawCwd5) : undefined;
    const anchorBase5 = base ?? cwdBase5 ?? process.cwd();
    const candBase5 = path.resolve(anchorBase5, want);
    const candCwd5 =
      !fs.existsSync(candBase5) && cwdBase5 !== undefined ? path.resolve(cwdBase5, want) : undefined;
    const abs = candCwd5 !== undefined && fs.existsSync(candCwd5) ? candCwd5 : candBase5;
    {
      const inside5 = (rootAbs) => {
        if (typeof rootAbs !== "string" || rootAbs === "") return false;
        return isUnderReal(findWorkspaceRoot(rootAbs) ?? rootAbs, abs).ok === true;
      };
      if (!inside5(anchorBase5) && !inside5(cwdBase5)) {
        const why = isUnderReal(findWorkspaceRoot(anchorBase5) ?? anchorBase5, abs).why;
        return { kind: "error", text: `拒绝锁定：目标目录 \`${abs}\` 越出了当前会话工作区边界（${why}）。` };
      }
    }
    const r = setProjectLock(invocation?.agent, abs);
    if (r.ok !== true) return { kind: "error", text: r.reason };
    const info = inspect(abs);
    return show(
      `已锁定到 \`${abs}\`${r.persisted === true ? "，**已经记住了**（重启也还在）" : "（⚠️ 记录没写成，只在本次生效）"}。\n\n` +
        (info.activeRel !== undefined
          ? `这个目录有台账：\`${info.activeRel}\`。`
          : "⚠️ 这个目录**还没有台账** —— 要让它有，接着让 AI 调 `ledger_init`。") +
        "\n"
    );
  }

  if (sub === "log") {
    const info = inspect(root);
    if (info.logRel === undefined) {
      const guess = info.logGuess;
      return {
        kind: "success",
        text:
          "**活动日志：未启用**\n\n" +
          (guess === undefined
            ? ""
            : `⚠ 项目里**有** \`${guess}\` 目录，但它没有登记进清单 ⇒ **日志并没有在采集**。` +
              `要让 AI 把清单的 \`logDir\` 设成 \`${guess}\`，登记之后才开始记。\n\n`) +
          "日志是**可选**的，没登记就不会往项目里写任何东西。要启用，让 AI 在 `ledger_init` 时传\n" +
          "`logDir`（例如 `_ledger-log`）；已经初始化过的项目也可以直接用工具改清单。\n\n" +
          "启用后：**L0 里程碑 / L2 文件流水 / L3 工具流水 / L4 用户消息存档**由插件**自动采集**\n" +
          "（采集不调用模型），L1 回合摘要由 AI 写。恢复和主动回查可用摘要与相关片段。",
      };
    }
    const files = logFileList(info);
    const byLevel = new Map();
    let bytes = 0;
    for (const f of files) {
      byLevel.set(f.level, (byLevel.get(f.level) ?? 0) + 1);
      bytes += f.bytes;
    }
    const levels = info.logLevels;
    const onOff = LOG_LEVEL_NAMES.map((l) => `${l}${levels[l] ? "开" : "**关**"}`).join(" / ");
    return {
      kind: "success",
      text:
        "**活动日志**\n\n" +
        `- 目录：\`${info.logRel}\`\n` +
        `- 档位：${onOff}\n` +
        `- 文件：${files.length} 个（${LOG_LEVEL_NAMES.map((l) => `${l} ${byLevel.get(l) ?? 0}`).join(" · ")}），合计 ${(bytes / 1024).toFixed(1)} KB\n` +
        `- 每 ${info.manifest?.archiveWeekMode === "year" ? "年内周" : "月中周"} 一个子目录，与归档同期间键\n\n` +
        "档位含义：\n" +
        "- **L0** 里程碑 · **L2** 文件流水 · **L3** 工具流水 · **L4 用户消息存档** —— 全部**机器自动采集**（不调用模型、不花 token）；\n" +
        "- **L1** 回合摘要 —— 只有这档由 AI 写（`ledger_log_write`），因为只有它带「为什么」。\n\n" +
        "回溯交给 AI：`ledger_log`（可带 since / until / levels / grep，视图 timeline · files · failures · " +
        "**users** · raw）。\n" +
        "★ 看「用户说过什么」用 **`view:\"users\"`** —— L4 刻意**不在**默认档位里（量最大），要显式要。\n" +
        "★ 不整库注入；恢复和主动回查可用摘要与相关片段。",
    };
  }

  if (sub === "status") {
    const info = inspect(root);

    const recent = recentLedgerChanges(info, 5);

    const sid = invocation?.agent?.session?.header?.id;
    const cc = typeof sid === "string" ? compactCountsOf(state, sid) : undefined;
    const ccLine =
      cc === undefined
        ? "- **本会话压缩次数**：**0**（还没有压缩过）\n"
        : `- **本会话压缩次数**：**${cc.total}**（增量 ${cc.delta} · 全量 ${cc.full}）` +
          (cc.lastAt === undefined
            ? ""
            : `· 最近一次 ${new Date(cc.lastAt).toLocaleString("zh-CN")}` +
              (cc.lastSource === undefined ? "" : `（${cc.lastSource}）`)) +
          "\n";
    return {
      kind: "success",
      text:
        "**项目台账状态**\n\n" +
        `- 项目根：\`${root}\`\n` +
        `- 活跃台账：${info.activeRel !== undefined ? `\`${info.activeRel}\`` : "**无**"}` +
        (info.activeRel !== undefined ? `（${info.activeLines} / ${info.maxActiveLines} 行）` : "") +
        "\n" +
        ccLine +
        `- 关键决策：${(info.decisionsDir ?? info.decisionsRel) !== undefined ? `\`${info.decisionsDir ?? info.decisionsRel}\`` : "**无**"}\n` +
        `- 归档目录：${info.archiveRel !== undefined ? `\`${info.archiveRel}\`` : "**无**"}\n` +
        `- 活动日志：${
          info.logRel !== undefined
            ? `\`${info.logRel}\`（${LOG_LEVEL_NAMES.filter((l) => info.logLevels[l])
                .map((l) => l)
                .join("+") || "全关"}）`
            : "未启用"
        }\n` +
        `- Git 仓库：${info.isGitRepo ? "有" : "**没有**"}\n` +
        `- .gitignore：${info.hasGitignore ? "有" : "没有"}\n` +
        (info.manifestBroken !== undefined ? `\n⚠ 清单 \`${path.basename(info.manifestPath)}\` 损坏（${info.manifestBroken.why ?? info.manifestBroken}），请先修复清单。\n` : "") +
        ((info.unsafePaths?.length ?? 0) > 0 ? `\n⚠ 清单含越界路径（${info.unsafePaths.map((u) => u.field).join(", ")}），已被安全降级。\n` : "") +
        (info.overThreshold ? `\n⚠ 活跃台账已超过 ${info.maxActiveLines} 行，建议归档。\n` : "") +
        (recent.length === 0
          ? "\n**最近改动**：还没有记录（没启用日志，或还没人写过台账）。\n"
          : "\n**最近改动**（谁在什么时候动过这份台账）：\n" +
            recent.map((l) => `${l}\n`).join("") +
            "\n> 完整记录：让 AI 调 `ledger_log`（`view:\"audit\"`）。\n"),
    };
  }

  if (sub === "show") {
    const info = inspect(root);
    const unsafeShowCmd = refuseIfMemoryRootUnsafe(info, ["active"]);
    if (unsafeShowCmd !== undefined) {
      return { kind: "error", text: unsafeShowCmd.reason };
    }
    if (info.activeRel === undefined) {
      return {
        kind: "success",
        text: `这个工作区还没有台账。执行 \`/ledger init\` 让 AI 为它设计一套。`,
      };
    }
    if (!info.activeExists || info.activeAbs === undefined) {
      return { kind: "error", text: `台账文件 \`${info.activeRel}\` 读不到。` };
    }
    const rawOnDisk = readTextSafe(info.activeAbs) ?? "";
    const rawText = readFingerprint3(rawOnDisk).ok
      ? applyFingerprint3(rawOnDisk, undefined, { strip: true }).text
      : rawOnDisk;
    const noteMax = numOf("maxReadChars", MAX_READ_CHARS);
    const body =
      rawText.length > noteMax
        ? rawText.slice(0, noteMax) + "\n\n…（过长，已截断）"
        : rawText;
    return {
      kind: "success",
      text:
        `**${info.activeRel}**（${info.activeLines} 行，上限 ${info.maxActiveLines}）\n\n` +
        "```markdown\n" +
        body +
        "\n```",
    };
  }

  if (sub === "init" || sub === "update" || sub === "archive" || sub === "handoff") {
    const agent = invocation?.agent;
    const sid = String(agent?.session?.header?.id ?? "");
    const pending = { command: sub, at: Date.now(), root };
    const what = {
      init: "为这个项目设计并初始化一套台账（含 Git）",
      update: "把本次会话的进展写回活跃台账",
      archive: "把最旧的已完成条目移进归档",
      handoff: "写一份交接单，给下一场会话接手用",
    }[sub];

    let steered = false;
    if (agent !== undefined && typeof agent.steer === "function") {
      try {
        agent.steer({
          id: randomUUID(),
          content: [{ type: "text", text: renderInjectionBody(inspect(root), pending) }],
          source: { kind: INJECT_KIND, form: "instructions" },
          role: "user",
        });
        steered = true;
      } catch {
        steered = false;
      }
    }
    if (!steered && sid !== "") state.pending.set(sid, pending);

    return {
      kind: "success",
      text:
        `已请求 AI：**${what}**。\n\n` +
        (steered
          ? "★ **立刻就开始了**（已把这条指令直接推进 AI 的下一步，不需要你再说话）。"
          : "（AI 当前不便被唤醒 ⇒ 这条指令会在它的下一步注入；直接说句话或让它继续即可。）"),
    };
  }

  return {
    kind: "error",
    text:
      `未知子命令 \`${sub}\`。可用：` +
      LEDGER_SUBCOMMANDS.map((s) => s.sub).join(" / ") +
      "。直接敲 `/ledger` 可以点选。",
  };
}

export async function handleLedgerCommand(ctx, invocation, state, capsule) {
  const raw = String(invocation?.rawInput ?? "").trim();
  const sub = (raw.split(/\s+/)[0] ?? "").toLowerCase();

  const rest = raw.split(/\s+/).slice(1).join(" ");

  if (sub === "help") return { kind: "success", text: ledgerHelpText() };

  if (sub === "") {
    const picked = await pickLedgerSub(ctx, invocation);
    if (picked === "") return { kind: "success", text: "" };
    if (picked === undefined) {
      return { kind: "success", text: ledgerHelpText("（没有选择，以下是用法）") };
    }
    return await runLedgerSub(ctx, invocation, state, picked, capsule, "");
  }

  return await runLedgerSub(ctx, invocation, state, sub, capsule, rest);
}

export function armReinject(state, sid, agent) {
  const headerId = agent?.session?.header?.id;
  const sessionId = agent?.session?.id;
  const root = projectRootOf(agent);
  const ids = new Set([String(sid), String(headerId ?? ""), String(sessionId ?? "")]);
  for (const id of ids) {
    if (id === "" || id === "undefined") continue;
    let set = state.reinject.get(id);
    if (set === undefined) {
      set = new Set();
      state.reinject.set(id, set);
    }
    set.add(`compacted:${root ?? "*"}`);
  }
}

export async function runIncrementalCompact(ctx, state, agent, capsuleMemory, projectInfo, opts) {
  const sid = agent?.session?.header?.id;
  if (typeof sid !== "string" || sid === "") {
    return { ok: false, compacted: false, reason: "拿不到会话 id" };
  }
  const key = String(sid);
  const settings = currentSettings();

  const forced = opts?.force === true;

  const byNeed = opts?.byNeed === true;

  const compaction = compactionServiceFor(ctx, agent);
  if (compaction === undefined || typeof compaction.compactRegion !== "function") {
    return { ok: false, compacted: false, reason: "没有 compaction 服务（或它不支持 compactRegion）" };
  }
  const pressure = measurePressure(ctx, agent);
  if (pressure === undefined) return { ok: false, compacted: false, reason: "量不到水位" };

  const anchor = anchorOf(state, key);
  const trigger = settings.deltaTriggerPoints / 100;
  const since = anchor === undefined ? pressure.ratio : pressure.ratio - anchor;

  if (!forced && !byNeed) {

    const nudgeMin = numOf("nudgeMinRatio", NUDGE_MIN_RATIO);
    if (opts?.dryRun === true) {

      const inNudgeBand = pressure.ratio >= nudgeMin;

      const flushedAt3 = state.flushedAt.get(key) ?? 0;
      const lastCompactAt3 = state.lastCompactCycleAt.get(key) ?? 0;
      const declaredNode = flushedAt3 > lastCompactAt3;

      const nudgedAt = state.deltaNudged.get(key);
      const notNudgedYet = nudgedAt === undefined || since - nudgedAt >= trigger;

      const nudgeMinPoints = numOf("minCompressPoints", MIN_COMPRESS_POINTS);
      const nudgeCompressible = estimateCompressibleTokens(ctx, agent, pressure, since, settings);

      const bodyBigEnough =
        compGateDecision(nudgeCompressible, nudgeMinPoints, pressure.window, false).pass === true;

      const shouldNudge = inNudgeBand && declaredNode && notNudgedYet && bodyBigEnough;
      if (shouldNudge) {
        return {
          ok: false,
          compacted: false,
          nudge: true,
          dryRun: true,
          sincePoints: Number((since * 100).toFixed(1)),

          sinceRatio: since,
          triggerPoints: settings.deltaTriggerPoints,
          reason:
            `你刚落过盘（= 到了一个节点）、水位 ${(pressure.ratio * 100).toFixed(1)}% ≥ ` +
            `${Math.round(nudgeMin * 100)}% ⇒ 若这一段已经用完，可以顺手压一次。`,
        };
      }
    }
    return {
      ok: false,
      compacted: false,
      reason:
        `距上次压缩只涨了 ${(since * 100).toFixed(1)} 点（< 轻推线 ${settings.deltaTriggerPoints}），` +
        `水位 ${(pressure.ratio * 100).toFixed(1)}% 未到轻推区间 ${Math.round(nudgeMin * 100)}%`,
    };
  }

  if (!forced && byNeed && since <= 0) {
    return {
      ok: false,
      compacted: false,
      reason:
        `你要求按需压缩，但自上次压缩以来水位没有再涨（${(since * 100).toFixed(1)} 点）` +
        `—— 现在压没有可回收的空间。等有新的旧历史再压。`,
    };
  }

  state.deltaNudged.delete(key);

  if (!forced) {
    const minPoints = numOf("minCompressPoints", MIN_COMPRESS_POINTS);
    const minTokens = (Math.max(0, minPoints) / 100) * pressure.window;
    const compressible = estimateCompressibleTokens(ctx, agent, pressure, since, settings);

    const gate = compGateDecision(compressible, minPoints, pressure.window, forced);
    if (gate.pass === false) {

      const pc = Math.round((compressible / Math.max(1, pressure.window)) * 1000) / 10;
      return {
        ok: false,
        compacted: false,
        tooSmall: true,
        compressibleTokens: compressible,
        minTokens: Math.round(minTokens),
        reason:
          `这次可压的内容太小（约 ${compressible.toLocaleString()} tok ≈ ${pc} 点，` +
          `低于门槛 ${minPoints} 点）——压它不划算：` +
          `压完要重注台账与胶囊，代价比省下的多。` +
          `★ 等旧历史再攒一些（或让范围更大）再压，现在先继续干活。`,
      };
    }
  }

  if (
    !forced &&
    settings.incrementalCompact === true &&
    settings.highFidelityCompact === true &&
    settings.autoCompact === true
  ) {
    const hfLine = settings.highFidelityCompactRatio;
    const oursDone = state.hfCompacted.get(key);
    let yieldOverdue = false;
    if (pressure.ratio >= hfLine && oursDone !== true) {

      const now = Date.now();
      const since0 = state.deltaYieldSince.get(key);
      if (since0 === undefined) {
        state.deltaYieldSince.set(key, now);
      } else if (now - since0 >= DELTA_YIELD_MAX_AGE_MS) {
        yieldOverdue = true;
      }
      if (!yieldOverdue) {
        return {
          ok: false,
          compacted: false,
          reason: `水位 ${(pressure.ratio * 100).toFixed(1)}% 已到全量线 ${Math.round(hfLine * 100)}% ⇒ 增量让路，交给全量高保真`,
          yieldedToFull: true,
        };
      }

    } else {

      state.deltaYieldSince.delete(key);
    }
  }

  if (opts?.dryRun === true) {
    return {
      ok: false,
      compacted: false,
      dryRun: true,
      wouldAct: true,
      reason: `dryRun：已过涨幅与让路判据（距上次涨了 ${(since * 100).toFixed(1)} 点）`,
    };
  }

  if (!forced && byNeed && triageRequired()) {
    const t = triageOwed(state, key);

    const lastCompactAtT = state.lastCompactCycleAt.get(key) ?? 0;
    const triageAtT = state.triageAt.get(key) ?? 0;
    if (t.owed !== true && triageAtT <= lastCompactAtT) {
      state.triageOwedAt.set(key, Date.now());
    }
  }
  if (!forced) {
    const gate = flushBeforeCompact(state, key, projectInfo, { manual: false, ratio: pressure.ratio });
    if (gate.ok !== true) {
      return { ok: false, compacted: false, reason: gate.reason, blocked: true };
    }
  }

  const removeCap = Math.max(1, settings.deltaRemovePoints);
  const removePoints = Math.max(1, Math.min(Math.round((since * 100) / 2), removeCap));
  const removeRatio = removePoints / 100;

  const meter = ctx.get("tokenMeter");
  if (meter === undefined || typeof meter.measure !== "function") {
    return { ok: false, compacted: false, reason: "没有 tokenMeter" };
  }
  const measurement = meter.measure(agent.session);

  const nodeSum = Array.isArray(measurement?.nodes)
    ? measurement.nodes.reduce((s, n) => s + Number(n?.tokens ?? 0), 0)
    : 0;
  const keepRatio = Math.max(0.01, pressure.ratio - removeRatio);
  const retainTokens =
    nodeSum > 0
      ? Math.max(1, Math.floor(nodeSum - removeRatio * pressure.window))
      : Math.floor(keepRatio * pressure.window);
  let range;
  try {

    range = opts?.lastTurn === true
      ? selectLastTurnRange(agent.session, measurement?.nodes)
      : selectIncrementalRange(agent.session, measurement, retainTokens);
  } catch (e) {
    return { ok: false, compacted: false, reason: `选范围失败：${String(e?.message ?? e)}` };
  }
  if (range === null) {

    return {
      ok: false,
      compacted: false,
      reason:
        opts?.lastTurn === true
          ? "找不到可压的「上一个回合」（还没有已结束的回合，或边界挪不到平衡切点）"
          : "没有可压的旧段落（保留段已覆盖全部历史）",
      noRange: true,
    };
  }

  const capPersist = captureCapsuleBeforeCompact(state, key, projectInfo, capsuleMemory, "auto:delta");

  pushHfSource(state, key, "auto:delta");
  let result;
  try {
    result = await compaction.compactRegion(range.start, range.end, agent, AbortSignal.timeout(300_000));
  } catch (e) {
    const reason = String(e?.message ?? e);
    popHfSourceLast(state, key);

    if (/no open turn|current-turn/i.test(reason)) {
      state.hfCompactAfterTurn.set(key, { at: Date.now(), source: "auto:delta" });
      return { ok: false, compacted: false, reason: `退回 idle 路径：${reason}`, requeued: true };
    }
    return { ok: false, compacted: false, reason };
  }

  let afterRatio;
  try {
    const after = measurePressure(ctx, agent);

    afterRatio = after === undefined ? Math.max(0, pressure.ratio - removeRatio) : after.ratio;
  } catch {

    afterRatio = Math.max(0, pressure.ratio - removeRatio);
  }
  setAnchor(state, key, afterRatio);

  const afterMeasured = measurePressure(ctx, agent) !== undefined;
  const actualPoints = afterMeasured ? Math.max(0, (pressure.ratio - afterRatio) * 100) : undefined;
  armReinject(state, key, agent);

  recordShadowedIndex(state, key, agent, "auto:delta", {
    capRel: capPersist?.persistRel ?? capsulePathFor(projectInfo, Date.now()),
  });
  state.lastCompactCycleAt.set(key, Date.now());
  state.flushBlocked.delete(key);
  state.triageBlocked.delete(key);
  state.flushedAt.delete(key);

  try {
    const cc = state.compactCounts.get(key) ?? { total: 0, delta: 0, full: 0 };
    cc.total += 1;
    cc.delta += 1;
    cc.lastAt = Date.now();
    cc.lastSource = "auto:delta";
    state.compactCounts.set(key, cc);
  } catch {

  }

  return {
    ok: true,
    compacted: true,
    range,

    removedPoints: removePoints,
    keptRatio: keepRatio,

    actualPoints,
    beforePoints: Math.round(pressure.ratio * 1000) / 10,
    afterPoints: Math.round(afterRatio * 1000) / 10,
    sincePoints: Math.round(since * 100),
    shadowedTokens: result?.shadowedTokenCount,
    nodes: result?.shadowedSeqs?.length,

    capsulePersisted: capPersist.persisted,
    ...(capPersist.persistRel === undefined ? {} : { capsuleRel: capPersist.persistRel }),
    ...(capPersist.persistReason === undefined ? {} : { capsulePersistReason: capPersist.persistReason }),
  };
}

export function captureCapsuleBeforeCompact(state, key, info, capsuleMemory, source) {
  const out = { chars: 0, persisted: false };
  if (info === undefined) return out;
  try {

    try {
      if (state.capsuleHydrated !== undefined && !state.capsuleHydrated.has(key)) {
        state.capsuleHydrated.add(key);
        const n = hydrateCapsuleMemory(capsuleMemory, key);
        if (n > 0) out.hydrated = n;
      }
    } catch {

    }

    const snap = renderCapsule(info, capsuleMemory?.get(key));
    if (snap === undefined) return out;
    state.capsuleSnapshot.set(key, snap);
    out.chars = snap.length;

    try {
      const pr = persistCapsule(info.projectRoot, info, key, snap, { source });
      out.persisted = pr.ok === true;
      if (pr.ok === true) out.persistRel = pr.rel;
      else out.persistReason = pr.reason;
    } catch (e) {
      out.persistReason = String(e?.message ?? e);
    }

    try {
      persistCapsuleMemory(key, capsuleMemory?.get(key));
    } catch {

    }
  } catch {

  }
  return out;
}

export function compactionErrorCodeOf(e) {
  const code = e?.code;
  if (typeof code === "string" && code !== "") return code;

  return undefined;
}

export function compactionFailureAdvice(e) {
  try {

    if (e?.code !== "summary") return undefined;
    const cause = e?.cause;
    const causeMsg = String(cause?.message ?? cause ?? "").trim();

    const real = causeMsg === "" ? "内核没把真因带出来" : `真因是：${causeMsg}`;
    return (
      `★ 注意：这句是**内核的固定文案**，不等于"没东西可压"。` +
      `内核把所有"摘要阶段"的失败都记成这一句，**真因它塞在 \`cause\` 里**：${real}。\n` +
      (causeMsg === ""
        ? ""
        : "★ 若真因是 **provider 流中断 / 超时**（如 `Stream ended without finish_reason`），" +
          "那是**瞬时故障**：**过一会儿再按一次**通常就能压成；本插件已把台账与逐字胶囊保留好，不会因此丢东西。")
    );
  } catch {
    return undefined;
  }
}

export async function runTurnCompact(ctx, state, agent, capsuleMemory, projectInfo, keepRatio) {
  const sid = agent?.session?.header?.id;
  if (typeof sid !== "string" || sid === "") return { compacted: false, reason: "拿不到会话 id" };
  const key = String(sid);
  const compaction = compactionServiceFor(ctx, agent);
  if (compaction === undefined || typeof compaction.compactRegion !== "function") {
    return { compacted: false, reason: "没有 compaction 服务（或它不支持 compactRegion）" };
  }
  const pressure = measurePressure(ctx, agent);
  if (pressure === undefined) return { compacted: false, reason: "量不到水位" };

  const meter = ctx.get("tokenMeter");
  if (meter === undefined || typeof meter.measure !== "function") {

    return { compacted: false, reason: "没有 tokenMeter（拿不到可压范围）", noMeasure: true };
  }
  let measurement;
  try {
    measurement = meter.measure(agent.session);
  } catch (e) {
    return { compacted: false, reason: `量不到面：${String(e?.message ?? e)}`, noMeasure: true };
  }
  if (!Array.isArray(measurement?.nodes) || measurement.nodes.length === 0) {
    return { compacted: false, reason: "量不到面（nodes 为空）", noRange: true };
  }

  const target =
    typeof keepRatio === "number" && keepRatio > 0 && keepRatio < 1 ? keepRatio : 0.1;
  if (pressure.ratio <= target) {

    return {
      compacted: false,
      reason: `水位 ${(pressure.ratio * 100).toFixed(1)}% 已不高于目标 ${(target * 100).toFixed(0)}%，无需压`,
      belowTarget: true,
    };
  }
  const nodeSum = measurement.nodes.reduce((s, n) => s + Number(n?.tokens ?? 0), 0);
  const removeNeeded = pressure.total - target * pressure.window;
  const retainTokens = Math.max(1, Math.min(nodeSum, Math.floor(nodeSum - removeNeeded)));
  let range;
  try {
    range = selectIncrementalRange(agent.session, measurement, retainTokens);
  } catch (e) {
    return { compacted: false, reason: `选范围失败：${String(e?.message ?? e)}` };
  }
  if (range === null) {
    return { compacted: false, reason: "没有可压的旧段落（保留段已覆盖全部历史）", noRange: true };
  }

  const root = projectRootOf(agent);
  projectInfo = root ? inspect(root) : undefined;
  const proof = fullCompactDecision(state,key,projectInfo,pressure.ratio,'auto:midturn',true);
  if (!proof.ok) return {compacted:false, blocked:true, reason:proof.reason, gateAudit:proof.audit};

  let capPersist = { persisted: false };
  try {
    capPersist = captureCapsuleBeforeCompact(state, key, projectInfo, capsuleMemory, "auto:midturn");
  } catch {

  }

  pushHfSource(state, key, "auto:midturn");
  let result;
  try {
    result = await compaction.compactRegion(range.start, range.end, agent, AbortSignal.timeout(300_000));
  } catch (e) {
    popHfSourceLast(state, key);
    const reason = String(e?.message ?? e);

    if (/no open turn|current-turn/i.test(reason)) {
      try {
        state.hfCompactAfterTurn.set(key, { at: Date.now(), source: "auto:midturn" });
      } catch {

      }
      return { compacted: false, reason: `退回回合末路径：${reason}`, requeued: true };
    }
    return { compacted: false, reason };
  }

  if (result == null) {
    popHfSourceLast(state,key);
    return {compacted:false, reason:'没有可压缩的历史'};
  }
  if (proof.rec) proof.rec.consumed = true;
  if (state.hfCompactAfterTurn.get(key)?.source?.startsWith('auto')) state.hfCompactAfterTurn.delete(key);

  const after = measurePressure(ctx, agent);
  if (after !== undefined) {
    try { setAnchor(state, key, after.ratio); } catch {   }
  }
  armReinject(state, key, agent);
  try {
    recordShadowedIndex(state, key, agent, "auto:midturn", {
      gateAudit: proof.audit,
      capRel: capPersist?.persistRel ?? capsulePathFor(projectInfo, Date.now()),
      shadowedTokens: result?.shadowedTokenCount,
      nodes: result?.shadowedSeqs?.length,
    });
  } catch {

  }
  state.lastCompactCycleAt?.set?.(key, Date.now());
  state.flushBlocked?.delete?.(key);
  state.triageBlocked?.delete?.(key);
  state.flushedAt?.delete?.(key);
  try {
    const cc = state.compactCounts?.get?.(key) ?? { total: 0, delta: 0, full: 0 };
    cc.total += 1;
    cc.full += 1;
    cc.lastAt = Date.now();
    cc.lastSource = "auto:midturn";
    state.compactCounts?.set?.(key, cc);
  } catch {

  }
  return {
    compacted: true,
    before: pressure.ratio,
    after: after?.ratio,
    shadowedTokens: result?.shadowedTokenCount,
    nodes: result?.shadowedSeqs?.length,
    capsulePersisted: capPersist.persisted,
    ...(capPersist.persistRel === undefined ? {} : { capsuleRel: capPersist.persistRel }),
    ...(capPersist.persistReason === undefined ? {} : { capsulePersistReason: capPersist.persistReason }),
  };
}

export async function runHighFidelityCompact(ctx, state, agent, capsuleMemory, source) {
  const sid = agent?.session?.header?.id;
  if (typeof sid !== "string" || sid === "") {
    return { ok: false, compressed: false, reason: "拿不到会话 id" };
  }
  const key = String(sid);

  const compaction = compactionServiceFor(ctx, agent);
  if (compaction === undefined) {
    return { ok: false, compressed: false, reason: "本机没有 compaction 服务" };
  }

  let measuredRatio;
  try {
    measuredRatio = measurePressure(ctx, agent)?.ratio;
  } catch {

  }

  {

    const autoSourced = typeof source === "string" && source.startsWith("auto");
    const line = numOf("highFidelityCompactRatio", HIGH_FIDELITY_COMPACT_RATIO);
    if (autoSourced && typeof measuredRatio === "number" && measuredRatio < line) {
      return {
        ok: false,
        compressed: false,
        staleQueued: true,
        reason:
          `这次是**过期的排队**：排的时候在水位 ≥ ${Math.round(line * 100)}%，` +
          `而轮到执行时只有 ${Math.round(measuredRatio * 100)}%（已被别的压缩压下去了）` +
          "⇒ **本次作废**，不重复压缩。（只对自动来源生效；手动压缩不受此判据影响。）",
      };
    }
  }

  let capsuleChars = 0;
  let projectInfo;
  let capsulePersist = { persisted: false };
  try {
    const root = projectRootOf(agent);
    projectInfo = root === undefined ? undefined : inspect(root);
  } catch {

  }

  const proof = fullCompactDecision(state,key,projectInfo,measuredRatio,source ?? 'auto:full');
  const gate = flushBeforeCompact(state, key, projectInfo, {
    source:source ?? 'auto:full',
    manual: MANUAL_COMPACT_SOURCES.has(source),
    ratio: measuredRatio,

    mode: "full",
  });
  if (gate.ok !== true) {

    const rec = state.flushBlocked.get(key) ?? { count: 0 };

    const retryQueued = !['auto-off','no-root','ledger-unavailable','no-ledger','receipts-consumed'].includes(gate.reason);
    if (retryQueued) state.hfCompactAfterTurn.set(key, { at: Date.now(), source: source ?? "auto", retry: true });

    return {
      ok: false,
      compressed: false,
      reason: gate.reason,
      blocked: true,
      retryQueued,
      gateAudit: proof.audit,
      blockedCount: rec.count,
      ...(gate.hint === undefined ? {} : { hint: gate.hint }),
    };
  }

  try {
    capsulePersist = captureCapsuleBeforeCompact(state, key, projectInfo, capsuleMemory, source);
    capsuleChars = capsulePersist.chars;
  } catch {   }

  pushHfSource(state, key, source);
  let result;
  try {
    result = await compaction.compactNow(agent, AbortSignal.timeout(300_000));
  } catch (e) {
    popHfSourceLast(state, key);

    const code = compactionErrorCodeOf(e);

    const advice = compactionFailureAdvice(e);
    return {
      ok: false,
      compressed: false,
      reason: String((e && e.message) || e),

      ...(advice === undefined ? {} : { causeNote: advice }),
      ...(code === undefined ? {} : { errorCode: code }),
      capsuleChars,
    };
  }

  if (result === null) {
    popHfSourceLast(state, key);

    state.hfCompacted.delete(key);
    return { ok: false, compressed: false, reason: "没有可压缩的历史", capsuleChars };
  }

  if (proof.rec) proof.rec.consumed = true;
  armReinject(state, key, agent);

  try {
    const afterFull = measurePressure(ctx, agent);
    if (afterFull !== undefined) setAnchor(state, key, afterFull.ratio);
  } catch {

  }

  recordShadowedIndex(state, key, agent, source ?? "auto:full", {
    gateAudit: proof.audit,
    capRel: capsulePersist?.persistRel ?? capsulePathFor(projectInfo, Date.now()),
  });
  state.hfCompacted.set(key, true);

  state.lastCompactCycleAt.set(key, Date.now());

  try {
    const cc = state.compactCounts.get(key) ?? { total: 0, delta: 0, full: 0 };
    cc.total += 1;
    if (source === "auto" || source === "auto:delta") cc.delta += 1;
    else cc.full += 1;
    cc.lastAt = Date.now();
    cc.lastSource = source;
    state.compactCounts.set(key, cc);
  } catch {

  }

  state.flushBlocked.delete(key);
  state.triageBlocked.delete(key);
  state.flushedAt.delete(key);
  return {
    ok: true,
    compressed: true,
    capsuleChars,
    source,

    ...(gate.why === undefined ? {} : { flushGate: gate.why }),
    ...(gate.forcedThrough === true ? { flushForcedThrough: true } : {}),

    ...(compactCountsOf(state, key) === undefined
      ? {}
      : { sessionCompactions: compactCountsOf(state, key) }),

    capsulePersisted: capsulePersist.persisted,
    ...(capsulePersist.persistRel === undefined ? {} : { capsuleRel: capsulePersist.persistRel }),
    ...(capsulePersist.persistReason === undefined ? {} : { capsulePersistReason: capsulePersist.persistReason }),
  };
}

export function compactCountsOf(state, sid) {
  const rec = state?.compactCounts?.get?.(String(sid));
  return rec === undefined ? undefined : { ...rec };
}

export function pushHfSource(state, sid, source) {
  try {
    const q = state.hfSource.get(String(sid)) ?? [];
    q.push(source === undefined ? "auto" : source);
    state.hfSource.set(String(sid), q);
  } catch {

  }
}

export function peekHfSource(state, sid) {
  try {
    const q = state.hfSource.get(String(sid));
    if (q === undefined || q.length === 0) return undefined;
    return q[0];
  } catch {
    return undefined;
  }
}

export function popHfSource(state, sid) {
  try {
    const q = state.hfSource.get(String(sid));
    if (q === undefined || q.length === 0) return undefined;
    const src = q.shift();
    if (q.length === 0) state.hfSource.delete(String(sid));
    return src;
  } catch {
    return undefined;
  }
}

export function popHfSourceLast(state, sid) {
  try {
    const q = state.hfSource.get(String(sid));
    if (q === undefined || q.length === 0) return;
    q.pop();
    if (q.length === 0) state.hfSource.delete(String(sid));
  } catch {

  }
}

export function hashTextOf(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}
