import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ANCHOR_STORE_FILE, BLOCK_HEADING_RE, BLOCK_HISTORY_FILE, BLOCK_HISTORY_MAX, BLOCK_HISTORY_TTL_MS, CAPABILITY_STORE_FILE, CAPSULE_STORE_FILE, LOCK_STORE_DIRNAME, LOCK_STORE_FILE, LOCK_STORE_PKG, LOCK_STORE_VERSION, OWED_STORE_FILE, OWED_STORE_MAX, PRINCIPLE_GRANT_TOOL, protocolGapOf } from "./defs.js";
import { ensureDir, readTextSafe, stamp, writeFileAtomic } from "./base.js";
import { isFingerprintLine, isFingerprintLinkLine, isInlineBeaconIn } from "./fingerprint.js";

export function dshHome() {
  const home = process.env.DSH_HOME;
  return typeof home === "string" && home !== "" ? home : path.join(os.homedir(), ".dsh");
}

export function lockStorePath() {
  return path.join(dshHome(), LOCK_STORE_DIRNAME, LOCK_STORE_PKG, LOCK_STORE_FILE);
}

export function readLockStore() {
  const empty = { version: LOCK_STORE_VERSION, bySession: {} };
  const raw = readTextSafe(lockStorePath());
  if (raw === undefined) return empty;
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return empty;
    const by = parsed.bySession;
    if (by === null || typeof by !== "object") return empty;

    const clean = {};
    for (const [sid, rec] of Object.entries(by)) {
      if (typeof sid !== "string" || sid === "") continue;
      if (rec === null || typeof rec !== "object") continue;
      if (typeof rec.root !== "string" || rec.root === "") continue;
      clean[sid] = {
        root: rec.root,
        cwd: typeof rec.cwd === "string" ? rec.cwd : undefined,
        at: typeof rec.at === "string" ? rec.at : undefined,
      };
    }
    return { version: LOCK_STORE_VERSION, bySession: clean };
  } catch {
    return empty;
  }
}

export function writeLockStore(store) {
  const file = lockStorePath();
  try {
    ensureDir(path.dirname(file));
    const _w = writeFileAtomic(file, JSON.stringify(store, null, 2) + "\n");
    if (_w.ok !== true) return { ok: false, path: file, reason: String(_w.reason ?? "原子写失败") };
    return { ok: true, path: file };
  } catch (e) {
    return { ok: false, path: file, reason: String((e && e.message) || e) };
  }
}

export function anchorStorePath() {
  return path.join(path.dirname(lockStorePath()), ANCHOR_STORE_FILE);
}

export function capabilityKinds() {
  return [
    {
      key: "active", infoField: "activeRel", label: "活跃台账", since: "0.1.0",
      usage: "`ledger_write({target:\"active\"})` 写，`ledger_read({target:\"active\"})` 读",
    },
    {
      key: "decisions", infoField: "decisionsRel", dirField: "decisionsDir", label: "关键决策", since: "0.1.0",
      usage: "`ledger_write({target:\"decisions\"})` 追加（不参与归档）",
    },
    {
      key: "archive", infoField: "archiveRel", label: "归档目录", since: "0.1.0",
      usage: "`ledger_archive` 归档；`ledger_read({target:\"archive\"})` 查",
    },
    {
      key: "log", infoField: "logRel", label: "活动日志", since: "D7",
      usage: "按启用档位采集；`ledger_log` 按需查、`ledger_log_write` 写 L1。可摘录相关证据，不整库注入",
    },
    {
      key: "goals", infoField: "goalsRel", dirField: "goalsDir", label: "目标树", since: "D181",
      usage: "`ledger_goals`（卡片联成树；完成一个目标时补一条教训）",
    },
    {
      key: "journal", infoField: "journalRel", label: "回合流水", since: "D183",
      usage: "`ledger_write({target:\"journal\"})` 追加；`ledger_read({target:\"journal\"})` 查，按需摘录",
    },
    {
      key: "principles", infoField: "principlesRel", label: "根本原则", since: "D180",
      usage:
        "**只有用户能改**；你只能 `ledger_propose_principle` 提议，或 `" +
        PRINCIPLE_GRANT_TOOL +
        "` 请用户授权",
    },
    {
      key: "lessons", infoField: "lessonsRel", dirField: "lessonsDir", label: "经验与教训", since: "D192",
      usage: "`ledger_lessons`（教训 `cause` 必填 / 经验 `source` 必填；动手前先 `list` 一遍）",
    },
  ];
}

export function enabledKeysOf(info) {
  const on = new Set();
  for (const c of capabilityKinds()) {
    const v = info?.[c.infoField];
    const d = c.dirField === undefined ? undefined : info?.[c.dirField];
    if ((typeof v === "string" && v !== "") || (typeof d === "string" && d !== "")) on.add(c.key);
  }
  return on;
}

export function pluginVersion() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.join(here, "..", "package.json");
    const raw = readTextSafe(pkgPath);
    if (raw === undefined) return undefined;
    const pkg = JSON.parse(raw);
    const v = pkg?.version;
    return typeof v === "string" && v !== "" ? v : undefined;
  } catch {
    return undefined;
  }
}

export function capabilityStorePath() {
  return path.join(path.dirname(lockStorePath()), CAPABILITY_STORE_FILE);
}

export function writeCapabilityManifest() {
  const p = capabilityStorePath();
  const version = pluginVersion();
  const payload = {
    schema: 1,
    plugin: LOCK_STORE_PKG,
    version: version ?? null,
    at: stamp(new Date()),

    capabilities: capabilityKinds().map((c) => ({
      key: c.key,
      label: c.label,
      since: c.since,
      usage: c.usage,
    })),
  };
  let written = false;
  try {
    const prev = readTextSafe(p);

    const strip = (s) => (s === undefined ? "" : s.replace(/^\s*"at":\s*"[^"]*",?\s*$/m, ""));
    const nextText = JSON.stringify(payload, null, 2) + "\n";
    if (strip(prev) !== strip(nextText)) {
      ensureDir(path.dirname(p));
      const _w = writeFileAtomic(p, nextText);
      if (_w.ok === true) written = true;
    }
  } catch {

  }
  return { path: p, written, version, count: capabilityKinds().length };
}

export function renderUnenabledCapabilities(info) {
  const on = enabledKeysOf(info);
  const off = capabilityKinds().filter((c) => !on.has(c.key));
  if (off.length === 0) return "";
  const v = pluginVersion();
  return (
    "\n### ★ 这个插件**还有这些能力**，本项目尚未启用（功能清单）\n" +
    (v === undefined ? "" : `（当前插件版本：\`${v}\`）\n`) +
    "★ 以下是**本版本插件带、但本项目清单里没登记**的记忆能力 —— 上面没列它们**不代表没有**。\n" +
    "★ 用途：**你在按旧规格维持这个项目时，要能知道后来多了什么**（否则插件更新对你等于没发生）。\n" +
    "★ **要不要启用由用户决定** —— 想用就**问用户**，别自己往项目里加文件（本插件不擅自创建）。\n\n" +
    off.map((c) => `- **${c.label}** —— ${c.usage}`).join("\n") +
    "\n"
  );
}

export function fileSpecs() {
  return {
    active: {
      label: "活跃台账",

      skeleton:
        "# 项目台账 · 当前状态\n\n" +
        "> ★ **结构由你（AI）按项目类型设计** —— 插件只做流程，不预设模板。\n" +
        "> ★ 建议包含：项目目标 / 已完成 / 进行中 / 下一步 / 关键锚点（自己调整）。\n" +
        "> ★ 保持精简（上限见「当前设置」）。超限时先核对 `ledger_archive({plan:true})` 与待合并回执，不强行归档未完事项。\n",
      protocol: "",
    },
    decisions: {
      label: "关键决策",
      skeleton:
        "# 关键决策（长期保留 · 不参与归档）\n\n" +
        "> ★ 每条一行标题：`## D<n> · <一句话标题>`（n 递增、**不重用**）。\n" +
        "> ★ 台账里会写 `见 D<n>` —— 自检**会核对「引用必达」**（引用了却没有正文 ⇒ 当场变红）。\n" +
        "> ★ 追加用 `ledger_write({target:\"decisions\", mode:\"append\"})`。\n",
      protocol:
        "每条 `## D<n> · <标题>`（n 递增不重用）。台账用 `D<n>` 引用 ⇒ **引用必达**（引用了必须有正文）。" +
        "追加：`ledger_write({target:\"decisions\", mode:\"append\"})`。",
    },
    journal: {
      label: "回合流水",
      skeleton: "# 回合流水（只追加 · 按需摘录）\n\n> ★ 按天/按会话**只追加**；**不要改旧条目**（发生过就是历史）。\n" +
        "> ★ 查早期记录用 `ledger_read({target:\"journal\"})`。\n",
      protocol: "只追加、**不改旧条目**。写：`ledger_write({target:\"journal\"})`（默认 append）；查：`ledger_read({target:\"journal\"})`。按需摘录。",
    },
    goals: {
      label: "目标树",
      skeleton: "# 目标树\n\n" +
        "> ★ **卡片格式固定**（插件按这个解析；格式错了就**读不到**）：\n" +
        "> ```\n> ## 目标 <id> · <状态>\n> - parent: <父id 或 ->\n> - title: 一句话目标\n> - 更新于: <YYYY-MM-DD HH:mm>   ← 插件写卡时自动加，别手改\n> - 关键结果: 可选 · 可多行\n> - 教训: 可选 · 可多行\n> ```\n" +
        "> ★ `<状态>` 只能取：`root` / `active` / `paused` / `done` / `dropped`。\n" +
        "> ★ 优先用 `ledger_goals`（它保证格式对）；手写文件时**照上面的形状**。\n",
      protocol:
        "**卡片格式固定**（插件按此解析）：`## 目标 <id> · <状态>` + `- parent: <父id 或 ->` + `- title: …`" +
        " + `- 更新于: <YYYY-MM-DD HH:mm>`（★ **插件写卡时自动加，别手改** —— 它决定「已完成」的权重衰减与「多久没动」）" +
        " + 可多行 `- 关键结果: …` / `- 教训: …`。★ 状态只能取 `root`/`active`/`paused`/`done`/`dropped`。" +
        "★ 优先用 `ledger_goals`（保证格式对）；**手写文件必须照这个形状**。",
    },
    lessons: {
      label: "经验与教训",
      skeleton: "# 经验与教训\n\n" +
        "> ★ **两类条目，格式固定**（插件按这个解析）：\n" +
        "> ```\n> ## 经验 E<n> · <机制|入口|约定|速查|其他>\n> - 标题: …\n> - 出处: <文件:行号 / 探针 / 实测命令>   ← **经验必填**\n> - 正解: …\n> ```\n" +
        "> ```\n> ## 教训 L<n> · <尺子错|夹具错|守卫错|假设错|记录错|其他>\n> - 标题: …\n> - 根因: …   ← **教训必填**\n> - 正解: …\n> ```\n" +
        "> ★ 两类**各自编号**（`L<n>` / `E<n>`，不重用）。\n",
      protocol:
        "**格式固定**：`## 经验 E<n> · <kind>` 或 `## 教训 L<n> · <kind>`，随后 `- 标题:` 起若干 `- key: value`。" +
        "★ 经验 kind ∈ 机制/入口/约定/速查/其他，**`- 出处:` 必填**；" +
        "教训 kind ∈ 尺子错/夹具错/守卫错/假设错/记录错/其他，**`- 根因:` 必填**。★ 优先用 `ledger_lessons`。",
    },
  };
}

export function skeletonOf(key) {
  return fileSpecs()[key]?.skeleton ?? "";
}

export function renderProtocolUpgradeNotice(info) {

  const declined = renderProtocolDeclinedNote(info);
  if (declined !== "") return declined;

  const g = protocolGapOf(info?.manifest);
  if (g.outdated !== true) return "";

  const hasGaps = g.missing.length > 0;
  const lines = [];
  lines.push(
    `\n### 本项目记忆结构有缺项（按清单字段判定为第 ${g.effectiveVersion} 代布局，不是内容协议版本）`
  );
  lines.push("");
  lines.push("★ **这是你本次开场必须主动处理的一件事**（不要等用户问、也不要当成背景资料读过去）。");
  if (hasGaps) {
    lines.push("");
    lines.push("**清单中的结构缺项**（可选项不影响现有布局的合规性）：");
    for (const m of g.missing) {
      lines.push(`- **${m.label}**${m.optional ? "（可选）" : ""} —— ${m.why}`);
      lines.push(`  · 清单里缺：${m.keys.map((k) => `\`${k}\``).join(" / ")}`);
    }
    lines.push("");
    lines.push(
      "**你该做的**：在**本回合开头**就问用户——" +
      "「项目清单中缺少以下结构（" +
        g.missing.map((m) => m.label).join(" / ") +
        "），要不要先预览修复或迁移方案？预览不会改文件。」"
    );
    lines.push("★ **不要自己先动手** —— 建目录/改清单会改动用户项目结构，必须**先得到他同意**。");
    lines.push(
      "★ 用 `ledger_conform` 预览可补项，涉及旧文件拆分或目录搬迁时先用 `ledger_migrate` 预览，确认后再执行。" +
        "不要直接登记空目录或手改 `protocolVersion`；V3 是目录布局，存量卡升级 V5 需另行确认。"
    );
  } else {
    lines.push("");
    lines.push("★ 未列出具体缺项。请先用 `ledger_status`、`ledger_conform` 核实，不要自行改写协议版本。");
  }

  return lines.join("\n") + "\n";
}

export function renderProtocolDeclinedNote(info) {
  const m = info?.manifest;
  if (m === null || typeof m !== "object") return "";
  const declinedAt = m.protocolDeclined;
  if (typeof declinedAt !== "string" || declinedAt === "") return "";
  const g = protocolGapOf(m);

  if (g.outdated !== true) return "";
  return (
    "\n### 记忆结构：仍是旧版（**用户已知情并选择保持现状**）\n\n" +
    "★ 用户在 " +
    declinedAt +
    " 已经回答过这个问题：**暂时不升级**。\n" +
    "★ 所以：**不要再主动问他这件事**，也不要自己动手改结构（补键 / 建目录 / 迁移卡片）。\n" +
    `★ 按清单字段判定为第 ${g.effectiveVersion} 代布局，不是内容协议版本。` +
    (g.missing.length > 0
      ? "缺：" + g.missing.map((x) => x.label).join(" / ") + "。"
      : "未列出具体缺项。") +
    "\n★ 什么情况下可以再提：用户自己问起、或他明确说要升级。**别的时候一个字都不用说。**\n"
  );
}

export function renderProtocolBlock(info) {
  const specs = fileSpecs();
  const on = enabledKeysOf(info);

  const items = ["decisions", "journal", "goals", "lessons"].filter(
    (k) => on.has(k) && specs[k] !== undefined && String(specs[k].protocol ?? "").trim() !== ""
  );
  if (items.length === 0) return "";
  return (
    "\n### ★ 文件格式协议（**写这些文件前先看这一节**）\n" +
    "★ 这些文件的格式**是插件解析用的** —— **写错格式 = 插件读不到**（内容还在，但等于白写）。\n" +
    "★ 优先用对应工具（它保证格式对）；**手写 / 迁移 / 拆分老文件时，必须照下面的形状**。\n\n" +
    items.map((k) => `- **${specs[k].label}**：${specs[k].protocol}`).join("\n") +
    "\n"
  );
}

export function readAnchorStore() {
  const empty = { version: 1, bySession: {} };
  const raw = readTextSafe(anchorStorePath());
  if (raw === undefined) return empty;
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return empty;
    const by = parsed.bySession;
    if (by === null || typeof by !== "object") return empty;
    const clean = {};
    for (const [sid, v] of Object.entries(by)) {
      if (typeof sid !== "string" || sid === "") continue;
      if (!Number.isFinite(v) || v < 0 || v > 1) continue;
      clean[sid] = v;
    }
    return { version: 1, bySession: clean };
  } catch {
    return empty;
  }
}

export function writeAnchorStore(store) {
  const file = anchorStorePath();
  try {
    ensureDir(path.dirname(file));
    const _w = writeFileAtomic(file, JSON.stringify(store, null, 2) + "\n");
    if (_w.ok !== true) return { ok: false, path: file, reason: String(_w.reason ?? "原子写失败") };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e) };
  }
}

export function owedStorePath() {
  return path.join(path.dirname(lockStorePath()), OWED_STORE_FILE);
}

function owedMetadata(rec) {
  const out={};
  for(const k of ['needLog','wroteStale','triagedStale']) if(rec[k]===true) out[k]=true;
  const audit={};
  for(const [k,v] of Object.entries(rec.audit ?? {})) {
    if (/^(?:lastNonLedger|(?:write|log|triage)(?:Call|Result|Done)?)Seq$/.test(k) && Number.isSafeInteger(v) && v>=0) audit[k]=v;
    if (/^(write|log|triage)(Attempt)?$/.test(k) && ['ok','pending','stale','order','missing','other-project','failed','unconfirmed'].includes(v)) audit[k]=v;
  }
  if (Object.keys(audit).length) out.audit=audit;
  return out;
}

export function readOwedStore() {
  const empty = { version: 1, bySession: {} };
  const raw = readTextSafe(owedStorePath());
  if (raw === undefined) return empty;
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return empty;
    const by = parsed.bySession;
    if (by === null || typeof by !== "object") return empty;
    const clean = {};
    for (const [sid, rec] of Object.entries(by)) {
      if (typeof sid !== "string" || sid === "") continue;
      if (rec === null || typeof rec !== "object") continue;
      if (rec.wrote === true && rec.triaged === true && rec.needLog !== true) continue;
      clean[sid] = {
        ...owedMetadata(rec),
        at: Number.isFinite(rec.at) ? rec.at : 0,
        wrote: rec.wrote === true,
        triaged: rec.triaged === true,
        root: typeof rec.root === "string" ? rec.root : undefined,
        tag: typeof rec.tag === "string" ? rec.tag : undefined,
      };
    }
    return { version: 1, bySession: clean };
  } catch {
    return empty;
  }
}

export function writeOwedStore(store) {
  const file = owedStorePath();
  try {
    ensureDir(path.dirname(file));
    const _w = writeFileAtomic(file, JSON.stringify(store, null, 2) + "\n");
    if (_w.ok !== true) return { ok: false, path: file, reason: String(_w.reason ?? "原子写失败") };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e) };
  }
}

export function recordOwed(sid, rec) {
  if (typeof sid !== "string" || sid === "") return { ok: false, owed: false };
  const store = readOwedStore();
  const owed = rec?.wrote !== true || rec?.triaged !== true || rec?.needLog === true;
  if (!owed) {

    if (store.bySession[sid] !== undefined) {
      delete store.bySession[sid];
      writeOwedStore(store);
    }
    return { ok: true, owed: false };
  }
  store.bySession[sid] = {
    at: Date.now(),
    wrote: rec?.wrote === true,
    triaged: rec?.triaged === true,
    ...owedMetadata(rec ?? {}),
    root: typeof rec?.root === "string" ? rec.root : undefined,
    tag: typeof rec?.tag === "string" ? rec.tag : undefined,
  };

  const entries = Object.entries(store.bySession);
  if (entries.length > OWED_STORE_MAX) {
    entries.sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0));
    store.bySession = Object.fromEntries(entries.slice(0, OWED_STORE_MAX));
  }
  const w = writeOwedStore(store);
  return { ok: w.ok === true, owed: true };
}

export function owedFor(sid) {
  if (typeof sid !== "string" || sid === "") return undefined;
  return readOwedStore().bySession[sid];
}

export function anchorOf(state, key) {
  const mem = state?.deltaAnchor?.get(key);
  if (Number.isFinite(mem)) return mem;
  const disk = readAnchorStore().bySession[key];
  return Number.isFinite(disk) ? disk : undefined;
}

export function setAnchor(state, key, ratio) {
  if (!Number.isFinite(ratio)) return;
  const v = Math.max(0, Math.min(1, ratio));
  state?.deltaAnchor?.set(key, v);
  const store = readAnchorStore();
  store.bySession[key] = v;
  writeAnchorStore(store);
}

export function blockHistoryPath() {
  return path.join(path.dirname(lockStorePath()), BLOCK_HISTORY_FILE);
}

export function readBlockHistory() {
  const empty = { version: 1, byRoot: {} };
  const raw = readTextSafe(blockHistoryPath());
  if (raw === undefined) return empty;
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return empty;
    const by = parsed.byRoot;
    if (by === null || typeof by !== "object") return empty;
    return { version: 1, byRoot: by };
  } catch {
    return empty;
  }
}

export function writeBlockHistory(store) {
  const file = blockHistoryPath();
  try {
    ensureDir(path.dirname(file));
    const _w = writeFileAtomic(file, JSON.stringify(store) + "\n");
    if (_w.ok !== true) return { ok: false, path: file, reason: String(_w.reason ?? "原子写失败") };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e) };
  }
}

export function capsuleStorePath() {
  return path.join(path.dirname(lockStorePath()), CAPSULE_STORE_FILE);
}
