import fs from "node:fs";
import path from "node:path";

import { inspect, isUnder, isUnderReal, memoryBaseOf, readTextSafe, refuseIfMemoryRootUnsafe, stamp, writeFileAtomic } from "./part2.js";
import { cardDirAbs, isSafeCardKey, listCards, readCard, writeCard } from "./part4.js";
import { applyFingerprint3, encodeKey, projectOf, readFingerprint3 } from "./fingerprint.js";

export const EXT_DIR = "extensions";

export const EXT_REGISTRY = "registry.json";

export const EXT_SCHEMA_VERSION = 1;

export const EXT_MODES = Object.freeze({
  decisions: {
    label: "决策型",
    storage: "card",
    dir: "cards",
    protect: false,
    append: false,
    hint: "参照长期决策：一卡一文件，编号即地址（如 `D1.md`）。",
  },
  active: {
    label: "活跃台账型",
    storage: "single",
    file: "LEDGER.md",
    protect: false,
    append: false,
    hint: "参照当前状态台账：可覆盖 / 可精简，适合持续变化的项目状态。",
  },
  journal: {
    label: "流水记录型",
    storage: "single",
    file: "JOURNAL.md",
    protect: false,
    append: true,
    hint: "参照回合流水：**只追加、不改旧条目**。",
  },
  goals: {
    label: "目标树型",
    storage: "card",
    dir: "cards",
    protect: false,
    append: false,
    hint: "参照目标树：一卡一节点，卡片可改。",
  },
  lessons: {
    label: "经验教训型",
    storage: "card",
    dir: "cards",
    protect: false,
    append: false,
    hint: "参照经验与教训：一卡一文件（如 `L1.md` / `E2.md`）。",
  },
  plain: {
    label: "普通独立记忆型",
    storage: "single",
    file: "content.md",
    protect: false,
    append: false,
    hint: "保守的普通读写：整份覆盖，无特殊保护。",
  },
});

export const EXT_MODE_KEYS = Object.freeze(Object.keys(EXT_MODES));

export const EXT_RESERVED_NAMES = Object.freeze([
  "ledger",
  "decisions",
  "journal",
  "goals",
  "lessons",
  "principles",
  "extensions",
  "registry",
  "stash",
  "handoff",
  "archive",
  "log",
  "logs",
]);

export function isSafeExtId(id) {
  if (typeof id !== "string") return false;
  const k = id.trim();
  if (k === "" || k === "." || k === "..") return false;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(k)) return false;
  if (k.length > 64) return false;
  if (k.startsWith("..")) return false;
  return true;
}

export function deriveExtId(name, taken) {
  const used = taken instanceof Set ? taken : new Set(Array.isArray(taken) ? taken : []);
  const base =
    String(name ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "ext";

  let candidate = base;
  if (candidate === "ext") {
    let h = 0;
    const s = String(name ?? "");
    for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    candidate = `ext-${h.toString(36).slice(0, 6)}`;
  }
  let out = candidate;
  let n = 2;
  while (used.has(out)) {
    out = `${candidate}-${n}`;
    n += 1;
  }
  return out;
}

export function extRootAbs(info, fallbackRoot) {
  const r = resolveInfo(info, fallbackRoot);
  if (r.ok !== true) return undefined;
  const realRoot = r.info.projectRoot ?? fallbackRoot;
  const base = memoryBaseOf(r.info, realRoot);
  if (typeof base !== "string" || base === "") return undefined;
  return path.resolve(base, EXT_DIR);
}

export function extRegistryAbs(info, fallbackRoot) {
  const root = extRootAbs(info, fallbackRoot);
  if (typeof root !== "string" || root === "") return undefined;
  return path.join(root, EXT_REGISTRY);
}

export function extDirAbs(info, fallbackRoot, id) {
  if (!isSafeExtId(id)) return undefined;
  const r = resolveInfo(info, fallbackRoot);
  if (r.ok !== true) return undefined;
  const realRoot = r.info.projectRoot ?? fallbackRoot;
  const memBase = memoryBaseOf(r.info, realRoot);
  if (typeof memBase !== "string" || memBase === "") return undefined;
  const root = path.resolve(memBase, EXT_DIR);
  const abs = path.resolve(root, id);

  try {
    if (fs.lstatSync(root).isSymbolicLink()) return undefined;
  } catch {}
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) return undefined;
  } catch {}
  if (!isUnderReal(root, abs).ok) return undefined;
  if (!isUnderReal(memBase, abs).ok) return undefined;
  return abs;
}

function emptyRegistry() {
  return { schemaVersion: EXT_SCHEMA_VERSION, extensions: [] };
}

function resolveInfo(info, fallbackRoot) {
  if (info !== null && typeof info === "object") return { ok: true, info };
  if (typeof fallbackRoot === "string" && fallbackRoot !== "") {
    return { ok: true, info: inspect(fallbackRoot) };
  }
  return { ok: false, reason: "内部错误：既没有 info 也没有项目根 —— 拒绝猜路径。" };
}

function refuseUnsafeMem(info, fallbackRoot) {
  const r = resolveInfo(info, fallbackRoot);
  if (r.ok !== true) return { ok: false, reason: r.reason };
  return refuseIfMemoryRootUnsafe(r.info);
}

export function readRegistry(info, fallbackRoot) {
  const r = resolveInfo(info, fallbackRoot);
  if (r.ok !== true) return { ok: false, reason: r.reason };
  const realRoot = r.info.projectRoot ?? fallbackRoot;
  const memBase = memoryBaseOf(r.info, realRoot);
  const extRoot = extRootAbs(r.info, realRoot);
  const abs = extRegistryAbs(r.info, realRoot);
  if (typeof memBase !== "string" || memBase === "" || typeof abs !== "string" || abs === "") {
    return { ok: false, reason: "内部错误：解析不出扩展注册表路径。" };
  }
  try {
    if (typeof extRoot === "string" && fs.lstatSync(extRoot).isSymbolicLink()) {
      return { ok: false, reason: `扩展目录不能是符号链接：${extRoot}`, path: abs };
    }
  } catch {}
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) {
      return { ok: false, reason: `扩展注册表不能是符号链接：${abs}`, path: abs };
    }
  } catch {}
  if (!isUnderReal(memBase, abs).ok) {
    return { ok: false, reason: `扩展注册表路径越界：${abs}`, path: abs };
  }
  if (!fs.existsSync(abs)) {
    return { ok: true, registry: emptyRegistry(), missing: true, path: abs };
  }
  const text = readTextSafe(abs);
  if (typeof text !== "string") {
    return { ok: false, reason: `注册表读不出来（无权限或不是文本）：${abs}`, path: abs };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return {
      ok: false,
      reason: `注册表不是合法 JSON —— **不要自己重建它**，先把损坏的文件备份出来给人看：${String(
        (e && e.message) || e,
      )}`,
      path: abs,
    };
  }
  return { ok: true, registry: normalizeRegistry(parsed), path: abs };
}

export function normalizeRegistry(parsed) {
  const out = emptyRegistry();
  if (parsed === null || typeof parsed !== "object") return out;
  if (typeof parsed.schemaVersion === "number") out.schemaVersion = parsed.schemaVersion;
  const list = Array.isArray(parsed.extensions) ? parsed.extensions : [];
  for (const e of list) {
    if (e === null || typeof e !== "object") continue;
    if (!isSafeExtId(e.id)) continue;

    if (typeof e.mode !== "string" || e.mode.trim() === "") continue;
    out.extensions.push({
      id: e.id,
      name: typeof e.name === "string" ? e.name : e.id,
      description: typeof e.description === "string" ? e.description : "",
      mode: e.mode,
      inject: e.inject === true,
      createdAt: typeof e.createdAt === "string" ? e.createdAt : "",
      updatedAt: typeof e.updatedAt === "string" ? e.updatedAt : "",
    });
  }
  return out;
}

export function writeRegistry(info, fallbackRoot, registry) {
  const unsafe = refuseUnsafeMem(info, fallbackRoot);
  if (unsafe !== undefined) return unsafe;
  const r = resolveInfo(info, fallbackRoot);
  if (r.ok !== true) return { ok: false, reason: r.reason };
  const realRoot = r.info.projectRoot ?? fallbackRoot;
  const memBase = memoryBaseOf(r.info, realRoot);
  const extRoot = extRootAbs(r.info, realRoot);
  const abs = extRegistryAbs(r.info, realRoot);
  if (typeof memBase !== "string" || memBase === "" || typeof abs !== "string" || abs === "") {
    return { ok: false, reason: "内部错误：解析不出扩展注册表路径。" };
  }
  try {
    if (typeof extRoot === "string" && fs.lstatSync(extRoot).isSymbolicLink()) {
      return { ok: false, reason: `扩展目录不能是符号链接：${extRoot}`, path: abs };
    }
  } catch {}
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) {
      return { ok: false, reason: `扩展注册表不能是符号链接：${abs}`, path: abs };
    }
  } catch {}
  if (!isUnderReal(memBase, abs).ok) {
    return { ok: false, reason: `扩展注册表路径越界：${abs}`, path: abs };
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  if (!isUnderReal(memBase, abs).ok) {
    return { ok: false, reason: `扩展注册表路径越界：${abs}`, path: abs };
  }
  return writeFileAtomic(abs, `${JSON.stringify(registry, null, 2)}\n`);
}

export function validateNewExtension(info, fallbackRoot, input) {
  const name = typeof input?.name === "string" ? input.name.trim() : "";
  const description = typeof input?.description === "string" ? input.description.trim() : "";
  const mode = typeof input?.mode === "string" ? input.mode.trim() : "";

  if (name === "") return { ok: false, reason: "记忆名称不能为空。" };
  if (name.length > 60) return { ok: false, reason: "记忆名称最多 60 个字符。" };
  if (/\s{2,}|\n|\r|\t/.test(name)) {
    return { ok: false, reason: "记忆名称里不要有连续空白或换行。" };
  }

  if (/[\\/<>:"|?*\u0000-\u001f]/.test(name)) {
    return { ok: false, reason: "记忆名称里不能有路径符号或控制字符（\\ / < > : \" | ? *）。" };
  }
  if (description === "") return { ok: false, reason: "用途说明不能为空 —— 模型要靠它判断该不该用这个扩展。" };
  if (description.length > 500) return { ok: false, reason: "用途说明最多 500 个字符。" };
  if (/[\r\n\u0000-\u001f]/.test(description)) {
    return { ok: false, reason: "用途说明里不能包含换行或控制字符。" };
  }
  if (!EXT_MODE_KEYS.includes(mode)) {
    return { ok: false, reason: `记忆模式必须是这些之一：${EXT_MODE_KEYS.join(" / ")}。` };
  }
  if (EXT_RESERVED_NAMES.includes(name.toLowerCase())) {
    return {
      ok: false,
      reason: `「${name}」是核心记忆的保留名，不能拿来做扩展 —— 否则同一个名字会指两个地方，模型永远说不清该写哪个。`,
    };
  }

  const r = readRegistry(info, fallbackRoot);
  if (r.ok !== true) return { ok: false, reason: r.reason };

  const lower = name.toLowerCase();
  if (r.registry.extensions.some((e) => e.name.toLowerCase() === lower)) {
    return { ok: false, reason: `已经有一个叫「${name}」的扩展了 —— 重名会让模型分不清该往哪个写。` };
  }

  return {
    ok: true,
    draft: { name, description, mode, inject: input?.inject === true },
  };
}

export function createExtension(info, fallbackRoot, input) {

  const unsafe = refuseUnsafeMem(info, fallbackRoot);
  if (unsafe !== undefined) return unsafe;
  const v = validateNewExtension(info, fallbackRoot, input);
  if (v.ok !== true) return { ok: false, reason: v.reason };

  const r = readRegistry(info, fallbackRoot);
  if (r.ok !== true) return { ok: false, reason: r.reason };
  const registry = r.registry;

  const taken = new Set(registry.extensions.map((e) => e.id));
  const id = deriveExtId(v.draft.name, taken);
  if (!isSafeExtId(id)) return { ok: false, reason: `派生出的 id 不合法：${id}` };

  const dirAbs = extDirAbs(info, fallbackRoot, id);
  if (dirAbs === undefined) return { ok: false, reason: "扩展目录越界 —— 拒绝创建。" };
  const baseRoot = resolveInfo(info, fallbackRoot).info?.projectRoot ?? fallbackRoot ?? "";

  const mode = EXT_MODES[v.draft.mode];
  let created = [];
  try {
    fs.mkdirSync(dirAbs, { recursive: true });
    if (mode.storage === "card") {
      const cardDir = path.join(dirAbs, mode.dir);
      if (!isUnderReal(dirAbs, cardDir).ok) {
        return { ok: false, reason: "扩展卡片目录越界 —— 拒绝创建。" };
      }
      fs.mkdirSync(cardDir, { recursive: true });

      const readme = path.join(cardDir, "README.md");
      if (!isUnderReal(cardDir, readme).ok) {
        return { ok: false, reason: "扩展 README 路径越界 —— 拒绝创建。" };
      }
      let readmeSym = false;
      try { readmeSym = fs.lstatSync(readme).isSymbolicLink(); } catch {   }
      if (readmeSym) return { ok: false, reason: "扩展 README 是符号链接 —— 拒绝创建。" };
      if (!fs.existsSync(readme)) {
        const w = writeFileAtomic(
          readme,
          `# ${v.draft.name}\n\n${v.draft.description}\n\n` +
            `> 这是**自定义扩展记忆**（模式：${mode.label}）的卡片目录。\n` +
            `> 一卡一文件，文件名即键。**它不是项目的 \`decisions/\` 目录** —— 两者互不影响。\n`,
        );
        if (w.ok !== true) return { ok: false, reason: `写扩展 README 失败：${w.reason}` };
        created.push(path.relative(baseRoot, readme));
      }
    } else {
      const file = path.join(dirAbs, mode.file);
      if (!isUnderReal(dirAbs, file).ok) {
        return { ok: false, reason: "扩展文件路径越界 —— 拒绝创建。" };
      }
      let fileSym = false;
      try { fileSym = fs.lstatSync(file).isSymbolicLink(); } catch {   }
      if (fileSym) return { ok: false, reason: "扩展文件是符号链接 —— 拒绝创建。" };
      if (!fs.existsSync(file)) {
        const baseRootFp = baseRoot || resolveInfo(info, fallbackRoot).info?.projectRoot || "";
        const memBaseFp = memoryBaseOf(resolveInfo(info, fallbackRoot).info, baseRootFp);
        const projId = projectOf(baseRootFp);
        const relPosix = memBaseFp ? path.relative(memBaseFp, file).replace(/\\/g, "/") : "";
        const fpOptNew = projId && relPosix ? { fp: { kind: "extension", project: projId, key: encodeKey(relPosix) } } : undefined;
        const w = writeFileAtomic(
          file,
          `# ${v.draft.name}\n\n${v.draft.description}\n\n` +
            `> **自定义扩展记忆**（模式：${mode.label}）。${mode.hint}\n\n---\n\n`,
          fpOptNew,
        );
        if (w.ok !== true) return { ok: false, reason: `写扩展文件失败：${w.reason}` };
        created.push(path.relative(baseRoot, file));
      }
    }
  } catch (e) {
    return { ok: false, reason: `建文件失败：${String((e && e.message) || e)}` };
  }

  const now = stamp(new Date());
  const entry = {
    id,
    name: v.draft.name,
    description: v.draft.description,
    mode: v.draft.mode,
    inject: v.draft.inject === true,
    createdAt: now,
    updatedAt: now,
  };
  registry.extensions.push(entry);
  const w = writeRegistry(info, fallbackRoot, registry);
  if (w?.ok === false) {

    try {
      fs.rmSync(dirAbs, { recursive: true, force: true });
    } catch {

    }
    return { ok: false, reason: `登记失败：${w.reason || "未知"} —— 已回滚刚建的目录。` };
  }

  return {
    ok: true,
    created: entry,
    storagePath: path.relative(baseRoot, dirAbs),
    files: created,
    modeLabel: mode.label,
    modeHint: mode.hint,
  };
}

export function updateExtension(info, fallbackRoot, id, patch) {

  const unsafe = refuseUnsafeMem(info, fallbackRoot);
  if (unsafe !== undefined) return unsafe;
  if (!isSafeExtId(id)) return { ok: false, reason: "扩展 id 不合法。" };
  const r = readRegistry(info, fallbackRoot);
  if (r.ok !== true) return { ok: false, reason: r.reason };
  const registry = r.registry;
  const idx = registry.extensions.findIndex((e) => e.id === id);
  if (idx < 0) return { ok: false, reason: `找不到扩展 ${id}（注册表里没有）。` };

  const cur = registry.extensions[idx];
  const next = { ...cur };

  if (patch?.name !== undefined) {
    const name = String(patch.name).trim();
    if (name === "") return { ok: false, reason: "记忆名称不能为空。" };
    if (name.length > 60) return { ok: false, reason: "记忆名称最多 60 个字符。" };
    if (/\s{2,}|\n|\r|\t/.test(name)) return { ok: false, reason: "记忆名称里不要有连续空白或换行。" };
    if (/[\\/<>:"|?*\u0000-\u001f]/.test(name)) return { ok: false, reason: "记忆名称里有非法字符。" };
    if (EXT_RESERVED_NAMES.includes(name.toLowerCase())) {
      return { ok: false, reason: `「${name}」是核心记忆的保留名。` };
    }
    const lower = name.toLowerCase();
    if (registry.extensions.some((e, i) => i !== idx && e.name.toLowerCase() === lower)) {
      return { ok: false, reason: `已经有一个叫「${name}」的扩展了。` };
    }
    next.name = name;
  }
  if (patch?.description !== undefined) {
    const d = String(patch.description).trim();
    if (d === "") return { ok: false, reason: "用途说明不能为空。" };
    if (d.length > 500) return { ok: false, reason: "用途说明最多 500 个字符。" };
    if (/[\r\n\u0000-\u001f]/.test(d)) return { ok: false, reason: "用途说明里不能包含换行或控制字符。" };
    next.description = d;
  }
  if (patch?.inject !== undefined) next.inject = patch.inject === true;

  if (patch?.mode !== undefined && patch.mode !== cur.mode) {
    return {
      ok: false,
      reason:
        "记忆模式不能修改 —— 换了模式，已有内容的存储形状（卡片目录 / 单文件）就对不上了。" +
        " 要换请删掉这个扩展再新建，并自己搬运内容。",
    };
  }

  next.updatedAt = stamp(new Date());
  registry.extensions[idx] = next;
  const w = writeRegistry(info, fallbackRoot, registry);
  if (w?.ok === false) return { ok: false, reason: w.reason || "写注册表失败。" };
  return { ok: true, updated: next };
}

export function deleteExtension(info, fallbackRoot, id, opts) {

  const unsafe = refuseUnsafeMem(info, fallbackRoot);
  if (unsafe !== undefined) return unsafe;
  if (!isSafeExtId(id)) return { ok: false, reason: "扩展 id 不合法。" };
  const r = readRegistry(info, fallbackRoot);
  if (r.ok !== true) return { ok: false, reason: r.reason };
  const registry = r.registry;
  const idx = registry.extensions.findIndex((e) => e.id === id);
  if (idx < 0) return { ok: false, reason: `找不到扩展 ${id}。` };

  const entry = registry.extensions[idx];
  const mode = EXT_MODES[entry.mode];
  const dirAbs = extDirAbs(info, fallbackRoot, id);
  if (dirAbs === undefined) return { ok: false, reason: "扩展目录越界 —— 拒绝删除。" };

  let usage;
  if (mode === undefined) {
    let n = 0;
    try {
      n = fs.existsSync(dirAbs) ? fs.readdirSync(dirAbs).length : 0;
    } catch {
      n = 0;
    }
    usage = {
      hasContent: n > 0,
      fileCount: n,
      detail: `未知模式 \`${String(entry.mode)}\`；目录里 ${n} 项（按整体内容计）`,
    };
  } else {
    usage = extUsageOf(dirAbs, mode);
  }
  if (usage.hasContent && opts?.confirm !== true) {
    return {
      ok: false,
      needConfirm: true,
      reason:
        `扩展「${entry.name}」里已经有内容（${usage.detail}）—— **必须显式确认才能删**。` +
        " 传 `confirm: true` 重发一次即可；不想删就什么都不做。",
      usage,
    };
  }

  let staged;
  try {
    if (fs.existsSync(dirAbs)) {
      staged = `${dirAbs}.deleting-${Date.now()}`;
      fs.renameSync(dirAbs, staged);
    }
  } catch (e) {
    return { ok: false, reason: `暂存目录失败：${String((e && e.message) || e)}` };
  }

  const next = { ...registry, extensions: registry.extensions.filter((_, i) => i !== idx) };
  const w = writeRegistry(info, fallbackRoot, next);
  if (w?.ok === false) {

    try {
      if (staged !== undefined) fs.renameSync(staged, dirAbs);
    } catch {

    }
    return { ok: false, reason: `删注册表失败：${w.reason || "未知"} —— 已尝试还原目录。` };
  }

  try {
    if (staged !== undefined) fs.rmSync(staged, { recursive: true, force: true });
  } catch {

  }

  return { ok: true, deleted: entry, usage };
}

export function extUsageOf(dirAbs, mode) {
  const files = [];
  const walk = (d) => {
    let es;
    try {
      es = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of es) {
      if (e.isSymbolicLink()) continue;
      const p = path.join(d, e.name);
      if (!isUnderReal(dirAbs, p).ok) continue;
      if (e.isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(dirAbs);

  const contentFiles = files.filter((f) => {
    const base = path.basename(f);
    if (/^(README|INDEX)\.md$/i.test(base)) return false;
    let rawText = "";
    try {
      rawText = fs.readFileSync(f, "utf8");
    } catch {
      return true;
    }
    const r3 = readFingerprint3(rawText);
    const text = r3.ok ? applyFingerprint3(rawText, undefined, { strip: true }).text : rawText;

    if (/自定义扩展记忆/.test(text)) {
      const sep = text.indexOf("\n---");
      if (sep < 0) return text.trim() !== "";
      const after = text.slice(sep).replace(/^\n-{3,}[ \t]*\n?/, "");
      if (after.trim() !== "") return true;

      const beforeLines = text
        .slice(0, sep)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l !== "");
      const headings = beforeLines.filter((l) => /^#\s/.test(l));
      const markers = beforeLines.filter((l) => /^>\s*\*\*自定义扩展记忆\*\*/.test(l));
      const rest = beforeLines
        .filter((l) => !/^#\s/.test(l))
        .filter((l) => !/^>\s*\*\*自定义扩展记忆\*\*/.test(l))
        .filter((l) => !/^-{3,}$/.test(l));
      if (headings.length > 1 || markers.length !== 1) return true;
      return rest.length >= 2;
    }
    return text.trim() !== "";
  });

  const totalChars = contentFiles.reduce((s, f) => {
    try {
      return s + fs.statSync(f).size;
    } catch {
      return s;
    }
  }, 0);

  return {
    hasContent: contentFiles.length > 0,
    fileCount: contentFiles.length,
    totalChars,
    detail: contentFiles.length === 0 ? "只有模板" : `${contentFiles.length} 个文件 / 约 ${totalChars} 字符`,
  };
}

export function readExtension(info, fallbackRoot, id, opts) {
  if (!isSafeExtId(id)) return { ok: false, reason: "扩展 id 不合法。" };
  const r = readRegistry(info, fallbackRoot);
  if (r.ok !== true) return { ok: false, reason: r.reason };
  const entry = r.registry.extensions.find((e) => e.id === id);
  if (entry === undefined) return { ok: false, reason: `找不到扩展 ${id}。` };

  const mode = EXT_MODES[entry.mode];
  const dirAbs = extDirAbs(info, fallbackRoot, id);
  if (dirAbs === undefined) return { ok: false, reason: "扩展目录越界。" };

  if (mode === undefined) {
    return {
      ok: false,
      reason: `扩展「${entry.name ?? id}」的模式 \`${String(entry.mode)}\` 在本版本里不存在 —— 读不出结构（请升级插件，或用 delete 删掉它）。`,
    };
  }

  if (mode.storage === "card") {
    const cards = listCards(dirAbs, mode.dir);
    const key = opts?.key;
    if (key === undefined || key === "") {
      return {
        ok: true,
        id,
        name: entry.name,
        mode: entry.mode,
        modeLabel: mode.label,
        storage: "card",
        cards,
        hint: mode.hint,
      };
    }
    const rawCard = readCard(dirAbs, mode.dir, key);
    if (rawCard === undefined) return { ok: false, reason: `扩展「${entry.name}」里没有这张卡：${key}` };
    const r3Card = readFingerprint3(rawCard);
    const text = r3Card.ok ? applyFingerprint3(rawCard, undefined, { strip: true }).text : rawCard;
    return { ok: true, id, name: entry.name, mode: entry.mode, storage: "card", key, text };
  }

  const baseRoot = resolveInfo(info, fallbackRoot).info?.projectRoot ?? fallbackRoot ?? "";
  const file = path.join(dirAbs, mode.file);
  if (!isUnderReal(dirAbs, file).ok) {
    return { ok: false, reason: `扩展文件越界（含符号链接或指向目录外）：${mode.file}` };
  }
  let rawText = "";
  try {
    if (fs.lstatSync(file).isSymbolicLink()) {
      return { ok: false, reason: `扩展文件不能是符号链接：${mode.file}` };
    }
    rawText = fs.readFileSync(file, "utf8");
  } catch {
    return { ok: false, reason: `扩展文件不存在：${path.relative(baseRoot, file)}` };
  }
  const r3Single = readFingerprint3(rawText);
  const text = r3Single.ok ? applyFingerprint3(rawText, undefined, { strip: true }).text : rawText;
  const limit = typeof opts?.limit === "number" && opts.limit > 0 ? opts.limit : undefined;
  const truncated = limit !== undefined && text.length > limit;
  return {
    ok: true,
    id,
    name: entry.name,
    mode: entry.mode,
    modeLabel: mode.label,
    storage: "single",
    text: truncated ? text.slice(0, limit) : text,
    chars: text.length,
    truncated,
  };
}

export function writeExtension(info, fallbackRoot, id, opts) {

  const unsafe = refuseUnsafeMem(info, fallbackRoot);
  if (unsafe !== undefined) return unsafe;
  if (!isSafeExtId(id)) return { ok: false, reason: "扩展 id 不合法。" };
  const r = readRegistry(info, fallbackRoot);
  if (r.ok !== true) return { ok: false, reason: r.reason };
  const entry = r.registry.extensions.find((e) => e.id === id);
  if (entry === undefined) return { ok: false, reason: `找不到扩展 ${id}。` };

  const mode = EXT_MODES[entry.mode];

  if (mode === undefined) {
    return {
      ok: false,
      reason: `扩展「${entry.name ?? id}」的模式 \`${String(entry.mode)}\` 在本版本里不存在 —— 拒绝写入（不是把它当成普通记忆）。`,
    };
  }
  const dirAbs = extDirAbs(info, fallbackRoot, id);
  if (dirAbs === undefined) return { ok: false, reason: "扩展目录越界。" };
  const baseRoot = resolveInfo(info, fallbackRoot).info?.projectRoot ?? fallbackRoot ?? "";
  const dirRel = path.relative(baseRoot, dirAbs);

  const wantAppend = opts?.append === true;
  if (mode.append === true && !wantAppend) {
    return {
      ok: false,
      reason:
        `扩展「${entry.name}」是**流水记录型** —— 只追加、不改旧条目。` +
        " 请用 `append: true` 重发，内容是**要追加的那一段**，不是全文。",
      appendOnly: true,
    };
  }
  if (mode.append !== true && wantAppend) {
    return {
      ok: false,
      reason: `扩展「${entry.name}」是 ${mode.label}，不是流水型 —— 它不支持追加，请传整份内容替换。`,
    };
  }

  const content = typeof opts?.content === "string" ? opts.content : "";
  if (content.trim() === "") return { ok: false, reason: "内容不能为空。" };

  const touchExtUpdatedAt = () => {
    entry.updatedAt = stamp(new Date());
    writeRegistry(info, fallbackRoot, r.registry);
  };

  if (mode.storage === "card") {
    const key = opts?.key;
    if (!isSafeCardKey(key)) {
      return {
        ok: false,
        reason: `卡片键不合法（只允许字母数字与 . _ -，且不能以 .md 结尾）：${String(key)}`,
      };
    }
    const rawPrevCard = readCard(dirAbs, mode.dir, key) ?? "";
    const r3PrevCard = readFingerprint3(rawPrevCard);
    const r3InCard = readFingerprint3(content);
    const cleanCardContent = r3InCard.ok ? applyFingerprint3(content, undefined, { strip: true }).text : content;
    const baseRootCard = baseRoot || resolveInfo(info, fallbackRoot).info?.projectRoot || "";
    const memBaseCard = memoryBaseOf(resolveInfo(info, fallbackRoot).info, baseRootCard);
    const projIdCard = projectOf(baseRootCard);
    const cardRelPosix = memBaseCard ? path.relative(memBaseCard, path.join(dirAbs, mode.dir, `${key}.md`)).replace(/\\/g, "/") : key;
    const rawFpCard = r3PrevCard.ok
      ? { kind: "extension", project: projIdCard ?? r3PrevCard.id.project, key: encodeKey(cardRelPosix || key) }
      : r3InCard.ok
        ? { project: projIdCard ?? r3InCard.id.project }
        : undefined;
    const targetProject = rawFpCard?.project ?? projIdCard;
    const targetKey = rawFpCard?.key ?? encodeKey(cardRelPosix || key);
    const nextCardText =
      targetProject !== undefined
        ? applyFingerprint3(cleanCardContent, {
            kind: rawFpCard?.kind ?? "extension",
            project: targetProject,
            key: targetKey,
          }).text
        : cleanCardContent;
    const w = writeCard(dirAbs, mode.dir, key, nextCardText);
    if (w?.ok === false) return { ok: false, reason: w.reason || "写卡失败。" };
    touchExtUpdatedAt();
    return { ok: true, id, storage: "card", key, path: `${dirRel}/${mode.dir}/${key}.md` };
  }

  const file = path.join(dirAbs, mode.file);
  if (!isUnderReal(dirAbs, file).ok) {
    return { ok: false, reason: `扩展文件越界（含符号链接或指向目录外）：${mode.file}` };
  }
  try {
    if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) {
      return { ok: false, reason: `扩展文件不能是符号链接：${mode.file}` };
    }
  } catch {

  }
  let rawPrev = "";
  try {
    rawPrev = fs.readFileSync(file, "utf8");
  } catch {
    rawPrev = "";
  }
  const r3Prev = readFingerprint3(rawPrev);
  const prev = r3Prev.ok ? applyFingerprint3(rawPrev, undefined, { strip: true }).text : rawPrev;
  const r3In = readFingerprint3(content);
  const cleanContent = r3In.ok ? applyFingerprint3(content, undefined, { strip: true }).text : content;
  let nextText = cleanContent;
  if (wantAppend) {
    nextText = prev === "" ? cleanContent : `${prev.replace(/\n*$/, "\n")}${cleanContent}`;
  }
  const baseRootExt = baseRoot || resolveInfo(info, fallbackRoot).info?.projectRoot || "";
  const memBaseExt = memoryBaseOf(resolveInfo(info, fallbackRoot).info, baseRootExt);
  const projIdExt = projectOf(baseRootExt);
  const extRelPosix = memBaseExt ? path.relative(memBaseExt, file).replace(/\\/g, "/") : "-";
  const rawFpExt = r3Prev.ok
    ? { kind: "extension", project: projIdExt ?? r3Prev.id.project, key: encodeKey(extRelPosix) }
    : r3In.ok
      ? { project: projIdExt ?? r3In.id.project }
      : undefined;
  const targetProjExt = rawFpExt?.project ?? projIdExt;
  const targetKeyExt = rawFpExt?.key ?? encodeKey(extRelPosix);
  const fpOptExt =
    targetProjExt !== undefined
      ? { fp: { kind: rawFpExt?.kind ?? "extension", project: targetProjExt, key: targetKeyExt } }
      : undefined;
  const w = writeFileAtomic(file, nextText, fpOptExt);
  if (w?.ok === false) return { ok: false, reason: w.reason || "写文件失败。" };
  touchExtUpdatedAt();
  return {
    ok: true,
    id,
    storage: "single",
    appended: wantAppend,
    path: `${dirRel}/${mode.file}`,
    chars: nextText.length,
  };
}

export function listExtensions(info, fallbackRoot) {
  const r = readRegistry(info, fallbackRoot);
  if (r.ok !== true) return { ok: false, reason: r.reason };
  const baseRoot = resolveInfo(info, fallbackRoot).info?.projectRoot ?? fallbackRoot ?? "";

  const out = r.registry.extensions.map((e) => {
    const mode = EXT_MODES[e.mode];
    const dirAbs = extDirAbs(info, fallbackRoot, e.id);
    const dirExists = dirAbs !== undefined && fs.existsSync(dirAbs);
    let usage = { hasContent: false, fileCount: 0, detail: "目录不存在" };

    if (mode === undefined) {
      let n = 0;
      try {
        n = dirExists ? fs.readdirSync(dirAbs).length : 0;
      } catch {
        n = 0;
      }
      return {
        ...e,
        modeLabel: "⚠️ 未知模式",
        modeHint: `本版本不认识 \`${String(e.mode)}\`（可能来自更新的插件）—— 只列出，不解释。`,
        modeUnknown: true,
        dirExists,
        usage: { hasContent: n > 0, fileCount: n, detail: `未知模式；目录里 ${n} 项` },
        storagePath: dirAbs === undefined ? undefined : path.relative(baseRoot, dirAbs),
      };
    }
    if (dirExists) usage = extUsageOf(dirAbs, mode);
    return {
      ...e,
      modeLabel: mode.label,
      modeHint: mode.hint,
      dirExists,
      usage,
      storagePath: dirAbs === undefined ? undefined : path.relative(baseRoot, dirAbs),
    };
  });

  return {
    ok: true,
    extensions: out,
    count: out.length,
    inconsistent: out.filter((e) => !e.dirExists).map((e) => e.id),
    registryPath: path.relative(baseRoot, extRegistryAbs(info, fallbackRoot)),
  };
}

export function renderExtensionInjection(info, fallbackRoot, opts) {
  const r = readRegistry(info, fallbackRoot);
  if (r.ok !== true) {

    return (
      "### ⚠️ 自定义扩展记忆（注册表读不出来）\n\n" +
      `${r.reason}\n` +
      "★ **不要自己重建注册表** —— 先把损坏的文件备份出来给人看。\n"
    );
  }
  if (r.registry.extensions.length === 0) return "";

  const maxChars = typeof opts?.maxChars === "number" && opts.maxChars > 0 ? opts.maxChars : 600;
  const lines = ["### 自定义扩展记忆（本项目有这些**额外**记忆类型）", ""];
  lines.push("★ 它们**不是**核心记忆的替代品 —— 核心的台账/决策/流水等规则一个字都没变。");
  lines.push("");

  for (const e of r.registry.extensions) {
    const mode = EXT_MODES[e.mode];
    const dirAbs = extDirAbs(info, fallbackRoot, e.id);
    const exists = dirAbs !== undefined && fs.existsSync(dirAbs);

    if (mode === undefined) {
      lines.push(`- **${e.name}**（id \`${e.id}\` · ⚠️ **未知模式 \`${String(e.mode)}\`**）`);
      lines.push("  · 本版本不认识这个模式 ⇒ **不注入内容、也不给出写法**（避免给出错的命令）。");
      lines.push("  · 处理：用 `ledger_extension({op:\"delete\", id:…})` 删掉它，或升级插件。");
      continue;
    }
    lines.push(`- **${e.name}**（id \`${e.id}\` · ${mode.label}）${exists ? "" : " ⚠️ **目录不存在**"}`);
    lines.push(`  · 用途：${e.description}`);
    lines.push(`  · 规矩：${mode.hint}`);
    if (mode.storage === "card") {
      lines.push(`  · 读法：\`ledger_extension({op:"read", id:"${e.id}"})\` 列出卡片；加 \`key\` 取某一张。`);
      lines.push(`  · 写法：\`ledger_extension({op:"write", id:"${e.id}", key:"…", content:"…"})\``);
    } else {
      lines.push(`  · 读法：\`ledger_extension({op:"read", id:"${e.id}"})\``);
      lines.push(
        `  · 写法：\`ledger_extension({op:"write", id:"${e.id}", content:"…"})` +
          `${mode.append ? "`（只追加，内容是要追加的那段）" : "`（整份替换）"}`,
      );
    }

    if (e.inject === true && exists) {
      let snippet = "";
      try {
        if (mode.storage === "card") {
          const cards = listCards(dirAbs, mode.dir);
          snippet = cards.length === 0 ? "（还没有卡片）" : `（${cards.length} 张卡：${cards.slice(0, 8).map((c) => c.key).join(", ")}${cards.length > 8 ? " …" : ""}）`;
        } else {
          const f = path.join(dirAbs, mode.file);
          if (!isUnderReal(dirAbs, f).ok || fs.lstatSync(f).isSymbolicLink()) {
            snippet = "（扩展文件越界或为符号链接，已拒绝读取）";
          } else {
            const rawText = fs.readFileSync(f, "utf8");
            const r3 = readFingerprint3(rawText);
            const text = r3.ok ? applyFingerprint3(rawText, undefined, { strip: true }).text : rawText;
            snippet = text.length > maxChars ? `${text.slice(0, maxChars)}…（已截断）` : text;
          }
        }
      } catch {
        snippet = "（读不出来）";
      }
      lines.push("  · 📥 **已开启自动注入**，当前内容：");
      lines.push(
        snippet
          .split("\n")
          .map((l) => `    ${l}`)
          .join("\n"),
      );
    } else if (e.inject !== true) {
      lines.push("  · （未开启自动注入 ⇒ 需要时按上面的读法去取，不会自动塞进上下文）");
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
