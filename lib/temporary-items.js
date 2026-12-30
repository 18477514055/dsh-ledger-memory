/** U17–36. Portable shared leaf. Never edits STATE, principles, the manifest or permissions.
 * Each revision is an immutable nonempty directory. Publishing by directory rename
 * is the CAS: two writers cannot replace each other's nonempty committed directory.
 * No lock survives a crash; only complete numbered directories are visible. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const STORE = '_temporary-items';
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const tempKinds = ['exception', 'interrupt', 'restore'];
const str = (description, maxLength = 4096) => ({ type: 'string', description, maxLength });
export const TEMPORARY_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['action'],
  properties: {
    action: { type: 'string', enum: ['list', 'read', 'create', 'update', 'use', 'close'],
      description: 'list 仅活跃；read 按 id 显式追溯全历史；use 只登记使用者和已知结果，既不授权也不锁定执行。' },
    id: { type: 'string', pattern: ID.source, description: 'create 可省略自动生成；read/update/use/close 必填，精确区分大小写。' },
    expectedRevision: { type: 'integer', minimum: 1, description: 'update/use/close 必须给出刚读到的事项修订号。' },
    includeClosed: { type: 'boolean', description: '显式列出历史摘要和入口，不返回原话。' },
    kind: { type: 'string', enum: tempKinds }, title: str('具体事项，单行。', 256),
    quote: str('使用者原话，逐字保存。', 32768), scope: str('这一次的适用对象及范围。', 1024),
    endWhen: str('结束条件；未明确则留空，重遇同一事项时核对，不按天数结束。'),
    workId: str('所属任务稳定编号；例外必填，不随任务切换继承。', 256),
    returnTo: str('插单必填：插入前停在哪；完成后只提醒，不自动执行。'),
    conflict: str('提醒使用者的具体项目约定冲突；不修改原则。'),
    confirmation: str('说明具体事项、冲突和范围后，使用者明确同意的原话。'),
    impact: str('未还原的影响，restore 或 restoreFailed 必填。'),
    restoreBasis: str('还原依据、原值或检查方法，restore 或 restoreFailed 必填。'),
    restoreFailed: { type: 'boolean', description: 'close：本次结束但已知还原失败，单独保留待还原义务。' },
    reason: str('close 必填：判断已结束的依据和过程，模型判断不视为核实回执。', 8192),
    result: str('close 必填简短结果；use 省略则结果未知。'), evidence: str('实际回执或证据位置。', 8192),
    basis: { type: 'string', enum: ['model', 'user', 'verified'], description: 'close 默认 model；verified 必须附 evidence。已知还原失败须核实恢复。' },
  },
};

function assertTemp(ok, reason, extra = {}) {
  if (!ok) throw Object.assign(new Error(reason), { details: extra });
}
const has = s => typeof s === 'string' && !!s.trim();
const sha = text => createHash('sha256').update(text).digest('hex');
const single = (s, length = 160) => String(s ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, length);
const serial = n => String(n).padStart(8, '0');
const folder = id => `item-${id.toLowerCase()}`;
const ref = (id, rev, file) => `${STORE}/${folder(id)}/archive/${serial(rev)}/${file}`;
const validId = id => has(id) && ID.test(id) && !id.endsWith('.') && !id.includes('..');
const exists = p => fs.lstatSync(p, { throwIfNoEntry: false });
const under = (base, p) => {
  const r = path.relative(base, p);
  return !path.isAbsolute(r) && r !== '..' && !r.startsWith(`..${path.sep}`);
};
const unsafe = { unsafePath: true };
const damaged = { corrupt: true };

// No user-provided path is used to select a file. Reject links at every level,
// including project-internal junctions and aliases of a registered memory role.
function tempDirectory(p, create = false) {
  if (create) {
    try { fs.mkdirSync(p, { mode: 0o700 }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const st = exists(p);
  assertTemp(!st || (st.isDirectory() && !st.isSymbolicLink()), '临时事项目录类型或链接异常。', unsafe);
  return !!st;
}
function realAncestor(p) {
  const tail = [];
  while (!exists(p)) {
    tail.unshift(path.basename(p));
    const parent = path.dirname(p);
    assertTemp(parent !== p, '路径祖先不存在。', unsafe);
    p = parent;
  }
  return path.join(fs.realpathSync(p), ...tail);
}
function tempStore(info, writing = false) {
  const { projectRoot, memoryBase, manifest } = info ?? {};
  assertTemp(manifest && typeof manifest === 'object' && !Array.isArray(manifest) && !info.memoryRootUnsafe && !info.manifestBroken && !info.unsafePaths?.length,
    '临时事项需要有效且路径安全的项目台账。', unsafe);
  assertTemp(has(projectRoot) && has(memoryBase) && path.isAbsolute(projectRoot) && path.isAbsolute(memoryBase) && under(projectRoot, memoryBase), '记忆目录越界。', unsafe);
  if (has(manifest.memoryRoot)) {
    const rel = manifest.memoryRoot.replaceAll('\\', '/');
    assertTemp(!path.win32.isAbsolute(rel) && !rel.includes(':') && !rel.split('/').includes('..') &&
      path.relative(path.resolve(projectRoot, rel), memoryBase) === '', '清单与记忆目录不匹配。', unsafe);
  }
  let p = path.resolve(projectRoot);
  assertTemp(tempDirectory(p), '项目目录不存在。', unsafe);
  for (const segment of path.relative(p, memoryBase).split(path.sep).filter(Boolean)) {
    p = path.join(p, segment);
    assertTemp(tempDirectory(p), '记忆目录不存在。', unsafe);
  }
  assertTemp(under(fs.realpathSync(projectRoot), fs.realpathSync(p)), '记忆目录真实路径越界。', unsafe);
  const root = path.join(p, STORE);
  const present = tempDirectory(root);
  const project = manifest.projectId ?? '';
  const identity = present ? exists(root) : null;
  const cacheKey = JSON.stringify([root, project, identity?.dev, identity?.ino, identity?.birthtimeMs]);
  if (!present && !writing) return { root, present, project, cacheKey };
  const actual = realAncestor(root);
  const roles = ['PRINCIPLES.md'];
  for (const name of ['active', 'decisions', 'journal', 'lessons', 'goals', 'principles', 'archive', 'log', 'notes', 'handoff']) {
    roles.push(info[name + 'Rel'], info[name + 'Dir'], manifest[name], manifest[name + 'Dir']);
  }
  for (const role of new Set(roles.filter(has))) {
    const target = path.resolve(p, role.replaceAll('\\', '/'));
    assertTemp(under(p, target), '台账角色路径越界。', unsafe);
    const real = realAncestor(target);
    assertTemp(!under(target, root) && !under(root, target) && !under(real, actual) && !under(actual, real),
      '临时事项区与其他记忆角色重合。', { roleCollision: true });
  }
  return { root, present, project, cacheKey };
}
function readFile(p) {
  const st = exists(p);
  assertTemp(st && st.isFile() && st.nlink === 1 && !st.isSymbolicLink() && st.size <= 2 ** 20, '临时事项原件丢失、共享、超长或类型异常。', damaged);
  const fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    assertTemp(st.dev === opened.dev && st.ino === opened.ino && opened.nlink === 1, '读取时事项文件已变动。', unsafe);
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}
function writeNew(p, text) {
  const fd = fs.openSync(p, 'wx', 0o600);
  try { fs.writeFileSync(fd, text, 'utf8'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}
function revisions(store, name) {
  const home = path.join(store.root, name);
  const dir = path.join(home, 'archive');
  if (!tempDirectory(home) || !tempDirectory(dir)) return { dir, count: 0 };
  const entries = fs.readdirSync(dir).filter(s => !/^\.stage-[a-f0-9-]{36}$/.test(s)).sort();
  assertTemp(entries.every((s, i) => s === serial(i + 1)), '事项版本不连续或存在冲突副本，保留原件。', damaged);
  return { dir, count: entries.length };
}
function load(store, name, dir, n) {
  const at = path.join(dir, serial(n));
  assertTemp(tempDirectory(at), '临时事项版本缺失。', damaged);
  const text = readFile(path.join(at, 'record.json'));
  let record;
  try { record = JSON.parse(text); } catch { assertTemp(false, '临时事项原件 JSON 损坏。', damaged); }
  const { data, hash } = record ?? {};
  const i = data?.item;
  assertTemp(data?.version === 1 && data.project === store.project && hash === sha(JSON.stringify(data)) &&
    validId(i?.id) && folder(i.id) === name && i.revision === n && tempKinds.includes(i.kind) &&
    ['active', 'restore_pending', 'closed'].includes(i.status), '临时事项身份、版本或内容校验未通过。', damaged);
  if (data.action === 'close') assertTemp(readFile(path.join(at, 'journal.txt')) === data.journal, '结清流水缺失或内容不一致。', damaged);
  return record;
}
function publish(store, data) {
  const { id, revision } = data.item;
  const home = path.join(store.root, folder(id));
  const dir = path.join(home, 'archive');
  for (const d of [store.root, home, dir]) tempDirectory(d, true);
  const staging = path.join(dir, `.stage-${randomUUID()}`);
  const destination = path.join(dir, serial(revision));
  const text = JSON.stringify({ data, hash: sha(JSON.stringify(data)) }, null, 2) + '\n';
  assertTemp(Buffer.byteLength(text) <= 2 ** 20, '事项过长，请精简后重试。');
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    writeNew(path.join(staging, 'record.json'), text);
    if (data.journal) writeNew(path.join(staging, 'journal.txt'), data.journal);
    assertTemp(readFile(path.join(staging, 'record.json')) === text && (!data.journal || readFile(path.join(staging, 'journal.txt')) === data.journal), '写入校验失败。');
    assertTemp(!exists(destination), '事项修订已变化，先回读再提交。', { stale: true });
    fs.renameSync(staging, destination);
  } catch (e) {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* uncommitted; never read */ }
    assertTemp(!exists(destination), '事项已被并发提交，请先回读核实。', { stale: true });
    throw e;
  }
}

const tempFields = ['action', 'id'];
const editable = ['title', 'endWhen', 'returnTo', 'impact', 'restoreBasis', 'conflict', 'confirmation'];
const allowed = {
  list: ['action', 'includeClosed'], read: tempFields,
  create: [...tempFields, ...editable, 'kind', 'quote', 'scope', 'workId'],
  update: [...tempFields, ...editable, 'expectedRevision', 'reason', 'evidence'],
  use: [...tempFields, 'expectedRevision', 'result', 'evidence', 'reason'],
  close: [...tempFields, 'expectedRevision', 'result', 'reason', 'basis', 'evidence', 'restoreFailed', 'impact', 'restoreBasis'],
};
function validate(a) {
  assertTemp(a && typeof a === 'object' && !Array.isArray(a) && Object.hasOwn(allowed, a.action), '未知临时事项操作。');
  for (const [key, value] of Object.entries(a)) {
    assertTemp(allowed[a.action].includes(key), `此操作不支持字段 ${key}。`);
    const rule = TEMPORARY_SCHEMA.properties[key];
    if (rule.enum) assertTemp(rule.enum.includes(value), `${key} 取值无效。`);
    else if (rule.type === 'integer') assertTemp(Number.isSafeInteger(value) && value >= 1, '修订号应为正整数。');
    else if (rule.type === 'boolean') assertTemp(typeof value === 'boolean', `${key} 应为布尔值。`);
    else assertTemp(typeof value === 'string' && !value.includes('\0') && value.length <= (rule.maxLength ?? 64), `${key} 过长或不是文本。`);
  }
  if (a.id !== undefined || !['create', 'list'].includes(a.action)) assertTemp(validId(a.id), '事项 id 无效。');
  if (['update', 'use', 'close'].includes(a.action)) assertTemp(a.expectedRevision, '请先回读并提供 expectedRevision。');
  if (a.action === 'create') assertTemp(a.kind && has(a.quote) && has(a.scope) && has(a.title), '请提供 kind、title、quote 原话及 scope 范围。');
  if (a.title !== undefined) assertTemp(has(a.title) && !/[\r\n\u2028\u2029]/.test(a.title), 'title 必须为非空单行。');
}
function summary(i) {
  const { quote, confirmation, conflict, origin, endedException, retiredQuoteHash, ...row } = i;
  return row;
}
// A closed id is terminal and never reusable. Cache only its negative lookup and
// correction keys; never cache active items, quotes, or manual/API reads. Other
// clients' close/restore transitions are therefore visible on the very next turn.
const retiredKeys = new Map();
// A checkout/restore may replace just one item without recreating the store.
// Validate the exact committed version as well as its directory membership.
function retirementStamp(store, name, revision) {
  const dir = path.join(store.root, name, 'archive');
  const rev = path.join(dir, serial(revision));
  const stamp = [];
  for (const p of [dir, rev, path.join(rev, 'record.json')]) {
    const st = fs.lstatSync(p, { bigint: true, throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || (p === dir || p === rev ? !st.isDirectory() : !st.isFile() || st.nlink !== 1n)) return '';
    stamp.push(st.dev, st.ino, st.birthtimeNs, st.ctimeNs, st.mtimeNs, st.size);
  }
  return stamp.join(':');
}
function rememberRetired(store, name, i) {
  const key = store.cacheKey + name;
  if (i.status !== 'closed') return retiredKeys.delete(key);
  if (retiredKeys.size >= 8192) retiredKeys.delete(retiredKeys.keys().next().value);
  const { id, title, status, endedException, retiredQuoteHash, revision } = i;
  try {
    const stamp = retirementStamp(store, name, revision);
    if (stamp) retiredKeys.set(key, { id, title, status, endedException, retiredQuoteHash, revision, stamp });
  } catch { retiredKeys.delete(key); } // Optional optimization, not part of the committed write.
}
function entries(store, automatic = false) {
  if (!store.present) return [];
  const rows = [];
  for (const entry of fs.readdirSync(store.root, { withFileTypes: true })) {
    const name = entry.name;
    assertTemp(entry.isDirectory() && !entry.isSymbolicLink() && name.startsWith('item-') && validId(name.slice(5)) && name === name.toLowerCase(), '事项目录存在未知条目或冲突副本。', damaged);
    const retired = automatic && retiredKeys.get(store.cacheKey + name);
    if (retired && retired.stamp === retirementStamp(store, name, retired.revision)) { rows.push(retired); continue; }
    const { dir, count } = revisions(store, name);
    if (!count) continue;
    const i = load(store, name, dir, count).data.item;
    rememberRetired(store, name, i);
    rows.push(i);
  }
  return automatic ? rows : rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}
function change(previous, a, by, now) {
  const { action, id, reason, evidence, result } = a;
  const revision = (previous?.revision ?? 0) + 1;
  let item = previous ? { ...previous } : {
    id, kind: a.kind, status: 'active', quote: a.quote, scope: a.scope, origin: by,
    workId: a.workId ?? '', endWhen: '', returnTo: '', createdAt: now,
  };
  const data = { action, at: now, by, reason, result, evidence };
  if (action === 'create' || action === 'update') {
    if (action === 'update') assertTemp(editable.some(k => a[k] !== undefined) || has(reason), '请提供实际变化或说明。');
    if (item.kind !== 'exception') assertTemp(a.conflict === undefined && a.confirmation === undefined, '只有单次例外可登记冲突和确认。');
    if (item.kind !== 'interrupt') assertTemp(a.returnTo === undefined, '仅插单可设置返回点。');
    if (item.kind !== 'restore') assertTemp(a.impact === undefined && a.restoreBasis === undefined, '仅待恢复事项设置影响及还原依据。');
    if (item.kind === 'exception' && (a.title !== undefined || a.conflict !== undefined)) delete item.confirmation;
    for (const k of editable) if (a[k] !== undefined) item[k] = a[k];
    if (item.kind === 'exception') {
      assertTemp(has(item.workId), '例外须绑定 workId。');
      assertTemp(!has(item.confirmation) || has(item.conflict), '先说明事项、冲突与范围，再登记明确同意。');
      item.confirmed = has(item.conflict) && has(item.confirmation);
    }
    if (item.kind === 'interrupt') assertTemp(has(item.returnTo), '插单须记录 returnTo 未完点。');
    if (item.kind === 'restore') assertTemp(has(item.impact) && has(item.restoreBasis), '请记录影响 impact 和还原依据 restoreBasis。');
  } else if (action === 'use') {
    assertTemp(has(by.client) && has(by.sessionId), '登记使用者需要宿主提供 client 和 sessionId。');
    item.lastUse = { ...by, at: now, result: has(result) ? result : '结果未知', evidence: evidence ?? '' };
  } else if (action === 'close') {
    const basis = a.basis ?? 'model';
    assertTemp(has(result) && has(reason), '结清须记录 result 和判断依据 reason。');
    assertTemp(basis !== 'verified' || has(evidence), '标为已核实须提供实际回执 evidence。');
    assertTemp(previous.status !== 'restore_pending' || (basis === 'verified' && has(evidence) && !a.restoreFailed), '已知还原失败，必须先核实恢复并提交 verified 和 evidence。');
    if (a.restoreFailed) assertTemp(has(a.impact) && has(a.restoreBasis), '还原失败须记录影响 impact 和还原依据 restoreBasis。');
    const archiveRef = ref(id, revision - 1, 'record.json');
    const journalRef = ref(id, revision, 'journal.txt');
    data.basis = basis;
    data.restoreFailed = !!a.restoreFailed;
    data.journal = `${now} [${id}] ${a.restoreFailed ? '本次结束，尚未还原' : '已结束'}（${{ model: '模型判断', user: '用户明确', verified: '已核实' }[basis]}） ${single(result)} → ${archiveRef} · read ${id}\n`;
    const endedException = item.kind === 'exception' ? { title: item.title } : item.endedException;
    if (a.restoreFailed) {
      item = { id, kind: 'restore', title: '配置未还原', status: 'restore_pending', scope: '仅核实还原', origin: by,
        impact: a.impact, restoreBasis: a.restoreBasis, workId: item.workId, returnTo: '', endWhen: '核实恢复', createdAt: now };
    } else {
      item = { id, title: item.title, kind: item.kind, status: 'closed', workId: item.workId, scope: '', returnTo: '', createdAt: item.createdAt };
    }
    const retiredQuoteHash = previous.retiredQuoteHash ?? quoteHash(previous.quote);
    Object.assign(item, { archiveRef, journalRef, endedException, retiredQuoteHash });
  }
  item.needsCheck = item.status !== 'closed' && (!has(item.endWhen) || item.kind === 'exception' || item.status === 'restore_pending');
  Object.assign(item, { revision, updatedAt: now });
  return { ...data, item };
}

export function runTemporary(info, args, context = {}) {
  try {
    validate(args);
    const { action } = args;
    const store = tempStore(info, action === 'create');
    if (action === 'list') return { ok: true, items: entries(store).filter(i => args.includeClosed || i.status !== 'closed').map(summary) };
    const id = args.id ?? `T-${randomUUID()}`;
    const name = folder(id);
    const { dir, count } = revisions(store, name);
    if (action === 'create') assertTemp(!count, '事项编号已存在，禁止重用或改变大小写。', { conflict: true });
    else assertTemp(count, '未找到临时事项。', { missing: true });
    let previous, hash = null;
    const history = [];
    for (let n = 1; n <= count; n++) {
      const record = load(store, name, dir, n);
      assertTemp(record.data.item.id === id && record.data.previous === hash, '事项编号大小写或版本链不匹配。', damaged);
      hash = record.hash;
      previous = record.data.item;
      if (action === 'read') history.push(record.data);
    }
    if (action === 'read') return { ok: true, id, revision: count, item: previous, history };
    if (previous) {
      assertTemp(args.expectedRevision === count, '事项修订已变化，请重新读取。', { stale: true, revision: count });
      assertTemp(previous.status !== 'closed', '事项已结束，仅供历史回查。', { closed: true });
    }
    const by = { client: single(context.client, 256), sessionId: single(context.sessionId, 256) };
    const data = change(previous, { ...args, id }, by, new Date().toISOString());
    publish(store, { version: 1, project: store.project, previous: hash, ...data });
    rememberRetired(store, name, data.item);
    const item = summary(data.item);
    const response = { ok: true, id, revision: item.revision, item };
    if (action === 'close' && previous.kind === 'interrupt') response.reminder = `上一个未完点：${previous.returnTo}。仅提醒，不自动执行。`;
    return response;
  } catch (e) {
    if (e.details) return { ok: false, reason: e.message, ...e.details };
    const code = /^E[A-Z0-9_]+$/.test(e.code) ? e.code : 'ERROR';
    return { ok: false, code, reason: `临时事项存取异常（${code}），请先回读核实。` };
  }
}

function mentions(text, id) {
  return has(id) && new RegExp(`(?:^|[^\\w.-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`, 'u').test(text);
}
// Exact retired utterances can also survive in user logs outside this store.
// Only suppress complete matches in *automatic* recommendations. Preserve both
// sources and do not blanket-suppress generic short responses (e.g. “可以”).
function quoteHash(s) {
  const normalized = s?.trim().replace(/\r\n?/g, '\n');
  return normalized && [...normalized].length >= 6 ? sha(normalized) : undefined;
}
export function temporaryHistoryFilter(info) {
  const retired = new Set();
  try {
    const rows = entries(tempStore(info), true);
    for (const i of rows) if (i.retiredQuoteHash) retired.add(i.retiredQuoteHash);
    for (const i of rows) if (i.status === 'active' && i.quote) retired.delete(quoteHash(i.quote));
  } catch { /* no reliable match */ }
  if (!retired.size) return () => false;
  return text => {
    if (!has(text)) return false;
    const body = text.replace(/^\s*(?:<用户>|\[user\]|(?:用户|user)\s*[:：])\s*/gim, '');
    return retired.has(quoteHash(text)) || retired.has(quoteHash(body)) || body.split(/\r?\n/).some(line => retired.has(quoteHash(line)));
  };
}
function corrections(rows, text) {
  if (!has(text)) return '';
  const claims = text.split(/[\r\n。！？；!?;]/).filter(s =>
    /(?:仍可|还可|可继续|继续(?:沿用|使用|执行)|仍然?有效|依然有效|可[以用]|生效中|still (?:valid|active)|can still)/i.test(s) &&
    !/(?:已结束|已失效|不再|不可|不能|未确认|未生效|已撤回|已取消)/.test(s));
  if (!claims.length) return '';
  return rows.filter(i => i.endedException && claims.some(s => mentions(s, i.id) ||
    (i.endedException.title.length >= 2 && s.includes(i.endedException.title) && /例外|特例|exception/i.test(s) &&
      rows.filter(r => (r.endedException?.title ?? r.title) === i.endedException.title).length === 1)))
    .map(i => `[${i.id}] 该例外已结束，现按常规。`).join('\n');
}
export function temporaryCorrection(info, summaryText) {
  if (!has(summaryText)) return '';
  try { return corrections(entries(tempStore(info), true), summaryText); }
  catch { return ''; }
}
export function temporaryContext(info, { sessionId, client, workId, query = '', summary: old = '' } = {}) {
  if (![sessionId, workId, query, old].some(has)) return '';
  try {
    const rows = entries(tempStore(info), true);
    const lines = [corrections(rows, old)];
    for (const i of rows) {
      if (i.status === 'closed') continue;
      const sameSession = has(sessionId) && i.origin?.sessionId === sessionId && (!client || i.origin.client === client);
      const relevant = has(workId) ? workId === i.workId || workId === i.id :
        mentions(query, i.id) || mentions(query, i.workId) || (i.title.length >= 2 && query.includes(i.title)) ||
        (!has(query) && sameSession && i.kind !== 'exception' && has(i.endWhen));
      if (!relevant) continue;
      let text = `[${i.id} r${i.revision} · read ${i.id}] ${single(i.title)}；范围：${single(i.scope)}`;
      if (!has(i.endWhen)) text += '；结束条件未明确，需核对';
      if (i.kind === 'exception') {
        text += `；只限 ${single(i.workId)}，${i.confirmed ? '已有确认记录' : '待说明冲突与范围并确认'}，不自动生效，不改变原则或软件权限。先查动作和回执，确定未用且范围未变才可延续，不明先问。`;
      }
      if (i.kind === 'restore') text += `；影响：${single(i.impact)}；还原依据：${single(i.restoreBasis)}`;
      if (i.kind === 'interrupt') text += `；插入前：${single(i.returnTo)}（仅提醒）`;
      if (i.lastUse) text += `；使用者：${i.lastUse.client} / ${i.lastUse.sessionId} / ${i.lastUse.at} / ${single(i.lastUse.result)}`;
      lines.push(text);
    }
    return lines.filter(Boolean).join('\n');
  } catch { return ''; }
}
