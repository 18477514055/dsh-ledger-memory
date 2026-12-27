import fs from "node:fs";
import path from "node:path";
import { boardInventory, boardRead, boardWrite, boardPreview, boardSearch, boardArchiveInventory, boardArchiveRead, BOARD_KINDS } from "./board-model.js";
import { readTextSafe, ensureDir, writeFileAtomic } from "./base.js";
import { dshHome } from "./part1-store.js";
import { LOCK_STORE_DIRNAME, LOCK_STORE_PKG } from "./defs.js";
import { sendJson, readBody, handleFor, authorizeRequest } from "./settings-http.js";
import { notifyDaemonProjectSeen } from "./daemon-bridge.js";
import { memoryBaseOf } from "./base.js";
import { inspect } from "./part2.js";
import { runTemporary } from './temporary-items.js';
import { addOpinion, deleteOpinion, queryMapAudit, readOpinions, resolveOpinion, resolveOriginConflict } from "./memory-map-store.js";
import { assessCurationPlan, buildMapOverview, buildMemoryMapGraph, collectEvidenceOccurrences, diffMapBetweenDates, expandEventContext, queryMemoryMap, registerFreeNote, registerRelationOrThread, renderOfflineMemoryMap } from "./memory-map-engine.js";

const BOARD_PREFIX = "/dsh-ledger-memory-board";

const WRITABLE = new Set(["active", "decisions", "journal", "goals", "lessons"]);

const sessionRoots = new Map();

const rootSeenAt = new Map();

let rootSeq = 0;
const rootSeqOf = new Map();

const ROOTS_STORE_FILE = "board-roots.json";
const ROOTS_STORE_VERSION = 1;
const ROOTS_WRITE_THROTTLE_MS = 3000;
const ROOTS_MAX_PROJECTS = 60;
const ROOTS_MAX_SESSIONS = 200;

export function boardRootsStorePath() {
  return path.join(dshHome(), LOCK_STORE_DIRNAME, LOCK_STORE_PKG, ROOTS_STORE_FILE);
}

let rootsDirty = false;
let rootsTimer = null;
let rootsLastWriteAt = 0;
let rootsSaveError = null;

function rootAlive(root) {
  if (typeof root !== "string" || !path.isAbsolute(root)) return false;
  try { return fs.statSync(root).isDirectory(); } catch { return false; }
}
export function boardRootsPersistenceStatus() { return { dirty: rootsDirty, error: rootsSaveError }; }
function retryRootsSave(reason) {
  rootsDirty = true;
  rootsSaveError = reason;
  if (rootsTimer === null) {
    rootsTimer = setTimeout(() => { rootsTimer = null; flushBoardRootsStore(); }, ROOTS_WRITE_THROTTLE_MS);
    rootsTimer.unref?.();
  }
}

function rootsSnapshot() {
  const roots = [];
  for (const [root, seq] of rootSeqOf) {
    if (typeof root !== "string" || root === "") continue;
    roots.push({ root, seq, at: rootSeenAt.get(root) ?? 0 });
  }
  roots.sort((a, b) => b.seq - a.seq);
  const kept = roots.slice(0, ROOTS_MAX_PROJECTS);
  const alive = new Set(kept.map((r) => r.root));

  const sessions = [];
  for (const [sid, root] of sessionRoots) {
    if (typeof sid !== "string" || sid === "") continue;
    if (!alive.has(root)) continue;
    sessions.push([sid, root]);
  }
  return {
    version: ROOTS_STORE_VERSION,
    savedAt: Date.now(),
    seq: rootSeq,
    sessions: sessions.slice(-ROOTS_MAX_SESSIONS),
    roots: kept,
  };
}

export function flushBoardRootsStore({ retry = true } = {}) {
  if (rootsTimer !== null) {
    clearTimeout(rootsTimer);
    rootsTimer = null;
  }
  if (!rootsDirty) return { ok: true, skipped: true };
  rootsLastWriteAt = Date.now();
  const file = boardRootsStorePath();
  try {
    ensureDir(path.dirname(file));
    const w = writeFileAtomic(file, JSON.stringify(rootsSnapshot(), null, 2) + "\n");
    if (w?.ok !== true) {
      const reason = String(w?.reason ?? "原子写失败");
      if (retry) retryRootsSave(reason);
      else { rootsDirty = true; rootsSaveError = reason; }
      return { ok: false, path: file, reason };
    }
    rootsDirty = false;
    rootsSaveError = null;
    return { ok: true, path: file };
  } catch (e) {
    const reason = String((e && e.message) || e);
    if (retry) retryRootsSave(reason);
    else { rootsDirty = true; rootsSaveError = reason; }
    return { ok: false, path: file, reason };
  }
}

function scheduleRootsSave() {
  rootsDirty = true;
  const wait = ROOTS_WRITE_THROTTLE_MS - (Date.now() - rootsLastWriteAt);
  if (wait <= 0) {
    flushBoardRootsStore();
    return;
  }
  if (rootsTimer !== null) return;
  rootsTimer = setTimeout(() => {
    rootsTimer = null;
    flushBoardRootsStore();
  }, wait);

  if (typeof rootsTimer?.unref === "function") rootsTimer.unref();
}

export function loadBoardRootsStore() {
  const raw = readTextSafe(boardRootsStorePath());
  if (typeof raw !== "string" || raw.trim() === "") return { ok: false, loaded: 0, reason: "没有存档" };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, loaded: 0, reason: "存档不是合法 JSON（已忽略，不影响本次运行）" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || parsed.version !== ROOTS_STORE_VERSION) return { ok: false, loaded: 0, reason: "存档版本或形状不受支持" };
  let loaded = 0;
  const keptRoots = new Set();
  const list = (Array.isArray(parsed.roots) ? parsed.roots : []).slice(0, ROOTS_MAX_PROJECTS);
  for (const rec of list) {
    if (rec === null || typeof rec !== "object") continue;
    const root = rec.root;
    if (typeof root !== "string" || root === "") continue;
    if (keptRoots.has(root)) continue;
    if (!rootAlive(root)) continue;
    const seq = Number.isSafeInteger(rec.seq) && rec.seq >= 0 && rec.seq < Number.MAX_SAFE_INTEGER - ROOTS_MAX_SESSIONS ? rec.seq : 0;
    const at = Number.isFinite(rec.at) ? rec.at : 0;
    keptRoots.add(root);
    rootSeenAt.set(root, at);
    rootSeqOf.set(root, seq);

    if (seq > rootSeq) rootSeq = seq;
    loaded += 1;
  }
  if (Number.isSafeInteger(parsed.seq) && parsed.seq > rootSeq && parsed.seq < Number.MAX_SAFE_INTEGER - ROOTS_MAX_SESSIONS) rootSeq = parsed.seq;
  const sess = parsed.sessions;
  if (Array.isArray(sess)) {
    for (const pair of sess.slice(-ROOTS_MAX_SESSIONS)) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const [sid, root] = pair;
      if (typeof sid !== "string" || sid === "") continue;
      if (typeof root !== "string" || root === "" || !keptRoots.has(root)) continue;
      sessionRoots.set(sid, root);
    }
  }
  return { ok: true, loaded, sessions: sessionRoots.size, seq: rootSeq, path: boardRootsStorePath() };
}

loadBoardRootsStore();

export function rememberSessionRoot(sid, root) {
  if (typeof sid !== "string" || sid === "") return;
  if (!rootAlive(root)) return;

  sessionRoots.delete(sid);
  sessionRoots.set(sid, root);
  rootSeenAt.set(root, Date.now());
  if (rootSeq >= Number.MAX_SAFE_INTEGER - 1) {
    const sorted = [...rootSeqOf.entries()].sort((a, b) => a[1] - b[1]);
    rootSeq = 0;
    for (const [r] of sorted) rootSeqOf.set(r, ++rootSeq);
  }
  rootSeqOf.set(root, ++rootSeq);
  while (sessionRoots.size > ROOTS_MAX_SESSIONS) sessionRoots.delete(sessionRoots.keys().next().value);
  if (rootSeqOf.size > ROOTS_MAX_PROJECTS) {
    const stale = [...rootSeqOf.entries()].sort((a, b) => a[1] - b[1]).slice(0, rootSeqOf.size - ROOTS_MAX_PROJECTS);
    for (const [r] of stale) { rootSeqOf.delete(r); rootSeenAt.delete(r); for (const [s, v] of sessionRoots) if (v === r) sessionRoots.delete(s); }
  }

  scheduleRootsSave();

  notifyDaemonProjectSeen(sid, root);
}

export function sessionRootOf(sid) {
  return typeof sid === "string" ? sessionRoots.get(sid) : undefined;
}

export function mostRecentRoot() {
  let best;
  for (const [root, seq] of rootSeqOf) {
    if (rootAlive(root) && (best === undefined || seq > best.seq)) best = { root, seq };
  }
  if (best !== undefined) return { root: best.root, at: rootSeenAt.get(best.root) ?? 0 };

  for (const root of sessionRoots.values()) if (rootAlive(root)) return { root, at: 0 };
  return undefined;
}

export function knownRoots() {
  const seen = new Set();
  const out = [];
  const push = (root) => {
    if (!rootAlive(root) || seen.has(root)) return;
    seen.add(root);

    out.push({ root, name: path.basename(root) || root, at: rootSeenAt.get(root) ?? 0, seq: rootSeqOf.get(root) ?? 0 });
  };

  for (const root of rootSeqOf.keys()) push(root);

  for (const root of sessionRoots.values()) push(root);

  out.sort((a, b) => b.seq - a.seq || a.name.localeCompare(b.name));
  return out;
}

export function installBoardRoutes(scope, state) {
  const registered = [];
  const failures = [];
  const disposers = [];
  const reg = (p, handler) => {
    try {
      const dispose = scope.webServer.register({
        kind: "exact",
        path: BOARD_PREFIX + p,
        handler: handleFor(gate(scope, handler)),
      });
      registered.push(BOARD_PREFIX + p);
      if (typeof dispose === "function") disposers.push(dispose);
      return typeof dispose === "function" ? dispose : () => {};
    } catch (e) {
      failures.push(`注册看板路由 ${p} 失败：${String((e && e.message) || e)}`);
      return () => {};
    }
  };

  const gate = (sc, handler) => (req, res) => {
    const verdict = authorizeRequest(sc, req);
    if (verdict.allowed !== true) {
      sendJson(res, verdict.status ?? 403, { ok: false, error: verdict.error ?? "未授权" });
      return undefined;
    }
    return handler(req, res);
  };

  const rootOf = (q, res, opts) => {
    const sid = q?.sid;
    const want = q?.root;
    if (typeof sid === "string" && sid !== "") {
      const root = sessionRootOf(sid);
      if (!root || !rootAlive(root)) {
        sendJson(res, 404, { ok: false, error: "会话项目尚未登记或已不存在，请明确选择项目。" });
        return undefined;
      }
      if (want && want !== root) {
        sendJson(res, 409, { ok: false, error: "会话与指定项目不一致，拒绝猜测。" });
        return undefined;
      }
      return root;
    }
    if (typeof want === "string" && want !== "") {
      const hit = knownRoots().find((p) => p.root === want);
      if (hit) return hit.root;
      sendJson(res, 403, { ok: false, error: "该项目未登记或已不存在。" });
      return undefined;
    }

    return null;
  };
  const getQuery = (req) => Object.fromEntries(new URL(req?.url ?? "/", "http://localhost").searchParams);
  const sendFailure = (res, e) => sendJson(res, e.status ?? 500, { ok: false, error: e.message, reason: e.message });
  const parseBody = async (req) => {
    let args;
    try { args = JSON.parse(await readBody(req)); } catch { const e = new Error("请求体不是合法 JSON。"); e.status = 400; throw e; }
    if (!args || typeof args !== "object" || Array.isArray(args)) { const e = new Error("请求体必须是对象。"); e.status = 400; throw e; }
    return args;
  };
  const requiredRoot = (args, res) => {
    const root = rootOf(args, res);
    if (root === null) sendJson(res, 400, { ok: false, error: "请明确指定项目（root 或 sid）。" });
    return root;
  };
  reg("/board.json", async (req, res) => {
    try {
      if (req.method === "POST") {
        const args = await parseBody(req); const root = requiredRoot(args, res);
        if (!root) return;

        if (args.kind === "archive") { sendJson(res, 403, { ok: false, error: "归档只读：看板不提供归档写入。" }); return; }
        sendJson(res, 200, boardWrite(root, args, state)); return;
      }
      if (req.method !== "GET") { sendJson(res, 405, { ok: false, error: "仅支持 GET/POST。" }); return; }
      const q = getQuery(req); const root = rootOf(q, res);
      if (root === undefined) return;
      if (root === null) {
        sendJson(res, 200, { ok: true, needPick: true, followed: false, suggestedRoot: mostRecentRoot()?.root ?? null,
          projects: knownRoots(), persistence: boardRootsPersistenceStatus(), writable: [...WRITABLE], rows: [], selected: { ok: true, kind: "active", entry: null, text: "", writable: false, etag: null, editor: { type: "markdown", fields: {} } } }); return;
      }
      const kind = q.kind ?? "active";

      if (kind === "archive") {
        sendJson(res, 200, { ok: true, followed: false, projects: knownRoots(), persistence: boardRootsPersistenceStatus(), writable: [...WRITABLE], ...boardArchiveInventory(root), selected: boardArchiveRead(root, q.entry ?? "") });
        return;
      }
      if (!BOARD_KINDS.includes(kind)) { sendJson(res, 400, { ok: false, error: "未知记忆类别。" }); return; }
      sendJson(res, 200, { ok: true, followed: false, projects: knownRoots(), persistence: boardRootsPersistenceStatus(), writable: [...WRITABLE], ...boardInventory(root), selected: boardRead(root, kind, q.entry ?? "") });
    } catch (e) { sendFailure(res, e); }
  });
  reg("/board-file.json", (req, res) => {
    if (req.method !== "GET") { sendJson(res, 405, { ok: false, error: "仅支持 GET。" }); return; }
    const q = getQuery(req); const root = requiredRoot(q, res); if (!root) return;

    if ((q.kind ?? "active") === "archive") { sendJson(res, 200, boardArchiveRead(root, q.entry ?? "")); return; }
    const r = boardRead(root, q.kind ?? "active", q.entry ?? "");
    sendJson(res, r.ok ? 200 : r.status ?? 500, r);
  });
  reg("/search.json", (req, res) => {
    if (req.method !== "GET") { sendJson(res, 405, { ok: false, error: "仅支持 GET。" }); return; }
    const q = getQuery(req); const root = requiredRoot(q, res); if (!root) return;
    try { sendJson(res, 200, boardSearch(root, q.q, q.offset ?? 0, q.limit ?? 30)); } catch (e) { sendFailure(res, e); }
  });
  reg("/preview.json", async (req, res) => {
    if (req.method !== "POST") { sendJson(res, 405, { ok: false, error: "仅支持 POST。" }); return; }
    try {
      const args = await parseBody(req); const root = requiredRoot(args, res); if (!root) return;
      sendJson(res, 200, boardPreview(root, args));
    } catch (e) { sendFailure(res, e); }
  });

  reg("/map.json", async (req, res) => {
    try {
      if (req.method === "GET") {
        const q = getQuery(req);
        const root = requiredRoot(q, res);
        if (!root) return;
        const info = inspect(root);
        const memBase = memoryBaseOf(info, root);
        const view = String(q.view || "overview");

        const listOf = (value) => String(value || "").split(",").map((item) => item.trim()).filter(Boolean);

        const graphOf = () => buildMemoryMapGraph(info, { includeExternal: q.includeExternal === "1" });
        const passthrough = (res2, graph) => sendJson(res2, 200, {ok:false,reason:graph.reason || '地图读取失败'});
        const stampView = (graph, result) => ({...result, version:graph.version, readAt:graph.readAt, client:'dsh'});
        if (view === "query") {
          const graph = graphOf();
          if (graph?.ok === false) return passthrough(res, graph);
          const out = queryMemoryMap(info, {
            graph,
            query: q.query || q.q || "",
            asOf: q.asOf || "",
            purpose: q.purpose === "history" ? "history" : "current",
            scopes: listOf(q.scopes),
            status: q.status || "",
            excludeRefs: listOf(q.excludeRefs),
            threadId: q.threadId || "",
            limit: Number(q.limit) || 15,
          });

          if (q.threadId) {
            const hit = (graph.threads || []).find((t) => t.id === q.threadId) || null;
            if (hit) {
              out.thread = hit;
              const list = Array.isArray(out.threads) ? out.threads.slice() : [];
              if (!list.some((t) => t.id === hit.id)) list.unshift(hit);
              out.threads = list;
            }
          }
          sendJson(res, 200, stampView(graph, out));
          return;
        }
        if (view === "expand") {
          sendJson(res, 200, expandEventContext(info, {
            address: q.address || "",
            scope: q.scope || "",
            ref: q.ref || "",
            version: q.version || "",
            line: q.line ? Number(q.line) : undefined,
            startLine: q.startLine ? Number(q.startLine) : undefined,
            endLine: q.endLine ? Number(q.endLine) : undefined,
            beforeLines: q.beforeLines === "" ? undefined : (q.beforeLines ? Number(q.beforeLines) : undefined),
            afterLines: q.afterLines === "" ? undefined : (q.afterLines ? Number(q.afterLines) : undefined),
          }));
          return;
        }
        if (view === "thread") {
          const graph = graphOf();
          if (graph?.ok === false) return passthrough(res, graph);
          const hit = (graph.threads || []).find((t) => t.id === String(q.threadId || ""));
          if (!hit) { sendJson(res, 404, { ok: false, error: "未找到问题主线：" + String(q.threadId || "") }); return; }
          const keys = new Set((hit.items || []).map((item) => String(item.cardKey || "").toUpperCase()).filter(Boolean));

          const neighbours = (graph.relations || []).filter(r =>
            keys.has(String(r.fromCard || '').toUpperCase()) || keys.has(String(r.toCard || '').toUpperCase()));
          const relations = hit.relations ?? neighbours.filter(r =>
            keys.has(String(r.fromCard || '').toUpperCase()) && keys.has(String(r.toCard || '').toUpperCase()));
          const included = new Set(relations.map(r => r.id || r));
          sendJson(res, 200, stampView(graph, {ok:true, thread:hit, relations,
            relatedRelations:neighbours.filter(r => !included.has(r.id || r))}));
          return;
        }
        if (view === "occurrences") {
          const graph = graphOf();
          if (graph?.ok === false) return passthrough(res, graph);
          sendJson(res, 200, stampView(graph, collectEvidenceOccurrences(graph, q.query || q.q || "", {
            expand: q.expandAll === "true" || q.expandAll === "1",
          })));
          return;
        }
        if (view === "diff") {
          const graph = graphOf();
          if (graph?.ok === false) return passthrough(res, graph);
          sendJson(res, 200, stampView(graph, diffMapBetweenDates(graph, q.fromDate || "", q.toDate || "", { threadId: q.threadId || "" })));
          return;
        }
        if (view === "audit") {
          sendJson(res, 200, {...queryMapAudit(memBase, { limit: Number(q.limit) || 40, ref: q.ref || "" }),
            readAt:new Date().toISOString(), client:'dsh'});
          return;
        }
        if (view === "curation_plan") {
          sendJson(res, 200, assessCurationPlan(info, {}));
          return;
        }
        const graph = graphOf();
        if (graph?.ok === false) return passthrough(res, graph);
        const full = q.details === "1" || q.details === "true";
        const overview = buildMapOverview(info, { graph, includeThreadDetails: full });
        const temporary = runTemporary(info, {action:'list'});
        if (!temporary.ok && info.manifest) return passthrough(res, temporary);
        sendJson(res, 200, {
          ...stampView(graph, overview),
          temporaryItems: (temporary.items || []).map(({id,title,kind,status,scope,returnTo,workId,updatedAt,revision,needsCheck,impact,restoreBasis}) =>
            ({id,title,kind,status,scope,returnTo,workId,updatedAt,revision,needsCheck,impact,restoreBasis})),

          threadDetails: graph.threads,
          threadTotal: (graph.threads || []).length,
          relations: full ? graph.relations : (graph.relations || []).slice(0, 120),
          relationTotal: (graph.relations || []).length,
          oralCorrections: (graph.oralCorrections || []).slice(0, 30),
        });
        return;
      }
      if (req.method === "POST") {
        const args = await parseBody(req);
        const root = requiredRoot(args, res);
        if (!root) return;
        const info = inspect(root);
        const memBase = memoryBaseOf(info, root);
        const action = String(args.action || "");

        if (action === "annotate" || action === "comment") {
          sendJson(res, 403, { ok: false, error: "地图严禁直接批注（M56）。请使用项目意见暂存入口（/opinions.json）。" });
          return;
        }
        if (action === "render_offline") {
          sendJson(res, 200, renderOfflineMemoryMap(info, {}));
          return;
        }
        if (action === "relate") {
          sendJson(res, 200, registerRelationOrThread(info, { relation: args.relation, thread: args.thread }));
          return;
        }
        if (action === "register_note") {
          sendJson(res, 200, registerFreeNote(info, args));
          return;
        }
        if (action === "resolve_origin") {
          sendJson(res, 200, resolveOriginConflict(root, memBase, info, args.originMode));
          return;
        }
        sendJson(res, 400, { ok: false, error: `不支持的地图操作：${action}` });
        return;
      }
      sendJson(res, 405, { ok: false, error: "仅支持 GET/POST。" });
    } catch (e) { sendFailure(res, e); }
  });

  reg("/opinions.json", async (req, res) => {
    try {
      if (req.method === "GET") {
        const q = getQuery(req);
        const root = requiredRoot(q, res);
        if (!root) return;
        const info = inspect(root);
        const memBase = memoryBaseOf(info, root);
        const cur = readOpinions(memBase);
        const st = String(q.status || "all");
        const list = st === "all" ? cur.opinions : cur.opinions.filter((o) => o.status === st);
        sendJson(res, 200, {
          ok: cur.ok,
          total: cur.opinions.length,
          openCount: cur.opinions.filter((o) => o.status === "open").length,
          opinions: list,
          policyNote: "M63/M67：暂存意见仅作留存，用户不问，模型不主动发问或擅改记忆。",
        });
        return;
      }
      if (req.method === "POST") {
        const args = await parseBody(req);
        const root = requiredRoot(args, res);
        if (!root) return;
        const info = inspect(root);
        const memBase = memoryBaseOf(info, root);
        const op = String(args.op || "add");
        if (op === "add") {
          const out = addOpinion(memBase, info, { ...args, sourceSurface: args.sourceSurface || "dsh-board" });
          sendJson(res, out.ok ? 200 : 400, out);
          return;
        }
        if (op === "resolve" || op === "dismiss") {
          const out = resolveOpinion(memBase, info, args.id, { ...args, status: op === "dismiss" ? "dismissed" : "resolved" });
          sendJson(res, out.ok ? 200 : 400, out);
          return;
        }
        if (op === "delete") {
          const out = deleteOpinion(memBase, info, args.id);
          sendJson(res, out.ok ? 200 : 400, out);
          return;
        }
        sendJson(res, 400, { ok: false, error: `不支持的意见操作：${op}` });
        return;
      }
      sendJson(res, 405, { ok: false, error: "仅支持 GET/POST。" });
    } catch (e) { sendFailure(res, e); }
  });

  return { ok: failures.length === 0, registered, failures, dispose: () => disposers.forEach((d) => { try { d(); } catch {   } }) };
}

export { BOARD_PREFIX };
