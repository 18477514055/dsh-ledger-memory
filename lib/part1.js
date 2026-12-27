import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pageEnd, validOffset } from "./continuity-pages.js";
import { visible as visibleSessionNode } from './continuity-session.js';

import { syncManifestMirror, writeManifestSynced } from "./manifest-mirror.js";
import { manifestFileNameFor, preserveManifestFileTag } from "./daemon-bridge.js";
import { ANCHOR_STORE_FILE, BLOCK_HEADING_RE, BLOCK_HISTORY_FILE, BLOCK_HISTORY_MAX, BLOCK_HISTORY_TTL_MS, CAPABILITY_STORE_FILE, CAPSULE_ARTIFACT_MAX, CAPSULE_DIR_NAME, CAPSULE_ERROR_CHARS, CAPSULE_ERROR_MAX, CAPSULE_MAX_CHARS, CAPSULE_STORE_ERROR_HARD_MAX, CAPSULE_STORE_FILE, CAPSULE_STORE_SESSIONS, CAPSULE_STORE_USER_HARD_MAX, CAPSULE_USER_MSG_CHARS, CAPSULE_USER_MSG_MAX, CHANGE_REGISTER_HEADING, CHANGE_REGISTER_LINE_RE, CHANGE_REGISTER_MAX, DEFAULT_DELTA_REMOVE_POINTS, DEFAULT_DELTA_TRIGGER_POINTS, DEFAULT_LOG_LEVELS, DEFAULT_MAX_ACTIVE_LINES, HIGH_FIDELITY_COMPACT_RATIO, INJECT_KIND, LOCK_STORE_DIRNAME, LOCK_STORE_FILE, LOCK_STORE_PKG, LOCK_STORE_VERSION, LOG_BRIEF_CHARS, LOG_DEFAULT_LIMIT, MANIFEST_REL, MAX_ARCHIVE_LIST, MAX_READ_CHARS, MIN_COMPRESS_POINTS, MODES, MODE_STEADY, NOT_A_SUBPROJECT_RE, NUDGE_MIN_RATIO, OWED_STORE_FILE, OWED_STORE_MAX, PRECEDENCES, PRECEDENCE_PANEL, PRECEDENCE_PROJECT, PRESSURE_TIERS, PRINCIPLE_GRANT_TOOL, protocolGapOf, RECALL_MAX_CHARS, SETTING_KEYS, SETTING_SPECS, SHADOWED_INDEX_FILE, SHADOWED_INDEX_MAX, SHADOWED_STORE_SESSIONS, STASH_DIR, TRIAGE_ALWAYS, TRIAGE_KEEP_MAX, TRIAGE_KEEP_TOTAL_MAX, TRIAGE_OWED_MAX_AGE_MS, USER_MSG_ARCHIVE_FILE, USER_MSG_MAX_CHARS, WEIGHT_DONE_CAP, WEIGHT_MUST_INJECT, WEIGHT_PRINCIPLE_SCORE, activeSettings, capsuleSkipStats, name, sessionProjectLock } from "./defs.js";
import { archiveStamp, countLines, ensureDir, isUnder, isUnderReal, logDirOf, memoryBaseOf, refuseIfMemoryRootUnsafe, newCapsuleRecord, parseLevels, readManifest, readTextSafe, realpathOf, stamp, stampSec, writeFileAtomic } from "./part2.js";

import { isFingerprintLine, isFingerprintLinkLine, isInlineBeaconIn } from "./fingerprint.js";
import { dshHome, lockStorePath, readLockStore, writeLockStore, anchorStorePath, capabilityKinds, enabledKeysOf, pluginVersion, capabilityStorePath, writeCapabilityManifest, renderUnenabledCapabilities, fileSpecs, skeletonOf, renderProtocolUpgradeNotice, renderProtocolDeclinedNote, renderProtocolBlock, readAnchorStore, writeAnchorStore, owedStorePath, readOwedStore, writeOwedStore, recordOwed, owedFor, anchorOf, setAnchor, blockHistoryPath, readBlockHistory, writeBlockHistory, capsuleStorePath } from "./part1-store.js";
export { dshHome, lockStorePath, readLockStore, writeLockStore, anchorStorePath, capabilityKinds, enabledKeysOf, pluginVersion, capabilityStorePath, writeCapabilityManifest, renderUnenabledCapabilities, fileSpecs, skeletonOf, renderProtocolUpgradeNotice, renderProtocolDeclinedNote, renderProtocolBlock, readAnchorStore, writeAnchorStore, owedStorePath, readOwedStore, writeOwedStore, recordOwed, owedFor, anchorOf, setAnchor, blockHistoryPath, readBlockHistory, writeBlockHistory, capsuleStorePath } from "./part1-store.js";

export function numOf(key, fallback) {
  const v = currentSettings()[key];
  return Number.isFinite(v) ? v : fallback;
}

export function splitBlocks(text) {
  if (typeof text !== "string" || text === "") return [];
  const lines = text.split("\n");
  const blocks = [];
  let cur = { heading: undefined, buf: [] };
  let inFence = false;
  const flush = () => {
    if (cur.buf.length === 0) return;

    const body = cur.buf.join("\n").replace(/\s+$/, "");

    if (body.trim() === "") { cur = { heading: undefined, buf: [] }; return; }
    blocks.push({
      heading: cur.heading,
      hash: fnv1a(body),
      lines: body.split("\n").length,
      text: body,
    });
    cur = { heading: undefined, buf: [] };
  };

  const skipLine = new Set();
  {
    const raw0 = lines[0] ?? "";
    const firstNoBom = raw0.charCodeAt(0) === 0xfeff ? raw0.slice(1) : raw0;
    if (/^---\s*$/.test(firstNoBom)) {

      let close = -1;
      let sawHeading = false;
      for (let k = 1; k < Math.min(lines.length, 41); k += 1) {
        if (/^#{1,6}\s/.test(lines[k])) { sawHeading = true; break; }
        if (/^(---|\.\.\.)\s*$/.test(lines[k])) { close = k; break; }
      }
      if (close > 0 && !sawHeading) for (let k = 0; k <= close; k += 1) skipLine.add(k);
    }
  }

  let idx = -1;
  for (const line of lines) {
    idx += 1;
    if (skipLine.has(idx)) continue;
    if (isFingerprintLine(line)) continue;
    if (isFingerprintLinkLine(line)) continue;

    const clean = isInlineBeaconIn(line)
      ? line.replace(/\s*<!--(?:dsh-id|ledger-id):[0-9a-f]{16}:[^\s<>]+?-->/, "").replace(/\s+$/, "")
      : line;
    if (/^\s*(```|~~~)/.test(clean)) inFence = !inFence;
    const m = inFence ? null : clean.match(BLOCK_HEADING_RE);
    if (m !== null) {
      flush();
      cur = { heading: clean, buf: [clean] };
    } else {
      cur.buf.push(clean);
    }
  }
  flush();
  return blocks;
}

export function recordBlockHistory(root, text, nowMs) {
  if (typeof text !== "string" || root === undefined) return undefined;
  let blocks;
  try {
    blocks = splitBlocks(text);
  } catch {
    return undefined;
  }
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const store = readBlockHistory();
  const h = store.byRoot[root] ?? { writes: 0, lastWriteAt: 0, present: [], blocks: {} };
  const presentBefore = new Set(Array.isArray(h.present) ? h.present : []);
  const cur = {};
  h.writes = Number(h.writes ?? 0) + 1;
  h.lastWriteAt = now;
  for (const b of blocks) {
    const old = h.blocks[b.hash];
    if (old === undefined) {
      cur[b.hash] = { w: 1, first: now, last: now };
    } else if (presentBefore.has(b.hash)) {

      cur[b.hash] = { w: Number(old.w ?? 0) + 1, first: Number(old.first ?? now), last: Number(old.last ?? now) };
    } else {

      cur[b.hash] = { w: Number(old.w ?? 0) + 1, first: Number(old.first ?? now), last: now };
    }
  }

  for (const [hash, e] of Object.entries(h.blocks ?? {})) {
    if (cur[hash] !== undefined) continue;
    if (now - Number(e?.last ?? 0) <= BLOCK_HISTORY_TTL_MS) cur[hash] = e;
  }

  const keys = Object.keys(cur);
  const bhMax = numOf("blockHistoryMax", BLOCK_HISTORY_MAX);
  if (keys.length > bhMax) {
    keys.sort((a, b) => Number(cur[a].last ?? 0) - Number(cur[b].last ?? 0));
    for (const k of keys.slice(0, keys.length - bhMax)) delete cur[k];
  }
  h.blocks = cur;
  h.present = blocks.map((b) => b.hash);
  store.byRoot[root] = h;
  writeBlockHistory(store);
  return { writes: h.writes, blocks: Object.keys(cur).length };
}

export function blockHistoryFor(root, nowMs) {
  const store = readBlockHistory();
  const h = store.byRoot?.[root];
  const out = new Map();
  if (h === undefined || typeof h !== "object") return out;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const lastWriteAt = Number(h.lastWriteAt ?? 0);
  for (const [hash, e] of Object.entries(h.blocks ?? {})) {
    const w = Number(e?.w ?? 0);
    const first = Number(e?.first ?? 0);
    const last = Number(e?.last ?? 0);
    out.set(hash, {
      writes: w,

      changed: !(last === first),

      newest: first === lastWriteAt && lastWriteAt > 0,
      lastChangedAt: last,
      firstSeenAt: first,
    });
  }
  void now;
  return out;
}

export function settingDefaults() {
  return {

    settingPrecedence: PRECEDENCE_PANEL,
    allowCrossProjectRead: false,
    allowCrossProjectWrite: false,
    mode: MODE_STEADY,
    turnEndOffer: false,
    highFidelityCompact: true,

    highFidelityCompactRatio: HIGH_FIDELITY_COMPACT_RATIO,
    autoCompact: true,

    requireFlushBeforeCompact: true,

    blockInjection: false,

    fileAnchor: false,

    epilogueHook: true,

    incrementalCompact: false,
    deltaTriggerPoints: DEFAULT_DELTA_TRIGGER_POINTS,
    deltaRemovePoints: DEFAULT_DELTA_REMOVE_POINTS,
    logLevels: { ...DEFAULT_LOG_LEVELS },
    maxActiveLines: DEFAULT_MAX_ACTIVE_LINES,
    changeRegisterMax: CHANGE_REGISTER_MAX,
    pressureTiers: [...PRESSURE_TIERS],

    triageKeepMax: TRIAGE_KEEP_MAX,

    triageKeepTotalMax: TRIAGE_KEEP_TOTAL_MAX,

    minCompressPoints: MIN_COMPRESS_POINTS,
    triageOwedMaxAgeMs: TRIAGE_OWED_MAX_AGE_MS,

    turnEndPull: 1,

    midTurnCompact: false,

    diagFile: false,

    hardMaintenanceGate: true,
    capsuleMaxChars: CAPSULE_MAX_CHARS,
    recallMaxChars: RECALL_MAX_CHARS,
    weightMustInject: WEIGHT_MUST_INJECT,
    weightPrincipleScore: WEIGHT_PRINCIPLE_SCORE,
    weightDoneCap: WEIGHT_DONE_CAP,
    shadowedIndexMax: SHADOWED_INDEX_MAX,
    maxReadChars: MAX_READ_CHARS,
    maxArchiveList: MAX_ARCHIVE_LIST,
    nudgeMinRatio: NUDGE_MIN_RATIO,
    logDefaultLimit: LOG_DEFAULT_LIMIT,
    logBriefChars: LOG_BRIEF_CHARS,
    userMsgMaxChars: USER_MSG_MAX_CHARS,
    capsuleUserMsgMax: CAPSULE_USER_MSG_MAX,
    capsuleUserMsgChars: CAPSULE_USER_MSG_CHARS,
    capsuleErrorMax: CAPSULE_ERROR_MAX,
    capsuleErrorChars: CAPSULE_ERROR_CHARS,
    capsuleArtifactMax: CAPSULE_ARTIFACT_MAX,
    capsuleStoreSessions: CAPSULE_STORE_SESSIONS,
    blockHistoryMax: BLOCK_HISTORY_MAX,
  };
}

export function precedenceValue(info, key) {
  const s = currentSettings();
  const panel = s[key];

  if (!precedenceIsProject()) return panel;

  const man = info?.manifest;
  const v = man?.[key];
  if (v === undefined || v === null) return panel;
  return v;
}

export function precedenceIsProject() {
  return currentSettings().settingPrecedence === PRECEDENCE_PROJECT;
}

export function precedenceFromManifest(info, key) {
  if (!precedenceIsProject()) return false;
  const v = info?.manifest?.[key];
  return v !== undefined && v !== null;
}

export function specOf(key) {
  return SETTING_SPECS.find((s) => s.key === key);
}

export function clampNumber(key, v) {
  const spec = specOf(key);
  if (spec === undefined || !Number.isFinite(v)) return { ok: false };
  const scale = Number.isFinite(spec.scale) && spec.scale > 0 ? spec.scale : 1;
  const lo = Number.isFinite(spec.min) ? spec.min : -Infinity;
  const hi = Number.isFinite(spec.max) ? spec.max : Infinity;

  const stepIsInt = !Number.isFinite(spec.step) || Number.isInteger(spec.step);
  const n0 = stepIsInt ? Math.round(Number(v)) : Number(v);
  const n = Math.min(hi, Math.max(lo, n0));
  const dec = !stepIsInt && Number.isFinite(spec.step) ? `${spec.step}`.split(".")[1]?.length ?? 0 : 0;
  const rounded = dec > 0 ? Number(n.toFixed(dec)) : n;
  return {
    ok: true,
    value: rounded * scale,
    clamped: rounded !== n0 ? `${key}（${v} → ${rounded}）` : undefined,
  };
}

export function panelUnitsOf(settings) {
  if (settings === null || typeof settings !== "object") return settings;
  const out = {};
  for (const [k, v] of Object.entries(settings)) {
    const spec = specOf(k);
    const scale = spec !== undefined && Number.isFinite(spec.scale) && spec.scale > 1 ? spec.scale : 1;

    out[k] = scale !== 1 && Number.isFinite(v) ? v / scale : v;
  }
  return out;
}

export function normalizeSettings(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, value: settingDefaults(), dropped: [], clamped: [] };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "设置必须是一个对象。" };
  }
  const value = settingDefaults();
  const dropped = [];
  const clamped = [];

  for (const [k, v] of Object.entries(raw)) {
    if (!SETTING_KEYS.has(k)) {

      dropped.push(k);
      continue;
    }
    if (v === undefined) continue;

    if (k === "logLevels") {
      value.logLevels = parseLevels(v, settingDefaults().logLevels);
      continue;
    }
    if (k === "mode") {

      if (typeof v !== "string" || !MODES.includes(v)) {
        dropped.push(k);
        continue;
      }
      value.mode = v;
      continue;
    }
    if (k === "settingPrecedence") {

      if (typeof v !== "string" || !PRECEDENCES.includes(v)) {
        dropped.push(k);
        continue;
      }
      value.settingPrecedence = v;
      continue;
    }
    if (k === "pressureTiers") {
      if (!Array.isArray(v)) {
        dropped.push(k);
        continue;
      }
      const tiers = [
        ...new Set(
          v.filter((t) => Number.isFinite(t) && t > 0 && t < 1).map((t) => Number(t.toFixed(4)))
        ),
      ].sort((a, b) => a - b);

      value.pressureTiers = tiers;
      continue;
    }

    if (specOf(k)?.kind === "number") {
      const r = clampNumber(k, v, value);
      if (r.ok !== true) {
        dropped.push(k);
        continue;
      }
      if (r.clamped !== undefined) clamped.push(r.clamped);
      value[k] = r.value;
      continue;
    }

    if (typeof v !== "boolean") {
      dropped.push(k);
      continue;
    }
    value[k] = v;
  }

  return { ok: true, value, dropped, clamped };
}

export function settingsOf(cfg) {
  const r = normalizeSettings(cfg);
  return r.ok === true ? r.value : settingDefaults();
}

export function currentSettings() {
  return activeSettings ?? settingDefaults();
}

export function autoFullLabel() {
  return `自动（${autoFullPct()}% 水位）`;
}

export function autoFullLabelBefore() {
  return `自动（${autoFullPct()}% 水位压缩前）`;
}

export function autoFullPct() {
  return Math.round(numOf("highFidelityCompactRatio", HIGH_FIDELITY_COMPACT_RATIO) * 100);
}

export function hfSourceShort(src) {
  if (src === "auto:70%" || src === "auto" || src === "auto:full") return `自动 ${autoFullPct()}%`;
  if (src === "auto:midturn") return `自动（回合内 ${autoFullPct()}%）`;
  if (src === "auto:delta") return "自动（增量）";
  if (src === "official") return "内核（官方）";
  if (src === "manual") return "手动（工具）";
  if (src === "command") return "手动（命令）";
  if (src === "card" || src === "user") return "手动（卡片）";
  if (typeof src === "string" && src !== "" && src !== "?") return src;
  return "未知来源";
}

export function compactionEndFailed(data) {
  return data?.error !== undefined;
}

export function compactionEndSucceeded(event) {
  return event?.type === "compaction/end" && !compactionEndFailed(event?.data);
}

export function compactVsInject(agent) {
  try {
    const log = agent?.session?.log;
    if (!Array.isArray(log)) return undefined;
    let lastCompactSeq;
    let lastInjectSeq;
    for (const e of log) {
      const seq = e?.seq;
      if (!Number.isFinite(seq)) continue;

      if (compactionEndSucceeded(e)) {
        if (lastCompactSeq === undefined || seq > lastCompactSeq) lastCompactSeq = seq;
      } else if (e?.type === "user/message" && e?.data?.source?.kind === INJECT_KIND) {
        if (lastInjectSeq === undefined || seq > lastInjectSeq) lastInjectSeq = seq;
      }
    }

    if (lastCompactSeq === undefined) return false;

    if (lastInjectSeq === undefined) return true;
    return lastCompactSeq > lastInjectSeq;
  } catch {

    return undefined;
  }
}

export function shadowedStorePath() {
  return path.join(path.dirname(lockStorePath()), SHADOWED_INDEX_FILE);
}

export function encodeSessionDirName(cwd) {
  const BS = String.fromCharCode(92);
  let out = "";
  for (const ch of cwd) {

    if (ch === ":") continue;
    if (ch === BS || ch === "/") {
      out += "-";
      continue;
    }
    if (ch.codePointAt(0) < 128) {
      out += ch;
      continue;
    }
    for (const u of ch.length === 2 ? [ch.charCodeAt(0), ch.charCodeAt(1)] : [ch.charCodeAt(0)]) {
      out += "~" + u.toString(16).toUpperCase().padStart(4, "0");
    }
  }
  return "--" + out + "--";
}

export function officialSessionPath(sid, cwd) {
  try {
    if (typeof sid !== "string" || sid === "") return undefined;
    if (typeof cwd !== "string" || cwd === "") return undefined;
    const dir = path.join(dshHome(), "sessions", encodeSessionDirName(path.resolve(cwd)));
    for (const name of [`session-${sid}`, sid]) {
      const file = path.join(dir, name, "session.v4.jsonl.zstd");
      if (fs.existsSync(file)) return file;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function officialSessionDisplay(officialAbs) {
  if (typeof officialAbs !== "string" || officialAbs === "") return "";
  const home = dshHome();
  let rel = officialAbs;
  try {
    const r = path.relative(home, officialAbs);

    if (!r.startsWith("..") && !path.isAbsolute(r)) rel = r.split(path.sep).join("/");
  } catch {

  }
  return `官方原件：\`$DSH_HOME/${rel}\`（可直接读；\`${officialAbs}\`）`;
}

export function readShadowedStore() {
  const empty = { version: 1, bySession: {} };
  const raw = readTextSafe(shadowedStorePath());
  if (raw === undefined) return empty;
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return empty;
    const by = parsed.bySession;
    if (by === null || typeof by !== "object") return empty;
    const clean = {};
    for (const [sid, list] of Object.entries(by)) {
      if (typeof sid !== "string" || sid === "") continue;
      if (!Array.isArray(list)) continue;
      const rows = list.filter(
        (x) =>
          x !== null &&
          typeof x === "object" &&
          Number.isFinite(x.summarySeq) &&
          Number.isFinite(x.start) &&
          Number.isFinite(x.end),
      );
      if (rows.length === 0) continue;
      clean[sid] = rows;
    }
    return { version: 1, bySession: clean };
  } catch {
    return empty;
  }
}

export function writeShadowedStore(store) {
  const file = shadowedStorePath();
  try {
    ensureDir(path.dirname(file));
    const _w = writeFileAtomic(file, JSON.stringify(store, null, 2) + "\n");
    if (_w.ok !== true) return { ok: false, path: file, reason: String(_w.reason ?? "原子写失败") };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e) };
  }
}

export function persistShadowedIndex(sid, list) {
  if (typeof sid !== "string" || sid === "" || !Array.isArray(list)) return;
  try {
    const store = readShadowedStore();
    store.bySession[sid] = list;
    const keys = Object.keys(store.bySession);
    if (keys.length > SHADOWED_STORE_SESSIONS) {
      for (const k of keys.slice(0, keys.length - SHADOWED_STORE_SESSIONS)) delete store.bySession[k];
    }
    writeShadowedStore(store);
  } catch {

  }
}

export function shadowedIndexOf(state, sid) {
  const key = String(sid);
  const mem = state?.shadowedIndex?.get(key);
  if (Array.isArray(mem) && mem.length > 0) return mem;
  const disk = readShadowedStore().bySession[key];
  return Array.isArray(disk) && disk.length > 0 ? disk : undefined;
}

function eventTextOf(e, sid, seq) {
  if (!['assistant/message','user/message','tool/result'].includes(e.type) || (e.seq != null && e.seq !== seq)) return '';
  const src = e.data?.source ?? e.data?.message?.source;
  if (e.type === 'user/message' && src && src.kind !== 'user') return '';
  if ([e, e.data, e.data?.message, src].some(part => part && (!visibleSessionNode(part) ||
    (part.sessionId != null && part.sessionId !== sid) || (part.role != null && part.role !== e.type.split('/')[0]) ||
    /reasoning|thinking|analysis|private/i.test(part.type ?? '')))) return '';
  const blocks = e.data?.message?.content ?? e.data?.content;
  if (Array.isArray(blocks)) {
    const parts = [];
    for (const blk of blocks) {
      if (!visibleSessionNode(blk) || (blk.sessionId != null && blk.sessionId !== sid)) continue;
      if (blk.type === "text" && typeof blk.text === 'string') {
        parts.push(blk.text);
      } else if (blk.type === "tool-call") {

        parts.push(`[调用 ${blk.name ?? "?"}] ${typeof blk.arguments === "string" ? blk.arguments : JSON.stringify(blk.arguments ?? {})}`);
      } else if (blk.type === "image" || blk.type === "file") {
        parts.push(`[${blk.type}]`);
      }
    }
    return parts.join("\n");
  }
  if (typeof blocks === "string") return blocks;
  return "";
}

export function readSessionRange(session, from, to, opts) {
  const a = Number(from), b = Number(to);
  if (!validSeqRange(a,b)) return {ok:false,reason:rangeError};
  function* range() { for (let seq = a; seq <= b; seq++) yield seq; }
  return { ...readSessionPage(session, range(), opts, false), from: a, to: b };
}

const rangeError = '需要非负整数 seq、from ≤ to；每次最多 20000 个序号，请切小区间。';
const validSeqRange = (a,b) => Number.isSafeInteger(a) && Number.isSafeInteger(b) && a>=0 && b>=a && b-a<20000;

function readSessionPage(session, seqs, opts, picked) {
  const maxChars = Number(opts?.maxChars ?? 24000);
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) return { ok: false, reason: "maxChars 应为正整数，或当前窗口不足；请腾出上下文再读" };
  if (typeof session?.eventAt !== "function") {
    return { ok: false, reason: "这个执行里没有可读的会话（session.eventAt 不存在）" };
  }
  const out = [];
  const skipped = [];
  let offset = opts?.offset ?? 0;
  let chars = 0;
  let next;
  for (const seq of seqs) {
    let e;
    try {
      e = session.eventAt(seq);
    } catch {
      e = undefined;
    }
    const text = e == null ? '' : eventTextOf(e, session.header?.id, seq);
    if (text === "" && offset === 0) {
      if (picked || e == null) skipped.push(seq);
      continue;
    }
    if (!validOffset(text, offset)) return { ok: false, reason: `seq ${seq} 不存在、无可见正文或 offset 越界/拆开代理对` };
    if (chars && chars + text.length > maxChars) {
      next = { seq, offset: 0 };
      break;
    }
    const end = pageEnd(text, offset, maxChars - chars);
    if (end === offset) return { ok: false, reason: `seq ${seq} 的下一个字符需要 2 个 UTF-16 单元；请增大 maxChars` };
    out.push({ seq, type: e.type, time: e.time, text: text.slice(offset, end), start: offset, end, totalChars: text.length });
    chars += end - offset;
    if (end < text.length) {
      next = { seq, offset: end };
      break;
    }
    offset = 0;
  }
  return {
    ok: true, events: out, chars, truncated: !!next, reasoning: false,
    ...(skipped.length ? { skipped } : {}),
    ...(next ? { nextFrom: next.seq, nextOffset: next.offset } : {}),
  };
}

export function readSessionIndex(session, from, to, opts) {
  const a = Number(from), b = Number(to);
  if (!validSeqRange(a,b)) return {ok:false,reason:rangeError};

  const gistChars = Math.max(20, Math.min(200, Number(opts?.gistChars) || 60));
  const maxRows = Math.max(1, Math.min(2000, Number(opts?.maxRows) || 400));
  if (typeof session?.eventAt !== "function") {
    return { ok: false, reason: "这个执行里没有可读的会话（session.eventAt 不存在）" };
  }
  const rows = [];
  let totalChars = 0;
  let omitted = 0;
  for (let seq = a; seq <= b; seq += 1) {
    let e;
    try {
      e = session.eventAt(seq);
    } catch {
      e = undefined;
    }
    if (e === undefined || e === null) continue;

    const text = eventTextOf(e, session.header?.id, seq);
    if (text === "") continue;
    totalChars += text.length;
    if (rows.length >= maxRows) { omitted += 1; continue; }
    const flat = text.replace(/\s+/g, " ").trim();
    rows.push({
      seq,
      type: e.type,
      ...(Number.isFinite(e.time) ? {time:e.time} : {}),
      chars: text.length,
      gist: flat.length > gistChars ? `${flat.slice(0, pageEnd(flat, 0, Math.floor(gistChars)))}…` : flat,
    });
  }
  return {
    ok: true,
    rows,
    from: a,
    to: b,
    totalChars,
    events: rows.length,
    omitted,
    gistChars,
    reasoning: false, maxRows,
  };
}

export function readSessionPicked(session, seqs, opts) {
  if (seqs?.length > 20000) return {ok:false,reason:rangeError};
  const wanted = [...new Set((Array.isArray(seqs) ? seqs : []).map(Number).filter((n) => Number.isSafeInteger(n) && n >= 0))]
    .sort((x, y) => x - y);
  if (!wanted.length) return { ok: false, reason: "seqs 需要非负整数 seq" };
  const r = readSessionPage(session, wanted, opts, true);
  return { ...r, picked: wanted.length, ...(r.truncated ? { notFetched: wanted.filter(n => n >= r.nextFrom) } : {}) };
}

export function recordShadowedIndex(state, sid, agent, source, extra) {
  try {
    const session = agent?.session;
    if (session === undefined) return undefined;

    const log = session.log;
    if (!Array.isArray(log) || log.length === 0) return undefined;
    let found;
    for (let i = log.length - 1; i >= 0; i -= 1) {
      const e = log[i];
      if (e?.type === "compaction/summary") { found = e; break; }
    }
    if (found === undefined) return undefined;
    const range = found.data?.shadowedRange;
    const seqs = found.data?.shadowedSeqs;
    if (range === undefined || !Array.isArray(seqs)) return undefined;

    const nums = seqs.filter((n) => Number.isFinite(n));
    const lo = nums.length > 0 ? Math.min(...nums) : range.start;
    const hi = nums.length > 0 ? Math.max(...nums) : range.end;
    const rec = {
      at: found.time ?? Date.now(),
      summarySeq: found.seq,

      start: lo,
      end: hi,

      rawStart: range.start,
      rawEnd: range.end,
      nodes: seqs.length,
      shadowedTokens: found.data?.shadowedTokenCount,
      summaryChars: Array.isArray(found.data?.summary)
        ? found.data.summary.reduce((n, x) => n + (typeof x?.text === "string" ? x.text.length : 0), 0)
        : 0,
      source: source ?? "?",
      ...(extra?.gateAudit ? { gateAudit: extra.gateAudit } : {}),

      ...(typeof extra?.capRel === "string" && extra.capRel !== ""
        ? { capRel: extra.capRel }
        : {}),

    };
    const key = String(sid);

    const fromDisk = readShadowedStore().bySession[key];
    const base = Array.isArray(fromDisk) ? [...fromDisk] : [];
    const list = Array.isArray(state.shadowedIndex.get(key))
      ? [...base, ...state.shadowedIndex.get(key)].filter(
          (x, i, arr) => arr.findIndex((y) => y.summarySeq === x.summarySeq) === i,
        )
      : base;

    const existing = list.find((x) => x.summarySeq === rec.summarySeq);
    if (!existing || rec.gateAudit) {

      if (existing) existing.gateAudit = rec.gateAudit;
      else list.push(rec);

      state.shadowedIndex.set(key, list);

      persistShadowedIndex(key, list);
    }
    return rec;
  } catch {
    return undefined;
  }
}

export function capsuleDirRel(info, now) {
  const dir = logDirOf(info);
  if (dir === undefined) return undefined;
  const { dir: period } = archiveStamp(now, info?.manifest?.archiveWeekMode);
  return `${dir}/${period}/${CAPSULE_DIR_NAME}`;
}

export function capsulePathFor(info, atMs) {
  try {

    return capsuleDirRel(info, new Date(atMs));
  } catch {
    return undefined;
  }
}

export function renderShadowedIndex(state, sid, agent) {

  const list = shadowedIndexOf(state, sid);
  if (!Array.isArray(list) || list.length === 0) return "";

  const cwd = agent?.session?.header?.cwd;
  const hm = (ms) => {
    try {
      return new Date(ms).toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" }).slice(5, 16);
    } catch {
      return "?";
    }
  };

  const idxMax = Math.max(1, numOf("shadowedIndexMax", SHADOWED_INDEX_MAX));
  const folded = list.length > idxMax ? list.length - idxMax : 0;
  const shown = folded > 0 ? list.slice(list.length - idxMax) : list;

  const officialAbs = officialSessionPath(sid, cwd);
  const officialNote =
    officialAbs === undefined
      ? ""
      : `★ **官方原件**（仅标示宿主路径，不在此读写）：\n` +
        `  \`${officialAbs}\`\n` +
        `  ★ \`ledger_recall\` 仅使用宿主提供的事件；路径存在不等于原文仍可取。\n\n`;
  const rows = shown.map((x) => {

    const viaCapsule =
      typeof x.capRel === "string"
        ? `｜逐字原件：\`${x.capRel}\` 里 ${hm(x.at)} 那份`
        : "";
    return (
      `- seq ${x.start}–${x.end}（${x.nodes} 个节点，${hm(x.at)}，${hfSourceShort(x.source)}）` +
      ` ⇒ 摘要 seq ${x.summarySeq}，约 ${Math.round((x.shadowedTokens ?? 0))} tok 被换下` +
      viaCapsule
    );
  });

  const foldedNote =
    folded > 0
      ? `★ 上面只列出**最近 ${idxMax} 段**：更早的 **${folded} 段**未展开 —— 它们**没有被删**` +
        `（本索引**只追加**，全部记录在 \`$DSH_HOME/plugin-data/dsh-ledger-memory/shadowed.json\`）。` +
        `需要时按 seq 直接调 \`ledger_recall\`（seq 越大越新，往前推即可）。\n`
      : "";
  return (
    "\n\n### ★ 被压掉的历史：**可以按需读回原文**（不只是摘要）\n\n" +
    "下面每一段已换成摘要，可按序号核对宿主仍提供的可见消息与工具调用。\n" +

    "★ **动作**：`ledger_recall({from, to})` —— 按 `seq` 区间回读，每次最多 20000 个序号，缺页照 next 续取。\n" +
    "★★ **什么时候必须回查**（不用等「想起来」）：\n" +
    "  · 你要引用一个**具体细节**（数字 / 路径 / 报错原文 / 某句话是谁说的）而它**不在当前上下文里**；\n" +
    "  · 你要说「**我之前验证过 / 我查过**」——**先说清是在哪一次、哪一段查的**，说不清就先回查；\n" +
    "  · 你发现自己在**猜**（「大概是…」、「应该是…」），而上面有指针 ⇒ **改成去读**。\n" +
    "★ **判据**：**需要某个确切内容时，先看有没有指针，而不是凭记忆复述。**\n" +
    "★ 行末有「逐字原件」时，可按路径查胶囊中的用户消息、报错和文件索引。胶囊有条数和长度限制，不等于完整记录。\n\n" +
    officialNote +
    foldedNote +
    rows.join("\n") +
    "\n"
  );
}

export function readCapsuleStore() {
  const empty = { version: 1, bySession: {} };
  const raw = readTextSafe(capsuleStorePath());
  if (raw === undefined) return empty;
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return empty;
    const by = parsed.bySession;
    if (by === null || typeof by !== "object") return empty;
    const clean = {};
    for (const [sid, v] of Object.entries(by)) {
      if (typeof sid !== "string" || sid === "") continue;
      if (v === null || typeof v !== "object") continue;
      const um = Array.isArray(v.userMessages) ? v.userMessages.filter(
        (x) => x !== null && typeof x === "object" && typeof x.text === "string" && x.text !== ""
      ) : [];
      const er = Array.isArray(v.errors) ? v.errors.filter(
        (x) => x !== null && typeof x === "object" && typeof x.text === "string" && x.text !== ""
      ) : [];
      const ar = v.artifacts !== null && typeof v.artifacts === "object" && !Array.isArray(v.artifacts)
        ? Object.entries(v.artifacts).filter(
            ([p, o]) => typeof p === "string" && p !== "" && o !== null && typeof o === "object"
          )
        : [];
      if (um.length === 0 && er.length === 0 && ar.length === 0) continue;
      clean[sid] = {

        userMessages: um.slice(0, CAPSULE_STORE_USER_HARD_MAX),
        errors: er.slice(0, CAPSULE_STORE_ERROR_HARD_MAX),

        artifacts: Object.fromEntries(ar),
      };
    }
    return { version: 1, bySession: clean };
  } catch {
    return empty;
  }
}

export function writeCapsuleStore(store) {
  const file = capsuleStorePath();
  try {
    ensureDir(path.dirname(file));
    const _w = writeFileAtomic(file, JSON.stringify(store, null, 2) + "\n");
    if (_w.ok !== true) return { ok: false, path: file, reason: String(_w.reason ?? "原子写失败") };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e) };
  }
}

export function mergeCapsuleMatter(prev, mem, caps) {
  const keyOf = (x) => `${x?.at ?? ""}\u0000${x?.text ?? ""}`;
  const norm = (list) =>
    (Array.isArray(list) ? list : []).filter(
      (x) => x !== null && typeof x === "object" && typeof x.text === "string" && x.text !== "",
    );

  const unionOf = (first, second) => {
    const seen = new Set();
    const out = [];
    for (const x of [...norm(first), ...norm(second)]) {
      const k = keyOf(x);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(x);
    }
    return out;
  };
  const userRaw = unionOf(mem?.userMessages, prev?.userMessages);
  const errRaw = unionOf(mem?.errors, prev?.errors);

  const userMax = Number.isFinite(caps?.userMax) ? caps.userMax : CAPSULE_STORE_USER_HARD_MAX;
  const errorMax = Number.isFinite(caps?.errorMax) ? caps.errorMax : CAPSULE_STORE_ERROR_HARD_MAX;

  const prevArt = prev?.artifacts instanceof Map ? Object.fromEntries(prev.artifacts) : prev?.artifacts ?? {};
  const memArt = mem?.artifacts instanceof Map ? Object.fromEntries(mem.artifacts) : mem?.artifacts ?? {};
  const mergedArt = { ...prevArt };
  for (const [p, o] of Object.entries(memArt)) {
    if (typeof p !== "string" || p === "" || o === null || typeof o !== "object") continue;
    const old = mergedArt[p];
    if (old === undefined || String(o.at ?? "") >= String(old.at ?? "")) mergedArt[p] = o;
  }

  return {
    userMessages: userRaw.slice(0, userMax),
    errors: errRaw.slice(0, errorMax),
    artifacts: mergedArt,
  };
}

export function persistCapsuleMemory(sid, mem) {
  if (typeof sid !== "string" || sid === "") return;
  if (mem === undefined) return;
  try {
    const store = readCapsuleStore();
    const prev = store.bySession[sid];

    const merged = mergeCapsuleMatter(prev, mem, {

      userMax: CAPSULE_STORE_USER_HARD_MAX,
      errorMax: CAPSULE_STORE_ERROR_HARD_MAX,
    });
    const { userMessages, errors, artifacts } = merged;

    const incomingEmpty =
      userMessages.length === 0 && errors.length === 0 && Object.keys(artifacts).length === 0;
    if (incomingEmpty) {
      const prevNonEmpty =
        prev !== undefined &&
        ((prev.userMessages?.length ?? 0) > 0 ||
          (prev.errors?.length ?? 0) > 0 ||
          Object.keys(prev.artifacts ?? {}).length > 0);
      if (prevNonEmpty) {

        capsuleSkipStats.skipped += 1;
        return;
      }
    }

    capsuleSkipStats.writes += 1;

    const prevUserCount = prev?.userMessages?.length ?? 0;
    if ((mem.userMessages?.length ?? 0) < prevUserCount) capsuleSkipStats.mergedOld += 1;
    store.bySession[sid] = { userMessages, errors, artifacts };

    const keys = Object.keys(store.bySession);
    const keepN = numOf("capsuleStoreSessions", CAPSULE_STORE_SESSIONS);
    if (keys.length > keepN) {
      for (const k of keys.slice(0, keys.length - keepN)) delete store.bySession[k];
    }
    writeCapsuleStore(store);
  } catch {

  }
}

export function hydrateCapsuleMemory(capsule, sid) {
  if (capsule === undefined || typeof sid !== "string" || sid === "") return 0;
  try {
    const saved = readCapsuleStore().bySession[sid];
    if (saved === undefined) return 0;
    let live = capsule.get(sid);

    if (live === undefined) {

      live = newCapsuleRecord();
      for (const x of saved.userMessages ?? []) live.userMessages.push(x);
      for (const x of saved.errors ?? []) live.errors.push(x);
      for (const [p, o] of Object.entries(saved.artifacts ?? {})) live.artifacts.set(p, o);

      trimUserMessagesInPlace(live, capsuleUserMsgMaxOf());
      trimErrorsInPlace(live, capsuleErrorMaxOf());
      capsule.set(sid, live);

      return live.userMessages.length + live.errors.length;
    }

    const keyOf = (x) => `${x.at ?? ""}\u0000${x.text}`;
    const have = new Set(live.userMessages.map(keyOf));
    const older = saved.userMessages.filter((x) => !have.has(keyOf(x)));
    if (older.length > 0) {

      live.userMessages = live.userMessages.concat(older);
      trimUserMessagesInPlace(live, capsuleUserMsgMaxOf());
    }

    const haveErr = new Set(live.errors.map(keyOf));
    const olderErr = saved.errors.filter((x) => !haveErr.has(keyOf(x)));
    if (olderErr.length > 0) {
      live.errors = live.errors.concat(olderErr);
      trimErrorsInPlace(live, capsuleErrorMaxOf());
    }

    for (const [p, o] of Object.entries(saved.artifacts ?? {})) {
      if (!live.artifacts.has(p)) live.artifacts.set(p, o);
    }
    return older.length + olderErr.length;
  } catch {
    return 0;
  }
}

export function persistentLockFor(sid) {
  if (typeof sid !== "string" || sid === "") return undefined;
  const rec = readLockStore().bySession[sid];
  if (rec === undefined) return undefined;

  try {
    if (!fs.statSync(rec.root).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  return rec.root;
}

export function activeLockFor(sid) {
  if (typeof sid !== "string" || sid === "") return undefined;
  const candidate = sessionProjectLock.get(sid) ?? persistentLockFor(sid);
  if (candidate === undefined) return undefined;

  try {
    if (!fs.statSync(candidate).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  return candidate;
}

export function lockedRootOf(agent) {
  return activeLockFor(agent?.session?.header?.id);
}

export function setProjectLock(agent, root) {
  const h = agent?.session?.header;
  const sid = h?.id;
  const cwd = h?.cwd;
  if (typeof sid !== "string" || sid === "") {
    return { ok: false, reason: "拿不到会话编号，锁不了。" };
  }
  if (root === undefined || root === null) {
    const hadMem = sessionProjectLock.delete(sid);

    const store = readLockStore();
    const hadDisk = store.bySession[sid]?.root;
    if (hadDisk !== undefined) {
      delete store.bySession[sid];
      writeLockStore(store);
    }
    return {
      ok: true,
      locked: false,
      wasLocked: hadMem || hadDisk !== undefined,
      wasLockedRoot: hadDisk ?? null,
    };
  }
  const abs = path.resolve(String(root));
  let isDir = false;
  try {
    isDir = fs.statSync(abs).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    return {
      ok: false,
      reason:
        `\`${abs}\` 不是一个存在的目录，锁不了。` +
        "★ 锁的目标**必须已经存在** —— 本插件不替你创建它（也不该由它来决定项目在哪）。",
    };
  }
  sessionProjectLock.set(sid, abs);

  const store = readLockStore();
  store.bySession[sid] = {
    root: abs,
    cwd: typeof cwd === "string" ? path.resolve(cwd) : undefined,
    at: new Date().toISOString(),
  };
  const disk = writeLockStore(store);
  return {
    ok: true,
    locked: true,
    root: abs,
    persisted: disk.ok === true,
    storePath: disk.path,
    persistReason: disk.reason,
  };
}

export function tagOfId(id) {
  if (typeof id !== "string" || id === "") return undefined;

  const core = id.replace(/^session-/, "");
  const seg = core.split("-")[0] ?? core;
  const tag = seg.slice(0, 4).toLowerCase();
  return /^[0-9a-z]{4}$/.test(tag) ? tag : undefined;
}

export function sessionTag(agent) {
  return tagOfId(agent?.session?.header?.id);
}

export function tagPrefix(tag) {
  return tag === undefined ? "" : `[${tag}] `;
}

export function entryLines(text) {
  if (typeof text !== "string") return [];
  return text.split("\n").filter((l) => /^\s*(?:[-*+]|\d+\.)\s+\S/.test(l));
}

export function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}

export function mechanicalWeight(block, hist, nowMs) {
  const h = block?.heading ?? "";
  const why = [];

  if (/^##\s*变更登记/.test(h)) {
    return { score: 0, why: ["元数据（插件自维护，每轮必变）⇒ 归零"], zeroed: true };
  }

  if (/\u539f\u5219|\u5e95\u7ebf|\u94c1\u5f8b|\u786c\u89c4\u77e9|\u603b\u7eb2/.test(h)) {
    return {
      score: Math.max(numOf("weightMustInject", WEIGHT_MUST_INJECT), numOf("weightPrincipleScore", WEIGHT_PRINCIPLE_SCORE)),
      why: ["标题是原则/底线类 ⇒ 机械分取必注阈值与原则保底分的较高值"],
      forced: "principle",
    };
  }

  const done =
    /\u5df2\u5b8c\u6210|\u5df2\u5904\u7406|\u5df2\u8fc7\u671f|\u4e0d\u8981\u91cd\u505a|\u522b\u518d\u91cd\u505a|\u5df2\u4f5c\u5e9f|\u5df2\u5e9f\u5f03|\u5df2\u64a4\u9500|\u5df2\u88ab\u53d6\u4ee3|\u88ab\u5426/.test(
      h
    );
  let s = 0;

  if (hist !== undefined && hist.newest === true) {
    s += 15;
    why.push("最近一次写入新增 ⇒ +15（当前）");
  }
  return {
    score: s,
    why,
    ...(done ? { done: true } : {}),

    ...(Number.isFinite(hist?.lastChangedAt) ? { lastChangedAt: hist.lastChangedAt } : {}),
    ...(Number.isFinite(hist?.firstSeenAt) ? { firstSeenAt: hist.firstSeenAt } : {}),
    ...(Number.isFinite(hist?.writes) ? { writes: hist.writes } : {}),
    ...(hist?.changed === true ? { everChanged: true } : {}),
  };
}

export function weightFromAnswers(a) {
  const Q = [
    ["q1", 35, "含「不遵守就会做错」的约束"],
    ["q2", 25, "描述现在/下一步要做的"],
    ["q3", 20, "别处推不出来"],
    ["q4", 10, "换个会话仍成立"],
  ];
  let s = 0;
  const why = [];
  const unanswered = [];
  for (const [k, v, label] of Q) {
    if (a?.[k] === true) { s += v; why.push(`${label} ⇒ +${v}`); }
    else if (a?.[k] === undefined) unanswered.push(k);
  }
  return { score: s, why, unanswered };
}

export function ranksOf(entries, better) {
  const rows = (entries ?? []).filter((e) => e !== undefined && Number.isFinite(e.value));
  rows.sort((a, b) => better(a.value, b.value));
  const out = new Map();
  let i = 0;
  while (i < rows.length) {
    let j = i;
    while (j + 1 < rows.length && rows[j + 1].value === rows[i].value) j += 1;

    const mid = (i + j) / 2;
    for (let k = i; k <= j; k += 1) if (!out.has(rows[k].key)) out.set(rows[k].key, mid);
    i = j + 1;
  }
  return out;
}

export function starValueOf(text) {
  let t = String(text ?? "");
  const take = (re) => { const m = t.match(re); const n = m === null ? 0 : m.length; t = t.replace(re, ""); return n; };
  const four = take(/\u2605{4}/g);
  const three = take(/\u2605{3}/g);
  const two = take(/\u2605{2}/g);
  const one = take(/\u2605/g);
  return one + 2 * two + 3 * three + 4 * four;
}

export function fuseWeight(blocks, histByHash, modelAnswers, isPrinciple) {
  const list = blocks ?? [];
  const pick = (src, key) => {
    if (src === undefined || src === null) return undefined;
    return typeof src.get === "function" ? src.get(key) : src[key];
  };
  const rows = list.map((b, i) => {
    const h = pick(histByHash, b.hash);
    const ans = pick(modelAnswers, i) ?? pick(modelAnswers, b.hash);
    return {
      b,
      i,
      hist: h,
      model: weightFromAnswers(ans),
      unanswered: (weightFromAnswers(ans).unanswered ?? []).length,
      stars: starValueOf(b.text),
      writes: Number.isFinite(h?.writes) ? h.writes : undefined,
      lastChangedAt: Number.isFinite(h?.lastChangedAt) ? h.lastChangedAt : undefined,
    };
  });

  const span = rows.length > 1 ? rows.length - 1 : 1;
  const posOf = (d) => {
    const m = new Map();
    for (const r of rows) {
      const rk = d.ranks.get(r.b.hash);
      m.set(r.b.hash, rk === undefined ? undefined : 1 - rk / span);
    }
    return m;
  };
  const dims = [

    { name: "模型", weight: 3.0, ranks: ranksOf(rows.map((r) => ({ key: r.b.hash, value: r.model.score })), (a, b) => b - a) },

    { name: "时间", weight: 1.5, ranks: ranksOf(rows.map((r) => ({ key: r.b.hash, value: r.lastChangedAt })), (a, b) => b - a) },

    { name: "稳定", weight: 0.8, ranks: ranksOf(rows.map((r) => ({ key: r.b.hash, value: r.hist?.changed === false ? r.writes : undefined })), (a, b) => b - a) },

    { name: "星", weight: 1.0, ranks: ranksOf(rows.map((r) => ({ key: r.b.hash, value: r.stars })), (a, b) => b - a) },
  ].map((d) => ({ ...d, pos: posOf(d) }));
  const totalW = dims.reduce((s, d) => s + d.weight, 0);

  const fused = rows.map((r) => {
    let sum = 0;
    let w = 0;
    const why = [];
    for (const d of dims) {
      const p = d.pos.get(r.b.hash);
      if (p === undefined) continue;
      sum += d.weight * p;
      w += d.weight;
      why.push(`${d.name}第${(d.ranks.get(r.b.hash) ?? 0) + 1}`);
    }

    const score0 = w > 0 ? Math.round((sum / w) * 100) : 0;
    return { ...r, rrf: score0, why };
  });

  return fused.map((x) => {
    const score0 = x.rrf;
    const b = { ...x.b, idx: x.i };
    const mech = mechanicalWeight(b, x.hist, Date.now());
    const why = [...x.why, ...(mech.why ?? [])];
    let score = score0;
    let capped = "fusion";
    const principled = mech.forced === "principle";
    if (mech.zeroed === true) {

      score = 0; capped = "zero"; why.push("元数据 ⇒ 恒 0（融合分不参与）");
    } else if (principled) {

      score = Math.max(score, numOf("weightPrincipleScore", WEIGHT_PRINCIPLE_SCORE)); capped = "principle";
      why.push(`原则/底线 ⇒ 保底 ${numOf("weightPrincipleScore", WEIGHT_PRINCIPLE_SCORE)}`);
    } else if (mech.done === true) {

      score = Math.min(score, numOf("weightDoneCap", WEIGHT_DONE_CAP)); capped = "done";
      why.push(`已处理/已完成 ⇒ 封顶 ${numOf("weightDoneCap", WEIGHT_DONE_CAP)}`);
    }
    return {
      ...b,
      weight: { score, fused: score0, why, capped, stars: x.stars, unanswered: x.unanswered,
                ...(Number.isFinite(x.lastChangedAt) ? { lastChangedAt: x.lastChangedAt } : {}) },
    };
  });
}

export function weightBlocks(blocks, modelAnswers, histByHash, nowMs) {
  void nowMs;
  return fuseWeight(blocks, histByHash, modelAnswers);
}

export function renderToc(blocks, opts) {
  const max = Number.isFinite(opts?.headingMaxChars) ? opts.headingMaxChars : 40;
  const rows = (blocks ?? []).map((b) => {
    const raw = (b.heading ?? "（前言）").replace(/^#+\s*/, "").replace(/\s+/g, " ");
    const t = raw.length > max ? `${raw.slice(0, max)}…` : raw;
    return `- ${t} · ${b.lines} 行 · #${b.hash.slice(0, 8)}`;
  });
  if (rows.length === 0) return "";
  return (
    "\n### 台账目录（**只有位置** —— 正文见下面「必注」部分或按需 `ledger_read`）\n\n" +
    rows.join("\n") +
    "\n"
  );
}

export function diffBlocks(prev, next) {
  const prevHashes = new Set((prev ?? []).map((b) => b.hash));
  const nextHashes = new Set((next ?? []).map((b) => b.hash));
  return {

    changed: [...new Map((next ?? []).filter((b) => !prevHashes.has(b.hash)).map((b) => [b.hash, b])).values()],
    removed: [...new Map((prev ?? []).filter((b) => !nextHashes.has(b.hash)).map((b) => [b.hash, b])).values()],
  };
}

export function splitChangeRegister(text) {
  if (typeof text !== "string" || text === "") return { body: "", entries: [] };
  const idx = text.indexOf(CHANGE_REGISTER_HEADING);
  if (idx < 0) return { body: text, entries: [] };
  const head = text.slice(0, idx).replace(/\s+$/, "");
  const rest = text.slice(idx + CHANGE_REGISTER_HEADING.length).split("\n");

  let i = 0;
  let sawEntry = false;
  while (i < rest.length) {
    const t = rest[i].trim();
    if (t === "") { i += 1; continue; }
    if (CHANGE_REGISTER_LINE_RE.test(t)) { sawEntry = true; i += 1; continue; }
    if (!sawEntry && t.startsWith(">")) { i += 1; continue; }
    break;
  }
  const entries = rest
    .slice(0, i)
    .map((l) => l.trim())
    .filter((l) => CHANGE_REGISTER_LINE_RE.test(l));

  const tail = rest.slice(i).filter((l) => !isFingerprintLinkLine(l.trim())).join("\n").replace(/^\s*\n/, "").replace(/\s+$/, "");

  const body = head === "" ? tail : tail === "" ? head : `${head}\n\n${tail}`;
  return { body, entries };
}

export function renderChangeRegister(entries, max) {
  if (entries.length === 0) return "";
  const cap = Number.isFinite(max) && max > 0 ? Math.floor(max) : CHANGE_REGISTER_MAX;
  return (
    `\n\n${CHANGE_REGISTER_HEADING}\n\n` +
    `> 这张表由插件**自动**维护：每次写台账 / 归档追加一行，只留最近 ${cap} 条` +
    "（`changeRegisterMax` 按配置来源的优先级取值）。\n" +
    `> 已启用 L0 时，可用 \`ledger_log({view:"audit"})\` 查询留存的变更历史。\n\n` +
    entries.join("\n") +
    "\n"
  );
}

export function changeRegisterMaxOf(info) {

  const n = Number(precedenceValue(info, "changeRegisterMax"));
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  return currentSettings().changeRegisterMax;
}

export function modeOf(info) {

  const m = precedenceValue(info, "mode");
  if (typeof m === "string" && MODES.includes(m)) return m;
  const setting = currentSettings().mode;
  return MODES.includes(setting) ? setting : MODE_STEADY;
}

export function triageRequired() {
  return TRIAGE_ALWAYS;
}

export function modeManifestSuspect(info) {
  const m = info?.manifest?.mode;
  return m !== undefined && !(typeof m === "string" && MODES.includes(m));
}

export function bodyLineCount(text) {
  if (typeof text !== "string" || text === "") return 0;
  return countLines(splitChangeRegister(text).body);
}

export function withChangeRegister(text, line, priorText, max) {
  const own = splitChangeRegister(text);
  const seen = new Set(own.entries);
  const kept = [...own.entries];
  if (typeof priorText === "string" && priorText !== "") {
    for (const e of splitChangeRegister(priorText).entries) {
      if (!seen.has(e)) {
        seen.add(e);
        kept.push(e);
      }
    }
  }
  const cap = Number.isFinite(max) && max > 0 ? Math.floor(max) : CHANGE_REGISTER_MAX;
  const next = [line, ...kept].slice(0, cap);
  return own.body + renderChangeRegister(next, cap);
}

export function changeRegisterLine(now, rec) {
  const op = rec.mode === "archive" ? "archive" : rec.mode === "append" ? "append" : "replace";
  const who = rec.tag === undefined ? "(无编号)" : rec.tag;
  return (
    `- ${stampSec(now)} (${op}) [${who}] ` +
    (rec.delta === undefined ? "" : `${rec.delta >= 0 ? "+" : ""}${rec.delta} 行 → `) +
    `${rec.lines} 行` +
    (rec.revision === undefined ? "" : ` · revision→${rec.revision}`)
  );
}

export function lostEntries(currentText, nextText) {
  const norm = (l) =>
    l
      .replace(/^\s*(?:[-*+]|\d+\.)\s+/, "")
      .replace(/\s+/g, " ")
      .trim();

  const have = new Set(entryLines(splitChangeRegister(nextText).body).map(norm));
  const out = [];
  for (const l of entryLines(splitChangeRegister(currentText).body)) {
    const k = norm(l);
    if (k !== "" && !have.has(k)) out.push(l);
  }
  return out;
}

export function lostLines(currentText, nextText) {
  const normLine = (l) => String(l).replace(/\r$/, "").replace(/\s+$/, "");

  const isHeading = (l) => /^\s*#{1,6}\s/.test(l);
  const tally = (text) => {
    const m = new Map();
    for (const raw of splitChangeRegister(text ?? "").body.split(/\r?\n/)) {
      const l = normLine(raw);

      if (l.trim() === "") continue;
      if (isHeading(l)) continue;
      m.set(l, (m.get(l) ?? 0) + 1);
    }
    return m;
  };
  const before = tally(currentText);
  const after = tally(nextText);
  const out = [];
  for (const [l, n] of before) {
    const kept = after.get(l) ?? 0;

    for (let i = kept; i < n; i++) out.push(l);
  }
  return out;
}

export function archiveSegmentOf(priorText, entriesText) {
  const normLine = (l) => String(l).replace(/\r$/, "").replace(/\s+$/, "");
  const toLines = (t) =>
    splitChangeRegister(t ?? "")
      .body.split(/\r?\n/)
      .map(normLine);
  const prior = toLines(priorText);
  const raw = toLines(entriesText);

  if (raw.every((l) => l.trim() === "")) {
    return {
      ok: false,
      why: "entries 里没有任何实际内容（全是空行/空白）。",
      hint: "把要归档的那几行**原样**贴进 entries。",
    };
  }

  let a = 0;
  let b = raw.length;
  while (a < b && raw[a].trim() === "") a += 1;
  while (b > a && raw[b - 1].trim() === "") b -= 1;
  const needle = raw.slice(a, b);

  const at = indexOfSeq(prior, needle);
  if (at < 0) {

    const diag = diagnoseMismatch(prior, needle);
    return {
      ok: false,
      why:
        `entries（${needle.length} 行）在旧的活跃台账里**找不到逐字连续的对应段落**。` +
        "归档要求：`entries` 必须是原文里**一整段连续的真实内容**，不能是拼接、改写或编造的。",
      hint: diag,
    };
  }

  return {
    ok: true,
    startLine: at + 1,
    endLine: at + needle.length,
    lineCount: needle.length,
  };
}

function indexOfSeq(hay, needle) {
  if (needle.length === 0) return -1;
  for (let i = 0; i + needle.length <= hay.length; i++) {
    let all = true;
    for (let j = 0; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) {
        all = false;
        break;
      }
    }
    if (all) return i;
  }
  return -1;
}

function diagnoseMismatch(hay, needle) {
  let best = { matched: 0, at: -1 };
  const maxProbe = Math.min(needle.length, 8);
  for (let i = 0; i + 1 <= hay.length; i++) {
    let k = 0;
    while (k < needle.length && i + k < hay.length && hay[i + k] === needle[k]) k += 1;
    if (k > best.matched) best = { matched: k, at: i };
    if (best.matched >= maxProbe) break;
  }
  if (best.matched === 0 || best.at < 0) {
    return (
      "原文里连第一行都对不上。常见原因：entries 被**改写过**（不是从磁盘复制的）。" +
      "请直接从活跃台账里整段复制，一个字都不要动。"
    );
  }
  const priorLine = hay[best.at + best.matched];
  const entryLine = needle[best.matched];
  const cut = (s) => (s === undefined ? "（已到末尾）" : s.slice(0, 100));
  return (
    `前 ${best.matched} 行对得上，从第 ${best.matched + 1} 行开始不同：\n` +
    `  · 台账原文：${cut(priorLine)}\n` +
    `  · 你交的 entries：${cut(entryLine)}\n` +
    "★ 记住：活跃台账你怎么改都行（那是你的工作底稿）；" +
    "但**归档进去的那一段**必须是原文里原样的一整段。"
  );
}

export function manifestRevision(manifest) {
  return Number.isFinite(manifest?.revision) && manifest.revision >= 0
    ? Math.floor(manifest.revision)
    : 0;
}

export function bumpRevision(root, writerId) {
  try {
    const prev = readManifest(root);
    if (prev === undefined) return undefined;
    const next = preserveManifestFileTag(prev, { ...prev, revision: manifestRevision(prev) + 1, updatedAt: stamp(new Date()) });
    if (typeof writerId === 'string' && writerId) next.lastWriterConversationId = writerId;
    else delete next.lastWriterConversationId;
    const targetRel = manifestFileNameFor(root, next);
    const manifestText = JSON.stringify(next, null, 2) + "\n";
    const w = writeFileAtomic(path.join(root, targetRel), manifestText);
    if (w.ok !== true) return undefined;
    syncManifestMirror(root, next, manifestText);
    return next.revision;
  } catch {
    return undefined;
  }
}

export function writeManifestMode(root, info, mode) {
  try {
    if (!MODES.includes(mode)) return { ok: false, reason: `不认识的模式：${String(mode)}` };
    if (info !== undefined) {
      const unsafeMode = refuseIfMemoryRootUnsafe(info, ["active"]);
      if (unsafeMode !== undefined) return unsafeMode;
    }
    const prev = info?.manifest ?? readManifest(root);
    if (prev === undefined) return { ok: false, reason: "读不到清单" };
    const next = preserveManifestFileTag(prev, { ...prev, mode, updatedAt: stamp(new Date()) });
    const abs = path.join(root, manifestFileNameFor(root, next));
    if (!isUnderReal(root, abs).ok) return { ok: false, reason: "清单路径逃出项目根" };

    const w = writeManifestSynced(root, next);
    if (w.ok !== true) return { ok: false, reason: w.reason };
    if (w.mirror !== undefined && w.mirror.failed !== undefined) {

      return { ok: true, mirrorFailed: w.mirror.failed };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e) };
  }
}

export function compactionServiceFor(ctx, agent) {
  const ok = (v) => v !== undefined && v !== null && typeof v.compactNow === "function";

  for (const scope of [ctx, agent?.ctx]) {
    try {
      const presets = scope?.get?.("agentPresets");
      const viaPresets = presets?.serviceFor?.(agent, "compaction");
      if (ok(viaPresets)) return viaPresets;
    } catch {

    }
  }

  try {
    const viaCtx = ctx?.get?.("compaction");
    if (ok(viaCtx)) return viaCtx;
  } catch {

  }

  try {
    const viaAgent = agent?.ctx?.get?.("compaction");
    if (ok(viaAgent)) return viaAgent;
  } catch {

  }

  return undefined;
}

export function toolCallDeltaOf(event) {
  switch (event?.type) {
    case "assistant/message": {
      const content = event?.data?.message?.content;
      return Array.isArray(content) ? content.filter((b) => b?.type === "tool-call").length : 0;
    }
    case "tool/result":
      return -1;
    default:
      return 0;
  }
}

export function balanceFlagsOf(session, nodes) {
  const flags = [true];
  let inProgress = 0;
  for (const seq of nodes) {
    const event = session?.eventAt?.(seq);
    if (event === undefined || event.seq !== seq) {
      throw new Error(`tool-pairing balance: surface seq ${seq} has no matching session event (corrupt surface)`);
    }
    inProgress += toolCallDeltaOf(event);
    if (inProgress < 0) {
      throw new Error(`tool-pairing balance: tool/result at surface seq ${seq} has no matching tool-call (corrupt surface)`);
    }
    flags.push(inProgress === 0);
  }
  return flags;
}

export function estimateCompressibleTokens(ctx, agent, pressure, since, settings) {
  try {
    const meter = ctx.get("tokenMeter");
    if (meter === undefined || typeof meter.measure !== "function") return undefined;
    const measurement = meter.measure(agent.session);
    const nodeSum = Array.isArray(measurement?.nodes)
      ? measurement.nodes.reduce((s, n) => s + Number(n?.tokens ?? 0), 0)
      : 0;
    if (nodeSum <= 0) return undefined;

    const removeCap = Math.max(1, settings.deltaRemovePoints);
    const removePoints = Math.max(1, Math.min(Math.round((since * 100) / 2), removeCap));
    const retainTokens = Math.max(1, Math.floor(nodeSum - (removePoints / 100) * pressure.window));
    const range = selectIncrementalRange(agent.session, measurement, retainTokens);
    if (range === null) return 0;
    let sum = 0;
    for (const n of measurement.nodes) {
      const seq = Number(n?.seq);
      if (!Number.isFinite(seq)) continue;
      if (seq >= range.start && seq <= range.end) sum += Number(n?.tokens ?? 0);
    }
    return sum;
  } catch {
    return undefined;
  }
}

export function compGateDecision(compressible, minPoints, window, forced) {

  if (forced === true) return { pass: true, why: "manual" };

  if (compressible === undefined) return { pass: true, why: "unmeasurable" };
  const minTokens = (Math.max(0, minPoints) / 100) * window;
  if (compressible < minTokens) return { pass: false, why: "tooSmall" };
  return { pass: true, why: "bigEnough" };
}

export function selectIncrementalRange(session, measurement, retainTokens) {
  const priced = measurement?.nodes;
  if (!Array.isArray(priced) || priced.length === 0) return null;
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes) || nodes.length !== priced.length) return null;

  for (let i = 0; i < nodes.length; i += 1) {
    if (nodes[i] !== priced[i]?.seq) return null;
  }

  const head = session.eventAt(nodes[0]);
  const firstIdx = head?.type === "system/message" ? 1 : 0;

  let accumulated = 0;
  let keepFromIdx = priced.length;
  for (let i = priced.length - 1; i >= 0; i -= 1) {
    accumulated += Number(priced[i]?.tokens ?? 0);
    keepFromIdx = i;
    if (accumulated >= retainTokens) break;
  }
  if (keepFromIdx <= firstIdx) return null;

  const flags = balanceFlagsOf(session, nodes);
  while (keepFromIdx > firstIdx) {
    if (flags[keepFromIdx] === true) break;
    keepFromIdx -= 1;
  }
  if (keepFromIdx <= firstIdx) return null;

  return { start: nodes[firstIdx], end: nodes[keepFromIdx - 1] };
}

export function selectLastTurnRange(session, priced) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) return null;
  if (!Array.isArray(priced) || priced.length !== nodes.length) return null;

  for (let i = 0; i < nodes.length; i += 1) {
    if (nodes[i] !== priced[i]?.seq) return null;
  }

  const typeAt = (seq) => {
    try {
      return session.eventAt(seq)?.type;
    } catch {
      return undefined;
    }
  };

  let startIdx = -1;
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    if (typeAt(nodes[i]) === "user/message") {
      startIdx = i;
      break;
    }
  }
  if (startIdx <= 0) return null;

  let prevUserIdx = -1;
  for (let i = startIdx - 1; i >= 0; i -= 1) {
    if (typeAt(nodes[i]) === "user/message") {
      prevUserIdx = i;
      break;
    }
  }
  if (prevUserIdx < 0) return null;

  let endIdx = nodes.length - 1;

  const headType = typeAt(nodes[0]);
  if (headType === "system/message" && startIdx === 0) startIdx = 1;

  const flags = balanceFlagsOf(session, nodes);

  while (startIdx <= endIdx && flags[startIdx] !== true) startIdx += 1;

  while (endIdx >= startIdx && flags[endIdx + 1] !== true) endIdx -= 1;
  if (startIdx > endIdx) return null;

  if (endIdx - startIdx < 1) return null;
  return { start: nodes[startIdx], end: nodes[endIdx] };
}

export function compactionReachVia(ctx, agent) {
  const ok = (v) => v !== undefined && v !== null && typeof v.compactNow === "function";
  for (const scope of [ctx, agent?.ctx]) {
    try {
      if (ok(scope?.get?.("agentPresets")?.serviceFor?.(agent, "compaction"))) {
        return "agentPresets.serviceFor";
      }
    } catch {

    }
  }
  try {
    if (ok(ctx?.get?.("compaction"))) return "ctx.get";
  } catch {

  }
  try {
    if (ok(agent?.ctx?.get?.("compaction"))) return "agent.ctx.get";
  } catch {

  }
  return null;
}

export function userMsgArchiveRel(info, now) {
  const rel = info?.archiveRel;
  if (typeof rel !== "string" || rel === "") return undefined;
  const { dir: period } = archiveStamp(now, info?.manifest?.archiveWeekMode);
  return `${rel}/${period}/${USER_MSG_ARCHIVE_FILE}`;
}

export function capsuleUserMsgMaxOf() {
  return numOf("capsuleUserMsgMax", CAPSULE_USER_MSG_MAX);
}

export function capsuleErrorMaxOf() {
  return numOf("capsuleErrorMax", CAPSULE_ERROR_MAX);
}

export function trimUserMessagesInPlace(r, cap) {
  if (r === undefined || !Array.isArray(r.userMessages)) return 0;
  if (!Number.isFinite(cap) || cap < 0) return 0;
  if (r.userMessages.length <= cap) return 0;
  const evicted = r.userMessages.slice(cap);
  r.userMessages.length = cap;
  if (!Array.isArray(r.evictedUserMessages)) r.evictedUserMessages = [];
  r.evictedUserMessages.push(...evicted);
  return evicted.length;
}

export function trimErrorsInPlace(r, cap) {
  if (r === undefined || !Array.isArray(r.errors)) return 0;
  if (!Number.isFinite(cap) || cap < 0) return 0;
  if (r.errors.length <= cap) return 0;
  r.errors.length = cap;
  return 1;
}

export function countChildDirs(projectRoot) {
  let entries;
  try {
    entries = fs.readdirSync(projectRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  let n = 0;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (NOT_A_SUBPROJECT_RE.test(e.name)) continue;
    n += 1;
  }
  return n;
}

export function capsuleFileStamp(now) {
  const p = (n) => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}` +
    `-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  );
}

export function persistCapsule(root, info, sid, snap, opts) {

  const unsafeCapsule = refuseIfMemoryRootUnsafe(info, ["logDir"]);
  if (unsafeCapsule !== undefined) return unsafeCapsule;
  if (typeof snap !== "string" || snap.trim() === "") {
    return { ok: false, reason: "胶囊是空的（没有素材可存）" };
  }
  const now = opts?.at instanceof Date ? opts.at : new Date();

  const relDir = capsuleDirRel(info, now);
  if (relDir === undefined) {
    return { ok: false, reason: "这个项目没启用活动日志 ⇒ 按约定不往项目里写文件" };
  }

  const memBase = memoryBaseOf(info, root);
  const absDir = path.resolve(memBase, relDir);

  if (!isUnderReal(memBase, absDir).ok) {
    return { ok: false, reason: "胶囊目录路径逃出项目根" };
  }
  const src =
    opts?.source === "command" ? "手动（命令）"
    : opts?.source === "card" ? "手动（卡片）"
    : opts?.source === "manual" ? "手动（工具）"
    : opts?.source === "auto:70%" ? autoFullLabel()
    : opts?.source === "auto:delta" ? "自动（增量）"

    : typeof opts?.source === "string" && opts.source !== "" ? hfSourceShort(opts.source)
    : "未知来源";
  const tag = tagOfId(sid);
  const rel = `${relDir}/${capsuleFileStamp(now)}-${tag}.md`;
  const abs = path.resolve(memBase, rel);
  if (!isUnderReal(memBase, abs).ok) return { ok: false, reason: "胶囊文件路径逃出项目根" };
  const body =
    `# 逐字胶囊 · ${stampSec(now)} · [${tag}]\n\n` +
    `> **来源**：${src}\n` +
    `> **会话**：\`${sid}\`\n` +
    "> **这是什么**：压缩**前那一瞬**的逐字素材（你的原话 / 报错原文 / 器物索引 / 去哪重读）。\n" +
    "> 它不参与归档，恢复和回查可用其中的相关片段；核对时直接读它 ——\n" +
    "> 它比摘要可靠，因为它是**原件**而不是对原件的复述。\n\n" +
    snap +
    "\n";
  try {
    ensureDir(absDir);

    try {
      fs.writeFileSync(abs, body, { encoding: "utf8", flag: "wx" });
      return { ok: true, rel };
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      for (let i = 2; i <= 99; i += 1) {
        const relN = `${relDir}/${capsuleFileStamp(now)}-${tag}-${i}.md`;
        const absN = path.resolve(memBase, relN);
        if (!isUnderReal(memBase, absN).ok) throw new Error("胶囊重命名路径逃出记忆根");
        try {
          fs.writeFileSync(absN, body, { encoding: "utf8", flag: "wx" });
          return { ok: true, rel: relN };
        } catch (e2) {
          if (e2?.code !== "EEXIST" || i === 99) throw e2;
        }
      }
    }
  } catch (e) {
    return { ok: false, reason: `写胶囊失败：${String(e?.message ?? e)}` };
  }
}

export function persistStash(root, info, sid, items, opts) {

  const unsafeStash = refuseIfMemoryRootUnsafe(info);
  if (unsafeStash !== undefined) return unsafeStash;
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, count: 0, reason: "没有要「落」的条目" };
  }

  if (info?.activeRel === undefined) {
    return { ok: false, count: 0, reason: "这个项目还没有台账 ⇒ 按约定不往项目里写文件" };
  }
  const now = opts?.at instanceof Date ? opts.at : new Date();
  const { dir: period } = archiveStamp(now, info?.manifest?.archiveWeekMode);
  const relDir = `${STASH_DIR}/${period}`;

  const memBaseS = memoryBaseOf(info, root);
  const absDir = path.resolve(memBaseS, relDir);
  if (!isUnderReal(memBaseS, absDir).ok) return { ok: false, count: 0, reason: "只存目录路径逃出项目根" };

  const tag = tagOfId(sid);
  const rel = `${relDir}/${capsuleFileStamp(now)}-${tag}.md`;
  const abs = path.resolve(memBaseS, rel);
  if (!isUnderReal(memBaseS, abs).ok) return { ok: false, count: 0, reason: "只存文件路径逃出项目根" };

  const src =
    opts?.source === "auto:delta" ? "自动（增量压缩前）"
    : opts?.source === "auto:70%" ? autoFullLabelBefore()
    : opts?.source === "manual" ? "手动（工具）"
    : typeof opts?.source === "string" && opts.source !== "" ? hfSourceShort(opts.source)
    : "未知来源";

  const rows = items
    .map((it) => {
      const what = String(it?.what ?? "").trim();
      if (what === "") return "";
      const why = String(it?.why ?? "").trim();
      const where = String(it?.where ?? "").trim();
      return (
        `- **${what}**\n` +
        (why === "" ? "" : `  - 为什么留着：${why}\n`) +
        (where === "" ? "" : `  - 去哪查：${where}\n`)
      );
    })
    .filter((x) => x !== "")
    .join("");
  if (rows === "") return { ok: false, count: 0, reason: "条目全是空的" };

  const body =
    `# 只存单 · ${stampSec(now)} · [${tag}]\n\n` +
    `> **来源**：${src}\n` +
    `> **会话**：\`${sid}\`\n` +
    `> **这是什么**：压缩时被判为「**以后可能要查、但不该占上下文**」的东西。\n` +
    "> 它不参与归档，可按需检索；相关时只摘录片段。\n" +
    (Number.isFinite(opts?.kept) || Number.isFinite(opts?.dropped)
      ? `> **同一次分流的其余去向**：留在上下文 ${opts?.kept ?? 0} 条 · 丢掉 ${opts?.dropped ?? 0} 条。\n`
      : "") +
    "\n" +
    rows;

  try {
    ensureDir(absDir);

    try {
      fs.writeFileSync(abs, body, { encoding: "utf8", flag: "wx" });
      return { ok: true, rel, count: items.length };
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      for (let i = 2; i <= 99; i += 1) {
        const relN = `${relDir}/${capsuleFileStamp(now)}-${tag}-${i}.md`;
        const absN = path.resolve(memBaseS, relN);
        if (!isUnderReal(memBaseS, absN).ok) throw new Error("只存单重命名路径逃出记忆根");
        try {
          fs.writeFileSync(absN, body, { encoding: "utf8", flag: "wx" });
          return { ok: true, rel: relN, count: items.length };
        } catch (e2) {
          if (e2?.code !== "EEXIST" || i === 99) throw e2;
        }
      }
    }
  } catch (e) {
    return { ok: false, count: 0, reason: `写只存单失败：${String(e?.message ?? e)}` };
  }
}
