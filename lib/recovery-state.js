// Both STATE.md and post-compaction recovery use this reader. No dependency on
// the tool registry: v5-state is also used on its own by the file tools.
import fs from 'node:fs';
import path from 'node:path';
import { isAbsoluteAnywhere, isUnderReal, readTextSafe } from './base.js';

export const RECENT_WORK_MAX = 6;
// DSH 和 Core 共用。补漏时只给答复判据，不重发全套工具清单。
export const TURN_CLOSE_ORDER =
  '正式答复前，先完成工作、验证、任务状态更新和文件交付等其他工具调用，再依次收尾：`ledger_write` → `ledger_log_write`（启用 L1 时）→ `ledger_triage`。只补缺项或新增进展，不重复已成功且仍有效的操作。';
export const NO_RESTATE_AFTER_OBLIGATION =
  '以本轮最新用户请求为准，进度、计划、过程说明和工具回执都不算正式答复。' +
  '尚未正式答复：继续完成原任务，收尾后必须完整回答用户一次，不能用回执或空回复代替。' +
  '已经正式答复：尽量不再调用工具；确需补漏时只补缺项，不再追加任何文字，不复述结论，也不发一行回执，以免客户端折叠正文。\n';
export const RECOVERY_CHECK = '摘要不是回执。先核文件、分支/版本、条件和成功回执；未变复用，不要重做，变化只复验受影响部分。已发未确认先查实际结果；只读检查可重跑，发布、删除等副作用仍不明先问。';

export function recoveryLogDir(info) {
  // An explicit undefined from inspect means disabled or rejected, not fallback.
  const dir = info && typeof info === 'object' && 'logRel' in info ? info.logRel : info?.manifest?.logDir;
  return typeof dir === 'string' && dir && !isAbsoluteAnywhere(dir) ? dir : undefined;
}

// Preserve both ends of paths and avoid splitting a UTF-16 surrogate pair.
export function clipField(value, max) {
  const s = typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim() : '';
  if (max <= 0) return '';
  if (s.length <= max) return s;
  const left = Math.floor(max / 2);
  return s.slice(0, left).replace(/[\uD800-\uDBFF]$/, '') + '…' +
    s.slice(s.length - (max - left - 1)).replace(/^[\uDC00-\uDFFF]/, '');
}

function parseL1(raw) {
  // Core uses (L1:shortId), DSH appends a full [sid:...] to an unqualified (L1).
  // A truncated identifier can collide across clients. It is only a display hint.
  const m = /^-\s+(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\s+\(L1(?::([\w.-]{1,64}))?\)\s+(.+)$/.exec(raw.trim());
  if (!m) return;
  const at = m[1];
  // Validate the calendar without interpreting local timestamps as UTC instants.
  const date = new Date(at.replace(' ', 'T') + 'Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19).replace('T', ' ') !== at) return;
  const shortId = m[2] && m[2] !== 'unknown' ? m[2] : undefined;
  const parts = m[3].split(/｜\s*(?=(?:要什么|做了什么|改了|卡点|下一步)：|\[sid:)/);
  const tag = parts.length > 1 && /^\[sid:([^\]\s]+)\]$/.exec(parts.at(-1));
  let sessionId;
  if (tag) {
    try {
      const decoded = decodeURIComponent(tag[1]);
      if (!m[2] && !/[\r\n]/.test(decoded)) sessionId = decoded;
    } catch { /* unknown provenance */ }
    parts.pop();
  }
  const title = parts.shift().trim();
  if (!title) return;
  const field = label => parts.find(p => p.startsWith(label))?.slice(label.length).trim();
  return { at, title, sessionId, shortId, did: field('做了什么：'), files: field('改了：'), issues: field('卡点：'), next: field('下一步：') };
}

// File timestamps are not event timestamps (copying/restoring rewrites them).
// For equal seconds use numeric year/week/shard and finally append order.
const natural = new Intl.Collator('en', { numeric: true });
function newest(a, b) {
  return b.at.localeCompare(a.at) || natural.compare(b.period, a.period) || b.shard - a.shard ||
    b.line - a.line || b.rel.localeCompare(a.rel);
}

function retain(rows, row) {
  if (rows.length === RECENT_WORK_MAX && newest(row, rows.at(-1)) >= 0) return;
  rows.push(row);
  rows.sort(newest);
  if (rows.length > RECENT_WORK_MAX) rows.pop();
}

/** Bounded output even for a long-running project. A newer parallel task must
 * not displace a matching session's latest event or inherit its authority. */
export function readRecoveryL1(base, info, currentSid) {
  const dir = info?.logLevels?.L1 === false ? undefined : recoveryLogDir(info);
  const own = [], references = [];
  let count = 0, unreadable = 0, invalid = 0;
  if (!dir || !base) return { count, rows: [], unreadable, invalid };
  const root = path.resolve(base, dir);
  if (!isUnderReal(base, root).ok) return { count, rows: [], unreadable: 1, invalid };
  function walk(folder, depth) {
    let items;
    try { items = fs.readdirSync(folder, { withFileTypes: true }); }
    catch (err) { if (depth || err.code !== 'ENOENT') unreadable++; return; }
    for (const item of items) {
      const match = /^L1-turns(?:-(\d{3,}))?\.md$/i.exec(item.name);
      if (!match && !item.isDirectory()) continue;
      const abs = path.join(folder, item.name);
      if (item.isSymbolicLink() || !isUnderReal(root, abs).ok) { unreadable++; continue; }
      if (item.isDirectory() && !match) {
        // Also covers older YYYY-Wnn and flat layouts. Do not enter capsules.
        if (depth < 3 && /^(?:\d{4}-(?:\d\d|W\d+)|week\d+)$/i.test(item.name)) walk(abs, depth + 1);
        continue;
      }
      const text = item.isFile() ? readTextSafe(abs) : undefined;
      if (text === undefined) { unreadable++; continue; }
      const rel = path.relative(base, abs).replaceAll('\\', '/');
      const period = path.relative(root, folder);
      const shard = Number(match[1] || 1);
      let line = 0;
      for (const raw of text.split('\n')) {
        line++;
        const event = parseL1(raw);
        if (!event) { if (/^\s*-\s/.test(raw)) invalid++; continue; }
        count++;
        const mine = !!currentSid && currentSid === event.sessionId;
        retain(mine ? own : references, { ...event, rel, period, shard, line, mine });
      }
    }
  }
  walk(root, 0);
  // Up to six entries, at most half a page of cross-session/untagged history.
  // Always retain the newest project event, including when the local slot is full.
  const rows = own.slice(0, RECENT_WORK_MAX - (references.length ? 1 : 0));
  rows.push(...references.slice(0, Math.min(RECENT_WORK_MAX / 2, RECENT_WORK_MAX - rows.length)));
  return { count, rows: rows.sort(newest), unreadable, invalid };
}

export function recoveryScope(event) {
  return event.mine ? '本会话' : event.sessionId ? `交接参考 ${clipField(event.sessionId, 24)}` :
    event.shortId ? `交接参考·短号 ${event.shortId}` : '项目参考·会话未知';
}
