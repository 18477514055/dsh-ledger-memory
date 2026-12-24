/** Local, inspectable work receipts. No database, global state, or guessed project path.
 * Files are Markdown with a checksummed JSON header and the unescaped original below it.
 * A pending file is also the write-ahead record. Only move it after active read-back.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isUnder, isUnderReal, writeFileAtomic, archiveStamp, toGitRel } from './base.js';
import { applyFingerprint3, readFingerprint3, verifySeal, identityOfPath } from './fingerprint.js';
import { originCompatAllowsRaw } from './map-origin.js';

const store = '_work-items';
const validRef = /^[a-f0-9]{32}$/;
export const digest = text => createHash('sha256').update(text).digest('hex');
export const revOf = info => info.manifest?.revision ?? 0;
const project = info => info.manifest?.projectId ?? null;
const itemPrefix = id => digest(id || '').slice(0, 8);
export function check(ok, message, extra = {}) {
  if (!ok) throw Object.assign(new Error(message), { details: extra });
}
export function failWork(error) {
  return { ok: false, reason: String(error?.message ?? error), ...error?.details };
}
export function optionalText(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
}

// Reject links even to siblings within the same project. An alias must not turn
// an archive/receipt write into a write to another memory role (e.g. principles).
export function safeFile(info, rel, auxiliary = false, opts = {}) {
  const base = info.memoryBase;
  const abs = path.resolve(base, rel);
  check(!info.memoryRootUnsafe && !info.manifestBroken && isUnderReal(info.projectRoot, base).ok &&
    abs !== path.resolve(base) && isUnderReal(base, abs).ok, '事项文件路径越界或清单不可用。', { unsafePath: true });
  for (let cursor = abs; path.relative(base, cursor); cursor = path.dirname(cursor)) {
    try {
      const st = fs.lstatSync(cursor);
      if (st.isSymbolicLink()) {
        check(false, '事项文件不得通过链接或共享文件寻址。', { unsafePath: true, readDenied: true });
      }
      if (cursor === abs && !st.isDirectory() && st.nlink > 1) {
        // ★ 云盘同步会在记忆目录**之外**临时造硬链接（本机实测 nlink=2）。
        //   写路径保持严格（原子替换会把外部链接拆开 ⇒ 绝不写）；
        //   读路径只在"额外链接全部位于记忆目录之外"时放行，记忆目录内的别名照旧拒绝。
        if (opts.allowExternalHardLink !== true) {
          check(false, '事项文件不得通过链接或共享文件寻址。', { unsafePath: true });
        } else {
          check(Number(st.ino) > 0, '无法判定硬链接归属（inode 不可用），拒绝读取。', { unsafePath: true, readDenied: true });
          const aliases = memoryAliases(info, abs, st);
          check(aliases.length === 0,
            `事项文件在记忆目录内存在 ${aliases.length} 处别名（${aliases.slice(0, 3).join('、')}），拒绝读取。`,
            { unsafePath: true, readDenied: true, aliases: aliases.slice(0, 5) });
        }
      }
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  if (auxiliary) {
    const real = isUnderReal(base, abs).real;
    for (const field of ['activeRel', 'journalRel', 'principlesRel', 'decisionsRel', 'lessonsRel', 'goalsRel',
      'decisionsDir', 'lessonsDir', 'goalsDir', 'logRel']) {
      if (!info[field]) continue;
      const role = path.resolve(base, info[field]);
      const actual = isUnderReal(base, role).real;
      check(!isUnder(role, abs) && !isUnder(abs, role) && !(actual && real && (isUnder(actual, real) || isUnder(real, actual))),
        `事项存储与 ${field} 路径冲突。`, { roleCollision: true });
    }
  }
  return abs;
}

/** 读路径专用选项：允许"额外硬链接全部在记忆目录之外"的文件（云盘同步临时链接）。 */
export const WORK_READ = Object.freeze({ allowExternalHardLink: true });

const aliasScanCache = new Map();
const ALIAS_SCAN_TTL_MS = 2000;
function inodeKey(st) { return `${st.dev}:${st.ino}`; }
function scanMemoryInodes(base) {
  const byIno = new Map();
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue; // 链接本身不构成"记忆目录内别名"，由 lstat 逐路径判定
      if (e.isDirectory()) { walk(abs); continue; }
      if (!e.isFile()) continue;
      let st;
      try { st = fs.lstatSync(abs); } catch { continue; }
      const k = inodeKey(st);
      const list = byIno.get(k);
      if (list) list.push(abs); else byIno.set(k, [abs]);
    }
  };
  walk(base);
  return byIno;
}
/** 记忆目录内与目标同 inode 的**其它**路径（空数组 ⇒ 额外链接全在记忆目录之外）。 */
function memoryAliases(info, abs, st) {
  const base = path.resolve(info.memoryBase);
  const key = process.platform === 'win32' ? base.toLowerCase() : base;
  const now = Date.now();
  let cached = aliasScanCache.get(key);
  if (!cached || now - cached.at > ALIAS_SCAN_TTL_MS) {
    cached = { at: now, byIno: scanMemoryInodes(base) };
    aliasScanCache.set(key, cached);
  }
  const target = path.resolve(abs);
  return (cached.byIno.get(inodeKey(st)) ?? []).filter(p => path.resolve(p) !== target);
}
/** 测试与诊断用：清掉别名扫描缓存。 */
export function clearWorkAliasCache() { aliasScanCache.clear(); }

/** Serialize synchronous mutations across hosts too. Never steal a lock by age;
 * an interrupted owner leaves an explicit, inspectable recovery instruction. */
export function withWorkLock(info, fn) {
  let file, token, fd;
  try {
    if (!info.manifest || info.memoryRootUnsafe || !fs.existsSync(info.memoryBase)) return fn();
    file = safeFile(info, '.ledger-write.lock', true);
    token = JSON.stringify({ pid: process.pid, since: new Date().toISOString(), nonce: randomUUID() });
    try { fd = fs.openSync(file, 'wx', 0o600); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      return { ok: false, busy: true, reason: '同项目写锁正在使用，请回读重试；若宿主异常退出，核实 .ledger-write.lock 中进程已结束后再移走残锁。' };
    }
    try { fs.writeFileSync(fd, token, 'utf8'); }
    catch (e) {
      // Exclusive owner; don't leave a permanent empty/partial lock on ENOSPC.
      const st = fs.fstatSync(fd), again = fs.lstatSync(file);
      if (st.dev === again.dev && st.ino === again.ino) fs.unlinkSync(file);
      throw e;
    }
    return fn();
  } catch (e) { return failWork(e); }
  finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* closing an already closed handle */ }
      try { if (optionalText(file) === token) fs.unlinkSync(file); } catch { /* never remove another owner's lock */ }
    }
  }
}

export function checkedBody(info, raw, role, key) {
  const fp = readFingerprint3(raw);
  if (!fp.ok) {
    check(!fp.corrupt && !fp.all, `指纹异常，保留 ${role} 原文：${fp.reason}`);
    return raw;
  }
  // ★ 独立副本分家后，封存/受保护原件仍带**旧项目标识**（绝不重签）。
  //   只有"清单登记同源 + 逐文件 sha256 绑定 + 指纹自洽"的未改写文件才允许兼容读取；
  //   封印保护一点没放宽（绑定不符 / 改过一个字节 ⇒ 照旧拒绝）。
  const projectOk = !project(info) || fp.id.project === project(info) ||
    originCompatAllowsRaw(info, raw).ok === true;
  check(projectOk && fp.id.kind === role &&
    (!key || fp.id.key === key) && verifySeal(raw, fp).ok, `${role} 的项目、身份或内容指纹不匹配，已停止自动写回。`);
  return applyFingerprint3(raw, undefined, { strip: true }).text;
}

function fileFor(info, stage, ref, opts = {}) {
  check(['pending', 'history'].includes(stage) && typeof ref === 'string' && validRef.test(ref), 'workRef 无效，请先 workAction:list。');
  return safeFile(info, `${store}/${stage}/${ref}.md`, true, opts);
}

export function listRefs(info, stage, id) {
  check(['pending', 'history'].includes(stage), '事项记录分区无效。');
  const dir = safeFile(info, `${store}/${stage}`, true, WORK_READ);
  try {
    const names = fs.readdirSync(dir);
    const refs = names.filter(n => /^[a-f0-9]{32}\.md$/.test(n) && (!id || n.startsWith(itemPrefix(id))))
      .map(n => n.slice(0, -3)).sort();
    // Under a tight injection budget show the latest draft, not whichever
    // SHA happens to sort first. lstat never follows a substituted file link.
    if (stage === 'pending' && refs.length > 1) {
      const times = new Map(refs.map(ref => [ref, fs.lstatSync(path.join(dir, `${ref}.md`)).mtimeMs]));
      refs.sort((a, b) => times.get(b) - times.get(a));
    }
    return refs;
  } catch (e) { if (e.code !== 'ENOENT') throw e; return []; }
}

export function makeRecord(info, data, original, session) {
  const key = JSON.stringify([project(info), data.item ?? data.mode, data.previous ?? null, data.baseHash, original]);
  return { ...data, v: 1, ref: itemPrefix(data.item?.id) + digest(key).slice(0, 24), project: project(info),
    created: new Date().toISOString(), session: session ?? null, original };
}

const boundary = '\n```\n\n## 原文（逐字；现场版本与证据见上方记录）\n\n';
function encode(record) {
  const { original, ...meta } = record;
  const text = '# 工作事项 · ' + record.ref + '\n\n```json\n' + JSON.stringify(meta, null, 2) + boundary + original;
  return `<!-- ledger-work:v1 ${digest(text)} -->\n${text}`;
}
export function loadRecord(info, stage, ref) {
  const raw = optionalText(fileFor(info, stage, ref, WORK_READ));
  if (raw === undefined) return;
  return decode(raw, ref, info);
}
export function verifyRecordText(raw, ref, info) {
  try { decode(raw, ref, info); return true; } catch { return false; }
}
function decode(raw, ref, info) {
  const text = raw.slice(raw.indexOf('\n') + 1);
  const pos = text.indexOf(boundary);
  check(raw.startsWith(`<!-- ledger-work:v1 ${digest(text)} -->\n`) && pos > 0,
    `事项原件 ${ref} 已变化或损坏；先核对 ${store}/ 下的 ${ref}.md。`);
  const record = JSON.parse(text.slice(text.indexOf('```json\n') + 8, pos));
  record.original = text.slice(pos + boundary.length);
  info ??= { manifest: { projectId: record.project } };
  // ★ 独立副本分家后，旧事项收据仍记着旧项目标识 ⇒ 只在同源 + 逐文件版本绑定成立时兼容读取。
  const sameProject = record.project === project(info);
  const compat = sameProject || (record.project ? originCompatAllowsRaw(info, raw).ok === true : false);
  const effectiveInfo = sameProject ? info : { manifest: { ...(info.manifest ?? {}), projectId: record.project } };
  check(record.v === 1 && record.ref === ref && compat &&
    makeRecord(effectiveInfo, record, record.original).ref === ref && encode(record) === raw, `事项 ${ref} 身份不一致。`);
  return record;
}

export function savePending(info, record, prior) {
  const file = fileFor(info, 'pending', record.ref);
  const current = optionalText(file);
  const text = encode(record);
  if (current === text) return;
  check(current === (prior ? encode(prior) : undefined), '待合并原件已有变化，请重读。', { stale: true });
  const saved = writeFileAtomic(file, text, { mode: 0o600 });
  check(saved.ok && optionalText(file) === text, `待合并写入或回读失败：${saved.reason ?? file}`);
}

export function completeRecord(info, record) {
  const from = fileFor(info, 'pending', record.ref), to = fileFor(info, 'history', record.ref);
  check(optionalText(from) === encode(record), '待合并原件已变化，停止结清。');
  check(optionalText(to) === undefined, '同号历史已存在，请核对原件，不覆盖。');
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
  check(loadRecord(info, 'history', record.ref), '事项历史未能回读，需复核。');
}

export function pendingResult(record, failure) {
  return { ...failure, ok: false, pending: true, workRef: record.ref,
    pendingPath: `${store}/pending/${record.ref}.md`, hint: 'ledger_archive',
    reason: `${failure.reason} 原始进展已单独保全，待合并。先 ledger_archive({workAction:"read",workRef:"${record.ref}"})，核对后用 merge。` };
}

export function holdDraft(info, args, raw, failure, session) {
  try {
    const record = makeRecord(info, { mode: args.mode === 'append' ? 'append' : 'replace',
      missingAtStart: raw === undefined,
      ...(args.stale && args.mode === 'replace' ? { ambiguous: true } : {}),
      baseHash: digest(raw ?? ''), revision: revOf(info) }, args.content, session);
    const prior = loadRecord(info, 'pending', record.ref);
    if (!prior) savePending(info, record);
    return pendingResult(record, failure);
  } catch (e) {
    return { ...failure, pending: false, reason: `${failure.reason} 独立保全失败，勿丢弃本次输入：${e.message}` };
  }
}

// One immutable copy per item version. Stable placement also covers a retry after
// a crash at a week/month boundary. Never truncate a pre-existing archive file.
export function archiveCopy(info, record, block, write) {
  const { dir } = archiveStamp(new Date(record.created), info.manifest?.archiveWeekMode);
  const file = safeFile(info, path.join(info.archiveRel, dir, `${record.ref}-work.md`), true);
  const body = `# 事项${record.item.status === 'cancelled' ? '取消' : '完成'}归档 · ${record.item.id}\n\n` +
    `原始记录：${store}/history/${record.ref}.md · ledger_archive({workAction:"restore",workRef:"${record.ref}",ifRevision:当前修订号})\n\n${block}\n`;
  const current = optionalText(file);
  const identity = identityOfPath(info, file);
  check(identity?.kind === 'archive', '归档存储与清单角色不一致。');
  if (write && current === undefined) {
    const payload = project(info) ? applyFingerprint3(body, { ...identity, project: project(info) },
      { brand: path.basename(info.manifestPath) === '.ledger-memory.json' ? 'v4' : undefined }).text : body;
    const result = writeFileAtomic(file, payload);
    check(result.ok, `原文归档失败：${result.reason}`);
  }
  const raw = optionalText(file);
  check(raw !== undefined && (!project(info) || readFingerprint3(raw).ok) &&
    checkedBody(info, raw, 'archive', identity.key).trimEnd() === body.trimEnd(),
  `归档副本复核不一致：${record.ref}，未移除活跃原文。`);
  return toGitRel(info.memoryBase, file);
}
