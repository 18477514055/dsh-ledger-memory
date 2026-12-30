/**
 * part2-tools.js —— 四个 `ledger_*` 工具的**定义体**（从 `part2.js` 原样搬出）
 *
 * ★ 为什么单独一个模块（D332）：`part2.js` 撞上了它自己 20 KB 的安全余量红线
 *   （241,272 B，距 241,664 只剩 **392 B**）。挑出来的是**最干净的一簇**：
 *   - 四个 `define*Tool` 合计 **约 36,000 B**
 *   - 它们在 `part2.js` 内部被引用 **0 次**（只有 `index.js` 调它们）
 *   - 依赖**全是函数声明** ⇒ 反向 import 安全、无 TDZ 风险
 *
 * ★★ **调用面一个字都没改**：`part2.js` 原位留了
 *   `export { defineGoalsTool, … } from "./part2-tools.js"`
 *   ⇒ `index.js` 仍从 `./part2.js` import，行为完全不变。
 *
 * ★★★ **实现体是逐字节搬过来的**，没有重写、没有"顺手优化"。
 *   （判据：搬之前用 `origText.includes(body)` 逐段校验过。）
 *
 * ★ 关于循环依赖（这里**是**双向的，但合法）：
 *   `part2-tools` → import `part2`（拿 inspect / renderGoalTree 等实现）
 *   `part2`       → export…from `part2-tools`（转发四个 tool）
 *   ESM 允许这种环，**前提是顶层不求值**。已实测确认：四个 tool 体内没有 IIFE、
 *   没有顶层 await、没有顶层 new；依赖里 const/let 为 **0 个**（全是函数声明，提升）。
 *   ⇒ 调用发生在模块求值完成之后，拿到的永远是真身。
 *
 * ★★★ 依赖清单是**求交集**得来的（不是静态扫英文散文猜的）：
 *   "实现体里出现的标识符" ∩ "part2 的符号表" ⇒ 44 个，一个不多一个不少。
 *   走这条路是因为：静态扫自由标识符会把工具描述里的 This / You / Never 全当符号，
 *   一次报出 **284 个假阳性**（真缺的只有 8 个）。★ 判据：**能求交集就别猜**。
 */
import path from "node:path";
import fs from "node:fs";
import { refuseMemoryRoleCollision } from "./memory-role-guard.js";
import { v5CardText } from "./card-ops.js";

// ── 项目内模块 ─────────────────────────────────────────────────────────────────
//   ★ `./part2.js` 是**反向**依赖：本模块用它提供的实现（inspect / renderGoalTree …）
//   ★ 这构成了一个 ESM 循环（part2 ↔ part2-tools），**合法**且已实测：
//     四个 tool 体内没有顶层求值，且这些依赖全是**函数声明**（提升）⇒ 调用时才解析。
import { buildGoalTree, goalAgeOf, goalStampMs, goalTimeScope, goalWeightBasis, idPrefixOfType, inspect, kindsOfType, parseGoalCards, parseLessonEntries, proposePrinciple, recordGoalsChange, registerGoalsInManifest, renderGoalCard, renderGoalTree, renderLessonEntry, spliceSingleFileEntry, upsertGoalCard } from "./part2.js";
import { applyFingerprint3, encodeKey, projectOf, readFingerprint3 } from "./fingerprint.js";
import { backupBeforeWrite } from "./backup.js";
import { checkedBody } from "./work-storage.js";
import {
  countLines,
  fail,
  isUnderReal,
  memoryBaseOf,
  readTextSafe,
  refuseIfMemoryRootUnsafe,
  stamp,
  writeFileAtomic,
} from "./base.js";
import {
  AUDIT_KIND_LESSONS,
  DEFAULT_GOALS_NAME,
  EXPERIENCE_KINDS,
  GOAL_STATUSES,
  GOAL_STATUS_LABEL,
  LESSON_KINDS,
  LESSON_TYPES,
  OK_SCHEMA,
  PRINCIPLE_AUTH_TTL_MS,
  PRINCIPLE_GRANT_TOOL,
  ROOT_PARAM,
  withSilentOption,
  name,
} from "./defs.js";
import { bumpRevision, sessionTag } from "./part1.js";
import { renderResult, rootFromExec } from "./part3.js";
import {
  appendAudit,
  cardModeOf,
  isSafeCardKey,
  readKindRaw,
  removeKindCard,
  writeKindCard,
} from "./part4.js";
import {
  V5_STATUS_LIST,
  applyV5HeaderToText,
  V5_PROTOCOL_VERSION,
  markV5CardSuperseded,
  parseV5Header,
  v5NormalizeList,
  v5NormalizeStatus,
} from "./v5-protocol.js";

export function definePrinciplesAccessTool(ctx, state) {
  const OPTIONS = withSilentOption([
    {
      label: "授权（本次可改）",
      description: `解锁我修改 PRINCIPLES.md 的权利，有效期 ${Math.round(PRINCIPLE_AUTH_TTL_MS / 60000)} 分钟、改一次就用掉。`,
    },
    { label: "不授权", description: "我继续只能提议，不能改。" },
  ]);
  return {
    name: PRINCIPLE_GRANT_TOOL,
    description:
      "Ask the user to UNLOCK your right to modify the project's FUNDAMENTAL PRINCIPLES " +
      "(PRINCIPLES.md), by showing a dedicated card. " +
      "★ Without explicit user approval you may only propose a change. " +
      "★★★ This is the OTHER route from `ledger_propose_principle`, and the two differ visibly: " +
      "THIS tool pops a card (the user authorizes once, you then write immediately); " +
      "`ledger_propose_principle` pops nothing and only parks a proposal until the user runs " +
      "`/ledger principles approve`. ⇒ When the user asks in plain language to add/change a principle " +
      "and has not chosen a route, ask them which one they want instead of assuming. " +
      "Call this tool when the user asks you to maintain/tidy/update the principles yourself, " +
      "or when you judge it necessary and need their permission. " +
      `If the user picks the authorize option, you get a ${Math.round(PRINCIPLE_AUTH_TTL_MS / 60000)}-minute window ` +
      "in which `ledger_write({target:\"principles\"})` succeeds; the window is consumed by the " +
      "first successful write (authorize once per change). " +
      "★ Never claim the rights were granted unless this tool returns authorized:true.",
    parameters: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "Why you need write access — shown on the card so the user can decide.",
        },
        root: ROOT_PARAM,
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const root = rootFromExec(exec, args);
      const agent = exec?.agent;
      const sid = String(agent?.session?.header?.id ?? "");
      if (sid === "") return { ok: false, reason: "拿不到本会话 id，无法请求授权。" };
      const info = inspect(root);

      const uq = ctx.get("userQuestions");
      if (uq === undefined || typeof uq.ask !== "function") {
        return {
          ok: false,
          reason:
            "本机没有可用的 userQuestions 服务（没有会渲染选项卡片的客户端）⇒ 卡片弹不出来，" +
            "所以**没有**任何权利被解锁。请改用自然语言问用户，或直接请他敲 " +
            "`/ledger principles <内容>` 亲手写。",
          options: OPTIONS.map((o) => o.label),
        };
      }

      const reason = typeof args?.reason === "string" ? args.reason.trim() : "";
      const questions = [
        {
          id: "ledger-principles-access",
          question:
            `**你授权我修改根本原则吗？**\n\n` +
            (reason === "" ? "（我没有说明理由。）" : `我的理由：${reason}`) +
            `\n\n★ 授权后我可以在 ${Math.round(PRINCIPLE_AUTH_TTL_MS / 60000)} 分钟内改 ` +
            `${info.principlesRel ?? "PRINCIPLES.md"}，**改一次就用掉**；每次改动都记进活动日志的审计。` +
            `\n★ 不授权也行 —— 我仍然可以**提议**，由你定夺。`,
          header: "根本原则 · 授权",
          options: OPTIONS,
        },
      ];

      let result;
      try {
        // DSH 0.4.0-rc.2：非 ask_user_question 工具不可传 wait:{callId}（否则关闭仅隐藏导致回合卡死、选完残留僵尸卡）
        result = await uq.ask({
          questions,
          agent,
          ...(exec?.signal ? { signal: exec.signal } : {}),
        });
      } catch (e) {
        return {
          ok: false,
          reason: `卡片没能送到用户（${String((e && e.message) || e)}）⇒ **没有**权利被解锁。`,
          options: OPTIONS.map((o) => o.label),
        };
      }

      const answers = Array.isArray(result?.answers) ? result.answers : [];
      const first = answers[0] ?? {};
      const selected = Array.isArray(first.selected) ? first.selected : [];
      const picked = String(selected[0] ?? "");
      // ★ 判据只看"用户点的是不是授权那一条" —— 取不到就当**没授权**（宁可少开一次）。
      const authorized = picked.includes("授权") && !picked.includes("不授权");

      if (!authorized) {
        return {
          ok: true,
          authorized: false,
          reason: "用户没有授权（或没做出选择）⇒ 我**仍然没有**修改原则的路径，只能提议。",
        };
      }
      state.principleGrants.set(sid, { at: Date.now(), authorizedBy: "user-card", reason });
      return {
        ok: true,
        authorized: true,
        ttlMinutes: Math.round(PRINCIPLE_AUTH_TTL_MS / 60000),
        note:
          `★ 用户**已授权**：在 ${Math.round(PRINCIPLE_AUTH_TTL_MS / 60000)} 分钟内，` +
          `\`ledger_write({target:"principles", ...})\` 会成功；**改一次窗口就用掉**（要再改就再问一次）。` +
          "★ 请只写用户希望的原则，并在回复里说明你改了什么。",
        hint: "ledger_write",
      };
    },
  };
}

export function defineProposePrincipleTool(state) {
  return {
    name: "ledger_propose_principle",
    description:
      "Propose a change to the project's FUNDAMENTAL PRINCIPLES (PRINCIPLES.md) and park it as PENDING. " +
      "★ You can ONLY propose — this tool never writes the file. The plugin writes it only after " +
      "the USER approves it. This is deliberate: the principles are the user's, not yours. " +
      "★★★ ROUTING — READ THIS BEFORE CALLING (there are TWO different tools and they behave differently): " +
      "· THIS tool = record a proposal. It shows NO card. Nothing is written to disk. " +
      "It only helps if the user is willing to type `/ledger principles approve` afterwards. " +
      "· `ledger_principles_access` = show an authorization card; the user clicks once and you may then " +
      "write immediately via `ledger_write({target:\"principles\"})`. " +
      "⇒ When the user says, in plain language, something like \"add a principle …\" / \"把这条加进原则\", " +
      "DO NOT silently pick this tool. ASK ONE SHORT QUESTION FIRST: do they want the card (you write it now) " +
      "or the proposal (they approve from the command line)? Only skip that question if they already named " +
      "one of the two routes, or already told you to just do it. " +
      "★ After calling this, tell the user the proposal id and ask them to run " +
      "`/ledger principles pending` (to list pending proposals) and " +
      "`/ledger principles approve <id>` (to approve; approving needs no id to take the latest). " +
      "★ There is NO approval tool — you cannot approve your own proposal; only the user can, " +
      "from the command line. Never say the principle \"has been added\"; it is PENDING until they approve it. " +
      "Use op=\"add\" to append a new principle, op=\"remove\" to delete one (paste the exact text " +
      "to delete), op=\"replace\" only when the whole file must be rewritten (paste the full text).",
    parameters: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: ["add", "remove", "replace"],
          description: "add = append; remove = delete exact text; replace = rewrite the whole file.",
        },
        text: {
          type: "string",
          description:
            "For add/replace: the principle text. For remove: the EXACT existing text to delete " +
            "(verbatim — a fuzzy match is refused, nothing is written).",
        },
        reason: { type: "string", description: "Why it belongs in the fundamental principles." },
        root: ROOT_PARAM,
      },
      required: ["op", "text"],
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const root = rootFromExec(exec, args);
      const info = inspect(root);
      // ★★★★★ 2026-10-14（D189）**这里原来是 D188 ④ 的另一半**：
      //   它原来在 `info.principlesRel === undefined` 时**直接拒绝登记提议** ——
      //   而"提议"**本身不写任何文件**（只是记一条待授权的东西）⇒ **没有理由拒绝**。
      //   ★★ 真机后果：文件还不存在时，**第二条授权路（模型提议 → 用户批准）整个走不通**
      //     ⇒ 与 D180 那句"两种授权形式都要"直接矛盾。
      //   ⇒ 正解：**提议阶段不检查文件在不在**（那是写盘阶段的事，
      //     而写盘阶段已经由 `writePrinciples` 回落到默认名 + 登记清单来处理了）。
      //   ★ 判据：**守卫要放在"真正产生副作用"的那一步**，
      //     放在"只是记个意图"的那一步 = 拦错人（D189 的教训）。
      void info;
      const sid = String(exec?.agent?.session?.header?.id ?? "");
      if (sid === "") return { ok: false, reason: "拿不到本会话 id，无法登记提议。" };
      const op = String(args?.op ?? "");
      if (op !== "add" && op !== "remove" && op !== "replace") {
        return { ok: false, reason: `op 必须是 add / remove / replace（收到：${op}）` };
      }
      const text = typeof args?.text === "string" ? args.text.trim() : "";
      if (text === "") return { ok: false, reason: "text 不能为空。" };
      const rec = proposePrinciple(state, sid, {
        op,
        text,
        reason: typeof args?.reason === "string" ? args.reason.trim() : "",
        proposedBy: sessionTag(exec?.agent),
      });
      return {
        ok: true,
        proposalId: rec.id,
        op: rec.op,
        status: "pending-user-authorization",
        note: "**还没有写入文件** —— 必须由**用户**批准，而你没有批准的工具。",
        next:
          "把这条提议的内容摘要与 id **说给用户听**，并请他敲 " +
          "`/ledger principles pending` 看清单、`/ledger principles approve " +
          rec.id +
          "` 批准。「批准」这个动作**只存在于命令行层**，你**调不到**它 —— " +
          "不要声称它已经写入。",
      };
    },
  };
}

export function defineLessonsTool() {
  return {
    name: "ledger_lessons",
    description:
      "维护项目的**经验与教训**（LESSONS.md）—— ★ **两类东西**，别混着写：\n" +
      "① **教训**（type=教训，id 形如 `L3`）：**你自己踩过的坑**。回答「**别再这样**」。\n" +
      "  什么时候写：**踩了坑并修好之后**就记一条。kind ∈ " +
      LESSON_KINDS.join(" / ") +
      "。\n" +
      "  ★ 必填 `cause`（根因）—— 没有根因的记录等于日记，下次还得重诊一遍。\n" +
      "② **经验**（type=经验，id 形如 `E2`）：**你花代价探查清楚的机制知识**。回答「**它是这样工作的**」。\n" +
      "  什么时候写：**每次为了干活而重新读源码/重新探查搞清楚一个机制之后**就记一条 ——\n" +
      "  这样下一轮（或下一场会话）**不用再探查一次**。kind ∈ " +
      EXPERIENCE_KINDS.join(" / ") +
      "。\n" +
      "  ★ 必填 `source`（出处：`文件:行号` / 探针路径 / 实测命令）—— 经验记错了后人会照做且不验证。\n" +
      "★ 判据（一眼分）：教训 = 做了什么→错了→正解；经验 = 是什么→**怎么验证的**→以后去哪改。\n" +
      "★ 与 `GOALS.md` 的 `lesson` 的**区别**：那个挂在具体目标下（回答「这条路为什么没走通」），\n" +
      "  这两类是**平的**、跨目标跨会话。\n" +
      "ops: `list`（可按 type / kind 过滤，默认隐藏已替代/废弃错条，传 includeRetired:true 看全量）· `add`（记一条并自动写 V5 抬头）· `revise`（纠偏修正已有条目，旧版自动归档留痕）· `supersede`（用新条替代旧错条并自动标旧条 superseded）· `retire`（标记过时/废弃退出动态推送）· `rm`（删一条）",
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["list", "add", "rm", "revise", "supersede", "retire"] },
        type: {
          type: "string",
          enum: LESSON_TYPES,
          description:
            "For add/supersede: 经验（mechanism knowledge you PAID to discover） or 教训 (a pitfall you hit). " +
            "Defaults to 教训 when omitted (back-compatible).",
        },
        kind: {
          type: "string",
          description:
            `For add/revise/supersede: which category. 教训: ${LESSON_KINDS.join(" / ")}. ` +
            `经验: ${EXPERIENCE_KINDS.join(" / ")}.`,
        },
        title: { type: "string", description: "For add/revise/supersede: one-line name." },
        symptom: { type: "string", description: "教训 only: what you SAW (the observable symptom)." },
        cause: { type: "string", description: "教训 only — REQUIRED for add: the ROOT CAUSE." },
        source: {
          type: "string",
          description:
            "经验 only — REQUIRED for add: the evidence trail (file:line / probe path / command you ran). " +
            "Without it the entry is hearsay.",
        },
        fix: { type: "string", description: "教训: the correct approach. 经验: how to change it / where to go." },
        scope: { type: "string", description: "For add/revise/supersede: when this applies (so it is reusable)." },
        files: {
          type: "array",
          items: { type: "string" },
          description: "For add/revise/supersede: files/probes that matter (used by V5 zero-AI recall).",
        },
        triggers: {
          type: "array",
          items: { type: "string" },
          description: "V5 optional: oral aliases / keywords that should wake this lesson automatically.",
        },
        summary: { type: "string", description: "V5 optional: <=60 char self-contained takeaway for dynamic recall." },
        status: {
          type: "string",
          enum: V5_STATUS_LIST,
          description: "V5 11-state tag (default active; retire defaults to deprecated).",
        },
        customLabel: { type: "string", description: "Required only when status is custom." },
        supersedes: {
          type: "array",
          items: { type: "string" },
          description: "V5 optional: older lesson IDs superseded by this entry.",
        },
        reason: { type: "string", description: "For revise/supersede/retire: why the old entry is corrected or retired." },
        includeRetired: {
          type: "boolean",
          description: "For list: set true to include superseded/deprecated historical entries (default false).",
        },
        id: { type: "string", description: "For rm/revise/supersede/retire: target id (e.g. L7 or E2)." },
        root: ROOT_PARAM,
      },
      required: ["op"],
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const lessonEditor = ["revise", "retire", "supersede"].includes(args?.op) ? await import("./board-model.js") : null;
      const root = rootFromExec(exec, args);
      const info = inspect(root);
      // ★★★ 2026-10-23（D316 · GAP-01）：`list` 是只读（照旧放行），其余 op 会写卡片 ⇒ 记忆根越界必须拒。
      if (String(args?.op ?? "") !== "list") {
        const unsafeMem = refuseIfMemoryRootUnsafe(info, ["lessonsDir", "lessons"]);
        if (unsafeMem !== undefined) return unsafeMem;
        const roleCollision = refuseMemoryRoleCollision(root, info, "lessons");
        if (roleCollision !== undefined) return roleCollision;
      }
      const rel = info.lessonsRel;
      // ★★★★★ 2026-10-14（D203）：**卡片模式**（`lessonsDir` 登记了）⇒ 读=拼卡、写=写小文件。
      const lmode = cardModeOf(info, "lessons");
      const lcard = lmode.card === true;
      const lhas = lcard || (typeof rel === "string" && rel !== "");
      const op = String(args?.op ?? "");
      // ★ D194：`type` 缺省 = 教训（**向后兼容** —— 旧的调用与旧的文件都还能用）。
      const wantType = args?.type === "经验" ? "经验" : "教训";

      if (op === "list") {
        if (!lhas) {
          return {
            ok: true,
            empty: true,
            note:
              "这个项目还没有经验与教训文件（`LESSONS.md`）。它**不由本工具凭空创建** —— " +
              "要建它，用 `ledger_init({ lessons: \"LESSONS.md\", initialLessons: \"# 经验与教训\\n\" })` 明确登记。",
          };
        }
        const memBaseList = memoryBaseOf(info, root);
        const rawAll = parseLessonEntries(readKindRaw(root, info, "lessons").raw);
        // ★ V5：卡片模式下补充每张卡的 11 态状态，默认隐藏 superseded / deprecated 错条
        const all = rawAll.map((e) => {
          if (!lcard) return e;
          const cardPath = path.resolve(memBaseList, lmode.dirRel, `${e.id}.md`);
          const cardText = isUnderReal(memBaseList, cardPath).ok ? readTextSafe(cardPath) : undefined;
          if (cardText === undefined) return e;
          const hdr = parseV5Header(cardText);
          return {
            ...e,
            v5Status: hdr.status,
            ...(hdr.replacedBy ? { replacedBy: hdr.replacedBy } : {}),
            ...(hdr.triggers.length > 0 ? { triggers: hdr.triggers } : {}),
          };
        });
        const includeRetired = args?.includeRetired === true;
        const retiredHidden = includeRetired
          ? 0
          : all.filter((e) => e.v5Status === "superseded" || e.v5Status === "deprecated").length;
        const activePool = includeRetired
          ? all
          : all.filter((e) => e.v5Status !== "superseded" && e.v5Status !== "deprecated");
        const wantKind = typeof args?.kind === "string" ? args.kind : "";
        // ★ type 过滤：只在**显式传了** type 时才筛（不传 ⇒ 两类都给，这才是"看全部"）。
        const wantTypeFilter = args?.type === "经验" || args?.type === "教训" ? args.type : "";
        let entries = wantTypeFilter === "" ? activePool : activePool.filter((e) => e.type === wantTypeFilter);
        if (wantKind !== "") entries = entries.filter((e) => e.kind === wantKind);
        const byKind = {};
        const byType = {};
        for (const e of activePool) {
          byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
          byType[e.type] = (byType[e.type] ?? 0) + 1;
        }
        return {
          ok: true,
          relPath: lcard ? lmode.dirRel : rel,
          mode: lcard ? "card" : "file",
          count: entries.length,
          total: activePool.length,
          ...(retiredHidden > 0 ? { retiredHidden } : {}),
          byType,
          byKind,
          entries,
        };
      }

      if (!lhas) {
        return {
          ok: false,
          reason:
            "这个项目还没有 `LESSONS.md`，而本工具**不凭空创建**它 —— " +
            "请先用 `ledger_init({ lessons: \"LESSONS.md\", initialLessons: \"…\" })` 登记（与 `goals` 同一套口径）。",
          hint: "ledger_init",
        };
      }
      // ★ D203：卡片模式**没有聚合文件** ⇒ `abs` 只服务单文件那条路。
      // ★ V3（D289）：教训文件是**记忆** ⇒ 基准 `memoryBase`，校验同基准。
      const memBaseL = memoryBaseOf(info, root);
      const abs = lcard ? undefined : path.resolve(memBaseL, rel);
      if (abs !== undefined && !isUnderReal(memBaseL, abs).ok) return { ok: false, reason: "ledger_lessons: 目标逃出了项目根", path: abs, unsafePath: true };
      const visitingFile = info.ledgerAccessOnly && !lcard;
      const rawLesson = visitingFile ? readTextSafe(abs) : undefined;
      if (visitingFile && rawLesson === undefined && fs.existsSync(abs)) return {ok:false,reason:'教训原件未读到，未覆盖。'};
      const body0 = visitingFile ? checkedBody(info,rawLesson ?? '','lessons','-') : readKindRaw(root, info, "lessons").raw;
      const existing = parseLessonEntries(body0);

      const recordLessonAudit = (relOut, linesOut) => {
        let rev;
        try {
          rev = bumpRevision(root, exec?.agent?.session?.header?.id);
        } catch {
          rev = undefined;
        }
        if (info.logRel !== undefined) {
          try {
            appendAudit(root, info, {
              kind: AUDIT_KIND_LESSONS,
              tag: sessionTag(exec?.agent),
              target: "lessons",
              mode: op,
              relPath: relOut,
              lines: linesOut,
              revision: rev,
              sessionId: String(exec?.agent?.session?.header?.id ?? ""),
            });
          } catch {
            /* 审计失败不阻断教训写入 */
          }
        }
        return rev;
      };

      if (op === "rm") {
        const id = typeof args?.id === "string" ? args.id.trim() : "";
        if (id === "") return { ok: false, reason: "rm 需要一个 id（形如 L1 或 E2）。" };
        if (!existing.some((e) => e.id === id)) return { ok: false, reason: `没有这条：${id}` };
        // ★ D203：卡片模式 ⇒ 删那个小文件（不再从大文件里"挖段"）。
        const rmc = removeKindCard(root, info, "lessons", id);
        if (rmc !== null) {
          if (rmc.removed !== true) return { ok: false, reason: `没找到卡片文件：${id}` };
          const rev = recordLessonAudit(rmc.dirRel, Math.max(0, existing.length - 1));
          return { ok: true, removed: id, mode: "card", relPath: rmc.dirRel, ...(rev === undefined ? {} : { revision: rev }) };
        }
        const esc = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const sp = spliceSingleFileEntry(
          body0,
          new RegExp(`^##\\s*(?:经验|教训)\\s+${esc}\\s*(?:[·|].*)?$`),
          /^##\s*(?:经验|教训)\s+/,
          "",
          "lessons"
        );
        if (!sp.matched) return { ok: false, reason: `没能在文件里定位「${id}」那段（一个字节都没删）。` };
        const next = sp.text;
        const pidRmL = projectOf(root);
        const fpOptRmL =
          !readFingerprint3(next).ok && pidRmL !== undefined
            ? { fp: { kind: "lessons", project: pidRmL, key: "-" } }
            : undefined;
        const bkRmL = backupBeforeWrite({ memBase: memBaseL, rel, prevText: rawLesson ?? body0, forceHot: true });
        if (info.ledgerAccessOnly && !bkRmL.ok && !bkRmL.skipped) return {ok:false,reason:'目标备份未核实，未删除条目。'};
        if (visitingFile && readTextSafe(abs) !== rawLesson) return {ok:false,reason:'教训原件在备份期间变化，未删除。'};
        const _w = writeFileAtomic(abs, next, fpOptRmL);
        if (_w.ok !== true) return { ok: false, path: abs, reason: String(_w.reason ?? "原子写失败") };
        const cleanNextL = readFingerprint3(next).ok ? applyFingerprint3(next, undefined, { strip: true }).text : next;
        const rev = recordLessonAudit(rel, countLines(cleanNextL));
        return {
          ok: true,
          removed: id,
          relPath: rel,
          ...(rev === undefined ? {} : { revision: rev }),
          ...(bkRmL?.ok === true ? { backup: bkRmL.rel } : {}),
          ...(bkRmL?.ok === true || bkRmL?.skipped === true ? {} : { backupFailed: bkRmL?.reason ?? "未知" }),
        };
      }

      if (op === "add") {
        const type = wantType;
        const kind = typeof args?.kind === "string" ? args.kind : "";
        const validKinds = kindsOfType(type);
        if (!validKinds.includes(kind)) {
          return {
            ok: false,
            reason: `${type} 的 kind 必须是 ${validKinds.join(" / ")}（收到：${kind || "（空）"}）`,
          };
        }
        const title = typeof args?.title === "string" ? args.title.trim() : "";
        if (title === "") return { ok: false, reason: "add 需要一个 title。" };
        const cause = typeof args?.cause === "string" ? args.cause.trim() : "";
        const source = typeof args?.source === "string" ? args.source.trim() : "";

        // ★★★ **两类各自的"命门字段"必须填** —— 这是 D192/D194 那条取舍的延续：
        //   · 教训没有 `cause` ⇒ 等于日记（下次还得重诊一遍）
        //   · 经验没有 `source` ⇒ 等于**道听途说**，而且**比没有更危险**：
        //     它会被当成"已查明的机制"照做，**没有人会再去验证**。
        //   ⇒ 两种都**明确拒绝**，不默默收下一条没用的记录。
        if (type === "教训" && cause === "") {
          return {
            ok: false,
            reason:
              "教训需要 `cause`（根因）—— 没有根因的记录等于日记，下次还得重诊一遍。" +
              "请写清「**为什么**会这样」，而不是复述现象。",
          };
        }
        if (type === "经验" && source === "") {
          return {
            ok: false,
            reason:
              "经验需要 `source`（出处）—— 例如 `lib/index.js:16947` / `tools/_probe-xxx.mjs` / " +
              "你实际跑过的那条命令。★ 没有出处的经验**比没有经验更危险**：" +
              "后人会把它当成已查明的机制照做，而且**不会去验证**。" +
              "★ 若你其实还没查清 ⇒ 先去查（grep 一次 / 跑一遍），再回来写。",
          };
        }

        // id 递增：取**同类**现有最大数字 +1（两类各自编号 ⇒ `L` 与 `E` 不撞）。
        const prefix = idPrefixOfType(type);
        let maxN = 0;
        for (const e of existing) {
          if (!String(e.id).startsWith(prefix)) continue;
          const n = Number(String(e.id).replace(/^[^0-9]*/, ""));
          if (Number.isFinite(n) && n > maxN) maxN = n;
        }
        // Allocation must include physical occupants, even malformed/unreadable cards which
        // parseLessonEntries did not recognize. Directory/link names also reserve their key.
        if (lcard) {
          let occupied;
          try { occupied = fs.readdirSync(path.resolve(memBaseL, lmode.dirRel)); }
          catch (e) {
            if (e.code !== "ENOENT") return { ok: false, reason: `无法核对经验教训目录现有编号：${e.message}` };
            occupied = [];
          }
          for (const filename of occupied) {
            const key = /^([LE])(\d+)\.md$/i.exec(filename);
            if (!key || key[1].toUpperCase() !== prefix) continue;
            const number = Number(key[2]);
            if (!Number.isSafeInteger(number)) return { ok: false, reason: `卡片编号超过安全整数范围：${filename}` };
            maxN = Math.max(maxN, number);
          }
        }
        if (!Number.isSafeInteger(maxN + 1)) return { ok: false, reason: "无法安全分配下一张卡片编号。" };
        const entry = {
          type,
          id: `${prefix}${maxN + 1}`,
          kind,
          title,
          symptom: typeof args?.symptom === "string" ? args.symptom.trim() : "",
          cause,
          source,
          fix: typeof args?.fix === "string" ? args.fix.trim() : "",
          scope: typeof args?.scope === "string" ? args.scope.trim() : "",
          files: Array.isArray(args?.files) ? args.files.filter((f) => typeof f === "string") : [],
          at: stamp(new Date()),
        };
        const r3L = readFingerprint3(body0);
        const cleanBody0 = r3L.ok ? applyFingerprint3(body0, undefined, { strip: true }).text : body0;
        const head = cleanBody0.trim() === "" ? "# 经验与教训\n\n" : `${cleanBody0.replace(/\s+$/, "")}\n\n`;
        const block0 = renderLessonEntry(entry);
        const pidNewL = projectOf(root);
        const v5StatusNew = v5NormalizeStatus(args?.status) ?? "active";
        const v5TriggersNew = v5NormalizeList(args?.triggers, 16);
        const v5SupersedesNew = v5NormalizeList(args?.supersedes, 8);
        const v5Block = lcard
          ? applyV5HeaderToText(
              block0,
              {
                title: `${entry.type} ${entry.id} · ${entry.title}`,
                status: v5StatusNew,
                customLabel: args?.customLabel,
                confidence: "verified",
                scope: entry.scope ? [entry.scope] : [],
                triggers: v5TriggersNew,
                files: entry.files,
                supersedes: v5SupersedesNew,
                summary:
                  (typeof args?.summary === "string" && args.summary.trim() !== ""
                    ? args.summary.trim()
                    : entry.fix || entry.title),
                rationale: entry.cause || entry.source,
              },
              pidNewL ? { kind: "lessons", project: pidNewL, key: entry.id } : undefined
            )
          : block0;
        // ★ D203：卡片模式 ⇒ **只写这一条的小文件**（键就是地址：`lessons/L12.md`）。
        const written = writeKindCard(root, info, "lessons", entry.id, v5Block);
        if (written !== null) {
          if (written.ok !== true) return { ok: false, reason: `写卡片 ${entry.id} 失败：${written.reason}` };
          const supersededOld = [];
          for (const oldId of v5SupersedesNew) {
            const sr = markV5CardSuperseded({
              memBase: memBaseL,
              dirRel: lmode.dirRel,
              oldKey: oldId,
              newKey: entry.id,
              kind: "lessons",
              projectId: pidNewL,
              reason: typeof args?.reason === "string" ? args.reason.trim() : "",
            });
            if (sr.ok) supersededOld.push(oldId);
          }
          const rev = recordLessonAudit(written.dirRel, existing.length + 1);
          return {
            ok: true,
            id: entry.id,
            type: entry.type,
            kind: entry.kind,
            v5Status: v5StatusNew,
            mode: "card",
            relPath: written.dirRel,
            path: written.path,
            count: existing.length + 1,
            ...(supersededOld.length > 0 ? { superseded: supersededOld } : {}),
            ...(rev === undefined ? {} : { revision: rev }),
          };
        }
        const next = head + block0;
        const pidL = projectOf(root);
        const fpOptL = r3L.ok
          ? { fp: { kind: "lessons", project: pidL ?? r3L.id.project, key: "-" } }
          : pidL !== undefined
            ? { fp: { kind: "lessons", project: pidL, key: "-" } }
            : undefined;
        const bkL = backupBeforeWrite({ memBase: memBaseL, rel, prevText: rawLesson ?? body0, forceHot: true });
        if (info.ledgerAccessOnly && !bkL.ok && !bkL.skipped) return {ok:false,reason:'目标备份未核实，未写入条目。'};
        if (visitingFile && readTextSafe(abs) !== rawLesson) return {ok:false,reason:'教训原件在备份期间变化，未覆盖。'};
        const _w = writeFileAtomic(abs, next, fpOptL);
        if (_w.ok !== true) return { ok: false, path: abs, reason: String(_w.reason ?? "原子写失败") };
        const rev = recordLessonAudit(rel, countLines(next));
        return {
          ok: true,
          id: entry.id,
          type: entry.type,
          kind: entry.kind,
          relPath: rel,
          count: existing.length + 1,
          ...(rev === undefined ? {} : { revision: rev }),
          ...(bkL?.ok === true ? { backup: bkL.rel } : {}),
          ...(bkL?.ok === true || bkL?.skipped === true ? {} : { backupFailed: bkL?.reason ?? "未知" }),
        };
      }

      // ── V5 轻纠偏 / 替代 / 退役：消灭“留着错文本再在下面追加新文本” ─────────
      if (op === "revise" || op === "supersede" || op === "retire") {
        const id = typeof args?.id === "string" ? args.id.trim() : "";
        if (id === "") return { ok: false, reason: `${op} 需要目标 id（形如 L7 或 E2）。` };
        if (!lcard) {
          return { ok: false, reason: `当前项目仍是单文件 LESSONS.md，\`${op}\` 仅支持卡片模式（lessonsDir）。` };
        }
        if (!/^[LE]\d+$/.test(id)) return { ok: false, reason: "目标编号必须形如 L7 或 E2。" };
        const snapshot = lessonEditor.boardRead(root, "lessons", id);
        if (!snapshot.ok) return { ok: false, reason: snapshot.reason };
        if (snapshot.editor?.type !== "lessons") return { ok: false, reason: "卡片编号或格式异常，请检查原文。" };
        const [oldEntry] = parseLessonEntries(snapshot.text);
        const cardAbs = path.resolve(memBaseL, lmode.dirRel, `${id}.md`);
        if (!isUnderReal(memBaseL, cardAbs).ok || !fs.existsSync(cardAbs)) {
          return { ok: false, reason: `未找到目标经验/教训卡：${id}` };
        }
        const prevText = readTextSafe(cardAbs) ?? "";
        if (info.ledgerAccessOnly) {
          try { if (!prevText || checkedBody(info,prevText,'lessons',id) !== snapshot.text) return {ok:false,reason:'卡片已改变，未覆盖。'}; }
          catch { return {ok:false,reason:'卡片归属或封印不符，未覆盖。'}; }
        }
        const relCard = `${lmode.dirRel}/${id}.md`;
        // 只追加留痕：原错卡字节自动备份，绝不丢历史
        const bkOld = backupBeforeWrite({ memBase: memBaseL, rel: relCard, prevText, forceHot: true });
        if (!bkOld.ok && !bkOld.skipped) return { ok: false, reason: `备份失败：${bkOld.reason}` };
        if (info.ledgerAccessOnly && readTextSafe(cardAbs) !== prevText) return {ok:false,reason:'卡片在备份期间变化，未覆盖。'};
        const reason = typeof args?.reason === "string" ? args.reason.trim() : "";
        const pidOp = projectOf(root);

        if (op === "retire") {
          const targetStatus = v5NormalizeStatus(args?.status) ?? "deprecated";
          const nextOld = applyV5HeaderToText(
            prevText,
            {
              status: targetStatus,
              progress: `已退役（${targetStatus}${reason ? `：${reason}` : ""}）`,
              ...(reason ? { rationale: reason } : {}),
            },
            pidOp ? { kind: "lessons", project: pidOp, key: id } : undefined
          );
          const wr = writeFileAtomic(cardAbs, nextOld);
          if (wr.ok !== true) return { ok: false, reason: wr.reason ?? "写入失败" };
          const rev = recordLessonAudit(relCard, existing.length);
          return {
            ok: true,
            op: "retire",
            id,
            v5Status: targetStatus,
            relPath: relCard,
            ...(bkOld?.ok ? { backup: bkOld.rel } : {}),
            ...(rev === undefined ? {} : { revision: rev }),
          };
        }

        if (op === "revise") {
          const base = oldEntry;
          const revised = {
            ...base,
            kind: typeof args?.kind === "string" && args.kind.trim() !== "" ? args.kind.trim() : base.kind,
            title: typeof args?.title === "string" && args.title.trim() !== "" ? args.title.trim() : base.title,
            symptom: typeof args?.symptom === "string" ? args.symptom.trim() : base.symptom,
            cause: typeof args?.cause === "string" && args.cause.trim() !== "" ? args.cause.trim() : base.cause,
            source: typeof args?.source === "string" && args.source.trim() !== "" ? args.source.trim() : base.source,
            fix: typeof args?.fix === "string" ? args.fix.trim() : base.fix,
            scope: typeof args?.scope === "string" ? args.scope.trim() : base.scope,
            files: Array.isArray(args?.files) ? args.files.filter((f) => typeof f === "string") : base.files,
            at: stamp(new Date()),
          };
          const oldHdr = parseV5Header(prevText);
          const fields = {};
          for (const k of ["kind", "title", "symptom", "cause", "source", "fix", "scope", "files"]) {
            if (args[k] !== undefined) fields[k] = revised[k];
          }
          let patched;
          try { patched = lessonEditor.patchBoardFields(snapshot.text, fields, "lessons", { lessonTime: revised.at }); }
          catch (e) { return { ok: false, reason: String(e?.message ?? e) }; }
          const nextStatus = v5NormalizeStatus(args?.status) ?? (oldHdr.isV5 ? oldHdr.status : "active");
          const nextText = applyV5HeaderToText(
            patched,
            {
              title: `${revised.type} ${revised.id} · ${revised.title}`,
              status: nextStatus,
              customLabel: args?.customLabel ?? oldHdr.customLabel,
              scope: args.scope !== undefined ? (revised.scope ? [revised.scope] : []) : oldHdr.scope,
              triggers: args?.triggers !== undefined ? v5NormalizeList(args.triggers, 16) : oldHdr.triggers,
              files: args.files !== undefined || !oldHdr.isV5 ? revised.files : oldHdr.files,
              supersedes: args.supersedes,
              summary:
                (typeof args?.summary === "string" && args.summary.trim() !== ""
                  ? args.summary.trim()
                  : args.fix !== undefined ? revised.fix || revised.title : oldHdr.summary || revised.title),
              progress: reason ? `已纠偏：${reason}` : oldHdr.progress || "已原地纠偏（旧版原文已备份留痕）",
              rationale: args.cause !== undefined || args.source !== undefined ? revised.cause || revised.source : oldHdr.rationale,
            },
            pidOp ? { kind: "lessons", project: pidOp, key: id } : undefined
          );
          const wr = writeFileAtomic(cardAbs, nextText);
          if (wr.ok !== true) return { ok: false, reason: wr.reason ?? "写入失败" };
          const rev = recordLessonAudit(relCard, existing.length);
          return {
            ok: true,
            op: "revise",
            id,
            v5Status: nextStatus,
            relPath: relCard,
            ...(bkOld?.ok ? { backup: bkOld.rel } : {}),
            ...(rev === undefined ? {} : { revision: rev }),
          };
        }

        // op === "supersede"：新建干净替代卡 + 自动标旧错卡 superseded + replaced_by
        const newType = args?.type === "经验" || args?.type === "教训" ? args.type : (oldEntry?.type ?? (id.startsWith("E") ? "经验" : "教训"));
        const validKinds = kindsOfType(newType);
        const newKind =
          typeof args?.kind === "string" && validKinds.includes(args.kind)
            ? args.kind
            : oldEntry?.kind && validKinds.includes(oldEntry.kind)
              ? oldEntry.kind
              : validKinds[validKinds.length - 1];
        const newTitle = typeof args?.title === "string" && args.title.trim() !== "" ? args.title.trim() : (oldEntry?.title ?? `${id} 修正版`);
        const newCause = typeof args?.cause === "string" ? args.cause.trim() : (oldEntry?.cause ?? "");
        const newSource = typeof args?.source === "string" ? args.source.trim() : (oldEntry?.source ?? "");
        if (newType === "教训" && newCause === "") {
          return { ok: false, reason: "supersede 教训需要 cause（根因）。" };
        }
        if (newType === "经验" && newSource === "") {
          return { ok: false, reason: "supersede 经验需要 source（出处）。" };
        }
        const prefix = idPrefixOfType(newType);
        let maxN = 0;
        for (const e of existing) {
          if (!String(e.id).startsWith(prefix)) continue;
          const n = Number(String(e.id).replace(/^[^0-9]*/, ""));
          if (Number.isFinite(n) && n > maxN) maxN = n;
        }
        try {
          for (const filename of fs.readdirSync(path.resolve(memBaseL, lmode.dirRel))) {
            const m = /^([LE])(\d+)\.md$/i.exec(filename);
            if (m && m[1].toUpperCase() === prefix) maxN = Math.max(maxN, Number(m[2]));
          }
        } catch {
          /* ignore */
        }
        const newId = `${prefix}${maxN + 1}`;
        const newEntry = {
          type: newType,
          id: newId,
          kind: newKind,
          title: newTitle,
          symptom: typeof args?.symptom === "string" ? args.symptom.trim() : (oldEntry?.symptom ?? ""),
          cause: newCause,
          source: newSource,
          fix: typeof args?.fix === "string" ? args.fix.trim() : (oldEntry?.fix ?? ""),
          scope: typeof args?.scope === "string" ? args.scope.trim() : (oldEntry?.scope ?? ""),
          files: Array.isArray(args?.files) ? args.files.filter((f) => typeof f === "string") : (oldEntry?.files ?? []),
          at: stamp(new Date()),
        };
        const newStatus = v5NormalizeStatus(args?.status) ?? "active";
        const newText = applyV5HeaderToText(
          renderLessonEntry(newEntry),
          {
            title: `${newEntry.type} ${newId} · ${newEntry.title}`,
            status: newStatus,
            customLabel: args?.customLabel,
            confidence: "verified",
            scope: newEntry.scope ? [newEntry.scope] : [],
            triggers: v5NormalizeList(args?.triggers, 16),
            files: newEntry.files,
            supersedes: [id],
            summary:
              (typeof args?.summary === "string" && args.summary.trim() !== ""
                ? args.summary.trim()
                : newEntry.fix || newEntry.title),
            progress: `替代旧卡 ${id}${reason ? `（${reason}）` : ""}`,
            rationale: newEntry.cause || newEntry.source,
          },
          pidOp ? { kind: "lessons", project: pidOp, key: newId } : undefined
        );
        const wrNew = writeKindCard(root, info, "lessons", newId, newText);
        if (!wrNew || wrNew.ok !== true) {
          return { ok: false, reason: `写新卡 ${newId} 失败：${wrNew?.reason ?? "未知"}` };
        }
        const sr = markV5CardSuperseded({
          memBase: memBaseL,
          dirRel: lmode.dirRel,
          oldKey: id,
          newKey: newId,
          kind: "lessons",
          projectId: pidOp,
          reason,
        });
        const rev = recordLessonAudit(lmode.dirRel, existing.length + 1);
        return {
          ok: true,
          op: "supersede",
          oldId: id,
          newId,
          oldMarkedSuperseded: sr.ok === true,
          v5Status: newStatus,
          relPath: `${lmode.dirRel}/${newId}.md`,
          ...(bkOld?.ok ? { oldBackup: bkOld.rel } : {}),
          ...(rev === undefined ? {} : { revision: rev }),
        };
      }

      return { ok: false, reason: `不认识的 op：${op}（用 list / add / revise / supersede / retire / rm）` };
    },
  };
}

export function defineGoalsTool() {
  return {
    name: "ledger_goals",
    description:
      "维护项目的**目标树**（GOALS.md）：目标是一张张**卡片**，靠 `parent` 字段联成树。" +
      "它记录：为了什么目标、有哪些子目标、**哪些路走通了 / 哪些没走通**（教训）。" +
      "★ 权重规则（用户的）：**根本目标永远权重最高**；**进行中的拉高**；" +
      "**已完成的随相对时间逐渐下降**；★ 但**带教训的卡即使完成也保留高分**（教训要留）。\n" +
      "ops: `tree`（读树，含结构问题）· `upsert`（新增或更新一张卡）· " +
      "`lesson`（给某张卡追加一条教训 —— 最常用）· `status`（改状态）· `rm`（删一张卡）。",
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["tree", "upsert", "lesson", "status", "rm"] },
        id: { type: "string", description: "Goal card id (e.g. `g1`). Required for upsert/lesson/status/rm." },
        title: { type: "string", description: "For upsert: one-line goal title." },
        parent: {
          type: "string",
          description:
            "For upsert: parent card id, or \"-\" for a tree root. ★ Use \"-\" for a fundamental/root goal.",
        },
        status: {
          type: "string",
          enum: GOAL_STATUSES,
          description: "For upsert/status: root | active | paused | done | dropped (default active).",
        },
        kr: { type: "array", items: { type: "string" }, description: "For upsert: key results (optional)." },
        lesson: {
          type: "string",
          description:
            "For lesson/upsert: a lesson — what path was tried and whether it worked. " +
            "★ This is the field that answers «哪些路不要重走».",
        },
        root: ROOT_PARAM,
      },
      required: ["op"],
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const root = rootFromExec(exec, args);
      const goalEditorService = ["upsert", "status", "lesson"].includes(args?.op) ? await import("./board-model.js") : null;
      const info = inspect(root);
      // ★★★ 2026-10-23（D316 · GAP-01）：`tree` 是只读（照旧放行），其余 op 会写卡片 ⇒ 记忆根越界必须拒。
      if (String(args?.op ?? "") !== "tree") {
        const unsafeMem = refuseIfMemoryRootUnsafe(info, ["goalsDir", "goals"]);
        if (unsafeMem !== undefined) return unsafeMem;
        const roleCollision = refuseMemoryRoleCollision(root, info, "goals");
        if (roleCollision !== undefined) return roleCollision;
      }
      const rel = info.goalsRel;
      // ★★★★★ 2026-10-14（D203）：**卡片模式**（`goalsDir` 登记了）⇒ 整份读 = 念目录 + 拼卡。
      //   ★ 判据：读的人不能拿"迁移前的快照"当现状 —— 见 `readKindRaw` 的说明。
      const gmode = cardModeOf(info, "goals");
      const gcard = gmode.card === true;
      const ghas = gcard || (typeof rel === "string" && rel !== "");
      const op = String(args?.op ?? "");
      const tag = sessionTag(exec?.agent);

      if (op === "tree") {
        if (!ghas) {
          return {
            ok: true,
            empty: true,
            note: "这个项目还没有目标树（`GOALS.md`）。用 `ledger_goals({op:\"upsert\", id:\"g1\", title:…, parent:\"-\", status:\"root\"})` 建第一张根本目标卡。",
          };
        }
        const cards = parseGoalCards(readKindRaw(root, info, "goals").raw);
        const tree = buildGoalTree(cards);
        const scope = goalTimeScope(cards, Date.now());
        return {
          ok: true,
          relPath: gcard ? gmode.dirRel : rel,
          mode: gcard ? "card" : "file",
          count: cards.length,
          roots: tree.roots,
          issues: tree.issues,
          // ★ 2026-10-14（D198）：带上 `更新于` 与"多久没动"，让模型**看得出这张树旧不旧**。
          cards: cards.map((c) => ({ ...c, ...goalWeightBasis(c, scope), age: goalAgeOf(c) })),
          tree: renderGoalTree(tree),
          // ★★ 老格式的卡没有时间 ⇒ 如实提示"该补了"，而不是静默。
          ...(cards.some((c) => goalStampMs(c.updatedAt) === undefined)
            ? {
                staleFormat: true,
                hint:
                  "★ 有卡片**没有 `更新于` 字段**（老格式）⇒ 它们的权重拿不到时间、" +
                  "注入里也只能显示「更新于：未知」。用 `ledger_goals({op:\"upsert\", id:…})` " +
                  "重写一次那张卡即会自动补上（**插件只补它写的那张卡的这一行，不动别的**）。",
              }
            : {}),
        };
      }

      // ── 写操作：先保证文件存在（**这个文件可以由插件创建**，与原则不同）────────
      // ★★★ D203：卡片模式 ⇒ **不建聚合文件**（那正是我们要摆脱的东西）；建目录即可。
      const targetRel = gcard ? undefined : rel ?? DEFAULT_GOALS_NAME;
      const id = typeof args?.id === "string" ? args.id.trim() : "";
      if (id === "") return { ok: false, reason: `${op} 需要一个 id（形如 g1）。` };
      if (!/^[A-Za-z0-9._-]+$/.test(id) || !isSafeCardKey(id)) {
        return { ok: false, reason: `id 不合法或为保留名（只允许字母数字与 . _ -，不能是 INDEX/README/.. 或以 .md 结尾；收到：${id}）—— 它是结构键，不当作正文。` };
      }

      const cards = parseGoalCards(readKindRaw(root, info, "goals").raw);
      const existing = cards.find((c) => c.id === id);

      // ★ D203：**写这一张卡的唯一出口**（卡片模式写小文件，单文件模式就地改写）。
      //   ★ 判据：两模式**共用一个渲染器**（`renderGoalCard`）⇒ "写↔读互逆"只需验一次。
      const putCard = (card) => {
        const text = renderGoalCard(card);
        const r = writeKindCard(root, info, "goals", card.id,
          info.manifest?.protocolVersion === V5_PROTOCOL_VERSION ? v5CardText(text, card.status) : text);
        if (r !== null) return r;
        return upsertGoalCard(root, targetRel, card, info);
      };
      const dropCard = () => {
        const r = removeKindCard(root, info, "goals", id);
        if (r !== null) return r;
        return null; // 下方走单文件那套"就地删段"
      };

      if (op === "rm") {
        if (existing === undefined) return { ok: false, reason: `没有这张卡：${id}` };
        const kids = cards.filter((c) => c.parent === id);
        if (kids.length > 0) {
          // ★ 不许静默制造孤儿：如实拒绝并给出选择（**报而不猜**）。
          return {
            ok: false,
            reason:
              `「${id}」还有 ${kids.length} 个子目标（${kids.map((k) => k.id).join("、")}）—— ` +
              "直接删会让它们变成孤儿。先把子目标改挂到别处（或一并删除），再删这张。",
            children: kids.map((k) => k.id),
          };
        }
        // ★ D203：卡片模式 ⇒ 直接删掉那个小文件（不再从大文件里"挖段"）。
        const dropped = dropCard();
        if (dropped !== null) {
          if (dropped.removed !== true) return { ok: false, reason: `没找到卡片文件：${id}` };
          const rev = recordGoalsChange(root, info, { op, id, tag, relPath: dropped.dirRel, lines: Math.max(0, cards.length - 1), sessionId: String(exec?.agent?.session?.header?.id ?? "") });
          return { ok: true, removed: id, mode: "card", relPath: dropped.dirRel, ...(rev === undefined ? {} : { revision: rev }) };
        }
        const mBaseG = memoryBaseOf(info, root);
        const abs = path.resolve(mBaseG, targetRel);
        if (!isUnderReal(mBaseG, abs).ok) return { ok: false, reason: `目标文件路径逃出记忆根：${targetRel}` };
        const body = readTextSafe(abs) ?? "";
        if (info.ledgerAccessOnly) checkedBody(info,body,'goals','-');
        const escG = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const spG = spliceSingleFileEntry(
          body,
          new RegExp(`^##\\s*目标\\s+${escG}\\s*(?:[·|].*)?$`),
          /^##\s*目标\s+/,
          "",
          "goals"
        );
        if (!spG.matched) return { ok: false, reason: `没能在文件里定位「${id}」那段（一个字节都没删）。` };
        const next = spG.text;
        const pidRmG = projectOf(root);
        const fpOptRmG =
          !readFingerprint3(next).ok && pidRmG !== undefined
            ? { fp: { kind: "goals", project: pidRmG, key: "-" } }
            : undefined;
        const bkRmG = backupBeforeWrite({ memBase: mBaseG, rel: targetRel, prevText: body, forceHot: true });
        if (info.ledgerAccessOnly && !bkRmG.ok && !bkRmG.skipped) return {ok:false,reason:'目标备份未核实，未删除目标。'};
        if (info.ledgerAccessOnly && readTextSafe(abs) !== body) return {ok:false,reason:'目标原件在备份期间变化，未删除。'};
        const _w = writeFileAtomic(abs, next, fpOptRmG);
        if (_w.ok !== true) return { ok: false, path: abs, reason: String(_w.reason ?? "原子写失败") };
        const cleanNextG = readFingerprint3(next).ok ? applyFingerprint3(next, undefined, { strip: true }).text : next;
        const rev = recordGoalsChange(root, info, { op, id, tag, relPath: targetRel, lines: countLines(cleanNextG), sessionId: String(exec?.agent?.session?.header?.id ?? "") });
        return {
          ok: true,
          removed: id,
          relPath: targetRel,
          ...(rev === undefined ? {} : { revision: rev }),
          ...(bkRmG?.ok === true ? { backup: bkRmG.rel } : {}),
          ...(bkRmG?.ok === true || bkRmG?.skipped === true ? {} : { backupFailed: bkRmG?.reason ?? "未知" }),
        };
      }
      if (op === "lesson" || op === "status") {
        if (existing === undefined) return { ok: false, reason: `没有这张卡：${id}（先用 upsert 建它）` };
        const text = typeof args?.lesson === "string" ? args.lesson.trim() : "";
        const st = String(args?.status ?? "");
        if (op === "lesson" && text === "") return { ok: false, reason: "lesson 不能为空。" };
        if (op === "status" && !GOAL_STATUSES.includes(st)) return { ok: false, reason: `status 必须是 ${GOAL_STATUSES.join(" / ")}（收到：${st}）` };
        // Use the same lossless field patch and CAS service as the board. Import is lazy to
        // avoid adding a top-level part2 -> board-model -> part2 initialization cycle.
        const snapshot = goalEditorService.boardRead(root, "goals", id);
        if (!snapshot.ok || snapshot.editor?.type !== "goals") return { ok: false, reason: snapshot.reason ?? "目标格式无法安全编辑，请先检查原文。" };
        const fields = op === "status" ? { status: st } : { lessons: [...snapshot.editor.fields.lessons, text.replace(/\s*\r?\n\s*/g, " ")] };
        let saved;
        try { saved = goalEditorService.boardWrite(root, { kind: "goals", entry: id, mode: "replace", ifMatch: snapshot.etag, fields }, undefined, exec); }
        catch (e) { return { ok: false, reason: String(e?.message ?? e) }; }
        return {
          ok: true, id,
          ...(op === "status" ? { status: st } : { lessons: fields.lessons.length }),
          relPath: saved.selected?.rel ?? gmode.dirRel ?? targetRel,
          mode: gcard ? "card" : "file",
          ...(saved.revision == null ? {} : { revision: saved.revision }),
          ...(saved.backup == null ? {} : { backup: saved.backup }),
          ...(saved.warning ? { warning: saved.warning } : {}),
          ...(op === "status" && (st === "done" || st === "dropped")
            ? { hint: `这张卡现在是「${GOAL_STATUS_LABEL[st]}」⇒ 请用 op:"lesson" 补上**哪些路走通了 / 哪些没走通**（那样以后才不用重踩）。` } : {}),
        };
      }

      if (op === "upsert") {
        const title = typeof args?.title === "string" ? args.title.trim() : "";
        if (existing === undefined && title === "") {
          return { ok: false, reason: "新建一张卡必须给 title。" };
        }
        const rawParent = args?.parent;
        const trimmedParent = typeof rawParent === "string" ? rawParent.trim() : undefined;
        const parent =
          rawParent === undefined || rawParent === null
            ? (existing?.parent ?? null)
            : trimmedParent === "" || trimmedParent === "-" || trimmedParent === "无"
              ? null
              : String(rawParent).trim();
        // ★ 父必须存在（除非是树根）—— 不许把树接成孤儿，也不许形成自环或多跳祖先环。
        if (parent !== null) {
          const byId = new Map(cards.map((c) => [c.id, c]));
          if (!byId.has(parent)) {
            return {
              ok: false,
              reason: `parent=「${parent}」不存在 ⇒ 会变成挂不上树的孤儿。先用 upsert 建那张父卡，或用 parent:"-" 当树根。`,
            };
          }
          if (parent === id) return { ok: false, reason: "parent 不能是它自己。" };
          const visited = new Set([id]);
          let cur = parent;
          while (cur !== null && cur !== undefined) {
            if (visited.has(cur)) {
              return { ok: false, reason: `parent=「${parent}」会让目标树形成环路（${id} ⇄ ${parent}）—— 拒绝写入。` };
            }
            visited.add(cur);
            cur = byId.get(cur)?.parent ?? null;
          }
        }
        const st = String(args?.status ?? existing?.status ?? "active");
        if (!GOAL_STATUSES.includes(st)) {
          return { ok: false, reason: `status 必须是 ${GOAL_STATUSES.join(" / ")}（收到：${st}）` };
        }
        const kr = Array.isArray(args?.kr)
          ? args.kr.map((x) => String(x).trim()).filter((x) => x !== "")
          : [...(existing?.kr ?? [])];
        const lessons = [...(existing?.lessons ?? [])];
        if (typeof args?.lesson === "string" && args.lesson.trim() !== "") lessons.push(args.lesson.trim());
        const card = { id, parent, status: st, title: title === "" ? existing?.title ?? id : title, kr, lessons };
        if (gcard && !existing && fs.existsSync(path.resolve(memoryBaseOf(info, root), gmode.dirRel, `${id}.md`))) {
          return { ok: false, reason: "目标文件已存在但无法按编号解析，拒绝覆盖。" };
        }
        if (existing && gcard) {
          try {
            const snapshot = goalEditorService.boardRead(root, "goals", id);
            if (!snapshot.ok) return { ok: false, reason: snapshot.reason };
            if (snapshot.editor?.type !== "goals") return { ok: false, reason: "目标格式无法安全编辑，请检查原文。" };
            const oneLine = (s) => s.replace(/\s*\r?\n\s*/g, " ");
            const fields = {};
            if (title) fields.title = oneLine(title);
            if (rawParent != null) fields.parent = parent ?? "-";
            if (args.status != null) fields.status = st;
            if (Array.isArray(args.kr)) fields.kr = kr.map(oneLine);
            if (lessons.length > existing.lessons.length) fields.lessons = lessons.map(oneLine);
            const saved = goalEditorService.boardWrite(root, { kind: "goals", entry: id, mode: "replace", ifMatch: snapshot.etag, fields }, undefined, exec);
            return { ok: true, id, created: false, status: st, parent, relPath: saved.selected.rel, mode: "card", revision: saved.revision, backup: saved.backup, ...(saved.warning ? {warning:saved.warning} : {}) };
          } catch (e) { return { ok: false, reason: String(e?.message ?? e) }; }
        }
        const r = putCard(card);
        if (r.ok !== true) return { ok: false, reason: r.reason ?? "写卡失败" };
        let registrationWarning;
        if (!gcard && rel === undefined) {
          try {
            const registration = registerGoalsInManifest(root, info, targetRel);
            if (registration?.ok !== true) registrationWarning = registration?.reason ?? "清单登记失败（未给原因）";
          } catch (e) {
            registrationWarning = String(e?.message ?? e);
          }
        }
        const rev = recordGoalsChange(root, info, { op, id, tag, relPath: r.relPath ?? r.dirRel, lines: r.lines ?? (existing === undefined ? cards.length + 1 : cards.length), sessionId: String(exec?.agent?.session?.header?.id ?? "") });
        return { ok: true, id, created: r.created ?? existing === undefined, status: st, parent, relPath: r.relPath ?? r.dirRel, ...(r.lines === undefined ? {} : { lines: r.lines }), mode: r.card === undefined ? "file" : "card", ...(rev === undefined ? {} : { revision: rev }), ...(r.backup === undefined ? {} : { backup: r.backup }), ...(r.backupFailed === undefined ? {} : { backupFailed: r.backupFailed }),
          ...(registrationWarning ? { partial: true, manifestRegistered: false, contentWritten: true,
            warning: `目标正文已经写入 ${targetRel}，但清单登记失败：${registrationWarning}。不要盲目重试追加；请先核对现存目标并修复登记。` } : {}),
        };
      }

      return { ok: false, reason: `不认识的 op：${op}` };
    },
  };
}
