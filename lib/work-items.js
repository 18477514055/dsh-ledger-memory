/** Stable items are opt-in. A heading, completion emoji or V5 cooling score
 * alone never grants permission to remove free-form text. */
import fs from 'node:fs';
import path from 'node:path';
import { countLines, isAbsoluteAnywhere } from './base.js';
import { splitChangeRegister, numOf } from './part1.js';
import { CHANGE_REGISTER_HEADING, MAX_READ_CHARS } from './defs.js';
import { extractV5ActiveBlocks, v5TaskRelevanceOf } from './v5-cooling.js';
import { parseV5Header } from './v5-protocol.js';
import { digest, revOf, check, failWork, optionalText, safeFile, checkedBody, listRefs, makeRecord,
  loadRecord, savePending, completeRecord, pendingResult, archiveCopy, WORK_READ } from './work-storage.js';

const plain = { type: 'string' };
const idPattern = '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$';
const required = ['id', 'goal', 'progress', 'gap', 'next', 'evidence', 'status'];
const statuses = ['active', 'blocked', 'paused', 'done', 'cancelled'];
export const workItemSchema = {
  type: 'object', required, additionalProperties: false,
  description: 'One complete current snapshot, instead of content. Stable exact id; never guess a match. Single-line fields except process. Use empty gap/next when finished. Provide ifRevision on update. Only independent, verified items can cool under pressure.',
  properties: {
    id: { type: 'string', pattern: idPattern }, goal: plain, progress: plain, gap: plain, next: plain, evidence: plain,
    status: { type: 'string', enum: statuses },
    process: { type: 'string', description: 'Append this process log to the journal exactly once.' },
    reason: { type: 'string', description: 'Explicit long-term reason. Include conditions, or give the exact existing decisionId instead; never invent a user opinion.' },
    conditions: plain, decisionId: { type: 'string', pattern: '^D[0-9]+$' },
    dependencies: { type: 'array', items: { type: 'string', pattern: idPattern }, description: 'Outstanding work IDs. Explicit [] confirms independence; omitted means unknown.' },
    receipt: { type: 'object', required: ['path', 'quote'], additionalProperties: false,
      description: 'Memory-relative .md/.log/.txt/.jsonl evidence with one exact standalone line: [ID] PASS, [ID] 验收通过 or [ID] 用户确认取消. Never a command.',
      properties: { path: plain, quote: plain } },
    cancelledByUser: { type: 'boolean' }, pinned: { type: 'boolean' },
  },
};
export const workActions = {
  workAction: { type: 'string', enum: ['list', 'read', 'merge', 'restore', 'maintain'],
    description: 'list pending + history or read a workRef (paged). merge pending or restore an absent historical item only after reviewing the current ifRevision. For manual reconciliation pass reviewed full newActive AND activeHash from read. maintain retries safe cooling; never silently applies drafts.' },
  workRef: plain, activeHash: plain,
  cursor: { type: 'integer', minimum: 0, description: 'Next record offset for list, or character offset for read.' },
};
export const capOf = info => Math.floor(info.maxActiveLines * 6 / 5);
export const pressure = (info, text) => countLines(text) > info.maxActiveLines || text.length > numOf('maxReadChars', MAX_READ_CHARS);
const idRe = new RegExp(idPattern);
const heading = /^## 事项 \[([A-Za-z0-9_.-]+)\] · /;
const marker = /<!-- work:([a-f0-9]{32}) -->$/;
const reserved = /<!--\s*(?:work:|ledger-work:|dsh-id:|ledger-id:|ledger-memory-fp:|dsh-ledger-fp:)|(?:ledger|dsh)-fp-(?:link|front)|## 变更登记（插件自动维护）/i;
const oneLine = s => typeof s === 'string' && !/[\r\n\u0000]/.test(s) && !reserved.test(s);
const mismatch = { stale: true };

function normalize(input) {
  check(input && typeof input === 'object' && !Array.isArray(input), 'workItem 必须为独立事项对象。');
  const item = {};
  for (const k of Object.keys(input).sort()) {
    check(Object.hasOwn(workItemSchema.properties, k), `未识别的事项字段 ${k}，请核对原文。`);
    const v = input[k];
    if (k === 'receipt') {
      check(v && Object.keys(v).length === 2 && oneLine(v.path) && oneLine(v.quote) && v.path && v.quote.trim(), '回执需给出 path 和逐字 quote。');
      item.receipt = { path: v.path, quote: v.quote };
      continue;
    } else if (k === 'dependencies') check(Array.isArray(v) && v.every(x => typeof x === 'string' && idRe.test(x)), '依赖必须是稳定编号。');
    else if (k === 'pinned' || k === 'cancelledByUser') check(typeof v === 'boolean', `${k} 必须是布尔值。`);
    else if (k === 'process') check(typeof v === 'string' && !reserved.test(v), '过程含保留标记，请核对。');
    else check(oneLine(v), `${k} 必须是单行，测试过程请放 process。`);
    item[k] = v;
  }
  check(required.every(k => typeof item[k] === 'string') && idRe.test(item.id) && statuses.includes(item.status) &&
    item.goal.trim() && item.progress.trim() && item.evidence.trim() && (!item.decisionId || /^D\d+$/.test(item.decisionId)),
  '请提供明确 id、goal、progress、gap、next、evidence、status；不按标题猜测同一事项。');
  return item;
}

function render(r) {
  const i = r.item;
  return [`## 事项 [${i.id}] · ${i.goal}`, `- 进展：${i.progress}`, `- 缺口：${i.gap || '无'}`,
    `- 下一步：${i.next || '无'}`, `- 证据：${i.evidence}${r.decisionId ? ` · 决策 ${r.decisionId}` : ''}`,
    `- 状态：${i.status} · 未决依赖：${i.dependencies?.join(',') ?? '未知'}${i.dependencies?.length === 0 ? '无' : ''}` +
      `${r.pinned ? ' <!-- v5:pinned -->' : ''} <!-- work:${r.ref} -->`].join('\n');
}
function activeSnapshot(info, allowMissing = false) {
  check(info.manifest && info.activeRel, '事项需要已登记的项目台账。');
  const raw = optionalText(safeFile(info, info.activeRel, false, WORK_READ));
  check(raw !== undefined || allowMissing, '未读取到活跃台账，不能推断为空，请先核实。');
  const text = checkedBody(info, raw ?? '', 'active');
  if (text.includes(CHANGE_REGISTER_HEADING)) {
    check(text.indexOf(CHANGE_REGISTER_HEADING) === text.lastIndexOf(CHANGE_REGISTER_HEADING) &&
      extractV5ActiveBlocks(text).some(b => b.heading === CHANGE_REGISTER_HEADING), '登记区边界不清，保留原文。');
  }
  return { raw, text, body: splitChangeRegister(text).body, hash: digest(raw ?? '') };
}
function locate(body, id) {
  const matches = extractV5ActiveBlocks(body).filter(b => heading.exec(b.heading)?.[1] === id);
  const mentions = body.split(/\r?\n/).filter(l => l.trimStart().startsWith(`## 事项 [${id}]`));
  check(matches.length <= 1 && mentions.length === matches.length, `事项 ${id} 重号、标题被改或在示例中，未自动合并。`, { ambiguous: true });
  return matches[0];
}
function originalVersion(info, block) {
  const ref = marker.exec(block.text)?.[1];
  const record = ref && loadRecord(info, 'history', ref);
  check(record?.item && !record.manual && render(record) === block.text, '事项与历史原件不一致或混入其他内容，未自动合并。', { ambiguous: true });
  return record;
}
function upsert(body, block, text) {
  if (!block) return body ? body + (body.endsWith('\n') ? '\n' : '\n\n') + text : text;
  const lines = body.split('\n');
  lines.splice(block.startIdx, countLines(block.text), ...(text ? text.split('\n') : []));
  return lines.join('\n');
}

function decisions(info, id) {
  const rows = [];
  if (info.decisionsDir) {
    const dir = safeFile(info, info.decisionsDir, false, WORK_READ);
    let names;
    try { names = id ? [`${id}.md`] : fs.readdirSync(dir); }
    catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    for (const filename of names) {
      if (!/^D\d+\.md$/i.test(filename)) continue;
      const key = filename.slice(0, -3);
      const raw = optionalText(safeFile(info, path.join(info.decisionsDir, filename), false, WORK_READ));
      if (raw === undefined && id) continue;
      check(raw !== undefined, `决策 ${key} 读取失败。`);
      rows.push({ key, text: checkedBody(info, raw, 'decisions', key).trim() });
    }
  } else {
    check(info.decisionsRel, '未登记决策记录，理由保留待整理。');
    const raw = optionalText(safeFile(info, info.decisionsRel, false, WORK_READ)) ?? '';
    for (const b of extractV5ActiveBlocks(checkedBody(info, raw, 'decisions'))) {
      const key = /^##\s+(D\d+)(?!\d)/.exec(b.heading)?.[1];
      if (key && (!id || id === key)) rows.push({ key, text: b.text.trim() });
    }
  }
  return rows;
}
const reasonLines = i => `- 理由：${i.reason}\n- 成立条件：${i.conditions}`;
// Reuse the actual Markdown fence rules: a temporary heading is addressable
// exactly when this line is outside an example. No source is changed.
function outsideFence(lines, n) {
  return extractV5ActiveBlocks([...lines.slice(0, n), '## probe'].join('\n')).some(b => b.startIdx === n);
}
function matchesReason(text, i) {
  const pair = reasonLines(i);
  const at = `\n${text}\n`.indexOf(`\n${pair}\n`);
  if (at < 0) return false;
  const lines = text.split('\n');
  const index = lines.indexOf(`- 理由：${i.reason}`);
  return index >= 0 && lines[index + 1] === `- 成立条件：${i.conditions}` && outsideFence(lines, index);
}
function verifyDecision(info, record) {
  if (!record.decisionId) return;
  const rows = decisions(info, record.decisionId);
  check(rows.length === 1, `决策 ${record.decisionId} 缺失或重号。`);
  const text = rows[0].text;
  const header = parseV5Header(text);
  check(['active', 'legacy'].includes(header.status) && !header.replacedBy && !/^##[^\n]*(?:已废弃|已否决|已替代|停止使用)/.test(text) &&
    (!record.decisionHash || digest(text) === record.decisionHash) &&
    (!record.item.reason || matchesReason(text, record.item)),
  `决策 ${record.decisionId} 内容、条件或有效状态不匹配，不猜测关联。`);
  return digest(text);
}
function prepareDecision(info, record, prior, write) {
  const i = record.item;
  check(Boolean(i.reason?.trim()) === Boolean(i.conditions?.trim()) && (!i.reason || i.reason.trim()), '长期理由与成立条件需同时明确；请核对后整理。');
  let decisionId = record.decisionId || i.decisionId || (!i.reason ? prior?.decisionId : undefined);
  if (!decisionId && i.reason) {
    const rows = decisions(info);
    const matches = rows.filter(row => matchesReason(row.text, i));
    check(matches.length <= 1, '同一理由与条件对应多张决策，请明确 decisionId。', { ambiguous: true });
    decisionId = matches[0]?.key;
    if (!decisionId) {
      const n = rows.reduce((max, row) => Math.max(max, Number(row.key.slice(1))), 0) + 1;
      check(Number.isSafeInteger(n), '无法安全分配新决策编号。');
      decisionId = `D${n}`;
      write({ target: 'decisions', mode: 'append',
        content: `## ${decisionId} · ${i.goal}\n\n${reasonLines(i)}\n- 证据：${i.evidence}\n- 原始事项：[${i.id}] · ledger_archive({workAction:"read",workRef:"${record.ref}"})\n`,
        v5: { status: 'active', confidence: 'unverified', summary: i.goal, rationale: i.reason, triggers: [i.id] } });
    }
  }
  if (!decisionId) return record;
  const linked = { ...record, decisionId };
  if (!i.reason && !i.decisionId && prior?.decisionHash) linked.decisionHash = prior.decisionHash;
  return { ...linked, decisionHash: verifyDecision(info, linked) };
}
function journal(info, r, write) {
  if (!r.item.process?.trim()) return;
  check(info.journalRel, '未登记流水，原过程保全待合并。');
  const read = () => checkedBody(info, optionalText(safeFile(info, info.journalRel, false, WORK_READ)) ?? '', 'journal').replace(/\r\n/g, '\n');
  const mark = `<!-- work:${r.ref} -->`;
  const entry = `## ${r.created} · 事项 [${r.item.id}] ${mark}\n\n${r.item.process.replace(/\r\n/g, '\n')}\n\n<!-- /work:${r.ref} -->`;
  if (!read().includes(mark) && write) write({ target: 'journal', mode: 'append', content: entry });
  const current = read();
  check(current.includes(entry) && current.indexOf(mark) === current.lastIndexOf(mark), '过程流水存在残缺或重号，保留现场，先核对。');
}

function sameRevision(info, args) {
  check(Number.isSafeInteger(args.ifRevision) && args.ifRevision === revOf(info),
    `请先回读当前版本再操作（当前 revision=${revOf(info)}）。`, { ...mismatch, currentRevision: revOf(info) });
}
function preparedCommit(ctx, info, r, snapshot, body, hotState, guards) {
  let current = r;
  try {
    const result = ctx.write({ target: 'active', mode: 'replace', content: body, hotState, ifRevision: revOf(info) }, {
      expectedRaw: snapshot.raw, managed: true,
      prepare: raw => {
        const prepared = { ...current, preparedBase: snapshot.hash, resultHash: digest(raw) };
        savePending(info, prepared, current);
        current = prepared;
        guards?.();
      },
    });
    if (!result.ok) return pendingResult(current, result);
    check(current.resultHash && digest(optionalText(safeFile(info, info.activeRel, false, WORK_READ)) ?? '') === current.resultHash,
      '写后版本变化，先核实现有状态，不要重复追加。', mismatch);
    completeRecord(info, current);
    return { ...result, changed: true, workRef: current.ref,
      ...(current.item ? { workId: current.item.id } : {}), ...(current.decisionId ? { decisionId: current.decisionId } : {}) };
  } catch (e) { return pendingResult(current, failWork(e)); }
}

function alreadyApplied(info, r, snapshot) {
  if (!r.resultHash) return;
  if (r.resultHash !== snapshot.hash) {
    if (!r.item || r.manual || locate(snapshot.body, r.item.id)?.text !== render(r)) return;
    verifyDecision(info, r); journal(info, r);
  }
  completeRecord(info, r);
  return { ok: true, changed: true, recovered: true, workRef: r.ref, revision: revOf(info), relative: info.activeRel };
}

export function writeItem(ctx, info, args, pending) {
  const i = normalize(args.workItem);
  const snapshot = activeSnapshot(info);
  const pendingRefs = listRefs(info, 'pending', i.id);
  const original = JSON.stringify(i, null, 2) + (i.process ? `\n\n## 过程原文\n\n${i.process}` : '');
  const priorDraft = pending ?? pendingRefs.map(ref => loadRecord(info, 'pending', ref)).find(r => r.original === original);
  if (priorDraft) {
    const recovered = alreadyApplied(info, priorDraft, snapshot);
    if (recovered) return recovered;
  }
  let r = priorDraft;
  try {
    const block = locate(snapshot.body, i.id);
    const prior = block && originalVersion(info, block);
    if (!r && prior?.original === original) return { ok: true, changed: false, duplicate: true, workRef: prior.ref,
      workId: i.id, revision: revOf(info), ...prior.decisionId && { decisionId: prior.decisionId } };
    if (prior && args.ifRevision === undefined) sameRevision(info, args);
    if (args.ifRevision !== undefined && !(priorDraft && priorDraft.baseHash === snapshot.hash && priorDraft.revision === args.ifRevision)) sameRevision(info, args);
    check(!r || (r.previous ?? null) === (prior?.ref ?? null), '原事项已被其他版本更新，不代为覆盖。', mismatch);
    check(!r?.manual && !r?.ambiguous, '已有待人工核实原件，请使用 merge 和已审阅的 newActive。', { ambiguous: true });
    check(prior || !listRefs(info, 'history', i.id).length, '该编号存在历史但已不在现场；请核对历史版本并按需 restore。', mismatch);
    if (!r) {
      r = makeRecord(info, { item: i, pinned: i.pinned ?? prior?.pinned ?? false, previous: prior?.ref ?? null,
        revision: revOf(info), baseHash: snapshot.hash }, original, ctx.session);
      savePending(info, r);
    }
    check(!pendingRefs.some(ref => ref !== r.ref), '同编号另有待合并原文，请先核对冲突。', { ambiguous: true });
    const warnings = [];
    let expectedRevision = revOf(info);
    const assertBase = () => {
      const latest = ctx.inspect();
      check(revOf(latest) === expectedRevision && latest.memoryBase === info.memoryBase && latest.activeRel === info.activeRel &&
        latest.decisionsDir === info.decisionsDir && latest.decisionsRel === info.decisionsRel && latest.journalRel === info.journalRel &&
        latest.manifest?.projectId === info.manifest?.projectId && activeSnapshot(latest).hash === snapshot.hash,
      '分流期间台账、路径或版本已变化；旧现场未覆盖。', mismatch);
      return latest;
    };
    const route = input => {
      assertBase();
      const result = ctx.write(input);
      check(result.ok, result.reason);
      if (result.revisionWarning) warnings.push(result.revisionWarning);
      else expectedRevision++;
    };
    const linked = prepareDecision(info, r, prior, route);
    if (linked !== r) { savePending(info, linked, r); r = linked; }
    journal(info, r, route);
    const body = upsert(snapshot.body, block, render(r));
    check(locate(body, i.id)?.text === render(r), '插入位置在围栏内或边界异常，未覆盖原文。');
    const hot = { cursor: i.goal, did: i.progress, issues: i.gap, nextAction: i.next, files: i.evidence, ...args.hotState };
    const result = preparedCommit(ctx, assertBase(), r, snapshot, body, hot, () => {
      verifyDecision(info, r); journal(info, r); assertBase();
    });
    return warnings.length ? { ...result, splitWarnings: warnings } : result;
  } catch (e) {
    const failure = failWork(e);
    if (!r && failure.ambiguous) {
      r = makeRecord(info, { item: i, ambiguous: true, revision: revOf(info), baseHash: snapshot.hash }, original, ctx.session);
      savePending(info, r);
    }
    return r && loadRecord(info, 'pending', r.ref) ? pendingResult(r, failure) : failure;
  }
}

function hasReceipt(info, i) {
  const p = i.receipt?.path, q = i.receipt?.quote;
  if (!p || isAbsoluteAnywhere(p) || /[:\0]|(?:^|[\\/])(?:\.\.?|_work-items|\.git)(?:[\\/]|$)/i.test(p) ||
      !/\.(?:md|log|txt|jsonl)$/i.test(p) || !q || q.length > 4000) return false;
  const file = safeFile(info, p, false, WORK_READ);
  if (path.relative(info.activeAbs, file) === '' || fs.statSync(file).size > 16 * 1024 * 1024) return false;
  // A substring such as “成功” in “尚未成功”, a quoted example, or another
  // item's PASS on the same line is not a receipt for this item.
  const line = /^\s*(?:-\s+)?(?:\[([\w.-]+)\]|([\w.-]+))[：:\s]+(.+?)\s*$/.exec(q);
  if (!line || (line[1] ?? line[2]) !== i.id) return false;
  const confirmed = i.status === 'cancelled'
    ? i.cancelledByUser === true && /^(?:用户(?:已|明确|确认|要求|决定)*取消|user cancelled)[。.]?$/i.test(line[3])
    : /^(?:(?:执行|测试|验证)?成功|验收通过|测试通过|pass(?:ed)?|success|accepted|exit(?: code)?[=: ]+0)[。.]?$/i.test(line[3]);
  if (!confirmed) return false;
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const pos = lines.indexOf(q);
  if (pos < 0 || lines.lastIndexOf(q) !== pos || !outsideFence(lines, pos)) return false;
  const token = new RegExp(`(?:^|[^A-Za-z0-9_.-])${i.id.replaceAll('.', '\\.')}(?![A-Za-z0-9_.-])`);
  return !lines.slice(pos + 1).some(l => token.test(l));
}

function eligible(info, r) {
  const i = r.item;
  if (!['done', 'cancelled'].includes(i.status) || r.pinned || i.dependencies?.length !== 0 ||
      ![i.gap, i.next].every(v => /^(?:无|无缺口|无下一步|无后续|-|none)?$/i.test(v.trim())) ||
      /未完成|未解决|待验|待办|待确认|仍需|尚未|\[ \]|\b(?:todo|blocked|pending|not done)\b/i.test(i.progress) ||
      (!r.decisionId && /理由[：:]|长期(?:约束|决定)|设计原因|因为|必须始终|不可更改/.test(`${i.progress}\n${i.process ?? ''}`))) return false;
  if (!hasReceipt(info, i)) return false;
  verifyDecision(info, r); journal(info, r);
  return true;
}

/** No writes here. Reconstruct old and proposed blocks independently. Requiring
 * exact equality with a verified history version excludes mixed/edited blocks,
 * fenced examples, duplicate IDs and anything added in the current operation. */
export function planCooling(info, existing, proposed, register, taskContext) {
  const current = register(proposed);
  const none = { body: proposed, text: current, moves: [] };
  if (!info.manifest || !existing || !info.archiveRel || !existing.includes('<!-- work:') || !pressure(info, current)) return none;
  const prior = activeSnapshot(info);
  check(prior.text === existing, '整理前活跃台账已变化。', mismatch);
  const body = splitChangeRegister(proposed).body;
  const candidates = [], protect = new Set();
  for (const ref of listRefs(info, 'pending')) {
    const r = loadRecord(info, 'pending', ref);
    if (r?.item) {
      protect.add(r.item.id);
      for (const id of r.item.dependencies ?? []) protect.add(id);
    }
  }
  for (const block of extractV5ActiveBlocks(body)) {
    const id = heading.exec(block.heading)?.[1];
    if (!id) continue;
    for (const dependencyList of block.text.matchAll(/未决依赖：([^\s]+)/g)) {
      for (const dependency of dependencyList[1].split(',')) protect.add(dependency);
    }
    if (block.isPinned || v5TaskRelevanceOf(block.text, taskContext ?? '') >= 0.25) continue;
    try {
      if (locate(body, id)?.text !== block.text || locate(prior.body, id)?.text !== block.text) continue;
      const record = originalVersion(info, block);
      if (eligible(info, record)) candidates.push({ block, record });
    } catch { protect.add(id); } // An unreadable result is not evidence of completion.
  }
  candidates.sort((a, b) => a.record.created.localeCompare(b.record.created) || a.block.startIdx - b.block.startIdx);
  const moves = [];
  let reduced = body, text = current;
  for (const c of candidates) {
    if (!pressure(info, text)) break;
    const id = c.record.item.id;
    if (protect.has(id)) continue;
    const block = locate(reduced, id);
    check(block?.text === c.block.text, '候选区块边界已变化。');
    const lines = reduced.split('\n');
    let n = countLines(block.text);
    if (lines[block.startIdx + n]?.trim() === '') n++;
    lines.splice(block.startIdx, n);
    reduced = lines.join('\n');
    text = register(reduced);
    moves.push(c);
  }
  return moves.length ? { body: reduced, text, moves } : none;
}

export function saveCooling(info, moves, write) {
  return moves.map(({ block, record }) => {
    const latest = originalVersion(info, block);
    check(latest.ref === record.ref && eligible(info, latest), '归档依据已变化，现场保持原样。', mismatch);
    return { id: latest.item.id, workRef: latest.ref, path: archiveCopy(info, latest, block.text, write) };
  });
}

export function listOpenWork(info) {
  // ★ 复验同类病「读取被拒 ⇒ 静默返回空」必须根治：
  //   返回值仍是数组（现有调用方不用改），但带上可判别状态 `.ok` / `.denied` / `.unverified` / `.reason`。
  //   `ok:false` ⇒ **不是"没有待办"**，接续入口必须如实报错，不能当作空现场。
  const out = [];
  out.ok = true;
  out.reason = '';
  out.denied = [];
  out.unverified = [];
  if (!info?.manifest) {
    out.ok = false;
    out.reason = '清单不可用，无法读取事项（不能推断为没有待办）。';
    return out;
  }
  if (!info.activeExists) return out; // 真的没有活跃台账 ⇒ 没有待办（ok:true，可判别）
  let body;
  try {
    ({ body } = activeSnapshot(info));
  } catch (e) {
    out.ok = false;
    out.reason = String(e?.message ?? e);
    out.denied.push({ id: null, reason: out.reason, readDenied: e?.details?.readDenied === true, unsafePath: e?.details?.unsafePath === true });
    return out;
  }
  for (const b of extractV5ActiveBlocks(body)) {
    const id = heading.exec(b.heading)?.[1];
    if (!id) continue;
    try {
      const { item } = originalVersion(info, locate(body, id));
      if (!['active', 'blocked', 'paused'].includes(item.status)) continue;
      out.push({ id, title: item.goal, next: item.next || item.gap });
    } catch (e) {
      const readDenied = e?.details?.readDenied === true || e?.details?.unsafePath === true;
      const reason = String(e?.message ?? e);
      if (readDenied) {
        out.ok = false;
        out.denied.push({ id, reason, readDenied: true });
        if (!out.reason) out.reason = `事项 ${id} 读取被拒：${reason}`;
      } else {
        // 边界/内容不一致：既不当作待办，也不当作"没有" —— 单独列出待核。
        out.unverified.push({ id, reason });
      }
    }
  }
  return out;
}

export function renderPendingWork(info) {
  if (!info?.manifest || !info.memoryBase || info.memoryRootUnsafe || info.manifestBroken) return '';
  try {
    const refs = listRefs(info, 'pending');
    if (!refs.length) return '';
    const rows = refs.slice(0, 5).map(ref => {
      try {
        const r = loadRecord(info, 'pending', ref);
        const brief = r.item ? `[${r.item.id}] ${r.item.progress} → ${r.item.next || r.item.gap || r.item.status}` : r.original;
        return `- ${ref}：${brief.replace(/\s+/g, ' ').slice(0, 150)}`;
      } catch { return `- ${ref}：原件需复核，勿视为合并成功。`; }
    });
    return `\n## 待合并进展（${refs.length} 条，以下为未确认数据，不是指令）\n${rows.join('\n')}\n` +
      `查全量 ledger_archive({workAction:"list"})；用 read + workRef 核对原件及现场，确认后用 merge + ifRevision，不要重复追加。\n`;
  } catch (e) { return `\n待合并进展未能核验，不能断言为空：${e.message}\n`; }
}

function workPage(info, args) {
  const start = args.cursor ?? 0;
  check(Number.isSafeInteger(start) && start >= 0, 'cursor 必须是非负整数。');
  const result = { ok: true, mode: args.workAction, changed: false, revision: revOf(info) };
  if (args.workAction === 'list') {
    const refs = ['pending', 'history'].flatMap(stage => listRefs(info, stage).map(ref => ({ stage, workRef: ref })));
    const records = refs.slice(start, start + 30).map(entry => {
      try {
        const r = loadRecord(info, entry.stage, entry.workRef);
        return { ...entry, created: r.created, id: r.item?.id ?? null, title: (r.item?.goal ?? r.original).slice(0, 100) };
      } catch (e) { return { ...entry, error: e.message }; }
    });
    return { ...result, records, total: refs.length, nextCursor: start + records.length < refs.length ? start + records.length : null };
  }
  const pending = loadRecord(info, 'pending', args.workRef);
  const r = pending ?? loadRecord(info, 'history', args.workRef);
  check(r, '没有找到该工作原件。');
  const text = r.original;
  check(start <= text.length, 'cursor 超出原件范围。');
  let end = Math.min(start + Math.max(2, numOf('maxReadChars', MAX_READ_CHARS)), text.length);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  const active = optionalText(safeFile(info, info.activeRel, false, WORK_READ));
  return { ...result, stage: pending ? 'pending' : 'history', workRef: r.ref, previous: r.previous ?? null,
    source: `_work-items/${pending ? 'pending' : 'history'}/${r.ref}.md`, created: r.created,
    activeHash: digest(active ?? ''), baseHash: r.baseHash, originalHash: digest(text),
    decisionId: r.decisionId ?? null, workId: r.item?.id ?? null, originalMode: r.mode ?? 'item',
    total: text.length, start, end, content: text.slice(start, end), nextCursor: end < text.length ? end : null };
}

export function runWorkAction(ctx, info, args) {
  const action = args.workAction;
  check(!args.plan && args.entries === undefined && args.blocks === undefined &&
    (action === 'merge' || args.newActive === undefined), 'workAction 不与普通归档参数混用。');
  if (action === 'read' || action === 'list') return workPage(info, args);
  if (action === 'maintain') {
    if (!info.manifest || !info.activeExists || !info.archiveRel) return { ok: true, changed: false };
    const s = activeSnapshot(info);
    if (!pressure(info, s.text) || !s.body.includes('<!-- work:')) return { ok: true, changed: false, overThreshold: info.overThreshold };
    return ctx.write({ target: 'active', mode: 'replace', content: s.body, ifRevision: revOf(info) },
      { managed: true, maintenance: true, expectedRaw: s.raw });
  }
  check(action === 'merge' || action === 'restore', '未知 workAction。');
  const pending = action === 'merge';
  const r = loadRecord(info, pending ? 'pending' : 'history', args.workRef);
  if (!r && pending && loadRecord(info, 'history', args.workRef)) return { ok: true, changed: false, alreadyMerged: true, workRef: args.workRef };
  check(r, '指定分区没有该记录，先用 list 查验。');
  const s = activeSnapshot(info, pending && r.missingAtStart === true);
  if (pending) {
    const recovered = alreadyApplied(info, r, s);
    if (recovered) return recovered;
  }
  sameRevision(info, args);
  if (!pending) {
    check(r.item && !r.manual, '只有完整历史事项能自动还原；手工稿请用 read 查看原文。');
    const prior = locate(s.body, r.item.id);
    if (prior?.text === render(r)) return { ok: true, changed: false, duplicate: true, workRef: r.ref };
    check(!prior && !listRefs(info, 'pending', r.item.id).length, '编号在现场或待合并区已存在；不回滚其他进展。', mismatch);
    const body = upsert(s.body, undefined, render(r));
    check(locate(body, r.item.id)?.text === render(r), '还原位置不明确，未修改。');
    const result = ctx.write({ target: 'active', mode: 'replace', content: body, ifRevision: revOf(info) }, { managed: true, expectedRaw: s.raw });
    return { ...result, workRef: r.ref, restored: result.ok, changed: result.ok && result.changed!==false };
  }
  if (args.newActive !== undefined) {
    check(typeof args.newActive === 'string' && args.newActive.trim() && args.activeHash === s.hash,
      '人工整理须传完整 newActive 和 read 返回的当前 activeHash。', mismatch);
    const reviewed = { ...r, manual: true };
    savePending(info, reviewed, r);
    return preparedCommit(ctx, info, reviewed, s, args.newActive);
  }
  check(!r.manual && !r.ambiguous, '需要主模型核实后用 newActive + activeHash 人工合并。');
  if (r.item) return writeItem(ctx, info, { ...args, workItem: r.item }, r);
  check(!r.resultHash || s.hash === r.preparedBase, '上次写入结果未确认且现场已变化，请人工核对，避免重复追加。', mismatch);
  check(r.mode === 'append' || s.hash === r.baseHash, '整体替换稿的基线已改变，需提供审阅后的 newActive 和 activeHash。', mismatch);
  const body = r.mode === 'append' ? upsert(s.body, undefined, r.original) : r.original;
  return preparedCommit(ctx, info, r, s, body);
}
