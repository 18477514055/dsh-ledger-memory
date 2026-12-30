/** Read-only corpus for an inspect() snapshot. Presentation limits belong to the
 * caller, not the inventory. Only explicitly supplied external paths are opened.
 * This leaf does not invoke inspect(), the daemon, or host/session APIs. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getHeapStatistics } from 'node:v8';
import { isUnder } from './base.js';
import { readFingerprint3 } from './fingerprint.js';
import { verifyRecordText } from './work-storage.js';
import { isSensitiveSourceName } from './continuity-sources.js';
import { assertFile, cachedFile, fileStamp, readVerified, redactContinuityText, segmentFile } from './continuity-cache.js';

export { redactContinuityText };
export const CONTINUITY_SCOPES = Object.freeze(['decisions', 'lessons', 'goals', 'archive', 'stash', 'ledger',
  'journal', 'principles', 'state', 'extensions', 'handoff', 'logs', 'capsules']);
const external = ['docs', 'code'];
const textFile = /\.(?:md|markdown|txt|text|rst|org|log|jsonl?|ndjson|ya?ml|csv|tsv)$/i;
const artifact = /^(?:\.|~|node_modules$|coverage$|dist$|build$|board-validation-|_?(?:backups?|bak|tmp|temp|arch|recover|cache|备份|临时)(?:[._-]|$))|\.(?:bak|backup|tmp|temp|old|orig|swp|stdout|stderr)(?:\.|$)|~$|^summary\.json$/i;
const privatePath = /(?:^|[._ -])(?:env|secrets?|credentials?|passwords?|passwd|private[-_]?keys?|api[-_]?keys?|tokens?|cookies?|id_(?:rsa|ed25519|ecdsa)|keychain|keystore|auth|kubeconfig|npmrc|netrc|htpasswd|sessions|storages|密码|密钥|凭据)(?:$|[._ -])|\.(?:pem|key|p12|pfx|jks|kdbx|der|crt|cer|pub|gpg|asc|ppk)$/i;
const workReceiptPath = /^_work-items\/(?:pending|history)\/([a-f0-9]{32})\.md$/;
const memoryMetadata = /^(?:(?:INDEX|README|SECURITY)\.(?:md|markdown|txt)|registry\.json)$/i;
const markers = ['.git', '.dsh-ledger.json', '.ledger-memory.json'];
const stat = abs => fs.lstatSync(abs, { bigint: true });
const slash = s => s.replaceAll('\\', '/');
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function safeRef(input) {
  assertFile(typeof input === 'string' && !/[\x00-\x1f:]/.test(input), 'unsafe-path');
  const ref = slash(input).replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  for (const name of ref.split('/')) {
    assertFile(name && !/[. ]$/.test(name) && !artifact.test(name) && !privatePath.test(name), 'excluded-path');
    assertFile(!/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name), 'reserved-path');
  }
  return ref;
}

// Every ancestor is checked, including junctions to *other roles in the same
// project*. Remember only for this scan, and verify again before publication.
function makeInventory(info) {
  assertFile(path.isAbsolute(info.projectRoot) && path.isAbsolute(info.memoryBase) &&
    !info.memoryRootUnsafe && !info.manifestBroken, 'unsafe-root');
  const project = path.resolve(info.projectRoot), memory = path.resolve(info.memoryBase);
  const real = fs.realpathSync.native(project);
  const privateRoot = /(?:^|[\\/])(?:\.dsh|sessions|storages)(?:[\\/]|$)/i;
  assertFile(project !== path.parse(project).root && isUnder(project, memory) &&
    !privateRoot.test(memory) && !privateRoot.test(real), 'unsafe-root');
  const dirs = new Map();
  function checkDir(abs) {
    if (dirs.has(abs)) return;
    assertFile(isUnder(project, abs), 'unsafe-path');
    if (abs !== project) {
      checkDir(path.dirname(abs));
      const st = stat(abs);
      assertFile(st.isDirectory() && !st.isSymbolicLink(), 'unsafe-directory');
      for (const marker of markers) {
        // V3/V4 place a non-authoritative manifest mirror in memoryBase itself.
        if (abs === memory && marker !== '.git') continue;
        assertFile(!fs.lstatSync(path.join(abs, marker), { throwIfNoEntry: false }), 'nested-project');
      }
      dirs.set(abs, fileStamp(st));
    } else {
      assertFile(fs.lstatSync(abs).isDirectory(), 'unsafe-root');
      dirs.set(abs, null);
    }
  }
  checkDir(memory);
  return { project, memory, real, checkDir, dirs };
}

/** Synchronous, one inventory per call. Per-scope coverage is independent of
 * other scopes and is serializable; an incomplete scope never proves absence.
 * cache:false forces a fresh, verified original read without storing it. */
export function getContinuityIndex(info, opts = {}) {
  const explicit = Array.isArray(opts.scopes) && opts.scopes.length > 0;
  const requested = new Set(explicit ? opts.scopes : [...CONTINUITY_SCOPES, ...(opts.external ? external : [])]);
  const selected = [...CONTINUITY_SCOPES, ...external].filter(s => requested.has(s));
  const scopes = Object.fromEntries(selected.map(s => [s, { complete: true, files: 0, segments: 0, gaps: 0 }]));
  const coverage = { complete: true, scopes, files: 0, segments: 0, bytes: 0, cacheHits: 0, redacted: 0, gaps: [], gapCount: 0 };
  const docs = [], files = new Map();
  const version = createHash('sha256');
  const addVersion = value => version.update(JSON.stringify(value) + '\n');
  const finish = () => {
    addVersion([coverage.gapCount, coverage.gaps]);
    return { docs, coverage, version: version.digest('hex') };
  };
  function gap(which, reason) {
    const affected = which.filter(s => Object.hasOwn(scopes, s));
    if (!affected.length && which.length) return;
    for (const s of affected) { scopes[s].complete = false; scopes[s].gaps++; }
    coverage.complete = false;
    coverage.gapCount++;
    if (coverage.gaps.length < 80) coverage.gaps.push(`${affected.join('/') || 'index'}: ${redactContinuityText(reason).slice(0, 320)}`);
  }
  const issue = (which, err, ref) => gap(which, `${ref ? ref + ': ' : ''}${err?.code || 'read-failed'}`);
  if (selected.length !== requested.size) gap([], 'unknown-scope');
  let tree;
  try { tree = makeInventory(info); }
  catch (e) { issue(selected, e); return finish(); }
  const { memory, project, real, dirs, checkDir } = tree;
  const projectId = info.manifest?.projectId;
  addVersion([real, memory, projectId, selected]);
  const want = scope => selected.includes(scope);
  let bytes = 0, segments = 0;
  const listed = new Map();
  function progress(phase, scope) {
    try { opts.onProgress?.({ phase, scope, files: files.size, segments, bytes }); } catch { /* observer only */ }
  }
  // The result inherently owns O(total text). Only a memory safety guard can
  // prevent a read; unlike a top-N cap it reports a concrete gap and continues.
  const heap = getHeapStatistics();
  const budget = Math.min(1024 ** 3, Math.max(0, (heap.heap_size_limit - heap.used_heap_size) / 3));
  let consumed = 0;
  // A sync client may leave an extra hard link *outside* this project. One lazy,
  // lstat-only walk of the project root proves whether a second path inside the
  // project shares the inode; symlinks and junctions are never followed. The walk
  // fails closed: without a complete map nothing is relaxed.
  const normPath = p => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
  let projectLinks;
  function linksInProject() {
    if (projectLinks) return projectLinks;
    const found = new Map(), seenDirs = new Set(), queue = [project];
    const fail = e => { throw Object.assign(new Error('hardlink-scan-failed'), { code: 'hardlink-scan-failed', cause: e }); };
    // A path that no longer exists cannot be a second link; anything that could
    // hide an existing path (permissions, sharing) still fails the whole scan.
    const gone = e => e?.code === 'ENOENT';
    for (let i = 0; i < queue.length; i++) {
      let entries;
      try { entries = fs.readdirSync(queue[i], { withFileTypes: true }); } catch (e) { if (gone(e)) continue; fail(e); }
      for (const ent of entries) {
        const abs = path.join(queue[i], ent.name);
        let st;
        try { st = stat(abs); } catch (e) { if (gone(e)) continue; fail(e); }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          const id = `${st.dev}:${st.ino}`;
          if (!seenDirs.has(id)) { seenDirs.add(id); queue.push(abs); }
          continue;
        }
        if (!st.isFile() || st.nlink < 2n) continue;
        const id = `${st.dev}:${st.ino}`, list = found.get(id);
        if (list) list.push(normPath(abs)); else found.set(id, [normPath(abs)]);
      }
    }
    projectLinks = found;
    return found;
  }
  function locate(base, ref, supplied, internal = true) {
    if (info.ledgerAccessOnly) assertFile(!/(?:^|\/)plugin-data(?:\/|$)/i.test(ref), 'excluded-path');
    const abs = path.resolve(base, ref);
    assertFile(abs !== base && isUnder(base, abs), 'unsafe-path');
    if (supplied !== undefined) {
      assertFile(typeof supplied === 'string' && path.isAbsolute(supplied) && path.relative(abs, supplied) === '', 'path-mismatch');
      assertFile(memory === project || !isUnder(memory, abs), 'memory-alias');
    }
    checkDir(path.dirname(abs));
    const st = stat(abs);
    assertFile(st.isFile(), 'not-regular-file');
    const hardlinked = st.nlink > 1n;
    if (hardlinked) {
      // Cross-project requests cannot establish ownership of an external link.
      // Exclude this file before reading even a warm local cache, not the project.
      assertFile(!info.ledgerAccessOnly, 'hardlink-excluded');
      // Only a file inside the memory base may carry extra links, and only when
      // this project holds no second path to the same inode.
      assertFile(internal && isUnder(memory, abs), 'hardlink-excluded');
      const paths = linksInProject().get(`${st.dev}:${st.ino}`) ?? [];
      assertFile(paths.includes(normPath(abs)) && !paths.some(p => p !== normPath(abs)), 'hardlink-excluded');
    }
    return { abs, st, realFile: path.resolve(real, path.relative(project, abs)), hardlinked };
  }
  function file(scope, input, optional = false, supplied) {
    if (!want(scope) || input == null) return;
    let ref;
    try {
      ref = safeRef(input);
      const outside = external.includes(scope);
      if (outside) {
        assertFile(supplied != null, 'missing-path');
        assertFile(!ref.split('/').some(isSensitiveSourceName), 'sensitive-name');
      }
      const { abs, st, realFile, hardlinked } = locate(outside ? project : memory, ref, supplied, !outside);
      if (files.has(abs)) {
        assertFile(files.get(abs).scope === scope, 'role-collision');
        return;
      }
      const stamp = fileStamp(st), size = Number(st.size);
      assertFile(size <= budget - consumed, 'memory-limit');
      const key = JSON.stringify([real, projectId, abs, scope, ref]);
      const { value, hit } = cachedFile(key, stamp, () => {
        const { raw, version } = readVerified(abs, realFile, st, hardlinked);
        const work = workReceiptPath.exec(ref);
        if (!outside && work) assertFile(verifyRecordText(raw, work[1], info), 'invalid-receipt');
        else if (!outside && projectId && /(?:dsh|ledger)-fp-(?:front|link)|<!--(?:dsh|ledger)-id:|<!--\s*(?:dsh-ledger|ledger-memory)-fp:/.test(raw.slice(0, 4096))) {
          const fp = readFingerprint3(raw);
          assertFile(fp.ok ? fp.id.project === projectId : !fp.all && !fp.corrupt, 'foreign-or-invalid-identity');
        }
        const meta = { scope, ref, version, stamp, size, mtimeMs: Number(st.mtimeNs) / 1e6, historical: scope === 'archive' };
        if (hardlinked) meta.hardlinked = true;
        return { ...segmentFile(raw, meta), version };
      }, opts.cache !== false && !opts.directScopes?.has(scope));
      consumed += value.cost + 1024;
      bytes += size;
      segments += value.parts.length;
      files.set(abs, { scope, ref, stamp, size, value, hit });
      if (files.size % 128 === 0) progress('index', scope);
    } catch (e) { if (!optional || e.code !== 'ENOENT') issue([scope], e, ref); }
  }

  function walk(which, input, optional = false, kind = '') {
    if (!which.some(want) || input == null) return;
    let root;
    try { root = safeRef(input); } catch (e) { issue(which, e); return; }
    const queue = [root];
    for (let i = 0; i < queue.length; i++) {
      const dir = queue[i];
      try {
        const abs = path.resolve(memory, dir);
        checkDir(abs);
        listed.set(abs, which);
        const entries = fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => compare(a.name, b.name));
        for (const ent of entries) {
          const name = ent.name, ref = `${dir}/${name}`;
          if (info.ledgerAccessOnly && /^plugin-data$/i.test(name)) { gap(which,'excluded-path'); continue; }
          if (artifact.test(name) || privatePath.test(name) || memoryMetadata.test(name)) continue;
          if (ent.isSymbolicLink()) { gap(which, 'link-excluded'); continue; }
          if (ent.isDirectory()) {
            if (kind !== 'work' && !(kind === 'logs' && !want('capsules') && /^capsules$/i.test(name))) queue.push(ref);
            continue;
          }
          if (!ent.isFile() || !textFile.test(name) || (kind === 'work' && !workReceiptPath.test(ref))) continue;
          const scope = kind === 'logs' ? (/(?:^|\/)capsules\//i.test(ref.slice(root.length + 1)) ? 'capsules' : 'logs') : which[0];
          if (opts.automatic && scope==='logs' && info.logLevels?.[/^(L[0-4])-/.exec(name)?.[1]]!==true) continue;
          if (opts.automatic && scope==='capsules' && !info.logLevels?.L4) continue;
          file(scope, ref);
        }
      } catch (e) { if (!optional || i !== 0 || e.code !== 'ENOENT') issue(which, e, dir); }
    }
  }

  // Only the registry owns extension identity, never an orphaned directory.
  let registry;
  function extensions() {
    if (!want('extensions')) return;
    const ref = 'extensions/registry.json';
    try {
      const { abs, st, realFile, hardlinked } = locate(memory, ref);
      assertFile(st.size <= budget, 'memory-limit');
      const { raw, version } = readVerified(abs, realFile, st, hardlinked);
      const rows = JSON.parse(raw.replace(/^\uFEFF/, '')).extensions;
      assertFile(Array.isArray(rows), 'invalid-registry');
      registry = { abs, stamp: fileStamp(st) };
      addVersion([ref, version]);
      for (const row of rows) {
        if (typeof row?.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(row.id)) { gap(['extensions'], 'invalid-id'); continue; }
        if (opts.automatic && row.inject!==true) continue;
        const base = `extensions/${row.id}`;
        const single = { active: 'LEDGER.md', journal: 'JOURNAL.md', plain: 'content.md' };
        if (Object.hasOwn(single, row.mode)) file('extensions', `${base}/${single[row.mode]}`);
        else if (['decisions', 'goals', 'lessons'].includes(row.mode)) walk(['extensions'], `${base}/cards`);
        else gap(['extensions'], `unsupported-mode: ${row.id}`);
      }
    } catch (e) { if (e.code !== 'ENOENT') issue(['extensions'], e, ref); }
  }

  // inspect() may have explicitly rejected a manifest path. Never resurrect it
  // by using a raw manifest value or a guessed directory after that decision.
  const location = (prop, field, fallback) => prop in info ? info[prop] : info.manifest?.[field] ?? fallback;
  for (const { field } of info.unsafePaths ?? []) {
    const scope = field === 'active' ? 'ledger' : String(field).replace(/Dir$/, '');
    gap(scope === 'log' ? ['logs', 'capsules'] : [scope], 'unsafe-manifest-path');
  }
  progress('start');
  for (const scope of ['decisions', 'lessons', 'goals', 'ledger', 'journal', 'principles', 'state']) {
    const field = scope === 'ledger' ? 'active' : scope;
    const singleton = location(`${field}Rel`, field);
    const cards = ['decisions', 'lessons', 'goals'].includes(scope);
    const dir = cards && location(`${field}Dir`, `${field}Dir`);
    // Migrating to cards leaves a historical singleton snapshot, NOT a second
    // active authority. Never resurrect rejected paths by guessing a fallback.
    const rejected = info.unsafePaths?.some(p => p.field === field);
    if (!rejected) file(dir ? 'archive' : scope, singleton ?? `${scope.toUpperCase()}.md`, !singleton || scope === 'principles');
    if (cards) walk([scope], dir ?? (info.manifest ? undefined : scope), !dir);
  }
  walk(['ledger'], '_work-items/pending', true, 'work');
  walk(['archive'], '_work-items/history', true, 'work');
  const archive = location('archiveRel', 'archiveDir');
  walk(['archive'], archive ?? (info.manifest ? undefined : '_ledger-archive'), !archive);
  walk(['stash'], '_stash', true);
  walk(['handoff'], location('handoffRel', 'handoffDir', '_handoff'), !info.manifest?.handoffDir);
  extensions();
  const log = location('logRel', 'logDir');
  if (log) walk(['logs', 'capsules'], log, false, 'logs');
  progress('internal');
  if (external.some(want)) {
    const src = opts.external;
    if (!Array.isArray(src?.files)) gap(external, 'missing-adapter');
    else {
      addVersion(['branch', src.branch]);
      for (const g of src.gaps ?? []) gap(external, String(g));
      for (const entry of [...src.files].sort((a, b) => compare(a?.ref, b?.ref))) {
        if (!external.includes(entry?.scope) || typeof entry.ref !== 'string') gap(external, 'invalid-entry');
        else file(entry.scope, entry.ref, false, entry.abs);
      }
    }
    progress('external');
  }

  // Reconcile opened and cached files with the end of the scan. Changed files
  // are dropped (not published as stale hits); unaffected material is usable.
  const same = (abs, stamp) => { try { return fileStamp(stat(abs)) === stamp; } catch { return false; } };
  const replacedDirs = [];
  for (const [abs, stamp] of dirs) {
    if (stamp && !same(abs, stamp)) {
      // New entries invalidate a directory listing but not independent, verified
      // originals. A replaced directory (including a new junction) is different.
      if (listed.has(abs)) gap(listed.get(abs), 'directory-changed');
      try {
        const st = stat(abs);
        if (st.isDirectory() && stamp.startsWith(`${st.dev}:${st.ino}:`)) continue;
      } catch { /* inaccessible or gone */ }
      replacedDirs.push(abs);
      gap(listed.get(abs) ?? selected, 'directory-replaced');
    }
  }
  const invalidRegistry = registry && !same(registry.abs, registry.stamp);
  if (invalidRegistry) gap(['extensions'], 'registry-changed');
  for (const [abs, f] of files) {
    const { scope, ref, stamp, size, value, hit } = f;
    if (scope === 'extensions' && invalidRegistry) continue;
    if (replacedDirs.some(dir => isUnder(dir, abs)) || !same(abs, stamp)) { gap([scope], `${ref}: changed`); continue; }
    addVersion([scope, ref, value.version]);
    coverage.files++;
    coverage.bytes += size;
    if (hit) coverage.cacheHits++;
    if (value.redacted) coverage.redacted++;
    scopes[scope].files++;
    scopes[scope].segments += value.parts.length;
    for (const part of value.parts) docs.push(part);
  }
  coverage.segments = docs.length;
  progress('done');
  return finish();
}
