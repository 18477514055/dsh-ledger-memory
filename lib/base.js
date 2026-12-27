import fs from "node:fs";
import path from "node:path";

import { applyFingerprint3 } from "./fingerprint.js";

export function textOut(value) {
  return [
    {
      type: "text",
      text: typeof value === "string" ? value : JSON.stringify(value, null, 2),
    },
  ];
}

export function fail(message) {
  return new Error(String(message));
}

export function isUnder(root, target) {
  const r = path.resolve(root);
  const t = path.resolve(target);
  const rel = path.relative(r, t);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isAbsoluteAnywhere(v) {
  if (typeof v !== "string" || v === "") return false;
  if (path.isAbsolute(v)) return true;

  if (/^[A-Za-z]:[\\/]/.test(v)) return true;
  if (/^\\/.test(v)) return true;
  return false;
}

export function isUnderReal(root, target) {
  const lexical = isUnder(root, target);
  if (!lexical) {
    return {
      ok: false,
      why: `路径越界（词法判定）：${String(target)} 不在 ${String(root)} 之内`,
      lexical: "out",
    };
  }

  const rootReal = realpathOf(root);
  const rootAnchor = rootReal === undefined ? nearestExistingAncestor(root) : undefined;
  const rootBase = rootReal ?? (rootAnchor === undefined ? undefined : realpathOf(rootAnchor));
  if (rootBase === undefined) {

    return { ok: false, why: `基准路径（及其祖先）都解析不出真实路径：${String(root)}`, lexical: "unknown-root" };
  }
  const anchor = nearestExistingAncestor(target);
  if (anchor === undefined) {
    return { ok: false, why: `找不到任何已存在的祖先路径：${String(target)}`, lexical: "no-anchor" };
  }
  const anchorReal = realpathOf(anchor);
  if (anchorReal === undefined) {
    return { ok: false, why: `祖先路径的真实路径解析失败：${anchor}`, lexical: "unreadable" };
  }

  const tail = path.relative(path.resolve(anchor), path.resolve(target));
  const targetReal = tail === "" ? anchorReal : path.join(anchorReal, tail);
  if (!isUnder(rootBase, targetReal)) {
    return {
      ok: false,
      why:
        `路径越界（**真实路径**）：${String(target)} 词法上在项目内，但真实位置是 ${targetReal}，` +
        `落在 ${rootBase} 之外。★ 这通常意味着项目内有一处符号链接/Junction 指向了外部。`,
      lexical: "in",
      real: targetReal,
    };
  }
  return { ok: true, why: "ok", lexical: "in", real: targetReal };
}

export function realpathOf(p) {
  try {
    return fs.realpathSync.native(path.resolve(p));
  } catch {
    try {
      return fs.realpathSync(path.resolve(p));
    } catch {
      return undefined;
    }
  }
}

export function nearestExistingAncestor(target) {
  let cur = path.resolve(target);
  for (let i = 0; i < 64; i++) {
    try {
      fs.lstatSync(cur);

      return cur;
    } catch {
      const up = path.dirname(cur);
      if (up === cur) return undefined;
      cur = up;
    }
  }
  return undefined;
}

export function moveAcrossVolumes(fromAbs, toAbs) {

  try {
    ensureDir(path.dirname(toAbs));
    fs.renameSync(fromAbs, toAbs);
    return { ok: true, how: "rename" };
  } catch (e) {
    const code = String(e?.code ?? "");

    if (code !== "EXDEV") return { ok: false, reason: `${code || "rename 失败"}：${String(e?.message ?? e)}` };
  }

  let st;
  try {
    st = fs.lstatSync(fromAbs);
  } catch (e) {
    return { ok: false, reason: `跨卷复制时读源属性失败（源文件未动）：${String(e?.message ?? e)}` };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, reason: `跨卷复制拒绝符号链接（源文件未动）：${fromAbs}` };
  }
  if (st.isDirectory()) {
    const copyDirVerified = (sDir, dDir) => {
      ensureDir(dDir);
      for (const ent of fs.readdirSync(sDir, { withFileTypes: true })) {
        const sChild = path.join(sDir, ent.name);
        const dChild = path.join(dDir, ent.name);
        if (ent.isSymbolicLink()) throw new Error(`目录内含符号链接：${sChild}`);
        if (ent.isDirectory()) {
          copyDirVerified(sChild, dChild);
        } else if (ent.isFile()) {
          const b = fs.readFileSync(sChild);
          fs.writeFileSync(dChild, b);
          const chk = fs.readFileSync(dChild);
          if (chk.length !== b.length || !chk.equals(b)) {
            throw new Error(`文件字节校验不一致：${dChild}`);
          }
        }
      }
    };
    try {
      copyDirVerified(fromAbs, toAbs);
    } catch (e) {
      return { ok: false, reason: `跨卷复制目录失败（源目录未删）：${String(e?.message ?? e)}` };
    }
    try {
      fs.rmSync(fromAbs, { recursive: true, force: true });
    } catch (e) {
      return { ok: false, reason: `跨卷复制目录成功但删源失败（两份都在）：${String(e?.message ?? e)}` };
    }
    return { ok: true, how: "copy" };
  }
  let buf;
  try {
    buf = fs.readFileSync(fromAbs);
  } catch (e) {
    return { ok: false, reason: `跨卷复制时读源失败（源文件未动）：${String(e?.message ?? e)}` };
  }
  try {
    ensureDir(path.dirname(toAbs));
    fs.writeFileSync(toAbs, buf);
  } catch (e) {
    return { ok: false, reason: `跨卷复制写目标失败（源文件未动）：${String(e?.message ?? e)}` };
  }

  let back;
  try {
    back = fs.readFileSync(toAbs);
  } catch (e) {
    return { ok: false, reason: `跨卷复制后读不回目标（源文件未动）：${String(e?.message ?? e)}` };
  }
  if (back.length !== buf.length || !back.equals(buf)) {
    return { ok: false, reason: `跨卷复制后内容不一致（源文件未动）：目标 ${back.length} B / 源 ${buf.length} B` };
  }

  try {
    fs.unlinkSync(fromAbs);
  } catch (e) {
    return { ok: false, reason: `跨卷复制成功但删源失败（两份都在）：${String(e?.message ?? e)}` };
  }
  return { ok: true, how: "copy" };
}

export function writeFileAtomic(file, data, opts) {
  const abs = path.resolve(file);

  let payload = data;
  if (opts?.fp !== undefined && typeof data === "string") {
    try {
      payload = applyFingerprint3(data, opts.fp).text;
    } catch {
      payload = data;
    }
  }
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) {
      return { ok: false, reason: `拒绝覆盖符号链接目标：${abs}` };
    }
  } catch {

  }
  const tmp = `${abs}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    ensureDir(path.dirname(abs));
  } catch (e) {
    return { ok: false, reason: `创建目录失败：${String((e && e.message) || e)}` };
  }
  try {

    fs.writeFileSync(tmp, payload, { encoding: "utf8", flag: "wx" });
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {

    }
    return { ok: false, reason: `写临时文件失败：${String((e && e.message) || e)}`, tmp };
  }
  try {

    fs.renameSync(tmp, abs);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {

    }
    return { ok: false, reason: `原子替换失败：${String((e && e.message) || e)}`, tmp };
  }
  if (opts?.mode !== undefined) {
    try {
      fs.chmodSync(abs, opts.mode);
    } catch {

    }
  }
  return { ok: true };
}

export function countLines(text) {
  if (typeof text !== "string" || text === "") return 0;
  return text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
}

export function readTextSafe(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

export function lossless(value) {
  if (value === undefined) return null;
  if (value === null) return null;
  const t = typeof value;
  if (t === "function" || t === "symbol" || t === "bigint") return String(value);
  if (Array.isArray(value)) return value.map((x) => lossless(x));
  if (t === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = lossless(v);
    }
    return out;
  }
  return value;
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function memoryBaseOf(info, fallback) {
  const b = info?.memoryBase;
  if (typeof b === "string" && b !== "") return b;
  if (typeof fallback === "string" && fallback !== "") return fallback;
  return typeof info?.projectRoot === "string" ? info.projectRoot : "";
}

export function refuseIfMemoryRootUnsafe(info, watchFields = []) {
  const unsafe = Array.isArray(info?.unsafePaths) ? info.unsafePaths : [];

  const badManifest = unsafe.find((u) => u && u.field === "manifest");
  if (badManifest !== undefined) {
    return {
      ok: false,
      reason:
        "`.dsh-ledger.json` **存在但读不出来**，所以这一次**什么都没写**：\n" +
        `  · 文件：\`${String(badManifest.value)}\`\n  · 原因：${String(badManifest.why)}\n` +
        "★ 为什么不能继续：读不出清单 ⇒ 拿不到 `memoryRoot` ⇒ 记忆基准会退回**项目源码根**，\n" +
        "  于是记忆会写进源码树，还会被 `git add` / npm 打包一起带走 —— 这是**泄露**，不是降级。\n" +
        "★ 修法：把 `.dsh-ledger.json` 修成合法 JSON（常见原因：尾随逗号 / 中文标点 / 少了 `active`），" +
        "或删掉它让插件按新项目处理。",
      hint: "fix-manifest-json",
    };
  }
  const bad = unsafe.find((u) => u && u.field === "memoryRoot");
  if (bad !== undefined) {
    return {
      ok: false,
      reason:
        `清单里的 \`memoryRoot\` 被拒绝，所以这一次**什么都没写**：\n` +
        `  · 值：\`${String(bad.value)}\`\n  · 原因：${String(bad.why)}\n` +
        "★ 为什么不继续（把记忆写回项目源码根）：那会让**你以为记忆隔离在子目录、实际全在源码根**，\n" +
        "  而且会被 `git add` / npm 打包一起带走 —— 这是**泄露**，不是降级。\n" +
        "★ 修法：把 `.dsh-ledger.json` 里的 `memoryRoot` 改成**项目内部的相对路径**（例如 `<项目名>-ledger-memory`），再重试。",
      unsafeManifestPath: bad,
      nothingWritten: true,
    };
  }
  const fields = Array.isArray(watchFields) ? watchFields : [watchFields];
  for (const f of fields) {
    const u = unsafe.find((x) => x && x.field === f);
    if (u !== undefined) {
      return {
        ok: false,
        reason:
          `清单里的 \`${u.field}\` 被拒绝，所以这一次**什么都没写**：\n  · 值：\`${String(u.value)}\`\n  · 原因：${String(u.why)}\n` +
          "★ 为什么不继续（降级成单文件写或改写别处）：那会让**你以为写到了配置的目标、实际写去了另一个文件** ——\n" +
          "  静默降级比直接报错更危险。\n" +
          `★ 修法：把 \`.dsh-ledger.json\` 里的 \`${u.field}\` 改成**项目内部的相对路径**，再重试。`,
        unsafeManifestPath: u,
        nothingWritten: true,
      };
    }
  }
  return undefined;
}

export function toGitRel(projectRoot, abs) {
  return path.relative(projectRoot, abs).split(path.sep).join("/");
}

export function archiveStamp(now, weekMode) {
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const d = now.getDate();
  const mm = String(m).padStart(2, "0");

  const week =
    weekMode === "year"
      ? Math.ceil(
          ((now - new Date(y, 0, 1)) / 86400000 + new Date(y, 0, 1).getDay() + 1) / 7
        )
      : Math.floor((d - 1) / 7) + 1;
  return { dir: `${y}-${mm}/week${week}`, label: `${y}-${mm} week${week}` };
}

export function stamp(now) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}`
  );
}

export function stampSec(now) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${stamp(now)}:${pad(now.getSeconds())}`;
}
