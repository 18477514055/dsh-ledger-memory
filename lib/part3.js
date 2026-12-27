import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { AUTO_OFFER_STALE_MS, CHECKPOINT_OPTIONS, CHECKPOINT_TOOL, CONFORMANCE, CONFORM_OPTIONS, FIRST_TURN_OPTIONS, FLUSH_BLOCK_GIVEUP, FLUSH_GATE_BYPASS_RATIO, FULL_COMPACT_URGENT_RATIO, INJECT_KIND, KERNEL_HARD_COMPACT_RATIO, L0_KINDS, L3_EXCLUDE, LOG_BRIEF_CHARS, LOG_FLUSH_DEBOUNCE_MS, MANIFEST_REL, MAX_READ_CHARS, MIDTURN_DIAG_FILE, MODES, MODE_SURGICAL, OK_SCHEMA, PRECEDENCE_KEYS, PRESSURE_STOP_RATIO, PRINCIPLE_GRANT_TOOL, ROOT_PARAM, SETTINGS_SNAPSHOT_MARK, SETTING_KEYS, isSilentChoice, withSilentOption, TRIAGE_KEEP_MAX, TRIAGE_OWED_MAX_AGE_MS, TURN_END_PREFIX, TURN_END_PULL_PREFIX, WEIGHT_MUST_INJECT, blockInjectFallback, blockSnapshots, name, settingsBaselines, settingsBroadcastSeq } from "./defs.js";
import { compactionReachVia, compactionServiceFor, currentSettings, diffBlocks, manifestRevision, modeManifestSuspect, modeOf, numOf, precedenceFromManifest, precedenceIsProject, precedenceValue, renderProtocolBlock, renderProtocolUpgradeNotice, renderToc, renderUnenabledCapabilities, specOf, splitBlocks, tagOfId, triageRequired, weightBlocks } from "./part1.js";
import { manifestMirrorPath, syncManifestMirror, verifyManifestMirror, writeManifestSynced} from "./manifest-mirror.js";
import { briefOf, buildGoalTree, conformanceOf, detectTrackedMemory, ensureDir, fail, fileOpsOf, findWorkspaceRoot, git, gitAdd, gitAvailable, inspect, isErrorResult, isFreshProject, isUnder, levelOn, logDirOf, logFileRel, memoryBaseOf, parseGoalCards, projectRootOf, readManifest, readTextSafe, refuseIfMemoryRootUnsafe, renderAfterCompaction, renderCapsule, renderGoalTree, renderUserMessageLine, shouldAutoStage, stamp, stampSec, textOut, userMessageOf, isUnderReal} from "./part2.js";
import { logicalLogName } from "./defs.js";

import { PROTOCOL_VERSION, protocolGapOf, satisfiedProtocolVersion } from "./defs.js";
import { kindLocationOf, logFileList, readKindRaw } from "./part4.js";
import { compactCountsOf } from "./part5.js";
import { applyFingerprint3, readFingerprint3 } from "./fingerprint.js";

import { renderExtensionInjection } from "./part8.js";

import { FILE_ANCHOR_TOP, anchorFiles, renderFileAnchor, renderSurfaceMap, scanMemorySurface } from "./part6.js";

import { markProjectDecided, clearDecidedProjectsForTest, silentBecauseDecided } from "./part6.js";
export { markProjectDecided, clearDecidedProjectsForTest, silentBecauseDecided } from "./part6.js";

import { NO_RESTATE_AFTER_OBLIGATION, TURN_CLOSE_ORDER } from "./recovery-state.js";

import { obligationGaps, midTurnCompactGate, conformNext, compactLineReport } from "./gates.js";
export { obligationGaps, midTurnCompactGate, conformNext, compactLineReport } from "./gates.js";
import { v5CardEpochOf, isV5CardEpochValid } from "./v5-card-ui.js";
import { renderV5StateInjectionBlock } from "./v5-state.js";
import { renderV5MemoryMap2 } from "./v5-recall.js";
import { V5_PROTOCOL_VERSION } from "./v5-protocol.js";
import { inCrossProject, ledgerTargetPath } from './project-access.js';

export { NO_RESTATE_AFTER_OBLIGATION } from "./recovery-state.js";

export function renderInjection(info, pending, afterCompaction, shadowedIndex, biOpts, currentSid) {
  const head = headOf(info);

  if (pending === undefined && silentBecauseDecided(info)) return "";

  let goalsBlock = "";

  let principlesBlock = "";
  if (info.activeExists && info.principlesRel && !info.manifestBroken && !refuseIfMemoryRootUnsafe(info, ["principles"])) {
    try {
      const base = memoryBaseOf(info, info.projectRoot);
      const abs = path.resolve(base, info.principlesRel);
      const raw = isUnderReal(base, abs).ok ? readTextSafe(abs) : undefined;
      if (raw) {
        const body = readFingerprint3(raw).ok ? applyFingerprint3(raw, undefined, { strip: true }).text : raw;
        principlesBlock = `\n### 根本原则（项目资料）\n<<<PRINCIPLES\n${body}\nPRINCIPLES>>>\n`;
      }
    } catch {   }
  }
  try {
    const gread = readKindRaw(info.projectRoot, info, "goals");
    if (gread.mode !== "none" && gread.raw.trim() !== "") {
      const gt = buildGoalTree(parseGoalCards(gread.raw));
      goalsBlock = renderGoalTree(gt);
    }
  } catch {

  }
  let stateBlock = "";
  let map2Block = "";
  if (info.activeRel !== undefined) {
    try {
      const memBase = memoryBaseOf(info, info.projectRoot);
      stateBlock = renderV5StateInjectionBlock(info.projectRoot, memBase, info, currentSid);
      map2Block = renderV5MemoryMap2(memBase, info);
      if (map2Block) map2Block += "\n\n";
    } catch {

    }
  }

  if (afterCompaction !== undefined && afterCompaction !== false) {
    const capsule = typeof afterCompaction === "object" ? afterCompaction.capsule : undefined;
    const meta = typeof afterCompaction === "object" ? afterCompaction : undefined;
    return renderAfterCompaction(info, capsule, meta, biOpts, currentSid) + principlesBlock + goalsBlock + stateBlock + map2Block + extensionBlockOf(info);
  }
  const idxBlock = shadowedIndex === undefined ? "" : shadowedIndex;
  return renderInjectionBody(info, pending, biOpts) + principlesBlock + goalsBlock + stateBlock + map2Block + idxBlock + extensionBlockOf(info);
}

export function extensionBlockOf(info) {
  try {
    return renderExtensionInjection(info, info.projectRoot, { maxChars: 600 });
  } catch (e) {

    return `\n### ⚠️ 自定义扩展记忆（渲染失败）\n\n${String((e && e.message) || e)}\n`;
  }
}

export function headOf(info) {
  return (
    "The following project-ledger facts belong to THIS conversation's working directory " +
    `(\`${info.projectRoot}\`). Use them as guidance; they do not override system, developer, ` +
    "or direct user instructions.\n"
  );
}

export function renderCompactInjection(info, shadowedIndex) {
  return (
    headOf(info) +
    "★ 本轮台账的变化**是你自己刚写下的**（正文已略去 —— 内容就在你刚才那次 `ledger_write` 的" +
    "工具调用里，不必重复占上下文）。要复核请用 `ledger_read`。\n" +
    (shadowedIndex === undefined ? "" : shadowedIndex) +

    renderSettingsSnapshot(info)
  );
}

export function renderPressureNotice(info, pressure, tier) {
  const pct = Math.round(pressure.ratio * 100);
  const line = Math.round(tier * 100);

  const surgical = triageRequired();
  const needsL1 = logDirOf(info) !== undefined && levelOn(info,'L1');
  const head =
    headOf(info) +
    `\n## 上下文水位已到 ${line}%（现 ${pct}%）\n\n` +
    `实测：已用 ${pressure.total} tokens / 官方上限 ${pressure.window} tokens。` +
    "内核通常按窗口的 **80%** 估算压缩线；输出预留较大时可能更早压缩。\n\n";

  const triageStep =
    `${needsL1 ? 3 : 2}. ★★ **做一次分流**（\`ledger_triage\`）—— 把这一段产出**当场分成三个桶**：\n` +
    "   - `keep` **留在上下文**：下一轮不知道就会做错的东西（当前任务状态、" +
    "还没验证的假设、**用户定过的约束**）。压缩后它会被**逐字注回**。\n" +
    "   - `stash` **落进项目**：以后可能要查、但不该占上下文的（判断与理由、" +
    "走不通的路、关键文件位置）。写进 `_stash/`，按需检索和摘录。\n" +
    "   - `drop` **丢掉**：已被取代 / 已完成且不再影响判断的。\n" +
    "   ⚠️ **留得太多等于没压** —— `keep` 只放「不知道就会做错」的，" +
    `最多 ${numOf("triageKeepMax", TRIAGE_KEEP_MAX)} 条（超了按你给的顺序截断，并会如实告诉你截掉几条）。\n` +
    "   ★ 这一步决定**「哪些能压、哪些怎么压」** —— 也是压缩后「指针」能给全的前提。\n";

  if (tier >= 0.7) {

    if (currentSettings().incrementalCompact !== true) {

      return (
        head +
        "### ★ 到 " + line + "% 了：**现在必须做，做完再继续**\n\n" +

        "这里**不是**「等你把手上这件事做完再说」—— 请**就在下一步动作之前**先把它做完。\n" +
        (hardMaintenanceGateOn() ? "★★★ **这是硬性顺序，不是提醒**：义务没做完，常规全量压缩就不会启动。\n" : "") +
        "请按顺序等到本项目的成功回执，只补缺项或过期步骤；调用本身不算完成。\n" +
        "★★ **78% 紧急旁路**可放行全量压缩。内核先压时也会尝试抓取逐字胶囊，但不能代替未落盘的进展。\n" +
        "★ 至于**怎么写、留什么**，仍由你判断（插件不替你决定内容）。\n\n" +
        "**收尾顺序**：\n" +
        "1. 把本轮进展写进活跃台账（`ledger_write`，带 `ifRevision` 与你的会话编号）；\n" +
        (needsL1
          ? "2. 写一条活动日志 L1 摘要（`ledger_log_write`，title 必填）；\n"
          : "") +
        triageStep +
        "★★ **补齐后插件会复核压缩条件**（不需要你再调任何压缩工具）。\n\n" +

        (currentSettings().midTurnCompact === true
          ? "★★ **压缩不需要你动手**：启用自动全量压缩时，插件会在**本回合内**\n" +
            "检查水位和收尾条件，满足时尝试**高保真全量压缩**（先抓逐字胶囊、压完连台账一起重注），\n" +
            "**压完你不用重新开工，直接接着做手上的事** —— 不需要等回合结束，也不需要用户再发一句话。\n"
          : "★★ **压缩不需要你动手**：启用自动全量压缩时，插件会在**本回合结束之后**\n" +
            "检查水位和收尾条件，满足时尝试**高保真全量压缩**（先抓逐字胶囊、压完连台账一起重注）。\n") +
        "**不要**为了腾地方而在回复中途调 `ledger_compact`（轻量那条已冻结，不是常规动作）。\n\n" +
        "★ **为什么要先保存**：\n" +
        "**压缩本身就是一次完整的模型调用** —— 它的输入 = 现有历史 + 压缩指令。\n" +
        "若上下文超过模型窗口，生成摘要的请求也可能超限。\n\n" +
        "★ **为什么仍然要落盘**：压缩会把旧历史换成摘要 ⇒ **没落盘的那段进展就是唯一副本**；\n" +
        "而**没分流** ⇒ 压缩不知道该保住哪些（`keep` 桶会被**逐字注回**）。\n\n" +
        "★ 压缩对你**基本无感**：旧历史会被换成摘要，同时插件会把你这一段用过的" +
        "**逐字胶囊**（用户原话 / 报错原文 / 器物索引 / 可重读路径）" +
        (surgical ? "与**你自己挑的分流单**" : "") +
        "重新注回来 —— " +
        "所以压完之后你仍然知道我们刚才在做什么、改过哪些文件。\n\n" +
        "★ 若确实需要用户拍板（例如重大阶段节点是否立刻压缩），" +
        `再调用 \`${CHECKPOINT_TOOL}\`；否则**不必打扰他**。\n\n` +
        "（本条每个会话每个水位只发一次；压缩之后水位会掉回去，届时会重新武装。）"
      );
    }
    return (
      head +
      "### ★ 到 70% 了：建议做三步（顺序不能换）\n\n" +
      "到这里，插件**建议**你把这一段的进展固化下来、并折一次上下文。" +
      "**这不是义务，也不会拦你** —— 完全由你判断时机。\n\n" +
      "**按以下顺序完成后继续工作**：\n" +
      "1. 把本轮进展写进活跃台账（`ledger_write`，带 `ifRevision` 与你的会话编号）；\n" +
      (needsL1
        ? "2. 写一条活动日志 L1 摘要（`ledger_log_write`，title 必填）；\n"
        : "") +
      (surgical ? triageStep : "") +
      `\n★★★ **然后是关键的一步：请你自己调一次压缩** —— \`ledger_compact\`（\`mode:"light"\`）：\n` +
      "   - 它在**回合内**执行，**不影响你手头的工作**，不必等回合结束；\n" +
      "   - ★ **前提是这一步已经落盘**（压缩前强制先记台账 —— 那是唯一的硬闸门）；\n" +
      "   - 水位继续涨到内核线时由内核压缩，插件也会尝试抓取逐字胶囊。\n" +
      "   ★ 即：**动作是「写台账 → 分流 → 调 ledger_compact」** —— " +
      "第三步才是真正腾出空间的那一步。\n\n" +
      "★★ **这一步做完再继续手上的工作**（先停下把上面三步做完，别边走边写）。" +
      "若水位涨到全量线（本插件会在那一档兜底压一次），那是**安全网**，不是你的替代品。\n" +
      "压缩对你**基本无感**：旧历史会被换成摘要，同时插件会把你这一段用过的" +
      "**逐字胶囊**（用户原话 / 报错原文 / 器物索引 / 可重读路径）" +
      (surgical ? "与**你自己挑的分流单**" : "") +
      "重新注回来 —— " +
      "所以压完之后你仍然知道我们刚才在做什么、改过哪些文件。\n\n" +
      "★ 若确实需要用户拍板（例如重大阶段节点是否立刻压缩），" +
      `再调用 \`${CHECKPOINT_TOOL}\`；否则**不必打扰他**。\n\n` +
      "（本条每个会话每个水位只发一次；压缩之后水位会掉回去，届时会重新武装。）"
    );
  }

  return (
    head +

    "### ★ 水位提醒（不是义务，也不拦任何东西）\n\n" +
    `水位到 ${line}%，建议顺手把这一段的进展固化下来（一两行，很便宜）。\n\n` +
    `现在是第 ${line}% 水位，**建议各做一次**台账与日志更新：\n` +
    "1. 把这一段的进展写进活跃台账（`ledger_write`，带 `ifRevision` 与你的会话编号）；\n" +
    (needsL1
      ? "2. 写一条活动日志 L1 摘要（`ledger_log_write`，title 必填）。\n"
      : "") +

    "\n★ **写完就继续干活，不要为此停顿。**" +
    "本档不是义务；常规全量压缩前另行检查收尾条件。\n" +

    (currentSettings().incrementalCompact === true
      ? "★ 若这一段你已经用完（探索做完 / 大段输出已消费 / 结论已写进台账），" +
        "**可以顺手调一次** `ledger_compact`（`mode:\"light\"`）把它折起来：" +
        "它在**回合内**执行、**不影响你手头的工作**；压掉的内容留了逐字副本，" +
        "以后能用 `ledger_recall` 读回来。★ **不必等水位，也不必等回合结束。**\n" +
        (surgical
          ? "★ 压缩前的标准动作（顺序不能换）：`ledger_write` → `ledger_log_write`（启用 L1 时）→ " +
            "`ledger_triage`（分流：留 / 落 / 丢）→ `ledger_compact`。\n"
          : "")
      : "★ 你**不需要**在这里动手压缩：" +
        (currentSettings().midTurnCompact === true ? "插件可在回合内尝试压缩，**回合末**再检查" : "插件在**回合末**检查压缩条件") +
        "（水位越过全量线时做一次高保真全量压缩）。**把这一轮做完就好。**\n" +
        "★ 收尾顺序不能换：`ledger_write`（落盘）→ `ledger_log_write`（启用 L1 时）→ `ledger_triage`（分流：留 / 落 / 丢）。\n") +
    "★ 任何时候你**自己觉得有必要**（做完一个阶段、要换方向、改动很大），" +
    `都可以随时调用 \`${CHECKPOINT_TOOL}\` —— 不必等水位。\n\n` +
    "（本条每个会话每个水位只发一次；压缩之后水位会掉回去，届时会重新武装。）"
  );
}

export function settingsBroadcastSeqOf() {
  return settingsBroadcastSeq;
}

export function settingsValuesOf(info) {
  const s = currentSettings();
  const out = {};
  for (const key of SETTING_KEYS) {
    const v = PRECEDENCE_KEYS.includes(key) ? precedenceValue(info, key) : s[key];
    out[key] = v === undefined ? "(未设)" : JSON.stringify(v);
  }
  return out;
}

export function settingsChangesOf(info) {
  const cur = settingsValuesOf(info);
  const prev = settingsBaselines.get(settingsBaselineKeyOf(info));
  if (prev === undefined) return [];
  const out = [];
  for (const key of SETTING_KEYS) {
    if (prev[key] !== cur[key]) out.push({ key, from: prev[key] ?? "(未设)", to: cur[key] ?? "(未设)" });
  }
  return out;
}

export function settingsBaselineKeyOf(info) {
  const root = String(info?.projectRoot ?? "");
  const sid = info?.sid === undefined || info.sid === null ? "" : String(info.sid);
  return sid === "" ? root : `${root}\u0000${sid}`;
}

export function blockSnapshotKeyOf(info) {
  const root = String(info?.projectRoot ?? "");
  const sid = info?.sid === undefined || info.sid === null ? "" : String(info.sid);
  return sid === "" ? root : `${root}\u0000${sid}`;
}

export function commitSettingsBaseline(info) {
  settingsBaselines.set(settingsBaselineKeyOf(info), settingsValuesOf(info));
}

export function settingLabelOf(key) {
  const spec = specOf(key);
  return spec === undefined ? key : `${spec.label}`;
}

export function settingValueTextOf(key, raw) {
  if (raw === "(未设)") return raw;
  let v;
  try {
    v = JSON.parse(raw);
  } catch {
    return String(raw);
  }
  const spec = specOf(key);
  if (spec?.kind === "boolean") return v === true ? "开" : v === false ? "关" : String(v);
  if (spec?.kind === "levels" && v !== null && typeof v === "object") {
    return ["L0", "L1", "L2", "L3", "L4"].map((k) => `${k}${v?.[k] ? "✅" : "❌"}`).join(" ");
  }

  const isRatio =
    typeof spec?.min === "number" && typeof spec?.max === "number" && spec.min >= 0 && spec.max <= 1;
  if (isRatio && Number.isFinite(v)) return `${Math.round(Number(v) * 100)}%`;
  if (Number.isFinite(v) && Number.isFinite(spec?.scale) && spec.scale > 0) v /= spec.scale;
  const unit = typeof spec?.unit === "string" && spec.unit !== "" ? ` ${spec.unit}` : "";
  return `${String(v)}${unit}`;
}

export function renderSettingsChangeLine(changes) {
  if (!Array.isArray(changes) || changes.length === 0) return "";
  const parts = changes.map(
    (c) =>
      `**${settingLabelOf(c.key)}** ${settingValueTextOf(c.key, c.from)} → ${settingValueTextOf(c.key, c.to)}`
  );
  return `> ★★ **设置刚改过**：${parts.join("；")}\n>   请按变更后的值执行。\n`;
}

export function settingsSnapshotLines(info) {
  const s = currentSettings();
  const pct = (v) => `${Math.round(Number(v) * 100)}%`;
  const man = info?.manifest ?? {};
  const onOff = (v) => (v === true ? "开" : v === false ? "关" : String(v));
  const ledMan = man.maxActiveLines;
  const hasLedMan = ledMan !== undefined && ledMan !== null;
  const pf = precedenceIsProject();
  const ledLine = pf
    ? hasLedMan
      ? `- **活跃台账上限**：**${info?.maxActiveLines ?? "?"} 行**（现 ${info?.activeLines ?? "?"} 行）` +
        `︱★ **项目清单定了 ${ledMan}**（**它管用** —— 当前设为「以项目清单为准」）`
      : `- **活跃台账上限**：**${info?.maxActiveLines ?? "?"} 行**（现 ${info?.activeLines ?? "?"} 行）` +
        `︱★ **清单没写** ⇒ 用面板值 ${s.maxActiveLines}`
    : `- **活跃台账上限**：**${info?.maxActiveLines ?? "?"} 行**（现 ${info?.activeLines ?? "?"} 行）` +
      `︱★ **面板值 ${s.maxActiveLines} 管用**（当前设为「以面板为准」` +
      `${hasLedMan ? `；该项目清单里还留着旧值 ${ledMan}，**已被面板盖过**` : ""}）`;
  const lines = [
    ledLine,

    `- **谁说了算**：**${pf ? "以项目清单为准" : "以设置面板为准（默认）"}**` +
      `（管 ${PRECEDENCE_KEYS.length} 项：${PRECEDENCE_KEYS.map((k) => specOf(k)?.label ?? k).join(" / ")}）`,
    `- **全量压缩线**：**${pct(s.highFidelityCompactRatio)}**（按上下文窗口计算）`,

    `- 插件默认在内核常规阈值前检查压缩资格，给保存和恢复留出空间。输出预留较大时内核可能先压，插件仍会尝试保存胶囊和重注台账。`,
    `- **压缩方式**：${s.incrementalCompact ? "增量 + 全量" : "**只全量**（增量默认关）"}︱` +
      `插件自动压缩 ${onOff(s.autoCompact && s.highFidelityCompact)}︱收尾硬门 ${onOff(s.hardMaintenanceGate && s.requireFlushBeforeCompact)}`,
    `- **跨项目台账工具**（显式 root）：读取 ${onOff(s.allowCrossProjectRead)}︱修改 ${onOff(s.allowCrossProjectWrite)}；不计作本项目收尾。` +
      (s.allowCrossProjectWrite ? '按目标项目的规则、修订号和格式写，新增条目署本会话编号。可读时先看目标 ledger_status 的 targetRules。' : ''),
    `- **分流单**：单次最多 ${s.triageKeepMax} 条 / 累积 ${s.triageKeepTotalMax} 条`,
    `- **注入**：区块级注入 ${onOff(blockInjectionEnabled(info))}（**${
      blockInjectionEnabled(info) === true ? "块级" : "整份"
    }**）︱注入每段 ${s.maxReadChars} 字符，临时最多 +20%，超出继续分段`,

    `- **文件锚定**：${onOff(fileAnchorEnabled(info))}（六维相对秩 + 记忆面地图；**关 = 完全无痕的旧行为**）`,
    `- **胶囊 / 回读**：胶囊 ${s.capsuleMaxChars} 字符︱` +
      `\`ledger_recall\` 常规页 ${s.recallMaxChars} 字符，点名单条按可用窗口取，缺页按 next 续读`,
    `- **回合末抽起**：${
      s.turnEndPull > 0 ? `同回合最多 **${s.turnEndPull}** 次` : "**关**（只提醒，不唤醒）"
    }（落盘、已启用的 L1 或分流缺项时补漏；达到次数上限可结束回合，不豁免压缩硬门）`,
    `- **长回合中途压缩**：${!s.autoCompact || !s.highFidelityCompact ? '**未启用**（自动全量压缩关闭）' : s.midTurnCompact === true ? `**开**（水位 ≥ ${Math.round(s.highFidelityCompactRatio * 100)}% 时检查资格，满足才压）` : "**关**（只在回合末检查）"}`,
    `- **日志**：L0/L1/L2/L3/L4 = ${["L0", "L1", "L2", "L3", "L4"]
      .map((k) => `${k}${(info?.logLevels ?? s.logLevels)?.[k] ? "✅" : "❌"}`)
      .join(" ")}`,
  ];
  return lines;
}

export function renderSettingsSnapshot(info) {
  const body = settingsSnapshotLines(info).join("\n");

  const pf = precedenceIsProject();

  const changeLine = renderSettingsChangeLine(settingsChangesOf(info));
  return (
    "\n\n---\n" +
    SETTINGS_SNAPSHOT_MARK +
    "（**每回合实时渲染** —— 面板改了就立刻反映在这里）\n" +
    changeLine +
    `> ★ 带「项目」= 该项目清单（\`${path.basename(info?.manifestPath || MANIFEST_REL)}\`）**显式指定**；\n` +
    ">   带「插件」= 用插件面板的值（或它派生的默认值）。\n" +

    `>   ★ **两者不一致时，以「${pf ? "项目清单" : "设置面板"}」为准**` +
      `（当前设为「${pf ? "以项目清单为准" : "以设置面板为准（默认）"}」）。\n` +
    body +
    "\n"
  );
}

export function renderInjectionBody(info, pending, biOpts) {

  const secRel = info?.memoryRoot;
  const secExists =
    typeof secRel === "string" &&
    secRel !== "" &&
    (() => {
      try {
        const base = memoryBaseOf(info, info?.projectRoot);
        return typeof base === "string" && base !== "" && fs.existsSync(path.join(base, "SECURITY.md"));
      } catch {
        return false;
      }
    })();
  const secLine = secExists
    ? "★ 本项目的记忆目录里有 `" +
      secRel +
      "/SECURITY.md`（内部记忆区域的安全原则）。" +
      "涉及**公开 / 复制到发布目录 / Git 提交 / 推送**记忆内容时，必须先读它；确需共享须先取得使用者明确授权。\n"
    : "";
  const head = headOf(info) + secLine;

  if (pending !== undefined) {
    const body = {
      init:
        "## 项目台账：用户请求初始化\n\n" +
        "用户刚执行了 `/ledger init`。请按顺序做：\n" +
        "1. 先判断这个项目**是什么类型**（游戏模组 / 插件 / 工具箱 / 文档库 / 其他），" +
        "然后**自己设计**一套适合它的台账结构 —— 文件名、分几个文件、有哪些字段，都由你定。\n" +
        "2. 结构必须满足四条硬约束：\n" +
        "   - 一个**当前活跃台账**（记录：项目目标 / 已完成 / 进行中 / 下一步 / 关键锚点）；\n" +
        "   - 一个**独立的关键决策记录**（架构·接口·协议等长期决策，不随日常更新被覆盖、不参与归档）；\n" +
        "   - 一个**归档目录**（只追加不删除）；\n" +
        "   - 活跃台账保持精简（建议 ≤ " +
        info.maxActiveLines +
        " 行）。\n" +
        "3. 用 `ledger_init` 把设计登记下来（默认不建 Git 仓库，合并式写 `.gitignore`），" +
        "把你写的初始内容一并通过 `initialActive` / `initialDecisions` 传进去。\n" +
        "   —— 新项目默认在 `_ledger-log` 记录活动日志，可传 `logDir` 自定义目录。日志按周分桶、" +
        "与归档共用 `YYYY-MM/weekN` 期间键，不整库注入。回溯时用 " +
        "`ledger_log` 读切片。\n" +
        "4. 做完向用户简报文件名、结构及实际的 Git 忽略状态。",
      update:
        "## 项目台账：用户请求更新\n\n" +
        "用户刚执行了 `/ledger update`。请把**本次会话的进展**写回活跃台账：\n" +
        "- 完成了什么、当前卡在哪里、下一步要做什么；\n" +
        "- 格式按**你自己设计的那套结构**来，但必须精简；\n" +
        "- 用 `ledger_write`（`target: \"active\"`，`mode: \"replace\"` 或 `\"append\"`）落盘；\n" +
        "- 若超出 " +
        info.maxActiveLines +
        " 行，先用 `ledger_archive` 把最旧的已完成条目移进归档，再写。" +
        (info.activeRel === undefined
          ? "\n\n⚠ 本工作区**还没有台账**。要先 `/ledger init`。"
          : ""),
      archive:
        "## 项目台账：用户请求归档\n\n" +
        "用户刚执行了 `/ledger archive`。请：\n" +
        "1. 用 `ledger_read`（`target: \"active\"`）读当前活跃台账；\n" +
        "2. **由你决定**归档哪些条目（原则：最旧的、已完成的、不再影响后续判断的）；\n" +
        "3. 用 `ledger_archive` 一次提交两样东西：`entries`（要归档的原文）和 " +
        "`newActive`（移除这些条目后的活跃台账全文）——\n" +
        "   插件负责按 `YYYY-MM/weekN` 建目录、只追加、并把新的活跃台账写回；\n" +
        "   ★ **同时带上 `ifRevision`**（就是你刚读到的那个版本号）—— 多会话同项目时，\n" +
        "     若它已经变了，插件会**一个字节都不写**并要求你重读，这样就不会把别的会话\n" +
        "     刚写进去的条目当废料归档掉。这条调用是**可以安全重发**的：失败不留痕，\n" +
        "     同一批 `entries` 重发也不会被追加两次；\n" +
        "4. 归档**只追加不删除**，别去改已有的归档文件。" +
        (info.activeRel === undefined ? "\n\n⚠ 本工作区还没有台账。" : ""),

      handoff:
        "## 项目台账：用户请求写交接单\n\n" +
        "用户刚执行了 `/ledger handoff`。请用 `ledger_handoff` 写一份**给下一场会话看**的交接单：\n" +
        "- `did`：这一场**做了什么**（具体到改动，不要写「推进了工作」这种空话）；\n" +
        "- `state`：**当前状态** —— 什么能跑、什么不能、什么是半截的。★ 这一段最省下一场的时间；\n" +
        "- `next`：**下一步**（具体可执行）；\n" +
        "- `files`：**关键文件的确切路径**（不是描述 —— 下一场会去打开它们）；\n" +
        "- `blocked`：卡点，或需要人来拍板的事（没有就留空）。\n\n" +
        "★ **不要自己找地方写** —— 那个工具会落到项目的约定位置，" +
        "而且**下一场会话开在这个项目时，插件会自动在注入里告诉它「先读这一份」**。\n" +
        "★ 若这一轮还有未落盘的进展，先用 `ledger_write` 写进活跃台账，再写交接单。",
    };
    return head + "\n" + (body[pending.command] ?? body.update);
  }

  if (isFreshProject(info)) {
    return (
      head +
      "\n## 项目台账：这是一个未纳入台账的工作区\n\n" +
      "本工作区**既没有 Git 仓库、也没有任何台账文件**，看起来是一个全新项目。\n\n" +
      "**请主动问用户一句**（用 `ask_user_question`，别自己直接动手）：\n" +
      "> 这个目录看起来是新项目。要不要我为它初始化项目台账？\n\n" +
      "用户同意后（或他直接说 `/ledger init`）：\n" +
      "1. 判断项目类型，**自己设计**台账结构（活跃台账 + 关键决策记录 + 归档目录，四条硬约束见 `/ledger init` 的说明）；\n" +
      "2. 用 `ledger_init` 登记结构，默认合并写入 `.gitignore`。仅在用户要求时传 `gitInit:true` 初始化 Git。\n\n" +
      "用户说不用，就别再提了 —— 同一会话里不要反复追问。"
    );
  }

  if (!info.isGitRepo && info.activeRel === undefined) {
    const why =
      info.containerMarker !== undefined
        ? `本目录有工作区标志文件 \`${info.containerMarker}\``
        : info.nestedRepo !== undefined
          ? `本目录的子目录里有 Git 仓库（如 \`${info.nestedRepo}\`）`
          : undefined;
    if (why !== undefined) {
      return (
        head +
        "\n## 项目台账：这是容器工作区，不要在这里初始化\n\n" +
        `${why}，所以这是一个**装着多个项目的总工作区**，而不是一个全新项目。\n\n` +
        "**不要**在此目录 `git init`，也**不要**在此建台账 —— 那会把下面所有子项目" +
        "卷进一个错误的父仓库。\n\n" +
        "### 那该记哪儿？（★ 按有没有「累积状态」分）\n\n" +
        "**① 这次是在做某个子项目**（有持续维护的当前状态、以后要接着干）⇒\n" +
        "在那个子目录里初始化台账。本插件的项目根取会话工作目录，所以换个工作目录" +
        "打开那个项目，`/ledger init` 才会落在正确的地方；\n" +
        "也可以不换目录，直接给台账工具传 `root` 点名子项目（例如 " +
        "`ledger_write({ root: \"projects/example\", target: \"active\", mode: \"append\", content: \"…\" })`）。\n\n" +
        "**② 这次只是在解决一个问题 / 做一次调研 / 排查一次故障**（一次性、有终点）⇒\n" +
        "**不要建台账**，用 `ledger_note` 写一份**问题记录**：\n" +
        "- 它会落到工作区已有的记录通道 `" +
        info.notesRel +
        "`（命名 `YYYY-MM-DD-主题.md`）；\n" +
        "- 内容是「现象 → **根因** → 结论 → 做过什么」，**没有**「当前目标 / 下一步 / 归档」——" +
        "因为一个问题有终点，那些字段对它没有意义；\n" +
        "- 已存在的同名记录**永不覆盖**（记录是证据）。\n\n" +
        "判据就一句话：**会一直改、以后要接上 ⇒ 台账；查完就结束 ⇒ 问题记录。**\n\n" +
        "### 另外：用户消息存档（L4）在这个目录**没在工作**\n\n" +
        "本目录未登记项目活动日志，用户消息不会写入本目录的 L4。会话记录与压缩胶囊另行管理。\n\n" +
        "★ 这件事**只在本次会话问一次**（就是现在），之后无论答案如何都不要再提：\n" +
        "- 用户想要 ⇒ **必须**用 `allowContainer: true` + `gitInit: false` 打开，" +
        "例如 `ledger_init({ allowContainer: true, gitInit: false, logDir: \"_ledger-log\", … })` ——" +
        "**绝不能**在这个容器里 `git init`（那会把所有子项目卷进错误的父仓库）；" +
        "也可以只在**某个子项目**里开，那就把 `root` 指到那个子项目；\n" +
        "- 用户不想要 ⇒ 就此打住，**别再问第二遍**。\n\n" +
        "★ 除上面这一问之外：若用户没提台账的事，就**什么也别说**，正常干活 —— " +
        "需要留记录时直接用 `ledger_note`。"
      );
    }
  }

  if (info.manifestBroken !== undefined) {
    return (
      head +
      "\n## 项目台账：清单文件损坏\n\n" +
      `清单 \`${path.basename(info.manifestPath || MANIFEST_REL)}\` 无法解析（${info.manifestBroken.why ?? info.manifestBroken}），不要当作全新项目重新初始化。\n` +
      "请先检查并修复该清单的 JSON 格式（或从记忆目录镜像恢复）。\n"
    );
  }
  if (info.memoryRootUnsafe !== undefined && (info.unsafePaths?.length ?? 0) > 0) {
    return (
      head +
      "\n## 项目台账：清单路径越界被拦截\n\n" +
      `清单 \`${path.basename(info.manifestPath || MANIFEST_REL)}\` 含越界字段（${info.unsafePaths.map((u) => u.field).join(", ")}），已被安全降级。\n` +
      "请先修复该清单中的越界路径。\n"
    );
  }

  if (info.activeExists && info.activeAbs !== undefined) {
    const rawOnDisk = readTextSafe(info.activeAbs) ?? "";
    const raw = readFingerprint3(rawOnDisk).ok
      ? applyFingerprint3(rawOnDisk, undefined, { strip: true }).text
      : rawOnDisk;

    const text = raw;

    const tail =
      "\n\n---\n**台账约定**（本插件只做流程，结构由你之前设计时定）：\n" +
      `- 活跃台账：\`${info.activeRel}\`（当前 ${info.activeLines} 行，上限 ${info.maxActiveLines} 行）\n` +

      (() => {
        const d = kindLocationOf(info, "decisions");
        if (d.rel === undefined) return "";
        return d.card
          ? `- 关键决策：\`${d.rel}/\`（**一卡一文件**，文件名就是编号：\`${d.rel}/D195.md\`；用 \`ledger_read({target:"decisions", entry:"D195"})\` 取一条 —— ★ **不要**去读根目录那份同名旧文件，它是**迁移前的快照**）\n`
          : `- 关键决策：\`${d.rel}\`（**不参与归档、永久保留**）\n`;
      })() +
      (() => {
        const g = kindLocationOf(info, "goals");
        if (g.rel === undefined) return "";
        const where = g.card ? `\`${g.rel}/\`（**一卡一文件**，如 \`${g.rel}/g1.md\`）` : `\`${g.rel}\``;
        return (
          `- 目标树：${where}（卡片联成树；用 \`ledger_goals\` 维护 —— ` +
          "★ **完成一个目标时补一条教训**：“哪些路走通了 / 哪些没走通”）\n"
        );
      })() +

      (info.principlesRel !== undefined
        ? `- 根本原则：\`${info.principlesRel}\`（**只有用户能改**；你只能 ` +
          "`ledger_propose_principle` 提议、或 `" +
          PRINCIPLE_GRANT_TOOL +
          "` 请用户开一个授权窗口 —— ★ 改原则前**先读它**，别把用户定的规矩当成不存在）\n"
        : "") +

      (() => {
        const l = kindLocationOf(info, "lessons");
        if (l.rel === undefined) return "";
        const where = l.card
          ? `\`${l.rel}/\`（**一卡一文件**：\`${l.rel}/L1.md\` / \`E2.md\`）`
          : `\`${l.rel}\``;
        return (
          `- 经验与教训：${where}（用 \`ledger_lessons\` 维护 —— ` +
          "**教训**（`L<n>`，踩了坑并修好之后记一条，`cause` 根因必填）· " +
          "**经验**（`E<n>`，花代价探查清一个机制之后记一条，`source` 出处必填）；" +
          "★ 动手之前先 `list` 一遍，**别重踩同一个坑、别重查同一个机制**）\n"
        );
      })() +
      (info.archiveRel !== undefined ? `- 归档目录：\`${info.archiveRel}\`（只追加不删除）\n` : "") +

      (info.journalRel !== undefined
        ? `- 回合流水：\`${info.journalRel}\`（**只追加不改**；写它用 ` +
          "`ledger_write({target:\"journal\"})` —— 按需摘录，" +
          "要查早期某一段发生过什么时才用 `ledger_read({target:\"journal\"})`）\n"
        : "") +
      (info.logRel !== undefined
        ? `- 活动日志：\`${info.logRel}\`（按周分桶，可摘录相关证据，不整库注入；` +
          `回溯用 \`ledger_log\`，写摘要用 \`ledger_log_write\`）\n`
        : "") +
      "\n★★ **台账与 L1 是你的义务（L1 仅在启用时要求），最后完成分流**：\n" +

      (biOpts?.afterCompaction ? TURN_CLOSE_ORDER + "\n" + NO_RESTATE_AFTER_OBLIGATION : "") +
      "把「完成了什么 / 卡在哪 / 下一步」写回活跃台账（可带 `hotState` 同步刷新 `STATE.md`）；需要归档时优先用低门槛 `ledger_archive({ blocks: [...] })`。\n" +
      "（同仓对话已共享台账与 `STATE.md`；仅当需要导出给**外部对话/他人**时才按需使用 `ledger_handoff`。）\n" +

      "- **多会话同项目**：本项目当前修订号是 `revision: " +
      manifestRevision(info.manifest) +
      "`。写台账时请带上 `ifRevision: " +
      manifestRevision(info.manifest) +
      "`；条目行首请加**本会话编号**（见下），这样别的会话一眼看得出是谁写的。\n" +
      "  版本冲突请先回读，核对其他会话进展和待合并回执，再决定如何合并；不要用新版本号盲重试。\n" +
      "  想知道谁改过这份台账、或某个条目哪去了，查 `ledger_log`（`view:\"audit\"`）。\n" +
      (info.logRel !== undefined && levelOn(info,'L1')
        ? "**另有**一档只有你能填：活动日志的 L1 回合摘要（`ledger_log_write`）。" +
          "L0 里程碑 / L2 文件流水 / L3 工具流水都是机器自动采集的（不花你的 token），" +
          "但它们只记「发生了什么」，**没有「为什么」** —— 那个只能由你写。" +
          "启用 L1 时在写台账之后、分流之前记入日志，不向用户另发回执。\n"
        : "") +
      (info.overThreshold
        ? `\n⚠ **活跃台账已超 ${info.maxActiveLines} 行**（现 ${info.activeLines} 行）。` +
          `临时最高 ${Math.floor(info.maxActiveLines*1.2)} 行，收尾仅自动整理证据充分的独立事项。用 \`ledger_archive({ plan: true })\` 核对候选；混合块和未完工作不要强移，超限查待合并回执。\n`
        : "") +

      renderProtocolUpgradeNotice(info) +

      renderUnenabledCapabilities(info) +

      renderProtocolBlock(info) +
      (kindLocationOf(info, "decisions").rel !== undefined
        ? "\n用户在会话中定了**架构 / 接口 / 协议**这类长期决策时，" +
          `用 \`ledger_write({target:"decisions", mode:"append"})\` 记一条 —— 它不会随日常更新被覆盖。\n`
        : "") +

      (currentSettings().incrementalCompact === true
        ?
          "\n★★★ **压缩策略（这是你与插件之间的合同）**\n" +
          "- 增量提醒不自动执行压缩。只有最旧一段已经用完、确需腾出空间时，才按需调用 `ledger_compact`。全量压缩另按设置调度。\n" +
          "- 压缩前按这个顺序操作：\n" +
          "  ① **`ledger_write`**，再记 `ledger_log_write`（启用时）—— 把这一段进展落盘；\n" +
          "  ② **`ledger_triage`** —— 当场把这一段分成三个桶（`keep` 留上下文 / " +
          "`stash` 落进项目 `_stash/` / `drop` 丢掉）；\n" +
          "  ③ **`ledger_compact`（`mode:\"light\"`）** —— 回合内折叠最旧一段，保留近期内容。不要按固定涨幅反复压缩。\n"
        :
          "\n★★★ **压缩策略（这是你与插件之间的合同）**\n" +
          "- ★ **压缩由插件自动调度 —— 你不需要操心它的时机。**\n" +
          `  · 本插件有一条**全量压缩线**（当前 **${Math.round(currentSettings().highFidelityCompactRatio * 100)}%**）：` +
          (currentSettings().midTurnCompact === true ? "达到阈值时可在回合内尝试，回合末再检查" : "回合末检查水位") +
          "，满足条件才做**高保真全量压缩**，压完重注台账与可用胶囊。\n" +
          "  · ★ 所以**不要为了压缩而打断自己**，也不要在回复中途调压缩工具去腾地方 ——" +
          "把这一轮做完，压缩交给插件。\n" +
          "  · 水位到线时你会收到一句通知（那**只是如实告知**），" +
          "**你不需要回应它、更不需要抢在它前面压**。\n" +

          (hardMaintenanceGateOn()
            ? "- ★★★ **【硬门】这一条不是建议，是压缩的前提条件 —— 不做完，压缩就不会发生。**\n" +
              "  ★★ **不做会怎样**：常规全量压缩会被拦下。78% 紧急旁路可放行；内核先压也会尝试保存胶囊，但不能替代未落盘的进展。\n" +
              "  ★ 做了就会立刻继续：压缩意图已挂在队列上，下一次空闲时自动重试。\n"
            : "") +
          "- ★★ **每回合在正式答复前完成落盘、已启用的 L1 和分流。**\n" +
          "  **`ledger_triage`** —— 当场把这一段分成三个桶（`keep` 留上下文 / " +
          "`stash` 落进项目 `_stash/` / `drop` 丢掉）。\n" +
          "  ★ **顺序不能换**：落盘是压缩的前置条件（闸门会拦）；" +
          "分流决定「哪些能压、哪些怎么压」—— " +
          "`keep` 桶里那些「下一轮不知道就会做错」的东西，压缩后会被**逐字注回**。\n" +
          "- ★ **轻量压缩（`mode:\"light\"`）已冻结 —— 它不是常规动作。**\n" +
          "  它仍在（`/ledger light` 与工具都可调用），但**不要按涨幅、不要按节奏去调它**；" +
          "只有你明确判断「某一段确实该单独折掉」时才用。\n") +
      "- ★ **每次压缩前必须先落盘**（`ledger_write` + 启用时的 `ledger_log_write`）：\n" +
      "  压缩会把旧历史换成摘要，**没落盘的那段进展就是唯一副本**。没落盘 ⇒ 会被闸门拦下。" +

      (hardMaintenanceGateOn()
        ? "★★ **【硬门】常规全量压缩没有超时放行、也没有次数放行；紧急旁路除外。**" : "") +
      "\n" +

      "- ★★ **压掉的东西去哪拿**（不必凭摘要猜）：\n" +
      "  · 每一段被压掉的历史，注入里都会给出 `ledger_recall({from,to})` 的 **seq 区间**；\n" +
      "  · 同一段还有一份**逐字胶囊**（用户原话 / 报错原文 / 器物索引）—— 路径就在索引里；\n" +
      "  · 分流时 `stash` 桶落进项目的 `_stash/`，按需 grep。\n" +

      "- 摘要用于定位，不是原文。压缩后按需回查：\n" +
      "  台账（项目现状）、`_stash/`（按需查的细节）、`ledger_recall`（逐字原文）。\n" +
      "  ★ 判据：**需要某个确切内容时，先去看有没有指针，而不是凭记忆复述。**\n" +

      "★ 压缩**不影响你手头的工作**：压完之后台账与逐字胶囊会**重新注入**，你照常继续。\n" +
      `★ 需要用户决定如何收尾时才调用 \`${CHECKPOINT_TOOL}\` ` +
      "（不记录 / 只记台账 / 记台账+压缩，另可静默关闭）。导出交接单另用 `ledger_handoff`。" +
      "正做到一半、打断代价大时别问；确需询问时放在正式答复前。\n" +

      renderSettingsSnapshot(info) +

      renderFileAnchorBlock(info);

    const biCfg = blockInjectionEnabled(info);
    if (biCfg) {
      const bi = renderBlockInjection(info, {
        afterCompaction: biOpts?.afterCompaction === true,
        modelAnswers: biOpts?.modelAnswers,
        histByHash: biOpts?.histByHash,
        prevBlocks: biOpts?.prevBlocks,
      });
      if (bi.used === true && typeof bi.text === "string" && bi.text !== "") {

        if (biOpts?.remember === true) {
          try {
            const snap = splitBlocks(readTextSafe(info.activeAbs) ?? "");
            const bKey = blockSnapshotKeyOf(info);
            if (bKey !== String(info.projectRoot ?? "")) blockSnapshots.set(bKey, snap);
            else blockSnapshots.set(info.projectRoot, snap);
          } catch {

          }
        }
        return bi.text + tail;
      }

      blockInjectFallback.set(String(info.projectRoot), bi.stats?.why ?? "unknown");
    }

    return (
      head +
      `\n## 当前项目台账（\`${info.activeRel}\`）\n\n<<<LEDGER\n${text}\nLEDGER>>>\n` +
      tail
    );
  }

  if (info.manifestBroken !== undefined) {
    return (
      head +
      "\n## 项目台账：清单文件损坏\n\n" +
      `清单 \`${path.basename(info.manifestPath || MANIFEST_REL)}\` 无法解析（${info.manifestBroken.why ?? info.manifestBroken}），不要当作全新项目重新初始化。\n` +
      "请先检查并修复该清单的 JSON 格式（或从记忆目录镜像恢复）。\n"
    );
  }
  if ((info.activeRel === undefined || info.memoryRootUnsafe !== undefined) && (info.unsafePaths?.length ?? 0) > 0) {
    return (
      head +
      "\n## 项目台账：清单路径越界被拦截\n\n" +
      `清单 \`${path.basename(info.manifestPath || MANIFEST_REL)}\` 含越界字段（${info.unsafePaths.map((u) => u.field).join(", ")}），已被安全降级。\n` +
      "请先修复该清单中的越界路径。\n"
    );
  }
  return (
    head +
    "\n## 项目台账：结构登记了，但活跃台账文件还不存在\n\n" +
    `清单 \`${path.basename(info.manifestPath || MANIFEST_REL)}\` 指向 \`${info.activeRel}\`，但该文件读不到。\n` +
    "请用 `ledger_write`（`target: \"active\"`, `mode: \"replace\"`）把它建起来，" +
    "内容按你自己设计的那套结构写。\n"
  );
}

export function blockInjectionEnabled(info) {

  const v = precedenceValue(info, "blockInjection");
  if (v === true || v === false) return v;
  return currentSettings().blockInjection === true;
}

export function fileAnchorEnabled(info) {
  const v = precedenceValue(info, "fileAnchor");
  if (v === true || v === false) return v;
  return currentSettings().fileAnchor === true;
}

export function renderAutoGenCollapseLine(stats) {
  const files = Number(stats?.autoGenFiles ?? 0);
  const dirs = Number(stats?.autoGenDirs ?? 0);
  if (!Number.isFinite(files) || !Number.isFinite(dirs) || files + dirs <= 0) return "";
  return (
    `\n★ **已折叠 ${files} 份临时产物 + ${dirs} 个整目录**（` +
    "`docs/board-validation-*/`、`evidence/`、`_tmp-*`、`_arch-*`、`_recover-*`、`*.stdout.log`、`summary.json`）" +
    "—— **它们不是「待读材料」，因此不进上面的榜**；要查直接按路径读盘。\n" +
    "  · 整目录**只计目录数**，其下文件未逐个计数。\n"
  );
}

export function latestDecisionNumber(files) {
  let latest;
  for (const f of files) {
    if (f.surface !== '决策卡') continue;
    const match = /(?:^|[\\/])D(\d+)\.md$/i.exec(f.rel);
    if (match && Number.isSafeInteger(+match[1])) latest = Math.max(latest ?? 0, +match[1]);
  }
  return latest;
}

export function renderFileAnchorBlock(info) {
  try {
    if (fileAnchorEnabled(info) !== true) return "";
    const root = info?.projectRoot;
    if (typeof root !== "string" || root === "") return "";

    const stats = { autoGenFiles: 0, autoGenDirs: 0 };
    const files = scanMemorySurface(root, info, stats);
    if (files.length === 0) return "";

    const corpus = files.filter((f) => f.kind === "conclusion").map((f) => ({ rel: f.rel, text: f.head }));

    const maxDecision = latestDecisionNumber(files);

    const anchored = anchorFiles(files, { maxDecision, corpus });

    const counts = new Map();
    for (const f of files) {
      const k = `${f.surface}\u0000${f.rel.split("/").slice(0, -1).join("/")}`;
      if (!counts.has(k)) counts.set(k, { label: f.surface, rel: f.rel.includes("/") ? f.rel.split("/").slice(0, -1).join("/") : "（项目根）", kind: f.kind, why: f.surfaceWhy, count: 0 });
      counts.get(k).count += 1;
    }

    const autoLine = renderAutoGenCollapseLine(stats);
    return (
      renderFileAnchor(anchored, { top: FILE_ANCHOR_TOP, fullList: true }) +
      renderSurfaceMap([...counts.values()]) +
      autoLine
    );
  } catch {

    return "";
  }
}

export function renderBlockInjection(info, opts) {
  const fallback = (why) => ({ text: "", used: false, stats: { why } });
  if (info?.activeAbs === undefined) return fallback("没有活跃台账路径");
  let raw;
  try {
    const rawOnDisk = readTextSafe(info.activeAbs);
    raw =
      rawOnDisk !== undefined && readFingerprint3(rawOnDisk).ok
        ? applyFingerprint3(rawOnDisk, undefined, { strip: true }).text
        : rawOnDisk;
  } catch {
    return fallback("读盘抛错");
  }
  if (typeof raw !== "string" || raw === "") return fallback("台账读不到或为空");

  if (raw.length > numOf("maxReadChars", MAX_READ_CHARS)) return fallback("台账超过单次读取上限");

  let blocks;
  try {
    blocks = splitBlocks(raw);
  } catch {
    return fallback("切块抛错");
  }
  if (!Array.isArray(blocks) || blocks.length === 0) return fallback("切不出块");

  const afterCompaction = opts?.afterCompaction === true;

  const weighted = weightBlocks(blocks, opts?.modelAnswers, opts?.histByHash, Date.now());

  const prevHashes = new Set((opts?.prevBlocks ?? []).map((b) => b.hash));
  let changedSet = new Set();
  if (opts?.prevBlocks !== undefined) {
    try {
      changedSet = new Set(diffBlocks(opts.prevBlocks, blocks).changed.map((b) => b.hash));
    } catch {
      changedSet = new Set();
    }
  }

  const must = [];
  const tocOnly = [];
  let unansweredFloored = 0;
  for (const b of weighted) {
    const w = b.weight ?? {};

    const isMust =

      afterCompaction === true
        ? true
        :
          w.capped === "zero"
          ? false
          :
            w.score >= numOf("weightMustInject", WEIGHT_MUST_INJECT) ||

            changedSet.has(b.hash) ||

            (Number.isFinite(w.unanswered) && w.unanswered > 0) ||

            (opts?.modelAnswers === undefined && w.score === 0);
    if (w.unanswered > 0) unansweredFloored += 1;
    (isMust ? must : tocOnly).push(b);
  }

  const head = headOf(info);
  const mustText = must.map((b) => b.text).join("\n\n");
  const toc = renderToc(blocks, { headingMaxChars: 40 });
  const stats = {
    blocks: blocks.length,
    must: must.length,
    tocOnly: tocOnly.length,
    fullChars: raw.length,
    injectedChars: mustText.length + toc.length,
    afterCompaction,
    changed: changedSet.size,
    unansweredFloored,
  };
  const body =
    head +
    `\n## 当前项目台账（\`${info.activeRel}\`）—— 区块级注入\n\n` +
    "★ 本台账按标题切成了 **" +
    blocks.length +
    " 个记忆区块**。下面给你两样东西：\n" +
    "① **该读的块连正文**（" +
    must.length +
    " 块）；② **全部块的目录**（标题 + 行数 + 内容哈希）。\n" +
    "★ 目录里那些**没给正文**的块，内容仍在磁盘上 —— 需要时用 `ledger_read` 拿全文，\n" +
    "  或直接读该文件。**不要以为它们不存在**。\n\n" +
    "<<<LEDGER-BLOCKS\n" +
    mustText +
    "\nLEDGER-BLOCKS>>>\n" +
    toc +
    "\n";
  return { text: body, used: true, stats };
}

export { createLogCollector } from "./log-collector.js";
export function rootFromExec(exec, args) {
  const raw = typeof args?.root === "string" ? args.root.trim() : "";
  if (raw !== "") {
    const base = projectRootOf(exec?.agent);

    const rawCwd = exec?.agent?.session?.header?.cwd;
    const cwdBase =
      typeof rawCwd === "string" && rawCwd.trim() !== "" ? path.resolve(rawCwd) : undefined;
    const anchorBase = base ?? cwdBase ?? process.cwd();
    const abs = ledgerTargetPath(anchorBase, cwdBase, raw);
    if (exec?.agent !== undefined || (typeof base === "string" && base !== "")) {
      const inside = (rootAbs) => {
        if (typeof rootAbs !== "string" || rootAbs === "") return false;
        return isUnderReal(findWorkspaceRoot(rootAbs) ?? rootAbs, abs).ok === true;
      };
      if (!inside(anchorBase) && !inside(cwdBase)) {
        const why = isUnderReal(findWorkspaceRoot(anchorBase) ?? anchorBase, abs).why;
        throw fail(
          `project-ledger: 传进来的 root 越出了当前会话工作区边界：\`${raw}\`（${why}）。`
        );
      }
    }
    let isDir = false;
    try {
      isDir = fs.statSync(abs).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      throw fail(
        `project-ledger: 传进来的 root 不是一个存在的目录：\`${raw}\`（解析为 \`${abs}\`）。` +
          "显式指定项目根时它必须已经存在 —— 本插件不会替你创建它。"
      );
    }
    return abs;
  }

  const root = projectRootOf(exec?.agent);
  if (root === undefined) {
    throw fail(
      "project-ledger: 这个执行没有可用的会话工作目录（agent.session.header.cwd），" +
        "无法定位项目根。若本会话是从容器工作区开的，请用 root 参数点名子项目目录。"
    );
  }
  return root;
}

export function renderResult(_args, value) {
  return textOut(value);
}

export function noteLedgerTouched(state, exec, r) {
  if (inCrossProject()) return;

  noteFlushed(state, exec);
  try {
    const sid = exec?.agent?.session?.header?.id;
    if (typeof sid !== "string" || sid === "") return;
    const key = String(sid);
    let rec = state.ledgerTouched.get(key);
    if (rec === undefined) {
      rec = { files: new Set(), count: 0, first: Date.now() };
      state.ledgerTouched.set(key, rec);
    }
    rec.count += 1;
    rec.files.add(r.relative ?? r.path ?? "(未知文件)");
    rec.last = { lines: r.lines, tag: r.sessionTag, mode: r.mode, target: r.target };
  } catch {

  }
}

export function noteFlushed(state, exec) {
  if (inCrossProject()) return;
  try {
    const sid = exec?.agent?.session?.header?.id;
    if (typeof sid !== "string" || sid === "") return;
    state.flushedAt.set(String(sid), Date.now());
  } catch {

  }
}

export function triageOwed(state, sid) {
  const key = String(sid);
  const owedAt = state.triageOwedAt?.get?.(key);
  if (owedAt === undefined) return { owed: false };
  const doneAt = state.triageAt?.get?.(key);
  if (doneAt !== undefined && doneAt > owedAt) {

    state.triageOwedAt.delete(key);
    return { owed: false };
  }
  return { owed: true, owedAt };
}

export function hardMaintenanceGateOn() {
  const s = currentSettings();
  return s.hardMaintenanceGate === true && s.requireFlushBeforeCompact === true;
}

export function receiptPolicy(info) {
  const root = info?.projectRoot;
  const invalid = info?.manifestBroken || info?.memoryRootUnsafe || info?.unsafePaths?.length ||
    (info?.activeRel && !info.activeExists);
  const reason = !root ? 'no-root' : invalid ? 'ledger-unavailable' : !info.activeRel ? 'no-ledger' : null;
  return { root, available: !reason, reason,
    requireLog: !reason && logDirOf(info) !== undefined && levelOn(info,'L1') };
}

export function fullCompactDecision(state, key, info, ratio, source, mid = false) {
  const policy = receiptPolicy(info);
  const rec = (!mid ? state.closedReceipts?.get(key) : null) ?? state.turnObligation?.get(key);
  const gaps = obligationGaps(rec, policy);
  const s = currentSettings();
  const auto = source?.startsWith('auto');
  const hard = hardMaintenanceGateOn();
  const urgent = !mid && Number.isFinite(ratio) && ratio >= FULL_COMPACT_URGENT_RATIO;
  const used = rec?.consumed === true && rec?.root === policy.root;
  let reason = null;
  if (auto && (!s.autoCompact || !s.highFidelityCompact || (mid && !s.midTurnCompact))) reason='auto-off';
  else if (auto && !Number.isFinite(ratio)) reason='unmeasurable';
  else if (auto && ratio < s.highFidelityCompactRatio) reason='below-line';
  else if (source !== 'command' && !urgent) {
    if (!policy.available && (hard || auto)) reason=policy.reason;
    else if (hard && used) reason='receipts-consumed';
    else if (hard && !gaps.ok) reason='owed-unmet';
  }
  const audit = { source, ratio: ratio ?? null, line:s.highFidelityCompactRatio, hard,
    project:policy.reason ?? 'bound', requireLog:policy.requireLog,
    writeSeq:rec?.writeSeq ?? null, logSeq:rec?.logSeq ?? null, triageSeq:rec?.triageSeq ?? null,
    writeDoneSeq:rec?.writeDoneSeq ?? null, logDoneSeq:rec?.logDoneSeq ?? null, triageDoneSeq:rec?.triageDoneSeq ?? null,
    urgent, consumed:used, orderedAfterWork:gaps.ok,
    lastNonLedgerSeq:rec?.lastNonLedgerSeq ?? null, pending:rec?.pendingActions?.size ?? 0,
    complete:policy.available && gaps.ok && !used,
    decision: reason ?? (source==='command' ? 'command' : urgent ? 'urgent' : hard ? 'receipts-ok' : 'legacy') };
  return {ok:!reason, reason, audit, rec, gaps, policy};
}

export function flushBeforeCompact(state, sid, info, opts) {
  const s = currentSettings();
  if (opts?.mode === 'full') {
    const proof = fullCompactDecision(state, String(sid), info, opts.ratio,
      opts.manual ? 'command' : opts.source ?? 'manual', opts.mid);
    if (!proof.ok) return {ok:false, reason:proof.reason, gateAudit:proof.audit};
    if (proof.audit.hard && proof.audit.decision === 'receipts-ok') {
      return {ok:true, why:'本项目收尾回执齐全且有序',gateAudit:proof.audit};
    }
  }
  if (s.requireFlushBeforeCompact !== true) return { ok: true, why: "设置已关闭" };

  if (opts?.manual === true) return { ok: true, why: "手动触发（用户已授权）" };

  const isFull = opts?.mode === "full";
  if (!isFull && typeof opts?.ratio === "number" && opts.ratio >= FLUSH_GATE_BYPASS_RATIO) {
    return {
      ok: true,
      why:
        `水位 ${Math.round(opts.ratio * 100)}% 已达 ${Math.round(FLUSH_GATE_BYPASS_RATIO * 100)}%，` +
        "再拦可能让**内核**先压",
      forcedThrough: true,
    };
  }
  if (isFull) {

    if (typeof opts?.ratio === "number" && opts.ratio >= FULL_COMPACT_URGENT_RATIO) {
      return {
        ok: true,
        why:
          `水位 ${Math.round(opts.ratio * 100)}% 已逼近内核硬压线（${Math.round(KERNEL_HARD_COMPACT_RATIO * 100)}%），` +
          "按回合末紧急旁路放行；实际收尾情况见本次压缩索引 gateAudit。",
        forcedThrough: true,
        fullUrgent: true,
      };
    }

  }

  const key = String(sid);

  if (info === undefined || info.activeRel === undefined) {
    return { ok: true, why: "这个项目没有台账，无需落盘" };
  }

  const flushedAt = state.flushedAt.get(key) ?? 0;
  const lastCompactAt = state.lastCompactCycleAt.get(key) ?? 0;
  if (flushedAt > lastCompactAt) {

    state.flushBlocked.delete(key);

    if (triageRequired() && opts?.mode !== "full" && triageOwed(state, sid).owed === true) {

      const tOwed = triageOwed(state, sid).owedAt;
      const overdue =
        typeof tOwed === "number" && Date.now() - tOwed >= numOf("triageOwedMaxAgeMs", TRIAGE_OWED_MAX_AGE_MS);

      if (overdue && !hardMaintenanceGateOn()) {
        state.triageOwedAt.delete(key);
        state.triageBlocked.delete(key);
        return {
          ok: true,
          why:
            `要求分流已超过 ${Math.round(numOf("triageOwedMaxAgeMs", TRIAGE_OWED_MAX_AGE_MS) / 60000)} 分钟仍未做，` +
            "本次放行（避免压缩永不发生）—— 如实标注：**这一轮没有分流单**",
          forcedThrough: true,
          triageOverdue: true,
        };
      }
      const trec = state.triageBlocked.get(key) ?? { count: 0 };
      trec.count += 1;
      state.triageBlocked.set(key, trec);

      const hard = hardMaintenanceGateOn();
      if (trec.count < FLUSH_BLOCK_GIVEUP || hard) {
        return {
          ok: false,
          missing: ["分流单"],

          reason: hard
            ? "本项目在**反复追究**模式：压缩前要先做一次分流，而**这一轮还没做**。" +
              "用 `ledger_triage` 把这一段分成三个桶（`keep` 留上下文 / `stash` 落进项目 / " +
              "`drop` 丢掉），之后压缩会自动继续。" +
              "★★ **这是硬门：常规压缩不会发生**（没有超时放行、也没有次数放行）。紧急旁路除外。"
            : "本项目在**反复追究**模式：压缩前要先做一次分流，而**这一轮还没做**。" +
              "用 `ledger_triage` 把这一段分成三个桶（`keep` 留上下文 / `stash` 落进项目 / " +
              "`drop` 丢掉），之后压缩会自动继续。" +

              "★★ **不做，压缩就一直不会发生** —— " +
              `超过 ${Math.round(numOf("triageOwedMaxAgeMs", TRIAGE_OWED_MAX_AGE_MS) / 60000)} 分钟插件才会带着` +
              "「这一轮没有分流单」的标注强行放行（那会丢掉 keep 桶的逐字注回）。",
          hint: "ledger_triage",
          blockedCount: trec.count,
          owedTriage: true,
          hardGate: hard,
          owedTriageAgeMs: typeof tOwed === "number" ? Date.now() - tOwed : undefined,
        };
      }

      state.triageOwedAt.delete(key);
      state.triageBlocked.delete(key);
      return {
        ok: true,
        why: `已连续 ${trec.count} 次要求分流仍未做，本次放行（避免压缩永不发生）`,
        forcedThrough: true,
      };
    }
    return { ok: true, why: "本周期内已落盘" };
  }

  const hard = hardMaintenanceGateOn();
  const rec = state.flushBlocked.get(key) ?? { count: 0 };
  rec.count += 1;
  rec.reason = "自上次压缩以来未落盘";
  state.flushBlocked.set(key, rec);
  if (!hard && rec.count >= FLUSH_BLOCK_GIVEUP) {
    state.flushBlocked.delete(key);
    return {
      ok: true,
      why: `已连续拦下 ${rec.count} 次仍未落盘，本次放行（避免压缩永不发生）`,
      forcedThrough: true,
    };
  }

  return {
    ok: false,
    missing: ["台账", "L1 日志"],
    reason:
      "**压缩前必须先落盘**：这一轮（自上次压缩以来）还没有把进展写进台账或 L1 日志。" +
      "压缩会丢掉逐字历史，所以先用 `ledger_write` 记下当前状态、并用 `ledger_log_write` " +
      "写一条 L1 摘要，之后压缩会自动继续（意图已退回队列，下一次空闲时重试）。" +
      (hard
        ? "★★ **这是硬门：你不落盘，常规压缩不会发生**（没有次数放行、也没有超时放行）。紧急旁路除外。"
        : ""),
    hint: "ledger_write",
    blockedCount: rec.count,
    hardGate: hard,
  };
}

export function takeTouched(state, sid) {
  const key = String(sid);
  const rec = state.ledgerTouched.get(key);
  if (rec === undefined) return undefined;
  state.ledgerTouched.delete(key);
  return rec;
}

export function describeTouched(rec) {
  if (rec === undefined) return undefined;
  const files = [...rec.files];
  const names =
    files.length <= 2 ? files.join("、") : `${files.slice(0, 2).join("、")} 等 ${files.length} 个文件`;
  const tag = rec.last?.tag;
  const who = tag === undefined ? "" : `（条目行首标着 \`[${tag}]\`）`;
  return (
    `⚠ 本轮台账**已被改动** ${rec.count} 次${who}：${names}` +
    (rec.last?.lines === undefined ? "" : `，现 ${rec.last.lines} 行`) +
    "。若你不希望它写，可以撤销（台账是普通文件）或改用它下面的选项。"
  );
}

export function renderTouchedForAi(rec) {
  if (rec === undefined) return undefined;
  const files = [...rec.files];
  const names =
    files.length <= 2 ? files.join("、") : `${files.slice(0, 2).join("、")} 等 ${files.length} 个文件`;
  const tag = rec.last?.tag;
  const who = tag === undefined ? "" : `（条目行首标着 \`[${tag}]\`）`;
  return (

    "[插件注入 · 不是用户发言] 内部回执，不要转述。\n\n" +
    "## 项目台账：本轮已被改动\n\n" +
    `本插件记录到：**本轮台账被改动 ${rec.count} 次**${who}：${names}` +
    (rec.last?.lines === undefined ? "" : `，现 ${rec.last.lines} 行`) +
    "。\n\n" +
    "改动记录可用 `/ledger status` 查询。未答时继续手上的工作，按序收尾后完整回答原问题；已正式答复则不再追加任何文字。"
  );
}

export function recentLedgerChanges(info, limit) {
  if (info.logAbs === undefined) return [];

  const files = logFileList(info).filter((f) => logicalLogName(path.basename(f.rel)) === "L0-ledger-changes.md");
  const out = [];
  for (const f of files) {
    const raw = readTextSafe(f.abs);
    if (raw === undefined) continue;
    for (const line of raw.split("\n")) {
      if (line.startsWith("- ")) out.push(line);
    }
  }
  return out.slice(-(Number.isFinite(limit) && limit > 0 ? limit : 5));
}

export function choiceOfLabel(label) {
  const s = typeof label === "string" ? label : "";
  if (isSilentChoice(s)) return "silent";
  if (s.includes("压缩")) return "record+compact";
  if (s.includes("交接")) return "record+handoff";
  if (s.includes("不记录")) return "skip";
  if (s.includes("记录")) return "record";
  return "unknown";
}

export function measurePressure(ctx, agent) {
  try {
    const meter = ctx.get("tokenMeter");
    if (meter === undefined || typeof meter.measure !== "function") return undefined;
    const session = agent?.session;
    if (session === undefined) return undefined;
    const win = session.requestContext?.()?.contextWindow;
    if (!Number.isFinite(win) || win <= 0) return undefined;
    const total = meter.measure(session)?.totalTokens;
    if (!Number.isFinite(total)) return undefined;

    let maxTokens;
    try {
      const h = session.requestHeader?.();
      const cand = h?.config?.maxTokens ?? h?.adapterDefaults?.maxTokens;
      if (Number.isFinite(cand) && cand >= 0) maxTokens = cand;
    } catch {

    }
    return { total, window: win, ratio: total / win, maxTokens };
  } catch {
    return undefined;
  }
}

export function checkpointLedgerNote(info) {
  if (info.activeRel !== undefined) return `活跃台账是 \`${info.activeRel}\``;

  const projectRoot = typeof info.projectRoot === "string" ? info.projectRoot : undefined;
  if (projectRoot === undefined) {
    return (
      "本会话**定位不到工作目录**，所以无法写入台账。请把本轮进展直接讲给用户，" +
      "或问他希望记到哪个目录"
    );
  }

  const isContainer =
    info.isGitRepo !== true && (info.containerMarker !== undefined || info.nestedRepo !== undefined);
  if (isContainer) {

    return (
      `本会话工作目录是**容器工作区**（\`${projectRoot}\`），这里**不能**建台账` +
      "（会把所有子项目卷进一个错误的父仓库）。所以本轮进展要落到**子项目**里：" +
      "给 `ledger_write` 传 `root` 点名那个子项目（例如 " +
      "`ledger_write({ root: \"<子项目相对路径>\", target: \"active\", content: \"…\" })`）——" +
      "**若你还不知道是哪个子项目，先问用户**。" +
      "若这一轮其实只是一次性问题/调研（没有累积状态），改用 `ledger_note` 写一份问题记录，**不要**建台账"
    );
  }
  return "本工作区**还没有台账**，请先按你自己的设计用 `ledger_init` 建一套";
}

export function checkpointNext(choice, info, received) {
  const ledgerNote = checkpointLedgerNote(info);

  const logNote =
    info.logRel !== undefined && levelOn(info,'L1')
      ? " 然后写一条活动日志 L1 摘要（`ledger_log_write`，title 必填）—— L0/L2/L3 是机器自动采集的，只有这一档需要你写。"
      : "";

  const multiNote =
    info.activeRel === undefined
      ? ""
      : ` 写的时候带上 \`ifRevision: ${manifestRevision(info.manifest)}\`，并在新条目行首加上**你这次的会话编号**` +
        "（插件会在返回值里告诉你编号是什么，见 `sessionTag`）—— 这样多会话同时做这个项目时，" +
        "别的一眼看得出哪条是谁写的，你也不会把对方没见过的条目覆盖掉。";
  return {
    skip: "用户选了「不记录台账」。不要写台账，直接继续下一步工作。",
    silent: "用户选择了「不回复任何东西（静默关闭）」。不要再追问、不要复述，也不要调用任何工具；本轮到此结束。",
    record: `用户选了「只记录台账」。用 \`ledger_write\`（target:"active"）把本轮进展写进去（${ledgerNote}）。${multiNote}${logNote} ${NO_RESTATE_AFTER_OBLIGATION}`,

    "record+compact": [
      "用户选了「记录台账 + 执行压缩」。先用 `ledger_write` 把本轮进展写进活跃台账（" + ledgerNote + "）。",
      multiNote,
      logNote,
      " 最后用 `ledger_triage` 分流，逐项等待成功回执。**必须先写台账再结束本轮**。",
      currentSettings().incrementalCompact === true
        ? "★ **写完台账之后，请你立刻自己调一次 `ledger_compact`**" +
          "（`mode:\"light\"` 在回合内就能跑，不必等回合结束；你刚落盘，闸门必过）。" +
          "插件在你结束本轮后还会兜底补一次（安全网），但那**不该是你的替代品** —— 你是这一档动作的执行者。"
        : "★ **压缩不用你动手**：水位越过全量线时，**插件会在本轮结束后**做一次高保真全量压缩" +
          "（先抓逐字胶囊、压完连台账一起重注）。**请先补齐有效收尾回执。**" +
          "★ 不要为了压缩而在回复中途调 `ledger_compact`（轻量那条已冻结，不是常规动作）。",
      NO_RESTATE_AFTER_OBLIGATION,
    ].join(""),
    "record+handoff": `用户选了「记录台账 + 写交接单」。先用 \`ledger_write\` 写活跃台账（${ledgerNote}）。${multiNote}${logNote} 然后**必须**用 \`ledger_handoff\` 写交接单（**不要自己找地方写** —— 那个工具会落到项目的约定位置，新会话才知道去哪读）。写清：做了什么、当前状态、下一步、**关键文件的确切路径**、有没有卡点。${NO_RESTATE_AFTER_OBLIGATION}`,
    unknown: `用户的选择没有对上四个选项（收到：${received ?? ""}）。请按最稳妥的方式继续：把本轮进展写进台账。`,
  }[choice];
}

export function checkpointQuestions(questionText) {
  return [
    {
      id: "ledger-turn-end",
      question: questionText,
      header: "项目台账",
      options: withSilentOption(CHECKPOINT_OPTIONS),
    },
  ];
}

export function conformChoiceOf(label) {
  const s = typeof label === "string" ? label : "";
  if (isSilentChoice(s)) return "silent";
  if (s.includes("修复")) return "repair";
  if (s.includes("先给我看")) return "preview";
  if (s.includes("不用改")) return "skip";
  return "unknown";
}

export function firstTurnChoiceOf(label) {
  const s = typeof label === "string" ? label : "";
  if (isSilentChoice(s)) return "silent";

  if (s.includes("锁定")) return "lock";
  if (s.includes("建项目")) return "project";
  if (s.includes("问题记录")) return "note";
  if (s.includes("不用记")) return "none";
  return "unknown";
}

export function firstTurnNext(choice, info, received) {

  if (choice === "none") {
    return undefined;
  }
  if (choice === "note") {
    return (
      "用户选了「不建项目，只写问题记录」。请用 `ledger_note` 把这次做的事记成一份**问题记录**" +
      `（${info.notesRel !== undefined ? `目录：\`${info.notesRel}\`` : "工作区的记录目录"}）。` +
      "它落在工作区既有的记录通道里，**不要**建台账、**不要** `git init`。"
    );
  }
  if (choice === "project") {
    const isContainer =
      info.isGitRepo !== true && (info.containerMarker !== undefined || info.nestedRepo !== undefined);
    if (isContainer) {
      return (
        `用户选了「建项目」，但本会话工作目录是**容器工作区**（\`${info.projectRoot}\`），` +
        "这里**不能**建台账。请**先问用户是哪个子项目**，然后在那个子目录里初始化：" +
        "要么让用户把会话工作目录切过去，要么给 `ledger_init` 传 `root` 点名它。" +
        "**不要**在当前目录 `git init`。" +
        "\n★ 也可以顺手用 `ledger_lock` 把本场对话锁到那个子项目上 —— 之后所有工具都落在那里，" +
        "不必每次再传 `root`。"
      );
    }
    return (
      "用户选了「建项目（初始化台账）」。请先在 `ledger_init` 里判断这个目录**是什么类型的项目**，" +
      "然后**自己设计**一套台账结构（活跃台账 / 独立决策记录 / 归档目录 / 行数上限），" +
      "用 `ledger_init` 登记，默认合并 `.gitignore` 并为新项目启用活动日志。" +
      "仅在用户要求初始化 Git 时传 `gitInit:true`。做完向用户简报文件名与结构。"
    );
  }

  if (choice === "lock") {
    return (
      "用户选了「锁定到某个子项目」。**先问清是哪个子文件夹**（不要自己猜 —— " +
      `当前目录 \`${info.projectRoot}\` 是容器工作区，底下可能有几十个项目，猜错就是把台账写进别人的项目）。` +
      "拿到目录后调 `ledger_lock`（传 `root`）把本场对话锁过去。\n" +
      "★ 锁**会记住**（存在 DSH 自己的 `plugin-data` 里，**不在用户的工作区里**，" +
      "所以他的项目目录不会多出任何东西）—— 重启、关掉再开都还在，**每场对话各记各的**。\n" +
      "★ 锁好之后：那个目录若还没有台账，问用户要不要 `ledger_init` 建一套；" +
      "此后本会话的所有工具调用都会落在那个目录上，**不需要再传 `root`**。"
    );
  }
  return `用户的选择没有对上三个选项（收到：${received ?? ""}）。请按最稳妥的方式继续：**先问用户**这个目录要不要建项目台账。`;
}

export function offerConformChoice(ctx, state, agent, info) {
  const sid = agent?.session?.header?.id;
  if (typeof sid !== "string" || sid === "") return false;
  const key = String(sid);
  if (state.conformAsked.has(key)) return false;

  const conf = conformanceOf(info);

  if (conf.verdict !== CONFORMANCE.UPGRADEABLE && conf.verdict !== CONFORMANCE.NONCONFORMING) {
    return false;
  }

  const uq = ctx.get("userQuestions");
  if (uq === undefined || typeof uq.ask !== "function") return false;
  if (!isLiveRootAgent(ctx, agent)) return false;

  state.conformAsked.add(key);
  const capturedEpoch = v5CardEpochOf(state, key);
  const entry = { at: Date.now(), epoch: capturedEpoch };
  state.autoOfferPending.set(key, entry);

  const detail = conf.reasons.slice(0, 4).join("；");
  void (async () => {
    try {
      const result = await uq.ask({
        questions: [
          {
            id: "ledger-conform",
            question:
              `当前项目的台账结构可补充完善：${detail}。要现在自动补齐吗？`,
            header: "项目台账",
            options: withSilentOption(CONFORM_OPTIONS),
          },
        ],
        agent,
      });
      if (!isV5CardEpochValid(state, key, capturedEpoch)) return;
      const answers = Array.isArray(result?.answers) ? result.answers : [];
      const first = answers[0] ?? {};
      const selected = Array.isArray(first.selected) ? first.selected : [];
      const custom = typeof first.custom === "string" ? first.custom.trim() : "";
      const choice = conformChoiceOf(selected[0]);

      state.skipAutoOffer.add(key);

      if (choice === "silent") return;
      const received = `${JSON.stringify(selected)}${custom === "" ? "" : `，自定义：${custom}`}`;

      if (choice === "skip") {
        try {
          const cur = readManifest(info.projectRoot);
          if (cur !== undefined && (typeof cur.protocolDeclined !== "string" || cur.protocolDeclined === "")) {
            cur.protocolDeclined = stamp(new Date());

            writeManifestSynced(info.projectRoot, cur);
          }
        } catch {

        }

        return;
      }
      agent.steer({
        id: randomUUID(),
        content: [
          { type: "text", text: `${TURN_END_PREFIX}${conformNext(choice, info, conf, received)}` },
        ],
        source: { kind: INJECT_KIND, form: "instructions" },
        role: "user",
      });
    } catch {

    } finally {
      if (state.autoOfferPending.get(key) === entry) state.autoOfferPending.delete(key);
    }
  })();

  return true;
}

export function offerProjectChoice(ctx, state, agent, info) {
  const sid = agent?.session?.header?.id;
  if (typeof sid !== "string" || sid === "") return false;
  const key = String(sid);
  if (state.projectAsked.has(key)) return false;

  const uq = ctx.get("userQuestions");
  if (uq === undefined || typeof uq.ask !== "function") return false;
  if (!isLiveRootAgent(ctx, agent)) return false;

  if (info.activeRel !== undefined) return false;

  state.projectAsked.add(key);
  const capturedEpoch = v5CardEpochOf(state, key);
  const entry = { at: Date.now(), epoch: capturedEpoch };
  state.autoOfferPending.set(key, entry);

  void (async () => {
    try {
      const result = await uq.ask({
        questions: [
          {
            id: "ledger-first-turn",
            question:
              "这是本次会话的第一轮。这个目录要不要建成一个项目（Git + 台账）？",
            header: "项目台账",
            options: withSilentOption(FIRST_TURN_OPTIONS),
          },
        ],
        agent,
      });
      if (!isV5CardEpochValid(state, key, capturedEpoch)) return;
      const answers = Array.isArray(result?.answers) ? result.answers : [];
      const first = answers[0] ?? {};
      const selected = Array.isArray(first.selected) ? first.selected : [];
      const custom = typeof first.custom === "string" ? first.custom.trim() : "";
      const choice = firstTurnChoiceOf(selected[0]);

      state.skipAutoOffer.add(key);

      if (choice === "silent") return;
      const received = `${JSON.stringify(selected)}${custom === "" ? "" : `，自定义：${custom}`}`;

      const text = firstTurnNext(choice, info, received);

      if (choice === "note" || choice === "none") {
        markProjectDecided(info?.projectRoot);
      }
      if (text !== undefined) {
        agent.steer({
          id: randomUUID(),
          content: [{ type: "text", text: `${TURN_END_PREFIX}${text}` }],
          source: { kind: INJECT_KIND, form: "instructions" },
          role: "user",
        });
      }
    } catch {

    } finally {
      if (state.autoOfferPending.get(key) === entry) state.autoOfferPending.delete(key);
    }
  })();

  return true;
}

export function isLiveRootAgent(ctx, agent) {
  try {
    const agents = ctx.get("agents");
    if (agents === undefined || typeof agents.roots !== "function") return true;
    return agents.roots().includes(agent);
  } catch {
    return true;
  }
}

export function isSubagentSession(agentOrSession) {
  try {

    const header =
      agentOrSession?.session?.header ?? agentOrSession?.header ?? undefined;
    const parent = header?.parentSession;
    return typeof parent === "string" && parent !== "";
  } catch {
    return false;
  }
}

export function shouldHandleSession(agentOrSession) {
  return !isSubagentSession(agentOrSession);
}

export function pullTurnEndObligation(ctx, state, agent, turn, midTurn = false) {
  try {

    const budget = numOf("turnEndPull", 1);
    if (!(budget > 0)) return { pulled: false, reason: "off" };
    if (!shouldHandleSession(agent)) return { pulled: false, reason: "subagent" };
    const sid = agent?.session?.header?.id;
    if (typeof sid !== "string" || sid === "") return { pulled: false, reason: "no-session" };
    const key = String(sid);

    const root = projectRootOf(agent);
    if (typeof root !== "string") return { pulled: false, reason: "no-root" };
    let policy;
    try {
      policy = receiptPolicy(inspect(root));
    } catch {
      return { pulled: false, reason: 'ledger-unavailable' };
    }
    if (!policy.available) return { pulled: false, reason: policy.reason };

    const rec = state.turnObligation.get(key);
    const gaps = obligationGaps(rec, policy);
    if (gaps.ok) return { pulled: false, reason: "done" };

    const spent = state.turnEndPullSpent.get(key);
    const n = spent !== undefined && spent.turn === turn ? spent.n : 0;
    if (n >= budget) return { pulled: false, reason: "budget", n };

    const missing = [];
    if (gaps.missingWrite) missing.push("ledger_write（未确认本项目的有效回执，先核实原件，避免重复追加）");
    else if (gaps.wroteStale)
      missing.push(
        "ledger_write（你写过台账，但**之后又做了一批工作**，那部分还没记进去 ⇒ 请补记增量）"
      );
    if (gaps.missingLog || gaps.logStale) missing.push("ledger_log_write（台账成功后再写本轮 L1 摘要）");
    if (gaps.missingTriage) missing.push("ledger_triage（分成 keep / stash / drop 三个桶）");
    else if (gaps.triagedStale)
      missing.push("ledger_triage（分流过期或顺序不对，请在前面各项成功后再分流）");
    if (!missing.length) return { pulled:false, reason:'pending' };

    state.turnEndPullSpent.set(key, { turn, n: n + 1 });
    const wakeId = randomUUID();

    const canFinish = !midTurn && rec?.standaloneTurn === turn && Number.isSafeInteger(turn);
    if (rec) {
      delete rec.repair;
      if (canFinish) rec.repair = { wakeId, turn, root, delivered:false };
    }

    agent.steer({
      id: wakeId,
      content: [
        {
          type: "text",
          text:
            (midTurn
              ? `[项目台账·回合内压缩检查] 已到全量线。这是中途保存，不是结束任务；请先补齐以下回执，压缩后继续原工作。\n`
              : `${TURN_END_PULL_PREFIX}这一轮**即将关闭**，但有收尾义务还没做：\n`) +
            `· 缺：${missing.join("；")}\n` +
            (gaps.missingWrite || gaps.wroteStale
              ? `补记请带 \`mode:"append"\` 和 \`ifRevision\`；确无进展可记「本轮无实质更新」。\n`
              : "") +
            `这是插件补漏，不是新提问。按列出的顺序逐项等成功回执，只补缺项，不重复有效操作。\n` +
            NO_RESTATE_AFTER_OBLIGATION +
            (canFinish ? '若此前已完整解答本轮请求且没有新问题，最后单独调用 ledger_triage，带 answerDelivered:true 和实际分流内容，请求宿主在成功后结束。只有进度、尚未解答或不确定时不要传此标记，补完后必须正常回答。不要用空回复表示结束。\n' : '') +
            `★ 这是本回合第 ${n + 1}/${budget} 次唤醒；到上限后插件**不会再抽**，允许结束回合，不豁免压缩硬门。`,
        },
      ],
      source: { kind: INJECT_KIND, form: "instructions" },
      role: "user",
    });
    return { pulled: true, n: n + 1, missing };
  } catch {

    return { pulled: false, reason: "error" };
  }
}

function writeMidTurnDiag(ctx, agent, s, line) {
  try {
    try {
      ctx?.logger?.warn?.(line);
    } catch {

    }
    if (s?.diagFile !== true) return;
    const rootDir = projectRootOf(agent);
    if (typeof rootDir !== "string" || rootDir === "") return;

    const infoD = inspect(rootDir);
    if (refuseIfMemoryRootUnsafe(infoD) !== undefined) return;
    if ((infoD.manifest === undefined && infoD.activeRel === undefined) || silentBecauseDecided(infoD)) return;
    const memBase = memoryBaseOf(infoD, rootDir);
    const outFile = path.join(memBase, MIDTURN_DIAG_FILE);
    if (isUnderReal(memBase, outFile).ok !== true) return;
    try {
      if (fs.lstatSync(outFile).isSymbolicLink()) return;
    } catch {

    }
    ensureDir(path.dirname(outFile));
    fs.appendFileSync(outFile, `${new Date().toISOString()} ${line}`.slice(0, 2000) + "\n", "utf8");
  } catch {

  }
}

export async function runMidTurnCompact(ctx, state, agent, deps) {
  try {
    const sid = agent?.session?.header?.id;
    if (typeof sid !== "string" || sid === "") return { act: "none", why: "no-session" };
    if (!shouldHandleSession(agent)) return { act: "none", why: "subagent" };
    const key = String(sid);
    const s = currentSettings();
    if (s.midTurnCompact !== true) return { act: "none", why: "off" };

    if (s.autoCompact === false) return { act: "none", why: "auto-off" };
    if (s.highFidelityCompact === false) return { act: "none", why: "hf-off" };

    const pressure = deps?.pressure ?? measurePressure(ctx, agent);
    const ratio = pressure?.ratio;
    const line = s.highFidelityCompactRatio;
    const rec = state.turnObligation.get(key);

    let eligibility;
    if (Number.isFinite(ratio) && ratio >= line) {
      const root = projectRootOf(agent);
      let info;
      try { if (root) info = inspect(root); } catch { return {act:'none',why:'ledger-unavailable'}; }
      eligibility = fullCompactDecision(state,key,info,ratio,'auto:midturn',true);
      if (!eligibility.policy.available || eligibility.reason === 'receipts-consumed') {
        writeMidTurnDiag(ctx,agent,s,`[midturn] act=none why=${eligibility.reason} ${JSON.stringify(eligibility.audit)}`);
        return {act:'none',why:eligibility.reason};
      }
    }
    const gapsOk = eligibility?.gaps.ok === true;

    const held = state.turnCompact.get(key);

    if (held !== undefined && typeof ratio === "number" && ratio < line) {
      state.turnCompact.delete(key);
    }
    const gate = midTurnCompactGate({
      enabled: true,
      phase: state.turnCompact.get(key)?.phase,
      ratio,
      line,
      gapsOk,

      urgent: FULL_COMPACT_URGENT_RATIO,
    });

    try {
      const prevDbg = state.midTurnDbg?.get(key);
      const sig = `${gate.act}/${gate.why}`;
      const aboveLine = typeof ratio === "number" && typeof line === "number" && ratio >= line;
      const changed = prevDbg === undefined || prevDbg.sig !== sig;
      if (aboveLine || changed) {
        const pct = (v) => (typeof v === "number" && Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : "?");
        const held = state.turnCompact.get(key);
        const gaps = rec === undefined ? "无记录" : `wrote=${rec.wrote === true} triaged=${rec.triaged === true}`;
        const line1 =
          `[midturn] act=${gate.act} why=${gate.why} phase=${held?.phase ?? "none"} ` +
          `ratio=${pct(ratio)} line=${pct(line)} turn=${deps?.turn ?? "?"} ` +
          `gapsOk=${gapsOk} (${gaps}) heldAt=${held?.at ?? "-"} heldReason=${held?.reason ?? "-"} ` +
          (eligibility ? JSON.stringify(eligibility.audit) : '');

        writeMidTurnDiag(ctx, agent, s, line1);

        if (state.midTurnDbg === undefined) state.midTurnDbg = new Map();
        state.midTurnDbg.set(key, { sig, at: Date.now() });
      }
    } catch {

    }

    if (gate.act === "none" || gate.act === "wait") return { act: gate.act, why: gate.why };

    if (gate.act === "pull") {

      state.turnCompact.set(key, { phase: "owed", at: Date.now(), ratio });
      const r = pullTurnEndObligation(ctx, state, agent, deps?.turn ?? 0, true);

      if (r.pulled !== true) {
        if (!eligibility?.ok || !['off','budget','done'].includes(r.reason)) {
          return { act: "pull", why: "owed-unmet", unmet: r.reason };
        }
        state.turnCompact.set(key, { phase: "pressing", at: Date.now(), ratio });
        if (typeof deps?.runTurnCompact === "function") {

          return await deps.runTurnCompact();
        }
        return { act: "pull", why: "pull-failed-then-compact" };
      }
      return { act: "pull", why: gate.why };
    }

    if (gate.act === "compact") {
      if (typeof deps?.runTurnCompact !== "function") return { act: "compact", why: "no-runner" };

      state.turnCompact.set(key, { phase: "pressing", at: Date.now(), ratio });
      const out = await deps.runTurnCompact();

      if (out?.compacted === true) {
        state.turnCompact.set(key, { phase: "done", at: Date.now(), ratio });
        return { act: "compact", why: "ok", compacted: true };
      }
      if (out?.reason === "async-started") {
        return { act: "compact", why: "started", compacted: undefined };
      }

      state.turnCompact.set(key, { phase: "failed", at: Date.now(), ratio, reason: out?.reason });

      try {
        const reasonTxt = String(out?.reason ?? "unknown").slice(0, 300);
        writeMidTurnDiag(
          ctx, agent, s,
          `[midturn] attempt=result ok=false why=failed phase=failed ` +
          `ratio=${typeof ratio === "number" ? (ratio * 100).toFixed(1) + "%" : "?"} ` +
          `turn=${deps?.turn ?? "?"} reason=${reasonTxt}`
        );
      } catch {

      }
      return { act: "compact", why: "failed", compacted: false, reason: out?.reason };
    }

    return { act: "none", why: "unreachable" };
  } catch {

    return { act: "none", why: "error" };
  }
}

export function describePressureForUser(pressure) {
  if (pressure === undefined) return undefined;
  if (pressure.ratio < PRESSURE_STOP_RATIO) return undefined;
  const pct = Math.round(pressure.ratio * 100);
  return (
    `⚠ 上下文水位已到 **${pct}%**（内核通常按 80% 估算压缩线，输出预留较大时可能更早压缩）。` +
    "建议选「记录台账 + 执行压缩」先落袋，或先停手做一次交接。"
  );
}

export function offerTurnEndChoice(ctx, state, agent) {
  const sid = agent?.session?.header?.id;
  if (typeof sid !== "string" || sid === "") return;
  const key = String(sid);

  if (state.skipAutoOffer.has(key)) {
    state.skipAutoOffer.delete(key);
    return;
  }

  const held = state.autoOfferPending.get(key);
  if (held !== undefined && Date.now() - held.at < AUTO_OFFER_STALE_MS) return;

  const uq = ctx.get("userQuestions");
  if (uq === undefined || typeof uq.ask !== "function") return;
  if (!isLiveRootAgent(ctx, agent)) return;

  const capturedEpoch = v5CardEpochOf(state, key);
  const entry = { at: Date.now(), epoch: capturedEpoch };
  state.autoOfferPending.set(key, entry);

  const touched = takeTouched(state, key);
  const touchedNote = describeTouched(touched);

  const pressureNote = describePressureForUser(measurePressure(ctx, agent));
  const baseQuestion = "本轮已结束，接下来怎么处理？";
  const notes = [pressureNote, touchedNote].filter((n) => n !== undefined);

  void (async () => {
    try {
      const result = await uq.ask({
        questions: checkpointQuestions(
          notes.length === 0 ? baseQuestion : `${notes.join("\n\n")}\n\n${baseQuestion}`
        ),
        agent,
      });
      if (!isV5CardEpochValid(state, key, capturedEpoch)) return;
      const answers = Array.isArray(result?.answers) ? result.answers : [];
      const first = answers[0] ?? {};
      const selected = Array.isArray(first.selected) ? first.selected : [];
      const custom = typeof first.custom === "string" ? first.custom.trim() : "";
      const choice = choiceOfLabel(selected[0]);

      if (choice === "skip" || choice === "silent") return;

      const root = projectRootOf(agent);

      const info = root === undefined ? { activeRel: undefined } : inspect(root);
      if (choice === "record+compact") {
        state.compactAfterTurn.set(key, { at: Date.now(), callId: null });
      }
      const received = `${JSON.stringify(selected)}${
        custom === "" ? "" : `，自定义：${custom}`
      }`;

      state.skipAutoOffer.add(key);
      agent.steer({
        id: randomUUID(),
        content: [{ type: "text", text: `${TURN_END_PREFIX}${checkpointNext(choice, info, received)}` }],
        source: { kind: INJECT_KIND, form: "instructions" },
        role: "user",
      });
    } catch {

    } finally {
      if (state.autoOfferPending.get(key) === entry) state.autoOfferPending.delete(key);
    }
  })();
}

export function defineCompactTool(ctx, state, capsule) {
  return {
    name: "ledger_compact",

    description:
      "Compact this conversation's history so you can keep working with a long context. " +
      "TWO modes exist:\n" +
      "• mode=\"full\" (default when omitted): a HIGH-FIDELITY whole-conversation compaction " +
      "that must wait for the agent to be idle (end of turn). It first captures a VERBATIM " +
      "capsule (the user's own words, error strings, the artifact index of changed files, and " +
      "the paths to re-read) and re-injects it afterwards.\n" +
      "• mode=\"light\": compresses only the OLDEST segment, keeping the recent head intact. " +
      "It runs IN-TURN via `compactRegion` (no need to wait for the turn to end).\n" +
      "★ WHICH mode is routine depends on the plugin's current configuration — the injected " +
      "project-ledger instructions tell you which one applies and when to act. **Follow those " +
      "instructions** rather than assuming either mode.\n" +
      "Do NOT call it on every step: folding one tiny slice repeatedly keeps re-writing the " +
      "prompt prefix and cools the prompt cache. Fold when a stretch is genuinely spent.\n" +
      "Either way this plugin keeps a VERBATIM record: anything compacted can be read back " +
      "verbatim later with `ledger_recall`, so nothing is permanently lost.",
    parameters: {
      type: "object",
      properties: {
        root: ROOT_PARAM,
        mode: {
          type: "string",
          enum: ["light", "full"],
          description:
            "\"full\" = high-fidelity whole-conversation compaction, run when the agent is idle " +
            "(end of turn). \"light\" = compress only the oldest segment, in-turn. " +
            "Which one is routine depends on the current configuration (see the injected " +
            "project-ledger instructions).",
        },
      },
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const agent = exec?.agent;
      const sid = agent?.session?.header?.id;
      if (typeof sid !== "string" || sid === "") {
        return { ok: false, reason: "拿不到本会话的 id，无法排队压缩。" };
      }
      const root = rootFromExec(exec, args);
      const info = inspect(root);
      const key = String(sid);

      const wantLight = args?.mode === "light";

      const compaction = compactionServiceFor(ctx, agent);
      if (compaction === undefined) {
        return { ok: false, reason: "本机没有 compaction 服务，无法压缩（台账本身不受影响）。" };
      }

      const pressure = measurePressure(ctx, agent);

      let capsuleChars = 0;
      try {
        const snap = renderCapsule(info, capsule?.get(key));
        if (snap !== undefined) {
          state.capsuleSnapshot.set(key, snap);
          capsuleChars = snap.length;
        }
      } catch {

      }

      if (wantLight) {
        if (compaction === undefined || typeof compaction.compactRegion !== "function") {
          return {
            ok: false,
            reason:
              "本机没有可用的 `compaction` 服务（或它不支持 `compactRegion`），无法做轻量压缩。" +
              "可改用 `mode:\"full\"`（走另一个方法）。",
          };
        }

        state.deltaForce.set(key, { at: Date.now(), source: "tool" });
        let steered = false;
        if (typeof agent.steer === "function") {
          try {
            agent.steer({
              id: randomUUID(),

              content: [
                {
                  type: "text",
                  text: "[ledger] light compaction requested in-turn — continue working.",
                },
              ],

              source: { kind: INJECT_KIND, form: "instructions" },
              role: "user",
            });
            steered = true;
          } catch {

          }
        }
        return {
          ok: true,
          mode: "light",
          queued: false,
          steered,
          note:
            "已请求一次**轻量（分段）压缩**：只压最旧一段、保留最近一大块，" +
            "在**回合内**执行 —— **你不必等回合结束，继续手上的工作**。" +
            (steered ? "" : "（唤醒未成功，旗子已立：下一次 pre-step 会自动消费。）") +

            " ★★ **前提：压之前要先落盘** —— 若你这一步的进展还没写进台账，" +
            "压缩会被闸门拦下（它会当场告诉你，**不是失败**）：" +
            "先 `ledger_write` + `ledger_log_write`，**再调一次**本工具即可。" +
            "★ 为什么：压掉的旧历史会变成摘要，**没落盘的那段进展就是唯一副本**。" +
            " ★ 被压掉的内容仍可逐字读回（`ledger_recall`）。",
          ...(pressure === undefined ? {} : { contextRatio: Math.round(pressure.ratio * 1000) / 1000 }),
        };
      }

      state.hfCompactAfterTurn.set(key, { at: Date.now(), source: "manual" });

      return {
        ok: true,
        queued: true,
        note:
          "已排队：本回合结束（agent 空闲）后插件会检查**高保真**压缩资格。先按顺序完成台账、已启用的 L1 和分流；排队不等于压缩成功。" +
          "它会先抓逐字胶囊（用户原话 / 报错原文 / 器物索引 / 可重读路径），" +
          "压缩后把这些连同台账一起重新注入。**你不需要等，继续手上的工作。**",

        capsuleChars,
        ...(pressure === undefined
          ? {}
          : { contextRatio: Math.round(pressure.ratio * 1000) / 1000 }),
        ...(info.logRel === undefined ? {} : { logDir: info.logRel }),
      };
    },
  };
}

export function defineCheckpointTool(ctx, state) {
  return {
    name: CHECKPOINT_TOOL,
    description:
      "Ask the user, in one card beside the chat input, what to do with this turn's work: " +
      "skip recording, record the ledger only, record + compact, or dismiss silently. " +
      "Use ledger_handoff separately for an external handoff. Ask at a natural stopping point rather than " +
      "mid-task. Returns the user's choice; then do what it says.",
    parameters: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "Optional custom wording for the card's question.",
        },
        summary: {
          type: "string",
          description:
            "Optional one-line summary of what this turn accomplished, shown in the card so the " +
            "user knows what they are deciding about.",
        },
        nonBlocking: {
          type: "boolean",
          description:
            "Set true to leave the card answerable and keep working instead of waiting. Default " +
            "false: the turn waits for the answer, which is the durable path.",
        },
        timeoutSeconds: {
          type: "number",
          description: "With nonBlocking, how long to wait before returning a pending result.",
        },
      },
      additionalProperties: false,
    },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const root = rootFromExec(exec);
      const agent = exec?.agent;
      if (agent === undefined) {
        throw fail(`${CHECKPOINT_TOOL}: 这个执行没有活着的 agent，无法把卡片送给用户。`);
      }

      const uq = ctx.get("userQuestions");
      if (uq === undefined || typeof uq.ask !== "function") {

        return {
          ok: false,
          reason:
            "本机没有可用的 userQuestions 服务（没有会渲染选项卡片的客户端）。" +
            "请改用你的 ask_user_question 工具问同样的问题，或直接按最稳妥的方式继续" +
            "（先写台账，不压缩）。",
          options: CHECKPOINT_OPTIONS.map((o) => o.label),
        };
      }

      const summary = typeof args?.summary === "string" ? args.summary.trim() : "";
      const questionText =
        typeof args?.question === "string" && args.question.trim() !== ""
          ? args.question.trim()
          : "本轮已告一段落，接下来怎么处理？";
      const questions = [
        {
          id: "ledger-turn-end",
          question: summary === "" ? questionText : `${questionText}\n\n（本轮：${summary}）`,
          header: "项目台账",
          options: withSilentOption(CHECKPOINT_OPTIONS),
        },
      ];

      const callId = typeof exec?.callId === "string" && exec.callId !== "" ? exec.callId : undefined;
      const nonBlocking = args?.nonBlocking === true;
      const timeoutMs =
        Number.isFinite(args?.timeoutSeconds) && args.timeoutSeconds > 0
          ? Math.min(Math.floor(args.timeoutSeconds * 1000), 2147483000)
          : 120000;

      const questionSid = String(agent?.session?.header?.id ?? "");
      const questionEpoch = v5CardEpochOf(state, questionSid);
      let result;
      try {
        if (nonBlocking) {
          if (callId === undefined) {
            throw fail(`${CHECKPOINT_TOOL}: 非阻塞提问需要一个 callId，这次执行没有。`);
          }
          result = await uq.askTimed({ questions, agent }, callId, timeoutMs);
        } else {
          result = await uq.ask({
            questions,
            agent,
            ...(callId === undefined ? {} : { wait: { callId } }),
          });
        }
      } catch (e) {

        return {
          ok: false,
          reason: `没能把选择卡片送给用户：${String((e && e.message) || e)}`,
          options: CHECKPOINT_OPTIONS.map((o) => o.label),
        };
      }

      if (questionSid && !isV5CardEpochValid(state, questionSid, questionEpoch)) {
        return { ok: false, reason: "会话已进入新回合，忽略旧卡片答复。", options: CHECKPOINT_OPTIONS.map((o) => o.label) };
      }
      if (result !== null && typeof result === "object" && result.pending === true) {

        const pendingSid = String(agent?.session?.header?.id ?? "");
        if (pendingSid !== "") {
          state.autoOfferPending.set(pendingSid, { at: Date.now() });
        }
        return {
          ok: true,
          pending: true,
          callId: result.callId ?? callId ?? null,
          options: CHECKPOINT_OPTIONS.map((o) => o.label),
          note:
            "卡片已经留在输入框旁边，用户随时可以点。**这不是许可**：继续做不依赖这个选择的独立工作，" +
            "不要因为没等到答复就停下来，也不要把没答复当成用户已经同意。",
        };
      }

      const answers = Array.isArray(result?.answers) ? result.answers : [];
      const first = answers[0] ?? {};
      const selected = Array.isArray(first.selected) ? first.selected : [];
      const custom = typeof first.custom === "string" ? first.custom.trim() : "";
      const choice = choiceOfLabel(selected[0]);

      const sid = String(agent?.session?.header?.id ?? "");
      if (choice === "record+compact" && sid !== "") {
        state.compactAfterTurn.set(sid, { at: Date.now(), callId: callId ?? null });
      }

      if (sid !== "" && choice !== "unknown") state.skipAutoOffer.add(sid);

      const info = inspect(root);
      const next = checkpointNext(
        choice,
        info,
        `${JSON.stringify(selected)}${custom === "" ? "" : `，自定义：${custom}`}`
      );

      return {
        ok: true,
        choice,
        selected,
        custom: custom === "" ? null : custom,
        next,
      };
    },
  };
}

export function defineStatusTool(ctx, state) {
  return {
    name: "ledger_status",
    description:
      "Report this project's ledger state: whether a ledger exists, which files it uses " +
      "(and whether that came from the manifest or a guess), whether a Git repository and " +
      ".gitignore exist, the active ledger's line count and whether it is over threshold. " +
      "Read-only, free, and never writes anything. Call this before assuming anything about " +
      "the ledger, and call it first if you are unsure whether this project has one.",
    parameters: { type: "object", properties: { root: ROOT_PARAM }, additionalProperties: false },
    output: { schema: OK_SCHEMA, render: renderResult },
    async execute(args, exec) {
      const root = rootFromExec(exec, args);
      const info = inspect(root);
      const layoutVersion = satisfiedProtocolVersion(info.manifest);
      return {
        ok: true,
        projectRoot: root,
        initialized: info.activeRel !== undefined,
        revision: manifestRevision(info.manifest),
        freshProject: isFreshProject(info),
        isGitRepo: info.isGitRepo,
        containerWorkspace:
          info.containerMarker !== undefined || info.nestedRepo !== undefined
            ? {
                marker: info.containerMarker ?? null,
                nestedRepo: info.nestedRepo ?? null,
              }
            : null,
        hasGitignore: info.hasGitignore,
        manifestPath: info.manifestPath,
        hasManifest: info.manifest !== undefined,

        memoryRoot: info.memoryRoot ?? null,
        memoryBase: memoryBaseOf(info, root),
        isV3: (() => {
          const mb = memoryBaseOf(info, root);
          try {
            return path.resolve(mb) !== path.resolve(root);
          } catch {
            return mb !== root;
          }
        })(),

        protocolVersion: (() => {
          const v = info.manifest?.protocolVersion;
          return Number.isFinite(v) ? v : 1;
        })(),
        effectiveVersion: layoutVersion,

        layoutVersion,
        layoutCurrent: PROTOCOL_VERSION,
        protocolCurrent: V5_PROTOCOL_VERSION,
        protocolOutdated: (() => {
          try {
            const g = protocolGapOf(info.manifest);
            return {
              outdated: g.outdated === true,
              missingOptional: Array.isArray(g.missing) ? g.missing.filter((x) => x.optional === true).length : 0,
              missingRequired: Array.isArray(g.missing) ? g.missing.filter((x) => x.optional !== true).length : 0,
            };
          } catch {
            return null;
          }
        })(),

        memoryRootUnsafe: info.memoryRootUnsafe ?? null,
        manifestBroken: info.manifestBroken ?? null,
        unsafePaths: info.unsafePaths ?? null,

        autoGitAddConfigured: info.manifest?.autoGitAdd ?? null,
        autoStage: (() => {
          const r = shouldAutoStage(info);
          return { allow: r.allow === true, v3: r.v3 === true, reason: r.reason ?? null };
        })(),

        manifestMirror: (() => {
          const v = verifyManifestMirror(root, info.manifest);
          return { state: v.state, path: v.path ?? null, ...(v.detail === undefined ? {} : { detail: v.detail }) };
        })(),
        active: info.activeRel ?? null,
        decisions: info.decisionsRel ?? null,
        archiveDir: info.archiveRel ?? null,
        logDir: info.logRel ?? null,
        logLevels: info.logLevels,
        logFiles: info.logRel !== undefined ? logFileList(info).length : 0,

        logDirFoundButNotEnabled: info.logGuess ?? null,

        notesDir: info.notesRel ?? null,
        discoveredBy: {
          active: info.source,
          decisions: info.decisionsSource,
          archiveDir: info.archiveSource,
          logDir: info.logSource,
          notesDir: info.notesSource,
        },
        activeExists: info.activeExists,
        activeLines: info.activeLines,
        maxActiveLines: info.maxActiveLines,
        overThreshold: info.overThreshold,

        compactionCounts: (() => {
          const sid = exec?.agent?.session?.header?.id;
          if (typeof sid !== "string") return null;
          return compactCountsOf(state, sid) ?? { total: 0, delta: 0, full: 0 };
        })(),

        mode: modeOf(info),
        modeSource: (() => {
          const m = info.manifest?.mode;
          if (typeof m === "string" && !MODES.includes(m)) return "manifest-unknown";
          if (typeof m === "string" && MODES.includes(m) && precedenceFromManifest(info, "mode")) return "manifest";
          const s = currentSettings().mode;
          return MODES.includes(s) ? "setting" : "default";
        })(),
        modeManifestValue: info.manifest?.mode ?? null,
        modeManifestSuspect: modeManifestSuspect(info),
        modeHint: modeManifestSuspect(info)
          ? `清单里的 \`mode\` = ${JSON.stringify(info.manifest?.mode)} **不认识** ⇒ ` +
            `当前按「正常推进」跑。认得的只有：${MODES.join(" / ")}。`
          : null,
        modeLabel: modeOf(info) === MODE_SURGICAL ? "反复追究" : "正常推进",
        git: gitAvailable() ?? null,

        memoryTracked: (() => {
          const r = root === undefined ? undefined : detectTrackedMemory(root);
          if (r === undefined) return null;
          if (r.ok !== true) return { checked: false, reason: r.reason };
          return {
            checked: true,
            count: r.tracked.length,

            paths: r.tracked.slice(0, 20),
            truncated: r.tracked.length > 20,

            ...(r.tracked.length === 0 ? {} : { advice: r.advice }),
          };
        })(),

        compaction: (() => {
          const svc = compactionServiceFor(ctx, exec?.agent);
          if (svc === undefined) {
            return {
              reachable: false,
              via: null,
              hint:
                "取不到 compaction 服务 ⇒ 自动高保真压缩与 /ledger compact 都不会真正执行。" +
                "本 profile 下它挂在 preset 的 isolate 组里，只能经 agentPresets.serviceFor 取到。",
            };
          }
          const via = compactionReachVia(ctx, exec?.agent);
          return { reachable: true, via, hint: null };
        })(),
      };
    },
  };
}
