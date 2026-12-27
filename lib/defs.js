import fs from "node:fs";
import { MANIFEST_REL_LEGACY } from "./daemon-bridge.js";
import { anchorOf, autoFullPct, blockHistoryFor, capsuleDirRel, capsulePathFor, compGateDecision, compactVsInject, compactionEndFailed, compactionEndSucceeded, currentSettings, diffBlocks, dshHome, encodeSessionDirName, estimateCompressibleTokens, fileSpecs, fnv1a, fuseWeight, hfSourceShort, hydrateCapsuleMemory, mechanicalWeight, mergeCapsuleMatter, normalizeSettings, numOf, officialSessionDisplay, officialSessionPath, panelUnitsOf, persistCapsuleMemory, precedenceFromManifest, precedenceValue, ranksOf, readCapsuleStore, readSessionIndex, readSessionPicked, readSessionRange, readShadowedStore, recordBlockHistory, recordShadowedIndex, renderProtocolBlock, renderShadowedIndex, renderToc, renderUnenabledCapabilities, selectLastTurnRange, setAnchor, settingDefaults, settingsOf, shadowedIndexOf, skeletonOf, specOf, splitBlocks, starValueOf, weightBlocks, weightFromAnswers, writeCapabilityManifest } from "./part1.js";
import { createCapsuleMemory, goalAgeOf, goalStampMs, goalTimeScope, goalWeightBasis, inspect, levelOn, parseGoalCards, renderCapsule, renderGoalCard, renderGoalTree } from "./part2.js";
import { blockInjectionEnabled, commitSettingsBaseline, extensionBlockOf, renderCompactInjection, renderInjectionBody, renderSettingsChangeLine, renderSettingsSnapshot, settingLabelOf, settingValueTextOf, settingsBaselineKeyOf, settingsBroadcastSeqOf, settingsChangesOf, settingsSnapshotLines, settingsValuesOf } from "./part3.js";
import { cardModeOf, isSafeCardKey, kindLocationOf, listCards, readCard, readKindRaw, renderCardIndex, renderCardToc, splitFileIntoCards, splitIntoCardParts, writeCardIndex } from "./part4.js";
import { compactionFailureAdvice, hashTextOf } from "./part5.js";
export const name = "dsh-ledger-memory";

export const inject = ["tools"];

export const SETTING_SPECS = [

  {
    key: "settingPrecedence",
    kind: "choice",
    group: "priority",
    emphasis: true,
    label: "配置来源的优先级",
    options: () => [
      {
        value: PRECEDENCE_PANEL,
        label: "以设置面板为准（默认）",
        hint: "项目清单中的同名项不再覆盖面板取值，因此无需逐项目修改。",
      },
      {
        value: PRECEDENCE_PROJECT,
        label: "以项目清单为准",
        hint:
          "仅优先使用项目清单中明确设置的值；未设置的项仍取面板值。",
      },
    ],
    hint:
      "仅影响 6 项：压缩方式、区块级注入、文件锚定、活跃台账行数上限、变更登记保留条数、活动日志各档。" +
      "其他设置仍以面板为准。压缩方式只保留兼容字段。",
  },
  {
    key: "allowCrossProjectRead",
    kind: "boolean",
    group: "ledger",
    label: "允许跨项目读取台账",
    hint: "默认关闭。开启后，台账工具可用显式 root 查询其他项目，不授予写入权限。容器内选项目和显式本地锁定照常可用，不改变宿主文件系统权限。",
  },
  {
    key: "allowCrossProjectWrite",
    kind: "boolean",
    group: "ledger",
    label: "允许跨项目写入台账",
    hint: "默认关闭。开启后，台账工具可用显式 root 写入其他项目，不授予通用查询权限。写入所需的校验仍会执行，不改变宿主文件系统权限。",
  },

  {
    key: "mode",
    kind: "choice",
    group: "how",
    scopeNote: "project-first",
    label: "压缩方式",
    options: () => [
      {
        value: MODE_SURGICAL,
        label: "分流后压缩（唯一方式）",
        hint:
          "压缩前先将该段分为三桶：留在上下文、落进项目供按需查询、丢弃。" +
          "留在上下文的部分会在压缩后逐字注回，这是「指针」得以完整的前提。",
      },
    ],
    hint:
      "两种方式已合并：分流是常规压缩的标准步骤，决定哪些内容可压缩、以何种方式压缩。" +
      "本项保留仅为兼容旧项目清单，取值不影响行为。",
  },
  {
    key: "highFidelityCompact",
    kind: "boolean",
    group: "how",
    label: "高保真压缩",
    hint:
      "与自动压缩同时开启时，插件到线后会检查是否可以发起全量压缩。" +
      "关闭不影响宿主自身的压缩，也不等于停止记录。宿主压缩时插件仍会尝试保存胶囊并恢复上下文。",
  },
  {
    key: "requireFlushBeforeCompact",
    kind: "boolean",
    group: "how",
    emphasis: true,
    label: "压缩前必须先记台账",
    hint:
      "与收尾维护硬门同时开启时，常规全量压缩前按顺序核验本轮有效落盘、L1（启用时）和分流。用户手动压缩、回合末 78% 紧急旁路和宿主压缩不受此检查限制。",
  },
  {
    key: "triageKeepMax",
    kind: "number",
    group: "how",
    unit: "条",
    label: "单次分流保留上限",
    hint:
      "压缩前挑选的「下一轮必须知道」清单，条目上限即本项取值。" +
      "超出部分按给定顺序截断，并如实报告截断条数。保留过多则压缩效果被抵消。",
    min: 3,
    max: 50,
    step: 1,
  },
  {
    key: "triageOwedMaxAgeMs",
    kind: "number",
    group: "how",
    unit: "分钟",
    label: "分流义务的有效期",
    hint:
      "仅在开启压前落盘检查且关闭收尾维护硬门时，轻量压缩才可因等待分流超时而放行。硬门默认开启，超时不放行。",
    min: 1,
    max: 240,
    step: 1,
    scale: 60000,
  },
  {
    key: "capsuleMaxChars",
    kind: "number",
    group: "how",
    unit: "字符",
    label: "逐字胶囊长度上限",
    hint: "压缩后注回的逐字素材最多带多少字符。",
    min: 2000,
    max: 60000,
    step: 1000,
  },
  {
    key: "recallMaxChars",
    kind: "number",
    group: "how",
    unit: "字符",
    label: "回读原文的常规分页大小",
    hint:
      "ledger_recall 常规页按此字符数返回。点名可见原文且窗口允许时可完整返回；" +
      "超长事件可以按事件内游标续读。",
    min: 2000,
    max: 200000,
    step: 1000,
  },

  {
    key: "incrementalCompact",
    kind: "boolean",
    group: "when",
    label: "增量（分段）压缩",
    hint:
      "默认关闭。开启后，插件在符合条件时提醒模型按需压缩最旧一段，不会自动执行增量压缩。" +
      "频繁压缩可能增加缓存重算。关闭后仍可手动执行 /ledger light 或由模型调用 mode=light。",
  },
  {
    key: "autoCompact",
    kind: "boolean",
    group: "when",
    label: "允许插件自动压缩",
    hint: "关掉后插件不再自行压缩。",
  },
  {
    key: "hardMaintenanceGate",
    kind: "boolean",
    group: "when",
    label: "收尾维护硬门",
    hint:
      "硬门默认开启。配合压前落盘检查，常规全量压缩要求本轮有效落盘 → L1（启用时）→ 分流，缺项或乱序不放行。" +
      "无台账时不主动发起常规全量压缩，也不催写。回合末 78% 紧急旁路、用户手动压缩和宿主压缩保留。" +
      "关闭硬门后恢复原有重试和超时规则。",
  },
  {
    key: "deltaTriggerPoints",
    kind: "number",
    group: "when",
    unit: "点",
    label: "轻推：上涨多少点提醒一次",
    hint:
      "仅在开启「增量（分段）压缩」时生效；该开关关闭时轻推不会触发。" +
      "达到最低水位、已有落盘且体量合适时可首次提醒。同一周期再次提醒，水位还需比上次提醒至少上涨这些百分点。",
    min: 5,
    max: 50,
    step: 1,
  },
  {
    key: "deltaRemovePoints",
    kind: "number",
    group: "when",
    unit: "点",
    label: "轻量压缩的单次目标上限",
    hint:
      "轻量压缩按本周期增量的一半估算目标，以此项为上限。实际回落取决于分段和摘要长度，不限制全量压缩。",
    min: 5,
    max: 80,
    step: 1,
  },
  {
    key: "minCompressPoints",
    kind: "number",
    group: "when",
    unit: "点",
    label: "轻量压缩的最小体量门槛",
    hint:
      "用于轻推和模型请求的轻量压缩。可估算的待压缩内容不足这些百分点时暂缓，不限制全量压缩。" +
      "手动 /ledger light 不受本项约束。",
    min: 0,
    max: 10,
    step: 0.5,
  },
  {
    key: "triageKeepTotalMax",
    kind: "number",
    group: "when",
    unit: "条",
    label: "分流累积上限",
    hint:
      "限制多次分流累计保留的条数，单次另见「单次分流保留上限」。" +
      "超过上限时先移除最旧的条目并报数，压缩后逐字注回保留的条目。" +
      "调大即保留更多判断但重注占用更多上下文；调小即更省但更早的判断会丢失。",
    min: 5,
    max: 200,
    step: 1,
  },
  {
    key: "highFidelityCompactRatio",
    kind: "number",
    group: "when",
    label: "全量压缩触发水位",
    hint: "自动压缩开启时，到线后在回合末检查；若启用长回合中途压缩，也会在回合内尝试。调低会更早触发，不保证更省。" +

      "内核线按窗口的 80% 与窗口扣除输出预留和 65536 后的较小值估算。输出预留未知时按 80% 估算。" +
      "内核可能先压，插件仍会尝试保存逐字胶囊与重注台账。",

    min: 0.15,
    max: 0.79,
    step: 0.01,
  },
  {
    key: "nudgeMinRatio",
    kind: "number",
    group: "when",
    label: "轻推的最低水位",
    hint:
      "低于本比例时不发增量压缩建议，其他水位提醒不受影响。" +
      "本项为「可以建议」的下限，而非「应当压缩」的阈值。",
    min: 0.1,
    max: 0.9,
    step: 0.01,
  },

  {
    key: "blockInjection",
    kind: "boolean",
    group: "inject",
    scopeNote: "project-first",
    emphasis: true,
    label: "区块级注入（必注正文 + 目录）",
    hint: "按区块权重和变更选择正文，其余列入目录。压缩后所有区块按必注处理，窗口不足时提供缺页入口。",
  },
  {
    key: "fileAnchor",
    kind: "boolean",
    group: "inject",
    scopeNote: "project-first",
    emphasis: true,
    label: "文件锚定（记忆面材料地图与阅读顺序）",
    hint: "在台账注入中附上材料目录与阅读顺序。此项不控制侧栏的「大记忆地图」。",
  },

  {
    key: "epilogueHook",
    kind: "boolean",
    group: "inject",
    label: "尾置自检钩子（只在命中的那一回合出现）",
    hint:
      "命中四类信号时（用户纠正 / 谈阈值口径 / 问历史决策 / 刚压缩完）在注入末尾追加一小段，" +
      "提醒「先核对台账原文再下结论，查不到就说没查到」。一回合最多一次；本回合一查过记忆面即静默。" +
      "关掉 = 完全无痕的旧行为。",
  },
  {
    key: "weightMustInject",
    kind: "number",
    group: "inject",
    unit: "分",
    label: "必注分阈值",
    hint:
      "区块达到此分数时选入正文，其余通常列入目录。变更、漏判和压后恢复可额外选入正文。分数范围 0 到 100。" +
      "调低即注入更多正文，更安全但占用更多上下文；调高即更省但可能遗漏。",
    min: 0,
    max: 100,
    step: 1,
  },
  {
    key: "weightPrincipleScore",
    kind: "number",
    group: "inject",
    unit: "分",
    label: "原则与底线的保底分",
    hint:
      "标题为原则、底线、铁律、硬规矩、总纲的区块，分数不低于本值。" +
      "此类内容结构性上不会过期，因此始终应当可见。",
    min: 50,
    max: 100,
    step: 1,
  },
  {
    key: "weightDoneCap",
    kind: "number",
    group: "inject",
    unit: "分",
    label: "已完成条目的封顶分",
    hint:
      "标题声明已完成、已处理、已过期的区块，分数不超过本值，此处为封顶而非扣分。" +
      "这只影响注入优先级，不会删除或移动原文。",
    min: 0,
    max: 80,
    step: 1,
  },
  {
    key: "shadowedIndexMax",
    kind: "number",
    group: "inject",
    unit: "段",
    label: "被压缩段索引的条目上限",
    hint:
      "压缩后推送给模型的「原文取用位置」清单最多列出多少段。该清单体积小且每步存在，不宜设得过大。",
    min: 1,
    max: 200,
    step: 1,
  },
  {
    key: "maxReadChars",
    kind: "number",
    group: "inject",
    unit: "字符",
    label: "自动注入的常规分段长度",
    hint: "单段最多临时增加 20%，总窗口允许时同次送齐；空间不足时保留现场和缺页入口。",
    min: 5000,
    max: 500000,
    step: 5000,
  },

  {
    key: "maxActiveLines",
    kind: "number",
    group: "ledger",
    scopeNote: "project-first",
    unit: "行",
    label: "活跃台账行数上限",

    hint: "容量不足时优先整理已核验完成的独立事项；行数可临时增加 20%，收尾时尝试回落。无法安全合并的新进展单独保全。",
    min: 50,
    max: 2000,
    step: 10,
  },
  {
    key: "changeRegisterMax",
    kind: "number",
    group: "ledger",
    scopeNote: "project-first",
    unit: "条",
    label: "变更登记保留条数",
    hint: "台账末尾的「变更登记」表保留最近若干行，超出即截断。其行数计入上述行数上限。",
    min: 3,
    max: 100,
    step: 1,
  },
  {
    key: "maxArchiveList",
    kind: "number",
    group: "ledger",
    unit: "条",
    label: "归档列表条目上限",
    hint: "列出归档目录时最多显示多少条，避免归档积累后列表过长。",
    min: 10,
    max: 2000,
    step: 10,
  },
  {
    key: "turnEndOffer",
    kind: "boolean",
    group: "ledger",
    label: "回合末弹出收尾选项卡片",
    hint: "默认关闭。开启后可选不记录、只记台账、记录并压缩或静默关闭。与回合末补漏检查相互独立。",
  },
  {
    key: "logLevels",
    kind: "levels",
    group: "ledger",
    scopeNote: "project-first",
    label: "活动日志各档",
    hint: "按周保存，按需回查。L1 记录回合摘要；L4 同时单独保存可核实的提问卡、当时选项与答复，未选不代表否定。",
  },
  {
    key: "logDefaultLimit",
    kind: "number",
    group: "ledger",
    unit: "条",
    label: "日志查询默认条数",
    hint: "使用 ledger_log 回溯时，未指定条数则返回本数量。调大即一次查看更多。",
    min: 10,
    max: 2000,
    step: 10,
  },
  {
    key: "logBriefChars",
    kind: "number",
    group: "ledger",
    unit: "字符",
    label: "L3 工具参数摘要长度",
    hint: "记录 L3 工具流水时，参数摘要最多保留这些字符。调大可能记录更多敏感信息。",
    min: 20,
    max: 500,
    step: 10,
  },
  {
    key: "userMsgMaxChars",
    kind: "number",
    group: "ledger",
    unit: "字符",
    label: "L4 单条用户原话上限",
    hint: "普通用户消息超出时截断。提问卡单独按题记录，不截断选项来拼凑答复。",
    min: 1000,
    max: 200000,
    step: 1000,
  },

  {
    key: "capsuleUserMsgMax",
    kind: "number",
    group: "capsule",
    unit: "条",
    label: "胶囊：用户原话条数",
    hint: "压缩前抓取的逐字胶囊中，最多收录最近多少条用户原话。",
    min: 1,
    max: 200,
    step: 1,
  },
  {
    key: "capsuleUserMsgChars",
    kind: "number",
    group: "capsule",
    unit: "字符",
    label: "胶囊：单条原话截断长度",
    hint: "胶囊中每条用户原话最多保留多少字符。",
    min: 100,
    max: 10000,
    step: 100,
  },
  {
    key: "capsuleErrorMax",
    kind: "number",
    group: "capsule",
    unit: "条",
    label: "胶囊：报错条数",
    hint: "压缩前抓取的逐字胶囊中，最多收录多少条报错原文。报错字符串差一个字符即无法检索，保留原文有实际用途。",
    min: 1,
    max: 200,
    step: 1,
  },
  {
    key: "capsuleErrorChars",
    kind: "number",
    group: "capsule",
    unit: "字符",
    label: "胶囊：单条报错截断长度",
    hint: "胶囊中每条报错最多保留多少字符。",
    min: 50,
    max: 5000,
    step: 50,
  },
  {
    key: "capsuleArtifactMax",
    kind: "number",
    group: "capsule",
    unit: "个",
    label: "胶囊：器物条数",
    hint: "压缩前抓取的逐字胶囊中，最多收录多少个「本次触及的文件」。",
    min: 1,
    max: 500,
    step: 1,
  },
  {
    key: "capsuleStoreSessions",
    kind: "number",
    group: "capsule",
    unit: "场",
    label: "胶囊落盘保留的会话数",
    hint: "磁盘上的胶囊素材（capsules.json）最多保留最近多少场会话记录，超出丢弃最旧者。",
    min: 1,
    max: 500,
    step: 1,
  },
  {
    key: "blockHistoryMax",
    kind: "number",
    group: "capsule",
    unit: "块",
    label: "区块变更史条目上限",
    hint: "用于计算区块权重的变更史最多保留多少个区块，超出丢弃最旧者。",
    min: 10,
    max: 20000,
    step: 10,
  },
  {
    key: "pressureTiers",
    kind: "tiers",
    group: "when",
    label: "水位提醒档位（70% 为固定档）",
    hint:
      "用逗号分隔小数，如 0.3, 0.5。留空仍保留 70% 固定提醒；有台账时提示先落盘、记 L1（启用时）和分流。实际压缩时机另见「全量压缩触发水位」。",
  },
  {
    key: "turnEndPull",
    kind: "number",
    group: "when",
    unit: "次",
    label: "回合末义务检查的唤醒次数（0 = 不唤醒）",
    hint:
      "有台账时，回合开头提示模型先完成台账、L1（启用时）和分流，再给出正式答复。" +
      "本项在回合即将关闭的时刻（官方 agent/turn-stopping）实际检查一遍，" +
      "有遗漏时唤醒模型补缺。尚未答复须完整回答；已答复则不追加文字。" +
      "填 0 即关闭，退回纯提醒；填 1 表示只抽起一次，为推荐值；更大表示同一回合最多抽起的次数。" +
      "回合中途与回合末补漏共用次数。用尽后允许回合结束，不等于放行常规全量压缩。",
    min: 0,
    max: 5,
    step: 1,
  },
  {
    key: "midTurnCompact",
    kind: "boolean",
    group: "when",
    emphasis: true,
    label: "长回合中途自动压缩（回合内，无需等待回合结束）",
    hint: "开启自动压缩后，到达全量压缩水位时可在回合中途尝试，不必等回合结束。",
  },
  {
    key: "diagFile",
    kind: "boolean",
    group: "when",
    label: "把「回合内压缩」的判定过程写进项目里的一个日志文件（排查用）",
    hint:
      "开启后，回合内压缩判定会往记忆根目录的 .dsh-ledger-midturn.log 追加记录，" +
      "记录当前判定（压 / 等 / 抽起）、相位、水位、义务是否补齐。" +
      "它是排查工具：插件内部的诊断信息原本走系统日志，但那条通道在部分环境下读不到，" +
      "所以提供这个落盘选项。默认关闭——不开的话，你的项目里不会凭空多出任何文件。" +
      "该文件只追加、不轮转、不会被本插件删除；不需要时直接删掉这个文件并关掉本项即可。",
  },
];

export const SETTING_GROUPS = [
  { key: "priority", label: "配置优先级", hint: "面板与项目清单取值冲突时的裁决规则。" },
  { key: "how", label: "压缩规则", hint: "压缩前后的分工与关键尺寸。" },
  { key: "when", label: "压缩时机", hint: "按何种节奏触发，以及何时给出提示。" },
  { key: "inject", label: "上下文注入", hint: "台账以何种形态进入上下文。" },
  { key: "ledger", label: "台账与日志", hint: "台账自身的尺寸与记录规则。" },
  { key: "capsule", label: "胶囊细节（高级）", hint: "压缩前抓取的逐字素材：采集范围与保留期限。" },
];

export const SETTING_KEYS = new Set(SETTING_SPECS.map((s) => s.key));

export function settingSpecMax(key, fallback) {
  const hi = specOf(key)?.max;
  return Number.isFinite(hi) && hi > 0 ? hi : fallback;
}

const Config = {
  "~standard": {
    version: 1,
    vendor: "dsh-ledger-memory",
    validate(input) {
      const r = normalizeSettings(input);
      if (r.ok !== true) {
        return { issues: [{ message: r.reason }] };
      }
      return { value: r.value };
    },
  },
};
export { Config };

const __test = {
  renderShadowedIndex, readSessionRange, recordShadowedIndex, renderCapsule,

  readSessionIndex, readSessionPicked,

  anchorOf, setAnchor,

  hydrateCapsuleMemory,

  setDeltaForce: (key, source) => {
    if (latestStateForTest === undefined) return false;
    latestStateForTest.deltaForce.set(String(key), { at: Date.now(), source: String(source) });
    return true;
  },

  fingerprintOf,

  splitBlocks,
  diffBlocks,
  fnv1a,

  mechanicalWeight,
  weightFromAnswers,
  renderToc,

  fuseWeight,
  ranksOf,
  starValueOf,
  weightBlocks,

  recordBlockHistory,
  blockHistoryFor,

  blockWeightsForTest: (sid) => {
    if (latestStateForTest === undefined) return undefined;
    const rec = latestStateForTest.blockWeights?.get(String(sid));
    if (rec === undefined) return undefined;
    return {
      at: rec.at,
      root: rec.root,
      byHash: [...(rec.byHash ?? new Map()).entries()].map(([h, v]) => [h, { ...v }]),
    };
  },

  capsuleStoreStats: () => ({ ...capsuleSkipStats }),

  writeCapabilityManifest: () => writeCapabilityManifest(),

  renderUnenabledCapabilities: (info) => renderUnenabledCapabilities(info),

  fileSpecs: () => fileSpecs(),
  skeletonOf: (key) => skeletonOf(key),
  renderProtocolBlock: (info) => renderProtocolBlock(info),

  parseGoalCards: (text) => parseGoalCards(text),

  renderGoalCard: (card, now) => renderGoalCard(card, now),
  goalWeightBasis: (card, scope) => goalWeightBasis(card, scope),

  goalStampMs: (text) => goalStampMs(text),
  goalTimeScope: (cards, nowMs) => goalTimeScope(cards, nowMs),
  goalAgeOf: (card, nowMs) => goalAgeOf(card, nowMs),
  renderGoalTree: (tree) => renderGoalTree(tree),

  isSafeCardKey: (key) => isSafeCardKey(key),
  splitIntoCardParts: (raw, kind) => splitIntoCardParts(raw, kind),
  splitFileIntoCards: (root, info, kind, opts) => splitFileIntoCards(root, info, kind, opts),
  listCards: (root, dirRel) => listCards(root, dirRel),
  readCard: (root, dirRel, key) => readCard(root, dirRel, key),
  renderCardToc: (root, dirRel, limit) => renderCardToc(root, dirRel, limit),

  renderCardIndex: (root, dirRel, opts) => renderCardIndex(root, dirRel, opts),
  writeCardIndex: (root, dirRel, label, extra) => writeCardIndex(root, dirRel, label, extra),

  readKindRaw: (root, info, kind) => readKindRaw(root, info, kind),
  kindLocationOf: (info, kind) => kindLocationOf(info, kind),
  cardModeOf: (info, kind) => cardModeOf(info, kind),
  inspect: (root) => inspect(root),

  levelOn: (info, level) => levelOn(info, level),
  precedenceValue: (info, key) => precedenceValue(info, key),
  precedenceFromManifest: (info, key) => precedenceFromManifest(info, key),

  setActiveSettings: (next) => setActiveSettings(next),
  settingsOf: (cfg) => settingsOf(cfg),
  currentSettings: () => ({ ...currentSettings() }),

  settingsValuesOf: (info) => settingsValuesOf(info),
  settingsChangesOf: (info) => settingsChangesOf(info),
  commitSettingsBaseline: (info) => commitSettingsBaseline(info),

  bumpSettingsBroadcast: () => bumpSettingsBroadcast(),
  settingsBroadcastSeqOf: () => settingsBroadcastSeqOf(),
  settingsBaselineKeyOf: (info) => settingsBaselineKeyOf(info),
  settingLabelOf: (key) => settingLabelOf(key),
  settingValueTextOf: (key, raw) => settingValueTextOf(key, raw),
  renderSettingsChangeLine: (changes) => renderSettingsChangeLine(changes),

  renderSettingsSnapshot: (info) => renderSettingsSnapshot(info),
  settingsSnapshotLines: (info) => settingsSnapshotLines(info),

  renderInjectionBody: (info, pending, opts) => renderInjectionBody(info, pending, opts),
  renderCompactInjection: (info, shadowedIndex) => renderCompactInjection(info, shadowedIndex),

  blockInjectionEnabled: (info) => blockInjectionEnabled(info),

  capsuleStoreOf: (sid) => {
    try {
      const rec = readCapsuleStore().bySession[String(sid)];
      if (rec === undefined) return undefined;
      return {
        userMessages: (rec.userMessages ?? []).map((x) => ({ ...x })),
        errors: (rec.errors ?? []).map((x) => ({ ...x })),
        artifacts: { ...(rec.artifacts ?? {}) },
      };
    } catch {
      return undefined;
    }
  },

  mergeCapsuleMatter,

  createCapsuleMemoryForTest: () => createCapsuleMemory(),

  persistCapsuleMemoryForTest: persistCapsuleMemory,
     shadowedIndexOf,

  encodeSessionDirName,
  officialSessionPath,
  officialSessionDisplay,
  dshHomeForTest: dshHome,

  selectLastTurnRangeForTest: selectLastTurnRange,

  hfSourceShort,

  capsuleDirRel,

  capsulePathFor,

  capsuleStoreHardMaxForTest: () => ({
    userMax: CAPSULE_STORE_USER_HARD_MAX,
    errorMax: CAPSULE_STORE_ERROR_HARD_MAX,
  }),

  compactionEndSucceeded,

  compactionEndFailed,

  compactVsInject,

  compactionFailureAdvice,

  autoFullPct,

  shadowedStoreForTest: (sid) => {
    try {
      const list = readShadowedStore().bySession[String(sid)];
      return Array.isArray(list) ? list.map((x) => ({ ...x })) : undefined;
    } catch {
      return undefined;
    }
  },
  doneCap: () => WEIGHT_DONE_CAP,
  principleScore: () => WEIGHT_PRINCIPLE_SCORE,
  rrfK: () => RRF_K,

  mustInjectThreshold: () => numOf("weightMustInject", WEIGHT_MUST_INJECT),

  settingDefaultsForTest: () => ({ ...settingDefaults() }),

  settingSpecsForTest: () => SETTING_SPECS.map((s) => ({
    ...s,
    ...(typeof s.options === "function" ? { options: s.options() } : {}),
  })),
  settingGroupsForTest: () => SETTING_GROUPS.map((g) => ({ ...g })),
  normalizeSettingsForTest: (raw) => normalizeSettings(raw),

  panelUnitsOfForTest: (raw) => panelUnitsOf(raw),
  numOfForTest: (key, fb) => numOf(key, fb),

  estimateCompressibleForTest: (ctx, agent, pressure, since, settings) =>
    estimateCompressibleTokens(ctx, agent, pressure, since, settings ?? currentSettings()),
  minCompressPointsForTest: () => numOf("minCompressPoints", MIN_COMPRESS_POINTS),

  compGateForTest: (compressible, minPoints, window, forced) =>
    compGateDecision(compressible, minPoints, window, forced),
};
export { __test };

export let activeSettings = null;

export function setActiveSettings(next) {
  activeSettings = next;
}

export const sessionProjectLock = new Map();

export const LOCK_STORE_DIRNAME = "plugin-data";

export const LOCK_STORE_PKG = "dsh-ledger-memory";

export const LOCK_STORE_FILE = "locks.json";

export const LOCK_STORE_VERSION = 1;

export const ANCHOR_STORE_FILE = "anchors.json";

export const OWED_STORE_FILE = "owed.json";

export const OWED_STORE_MAX = 200;

export const CAPABILITY_STORE_FILE = "capabilities.json";

export const BLOCK_HISTORY_FILE = "blocks.json";

export const BLOCK_HISTORY_MAX = 2000;

export const BLOCK_HISTORY_TTL_MS = 90 * 86400e3;

export const SHADOWED_INDEX_FILE = "shadowed.json";

export const SHADOWED_STORE_SESSIONS = 500;

export const MANIFEST_REL = MANIFEST_REL_LEGACY;

export const INJECT_KIND = "project-ledger-notes";

export const MODE_STEADY = "steady";

export const MODE_SURGICAL = "surgical";

export const MODES = [MODE_STEADY, MODE_SURGICAL];

export const PRECEDENCE_PANEL = "panel";

export const PRECEDENCE_PROJECT = "project";

export const PRECEDENCES = [PRECEDENCE_PANEL, PRECEDENCE_PROJECT];

export const PRECEDENCE_KEYS = [
  "mode",
  "blockInjection",

  "fileAnchor",
  "maxActiveLines",
  "changeRegisterMax",
  "logLevels",
];

export const TRIAGE_KEEP = "keep";

export const TRIAGE_STASH = "stash";

export const TRIAGE_DROP = "drop";

export const STASH_DIR = "_stash";

export const DEFAULT_MAX_ACTIVE_LINES = 300;

export const MAX_READ_CHARS = 60000;

export const MAX_ARCHIVE_LIST = 200;

export const PRESERVE_HEADING = "## 其他会话的进展（自动保留，未合并）";

export const CHANGE_REGISTER_HEADING = "## 变更登记（插件自动维护）";

export const CHANGE_REGISTER_MAX = 12;

export const CHANGE_REGISTER_LINE_RE = /^- \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \((?:write|append|replace|archive)[^)]*\)/;

export const BLOCK_HEADING_RE = /^(#{1,6})\s+(.*)$/;

export const WEIGHT_PRINCIPLE_SCORE = 95;

export const WEIGHT_DONE_CAP = 20;

export const RRF_K = 60;

export const WEIGHT_MUST_INJECT = 50;

export const TRIAGE_ALWAYS = true;

export const CANDIDATE_RE =
  /^(ledger|ledger\.[a-z-]+|台账|任务台账|项目台账|项目状态|project[_-]?ledger|project[_-]?status|status|progress|进度)\.(md|markdown|txt)$/i;

export const DEFAULT_IGNORE_LINES = [
  "# ── dsh-ledger-memory：记忆文件默认不进版本库（含用户原话 / 本机路径 / 私有项目名）──",
  "# ★ 要公开这些内容，请**显式删掉**下面这几行 —— 默认挡是因为泄露不可撤销。",

  "LEDGER.md",
  "DECISIONS.md",
  "JOURNAL.md",
  "GOALS.md",
  "LESSONS.md",
  "PRINCIPLES.md",
  ".dsh-ledger.json",
  ".ledger-memory.json",

  "/decisions/",
  "/_work-items/",
  "/_temporary-items/",
  "/_memory-map/",
  "/.ledger-write.lock",
  "/lessons/",
  "/goals/",

  "/_ledger-archive/",
  "/_ledger-log/",
  "/_stash/",
  "/_handoff/",

  "/_backup/",
  "/extensions/",

  "decisions",
  "lessons",
  "goals",
  "extensions",
];

export const CHECKPOINT_TOOL = "ledger_checkpoint";

export const PRESSURE_TIERS = [0.3, 0.5, 0.7];

export const PRESSURE_STOP_RATIO = 0.7;

export const FORCED_PRESSURE_TIER = PRESSURE_STOP_RATIO;

export function effectivePressureTiers(userTiers) {
  const base = Array.isArray(userTiers) ? userTiers.filter((t) => Number.isFinite(t)) : [];
  return [...new Set([...base, FORCED_PRESSURE_TIER])].sort((a, b) => a - b);
}

export const DEFAULT_DELTA_TRIGGER_POINTS = 20;

export const NUDGE_MIN_RATIO = 0.45;

export const DELTA_TRIGGER_CAP_MARGIN_POINTS = 5;

export const DELTA_TRIGGER_MIN_GROWTH_POINTS = 2;

export const KERNEL_HARD_COMPACT_RATIO = 0.8;

export const DEFAULT_DELTA_REMOVE_POINTS = 30;

export const MIN_COMPRESS_POINTS = 1;

export const HIGH_FIDELITY_COMPACT_RATIO = 0.7;

export const CAPSULE_USER_MSG_MAX = 40;

export const CAPSULE_USER_MSG_CHARS = 1200;

export const CAPSULE_ERROR_MAX = 20;

export const CAPSULE_ERROR_CHARS = 300;

export const CAPSULE_ARTIFACT_MAX = 60;

export const CAPSULE_MAX_CHARS = 16000;

export const SHADOWED_INDEX_MAX = 60;

export const RECALL_MAX_CHARS = 24000;

export const MIDTURN_DIAG_FILE = ".dsh-ledger-midturn.log";

export const USER_MSG_ARCHIVE_FILE = "用户原话-完整存档.md";

export const CAPSULE_STORE_FILE = "capsules.json";

export const capsuleSkipStats = { writes: 0, skipped: 0, mergedOld: 0 };

export const CAPSULE_STORE_SESSIONS = 60;

export const CAPSULE_STORE_USER_HARD_MAX = settingSpecMax("capsuleUserMsgMax", CAPSULE_USER_MSG_MAX);

export const CAPSULE_STORE_ERROR_HARD_MAX = settingSpecMax("capsuleErrorMax", CAPSULE_ERROR_MAX);

export const CONTAINER_MARKERS = ["AGENTS.md", "CLAUDE.md", ".cursorrules", ".windsurfrules"];

export const CONTAINER_SCAN_DEPTH = 2;

export const CONTAINER_SCAN_FANOUT = 300;

export const CONTAINER_MIN_SUBDIRS = 2;

export const NOT_A_SUBPROJECT_RE = /^(node_modules|\.git|\.svn|\.hg|dist|build|out|target|vendor)$/i;

export const CONTAINER_CACHE_TTL_MS = 60_000;

export const containerCache = new Map();

export const DEFAULT_LOG_DIR = "_ledger-log";

export const DEFAULT_LOG_LEVELS = { L0: true, L1: true, L2: true, L3: false, L4: true };

export const USER_MSG_MAX_CHARS = 20000;

export const USER_MSG_SOURCE_KIND = "user";

export const DEFAULT_READ_LEVELS = ["L0", "L1", "L2", "L3"];

export const LOG_BRIEF_CHARS = 50;

export const LOG_DEFAULT_LIMIT = 200;

export const LOG_MAX_LIMIT = 2000;

export const LOG_LEVEL_FILES = {
  L0: "L0-milestones.md",
  L1: "L1-turns.md",
  L2: "L2-files.md",
  L3: "L3-tools.md",
  L4: "L4-user-messages.md",
};

export const LOG_SHARD_MAX_BYTES = 128 * 1024;

export const LOG_SHARD_MAX_COUNT = 99;

export function shardName(base, n) {
  if (!Number.isInteger(n) || n <= 1) return base;
  const m = /^(.*?)(\.md)$/.exec(base);
  if (m === null) return `${base}-${String(n).padStart(3, "0")}`;
  return `${m[1]}-${String(n).padStart(3, "0")}${m[2]}`;
}

export function logicalLogName(name) {
  const s = typeof name === "string" ? name : "";
  const m = /^(.*?)-\d{3}(\.md)$/.exec(s);
  return m === null ? s : `${m[1]}${m[2]}`;
}

export const CAPSULE_DIR_NAME = "capsules";

export const LOG_FLUSH_DEBOUNCE_MS = 1200;

export const L3_EXCLUDE = new Set([
  "read",
  "edit",
  "write",
  "ledger_status",
  "ledger_read",
  "ledger_write",
  "ledger_log",
  "ledger_log_write",
  "ledger_checkpoint",
]);

export const L2_TOUCHED_SPEC = {
  write: ["file_path"],
  edit: ["file_path"],
  decompress: ["toFile"],
  import_image: ["output"],
  create_sprite: ["filename"],
  save_sprite_as: ["new_filename"],
  export_png: ["output"],
  export_spritesheet: ["output"],
};

export const L2_READ_SPEC = { read: ["file_path"] };

export const LOG_LEVEL_NAMES = ["L0", "L1", "L2", "L3", "L4"];

export const AUDIT_KIND_WRITE = "ledger-write";

export const AUDIT_KIND_ARCHIVE = "ledger-archive";

export const AUDIT_KIND_PRINCIPLE = "ledger-principles";

export const AUDIT_KIND_GOALS = "ledger-goals";

export const AUDIT_KIND_JOURNAL = "ledger-journal";
export const AUDIT_KIND_LESSONS = "ledger-lessons";

export const AUDIT_KINDS = [
  AUDIT_KIND_WRITE,
  AUDIT_KIND_ARCHIVE,
  AUDIT_KIND_PRINCIPLE,
  AUDIT_KIND_GOALS,
  AUDIT_KIND_JOURNAL,
  AUDIT_KIND_LESSONS,
];

export const L0_KINDS = {
  "deliverables/presented": (d) =>
    `交付 ${Array.isArray(d?.files) ? d.files.length : 0} 个文件`,

  "compaction/end": (d, extra) => {
    const src = extra?.hfSource;

    const label = src === undefined ? "" : hfSourceShort(src);
    if (compactionEndFailed(d)) {
      const err = String(d?.error ?? "").replace(/\s+/g, " ").slice(0, 160);
      return `压缩失败${label === "" ? "" : `（${label}）`}：${err === "" ? "（无错误详情）" : err}`;
    }

    return label === "" ? "上下文已压缩" : `上下文已压缩（${label}）`;
  },
  "workspace/changes": () => "工作区有变更",

  "turn/end": (d) => {
    const kind = d?.reason?.kind;
    return `回合结束${typeof kind === "string" && kind !== "" ? `（${kind}）` : ""}`;
  },

  "command/done": (d, extra) => {
    const id = typeof d?.commandId === "string" ? d.commandId : "";
    const nm = id === "" ? undefined : extra?.commandNames?.get(id);
    const label = typeof nm === "string" && nm !== "" ? `/${nm}` : "（未知名）";
    const kind = typeof d?.kind === "string" ? d.kind : "完成";
    return `命令 ${label} → ${kind}`;
  },
  "session/end-seed": () => "会话建立",
};

export const DEFAULT_NOTES_DIR = "问题记录";

export const NOTE_DIR_CANDIDATES = [
  "60-对话记录与交接/对话总结",
  "60-对话记录与交接",
  "对话总结",
  "问题记录",
  "_问题记录",
  "_notes",
];

export const NOTE_KINDS = ["问题", "调研", "故障", "决定", "其他"];

export const DEFAULT_HANDOFF_DIR = "_handoff";

export const DEFAULT_PRINCIPLES_NAME = "PRINCIPLES.md";

export const PRINCIPLE_AUTH_TTL_MS = 10 * 60 * 1000;

export const PRINCIPLE_APPROVE_TIMEOUT_MS = 5 * 60 * 1000;

export const PRINCIPLE_GRANT_TOOL = "ledger_principles_access";

export const HANDOFF_DIR_CANDIDATES = ["_handoff", "handoff", "交接单", "交接", "docs/交接单"];

export const GOAL_STATUSES = ["root", "active", "paused", "done", "dropped"];

export const GOAL_STATUS_LABEL = {
  root: "根本目标",
  active: "进行中",
  paused: "搁置",
  done: "已完成",
  dropped: "已放弃",
};

export const DEFAULT_GOALS_NAME = "GOALS.md";

export const DEFAULT_LESSONS_NAME = "LESSONS.md";

export const LESSON_TYPES = ["经验", "教训"];

export const LESSON_KINDS = ["尺子错", "夹具错", "守卫错", "假设错", "记录错", "其他"];

export const LESSON_KIND_LABEL = {
  尺子错: "尺子错（度量/判据本身不对）",
  夹具错: "夹具错（测试前提或数据不对）",
  守卫错: "守卫错（闸门放错地方 / 太弱 / 是假的）",
  假设错: "假设错（没验证就当成事实）",
  记录错: "记录错（写下了但写的是错的）",
  其他: "其他",
};

export const EXPERIENCE_KINDS = ["机制", "入口", "约定", "速查", "其他"];

export const EXPERIENCE_KIND_LABEL = {
  机制: "机制（它是怎么工作的：注册点 / 调用链 / 数据流）",
  入口: "入口（要改某处 ⇒ 该动哪个文件、哪个函数）",
  约定: "约定（本项目定下的口径与规矩，不是错，是「就这么办」）",
  速查: "速查（常用路径 / 命令 / 判据写法 —— 免得每次重找）",
  其他: "其他",
};

export const DEFAULT_JOURNAL_NAME = "JOURNAL.md";

export const GOAL_RENDER_MAX = 40;

export const NOTE_BAD_CHARS_RE = /[\\/:*?"<>|\u0000-\u001f]/g;

export const CONFORMANCE = {
  OK: "ok",
  UPGRADEABLE: "upgradeable",
  NONCONFORMING: "nonconforming",
  NONE: "none",
};

export const PROTOCOL_VERSION = 3;

export const PROTOCOL_REQUIREMENTS = [
  {
    since: 2,

    keys: ["decisionsDir", "lessonsDir", "goalsDir"],
    label: "记忆卡片化（决策 / 教训 / 目标树各成一卡一文件）",
    why:
      "没有这三个键 ⇒ 那三类记忆会一直堆在单个文件里越长越长，" +
      "大文件更新时通常需要读写整份内容，拆卡后可以按编号定位。",

    mechanical: false,
  },
  {
    since: 2,

    keys: ["logDir"],
    label: "活动日志按大小分片",
    why:
      "清单尚未登记活动日志目录 `logDir`。" +
      "按大小分片可以避免单个文件持续增长，便于分段回读。",

    mechanical: true,
  },
  {
    since: 3,

    keys: ["memoryRoot"],

    optional: true,
    label: "第三代记忆目录（记忆集中到 `<项目名>-ledger-memory/`，不再散落项目根）",
    why:
      "没有 `memoryRoot` ⇒ 记忆仍住在项目根，与源码混在一起：" +
      "批量暂存可能把用户原话、长期上下文和内部决策一起带进仓库；" +
      "而集中之后，`.gitignore` 一条规则就能挡住整个目录。",

    mechanical: false,
  },
];

export function protocolGapOf(manifest) {
  const m = manifest !== null && typeof manifest === "object" ? manifest : {};
  const raw = m.protocolVersion;

  const projectVersion = Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;

  const missing = PROTOCOL_REQUIREMENTS.map((r) => {

    const lack = r.keys.filter((k) => typeof m[k] !== "string" || m[k] === "");
    return {
      since: r.since,
      keys: lack,
      label: r.label,
      why: r.why,

      mechanical: r.mechanical === true,

      optional: r.optional === true,
      complete: lack.length === 0,
    };
  })

    .filter((r) => r.complete !== true)
    .map(({ complete: _c, ...rest }) => rest);

  const effectiveVersion = satisfiedProtocolVersion(m);
  return {
    projectVersion,

    effectiveVersion,
    currentVersion: PROTOCOL_VERSION,

    outdated:
      missing.some((r) => r.optional !== true) ||
      satisfiedProtocolVersion(

        Object.fromEntries(
          Object.entries(m).filter(
            ([k]) =>
              !PROTOCOL_REQUIREMENTS.some((r) => r.optional === true && r.keys.includes(k))
          )
        )
      ) <
        (() => {

          const gens = PROTOCOL_REQUIREMENTS.filter((r) => r.optional !== true).map((r) => r.since);
          return gens.length === 0 ? 1 : Math.max(...gens);
        })(),
    missing,
  };
}

export function satisfiedProtocolVersion(manifest) {
  const m = manifest !== null && typeof manifest === "object" ? manifest : {};

  const byGen = new Map();
  for (const r of PROTOCOL_REQUIREMENTS) {
    if (!byGen.has(r.since)) byGen.set(r.since, []);
    byGen.get(r.since).push(r);
  }
  const gens = [...byGen.keys()].sort((a, b) => a - b);
  let v = 1;
  for (const gen of gens) {

    const allOk = byGen.get(gen).every((r) =>
      r.keys.every((k) => typeof m[k] === "string" && m[k] !== "")
    );
    if (!allOk) break;
    v = Math.max(v, gen);
  }
  return v;
}

export const SETTINGS_PREFIX = `/${name}-settings`;

export const LOG_ENTRY_RE = /^-\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\s+(?:\(([^)]*)\)\s*)?(.*)$/;

export const settingsBaselines = new Map();

export let settingsBroadcastSeq = 0;

export function bumpSettingsBroadcast() {
  settingsBroadcastSeq += 1;
  return settingsBroadcastSeq;
}

export const SETTINGS_SNAPSHOT_MARK = "**⚙️ 当前设置**";

export const blockInjectFallback = new Map();

export const blockSnapshots = new Map();

export const ROOT_PARAM = {
  type: "string",
  description:
    "Optional existing project directory, relative to the session cwd or absolute. Container subproject " +
    "selection and explicit local locks are supported. An explicit root in another project requires the " +
    "corresponding ledger read or write setting (both off by default; write does not grant general queries). " +
    "Use the target project's rules, revision and entry formats, and your own session tag. Cross-project operations do not count as local turn maintenance. " +
    "This does not bypass container guards or change host filesystem permissions.",
};

export const OK_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    reason: { type: "string" },
  },
  required: ["ok"],
  additionalProperties: true,
};

export const FLUSH_BLOCK_GIVEUP = 3;

export const FLUSH_GATE_BYPASS_RATIO = 0.75;

export const TRIAGE_OWED_MAX_AGE_MS = 20 * 60 * 1000;

export const FULL_COMPACT_URGENT_RATIO = 0.78;

export const DELTA_YIELD_MAX_AGE_MS = 15 * 60 * 1000;

export const MANUAL_COMPACT_SOURCES = new Set(["command"]);

export const CHECKPOINT_OPTIONS = [
  { label: "不记录台账", description: "本轮跳过记录，不影响正常答复。" },
  { label: "只记录台账", description: "把本轮进展写进活跃台账。" },
  { label: "记录台账 + 执行压缩", description: "先写台账，随后自动压缩上下文。" },
];

export const SILENT_OPTION_LABEL = "不回复任何东西（静默关闭）";
export const SILENT_OPTION = Object.freeze({
  label: SILENT_OPTION_LABEL,
  description:
    "仅关掉这张卡片：不保存设置、不发送回复，也不唤醒模型（零额外消耗）。",
});

export function isSilentChoice(label) {
  return typeof label === "string" && label.trim() === SILENT_OPTION_LABEL;
}

export function withSilentOption(options) {
  const list = Array.isArray(options) ? options.slice() : [];
  if (!list.some((o) => o !== null && typeof o === "object" && o.label === SILENT_OPTION_LABEL)) {
    list.push(SILENT_OPTION);
  }
  return list;
}

export const FIRST_TURN_OPTIONS = [
  {
    label: "建项目（初始化台账）",
    description: "在这个目录建立台账，适合长期项目。默认不初始化 Git。",
  },
  {
    label: "不建，只写问题记录",
    description: "一次性的事（排查/调研）。用 ledger_note 记一份有终点的记录。",
  },
  { label: "暂时不用记", description: "这次什么都不留，直接继续。" },
  {

    label: "锁定到某个子项目",
    description:
      "这个目录是总工作区（装着多个项目）时用：指定一个子文件夹，本场对话的工具都落在那里。" +
      "★ 锁定会**记住**（重启、关掉再开都还在），每场对话各记各的；要取消说一声即可。",
  },
];

export const CONFORM_OPTIONS = [
  {
    label: "修复台账（只补缺的）",
    description: "补齐缺失的清单字段与空目录，不覆盖或删除任何已有内容。",
  },
  {
    label: "先给我看要改什么",
    description: "仅检测并预览将要补充的项目，不改动任何文件。",
  },
  { label: "不用改", description: "保持当前结构并记住不再提醒，也不触发模型回复。" },
];

export const AUTO_OFFER_STALE_MS = 30 * 60 * 1000;

export const TURN_END_PREFIX = "[项目台账·回合末选择] ";

export const TURN_END_PULL_PREFIX = "[项目台账·回合末实检] ";

export const TRIAGE_KEEP_MAX = 12;

export const TRIAGE_KEEP_TOTAL_MAX = 40;

export const LOG_L1_FIELD_CHARS = 240;

export const LOG_L1_LINE_CHARS = 1200;

export const LEDGER_SUBCOMMANDS = [
  { sub: "status", label: "看状态（只读）", description: "有没有台账、用的哪个文件、几行、Git、日志开关。" },
  { sub: "show", label: "显示活跃台账", description: "把当前活跃台账全文打出来。" },
  { sub: "init", label: "初始化台账", description: "请模型为当前项目建立台账。仅在明确要求时初始化 Git。" },
  { sub: "update", label: "把进展写回台账", description: "让 AI 把本次会话的进展写进活跃台账。" },
  { sub: "archive", label: "归档旧条目", description: "让 AI 把最旧的已完成条目移进归档目录。" },
  {
    sub: "compact",
    label: "手动全量压缩（高保真）",
    description:
      "立刻做一次**全量**压缩：保留指向所需东西的指针（你的原话/报错原文/改过哪些文件/去哪重读），压完注回来。",
  },
  {
    sub: "light",
    label: "压缩上一个回复（手动）",
    description:
      "请求折叠最近一个已结束的回合。只处理一个回合，实际回落取决于摘要长度，下次压缩可能再次处理这段摘要。",
  },
  { sub: "log", label: "看活动日志状态", description: "查看五档开关及文件数；按需摘录，不整库注入。" },
  {
    sub: "principles",
    label: "根本原则条例（**只有你能改**）",
    description:
      "模型不能自行修改根本原则，可提交提案或申请一次性授权。" +
      "★ 用法：敲 `/ledger principles` 后**接着输入你要加/删的内容**（回车发出）；" +
      "不带内容则只**把当前原则全文打给你看**。★ 每一次改动都会记进活动日志的审计。" +
      "★ 子动作：`pending` 看待批准提议 · `approve [id或#序号]` 批准（不带则取最近一条）· " +
      "`deny [id或#序号]` 否决丢弃。",
  },
  {
    sub: "mode",
    label: "看压缩方式（现在只有一种）",
    description:
      "看本项目的压缩方式。★ **两种方式已合并**：现在统一是「分流后压缩」——" +
      "压缩前由 AI 分流（留上下文 / 落进项目 `_stash/` / 丢掉），留在上下文的那份压缩后逐字注回。" +
      "★ 这一项**只为兼容旧项目清单而保留**，选什么都没区别；不带参数则只报当前值。",
  },
  {
    sub: "lock",
    label: "把本场对话锁到某个项目目录",
    description:
      "对话建在**总工作区**（装着多个项目）时用：`/ledger lock 子项目路径` ⇒ " +
      "当前工作目录本身没有台账时，台账工具默认使用锁定的项目。" +
      "★ 锁定**会记住**（重启/关掉再开都还在），**每场对话各记各的**；" +
      "记录放在 DSH 自己的 `plugin-data` 里，**不在你的工作区里**。" +
      "`/ledger lock` 看状态 · `/ledger lock off` 解锁。",
  },
  {
    sub: "handoff",
    label: "导出交接摘要（给外部对话/他人查看，可选）",
    description:
      "同仓对话已自动共享台账记忆；仅在需要导出给外部对话或他人快速接手时，用 `ledger_handoff` 写一份独立交接摘要。",
  },
];

export const LEDGER_PICK_TIMEOUT_MS = 120_000;

export let latestStateForTest;

export function newState() {
  const st = {

    injected: new Map(),

    pending: new Map(),

    fingerprint: new Map(),

    compactAfterTurn: new Map(),

    reinject: new Map(),

    pressureNotified: new Map(),

    autoOfferPending: new Map(),

    skipAutoOffer: new Set(),

    projectAsked: new Set(),

    conformAsked: new Set(),

    ledgerTouched: new Map(),

    flushedAt: new Map(),

    flushBlocked: new Map(),

    lastCompactCycleAt: new Map(),

    hfCompactAfterTurn: new Map(),

    turnCompact: new Map(),

    compactFailures: new Map(),

    compactionOurs: new Map(),

    hfCompacted: new Map(),

    shadowedIndex: new Map(),

    capsuleSnapshot: new Map(),

    capsuleHydrated: new Set(),

    triageKeep: new Map(),

    principleProposals: new Map(),

    principleGrants: new Map(),

    blockWeights: new Map(),

    triageOwedAt: new Map(),

    triageAt: new Map(),

    triageBlocked: new Map(),

    compactCounts: new Map(),

    hfSource: new Map(),

    deltaAnchor: new Map(),

    deltaForce: new Map(),

    deltaNudged: new Map(),

    deltaYieldSince: new Map(),

    deltaYieldNotified: new Map(),

    deltaTooSmallNotified: new Map(),

    turnObligation: new Map(),

    turnObligationPending: new Map(),

    turnEndPullSpent: new Map(),

    epilogue: new Map(),

    v5CardEpoch: new Map(),

    v5UpgradeAsked: new Set(),

    continuity: new Map(),
    v5DynamicPushed: new Map(),

    v5RecentFiles: new Map(),

    v5RecentErrors: new Map(),

    v5LastTaskText: new Map(),
  };

  latestStateForTest = st;
  return st;
}

export function fingerprintOf(info) {

  const baseSettingsTag = hashTextOf(JSON.stringify(settingsValuesOf(info)));
  const auxParts = [];
  if (typeof info?.handoffLatestRel === "string" && info.handoffLatestRel !== "") {
    auxParts.push(`h:${info.handoffLatestRel}`);
  }
  if (typeof info?.principlesRel === "string" && info.principlesRel !== "") {
    auxParts.push(`p:${info.principlesRel}`);
  }
  if (typeof info?.projectRoot === "string" && info.projectRoot !== "") {
    try {
      const gread = readKindRaw(info.projectRoot, info, "goals");
      if (gread.mode !== "none" && typeof gread.raw === "string" && gread.raw.trim() !== "") {
        auxParts.push(`g:${hashTextOf(gread.raw)}`);
      }
    } catch {}
    try {
      const extBlk = extensionBlockOf(info);
      if (typeof extBlk === "string" && extBlk !== "") {
        auxParts.push(`x:${hashTextOf(extBlk)}`);
      }
    } catch {}
  }
  const settingsTag =
    auxParts.length === 0 ? `${baseSettingsTag}` : `${baseSettingsTag}-${hashTextOf(auxParts.join("|"))}`;

  const broadcastTag = `b${settingsBroadcastSeqOf()}`;
  if (!info.activeExists || info.activeAbs === undefined) return `absent|${settingsTag}|${broadcastTag}`;
  let text;
  try {
    text = fs.readFileSync(info.activeAbs, "utf8");
  } catch {

    unreadableSeq += 1;
    return `${info.activeRel}|unreadable|${unreadableSeq}|${settingsTag}|${broadcastTag}`;
  }
  const h = hashTextOf(text);
  return `${info.activeRel}|${info.activeLines}|${h.toString(16)}|${settingsTag}|${broadcastTag}`;
}

export let unreadableSeq = 0;
