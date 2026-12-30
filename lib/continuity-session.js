/** 只读 DSH 提供的当前会话公开事件。历史仅来自本插件经许可保全的有限证据。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readVerified, redactContinuityText } from './continuity-cache.js';
import { answerCallId, bindQuestions, isQuestionResult, questionTool } from './question-evidence.js';
import { sessionCwdOf } from './base.js';

const sessionEvidenceDigest = value => createHash('sha256').update(value).digest('hex');
const seqOK = seq => Number.isSafeInteger(seq) && seq >= 0;
const sidOK = sid => typeof sid === 'string' && /^[a-z0-9_-]{1,100}$/i.test(sid) && !secret.test(sid) && redactContinuityText(sid) === sid;
const kinds = new Map([['user/message', '用户原话'], ['assistant/message', '公开回复'], ['tool/result', '工具回执']]);
// 命中时整条排除，不能只截掉第一行或仅抹掉字段名；不让回查类工具把私有材料二次带入。
const secret = /(?:-----BEGIN [^-]*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza|sec_)[\w-]{8,}|(?:password|passwd|passphrase|credentials?|authorization|cookies?|token|secret|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|pwd|密钥|秘钥|口令|密码|凭据|令牌|私钥)["']?(?:\s*[:=：]|\s+[a-z0-9_.+\/-]{6,}|是)|<\/?(?:think|thinking|reasoning|analysis|system-reminder)\b|\[推理\]|["'](?:reasoning|thinking|encrypted_content)["']\s*:|["']type["']\s*:\s*["'](?:reasoning|thinking)["'])/i;
const excludedTool = /(?:session|ledger_(?:recall|log|search|map)|secret|credential|password|token|keychain|workspaces_|connector|clipboard|browser_|terminal_read|cua_run_code)/i;
const correction = /(?:纠正|更正|改口|说错|撤回|修正为|不是[^\n]{0,80}而是|以[^\n]{1,50}为准|\b(?:correction|i meant|instead of|i was wrong)\b)/i;
const testCounters = ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];
const receipt = new RegExp(`^(?:# (?:${testCounters.join('|')}) \\d{1,7}|\\[exit code: -?\\d{1,10}\\]|PASS|FAIL|\\d{1,7} (?:passed|failed))$`, 'i');

function owned(root, session) {
  if (!root) return false;
  const header = session?.header;
  const liveCwd = sessionCwdOf(session);
  const candidates = [liveCwd, header?.cwd].filter(c => typeof c === 'string' && path.isAbsolute(c));
  return sidOK(header?.id) && candidates.some(c => !path.relative(root, c)) &&
    (session.id == null || session.id === header.id);
}

// DSH 0.4.0 Format v4 的 tool/result 不含 name/toolName，必须经 sourceEventSeqs 或 session.log 反查前置 tool/call.data.name
function toolNameForResult(session, event) {
  const d = event?.data ?? {};
  const msg = d.message ?? d;
  for (const cand of [d.name, d.toolName, msg.name, msg.toolName]) {
    if (typeof cand === 'string' && cand) return cand;
  }
  const callId = answerCallId(event);
  if (session && Array.isArray(event?.sourceEventSeqs) && event.sourceEventSeqs.length >= 1 && typeof session.eventAt === 'function') {
    for (const seq of event.sourceEventSeqs) {
      if (!seqOK(seq) || seq >= event.seq) continue;
      let call;
      try { call = session.eventAt(seq); } catch { call = undefined; }
      if (call?.type === 'tool/call' && typeof call.data?.name === 'string' && (!callId || call.data.callId === callId)) {
        return call.data.name;
      }
    }
  }
  if (session && callId && Array.isArray(session.log)) {
    for (let i = session.log.length - 1; i >= 0; i -= 1) {
      const e = session.log[i];
      if (e?.type === 'tool/call' && e.data?.callId === callId && typeof e.data?.name === 'string') return e.data.name;
    }
  }
  return undefined;
}

export function visible(node) {
  return node != null && !node.hidden && !node.private && !node.internal && !node.sensitive && !node.noStore &&
    node.visible !== false && node.public !== false &&
    (node.visibility == null || ['public', 'visible'].includes(node.visibility)) &&
    (node.channel == null || ['final', 'commentary', 'public'].includes(node.channel));
}

function publicText(event, sid, onSensitive, resolvedToolName) {
  if (!kinds.has(event?.type) || !seqOK(event.seq) || !visible(event)) return;
  if (event.type === 'tool/result' && event.surfaceOp !== undefined && event.surfaceOp !== 'append') return;
  const d = event.data;
  if (!visible(d)) return;
  const msg = d.message ?? d;
  if (!visible(msg)) return;
  const role = event.type.split('/')[0];
  for (const node of [event, d, msg]) {
    if (node.sessionId != null && node.sessionId !== sid) return;
    if (node.role != null && node.role !== role) return;
  }
  if ([d.source, msg.source].some(src => src && (!visible(src) || (src.sessionId != null && src.sessionId !== sid)))) return;
  // DSH 把注入也表示为 user/message；role 本身不是人类消息的证明。
  if (role === 'user' && (d.source ?? msg.source)?.kind !== 'user') return;
  if (role === 'tool' && [resolvedToolName, d.name, d.toolName, msg.name, msg.toolName].some(tool => typeof tool === 'string' && excludedTool.test(tool))) return;
  const content = msg.content;
  // 不 stringify 事件、工具参数、详情、附件，也绝不读 reasoning 等非文本块的正文。
  const text = Array.isArray(content) ? content.filter(b => b?.type === 'text' && visible(b) &&
    (b.sessionId == null || b.sessionId === sid) && typeof b.text === 'string')
    .map(b => b.text).join('\n') : typeof content === 'string' ? content : '';
  if (!text.trim()) return;
  if (!safeText(text)) { onSensitive?.(); return; }
  return text;
}

const safeText = text => !secret.test(text) && redactContinuityText(text) === text;

// The event hook can call this before the result is added to the log. Never
// walk a sequence range, reopen a rejected event, or read unrelated arguments.
export function formatQuestionEvidence(agent, event, root = agent?.session?.header?.cwd) {
  try {
    const session = agent?.session;
    if (event?.type !== 'tool/result' || !owned(root, session)) return [];
    const sid = session.header.id, text = publicText(event, sid);
    if (!text || !isQuestionResult(event, text)) return [];
    const id = answerCallId(event);
    if (typeof id !== 'string' || !id) return [];
    let call;
    if (Array.isArray(event.sourceEventSeqs) && event.sourceEventSeqs.length === 1 && typeof session.eventAt === 'function') {
      const seq = event.sourceEventSeqs[0];
      if (!seqOK(seq) || seq >= event.seq) return [];
      call = session.eventAt(seq);
      if (call?.seq !== seq) return [];
    } else if (Array.isArray(session.log)) {
      const candidates = session.log.filter(e => e?.type === 'tool/call' && visible(e) && visible(e.data) && e.data.callId === id);
      if (candidates.length !== 1 || !seqOK(candidates[0].seq)) return [];
      const source = candidates[0];
      call = typeof session.eventAt === 'function' ? session.eventAt(source.seq) : source;
      if (call?.seq !== source.seq) return [];
    }
    return bindQuestions(call, event, text, sid, visible, safeText);
  } catch { return []; }
}

const eventTime = time => seqOK(time) && time && time <= 8640000000000000 ? ` ${new Date(time).toISOString()}` : '';

function document(sid, seq, title, text) {
  const ref = `session:${sid}#${seq}`;
  const endLine = Math.max(1, (text.match(/\r\n?|\n/g)?.length ?? 0) + (/[\r\n]$/.test(text) ? 0 : 1));
  return { scope: 'sessions', ref, title, text, startLine: 1, endLine,
    version: sessionEvidenceDigest(`${ref}\0${title}\0${text}`) };
}

function permitted(info, level) {
  // 与日志收集器同样要求启用日志；此外保全必须由项目显式选中，不继承全局默认值。
  const raw = info?.manifest?.logLevels;
  return !!info?.manifest?.logDir && !!info.logRel && info.logLevels?.[level] === true &&
    (Array.isArray(raw) ? raw.includes(level) : raw?.[level] === true);
}

function evidenceDir(root, info, create) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  if (!path.isAbsolute(home) || /(?:^|[\\/])(?:sessions|storages)(?:[\\/]|$)/i.test(home)) throw new Error('unsafe home');
  const id = sessionEvidenceDigest(JSON.stringify([root, info.manifest.projectId, info.memoryRoot, info.activeRel]));
  let dir = path.resolve(home);
  const rel = path.relative(root, dir);
  if (!rel || !(rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel))) throw new Error('project-local home');
  for (const child of ['', 'plugin-data', 'dsh-ledger-memory', 'continuity-evidence', id]) {
    dir = path.join(dir, child);
    if (!path.relative(dir, root)) throw new Error('project-local storage');
    let stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat && !create) return;
    if (!stat && child) {
      try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      stat = fs.lstatSync(dir);
    }
    if (!stat?.isDirectory() || path.relative(dir, fs.realpathSync.native(dir))) throw new Error('unsafe evidence path');
  }
  return dir;
}

// 只保留定位信息和严格有限的回执文法。用户自由文本不另存，原文仍以已启用的 L4 为准。
export function keepEvidence(root, info, session, event, branchAtCapture) {
  const level = event?.type === 'user/message' ? 'L4' : event?.type === 'tool/result' ? 'L3' : null;
  if (!level || !permitted(info, level) || !owned(root, session)) return { saved: false };
  const sid = session.header.id;
  const toolName = level === 'L3' ? toolNameForResult(session, event) : undefined;
  if (level === 'L3' && toolName !== undefined && excludedTool.test(toolName)) return { saved: false };
  const text = publicText(event, sid, undefined, toolName);
  if (!text || (level === 'L3' && isQuestionResult(event, text))) return { saved: false };
  const lines = level === 'L3' ? text.split(/\r?\n/).filter(line => receipt.test(line)).slice(-8) : [];
  const error = level === 'L3' && (event.data.message?.isError === true || event.data.isError === true);
  if (level === 'L4' ? !correction.test(text) : !error && !lines.length) return { saved: false };
  const seq = event.seq, time = seqOK(event.time) ? event.time : 0;
  const branch=branchAtCapture?.() || 'unknown';
  const dir = evidenceDir(root, info, true);
  const file = path.join(dir, evidenceFileName(dir, sid, seq));
  try {
    fs.writeFileSync(file, JSON.stringify({ sid, seq, level, time, lines, error, branch }), { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if (e.code === 'EEXIST') return { saved: false, reason: '证据地址已登记' };
    throw e;
  }
  return { saved: true };
}

function evidenceFileName(dir, sid, seq) {
  return sessionEvidenceDigest(`${path.basename(dir)}:${sid}:${seq}`) + '.json';
}

function appendEvidence(root, info, docs, gaps) {
  if (!permitted(info, 'L3') && !permitted(info, 'L4')) return;
  let skipped = 0;
  try {
    const dir = evidenceDir(root, info, false);
    if (!dir) return;
    for (const basename of fs.readdirSync(dir).sort()) {
      if (!/^[a-f0-9]{64}\.json$/.test(basename)) continue;
      try {
        const file = path.join(dir, basename), stat = fs.lstatSync(file, { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n || stat.size > 2048) { skipped++; continue; }
        const { sid, seq, level, time, lines, error, branch='unknown' } = JSON.parse(readVerified(file, file, stat).raw);
        if (!sidOK(sid) || !seqOK(seq) || !seqOK(time) || !['L3', 'L4'].includes(level) ||
            typeof branch!=='string' || !/^[\p{L}\p{N}_./:-]{1,160}$/u.test(branch) || secret.test(branch) || redactContinuityText(branch)!==branch ||
            basename !== evidenceFileName(dir, sid, seq) || !Array.isArray(lines) || lines.length > 8 ||
            !lines.every(line => typeof line === 'string' && receipt.test(line))) { skipped++; continue; }
        if (!permitted(info, level) || docs.has(`session:${sid}#${seq}`)) continue;
        const at = eventTime(time);
        const title = level === 'L4' ? '历史用户纠正线索（仅地址）' : '历史工具回执（片段，需复验）';
        const tag = sid.replace(/^session-/, '').slice(0, 4).toLowerCase();
        const text = level === 'L4' ? `请按 ${tag} 和时间核对项目 L4 用户原话。` :
          [error === true ? '工具报告失败。' : '工具结果片段，不代表整体验收通过。', ...lines].join('\n');
        const item = document(sid, seq, `${title}${at} · ${branch}`, text);
        item.branch=branch;
        docs.set(item.ref, item);
      } catch { skipped++; }
    }
  } catch { skipped++; }
  if (skipped) gaps.push(`${skipped} 处本地保全记录不可读或校验失败。`);
}

export function collectVisibleEvents(root, info, session, query, answersOnly = false) {
  const docs = new Map(), gaps = ['跨会话未完整覆盖：只核对当前宿主会话的公开事件和本项目获准保全的地址或片段；未遍历其他会话。'];
  const result = () => ({ docs: [...docs.values()], gaps, complete: false });
  try {
    if (!owned(root, session)) { gaps.push('未确认会话工作目录与独立项目根一致，未读取会话。'); return result(); }
    const sid = session.header.id;
    let omitted = 0, filtered = 0, unbound = 0;
    const calls = new Map(), results = new Map(), excluded = new Set();
    const add = (seq, source) => {
      try {
        if (!seqOK(seq)) { omitted++; return; }
        // 有宿主读取接口时以其结果为准；拒绝或缺页不再从 log 绕回原文。
        const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : source;
        if (!event || event.seq !== seq) { omitted++; return; }
        if (event.type === 'tool/call') {
          if (!visible(event) || !visible(event.data)) return;
          const id = event.data.callId;
          if (excludedTool.test(event.data.name)) { if(id)excluded.add(id); return; }
          if (event.data.name !== questionTool) return;
          if (typeof id === 'string' && id) calls.set(id, calls.has(id) ? null : event);
          return;
        }
        if (event.type === 'tool/result') {
          if (!visible(event) || !visible(event.data) || !visible(event.data.message ?? event.data)) return;
          const id = answerCallId(event);
          if (excluded.has(id) || (answersOnly && source && !calls.has(id))) return;
          const resolvedTool = toolNameForResult(session, event);
          if (resolvedTool && excludedTool.test(resolvedTool)) { if (id) excluded.add(id); return; }
        } else if (answersOnly && event.type !== 'user/message') return;
        const text = publicText(event, sid, () => { filtered++; }, event.type === 'tool/result' ? toolNameForResult(session, event) : undefined);
        if (!text) return;
        if (event.type === 'tool/result' && (calls.has(answerCallId(event)) || isQuestionResult(event, text))) {
          const id = answerCallId(event);
          if (typeof id !== 'string' || !id) { unbound++; return; }
          results.set(id, results.has(id) ? null : { event, text });
          return;
        }
        if (answersOnly && event.type !== 'user/message') return;
        const item = document(sid, seq, kinds.get(event.type) + eventTime(event.time), text);
        if (event.type === 'user/message' && /仅限|仅当|除非|例外|除外|只在|前提|条件|unless|except when/i.test(text)) item.qualifiedQuote = true;
        docs.set(item.ref, item);
      } catch { omitted++; }
    };
    const log = session.log;
    if (Array.isArray(log)) {
      for (const e of log) {
        if (!visible(e)) continue;
        if (e.type === 'tool/call' && visible(e.data) && (e.data.name === questionTool || excludedTool.test(e.data.name))) add(e.seq, e);
        else if (kinds.has(e.type) && (!answersOnly || e.type === 'user/message' ||
            (e.type === 'tool/result' && visible(e.data) && visible(e.data.message ?? e.data) && calls.has(answerCallId(e))))) add(e.seq, e);
      }
    } else if (Array.isArray(session.surface?.nodes)) {
      for (const seq of session.surface.nodes) add(seq);
      gaps.push('仅当前可见节点，未核验更早的会话事件。');
    } else {
      const match = typeof query === 'string' && /^session:([\w-]+)#(\d+)(?:-q\d+)?$/.exec(query);
      if (match && match[1] === sid) add(Number(match[2]));
      gaps.push('宿主未提供事件目录，仅可按当前会话地址回查。');
    }
    for (const [id, result] of results) {
      if (!result) { unbound++; continue; }
      const { event, text } = result;
      const rows = calls.has(id) ? bindQuestions(calls.get(id), event, text, sid, visible, safeText)
        : !Array.isArray(log) ? formatQuestionEvidence({ session }, event, root) : [];
      if (!rows.length) { unbound++; continue; }
      rows.forEach(({ text, summary, status, callSeq, resultSeq }, i) => {
        const item = document(sid, `${resultSeq}-q${i+1}`, `提问卡${eventTime(event.time)}`, text);
        item.question = { summary, status, callSeq, resultSeq };
        docs.set(item.ref, item);
      });
    }
    if (unbound) gaps.push(`${unbound} 处提问卡缺少可核实的公开问答配对；未推断选择或否定。`);
    if (omitted) gaps.push(`${omitted} 个事件不可读取或地址不符。`);
    if (filtered) gaps.push(`${filtered} 条疑似含敏感内容的消息已整条排除。`);
    if (!answersOnly) appendEvidence(root, info, docs, gaps);
  } catch { gaps.push('宿主会话接口不可用，未核实全部事件。'); }
  return result();
}
