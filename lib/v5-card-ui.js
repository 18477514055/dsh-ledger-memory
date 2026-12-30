/**
 * V5 交互卡片治理与温和升级询问模块（独立模块 · 零额外 AI）
 *
 * 解决的核心痛点（用户对齐 Q1 / Q11 / Q14）：
 *   1. 消灭悬空旧卡回魂与 30 分钟卡死：
 *      每场会话维护单调递增的 `v5CardEpoch`（用户发新消息或开启新回合即递增并立即清空 autoOfferPending）；
 *      任何异步弹窗回调结算时，只要 epoch 已过时，直接静默丢弃，绝不再 steer 陈年指令到新话题；
 *   2. 老项目 V5 温和升级询问一次卡片（兼容 V2/V3/V4）：
 *      提供「确认升级 V5 / 暂时忽略（本会话不再提示）/ 以后不再提示 / 静默关闭」，
 *      后三项全部零 steer、不触发模型节省消耗，且严格走 withSilentOption 包裹。
 */

import { randomUUID } from "node:crypto";

import { stamp, memoryBaseOf } from "./base.js";
import { INJECT_KIND, TURN_END_PREFIX, isSilentChoice, withSilentOption } from "./defs.js";
import { writeManifestSynced } from "./manifest-mirror.js";
import { V5_PROTOCOL_VERSION, scanV5LegacyBacklog } from "./v5-protocol.js";

/** 老项目首次遇到 V5 时的温和询问选项（经 withSilentOption 包裹后含静默关闭项）。 */
export const V5_UPGRADE_OPTIONS = Object.freeze([
  {
    label: "升级到 V5（分批补齐标准抬头）",
    description: "兼容保留原有记忆目录，由当前模型按每批 15–20 张断点续传补齐 11 态标准抬头。",
  },
  {
    label: "暂时忽略（本会话不再提示）",
    description: "继续按旧协议兼容运行，本次对话不再询问，也不触发模型。",
  },
  {
    label: "以后不再提示（保持当前协议）",
    description: "在项目清单记下不再提醒，继续兼容运行，随时可手动执行 V5 升级，也不触发模型。",
  },
]);

/** 选项标签 → 内部动作。 */
export function v5UpgradeChoiceOf(label) {
  if (isSilentChoice(label)) return "silent";
  const s = String(label ?? "").trim();
  if (s === V5_UPGRADE_OPTIONS[0].label || s.includes("升级到 V5")) return "upgrade";
  if (s === V5_UPGRADE_OPTIONS[2].label || s.includes("以后不再提示")) return "decline_forever";
  if (s === V5_UPGRADE_OPTIONS[1].label || s.includes("暂时忽略")) return "ignore_session";
  return "silent";
}

/** 读取当前会话卡片代际号（用于识别并作废悬空旧卡片）。 */
export function v5CardEpochOf(state, sid) {
  if (!state?.v5CardEpoch || !sid) return 0;
  return state.v5CardEpoch.get(String(sid)) ?? 0;
}

/**
 * 用户发了新消息或进入新回合 ⇒ 递增卡片代际号，并**立即释放**旧悬空卡片占着的 autoOfferPending，
 * 彻底根治“点叉/未点卡片导致 30 分钟卡死拦截收尾”与“事后误点旧卡突然 steer 陈年指令”。
 */
export function bumpV5CardEpoch(state, sid) {
  if (!state || !sid) return 0;
  const key = String(sid);
  if (!state.v5CardEpoch) state.v5CardEpoch = new Map();
  const next = (state.v5CardEpoch.get(key) ?? 0) + 1;
  state.v5CardEpoch.set(key, next);
  if (state.autoOfferPending instanceof Map) {
    state.autoOfferPending.delete(key);
  }
  return next;
}

/** 校验卡片异步回调回来时是否仍处于同一代际（过期则直接静默丢弃）。 */
export function isV5CardEpochValid(state, sid, capturedEpoch) {
  if (!state || !sid) return false;
  return v5CardEpochOf(state, sid) === capturedEpoch;
}

/**
 * 判断一个已有台账项目是否需要“温和询问一次要不要升到 V5”。
 * 条件：有有效清单 + protocolVersion < 5 + 未设置 v5UpgradeDeclined + 本会话未问过。
 */
export function shouldOfferV5Upgrade(state, sid, info) {
  if (!state || !sid || !info || info.activeRel === undefined) return false;
  const key = String(sid);
  if (state.autoOfferPending?.has(key)) return false;
  if (state.v5UpgradeAsked instanceof Set && state.v5UpgradeAsked.has(key)) return false;
  const mf = info.manifest;
  if (!mf || typeof mf !== "object") return false;
  const pv = Number.isFinite(mf.protocolVersion) ? Math.floor(mf.protocolVersion) : 1;
  if (pv >= V5_PROTOCOL_VERSION) return false;
  // ★ 只认 V5 专属拒绝标记 `v5UpgradeDeclined`；绝不被当年拒绝 V3/V4 留下的旧 `protocolDeclined` 误挡
  if (typeof mf.v5UpgradeDeclined === "string" && mf.v5UpgradeDeclined.trim() !== "") return false;
  // ★ 只有磁盘上确实存在待补 V5 抬头的存量老卡时才温和询问一次（新项目/空项目零弹窗打扰）
  try {
    const memBase = memoryBaseOf(info, info.projectRoot);
    if (scanV5LegacyBacklog(memBase, info).length === 0) return false;
  } catch {
    return false;
  }
  return true;
}

/**
 * 在回合末温和询问一次是否升级到 V5（非阻塞；选后三项全部零 steer；带代际防悬空保护）。
 */
export function offerV5UpgradeChoice(ctx, state, agent, info, deps) {
  const sid = agent?.session?.header?.id;
  if (typeof sid !== "string" || sid === "") return false;
  if (!shouldOfferV5Upgrade(state, sid, info)) return false;

  const uq = ctx.get("userQuestions");
  if (uq === undefined || typeof uq.ask !== "function") return false;
  if (typeof deps?.isLiveRootAgent === "function" && !deps.isLiveRootAgent(ctx, agent)) return false;

  const key = String(sid);
  if (!state.v5UpgradeAsked) state.v5UpgradeAsked = new Set();
  state.v5UpgradeAsked.add(key);

  const capturedEpoch = v5CardEpochOf(state, key);
  const entry = { at: Date.now(), epoch: capturedEpoch };
  state.autoOfferPending.set(key, entry);

  const pv = Number.isFinite(info.manifest?.protocolVersion) ? Math.floor(info.manifest.protocolVersion) : 1;

  void (async () => {
    try {
      const result = await uq.ask({
        questions: [
          {
            id: "ledger-v5-upgrade",
            question:
              `当前项目使用 V${pv} 协议（现已完全兼容运行）。是否升级到 V5 协议，为历史卡片分批补齐 11 态标准抬头以启用记忆地图 2.0？`,
            header: "台账 V5 升级",
            options: withSilentOption(V5_UPGRADE_OPTIONS),
          },
        ],
        agent,
      });
      // ★ 防悬空旧卡回魂：若期间用户已发新消息/进入新回合，直接静默丢弃
      if (!isV5CardEpochValid(state, key, capturedEpoch) || state.autoOfferPending.get(key) !== entry) return;

      const answers = Array.isArray(result?.answers) ? result.answers : [];
      const first = answers[0] ?? {};
      const selected = Array.isArray(first.selected) ? first.selected : [];
      const choice = v5UpgradeChoiceOf(selected[0]);

      state.skipAutoOffer.add(key);
      if (choice === "silent" || choice === "ignore_session") return;

      if (choice === "decline_forever") {
        try {
          const cur = typeof deps?.readManifest === "function" ? deps.readManifest(info.projectRoot) : undefined;
          if (cur && !cur.v5UpgradeDeclined) {
            cur.v5UpgradeDeclined = stamp(new Date());
            writeManifestSynced(info.projectRoot, cur);
          }
        } catch {
          /* 记不下不影响正常对话 */
        }
        return;
      }

      if (choice === "upgrade") {
        agent.steer({
          id: randomUUID(),
          content: [
            {
              type: "text",
              text:
                `${TURN_END_PREFIX}用户已确认升级本项目到 V5 协议。请调用 ` +
                `\`ledger_migrate({ op: "v5", batchSize: 20 })\` 获取首批待补齐抬头的老卡片，` +
                `按 11 态标准抬头分批调用 \`ledger_migrate({ op: "v5_commit", updates: [...] })\` 完成升级（支持断点续传）。`,
            },
          ],
          source: { kind: INJECT_KIND, form: "instructions" },
          role: "user",
        });
      }
    } catch {
      // 发送失败不是用户选择；只清理本次请求，不影响后来回合。
      if (state.autoOfferPending.get(key) === entry) state.v5UpgradeAsked.delete(key);
    } finally {
      if (state.autoOfferPending.get(key) === entry) state.autoOfferPending.delete(key);
    }
  })();

  return true;
}
