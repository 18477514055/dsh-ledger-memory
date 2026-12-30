/**
 * memory-map-tools.js —— 大记忆地图专职模型工具（ledger_map + ledger_opinions）
 *
 * 工具数由 23 增至 25：
 *   24. ledger_map      —— 统一大记忆地图导航、多维/模糊/时间视角查询、连续原文翻页、主线/关系登记、
 *                          自由笔记登记、规模评估与分批整理/合并撤销、离线地图生成、运行审计回查
 *   25. ledger_opinions —— 项目级共用意见暂存（仅在用户主动询问或点名处理时使用，遵循 M63/M67/M68）
 */
import { OK_SCHEMA, ROOT_PARAM } from "./defs.js";
import { memoryBaseOf, refuseIfMemoryRootUnsafe } from "./base.js";
import { inspect } from "./part2.js";
import { inCrossProject } from './project-access.js';
import { runTemporary, TEMPORARY_SCHEMA } from './temporary-items.js';
import { renderResult, rootFromExec } from "./part3.js";
import {
  addOpinion,
  appendMapAudit,
  deleteOpinion,
  queryMapAudit,
  readOpinions,
  recordAuditOutcome,
  resolveOpinion,
  resolveOriginConflict,
} from "./memory-map-store.js";
import {
  assessCurationPlan,
  buildMapOverview,
  buildMemoryMapGraph,
  collectEvidenceOccurrences,
  curateMemoryBatch,
  diffMapBetweenDates,
  expandEventContext,
  mergeManagedEntries,
  queryMemoryMap,
  registerFreeNote,
  registerRelationOrThread,
  renderOfflineMemoryMap,
  undoCurationBatch,
  undoMerge,
} from "./memory-map-engine.js";

function guardedInfo(root) {
  const info = inspect(root);
  const unsafe = refuseIfMemoryRootUnsafe(info);
  if (unsafe !== undefined) return { ok: false, unsafe };
  if (info.activeRel === undefined && !info.manifest) {
    return { ok: false, unsafe: { ok: false, reason: "该项目尚未初始化台账，请先调用 ledger_init。" } };
  }
  return { ok: true, info, memBase: memoryBaseOf(info, root) };
}

/**
 * ★ M103 / M104：模型**主动查询**地图也要留下简明依据（范围、命中、版本、送达状态）。
 *   - `op:"audit"`（查审计）**绝不**写审计 —— 防自激循环（M104）。
 *   - 写操作（relate / register_note / curate / origin）不在这里记，避免把"记录这次记录"变成递归。
 *   - 工具结果确实返回给模型 ⇒ deliveryOk 如实记；采用情况仍未知（M95 / M108）。
 */
const READ_AUDIT_OPS = new Set(["overview", "query", "expand", "occurrences", "diff"]);

export function auditToolRead(memBase, args, result, sessionId = null) {
  const op = String(args?.op || "");
  if (!READ_AUDIT_OPS.has(op)) return result;
  try {
    const okRes = Boolean(result) && result.ok !== false;
    const items = Array.isArray(result?.items) ? result.items.slice(0, 10) : [];
    appendMapAudit(memBase, {
      sessionId,
      kind: "tool_query",
      query: typeof args?.query === "string" && args.query ? args.query : String(args?.address || args?.ref || op),
      scopes: Array.isArray(args?.scopes) ? args.scopes : args?.scope ? [args.scope] : [],
      coverageComplete: result?.coverage?.complete !== false,
      gapCount: Number.isFinite(result?.coverage?.gapCount) ? result.coverage.gapCount : 0,
      hits: items.map((it) => ({
        ref: it?.ref,
        cardKey: it?.cardKey || null,
        version: it?.version,
        address: it?.address,
        mode: "tool_query",
      })),
      stage: op === "expand" ? "fetched_original" : "delivered_visibility_unknown",
      deliveryOk: okRes,
      continuationOk: null,
      adoption: op === "expand" && okRes ? "fetched" : "unknown",
      constructed: true,
      selected: true,
      visibility: "unknown",
      note: `工具直查 ${op}${okRes ? "" : ` 失败：${String(result?.reason || "").slice(0, 120)}`}`,
    });
  } catch {
    /* 审计失败绝不影响工具回执 */
  }
  return result;
}

export function defineMapTool(state) {
  return {
    name: "ledger_map",
    description:
      "Big Memory Map (大记忆地图): navigate all ledger memory surfaces, problem evolution threads, " +
      "verified relations, time-travel views, contiguous original context paging, curation/merge/undo, " +
      "offline read-only MAP.md rendering, and non-recursive retrieval/delivery audit. " +
      "Use op:temporary for task-scoped exceptions, interruptions and restoration records. Never grants permissions.",
    parameters: {
      type: "object",
      properties: {
        root: ROOT_PARAM,
        op: {
          type: "string",
          enum: [
            "overview",
            "query",
            "expand",
            "occurrences",
            "diff",
            "relate",
            "register_note",
            "curate",
            "origin",
            "audit",
            "temporary",
          ],
          description:
            "Operation: overview (current work + recent changes + type/gap/thread map) | " +
            "query (multi-axis / fuzzy / asOf / current-vs-history / excludeRefs) | " +
            "expand (contiguous original text with forward/backward paging by ev: address or ref+line) | " +
            "occurrences (verbatim quote frequency + chronological primary/copy breakdown) | " +
            "diff (compare added/revised/revoked/error-corrected between fromDate & toDate) | " +
            "relate (record verified relation, negative 'unrelated', alias, or problem thread) | " +
            "register_note (explicitly register free-form user note & management policy) | " +
            "curate (plan/batch/undo_batch/merge/undo_merge/render_offline) | " +
            "origin (resolve duplicate projectId across directories: branch/independent_copy/moved) | " +
            "temporary (pass temporary.action: list/read/create/update/use/close) | " +
            "audit (read delivery/retrieval audit without self-recursion, or record continuation outcome).",
        },
        temporary: TEMPORARY_SCHEMA,
        query: { type: "string", description: "Query text, card ID, object/alias, or verbatim quote." },
        scopes: { type: "array", items: { type: "string" }, description: "Optional scope filter." },
        status: { type: "string", description: "Optional card status filter." },
        asOf: { type: "string", description: "YYYY-MM-DD date for historical applicability view (M41/M80)." },
        fromDate: { type: "string", description: "Start date YYYY-MM-DD for op:'diff'." },
        toDate: { type: "string", description: "End date YYYY-MM-DD for op:'diff'." },
        threadId: { type: "string", description: "Optional thread ID filter for op:'diff'." },
        purpose: { type: "string", enum: ["current", "history"], description: "For merged legacy keys (M38)." },
        excludeRefs: { type: "array", items: { type: "string" }, description: "Session-only exclusions without changing long-term relations (M77)." },
        limit: { type: "number", description: "Max items to return." },
        expandAll: { type: "boolean", description: "For op:'occurrences', list all chronological hits." },
        address: { type: "string", description: "Event address ev:<scope>:<ref>@<ver>#L<start>-L<end> for op:'expand'." },
        scope: { type: "string", description: "Scope for op:'expand' when not using address." },
        ref: { type: "string", description: "Relative file path for op:'expand' or op:'audit'." },
        version: { type: "string", description: "Expected version prefix for op:'expand'." },
        line: { type: "number", description: "Center line for op:'expand'." },
        startLine: { type: "number", description: "Explicit start line for paging." },
        endLine: { type: "number", description: "Explicit end line for paging." },
        beforeLines: { type: "number", description: "Lines before center line." },
        afterLines: { type: "number", description: "Lines after center line." },
        relation: {
          type: "object",
          description: "For op:'relate': { fromCard, fromRef, toCard, toRef, kind, source, rangeKnown, scopeNote, unchangedNote, condition, effectiveAt, evidenceRef, evidenceLine, evidenceSnippet }.",
        },
        thread: {
          type: "object",
          description: "For op:'relate': { id, title, summary, status, aliases, items }.",
        },
        relPath: { type: "string", description: "For op:'register_note': relative file path." },
        title: { type: "string", description: "Optional title for op:'register_note'." },
        management: { type: "string", enum: ["readonly", "managed", "extract"], description: "Management mode for registered note (M30)." },
        outsideMemory: { type: "boolean", description: "Whether registered note sits in project root outside memoryBase." },
        note: { type: "string", description: "Short explanation or audit outcome note." },
        curateAction: {
          type: "string",
          enum: ["plan", "batch", "undo_batch", "merge", "undo_merge", "render_offline"],
          description: "Sub-action for op:'curate'.",
        },
        batchSize: { type: "number", description: "Batch size for curation (default 15)." },
        dryRun: { type: "boolean", description: "Preview curation without writing files." },
        keys: { type: "array", items: { type: "string" }, description: "Specific card keys to curate." },
        reviews: {
          type: "array",
          description:
            "For curateAction:'batch': [{key, version, summary}] —— 本轮主模型对原件判断与证据的核实说明；" +
            "version 取 plan.pendingSample[].version 或 batch.applied[].version 的最新完整 sha256；summary 非空才计入已整理。",
          items: {
            type: "object",
            properties: {
              key: { type: "string", description: "Card key (e.g. D314)." },
              version: { type: "string", description: "Full sha256 version of the reviewed original." },
              summary: { type: "string", description: "Non-empty verification note; empty means NOT counted as curated." },
            },
            required: ["key", "version", "summary"],
            additionalProperties: false,
          },
        },
        allowHighImpact: { type: "boolean", description: "Confirm high-blast-radius curation (>10 relations)." },
        batchId: { type: "string", description: "Batch ID for undo_batch." },
        canonicalKey: { type: "string", description: "Canonical card key for merge." },
        mergeKeys: { type: "array", items: { type: "string" }, description: "Card keys merged into canonicalKey." },
        sources: { type: "array", items: { type: "object" }, description: "Per-source roles for merge (M37)." },
        mergeId: { type: "string", description: "Merge ID for undo_merge." },
        reason: { type: "string", description: "Reason for merge / undo / origin resolution." },
        originMode: { type: "string", enum: ["branch", "independent_copy", "moved"], description: "Resolution for op:'origin' (M98a)." },
        auditAction: { type: "string", enum: ["query", "record_outcome"], description: "Sub-action for op:'audit'." },
        auditId: { type: "string", description: "Target audit record ID when recording continuation outcome (M108)." },
        continuationOk: { type: "boolean", description: "Whether model continuation actually succeeded (separate from deliveryOk)." },
        adoption: { type: "string", enum: ["unknown", "fetched", "cited", "verified"], description: "Observed adoption evidence." },
        stage: { type: "string", description: "Audit stage filter or update." },
        onlyDeliveryMismatch: { type: "boolean", description: "Filter audit records where deliveryOk=true but continuationOk=false." },
      },
      required: ["op"],
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const root = rootFromExec(exec, args);
      const g = guardedInfo(root);
      if (!g.ok) return g.unsafe;
      const { info, memBase } = g;
      const sid = exec?.agent?.session?.header?.id || null;

      const run = () => {
      switch (args.op) {
        case 'temporary':
          return runTemporary(info, args.temporary, {sessionId:sid, client:'dsh'});
        case "overview":
          return buildMapOverview(info, { scopes: args.scopes });

        case "query":
          return queryMemoryMap(info, {
            query: args.query,
            scopes: args.scopes,
            status: args.status,
            threadId: args.threadId,
            asOf: args.asOf,
            purpose: args.purpose,
            excludeRefs: args.excludeRefs,
            limit: args.limit,
          });

        case "expand":
          return expandEventContext(info, {
            address: args.address,
            scope: args.scope,
            ref: args.ref,
            version: args.version,
            line: args.line,
            startLine: args.startLine,
            endLine: args.endLine,
            beforeLines: args.beforeLines,
            afterLines: args.afterLines,
          });

        case "occurrences": {
          const graph = buildMemoryMapGraph(info, { scopes: args.scopes });
          return collectEvidenceOccurrences(graph, args.query || "", { expand: args.expandAll === true });
        }

        case "diff": {
          const graph = buildMemoryMapGraph(info, { scopes: args.scopes });
          return diffMapBetweenDates(graph, args.fromDate, args.toDate, { threadId: args.threadId });
        }

        case "relate":
          return registerRelationOrThread(info, { relation: args.relation, thread: args.thread });

        case "register_note":
          return registerFreeNote(info, {
            relPath: args.relPath,
            title: args.title,
            management: args.management,
            outsideMemory: args.outsideMemory === true,
            note: args.note,
          });

        case "curate": {
          const action = args.curateAction || "plan";
          if (action === "plan") return assessCurationPlan(info, { batchSize: args.batchSize });
          if (action === "batch") {
            return curateMemoryBatch(root, info, {
              batchSize: args.batchSize,
              dryRun: args.dryRun === true,
              keys: args.keys,
              allowHighImpact: args.allowHighImpact === true,
              reviews: Array.isArray(args.reviews) ? args.reviews : undefined,
            });
          }
          if (action === "undo_batch") return undoCurationBatch(root, info, args.batchId);
          if (action === "merge") {
            return mergeManagedEntries(root, info, {
              canonicalKey: args.canonicalKey,
              mergeKeys: args.mergeKeys,
              sources: args.sources,
              reason: args.reason,
              by: sid || "model",
            });
          }
          if (action === "undo_merge") {
            return undoMerge(root, info, args.mergeId, { reason: args.reason, by: sid || "model" });
          }
          if (action === "render_offline") return renderOfflineMemoryMap(info, {});
          return { ok: false, reason: `未知 curateAction：${action}` };
        }

        case "origin":
          return resolveOriginConflict(root, memBase, info, args.originMode);

        case "audit": {
          const act = args.auditAction || "query";
          if (act === "record_outcome") {
            return recordAuditOutcome(memBase, args.auditId, {
              continuationOk: args.continuationOk,
              adoption: args.adoption,
              stage: args.stage,
              note: args.note,
              sessionId: sid,
            });
          }
          // M104：查询审计本身绝不触发新审计
          return queryMapAudit(memBase, {
            limit: args.limit,
            ref: args.ref,
            stage: args.stage,
            onlyDeliveryMismatch: args.onlyDeliveryMismatch === true,
          });
        }

        default:
          return { ok: false, reason: `未知 ledger_map op：${args.op}` };
      }
      };
      const result = await run();
      // ★ M103：主动查询留痕；M104：查审计本身绝不触发新审计（READ_AUDIT_OPS 不含 audit）。
      return inCrossProject() ? result : auditToolRead(memBase, args, result, sid);
    },
  };
}

export function defineOpinionsTool(state) {
  return {
    name: "ledger_opinions",
    description:
      "Project-scoped shared opinion staging (项目意见暂存), shared between the DSH board and " +
      "Ledger Core desktop console (M57/M66). Rule M63/M67: do NOT proactively question the user " +
      "or mutate memory based on staged opinions unless the user explicitly asks to review them or asks about the disputed item.",
    parameters: {
      type: "object",
      properties: {
        root: ROOT_PARAM,
        op: {
          type: "string",
          enum: ["list", "add", "resolve", "dismiss", "delete"],
          description: "list | add | resolve (after explicit user reply, preserving Q&A) | dismiss | delete.",
        },
        status: { type: "string", enum: ["all", "open", "resolved", "dismissed"], description: "Filter for op:'list'." },
        id: { type: "string", description: "Opinion ID for resolve/dismiss/delete." },
        text: { type: "string", description: "Opinion text for op:'add'." },
        targetRef: { type: "string", description: "Optional target file relative path." },
        targetCard: { type: "string", description: "Optional target card key (e.g. D314)." },
        selectedText: { type: "string", description: "Optional selected snippet." },
        page: { type: "string", description: "Optional source page name." },
        returnLocation: { type: "string", description: "Optional return link/location." },
        sourceSurface: { type: "string", description: "Origin surface (dsh-board / ledger-core-console / tool)." },
        userReply: { type: "string", description: "User's explicit answer when resolving (M65)." },
        actionTaken: { type: "string", description: "Summary of updates applied after user confirmation." },
        appliedTargets: { type: "array", items: { type: "string" }, description: "Modified refs after confirmation." },
      },
      required: ["op"],
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const root = rootFromExec(exec, args);
      const g = guardedInfo(root);
      if (!g.ok) return g.unsafe;
      const { info, memBase } = g;
      const sid = exec?.agent?.session?.header?.id || null;

      if (args.op === "list") {
        const res = readOpinions(memBase);
        if (!res.ok) return res;
        const st = args.status || "open";
        const filtered = st === "all" ? res.opinions : res.opinions.filter((o) => o.status === st);
        return {
          ok: true,
          statusFilter: st,
          total: res.opinions.length,
          openCount: res.opinions.filter((o) => o.status === "open").length,
          opinions: filtered,
          policyNote: "M63/M67：用户未主动要求处理前，不要主动追问或擅自改写记忆。",
        };
      }
      if (args.op === "add") {
        return addOpinion(memBase, info, {
          text: args.text,
          targetRef: args.targetRef,
          targetCard: args.targetCard,
          selectedText: args.selectedText,
          page: args.page,
          sessionId: sid,
          returnLocation: args.returnLocation,
          sourceSurface: args.sourceSurface || "tool",
        });
      }
      if (args.op === "resolve") {
        return resolveOpinion(memBase, info, args.id, {
          status: "resolved",
          userReply: args.userReply,
          actionTaken: args.actionTaken,
          appliedTargets: args.appliedTargets,
          sessionId: sid,
        });
      }
      if (args.op === "dismiss") {
        return resolveOpinion(memBase, info, args.id, {
          status: "dismissed",
          userReply: args.userReply || "用户确认忽略",
          actionTaken: args.actionTaken || "dismissed",
          sessionId: sid,
        });
      }
      if (args.op === "delete") {
        return deleteOpinion(memBase, info, args.id);
      }
      return { ok: false, reason: `未知 ledger_opinions op：${args.op}` };
    },
  };
}
