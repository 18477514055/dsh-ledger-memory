import { randomUUID } from "node:crypto";

import { stamp, memoryBaseOf } from "./base.js";
import { INJECT_KIND, TURN_END_PREFIX, isSilentChoice, withSilentOption } from "./defs.js";
import { writeManifestSynced } from "./manifest-mirror.js";
import { V5_PROTOCOL_VERSION, scanV5LegacyBacklog } from "./v5-protocol.js";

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

export function v5UpgradeChoiceOf(label) {
  if (isSilentChoice(label)) return "silent";
  const s = String(label ?? "").trim();
  if (s === V5_UPGRADE_OPTIONS[0].label || s.includes("升级到 V5")) return "upgrade";
  if (s === V5_UPGRADE_OPTIONS[2].label || s.includes("以后不再提示")) return "decline_forever";
  if (s === V5_UPGRADE_OPTIONS[1].label || s.includes("暂时忽略")) return "ignore_session";
  return "silent";
}

export function v5CardEpochOf(state, sid) {
  if (!state?.v5CardEpoch || !sid) return 0;
  return state.v5CardEpoch.get(String(sid)) ?? 0;
}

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

export function isV5CardEpochValid(state, sid, capturedEpoch) {
  if (!state || !sid) return false;
  return v5CardEpochOf(state, sid) === capturedEpoch;
}

export function shouldOfferV5Upgrade(state, sid, info) {
  if (!state || !sid || !info || info.activeRel === undefined) return false;
  const key = String(sid);
  if (state.autoOfferPending?.has(key)) return false;
  if (state.v5UpgradeAsked instanceof Set && state.v5UpgradeAsked.has(key)) return false;
  const mf = info.manifest;
  if (!mf || typeof mf !== "object") return false;
  const pv = Number.isFinite(mf.protocolVersion) ? Math.floor(mf.protocolVersion) : 1;
  if (pv >= V5_PROTOCOL_VERSION) return false;

  if (typeof mf.v5UpgradeDeclined === "string" && mf.v5UpgradeDeclined.trim() !== "") return false;

  try {
    const memBase = memoryBaseOf(info, info.projectRoot);
    if (scanV5LegacyBacklog(memBase, info).length === 0) return false;
  } catch {
    return false;
  }
  return true;
}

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

      if (state.autoOfferPending.get(key) === entry) state.v5UpgradeAsked.delete(key);
    } finally {
      if (state.autoOfferPending.get(key) === entry) state.autoOfferPending.delete(key);
    }
  })();

  return true;
}
