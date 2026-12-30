// A disposable, process-local LRU. No project files, DSH stores, or sidecars are
// written. A miss, eviction, or a disabled cache takes the same read-only path.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const cache = new Map();
const MAX_WEIGHT = 64 * 1024 * 1024;
let weight = 0;

export function fileStamp(st) {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.birthtimeNs}:${st.mode}:${st.nlink}`;
}

function evict(key) {
  const old = cache.get(key);
  if (old) {
    weight -= old.cost;
    cache.delete(key);
  }
}

export function cachedFile(key, stamp, build, enabled) {
  const old = cache.get(key);
  evict(key);
  const hit = enabled && old?.stamp === stamp;
  const value = hit ? old.value : build();
  // Charge strings at UTF-16 width, plus per-file and per-segment bookkeeping.
  // Do not keep a giant string alive via a single slice: evict whole files.
  const cost = 1024 + 2 * key.length + value.cost;
  if (enabled && cost <= MAX_WEIGHT) {
    while (weight + cost > MAX_WEIGHT) evict(cache.keys().next().value);
    cache.set(key, { stamp, value, cost });
    weight += cost;
  }
  return { value, hit };
}

export function assertFile(ok, code) {
  if (!ok) throw Object.assign(new Error(code), { code });
}

// Check the opened descriptor against the inventory *before* consuming bytes.
// In particular, a rename or in-place update midway through a read must not
// publish a mixture of old text and new metadata under either version.
// allowHardlink is granted only by the index, and only for a memory file whose
// every other link was proven to live outside the project (a sync client).
export function readVerified(abs, real, st, allowHardlink = false) {
  assertFile(st.isFile() && (allowHardlink || st.nlink === 1n), 'unsafe-file');
  const stamp = fileStamp(st);
  const fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const unchanged = () => fileStamp(fs.fstatSync(fd, { bigint: true })) === stamp;
    assertFile(unchanged() && path.relative(real, fs.realpathSync.native(abs)) === '', 'changed');
    const bytes = Buffer.allocUnsafe(Number(st.size));
    let pos = 0;
    while (pos < bytes.length) {
      const n = fs.readSync(fd, bytes, pos, bytes.length - pos, pos);
      assertFile(n > 0, 'changed');
      pos += n;
    }
    assertFile(unchanged() && fileStamp(fs.lstatSync(abs, { bigint: true })) === stamp, 'changed');
    assertFile(!bytes.includes(0), 'binary');
    const version = createHash('sha256').update(bytes).digest('hex');
    // Retain the BOM as a character, so offsets and concatenation match the file.
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { raw, version };
  } finally { fs.closeSync(fd); }
}

const mask = value => value.replace(/[^\r\n]+/g, run => '*'.repeat(run.length));

/** Best-effort masking in addition to the path denylist, *before* splitting,
 * title extraction and caching. Preserve UTF-16 offsets and all line endings. */
export function redactContinuityText(text) {
  return String(text ?? '')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, mask)
    .replace(/(\b(?:authorization|(?:set-)?cookie)[ \t]*:[ \t]*)[^\r\n]+/gi, (s, prefix) => prefix + mask(s.slice(prefix.length)))
    .replace(/(\b(?:bearer|basic)[ \t]+)[a-z0-9_.+\/=~-]+/gi, (s, prefix) => prefix + mask(s.slice(prefix.length)))
    .replace(/(\b[a-z][\w+.-]{0,30}:\/\/)[^\s\/@]+@/gi, (s, prefix) => prefix + mask(s.slice(prefix.length, -1)) + '@')
    .replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_[\w-]{8,}|github_pat_[\w-]+|sec_[\w-]{8,}|xox[baprs]-[\w-]+|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{30,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g, mask)
    .replace(/((?:\b(?:[\w-]{1,48}[_-])?(?:(?:api|access|private)[_ -]?key|(?:access|refresh|auth|id|session)?[_-]?token|password|passwd|pwd|passphrase|(?:client|access)?[_-]?secret(?:[_-]?key)?|authorization|(?:set-)?cookie|credentials?)|密码|密钥|秘钥|私钥|令牌|口令|凭据)["'`]?[ \t]*[:=：][ \t]*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`[^`\r\n]*`|[^\s,;&}]+)/gi,
      (s, prefix) => prefix + mask(s.slice(prefix.length)));
}

const SEGMENT_CHARS = 6144;
const SEGMENT_LINES = 128;

function segmentHeading(text, fallback) {
  const head = text.slice(0, SEGMENT_CHARS).replace(/^\uFEFF/, '').replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
  return (head.match(/^#{1,6}[ \t]+([^\r\n]+)/m)?.[1] ?? fallback ?? head.match(/\S[^\r\n]*/)?.[0] ?? '')
    .replace(/<!--(?:dsh|ledger)-id:.*?-->/g, '').replace(/\*\*|`/g, '').trim().slice(0, 120);
}

/** Lossless (except masking) and non-overlapping. Line/column endpoints are
 * inclusive and 1-based. Offsets are half-open JS string offsets. Oversized
 * lines split without breaking surrogate pairs or CRLF. */
export function segmentFile(raw, meta) {
  const text = redactContinuityText(raw);
  const redacted = text !== raw;
  const title = segmentHeading(text) || path.posix.basename(meta.ref);
  const parts = [];
  let start = 0, startLine = 1, startColumn = 1;
  let line = 1, lineStart = 0;
  const emit = (end, endLine, endColumn) => {
    const chunk = text.slice(start, end);
    parts.push(Object.freeze({ ...meta, redacted, title: parts.length ? segmentHeading(chunk, title) : title,
      text: chunk, startLine, endLine, startColumn, endColumn, startOffset: start, endOffset: end }));
    start = end;
  };
  const breaks = /\r\n?|\n/g;
  let previousEnd = 1;
  while (lineStart < text.length) {
    const br = breaks.exec(text);
    const end = br ? breaks.lastIndex : text.length;
    const columns = (br?.index ?? end) - lineStart;
    if (lineStart > start && (end - start > SEGMENT_CHARS || line - startLine >= SEGMENT_LINES)) {
      emit(lineStart, line - 1, previousEnd);
      startLine = line;
      startColumn = 1;
    }
    while (end - start > SEGMENT_CHARS) {
      let cut = Math.min(start + SEGMENT_CHARS, lineStart + columns - 1);
      if (/[\uD800-\uDBFF]/.test(text[cut - 1])) cut--;
      emit(cut, line, cut - lineStart);
      startLine = line;
      startColumn = cut - lineStart + 1;
    }
    previousEnd = Math.max(1, columns);
    lineStart = end;
    line++;
  }
  if (start < text.length) emit(text.length, line - 1, previousEnd);
  return { parts, redacted, cost: text.length * 2 + parts.length * 768 };
}
