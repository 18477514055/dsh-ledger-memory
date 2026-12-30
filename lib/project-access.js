// Registered DSH tools only. Never change a session lock, the process cwd or
// shared settings to run an operation on a different project.
import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { MANIFEST_REL_CANDIDATES, ledgerMemoryHomeDir } from './daemon-bridge.js';
import { CONTINUITY_SCOPES } from './continuity-index.js';
import { archiveStamp } from './base.js';
import { V5_WORK_METER_REL } from './v5-cooling.js';

const projectAccessContext = new AsyncLocalStorage();
export const inCrossProject = () => projectAccessContext.getStore() !== undefined;
export function recordVisitorAudit(root) {
  const scope = projectAccessContext.getStore();
  if (scope && same(root,scope.root)) scope.audits++;
}
const deny = reason => ({ok:false, reason:`跨项目台账：${reason}`});
const same = (a,b) => path.relative(a,b) === '';
function contains(base, candidate) {
  const rel = path.relative(base, candidate);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

// Explicit allow-list: an added operation must not inherit a tool's permission.
// Classify by the branch that actually executes (not just by a plan/preview bit).
function operation(name, a) {
  const byOp = (read, write) => read.includes(a.op) ? 'read' : write.includes(a.op) ? 'write' : null;
  switch (name) {
    case 'ledger_status': case 'ledger_read': case 'ledger_log': case 'ledger_search': return 'read';
    case 'ledger_log_write': case 'ledger_handoff': return 'write';
    case 'ledger_write':
      if (!['active','decisions','journal','goals','lessons'].includes(a.target)) return null;
      return a.preview === true ? 'read' : 'write';
    case 'ledger_archive':
      if (a.workAction === undefined) return a.plan === true ? 'read' : 'write';
      if (a.plan) return null;
      if (['list','read'].includes(a.workAction)) return 'read';
      return ['merge','restore','maintain'].includes(a.workAction) ? 'write' : null;
    case 'ledger_goals': return byOp(['tree'], ['upsert','lesson','status','rm']);
    case 'ledger_lessons': return byOp(['list'], ['add','revise','supersede','retire','rm']);
    case 'ledger_extension': return byOp(['list','read'], ['write','create','update','delete']);
    case 'ledger_opinions': return byOp(['list'], ['add','resolve','dismiss','delete']);
    case 'ledger_index': return byOp([undefined,'show'], ['write']);
    case 'ledger_map':
      // expand accepts arbitrary refs in flat projects. No note registration,
      // identity changes, bulk curation or host/session management here either.
      if (a.op === 'audit' && (a.auditAction ?? 'query') === 'query') return 'read';
      if (a.op === 'temporary' && ['list','read'].includes(a.temporary?.action)) return 'read';
      return byOp(['overview','query','diff','occurrences'], []);
    default: return null;
  }
}

const projectAccessReserved = /(?:^|[\\/])(?:\.dsh|\.ledger-memory|\.git|sessions|storages|plugin-data|node_modules)(?:[\\/]|$)/i;
function protectedPath(abs) {
  return abs === path.parse(abs).root || projectAccessReserved.test(abs) ||
    [process.env.DSH_HOME, ledgerMemoryHomeDir()].some(p => p && contains(path.resolve(p),abs));
}
function invalidName(s) {
  return !s || /[\x00-\x1f:]/.test(s) || (s !== '.' && s !== '..' && /[. ]$/.test(s));
}
function validRoot(raw) {
  if (/^(?:[\\/]{2}|[a-z]:(?![\\/]))/i.test(raw)) return false; // No UNC/device namespaces or drive-relative roots.
  if (process.platform === 'win32' && path.isAbsolute(raw) && !/^[a-z]:[\\/]/i.test(raw)) return false;
  return !raw.slice(path.parse(raw).root.length).split(/[\\/]/).some(s => s && invalidName(s));
}
// Only fixed role names may leave the guard. Do not forward a raw exception,
// destination, file name or file contents, including for write-only callers.
class ProjectBoundaryError extends Error {}
function statPlain(abs, role = '记忆文件', indexOnly = false) {
  const st = fs.lstatSync(abs,{throwIfNoEntry:false});
  if (st?.isFile() && st.nlink !== 1 && !indexOnly) {
    throw new ProjectBoundaryError(`${role}存在共享硬链接，无法确认独立性。若正在同步，请等待同步完成后重新核对；无需重新初始化。`);
  }
  if (st && !st.isDirectory() && !st.isFile()) throw new ProjectBoundaryError(`${role}含符号链接、目录联接或特殊文件。请使用真实项目路径。`);
  return st;
}
function checkRoot(abs) {
  // Check each component too: a link that leaves and re-enters the workspace
  // must not appear to be a locally selected subproject.
  if (protectedPath(abs)) throw Error('protected root');
  for (let d = abs; d !== path.dirname(d); d = path.dirname(d)) statPlain(d);
  if (fs.existsSync(abs) && !same(abs,fs.realpathSync.native(abs))) throw Error('root alias');
  for (const rel of MANIFEST_REL_CANDIDATES) statPlain(path.join(abs,rel),'项目清单');
}
function memoryPath(base, rel, role, indexOnly = false) {
  if (typeof rel !== 'string' || !rel.trim() || rel !== rel.trim() || /^[\\/]/.test(rel) ||
      rel.split(/[\\/]/).some(s => s === '..' || (s && invalidName(s)))) throw Error('invalid manifest path');
  const abs = path.resolve(base,rel);
  if (protectedPath(abs) || same(base,abs) || !contains(base,abs)) throw Error('unsafe destination');
  for (let d = abs; !same(d,base); d = path.dirname(d)) statPlain(d,role,indexOnly && d === abs);
  return abs;
}

// Check the registered memory surfaces, never recursively scan the source tree.
// Legacy log appenders and backups can open children not named in the manifest.
function verifyProject(root, deps, name, input, mode) {
  const rel = MANIFEST_REL_CANDIDATES.find(x => fs.existsSync(path.join(root,x)));
  if (!rel) return false;
  const mf = JSON.parse(fs.readFileSync(path.join(root,rel),'utf8'));
  const memory = mf.memoryRoot ? memoryPath(root,mf.memoryRoot) : root;
  // An external manifest does not grant general access to the working tree.
  const textFile = /\.(?:md|markdown|txt)$/i;
  for (const field of ['active','decisions','lessons','goals','principles','journal','state']) {
    if (mf[field] && (typeof mf[field] !== 'string' || !textFile.test(mf[field]))) return false;
  }
  if (!statPlain(memoryPath(memory,mf.active,'活跃台账'),'活跃台账')?.isFile()) return false;
  if (input.workItem?.receipt?.path) memoryPath(memory,input.workItem.receipt.path);
  if (input.archiveFile) {
    if (!textFile.test(input.archiveFile)) return false;
    memoryPath(memory,input.archiveFile);
  }
  const info = deps.inspect(root);
  if (!info.manifest || !info.activeExists || info.unsafePaths?.length || !same(memory,info.memoryBase)) return false;
  const writes = mode === 'write';
  const role = name === 'ledger_goals' ? 'goals' : name === 'ledger_lessons' ? 'lessons' :
    name === 'ledger_index' ? input.kind : ['ledger_write','ledger_read'].includes(name) ? input.target : null;
  const managed = !!input.workItem || (name === 'ledger_archive' && !!input.workAction);
  const canCool = writes && (role === 'active' || managed) && info.activeText?.includes('<!-- work:');
  const needs = kind => role === kind || (name === 'ledger_index' && !role) ||
    ((managed || canCool) && ['decisions','journal'].includes(kind));
  const protectedFiles = ['PRINCIPLES.md',info.principlesRel].filter(Boolean).map(p => memoryPath(memory,p,'原则文件',role !== 'principles'));
  if (protectedFiles.some(file => same(file,info.activeAbs))) return false;
  // A writer id is for attribution, never a live hotState slot. STATE is
  // index-only. Only an archive plan consumes the work meter.
  if (name === 'ledger_archive' && input.plan === true) memoryPath(memory,V5_WORK_METER_REL,'工作量表');
  for (const kind of ['decisions','journal','lessons','goals']) {
    const p = info[`${kind}Rel`];
    if (!p) continue;
    const file = memoryPath(memory,p,'记忆文件',!needs(kind) || !!info[`${kind}Dir`]);
    if (protectedFiles.some(x => same(file,x))) return false;
  }
  if (writes || name === 'ledger_status') for (const p of MANIFEST_REL_CANDIDATES) memoryPath(memory,p,'清单镜像');
  for (const p of [info.manifest.state,'STATE.md'].filter(Boolean)) {
    const file = memoryPath(memory,p,'状态视图',true);
    if (protectedFiles.some(x => same(file,x))) return false;
  }
  // A sync client may hardlink yesterday's logs or archive files. Never follow
  // or modify a shared file, but don't make unrelated tools depend on it.
  const graph = name === 'ledger_map' || name === 'ledger_search' ||
    (name === 'ledger_read' && (input.archiveFile || (input.entry && ['goals','lessons','decisions'].includes(input.target))));
  // Index-only reads already validate each opened file (including cache hits)
  // and report coverage gaps. Walk only raw readers and actual write surfaces.
  const now = new Date();
  const period = archiveStamp(now,mf.archiveWeekMode).dir;
  const dirs = new Set();
  const namedCard = name === 'ledger_read' && typeof input.entry === 'string' && input.entry.trim();
  const surfaces = [
    ...['decisions','lessons','goals'].map(kind => [info[`${kind}Dir`],needs(kind),kind]),
    [info.handoffRel,name === 'ledger_handoff'],
    ['_work-items',managed || canCool || (writes && role === 'active')],
    ['_memory-map',graph || name === 'ledger_opinions'],
    ['_backup',writes && ['ledger_write','ledger_archive','ledger_lessons','ledger_goals'].includes(name)],
    ['extensions',name === 'ledger_extension'], ['_temporary-items',name === 'ledger_map' && input.op === 'temporary'],
    [info.logRel,name === 'ledger_log'],[info.archiveRel,role === 'archive'],
  ];
  for (const [p,needed,kind] of surfaces) {
    if (!p) continue;
    const dir = memoryPath(memory,p);
    if (protectedFiles.some(x => contains(dir,x))) return false;
    if (!needed) continue;
    if (kind && namedCard && kind === role) memoryPath(dir,namedCard+'.md','目标卡片');
    else dirs.add(dir);
  }
  if (writes && info.logRel) {
    memoryPath(memory,path.join(info.logRel,period));
    const log = name === 'ledger_log_write' ? deps.logFileRel(info,'L1',now) : deps.auditFileRel(info,now);
    if (log) memoryPath(memory,log,'目标日志');
  }
  if (writes && info.archiveRel && (name === 'ledger_archive' || canCool)) {
    dirs.add(memoryPath(memory,path.join(info.archiveRel,period)));
  }
  let budget = 30000;
  function walk(dir,depth) {
    if (!statPlain(dir)) return;
    if (depth > 24) throw Error('deep memory tree');
    for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      if (--budget < 0 || projectAccessReserved.test(entry.name) || entry.isSymbolicLink()) throw Error('unsafe tree');
      const child = path.join(dir,entry.name);
      if (entry.isDirectory()) walk(child,depth+1);
      else statPlain(child,'记忆目录中的文件');
    }
  }
  for (const dir of dirs) walk(dir,0);
  return info;
}

// Never forward a caller's previous text, excerpts, diffs, preview, exception
// messages or conflict payloads with write-only access. Fail closed on new keys.
function projectAccessReceipt(result) {
  if (result?.ok === false && result.nothingWritten === true) return {
    ...deny(result.stale ? '目标版本已变化；请核对目标项目后合并，未覆盖。' : '写前校验未通过，目标未改动。'),
    nothingWritten:true, ...(result.stale ? {stale:true} : {}),
  };
  if (result?.ok !== true || result.wrote === false) return deny('修改未确认成功。请在目标项目中核对，勿盲目重试。');
  const r = {ok:true,crossProject:true};
  if (Number.isSafeInteger(result.revision)) r.revision = result.revision;
  for (const k of ['changed','created','wrote']) if (typeof result[k] === 'boolean') r[k] = result[k];
  return r;
}

// Resolve a selection, not a permission. Both execution and receipt attribution
// must use the same base, including the existing-container fallback.
export function ledgerTargetPath(base, cwd, raw) {
  const primary = path.resolve(base,raw);
  if (!cwd || same(base,cwd) || path.isAbsolute(raw) || fs.existsSync(primary)) return primary;
  const fallback = path.resolve(cwd,raw);
  return fs.existsSync(fallback) ? fallback : primary;
}

export function wrapProjectTool(tool, settings, deps) {
  const {name, execute} = tool;
  // DSH 0.4.0-rc.2：非执行宿主工具须显式声明 host: "independent"，否则远程 Exec Host / PTC 下报 HOST_UNSUPPORTED
  const hostSpec = tool.host === undefined ? { host: "independent" } : {};
  if (typeof execute !== 'function') return { ...tool, ...hostSpec };
  return {...tool, ...hostSpec, async execute(args, exec) {
    if (args?.root === undefined || (typeof args.root === 'string' && !args.root.trim())) return execute(args,exec);
    if (typeof args.root !== 'string' || !validRoot(args.root.trim())) return deny('root 路径无效。');
    const raw = args.root.trim();
    const base = deps.projectRootOf(exec?.agent);
    const cwd = deps.sessionCwdOf ? deps.sessionCwdOf(exec?.agent?.session) : exec?.agent?.session?.header?.cwd;
    if (!base || typeof cwd !== 'string' || !path.isAbsolute(cwd)) return deny('缺少当前项目工作目录。');
    const root = ledgerTargetPath(base,cwd,raw);
    if (same(base,root)) return execute({...args,root},exec);
    if (!path.isAbsolute(raw) && ![base,cwd].some(d => contains(deps.findWorkspaceRoot(d) ?? d,root))) {
      return deny('相对路径越出了当前工作区；跨工作区须显式指定绝对项目根。');
    }
    const selection = contains(cwd,root) && (same(base,cwd) || name === 'ledger_lock') &&
      ![...MANIFEST_REL_CANDIDATES,'.git'].some(p => fs.existsSync(path.join(cwd,p))) && !deps.guessActive(cwd);
    if (selection) {
      try { checkRoot(root); } catch { return deny('子项目路径含链接、受保护目录或不可验证。'); }
      return execute({...args,root},exec);
    }
    const mode = operation(name,args);
    if (!mode || args.hotState !== undefined) return deny('该操作仅限当前项目。');
    const cfg = settings();
    const canRead = cfg?.allowCrossProjectRead === true;
    if (mode === 'read' ? !canRead : cfg?.allowCrossProjectWrite !== true) {
      return deny(mode === 'read' ? '未开启跨项目读取（allowCrossProjectRead）。' : '未开启跨项目修改（allowCrossProjectWrite）。');
    }
    const input = {...args,root};
    if (name === 'ledger_search' || name === 'ledger_map') {
      if (args.scopes !== undefined && (!Array.isArray(args.scopes) || args.scopes.some(s => !CONTINUITY_SCOPES.includes(s)))) {
        return deny('只允许检索台账记忆，不含代码、文档、会话或外部笔记。');
      }
      input.scopes = args.scopes?.length ? [...args.scopes] : [...CONTINUITY_SCOPES];
    }
    // Identity belongs to the calling conversation, not the selected project.
    // Never accept it from tool arguments or forward the live agent/services.
    const session = exec?.agent?.session;
    const sid = session?.header?.id || session?.id;
    const identified = typeof sid === 'string' && /^[a-zA-Z0-9_.:@-]{1,200}$/.test(sid);
    if (mode === 'write' && !identified) return deny('未取得发起会话的真实编号，未写入。请从原会话重试。');
    const tag = identified ? deps.tagOfId(sid) : undefined;
    if (mode === 'write' && !tag) return deny('发起会话缺少可登记的短编号，未写入。');
    const header = {cwd:root, ...(mode === 'write' ? {id:sid} : {})};
    const scope = {root,audits:0};
    return projectAccessContext.run(scope,async () => {
      let info;
      try {
        checkRoot(root);
        info = verifyProject(root,deps,name,input,mode);
        if (!info) return deny('目标须为已初始化且清单、活跃台账和记忆路径有效的项目。');
      } catch (error) {
        if (error instanceof ProjectBoundaryError) return deny(error.message);
        if (error instanceof SyntaxError) return deny('目标清单无法解析，请在目标项目核对原件。');
        return deny('目标路径受保护、含别名或记忆边界无法验证。请核对真实项目根与已登记的记忆路径。');
      }
      try {
        const result = await execute(input,{agent:{session:{header}}});
        const receipt = canRead ? {...result,crossProject:true} : projectAccessReceipt(result);
        if (tag) receipt.sessionTag = tag;
        if (mode === 'read' && result?.ok && ['ledger_status','ledger_read'].includes(name)) {
          receipt.targetRules = {
            ...(tag ? {entryPrefix:`[${tag}]`} : {}),
            maxActiveLines:info.maxActiveLines, protocolVersion:info.manifest.protocolVersion ?? 1,
            principles:info.principlesRel ?? null, journal:info.journalRel ?? null,
            hint:'按目标项目原则和格式记录，新增条目标自己的会话编号。整份替换或归档用目标 ifRevision，单条编辑用 ifMatch；冲突先回读。跨项目操作不抵本项目收尾。',
          };
        }
        // These operations have no native change-register path. Keep one
        // metadata-only audit entry, never a second copy of the submitted text.
        if (mode === 'write' && result?.ok && result.wrote !== false && result.changed !== false && info.logRel &&
            !scope.audits && name !== 'ledger_log_write') {
          try {
            deps.appendAudit(root,info,{tag,sessionId:sid,target:name.slice(7),mode:input.op ?? 'write',
              relPath:({ledger_extension:'extensions',ledger_index:result.dir,ledger_handoff:info.handoffRel,ledger_opinions:'_memory-map'})[name] ?? name,
              lines:1,revision:result.revision});
          } catch { /* The operation has committed. Do not prompt a duplicate. */ }
          if (!scope.audits) receipt.auditWarning='修改已完成，但变更日志未确认。请核对，不要重试写入。';
        }
        if (result?.revisionWarning && !canRead) receipt.revisionWarning='正文已写入，修订号未确认。请核对，不要重复追加。';
        return receipt;
      } catch { return deny('执行失败，请到目标项目核对结果。'); }
    });
  }};
}
