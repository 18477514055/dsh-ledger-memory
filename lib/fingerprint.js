import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { isAbsoluteAnywhere, isUnderReal } from "./base.js";
import { MANIFEST_REL_CANDIDATES, MANIFEST_REL_LEGACY } from "./daemon-bridge.js";

export const FP_VERSION = 1;

export const FP_MARK = "<!-- dsh-ledger-fp:";

const FP_RE =
  /<!--\s*(?:dsh-ledger-fp|ledger-memory-fp):\s*v=(\d+)\s+kind=([a-z][a-z0-9_-]*)\s+project=([0-9a-f]{16})\s+key=(\S+?)\s+check=([0-9a-f]{8})\s+seal=([0-9a-f]{8})\s*-->/;

const FP_RE_LEGACY =
  /<!--\s*(?:dsh-ledger-fp|ledger-memory-fp):\s*v=(\d+)\s+kind=([a-z][a-z0-9_-]*)\s+project=([0-9a-f]{16})\s+key=(\S+?)\s+sha8=([0-9a-f]{8})\s*-->/;

export function newProjectId() {
  return crypto.randomBytes(8).toString("hex");
}

export function sha8Of(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 8);
}

export function identityCheck(v, kind, project, key) {
  return sha8Of(`${v}|${kind}|${project}|${key}`);
}

const KIND_RE = /^[a-z][a-z0-9_-]*$/;
const PROJ_RE = /^[0-9a-f]{16}$/;
const SHA8_RE = /^[0-9a-f]{8}$/;

export function encodeKey(raw) {
  let s = String(raw ?? "");
  s = s.replace(/%/g, "%25");
  s = s.replace(/ /g, "%20").replace(/</g, "%3C").replace(/>/g, "%3E");
  s = s.replace(/[\u0000-\u001f\u007f]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
  return s;
}
export function decodeKey(enc) {
  return String(enc ?? "").replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function keyIsSafe(key) {
  return typeof key === "string" && key !== "" && !/[\s<>]|-->|[\u0000-\u001f\u007f]/.test(key);
}

export function renderFingerprintLine(f) {
  const v = Number.isFinite(f?.v) ? f.v : FP_VERSION;
  const kind = String(f?.kind ?? "");
  const project = String(f?.project ?? "");
  const key = String(f?.key ?? "-") || "-";
  if (!KIND_RE.test(kind)) throw new Error(`指纹 kind 非法: ${kind}`);
  if (!PROJ_RE.test(project)) throw new Error(`指纹 project 非法: ${project}`);
  if (!keyIsSafe(key)) throw new Error(`指纹 key 非法（含空白/尖括号/控制字符）: ${key}`);
  const check = identityCheck(v, kind, project, key);
  const seal = SHA8_RE.test(String(f?.seal ?? "")) ? String(f.seal) : sha8Of("");
  const tag = f?.brand === "v4" ? "ledger-memory-fp" : "dsh-ledger-fp";
  return `<!-- ${tag}: v=${v} kind=${kind} project=${project} key=${key} check=${check} seal=${seal} -->`;
}

export function isFingerprintLine(line) {
  return typeof line === "string" && (line.includes(FP_MARK) || line.includes("<!-- ledger-memory-fp:"));
}

export function isFingerprintLinkLine(line) {
  if (typeof line !== "string") return false;
  return /^\s*\[(?:dsh-fp-link|ledger-fp-link)\]:\s*(?:dsh-ledger-fp|ledger-memory-fp)\s/.test(line);
}

const INLINE_KEY = "([^\\s<>]+?)";
const INLINE_RE = new RegExp(`<!--(?:dsh-id|ledger-id):([0-9a-f]{16}):${INLINE_KEY}-->`);
const INLINE_MARK = "<!--dsh-id:";
export function isInlineBeaconIn(line) {
  return typeof line === "string" && (line.includes(INLINE_MARK) || line.includes("<!--ledger-id:"));
}

export function parseFingerprint(text, headLines = 8) {
  if (typeof text !== "string" || text === "") return { ok: false, reason: "空文本" };
  const lines = text.split("\n", headLines);

  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(FP_RE);
    if (m !== null) {
      const fp = {
        v: Number(m[1]),
        kind: m[2],
        project: m[3],
        key: m[4],
        check: m[5],
        seal: m[6],
        legacy: false,
      };
      const want = identityCheck(fp.v, fp.kind, fp.project, fp.key);
      const checkOk = want === fp.check;
      return {
        ok: true,
        fp,
        checkOk,
        line: i,
        raw: m[0],
        ...(checkOk ? {} : { warning: `身份自证位不符（存 ${fp.check}，实算 ${want}）⇒ 指纹被改坏过` }),
      };
    }

    const lm = lines[i].match(FP_RE_LEGACY);
    if (lm !== null) {
      const fp = {
        v: Number(lm[1]),
        kind: lm[2],
        project: lm[3],
        key: lm[4],
        check: null,
        seal: lm[5],
        legacy: true,
      };
      return {
        ok: true,
        fp,
        checkOk: true,
        line: i,
        raw: lm[0],
        warning: "旧格式指纹（无 check 位），建议重写升级",
      };
    }
  }
  return { ok: false, reason: "头部无指纹" };
}

export function applyFingerprint(text, id, opts = {}) {
  const src = typeof text === "string" ? text : "";
  const strip = opts.strip === true;

  const hasBom = src.startsWith("\uFEFF");
  const bodyIn = hasBom ? src.slice(1) : src;

  const lines = bodyIn.split("\n");
  const kept = [];
  let removed = 0;
  for (const line of lines) {
    if (isFingerprintLine(line)) {
      removed += 1;
      continue;
    }
    kept.push(line);
  }
  const body = kept.join("\n");

  if (strip) return { text: hasBom ? `\uFEFF${body}` : body, removed, added: false };

  const seal = sha8Of(body);
  const line = renderFingerprintLine({
    kind: id?.kind,
    project: id?.project,
    key: id?.key,
    seal,
  });

  const out = `${line}\n${body}`;
  return { text: hasBom ? `\uFEFF${out}` : out, removed, added: true };
}

export function verifySeal(text, parsed) {
  const p =
    parsed !== undefined
      ? parsed
      : (() => {
          const r3 = readFingerprint3(text);
          return r3.ok === true ? r3 : parseFingerprint(text);
        })();
  if (p?.ok !== true) return { ok: false, reason: "无指纹可校验" };
  const wantSeal = p?.fp?.seal ?? p?.seal;
  if (typeof wantSeal !== "string" || wantSeal === "") {
    return { ok: false, reason: "无内容校验位（可能是旧格式或仅剩行内信标）" };
  }
  const isLegacySingle =
    (p?.fp !== undefined && !Array.isArray(p?.sources)) ||
    (Array.isArray(p?.sources) && p.sources.length === 1 && p.sources[0] === "legacy");
  if (Array.isArray(p?.seals) && p.seals.length >= 2) {
    for (const sItem of p.seals) {
      if (sItem.seal !== wantSeal) {
        return {
          ok: false,
          reason: `多载体内容校验位不一致（${p.seals.map((x) => `${x.src}:${x.seal}`).join(" vs ")}）⇒ 正文或载体被部分改过`,
        };
      }
    }
  }
  let stripped;
  if (isLegacySingle) {
    stripped = applyFingerprint(text, undefined, { strip: true }).text;
  } else {
    stripped = applyFingerprint3(text, undefined, { strip: true, forSeal: true }).text;
  }
  const body = stripped.startsWith("\uFEFF") ? stripped.slice(1) : stripped;
  const want = sha8Of(body);
  if (want !== wantSeal) {
    return { ok: false, reason: `内容校验位不符（存 ${wantSeal}，实 ${want}）⇒ 正文被改过` };
  }
  return { ok: true };
}

function fpPayload(v, kind, project, key, check, seal) {
  return `v=${v} kind=${kind} project=${project} key=${key} check=${check} seal=${seal}`;
}

const PAYLOAD_RE =
  /v=(\d+)\s+kind=([a-z][a-z0-9_-]*)\s+project=([0-9a-f]{16})\s+key=(\S+?)\s+check=([0-9a-f]{8})\s+seal=([0-9a-f]{8})/;

function parsePayload(s) {
  const m = PAYLOAD_RE.exec(s ?? "");
  if (m === null) return null;
  return { v: Number(m[1]), kind: m[2], project: m[3], key: m[4], check: m[5], seal: m[6] };
}

export function applyFingerprint3(text, id, opts = {}) {
  const src = typeof text === "string" ? text : "";
  const strip = opts.strip === true;
  const hasBom = src.startsWith("\uFEFF");
  let s = (hasBom ? src.slice(1) : src).replace(/\r\n/g, "\n");

  let removed = 0;

  const fmM = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(s);
  let fmInner = "";
  if (fmM !== null && fmM[1].split("\n").some((l) => { const t = l.trimStart(); return t.startsWith("dsh-fp-front:") || t.startsWith("ledger-fp-front:"); })) {
    fmInner = fmM[1];
    s = s.slice(fmM[0].length);
    removed += 1;
  }

  {
    const rawLines = s.split("\n");
    const fencedSet = computeFencedLineSetForFp(rawLines);
    const keptLines = [];
    const inlineWithSp = new RegExp(`[ \\t]?${INLINE_RE.source}`, "g");
    for (let idx = 0; idx < rawLines.length; idx += 1) {
      const l = rawLines[idx];
      if (fencedSet.has(idx)) {
        if (/^\s*(`{3,}|~{3,})/.test(l)) {
          keptLines.push(
            l.replace(inlineWithSp, () => {
              removed += 1;
              return "";
            }),
          );
        } else {
          keptLines.push(l);
        }
        continue;
      }
      if (/^\[(?:dsh-fp-link|ledger-fp-link)\]:.*$/.test(l)) {
        removed += 1;
        continue;
      }
      if (/^\s*<!--\s*(?:dsh-ledger-fp|ledger-memory-fp):[\s\S]*?-->\s*$/.test(l)) {
        removed += 1;
        continue;
      }

      let nextL = l.replace(inlineWithSp, () => {
        removed += 1;
        return "";
      });
      keptLines.push(nextL);
    }
    s = keptLines.join("\n");
  }

  s = s.replace(/^\n+/, "").replace(/\s+$/, "");

  if (strip) {
    if (opts.forSeal === true) return { text: s, removed, added: false };

    const keep = fmInner.split("\n").filter((l) => { const t = l.trimStart(); return l.trim() !== "" && !t.startsWith("dsh-fp-front:") && !t.startsWith("ledger-fp-front:"); });
    const head = keep.length > 0 ? `---\n${keep.join("\n")}\n---\n` : "";
    const out = `${head}${s}`;
    return { text: hasBom ? `\uFEFF${out}` : out, removed, added: false };
  }

  const v = Number.isFinite(id?.v) ? id.v : FP_VERSION;
  const kind = String(id?.kind ?? "");
  const project = String(id?.project ?? "");
  const key = String(id?.key ?? "-") || "-";
  if (!KIND_RE.test(kind)) throw new Error(`指纹 kind 非法: ${kind}`);
  if (!PROJ_RE.test(project)) throw new Error(`指纹 project 非法: ${project}`);
  if (!keyIsSafe(key)) throw new Error(`指纹 key 非法（含空白/尖括号/控制字符）: ${key}`);
  const check = identityCheck(v, kind, project, key);
  const seal = sha8Of(s);
  const isV4Brand = opts.brand === "v4";
  const inlineTag = isV4Brand ? "ledger-id" : "dsh-id";
  const frontKey = isV4Brand ? "ledger-fp-front" : "dsh-fp-front";
  const linkKey = isV4Brand ? "ledger-fp-link" : "dsh-fp-link";
  const linkTag = isV4Brand ? "ledger-memory-fp" : "dsh-ledger-fp";
  const payload = fpPayload(v, kind, project, key, check, seal);

  const lines = s.split("\n");
  const bodyFencedSet = computeFencedLineSetForFp(lines);
  let placed = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === "" || bodyFencedSet.has(i)) continue;

    const mTrail = /[ \t]*$/.exec(lines[i]);
    const trail = mTrail === null ? "" : mTrail[0];
    const content = lines[i].slice(0, lines[i].length - trail.length);
    lines[i] = `${content} <!--${inlineTag}:${project}:${key}-->${trail}`;
    placed = true;
    break;
  }
  if (!placed) {
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].trim() === "") continue;
      const mTrail = /[ \t]*$/.exec(lines[i]);
      const trail = mTrail === null ? "" : mTrail[0];
      const content = lines[i].slice(0, lines[i].length - trail.length);
      lines[i] = `${content} <!--${inlineTag}:${project}:${key}-->${trail}`;
      placed = true;
      break;
    }
  }
  let body = lines.join("\n");
  if (!placed) body = `<!--${inlineTag}:${project}:${key}-->`;

  const keep = fmInner.split("\n").filter((l) => { const t = l.trimStart(); return l.trim() !== "" && !t.startsWith("dsh-fp-front:") && !t.startsWith("ledger-fp-front:"); });
  const fmLines = [...keep, `${frontKey}: ${payload}`];
  const out = `---\n${fmLines.join("\n")}\n---\n${body}\n\n[${linkKey}]: ${linkTag} ${payload}\n`;
  return { text: hasBom ? `\uFEFF${out}` : out, removed, added: true };
}

function computeFencedLineSetForFp(lines) {
  let bodyEnd = lines.length;
  while (bodyEnd > 0) {
    const tail = lines[bodyEnd - 1];
    if (tail.trim() === "" || /^\[(?:dsh-fp-link|ledger-fp-link)\]:\s*(?:dsh-ledger-fp|ledger-memory-fp)\b/.test(tail)) {
      bodyEnd -= 1;
    } else {
      break;
    }
  }
  const fenced = new Set();
  let openFence = null;
  for (let i = 0; i < bodyEnd; i += 1) {
    const l = lines[i];
    if (openFence === null) {
      const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(l);
      if (m !== null && (m[1][0] !== "`" || !m[2].includes("`"))) {
        openFence = { ch: m[1][0], len: m[1].length };
        fenced.add(i);
      }
    } else {
      fenced.add(i);
      const closeRe = new RegExp(`^\\s*${openFence.ch}{${openFence.len},}\\s*$`);
      if (closeRe.test(l)) {
        openFence = null;
      }
    }
  }
  return fenced;
}

function stripFencedCodeForFp(s) {
  const lines = s.split("\n");
  const fencedSet = computeFencedLineSetForFp(lines);
  const inlineOnlyRe = new RegExp(INLINE_RE.source);
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    if (fencedSet.has(i)) {
      const mInl = /^\s*(`{3,}|~{3,})/.test(l) ? inlineOnlyRe.exec(l) : null;
      out.push(mInl !== null ? mInl[0] : "");
      continue;
    }
    const stripped = l.replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));
    out.push(stripped);
  }
  return out.join("\n");
}

export function readFingerprint3(text, opts = {}) {
  const t = (typeof text === "string" ? text : "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const found = [];
  const corrupt = [];

  const fmM = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(t);
  let afterFm = t;
  if (fmM !== null) {
    const line = fmM[1].split("\n").find((l) => { const s = l.trimStart(); return s.startsWith("dsh-fp-front:") || s.startsWith("ledger-fp-front:"); });
    if (line !== undefined) {
      const p = parsePayload(line.slice(line.indexOf(":") + 1));
      if (p !== null) found.push({ src: "frontmatter", id: p });
      else corrupt.push("frontmatter");
      afterFm = t.slice(fmM[0].length);
    }
  }
  const unfenced = stripFencedCodeForFp(afterFm);

  const lm = /^\[(?:dsh-fp-link|ledger-fp-link)\]:\s*(?:dsh-ledger-fp|ledger-memory-fp)(?:\s+(.*))?$/m.exec(unfenced);
  if (lm !== null) {
    const p = parsePayload(lm[1]);
    if (p !== null) found.push({ src: "link", id: p });
    else corrupt.push("link");
  }

  const im = INLINE_RE.exec(unfenced);
  if (im !== null) found.push({ src: "inline", id: { project: im[1], key: im[2] } });
  else if (unfenced.split("\n", 8).some((l) => (l.includes(INLINE_MARK) || l.includes("<!--ledger-id:")) && l.includes("-->"))) corrupt.push("inline");

  const om = FP_RE.exec(unfenced);
  if (om !== null) {
    found.push({ src: "legacy", id: { v: Number(om[1]), kind: om[2], project: om[3], key: om[4], check: om[5], seal: om[6] } });
  } else {
    const oml = FP_RE_LEGACY.exec(unfenced);
    if (oml !== null) {
      found.push({ src: "legacy", id: { v: Number(oml[1]), kind: oml[2], project: oml[3], key: oml[4], check: undefined, seal: oml[5] } });
    } else if (/<!--\s*(?:dsh-ledger-fp|ledger-memory-fp):[\s\S]*?-->/.test(unfenced)) {
      corrupt.push("legacy");
    }
  }

  if (corrupt.length > 0) {
    return {
      ok: false,
      reason: `载体格式损坏或身份自证位不符（${corrupt.join(" / ")}）⇒ 指纹被外部改坏，拒绝据此认身份`,
      corrupt,
      all: found,
    };
  }

  if (found.length === 0) return { ok: false, reason: "三处载体都没有" };

  const full = found.filter((x) => x.id.kind !== undefined);
  if (full.length >= 2) {
    const ref = full[0].id;
    for (const x of full.slice(1)) {
      if (x.id.kind !== ref.kind || x.id.project !== ref.project || x.id.key !== ref.key) {
        return {
          ok: false,
          reason: `多载体身份不一致（${full.map((y) => `${y.src}:${y.id.kind}/${y.id.key}`).join(" vs ")}）`,
          all: found,
        };
      }
    }
  }

  const inl = found.find((x) => x.src === "inline");
  const ref = full[0]?.id;
  if (inl !== undefined && ref !== undefined && (inl.id.project !== ref.project || inl.id.key !== ref.key)) {
    return {
      ok: false,
      reason: `行内信标与其它载体不一致（inline:${inl.id.key} vs ${ref.kind}/${ref.key}）`,
      all: found,
    };
  }

  if (opts?.verifyCheck !== false) for (const x of found) {
    if (typeof x.id.check !== "string") continue;
    const want = identityCheck(x.id.v, x.id.kind, x.id.project, x.id.key);
    if (want !== x.id.check) {
      return {
        ok: false,
        reason:
          `身份自证位不符（${x.src} 存 ${x.id.check}，实算 ${want}）` +
          `⇒ 指纹被外部改过，拒绝据此认身份`,
        all: found,
      };
    }
  }

  return {
    ok: true,
    id: ref ?? inl.id,
    sources: found.map((x) => x.src),
    seal: ref?.seal,
    seals: full.map((x) => ({ src: x.src, seal: x.id.seal })).filter((x) => typeof x.seal === "string"),
  };
}

export function scanFingerprints(rootAbs, opts = {}) {
  if (typeof rootAbs !== "string" || rootAbs.trim() === "") {
    return { byKind: new Map(), byProject: new Map(), bad: [], scanned: 0, unreadable: 0, truncated: false };
  }
  const maxFiles = Number.isFinite(opts.maxFiles) ? opts.maxFiles : 5000;
  const maxDepth = Number.isFinite(opts.maxDepth) ? opts.maxDepth : 4;
  const verifyCheck = opts.verifyCheck !== false;
  const onlyProject = typeof opts.project === "string" && opts.project !== "" ? opts.project : undefined;

  const byKind = new Map();
  const byProject = new Map();
  const bad = [];
  let scanned = 0;
  let unreadable = 0;
  let truncated = false;

  const walk = (dirAbs, depth) => {
    if (truncated) return;
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      unreadable += 1;
      return;
    }
    for (const e of entries) {
      if (truncated) return;
      const abs = path.join(dirAbs, e.name);

      if (e.isDirectory()) {
        if (e.name === "_backup") continue;
        walk(abs, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      if (!e.name.endsWith(".md")) continue;
      if (scanned >= maxFiles) {
        truncated = true;
        return;
      }
      scanned += 1;
      let text;
      try {
        text = fs.readFileSync(abs, "utf8");
      } catch {
        unreadable += 1;
        continue;
      }
      const rel = path.relative(rootAbs, abs).split(path.sep).join("/");
      const p3 = readFingerprint3(text);
      if (p3.ok === true) {
        if (onlyProject !== undefined && p3.id.project !== onlyProject) continue;
        byProject.set(p3.id.project, (byProject.get(p3.id.project) ?? 0) + 1);
        const kindKey = p3.id.kind ?? "*";
        const isLeg = Array.isArray(p3.sources) && p3.sources.length === 1 && p3.sources[0] === "legacy";
        const item3 = { rel, abs, key: p3.id.key, seal: p3.seal, legacy: isLeg };
        if (!byKind.has(kindKey)) byKind.set(kindKey, []);
        byKind.get(kindKey).push(item3);
        continue;
      }
      if (
        String(p3.reason).includes("不一致") ||
        String(p3.reason).includes("损坏") ||
        (verifyCheck && String(p3.reason).includes("自证位"))
      ) {
        bad.push({ rel, reason: p3.reason });
        continue;
      }
      const p = parseFingerprint(text);
      if (p.ok !== true) continue;
      if (verifyCheck && p.checkOk !== true) {
        bad.push({ rel, reason: p.warning });
        continue;
      }
      if (onlyProject !== undefined && p.fp.project !== onlyProject) continue;
      byProject.set(p.fp.project, (byProject.get(p.fp.project) ?? 0) + 1);
      const item = { rel, abs, key: p.fp.key, seal: p.fp.seal, legacy: p.fp.legacy };
      if (!byKind.has(p.fp.kind)) byKind.set(p.fp.kind, []);
      byKind.get(p.fp.kind).push(item);
    }
  };

  walk(rootAbs, 0);
  return { byKind, byProject, bad, scanned, unreadable, truncated };
}

export function resolveByIdentity(rootAbs, want) {
  const name = typeof want?.name === "string" ? want.name : "";
  const kind = typeof want?.kind === "string" ? want.kind : "";
  const project = typeof want?.project === "string" ? want.project : "";
  const wantKey = typeof want?.key === "string" ? want.key : "";
  const keyMatches = (got, expected) =>
    expected === "" || got === expected || decodeKey(got) === expected || got === encodeKey(expected);

  if (name !== "") {
    if (isAbsoluteAnywhere(name)) {
      return { ok: false, reason: `名字必须是相对路径：${name}`, unsafePath: true };
    }
    const abs = path.resolve(rootAbs, name);
    if (!isUnderReal(rootAbs, abs).ok) {
      return { ok: false, reason: `名字逃出项目根：${name}`, unsafePath: true };
    }
    if (fs.existsSync(abs)) {
      let text;
      try {
        text = fs.readFileSync(abs, "utf8");
      } catch {
        return { ok: false, reason: `文件存在但读不出：${name}` };
      }

      const p3 = readFingerprint3(text);
      if (p3.ok === true) {
        if (p3.id.kind !== undefined && p3.id.kind !== kind) {
          return {
            ok: false,
            reason:
              `名字命中了 \`${name}\`，但指纹说自己是 kind=${p3.id.kind}，而我们要 kind=${kind} ` +
              `⇒ **拒绝按名字认它**`,
          };
        }
        if (project !== "" && p3.id.project !== project) {
          return {
            ok: false,
            reason:
              `\`${name}\` 的 project=${p3.id.project}，与清单的 ${project} 不符 ` +
              `⇒ 这不是本项目的文件（可能被别的项目的同名文件覆盖了）`,
          };
        }
        if (
          !keyMatches(p3.id.key, wantKey) ||
          (p3.id.kind === undefined && wantKey === "" && p3.id.key !== undefined && p3.id.key !== "" && p3.id.key !== "-")
        ) {
          return {
            ok: false,
            reason:
              `名字命中了 \`${name}\`，但指纹说自己是 key=${p3.id.key}，而我们要 key=${wantKey || "-"} ` +
              `⇒ **拒绝按名字认它**（可能被同项目的其它卡片覆盖了）`,
          };
        }
        return { ok: true, abs, how: "name", rel: name };
      }
      if (
        p3.ok !== true &&
        (String(p3.reason).includes("不一致") || String(p3.reason).includes("损坏") || String(p3.reason).includes("自证位"))
      ) {

        return { ok: false, reason: `\`${name}\` ${p3.reason}` };
      }
      const p = parseFingerprint(text);

      if (p.ok !== true) return { ok: true, abs, how: "name", rel: name, note: "无指纹（老文件，按名字认）" };
      if (p.checkOk !== true) {
        return { ok: false, reason: `\`${name}\` 的指纹自证位不符 ⇒ 指纹被改坏过，拒绝据此认它` };
      }
      if (p.fp.kind !== kind) {
        return {
          ok: false,
          reason:
            `名字命中了 \`${name}\`，但指纹说自己是 kind=${p.fp.kind}，而我们要 kind=${kind} ` +
            `⇒ **拒绝按名字认它**`,
        };
      }
      if (project !== "" && p.fp.project !== project) {
        return {
          ok: false,
          reason:
            `\`${name}\` 的 project=${p.fp.project}，与清单的 ${project} 不符 ` +
            `⇒ 这不是本项目的文件（可能被别的项目的同名文件覆盖了）`,
        };
      }
      if (!keyMatches(p.fp.key, wantKey)) {
        return {
          ok: false,
          reason:
            `名字命中了 \`${name}\`，但指纹说自己是 key=${p.fp.key}，而我们要 key=${wantKey} ` +
            `⇒ **拒绝按名字认它**（可能被同项目的其它卡片覆盖了）`,
        };
      }
      return { ok: true, abs, how: "name", rel: name };
    }
  }

  if (want?.scan === false) return { ok: false, reason: `\`${name}\` 不存在（已禁止扫描）` };
  const scan = scanBlind(rootAbs, { project });
  const hits = scan.byKind.get(kind) ?? [];
  if (hits.length === 1 && keyMatches(hits[0].key, wantKey)) {
    return {
      ok: true,
      abs: hits[0].abs,
      how: "fp",
      rel: hits[0].rel,
      note: `清单写的是 \`${name}\`，按名字找不到；**按指纹找到它在 \`${hits[0].rel}\`**（文件被改过名）`,
    };
  }
  if (hits.length >= 1) {
    if (wantKey !== "") {
      const exact = hits.filter((h) => keyMatches(h.key, wantKey));
      if (exact.length === 1) {
        return {
          ok: true,
          abs: exact[0].abs,
          how: "fp",
          rel: exact[0].rel,
          note: `按指纹 kind=${kind}+key=${wantKey} 找到 \`${exact[0].rel}\`（文件被改过名）`,
        };
      }
      if (exact.length > 1) {
        return {
          ok: false,
          reason:
            `按指纹找到 **${exact.length} 个** kind=${kind}+key=${wantKey} 的文件 ⇒ 身份不唯一，不敢替你选：` +
            exact.map((h) => `\`${h.rel}\``).join("、"),
          candidates: exact.map((h) => h.rel),
        };
      }
    } else {
      return {
        ok: false,
        reason:
          `按指纹找到 **${hits.length} 个** kind=${kind} 的文件 ⇒ 身份不唯一，不敢替你选：` +
          hits.map((h) => `\`${h.rel}\``).join("、"),
        candidates: hits.map((h) => h.rel),
      };
    }
  }

  if (wantKey !== "") {
    const inlineHits = (scan.byKind.get("*") ?? []).filter((h) => keyMatches(h.key, wantKey));
    if (inlineHits.length === 1) {
      return {
        ok: true,
        abs: inlineHits[0].abs,
        how: "fp",
        rel: inlineHits[0].rel,
        note: `按行内信标 key=${wantKey} 找到 \`${inlineHits[0].rel}\`（文件被改过名且仅剩行内信标）`,
      };
    }
    if (inlineHits.length > 1) {
      return {
        ok: false,
        reason:
          `按行内信标找到 **${inlineHits.length} 个** key=${wantKey} 的文件 ⇒ 身份不唯一，不敢替你选：` +
          inlineHits.map((h) => `\`${h.rel}\``).join("、"),
        candidates: inlineHits.map((h) => h.rel),
      };
    }
  }

  const others = [...scan.byKind.keys()].filter((k) => k !== kind);
  return {
    ok: false,
    reason:
      `\`${name}\` 按名字找不到，按指纹也没有 kind=${kind} 的文件` +
      (scan.scanned === 0
        ? "；而且**一个带指纹的文件都没扫到**（可能是老项目，还没铺指纹）"
        : `（扫了 ${scan.scanned} 个文件${scan.truncated ? "，已达上限" : ""}` +
          (scan.bad.length > 0 ? `，另有 ${scan.bad.length} 个指纹被改坏` : "") + "）") +
      (others.length > 0 ? `。扫到的其它 kind：${others.join(", ")}` : ""),
  };
}

export function locateProjectRoots(startAbs, projectId, opts = {}) {
  if (typeof startAbs !== "string" || startAbs.trim() === "") return { roots: [], scanned: 0, truncated: false };
  const upLevels = Number.isFinite(opts.upLevels) ? opts.upLevels : 2;
  const maxFiles = Number.isFinite(opts.maxFiles) ? opts.maxFiles : 20000;
  const maxDepth = Number.isFinite(opts.maxDepth) ? opts.maxDepth : 3;
  if (!PROJ_RE.test(String(projectId ?? ""))) return { roots: [], scanned: 0, truncated: false };

  const starts = [];
  let cur = path.resolve(startAbs);
  for (let i = 0; i <= upLevels; i += 1) {
    starts.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  const perDir = new Map();
  const visited = new Set();
  let scanned = 0;
  let truncated = false;

  const walk = (dirAbs, depth) => {
    if (visited.has(dirAbs)) return;
    visited.add(dirAbs);
    if (truncated) return;
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (truncated) return;
      const abs = path.join(dirAbs, e.name);
      if (e.isDirectory()) {

        if (["node_modules", ".git", ".dsh", "dist", "build", "_backup"].includes(e.name)) continue;
        walk(abs, depth + 1);
        continue;
      }
      if (!e.isFile() || !e.name.endsWith(".md")) continue;
      if (scanned >= maxFiles) { truncated = true; return; }
      scanned += 1;
      let text;
      try {
        text = fs.readFileSync(abs, "utf8");
      } catch {
        continue;
      }
      const p3 = readFingerprint3(text);
      if (p3.ok === true) {
        if (p3.id.project === projectId) perDir.set(dirAbs, (perDir.get(dirAbs) ?? 0) + 1);
        continue;
      }
      if (String(p3.reason).includes("不一致") || String(p3.reason).includes("自证位")) continue;
      const p = parseFingerprint(text, 3);
      if (p.ok !== true || p.checkOk !== true) continue;
      if (p.fp.project !== projectId) continue;
      perDir.set(dirAbs, (perDir.get(dirAbs) ?? 0) + 1);
    }
  };

  for (const s of starts) walk(s, 0);

  const roots = [...perDir.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([abs, hits]) => ({ abs, hits }));
  return { roots, scanned, truncated };
}

export function scanBlind(rootAbs, opts = {}) {
  if (typeof rootAbs !== "string" || rootAbs.trim() === "") {
    return {
      byKind: new Map(),
      byProject: new Map(),
      bad: [],
      scanned: 0,
      skippedBinary: 0,
      skippedBig: 0,
      unreadable: 0,
      truncated: false,
    };
  }
  const maxFiles = Number.isFinite(opts.maxFiles) ? opts.maxFiles : 60000;

  const maxDepth = Number.isFinite(opts.maxDepth) ? opts.maxDepth : 24;
  const verifyCheck = opts.verifyCheck !== false;
  const skipOverBytes = Number.isFinite(opts.skipOverBytes) ? opts.skipOverBytes : 8 * 1024 * 1024;
  const skipDirs = new Set(
    Array.isArray(opts.skipDirs) && opts.skipDirs.length > 0
      ? opts.skipDirs
      : ["node_modules", ".git", ".dsh", "dist", "build", ".cache", "__pycache__", ".venv", "_backup"],
  );
  const onlyProject = typeof opts.project === "string" && opts.project !== "" ? opts.project : undefined;

  const byKind = new Map();
  const byProject = new Map();
  const bad = [];
  let scanned = 0;
  let skippedBinary = 0;
  let skippedBig = 0;
  let unreadable = 0;
  let truncated = false;

  const walk = (dirAbs, depth) => {
    if (truncated || depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      unreadable += 1;
      return;
    }
    for (const e of entries) {
      if (truncated) return;
      const abs = path.join(dirAbs, e.name);

      if (e.isDirectory()) {
        if (skipDirs.has(e.name)) continue;
        walk(abs, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      if (scanned >= maxFiles) { truncated = true; return; }
      scanned += 1;

      let st;
      try {
        st = fs.statSync(abs);
      } catch {
        unreadable += 1;
        continue;
      }
      if (st.size > skipOverBytes) { skippedBig += 1; continue; }

      const headQuota = st.size > 4096 && st.size <= 5120 ? st.size : 4096;
      let head;
      try {
        head = readHead(abs, headQuota);
      } catch {
        unreadable += 1;
        continue;
      }

      if (head.includes(0)) { skippedBinary += 1; continue; }

      let text = head.toString("utf8");
      if (st.size > headQuota) {
        try {
          const tail = readTail(abs, st.size, 1024);
          if (!tail.includes(0)) {
            let tailStr = tail.toString("utf8");
            const nl = tailStr.indexOf("\n");
            if (nl >= 0) tailStr = tailStr.slice(nl + 1);
            text = `${text}\n${tailStr}`;
          }
        } catch {

        }
      }

      const p3 = readFingerprint3(text, { verifyCheck });
      const rel0 = path.relative(rootAbs, abs).split(path.sep).join("/");
      if (p3.ok === true) {
        if (onlyProject !== undefined && p3.id.project !== onlyProject) continue;
        byProject.set(p3.id.project, (byProject.get(p3.id.project) ?? 0) + 1);
        const kindKey = p3.id.kind ?? "*";
        const isLeg = Array.isArray(p3.sources) && p3.sources.length === 1 && p3.sources[0] === "legacy";
        const item = { rel: rel0, abs, key: p3.id.key, seal: p3.seal, legacy: isLeg };
        if (!byKind.has(kindKey)) byKind.set(kindKey, []);
        byKind.get(kindKey).push(item);
        continue;
      }
      if (
        String(p3.reason).includes("不一致") ||
        String(p3.reason).includes("损坏") ||
        (verifyCheck && String(p3.reason).includes("自证位"))
      ) {

        bad.push({ rel: rel0, reason: p3.reason });
        continue;
      }

      const p = parseFingerprint(text, 8);
      if (p.ok !== true) continue;
      if (verifyCheck && p.checkOk !== true) {
        bad.push({ rel: rel0, reason: p.warning });
        continue;
      }
      if (onlyProject !== undefined && p.fp.project !== onlyProject) continue;
      byProject.set(p.fp.project, (byProject.get(p.fp.project) ?? 0) + 1);
      const itemOld = { rel: rel0, abs, key: p.fp.key, seal: p.fp.seal, legacy: true };
      if (!byKind.has(p.fp.kind)) byKind.set(p.fp.kind, []);
      byKind.get(p.fp.kind).push(itemOld);
    }
  };

  walk(rootAbs, 0);
  return { byKind, byProject, bad, scanned, skippedBinary, skippedBig, unreadable, truncated };
}

export function readHead(abs, bytes = 4096) {
  const fd = fs.openSync(abs, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

function readTail(abs, totalSize, bytes = 1024) {
  const fd = fs.openSync(abs, "r");
  try {
    const len = Math.min(bytes, Math.max(0, totalSize));
    if (len <= 0) return Buffer.alloc(0);
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, totalSize - len);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

export function discoverProject(startAbs, opts = {}) {
  const scan = scanBlind(startAbs, opts);
  const ids = [...scan.byProject.keys()];

  if (ids.length === 0) {
    return {
      ok: false,
      reason:
        `在 \`${startAbs}\` 下盲扫了 ${scan.scanned} 个文件，` +
        `**没有找到任何带指纹的文件**（跳过二进制 ${scan.skippedBinary} · 超大 ${scan.skippedBig}` +
        `${scan.truncated ? " · 已达扫描上限" : ""}）` +
        ` ⇒ 要么还没铺指纹，要么指纹被清掉了`,
    };
  }

  if (ids.length > 1) {
    return {
      ok: false,
      reason: `盲扫发现 **${ids.length} 个不同项目**的指纹混在 \`${startAbs}\` 下 ⇒ 不敢替你选`,
      candidates: ids.map((id) => ({ project: id, files: scan.byProject.get(id) })),
    };
  }

  const project = ids[0];
  const kinds = {};
  for (const [k, arr] of scan.byKind.entries()) kinds[k] = arr.map((x) => x.rel);
  return { ok: true, project, kinds, files: scan.byProject.get(project) };
}

export function rebuildFromFingerprints(startAbs, opts = {}) {
  const scan = scanBlind(startAbs, opts);
  const ids = [...scan.byProject.keys()];

  if (ids.length === 0) {

    if (scan.bad.length > 0) {
      return {
        ok: false,
        reason:
          `盲扫 \`${startAbs}\` 扫了 ${scan.scanned} 个文件，` +
          `其中 ${scan.bad.length} 个的指纹自证位不符（被外部改过），已排除；` +
          `没有剩下可用的指纹文件`,
        bad: scan.bad,
      };
    }
    return { ok: false, reason: `盲扫 \`${startAbs}\` 未找到任何指纹文件（扫了 ${scan.scanned} 个）` };
  }
  if (ids.length > 1) {
    return {
      ok: false,
      reason: `发现 ${ids.length} 个项目混在一起 ⇒ 不替用户选`,
      candidates: ids.map((id) => ({ project: id, files: scan.byProject.get(id) })),
    };
  }

  const warnings = [];

  const SINGLETON = new Set(["active", "journal", "principles", "security"]);
  for (const k of SINGLETON) {
    const arr = scan.byKind.get(k) ?? [];
    if (arr.length > 1) {
      warnings.push(
        `kind=${k} 有 ${arr.length} 个文件（应为 1）⇒ 身份歧义：` +
          arr.map((x) => `\`${x.rel}\``).join("、"),
      );
    }
  }
  if (scan.bad.length > 0) {
    warnings.push(`${scan.bad.length} 个文件的指纹自证位不符（被改坏），已排除`);
  }
  if (scan.truncated) warnings.push("扫描达到文件数上限，可能还有未发现的文件");

  return { ok: true, project: ids[0], byKind: scan.byKind, warnings };
}

export function identityOfPath(info, absPath) {
  if (info === undefined || typeof info?.memoryBase !== "string" || absPath === undefined) return undefined;
  const base = path.resolve(info.memoryBase);
  const abs = path.resolve(absPath);
  const rel = path.relative(base, abs);

  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;

  const posix = rel.split(path.sep).join("/");
  const parts = posix.split("/");
  const baseName = parts[parts.length - 1];
  if (parts[0] === "_backup") return undefined;

  const singletons = [
    [info.active ?? info.activeRel, "active"],
    [info.journal ?? info.journalRel, "journal"],
    [info.principles ?? info.principlesRel, "principles"],
    [info.decisions ?? (info.decisionsDir ? undefined : info.decisionsRel), "decisions"],
    [info.lessons ?? (info.lessonsDir ? undefined : info.lessonsRel), "lessons"],
    [info.goals ?? (info.goalsDir ? undefined : info.goalsRel), "goals"],
    ["SECURITY.md", "security"],
  ];
  for (const [name, kind] of singletons) {
    if (typeof name === "string" && name !== "") {
      const normName = name.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
      if (posix === normName) return { kind, key: "-" };
    }
  }
  if (baseName.startsWith(".") || /^(INDEX|README|SECURITY)\.(md|markdown|txt)$/i.test(baseName)) return undefined;

  const cardDirs = [
    [info.decisionsDir, "decisions"],
    [info.lessonsDir, "lessons"],
    [info.goalsDir, "goals"],
  ];
  for (const [dirRel, kind] of cardDirs) {
    if (typeof dirRel !== "string" || dirRel === "") continue;
    const d = dirRel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").replace(/^(?:\.\/)+/, "");
    if (
      d !== "" &&
      posix === `${d}/${baseName}` &&
      /\.md$/i.test(baseName) &&
      !/^(INDEX|README|SECURITY)\.md$/i.test(baseName)
    ) {
      return { kind, key: encodeKey(baseName.slice(0, -3)) };
    }
  }

  const customDirs = [
    [info.archiveDir ?? info.archiveRel, "archive"],
    [info.logDir ?? info.logRel, "log"],
    [info.handoffDir ?? info.handoffRel, "handoff"],
  ];
  for (const [dirRel, kind] of customDirs) {
    if (typeof dirRel !== "string" || dirRel === "") continue;
    const d = dirRel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").replace(/^(?:\.\/)+/, "");
    if (d !== "" && (posix === d || posix.startsWith(`${d}/`))) {
      return { kind, key: encodeKey(posix) };
    }
  }
  const dirKinds = {
    "_stash": "stash",
    "_handoff": "handoff",
    "_ledger-archive": "archive",
    "_ledger-log": "log",
    "extensions": "extension",
  };
  for (const [d, kind] of Object.entries(dirKinds)) {
    if (parts[0] === d) {
      if (d === "extensions" && (posix === "extensions/registry.json" || /^(INDEX|README)\.(md|markdown|txt)$/i.test(baseName))) {
        return undefined;
      }
      return { kind, key: encodeKey(posix) };
    }
  }

  if (parts[0] === "_backup") return undefined;
  if (baseName.startsWith(".") || /^(INDEX|README|SECURITY)\.(md|markdown|txt)$/i.test(baseName)) return undefined;
  if (
    typeof info.projectRoot === "string" &&
    info.projectRoot !== "" &&
    (typeof info.memoryRoot !== "string" || info.memoryRoot.trim() === "") &&
    path.resolve(base) === path.resolve(info.projectRoot)
  ) {
    return undefined;
  }

  return { kind: "custom", key: encodeKey(posix) };
}

export function ensureProjectId(manifest) {
  const cur = manifest?.projectId;
  if (typeof cur === "string" && PROJ_RE.test(cur)) return { projectId: cur, isNew: false };
  return { projectId: newProjectId(), isNew: true };
}

const _projectIdCache = new Map();

export function projectOf(root) {
  if (typeof root !== "string" || root === "") return undefined;
  const rootAbs = path.resolve(root);
  const parentAbs = path.dirname(rootAbs);
  const candidates = [];
  for (const mfName of MANIFEST_REL_CANDIDATES) {
    candidates.push({ mf: path.join(rootAbs, mfName), mfName, checkParentMem: false });
    candidates.push({ mf: path.join(rootAbs, `${path.basename(rootAbs)}-ledger-memory`, mfName), mfName, checkParentMem: false });
    if (parentAbs !== rootAbs) {
      candidates.push({ mf: path.join(parentAbs, mfName), mfName, checkParentMem: true });
    }
  }
  for (const { mf, mfName, checkParentMem } of candidates) {
    let st;
    try {
      st = fs.statSync(mf);
    } catch {
      continue;
    }
    const cacheKey = `${rootAbs}::${mf}`;
    const hit = _projectIdCache.get(cacheKey);
    if (hit !== undefined && hit.mtimeMs === st.mtimeMs) {
      if (hit.id !== undefined) return hit.id;
      continue;
    }
    let id;
    try {
      const j = JSON.parse(fs.readFileSync(mf, "utf8"));
      if (checkParentMem) {
        const mr = typeof j?.memoryRoot === "string" ? j.memoryRoot.trim() : "";
        if (mr === "" || path.resolve(parentAbs, mr) !== rootAbs) {
          _projectIdCache.set(cacheKey, { mtimeMs: st.mtimeMs, id: undefined });
          continue;
        }
      }
      if (typeof j?.projectId === "string" && PROJ_RE.test(j.projectId)) id = j.projectId;
      if (id === undefined && !checkParentMem && typeof j?.memoryRoot === "string" && j.memoryRoot.trim() !== "") {
        const mirrorMf = path.join(rootAbs, j.memoryRoot.trim(), mfName || MANIFEST_REL_LEGACY);
        if (!candidates.some((c) => c.mf === mirrorMf)) {
          candidates.push({ mf: mirrorMf, mfName: mfName || MANIFEST_REL_LEGACY, checkParentMem: false });
        }
      }
    } catch {
      id = undefined;
    }
    _projectIdCache.set(cacheKey, { mtimeMs: st.mtimeMs, id });
    if (id !== undefined) return id;
  }
  return undefined;
}

export function clearProjectCache() {
  _projectIdCache.clear();
}

const STAMP_SAFE_EXTS = [".md", ".markdown", ".txt", ".text", ".log", ".rst", ".org", ".csv", ".tsv"];

export function stampDir(rootAbs, idOfRel, opts = {}) {
  const dryRun = opts.dryRun === true;
  const maxDepth = Number.isFinite(opts.maxDepth) ? opts.maxDepth : 24;
  const exts = Array.isArray(opts.exts) && opts.exts.length > 0 ? opts.exts : STAMP_SAFE_EXTS;
  const skipDirs = new Set(Array.isArray(opts.skipDirs) && opts.skipDirs.length > 0 ? opts.skipDirs : ["node_modules", ".git", ".dsh", "_backup"]);
  const updated = [];
  const skipped = [];
  const failed = [];

  const walk = (dirAbs, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const abs = path.join(dirAbs, e.name);
      if (e.isDirectory()) {
        if (skipDirs.has(e.name)) continue;
        walk(abs, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      if (!exts.some((x) => e.name.endsWith(x))) continue;
      const rel = path.relative(rootAbs, abs).split(path.sep).join("/");
      let text;
      try {
        text = fs.readFileSync(abs, "utf8");
      } catch (err) {
        failed.push({ rel, error: String(err?.message ?? err) });
        continue;
      }

      const cur3 = readFingerprint3(text);
      const curLegacy = cur3.ok === true ? undefined : parseFingerprint(text);
      const id = idOfRel(rel, e.name);
      if (id === undefined) {
        skipped.push(rel);
        continue;
      }

      const projFromRoot = id.project === undefined ? projectOf(rootAbs) : id.project;

      const useId = cur3.ok === true
        ? {
            kind: cur3.id.kind ?? id.kind,
            project: cur3.id.project ?? projFromRoot,
            key: cur3.id.key ?? id.key,
          }
        : curLegacy?.ok === true
          ? {
              kind: curLegacy.fp.kind ?? id.kind,
              project: curLegacy.fp.project ?? projFromRoot,
              key: curLegacy.fp.key ?? id.key,
            }
          : { kind: id.kind, key: id.key, project: projFromRoot };

      if (typeof useId.project !== "string" || useId.project === "") {
        failed.push({ rel, error: "清单里没有 projectId ⇒ 不盖指纹（绝不生成临时的，否则同一项目会出现两个 id）" });
        continue;
      }
      let next;
      try {
        next = applyFingerprint3(text, useId);
      } catch (err) {
        failed.push({ rel, error: String(err?.message ?? err) });
        continue;
      }
      if (next.text === text) {
        skipped.push(rel);
        continue;
      }
      if (!dryRun) {
        try {
          if (fs.lstatSync(abs).isSymbolicLink()) {
            failed.push({ rel, error: "拒绝改写符号链接文件" });
            continue;
          }
          fs.writeFileSync(abs, next.text, "utf8");
        } catch (err) {
          failed.push({ rel, error: String(err?.message ?? err) });
          continue;
        }
      }
      updated.push(rel);
    }
  };

  walk(rootAbs, 0);
  return { updated, skipped, failed };
}
