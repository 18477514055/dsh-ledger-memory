/** P2 外部来源。只编目地址；正文打开、版本对照由索引层另行校验。 */
import fs from 'node:fs';
import path from 'node:path';
import { readVerified, redactContinuityText } from './continuity-cache.js';
import { collectVisibleEvents, keepEvidence } from './continuity-session.js';

const docs = /\.(?:md|mdx|markdown|rst|adoc|asciidoc|txt)$/i;
const code = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|html?|css|scss|sass|less|pyi?|rb|php|lua|go|rs|[ch]|[ch](?:pp|xx|h)|cc|cs|fsx?|vb|java|kt[s]?|swift|scala|dart|exs?|erl|hrl|hs|clj|sql|sh|bash|zsh|ps1|psm1|cmd|bat|r|jl|zig|sol|proto|graphql|gql|gradle|cmake)$/i;
// 不把任意 JSON/YAML/TOML、环境设置、数据快照、依赖锁文件都当作工程配置。
const config = /^(?:package\.json|(?:ts|js)config(?:\.[\w-]+)?\.json|(?:eslint|prettier|babel|jest|vitest|vite|webpack|rollup|postcss|tailwind)\.config\.json|pnpm-workspace\.yaml|pyproject\.toml|cargo\.toml|go\.(?:mod|work)|pom\.xml|[\w.-]+\.(?:csproj|fsproj|vbproj)|requirements(?:-dev)?\.txt|cmakelists\.txt|makefile|dockerfile|gemfile)$/i;
const generated = /^(?:node_modules|bower_components|vendor|third[_-]?party|dist|build|out|bin|obj|target|coverage|__pycache__|__snapshots__|venv|env|cache|logs?|test-results|playwright-report|artifacts?|generated|releases?|packages-cache|temp|tmp|sessions|storages|plugin-data|backups?|备份|临时|产物|生成物)$/i;
const sensitive = /(?:secret|credentials?|password|passwd|passphrase|private|api[-_ .]?key|access[-_ .]?key|token|session[-_ .]?key|cookies?|keystore|keychain|id[_-](?:rsa|ed25519|ecdsa|dsa)|(?:^|[_. -])(?:auth|oauth|keys?|pwd|certs?|ssh|local|env|vault|sensitive)(?:[_. -]|$)|密钥|密码|凭据|令牌|口令|私钥|敏感)/i;
const temporary = /(?:^[.~#]|[\x00-\x1f\\:]|^_*(?:tmp|temp|bak|backup|cache|临时|备份)(?:$|[-_. ])|(?:^|[_. -])(?:bak|tmp|temp|old|orig|copy|backup|min|bundle|compiled|generated|designer)(?:\.|$)|\.g\.cs$|\(\d+\)(?:\.|$)|-ledger-memory$)/i;
const projectMarker = /^(?:\.git|\.ledger-memory\.json|\.dsh-ledger\.json)$/i;

export function isSensitiveSourceName(name) {
  return typeof name !== 'string' || sensitive.test(name) || /\.(?:pem|key|p12|pfx|jks|kdbx|crt|cer|der|keystore)$/i.test(name) ||
    redactContinuityText(name) !== name;
}

function rootOf(info) {
  const root = info?.projectRoot;
  if (typeof root !== 'string' || !path.isAbsolute(root) || info.isContainer || info.manifestBroken ||
      info.memoryRootUnsafe || info.unsafePaths?.length || !(info.activeRel || info.manifest?.active || info.isGitRepo)) return;
  const abs = path.resolve(root);
  if (abs === path.parse(abs).root || /(?:^|[\\/])(?:sessions|storages|\.dsh)(?:[\\/]|$)/i.test(abs)) return;
  try {
    // 不把联接下的另一个项目当作本项目，也不向上找仓库。
    if (fs.lstatSync(abs).isDirectory() && !path.relative(abs, fs.realpathSync.native(abs))) return abs;
  } catch { /* 根失效时不回落到 process.cwd() */ }
}

function memoryPaths(info, root) {
  const paths = new Set();
  const base = path.resolve(root, info.memoryBase || info.memoryRoot || info.manifest?.memoryRoot || '.');
  const add = rel => {
    if (typeof rel === 'string' && rel) paths.add(path.resolve(base, rel).toLowerCase());
  };
  if (path.relative(root, base)) add('.');
  else {
    for (const key of ['activeRel', 'decisionsRel', 'principlesRel', 'goalsRel', 'lessonsRel', 'journalRel',
      'decisionsDir', 'goalsDir', 'lessonsDir', 'logRel', 'archiveRel', 'handoffRel']) add(info[key]);
    for (const key of ['active', 'decisions', 'principles', 'goals', 'lessons', 'journal', 'decisionsDir',
      'goalsDir', 'lessonsDir', 'logDir', 'archiveDir', 'handoffDir']) add(info.manifest?.[key]);
    for (const rel of ['extensions', 'capsules', '_stash', '_handoff', '_work-items', '_temporary-items', '_ledger-log', '_ledger-archive', 'STATE.md']) add(rel);
  }
  return paths;
}

// 仅读当前根的有限元数据，不跟随 .git 文件指向的外部 worktree 存储、符号链接或硬链接。
function metadata(file, limit) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > limit) throw new Error('unexpected metadata');
  return readVerified(file, file, stat).raw.replace(/^\uFEFF/, '');
}

function branchOf(root, info, gaps) {
  if (!info.isGitRepo) return '';
  try {
    const git = path.join(root, '.git');
    if (fs.lstatSync(git).isDirectory()) {
      const head = metadata(path.join(git, 'HEAD'), 1024).trim();
      const branch = /^ref: refs\/heads\/([^\s\x00-\x1f]+)$/.exec(head)?.[1];
      if (branch && branch.length<=160 && !isSensitiveSourceName(branch)) return branch;
      if (/^(?:[\da-f]{40}|[\da-f]{64})$/i.test(head)) return `detached:${head}`;
    }
  } catch { /* 不输出失败路径或内容 */ }
  gaps.push('仅当前项目工作树；本地 HEAD 不可确认，分支未知。');
  return '';
}

// 保守遵守目录内的排除规则。不应用 ! 重新纳入（宁可少收，也不把排除项暴露出来）。
function ignores(dir, entries, inherited) {
  if (!entries.some(e => e.name === '.gitignore')) return inherited;
  const rules = metadata(path.join(dir, '.gitignore'), 256 * 1024).split(/\r?\n/)
    .map(s => s.trim()).filter(s => s && !/^[#!]/.test(s))
    .map(s => s.replace(/\/$/, '')).filter(Boolean);
  return [...inherited, (abs, name) => {
    const rel = path.relative(dir, abs).split(path.sep).join('/');
    return rules.some(glob => path.matchesGlob(glob.includes('/') ? rel : name, glob.replace(/^\//, '')));
  }];
}

export function collectProjectSources(info, scopes) {
  const files = [], gaps = [];
  const wanted = new Set(Array.isArray(scopes) ? scopes : []);
  if (!wanted.has('docs') && !wanted.has('code')) return { files, gaps, branch: '' };
  const root = rootOf(info);
  if (!root) return { files, gaps: ['不是可确认的独立项目或项目路径不安全，未扫描工程。'], branch: '' };
  const memory = memoryPaths(info, root);
  const branch = branchOf(root, info, gaps);
  const pending = [{ dir: root, rules: [] }];
  let unavailable = 0, linked = 0, nested = 0;
  while (pending.length) {
    const { dir, rules } = pending.pop();
    try {
      if (!fs.lstatSync(dir).isDirectory() || path.relative(dir, fs.realpathSync.native(dir))) { linked++; continue; }
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      if (dir !== root && entries.some(e => projectMarker.test(e.name))) { nested++; continue; }
      const ignore = ignores(dir, entries, rules);
      for (const entry of entries) {
        const name = entry.name;
        if (generated.test(name) || isSensitiveSourceName(name) || temporary.test(name)) continue;
        const abs = path.join(dir, name);
        if (memory.has(abs.toLowerCase()) || ignore.some(test => test(abs, name))) continue;
        if (entry.isSymbolicLink()) { linked++; continue; }
        if (entry.isDirectory()) { pending.push({ dir: abs, rules: ignore }); continue; }
        const scope = config.test(name) || code.test(name) ? 'code' : docs.test(name) ? 'docs' : null;
        if (!wanted.has(scope) || !scope || !entry.isFile()) continue;
        try {
          const stat = fs.lstatSync(abs);
          if (!stat.isFile() || stat.nlink !== 1) { linked++; continue; }
          fs.accessSync(abs, fs.constants.R_OK);
          files.push({ scope, abs, ref: path.relative(root, abs).split(path.sep).join('/') });
        } catch { unavailable++; }
      }
    } catch { unavailable++; }
  }
  if (unavailable) gaps.push(`有 ${unavailable} 处文件、目录或排除规则不可读，未完整扫描。`);
  if (linked || nested) gaps.push(`已隔离 ${linked} 处链接、${nested} 个嵌套项目，未核验其内容。`);
  files.sort((a, b) => a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);
  return { files, gaps, branch };
}

export function collectSessionSources(info, agent, query, answersOnly = false) {
  return collectVisibleEvents(rootOf(info), info, agent?.session, query, answersOnly);
}

export function retainSessionEvidence(info, session, event) {
  try {
    if (event?.type !== 'user/message' && event?.type !== 'tool/result') return { saved: false };
    const root=rootOf(info);
    return keepEvidence(root, info, session, event, ()=>branchOf(root,info,[]));
  } catch { return { saved: false, reason: '项目会话证据未能保全' }; }
}
