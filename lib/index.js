/**
 * dsh-ledger-memory —— 「项目台账自动管理」宿主半边（Host half，node 侧）。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 这个插件做什么（**只做流程，不做模板**）
 * ═══════════════════════════════════════════════════════════════════════════
 * 需求原话：*"台账的具体文件名、结构、字段由 AI 在初始化时根据项目类型自行决定，
 * 插件只负责检测、注入、更新、归档、Git 配合这些『流程性』工作。"*
 * ⇒ 本插件**不预设任何模板**。它管的是：
 *
 *   ① 检测   —— 当前工作区是不是"全新项目"（无 .git、无台账文件）
 *   ② 提示   —— 是全新项目 ⇒ 提醒 AI 去问用户要不要初始化
 *   ③ 注入   —— 有台账 ⇒ 把**活跃台账**内容注进会话上下文（变了才注，防缓存抖动）
 *   ④ 落地   —— 给 AI **二十一个工具**，让它按自己设计的结构读写台账
 *   ⑤ 归档   —— 活跃台账超阈值 ⇒ 把 AI 点名的旧条目移进 archiveDir/YYYY-MM/weekN
 *   ⑥ Git    —— git init + 合并式 .gitignore + `git add -- <明确路径>`（绝不 add -A）
 *   ⑦ 命令   —— /ledger（裸敲弹选择卡片）| status | show | init | update | archive |
 *   ⑧ 日志   —— 可选的活动日志（L0 里程碑 / L1 回合摘要 / L2 文件流水 / L3 工具流水 /
 *                L4 用户原话逐字存档），按需摘录，按周分桶且与归档共用期间键
 *   ⑨ 问题记录 —— 给"不是项目、只是一次性问题/调研"的那一类。落到工作区既有的记录通道，
 *                **不是台账**、没有归档。
 *   ⑩ 重构   —— 检测**已存在**项目的台账是否合规；不合规时弹卡片问要不要改，
 *                修复**只做加法**（补清单字段、补缺失的空文件/空目录），绝不改写已有内容
 *   ⑪ 搬家   —— `ledger_migrate`：`conform` 的反面（把"历史"从状态文件里搬出去、
 *                把决策拆成卡片、给旧卡片补新字段）—— 同样是显式动作 + 用户确认
 *   ⑫ 卡片化 —— `decisions/` · `goals/` · `lessons/` 都是**一卡一文件**；
 *                `ledger_index` 给卡片目录生成多维索引表（**权威永远是卡片本身**，索引只是缓存）
 *   ⑬ 记忆类别 —— 活跃台账 / 回合流水 / 决策 / 目标树 / 根本原则 / 经验与教训，
 *                各自一个文件或目录（**语义不同 ⇒ 分开放**，表见 README 与台账 §七）
 *   ⑭ 回合末 —— agent/turn-stopping 自动给出四选一（不阻塞回合）
 *   ⑮ 第一轮 —— 会话第一轮结束时先弹「建项目 or 不建」（也是一次性、只问一次）
 *   ⑯ 压缩前 —— `compaction/start` ⇒ **那一瞬间抓「压缩前胶囊」**（此时历史还完整；
 *                官方那次也一样抓 —— D215 的 27 秒窗口）
 *   ⑰ 压缩后 —— compaction/end ⇒ 台账 + 逐字胶囊强制重注并提示（**失败的不冒充成功**）
 *   ⑱ 回执   —— AI 写完台账后，**下一次弹卡片时告知用户**改了什么、哪个会话改的
 *                （工具返回值只发给 AI，用户看不到 —— 见 D22）
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 结构由 AI 定，那插件**怎么知道读哪个文件**？（本插件的核心设计点）
 * ═══════════════════════════════════════════════════════════════════════════
 * 用一个**指针清单** `.dsh-ledger.json`（放在项目根，纳入 Git 追踪）：
 *
 *     { "active": "LEDGER.md", "decisions": "DECISIONS.md",
 *       "archiveDir": "_ledger-archive", "maxActiveLines": 150, ... }
 *
 * 发现顺序：
 *   1. 项目根有 `.dsh-ledger.json` ⇒ 按它指的文件名走（**AI 自定名的唯一通路**）
 *   2. 没有 ⇒ 用**保守的候选名**猜（LEDGER.md / 台账.md / 项目台账.md / STATUS.md …）
 *      —— 只认"名字里带 ledger/台账/status"的，避免把 TODO.md 这类通用文件误认成台账
 *   3. 都没有 ⇒ 判定"未初始化"，走 ② 的提示路径
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * ★ 安全与稳定约束（**改动前必读**，每条都有出处或事故）
 * ═══════════════════════════════════════════════════════════════════════════
 * ① **不许 `import "@deepseek-ai/*"`**。插件本体在工作区，profile 里是 Junction，
 *    Node 按**真实路径**解析（内核没开 --preserve-symlinks）⇒ `ERR_MODULE_NOT_FOUND`
 *    ⇒ **内核起不来**。已实测：`6.会话工作区用途\lib\index.js:1013-1022`。
 *    ⇒ 内核能力全走**服务调用**，消息体自己手搓。
 *
 * ② **`inject` 里没声明的服务，访问属性即抛错**（不是"取到 undefined"）：
 *      Error: cannot get property "tools" without inject
 *    apply() 抛错 ⇒ **整个 profile 组合失败、内核起不来**（2026-09-23 真事故，
 *    出处见 `6.会话工作区用途\lib\index.js:62-88`）。
 *    ⇒ 必需服务写进 `inject`；可选服务用官方的 `ctx.inject([...], cb)` 模式
 *      （cb 不执行也不抛错），其余一律 `ctx.get(name)` + try/catch。
 *
 * ③ **注入的消息必须带非空 string `id`**。缺 id 时**当场不报错、重载历史时才校验**：
 *      dsh-session\lib\index.js:934
 *        throw new Error(`${subject} lacks an identified message`);
 *    一条坏事件 ⇒ **整个会话历史读不出来**（真实事故：60/60 条注入事件全缺 id，
 *    那个会话报废）。⇒ 用 `node:crypto` 的 randomUUID()（零解析风险），并加兜底自检。
 *
 * ④ **永不 `git add -A`**（全局红线 §九.6）⇒ 只 `git add -- <明确路径>`。
 *
 * ⑤ **不碰 `$DSH_HOME\sessions\` / `storages\`**（全局红线 §九.2）。
 *    本插件的会话态**只在内存**（Map），进程退出即消失，不落盘。
 *
 * ⑥ 所有写入**必须落在项目根之内**（isUnder 判定），拒绝 `..` 穿越。
 *
 * ⑦ **日志采集是同步跑在 `Session.append()` 路径上的**（`session/event` 在 append
 *    内部同步触发）⇒ 采集里抛错会**连累官方写会话日志**。所以采集全程吞错，
 *    并且已用"坏事件"用例覆盖（`data: null`、非法 JSON 参数、`message: null`、空 cwd）。
 *    另：落盘走**去抖**（`LOG_FLUSH_DEBOUNCE_MS`），且 `git add` 只在回合末/卸载做 ——
 *    否则一场几百次调用的会话会白拉几百个 git 进程。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
// ★ 2026-10-14（D196）：读自己的 `package.json` 取版本号要它。
//   ▶ 其余 2 行详注已抽到 源码注释/index.md（原 index.js:93-95）
import { fileURLToPath } from "node:url";

// ═══════════════════════════════════════════════════════════════════════════
// 常量
// ═══════════════════════════════════════════════════════════════════════════

/** 插件 id。★ 必须与 package.json 的 name、cordis.patch.yml 里的 id 三处一致。 */
import { CHECKPOINT_TOOL, INJECT_KIND, PRINCIPLE_GRANT_TOOL, SETTINGS_SNAPSHOT_MARK, blockSnapshots, effectivePressureTiers, fingerprintOf, name, newState, setActiveSettings, settingsBaselines } from "./defs.js";
import { compactVsInject, compactionEndSucceeded, currentSettings, hydrateCapsuleMemory, owedFor, persistCapsuleMemory, recordOwed, recordShadowedIndex, renderShadowedIndex, settingsOf, tagOfId, writeCapabilityManifest } from "./part1.js";
import { archiveEvictedUserMessage, createCapsuleMemory, createCapsulePersister, defineGoalsTool, defineLessonsTool, definePrinciplesAccessTool, defineProposePrincipleTool, deriveSettingsView, forgetSessionCwd, inspect, installSettingsRoutes, isFreshProject, lossless, noteSessionCwd, projectRootOf, projectRootOfSession, renderCapsule, renderUserMessageBody, sessionCwdOf, setWorkingDirectoryGetter } from "./part2.js";
// ★ 2026-11-10（D379）项目工作台（看板）的宿主半边：路由 + 「会话 → 项目根」登记。
import { installBoardRoutes, rememberSessionRoot, flushBoardRootsStore } from "./board-http.js";
import { TURN_CLOSE_ORDER } from "./recovery-state.js";
import { blockSnapshotKeyOf, commitSettingsBaseline, compactLineReport, createLogCollector, defineCheckpointTool, defineCompactTool, defineStatusTool, hardMaintenanceGateOn, measurePressure, obligationGaps, offerConformChoice, offerProjectChoice, offerTurnEndChoice, pullTurnEndObligation, renderCompactInjection, renderInjection, renderPressureNotice, renderTouchedForAi, runMidTurnCompact, shouldHandleSession, silentBecauseDecided, takeTouched, NO_RESTATE_AFTER_OBLIGATION } from "./part3.js";
// ★★★★★ 2026-11-21（D401）：**尾置自检钩子（L-1）** —— 零 AI、条件触发、独立短块。
//   ★ 它必须**独立于** `renderInjection` 的指纹去重（台账越稳，那份大块越不发 ⇒
//     钩子挂在那里等于"最需要它的回合刚好没有它"）。
import { detectEpilogueTriggers, MEMORY_QUERY_TOOLS, renderEpilogueHook } from "./epilogue.js";
import { defineArchiveTool, defineConformTool, defineHandoffTool, defineIndexTool, defineInitTool, defineLockTool, defineMigrateTool, defineNoteTool, defineReadTool, defineSearchTool, defineWriteTool } from "./part4.js";
import { armReinject, captureCapsuleBeforeCompact, defineLogTool, defineLogWriteTool, defineRecallTool, defineTriageTool, handleLedgerCommand, ledgerCommandDescription, ledgerInputHint, markHfSourceStarted, peekHfSource, popHfSource, runHighFidelityCompact, runTurnCompact } from "./part5.js";
import { defineExtensionTool } from "./part8tool.js";
import { memoryBaseOf, readManifest, isErrorResult, errorTextOf } from "./part2.js";
import { isLiveRootAgent, receiptPolicy } from "./part3.js";
import { wrapProjectTool, ledgerTargetPath } from './project-access.js';
import { findWorkspaceRoot, guessActive, logFileRel } from './part2.js';
import { recordV5WorkOutput } from "./v5-cooling.js";
import { runV5DynamicRecall, scanV5CardsForRecall } from "./v5-recall.js";
import { beginFocus, continuationContract, noteBlockUse, recordObject, resumeHint, sessionFocus, signalId } from './continuity-signals.js';
import * as workTools from './part4.js';
import { splitInjectionNotes } from './continuity-pages.js';
import { noteEvidenceRead, recallAcrossSources } from './continuity-evidence.js';
import { retainSessionEvidence } from './continuity-sources.js';
import { bumpV5CardEpoch, offerV5UpgradeChoice } from "./v5-card-ui.js";
import { defineMapTool, defineOpinionsTool } from "./memory-map-tools.js";
import {
  auditMapOrientation,
  buildMapDeliveryPacket,
  finalizeMapDelivery,
  renderOpeningMapOverview,
  renderPostCompactMapNote,
} from "./memory-map-delivery.js";
import { readV5HotSessions } from "./v5-state.js";
import { temporaryContext } from './temporary-items.js';
import { isNonWorkTool, markReceiptWork, noteNativeResult, notePtcResult, observePtcReceipt, ptcRepairItem, repairLookup, repairToolAllowed } from './ptc-receipts.js';

// DSH 0.4.0-rc.2：受限 Preset（如 chat allow:[web_search,web_fetch]）可能不暴露 ledger_write 工具；
// 在无法写台账的会话中不得强行催写、触发 turn-stopping 追回或锁死自动压缩。
function hasLedgerWriteTools(ctx, agent) {
  try {
    const tools = ctx?.tools;
    if (!tools || typeof tools.get !== "function") return true; // 兼容无 tools.get 的测试桩
    if (tools.get("ledger_write", agent) !== undefined) return true;
    if (tools.get("run_code", agent) !== undefined) {
      if (typeof tools.getRegistration === "function") {
        return tools.getRegistration("ledger_write", agent) !== undefined;
      }
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

// DSH 0.4.0-rc.2：Plan 模式期间只读探索且需通过 exit_plan_mode 退出，不强行 turn-stopping 追回。
function planModeActiveFor(ctx, agent) {
  try {
    const presets = ctx?.get?.("agentPresets");
    const svc = presets?.serviceFor?.(agent, "planMode") ?? ctx?.get?.("planMode");
    return svc?.get?.(agent)?.active === true;
  } catch {
    return false;
  }
}

// 仅用宿主给当前会话的公开摘要作线索。不要把摘要本身重新当成用户原话。
function visibleCompactSummary(session) {
  const log = session?.log;
  if (!Array.isArray(log)) return '';
  const parts = log.findLast(e => e?.type === 'compaction/summary')?.data?.summary;
  if (typeof parts === 'string') return parts;
  return Array.isArray(parts) ? parts.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n') : '';
}

export { name, inject, Config, __test } from "./defs.js";

// Cordis 会把 connection 绑定到读取它的作用域。新版 admit() 还会访问
// connection.authentication；旧版只有 requestRejection，不能让它等待新版服务。
export function injectHttpRoutes(ctx, mount) {
  return ctx.inject(["webServer"], (scope) => {
    // 路由始终可达。认证服务晚到或重载时，未就绪的请求仍按原约定返回 503。
    // Cordis 4.3 通过 normalizeServiceName 自动将 connection.authentication 映射至 connection:authentication。
    let authScope;
    scope.inject(["connection", "connection.authentication"], (current) => {
      authScope = current;
      return () => { if (authScope === current) authScope = undefined; };
    });
    return mount({
      webServer: scope.webServer,
      get(key) {
        if (key !== "connection") return scope.get(key);
        if (authScope) return authScope.get(key);
        const legacy = scope.get(key);
        return typeof legacy?.requestRejection === "function" ? legacy : undefined;
      },
    });
  });
}

/**
 * ★ 大记忆地图 M94 / M96：取当前会话所用模型标识（取不到就返回 null，绝不猜）。
 *   换模型/换端后此前投递过的材料可见性未知 ⇒ 与压后同口径（先给短入口）。
 */
export function modelIdOf(agent) {
  let currentModel;
  try {
    currentModel = typeof agent?.model?.current === "function" ? agent.model.current()?.model : undefined;
  } catch { /* ignore */ }
  let headerModel;
  try {
    headerModel = agent?.session?.requestHeader?.()?.config?.model;
  } catch { /* ignore */ }
  let ctxModel;
  try {
    ctxModel = agent?.session?.requestContext?.()?.model;
  } catch { /* ignore */ }
  const candidates = [
    currentModel,
    headerModel,
    ctxModel,
    agent?.options?.model,
    agent?.model?.id,
    agent?.model?.model,
    agent?.modelId,
    agent?.session?.header?.model,
    agent?.session?.model?.id,
    agent?.config?.model,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim() !== "") return c.trim();
  }
  return null;
}

/**
 * ★ M18：**这个会话在此之前已经收过本插件的注入吗？**
 *
 * ★ 为什么必须有它（2026-12-24 回归）：开局全貌是「**会话首步**给一次」的注记，
 *   而旧实现只看 `focus.mapOpeningSent`（**只有真送达才置位**）。
 *   ⇒ 一旦首步的注入被预算裁剪 / 被摘掉（注记没跟着送出去），下一步就会**重新造一份**，
 *     而那一步往往**什么都不该注**（台账没变、水位没到线、重注已入日志）——
 *     于是「不到水位线不注入」「同一回合不重复注入」「重注写进日志后自消费」三条保证同时被打破。
 *   ⇒ 判据必须回答「**这个会话以前注过没有**」，而不是「上次那份注记送出去没有」。
 *
 * ★ 两个来源（**取或**，任一为真即算注过）：
 *   · **本进程**：指纹 / 一次性标记已经记过这个 sid；
 *   · **会话日志**（只追加真源、跨重启仍在，与 `compactVsInject` 同一原则）：
 *     出现过 `user/message` + `source.kind === INJECT_KIND`。
 * ★ 读不到日志就只看内存判据 —— **绝不猜**（与 `compactVsInject` 的 `undefined` 口径一致）。
 */
function sessionAlreadyInjected(state, agent, sid) {
  const key = String(sid);
  try {
    if (state?.fingerprint?.has?.(key) === true) return true;
    const seen = state?.injected?.get?.(key);
    if (seen instanceof Set && seen.size > 0) return true;
  } catch {
    /* 内存态读不到就只看日志 */
  }
  try {
    const log = agent?.session?.log;
    if (!Array.isArray(log)) return false;
    for (const e of log) {
      if (e?.type === "user/message" && e?.data?.source?.kind === INJECT_KIND) return true;
    }
  } catch {
    /* 读不到就当"没注过"（保守方向：宁可多给一次全貌，也不让新会话丢掉地图入口） */
  }
  return false;
}

/** V5 事件采集只依赖传入的会话与状态，独立于日志开关。 */
export function consumeV5SessionEventStage(st, session, event) {
    const sid = session?.header?.id ?? session?.id;
    if (typeof sid !== "string" || sid === "") return;
    const key = String(sid);
    const evType = event?.type;

    if (evType === "turn/start") {
      bumpV5CardEpoch(st, key);
      return;
    }
    if (evType === "user/message" && event?.data?.source?.kind === "user") {
      // 用户发了新消息 ⇒ 立即作废一切悬空旧卡片并释放 autoOfferPending，根治 30 分钟卡死与误点回魂
      bumpV5CardEpoch(st, key);
      const userBody = renderUserMessageBody(event?.data?.content);
      const userText = userBody.length > 1200 ? `${userBody.slice(0,600)} … ${userBody.slice(-590)}` : userBody;
      beginFocus(st,key,projectRootOfSession(session),userText);
      // ★ M75：压后要把「上轮停点」与「最新答复」并排标时间差 ⇒ 这里记下本轮原话时间。
      try { sessionFocus(st,key,projectRootOfSession(session)).taskAt = new Date().toISOString(); } catch { /* 记不下只影响时间差标注 */ }
      st.v5LastTaskText.set(key, userText);
      return;
    }

    if (evType === "assistant/message") {
      const root = projectRootOfSession(session);
      if (typeof root !== "string" || root === "") return;
      const outTok = event?.data?.usage?.outputTokens;
      // DSH 0.4.0-rc.2：assistant/message 内容块固定在 event.data.message.content（保留 data.content 兼容旧桩）
      const contentArr = Array.isArray(event?.data?.message?.content)
        ? event.data.message.content
        : Array.isArray(event?.data?.content) ? event.data.content : [];
      const fallbackChars = contentArr.reduce((sum, c) => sum + (typeof c?.text === "string" ? c.text.length : 0), 0);
      if (Number.isFinite(outTok) ? outTok > 0 : fallbackChars > 0) {
        const snap = inspect(root);
        if (snap.activeRel !== undefined) {
          recordV5WorkOutput(memoryBaseOf(snap, root), outTok, { fallbackChars });
          const visible = contentArr.filter(c=>c?.type==='text').map(c=>c.text).join('\n');
          if(visible.includes('## '))noteBlockUse(snap,sessionFocus(st,key,root),visible,'ref');
        }
      }
      return;
    }

    if (evType === "tool/call" || evType === "tool/ptc-dispatch-start") {
      // DSH 0.4.0-rc.2：tool/call 的 arguments 是 JSON 序列化字符串，必须先解析再提取文件路径与对象信号
      let argsObj = event?.data?.arguments ?? event?.data?.input;
      if (typeof argsObj === "string") {
        try { argsObj = JSON.parse(argsObj); } catch { argsObj = undefined; }
      }
      if (argsObj && typeof argsObj === "object" && !Array.isArray(argsObj)) {
        const tool = String(event.data.name ?? '');
        recordObject(sessionFocus(st,key,projectRootOfSession(session)),argsObj,tool);
        const fp = argsObj.path ?? argsObj.Path ?? argsObj.file_path ?? argsObj.TargetFile;
        if (typeof fp === "string" && fp.trim() !== "") {
          const prev = st.v5RecentFiles.get(key) ?? [];
          const next = [fp.trim(), ...prev.filter((x) => x !== fp.trim())].slice(0, 10);
          st.v5RecentFiles.set(key, next);
        }
      }
      return;
    }

    if (evType === "tool/result" && (event?.surfaceOp === undefined || event.surfaceOp === "append") && isErrorResult(event)) {
      const rawErr = errorTextOf(event);
      if (rawErr) {
        const prev = st.v5RecentErrors.get(key) ?? [];
        st.v5RecentErrors.set(key, [rawErr.slice(0, 300), ...prev].slice(0, 5));
      }
    }
}

// Track only event identity and shape. Do not guess answer completeness from
// the length, punctuation or language of the user's conversation.
function observeRepairStep(rec,event) {
  const d=event.data ?? {};
  if (event.type==='user/message') {
    if (d.source?.kind==='user' || !d.source?.kind) {
      delete rec.standaloneTurn;
      delete rec.repair;
    } else if (rec.repair && d.source.kind===INJECT_KIND && d.id===rec.repair.wakeId) {
      rec.repair.delivered=true;
    }
  } else if (event.type==='assistant/message') {
    const blocks=Array.isArray(d.message?.content) ? d.message.content : [];
    const calls=blocks.filter(c=>c?.type==='tool-call');
    const visible=blocks.some(c=>c?.type==='text' && typeof c.text==='string' && c.text.trim());
    delete rec.standaloneTurn;
    if (!d.interrupted && !calls.length && visible && d.message.role==='assistant') rec.standaloneTurn=d.turn;
    if (!rec.repair) return;
    if (!rec.repair.delivered || rec.repair.turn!==d.turn || d.interrupted || visible || calls.length!==1 ||
        !repairToolAllowed(calls[0].name)) {
      delete rec.repair;
    } else {
      rec.repair.callId=calls[0].id;
      rec.repair.name=calls[0].name;
    }
  } else if (event.type==='tool/call') {
    delete rec.standaloneTurn;
    if (rec.repair && (rec.repair.turn!==d.turn || rec.repair.callId!==d.callId || rec.repair.name!==d.name)) delete rec.repair;
    if (rec.repair && d.name==='ledger_status') rec.repair.checkedStatus=true;
  } else if (event.type==='compaction/start' || event.type==='compaction/end') {
    delete rec.standaloneTurn;
    delete rec.repair;
  }
}

// concludeTurn is a batch signal, not an acknowledgement. The real tool/result
// must still arrive before the host closes; never forge a compression receipt.
function concludeLedgerRepair(state,exec,result,program=false) {
  const agent=exec?.agent, id=agent?.session?.header?.id;
  const rec=state.turnObligation.get(id), repair=rec?.repair;
  if (!repair?.delivered || !exec.callId || repair.callId!==exec.callId || exec.parent ||
      (exec.rootCallId && exec.rootCallId!==exec.callId) ||
       exec.signal?.aborted || agent.inbox?.nextStep?.length || typeof exec.concludeTurn!=='function' ||
       projectRootOf(agent)!==repair.root) return false;
  if (program) {
    if (repair.name!=='run_code' || result?.isError!==false || result.additionalContexts?.length ||
        rec.pendingActions?.size || !ptcRepairItem(rec,exec)) return false;
  } else {
    const current=rec.pendingActions?.get(exec.callId);
    if (repair.name!=='ledger_triage' || current?.name!=='ledger_triage' || rec.pendingActions.size!==1 ||
        rec.programs?.size || result?.ok!==true || result.crossProject) return false;
  }
  // An explicit, successful final repair may close an already answered turn.
  // Never project a successful triage onto the record used for compression.
  const policy=receiptPolicy(inspect(repair.root));
  const gaps=obligationGaps(rec,policy);
  if (!policy.available || gaps.missingWrite || gaps.wroteStale || gaps.missingLog || gaps.logStale) return false;
  exec.concludeTurn();
  delete rec.repair;
  return true;
}

// 只凭成对的成功回执放行。用调用序号比较新工作，用结束序号保证前一步已完成。
export function trackLedgerOutcome(rec, event, root, cwd) {
  const d = event.data ?? {};
  const id = d.callId ?? d.toolCallId ?? d.message?.toolCallId;
  const paired = typeof id === 'string' && id !== '';
  let action;
  if (event.type === 'tool/call') {
    if (!paired || !Number.isFinite(event.seq)) return;
    let args=d.arguments??d.input??{};
    if(typeof args==='string') { try { args=JSON.parse(args); } catch { return; } }
    if(!args || typeof args!=='object')return;
    const archive=d.name==='ledger_archive';
    const write = (d.name === 'ledger_write' && args.preview !== true) ||
      (archive && args.plan !== true && !['list','read'].includes(args.workAction));
    if (!write && d.name !== 'ledger_triage' && d.name !== 'ledger_log_write') return;
    const kind = write ? 'write' : d.name === 'ledger_log_write' ? 'log' : 'triage';
    const attempt = {seq:event.seq, status:'pending'};
    (rec.attempts ??= {})[kind] = attempt;
    if ((args.root && (!root || typeof args.root !== 'string' || path.relative(root, ledgerTargetPath(root,cwd,args.root.trim())) !== '')) ||
        (rec.root !== undefined && rec.root !== root)) {
      attempt.status='other-project';
      return;
    }
    rec.root = root;
    action = {name:d.name, write, seq:event.seq, attempt, requireChange:archive && !!args.workAction};
    (rec.pendingActions ??= new Map()).set(id, action);
    return;
  } else if (event.type === 'tool/result' && paired) {
    action = rec.pendingActions?.get(id);
    if (!action) return;
    rec.pendingActions.delete(id);
    action.attempt.status='failed';
    action.attempt.resultSeq=event.seq;
    if (isErrorResult(event) || d.isError === true || d.error != null || rec.root !== root) return;
    action.attempt.status='unconfirmed';
    const msg = d.message;
    if ((d.name && d.name!==action.name) || (msg?.name && msg.name!==action.name)) return;
    const nativeProj = rec.nativeResults?.get(id);
    if (nativeProj !== undefined) rec.nativeResults.delete(id);
    const payloads = [d, d.output, nativeProj, d.result, msg, msg?.details, msg?.structuredContent];
    if (Array.isArray(msg?.content)) for (const c of msg.content) if (c?.type === 'text') payloads.push(c.text);
    let changed=false, confirmed=false;
    for (let payload of payloads) {
      if (typeof payload === 'string') {
        try { payload = JSON.parse(payload); } catch { continue; }
      }
      if (payload?.crossProject === true) { action.attempt.status='other-project'; return; }
      if (payload?.ok === false || payload?.isError === true) { action.attempt.status='failed'; return; }
      if (payload?.mode === 'plan' || payload?.preview === true || payload?.changed===false) return;
      if (payload?.ok === true) confirmed=true;
      if(payload?.ok===true && payload.changed===true)changed=true;
    }
    if(!confirmed || (action.requireChange && !changed))return;
  } else return;
  const seq = action.seq;
  const kind = action.write ? 'write' : action.name === 'ledger_log_write' ? 'log' : 'triage';
  if (rec[kind+'Seq'] >= seq || (Number.isFinite(event.seq) && event.seq <= seq)) return;
  action.attempt.status='ok';
  rec[kind+'Seq'] = seq;
  rec[kind+'DoneSeq'] = Number.isFinite(event.seq) ? event.seq : seq;
  if (kind==='log') delete rec.logAfterWrite;
  if (kind==='triage') {
    delete rec.triageAfterWrite;
    delete rec.triageAfterLog;
  }
  if (kind==='write') rec.consumed=false;
  rec[{write:'wrote',log:'logged',triage:'triaged'}[kind]] = true;
}

// Only codes and event positions, never request bodies, call IDs or error text.
function turnReceiptAudit(rec,gaps,policy) {
  const audit={lastNonLedgerSeq:rec.lastNonLedgerSeq};
  for(const kind of ['write','log','triage']) {
    if(kind==='log' && !policy.requireLog) continue;
    const attempt=rec.attempts?.[kind];
    const seq=rec[kind+'Seq'];
    const stale=kind==='write'?gaps.wroteStale:kind==='log'?gaps.logStale:gaps.triagedStale;
    audit[kind]=stale ? (kind==='write'?'stale':'order') : seq!=null?'ok':attempt?.status??'missing';
    audit[kind+'Seq']=seq;
    audit[kind+'DoneSeq']=rec[kind+'DoneSeq'];
    if(attempt){
      audit[kind+'CallSeq']=attempt.seq;
      audit[kind+'ResultSeq']=attempt.resultSeq;
      audit[kind+'Attempt']=attempt.status;
    }
  }
  return audit;
}

export function pendingObligationLabels(pending) {
  if (!pending) return [];
  const bits = [];
  if (pending.wroteStale) bits.push('台账（记录后又有操作，需更新）');
  else if (pending.wrote !== true) bits.push('台账');
  if (pending.needLog) bits.push('L1 回合摘要（需在落盘后完成）');
  if (pending.triagedStale) bits.push('分流（分流后又有操作，需更新）');
  else if (pending.triaged !== true) bits.push('分流');
  return bits;
}

export function apply(ctx, config) {
  /** V5 管线阶段 B：尾置零 AI 动态记忆唤醒（决策 ≤3 + 教训 ≤2 微胶囊，独立于主指纹、不破前缀缓存）。 */
  const computeV5TailRecallStage = (st, sid, info, focus, afterCompaction, agent, mapCtx = {}) => {
    if (!info || info.activeRel === undefined || typeof sid !== "string" || sid === "") return undefined;
    const key = String(sid);
    const memBase = memoryBaseOf(info, info.projectRoot);
    const userText = st.v5LastTaskText.get(key) || st.epilogue.get(key)?.text || "";
    const recentFiles = st.v5RecentFiles.get(key) ?? [];
    const recentErrors = st.v5RecentErrors.get(key) ?? [];
    // ★ M94：换模型/换端后此前投递的可见性未知 ⇒ 与压后同口径（清空已投递版本，改给短入口）。
    const modelId = typeof mapCtx.modelId === "string" ? mapCtx.modelId : null;
    const modelChanged = mapCtx.modelChanged === true;
    const mapAfterCompact = afterCompaction === true || modelChanged;
    // ★ M94：压后/换模型**不能清空 mapDelivered** —— 清了就只剩"重发整份正文"，
    //   而需求是「无法确认可见性时先给短入口」。保留版本记录，由送达层改走短入口分支。
    if(mapAfterCompact){ focus.visible.clear(); focus.key=''; focus.evidenceSeen?.clear();focus.readVersions?.clear(); }
    if(!userText && !recentFiles.length && !recentErrors.length)return;
    const cards = scanV5CardsForRecall(memBase,info);
    const keyNow=signalId([focus.epoch,userText,recentFiles,recentErrors.slice(0,2),focus.objects,focus.action,info.manifest?.revision,info.activeText,cards.map(c=>[c.key,c.version]),[...(focus.readCards??[])].sort(),modelId,mapAfterCompact]);
    if(keyNow===focus.key)return;
    const result=runV5DynamicRecall(memBase,info,{userText,recentFiles,recentErrors,cards,
      taskHint:[focus.prior,...focus.objects].filter(Boolean).join(' '),delivered:focus.visible});
    let packet;
    try{packet=recallAcrossSources(info,agent,focus,{userText,recentFiles,recentErrors,afterCompaction:mapAfterCompact});}
    catch(err){ctx.logger?.warn?.(`${name}: 跨面资料未能核实，请读原件 (${err?.code??'index'})`);}
    let mapPacket;
    let mapFinalize;
    try{
      // ★ M109：只拿**草稿/动作**当误用信号，绝不回落用户提问（复验报告 §三）。
      const draftAction=[focus.action,...(focus.objects??[])].filter(v=>typeof v==='string'&&v!=='').join(' ').slice(0,400);
      const mp=buildMapDeliveryPacket(info,{userText,focus,sessionId:key,afterCompaction:mapAfterCompact,draftActionText:draftAction,model:modelId,readCards:focus.readCards});
      const selected=Boolean(mp && (mp.isDirectEvolution || mp.misuseWarnings?.length || mp.hits?.some(h=>['revised_marker','direct_evolution_full','oral_correction_m110','misuse_supplement_m109','read_old_then_act','revision_candidate'].includes(h.mode))));
      if(mp && selected){
        mp.selected=true;
        mapPacket=mp;
        // ★ 实际是否送出由宿主在真正注入后确认（M95/M103/M108）：这里只交出确认函数。
        mapFinalize=(delivered,reason)=>finalizeMapDelivery(info,mp,{delivered,reason,sessionId:key,model:modelId});
      }else if(mp){
        finalizeMapDelivery(info,mp,{delivered:false,reason:'宿主未选中（仅普通命中/弱候选，不占首屏）',sessionId:key,model:modelId});
      }
    }catch{/* 大记忆地图送达失败绝不阻断常规唤醒 */}
    const byKey=new Map(cards.map(c=>[c.key,c.header]));
    const revoked=[...focus.visible.keys()].filter(k=>!byKey.has(k)||['deprecated','superseded'].includes(byKey.get(k).status));
    const warning=revoked.length?'\n\n旧依据已作废、被替代或不可核验，请勿沿用：'+revoked.map(k=>k+(byKey.get(k)?.replacedBy?' → '+byKey.get(k).replacedBy:'')).join('、'):'';
    if(!result && !packet && !mapPacket && !warning){ focus.key=keyNow; return; }
    const mapText=mapPacket?.text ? `\n\n${mapPacket.text}` : '';
    return {text:warning+(result?.text??'')+(packet?.text??'')+mapText,revoked,versions:result?.versions??[],evidenceKeys:packet?.keys??[],mapDelivered:mapPacket?.deliveredVersions??[],mapText:mapPacket?.text??'',mapFinalize,modelId,modelChanged,keyNow};
  };
  const cfg = config !== null && typeof config === "object" ? config : {};
  const state = newState();
  const disposers = [];

  // ★★ 第一件事：把设置**归一化后**立起来（`currentSettings()` 全靠它）。
  //   ▶ 其余 7 行详注已抽到 源码注释/index.md（原 index.js:118-125）
  const settings = settingsOf(cfg);
  setActiveSettings(settings);
  setWorkingDirectoryGetter(() => ctx?.get?.("workingDirectory"));
  disposers.push(() => setWorkingDirectoryGetter(undefined));

  ctx.on('tools/result',(exec,result)=>{
    const sid = exec?.agent?.session?.header?.id;
    const rec = state.turnObligation.get(sid);
    if (!rec) return;
    if (exec?.name === 'exit_plan_mode' && result?.isError === false && result?.value?.approved === false) {
      rec.planCancelled = true;
    }
    if (exec?.parent) {
      if (rec.programs?.size) notePtcResult(rec,exec,result);
    } else {
      noteNativeResult(rec,exec,result);
    }
  });
  ctx.on('tools/execute',async (exec,next)=>{
    const result=await next();
    if (exec?.name==='run_code' && !exec.parent && result?.isError===false && Object.hasOwn(result,'value')) {
      try {
        // DSH caches its first projection before this waterfall unwinds. A
        // wrapper-owned result re-enters normal validation and picks up the
        // parent's concludeTurn marker. Cancellation and post-policy still win.
        if (concludeLedgerRepair(state,exec,result,true)) return {...result};
      } catch { /* optional host signal must not change execution success */ }
    }
    return result;
  });

  // ★★ 高保真胶囊的采集器：**独立于日志采集器，而且无条件创建**。
  //   ▶ 其余 8 行详注已抽到 源码注释/index.md（原 index.js:129-137）
  const capsule = (() => {
    try {
      return createCapsuleMemory();
    } catch (e) {
      try {
        ctx.logger?.warn?.(
          `${name}: 高保真胶囊初始化失败，压缩后重注将只有台账：${String((e && e.message) || e)}`
        );
      } catch {
        /* 连 logger 都没有就算了 */
      }
      return undefined;
    }
  })();

  /**
   * ★★★ B3' 修复（2026-10-11）：胶囊素材的**去抖落盘器**。
   *   ★ 为什么必须有：原来只在「压缩前 / 会话销毁」两个时点落盘
   *     ⇒ 最后一次落盘之后新增的素材，重启时**必然丢**（实测牺牲品见函数注释）。
   *   ★ 为什么不能直接写盘：`session/event` 同步跑在官方 `Session.append()` 上。
   *   ⇒ 攒 + 去抖（复用 `LOG_FLUSH_DEBOUNCE_MS`），且定时器 `unref()`。
   */
  const capsulePersister = (() => {
    try {
      if (capsule === undefined) return undefined;
      return createCapsulePersister(capsule, () => undefined);
    } catch (e) {
      try {
        ctx.logger?.warn?.(`${name}: 胶囊去抖落盘器初始化失败（只影响重启后还记得多少）：${String((e && e.message) || e)}`);
      } catch {
        /* 连 logger 都没有就算了 */
      }
      return undefined;
    }
  })();
  if (capsulePersister !== undefined) {
    disposers.push(() => {
      try {
        // ★ 收尾时**先刷一次**（把最后攒的那批写下去），再清定时器。
        capsulePersister.flushNow();
        capsulePersister.dispose();
      } catch {
        /* 收尾失败不影响卸载 */
      }
    });
  }

  // ── ★★★★★★ 2026-10-14（D196）：**把"本版本有哪些能力"落盘成功能清单** ──────
  //   ▶ 其余 11 行详注已抽到 源码注释/index.md（原 index.js:185-196）
  try {
    const capInfo = writeCapabilityManifest();
    // ★ 用 **debug** 而不是 info：这是**例行**动作（每次加载都做，且幂等），
    //   ▶ 其余 2 行详注已抽到 源码注释/index.md（原 index.js:199-201）
    ctx.logger?.debug?.(
      `${name}: 功能清单 ${capInfo.written ? "已更新" : "无变化"}（${capInfo.count} 项 · ` +
        `版本 ${capInfo.version ?? "未知"} · ${capInfo.path}）`
    );
  } catch {
    /* 清单写失败不影响插件加载 */
  }

  // ── 工具 ────────────────────────────────────────────────────────────────
  //   ▶ 其余 2 行详注已抽到 源码注释/index.md（原 index.js:210-212）
  for (const [label, factory] of [
    ["ledger_status", () => defineStatusTool(ctx, state)],
    ["ledger_init", defineInitTool],
    ["ledger_read", defineReadTool],
    ["ledger_write", () => defineWriteTool(state)],
    ["ledger_archive", () => defineArchiveTool(state)],
    ["ledger_log", defineLogTool],
    ["ledger_recall", () => defineRecallTool(state, ctx)],
    ["ledger_log_write", () => defineLogWriteTool(state)],
    ["ledger_note", defineNoteTool],
    ["ledger_handoff", defineHandoffTool],
    ["ledger_triage", () => defineTriageTool(state)],
    ["ledger_lock", defineLockTool],
    ["ledger_conform", defineConformTool],
    // ★ 2026-10-14（D199）：**减法/搬家**那一半（`conform` 只做加法）。
    ["ledger_migrate", defineMigrateTool],
    // ★ 2026-10-14（D202，用户拍板）：**多维索引表**（卡片目录用；D136 的秩融合原样复用）。
    ["ledger_index", defineIndexTool],
  // ★ D399：能按词搜全记忆面（`ledger_index` 只排序、不收查询词；`ledger_recall` 要 seq）
  ["ledger_search", defineSearchTool],
    ["ledger_propose_principle", () => defineProposePrincipleTool(state)],
    // ★★★★★ 2026-10-14（D191）：原则的**授权窗口**（用户点卡片解锁"改原则的权利"）。
    [PRINCIPLE_GRANT_TOOL, () => definePrinciplesAccessTool(ctx, state)],
    ["ledger_goals", defineGoalsTool],
    // ★★★★★ 2026-10-14（D192）：**经验与教训**（模型踩过的坑）。
    ["ledger_lessons", defineLessonsTool],
    ["ledger_compact", () => defineCompactTool(ctx, state, capsule)],
    [CHECKPOINT_TOOL, () => defineCheckpointTool(ctx, state)],
    // ★★★★★ 2026-10-21（D299 · V3 阶段 4 / 1.5.0）：**自定义扩展记忆**。
    //   ★ 一个工具六个 op（list/read/write/create/update/delete）——理由见 part8tool.js 文件头。
    ["ledger_extension", () => defineExtensionTool(state)],
    // ★ 第三阶段（大记忆地图）：统一地图导航/沿革/整理/审计 + 项目级共用意见暂存（23 → 25 工具）
    ["ledger_map", () => defineMapTool(state)],
    ["ledger_opinions", () => defineOpinionsTool(state)],
  ]) {
    try {
      // ★★★★★★ 2026-10-14（D207）：**在唯一的注册点统一清理返回值**。
      //   ★ 为什么放这里（而不是各工具自己清理）：这个病**已经复发三次**
      //     （D188① / D203 / D207），每一次都是"某个分支的返回对象恰好带了 `undefined`"。
      //     逐个工具补 = 永远在追着下一个分支跑；**一个包装覆盖全部工具**才是把根堵上。
      //   ★★ 判据：**凡是"必须对全部工具成立"的约束，就该在"全部工具都经过的那一处"实现。**
      //     （这与本项目"守卫要放在真正产生副作用的那一步"是同一条纪律的镜像：
      //      这次是放在**真正离开进程的那一步**。）
      const tool = wrapProjectTool(factory(), currentSettings, {projectRootOf, sessionCwdOf, inspect, findWorkspaceRoot, guessActive,
        tagOfId, logFileRel, auditFileRel: workTools.auditFileRel, appendAudit: workTools.appendAudit});
      const rawExecute = tool.execute;
      if (typeof rawExecute === "function") {
        tool.execute = async (a, e) => {
          const id=e?.agent?.session?.header?.id;
          const f=state.continuity.get(id);
          const same=f && !a?.root && f.root===projectRootOf(e.agent);
          if(same && (label==='ledger_write'||label==='ledger_archive')){
            e=Object.assign(Object.create(e),{taskContext:f.task});
            if(label==='ledger_archive' && a?.plan && !a.taskContext)a={...a,taskContext:f.task};
          }
          const result=lossless(await rawExecute(a, e));
          if (label==='ledger_triage' && a?.answerDelivered===true) {
            try { concludeLedgerRepair(state,e,result); } catch { /* optional host signal; preserve the actual tool result */ }
          }
          if(same && (label==='ledger_read'||label==='ledger_search')){
            try{noteEvidenceRead(f,label,a,result);}catch{/* 可选关联不可阻断回读 */}
          }
          if(same && label==='ledger_read' && a?.target==='active' && result?.ok && result?.text){
            try{noteBlockUse(inspect(f.root),f,result.text,'read');}catch{/* 计量故障不吞回执 */}
          }
          return result;
        };
      }
      const d = ctx.tools.register(tool);
      disposers.push(typeof d === "function" ? d : () => {});
    } catch (e) {
      ctx.logger?.warn?.(`${name}: 注册工具 ${label} 失败：${String((e && e.message) || e)}`);
    }
  }

  // ── /ledger 命令（可选服务：用官方 ctx.inject，服务不在就不执行、也不抛错）──
  if (cfg.commands !== false) {
    ctx.inject(["commands"], (scope) => {
      try {
        const d = scope.commands.register({
          name: "ledger",
          description: ledgerCommandDescription(),
          input: {
            // ★ 命令行**只能**显示这一行提示文字 —— 平台不支持命令自带的二级选择菜单
            //   ▶ 其余 3 行详注已抽到 源码注释/index.md（原 index.js:271-274）
            hint: ledgerInputHint(),
            attachments: false,
          },
          handler: (invocation) => {
            try {
              // handler 允许返回 Promise（平台会 await 它，且没有超时）——
              // 裸 `/ledger` 正是靠这一点弹卡片等用户点选。
              return handleLedgerCommand(ctx, invocation, state, capsule);
            } catch (e) {
              return { kind: "error", text: `台账命令失败：${String((e && e.message) || e)}` };
            }
          },
        });
        disposers.push(typeof d === "function" ? d : () => {});
      } catch (e) {
        ctx.logger?.warn?.(`${name}: 注册 /ledger 命令失败：${String((e && e.message) || e)}`);
      }
    });
  }

  // ── 设置面板的 HTTP 路由（★ 客户端半边靠它读、写设置）─────────────────────
  //
  // ★★ 为什么必须由宿主开一条路，而不是客户端直接写：
  //   设置的**唯一官方写入入口**是 host 服务 `configEditor.edit()`
  //   （`cordis_inspect` 的 Service 目录：`entries()` / `configuration()` / `edit(...)`），
  //   而它**没有** `@Remote` 标注 ⇒ 客户端半边拿不到它。
  //   ⇒ 客户端只能 HTTP 打到宿主，由宿主替它调。这是**唯一**不越权的走法：
  //     自己去改 profile 的 patch 文件是红线（那是官方家目录）。
  //
  // ★ 为什么用 `webServer.register` 而不是自己起端口：本工作区已有三处先例
  //   （本工作区另外几个插件），都是 `inject: ["webServer"]`
  //   + `webServer.register`。路径必须 `kind: "exact"` 且带**自己的前缀**，别抢别人的路由。
  //
  // ★ 为什么软失败：没有 `webServer`（例如纯 CLI 宿主）时面板只是打不开，
  //   而**插件本体必须照常工作** —— 设置面板是锦上添花，不是运行前提。
  let settingsRoutes = { registered: [], failures: [] };
  // ★ 2026-11-10（D379）：**项目工作台（看板）** 的数据接口。
  //   与设置面板**共用同一道授权闸门**（`authorizeRequest`），但读的是**项目文件**，
  //   所以更严：项目根只认"本进程见过这个会话"（`rememberSessionRoot` 写在 pre-step），
  //   客户端不许自己指定目录。
  let boardRoutes = { registered: [], failures: [] };
  try {
    const d = injectHttpRoutes(ctx, (scope) => {
      settingsRoutes = installSettingsRoutes(scope, () => deriveSettingsView(scope), ctx);
      try {
        boardRoutes = installBoardRoutes(scope, state);
      } catch (e) {
        boardRoutes = { registered: [], failures: [`看板路由安装失败：${String((e && e.message) || e)}`] };
      }
      return () => {
        try { settingsRoutes?.dispose?.(); } catch {}
        try { boardRoutes?.dispose?.(); } catch {}
      };
    });
    if (typeof d === "function") disposers.push(d);
    disposers.push(() => {
      try { settingsRoutes?.dispose?.(); } catch {}
    });
  } catch (e) {
    try {
      ctx.logger?.warn?.(`${name}: 设置面板路由未注册（无 webServer）：${String((e && e.message) || e)}`);
    } catch {
      /* 连 logger 都没有就算了 */
    }
  }

  // ── 会话开始 / 每步注入（需求 ①③）────────────────────────────────────────
  //   ▶ 其余 5 行详注已抽到 源码注释/index.md（原 index.js:330-335）
  if (cfg.inject !== false) {
    ctx.on("agent/pre-step", async ({ agent, messages, turn, step }, next) => {
      const decision = await next();
      if (decision?.kind === "reject") return decision;
      // 0.4.0-rc.2 空回合退出守卫（与 dsh-agent installModelSelection 同口径）：不向待安全退出的空回合强塞消息
      if (Array.isArray(decision?.messages) && decision.messages.length === 0 &&
          (step === 1 || (Array.isArray(messages) && messages.length > 0))) {
        return decision;
      }
      state.closedReceipts?.delete(agent?.session?.header?.id);
      const canWriteLedger = hasLedgerWriteTools(ctx, agent);
      // ★ 大记忆地图：投递确认闭包（M95 / M103 / M108）。
      //   构造 ≠ 选中 ≠ 实际投递 ≠ 采用 —— 四者分开记；只有真的送出去那一行才记送达。
      let finalizeMapStep = null;
      let finalizeMapPacket = null;
      let finalizeMapOrientation = null;
      // ── ★★★★★ 2026-10-18（D244）：**长回合中途：先补义务 → 全量压缩 → 继续** ──
      //
      //   用户原话（逐字）：*"如果遇到一个非常长的工作，则工作到准备接近压缩线的时候，
      //   强制进行这些义务，然后进行一次强制的全量压缩，压缩完之后模型接着工作，
      //   整个过程不需要任何操作。"*
      //
      //   ★★★ 位置是**本钩子的第一件事**，而且必须在 `await next()` **之后**：
      //     - **之后**：内核自己的 `agent/pre-step` 压缩（`dsh-compaction-basic:840-853`）
      //       已经跑完了 ⇒ 我们量到的是**压后**的水位，不会与它抢同一段 surface
      //       （抢了会撞 `assertNoActiveCompaction`，`:938`）。
      //     - **第一件事**：这个函数后面有一串 `return`（`text === undefined` / `already` /
      //       `note.id` 不合法）—— 放在后面就会被**跳过**，那是"偶尔才生效"的坑。
      //   ★ 它自己吞掉一切异常，**绝不**影响注入与对话（见 `runMidTurnCompact` 的 catch）。
      try {
        // ★ D257：`runMidTurnCompact` 现在是 async（内部必须 await 压缩，原因见下）。
        // ★ DSH 0.4.0-rc.2：turn 在入参上而非 decision.turn；无写台账工具的受限 Preset（如 chat）不走强催写中途压缩。
        if (canWriteLedger) await runMidTurnCompact(ctx, state, agent, {
          turn: typeof turn === "number" ? turn : (decision?.turn ?? 0),
          runTurnCompact: () => {
            // ★★★★★ 2026-10-18（D257，真机 4 次失败后修）：**这里必须真的等，不能 void**。
            //
            //   🔴 我 D244 的写法是 `void (async () => {...})()` —— 理由是"摘要几十秒，
            //      await 会卡住整步"。**那条理由是错的**，代价是回合内压缩**从来没有真正成功过**：
            //      实测 02:32:09 / 02:34:14 / 02:34:39 / 02:35:07 **连续 4 次**
            //      失败于 `compaction: session surface changed during summarization`。
            //
            //   ★ 为什么必然失败（内核源码，不是猜）——`dsh-compaction-basic` 里：
            //       async compactRegion(start, end, agent, signal) {
            //         return compactSurfaceRegion(..., { owner: "current-turn",
            //                                            stability: "whole-surface" }, signal);
            //       }
            //     而 `assertWholeSurfaceUnchanged` 比较的是**整个 surface 的 nodes 快照**：
            //       if (!isDeepStrictEqual(meter.measure(session).nodes, prepared.measurement.nodes))
            //         throw new SurfaceChangedError("compaction: session surface changed during summarization");
            //   ⇒ 摘要期间只要 surface 动了**一个节点**，整次压缩就作废。
            //     `void` 让它并行跑，而 agent 正在一步步推进 surface ⇒ **撞车是确定性的、不是偶发**。
            //   唯一的「成功」是赶巧碰上 surface 静止的窗口（比如用户发问、我这步没动 surface）。
            //
            //   ★ 内核自己怎么做的（`compactIfNeeded`）：`await this.compactRegion(...)` —— **阻塞**。
            //     所以正确做法就是**同步 await**：让 pre-step 这一拍停住，等摘要落地再继续下一步。
            //     代价是这一步变慢几十秒，换来的是**它真的会成功**。宁可慢，也不要"看着有开关却从不生效"。
            //   ★ 防重入仍由 `state.turnCompact` 的 `pressing` 相位兜底 —— 它现在只是冗余保险，
            //     不再是主要机制（await 之后本来就不会并发）。
            return (async () => {
              const kid = String(agent?.session?.header?.id ?? "");
              try {
                // ★ projectInfo 只能在这里现取（上面的 `info` 还没算出来）。
                const root = projectRootOf(agent);
                const pi = root === undefined ? undefined : inspect(root);
                const r = await runTurnCompact(ctx, state, agent, capsule, pi);
                if (r.compacted === true) {
                  state.turnCompact.set(kid, { phase: "done", at: Date.now() });
                } else {
                  // ★★★★★ 2026-10-18（D265）：失败留成 `failed`，**不再 delete**。
                  //   理由见 `part3.js` 的 `midTurnCompactGate` 那段：delete 会让
                  //   **下一步 pre-step 就重试**（实测间隔只有 21~27 秒），而每次失败收尾
                  //   都在 `turn/end` 之后落盘 ⇒ 每试一次多一个坏档窗口。
                  //   留 `failed` ⇒ 本回合内不再试；`turn/end` 会清掉它 ⇒ 天然"隔一回合再试"。
                  //   ★ 这里与 part3 各写一次不是重复：本闭包**可能先于** part3 的分支返回，
                  //     中间不留任何"相位移空"的窗口（留空 = 下一步就能重试）。
                  state.turnCompact.set(kid, {
                    phase: "failed",
                    at: Date.now(),
                    reason: r?.reason,
                  });
                }
                return r;
              } catch {
                // ★ D265：抛异常同样留 `failed`（原先是 delete ⇒ 下一步立刻重试）。
                try {
                  state.turnCompact.set(kid, { phase: "failed", at: Date.now(), reason: "throw" });
                } catch {
                  /* 留不下也只是退化成"多试一次"，不影响主流程 */
                }
                return { compacted: false, reason: "throw" };
              }
            })();
          },
        });
      } catch {
        /* 中途压缩的编排失败绝不影响注入本身 */
      }
      try {
        const sid = agent?.session?.header?.id;
        if (typeof sid !== "string" || sid === "") return decision;

        // ★★★★★ 2026-10-13（D176，用户拍板）：**子代理完全无视本插件** —— 最前、最外的一道豁免。
        //
        //   用户原话（逐字）：*"所有的子代理不用遵循插件，可以完全无视。他们是一次性的，
        //   之前有一个派了一大堆子代理的对话，饱受其苦。"*
        //
        //   ★ 为什么必须堵在这里（而不是各分支各判一次）：
        //     这条 waterfall 是**本插件一切注入的唯一入口**（台账全文 / 水位提醒 /
        //     回合末义务 / 压缩合同 / 胶囊重注，全都从这里出去）。
        //     ⇒ 堵在入口，等于**一次性豁免全部**；分散去判，必然漏掉将来新加的那条。
        //
        //   ★★ 为什么以前没堵（这是真缺陷、不是设计）：`isLiveRootAgent()` 这个判据
        //     **早就存在**（L8943），但只用在三处 **弹卡片** 的地方（四选一 / 合规卡 /
        //     第一轮卡）⇒ 结果是"子代理不弹卡，但**照样被注入**"。
        //     ★ 用户当时（本机实测）不得不**在每个子代理的 prompt 里手写**
        //       "绝对不许调用任何 ledger_* 工具""忽略水位义务话术" ——
        //       那正是这条缺陷的代价：**把插件该做的事变成了用户的工作量**。
        //
        //   ★ 失败方向刻意沿用 `isLiveRootAgent` 的 `return true`（取不到 `agents` 服务
        //     就当成 root）—— 对"豁免"这个动作，**保守方向是"照旧注入"**：
        //     宁可子代理多收一次，也不能因为服务缺失就让用户的 root 会话**失去记忆**。
        // ★★★★★ 2026-10-13（D176）：判据换成**唯一出口** `shouldHandleSession()` ——
        //   它既认 `agents.roots()`（服务在时），也认 `header.parentSession`（会话自带，
        //   服务不在时仍然可靠）。两个入口写两套判据 = 必然在某个内核版本上分叉（D170 判据）。
        if (!shouldHandleSession(agent)) return decision;

        const root = projectRootOf(agent);
        if (root === undefined) return decision;

        // ★★★ 2026-10-12（D126 收窄）：给每一拍盖一个**步号**。
        //   闸门要用它回答"这次提醒是本拍发的、还是上一拍发的"——
        //   光比 `Date.now()` 区分不了（同拍时提醒必然更晚一点点，看着与"上拍"一样）。
        // ★★★ 2026-10-12（D131）：`stepSeq`/`stepKey` 随 `flushOwedAt` 一起清掉了
        //   （它只服务 D126 那个"同拍/上拍"判据，而那整段已成死代码）。
        //   ★ 若将来又要判"某一拍"，**重新引入时务必连带把它写进清账路径**。

        const info = inspect(root);
        // ★★★★★ 2026-10-15（D211）：把**本对话的 sid** 挂进 info —— 变更基线要按"项目根 + 对话"
        //   存（探针证明：只按项目根存 ⇒ **同项目的第二个对话收不到「刚改过」**）。
        //   ★ 只在这一个入口挂（注入链唯一取 info 的地方）⇒ 不散落、不各写一份。
        info.sid = String(sid);
        const focus=sessionFocus(state,String(sid),root);
        const pending = state.pending.get(String(sid));
        // 压缩刚跑完 ⇒ 强制重注一次（指纹会比不出来，见 renderInjection 情形 Z）。
        //   ▶ 其余 2 行详注已抽到 源码注释/index.md（原 index.js:467-469）
        const reinjectSet = state.reinject.get(String(sid));
        const armedRoot = `compacted:${info.projectRoot}`;
        const armedAny = "compacted:*";
        // ★★★★★ 2026-10-13（D161）：**两条判据取或**。
        //   · 内存标记：本进程内刚压完，最及时；
        //   · 日志推出：**跨重启**仍然有效 —— 内存标记随进程消失正是 D161 真机缺陷。
        //   ★ 取 `||` 而不是替换：两者覆盖的时段不同（内存覆盖"压完但还没走到 pre-step"，
        //     日志覆盖"压完 + 重启"），任何一种单独用都会漏掉一段时间。
        //   ★ 日志判据 `undefined`（读不到）时**不参与**，由内存判据决定 —— 绝不猜。
        const afterCompaction =
          (reinjectSet !== undefined && (reinjectSet.has(armedRoot) || reinjectSet.has(armedAny))) ||
          compactVsInject(agent) === true;

        // ★★★★★ 2026-11-21（D401）：**尾置自检钩子（L-1）** —— 零 AI、条件触发、独立短块。
        //
        //   ★ 它治的是用户 2026-11-18 亲口点的那个缺陷（逐字）：
        //     *"无法让模型真正无感的记住所有细节，持续推进，你看现在就需要我提醒了。"*
        //     病灶不是"记不住数字"，是**该在开口前查一下原文，却直接开口了**
        //     —— 于是把「压缩线 70%」当成任意值，"发现"了一个不存在的缺陷。
        //
        //   ★★ 为什么**不能**拼进 `renderInjection` 里（工程硬约束，不是审美）：
        //     那一整段受**指纹去重**保护 —— 台账没变就一个字都不发。
        //     钩子挂在里面 ⇒ **台账越稳，钩子越不出现**，正好把最需要它的回合漏掉。
        //     ⇒ 大块照旧（保住 prompt 缓存），钩子只在末尾**追加**这一小段（D150：追加型只为自己付费）。
        //
        //   ★★★ 为什么**条件触发**而不是常驻：报告 001 引的消融实测里，
        //     `Always inject` 比"选择性静默"在 Airline 域上**低 6.0 个点**（72.0 vs 78.0）——
        //     多余干预**不只是冗余，是有害的**：它会凭空提出一个"你该核查"的疑虑。
        //     四类触发信号与"查过即静默"都在 `lib/epilogue.js`（纯函数，自检直接喂它）。
        //
        //   ★ 失败方向：取不到就**不发**（`hook = undefined`）。宁可少一句提示，
        //     也不能因为钩子出错把整次注入搞砸 —— 与这个函数其它所有旁路同一条纪律。
        let hook;
        try {
          const recHook = state.epilogue.get(String(sid));
          const trg = detectEpilogueTriggers({
            userText: recHook?.text,
            afterCompaction,
            alreadyQueried: recHook?.queried === true,
            sent: recHook?.sent === true,
            enabled: currentSettings().epilogueHook !== false,
          });
          hook = renderEpilogueHook(trg.labels);
        } catch {
          hook = undefined;
        }
        // ★ M94 / M96：模型或端换了 ⇒ 此前投递过的材料可见性未知，按压后口径处理（先给短入口）。
        const mapCtx = (() => {
          try {
            const modelId = modelIdOf(agent);
            const modelChanged = Boolean(modelId && focus.mapModel && modelId !== focus.mapModel);
            if (modelId) focus.mapModel = modelId;
            return { modelId, modelChanged };
          } catch {
            return { modelId: null, modelChanged: false };
          }
        })();
        // ★ V5 尾置动态唤醒（决策 ≤3 + 经验教训 ≤2 微胶囊，独立于主指纹去重、零额外 AI）
        let v5Recall;
        try {
          if(!silentBecauseDecided(info))v5Recall = computeV5TailRecallStage(state, String(sid), info, focus, afterCompaction,agent,mapCtx);
        } catch {
          v5Recall = undefined;
        }

        // ★ M18 / M19 / M73 / M75：开局全貌 / 压后注记 —— 复验报告指出这两块此前**只有定义与测试直调**，
        //   生产路径没有调用；这里补上真实接线（压后优先停点与时间差并排 + 全图入口）。
        //
        // ★★★ 2026-12-24（回归修复）：这两块**只是"随车注记"，绝不单独造一次注入**。
        //   🔴 病：旧写法只看 `focus.mapOpeningSent`（**只有真送达才置位**）⇒
        //     首步注入若被预算裁剪（注记没跟着送出去），下一步会**重新造一份**，
        //     而那一步往往什么都不该注（台账没变 / 水位没到线 / 重注已入日志）
        //     ⇒ 同时打破三条既有保证：
        //       ① 不到水位线不注入（情形 12「25% 不提醒」）；
        //       ② 同一回合不重复注入（30h「第二次 pre-step 没有任何注入」）；
        //       ③ 重注写进日志之后自消费（情形 65③）。
        //   ⇒ 正解两层：
        //     (a) **会话首步才造开局全貌**：`sessionAlreadyInjected()` 为真 ⇒ 这个会话早就注过 ⇒ 不再造；
        //     (b) **只随车、不单独注**（见下面 append 处）：本步没有别的注入 ⇒ 注记也不发。
        //   ★ M18/M19 功能不变：新会话首步（那一刻必然有台账注入）与压后/换模型那一步
        //     （那一刻必然有重注或短入口）照旧各给一次。
        let mapOrientation = "";
        let compactSummary = '';
        let mapOrientationKind = "opening_overview";
        try {
          const mapAfterCompact = afterCompaction === true || mapCtx.modelChanged === true;
          if (info.activeExists && !silentBecauseDecided(info)) {
            if (mapAfterCompact) {
              mapOrientationKind = "post_compact_note";
              compactSummary = visibleCompactSummary(agent?.session);
              let priorStopPoint = "";
              let priorStopAt = "";
              try {
                const hot = readV5HotSessions(memoryBaseOf(info, info.projectRoot));
                const prior = (Array.isArray(hot) ? hot : []).find(
                  (s) => s?.sessionId === String(sid) && (s?.cursor || s?.nextAction)
                );
                if (prior) {
                  priorStopPoint = [prior.cursor, prior.nextAction].filter(Boolean).join(" · ").slice(0, 200);
                  priorStopAt = prior.updatedAt || "";
                }
              } catch {
                /* 停点读不到就只给全图入口 */
              }
              mapOrientation = renderPostCompactMapNote(info, {
                summary: compactSummary,
                priorStopPoint,
                priorStopAt,
                latestUserReply: focus.task || "",
                latestReplyAt: focus.taskAt || "",
                modelChanged: mapCtx.modelChanged === true,
              });
            } else if (focus.mapOpeningSent !== true && !sessionAlreadyInjected(state, agent, sid)) {
              // ★ M18：只有**这个会话还没注过**时才给开局全貌。
              //   「已经注过」= 本进程指纹/一次性标记已有，或会话日志里已有本插件的注入
              //   （后者跨重启仍有效，与 `compactVsInject` 同一原则：日志是只追加真源）。
              mapOrientation = renderOpeningMapOverview(info);
            }
          }
        } catch {
          mapOrientation = "";
        }
        finalizeMapPacket = (delivered, reason) => {
          try {
            v5Recall?.mapFinalize?.(delivered, reason);
          } catch {
            /* 审计失败不影响注入 */
          }
        };
        finalizeMapOrientation = (delivered, reason) => {
          try {
            if (!mapOrientation) return;
            auditMapOrientation(info, {
              sessionId: String(sid),
              model: mapCtx.modelId,
              kind: mapOrientationKind,
              delivered,
              reason,
            });
            if (delivered === true && mapOrientationKind === "opening_overview") focus.mapOpeningSent = true;
          } catch {
            /* 同上 */
          }
        };
        finalizeMapStep = (delivered, reason) => {
          finalizeMapPacket(delivered, reason);
          finalizeMapOrientation(delivered, reason);
        };

        let text;
        if (pending !== undefined) {
          // 真实投递后才撤销，窗口不足时保留。
          text = renderInjection(info, pending, undefined, undefined, undefined, sid);
        } else if (afterCompaction) {
          // ★ 压缩后重注：**绕过指纹去重**，且消费掉本次标记。
          //   ★★★ 2026-10-13（D161）：**必须用 `?.`** —— 走"日志推出"那条路时
          //     `reinjectSet` 可能是 `undefined`（重启后内存空）⇒ 原写法会 **TypeError**。
          //     ★ 这就是本项目的"回退路径也要修"：新判据开了一条旧代码没设想过的路，
          //       而那一路上的清理语句是按"标记一定存在"写的。
          // 高保真胶囊：优先用**压缩前抓好并存在 state 里的那一份**（那是本次压缩
          const snap = state.capsuleSnapshot.get(String(sid));
          // ★★★★★ 2026-10-15（D215）：**"谁压的"取这里，不取"有没有快照"**。
          //   ★ 为什么必须分开（91⑥b 当场抓到的谎报）：本修复让官方那次**也有快照**了
          //     ⇒ 原来那句 `ours: snap !== undefined` 会把官方压的写成
          //     「**本插件**主动执行了一次压缩」。
          //   ★ 消费掉（删除）：它只描述"紧接着那一次压缩"，与 `hfSource` 同一口径。
          const oursFlag = state.compactionOurs?.get(String(sid)) === true;
          // ★★★★★ 2026-10-13（D161）：`snap` 取不到时（**跨重启必取不到** ——
          //   `capsuleSnapshot` 也是内存态），先把**盘上的素材**补回内存再渲染。
          //   ★ 不补会怎样：`renderCapsule(info, undefined)` 直接返回 `undefined`
          //     ⇒ 这个分支渲染出**空胶囊** ⇒ 形态上"回来了"，内容上只有台账。
          //     ★ 真机取证：那条注入（seq 55689）里一条 `_ledger-log/.../capsules/`
          //       路径都没有（连"逐字原件"行都没有），与这里对得上。
          //   ★ 复用 D61 的 `hydrateCapsuleMemory`（它已处理"内存空 ⇒ 用盘上那份建骨架"），
          //     不另写一套合并 —— 两套判据必然分叉（D59 的老坑）。
          if (snap === undefined) {
            try {
              if (capsule !== undefined) hydrateCapsuleMemory(capsule, String(sid));
            } catch {
              /* 补不回来就按"没有胶囊"走，绝不许挡住重注 —— 台账仍在 */
            }
          }
          // ★ 「反复追究」模式：AI 自己分的 keep 桶，**消费掉**（同胶囊，描述"紧接着那一次压缩"）。
          const tri = state.triageKeep.get(String(sid));
          //   `recordShadowedIndex` 没被调用过。这里就地补记一次（幂等：按 summarySeq 去重）。
          //   ★ 这是"推"而不是"等它来查"（D46）—— 若不补，官方压缩掉的段就**永远不会**出现在索引里。
          recordShadowedIndex(state, String(sid), agent, "official");
          const afterBiOpts = (() => {
            const sidKey = String(sid);
            const rec = state.blockWeights?.get(sidKey);
            const answers =
              rec !== undefined && rec.root === info.projectRoot ? rec.byHash : undefined;
            return { modelAnswers: answers, afterCompaction: true, remember: true };
          })();
          text = renderInjection(
            info,
            undefined,
            {
              capsule: snap ?? renderCapsule(info, capsule?.get(String(sid))),
              // ★★★★★ 2026-10-15（D215）：**这是"谁压的"，不是"有没有快照"**（见 `compactionOurs` 的注释）。
              ours: oursFlag,
              keep: tri?.items,
              shadowedIndex: renderShadowedIndex(state, String(sid), agent),
            },
            undefined,
            afterBiOpts, sid
          );
          // ★★★★★ 2026-10-13（D161）：**重注也要记指纹**，否则下一步会**再整份注一遍**。
          //
          //   ★ 这是情形 65③ 抓出来的真缺口（不是夹具问题）：
          //     重注走的是独立分支、**绕过了**下面的指纹去重，但它**没有把新指纹写回去**。
          //     ⇒ 下一步进入 `else` 分支：`lastFp` 还是旧的（或 undefined）⇒ 判成"变了" ⇒ 又注一遍
          //       （≈ 5000 tok，且**把 prompt 缓存打穿** —— 那正是我们一直在省的东西）。
          //   ★ 为什么平时没暴露：一般压缩前都已经有过普通注入 ⇒ 指纹是旧的"内容相同"值 ⇒
          //     下一步比得中。**只有"重启后紧接着重注"这一路**（即 D161 那种场景）才踩到 ——
          //     而它恰好是这条修复自己新开出来的路。
          //   ★ 判据：把这里删掉 ⇒ 情形 65③ 当场红（期望 0、实际 1）。
          if (isFreshProject(info)) {
            // 全新项目走 `injected`（与下面 `else` 分支同一口径），避免两套判据分叉。
            const seen65 = state.injected.get(String(sid)) ?? new Set();
            seen65.add(`fresh:${root}`);
            state.injected.set(String(sid), seen65);
          } else {
            state.fingerprint.set(String(sid), fingerprintOf(info));
          }
        } else {
          // 没变化就别重复注入 —— 去重靠"指纹 + 文本"两道。
          const fp = fingerprintOf(info);
          const lastFp = state.fingerprint.get(String(sid));
          const fresh = isFreshProject(info);
          // 全新项目：每会话提一次就够（用户拒绝后不再追问）。
          const onceKey = fresh ? `fresh:${root}` : undefined;
          const seen = state.injected.get(String(sid)) ?? new Set();
          // ★ 这里**不能 return**：要掉下去走压力检查那段，否则"台账没变"的回合
          //   永远发不出水位提醒（情形 12 抓到的正是这个 bug）。
          const skip =
            (onceKey !== undefined && seen.has(onceKey)) ||
            (onceKey === undefined && lastFp === fp);
          if (!skip) {
            // ★★★ 2026-10-11（用户：*"我们现在好像没那么顺畅和无感"*）：
            //   **别把模型自己刚写的东西再注回去一遍。**
            //
            //   病（已量化，`tools/_probe-noise.mjs`）：台账注入 **320 条 / 2,560,439 字符**，
            //   而**最近每条 ≈ 19,000~21,000 字符 ≈ 5,000 tok** —— 因为台账已 **343 行**，
            //   而**每次改动都重注整份**。分类结果：
            //     · 「**只有台账全文**」占 **54.9%**
            //     · 其中**紧跟在我们自己的写入工具之后**的占全部字符 **24.2%**（110 条）
            //   ⇒ 那 110 条是**纯冗余**：模型刚写完那一刻，正文就在它自己的 tool-call 里，
            //     它**已经知道**了 —— 再注一遍 5,000 tok 只换来"更吵、更不无感"。
            //
            //   ★ 怎么判"是不是我们自己的改动"：`state.ledgerTouched` 只在
            //     **台账写成功**时被 `noteLedgerTouched` 立起来（write / archive 两处收口）。
            //     ⇒ 它有记录 = 这次变化是本会话自己写出来的。
            //   ★ 为什么**只查不取**（`has` 而不是 `takeTouched`）：回执那一段（本轮更后面）
            //     要 `takeTouched` 把它消费掉并生成内部回执。
            //     ⇒ 本步于是变成"**只有一句回执**"（几百字符），而不是"整份台账 + 回执"。
            //   ★ 跨会话改动（别的会话写的）**没有**这个记录 ⇒ 照旧注全文 ——
            //     那种变化模型**真的不知道**，不能省（D55/D56 的诉求正是"要让它知道"）。
            //   ★ 先去重再判自招（顺序要紧）：指纹**必须**照样更新，否则下一步
            //     会拿旧的 `lastFp` 再比一次，又注一遍 —— 等于修复被自己绕过。
            if (onceKey === undefined) state.fingerprint.set(String(sid), fp);
            else seen.add(onceKey);
            state.injected.set(String(sid), seen);

            const selfCaused = state.ledgerTouched.has(String(sid));
            // ★★★ 关键（我第一版这里写错过，记下来）：**不能只留空** ——
            //   本函数的**末尾**有一道 `if (text === undefined) return decision;`，
            //   那一段**整段被跳过** ⇒ **压缩也跟着不发生**。
            //   ★ 实测：第一版"不注全文"⇒ `regionCalls` 恒 0（五个用例变红），
            //     根因就是这条链 —— **不是夹具的问题，是我把压缩也一起挡掉了**。
            //   ⇒ 所以正解是**注一份短版**（回执/索引即可），把 `text` 撑起来，
            //     让后面那两段照常跑。
            // ★★★★ 2026-10-12（D136 步 3）：把**区块级注入**需要的那几样交给渲染层。
            //
            //   ★ 为什么在这层组装而不是在渲染层自己去取：
            //     · `state` 只在这里可见（渲染层是纯函数，本文件一贯这么分）；
            //     · `prevBlocks`（上一次的块）必须**在本次重算之前**取，
            //       否则"变了哪些块"永远算成"全变了"（那会让安全绳①失效 ⇒ 每次全注）。
            //   ★ `modelAnswers` 只认 **root 相同**的那一份：块哈希是**项目内容**的地址，
            //     张冠李戴会把 A 项目的判分用到 B 项目上。
            //   ★ 取不到任何一样 ⇒ **不传** ⇒ 渲染层按"没判分"走兜底必注（宁可多注）。
            const biOpts = (() => {
              const sidKey = String(sid);
              const rec = state.blockWeights?.get(sidKey);
              const answers =
                rec !== undefined && rec.root === info.projectRoot ? rec.byHash : undefined;
              // ★ 快照用**模块级** Map（不是 state）：它描述"这个会话的上下文里现在有什么"，
              //   生命周期与插件进程一致即可，不需要跟着 state 重置。
              let prev = blockSnapshots.get(blockSnapshotKeyOf(info)) ?? blockSnapshots.get(info.projectRoot);
              if (!Array.isArray(prev)) prev = undefined;
              return { modelAnswers: answers, prevBlocks: prev, remember: true };
            })();
            text = selfCaused
              ? renderCompactInjection(info, renderShadowedIndex(state, String(sid), agent))
              : renderInjection(info, undefined, undefined, renderShadowedIndex(state, String(sid), agent), biOpts, sid);
          }
        }

        // ── 需求 ②⑳：上下文水位到 30/50/70% 时各提醒一次 ────────────────────
        //   ▶ 其余 6 行详注已抽到 源码注释/index.md（原 index.js:651-657）
        if (text === undefined) {
          const pressure = measurePressure(ctx, agent);
          if (pressure !== undefined) {
            const key = String(sid);
            let fired = state.pressureNotified.get(key);
            if (fired === undefined) {
              fired = new Set();
              state.pressureNotified.set(key, fired);
            }
            // ★ 档位来自设置（默认仍是 0.3/0.5/0.7，与旧行为逐字一致）。
            //
            // ★★★★★ 2026-10-17（D240，用户拍板）：**用户自定义 + 强制 70% 档**
            //   ⇒ 走唯一出口 `effectivePressureTiers`，**不再直接吃设置值**。
            //
            //   用户原话：*"自定义也不应该只保留三档，可以是两档，可以是一档
            //   甚至一档水位都不设定，但是不管用户怎么设定，插件里面强制设定一个 70% 的水位提醒。"*
            //   ⇒ ★ 所以这里**不许**写 `currentSettings().pressureTiers` ——
            //     那样用户把档位清空就等于**把安全网也清空了**（D236 的事故形态）。
            const tiers = effectivePressureTiers(currentSettings().pressureTiers);
            // ① 掉回某档之下 ⇒ 该档重新武装（压缩之后三档都会被清掉）。
            for (const t of [...fired]) {
              if (pressure.ratio < t) fired.delete(t);
            }
            // ② 取"已到线、且还没提醒过"的**最高**那一档。
            //   ▶ 其余 2 行详注已抽到 源码注释/index.md（原 index.js:681-683）
            const hit = tiers.filter((t) => pressure.ratio >= t && !fired.has(t)).at(-1);
            if (hit !== undefined) {
              // ③ 发了高档 ⇒ 比它低的档一并记为已发，否则下一步会补发一条 50%，
              //    在 75% 的水位上给出"照常干活"的旧指令。
              for (const t of tiers) if (t <= hit) fired.add(t);
              // ★★★★★ 2026-10-24（用户口述规范第 13 点 · 第三条独立出口）：
              //   **用户已决定"这个目录不要台账" ⇒ 水位提醒也不发。**
              //
              //   🔴 为什么这里必须单独守（不能只靠 `renderInjection` 那个守卫）：
              //     水位提醒是**独立**的一条路 —— 它在 `text === undefined`（本步没内容变化）
              //     时才触发，**根本不经过** `renderInjection`。
              //     ⇒ 探针实测：无台账目录仍收到 **1644 字符**的水位提醒。
              //     ★ 这正是"同一件事的多个出口只堵了一个"的典型：注入堵了，这条没堵。
              //
              //   ★ 判据与 `renderInjection` **同一个纯函数**（`silentBecauseDecided`）——
              //     两处各写一套必然分叉，本项目已栽过多次（F05 就是"检测认通配、修复只比字面名"）。
              //     ⇒ 这里只调它，不重复实现判据。
              if (silentBecauseDecided(info) || !receiptPolicy(info).available) {
                // 什么都不发：直接把这次提醒当作"已发过"，避免每步重算。
                finalizeMapStep?.(false, "无可用台账或已选择静默，不催写");
                return decision;
              }
              text = renderPressureNotice(info, pressure, hit);
              // ★★★★★ 2026-11-11（D383，用户拍板"选项 B + 不抢先压"）：**顺手说清
              //   「我们那条线到底走不走得到」** —— 这是实测出来会误导人的地方：
              //   本机 opencode-go 两条模型声明 `maxTokens: 384000`，内核阈值被压到 55%
              //   ⇒ 面板上那个 70% **永远走不到**，用户只看到"提前压了"却不知为什么。
              //   ★★ 只**说**不**改**：用户明确否掉了"硬把我们的线压到内核线之前"
              //     （那样压缩会太勤）；而内核那次**同样有逐字胶囊与台账重注**（D215 已接好）
              //     ⇒ 走不到也不丢信息，这一点必须一起讲，否则等于制造焦虑。
              try {
                const rep = compactLineReport(pressure, currentSettings().highFidelityCompactRatio);
                // ★★★★★ 2026-11-19（D398）：**两个分母一直印出来**。
                //   🔴 病（用户 2026-11-18 亲口报的）：他眼里 **69%**、模型算出 **87%**，两边都没错
                //     —— 一个分母是**窗口**，一个是**内核线**。模型只看到一个数时，就会把它当成"另一个数在骗人"。
                //   ★ 判据：**两个分母都给出来，并各自标明分子/分母**，别只说"两个都对"（那还是让人猜）。
                if (rep !== undefined) {
                  text +=
                    `\n★ **两个分母，别混称"水位"**：① **窗口占用 ${Math.round(pressure.ratio * 100)}%**` +
                    `（${pressure.total} / 窗口 ${pressure.window} —— **面板与本插件那条线用的都是这个**）；` +
                    (rep.kernelTokens > 0 ? `② **已用量占估算内核线的 ${Math.round(pressure.total / rep.kernelTokens * 1000) / 10}%**（${pressure.total} / ${rep.kernelTokens}）。\n` : '② 当前预留不足以估算有效内核线。\n');
                }
                if (rep !== undefined && rep.reachable === false) {
                  text +=
                    `\n输出预留 ${rep.maxTokens ?? '未知'} token。估算内核线低于插件设置的 ${rep.ourPct}%，内核可能先压缩，插件仍会尝试保存胶囊并重注台账。\n`;
                } else if (rep !== undefined) {
                  // ★ D398：成立这一支**原来一个字都不说** ⇒ 机器算得出"谁先压"却从不告诉模型，
                  //   正是本次事故里"70% 是不是缺陷"那句话的空白处。
                  text +=
                    `\n插件设置线 ${rep.ourPct}%，估算内核线 ${rep.kernelPct}%。达到插件设置线后，是否自动压缩还取决于开关、收尾检查和宿主状态。\n`;
                }
              } catch {
                /* 量不出来就照旧只发原提醒 —— 绝不因为多一句解释把提醒搞挂 */
              }
              // ★★★ 2026-10-12（D129，用户拍板）：**不再在这里立"欠一次落盘"的义务**。
              //
              //   用户原话：*"然后去除三个节点的义务。以防模型被卡。"* —— 经澄清，
              //   他指的是**水位三档（30/50/70）提醒所带来的落盘义务**。
              //
              //   ★ 为什么这一条会把模型**卡死**（不是理论，是本机的真事故）：
              //     `flushOwedAt` 一旦立起，`flushBeforeCompact` 就**不许压缩**，
              //     直到它写出台账；而**它可能永远不去写那一笔**（它不觉得自己到了节点）。
              //     ★ 本机前科：D59 —— 一条义务（分流）没被履行，**拦了近 4 小时、零次压缩**。
              //
              //   ★★ 那"压缩前必先记台账"这条铁律怎么守？—— **靠周期闸门，不靠这条义务**：
              //     下面那两条（`flushedAt > lastCompactCycleAt`，即"自上次压缩以来落过盘吗"）
              //     是**不依赖"我们开口要过"**的判据 ⇒ 它同样会拦住"一步没写就压"。
              //     ⇒ 两条义务的区别：周期闸门问「**你有没有写过**」（客观、它自己知道），
              //       而欠账闸门问「**我们让你写之后你写了吗**」（它无法观测的顺序 —— D126 的教训）。
              //   ★ 所以删掉的是**后者**（会卡死的那条），**前者完整保留**。
              void hit;
            }
          }
        }

        // ── 需求 ㉑：70% 水位 ⇒ 记完台账与日志后，跑**我们自己的高保真压缩** ──
        //   ▶ 其余 18 行详注已抽到 源码注释/index.md（原 index.js:1068-1086）
        const hfSettings = currentSettings();
        // ★★★ 2026-10-12（承 D93/D89-2b，**同一个病的第二条路**）：
        //   这里原来也挂着 `text !== undefined` —— 意思是"**本步恰好有注入**才去排队全量"。
        //   ⇒ 后果同型：水位过了全量线、但这一步没有注入 ⇒ **不排队** ⇒
        //
        //   这正是纪律第 12 条的形态（**"修了一条路" ≠ "修了这个病"**）。
        //
        // ★ 修法对称：`text` 为空时**先探一次水位**（纯读、零副作用）——
        //   若已过全量线，就**自造一句**撑起 `text`，让下面的编排照常跑。
        if (
          text === undefined &&
          !silentBecauseDecided(info) &&
          hfSettings.highFidelityCompact === true &&
          hfSettings.autoCompact === true
        ) {
          try {
            const probe = measurePressure(ctx, agent);
            const key0 = String(sid);
            // ★★★ 2026-10-12（D129）：**水位掉回全量线之下 ⇒ 重新武装兜底**。
            //
            //   原来的病（新发动机制下会立刻暴露）：`hfCompacted` 一旦置真就**本会话永不再清**
            //   ⇒ **全量兜底一辈子只响一次**。而新机制下模型会大量压缩、水位反复涨回 75%
            //   ★ 与 `pressureNotified` 的档位重新武装**同一条设计**
            //     （那边写着"压缩之后水位会掉回去，届时会重新武装"）—— 这里补齐同一性质。
            //   ★ 为什么判据是"掉回线下"而不是"时间到了"：只有掉回去才说明**上一轮全量真的生效了**；
            //     只看时间会让它在水位仍高时反复排队（连环重压）。
            if (probe !== undefined && probe.ratio < hfSettings.highFidelityCompactRatio) {
              state.hfCompacted.delete(key0);
            }
            if (
              probe !== undefined &&
              probe.ratio >= hfSettings.highFidelityCompactRatio &&
              state.hfCompacted.get(key0) !== true &&
              state.hfCompactAfterTurn.get(key0) === undefined
            ) {
              // ★ 自造一句**如实**的注入（不是凑数：它说的就是"水位到了、我要压了"）。
              if (receiptPolicy(info).available) text =
                `\n\n---\n**本插件注意到水位已到 ${Math.round(probe.ratio * 100)}%` +
                `（≥ 全量线 ${Math.round(hfSettings.highFidelityCompactRatio * 100)}%）** —— ` +
                `本步原本没有别的注入，插件为了不让安全网拖到内核自动压缩那一次，` +
                `**自己起了一次**。\n`;
            }
          } catch {
            /* 探不到就当"没到线"，照旧什么都不做（宁可晚一次，也不凭猜测发注入） */
          }
        }
        if (
          text !== undefined &&
          hfSettings.highFidelityCompact === true &&
          hfSettings.autoCompact === true
        ) {
          try {
            const pressure2 = measurePressure(ctx, agent);
            const key = String(sid);
            const oursDone = state.hfCompacted.get(key);
            if (
              pressure2 !== undefined &&
              pressure2.ratio >= hfSettings.highFidelityCompactRatio &&
              oursDone !== true &&
              // ★★★ 2026-10-11 修 A4（审计员 001/002 指出，自检盲区）：
              //   **已经在队列里就别再排一次** —— 这一条替代了原来那句
              //   `hfCompacted.set(key, true)`。
              //   ★ 为什么原来那样写是**错的**：`hfCompacted` 的语义是
              //     「**本会话已经压过一次全量**」，而排队时**根本还没压**。
              //     一旦 idle 那一步 `compactNow` **抛异常/超时**，标志就永远停在 true
              //     这正是 D59 的同型病灶：**把"打算做"记成了"已经做完"**。
              //   ⇒ 现在：排队**不置**完成标志；「已排队」由队列本身表达
              //     （避免每个 pre-step 重复排队/重复注入提示）。
              state.hfCompactAfterTurn.get(key) === undefined
            ) {
              // ① 压缩前抓好胶囊（并推进快照，供压缩后重注用）。
              const snap = renderCapsule(info, capsule?.get(key));
              if (snap !== undefined) state.capsuleSnapshot.set(key, snap);
              // ② 记下"等 idle 时压"的意图（带来源，便于日志区分是谁排的队）。
              //   ▶ 其余 2 行详注已抽到 源码注释/index.md（原 index.js:1179-1181）
              state.hfCompactAfterTurn.set(key, { at: Date.now(), ratio: pressure2.ratio, source: "auto:70%" });
              // ③ 在本次注入末尾**告诉 AI** 这件事（它会随台账一起进上下文）。
              //   ▶ 其余 2 行详注已抽到 源码注释/index.md（原 index.js:1183-1185）
              const pct = Math.round(hfSettings.highFidelityCompactRatio * 100);
              // ★★★ 2026-10-12（D129）：**合同式告知**（规格①⑤）——
              //   不只说"我要压了"，还要说清**这条线本身**是合同的一部分：
              //   模型据此知道"到多少必须收尾、不然后果是什么"，从而**主动**在到线前压。
              // ★★★★★ 2026-10-13（D179 硬门）：**文案必须按硬门分两套，且硬门下要"非常强烈"**。
              //   用户原话：*"必须强制模型在回合即将结束的时候，调用工具进行维护，不然的话，
              //   什么都没做，就直接被压缩了，就麻烦了。"* + *"同时也要注入非常强烈的信息，
              //   让模型主动去干。也就是两个都要。"*
              //   ★★ 旧文案这里写「这一档是**兜底**：正常用法是你自己先调 `ledger_compact`」——
              //     （与 D174 同型的漏网处，**这次在压缩编排的文案里**）。
              const hardGate = hardMaintenanceGateOn();
              if (receiptPolicy(info).available) text +=
                "\n\n---\n**本插件即将执行一次高保真压缩**（水位 " +
                Math.round(pressure2.ratio * 100) +
                "% ≥ " +
                pct +
                "%）：满足条件后由插件压缩，无需手动触发；压缩完成后台账与这份" +
                "逐字胶囊会重新注入。\n" +
                (hardGate
                  ? "★★★ **按顺序补齐本项目回执，不要重复有效步骤。**\n" +
                    "· 用 `ledger_write` 把当前状态写进台账（启用 L1 时再写一条 `ledger_log_write`）；\n" +
                    "· 用 `ledger_triage` 分三个桶（`keep` / `stash` / `drop`）。\n" +
                    "★★ **这是硬门：常规全量压缩要先落盘、完成已启用的 L1 和分流**。紧急旁路或内核先压时，胶囊不能代替未写的进展。\n" +
                    "⇒ 补齐后将重新检查水位与回执。\n"
                  : "★ 这一档是**兜底**：正常的用法是**你自己在到线前**先调一次 " +
                    "`ledger_compact`（把用过的旧历史折起来），兜底只在你没来得及调时接管。\n" +
                    "★ 所以**现在请确保这一轮的进展已经用 `ledger_write` 落盘**，" +
                    "并写一条 L1 活动日志摘要（`ledger_log_write`）。\n");
            }
          } catch {
            /* 高保真压缩的编排失败绝不影响注入本身 */
          }
        }

        // ── 需求 ⑲：内部回执只供模型核对，不要求另发可见消息。
        //   ▶ 其余 10 行详注已抽到 源码注释/index.md（原 index.js:1223-1233）
        {
          const rec = takeTouched(state, String(sid));
          const touchedText = renderTouchedForAi(rec);
          if (touchedText !== undefined) {
            text = text === undefined ? touchedText : `${text}\n\n---\n\n${touchedText}`;
          }
        }

        // ── ★★★★★ 2026-10-18（D248）：**压缩失败必须告诉模型一次** ────────────
        //
        //   ★ 用户原话（要的正是这个）：*"去检查一下吧。检查了，顺便修一下。"*
        //     而那次失败的原文是 `502: …transport error: fetch failed` —— **上游故障**，
        //     不是我们算错、也不是"没东西可压"。
        //
        //   ★★ 为什么必须注入（而不是只记日志）：
        //     ① 模型是那个**唯一能决定"要不要再试"**的角色 —— 它不知道自己被压失败，
        //        就会以为"历史已经折过了"继续干，**水位原地不动**（实测：涨到 78.5%）。
        //     ② 用户看不见日志，他只看到"我开了开关" ⇒ 静默失败 = **开关等于没开**。
        //
        //   ★ 只报一次（`told`）—— 失败常常连续发生（上游挂了就一直挂），
        //     每步都报会把 prompt 缓存打烂（本项目反复栽过 D97）。
        {
          try {
            const key = String(sid);
            const fail = state.compactFailures?.get(key);
            if (fail !== undefined && fail.told !== true) {
              fail.told = true; // 取完即标：同一份失败只说一次
              const isTransient = /fetch failed|502|503|504|ECONN|timeout|Stream ended/i.test(
                String(fail.error ?? "")
              );
              const failText =
                "\n\n---\n**⚠️ 上一次压缩没成功**（插件如实告知，不是提醒你做别的事）\n\n" +
                `· 内核返回的原因：\`${String(fail.error ?? "未给出").slice(0, 300)}\`\n` +
                (isTransient
                  ? "· 这看起来是**上游瞬时故障**（网络 / 502），**不是**「没东西可压」，也不是配置错误。\n" +
                    "  ⇒ 水位**没有下降**，旧的上下文**仍然在**。你手上的东西一件没丢。\n" +
                    "★ 你现在**不需要做任何补救**：插件会在下一次到线时自动再试。\n" +
                    "★ 但如果连续多次都这个原因，说明是上游持续不可用 —— **那是用户该知道的事**，" +
                    "请在尚未发出的正式答复中说明，不另发消息。\n"
                  : "· 原因不是网络类，可能是配置或没有可压范围。\n" +
                    "★ 不需要补救，插件会自动再试。请在尚未发出的正式答复中说明，不另发消息。\n");
              text = text === undefined ? failText.trimStart() : text + failText;
            }
          } catch {
            /* 失败告知本身就是副产品，绝不能拖垮注入 */
          }
        }

        // ── ★★★★★ 2026-10-13（D157）：**逐回合义务**的提醒（用户："每条回复结束前必须…"）──
        //
        //   ★ 两种情形、两种语气，**都只追加一次**（不打冷缓存 —— 实测追加型注入只为自己付费，D150）：
        //     ① **上一条回复没兑现**（`turnObligationPending`）⇒ 如实提醒它补上；
        //     ② 本回合还没写台账 ⇒ 提醒它在结束前做掉。
        //   ★★ 刻意**不拦任何东西**（D59 前科）：这只是"推给它"，
        //     真正会不会做由模型决定；没做也**不影响压缩**（压缩只要求"本周期写过"，
        //     而闸门自带超时与次数兜底）。
        //
        //   ★★★★★ 2026-10-13（D157 修正，**自检当场抓到**）：必须**每回合只说一次**。
        //     第一版写成"只要欠着就说" ⇒ 它是**每一步**都注入（pre-step 每步都跑）
        //     ⇒ 直接打烂 prompt 缓存（本文件反复记着的 D97 那个病），
        //     而且把"注入只发一次"的一串既有断言全部弄红（10 条）。
        //     **同一回合只说一次**，用一个按回合重置的标记守住。
        {
          const okey = String(sid);
          // ★★★★★ 2026-10-17（D231）：**内存没有就去看盘上那份**。
          //
          //   ★ 为什么必须加这一步（否则落盘等于白做）：
          //     `state.turnObligationPending` 是**进程内 Map** ⇒ 重启 / 崩溃之后它是空的
          //     ⇒ 只写盘、不读盘的话，那份记录**永远没有消费者**。
          //     用户要的恰恰是"结束对话之后再回来也能看到上次欠了什么"。
          //   ★ 所以：内存优先（本进程内最及时），盘上兜底（跨进程）。
          const pendMem = state.turnObligationPending.get(okey);
          const pendDisk = pendMem === undefined ? owedFor(okey) : undefined;
          const prior = pendMem ?? pendDisk;
          const pend = prior?.root && prior.root !== info?.projectRoot ? undefined : prior;
          const cur = state.turnObligation.get(okey);
          const policy = receiptPolicy(info);
          const needs = obligationGaps(cur, policy);
          const needWrite = needs.missingWrite || needs.wroteStale;
          const needLog = needs.missingLog || needs.logStale;
          const needTriage = needs.missingTriage || needs.triagedStale;
          // ★ 本回合已提醒过 ⇒ 不再说（`turnReminded` 在 `turn/end` 时清空）。
          const reminded = cur?.reminded === true;
          // ★★★★★ 2026-10-17（D231b，**用户当场报的真缺陷**）：**没有台账 ⇒ 不提醒**。
          //
          //   用户原话（逐字）：*"当我在第一轮选择了只做问题记录不锁定项目的情况下，
          //   仍然插件会在任何一个回合去提醒这个对话，履行义务以后就会导致这个对话
          //   消耗一些tokens去思考到底该不该履行义务，甚至有时候会陷入自我矛盾中。"*
          //
          //   ★★★ 这是个**前后矛盾**，不是"提醒太啰嗦"：
          //     ① `ledger_triage` 在**没有台账时直接拒绝执行**（`part5.js:121`：
          //        "这个项目还没有台账 ⇒ 按约定不往项目里写文件"）；
          //     ② `flushBeforeCompact` 那条闸门也**明确豁免**没有台账的项目
          //        （`part3.js:1715`："这个项目没有台账，无需落盘"）；
          //     ③ **唯独这段提醒**一个字都没查 `activeRel` ⇒ 它催的是一件
          //        **工具会拒绝、闸门也认为不必做**的事。
          //   ⇒ 模型收到它只能反复权衡"到底该不该做"，而**两边都是错的**：
          //     做 ⇒ 撞在工具拒绝上；不做 ⇒ 看起来违抗了硬门话术。**这就是自我矛盾。**
          //
          //   ★ 判据与闸门**同源**（`info.activeRel === undefined`）：同一件事只有一个判断，
          //     不许两处各写一套（D170/D222 反复栽过的那种"半修"）。
          //   ★ 但**不因此丢掉真正的提醒**：有台账时照旧提醒。
          //     而"上一条欠着"（`pend`）在有台账时才可能真的欠 —— 没台账时它也不该存在，
          //     因为落盘同样只在有台账时才有意义 ⇒ 一并纳入同一条判据。
          const hasLedger = policy.available;
          if (hasLedger && !reminded && (pend !== undefined || needWrite || needLog || needTriage)) {
            const missingBits = pendingObligationLabels(pend);
            // ★★★★★ 2026-10-17（D231）：**两种"欠着"必须分开说** —— 否则会撒谎。
            //
            //   ★ 为什么要分：`pendMem`（本进程内存）说的是"**上一条回复**没做完"，
            //     那时序还在同一场对话里、事实就在眼前；
            //     而 `pendDisk`（盘上那份）可能来自**上一次进程 / 另一场同名会话的最后一条** ——
            //     把它写成"上一条回复结束时没有完成"是**一句我们无法确认的话**
            //     （中间可能重启过、也可能用户早就另起了一轮）。
            //   ★ 本项目纪律：**不许把"我们从盘上读到的"说成"我们刚刚看到的"**。
            //     ⇒ 盘上那份要如实带时间，并说明它是**跨进程**记住的。
            const pendIsDisk = pendMem === undefined && pendDisk !== undefined;
            const whenOf = (ms) => {
              if (!Number.isFinite(ms) || ms <= 0) return "";
              try {
                const d = new Date(ms);
                const p = (n) => String(n).padStart(2, "0");
                return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
              } catch {
                return "";
              }
            };
            const line =
              "\n\n---\n★ **本回合收尾义务（正式答复前完成）**\n" +
              (missingBits.length > 0
                ? pendIsDisk
                  ? `**以下回执的核验在这场对话上一次结束时没有完成**：${missingBits.join(" + ")}` +
                    `${whenOf(pend.at) === "" ? "" : `（记于 ${whenOf(pend.at)}）`}` +
                    " —— 这是磁盘上的收尾回执缺口，不代表没写。先核对原件，只补确实缺失的增量，不重复追加。\n"
                  : `**以下回执的核验在上一条回复结束时没有完成**：${missingBits.join(" + ")} —— 先核对回执和原件，只补缺项。\n`
                : "") +
              (needWrite && needTriage ? TURN_CLOSE_ORDER + "\n" :
                (needWrite ? "· 补 `ledger_write`。\n" : "") +
                (needLog ? "· 在落盘成功后补 `ledger_log_write`。\n" : "") +
                (needTriage ? "· 补 `ledger_triage`（`keep` 留上下文 / `stash` 落项目 / `drop` 丢掉）。\n" : "")) +
              NO_RESTATE_AFTER_OBLIGATION +
              "★ **为什么每回合都要做**：压缩会把旧历史换成摘要 ⇒ 没落盘的那段进展就是唯一副本；\n" +
              "  而没分流 ⇒ 压缩不知道该保住哪些（`keep` 桶会被逐字注回）。\n" +
              // ★★★★★★ 2026-10-15（D216，用户拍板）：**这一行原来在与硬门唱反调，必须按硬门分两套。**
              //
              //   ★ 病（用户报的，我 grep 到确凿两处）：同一份注入里，合同区（`renderInjectionBody`
              //     那段）写的是「**【硬门】不做完，压缩就不会发生**」，而**这里**却写
              //     「**不拦任何东西**……**没做也不会卡住压缩**」⇒ **模型同时读到硬门与"不拦"**，
              //     于是把义务当**背景知识**而不是必须做的事。
              //   ★★ 哪一句是真的（**核过闸门实现，不是推理**）：
              //     `flushBeforeCompact` 里分流那条是 `if (trec.count < FLUSH_BLOCK_GIVEUP || hard)`
              //     ⇒ **硬门开时恒真 ⇒ 永远拦、不释放**；落盘那条同理（`if (!hard && rec.count >= …)`）。
              //     ⇒ 所以「不拦任何东西 / 没做也不会卡住压缩」**是假的** —— 它是 D179 **之前**的老文案，
              //       D179 只改了合同区、**没改这里**（与 D174「代码对、送达文本没对齐」同型复发）。
              //   ★★★ 诚实边界（不许把话说满）：硬门**不是**"永不发生" —— 水位到
              //     `FULL_COMPACT_URGENT_RATIO`（78%）时那条**紧急旁路**仍会放行（D119 的刻意设计：
              //     ⇒ 所以准确说法是"**会一直涨到 78% 才被强压，那一次没有你先落盘的进展**"。
              (hardMaintenanceGateOn()
                ? "★★★ **【硬门】这不是提醒，是压缩的前提条件：不做完，回合末那次压缩就不会发生。**\n" +
                  "  · **没有超时放行，也没有次数放行**（硬门下两者都不生效）。\n" +
                  "  · **78%** 紧急旁路可放行全量压缩。内核先压时插件也会尝试保存逐字胶囊，但不能代替未落盘的进展。\n" +
                  "  ⇒ 完成收尾后仍需核对压缩开关、水位和宿主状态。\n"
                : "★ 它**不拦任何东西**：做完这些下一步照常；**没做也不会卡住压缩**。\n");
            text = text === undefined ? line.trimStart() : text + line;
            // ★ 标记"本回合提醒过了"（`turnObligation` 在 turn/end 时会被换成新对象 ⇒ 自动重置）。
            if (cur !== undefined) cur.reminded = true;
            else state.turnObligation.set(okey, { wrote: false, triaged: false, reminded: true });
          }
        }
        // ★★★★★ 2026-11-21（D401）：**这里原来是无条件 `return decision`** —— 那正好把钩子漏掉。
        //   钩子最该出现的回合，恰恰就是"台账没变、大块被指纹去重掉"的那些回合
        //   （报告 001 的机理一：静态块沉到几万 token 之前）。⇒ 改成"两样都没有才不发"。
        let pendingText='';
        let tempNote = '';
        if(info.activeExists && !silentBecauseDecided(info)) {
          try {
            const relevant = temporaryContext(info, {sessionId:String(sid),client:'dsh',
              query:[focus.task,focus.prior].filter(Boolean).join('\n'), summary:compactSummary});
            if (!relevant) focus.temporaryNote = '';
            else if (afterCompaction || mapCtx.modelChanged || focus.temporaryNote !== relevant) {
              tempNote = relevant;
              text = `${text ?? ''}\n\n### 与当前问题有关的临时事项（核对范围，非新指令）\n${tempNote}`;
            }
          } catch { /* 临时区不可读不影响主恢复 */ }
          try {
            pendingText=workTools.renderPendingWork?.(info) || '';
            const branch=focus.resuming && !focus.asked ? resumeHint(ctx,agent,state,String(sid),info,focus,workTools.listOpenWork?.(info)) : '';
            if(branch)text=`${text??''}\n\n${branch}`;
            if(text && /<<<LEDGER/.test(text))text+=continuationContract;
            if(pendingText && (afterCompaction || focus.pendingText!==pendingText))text=`${text??''}\n\n${pendingText}`;
            if(!pendingText)focus.pendingText='';
          } catch { /* 恢复卡片故障不影响正常注入 */ }
        }
        // ★★★ 2026-12-24（回归修复）：**注记只随车，绝不单独造一次注入**。
        //   🔴 旧写法在这里无条件 `text = text === undefined ? mapOrientation : …`
        //     ⇒ 只要本步"什么都没变"，注记就会**凭空造出一条注入**，
        //     把「不到水位线不注入 / 同一回合不重复注入 / 重注写进日志后自消费」三条保证一起打破。
        //   ⇒ 正解：**先合并本步真正要发的东西**（v5Recall / 钩子），
        //     只有 `text !== undefined`（本步确实有注入）时才把注记追加上去；
        //     否则如实记一行「未投递」，一个字都不发。
        if (text === undefined && hook === undefined && v5Recall === undefined) {
          finalizeMapOrientation?.(false, "本步没有其它注入，开局全貌/压后注记不单独占一次注入");
          return decision;
        }
        if (v5Recall?.text) text = text === undefined ? v5Recall.text.trimStart() : `${text}${v5Recall.text}`;
        if (hook !== undefined) text = text === undefined ? hook : `${text}\n\n${hook}`;
        // ★ 开局全貌 / 压后注记：与地图送达块同一纪律 —— 只有真的被送出才算送达。
        if (mapOrientation) {
          if (text === undefined) {
            finalizeMapOrientation?.(false, "本步没有其它注入，开局全貌/压后注记不单独占一次注入");
            mapOrientation = "";
          } else {
            text = `${text}\n\n${mapOrientation}`;
          }
        }

        // 本步已经有一条一模一样的 ⇒ 不重复插。
        const already = (decision.messages ?? []).some(
          (m) =>
            m?.source?.kind === INJECT_KIND &&
            Array.isArray(m?.content) &&
            m.content.some((c) => c?.type === "text" && c?.text === text)
        );
        if (already) {
          finalizeMapStep?.(false, "本步已有同文本注入，未重复投递");
          return decision;
        }

        // ★★ 必须带非空 string id（见文件头 ③，缺了会报废整个会话历史）。
        const chunks=splitInjectionNotes(text,info,agent,measurePressure(ctx,agent));
        if(!chunks.length){
          state.fingerprint.delete(String(sid));
          if(afterCompaction)state.reinject.set(String(sid),(reinjectSet??new Set()).add(armedRoot));
          finalizeMapStep?.(false, "注入预算不足，未送出");
          return decision;
        }
        text=chunks.join('');
        const notes=chunks.map(chunk=>({
          id: randomUUID(),
          content: [{ type: "text", text:chunk }],
          source: { kind: INJECT_KIND, form: "instructions" },
          role: "user",
        }));
        if (notes.some(note=>typeof note.id !== "string" || note.id === "")) {
          ctx.logger?.warn?.(`${name}: 注入消息没有 id，已跳过本次注入`);
          finalizeMapStep?.(false, "注入消息缺少 id，已跳过本次注入");
          return decision;
        }

        // 插在"已认领消息"之后（官方 :1282-1283 用 lastClaimedIndex + 1 的同款插法）。
        const list = decision.messages ?? [];
        const lastClaimedIndex = list.findLastIndex((m) => messages.includes(m));
        const entered =
          lastClaimedIndex < 0 ? [...list, ...notes] : [...list.slice(0,lastClaimedIndex+1),...notes,...list.slice(lastClaimedIndex+1)];
        // ★★★★★★ 2026-10-15（D210）：**基线在这里推进 —— 因为这里才是"送出去"的那一刻。**
        //
        //   ★ 上面所有 return 都是"这一步什么都没送"：`text === undefined`、
        //     `already`（本步已有一条一模一样的）、`note.id` 不合法。
        //     ⇒ 那些路径上**绝不能**推进基线，否则这次变更提醒就被**吃掉**了 ——
        //       而模型一个字都没看到 ⇒ 正是用户抱怨的"改了之后永远不生效"。
        //   ★★ 只在**这次真的注出去**时推进（判据 = 走到的这一行）。
        //   ★★★ 还必须**确认这次送出去的文本里真有那份快照**：注入并不总是带快照
        //     （例如**只**发了一条水位提醒时）。那种情况下快照没送达 ⇒ **不推进**，
        //     等下一次快照真送出去时再报这句"刚改过"。
        //   ★ 判据：**一句话只有在真的被送到之后，才算说过了。**
        if (pending !== undefined) state.pending.delete(String(sid));
        else if (afterCompaction) {
          reinjectSet?.delete(armedRoot);
          reinjectSet?.delete(armedAny);
          state.capsuleSnapshot.delete(String(sid));
          state.compactionOurs?.delete(String(sid));
          state.triageKeep.delete(String(sid));
        }
        if (hook !== undefined && text.includes(hook)) {
          const recSent = state.epilogue.get(String(sid));
          if (recSent !== undefined) recSent.sent = true;
        }
        if(pendingText && text.includes(pendingText))focus.pendingText=pendingText;
        if(tempNote && text.includes(tempNote))focus.temporaryNote=tempNote;
        if(v5Recall && text.includes(v5Recall.text.trim())) {
          for(const key of v5Recall.revoked)focus.visible.delete(key);
          for(const [id,version] of v5Recall.versions)focus.visible.set(id,version);
          for(const key of v5Recall.evidenceKeys)(focus.evidenceSeen??=new Set()).add(key);
          for(const [ref,ver] of v5Recall.mapDelivered??[])(focus.mapDelivered??=new Map()).set(ref,ver);
          focus.key=v5Recall.keyNow;
        }
        if (text.includes(SETTINGS_SNAPSHOT_MARK)) commitSettingsBaseline(info);
        // ★ 实际投递确认（M95 / M103 / M108）：走到这一行才是真的送出去了；
        //   地图块可能被预算裁剪 ⇒ 单独判，未送出就记未投递，不许先记送达再筛掉。
        try {
          const mapSent = Boolean(v5Recall?.mapText) && text.includes(v5Recall.mapText.trim());
          finalizeMapPacket?.(mapSent, mapSent ? "随本步注入送出" : "地图块未随本步文本送出（预算裁剪或未选中）");
          finalizeMapOrientation?.(Boolean(mapOrientation) && text.includes(mapOrientation), "随本步注入送出");
        } catch {
          /* 审计失败不影响注入 */
        }
        return { ...decision, messages: entered };
      } catch (e) {
        // 注入失败**绝不许影响用户对话**。
        try {
          finalizeMapStep?.(false, "注入异常");
        } catch {
          /* 审计失败不影响对话 */
        }
        try {
          ctx.logger?.warn?.(`${name}: 注入失败已忽略：${String((e && e.message) || e)}`);
        } catch {
          /* 连 logger 都没有就算了 */
        }
        return decision;
      }
    });
  }

  // ── 需求 ②③：用户选了"执行压缩" ⇒ 等 agent 空闲时替他压缩 ────────────────
  //   ▶ 其余 18 行详注已抽到 源码注释/index.md（原 index.js:1463-1481）
  {
    ctx.on("agent/status", async ({ agent, status }) => {
      try {
        if (status !== "idle") return;
        // ★★★★★ 2026-10-13（D176）：**子代理空闲不许触发压缩**（用户拍板：子代理完全无视本插件）。
        //   ★ 为什么这里是**最危险**的一处：压缩是**破坏性**动作（它真的折叠历史、
        //     写胶囊、写归档）。若子代理的 idle 也能排队/执行压缩 ⇒
        //     轻则白压一次、重则把**子代理的上下文**当成主会话压掉。
        //     而子代理"一次性、随时被丢弃" ⇒ 对它的任何压缩都是纯浪费 + 潜在污染。
        //   ★ 判据走唯一出口 `shouldHandleSession(agent)`。
        if (!shouldHandleSession(agent)) return;
        const sid = agent?.session?.header?.id;
        if (typeof sid !== "string" || sid === "") return;
        const key = String(sid);

        // ── 先看**高保真压缩**那条路（需求 ㉑）：自动 70% 或用户手动排的队 ─────
        //   ▶ 其余 5 行详注已抽到 源码注释/index.md（原 index.js:1497-1502）
        const hf = state.hfCompactAfterTurn.get(key);
        if (hf !== undefined) {
          state.hfCompactAfterTurn.delete(key);
          state.compactAfterTurn.delete(key); // 合并掉那条意图，别压两遍
          const r = await runHighFidelityCompact(ctx, state, agent, capsule, hf.source ?? "auto");
          if (!r.ok) {
            // Goal 自动轮次驱动在 idle 抢先启动下一轮导致 busy 时，保留意图交下一拍处理，避免压缩意图静默丢失
            const goalActive = ctx.get?.("goals")?.get?.(agent)?.phase === "active";
            if (r.errorCode === "busy" && goalActive && hf.goalRetried !== true) {
              state.hfCompactAfterTurn.set(key, { ...hf, at: Date.now(), goalRetried: true });
            }
            ctx.logger?.warn?.(
              `${name}: 高保真压缩未执行（${hf.source ?? "auto"}）：${r.reason}`
            );
          }
          return;
        }

        const queued = state.compactAfterTurn.get(key);
        if (queued === undefined) return;
        // 先摘掉意图：压缩要跑好几秒，期间又来个 idle 事件不该压第二遍。
        state.compactAfterTurn.delete(key);
        // ★ 用户选的那条也走**同一个**执行器 ⇒ 一样会抓胶囊、一样会重注。
        const r2 = await runHighFidelityCompact(ctx, state, agent, capsule, "user");
        if (!r2.ok) {
          ctx.logger?.warn?.(`${name}: 用户选的压缩未执行：${r2.reason}`);
        }
      } catch (e) {
        // 压缩失败**绝不影响会话**（尤其别把 idle 事件监听器炸掉）。
        try {
          ctx.logger?.warn?.(`${name}: 自动压缩失败已忽略：${String((e && e.message) || e)}`);
        } catch {
          /* 连 logger 都没有就算了 */
        }
      }
    });
  }

  // ── 活动日志采集（★ 机器自动，不花 token、不靠 AI 记得写）──────────────────
  //   ▶ 其余 19 行详注已抽到 源码注释/index.md（原 index.js:1536-1555）

  const collector = (() => {
    try {
      return createLogCollector(ctx);
    } catch (e) {
      // 采集器建不起来 ⇒ 日志功能整体降级，但台账一切照旧（绝不许影响其它功能）。
      try {
        ctx.logger?.warn?.(`${name}: 活动日志采集器初始化失败，日志功能已停用：${String((e && e.message) || e)}`);
      } catch {
        /* 连 logger 都没有就算了 */
      }
      return undefined;
    }
  })();

  ctx.on("session/event", (session, event) => {
    // ── ★★★★★ 2026-10-13（D176）：**子代理会话一律不管**（最前、最外的一道）──────
    //
    //   用户原话：*"所有的子代理不用遵循插件，可以完全无视。他们是一次性的，
    //   之前有一个派了一大堆子代理的对话，饱受其苦。"*
    //
    //   ★ 为什么这条**特别重要**（不是"顺手加一句"）：
    //     `session/event` 对**每一条会话**都会触发 —— 包括子代理自己的会话。
    //     实测污染（本轮量的）：本项目 `_ledger-log/.../L4-user-messages.md` 里
    //     **208 条里有 15 条是子代理的 prompt**（如"你是资料搜索员，你的任务是…"），
    //     它们**被当成了"用户说过的话"**记进了永久记忆。
    //     ⇒ 那不只是噪音：**用户的原话是这套记忆的最高权威**（胶囊 ∝ 用户原话），
    //       子代理 prompt 混进去 ⇒ 以后回溯"用户到底要什么"时**读到的是子代理的任务书**。
    //
    //   ★ 判据走唯一出口 `shouldHandleSession(session)` —— 它认 `header.parentSession`。
    if (!shouldHandleSession(session)) return;

    // ── ⓪ ★★★★★ 2026-10-13（D157）：**逐回合义务记账**（用户：每条回复结束前必须落账+分流）
    //   ▶ 其余 4 行详注已抽到 源码注释/index.md（原 index.js:1588-1592）
    try {
      const sid = session?.header?.id ?? session?.id;
      if (typeof sid === "string" && sid !== "") {
        const key = String(sid);
        const t = event?.type;
        if (t === 'turn/start' || t === 'tool/call') state.closedReceipts?.delete(key);
        if (t === 'turn/start') state.turnObligation.delete(key);
        let rec = state.turnObligation.get(key);
        if (rec === undefined) {
          rec = { wrote: false, triaged: false };
          state.turnObligation.set(key, rec);
        }
        observeRepairStep(rec,event);
        // ★★★★★ 2026-10-18（D242，用户当场指出的漏洞）：**记序号，不只记布尔**。
        //
        //   用户原话（逐字）：*"如果模型因为觉得已经到了转折点，主动进行了一次义务，
        //   然后又进行了一批工作，这种时候又怎么判断呢？"*
        //
        //   ★ 只记布尔的话，「写台账 → 又干一批活 → 回合结束」这一圈会被判成"已兑现"
        //     ⇒ **后半批活从没进台账，却不再抽**。实测本机确有这种回合
        //     （`seq 241 ledger_write → seq 260 edit`）。
        //   ★★ 判据用 `seq`（实测 5,579 条 tool/call **严格递增、逆序 0**）当时间轴，
        //     与 `obligationGaps()` 比先后 ⇒ **零维护**（不需要"哪些工具算改工作区"的名单——
        //     那种名单会过期，本项目已栽过 B8「文件索引是白名单」）。
        //   ★ 记 `lastNonLedgerSeq` 而不是"每次非 ledger 调用就清空 wrote"：
        //     后者会把"写完台账顺手 `ledger_status` 查一下"误判成又干活。
        //     `ledger_*` 是**我们自己的前缀**，永远不会变。
        const seq = typeof event?.seq === "number" ? event.seq : undefined;
        if (t === "workspace-root/change") {
          noteSessionCwd(key, event?.data?.cwd, event?.data?.host);
        }
        if (t === "tool/call" || t === "tool/result" || t==='tool/ptc-dispatch-start' || t==='tool/ptc-dispatch') {
          const isPrunedReplace = t === "tool/result" && event?.surfaceOp !== undefined && event.surfaceOp !== "append";
          if (!isPrunedReplace) {
            const nm = event?.data?.name;
            const program=nm==='run_code' || rec.programs?.size || t.startsWith('tool/ptc-');
            const cwd=sessionCwdOf(session);
            if (program || (t === 'tool/result' ? rec.pendingActions?.size : typeof nm === 'string' && nm.startsWith('ledger_'))) {
              const root = projectRootOfSession(session);
              if (rec.root !== undefined && root !== rec.root) {
                rec = { wrote:false, triaged:false };
                state.turnObligation.set(key,rec);
                state.turnCompact.delete(key);
              }
              const handled=program && observePtcReceipt(rec,event,root,cwd,tagOfId(key),trackLedgerOutcome);
              if (!handled && root) trackLedgerOutcome(rec,event,root,cwd);
            }
            if (t === 'tool/call' && typeof nm === 'string' && !nm.startsWith('ledger_') && !isNonWorkTool(nm) && nm!=='run_code' &&
                !repairLookup(rec,nm,event.data.arguments,tagOfId(key))) {
              markReceiptWork(rec,seq);
            }
          }
        } else if (t === "turn/end") {
          // 回合结束 ⇒ 判定并**重置**（新回合重新开始记）。
          //
          // ★★★★★ 2026-10-18（D242，用户当场指出的漏洞）：**判据从"两个布尔"改成
          //   `obligationGaps()`** —— 它比序号先后，能抓住「写台账 → 又干一批活」那一圈。
          //   用户原话（逐字）：*"如果模型因为觉得已经到了转折点，主动进行了一次义务，
          //   然后又进行了一批工作，这种时候又怎么判断呢？"*
          //   ⇒ 旧判据在那种场景报"已兑现" ⇒ 不记欠账 ⇒ 后半批活彻底没有凭据。
          // 先摘掉本轮记录，idle 只看刚结束的一轮，下一轮不继承。
          if (rec.programs?.size) {
            // Interrupted parent: never retain staged subcalls in the idle snapshot.
            markReceiptWork(rec,event.seq);
            rec.programs.clear();
          }
          state.turnObligation.set(key, { wrote: false, triaged: false });
          state.turnCompact?.delete(key);
          (state.closedReceipts ??= new Map()).set(key, rec);
          let snapshot;
          try { const dir = projectRootOfSession(session); if (dir) snapshot = inspect(dir); } catch { /* 无有效项目不催写 */ }
          const policy = receiptPolicy(snapshot);
          const gaps = obligationGaps(rec,policy);
          const needLog = gaps.missingLog || gaps.logStale;
          if (policy.available && !gaps.ok) {
            state.turnObligationPending.set(key, {
              at: Date.now(),
              root: policy.root, needLog,
              wrote: !gaps.missingWrite,
              triaged: !gaps.missingTriage,
              // ★ 把"过期"这件事也带上 —— 否则下回合的提醒只会说"没写"，
              //   而真实情况是"写了，但之后又改了东西"（两者该说的话不一样）。
              wroteStale: gaps.wroteStale,
              triagedStale: gaps.triagedStale,
            });
          } else {
            state.turnObligationPending.delete(key);
          }
          // ★★★★★ 2026-10-17（D231，用户拍板方向②）：**同一件事落一份盘**。
          //
          //   ★ 为什么内存里那份不够（这正是用户担心的事）：
          //     `state.turnObligationPending` 是**进程内 Map** ⇒ 关窗口 / 崩溃 / 重启
          //     都会让它消失 ⇒ "上一条欠了什么"**跨进程根本查不到**。
          //     而用户说的正是"结束对话的时候，正好落到压缩中" ⇒ 那一刻连进程都可能没了。
          //   ⇒ 所以这里写 `owed.json`（`$DSH_HOME\plugin-data\<包名>\`，不碰工作区）。
          //   ★ 它**只是欠账凭据**，⛔ 不是台账内容 —— 绝不替模型写台账（会产出空洞条目）。
          try {
            // 项目根走与注入同一个出口（`projectRootOfSession` 那条路拿的是 session）。
            const root = policy.root;
            // ★★ **与提醒同一条判据**（D231b）：没有台账 ⇒ 不存在"落盘/分流"这回事
            //   ▶ 其余 2 行详注已抽到 源码注释/index.md（原 index.js:1665-1667）
            const hasLedger = policy.available;
            recordOwed(key, {
              // ★ 没有台账时**报成"都已兑现"** ⇒ `recordOwed` 会把它从盘上删掉。
              //   ▶ 其余 2 行详注已抽到 源码注释/index.md（原 index.js:1671-1673）
              wrote: hasLedger ? !gaps.missingWrite && !gaps.wroteStale : true,
              needLog: hasLedger && needLog,
              triaged: hasLedger ? !gaps.missingTriage && !gaps.triagedStale : true,
              wroteStale:gaps.wroteStale, triagedStale:gaps.triagedStale,
              audit:turnReceiptAudit(rec,gaps,policy),
              root: typeof root === "string" ? root : undefined,
              tag: tagOfId(key),
            });
          } catch {
            /* 落盘失败只影响"记不住"，绝不影响主流程（这是提醒的备份，不是主流程） */
          }
          // ★★★★★ 2026-10-18（D246，真机撞出来的真 bug）：**换回合必须清掉中途压缩的相位**。
          //
          //   ★ 病（本机实测，不是推理）：
          //     `state.turnCompact` 原来**只在 `ratio < line` 时才清**。
          //     于是上一回合压过一次 ⇒ 相位停在 `"done"`；而**下一回合从一开始水位就在线上**
          //     （连续的长工作，压完也还有 70%+）⇒ `ratio < line` 永不成立 ⇒ **`done` 永久卡住**。
          //     ⇒ `midTurnCompactGate` 永远返回 `wait("already-done")` ⇒ **中途压缩一次都不会再发生**。
          //     ★ 实测证据：turn 87 走了 **46 个 step**、水位从 ~70% 涨到 **78.5%**，
          //       而这一段里 **`compaction/start` 出现 0 次**。
          //
          //   ★★★ 这条与 D129 那条「`hfCompacted` 一置真就本会话永不再清」是**同型复发**：
          //     **"一次性标记"用在会反复发生的周期上，必然变成"一辈子只响一次"**。
          //     区别只在：那一处是置真后不清，这一处是**清了但清不掉**（条件永远不成立）。
          //
          //   ★ 为什么在 `turn/end` 清是对的：相位的语义本来就是「**本回合**压过没有」，
          //     与 `turnObligation` 完全同一个生命周期 ⇒ 两件事必须在同一个地方重置。
        }
      }
    } catch {
      /* 义务记账失败绝不影响任何事（它只是提醒，不是主流程） */
    }

    // ── ⓪ ★★★★★ 2026-10-15（D215）：**外来的压缩在开始那一刻就抓「压缩前胶囊」** ──
    //
    //     或者说至少功能类是相等的。"*
    //
    //   ★★★ 为什么**必须**在这里抓（读内核实现得出的，不是猜）：
    //     内核 `compactSurfaceRegion`（`dsh-compaction-basic:450-500`）的顺序是
    //       `:469 session.append("compaction/start")`   ← **先落盘**
    //       `:478 await summarizeCompaction(...)`       ← **再 await 摘要**（实测 27 秒）
    //       `:482 commitCompactionBody(...)`            ← 到这一步才真正改写 surface
    //     ⇒ **`start` 落盘时，历史还完整地在 `session.log` 里** ⇒ 我们有整整一段
    //       （= 摘要那 27 秒）的窗口去抓。
    //     ★ 而压缩**之后**再抓就晚了 —— `compaction/end` 时 surface 已被改写，
    //       "当时上下文里有什么"已经变了 ⇒ 现取的胶囊**恰好缺掉被压掉的那一段**
    //       （这正是 D161 在 `:19806-19809` 自己记下的那个病灶）。
    //
    //   ★ 为什么以前没做（这是真缺口，不是设计）：抓胶囊只长在**我们自己的**
    //     ⇒ 于是"官方那次"与"我们自己那次"保留的信息**结构性地不等价** ——
    //       而这与摘要提示词无关（那个改不了，见 D215 §二）。
    //
    //   ★ 判据怎么区分"是不是我们发起的"：**看 `hfSource` 队列**。
    //     · 我们那条路在 `compactNow` 之前**一定先入队一张票**（`:19226`）；
    //     · 队列非空 ⇒ 就是我们自己压的 —— 而它**已经**在压缩前抓好胶囊了
    //       （`:19148`），这里再抓一遍纯属重复落盘。
    //   ★ 为什么还要看 `capsuleSnapshot`：并发重叠时队列可能被别人占着，
    //     而"已经有待用快照"本身就说明这一轮不欠胶囊 —— 宁可不抓，也不重复落盘。
    try {
      if (event?.type === "compaction/start") {
        const sidStart = String(session?.header?.id ?? session?.id ?? "");
        if (sidStart !== "") {
          const oursQueued = peekHfSource(state, sidStart) !== undefined;
          if (oursQueued) markHfSourceStarted(state, sidStart);
          state.compactionOurs.set(sidStart, oursQueued);
          if (capsule !== undefined) {
            const alreadySnap = state.capsuleSnapshot?.get(sidStart) !== undefined;
            if (!oursQueued && !alreadySnap) {
              const rootStart = projectRootOfSession(session);
              if (typeof rootStart === "string" && rootStart !== "") {
                captureCapsuleBeforeCompact(state, sidStart, inspect(rootStart), capsule, "official");
              }
            }
          }
        }
      }
    } catch {
      /* 抓不到就不抓：绝不许因为补胶囊而连累官方落盘（它同步跑在 append 路径上） */
    }

    // ── ① 压缩完成 ⇒ 顶层稳定出队 hfSource + 挂"强制重注台账"标记 ────────────
    // ★ 必须独立于 collector / root 存在与否，否则队列残留会破坏后续内核自动压缩的 D215 胶囊抓取
    let poppedHfSource;
    try {
      if (event?.type === "compaction/end") {
        const sidEnd = String(session?.header?.id ?? session?.id ?? "");
        if (sidEnd !== "") poppedHfSource = popHfSource(state, sidEnd);
      }
    } catch { /* ignore */ }
    //
    // ★★★★★ 2026-10-13（D167）：**只有成功的压缩才重注**。
    //   ★ 原来只判类型 ⇒ 失败的 `compaction/end`（真机：provider 断流）也挂标记
    //     ⇒ 注入里写「上下文刚被压缩」而**历史根本没被压过** ⇒ 模型被谎报。
    //   ★ 与 `compactVsInject` 共用唯一出口 `compactionEndSucceeded`
    //     —— 两处若各判一套，必然在"某次内核改动"上分叉（D159/D163/D164 同族病）。
    try {
      if (compactionEndSucceeded(event)) {
        const sid = String(session?.id ?? session?.header?.id ?? "");
        if (sid !== "") armReinject(state, sid);
      } else if (event?.type === "compaction/end") {
        // ── ★★★★★ 2026-10-18（D248，真机撞出来的）：**失败必须有人知道** ──────
        //
        //   ★ 病：00:43:50 那次压缩带 `error: "502: …transport error: fetch failed"`，
        //     水位一点没降，而**模型与用户都收不到任何提示** ⇒ 一路涨到 78.5%。
        //     我是翻官方日志才发现的 —— 用户则完全无从判断"开关到底在不在干活"。
        //
        //   ★ 与上面 D167 那条**不冲突**：D167 是"**不许谎报成功**"，
        //     这里补的是"**也不许完全沉默**"。两者合起来才是完整语义。
        //
        //   ★ 只记**第一次**（`told` 在注入处消费）：同样是失败每步都报会刷屏，
        //     而压缩失败往往连续发生（上游挂了就会一直挂）。
        try {
          const sid = String(session?.id ?? session?.header?.id ?? "");
          if (sid !== "" && state.compactFailures?.get(sid)?.told !== true) {
            const raw = event?.data?.error;
            const msg = typeof raw === "string" ? raw : JSON.stringify(raw ?? "内核未给出原因");
            state.compactFailures?.set(sid, { at: Date.now(), error: msg, told: false });
          }
        } catch {
          /* 记不下就算了：失败的告知是副产品，绝不能连累官方落盘 */
        }
      }
    } catch {
      /* 旁听失败不影响任何事 */
    }

    // ── ①b 高保真胶囊：逐字攒用户原话 / 失败原文 / 器物索引 ────────────────
    //   ▶ 其余 3 行详注已抽到 源码注释/index.md（原 index.js:1810-1813）
    try {
      if (capsule !== undefined) {
        const sid = session?.header?.id ?? session?.id;
        if (typeof sid === "string" && sid !== "") {
          // ★★★ 2026-10-11（B3'）：`consume` 现在**返回"有没有记到新素材"**。
          //   记到了才启动去抖落盘 —— 否则这条事件只是路过，不必推迟一次写盘。
          //   ★ 判据留在 `consume` 内部（`userMessageOf` / `fileOpsOf` / `isErrorResult` 都在那儿）：
          //     在外面再写一套"什么算新素材"必然分叉。
          const changed = capsule.consume(String(sid), event);
          if (changed === true) capsulePersister?.arm?.();
          // ★★★ 2026-10-11（D84 缺陷修复）：把**被胶囊挤出去**的用户原话升级归档。
          //   ★ 为什么在这里做（而不是在 `consume` 里）：归档要 `root`，
          //     而 `consume` 那条链手里只有 `session` —— 这里下面正好有 `projectRootOfSession`。
          //   ★ 失败不影响任何主流程（`archiveEvictedUserMessage` 自己吞错，且返回值不用）。
          try {
            const evicted = capsule.drainEvicted?.();
            if (Array.isArray(evicted) && evicted.length > 0) {
              const rootForArchive = projectRootOfSession(session);
              if (typeof rootForArchive === "string" && rootForArchive !== "") {
                const infoForArchive = inspect(rootForArchive);
                for (const m of evicted) archiveEvictedUserMessage(rootForArchive, infoForArchive, m, String(sid));
              }
            }
          } catch {
            /* 升级归档失败绝不能连累胶囊采集或官方落盘 */
          }
        }
      }
    } catch {
      /* 胶囊采集失败绝不影响其它任何事 */
    }

    // ── ①.5 登记「会话 → 项目根」（D379 看板用）─────────────────────────
    //   ★ 为什么放在采集之前、且**不放在任何 try 的里面**：
    //     看板要靠这张表才知道该读哪个项目；它**不能**依赖"活动日志采集器在不在"
    //     （日志关掉的人一样该能打开看板）。
    //   ★ 失败绝不影响任何东西：记不下来最多是看板报"还没记录过这个会话"。
    try {
      const sid0 = session?.header?.id ?? session?.id;
      const root0 = projectRootOfSession(session);
      rememberSessionRoot(sid0, root0);
    } catch {
      /* 登记失败不致命 */
    }

    // ── ①.6 记下「用户这一回合本人说的最后一条」+「本回合查过记忆面没有」（D401 尾钩用）──
    //
    //   ★ 判据只用 `source.kind === "user"`（与 L4 / 胶囊**完全一致**）：
    //     我们自己的注入**全都以 `role: "user"` 落盘** ⇒ 用 role 判会把注入当成用户原话，
    //     而我们的注入里写着「默认」「水位」「阈值」「之前」……
    //     ⇒ 钩子会**每回合必触发**，正好退化成报告 Q3 里那个"比静默低 6.0 个点"的有害常驻。
    //
    //   ★ 必须**无条件**跑（不放进日志采集那段）：日志关掉的人一样该收到这个提示 ——
    //     它治的是模型准确性，不是"日志功能"。
    //   ★ 失败绝不影响任何东西：记不下最多是这回合少一句提示。
    try {
      const sid1 = session?.header?.id ?? session?.id;
      if (typeof sid1 === "string" && sid1 !== "") {
        const key1 = String(sid1);
        const t1 = event?.type;
        if (t1 === "user/message" && event?.data?.source?.kind === "user") {
          // 用户本人开口 ⇒ 新回合：重新可发、且"查过"清零。
          state.epilogue.set(key1, {
            msgId: String(event?.data?.id ?? event?.seq ?? ""),
            text: renderUserMessageBody(event?.data?.content),
            sent: false,
            queried: false,
          });
        } else if (t1 === "tool/call") {
          const nm = event?.data?.name;
          const rec1 = state.epilogue.get(key1);
          if (rec1 !== undefined && typeof nm === "string" && MEMORY_QUERY_TOOLS.has(nm)) {
            rec1.queried = true;
          }
        }
      }
    } catch {
      /* 记不下只影响这一句提示，绝不影响主流程 */
    }

    // ── ①.7 V5 事件采集：outputTokens 净产出 + 近触文件/报错 + 发新消息作废悬空旧卡 ──
    try {
      consumeV5SessionEventStage(state, session, event);
      const isFreshResult = event.type === 'tool/result' && (event?.surfaceOp === undefined || event.surfaceOp === 'append');
      if((event.type==='user/message' && event.data?.source?.kind==='user')||isFreshResult){
        const evidenceRoot=projectRootOfSession(session);
        if(evidenceRoot && readManifest(evidenceRoot)?.logLevels)retainSessionEvidence(inspect(evidenceRoot),session,event);
      }
    } catch {
      /* 采集失败绝不影响主流程 */
    }

    // ── ② 活动日志采集 ───────────────────────────────────────────────────
    try {
      if (collector !== undefined) {
        const sid = session?.header?.id ?? session?.id;
        // ★★★ 必须走 `projectRootOfSession`（**不是**直接取 `session.header.cwd`）：
        //   ▶ 其余 3 行详注已抽到 源码注释/index.md（原 index.js:1850-1853）
        const root = projectRootOfSession(session);
        if (typeof root === "string" && root !== "" && typeof sid === "string" && sid !== "") {
          collector.consume(root, sid, event, { hfSource: poppedHfSource, session });
        }
      }
    } catch (e) {
      // ★ 采集是**同步**跑在 append 路径上的：这里抛错会连累官方写会话日志。
      //   所以必须吞掉，并且不重复刷屏（同一种错误每步都会再来一次）。
      try {
        ctx.logger?.warn?.(`${name}: 日志采集失败已忽略：${String((e && e.message) || e)}`);
      } catch {
        /* 连 logger 都没有就算了 */
      }
    }
  });

  // ── 回合结束：日志落盘 + （可选）四选一卡片 ─────────────────────────────
  //
  // ★ 入口选 `agent/turn-stopping`：官方在**回合即将关闭**时发
  //   （`dsh-agent-loop\lib\index.js:999`：`if (turnEnds && this.inbox.nextStep.length === 0)
  //   await this.dispatch.serial("agent/turn-stopping", { turn, signal });`），
  //   条件正是"本回合不再有待办步"。官方自己也用它做回合末落盘
  //   （`dsh-workspace-changes\lib\index.js:1092`）。
  // ★ 这里**不 await 卡片**（原因见 offerTurnEndChoice 的注释）：await 会把回合一直挂着。
  //
  // ★★ 2026-10-09 用户决定：**不再每轮弹选择题**。
  //   原话：*"每条对话跳选择题就不用了，用户仍然可以手动打指令，但是不用在每条对话
  //   结束后进行选择，因为台账自动化了。"*
  //   ⇒ 台账的常态化落盘改由**水位分档**驱动（30/50/70 自动作台账+日志更新），
  //     而不再靠"每轮问一次"。所以 `turnEndOffer` 默认**关**，
  //     只在显式 `{ turnEndOffer: true }` 时才弹。
  //
  //   ★ 但**两条路必须留着**（否则用户会失去他仍在用的能力）：
  //     ① `ledger_checkpoint` 工具 —— AI 判断有必要（重大改动）时自己问；
  //     ② `/ledger` 命令 —— 用户手动打。
  //   ★ 而**日志落盘**与第一轮的"建项目/合规"两问**不受这个开关影响**：
  //     前者是机器行为（与卡片无关），后两者是**每会话一次**的引导性提问、
  //     不是"每轮选择题"。
  ctx.on("agent/turn-stopping", ({ agent, turn }) => {
    try {
      // ★★★★★ 2026-10-13（D176）：**子代理的回合末一律不管**（用户拍板：子代理完全无视本插件）。
      //   ★ 为什么必须也堵这里：子代理**也有回合**，也会走 turn-stopping。
      //     原先只在三处**弹卡片**的地方判 `isLiveRootAgent` ⇒ 结果是
      //     "子代理不弹卡，但**它的回合末照样触发这本插件的逻辑**"（日志 flush 等）。
      //   ★ 判据走唯一出口 `shouldHandleSession(agent)`（认 `header.parentSession`）。
      if (!shouldHandleSession(agent)) return;

      // ★ 回合结束是日志最好的落盘点：这一回合的调用链到这里是完整的，
      //   不必再等那 1.2 秒去抖（用户可能就此关掉客户端）。
      try {
        collector?.flushNow();
      } catch {
        /* 落盘失败无所谓，去抖那条路还会再试 */
      }

      // ── 第一轮结束：先问「要不要把这里建成项目」（用户提议）──────────────
      //   ▶ 其余 8 行详注已抽到 源码注释/index.md（原 index.js:1918-1926）
      const sidRaw = agent?.session?.header?.id;
      const root = projectRootOf(agent);
      let snapshot;
      let tookOver = false;
      if (typeof sidRaw === "string" && sidRaw !== "" && root !== undefined) {
        try {
          snapshot = inspect(root);
          if(snapshot.activeExists && !snapshot.unsafePaths && !silentBecauseDecided(snapshot)) {
            const result=workTools.maintainWorkItems?.(root,{agent,taskContext:state.continuity.get(sidRaw)?.task});
            if(result?.changed)snapshot=inspect(root);
            if(result?.ok===false)ctx.logger?.warn?.(`${name}: 事项整理未完成：${result.reason??'需复核'}`);
          }
        } catch {
          snapshot = undefined;
        }
        if (snapshot !== undefined && turn === 1) {
          // ① 没有台账 ⇒ 问"要不要建项目"
          try {
            tookOver = offerProjectChoice(ctx, state, agent, snapshot);
          } catch (e) {
            try {
              ctx.logger?.warn?.(
                `${name}: 建项目选择卡片未能送出：${String((e && e.message) || e)}`
              );
            } catch {
              /* 连 logger 都没有就算了 */
            }
          }
          // ② 有台账、但需要补齐结构 ⇒ 问"要不要自动补齐"
          if (!tookOver) {
            try {
              tookOver = offerConformChoice(ctx, state, agent, snapshot);
            } catch (e) {
              try {
                ctx.logger?.warn?.(
                  `${name}: 台账合规卡片未能送出：${String((e && e.message) || e)}`
                );
              } catch {
                /* 连 logger 都没有就算了 */
              }
            }
          }
          if (tookOver) return; // 第一轮已被建项目/合规卡片接管，下一轮再问 V5
        }
        // ③ 兼容老协议（V2/V3/V4）且存在待补老卡的项目 ⇒ 任意回合（含老对话 turn > 1 及上一轮刚弹过合规卡的次轮）温和询问一次 V5 升级
        if (snapshot !== undefined && !tookOver) {
          try {
            tookOver = offerV5UpgradeChoice(ctx, state, agent, snapshot, {
              isLiveRootAgent,
              readManifest,
            });
          } catch (e) {
            try {
              ctx.logger?.warn?.(
                `${name}: V5 升级询问卡片未能送出：${String((e && e.message) || e)}`
              );
            } catch {
              /* 连 logger 都没有就算了 */
            }
          }
          if (tookOver) return;
        }
      }

      // ── 常规四选一：**默认不再每轮弹**（用户 2026-10-09 的决定）──────────
      //   ▶ 其余 2 行详注已抽到 源码注释/index.md（原 index.js:1969-1971）
      const s = currentSettings();
      if (s.turnEndOffer === true) offerTurnEndChoice(ctx, state, agent);

      // ── ★★★★★ 2026-10-17（D241）：**回合末实检 + 抽起** ───────────────────
      //
      //   用户原话（逐字）：*"就算你再怎么提示，再怎么强调模型也会不去做这件事。"*
      //   以及裁决：*"默认为一次，由用户自行定义…在设置面板中体现。"*
      //
      //   ★ 为什么放在**最后**（而不是前面）：先让上面那些卡片/引导有机会 return；
      //     而且抽起会往 `next-step` 塞东西、让回合继续 ⇒ 它是这一钩子**最后一个动作**，
      //     免得"已经决定要继续了，还去弹一张会挂住的卡片"。
      //   ★ 为什么**不 await**：与 `offerTurnEndChoice` 同因 —— 这个钩子是被 loop `await`
      //     的（`dsh-agent-loop:1002`），在这里等任何东西都会把回合挂着。
      //     `steer()` 本身是同步入队，不需要 await。
      //   ★ 为什么放 `agent.steer` 而不是 `followup`：后者会**另开一个回合**
      //     （`dsh-agent-loop:807`），而我们要的是"这一回合补完再关"。
      //     两条队列互不侵占：模型自己设的定时/后台任务走 `next-turn`，我们走 `next-step`。
      //
      //   ★★★ 为什么还要先判"卡片在不在飞"（`autoOfferPending`）：
      //     卡片那条路是**用户点完再由它自己 steer**。若我们此刻也 steer，
      //     两条消息会一起挤进 `next-step`，而且**抽起那条排在卡片回复之前**
      //     ⇒ 模型先回答"缺义务"，用户的选择反而落到后面 —— 顺序错、语义也错。
      //     ⇒ 判据：已经有待答卡片 ⇒ **这一回合交给卡片**，不抽。
      const sidKey = String(agent?.session?.header?.id ?? "");
      const cardInFlight = state.autoOfferPending?.has(sidKey);
      const turnRec = state.turnObligation.get(sidKey);
      // DSH 0.4.0-rc.2：受限 Preset（无 ledger_write）、Plan 只读模式或用户取消 exit_plan_mode 结束的回合，不强行追回
      if (cardInFlight !== true && hasLedgerWriteTools(ctx, agent) && !planModeActiveFor(ctx, agent) && turnRec?.planCancelled !== true) {
        pullTurnEndObligation(ctx, state, agent, turn);
      }
    } catch (e) {
      // 弹卡片失败**绝不能影响回合关闭**。
      try {
        ctx.logger?.warn?.(`${name}: 回合末选择卡片未能送出：${String((e && e.message) || e)}`);
      } catch {
        /* 连 logger 都没有就算了 */
      }
    }
  });

  // ── 会话结束：清掉本会话的进程内状态 ─────────────────────────────────────
  ctx.on("agent/disposed", ({ agent }) => {
    try {
      const sid = agent?.session?.header?.id;
      if (typeof sid !== "string" || sid === "") return;
      const key = String(sid);
      const prefix = `${key}:`;
      for (const col of Object.values(state)) {
        if (col instanceof Map || col instanceof Set) {
          col.delete(key);
          for (const k of col.keys()) {
            if (typeof k === "string" && k.startsWith(prefix)) col.delete(k);
          }
        }
      }
      const suffix = `\u0000${key}`;
      for (const m of [settingsBaselines, blockSnapshots]) {
        for (const k of m.keys()) {
          if (typeof k === "string" && k.endsWith(suffix)) m.delete(k);
        }
      }
      // ★★★ D61 修复（2026-10-11）：会话结束时**把素材刷到盘上**，再清内存。
      //   ▶ 其余 8 行详注已抽到 源码注释/index.md（原 index.js:2028-2036）
      try {
        persistCapsuleMemory(String(sid), capsule?.get(String(sid)));
      } catch {
        /* 落盘失败无所谓：内存那份本来就要丢 */
      }
      try {
        capsule?.forget(String(sid));
      } catch {
        /* 清理失败无所谓 */
      }
      // 日志：把该会话攒着还没落盘的行冲掉，再清掉它的缓冲。
      try {
        collector?.forget(String(sid));
      } catch {
        /* 清理失败无所谓 */
      }
      forgetSessionCwd(String(sid));
    } catch {
      /* 清理失败无所谓 */
    }
  });

  // ── 卸载：精确注销（DSH 0.4.0 / Cordis 4.3 使用 ctx.effect，已移除 "dispose" 事件）──
  let disposedOnce = false;
  const runDispose = () => {
    if (disposedOnce) return;
    disposedOnce = true;
    // 卸载前把日志冲盘 —— 否则最后那一批采集行会随进程一起消失。
    try {
      collector?.flushNow();
    } catch {
      /* 冲盘失败不阻断卸载 */
    }
    // ★ D389：看板那张「会话 → 项目」表是**节流写**的（每 ≥3s 最多一次），
    //   所以退场时可能还欠着最后一次 —— 在这里补掉，否则"最后一次切项目"记不住。
    try {
      flushBoardRootsStore({ retry: false }); // 退场不能重新排定时器；失败保留状态而不在卸载后继续写。
    } catch {
      /* 落盘失败不阻断卸载 */
    }
    for (const d of disposers) {
      try {
        d();
      } catch {
        /* 注销失败不阻断面 */
      }
    }
  };
  try {
    if (typeof ctx.effect === "function") {
      ctx.effect(() => runDispose, `${name}: dispose`);
    }
  } catch {
    /* 兼容未暴露 ctx.effect 的旧测试桩 Proxy */
  }
  // 兼容旧测试桩直接派发 "dispose" 事件
  if (typeof ctx.on === "function") {
    ctx.on("dispose", runDispose);
  }
}
