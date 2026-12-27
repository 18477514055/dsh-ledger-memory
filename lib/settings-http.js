import fs from "node:fs";
import path from "node:path";

import {
  SETTINGS_PREFIX,
  SETTING_GROUPS,
  SETTING_SPECS,
  bumpSettingsBroadcast,
  name,
  setActiveSettings,
} from "./defs.js";

import { currentSettings, normalizeSettings, panelUnitsOf, settingDefaults, settingsOf } from "./part1.js";
import { settingsBroadcastSeqOf } from "./part3.js";
import {
  EXT_MODES,
  EXT_MODE_KEYS,
  createExtension,
  deleteExtension,
  listExtensions,
  updateExtension,
} from "./part8.js";
import { inspect, parseLevels, projectRootOf } from "./part2.js";

export function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  try {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",

      "x-content-type-options": "nosniff",
    });
    res.end(body);
  } catch {

  }
}

export function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error(`请求体过大（上限 ${limit} 字节）`));
        try {
          req.destroy();
        } catch {

        }
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function handleFor(handler) {
  return (req, res) => {
    try {
      const r = handler(req, res);
      if (r && typeof r.catch === "function") {
        return r.catch((e) => sendJson(res, 500, { ok: false, error: String((e && e.message) || e) }));
      }
      return r;
    } catch (e) {
      sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
      return undefined;
    }
  };
}

export function deriveSettingsView(ctx) {
  const editor = typeof ctx?.get === "function" ? ctx.get("configEditor") : undefined;
  const out = {

    settings: panelUnitsOf(currentSettings()),

    specs: SETTING_SPECS.map((s) => ({
      ...s,
      ...(typeof s.options === "function" ? { options: s.options() } : {}),
    })),

    groups: SETTING_GROUPS.map((g) => ({ ...g })),

    defaults: panelUnitsOf(settingDefaults()),

    broadcastSeq: settingsBroadcastSeqOf(),
    writable: false,
  };
  if (editor === undefined) {
    out.why = "本机没有 configEditor 服务，面板只能查看、不能保存。";
    return out;
  }
  try {
    const hit = findSettingsEntry(editor);
    if (hit === undefined) {
      out.why = "没有在组合里找到本插件的配置行，面板只能查看、不能保存。";
      return out;
    }
    out.writable = true;

    out.settings = panelUnitsOf(settingsOf(hit.entry?.options?.config ?? hit.current ?? {}));
    out.source = "loader-entry";
  } catch (e) {
    out.why = `读取配置行失败：${String((e && e.message) || e)}`;
  }
  return out;
}

export function findSettingsEntry(editor) {
  const list = typeof editor?.entries === "function" ? editor.entries() : [];
  if (!Array.isArray(list)) return undefined;
  for (const entry of list) {
    if (entry?.options?.name === name) return { entry, current: entry.options.config };
  }
  return undefined;
}

function settingsGate(scope, handler) {
  return (req, res) => {
    const verdict = authorizeRequest(scope, req);
    if (verdict.allowed !== true) {
      sendJson(res, verdict.status, { ok: false, error: verdict.error });
      return undefined;
    }

    try {
      req.__ledgerAuthorized = { at: Date.now(), status: 0 };
    } catch {

    }
    return handler(req, res);
  };
}

export function authorizeRequest(scope, req) {
  let connection;
  try {
    connection = typeof scope?.get === "function" ? scope.get("connection") : undefined;
  } catch {
    connection = undefined;
  }
  const hasLegacy = connection !== undefined && typeof connection.requestRejection === "function";
  const hasAdmit = connection !== undefined && typeof connection.admit === "function";
  if (!hasLegacy && !hasAdmit) {
    return {
      allowed: false,
      status: 503,
      error:
        "本机没有可用的 `connection` 服务（宿主请求授权上下文缺失），" +
        "已按安全默认拒绝这次设置读写。设置面板需要 DSH 宿主自带该服务时才可用；" +
        "插件本体（台账 / 压缩 / 日志）不受影响。",
    };
  }
  let rejection;
  try {
    if (hasLegacy) {

      rejection = connection.requestRejection(req);
    } else {

      let proto = "http:";
      try {
        const ws = typeof scope?.get === "function" ? scope.get("webServer") : undefined;
        if (ws && typeof ws.protocol === "string") proto = ws.protocol;
      } catch {

      }
      const rawUrl = typeof req?.url === "string" ? req.url : "/";
      const hostHdr = (req?.headers && typeof req.headers.host === "string" && req.headers.host) || "127.0.0.1";
      const fullUrl = /^https?:\/\//i.test(rawUrl)
        ? rawUrl
        : `${proto}//${hostHdr}${rawUrl.startsWith("/") ? rawUrl : "/" + rawUrl}`;
      const facts = {
        headers: req?.headers ?? {},
        method: req?.method ?? "GET",
        url: fullUrl,
        transport: "http",
        socket: req?.socket,
        signal: req?.signal,
      };
      const admission = connection.admit(facts);
      if (!admission || typeof admission !== "object") {
        rejection = 403;
      } else if ("rejection" in admission && admission.rejection !== undefined) {
        rejection = admission.rejection;
      } else if (admission.peer === undefined || admission.peer?.signal?.aborted) {
        rejection = 401;
      } else {
        rejection = undefined;
      }
    }
  } catch (e) {
    return {
      allowed: false,
      status: 403,
      error: `请求授权检查失败，已拒绝：${String((e && e.message) || e)}`,
    };
  }
  if (rejection !== undefined) {
    return {
      allowed: false,
      status: rejection,
      error:
        rejection === 403
          ? "请求不是同源的（Host / Origin 未通过围栏）。"
          : rejection === 503
            ? "宿主认证服务暂不可用（503），已按安全默认拒绝。"
            : "需要浏览器会话授权：请从本机打印的那条带令牌的地址打开面板。",
    };
  }
  return { allowed: true };
}

export function assertAuthorized(scope, req) {
  if (req === undefined || req === null) {
    return { allowed: false, status: 503, error: "内部调用缺少请求对象，已拒绝。" };
  }
  const verdict = authorizeRequest(scope, req);
  if (verdict.allowed !== true) return verdict;

  return { allowed: true };
}

export function installSettingsRoutes(scope, view, ctx) {
  const registered = [];
  const failures = [];
  const routeDisposers = [];
  const reg = (p, handler) => {
    try {
      const dispose = scope.webServer.register({
        kind: "exact",
        path: SETTINGS_PREFIX + p,

        handler: handleFor(settingsGate(scope, handler)),
      });
      registered.push(SETTINGS_PREFIX + p);
      if (typeof dispose === "function") routeDisposers.push(dispose);
      return typeof dispose === "function" ? dispose : () => {};
    } catch (e) {

      failures.push(`注册路由 ${p} 失败：${String((e && e.message) || e)}`);
      return () => {};
    }
  };

  reg("/config.json", (req, res) => {
    if (req?.method === "POST") return saveSettings(scope, req, res);
    const v = view();
    sendJson(res, 200, { ok: true, ...v });
  });

  reg("/broadcast.json", (req, res) => {

    const verdict = assertAuthorized(scope, req);
    if (verdict.allowed !== true) {
      sendJson(res, verdict.status, { ok: false, error: verdict.error });
      return;
    }
    if (req?.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "请用 POST。" });
      return;
    }
    const seq = bumpSettingsBroadcast();
    sendJson(res, 200, {
      ok: true,
      seq,
      text:
        `已请求推送已保存的设置（第 ${seq} 次）。各对话下次调用模型时刷新，未保存的草稿不参与推送。`,
    });
  });

  const allowedRootsOf = () => {
    const agents = (() => {
      try {
        return ctx?.get?.("agents");
      } catch {
        return undefined;
      }
    })();
    if (agents === undefined || typeof agents.roots !== "function") {
      return { ok: false, status: 503, error: "当前取不到会话服务，无法确定可配置的项目。请稍后重试。" };
    }
    let roots;
    try {
      roots = agents.roots();
    } catch (e) {
      return { ok: false, status: 503, error: `列出会话失败：${String((e && e.message) || e)}` };
    }
    const list = [];
    for (const ag of Array.isArray(roots) ? roots : []) {
      const r = projectRootOf(ag);
      if (typeof r === "string" && r !== "" && !list.includes(r)) list.push(r);
    }
    return { ok: true, roots: list };
  };

  reg("/extensions.json", (req, res) => {
    return (async () => {

      const verdict = assertAuthorized(scope, req);
      if (verdict.allowed !== true) {
        sendJson(res, verdict.status, { ok: false, error: verdict.error });
        return;
      }
      const allowed = allowedRootsOf();
      if (allowed.ok !== true) {
        sendJson(res, allowed.status, { ok: false, error: allowed.error });
        return;
      }

      const modes = EXT_MODE_KEYS.map((k) => ({
        key: k,
        label: EXT_MODES[k].label,
        hint: EXT_MODES[k].hint,
      }));

      if (req?.method !== "POST") {
        const projects = [];
        for (const root of allowed.roots) {
          let info;
          try {
            info = inspect(root);
          } catch {
            continue;
          }
          let listed;
          try {
            listed = listExtensions(info, root);
          } catch (e) {
            projects.push({ root, name: path.basename(root), error: String((e && e.message) || e), extensions: [] });
            continue;
          }
          if (listed.ok !== true) {
            projects.push({ root, name: path.basename(root), error: listed.reason, extensions: [] });
            continue;
          }
          projects.push({
            root,
            name: path.basename(root),
            registryPath: listed.registryPath,
            inconsistent: listed.inconsistent,
            extensions: listed.extensions.map((x) => ({
              id: x.id,
              name: x.name,
              description: x.description,
              mode: x.mode,
              modeLabel: x.modeLabel,
              modeHint: x.modeHint,
              inject: x.inject,
              createdAt: x.createdAt,
              updatedAt: x.updatedAt,
              storagePath: x.storagePath,
              usage: x.usage,
            })),
          });
        }
        sendJson(res, 200, { ok: true, modes, projects, roots: allowed.roots.length });
        return;
      }

      let body;
      try {
        const raw = await readBody(req);
        body = raw === "" ? {} : JSON.parse(raw);
      } catch (e) {
        sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${String((e && e.message) || e)}` });
        return;
      }
      const root = typeof body?.root === "string" ? body.root : "";
      const normPath = (p) => {
        if (typeof p !== "string" || p === "") return "";
        const s = p.replace(/\\/g, "/");
        if (/^[A-Za-z]:\//.test(s)) return path.win32.resolve(s).replace(/\\/g, "/").toLowerCase();
        const resolved = path.resolve(s);
        return process.platform === "win32" || process.platform === "darwin" || /[A-Za-z]:[\\/]/.test(p)
          ? resolved.toLowerCase()
          : resolved;
      };
      const targetNorm = normPath(root);
      const matchedRoot = allowed.roots.find((r) => normPath(r) === targetNorm);

      if (matchedRoot === undefined) {
        sendJson(res, 403, { ok: false, error: "这个项目不在当前可配置的名单里（面板只允许活跃会话的项目根）。" });
        return;
      }
      let info;
      try {
        info = inspect(matchedRoot);
      } catch (e) {
        sendJson(res, 400, { ok: false, error: `项目无法解析：${String((e && e.message) || e)}` });
        return;
      }
      const op = String(body?.op ?? "");
      let r;
      try {
        if (op === "create") {
          r = createExtension(info, matchedRoot, {
            name: body?.name,
            description: body?.description,
            mode: body?.mode,
            inject: body?.inject,
          });
        } else if (op === "update") {
          r = updateExtension(info, matchedRoot, body?.id, {
            name: body?.name,
            description: body?.description,
            mode: body?.mode,
            inject: body?.inject,
          });
        } else if (op === "delete") {
          r = deleteExtension(info, matchedRoot, body?.id, { confirm: body?.confirm === true });
        } else {
          sendJson(res, 400, { ok: false, error: `不认识的 op：${op}` });
          return;
        }
      } catch (e) {
        sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
        return;
      }

      sendJson(res, 200, r);
    })();
  });

  const dispose = () => {
    while (routeDisposers.length > 0) {
      const fn = routeDisposers.pop();
      try { fn(); } catch {}
    }
  };
  return { registered, failures, dispose };
}

export function saveSettings(scope, req, res) {
  return (async () => {

    const verdict = assertAuthorized(scope, req);
    if (verdict.allowed !== true) {
      sendJson(res, verdict.status, { ok: false, error: verdict.error });
      return;
    }

    let patch;
    try {
      const raw = await readBody(req);
      const parsed = raw === "" ? {} : JSON.parse(raw);
      patch = parsed?.settings ?? parsed;
    } catch (e) {
      sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${String((e && e.message) || e)}` });
      return;
    }
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
      sendJson(res, 400, { ok: false, error: "settings 必须是一个对象。" });
      return;
    }

    const editor = typeof scope?.get === "function" ? scope.get("configEditor") : undefined;
    if (editor === undefined) {
      sendJson(res, 503, { ok: false, error: "本机没有 configEditor 服务，无法保存（插件功能不受影响）。" });
      return;
    }
    let hit;
    try {
      hit = findSettingsEntry(editor);
    } catch (e) {
      sendJson(res, 500, { ok: false, error: `读取配置行失败：${String((e && e.message) || e)}` });
      return;
    }
    if (hit === undefined) {
      sendJson(res, 404, { ok: false, error: "没有找到本插件的配置行，无法保存。" });
      return;
    }

    const check = normalizeSettings({ ...panelUnitsOf(currentSettings()), ...patch });
    if (check.ok !== true) {
      sendJson(res, 400, { ok: false, error: check.reason });
      return;
    }

    const invalidAccess = check.dropped.find(k => k === "allowCrossProjectRead" || k === "allowCrossProjectWrite");
    if (invalidAccess) {
      sendJson(res, 400, { ok: false, error: `${invalidAccess} 必须是布尔值。` });
      return;
    }

    try {
      await editor.edit(hit.entry, (current, inherited) => {

        const base = { ...(current ?? {}) };
        return { ...base, ...patch };
      });
    } catch (e) {
      sendJson(res, 500, { ok: false, error: `保存失败：${String((e && e.message) || e)}` });
      return;
    }

    setActiveSettings(check.value);
    sendJson(res, 200, {
      ok: true,
      saved: patch,

      settings: panelUnitsOf(check.value),
      ...(check.dropped.length === 0 ? {} : { dropped: check.dropped }),
      ...(check.clamped.length === 0 ? {} : { clamped: check.clamped }),
    });
  })();
}
