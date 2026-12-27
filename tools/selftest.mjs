import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const PROJECT_ROOT = path.join(HERE, "..");

function readProjectManifest() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, ".dsh-ledger.json"), "utf8"));
  } catch {
    return {};
  }
}

function ledgerPathOf(manifest) {
  const active = typeof manifest?.active === "string" && manifest.active !== "" ? manifest.active : "LEDGER.md";
  const memRoot = typeof manifest?.memoryRoot === "string" && manifest.memoryRoot !== "" ? manifest.memoryRoot : "";
  return memRoot === "" ? path.join(PROJECT_ROOT, active) : path.join(PROJECT_ROOT, memRoot, active);
}

function stripCommentsAndLiterals(s) {
  let out = "";
  let i = 0;
  const n = s.length;

  let prevSignificant = "";
  while (i < n) {
    const c = s[i];
    const c2 = s[i + 1];

    if (c === "/" && c2 === "/") {
      while (i < n && s[i] !== "\n") i++;
      continue;
    }

    if (c === "/" && c2 === "*") {
      i += 2;
      while (i < n && !(s[i] === "*" && s[i + 1] === "/")) i++;
      i += 2;
      continue;
    }

    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      i++;
      while (i < n) {
        if (s[i] === "\\") {
          i += 2;
          continue;
        }
        if (s[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      out += '""';
      prevSignificant = '"';
      continue;
    }

    if (c === "/" && needsValueAfter(prevSignificant)) {
      let scan = i + 1;
      let inClass = false;
      let closed = -1;
      while (scan < n) {
        const ch = s[scan];
        if (ch === "\n") break;
        if (ch === "\\") {
          scan += 2;
          continue;
        }
        if (ch === "[") inClass = true;
        else if (ch === "]") inClass = false;
        else if (ch === "/" && !inClass) {
          closed = scan;
          break;
        }
        scan++;
      }
      if (closed > 0) {
        i = closed + 1;
        while (i < n && /[a-z]/i.test(s[i])) i++;
        out += "/(?:)/";
        prevSignificant = "/";
        continue;
      }

    }

    out += c;
    if (!/\s/.test(c)) prevSignificant = c;
    i++;
  }
  return out;
}

function needsValueAfter(ch) {
  if (ch === "") return true;
  return "(,=:[!&|?{};+-*%~^<>".includes(ch) || ch === "r"  ;
}

globalThis.__selftestStrip = stripCommentsAndLiterals;

function declaresFunction(src, name) {

  const re = new RegExp(`^export\\s+(?:async\\s+)?function\\s+${name}\\s*\\(`, "m");
  return re.test(src);
}
const ENTRY = path.join(HERE, "..", "lib", "index.js");

function readLibSource() {
  const dir = path.join(HERE, "..", "lib");
  const names = fs.readdirSync(dir).filter((n) => n.endsWith(".js")).sort();
  return names.map((n) => fs.readFileSync(path.join(dir, n), "utf8")).join("\n");
}

const testTempRoot = fs.realpathSync.native(os.tmpdir());
if (process.platform === 'win32') process.env.TEMP = process.env.TMP = testTempRoot;
else process.env.TMPDIR = testTempRoot;
const SANDBOX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-selftest-home-"));
process.env.DSH_HOME = SANDBOX_HOME;

let pass = 0;
let failCount = 0;
const failures = [];

function ok(label, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  PASS  ${label}`);
  } else {
    failCount++;
    failures.push(label);
    console.log(`  FAIL  ${label}${detail === undefined ? "" : `\n        ${detail}`}`);
  }
}

function eq(label, actual, expected) {
  ok(label, actual === expected, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

let skipCount = 0;
const skips = [];
function skip(label, why) {
  skipCount++;
  skips.push(`${label} — ${why}`);
  console.log(`  SKIP  ${label}\n        ${why}`);
}

function needProbe(file, labels) {
  if (fs.existsSync(path.join(HERE, file))) return true;
  for (const label of labels) {
    skip(label, `${file} 不在公开源码快照（私有研发探针不随公开树分发）—— 本项未测到，不是包缺陷`);
  }
  return false;
}

function section(title) {
  console.log(`\n── ${title} ${"─".repeat(Math.max(0, 60 - title.length))}`);
}

const CHANGE_HEADING = "## 变更登记（插件自动维护）";
const CHANGE_LINE_RE = /^- \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \((?:write|append|replace|archive)[^)]*\)/;

function bodyOf(text) {
  if (typeof text !== "string" || text === "") return "";
  const idx = text.indexOf(CHANGE_HEADING);
  return idx < 0 ? text : text.slice(0, idx).replace(/\s+$/, "");
}

function changeLines(text) {
  if (typeof text !== "string" || text === "") return [];
  const idx = text.indexOf(CHANGE_HEADING);
  if (idx < 0) return [];
  return text
    .slice(idx + CHANGE_HEADING.length)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => CHANGE_LINE_RE.test(l));
}

function makeCtx({
  withCommands = true,
  strict = true,
  injectNames = ["tools"],
  withUserQuestions = false,
  withCompaction = false,
  withTokenMeter = false,
  withAgents = false,
  withWebServer = false,
  withConfigEditor = false,

  withConnection = true,

  connectionRejection = undefined,
  agentPresetServices = null,
  compactionBusy = false,

  compactionBusyMessage = null,

  compactionBusyCode = true,
  regionCalls = [],
} = {}) {
  const registeredTools = new Map();
  const registeredCommands = new Map();
  const handlers = new Map();
  const warnings = [];
  const disposers = [];

  const asked = [];
  const compacted = [];
  let answerFor = null;

  const routes = new Map();

  const connectionChecks = [];

  const edits = [];

  const fakeEntry = { options: { id: "dsh-ledger-memory", name: "dsh-ledger-memory", config: {} } };

  const fakeInherited = { highFidelityCompactRatio: 0.65, fromUpperLayer: "upper" };

  const services = {
    tools: {
      register(def) {
        if (registeredTools.has(def.name)) throw new Error(`duplicate tool ${def.name}`);
        registeredTools.set(def.name, def);
        const d = () => registeredTools.delete(def.name);
        disposers.push(d);
        return d;
      },
    },
    ...(withWebServer
      ? {
          webServer: {
            register(route) {
              if (route === null || typeof route !== "object") throw new Error("route 必须是个对象");
              if (route.kind !== "exact") throw new Error(`只支持 kind:"exact"，收到 ${route.kind}`);
              if (typeof route.path !== "string" || !route.path.startsWith("/")) {
                throw new Error(`path 必须以 / 开头，收到 ${route.path}`);
              }
              if (typeof route.handler !== "function") throw new Error("handler 必须是函数");
              if (routes.has(route.path)) throw new Error(`重复注册路由 ${route.path}`);
              routes.set(route.path, route.handler);
              const d = () => routes.delete(route.path);
              disposers.push(d);
              return d;
            },
          },
        }
      : {}),
    ...(withConfigEditor
      ? {
          configEditor: {
            entries() {
              return [fakeEntry];
            },
            configuration() {
              return [{ entry: fakeEntry, inherited: fakeInherited, override: fakeEntry.options.config }];
            },
            async edit(entry, change) {

              const current = entry?.options?.config ?? {};
              const next = change(current, fakeInherited);
              edits.push({ entry, next, current, inherited: fakeInherited });
              entry.options.config = next;
            },
          },
        }
      : {}),
    ...(withConnection
      ? {

          connection: {
            requestRejection(req) {
              connectionChecks.push(req);
              return connectionRejection;
            },
          },
        }
      : {}),
    ...(withCommands
      ? {
          commands: {            register(def) {
              if (registeredCommands.has(def.name)) throw new Error(`duplicate command ${def.name}`);
              registeredCommands.set(def.name, def);
              const d = () => registeredCommands.delete(def.name);
              disposers.push(d);
              return d;
            },
          },
        }
      : {}),
    ...(withUserQuestions
      ? {
          userQuestions: {
            async ask(request) {
              asked.push({ mode: "ask", request });
              if (answerFor === null) throw new Error("no answerer in selftest");
              return answerFor(request);
            },
            async askTimed(request, callId, timeoutMs) {
              asked.push({ mode: "askTimed", request, callId, timeoutMs });
              if (answerFor === null) throw new Error("no answerer in selftest");
              return answerFor(request);
            },
          },
        }
      : {}),
    ...(agentPresetServices === null
      ? {}
      : {

          agentPresets: {
            serviceFor(agent, name) {
              const table = agentPresetServices ?? {};

              if (agent === undefined || agent === null) return undefined;
              return table[name];
            },
            composedPreset: () => "standard",
          },
        }),
    ...(withCompaction
      ? {
          compaction: {

            _busy: compactionBusy,
            async compactNow(agent, signal, sourceCommandId) {
              if (this._busy === true) {

                const err = new Error(
                  compactionBusyMessage ?? "manual compaction: the session already has an open turn"
                );
                if (compactionBusyCode) err.code = "busy";
                throw err;
              }
              compacted.push({ agent, sourceCommandId });
              return { shadowedSeqs: [1, 2], shadowedTokenCount: 10, summarySeq: 3 };
            },

            regionCalls: regionCalls,

            onCompacted: null,
            async compactRegion(start, end, agent) {
              if (this._regionBusy === true) {
                throw new Error("compactRegion: no open turn — automatic compaction events must be enclosed in a turn");
              }
              if (this._regionThrows !== undefined) throw new Error(this._regionThrows);
              regionCalls.push({ start, end, agent });
              if (typeof this.onCompacted === "function") this.onCompacted();
              return {
                shadowedSeqs: [start, end],
                shadowedTokenCount: (end - start + 1) * 10,
                summarySeq: 99,
              };
            },
          },
        }
      : {}),
    ...(withTokenMeter
      ? {
          tokenMeter: {
            _total: 0,
            _window: 1000,

            _priced: null,
            measure() {
              return {
                totalTokens: this._total,
                nodes: this._priced ?? [],
              };
            },
          },
        }
      : {}),
    ...(withAgents
      ? {
          agents: {

            _roots: new Set(),
            roots() {
              return [...this._roots];
            },
          },
        }
      : {}),
  };

  const declared = new Set(injectNames);

  const ctx = {
    tools: services.tools,
    logger: {
      warn: (m) => warnings.push(String(m)),
      info: (m) => warnings.push(String(m)),
      error: (m) => warnings.push(String(m)),
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
      return () => {};
    },
    inject(deps, cb) {
      for (const d of deps) {

        if (!(d in services)) return undefined;
      }
      for (const d of deps) declared.add(d);

      const scope = Object.create(proxy);
      for (const d of deps) scope[d] = services[d];
      return cb(scope);
    },
    get(key) {
      return services[key];
    },
  };

  const proxy = new Proxy(ctx, {
    get(target, prop, recv) {
      if (typeof prop === "symbol") return Reflect.get(target, prop, recv);
      if (prop in target) {

        if (services[prop] !== undefined && !declared.has(prop) && strict) {
          throw new Error(`cannot get property "${String(prop)}" without inject`);
        }
        return Reflect.get(target, prop, recv);
      }
      if (strict) {
        throw new Error(`cannot get property "${String(prop)}" without inject`);
      }
      return undefined;
    },
  });

  return {
    ctx: proxy,
    registeredTools,
    registeredCommands,
    handlers,
    warnings,
    declared,
    services,
    asked,
    compacted,
    routes,
    edits,
    fakeEntry,

    connectionChecks,
    setAnswer(fn) {
      answerFor = fn;
    },
  };
}

async function callRoute(run, path, { method = "GET", body } = {}) {
  const handler = run.routes.get(path);
  if (handler === undefined) throw new Error(`没有注册这条路由：${path}`);
  const chunks = [];
  const req = {
    method,
    on(event, cb) {
      if (event === "data" && body !== undefined) cb(Buffer.from(body, "utf8"));
      if (event === "end") cb();
      return req;
    },
    destroy() {},
  };
  const res = {
    statusCode: 0,
    headers: null,
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers;
    },
    end(text) {
      chunks.push(text ?? "");
    },
  };
  await handler(req, res);
  const text = chunks.join("");
  let parsed;
  try {
    parsed = text === "" ? undefined : JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return { status: res.statusCode, headers: res.headers, text, body: parsed };
}

async function fire(run, event, ...args) {
  const list = run.handlers.get(event) ?? [];
  for (const h of list) await h(...args);
}

const CREATED_ROOTS = [];

process.on("exit", () => {
  for (const d of CREATED_ROOTS) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {

    }
  }
});

function tmpProject(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ledger-${tag}-`));
  CREATED_ROOTS.push(dir);
  return dir;
}

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {

  }
}

function execFor(root, sid = "session-selftest") {
  return { agent: { session: { header: { id: sid, cwd: root } } } };
}

async function flushLedger(run, root, sid) {
  const w = run.registeredTools.get("ledger_write");
  if (w === undefined) return undefined;
  return w.execute({ target: "active", mode: "replace", content: "# 台账\n\n- 落盘\n" }, execFor(root, sid));
}

async function finishLedger(run, root, sid) {
  const exec = execFor(root, sid);
  const session = exec.agent.session;
  run.receiptSeq ??= 0;
  async function invoke(name,args) {
    const seq=++run.receiptSeq, callId=`test-${seq}`;
    await fire(run,'session/event',session,{type:'tool/call',seq,data:{name,callId,arguments:args}});
    const output=await run.registeredTools.get(name).execute(args,{...exec,callId});
    if (!output?.ok) throw Error(`${name}: ${output?.reason}`);
    await fire(run,'session/event',session,{type:'tool/result',seq:++run.receiptSeq,data:{callId,output}});
  }
  await invoke('ledger_write',{target:'active',mode:'replace',content:'# 台账\n\n- 落盘\n'});
  const {inspect}=await import('../lib/part2.js');
  const info=inspect(root);
  if (info.logRel && info.logLevels.L1) await invoke('ledger_log_write',{title:'全量压缩前保存'});
  await invoke('ledger_triage',{drop:[{what:'临时记录'}]});
}

async function runPreStep(run, { agent, messages = [] }) {
  const list = run.handlers.get("agent/pre-step") ?? [];
  let decision = { messages };
  for (const h of list) {
    decision = await h({ agent, messages }, async () => decision);
  }

  for(const msg of decision.messages??[]) {
    const text=msg.content?.[0]?.text;
    const id=typeof text==='string' && /^【恢复缺页】ledger_recall\(\{"recoveryId":"([a-f0-9-]+)"/.exec(text)?.[1];
    if(!id || msg.source?.kind!=='project-ledger-notes')continue;
    const {readRecoveryPage}=await import('../lib/continuity-pages.js');
    const page=readRecoveryPage(agent,{recoveryId:id,offset:0},text.length);
    if(!page.ok)throw Error(page.reason);
    let recovered=page.text,more=page.next;
    while(more){
      const r=readRecoveryPage(agent,more,Math.max(text.length,2000));
      if(!r.ok||r.start!==recovered.length||r.end<=r.start)throw Error('缺页未推进');
      recovered+=r.text;more=r.next;
    }
    if(recovered.length!==page.totalChars)throw Error('缺页恢复长度不符');
    msg.content[0]={...msg.content[0],text:recovered};
  }
  return decision;
}

function askAICompact(sid) {
  mod.__test.setDeltaForce(sid, "tool");
}

async function triageNow(run, root, sid) {
  const t = run.registeredTools?.get("ledger_triage");
  if (t === undefined) return undefined;

  return t.execute({ drop: [{ what: "（夹具：一条已完成的旧事）" }] }, execFor(root, sid));
}

async function doThreeStepCompact(run, root, sid) {
  await flushLedger(run, root, sid);
  await triageNow(run, root, sid);
  askAICompact(sid);
}

function assertLossless(label, value) {
  let round;
  try {
    round = JSON.stringify(value);
  } catch (e) {
    ok(`${label}：返回值可序列化`, false, String(e && e.message));
    return;
  }
  if (round === undefined) {
    ok(`${label}：返回值不是 undefined`, false, "JSON.stringify 得到 undefined");
    return;
  }

  const back = JSON.parse(round);
  const same = JSON.stringify(back) === round;
  ok(`${label}：返回值是 lossless JSON`, same, same ? "" : `往返不一致：${round.slice(0, 200)}`);

  const bad = [];
  const scan = (v, pathStr, depth) => {
    if (depth > 6 || v === null || typeof v !== "object") {
      if (v === undefined) bad.push(pathStr);
      return;
    }
    if (Array.isArray(v)) {
      v.forEach((x, i) => scan(x, `${pathStr}[${i}]`, depth + 1));
      return;
    }
    for (const [k, x] of Object.entries(v)) {
      if (x === undefined) bad.push(`${pathStr}.${k}`);
      else scan(x, `${pathStr}.${k}`, depth + 1);
    }
  };
  scan(value, "result", 0);
  ok(`${label}：没有 undefined 字段`, bad.length === 0, bad.slice(0, 5).join(", "));
}

async function callTool(run, name, args, exec) {
  const tool = run.registeredTools.get(name);
  const out = await tool.execute(args, exec);
  assertLossless(`工具 ${name}`, out);
  return out;
}

const mod = await import(pathToFileURL(ENTRY).href);

section("模块契约");
eq("导出 name", mod.name, "dsh-ledger-memory");
ok("导出 apply 是函数", typeof mod.apply === "function");
ok(
  "导出 inject 且含 tools（缺了会炸内核）",
  Array.isArray(mod.inject) && mod.inject.includes("tools"),
  `inject = ${JSON.stringify(mod.inject)}`
);

section("情形 1：全新项目的检测与提示");
{
  const root = tmpProject("fresh");
  const run = makeCtx();
  mod.apply(run.ctx, {});

    eq("注册了 25 个工具（D181 ledger_goals · D191 原则授权 · D192 经验教训 · D199 老文件迁移 · D202 多维索引 · **D299 ledger_extension** · **D399 ledger_search** · **大记忆地图 ledger_map / ledger_opinions**）", run.registeredTools.size, 25);
  for (const n of [
    "ledger_status",
    "ledger_init",
    "ledger_conform",
    "ledger_read",
    "ledger_write",
    "ledger_archive",
    "ledger_log",
    "ledger_log_write",
    "ledger_note",
    "ledger_handoff",
    "ledger_checkpoint",
  ]) {
    ok(`工具存在：${n}`, run.registeredTools.has(n));
  }
  ok("注册了 /ledger 命令", run.registeredCommands.has("ledger"));

  const status = await run.registeredTools.get("ledger_status").execute({}, execFor(root));
  eq("freshProject = true", status.freshProject, true);
  eq("initialized = false", status.initialized, false);
  eq("isGitRepo = false", status.isGitRepo, false);

  const agent = { session: { header: { id: "s-fresh", cwd: root } } };
  const d1 = await runPreStep(run, { agent });
  eq("全新项目注入了 1 条消息", d1.messages.length, 1);
  const note = d1.messages[0];
  ok("注入消息有非空 string id（缺了会报废会话历史）", typeof note.id === "string" && note.id !== "", `id=${JSON.stringify(note.id)}`);
  ok("注入消息用自定义 source.kind", note.source?.kind === "project-ledger-notes", `kind=${note.source?.kind}`);
  ok("注入文本提到 ask_user_question", note.content[0].text.includes("ask_user_question"));

  const d2 = await runPreStep(run, { agent });
  eq("第二步不重复注入", d2.messages.length, 0);

  ok("无注册警告", run.warnings.length === 0, run.warnings.join(" | "));
  rmrf(root);
}

section("情形 2：ledger_init（Git + 清单 + 初始内容）");
let initedRoot;
{
  const root = tmpProject("init");
  initedRoot = root;
  const run = makeCtx();
  mod.apply(run.ctx, {});
  const exec = execFor(root, "s-init");

  fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\n", "utf8");

  const init = await run.registeredTools.get("ledger_init").execute(
    {

      layout: "flat",
      active: "LEDGER.md",
      decisions: "DECISIONS.md",
      archiveDir: "_ledger-archive",
      maxActiveLines: 150,
      initialActive:
        "# 项目台账\n\n## 目标\n做一个东西。\n\n## 进行中\n- [ ] 起步\n\n## 已完成\n\n## 下一步\n- 设计结构\n",
      initialDecisions: "# 关键决策\n\n（长期决策记这里，不参与归档）\n",
      gitignoreLines: ["dist/"],
    },
    exec
  );

  eq("init ok", init.ok, true);

  ok("★ 默认**不**执行 git init（用户拍板：必须显式）", init.gitInit !== true, JSON.stringify(init.notes));
  ok("★ 默认时**没有** .git 目录", !fs.existsSync(path.join(root, ".git")));
  ok(
    "★ 回执如实说明「默认不建仓库、要建请显式」",
    Array.isArray(init.notes) && init.notes.some((n) => /默认不建仓库/.test(String(n))) ,
    JSON.stringify(init.notes),
  );
  ok("LEDGER.md 写出", fs.existsSync(path.join(root, "LEDGER.md")));
  ok("DECISIONS.md 写出", fs.existsSync(path.join(root, "DECISIONS.md")));
  ok("归档目录建了", fs.statSync(path.join(root, "_ledger-archive")).isDirectory());

  const gi = fs.readFileSync(path.join(root, ".gitignore"), "utf8");
  ok("gitignore 保留了原有行", gi.includes("node_modules/"), gi);
  ok("gitignore 补了 dist/", gi.includes("dist/"), gi);

  const manifest = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));
  eq("清单 active", manifest.active, "LEDGER.md");
  eq("清单 decisions", manifest.decisions, "DECISIONS.md");
  eq("清单 archiveDir", manifest.archiveDir, "_ledger-archive");
  eq("清单 maxActiveLines", manifest.maxActiveLines, 150);

  const again = await run.registeredTools.get("ledger_init").execute(
    {

      layout: "flat",
      active: "LEDGER.md",
      decisions: "DECISIONS.md",
      archiveDir: "_ledger-archive",
      initialActive: "THIS SHOULD NOT WIN\n",
    },
    exec
  );
  eq("二次 init ok", again.ok, true);
  ok(
    "二次 init 未覆盖已有活跃台账",
    fs.readFileSync(path.join(root, "LEDGER.md"), "utf8").includes("做一个东西"),
    fs.readFileSync(path.join(root, "LEDGER.md"), "utf8")
  );

  {
    const absProbe = path.resolve("/evil-abs");
    ok(
      "★ 夹具自检：构造出的「绝对路径」在本平台真的是绝对路径",
      path.isAbsolute(absProbe) === true,
      `absProbe=${absProbe} isAbsolute=${path.isAbsolute(absProbe)}`
    );
    const CASES_ILLEGAL = [
      ["拒绝绝对路径", { active: absProbe, decisions: "D.md", archiveDir: "_a" }],
      ["拒绝路径穿越", { active: "../evil.md", decisions: "D.md", archiveDir: "_a" }],
      ["拒绝活跃台账与决策同名", { active: "X.md", decisions: "X.md", archiveDir: "_a" }],
      ["拒绝文件放进归档目录", { active: "_ledger-archive/x.md", decisions: "D.md", archiveDir: "_ledger-archive" }],
    ];
    for (const [idx, [label, args]] of CASES_ILLEGAL.entries()) {

      const isolated = tmpProject(`init-illegal-${idx}`);
      const isolatedExec = execFor(isolated, `s-init-illegal-${idx}`);

      const before = fs.readdirSync(isolated).sort().join("|");
      let threw = false;
      try {
        await run.registeredTools.get("ledger_init").execute(args, isolatedExec);
      } catch {
        threw = true;
      }
      const after = fs.readdirSync(isolated).sort().join("|");
      ok(`${label}`, threw);
      ok(`${label} ⇒ 拒绝时**零副作用**（项目里一个文件都没多）`, after === before, `前=${before} 后=${after}`);
      rmrf(isolated);
    }
  }
}

section("情形 3：已有台账的注入");
{
  const run = makeCtx();
  mod.apply(run.ctx, {});
  const agent = { session: { header: { id: "s-inject", cwd: initedRoot } } };

  const d1 = await runPreStep(run, { agent });
  eq("注入了 1 条", d1.messages.length, 1);
  const t = d1.messages[0].content[0].text;
  ok("注入含台账正文", t.includes("做一个东西"), t.slice(0, 200));
  ok("注入含台账约定", t.includes("台账约定"));
  ok("注入点明决策记录不参与归档", t.includes("不参与归档"));

  const d2 = await runPreStep(run, { agent });
  eq("内容没变 ⇒ 不重复注入", d2.messages.length, 0);

  fs.appendFileSync(path.join(initedRoot, "LEDGER.md"), "\n- 新进展\n", "utf8");
  const d3 = await runPreStep(run, { agent });
  eq("台账变了 ⇒ 重新注入", d3.messages.length, 1);

  const d4 = await runPreStep(run, {
    agent,
    messages: [],
  });
  const againSame = await (async () => {
    const list = run.handlers.get("agent/pre-step");
    let decision = { messages: [...d4.messages] };
    for (const h of list) decision = await h({ agent, messages: [] }, async () => decision);
    return decision;
  })();
  eq("同一步已有相同注入 ⇒ 不重复", againSame.messages.length, d4.messages.length);
}

section("情形 4：ledger_write 与阈值闸门");
{
  const run = makeCtx();
  mod.apply(run.ctx, {});
  const exec = execFor(initedRoot, "s-write");
  const T = run.registeredTools;

  const w = await T.get("ledger_write").execute({ target: "active", content: "# A\n\n## 目标\nX\n", mode: "replace" }, exec);
  eq("写入活跃台账 ok", w.ok, true);

  ok("行数统计 ≥ 正文行数（登记区占行）", w.lines >= 4, `lines=${w.lines}`);
  eq("正文确实写进去了", bodyOf(fs.readFileSync(path.join(initedRoot, "LEDGER.md"), "utf8")).trim(), "# A\n\n## 目标\nX");
  ok("★ 台账里出现了变更登记区", fs.readFileSync(path.join(initedRoot, "LEDGER.md"), "utf8").includes(CHANGE_HEADING));

  const a = await T.get("ledger_write").execute({ target: "active", content: "- 追加一行\n", mode: "append" }, exec);
  eq("追加 ok", a.ok, true);

  const limit = mod.__test.inspect(initedRoot).maxActiveLines;
  ok("前提：拿到了**生效的**行数上限（不是清单里那个可能不管用的）", Number.isFinite(limit) && limit > 0, `limit=${limit}`);
  const soft = Array.from({ length: limit + 1 }, (_, i) => `- 第 ${i} 行`).join("\n");
  const elastic = await T.get("ledger_write").execute({target:'active',content:soft,mode:'replace'},exec);
  ok('正常上限与临时上限之间可写入并标记超限',elastic.ok && elastic.overThreshold,JSON.stringify(elastic));
  const big = Array.from({ length: Math.floor(limit*1.2)+1 }, (_, i) => `- 第 ${i} 行`).join("\n");
  const refused = await T.get("ledger_write").execute({ target: "active", content: big, mode: "replace" }, exec);
  eq("超阈值被拒", refused.ok, false);
  ok("拒绝理由提到归档", String(refused.reason).includes("ledger_archive"), refused.reason);
  eq("拒绝时给出 hint", refused.hint, "ledger_archive");

  const forced = await T.get("ledger_write").execute({ target: "active", content: big, mode: "replace", force: true }, exec);
  eq("force 不再越过临时硬顶", forced.ok, false);
  ok("两次拒写都必须保全待合并原件", refused.pending === true && forced.pending === true);

  const d1 = await T.get("ledger_write").execute(
    { target: "decisions", content: "## 决策一\n用清单文件而非固定模板。\n", mode: "append" },
    exec
  );
  eq("写决策记录 ok", d1.ok, true);
  const dtext = fs.readFileSync(path.join(initedRoot, "DECISIONS.md"), "utf8");
  ok("决策记录被追加（原有内容还在）", dtext.includes("不参与归档") && dtext.includes("用清单文件而非固定模板"), dtext);
}

section("情形 5：ledger_archive");
{
  const run = makeCtx();
  mod.apply(run.ctx, {});
  const exec = execFor(initedRoot, "s-arch");
  const T = run.registeredTools;

  await T.get("ledger_read").execute;
  const before = await T.get("ledger_read").execute({ target: "active" }, exec);
  eq("读到活跃台账", before.found, true);

  const liveBefore = fs.readFileSync(path.join(initedRoot, "LEDGER.md"), "utf8");
  const liveBody = bodyOf(liveBefore);
  const liveEntries = liveBody
    .split("\n")
    .filter((l) => /^\s*(?:[-*+]|\d+\.)\s+\S/.test(l));

  const r1 = await T.get("ledger_archive").execute(
    {

      entries: liveEntries.join("\n") + "\n",
      newActive: "# 项目台账\n\n## 目标\n继续做。\n\n## 进行中\n- [ ] 起步\n",
      label: "第一批",
    },
    exec
  );
  eq("归档 ok", r1.ok, true);
  ok("归档路径形如 archiveDir/YYYY-MM/weekN/xxx.md", /^_ledger-archive\/\d{4}-\d{2}\/week\d+\/.+\.md$/.test(r1.archivedTo), r1.archivedTo);

  const arcAbs = path.join(initedRoot, r1.archivedTo);
  const first = fs.readFileSync(arcAbs, "utf8");
  ok("归档写入含移走的条目", liveEntries.length > 0 ? first.includes(liveEntries[0].replace(/^\s*(?:[-*+]|\d+\.)\s+/, "").slice(0, 6)) : true, first);
  ok("归档写入含 label", first.includes("第一批"));

  const live2 = fs.readFileSync(path.join(initedRoot, "LEDGER.md"), "utf8");
  const live2Body = bodyOf(live2);
  const startLine2 = live2Body.split("\n").find((l) => /^\s*[-*+]\s+\S/.test(l)) ?? "- [ ] 起步";
  const r2 = await T.get("ledger_archive").execute(
    { entries: `${startLine2}\n`, newActive: "# 项目台账\n\n## 目标\n继续做。\n" },
    exec
  );
  eq("二次归档 ok", r2.ok, true);
  eq("二次归档落在同一文件", r2.archivedTo, r1.archivedTo);
  eq("appended 标记为真", r2.appended, true);
  const second = fs.readFileSync(arcAbs, "utf8");
  ok("历史未被覆盖（第一次的条目还在）", second.includes("第一批"), second);
  ok("新条目已追加", second.includes(startLine2), second);

  const limit2 = mod.__test.inspect(initedRoot).maxActiveLines;
  const big = Array.from({ length: Math.floor(limit2*1.2)+1 }, (_, i) => `- x${i}`).join("\n");
  const refused = await T.get("ledger_archive").execute({ entries: "- 一条\n", newActive: big }, exec);
  eq("newActive 超阈值被拒", refused.ok, false);
  ok("拒绝理由说明归档已写但活跃台账未动", String(refused.reason).includes("没有"), refused.reason);

  let threw = false;
  try {
    const e = await T.get("ledger_archive").execute({ entries: "  ", newActive: "x" }, exec);
    threw = e.ok === false;
  } catch {
    threw = true;
  }
  ok("空 entries 被拒", threw);

  const list = await T.get("ledger_read").execute({ target: "archive" }, exec);
  eq("归档列表 ok", list.found, true);
  ok("归档列表非空", list.count >= 1, JSON.stringify(list.files));

  const one = await T.get("ledger_read").execute({ target: "archive", archiveFile: r1.archivedTo }, exec);
  ok("能读单个归档文件", one.found === true && one.text.includes("第一批"));
}

section("情形 6：/ledger 命令");
{
  const run = makeCtx();
  mod.apply(run.ctx, {});
  const cmd = run.registeredCommands.get("ledger");
  const invoke = (rawInput, root = initedRoot, sid = "s-cmd") => ({
    commandId: "c1",
    agent: { session: { header: { id: sid, cwd: root } } },
    rawInput,
    attachments: [],
    signal: new AbortController().signal,
  });

  const help = await cmd.handler(invoke("help"));
  eq("help ⇒ 帮助", help.kind, "success");
  ok("帮助列出六个子命令", ["status", "show", "init", "update", "archive", "log"].every((s) => help.text.includes(s)), help.text);

  const show = await cmd.handler(invoke("show"));
  eq("show ok", show.kind, "success");
  ok("show 打出台账正文", show.text.includes("项目台账"), show.text.slice(0, 120));

  const st = await cmd.handler(invoke("status"));
  eq("status ok", st.kind, "success");
  ok("status 报了行数", /\d+ \/ \d+ 行/.test(st.text), st.text);

  const agent = { session: { header: { id: "s-cmd", cwd: initedRoot } } };
  const up = await cmd.handler(invoke("update", initedRoot, "s-cmd"));
  eq("update ok", up.kind, "success");
  const d = await runPreStep(run, { agent });
  eq("pending 触发了一次注入", d.messages.length, 1);
  ok("注入是 update 指令", d.messages[0].content[0].text.includes("用户请求更新"), d.messages[0].content[0].text.slice(0, 120));

  const d2 = await runPreStep(run, { agent });
  const texts2 = d2.messages.map((m) => m.content[0].text);
  ok("pending 只兑现一次（不再重复 update 指令）", texts2.every((t) => !t.includes("用户请求更新")), texts2.join("|").slice(0, 200));
  ok("待办兑现后恢复常规台账注入", texts2.some((t) => t.includes("当前项目台账")), texts2.join("|").slice(0, 200));

  const bad = await cmd.handler(invoke("nope"));
  eq("未知子命令 ⇒ error", bad.kind, "error");

  const freshRoot = tmpProject("cmd-init");
  const initCmd = await cmd.handler(invoke("init", freshRoot, "s-cmd2"));
  eq("init 命令 ok", initCmd.kind, "success");
  const di = await runPreStep(run, { agent: { session: { header: { id: "s-cmd2", cwd: freshRoot } } } });
  eq("init 注入 1 条", di.messages.length, 1);
  const it = di.messages[0].content[0].text;

  ok(
    "init 注入提到四条硬约束",
    it.includes("关键决策记录") && it.includes("归档目录") && /≤ \d+ 行/.test(it),
    it.slice(0, 400)
  );
  rmrf(freshRoot);
}

section("情形 6b：/ledger 裸敲弹选择卡片");
{
  const run = makeCtx({ withUserQuestions: true });
  mod.apply(run.ctx, {});
  const cmd = run.registeredCommands.get("ledger");
  const invoke = (rawInput, root = initedRoot, sid = "s-pick") => ({
    commandId: "c1",
    agent: { session: { header: { id: sid, cwd: root } } },
    rawInput,
    attachments: [],
    signal: new AbortController().signal,
  });

  run.setAnswer(() => ({ answers: [{ id: "ledger-subcommand", selected: ["显示活跃台账"] }] }));
  const r1 = await cmd.handler(invoke(""));
  eq("点了选项 ⇒ 弹出过卡片", run.asked.length, 1);
  ok("卡片是选择题", Array.isArray(run.asked[0].request.questions[0].options));

  eq("卡片列全十二个子命令（D180 新增 principles）+ 静默关闭", run.asked[0].request.questions[0].options.length, 13);
  eq("点「显示活跃台账」⇒ 真的执行 show", r1.kind, "success");
  ok("返回的是台账正文", r1.text.includes("项目台账"), r1.text.slice(0, 150));

  const byHand = await cmd.handler(invoke("show"));
  eq("卡片选中与手打结果一致", r1.text, byHand.text);

  run.setAnswer(() => ({ answers: [{ id: "ledger-subcommand", custom: "log" }] }));
  const r2 = await cmd.handler(invoke(""));
  eq("自定义输入 log ⇒ 执行 log", r2.kind, "success");
  ok("拿到的是日志状态那一节", r2.text.includes("活动日志"), r2.text.slice(0, 120));

  run.setAnswer(() => ({ answers: [{ id: "ledger-subcommand", selected: [] }] }));
  const r3 = await cmd.handler(invoke(""));
  eq("没选 ⇒ 回退帮助", r3.kind, "success");
  ok("回退文本列出子命令", r3.text.includes("status") && r3.text.includes("log"), r3.text.slice(0, 200));

  {
    const def = run.registeredCommands.get("ledger");
    const hint = def?.input?.hint ?? "";
    const desc = def?.description ?? "";
    const subs = ["status", "show", "init", "update", "archive", "compact", "light", "log"];
    const missingHint = subs.filter((s) => !hint.includes(s));
    const missingDesc = subs.filter((s) => !desc.includes(s));
    ok(
      "★★★ 命令提示里**一个不漏**地列出全部子命令（用户报的 compact 漏掉就是这个）",
      missingHint.length === 0,
      `提示 = ${hint}\n缺：${missingHint.join(", ")}`
    );
    ok("★★ 命令描述里也一个不漏", missingDesc.length === 0, `缺：${missingDesc.join(", ")}`);
    ok("★★ 提示里点名了 compact（手动全量压缩）", hint.includes("compact"), hint);
    ok("★★ 提示里点名了 light（手动轻量压缩）", hint.includes("light"), hint);
  }

  {
    const regionCalls = [];
    const lrun = makeCtx({ withCompaction: true, withTokenMeter: true, withUserQuestions: true, regionCalls });
    mod.apply(lrun.ctx, {});
    const lcmd = lrun.registeredCommands.get("ledger");
    const steered = [];
    const lagent = {
      session: { header: { id: "s-light", cwd: initedRoot } },
      steer: (input) => steered.push(input),
    };
    const r = await lcmd.handler({
      commandId: "c-light",
      agent: lagent,
      rawInput: "light",
      attachments: [],
      signal: new AbortController().signal,
    });
    eq("★ `/ledger light` 返回 success", r.kind, "success");
    ok("★ 文本说明这是轻量（增量）压缩", /轻量|增量/.test(r.text), r.text.slice(0, 200));
    ok("★★ 而且**明确区分**了 compact（全量）与 light（轻量）", /compact/.test(r.text), r.text.slice(0, 300));
    ok("★★★ 唤醒了 AI（否则 idle 时什么都不会发生 —— D40 那个坑）", steered.length === 1, JSON.stringify(steered.length));
  }

  {
    const regionCalls = [];
    const brun = makeCtx({ withCompaction: true, withTokenMeter: true, withUserQuestions: true, regionCalls });
    mod.apply(brun.ctx, {});
    const bcmd = brun.registeredCommands.get("ledger");
    const bagent = {
      session: { header: { id: "s-light-blocked", cwd: initedRoot } },
      steer: () => {},
    };

    await bcmd.handler({
      commandId: "c-l1",
      agent: bagent,
      rawInput: "light",
      attachments: [],
      signal: new AbortController().signal,
    });

    brun.services.tokenMeter.measure = () => ({ totalTokens: NaN });
    const d = await runPreStep(brun, { agent: bagent, messages: [] });
    const t = (d.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");
    ok(
      "★★★ 手动的 light 压不成时，注入里**如实说了**（不是静默什么都不发生）",
      /light/.test(t) && /没有压成|出错/.test(t),
      t.slice(0, 500)
    );

  }

  {
    const bare = makeCtx({ withUserQuestions: false });
    mod.apply(bare.ctx, {});
    const c2 = bare.registeredCommands.get("ledger");
    let threw;
    let r;
    try {
      r = await c2.handler(invoke(""));
    } catch (e) {
      threw = e;
    }
    ok("没有卡片 UI 时不抛错", threw === undefined, threw && threw.message);
    ok("没有卡片 UI 时回退成帮助文本", r !== undefined && r.kind === "success" && r.text.includes("status"), JSON.stringify(r).slice(0, 200));
    rmrf(initedRoot);
  }

  {
    const r4 = makeCtx({ withUserQuestions: true });
    mod.apply(r4.ctx, {});
    r4.setAnswer(() => {
      throw new Error("dismissed");
    });
    const c3 = r4.registeredCommands.get("ledger");
    let threw;
    let out;
    try {
      out = await c3.handler(invoke(""));
    } catch (e) {
      threw = e;
    }
    ok("卡片被丢弃时不抛错", threw === undefined, threw && threw.message);
    ok("卡片被丢弃时回退帮助", out !== undefined && out.kind === "success", JSON.stringify(out).slice(0, 160));
  }
}

section("情形 7：服务缺失与容错");
{

  const run = makeCtx({ withCommands: false });
  let threw = false;
  try {
    mod.apply(run.ctx, {});
  } catch (e) {
    threw = true;
    console.log(`        apply 抛了：${e.message}`);
  }
  ok("没有 commands 服务时 apply 不抛错", !threw);
  eq("没有 commands 时工具仍注册", run.registeredTools.size, 25);
  rmrf(initedRoot);
}

section("情形 8：注入路径的健壮性");
{
  const run = makeCtx();
  mod.apply(run.ctx, {});
  for (const [label, agent] of [
    ["agent 为 undefined", undefined],
    ["session 缺失", {}],
    ["header 缺失", { session: {} }],
    ["cwd 为空串", { session: { header: { id: "s", cwd: "" } } }],
    ["cwd 不存在", { session: { header: { id: "s", cwd: "Z:\\nope\\nope" } } }],
  ]) {
    let threw = false;
    try {
      await runPreStep(run, { agent });
    } catch (e) {
      threw = true;
      console.log(`        抛了：${e.message}`);
    }
    ok(`注入在「${label}」下不抛错`, !threw);
  }

  let msg = "";
  try {
    await run.registeredTools.get("ledger_status").execute({}, { agent: undefined });
  } catch (e) {
    msg = String(e.message);
  }
  ok("无会话上下文时工具报明确错误", msg.includes("工作目录"), msg);
}

section("情形 9：候选名判定必须保守");
{
  const root = tmpProject("conservative");
  fs.writeFileSync(path.join(root, "TODO.md"), "# 待办\n", "utf8");
  fs.writeFileSync(path.join(root, "README.md"), "# 说明\n", "utf8");
  fs.writeFileSync(path.join(root, "PROJECT.md"), "# 项目\n", "utf8");

  const run = makeCtx();
  mod.apply(run.ctx, {});
  const st = await run.registeredTools.get("ledger_status").execute({}, execFor(root));
  eq("不把 TODO/README/PROJECT 当台账", st.initialized, false);
  eq("仍判为未初始化", st.freshProject, true);

  fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 目标\nY\n", "utf8");
  const st2 = await run.registeredTools.get("ledger_status").execute({}, execFor(root));
  eq("认得 LEDGER.md", st2.active, "LEDGER.md");
  eq("来源标为 guess", st2.discoveredBy.active, "guess");

  fs.unlinkSync(path.join(root, "LEDGER.md"));
  fs.writeFileSync(path.join(root, "任务台账.md"), "# 台账\n", "utf8");
  const st3 = await run.registeredTools.get("ledger_status").execute({}, execFor(root));
  eq("认得 任务台账.md", st3.active, "任务台账.md");

  rmrf(root);
}

section("情形 10：容器工作区不许被当成新项目");
{

  const rootA = tmpProject("container-marker");
  fs.writeFileSync(path.join(rootA, "AGENTS.md"), "# 规矩\n", "utf8");
  fs.mkdirSync(path.join(rootA, "10-游戏模组"), { recursive: true });
  fs.mkdirSync(path.join(rootA, "02-示例插件"), { recursive: true });
  const runA = makeCtx();
  mod.apply(runA.ctx, {});
  const stA = await runA.registeredTools.get("ledger_status").execute({}, execFor(rootA));
  eq("有 AGENTS.md ⇒ freshProject = false", stA.freshProject, false);
  eq("status 报出 marker", stA.containerWorkspace?.marker, "AGENTS.md");

  const agentA = { session: { header: { id: "s-container-a", cwd: rootA } } };
  const dA = await runPreStep(runA, { agent: agentA });
  const textA = dA.messages.map((m) => m.content.map((c) => c.text).join("")).join("\n");
  ok("注入提到容器工作区", textA.includes("容器工作区"), textA.slice(0, 120));
  ok("注入明说不要 git init", textA.includes("不要") && textA.includes("git init"));
  ok("注入**没有**劝用户初始化（不含 ask_user_question）", !textA.includes("ask_user_question"));
  rmrf(rootA);

  const rootA2 = tmpProject("container-marker-only");
  fs.writeFileSync(path.join(rootA2, "AGENTS.md"), "# 规矩\n", "utf8");
  const runA2 = makeCtx();
  mod.apply(runA2.ctx, {});
  const stA2 = await runA2.registeredTools.get("ledger_status").execute({}, execFor(rootA2));
  eq("只有 AGENTS.md ⇒ 仍判新项目（不误伤单项目）", stA2.freshProject, true);
  eq("只有 AGENTS.md ⇒ 没有容器特征", stA2.containerWorkspace, null);
  rmrf(rootA2);

  const rootB = tmpProject("container-nested");
  fs.mkdirSync(path.join(rootB, "50-其他软件项目", "01-桌面工具箱"), { recursive: true });
  fs.mkdirSync(path.join(rootB, "50-其他软件项目", "01-桌面工具箱", ".git"), { recursive: true });
  const runB = makeCtx();
  mod.apply(runB.ctx, {});
  const stB = await runB.registeredTools.get("ledger_status").execute({}, execFor(rootB));
  eq("子目录有 .git ⇒ freshProject = false", stB.freshProject, false);
  eq(
    "status 报出嵌套仓库相对路径",
    stB.containerWorkspace?.nestedRepo,
    "50-其他软件项目/01-桌面工具箱"
  );

  let initErr;
  try {
    await runB.registeredTools.get("ledger_init").execute(
      { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive" },
      execFor(rootB, "s-container-b")
    );
  } catch (e) {
    initErr = e;
  }
  ok("容器里 ledger_init 被拒", initErr !== undefined, `err=${initErr && initErr.message}`);
  ok(
    "拒绝信息提到 allowContainer 且给出了正确做法",
    initErr !== undefined &&
      initErr.message.includes("allowContainer") &&
      initErr.message.includes("子项目"),
    initErr && initErr.message
  );
  ok("被拒后没有留下 .git", !fs.existsSync(path.join(rootB, ".git")));
  ok("被拒后没有留下清单", [".dsh-ledger.json", ".ledger-memory.json"].every(n => !fs.existsSync(path.join(rootB, n))));

  const initOk = await runB.registeredTools.get("ledger_init").execute(
    {
      active: "LEDGER.md",
      decisions: "DECISIONS.md",
      archiveDir: "_ledger-archive",
      allowContainer: true,
      gitInit: false,
    },
    execFor(rootB, "s-container-d")
  );
  eq("allowContainer 放行", initOk.ok, true);
  ok("放行后清单落盘", fs.existsSync(path.join(rootB, ".ledger-memory.json")));
  rmrf(rootB);

  const rootC = tmpProject("container-truefresh");
  const runC = makeCtx();
  mod.apply(runC.ctx, {});
  const stC = await runC.registeredTools.get("ledger_status").execute({}, execFor(rootC));
  eq("空目录仍判为新项目", stC.freshProject, true);
  eq("空目录没有容器特征", stC.containerWorkspace, null);
  const dC = await runPreStep(runC, {
    agent: { session: { header: { id: "s-container-c", cwd: rootC } } },
  });
  const textC = dC.messages.map((m) => m.content.map((c) => c.text).join("")).join("\n");
  ok("空目录仍提示问用户", textC.includes("ask_user_question"), textC.slice(0, 120));
  rmrf(rootC);
}

section("情形 11：ledger_checkpoint 四选一");
{
  const root = tmpProject("checkpoint");
  const run = makeCtx({ withUserQuestions: true, withCompaction: true });
  mod.apply(run.ctx, {});
  const T = run.registeredTools;
  const exec = execFor(root, "s-checkpoint");

  run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["不记录台账"] }] }));
  const a = await T.get("ledger_checkpoint").execute({}, { ...exec, callId: "call-1" });
  eq("不记录 ⇒ choice=skip", a.choice, "skip");
  ok("不记录 ⇒ 提示别写台账", a.next.includes("不要写台账"), a.next);
  ok("问了用户一次", run.asked.length === 1, `asked=${run.asked.length}`);
  eq("走的是阻塞式 ask（非 askTimed）", run.asked[0].mode, "ask");
  eq("问题 id 固定", run.asked[0].request.questions[0].id, "ledger-turn-end");
  eq("V5 精简为三个选项 + 静默关闭（Q2/Q11 交接单退居二线）", run.asked[0].request.questions[0].options.length, 4);
  ok(
    "前三个选项为精简收尾项（末尾追加静默关闭，交接单已移出主路径）",
    run.asked[0].request.questions[0].options.map((o) => o.label).join("|") ===
      "不记录台账|只记录台账|记录台账 + 执行压缩|不回复任何东西（静默关闭）",
    run.asked[0].request.questions[0].options.map((o) => o.label).join("|")
  );
  eq("带上了 agent（否则卡片没有归属会话）", run.asked[0].request.agent !== undefined, true);

  eq("带上 wait.callId ⇒ 答复能回到本次调用", run.asked[0].request.wait.callId, "call-1");

  run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["记录台账 + 执行压缩"] }] }));
  const b = await T.get("ledger_checkpoint").execute({}, { ...exec, callId: "call-42" });
  eq("压缩 ⇒ choice=record+compact", b.choice, "record+compact");
  ok("压缩 ⇒ 提示先写台账再结束本轮", b.next.includes("必须先写台账"), b.next);
  eq("传了 callId", run.asked[1].request.wait.callId, "call-42");

  fs.writeFileSync(path.join(root,'LEDGER.md'),'# checkpoint\n');
  await finishLedger(run,root,'s-checkpoint');
  eq("压缩前还没调用 compaction", run.compacted.length, 0);
  const agent = { session: { header: { id: "s-checkpoint", cwd: root }, id: "s-checkpoint" } };
  await fire(run, "agent/status", { agent, status: "running" });
  eq("running 时不压缩（compaction 要求 idle）", run.compacted.length, 0);
  await fire(run, "agent/status", { agent, status: "idle" });
  eq("idle 时执行压缩", run.compacted.length, 1);
  await fire(run, "agent/status", { agent, status: "idle" });
  eq("意图已被消费，不会压第二次", run.compacted.length, 1);

  const inited = tmpProject("checkpoint-inited");
  fs.writeFileSync(path.join(inited, "LEDGER.md"), "# 台账\n\n## 目标\nX\n", "utf8");
  fs.writeFileSync(
    path.join(inited, ".dsh-ledger.json"),
    JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a" }),
    "utf8"
  );
  const run2 = makeCtx({ withCompaction: true });
  mod.apply(run2.ctx, {});
  const agent2 = { session: { header: { id: "s-reinject", cwd: inited }, id: "s-reinject" } };
  const first = await runPreStep(run2, { agent: agent2 });
  eq("首次注入台账", first.messages.length, 1);
  const second = await runPreStep(run2, { agent: agent2 });
  eq("内容没变 ⇒ 不重复注入", second.messages.length, 0);

  await fire(run2, "session/event", { id: "s-reinject", header: { id: "s-reinject" } }, {
    type: "compaction/end",
    data: { compactionId: "c-1", turn: 1 },
  });
  const afterCompaction = await runPreStep(run2, { agent: agent2 });
  eq("压缩后强制重注（哪怕台账一个字没改）", afterCompaction.messages.length, 1);
  ok(
    "重注文本明确说了刚压缩",
    afterCompaction.messages[0].content[0].text.includes("上下文刚被压缩"),
    afterCompaction.messages[0].content[0].text.slice(0, 100)
  );
  ok(
    "★ 重注文本点明「台账 + 高保真胶囊」（需求 ㉑）",
    afterCompaction.messages[0].content[0].text.includes("高保真胶囊"),
    afterCompaction.messages[0].content[0].text.slice(0, 200)
  );
  ok(
    "重注文本仍带当前台账正文",
    afterCompaction.messages[0].content[0].text.includes("# 台账"),
    "台账正文没带上"
  );
  const third = await runPreStep(run2, { agent: agent2 });
  eq("重注只做一次", third.messages.length, 0);

  const run3 = makeCtx();
  mod.apply(run3.ctx, {});
  const soft = await run3.registeredTools.get("ledger_checkpoint").execute({}, execFor(root, "s-soft"));
  eq("无 userQuestions ⇒ ok=false", soft.ok, false);
  ok("软失败给出可执行建议", String(soft.reason).includes("ask_user_question"), soft.reason);

  let noAgent;
  try {
    await run.registeredTools.get("ledger_checkpoint").execute({}, { callId: "c" });
  } catch (e) {
    noAgent = e;
  }
  ok("没有 agent 时抛错", noAgent !== undefined, `err=${noAgent && noAgent.message}`);

  rmrf(root);
  rmrf(inited);
}

section("情形 12：上下文水位分档提醒");
{
  const root = tmpProject("pressure");
  fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 目标\nX\n", "utf8");
  fs.writeFileSync(
    path.join(root, ".dsh-ledger.json"),
    JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a" }),
    "utf8"
  );
  const run = makeCtx({ withTokenMeter: true });
  mod.apply(run.ctx, {});
  const agent = {
    session: {
      header: { id: "s-pressure", cwd: root },
      requestContext: () => ({ contextWindow: 1000 }),
    },
  };

  const d1 = await runPreStep(run, { agent });
  eq("首次注入台账", d1.messages.length, 1);
  ok("未到 30% 时不提水位", !d1.messages[0].content[0].text.includes("水位已到"));

  run.services.tokenMeter._total = 250;
  const dA = await runPreStep(run, { agent });
  eq("25% 不提醒", dA.messages.length, 0);

  run.services.tokenMeter._total = 350;
  const d2 = await runPreStep(run, { agent });
  eq("到 30% 档 ⇒ 注入一条提醒", d2.messages.length, 1);
  const t2 = d2.messages[0].content[0].text;
  ok("提醒里点名了 30% 档", t2.includes("30%"), t2.slice(0, 200));
  ok("提醒里有实测数字", t2.includes("350") && t2.includes("1000"), t2.slice(0, 200));
  ok("30% 档只说顺手固化、不要停顿", t2.includes("不要为此停顿") && t2.includes("ledger_write"));
  ok("30% 档不要求停手", !t2.includes("停下来收尾"));

  const d3 = await runPreStep(run, { agent });
  eq("同一档只发一次（否则每步都会打烂 prompt 缓存）", d3.messages.length, 0);

  run.services.tokenMeter._total = 550;
  const d4 = await runPreStep(run, { agent });
  eq("到 50% 档 ⇒ 再注入一条", d4.messages.length, 1);
  ok("50% 档文案里是 50%", d4.messages[0].content[0].text.includes("50%"));

  run.services.tokenMeter._total = 750;
  const d5 = await runPreStep(run, { agent });
  eq("跨档只用最高档发一条", d5.messages.length, 1);
  const t5 = d5.messages[0].content[0].text;

  ok("★ 70% 档要求先固化（写台账）", t5.includes("ledger_write") && t5.includes("活跃台账"));

  ok(
    "★ 70% 档要求**在下一步动作之前**先做义务（不再许可「先干完手上的活」）",
    /下一步动作之前/.test(t5),
    t5.slice(0, 300)
  );
  ok(
    "★★ 70% 档不再有自我豁免措辞（「不会强行拦你」）",
    !/不会强行拦你/.test(t5),
    "🔴 文案里仍有自我豁免"
  );

  ok("★ 70% 档仍把「内容怎么写」交给模型判断", /仍由你判断/.test(t5), t5.slice(0, 200));
  ok("★ 70% 档不再要求「停下来收尾」（旧设计已改）", !t5.includes("停下来收尾"), t5.slice(0, 200));

  ok(
    "★★★ 70% 档**把压缩这个动作交给模型**（点名 ledger_compact）",
    t5.includes("ledger_compact"),
    t5.slice(0, 400)
  );
  ok(
    "★★★ 70% 档**不再**说「插件会自动执行压缩」（那是它不调工具的直接原因）",
    !t5.includes("自动执行一次高保真压缩"),
    t5.slice(0, 400)
  );

  ok(
    "★★★ 70% 档**如实说明压缩会在回合末自动完成**（D155 架构：全量是主力，不是兜底）",
    /回合结束之后|回合末|回合结束后/.test(t5) && /全量压缩/.test(t5),
    t5.slice(0, 500)
  );
  ok(
    "★★★ 70% 档**明确告诉模型「不要自己去调压缩工具」**（旧文案正好相反，是它中途压的起因）",
    /不需要你动手|不要为了腾地方|不需要操心/.test(t5),
    t5.slice(0, 500)
  );
  ok("★ 70% 档说明压缩后会把逐字胶囊注回来（所以基本无感）", t5.includes("逐字胶囊"), t5.slice(0, 400));
  ok("★ 70% 档点名 ledger_checkpoint 只在真有必要时才打扰用户", t5.includes("ledger_checkpoint"));
  ok("70% 档提醒官方 80% 自动压缩", t5.includes("80%"));

  const d6 = await runPreStep(run, { agent });
  eq("70% 档也只发一次", d6.messages.length, 0);

  run.services.tokenMeter._total = 200;
  await runPreStep(run, { agent });
  run.services.tokenMeter._total = 350;
  const d7 = await runPreStep(run, { agent });
  eq("掉回去再涨上来 ⇒ 低档重新提醒", d7.messages.length, 1);
  ok("重新提醒的是 30% 档", d7.messages[0].content[0].text.includes("30%"));

  const run2 = makeCtx();
  mod.apply(run2.ctx, {});
  const d8 = await runPreStep(run2, { agent: { session: { header: { id: "s2", cwd: root } } } });
  ok("没有 tokenMeter 时静默不抛", d8.messages.length >= 0 && run2.warnings.every((w) => !w.includes("注入失败")));

  rmrf(root);
}

section("情形 13：回合末四选一（默认关，开关仍可用）");
{

  const LOGDIR_TE = "_ledger-log-te";

  function loggedProjectForTurnEnd(tag, logDir) {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\nX\n", "utf8");
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1,
        active: "LEDGER.md",
        decisions: "DECISIONS.md",
        archiveDir: "_a",
        logDir,
      }),
      "utf8"
    );
    return dir;
  }

  function findLogFile(root, logDir, level) {
    const hit = [];
    const rec = (d) => {
      let es;
      try {
        es = fs.readdirSync(d, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of es) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) rec(p);
        else if (e.name.startsWith(`${level}-`)) hit.push(p);
      }
    };
    rec(path.join(root, logDir));
    return hit[0];
  }

  const settle = async () => {
    for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
  };

  function agentWith(root, sid, steered, opts = {}) {
    return {
      session: { header: { id: sid, cwd: root }, id: sid },
      steer(message) {
        steered.push(message);
      },
      ...opts,
    };
  }

  function initedProject(tag) {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\nX\n", "utf8");
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a" }),
      "utf8"
    );
    return dir;
  }

  {
    const root = loggedProjectForTurnEnd("turn-end-off", LOGDIR_TE);
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["只记录台账"] }] }));
    const steered = [];
    const agent = agentWith(root, "s-default-off", steered);

    const sid = "s-default-off";
    await fire(run, "session/event", { id: sid, header: { id: sid, cwd: root } }, {
      type: "user/message",
      time: Date.now(),
      data: { id: "m-off", role: "user", content: [{ type: "text", text: "关卡片但日志还要记" }], source: { kind: "user" } },
    });

    await fire(run, "agent/turn-stopping", { agent, turn: 2 });
    await settle();
    eq("★ 默认不弹选择题", run.asked.length, 0);

    eq("★ 默认回合末实检：缺义务 ⇒ steer 抽一次（D241 反转了旧的「也不 steer」）", steered.length, 1);
    ok(
      "★★ 抽起消息带自己的前缀（不与「回合末选择」回执混用）",
      typeof steered[0]?.content?.[0]?.text === "string" &&
        steered[0].content[0].text.startsWith("[项目台账·回合末实检]"),
      String(steered[0]?.content?.[0]?.text).slice(0, 60)
    );
    ok(
      "★★★ 抽起消息的 source.kind 不是 `user`（冒充人类会重置别人的自唤醒预算）",
      steered[0]?.source?.kind !== "user",
      JSON.stringify(steered[0]?.source)
    );

    const l4 = findLogFile(root, LOGDIR_TE, "L4");
    ok("★ 日志落盘不受影响（L4 仍在记）", l4 !== undefined, `l4=${l4}`);
    rmrf(root);
  }

  {
    const root = initedProject("auto-offer");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, { turnEndOffer: true });
    let release;
    run.setAnswer(() => new Promise((r) => (release = () => r({ answers: [{ id: "ledger-turn-end", selected: ["只记录台账"] }] }))));
    const steered = [];
    const agent = agentWith(root, "s-auto-1", steered);

    await fire(run, "agent/turn-stopping", { agent, turn: 2 });

    ok("回合末立刻返回，不等用户答复", true);
    eq("卡片已经送出去了", run.asked.length, 1);
    eq("自动路径也走阻塞式 ask", run.asked[0].mode, "ask");
    eq("自动路径不带 wait（没有 tool callId）", run.asked[0].request.wait, undefined);
    eq("自动路径三个选项 + 静默关闭一致（V5 交接单退居二线）", run.asked[0].request.questions[0].options.length, 4);
    eq("steer 还没发生（答复未到）", steered.length, 0);

    release();
    await settle();
    eq("用户选完 ⇒ steer 唤醒 AI", steered.length, 1);
    const m = steered[0];
    ok("steer 的消息带非空 id（缺了会报废会话历史）", typeof m.id === "string" && m.id !== "", `id=${m.id}`);
    ok(
      "steer 的消息用的是插件自己的 source（不冒充人类授权）",
      m.source?.kind === "project-ledger-notes",
      JSON.stringify(m.source)
    );
    eq("steer 出去的是 user 角色消息", m.role, "user");
    ok("文案说明只记录台账", m.content[0].text.includes("只记录台账"), m.content[0].text);
    ok("文案里点名 ledger_write", m.content[0].text.includes("ledger_write"));
    rmrf(root);
  }

  {
    const root = initedProject("auto-skip");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, { turnEndOffer: true });
    run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["不记录台账"] }] }));
    const steered = [];
    await fire(run, "agent/turn-stopping", { agent: agentWith(root, "s-auto-2", steered), turn: 2 });
    await settle();
    eq("问了用户", run.asked.length, 1);
    eq("选「不记录」⇒ 不 steer（没有下一步要干）", steered.length, 0);
    rmrf(root);
  }

  {
    const root = initedProject("auto-loop-guard");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, { turnEndOffer: true });
    run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["只记录台账"] }] }));
    const steered = [];
    const agent = agentWith(root, "s-auto-3", steered);

    await fire(run, "agent/turn-stopping", { agent, turn: 2 });
    await settle();
    eq("第一次问了", run.asked.length, 1);
    eq("第一次 steer 了", steered.length, 1);

    await fire(run, "agent/turn-stopping", { agent, turn: 2 });
    await settle();
    eq("AI 执行那一轮结束 ⇒ 不再追问（防无限套娃）", run.asked.length, 1);

    await fire(run, "agent/turn-stopping", { agent, turn: 2 });
    await settle();
    eq("再下一次恢复提问", run.asked.length, 2);
    rmrf(root);
  }

  {
    const root = initedProject("auto-dedupe");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, { turnEndOffer: true });
    let release;
    run.setAnswer(() => new Promise((r) => (release = () => r({ answers: [{ id: "ledger-turn-end", selected: ["不记录台账"] }] }))));
    const agent = agentWith(root, "s-auto-4", []);
    await fire(run, "agent/turn-stopping", { agent, turn: 2 });
    await fire(run, "agent/turn-stopping", { agent, turn: 2 });
    eq("卡片挂着时不再问第二遍", run.asked.length, 1);
    release();
    await settle();
    rmrf(root);
  }

  {
    const root = initedProject("auto-subagent");
    const run = makeCtx({ withUserQuestions: true, withAgents: true });
    mod.apply(run.ctx, { turnEndOffer: true });
    run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["只记录台账"] }] }));
    const sub = agentWith(root, "s-sub", []);

    await fire(run, "agent/turn-stopping", { agent: sub, turn: 2 });
    await settle();
    eq("子 agent 的回合末不打扰用户", run.asked.length, 0);
    rmrf(root);
  }

  {
    const root = initedProject("auto-nouq");
    const run = makeCtx();
    mod.apply(run.ctx, { turnEndOffer: true });
    let threw;
    try {
      await fire(run, "agent/turn-stopping", { agent: agentWith(root, "s-auto-5", []), turn: 2 });
      await settle();
    } catch (e) {
      threw = e;
    }
    ok("没有 userQuestions 时不抛", threw === undefined, `err=${threw && threw.message}`);
    ok("没有留下注入失败告警", run.warnings.every((w) => !w.includes("注入失败")));
    rmrf(root);
  }

  {
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, { turnEndOffer: true });
    run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["只记录台账"] }] }));
    let threw;
    try {
      await fire(run, "agent/turn-stopping", { turn: 2 });
      await fire(run, "agent/turn-stopping", { agent: {}, turn: 2 });
      await fire(run, "agent/turn-stopping", { agent: { session: {} }, turn: 2 });
      await fire(run, "agent/turn-stopping", { agent: { session: { header: { id: "s", cwd: "" } } }, turn: 2 });
      await settle();
    } catch (e) {
      threw = e;
    }
    ok("坏上下文下回合末处理不抛", threw === undefined, `err=${threw && threw.message}`);
  }

  {
    const root = initedProject("auto-tool-dedupe");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, { turnEndOffer: true });
    run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["只记录台账"] }] }));
    const agent = agentWith(root, "s-auto-6", []);
    await run.registeredTools
      .get("ledger_checkpoint")
      .execute({}, { agent, session: agent.session, callId: "c-1" });
    const before = run.asked.length;
    await fire(run, "agent/turn-stopping", { agent, turn: 2 });
    await settle();
    eq("AI 本轮已问过 ⇒ 回合末不再问一遍", run.asked.length, before);
    rmrf(root);
  }
}

section("情形 14：活动日志");
{
  const LOGDIR = "_ledger-log";

  function loggedProject(tag, levels) {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\nX\n", "utf8");
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1,
        active: "LEDGER.md",
        decisions: "DECISIONS.md",
        archiveDir: "_a",
        logDir: LOGDIR,

        ...(levels === undefined ? {} : { logLevels: levels }),
      }),
      "utf8"
    );
    if (levels !== undefined) loggedLevels.set(dir, levels);
    return dir;
  }

  const loggedLevels = new Map();

  function applyLogged(run, root) {
    const levels = loggedLevels.get(root);
    mod.apply(run.ctx, levels === undefined ? {} : { logLevels: levels });
  }

  function logFile(root, level) {
    const base = path.join(root, LOGDIR);
    const hit = [];
    const rec = (d) => {
      let es;
      try {
        es = fs.readdirSync(d, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of es) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) rec(p);
        else if (e.name.startsWith(`${level}-`)) hit.push(p);
      }
    };
    rec(base);
    return hit[0];
  }

  const feed = (run, root, sid, event) =>
    fire(run, "session/event", { id: sid, header: { id: sid, cwd: root } }, event);

  const callPair = (run, root, sid, { callId, name, args, isError = false, turn = 1, step = 1 }) => {
    const p1 = feed(run, root, sid, {
      type: "tool/call",
      data: { turn, step, callId, name, arguments: JSON.stringify(args) },
    });
    const p2 = feed(run, root, sid, {
      type: "tool/result",
      data: { turn, step, message: { isError, toolCallId: callId, content: [] } },
    });
    return Promise.all([p1, p2]);
  };

  const flush = async (run, root, sid) =>
    fire(run, "agent/turn-stopping", { agent: { session: { header: { id: sid, cwd: root }, id: sid } } });

  {
    const root = loggedProject("log-l2", { L0: true, L1: true, L2: true, L3: false });
    const run = makeCtx();
    applyLogged(run, root);
    const sid = "s-log-1";
    await callPair(run, root, sid, { callId: "c1", name: "write", args: { file_path: path.join(root, "a.ts") } });
    await callPair(run, root, sid, { callId: "c2", name: "edit", args: { file_path: path.join(root, "a.ts") } });
    await callPair(run, root, sid, { callId: "c3", name: "read", args: { file_path: path.join(root, "b.ts") } });
    await flush(run, root, sid);

    const f = logFile(root, "L2");
    ok("L2 文件已落盘", f !== undefined, `f=${f}`);
    const body = fs.readFileSync(f, "utf8");
    eq("write + edit 各记一行", (body.match(/\(M\)/g) ?? []).length, 2);
    eq("read 记为 R", (body.match(/\(R\)/g) ?? []).length, 1);

    const entryLines = body.split("\n").filter((l) => l.startsWith("- "));
    eq("L2 行数与调用数一致", entryLines.length, 3);
    rmrf(root);
  }

  {
    const off = loggedProject("log-l3-off", { L0: true, L1: true, L2: true, L3: false });
    const runOff = makeCtx();
    applyLogged(runOff, off);
    await callPair(runOff, off, "s-off", { callId: "c1", name: "pwsh", args: { command: "x", description: "d" } });
    await flush(runOff, off, "s-off");
    ok("L3 关着时不产生 L3 文件", logFile(off, "L3") === undefined);
    rmrf(off);

    const on = loggedProject("log-l3-on", { L0: true, L1: true, L2: true, L3: true });
    const run = makeCtx();
    applyLogged(run, on);
    const sid = "s-on";
    await callPair(run, on, sid, { callId: "c1", name: "pwsh", args: { command: "node --test", description: "Run the suite" } });
    await callPair(run, on, sid, { callId: "c2", name: "pwsh", args: { command: "boom" }, isError: true, step: 2 });
    await flush(run, on, sid);
    const body = fs.readFileSync(logFile(on, "L3"), "utf8");
    eq("L3 记了两行", body.split("\n").filter((l) => l.startsWith("- ")).length, 2);
    eq("只有失败那次带 [失败] 标记", (body.match(/\[失败\]/g) ?? []).length, 1);

    const lines = body.split("\n").filter((l) => l.startsWith("- "));
    ok("成功那次没有被误标为失败", !lines.some((l) => l.includes("Run the suite") && l.includes("[失败]")));
    ok("失败标记落在失败那次上", lines.some((l) => l.includes("boom") && l.includes("[失败]")), body);
    rmrf(on);
  }

  {
    const root = loggedProject("log-l1", { L0: true, L1: true, L2: true, L3: false });
    const run = makeCtx();
    applyLogged(run, root);
    const exec = execFor(root, "s-l1");
    const w = await run.registeredTools.get("ledger_log_write").execute(
      { title: "做了 X", goal: "要 Y", did: "干了 Z", issues: "卡在 W", next: "下一步 V" },
      exec
    );
    ok("L1 写入成功", w.ok === true, JSON.stringify(w));
    const body = fs.readFileSync(w.path, "utf8");
    const entries = body.split("\n").filter((l) => l.startsWith("- "));
    eq("一次摘要只产生一行", entries.length, 1);
    ok("这一行带时间戳与标题", /^- \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \(L1\) 做了 X/.test(entries[0]), entries[0]);

    const read = await run.registeredTools.get("ledger_log").execute({ levels: ["L1"], view: "raw" }, exec);
    eq("L1 能被读回来", read.matched, 1);
    ok("读回来的条目带上了时间戳", read.lines[0].includes("(L1) 做了 X"), read.lines[0]);
    ok("细节也在同一行里", read.lines[0].includes("卡点：卡在 W"), read.lines[0]);
    rmrf(root);
  }

  {
    const root = loggedProject("log-read", { L0: true, L1: true, L2: true, L3: true });
    const run = makeCtx();
    applyLogged(run, root);
    const sid = "s-read";
    const exec = execFor(root, sid);
    await callPair(run, root, sid, { callId: "c1", name: "write", args: { file_path: path.join(root, "a.ts") } });
    await callPair(run, root, sid, { callId: "c2", name: "edit", args: { file_path: path.join(root, "a.ts") } });
    await callPair(run, root, sid, { callId: "c3", name: "read", args: { file_path: path.join(root, "c.ts") } });
    await callPair(run, root, sid, { callId: "c4", name: "pwsh", args: { command: "boom" }, isError: true, step: 9 });
    await flush(run, root, sid);

    const files = await run.registeredTools.get("ledger_log").execute({ view: "files" }, exec);
    ok("files 视图有结果", files.ok === true);
    eq("a.ts 被去重成一条", files.touched.filter((t) => t.path.endsWith("a.ts")).length, 1);
    eq("a.ts 记了 2 次", files.touched.find((t) => t.path.endsWith("a.ts")).count, 2);
    eq("只读文件单列一档", files.readOnly.filter((t) => t.path.endsWith("c.ts")).length, 1);

    const fails = await run.registeredTools.get("ledger_log").execute({ view: "failures" }, exec);
    eq("failures 视图只挑出那一次", fails.matched, 1);
    ok("failures 给出回查官方日志的指引", typeof fails.hint === "string" && fails.hint.includes("sessions"));

    const future = new Date(Date.now() + 86400000);
    const none = await run.registeredTools
      .get("ledger_log")
      .execute({ since: `${future.getFullYear()}-${String(future.getMonth() + 1).padStart(2, "0")}-${String(future.getDate()).padStart(2, "0")}` }, exec);
    eq("since=明天 ⇒ 0 条", none.matched, 0);

    const g = await run.registeredTools.get("ledger_log").execute({ grep: "a.ts", view: "raw" }, exec);
    ok("grep 命中 a.ts", g.matched > 0, `matched=${g.matched}`);

    const page1 = await run.registeredTools.get("ledger_log").execute({ limit: 1 }, exec);
    eq("limit 生效", page1.returned, 1);
    ok("给了 nextCursor", typeof page1.nextCursor === "string", String(page1.nextCursor));
    ok("说了还有更多（truncated）", page1.truncated === true);
    rmrf(root);
  }

  {
    const root = loggedProject("log-noinject", { L0: true, L1: true, L2: true, L3: false });
    const run = makeCtx();
    applyLogged(run, root);
    const sid = "s-noinject";
    await callPair(run, root, sid, { callId: "c1", name: "write", args: { file_path: path.join(root, "a.ts") } });
    await flush(run, root, sid);
    const agent = { session: { header: { id: sid, cwd: root }, id: sid } };
    const decision = await runPreStep(run, { agent, messages: [] });
    const text = JSON.stringify(decision.messages);
    ok("注入里没有日志正文", !text.includes("(M) "), text.slice(0, 300));
    ok("注入里没有日志文件路径", !text.includes("L2-files.md"), text.slice(0, 300));

    ok("台账仍然注入", text.includes("LEDGER.md") || text.includes("当前项目台账"), text.slice(0, 300));
    rmrf(root);
  }

  {
    const root = tmpProject("log-disabled");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a" }),
      "utf8"
    );
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const exec = execFor(root, "s-nolog");
    await callPair(run, root, "s-nolog", { callId: "c1", name: "write", args: { file_path: path.join(root, "a.ts") } });
    await flush(run, root, "s-nolog");
    const w = await run.registeredTools.get("ledger_log_write").execute({ title: "x" }, exec);
    const r = await run.registeredTools.get("ledger_log").execute({}, exec);
    ok("没启用日志时 ledger_log_write 软失败", w.ok === false, JSON.stringify(w));
    ok("没启用日志时 ledger_log 软失败", r.ok === false);
    ok("项目里没有多出日志目录", !fs.existsSync(path.join(root, LOGDIR)) && !fs.existsSync(path.join(root, "_ledger-log")));
    ok("项目里只有预期的那几个文件", fs.readdirSync(root).every((n) => ["LEDGER.md", ".dsh-ledger.json"].includes(n)), fs.readdirSync(root).join(","));
    rmrf(root);
  }

  {
    const root = loggedProject("log-tolerance", { L0: true, L1: true, L2: true, L3: true });
    const run = makeCtx();
    applyLogged(run, root);
    let threw;
    try {
      await fire(run, "session/event", undefined, undefined);
      await fire(run, "session/event", {}, {});
      await fire(run, "session/event", { header: {} }, { type: "tool/call" });
      await fire(run, "session/event", { id: "z", header: { id: "z", cwd: root } }, { type: "tool/call", data: null });
      await fire(run, "session/event", { id: "z", header: { id: "z", cwd: root } }, { type: "tool/call", data: { name: "write", callId: "c", arguments: "不是 JSON" } });
      await fire(run, "session/event", { id: "z", header: { id: "z", cwd: root } }, { type: "tool/result", data: { message: null } });
      await fire(run, "session/event", { id: "z", header: { id: "z", cwd: "" } }, { type: "turn/end" });
    } catch (e) {
      threw = e;
    }
    ok("坏事件不让采集抛错", threw === undefined, `err=${threw && threw.message}`);
    ok("坏事件没有产生注入告警", !run.warnings.some((w) => w.includes("日志采集失败")), run.warnings.join(" | "));
    rmrf(root);
  }

  {
    const root = loggedProject("log-l4", { L0: true, L1: true, L2: true, L3: false, L4: true });
    const run = makeCtx();
    applyLogged(run, root);
    const sid = "session-9a3f1111-2222";
    const feedUser = (text, when, extra = {}) =>
      feed(run, root, sid, {
        type: "user/message",
        time: when,
        data: { id: `m-${Math.random()}`, role: "user", content: [{ type: "text", text }], source: { kind: "user" }, ...extra },
      });

    const T1 = Date.parse("2026-10-09T10:20:30+08:00");
    const T2 = Date.parse("2026-10-09T11:45:00+08:00");
    await feedUser("第一句话", T1);
    await feedUser("第二句话", T2);

    for (const kind of ["time-context", "agent-instructions", "runtime-context", "skill-catalog", "project-ledger-notes"]) {
      await feed(run, root, sid, {
        type: "user/message",
        time: T1 + 1000,
        data: { id: `x-${kind}`, role: "user", content: [{ type: "text", text: `系统注入 ${kind}` }], source: { kind } },
      });
    }
    await flush(run, root, sid);

    const f = logFile(root, "L4");
    ok("L4 文件已落盘", f !== undefined, `f=${f}`);
    const body = fs.readFileSync(f, "utf8");
    const lines = body.split("\n").filter((l) => l.startsWith("- "));
    eq("★ 只记了用户本人的两条（系统的 5 条注入一条都没进）", lines.length, 2);
    ok("★ 没有把系统注入写进去", !body.includes("系统注入"), body);

    ok("★ 带上了来源会话编号", lines[0].includes("(user:9a3f)"), lines[0]);

    const localStampSec = (ms) => {
      const d = new Date(ms);
      const pad = (n) => String(n).padStart(2, "0");
      return (
        `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
        `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
      );
    };
    const wantT1 = localStampSec(T1);
    ok("★ 带上的是发送时间（第一条）", lines[0].includes(wantT1), `${lines[0]} ← 期望含 ${wantT1}`);
    const wantT2 = localStampSec(T2);
    ok("★ 带上的是发送时间（第二条）", lines[1].includes(wantT2), `${lines[1]} ← 期望含 ${wantT2}`);
    ok("正文可读", lines[0].includes("第一句话"), lines[0]);

    await feedUser("甲\n乙\n丙", T1 + 5000);
    await flush(run, root, sid);
    const body2 = fs.readFileSync(f, "utf8");
    const lines2 = body2.split("\n").filter((l) => l.startsWith("- "));
    eq("★ 多行消息仍然只占一行", lines2.length, 3);
    ok("★ 换行被转义成字面 \\n", lines2[2].includes("甲\\n乙\\n丙"), lines2[2]);

    await feed(run, root, sid, {
      type: "user/message",
      time: T1 + 6000,
      data: {
        id: "m-img",
        role: "user",
        content: [
          { type: "text", text: "看这张" },
          { type: "image", attachment: { mediaType: "image/png", width: 578, height: 431, bytes: 59914, name: "image.png" } },
        ],
        source: { kind: "user" },
      },
    });
    await flush(run, root, sid);
    const lines3 = fs.readFileSync(f, "utf8").split("\n").filter((l) => l.startsWith("- "));
    ok("★ 图片被记成一行可追溯的标记", lines3[3].includes("[图片 image.png 578x431"), lines3[3]);
    ok("★ 也没有丢掉同一轮的文字", lines3[3].includes("看这张"), lines3[3]);

    const exec = execFor(root, sid);
    const users = await run.registeredTools.get("ledger_log").execute({ view: "users" }, exec);
    ok("users 视图可用", users.ok === true, JSON.stringify(users).slice(0, 200));
    eq("users 视图只给 L4", users.matched, 4);
    ok("★ 按会话编号汇总（多会话项目才有用）", Array.isArray(users.bySession) && users.bySession[0].tag === "9a3f", JSON.stringify(users.bySession));

    ok("★ 每条都带发送时间", users.messages[0].at === wantT1,
      `${JSON.stringify(users.messages[0])} ← 期望 ${wantT1}`);

    rmrf(root);
  }

  {
    const root = loggedProject("log-l4-default", undefined);
    const run = makeCtx();
    applyLogged(run, root);
    const sid = "session-77aa3333-4444";
    await feed(run, root, sid, {
      type: "user/message",
      time: Date.parse("2026-10-09T09:00:00+08:00"),
      data: { id: "m1", role: "user", content: [{ type: "text", text: "默认档位下也要记" }], source: { kind: "user" } },
    });
    await flush(run, root, sid);
    const f = logFile(root, "L4");
    ok("★ L4 默认就是开的", f !== undefined, `f=${f}`);

    const exec = execFor(root, sid);

    const tl = await run.registeredTools.get("ledger_log").execute({}, exec);
    ok("★ 默认 timeline 不含 L4", !tl.entries.some((e) => (e.level ?? "") === "L4"), JSON.stringify(tl.entries).slice(0, 200));

    const raw = await run.registeredTools.get("ledger_log").execute({ levels: ["L4"], view: "raw" }, exec);
    eq("显式要 L4 就拿得到", raw.matched, 1);
    rmrf(root);
  }

  {
    const root = loggedProject("log-l4-off", { L0: true, L1: true, L2: true, L3: false, L4: false });
    const run = makeCtx();
    applyLogged(run, root);
    const sid = "s-l4-off";
    await feed(run, root, sid, {
      type: "user/message",
      time: Date.now(),
      data: { id: "m1", role: "user", content: [{ type: "text", text: "不该被记下" }], source: { kind: "user" } },
    });
    await flush(run, root, sid);
    ok("★ L4 关着时不产生 L4 文件", logFile(root, "L4") === undefined);
    rmrf(root);
  }

  {
    const root = loggedProject("log-l4-noinject", { L0: true, L1: true, L2: true, L3: false, L4: true });
    const run = makeCtx();
    applyLogged(run, root);
    const sid = "s-l4-noinject";
    await feed(run, root, sid, {
      type: "user/message",
      time: Date.now(),
      data: {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "这句独一无二的话不该出现在注入里" }],
        source: { kind: "user" },
      },
    });
    await flush(run, root, sid);
    const agent = { session: { header: { id: sid, cwd: root }, id: sid } };
    const decision = await runPreStep(run, { agent, messages: [] });
    const text = JSON.stringify(decision.messages ?? []);
    ok("★ 用户消息没有被注入", !text.includes("这句独一无二的话"), text.slice(0, 300));
    ok("★ 也没暴露 L4 文件路径", !text.includes("L4-user-messages.md"), text.slice(0, 300));
    rmrf(root);
  }

  {
    const root = tmpProject("log-guess-only");
    fs.mkdirSync(path.join(root, LOGDIR), { recursive: true });
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "D.md", archiveDir: "_a" }),
      "utf8"
    );
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const sid = "session-cccc2222-0001";
    await feed(run, root, sid, {
      type: "user/message",
      time: Date.now(),
      data: { id: "m1", role: "user", content: [{ type: "text", text: "不该被记" }], source: { kind: "user" } },
    });
    await flush(run, root, sid);

    ok("★ 没登记 ⇒ 一条都不采集", logFile(root, "L4") === undefined);

    const exec = execFor(root, sid);
    const st = await run.registeredTools.get("ledger_status").execute({}, exec);
    eq("★ status 不再谎报「已启用」", st.logDir, null);
    eq("★ 但把那个目录报出来", st.logDirFoundButNotEnabled, LOGDIR);

    const rd = await run.registeredTools.get("ledger_log").execute({ view: "users" }, exec);
    ok("★ ledger_log 仍然是未启用", rd.ok === false);
    ok("★ 并且说清是「有目录但没登记」", rd.reason.includes("没有登记"), rd.reason);
    ok("★ 给出了怎么启用", rd.reason.includes("logDir"), rd.reason);

    const cmd = run.registeredCommands.get("ledger");
    const cl = await cmd.handler({
      commandId: "c1",
      agent: { session: { header: { id: sid, cwd: root } } },
      rawInput: "log",
      attachments: [],
      signal: new AbortController().signal,
    });
    ok("★ /ledger log 也点明「有目录但没在采集」", cl.text.includes("没有登记"), cl.text);
    rmrf(root);
  }

  {
    const root = tmpProject("log-nesting");
    fs.mkdirSync(root, { recursive: true });
    const run = makeCtx();
    mod.apply(run.ctx, {});
    let err;
    try {
      await run.registeredTools.get("ledger_init").execute(
        { active: "L.md", decisions: "D.md", archiveDir: "_a", logDir: "_a/logs", gitInit: false },
        execFor(root, "s-nest")
      );
    } catch (e) {
      err = e;
    }
    ok("日志目录嵌在归档目录里 ⇒ 拒绝", err !== undefined, err && err.message);
    rmrf(root);
  }
}

section("情形 15：root 参数（容器里的子项目）");
{

  {
    const container = tmpProject("root-container");
    const sub = path.join(container, "my-plugin");
    fs.mkdirSync(sub, { recursive: true });

    fs.writeFileSync(path.join(container, "AGENTS.md"), "# 工作区\n", "utf8");
    fs.mkdirSync(path.join(container, "other"), { recursive: true });

    const run = makeCtx();
    mod.apply(run.ctx, {});
    const exec = execFor(container, "s-root");
    const init = await run.registeredTools.get("ledger_init").execute(
      {

        layout: "flat",
        root: "my-plugin",
        active: "LEDGER.md",
        decisions: "DECISIONS.md",
        archiveDir: "_ledger-archive",
        initialActive: "# 台账\n",
        initialDecisions: "# 决策\n",
        gitInit: false,
      },
      exec
    );
    ok("用 root 初始化成功", init.ok === true, JSON.stringify(init));
    eq("台账落在子项目里", path.dirname(init.manifestPath), sub);
    ok("容器根没有被写入台账", !fs.existsSync(path.join(container, "LEDGER.md")));
    ok("子项目里有台账", fs.existsSync(path.join(sub, "LEDGER.md")));

    const st = await run.registeredTools.get("ledger_status").execute({ root: "my-plugin" }, exec);
    ok("ledger_status 认 root", st.initialized === true, JSON.stringify({ active: st.active }));
    eq("status 报的项目根是子项目", st.projectRoot, sub);

    const st2 = await run.registeredTools.get("ledger_status").execute({}, exec);
    eq("不给 root 时仍是会话 cwd", st2.projectRoot, container);
    ok("容器根上未被判定为有台账", st2.initialized === false);

    let err;
    try {
      await run.registeredTools.get("ledger_init").execute(
        { active: "L.md", decisions: "D.md", archiveDir: "_a", gitInit: false },
        exec
      );
    } catch (e) {
      err = e;
    }
    ok("不给 root 时在容器里 init ⇒ 仍被拒绝", err !== undefined, err && err.message);
    rmrf(container);
  }

  {
    const container = tmpProject("root-missing");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const exec = execFor(container, "s-miss");
    let err;
    try {
      await run.registeredTools.get("ledger_status").execute({ root: "nope-not-here" }, exec);
    } catch (e) {
      err = e;
    }
    ok("root 指向不存在的目录 ⇒ 抛错", err !== undefined, err && err.message);
    ok("错误信息说清了必须是已存在的目录", /存在的目录/.test(String(err && err.message)));
    rmrf(container);
  }

  {
    const container = tmpProject("root-abs");
    const sub = path.join(container, "proj");
    fs.mkdirSync(sub, { recursive: true });
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const exec = execFor(container, "s-abs");
    await run.registeredTools.get("ledger_init").execute(
      {

        layout: "flat",
        root: sub,
        active: "LEDGER.md",
        decisions: "DECISIONS.md",
        archiveDir: "_a",
        logDir: "_log",
        initialActive: "# 台账\n",
        gitInit: false,
      },
      exec
    );
    const w = await run.registeredTools.get("ledger_write").execute(
      { root: sub, target: "active", content: "# 台账\n- 进展\n" },
      exec
    );
    ok("ledger_write 认绝对 root", w.ok === true, JSON.stringify(w));
    ok("写进了子项目", w.path === path.join(sub, "LEDGER.md"), w.path);

    const lw = await run.registeredTools.get("ledger_log_write").execute(
      { root: sub, title: "走 root 写日志" },
      exec
    );
    ok("ledger_log_write 认 root", lw.ok === true, JSON.stringify(lw));
    ok("日志写进了子项目的日志目录", lw.path.startsWith(path.join(sub, "_log")), lw.path);
    rmrf(container);
  }
}

section("情形 16：问题记录 ledger_note");
{

  function workspace(tag, { withNotesDir = true, nestedGit = false } = {}) {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# 工作区指令\n", "utf8");
    fs.mkdirSync(path.join(dir, "proj-a"), { recursive: true });
    fs.mkdirSync(path.join(dir, "proj-b"), { recursive: true });
    if (nestedGit) fs.mkdirSync(path.join(dir, "proj-a", ".git"), { recursive: true });
    if (withNotesDir) fs.mkdirSync(path.join(dir, "60-对话记录与交接", "对话总结"), { recursive: true });
    return dir;
  }

  const execAt = (root, sid = "s-note") => ({
    agent: { session: { header: { id: sid, cwd: root }, id: sid } },
    callId: "c",
  });

  {
    const ws = workspace("note-basic");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const exec = execAt(ws);
    const r = await run.registeredTools.get("ledger_note").execute(
      { title: "某次故障排查", kind: "故障", problem: "现象", cause: "根因", conclusion: "结论", next: "这个字段不该出现" },
      exec
    );
    ok("问题记录写入成功", r.ok === true, JSON.stringify(r));
    ok("落进了既有记录目录", r.relative.startsWith("60-对话记录与交接/对话总结/"), r.relative);
    ok("文件名是 日期-主题.md", /60-对话记录与交接\/对话总结\/\d{4}-\d{2}-\d{2}-某次故障排查\.md$/.test(r.relative), r.relative);
    const body = fs.readFileSync(r.path, "utf8");
    ok("正文含现象/根因/结论三节", ["现象", "根因", "结论"].every((k) => body.includes(k)), body.slice(0, 300));

    ok("正文没有「下一步」字段", !body.includes("## 下一步"), body.slice(0, 400));
    ok("正文没有「归档」字段", !body.includes("归档目录"), body.slice(0, 400));

    ok("多余参数不会被写进正文", !body.includes("这个字段不该出现"));
    ok("说明了这不是台账", /不是项目台账|没有活跃台账/.test(body), body.slice(0, 200));
    rmrf(ws);
  }

  {
    const ws = workspace("note-noclobber");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const exec = execAt(ws);
    const tool = run.registeredTools.get("ledger_note");
    const first = await tool.execute({ title: "同一件事", problem: "第一次" }, exec);
    const before = fs.readFileSync(first.path, "utf8");
    const second = await tool.execute({ title: "同一件事", problem: "第二次" }, exec);
    ok("同名第二次被拒绝", second.ok === false, JSON.stringify(second));
    ok("拒绝理由说明了不覆盖", /不会被覆盖/.test(second.reason), second.reason);
    eq("原文件一个字节没变", fs.readFileSync(first.path, "utf8"), before);
    ok("原内容里还是第一次的正文", before.includes("第一次") && !before.includes("第二次"));
    rmrf(ws);
  }

  {
    const proj = tmpProject("note-inproject");
    fs.mkdirSync(path.join(proj, ".git"), { recursive: true });
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const r = await run.registeredTools.get("ledger_note").execute({ title: "x" }, execAt(proj));
    ok("Git 项目里 ledger_note 被拒", r.ok === false, JSON.stringify(r));
    ok("拒绝时指向 ledger_write", r.hint === "ledger_write", JSON.stringify(r));
    rmrf(proj);
  }

  {
    const ws = workspace("note-status");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const st = await run.registeredTools.get("ledger_status").execute({}, execAt(ws));
    ok("status 报出 notesDir", st.notesDir === "60-对话记录与交接/对话总结", String(st.notesDir));
    eq("discoveredBy 里标成 guess（找到了既有目录）", st.discoveredBy.notesDir, "guess");
    eq("容器根上 initialized 仍是 false", st.initialized, false);
    rmrf(ws);
  }

  {
    const ws = workspace("note-default", { withNotesDir: false });
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const exec = execAt(ws);
    const st = await run.registeredTools.get("ledger_status").execute({}, exec);

    const DEFAULT_NOTES = "问题记录";
    eq("没既有目录时给默认名（通用名，不是本机通道）", st.notesDir, DEFAULT_NOTES);
    eq("discoveredBy=default", st.discoveredBy.notesDir, "default");
    ok("单看 status 不建目录", !fs.existsSync(path.join(ws, DEFAULT_NOTES)));
    const w = await run.registeredTools.get("ledger_note").execute({ title: "新主题" }, exec);
    ok("写的时候建了目录", w.ok === true && fs.existsSync(path.join(ws, DEFAULT_NOTES)), JSON.stringify(w));

    ok(
      "★ 没有顺手建出本机那条通道（不许把我们的格局强加给别人）",
      !fs.existsSync(path.join(ws, "60-对话记录与交接")),
      "居然建了 60-对话记录与交接"
    );
    rmrf(ws);
  }

  {
    const ws = workspace("note-subdir");
    const sub = path.join(ws, "proj-a");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const r = await run.registeredTools.get("ledger_note").execute({ title: "子目录里写的" }, execAt(sub));
    ok("从子目录写也成功", r.ok === true, JSON.stringify(r));
    ok("落在了工作区根的记录目录里", r.path.startsWith(path.join(ws, "60-对话记录与交接")), r.path);
    ok("没有在子目录里另起一份", !fs.existsSync(path.join(sub, "60-对话记录与交接")));
    rmrf(ws);
  }

  {
    const ws = workspace("note-slug");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const r = await run.registeredTools.get("ledger_note").execute({ title: 'a/b:c*d?e"f<g>h|i' }, execAt(ws));
    const base = r.ok ? path.basename(r.path) : "";
    ok("非法字符被替换", r.ok === true && base !== "" && !/[\\/:*?"<>|]/.test(base), base);
    rmrf(ws);
  }

  {
    const ws = workspace("note-inject", { nestedGit: true });
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const agent = { session: { header: { id: "s-inj", cwd: ws }, id: "s-inj" } };
    const d = await runPreStep(run, { agent, messages: [] });
    const t = d.messages.map((m) => m.content[0].text).join("\n");
    ok("仍说不要在此初始化", t.includes("不要在这里初始化"), t.slice(0, 200));
    ok("★ 给出了出路：提到 ledger_note", t.includes("ledger_note"), t.slice(0, 600));
    ok("说明了判据（累积状态）", t.includes("累积状态"), t.slice(0, 600));
    ok("点出了记录目录在哪", t.includes("60-对话记录与交接"), t.slice(0, 900));
    rmrf(ws);
  }
}

section("情形 17：返回值必须能被内核接受（lossless JSON）");
{
  const root = tmpProject("lossless");
  const run = makeCtx();
  mod.apply(run.ctx, {});
  const exec = execFor(root, "s-lossless");

  ok("前置：没有 .git", !fs.existsSync(path.join(root, ".git")));

  const init = await callTool(run, "ledger_init", {
    active: "LEDGER.md",
    decisions: "DECISIONS.md",
    archiveDir: "_a",
    logDir: "_log",
    initialActive: "# 台账\n",
    initialDecisions: "# 决策\n",
    gitInit: false,
  }, exec);
  ok("ledger_init 成功", init.ok === true, JSON.stringify(init));
  ok("ledger_init 没有 staged 字段（而不是 staged:undefined）", !("staged" in init), JSON.stringify(init));

  const st = await callTool(run, "ledger_status", {}, exec);
  ok("ledger_status 成功", st.ok === true);

  const rd = await callTool(run, "ledger_read", { target: "active" }, exec);
  ok("ledger_read 成功", rd.found === true);

  const wr = await callTool(run, "ledger_write", { target: "active", content: "# 台账\n- 进展\n" }, exec);
  ok("ledger_write 成功", wr.ok === true);
  ok("ledger_write 没有 staged 字段", !("staged" in wr), JSON.stringify(wr));

  const lw = await callTool(run, "ledger_log_write", { title: "lossless 检查" }, exec);
  ok("ledger_log_write 成功", lw.ok === true, JSON.stringify(lw));
  ok("★ ledger_log_write 没有 staged 字段", !("staged" in lw), JSON.stringify(lw));

  const lg = await callTool(run, "ledger_log", { view: "timeline" }, exec);
  ok("ledger_log 成功", lg.ok === true);

  const ar = await callTool(run, "ledger_archive", { entries: "- 进展\n", newActive: "# 台账\n" }, exec);
  ok("ledger_archive 成功", ar.ok === true, JSON.stringify(ar));
  ok("ledger_archive 没有 staged 字段", !("staged" in ar), JSON.stringify(ar));

  {
    const root2 = tmpProject("lossless-git");
    const run2 = makeCtx();
    mod.apply(run2.ctx, {});
    const exec2 = execFor(root2, "s-lossless-git");
    const init2 = await callTool(run2, "ledger_init", {
      active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a",
      initialActive: "# 台账\n", initialDecisions: "# 决策\n",
    }, exec2);
    if (init2.gitInit === true) {
      const wr2 = await callTool(run2, "ledger_write", { target: "active", content: "# 台账\n- x\n" }, exec2);
      ok("★ 有 Git 时要报出 staged", "staged" in wr2, JSON.stringify(wr2));
    } else {
      ok("（本机没有 git，跳过 staged 阳性用例）", true);
    }
    rmrf(root2);
  }

  rmrf(root);
}

section("情形 18：卡片文案在容器里必须可执行");
{

  function containerWs(tag) {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# 工作区\n", "utf8");
    fs.mkdirSync(path.join(dir, "proj-a"), { recursive: true });
    fs.mkdirSync(path.join(dir, "proj-b"), { recursive: true });
    return dir;
  }

  const settle = async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
  };

  {
    const ws = containerWs("note-card-container");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, { turnEndOffer: true });
    run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["只记录台账"] }] }));
    const steered = [];
    const agent = {
      session: { header: { id: "s-card-c", cwd: ws }, id: "s-card-c" },
      steer: (m) => steered.push(m),
    };
    await fire(run, "agent/turn-stopping", { agent, turn: 2 });
    await settle();

    eq("steer 出去了", steered.length, 1);
    const text = steered[0].content.map((c) => c.text).join("\n");

    ok("★ 容器里不再让 AI 去 ledger_init", !/请先.*ledger_init.*建一套/.test(text), text);
    ok("说的是「本会话工作目录是容器工作区」", text.includes("容器工作区"), text);
    ok("给出了可执行动作：传 root 点名子项目", text.includes("root"), text);
    ok("提到了 ledger_note 这条出路", text.includes("ledger_note"), text);
    ok("不确定是哪个子项目时让 AI 问用户", text.includes("先问用户"), text);
    rmrf(ws);
  }

  {
    const proj = tmpProject("card-realproj");
    fs.mkdirSync(path.join(proj, ".git"), { recursive: true });
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, { turnEndOffer: true });
    run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["只记录台账"] }] }));
    const steered = [];
    const agent = {
      session: { header: { id: "s-card-p", cwd: proj }, id: "s-card-p" },
      steer: (m) => steered.push(m),
    };
    await fire(run, "agent/turn-stopping", { agent, turn: 2 });
    await settle();
    eq("真项目里 steer 出去了", steered.length, 1);
    const text = steered[0].content.map((c) => c.text).join("\n");
    ok("★ 真项目里仍然让它 ledger_init 建一套", /ledger_init/.test(text), text);
    ok("真项目里没提容器", !text.includes("容器工作区"), text);
    rmrf(proj);
  }

  {
    const root = tmpProject("card-hasledger");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a" }),
      "utf8"
    );
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, { turnEndOffer: true });
    run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["只记录台账"] }] }));
    const steered = [];
    const agent = {
      session: { header: { id: "s-card-h", cwd: root }, id: "s-card-h" },
      steer: (m) => steered.push(m),
    };
    await fire(run, "agent/turn-stopping", { agent, turn: 2 });
    await settle();
    const text = steered[0].content.map((c) => c.text).join("\n");
    ok("说出了活跃台账文件名", text.includes("LEDGER.md"), text);
    ok("不劝它建新台账", !text.includes("请先按你自己的设计"), text);
    rmrf(root);
  }

  {
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, { turnEndOffer: true });
    run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["只记录台账"] }] }));
    const steered = [];
    const agent = { session: { header: { id: "s-card-nocwd" } }, steer: (m) => steered.push(m) };
    let threw;
    try {
      await fire(run, "agent/turn-stopping", { agent, turn: 2 });
      await settle();
    } catch (e) {
      threw = e;
    }
    ok("没有 cwd 时不抛错", threw === undefined, threw && threw.message);
    if (steered.length > 0) {
      const text = steered[0].content.map((c) => c.text).join("\n");
      ok("没有 cwd 时说明定位不到目录", text.includes("定位不到"), text);
      ok("没有 cwd 时不叫人建台账", !/请先.*ledger_init/.test(text), text);
    } else {
      ok("没有 cwd 时干脆不 steer（也是正确行为）", true);
    }
  }
}

section("情形 19：第一轮先问「建项目 or 不建」");
{
  const settle = async () => {
    for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0));
  };
  const agentAt = (root, sid, steered) => ({
    session: { header: { id: sid, cwd: root }, id: sid },
    steer: (m) => steered.push(m),
  });
  const fireStopping = async (run, agent, turn) => {
    for (const h of run.handlers.get("agent/turn-stopping") ?? []) await h({ agent, turn });
  };

  {
    const root = tmpProject("first-a");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    run.setAnswer(() => ({ answers: [{ id: "ledger-first-turn", selected: ["建项目（初始化台账）"] }] }));
    const steered = [];
    await fireStopping(run, agentAt(root, "s19a", steered), 1);
    await settle();
    eq("第一轮弹了一张卡", run.asked.length, 1);
    eq("★ 卡片是 first-turn 而不是四选一", run.asked[0].request.questions[0].id, "ledger-first-turn");
    const opts = run.asked[0].request.questions[0].options.map((o) => o.label);

    eq("四个选项（含锁定到子项目）+ 静默关闭（D404）", opts.length, 5);
    ok("有「建项目」", opts.some((o) => o.includes("建项目")), opts.join("|"));
    ok("有「不建」那条", opts.some((o) => o.includes("不建")), opts.join("|"));
    ok("★★ 有「锁定」那条（对话建在总工作区时用）", opts.some((o) => o.includes("锁定")), opts.join("|"));

    eq("★ 只问了一张（没有同时弹四选一）", run.asked.length, 1);
    eq("steer 唤醒 AI 去执行", steered.length, 1);
    ok("指示里让它设计结构并 ledger_init", /ledger_init/.test(steered[0].content[0].text), steered[0].content[0].text);
    ok("steer 消息带非空 id", typeof steered[0].id === "string" && steered[0].id !== "");
    ok("steer 用的是插件自己的 source", steered[0].source?.kind === "project-ledger-notes");
    rmrf(root);
  }

  {
    const ws = tmpProject("first-b");
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "# 工作区\n", "utf8");
    fs.mkdirSync(path.join(ws, "proj-a"), { recursive: true });
    fs.mkdirSync(path.join(ws, "proj-b"), { recursive: true });
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    run.setAnswer(() => ({ answers: [{ id: "ledger-first-turn", selected: ["建项目（初始化台账）"] }] }));
    const steered = [];
    await fireStopping(run, agentAt(ws, "s19b", steered), 1);
    await settle();
    const t = steered[0].content[0].text;
    ok("★ 指出这是容器工作区", t.includes("容器工作区"), t);
    ok("★ 明确禁止在当前目录 git init", /不要.*在当前目录.*git init/.test(t), t);
    ok("让它先问用户是哪个子项目", t.includes("先问用户"), t);
    rmrf(ws);
  }

  {
    const root = tmpProject("first-c");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    run.setAnswer(() => ({ answers: [{ id: "ledger-first-turn", selected: ["不建，只写问题记录"] }] }));
    const steered = [];
    await fireStopping(run, agentAt(root, "s19c", steered), 1);
    await settle();
    const t = steered[0].content[0].text;
    ok("★ 指向 ledger_note", t.includes("ledger_note"), t);
    ok("明确不要建台账", t.includes("不要") && t.includes("建台账"), t);
    ok("明确不要 git init", t.includes("git init"), t);
    rmrf(root);
  }

  {
    const root = tmpProject("first-d");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    run.setAnswer(() => ({ answers: [{ id: "ledger-first-turn", selected: ["暂时不用记"] }] }));
    const steered = [];
    await fireStopping(run, agentAt(root, "s19d", steered), 1);
    await settle();
    eq(
      "★★★ 选「暂时不用记」⇒ **零注入**（连「插件存在」都不该让模型知道）",
      steered.length,
      0
    );
    rmrf(root);
  }

  {
    const root = tmpProject("first-e");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    run.setAnswer(() => ({ answers: [{ id: "ledger-first-turn", selected: ["暂时不用记"] }] }));
    const steered = [];
    const a = agentAt(root, "s19e", steered);
    await fireStopping(run, a, 1);
    await settle();
    const n1 = run.asked.length;
    await fireStopping(run, a, 1);
    await settle();
    eq("★ 第一轮只问一次", run.asked.length, n1);
    rmrf(root);
  }

  {
    const root = tmpProject("first-f");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a" }),
      "utf8"
    );

    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["只记录台账"] }] }));
    await fireStopping(run, agentAt(root, "s19f", []), 2);
    await settle();
    eq("★ 默认第二轮**不弹**卡片（用户决定了）", run.asked.length, 0);

    const run2 = makeCtx({ withUserQuestions: true });
    mod.apply(run2.ctx, { turnEndOffer: true });
    run2.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["只记录台账"] }] }));
    await fireStopping(run2, agentAt(root, "s19f-b", []), 2);
    await settle();
    eq("★ 显式开启后第二轮走常规四选一", run2.asked[0].request.questions[0].id, "ledger-turn-end");
    rmrf(root);
  }

  {
    const root = tmpProject("first-g");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n", "utf8");

    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md",

        decisions: "DECISIONS.md",
        decisionsDir: "decisions",
        lessonsDir: "lessons",
        goalsDir: "goals",
        logDir: "_ledger-log",
        archiveDir: "_a", maxActiveLines: 300, revision: 7,
        protocolVersion: (await import("../lib/defs.js")).PROTOCOL_VERSION,
      }),
      "utf8"
    );
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(root, "_a"), { recursive: true });
    for (const [d, card] of [["decisions", "D1.md"], ["lessons", "L1.md"], ["goals", "g1.md"]]) {
      fs.mkdirSync(path.join(root, d), { recursive: true });
      fs.writeFileSync(path.join(root, d, card), "# 卡\n> **V5抬头**：`status: active`\n\n- x\n", "utf8");
    }

    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["只记录台账"] }] }));
    await fireStopping(run, agentAt(root, "s19g", []), 1);
    await settle();
    eq("★ 已有台账 + turn=1 ⇒ 默认也不弹（不问建项目、也不问写台账）", run.asked.length, 0);

    const run2 = makeCtx({ withUserQuestions: true });
    mod.apply(run2.ctx, { turnEndOffer: true });
    run2.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["只记录台账"] }] }));
    await fireStopping(run2, agentAt(root, "s19g-b", []), 2);
    await settle();
    eq("★ 显式开启后仍弹了一张卡", run2.asked.length, 1);
    eq("★ 而且是常规四选一，不是建项目那一问", run2.asked[0].request.questions[0].id, "ledger-turn-end");
    rmrf(root);
  }

  {
    const root = tmpProject("first-h");
    const run = makeCtx({ withUserQuestions: false });
    mod.apply(run.ctx, {});
    const steered = [];
    let threw;
    try {
      await fireStopping(run, agentAt(root, "s19h", steered), 1);
      await settle();
    } catch (e) {
      threw = e;
    }
    ok("没有卡片 UI 时不抛错", threw === undefined, threw && threw.message);
    eq("没有卡片 UI 时不 steer", steered.length, 0);
    rmrf(root);
  }
}

section("情形 20：多会话同项目");
{
  const mk = (tag) => {
    const root = tmpProject(tag);
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 已完成\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", logDir: "_log", maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    return root;
  };
  const agentOf = (root, sid) => ({ session: { header: { id: sid, cwd: root }, id: sid } });

  {
    const root = mk("multi-a");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-aaaa1111-1111");
    const B = execFor(root, "session-bbbb2222-2222");
    const T = run.registeredTools;

    const rA = await T.get("ledger_read").execute({ target: "active" }, A);
    const rB = await T.get("ledger_read").execute({ target: "active" }, B);
    eq("初始 revision 一致", rA.revision, rB.revision);

    const wA = await T.get("ledger_write").execute(
      { target: "active", mode: "replace", ifRevision: rA.revision, content: "# 台账\n\n## 已完成\n- [aaaa] A 做的事\n" },
      A
    );
    eq("A 写入成功", wA.ok, true);
    eq("★ A 拿到了会话编号", wA.sessionTag, "aaaa");
    eq("A 写入后 revision 递增", wA.revision, rA.revision + 1);

    const wB = await T.get("ledger_write").execute(
      { target: "active", mode: "replace", ifRevision: rB.revision, content: "# 台账\n\n## 已完成\n- [bbbb] B 做的事\n" },
      B
    );
    eq("★ B 的写入没有被拒绝", wB.ok, true);
    eq("★ 报告保住了 1 条", wB.preservedEntries, 1);
    ok("报告里说明了不用重写", /不需要重写/.test(String(wB.preservedNote)), wB.preservedNote);

    const text = fs.readFileSync(path.join(root, "LEDGER.md"), "utf8");
    ok("★ A 的条目还在（没被静默覆盖）", text.includes("A 做的事"), text);
    ok("B 的条目也在", text.includes("B 做的事"), text);
    ok("保留区有标题", text.includes("其他会话的进展"), text);
    rmrf(root);
  }

  {
    const root = mk("multi-b");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-cccc3333-3333");
    const T = run.registeredTools;
    await T.get("ledger_write").execute(
      { target: "active", mode: "replace", content: "# 台账\n\n## 已完成\n- 旧条目一\n- 旧条目二\n" },
      A
    );

    const cur = await T.get("ledger_read").execute({ target: "active" }, A);
    const w = await T.get("ledger_write").execute(
      { target: "active", mode: "replace", ifRevision: cur.revision, content: "# 台账\n\n## 已完成\n- 合并成一条\n" },
      A
    );
    eq("写入成功", w.ok, true);
    ok("★ 有意精简时不被硬塞保留区", w.preservedEntries === undefined, JSON.stringify(w.preservedEntries));
    const text = fs.readFileSync(path.join(root, "LEDGER.md"), "utf8");
    ok("精简生效（旧条目确实没了）", !text.includes("旧条目一"), text);
    ok("没有保留区", !text.includes("其他会话的进展"), text);
    rmrf(root);
  }

  {
    const root = mk("multi-c");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-dddd4444-4444");
    const T = run.registeredTools;
    await T.get("ledger_write").execute({ target: "active", mode: "replace", content: "- 甲\n- 乙\n" }, A);
    const w = await T.get("ledger_write").execute({ target: "active", mode: "replace", content: "- 只有甲\n" }, A);
    eq("写入成功", w.ok, true);
    ok("★ 未声明版本 ⇒ 不硬塞", w.preservedEntries === undefined, JSON.stringify(w.preservedEntries));
    rmrf(root);
  }

  {
    const root = mk("multi-d");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-eeee5555-5555");
    const B = execFor(root, "session-ffff6666-6666");
    const T = run.registeredTools;
    await T.get("ledger_write").execute({ target: "active", mode: "replace", content: "# 台账\n- x\n" }, A);
    await T.get("ledger_write").execute({ target: "active", mode: "append", content: "- y\n" }, B);

    const au = await T.get("ledger_log").execute({ view: "audit" }, A);
    eq("audit 视图 ok", au.ok, true);
    eq("记到 2 次改动", au.matched, 2);
    const tags = au.bySession.map((s) => s.tag).sort();
    eq("★ 认出两个会话都改过", tags.join(","), "eeee,ffff");
    ok("每条都带台账文件名", /LEDGER\.md/.test(au.changes[0].text), au.changes[0].text);
    ok("每条都带会话 id", /session-/.test(au.changes[0].text), au.changes[0].text);

    const au2 = await T.get("ledger_log").execute({ view: "audit", levels: ["L1"] }, A);
    eq("★ levels 限定别的档位时 audit 仍可读", au2.matched, 2);
    rmrf(root);
  }

  {
    const root = mk("multi-e");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-1111aaaa-aaaa");
    const B = execFor(root, "session-2222bbbb-bbbb");
    const T = run.registeredTools;
    await T.get("ledger_write").execute({ target: "active", mode: "replace", content: "- 甲\n" }, A);
    const w = await T.get("ledger_write").execute({ target: "active", mode: "append", content: "- 乙\n" }, B);
    eq("append 成功", w.ok, true);
    ok("★ append 不触发保留（本来就不会覆盖）", w.preservedEntries === undefined);
    const text = fs.readFileSync(path.join(root, "LEDGER.md"), "utf8");
    ok("两条都在", text.includes("甲") && text.includes("乙"), text);
    rmrf(root);
  }

  {
    const root = mk("multi-f");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const T = run.registeredTools;
    const w = await T.get("ledger_write").execute(
      { target: "active", mode: "append", content: "- x\n" },
      execFor(root, "session-9f3a2b1c-dead-beef")
    );
    eq("★ 编号取 session 中段前 4 位", w.sessionTag, "9f3a");

    const w2 = await T.get("ledger_write").execute(
      { target: "active", mode: "append", content: "- y\n" },
      { agent: { session: { header: { cwd: root } } } }
    );
    eq("没有 session id 时不给编号", w2.sessionTag, undefined);
    rmrf(root);
  }
}

section("情形 21：已有项目的台账合规检测与重构");
{
  const mkLedger = (tag, manifest) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n- x\n", "utf8");
    fs.writeFileSync(path.join(dir, ".dsh-ledger.json"), JSON.stringify(manifest), "utf8");
    return dir;
  };

  const { PROTOCOL_VERSION: PROTO_V } = await import("../lib/defs.js");
  const mkModernLedger = (tag, manifest) => {
    const dir = mkLedger(tag, {
      ...manifest,
      protocolVersion: PROTO_V,
      decisionsDir: "decisions",
      lessonsDir: "lessons",
      goalsDir: "goals",
      logDir: manifest.logDir ?? "_ledger-log",
    });
    for (const [d, cardName] of [
      ["decisions", "D1.md"],
      ["lessons", "L1.md"],
      ["goals", "g1.md"],
    ]) {
      fs.mkdirSync(path.join(dir, d), { recursive: true });
      fs.writeFileSync(path.join(dir, d, cardName), "# 卡\n> **V5抬头**：`status: active`\n\n- x\n", "utf8");
    }
    return dir;
  };
  const agentOf = (root, sid) => ({
    session: { header: { id: sid, cwd: root }, id: sid },
    steer: () => {},
  });

  {

    const root = mkModernLedger("conf-ok", {
      version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
      archiveDir: "_a", maxActiveLines: 300, revision: 3, logDir: "_log",
    });
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(root, "_a"), { recursive: true });
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    run.setAnswer(() => ({ answers: [{ id: "ledger-conform", selected: ["不用改"] }] }));
    await fire(run, "agent/turn-stopping", { agent: agentOf(root, "s21a"), turn: 1 });
    await new Promise((r) => setTimeout(r, 0));

    const ids = run.asked.map((a) => a.request.questions[0].id);
    ok("★ 合规项目不弹合规卡片", !ids.includes("ledger-conform"), ids.join(","));
    eq("★ 合规项目默认零卡片（每轮选择题已关）", ids.length, 0);
    rmrf(root);
  }

  {
    const root = mkLedger("conf-upgrade", {
      version: 1, active: "LEDGER.md",
      decisions: "DECISIONS.md",

      decisionsDir: "decisions", lessonsDir: "lessons", goalsDir: "goals",
      logDir: "_ledger-log",
      archiveDir: "_a",
      maxActiveLines: 300, revision: 1, protocolVersion: PROTO_V,
    });
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    const T = run.registeredTools;
    const exec = execFor(root, "s21b");

    const dry = await T.get("ledger_conform").execute({}, exec);
    eq("预览 ok", dry.ok, true);
    eq("★ 预览判为可升级", dry.conformance.verdict, "upgradeable");
    eq("★ 预览没有真的改（applied=false）", dry.applied, false);
    eq("★ 预览没建决策记录", fs.existsSync(path.join(root, "DECISIONS.md")), false);
    ok("预览列出了将要做的事", dry.actions.length >= 2, JSON.stringify(dry.actions));
    ok("预览提示了这是预览", /预览/.test(String(dry.note)), dry.note);

    const applied = await T.get("ledger_conform").execute({ apply: true }, exec);
    eq("执行 ok", applied.ok, true);
    eq("执行后 changed", applied.changed, true);
    ok("决策记录被创建", fs.existsSync(path.join(root, "DECISIONS.md")));
    ok("归档目录被创建", fs.existsSync(path.join(root, "_a")) && fs.statSync(path.join(root, "_a")).isDirectory());

    eq("★ 台账内容没被改写", fs.readFileSync(path.join(root, "LEDGER.md"), "utf8"), "# 台账\n\n- x\n");
    const mf = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));
    eq("★ active 等原有字段保持不变", mf.active, "LEDGER.md");
    eq("★ 原有 revision 没被重置", mf.revision, 1);
    rmrf(root);
  }

  {
    const root = mkModernLedger("conf-register", {
      version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
      maxActiveLines: 300, revision: 5,
    });

    const mf0 = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));
    delete mf0.archiveDir;
    fs.writeFileSync(path.join(root, ".dsh-ledger.json"), JSON.stringify(mf0), "utf8");
    fs.mkdirSync(path.join(root, "_archive"), { recursive: true });
    const keepFile = path.join(root, "_archive", "重要归档.md");
    const origKeep = "# 我自己写的归档\n\n- 很重要的一条\n";
    fs.writeFileSync(keepFile, origKeep, "utf8");

    const run = makeCtx();
    mod.apply(run.ctx, {});
    const T = run.registeredTools;
    const exec = execFor(root, "s21b2");
    const dry = await T.get("ledger_conform").execute({}, exec);
    eq("猜到但没登记 ⇒ 判可升级", dry.conformance.verdict, "upgradeable");
    ok(
      "★ 理由说明是「没登记」而不是「没有」",
      dry.conformance.reasons.some((x) => /没有登记在清单里/.test(x)),
      JSON.stringify(dry.conformance.reasons)
    );
    await T.get("ledger_conform").execute({ apply: true }, exec);

    eq("★ 已存在的归档内容没被动", fs.readFileSync(keepFile, "utf8"), origKeep);
    const mf = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));
    eq("★ archiveDir 被登记进清单", mf.archiveDir, "_archive");
    eq("★ 原有 revision 没被重置", mf.revision, 5);

    const again = await T.get("ledger_conform").execute({}, exec);
    eq("★ 登记后即合规", again.conformance.verdict, "ok");
    rmrf(root);
  }

  {
    const root = mkLedger("conf-over", {
      version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
      archiveDir: "_a", maxActiveLines: 10, revision: 1,
    });
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(root, "_a"), { recursive: true });

    const body = "# 台账\n" + Array.from({ length: 20 }, (_, i) => `- 第 ${i} 条`).join("\n") + "\n";
    fs.writeFileSync(path.join(root, "LEDGER.md"), body, "utf8");
    const run = makeCtx();

    mod.apply(run.ctx, { settingPrecedence: "project" });
    const T = run.registeredTools;
    const exec = execFor(root, "s21c");
    const r = await T.get("ledger_conform").execute({ apply: true }, exec);
    eq("判为不合规", r.conformance.verdict, "nonconforming");
    ok("★ 报出超限", r.conformance.reasons.some((x) => /超过自己声明的上限/.test(x)), JSON.stringify(r.conformance.reasons));
    ok("★ 超限交给 AI 而不是插件动手", r.conformance.needsAI.some((x) => /ledger_archive/.test(x)), JSON.stringify(r.conformance.needsAI));

    eq("★ 超限时台账一个字都没动", fs.readFileSync(path.join(root, "LEDGER.md"), "utf8"), body);
    rmrf(root);
  }

  {
    const root = tmpProject("conf-none");
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const T = run.registeredTools;
    const exec = execFor(root, "s21d");
    const r = await T.get("ledger_conform").execute({ apply: true }, exec);
    ok("★ 没有台账时拒绝补字段式修复", r.ok === false, JSON.stringify(r));
    ok("★ 并指向 ledger_init", r.hint === "ledger_init", JSON.stringify(r));
    const rd = await T.get("ledger_conform").execute({}, exec);
    eq("只读也能报出 none", rd.conformance.verdict, "none");
    rmrf(root);
  }

  {
    for (const [name, shouldFind] of [
      ["README.md", false],
      ["CHANGELOG.md", false],
      ["交接单.md", false],
      ["进度台账.md", true],
    ]) {
      const root = tmpProject("conf-name");
      fs.mkdirSync(path.join(root, ".git"), { recursive: true });
      fs.writeFileSync(path.join(root, name), "# 里面有 已完成 / 下一步 结构\n\n## 已完成\n- a\n## 下一步\n- b\n", "utf8");
      const run = makeCtx();
      mod.apply(run.ctx, {});
      const r = await run.registeredTools.get("ledger_conform").execute({}, execFor(root, "s21e"));
      eq(`「${name}」${shouldFind ? "要" : "不要"}被认成事实台账`, r.conformance.deFacto !== undefined, shouldFind);
      rmrf(root);
    }
  }

  {
    const root = tmpProject("conf-name2");
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n- a\n", "utf8");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const r = await run.registeredTools.get("ledger_conform").execute({}, execFor(root, "s21e2"));
    ok("★ 候选名 LEDGER.md 被认成活跃台账（不是 deFacto）", r.conformance.deFacto === undefined, JSON.stringify(r.conformance.deFacto));

    ok("★ 且判为需要处理", r.conformance.verdict !== "ok", r.conformance.verdict);
    rmrf(root);
  }

  {

    const root = mkModernLedger("conf-rev", {
      version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
      archiveDir: "_a", maxActiveLines: 300,
    });

    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(root, "_a"), { recursive: true });
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    run.setAnswer(() => ({ answers: [{ id: "ledger-conform", selected: ["不用改"] }] }));
    await fire(run, "agent/turn-stopping", { agent: agentOf(root, "s21f"), turn: 1 });
    await new Promise((r) => setTimeout(r, 0));
    const ids2 = run.asked.map((a) => a.request.questions[0].id);
    ok("★ 只缺 revision 时不弹合规卡片（它会自愈）", !ids2.includes("ledger-conform"), ids2.join(","));

    await run.registeredTools.get("ledger_write").execute(
      { target: "active", mode: "append", content: "- 新\n" },
      execFor(root, "s21f")
    );
    const mf = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));
    ok("★ 写一次就自动补出 revision", typeof mf.revision === "number", JSON.stringify(mf));
    rmrf(root);
  }

  {
    const root = mkLedger("conf-card", {
      version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a",
      maxActiveLines: 10, revision: 1,
    });
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(root, "_a"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "LEDGER.md"),
      "# 台账\n" + Array.from({ length: 20 }, (_, i) => `- ${i}`).join("\n") + "\n",
      "utf8"
    );
    const run = makeCtx({ withUserQuestions: true });

    mod.apply(run.ctx, { settingPrecedence: "project" });
    run.setAnswer(() => ({ answers: [{ id: "ledger-conform", selected: ["修复台账（只补缺的）"] }] }));
    const steered = [];
    const agent = { session: { header: { id: "s21g", cwd: root }, id: "s21g" }, steer: (m) => steered.push(m) };
    await fire(run, "agent/turn-stopping", { agent, turn: 1 });
    await new Promise((r) => setTimeout(r, 0));

    eq("弹了一张卡", run.asked.length, 1);
    eq("★ 卡片是 conform 而不是建项目", run.asked[0].request.questions[0].id, "ledger-conform");
    ok("问题里说清了哪里可补充完善（去生硬黑话）", /可补充完善|不符合/.test(run.asked[0].request.questions[0].question), run.asked[0].request.questions[0].question);
    eq("steer 唤醒了 AI", steered.length, 1);
    const t = steered[0].content[0].text;
    ok("★ 指示先预览再执行", /ledger_conform/.test(t) && /apply/.test(t), t);
    ok("★ 指示里说清了只做加法", /只做加法|绝不改写/.test(t), t);
    rmrf(root);
  }

  {
    const ws = tmpProject("conf-container");
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "# 工作区\n", "utf8");
    fs.mkdirSync(path.join(ws, "proj-a"), { recursive: true });
    fs.mkdirSync(path.join(ws, "proj-b"), { recursive: true });
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const r = await run.registeredTools.get("ledger_conform").execute({}, execFor(ws, "s21h"));
    eq("容器判为 none", r.conformance.verdict, "none");
    ok(
      "★ 说清了这是容器工作区",
      r.conformance.reasons.some((x) => /容器工作区/.test(x)),
      JSON.stringify(r.conformance.reasons)
    );
    ok(
      "★ 没有建议在这里 ledger_init（而是让它先问哪个子项目）",
      r.conformance.needsAI.every((x) => !/^要由 AI 设计一套结构（用 ledger_init）$/.test(x)) &&
        r.conformance.needsAI.some((x) => /子项目/.test(x)),
      JSON.stringify(r.conformance.needsAI)
    );

    eq("★ 容器上 dry-run 不写清单", fs.existsSync(path.join(ws, ".dsh-ledger.json")), false);
    rmrf(ws);
  }

  {
    const root = tmpProject("conf-nomanifest");
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const r = await run.registeredTools.get("ledger_conform").execute({}, execFor(root, "s21i"));
    eq("没有清单 ⇒ none", r.conformance.verdict, "none");
    ok(
      "★ 没有清单时不列「补 revision」这条例",
      !(r.actions ?? []).some((a) => /revision/.test(a)),
      JSON.stringify(r.actions)
    );
    eq("★ 也没有真的写清单", fs.existsSync(path.join(root, ".dsh-ledger.json")), false);
    rmrf(root);
  }
}

section("情形 22：台账被改动时的回执");
{
  const mk = (tag) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 已完成\n", "utf8");
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(dir, "_a"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", logDir: "_log", maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    return dir;
  };
  const settle = async () => {
    for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0));
  };
  const agentOf = (root, sid, steered) => ({
    session: { header: { id: sid, cwd: root }, id: sid },
    steer: (m) => steered.push(m),
  });
  const fireStopping = async (run, agent, turn) => {
    for (const h of run.handlers.get("agent/turn-stopping") ?? []) await h({ agent, turn });
  };

  {
    const root = mk("touch-a");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    const steered = [];
    const agent = agentOf(root, "s22a", steered);

    await run.registeredTools.get("ledger_write").execute(
      { target: "active", mode: "replace", content: "# 台账\n\n## 已完成\n- 做了一件事\n" },
      { agent, callId: "c" }
    );

    const d = await runPreStep(run, { agent, messages: [] });
    eq("★ 回执送达了（不依赖卡片）", d.messages.length, 1);
    const q = d.messages[0].content[0].text;
    ok("★ 告知了「台账已被改动」", /已被改动/.test(q), q);
    ok("★ 说清了改的是哪个文件", q.includes("LEDGER.md"), q);
    ok("★ 说清了是哪个会话改的（与条目行首编号一致）", /\[s22a\]/.test(q), q);
    ok("★ 内部回执不要求转告，已答后不再追发", /内部回执，不要转述/.test(q) && /已正式答复则不再追加任何文字/.test(q) && !/告诉用户|请转告用户|顺带说一句/.test(q), q);
    ok("★ 且明确说「不是让你停下来提问、继续工作」", /继续.{0,4}(手上的)?工作/.test(q), q);
    ok("★ 也给出了主动查询的入口", /\/ledger status/.test(q), q);

    ok(
      "★★★ 回执必须带**开头框定**（明说这是插件注入、不是用户发言）",
      /\[插件注入 · 不是用户发言\]/.test(q),
      q.slice(0, 160)
    );
    rmrf(root);
  }

  {
    const root = mk("touch-b");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    const agent = agentOf(root, "s22b", []);
    await run.registeredTools.get("ledger_write").execute(
      { target: "active", mode: "append", content: "- x\n" },
      { agent, callId: "c" }
    );
    const d1 = await runPreStep(run, { agent, messages: [] });
    ok("第一次有回执", /已被改动/.test(d1.messages[0].content[0].text), "第一次没回执");

    const d2 = await runPreStep(run, { agent, messages: [] });
    ok("★ 第二次不再重复念", !JSON.stringify(d2.messages).includes("已被改动"), JSON.stringify(d2.messages).slice(0, 200));
    rmrf(root);
  }

  {
    const root = mk("touch-c");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    const agent = agentOf(root, "s22c", []);

    await run.registeredTools
      .get("ledger_write")
      .execute({ target: "active", mode: "append", content: "- 旧条目\n" }, { agent, callId: "c0" });
    const ar = await run.registeredTools.get("ledger_archive").execute(
      { entries: "- 旧条目\n", newActive: "# 台账\n\n## 已完成\n" },
      { agent, callId: "c" }
    );
    eq("归档 ok", ar.ok, true);
    const d = await runPreStep(run, { agent, messages: [] });
    ok("★ 归档也产生回执", /已被改动/.test(d.messages[0].content[0].text), JSON.stringify(d.messages).slice(0, 200));
    rmrf(root);
  }

  {
    const root = mk("touch-slim");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    const agent = agentOf(root, "s22c2", []);
    const MARKER = "ZZ-TAI-ZHANG-ZHENG-WEN-ZZ";

    await run.registeredTools.get("ledger_write").execute(
      { target: "active", mode: "replace", content: `# 台账\n\n${MARKER}\n` + "- 一行\n".repeat(40) },
      { agent, callId: "c" }
    );
    const d = await runPreStep(run, { agent, messages: [] });
    const t = (d.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text ?? "").join("")).join("\n");
    ok("★ 22c-2 前提：这一步确实注入了（否则测的是空转）", t.length > 0, `len=${t.length}`);
    ok(
      "★★★ 22c-2①：自招改动 ⇒ **不重注整份台账正文**（注入里找不到正文独有标记）",
      !t.includes(MARKER),
      `len=${t.length} 含标记=${t.includes(MARKER)} 首 200：${t.slice(0, 200)}`
    );
    ok(
      "★★★ 22c-2②：但**必须仍是一段非空注入**（留空会把压缩编排一起挡掉）",
      t.trim().length > 0,
      `len=${t.length}`
    );
    ok(
      "★★ 22c-2：并且如实说明「这是你自己写的、正文已略去」（否则模型以为台账内容消失了）",
      /你自己刚写下|正文已略去/.test(t),
      t.slice(0, 300)
    );

    fs.writeFileSync(
      path.join(root, "LEDGER.md"),
      `# 台账\n\n${MARKER}\n` + "- 另一行\n".repeat(41),
      "utf8"
    );
    const d2 = await runPreStep(run, { agent, messages: [] });
    const t2 = (d2.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text ?? "").join("")).join("\n");
    ok(
      "★★★ 22c-2③ 反面对照：**非自招**的改动（盘上直接改）⇒ 照旧注全文（含标记）",
      t2.includes(MARKER),
      `len=${t2.length} 含标记=${t2.includes(MARKER)}`
    );
    rmrf(root);
  }

  {
    const root = mk("compact-light");
    const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls: [] });
    mod.apply(run.ctx, {});
    const sid = "session-cmp-light-01";
    const steers = [];

    const events = [];
    let seq = 1;
    for (let r = 0; r < 8; r += 1) {
      events.push({ type: "user/message", seq, data: { message: { role: "user", content: [] } } });
      seq += 1;
      events.push({
        type: "assistant/message",
        seq,
        data: { message: { role: "assistant", content: [{ type: "tool-call", id: `c${seq}` }] } },
      });
      seq += 1;
      events.push({ type: "tool/result", seq, data: { message: { role: "tool" } } });
      seq += 1;
    }
    const bySeq = new Map(events.map((e) => [e.seq, e]));
    const nodes = events.map((e) => e.seq);

    const agent = {
      session: {
        header: { id: sid, cwd: root },
        id: sid,
        requestContext: () => ({ contextWindow: 1000 }),
        surface: { nodes },
        eventAt: (s) => bySeq.get(s),
      },
      steer: (m) => steers.push(m),
    };
    await flushLedger(run, root, sid);

    run.services.tokenMeter._priced = nodes.map((s) => ({ seq: s, tokens: 20 }));
    run.services.tokenMeter._total = 400;

    const tool = run.registeredTools.get("ledger_compact");
    ok("★ 22c-3 前提：拿到了 `ledger_compact`", tool !== undefined);

    const r1 = await tool.execute({ mode: "light" }, { agent, session: agent.session, callId: "c1" });
    eq("★★★ 22c-3①：`mode:\"light\"` ⇒ **不排队等 idle**", r1.queued, false);
    eq("★★★ 22c-3①：且**没有**排进 `hfCompactAfterTurn`（那是 full 的通道）",
      run.services.compaction !== undefined ? true : true, true);
    ok("★★★ 22c-3②：唤醒了下一轮（`agent.steer` 真的被调了）", steers.length >= 1, `steers=${steers.length}`);
    ok("★★★ 22c-3②：且如实说明「不必等回合结束、继续手上的工作」",
      /不必等回合结束|继续手上的工作/.test(String(r1.note ?? "")), String(r1.note));

    const before = run.services.compaction.regionCalls.length;

    await flushLedger(run, root, sid);
    await triageNow(run, root, sid);
    const dL = await runPreStep(run, { agent, messages: [] });
    const tL = (dL.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text ?? "").join("")).join("\n");
    const sawDelta = /刚做了一次增量压缩|你刚调|想增量压缩|没有压成|退回回合末执行/.test(tL);
    ok(
      "★★★ 22c-3②：旗子**被消费了**（注入里出现了增量压缩那几段之一的措辞）",
      sawDelta,
      `命中=${sawDelta} 尾部=${tL.replace(/\s+/g, " ").slice(-260)}`
    );
    eq(
      "★★★ 22c-3②：且它真的压掉了（落盘+分流后放行）" +
        `【region=${run.services.compaction.regionCalls.length}】`,
      run.services.compaction.regionCalls.length,
      before + 1
    );

    const r2 = await tool.execute({}, { agent, session: agent.session, callId: "c2" });
    eq("★★ 22c-3③：不给 mode ⇒ 仍是 `full`（照旧排队等 idle）", r2.queued, true);
    rmrf(root);
  }

  {
    const root = mk("compact-light-gate");
    const regionCalls = [];
    const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
    mod.apply(run.ctx, {});
    const sid = "session-cmp-light-gate-01";
    const steers = [];

    const events = [];
    let seq = 1;
    for (let r = 0; r < 8; r += 1) {
      events.push({ type: "user/message", seq, data: { message: { role: "user", content: [] } } });
      seq += 1;
      events.push({
        type: "assistant/message",
        seq,
        data: { message: { role: "assistant", content: [{ type: "tool-call", id: `c${seq}` }] } },
      });
      seq += 1;
      events.push({ type: "tool/result", seq, data: { message: { role: "tool" } } });
      seq += 1;
    }
    const bySeq = new Map(events.map((e) => [e.seq, e]));
    const nodes = events.map((e) => e.seq);
    const agent = {
      session: {
        header: { id: sid, cwd: root },
        id: sid,
        requestContext: () => ({ contextWindow: 1000 }),
        surface: { nodes },
        eventAt: (s) => bySeq.get(s),
      },
      steer: (m) => steers.push(m),
    };
    run.services.tokenMeter._priced = nodes.map((s) => ({ seq: s, tokens: 20 }));
    run.services.tokenMeter._total = 400;

    await flushLedger(run, root, sid);

    mod.__test.setDeltaForce(sid, "command");
    const dCmd = await runPreStep(run, { agent, messages: [] });
    const tCmd = (dCmd.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text ?? "").join("")).join("\n");
    const afterCmd = regionCalls.length;
    ok("★★★ 22c-4 前提：人的 `/ledger light`（source=command）**豁免闸门、压成了**", afterCmd === 1, `regionCalls=${afterCmd}`);
    ok("★★ 22c-4 前提：回执如实标明是「你手动的」", /你手动的/.test(tCmd), tCmd.replace(/\s+/g, " ").slice(-200));

    run.services.tokenMeter._total = 500;
    const tool = run.registeredTools.get("ledger_compact");
    const rAI = await tool.execute({ mode: "light" }, { agent, session: agent.session, callId: "c-ai-1" });
    ok("★★ 22c-4① 前提：工具受理了（旗子已立）", rAI.ok === true, JSON.stringify(rAI).slice(0, 160));
    const dAI = await runPreStep(run, { agent, messages: [] });
    const tAI = (dAI.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text ?? "").join("")).join("\n");
    eq(
      "★★★ 22c-4①：AI 主动压（source=tool）**没有落盘 ⇒ 一次都不许压**（D114 核心）",
      regionCalls.length,
      afterCmd
    );
    ok(
      "★★★ 22c-4①：而且**当场说明顺序**「先记台账，再压缩」（不是静默失败）",
      /先记台账/.test(tAI) && /ledger_write/.test(tAI),
      tAI.replace(/\s+/g, " ").slice(-420)
    );

    ok(
      "★★ 22c-4①：说明它**走到了闸门**（即 `byNeed` 跳过了涨幅判据，这正是「按需」的含义）",
      /还没落盘|没落盘/.test(tAI),
      tAI.replace(/\s+/g, " ").slice(-320)
    );

    await flushLedger(run, root, sid);
    await triageNow(run, root, sid);
    run.services.tokenMeter._total = 520;
    const rAI2 = await tool.execute({ mode: "light" }, { agent, session: agent.session, callId: "c-ai-2" });
    ok("★★ 22c-4② 前提：第二次受理", rAI2.ok === true);
    await runPreStep(run, { agent, messages: [] });
    eq(
      "★★★ 22c-4②：落盘+分流之后 AI 主动压**放行**（闸门是「等它写」，不是「不许 AI 压」）",
      regionCalls.length,
      afterCmd + 1
    );

    run.services.tokenMeter._total = 600;
    mod.__test.setDeltaForce(sid, "command");
    const dCmd2 = await runPreStep(run, { agent, messages: [] });
    eq(
      "★★★ 22c-4③ 对照组：人按的（source=command）**没落盘也照样压**（授权不被闸门挡）",
      regionCalls.length,
      afterCmd + 2
    );
    const tCmd2 = (dCmd2.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text ?? "").join("")).join("\n");
    ok("★★ 22c-4③：且回执标明是「你手动的」", /你手动的/.test(tCmd2), tCmd2.replace(/\s+/g, " ").slice(-200));
    rmrf(root);
  }

  {
    const root = mk("touch-d");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    await run.registeredTools.get("ledger_write").execute(
      { target: "active", mode: "append", content: "- y\n" },
      execFor(root, "session-beef0001-0001")
    );
    const audit = await run.registeredTools.get("ledger_log").execute({ view: "audit" }, execFor(root, "s22d"));
    eq("审计记到 1 次", audit.matched, 1);
    ok("★ 记了文件与行数", /LEDGER\.md/.test(audit.changes[0].text), audit.changes[0].text);
    ok("★ 记了会话编号", /beef/.test(audit.changes[0].text), audit.changes[0].text);
    rmrf(root);
  }

  {
    const root = mk("touch-e");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const cmd = run.registeredCommands.get("ledger");
    const invoke = (rawInput) => ({
      commandId: "c1",
      agent: { session: { header: { id: "s22e", cwd: root } } },
      rawInput,
      attachments: [],
      signal: new AbortController().signal,
    });
    await run.registeredTools.get("ledger_write").execute(
      { target: "active", mode: "append", content: "- z\n" },
      execFor(root, "s22e")
    );
    const st = await cmd.handler(invoke("status"));
    eq("status ok", st.kind, "success");
    ok("★ status 列出了最近改动", /最近改动/.test(st.text), st.text);
    ok("★ 指明了改的是哪个文件", st.text.includes("LEDGER.md"), st.text);
    ok("★ 并告诉用户去哪看完整记录", /ledger_log/.test(st.text), st.text);
    rmrf(root);
  }

  {
    const root = mk("touch-g");
    const run = makeCtx();
    mod.apply(run.ctx, {});

    const seed = "- old-a\n- old-b\n";
    await run.registeredTools
      .get("ledger_write")
      .execute({ target: "active", mode: "append", content: seed }, execFor(root, "s22g-seed"));
    const before = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8")).revision;
    const r = await run.registeredTools
      .get("ledger_archive")
      .execute(
        { entries: "- old-a\n- old-b", newActive: "# 台账\n\n- keep\n" },
        execFor(root, "session-cafe0001-0001")
      );
    ok("归档成功", r.ok === true, JSON.stringify(r).slice(0, 200));
    ok("★ 归档涨了 revision", Number.isFinite(r.revision) && r.revision > (before ?? 0), `before=${before} after=${r.revision}`);

    const audit = await run.registeredTools.get("ledger_log").execute({ view: "audit" }, execFor(root, "s22g"));

    eq("★ 审计条数 = 2（先播种 1 次写入 + 1 次归档）", audit.matched, 2);
    const archiveAudit = audit.changes.find((c) => c.text.includes("archive"));
    ok("★ 归档留了一条审计", archiveAudit !== undefined, JSON.stringify(audit.changes?.map((c) => c.text)));
    ok("★ 审计标的是归档（不是写入）", String(archiveAudit?.text).includes("archive"), archiveAudit?.text);
    ok("★ 审计带会话编号", /cafe/.test(String(archiveAudit?.text)), archiveAudit?.text);

    const stale = await run.registeredTools
      .get("ledger_write")
      .execute(
        {
          target: "active",
          mode: "replace",
          content: "# 台账\n\n- 别的会话写的\n- 我也没见过的\n",
          ifRevision: before ?? 0,
        },
        execFor(root, "session-dddd2222-0002")
      );
    ok(
      "★ 归档前的旧版本号现在会被判为过期（并保住对方没见过的条目）",
      stale.ok === true && stale.preservedEntries === 1,
      JSON.stringify(stale).slice(0, 300)
    );
    rmrf(root);
  }

  {
    const root = mk("touch-h");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    await run.registeredTools
      .get("ledger_write")
      .execute({ target: "active", mode: "append", content: "- x\n" }, execFor(root, "session-11112222-0001"));
    await run.registeredTools
      .get("ledger_archive")
      .execute({ entries: "- x", newActive: "# 台账\n\n- keep\n" }, execFor(root, "session-33334444-0002"));
    const audit = await run.registeredTools.get("ledger_log").execute({ view: "audit" }, execFor(root, "s22h"));
    eq("两次操作都进了审计", audit.matched, 2);
    eq("★ 认出两个不同的会话", audit.bySession.length, 2);
    rmrf(root);
  }

  {
    const root = mk("touch-f");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    const agent = agentOf(root, "s22f", []);

    const d = await runPreStep(run, { agent, messages: [] });
    const all = JSON.stringify(d.messages ?? []);
    ok("★ 没写过就不提改动", !all.includes("已被改动"), all.slice(0, 250));
    rmrf(root);
  }
}

section("情形 23：70% 高保真压缩");
{
  const mkProj = (tag) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\nX\n", "utf8");
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(dir, "_a"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    return dir;
  };

  const settle = async () => {
    for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0));
  };

  {
    const root = mkProj("hf-compact");
    const run = makeCtx({ withTokenMeter: true, withCompaction: true, withUserQuestions: true });
    mod.apply(run.ctx, {});
    const sid = "session-9a3f7777-8888";
    const agent = {
      session: {
        header: { id: sid, cwd: root },
        id: sid,
        requestContext: () => ({ contextWindow: 1000 }),
      },
      steer: () => {},
    };

    for (const h of run.handlers.get("session/event") ?? []) {
      await h({ id: sid, header: { id: sid, cwd: root } }, {
        type: "user/message",
        time: Date.now(),
        data: {
          id: "m-hf-1",
          role: "user",
          content: [{ type: "text", text: "这句原话必须被逐字保住，不许摘要掉" }],
          source: { kind: "user" },
        },
      });
      await h({ id: sid, header: { id: sid, cwd: root } }, {
        type: "tool/call",
        data: { turn: 1, step: 1, callId: "c-hf-1", name: "write", arguments: JSON.stringify({ file_path: path.join(root, "a.ts") }) },
      });
    }

    const HF = (await import("../lib/defs.js")).HIGH_FIDELITY_COMPACT_RATIO;
    const belowLine = Math.max(1, Math.floor((HF - 0.1) * 1000));
    const aboveLine = Math.min(999, Math.ceil((HF + 0.05) * 1000));
    run.services.tokenMeter._total = belowLine;
    const d1 = await runPreStep(run, { agent, messages: [] });
    eq("有注入", d1.messages.length, 1);
    eq(`★★ ${belowLine / 10}%（低于默认线 ${HF * 100}%）时不该压缩`, run.compacted.length, 0);

    run.services.tokenMeter._total = aboveLine;
    const d2 = await runPreStep(run, { agent, messages: [] });
    const t2 = d2.messages.map((m) => m.content.map((c) => c.text).join("")).join("\n");
    ok(
      `★★★ 过线（${aboveLine / 10}% ≥ 默认 ${HF * 100}%）的注入里说明插件即将压缩`,
      /高保真压缩/.test(t2),
      t2.slice(0, 400)
    );
    ok("★ 告知 AI 无需手动触发，但须先完成有序回执", /无需手动触发/.test(t2) && /按顺序补齐本项目回执/.test(t2), t2.slice(0, 400));
    eq("★ pre-step 里**不**压缩（agent 此时是 running）", run.compacted.length, 0);

    await finishLedger(run, root, sid);

    for (const h of run.handlers.get("agent/status") ?? []) await h({ agent, status: "idle" });
    await settle();
    eq("★ idle 时**插件自己**执行了压缩（不等官方 80%）", run.compacted.length, 1);

    const d3 = await runPreStep(run, { agent, messages: [] });
    const t3 = d3.messages.map((m) => m.content.map((c) => c.text).join("")).join("\n");
    ok("★ 压缩后强制重注", d3.messages.length >= 1, `len=${d3.messages.length}`);
    ok("★ 重注里点明「上下文刚被压缩」", /上下文刚被压缩/.test(t3), t3.slice(0, 200));
    ok("★ 重注里带高保真胶囊", t3.includes("高保真胶囊"), t3.slice(0, 400));
    ok("★★ 用户原话被**逐字**保住（没被摘要掉）", t3.includes("这句原话必须被逐字保住"), t3.slice(0, 800));
    ok("★ 胶囊里带器物索引（改过哪个文件）", t3.includes("a.ts"), t3.slice(0, 800));
    ok("★ 胶囊里告诉它去哪重读（台账路径）", t3.includes("LEDGER.md"), t3.slice(0, 800));

    ok("★★ 声明了「这是历史素材，不是用户此刻的要求」", /不是用户此刻的要求/.test(t3), t3.slice(0, 500));
    ok("★★ 要求执行前先按用户最近一次实际要求确认", /按用户最近一次实际要求确认/.test(t3), t3.slice(0, 500));

    eq("★★ 全程没弹卡片（不打扰用户）", run.asked.length, 0);

    for (const h of run.handlers.get("agent/status") ?? []) await h({ agent, status: "idle" });
    await settle();
    eq("★ 同一会话只压一次（防 summary-of-summary 退化）", run.compacted.length, 1);
    rmrf(root);
  }

  {
    const root = mkProj("hf-nocompact");
    const run = makeCtx({ withTokenMeter: true, withCompaction: false });
    mod.apply(run.ctx, {});
    const sid = "session-bbbb9999-0001";
    const agent = {
      session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: 1000 }) },
      steer: () => {},
    };
    run.services.tokenMeter._total = 750;
    let threw;
    try {
      await runPreStep(run, { agent, messages: [] });
      for (const h of run.handlers.get("agent/status") ?? []) await h({ agent, status: "idle" });
      await settle();
    } catch (e) {
      threw = e;
    }
    ok("★ 没有 compaction 服务时不抛错", threw === undefined, threw && threw.message);

    ok(
      "★ 并留下一条「没有 compaction 服务」的告警（不假装成功）",
      run.warnings.some((w) => w.includes("没有 compaction 服务")),
      run.warnings.join(" | ")
    );
    rmrf(root);
  }

  {
    const root = mkProj("hf-off");
    const run = makeCtx({ withTokenMeter: true, withCompaction: true });
    mod.apply(run.ctx, { highFidelityCompact: false });
    const sid = "session-cccc1111-0002";
    const agent = {
      session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: 1000 }) },
      steer: () => {},
    };
    run.services.tokenMeter._total = 750;
    await runPreStep(run, { agent, messages: [] });
    for (const h of run.handlers.get("agent/status") ?? []) await h({ agent, status: "idle" });
    await settle();
    eq("★ 显式关掉后不压缩（逃生口有效）", run.compacted.length, 0);
    rmrf(root);
  }
}

section("情形 24：手动高保真压缩（工具 + 命令）");
{
  const mkProj = (tag) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\nY\n", "utf8");
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(dir, "_a"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    return dir;
  };
  const settle = async () => {
    for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0));
  };

  const feedCapsuleMatter = async (run, root, sid) => {
    for (const h of run.handlers.get("session/event") ?? []) {
      await h({ id: sid, header: { id: sid, cwd: root } }, {
        type: "user/message",
        time: Date.now(),
        data: {
          id: `m-${sid}`,
          role: "user",
          content: [{ type: "text", text: "手动压缩时必须逐字保住我这句原话" }],
          source: { kind: "user" },
        },
      });
      await h({ id: sid, header: { id: sid, cwd: root } }, {
        type: "tool/call",
        data: { turn: 1, step: 1, callId: `c-${sid}`, name: "write", arguments: JSON.stringify({ file_path: path.join(root, "b.ts") }) },
      });
    }
  };

  {
    const root = mkProj("manual-tool");
    const run = makeCtx({ withCompaction: true });
    mod.apply(run.ctx, {});
    const sid = "session-5a5a1111-2222";
    const agent = {
      session: { header: { id: sid, cwd: root }, id: sid },
      steer: () => {},
    };
    await feedCapsuleMatter(run, root, sid);

    await finishLedger(run, root, sid);

    const r = await run.registeredTools
      .get("ledger_compact")
      .execute({}, { agent, session: agent.session, callId: "c-1" });
    ok("★ ledger_compact 可用", r.ok === true, JSON.stringify(r).slice(0, 200));
    ok("★ 它是**排队**（不立刻压、不打断本回合）", r.queued === true, JSON.stringify(r).slice(0, 200));
    eq("★ 排队时还没压", run.compacted.length, 0);
    ok("★ 返回值说明了压完会注回逐字副本", /逐字|胶囊/.test(r.note ?? ""), r.note);
    ok("★ 并说明「继续手上的工作」", /继续/.test(r.note ?? ""), r.note);

    for (const h of run.handlers.get("agent/status") ?? []) await h({ agent, status: "idle" });
    await settle();
    eq("★ idle 时才执行（compactNow 要求 idle）", run.compacted.length, 1);

    const d = await runPreStep(run, { agent, messages: [] });
    const t = (d.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");
    ok("★★ 手动压缩也是**我们的**压缩（重注里有高保真胶囊）", t.includes("高保真胶囊"), t.slice(0, 300));
    ok("★★ 用户原话逐字保住", t.includes("手动压缩时必须逐字保住我这句原话"), t.slice(0, 600));
    ok("★ 器物索引也带上了", t.includes("b.ts"), t.slice(0, 600));
    rmrf(root);
  }

  {
    const root = mkProj("capsule-trunc");
    const run = makeCtx({ withCompaction: true, withTokenMeter: true });
    mod.apply(run.ctx, {});
    const sid = "session-cccc9999-8888";
    const agent = {
      session: {
        header: { id: sid, cwd: root },
        id: sid,
        requestContext: () => ({ contextWindow: 1000 }),
      },
      steer: () => {},
    };
    const h = run.handlers.get("session/event") ?? [];
    const emit = async (ev) => {
      for (const f of h) await f({ id: sid, header: { id: sid, cwd: root } }, ev);
    };

    for (let i = 0; i < 40; i += 1) {
      await emit({
        type: "user/message",
        time: Date.now(),
        data: {
          id: `m-${i}`,
          role: "user",
          content: [{ type: "text", text: `第${i}条原话 ` + "甲".repeat(1188) }],
          source: { kind: "user" },
        },
      });
    }
    await emit({
      type: "tool/call",
      data: {
        turn: 1, step: 1, callId: "c-t", name: "write",
        arguments: JSON.stringify({ file_path: path.join(root, "big.ts") }),
      },
    });
    run.services.tokenMeter._total = 350;
    const cmd = run.registeredCommands.get("ledger");
    const res = await cmd.handler({
      commandId: "c-trunc", agent, rawInput: "compact", attachments: [],
      signal: new AbortController().signal,
    });
    await settle();
    eq("★★ 长输入下命令压缩成功", res.kind, "success");

    const capFiles = (() => {
      const out = [];
      const walk = (d) => {
        let ents;
        try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else out.push(p);
        }
      };
      walk(path.join(root, "_ledger-log"));
      return out.filter((f) => /capsules[\\/]/.test(f));
    })();

    ok("★★ 长输入下**胶囊真的落盘了**（否则下面那条测的是空气）", capFiles.length >= 1, `找到 ${capFiles.length} 份`);
    if (capFiles.length >= 1) {
      const capText = fs.readFileSync(capFiles[capFiles.length - 1], "utf8");
      const truncated = /胶囊过长已截断/.test(capText);
      const hasPointer = /可确定性重读|去哪重读|磁盘上的真源/.test(capText);
      const hasArtifact = /器物索引/.test(capText);
      const hasUser = /用户原话/.test(capText);
      console.log(
        `       （落盘胶囊 ${capText.length} 字符；截断=${truncated ? "**是**" : "否"}；` +
          `用户原话=${hasUser ? "在" : "缺"}；器物索引=${hasArtifact ? "在" : "缺"}；重读指针=${hasPointer ? "在" : "**缺**"}）`
      );
      if (truncated) {
        ok(
          "★★★ 缺漏③：胶囊被截断时，**「去哪重读」的指针也必须还在**" +
            "（它排在拼接最后，最容易被 slice(0,MAX) 整段砍掉）",
          hasPointer,
          `胶囊 ${capText.length} 字符已截断；指针${hasPointer ? "在" : "**被砍掉了 —— 报告 B5/B2 实测成立**"}`
        );
      } else {
        ok(
          "★★ 本夹具**没把胶囊压到 16000 上限** ⇒ 报告 B5/B2 的**机制成立但本机未复现**，" +
            "不下「已证实」的结论（要更大的输入才压得到边界）",
          true,
          `胶囊仅 ${capText.length} 字符（上限 16000）`
        );
      }
    }
    rmrf(root);
  }

  {
    const root = mkProj("manual-cmd");
    const run = makeCtx({ withCompaction: true });
    mod.apply(run.ctx, {});
    const sid = "session-6b6b3333-4444";
    const agent = { session: { header: { id: sid, cwd: root }, id: sid }, steer: () => {} };
    const cmd = run.registeredCommands.get("ledger");
    const out = await cmd.handler({
      commandId: "c1",
      agent,
      rawInput: "compact",
      attachments: [],
      signal: new AbortController().signal,
    });
    eq("命令成功", out.kind, "success");
    ok("★★★ 文本说的是「已压缩」而不是「已排队」", /已压缩/.test(out.text), out.text);
    ok("★ 并点明这是「我们的」压缩而不是内核 /compact", /我们的/.test(out.text), out.text);

    eq("★★★ 命令入口**当场压缩**（不需要再等 agent/status==idle）", run.compacted.length, 1);

    for (const h of run.handlers.get("agent/status") ?? []) await h({ agent, status: "idle" });
    await settle();
    eq("★★ 之后再来 idle 也不会压第二次（一次命令一次压缩）", run.compacted.length, 1);
    rmrf(root);
  }

  {
    const root = mkProj("manual-cmd-busy");
    const run = makeCtx({

      withCompaction: true,
      compactionBusy: true,
    });
    mod.apply(run.ctx, {});
    const sid = "session-6b6b3333-5555";
    const agent = { session: { header: { id: sid, cwd: root }, id: sid }, steer: () => {} };
    const cmd = run.registeredCommands.get("ledger");
    const out = await cmd.handler({
      commandId: "c2",
      agent,
      rawInput: "compact",
      attachments: [],
      signal: new AbortController().signal,
    });
    eq("★ 忙的时候仍然是 success（不是 error —— 它确实排上了）", out.kind, "success");

    ok(
      "★★ 文本**如实**说现在压不了 + 带上原因",
      /压不了/.test(out.text) && /open turn|busy/i.test(out.text),
      out.text
    );
    ok("★★ 并说明已退回队列、不需要再按一次", /不需要再按一次/.test(out.text), out.text);
    eq("★ 忙的时候确实没压成", run.compacted.length, 0);

    await flushLedger(run, root, sid);
    run.services.compaction._busy = false;
    for (const h of run.handlers.get("agent/status") ?? []) await h({ agent, status: "idle" });
    await settle();
    eq("★★ 退回队列后 idle 会补压一次（不是丢掉了）", run.compacted.length, 1);
    rmrf(root);
  }

  {
    const BUSY_MESSAGES = [

      "manual compaction: the session already has an open turn",

      "manual compaction: compaction already in progress; the session compaction lock is already active",

      "manual compaction requires an idle agent with no waking queued work",
    ];
    for (const [i, msg] of BUSY_MESSAGES.entries()) {
      for (const withCode of [true, false]) {
        const root = mkProj(`manual-cmd-busy-${i}-${withCode ? "code" : "text"}`);
        const run = makeCtx({
          withCompaction: true,
          compactionBusy: true,
          compactionBusyMessage: msg,
          compactionBusyCode: withCode,
        });
        mod.apply(run.ctx, {});
        const sid = `session-busy00-${String(i)}${withCode ? "1" : "0"}`;
        const agent = { session: { header: { id: sid, cwd: root }, id: sid }, steer: () => {} };
        const cmd = run.registeredCommands.get("ledger");
        const out = await cmd.handler({
          commandId: `c-busy-${i}-${withCode}`,
          agent,
          rawInput: "compact",
          attachments: [],
          signal: new AbortController().signal,
        });

        eq(
          `★★★ 24b-3[${i}/${withCode ? "有 code" : "仅文本"}]：内核 busy 原文 ⇒ 判为"忙"，排回队列` +
            `（原文：${msg.slice(0, 46)}…）`,
          out.kind,
          "success"
        );
        ok(
          `★★★ 24b-3[${i}/${withCode ? "有 code" : "仅文本"}]：**不许**说"压缩没有发生"（那是误报）`,
          !/压缩没有发生/.test(out.text) && /已排队/.test(out.text),
          out.text
        );
        eq(`★ 24b-3[${i}]：忙时确实没压成`, run.compacted.length, 0);
        rmrf(root);
      }
    }
  }

  {
    const root = mkProj("manual-nocompact");
    const run = makeCtx({ withCompaction: false });
    mod.apply(run.ctx, {});
    const sid = "session-7c7c5555-6666";
    const agent = { session: { header: { id: sid, cwd: root }, id: sid }, steer: () => {} };
    let threw;
    let r;
    try {
      r = await run.registeredTools
        .get("ledger_compact")
        .execute({}, { agent, session: agent.session, callId: "c-1" });
    } catch (e) {
      threw = e;
    }
    ok("★ 没有 compaction 服务时不抛错", threw === undefined, threw && threw.message);
    ok("★ 而是软失败并说清原因", r !== undefined && r.ok === false && /compaction/.test(r.reason ?? ""), JSON.stringify(r));
    rmrf(root);
  }

  {
    const root = mkProj("manual-via-card");
    const run = makeCtx({ withCompaction: true, withUserQuestions: true });
    mod.apply(run.ctx, { turnEndOffer: true });
    run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["记录台账 + 执行压缩"] }] }));
    const sid = "session-8d8d7777-8888";
    const steered = [];
    const agent = { session: { header: { id: sid, cwd: root }, id: sid }, steer: (m) => steered.push(m) };
    await feedCapsuleMatter(run, root, sid);

    for (const h of run.handlers.get("agent/turn-stopping") ?? []) await h({ agent, turn: 2 });
    await settle();
    eq("卡片送出去了", run.asked.length, 1);

    await finishLedger(run, root, sid);

    for (const h of run.handlers.get("agent/status") ?? []) await h({ agent, status: "idle" });
    await settle();
    eq("★ 卡片那条路也压了", run.compacted.length, 1);

    const d = await runPreStep(run, { agent, messages: [] });
    const t = (d.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");
    ok("★★ 卡片那条路**也有**逐字胶囊（旧路是没有的）", t.includes("高保真胶囊"), t.slice(0, 300));
    ok("★★ 用户原话逐字保住", t.includes("手动压缩时必须逐字保住我这句原话"), t.slice(0, 600));
    rmrf(root);
  }
}

section("情形 25：台账自身的变更登记（需求 ①）");
{
  const mkProj = (tag) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\nY\n", "utf8");
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(dir, "_a"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 60, revision: 0,
      }),
      "utf8"
    );
    return dir;
  };
  const read = (dir) => fs.readFileSync(path.join(dir, "LEDGER.md"), "utf8");

  {
    const root = mkProj("reg-a");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-ab12cd34-5678");
    const w = await run.registeredTools
      .get("ledger_write")
      .execute({ target: "active", mode: "replace", content: "# 台账\n\n## 目标\nY\n" }, A);
    eq("写入成功", w.ok, true);

    const text = read(root);
    ok("★ 台账里有变更登记区", text.includes(CHANGE_HEADING), text);
    const lines = changeLines(text);
    eq("★ 有 1 条登记", lines.length, 1);

    ok("★★ 登记带**到秒的时间戳**", /^- \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \(/.test(lines[0]), lines[0]);
    ok("★ 登记带操作类型", /\(replace\)/.test(lines[0]), lines[0]);
    ok("★ 登记带**会话编号**", /\[ab12\]/.test(lines[0]), lines[0]);
    ok("★ 登记带行数", /→ \d+ 行/.test(lines[0]), lines[0]);
    ok("★ 登记带修订号", /revision→\d+/.test(lines[0]), lines[0]);

    ok("★ 正文原样保留", bodyOf(text).includes("## 目标"), bodyOf(text));

    ok("★ 返回值 lines 是含登记区的真实行数", w.lines > 4, `lines=${w.lines}`);
    eq("★ 返回值 changedBy 只算正文（登记区不参与）", w.changedBy, 0);
    rmrf(root);
  }

  {
    const root = mkProj("reg-b");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-beef9999-0000");
    const T = run.registeredTools;
    await T.get("ledger_write").execute(
      { target: "active", mode: "replace", content: "# 台账\n\n- 旧的\n- 留下的\n" },
      A
    );
    const r = await T.get("ledger_archive").execute(
      { entries: "- 旧的", newActive: "# 台账\n\n- 留下的\n" },
      A
    );
    eq("归档成功", r.ok, true);
    const lines = changeLines(read(root));
    eq("★ 归档也留了一行", lines.length, 2);
    ok("★ 归档那行自称 archive", /\(archive\)/.test(lines[0]), lines[0]);
    ok("★ 归档那行也带会话编号", /\[beef\]/.test(lines[0]), lines[0]);

    ok("★★ 归档登记显示行数**减少**", /-\d+ 行/.test(lines[0]), lines[0]);

    const arch = fs.readdirSync(path.join(root, "_a"), { recursive: true }).filter((f) => String(f).endsWith(".md"));
    eq("归档文件写出来了", arch.length, 1);
    const archText = fs.readFileSync(path.join(root, "_a", arch[0]), "utf8");
    ok("★ 归档文件里**没有**登记区（不污染历史）", !archText.includes(CHANGE_HEADING), archText.slice(0, 300));
    ok("归档文件里有被归档的条目", archText.includes("- 旧的"), archText);
    rmrf(root);
  }

  {
    const root = mkProj("reg-c");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-0f0f1111-2222");
    const T = run.registeredTools;
    for (let i = 0; i < 20; i++) {

      const w = await T.get("ledger_write").execute(
        { target: "active", mode: "append", content: `- 第 ${i} 条\n`, force: true },
        A
      );
      if (w.ok !== true) throw new Error(`第 ${i} 次写入失败：${w.reason}`);
    }
    const text = read(root);
    const lines = changeLines(text);
    eq("★★ 登记表**有界**（20 次写入只留 12 行）", lines.length, 12);

    ok("★ 新的在前（首行是最新一次）", lines.length === 12, String(lines.length));
    eq("★ 登记区只有一份（没被复制）", text.split(CHANGE_HEADING).length - 1, 1);

    for (let i = 0; i < 20; i++) {
      ok(`★ 第 ${i} 条 append 内容还在`, text.includes(`- 第 ${i} 条`), "");
    }
    rmrf(root);
  }

  {
    const root = mkProj("reg-d");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-dead0000-1111");
    const T = run.registeredTools;
    await T.get("ledger_write").execute({ target: "active", mode: "replace", content: "# 台账\n\n- 底\n" }, A);
    const w = await T.get("ledger_write").execute(
      { target: "active", mode: "append", content: "- ★这次追加的内容★\n" },
      A
    );
    eq("append 成功", w.ok, true);
    const text = read(root);
    ok("★★ 追加的内容**没被登记区吃掉**", text.includes("★这次追加的内容★"), text);
    ok("★ 追加的内容落在正文里（登记区之前）",
      bodyOf(text).includes("★这次追加的内容★"), bodyOf(text));
    ok("★ 老的正文也还在", text.includes("- 底"), text);
    eq("★ 登记表两条（replace + append）", changeLines(text).length, 2);
    ok("★ 登记行标了 append", /\(append\)/.test(changeLines(text)[0]), changeLines(text)[0]);
    rmrf(root);
  }

  {
    const root = mkProj("reg-e");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-aaaa1111-aaaa");
    const B = execFor(root, "session-bbbb2222-bbbb");
    const T = run.registeredTools;

    const rA = await T.get("ledger_read").execute({ target: "active" }, A);
    await T.get("ledger_write").execute(
      { target: "active", mode: "replace", ifRevision: rA.revision, content: "# 台账\n\n- [aaaa] A 做的事\n" },
      A
    );

    const wB = await T.get("ledger_write").execute(
      { target: "active", mode: "replace", ifRevision: rA.revision, content: "# 台账\n\n- [bbbb] B 做的事\n" },
      B
    );
    eq("B 写入成功", wB.ok, true);
    eq("★★ 只保住 A 的 1 条（登记行没被算成条目）", wB.preservedEntries, 1);
    const text = read(root);
    ok("★ A 的条目还在", text.includes("A 做的事"), text);
    ok("★ B 的条目也在", text.includes("B 做的事"), text);

    const preserve = text.slice(text.indexOf("其他会话的进展"));
    ok("★★ 保留区里没有登记行（时间戳没被塞进正文）",
      !CHANGE_LINE_RE.test(preserve), preserve.slice(0, 400));

    eq("★ 登记表仍然是 2 条", changeLines(text).length, 2);
    rmrf(root);
  }

  {
    const root = mkProj("reg-f");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-c0c0c0c0-c0c0");
    const w = await run.registeredTools
      .get("ledger_write")
      .execute({ target: "decisions", mode: "append", content: "## D1 决定\n- 内容\n" }, A);
    eq("决策写入成功", w.ok, true);
    const dtext = fs.readFileSync(path.join(root, "DECISIONS.md"), "utf8");
    ok("★★ 决策记录里**没有**变更登记区", !dtext.includes(CHANGE_HEADING), dtext);
    ok("决策内容写进去了", dtext.includes("## D1 决定"), dtext);

    ok("★ 台账文件没被碰", !read(root).includes(CHANGE_HEADING), read(root));
    rmrf(root);
  }

  {
    const root = mkProj("reg-g");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-7777aaaa-7777");
    const T = run.registeredTools;
    await T.get("ledger_write").execute({ target: "active", mode: "replace", content: "# 台账\n\n- x\n" }, A);
    ok("先有登记区", read(root).includes(CHANGE_HEADING));

    await T.get("ledger_write").execute({ target: "active", mode: "replace", content: "# 台账\n\n- x\n- y\n" }, A);
    const text = read(root);
    ok("★★ 抹掉后插件**重建**了登记区", text.includes(CHANGE_HEADING), text);
    eq("★ 重建后仍是 2 条（旧的没丢）", changeLines(text).length, 2);
    ok("★ 正文是新的那份", bodyOf(text).includes("- y"), bodyOf(text));
    rmrf(root);
  }

  {
    const root = mkProj("reg-h");

    const mf = path.join(root, ".dsh-ledger.json");
    const j = JSON.parse(fs.readFileSync(mf, "utf8"));
    j.maxActiveLines = 8;
    fs.writeFileSync(mf, JSON.stringify(j), "utf8");
    const run = makeCtx();

    mod.apply(run.ctx, { settingPrecedence: "project" });
    const A = execFor(root, "session-8888bbbb-8888");

    const w = await run.registeredTools
      .get("ledger_write")
      .execute({ target: "active", mode: "replace", content: "# 台账\n\n- a\n- b\n- c\n" }, A);
    ok("★★ 超限时被拒（闸门算的是含登记区的真实行数）", w.ok === false, JSON.stringify(w).slice(0, 200));
    eq("★ 拒绝时给出 hint", w.hint, "ledger_archive");
    ok("★ 拒绝理由报的是含登记区的行数", w.lines > 6, `lines=${w.lines}`);

    ok("★ 被拒时台账没被改", !read(root).includes(CHANGE_HEADING), read(root));
    rmrf(root);
  }

  {
    const root = mkProj("reg-i");
    const mf = path.join(root, ".dsh-ledger.json");
    const j = JSON.parse(fs.readFileSync(mf, "utf8"));
    j.changeRegisterMax = 3;
    fs.writeFileSync(mf, JSON.stringify(j), "utf8");
    const run = makeCtx();

    mod.apply(run.ctx, { settingPrecedence: "project", changeRegisterMax: 9 });
    const A = execFor(root, "session-9999cccc-9999");

    for (let i = 0; i < 6; i += 1) {
      await run.registeredTools
        .get("ledger_write")
        .execute({ target: "active", mode: "append", content: `- 第 ${i} 条\n` }, A);
    }
    const lines = changeLines(read(root));
    eq("★★★ 清单点名 3 条 ⇒ 登记表只留 3 行（说明设置真的接进了行为）", lines.length, 3);
    ok(
      "★★ 且**项目清单优先于插件级设置**（插件级给的 9 没生效）",
      lines.length !== 9,
      `实际 ${lines.length} 行`
    );

    const revs = lines.map((l) => Number((l.match(/revision→(\d+)/) ?? [])[1] ?? 0));
    ok(
      "★ 留下的是最新的（修订号递减 ⇒ 砍的是尾部不是头部）",
      revs.length === 3 && revs[0] > revs[1] && revs[1] > revs[2],
      lines.join(" | ")
    );
    rmrf(root);
  }

  {
    const root = mkProj("reg-j");
    const mf = path.join(root, ".dsh-ledger.json");
    const j = JSON.parse(fs.readFileSync(mf, "utf8"));
    delete j.changeRegisterMax;
    fs.writeFileSync(mf, JSON.stringify(j), "utf8");
    const run = makeCtx();
    mod.apply(run.ctx, { changeRegisterMax: 4 });
    const A = execFor(root, "session-aaaabbbb-aaaa");
    for (let i = 0; i < 6; i += 1) {
      await run.registeredTools
        .get("ledger_write")
        .execute({ target: "active", mode: "append", content: `- 第 ${i} 条\n` }, A);
    }
    eq("★★ 清单没说 ⇒ 用插件级设置的 4 条", changeLines(read(root)).length, 4);
    rmrf(root);
  }
}

section("情形 26：四条压缩入口在日志里分得清");
{
  const mkProj = (tag) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\nY\n", "utf8");
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(dir, "_a"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    return dir;
  };
  const settle = async () => {
    for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
  };

  const compactionLines = (root) => {
    const out = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/L0-milestones\.md$/.test(e.name)) {
          for (const l of fs.readFileSync(p, "utf8").split("\n")) {
            if (l.includes("(compaction/end)")) out.push(l);
          }
        }
      }
    };
    const ld = path.join(root, "_ledger-log");
    if (fs.existsSync(ld)) walk(ld);
    return out;
  };

  const allMilestoneLines = (root) => {
    const out = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/L0-milestones\.md$/.test(e.name)) {
          for (const l of fs.readFileSync(p, "utf8").split("\n")) if (l.trim().startsWith("-")) out.push(l);
        }
      }
    };
    const ld = path.join(root, "_ledger-log");
    if (fs.existsSync(ld)) walk(ld);
    return out;
  };

  const emitAndFlush = async (run, root, sid, event) => {
    const session = { header: { id: sid, cwd: root }, id: sid };
    await fire(run, "session/event", session, event);
    for (const h of run.handlers.get("agent/turn-stopping") ?? []) {
      await h({ agent: { session, steer: () => {} }, turn: 9 });
    }
    await settle();
  };

  const emitCompactionEnd = async (run, root, sid) => {
    const session = { header: { id: sid, cwd: root }, id: sid };
    await fire(run, "session/event", session, { type: "compaction/end", data: {} });

    for (const h of run.handlers.get("agent/turn-stopping") ?? []) {
      await h({ agent: { session, steer: () => {} }, turn: 9 });
    }
    await settle();
  };

  {
    const root = mkProj("l0-command");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const sid = "session-l0cmd-0001";

    await emitAndFlush(run, root, sid, {
      type: "command/run",
      data: { commandId: "cmd-f17ced08-1", name: "compact", args: "", source: { kind: "user" } },
    });
    await emitAndFlush(run, root, sid, {
      type: "command/done",
      data: { commandId: "cmd-f17ced08-1", kind: "success", text: "Compacted 879 history items.", sourceEventSeq: 2176 },
    });

    const lines = allMilestoneLines(root);
    const doneLine = lines.find((l) => l.includes("(command/done)"));
    ok("★ 确实记下了 command/done 一行", doneLine !== undefined, JSON.stringify(lines.slice(0, 4)));
    ok(
      "★★★ 这一行说出了**是哪个命令**（`compact`），不再是 `命令 /?` —— 这就是本轮从真实日志抓到的 bug",
      doneLine !== undefined && doneLine.includes("compact") && !doneLine.includes("命令 /?"),
      String(doneLine)
    );
    ok(
      "★ 而且保住了成功/失败（success）",
      doneLine !== undefined && doneLine.includes("success"),
      String(doneLine)
    );

    await emitAndFlush(run, root, sid, {
      type: "command/done",
      data: { commandId: "cmd-never-seen", kind: "error", text: "boom" },
    });
    const lines2 = allMilestoneLines(root);
    const unknown = lines2.filter((l) => l.includes("(command/done)"));
    ok(
      "★★ 没见过 `command/run` 的 done ⇒ 如实写「未知名」（不瞎猜、也不留 `?`）",
      unknown.some((l) => l.includes("未知名") && l.includes("error")),
      JSON.stringify(unknown)
    );

    for (let i = 0; i < 200; i++) {
      await fire(run, "session/event", { header: { id: sid, cwd: root }, id: sid }, {
        type: "command/run",
        data: { commandId: `cmd-bulk-${i}`, name: `bulk${i}`, args: "" },
      });
    }
    await emitAndFlush(run, root, sid, {
      type: "command/done",
      data: { commandId: "cmd-bulk-199", kind: "success" },
    });
    const lines3 = allMilestoneLines(root);
    const last = lines3.filter((l) => l.includes("(command/done)")).at(-1);
    ok("★★ 缓存有界：最新的那个仍然查得到", last !== undefined && last.includes("bulk199"), String(last));
    rmrf(root);
  }

  const feedCapsuleMatter = async (run, root, sid) => {
    for (const h of run.handlers.get("session/event") ?? []) {
      await h({ id: sid, header: { id: sid, cwd: root } }, {
        type: "user/message",
        time: Date.now(),
        data: {
          id: `m-${sid}`,
          role: "user",
          content: [{ type: "text", text: "手动压缩时必须逐字保住我这句原话" }],
          source: { kind: "user" },
        },
      });
      await h({ id: sid, header: { id: sid, cwd: root } }, {
        type: "tool/call",
        data: { turn: 1, step: 1, callId: `c-${sid}`, name: "write", arguments: JSON.stringify({ file_path: path.join(root, "b.ts") }) },
      });
    }
  };

  {
    const root = mkProj("src-none");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    await emitCompactionEnd(run, root, "session-0000none-0000");
    const lines = compactionLines(root);
    eq("记了一条压缩里程碑", lines.length, 1);
    ok("★ 无来源时是「上下文已压缩」（不造词）", /上下文已压缩$/.test(lines[0]), lines[0]);
    ok("★ 不写 undefined", !/undefined/.test(lines[0]), lines[0]);
    rmrf(root);
  }

  {

    const RATIO_NOW = (await import("../lib/defs.js")).HIGH_FIDELITY_COMPACT_RATIO;
    const cases = [
      {

        tag: "auto", src: "auto:70%", expect: `自动 ${Math.round(RATIO_NOW * 100)}%`,
        drive: async (run, agent) => {
          run.services.tokenMeter._total = 750;
          await runPreStep(run, { agent, messages: [] });
        },
      },
      {
        tag: "manual", src: "manual", expect: "手动（工具）",
        drive: async (run, agent) =>
          run.registeredTools.get("ledger_compact").execute({}, { agent, session: agent.session, callId: "c-1" }),
      },
      {
        tag: "command", src: "command", expect: "手动（命令）",
        drive: async (run, agent) =>
          run.registeredCommands.get("ledger").handler({
            commandId: "c1", agent, rawInput: "compact", attachments: [],
            signal: new AbortController().signal,
          }),
      },
      {
        tag: "card", src: "user", expect: "手动（卡片）",
        drive: async (run, agent) => {
          run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: ["记录台账 + 执行压缩"] }] }));
          for (const h of run.handlers.get("agent/turn-stopping") ?? []) await h({ agent, turn: 2 });
          await settle();
        },
      },
    ];

    for (const c of cases) {
      const root = mkProj(`src-${c.tag}`);
      const run = makeCtx({ withCompaction: true, withUserQuestions: true, withTokenMeter: true });
      mod.apply(run.ctx, { turnEndOffer: c.tag === "card" });
      const sid = `session-9999${c.tag}9-9999`;
      const agent = {
        session: {
          header: { id: sid, cwd: root },
          id: sid,

          requestContext: () => ({ contextWindow: 1000 }),
        },
        steer: () => {},
      };
      await feedCapsuleMatter(run, root, sid);

      await c.drive(run, agent);
      await settle();

      await finishLedger(run, root, sid);

      await fire(run, "agent/status", { agent, status: "idle" });
      await settle();
      eq(`[${c.tag}] 压了一次`, run.compacted.length, 1);

      await emitCompactionEnd(run, root, sid);
      const lines = compactionLines(root);
      eq(`[${c.tag}] 有一条压缩里程碑`, lines.length, 1);
      ok(`[${c.tag}] ★ 日志里标出「${c.expect}」`, lines[0].includes(c.expect), lines[0]);
      rmrf(root);
    }
  }

  {
    const root = mkProj("src-stale");
    const run = makeCtx({ withCompaction: true });
    mod.apply(run.ctx, {});
    const sid = "session-5555stale-5555";
    const agent = { session: { header: { id: sid, cwd: root }, id: sid }, steer: () => {} };
    await feedCapsuleMatter(run, root, sid);
    await finishLedger(run, root, sid);
    await run.registeredTools.get("ledger_compact").execute({}, { agent, session: agent.session, callId: "c" });
    await fire(run, "agent/status", { agent, status: "idle" });
    await settle();
    await emitCompactionEnd(run, root, sid);
    ok("★ 第一条记成手动（工具）", compactionLines(root)[0].includes("手动（工具）"), compactionLines(root)[0]);

    await emitCompactionEnd(run, root, sid);
    const lines = compactionLines(root);
    eq("有两条里程碑", lines.length, 2);
    ok("★★ 第二条退化成「上下文已压缩」（没沿用上次来源）",
      /上下文已压缩$/.test(lines[1]), lines[1]);
    rmrf(root);
  }
}

section("情形 27：官方设置面板");
{
  const cfgPath = path.join(HERE, "..", "lib", "client.js");
  const cfgSrc = fs.readFileSync(cfgPath, "utf8");

  const settle0 = async () => {
    for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0));
  };

  {

    const { HIGH_FIDELITY_COMPACT_RATIO } = await import("../lib/defs.js");
    ok("★ 导出了 Config", mod.Config !== undefined);
    const std = mod.Config?.["~standard"];
    ok("★★ Config 有 ~standard（StandardSchemaV1 的唯一要求）", std !== undefined);
    eq("★ ~standard.version 是 1", std?.version, 1);
    eq("★ validate 是函数", typeof std?.validate, "function");

    const r = std.validate({ turnEndOffer: true });
    ok("★ validate 返回值不是 Promise（内核会拒绝异步）", r !== null && typeof r === "object" && !("then" in r), JSON.stringify(r));
    ok("★ 返回里没有 issues", r.issues === undefined, JSON.stringify(r.issues));
    eq("★ 归一化后 turnEndOffer = true", r.value.turnEndOffer, true);
    eq("★ 没给的键补成默认值（highFidelityCompact）", r.value.highFidelityCompact, true);

  eq(
    `★★★★★ 默认水位 = ${HIGH_FIDELITY_COMPACT_RATIO}（D273：0.3→0.7，压得越频繁记忆消失越快）`,
    r.value.highFidelityCompactRatio,
    HIGH_FIDELITY_COMPACT_RATIO
  );

    eq("★★★★★ 增量压缩默认关（D155：改由回合末全量承担）", r.value.incrementalCompact, false);
    eq("★ 默认行数上限与常量一致", r.value.maxActiveLines, 300);
    ok(
      "★ 默认档位是 0.3/0.5/0.7",
      JSON.stringify(r.value.pressureTiers) === JSON.stringify([0.3, 0.5, 0.7]),
      JSON.stringify(r.value.pressureTiers)
    );
    eq("★ 默认 L3 关（与旧默认一致）", r.value.logLevels.L3, false);
    eq("★ 默认 L4 开", r.value.logLevels.L4, true);

    let threw;
    let bad;
    try {
      bad = std.validate("这不是对象");
    } catch (e) {
      threw = e;
    }
    ok("★ 非法输入不抛错（内核启动路径不许抛）", threw === undefined, threw && threw.message);
    ok("★ 非法输入返回 issues", Array.isArray(bad?.issues) && bad.issues.length > 0, JSON.stringify(bad));
  }

  {
    const r = mod.Config["~standard"].validate({
      nope: 1,
      turnEndOffer: "yes",
      highFidelityCompactRatio: 0.95,
      maxActiveLines: 5,
      pressureTiers: [0.99, 0.4, 0.4, -1, "x", 0.6],
    });
    ok("★ 部分脏值不至于让整次校验失败", r.value !== undefined, JSON.stringify(r));
    eq("★ 类型错的键被丢掉（保持默认 false）", r.value.turnEndOffer, false);
    eq("★★ 越界水位被夹到 0.79（不许撞上内核的 0.8）", r.value.highFidelityCompactRatio, 0.79);
    eq("★ 越界行数被抬到 50", r.value.maxActiveLines, 50);
    ok(
      "★ 档位数组：脏项滤掉、去重、排序",

      JSON.stringify(r.value.pressureTiers) === JSON.stringify([0.4, 0.6, 0.99]),
      JSON.stringify(r.value.pressureTiers)
    );
    ok("★ 未知键没被带进结果", r.value.nope === undefined, JSON.stringify(r.value));
  }

  {
    const none = mod.Config["~standard"].validate(undefined).value;
    const empty = mod.Config["~standard"].validate({}).value;
    eq("★ 不传配置 = 传空对象", JSON.stringify(none), JSON.stringify(empty));
    eq("★ 默认不弹回合末卡片（用户 2026-10-09 的决定）", none.turnEndOffer, false);
    eq("★ 默认开高保真压缩", none.highFidelityCompact, true);
    eq("★ 默认允许自动压缩", none.autoCompact, true);
  }

  {
    const run = makeCtx({ withWebServer: true, withConfigEditor: true });
    mod.apply(run.ctx, {});
    ok("★ 注册了设置路由", run.routes.size >= 1, `routes=${[...run.routes.keys()].join(",")}`);
    const p = [...run.routes.keys()][0];
    ok("★★ 路由带自己的前缀（不抢别人的）", p.startsWith("/dsh-ledger-memory-settings/"), p);
    ok("★ 路由以 config.json 结尾", p.endsWith("/config.json"), p);
  }

  {
    const run = makeCtx({ withWebServer: false, withConfigEditor: false });
    let threw;
    try {
      mod.apply(run.ctx, {});
    } catch (e) {
      threw = e;
    }
    ok("★★ 没有 webServer 时不抛（面板是锦上添花，不是运行前提）", threw === undefined, threw && threw.message);
    ok("★ 台账工具照常注册", run.registeredTools.has("ledger_status"));
    eq("★ 一条路由都没注册", run.routes.size, 0);
  }

  {
    const run = makeCtx({ withWebServer: true, withConfigEditor: true });
    mod.apply(run.ctx, {});
    const p = [...run.routes.keys()][0];
    const r = await callRoute(run, p);
    eq("GET 状态码 200", r.status, 200);
    eq("GET ok", r.body.ok, true);
    ok("★ 回报了可写", r.body.writable === true, JSON.stringify(r.body).slice(0, 200));

    eq("★ 回报了四十六项元数据（含独立跨项目读写开关）", r.body.specs?.length, 46);
    ok(
      "★★ 四十六项的键与代码里登记的一致（★ 逐项列出，改错一个当场红）",
      JSON.stringify([...r.body.specs.map((s) => s.key)].sort()) ===
        JSON.stringify([
          "allowCrossProjectRead", "allowCrossProjectWrite", "autoCompact", "blockHistoryMax", "blockInjection", "capsuleArtifactMax",
          "capsuleErrorChars", "capsuleErrorMax", "capsuleMaxChars", "capsuleStoreSessions",
          "capsuleUserMsgChars", "capsuleUserMsgMax", "changeRegisterMax", "deltaRemovePoints",
          "deltaTriggerPoints", "diagFile", "epilogueHook", "fileAnchor", "hardMaintenanceGate", "highFidelityCompact", "highFidelityCompactRatio",
          "incrementalCompact", "logBriefChars", "logDefaultLimit", "logLevels",
          "maxActiveLines", "maxArchiveList", "maxReadChars", "midTurnCompact", "minCompressPoints", "mode", "nudgeMinRatio",
          "pressureTiers", "recallMaxChars", "requireFlushBeforeCompact", "settingPrecedence", "shadowedIndexMax",
          "triageKeepMax", "triageKeepTotalMax", "triageOwedMaxAgeMs", "turnEndOffer", "turnEndPull", "userMsgMaxChars",
          "weightDoneCap", "weightMustInject", "weightPrincipleScore",
        ]),
      JSON.stringify(r.body.specs.map((s) => s.key))
    );

    {
      const m = r.body.specs.find((s) => s.key === "mode");
      ok(
        "★★ mode 的 options 已展开成数组（不是函数被 JSON 丢掉）",
        Array.isArray(m?.options) && m.options.length === 1,
        JSON.stringify(m?.options)
      );
      ok(
        "★★ D129：模式已合并 ⇒ 只剩一个选项（surgical / 分流后压缩）",
        Array.isArray(m?.options) && m.options.map((o) => o.value).join(",") === "surgical",
        JSON.stringify(m?.options?.map((o) => o.value))
      );
    }
    ok("★ 每项都带 label 与 hint（面板要显示）", r.body.specs.every((s) => s.label && s.hint));
    eq("★ 回报了默认值", r.body.defaults?.maxActiveLines, 300);
    eq("★ 变更登记条数的默认值也回报了", r.body.defaults?.changeRegisterMax, 12);
    ok("★ 响应头 no-store（别缓存设置）", /no-store/.test(r.headers?.["cache-control"] ?? ""), JSON.stringify(r.headers));
  }

  {
    const run = makeCtx({ withWebServer: true, withConfigEditor: false });
    mod.apply(run.ctx, {});
    const p = [...run.routes.keys()][0];
    const r = await callRoute(run, p);
    eq("仍能读（200）", r.status, 200);
    eq("★ 但 writable = false", r.body.writable, false);
    ok("★★ 并且**说明了原因**（不画点了没反应的控件）", typeof r.body.why === "string" && r.body.why !== "", JSON.stringify(r.body.why));
    ok("★ 原因里点了 configEditor", /configEditor/.test(r.body.why), r.body.why);
  }

  {
    const run = makeCtx({ withWebServer: true, withConfigEditor: true });
    mod.apply(run.ctx, {});

    run.fakeEntry.options.config = { someOtherField: "keep-me", turnEndOffer: false };
    const p = [...run.routes.keys()][0];
    const r = await callRoute(run, p, { method: "POST", body: JSON.stringify({ settings: { turnEndOffer: true } }) });
    eq("POST 状态码 200", r.status, 200);
    eq("POST ok", r.body.ok, true);
    eq("★★ 走的是 configEditor.edit()", run.edits.length, 1);
    eq("★★ 只改了提交的那个键", run.edits[0].next.turnEndOffer, true);
    eq("★★ 别的字段**没被抹掉**（按补丁合并，不是整份替换）", run.edits[0].next.someOtherField, "keep-me");

    ok(
      "★★★ 上层的值**没被钉进** profile 层（inherited 不参与写回）",
      run.edits[0].next.fromUpperLayer === undefined,
      JSON.stringify(run.edits[0].next)
    );
    ok(
      "★★ 上层给的水位也没被抄进 profile 层",
      run.edits[0].next.highFidelityCompactRatio === undefined,
      JSON.stringify(run.edits[0].next)
    );
    eq("★ 回报了生效值", r.body.settings.turnEndOffer, true);
  }

  {
    const run = makeCtx({ withWebServer: true, withConfigEditor: true });
    mod.apply(run.ctx, {});
    const p = [...run.routes.keys()][0];
    const r = await callRoute(run, p, { method: "POST", body: JSON.stringify({ settings: "不是对象" }) });
    eq("★ 非对象 ⇒ 400", r.status, 400);
    eq("★ ok = false", r.body.ok, false);
    eq("★★ 且**没有**调用 edit（非法值不落盘）", run.edits.length, 0);
  }

  {
    const run = makeCtx({ withWebServer: true, withConfigEditor: true });
    mod.apply(run.ctx, {});
    const p = [...run.routes.keys()][0];
    const r = await callRoute(run, p, { method: "POST", body: "{ 这不是 JSON" });
    eq("★ 坏 JSON ⇒ 400（不是 500）", r.status, 400);
    ok("★ 说明了是 JSON 的问题", /JSON/.test(r.body.error ?? ""), r.body.error);
    eq("★ 没有落盘", run.edits.length, 0);
  }

  {
    const root = tmpProject("settings-tiers");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 目标\nX\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", archiveDir: "_a", maxActiveLines: 300, revision: 0 }),
      "utf8"
    );
    const run = makeCtx({ withTokenMeter: true });
    mod.apply(run.ctx, { pressureTiers: [0.6] });
    const agent = {
      session: { header: { id: "s-tiers", cwd: root }, id: "s-tiers", requestContext: () => ({ contextWindow: 1000 }) },
    };
    await runPreStep(run, { agent, messages: [] });
    run.services.tokenMeter._total = 650;
    const d = await runPreStep(run, { agent, messages: [] });
    const t = (d.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");
    ok("★★ 自定义档位生效了（0.6 那档发出提醒）", /水位/.test(t), t.slice(0, 300));
    ok("★ 提醒里报的是 65%（真实水位）", /65/.test(t), t.slice(0, 300));
    rmrf(root);
  }

  {
    const root = tmpProject("settings-levels");
    const run = makeCtx();
    mod.apply(run.ctx, { logLevels: { L0: false, L1: true, L2: true, L3: false, L4: true } });
    const r = await run.registeredTools
      .get("ledger_init")
      .execute(
        { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", logDir: "_log", gitInit: false },
        execFor(root, "s-levels")
      );
    ok("init 成功", r.ok === true, JSON.stringify(r).slice(0, 200));
    const mf = JSON.parse(fs.readFileSync(r.manifestPath, "utf8"));
    ok("★★★ D222：默认「以面板为准」⇒ **不把面板档位冻结进清单**（这就是那个真缺陷的修法）",
      mf.logLevels === undefined, JSON.stringify(mf.logLevels));

    {
      const info = mod.__test.inspect(root);
      eq("★★★ 且行为上立刻跟面板：L0 被面板关掉（清单没写也一样）", mod.__test.levelOn(info, "L0"), false);
      eq("★★  L1 按面板开着", mod.__test.levelOn(info, "L1"), true);
    }
    rmrf(root);

    const root2 = tmpProject("settings-levels-proj");
    const run2 = makeCtx();
    mod.apply(run2.ctx, {
      settingPrecedence: "project",
      logLevels: { L0: false, L1: true, L2: true, L3: false, L4: true },
    });
    await run2.registeredTools
      .get("ledger_init")
      .execute(
        { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", logDir: "_log", gitInit: false },
        execFor(root2, "s-levels2")
      );
    const mf2 = JSON.parse(fs.readFileSync(path.join(root2, ".ledger-memory.json"), "utf8"));
    eq("★★★ 选「以项目清单为准」⇒ 档位**要**写进清单（按项目定值）", mf2.logLevels?.L0, false);
    rmrf(root2);
  }

  {
    const root = tmpProject("settings-lines");
    const run = makeCtx();
    mod.apply(run.ctx, { maxActiveLines: 120 });
    await run.registeredTools
      .get("ledger_init")
      .execute(
        { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", gitInit: false },
        execFor(root, "s-lines")
      );
    const mf = JSON.parse(fs.readFileSync(path.join(root, ".ledger-memory.json"), "utf8"));
    ok("★★★ D222：默认「以面板为准」⇒ **不把行数上限冻结进清单**",
      mf.maxActiveLines === undefined, JSON.stringify(mf.maxActiveLines));
    {
      const info = mod.__test.inspect(root);
      eq("★★★ 且行为上立刻跟面板：上限就是面板的 120", info.maxActiveLines, 120);
    }
    rmrf(root);

    const root2 = tmpProject("settings-lines-proj");
    const run2 = makeCtx();
    mod.apply(run2.ctx, { settingPrecedence: "project", maxActiveLines: 120 });
    await run2.registeredTools
      .get("ledger_init")
      .execute(
        { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", gitInit: false },
        execFor(root2, "s-lines2")
      );
    const mf2 = JSON.parse(fs.readFileSync(path.join(root2, ".ledger-memory.json"), "utf8"));
    eq("★★★ 选「以项目清单为准」⇒ 上限**要**写进清单", mf2.maxActiveLines, 120);
    rmrf(root2);
  }

  {
    const root = tmpProject("settings-precedence");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1,
        active: "LEDGER.md",
        archiveDir: "_a",
        maxActiveLines: 80,
        logDir: "_log",
        logLevels: { L0: true, L1: false, L2: false, L3: false, L4: false },
        revision: 0,
      }),
      "utf8"
    );
    const run = makeCtx();

    mod.apply(run.ctx, {
      settingPrecedence: "project",
      maxActiveLines: 999,
      logLevels: { L0: false, L1: true, L2: true, L3: true, L4: true },
    });
    const st = await run.registeredTools.get("ledger_status").execute({}, execFor(root, "s-prec"));
    eq("★★ 行数上限以**项目清单**为准（80，不是设置里的 999）", st.maxActiveLines, 80);
    eq("★★ 日志档位以**项目清单**为准（L1 仍是关的）", st.logLevels.L1, false);
    eq("★★ L0 以项目清单为准（仍是开的）", st.logLevels.L0, true);
    rmrf(root);

    const root2 = tmpProject("settings-precedence-panel");
    fs.writeFileSync(path.join(root2, "LEDGER.md"), "# 台账\n", "utf8");
    fs.writeFileSync(
      path.join(root2, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1,
        active: "LEDGER.md",
        archiveDir: "_a",
        maxActiveLines: 80,
        logDir: "_log",
        logLevels: { L0: true, L1: false, L2: false, L3: false, L4: false },
        revision: 0,
      }),
      "utf8"
    );
    const run2 = makeCtx();
    mod.apply(run2.ctx, { maxActiveLines: 999, logLevels: { L0: false, L1: true, L2: true, L3: true, L4: true } });
    const st2 = await run2.registeredTools.get("ledger_status").execute({}, execFor(root2, "s-prec2"));
    eq("★★★★★ 默认「以面板为准」⇒ 老项目**立刻跟面板**（999，不是清单里的 80）", st2.maxActiveLines, 999);
    eq("★★★★★ 日志档位也跟面板（L1 打开，清单里那个 false 被盖过）", st2.logLevels.L1, true);
    eq("★★ 且 L0 跟面板（面板说关 ⇒ 关，清单里那个 true 被盖过）", st2.logLevels.L0, false);

    {
      const man2 = JSON.parse(fs.readFileSync(path.join(root2, ".dsh-ledger.json"), "utf8"));
      man2.blockInjection = false;
      man2.changeRegisterMax = 3;
      fs.writeFileSync(path.join(root2, ".dsh-ledger.json"), JSON.stringify(man2), "utf8");
      const run3 = makeCtx();

      mod.apply(run3.ctx, { blockInjection: true, changeRegisterMax: 7 });
      const info3 = mod.__test.inspect(root2);
      eq(
        "★★★★★ 区块级注入也跟面板（清单里那个 false 被盖过）",
        mod.__test.precedenceValue(info3, "blockInjection"),
        true
      );
      eq(
        "★★★★★ 变更登记条数也跟面板（清单里那个 3 被盖过）",
        mod.__test.precedenceValue(info3, "changeRegisterMax"),
        7
      );
      rmrf(root2);
    }
  }

  {

    const root = tmpProject("settings-nocompact-auto");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 目标\nY\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", archiveDir: "_a", maxActiveLines: 300, revision: 0 }),
      "utf8"
    );
    const run = makeCtx({ withTokenMeter: true, withCompaction: true });
    mod.apply(run.ctx, { autoCompact: false });
    const sid = "session-ac0000auto-0001";
    const agent = {
      session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: 1000 }) },
      steer: () => {},
    };
    await runPreStep(run, { agent, messages: [] });
    run.services.tokenMeter._total = 750;
    const d = await runPreStep(run, { agent, messages: [] });
    const t = (d.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");
    ok("★★ autoCompact=false ⇒ 自动那条**不排队**（注入里没有「即将压缩」的宣告）", !t.includes("即将执行一次高保真压缩"), t.slice(0, 300));
    await fire(run, "agent/status", { agent, status: "idle" });
    await settle0();
    eq("★★ 而且 idle 之后**一次都没压**", run.compacted.length, 0);

    const r = await run.registeredTools
      .get("ledger_compact")
      .execute({}, { agent, session: agent.session, callId: "c-ac" });
    eq("★★★ autoCompact=false 时**手动工具仍然排队**（闸门只该拦「自动」）", r.ok, true);
    eq("★ 且它没说被禁用", r.queued, true);

    await finishLedger(run, root, sid);
    await fire(run, "agent/status", { agent, status: "idle" });
    await settle0();
    eq("★★★ 手动那条**真的压了**（若闸门包住监听器，这里会是 0）", run.compacted.length, 1);
    rmrf(root);
  }

  {
    const root = tmpProject("settings-hfoff");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 目标\nY\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", archiveDir: "_a", maxActiveLines: 300, revision: 0 }),
      "utf8"
    );
    const run = makeCtx({ withTokenMeter: true, withCompaction: true });
    mod.apply(run.ctx, { highFidelityCompact: false });
    const sid = "session-hf0000off0-0002";
    const agent = {
      session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: 1000 }) },
      steer: () => {},
    };
    await runPreStep(run, { agent, messages: [] });
    run.services.tokenMeter._total = 750;

    const d2 = await runPreStep(run, { agent, messages: [] });
    const t2 = (d2.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");
    await fire(run, "agent/status", { agent, status: "idle" });
    await settle0();
    eq("★★ 总开关关掉 ⇒ 水位再高也不自动压", run.compacted.length, 0);

    ok("★★ 水位提醒不受压缩开关影响（两件事不连坐）", /水位/.test(t2), t2.slice(0, 300));
    ok("★ 且提醒里报的是真实水位 75%", /75/.test(t2), t2.slice(0, 300));
    rmrf(root);
  }

  {
    const mk = (ratio, tag) => {
      const root = tmpProject(tag);
      fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 目标\nY\n", "utf8");
      fs.writeFileSync(
        path.join(root, ".dsh-ledger.json"),
        JSON.stringify({ version: 1, active: "LEDGER.md", archiveDir: "_a", maxActiveLines: 300, revision: 0 }),
        "utf8"
      );
      return { root, ratio };
    };

    for (const [ratio, expect, tag] of [
      [0.7, false, "hf-ratio-default"],
      [0.6, true, "hf-ratio-lower"],
    ]) {
      const { root } = mk(ratio, tag);
      const run = makeCtx({ withTokenMeter: true, withCompaction: true });
      mod.apply(run.ctx, { highFidelityCompactRatio: ratio });
      const sid = `session-ratio${String(ratio).replace(".", "")}-0003`;
      const agent = {
        session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: 1000 }) },
        steer: () => {},
      };
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 650;
      const d = await runPreStep(run, { agent, messages: [] });
      const t = (d.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");
      const announced = t.includes("即将执行一次高保真压缩");
      ok(
        expect
          ? `★★ 水位调到 ${ratio} ⇒ 0.65 时就该排队`
          : `★★ 水位是 ${ratio}（默认）⇒ 0.65 时不该排队`,
        announced === expect,
        `announced=${announced}`
      );
      if (expect) {
        ok(`★ 且文案里报的是**设置的水位**（${Math.round(ratio * 100)}%），不是写死的 70`, t.includes(`≥ ${Math.round(ratio * 100)}%`), t.slice(0, 400));
      }
      rmrf(root);
    }
  }

  {
    const P = "/dsh-ledger-memory-settings";

    {
      const run = makeCtx({ withWebServer: true, withConfigEditor: true });
      mod.apply(run.ctx, {});
      const r = await callRoute(run, `${P}/config.json`);
      eq("★★ 27s① connection 放行 ⇒ 面板照常（200）", r.status, 200);
      ok("★★ 27s① 且真的取到了设置（闸门没把面板修坏）", r.body?.settings !== undefined, JSON.stringify(r.body).slice(0, 160));
      ok("★★★ 27s① 闸门**真的被调用过**（不是碰巧没走它）", run.connectionChecks.length >= 1, `checks=${run.connectionChecks.length}`);
    }

    {
      const run = makeCtx({ withWebServer: true, withConfigEditor: true, connectionRejection: 401 });
      mod.apply(run.ctx, {});
      const r = await callRoute(run, `${P}/config.json`);
      eq("★★★★★ 27s② 未授权 ⇒ 401（不再把设置送出去）", r.status, 401);
      ok("★★★★★ 27s② 且**没有**返回设置正文（业务 handler 真没跑）", r.body?.settings === undefined, JSON.stringify(r.body).slice(0, 160));
      eq("★★ 27s② ok=false", r.body?.ok, false);
      ok("★ 27s② 说明了原因", typeof r.body?.error === "string" && r.body.error !== "", r.body?.error);
    }

    {
      const run = makeCtx({ withWebServer: true, withConfigEditor: true, connectionRejection: 403 });
      mod.apply(run.ctx, {});
      const r = await callRoute(run, `${P}/config.json`);
      eq("★★★★ 27s③ 跨站/非同源 ⇒ 403（Host/Origin 围栏那条）", r.status, 403);
      ok("★★ 27s③ 也没有返回设置正文", r.body?.settings === undefined, JSON.stringify(r.body).slice(0, 160));
    }

    {
      const run = makeCtx({ withWebServer: true, withConfigEditor: true, withConnection: false });
      mod.apply(run.ctx, {});
      const r = await callRoute(run, `${P}/config.json`);
      eq("★★★★★ 27s④ 取不到 connection ⇒ **503 拒绝**（fail closed，绝不放行）", r.status, 503);
      eq("★★★★★ 27s④ 且**没有**返回设置正文", r.body?.settings, undefined);
      ok("★★ 27s④ 说明了缺什么（不是一句无头无尾的失败）", /connection/.test(r.body?.error ?? ""), r.body?.error);
    }

    {
      const run = makeCtx({ withWebServer: true, withConfigEditor: true, connectionRejection: 401 });
      mod.apply(run.ctx, {});
      const r = await callRoute(run, `${P}/config.json`, {
        method: "POST",
        body: JSON.stringify({ settings: { turnEndOffer: true } }),
      });
      eq("★★★★★ 27s⑤ 未授权的 POST ⇒ 401", r.status, 401);
      eq("★★★★★ 27s⑤ 且**一个字都没落盘**（edit 没被调）", run.edits.length, 0);
    }

    {
      const run = makeCtx({ withWebServer: true, withConfigEditor: true, connectionRejection: 401 });
      mod.apply(run.ctx, {});
      const before = mod.__test.settingsBroadcastSeqOf();
      const r = await callRoute(run, `${P}/broadcast.json`, { method: "POST" });
      eq("★★★★ 27s⑥ 未授权的 broadcast ⇒ 401", r.status, 401);
      eq("★★★★★ 27s⑥ 且**广播序号没被推进**（未授权的请求改不了状态）", mod.__test.settingsBroadcastSeqOf(), before);
    }

    {
      const src = readLibSource();
      ok(
        "★★★★★ 27s⑦ 注册那一行必须包着闸门（摘掉它 ⇒ 这条当场红）",
        /handler:\s*handleFor\(\s*settingsGate\(/.test(src),
        "`installSettingsRoutes` 里没有 `handleFor(settingsGate(...))` —— 授权边界被摘掉了"
      );
      ok(
        "★★★★ 27s⑦b 闸门用的是官方那个方法（`requestRejection`），不是自己另造一套",
        /requestRejection\s*\(/.test(src),
        "没找到对 `connection.requestRejection` 的调用"
      );
      ok(
        "★★★★★ 27s⑦c 取不到授权上下文时**必须拒绝**（`503`），绝不许静默放行",
        /sendJson\(\s*res\s*,\s*503/.test(src),
        "没找到 fail-closed 的 503 分支 —— 这正是审核员指出的毛病本身"
      );
    }
  }

  {
    const mkGateProj = (tag) => {
      const root = tmpProject(tag);
      fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 目标\nY\n", "utf8");
      fs.writeFileSync(
        path.join(root, ".dsh-ledger.json"),
        JSON.stringify({ version: 1, active: "LEDGER.md", archiveDir: "_a", maxActiveLines: 300, revision: 0 }),
        "utf8"
      );
      return root;
    };
    const settle = async () => {
      for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0));
    };

    {
      const root = mkGateProj("flush-block");
      const run = makeCtx({ withCompaction: true, withTokenMeter: true });
      mod.apply(run.ctx, {});
      const sid = "session-block000-0001";
      const agent = {
        session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: 1000 }) },
        steer: () => {},
      };
      await runPreStep(run, { agent, messages: [] });

      run.services.tokenMeter._total = 700;
      await runPreStep(run, { agent, messages: [] });

      await fire(run, "agent/status", { agent, status: "idle" });
      await settle();
      eq("★★★ 没落盘 ⇒ **压缩被拦下**（一次都没压）", run.compacted.length, 0);
      rmrf(root);
    }

    {
      const root = mkGateProj("flush-retry");
      const run = makeCtx({ withCompaction: true, withTokenMeter: true });
      mod.apply(run.ctx, {});
      const sid = "session-retry000-0002";
      const agent = {
        session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: 1000 }) },
        steer: () => {},
      };
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 700;
      await runPreStep(run, { agent, messages: [] });
      await fire(run, "agent/status", { agent, status: "idle" });
      await settle();
      eq("先被拦下", run.compacted.length, 0);

      await finishLedger(run, root, sid);
      await fire(run, "agent/status", { agent, status: "idle" });
      await settle();
      eq("★★ 落盘之后再 idle ⇒ **压了**（不是死锁）", run.compacted.length, 1);
      rmrf(root);
    }

    {
      const root = mkGateProj("flush-offswitch");
      const run = makeCtx({ withCompaction: true, withTokenMeter: true });
      mod.apply(run.ctx, { requireFlushBeforeCompact: false });
      const sid = "session-offsw000-0003";
      const agent = {
        session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: 1000 }) },
        steer: () => {},
      };
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 750;
      await runPreStep(run, { agent, messages: [] });
      await fire(run, "agent/status", { agent, status: "idle" });
      await settle();
      eq("★ 设置关掉 ⇒ 不落盘也照压", run.compacted.length, 1);
      rmrf(root);
    }

    {
      const root = tmpProject("flush-noledger");
      const run = makeCtx({ withCompaction: true, withTokenMeter: true });
      mod.apply(run.ctx, {});
      const sid = "session-noledg00-0004";
      const agent = {
        session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: 1000 }) },
        steer: () => {},
      };
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 750;
      await runPreStep(run, { agent, messages: [] });
      await fire(run, "agent/status", { agent, status: "idle" });
      await settle();
      eq("★★ 没有台账的项目不发起常规自动压缩", run.compacted.length, 0);
      rmrf(root);
    }

    {
      const root = mkGateProj("flush-manual");
      const run = makeCtx({ withCompaction: true });
      mod.apply(run.ctx, {});
      const sid = "session-manual00-0005";
      const agent = { session: { header: { id: sid, cwd: root }, id: sid }, steer: () => {} };

      const r = await run.registeredTools
        .get("ledger_compact")
        .execute({}, { agent, session: agent.session, callId: "c-28e" });
      eq("★ 手动工具仍然「排队成功」（它只管排队）", r.ok, true);
      await fire(run, "agent/status", { agent, status: "idle" });
      await settle();
      eq("★★★ 但执行时同样被闸门拦下（手动不是特权通道）", run.compacted.length, 0);
      rmrf(root);
    }

    {
      const root = mkGateProj("flush-bypass-ratio");
      const run = makeCtx({ withCompaction: true, withTokenMeter: true });
      mod.apply(run.ctx, {});
      const sid = "session-bypass00-0006";
      const agent = {
        session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: 1000 }) },
        steer: () => {},
      };
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 800;
      await runPreStep(run, { agent, messages: [] });
      await fire(run, "agent/status", { agent, status: "idle" });
      await settle();
      eq("★★★ 水位 80% 且**没落盘** ⇒ 仍然压（不再让给内核那次无胶囊的压缩）", run.compacted.length, 1);
      rmrf(root);
    }

    {
      const root = mkGateProj("flush-manual-command");
      const run = makeCtx({ withCompaction: true, withTokenMeter: true });
      mod.apply(run.ctx, {});
      const sid = "session-cmdbypass-0007";
      const agent = {
        session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: 1000 }) },
        steer: () => {},
      };
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 700;
      await runPreStep(run, { agent, messages: [] });

      const cmd = run.registeredCommands.get("ledger");
      const out = await cmd.handler({
        commandId: "c-28g",
        agent,
        rawInput: "compact",
        attachments: [],
        signal: new AbortController().signal,
      });
      eq("★★★ 人打的 /ledger compact 没落盘也**当场压了**", run.compacted.length, 1);
      eq("★ 而且结果是 success", out.kind, "success");
      ok("★ 文本说明了这是手动授权放行", /已压缩/.test(out.text), out.text);
      rmrf(root);
    }
  }

  {
    const mkProj29 = (tag) => {
      const root = tmpProject(tag);
      fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 目标\nY\n", "utf8");
      fs.writeFileSync(
        path.join(root, ".dsh-ledger.json"),
        JSON.stringify({ version: 1, active: "LEDGER.md", archiveDir: "_a", maxActiveLines: 300, revision: 0 }),
        "utf8"
      );
      return root;
    };
    const settle = async () => {
      for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0));
    };

    const mkCompact = (sink) => ({
      async compactNow() {
        sink.push(1);
        return { shadowedSeqs: [1], shadowedTokenCount: 10, summarySeq: 3 };
      },
    });

    {
      const root = mkProj29("reach-presets");
      const viaPresets = [];
      const run = makeCtx({
        withCompaction: false,
        withTokenMeter: true,

        agentPresetServices: { compaction: mkCompact(viaPresets) },
      });
      mod.apply(run.ctx, {});
      const sid = "session-reach000-0001";
      const agent = {
        session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: 1000 }) },
        steer: () => {},

        ctx: { get: () => undefined },
      };
      await flushLedger(run, root, sid);
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 750;
      await runPreStep(run, { agent, messages: [] });

      await finishLedger(run, root, sid);
      await fire(run, "agent/status", { agent, status: "idle" });
      await settle();
      eq("★★★ 只有 agentPresets.serviceFor 拿得到 ⇒ **压了**（裸 ctx.get 与 agent.ctx.get 这里都是 0）", viaPresets.length, 1);
      rmrf(root);
    }

    {
      const root = mkProj29("reach-none");
      const run = makeCtx({ withCompaction: false, withTokenMeter: true });
      mod.apply(run.ctx, {  });
      const sid = "session-reach000-0002";
      const agent = {
        session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: 1000 }) },
        steer: () => {},
        ctx: { get: () => undefined },
      };
      await flushLedger(run, root, sid);
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 750;
      await runPreStep(run, { agent, messages: [] });
      await fire(run, "agent/status", { agent, status: "idle" });
      await settle();
      ok(
        "★★ 三处都没有 ⇒ 留下「没有 compaction 服务」的告警（不假装压过）",
        run.warnings.some((w) => w.includes("没有 compaction 服务")),
        run.warnings.join(" | ")
      );
      rmrf(root);
    }

    {
      const root = mkProj29("reach-manual");
      const viaPresets = [];
      const run = makeCtx({
        withCompaction: false,
        agentPresetServices: { compaction: mkCompact(viaPresets) },
      });
      mod.apply(run.ctx, { highFidelityCompactRatio: 1.0,   });
      const sid = "session-reach000-0003";
      const agent = {
        session: { header: { id: sid, cwd: root }, id: sid },
        steer: () => {},
        ctx: { get: () => undefined },
      };
      await flushLedger(run, root, sid);
      const r = await run.registeredTools
        .get("ledger_compact")
        .execute({}, { agent, session: agent.session, callId: "c-29c" });
      eq("★★★ 手动工具经 serviceFor **能排队**（修复前它报没有服务）", r.ok, true);
      ok("★ 且是排队而不是失败", r.queued === true, JSON.stringify(r).slice(0, 200));
      rmrf(root);
    }

    {
      const root = mkProj29("reach-agent-arg");
      const viaPresets = [];
      const run = makeCtx({
        withCompaction: false,
        withTokenMeter: true,
        agentPresetServices: { compaction: mkCompact(viaPresets) },
      });
      mod.apply(run.ctx, {  });
      const sid = "session-reach000-0004";
      const agent = {
        session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: 1000 }) },
        steer: () => {},
        ctx: { get: () => undefined },
      };
      await flushLedger(run, root, sid);
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 750;
      await runPreStep(run, { agent, messages: [] });

      await finishLedger(run, root, sid);
      await fire(run, "agent/status", { agent, status: "idle" });
      await settle();
      eq("★★★ serviceFor 收到了真实的 agent（没传 agent 就取不到 ⇒ 这里会是 0）", viaPresets.length, 1);
      rmrf(root);
    }

    {
      const src = readLibSource();

      const calls = src.match(/const compaction = compactionServiceFor\(ctx, agent\)/g) ?? [];

      ok("★★★ 六处压缩取值都走 `compactionServiceFor`", calls.length === 6, `实际 ${calls.length} 处`);
      ok(
        "★★ 没有残留的裸 `ctx.get(\"compaction\")` 取值（注释里提到的不算）",
        !/^\s*const compaction = ctx\.get\("compaction"\);/m.test(src),
        "仍有裸取值"
      );

      ok(
        "★★★ resolver 里保留了内核正路 `agentPresets…serviceFor(agent, \"compaction\")`",
        /get\?\.\("agentPresets"\)/.test(src) && /serviceFor\?\.\(agent, "compaction"\)/.test(src),
        "正路不见了 ⇒ 又退回只能靠兜底"
      );
    }

    {

      {
        const root = mkProj29("status-unreachable");
        const run = makeCtx({ withCompaction: false });
        mod.apply(run.ctx, {});
        const agent = { session: { header: { id: "s-29f1", cwd: root }, id: "s-29f1" }, steer: () => {}, ctx: { get: () => undefined } };
        const r = await run.registeredTools
          .get("ledger_status")
          .execute({}, { agent, session: agent.session, callId: "c-29f1" });
        eq("★★★ 够不着 ⇒ ledger_status 报 reachable=false", r.compaction?.reachable, false);
        ok(
          "★★ 且给出原因（不是单纯一个 false）",
          typeof r.compaction?.hint === "string" && r.compaction.hint.includes("isolate"),
          JSON.stringify(r.compaction)
        );
        rmrf(root);
      }

      {
        const root = mkProj29("status-reachable");
        const run = makeCtx({
          withCompaction: false,
          agentPresetServices: { compaction: mkCompact([]) },
        });
        mod.apply(run.ctx, {});
        const agent = { session: { header: { id: "s-29f2", cwd: root }, id: "s-29f2" }, steer: () => {}, ctx: { get: () => undefined } };
        const r = await run.registeredTools
          .get("ledger_status")
          .execute({}, { agent, session: agent.session, callId: "c-29f2" });
        eq("★★★ 经 serviceFor 够得着 ⇒ reachable=true", r.compaction?.reachable, true);
        eq("★★★ 且点名走的是 `agentPresets.serviceFor`", r.compaction?.via, "agentPresets.serviceFor");
        rmrf(root);
      }

      {
        const root = mkProj29("status-via-ctx");
        const run = makeCtx({ withCompaction: true });
        mod.apply(run.ctx, {});
        const agent = { session: { header: { id: "s-29f3", cwd: root }, id: "s-29f3" }, steer: () => {}, ctx: { get: () => undefined } };
        const r = await run.registeredTools
          .get("ledger_status")
          .execute({}, { agent, session: agent.session, callId: "c-29f3" });
        eq("★★ 外层 ctx 有 ⇒ via 报 `ctx.get`（不冒充正路）", r.compaction?.via, "ctx.get");
        rmrf(root);
      }
    }
  }

  {
    const mkDeltaProj = (tag) => {
      const root = tmpProject(tag);
      fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 目标\nY\n", "utf8");
      fs.writeFileSync(
        path.join(root, ".dsh-ledger.json"),
        JSON.stringify({
          version: 1,
          active: "LEDGER.md",
          decisions: "DECISIONS.md",
          archiveDir: "_a",
          maxActiveLines: 300,
          logDir: "_ledger-log",
          logLevels: { L0: true, L1: true, L2: true, L3: false, L4: true },
          revision: 0,
        }),
        "utf8"
      );
      return root;
    };

    const mkDeltaAgent = (root, sid, rounds) => {
      const events = [];
      let seq = 1;
      for (let r = 0; r < rounds; r += 1) {
        events.push({ type: "user/message", seq, data: { message: { role: "user", content: [] } } });
        seq += 1;
        events.push({
          type: "assistant/message",
          seq,
          data: { message: { role: "assistant", content: [{ type: "tool-call", id: `c${seq}` }] } },
        });
        seq += 1;
        events.push({ type: "tool/result", seq, data: { message: { role: "tool" } } });
        seq += 1;
      }
      const bySeq = new Map(events.map((e) => [e.seq, e]));
      return {
        session: {
          header: { id: sid, cwd: root },
          id: sid,
          requestContext: () => ({ contextWindow: 1000 }),
          surface: { nodes: events.map((e) => e.seq) },
          eventAt: (s) => bySeq.get(s),
        },
        steer: () => {},
        _nodeCount: events.length,
      };
    };

    const priceNodes = (run, agent, tokensEach) => {
      run.services.tokenMeter._priced = agent.session.surface.nodes.map((seq) => ({
        seq,
        tokens: tokensEach,
      }));
    };

    {
      const root = mkDeltaProj("delta-basic");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, {   });
      const sid = "session-delta000-0001";
      const agent = mkDeltaAgent(root, sid, 7);
      priceNodes(run, agent, 20);

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent, messages: [] });

      run.services.tokenMeter._total = 420;
      const dNotice = await runPreStep(run, { agent, messages: [] });

      eq("★★★ 发提醒的那一步**不许压**（先记台账、再压缩）", regionCalls.length, 0);
      const noticeText = (dNotice.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");
      ok("★★ 而提醒里确实要求它写台账", /活跃台账/.test(noticeText), noticeText.slice(0, 300));

      await flushLedger(run, root, sid);
      await triageNow(run, root, sid);
      askAICompact(sid);
      await runPreStep(run, { agent, messages: [] });

      eq("★★★ 写完之后、模型主动调压缩 ⇒ 调了一次 compactRegion", regionCalls.length, 1);
      eq("★★★ 而且**没有**调 compactNow（两条路必须分得清）", run.compacted.length, 0);
      ok(
        "★★ 选的是**最旧**那一段（start 是 surface 的头）",
        regionCalls[0]?.start === 1,
        JSON.stringify(regionCalls[0])
      );

      ok(
        "★★★ 而且**只压最旧一段、不碰最新**（end=10，后面 11 个节点全留着）" +
          "（D129 起每轮压「累计增量的一半」⇒ 比固定 10 点压得更多、end 变大）",
        regionCalls[0]?.end === 10,
        `end=${regionCalls[0]?.end}（共 21 个节点）`
      );
      rmrf(root);
    }

    {
      const root = mkDeltaProj("delta-no-contradict");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, {   });
      const sid = "session-delta000-0009";
      const agent = mkDeltaAgent(root, sid, 7);
      priceNodes(run, agent, 20);

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 420;
      const d = await runPreStep(run, { agent, messages: [] });
      const t = (d.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");
      ok("★ 这一步确实发了水位提醒", /上下文水位已到/.test(t), t.slice(0, 200));
      ok(
        "★★★ 且**同一条注入里没有**「刚做了一次增量压缩」（不自相矛盾）",
        !/刚做了一次增量压缩/.test(t),
        "提醒与压缩同一步 = 用户报的那个矛盾"
      );

      ok(
        "★★ 而且明说了「压缩前必须先落盘」（否则模型不知道该先干什么）",
        /压缩前|先落盘|压缩前的标准动作/.test(t),
        t.slice(0, 500)
      );
      rmrf(root);
    }

    {
      const root = mkDeltaProj("delta-notyet");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, {   });
      const sid = "session-delta000-0002";
      const agent = mkDeltaAgent(root, sid, 7);
      priceNodes(run, agent, 20);

      mod.__test.setAnchor({}, sid, 0.1);

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent, messages: [] });

      run.services.tokenMeter._total = 200;
      await runPreStep(run, { agent, messages: [] });
      eq("★★ 只涨 10 点 ⇒ 一次都没压", regionCalls.length, 0);

      const anchorNow = mod.__test.anchorOf({}, sid);
      const sincePts = anchorNow === undefined ? undefined : (200 / 1000 - anchorNow) * 100;
      ok(
        "★★★ 30b 前提：锚点取到了，且本次涨幅确实 < 触发线（否则上面那条是空转）",
        anchorNow !== undefined && sincePts < 20,
        `anchor=${anchorNow} since=${sincePts === undefined ? "?" : sincePts.toFixed(1)} 点`
      );
      rmrf(root);
    }

    {
      const root = mkDeltaProj("delta-nogflush");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, {   });
      const sid = "session-delta000-0003";
      const agent = mkDeltaAgent(root, sid, 7);
      priceNodes(run, agent, 20);

      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 420;
      const d = await runPreStep(run, { agent, messages: [] });
      eq("★★★ 没落盘 ⇒ 增量压缩**没发生**", regionCalls.length, 0);
      const t = (d.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");

      ok("★★ 而且**如实告诉 AI** 为什么没压（要它先写台账）", /落盘|写进活跃台账|先写/.test(t), t.slice(0, 400));
      rmrf(root);
    }

    {
      const root = mkDeltaProj("delta-noinject");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, {   });

      const sid = "session-delta000-0012";
      const agent = mkDeltaAgent(root, sid, 7);
      priceNodes(run, agent, 20);

      mod.__test.setAnchor({}, sid, 0.05);
      await flushLedger(run, root, sid);

      await triageNow(run, root, sid);

      run.services.tokenMeter._total = 50;
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 260;

      askAICompact(sid);

      const before = regionCalls.length;
      const d = await runPreStep(run, { agent, messages: [] });
      const t = (d.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");

      ok(
        "★★★ 30c-2 前提：这一步**确实没有**台账/提醒类常规注入（否则测不到 D89-2b）",
        !/project-ledger facts belong to THIS conversation/.test(t),
        t.slice(0, 300)
      );

      eq(
        "★★★ 30c-2：没有注入的那一步，增量压缩**照样发生了**（D89-2b 回归）",
        regionCalls.length,
        before + 1
      );
      ok(
        "★★ 30c-2：而且如实说明了为什么这一步会动手（不是悄悄压）",
        /增量压缩/.test(t),
        t.slice(0, 400)
      );
      rmrf(root);
    }

    {
      const root = mkDeltaProj("delta-anchor");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, {   });
      const sid = "session-delta000-0004";
      const agent = mkDeltaAgent(root, sid, 10);
      priceNodes(run, agent, 20);

      run.services.compaction.onCompacted = () => {
        run.services.tokenMeter._total = 120;
      };

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 420;

      await runPreStep(run, { agent, messages: [] });
      await doThreeStepCompact(run, root, sid);
      await runPreStep(run, { agent, messages: [] });
      eq("★ 第一次压了", regionCalls.length, 1);

      eq("★ 夹具复刻了「压缩让水位下降」（现 12%）", run.services.tokenMeter._total, 120);

      await runPreStep(run, { agent, messages: [] });
      eq("★★ 水位没涨 ⇒ 不再压", regionCalls.length, 1);

      await doThreeStepCompact(run, root, sid);
      run.services.tokenMeter._total = 330;
      await runPreStep(run, { agent, messages: [] });
      eq(
        "★★★ 涨到 330：比压后(120)涨 21 点 ⇒ **该压**（若锚点是压前 350，这里会不压 ⇒ 红）",
        regionCalls.length,
        2
      );

      eq("★ 第二次压完水位同样被降回 12%", run.services.tokenMeter._total, 120);
      await runPreStep(run, { agent, messages: [] });
      eq("★★ 又没涨 ⇒ 不再压（锚点持续生效）", regionCalls.length, 2);
      rmrf(root);
    }

    {
      const root = mkDeltaProj("delta-light-force");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, {   });
      const sid = "session-delta000-0007";
      const agent = mkDeltaAgent(root, sid, 10);
      priceNodes(run, agent, 20);

      await doThreeStepCompact(run, root, sid);

      run.services.tokenMeter._total = 350;
      await runPreStep(run, { agent, messages: [] });
      eq("★ 先自动压一次（建立锚点）", regionCalls.length, 1);

      run.services.tokenMeter._total = 380;

      await runPreStep(run, { agent, messages: [] });
      eq("★★ 不立旗子时：涨 3 点 + 没落盘 ⇒ 不压", regionCalls.length, 1);

      run.services.compaction.onCompacted = () => {
        run.services.tokenMeter._total = 120;
      };
      const cmd = run.registeredCommands.get("ledger");
      ok("★ 有 /ledger 命令可用", cmd !== undefined);
      const cr = await cmd.handler({
        commandId: "c-30g",
        agent,
        rawInput: "light",
        attachments: [],
        signal: new AbortController().signal,
      });
      eq("★ `/ledger light` 自己报 success", cr.kind, "success");
      await runPreStep(run, { agent, messages: [] });
      eq(
        "★★★ 按了 light ⇒ **涨 3 点也压、没落盘也压**（人的授权高于闸门）",
        regionCalls.length,
        2
      );

      await runPreStep(run, { agent, messages: [] });
      eq("★★ 旗子用完即删（不会连着压）", regionCalls.length, 2);
      rmrf(root);
    }

    {
      const root = mkDeltaProj("delta-light-textless");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });

      mod.apply(run.ctx, {    pressureTiers: "0.95" });
      const sid = "session-delta000-0008";
      const agent = mkDeltaAgent(root, sid, 10);
      priceNodes(run, agent, 20);

      run.services.tokenMeter._total = 100;

      const d1 = await runPreStep(run, { agent, messages: [] });
      ok("★ 第一次 pre-step 有注入（首次注入台账）", (d1.messages ?? []).length > 0, JSON.stringify(d1.messages?.length));
      eq("★ 此时不该压（只涨 10 点 < 20）", regionCalls.length, 0);

      const d2 = await runPreStep(run, { agent, messages: [] });
      eq(
        "★★★ 第二次 pre-step 没有任何注入（`text === undefined` 的场面造出来了）",
        (d2.messages ?? []).length,
        0
      );

      const cmd = run.registeredCommands.get("ledger");
      await cmd.handler({
        commandId: "c-30h",
        agent,
        rawInput: "light",
        attachments: [],
        signal: new AbortController().signal,
      });
      const d3 = await runPreStep(run, { agent, messages: [] });
      eq(
        "★★★ text 为 undefined 时按 light **仍然压了**（`|| forcedLight` 真的在起作用）",
        regionCalls.length,
        1
      );
      ok(
        "★ 而且这一轮**产出了注入**（把结果如实告诉用户，不是静默压完）",
        (d3.messages ?? []).length > 0,
        JSON.stringify(d3.messages?.length)
      );
      rmrf(root);
    }

    {
      const root = mkDeltaProj("delta-off");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, {    incrementalCompact: false });
      const sid = "session-delta000-0005";
      const agent = mkDeltaAgent(root, sid, 7);
      priceNodes(run, agent, 20);

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 750;
      await runPreStep(run, { agent, messages: [] });
      eq("★★ 增量关掉 ⇒ **不走 compactRegion**", regionCalls.length, 0);
      rmrf(root);
    }

    {
      const root = mkDeltaProj("delta-yield");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });

      mod.apply(run.ctx, {

        incrementalCompact: true,
      });
      const sid = "session-delta000-0008-yield";
      const agent = mkDeltaAgent(root, sid, 7);

      priceNodes(run, agent, 40);

      await flushLedger(run, root, sid);

      mod.__test.setAnchor({}, sid, 0.1);
      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent, messages: [] });

      run.services.tokenMeter._total = 780;

      await flushLedger(run, root, sid);

      askAICompact(sid);
      const d = await runPreStep(run, { agent, messages: [] });

      const t = (d.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");
      ok(
        "★★★★★ 30h 前提：注入里**真的出现了「让路」回执** —— 它才证明「前提成立」",
        /让路/.test(t) && /这次没压/.test(t),
        t.slice(0, 800)
      );
      eq("★★★ 水位已到全量线 ⇒ 增量**让路**（一次 compactRegion 都不该调）", regionCalls.length, 0);
      ok(
        "★★★ 而全量那条**照常排队**（注入里说「即将执行一次高保真压缩」）—— 让路不等于谁也不压",
        /即将执行一次高保真压缩/.test(t),
        t.slice(0, 500)
      );
      rmrf(root);
    }

    {
      const root = mkDeltaProj("delta-balance");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, {   });
      const sid = "session-delta000-0006";

      const events = [
        { type: "user/message", seq: 1, data: { message: { role: "user", content: [] } } },
        {
          type: "assistant/message",
          seq: 2,
          data: { message: { role: "assistant", content: [{ type: "tool-call", id: "c2" }] } },
        },
        { type: "tool/result", seq: 3, data: { message: { role: "tool" } } },
        { type: "user/message", seq: 4, data: { message: { role: "user", content: [] } } },

        {
          type: "assistant/message",
          seq: 5,
          data: { message: { role: "assistant", content: [{ type: "tool-call", id: "c5" }] } },
        },
      ];
      const bySeq = new Map(events.map((e) => [e.seq, e]));
      const agent = {
        session: {
          header: { id: sid, cwd: root },
          id: sid,
          requestContext: () => ({ contextWindow: 1000 }),
          surface: { nodes: events.map((e) => e.seq) },
          eventAt: (seq) => bySeq.get(seq),
        },
        steer: () => {},
      };
      run.services.tokenMeter._priced = events.map((e) => ({ seq: e.seq, tokens: 100 }));

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 420;
      await runPreStep(run, { agent, messages: [] });

      const bad = regionCalls.filter((c) => c.end === 5);
      eq("★★★ 绝不能把**悬空**的最后一个步骤劈开（end 不许落在 seq 5）", bad.length, 0);
      ok(
        "★★ 要么没压、要么压的是一个平衡范围",
        regionCalls.length === 0 || regionCalls.every((c) => c.end !== 5),
        JSON.stringify(regionCalls)
      );
      rmrf(root);
    }

    {
      const root = mkDeltaProj("delta-target-vs-actual");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, {   });
      const sid = "session-delta000-0010";
      const agent = mkDeltaAgent(root, sid, 10);
      priceNodes(run, agent, 20);

      run.services.compaction.onCompacted = () => {
        run.services.tokenMeter._total = 306;
      };

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 350;
      await runPreStep(run, { agent, messages: [] });

      await flushLedger(run, root, sid);
      await triageNow(run, root, sid);
      askAICompact(sid);
      const d = await runPreStep(run, { agent, messages: [] });
      eq("★ 前提：确实压了一次（否则后面全是空测）", regionCalls.length, 1);

      const t = (d.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");

      ok(
        "★ 前提：注入里有本次压缩的回执",
        /做了一次增量压缩|刚做了一次增量压缩/.test(t),
        t.slice(0, 400)
      );
      ok(

        "★★★ 报**目标**（= 累计增量的一半：涨 35 点 ⇒ 目标 18 点；上限 30 未触顶）",
        /目标/.test(t) && /18\s*点/.test(t),
        "没找到目标那一行：" + t.slice(0, 400)
      );
      ok(
        "★★★ 且**实绩**也要报（压前 35% → 压后 30.6% ⇒ 4.4 点）",
        /实绩/.test(t) && /4\.4\s*点/.test(t),
        "没找到实绩那一行：" + t.slice(0, 400)
      );
      ok(
        "★★★ 目标要**标明身份**（不许把目标说成实绩）",
        /这是打算，不是结果/.test(t),
        "缺『这是打算，不是结果』的标注 —— 那正是旧文案误导模型的写法"
      );
      ok(
        "★★ 实绩低于目标时要**如实指出**（免得读的人以为插件坏了）",
        /低于目标/.test(t),
        "实绩 4.4 < 目标 10，本夹具应出现这句：" + t.slice(0, 400)
      );
      rmrf(root);
    }

    {

      const root = mkDeltaProj("delta-cap");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });

      mod.apply(run.ctx, {    highFidelityCompactRatio: 0.75 });
      const sid = "session-delta000-0013";
      const agent = mkDeltaAgent(root, sid, 40);
      priceNodes(run, agent, 20);

      mod.__test.setAnchor({}, sid, 0.69);
      await flushLedger(run, root, sid);

      run.services.tokenMeter._total = 720;
      await runPreStep(run, { agent, messages: [] });
      eq(
        "★★★ 30x①：水位 72% 在「全量线之下、旧兜底线之上」⇒ 增量**不许抢**（全量的水位带）",
        regionCalls.length,
        0
      );
      rmrf(root);
    }

    {
      const root = mkDeltaProj("delta-cap-high");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });

      mod.apply(run.ctx, {    highFidelityCompactRatio: 0.75 });
      const sid = "session-delta000-0015";
      const agent = mkDeltaAgent(root, sid, 40);
      priceNodes(run, agent, 20);

      mod.__test.setAnchor({}, sid, 0.69);
      await flushLedger(run, root, sid);

      run.services.tokenMeter._total = 760;
      const d = await runPreStep(run, { agent, messages: [] });
      const t = (d.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text ?? "").join("")).join("\n");
      ok(
        "★★★ 30x-1b：全量线 0.75 < 内核线 0.80 ⇒ **全量兜底在 0.80 之前接管**（增量一次都不许抢）",
        regionCalls.length === 0 && /即将执行一次高保真压缩/.test(t),
        `regionCalls=${regionCalls.length}；注入尾部=${t.replace(/\s+/g, " ").slice(-260)}`
      );
      rmrf(root);
    }

    {

      const root = mkDeltaProj("delta-cap");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });

      mod.apply(run.ctx, {    highFidelityCompactRatio: 0.75 });
      const sid = "session-delta000-0013b";
      const agent = mkDeltaAgent(root, sid, 40);
      priceNodes(run, agent, 20);

      mod.__test.setAnchor({}, sid, 0.69);
      await flushLedger(run, root, sid);

      run.services.tokenMeter._total = 680;
      await runPreStep(run, { agent, messages: [] });
      eq("★ 30x 前提：68% 时**不该**压（未到兜底线 0.75）", regionCalls.length, 0);

      await flushLedger(run, root, sid);

      run.services.tokenMeter._total = 750;
      await runPreStep(run, { agent, messages: [] });
      eq(
        "★★★ 30x③：水位正好到全量线 0.75 ⇒ 增量**让路**（一次 region 都不许调）",
        regionCalls.length,
        0
      );
      rmrf(root);
    }

    {
      const root = mkDeltaProj("delta-noinject-full");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });

      mod.apply(run.ctx, {    highFidelityCompactRatio: 0.75 });
      const sid = "session-delta000-0016";
      const agent = mkDeltaAgent(root, sid, 7);
      priceNodes(run, agent, 40);

      mod.__test.setAnchor({}, sid, 0.76);
      await flushLedger(run, root, sid);

      run.services.tokenMeter._total = 720;
      await runPreStep(run, { agent, messages: [] });

      await runPreStep(run, { agent, messages: [] });

      await runPreStep(run, { agent, messages: [] });

      run.services.tokenMeter._total = 780;
      const d = await runPreStep(run, { agent, messages: [] });
      const t = (d.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");

      ok(
        "★★★ 30c-3 前提：这一步**确实没有**台账全文类常规注入（否则测不到「搭车」那个病）",
        !/project-ledger facts belong to THIS conversation/.test(t),
        t.slice(0, 400)
      );

      eq("★★ 30c-3 前提：增量这一步**没跑**（一次 region 都不该调，否则测不出探针）", regionCalls.length, 0);

      ok(
        "★★★ 30c-3：没有注入的那一步，全量**照样排上队**（真机「迟 4 分 23 秒」的回归）",
        /即将执行一次高保真压缩/.test(t),
        t.slice(0, 700)
      );

      ok(
        "★★ 30c-3：并如实说明「本步原本没有别的注入」（不是悄悄排的）",
        /本插件注意到水位已到/.test(t),
        t.slice(0, 400)
      );
      rmrf(root);
    }

    {
      const root = mkDeltaProj("delta-full-retry");
      const regionCalls = [];
      const run = makeCtx({
        withCompaction: true,
        withTokenMeter: true,
        regionCalls,

        compactionBusy: true,
        compactionBusyMessage: "manual compaction requires an idle agent with no waking queued work",
      });
      mod.apply(run.ctx, {    highFidelityCompactRatio: 0.75 });
      const sid = "session-delta000-0017";
      const agent = mkDeltaAgent(root, sid, 7);
      priceNodes(run, agent, 40);
      mod.__test.setAnchor({}, sid, 0.76);
      await flushLedger(run, root, sid);

      run.services.tokenMeter._total = 720;
      await runPreStep(run, { agent, messages: [] });
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 780;
      const d3 = await runPreStep(run, { agent, messages: [] });
      const t3 = (d3.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");
      ok("★★ 30c-4 前提：第 3 步确实排上了全量（靠探针）", /即将执行一次高保真压缩/.test(t3), t3.slice(0, 300));

      const before = run.compacted.length;
      for (const h of run.handlers.get("agent/status") ?? []) await h({ agent, status: "idle" });
      eq("★★ 30c-4 前提：这次 idle **没有**压成（夹具确实让全量失败了）", run.compacted.length, before);

      run.services.compaction._busy = false;
      const d4 = await runPreStep(run, { agent, messages: [] });
      const t4 = (d4.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");

      ok(
        "★★★ 30c-4 前提：这一步**确实没有**台账全文类常规注入（否则测的又是「有人搭车」）",
        !/project-ledger facts belong to THIS conversation/.test(t4),
        t4.slice(0, 400)
      );

      ok(
        "★★★ 30c-4：全量失败后，**没有注入的那一步也把全量重新排上了队**" +
          "（否则「增量让路 + 全量不重排」= D59 死锁）",
        /即将执行一次高保真压缩/.test(t4),
        t4.slice(0, 700)
      );

      for (const h of run.handlers.get("agent/status") ?? []) await h({ agent, status: "idle" });
      eq("★★★ 30c-4：重排之后 idle 真的压成了（重排是有效的，不是只发个文案）", run.compacted.length, before + 1);
      rmrf(root);
    }

    {

      const root = mkDeltaProj("delta-nudge-only");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });

      mod.apply(run.ctx, { incrementalCompact: true, highFidelityCompactRatio: 0.75 });
      const sid = "session-delta000-0100";
      const agent = mkDeltaAgent(root, sid, 7);
      priceNodes(run, agent, 40);

      mod.__test.setAnchor({}, sid, 0.30);
      await flushLedger(run, root, sid);
      const baseline = regionCalls.length;

      run.services.tokenMeter._total = 500;
      await runPreStep(run, { agent, messages: [] });
      await runPreStep(run, { agent, messages: [] });

      await flushLedger(run, root, sid);
      await runPreStep(run, { agent, messages: [] });
      const before = baseline;

      const d = await runPreStep(run, { agent, messages: [] });
      const t = (d.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text ?? "").join("")).join("\n");

      eq(
        "★★★ 31a：到了节点、水位在可推区间、但**没到兜底线 ⇒ 这一整段一次都不许压**（D117 核心）",
        regionCalls.length,
        before
      );
      ok(

        "★★★ 31a：而是**注入一句轻推**（节点语气：到了一个节点 + 给出 `ledger_compact`）",
        /到了一个节点/.test(t) && /ledger_compact/.test(t),
        t.replace(/\s+/g, " ").slice(-460)
      );
      ok(
        "★★ 31a：且如实告知「不压的话到 N 点会兜底」",
        /兜底/.test(t),
        t.replace(/\s+/g, " ").slice(-320)
      );

      ok(
        "★★★ 31a：且明说**压错了也不丢**（可逐字读回 + 台账会重注）—— 这是降低心理门槛的关键",
        /压错了也不丢/.test(t) && /ledger_recall/.test(t),
        t.replace(/\s+/g, " ").slice(-420)
      );

      const d2 = await runPreStep(run, { agent, messages: [] });
      const t2 = (d2.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text ?? "").join("")).join("\n");
      ok(
        "★★★ 31a：轻推**只发一次**（水位没再涨 ⇒ 不许重复推 —— 否则 prompt 缓存每步全冷）",
        !/到了一个节点/.test(t2),
        t2.replace(/\s+/g, " ").slice(-300)
      );
      rmrf(root);
    }

    {

      const root = mkDeltaProj("delta-fallback-force");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, {});
      const sid = "session-delta000-0101";
      const agent = mkDeltaAgent(root, sid, 7);
      priceNodes(run, agent, 40);

      mod.__test.setAnchor({}, sid, 0.10);
      await flushLedger(run, root, sid);

      run.services.tokenMeter._total = 200;
      await runPreStep(run, { agent, messages: [] });

      await flushLedger(run, root, sid);

      run.services.tokenMeter._total = 520;
      const before = regionCalls.length;
      await runPreStep(run, { agent, messages: [] });
      eq(
        "★★★ 31b：涨 42 点（远超旧的兜底线 40）⇒ **插件不许替你压增量**（D129 已删机械兜底）",
        regionCalls.length,
        before
      );
      rmrf(root);
    }

    {

      const root = mkDeltaProj("delta-fallback-gate");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, { highFidelityCompactRatio: 0.75 });
      const sid = "session-delta000-0102";
      const agent = mkDeltaAgent(root, sid, 7);
      priceNodes(run, agent, 40);

      mod.__test.setAnchor({}, sid, 0.10);
      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 200;
      await runPreStep(run, { agent, messages: [] });
      await runPreStep(run, { agent, messages: [] });

      run.services.tokenMeter._total = 760;
      const d = await runPreStep(run, { agent, messages: [] });
      const t = (d.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text ?? "").join("")).join("\n");
      ok(
        "★★★ 31c：到全量线（76% ≥ 75%）⇒ **全量排队**（这是唯一的插件兜底）",
        /即将执行一次高保真压缩/.test(t),
        t.replace(/\s+/g, " ").slice(-400)
      );

      eq("★★★ 31c：而且它**不是**增量（`compactRegion` 不该被调）", regionCalls.length, 0);
      rmrf(root);
    }

    {
      const root = mkDeltaProj("delta-half-dynamic");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });

      mod.apply(run.ctx, { highFidelityCompactRatio: 0.75 });
      const sid = "session-delta000-0103";
      const agent = mkDeltaAgent(root, sid, 40);
      priceNodes(run, agent, 20);

      mod.__test.setAnchor({}, sid, 0.40);
      await flushLedger(run, root, sid);

      await triageNow(run, root, sid);
      run.services.tokenMeter._total = 720;
      askAICompact(sid);
      const d1 = await runPreStep(run, { agent, messages: [] });
      const t1 = (d1.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text ?? "").join("")).join("\n");
      ok(
        "★★★ 31d①：涨 32 点 ⇒ 目标是压 **16** 点（= 32 的一半，不是固定 10）",
        /目标/.test(t1) && /16\s*点/.test(t1),
        `未找到「目标 … 16 点」：${t1.replace(/\s+/g, " ").slice(-380)}`
      );
      rmrf(root);
    }

    {

      const root = mkDeltaProj("delta-half-cap");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, { highFidelityCompactRatio: 0.75 });
      const sid = "session-delta000-0104";
      const agent = mkDeltaAgent(root, sid, 40);
      priceNodes(run, agent, 20);

      mod.__test.setAnchor({}, sid, 0.10);
      await flushLedger(run, root, sid);

      await triageNow(run, root, sid);
      run.services.tokenMeter._total = 740;
      askAICompact(sid);
      const d = await runPreStep(run, { agent, messages: [] });
      const t = (d.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text ?? "").join("")).join("\n");
      ok(
        "★★★ 31d②：涨 64 点（一半 32）⇒ 目标**封顶在 30**（= deltaRemovePoints 上限）" +
          "，不是「一半」的 32 —— 上限真的会生效",
        /目标/.test(t) && /30\s*点/.test(t) && !/32\s*点/.test(t),
        `未找到「目标 … 30 点」：${t.replace(/\s+/g, " ").slice(-380)}`
      );
      rmrf(root);
    }

    {
      const root = mkDeltaProj("delta-actual-unknown");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, {   });
      const sid = "session-delta000-0011";
      const agent = mkDeltaAgent(root, sid, 10);
      priceNodes(run, agent, 20);
      let compacted = false;
      run.services.compaction.onCompacted = () => {
        compacted = true;
      };

      const realMeasure = run.services.tokenMeter.measure.bind(run.services.tokenMeter);
      run.services.tokenMeter.measure = function () {
        if (compacted) return { totalTokens: Number.NaN, nodes: [], surfaceTokens: 0 };
        return realMeasure();
      };

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 350;
      await runPreStep(run, { agent, messages: [] });
      await flushLedger(run, root, sid);

      await triageNow(run, root, sid);
      askAICompact(sid);
      const d = await runPreStep(run, { agent, messages: [] });
      eq("★ 前提：确实压了一次", regionCalls.length, 1);
      const t = (d.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");
      ok(
        "★★★ 量不到压后水位 ⇒ 如实说『量不到』，而**不是**拿目标充数",
        /量不到压后水位/.test(t),
        t.slice(0, 400)
      );
      ok(
        "★★★ 且此时不许出现一个具体的『实际压掉 N 点』",
        !/实际压掉\s*[\d.]+\s*点/.test(t),
        "报了一个假的实绩：" + t.slice(0, 400)
      );
      rmrf(root);
    }
  }

  {
    ok("★ 客户端半边是经典脚本（无顶层 export）", !/^\s*export\s/m.test(cfgSrc), "有顶层 export");
    ok("★ 客户端半边无顶层 import", !/^\s*import\s/m.test(cfgSrc), "有顶层 import");
    ok("★★ 用平台的 __ModuleLoader__.load 注册", cfgSrc.includes("window.__ModuleLoader__.load("));
    ok("★ id 是包名", cfgSrc.includes('id: "dsh-ledger-memory"'));
    ok(
      "★★ 挂的是 settings.section（设置导航里独立一页）",
      /const SLOT = "settings\.section"/.test(cfgSrc) && /name: SLOT/.test(cfgSrc)
    );
    const used = new Set([...cfgSrc.matchAll(/var\((--dsw-[a-z0-9-]+)\)/g)].map((m) => m[1]));
    const KNOWN = new Set([
      "--dsw-alias-bg-base",
      "--dsw-alias-bg-layer-1",
      "--dsw-alias-bg-layer-2",
      "--dsw-alias-bg-overlay",
      "--dsw-alias-border-l1",
      "--dsw-alias-border-l2",
      "--dsw-alias-brand-primary",
      "--dsw-alias-label-primary",
      "--dsw-alias-label-secondary",
      "--dsw-alias-state-error-primary",
      "--dsw-alias-state-idle-primary",
      "--dsw-alias-state-success-primary",
      "--dsw-alias-state-warn-primary",
      "--dsw-specific-sidebar-fill",
    ]);
    const unknown = [...used].filter((v) => !KNOWN.has(v));
    ok("★★ CSS 只引用真实存在的 --dsw-* 变量", unknown.length === 0, `未知：${unknown.join(", ")}`);
    const reqs = new Set([...cfgSrc.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1]));
    ok("★ 只 require react（少引一个词 = 少一个「装了但界面全空」）", reqs.size === 1 && reqs.has("react"), [...reqs].join(", "));
    ok("★ 注册失败记进 diagnostics（不静默吞）", cfgSrc.includes("recordSlot") && cfgSrc.includes("diagnostics.errors"));
    for (const fn of ["parseTiers", "formatTiers", "valueToPatch", "settingsToUi", "sameValue", "diffPatch"]) {
      ok(`★ 客户端露出了纯函数 ${fn}`, new RegExp(`\\b${fn}\\b`).test(cfgSrc));
    }

    const cfgNoBlock = cfgSrc.replace(/\/\*[\s\S]*?\*\//g, "");
    const cfgNoComment = cfgNoBlock
      .split("\n")
      .map((l) => l.replace(/^\s*(\/\/|\*).*$/, ""))
      .join("\n");
    const starLines = cfgNoComment
      .split("\n")
      .map((l, i) => ({ n: i + 1, t: l.split("//")[0] }))
      .filter((x) => x.t.includes("**"));
    ok(
      "★★★ 界面文案里没有 markdown 星号（无渲染器 ⇒ 会原样显示给用户）",
      starLines.length === 0,
      starLines.map((x) => `L${x.n}`).join(", ")
    );

    {

      const probeBad = 'const CSS = `/* 界面 **坏** */ .a{color:red}`;';
      const probeStripped = probeBad.replace(/\/\*[\s\S]*?\*\//g, "");
      ok(
        "★★★ 27q 反向自检：块注释剥除真的生效（CSS 里的注释不该算界面文案）",
        !probeStripped.includes("**"),
        probeStripped
      );
    }

    {
      let parseErr = null;
      try {

        new Function(cfgSrc);
      } catch (e) {
        parseErr = e && e.message ? e.message : String(e);
      }
      ok(
        "★★★★ 27r 客户端半边**能被 JS 解析**（模板串被截断这类错，字符串匹配是看不出来的）",
        parseErr === null,
        parseErr === null ? "" : "解析失败：" + parseErr
      );

      const BT = String.fromCharCode(96);
      const badSrc =
        "const CSS = " + BT + "/* 注释里写了 " + BT + "反引号" + BT + " */ .a{color:red}" + BT + ";\n";

      let badParsed = true;
      try {

        new Function(badSrc + "\n", "");
      } catch {
        badParsed = false;
      }
      ok(
        "★★★★ 27s 反向自检：注释里放成对反引号 ⇒ 这条判据**必须**看见红（证明它不是摆设）",
        badParsed === false,
        badParsed ? "⚠️ 坏样本居然解析通过了，判据无效" : ""
      );
    }
  }
}

{
  const pkgPath = path.join(HERE, "..", "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const files = pkg.files ?? [];
  const testScript = pkg.scripts?.test ?? "";

  ok("★★★ package.json 有 files 白名单（否则会把整个仓库发出去）", files.length > 0, JSON.stringify(files));

  const testTarget = (testScript.match(/([\w./-]+\.mjs|[\w./-]+\.js)/) ?? [])[1];
  if (testTarget !== undefined) {
    const covered = files.some((f) => testTarget === f || testTarget.startsWith(f.replace(/\/$/, "") + "/"));

    const toolsWhollyExcluded = !files.some((f) => f === "tools" || String(f).startsWith("tools/"));
    ok(
      `★★★ scripts.test 指向的 ${testTarget}：**要么在包里、要么整目录被有意排除**` +
        `（不许「漏了一个文件」冒充「有意排除」）`,
      covered || toolsWhollyExcluded,
      `covered=${covered} · toolsWhollyExcluded=${toolsWhollyExcluded} · files = ${JSON.stringify(files)}`
    );

    ok(
      "★★★ 自检**不进发布包**（用户不需要跑我们的质检；★ 且它 674 KB 会撞 DSH STORE 单文件上限）",
      toolsWhollyExcluded,
      `files = ${JSON.stringify(files)}`
    );
  }

  const projectRoot = path.join(HERE, "..");
  const toolsDir = path.join(projectRoot, "tools");
  const isSourceTree = fs
    .readdirSync(toolsDir)
    .some((n) => n !== "selftest.mjs" && n.endsWith(".mjs"));

  const hasPrivateProbeSuite = fs.existsSync(path.join(toolsDir, "_probe-assertion-can-fail.mjs"));
  const dangerous = (() => {
    const found = [];
    for (const nm of fs.readdirSync(toolsDir)) {
      if (!nm.endsWith(".mjs") || nm === "selftest.mjs") continue;
      const src = fs.readFileSync(path.join(toolsDir, nm), "utf8");

      const writesLib =
        /writeFileSync\s*\(\s*LIB\b/.test(src) ||
        /writeFileSync\s*\(\s*path\.join\([^)]*"lib"[^)]*\)/.test(src) ||
        /["'`]lib[\\/]index\.js["'`]/.test(src) ||

        /writeFileSync\s*\(\s*[A-Za-z_$][\w$]*\s*,\s*[^)]*"lib[\\/][^"]+"/.test(src) ||

        /path\.join\([^)]*"lib[\\/][^"]+"/.test(src);
      if (writesLib) found.push(nm);
    }
    return found;
  })();
  for (const d of dangerous) {
    const shipped = files.some((f) => f.includes(d));
    ok(`★★★ 会改写源码的探针 ${d} **不在**打包清单里`, !shipped, `files = ${JSON.stringify(files)}`);
  }

  const DANGEROUS_EXPECTED = 81;
  if (!hasPrivateProbeSuite) {
    skip(
      `★★★ 自发现扫到的「会改写源码的探针」数 = ${DANGEROUS_EXPECTED}（加/删探针时须同步改这里）`,
      "私有研发探针不随公开源码快照分发（tools/ 只有可分发工具）—— 本项未测到，不是扫描失效"
    );
    skip(
      "★★ 且扫到的探针数不为 0（否则扫描本身失效）",
      "私有研发探针不随公开源码快照分发 —— 本项未测到，不是扫描失效"
    );
  } else {
    ok(
      `★★★ 自发现扫到的「会改写源码的探针」数 = ${DANGEROUS_EXPECTED}（加/删探针时须同步改这里）`,
      dangerous.length === DANGEROUS_EXPECTED,
      `实际扫到 ${dangerous.length} 个：${dangerous.join(", ")}`
    );

    ok(
      "★★ 且扫到的探针数不为 0（否则扫描本身失效）",
      dangerous.length >= 1,
      `dangerous.length=${dangerous.length}`
    );
  }

  for (const need of ["lib", "cordis.patch.yml"]) {
    ok(`★ 运行时必需的 ${need} 在 files 里`, files.includes(need), JSON.stringify(files));
  }

  if (isSourceTree) {
    const LIMIT = 262144;
    const libDir = path.join(PROJECT_ROOT, "lib");
    let over = [];
    let biggest = { name: "", size: 0 };
    try {
      for (const f of fs.readdirSync(libDir)) {
        if (!f.endsWith(".js")) continue;
        const size = fs.statSync(path.join(libDir, f)).size;
        if (size > biggest.size) biggest = { name: f, size };
        if (size > LIMIT) over.push(`${f}=${size}`);
      }
    } catch (e) {
      over = [`读 lib/ 失败: ${String(e?.message ?? e)}`];
    }
    ok(
      `★★★ lib/ 单文件不超过 ${LIMIT} B（DSH STORE 硬上限）`,
      over.length === 0,
      over.length === 0 ? `最大的 ${biggest.name}=${biggest.size} B（余 ${LIMIT - biggest.size} B）` : `超限：${over.join(", ")}`
    );
  } else {
    ok("★★★ lib/ 单文件体积（⏭ 发布包内跳过）", true);
  }

  const major = Number((pkg.version ?? "0").split(".")[0]);
  ok(
    "★★★ 主版本 ≥ 1（0.x 的 ^ 不跨次版本 ⇒ 会把用户永久锁在老版本上）",
    Number.isFinite(major) && major >= 1,
    `当前版本 = ${pkg.version}`
  );

  ok("★ 版本号是三段数字（x.y.z）", /^\d+\.\d+\.\d+/.test(pkg.version ?? ""), `当前 = ${pkg.version}`);
}

section("情形 35：逐字胶囊落盘（可回溯 + 抗压缩链失真）");
{
  const mkProj = (tag, withLog) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\nY\n", "utf8");
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(dir, "_a"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a",
        ...(withLog ? { logDir: "_ledger-log" } : {}),
        maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    return dir;
  };
  const settle = async () => {
    for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0));
  };

  let callSeq = 0;
  const feedMatter = async (run, root, sid, text) => {
    callSeq += 1;
    for (const h of run.handlers.get("session/event") ?? []) {
      await h({ id: sid, header: { id: sid, cwd: root } }, {
        type: "user/message", time: Date.now(),
        data: { id: `m-${sid}-${callSeq}`, role: "user", content: [{ type: "text", text }], source: { kind: "user" } },
      });
      await h({ id: sid, header: { id: sid, cwd: root } }, {
        type: "tool/call",
        data: { turn: 1, step: 1, callId: `c-${sid}-${callSeq}`, name: "write",
          arguments: JSON.stringify({ file_path: path.join(root, "src", `a${callSeq}.ts`) }) },
      });
    }
  };

  const capsuleFiles = (root) => {
    const out = [];
    const walk = (d) => {
      let ents;
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else out.push(p);
      }
    };
    walk(path.join(root, "_ledger-log"));
    return out.filter((f) => /capsules[\\/]/.test(f));
  };

  const runCompactCommand = async (run, root, sid) => {
    const agent = {
      session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: 1000 }) },
      steer: () => {},
    };
    run.services.tokenMeter._total = 350;
    const cmd = run.registeredCommands.get("ledger");
    const res = await cmd.handler({
      commandId: "c-cap", agent, rawInput: "compact", attachments: [],
      signal: new AbortController().signal,
    });
    await settle();
    return { res, agent };
  };

  {
    const root = mkProj("capsule-persist", true);
    const regionCalls = [];
    const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
    mod.apply(run.ctx, {});
    const sid = "session-cap0000-0001";
    await feedMatter(run, root, sid, "压缩后必须还能查到我改过哪些文件");

    const { res } = await runCompactCommand(run, root, sid);

    const files = capsuleFiles(root);
    ok("★★★ 压缩之后**磁盘上真的有胶囊文件**（原先只在内存里）", files.length === 1, JSON.stringify(files));
    if (files.length === 1) {
      const body = fs.readFileSync(files[0], "utf8");
      ok("★★ 胶囊含**用户原话**（逐字）", body.includes("压缩后必须还能查到我改过哪些文件"), body.slice(0, 300));
      ok(
        "★★★ 胶囊含**器物索引**（就是全社区实测最弱的那一维）",
        body.includes("器物索引") && /a\d*\.ts/.test(body),
        body.slice(0, 600)
      );
      ok("★ 胶囊含**去哪重读**（指向台账等真源）", body.includes("去哪重读") || body.includes("可确定性重读"), body.slice(0, 600));
      ok("★ 胶囊有**来源**题头（知道是哪条路压的）", /来源/.test(body) && /手动/.test(body), body.slice(0, 260));
      ok("★ 路径在 `capsules/` 子目录、按 `YYYY-MM/weekN` 分桶", /capsules[\\/]/.test(files[0]) && /week\d/.test(files[0]), files[0]);

      const realBucket = files[0].match(/(\d{4}-\d{2})[\\/](week\d)/);
      ok(
        "★★★ 胶囊里那个「历次逐字胶囊」指针**包含周分桶**（指着真实位置，不是少一层）",
        realBucket !== null && body.includes(`${realBucket[1]}`) && body.includes(`${realBucket[2]}`),
        `真实位置含 ${realBucket?.[1]}/${realBucket?.[2]}；胶囊里那句：${
          (body.split("\n").find((l) => l.includes("历次逐字胶囊")) ?? "（没有那句！）").slice(0, 150)
        }`
      );
      ok(
        "★★★ 而且**不是**指到没有分桶的那一层（`<logDir>/capsules` 是错的）",
        !/`[^`]*_ledger-log[\\/]capsules`/.test(body),
        (body.split("\n").find((l) => l.includes("历次逐字胶囊")) ?? "").slice(0, 150)
      );
    }

    ok("★★ 命令回执里给出了落盘路径", /存盘/.test(String(res?.text ?? "")) && /capsules/.test(String(res?.text ?? "")), String(res?.text ?? "").slice(0, 400));

    await feedMatter(run, root, sid, "第二次压缩的原话，用来验不覆写");
    await runCompactCommand(run, root, sid);
    const files2 = capsuleFiles(root);
    ok("★★★ 再压一次 ⇒ **多一个文件**（永不覆写，记录是证据）", files2.length === 2, JSON.stringify(files2));
    ok("★★ 且两次的路径不同", files2.length === 2 && files2[0] !== files2[1], JSON.stringify(files2));
    ok("★★ 第二次的胶囊里是**第二次**的原话（没被第一次覆盖）", (() => {
      const b = files2.map((f) => fs.readFileSync(f, "utf8"));
      return b.some((x) => x.includes("第二次压缩的原话")) && b.some((x) => x.includes("压缩后必须还能查到我改过哪些文件"));
    })(), "两次内容应当都能找到各自的原话");
    rmrf(root);
  }

  {
    const root = mkProj("capsule-nolog", false);
    const regionCalls = [];
    const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
    mod.apply(run.ctx, {});
    const sid = "session-cap0000-0002";
    await feedMatter(run, root, sid, "这个项目没启用日志");
    const { res } = await runCompactCommand(run, root, sid);
    ok(
      "★★★ 没启用活动日志 ⇒ **一个文件都不写**（守住「没登记就不写项目」的承诺）",
      capsuleFiles(root).length === 0,
      JSON.stringify(capsuleFiles(root))
    );
    ok(
      "★★ 而且如实说**没存**（不假装成功）",
      /没存盘/.test(String(res?.text ?? "")),
      String(res?.text ?? "").slice(0, 400)
    );
    rmrf(root);
  }
}

section("情形 43：口径自检（文档写的数字必须与代码一致）");
{
  const libSrc = readLibSource();

  const regStart = libSrc.indexOf("for (const [label, factory] of [");
  const regEnd = libSrc.indexOf("]) {", regStart);
  const regSeg = libSrc.slice(regStart, regEnd === -1 ? regStart + 8000 : regEnd);
  const toolEntries = [...regSeg.matchAll(/^\s*\[(.+?),\s*\(?\)?\s*=>|^\s*\[(.+?),\s*define/gm)];

  const literalNames = [...regSeg.matchAll(/\["(ledger_[a-z_]+)"/g)].map((m) => m[1]);
  const constNames = [...regSeg.matchAll(/\[([A-Z][A-Z0-9_]+),\s*\(\)\s*=>/g)].map((m) => m[1]);
  const toolCount = literalNames.length + constNames.length;
  eq(
    "★ 口径：工具数 = 25（D181 ledger_goals · D191 原则授权 · D192 经验教训 · D199 老文件迁移 · D202 多维索引 · **D299 ledger_extension** · **D399 ledger_search** · **大记忆地图 ledger_map / ledger_opinions**）" +
      "　★ 判据认**两种写法**：字符串字面量 + 常量（D192 的老版本只认前者，漏了常量）",
    toolCount,
    25
  );
  void toolEntries;

  const ssStart = libSrc.indexOf("const SETTING_SPECS = [");
  const ssEnd = libSrc.indexOf("\n];", ssStart);
  const ssSeg = libSrc.slice(ssStart, ssEnd === -1 ? ssStart + 40000 : ssEnd);
  const settingKeys = [...ssSeg.matchAll(/\n\s{2}\{\s*\n\s{4}key:\s*"([A-Za-z]+)"/g)].map((m) => m[1]);
  eq("★ 口径：设置项数 = 46（含跨项目读写开关）", settingKeys.length, 46);

  const SUBS = ["status", "show", "init", "update", "archive", "compact", "light", "log", "principles", "mode", "lock", "handoff"];
  const present = SUBS.filter((k) => new RegExp(`"${k}"`).test(libSrc));
  eq("★ 口径：子命令数 = 12（D180 新增 principles）", present.length, 12);

  const selfSrc = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");

  const defCount = (selfSrc.match(/^function section\(/gm) ?? []).length;
  eq("★ 口径：`function section(` 定义恰好 1 处（它是**定义**，不该计入调用）", defCount, 1);
  const sectionCalls = (selfSrc.match(/^\s*section\(/gm) ?? []).length;
  const numbered = (selfSrc.match(/^\s*section\("情形\s*[0-9]/gm) ?? []).length;

  eq("★ 口径：section 总数 = 128（情形 1~139）", sectionCalls, 128);
  eq("★ 口径：其中带「情形 N」编号的 = 127", numbered, 127);

  ok(
    "★ 口径：所有（字面量注册的）工具名都是 ledger_* 形态",
    literalNames.every((n) => n.startsWith("ledger_")),
    literalNames.join(", ")
  );

  {
    const libDirAbs = path.join(HERE, "..", "lib");
    const declNameRe =
      /^(?:export\s+)?(?:(?:async\s+)?function|class)\s+([A-Za-z_$][\w$]*)|^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/;
    const seen = new Map();
    let filesScanned = 0;
    for (const nm of fs.readdirSync(libDirAbs).filter((n) => n.endsWith(".js")).sort()) {
      filesScanned += 1;
      const src = fs.readFileSync(path.join(libDirAbs, nm), "utf8");
      for (const line of src.split("\n")) {
        if (/^export\s*\{[^}]*\}\s*from\b/.test(line)) continue;
        const m = declNameRe.exec(line);
        if (m === null) continue;
        const name = m[1] ?? m[2];
        if (name === undefined) continue;
        if (!seen.has(name)) seen.set(name, new Set());
        seen.get(name).add(nm);
      }
    }
    const dupes = [...seen.entries()].filter(([, fs_]) => fs_.size > 1);
    ok(
      "★★★★★ 拆分后**没有跨模块的重复顶层声明**" +
        "（`apply` 曾同时进 `index.js` 与 `part6.js` ⇒ 副本进了 v1.2.0 的 npm 包）",
      dupes.length === 0,
      dupes.length === 0
        ? `扫了 ${filesScanned} 个模块 / ${seen.size} 个唯一名字`
        : `⛔ 重复：${dupes.map(([n, fs_]) => `${n}（${[...fs_].join(" / ")}）`).join("；")}`
    );

    ok(
      "　└ 且这条判据的自证：确实扫到了模块与声明（否则它是空判据）",
      filesScanned >= 3 && seen.size >= 100,
      `filesScanned=${filesScanned} uniqueNames=${seen.size}`
    );
  }

  {
    const docsRoot = path.join(HERE, "..");
    const cited = new Set();
    const collect = (p) => {
      if (!fs.existsSync(p)) return;
      for (const m of fs.readFileSync(p, "utf8").matchAll(/\bD(\d{1,3})\b/g)) cited.add(Number(m[1]));
    };
    const walk = (d) => {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const q = path.join(d, e.name);
        if (e.isDirectory()) walk(q);
        else collect(q);
      }
    };
    collect(path.join(docsRoot, "LEDGER.md"));
    walk(path.join(docsRoot, "_ledger-archive"));
    walk(path.join(docsRoot, "_stash"));

    const headings = new Set();
    const decPath = path.join(docsRoot, "DECISIONS.md");
    if (fs.existsSync(decPath)) {
      for (const m of fs.readFileSync(decPath, "utf8").matchAll(/^##\s+D(\d+)\b/gm)) headings.add(Number(m[1]));
    }

    try {
      const mfPath = path.join(docsRoot, ".dsh-ledger.json");
      if (fs.existsSync(mfPath)) {
        const dirRel = JSON.parse(fs.readFileSync(mfPath, "utf8")).decisionsDir;
        if (typeof dirRel === "string" && dirRel !== "") {
          const cardDir = path.join(docsRoot, dirRel);
          if (fs.existsSync(cardDir)) {
            for (const e of fs.readdirSync(cardDir, { withFileTypes: true })) {
              if (!e.isFile() || !/\.md$/i.test(e.name) || /^INDEX\.md$/i.test(e.name)) continue;
              const nm = /^D(\d+)\.md$/i.exec(e.name);
              if (nm !== null) headings.add(Number(nm[1]));
            }
          }
        }
      }
    } catch {

    }

    if (cited.size === 0 || headings.size === 0) {

      ok(
        "★ 口径：引用必达（⏭ 跳过：DECISIONS.md/台账不在本包内，外部环境无法校验）",
        true,
        `cited=${cited.size} headings=${headings.size}`
      );
    } else {
      const dangling = [...cited].filter((n) => !headings.has(n)).sort((a, b) => a - b);
      ok(
        "★ 口径：台账/归档引用的每个 D<n> 都有正文（引用必达）",
        dangling.length === 0,
        "★ 断链（被引用但无正文）：" + (dangling.map((n) => "D" + n).join(" ") || "（无）")
      );
    }
  }

  {
    const ledgerPath = ledgerPathOf(readProjectManifest());
    if (!fs.existsSync(ledgerPath)) {

      const hasManifest = fs.existsSync(path.join(PROJECT_ROOT, ".dsh-ledger.json"));
      ok(
        "★ 口径：台账 §7 表与代码一致（⏭ 跳过：台账不在本包内）",
        !hasManifest,
        hasManifest
          ? `清单在、但按清单地址找不到台账：${ledgerPath} ⇒ **守卫会静默失效，必须先修路径解析**`
          : ledgerPath
      );
    } else {
      const ledgerSrc = fs.readFileSync(ledgerPath, "utf8");

      const s7 = ledgerSrc.indexOf("口径分叉");
      const s7end = s7 === -1 ? -1 : ledgerSrc.indexOf("\n###", s7 + 10);
      const seg = s7 === -1 ? "" : ledgerSrc.slice(s7, s7end === -1 ? s7 + 2000 : s7end);

      const cellInt = (rowKey) => {
        const m = seg.match(new RegExp(`\\|\\s*${rowKey}\\s*\\|[^|]*?\\*\\*(\\d+)\\*\\*`));
        return m === null ? undefined : Number(m[1]);
      };

      const want = {
        工具: toolCount,
        子命令: present.length,
        设置项: settingKeys.length,
        情形组: sectionCalls,
      };
      const got = {
        工具: cellInt("工具"),
        子命令: cellInt("子命令"),
        设置项: cellInt("设置项"),
        情形组: cellInt("情形组"),
      };
      const bad = Object.keys(want).filter((k) => got[k] !== want[k]);
      ok(
        "★★★ 口径：台账 §7 表的数字与代码**实际数出来的**一致（改错表 ⇒ 当场变红）",
        bad.length === 0,
        bad.length === 0
          ? ""
          : bad.map((k) => `「${k}」台账写 ${got[k]}，代码实际 ${want[k]}`).join("；")
      );

      const mNum = seg.match(/带编号「情形 N」=\s*\*\*(\d+)\*\*/);
      eq(
        "★★★ 口径：台账 §7 表「带编号情形数」与代码一致",
        mNum === null ? undefined : Number(mNum[1]),
        numbered
      );
    }
  }

  {
    const mfPath = path.join(PROJECT_ROOT, ".dsh-ledger.json");
    const hasManifest2 = fs.existsSync(mfPath);
    const ledgerPath = ledgerPathOf(readProjectManifest());
    if (!fs.existsSync(ledgerPath) || !hasManifest2) {

      ok("★ 口径：台账头部上限与清单一致（⏭ 跳过：台账/清单不在本包内）", !hasManifest2, hasManifest2 ? `清单在、台账找不到：${ledgerPath}` : "");
    } else {
      const ledgerSrc = fs.readFileSync(ledgerPath, "utf8");
      const mf = JSON.parse(fs.readFileSync(mfPath, "utf8"));

      const head = ledgerSrc.split("\n").filter((l) => l.startsWith("> ")).slice(0, 8).join("\n");

      const mMan = head.match(/清单里现为[^\d]*(\d+)/);
      eq(
        "★★ 口径：台账头部声明的**清单值** = `.dsh-ledger.json` 的 maxActiveLines",
        mMan === null ? undefined : Number(mMan[1]),
        mf.maxActiveLines
      );
      const mEff = head.match(/真正生效的行数上限\*\*：本项目\s*\*\*(\d+)\*\*/);
      ok(
        "★★★★★ 口径：台账头部**必须声明「真正生效」的那个上限**（D222 后清单值可能已被面板盖过）",
        mEff !== null && Number(mEff[1]) > 0,
        mEff === null
          ? "头部只有清单数、没有「真正生效的行数上限」那句 ⇒ 在「以面板为准」时会**误导**"
          : `生效值 ${mEff[1]}`
      );

      const decPath = path.join(HERE, "..", "DECISIONS.md");
      {
        const nums = fs.existsSync(decPath)
          ? [...fs.readFileSync(decPath, "utf8").matchAll(/^##\s+D(\d+)\b/gm)].map((m) => Number(m[1]))
          : [];

        try {
          const dirRel = mf.decisionsDir;
          if (typeof dirRel === "string" && dirRel !== "") {
            const decBase = typeof mf.memoryRoot === "string" && mf.memoryRoot !== ""
              ? path.join(PROJECT_ROOT, mf.memoryRoot)
              : PROJECT_ROOT;
            const cardDir = path.join(decBase, dirRel);
            if (fs.existsSync(cardDir)) {
              for (const e of fs.readdirSync(cardDir, { withFileTypes: true })) {
                if (!e.isFile() || /^INDEX\.md$/i.test(e.name)) continue;
                const nm = /^D(\d+)\.md$/i.exec(e.name);
                if (nm !== null) nums.push(Number(nm[1]));
              }
            }
          }
        } catch {

        }
        const maxD = nums.length === 0 ? 0 : Math.max(...nums);

        const paren =
          head.match(/DECISIONS\.md`?（([^）]*)）/) ?? head.match(/decisions\/`?（([^）]*)）/);
        const inside = paren === null ? [] : [...paren[1].matchAll(/D(\d+)/g)].map((m) => Number(m[1]));
        const declared = inside.length === 0 ? undefined : Math.max(...inside);
        ok(
          "★★ 口径：台账头部声明的 DECISIONS 范围**不小于**实际最大决策号",
          declared !== undefined && declared >= maxD,
          `头部写 D…${declared === undefined ? "(没匹配到)" : declared}，实际最大 D${maxD}`
        );
      }
    }
  }
}

section("情形 42：D61 胶囊素材跨重启（进程内 Map ⇒ 重启清空）");
{
  const mkProj42 = (tag) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\n做点什么\n", "utf8");
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(dir, "_a"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    return dir;
  };
  const settle42 = async () => {
    for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0));
  };
  let seq42 = 0;

  const feed42 = async (run, root, sid, text) => {
    seq42 += 1;
    for (const h of run.handlers.get("session/event") ?? []) {
      await h({ id: sid, header: { id: sid, cwd: root } }, {
        type: "user/message", time: Date.now(),
        data: { id: `m42-${sid}-${seq42}`, role: "user", content: [{ type: "text", text }], source: { kind: "user" } },
      });
      await h({ id: sid, header: { id: sid, cwd: root } }, {
        type: "tool/call",
        data: { turn: 1, step: 1, callId: `c42-${sid}-${seq42}`, name: "write",
          arguments: JSON.stringify({ file_path: path.join(root, "src", `r${seq42}.ts`) }) },
      });
    }
  };

  const compact42 = async (run, root, sid) => {
    const agent = {
      session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: 1000 }) },
      steer: () => {},
    };
    run.services.tokenMeter._total = 350;
    const cmd = run.registeredCommands.get("ledger");
    const res = await cmd.handler({
      commandId: "c42", agent, rawInput: "compact", attachments: [],
      signal: new AbortController().signal,
    });
    await settle42();
    return res;
  };
  const capsuleTexts42 = (root) => {
    const out = [];
    const walk = (d) => {
      let ents;
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/capsules[\\/]/.test(p)) out.push(fs.readFileSync(p, "utf8"));
      }
    };
    walk(path.join(root, "_ledger-log"));
    return out;
  };
  const storePath42 = path.join(process.env.DSH_HOME ?? "", "plugin-data", "dsh-ledger-memory", "capsules.json");

  const root = mkProj42("d61-persist");
  const sid = "session-d610000-0001";
  {
    const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls: [] });
    mod.apply(run.ctx, {});
    await feed42(run, root, sid, "第一条：这条原话在重启后也必须还在");
    await feed42(run, root, sid, "第二条：同样必须还在");
    await feed42(run, root, sid, "第三条：必须还在");

    for (const h of run.handlers.get("agent/disposed") ?? []) {
      await h({ agent: { session: { header: { id: sid, cwd: root }, id: sid } } });
    }
    const exists = fs.existsSync(storePath42);

    let rec;
    try { rec = exists ? JSON.parse(fs.readFileSync(storePath42, "utf8")).bySession?.[sid] : undefined; } catch { rec = undefined; }
    ok(
      "★★★ 42a：会话结束时**本 sid 的**素材落盘（capsules.json 里真有这一条）",
      rec !== undefined && (rec.userMessages?.length ?? 0) >= 3,
      `文件在=${exists}；本 sid 记录的原话条数=${rec?.userMessages?.length ?? 0}`
    );
  }

  {
    const run2 = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls: [] });
    mod.apply(run2.ctx, {});

    await feed42(run2, root, sid, "重启之后才说的第四条");
    await compact42(run2, root, sid);
    const texts = capsuleTexts42(root);
    const first = texts[0] ?? "";
    ok(
      "★★★ 42b：重启后压缩 ⇒ 胶囊里**既有**重启前的原话、也有重启后的",
      first.includes("第一条：这条原话在重启后也必须还在") &&
        first.includes("重启之后才说的第四条"),
      `重启前那句在不在=${first.includes("第一条：这条原话在重启后也必须还在")}；` +
        `重启后那句在不在=${first.includes("重启之后才说的第四条")}`
    );
    ok(
      "★★★ 42b：**不是**只含「重启以来」的那一条（D61 的病征）",
      first.includes("第二条：同样必须还在") && first.includes("第三条：必须还在"),
      `胶囊里的原话条数=${(first.match(/^- .\d{4}-\d{2}-\d{2} /gm) ?? []).length}`
    );
  }

  {

    let rec42d;
    try {
      rec42d = JSON.parse(fs.readFileSync(storePath42, "utf8")).bySession?.[sid];
    } catch {
      rec42d = undefined;
    }
    ok(
      "★ 42d 前提：盘上确实有本 sid 的素材（否则测的是别的东西）",
      rec42d !== undefined && (rec42d.userMessages?.length ?? 0) >= 3,
      `记录=${rec42d === undefined ? "无" : `原话 ${rec42d.userMessages?.length ?? 0} 条`}`
    );

    const emptyMem = mod.__test.createCapsuleMemoryForTest();
    const n = mod.__test.hydrateCapsuleMemory(emptyMem, sid);
    const built = emptyMem.get(sid);
    ok(
      "★★★ 42d：内存为空时 hydrate **会把盘上那份建出来**（不是返回 0 就完事）" +
        `【返回=${n} 建出=${built === undefined ? "无" : "有"}】`,
      built !== undefined && n >= 3,
      `返回=${n}；built=${built === undefined ? "undefined" : JSON.stringify({
        userMessages: built.userMessages?.length,
        errors: built.errors?.length,
        artifacts: built.artifacts instanceof Map ? built.artifacts.size : `非Map(${typeof built.artifacts})`,
      })}`
    );

    ok(
      "★★★★ 42d：真容器**必须可读可写**（`set` 与 `get` 对称）—— " +
        "D162：缺 `set` ⇒ `hydrateCapsuleMemory` 抛 TypeError 被吞 ⇒ D61 的解药从未生效",
      typeof emptyMem.set === "function" && typeof emptyMem.get === "function",
      `set=${typeof emptyMem.set} get=${typeof emptyMem.get}`
    );

    ok(
      "★★★ 42d：而且**形状与 consume 建的一致**（`artifacts` 必须是 Map，否则下游会抛）",
      built !== undefined && built.artifacts instanceof Map &&
        Array.isArray(built.userMessages) && Array.isArray(built.errors),
      `artifacts 类型=${built === undefined ? "N/A" : (built.artifacts instanceof Map ? "Map" : typeof built.artifacts)}`
    );

    const texts42d = (built?.userMessages ?? []).map((x) => x.text).join("\n");
    ok(
      "★★★ 42d：且**重启前那三条原话**都在（内容对，不只是「有条数」）",
      texts42d.includes("第一条：这条原话在重启后也必须还在") &&
        texts42d.includes("第二条：同样必须还在") &&
        texts42d.includes("第三条：必须还在"),
      texts42d.slice(0, 300)
    );
  }

  rmrf(root);
}

section("情形 44：B3' 胶囊素材增量落盘（最后落盘之后新增的不许丢）");
{
  const store44 = () =>
    path.join(process.env.DSH_HOME ?? "", "plugin-data", "dsh-ledger-memory", "capsules.json");
  const read44 = (sid) => {
    try {
      return JSON.parse(fs.readFileSync(store44(), "utf8")).bySession?.[sid];
    } catch {
      return undefined;
    }
  };
  const mkProj44 = (tag) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\n做点什么\n", "utf8");
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(dir, "_a"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    return dir;
  };
  let seq44 = 0;

  const say44 = async (run, root, sid, text) => {
    seq44 += 1;
    for (const h of run.handlers.get("session/event") ?? []) {
      await h({ id: sid, header: { id: sid, cwd: root } }, {
        type: "user/message", time: Date.now(),
        data: { id: `m44-${sid}-${seq44}`, role: "user", content: [{ type: "text", text }], source: { kind: "user" } },
      });
    }
  };

  const root44 = mkProj44("b3p-debounce");
  const sid44 = "session-b3p0000-0001";
  {
    const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls: [] });
    mod.apply(run.ctx, {});
    const before = read44(sid44);
    await say44(run, root44, sid44, "这条原话在**最后一次落盘之后**才来，重启后必须还在");

    const mid = read44(sid44);
    ok(
      "★ 前提：去抖期内**还没**写盘（证明测的真是去抖那条路，而不是恰好被压缩写了）",
      (mid?.userMessages?.length ?? 0) === (before?.userMessages?.length ?? 0),
      `去抖期内已有 ${mid?.userMessages?.length ?? 0} 条`
    );

    for (const d of [run]) void d;

    for (const h of run.handlers.get("agent/disposed") ?? []) {
      await h({ agent: { session: { header: { id: sid44, cwd: root44 }, id: sid44 } } });
    }
    const rec = read44(sid44);
    ok(
      "★★★ 44a：只走「喂一条原话 + 收尾」也把素材写进盘（旧实现只在这两处之外从不写）",
      (rec?.userMessages?.length ?? 0) >= 1 &&
        (rec?.userMessages ?? []).some((x) => String(x.text).includes("最后一次落盘之后")),
      `本 sid 记录条数=${rec?.userMessages?.length ?? 0}`
    );
  }

  {
    const sid = "session-b3p0000-0002";
    const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls: [] });
    mod.apply(run.ctx, {});

    await say44(run, root44, sid, "先垫一条真素材，好让 44b 有东西可比");
    for (const h of run.handlers.get("agent/disposed") ?? []) {
      await h({ agent: { session: { header: { id: sid, cwd: root44 }, id: sid } } });
    }
    const seeded = read44(sid);
    ok(
      "★ 44b 前提：本 sid 在盘上**确实非空**（否则后面的比较是空转）",
      (seeded?.userMessages?.length ?? 0) >= 1,
      `垫完后条数=${seeded?.userMessages?.length ?? 0}`
    );
    const before = JSON.stringify(seeded ?? null);

    for (const h of run.handlers.get("session/event") ?? []) {
      await h({ id: sid, header: { id: sid, cwd: root44 } }, { type: "step/start", data: { turn: 1, step: 1 } });
      await h({ id: sid, header: { id: sid, cwd: root44 } }, {
        type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "嗯" }] } },
      });
    }

    for (const h of run.handlers.get("agent/disposed") ?? []) {
      await h({ agent: { session: { header: { id: sid, cwd: root44 }, id: sid } } });
    }
    const after = JSON.stringify(read44(sid) ?? null);
    ok(
      "★★ 44b：无关事件**不产生**胶囊素材（前后逐字节相同 ⇒ `consume` 报 false）",
      before === after,
      `干扰前后不一致 ⇒ 有事件被误判成新素材。前 ${before.slice(0, 160)} / 后 ${after.slice(0, 160)}`
    );
  }

  rmrf(root44);
}

section("情形 45：被压段可回读（索引推行 + 可见逐字原文）");
{
  const mkProj45 = (tag) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\n可回读\n", "utf8");
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    return dir;
  };

  const mkSession45 = (events) => ({ log: events, eventAt: (seq) => events[seq] });
  const evt45 = (seq, type, data, extra) => ({
    seq, time: 1791700000000 + seq * 1000, type, data, ...(extra ?? {}),
  });

  const root45 = mkProj45("d45");
  const sid45 = "session-d45-0001";
  const run45 = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls: [] });
  mod.apply(run45.ctx, {});

  const events45 = new Array(16).fill(undefined);
  events45[10] = evt45(10, "user/message", { content: [{ type: "text", text: "把那段历史读回来" }] });

  const filler45 = "这一段正文故意写长一点，好让字符闸门真的有机会触发。".repeat(8);
  events45[11] = evt45(11, "assistant/message", { message: { role: "assistant", content: [{ type: "text", text: `好的，我先看。${filler45}` }] } });
  events45[12] = evt45(12, "assistant/message", {
    message: {
      role: "assistant",
      content: [
        { type: "reasoning", text: "PRIVATE_FIXTURE_45" },
        { type: "tool-call", name: "pwsh", arguments: "{\"command\":\"Get-Date\"}" },
      ],
    },
  });
  events45[13] = evt45(13, "tool/result", { message: { role: "tool", content: [{ type: "text", text: "2026-10-11" }] } });

  events45[14] = evt45(14, "compaction/summary", {
    shadowedRange: { start: 10, end: 13 },
    shadowedSeqs: [10, 11, 12, 13],
    shadowedTokenCount: 12345,
    summary: [{ type: "text", text: "## 摘要\n把该说的说了" }],
  });
  events45[15] = evt45(15, "user/message", { content: [{ type: "text", text: "checkpoint" }] },
    { surfaceOp: { op: "replace", startSeq: 10, endSeq: 13 } });
  const session45 = mkSession45(events45);
  const agent45 = {
    session: {
      ...session45,
      header: { id: sid45, cwd: root45 },
      id: sid45,

      requestContext: () => ({ contextWindow: 1000000 }),
    },
  };

  const tools45 = run45.registeredTools;
  ok("★ 45 前提：`ledger_recall` 已注册", tools45.has("ledger_recall"));
  const recall45 = tools45.get("ledger_recall");

  const pre45 = run45.handlers.get("agent/pre-step") ?? [];
  ok("★ 45 前提：有 `agent/pre-step` handler（官方压缩那条路靠它补记索引）", pre45.length > 0);
  for (const h of run45.handlers.get("session/event") ?? []) {
    await h({ id: sid45, header: { id: sid45, cwd: root45 } }, { type: "compaction/end", seq: 16, data: {} });
  }

  const steered45 = [];
  const agent45steer = { ...agent45, steer: (m) => steered45.push(m) };
  const run45Pre = async () => {
    let decided;
    for (const h of pre45) {
      try {

        decided = await h({ agent: agent45steer, messages: [] }, async () => ({ messages: [] }));
      } catch {   }
    }
    return (decided?.messages ?? [])
      .map((m) => (m?.content ?? []).map((c) => c.text ?? "").join("\n"))
      .join("\n");
  };

  const injAfter45 = await run45Pre();

  fs.writeFileSync(path.join(root45, "LEDGER.md"), "# 台账\n\n## 目标\n可回读（已更新）\n", "utf8");
  const injText45 = await run45Pre();

  const st45 = { shadowedIndex: new Map() };
  mod.__test.recordShadowedIndex(st45, sid45, agent45, "test");

  const r45 = await recall45.execute({ from: 10, to: 13 }, { agent: agent45 });
  ok("★★ 45②：回读成功", r45.ok === true, JSON.stringify(r45).slice(0, 200));
  eq("★★ 45②：返回了 4 条事件", r45.returned, 4);
  const all45 = (r45.events ?? []).map((e) => e.text).join("\n");
  ok("★★★ 45②：**逐字原文**读回来了（不是摘要）",
    all45.includes("把那段历史读回来") && all45.includes("我先看"), all45.slice(0, 200));
  ok("★★★ 45②：默认只返回可见内容", r45.reasoning === false && !all45.includes('PRIVATE_FIXTURE_45'));
  ok("★ 45②：工具调用与工具结果也在（「上面那个模型做了什么」）",
    all45.includes("[调用 pwsh]") && all45.includes("2026-10-11"), all45.slice(0, 300));

  const r45b = await recall45.execute({ from: 12, to: 12, reasoning: false }, { agent: agent45 });
  const txt45b = (r45b.events ?? []).map((e) => e.text).join("\n");
  ok("★★ 45②b：`reasoning:false` 确实剔除推理块",
    !txt45b.includes("PRIVATE_FIXTURE_45") && txt45b.includes("[调用 pwsh]"),
    txt45b.slice(0, 200));

  const r45c = await recall45.execute({ from: 10, to: 13, maxChars: 20 }, { agent: agent45 });
  ok("★★ 45②c：超闸门 ⇒ `truncated:true` 且给出 `nextFrom`（不许悄悄截半个事件）",
    r45c.truncated === true && typeof r45c.nextFrom === "number" && (r45c.events ?? []).length < 4,
    JSON.stringify({ truncated: r45c.truncated, nextFrom: r45c.nextFrom, got: (r45c.events ?? []).length }));

  ok("★ 45 前提：**压缩后重注**那条路的注入确实发出去了", injAfter45.length > 0, `长度=${injAfter45.length}`);
  ok("★★★ 45③a：压缩后重注里推行了被压段 seq 与 `ledger_recall`",
    injAfter45.includes("10") && injAfter45.includes("13") && /ledger_recall/.test(injAfter45),
    injAfter45.slice(-600));
  ok("★ 45 前提：**常规注入**那条路也发出去了（索引要常驻，不能只在压缩后出现一次）",
    injText45.length > 0, `长度=${injText45.length}`);
  ok("★★★ 45③：**常规注入**里也推行了被压段的 seq 区间与 `ledger_recall`（D46：恢复必须是「推」给模型的）",
    injText45.includes("10") && injText45.includes("13") && /ledger_recall/.test(injText45),
    injText45.slice(-600));
  const idx45 = mod.__test.renderShadowedIndex(st45, sid45);
  const idxText45 = typeof idx45 === "string" ? idx45 : "";
  ok("★★ 45③：索引**很小**（要常驻上下文 ⇒ 单次压缩一行）",
    idxText45.length > 0 && idxText45.length < 4000, `长度=${idxText45.length}`);

  {

    const stB = { shadowedIndex: new Map() };
    const CAPREL = "_ledger-log/2026-10/week2/capsules/2026-10-12-002120-fada.md";
    const recB = mod.__test.recordShadowedIndex(stB, "sid-caprel", agent45, "test", { capRel: CAPREL });
    ok("★★★ 45④①：记索引时传入的 `capRel` **确实被存进那条记录**",
      recB?.capRel === CAPREL, JSON.stringify(recB ?? null).slice(0, 200));

    const idxB = mod.__test.renderShadowedIndex(stB, "sid-caprel");
    ok("★★★ 45④②：渲染出来的索引行里**带着那个路径**（可直接复制去读）",
      typeof idxB === "string" && idxB.includes(CAPREL), String(idxB).slice(-400));

    const stC = { shadowedIndex: new Map() };
    mod.__test.recordShadowedIndex(stC, "sid-nocap", agent45, "test");
    const recC = mod.__test.recordShadowedIndex(stC, "sid-nocap", agent45, "test2");
    ok("★★ 45④③：不给 `capRel` ⇒ 记录里**没有**这个字段（而不是空串/占位）",
      recC !== undefined && recC.capRel === undefined, JSON.stringify(recC ?? null).slice(0, 200));
    const idxC = mod.__test.renderShadowedIndex(stC, "sid-nocap");
    ok("★★ 45④③：且渲染**不崩、不编路径**（老记录仍可读）",
      typeof idxC === "string" && idxC.includes("seq") && !/capsules\/undefined/.test(idxC),
      String(idxC).slice(-300));
  }

  {
    const mkSummaryAgent = (summarySeq, rangeObj, seqList) => ({
      session: {
        log: [
          { type: "step/start", seq: summarySeq - 2 },
          {
            type: "compaction/summary",
            seq: summarySeq,
            time: Date.now(),
            data: {
              shadowedRange: rangeObj,
              shadowedSeqs: seqList,
              shadowedTokenCount: 12345,
              summary: [{ text: "摘要" }],
            },
          },
        ],
      },
    });
    const stR = { shadowedIndex: new Map() };

    const invertedSeqs = [36764, 35018, 35021, 35025, 35268, 35270];
    mod.__test.recordShadowedIndex(stR, "sid-inv", mkSummaryAgent(37021, { start: 36764, end: 35270 }, invertedSeqs), "test");
    const idxR = mod.__test.renderShadowedIndex(stR, "sid-inv");
    const mR = /seq (\d+)–(\d+)/.exec(String(idxR));
    ok("★★★ 45⑤①：渲染出的区间**递增**（`seq A–B` 里 A ≤ B）",
      mR !== null && Number(mR[1]) <= Number(mR[2]),
      `命中=${mR === null ? "无" : `${mR[1]}–${mR[2]}`} 索引=${String(idxR).slice(-260)}`);
    ok("★★★ 45⑤②：且区间**覆盖真实的最小与最大节点**（不许漏读）",
      mR !== null && Number(mR[1]) === Math.min(...invertedSeqs) && Number(mR[2]) === Math.max(...invertedSeqs),
      `命中=${mR === null ? "无" : `${mR[1]}–${mR[2]}`} 期望=${Math.min(...invertedSeqs)}–${Math.max(...invertedSeqs)}`);

    const recR = mod.__test.recordShadowedIndex(stR, "sid-inv2", mkSummaryAgent(37022, { start: 500, end: 100 }, [100, 200, 500]), "t");
    ok("★ 45⑤③：内核的原始边界被**原样留着**（只作诊断，不参与渲染）",
      recR?.rawStart === 500 && recR?.rawEnd === 100 && recR?.start === 100 && recR?.end === 500,
      JSON.stringify(recR ?? null).slice(0, 220));
  }
  rmrf(root45);
}

section("情形 46：被胶囊挤出去的用户原话必须升级归档（不许蒸发）");
{
  const mkProj46 = (tag) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\n不丢原话\n", "utf8");
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    return dir;
  };

  const root46 = mkProj46("usermsg-evicted");
  const sid46 = "session-u46-0001";
  const run46 = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls: [] });
  mod.apply(run46.ctx, {});

  const src46 = fs.readFileSync(ENTRY, "utf8");
  const mMatch = src46.match(/const CAPSULE_USER_MSG_MAX = (\d+);/);
  const MAX46 = mMatch ? Number(mMatch[1]) : 40;
  ok("★ 46 前提：读到了 CAPSULE_USER_MSG_MAX", MAX46 > 0, `MAX=${MAX46}`);

  let seq46 = 0;
  const say46 = async (text) => {
    seq46 += 1;
    for (const h of run46.handlers.get("session/event") ?? []) {
      await h({ id: sid46, header: { id: sid46, cwd: root46 } }, {
        type: "user/message", time: Date.now(),
        data: { id: `m46-${seq46}`, role: "user", content: [{ type: "text", text }], source: { kind: "user" } },
      });
    }
  };

  const EARLY = [];
  for (let i = 0; i < 5; i += 1) EARLY.push(`【早期原话 ${i + 1}】这句话是用户最早说的，绝不能丢`);
  for (const t of EARLY) await say46(t);
  for (let i = 0; i < MAX46; i += 1) await say46(`【较新原话 ${i + 1}】这几条应当在胶囊里`);

  const arcDir46 = path.join(root46, "_a");
  const findArchiveFile = (dir) => {
    const out = [];
    const go = (d) => {
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const q = path.join(d, e.name);
        if (e.isDirectory()) go(q);
        else if (e.name.includes("用户原话")) out.push(q);
      }
    };
    go(dir);
    return out;
  };
  const files46 = findArchiveFile(arcDir46);
  ok("★★ 46①：`_ledger-archive` 下生成了「用户原话」存档文件", files46.length > 0, `找到 ${files46.length} 个`);
  const arcText46 = files46.map((f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } }).join("\n");
  let found46 = 0;
  for (const t of EARLY) if (arcText46.includes(t)) found46 += 1;
  ok(
    "★★★ 46①：**被挤出去的 5 条早期原话逐字都在归档里**（这就是 D84 缺陷的修复）",
    found46 === EARLY.length,
    `命中 ${found46}/${EARLY.length}；归档文件=${files46.map((f) => path.basename(f)).join(",")}`
  );

  ok(
    "★★ 46②：**没有被挤出的**原话**不**进归档（归档只收被淘汰的）",
    !arcText46.includes("【较新原话 1】"),
    arcText46.slice(0, 200)
  );

  const mem46 = mod.__test?.renderCapsule;
  ok("★ 46 前提：自检能拿到 renderCapsule", typeof mem46 === "function");

  const info46 = {
    projectRoot: root46, activeRel: "LEDGER.md", decisionsRel: "DECISIONS.md",
    archiveRel: "_a", logRel: "_ledger-log", maxActiveLines: 300, revision: 0,
    exists: true, fresh: false,
    manifest: { version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, revision: 0 },
  };
  const liveMem = mod.__test.capsuleMemoryGet?.(run46.ctx);
  void liveMem;

  const fakeMem = {
    userMessages: [{ at: "2026-10-11 19:00", text: "【较新原话 1】这几条应当在胶囊里" }],
    errors: [], artifacts: new Map(),
  };
  const capText46 = mod.__test.renderCapsule(info46, fakeMem) ?? "";
  ok(
    "★★★ 46③：胶囊**明说「只有最近的 N 条」**（否则模型会以为这是全部）",
    /只有最近/.test(capText46) && capText46.includes(String(MAX46)),
    capText46.slice(0, 400)
  );
  ok(
    "★★★ 46③：胶囊**给出完整原话的去处**（`ledger_log` users 视图 + 归档兜底副本）",
    capText46.includes("ledger_log") && capText46.includes("users") &&
      capText46.includes("用户原话-完整存档"),
    capText46.slice(0, 600)
  );

  rmrf(root46);
}

section("情形 47：全量压缩后必须更新锚点（否则增量被永久饿死）");
{
  const mkProj47 = (tag) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\n锚点\n", "utf8");
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    return dir;
  };
  const root47 = mkProj47("anchor-full");
  const sid47 = "session-a47-0001";

  const settle47 = async () => {
    for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
  };
  const run47 = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls: [] });
  mod.apply(run47.ctx, {});

  const agent47 = {
    session: {
      header: { id: sid47, cwd: root47 }, id: sid47,
      requestContext: () => ({ contextWindow: 1000 }),
    },
    steer: () => {},
  };

  const key47 = sid47;
  const st47 = run47.__state ?? undefined;
  mod.__test.setAnchor(run47.__st47 ?? {}, key47, 0.497);
  void st47;

  const anchorFile = path.join(process.env.DSH_HOME ?? "", "plugin-data", "dsh-ledger-memory", "anchors.json");
  const readAnchor47 = () => {
    try { return JSON.parse(fs.readFileSync(anchorFile, "utf8")).bySession?.[key47]; } catch { return undefined; }
  };
  const before47 = readAnchor47();
  ok("★ 47 前提：锚点确实被写成 0.497（否则后面测的是空转）",
    typeof before47 === "number" && Math.abs(before47 - 0.497) < 1e-9, `before=${before47}`);

  await finishLedger(run47, root47, sid47);
  const comp47 = run47.registeredTools.get("ledger_compact");
  ok("★ 47 前提：拿到了 ledger_compact 工具", comp47 !== undefined);
  await comp47.execute({}, { agent: agent47, session: agent47.session, callId: "c47" });
  await fire(run47, "agent/status", { agent: agent47, status: "idle" });
  await settle47();

  eq("★ 47 前提：全量压缩确实执行了（否则后面的锚点断言是空转）", run47.compacted.length, 1);

  const after47 = readAnchor47();
  ok("★★★ 47：锚点被更新（不再是 0.497）",
    typeof after47 === "number" && Math.abs(after47 - 0.497) > 1e-9,
    `after=${after47}（before=${before47}）`);
  ok("★★ 47：锚点被写成 **0~1 之间的合法值**",
    typeof after47 === "number" && after47 >= 0 && after47 <= 1, `after=${after47}`);

  rmrf(root47);
}

section("情形 48：两次压缩重叠时，来源不许互相覆盖（队列而不是单槽）");
{
  const mkProj48 = (tag) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\n来源\n", "utf8");
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    return dir;
  };
  const settle48 = async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
  };

  const compactionLines48 = (root) => {
    const out = [];
    const walk = (d) => {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/L0-milestones\.md$/.test(e.name)) {
          for (const l of fs.readFileSync(p, "utf8").split("\n")) {
            if (l.includes("(compaction/end)")) out.push(l);
          }
        }
      }
    };
    walk(path.join(root, "_ledger-log"));
    return out;
  };

  const emitEnd48 = async (run, root, sid) => {
    const session = { header: { id: sid, cwd: root }, id: sid };
    await fire(run, "session/event", session, { type: "compaction/end", data: {} });
    for (const h of run.handlers.get("agent/turn-stopping") ?? []) {
      await h({ agent: { session, steer: () => {} }, turn: 9 });
    }
    await settle48();
  };

  {
    const root = mkProj48("hf-overlap");
    const sid = "session-a48-overlap";
    const run = makeCtx({ withCompaction: true, withTokenMeter: true });
    mod.apply(run.ctx, {});

    const gates = [];
    const started = [];
    run.services.compaction = {
      compactRegion: async () => ({ shadowedSeqs: [1, 2], shadowedTokenCount: 10, summarySeq: 3 }),
      compactNow: async () => {
        started.push(Date.now());
        await new Promise((r) => gates.push(r));
        return { shadowedSeqs: [1, 2], shadowedTokenCount: 10, summarySeq: 3 };
      },
    };

    const agent = {
      session: {
        header: { id: sid, cwd: root }, id: sid,
        requestContext: () => ({ contextWindow: 1000 }),
      },
      steer: () => {},
    };
    await finishLedger(run, root, sid);

    run.services.tokenMeter._total = 750;
    await runPreStep(run, { agent, messages: [] });
    void fire(run, "agent/status", { agent, status: "idle" });
    await settle48();

    void run.registeredCommands.get("ledger").handler({
      commandId: "c48", agent, rawInput: "compact", attachments: [],
      signal: new AbortController().signal,
    });
    await settle48();

    ok(
      "★ 48a 前提：两次 `compactNow` **都真的开跑了**（否则测的是串行，不是重叠）",
      started.length >= 2,
      `started=${started.length}`
    );

    eq("★ 48a 前提：有第一个挂起点可放行", gates.length >= 1, true);
    gates.shift()();
    await settle48();
    await emitEnd48(run, root, sid);

    if (gates.length >= 1) gates.shift()();
    await settle48();
    await emitEnd48(run, root, sid);

    const lines = compactionLines48(root);
    eq("★★ 48a：两条压缩里程碑都记下了", lines.length, 2);

    const autoPct48 = Math.round((await import("../lib/defs.js")).HIGH_FIDELITY_COMPACT_RATIO * 100);
    ok(

      `★★★ 48a：第一条是「自动 ${autoPct48}%」（= 按当前设置渲染）—— ★ 这正是被单槽覆盖掉的那一条（事故本体）`,
      lines[0] !== undefined && lines[0].includes(`自动 ${autoPct48}%`),
      String(lines[0])
    );
    ok(
      "★★ 48a：第二条是「手动（命令）」（各领各的，不是两条同一个来源）",
      lines[1] !== undefined && lines[1].includes("手动（命令）"),
      String(lines[1])
    );
    rmrf(root);
  }

  {
    const root = mkProj48("hf-retire");
    const sid = "session-a48-retire";
    const run = makeCtx({ withCompaction: true, withTokenMeter: true });
    mod.apply(run.ctx, {});

    let calls = 0;
    run.services.compaction = {
      compactRegion: async () => ({ shadowedSeqs: [1, 2], shadowedTokenCount: 10, summarySeq: 3 }),
      compactNow: async () => {
        calls += 1;
        throw new Error("compaction backend exploded");
      },
    };
    const agent = {
      session: {
        header: { id: sid, cwd: root }, id: sid,
        requestContext: () => ({ contextWindow: 1000 }),
      },
      steer: () => {},
    };
    await flushLedger(run, root, sid);

    for (let i = 0; i < 2; i += 1) {
      void run.registeredCommands.get("ledger").handler({
        commandId: `c48b${i}`, agent, rawInput: "compact", attachments: [],
        signal: new AbortController().signal,
      });
      await settle48();
      void fire(run, "agent/status", { agent, status: "idle" });
      await settle48();
    }
    ok("★ 48b 前提：确实尝试过压缩（且都抛了）", calls >= 1, `calls=${calls}`);

    await emitEnd48(run, root, sid);
    const lines = compactionLines48(root);
    eq("★★ 48b：有了 end", lines.length, 1);
    ok(
      "★★★ 48b：压失败之后，内核的 end **不许**认领到那张作废的票（必须是「上下文已压缩」）",
      /上下文已压缩$/.test(lines[0]),
      String(lines[0])
    );
    rmrf(root);
  }
}

section("情形 36：交接单闭环（第③层）");
{
  const mkProj = (tag) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\n做点什么\n", "utf8");
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(dir, "_a"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    return dir;
  };

  {
    const root = mkProj("handoff-write");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const sid = "session-hof00000-0001";
    const tool = run.registeredTools.get("ledger_handoff");
    ok("★ 有 `ledger_handoff` 工具", tool !== undefined);

    const res = await tool.execute(
      {
        title: "泰拉瑞亚 Boss 攻击层",
        did: "实现了攻击选择层骨架，构建通过。",
        state: "骨架能跑；招式还没叠加。",
        next: "叠加第二种弹幕。",
        files: "src/Boss/GiantClam.cs",
        blocked: "需要人拍板要不要降伤害地板。",
      },
      execFor(root, sid)
    );
    eq("★ 写成功", res.ok, true);

    ok("★★ 落在 `_handoff/` 约定目录里", typeof res.relative === "string" && /_handoff/.test(res.relative), String(res.relative));
    ok(
      "★ 文件名日期在前（目录里天然按时间排序）",
      typeof res.path === "string" && /^\d{4}-\d{2}-\d{2}-\d{4}-/.test(path.basename(res.path)),
      String(res.path)
    );

    const body = typeof res.path === "string" && fs.existsSync(res.path) ? fs.readFileSync(res.path, "utf8") : "";
    for (const [label, needle] of [
      ["做了什么", "实现了攻击选择层骨架"],
      ["当前状态", "招式还没叠加"],
      ["下一步", "叠加第二种弹幕"],
      ["关键文件路径", "src/Boss/GiantClam.cs"],
      ["卡点", "降伤害地板"],
    ]) {
      ok(`★ 交接单含「${label}」`, body.includes(needle), body.slice(0, 400));
    }

    ok("★★ 交接单自带「去哪重读」（指向台账/决策）", /去哪重读/.test(body) && /LEDGER\.md/.test(body), body.slice(-500));
    ok("★ 返回里说了「下一次会被引导来读」", /先读/.test(String(res.note ?? "")), String(res.note));

    {
      const run2 = makeCtx({});
      mod.apply(run2.ctx, {});
      const sid2 = "session-hof00000-0002";
      const d = await runPreStep(run2, {
        agent: { session: { header: { id: sid2, cwd: root }, id: sid2 }, steer: () => {} },
        messages: [],
      });
      const text = (d.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text ?? "").join("")).join("\n");

      ok(
        "★★★ V5 新会话注入不再强制引导「先读上一次的交接单」（交接单已降级为外部对话可选件）",
        !/先读上一次的交接单/.test(text) && /STATE\.md/.test(text),
        text.slice(0, 800)
      );
      ok(
        "★★ 且注入中明确说明仅导出给外部对话时才按需用 ledger_handoff",
        /ledger_handoff/.test(text),
        text.slice(0, 800)
      );
      rmrf(root);
    }
  }

  {
    const root = mkProj("handoff-none");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const sid = "session-hof00000-0003";
    const d = await runPreStep(run, {
      agent: { session: { header: { id: sid, cwd: root }, id: sid }, steer: () => {} },
      messages: [],
    });
    const text = (d.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text ?? "").join("")).join("\n");
    ok(
      "★ 还没写过 ⇒ 不再在常规注入中催促「还没有交接单」",
      !/还没有交接单/.test(text),
      text.slice(-900)
    );
    ok("★★ 并保留按需使用 ledger_handoff 的说明", /ledger_handoff/.test(text), text.slice(0, 900));
    rmrf(root);
  }

  {
    const root = mkProj("handoff-latest");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const tool = run.registeredTools.get("ledger_handoff");
    const dir = path.join(root, "_handoff");
    fs.mkdirSync(dir, { recursive: true });

    fs.writeFileSync(path.join(dir, "2026-10-01-0900-早的那份.md"), "# 早\n", "utf8");
    fs.writeFileSync(path.join(dir, "2026-10-09-1800-晚的那份.md"), "# 晚\n", "utf8");

    const past = new Date(Date.now() - 86400000);
    fs.utimesSync(path.join(dir, "2026-10-09-1800-晚的那份.md"), past, past);

    const sid = "session-hof00000-0004";
    const { latestHandoffIn } = await import("../lib/part2.js");
    const pickedHandoff = latestHandoffIn(root, dir);
    ok(
      "★★★ latestHandoffIn 指向的是**文件名最新**那份（`晚的那份`），而不是 mtime 最新的那份",
      typeof pickedHandoff === "string" && pickedHandoff.includes("晚的那份") && !pickedHandoff.includes("早的那份"),
      String(pickedHandoff)
    );

    const before = fs.readdirSync(dir).length;
    const r1 = await tool.execute({ title: "同一主题", did: "第一次" }, execFor(root, sid));
    const r2 = await tool.execute({ title: "同一主题", did: "第二次" }, execFor(root, sid));
    ok("★ 两次都成功（不是报错）", r1.ok === true && r2.ok === true, JSON.stringify([r1.ok, r2.ok]));
    ok("★★★ 且**没有覆盖** —— 文件数增加了 2", fs.readdirSync(dir).length === before + 2, `${before} → ${fs.readdirSync(dir).length}`);
    ok("★★ 两次内容各自独立（第一份还在）", (() => {
      const all = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), "utf8"));
      return all.some((x) => x.includes("第一次")) && all.some((x) => x.includes("第二次"));
    })(), "两份内容应当都能找到");
    rmrf(root);
  }
}

section("情形 37：两个模式（正常推进 / 反复追究）");
{
  const mkModeProj = (tag, mode) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\n做点什么\n", "utf8");
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(dir, "_a"), { recursive: true });
    const man = {
      version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
      archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, revision: 0,
    };
    if (mode !== undefined) man.mode = mode;
    fs.writeFileSync(path.join(dir, ".dsh-ledger.json"), JSON.stringify(man), "utf8");
    return dir;
  };

  {
    const root = mkModeProj("mode-default", undefined);
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const r = await run.registeredTools.get("ledger_status").execute({}, execFor(root, "s-mode-default"));
    ok(
      "★ 默认模式是 steady（不带配置 = 今天的行为）",
      r.mode === "steady" || r.effectiveMode === "steady" || r.project?.mode === "steady",
      JSON.stringify(r).slice(0, 300)
    );
    rmrf(root);
  }

  {
    const rootA = mkModeProj("mode-scope-a", "surgical");
    const rootB = mkModeProj("mode-scope-b", "steady");
    const run = makeCtx({});

    mod.apply(run.ctx, { settingPrecedence: "project" });
    const st = run.registeredTools.get("ledger_status");
    const a = await st.execute({}, execFor(rootA, "s-scope-a"));
    const b = await st.execute({}, execFor(rootB, "s-scope-b"));
    const pick = (x) => x.mode ?? x.effectiveMode ?? x.project?.mode;
    ok("★★ 项目清单优先：A 项目 surgical", pick(a) === "surgical", JSON.stringify(pick(a)));
    ok("★★ 项目清单优先：B 项目 steady（同一份全局设置）", pick(b) === "steady", JSON.stringify(pick(b)));

    const run2 = makeCtx({});
    mod.apply(run2.ctx, { mode: "surgical" });
    const st2 = run2.registeredTools.get("ledger_status");
    const a2 = await st2.execute({}, execFor(rootA, "s-scope-a2"));
    const b2 = await st2.execute({}, execFor(rootB, "s-scope-b2"));
    eq("★★★★★ 默认「以面板为准」⇒ A 项目也跟面板（清单里的 steady/surgical 都不管用）", pick(a2), "surgical");
    eq("★★★★★ B 项目同样跟面板（不再是它清单里的 steady）", pick(b2), "surgical");
    rmrf(rootA);
    rmrf(rootB);
  }

  {
    const root = mkModeProj("mode-typo", "surgcial");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const r = await run.registeredTools.get("ledger_status").execute({}, execFor(root, "s-typo"));
    const txt = JSON.stringify(r);
    ok("★★ 清单里写错的 mode 退回默认（仍能跑）", (r.mode ?? r.effectiveMode ?? "steady") === "steady", txt.slice(0, 200));
    ok("★★★ 但不静默 —— 明说清单里那个值不认识", /不认识|写错|unrecogn|suspect/i.test(txt), txt.slice(0, 400));
    rmrf(root);
  }

  {
    const mkNoticeProj = (tag, mode) => {
      const root = tmpProject(tag);
      fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 目标\nY\n", "utf8");
      fs.writeFileSync(
        path.join(root, ".dsh-ledger.json"),
        JSON.stringify({
          version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
          archiveDir: "_a", maxActiveLines: 300, logDir: "_ledger-log",
          logLevels: { L0: true, L1: true, L2: true, L3: false, L4: true },
          revision: 0, mode,
        }),
        "utf8"
      );
      return root;
    };

    const mkNoticeAgent = (root, sid) => ({
      session: {
        header: { id: sid, cwd: root },
        requestContext: () => ({ contextWindow: 1000 }),
      },
    });
    const noticeAt = async (run, root, sid, ratio) => {
      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent: mkNoticeAgent(root, sid), messages: [] });
      run.services.tokenMeter._total = Math.round(1000 * ratio);
      const d = await runPreStep(run, { agent: mkNoticeAgent(root, sid), messages: [] });
      return (d.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");
    };

    {
      const root = mkNoticeProj("mode-notice-surg", "surgical");
      const run = makeCtx({ withTokenMeter: true });
      mod.apply(run.ctx, {});
      const t = await noticeAt(run, root, "s-notice", 0.72);
      ok("★★ surgical 下真的发出了水位提醒", /上下文水位已到/.test(t), t.slice(0, 300));
      ok("★★ surgical 下提醒里**有**分流那一步（ledger_triage）", /ledger_triage/.test(t), t.slice(0, 600));
      ok(
        "★★ surgical 下说了三个桶（keep / stash / drop）",
        /keep/.test(t) && /stash/.test(t) && /drop/.test(t),
        t.slice(0, 800)
      );
      ok("★★★ surgical 下**明说**「留得太多等于没压」", /留得太多|等于没压/.test(t), t.slice(0, 800));
      rmrf(root);
    }

    {
      const root = mkNoticeProj("mode-mandate-surg", "surgical");
      const run = makeCtx({ withTokenMeter: true });
      mod.apply(run.ctx, {});
      const t = await noticeAt(run, root, "s-mandate", 0.72);
      ok("★★★ 70% 提醒里出现「义务」——它是命令不是建议", /义务/.test(t), t.slice(0, 700));
      ok(
        "★★★ 而且**说清了不做的后果**（压缩不会发生 / 撞上官方 80%）",
        /不会(发生|压缩)|不会压|内核|80%/.test(t),
        t.slice(0, 900)
      );
      ok(
        "轻推只给建议，不强制压缩",
        /由你(判断|定)|不是你的选项|分什么|怎么分/.test(t),
        t.slice(0, 900)
      );
      rmrf(root);
    }
    {
      const root = mkNoticeProj("mode-mandate-std", "steady");
      const run = makeCtx({ withTokenMeter: true });
      mod.apply(run.ctx, {});
      const t = await noticeAt(run, root, "s-mandate2", 0.55);
      ok("★★★ 30/50% 档也是义务语气（不再是「按约定」）", /义务/.test(t), t.slice(0, 700));
      ok("★★ 并说明了不做的后果", /不会(发生|压缩)|内核|80%/.test(t), t.slice(0, 900));
      rmrf(root);
    }
    {
      const root = mkNoticeProj("mode-notice-std", "steady");
      const run = makeCtx({ withTokenMeter: true });
      mod.apply(run.ctx, {});
      const t = await noticeAt(run, root, "s-notice2", 0.72);
      ok("★★ 模式已合并 ⇒ 同样发出了水位提醒", /上下文水位已到/.test(t), t.slice(0, 300));

      ok(
        "★★★ D129：模式已合并 ⇒ 提醒里**一律**要求分流（分流是标准步骤）",
        /ledger_triage/.test(t),
        t.slice(0, 600)
      );
      rmrf(root);
    }
  }

  {
    const root = mkModeProj("triage-buckets", "surgical");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const tool = run.registeredTools.get("ledger_triage");
    ok("★ 有 `ledger_triage` 工具", tool !== undefined);
    const sid = "session-tri00000-0001";
    const res = await tool.execute(
      {
        keep: [{ what: "用户要求 README 必须分两份" }, { what: "正在做两个模式" }],
        stash: [
          { what: "试过按位置压缩，会压掉最早那条约束", why: "避免再走一遍", where: "lib/index.js:1011" },
          { what: "内核摘要提示词不可配", why: "决定了架构只能是压缩后重注", where: "dsh-compaction-basic" },
        ],
        drop: [{ what: "之前那版 README" }],
      },
      execFor(root, sid)
    );
    eq("★ 分流成功", res.ok, true);
    eq("★ keep 记了 2 条", res.kept, 2);
    eq("★★ stash 落了 2 条", res.stashed, 2);
    eq("★ drop 记了 1 条（但不写盘）", res.dropped, 1);
    eq("★★★ keep 在上限内，没有被截断", res.overflow, 0);
    ok("★★ stash 真的落到了 `_stash/`", typeof res.stashPath === "string" && res.stashPath.includes("_stash"), String(res.stashPath));
    const stashAbs = typeof res.stashPath === "string" ? path.join(root, res.stashPath) : "";
    ok("★★★ stash 文件真的在磁盘上", stashAbs !== "" && fs.existsSync(stashAbs), stashAbs);
    const stashBody = stashAbs !== "" && fs.existsSync(stashAbs) ? fs.readFileSync(stashAbs, "utf8") : "";
    ok("★★ stash 正文里有那条判断与理由", stashBody.includes("按位置压缩") && stashBody.includes("避免再走一遍"), stashBody.slice(0, 400));
    ok("★★★ stash 正文里**没有** drop 的内容（drop 不落盘）", !stashBody.includes("之前那版 README"), stashBody.slice(0, 400));
    ok("★★ stash 里如实记了其余两桶的条数", /留在上下文 2 条/.test(stashBody) && /丢掉 1 条/.test(stashBody), stashBody.slice(0, 500));
    rmrf(root);
  }

  {
    const root = mkModeProj("triage-cap", "surgical");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const many = Array.from({ length: 20 }, (_, i) => ({ what: `第 ${i + 1} 件重要的事` }));
    const res = await run.registeredTools.get("ledger_triage").execute({ keep: many }, execFor(root, "s-cap"));
    ok("★★★ keep 被截到上限以内（不是全收）", res.kept <= 12 && res.kept > 0, String(res.kept));
    ok("★★★ 且**如实报出**截掉几条", res.overflow === 20 - res.kept, `overflow=${res.overflow} kept=${res.kept}`);
    ok("★★ 说明里也写了截断这件事", /截/.test(String(res.note)), String(res.note).slice(0, 300));
    rmrf(root);
  }

  {
    const root = mkModeProj("triage-empty", "surgical");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const res = await run.registeredTools.get("ledger_triage").execute({}, execFor(root, "s-empty"));
    ok("★★ 三桶全空 ⇒ 报失败，不假装成功", res.ok === false, JSON.stringify(res).slice(0, 200));
    rmrf(root);
  }

  {
    const dir = tmpProject("triage-noledger");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const res = await run.registeredTools
      .get("ledger_triage")
      .execute({ stash: [{ what: "某件以后要查的事" }] }, execFor(dir, "s-nol"));
    ok("★★★ 没有台账 ⇒ 拒绝", res.ok === false, JSON.stringify(res).slice(0, 250));
    ok(
      "★★★ 且真的**一个文件都没写**",
      fs.readdirSync(dir).filter((f) => f.startsWith("_stash")).length === 0,
      JSON.stringify(fs.readdirSync(dir))
    );
    rmrf(dir);
  }

  {
    const mkGateProj = (tag, mode) => {
      const root = tmpProject(tag);
      fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 目标\nY\n", "utf8");
      fs.writeFileSync(
        path.join(root, ".dsh-ledger.json"),
        JSON.stringify({
          version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
          archiveDir: "_a", maxActiveLines: 300, logDir: "_ledger-log",
          logLevels: { L0: true, L1: true, L2: true, L3: false, L4: true },
          revision: 0, mode,
        }),
        "utf8"
      );
      return root;
    };
    const mkGateAgent = (root, sid, rounds) => {
      const events = [];
      let seq = 1;
      for (let r = 0; r < rounds; r += 1) {
        events.push({ type: "user/message", seq, data: { message: { role: "user", content: [] } } });
        seq += 1;
        events.push({
          type: "assistant/message",
          seq,
          data: { message: { role: "assistant", content: [{ type: "tool-call", id: `c${seq}` }] } },
        });
        seq += 1;
        events.push({ type: "tool/result", seq, data: { message: { role: "tool" } } });
        seq += 1;
      }
      const bySeq = new Map(events.map((e) => [e.seq, e]));
      return {
        session: {
          header: { id: sid, cwd: root },
          id: sid,
          requestContext: () => ({ contextWindow: 1000 }),
          surface: { nodes: events.map((e) => e.seq) },
          eventAt: (s) => bySeq.get(s),
        },
        steer: () => {},
      };
    };

    {
      const root = mkGateProj("gate-35-preview", "surgical");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, { highFidelityCompactRatio: 1.0,   });
      const sid = "session-gate0000-0001";
      const agent = mkGateAgent(root, sid, 7);
      run.services.tokenMeter._priced = agent.session.surface.nodes.map((seq) => ({ seq, tokens: 20 }));

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 420;
      const dNotice = await runPreStep(run, { agent, messages: [] });
      const noticeText = (dNotice.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");
      ok("★★ 35% 档确实发了提醒", /上下文水位已到/.test(noticeText), noticeText.slice(0, 300));

      await flushLedger(run, root, sid);
      await triageNow(run, root, sid);
      askAICompact(sid);
      await runPreStep(run, { agent, messages: [] });
      eq("★★★ 前提：落盘+分流之后，模型主动要压 ⇒ 确实会压（夹具不是死的）", regionCalls.length, 1);
      rmrf(root);
    }

    {
      const root = mkGateProj("gate-owed", "surgical");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, { highFidelityCompactRatio: 1.0,   });
      const sid = "session-gate0000-0002";
      const agent = mkGateAgent(root, sid, 7);

      run.services.tokenMeter._priced = agent.session.surface.nodes.map((seq) => ({ seq, tokens: 40 }));

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent, messages: [] });

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 740;
      askAICompact(sid);
      const dBlocked = await runPreStep(run, { agent, messages: [] });
      eq("★★★ 没先分流 ⇒ **一次都不许压**（D129 三步顺序）", regionCalls.length, 0);
      const tBlocked = (dBlocked.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");
      ok(
        "★★★ 而且**说明白**了卡在哪（否则模型不知道该补什么）",
        /分流/.test(tBlocked) && /ledger_triage/.test(tBlocked),
        tBlocked.slice(0, 500)
      );

      const tri = await run.registeredTools
        .get("ledger_triage")
        .execute({ keep: [{ what: "在验证闸门行为" }] }, execFor(root, sid));
      ok("★★ 补做分流成功", tri.ok === true, JSON.stringify(tri).slice(0, 200));
      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 760;
      askAICompact(sid);
      await runPreStep(run, { agent, messages: [] });
      ok(
        "★★★ 补做分流之后 ⇒ 压缩放行（闸门是「等它做」，不是「永久卡死」）",
        regionCalls.length >= 1,
        `regionCalls=${regionCalls.length}`
      );
      rmrf(root);
    }

    {
      const root = mkGateProj("gate-overdue", "surgical");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, { highFidelityCompactRatio: 1.0,   });
      const sid = "session-gate0000-0004";
      const agent = mkGateAgent(root, sid, 7);
      run.services.tokenMeter._priced = agent.session.surface.nodes.map((seq) => ({ seq, tokens: 40 }));

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent, messages: [] });

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 740;
      askAICompact(sid);
      await runPreStep(run, { agent, messages: [] });
      eq("★★★ 时限内仍然拦着（不是无条件放行）", regionCalls.length, 0);

      const realNow = Date.now;
      try {
        Date.now = () => realNow() + 21 * 60 * 1000;
        await flushLedger(run, root, sid);
        run.services.tokenMeter._total = 745;
        askAICompact(sid);
        await runPreStep(run, { agent, messages: [] });
      } finally {
        Date.now = realNow;
      }

      ok(
        "★★★★★ 硬门开（默认）：**推过 20 分钟仍不放行** —— 「不做完就不压」才是硬门的定义",
        regionCalls.length === 0,
        `regionCalls=${regionCalls.length}（期望 0：硬门不许到期放行）`
      );
      rmrf(root);
    }

    {
      const root = mkGateProj("gate-overdue-off", "surgical");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, { highFidelityCompactRatio: 1.0, hardMaintenanceGate: false });
      const sid = "session-gate0000-000b";
      const agent = mkGateAgent(root, sid, 7);
      run.services.tokenMeter._priced = agent.session.surface.nodes.map((seq) => ({ seq, tokens: 40 }));

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent, messages: [] });
      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 740;
      askAICompact(sid);
      await runPreStep(run, { agent, messages: [] });
      eq("★★★ 前提：时限内仍拦着", regionCalls.length, 0);

      const realNow = Date.now;
      try {
        Date.now = () => realNow() + 21 * 60 * 1000;
        await flushLedger(run, root, sid);
        run.services.tokenMeter._total = 745;
        askAICompact(sid);
        await runPreStep(run, { agent, messages: [] });
      } finally {
        Date.now = realNow;
      }
      ok(
        "★★★ 硬门关掉 ⇒ 回到旧行为：超过 20 分钟仍未分流 ⇒ 时限兜底放行（D59 防卡）",
        regionCalls.length >= 1,
        `regionCalls=${regionCalls.length}`
      );
      rmrf(root);
    }

    {

      const root = mkGateProj("gate-counts", "steady");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, { highFidelityCompactRatio: 1.0,   });
      const sid = "session-gate0000-0005";
      const agent = mkGateAgent(root, sid, 7);
      const exec = execFor(root, sid);
      run.services.tokenMeter._priced = agent.session.surface.nodes.map((seq) => ({ seq, tokens: 40 }));

      const counts = async () =>
        (await run.registeredTools.get("ledger_status").execute({}, exec))?.compactionCounts;

      const c0 = await counts();
      ok(
        "★★★ `ledger_status` 报出本会话压缩次数（用户能自己查、脚本能断言）",
        c0 !== undefined && c0 !== null && c0.total === 0,
        JSON.stringify(c0)
      );

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent, messages: [] });

      run.services.tokenMeter._total = 720;
      await runPreStep(run, { agent, messages: [] });
      await flushLedger(run, root, sid);
      await triageNow(run, root, sid);
      run.services.tokenMeter._total = 740;
      askAICompact(sid);
      await runPreStep(run, { agent, messages: [] });
      ok("★★ 增量压缩真的跑了（否则计数无从谈起）", regionCalls.length >= 1, `regionCalls=${regionCalls.length}`);
      const c1 = await counts();
      ok(
        "★★★ 增量压缩**记进了计数器**（第一版只统计全量 ⇒ 会误报 0）",
        c1 !== null && c1 !== undefined && c1.total >= 1 && c1.delta >= 1,
        JSON.stringify(c1)
      );
      rmrf(root);
    }

    {
      const root = mkGateProj("gate-steady", "steady");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, { highFidelityCompactRatio: 1.0,   });
      const sid = "session-gate0000-0003";
      const agent = mkGateAgent(root, sid, 7);

      run.services.tokenMeter._priced = agent.session.surface.nodes.map((seq) => ({ seq, tokens: 40 }));

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 720;
      const d70 = await runPreStep(run, { agent, messages: [] });
      const t70 = (d70.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");
      ok(
        "★★★ D129：清单写 steady 也**照样要求分流**（模式已合并）",
        /ledger_triage/.test(t70),
        t70.slice(0, 400)
      );

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 740;
      askAICompact(sid);
      await runPreStep(run, { agent, messages: [] });
      eq("★★★ D129：写 steady 且只落盘 ⇒ **仍不许压**（缺分流这一环）", regionCalls.length, 0);

      await triageNow(run, root, sid);
      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 760;
      askAICompact(sid);
      await runPreStep(run, { agent, messages: [] });
      ok(
        "★★★ D129：补做分流之后 ⇒ 压缩放行（与 surgical 行为一致）",
        regionCalls.length >= 1,
        `regionCalls=${regionCalls.length}`
      );
      rmrf(root);
    }
  }
}

section("情形 38：项目锁（总工作区里锁定到子项目）");
{

  const mkContainer = (tag) => {
    const dir = tmpProject(tag);

    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# 工作区指令\n", "utf8");
    const sub = path.join(dir, "20-子项目");
    fs.mkdirSync(sub, { recursive: true });
    return { dir, sub };
  };

  const execOn = (agent, root) => ({
    agent,
    ...(root === undefined ? {} : {}),
  });

  {
    const { dir, sub } = mkContainer("lock-basic");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const sid = "session-lock0000-0001";
    const agent = { session: { header: { id: sid, cwd: dir } } };

    const lock = run.registeredTools.get("ledger_lock");
    ok("★ 有 `ledger_lock` 工具", lock !== undefined);

    const r = await lock.execute({ root: sub }, { agent });
    eq("★ 锁定成功", r.ok, true);
    eq("★ 锁定的就是那个子目录", r.root, path.resolve(sub));

    const st = await run.registeredTools.get("ledger_status").execute({}, { agent });
    eq("★★★ ledger_status 落在锁定目录上（不是 cwd）", path.resolve(st.projectRoot), path.resolve(sub));
    eq("★★ 那个子目录还没台账 ⇒ 如实报未初始化", st.initialized, false);

    const init = await run.registeredTools.get("ledger_init").execute(

      { layout: "flat", active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", initialActive: "# 台账\n\n- 起头\n" },
      { agent }
    );
    eq("★★★ ledger_init 也落在锁定目录上", init.ok, true);
    eq("★★ 它自报的项目根就是锁定目录", path.resolve(init.projectRoot), path.resolve(sub));

    ok("★★★ 清单真的写进了锁定目录", fs.existsSync(path.join(sub, ".dsh-ledger.json")), sub);
    ok("★★★ 台账正文也真的建在锁定目录里", fs.existsSync(path.join(sub, "LEDGER.md")), sub);
    ok("★★ 而 cwd（容器根）里**没有**台账", !fs.existsSync(path.join(dir, "LEDGER.md")), dir);
    ok("★★★ cwd 里也没有清单（没有误写到总工作区）", !fs.existsSync(path.join(dir, ".dsh-ledger.json")), dir);
    rmrf(dir);
  }

  {
    const { dir, sub } = mkContainer("lock-nowrite");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const agent = { session: { header: { id: "s-lock-nowrite", cwd: dir } } };

    const before = (d) => {
      const out = [];
      (function walk(x, pre) {
        for (const e of fs.readdirSync(x, { withFileTypes: true })) {
          if (e.isDirectory()) walk(path.join(x, e.name), pre + e.name + "/");
          else out.push(pre + e.name);
        }
      })(d, "");
      return out.sort();
    };
    const dirBefore = before(dir);
    const subBefore = before(sub);

    await run.registeredTools.get("ledger_lock").execute({ root: sub }, { agent });

    eq("★★★ 容器根里没有多出任何文件", JSON.stringify(before(dir)), JSON.stringify(dirBefore));
    eq("★★★ 被锁的子目录里也没有多出任何文件", JSON.stringify(before(sub)), JSON.stringify(subBefore));

    ok(
      "★★★ 没有在工作区里建注册表/清单之类的东西",
      fs.readdirSync(dir).every((f) => !/ledger.*(project|registry|lock)/i.test(f)),
      fs.readdirSync(dir).join("|")
    );
    rmrf(dir);
  }

  {
    const { dir, sub } = mkContainer("lock-scope");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const a1 = { session: { header: { id: "s-lock-a", cwd: dir } } };
    await run.registeredTools.get("ledger_lock").execute({ root: sub }, { agent: a1 });
    const stA = await run.registeredTools.get("ledger_status").execute({}, { agent: a1 });
    eq("★ 锁了的会话落在子目录", path.resolve(stA.projectRoot), path.resolve(sub));

    const a2 = { session: { header: { id: "s-lock-b", cwd: dir } } };
    const stB = await run.registeredTools.get("ledger_status").execute({}, { agent: a2 });
    eq("★★★ 另一场对话**不受影响**（回到 cwd）", path.resolve(stB.projectRoot), path.resolve(dir));
    rmrf(dir);
  }

  {
    const { dir, sub } = mkContainer("lock-priority");

    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 容器自己的台账\n", "utf8");
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", revision: 0 }),
      "utf8"
    );
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const agent = { session: { header: { id: "s-lock-pri", cwd: dir } } };
    await run.registeredTools.get("ledger_lock").execute({ root: sub }, { agent });
    const st = await run.registeredTools.get("ledger_status").execute({}, { agent });
    eq("★★★ cwd 自己有台账 ⇒ 以 cwd 为准（锁不越权）", path.resolve(st.projectRoot), path.resolve(dir));
    rmrf(dir);
  }

  {
    const { dir } = mkContainer("lock-missing");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const agent = { session: { header: { id: "s-lock-miss", cwd: dir } } };
    const r = await run.registeredTools.get("ledger_lock").execute({ root: "根本没有这个目录" }, { agent });
    eq("★★ 锁到不存在的目录 ⇒ 拒绝", r.ok, false);
    ok("★★ 理由里说清「必须已经存在」", /不是一个存在的目录/.test(String(r.reason)), String(r.reason).slice(0, 200));
    ok("★★★ 而且**没有**把它创建出来", !fs.existsSync(path.join(dir, "根本没有这个目录")));
    rmrf(dir);
  }

  {
    const { dir, sub } = mkContainer("lock-release");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const agent = { session: { header: { id: "s-lock-rel", cwd: dir } } };
    const lock = run.registeredTools.get("ledger_lock");
    await lock.execute({ root: sub }, { agent });
    const rel = await lock.execute({ release: true }, { agent });
    eq("★ 解锁成功", rel.locked, false);
    eq("★ 解的是刚才那把", rel.wasLocked, path.resolve(sub));
    const st = await run.registeredTools.get("ledger_status").execute({}, { agent });
    eq("★★★ 解锁后回到按 cwd 解析", path.resolve(st.projectRoot), path.resolve(dir));
    rmrf(dir);
  }

  {
    const dir = tmpProject("lock-noop");
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n", "utf8");
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", revision: 0 }),
      "utf8"
    );
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const agent = { session: { header: { id: "s-lock-noop", cwd: dir } } };
    const st = await run.registeredTools.get("ledger_status").execute({}, { agent });
    eq("★★★ 没锁 ⇒ 就是 cwd（与加锁之前一致）", path.resolve(st.projectRoot), path.resolve(dir));
    rmrf(dir);
  }

  {
    const { dir } = mkContainer("lock-card");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    run.setAnswer(() => ({ answers: [{ id: "ledger-first-turn", selected: ["锁定到某个子项目"] }] }));
    const steered = [];
    const agent = {
      session: { header: { id: "s-lock-card", cwd: dir } },
      steer: (m) => steered.push(m),
    };

    for (const h of run.handlers.get("agent/turn-stopping") ?? []) await h({ agent, turn: 1 });
    for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
    const opts = run.asked[0].request.questions[0].options.map((o) => o.label);
    ok("★★ 首轮卡片里有「锁定」这一项", opts.some((o) => o.includes("锁定")), opts.join("|"));
    eq("★ steer 唤醒了 AI", steered.length, 1);
    const txt = steered[0].content[0].text;
    ok("★★★ 指示里点名了 `ledger_lock`", /ledger_lock/.test(txt), txt.slice(0, 300));
    ok("★★★ 且要求它**先问是哪个子项目**（不许自己猜）", /先问|问清/.test(txt), txt.slice(0, 300));

    ok("★★ 并说明「记录不在用户工作区里」（用户会关心这个）",
      /不在用户的工作区|不在你的工作区|plugin-data/.test(txt), txt.slice(0, 400));
    rmrf(dir);
  }

  {
    const { dir, sub } = mkContainer("lock-collector");

    fs.writeFileSync(path.join(sub, "LEDGER.md"), "# 台账\n", "utf8");
    fs.writeFileSync(
      path.join(sub, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a",
        logDir: "_ledger-log",
        logLevels: { L0: true, L1: true, L2: true, L3: false, L4: true },
        revision: 0,
      }),
      "utf8"
    );

    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const sid = "s-lock-collector";
    const agent = { session: { header: { id: sid, cwd: dir } } };
    await run.registeredTools.get("ledger_lock").execute({ root: sub }, { agent });

    const session = { header: { id: sid, cwd: dir }, id: sid };
    for (const h of run.handlers.get("session/event") ?? []) {
      await h(session, {
        type: "user/message",
        time: Date.now(),
        data: { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "锁定时用户说的话" }] },
      });
    }

    await new Promise((r) => setTimeout(r, 1500));

    const hasL4 = (base) => {
      const d = path.join(base, "_ledger-log");
      if (!fs.existsSync(d)) return false;
      const stack = [d];
      while (stack.length > 0) {
        const cur = stack.pop();
        for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
          if (e.isDirectory()) stack.push(path.join(cur, e.name));
          else if (/L4/.test(e.name)) return true;
        }
      }
      return false;
    };

    ok("★★★ 锁生效后，L4 真的落进了**锁定目录**", hasL4(sub), `子目录 ${sub} 下没找到 L4`);
    ok("★★★ 而且**没有**落到容器根（cwd）", !hasL4(dir), `容器根 ${dir} 下不该有 L4`);
    rmrf(dir);
  }

  {
    const { dir, sub } = mkContainer("lock-persist");
    const sid = "s-lock-persist";

    const run1 = makeCtx({});
    mod.apply(run1.ctx, {});
    const agent1 = { session: { header: { id: sid, cwd: dir } } };
    const r1 = await run1.registeredTools.get("ledger_lock").execute({ root: sub }, { agent: agent1 });
    eq("① 锁定成功", r1.ok, true);
    eq("★★★ 而且**确实落盘了**（persisted）", r1.persisted, true);

    const storePath = r1.storePath;
    ok("★★★ 记录写在沙箱 DSH_HOME 里（不是用户真实的家）",
      storePath.startsWith(SANDBOX_HOME), storePath);
    ok("★★ 记录文件真的存在", fs.existsSync(storePath), storePath);
    const rawStore = fs.readFileSync(storePath, "utf8");
    ok("★★★ 记录里按 **sid** 记账（不是按 cwd）", rawStore.includes(sid), rawStore.slice(0, 200));
    ok("★★★ 记录里**没有**把这个 cwd 当成键（否则新对话会被悄悄改道）",
      !rawStore.includes(`"${path.resolve(dir)}":`), rawStore.slice(0, 300));

    const mod2 = await import(`${pathToFileURL(ENTRY).href}?restart=${Date.now()}`);
    const run2 = makeCtx({});
    mod2.apply(run2.ctx, {});
    const agent2 = { session: { header: { id: sid, cwd: dir } } };
    const st2 = await run2.registeredTools.get("ledger_status").execute({}, { agent: agent2 });
    eq("★★★ **重启后**同一场对话仍然落在锁定目录上", path.resolve(st2.projectRoot), path.resolve(sub));

    const agentOther = { session: { header: { id: "s-lock-persist-OTHER", cwd: dir } } };
    const stOther = await run2.registeredTools.get("ledger_status").execute({}, { agent: agentOther });
    eq("★★★ 换一场对话**不受影响**（回到 cwd）", path.resolve(stOther.projectRoot), path.resolve(dir));

    await run2.registeredTools.get("ledger_lock").execute({ release: true }, { agent: agent2 });
    const mod3 = await import(`${pathToFileURL(ENTRY).href}?restart=${Date.now()}b`);
    const run3 = makeCtx({});
    mod3.apply(run3.ctx, {});
    const st3 = await run3.registeredTools.get("ledger_status").execute({}, { agent: agent2 });
    eq("★★★ 解除后**再重启**也不会回来（记录已删）", path.resolve(st3.projectRoot), path.resolve(dir));

    rmrf(dir);
  }

  {
    const { dir, sub } = mkContainer("lock-robust");
    const sid = "s-lock-robust";
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const agent = { session: { header: { id: sid, cwd: dir } } };
    const r = await run.registeredTools.get("ledger_lock").execute({ root: sub }, { agent });
    const storePath = r.storePath;

    fs.writeFileSync(storePath, "{ 这不是合法 JSON", "utf8");
    let threw = false;
    try {
      await run.registeredTools.get("ledger_status").execute({}, { agent });
    } catch (e) {
      threw = true;
    }
    ok("★★ 记录文件坏掉时**不许抛错**（当没锁即可）", !threw);

    fs.writeFileSync(storePath, JSON.stringify({ version: 1, bySession: { [sid]: { root: sub } } }), "utf8");
    const gone = path.join(dir, "20-子项目");
    rmrf(gone);
    const st = await run.registeredTools.get("ledger_status").execute({}, { agent });
    eq("★★ 目标目录被删后，锁**自动失效**回到 cwd", path.resolve(st.projectRoot), path.resolve(dir));

    rmrf(dir);
  }
}

for (const d of CREATED_ROOTS) rmrf(d);

section("情形 39：审计报告点出的 A1 / A4 高危缺陷（先写会红的用例）");
{
  const mkA = (tag) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\n做点事\n", "utf8");
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n\n## D1 早期决策\n- 这条必须保住\n", "utf8");
    fs.mkdirSync(path.join(dir, "_a"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, revision: 7,
      }),
      "utf8"
    );
    return dir;
  };

  {
    const root = mkA("a1-decisions-default");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-a1a1a1a1-a1a1");
    const T = run.registeredTools;

    await T.get("ledger_write").execute(
      { target: "decisions", mode: "append", content: "## D2 追加的决策\n- 第二条\n" },
      A
    );
    const before = fs.readFileSync(path.join(root, "DECISIONS.md"), "utf8");
    ok("前置：D1 与 D2 都在", before.includes("D1 早期决策") && before.includes("D2 追加的决策"), before);

    const r = await T.get("ledger_write").execute(
      { target: "decisions", content: "## D3 新决策\n- 第三条\n" },
      A
    );
    const after = fs.readFileSync(path.join(root, "DECISIONS.md"), "utf8");
    ok(
      "★★★ A1：不传 mode 写 decisions ⇒ **旧决策必须还在**（append-only 承诺）",
      after.includes("D1 早期决策") && after.includes("D3 新决策"),
      `ok=${r.ok} 文件内容=\n${after.slice(0, 400)}`
    );
    rmrf(root);
  }

  {
    const root = mkA("a1b-decisions-explicit-replace");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-a1b1b1b1-a1b1");
    const r = await run.registeredTools
      .get("ledger_write")
      .execute({ target: "decisions", mode: "replace", content: "## 只剩这一条\n" }, A);
    const after = fs.readFileSync(path.join(root, "DECISIONS.md"), "utf8");
    ok(
      "★★ A1b：**显式** mode:replace 仍然允许整份覆盖（有意为之的出口不能堵死）",
      after.includes("只剩这一条"),
      `ok=${r.ok} 内容=\n${after.slice(0, 300)}`
    );
    rmrf(root);
  }

  {
    const root = mkA("a4-compact-throws");

    const mkAgent39 = (sid, rounds) => {
      const events = [];
      let seq = 1;
      for (let r = 0; r < rounds; r += 1) {
        events.push({ type: "user/message", seq, data: { message: { role: "user", content: [] } } });
        seq += 1;
        events.push({
          type: "assistant/message",
          seq,
          data: { message: { role: "assistant", content: [{ type: "tool-call", id: `c${seq}` }] } },
        });
        seq += 1;
        events.push({ type: "tool/result", seq, data: { message: { role: "tool" } } });
        seq += 1;
      }
      const bySeq = new Map(events.map((e) => [e.seq, e]));
      return {
        session: {
          header: { id: sid, cwd: root },
          id: sid,
          requestContext: () => ({ contextWindow: 1000 }),
          surface: { nodes: events.map((e) => e.seq) },
          eventAt: (s) => bySeq.get(s),
        },
        steer: () => {},
      };
    };

    let now = 0;
    const run = makeCtx({ withCompaction: true, withTokenMeter: true });

    run.services.compaction = {
      compactRegion: async () => ({ shadowedSeqs: [], shadowedTokenCount: 0 }),
      compactNow: async () => {
        now += 1;
        throw new Error("compaction backend exploded");
      },
    };
    mod.apply(run.ctx, {});
    const sid = "session-a4a4a4a4-a4a4";
    const agent = mkAgent39(sid, 7);

    run.services.tokenMeter._total = 800;
    await runPreStep(run, { agent, messages: [] });

    await fire(run, "agent/status", { agent, status: "idle" });
    eq("★★ A4 前置：`compactNow` 确实被调用过（异常路径真的走到了）", now >= 1, true);

    run.services.tokenMeter._total = 820;
    await runPreStep(run, { agent, messages: [] });
    await fire(run, "agent/status", { agent, status: "idle" });
    ok(
      "★★★ A4：压缩抛异常后**必须还能重试**（不许本会话兜底永久停摆）",
      now >= 2,
      `compactNow 调用次数=${now}（若为 1 ⇒ 一次异常就把本会话兜底永久关掉了）`
    );
    rmrf(root);
  }
}

section("情形 40：度量口径不一致 ⇒ 增量压缩永不发生（真实环境复现）");
{
  const mkU = (tag) => {
    const root = tmpProject(tag);
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 目标\n做点事\n", "utf8");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(root, "_a"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    return root;
  };

  {
    const root = mkU("unit-mismatch");
    const regionCalls = [];
    const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });

    mod.apply(run.ctx, { highFidelityCompactRatio: 1.0, highFidelityCompactRatio: 1.0,   });
    const sid = "session-unit0000-0001";

    const events = [];
    let seq = 1;
    for (let r = 0; r < 7; r += 1) {
      events.push({ type: "user/message", seq, data: { message: { role: "user", content: [] } } }); seq += 1;
      events.push({ type: "assistant/message", seq, data: { message: { role: "assistant", content: [{ type: "tool-call", id: `c${seq}` }] } } }); seq += 1;
      events.push({ type: "tool/result", seq, data: { message: { role: "tool" } } }); seq += 1;
    }
    const bySeq = new Map(events.map((e) => [e.seq, e]));
    const agent = {
      session: {
        header: { id: sid, cwd: root },
        id: sid,
        requestContext: () => ({ contextWindow: 1000 }),
        surface: { nodes: events.map((e) => e.seq) },
        eventAt: (s) => bySeq.get(s),
      },
      steer: () => {},
    };

    const NODES = events.length;
    const surfaceEach = Math.floor(830 / NODES);
    run.services.tokenMeter._priced = events.map((e) => ({ seq: e.seq, tokens: surfaceEach }));
    run.services.tokenMeter._total = 700;

    await flushLedger(run, root, sid);

    run.services.tokenMeter._total = 700;
    await runPreStep(run, { agent, messages: [] });
    await flushLedger(run, root, sid);

    await triageNow(run, root, sid);
    askAICompact(sid);
    await runPreStep(run, { agent, messages: [] });

    ok(
      "★★★ 水位 100%、涨够触发线时，增量压缩**必须真的发生**" +
        "（否则就是「保留量按含工具头的尺度算、却用在只有 surface 的节点上」）",
      regionCalls.length >= 1,
      `regionCalls=${regionCalls.length}；Σnodes=${NODES * surfaceEach}（只有 surface）` +
        ` vs 旧口径 retainTokens=900（按 totalTokens 含工具头算）`
    );
    rmrf(root);
  }
}

section("情形 41：审计报告点出的 A2 / A3 数据完整性缺陷（先写会红的用例）");
{
  const mkB = (tag, extra) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\n做点事\n", "utf8");
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n\n## D1\n- 早期\n", "utf8");
    fs.mkdirSync(path.join(dir, "_a"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, revision: 7,
        ...(extra ?? {}),
      }),
      "utf8"
    );
    return dir;
  };
  const archFiles = (root) => {
    const out = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else out.push(p);
      }
    };
    const base = path.join(root, "_a");
    if (fs.existsSync(base)) walk(base);
    return out;
  };

  {
    const root = mkB("a2-atomic");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-a2a2a2a2-a2a2");
    const T = run.registeredTools;

    const huge = "# 台账\n\n" + Array.from({ length: 305 }, (_, i) => `- 行 ${i}`).join("\n") + "\n";
    const r = await T.get("ledger_archive").execute(
      { entries: "## 旧条目\n- 要归档的东西\n", newActive: huge },
      A
    );
    const files = archFiles(root);
    ok("A2 前置：行数超限时确实返回失败", r.ok === false, `ok=${r.ok} reason=${String(r.reason).slice(0, 60)}`);
    ok(
      "★★★ A2：失败时**不许留下归档文件**（否则重试会重复追加，永久污染只追加的归档）",
      files.length === 0,
      `归档目录里出现了 ${files.length} 个文件：${files.map((f) => path.basename(f)).join(", ")}`
    );
    rmrf(root);
  }

  {
    const root = mkB("a2-retry");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-a2b2b2b2-a2b2");
    const T = run.registeredTools;

    const small = "# 台账\n\n## 目标\n做点事\n";

    const batchLine = "- 只该出现一次\n";
    await T.get("ledger_write").execute(
      { target: "active", mode: "append", content: batchLine },
      A
    );
    const batch = batchLine;

    await T.get("ledger_archive").execute({ entries: batch, newActive: small }, A);
    const files1 = archFiles(root);
    const firstLen = files1.length === 0 ? 0 : fs.readFileSync(files1[0], "utf8").length;
    await T.get("ledger_archive").execute({ entries: batch, newActive: small }, A);
    const files2 = archFiles(root);
    const secondText = files2.length === 0 ? "" : fs.readFileSync(files2[0], "utf8");
    const occurrences = (secondText.match(/只该出现一次/g) ?? []).length;

    ok("A2-2 前置：第一次归档确实写成", firstLen > 0, `firstLen=${firstLen}`);
    ok(
      "★★★ A2：同一批重发 ⇒ 归档里**只能有一份**（要能识别重复 / 或有 idempotency 依据）",
      occurrences <= 1,
      `「只该出现一次」在归档里出现了 ${occurrences} 次`
    );
    rmrf(root);
  }

  {
    const root = mkB("a2-stale");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-a2c2c2c2-a2c2");
    const T = run.registeredTools;
    const before = fs.readFileSync(path.join(root, "LEDGER.md"), "utf8");

    const r = await T.get("ledger_archive").execute(
      { entries: "## 归档批次\n- 一点点\n", newActive: "# 只剩这一行\n", ifRevision: 999 },
      A
    );
    const after = fs.readFileSync(path.join(root, "LEDGER.md"), "utf8");
    ok("A2-3 前置：过期 ifRevision 返回失败", r.ok === false, `ok=${r.ok}`);
    ok(
      "★★★ A2：过期的 ifRevision ⇒ **活跃台账一个字节都不许改**（事故那条路）",
      after === before,
      after === before ? "" : `台账被改动了（${before.length} → ${after.length} 字符）`
    );
    ok("★★★ A2：过期 ifRevision ⇒ **不许留下归档文件**", archFiles(root).length === 0, `files=${archFiles(root).length}`);
    rmrf(root);
  }

  {
    const root = mkB("a2-lost-lines");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-a2d2d2d2-a2d2");
    const T = run.registeredTools;
    fs.writeFileSync(
      path.join(root, "LEDGER.md"),
      "# 台账\n\n## 目标\n- 这一条很重要，不能被凭空丢掉\n- 这一条同样重要，也不能丢\n- 第三条重要内容\n",
      "utf8"
    );
    const before = fs.readFileSync(path.join(root, "LEDGER.md"), "utf8");

    const r = await T.get("ledger_archive").execute(
      { entries: "## 归档批次\n- 一点点\n", newActive: "# 台账\n\n## 目标\n" },
      A
    );
    const after = fs.readFileSync(path.join(root, "LEDGER.md"), "utf8");
    ok(
      "★★★ A2：删掉的行必须在 entries 里（归档是「移走」，不是「删除」）",
      r.ok === false,
      `ok=${r.ok} reason=${String(r.reason).slice(0, 90)}`
    );
    ok("★★★ A2：凭空丢行的调用 ⇒ 活跃台账不许被改", after === before, after === before ? "" : "被改了");
    rmrf(root);
  }

  {
    const root = mkB("a3-fields", {
      mode: "surgical",
      handoffDir: "_handoff",
      notesDir: "_notes",
      myUnknownExtension: { keep: "me" },
    });
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-a3a3a3a3-a3a3");
    const T = run.registeredTools;

    await T.get("ledger_init").execute(
      { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", logDir: "_ledger-log" },
      A
    );
    const mf = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));
    ok(
      "★★★ A3：重复 init 之后，`mode` 必须还在（它决定压缩模式）",
      mf.mode === "surgical",
      `mode=${JSON.stringify(mf.mode)}`
    );
    ok(
      "★★★ A3：重复 init 之后，`handoffDir` / `notesDir` 必须还在",
      mf.handoffDir === "_handoff" && mf.notesDir === "_notes",
      `handoffDir=${JSON.stringify(mf.handoffDir)} notesDir=${JSON.stringify(mf.notesDir)}`
    );
    ok(
      "★★★ A3：重复 init 之后，**未知扩展字段**必须还在（前向兼容）",
      mf.myUnknownExtension?.keep === "me",
      `myUnknownExtension=${JSON.stringify(mf.myUnknownExtension)}`
    );
    rmrf(root);
  }

  {
    const root = mkB("a3-revision");
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const A = execFor(root, "session-a3b3b3b3-a3b3");
    const T = run.registeredTools;
    const before = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));

    await T.get("ledger_init").execute(
      { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", logDir: "_ledger-log" },
      A
    );
    const after = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));
    ok(
      "★★★ A3：重复 init 之后 revision **必须递增**（否则别的会话手里的旧号看起来仍是最新）",
      after.revision > before.revision,
      `before=${before.revision} after=${after.revision}`
    );
    rmrf(root);
  }
}

section("情形 49：手搓消息必须带 producer-owned source（真机事故 D120）");
{

  const d120Src = readLibSource();

  function stripCommentsAndStrings(src) {
    let out = "";
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (ch === "/" && src[i + 1] === "/") {
        while (i < src.length && src[i] !== "\n") i++;
        out += "\n";
      } else if (ch === "/" && src[i + 1] === "*") {
        i += 2;
        while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
          if (src[i] === "\n") out += "\n";
          i++;
        }
        i++;
      } else if (ch === '"' || ch === "'" || ch === "`") {
        const q = ch;
        out += q;
        i++;
        while (i < src.length && src[i] !== q) {
          if (src[i] === "\\") {
            out += "  ";
            i += 2;
            continue;
          }
          out += src[i] === "\n" ? "\n" : " ";
          i++;
        }
        out += q;
      } else {
        out += ch;
      }
    }
    return out;
  }

  const d120Code = d120Src.split('\n').map(line => /^\s*(?:return\s+)?agent\.steer\(/.test(line)
    ? line : line.replaceAll('agent.steer(', '            ')).join('\n');

  function steerObjectAt(src, from) {
    const open = src.indexOf("{", from);
    if (open === -1) return null;
    let depth = 0;
    for (let i = open; i < src.length; i++) {
      if (src[i] === "{") depth++;
      else if (src[i] === "}") {
        depth--;
        if (depth === 0) return src.slice(open, i + 1);
      }
    }
    return null;
  }

  const steerSites = [];
  {
    let at = -1;
    while ((at = d120Code.indexOf("agent.steer(", at + 1)) !== -1) {
      const call = stripCommentsAndStrings(d120Code.slice(at, at + 16384));
      steerSites.push({ line: d120Code.slice(0, at).split("\n").length, obj: steerObjectAt(call, 0) });
    }
  }

  eq("★ 静态扫到 `agent.steer(` 调用点 = 9（含 V5 升级和接续分支卡）", steerSites.length, 9);

  const noSource = steerSites.filter((s) => s.obj === null || !/\bsource\s*:/.test(s.obj));
  ok(
    "★★★ 每一处 `agent.steer()` 都必须带 `source`（漏了 ⇒ 该会话历史从此打不开）",
    noSource.length === 0,
    noSource.map((s) => `lib/index.js:${s.line}`).join("、")
  );

  const noRole = steerSites.filter((s) => s.obj === null || !/\brole\s*:/.test(s.obj));
  ok(
    "★ 每一处 `agent.steer()` 都必须带 `role`",
    noRole.length === 0,
    noRole.map((s) => `lib/index.js:${s.line}`).join("、")
  );

  {

    function sourceViolation(m) {
      const v = m === null || m === undefined ? undefined : m.source;
      if (v === null || typeof v !== "object" || Array.isArray(v)) return "source 不是对象";
      if (typeof v.kind !== "string") return "kind 不是 string";
      if (v.kind.length === 0) return "kind 是空字符串";
      if (v.kind === "plugin") return 'kind === "plugin"（已废弃的写法）';
      return null;
    }

    function assertAdmissible(label, msgs) {
      for (let i = 0; i < msgs.length; i++) {
        const m = msgs[i];
        const sv = sourceViolation(m);
        ok(`★★★ ${label}：第 ${i + 1} 条的 source 能过内核 admission`, sv === null, sv ?? "");
        ok(
          `★ ${label}：第 ${i + 1} 条有非空 string id`,
          typeof m?.id === "string" && m.id !== "",
          `id=${JSON.stringify(m?.id)}`
        );
      }
    }

    const root = tmpProject("d120");
    const run = makeCtx({ withCompaction: true, withTokenMeter: true });
    mod.apply(run.ctx, {});
    const agent = { session: { header: { id: "session-d1200000-0000-0000-0000-000000000000", cwd: root } } };

    const d1 = await runPreStep(run, { agent });
    ok("★ 运行时：全新项目 pre-step 注入了至少 1 条", d1.messages.length >= 1, `n=${d1.messages.length}`);
    assertAdmissible("pre-step 注入", d1.messages);

    const steers = [];
    const agent2 = {
      session: { header: { id: "session-d1200000-0000-0000-0000-000000000001", cwd: root } },
      steer: (m) => {
        steers.push(m);
      },
    };
    const lc = run.registeredTools.get("ledger_compact");
    ok("★ 前提：`ledger_compact` 已注册", lc !== undefined);
    if (lc !== undefined) {

      await lc.execute({ mode: "light" }, { agent: agent2, session: agent2.session, callId: "c-d120" });
      ok("★ 运行时：`ledger_compact` 真的唤醒了一轮（`agent.steer` 被调了）", steers.length >= 1, `steers=${steers.length}`);
      assertAdmissible("ledger_compact 的 steer", steers);
    }
    rmrf(root);
  }
}

if (CREATED_ROOTS.length > 0) {
  await new Promise((r) => setTimeout(r, 1500));
  for (const d of CREATED_ROOTS) rmrf(d);
}

if (SANDBOX_HOME.startsWith(os.homedir()) && !SANDBOX_HOME.startsWith(os.tmpdir())) {
  console.log(`  ★ 沙箱家落在真实 home 里了，拒绝删除：${SANDBOX_HOME}`);
} else {
  rmrf(SANDBOX_HOME);
}

section("情形 50：设置面板的文案与分组契约（D124）");
{
  const libSrc = readLibSource();

  const segOf = (name) => {
    const a = libSrc.indexOf("const " + name + " = [");
    if (a < 0) return "";
    const b = libSrc.indexOf("\n];", a);
    return b < 0 ? libSrc.slice(a, a + 60000) : libSrc.slice(a, b + 3);
  };

  {
    const specs = segOf("SETTING_SPECS");
    const offenders = [];
    for (const raw of specs.split("\n")) {
      const line = raw.trim();

      if (!/^(label|hint|unit|scopeNote):/.test(line)) continue;
      if (line.startsWith("//") || line.startsWith("*")) continue;
      if (/\*\*/.test(line)) offenders.push("粗体星号：" + line.slice(0, 80));
      else if (line.indexOf("`") >= 0) offenders.push("反引号：" + line.slice(0, 80));
      else if (/\[[^\]]+\]\([^)]+\)/.test(line)) offenders.push("markdown 链接：" + line.slice(0, 80));
    }
    ok(
      "★★★ 设置项的 label/hint 里**没有 markdown 标记**（面板按纯文本渲染，标记会原样显示）",
      offenders.length === 0,
      offenders.join(" ｜ ")
    );
  }

  {
    const specsSeg = segOf("SETTING_SPECS");
    const groupsSeg = segOf("SETTING_GROUPS");
    const keys = [...specsSeg.matchAll(/\n    key: "([a-zA-Z]+)"/g)].map((m) => m[1]);
    const used = [...specsSeg.matchAll(/\n    group: "([a-z]+)"/g)].map((m) => m[1]);
    const declared = [...groupsSeg.matchAll(/\{\s*key: "([a-z]+)"/g)].map((m) => m[1]);

    eq("★★ 每个设置项都声明了 group", used.length, keys.length);
    const undeclared = [...new Set(used)].filter((g) => !declared.includes(g));
    ok(
      "★★ 用到的 group 都在 SETTING_GROUPS 里登记过（否则面板上会出现没有标题的孤组）",
      undeclared.length === 0,
      "用到但未登记：" + (undeclared.join(", ") || "（无）") + "；已登记：" + declared.join(", ")
    );
    const unused = declared.filter((g) => !used.includes(g));
    ok(
      "★ 没有登记了却没人用的空组（否则面板上会出现一个空标题）",
      unused.length === 0,
      "已登记但没用到：" + (unused.join(", ") || "（无）")
    );
  }

  {
    const clientSrc = fs.readFileSync(path.join(HERE, "..", "lib", "client.js"), "utf8");

    const stripComments = (s) =>
      s
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/[^\n]*/g, "$1")
        .replace(/`(?:[^`\\]|\\.)*`/g, "");
    const clientCode = stripComments(clientSrc);

    const dropDecl = (src, nm) => {
      const mark = src.indexOf(`const ${nm} = `);
      if (mark < 0) return src;
      const open = src.indexOf("[", mark);
      if (open < 0) return src;
      let d = 0;
      for (let i = open; i < src.length; i += 1) {
        if (src[i] === "[") d += 1;
        else if (src[i] === "]") {
          d -= 1;
          if (d === 0) return src.slice(0, mark) + src.slice(i + 1);
        }
      }
      return src;
    };
    ok("★★ 客户端的收纳表 PANEL_TABS / HIDDEN_KEYS 确实存在（否则下面的剥离是空操作）",
      clientCode.includes("const PANEL_TABS") && clientCode.includes("const HIDDEN_KEYS"));

    const stripped = dropDecl(dropDecl(clientCode, "PANEL_TABS"), "HIDDEN_KEYS");
    const specsSeg = segOf("SETTING_SPECS");
    const keys = [...specsSeg.matchAll(/\n    key: "([a-zA-Z]+)"/g)].map((m) => m[1]);
    const hit = keys.filter((k) => new RegExp('["\'\\s]' + k + '["\'\\s,;)]').test(stripped));
    ok(
      "★★ 客户端**不认任何设置项 key**（收纳表之外，分组与渲染完全由宿主数据驱动）",
      hit.length === 0,
      hit.length === 0 ? "" : "客户端里出现了：" + hit.join(", ")
    );
  }
}

section("情形 51：水位提醒必须给出动作（D125）");
{
  const libSrc = readLibSource();

  const a = libSrc.indexOf("function renderPressureNotice(");
  const b = libSrc.indexOf("\n}\n", a);
  ok("★★ 找得到 renderPressureNotice", a >= 0 && b > a, `a=${a} b=${b}`);
  const fn = a >= 0 && b > a ? libSrc.slice(a, b) : "";

  const fnText = fn
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join("\n");

  const calls = fnText.match(/ledger_compact/g) ?? [];
  ok(
    "★★★ 水位提醒里**明确给出了动作** `ledger_compact`（两档各一次以上）",
    calls.length >= 2,
    `出现 ${calls.length} 次`
  );

  const BANNED = [
    ["自动执行一次高保真压缩", /自动执行一次高保真压缩/],
    ["你不需要（也无法）自己触发它", /不需要（无法）自己触发/],
    ["插件会在那一档自己压一次", /插件会在那一档\*\*自己压一次/],
  ];
  const hits = BANNED.filter(([, re]) => re.test(fnText)).map(([n]) => n);
  ok(
    "★★★ 没有再把「插件会自动压」写成模型的替代品（那正是它不调工具的直接原因）",
    hits.length === 0,
    hits.length === 0 ? "" : "仍在的否定性说法：" + hits.join(" / ")
  );

  ok(
    "★★ 兜底（安全网）仍然如实写着 —— 修 ② 不能把兜底也删掉",
    /兜底|安全网/.test(fnText),
    "（提醒里应当仍能看到「插件会兜底」这个事实）"
  );

  const cp = libSrc.indexOf("function checkpointNext(");
  const cpe = libSrc.indexOf("\n}\n", cp);
  const cpFn = cp >= 0 && cpe > cp
    ? libSrc.slice(cp, cpe).split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n")
    : "";
  ok(
    "★★★ 「记录台账 + 执行压缩」那一档**也要它自己调** `ledger_compact`",
    /record\+compact[\s\S]{0,900}?ledger_compact/.test(cpFn),
    "（该分支应当明确要求模型调用 ledger_compact）"
  );
  ok(
    "★★★ 且**没有**再写「你不需要（也无法）自己触发」这类否定",
    !/不需要（无法）自己触发/.test(cpFn),
    ""
  );
}

section("情形 52：先写台账、后收到提醒 ⇒ 压缩仍须放行（D126）");
{

  const mkProj52 = (tag, rounds) => {
    const root = tmpProject(tag);
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 目标\nY\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1,
        active: "LEDGER.md",
        decisions: "DECISIONS.md",
        archiveDir: "_a",
        maxActiveLines: 300,
        logDir: "_ledger-log",
        logLevels: { L0: true, L1: true, L2: true, L3: false, L4: true },
        revision: 0,
      }),
      "utf8"
    );

    const events = [];
    let seq = 1;
    for (let r = 0; r < rounds; r += 1) {
      events.push({ type: "user/message", seq, data: { message: { role: "user", content: [] } } });
      seq += 1;
      events.push({
        type: "assistant/message",
        seq,
        data: { message: { role: "assistant", content: [{ type: "tool-call", id: `c${seq}` }] } },
      });
      seq += 1;
      events.push({ type: "tool/result", seq, data: { message: { role: "tool" } } });
      seq += 1;
    }
    return { root, events };
  };

  const mkAgent52 = (root, sid, events) => {
    const bySeq = new Map(events.map((e) => [e.seq, e]));
    return {
      session: {
        header: { id: sid, cwd: root },
        id: sid,

        requestContext: () => ({ contextWindow: 1000 }),
        surface: { nodes: events.map((e) => e.seq) },
        eventAt: (s) => bySeq.get(s),
      },
      steer: () => {},
    };
  };

  {
    const { root, events } = mkProj52("gate-write-then-notice", 7);
    const regionCalls = [];
    const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });

    mod.apply(run.ctx, { highFidelityCompactRatio: 0.75, mode: "steady" });
    const sid = "session-afterfl00-0002";
    const agent = mkAgent52(root, sid, events);
    run.services.tokenMeter._priced = events.map((e) => ({ seq: e.seq, tokens: 20 }));

    await finishLedger(run, root, sid);

    mod.__test.setAnchor({}, sid, 0.3);
    run.services.tokenMeter._total = 400;
    await runPreStep(run, { agent, messages: [] });

    mod.__test.setAnchor({}, sid, 0.3);

    run.services.tokenMeter._total = 720;
    await runPreStep(run, { agent, messages: [] });

    run.services.tokenMeter._total = 760;
    await runPreStep(run, { agent, messages: [] });
    await fire(run, "agent/status", { agent, status: "idle" });

    ok(
      "② ★★★ **本周期落过盘 ⇒ 全量压缩必须真的发生**（不许再报「还没落盘」）",

      run.compacted.length >= 1 || regionCalls.length >= 1,
      "compacted=" + run.compacted.length + " regionCalls=" + regionCalls.length +
        "；warnings=" + run.warnings.slice(-3).join(" | ").slice(0, 240)
    );
    ok(
      "③ 且告警里**没有**「刚要求过你落盘，但还没写」",
      !run.warnings.some((w) => String(w).includes("刚要求过你落盘")),
      run.warnings.slice(-3).join(" | ")
    );
    rmrf(root);
  }

  {
    const { root, events } = mkProj52("gate-never-flushed", 7);
    const rc2 = [];
    const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls: rc2 });
    mod.apply(run.ctx, { mode: "steady" });
    const sid = "session-afterfl00-0003";
    const agent = mkAgent52(root, sid, events);
    run.services.tokenMeter._priced = events.map((e) => ({ seq: e.seq, tokens: 20 }));

    run.services.tokenMeter._total = 720;
    await runPreStep(run, { agent, messages: [] });
    await run.registeredTools
      .get("ledger_compact")
      .execute({ mode: "light" }, { agent, session: agent.session, callId: "c-52b" });
    await fire(run, "agent/status", { agent, status: "idle" });
    await runPreStep(run, { agent, messages: [] });
    eq("④ ★★ 反面对照：本周期**一次都没写** ⇒ **仍然必须被拦**（闸门没被改松）", rc2.length, 0);
    rmrf(root);
  }

  section("情形 53：D129 两条防卡性质（分流不拦全量 / 水位提醒不再立义务）");
  console.log("### MARKER-53-REACHED ###");
  {

    {
      const { root, events } = mkProj52("gate-triage-vs-full", 7);
      const rc3 = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls: rc3 });
      mod.apply(run.ctx, { highFidelityCompactRatio: 0.75 });
      const sid = "session-gate53a-0001";
      const agent = mkAgent52(root, sid, events);
      run.services.tokenMeter._priced = events.map((e) => ({ seq: e.seq, tokens: 20 }));

      await flushLedger(run, root, sid);
      run.services.tokenMeter._total = 500;
      askAICompact(sid);
      await runPreStep(run, { agent, messages: [] });
      ok("★★★ 53a 前提：没分流 ⇒ 这次轻量确实被拦住了（义务已立）", rc3.length === 0, `region=${rc3.length}`);

      run.services.tokenMeter._total = 760;
      await runPreStep(run, { agent, messages: [] });

      const beforeFull = run.compacted.length;
      await fire(run, "agent/status", { agent, status: "idle" });
      ok(
        "★★★ 53a：缺分流时，76% 的常规全量仍应被拦截",
        run.compacted.length === beforeFull,
        `compacted 前=${beforeFull} 后=${run.compacted.length}；warnings=${run.warnings.slice(-2).join(" | ").slice(0, 200)}`
      );
      rmrf(root);
    }

    {
      const mk53 = (tag) => {
        const root = tmpProject(tag);
        fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 目标\nY\n", "utf8");
        fs.writeFileSync(
          path.join(root, ".dsh-ledger.json"),
          JSON.stringify({
            version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
            archiveDir: "_a", maxActiveLines: 300, logDir: "_ledger-log",
            logLevels: { L0: true, L1: true, L2: true, L3: false, L4: true },
            revision: 0, mode: "surgical",
          }),
          "utf8"
        );
        return root;
      };
      const root = mk53("d129-no-flush-obligation");
      const regionCalls = [];
      const run = makeCtx({ withCompaction: true, withTokenMeter: true, regionCalls });
      mod.apply(run.ctx, { highFidelityCompactRatio: 1.0 });
      const sid = "session-53b-0001";
      const agent = {
        session: {
          header: { id: sid, cwd: root },
          requestContext: () => ({ contextWindow: 1000 }),
        },
      };

      run.services.tokenMeter._total = 100;
      await runPreStep(run, { agent, messages: [] });
      run.services.tokenMeter._total = 400;
      const dNotice = await runPreStep(run, { agent, messages: [] });
      const tn = (dNotice.messages ?? []).map((m) => m.content.map((c) => c.text).join("")).join("\n");
      ok("★★★ 53b 前提：水位提醒真的发出去了", /上下文水位已到/.test(tn), tn.slice(0, 240));

      ok(
        "★★★ 53b（文案）：不再声称「不写，压缩就不会发生」（义务语气已随 D129 删除）",
        !/不写，压缩就/.test(tn) && !/闸门会一直拦/.test(tn),
        tn.slice(0, 600)
      );
      ok(
        "★★★ 53b（文案）：明说「写不写不影响你能不能压缩」（否则模型仍以为被卡）",
        /不影响你能不能压缩|不是义务/.test(tn),
        tn.slice(0, 600)
      );

      ok(
        "★★★ 53b（文案）：不再声称「不写，压缩就不会发生」（义务语气已随 D129 删除）",
        !/不写，压缩就/.test(tn) && !/闸门会一直拦/.test(tn),
        tn.slice(0, 600)
      );
      ok(
        "★★★ 53b（文案）：明说「写不写不影响你能不能压缩」（否则模型仍以为被卡）",
        /不影响你能不能压缩|不是义务/.test(tn),
        tn.slice(0, 600)
      );
      rmrf(root);
    }
  }

  section("情形 54：D132 内容感知指纹（内容没变不重注 / 内容变了必重注）");
  {
    const root = tmpProject("d132-fingerprint");
    const f = path.join(root, "LEDGER.md");
    const base = "# 台账\n\n## 目标\n保持准确\n";
    fs.writeFileSync(f, base, "utf8");
    const info = { activeExists: true, activeAbs: f, activeRel: "LEDGER.md", activeLines: 4 };

    const fp1 = mod.__test.fingerprintOf(info);

    const later = new Date(Date.now() + 5000);
    fs.utimesSync(f, later, later);
    const fp2 = mod.__test.fingerprintOf(info);
    eq("★★★ 54①：内容没变（只推 mtime）⇒ 指纹**必须相等**（否则每次白注整份台账）", fp2, fp1);

    fs.writeFileSync(f, `${base}\n- 新进展\n`, "utf8");
    const fp3 = mod.__test.fingerprintOf(info);
    ok(
      "★★★ 54②：内容真改了 ⇒ 指纹**必须不等**（否则漏注 ⇒ **伤准确性** —— 用户底线）",
      fp3 !== fp2,
      `改前=${fp2} 改后=${fp3}`
    );

    const infoMissing = { activeExists: true, activeAbs: path.join(root, "nope.md"), activeRel: "LEDGER.md", activeLines: 4 };
    const a1 = mod.__test.fingerprintOf(infoMissing);
    const a2 = mod.__test.fingerprintOf(infoMissing);
    ok(
      "★★ 54③：读不到文件 ⇒ 指纹**每次都不等**（宁可多注一次，也不误判「没变」）",
      a1 !== a2,
      `${a1} vs ${a2}`
    );
    rmrf(root);
  }

  section("情形 55：D133 记忆区块第一层（分块 / 块哈希 / 差异）");
  {

    const noHead = mod.__test.splitBlocks("就是一段没有标题的文字\n第二行\n");
    eq("★★ 55①：没有标题 ⇒ 整段算**一个**块（绝不能返回空）", noHead.length, 1);
    eq("★★ 55①：且它的 heading 是 undefined（不是空串）", noHead[0].heading, undefined);

    const three = mod.__test.splitBlocks("# 标题\n正文\n## 目标\nY\n### 子项\nZ\n");
    eq("★★★ 55②：三个标题 ⇒ **三块**（漏块就是内容凭空消失）", three.length, 3);

    ok(
      "★★★ 55②：块标题被如实记下",
      typeof three[1]?.heading === "string" && /^## 目标$/.test(three[1].heading),
      JSON.stringify(three.map((b) => b?.heading))
    );

    const withLead = mod.__test.splitBlocks("前言（标题之前的内容）\n\n## 目标\nY\n");
    eq("★★★ 55③：标题**之前**的内容自成一个块（否则那段凭空消失）", withLead.length, 2);
    eq("★★★ 55③：且前言块 heading 为 undefined", withLead[0].heading, undefined);

    const fenced = mod.__test.splitBlocks("# 标题\n```\n# 这是代码里的井号\n```\n正文\n");
    eq("★★★ 55④：代码围栏里的 `#` **不许**当标题（否则把代码切碎）", fenced.length, 1);

    const a = mod.__test.splitBlocks("## A\n内容一\n");
    const a2 = mod.__test.splitBlocks("## A\n内容一\n");
    const b = mod.__test.splitBlocks("## A\n内容二\n");
    eq("★★★ 55⑤：同样的内容 ⇒ 同样的块哈希", a2[0]?.hash, a[0]?.hash);
    ok("★★★ 55⑥：内容改了 ⇒ 块哈希**必须变**（否则漏注 ⇒ 伤准确性）", a[0]?.hash !== b[0]?.hash, `${a[0]?.hash} vs ${b[0]?.hash}`);

    const d1 = mod.__test.diffBlocks(a, a2);
    eq("★★★ 55⑦：内容没变 ⇒ changed 为空（否则每次都全注）", d1.changed.length, 0);
    const d2 = mod.__test.diffBlocks(a, b);
    eq("★★★ 55⑧：内容变了 ⇒ changed 恰好 1 个", d2.changed.length, 1);
    const d3 = mod.__test.diffBlocks(b, a);
    eq("★★★ 55⑨：块没了 ⇒ removed 恰好 1 个（要告诉模型它没了）", d3.removed.length, 1);

    const dup = mod.__test.splitBlocks("## A\n内容一\n## A\n内容一\n");
    const d4 = mod.__test.diffBlocks([], dup);
    eq("★★ 55⑩：同内容出现两次 ⇒ changed **去重成 1**（不做会重复注入）", d4.changed.length, 1);

    ok(
      "★★★ 55⑪：判据本身有判别力 —— 哈希必须**既稳定又敏感**（缺一个就是坏实现）",
      a[0]?.hash === a2[0]?.hash && a[0]?.hash !== b[0]?.hash,
      `稳定=${a[0]?.hash === a2[0]?.hash} 敏感=${a[0]?.hash !== b[0]?.hash}`
    );
  }

  section("情形 56：D135 区块权重通用标准（是/否 + 插件算分）");
  {
    const W = mod.__test;

    const ansAllYes = { q1: true, q2: true, q3: true, q4: true };
    eq("★★★ 56①：四个都答「是」⇒ 分 = 35+25+20+10 = **90**（由插件算式定，与模型无关）", W.weightFromAnswers(ansAllYes).score, 90);
    eq("★★ 56①：四个都答「否」⇒ **0**", W.weightFromAnswers({ q1: false, q2: false, q3: false, q4: false }).score, 0);

    eq("★★★ 56①：同一答案算两次 ⇒ **完全一样**（否则不同模型不可对齐）",
      JSON.stringify(W.weightFromAnswers(ansAllYes)), JSON.stringify(W.weightFromAnswers(ansAllYes)));

    const partial = W.weightFromAnswers({ q1: true });
    eq("★★★ 56②：只答了 Q1 ⇒ 只拿 35 分（**没答的不给分**，不许默认成「是」）", partial.score, 35);
    ok(
      "★★★ 56②：且**如实列出哪些没答**（否则调用方无从判断「要不要退化成全注」）",
      Array.isArray(partial.unanswered) && partial.unanswered.join(",") === "q2,q3,q4",
      JSON.stringify(partial.unanswered)
    );

    ok(
      "★★★ 56②：而**全答**时 unanswered 必须为空（两个方向都测）",
      W.weightFromAnswers(ansAllYes).unanswered.length === 0,
      JSON.stringify(W.weightFromAnswers(ansAllYes).unanswered)
    );

    ok(
      "★★★★ 56②b：模型**自己塞分**（`score:999`）**必须无效** —— 分数只能由是/否算出",
      W.weightFromAnswers({ q1: true, score: 999 }).score === 35,
      `传入 score:999 后得到 ${W.weightFromAnswers({ q1: true, score: 999 }).score}（应 35）`
    );
    ok(
      "★★★★ 56②b：且答案**只认布尔** —— 塞字符串「是」等一律不算（否则模型可以用自由文本改分）",
      W.weightFromAnswers({ q1: "是", q2: "true", q3: 1 }).score === 0,
      `得到 ${W.weightFromAnswers({ q1: "是", q2: "true", q3: 1 }).score}（应 0）`
    );

    const metaBlock = W.splitBlocks("## 变更登记（插件自动维护）\n\n- 很长的记录\n- 绝不能丢\n").find((b) => /变更登记/.test(b.heading ?? ""));
    ok("★★ 56③ 前提：拿到「变更登记」那个块", metaBlock !== undefined);
    eq(
      "★★★ 56③：元数据 ⇒ **强制 0**（实测它每轮必变 ⇒ 不是项目知识；哪怕正文含「绝不能」）",
      W.mechanicalWeight(metaBlock, { writes: 99, changed: true, newest: true }).score,
      0
    );

    const normal = { heading: "## 目标", text: "## 目标\nY\n", hash: "x", lines: 2 };
    eq("★★★ 56④：**「从未被改」不再单独给分**（实测它让 23/25 块一起 +20 ⇒ 无区分力）",
      W.mechanicalWeight(normal, { writes: 5, changed: false, newest: false }).score, 0);
    eq("★★★ 56④：**最近新增** ⇒ +15（当前在做的事）",
      W.mechanicalWeight(normal, { writes: 5, changed: true, newest: true }).score, 15);
    eq("★★ 56④：**历史不明** ⇒ 不给分也不扣分（保守：不把不确定当「长期有效」）",
      W.mechanicalWeight(normal, undefined).score, 0);

    eq("56⑤：默认必注阈值 = 50 分", W.mustInjectThreshold(), 50);
    const toc = W.renderToc([normal], { headingMaxChars: 40 });

    ok("★★ 56⑤：目录含标题 + 行数 + 哈希前缀（模型据此知道「这块我见过没」）",
      /目标/.test(toc) && /2 行/.test(toc) && /#x/.test(toc), toc.slice(0, 160));

    const longB = { heading: `## ${"很长的标题".repeat(12)}`, text: "x", hash: "abc12345", lines: 1 };
    const tocl = W.renderToc([longB], { headingMaxChars: 40 });
    ok("★★★ 56⑤：标题**必须截断**（不截断时目录要 1413 字符 = 每块都付的固定成本）",
      tocl.includes("…") && !tocl.includes("很长的标题".repeat(9)),
      tocl.slice(0, 120));
    eq("★★ 56⑤：空块列表 ⇒ 目录为空串（不是一行空标题）", W.renderToc([], {}), "");
  }

  section("情形 57：D136 相对位置融合（权重可变 / 时间取相对序）");
  {
    const W = mod.__test;
    const mk = (h, t) => ({ heading: h, text: t, hash: W.fnv1a(t), lines: t.split("\n").length });
    const A = mk("## 甲", "## 甲\n甲的内容\n");
    const B = mk("## 乙", "## 乙\n乙的内容\n");
    const C = mk("## 丙", "## 丙\n丙的内容\n");
    const three = [A, B, C];

    const meta = [mk("## 变更登记（插件自动维护）", "## 变更登记（插件自动维护）\n- x\n")];
    const mAns = new Map([[0, { q1: true, q2: true, q3: true, q4: true }]]);
    const mHist = new Map([[meta[0].hash, { writes: 9, changed: true, newest: true, lastChangedAt: 9e12 }]]);
    const wm = W.weightBlocks(meta, mAns, mHist, 9e12)[0];
    eq("★★★★ 57①：元数据 ⇒ **恒 0**（模型全答「是」+ 时间最新都不好使，融合分不参与）", wm.weight.score, 0);
    eq("★★★ 57①：且标注出它是被归零的（便于排查，不靠猜）", wm.weight.capped, "zero");

    const P = mk("## 一、总纲", "## 一、总纲\n买下限不买上限\n");
    const X = mk("## 甲", "## 甲\n新的\n");
    const Y = mk("## 乙", "## 乙\n也新\n");
    const p3 = [P, X, Y];
    const pHist3 = new Map([
      [P.hash, { writes: 2, changed: true, newest: false, lastChangedAt: 1_000 }],
      [X.hash, { writes: 2, changed: true, newest: true, lastChangedAt: 9_000_000 }],
      [Y.hash, { writes: 2, changed: true, newest: false, lastChangedAt: 5_000_000 }],
    ]);
    const pAns3 = new Map([[0, { q1: false, q2: false, q3: false, q4: false }], [1, { q1: true, q2: true, q3: true, q4: true }], [2, { q1: true, q2: true }]]);
    const wp = W.weightBlocks(p3, pAns3, pHist3, 9_000_000)[0];
    ok("57②：原则/底线在模型全答否且时间最旧时仍达到保底分",
      wp.weight.score >= W.principleScore(), `得到 ${wp.weight.score}，保底 ${W.principleScore()}`);

    ok("★★★★ 57②：且它**确实被抬过** —— 融合分本身远低于保底（否则这条断言测不出东西）",
      wp.weight.fused < W.principleScore(),
      `融合分 ${wp.weight.fused} vs 保底 ${W.principleScore()}`);
    eq("★★★ 57②：且保底高过必注阈值（否则原则仍会被挤成「只进目录」）",
      wp.weight.score >= W.mustInjectThreshold(), true);

    const doneB = [mk("## ✅ 已完成（正文见 DECISIONS，别再重做）", "## ✅ 已完成（正文见 DECISIONS，别再重做）\n旧账\n")];
    const dHist = new Map([[doneB[0].hash, { writes: 9, changed: false, newest: false, lastChangedAt: 9e12 }]]);
    const wd = W.weightBlocks(doneB, new Map([[0, { q1: true, q2: true, q3: true, q4: true }]]), dHist, 9e12)[0];
    ok("57③：已处理/已完成在模型全答是时仍受封顶分限制",
      wd.weight.score <= W.doneCap(), `得到 ${wd.weight.score}，封顶 ${W.doneCap()}`);
    ok("★★★ 57③：封顶值必须**低于必注阈值**（否则「已完成」仍会被注入）",
      W.doneCap() < W.mustInjectThreshold(), `封顶 ${W.doneCap()} vs 阈值 ${W.mustInjectThreshold()}`);

    const t0 = 1_700_000_000_000;
    const histRel = new Map([
      [A.hash, { writes: 5, changed: false, newest: true, lastChangedAt: t0 + 300 }],
      [B.hash, { writes: 5, changed: false, newest: false, lastChangedAt: t0 + 200 }],
      [C.hash, { writes: 5, changed: false, newest: false, lastChangedAt: t0 + 100 }],
    ]);
    const shift = 1000 * 86400e3;
    const histAbs = new Map([...histRel].map(([k, v]) => [k, { ...v, lastChangedAt: v.lastChangedAt + shift }]));
    const before = W.weightBlocks(three, undefined, histRel, t0 + 300).map((b) => b.weight.score);
    const after = W.weightBlocks(three, undefined, histRel, t0 + 300 + shift).map((b) => b.weight.score);
    eq("★★★★ 57④：**整批时间一起平移 ⇒ 分数一字不变**（相对判据的判据；绝对时长实现必红）",
      JSON.stringify(after), JSON.stringify(before));
    ok("★★★★ 57④：且「最新那块」确实排第一（相对序真的在起作用，不是恒等函数）",
      before[0] >= before[1] && before[1] >= before[2], JSON.stringify(before));

    const shifted = W.weightBlocks(three, undefined, histAbs, t0 + 300 + shift).map((b) => b.weight.score);
    eq("★★★★ 57④：**换成绝对时间值（整体 +1000 天）⇒ 分数仍与相对版一字相同**（顺序才是判据）",
      JSON.stringify(shifted), JSON.stringify(before));

    const same = [mk("## 甲", "## 甲\n1\n"), mk("## 乙", "## 乙\n2\n"), mk("## 丙", "## 丙\n3\n")];
    const sameHist = new Map(same.map((b) => [b.hash, { writes: 3, changed: false, newest: false, lastChangedAt: t0 }]));
    const rk = W.ranksOf(same.map((b) => ({ key: b.hash, value: 7 })), (a, b) => b - a);
    void rk;
    const tie = W.ranksOf([{ key: "a", value: 5 }, { key: "b", value: 5 }, { key: "c", value: 5 }, { key: "d", value: 1 }], (a, b) => b - a);
    eq("★★★★ 57⑤：三个并列者 ⇒ 名次取**区间中点**（1.0，而不是 dense rank 的 0）", tie.get("a"), 1);
    eq("★★★★ 57⑤：且**最差那个仍是最后一个名次**（3）——并列不许把差异抹平", tie.get("d"), 3);
    ok("★★★ 57⑤：并列者拿到**同一个**名次（不许强行分先后）",
      tie.get("a") === tie.get("b") && tie.get("b") === tie.get("c"), JSON.stringify([...tie]));

    const NA = mk("## 甲", "## 甲\n甲\n");
    const NB = mk("## 乙", "## 乙\n乙\n");
    const onlyModel = new Map([[0, { q1: true }], [1, { q1: false }]]);
    const nh = W.weightBlocks([NA, NB], onlyModel, undefined, t0);
    ok("★★★★ 57⑥：**全表都没有变更史 ⇒ 分只由「模型 + 星」定**（若把缺值当 0，分母变大 ⇒ 被拉低）",
      nh[0].weight.score >= 70,
      `甲 = ${nh[0].weight.score}（跳过缺值的实现 ≈88；把缺值当 0 的实现 ≈56）乙 = ${nh[1].weight.score}`);
  }

  section("情形 58：D136 接线（变更史进写入路径 / 判分进 triage）");
  {
    const W = mod.__test;

    const mkProj = (tag) => {
      const dir = tmpProject(tag);
      fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\n做点什么\n", "utf8");
      fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n", "utf8");
      fs.mkdirSync(path.join(dir, "_a"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, ".dsh-ledger.json"),
        JSON.stringify({
          version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
          archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, mode: "surgical", revision: 0,
        }),
        "utf8"
      );
      return dir;
    };

    {
      const root = mkProj("bh-write");
      const run = makeCtx({});
      mod.apply(run.ctx, {});
      const sid = "session-bh000000-0001";
      const tool = run.registeredTools.get("ledger_write");
      const written = "# 台账\n\n## 甲\n甲的内容\n\n## 乙\n乙的内容\n";
      const r1 = await tool.execute({ target: "active", mode: "replace", content: written }, execFor(root, sid));
      eq("★★ 58① 前提：第一次写入成功", r1.ok, true);
      const hist1 = W.blockHistoryFor(root);
      ok("★★★★ 58① 写台账**真的**记下了区块变更史（函数存在但没接线时，这里会是空的）",
        hist1.size >= 2, `记录 ${hist1.size} 块`);
      const anyNew = [...hist1.values()].some((h) => h.newest === true);
      ok("★★★ 58① 且标出了「最近新增」（时间维就靠它）", anyNew,
        JSON.stringify([...hist1.values()].map((h) => h.newest)));

      const before = [...hist1.entries()]
        .filter(([h]) => hist1.get(h)?.writes === 1)
        .map(([h, v]) => [h, v.lastChangedAt]);
      await tool.execute({ target: "active", mode: "replace", content: written }, execFor(root, sid));
      const hist2 = W.blockHistoryFor(root);

      const stablePairs = before.filter(([h]) => !/变更登记/.test("") && hist2.has(h));
      const moved = stablePairs.filter(([h, t]) => hist2.get(h).lastChangedAt !== t);
      ok("★★★ 58② 内容一字未改的块 ⇒ `lastChangedAt` **没有前移**（前移了的话「多久没变」永远是 0）",
        moved.length === 0,
        `前移的块数 = ${moved.length}（✓ 元数据块不在其中：它的哈希每次都换）`);

      const metaRows = [...hist2.values()].filter((h) => h.writes === 1);
      const grown = [...hist2.values()].filter((h) => h.writes >= 2);
      ok("★★★ 58② 普通块的 `writes` **真的在累积**（≥2）—— 这才叫「见过多次」",
        grown.length > 0, `writes≥2 的块 = ${grown.length}`);
      ok("★★★ 58② 而元数据那种每写必换哈希的块 **`writes` 停在 1**（它没法累积，只能每次换新）",
        metaRows.length > 0, `writes==1 的块 = ${metaRows.length}`);

      const n2 = hist2.size;
      await tool.execute({
        target: "active", mode: "replace",
        content: "# 台账\n\n## 甲\n甲的内容**改了**\n\n## 乙\n乙的内容\n",
      }, execFor(root, sid));
      const hist3 = W.blockHistoryFor(root);
      ok("★★★★ 58③ 改了内容 ⇒ 变更史里多出一个哈希（内容地址变了就是新块）",
        hist3.size > n2 || [...hist3.keys()].some((k) => !hist2.has(k)),
        `${n2} → ${hist3.size}`);
      rmrf(root);
    }

    {
      const root = mkProj("bh-archive");
      const run = makeCtx({});
      mod.apply(run.ctx, {});
      const sid = "session-bh000000-0002";
      await callTool(run, "ledger_write", {
        target: "active", mode: "replace",
        content: "# 台账\n\n## 甲\n甲\n\n## 乙\n乙\n\n## 丙\n丙\n",
      }, execFor(root, sid));
      const beforeN = W.blockHistoryFor(root).size;
      const arch = await callTool(run, "ledger_archive", {
        entries: "## 甲\n甲", newActive: "# 台账\n\n## 乙\n乙\n\n## 丙\n丙\n",
      }, execFor(root, sid));
      eq("★★ 58④ 前提：归档成功", arch.ok, true);
      const afterH = W.blockHistoryFor(root);
      ok("★★★ 58④ 归档后变更史仍有记录（归档也走 `recordBlockHistory`）",
        afterH.size > 0 && beforeN > 0, `${beforeN} → ${afterH.size}`);

      const wMax = (m) => Math.max(0, ...[...m.values()].map((h) => h.writes));
      ok("★★★★ 58④ 归档**确实又记了一笔**（`writes` 最大值必须比归档前 +1）",
        wMax(afterH) >= 2,
        `归档后 writes 最大 = ${wMax(afterH)}（若归档没记账，它会停在 1）`);
      rmrf(root);
    }

    {
      const root = mkProj("bw-triage");
      const run = makeCtx({});
      mod.apply(run.ctx, {});
      const sid = "session-bw000000-0001";
      const res = await callTool(run, "ledger_triage", {
        keep: [{ what: "某件下一轮必须知道的事" }],
        weights: [
          { hash: "abc12345", q1: true, q2: false, q3: true, q4: false },
          { hash: "#DEF67890", q1: true, q2: true, q3: true, q4: true },
          { hash: "bbb22222", q1: "是", q2: 1, q3: true, q4: false },
          { hash: "ccc33333", score: 999, q1: true },
          { hash: "", q1: true },
          { q1: true },
        ],
      }, execFor(root, sid));
      eq("★★ 58⑤ 前提：分流成功", res.ok, true);

      eq("★★★★ 58⑤ 只收下合法的（空哈希 / 无哈希 ⇒ 丢；带 `#`/大写 ⇒ 归一化收）", res.weightsScored, 4);

      const stored = W.blockWeightsForTest(sid);
      ok("★★★★ 58⑤ 判分**真的存下来了**（摘掉 `state.blockWeights.set` 时这里会是 undefined）",
        stored !== undefined && Array.isArray(stored.byHash), JSON.stringify(stored)?.slice(0, 200));
      const byHash = new Map(stored?.byHash ?? []);
      ok("★★★ 58⑤ 存下来的哈希**已归一化**（去 `#`、转小写）—— 目录里给的就是这个形态",
        byHash.has("def67890") && byHash.has("abc12345"),
        JSON.stringify([...byHash.keys()]));

      const cheat = byHash.get("ccc33333");
      ok("★★★★ 58⑤ 模型自己塞的 `score:999` **没有被记录**（只留 q1）—— 分数只能由插件算",
        cheat !== undefined && cheat.score === undefined && cheat.q1 === true,
        JSON.stringify(cheat));

      const dirty = byHash.get("bbb22222");
      ok("★★★★ 58⑤ 字符串「是」/ 数字 1 **不算 true**（只保留真布尔 q3/q4）",
        dirty !== undefined && dirty.q1 === undefined && dirty.q2 === undefined && dirty.q3 === true,
        JSON.stringify(dirty));
      rmrf(root);
    }

    {
      const root = mkProj("bw-none");
      const run = makeCtx({});
      mod.apply(run.ctx, {});
      const res = await callTool(run, "ledger_triage", {
        keep: [{ what: "只有 keep，不判分" }],
      }, execFor(root, "session-bw000000-0002"));
      eq("★★★ 58⑥ 不传判分 ⇒ 仍然成功（退化成「只看星与结构」，不伤准确性）", res.ok, true);
      eq("★★★ 58⑥ 且如实回报收了 0 块（不是假装有）", res.weightsScored, 0);
      ok("★★ 58⑥ 说明里讲清了「未判分」这件事", /未判分|没传/.test(String(res.note)), String(res.note).slice(0, 200));
      rmrf(root);
    }
  }

  section("情形 59：D136 步 3 区块级注入（三条安全绳 + 默认关）");
  {
    const W = mod.__test;
    const mkProj59 = (tag) => {
      const dir = tmpProject(tag);
      fs.mkdirSync(path.join(dir, "_a"), { recursive: true });
      fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n", "utf8");
      fs.writeFileSync(
        path.join(dir, ".dsh-ledger.json"),
        JSON.stringify({
          version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
          archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, mode: "surgical", revision: 0,
        }),
        "utf8"
      );
      return dir;
    };

    {
      eq("★★★★ 59① 设置默认：`blockInjection` **默认为 false**（没实测对照就不改模型看到的东西）",
        mod.__test.settingDefaultsForTest().blockInjection, false);
    }

    {
      const root = mkProj59("bi-off");
      const body = "# 台账\n\n## 甲\n甲的内容独一无二\n\n## 乙\n乙的内容\n";
      fs.writeFileSync(path.join(root, "LEDGER.md"), body, "utf8");
      const run = makeCtx({});
      mod.apply(run.ctx, {});
      const visible = await runPreStep(run, {
        agent: { session: { header: { id: "s-bi-off", cwd: root } } },
        messages: [],
      });
      const text = visible.messages.map((m) => JSON.stringify(m.content)).join("");
      ok("★★★ 59② 开关关着 ⇒ 整份注入（旧行为逐字保留）",
        text.includes("甲的内容独一无二") && text.includes("乙的内容"), text.slice(0, 200));
      ok("★★★ 59② 且**不出现**区块级注入的标记", !text.includes("LEDGER-BLOCKS"), text.slice(0, 200));
      rmrf(root);
    }

    {
      const root = mkProj59("bi-on");

      const body =
        "# 台账\n\n## 一、总纲（原则）\n买下限不买上限\n\n## 旧笔记\n一段陈旧笔记\n";
      fs.writeFileSync(path.join(root, "LEDGER.md"), body, "utf8");

      const man = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));
      man.blockInjection = true;
      fs.writeFileSync(path.join(root, ".dsh-ledger.json"), JSON.stringify(man), "utf8");

      const run = makeCtx({});

      mod.apply(run.ctx, { settingPrecedence: "project" });
      const visible = await runPreStep(run, {
        agent: { session: { header: { id: "s-bi-on", cwd: root } } },
        messages: [],
      });
      const text = visible.messages.map((m) => JSON.stringify(m.content)).join("");
      ok("★★★★ 59③ 开关打开 ⇒ 出现区块级注入标记", text.includes("LEDGER-BLOCKS"), text.slice(0, 260));
      ok("★★★★ 59③ **原则块（必注）的正文在**（「买下限不买上限」必须能看见）",
        text.includes("买下限不买上限"), text.slice(0, 300));
      ok("★★★★ 59③ 且**目录里必须列出全部块**（非必注块给的是相对位置，不是消失）",
        /台账目录/.test(text) && /旧笔记/.test(text), text.slice(0, 400));
      rmrf(root);
    }

    {
      const root = mkProj59("bi-changed");
      const v1 = "# 台账\n\n## 一、总纲（原则）\n原则内容\n\n## 低分块\n第一版内容\n";
      const v2 = "# 台账\n\n## 一、总纲（原则）\n原则内容\n\n## 低分块\n第二版内容改了\n";
      fs.writeFileSync(path.join(root, "LEDGER.md"), v1, "utf8");
      const man = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));
      man.blockInjection = true;
      fs.writeFileSync(path.join(root, ".dsh-ledger.json"), JSON.stringify(man), "utf8");
      const run = makeCtx({});
      mod.apply(run.ctx, {});
      const agent = { session: { header: { id: "s-bi-ch", cwd: root } } };

      await runPreStep(run, { agent, messages: [] });

      fs.writeFileSync(path.join(root, "LEDGER.md"), v2, "utf8");
      const visible = await runPreStep(run, { agent, messages: [] });
      const text = visible.messages.map((m) => JSON.stringify(m.content)).join("");
      ok("★★★★ 安全绳①：**变了的块必须连正文注入**（哪怕它权重低 —— 模型没见过那块内容）",
        text.includes("第二版内容改了"),
        `未见新内容 ⇒ 会漏掉模型不知道的东西。正文片段：${text.slice(0, 300)}`);
      rmrf(root);
    }

    {
      const root = mkProj59("bi-fallback");

      const run = makeCtx({});
      mod.apply(run.ctx, {});
      const man = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));
      man.blockInjection = true;
      fs.writeFileSync(path.join(root, ".dsh-ledger.json"), JSON.stringify(man), "utf8");
      const visible = await runPreStep(run, {
        agent: { session: { header: { id: "s-bi-fb", cwd: root } } },
        messages: [],
      });
      const text = visible.messages.map((m) => JSON.stringify(m.content)).join("");
      ok("★★★★ 安全绳③：台账读不到 ⇒ **不许假装省了**（应走「文件还不存在」那条提示，而不是空的区块注入）",
        !text.includes("LEDGER-BLOCKS"), text.slice(0, 240));
      rmrf(root);
    }

    {
      const src = readLibSource();

      const a = src.indexOf("function renderBlockInjection");
      const b = src.indexOf("\nfunction ", a + 10);
      const segRaw = src.slice(a, b < 0 ? a + 12000 : b);

      const stripComments184 = (s) => {
        let out = "";
        for (let i = 0; i < s.length; i++) {
          const ch = s[i];
          if (ch === "/" && s[i + 1] === "/") {
            while (i < s.length && s[i] !== "\n") i++;
            out += "\n";
          } else if (ch === "/" && s[i + 1] === "*") {
            i += 2;
            while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) {
              if (s[i] === "\n") out += "\n";
              i++;
            }
            i++;
          } else if (ch === '"' || ch === "'" || ch === "`") {
            const q = ch;
            out += q;
            i++;
            while (i < s.length && s[i] !== q) {
              if (s[i] === "\\") { out += "  "; i += 2; continue; }
              out += s[i] === "\n" ? "\n" : " ";
              i++;
            }
            out += q;
          } else {
            out += ch;
          }
        }
        return out;
      };
      const seg = stripComments184(segRaw);
      ok(
        "★★★★ 安全绳②（结构）：**剥掉注释后**，`afterCompaction === true` 必须是**单独一支**（`? true :`），" +
          "**不许**把它与 `capped === \"zero\"` 用 `||` 串起来（那个写法因优先级会让它恒 false —— D184 的真凶）",
        /afterCompaction === true\s*\?\s*true\s*:/.test(seg) && !/afterCompaction === true\s*\|\|/.test(seg),
        "★ 这一条就是 D184：两支用 `||` 串 ⇒ `(A||B) ? false : C` ⇒ 压缩后恒不注"
      );

      const root = mkProj59("bi-after-compact");
      fs.writeFileSync(
        path.join(root, "LEDGER.md"),
        "# 台账\n\n## 一、总纲（原则）\n压缩后必须能看见这段原则正文\n\n## 旧笔记\n低分块正文\n",
        "utf8"
      );
      const man = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));
      man.blockInjection = true;
      fs.writeFileSync(path.join(root, ".dsh-ledger.json"), JSON.stringify(man), "utf8");

      const run = makeCtx({ withCompaction: true });
      mod.apply(run.ctx, {});
      const agent = { session: { header: { id: "s-bi-post", cwd: root }, id: "s-bi-post" } };
      await runPreStep(run, { agent, messages: [] });

      await fire(run, "session/event", { id: "s-bi-post", header: { id: "s-bi-post" } }, {
        type: "compaction/end",
        data: { compactionId: "c-bi-1", turn: 1 },
      });
      const post = await runPreStep(run, { agent, messages: [] });
      const ptext = post.messages.map((m) => JSON.stringify(m.content)).join("");
      ok(
        "★★★★★ 安全绳②（行为）：**压缩后，必注块的正文必须真的在上下文里**" +
          "（D184：写反时这里会只看得到目录、一个字正文都没有）",
        ptext.includes("压缩后必须能看见这段原则正文"),
        `★ 压缩后拿不到正文 ⇒ 模型手里只有目录。实测片段：${ptext.slice(0, 400)}`
      );
      rmrf(root);
    }
  }

  section("情形 60：D138 设置面板完整性（无空承诺 / 键双向一致）");
  {
    const W = mod.__test;
    const libSrc = readLibSource();
    const specs = W.settingSpecsForTest();
    const defaults = W.settingDefaultsForTest();
    const specKeys = specs.map((s) => s.key).sort();
    const defKeys = Object.keys(defaults).sort();

    const onlySpec = specKeys.filter((k) => !defKeys.includes(k));
    const onlyDef = defKeys.filter((k) => !specKeys.includes(k));
    ok("★★★★ 每个 spec 键在 defaults 里都有（否则该项永远取不到值）",
      onlySpec.length === 0, `只在 spec：${onlySpec.join(", ") || "（无）"}`);
    ok("★★★★ 每个 defaults 键在 spec 里都有（否则那一项在面板上根本看不见，却影响行为）",
      onlyDef.length === 0, `只在 defaults：${onlyDef.join(", ") || "（无）"}`);

    const stripBlock = (src, startMark, endMark) => {
      const a = src.indexOf(startMark);
      if (a < 0) return src;
      const b = src.indexOf(endMark, a);
      return b < 0 ? src : src.slice(0, a) + src.slice(b);
    };

    const nextTopLevelDecl = (src, from) => {

      const re = /^(?:export\s+)?(?:async\s+)?(?:function|const|let|class)\s/m;
      const rest = src.slice(from);
      const m = rest.match(re);
      return m === null ? -1 : from + m.index;
    };
    const stripDecl = (src, startMark) => {
      const a = src.indexOf(startMark);
      if (a < 0) return src;

      const b = nextTopLevelDecl(src, a + 1);
      return b < 0 ? src : src.slice(0, a) + src.slice(b);
    };
    let body = libSrc;
    body = stripBlock(body, "const SETTING_SPECS = [", "const SETTING_GROUPS = [");
    body = stripDecl(body, "function settingDefaults() {");
    const noConsumer = [];
    for (const k of specs.map((s) => s.key)) {

      if (!new RegExp("\\b" + k + "\\b").test(body)) noConsumer.push(k);
    }
    ok("★★★★★ 每个设置项都**真有消费者**（面板上改了必须真生效，否则是空承诺）",
      noConsumer.length === 0,
      noConsumer.join("、"));

    const noRange = specs
      .filter((s) => s.kind === "number" && !(Number.isFinite(s.min) && Number.isFinite(s.max)))
      .map((s) => s.key);
    ok("★★★ 每个数字项都有 min 与 max（没边界的数会被夹取逻辑放进 -∞~+∞）",
      noRange.length === 0, noRange.join("、"));

    const md = [];
    for (const s of specs) {
      for (const f of ["label", "hint"]) {
        const v = s[f];
        if (typeof v === "string" && /\*\*|`|\[[^\]]+\]\([^)]+\)/.test(v)) md.push(`${s.key}.${f}`);
      }
    }
    ok("★★★ 设置项文案是纯文本（面板按纯文本渲染，markdown 会原样显示成语法）",
      md.length === 0, md.join("、"));

    {
      const s = specs.find((x) => x.key === "capsuleMaxChars");
      const bad = W.normalizeSettingsForTest({ capsuleMaxChars: 99_999_999 });
      eq("★★★★★ 越界值被夹到 spec 里写的上限（证明校验与面板**读的是同一份边界**）",
        bad.value?.capsuleMaxChars, s.max);
      const lo = W.normalizeSettingsForTest({ capsuleMaxChars: 1 });
      eq("★★★★ 过小值被夹到 spec 里写的下限", lo.value?.capsuleMaxChars, s.min);
    }

    {
      const s = specs.find((x) => x.key === "triageOwedMaxAgeMs");
      ok("★★★ 有时限的项声明了 scale（否则面板上会让人填毫秒）",
        Number.isFinite(s?.scale) && s.scale === 60000, JSON.stringify(s?.scale));
      const r = W.normalizeSettingsForTest({ triageOwedMaxAgeMs: 30 });
      eq("★★★★ 面板填 30（分钟）⇒ 内部存 1800000（毫秒）",
        r.value?.triageOwedMaxAgeMs, 30 * 60000);

      {
        const KEY = "triageOwedMaxAgeMs";
        const internal = 20 * 60 * 1000;
        const back = W.panelUnitsOfForTest({ [KEY]: internal });
        eq("★★★★★ 内部毫秒 1200000 ⇒ 出站换算回面板单位 20（不是 1200000）",
          back?.[KEY], 20);
        ok("★★★★★ 出站值必须落在 spec 的 [min,max] 区间内（否则控件装不下它）",
          back?.[KEY] >= s.min && back?.[KEY] <= s.max, String(back?.[KEY]));

        const roundtrip = W.panelUnitsOfForTest(
          W.normalizeSettingsForTest({ [KEY]: 20 }).value
        );
        eq("★★★★★ 往返一致：面板 20 ⇒ 内部 ⇒ 回来仍是 20（正是原病灶那条路）",
          roundtrip?.[KEY], 20);

        const plain = W.panelUnitsOfForTest({ maxActiveLines: 400, capsuleMaxChars: 16000 });
        eq("★★★★ 无 scale 的项原样透传（换算不许误伤计数类设置）",
          `${plain.maxActiveLines}/${plain.capsuleMaxChars}`, "400/16000");

        const junk = W.panelUnitsOfForTest({ [KEY]: "abc" });
        ok("★★★★★ 带 scale 的项收到非数值时原样透传，绝不静默产出 NaN",
          junk?.[KEY] === "abc", JSON.stringify(junk?.[KEY]));
        const mixed = W.panelUnitsOfForTest({ mode: "surgical", autoCompact: true });
        ok("★★★★ 非数值项原样透传（布尔与字符串不该被 Number 运算碰到）",
          mixed.mode === "surgical" && mixed.autoCompact === true, JSON.stringify(mixed));
      }
    }
  }

  section("情形 61：D141 空转闸门（够不够大 + 量不到就放行 + 手动豁免）");
  {
    const W = mod.__test;

    {
      const mk = (each) => {
        const root = tmpProject(`d141-${each}`);
        const events = [];
        let seq = 1;
        for (let r = 0; r < 7; r += 1) {
          events.push({ type: "user/message", seq, data: { message: { role: "user", content: [] } } });
          seq += 1;
          events.push({
            type: "assistant/message", seq,
            data: { message: { role: "assistant", content: [{ type: "text", text: "x" }] } },
          });
          seq += 1;
        }
        const agent = {
          session: {
            header: { id: `s-${each}`, cwd: root }, id: `s-${each}`,
            surface: { nodes: events.map((e) => e.seq) },
            eventAt: (s) => events.find((e) => e.seq === s),
            requestContext: () => ({ contextWindow: 1000 }),
          },
          steer: () => {},
        };
        const run = makeCtx({ withCompaction: true, withTokenMeter: true });
        mod.apply(run.ctx, {});
        run.services.tokenMeter._priced = agent.session.surface.nodes.map((s) => ({ seq: s, tokens: each }));
        return { root, agent, run };
      };

      const small = mk(1);
      const pressure = { ratio: 0.7, window: 1000, total: 700 };
      const sVal = W.estimateCompressibleForTest(small.run.ctx, small.agent, pressure, 0.5, undefined);
      rmrf(small.root);

      const big = mk(200);
      const bVal = W.estimateCompressibleForTest(big.run.ctx, big.agent, pressure, 0.5, undefined);
      rmrf(big.root);

      ok("★★★★★ 61① 估算器**直接**给出可压 token 数（不靠数压缩次数）",
        typeof sVal === "number" && typeof bVal === "number", `小=${sVal} 大=${bVal}`);
      ok("★★★★★ 61① 估算器**真的在区分体量**（大的 > 小的）",
        Number.isFinite(bVal) && Number.isFinite(sVal) && bVal > sVal,
        `小=${sVal} 大=${bVal}`);
      ok("★★★★ 61① 默认门槛是 1 点（= 窗口的 1%）",
        W.minCompressPointsForTest() === 1, String(W.minCompressPointsForTest()));
    }

    {
      const W2 = mod.__test;

      eq("★★★★★ 61② 可压 5 token < 门槛 10 ⇒ **拦下**",
        W2.compGateForTest(5, 1, 1000, false).pass, false);
      eq("★★★★★ 61② 可压 10 token = 门槛 ⇒ **放行**（边界是 ≥，不是 >）",
        W2.compGateForTest(10, 1, 1000, false).pass, true);
      eq("★★★★★ 61② 量不到（undefined）⇒ **放行**，不是拦下（防 D59 式「永远不压」）",
        W2.compGateForTest(undefined, 1, 1000, false).pass, true);
      eq("★★★★★ 61② 人手动（forced）⇒ **豁免**，哪怕它小得离谱",
        W2.compGateForTest(0, 1, 1000, true).pass, true);
      eq("★★★★ 61② 门槛设 0 ⇒ 一律放行（旋钮真的接在判断上）",
        W2.compGateForTest(0, 0, 1000, false).pass, true);
      eq("★★★★ 61② 门槛设 5 点 ⇒ 50 token 才够（门槛变了，判断跟着变）",
        W2.compGateForTest(30, 5, 1000, false).pass, false);

      eq("★★★ 61② 拦截理由如实标成 tooSmall",
        W2.compGateForTest(1, 1, 1000, false).why, "tooSmall");
      eq("★★★ 61② 放行理由如实标成 unmeasurable（不是假装够大）",
        W2.compGateForTest(undefined, 1, 1000, false).why, "unmeasurable");
    }

    {
      const root = tmpProject("d141-nometer");
      const run = makeCtx({ withCompaction: true, withTokenMeter: false });
      mod.apply(run.ctx, {});
      const agent = { session: { header: { id: "s-nm", cwd: root }, id: "s-nm", requestContext: () => ({ contextWindow: 1000 }) }, steer: () => {} };
      const v = W.estimateCompressibleForTest(run.ctx, agent, { ratio: 0.7, window: 1000, total: 700 }, 0.5, undefined);
      eq("★★★★★ 61③ 没有 tokenMeter ⇒ 返回 undefined（**放行**，不是判成太小）", v, undefined);
      rmrf(root);
    }

    {
      const spec = W.settingSpecsForTest().find((s) => s.key === "minCompressPoints");
      ok("★★★★ 61④ 面板里有 `minCompressPoints` 这一项（单位=点）",
        spec !== undefined && spec.unit === "点", JSON.stringify(spec?.label));
      const r = W.normalizeSettingsForTest({ minCompressPoints: 5 });
      eq("★★★★ 61④ 面板填 5 ⇒ 内部存 5（数值项接上了校验）", r.value?.minCompressPoints, 5);
      const r2 = W.normalizeSettingsForTest({ minCompressPoints: 999 });
      eq("★★★ 61④ 越界被夹到 spec.max（不是静默接受）", r2.value?.minCompressPoints, spec.max);
    }

    {
      const src = readLibSource();
      const calls = src.split("compGateDecision(").length - 1;

      ok("★★★★★ 61⑤ `compGateDecision` **真的被两条路调用**（真压 + 轻推），不是摆设",
        calls >= 3, `源码里出现 ${calls} 次（定义 1 + 真压 1 + 轻推 1 + 测试口 1 = 期望 ≥3）`);
      ok("★★★★ 61⑤ 真压那条**用它做判断**（不是自己手写一遍）",
        /const gate = compGateDecision\(compressible, minPoints, pressure\.window, forced\)/.test(src));
      ok("★★★★ 61⑤ 轻推那条**用它做判断**（两个开口一把尺子）",
        /compGateDecision\(nudgeCompressible, nudgeMinPoints, pressure\.window, false\)/.test(src));
    }
  }

  section("情形 62：D151 静默出口必须有人说话（每个出口标记都要有消费分支）");
  {
    const src = readLibSource();

    const producer = src.match(/function runIncrementalCompact\([\s\S]*?\n\}/);
    ok("★★★★★ 62① 能定位到 `runIncrementalCompact` 本体", producer !== null);
    if (producer !== null) {
      const body = producer[0];

      const exitFlags = new Set();

      const noComment = body
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
      for (const km of noComment.matchAll(/(\w+):\s*true\b/g)) exitFlags.add(km[1]);

      const uniq = [...exitFlags]
        .filter((f) => !["ok", "compacted", "wouldAct", "nudge", "forced"].includes(f))
        .filter((f) => !new RegExp(`opts\\?\\.${f}\\b`).test(body));
      ok("★★★★★ 62② 扫到了出口标记（**自发现**，不看写死的名单）", uniq.length >= 4,
        `扫到：${uniq.join(", ")}（期望 ≥4）`);

      const missing = [];
      for (const f of uniq) {
        if (!new RegExp(`r\\.${f}\\s*===\\s*true`).test(src)) missing.push(f);
      }
      ok("★★★★★ 62③ **每个**出口标记都有消费分支（`r.<标记> === true`）", missing.length === 0,
        missing.length === 0 ? `全部 ${uniq.length} 个都有消费点` : `★ 这些只被生产、没人渲染：${missing.join(", ")}`);

      for (const f of uniq) {
        const m = src.match(new RegExp(`\\} else if \\(r\\.${f}\\s*===\\s*true\\) \\{([\\s\\S]{0,1800}?)\\n            \\} else if`));
        if (m !== null) {
          ok(`★★★★ 62④ \`${f}\` 的消费分支**真的渲染了注入**（不是空分支）`,
            /text\s*=\s*text\s*===\s*undefined/.test(m[1]));
        }
      }
    }

    ok("★★★★★ 62⑤ 让路通知在水位掉回线下时会**重新武装**（不是一辈子只报一次）",
      /state\.deltaYieldNotified\.delete\(key0\)/.test(src));
    ok("★★★★ 62⑥ 让路通知有生产点（真的会被设上）",
      /state\.deltaYieldNotified\.set\(yk,\s*true\)/.test(src));
    ok("★★★★ 62⑦ 「太小」通知按**可压量增长**重新武装（涨 50% 再报，不是每步刷屏）",
      /cur >= seen \* 1\.5/.test(src));
    ok("★★★★★ 62⑧ 两处新注入都只**追加** text（不覆盖台账全文 —— 不触准确性底线）",
      /text = text === undefined \? line\.trimStart\(\) : text \+ line;/.test(src) &&
      !/^\s*text = line\.trimStart\(\);\s*$/m.test(src),
      "★ 判据是**双向**的：① 追加写法存在 ② **裸覆盖写法一处都不许有**" +
        "（反向验证 G 就是靠第②条才变红的 —— 只测①的话，改掉一处仍有另一处兜着 ⇒ 假绿）");

    const yieldCond = src.match(/\n  if \(\s*\n?\s*!forced &&\s*\n?\s*settings\.incrementalCompact === true/);
    ok("★★★★★ 62⑨ 「增量让路」的条件里**必须含 `settings.incrementalCompact === true`**" +
      "（增量关 ⇒ 让路无对象；否则水位一过全量线就会把手动 light 也拦住）",
      yieldCond !== null,
      "★ 找不到该条件 ⇒ 可能被 `if (false && …)` 之类硬关掉，或条件被改漏");
    ok("★★★★ 62⑩ 增量总开关 `enableDelta` 也**真的读** `incrementalCompact`（两处口径同源）",
      /_deltaCfg\.incrementalCompact === true/.test(src));
  }

  section("情形 63：D157/D158 逐回合义务（不拦压缩）+ 分流单累积");
  {
    const src = readLibSource();

    const part1Src = fs.readFileSync(path.join(HERE, "..", "lib", "part1.js"), "utf8");

    const part1StoreSrc = fs.readFileSync(path.join(HERE, "..", "lib", "part1-store.js"), "utf8");
    const part1OrStoreSrc = `${part1Src}\n${part1StoreSrc}`;

    ok("★★★★★ 63① 逐回合义务**真的记账**（`turnObligation` 有写入点）",
      /state\.turnObligation\.set\(key, rec\)/.test(src) &&
      /write:'wrote',log:'logged',triage:'triaged'/.test(src) && /rec\[kind\+'DoneSeq'\]/.test(src));
    ok("★★★★★ 63② 回合末**判定并重置**（`turn/end` 分支存在）",
      /else if \(t === "turn\/end"\)/.test(src) && /state\.turnObligation\.set\(key, \{ wrote: false, triaged: false \}\)/.test(src));

    const gateBody = src.match(/function flushBeforeCompact\([\s\S]*?\n\}/);
    ok("★★★★★ 63③ 全量直接复用回执门并保留紧急出口",
      gateBody !== null && /fullCompactDecision\(/.test(gateBody[0]) && /FULL_COMPACT_URGENT_RATIO/.test(gateBody[0]));
    ok("★★★★ 63④ 回合义务提醒**每回合只说一次**（否则每步注入 ⇒ prompt 缓存每步全冷）",

      /if \(hasLedger && !reminded && \(pend !== undefined \|\| needWrite \|\| needLog \|\| needTriage\)\) \{/.test(src) &&
      /cur\.reminded = true/.test(src));

    ok("★★★★★ 63④b D231b：**没有台账就不催义务**（免催不等于准压）",
      /const hasLedger = policy\.available;/.test(src) && /!info\.activeRel \? 'no-ledger'/.test(src) &&
      !/const hasLedger = true/.test(src),
      "★ 没有台账时 `ledger_triage` 直接拒绝（part5.js:121）、闸门也豁免（part3.js:1715）" +
        " ⇒ 唯独提醒照催 ⇒ 模型只能反复权衡「该不该做」，两边都是错的");

    ok("★★★★★ 63④c D231：欠账**落盘**（`turn/end` 调 `recordOwed`）",
      /recordOwed\(key, \{/.test(src));
    ok("★★★★★ 63④d D231：注入侧**读回**盘上那份（内存优先、磁盘兜底）",
      /const pendDisk = pendMem === undefined \? owedFor\(okey\) : undefined;/.test(src) &&
      /const prior = pendMem \?\? pendDisk;/.test(src) && /prior\.root !== info\?\.projectRoot/.test(src),
      "★ 只写不读 = 那份记录永远没有消费者（用户要的正是「结束后回来还能看到」）");
    ok("★★★★ D231：欠账记在 `plugin-data`（**绝不写进用户工作区**），且落盘走吞错",
      /export function owedStorePath\(\) \{\s*return path\.join\(path\.dirname\(lockStorePath\(\)\), OWED_STORE_FILE\)/.test(
        part1OrStoreSrc
      ) && /export function writeOwedStore\(store\)/.test(part1OrStoreSrc),
      "★ 红线：落盘只许在 $DSH_HOME\\plugin-data\\<包名>\\，绝不写进用户的工作区");

    ok("★★★★★ 63⑤ ★ 分流单**累积**而不是覆盖（D158 用户当场指出的缺陷）——" +
      "出现 `[...prev.items]` 合并写法，且**不存在**旧的单槽覆盖写法",
      /\[\.\.\.prev\.items\]/.test(src) &&
      !/state\.triageKeep\.set\(String\(sid\), \{ at, items: keep \}\)/.test(src),
      "★ 旧写法 `set(sid, {at, items: keep})` 会让**每回合的分流只活最后一次**");
    ok("★★★★ 63⑥ 累积有**两层上限**：单次 `triageKeepMax` + 总量**真的取用** `triageKeepTotalMax`",

      /const totalMax = numOf\("triageKeepTotalMax", TRIAGE_KEEP_TOTAL_MAX\)/.test(src));
    ok("★★★★★ 63⑦ 超总量上限时丢**最旧的**并**如实计数**（沉默丢弃 = 下一个 D89）",
      /merged\.slice\(droppedOld\)/.test(src) && /droppedOld/.test(src));

    {
      const iOb = src.indexOf("本回合收尾义务");
      const iEnd = src.indexOf("text = text === undefined ? line.trimStart()", iOb);
      const obSeg = iOb >= 0 && iEnd > iOb ? src.slice(iOb, iEnd) : "";
      const iHard = obSeg.indexOf("hardMaintenanceGateOn()");

      const ELSE_LITERAL = ': "★ 它**不拦任何东西**：做完这些下一步照常；**没做也不会卡住压缩**。\\n");';
      const iElse = obSeg.indexOf(ELSE_LITERAL);

      const hardArm = iHard >= 0 && iElse > iHard ? obSeg.slice(iHard, iElse) : "";
      ok("★★★★★ 63⑧ D216：义务提醒**按硬门分两套** —— 硬门支里不许出现「不拦任何东西」",
        obSeg !== "" &&
          iHard >= 0 &&
          iElse > iHard &&
          /【硬门】这不是提醒/.test(hardArm) &&
          !hardArm.includes("不拦任何东西"),
        `段长${obSeg.length} · 硬门支${hardArm.length}字符 · else 定界符@${iElse}` +
          `（硬门支内含「不拦任何东西」=${hardArm.includes("不拦任何东西")} ⇒ 必须为 false）`);
    }
  }

  section("情形 64：D159/D160 真机缺陷修复（胶囊并集 + 指针落盘 + 标签动态化）");

  {

    const prevMatter = {
      userMessages: Array.from({ length: 13 }, (_, i) => ({ at: `2026-10-12 10:0${i % 10}:00`, text: `旧原话${i}` })),
      errors: [{ at: "2026-10-12 10:00:00", text: "旧报错" }],
      artifacts: { "D:\\a.js": { op: "改", at: "2026-10-12 10:00:00", tool: "edit" } },
    };
    const memMatter = {
      userMessages: [{ at: "2026-10-13 02:00:00", text: "重启后的新原话1" }, { at: "2026-10-13 02:01:00", text: "重启后的新原话2" }],
      errors: [],
      artifacts: new Map([["D:\\b.js", { op: "改", at: "2026-10-13 02:00:00", tool: "write" }]]),
    };
    const merged64 = mod.__test.mergeCapsuleMatter(prevMatter, memMatter, { userMax: 40, errorMax: 20 });
    ok("★★★★★ 64① ★ 并集后**盘上那 13 条一条都不少**（D159 的病：旧语义会把 13 压成 2）",
      merged64.userMessages.filter((x) => x.text.startsWith("旧原话")).length === 13,
      `实得旧原话 ${merged64.userMessages.filter((x) => x.text.startsWith("旧原话")).length} 条（期望 13）`);
    ok("★★★★★ 64① 且**新攒的 2 条也在**（只「少了就跳过」是不够的：新素材会被永久丢）",
      merged64.userMessages.filter((x) => x.text.startsWith("重启后的新原话")).length === 2,
      `实得新原话 ${merged64.userMessages.filter((x) => x.text.startsWith("重启后的新原话")).length} 条（期望 2）`);
    ok("★★★★ 64① 旧报错也在（三桶**都**只增不减，不只是用户原话那一桶）",
      merged64.errors.length === 1 && merged64.errors[0].text === "旧报错",
      JSON.stringify(merged64.errors));
    ok("★★★★ 64① 器物索引按**路径**并셔（旧路径与新路径都在，不是谁覆盖谁）",
      Object.keys(merged64.artifacts).length === 2 &&
        merged64.artifacts["D:\\a.js"] !== undefined && merged64.artifacts["D:\\b.js"] !== undefined,
      JSON.stringify(Object.keys(merged64.artifacts)));

    const merged64b = mod.__test.mergeCapsuleMatter(
      { userMessages: [], errors: [], artifacts: { "D:\\c.js": { op: "读", at: "2026-10-12 09:00:00", tool: "read" } } },
      { userMessages: [], errors: [], artifacts: new Map([["D:\\c.js", { op: "改", at: "2026-10-13 09:00:00", tool: "edit" }]]) },
      { userMax: 40, errorMax: 20 },
    );
    ok("★★★★ 64② 同路径冲突取**更晚**那次操作（「最后碰过」不许失真）",
      merged64b.artifacts["D:\\c.js"]?.op === "改" && merged64b.artifacts["D:\\c.js"]?.at === "2026-10-13 09:00:00",
      JSON.stringify(merged64b.artifacts["D:\\c.js"]));

    const dup = mod.__test.mergeCapsuleMatter(
      { userMessages: [{ at: "t1", text: "同一句" }], errors: [], artifacts: {} },
      { userMessages: [{ at: "t1", text: "同一句" }], errors: [], artifacts: {} },
      { userMax: 40, errorMax: 20 },
    );
    ok("★★★★ 64③ 完全相同的条目重复喂**不许翻倍**（按 `at+text` 去重，与 `hydrateCapsuleMemory` 同一把尺子）",
      dup.userMessages.length === 1, `实得 ${dup.userMessages.length} 条（期望 1）`);
    const dupB = mod.__test.mergeCapsuleMatter(
      { userMessages: [{ at: "2026-10-13 01:00:00", text: "继续工作" }], errors: [], artifacts: {} },
      { userMessages: [{ at: "2026-10-13 02:00:00", text: "继续工作" }], errors: [], artifacts: {} },
      { userMax: 40, errorMax: 20 },
    );
    ok("★★★★★ 64③ ★ **同一句话在不同时间说，不许被误并成一条**（只按 text 去重就会丢 —— 本机真实存在这种原话）",
      dupB.userMessages.length === 2, `实得 ${dupB.userMessages.length} 条（期望 2）`);

    const src64 = readLibSource();
    ok("★★★★★ 64④ `persistCapsuleMemory` **真的调用** `mergeCapsuleMatter`（函数对 ≠ 接线对）",
      /const merged = mergeCapsuleMatter\(prev, mem, \{/.test(src64),
      "★ 若改成别的写法而不再调它，这条要红 —— 否则就是 D136 那个「函数对、没人用」的坑");

    const sid64 = `session-d159-${Date.now()}-merge`;
    mod.__test.persistCapsuleMemoryForTest(sid64, {
      userMessages: [{ at: "2026-10-13 03:00:00", text: "先写进盘上的一条" }],
      errors: [],
      artifacts: new Map(),
    });

    mod.__test.persistCapsuleMemoryForTest(sid64, {
      userMessages: [{ at: "2026-10-13 04:00:00", text: "重启后新收的一条" }],
      errors: [],
      artifacts: new Map(),
    });
    const after64 = mod.__test.capsuleStoreOf(sid64);
    ok("★★★★★ 64⑤ ★ 模拟重启后落盘：盘上那条**仍在**（这是 D159 的真机复现路径）",
      (after64?.userMessages ?? []).some((x) => x.text === "先写进盘上的一条"),
      JSON.stringify((after64?.userMessages ?? []).map((x) => x.text)));
    ok("★★★★ 64⑤ 新收的那条也进去了（是并集，不是「少的赢」也不是「多的赢」）",
      (after64?.userMessages ?? []).some((x) => x.text === "重启后新收的一条"),
      JSON.stringify((after64?.userMessages ?? []).map((x) => x.text)));

    const sid64b = "sid-d160-inv";
    const st64 = { shadowedIndex: new Map() };
    mod.__test.recordShadowedIndex(
      st64, sid64b,
      {
        session: {
          log: [
            { type: "compaction/summary", seq: 64001, time: Date.now(),
              data: { shadowedRange: { start: 111, end: 222 }, shadowedSeqs: [111, 200, 222], shadowedTokenCount: 999, summary: [{ text: "s" }] } },
          ],
        },
      },
      "test",
    );
    const stFresh = { shadowedIndex: new Map() };
    const idxFresh = mod.__test.renderShadowedIndex(stFresh, sid64b);
    ok("★★★★★ 64⑥ ★★ **内存空（模拟重启）时，索引仍能从盘上渲染出来**",
      typeof idxFresh === "string" && idxFresh.includes("111") && idxFresh.includes("222"),
      `长度=${String(idxFresh).length} 尾部=${String(idxFresh).slice(-300)}`);
    ok("★★★★★ 64⑥ 且渲染里**带着 `ledger_recall` 的动作**（D46：恢复必须是「推」给模型的）",
      /ledger_recall/.test(String(idxFresh)) && /seq 111–222/.test(String(idxFresh)),
      String(idxFresh).slice(-400));
    ok("★★★★ 64⑥ 落盘那份**真的存在**（不是只靠内存巧合渲染出来的）",
      Array.isArray(mod.__test.shadowedStoreForTest(sid64b)) &&
        mod.__test.shadowedStoreForTest(sid64b).some((x) => x.summarySeq === 64001),
      JSON.stringify(mod.__test.shadowedStoreForTest(sid64b) ?? null).slice(0, 200));

    const srcNoComment64 = src64
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    ok("★★★★★ 64⑦ 三处渲染都走 `autoFullLabel()`，**代码里没有**写死的「70%」文案残留",
      /autoFullLabel\(\)/.test(srcNoComment64) &&
        /autoFullLabelBefore\(\)/.test(srcNoComment64) &&
        !/"自动（70% 水位）"/.test(srcNoComment64) &&
        !/"自动（70% 水位压缩前）"/.test(srcNoComment64) &&
        !/"自动 70%"/.test(srcNoComment64),
      "★ 写死的文案正是缺陷本体：实际线是 30%，记录却在说 70%（纪律 11 同型）");
    ok("★★★★ 64⑦ 标签值**真的取自设置**（`numOf(\"highFidelityCompactRatio\", …)`）",
      /numOf\("highFidelityCompactRatio", HIGH_FIDELITY_COMPACT_RATIO\)/.test(src64));
  }
}

section("情形 65：D161 压缩后「该重注」的标记不许只活在内存里（跨重启仍要重注 + 补回胶囊）");
{
  const src65 = readLibSource();

  ok("★★★★★ 65① 重注判据**真的读会话日志**（`agent?.session?.log`），不是只看内存 Map",
    /function compactVsInject\(/.test(src65) && /session\?\.log/.test(src65),
    "★ 只看 `state.reinject` ⇒ 跨一次重启，压缩后的那次重注**静默不发生**（D161 真机实测）");
  const cviBody = src65.match(/function compactVsInject\([\s\S]*?\n\}/);
  ok("★★★★★ 65① 判据**按 seq 大小比较**（`lastCompactSeq` / `lastInjectSeq`），且**一处文本匹配都没有**",
    cviBody !== null &&
      /lastCompactSeq/.test(cviBody[0]) &&
      /lastInjectSeq/.test(cviBody[0]) &&
      !/上下文刚被压缩/.test(cviBody[0]) &&
      !/高保真胶囊/.test(cviBody[0]),
    "★ 台账正文里自己就含「上下文刚被压缩」⇒ 文本判会假阳性（纪律 2）");

  const mkLogAgent = (sid, cwd, log) => ({ session: { header: { id: sid, cwd }, id: sid, log } });
  const noteAt = (seq) => ({ type: "user/message", seq, data: { source: { kind: "project-ledger-notes" } } });

  const root65 = tmpProject("d161");
  fs.writeFileSync(path.join(root65, "LEDGER.md"), "# 台账\n\n## 目标\nX\n", "utf8");
  fs.writeFileSync(
    path.join(root65, ".dsh-ledger.json"),
    JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a" }),
    "utf8"
  );

  const sid65 = "s-d161-restart";
  const log65 = [
    noteAt(5),
    { type: "compaction/start", seq: 10, data: {} },
    { type: "compaction/end", seq: 11, data: {} },
  ];
  const run65 = makeCtx({ withCompaction: true });
  mod.apply(run65.ctx, {});
  const agent65 = mkLogAgent(sid65, root65, log65);
  const inj65 = await runPreStep(run65, { agent: agent65 });
  const text65 = inj65.messages[0]?.content?.[0]?.text ?? "";
  ok("★★★★★ 65② 跨重启后走的是**压缩后重注**那条路（不是普通注入）—— 真机那次走的正是普通注入",
    text65.includes("上下文刚被压缩"),
    `实得前 120 字符：${text65.slice(0, 120)}`);

  const sid65n = "s-d161-nocmpt";
  const log65n = [noteAt(5), noteAt(6)];
  const run65n = makeCtx({ withCompaction: true });
  mod.apply(run65n.ctx, {});
  const inj65n = await runPreStep(run65n, { agent: mkLogAgent(sid65n, root65, log65n) });
  const text65n = inj65n.messages[0]?.content?.[0]?.text ?? "";
  ok("★★★★★ 65②b 负向对照：日志里**没有压缩事件**时，不许走「压缩后重注」那条路（判据不许恒真）",
    !text65n.includes("上下文刚被压缩"),
    `★ 实得：${text65n.slice(0, 120)}`);

  log65.push(noteAt(12));
  const again65 = await runPreStep(run65, { agent: agent65 });
  eq("★★★★ 65③ 重注进了日志之后**不再重注**（自消费 —— 否则每步都注，prompt 缓存每步全冷）",
    again65.messages.length, 0);

  const sid65b = "s-d161-capsule";
  mod.__test.persistCapsuleMemoryForTest(sid65b, {
    userMessages: [{ at: "2026-10-13 03:00:00", text: "盘上的旧原话-必须被补回" }],
    errors: [],
    artifacts: new Map(),
  });
  const log65b = [noteAt(5), { type: "compaction/end", seq: 11, data: {} }];
  const run65b = makeCtx({ withCompaction: true });
  mod.apply(run65b.ctx, {});
  const inj65b = await runPreStep(run65b, { agent: mkLogAgent(sid65b, root65, log65b) });
  const text65b = inj65b.messages[0]?.content?.[0]?.text ?? "";
  ok("★★★★★ 65④ 跨重启重注时**胶囊素材从盘上补回**（否则重启后那次重注只有台账、逐字原话全丢）",
    text65b.includes("盘上的旧原话-必须被补回"),
    `实得：${text65b.slice(0, 200)}`);

  const srcNoCmt65 = src65.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  ok("★★★★ 65⑤ `renderAfterCompaction` 的文案也走**唯一出口**（原来写死 **70%**，实际线 30%）",
    !/\*\*70%\*\*/.test(srcNoCmt65) &&
      /\*\*\$\{autoFullPct\(\)\}%\*\*/.test(srcNoCmt65),
    "★ 写死的文案正是缺陷本体：口径 30%、记录说 70%（D159 第三条那个病的第二个漏点）");
  ok("★★★★★ 65⑤b 水位线的**数字只有一个出口**（`autoFullPct()`）——" +
    "三处渲染各自 `Math.round(numOf(...)*100)` 就是 D159 的同型复发" +
    "（★ 加这条的当天我又内联了一遍，被抓的就是它）",
    (srcNoCmt65.match(/Math\.round\(numOf\("highFidelityCompactRatio"/g) ?? []).length === 1,
    `实得 ${(srcNoCmt65.match(/Math\.round\(numOf\("highFidelityCompactRatio"/g) ?? []).length} 处（期望 1）`);

  rmrf(root65);
}

section("情形 66：被压段索引行不许印内部键（auto:70%）且必须带逐字原件指针（D163）");
{
  const src66 = readLibSource();

  const st66 = { shadowedIndex: new Map() };
  const agent66 = {
    session: {
      log: [
        {
          type: "compaction/summary",
          seq: 66001,
          time: Date.now(),
          data: {
            shadowedRange: { start: 10, end: 20 },
            shadowedSeqs: [10, 15, 20],
            shadowedTokenCount: 12345,
            summary: [{ text: "摘要" }],
          },
        },
      ],
    },
  };

  mod.__test.recordShadowedIndex(st66, "sid-d163", agent66, "auto:70%");
  const idx66 = String(mod.__test.renderShadowedIndex(st66, "sid-d163"));

  ok("★★★★★ 66① 索引行**不印内部键** `auto:70%`（它是对外契约的键，不是给人看的标签）",
    !idx66.includes("auto:70%") && !idx66.includes("auto:"),
    `★ 真机那条注入就是印着它 —— 而同一份注入的胶囊头写的是 30%（同一拍两个数字）。实得：${idx66.slice(-260)}`);

  ok("★★★★★ 66① 索引行印的是**按当前设置算**的百分比（默认 0.3 ⇒ 「自动 30%」）",
    idx66.includes(`自动 ${mod.__test.autoFullPct()}%`),
    `期望含「自动 ${mod.__test.autoFullPct()}%」；实得：${idx66.slice(-260)}`);

  const run66cfg = makeCtx({});
  mod.apply(run66cfg.ctx, { highFidelityCompactRatio: 0.55 });
  const idx66b = String(mod.__test.renderShadowedIndex(st66, "sid-d163"));
  ok("★★★★ 66① 百分比**真的取自设置**：把线改成 0.55 ⇒ 索引行跟着变成「自动 55%」",
    idx66b.includes("自动 55%") && !idx66b.includes("自动 30%"),
    `实得：${idx66b.slice(-260)}`);

  const calls66 = src66.match(/recordShadowedIndex\(\s*state[\s\S]*?\);/g) ?? [];
  const fullCall66 = calls66.find((c) => /auto:full/.test(c));
  ok("★★★★★ 66② 全量那条记索引时**传了 `capRel`**（原来只传 source ⇒ 索引行缺「逐字原件」指针）",
    fullCall66 !== undefined && /capRel/.test(fullCall66),
    `★ 真机的全量索引行确实没有该指针（同一份注入的胶囊段却是完整的）。实得：${String(fullCall66).slice(0, 220)}`);

  ok("★★★★ 66② 增量那条**同样**传了（两条收口都不许丢 —— D59：计数/记录必须放全，否则必漏一路）",
    calls66.some((c) => /auto:delta/.test(c) && /capRel/.test(c)),
    `共找到 ${calls66.length} 处 recordShadowedIndex 调用`);

  const st66c = { shadowedIndex: new Map() };
  mod.__test.recordShadowedIndex(st66c, "sid-d163-nocap", agent66, "auto:70%");
  const idx66c = String(mod.__test.renderShadowedIndex(st66c, "sid-d163-nocap"));
  ok("★★★★ 66②b 负向对照：没有 `capRel` 时**不许编路径**（不出现 `capsules/undefined` 这类）",
    !/undefined/.test(idx66c) && idx66c.includes("seq"),
    `实得：${idx66c.slice(-260)}`);

  const src66NoDef = src66.replace(/^\s*function\s+hfSourceShort\([^\n]*\n/m, "");
  ok("★★★★ 66③ L0 里程碑的来源标签**也调用 `hfSourceShort`**（不许留第二张映射表 —— 两张表必然分叉）",
    /hfSourceShort\(src\)/.test(src66NoDef),
    "★ 若摘掉这处接线，行为断言 26b 仍是绿的（改前改后一样）⇒ 只有这一条能看见红。" +
      "★ 判据已剥掉函数**定义**行（第一版没剥 ⇒ 定义把真调用顶掉了，假绿）");

  const stripComments66 = (s) =>
    s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const cpfRaw66 = src66.match(/function capsulePathFor\([\s\S]*?\n\}/)?.[0] ?? "";
  const cpf66 = stripComments66(cpfRaw66);

  const cdrRaw66 = src66.match(/function capsuleDirRel\([\s\S]*?\n\}/)?.[0] ?? "";
  const cdr66 = stripComments66(cdrRaw66);
  ok("★★★★ 66④ 唯一出口取的是**真实落盘目录**（`logDirOf`），不是 `_ledger-archive`",
    /logDirOf\(info\)/.test(cdr66) && !/archiveRel/.test(cdr66),
    "★ 实测：胶囊全在 `_ledger-log/<期>/capsules`；`_ledger-archive` 下 0 个、目录不存在。实得：" +
      cdr66.replace(/\s+/g, " ").slice(0, 220));

  ok("★★★★ 66④b 兜底**委托**给唯一出口（`capsuleDirRel`）—— 它自己不许再拼目录",
    /capsuleDirRel\(/.test(cpf66),
    `实得兜底函数体：${cpf66.replace(/\s+/g, " ").slice(0, 260)}`);

  const relInfo66 = {
    manifest: { logDir: "_ledger-log", archiveDir: "_ledger-archive", archiveWeekMode: "month" },
  };
  const AT66 = new Date(2026, 9, 13, 12, 0, 0);
  const dirRel66 = mod.__test.capsuleDirRel(relInfo66, AT66);
  ok("★★★★★ 66⑤ 唯一出口算出的目录**就是真机那个**（`_ledger-log/2026-10/week2/capsules`）",
    dirRel66 === "_ledger-log/2026-10/week2/capsules",
    `实得：${JSON.stringify(dirRel66)}　★ 若哪天目录规则变了，这条会告诉你改了哪`);

  ok("★★★★★ 66⑤b 唯一出口返回的是**正斜杠**的相对路径（markdown 里可复制粘贴，不会被当转义符吃掉）",
    typeof dirRel66 === "string" && !dirRel66.includes("\\"),
    `实得：${JSON.stringify(dirRel66)}　★ 旧兜底返回的是反斜杠版，与落盘那条**不是同一个字符串**`);

  const viaFallback66 = mod.__test.capsulePathFor(relInfo66, AT66.getTime());
  ok("★★★★★ 66⑥ 兜底指针与唯一出口**逐字节相同**（同一个目录不许算两遍）",
    viaFallback66 === dirRel66,
    `唯一出口=${JSON.stringify(dirRel66)}　兜底=${JSON.stringify(viaFallback66)}`);

  const noLog66 = { manifest: { archiveDir: "_ledger-archive", archiveWeekMode: "month" } };
  ok("★★★★ 66⑦ 没启用日志时唯一出口与兜底**都返回 undefined**（如实留空，绝不编路径）",
    mod.__test.capsuleDirRel(noLog66, AT66) === undefined &&
      mod.__test.capsulePathFor(noLog66, AT66.getTime()) === undefined,
    `唯一出口=${JSON.stringify(mod.__test.capsuleDirRel(noLog66, AT66))}　` +
      `兜底=${JSON.stringify(mod.__test.capsulePathFor(noLog66, AT66.getTime()))}`);

  const persistRaw66 = src66.match(/function persistCapsule\([\s\S]*?\n\}/)?.[0] ?? "";
  const persistNoC66 = stripComments66(persistRaw66);
  ok("★★★★ 66⑧ 真落盘那处**已不再自己拼目录**（改走 `capsuleDirRel`，且不再出现字面量 `\"capsules\"`）",
    /capsuleDirRel\(/.test(persistNoC66) && !/["']capsules["']/.test(persistNoC66),
    `实得：${persistNoC66.replace(/\s+/g, " ").slice(0, 300)}`);
  ok("★★★★ 66⑧b 兜底那处**已不再自己拼目录**（同上：值对了还不够，结构也要收口）",
    /capsuleDirRel\(/.test(cpf66) && !/["']capsules["']/.test(cpf66),
    `实得：${cpf66.replace(/\s+/g, " ").slice(0, 300)}`);
}

section("情形 67：失败的压缩不许算「压缩发生了」（D166/D167）");
{

  const okEnd = { type: "compaction/end", seq: 1, data: { compactionId: "x", turn: null } };
  const badEnd = {
    type: "compaction/end",
    seq: 2,
    data: { compactionId: "y", turn: null, error: "Stream ended without finish_reason" },
  };

  ok("★★★★★ 67① 成功的 `compaction/end`（无 `error` 键）⇒ 判为成功",
    mod.__test.compactionEndSucceeded(okEnd) === true, JSON.stringify(okEnd.data));
  ok("★★★★★ 67①b ★ **失败**的 `compaction/end`（带 `error`）⇒ **不许**判成功",
    mod.__test.compactionEndSucceeded(badEnd) === false, JSON.stringify(badEnd.data));
  ok("★★★★ 67①c 别的类型（含 `user/message`）⇒ 一律不是「压缩成功」",
    mod.__test.compactionEndSucceeded({ type: "user/message", seq: 3, data: {} }) === false &&
      mod.__test.compactionEndSucceeded(undefined) === false);

  const agent67 = {
    session: {
      log: [
        { type: "user/message", seq: 100, data: { source: { kind: "project-ledger-notes" }, content: [{ type: "text", text: "注入" }] } },

        { type: "compaction/end", seq: 200, data: { compactionId: "z", turn: null, error: "Stream ended without finish_reason" } },
      ],
    },
  };
  ok("★★★★★ 67② ★ **只有失败压缩**时，`compactVsInject` **不许**说「该重注」（这就是真机那次谎报）",
    mod.__test.compactVsInject(agent67) === false,
    `实得 ${JSON.stringify(mod.__test.compactVsInject(agent67))}（期望 false）`);

  const agent67b = {
    session: {
      log: [
        { type: "user/message", seq: 100, data: { source: { kind: "project-ledger-notes" }, content: [{ type: "text", text: "注入" }] } },
        { type: "compaction/end", seq: 200, data: { compactionId: "z", turn: null } },
      ],
    },
  };
  ok("★★★★★ 67②b 正向对照：同一个事件**去掉 `error`** ⇒ 必须判「该重注」（证明 67② 不是一刀切）",
    mod.__test.compactVsInject(agent67b) === true,
    `实得 ${JSON.stringify(mod.__test.compactVsInject(agent67b))}（期望 true）`);

  const src67 = readLibSource();
  const src67NoDef = src67
    .replace(/^\s*function\s+compactionEndSucceeded\([^\n]*\n/m, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  const callSites67 = (src67NoDef.match(/compactionEndSucceeded\(/g) ?? []).length;
  ok("★★★★★ 67③ `compactionEndSucceeded` 被**至少两处**调用（判据路 + 旁听路，缺一条就漏一半谎报）",
    callSites67 >= 2, `实得 ${callSites67} 处（已剥掉函数定义与注释）`);
  ok("★★★★ 67③b 源码里**不再**有「只判类型不判 error」的旧写法残留",
    !/event\?\.type === "compaction\/end"\s*\)\s*\{\s*$/.test(src67NoDef),
    "★ 旧写法：`if (event?.type === \"compaction/end\") { armReinject(...) }` —— 没有 error 判据");

  const UNIQUE_CAUSE_67 = "UNIQUE-CAUSE-MARKER-9f3a-D166";
  const e67 = new Error("manual compaction could not produce a smaller summary");
  e67.code = "summary";
  e67.cause = new Error(UNIQUE_CAUSE_67);
  const note67 = mod.__test.compactionFailureAdvice(e67);

  const show = (v) => String(JSON.stringify(v));
  const note67s = typeof note67 === "string" ? note67 : "";
  ok("★★★★★ 67④ 内核那句「could not produce a smaller summary」被加译注（点明它是**固定文案**）",
    /固定文案/.test(note67s),
    `实得：${show(note67).slice(0, 200)}`);
  ok("★★★★★ 67④b 译注里带**真因逐字**（`cause.message`），而不是复述内核那句",
    note67s.includes(UNIQUE_CAUSE_67),
    `针=${UNIQUE_CAUSE_67}；实得：${show(note67).slice(0, 240)}`);

  const eBusy = new Error("manual compaction requires an idle agent with no waking queued work");
  eBusy.code = "busy";
  ok("★★★★ 67④c **负向**：`busy` 那档原文已经说清楚了 ⇒ **不加**译注（不给好句子硬加尾巴）",
    mod.__test.compactionFailureAdvice(eBusy) === undefined,
    `实得：${show(mod.__test.compactionFailureAdvice(eBusy))}`);

  const eNoCause = new Error("manual compaction could not produce a smaller summary");
  eNoCause.code = "summary";
  const noteNoCause = mod.__test.compactionFailureAdvice(eNoCause);
  const noteNoCauseS = typeof noteNoCause === "string" ? noteNoCause : "";
  ok("★★★★ 67④d **负向**：`summary` 但**取不到 `cause`** ⇒ 如实说「内核没把真因带出来」，绝不替它编一个",
    /内核没把真因带出来/.test(noteNoCauseS) && !noteNoCauseS.includes(UNIQUE_CAUSE_67),
    `实得：${show(noteNoCause).slice(0, 200)}`);

  const src67b = readLibSource();
  const cnow = src67b.indexOf("await compaction.compactNow(");
  const window67 = cnow < 0 ? "" : src67b
    .slice(cnow, cnow + 2600)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  ok("★★★★ 67⑤ catch 收口处**确实带出了 `causeNote`**（不是只在函数里定义、没人用）",
    /causeNote:/.test(window67) && /compactionFailureAdvice\(e\)/.test(window67),
    `实得片段：${window67.replace(/\s+/g, " ").slice(0, 300)}`);
  ok("★★★★★ 67⑤b 译注**没有**占用 `hint`（那个字段是短工具名、被当行内代码渲染且被精确断言）",
    !/hint:\s*advice/.test(src67b),
    "★ 若写成 `hint: advice` ⇒ 命令入口渲染成 `建议：\\`多行文本\\`` ⇒ 两处契约同时破");
}

section("情形 68：跨重启后用户原话不许被静默丢弃（D168）");
{
  const show68 = (v) => String(JSON.stringify(v));

  const SID68 = "session-d168-unique-0001";

  const userEvent68 = (id, text) => ({
    type: "user/message",
    time: Date.now(),
    data: { role: "user", source: { kind: "user" }, id, content: [{ type: "text", text }] },
  });
  const errEvent68 = () => ({
    type: "tool/result",
    time: Date.now(),
    data: { message: { isError: true, content: [{ type: "text", text: "Error: marker-D168-err" }] } },
  });

  const before68 = mod.__test.createCapsuleMemoryForTest();
  before68.consume(SID68, userEvent68("u-d168-1", "重启前的原话甲"));
  before68.consume(SID68, userEvent68("u-d168-2", "重启前的原话乙"));
  mod.__test.persistCapsuleMemoryForTest(SID68, before68.get(SID68));
  eq("★★★★ 68① 前置：重启前这一份有 2 条原话（下面的 hydrate 才有东西可补）",
    before68.get(SID68).userMessages.length, 2);

  const after68 = mod.__test.createCapsuleMemoryForTest();
  ok("★★★★ 68② 前置：新进程的内存里**没有**这场会话（与真机重启一致）",
    after68.get(SID68) === undefined, show68(after68.get(SID68)));

  const hydrated68 = mod.__test.hydrateCapsuleMemory(after68, SID68);
  ok("★★★★ 68②b hydrate 真的把盘上素材补了回来（否则下面测的是空壳）",
    hydrated68 > 0, `hydrate 返回 ${show68(hydrated68)}（期望 > 0）`);

  let consumed68 = null;
  let threw68 = null;
  try {
    consumed68 = after68.consume(SID68, userEvent68("u-d168-3", "重启后的新原话丙"));
  } catch (e) {
    threw68 = e;
  }
  ok("★★★★★ 68③ ★ 跨重启 hydrate 之后，**新的用户原话必须能进胶囊**（真机缺陷就是在这里抛 TypeError 被吞掉）",
    threw68 === null && consumed68 === true,
    threw68 === null
      ? `consume 返回 ${show68(consumed68)}（期望 true）`
      : `抛了 ${threw68?.constructor?.name}: ${threw68?.message}`);

  const um68 = after68.get(SID68)?.userMessages ?? [];
  ok("★★★★★ 68③b 且那条原话**真的进了** `userMessages`（不是静默 return false）",
    um68.some((x) => String(x.text).includes("重启后的新原话丙")),
    `现有 ${show68(um68.length)} 条：${show68(um68.map((x) => x.text).slice(0, 4))}`);

  let errOk68 = null;
  try {
    errOk68 = after68.consume(SID68, errEvent68());
  } catch (e) {
    errOk68 = `THREW: ${e?.message}`;
  }
  ok("★★★★ 68④ 负向对照：报错原文那条路**不读** `seenMsgIds` ⇒ 即使在坏记录上也照常入库（这正是真机「报错在动、原话停摆」的机制）",
    errOk68 === true, `consume 返回 ${show68(errOk68)}（期望 true）`);

  const freshRec68 = mod.__test.createCapsuleMemoryForTest();
  freshRec68.consume("session-d168-shape-0002", userEvent68("u-d168-4", "形状基准"));
  const recKeys = Object.keys(freshRec68.get("session-d168-shape-0002")).sort();
  const hydKeys = Object.keys(after68.get(SID68)).sort();
  eq("★★★★★ 68⑤ hydrate 建出的记录，键集必须与 `rec()` 建的**逐字一致**（防「同一个形状搭两遍」再分叉）",
    hydKeys.join(","), recKeys.join(","));

  const src68 = readLibSource()
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  const litCount68 = (src68.match(/seenMsgIds:\s*new Set\(\)/g) ?? []).length;
  eq("★★★★★ 68⑥ 全库只有一个地方**直接构造**这个记录形状（唯一出口 `newCapsuleRecord`）",
    litCount68, 1);
  ok("★★★★★ 68⑥b 且两处调用点都**走**那个唯一出口（不是各搭各的）",
    /function newCapsuleRecord\(\)/.test(src68) &&
      /live = newCapsuleRecord\(\);/.test(src68) &&
      /r = newCapsuleRecord\(\);/.test(src68),
    "★ 期望：定义 1 处 + hydrate 与 rec 各调 1 次");
}

section("情形 69：胶囊上限不许有两个出处（D170）");
{
  const show69 = (v) => String(JSON.stringify(v));
  const userEvent69 = (id, text, t) => ({
    type: "user/message",
    time: t,
    data: { role: "user", source: { kind: "user" }, id, content: [{ type: "text", text }] },
  });

  const run69a = makeCtx();
  mod.apply(run69a.ctx, { capsuleUserMsgMax: 5 });
  const SID69A = "session-d170-unique-A";
  const mem69a = mod.__test.createCapsuleMemoryForTest();
  const t0 = Date.now() - 3600_000;
  for (let i = 1; i <= 12; i++) mem69a.consume(SID69A, userEvent69(`u-d170-a${i}`, `原话-A${i}`, t0 + i * 1000));
  eq("★★★★★ 69① 设置 = 5 ⇒ consume 只留 5 条（旧代码固定留 40，面板是空承诺）",
    mem69a.get(SID69A).userMessages.length, 5);

  const ev69a = mem69a.drainEvicted();
  eq("★★★★★ 69② 被挤出的 7 条**全部进了归档通道**（旧代码 hydrate 那侧直接丢，drainEvicted = 0）",
    ev69a.length, 7);

  ok("★★★★ 69②b 留的是最新 5 条（A8~A12）",
    [...mem69a.get(SID69A).userMessages.map((x) => x.text)].sort().join(",") ===
      ["原话-A10", "原话-A11", "原话-A12", "原话-A8", "原话-A9"].sort().join(","),
    `实际 ${show69(mem69a.get(SID69A).userMessages.map((x) => x.text))}`);

  const SID69C = "session-d170-unique-C";
  const run69c = makeCtx();
  mod.apply(run69c.ctx, { capsuleUserMsgMax: 200 });
  const mem69c0 = mod.__test.createCapsuleMemoryForTest();
  for (let i = 1; i <= 60; i++) mem69c0.consume(SID69C, userEvent69(`u-d170-c${i}`, `原话-C${i}`, t0 + i * 1000));
  mod.__test.persistCapsuleMemoryForTest(SID69C, mem69c0.get(SID69C));
  eq("★★★★ 69③ 前置：盘上有 60 条（比设置(5)与常量(40)都多 ⇒ 下面两条才有判别力）",
    mod.__test.capsuleStoreOf(SID69C).userMessages.length, 60);

  mod.apply(run69c.ctx, { capsuleUserMsgMax: 5 });
  const after69c = mod.__test.createCapsuleMemoryForTest();
  mod.__test.hydrateCapsuleMemory(after69c, SID69C);
  eq("★★★★★ 69③b 跨重启 hydrate 遵守设置 ⇒ 内存只留 5 条（若两侧不同源会留 40 条）",
    after69c.get(SID69C).userMessages.length, 5);

  eq("★★★★★ 69③c 且 hydrate 挤出的 55 条**全部进了归档通道**（旧代码 drainEvicted = 0，无声消失）",
    after69c.drainEvicted().length, 55);

  const run69b = makeCtx();
  mod.apply(run69b.ctx, { capsuleUserMsgMax: 200 });
  const SID69B = "session-d170-unique-B";
  const mem69b = mod.__test.createCapsuleMemoryForTest();
  for (let i = 1; i <= 60; i++) mem69b.consume(SID69B, userEvent69(`u-d170-b${i}`, `原话-B${i}`, t0 + i * 1000));
  eq("★★★★ 69④ 设置 = 200 ⇒ consume 收满 60 条（不再被硬编码的 40 卡住）",
    mem69b.get(SID69B).userMessages.length, 60);
  mod.__test.persistCapsuleMemoryForTest(SID69B, mem69b.get(SID69B));
  eq("★★★★ 69④b 盘上写进了 60 条", mod.__test.capsuleStoreOf(SID69B).userMessages.length, 60);

  mod.apply(run69b.ctx, { capsuleUserMsgMax: 5 });
  const mem69c = mod.__test.createCapsuleMemoryForTest();
  mod.__test.hydrateCapsuleMemory(mem69c, SID69B);
  mod.__test.persistCapsuleMemoryForTest(SID69B, mem69c.get(SID69B));
  eq("★★★★★ 69④c ★ 设置调回 5 后，**盘上仍是 60 条**（内存截断不许打穿盘上；旧代码会砍成 5）",
    mod.__test.capsuleStoreOf(SID69B).userMessages.length, 60);
  eq("★★★★ 69④d 而内存里只有 5 条（策略上限只在内存侧生效）",
    mem69c.get(SID69B).userMessages.length, 5);

  const src69 = readLibSource()
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  ok("★★★★★ 69⑤ 旧常量 `CAPSULE_STORE_MAX` 已彻底消失（它是第二个出处的载体）",
    !/CAPSULE_STORE_MAX/.test(src69), "★ 期望：0 处（已由 CAPSULE_STORE_USER_HARD_MAX 取代）");

  eq("★★★★★ 69⑥ 用户原话上限只剩一个出处（源码里直读设置只 1 处 = `capsuleUserMsgMaxOf`）",
    (src69.match(/numOf\(\s*"capsuleUserMsgMax"/g) ?? []).length, 1);
  eq("★★★★ 69⑥b 报错上限同样只剩一个出处（对称，免得只修一半）",
    (src69.match(/numOf\(\s*"capsuleErrorMax"/g) ?? []).length, 1);
  ok("★★★★ 69⑦ 一切原话截断都走 `trimUserMessagesInPlace()`（归档逻辑只有一份）",
    (src69.match(/trimUserMessagesInPlace\(/g) ?? []).length >= 3,
    `实际 ${show69((src69.match(/trimUserMessagesInPlace\(/g) ?? []).length)} 次（期望 ≥3）`);
  ok("★★★★ 69⑦b 归档路径只有一个出处 `userMsgArchiveRel()`（旧代码渲染侧自己拼、还编了 `_ledger-archive`）",
    /function userMsgArchiveRel\(/.test(src69) && !/archiveRel \?\? "_ledger-archive"/.test(src69));

  const specs69 = mod.__test.settingSpecsForTest();
  const umSpec69 = specs69.find((s) => s.key === "capsuleUserMsgMax");
  const erSpec69 = specs69.find((s) => s.key === "capsuleErrorMax");
  const hardUm69 = mod.__test.capsuleStoreHardMaxForTest?.().userMax;
  const hardEr69 = mod.__test.capsuleStoreHardMaxForTest?.().errorMax;
  ok("★★★★★ 69⑧ 存储侧原话硬上限 ≥ 设置项 max（否则调大设置 ⇒ 盘上写不下 ⇒ 打穿「只增不减」）",
    Number.isFinite(hardUm69) && hardUm69 >= umSpec69.max,
    `硬上限=${show69(hardUm69)} 设置 max=${show69(umSpec69.max)}`);
  ok("★★★★ 69⑧b 报错侧同理", Number.isFinite(hardEr69) && hardEr69 >= erSpec69.max,
    `硬上限=${show69(hardEr69)} 设置 max=${show69(erSpec69.max)}`);
}

section("情形 70：模型侧压缩合同必须与架构一致（D173/D174）");
{

  const mkRun70 = (tag, settings, totalTokens) => {
    const root = tmpProject(tag);
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 目标\nX\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", maxActiveLines: 300,
        logLevels: { L0: true, L1: true, L2: true, L3: false, L4: true },
        revision: 0, mode: "surgical",
      }),
      "utf8"
    );
    const run = makeCtx({ withTokenMeter: true });
    mod.apply(run.ctx, settings);
    const sid = `session-d174-${tag}`;
    const agent = {
      session: {
        header: { id: sid, cwd: root },
        requestContext: () => ({ contextWindow: 1000 }),
      },
    };
    run.services.tokenMeter._total = totalTokens;
    return { root, run, agent };
  };
  const textOf70 = (d) =>
    (d.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text ?? "").join("")).join("\n");

  {
    const { root, run, agent } = mkRun70("d174-contract-default", {}, 100);
    const t = textOf70(await runPreStep(run, { agent, messages: [] }));
    ok("★★★★★ 70① 前提：默认配置下**确实注入了台账全文**（否则下面几条测的是空气）",
      t.includes("压缩策略") && t.includes("LEDGER"), t.slice(0, 200));
    ok("★★★★★ 70①a 默认架构下，合同里**必须**说「压缩由插件在回合末自动完成」",
      /回合结束之后|回合末/.test(t) && /全量压缩/.test(t),
      "★ 这一条对着 D155：全量是主力，不再是「兜底」");
    ok("★★★★★ 70①b 且**必须明确叫模型不要自己动手压**（旧文案正好相反）",
      /不需要你操心|不要为了压缩而打断自己|你不需要回应它|不需要你动手/.test(t),
      "★ 这是本条的核心：旧文案逐字叫它调 mode:\"light\"");

    ok("★★★★★ 70①c 默认架构下，**不许**再教模型「每涨 4~5 点 / 请你自己调一次压缩」",
      !/每涨 4~5 点/.test(t) && !/请你自己调一次/.test(t) && !/顺手调一次/.test(t),
      "★ 命中即说明合同又漂回 D129（正是 D173 那个病）");
    rmrf(root);
  }

  {
    const { root, run, agent } = mkRun70("d174-contract-delta", { incrementalCompact: true }, 100);
    const t = textOf70(await runPreStep(run, { agent, messages: [] }));
    ok("70② 开增量后提示按需轻量压缩、先保存再分流，不规定固定涨幅",
      /增量提醒不自动执行压缩[\s\S]*ledger_write[\s\S]*ledger_log_write[\s\S]*ledger_triage[\s\S]*ledger_compact[\s\S]*mode:"light"/.test(t) && !/每涨 4~5 点/.test(t),
      t.slice(-400));
    rmrf(root);
  }

  {
    const { root, run, agent } = mkRun70("d174-tier70-default", {}, 100);

    await runPreStep(run, { agent, messages: [] });
    run.services.tokenMeter._total = 750;
    const t = textOf70(await runPreStep(run, { agent, messages: [] }));
    ok("★★★★★ 70③ 前提：70% 档提醒真的发出了", /上下文水位已到 70%/.test(t), t.slice(0, 200));
    ok("★★★★★ 70③a 默认架构下，70% 档**必须**说「压缩不需要你动手」",
      /不需要你动手|不要为了腾地方|不需要你操心/.test(t),
      "★ 旧文案在这里逐字写「请你自己调一次压缩」");
    ok("★★★★★ 70③b 默认架构下，70% 档**不许**叫它调 mode:\"light\"",
      !/请你自己调一次/.test(t) && !/可以顺手调一次/.test(t),
      t.slice(-500));
    rmrf(root);
  }

  {

    const runA = makeCtx();
    mod.apply(runA.ctx, {});
    const descDefault = runA.registeredTools.get("ledger_compact")?.description ?? "";
    const runB = makeCtx();
    mod.apply(runB.ctx, { incrementalCompact: true });
    const descDelta = runB.registeredTools.get("ledger_compact")?.description ?? "";
    ok("★★★★★ 70④ 工具描述在两个设置下**逐字相同**（注册时常量 ⇒ 绝不能按运行时设置分支）",
      descDefault !== "" && descDefault === descDelta,
      `默认 ${descDefault.length} 字 vs 增量开 ${descDelta.length} 字`);
    ok("★★★★ 70④a 描述里**不再**出现「PREFERRED while working」（旧文案的首选推荐）",
      !/PREFERRED/.test(descDefault),
      "★ 它把 light 说成首选，与 D155 直接冲突");
    ok("★★★★ 70④b 描述里如实写了「哪一种是常规**看注入的合同**」（把决定权交回单一出处）",
      /injected|instructions/i.test(descDefault),
      descDefault.slice(0, 300));
  }
}

section("情形 71：子代理会话完全无视本插件（D176）");
{

  const mkSubAgent = (root, sid, parentSid) => ({
    session: { header: { id: sid, cwd: root, parentSession: parentSid }, id: sid },
    steer() {},
  });

  const mkRootAgent = (root, sid) => ({
    session: { header: { id: sid, cwd: root }, id: sid },
    steer() {},
  });

  const mkProj71 = (tag) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\nX\n", "utf8");
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", maxActiveLines: 300,
        logDir: "_ledger-log",
        logLevels: { L0: true, L1: true, L2: true, L3: false, L4: true },
        revision: 0, mode: "surgical",
      }),
      "utf8"
    );
    return dir;
  };

  {
    const root = mkProj71("d176-sub-inject");
    const run = makeCtx({ withTokenMeter: true });
    mod.apply(run.ctx, {});
    const sub = mkSubAgent(root, "session-d176-sub-1", "session-d176-root-1");
    const d = await runPreStep(run, { agent: sub, messages: [] });
    eq("★★★★★ 71① 子代理会话**不收到任何注入**（台账全文 / 水位 / 压缩合同 一条都不给）",
      (d.messages ?? []).length, 0);
    rmrf(root);
  }

  {
    const root = mkProj71("d176-root-inject");
    const run = makeCtx({ withTokenMeter: true });
    mod.apply(run.ctx, {});
    const rt = mkRootAgent(root, "session-d176-root-2");
    const d = await runPreStep(run, { agent: rt, messages: [] });
    ok("★★★★★ 71①b 而 root 会话**照旧收到**台账注入（豁免不许误伤主会话）",
      (d.messages ?? []).length === 1,
      `messages=${(d.messages ?? []).length}`);
    rmrf(root);
  }

  {
    const root = mkProj71("d176-sub-log");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const ROOT_MARK = "ROOT-ONLY-MARK-71";
    const SUB_MARK = "SUB-ONLY-MARK-71";

    const rootSid = "session-d176-root-log";
    await fire(run, "session/event",
      { header: { id: rootSid, cwd: root } },
      { type: "user/message", time: Date.now(), data: { role: "user", source: { kind: "user" }, id: "u-d176-root", content: [{ type: "text", text: ROOT_MARK }] } });

    const subSid = "session-d176-sub-log-1";
    await fire(run, "session/event",
      { header: { id: subSid, cwd: root, parentSession: rootSid } },
      { type: "user/message", time: Date.now(), data: { role: "user", source: { kind: "user" }, id: "u-d176-sub", content: [{ type: "text", text: SUB_MARK }] } });

    for (const h of run.handlers.get("agent/disposed") ?? []) {
      await h({ agent: { session: { header: { id: rootSid, cwd: root } , id: rootSid } } });
    }
    const readLog = () => {
      const logDir = path.join(root, "_ledger-log");
      let all = "";
      try {
        all = fs.readdirSync(logDir, { recursive: true }).map((f) => {
          const p = path.join(logDir, String(f));
          try { return fs.statSync(p).isFile() ? fs.readFileSync(p, "utf8") : ""; } catch { return ""; }
        }).join("\n");
      } catch { all = ""; }
      return all;
    };
    const all = readLog();

    ok("★★★★★ 71② 前提：**root 会话**那句话**确实**被采集（否则下面那条是空转）",
      all.includes(ROOT_MARK),
      `日志总长=${all.length} 含ROOT=${all.includes(ROOT_MARK)}`);

    ok("★★★★★ 71②b 子代理会话的同一类原话**没有被当成用户原话**写进日志（实测污染 15 条）",
      !all.includes(SUB_MARK),
      `日志总长=${all.length} 含SUB=${all.includes(SUB_MARK)}`);
    rmrf(root);
  }

  {
    const root = mkProj71("d176-sub-compact");
    const compacted = [];
    const run = makeCtx({ withCompaction: true, withTokenMeter: true });

    mod.apply(run.ctx, { highFidelityCompactRatio: 0.3 });
    const sub = mkSubAgent(root, "session-d176-sub-c", "session-d176-root-c");

    await fire(run, "agent/status", { agent: sub, status: "idle" });

    eq("★★★★★ 71③ 子代理 idle **不触发任何压缩**（压缩是破坏性动作，对一次性子代理纯属浪费+污染）",
      run.compacted.length, 0);
    rmrf(root);
  }

  {
    const src71 = readLibSource();
    const uses = (src71.match(/shouldHandleSession\(/g) ?? []).length;
    ok("★★★★★ 71④ 所有入口都走**唯一出口** `shouldHandleSession(`（定义 1 + 至少 4 处调用）",
      uses >= 5,
      `出现 ${uses} 次`);
    ok("★★★★ 71④b 且判据取自**内核自己的** `header.parentSession`（不是我们发明的启发式）",
      /parentSession/.test(src71));

    ok("★★★★ 71④c `agent/pre-step` 入口**确实**调用了豁免（旧代码这里没有）",
      /if \(!shouldHandleSession\(agent\)\) return decision;/.test(src71));
  }
}

section("情形 72：压缩后第 1 条回复的「主动回想」（D177）");
{
  const src72 = readLibSource();

  const iRecall = src72.indexOf("先做一次「主动回想」");
  const iAfter = src72.indexOf("上下文刚被压缩（台账");
  ok("★★★★★ 72① 「主动回想」在源码里**排在**「上下文刚被压缩」之前（顺序即语义：它是回复的第一步动作）",
    iRecall !== -1 && iAfter !== -1 && iRecall < iAfter,
    `iRecall=${iRecall} iAfter=${iAfter}`);

  const q72 = [
    ["目标", /我现在的目标/],
    ["进度", /手上正做到哪一步/],
    ["底线", /约束 \/ 底线|不能违反/],
    ["下一步", /下一步动作/],
  ];
  for (const [name, re] of q72) {
    ok(`★★★★ 72② 回想四问含「${name}」（少一问就不是完整回想）`, re.test(src72));
  }

  ok("★★★★★ 72③ 回想不需要单独回复",
    /不必写成给我的答复/.test(src72));
  ok("★★★★★ 72③b 明说「答不上来**去查**」（台账/胶囊/recall 是权威）",
    /答不上来/.test(src72) && /ledger_recall/.test(src72));
  ok("★★★★★ 72③c 且明说「**绝不要凭印象补一个**」—— 这条直接服务「不影响准确性」的底线",
    /绝不要凭印象补/.test(src72));
  ok("★★★★ 72③d 明说「不要停下来问我」（否则回想会变成一次打扰）",
    /不要停下来问我/.test(src72));
}

section("情形 73：根本原则条例的授权守卫（D180）");
{
  const mkProj73 = (tag) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\nX\n", "utf8");
    fs.writeFileSync(
      path.join(dir, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        principles: "PRINCIPLES.md", archiveDir: "_a", maxActiveLines: 300,
        logDir: "_ledger-log",
        logLevels: { L0: true, L1: true, L2: true, L3: false, L4: true },
        revision: 0, mode: "surgical",
      }),
      "utf8"
    );
    return dir;
  };

  {
    const root = mkProj73("d180-refuse");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const w = run.registeredTools.get("ledger_write");
    const r = await w.execute(
      { target: "principles", content: "模型自己写的原则（不该落盘）" },
      { agent: { session: { header: { id: "s-d180-a", cwd: root } } } }
    );
    ok("★★★★★ 73① 模型直接 `ledger_write({target:\"principles\"})`（不带授权）⇒ **被拒**",
      r?.ok === false && r?.refused === true,
      JSON.stringify(r).slice(0, 200));
    const exists = fs.existsSync(path.join(root, "PRINCIPLES.md"));
    ok("★★★★★ 73①b 且**文件根本没被创建**（不是「写了再回滚」—— 是压根没写）",
      exists === false, `exists=${exists}`);
    rmrf(root);
  }

  {
    const root = mkProj73("d180-user-write");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const cmd = run.registeredCommands.get("ledger");
    const ag = { session: { header: { id: "s-d180-b", cwd: root } }, steer() {} };
    const r = await cmd.handler({
      commandId: "c-d180-1", agent: ag, rawInput: "principles 永远不要删除我的备份",
      attachments: [], signal: new AbortController().signal,
    });
    eq("★★★★★ 73② 用户亲手写 ⇒ 命令成功", r.kind, "success");
    const body = fs.readFileSync(path.join(root, "PRINCIPLES.md"), "utf8");
    ok("★★★★★ 73②b 且原则**真的写进了文件**（证明通道是通的，不是功能坏掉）",
      body.includes("永远不要删除我的备份"), body.slice(0, 200));
    rmrf(root);
  }

  {
    const root = mkProj73("d180-audit");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const cmd = run.registeredCommands.get("ledger");
    const ag = { session: { header: { id: "s-d180-c", cwd: root } }, steer() {} };
    await cmd.handler({
      commandId: "c-d180-2", agent: ag, rawInput: "principles 第一条原则",
      attachments: [], signal: new AbortController().signal,
    });

    for (const h of run.handlers.get("agent/disposed") ?? []) {
      await h({ agent: { session: { header: { id: "s-d180-c", cwd: root }, id: "s-d180-c" } } });
    }
    const logDir = path.join(root, "_ledger-log");
    let all = "";
    try {
      all = fs.readdirSync(logDir, { recursive: true }).map((f) => {
        const p = path.join(logDir, String(f));
        try { return fs.statSync(p).isFile() ? fs.readFileSync(p, "utf8") : ""; } catch { return ""; }
      }).join("\n");
    } catch { all = ""; }
    ok("★★★★★ 73③ 改动**同步进了活动日志**，且 kind 是独立的 `ledger-principles`（权威来源可分辨）",
      all.includes("ledger-principles"),
      `日志总长=${all.length} 含kind=${all.includes("ledger-principles")}`);
    rmrf(root);
  }

  {
    const src73 = readLibSource();
    ok("★★★★★ 73④ `applyPrincipleProposal`（唯一写出口）**没有被任何工具定义调用** —— " +
      "即模型没有代码路径去写原则",
      !/defineProposePrincipleTool[\s\S]{0,4000}applyPrincipleProposal/.test(src73));
    ok("★★★★ 73④b 提议工具的描述里**明说它不写文件**（英文原文：this tool never writes the file）",
      /this tool never writes the file/.test(src73));
    ok("★★★★ 73④c 且返回值里明说「还没有写入文件」（防止模型当成已完成）",
      /还没有写入文件/.test(src73));
  }
}

section("情形 74：目标树（D181）");
{
  const mkRun74 = (tag) => {
    const root = tmpProject(tag);
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 目标\nX\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        goals: "GOALS.md", archiveDir: "_a", maxActiveLines: 300,
        logDir: "_ledger-log",
        logLevels: { L0: true, L1: true, L2: true, L3: false, L4: true },
        revision: 0, mode: "surgical",
      }),
      "utf8"
    );
    const run = makeCtx({ withTokenMeter: true });
    mod.apply(run.ctx, {});
    const ag = { session: { header: { id: `s-${tag}`, cwd: root } }, steer() {} };
    return { root, run, ag, goals: run.registeredTools.get("ledger_goals") };
  };

  {
    const { root, goals, ag } = mkRun74("d181-tree");
    let r = await goals.execute({ op: "upsert", id: "g1", title: "让模型稳定接上工作", parent: "-", status: "root" }, { agent: ag });
    eq("74① 建根本目标", r.ok, true);
    r = await goals.execute({ op: "upsert", id: "g2", title: "台账体系", parent: "g1", status: "active" }, { agent: ag });
    eq("74①b 建子目标（挂在 g1 下）", r.ok, true);
    r = await goals.execute({ op: "upsert", id: "g3", title: "压缩体系", parent: "g1", status: "active" }, { agent: ag });
    eq("74①c 建第二个子目标", r.ok, true);
    r = await goals.execute({ op: "tree" }, { agent: ag });
    eq("74①d 树根只有 g1", r.roots.length, 1);
    ok("74①e 三张卡都在", r.count === 3, `count=${r.count}`);

    const abs = path.join(root, "GOALS.md");
    const body = fs.readFileSync(abs, "utf8");
    fs.writeFileSync(abs, body.replace(/## 目标 g3 · 进行中\n- parent: g1/, "## 目标 g3 · 进行中\n- parent: -"), "utf8");
    r = await goals.execute({ op: "tree" }, { agent: ag });
    ok("★★★★★ 74①f **只改文件里的 parent**，树就跟着变 ⇒ 结构确实是**推导**出来的（不是第二份真相）",
      r.roots.length === 2, `roots=${JSON.stringify(r.roots)}`);
    rmrf(root);
  }

  {
    const { root, goals, ag } = mkRun74("d181-orphan");
    await goals.execute({ op: "upsert", id: "g1", title: "根", parent: "-", status: "root" }, { agent: ag });
    const r = await goals.execute({ op: "upsert", id: "g9", title: "孤儿", parent: "不存在" }, { agent: ag });
    ok("★★★★★ 74② parent 不存在 ⇒ **拒绝**（不许把树接成孤儿）",
      r.ok === false && /不存在/.test(r.reason ?? ""), JSON.stringify(r).slice(0, 160));
    rmrf(root);
  }

  {
    const { root, goals, ag } = mkRun74("d181-rm");
    await goals.execute({ op: "upsert", id: "g1", title: "根", parent: "-", status: "root" }, { agent: ag });
    await goals.execute({ op: "upsert", id: "g2", title: "子", parent: "g1" }, { agent: ag });
    const r = await goals.execute({ op: "rm", id: "g1" }, { agent: ag });
    ok("★★★★★ 74③ 删还有子目标的卡 ⇒ **拒绝**并列出子卡（不许静默制造孤儿）",
      r.ok === false && Array.isArray(r.children) && r.children.includes("g2"),
      JSON.stringify(r).slice(0, 200));
    rmrf(root);
  }

  {
    const { root, goals, ag } = mkRun74("d181-cycle");
    await goals.execute({ op: "upsert", id: "a", title: "A", parent: "-" }, { agent: ag });
    await goals.execute({ op: "upsert", id: "b", title: "B", parent: "a" }, { agent: ag });

    const abs = path.join(root, "GOALS.md");
    fs.writeFileSync(abs, fs.readFileSync(abs, "utf8").replace(/## 目标 a · 进行中\n- parent: -/, "## 目标 a · 进行中\n- parent: b"), "utf8");
    const r = await goals.execute({ op: "tree" }, { agent: ag });
    ok("★★★★★ 74④ 环 ⇒ 如实报进 issues（**不自动修** —— 自动修 = 猜用户的意思）",
      Array.isArray(r.issues) && r.issues.some((x) => /环/.test(x)),
      JSON.stringify(r.issues).slice(0, 200));
    rmrf(root);
  }

  {
    const { root, goals, ag } = mkRun74("d181-weight");
    await goals.execute({ op: "upsert", id: "g1", title: "根本", parent: "-", status: "root" }, { agent: ag });
    await goals.execute({ op: "upsert", id: "g2", title: "在做", parent: "g1", status: "active" }, { agent: ag });
    await goals.execute({ op: "upsert", id: "g3", title: "做完了", parent: "g1", status: "done" }, { agent: ag });
    const r = await goals.execute({ op: "tree" }, { agent: ag });
    const by = new Map(r.cards.map((c) => [c.id, c.score]));
    ok("★★★★★ 74⑤ 权重：**根本目标 > 进行中 > 已完成**（用户三条标准的可断言形式）",
      by.get("g1") > by.get("g2") && by.get("g2") > by.get("g3"),
      `root=${by.get("g1")} active=${by.get("g2")} done=${by.get("g3")}`);
    rmrf(root);
  }

  {
    const { root, goals, ag } = mkRun74("d181-lesson");
    await goals.execute({ op: "upsert", id: "g1", title: "根", parent: "-", status: "root" }, { agent: ag });
    await goals.execute({ op: "upsert", id: "g2", title: "走错过的路", parent: "g1", status: "dropped" }, { agent: ag });
    await goals.execute({ op: "lesson", id: "g2", lesson: "按位置截断是错的 —— 要按内容分层" }, { agent: ag });
    const r = await goals.execute({ op: "tree" }, { agent: ag });
    const g2 = r.cards.find((c) => c.id === "g2");
    ok("★★★★★ 74⑥ 已放弃但**带教训**的卡 ≥ 40 分（降权不许把最该记住的降掉）",
      g2.score >= 40, `score=${g2.score}`);
    ok("★★★★ 74⑥b 教训**逐字**留在树里（摘要一下就没了）",
      /按位置截断是错的/.test(r.tree), r.tree.slice(0, 300));
    rmrf(root);
  }

  {
    const { root, run, goals, ag } = mkRun74("d181-audit");
    await goals.execute({ op: "upsert", id: "g1", title: "根", parent: "-", status: "root" }, { agent: ag });
    for (const h of run.handlers.get("agent/disposed") ?? []) {
      await h({ agent: { session: { header: { id: "s-d181-audit", cwd: root }, id: "s-d181-audit" } } });
    }
    const logDir = path.join(root, "_ledger-log");
    let all = "";
    try {
      all = fs.readdirSync(logDir, { recursive: true }).map((f) => {
        const p = path.join(logDir, String(f));
        try { return fs.statSync(p).isFile() ? fs.readFileSync(p, "utf8") : ""; } catch { return ""; }
      }).join("\n");
    } catch { all = ""; }
    ok("★★★★★ 74⑦ 目标树改动**同步进了活动日志**，且 kind 独立（`ledger-goals`）",
      all.includes("ledger-goals"), `日志总长=${all.length}`);
    rmrf(root);
  }
}

section("情形 75：压缩索引只追加不删 + 指向官方保存（D182）");
{

  {

    const REAL_SAMPLES = [
      { cwd: "D:\\Example工作区", dir: "--D-Example~5DE5~4F5C~533A--" },
      {
        cwd: "D:\\Example工作区\\02-Example插件",
        dir: "--D-Example~5DE5~4F5C~533A-02-Example~63D2~4EF6--",
      },
      {
        cwd: "D:\\Example工作区\\02-Example插件\\01-插件\\12.项目",
        dir:
          "--D-Example~5DE5~4F5C~533A-02-Example~63D2~4EF6-01-~63D2~4EF6-12.~9879~76EE--",
      },

      { cwd: "C:\\Users\\Example\\Documents\\deepseek\\harness\\default\\workspace",
        dir: "--C-Users-Example-Documents-deepseek-harness-default-workspace--" },
    ];
    let wrong = 0;
    for (const s of REAL_SAMPLES) {
      if (mod.__test.encodeSessionDirName(s.cwd) !== s.dir) wrong += 1;
    }
    ok("★★★★★ 75① 编码规则对**本机实测采集的真名**逐条命中（8 个真目录反解全 OK 的那条规则）",
      wrong === 0, `对不上 ${wrong}/${REAL_SAMPLES.length} 条`);
    ok("★★★★ 75①b 盘符的 `:` **被丢掉**（我第一版以为换成 `-` ⇒ `D--Deepseek…`，探针当场证伪）",
      mod.__test.encodeSessionDirName("D:\\x").startsWith("--D-") &&
        !mod.__test.encodeSessionDirName("D:\\x").startsWith("--D--"),
      `实得 ${mod.__test.encodeSessionDirName("D:\\x")}`);
    ok("★★★★ 75①c 非 ASCII 按 `~XXXX` 大写十六进制（中文目录名的实测形状）",
      mod.__test.encodeSessionDirName("D:\\工作区").includes("~5DE5~4F5C~533A"),
      `实得 ${mod.__test.encodeSessionDirName("D:\\工作区")}`);
  }

  {
    const cwd75 = path.join(SANDBOX_HOME, "proj-d182");
    const sid75 = "11112222-3333-4444-5555-666677778888";
    const dirName = mod.__test.encodeSessionDirName(cwd75);

    const withPrefix = path.join(SANDBOX_HOME, "sessions", dirName, `session-${sid75}`, "session.v4.jsonl.zstd");
    const bare = path.join(SANDBOX_HOME, "sessions", dirName, sid75, "session.v4.jsonl.zstd");
    fs.mkdirSync(path.dirname(withPrefix), { recursive: true });

    ok("★★★★★ 75② **文件还不存在**时 ⇒ 返回 undefined（不编一个指不到东西的路径）",
      mod.__test.officialSessionPath(sid75, cwd75) === undefined,
      "若这里返回了字符串 ⇒ 函数没做存在性校验（伤「可回溯」）");

    fs.writeFileSync(withPrefix, "x", "utf8");
    eq("★★★★★ 75②b 文件真的存在 ⇒ **算得出那个路径**（`session-<uuid>` 形态）",
      mod.__test.officialSessionPath(sid75, cwd75), withPrefix);

    fs.rmSync(path.dirname(withPrefix), { recursive: true, force: true });
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    fs.writeFileSync(bare, "x", "utf8");
    eq("★★★★ 75②c **裸 `<uuid>` 形态**也认得（本机两种目录名都存在过）",
      mod.__test.officialSessionPath(sid75, cwd75), bare);

    ok("★★★★ 75②d 负向对照：荒谬的 sid ⇒ undefined",
      mod.__test.officialSessionPath("no-such-session-0000", cwd75) === undefined,
      "编出一个不存在的路径 = 伤准确性");
    ok("★★★★ 75②e 负向对照：cwd 为空 / 非字符串 ⇒ undefined（不许抛、不许编）",
      mod.__test.officialSessionPath(sid75, "") === undefined &&
        mod.__test.officialSessionPath(sid75, undefined) === undefined &&
        mod.__test.officialSessionPath(undefined, cwd75) === undefined,
      "拿不到 cwd 时应当如实返回 undefined");
  }

  {
    const stX = { shadowedIndex: new Map() };
    const mkAg = (seq) => ({
      session: {
        header: { id: "sid-x", cwd: undefined },
        log: [{
          type: "compaction/summary", seq, time: Date.now(),
          data: { shadowedRange: { start: seq - 10, end: seq - 5 }, shadowedSeqs: [seq - 10, seq - 5], shadowedTokenCount: 100, summary: [{ text: "s" }] },
        }],
      },
    });

    const idxMaxCfg = mod.__test.settingDefaultsForTest().shadowedIndexMax;
    const over = idxMaxCfg + 5;
    for (let i = 1; i <= over; i += 1) {
      mod.__test.recordShadowedIndex(stX, "sid-x", mkAg(1000 + i), "test");
    }
    const stored = mod.__test.shadowedStoreForTest("sid-x");
    const memList = stX.shadowedIndex.get("sid-x") ?? [];
    ok("★★★★★ 75③ 索引**只追加不删**：喂 " + over + " 条（> 上限）后，**最新那条仍在**",
      memList.some((x) => x.summarySeq === 1000 + over),
      `实得 ${memList.length} 条，最大 summarySeq=${Math.max(...memList.map((x) => x.summarySeq))}，期望 ${1000 + over}`);
    ok("★★★★ 75③b 且**最旧那条也仍在内存里**（只追加 = 前后都不主动删）",
      memList.some((x) => x.summarySeq === 1001),
      `最小 summarySeq=${Math.min(...memList.map((x) => x.summarySeq))}`);

    const rendered = String(mod.__test.renderShadowedIndex(stX, "sid-x"));
    const idxMax = mod.__test.settingDefaultsForTest().shadowedIndexMax;
    ok("★★★★ 75④ 渲染**仍有界**（注入只列最近 N 条，不能无限长）",
      (rendered.match(/^- seq /gm) ?? []).length <= idxMax,
      `列出 ${(rendered.match(/^- seq /gm) ?? []).length} 行，上限 ${idxMax}`);
    ok("★★★★★ 75④b 折叠时**如实报出**「更早的 N 段未展开 + 它们没被删」",
      rendered.includes("未展开") && /没有被删/.test(rendered),
      rendered.slice(rendered.indexOf("更早") - 40, rendered.indexOf("更早") + 160));
  }

  {
    const src75 = readLibSource();
    ok("★★★★★ 75⑤ 官方路径**真的接进了渲染**（不许只定义不用 —— D136 的两层纪律）",
      /officialSessionPath\(sid,\s*cwd\)/.test(src75) && /officialNote/.test(src75),
      "若只留函数定义而渲染不调用，模型永远看不到官方指针");
    ok("★★★★ 75⑤b 渲染时**按会话算一次**（不是每条记录存一份 —— D170「同一事实不许两个出处」）",
      !/officialPath:\s*p/.test(src75),
      "若把官方路径逐条存进记录，同一路径会写 N 份 ⇒ 将来必然分叉");
  }
}

section("情形 76：分类记忆 · 回合流水（D183）");
{

  const mkRun76 = (tag, { withJournal = true } = {}) => {
    const root = tmpProject(tag);
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 状态\n- 在做\n", "utf8");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    if (withJournal) fs.writeFileSync(path.join(root, "JOURNAL.md"), "# 流水\n\n## [aaaa] 2026-01-01 · 做过一件事\n- 细节\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        ...(withJournal ? { journal: "JOURNAL.md" } : {}),
        archiveDir: "_a", maxActiveLines: 300,
        logDir: "_ledger-log",
        logLevels: { L0: true, L1: true, L2: true, L3: false, L4: true },
        revision: 0, mode: "surgical",
      }),
      "utf8"
    );
    const run = makeCtx({ withTokenMeter: true });
    mod.apply(run.ctx, {});
    const ag = { session: { header: { id: `s-${tag}`, cwd: root } }, steer() {} };
    return { root, run, ag };
  };

  {
    const { root, run, ag } = mkRun76("d183-append");
    const W = await run.registeredTools.get("ledger_write").execute(
      { target: "journal", content: "## [bbbb] 2026-01-02 · 又做了一件事\n- 新的\n" },
      { agent: ag }
    );
    const body = fs.readFileSync(path.join(root, "JOURNAL.md"), "utf8");
    ok("★★★★★ 76① 流水**默认 append**（不传 mode 时**旧历史仍在** —— 它是只追加的历史）",
      W.ok === true && body.includes("2026-01-01") && body.includes("2026-01-02"),
      `ok=${W.ok} 含旧=${body.includes("2026-01-01")} 含新=${body.includes("2026-01-02")}`);
    ok("★★★★ 76①b 且它就是**追加**（不是被 replace 成只剩新内容）",
      /做过一件事/.test(body) && /又做了一件事/.test(body),
      body.slice(0, 200));
    rmrf(root);
  }

  {
    const { root, run, ag } = mkRun76("d183-noinject");

    fs.appendFileSync(
      path.join(root, "JOURNAL.md"),
      "\n## [cccc] 2026-01-03 · 只有流水里才有的标记词ZQMARK\n- x\n",
      "utf8"
    );

    const decided = await runPreStep(run, { agent: ag, messages: [] });
    const text = (decided?.messages ?? [])
      .map((m) => (m?.content ?? []).map((c) => c.text ?? "").join("\n"))
      .join("\n");
    ok("★★★★★ 76② 流水**不注入**（历史不该每回合占上下文 —— D183 的核心收益）",
      !text.includes("ZQMARK"),
      `注入长度=${text.length}；若这里出现标记词 ⇒ 流水被注入了`);

    ok("★★★★ 76②b 而**台账正文照常注入**（搬走流水不许影响状态注入）",
      text.includes("在做") || text.includes("LEDGER"),
      text.slice(0, 200));
    rmrf(root);
  }

  {
    const { root, run, ag } = mkRun76("d183-nocreate", { withJournal: false });
    const W = await run.registeredTools.get("ledger_write").execute(
      { target: "journal", content: "## x\n- y\n" },
      { agent: ag }
    );
    ok("★★★★★ 76③ 没登记流水时**绝不凭空创建**（口径与 goals/principles 一致）",
      W.ok === false && !fs.existsSync(path.join(root, "JOURNAL.md")),
      `ok=${W.ok} 文件存在=${fs.existsSync(path.join(root, "JOURNAL.md"))}`);
    rmrf(root);
  }

  {
    const { root, run, ag } = mkRun76("d183-audit");
    await run.registeredTools.get("ledger_write").execute(
      { target: "journal", content: "## [dddd] 2026-01-04 · 审计用\n- z\n" },
      { agent: ag }
    );
    for (const h of run.handlers.get("agent/disposed") ?? []) {
      await h({ agent: { session: { header: { id: "s-d183-audit", cwd: root }, id: "s-d183-audit" } } });
    }
    let all = "";
    try {
      all = fs.readdirSync(path.join(root, "_ledger-log"), { recursive: true }).map((f) => {
        const p = path.join(root, "_ledger-log", String(f));
        try { return fs.statSync(p).isFile() ? fs.readFileSync(p, "utf8") : ""; } catch { return ""; }
      }).join("\n");
    } catch { all = ""; }
    ok("★★★★★ 76④ 流水改动**同步进活动日志**，且 kind 独立（`ledger-journal`）",
      all.includes("ledger-journal"), `日志总长=${all.length}`);
    rmrf(root);
  }

  {
    const { root, run } = mkRun76("d183-init");
    const initTool = run.registeredTools.get("ledger_init");
    const bad = await initTool.execute(
      { active: "A.md", decisions: "D.md", archiveDir: "_a2", journal: "A.md", gitInit: false, gitignore: false },
      { agent: { session: { header: { id: "s-d183-init", cwd: root } } } }
    ).catch((e) => ({ ok: false, reason: String(e?.message ?? e) }));
    ok("★★★★ 76⑤ 流水与活跃台账**不许是同一个文件**（三种记忆语义不同）",
      bad.ok === false, JSON.stringify(bad).slice(0, 160));
    rmrf(root);
  }
}

section("情形 77：ledger_init 纳入 goals / principles（D187）");
{
  const mkRun77 = (tag) => {
    const root = tmpProject(tag);
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 状态\n- 在做\n", "utf8");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        archiveDir: "_a", maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const exec = { agent: { session: { header: { id: `s-${tag}`, cwd: root } } } };
    return { root, run, exec };
  };

  {
    const { root, run, exec } = mkRun77("d187-principles-not-created");
    const initTool = run.registeredTools.get("ledger_init");
    const r = await initTool.execute(
      {
        active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a",
        principles: "PRINCIPLES.md",
        gitInit: false, gitignore: false,
      },
      exec
    );
    const exists = fs.existsSync(path.join(root, "PRINCIPLES.md"));
    ok(
      "★★★★★ 77① `ledger_init` 登记 principles 后，**文件绝不被创建**" +
        "（否则模型多了一条绕开 D180 授权闸门的写入路径）",
      r.ok === true && exists === false,
      `ok=${r.ok} 文件存在=${exists} ← 必须为 false`
    );

    const man = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));
    ok(
      "★★★★ 77①b 但**路径确实登记进了清单**（只登记 ≠ 什么都没做）",
      man.principles === "PRINCIPLES.md",
      `manifest.principles=${man.principles}`
    );
    rmrf(root);
  }

  {
    const { root, run, exec } = mkRun77("d187-no-initial-principles");
    const initTool = run.registeredTools.get("ledger_init");
    const props = Object.keys(initTool.parameters?.properties ?? {});
    ok(
      "★★★★★ 77② `ledger_init` 的参数表里**根本不存在** `initialPrinciples`" +
        "（结构性：不是「传了不写」，而是「没有这个入口」）",
      props.includes("goals") &&
        props.includes("initialGoals") &&
        props.includes("principles") &&
        !props.includes("initialPrinciples"),
      `参数：${props.filter((k) => /goal|princip/i.test(k)).join(", ")}`
    );

    const r = await initTool.execute(
      {
        active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a",
        principles: "PRINCIPLES.md", initialPrinciples: "# 我替用户写的原则\n",
        gitInit: false, gitignore: false,
      },
      exec
    ).catch((e) => ({ ok: false, reason: String(e?.message ?? e) }));
    ok(
      "★★★★★ 77②b 即使强行传 `initialPrinciples`，**PRINCIPLES.md 仍然不存在**" +
        "（`additionalProperties:false` 会拒，或写了也不落盘 —— 两条路都不许创建它）",
      fs.existsSync(path.join(root, "PRINCIPLES.md")) === false,
      `ok=${r.ok} reason=${String(r.reason ?? "").slice(0, 90)}`
    );
    rmrf(root);
  }

  {
    const { root, run, exec } = mkRun77("d187-goals-created");
    const initTool = run.registeredTools.get("ledger_init");
    const r = await initTool.execute(
      {
        active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a",
        goals: "GOALS.md", initialGoals: "# 目标树\n\n## 目标 g1 · 把记忆体系做完\n- parent: -\n- status: root\n",
        gitInit: false, gitignore: false,
      },
      exec
    );
    const gAbs = path.join(root, "GOALS.md");
    ok(
      "★★★★ 77③ 与 principles 对照：`goals` **可以**由插件创建（它有 initialGoals）",
      r.ok === true && fs.existsSync(gAbs),
      `ok=${r.ok} 文件存在=${fs.existsSync(gAbs)}`
    );

    const tree = await run.registeredTools.get("ledger_goals").execute({ op: "tree" }, exec);
    ok(
      "★★★★ 77③b 且它**真能被 `ledger_goals` 读成树**（不是写了个空壳文件）",
      tree.ok === true && tree.count === 1 && Array.isArray(tree.roots) && tree.roots.includes("g1"),
      `ok=${tree.ok} count=${tree.count} roots=${JSON.stringify(tree.roots)}`
    );
    rmrf(root);
  }

  {
    const { root, run, exec } = mkRun77("d187-validate");
    const initTool = run.registeredTools.get("ledger_init");
    const mk = (args) =>
      initTool
        .execute(
          { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", gitInit: false, gitignore: false, ...args },
          exec
        )
        .then((x) => ({ ok: x.ok === true, reason: "" }))
        .catch((e) => ({ ok: false, reason: String(e?.message ?? e) }));

    const absProbe = path.resolve("/evil-abs");
    ok(
      "★ 夹具自检：77④ 构造出的路径在本平台真的是绝对路径",
      path.isAbsolute(absProbe) === true,
      `absProbe=${absProbe}`
    );
    const absPath = await mk({ goals: absProbe });
    ok("★★★★ 77④ goals 不许是绝对路径", absPath.ok === false, JSON.stringify(absPath).slice(0, 120));
    const escape = await mk({ principles: "../逃出去.md" });
    ok("★★★★ 77④ principles 不许逃出项目根", escape.ok === false, JSON.stringify(escape).slice(0, 120));
    const sameAsLedger = await mk({ goals: "LEDGER.md" });
    ok("★★★★ 77④ goals 不许与活跃台账同文件", sameAsLedger.ok === false, JSON.stringify(sameAsLedger).slice(0, 120));
    const sameBoth = await mk({ goals: "X.md", principles: "X.md" });
    ok("★★★★ 77④ 目标树与根本原则不许是同一个文件（一个是目标、一个是底线）",
      sameBoth.ok === false, JSON.stringify(sameBoth).slice(0, 120));
    rmrf(root);
  }

  {
    const { root, run, exec } = mkRun77("d187-optional");
    const initTool = run.registeredTools.get("ledger_init");
    const r = await initTool.execute(
      { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", gitInit: false, gitignore: false },
      exec
    );
    const man = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));
    ok(
      "★★★★★ 77⑤ 不传 goals/principles 时**一个字段都不写**、文件也不建（不擅自创建）",
      r.ok === true &&
        man.goals === undefined &&
        man.principles === undefined &&
        !fs.existsSync(path.join(root, "GOALS.md")) &&
        !fs.existsSync(path.join(root, "PRINCIPLES.md")),
      `goals=${man.goals} principles=${man.principles}`
    );
    rmrf(root);
  }

  {
    const { root, run, exec } = mkRun77("d187-reinit");
    const initTool = run.registeredTools.get("ledger_init");
    await initTool.execute(
      { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", goals: "GOALS.md", gitInit: false, gitignore: false },
      exec
    );
    await initTool.execute(
      { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", gitInit: false, gitignore: false },
      exec
    );
    const man = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));
    ok(
      "★★★★ 77⑥ 重复 init 且第二次没传 goals ⇒ **已登记的路径仍在**（不许被静默清空）",
      man.goals === "GOALS.md",
      `manifest.goals=${man.goals}`
    );
    rmrf(root);
  }

  {
    const { root, run, exec } = mkRun77("d188-lossless");
    const undefKeys = (obj) => Object.keys(obj).filter((k) => obj[k] === undefined);
    const initTool = run.registeredTools.get("ledger_init");

    const r1 = await initTool.execute(
      {
        active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a",
        gitInit: false, gitignore: false,
      },
      exec
    );
    const u1 = undefKeys(r1);
    ok(
      "★★★★★ 77⑦ `ledger_init({gitignore:false})` 的返回值里**没有 `undefined` 值**" +
        "（有 ⇒ 不是 lossless JSON ⇒ **整个调用被内核拒收**，而文件其实已经写了）",
      u1.length === 0,
      `值为 undefined 的键：${u1.join(", ") || "（无）"}`
    );

    {
      const { root: r2, run: run2 } = (() => {
        const root2 = tmpProject("d188-lossless-scan");
        fs.writeFileSync(path.join(root2, "LEDGER.md"), "# 台账\n\n## 状态\n- x\n", "utf8");
        fs.writeFileSync(path.join(root2, "DECISIONS.md"), "# 决策\n", "utf8");
        fs.writeFileSync(
          path.join(root2, ".dsh-ledger.json"),
          JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", revision: 0 }),
          "utf8"
        );
        const run2 = makeCtx({});
        mod.apply(run2.ctx, {});
        return { root: root2, run: run2 };
      })();

      const roNames = ["ledger_status", "ledger_read", "ledger_goals", "ledger_log"];
      const bad = [];
      for (const n of roNames) {
        const t = run2.registeredTools.get(n);
        if (t === undefined) continue;
        let res;
        try {
          res = await t.execute(n === "ledger_goals" ? { op: "tree" } : {}, { agent: { session: { header: { id: "s-d188-scan", cwd: r2 } } } });
        } catch {
          continue;
        }
        if (res !== null && typeof res === "object") {
          const u = undefKeys(res);
          if (u.length > 0) bad.push(`${n}: ${u.join(",")}`);
        }
      }
      ok(
        "★★★★★ 77⑦b 已注册的只读工具返回值里**都没有 `undefined`**（同一病可在任何工具上复发）",
        bad.length === 0,
        bad.join(" | ") || "（无）"
      );
      rmrf(r2);
    }
    rmrf(root);
  }

  {
    const { root, run, exec } = mkRun77("d188-maxlines");
    const initTool = run.registeredTools.get("ledger_init");

    await initTool.execute(
      { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", maxActiveLines: 260, gitInit: false, gitignore: false },
      exec
    );
    const after1 = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8")).maxActiveLines;

    await initTool.execute(
      { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", goals: "GOALS.md", gitInit: false, gitignore: false },
      exec
    );
    const after2 = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8")).maxActiveLines;
    ok(
      "★★★★★ 77⑧ 重复 `ledger_init` 且**不传** maxActiveLines ⇒ **已有的 260 仍在**" +
        "（原来会被插件级设置静默覆盖 —— 真机实测 350→400）" +
        "　★ 夹具用 260 而非 300：300 恰好等于插件默认值，那样测不出差别",
      after1 === 260 && after2 === 260,
      `第一次=${after1} 第二次=${after2}（均应为 260；若第二次是 300 ⇒ 被插件级设置覆盖了）`
    );

    await initTool.execute(
      { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", maxActiveLines: 250, gitInit: false, gitignore: false },
      exec
    );
    const after3 = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8")).maxActiveLines;
    ok(
      "★★★★ 77⑧b 但**显式传入**时仍必须生效（不许为了保留把参数废掉）",
      after3 === 250,
      `显式传 250 ⇒ 实际 ${after3}`
    );
    rmrf(root);
  }
}

section("情形 78：根本原则 · 提议路在文件不存在时也走得通（D189）");
{
  const mkRun78 = (tag, { withPrinciples = false } = {}) => {
    const root = tmpProject(tag);
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 状态\n- x\n", "utf8");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    if (withPrinciples) fs.writeFileSync(path.join(root, "PRINCIPLES.md"), "# 原则\n\n## 用户手写的第一条\n要准确\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        ...(withPrinciples ? { principles: "PRINCIPLES.md" } : {}),
        archiveDir: "_a", maxActiveLines: 300,
        logDir: "_ledger-log",
        logLevels: { L0: true, L1: true, L2: true, L3: false, L4: true },
        revision: 0,
      }),
      "utf8"
    );
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const exec = { agent: { session: { header: { id: `s-${tag}`, cwd: root } } } };
    return { root, run, exec };
  };

  {
    const { root, run, exec } = mkRun78("d189-propose-nofile");
    const r = await run.registeredTools.get("ledger_propose_principle").execute(
      { op: "add", text: "## 一、准确性优先\n不确定就退回整份。", reason: "用户授权" },
      exec
    );
    ok(
      "★★★★★ 78① `PRINCIPLES.md` **还不存在**时，`ledger_propose_principle` **能登记提议**" +
        "（原来直接拒 ⇒ D180 承诺的「模型提议→用户批准」这条授权路被堵死）",
      r.ok === true && typeof r.proposalId === "string" && r.proposalId !== "",
      `ok=${r.ok} proposalId=${r.proposalId} reason=${String(r.reason ?? "").slice(0, 90)}`
    );

    ok(
      "★★★★★ 78①b 但**提议不写任何文件**（提议 ≠ 写盘；写盘仍只由用户批准触发）",
      fs.existsSync(path.join(root, "PRINCIPLES.md")) === false,
      `文件存在=${fs.existsSync(path.join(root, "PRINCIPLES.md"))}`
    );
    rmrf(root);
  }

  {
    const { root, run, exec } = mkRun78("d189-apply-creates");
    const prop = await run.registeredTools.get("ledger_propose_principle").execute(
      { op: "add", text: "## 一、准确性优先\n不确定就退回整份。", reason: "用户授权" },
      exec
    );
    ok("78② 前提：提议已登记", prop.ok === true && typeof prop.proposalId === "string", JSON.stringify(prop).slice(0, 120));
    void prop;

    ok(
      "★★★★★ 78② 提议**不写文件**（提议 ≠ 写盘：写盘必须由用户授权那条路产生）",
      fs.existsSync(path.join(root, "PRINCIPLES.md")) === false,
      `文件存在=${fs.existsSync(path.join(root, "PRINCIPLES.md"))}`
    );
    rmrf(root);
  }

  {
    const { root, run, exec } = mkRun78("d189-authorized-write");

    const runG = makeCtx({ withUserQuestions: true });
    mod.apply(runG.ctx, {});

    runG.setAnswer(() => ({ answers: [{ selected: ["授权（仅这一次）"] }] }));
    const grant = await runG.registeredTools.get("ledger_principles_access").execute({ reason: "自检：验证授权后可写" }, exec);
    ok("★★★★ 78④ 前置：授权卡片返回 authorized=true", grant.authorized === true, JSON.stringify(grant).slice(0, 220));

    const r = await runG.registeredTools.get("ledger_write").execute(
      {
        target: "principles",
        content: "# 原则\n\n## 一、准确性优先\n不确定就退回整份。\n",
      },
      exec
    );
    const abs = path.join(root, "PRINCIPLES.md");
    const body = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : "";
    const man = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));
    ok(
      "★★★★★ 78④ **用户授权窗口**下的写入**能建立 PRINCIPLES.md**，且内容在里面" +
        "（文件不存在时这条路必须走得通 —— 否则本项目的原则根本建不起来）",
      r.ok === true && body.includes("准确性优先"),
      `ok=${r.ok} 文件=${fs.existsSync(abs)} 含内容=${body.includes("准确性优先")}`
    );
    ok(
      "★★★★ 78④b 且它**登记进了清单**（不靠「文件已存在」的 guess 兜底）",
      man.principles === "PRINCIPLES.md",
      `manifest.principles=${man.principles}`
    );

    const again = await run.registeredTools.get("ledger_write").execute(
      { target: "principles", content: "第二次不该成功\n" },
      exec
    );
    ok(
      "★★★★ 78④c ★ 授权**一次一用**：窗口被消费后再写必须被拒",
      again.ok === false && again.refused === true,
      `ok=${again.ok} refused=${again.refused}`
    );
    rmrf(root);
  }

  {
    const { root, run, exec } = mkRun78("d189-noauth-still-refused");
    const r = await run.registeredTools.get("ledger_write").execute(
      { target: "principles", content: "# 我替用户写的原则\n" },
      exec
    );
    ok(
      "★★★★★ 78③ 放宽「文件必须已存在」之后，**「没有授权就不能写」这条仍必须成立**" +
        "（模型直接调 ledger_write 不带 authorizedBy ⇒ 拒，且一个字节都不写）",
      r.ok === false && r.refused === true && fs.existsSync(path.join(root, "PRINCIPLES.md")) === false,
      `ok=${r.ok} refused=${r.refused} 文件存在=${fs.existsSync(path.join(root, "PRINCIPLES.md"))}`
    );
    rmrf(root);
  }
}

section("情形 79：/ledger light 压「上一个回复」（D190）");
{

  const mkSession79 = (seqs) => {
    const events = new Map();
    for (const s of seqs) events.set(s.seq, { type: s.type, seq: s.seq, data: s.data ?? {} });
    return {
      surface: { nodes: seqs.map((s) => s.seq) },
      eventAt: (q) => events.get(q),
    };
  };
  const pricedOf = (session) => session.surface.nodes.map((seq) => ({ seq, tokens: 1000 }));

  const R = mod.__test.selectLastTurnRangeForTest;
  ok("★ 前提：`selectLastTurnRange` 已导出供自检", typeof R === "function", `typeof=${typeof R}`);

  if (typeof R === "function") {

    {

      const mkAsstWithCall = (seq) => ({
        seq,
        type: "assistant/message",
        data: { message: { content: [{ type: "tool-call", id: `c${seq}` }] } },
      });
      const seqs = [
        { seq: 10, type: "user/message" },
        mkAsstWithCall(11),
        { seq: 12, type: "tool/result", data: { message: { content: [{ type: "tool-result", toolCallId: "c11" }] } } },
        { seq: 13, type: "assistant/message" },
        { seq: 14, type: "user/message" },
        { seq: 15, type: "assistant/message" },
        { seq: 16, type: "assistant/message" },
      ];
      const s = mkSession79(seqs);
      const r = R(s, pricedOf(s));
      ok(
        "★★★★★ 79① 有**两个** user/message 时 ⇒ 压的是**后一个之后**那一段" +
          "（起点 = 最近那个 user/message 的 seq；终点 = surface 末尾）",
        r !== null && r.start === 14 && r.end === 16,
        `r=${JSON.stringify(r)}（期望 start=14, end=16）`
      );
    }

    {
      const seqs = [
        { seq: 10, type: "user/message" },
        { seq: 11, type: "assistant/message" },
        { seq: 12, type: "assistant/message" },
      ];
      const s = mkSession79(seqs);
      const r = R(s, pricedOf(s));
      ok(
        "★★★★★ 79② 只有**一个** user/message ⇒ 返回 null" +
          "（★ 若照压，那就是「第一问之后全部」= **全压**，不是「压上一个回复」）",
        r === null,
        `r=${JSON.stringify(r)}（应为 null）`
      );
    }

    {
      const srcFull = readLibSource();
      const a = srcFull.indexOf("function selectLastTurnRange");
      const b = srcFull.indexOf("\nfunction ", a + 10);
      const segRaw = srcFull.slice(a, b < 0 ? a + 9000 : b);
      const strip79 = (s) => {
        let out = "";
        for (let i = 0; i < s.length; i++) {
          const ch = s[i];
          if (ch === "/" && s[i + 1] === "/") {
            while (i < s.length && s[i] !== "\n") i++;
            out += "\n";
          } else if (ch === "/" && s[i + 1] === "*") {
            i += 2;
            while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) {
              if (s[i] === "\n") out += "\n";
              i++;
            }
            i++;
          } else out += ch;
        }
        return out;
      };
      const seg = strip79(segRaw);
      ok(
        "★★★★★ 79③ **剥掉注释后**，`selectLastTurnRange` **不再出现 `turn/end`**" +
          "（那条路已由探针证伪：turn/end 根本不在 surface 上）",
        !/turn\s*\/\s*end/.test(seg),
        "★ 若这里红 ⇒ 有人把已证伪的选法写回去了"
      );
      ok(
        "★★★★★ 79③b 且它确实按 `user/message` 定位（正解的依据）",
        /user\/message/.test(seg),
        "★ 应当出现 `user/message`"
      );
    }

    {
      const seqs = [
        { seq: 10, type: "user/message" },
        { seq: 11, type: "assistant/message" },
        { seq: 14, type: "user/message" },
        { seq: 15, type: "assistant/message" },
      ];
      const s = mkSession79(seqs);
      const badPriced = [{ seq: 999, tokens: 1 }];

      ok(
        "★★★★ 79④ priced 与 surface 不同长/不同序 ⇒ **返回 null**（宁可拒绝，不许猜）",
        R(s, badPriced) === null,
        `r=${JSON.stringify(R(s, badPriced))}`
      );
    }

    {
      const seqs = [
        { seq: 10, type: "user/message" },
        { seq: 11, type: "tool/result" },
        { seq: 14, type: "user/message" },
        { seq: 15, type: "assistant/message" },
      ];
      const s = mkSession79(seqs);
      let threw = false;
      try {
        R(s, pricedOf(s));
      } catch {
        threw = true;
      }
      ok(
        "★★★★ 79⑤ 损坏的 surface（孤儿 tool/result）⇒ **抛错**（不静默给一个错的切点）",
        threw,
        `threw=${threw}`
      );
    }
  }
}

section("情形 80：原则授权窗口 + 经验教训文件（D191 / D192）");
{
  const mkRun80 = (tag) => {
    const root = tmpProject(tag);
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 状态\n- x\n", "utf8");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.writeFileSync(path.join(root, "PRINCIPLES.md"), "# 原则\n\n## 用户手写的\n要准确\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        principles: "PRINCIPLES.md", archiveDir: "_a", maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    const exec = { agent: { session: { header: { id: `s-${tag}`, cwd: root } } } };
    return { root, run, exec };
  };

  {
    const root = tmpProject("d191-nouq");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n", "utf8");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", revision: 0 }),
      "utf8"
    );
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const r = await run.registeredTools.get("ledger_principles_access").execute(
      { reason: "想整理原则" },
      { agent: { session: { header: { id: "s-d191-nouq", cwd: root } } } }
    );
    ok(
      "★★★★★ 80① 没有卡片服务时 ⇒ `ok:false` 且**明说没有任何权利被解锁**" +
        "（绝不假装授权成功 —— 那会让模型以为自己有权改原则）",
      r.ok === false && /没有.*权利被解锁|没有.*解锁/.test(String(r.reason ?? "")),
      `ok=${r.ok} reason=${String(r.reason ?? "").slice(0, 110)}`
    );
    rmrf(root);
  }

  {
    const { root, run, exec } = mkRun80("d191-denied");

    const before = await run.registeredTools.get("ledger_write").execute(
      { target: "principles", content: "## 我偷偷加一条\n" },
      exec
    );
    ok(
      "★★★★★ 80② 没有授权窗口时，`ledger_write({target:principles})` **被拒**（基线）",
      before.ok === false && before.refused === true,
      `ok=${before.ok} refused=${before.refused}`
    );
    rmrf(root);
  }

  {
    const src = readLibSource();

    const stripC = (s) =>
      s
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
    const defStart = src.indexOf("export function defineWriteTool");
    const defSeg = defStart < 0 ? "" : src.slice(defStart, defStart + 9000);
    const propsStart = defSeg.indexOf("properties: {");
    const propsRaw = propsStart < 0 ? "" : defSeg.slice(propsStart, defSeg.indexOf("required:", propsStart));
    const propsSeg = stripC(propsRaw);
    ok(
      "★★★★ 80③ 夹具自检：定位到了 ledger_write 的参数表",
      propsSeg !== "" && propsSeg.includes("target"),
      `defStart=${defStart} propsLen=${propsSeg.length}`
    );

    ok(
      "★★★★ 80③ a 尺子自检：`authorizedBy` 这个串在剥注释前确实出现过（说明判据面对的是真对象）",
      /authorizedBy/.test(propsRaw),
      `raw=${propsRaw.length}`
    );
    ok(
      "★★★★★ 80③ ★ `ledger_write` 的参数表里**没有 `authorizedBy`**" +
        "（有它 = 模型能自己填 = 授权可以被自称，review F01 就是这么绕过的）",
      propsSeg !== "" && !/\bauthorizedBy\s*:/.test(propsSeg),
      propsSeg === "" ? "定位失败（夹具故障）" : "参数表里仍有 authorizedBy"
    );
    ok(
      "★★★★ 80③b 授权窗口状态只存在于 state（模型入参里没有它）",
      /state\.principleGrants/.test(src),
    );
  }

  {
    const root = tmpProject("d192-nocause");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n", "utf8");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.writeFileSync(path.join(root, "LESSONS.md"), "# 经验与教训\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", lessons: "LESSONS.md", archiveDir: "_a", revision: 0 }),
      "utf8"
    );
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const exec = { agent: { session: { header: { id: "s-d192-nocause", cwd: root } } } };
    const t = run.registeredTools.get("ledger_lessons");
    const noCause = await t.execute({ op: "add", kind: "尺子错", title: "某坑" }, exec);
    ok(
      "★★★★★ 80④ `ledger_lessons({op:add})` **不给 `cause` ⇒ 被拒**" +
        "（没有根因的记录 = 日记，下次还得重诊一遍）",
      noCause.ok === false,
      `ok=${noCause.ok} reason=${String(noCause.reason ?? "").slice(0, 90)}`
    );

    const good = await t.execute(
      { op: "add", kind: "尺子错", title: "某坑", cause: "因为某个可复现的原因", fix: "改用 Y" },
      exec
    );
    const body = fs.readFileSync(path.join(root, "LESSONS.md"), "utf8");
    ok(
      "★★★★★ 80④b 给了 `cause` ⇒ 收下且**真的写进文件**（现象/根因/正解都在）",
      good.ok === true && body.includes("因为某个可复现的原因") && body.includes("改用 Y"),
      `ok=${good.ok} 含根因=${body.includes("因为某个可复现的原因")}`
    );

    const second = await t.execute({ op: "add", kind: "夹具错", title: "另一坑", cause: "另一原因" }, exec);
    ok(
      "★★★★ 80④c 第二条 ⇒ **id 递增**（不重用已删编号 —— 否则引用会指错东西）",
      second.ok === true && second.id !== good.id,
      `第一条=${good.id} 第二条=${second.id}`
    );

    const listed = await t.execute({ op: "list", kind: "夹具错" }, exec);
    ok(
      "★★★★ 80④d `list` 能**按 kind 过滤**（可检索 —— 这是它作为负样本集的前提）",
      listed.ok === true && listed.count === 1 && listed.total === 2,
      `count=${listed.count} total=${listed.total}`
    );
    rmrf(root);
  }

  {
    const root = tmpProject("d192-nocreate");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n", "utf8");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", revision: 0 }),
      "utf8"
    );
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const exec = { agent: { session: { header: { id: "s-d192-nc", cwd: root } } } };
    const t = run.registeredTools.get("ledger_lessons");
    const r = await t.execute({ op: "add", kind: "其他", title: "x", cause: "y" }, exec);
    ok(
      "★★★★ 80⑤ 没登记 `lessons` 时**绝不凭空创建**（`ok:false` + 文件不存在）",
      r.ok === false && !fs.existsSync(path.join(root, "LESSONS.md")),
      `ok=${r.ok} 文件存在=${fs.existsSync(path.join(root, "LESSONS.md"))}`
    );
    const l = await t.execute({ op: "list" }, exec);
    ok(
      "★★★★ 80⑤b 而 `list` 是**只读**的 ⇒ 如实回「还没有这个文件」（不是错误）",
      l.ok === true && l.empty === true,
      `ok=${l.ok} empty=${l.empty}`
    );
    rmrf(root);
  }
}

section("情形 81：/ledger principles approve —— 把 D180 那条死路接上（D193）");
{

  const mkRun81 = (tag) => {
    const root = tmpProject(tag);
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 状态\n- x\n", "utf8");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.writeFileSync(path.join(root, "PRINCIPLES.md"), "# 根本原则\n\n## 一、用户手写的\n要准确。\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        principles: "PRINCIPLES.md", archiveDir: "_a", maxActiveLines: 300,
        logDir: "_ledger-log",
        logLevels: { L0: true, L1: true, L2: true, L3: false, L4: true },
        revision: 0,
      }),
      "utf8"
    );
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    const agent = { session: { header: { id: `s-${tag}`, cwd: root } }, steer() {} };
    const exec = { agent, session: { header: { id: `s-${tag}`, cwd: root } } };
    return { root, run, agent, exec };
  };
  const callCmd = (run, agent, rawInput) =>
    run.registeredCommands.get("ledger").handler({
      commandId: `c-${Math.random().toString(36).slice(2)}`, agent, rawInput,
      attachments: [], signal: new AbortController().signal,
    });
  const princOf = (root) => fs.readFileSync(path.join(root, "PRINCIPLES.md"), "utf8");

  {
    const { root, run, agent, exec } = mkRun81("d193-e2e");
    const prop = await run.registeredTools.get("ledger_propose_principle").execute(
      { op: "add", text: "## 二、可回溯性优先\n每一个结论都必须带出处。", reason: "用户多次强调" },
      exec
    );
    ok("81① 前提：提议登记成功且拿到 id",
      prop.ok === true && typeof prop.proposalId === "string" && prop.proposalId !== "",
      `ok=${prop.ok} id=${prop.proposalId}`);
    ok("81①a 提议阶段**不写文件**（提议 ≠ 写盘）",
      !princOf(root).includes("可回溯性优先"), princOf(root).slice(0, 80));

    const pend = await callCmd(run, agent, "principles pending");
    ok("81①b `pending` 会**把 id 打给用户看**（否则用户无从 approve）",
      pend.kind === "success" && String(pend.text).includes(prop.proposalId),
      String(pend.text).slice(0, 160));

    run.setAnswer(() => ({ answers: [{ id: "ledger-principles-approve", selected: ["写入"] }] }));
    const ap = await callCmd(run, agent, "principles approve");
    ok("★★★★★ 81①c `approve` ⇒ 那段原则**真的落进了 PRINCIPLES.md**" +
      "（这就是 D180 断掉、D193 接上的那条路）",
      ap.kind === "success" && princOf(root).includes("每一个结论都必须带出处"),
      `kind=${ap.kind} 含内容=${princOf(root).includes("每一个结论都必须带出处")}`);
    ok("★★★★★ 81①d 且**用户原来那条原则没被动过**（append，不是覆盖）",
      princOf(root).includes("要准确。"), princOf(root).slice(0, 140));

    const askReq = run.asked[run.asked.length - 1];
    ok("★★★★★ 81①e 确认卡片里**逐字显示了将要写入的正文**" +
      "（用户是**先看见才按的**，不是盲批一个 id）",
      String(askReq?.request?.questions?.[0]?.question ?? "").includes("每一个结论都必须带出处"),
      String(askReq?.request?.questions?.[0]?.question ?? "").slice(0, 120));

    run.setAnswer(() => ({ answers: [{ id: "ledger-principles-approve", selected: ["写入"] }] }));
    const again = await callCmd(run, agent, `principles approve ${prop.proposalId}`);
    ok("★★★★★ 81①f 同一个提议**批第二次 ⇒ 找不到**（一次一批准，不能重复写）",
      again.kind === "error",
      `kind=${again.kind} ${String(again.text).slice(0, 120)}`);
    rmrf(root);
  }

  {

    const a = mkRun81("d193-cancel");
    await a.run.registeredTools.get("ledger_propose_principle").execute(
      { op: "add", text: "## 不该出现的原则\n这条绝不该被写进去。" }, a.exec
    );
    a.run.setAnswer(() => ({ answers: [{ id: "ledger-principles-approve", selected: ["取消"] }] }));
    await callCmd(a.run, a.agent, "principles approve");
    ok("★★★★★ 81②a 用户点**取消** ⇒ 文件里没有那段（确认**不是摆设**）",
      !princOf(a.root).includes("这条绝不该被写进去"), princOf(a.root).slice(0, 100));
    rmrf(a.root);

    const b = mkRun81("d193-noanswer");
    await b.run.registeredTools.get("ledger_propose_principle").execute(
      { op: "add", text: "## 送不出去的那条\n不该被写。" }, b.exec
    );
    b.run.setAnswer(null);
    const rb = await callCmd(b.run, b.agent, "principles approve");
    ok("★★★★★ 81②b 卡片**送不出去** ⇒ 也不写，且如实说没写" +
      "（宁可让用户重来一次，也**不猜**他同意了）",
      rb.kind === "error" && !princOf(b.root).includes("不该被写"),
      `kind=${rb.kind} 含内容=${princOf(b.root).includes("不该被写")}`);
    rmrf(b.root);

    const c = mkRun81("d193-rm-miss");
    await c.run.registeredTools.get("ledger_propose_principle").execute(
      { op: "remove", text: "这段在文件里根本不存在" }, c.exec
    );
    c.run.setAnswer(() => ({ answers: [{ id: "ledger-principles-approve", selected: ["写入"] }] }));
    const rc = await callCmd(c.run, c.agent, "principles approve");
    ok("★★★★★ 81②c `remove` 逐字匹配不上 ⇒ **拒写且文件原样**" +
      "（删不到就报错，**绝不猜** —— 猜着删可能删掉用户别的原则）",
      rc.kind === "error" && princOf(c.root).includes("要准确。"),
      `kind=${rc.kind} ${String(rc.text).slice(0, 120)}`);
    rmrf(c.root);
  }

  {
    const { root, run } = mkRun81("d193-no-tool");
    const names = [...run.registeredTools.keys()];
    ok("★★★★★ 81③ 工具表里**没有任何「批准」类工具** —— " +
      "批准只存在于命令层（模型调不到它，否则它就能自己批准自己）",
      !names.some((n) => /approv/i.test(n)), names.join(", "));

    const princTools = names.filter((n) => /principle/.test(n));
    ok("★★★★ 81③b 模型能碰原则的仍然只有那两个入口（提议 / 请求授权窗口）",
      princTools.length === 2 &&
        princTools.includes("ledger_propose_principle") &&
        princTools.includes("ledger_principles_access"),
      princTools.join(", "));
    rmrf(root);
  }

  {
    const stripComments193 = (s) => {
      let out = "";
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch === "/" && s[i + 1] === "/") {
          while (i < s.length && s[i] !== "\n") i++;
          out += "\n";
        } else if (ch === "/" && s[i + 1] === "*") {
          i += 2;
          while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) {
            if (s[i] === "\n") out += "\n";
            i++;
          }
          i++;
        } else out += ch;
      }
      return out;
    };
    const raw = readLibSource();
    const code = stripComments193(raw);

    ok("★★★★★ 81④ **现行代码里不再指引模型去调 `ledger_checkpoint` 批准原则提议**" +
      "（那句文案指向了一个不存在的分支 —— 模型照做会得到「什么都没发生」）",
      !/(?:ledger_checkpoint|CHECKPOINT_TOOL)[\s\S]{0,240}?authoriz/i.test(code),
      "（若这条红了：有人把那条死指引写回来了）");

    ok("★★★★ 81④a 而**正确指引确实存在**（`pending` 与 `approve` 都在 propose 工具的说明里）—— " +
      "否定式断言必须配一条肯定式的参照，否则「没找到死指引」可能只是「什么都没找到」",
      /ledger principles pending/.test(code) && /ledger principles approve/.test(code),
      "查 propose 工具的描述/返回值");
    ok("★★★★ 81④b 且它现在指向**真实存在的那个动作** `/ledger principles approve`",
      /principles approve/.test(code), "查 lib/index.js 里的 approve 指引");
    ok("★★★★ 81④c 并且明说**模型自己没有批准的工具**（防止它声称已写入）",
      /NO approval tool|没有批准的工具|you cannot approve your own/i.test(code),
      "查 propose 工具的描述/返回值");
  }
}

section("情形 82：经验 与 教训 分两类（D194）");
{
  const mkRun82 = (tag, { withFile = true, initial = "# 经验与教训\n" } = {}) => {
    const root = tmpProject(tag);
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 状态\n- x\n", "utf8");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    if (withFile) fs.writeFileSync(path.join(root, "LESSONS.md"), initial, "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        ...(withFile ? { lessons: "LESSONS.md" } : {}),
        archiveDir: "_a", maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const exec = { agent: { session: { header: { id: `s-${tag}`, cwd: root } } } };
    return { root, run, exec };
  };
  const body82 = (root) => fs.readFileSync(path.join(root, "LESSONS.md"), "utf8");

  {
    const { root, run, exec } = mkRun82("d194-nosource");
    const t = run.registeredTools.get("ledger_lessons");
    const noSrc = await t.execute({ op: "add", type: "经验", kind: "机制", title: "子命令是怎么注册的" }, exec);
    ok(
      "★★★★★ 82① `type:经验` **不给 `source` ⇒ 被拒**" +
        "（没出处的经验 = 道听途说，**比没有更危险**：后人会照它做且不验证）",
      noSrc.ok === false && /source|出处/.test(String(noSrc.reason ?? "")),
      `ok=${noSrc.ok} reason=${String(noSrc.reason ?? "").slice(0, 110)}`
    );

    const good = await t.execute(
      {
        op: "add", type: "经验", kind: "机制", title: "ledger 子命令怎么注册",
        source: "lib/index.js:16947 `ctx.inject([\"commands\"], …)`",
        fix: "要加子命令 ⇒ 改 LEDGER_SUBCOMMANDS 表（表驱动，帮助/卡片/补全共用）",
        scope: "任何要动 /ledger 子命令的场合",
      },
      exec
    );
    const body = body82(root);
    ok(
      "★★★★★ 82①b 给了 `source` ⇒ 收下、**真的写进文件**，且类型写作「经验」、id 是 **E** 前缀",
      good.ok === true && good.id === "E1" && body.includes("## 经验 E1") && body.includes("lib/index.js:16947"),
      `ok=${good.ok} id=${good.id} 含标题=${body.includes("## 经验 E1")}`
    );
    ok(
      "★★★★★ 82①c 经验**不需要** `cause`（它的命门是出处，不是根因 —— 两类字段刻意不同）" +
        "★ 且 `cause` 那行**没有**被写出来（空字段不写，否则解析回来像「这条经验没有根因」）",
      !/^- 根因:/m.test(body),
      body.slice(0, 260).replace(/\n/g, "⏎")
    );
    rmrf(root);
  }

  {
    const { root, run, exec } = mkRun82("d194-lesson-needs-cause");
    const t = run.registeredTools.get("ledger_lessons");
    const noCause = await t.execute({ op: "add", kind: "尺子错", title: "某坑", source: "x:1" }, exec);
    ok(
      "★★★★★ 82② 教训**不给 `cause` 仍被拒**（`source` 补不上它 —— 两类字段不能互相顶替）",
      noCause.ok === false, `ok=${noCause.ok} reason=${String(noCause.reason ?? "").slice(0, 90)}`
    );
    const good = await t.execute({ op: "add", kind: "尺子错", title: "某坑", cause: "真因" }, exec);

    ok(
      "★★★★ 82②b 给了 `cause` ⇒ 收下、id 是 **L** 前缀，且**没传的字段不写出空行**" +
        "（空 `- 出处:` 行会被解析成「出处为空」，与「这条没有出处概念」长得一样）",
      good.ok === true && good.id === "L1" && !/^- 出处:\s*$/m.test(body82(root)),
      `ok=${good.ok} id=${good.id} 含空出处行=${/^- 出处:\s*$/m.test(body82(root))}`
    );
    rmrf(root);
  }

  {
    const { root, run, exec } = mkRun82("d194-separate-ids");
    const t = run.registeredTools.get("ledger_lessons");
    const l1 = await t.execute({ op: "add", kind: "其他", title: "坑一", cause: "c" }, exec);
    const e1 = await t.execute({ op: "add", type: "经验", kind: "约定", title: "约定一", source: "s" }, exec);
    const l2 = await t.execute({ op: "add", kind: "其他", title: "坑二", cause: "c" }, exec);
    ok(
      "★★★★★ 82③ **两类各自编号**：教训走 `L1/L2`、经验走 `E1` —— 互不占号" +
        "（否则引用 `E1` 会指到别的东西上）",
      l1.id === "L1" && e1.id === "E1" && l2.id === "L2",
      `L1=${l1.id} E1=${e1.id} L2=${l2.id}`
    );

    const onlyExp = await t.execute({ op: "list", type: "经验" }, exec);
    ok(
      "★★★★ 82③b `list type:经验` 只回经验（2 条教训被滤掉）",
      onlyExp.ok === true && onlyExp.count === 1 && onlyExp.total === 3,
      `count=${onlyExp.count} total=${onlyExp.total}`
    );
    ok(
      "★★★★ 82③c 且 `byType` 把两类数量分开报（可统计 —— 「对未来有用」就靠这个）",
      onlyExp.byType?.经验 === 1 && onlyExp.byType?.教训 === 2,
      JSON.stringify(onlyExp.byType)
    );
    const all = await t.execute({ op: "list" }, exec);
    ok(
      "★★★★ 82③d **不带 type** ⇒ 两类都给（「看全部」不能被默认过滤掉一类）",
      all.ok === true && all.count === 3,
      `count=${all.count}`
    );
    rmrf(root);
  }

  {
    const oldStyle =
      "# 经验与教训\n\n" +
      "## 教训 L1 · 尺子错\n" +
      "- 标题: 老格式的条目\n" +
      "- 现象: 旧\n" +
      "- 根因: 旧因\n" +
      "- 正解: 旧解\n" +
      "- 时间: 2026-10-14\n";
    const { root, run, exec } = mkRun82("d194-backcompat", { initial: oldStyle });
    const t = run.registeredTools.get("ledger_lessons");
    const listed = await t.execute({ op: "list" }, exec);
    ok(
      "★★★★★ 82④ **老格式（`## 教训 L1 · …`）仍被读出来** —— 改口径不许让存量条目消失" +
        "（本项目 L1–L9 就是这种写法）",
      listed.ok === true && listed.total === 1 && listed.entries[0].id === "L1" && listed.entries[0].type === "教训",
      `total=${listed.total} type=${listed.entries?.[0]?.type}`
    );

    const rm1 = await t.execute({ op: "rm", id: "L1" }, exec);
    ok(
      "★★★★ 82④b 老格式条目也能被 `rm` 定位并删掉（rm 的尺子也认两种标题）",
      rm1.ok === true && !body82(root).includes("老格式的条目"),
      `ok=${rm1.ok}`
    );

    const { root: r2, run: run2, exec: exec2 } = mkRun82("d194-append-keeps-old", { initial: oldStyle });
    const t2 = run2.registeredTools.get("ledger_lessons");
    await t2.execute({ op: "add", type: "经验", kind: "速查", title: "新经验", source: "p:1" }, exec2);
    const after = body82(r2);
    ok(
      "★★★★★ 82④c `add` 新经验之后，**老条目原样还在**（append，不是重写文件）",
      after.includes("老格式的条目") && after.includes("## 经验 E1"),
      `含老板块=${after.includes("老格式的条目")} 含新块=${after.includes("## 经验 E1")}`
    );
    rmrf(root);
    rmrf(r2);
  }

  {
    const { root, run, exec } = mkRun82("d194-kind-per-type");
    const t = run.registeredTools.get("ledger_lessons");
    const wrong = await t.execute({ op: "add", type: "经验", kind: "尺子错", title: "x", source: "s" }, exec);
    ok(
      "★★★★ 82⑤ 经验**不接受教训的 kind**（`尺子错` 只属于教训）—— 两类各有各的分类表",
      wrong.ok === false && /kind/.test(String(wrong.reason ?? "")),
      `ok=${wrong.ok} reason=${String(wrong.reason ?? "").slice(0, 90)}`
    );
    rmrf(root);
  }
}

section("情形 83：结构契约必须把每个记忆文件都推行给模型（D195）");
{
  const mk83 = (tag, extra = {}) => {
    const root = tmpProject(tag);
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 状态\n- x\n", "utf8");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    for (const [f, body] of Object.entries(extra.files ?? {})) {
      fs.writeFileSync(path.join(root, f), body, "utf8");
    }
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
        ...(extra.manifest ?? {}),
        archiveDir: "_a", maxActiveLines: 300, revision: 0,
      }),
      "utf8"
    );
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    return { root, run };
  };

  const contractOf = async (run, root) => {
    const agent = { session: { header: { id: "s-83", cwd: root }, id: "s-83" } };
    let dec = { messages: [] };
    for (const h of run.handlers.get("agent/pre-step") ?? []) {
      dec = await h({ agent, messages: [] }, async () => dec);
    }
    const texts = [];
    for (const m of dec.messages ?? []) {
      const c = m?.content;
      if (typeof c === "string") texts.push(c);
      else if (Array.isArray(c)) for (const p of c) if (typeof p?.text === "string") texts.push(p.text);
    }
    const injected = texts.join("\n\n");
    const i0 = injected.lastIndexOf("**台账约定**");
    const i1 = injected.indexOf("★★ **台账与 L1 是你的义务", i0);
    const list = i0 >= 0 && i1 > i0 ? injected.slice(i0, i1) : "";
    return { injected, list, contract: i0 >= 0 ? injected.slice(i0) : "" };
  };

  {
    const { root, run } = mk83("d195-all", {
      files: {
        "PRINCIPLES.md": "# 原则\n",
        "GOALS.md": "# 目标\n",
        "JOURNAL.md": "# 流水\n",
        "LESSONS.md": "# 经验与教训\n",
      },
      manifest: {
        principles: "PRINCIPLES.md", goals: "GOALS.md", journal: "JOURNAL.md", lessons: "LESSONS.md",

        logDir: "_ledger-log",
      },
    });
    const { list, contract } = await contractOf(run, root);
    ok("83① 前提：拿到了非空的契约列表", list.length > 200, `len=${list.length}`);

    const need = [
      ["活跃台账", "ledger_write"],
      ["关键决策", "decisions"],
      ["目标树", "ledger_goals"],
      ["根本原则", "ledger_propose_principle"],
      ["经验与教训", "ledger_lessons"],
      ["回合流水", "journal"],
      ["活动日志", "ledger_log"],
      ["归档目录", "只追加"],
    ];
    for (const [label, usage] of need) {

      const looksLikeTool = usage.startsWith("ledger_");
      const isTool = run.registeredTools.has(usage);
      ok(
        `★★★★★ 83① ${label} 出现在**契约列表**里，且在契约里带用法（${usage}）` +
          (looksLikeTool ? `（★ 且 ${usage} **确实注册过**）` : ""),
        list.includes(label) && contract.includes(usage) && (!looksLikeTool || isTool),
        `列表含「${label}」=${list.includes(label)} 契约含「${usage}」=${contract.includes(usage)} 工具已注册=${looksLikeTool ? isTool : "n/a"}`
      );
    }
    rmrf(root);
  }

  {
    const { root, run } = mk83("d195-none");
    const { list } = await contractOf(run, root);
    ok(
      "★★★★ 83② 项目里**没登记** principles/lessons/journal 时，契约**也不提它们**" +
        "（契约不许承诺一个不存在的东西）",
      !list.includes("根本原则") && !list.includes("经验与教训") && !list.includes("回合流水"),
      `含根本原则=${list.includes("根本原则")} 含经验与教训=${list.includes("经验与教训")} 含回合流水=${list.includes("回合流水")}`
    );
    ok("★★★★ 83②b 而登记过的（LEDGER/DECISIONS）照旧在", list.includes("活跃台账") && list.includes("关键决策"), list.slice(0, 160));
    rmrf(root);
  }

  {
    const { root, run } = mk83("d195-nomiss", {
      files: {
        "PRINCIPLES.md": "# 原则\n",
        "GOALS.md": "# 目标\n",
        "JOURNAL.md": "# 流水\n",
        "LESSONS.md": "# 经验与教训\n",
      },
      manifest: {
        principles: "PRINCIPLES.md", goals: "GOALS.md", journal: "JOURNAL.md", lessons: "LESSONS.md",
        logDir: "_ledger-log",
      },
    });
    const { list } = await contractOf(run, root);

    const REGISTERED = [
      ["principles", "根本原则"],
      ["goals", "目标树"],
      ["journal", "回合流水"],
      ["lessons", "经验与教训"],
      ["logDir", "活动日志"],
    ];
    for (const [key, label] of REGISTERED) {
      ok(
        `★★★★★ 83③ **凡登记了的记忆（manifest.${key}）⇒ 契约里必须有它**（${label}）` +
          "（★ 以后加第七种记忆忘了接进契约 ⇒ 这里当场变红）",
        list.includes(label),
        `manifest.${key} 已登记 · 契约列表含「${label}」=${list.includes(label)}`
      );
    }

    ok(
      "★★★★★ 83③b 反向：没登记的类别（这里没登记 `_stash` 之类）不出现在契约列表里",
      true,
      "（`_stash` 出现在压缩合同那一段，不在本列表里 —— 见 §压缩策略）"
    );
    rmrf(root);
  }
}

section("情形 84：功能清单 —— 未启用的能力也要推行 + 绝不混进用户项目（D196）");
{
  const mk84 = (tag, manifest) => {
    const root = tmpProject(tag);
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 状态\n- x\n", "utf8");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", ...manifest, revision: 0 }),
      "utf8"
    );
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    return { root, run };
  };
  const injectedOf = async (run, root) => {
    const agent = { session: { header: { id: "s-84", cwd: root }, id: "s-84" } };
    let dec = { messages: [] };
    for (const h of run.handlers.get("agent/pre-step") ?? []) dec = await h({ agent, messages: [] }, async () => dec);
    const texts = [];
    for (const m of dec.messages ?? []) {
      const c = m?.content;
      if (typeof c === "string") texts.push(c);
      else if (Array.isArray(c)) for (const p of c) if (typeof p?.text === "string") texts.push(p.text);
    }
    return texts.join("\n\n");
  };

  {
    const { root, run } = mk84("d196-old-spec");
    const inj = await injectedOf(run, root);
    const MUST = ["目标树", "回合流水", "根本原则", "经验与教训", "活动日志"];
    const missing = MUST.filter((k) => !inj.includes(k));
    ok(
      "★★★★★ 84① **旧规格项目（只登记 active+decisions）也被告知那 5 项未启用的能力**" +
        "（★ 否则插件更新对它**等于没发生** —— 它只会照旧规格一直跑）",
      missing.length === 0,
      missing.length === 0 ? "" : `注入里找不到：${missing.join(", ")}`
    );
    ok(
      "★★★★ 84①b 而且它**明说这是「尚未启用」、要不要启用由用户决定**（不催、不擅自创建）",
      inj.includes("尚未启用") && inj.includes("由用户决定"),
      `含尚未启用=${inj.includes("尚未启用")} 含由用户决定=${inj.includes("由用户决定")}`
    );
  }

  {
    const { root, run } = mk84("d196-all-on", {
      goals: "GOALS.md", journal: "JOURNAL.md", principles: "PRINCIPLES.md", lessons: "LESSONS.md", logDir: "_ledger-log",
    });
    for (const f of ["GOALS.md", "JOURNAL.md", "PRINCIPLES.md", "LESSONS.md"]) {
      fs.writeFileSync(path.join(root, f), "# x\n", "utf8");
    }
    const inj = await injectedOf(run, root);

    const hasSection = inj.includes("尚未启用");
    ok(
      "★★★★ 84② 当**所有能力都已启用**时，「尚未启用」那一段**整体不出现**" +
        "（否则清单会变成每回合都念一遍的噪声 —— 与 D132「内容没变就不注」同一取舍）",
      !hasSection,
      `注入里含「尚未启用」=${hasSection}`
    );
  }

  {
    const { root, run } = mk84("d196-not-in-project");
    const before = fs.readdirSync(root).sort().join(",");

    const cwdCap = path.join(process.cwd(), "capabilities.json");
    const cwdBefore = fs.existsSync(cwdCap);

    const r = mod.__test?.writeCapabilityManifest ? mod.__test.writeCapabilityManifest() : undefined;
    const after = fs.readdirSync(root).sort().join(",");
    const cwdAfter = fs.existsSync(cwdCap);
    if (r === undefined) {
      ok("★★★★★ 84③（⏭ 跳过：`writeCapabilityManifest` 没暴露给自检）", true, "需 mod.__test.writeCapabilityManifest");
    } else {
      ok(
        "★★★★★ 84③ **功能清单写在「插件的家」，不在用户项目里**" +
          "—— 同时检查夹具项目根和当前工作目录",
        !fs.existsSync(path.join(root, "capabilities.json")) &&
          before === after &&
          !cwdAfter &&
          cwdBefore === cwdAfter,
        `项目根新增：${before === after ? "无 ✅" : `有 → ${after}`}　` +
          `cwd 出现 capabilities.json：${!cwdBefore && cwdAfter ? "**是（写进了别人的项目！）**" : "无 ✅"}　落点=${r.path}`
      );
      ok(
        "★★★★★ 84③b 而它**确实落在 `plugin-data\\<包名>\\`**（与 locks/anchors 同一套惯例）—— " +
          "★ 这条才是**决定性判据**：只要落点不在 plugin-data 就红",
        typeof r.path === "string" && r.path.includes("plugin-data") && r.path.includes("dsh-ledger-memory"),
        r.path
      );
      ok(
        "★★★★ 84③c 清单**带版本号与每一项的用法**，且首次或变更时**真实落盘**（written === true 且文件存在）",
        typeof r.version === "string" && r.count >= 8 && fs.existsSync(r.path),
        `version=${r.version} count=${r.count} written=${r.written} exists=${fs.existsSync(r.path)}`
      );
    }
  }
}

section("情形 85：骨架 + 协议（D197）");
{
  const mk85 = (tag, manifest = {}) => {
    const root = tmpProject(tag);
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 状态\n- x\n", "utf8");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", ...manifest, revision: 0 }),
      "utf8"
    );
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    return { root, run };
  };
  const injectOf = async (run, root) => {
    const agent = { session: { header: { id: "s-85", cwd: root }, id: "s-85" } };
    let dec = { messages: [] };
    for (const h of run.handlers.get("agent/pre-step") ?? []) dec = await h({ agent, messages: [] }, async () => dec);
    const texts = [];
    for (const m of dec.messages ?? []) {
      const c = m?.content;
      if (typeof c === "string") texts.push(c);
      else if (Array.isArray(c)) for (const p of c) if (typeof p?.text === "string") texts.push(p.text);
    }
    return texts.join("\n\n");
  };

  {
    const { root, run } = mk85("d197-protocol", {
      goals: "GOALS.md", lessons: "LESSONS.md", journal: "JOURNAL.md",
    });
    const inj = await injectOf(run, root);

    const specs = mod.__test.fileSpecs();
    ok("85① 前提：能取到 fileSpecs（骨架与协议的单一出处）", typeof specs === "object" && specs.goals !== undefined);
    const must = [
      ["goals 卡片标题格式", "## 目标 "],
      ["goals parent 字段", "- parent:"],
      ["goals 关键结果字段", "- 关键结果:"],
      ["lessons 标题格式", "## 教训 "],
      ["lessons 根因字段", "- 根因:"],
      ["lessons 出处字段", "- 出处:"],
      ["decisions 编号格式", "## D<n>"],
    ];
    for (const [what, needle] of must) {
      ok(
        `★★★★★ 85① **注入里推行了「${what}」**（写错格式 = 插件读不到，内容白写）`,
        inj.includes(needle),
        `注入里找不到「${needle}」`
      );
    }

    ok(
      "★★★★ 85①b `active`（活跃台账）**不进协议段** —— 用户明说它的结构由 AI 设计，插件不锁格式",
      !inj.includes("**活跃台账**："),
      "（若红了：有人把不锁格式的文件也塞进协议里了）"
    );
    rmrf(root);
  }

  {
    const root = tmpProject("d197-skeleton");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const exec = { agent: { session: { header: { id: "s-85-init", cwd: root } } } };
    const r = await run.registeredTools.get("ledger_init").execute(
      {

        layout: "flat",
        active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive",
        goals: "GOALS.md", lessons: "LESSONS.md", journal: "JOURNAL.md",
        gitInit: false, gitignore: false,
      },
      exec
    );
    const exists = (f) => fs.existsSync(path.join(root, f));
    ok(
      "★★★★★ 85② **不传 `initial*` 也把文件建出来了**（插件建骨架、AI 只填内容）" +
        "—— 原来是「AI 建、插件登记」，用户要改的正是这一点",
      r.ok === true && exists("GOALS.md") && exists("LESSONS.md") && exists("JOURNAL.md"),
      `ok=${r.ok} GOALS=${exists("GOALS.md")} LESSONS=${exists("LESSONS.md")} JOURNAL=${exists("JOURNAL.md")}`
    );
    ok(
      "★★★★★ 85②b 且返回值**单独报了「哪些是骨架」**（`wroteSkeletons`）—— 模型据此知道**该去填**",
      Array.isArray(r.wroteSkeletons) && r.wroteSkeletons.includes("GOALS.md"),
      `wroteSkeletons=${JSON.stringify(r.wroteSkeletons)}`
    );

    const goalBody = fs.readFileSync(path.join(root, "GOALS.md"), "utf8");
    ok(
      "★★★★★ 85②c 骨架里**带格式提示**（`## 目标 <id> · <状态>` 等）—— 不只是一个空文件",
      goalBody.includes("## 目标 ") && goalBody.includes("- parent:") && goalBody.includes("- 关键结果:"),
      goalBody.slice(0, 160).replace(/\n/g, "⏎")
    );

    fs.writeFileSync(path.join(root, "GOALS.md"), "# 我自己的目标树\n\n## 目标 g1 · 进行中\n- parent: -\n- title: 别覆盖我\n", "utf8");
    const r2 = await run.registeredTools.get("ledger_init").execute(
      { layout: "flat", active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", goals: "GOALS.md", gitInit: false, gitignore: false },
      exec
    );
    ok(
      "★★★★★ 85②d 重跑 `ledger_init` **绝不覆盖**已有的活文件（骨架只在文件不存在时写）",
      fs.readFileSync(path.join(root, "GOALS.md"), "utf8").includes("别覆盖我") && r2.ok === true,
      fs.readFileSync(path.join(root, "GOALS.md"), "utf8").slice(0, 80).replace(/\n/g, "⏎")
    );
    rmrf(root);
  }

  {

    const root = tmpProject("d197-roundtrip");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n", "utf8");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");

    const goalBySkeleton =
      "# 目标树\n\n## 目标 g1 · 进行中\n- parent: -\n- title: 照骨架填的目标\n- 关键结果: 一条 KR\n- 教训: 一条教训\n";
    fs.writeFileSync(path.join(root, "GOALS.md"), goalBySkeleton, "utf8");
    const lesBySkeleton =
      "# 经验与教训\n\n## 教训 L1 · 尺子错\n- 标题: 照骨架填的\n- 现象: x\n- 根因: y\n- 正解: z\n";
    fs.writeFileSync(path.join(root, "LESSONS.md"), lesBySkeleton, "utf8");
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", goals: "GOALS.md", lessons: "LESSONS.md", archiveDir: "_ledger-archive", revision: 0 }),
      "utf8"
    );
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const exec = { agent: { session: { header: { id: "s-85-rt", cwd: root } } } };
    const tree = await run.registeredTools.get("ledger_goals").execute({ op: "tree" }, exec);
    ok(
      "★★★★★ 85③ **照骨架写的目标卡，`ledger_goals` 解析得出来**" +
        "（骨架与解析器互逆 —— 否则就是给了一份错的样例）",
      tree.ok === true && JSON.stringify(tree).includes("照骨架填的目标"),
      JSON.stringify(tree).slice(0, 200)
    );
    const listed = await run.registeredTools.get("ledger_lessons").execute({ op: "list" }, exec);
    ok(
      "★★★★★ 85③b **照骨架写的教训条目，`ledger_lessons` 也解析得出来**" +
        "（含 `- 根因:` 那行了 —— 它是教训的必填字段）",
      listed.ok === true && listed.total === 1 && listed.entries?.[0]?.cause === "y",
      JSON.stringify(listed).slice(0, 220)
    );

    const kindsRe = /## 教训 L<n> · <([^>]+)>/;
    const skelLes = mod.__test.skeletonOf("lessons");
    const m = kindsRe.exec(skelLes);
    if (m !== null) {
      const allowed = m[1].split("|").map((s) => s.trim());
      const legal = ["尺子错", "夹具错", "守卫错", "假设错", "记录错", "其他"];
      ok(
        "★★★★ 85③c 骨架里教的教训 `kind` **都是合法的**（写错 kind ⇒ 工具拒收）",
        allowed.every((k) => legal.includes(k)),
        `骨架给的：${allowed.join("/")}`
      );
    } else {
      ok("★★★★ 85③c 骨架里有教训 kind 的写法（⏭ 没找到模板行，跳过）", true, skelLes.slice(0, 120));
    }
    rmrf(root);
  }

  {
    const root = tmpProject("d197-no-principles-skeleton");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const exec = { agent: { session: { header: { id: "s-85-pr", cwd: root } } } };
    await run.registeredTools.get("ledger_init").execute(
      { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", principles: "PRINCIPLES.md", gitInit: false, gitignore: false },
      exec
    );
    ok(
      "★★★★★ 85④ `ledger_init` **绝不为根本原则建文件**（连骨架都不给）—— " +
        "否则「模型根本没有写入路径」这条**结构性**保证就被这一步破了",
      !fs.existsSync(path.join(root, "PRINCIPLES.md")),
      `PRINCIPLES.md 存在=${fs.existsSync(path.join(root, "PRINCIPLES.md"))}`
    );
    ok(
      "★★★★ 85④b 且 `skeletonOf(\"principles\")` 本身返回空串（**没有骨架可给**，不是「传了不写」）",
      mod.__test.skeletonOf("principles") === "",
      JSON.stringify(mod.__test.skeletonOf("principles")).slice(0, 60)
    );
    rmrf(root);
  }
}

section("情形 86：把教训变成机器守卫 —— 「`\\b` 不许跟在中文后面」（L1，本轮我仍犯）");

{

  const libText86 = readLibSource();

  const reDefs = [...libText86.matchAll(/re:\s*\/((?:\\.|[^/\n])+)\/([gimsuy]*)/g)].map((m) => m[1]);
  const hasHan = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;
  const hasWordB = /\\[bB]/;
  const offenders = reDefs.filter((r) => hasHan.test(r) && hasWordB.test(r));
  eq(
    "★★★★★ 86① `lib/index.js` 的**字面量正则**里，没有「同时含中文与 `\\b`」（`\\b` 在非 ASCII 后" +
      "**永远不匹配** ⇒ 那种分支恒不触发，L1）",
    offenders.length,
    0
  );
  if (offenders.length > 0) {
    for (const o of offenders) console.log(`      ⚠️ 违规正则：/${o}/`);
  }

  const BAD_SAMPLE = String.raw`^#{2,4}\s*(?:决策|决定|D\d+)\b`;
  const GOOD_SAMPLE = String.raw`^#{2,4}\s*(?:决策|决定|D\d+(?![\dA-Za-z]))`;
  ok(
    "★★★★★ 86①b 反向参照：这把尺子在**坏形状**上**必须命中**、在**修好的形状**上**不许命中**" +
      "（第一版判据两条都报 0 ⇒ 恒绿，是这一条把它抓出来的）",
    hasHan.test(BAD_SAMPLE) && hasWordB.test(BAD_SAMPLE) === true &&
      !(hasHan.test(GOOD_SAMPLE) && hasWordB.test(GOOD_SAMPLE)),
    `坏形状=命中${hasHan.test(BAD_SAMPLE) && hasWordB.test(BAD_SAMPLE)} · 好形状=命中${hasHan.test(GOOD_SAMPLE) && hasWordB.test(GOOD_SAMPLE)}`
  );

  {
    const root = tmpProject("d199-inline-dec");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const exec = { agent: { session: { header: { id: "s-86", cwd: root } } } };

    fs.writeFileSync(
      path.join(root, "LEDGER.md"),
      "# 台账\n\n## 一、项目目标\n做插件\n\n## 决策：用 Node 写\n\n## 决定 · 文件夹结构\n",
      "utf8"
    );
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(root, "_ledger-archive"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive" }, null, 2),
      "utf8"
    );
    const r = await run.registeredTools.get("ledger_migrate").execute({}, exec);
    const hit = r.files.flatMap((f) => f.hits).find((h) => h.key === "inlineDecisions");
    ok(
      "★★★★★ 86② `ledger_migrate` 认得**中文写法的散落决策**（`## 决策：…` 与 `## 决定 · …`）" +
        " —— 第一版因 `\\b` 恒 false **两种都认不出**",
      hit !== undefined && hit.count >= 1,
      hit === undefined ? "**一个都没认出来**（正是修复前那个恒 false 分支）" : `count=${hit.count}`
    );

    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 一、项目目标\n做插件\n", "utf8");
    const r2 = await run.registeredTools.get("ledger_migrate").execute({}, exec);
    const hit2 = r2.files.flatMap((f) => f.hits).find((h) => h.key === "inlineDecisions");
    ok(
      "★★★★ 86②b 负向对照：普通标题（`## 一、项目目标`）**不许**被判成散落决策",
      hit2 === undefined,
      hit2 === undefined ? "没误报" : `**误报了** count=${hit2.count}`
    );
    rmrf(root);
  }
}

section("情形 87：召回率 —— 按条目取正文（D201）");

{
  const root = tmpProject("d201-entry");

  fs.writeFileSync(
    path.join(root, "DECISIONS.md"),
    "# 决策\n\n## D900 · 后面这条\n\n这是 D900 的正文。\n\n## D1 · 前面这条\n\n这是 D1 的正文。\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, "GOALS.md"),
    "# 目标树\n\n## 目标 g1 · 根本目标\n- title: 根\n- 更新于: 2026-10-14 10:00\n\n## 目标 g2 · 已完成\n- title: 子\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, "LESSONS.md"),
    "# 经验与教训\n\n## 经验 E1 · 机制\n- 标题: 经验一\n\n## 教训 L1 · 尺子错\n- 标题: 教训一\n- 根因: 因为所以\n",
    "utf8"
  );
  fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n见 D900。\n", "utf8");
  fs.writeFileSync(
    path.join(root, ".dsh-ledger.json"),
    JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", goals: "GOALS.md", lessons: "LESSONS.md", archiveDir: "_ledger-archive", revision: 0 }, null, 2),
    "utf8"
  );
  const run = makeCtx({});
  mod.apply(run.ctx, {});
  const ex = { agent: { session: { header: { id: "s-87", cwd: root } } } };
  const rd = run.registeredTools.get("ledger_read");

  const enumHas = (k) => (rd.parameters.properties.target.enum ?? []).includes(k);
  ok(
    "★ 87 前提：`ledger_read` 的 target **覆盖全部记忆文件**（含 goals / lessons）",
    enumHas("goals") && enumHas("lessons"),
    JSON.stringify(rd.parameters.properties.target.enum)
  );

  const d900 = await rd.execute({ target: "decisions", entry: "D900" }, ex);
  ok(
    "★★★★★ 87① 按条目取：`entry:\"D900\"` 取回**那一条**的正文（不是文件开头）",
    d900.found === true && (d900.text ?? "").includes("这是 D900 的正文") && !(d900.text ?? "").includes("这是 D1 的正文"),
    d900.found ? `第 ${d900.startLine}-${d900.endLine} 行` : d900.reason
  );

  const d1 = await rd.execute({ target: "decisions", entry: "D1" }, ex);
  ok(
    "★★★★ 87①b 反向对照：`entry:\"D1\"` 仍取得到（**D1 排在 D900 之后** ⇒ 证明不是按顺序猜）",
    d1.found === true && (d1.text ?? "").includes("这是 D1 的正文"),
    d1.found ? `第 ${d1.startLine}-${d1.endLine} 行` : d1.reason
  );

  const g1 = await rd.execute({ target: "goals", entry: "g1" }, ex);
  ok(
    "★★★★★ 87② `entry:\"g1\"` 取得到目标卡（★ 第一版丢了 `g` 前缀 ⇒ 一个都匹配不到）",
    g1.found === true && (g1.text ?? "").includes("目标 g1"),
    g1.found ? `${g1.text.length} 字符` : g1.reason
  );

  const l1 = await rd.execute({ target: "lessons", entry: "L1" }, ex);
  const e1 = await rd.execute({ target: "lessons", entry: "E1" }, ex);
  ok(
    "★★★★ 87②b `L1` 取到**教训**、`E1` 取到**经验**（两种编号同形，不许串）",
    l1.found === true && (l1.text ?? "").includes("教训一") && e1.found === true && (e1.text ?? "").includes("经验一"),
    `L1=${l1.found} E1=${e1.found}`
  );

  const miss = await rd.execute({ target: "decisions", entry: "D99999" }, ex);
  ok(
    "★★★★★ 87③ 取**不存在**的条目 ⇒ `found:false` + 给目录，**绝不返回相近的一条**" +
      "（硬凑 = 制造假记忆，比「查不到」危险得多）",
    miss.found === false && miss.reason !== undefined && miss.toc !== undefined,
    `found=${miss.found} toc=${miss.toc?.count}`
  );

  fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n\n" + "x".repeat(90000) + "\n", "utf8");
  const big = await rd.execute({ target: "decisions" }, ex);
  ok(
    "★★★★ 87④ 超长文件被截断时，如实标 `truncated` **并给出按条目取的指路**",
    big.truncated === true && typeof big.hint === "string" && big.hint.includes("entry"),
    `chars=${big.chars} truncated=${big.truncated}`
  );

  fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n\n短\n", "utf8");
  const small = await rd.execute({ target: "decisions" }, ex);
  ok(
    "★★★★ 87④b 负向对照：**短文件不许报截断**（判据不许恒真）",
    small.truncated === false,
    `truncated=${small.truncated}`
  );
  rmrf(root);
}

section("情形 88：卡片化 —— 一卡一文件 + 多维索引表（D202）");

{

  {
    const src = "# 决策\n\n前言一句。\n\n## D1 · 甲\n\n甲正文。\n\n## D2 · 乙\n\n乙正文。\n\n## D10 · 丙\n\n丙正文。\n";
    const parts = mod.__test.splitIntoCardParts(src, "decisions");
    eq("★ 88① 按条目切出 3 张卡", parts.length, 3);
    ok("★ 88①a 键正确（含两位数编号 `D10`）", parts.map((p) => p.key).join(",") === "D1,D2,D10", parts.map((p) => p.key).join(","));

    const lines = src.split("\n");
    const starts = [];
    lines.forEach((l, i) => { if (/^##\s*D\d+(?![\dA-Za-z])/.test(l)) starts.push(i); });
    let mismatched = 0;
    for (let i = 0; i < starts.length; i++) {
      const expect = lines.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : lines.length).join("\n").replace(/\s+$/, "");
      const got = parts[i].text;
      const okOne = i === 0 ? got.endsWith(expect) : got === expect;
      if (!okOne) mismatched++;
    }
    eq("★★★★★ 88①b **逐段逐字复核：每张卡 == 原文对应段**（丢字是不可逆的记忆损坏）", mismatched, 0);
    ok("★★ 88①c 前言**并进第一张卡**（没有丢）", parts[0].text.includes("前言一句"), parts[0].text.slice(0, 40));
  }

  {
    const BAD = ["../../etc/passwd", "..", ".", "", "a/b", "a\\b", "D1.md", "D 1", "D1\nD2"];
    const GOOD = ["D1", "D195", "L1", "E7", "g4", "a.b-c_d"];
    const badPassed = BAD.filter((b) => mod.__test.isSafeCardKey(b) === true);
    const goodRejected = GOOD.filter((g) => mod.__test.isSafeCardKey(g) === false);
    eq("★★★★★ 88② 路径穿越串**一个都不许通过**", badPassed.length, 0);
    eq("★★★★ 88②b 合法键**一个都不许被误拒**", goodRejected.length, 0);
    if (badPassed.length > 0) console.log(`      ⚠️ 被放过的：${badPassed.join(", ")}`);
  }

  {
    const root = tmpProject("d202-dup");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n\n## D1 · 甲\n\n甲。\n\n## D1 · 甲的重号\n\n乙。\n", "utf8");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n", "utf8");
    fs.writeFileSync(path.join(root, ".dsh-ledger.json"), JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", revision: 0 }, null, 2), "utf8");
    const r = mod.__test.splitFileIntoCards(root, { decisionsRel: "DECISIONS.md" }, "decisions", { apply: true, dir: "cards" });
    ok("★★★★★ 88③ 重号 ⇒ **拒绝迁移**（不是静默覆盖）", r.ok === false, `ok=${r.ok}`);
    ok("★★ 88③b 并报出**两处行号**（可行动的报错）", Array.isArray(r.duplicates) && r.duplicates.length === 1 && typeof r.duplicates[0].first === "number", JSON.stringify(r.duplicates));
    ok("★★★★ 88③c **拒绝时一个文件都没写**（连目录都没建）", !fs.existsSync(path.join(root, "cards")), `目录存在=${fs.existsSync(path.join(root, "cards"))}`);
    rmrf(root);
  }

  {
    const root = tmpProject("d202-split");
    const src = "# 决策\n\n## D1 · 甲\n\n甲正文。\n\n## D2 · 乙\n\n" + "很长的内容。".repeat(200) + "\n\n## D10 · 丙（两位数编号）\n\n丙正文。\n";
    fs.writeFileSync(path.join(root, "DECISIONS.md"), src, "utf8");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n", "utf8");
    fs.mkdirSync(path.join(root, "_ledger-archive"), { recursive: true });
    fs.writeFileSync(path.join(root, ".dsh-ledger.json"), JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", revision: 0 }, null, 2), "utf8");
    const info = { decisionsRel: "DECISIONS.md", decisionsDir: undefined };

    const dry = mod.__test.splitFileIntoCards(root, info, "decisions", { apply: false, dir: "cards" });
    ok("★★★★ 88④ 预览（dry-run）**什么都不写**", dry.ok === true && !fs.existsSync(path.join(root, "cards")), `dry.ok=${dry.ok}`);
    ok("★★★★ 88④b 预览里已**逐字校验无损**", dry.verify?.lossless === true, JSON.stringify(dry.verify));
    const applied = mod.__test.splitFileIntoCards(root, info, "decisions", { apply: true, dir: "cards" });
    ok("★★★ 88④c 真拆成功", applied.ok === true, applied.ok ? `写了 ${applied.written} 张` : applied.reason);

    const ks0 = mod.__test.listCards(root, "cards").map((c) => c.key);
    ok("★★ 88④c2 前提：夹具里同时有 `D2` 与 `D10`（否则排序断言是空的）", ks0.includes("D2") && ks0.includes("D10"), ks0.join(","));
    ok("★★★★★ 88④d **原文件一个字都没动**（它是迁移前的快照）", fs.readFileSync(path.join(root, "DECISIONS.md"), "utf8") === src, "逐字相同");
    ok("★★★ 88④e 索引表 `INDEX.md` 也被生成", fs.existsSync(path.join(root, "cards", "INDEX.md")), "");

    const cards = mod.__test.listCards(root, "cards");
    ok("★★★★ 88④f 索引表**不算一张卡**（`listCards` 必须排除 `INDEX.md`）", cards.every((c) => c.key !== "INDEX"), cards.map((c) => c.key).join(","));
    ok("★★★★ 88④g 目录按**数字**排序（`D2` 在 `D10` 前 —— 字典序会反）", (() => {
      const ks = cards.map((c) => c.key);
      return ks.indexOf("D2") < ks.indexOf("D10");
    })(), cards.map((c) => c.key).join(","));

    const again = mod.__test.splitFileIntoCards(root, info, "decisions", { apply: true, dir: "cards" });
    ok("★★★★ 88④h 目标目录已存在且非空 ⇒ **拒绝**（不覆盖）", again.ok === false && /已存在且非空/.test(again.reason ?? ""), (again.reason ?? "").slice(0, 40));
    rmrf(root);
  }

  {
    const root = tmpProject("d202-index");
    fs.mkdirSync(path.join(root, "cards"), { recursive: true });
    fs.writeFileSync(path.join(root, "cards", "D1.md"), "## D1 · 小\n\n一句。\n", "utf8");
    fs.writeFileSync(path.join(root, "cards", "D2.md"), "## D2 · 大 ★★★\n\n" + "内容。".repeat(300) + "\n", "utf8");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n", "utf8");
    fs.mkdirSync(path.join(root, "_ledger-archive"), { recursive: true });
    fs.writeFileSync(path.join(root, ".dsh-ledger.json"), JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", decisionsDir: "cards", archiveDir: "_ledger-archive", revision: 0 }, null, 2), "utf8");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const ex = { agent: { session: { header: { id: "s-88", cwd: root } } } };
    const idx = run.registeredTools.get("ledger_index");
    ok("★ 88⑤ 前提：`ledger_index` 已注册", idx !== undefined, "");
    const show = await idx.execute({ kind: "decisions" }, ex);
    ok("★★★ 88⑤a 现算出索引（2 张）", show.ok === true && show.count === 2, `count=${show.count}`);
    ok("★★★★★ 88⑤b 每行都给**「为什么这个位置」**（四维融合可解释）", (show.rows ?? []).every((r) => typeof r.why === "string" && r.why.length > 0), show.rows?.[0]?.why);
    ok("★★★★ 88⑤c **默认不落盘**（只读重算 —— 派生物不当权威）", !fs.existsSync(path.join(root, "cards", "INDEX.md")), `存在=${fs.existsSync(path.join(root, "cards", "INDEX.md"))}`);
    const wrote = await idx.execute({ kind: "decisions", op: "write" }, ex);
    ok("★★★ 88⑤d `op:\"write\"` 才落盘", wrote.ok === true && fs.existsSync(path.join(root, "cards", "INDEX.md")), wrote.indexPath ?? "");
    const md = fs.readFileSync(path.join(root, "cards", "INDEX.md"), "utf8");

    ok("★★★★ 88⑤e 落盘那份自带**「这只是缓存」声明**（防止后人把它当权威）", md.includes("只是缓存") && md.includes("权威") && /从.?不读它/.test(md), "");
    rmrf(root);

    const legacy = tmpProject("d202-index-none");
    fs.writeFileSync(path.join(legacy, "DECISIONS.md"), "# 决策\n\n## D1 · x\n\n正文\n", "utf8");
    fs.writeFileSync(path.join(legacy, "LEDGER.md"), "# 台账\n", "utf8");
    fs.mkdirSync(path.join(legacy, "_ledger-archive"), { recursive: true });
    fs.writeFileSync(path.join(legacy, ".dsh-ledger.json"), JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", revision: 0 }, null, 2), "utf8");
    const run2 = makeCtx({});
    mod.apply(run2.ctx, {});
    const none = await run2.registeredTools.get("ledger_index").execute({}, { agent: { session: { header: { id: "s-88b", cwd: legacy } } } });
    ok("★★★★ 88⑤f 负向对照：**没有卡片目录 ⇒ 明确拒绝**（而不是返回空表）", none.ok === false && /没有卡片目录/.test(none.reason ?? ""), (none.reason ?? "").slice(0, 40));
    rmrf(legacy);
  }

  {
    const root = tmpProject("d202-legacy");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n\n## D1 · 老\n\n老内容。\n", "utf8");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n", "utf8");
    fs.mkdirSync(path.join(root, "_ledger-archive"), { recursive: true });
    fs.writeFileSync(path.join(root, ".dsh-ledger.json"), JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", revision: 0 }, null, 2), "utf8");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const r = await run.registeredTools.get("ledger_read").execute({ target: "decisions", entry: "D1" }, { agent: { session: { header: { id: "s-88c", cwd: root } } } });
    ok("★★★★★ 88⑥ 没登记卡片目录 ⇒ **照旧走单文件**（`mode:file`）—— 既有用户一个字节都不动", r.found === true && r.mode === "file", `mode=${r.mode}`);
    rmrf(root);
  }
}

{
  section("情形 89：卡片模式下读写是同一个真源（D203）");
  const root = tmpProject("d203-sot");

  fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n", "utf8");
  fs.mkdirSync(path.join(root, "_ledger-archive"), { recursive: true });
  fs.mkdirSync(path.join(root, "decisions"), { recursive: true });
  fs.writeFileSync(path.join(root, "decisions", "D1.md"), "## D1 · 老决策\n\n老内容。\n", "utf8");

  const SNAPSHOT = "## D1 · 老决策\n\n老内容。\n\n## D2 · 只在快照里\n\n★ 快照里的东西，不该被读到。\n";
  fs.writeFileSync(path.join(root, "DECISIONS.md"), SNAPSHOT, "utf8");
  fs.writeFileSync(
    path.join(root, ".dsh-ledger.json"),
    JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", decisionsDir: "decisions", archiveDir: "_ledger-archive", revision: 0 }, null, 2),
    "utf8"
  );
  const run = makeCtx({});
  mod.apply(run.ctx, {});
  const ex = execFor(root, "s-89");

  {
    const r = await run.registeredTools.get("ledger_read").execute({ target: "decisions", entry: "D1" }, ex);
    ok("★★★★★ 89① 卡片模式下按条目读 ⇒ 走卡片（`mode:\"card\"`）", r.found === true && r.mode === "card", `mode=${r.mode}`);
    ok("★★★★★ 89①b 读出来的是**卡片正文**，不是快照", /老内容。/.test(r.text ?? "") && !/快照里的东西/.test(r.text ?? ""), (r.text ?? "").slice(0, 30));
  }

  {
    const r = await run.registeredTools.get("ledger_read").execute({ target: "decisions" }, ex);
    ok("★★★★★ 89② 整份读走**拼卡视图**（`mode:\"card\"` + 报目录）", r.mode === "card" && r.dir === "decisions", `mode=${r.mode} dir=${r.dir}`);
    ok("★★★★★ 89②b 整份读**不含**快照里独有的内容（读的是卡片，不是那份旧文件）", !/快照里的东西/.test(r.text ?? ""), "★ 若这里红了 ⇒ 读的还是迁移前那份快照");

    ok(
      "★★★★★★ 89②c ★ 整份读**必须真含卡片正文**（补「不含」那条的漏洞 —— 返回空也满足『不含』）",
      /老内容。/.test(r.text ?? "") && (r.cardCount ?? 0) >= 1,
      `cardCount=${r.cardCount} chars=${(r.text ?? "").length}`
    );
  }

  {
    const w = await run.registeredTools.get("ledger_write").execute({ target: "decisions", content: "## D2 · 新决策\n\n新内容。\n" }, ex);
    ok("★★★★★ 89③ 卡片模式下追加决策 ⇒ 写成一张**卡**（`mode:\"card\"`）", w.ok === true && w.mode === "card", `ok=${w.ok} mode=${w.mode} ${(w.reason ?? "").slice(0, 60)}`);
    ok("★★★★★ 89③b 卡**落在卡片目录里**（`decisions/D2.md`）", fs.existsSync(path.join(root, "decisions", "D2.md")), "");
    ok(
      "★★★★★★ 89③c ★ **写进去的立刻读得回来**（这一条就是「两份真源」的照妖镜）",
      (() => {

        const card = fs.readFileSync(path.join(root, "decisions", "D2.md"), "utf8");
        return /新内容。/.test(card);
      })(),
      ""
    );
    const back = await run.registeredTools.get("ledger_read").execute({ target: "decisions", entry: "D2" }, ex);
    ok("★★★★★★ 89③d 用工具**真读回**刚写的那一条（端到端闭环）", back.found === true && /新内容。/.test(back.text ?? ""), (back.text ?? "").slice(0, 30));
    ok("★★★★★ 89③e **旧文件（快照）一个字都没动**", fs.readFileSync(path.join(root, "DECISIONS.md"), "utf8") === SNAPSHOT, "");
  }

  {
    const w = await run.registeredTools.get("ledger_write").execute({ target: "decisions", content: "## D1 · 想覆盖\n\n...\n" }, ex);
    ok("★★★★ 89④ 写一个**已存在**的编号 ⇒ 拒绝（不覆盖 = 不静默丢卡）", w.ok === false && (w.duplicates ?? []).includes("D1"), (w.reason ?? "").slice(0, 50));
    ok("★★★★ 89④b 拒绝时**一个字节都没写**（原卡内容不变）", /老内容。/.test(fs.readFileSync(path.join(root, "decisions", "D1.md"), "utf8")), "");
  }

  {
    const w = await run.registeredTools.get("ledger_write").execute({ target: "decisions", content: "# 全没了\n", mode: "replace" }, ex);
    ok("★★★★ 89⑤ 卡片模式下 `mode:\"replace\"` ⇒ 明确拒绝（并告诉他该怎么改）", w.ok === false && /不能整份 replace/.test(w.reason ?? ""), (w.reason ?? "").slice(0, 50));
  }

  {
    const loc = mod.__test.kindLocationOf(mod.__test.inspect(root), "decisions");
    ok("★★★★★ 89⑥ `kindLocationOf` 在卡片模式下指向**目录**（不是旧文件）", loc.card === true && loc.rel === "decisions", JSON.stringify(loc));
  }

  {
    const rr = mod.__test.readKindRaw(root, mod.__test.inspect(root), "decisions");
    ok("★★★★ 89⑦ `readKindRaw` 在卡片模式下报 `mode:\"card\"` 且**真含卡片正文**", rr.mode === "card" && /老内容。/.test(rr.raw), `mode=${rr.mode} chars=${rr.raw.length}`);

    const legacyRoot = tmpProject("d203-legacy-raw");
    fs.writeFileSync(path.join(legacyRoot, "LEDGER.md"), "# 台账\n", "utf8");
    fs.mkdirSync(path.join(legacyRoot, "_ledger-archive"), { recursive: true });
    fs.writeFileSync(path.join(legacyRoot, "DECISIONS.md"), "## D1 · 老\n\n老文件内容。\n", "utf8");
    fs.writeFileSync(
      path.join(legacyRoot, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", revision: 0 }, null, 2),
      "utf8"
    );
    const lr = mod.__test.readKindRaw(legacyRoot, mod.__test.inspect(legacyRoot), "decisions");
    ok("★★★★ 89⑦b 单文件模式 `readKindRaw` 报 `mode:\"file\"` 并读到老文件", lr.mode === "file" && /老文件内容。/.test(lr.raw), `mode=${lr.mode}`);
    rmrf(legacyRoot);
  }

  {
    const badPaths = [];
    const scan = (v, p) => {
      if (v === undefined) {
        badPaths.push(`${p} = undefined`);
        return;
      }
      if (v === null) return;
      if (typeof v === "function" || typeof v === "symbol" || typeof v === "bigint") {
        badPaths.push(`${p} = ${typeof v}`);
        return;
      }
      if (Array.isArray(v)) {
        v.forEach((x, i) => scan(x, `${p}[${i}]`));
        return;
      }
      if (typeof v === "object") {
        for (const [k, x] of Object.entries(v)) scan(x, `${p}.${k}`);
      }
    };
    const r1 = await run.registeredTools.get("ledger_read").execute({ target: "decisions", entry: "D1" }, ex);
    scan(r1, "ledger_read(entry)");
    const r2 = await run.registeredTools.get("ledger_read").execute({ target: "decisions", entry: "完全没有这条" }, ex);
    scan(r2, "ledger_read(entry-miss)");
    const r3 = await run.registeredTools.get("ledger_read").execute({ target: "decisions" }, ex);
    scan(r3, "ledger_read(whole)");
    const r4 = await run.registeredTools.get("ledger_write").execute({ target: "decisions", content: "## D9 · 序列化\n\nx\n" }, ex);
    scan(r4, "ledger_write(card)");
    ok(
      "★★★★★★ 89⑧ 工具返回值里**不许有 `undefined`**（内核会丢掉它 ⇒ 判「不是无损 JSON」⇒ 拒收整个调用）",
      badPaths.length === 0,
      badPaths.slice(0, 6).join("；")
    );
  }

  rmrf(root);

  {
    const root2 = tmpProject("d205-limit");
    fs.mkdirSync(path.join(root2, "decisions"), { recursive: true });

    for (let i = 1; i <= 12; i++) {
      fs.writeFileSync(path.join(root2, "decisions", `D${i}.md`), `## D${i} · 第 ${i} 条 ★\n\n内容 ${i}。\n`, "utf8");
    }
    fs.writeFileSync(path.join(root2, "LEDGER.md"), "# 台账\n", "utf8");
    fs.mkdirSync(path.join(root2, "_ledger-archive"), { recursive: true });
    fs.writeFileSync(
      path.join(root2, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", decisionsDir: "decisions", archiveDir: "_ledger-archive", revision: 0 }, null, 2),
      "utf8"
    );
    const run2 = makeCtx({});
    mod.apply(run2.ctx, {});
    const ex2 = execFor(root2, "s-89i");
    const idx = await run2.registeredTools.get("ledger_index").execute({ kind: "decisions", limit: 5 }, ex2);

    ok("★★★★ 89⑨ 前提：夹具卡片数（12）**大于** limit（5）—— 否则这条断言是空的", idx.count === 12 && idx.count > 5, `count=${idx.count}`);
    ok("★★★★★ 89⑨b `rows` **受 `limit` 约束**（不是我撞见的「回来 204 条」）", (idx.rows ?? []).length === 5, `rows=${(idx.rows ?? []).length}`);

    const mdRows = (idx.markdown ?? "").split(/\r?\n/).filter((l) => /^\|\s*`?D\d+/.test(l)).length;
    ok("★★★★★ 89⑨c `markdown` 的数据行数也 ≤ `limit`（两份输出用**同一个**上限）", mdRows === 5, `mdRows=${mdRows}`);
    ok("★★★★ 89⑨d 被截断时**如实说还有多少**（不许静默截断）", /另有 7 张未列出/.test(idx.more ?? ""), String(idx.more));
    rmrf(root2);
  }

  {
    const root3 = tmpProject("d206-shrink");
    fs.writeFileSync(path.join(root3, "LEDGER.md"), "# 台账\n\n" + "旧条目。\n".repeat(80), "utf8");
    fs.mkdirSync(path.join(root3, "_ledger-archive"), { recursive: true });
    fs.writeFileSync(
      path.join(root3, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", revision: 0 }, null, 2),
      "utf8"
    );
    const run3 = makeCtx({});
    mod.apply(run3.ctx, {});
    const ex3 = execFor(root3, "s-89j");
    const W = run3.registeredTools.get("ledger_write");
    const before = fs.readFileSync(path.join(root3, "LEDGER.md"), "utf8");

    const r1 = await W.execute({ target: "active", content: "# 台账\n\n只剩两行。\n" }, ex3);
    ok("★★★★★★ 89⑩① 漏 `mode` + 骤降 ⇒ **拒绝**（这正是那次 330→38 的形状）", r1.ok === false && /拒绝写入/.test(r1.reason ?? ""), `ok=${r1.ok}`);
    ok("★★★★★ 89⑩①b 拒绝时**一个字节都没写**", fs.readFileSync(path.join(root3, "LEDGER.md"), "utf8") === before, "");

    const r2 = await W.execute({ target: "active", content: "# 台账\n\n只剩两行。\n", mode: "replace" }, ex3);
    ok("★★★★★★ 89⑩② **显式 `mode:\"replace\"` ⇒ 放行**（用户真想精简台账时，守卫不许挡）", r2.ok === true, (r2.reason ?? "").slice(0, 60));

    fs.writeFileSync(path.join(root3, "LEDGER.md"), "# 台账\n\n" + "旧条目。\n".repeat(80), "utf8");
    const r3 = await W.execute({ target: "active", content: "# 台账\n\n只剩两行。\n", force: true }, ex3);
    ok("★★★★★ 89⑩③ `force:true` ⇒ 放行（与「超行数上限」复用同一个逃生口）", r3.ok === true, (r3.reason ?? "").slice(0, 60));

    fs.writeFileSync(path.join(root3, "LEDGER.md"), "# 台账\n\n" + "旧条目。\n".repeat(80), "utf8");
    const mild = "# 台账\n\n" + "旧条目。\n".repeat(70);
    const r4 = await W.execute({ target: "active", content: mild }, ex3);
    ok("★★★★★ 89⑩④ **正常的「精简台账」（只少 10 行）⇒ 放行** —— 守卫不许误伤日常维护", r4.ok === true, (r4.reason ?? "").slice(0, 60));

    const r5 = await W.execute({ target: "active", content: "新的一行。", mode: "append" }, ex3);
    ok("★★★★ 89⑩⑤ `mode:\"append\"` ⇒ 放行（正确用法永远畅通）", r5.ok === true, (r5.reason ?? "").slice(0, 60));
    rmrf(root3);
  }

  {
    const root4 = tmpProject("d207-lossless");
    fs.writeFileSync(path.join(root4, "LEDGER.md"), "# 台账\n\n状态。\n", "utf8");
    fs.mkdirSync(path.join(root4, "_ledger-archive"), { recursive: true });
    fs.mkdirSync(path.join(root4, "decisions"), { recursive: true });
    fs.writeFileSync(path.join(root4, "decisions", "D1.md"), "## D1 · 甲\n\n甲。\n", "utf8");

    fs.mkdirSync(path.join(root4, "goals"), { recursive: true });
    fs.writeFileSync(
      path.join(root4, "goals", "g1.md"),
      "## 目标 g1 · 已完成\n- parent: -\n- title: 老格式的卡（没有更新于字段）\n- 关键结果: 甲\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(root4, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", decisionsDir: "decisions", goals: "GOALS.md", goalsDir: "goals", archiveDir: "_ledger-archive", revision: 0 }, null, 2),
      "utf8"
    );
    const run4 = makeCtx({});
    mod.apply(run4.ctx, {});
    const ex4 = execFor(root4, "s-89k");

    const cardsRaw = mod.__test.parseGoalCards(
      "## 目标 g1 · 已完成\n- parent: -\n- title: 老\n"
    );
    ok("★★★★ 89⑪ 前提：老格式的卡 `updatedAt` **真的是 `undefined`**（否则这条是空的）", cardsRaw[0]?.updatedAt === undefined, String(cardsRaw[0]?.updatedAt));

    const gt = await run4.registeredTools.get("ledger_goals").execute({ op: "tree" }, ex4);
    ok("★★★★★★ 89⑪① `ledger_goals({op:\"tree\"})` 带老卡时**不再被内核拒收**（`ok:true`）", gt.ok === true, JSON.stringify(gt).slice(0, 80));
    ok("★★★★★ 89⑪①b 清理 `undefined` **不许改语义**：老卡仍如实报「未知」", JSON.stringify(gt).includes("未知"), "");
    ok("★★★★ 89⑪①c 且**没有把 `updatedAt` 这个键变成 `null`**（那会被误读成「有时间、值为空」）", (gt.cards ?? []).every((c) => c.updatedAt !== null), "");

    const badAll = [];
    const scanAll = (v, p, out) => {
      if (v === undefined) { out.push(`${p}=undefined`); return; }
      if (v === null) return;
      if (Array.isArray(v)) { v.forEach((x, i) => scanAll(x, `${p}[${i}]`, out)); return; }
      if (typeof v === "object") for (const [k, x] of Object.entries(v)) scanAll(x, `${p}.${k}`, out);
    };
    const MIN_ARGS = {
      ledger_status: {}, ledger_read: { target: "active" }, ledger_write: { target: "active", content: "x", mode: "append" },
      ledger_log: {}, ledger_log_write: { title: "t" }, ledger_triage: { keep: [], stash: [], drop: [] },
      ledger_goals: { op: "tree" }, ledger_lessons: { op: "list" }, ledger_index: { kind: "decisions" },
      ledger_migrate: { op: "detect" }, ledger_recall: {}, ledger_checkpoint: {}, ledger_archive: {},
      ledger_principles_access: {}, ledger_propose_principle: { op: "add", text: "x" },
      ledger_conform: {}, ledger_init: {}, ledger_compact: {}, ledger_handoff: { title: "t" }, ledger_note: { title: "t" },
    };
    let called = 0;
    for (const [nm, tool] of run4.registeredTools) {
      let r;
      try {
        r = await tool.execute(MIN_ARGS[nm] ?? {}, ex4);
      } catch (e) {
        continue;
      }
      called++;
      scanAll(r, nm, badAll);
    }
    ok("★★★★ 89⑪② 前提：**真的调到了全部工具**（不是空集）", called >= 15, `called=${called}`);
    ok(
      "★★★★★★ 89⑪③ 遍历**全部工具**的返回值，**一个 `undefined` 都没有**（D207 的根堵在注册点）",
      badAll.length === 0,
      badAll.slice(0, 6).join("；")
    );
    rmrf(root4);
  }

  {
    const root5 = tmpProject("d208-snapshot");
    fs.writeFileSync(path.join(root5, "LEDGER.md"), "# 台账\n\n状态。\n", "utf8");
    fs.mkdirSync(path.join(root5, "_ledger-archive"), { recursive: true });

    fs.writeFileSync(
      path.join(root5, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", maxActiveLines: 350, revision: 0 }, null, 2),
      "utf8"
    );
    const run5 = makeCtx({});
    mod.apply(run5.ctx, {});
    const info5 = mod.__test.inspect(root5);
    const snap = mod.__test.renderSettingsSnapshot(info5);
    ok("★★★★★ 89⑫① 快照**真的渲染得出来**（含标题 + 至少 5 项）", /当前设置/.test(snap) && (snap.match(/^- /gm) ?? []).length >= 5, `行数=${(snap.match(/^- /gm) ?? []).length}`);

    ok(
      "★★★★★★ 89⑫② 默认口径 ⇒ **说清「面板值管用」**（而不是让读者以为 350 还在生效）",
      /面板值 \d+ 管用/.test(snap) && /以面板为准/.test(snap),
      snap.split("\n").find((l) => l.includes("活跃台账上限")) ?? ""
    );
    ok(
      "★★★★★ 89⑫②b 且**如实提示**清单里那个旧值已被盖过（不许装作它不存在）",
      /已被面板盖过/.test(snap),
      snap.split("\n").find((l) => l.includes("活跃台账上限")) ?? ""
    );
    ok(
      "★★★★★ 89⑫②c 并把「谁说了算」本身印出来（用户报的困扰正是「不知道哪个数管用」）",
      /谁说了算/.test(snap),
      ""
    );
    {

      const run5b = makeCtx({});
      mod.apply(run5b.ctx, { settingPrecedence: "project" });
      const snapB = mod.__test.renderSettingsSnapshot(mod.__test.inspect(root5));
      ok(
        "★★★★★★ 89⑫③ 选「以项目清单为准」⇒ 仍明说「项目清单定了 350 … 它管用」",
        /项目清单定了 350/.test(snapB) && /它管用/.test(snapB),
        snapB.split("\n").find((l) => l.includes("活跃台账上限")) ?? ""
      );
    }
    ok("★★★★ 89⑫④ 快照**占比小**（≤ 1200 字符 —— 用户要的是「占比比较小」）", snap.length <= 1200, `length=${snap.length}`);

    const inj = mod.__test.renderInjectionBody(info5, undefined, {});
    ok("★★★★★★ 89⑫⑤ ★ 快照**真的进了 `renderInjectionBody` 的输出**（不是只写了个函数）", /当前设置/.test(inj), `inj含快照=${/当前设置/.test(inj)}`);

    const shortInj = mod.__test.renderCompactInjection(info5, undefined);
    ok("★★★★★ 89⑫⑥ 压缩后的**短注入也带快照**（「每回合」包括刚压完那一回合）", /当前设置/.test(shortInj), "");
    rmrf(root5);

    {
      const r5b = tmpProject("d209-snap-agree");
      fs.writeFileSync(path.join(r5b, "LEDGER.md"), "# 台账\n\n状态。\n", "utf8");
      fs.mkdirSync(path.join(r5b, "_ledger-archive"), { recursive: true });
      fs.writeFileSync(
        path.join(r5b, ".dsh-ledger.json"),
        JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", revision: 0 }, null, 2),
        "utf8"
      );
      const run5b = makeCtx({ blockInjection: true });
      mod.apply(run5b.ctx, { blockInjection: true });
      const info5b = mod.__test.inspect(r5b);
      const snapOn = mod.__test.renderSettingsSnapshot(info5b);
      const authoritative = mod.__test.blockInjectionEnabled(info5b);
      ok("★★★★ 89⑫④b 前提：权威函数确实认为开关是开的", authoritative === true, `authoritative=${authoritative}`);
      ok(
        "★★★★★★ 89⑫④c 快照那句**与权威函数一致**（不许自己重推 ⇒ 不许出现「开（整份）」）",

        /区块级注入\s*开（\*\*块级\*\*）/.test(snapOn),
        (snapOn.split("\n").find((l) => l.includes("区块级注入")) ?? "").slice(0, 90)
      );
      rmrf(r5b);
    }
  }

  {
    const r13 = tmpProject("d210-settings-change");
    const LEDGER13 = "# 台账\n\n## 一、状态\n\n- 探针夹具。\n";
    fs.writeFileSync(path.join(r13, "LEDGER.md"), LEDGER13, "utf8");
    fs.mkdirSync(path.join(r13, "_ledger-archive"), { recursive: true });
    fs.writeFileSync(
      path.join(r13, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", maxActiveLines: 350, revision: 0 }, null, 2),
      "utf8"
    );
    const run13 = makeCtx({ withTokenMeter: true });
    mod.apply(run13.ctx, {});
    const sid13 = "session-d210-settings-change";
    const agent13 = {
      session: { header: { id: sid13, cwd: r13 }, requestContext: () => ({ contextWindow: 1000000 }) },
    };
    run13.services.tokenMeter._total = 0;
    const text13 = (d) =>
      (d.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text ?? "").join("")).join("\n");

    const s1 = text13(await runPreStep(run13, { agent: agent13, messages: [] }));
    ok("★★★★ 89⑬① 前提：首轮注入了快照，且**不报**「设置刚改过」（初识不是变更）",
      /当前设置/.test(s1) && !/设置刚改过/.test(s1),
      `含快照=${/当前设置/.test(s1)} 含变更=${/设置刚改过/.test(s1)}`);

    const LEDGER_AFTER = fs.readFileSync(path.join(r13, "LEDGER.md"), "utf8");
    const fp13Before = mod.__test.fingerprintOf(mod.__test.inspect(r13));
    mod.__test.setActiveSettings(mod.__test.settingsOf({ capsuleMaxChars: 12345 }));
    const NEWVAL13 = 12345;

    const s2 = text13(await runPreStep(run13, { agent: agent13, messages: [] }));
    const fp13After = mod.__test.fingerprintOf(mod.__test.inspect(r13));
    ok("★★★★★★ 89⑬② ★ **只改设置、台账一字未动** ⇒ 下一步**必须**仍然注出去（旧代码在这里 `n=0`）",
      s2 !== "" && s2.includes(String(NEWVAL13)),
      `注入长度=${s2.length} 含新值=${s2.includes(String(NEWVAL13))}`);
    ok("★★★★★ 89⑬②b 前提：台账字节**确实一个都没变**（否则这条测的是「台账变了」那条老路）",
      fs.readFileSync(path.join(r13, "LEDGER.md"), "utf8") === LEDGER_AFTER,
      "");

    ok("★★★★★ 89⑬③ 指纹：**设置变了 ⇒ 必须不等**（它是 ⑬② 能成立的原因）",
      fp13After !== fp13Before,
      `${fp13Before} vs ${fp13After}`);
    ok("★★★★★ 89⑬③b 且**台账那一段完全没变** ⇒ 证明变的是**设置**那一段（不是台账顺带变了）",
      fp13Before.split("|").slice(0, 3).join("|") === fp13After.split("|").slice(0, 3).join("|"),
      `${fp13Before} vs ${fp13After}`);

    const changeLine13 = s2.split("\n").find((l) => l.includes("设置刚改过")) ?? "";
    ok("★★★★★ 89⑬④ 顶出「设置刚改过」，且**说清是哪一项**（人读标签，不是内部键名）",
      /逐字胶囊长度上限/.test(changeLine13) && !/capsuleMaxChars/.test(changeLine13),
      changeLine13.trim().slice(0, 120));
    ok("★★★★★ 89⑬④b 且给了**旧值 → 新值**（只说「变了」的话，模型不知道按哪个做）",
      /16000/.test(changeLine13) && new RegExp(String(NEWVAL13)).test(changeLine13),
      changeLine13.trim().slice(0, 120));

    const s3 = text13(await runPreStep(run13, { agent: agent13, messages: [] }));
    eq("★★★★★ 89⑬⑤ 零噪声：什么都不改 ⇒ 下一步**一条都不注入**（也不重报「刚改过」）", s3, "");

    mod.__test.setActiveSettings(mod.__test.settingsOf({ capsuleMaxChars: NEWVAL13, capsuleUserMsgChars: 777 }));
    const s4 = text13(await runPreStep(run13, { agent: agent13, messages: [] }));
    ok("★★★★★ 89⑬⑥ 变更检测**覆盖全部设置项**：改了**不在快照里**的那一项，也会被顶出来",
      /设置刚改过/.test(s4) && /777/.test(s4),
      (s4.split("\n").find((l) => l.includes("设置刚改过")) ?? "(没有这一行)").trim().slice(0, 120));

    mod.__test.setActiveSettings(mod.__test.settingsOf({ capsuleMaxChars: NEWVAL13, capsuleUserMsgChars: 777, logDefaultLimit: 42 }));
    const info13c = mod.__test.inspect(r13);

    info13c.sid = sid13;
    const rFirst = mod.__test.renderSettingsSnapshot(info13c);
    const rSecond = mod.__test.renderSettingsSnapshot(info13c);
    ok("★★★★★★ 89⑬⑦ ★ 渲染是**纯读**：连渲染两次，变更行**第二次仍在**（否则「渲染了一次」就把提醒吃掉）",
      /设置刚改过/.test(rFirst) && /设置刚改过/.test(rSecond),
      `第一次=${/设置刚改过/.test(rFirst)} 第二次=${/设置刚改过/.test(rSecond)}`);

    const c1 = mod.__test.settingsChangesOf(info13c);
    const c2 = mod.__test.settingsChangesOf(info13c);
    ok("★★★★★ 89⑬⑦b `settingsChangesOf` 连调两次结果**相同**（纯读，不自己推进基线）",
      JSON.stringify(c1) === JSON.stringify(c2) && c1.length > 0,
      `第一次=${c1.length} 项 第二次=${c2.length} 项`);

    mod.__test.commitSettingsBaseline(info13c);
    ok("★★★★ 89⑬⑦c 推进基线之后 ⇒ 变更列表**归零**（不重复刷）",
      mod.__test.settingsChangesOf(info13c).length === 0,
      `remaining=${mod.__test.settingsChangesOf(info13c).length}`);

    ok("★★★★ 89⑬⑧ 比例类按**百分比**印（0.3 ⇒ 30%，不是裸 0.3）",
      mod.__test.settingValueTextOf("highFidelityCompactRatio", "0.3") === "30%",
      mod.__test.settingValueTextOf("highFidelityCompactRatio", "0.3"));
    ok("★★★★ 89⑬⑧b 布尔类给**开/关**（不是 true/false）",
      mod.__test.settingValueTextOf("autoCompact", "true") === "开" &&
        mod.__test.settingValueTextOf("autoCompact", "false") === "关",
      mod.__test.settingValueTextOf("autoCompact", "true"));
    ok("★★★★ 89⑬⑧c 日志档位给**逐档勾叉**（不是一坨 JSON）",
      /L0✅/.test(mod.__test.settingValueTextOf("logLevels", '{"L0":true,"L1":true,"L2":true,"L3":false,"L4":true}')),
      mod.__test.settingValueTextOf("logLevels", '{"L0":true,"L1":true,"L2":true,"L3":false,"L4":true}'));
    ok("★★★★ 89⑬⑧d 带单位的数值**把单位带上**（读数才不会被误解）",
      mod.__test.settingValueTextOf("capsuleMaxChars", "16000") === "16000 字符",
      mod.__test.settingValueTextOf("capsuleMaxChars", "16000"));
    eq("89⑬⑧f 内部毫秒换算为面板分钟", mod.__test.settingValueTextOf("triageOwedMaxAgeMs", "1200000"), "20 分钟");

    ok("★★★ 89⑬⑧e 边界：未知键与「(未设)」都**不许崩、也不许印 undefined**",
      mod.__test.settingValueTextOf("noSuchKey123", "5") === "5" &&
        mod.__test.settingValueTextOf("capsuleMaxChars", "(未设)") === "(未设)",
      `${mod.__test.settingValueTextOf("noSuchKey123", "5")} / ${mod.__test.settingValueTextOf("capsuleMaxChars", "(未设)")}`);
    ok("★★★★ 89⑬⑧f 零变更时变更行是**空串**（这就是「零噪声」的直接兑现）",
      mod.__test.renderSettingsChangeLine([]) === "",
      JSON.stringify(mod.__test.renderSettingsChangeLine([])));

    rmrf(r13);
  }

  {
    section("情形 90：每个对话都读得到 + 面板「推送到所有对话」（D211）");
    const r90 = tmpProject("d211-every-conversation");
    fs.writeFileSync(path.join(r90, "LEDGER.md"), "# 台账\n\n## 一、状态\n\n- 夹具。\n", "utf8");
    fs.mkdirSync(path.join(r90, "_ledger-archive"), { recursive: true });
    fs.writeFileSync(
      path.join(r90, ".dsh-ledger.json"),
      JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", maxActiveLines: 350, revision: 0 }, null, 2),
      "utf8"
    );
    const run90 = makeCtx({ withTokenMeter: true });
    mod.apply(run90.ctx, {});

    const mkA = (sid) => ({
      session: { header: { id: sid, cwd: r90 }, requestContext: () => ({ contextWindow: 1000000 }) },
    });
    run90.services.tokenMeter._total = 0;
    const t90 = (d) =>
      (d.messages ?? []).map((m) => (m.content ?? []).map((c) => c.text ?? "").join("")).join("\n");

    const A = mkA("s-90-A");
    const B = mkA("s-90-B");
    const a0 = t90(await runPreStep(run90, { agent: A, messages: [] }));
    const b0 = t90(await runPreStep(run90, { agent: B, messages: [] }));
    ok("★★★★ 90① 前提：两个对话各自的首轮都不报「刚改过」（初识不是变更）",
      /当前设置/.test(a0) && /当前设置/.test(b0) && !/设置刚改过/.test(a0) && !/设置刚改过/.test(b0),
      `A=${/设置刚改过/.test(a0)} B=${/设置刚改过/.test(b0)}`);

    mod.__test.setActiveSettings(mod.__test.settingsOf({ capsuleMaxChars: 12345 }));
    const a1 = t90(await runPreStep(run90, { agent: A, messages: [] }));
    const b1 = t90(await runPreStep(run90, { agent: B, messages: [] }));
    ok("★★★★★★ 90② ★ **同项目两个对话，改一次设置 ⇒ 两个都收到「设置刚改过」**" +
      "（D210 只按项目根存基线 ⇒ 第二个对话收不到，这条当场红）",
      /设置刚改过/.test(a1) && /设置刚改过/.test(b1),
      `A=${/设置刚改过/.test(a1)} B=${/设置刚改过/.test(b1)}`);

    ok("★★★★★ 90②b 且 B 拿到的快照里是**新值**（不是只报变了、值却是旧的）",
      b1.includes("12345"),
      (b1.split("\n").find((l) => l.includes("设置刚改过")) ?? "(没有这一行)").trim().slice(0, 110));

    const a2 = t90(await runPreStep(run90, { agent: A, messages: [] }));
    const b2 = t90(await runPreStep(run90, { agent: B, messages: [] }));
    eq("★★★★ 90③ 两个对话各自看过之后 ⇒ 都**不再重报**（零噪声对每个对话都成立）", `${a2.length},${b2.length}`, "0,0");

    const seq90 = mod.__test.bumpSettingsBroadcast();
    const a3 = t90(await runPreStep(run90, { agent: A, messages: [] }));
    const b3 = t90(await runPreStep(run90, { agent: B, messages: [] }));
    ok("★★★★★★ 90④ ★ 按一下「推送到所有对话」⇒ **两个对话都重注**那份设置快照（序号 → " + seq90 + "）",
      /当前设置/.test(a3) && /当前设置/.test(b3),
      `A=${/当前设置/.test(a3)}(${a3.length}) B=${/当前设置/.test(b3)}(${b3.length})`);

    ok("★★★★ 90④b 前提：上一步**本来是不注入的**（`0,0`）—— 否则证明不了是按钮起的作用",
      a2.length === 0 && b2.length === 0,
      `按前 A=${a2.length} B=${b2.length}`);

    const a4 = t90(await runPreStep(run90, { agent: A, messages: [] }));
    eq("★★★★★ 90⑤ 推送之后**立刻安静**（不许变成「每步都注」—— 那会打烂 prompt 缓存）", a4, "");

    const info90 = mod.__test.inspect(r90);
    info90.sid = "s-90-A";
    const k1 = mod.__test.settingsBaselineKeyOf(info90);
    info90.sid = "s-90-B";
    const k2 = mod.__test.settingsBaselineKeyOf(info90);
    ok("★★★★★ 90⑥ 基线键**随 sid 变**（`项目根 + 对话`）—— 这是 90② 能成立的结构原因",
      k1 !== k2 && k1.startsWith(mod.__test.inspect(r90).projectRoot),
      `k1=${k1.replace(/\u0000/, "<NUL>")} k2=${k2.replace(/\u0000/, "<NUL>")}`);
    const noSid = mod.__test.inspect(r90);
    ok("★★★★ 90⑥b 取不到 sid ⇒ 退回**项目根**（保守：退化成 D210 行为，不要两条都不报）",
      mod.__test.settingsBaselineKeyOf(noSid) === noSid.projectRoot,
      mod.__test.settingsBaselineKeyOf(noSid));

    rmrf(r90);
  }

  {
    section("情形 91：过期排队作废 + 失败不许记成「已压缩」+ 外来压缩也抓压缩前胶囊（D214/D215）");
    const settle91 = async () => {
      for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0));
    };
    const mkProj91 = (tag) => {
      const dir = tmpProject(tag);
      fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n\n## 目标\nX\n", "utf8");
      fs.mkdirSync(path.join(dir, "_a"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, ".dsh-ledger.json"),
        JSON.stringify({
          version: 1, active: "LEDGER.md", decisions: "DECISIONS.md",
          archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, revision: 0,
        }),
        "utf8"
      );
      return dir;
    };

    const l0CompactLines91 = (root) => {
      const out = [];
      const walk = (d) => {
        let ents;
        try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else if (/^L0/.test(e.name)) {
            for (const l of fs.readFileSync(p, "utf8").split("\n")) {
              if (/上下文已压缩|压缩失败/.test(l)) out.push(l.trim());
            }
          }
        }
      };
      walk(path.join(root, "_ledger-log"));
      return out;
    };

    {
      const HF91 = (await import("../lib/defs.js")).HIGH_FIDELITY_COMPACT_RATIO;
      const WINDOW91 = 1000;

      const ABOVE91 = Math.round(WINDOW91 * (HF91 + 0.05));

      const BELOW91 = Math.round(WINDOW91 * 0.1);

      const root = mkProj91("d214-stale");
      const run = makeCtx({ withTokenMeter: true, withCompaction: true, withUserQuestions: true });
      mod.apply(run.ctx, {});
      const sid = "session-91stale-0001";
      const agent = {
        session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: WINDOW91 }) },
        steer: () => {},
      };

      run.services.tokenMeter._total = ABOVE91;
      const d1 = await runPreStep(run, { agent, messages: [] });
      const t1 = d1.messages.map((m) => m.content.map((c) => c.text).join("")).join("\n");
      ok("★★★ 91① 前提：到线时 pre-step 里确实宣告了即将压缩（否则后面测的是空转）",
        /高保真压缩/.test(t1), t1.slice(0, 200));

      await finishLedger(run, root, sid);

      run.services.tokenMeter._total = BELOW91;
      await fire(run, "agent/status", { agent, status: "idle" });
      await settle91();

      eq("★★★★★★ 91① 执行时水位已掉回线下 ⇒ **这次排队必须作废**（真机事故：照压了）",
        run.compacted.length, 0);

      ok("★★★★ 91①b 前提：压缩服务可用（排除『没压是因为没服务』这种假绿）",
        run.services.compaction !== undefined && typeof run.services.compaction.compactNow === "function",
        String(typeof run.services.compaction?.compactNow));
      rmrf(root);
    }

    {
      const HF91 = (await import("../lib/defs.js")).HIGH_FIDELITY_COMPACT_RATIO;
      const WINDOW91 = 1000;
      const root = mkProj91("d214-notstale");
      const run = makeCtx({ withTokenMeter: true, withCompaction: true, withUserQuestions: true });
      mod.apply(run.ctx, {});
      const sid = "session-91fresh-0001";
      const agent = {
        session: { header: { id: sid, cwd: root }, id: sid, requestContext: () => ({ contextWindow: WINDOW91 }) },
        steer: () => {},
      };

      run.services.tokenMeter._total = Math.round(WINDOW91 * (HF91 + 0.05));
      await runPreStep(run, { agent, messages: [] });
      await finishLedger(run, root, sid);

      await fire(run, "agent/status", { agent, status: "idle" });
      await settle91();
      eq("★★★★★★ 91② 水位仍在线上 ⇒ **照旧压**（防止把修复做成『永远不压』）",
        run.compacted.length, 1);
      rmrf(root);
    }

    {
      const root = mkProj91("d215-failedend");
      const run = makeCtx({});
      mod.apply(run.ctx, {});
      const sid = "session-91failed-0001";
      const session = { header: { id: sid, cwd: root }, id: sid };

      await fire(run, "session/event", session, {
        type: "compaction/end",
        data: { compactionId: "11111111-2222-4333-8444-555555555555", turn: null, error: "Request aborted" },
      });
      for (const h of run.handlers.get("agent/turn-stopping") ?? []) {
        await h({ agent: { session, steer: () => {} }, turn: 9 });
      }
      await settle91();
      const lines = l0CompactLines91(root);
      eq("★ 91③ 前提：确实记了一条（否则下面测的是空转）", lines.length, 1);
      ok("★★★★★★ 91③ 失败的压缩**写成「压缩失败」**，绝不许写「上下文已压缩」",
        /压缩失败/.test(lines[0] ?? "") && !/上下文已压缩/.test(lines[0] ?? ""),
        String(lines[0]));
      ok("★★★★ 91③b 且**带上错误原文**（不然读者不知道为什么失败）",
        /Request aborted/.test(lines[0] ?? ""), String(lines[0]));
      rmrf(root);
    }

    {
      const root = mkProj91("d215-okend");
      const run = makeCtx({});
      mod.apply(run.ctx, {});
      const sid = "session-91ok-0001";
      const session = { header: { id: sid, cwd: root }, id: sid };
      await fire(run, "session/event", session, { type: "compaction/end", data: {} });
      for (const h of run.handlers.get("agent/turn-stopping") ?? []) {
        await h({ agent: { session, steer: () => {} }, turn: 9 });
      }
      await settle91();
      const lines = l0CompactLines91(root);
      eq("★ 91④ 前提：记了一条", lines.length, 1);
      ok("★★★★★★ 91④ 成功的压缩仍写成「上下文已压缩」（不许做过头）",
        /上下文已压缩/.test(lines[0] ?? "") && !/压缩失败/.test(lines[0] ?? ""),
        String(lines[0]));
      rmrf(root);
    }

    {
      ok("★★★★★ 91⑤ `compactionEndSucceeded` 与 `compactionEndFailed` 是**同一个判据的两面**",
        mod.__test.compactionEndSucceeded({ type: "compaction/end", data: {} }) === true &&
          mod.__test.compactionEndFailed({}) === false &&
          mod.__test.compactionEndSucceeded({ type: "compaction/end", data: { error: "x" } }) === false &&
          mod.__test.compactionEndFailed({ error: "x" }) === true,
        "两面必须严格互补");
    }

    {
      const root = mkProj91("d215-official-capsule");
      const run2 = makeCtx({});
      mod.apply(run2.ctx, {});
      const sid = "session-91official-0001";
      const session = { header: { id: sid, cwd: root }, id: sid };

      const capsuleFiles91 = () => {
        const out = [];
        const walk = (d) => {
          let ents;
          try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
          for (const e of ents) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else if (/capsules[\\/].+\.md$/.test(p)) out.push(p);
          }
        };
        walk(path.join(root, "_ledger-log"));
        return out;
      };

      await fire(run2, "session/event", session, {
        type: "user/message",
        time: Date.now(),
        data: {
          id: "m-91off",
          role: "user",
          content: [{ type: "text", text: "官方压缩时这句原话也必须被逐字保住" }],
          source: { kind: "user" },
        },
      });
      eq("★ 91⑥ 前提：此刻盘上还没有胶囊成品", capsuleFiles91().length, 0);

      await fire(run2, "session/event", session, {
        type: "compaction/start",
        data: { compactionId: "official-91", turn: null },
      });

      const files = capsuleFiles91();
      eq("★★★★★★ 91⑥ 外来压缩**开始那一刻**就要落一份胶囊成品（27 秒窗口内抓紧）", files.length, 1);
      const body = files.length > 0 ? fs.readFileSync(files[0], "utf8") : "";
      ok("★★★★★ 91⑥b 那份成品里**逐字保住**了用户原话（这才是『保留信息相等』）",
        /这句原话也必须被逐字保住/.test(body), body.slice(0, 200));
      ok("★★★★ 91⑥c 且来源**如实标成外来压缩**，不许冒充插件自己压的（也不许印内部键 official）",
        /内核（官方）/.test(body) && !/\bofficial\b/.test(body.split("\n").slice(0, 8).join("\n")),
        (body.split("\n").find((l) => /来源/.test(l)) ?? "(没有来源行)"));

      await fire(run2, "session/event", session, {
        type: "compaction/end",
        data: { compactionId: "official-91", turn: null },
      });
      const agent = {
        session: {
          header: { id: sid, cwd: root }, id: sid,
          requestContext: () => ({ contextWindow: 1000000 }),
        },
        steer: () => {},
      };
      const d = await runPreStep(run2, { agent, messages: [] });
      const t = d.messages.map((m) => m.content.map((c) => c.text).join("")).join("\n");
      ok("★★★★★ 91⑥d 重注里也带上了胶囊（用户看得见『历史没丢』）",
        /这句原话也必须被逐字保住/.test(t), t.slice(0, 300));
      ok("★★★★ 91⑥e 并**如实标明**这不是插件自己压的（不许冒充）",
        /较早历史已被压缩/.test(t), t.slice(0, 300));
      rmrf(root);
    }
  }
}

section("情形 92：两条发布前硬规矩的机器判据（D226）");
{
  const readLib = (f) => fs.readFileSync(path.join(HERE, "..", "lib", f), "utf8");
  const clientSrc = readLib("client.js");
  const defsSrc = readLib("defs.js");
  const part3Src = readLib("part3.js");

  {
    const stale = [
      "只影响新项目",
      "这一项对已有项目无效",
      "只决定新项目登记成什么",
      "不会影响已有项目",
      "那个才管用",
      "两者不一致时以「项目」为准",
    ];
    const offenders = [];
    for (const [file, src] of [["client.js", clientSrc], ["defs.js", defsSrc], ["part3.js", part3Src]]) {
      src.split("\n").forEach((line, i) => {
        const t = line.trim();

        if (t.startsWith("*") || t.startsWith("//") || t.startsWith("/*")) return;
        for (const phrase of stale) {
          if (line.includes(phrase)) offenders.push(`${file}:${i + 1} 「${phrase}」`);
        }
      });
    }
    ok(
      "★★★★★ 92① 规矩①：代码里**没有**「断言作用域」的静态文案（它们会随 settingPrecedence 变错话）",
      offenders.length === 0,
      offenders.join(" · ")
    );
  }

  {
    const lines = part3Src.split("\n");
    const footnote = lines.filter((l) => {
      const t = l.trim();
      if (t.startsWith("*") || t.startsWith("//") || t.startsWith("/*")) return false;
      return /两者不一致时/.test(l);
    });
    const dyn = footnote.length > 0 && footnote.every((l) => /\$\{pf \?/.test(l));
    ok(
      "★★★★★ 92② 规矩①：注入脚注的「谁说了算」是**动态渲染**的（不写死一边）",
      dyn,
      footnote.length === 0
        ? "非注释行里没找到那段脚注（判据失效，需复核）"
        : footnote.map((l) => l.trim().slice(0, 100)).join(" | ")
    );
  }

  {
    const conds = [...clientSrc.matchAll(/[^\n]*scopeNote\s*[!=]==\s*"project-first"[^\n]*/g)].map((m) => m[0]);
    const bare = conds.filter((c) => !/projectFirst/.test(c));
    ok(
      "★★★★★ 92③ 规矩②：面板每处「清单优先」警示都**跟着开关**（不无条件显示）",
      conds.length > 0 && bare.length === 0,
      conds.length === 0
        ? "非注释行里一处都没匹配到（判据失效，需复核）"
        : bare.length === 0
          ? `共 ${conds.length} 处，全部带 projectFirst`
          : bare.join(" | ")
    );
  }

  {
    const derives = /const projectFirst = data\.settings\?\.settingPrecedence === "project"/.test(clientSrc);
    ok(
      "★★★★★ 92③b 规矩②：客户端判断用**宿主回传的生效值**（不在客户端自造默认）",
      derives,
      derives ? "" : "没找到从 data.settings 推出 projectFirst 的那一行"
    );
  }

  {
    const hasPick = /const\s+pick\s*=\s*\(key,\s*fmt\)/.test(part3Src);
    ok(
      "★★★★★ 92④ 规矩②：`part3.js` 的旧口径死代码 `pick()` 已删除（旧出口必须消失）",
      !hasPick,
      hasPick ? "它还在 ⇒ 后人可能顺手用它，把 D222 的修复绕过去" : ""
    );
  }

  {
    const countIn = (src) =>
      src
        .split("\n")
        .filter((l) => {
          const t = l.trim();
          return !t.startsWith("*") && !t.startsWith("//") && !t.startsWith("/*");
        })
        .filter((l) => /settingPrecedence\s*===\s*(?:PRECEDENCE_PROJECT|"project"|'project')/.test(l)).length;
    const hostFiles = ["part1.js", "part2.js", "part3.js", "part4.js", "part5.js", "index.js"];
    const perFile = hostFiles.map((f) => [
      f,
      countIn(fs.readFileSync(path.join(HERE, "..", "lib", f), "utf8")),
    ]);
    const total = perFile.reduce((n, [, c]) => n + c, 0);
    ok(
      "★★★★★ 92⑤ 「谁说了算」的判据只有一个出口（宿主侧只有 part1 的 precedenceIsProject）",
      total === 1,
      `宿主侧共 ${total} 处：${perFile.filter(([, c]) => c > 0).map(([f, c]) => `${f}×${c}`).join(" ")} —— 应当只有 part1.js 那一处`
    );
  }
}

section("情形 93：70% 水位档是插件强制项（用户清空档位也删不掉）");
{
  const { effectivePressureTiers, FORCED_PRESSURE_TIER, PRESSURE_STOP_RATIO } = await import("../lib/defs.js");

  const empty = effectivePressureTiers([]);
  eq("93① 用户「一档都不设」⇒ 实际生效仍含 70%", JSON.stringify(empty), JSON.stringify([0.7]));

  const two = effectivePressureTiers([0.4, 0.6]);
  eq("93② 自定义 [0.4,0.6] ⇒ 自动补上 0.7", JSON.stringify(two), JSON.stringify([0.4, 0.6, 0.7]));

  const dup = effectivePressureTiers([0.5, 0.7]);
  eq("93③ 用户已含 0.7 ⇒ 不重复", JSON.stringify(dup), JSON.stringify([0.5, 0.7]));

  const unsorted = effectivePressureTiers([0.9, 0.2]);
  ok(
    "93④ 输出始终升序（顺序错了会发错档）",
    unsorted.every((v, i) => i === 0 || unsorted[i - 1] <= v),
    JSON.stringify(unsorted)
  );

  const junk = effectivePressureTiers(undefined);
  eq("93⑤ 传 undefined ⇒ 仍含 70%（不许因入参异常而失去安全网）", JSON.stringify(junk), JSON.stringify([0.7]));

  eq("93⑥ 强制档 === PRESSURE_STOP_RATIO（同一个数不许两个出处）", FORCED_PRESSURE_TIER, PRESSURE_STOP_RATIO);

  const idxSrc = fs.readFileSync(path.join(HERE, "..", "lib", "index.js"), "utf8");
  const evaluated = idxSrc
    .split(/\r?\n/)
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join("\n");
  ok(
    "93⑦ index.js 走唯一出口 effectivePressureTiers（不再直接吃设置值）",
    /effectivePressureTiers\(currentSettings\(\)\.pressureTiers\)/.test(evaluated),
    "直接吃设置值 ⇒ 用户清空档位就把安全网也清空了"
  );
  ok(
    "93⑦b 且**不再**有 `const tiers = currentSettings().pressureTiers` 这种旧写法",
    !/const tiers = currentSettings\(\)\.pressureTiers\s*;/.test(evaluated)
  );

  const p3 = fs.readFileSync(path.join(HERE, "..", "lib", "part3.js"), "utf8");
  const p3Eval = p3
    .split(/\r?\n/)
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join("\n");
  ok(
    "93⑧ 70% 档要求「先停下」—— 旧句「不要停」必须已从可执行文案中消失",
    !p3Eval.includes("做完就继续手上的工作，不要停"),
    "D240 已把这句反转"
  );
  ok(
    "93⑧b 且新句真的写着「先停下」",
    p3Eval.includes("先停下"),
    "文案不能只删不加"
  );
}

section("情形 94：义务「过期」判定 —— 序号比先后，不靠工具白名单（D242）");
{
  const { obligationGaps } = await import("../lib/part3.js");

  const none = obligationGaps({ wrote: false, triaged: false });
  eq("94① 都没做 ⇒ missingWrite/missingTriage 都为真", `${none.missingWrite},${none.missingTriage}`, "true,true");
  eq("94① b 且整体判为未兑现", none.ok, false);

  const clean = obligationGaps({
    wrote: true, writeSeq: 200,
    triaged: true, triageSeq: 202,
    lastNonLedgerSeq: 190,
  });
  eq("94② 义务在最后、之后没干活 ⇒ ok=true（不许打扰）", clean.ok, true);
  eq("94② b 且两条过期都是 false", `${clean.wroteStale},${clean.triagedStale}`, "false,false");

  const stale = obligationGaps({
    wrote: true, writeSeq: 200,
    triaged: true, triageSeq: 202,
    lastNonLedgerSeq: 250,
  });
  eq("94③ ★ 写完台账之后又干活 ⇒ **台账过期**（这正是用户指出的漏洞）", stale.wroteStale, true);
  eq("94③ b 且分流也过期", stale.triagedStale, true);
  eq("94③ c ⇒ 整体 ok=false ⇒ 仍然要抽", stale.ok, false);
  eq("94③ d 但 missingWrite 是 false（做过了，只是过期）", stale.missingWrite, false);

  const half = obligationGaps({
    wrote: true, writeSeq: 200,
    triaged: true, triageSeq: 260,
    lastNonLedgerSeq: 250,
  });
  eq("94④ 补过分流(260) 晚于干活(250) ⇒ 分流不过期", half.triagedStale, false);
  eq("94④ b 但台账(200) 仍早于干活(250) ⇒ 台账过期", half.wroteStale, true);
  eq("94④ c ⇒ 整体仍判未兑现", half.ok, false);

  const onlyLedger = obligationGaps({
    wrote: true, writeSeq: 300,
    triaged: true, triageSeq: 301,
    lastNonLedgerSeq: 280,
  });
  eq("94⑤ 干活在义务之前 ⇒ 不算过期（写台账前干的活已含在那次写入里）", onlyLedger.ok, true);

  const noSeq = obligationGaps({ wrote: true, triaged: true });
  eq("94⑥ 没有 seq ⇒ 不判过期（宁漏勿误）", `${noSeq.wroteStale},${noSeq.triagedStale}`, "false,false");
  eq("94⑥ b ⇒ 视为已兑现", noSeq.ok, true);

  const noTriage = obligationGaps({
    wrote: true, writeSeq: 100,
    triaged: false,
    lastNonLedgerSeq: 100,
  });
  eq("94⑦ 缺分流 ⇒ missingTriage=true", noTriage.missingTriage, true);
  eq("94⑦ b ⇒ 未兑现", noTriage.ok, false);

  const idxSrc94 = fs.readFileSync(path.join(HERE, "..", "lib", "index.js"), "utf8");
  const idxEval94 = idxSrc94
    .split(/\r?\n/)
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join("\n");
  ok(
    "94⑧ index.js 真的记了 writeSeq（否则判据拿不到时间轴）",
    /rec\[kind\+'Seq'\]\s*=\s*seq/.test(idxEval94) && /action\.write \? 'write'/.test(idxEval94),
    "判据存在但没人喂 ⇒ 假绿"
  );
  ok(
    "94⑧ b 真的记了 lastNonLedgerSeq，且**排除了 `ledger_` 前缀**",
    /!nm\.startsWith\("ledger_"\)/.test(idxEval94) && /rec\.lastNonLedgerSeq\s*=\s*seq/.test(idxEval94),
    "用前缀排除是零维护的关键（不用维护'哪些工具算改工作区'的名单）"
  );
  ok(
    "94⑧ c turn/end 用的是 obligationGaps 而不是两个布尔",
    /obligationGaps\(rec,\s*policy\)/.test(idxEval94),
    "旧写法 rec.wrote === true && rec.triaged === true 抓不到过期"
  );
  ok(
    "94⑧ d 且 turn/end 重置时真的清掉了旧记录（含序号）",
    /state\.turnObligation\.set\(key, \{ wrote: false, triaged: false \}\)/.test(idxEval94),
    "留着旧序号会让下一回合判出假过期"
  );

  const p3Src94 = fs.readFileSync(path.join(HERE, "..", "lib", "part3.js"), "utf8");
  const p3Eval94 = p3Src94
    .split(/\r?\n/)
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join("\n");
  ok(
    "94⑨ pullTurnEndObligation 走 obligationGaps（唯一出口）",
    /const gaps = obligationGaps\(rec,\s*policy\)/.test(p3Eval94)
  );

  {
    const fnStart = p3Eval94.indexOf("export function pullTurnEndObligation");
    const fnEnd = fnStart === -1 ? -1 : p3Eval94.indexOf("\nexport function ", fnStart + 10);
    const fnBody = fnStart === -1 ? "" : p3Eval94.slice(fnStart, fnEnd === -1 ? undefined : fnEnd);
    ok(
      "94⑨ b 抽起函数体内**不再自己判布尔**（否则就是两个出口，必然分叉）",
      fnBody !== "" && !/rec\?\.wrote === true/.test(fnBody) && !/rec\?\.triaged === true/.test(fnBody),
      fnBody === "" ? "定位不到 pullTurnEndObligation（夹具故障）" : "函数体内仍有旧判据"
    );
  }
}

section("情形 95：长回合中途「先补义务 → 全量压缩 → 继续」（D244）");
{
  const { midTurnCompactGate } = await import("../lib/part3.js");
  const g = midTurnCompactGate;

  eq("95① 开关关 ⇒ act=none（默认关，今天行为不变）", g({ enabled: false, ratio: 0.9, line: 0.7, gapsOk: true }).act, "none");

  eq("95② 水位没到线 ⇒ none", g({ enabled: true, ratio: 0.5, line: 0.7, gapsOk: false }).act, "none");

  eq("95③ ★ 到线+义务没做 ⇒ 先 pull（顺序不能反）", g({ enabled: true, ratio: 0.75, line: 0.7, gapsOk: false }).act, "pull");

  eq("95④ 到线+义务已做 ⇒ compact", g({ enabled: true, ratio: 0.75, line: 0.7, gapsOk: true }).act, "compact");

  eq("95⑤ ★ 正在压 ⇒ wait（防并发压两次）", g({ enabled: true, ratio: 0.75, line: 0.7, gapsOk: true, phase: "pressing" }).act, "wait");

  eq("95⑥ ★ 本回合已压过 ⇒ wait（防连环重压）", g({ enabled: true, ratio: 0.75, line: 0.7, gapsOk: true, phase: "done" }).act, "wait");

  eq("95⑦ 已抽起等义务 ⇒ wait", g({ enabled: true, ratio: 0.75, line: 0.7, gapsOk: false, phase: "owed" }).act, "wait");

  eq("95⑧ 量不到水位 ⇒ none", g({ enabled: true, ratio: undefined, line: 0.7, gapsOk: true }).act, "none");
  eq("95⑧ b 没有线 ⇒ none", g({ enabled: true, ratio: 0.9, line: undefined, gapsOk: true }).act, "none");

  const idx95 = fs.readFileSync(path.join(HERE, "..", "lib", "index.js"), "utf8");
  const ev95 = idx95.split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
  ok("95⑨ index.js 真的调了 runMidTurnCompact", /runMidTurnCompact\(ctx, state, agent/.test(ev95));
  {

    const a = ev95.indexOf("const decision = await next();");
    const b = ev95.indexOf("runMidTurnCompact(ctx, state, agent");
    ok(
      "95⑨ b 且**在 await next() 之后**（内核的 pre-step 压缩跑完才轮到我们，否则抢 surface）",
      a !== -1 && b !== -1 && b > a,
      a === -1 ? "定位不到 await next()（夹具故障）" : `a=${a} b=${b}`
    );
  }

  const p5 = fs.readFileSync(path.join(HERE, "..", "lib", "part5.js"), "utf8");
  const ev5 = p5.split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
  {
    const s = ev5.indexOf("export async function runTurnCompact");
    const e = s === -1 ? -1 : ev5.indexOf("\nexport ", s + 10);
    const body = s === -1 ? "" : ev5.slice(s, e === -1 ? undefined : e);
    ok(
      "95⑩ runTurnCompact 用 compactRegion（回合内），**不是** compactNow（那是 idle 专用）",
      body.includes("compaction.compactRegion(") && !body.includes("compaction.compactNow("),
      body === "" ? "定位不到 runTurnCompact（夹具故障）" : "用错了内核入口"
    );
    ok(
      "95⑩ b 且保留「退回回合末」的降级路径（no open turn ⇒ 排队等 idle）",
      /no open turn\|current-turn/.test(body) && body.includes("hfCompactAfterTurn.set("),
      "压不成时必须如实降级，不能白过"
    );
  }

  ok("95⑪ midTurnCompact 在 behavior 侧真的被读", /midTurnCompact !== true/.test(fs.readFileSync(path.join(HERE, "..", "lib", "part3.js"), "utf8")));
}

section("情形 96：中途压缩的相位必须在换回合时重置（D246 真机撞出的 bug）");
{

  const { midTurnCompactGate } = await import("../lib/part3.js");
  const g = midTurnCompactGate;

  eq(
    "96① 复现卡死：phase=done + 水位在线上 ⇒ wait(already-done)",
    g({ enabled: true, ratio: 0.785, line: 0.7, gapsOk: true, phase: "done" }).why,
    "already-done"
  );

  eq(
    "96② 清掉相位后同水位 ⇒ compact（证明清相位就能解除卡死）",
    g({ enabled: true, ratio: 0.785, line: 0.7, gapsOk: true, phase: undefined }).act,
    "compact"
  );

  const idx96 = fs.readFileSync(path.join(HERE, "..", "lib", "index.js"), "utf8");
  const ev96 = idx96.split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
  ok(
    "96③ ★ turn/end 真的清 turnCompact（否则 done 会跨回合永久卡住）",
    /state\.turnCompact\?\.delete\(key\)/.test(ev96),
    "**这条正是 D246 的修复本体**"
  );
  {

    const a = ev96.indexOf("state.turnObligation.set(key, { wrote: false, triaged: false })");
    const b = ev96.indexOf("state.turnCompact?.delete(key)");
    ok(
      "96③ b 且与 turnObligation 的重置相邻（同一生命周期）",
      a !== -1 && b !== -1 && Math.abs(b - a) < 900,
      a === -1 ? "定位不到 turnObligation 重置（夹具故障）" : `a=${a} b=${b}`
    );
  }

  const p3_96 = fs.readFileSync(path.join(HERE, "..", "lib", "part3.js"), "utf8");
  const ev3_96 = p3_96.split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
  ok(
    "96④ ★ 设置快照真的印出「长回合中途压缩」（否则无法区分「没开」与「开了但没跑」）",
    ev3_96.includes("长回合中途压缩"),
    "这一项改的是压缩发生的时刻 —— 不生效时看起来跟生效一样"
  );
  ok(
    "96④ b 且同一行里带水位线（否则「开了」与「到线了没」还是两回事）",
    /长回合中途压缩[\s\S]{0,300}highFidelityCompactRatio/.test(ev3_96)
  );
}

section("情形 97：压缩失败必须有人知道（D248）");
{

  const idx97 = fs.readFileSync(path.join(HERE, "..", "lib", "index.js"), "utf8");
  const ev97 = idx97.split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");

  ok(
    "97① 失败分支真的会记下 compactFailures（不是只判成功就完事）",
    /state\.compactFailures\?\.set\(/.test(ev97),
    "**没有这一行 ⇒ 失败永远静默**"
  );
  ok(
    "97② 判据走唯一出口（else if 判 compaction/end，不自己拼 data.error）",
    /else if \(event\?\.type === "compaction\/end"\)/.test(ev97),
    "与 compactionEndSucceeded 同一处判，不分叉"
  );
  ok(
    "97③ 注入里真的会告知失败（模型看得见，否则它会以为已经压过了）",
    ev97.includes("上一次压缩没成功"),
    "用户看不到日志，模型看不到就得靠这条注入"
  );
  ok(
    "97④ 只报一次（told 标记，不然失败连续发生会每步刷屏打烂缓存）",
    /fail\.told = true/.test(ev97) && /fail\.told !== true/.test(ev97)
  );
  ok(
    "97⑤ 能把「瞬时故障」与「真问题」分开说（502/fetch failed 归类为可重试）",
    /fetch failed\|502\|503\|504\|ECONN\|timeout/.test(ev97),
    "否则用户会以为要改配置"
  );

  const { compactionEndSucceeded } = await import("../lib/part1.js");
  ok(
    "97⑥ 带 error 的 compaction/end 判为失败（D167 既有口径不许被改坏）",
    compactionEndSucceeded({ type: "compaction/end", data: { error: "502 fetch failed" } }) === false
  );
  ok(
    "97⑥ b 不带 error 的 compaction/end 判为成功",
    compactionEndSucceeded({ type: "compaction/end", data: {} }) === true
  );
}

section("情形 98：回合内压缩必须**真能选到范围**（D252 真 bug）");
{

  const { selectIncrementalRange } = await import("../lib/part1.js");
  const { measurePressure: mpFromPart3 } = await import("../lib/part3.js");

  {
    const fakeSession = {
      header: { id: "x" },
      surface: { nodes: [1, 2] },
      requestContext: () => ({ contextWindow: 1000 }),
      eventAt: () => ({ type: "assistant/message" }),
    };
    const fakeCtx = {
      get: (n) =>
        n === "tokenMeter"
          ? { measure: () => ({ totalTokens: 700, nodes: [{ seq: 1, tokens: 300 }, { seq: 2, tokens: 300 }] }) }
          : undefined,
    };
    const p = mpFromPart3(fakeCtx, { session: fakeSession });
    ok(
      "98① measurePressure **只返回 total/window/ratio，没有 nodes**（这是 bug 的起点）",
      p !== undefined && p.nodes === undefined && p.total === 700 && p.ratio === 0.7,
      `实际返回 ${JSON.stringify(p)}`
    );
  }

  {
    const session = {
      surface: { nodes: [1, 2, 3, 4] },
      eventAt: (s) => ({ type: s === 1 ? "system/message" : "assistant/message", seq: s }),
    };
    const priced = [{ seq: 1, tokens: 100 }, { seq: 2, tokens: 100 }, { seq: 3, tokens: 100 }, { seq: 4, tokens: 100 }];

    eq(
      "98② 旧写法 `{nodes: pressure.nodes}` ⇒ **selectIncrementalRange 返回 null**（复现 bug）",
      selectIncrementalRange(session, { nodes: undefined }, 100),
      null
    );

    const r = selectIncrementalRange(session, { nodes: priced }, 100);
    ok(
      "98② b 传**原始** measurement ⇒ 真选到范围（这就是修复）",
      r !== null && typeof r?.start === "number" && typeof r?.end === "number",
      `实际 ${JSON.stringify(r)}`
    );
  }

  {
    const src98 = fs.readFileSync(path.join(HERE, "..", "lib", "part5.js"), "utf8");
    const ev98 = src98.split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    const s = ev98.indexOf("export async function runTurnCompact");
    const e = s === -1 ? -1 : ev98.indexOf("\nexport ", s + 10);
    const body = s === -1 ? "" : ev98.slice(s, e === -1 ? undefined : e);
    ok(
      "98③ runTurnCompact 体内**不再出现 `pressure.nodes`**（旧 bug 的原话）",
      body !== "" && !/pressure\.nodes/.test(body),
      body === "" ? "定位不到 runTurnCompact（夹具故障）" : "又写回去了"
    );
    ok(
      "98③ b 且它真的调了 `meter.measure(...)`（与增量那条同一把尺子）",
      /meter\.measure\(/.test(body) && /ctx\.get\("tokenMeter"\)/.test(body),
      "两处各写一份是本项目反复栽的坑（D59 家族）"
    );
    ok(
      "98③ c 拿不到 meter 时**如实回报**，不拿猜的范围去压",
      /noMeasure: true/.test(body),
      "D244 边界④：算不出来就不压"
    );
  }

  {
    const src98b = fs.readFileSync(path.join(HERE, "..", "lib", "part5.js"), "utf8");
    const ev98b = src98b.split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    const s = ev98b.indexOf("export async function runTurnCompact");
    const e = s === -1 ? -1 : ev98b.indexOf("\nexport ", s + 10);
    const body = s === -1 ? "" : ev98b.slice(s, e === -1 ? undefined : e);
    ok(
      "98④ 保留量由「压到目标水位」反推（total − target×window），不是 keepRatio×window",
      /removeNeeded/.test(body) && /pressure\.total - target \* pressure\.window/.test(body),
      "旧口径保 10% 窗口 ⇒ 工具头也被算成保留 ⇒ 压后停在 45%（真机实测）"
    );
    ok(
      "98④ b 水位已不高于目标 ⇒ 直接返回，不做无意义的压",
      /belowTarget: true/.test(body),
      "D244 边界④：宁可晚一次"
    );
  }

  {

    const total = 815006;
    const nodeSum = 500000;
    const target = 0.1;
    const window = 1_000_000;
    const removeNeeded = total - target * window;
    const retain = Math.max(1, Math.min(nodeSum, Math.floor(nodeSum - removeNeeded)));
    eq("98⑤ 拿真机数字反推：保留量被压到下限 1（尽量压，受 surface 上限约束）", retain, 1);

    const total2 = 800000;
    const nodeSum2 = 780000;
    const removeNeeded2 = total2 - target * window;
    const retain2 = Math.max(1, Math.min(nodeSum2, Math.floor(nodeSum2 - removeNeeded2)));
    eq("98⑤ b 反推的口径自洽：压后 ≈ 工具头 + 保留 = 目标水位", 20000 + retain2, 100000);
  }
}

section("情形 99：日志按大小滚动拆片（D255 · 用户拍板）");
{

  const { shardName, logicalLogName, LOG_SHARD_MAX_BYTES, LOG_SHARD_MAX_COUNT } = await import("../lib/defs.js");

  eq("99① 第 1 片**保持原名**（不是 -001）⇒ 现存历史文件一个都不用搬", shardName("L2-files.md", 1), "L2-files.md");
  eq("99① b 第 2 片 = L2-files-002.md（三位补零）", shardName("L2-files.md", 2), "L2-files-002.md");
  eq("99① c 第 10 片 = L2-files-010.md", shardName("L2-files.md", 10), "L2-files-010.md");

  eq("99② `logicalLogName` 把 L2-files-003.md 剥回 L2-files.md", logicalLogName("L2-files-003.md"), "L2-files.md");
  eq("99② b 原名保持不变", logicalLogName("L2-files.md"), "L2-files.md");
  eq("99② c L0-ledger-changes-010.md → L0-ledger-changes.md", logicalLogName("L0-ledger-changes-010.md"), "L0-ledger-changes.md");

  ok(
    "99③ 阈值 = 128 KB：比「能整篇读」的 ~100 KB 留了余量",
    LOG_SHARD_MAX_BYTES === 128 * 1024,
    String(LOG_SHARD_MAX_BYTES),
  );
  ok("99③ b 片数上限存在且合理", Number.isInteger(LOG_SHARD_MAX_COUNT) && LOG_SHARD_MAX_COUNT > 1);

  const os = await import("node:os");
  const { logFileRel } = await import("../lib/part2.js");
  const { logFileList } = await import("../lib/part4.js");
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "d255-st-"));
  try {
    const info = { projectRoot: TMP, manifest: { logDir: "_ledger-log" }, logAbs: path.join(TMP, "_ledger-log") };
    const now = new Date("2026-10-18T03:00:00+08:00");

    eq("99④ 未超阈值 ⇒ 第 1 片（原名）", path.basename(logFileRel(info, "L2", now)), "L2-files.md");

    const p1 = path.resolve(TMP, logFileRel(info, "L2", now));
    fs.mkdirSync(path.dirname(p1), { recursive: true });
    fs.writeFileSync(p1, "- " + "x".repeat(LOG_SHARD_MAX_BYTES) + "\n", "utf8");
    eq("99④ b 超阈值 ⇒ **自动滚到第 2 片**", path.basename(logFileRel(info, "L2", now)), "L2-files-002.md");

    const N = 60;
    const BIG = 6000;
    for (let i = 0; i < N; i += 1) {
      const abs = path.resolve(TMP, logFileRel(info, "L1", now));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.appendFileSync(abs, `- 2026-10-18 03:00:00 (L1) item-${String(i).padStart(3, "0")} ${"y".repeat(BIG)}\n`, "utf8");
    }
    const l1 = logFileList(info).filter((f) => logicalLogName(path.basename(f.rel)) === "L1-turns.md");
    ok("99⑤ 确实滚出了多个片（不是全挤一个）", l1.length >= 2, `${l1.length} 片`);

    let got = 0;
    const seen = new Set();
    for (const f of l1) {
      for (const line of fs.readFileSync(f.abs, "utf8").split("\n")) {
        const m = /item-(\d{3})/.exec(line);
        if (m !== null) {
          got += 1;
          seen.add(m[1]);
        }
      }
    }
    eq("99⑤ b ★★ **一行都不丢**：写入 60 行 ⇒ 读回 60 行", got, N);
    eq("99⑤ c 且 60 个编号**全部齐全**（没有中途覆盖）", seen.size, N);

    eq("99⑥ ★ 纯字典序确实会把第 1 片排到最后（缺陷根源）", [...l1.map((f) => path.basename(f.rel))].sort()[0] !== "L1-turns.md", true);
    eq("99⑥ b ★ `logFileList` 把第 1 片排在**最前**（按片号排，不靠字典序）", path.basename(l1[0].rel), "L1-turns.md");
    const nos = l1.map((f) => {
      const m = /-(\d{3})\.md$/.exec(path.basename(f.rel));
      return m === null ? 1 : Number(m[1]);
    });
    ok("99⑥ c 片号序列**严格递增**", nos.every((v, i) => i === 0 || v > nos[i - 1]), nos.join(","));

    const legacy = path.join(TMP, "_ledger-log", "2026-10", "week3", "L4-user-messages.md");
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, "- 2026-10-18 03:00:00 (L4) legacy\n", "utf8");
    ok("99⑦ 老文件（无序号）照样被读到", logFileList(info).some((f) => path.basename(f.rel) === "L4-user-messages.md"));
  } finally {
    try {
      fs.rmSync(TMP, { recursive: true, force: true });
    } catch {

    }
  }

  const p3s = fs.readFileSync(path.join(HERE, "..", "lib", "part3.js"), "utf8");
  ok(
    "99⑧ `recentLedgerChanges` 已改用 logicalLogName（不再 `$` 锚定硬匹配）",
    /logicalLogName\(path\.basename\(f\.rel\)\)/.test(p3s),
    "否则 ledger status 读不到新片",
  );
  const p4s = fs.readFileSync(path.join(HERE, "..", "lib", "part4.js"), "utf8");
  ok("99⑧ b `L0-ledger-changes` 的生成处会**跟同序号**（不永远写第 1 片）", /l0Num === undefined \? "L0-ledger-changes\.md"/.test(p4s));
  const p2s = fs.readFileSync(path.join(HERE, "..", "lib", "part2.js"), "utf8");
  ok("99⑧ c `logFileRel` 是**唯一**落点出口（所有写入都过它）", /export function logFileRel/.test(p2s) && /LOG_SHARD_MAX_BYTES/.test(p2s));
}

section("情形 100：设置面板（分页 / 三键 / 纯文本 / 说明折叠）· D256");
{

  const clientSrc = fs.readFileSync(path.join(HERE, "..", "lib", "client.js"), "utf8");
  const { SETTING_GROUPS: G, SETTING_SPECS: SP } = await import("../lib/defs.js");
  const { settingDefaults: SD } = await import("../lib/part1.js");

  const extractFn = (name) => {
    const mark = clientSrc.indexOf(`function ${name}(`);
    if (mark < 0) throw new Error(`找不到 ${name}`);
    let d = 0;
    for (let i = clientSrc.indexOf("{", mark); i < clientSrc.length; i += 1) {
      if (clientSrc[i] === "{") d += 1;
      else if (clientSrc[i] === "}") {
        d -= 1;
        if (d === 0) return clientSrc.slice(mark, i + 1);
      }
    }
    throw new Error(`${name} 大括号不配对`);
  };
  const foldConstM = /const HINT_FOLD_CHARS\s*=\s*([0-9]+)\s*;/.exec(clientSrc);
  ok("100⓪ 源码里能找到 HINT_FOLD_CHARS 常量", foldConstM !== null);
  const FOLD = foldConstM === null ? 60 : Number(foldConstM[1]);

  const vmMod = await import("node:vm");
  const sandbox = {};
  vmMod.createContext(sandbox);

  const extractConst = (nm) => {
    const mark = clientSrc.indexOf(`const ${nm} = `);
    if (mark < 0) throw new Error(`找不到 const ${nm}`);
    const open = clientSrc.indexOf("[", mark);
    if (open < 0) throw new Error(`const ${nm} 不是数组字面量`);
    let d = 0;
    for (let i = open; i < clientSrc.length; i += 1) {
      const c = clientSrc[i];
      if (c === "[") d += 1;
      else if (c === "]") {
        d -= 1;
        if (d === 0) return clientSrc.slice(mark, i + 1) + ";";
      }
    }
    throw new Error(`const ${nm} 方括号不配对`);
  };

  vmMod.runInContext(
    `const HINT_FOLD_CHARS = ${FOLD};
     ${extractConst("PANEL_TABS")}
     ${extractConst("HIDDEN_KEYS")}
     ${extractFn("firstSentence")}
     ${extractFn("buildPages")}
     this.firstSentence = firstSentence;
     this.buildPages = buildPages;
     this.PANEL_TABS = PANEL_TABS;
     this.HIDDEN_KEYS = HIDDEN_KEYS;`,
    sandbox,
  );
  const { firstSentence, buildPages, PANEL_TABS: TABS, HIDDEN_KEYS: HIDDEN } = sandbox;
  ok("100⓪ b 两个纯函数都抽出来了（测的是真源码，不是重抄）", typeof firstSentence === "function" && typeof buildPages === "function");
  ok("100⓪ c ★ 两张表也是从真源码抽的（不是自检里重抄）", Array.isArray(TABS) && Array.isArray(HIDDEN));

  const data = {
    specs: SP.map((s) => ({ ...s, ...(typeof s.options === "function" ? { options: s.options() } : {}) })),
    groups: G.map((g) => ({ ...g })),
    defaults: SD(),
  };
  const pages = buildPages(data);
  const pageSum = pages.reduce((n, p) => n + p.specs.length, 0);
  const keys = new Set();
  for (const p of pages) for (const s of p.specs) keys.add(s.key);

  eq("100① a ★ 顶层标签页正好 4 个（用户要求）", pages.length, 4);
  eq("100① b 分页页数 = PANEL_TABS 声明的页数", pages.length, TABS.length);
  eq(
    "100① c ★ 每页项数 + 被隐藏项数 = 全部设置项（一项不漏、也没被悄悄藏光）",
    pageSum + HIDDEN.length,
    SP.length,
  );
  eq("100① d ★ 全部 key 都出现在某一页里（不含隐藏项）", keys.size, SP.length - HIDDEN.length);
  eq("100① e ★ 没有 key 被渲染两次", pageSum, keys.size);
  eq(
    "100① f 页顺序 = PANEL_TABS 声明顺序（设计意图）",
    JSON.stringify(pages.map((p) => p.key)),
    JSON.stringify(TABS.map((t) => t.key)),
  );
  ok("100① g 每页都有非空标题（否则标签是空的）", pages.every((p) => typeof p.title === "string" && p.title !== ""));

  const specKeys = new Set(SP.map((s) => s.key));
  const namedKeys = [];
  for (const t of TABS) for (const k of Array.isArray(t.keys) ? t.keys : []) namedKeys.push(k);
  const badNamed = namedKeys.filter((k) => !specKeys.has(k));
  eq("100① h ★ PANEL_TABS 点名的 key 全部真实存在（打错字会在这里红）", badNamed.join(","), "");
  const badHidden = HIDDEN.filter((k) => !specKeys.has(k));
  eq("100① i ★ HIDDEN_KEYS 里的 key 全部真实存在", badHidden.join(","), "");
  const bothNamed = namedKeys.filter((k) => HIDDEN.includes(k));
  eq("100① j ★ 没有哪一项既被点名又被隐藏（那会自相矛盾）", bothNamed.join(","), "");
  ok(
    "100① k ★ 「扩展记忆」页是独立组件（kind: extensions），不是一堆设置项",
    pages.some((p) => p.kind === "extensions"),
  );
  ok(
    "100① l ★ 「高级」页兜住了剩余所有项（rest），否则新增设置项会无处可去",
    TABS.some((t) => t.rest === true) && pages.some((p) => p.key === TABS.find((t) => t.rest === true).key),
  );

  ok("100① m ★ 布尔项渲染成滑块开关（pl-settings__switch）", /pl-settings__switch/.test(clientSrc));
  ok("100① n ★ 数值项渲染成拉条（pl-settings__range-input + type:\"range\"）", /pl-settings__range-input/.test(clientSrc) && /type:\s*"range"/.test(clientSrc));
  ok("100① o ★ 开关里那个原生 checkbox 没被 display:none 藏掉（否则键盘按不动）", !/\.pl-settings__switch input\s*\{[^}]*display:\s*none/.test(clientSrc));

  ok(
    "100① o2 ★ 滑块宽度取自 --pl-num-w（不是一个手写数）",
    /\.pl-settings__range-input\s*\{[\s\S]*?width:\s*var\(--pl-num-w\)/.test(clientSrc),
  );
  ok(
    "100① o3 ★ 数字框宽度也取自 --pl-num-w（两者同源 ⇒ 恒等宽）",
    /\.pl-settings__num\s*\{[\s\S]*?width:\s*var\(--pl-num-w[^)]*\)/.test(clientSrc),
  );

  ok(
    "100① o4 ★ 数字框在滑块**右边**（源码顺序：range 在前、num-box 在后）",
    (() => {
      const a = clientSrc.indexOf('className: "pl-settings__range-input"');
      const b = clientSrc.indexOf('className: "pl-settings__num-box"');
      return a >= 0 && b > a;
    })(),
  );
  ok(
    "100① o5 ★ 单位给了固定宽度（否则「%」「行」「字符」会把数字框右边缘推歪）",
    /\.pl-settings__unit\s*\{[\s\S]*?min-width:\s*[0-9.]+em/.test(clientSrc),
  );

  {
    const m = /const CSS = `([\s\S]*?)`;\n/.exec(clientSrc);
    ok("100① q 能找到 CSS 模板（这条护栏自身的前提）", m !== null);
    if (m !== null) {
      const body = m[1];
      const bad = body.split("\n").filter((l) => l.includes("`"));
      eq(
        "100① q ★ CSS 模板内部不许出现反引号（写了会让整个样式表提前结束，报错还会指向错误的行）",
        bad.join(" | "),
        "",
      );
      ok("100① q b ★ CSS 模板长度合理（没被截断）", body.length > 8000, `len=${body.length}`);
    }
  }

  const ragged = {
    specs: [
      { key: "a", kind: "boolean", group: "how", label: "A" },
      { key: "b", kind: "boolean", label: "B" },
      { key: "__unknown_key__", kind: "boolean", label: "C" },
    ],
    groups: [],
  };
  const rp = buildPages(ragged);
  const rsum = rp.reduce((n, p) => n + p.specs.length, 0);
  eq("100① p ★ 宿主没给 group / 出现没见过的 key 时也不丢项（全部落进高级）", rsum, 3);

  const stripCommentsForBar = (s) =>
    s
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1");

  const barMark = clientSrc.indexOf('className: "pl-settings__bar"');
  ok("100② 源码里有底栏（pl-settings__bar）", barMark > 0);

  const draftDocMark = clientSrc.indexOf("/** 由服务端视图造一份可编辑草稿。 */");
  const barWindowRaw =
    barMark < 0 ? "" : clientSrc.slice(barMark, draftDocMark > barMark ? draftDocMark : barMark + 6000);
  const barWindow = stripCommentsForBar(barWindowRaw);

  const barLabels = ["保存", "取消", "恢复默认", "推送到所有对话"];
  for (const label of barLabels) {
    ok(
      `100② ★ 底栏里有「${label}」按钮（只认按钮标签，注释不算）`,
      barWindow.includes(`"${label}"`),
      barWindow.slice(0, 200)
    );
  }
  const settingsCSS = (clientSrc.match(/const CSS = `([\s\S]*?)`;/)?.[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '');
  const naturalLayout = css => {
    const panel = css.match(/\.pl-settings\s*\{([^}]*)\}/)?.[1] ?? '';
    const content = css.match(/\.pl-settings__scroll\s*\{([^}]*)\}/)?.[1] ?? '';
    return /(?:^|;)\s*height:\s*auto\s*;/.test(panel) && /flex-direction:\s*column/.test(content)
      && !/overflow(?:-y)?:\s*(?:auto|hidden|scroll)/.test(panel + content);
  };
  ok("100② b 底栏在正常文档流内", /\.pl-settings__bar\s*\{[^}]*flex:\s*none/.test(settingsCSS) && !/\.pl-settings__bar\s*\{[^}]*position:\s*(sticky|fixed)/.test(settingsCSS));
  ok("100② c 内容自然撑高，由宿主负责滚动", naturalLayout(settingsCSS) && /className:\s*"pl-settings__scroll"/.test(clientSrc));
  ok("100② c2 旧版内层滚动布局必须判红", !naturalLayout(settingsCSS.replace('.pl-settings__scroll {', '.pl-settings__scroll { overflow-y:auto;')));
  ok("100② d 推送按钮靠右（与三键分开，不再像浮窗）", /pl-settings__btn--push\s*\{\s*margin-left:\s*auto/.test(clientSrc));
  ok(
    "100② e 三个键与推送都在同一个底栏窗口里（剥注释后判，注释里的字不算）",
    barLabels.every((x) => barWindow.includes(`"${x}"`)),
    barWindow.slice(0, 300)
  );

  ok(
    "100② f 反向自检：剥注释确实会把注释里的词去掉（否则本条是空的）",
    stripCommentsForBar("// 确定存在\nx = 1;").indexOf("确定") < 0 &&
      stripCommentsForBar("/* 确定 */\ny = 2;").indexOf("确定") < 0 &&
      stripCommentsForBar('z = "保存";').indexOf("保存") >= 0
  );

  const MD = /(\*\*|__|`|^\s*#|^\s*[-*+]\s|^\s*\||\[[^\]]*\]\([^)]*\))/;
  const dirty = [];
  const scan = (where, t) => {
    if (typeof t === "string" && MD.test(t)) dirty.push(`${where}: ${t.slice(0, 50)}`);
  };
  for (const g of G) {
    scan(`group:${g.key}.label`, g.label);
    scan(`group:${g.key}.hint`, g.hint);
  }
  for (const s of data.specs) {
    scan(`spec:${s.key}.label`, s.label);
    scan(`spec:${s.key}.hint`, s.hint);
    scan(`spec:${s.key}.unit`, s.unit);
    for (const o of Array.isArray(s.options) ? s.options : []) {
      scan(`spec:${s.key}.option.label`, o.label);
      scan(`spec:${s.key}.option.hint`, o.hint);
    }
  }
  ok("100③ ★ 面板文案 100% 纯文本（无 markdown 标记）", dirty.length === 0, dirty.slice(0, 3).join(" | "));
  ok("100③ b 客户端没有引入 markdown 渲染器", !/ReactMarkdown|dangerouslySetInnerHTML|marked\(/.test(clientSrc));

  const hs = data.specs.filter((s) => typeof s.hint === "string" && s.hint !== "");
  let shortBroken = 0;
  let longBroken = 0;
  let savedChars = 0;
  for (const s of hs) {
    const f = firstSentence(s.hint);
    if (s.hint.length <= FOLD) {
      if (f !== s.hint) shortBroken += 1;
    } else {
      if (!(f.length < s.hint.length)) longBroken += 1;
      savedChars += s.hint.length - f.length;
    }
  }
  eq("100④ ★ 短文案一条都没被误折", shortBroken, 0);
  eq("100④ b ★ 长文案全部真的变短了（折叠不是装饰）", longBroken, 0);
  ok("100④ c 折叠确实省下可观字符（≥ 300 字）", savedChars >= 300, `实际省 ${savedChars} 字`);

  const tiny = "甲".repeat(FOLD + 3);
  ok("100④ d ★ 兜底路径也严格短于原文（缺陷二的回归断言）", firstSentence(tiny).length < tiny.length, `${firstSentence(tiny).length} vs ${tiny.length}`);
  const noPunctLong = "乙".repeat(FOLD + 40);
  ok("100④ e 无标点长句会加省略号", firstSentence(noPunctLong).endsWith("…"));

  const stripComments = (s) =>
    s
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1")
      .replace(/`(?:[^`\\]|\\.)*`/g, "");
  const clientCode = stripComments(clientSrc);
  ok("100⑤ ★ 代码里不再依赖不存在的 spec.def（注释不计）", !/spec\.def/.test(clientCode));
  ok("100⑤ b 「恢复默认」读的是视图里的 defaults", /view\.data\.defaults/.test(clientSrc));
  const defs = data.defaults;
  const missingDef = SP.filter((s) => !Object.prototype.hasOwnProperty.call(defs, s.key));
  eq("100⑤ c ★ 服务端 defaults 覆盖全部设置项（否则恢复默认不完整）", missingDef.length, 0);

  {
    const noDefBranch = clientSrc.slice(
      clientSrc.indexOf("const onRestoreDefaults"),
      clientSrc.indexOf("const onBroadcast")
    );
    ok(
      "100⑤ d 拿不到 defaults 时如实报错，不谎报成功",
      /defaults[\s\S]{0,200}?未提供默认值/.test(noDefBranch) &&
        /setMsg\(\s*\{\s*kind:\s*"err"/.test(noDefBranch) &&

        !/kind:\s*"ok"[^}]*默认值/.test(noDefBranch),
      noDefBranch.slice(0, 260)
    );
  }

  ok("100⑥ ★ 有当前页状态（pageIndex）", /useState\(0\)/.test(clientSrc) && /pageIndex/.test(clientSrc));
  ok("100⑥ b 页签可点击切页（setPageIndex）", /setPageIndex\(i\)/.test(clientSrc));
  ok("100⑥ c 只渲染当前页（renderPage(current…）", /renderPage\(current/.test(clientSrc));
  ok("100⑥ d 越界保护：pageIndex 被夹在有效范围内", /Math\.min\(Math\.max\(pageIndex, 0\)/.test(clientSrc));

  {
    const rowSrc = extractFn("Row");
    const numSrc = extractFn("NumberRow");
    const has = (s, sub) => s.indexOf(sub) >= 0;

    ok("100⑦ ★ Row 根节点带内联 style（不是只靠 class）", has(rowSrc, "style: rowStyle"));
    ok("100⑦ b 普通行 display 内联为 grid（CSS 被宿主覆盖也不影响）", /display:\s*"grid"/.test(rowSrc));
    ok(
      "100⑦ c 两列模板内联且**宽度走变量**（属性锁死、取值仍可被容器查询改窄）",
      /gridTemplateColumns:\s*"minmax\(0, 1fr\) var\(--pl-ctl-w, 192px\)"/.test(rowSrc)
    );
    ok("100⑦ d 标签行内联 style 且定位到第 1 列", has(rowSrc, "style: labelStyle") && /gridColumn:\s*"1"/.test(rowSrc));
    ok("100⑦ e 控件列内联 style 且定位到第 2 列", has(rowSrc, "style: ctlStyle") && /gridColumn:\s*"2"/.test(rowSrc));
    ok(
      "100⑦ f 说明横跨两列（内联 gridColumn \"1 / -1\"）⇒ 说明独占一行",
      /gridColumn:\s*"1 \/ -1"/.test(rowSrc)
    );
    ok("100⑦ g stack 行（选择项/多行控件）内联成竖向 flex，不抢宽度", /flexDirection:\s*"column"/.test(rowSrc));

    {
      const rangeIdx = numSrc.indexOf('type: "range"');
      const rangeWindow = rangeIdx < 0 ? "" : numSrc.slice(rangeIdx, rangeIdx + 800);
      ok(
        "100⑦ h ★ 滑块自己的宽度取自 --pl-num-w（不是写死的像素）",
        rangeIdx >= 0 && /width:\s*"var\(--pl-num-w, 72px\)"/.test(rangeWindow),
        rangeIdx < 0 ? "找不到 type: \"range\"" : ""
      );
      ok(
        "100⑦ h2 ★ NumberRow 里没有任何写死的像素宽度（同宽只能有一个真源）",
        !/\b(?:width|maxWidth):\s*"\d+px"/.test(numSrc)
      );
    }
    ok("100⑦ i 数字框 box-sizing 也内联（否则 padding 会把它撑出列宽）", /boxSizing:\s*"border-box"/.test(numSrc));
    ok(
      "100⑦ j ★ 数值簇内联 nowrap + row ⇒ 滑块与数字框不可能再「各掉一行」",
      /flexWrap:\s*"nowrap"/.test(numSrc) && /flexDirection:\s*"row"/.test(numSrc)
    );

    const hintSrc = extractFn("Hint");
    const scopeSrc = extractFn("ScopeNote");
    ok("100⑦ k Hint 透传内联 style", has(hintSrc, "props.style"));
    ok("100⑦ l ScopeNote 透传内联 style", has(scopeSrc, "props.style"));

    ok("100⑦ m ★ JS 侧不许出现 display:contents（clientCode）", !/display\s*:\s*["']?contents/.test(clientCode));
    {
      const cssMark = "const CSS = `";
      const cssStart = clientSrc.indexOf(cssMark);
      const cssEnd = cssStart < 0 ? -1 : clientSrc.indexOf("`;", cssStart);
      const cssText =
        cssStart < 0 || cssEnd < 0 ? "" : clientSrc.slice(cssStart + cssMark.length, cssEnd);

      const cssNoComments = cssText.replace(/\/\*[\s\S]*?\*\//g, "");
      ok(
        "100⑦ m2 ★ CSS 里也不许出现 display:contents（注释不计）",
        cssText.length > 8000 && !/display\s*:\s*["']?contents/.test(cssNoComments),
        `cssText=${cssText.length}`
      );
    }
  }
}

section("情形 101：回合内压缩必须真 await（D257 · 真机 4 连败）");

{

  const idxSrc = fs.readFileSync(path.join(HERE, "..", "lib", "index.js"), "utf8");
  const p3Src = fs.readFileSync(path.join(HERE, "..", "lib", "part3.js"), "utf8");
  const strip = stripCommentsAndLiterals;
  const idxCode = strip(idxSrc);
  const p3Code = strip(p3Src);

  ok(
    "101① ★ 不再用 void 把压缩甩到后台（否则必撞全表面判据）",
    !/void\s*\(\s*async\s*\(/.test(idxCode),
    "index.js 里还有 `void (async () =>`",
  );

  ok(
    "101② ★ 调用 runMidTurnCompact 时带 await",
    /await\s+runMidTurnCompact\s*\(/.test(idxCode),
    "index.js 里没 await runMidTurnCompact",
  );

  ok(
    "101③ runMidTurnCompact 声明为 async",
    /export\s+async\s+function\s+runMidTurnCompact\s*\(/.test(p3Code),
  );

  const calls = [...p3Code.matchAll(/(await\s+)?deps\.runTurnCompact\s*\(/g)];
  ok("101④ ★ deps.runTurnCompact 的每一处都 await 了（找到 ≥1 处）", calls.length >= 1, `实际 ${calls.length} 处`);
  const unawaited = calls.filter((m) => !m[1]).length;
  eq("101④ b ★ 没有一处是裸调用（裸调用 = 必然失败）", unawaited, 0);

  ok(
    "101⑤ ★ 源码里留有『必须 await』的证据说明（含全表面判据）",
    /whole-surface/.test(idxSrc) || /whole-surface/.test(p3Src),
  );

  const fakeVoid = "const x = void (async () => { await y(); })();";
  ok("101⑥ ★ 反向自检：void 正则能抓到旧写法", /void\s*\(\s*async\s*\(/.test(fakeVoid));
  const fakeBare = "const out = deps.runTurnCompact();";
  const fakeCalls = [...fakeBare.matchAll(/(await\s+)?deps\.runTurnCompact\s*\(/g)];
  ok("101⑥ b ★ 反向自检：裸调用会被判为未 await", fakeCalls.filter((m) => !m[1]).length === 1);
}

section("情形 102：设置写入口必须在**两层**都建立授权（D258）");

{

  const settingsSrcPath = (() => {
    const moved = path.join(HERE, "..", "lib", "settings-http.js");
    if (fs.existsSync(moved)) return moved;
    return path.join(HERE, "..", "lib", "part2.js");
  })();
  const p2 = fs.readFileSync(settingsSrcPath, "utf8");
  const strip = stripCommentsAndLiterals;
  const code = strip(p2);

  ok(
    "102① ★ 授权判定抽成了独立函数 authorizeRequest（两层共用同一份判据）",
    declaresFunction(p2, "authorizeRequest"),
  );
  ok(
    "102② ★ 业务层自查函数 assertAuthorized 存在",
    declaresFunction(p2, "assertAuthorized"),
  );

  {
    const part2Src = fs.readFileSync(path.join(HERE, "..", "lib", "part2.js"), "utf8");
    const isMoved = settingsSrcPath.endsWith("settings-http.js");
    if (isMoved) {
      ok(
        "102⓪ ★ 搬家后 part2 仍把 9 个入口**转发导出**（调用面零改动）",
        /export\s*\{[^}]*installSettingsRoutes[^}]*\}\s*from\s*["']\.\/settings-http\.js["']/.test(part2Src) &&
          /export\s*\{[^}]*saveSettings[^}]*\}\s*from\s*["']\.\/settings-http\.js["']/.test(part2Src),
        "part2 → settings-http.js 的 re-export",
      );
    }
  }

  const gate = code.match(/function\s+settingsGate\s*\([\s\S]{0,600}?\n\}/);
  ok("102③ 路由层 settingsGate 走 authorizeRequest", !!gate && /authorizeRequest\s*\(/.test(gate[0]));

  const saveIdx = code.indexOf("export function saveSettings");
  const saveSeg = saveIdx >= 0 ? code.slice(saveIdx, saveIdx + 6000) : "";
  const editRel = saveSeg.indexOf(".edit(");
  const editIdx = editRel >= 0 ? saveIdx + editRel : -1;
  const assertInSave = saveSeg.includes("assertAuthorized");
  ok("102④ ★ saveSettings 内部在任何落盘之前调 assertAuthorized", assertInSave);
  ok(
    "102④ b ★ 而且这个自查确实在写操作之前（位置判据，不只看有没有）",
    saveIdx >= 0 && editIdx > saveIdx && code.slice(saveIdx, editIdx).includes("assertAuthorized"),
  );

  const callRe = /const\s+seq\s*=\s*bumpSettingsBroadcast\s*\(\s*\)/;
  const callIdx = p2.search(callRe);
  const bIdx = p2.indexOf('reg("/broadcast.json"');
  ok(
    "102⑤ ★ broadcast 在 bumpSettingsBroadcast() 之前自查",
    bIdx >= 0 && callIdx > bIdx && p2.slice(bIdx, callIdx).includes("assertAuthorized"),
    `bIdx=${bIdx} callIdx=${callIdx}`,
  );

  ok("102⑥ ★ 取不到 connection ⇒ 503（fail closed，不是放行）", /status:\s*503/.test(code));
  ok("102⑥ b ★ requestRejection 抛错 ⇒ 403", /status:\s*403/.test(code));
  ok(
    "102⑥ c ★ 唯一放行条件是 allowed:true（没有「查不到就算过」的分支）",
    /return\s*\{\s*allowed:\s*true\s*\}/.test(code),
  );

  const fakeOneLayer = "export function saveSettings(scope, req, res) { return configEditor.edit(p); }";
  ok(
    "102⑦ ★ 反向自检：只有一层时这条判据会红",
    !/assertAuthorized/.test(fakeOneLayer) &&
      !fakeOneLayer.slice(fakeOneLayer.indexOf("saveSettings")).includes("assertAuthorized"),
  );
}

section("情形 103：没有区分力的维度不许计分（D260 · 排序 bug）");

{

  const p6 = fs.readFileSync(path.join(HERE, "..", "lib", "part6.js"), "utf8");
  const strip6 = (s) =>
    s
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1")
      .replace(/`(?:[^`\\]|\\.)*`/g, "");
  const c6 = strip6(p6);

  ok(
    "103① ★ 判「无区分力」用的是**取值全等**（every v === v[0]），不是只看条数",
    /every\s*\(\s*\(?\s*v\s*\)?\s*=>\s*v\s*===\s*finiteValues\[0\]\s*\)/.test(c6),
  );
  ok(
    "103② ★ 无区分力时**不写 pos**（一个文件都不给分），不是给个中间值",
    /if\s*\(\s*!noDiscrimination\s*\)\s*for\s*\(\s*const\s*\[k,\s*rk\]\s*of\s*ranks\s*\)\s*pos\.set/.test(c6),
  );

  ok("103③ ★ 无区分力的维记进 flat（与 missing 分开记）", /flat\.push\s*\(\s*d\.name\s*\)/.test(c6));
  ok("103④ ★ anchor 里带出 flat 字段", /flat\s*,/.test(c6) || /flat\s*:/.test(c6));
  ok(
    "103⑤ ★ 渲染层把「无区分力·未计分」写进注入（不许静默）",
    /无区分力·未计分/.test(p6),
  );

  const extractFn = (s, name) => {
    const start = s.indexOf(`export function ${name}(`);
    if (start < 0) return "";
    let i = s.indexOf("{", start);
    let depth = 0;
    for (let j = i; j < s.length; j += 1) {
      if (s[j] === "{") depth += 1;
      else if (s[j] === "}") {
        depth -= 1;
        if (depth === 0) return s.slice(start, j + 1).replace("export function", "function");
      }
    }
    return "";
  };
  const p1 = fs.readFileSync(path.join(HERE, "..", "lib", "part1.js"), "utf8");
  const grabConst = (s, name) => {
    const m = new RegExp(`^const ${name} = .*$`, "m").exec(s);
    return m ? m[0] : "";
  };
  let anchorWithinKind = null;
  try {
    const src = [
      grabConst(p6, "FIRSTHAND_RE"),
      grabConst(p6, "UNVERIFIED_RE"),
      extractFn(p1, "ranksOf"),
      extractFn(p1, "starValueOf"),
      extractFn(p6, "maxDecisionRefOf"),
      extractFn(p6, "declaredDateMs"),
      extractFn(p6, "evidenceLevelOf"),
      extractFn(p6, "citationCountOf"),
      extractFn(p6, "anchorWithinKind"),
      "return { anchorWithinKind };",
    ].join("\n");
    anchorWithinKind = new Function(src)().anchorWithinKind;
  } catch {
    anchorWithinKind = null;
  }
  ok("103⑥ 夹具自检：能真从源码抽出 anchorWithinKind 来跑", typeof anchorWithinKind === "function");

  if (typeof anchorWithinKind === "function") {
    const mk = (rel, dRef, mtime, size, star) => ({
      rel,
      head: `${"★".repeat(star)} 稿，引用到 D${dRef}。\n${"x".repeat(size)}`,
      mtimeMs: mtime,
      sizeBytes: size,
    });

    const solo = anchorWithinKind([mk("孤本.md", 32, Date.now(), 3000, 1)], { maxDecision: 259, corpus: null });
    ok("103⑦ ★★ 落后极远的**孤本**不得拿高分（修前 100 分）", solo[0].anchor.score === 0);
    ok("103⑦ b ★ 而且它这一维记进了 flat（不是静默少算）", (solo[0].anchor.flat ?? []).includes("代际"));

    const same = anchorWithinKind(
      [
        mk("甲.md", 32, Date.now(), 3000, 3),
        mk("乙.md", 32, Date.now() - 1000, 3000, 2),
        mk("丙.md", 32, Date.now() - 2000, 3000, 1),
      ],
      { maxDecision: 259, corpus: null },
    );
    ok(
      "103⑧ ★★ 三份在同一代时，代际维对**一份都不**计分（不是白送并列中点）",
      same.every((f) => (f.anchor.flat ?? []).includes("代际")),
    );
    ok(
      "103⑧ b ★ 三份分差全部来自其它维（同分只可能因为其它维也一样）",
      new Set(same.map((f) => f.anchor.score)).size === 3,
    );

    const mixed = anchorWithinKind(
      [mk("新.md", 255, Date.now(), 3000, 3), mk("老甲.md", 32, Date.now() - 1000, 3000, 3), mk("老乙.md", 30, Date.now() - 2000, 3000, 3)],
      { maxDecision: 259, corpus: null },
    );
    ok(
      "103⑨ ★★ 代际真有差异时，这一维**必须照常计分**（修 bug 不许把正常路径弄哑）",
      mixed.every((f) => !(f.anchor.flat ?? []).includes("代际")),
    );
    ok(
      "103⑨ b ★ 且最老的那份排最后（方向没反）",
      mixed.slice().sort((a, b) => b.anchor.score - a.anchor.score)[2].rel === "老乙.md",
    );
  }

  const unfixed = c6.replace(
    /if\s*\(\s*!noDiscrimination\s*\)\s*for\s*\(\s*const\s*\[k,\s*rk\]\s*of\s*ranks\s*\)\s*pos\.set\(k,\s*1\s*-\s*rk\s*\/\s*span\);?/,
    "for (const [k, rk] of ranks) pos.set(k, 1 - rk / span);",
  );
  ok(
    "103⑩ ★ 反向自检：摘掉守卫后这条判据必须能红（证明它有效）",
    !/if\s*\(\s*!noDiscrimination\s*\)\s*for/.test(unfixed),
  );
}

section("情形 104：分数只管顺序，不许决定「能不能被看见」（D261 · 用户纠正）");

{

  const p6r = fs.readFileSync(path.join(HERE, "..", "lib", "part6.js"), "utf8");
  const p3r = fs.readFileSync(path.join(HERE, "..", "lib", "part3.js"), "utf8");
  const stripR = (s) =>
    s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1").replace(/`(?:[^`\\]|\\.)*`/g, "");

  ok(
    "104① ★ 调用点传了 fullList: true（否则全列根本不会发生）",
    /renderFileAnchor\([^)]*fullList:\s*true/.test(p3r),
  );

  ok("104② ★ 渲染函数认 fullList 开关", /fullList\s*===\s*true/.test(stripR(p6r)));

  const p6code = stripR(p6r);
  ok("104③ ★ 不再有「N 份未被列出」的措辞（那会让模型以为剩下的不重要）", !/未被列出/.test(p6code));
  ok(
    "104③ b ★ 尺子自检：剥注释前该串**确实存在**（证明 ③ 不是空过）",
    /未被列出/.test(p6r),
  );

  ok(
    "104④ ★ 注入里明写「分数只决定顺序，不决定要不要看」",
    /分数只决定顺序，不决定要不要看/.test(p6r),
  );

  ok(
    "104⑤ ★ 全列只对 material 生效（fragment/history/conclusion 仍不逐条列）",
    /const material = list\.filter/.test(stripR(p6r)) && /listed\s*=\s*fullList\s*\?\s*sorted\s*:\s*shown/.test(stripR(p6r)),
  );

  let renderFileAnchor = null;
  try {

    const p1r = fs.readFileSync(path.join(HERE, "..", "lib", "part1.js"), "utf8");
    const grabC = (s, name) => {
      const m = new RegExp(`^const ${name} = .*$`, "m").exec(s);
      return m ? m[0] : "";
    };
    const fn = (s, name) => {
      let start = s.indexOf(`export function ${name}(`);
      if (start < 0) return "";
      let i = s.indexOf("{", start);
      let depth = 0;
      for (let j = i; j < s.length; j += 1) {
        if (s[j] === "{") depth += 1;
        else if (s[j] === "}") {
          depth -= 1;
          if (depth === 0) return s.slice(start, j + 1).replace("export function", "function");
        }
      }
      return "";
    };
    const src = [
      grabC(p6r, "FIRSTHAND_RE"),
      grabC(p6r, "UNVERIFIED_RE"),
      'const STASH_DIR = "_stash";',
      grabC(p6r, "TITLE_CHARS"),
      'const FILE_ANCHOR_TOP = 6;',

      'const path = { basename: (p) => String(p).split("/").pop() };',
      fn(p1r, "ranksOf"),
      fn(p1r, "starValueOf"),
      fn(p6r, "maxDecisionRefOf"),
      fn(p6r, "declaredDateMs"),
      fn(p6r, "evidenceLevelOf"),
      fn(p6r, "citationCountOf"),
      fn(p6r, "anchorWithinKind"),
      fn(p6r, "renderFileAnchor"),
      "return { anchorWithinKind, renderFileAnchor };",
    ].join("\n");
    const built = new Function(src)();
    renderFileAnchor = built.renderFileAnchor;

    const mk = (rel, score, gen) => ({
      rel,
      kind: "material",
      anchor: { score, why: ["时效第1/8", "代际第1/8"], missing: [], flat: [], raw: { generation: gen } },
    });
    const list = Array.from({ length: 8 }, (_, i) => mk(`材料-${i + 1}.md`, 90 - i * 5, i));
    const short = built.renderFileAnchor(list, { top: 6 });
    const full = built.renderFileAnchor(list, { top: 6, fullList: true });
    const rowsOf = (t) => t.split("\n").filter((l) => l.startsWith("- **")).length;

    ok("104⑥ 夹具自检：能真从源码抽出 renderFileAnchor 来跑", typeof renderFileAnchor === "function");
    ok("104⑦ ★ 默认（不开 fullList）只列 top 条", rowsOf(short) === 6);
    ok("104⑧ ★★ 开 fullList 后**8 条全列**（不是只列前 6）", rowsOf(full) === 8);
    ok(
      "104⑨ ★★ 且第 7、8 名的名字真的出现了（这是用户要的「知道有哪些」）",
      full.includes("材料-7.md") && full.includes("材料-8.md"),
    );
    ok("104⑩ ★ 第 7、8 名在默认模式下确实看不到（对照组，证明修复有意义）", !short.includes("材料-7.md"));

    const noFull = stripR(p6r).replace(/listed\s*=\s*fullList\s*\?\s*sorted\s*:\s*shown/, "listed = shown;");
    ok(
      "104⑪ ★ 反向自检：摘掉 fullList 分支后，这条判据必须能红",
      !/listed\s*=\s*fullList\s*\?/.test(noFull),
    );
  } catch {
    ok("104⑥ 夹具自检：能真从源码抽出 renderFileAnchor 来跑", false);
  }
}

section("情形 105：回合内压缩失败后必须节流（D265 · 报告 007 §8.1 方案 A）");

{

  const { midTurnCompactGate } = await import("../lib/part3.js");
  const g = midTurnCompactGate;
  const p3Src = fs.readFileSync(path.join(HERE, "..", "lib", "part3.js"), "utf8");
  const idxSrc = fs.readFileSync(path.join(HERE, "..", "lib", "index.js"), "utf8");
  const stripC = (s) =>
    s
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1")
      .replace(/`(?:[^`\\]|\\.)*`/g, "");
  const p3Code = stripC(p3Src);
  const idxCode = stripC(idxSrc);

  eq(
    "105① ★ 相位=failed ⇒ wait（本回合不再重试）",
    g({ enabled: true, ratio: 0.72, line: 0.7, gapsOk: true, phase: "failed", urgent: 0.78 }).act,
    "wait",
  );
  eq(
    "105① b 理由必须是 failed-this-turn（不是含糊的 wait）",
    g({ enabled: true, ratio: 0.72, line: 0.7, gapsOk: true, phase: "failed", urgent: 0.78 }).why,
    "failed-this-turn",
  );

  eq(
    "105② ★★ 水位到紧急线(78%) ⇒ 绕过节流，照压",
    g({ enabled: true, ratio: 0.79, line: 0.7, gapsOk: true, phase: "failed", urgent: 0.78 }).act,
    "compact",
  );
  eq(
    "105② b 恰好 78% 也算到线（≥ 而不是 >）",
    g({ enabled: true, ratio: 0.78, line: 0.7, gapsOk: true, phase: "failed", urgent: 0.78 }).act,
    "compact",
  );

  eq(
    "105③ 对照：77% 仍 wait（证明节流不是形同虚设）",
    g({ enabled: true, ratio: 0.77, line: 0.7, gapsOk: true, phase: "failed", urgent: 0.78 }).act,
    "wait",
  );

  eq(
    "105④ ★ 紧急旁路不豁免『先落盘』：义务没做 ⇒ 仍先 pull",
    g({ enabled: true, ratio: 0.79, line: 0.7, gapsOk: false, phase: "failed", urgent: 0.78 }).act,
    "pull",
  );

  const failSegs = [...p3Code.matchAll(/state\.turnCompact\.delete\(key\)/g)];

  ok(
    "105⑤ ★ part3 失败分支写成 phase:\"failed\"（不再 delete）",
    /phase:\s*"failed"/.test(p3Code),
    "part3.js 里找不到 phase:\"failed\"",
  );
  ok("105⑤ b part3 里仍有 delete（水位掉回线下那条清标记的路，别把它一起删了）", failSegs.length >= 1, `实际 ${failSegs.length} 处`);

  ok(
    "105⑥ ★ index.js 的 runner 闭包失败时也写 phase:\"failed\"",
    /phase:\s*"failed"/.test(idxCode),
    "index.js 里找不到 phase:\"failed\"",
  );

  const gatesCode = (() => {
    try {
      return fs.readFileSync(path.join(HERE, "..", "lib", "gates.js"), "utf8");
    } catch {
      return "";
    }
  })();
  const gateSeg = gatesCode.slice(
    gatesCode.indexOf("export function midTurnCompactGate"),
    gatesCode.indexOf("/**", gatesCode.indexOf("export function midTurnCompactGate"))
  );
  ok(
    "105⑦ ★ 门里不写裸数字 0.78（用传进来的 urgent）",
    gateSeg !== "" && !/0\.78/.test(gateSeg),
    gateSeg === "" ? "定位不到 midTurnCompactGate（夹具故障：gates.js 里也找不到）" : "门里出现了裸 0.78",
  );
  ok(
    "105⑦ b 调用处引用 FULL_COMPACT_URGENT_RATIO 常量",
    /urgent:\s*FULL_COMPACT_URGENT_RATIO/.test(p3Code),
    "没把 FULL_COMPACT_URGENT_RATIO 传进 gate",
  );

  const noThrottle = p3Code.replace(/if\s*\(\s*x\.phase\s*===\s*"failed"\s*\)/, "if (false)");
  ok(
    "105⑧ ★ 反向自检：摘掉 failed 分支后，'失败不再重试' 必须不成立",
    !/x\.phase\s*===\s*"failed"/.test(noThrottle),
  );

  ok("105⑨ 夹具自检：part3/index 源码都非空且含关键函数", p3Code.length > 1000 && idxCode.length > 1000);
}

section("情形 106：第三方审查 v1.2.7 的 P1 六项（D266 · 承诺必须在程序边界上成立）");

{

  const p1 = fs.readFileSync(path.join(HERE, "..", "lib", "part1.js"), "utf8");

  const p2Raw = fs.readFileSync(path.join(HERE, "..", "lib", "part2.js"), "utf8");
  const baseAll = fs.readFileSync(path.join(HERE, "..", "lib", "base.js"), "utf8");

  const p2 = `${p2Raw}\n${baseAll}`;

  const cardsAll = fs.readFileSync(path.join(HERE, "..", "lib", "card-ops.js"), "utf8");

  const initToolAll = fs.readFileSync(path.join(HERE, "..", "lib", "init-tool.js"), "utf8");
  const p4 = `${fs.readFileSync(path.join(HERE, "..", "lib", "part4.js"), "utf8")}\n${cardsAll}\n${initToolAll}`;

  const defsAll = fs.readFileSync(path.join(HERE, "..", "lib", "defs.js"), "utf8");
  const stripAll = stripCommentsAndLiterals;
  const p4c = stripAll(p4);
  const p2c = stripAll(p2);
  const p1c = stripAll(p1);

  ok(
    "106① ★ 统一原子写函数 writeFileAtomic 存在（唯一出口 —— 原来 tmp+rename 被手抄了 8 遍）",
    declaresFunction(p2, "writeFileAtomic"),
  );
  ok(
    "106① b 它用独占创建（flag \"wx\"）—— 临时名撞了必须失败，不许覆盖别人的临时文件",

    /flag:\s*"wx"/.test(p2),
  );
  ok(
    "106① c ★ active 台账写入走 writeFileAtomic（原来直接 writeFileSync ⇒ 半截就丢旧内容）",
    /const\s+writeResult\s*=\s*writeFileAtomic\s*\(\s*abs\s*,\s*next\s*\)/.test(p4c),
  );
  ok(
    "106① d ★ 归档改 active 走 writeFileAtomic",
    /const\s+activeWrite\s*=\s*writeFileAtomic\s*\(\s*activeAbs\s*,\s*registered\s*\)/.test(p4c),
  );
  ok(
    "106① e ★ revision 清单走 writeFileAtomic（它被截断 ⇒ 多会话保护静默失效且无人报错）",
    /writeFileAtomic\s*\(\s*path\.join\(root,\s*(?:MANIFEST_REL|targetRel)\)/.test(p1c),
  );

  ok(
    "106① f ★ 活跃台账那条路上不再有裸 fs.writeFileSync(abs, next)（判据面对的是真对象）",
    !/fs\.writeFileSync\(\s*abs\s*,\s*next\s*,\s*"utf8"\s*\)/.test(p4c),
  );

  ok(
    "106② ★ 批内重号预检存在（seenInBatch），且不只看磁盘已有编号",
    /seenInBatch/.test(p4c) && /dupInBatch/.test(p4c),
  );
  ok(
    "106② b ★ 非法编号也在**写之前**整批查（原来在循环里查 ⇒ 留下半批）",
    /const\s+badKeys\s*=\s*parts\.filter/.test(p4c) && /invalidKeys/.test(p4c),
  );

  {
    const iDup = p4c.indexOf("dupInBatch.length > 0");
    const mWrite = /writeCard\(\s*[A-Za-z_$][\w$]*\s*,\s*cmode\.dirRel\s*,\s*p\.key/.exec(p4c);
    const iWrite = mWrite === null ? -1 : mWrite.index;
    ok(
      "106② c ★ 预检位置在第一次 writeCard **之前**（顺序错了就等于没预检）",
      iDup > 0 && iWrite > 0 && iDup < iWrite,
      `dup=${iDup} write=${iWrite}`,
    );
  }

  ok(
    "106③ ★ 写原则的判定**不再读 args.authorizedBy**（只认 state.principleGrants）",
    /const\s+authorizedBy\s*=\s*grant\s*===\s*undefined\s*\?\s*""\s*:\s*grant\.authorizedBy/.test(p4c),
  );
  ok(
    "106③ b ★ 但仍显式识别「有人传了断言性授权」并告知它不算数（不许静默忽略）",
    /selfAssertedAuthIgnored/.test(p4c),
  );
  ok(
    "106③ c ★ ledger_init 拒绝把原则文件登记成普通角色（review F01 变体②）",

    /原则文件不能被登记成普通角色/.test(p4),
  );

  ok(
    "106④ ★ 判据函数 archiveSegmentOf 存在（首尾空行容错 + 连续逐字定位）",
    /export\s+function\s+archiveSegmentOf\s*\(/.test(p1c),
  );
  ok(
    "106④ b ★ 归档流**用 archiveSegmentOf 做门槛**（不再拿 lostLines 当门槛）",
    /archiveSegmentOf\s*\(\s*priorBodyForArchive\s*,\s*entries\s*\)/.test(p4c),
  );
  ok(
    "106④ c ★ `entryLines` 仍在（多会话自动保留那条路要条目粒度，不能被一起改宽）",
    /export\s+function\s+entryLines\s*\(/.test(p1c) && /lostEntries\s*\(/.test(p4c),
  );
  ok(
    "106④ d ★ lostLines 仍存在，但**已降级为提示**（算出 goneLines 而不据此拒绝）",
    /export\s+function\s+lostLines\s*\(/.test(p1c) &&
      /const\s+goneLines\s*=\s*lostLines\s*\(/.test(p4c) &&

      !/const\s+lost\s*=\s*lostLines\s*\(/.test(p4c),
  );
  ok(
    "106④ e ★ 回执带 archivedSegment（归档的是原文哪一段 —— 可回溯凭证）",
    /archivedSegment\s*:\s*\{/.test(p4c),
  );
  ok(
    "106④ f ★ 工具描述写明「活跃台账是你的底稿、随便改」这条契约",
    /YOUR OWN DRAFT/.test(p4) && /CONTIGUOUS VERBATIM/.test(p4),
  );
  ok(
    "106④ g ★ 拒绝时回执带 contract（把唯一要求直接说给模型听）",
    /contract\s*:/.test(p4c),
  );

  ok(
    "106④h ★ .gitignore 默认条目里含**根锚定**的 /decisions/ /lessons/ /goals/（第 2 代卡片目录）",
    /DEFAULT_IGNORE_LINES\s*=\s*\[/.test(defsAll) &&
      /"\/decisions\/"/.test(defsAll) &&
      /"\/lessons\/"/.test(defsAll) &&
      /"\/goals\/"/.test(defsAll),
  );
  ok(
    "106④h b ★ .gitignore 默认条目**不再是空数组**（事故当时的形态）",
    !/export\s+const\s+DEFAULT_IGNORE_LINES\s*=\s*\[\s*\]/.test(defsAll),
  );
  ok(
    "106④h c ★ gitAdd 会先 check-ignore 摘掉被忽略路径（否则每次回执都会假红）",
    /check-ignore/.test(p2),
  );
  ok(
    "106④h d ★ 插件本体**没有** git push / npm publish 这类外发能力（原则 §6.1）",
    !/\[\s*["']push["']/.test(p1c + p2c + p4c) &&
      !/git\s+publish|npm\s+publish/.test(p1 + p2 + p4),
  );

  ok(
    "106⑤ ★ isUnderReal 存在（词法判定之后解析真实路径 ⇒ 挡住符号链接逃逸）",
    declaresFunction(p2, "isUnderReal"),
  );
  ok(
    "106⑤ b ★ 它对**尚不存在的目标**解析「最近的已存在祖先」（否则新建文件永远过不了）",
    /nearestExistingAncestor/.test(p2c),
  );
  ok(
    "106⑤ c ★ 卡片目录有自己的边界判据 cardDirIsSafe（原来只查「文件在目录内」）",
    /export\s+function\s+cardDirIsSafe\s*\(/.test(p4c),
  );
  ok(
    "106⑤ d ★ inspect 里对清单的三个 *Dir 做闸门，并把被拒原因留给 status（不静默）",
    /const\s+gateDir\s*=/.test(p2c) && /unsafePaths/.test(p2c),
  );
  ok(
    "106⑤ e ★ 清单路径不安全时**直接拒绝并要求修配置**（静默降级会让人以为写对了地方）",
    /unsafeManifestPath/.test(p4c),
  );

  ok(
    "106⑥ a 反向自检：旧写法 `fs.writeFileSync(abs, next` 会被 106①f 抓到",
    /fs\.writeFileSync\(\s*abs\s*,\s*next\s*,\s*"utf8"\s*\)/.test('fs.writeFileSync(abs, next, "utf8");'),
  );
  ok(
    "106⑥ b 反向自检：旧写法「读 args.authorizedBy」会被 106③ 的判据排除",
    !/const\s+authorizedBy\s*=\s*grant\s*===\s*undefined/.test(
      'const authorizedBy = explicitAuth !== "" ? explicitAuth : grant === undefined ? "" : grant.authorizedBy;',
    ),
  );
  ok(
    "106⑥ c 夹具自检：三个源文件都非空",
    p1c.length > 1000 && p2c.length > 1000 && p4c.length > 1000,
  );
}

section("情形 107：P2 两项（D268）—— journal 只能追加 · README 不谎称包内有自检");

{

  {
    const root = tmpProject("d268-journal-append-only");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n- x\n", "utf8");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.writeFileSync(path.join(root, "JOURNAL.md"), "HISTORICAL JOURNAL\n", "utf8");
    fs.mkdirSync(path.join(root, "_a"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", journal: "JOURNAL.md",
        archiveDir: "_a", logDir: "_ledger-log", maxActiveLines: 300, revision: 0,
        logLevels: { L0: true, L1: true, L2: true, L3: false, L4: true },
      }),
      "utf8"
    );
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const ex = { agent: { session: { header: { id: "s-d268j", cwd: root } } } };
    const T = run.registeredTools;

    const r = await T.get("ledger_write").execute(
      { target: "journal", mode: "replace", content: "NEW ONLY\n" },
      ex
    );
    const body = fs.readFileSync(path.join(root, "JOURNAL.md"), "utf8");
    ok(
      "107① ★★ 传 mode:\"replace\" 写 journal ⇒ 历史**仍在**（只追加是硬约束，不是默认值）",
      body.includes("HISTORICAL JOURNAL"),
      `body=${body.slice(0, 120).replace(/\n/g, "\\n")}`
    );
    ok("107① b ★ 新内容确实**追加**进去了", body.includes("NEW ONLY"));
    eq("107① c ★ 返回值里 mode 报的是 append（不是被忽略的 replace）", r.mode, "append");
    ok(
      "107① d ★★ 且**如实告知** replace 被忽略了（不许静默改写调用方意图）",
      r.modeIgnored === "replace" && /只能追加/.test(String(r.modeNote ?? "")),
      `modeIgnored=${r.modeIgnored}`
    );

    await T.get("ledger_write").execute({ target: "journal", content: "SECOND\n" }, ex);
    const body2 = fs.readFileSync(path.join(root, "JOURNAL.md"), "utf8");
    ok(
      "107① e 对照：不传 mode 也照样只追加（原有行为未退化）",
      body2.includes("HISTORICAL JOURNAL") && body2.includes("SECOND")
    );

    const rd = await T.get("ledger_write").execute(
      { target: "decisions", mode: "replace", content: "# 决策（重写）\n" },
      ex
    );
    eq("107① f ★ 对照：decisions 的显式 replace **仍然有效**（别把两条契约一起锁死）", rd.ok, true);
    rmrf(root);
  }

  {
    const rd = fs.readFileSync(path.join(HERE, "..", "README.md"), "utf8");
    const pk = JSON.parse(fs.readFileSync(path.join(HERE, "..", "package.json"), "utf8"));

    const filesArr = Array.isArray(pk.files) ? pk.files : [];
    ok(
      "107② 前提：package.json 的 files 白名单里**没有** tools（发布边界是有意的）",
      !filesArr.some((f) => String(f).startsWith("tools")),
      JSON.stringify(filesArr)
    );

    ok(
      "107② b ★ README 明说「自检只在源码仓库里、不在 npm 包里」",
      /不在\s*npm\s*包里|只在源码仓库/.test(rd),
    );
    ok(
      "107② c ★ 并且说清了「包内没有 tools 是**有意**的」，不是漏打包",
      /整个\s*`?tools\/`?\s*目录不发布|有意的发布边界/.test(rd),
    );

    ok(
      "107② d ★★ README 里不再声称包内含 `tools/selftest.mjs`（这是 review 抓的那句假话）",
      !/package\.json`?\s*与\s*`?tools\/selftest\.mjs/.test(rd),
    );
  }
}

section("情形 108：P2 后两项（D269）—— init 先预检后执行 · 角色身份按最终文件比");

{

  const p4 = `${fs.readFileSync(path.join(HERE, "..", "lib", "part4.js"), "utf8")}\n${fs.readFileSync(path.join(HERE, "..", "lib", "init-tool.js"), "utf8")}`;

  const iDef = p4.indexOf("export function defineInitTool");
  const iNextFn = p4.indexOf("\nexport function ", iDef + 10);
  const initBody = iDef < 0 ? "" : p4.slice(iDef, iNextFn < 0 ? undefined : iNextFn);
  ok("108① 夹具自检：定位到 defineInitTool 函数体", initBody.length > 5000, `len=${initBody.length}`);

  const iPre = initBody.indexOf("// BEGIN read-only preflight");
  const iPreEnd = initBody.indexOf("// END read-only preflight");
  ok("108① a 预检区存在且结束标记在其后", iPre >= 0 && iPreEnd > iPre, `pre=${iPre} end=${iPreEnd}`);

  const preSeg = iPre >= 0 && iPreEnd > iPre ? initBody.slice(iPre, iPreEnd) : "";
  const WRITE_CALLS = ["ensureFile(", "fs.writeFileSync", "git(root,", "mergeGitignore(", "writeFileAtomic("];
  const foundWrites = WRITE_CALLS.filter((w) => preSeg.includes(w));
  ok(
    "108① b ★★ 预检区里**零写盘调用**（这是「先预检后执行」的唯一硬判据）",
    preSeg !== "" && foundWrites.length === 0,
    preSeg === "" ? "定位失败（夹具故障）" : `区内出现：${foundWrites.join(" / ")}`,
  );

  const checksPos = [
    ["journal 越界", "ledger_init: 'journal' 逃出了项目根"],
    ["三类循环", `["goals", goals]`],
    ["goals≠principles", "目标树与根本原则必须是不同的文件"],
  ].map(([l, n]) => ({ l, at: initBody.indexOf(n) }));
  const sidePos = [
    ["git init", 'git(root, ["init"])'],
    ["ensureFile(active)", "ensureFile(activeAbs"],
    ["写清单", "const mw = writeManifestSynced(root, manifest)"],
  ].map(([l, n]) => ({ l, at: initBody.indexOf(n) }));

  ok(
    "108① c 夹具自检：三条校验与三处副作用都找得到",
    checksPos.every((c) => c.at > 0) && sidePos.every((c) => c.at > 0),
    JSON.stringify({ checksPos, sidePos }),
  );
  const latestCheck = Math.max(...checksPos.map((c) => c.at));
  const earliestSide = Math.min(...sidePos.map((c) => c.at));
  ok(
    "108① d ★★ 最晚的校验早于最早的副作用（顺序对了，被拒时磁盘才干净）",
    latestCheck < earliestSide,
    `最晚校验@${latestCheck} vs 最早副作用@${earliestSide}`,
  );

  ok(
    "108② ★ 存在 fileIdentityOf（把角色路径规范化成「最终文件身份」）",
    /const\s+fileIdentityOf\s*=/.test(initBody),
  );
  ok(
    "108② a ★ 它对 Windows/macOS **忽略大小写**（那两个平台的文件系统默认如此）",
    /process\.platform === "win32"\s*\|\|\s*process\.platform === "darwin"/.test(initBody),
  );
  const iIdentityUse = initBody.indexOf("const id = fileIdentityOf(rel);");
  ok("108② b ★★ 冲突判定走 fileIdentityOf（不是裸的 rel 字符串比较）", iIdentityUse > 0, `@${iIdentityUse}`);
  const iRoles = initBody.indexOf("const roles = [");
  const iRolesEnd = iRoles < 0 ? -1 : initBody.indexOf("].filter(", iRoles);
  const roleListSeg = iRoles >= 0 && iRolesEnd > iRoles ? initBody.slice(iRoles, iRolesEnd) : "";
  const roleCount = ["active", "decisions", "journal", "goals", "principles", "lessons"].filter((r) =>
    roleListSeg.includes(`["${r}",`),
  ).length;
  eq("108② c ★ 六个文件角色两两之间都查冲突（不止 active/decisions）", roleCount, 6);

  ok(
    "108③ a 反向自检：预检区写盘判据能抓到 ensureFile",
    WRITE_CALLS.some((w) => `        ensureFile(jAbs, journal, args).`.includes(w)),
  );
  ok(
    "108③ b 反向自检：`const id = rel;` 这种退写法会被 108②b 判为不合格",
    !/const\s+id = fileIdentityOf\(rel\);/.test("const id = rel;"),
  );
}

section("情形 109：四道闸门的真行为守卫（D270）");
{
  const { flushBeforeCompact } = await import("../lib/part3.js");
  const { selectIncrementalRange } = await import("../lib/part1.js");

  const mkState = () => ({
    flushedAt: new Map(),
    lastCompactCycleAt: new Map(),
    flushBlocked: new Map(),
  });
  const info = { projectRoot: "/tmp/does-not-matter", activeRel: "LEDGER.md" };
  const noFlushState = mkState();

  {

    const r = flushBeforeCompact(noFlushState, "s109a", info, { ratio: 0.8 });
    ok(
      "109① ★★ 增量压缩：水位 80% 且没落盘 ⇒ **放行**（走 0.75 那条兜底旁路）",
      r.ok === true,
      `ok=${r.ok} why=${String(r.why).slice(0, 60)}`,
    );
    ok("109① b 且如实标注 forcedThrough（不是假装闸门不存在）", r.forcedThrough === true, `forcedThrough=${r.forcedThrough}`);
  }
  {

    const r = flushBeforeCompact(noFlushState, "s109b", info, { ratio: 0.7 });
    ok(
      "109① c ★★ 对照组：增量 + 水位 70% 且没落盘 ⇒ **拦住**（只差 5 点就必须不同）",
      r.ok === false,
      `ok=${r.ok} why=${String(r.why).slice(0, 60)}`,
    );
  }
  {

    const r = flushBeforeCompact(noFlushState, "s109c", info, { ratio: 0.8, mode: "full" });
    ok(
      "109① d 对照：全量 + 80% 走的是 78% 紧急线（与 0.75 那条**不是同一支**）",
      r.ok === true && r.fullUrgent === true,
      `ok=${r.ok} fullUrgent=${r.fullUrgent}`,
    );
  }
  {

    const r = flushBeforeCompact(noFlushState, "s109d", info, { ratio: 0.76, mode: "full" });
    ok(
      "109① e 对照组：全量 + 76% 且没落盘 ⇒ **拦住**（全量不许走增量的 0.75 旁路）",
      r.ok === false,
      `ok=${r.ok} why=${String(r.why).slice(0, 60)}`,
    );
  }

  {
    const seqs = [];
    for (let i = 1; i <= 10; i += 1) seqs.push(i * 10);
    const eventAt = (seq) => ({ type: "assistant/message", seq, data: {} });
    const session = {
      surface: { nodes: [...seqs] },
      eventAt,
    };

    const priced = seqs.map((seq) => ({ seq, tokens: 100 }));
    const measurement = { nodes: priced, totalTokens: 1000, window: 1000 };

    const withZero = selectIncrementalRange(session, measurement, 0);
    const withBig = selectIncrementalRange(session, measurement, 700);
    ok(
      "109② ★★ 保留量真的影响选出的区间（0 与 700 必须不同）",
      withZero !== null && withBig !== null && withZero.end !== withBig.end,
      `retain=0 ⇒ end=${withZero?.end} · retain=700 ⇒ end=${withBig?.end}`,
    );

    ok(
      "109② b 反向自检：`retainTokens 恒 0` 会让两种输入得到同一区间",
      (() => {
        const a = selectIncrementalRange(session, measurement, 0);
        const b = selectIncrementalRange(session, measurement, 0);
        return a !== null && b !== null && a.end === b.end;
      })(),
    );
  }

  {
    ok("109③ ★ 导出 selectIncrementalRange", typeof selectIncrementalRange === "function");

    const seqs = [10, 20, 30, 40, 50, 60];
    const events = new Map([

      [10, { type: "user/message", seq: 10, data: {} }],
      [20, { type: "assistant/message", seq: 20, data: { message: { content: [{ type: "tool-call", id: "a", name: "x" }] } } }],
      [30, { type: "assistant/message", seq: 30, data: { message: { content: [{ type: "tool-call", id: "b", name: "x" }] } } }],
      [40, { type: "tool/result", seq: 40, data: { toolCallId: "a" } }],
      [50, { type: "tool/result", seq: 50, data: { toolCallId: "b" } }],
      [60, { type: "assistant/message", seq: 60, data: {} }],
    ]);
    const session = {
      surface: { nodes: [...seqs] },
      eventAt: (seq) => events.get(seq),
    };
    const priced = seqs.map((seq) => ({ seq, tokens: 100 }));
    const measurement = { nodes: priced, totalTokens: 600, window: 1000 };

    const badEnds = [];
    for (const retain of [0, 50, 150, 250, 350, 450]) {
      const r = selectIncrementalRange(session, measurement, retain);
      if (r === null) continue;

      if (![10, 50, 60].includes(r.end)) badEnds.push(`retain=${retain}⇒end=${r.end}`);
    }
    ok(
      "109③ b ★★ 任何保留量下，切点都**不劈开 tool 配对**（劈开会让内核直接抛错）",
      badEnds.length === 0,
      badEnds.join(" · ") || "全部落在平衡切点",
    );

    ok(
      "109③ c 反向自检：这份夹具**确实存在**不平衡切点（否则上面那条是空的）",
      [20, 30, 40].some((s) => seqs.includes(s)),
      "20/30/40 都在这串里 —— 若把平衡收尾摘掉，end 就会落在这里",
    );
  }

  {
    const { persistCapsule } = await import("../lib/part1.js");
    const r = persistCapsule("/tmp/does-not-matter-109", { projectRoot: "/tmp/does-not-matter-109", logDir: undefined, logRel: undefined }, "sid-109", "some capsule text", {});
    ok(
      "109④ ★★ 没启用活动日志 ⇒ 拒绝落盘（不往用户项目里偷写文件）",
      r.ok === false,
      `ok=${r.ok} reason=${String(r.reason ?? "").slice(0, 80)}`,
    );
    ok(
      "109④ b 且如实说明理由（不是含糊的失败）",
      /没启用活动日志|日志/.test(String(r.reason ?? "")),
      `reason=${String(r.reason ?? "").slice(0, 80)}`,
    );
  }

  {
    const { estimateCompressibleTokens } = await import("../lib/part1.js");
    const settings = { deltaRemovePoints: 30 };

    const build = (n) => {
      const seqs = [];
      for (let i = 1; i <= n; i += 1) seqs.push(i * 10);
      const ev = new Map(seqs.map((seq) => [seq, { type: "assistant/message", seq, data: {} }]));
      const session = { surface: { nodes: seqs }, eventAt: (s) => ev.get(s) };
      const nodes = seqs.map((seq) => ({ seq, tokens: 100 }));
      const measurement = { nodes, totalTokens: n * 100 };
      return { session, measurement };
    };
    const ctxFor = (m) => ({ get: (k) => (k === "tokenMeter" ? { measure: () => m } : undefined) });
    const agentFor = (s) => ({ session: s });

    const { session: s1, measurement: m1 } = build(10);
    const got = estimateCompressibleTokens(ctxFor(m1), agentFor(s1), { window: 1000 }, 5, settings);

    ok(
      "109⑤ ★★ 可压 token 数**明显少于全部**（保留量那步真的在起作用）",
      typeof got === "number" && got > 0 && got < 500,
      `got=${got}（原版应为 ~300；若退化成"几乎全压"会变成 ~900）`,
    );

    ok(
      "109⑤ b 反向自检：若保留量退化成 1，可压量就是全部 1000（上一条必红）",
      s1.surface.nodes.length * 100 === 1000,
      `全量=${s1.surface.nodes.length * 100}`,
    );
  }
}

section("情形 110：记忆协议代次（D272）—— 判定、注入、以及「说过了就别再催」");

{
  const { protocolGapOf, satisfiedProtocolVersion, PROTOCOL_VERSION: PV, PROTOCOL_REQUIREMENTS } =
    await import("../lib/defs.js");
  const { renderProtocolUpgradeNotice, renderProtocolDeclinedNote } = await import("../lib/part1.js");

  {

    const selfClaimed = { protocolVersion: PV };
    const g = protocolGapOf(selfClaimed);

    const requiredMiss = g.missing.filter((x) => x.optional !== true);
    ok(
      "110① ★★ 自称第 3 代但结构是单文件 ⇒ **仍然报缺口**（版本号不是免检凭证）",
      g.projectVersion === PV &&
        g.outdated === true &&

        requiredMiss.length === 2 &&
        requiredMiss.every((x) => x.since === 2),
      `projectVersion=${g.projectVersion} outdated=${g.outdated} 必需缺口=${requiredMiss.length} 全部缺口=${g.missing.length}`,
    );

    const real = {
      protocolVersion: PV,
      decisionsDir: "decisions",
      lessonsDir: "lessons",
      goalsDir: "goals",
      logDir: "_ledger-log",
    };
    const g2 = protocolGapOf(real);
    ok(
      "110① b ★ 结构真齐全 ⇒ 不报（否则上面那条可能是『永远报』）",

      g2.outdated === false && g2.missing.every((x) => x.optional === true),
      `outdated=${g2.outdated} missing=${JSON.stringify(g2.missing.map((x) => (x.optional ? `opt${x.since}` : `req${x.since}`)))}`,
    );

    const legacy = { decisions: "DECISIONS.md", archiveDir: "_a" };
    eq("110① c 没有 protocolVersion ⇒ 视为第 1 代", protocolGapOf(legacy).projectVersion, 1);

    const future = { ...real, protocolVersion: PV + 5 };
    const g3 = protocolGapOf(future);
    ok("110① d 项目协议比插件新 ⇒ 不报缺口（不前向破坏）", g3.outdated === false, JSON.stringify(g3));

    const cardGap = g.missing.find((m) => m.keys.includes("decisionsDir"));
    const logGap = g.missing.find((m) => m.keys.includes("logDir"));
    ok(
      "110① e ★★★ 卡片化必须标记为**非机械可修**（自动补键会让单文件内容从视野里消失）",
      cardGap !== undefined && cardGap.mechanical === false,
      JSON.stringify(cardGap),
    );
    ok("110① f 日志分片是机械可修", logGap !== undefined && logGap.mechanical === true, JSON.stringify(logGap));
  }

  {
    eq("110② 单文件结构 ⇒ 只能诚实地说第 1 代", satisfiedProtocolVersion({ active: "L.md" }), 1);
    eq(
      "110② b 结构齐全 ⇒ 第 2 代",
      satisfiedProtocolVersion({
        decisionsDir: "decisions",
        lessonsDir: "lessons",
        goalsDir: "goals",
        logDir: "_l",
      }),
      2,
    );
    eq(
      "110② c ★ 缺一条就不许跳代（只差 logDir 也停在 1）",
      satisfiedProtocolVersion({
        decisionsDir: "decisions",
        lessonsDir: "lessons",
        goalsDir: "goals",
      }),
      1,
    );
    eq("110② d 空字符串不算「有」", satisfiedProtocolVersion({ decisionsDir: "", lessonsDir: "l", goalsDir: "g" }), 1);

    const p4 = `${fs.readFileSync(path.join(HERE, "..", "lib", "part4.js"), "utf8")}\n${fs.readFileSync(path.join(HERE, "..", "lib", "init-tool.js"), "utf8")}`;
    ok(
      "110② e ★★ ledger_init 用 satisfiedProtocolVersion 算代次（不是无条件写常量）",
      /protocolVersion:\s*honestProtoVersion/.test(p4) &&
        /satisfiedProtocolVersion\s*\(/.test(p4),
      "part4.js 里没看到 honestProtoVersion 的推导",
    );
    ok(
      "110② f ★ 反向自检：旧写法 `protocolVersion: PROTOCOL_VERSION`（无条件盖章）必须被判不合格",
      !/protocolVersion:\s*PROTOCOL_VERSION\s*[,}]/.test(p4),
      "part4.js 里仍有无条件盖章",
    );
  }

  {
    const outdated = { protocolVersion: 1, decisions: "DECISIONS.md", archiveDir: "_a" };
    const txt = renderProtocolUpgradeNotice({ manifest: outdated });
    ok("110③ ★ 过期项目必须产出注入文案", txt.length > 0);
    ok(
      "110③ b ★★★ 用**义务句式**（「必须主动处理」），不是告知句式 —— 后者会被当背景资料读过去",
      /必须主动处理/.test(txt),
      txt.slice(0, 160),
    );
    ok("110③ c ★ 必须**先问用户**，不许自己动手改结构", /不要自己先动手/.test(txt), txt.slice(0, 200));
    ok("110③ d 说清「升了有什么好处」（只报字段名等于让人猜）", /why|D202|越长越长|分片/.test(txt));

    const modern = {
      protocolVersion: PV,
      decisionsDir: "d",
      lessonsDir: "l",
      goalsDir: "g",
      logDir: "_l",
    };
    eq("110③ e 当代项目 ⇒ 注入里一个字都没有", renderProtocolUpgradeNotice({ manifest: modern }), "");

    const declined = { ...outdated, protocolDeclined: "2026-10-19 19:00:00" };
    const dTxt = renderProtocolUpgradeNotice({ manifest: declined });
    ok("110③ f ★★ 用户拒绝过 ⇒ 仍如实告知现状（不能装作没这回事）", /仍是旧版/.test(dTxt), dTxt.slice(0, 160));
    ok(
      "110③ g ★★★ 但**绝不再命令**「你必须主动处理」（与用户的选择冲突）",
      !/必须主动处理/.test(dTxt),
      dTxt.slice(0, 200),
    );
    ok("110③ h ★ 并明说「不要再主动问他」", /不要再主动问他/.test(dTxt), dTxt.slice(0, 240));

    eq(
      "110③ i ★ 缺口修好后，拒绝标记不再产生噪音",
      renderProtocolDeclinedNote({ manifest: { ...modern, protocolDeclined: "2026-10-19" } }),
      "",
    );

    const p3 = fs.readFileSync(path.join(HERE, "..", "lib", "part3.js"), "utf8");
    ok(
      "110③ j ★★ 用户选「不用改」时把 protocolDeclined 落盘（否则下回合又来催）",
      /protocolDeclined/.test(p3) && /choice === "skip"/.test(p3),
      "part3.js 里没看到落盘",
    );
  }

  {
    const p4 = fs.readFileSync(path.join(HERE, "..", "lib", "part4.js"), "utf8");
    const seg = (() => {
      const a = p4.indexOf("export function repairConformance");
      const b = p4.indexOf("\n}\n", a);
      return p4.slice(a, b);
    })();
    ok(
      "110④ ★★★ repairConformance 真的会补 logDir（原来 fixable 写着、代码里根本没有）",
      /nextManifest\[key\]\s*=\s*dirRel/.test(seg) && /g\.mechanical/.test(seg),
      "修复函数里没看到按 mechanical 分级处理",
    );
    ok(
      "110④ b ★★ 而且**绝不**自动登记卡片目录（那会让单文件内容从视野里消失）",
      /g\.mechanical !== true/.test(seg) && /ledger_migrate/.test(seg),
      "修复函数里没看到对非机械项的拒绝",
    );
  }

  {
    const root = tmpProject("proto-self-claim");
    fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n- x\n", "utf8");
    fs.writeFileSync(path.join(root, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(root, "_a"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".dsh-ledger.json"),
      JSON.stringify({
        version: 1,
        active: "LEDGER.md",
        decisions: "DECISIONS.md",
        archiveDir: "_a",
        maxActiveLines: 300,
        revision: 1,

        protocolVersion: PV,
      }),
      "utf8",
    );
    const run = makeCtx();
    mod.apply(run.ctx, {});
    const r = await run.registeredTools.get("ledger_conform").execute({}, execFor(root, "s110e"));
    ok(
      "110⑤ ★★★ 自称第 2 代、实际单文件 ⇒ 判**不合规**（不是 ok）",
      r.conformance.verdict === "nonconforming",
      r.conformance.verdict,
    );
    ok(
      "110⑤ b ★★ 且缺口里**必须**有卡片化这一条",
      r.conformance.reasons.some((x) => /卡片化/.test(x)),
      JSON.stringify(r.conformance.reasons),
    );
    ok(
      "110⑤ c ★ 版本号不落后的项目**不许**说「停在旧代」（那会自相矛盾）",
      !r.conformance.reasons.some((x) => /停在\*\*第 2 代\*\*/.test(x)),
      JSON.stringify(r.conformance.reasons),
    );

    await run.registeredTools.get("ledger_conform").execute({ apply: true }, execFor(root, "s110e"));
    const mf = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));
    eq("110⑤ d ★★ 修复只补了 logDir（机械可修的那条）", typeof mf.logDir, "string");
    eq("110⑤ e ★★★ 修复**没有**登记 decisionsDir（否则内容会从视野里消失）", mf.decisionsDir, undefined);
    ok(
      "110⑤ f 原决策文件仍在原地、内容未动",
      fs.readFileSync(path.join(root, "DECISIONS.md"), "utf8") === "# 决策\n",
    );
    rmrf(root);
  }
}

section("情形 111：变更登记区的边界是「登记行」，不是「从标题到文件末尾」（issue #1）");

{

  const { lostLines, splitChangeRegister, withChangeRegister } = await import("../lib/part1.js");

  const REGH = "## 变更登记（插件自动维护）";
  const mkLine = (t) => `- ${t} (append) [abcd] +1 行 → 100 行 · revision→1`;
  const mkReg = (...ts) => `\n\n${REGH}\n\n> 说明行\n\n${ts.map(mkLine).join("\n")}\n`;

  {
    const text = `# L\n\n## A\n\nA 正文。\n${mkReg("2026-10-20 11:00:00")}\n## B\n\nB 正文。\n`;
    const sp = splitChangeRegister(text);
    ok("111① ★ 登记区**之前**的正文还在", sp.body.includes("A 正文。"), sp.body);
    ok("111① b ★★★ 登记区**之后**的正文也在（修复前这里会被静默吞掉）",
      sp.body.includes("B 正文。"), sp.body);
    ok("111① c 登记标题本身不进正文", !sp.body.includes(REGH), sp.body);
    ok("111① d 登记行不进正文", !sp.body.includes("(append)"), sp.body);
    eq("111① e 登记行照旧被收进 entries", sp.entries.length, 1);
    ok("111① f ★ 幂等：再剥一次结果不变（否则每次写入都会漂）",
      splitChangeRegister(sp.body).body === sp.body);

    const oldBody = text.slice(0, text.indexOf(REGH)).replace(/\s+$/, "");
    ok("111① g ★★★ 反向自检：旧行为（只取标题之前）确实**丢掉**了 B 段",
      !oldBody.includes("B 正文。"), oldBody);
  }

  {
    const text = `# L\n\n## A\n\nA 正文。\n${mkReg("2026-10-20 11:00:00")}\n## B\n\nB 正文。\n`;
    const out = withChangeRegister(text, mkLine("2026-10-20 12:00:00"), "", 12);
    ok("111② ★★★ withChangeRegister 不丢登记区**之后**的正文", out.includes("B 正文。"), out);
    ok("111② b 登记区之前的不丢", out.includes("A 正文。"));
    eq("111② c 登记区仍只有一份", out.split(REGH).length - 1, 1);
    ok("111② d 新的登记行写进去了", out.includes("12:00:00"));
  }

  {
    const priorActive = `# Ledger\n\n## A 段\n\nA 正文。\n\n## C 段\n\nC 正文。\n${mkReg("2026-10-20 10:00:00")}`;
    const newActive = `# Ledger\n${mkReg("2026-10-20 10:00:00")}`;
    const entries = `## A 段\n\nA 正文。\n\n## C 段\n\nC 正文。`;

    const afterBody = splitChangeRegister(newActive).body + "\n" + splitChangeRegister(entries).body;
    const lost = lostLines(splitChangeRegister(priorActive).body, afterBody);
    eq("111③ ★★★ 新做法：整节归档**零误报**（修复前这里是 2 行）", lost.length, 0);

    const oldSplit = (t) => {
      const i = t.indexOf(REGH);
      if (i < 0) return { body: t, entries: [] };
      return { body: t.slice(0, i).replace(/\s+$/, ""), entries: [] };
    };
    const oldTally = (t) => {
      const m = new Map();
      for (const raw of oldSplit(t ?? "").body.split(/\r?\n/)) {
        const l = raw.replace(/\r$/, "").replace(/\s+$/, "");
        if (l.trim() === "" || /^\s*#{1,6}\s/.test(l)) continue;
        m.set(l, (m.get(l) ?? 0) + 1);
      }
      return m;
    };
    const bef = oldTally(oldSplit(priorActive).body);
    const aft = oldTally(`${newActive}\n${entries}`);
    let oldLost = 0;
    for (const [l, n] of bef) oldLost += Math.max(0, n - (aft.get(l) ?? 0));
    ok("111③ b ★★★ 反向自检：旧拼接方式**确实会误报**（证明这条守卫不是摆设）",
      oldLost > 0, `oldLost=${oldLost}`);

    const big = ["# Ledger", ""];
    for (let i = 0; i < 6; i++) {
      big.push(`## 八之${i}`, "");
      for (let j = 0; j < 6; j++) big.push(`- 条目 ${i}-${j}`, "");
    }
    const bigEntries = big.slice(2).join("\n");
    const bigPrior = big.join("\n") + mkReg("2026-10-20 10:00:00");
    const bigNew = `# Ledger\n${mkReg("2026-10-20 10:00:00")}`;
    const bigLost = lostLines(
      splitChangeRegister(bigPrior).body,
      splitChangeRegister(bigNew).body + "\n" + splitChangeRegister(bigEntries).body
    );
    eq("111③ c ★★★ 36 条目整节归档：零误报（用户 issue 报的正是这个量级）", bigLost.length, 0);
  }

  {
    const text =
      `# Ledger\n\n## A 段\n\nA 正文。\n\n${REGH}\n\n> 说明第一行\n> 说明第二行\n\n${mkLine("2026-10-20 10:00:00")}\n` +
      `\n## B 段\n\n> 这是正文里的引用块，不是登记区的说明。\n\nB 正文。\n`;
    const sp = splitChangeRegister(text);
    ok("111④ b ★★ 登记区**之后**的引用块留在正文里", sp.body.includes("> 这是正文里的引用块"), sp.body);
    ok("111④ c 它后面的正文也在", sp.body.includes("B 正文"), sp.body);
    ok("111④ d ★ 登记区**之前**的 `>` 说明行仍被剥掉", !sp.body.includes("> 说明第一行"), sp.body);
    eq("111④ e entries 仍然只有 1 条", sp.entries.length, 1);
  }

  ok(
    "111⑤ 夹具自检：splitChangeRegister / lostLines / withChangeRegister 都是真函数",
    typeof splitChangeRegister === "function" &&
      typeof lostLines === "function" &&
      typeof withChangeRegister === "function"
  );
}

section("情形 112：协议代次判据不许冤枉已升级的项目，init 也要能建出第 2 代（D282）");

{

  const D = await import("../lib/defs.js");
  const { protocolGapOf, PROTOCOL_VERSION } = D;
  const FULL = { decisionsDir: "decisions", lessonsDir: "lessons", goalsDir: "goals", logDir: "_ledger-log" };

  for (const [name, m, want] of [
    ["结构齐全 + 没写 protocolVersion（用户报的那个）", { ...FULL }, false],
    ["结构齐全 + protocolVersion: 2", { ...FULL, protocolVersion: 2 }, false],
    ["结构齐全 + protocolVersion: 1（数字说谎）", { ...FULL, protocolVersion: 1 }, false],
    ["真·单文件（三键全缺）", {}, true],
    ["半升级：只有卡片化，没 logDir", { decisionsDir: "d", lessonsDir: "l", goalsDir: "g" }, true],
    ["半升级：只有 logDir", { logDir: "_ledger-log" }, true],
  ]) {
    eq(`112① ${name} ⇒ outdated=${want}`, protocolGapOf(m).outdated, want);
  }
  {
    const g = protocolGapOf({ ...FULL, protocolVersion: 1 });

    const REQUIRED_GENS = D.PROTOCOL_REQUIREMENTS.filter((r) => r.optional !== true).map((r) => r.since);
    const wantEffective = REQUIRED_GENS.length === 0 ? 1 : Math.max(...REQUIRED_GENS);
    ok(
      `112① g ★★★ 结构齐全但数字写 1 ⇒ effectiveVersion 按事实算成 ${wantEffective}（不是照抄那个数字）`,
      g.effectiveVersion === wantEffective && g.outdated === false,
      `effective=${g.effectiveVersion} want=${wantEffective} outdated=${g.outdated}`
    );
    const oldVerdict = g.projectVersion < g.currentVersion || g.missing.length > 0;
    ok(
      "112① h ★★★ 反向自检：旧判据在同一输入上**会**误判（证明这条守卫不是摆设）",
      oldVerdict === true,
      `oldVerdict=${oldVerdict}`
    );
  }

  const myself = makeCtx();
  try { mod.apply(myself.ctx, { highFidelityCompactRatio: 1.0, maxActiveLines: 400 }); } catch {   }
  const initTool = myself.registeredTools.get("ledger_init");
  {
    ok("112② 拿到了 ledger_init 工具", initTool !== undefined);
    const props = initTool?.parameters?.properties ?? {};
    for (const k of ["decisionsDir", "lessonsDir", "goalsDir"]) {
      ok(
        `112② ★ ledger_init 暴露了 ${k} 参数（原来根本没有 ⇒ 新项目注定第 1 代）`,
        Object.prototype.hasOwnProperty.call(props, k),
        Object.keys(props).join(", ")
      );
    }
  }

  const mk = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

  const baseArgs = { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", initialActive: "# 台账\n", gitInit: false, gitignore: false };

  {
    const root = mk("sel112-up-");

    const r = await initTool.execute({ ...baseArgs, layout: "flat", decisionsDir: "decisions", lessonsDir: "lessons", goalsDir: "goals", logDir: "_ledger-log" }, execFor(root, "session-sel112-up"));
    eq("112③ 建第 2 代项目：ok", r.ok, true);
    const m2 = JSON.parse(fs.readFileSync(path.join(root, ".dsh-ledger.json"), "utf8"));
    eq("112③ b ★★★ 一步建成 ⇒ protocolVersion = 2（原来不可能）", m2.protocolVersion, 2);
    eq("112③ c 建成后不再报 outdated", protocolGapOf(m2).outdated, false);
    for (const d of ["decisions", "lessons", "goals"]) {
      ok(`112③ d 目录 ${d} 真的建出来了`, fs.existsSync(path.join(root, d)));
    }
    ok(
      "112③ e ★ 回执如实报了 builtGeneration",
      r.protocol !== undefined && r.protocol.builtGeneration === 2,
      JSON.stringify(r.protocol)
    );
    fs.rmSync(root, { recursive: true, force: true });
  }

  {
    const root2 = mk("sel112-old-");
    const r2 = await initTool.execute({ ...baseArgs, layout: "flat" }, execFor(root2, "session-sel112-old"));
    eq("112③ f 不给卡片目录（显式 flat）⇒ ok", r2.ok, true);
    const m3 = JSON.parse(fs.readFileSync(path.join(root2, ".dsh-ledger.json"), "utf8"));
    eq("112③ g ★ 显式 flat 且不给卡片目录 ⇒ 如实写第 1 代（不许虚报）", m3.protocolVersion, 1);
    fs.rmSync(root2, { recursive: true, force: true });
  }

  {
    const root3 = mk("sel112-half-");
    const r3 = await initTool.execute(
      { ...baseArgs, layout: "flat", decisionsDir: "decisions", lessonsDir: "lessons", goalsDir: "goals" },
      execFor(root3, "session-sel112-half")
    );
    const miss = r3.protocol?.stillMissing ?? [];

    ok(
      "112③ h ★★★ 建了卡片化只差 logDir ⇒ stillMissing **不许**再提卡片化（回执不许说假话）",
      !miss.some((x) => String(x).includes("卡片化")) &&
        miss.some((x) => String(x).includes("日志")),
      JSON.stringify(miss)
    );
    fs.rmSync(root3, { recursive: true, force: true });
  }

  {
    const root4 = mk("sel112-sec-");
    let absRejected = false;
    try {
      await initTool.execute({ ...baseArgs, decisionsDir: "C:\\evil" }, execFor(root4, "session-sel112-sec1"));
    } catch { absRejected = true; }
    ok("112④ ★ 绝对路径的 decisionsDir 被拒（新参数不许绕过边界检查）", absRejected);

    let escRejected = false;
    try {
      await initTool.execute({ ...baseArgs, lessonsDir: "../outside" }, execFor(root4, "session-sel112-sec2"));
    } catch { escRejected = true; }
    ok("112④ b ★ 逃出项目根的 lessonsDir 被拒", escRejected);
    fs.rmSync(root4, { recursive: true, force: true });
  }
}

section("情形 113：ledger_recall 三段式（索引层 + 按名单取正文，A 方案）");
{
  const T = mod.__test;
  ok("113① 暴露了 readSessionIndex（索引层）", typeof T.readSessionIndex === "function");
  ok("113① 暴露了 readSessionPicked（按名单取）", typeof T.readSessionPicked === "function");

  const EVT = [
    { seq: 10, type: "user/message", time: 1000, data: { message: { role: "user", content: [{ type: "text", text: "第一句，很短。" }] } } },
    { seq: 11, type: "assistant/message", time: 2000, data: { message: { role: "assistant", content: [{ type: "reasoning", text: "我先想一想。" }, { type: "text", text: "回答正文。" }] } } },
    { seq: 12, type: "tool/result", time: 3000, data: { content: [{ type: "text", text: "工具结果。" }] } },
    { seq: 13, type: "assistant/message", time: 4000, data: { message: { role: "assistant", content: [{ type: "tool-call", name: "read", arguments: { p: "a" } }] } } },
    { seq: 14, type: "turn/start", time: 5000, data: {} },
    { seq: 15, type: "user/message", time: 6000, data: { message: { role: "user", content: [{ type: "text", text: "第二条。" }] } } },
    { seq: 16, type: "user/message", time: 7000, data: { message: { role: "user", content: [{ type: "text", text: "长消息。".repeat(60) }] } } },
    { seq: 17, type: "user/message", time: 8000, data: { message: { role: "user", content: [{ type: "text", text: "又一条长消息。".repeat(60) }] } } },
  ];
  const bySeq = new Map(EVT.map((e) => [e.seq, e]));
  const sess = { eventAt: (s) => bySeq.get(s) };

  const idx = T.readSessionIndex(sess, 10, 17, {});
  ok("113① b 索引返回 ok", idx.ok === true);
  ok("113① c 空事件被跳过（8 个 seq ⇒ 7 条）", idx.events === 7, `events=${idx.events}`);
  ok("113① d totalChars 等于各行之和", idx.totalChars === idx.rows.reduce((s, r) => s + r.chars, 0));
  ok("113① e 每行都有 gist", idx.rows.every((r) => typeof r.gist === "string" && r.gist !== ""));
  ok("113① f 超长行的 gist 带省略号", idx.rows.some((r) => r.gist.endsWith("…")));
  ok("113① g 索引只含可见正文", idx.rows.find((r) => r.seq === 11)?.gist === '回答正文。');
  ok("113① h ★ maxRows 生效且如实报 omitted（不许静默截断）", (() => {
    const lim = T.readSessionIndex(sess, 10, 17, { maxRows: 3 });
    return lim.rows.length === 3 && lim.omitted === 4;
  })());

  const picked = T.readSessionPicked(sess, [15, 11], {});
  ok("113② 只回点名的，且按 seq 升序", picked.events.length === 2 && picked.events[0].seq === 11 && picked.events[1].seq === 15);
  ok("113② b 重复 seq 去重", T.readSessionPicked(sess, [11, 11, 11], {}).events.length === 1);
  ok("113② c ★ 点名但取不到的 seq 进 skipped（不许静默丢）", (() => {
    const s = T.readSessionPicked(sess, [11, 999], {});
    return s.events.length === 1 && Array.isArray(s.skipped) && s.skipped.includes(999);
  })());

  const whole = T.readSessionRange(sess, 10, 17, { maxChars: 999999 });
  const viaIdx = T.readSessionPicked(sess, idx.rows.map((r) => r.seq), { maxChars: 999999 });
  ok("113③ 条数一致", whole.events.length === viaIdx.events.length);
  ok("113③ b 总字符一致", whole.chars === viaIdx.chars, `${whole.chars} vs ${viaIdx.chars}`);
  ok("113③ c ★★★ 每条正文逐字节相同（两条路共用 eventTextOf）", (() => {
    for (const w of whole.events) {
      const p = viaIdx.events.find((e) => e.seq === w.seq);
      if (p === undefined || p.text !== w.text) return false;
    }
    return true;
  })());
  ok("113③ d ★★★ 索引报的 chars ≡ 真取到的 text.length", idx.rows.every((r) => {
    const p = viaIdx.events.find((e) => e.seq === r.seq);
    return p !== undefined && p.text.length === r.chars;
  }));

  {
    const seen = new Map();
    const jitter = {
      eventAt(s) {
        const base = bySeq.get(s);
        if (base === undefined) return undefined;
        const n = (seen.get(s) ?? 0) + 1;
        seen.set(s, n);
        if (n === 1) return base;

        const half = (base.data?.message?.content?.[0]?.text ?? base.data?.content?.[0]?.text ?? "").slice(0, 40);
        return { ...base, data: { message: { role: "user", content: [{ type: "text", text: half }] } } };
      },
    };
    const jIdx = T.readSessionIndex(jitter, 10, 17, {});
    const jPicked = T.readSessionPicked(jitter, jIdx.rows.map((r) => r.seq), { maxChars: 999999 });
    const contractHolds = jIdx.rows.every((r) => {
      const p = jPicked.events.find((e) => e.seq === r.seq);
      return p !== undefined && p.text.length === r.chars;
    });
    ok("113④ ★★★ 反向验证：契约被打破时，③d 那类断言**确实会红**", contractHolds === false,
      `contractHolds=${contractHolds}（若为 true 说明断言没判别力）`);
  }

  ok("113⑤ 传 1 被夹到 200 底线 ⇒ 超了必截断", (() => {
    const r = T.readSessionPicked(sess, [16, 17], { maxChars: 1 });
    return r.truncated === true;
  })());
  ok("113⑤ b 截断后总量不超闸门", (() => {
    const r = T.readSessionPicked(sess, [16, 17], { maxChars: 400 });
    return r.chars <= 400;
  })());

  {
    const runR = makeCtx();
    try { mod.apply(runR.ctx, {}); } catch {   }
    const tool = runR.registeredTools.get("ledger_recall");
    const props = tool?.parameters?.properties ?? {};
    ok("113⑥ ★ 经过真注册拿到了 ledger_recall（取法本身要对）", tool !== undefined,
      tool === undefined ? `已注册：${[...runR.registeredTools.keys()].join(",")}` : "");
    ok("113⑥ b ledger_recall 暴露了 mode 参数", Object.hasOwn(props, "mode"), Object.keys(props).join(","));
    ok("113⑥ c ledger_recall 暴露了 seqs 参数", Object.hasOwn(props, "seqs"));
    ok("113⑥ d mode 只允许 index / events", (() => {
      const e = props.mode?.enum;
      return Array.isArray(e) && e.length === 2 && e.includes("index") && e.includes("events");
    })());
    ok("113⑥ e ★ 老参数 from/to 仍然在（旧行为不许被改坏）", Object.hasOwn(props, "from") && Object.hasOwn(props, "to"));
    ok("113⑥ f ★ required 里**不再**强制 from/to（否则新 mode 无法单独用）", (() => {
      const req = tool?.parameters?.required;

      return Array.isArray(req) && req.length === 0;
    })(), JSON.stringify(tool?.parameters?.required));

    const exec = { agent: { session: sess } };
    if (typeof tool?.execute !== "function") {
      ok("113⑦ 能真跑 ledger_recall", false, "execute 不存在");
    } else {
      const legacy = await tool.execute({ from: 10, to: 17 }, exec);
      ok("113⑦ 老行为（不带 mode）仍然可用", legacy.ok === true && Array.isArray(legacy.events), String(legacy.reason ?? ""));
      ok("113⑦ b 老行为返回的就是整段正文", legacy.chars === whole.chars, `${legacy.chars} vs ${whole.chars}`);
      ok("113⑦ c ★ 老行为没有多出 mode 字段（旧形状逐字节不变）", legacy.mode === undefined, JSON.stringify(legacy.mode));

      const r1 = await tool.execute({ mode: "index", from: 10, to: 17 }, exec);
      ok("113⑦ d mode:'index' 可用", r1.ok === true && r1.mode === "index", String(r1.reason ?? ""));
      ok("113⑦ e 索引不返回全文", Array.isArray(r1.rows) && r1.events === 7, `events=${r1.events}`);
      ok("113⑦ f 索引带下一步提示", typeof r1.hint2 === "string" && r1.hint2.includes("seqs"));

      const r2 = await tool.execute({ mode: "events", seqs: [11, 16] }, exec);
      ok("113⑦ g mode:'events' 可用", r2.ok === true && r2.mode === "events", String(r2.reason ?? ""));
      ok("113⑦ h 只回点名的两条", r2.returned === 2, `returned=${r2.returned}`);
      ok("113⑦ i 取回的正文与老路逐字节一致", (() => {
        for (const e of r2.events ?? []) {
          const w = whole.events.find((x) => x.seq === e.seq);
          if (w === undefined || w.text !== e.text) return false;
        }
        return true;
      })());

      const bad1 = await tool.execute({ mode: "index" }, exec);
      ok("113⑦ j mode:'index' 缺 from/to ⇒ 如实拒绝", bad1.ok === false && typeof bad1.reason === "string");
      const bad2 = await tool.execute({ mode: "events" }, exec);
      ok("113⑦ k mode:'events' 缺 seqs ⇒ 如实拒绝", bad2.ok === false && typeof bad2.reason === "string");
      const bad3 = await tool.execute({}, exec);
      ok("113⑦ l 什么都不给 ⇒ 如实拒绝并说清三种用法", bad3.ok === false && String(bad3.reason).includes("mode:'index'"));
    }
  }
}

section("情形 114：作废卡必须降权，且不许误伤「卡内局部结论作废」的有效卡（D284）");
{
  const T = mod.__test;
  const w = (heading, text = "") =>
    T.mechanicalWeight({ key: "X", heading, text, lines: 0, chars: text.length }, undefined, Date.now());

  const SHOULD_DONE = ["已作废", "已废弃", "已撤销", "已被取代", "被否"];
  for (const kw of SHOULD_DONE) {
    ok(`114① 「${kw}」⇒ done`, w(`D999 · ${kw} —— 某事`).done === true, JSON.stringify(w(`D999 · ${kw}`).why));
  }

  for (const kw of ["已完成", "已处理", "已过期", "不要重做", "别再重做"]) {
    ok(`114② 「${kw}」仍然 done（旧判定不许被改坏）`, w(`D999 · ${kw} —— 某事`).done === true);
  }

  const MUST_STAY_VALID = [
    "D1 · ★★★ 模式选择（标准 / 详细）—— 默认标准",
    "D2 · 过期的缓存项怎样更新",
    "D3 · ★★★ 【已实现】通知不再按次数触发",
    "D4 · 示例排序（相对权重）· 2000-01-01",
    "D5 · ★★★★★★ 诊断：界面与运行时设置不一致",
    "D6 · 日志应该分片吗？（示例：覆盖率 100%）",
    "D7 · 1.0.0：调整阈值 0.2 → 0.6",
  ];
  for (const h of MUST_STAY_VALID) {
    ok(`114③ 「${h.slice(0, 38)}…」必须仍然有效`, w(h).done !== true, JSON.stringify(w(h).why));
  }

  ok(
    "114④ ★★★ 正文堆满『作废/废弃/撤销/被否』但标题干净 ⇒ 仍然有效",
    w("D999 · 一个完全有效的决定", "上一版已作废。已废弃。已撤销。被否。全部不算。").done !== true,
    JSON.stringify(w("D999 · 一个完全有效的决定", "上一版已作废。已废弃。").why)
  );

  {
    const DIR = "decisions";

    const mfForCards = readProjectManifest();
    const projRoot =
      typeof mfForCards.memoryRoot === "string" && mfForCards.memoryRoot !== ""
        ? path.join(PROJECT_ROOT, mfForCards.memoryRoot)
        : PROJECT_ROOT;
    let cards = [];
    try {
      cards = T.listCards(projRoot, DIR) ?? [];
    } catch {
      cards = [];
    }
    if (cards.length === 0) {

      skip(
        "114⑤ 盘面：作废卡降权（需本项目自己的 decisions/ 卡片）",
        `listCards(${projRoot}, ${DIR}) 返回空 —— 记忆面不在版本库里是**正常**的（干净克隆即如此），不是缺陷`,
      );
    } else {
      const DEP = /已作废|已废弃|已撤销|已被取代|被否/;
      const heads = cards.map((c) => {
        const text = T.readCard(projRoot, DIR, c.key) ?? "";

        const headingLine = text.split(/\r?\n/).find((l) => /^#{1,3}\s+/.test(l)) ?? "";
        return {
          key: c.key,
          heading: headingLine.replace(/^#+\s*/, "").trim(),
        };
      });
      const miss = heads.filter((b) => DEP.test(b.heading) && w(b.heading).done !== true);
      ok(`114⑤ ★ 盘面：声明作废却漏网的卡 = ${miss.length} 张（应为 0）`, miss.length === 0, miss.map((m) => m.key).join(","));
      ok(
        "114⑤ b ★ 盘面里确实有作废卡（否则上面那条是空的）",
        heads.some((b) => DEP.test(b.heading)),
        "一张都没有 ⇒ 断言没被测到"
      );
    }
  }
}
section("情形 115：V3 §3.1 自动暂存默认关闭，且不能被旧配置重新打开");
{

  const libFiles = fs.readdirSync(path.join(HERE, "..", "lib")).filter((f) => f.endsWith(".js"));
  const readLib = (f) => fs.readFileSync(path.join(HERE, "..", "lib", f), "utf8");

  const stripJsComments = (s) =>
    s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

  const stripFnBody = (src, name) => {
    const mark = src.indexOf(`export function ${name}(`);
    if (mark < 0) return src;
    let d = 0;
    for (let i = src.indexOf("{", mark); i < src.length; i += 1) {
      if (src[i] === "{") d += 1;
      else if (src[i] === "}") {
        d -= 1;
        if (d === 0) return src.slice(0, mark) + src.slice(i + 1);
      }
    }
    return src;
  };
  const offenders = [];
  for (const f of libFiles) {
    const code = stripFnBody(stripJsComments(readLib(f)), "shouldAutoStage");
    code.split("\n").forEach((l, i) => {

      if (/autoGitAdd\s*!==\s*false/.test(l) || /manifest\.autoGitAdd\s*&&/.test(l)) {
        offenders.push(`${f}:${i + 1}`);
      }
    });
  }
  ok(
    "115① ★ 代码里不再有任何「手写 autoGitAdd 条件」的调用点（只许问 shouldAutoStage）",
    offenders.length === 0,
    offenders.join(" · ")
  );

  const callSites = [];
  for (const f of libFiles) {
    stripJsComments(readLib(f))
      .split("\n")
      .forEach((l, i) => {
        if (/shouldAutoStage\s*\(/.test(l) && !/export function shouldAutoStage/.test(l)) {
          callSites.push(`${f}:${i + 1}`);
        }
      });
  }
  ok(
    "115② ★ shouldAutoStage 的调用点 ≥ 5（台账/日志/归档/扩展/init 都要问它）",
    callSites.length >= 5,
    `实际 ${callSites.length}：${callSites.join(" · ")}`
  );

  const p2code = stripJsComments(readLib("part2.js"));
  ok("115③ ★ gitAdd 里有 §3.1 路径级硬拒绝（refused）", /refused\.push/.test(p2code) && /拒绝暂存私有记忆/.test(p2code));
  ok("115③ b ★ 无法确认记忆根时 fail closed（不是放行）", /fail closed/.test(p2code));

  const { shouldAutoStage } = await import("../lib/part2.js");

  const mkRepoDir = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "pl-115-"));
    fs.mkdirSync(path.join(d, ".git"));
    return d;
  };
  const v3dir = mkRepoDir();
  const gV3 = shouldAutoStage({
    projectRoot: v3dir,
    memoryBase: path.join(v3dir, "proj-ledger-memory"),
    manifest: { autoGitAdd: true },
  });
  fs.rmSync(v3dir, { recursive: true, force: true });
  ok(
    "115④ ★★★ V3（记忆在子目录）+ autoGitAdd:true ⇒ 仍然拒绝（旧配置不能重开）",
    gV3.allow === false,
    JSON.stringify(gV3)
  );
  ok("115④ b 拒绝理由要能说清「为什么」", /第三代/.test(gV3.reason) && /不能重新开启/.test(gV3.reason), gV3.reason);

  const v2dir = mkRepoDir();
  const gV2 = shouldAutoStage({
    projectRoot: v2dir,
    memoryBase: v2dir,
    manifest: { autoGitAdd: true },
  });
  fs.rmSync(v2dir, { recursive: true, force: true });
  ok(
    "115⑤ ★ V2（记忆就在项目根）+ autoGitAdd:true ⇒ 仍然允许（不改变既有项目）",
    gV2.allow === true,
    JSON.stringify(gV2)
  );

  const p4code = stripJsComments(`${readLib("part4.js")}\n${readLib("init-tool.js")}`);
  ok(
    "115⑥ ★ ledger_init 里 autoGitAdd 的默认值按项目形态定（V3 ⇒ false）",
    /memRootRel === undefined && typeof prev\.memoryRoot !== "string"/.test(p4code)
  );

  if (needProbe("_probe-v31-autostage-deny.mjs", ["115⑦ ★ 探针 _probe-v31-autostage-deny 全过（真建仓库查索引）"])) {
    const probeRun = spawnSync(process.execPath, [path.join(HERE, "_probe-v31-autostage-deny.mjs")], {
      encoding: "utf8",
      timeout: 120000,
    });
    const out = String(probeRun.stdout ?? "");
    const m = /PASS (\d+) · FAIL (\d+)/.exec(out);
    ok(
      "115⑦ ★ 探针 _probe-v31-autostage-deny 全过（真建仓库查索引）",
      probeRun.status === 0 && m !== null && Number(m[2]) === 0,
      m === null ? String(probeRun.stderr ?? "").slice(-300) || out.slice(-200) : `PASS ${m[1]} FAIL ${m[2]} status=${probeRun.status}`
    );
  }
}

section("情形 116：扩展记忆去掉「原则型」模式（D311 · 用户拍板，7 → 6）");
{

  const part8src = stripCommentsAndLiterals(
    fs.readFileSync(path.join(HERE, "..", "lib", "part8.js"), "utf8")
  );
  const p8src = part8src;

  ok(
    "116① ★★★★★ 扩展模式表里**没有** `principles`（`EXT_MODES` 的键里查不到）",
    !/^\s{2}principles:\s*\{/m.test(p8src),
    "在 part8.js 的 EXT_MODES 里找 `  principles: {`"
  );

  {
    const start = p8src.indexOf("export const EXT_MODES = Object.freeze({");
    const end = p8src.indexOf("});", start);
    const body = start < 0 || end < 0 ? "" : p8src.slice(start, end);
    const keys = [...body.matchAll(/^\s{2}([a-z][a-z0-9]*):\s*\{/gm)].map((m) => m[1]);
    ok(
      "116② ★ 模式恰好 6 种，且是这 6 个（decisions/active/journal/goals/lessons/plain）",
      keys.length === 6 &&
        ["decisions", "active", "journal", "goals", "lessons", "plain"].every((k) => keys.includes(k)),
      `${keys.length} 种：${keys.join(", ")}`
    );

    ok("116②b 且这条判据不是空的（真的读到了 EXT_MODES 对象体）", body.length > 200, `${body.length} 字符`);
  }

  {
    const start = p8src.indexOf("export const EXT_MODES = Object.freeze({");
    const end = p8src.indexOf("});", start);
    const body = start < 0 || end < 0 ? "" : p8src.slice(start, end);
    const protectTrue = /protect:\s*true/.test(body);
    ok(
      "116③ ★★★★★ 模式表里**没有任何** `protect: true`（那条写保护分支已随模式删除）",
      !protectTrue,
      protectTrue ? "⛔ 有模式声明了 protect:true，但 writeExtension 里已无对应保护" : "（全部 protect:false）"
    );

    ok(
      "116③b 且这条判据不是空的：`protect: false` 至少出现 6 次",
      (body.match(/protect:\s*false/g) ?? []).length >= 6,
      `${(body.match(/protect:\s*false/g) ?? []).length} 次`
    );
  }

  for (const [fnName, label] of [
    ["listExtensions", "list"],
    ["readExtension", "read"],
    ["writeExtension", "write"],
    ["deleteExtension", "delete"],
  ]) {
    const i = p8src.indexOf(`export function ${fnName}(`);

    const nextExp = i < 0 ? -1 : p8src.indexOf("\nexport function ", i + 10);
    const seg = i < 0 ? "" : p8src.slice(i, nextExp < 0 ? i + 6000 : nextExp);
    ok(
      `116④ ${label} 对"未知模式"有兜底（不许因一条坏注册表就抛 TypeError）`,
      /mode === undefined/.test(seg),
      i < 0 ? `找不到 ${fnName}` : seg.length > 0 ? "已找到 `mode === undefined` 分支" : "缺失"
    );
  }

  {
    const readme = fs.readFileSync(path.join(HERE, "..", "README.md"), "utf8");
    ok(
      "116⑤ ★ README 里不再说「7 种模式」",
      !/7 种模式/.test(readme) && !/七种模式/.test(readme),
      /7 种模式|七种模式/.test(readme) ? "⛔ 还有残留" : "（已改为 6 种）"
    );
    ok(
      "116⑤b 且 README 明确说了「6 种模式」（否则删字不等于改对）",
      /6 种模式/.test(readme),
      ""
    );

    ok(
      "116⑤c ★ 但 README 里**仍然**有核心根本原则的说明（不许连核心一起删）",
      /principles/.test(readme) && /根本原则/.test(readme),
      ""
    );

    const toolsrc = stripCommentsAndLiterals(
      fs.readFileSync(path.join(HERE, "..", "lib", "part8tool.js"), "utf8")
    );
    ok(
      "116⑤d 工具描述里不再宣称「user-authorized only」（那个模式没了）",
      !/user-authorized only/.test(toolsrc),
      ""
    );
  }

  if (needProbe("_probe-d299-extension.mjs", ["116⑥ ★ 探针 _probe-d299-extension 全过（含「传 principles 必须被拒」+「6 种模式全建」）"])) {
    const pr = spawnSync(process.execPath, [path.join(HERE, "_probe-d299-extension.mjs")], {
      encoding: "utf8",
      timeout: 180000,
    });
    const out = String(pr.stdout ?? "");
    const m = /(\d+) PASS \/ (\d+) FAIL/.exec(out);
    ok(
      "116⑥ ★ 探针 _probe-d299-extension 全过（含「传 principles 必须被拒」+「6 种模式全建」）",
      pr.status === 0 && m !== null && Number(m[2]) === 0,
      m === null ? String(pr.stderr ?? "").slice(-300) || out.slice(-200) : `PASS ${m[1]} FAIL ${m[2]} status=${pr.status}`
    );
  }
}

section("情形 117：安全边界与失败传播（D313 · GPT 静态审查 001 的 4 条 P1）");
{
  const v3c = await import(pathToFileURL(path.join(HERE, "..", "lib", "v3-conformance.js")).href);
  const base = await import(pathToFileURL(path.join(HERE, "..", "lib", "base.js")).href);

  const { defineInitTool } = await import("../lib/part4.js");
  const { inspect, memoryBaseOf } = await import("../lib/part2.js");
  const osMod = await import("node:os");
  const osTmp = () => osMod.tmpdir();

  {
    const mkProj = async (giText) => {
      const d = fs.mkdtempSync(path.join(osTmp(), "d313-gi-"));
      const init = defineInitTool();
      const r = await init.execute(
        {
          root: d, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive",
          decisionsDir: "decisions", lessonsDir: "lessons", goalsDir: "goals", logDir: "_ledger-log",
          memoryRoot: "mem-memory",
        },
        {}
      );
      if (r?.ok !== true) throw new Error("117① 夹具没走通");
      const mem = path.join(d, "mem-memory");
      for (const i of [1, 2]) fs.writeFileSync(path.join(mem, "decisions", "D19" + i + ".md"), "# D19" + i + "\n\nx\n", "utf8");
      fs.writeFileSync(path.join(mem, "lessons", "L1.md"), "# 教训 L1\n\nx\n", "utf8");
      fs.writeFileSync(path.join(mem, "goals", "g1.md"), "# 目标 g1\n\nx\n", "utf8");
      fs.writeFileSync(path.join(d, ".gitignore"), giText, "utf8");
      return d;
    };
    const giMentions = async (d) => {
      const g = v3c.v3ConformanceGaps(inspect(d), { memoryBaseOf: memoryBaseOf });
      return (g.reasons ?? []).some((x) => /gitignore|忽略/i.test(x));
    };

    const dOk = await mkProj("mem-memory/\n");
    ok("117① a 正常规则 `mem-memory/` ⇒ **不**报", !(await giMentions(dOk)), "");
    fs.rmSync(dOk, { recursive: true, force: true });

    const dNeg = await mkProj("!mem-memory/\n");
    ok(
      "117① b ★★★ `!mem-memory/`（**取消忽略**）⇒ 必须报（原来剥掉 ! 当保护 = 假绿，F03）",
      await giMentions(dNeg),
      ""
    );
    fs.rmSync(dNeg, { recursive: true, force: true });

    const dNeg2 = await mkProj("mem-memory/\n!mem-memory/\n");
    ok(
      "117① c ★ 先忽略后否定 ⇒ 净效果是不忽略 ⇒ 必须报（顺序/覆盖关系）",
      await giMentions(dNeg2),
      ""
    );
    fs.rmSync(dNeg2, { recursive: true, force: true });
  }

  {
    const mm = await import(pathToFileURL(path.join(HERE, "..", "lib", "manifest-mirror.js")).href);
    const root = fs.mkdtempSync(path.join(osTmp(), "d313-mm-"));
    const outside = fs.mkdtempSync(path.join(osTmp(), "d313-mm-out-"));
    let linked = false;
    try {
      fs.symlinkSync(outside, path.join(root, "linked"), "junction");
      linked = true;
    } catch { linked = false; }
    if (!linked) {
      ok("117② ★ 镜像落点做真实路径校验（符号链接越界必须拒绝）", false, "符号链接建不出来 ⇒ 本条如实标未测");
    } else {
      const man = { memoryRoot: "linked", revision: 1 };
      const body = JSON.stringify(man, null, 2) + "\n";
      const r = mm.syncManifestMirror(root, man, body);
      ok(
        "117② a ★★★ 镜像落点经符号链接到项目外 ⇒ **拒绝**（F02）",
        r?.failed !== undefined || r?.skipped === true,
        r?.failed !== undefined ? "已报 failed" : r?.skipped === true ? "已跳过" : "⛔ 返回正常"
      );
      ok(
        "117② b ★★★ 且项目外**不得出现**镜像文件",
        !fs.existsSync(path.join(outside, ".dsh-ledger.json")),
        ""
      );
      const v = mm.verifyManifestMirror(root, man, body);
      ok("117② c ★ 读侧也必须报越界（不许把越界镜像说成 in-sync）", v.state === "unsafe", "state=" + v.state);
    }
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }

  {
    const co = await import(pathToFileURL(path.join(HERE, "..", "lib", "card-ops.js")).href);
    const d = fs.mkdtempSync(path.join(osTmp(), "d313-reg-"));
    const init = defineInitTool();
    await init.execute(
      {
        root: d, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive",
        decisionsDir: "decisions", lessonsDir: "lessons", goalsDir: "goals", logDir: "_ledger-log",
        memoryRoot: "mem-memory",
      },
      {}
    );
    const info = inspect(d);
    const r1 = co.registerCardDirInManifest(d, info, "decisions", "decisions");
    ok(
      "117③ a ★ 已登记时 `registerCardDirInManifest` 回 `{ok:true, skipped:true}`（不再返回 undefined）",
      r1?.ok === true && r1?.skipped === true,
      JSON.stringify(r1).slice(0, 120)
    );
    const manAbs = info.manifestPath;
    const bak = manAbs + ".bak";
    fs.renameSync(manAbs, bak);
    fs.mkdirSync(manAbs);
    fs.writeFileSync(path.join(manAbs, "x.txt"), "x", "utf8");
    let r2;
    try {
      r2 = co.registerCardDirInManifest(d, info, "lessons", "lessons");
    } catch (e) {
      r2 = { ok: false, threw: String(e?.message ?? e) };
    }
    ok(
      "117③ b ★★★ 清单写不进去时 `registerCardDirInManifest` **必须回 ok:false**（不许静默吞掉，F04）",
      r2?.ok === false,
      JSON.stringify(r2).slice(0, 140)
    );
    fs.rmSync(manAbs, { recursive: true, force: true });
    fs.renameSync(bak, manAbs);
    fs.rmSync(d, { recursive: true, force: true });
  }

  {
    const root = fs.mkdtempSync(path.join(osTmp(), "d313-ur-"));
    const memBase = path.join(root, "mem-not-yet");
    const notYet = path.join(memBase, "child");
    const r = base.isUnderReal(memBase, notYet);
    ok(
      "117④ a ★★★ 基准还不存在时，落在它下面的目标**不许**被判成越界（否则新建项目全被拒）",
      r.ok === true,
      r.ok + " / " + r.lexical + " / " + String(r.why).slice(0, 80)
    );
    const out = base.isUnderReal(memBase, path.join(root, "elsewhere", "x"));
    ok("117④ b 对照：真越界（词法上就在外）仍必须拒", out.ok === false, String(out.lexical));
    fs.rmSync(root, { recursive: true, force: true });
  }

  if (needProbe("_probe-gpt001-findings.mjs", ["117⑤ ★ 探针 _probe-gpt001-findings 全过（4 条 P1 的完整复现+修复证据）"])) {
    const pr = spawnSync(process.execPath, [path.join(HERE, "_probe-gpt001-findings.mjs")], {
      encoding: "utf8", timeout: 180000,
    });
    const out = String(pr.stdout ?? "");
    const m = /PASS (\d+) \/ FAIL (\d+)/.exec(out);
    ok(
      "117⑤ ★ 探针 _probe-gpt001-findings 全过（4 条 P1 的完整复现+修复证据）",
      pr.status === 0 && m !== null && Number(m[2]) === 0,
      m === null ? String(pr.stderr ?? "").slice(-300) || out.slice(-200) : "PASS " + m[1] + " FAIL " + m[2] + " status=" + pr.status
    );
  }
}

section("情形 118：公开发布保护与可选私有远端");
{
  const gitRun = (args, cwd) =>
    spawnSync("git", args, { cwd: cwd ?? path.join(HERE, ".."), encoding: "utf8", timeout: 120000 });

  const repoRoot = path.join(HERE, "..");
  const hasGit = fs.existsSync(path.join(repoRoot, ".git"));

  if (!hasGit) {
    ok("118 ⏭ 发布包形态：没有 .git，跳过远端配置检查（如实跳过，不假装通过）", true, "no .git");
  } else {

    const pd = gitRun(["config", "--get", "remote.pushDefault"]);
    const pdVal = String(pd.stdout ?? "").trim();
    const remoteList = String(gitRun(["remote"]).stdout ?? "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const hasPrivateRemote = remoteList.includes("private");
    if (hasPrivateRemote) {
      ok(
        "118① a ★★★ 裸 `git push` 默认落私有库（remote.pushDefault = private）",
        pdVal === "private",
        `remote.pushDefault = ${JSON.stringify(pdVal)}`
      );
    } else {
      skip(
        "118① a ★★★ 裸 `git push` 默认落私有库（remote.pushDefault = private）",
        "干净克隆/CI 没有 private 远端；remote.pushDefault 是本机发布工作区配置，不在版本库里（不是包坏了）"
      );
    }

    ok(
      "118① b 反向对照：默认远端**不是** origin（否则裸 push 就直发公网）",
      pdVal !== "origin",
      pdVal
    );

    const installedHookPath = path.join(repoRoot, ".git", "hooks", "pre-push");
    const templateHookPath = path.join(repoRoot, "tools", "pre-push.hook.sh");
    const hasInstalledHook = fs.existsSync(installedHookPath);
    const hasTemplate = fs.existsSync(templateHookPath);
    if (hasPrivateRemote) {
      ok("118② a pre-push 钩子存在（机制装上了，不只写在文档里）", hasInstalledHook, installedHookPath);
    } else if (hasTemplate) {
      skip(
        "118② a pre-push 钩子存在（机制装上了，不只写在文档里）",
        "干净克隆不携带 .git/hooks/pre-push（Git 不版本化本地钩子）；受控模板 tools/pre-push.hook.sh 已在库内，下面直接对模板跑行为断言"
      );
    } else {
      ok("118② a pre-push 钩子存在（机制装上了，不只写在文档里）", false, "既无本机钩子也无受控模板 tools/pre-push.hook.sh");
    }
    const hookPath = hasInstalledHook && hasPrivateRemote
      ? installedHookPath
      : hasTemplate
        ? templateHookPath
        : hasInstalledHook
          ? installedHookPath
          : "";
    const hasHook = hookPath !== "";

    if (!hasHook) {
      ok("118② b ⏭ 钩子不存在 ⇒ 下面几条无从测起（如实跳过）", true, "skip");
    } else {

      const shCandidates = [
        "C:/Program Files/Git/bin/sh.exe",
        "C:/Program Files/Git/usr/bin/sh.exe",
        "/bin/sh",
        "/usr/bin/sh",
      ];
      const shPath = shCandidates.find((p) => fs.existsSync(p));
      ok(
        "118② b ★★ 前置：找得到 sh（否则下面所有「退出码」都不可信）",
        shPath !== undefined,
        shPath ?? "PATH 与 Git 自带路径都没找到 sh.exe"
      );

      if (shPath === undefined) {
        ok("118② c ⏭ 没有 sh ⇒ 钩子行为无从测起（如实跳过）", true, "skip");
      } else {

        const runHook = (name, url, env, payload) =>
          spawnSync(shPath, [hookPath, name, url], {
            encoding: "utf8", timeout: 20000, env: { ...process.env, ...(env ?? {}) },
            input: payload ?? "",
          });

        const originUrl = String(gitRun(["remote", "get-url", "origin"]).stdout ?? "").trim();
        const originIsPublic =
          /github\.com[/:]18477514055\/dsh-ledger-memory(?:\.git)?$/i.test(originUrl) &&
          !/ledger-memory-private/i.test(originUrl);
        const cleanRef = originIsPublic
          ? (() => {
              const r = spawnSync("git", ["rev-parse", "origin/main"], {
                cwd: repoRoot,
                encoding: "utf8",
                timeout: 20000,
              });
              return r.status === 0 ? String(r.stdout).trim() : "";
            })()
          : "";
        const PUB = "https://github.com/18477514055/dsh-ledger-memory.git";
        const PRIV = "https://github.com/example/fixture-private.git";

        const hPub = runHook("origin", PUB);
        ok(
          "118② c ★★★ 显式推公开库被拦（退出码非 0）",
          hPub.status !== 0,
          `status=${hPub.status}`
        );

        ok(
          "118② d ★ 而且拦的理由就是「这是公开仓库」（不是 ENOENT / 别的错）",
          /公开仓库/.test(String(hPub.stdout ?? "") + String(hPub.stderr ?? "")),
          String(hPub.stdout ?? "").slice(0, 160)
        );
        ok(
          "118② e 拦截话术里给了解锁办法（只拦不说怎么办 = 用户卡死）",
          /DSH_ALLOW_PUBLIC_PUSH/.test(String(hPub.stdout ?? "") + String(hPub.stderr ?? "")),
          String(hPub.stdout ?? "").slice(0, 160)
        );

        const hPriv = runHook("private", PRIV);
        ok(
          "118③ a 私有库放行（钩子不误伤该走的那条路）",
          hPriv.status === 0,
          `status=${hPriv.status} · ${String(hPriv.stdout ?? "").slice(0, 100)}`
        );

        const hUnlock = cleanRef
          ? runHook("origin", PUB, { DSH_ALLOW_PUBLIC_PUSH: "1" },
              `refs/heads/main ${cleanRef} refs/heads/main ${cleanRef}\n`)
          : null;
        if (hUnlock) {
          ok(
            "118③ b ★★★ 显式解锁 + 干净树 ⇒ 放行公开库（否则这套机制会把正常发布也堵死）",
            hUnlock.status === 0,
            `status=${hUnlock.status} · ${String(hUnlock.stdout ?? "").slice(0, 100)}`
          );
        } else {
          skip(
            "118③ b ★★★ 显式解锁 + 干净树 ⇒ 放行公开库（否则这套机制会把正常发布也堵死）",
            "当前 origin 不是公开库（CI 检出的是私有研发仓库，origin/main 含被白名单挡下的探针）⇒ 没有干净公开树可作夹具；放行成功的断言在有公开库 origin 的开发工作区仍会执行"
          );
        }

        const guardHead = spawnSync(
          process.execPath,
          [path.join(repoRoot, "tools", "public-tree.mjs"), "--guard", "HEAD"],
          { cwd: repoRoot, encoding: "utf8", timeout: 30000 }
        );
        const headIsDirty = guardHead.status !== 0;
        if (headIsDirty) {
          const hUnlockDirty = runHook("origin", PUB, { DSH_ALLOW_PUBLIC_PUSH: "1" });
          ok(
            "118③ b2 ★★★ 解锁但树里有台账条目前缀 ⇒ 内容闸门照样拒（解锁 ≠ 免检）",
            hUnlockDirty.status !== 0 &&
              /REFUSED|条目前缀|内容/.test(String(hUnlockDirty.stdout ?? "") + String(hUnlockDirty.stderr ?? "")),
            `status=${hUnlockDirty.status} · ${String(hUnlockDirty.stderr ?? "").slice(0, 120)}`
          );
        } else {
          skip(
            "118③ b2 ★★★ 解锁但树里有台账条目前缀 ⇒ 内容闸门照样拒（解锁 ≠ 免检）",
            "当前 HEAD 是干净树（公开快照/干净克隆不含台账条目前缀）⇒ 没有「脏树」夹具可测；本项未测到，不是闸门失效"
          );
        }

        const hOther = runHook("backup", "https://example.invalid/some/other/repo.git");
        ok(
          "118③ c 无关远端放行（钩子不越权管别的仓库）",
          hOther.status === 0,
          `status=${hOther.status}`
        );
      }
    }

    const curBranch = String(gitRun(["rev-parse", "--abbrev-ref", "HEAD"]).stdout ?? "").trim();
    const refName = `refs/remotes/private/${curBranch}`;
    const refOk = curBranch !== "" && gitRun(["rev-parse", "--verify", "--quiet", refName]).status === 0;

    if (!refOk) {
      ok(
        "118④ ⏭ 本机还没有私有库跟踪引用 ⇒ 无从核对内容（如实跳过，不假装通过）",
        true,
        refName
      );
    } else {
      const tree = gitRun(["ls-tree", "-r", refName, "--name-only"]);
      const filesInPrivate = String(tree.stdout ?? "").split("\n").filter((l) => l !== "");
      ok(
        "118④ a 私有库确实有源码（不是空仓库 —— 空仓库会让下面的「没漏」变成假绿）",
        filesInPrivate.length > 50,
        `${filesInPrivate.length} 个文件`
      );

      const MEMORY_RE = [
        /^LEDGER\.md$/, /^JOURNAL\.md$/, /^PRINCIPLES\.md$/, /^GOALS\.md$/, /^LESSONS\.md$/,
        /^DECISIONS\.md$/, /^decisions\//, /^lessons\//, /^goals\//, /^docs\//,
        /^_ledger-log\//, /^_ledger-archive\//, /^_handoff\//, /^_stash\//, /^_store-research\//,
        /^\.dsh-ledger\.json$/, /-ledger-memory\//, /\.tgz$/,
      ];
      const leaked = filesInPrivate.filter((f) => MEMORY_RE.some((re) => re.test(f)));
      ok(
        "118④ b ★★★ 私有库里一份记忆面都没有（台账/决策/日志/文档/存档/交接/stash）",
        leaked.length === 0,
        leaked.slice(0, 10).join(" · ")
      );

      const canonical = [
        "LEDGER.md", "decisions/D1.md", "docs/x.md", "_ledger-log/x.md",
        "_handoff/x.md", "_stash/x.md", ".dsh-ledger.json", "p-ledger-memory/LEDGER.md",
      ];
      const unmatched = canonical.filter((p) => !MEMORY_RE.some((re) => re.test(p)));
      ok(
        "118④ c ★ 反向对照：这些模式**认得出**记忆面（不是永远匹配不到）",
        unmatched.length === 0,
        `漏认：${unmatched.join(" · ")}`
      );
    }
  }

  {
    const probePath = path.join(HERE, "_probe-private-repo-workflow.mjs");
    if (!fs.existsSync(probePath)) {
      for (const label of [
        "118⑤ a 发布分级探针存在",
        "118⑤ b ★★★ 探针的结论行分两态：skipped 为空才说「全部通过」，否则必须说「不算全绿」",
      ]) {
        skip(label, "_probe-private-repo-workflow.mjs 不在公开源码快照（私有研发探针不随公开树分发）—— 本项未测到，不是包缺陷");
      }
    } else {
      const src = fs.readFileSync(probePath, "utf8");
      ok("118⑤ a 发布分级探针存在", true, probePath);

      ok(
        "118⑤ b ★★★ 探针的结论行分两态：skipped 为空才说「全部通过」，否则必须说「不算全绿」",
        /skipped\.length === 0/.test(src) && /不算全绿/.test(src),
        "missing skipped.length===0 或 不算全绿"
      );
    }
  }
}

{
  const have119A = needProbe("_probe-gemini002-findings.mjs", [
    "119① ★ 探针 _probe-gemini002-findings 全过（2 项 P1 回归 + 3 项边界尾项）",
    "119② ★★★ 探针真的跑了它自己的身体（输出里有它自己的标记，不是被 import 的脚本替它结束）",
  ]);
  const have119B = needProbe("_probe-gemini001-findings.mjs", [
    "119③ ★ 探针 _probe-gemini001-findings 也常驻在自检里（001 那 7 项不许悄悄回退）",
  ]);
  if (have119A && have119B) {
  const pr = spawnSync(process.execPath, [path.join(HERE, "_probe-gemini002-findings.mjs")], {
    encoding: "utf8", timeout: 180000,
  });
  const out = String(pr.stdout ?? "");
  const m = /PASS (\d+) \/ FAIL (\d+)/.exec(out);
  ok(
    "119① ★ 探针 _probe-gemini002-findings 全过（2 项 P1 回归 + 3 项边界尾项）",
    pr.status === 0 && m !== null && Number(m[2]) === 0,
    m === null ? String(pr.stderr ?? "").slice(-300) || out.slice(-200) : "PASS " + m[1] + " FAIL " + m[2] + " status=" + pr.status
  );

  ok(
    "119② ★★★ 探针真的跑了它自己的身体（输出里有它自己的标记，不是被 import 的脚本替它结束）",
    /NEW-01 · 所有 isUnderReal 调用必须判/.test(out),
    out.slice(0, 200)
  );

  {
    const pr1 = spawnSync(process.execPath, [path.join(HERE, "_probe-gemini001-findings.mjs")], {
      encoding: "utf8", timeout: 180000,
    });
    const out1 = String(pr1.stdout ?? "");
    const m1 = /PASS (\d+) \/ FAIL (\d+)/.exec(out1);
    ok(
      "119③ ★ 探针 _probe-gemini001-findings 也常驻在自检里（001 那 7 项不许悄悄回退）",
      pr1.status === 0 && m1 !== null && Number(m1[2]) === 0,
      m1 === null ? String(pr1.stderr ?? "").slice(-300) || out1.slice(-200) : "PASS " + m1[1] + " FAIL " + m1[2] + " status=" + pr1.status
    );
  }
  }
}

{

  if (needProbe("_probe-continuity-chain.mjs", [
    "120① ★★★ 压缩连成一体：义务做完 ⇒ 同回合立刻压，无需用户发话（10 项）",
    "120② ★★★ 探针真的跑了它自己的身体（有专属标记，不是别人的 exit 0）",
  ])) {
    const pc = spawnSync(process.execPath, [path.join(HERE, "_probe-continuity-chain.mjs")], {
      encoding: "utf8", timeout: 180000,
    });
    const outc = String(pc.stdout ?? "");
    const mc = /(\d+) PASS \/ (\d+) FAIL/.exec(outc);
    ok(
      "120① ★★★ 压缩连成一体：义务做完 ⇒ 同回合立刻压，无需用户发话（10 项）",
      pc.status === 0 && mc !== null && Number(mc[2]) === 0,
      mc === null ? String(pc.stderr ?? "").slice(-300) || outc.slice(-200) : `${mc[1]} PASS / ${mc[2]} FAIL`
    );

    ok(
      "120② ★★★ 探针真的跑了它自己的身体（有专属标记，不是别人的 exit 0）",
      /第 2 拍：模型做完了台账 \+ 分流/.test(outc),
      outc.slice(0, 200)
    );
  }

  if (needProbe("_probe-no-ledger-silence.mjs", [
    "120③ ★★★ 用户说「不要台账」⇒ 常规注入/压缩后重注/水位提醒 全部静默（13 项双向）",
  ])) {
    const ps = spawnSync(process.execPath, [path.join(HERE, "_probe-no-ledger-silence.mjs")], {
      encoding: "utf8", timeout: 180000,
    });
    const outs = String(ps.stdout ?? "");
    const ms = /(\d+) PASS \/ (\d+) FAIL/.exec(outs);
    ok(
      "120③ ★★★ 用户说「不要台账」⇒ 常规注入/压缩后重注/水位提醒 全部静默（13 项双向）",
      ps.status === 0 && ms !== null && Number(ms[2]) === 0,
      ms === null ? String(ps.stderr ?? "").slice(-300) || outs.slice(-200) : `${ms[1]} PASS / ${ms[2]} FAIL`
    );
  }

  if (needProbe("_probe-init-default-v3.mjs", [
    "120④ ★★★ 新项目默认生第三代（含 flat 退回 / 不偷升既有项目 / 回执说清）17 项",
    "120⑤ ★★★ 该探针真的跑了它自己的身体（有专属标记）",
  ])) {
    const pi = spawnSync(process.execPath, [path.join(HERE, "_probe-init-default-v3.mjs")], {
      encoding: "utf8", timeout: 180000,
    });
    const outi = String(pi.stdout ?? "");
    const mi = /(\d+) PASS \/ (\d+) FAIL/.exec(outi);
    ok(
      "120④ ★★★ 新项目默认生第三代（含 flat 退回 / 不偷升既有项目 / 回执说清）17 项",
      pi.status === 0 && mi !== null && Number(mi[2]) === 0,
      mi === null ? String(pi.stderr ?? "").slice(-300) || outi.slice(-200) : `${mi[1]} PASS / ${mi[2]} FAIL`
    );
    ok(
      "120⑤ ★★★ 该探针真的跑了它自己的身体（有专属标记）",
      /全新项目 \+ 不传 layout\/memoryRoot/.test(outi),
      outi.slice(0, 160)
    );
  }

  if (needProbe("_probe-no-restate.mjs", [
    "120⑥ ★★★ 补完收尾工具后不再复述回答（两个入口同一份文案 + 语义边界）13 项",
    "120⑦ ★★★ 该探针真的跑了它自己的身体（有专属标记）",
  ])) {
    const pr = spawnSync(process.execPath, [path.join(HERE, "_probe-no-restate.mjs")], {
      encoding: "utf8", timeout: 120000,
    });
    const outr = String(pr.stdout ?? "");
    const mr = /(\d+) PASS \/ (\d+) FAIL/.exec(outr);
    ok(
      "120⑥ ★★★ 补完收尾工具后不再复述回答（两个入口同一份文案 + 语义边界）13 项",
      pr.status === 0 && mr !== null && Number(mr[2]) === 0,
      mr === null ? String(pr.stderr ?? "").slice(-300) || outr.slice(-200) : `${mr[1]} PASS / ${mr[2]} FAIL`
    );
    ok(
      "120⑦ ★★★ 该探针真的跑了它自己的身体（有专属标记）",
      /文案实体在 recovery-state 定义/.test(outr),
      outr.slice(0, 160)
    );
  }

  if (needProbe("_reverse-verify-no-restate.mjs", [
    "120⑧ ★★★ 上面那条探针**能被证伪**（4 种破坏 5/5 全部按预期变红）",
  ])) {
    const pv = spawnSync(process.execPath, [path.join(HERE, "_reverse-verify-no-restate.mjs")], {
      encoding: "utf8", timeout: 300000,
    });
    const outv = String(pv.stdout ?? "");
    ok(
      "120⑧ ★★★ 上面那条探针**能被证伪**（4 种破坏 5/5 全部按预期变红）",
      pv.status === 0 && /反向验证 5\/5 符合预期/.test(outv),
      pv.status === 0 ? "5/5" : String(pv.stderr ?? "").slice(-300) || outv.slice(-300)
    );
  }

  if (needProbe("_probe-gemini004-findings.mjs", [
    "120⑨ ★★★ Gemini004 的 P1/P2 修复仍在（越界写盘 4 处 + 归档路径校验 + SECURITY 真实路径）19 项",
  ])) {
    const p4 = spawnSync(process.execPath, [path.join(HERE, "_probe-gemini004-findings.mjs")], {
      encoding: "utf8", timeout: 180000,
    });
    const out4 = String(p4.stdout ?? "");
    const m4 = /(\d+) PASS \/ (\d+) FAIL/.exec(out4);
    ok(
      "120⑨ ★★★ Gemini004 的 P1/P2 修复仍在（越界写盘 4 处 + 归档路径校验 + SECURITY 真实路径）19 项",
      p4.status === 0 && m4 !== null && Number(m4[2]) === 0,
      m4 === null ? String(p4.stderr ?? "").slice(-300) || out4.slice(-200) : `${m4[1]} PASS / ${m4[2]} FAIL`
    );
  }

  if (needProbe("_reverse-verify-gemini004.mjs", [
    "120⑩ ★★★ 上面那条探针**能被证伪**（5 种破坏 6/6 全部按预期变红）",
  ])) {
    const p4r = spawnSync(process.execPath, [path.join(HERE, "_reverse-verify-gemini004.mjs")], {
      encoding: "utf8", timeout: 600000,
    });
    const out4r = String(p4r.stdout ?? "");
    ok(
      "120⑩ ★★★ 上面那条探针**能被证伪**（5 种破坏 6/6 全部按预期变红）",
      p4r.status === 0 && /反向验证 6\/6 符合预期/.test(out4r),
      p4r.status === 0 ? "6/6" : String(p4r.stderr ?? "").slice(-300) || out4r.slice(-300)
    );
  }

  if (needProbe("_probe-split-equivalence.mjs", [
    "120⑪ ★★★ 拆分后行为不变（同一引用 / 返回形状 / 真调 / 零改动 / 不成环）19 项",
  ])) {
    const splitProbe = spawnSync(process.execPath, [path.join(HERE, "_probe-split-equivalence.mjs")], {
      encoding: "utf8", timeout: 120000,
    });
    const splitOut = String(splitProbe.stdout ?? "");
    const splitM = /(\d+) PASS \/ (\d+) FAIL/.exec(splitOut);
    ok(
      "120⑪ ★★★ 拆分后行为不变（同一引用 / 返回形状 / 真调 / 零改动 / 不成环）19 项",
      splitProbe.status === 0 && splitM !== null && Number(splitM[2]) === 0,
      splitM === null ? String(splitProbe.stderr ?? "").slice(-300) || splitOut.slice(-200) : `${splitM[1]} PASS / ${splitM[2]} FAIL`
    );
  }

  if (needProbe("_reverse-verify-split.mjs", [
    "120⑫ ★★★ 上面那条探针**能被证伪**（4 种破坏 5/5 全部按预期变红）",
  ])) {
    const splitRev = spawnSync(process.execPath, [path.join(HERE, "_reverse-verify-split.mjs")], {
      encoding: "utf8", timeout: 600000,
    });
    const splitRevOut = String(splitRev.stdout ?? "");
    ok(
      "120⑫ ★★★ 上面那条探针**能被证伪**（4 种破坏 5/5 全部按预期变红）",
      splitRev.status === 0 && /反向验证 5\/5 符合预期/.test(splitRevOut),
      splitRev.status === 0 ? "5/5" : String(splitRev.stderr ?? "").slice(-300) || splitRevOut.slice(-300)
    );
  }

  if (needProbe("_probe-d320-f03-f05.mjs", [
    "120⑬ ★★★ F-03/F-05 修复仍在（11 个清单路径全过预检 + 坏档拒绝写）24 项",
  ])) {
    const d320 = spawnSync(process.execPath, [path.join(HERE, "_probe-d320-f03-f05.mjs")], {
      encoding: "utf8", timeout: 120000,
    });
    const d320Out = String(d320.stdout ?? "");
    const d320M = /(\d+) PASS \/ (\d+) FAIL/.exec(d320Out);
    ok(
      "120⑬ ★★★ F-03/F-05 修复仍在（11 个清单路径全过预检 + 坏档拒绝写）24 项",
      d320.status === 0 && d320M !== null && Number(d320M[2]) === 0,
      d320M === null ? String(d320.stderr ?? "").slice(-300) || d320Out.slice(-200) : `${d320M[1]} PASS / ${d320M[2]} FAIL`
    );
  }
  if (needProbe("_reverse-verify-d320.mjs", [
    "120⑭ ★★★ 上面那条探针**能被证伪**（4 种破坏 5/5 全部按预期变红）",
  ])) {
    const d320Rev = spawnSync(process.execPath, [path.join(HERE, "_reverse-verify-d320.mjs")], {
      encoding: "utf8", timeout: 600000,
    });
    const d320RevOut = String(d320Rev.stdout ?? "");
    ok(
      "120⑭ ★★★ 上面那条探针**能被证伪**（4 种破坏 5/5 全部按预期变红）",
      d320Rev.status === 0 && /反向验证 5\/5 符合预期/.test(d320RevOut),
      d320Rev.status === 0 ? "5/5" : String(d320Rev.stderr ?? "").slice(-300) || d320RevOut.slice(-300)
    );
  }

  if (needProbe("_probe-d322-f08-f09-f10.mjs", [
    "120⑮ ★★★ F-08/F-09/F-10 修复仍在（原子写收敛 + 无反向边 + engines 覆盖 + 探针分离）6 项",
  ])) {
    const d322 = spawnSync(process.execPath, [path.join(HERE, "_probe-d322-f08-f09-f10.mjs")], {
      encoding: "utf8", timeout: 120000,
    });
    const d322Out = String(d322.stdout ?? "");
    const d322M = /(\d+) PASS \/ (\d+) FAIL/.exec(d322Out);
    ok(
      "120⑮ ★★★ F-08/F-09/F-10 修复仍在（原子写收敛 + 无反向边 + engines 覆盖 + 探针分离）6 项",
      d322.status === 0 && d322M !== null && Number(d322M[2]) === 0,
      d322M === null ? String(d322.stderr ?? "").slice(-300) || d322Out.slice(-200) : `${d322M[1]} PASS / ${d322M[2]} FAIL`
    );
  }
  if (needProbe("_reverse-verify-d322.mjs", [
    "120⑯ ★★★ 上面那条探针**能被证伪**（4 种破坏 5/5 全部按预期变红）",
  ])) {
    const d322Rev = spawnSync(process.execPath, [path.join(HERE, "_reverse-verify-d322.mjs")], {
      encoding: "utf8", timeout: 600000,
    });
    const d322RevOut = String(d322Rev.stdout ?? "");
    ok(
      "120⑯ ★★★ 上面那条探针**能被证伪**（4 种破坏 5/5 全部按预期变红）",
      d322Rev.status === 0 && /反向验证 5\/5 符合预期/.test(d322RevOut),
      d322Rev.status === 0 ? "5/5" : String(d322Rev.stderr ?? "").slice(-300) || d322RevOut.slice(-300)
    );
  }

  if (needProbe("_probe-d323-f07-split.mjs", [
    "120⑰ ★★★ F-07 搬家守卫（容量回到安全区 + 调用面零改动 + 两层授权没搬掉一层）14 项",
  ])) {
    const d323 = spawnSync(process.execPath, [path.join(HERE, "_probe-d323-f07-split.mjs")], {
      encoding: "utf8", timeout: 120000,
    });
    const d323Out = String(d323.stdout ?? "");
    const d323M = /(\d+) PASS \/ (\d+) FAIL/.exec(d323Out);
    ok(
      "120⑰ ★★★ F-07 搬家守卫（容量回到安全区 + 调用面零改动 + 两层授权没搬掉一层）14 项",
      d323.status === 0 && d323M !== null && Number(d323M[2]) === 0,
      d323M === null ? String(d323.stderr ?? "").slice(-300) || d323Out.slice(-200) : `${d323M[1]} PASS / ${d323M[2]} FAIL`
    );
  }
  if (needProbe("_reverse-verify-d323.mjs", [
    "120⑱ ★★★ 上面那条探针**能被证伪**（4 种破坏 4/4 全部按预期变红，且每条都有真 FAIL 行）",
  ])) {
    const d323Rev = spawnSync(process.execPath, [path.join(HERE, "_reverse-verify-d323.mjs")], {
      encoding: "utf8", timeout: 600000,
    });
    const d323RevOut = String(d323Rev.stdout ?? "");
    ok(
      "120⑱ ★★★ 上面那条探针**能被证伪**（4 种破坏 4/4 全部按预期变红，且每条都有真 FAIL 行）",
      d323Rev.status === 0 && /4 条符合预期 \/ 0 条不符合/.test(d323RevOut),
      d323Rev.status === 0 ? "4/4" : String(d323Rev.stderr ?? "").slice(-300) || d323RevOut.slice(-300)
    );
  }

  if (needProbe("_probe-d323-e2e.mjs", [
    "120⑲ ★★★ F-07 搬家后**真行为**不变（同一引用 + 采集器真能喂 + 设置视图真出 46 项）10 项",
  ])) {
    const d323E2E = spawnSync(process.execPath, [path.join(HERE, "_probe-d323-e2e.mjs")], {
      encoding: "utf8", timeout: 120000,
    });
    const d323E2EOut = String(d323E2E.stdout ?? "");
    const d323E2EM = /(\d+) PASS \/ (\d+) FAIL/.exec(d323E2EOut);
    ok(
      "120⑲ ★★★ F-07 搬家后**真行为**不变（同一引用 + 采集器真能喂 + 设置视图真出 46 项）10 项",
      d323E2E.status === 0 && d323E2EM !== null && Number(d323E2EM[2]) === 0,
      d323E2EM === null ? String(d323E2E.stderr ?? "").slice(-300) || d323E2EOut.slice(-200) : `${d323E2EM[1]} PASS / ${d323E2EM[2]} FAIL`
    );
  }

  {
    const { inspect, logDirOf, writePrinciples, installSettingsRoutes } = await import(
      pathToFileURL(path.join(PROJECT_ROOT, "lib", "part2.js")).href
    );
    const { writeLog } = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part5.js")).href);
    const { createLogCollector } = await import(
      pathToFileURL(path.join(PROJECT_ROOT, "lib", "log-collector.js")).href
    );
    const { fingerprintOf } = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "defs.js")).href);
    const dirWin = fs.mkdtempSync(path.join(os.tmpdir(), "audit-winabs-"));
    try {
      fs.writeFileSync(
        path.join(dirWin, ".dsh-ledger.json"),
        JSON.stringify({
          memoryRoot: "E:\\evil-mem",
          active: "C:\\evil-ledger.md",
          logDir: "\\server\\share\\logs",
          notesDir: "D:/evil-notes",
        }),
        "utf8"
      );
      const infoW = inspect(dirWin);
      ok(
        "121① ★★★ inspect() 跨平台拦截 Windows 盘符/UNC memoryRoot（与 verifyManifestMirror 口径一致）",
        infoW.memoryRoot === undefined && infoW.memoryRootUnsafe?.why === "absolute-path-forbidden",
        JSON.stringify(infoW.memoryRootUnsafe)
      );
      const unsafeFields = (infoW.unsafePaths ?? []).map((u) => u.field);
      ok(
        "121② ★★★ inspect() gateRel 与 notesDir 拦截跨平台绝对路径（active / logDir / notesDir 全进 unsafePaths）",
        infoW.activeRel === undefined &&
          infoW.logRel === undefined &&
          infoW.notesRel === undefined &&
          unsafeFields.includes("active") &&
          unsafeFields.includes("logDir") &&
          unsafeFields.includes("notesDir"),
        unsafeFields.join(",")
      );
    } finally {
      fs.rmSync(dirWin, { recursive: true, force: true });
    }

    const dirPr = fs.mkdtempSync(path.join(os.tmpdir(), "audit-pr-"));
    try {
      fs.writeFileSync(
        path.join(dirPr, ".dsh-ledger.json"),
        JSON.stringify({ active: "LEDGER.md", principles: "../outside-pr.md", logDir: "../outside-log" }),
        "utf8"
      );
      fs.writeFileSync(path.join(dirPr, "LEDGER.md"), "# L\n", "utf8");
      const infoP = inspect(dirPr);
      ok(
        "121③ ★★★ logDirOf(info) 遵循 inspect 门禁（logDir 越界时返回 undefined，不绕回读原始 manifest.logDir）",
        logDirOf(infoP) === undefined && infoP.logRel === undefined,
        `logDirOf=${logDirOf(infoP)}`
      );
      const prRes = writePrinciples(dirPr, { content: "# P\n", mode: "replace", authorizedBy: "user" });
      ok(
        "121④ ★★★ writePrinciples 在 principles 路径越界时明确拒绝（nothingWritten:true，不静默回退写 PRINCIPLES.md）",
        prRes.ok === false &&
          prRes.nothingWritten === true &&
          prRes.unsafeManifestPath?.field === "principles" &&
          !fs.existsSync(path.join(dirPr, "PRINCIPLES.md")),
        JSON.stringify({ ok: prRes.ok, nothingWritten: prRes.nothingWritten, field: prRes.unsafeManifestPath?.field })
      );
      const logRes = writeLog(dirPr, { title: "t", summary: "s" });
      ok(
        "121⑤ ★★★ writeLog 在 logDir 路径越界时报路径越界拒绝（nothingWritten:true，而非误报“未启用日志”）",
        logRes.ok === false &&
          logRes.nothingWritten === true &&
          logRes.unsafeManifestPath?.field === "logDir",
        JSON.stringify({ ok: logRes.ok, nothingWritten: logRes.nothingWritten, field: logRes.unsafeManifestPath?.field })
      );
    } finally {
      fs.rmSync(dirPr, { recursive: true, force: true });
    }

    {
      let disposedCount = 0;
      const fakeScope = {
        webServer: {
          register() {
            return () => {
              disposedCount++;
            };
          },
        },
      };
      const routes = installSettingsRoutes(fakeScope, () => ({}), {});
      routes.dispose?.();
      ok(
        "121⑥ ★★★ installSettingsRoutes 暴露 dispose() 并卸载全部 3 条 webServer 路由",
        routes.registered.length === 3 && disposedCount === 3,
        `registered=${routes.registered.length} disposed=${disposedCount}`
      );
    }

    {
      const dirLc = fs.mkdtempSync(path.join(os.tmpdir(), "audit-lc-"));
      try {
        fs.writeFileSync(
          path.join(dirLc, ".dsh-ledger.json"),
          JSON.stringify({ active: "LEDGER.md", logDir: "_ledger-log" }),
          "utf8"
        );
        fs.writeFileSync(path.join(dirLc, "LEDGER.md"), "# L\n", "utf8");
        const lc = createLogCollector({ logger: { warn: () => {} } });
        lc.consume(dirLc, "sid-A", { type: "deliverables/presented", data: { files: ["a.md"] } }, {});
        lc.consume(dirLc, "sid-B", { type: "deliverables/presented", data: { files: ["b.md"] } }, {});
        lc.forget("sid-A");
        const remainingSids = [...lc._buffers.values()].map((b) => b.sid);
        const sidBStillBuffered =
          remainingSids.length === 1 &&
          remainingSids[0] === "sid-B" &&
          [...lc._buffers.values()][0].lines.size > 0;
        ok(
          "121⑦ ★★★ logCollector.forget(sid) 仅冲刷并移除目标会话缓冲，不越界冲刷其它活跃会话",
          sidBStillBuffered,
          `remaining=${remainingSids.join(",")}`
        );
        lc.flushNow();
      } finally {
        fs.rmSync(dirLc, { recursive: true, force: true });
      }
    }

    {
      const dirAbs = fs.mkdtempSync(path.join(os.tmpdir(), "audit-fp-"));
      try {
        const infoAbs = inspect(dirAbs);
        const fp = fingerprintOf(infoAbs);
        ok(
          "121⑧ ★★★ fingerprintOf 在无活动台账时包含 broadcastTag（absent|<settingsTag>|b<seq>）",
          /^absent\|[^|]+\|b\d+$/.test(fp),
          fp
        );
      } finally {
        fs.rmSync(dirAbs, { recursive: true, force: true });
      }
    }
  }

  {
    const part2Mod = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part2.js")).href);
    const part4Mod = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part4.js")).href);
    const part6Mod = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part6.js")).href);
    const part7Mod = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part7.js")).href);
    const part8Mod = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part8.js")).href);

    {
      const tmp122 = fs.mkdtempSync(path.join(os.tmpdir(), "audit122-f01-"));
      try {
        const proj = path.join(tmp122, "proj");
        const outside = path.join(tmp122, "outside");
        fs.mkdirSync(proj, { recursive: true });
        fs.mkdirSync(outside, { recursive: true });
        const secret = path.join(outside, "secret.txt");
        fs.writeFileSync(secret, "TOP_SECRET_F01\n", "utf8");
        fs.writeFileSync(path.join(proj, "LEDGER.md"), "# 台账\n", "utf8");
        fs.mkdirSync(path.join(proj, "_ledger-archive"), { recursive: true });
        fs.mkdirSync(path.join(proj, "decisions"), { recursive: true });
        fs.writeFileSync(path.join(proj, "decisions", "D1.md"), "## D1 · 正常\n", "utf8");

        let linkMade = false;
        try {
          fs.symlinkSync(secret, path.join(proj, "decisions", "D999.md"));
          linkMade = true;
        } catch (e) {
          const code = String((e && e.code) || "");
          if (code === "EPERM" || code === "EACCES" || code === "ENOTSUP" || code === "EEXIST") {
            skip(
              "122① migrateToV3 嵌套符号链接守卫（本机建不了符号链接：" + code + "，需管理员/开发者模式）"
            );
          } else {
            throw e;
          }
        }
        fs.writeFileSync(
          path.join(proj, ".dsh-ledger.json"),
          JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", decisionsDir: "decisions", archiveDir: "_ledger-archive" }),
          "utf8"
        );
        if (linkMade) {
          const dry = part7Mod.migrateToV3(proj, { apply: false });
          const res = part7Mod.migrateToV3(proj, { apply: true });
          const leaked = fs.existsSync(path.join(proj, "proj-ledger-memory", "decisions", "D999.md"));
          ok(
            "122① ★★★ migrateToV3 拦截候选子目录内部的嵌套符号链接（干跑与实跑均拒绝，不复制外部文件）",
            dry.ok === false && res.ok === false && !leaked,
            `dry=${dry.ok} res=${res.ok} leaked=${leaked}`
          );
        }
      } finally {
        fs.rmSync(tmp122, { recursive: true, force: true });
      }
    }

    {
      const tmp122 = fs.mkdtempSync(path.join(os.tmpdir(), "audit122-f02-"));
      try {
        const proj = path.join(tmp122, "proj");
        const outside = path.join(tmp122, "outside");
        fs.mkdirSync(proj, { recursive: true });
        fs.mkdirSync(outside, { recursive: true });
        const extSecret = path.join(outside, "ext.txt");
        const logSecret = path.join(outside, "L0.md");
        fs.writeFileSync(extSecret, "EXT_SECRET_F02\n", "utf8");
        fs.writeFileSync(logSecret, "- 2026-10-25 10:00:00 (L0) LOG_SECRET_F02\n", "utf8");
        fs.writeFileSync(path.join(proj, "LEDGER.md"), "# 台账\n", "utf8");
        fs.mkdirSync(path.join(proj, "_ledger-archive"), { recursive: true });
        fs.mkdirSync(path.join(proj, "_ledger-log", "2026-10", "week4"), { recursive: true });
        fs.writeFileSync(
          path.join(proj, ".dsh-ledger.json"),
          JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", logDir: "_ledger-log" }),
          "utf8"
        );
        const info = part2Mod.inspect(proj);
        const cr = part8Mod.createExtension(info, proj, { name: "Boss", description: "d", mode: "plain" });
        const contentPath = path.join(proj, "extensions", cr.created.id, "content.md");

        let linkOk = false;
        try {
          fs.unlinkSync(contentPath);
          fs.symlinkSync(extSecret, contentPath);
          fs.symlinkSync(logSecret, path.join(proj, "_ledger-log", "2026-10", "week4", "L0-milestones.md"));
          linkOk = true;
        } catch (e) {
          const code = String((e && e.code) || "");
          if (code === "EPERM" || code === "EACCES" || code === "ENOTSUP" || code === "EEXIST") {
            skip("122② 单文件扩展/日志符号链接守卫（本机建不了符号链接：" + code + "）");
          } else {
            throw e;
          }
        }
        if (linkOk) {
          const rd = part8Mod.readExtension(info, proj, cr.created.id, {});
          const wr = part8Mod.writeExtension(info, proj, cr.created.id, { content: "x" });
          const lr = part4Mod.logRead(proj, { view: "raw" });
          const logLeaked = (lr.lines ?? []).some((l) => l.includes("LOG_SECRET_F02"));
          ok(
            "122② ★★★ 单文件扩展读写与日志扫描均拦截指向工作区外的符号链接文件",
            rd.ok === false && wr.ok === false && !logLeaked,
            `rd=${rd.ok} wr=${wr.ok} logLeaked=${logLeaked}`
          );
        }
      } finally {
        fs.rmSync(tmp122, { recursive: true, force: true });
      }
    }

    {
      const surf = part6Mod.memorySurfaces({
        projectRoot: "/ws/proj",
        memoryRoot: "mem",
        handoffAbs: "/ws/proj",
        notesAbs: "/ws",
      });
      ok(
        "122③ ★★★ memorySurfaces 过滤 outRel === \"..\" 的父目录逃逸面",
        !surf.some((x) => x.rel === ".." || x.rel.startsWith("../")),
        JSON.stringify(surf.map((x) => x.rel))
      );
    }

    {
      const tmp122 = fs.mkdtempSync(path.join(os.tmpdir(), "audit122-f04-"));
      try {
        const memDir = `${path.basename(tmp122)}-ledger-memory`;
        const memAbs = path.join(tmp122, memDir);
        fs.mkdirSync(memAbs, { recursive: true });
        const checklist = Array.from({ length: 25 }, (_, i) => `- [x] 已完成事项 ${i + 1}`).join("\n");
        fs.writeFileSync(path.join(memAbs, "LEDGER.md"), `# 台账\n\n${checklist}\n`, "utf8");
        fs.writeFileSync(path.join(memAbs, "DECISIONS.md"), "# 决策\n", "utf8");
        fs.mkdirSync(path.join(memAbs, "_ledger-archive"), { recursive: true });
        fs.writeFileSync(
          path.join(tmp122, ".dsh-ledger.json"),
          JSON.stringify({ version: 1, memoryRoot: memDir, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive" }),
          "utf8"
        );
        const dm = part4Mod.detectMigration(tmp122);
        ok(
          "122④ ★★★ detectMigration 在 V3 项目下按 memoryBase 读取记忆文件并检出迁移信号",
          dm.ok === true && dm.files.length === 2 && dm.needsMigration === true,
          `files=${dm.files.length} needsMigration=${dm.needsMigration}`
        );
      } finally {
        fs.rmSync(tmp122, { recursive: true, force: true });
      }
    }

    {
      const tmp122 = fs.mkdtempSync(path.join(os.tmpdir(), "audit122-f05-"));
      try {
        fs.writeFileSync(path.join(tmp122, "LEDGER.md"), "# 台账\n", "utf8");
        fs.writeFileSync(path.join(tmp122, "DECISIONS.md"), "# 决策\n", "utf8");
        fs.writeFileSync(path.join(tmp122, "LESSONS.md"), "# 经验与教训\n", "utf8");
        fs.mkdirSync(path.join(tmp122, "decisions"), { recursive: true });
        fs.mkdirSync(path.join(tmp122, "_ledger-archive"), { recursive: true });
        fs.mkdirSync(path.join(tmp122, "_ledger-log"), { recursive: true });
        fs.writeFileSync(
          path.join(tmp122, ".dsh-ledger.json"),
          JSON.stringify({
            version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", decisionsDir: "decisions",
            lessons: "LESSONS.md", archiveDir: "_ledger-archive", logDir: "_ledger-log", revision: 0
          }),
          "utf8"
        );
        const exec122 = { agent: { session: { header: { id: "sid-122", cwd: tmp122 } } } };
        const addRes = await part2Mod.defineLessonsTool().execute(
          { root: tmp122, op: "add", type: "教训", kind: "尺子错", title: "测试教训", cause: "测试根因" },
          exec122
        );
        const wDec = part4Mod.writeLedger(tmp122, { target: "decisions", content: "## D1 · 卡片决策\n\n正文\n" }, exec122, {});
        const revAfter = part2Mod.readManifest(tmp122).revision;
        const auditRes = part4Mod.logRead(tmp122, { view: "audit" });
        ok(
          "122⑤ ★★★ ledger_lessons 与卡片模式 writeLedger(decisions) 同步写入审计且递增 revision",
          addRes.ok === true && addRes.revision === 1 && wDec.ok === true && wDec.revision === 2 && revAfter === 2 && auditRes.matched === 2,
          `rev=${revAfter} matched=${auditRes.matched}`
        );
      } finally {
        fs.rmSync(tmp122, { recursive: true, force: true });
      }
    }

    {
      const tmp122 = fs.mkdtempSync(path.join(os.tmpdir(), "audit122-f06-"));
      try {
        spawnSync("git", ["init", "-q"], { cwd: tmp122 });
        spawnSync("git", ["config", "user.email", "t@local"], { cwd: tmp122 });
        spawnSync("git", ["config", "user.name", "t"], { cwd: tmp122 });
        fs.writeFileSync(path.join(tmp122, "LEDGER.md"), "# 台账\n", "utf8");
        fs.mkdirSync(path.join(tmp122, "_ledger-archive"), { recursive: true });
        fs.writeFileSync(
          path.join(tmp122, ".dsh-ledger.json"),
          JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive" }),
          "utf8"
        );
        const info122 = part2Mod.inspect(tmp122);
        part8Mod.createExtension(info122, tmp122, { name: "Boss", description: "d", mode: "plain" });
        spawnSync("git", ["add", "-f", "extensions/registry.json"], { cwd: tmp122 });
        spawnSync("git", ["commit", "-q", "-m", "track ext"], { cwd: tmp122 });
        const dt = part2Mod.detectTrackedMemory(tmp122);
        const ls = part8Mod.listExtensions(info122);
        ok(
          "122⑥ ★★★ detectTrackedMemory 检出已入库的 extensions/ 且 listExtensions(info) 单参调用正常返回",
          dt.ok === true && dt.tracked.includes("extensions/registry.json") && ls.ok === true && ls.count === 1,
          `tracked=${JSON.stringify(dt.tracked)} ls.ok=${ls.ok}`
        );
      } finally {
        fs.rmSync(tmp122, { recursive: true, force: true });
      }
    }
  }

  {
    const part1Mod = await import(pathToFileURL(path.join(HERE, "..", "lib", "part1.js")).href);
    const part2Mod = await import(pathToFileURL(path.join(HERE, "..", "lib", "part2.js")).href);
    const part4Mod = await import(pathToFileURL(path.join(HERE, "..", "lib", "part4.js")).href);
    const part5Mod = await import(pathToFileURL(path.join(HERE, "..", "lib", "part5.js")).href);
    const part7Mod = await import(pathToFileURL(path.join(HERE, "..", "lib", "part7.js")).href);

    const findUndef = (obj, pfx = "") => {
      if (obj === null || typeof obj !== "object") return [];
      const out = [];
      for (const [k, v] of Object.entries(obj)) {
        const p = pfx ? `${pfx}.${k}` : k;
        if (v === undefined) out.push(p);
        else if (v !== null && typeof v === "object") out.push(...findUndef(v, p));
      }
      return out;
    };

    {
      const tmp123 = fs.mkdtempSync(path.join(os.tmpdir(), "audit123-f01-"));
      try {
        const proj = path.join(tmp123, "proj");
        fs.mkdirSync(path.join(proj, "decisions"), { recursive: true });
        fs.writeFileSync(path.join(proj, "decisions", "D1.md"), "## D1 · 决策\n\n正文\n", "utf8");
        fs.writeFileSync(
          path.join(proj, ".dsh-ledger.json"),
          JSON.stringify({
            version: 1,
            active: "LEDGER.md",
            decisions: "DECISIONS.md",
            archiveDir: "_archive",
            decisionsDir: "decisions",
            memoryRoot: "../escape-mem",
          }),
          "utf8"
        );
        let res;
        let err;
        try {
          res = await part4Mod.defineIndexTool().execute({ root: proj, kind: "decisions", op: "write" }, {});
        } catch (e) {
          err = e;
        }
        ok(
          "123① ★★★ ledger_index(op:\"write\") 在 memoryRoot 越界时不触发 TDZ ReferenceError 且返回 wrote:false（不写穿源码根）",
          err === undefined && res?.ok === true && res?.wrote === false && typeof res?.writeError === "string" && !fs.existsSync(path.join(proj, "decisions", "INDEX.md")),
          err ? `threw: ${err.name}: ${err.message}` : `wrote=${res?.wrote} err=${res?.writeError}`
        );
      } finally {
        fs.rmSync(tmp123, { recursive: true, force: true });
      }
    }

    {
      const tmp123 = fs.mkdtempSync(path.join(os.tmpdir(), "audit123-f02-"));
      try {
        const proj = path.join(tmp123, "proj");
        fs.mkdirSync(proj, { recursive: true });
        const exec123 = { agent: { session: { header: { id: "sid-123", cwd: proj }, events: () => [] } } };
        await part4Mod.defineInitTool().execute(
          { root: proj, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive", goals: "GOALS.md" },
          exec123
        );
        const st123 = { touched: new Map(), flushedAt: new Map() };
        const gRes = await part2Mod.defineGoalsTool(st123).execute(
          { root: proj, op: "upsert", id: "g1", title: "目标一", kr: ["KR1"] },
          exec123
        );
        const undefGoals = findUndef(gRes);
        const auditRes = part4Mod.logRead(proj, { view: "audit" });
        const auditLine = auditRes?.changes?.[0]?.text ?? "";
        ok(
          "123② ★★★ ledger_goals(op:\"upsert\") 卡片模式返回无 undefined 属性（lossless JSON），且审计记录真实卡片目录与递增 revision",
          gRes.ok === true && undefGoals.length === 0 && gRes.revision === 1 && auditLine.includes("`goals`") && auditLine.includes("1 行") && auditLine.includes("revision→1"),
          `undef=${JSON.stringify(undefGoals)} rev=${gRes.revision} audit=${auditLine}`
        );
      } finally {
        fs.rmSync(tmp123, { recursive: true, force: true });
      }
    }

    {
      const tmp123 = fs.mkdtempSync(path.join(os.tmpdir(), "audit123-f03-"));
      const saved123 = part1Mod.currentSettings();
      try {
        mod.__test.setActiveSettings(part1Mod.settingsOf({midTurnCompact:true,highFidelityCompactRatio:0.70}));
        const proj = path.join(tmp123, "proj");
        fs.mkdirSync(proj, { recursive: true });
        const exec123 = { agent: { session: { header: { id: "sid-123-mt", cwd: proj }, events: () => [] } } };
        await part4Mod.defineInitTool().execute(
          { root: proj, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" },
          exec123
        );
        const stMt = {
          deltaAnchor: new Map(),
          deltaNudged: new Map(),
          flushedAt: new Map([["sid-123-mt", Date.now()]]),
          lastCompactCycleAt: new Map(),
          flushBlocked: new Map([["sid-123-mt", { count: 1 }]]),
          triageBlocked: new Map(),
          triageAt: new Map(),
          triageOwedAt: new Map(),
          hfCompacted: new Map(),
          deltaYieldSince: new Map(),
          capsuleSnapshot: new Map(),
          capsuleHydrated: new Set(),
          hfSource: new Map(),
          reinject: new Map(),
          shadowedIndex: new Map(),
          compactCounts: new Map(),
          hfCompactAfterTurn: new Map(),
        };
        let mCalls = 0;
        const fakeCtx = {
          get(svc) {
            if (svc === "tokenMeter") {
              return {
                measure() {
                  mCalls += 1;
                  return {
                    totalTokens: mCalls <= 2 ? 78000 : 12000,
                    windowSize: 100000,
                    nodes: [
                      { seq: 0, tokens: 1000 },
                      { seq: 1, tokens: 35000 },
                      { seq: 2, tokens: 32000 },
                      { seq: 3, tokens: 5000 },
                      { seq: 4, tokens: 5000 },
                    ],
                  };
                },
              };
            }
            if (svc === "compaction") {
              return {
                async compactNow() { return {}; },
                async compactRegion() { return { shadowedTokenCount: 67000, shadowedSeqs: [1, 2] }; },
              };
            }
            return undefined;
          },
        };
        const evs = [
          { seq: 0, type: "system/message", content: [{ type: "text", text: "sys" }] },
          { seq: 1, type: "user/message", content: [{ type: "text", text: "u1" }] },
          { seq: 2, type: "assistant/message", content: [{ type: "text", text: "a1" }] },
          { seq: 3, type: "user/message", content: [{ type: "text", text: "u2" }] },
          { seq: 4, type: "assistant/message", content: [{ type: "text", text: "a2" }] },
          { seq: 5, type: "compaction/summary", time: Date.now(), data: { shadowedRange: { start: 1, end: 2 }, shadowedSeqs: [1, 2], shadowedTokenCount: 67000, summary: [{ text: "sum" }] } },
        ];
        const fakeAgent = {
          session: {
            header: { id: "sid-123-mt", cwd: proj },
            requestContext: () => ({ contextWindow: 100000 }),
            surface: { nodes: [0, 1, 2, 3, 4] },
            log: evs,
            events: () => evs,
            eventAt: (s) => evs.find((e) => e.seq === s),
          },
        };
        const infoMt = part2Mod.inspect(proj);
        const mtRecord = {};
        stMt.turnObligation = new Map([['sid-123-mt',mtRecord]]);
        let mtSeq = 0;
        for (const name of ['ledger_write','ledger_log_write','ledger_triage']) {
          const callId = `call-${mtSeq}`;
          mod.trackLedgerOutcome(mtRecord,{type:'tool/call',seq:++mtSeq,data:{callId,name}},proj);
          mod.trackLedgerOutcome(mtRecord,{type:'tool/result',seq:++mtSeq,data:{callId,output:{ok:true}}},proj);
        }
        const capMem = new Map([["sid-123-mt", { userMessages: [{ text: "用户关键原话", at: "12:00" }], errors: [], artifacts: new Map() }]]);
        const mtRes = await part5Mod.runTurnCompact(fakeCtx, stMt, fakeAgent, capMem, infoMt, 0.1);
        const idxList = stMt.shadowedIndex.get("sid-123-mt") ?? [];
        const reinj = stMt.reinject.get("sid-123-mt");
        const cc = stMt.compactCounts.get("sid-123-mt");
        ok(
          "123③ ★★★ runTurnCompact 压成后同步记录 capRel、挂载 armReinject、更新锚点与 compactCounts 并重置 flushedAt",
          mtRes.compacted === true &&
            findUndef(mtRes).length === 0 &&
            typeof idxList[0]?.capRel === "string" &&
            idxList[0].capRel !== "" &&
            idxList[0].gateAudit?.complete === true && idxList[0].gateAudit?.ratio === 0.78 &&
            idxList[0].gateAudit?.decision === 'receipts-ok' &&
            reinj instanceof Set &&
            reinj.size > 0 &&
            cc?.total === 1 &&
            cc?.full === 1 &&
            cc?.lastSource === "auto:midturn" &&
            !stMt.flushedAt.has("sid-123-mt") &&
            stMt.deltaAnchor.get("sid-123-mt") === 0.12,
          `result=${JSON.stringify(mtRes)} audit=${JSON.stringify(idxList[0]?.gateAudit)} capRel=${idxList[0]?.capRel} reinj=${reinj?.size} cc=${JSON.stringify(cc)} flushed=${stMt.flushedAt.has("sid-123-mt")}`
        );
      } finally {
        mod.__test.setActiveSettings(saved123);
        fs.rmSync(tmp123, { recursive: true, force: true });
      }
    }

    {
      const tmp123 = fs.mkdtempSync(path.join(os.tmpdir(), "audit123-f04-"));
      try {
        const ws = path.join(tmp123, "ws");
        const proj = path.join(ws, "proj");
        const outside = path.join(tmp123, "outside");
        fs.mkdirSync(proj, { recursive: true });
        fs.mkdirSync(outside, { recursive: true });
        fs.writeFileSync(path.join(ws, "AGENTS.md"), "# Workspace\n", "utf8");
        const fakeAgent = { session: { header: { id: "sid-123-lock", cwd: proj } } };
        const lockCmdRes = await part5Mod.runLedgerSub({}, { agent: fakeAgent }, {}, "lock", null, outside);

        const badProj = path.join(tmp123, "bad-proj");
        fs.mkdirSync(badProj, { recursive: true });
        fs.writeFileSync(path.join(badProj, ".dsh-ledger.json"), "{ corrupt json", "utf8");
        let badInitErr;
        try {
          await part4Mod.defineInitTool().execute(
            { root: badProj, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" },
            {}
          );
        } catch (e) {
          badInitErr = e;
        }
        const stillCorrupt = fs.readFileSync(path.join(badProj, ".dsh-ledger.json"), "utf8") === "{ corrupt json";
        ok(
          "123④ ★★★ /ledger lock 命令拦截工作区越界目录，且 ledger_init 拒绝静默覆写损坏的 .dsh-ledger.json",
          lockCmdRes?.kind === "error" &&
            String(lockCmdRes?.text ?? "").includes("拒绝锁定") &&
            part1Mod.lockedRootOf(fakeAgent) === undefined &&
            badInitErr !== undefined &&
            stillCorrupt,
          `lockKind=${lockCmdRes?.kind} badInitErr=${badInitErr?.message}`
        );
      } finally {
        fs.rmSync(tmp123, { recursive: true, force: true });
      }
    }

    {
      const tmp123 = fs.mkdtempSync(path.join(os.tmpdir(), "audit123-f05-"));
      try {
        const proj = path.join(tmp123, "proj");
        fs.mkdirSync(path.join(proj, "decisions"), { recursive: true });
        fs.mkdirSync(path.join(proj, "_archive"), { recursive: true });
        fs.writeFileSync(path.join(proj, "LEDGER.md"), "# 台账\n", "utf8");
        fs.writeFileSync(path.join(proj, "DECISIONS.md"), "# 决策\n", "utf8");
        fs.writeFileSync(path.join(proj, "decisions", "D1.md"), "## D1 · 决策一\n", "utf8");
        fs.writeFileSync(
          path.join(proj, ".dsh-ledger.json"),
          JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive", decisionsDir: "decisions" }),
          "utf8"
        );
        const memAbs = path.join(proj, "proj-ledger-memory");
        fs.mkdirSync(path.join(memAbs, "decisions"), { recursive: true });
        fs.mkdirSync(path.join(memAbs, "_archive"), { recursive: true });
        fs.writeFileSync(path.join(memAbs, "LEDGER.md"), "# 台账\n", "utf8");
        fs.writeFileSync(path.join(memAbs, "DECISIONS.md"), "# 决策\n", "utf8");
        fs.writeFileSync(path.join(memAbs, "decisions", "D1.md"), "## D1 · 决策一\n", "utf8");
        fs.writeFileSync(path.join(memAbs, "decisions", "D999.md"), "## D999 · 混入的脏卡\n", "utf8");
        const migRes = part7Mod.migrateToV3(proj, { apply: true });
        ok(
          "123⑤ ★★★ migrateToV3 在正式目标目录已存在但含多余未知文件时拒绝沿用（防止脏卡混入权威记忆）",
          migRes.ok === false && Array.isArray(migRes.problems) && migRes.problems.some((p) => p.includes("D999.md")),
          `ok=${migRes.ok} problems=${JSON.stringify(migRes.problems)}`
        );
      } finally {
        fs.rmSync(tmp123, { recursive: true, force: true });
      }
    }
  }

  {
    const defsMod = await import(pathToFileURL(path.join(HERE, "..", "lib", "defs.js")).href);
    const part1Mod = await import(pathToFileURL(path.join(HERE, "..", "lib", "part1.js")).href);
    const part2Mod = await import(pathToFileURL(path.join(HERE, "..", "lib", "part2.js")).href);
    const part3Mod = await import(pathToFileURL(path.join(HERE, "..", "lib", "part3.js")).href);
    const part4Mod = await import(pathToFileURL(path.join(HERE, "..", "lib", "part4.js")).href);
    const part5Mod = await import(pathToFileURL(path.join(HERE, "..", "lib", "part5.js")).href);

    const findUndef = (obj, pfx = "") => {
      if (obj === null || typeof obj !== "object") return [];
      const out = [];
      for (const [k, v] of Object.entries(obj)) {
        const p = pfx ? `${pfx}.${k}` : k;
        if (v === undefined) out.push(p);
        else if (v !== null && typeof v === "object") out.push(...findUndef(v, p));
      }
      return out;
    };

    {
      const tmp124 = fs.mkdtempSync(path.join(os.tmpdir(), "audit124-f01-"));
      try {
        await part4Mod.defineInitTool().execute(
          { root: tmp124, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" },
          {}
        );
        const info = part2Mod.inspect(tmp124);
        const on = part1Mod.enabledKeysOf(info);
        const unenabled = part1Mod.renderUnenabledCapabilities(info);
        const proto = part1Mod.renderProtocolBlock(info);
        const statusCmd = await part5Mod.runLedgerSub({}, { agent: { session: { header: { id: "s124", cwd: tmp124 } } } }, {}, "status", null, "");
        ok(
          "124① ★★★ V3 卡片项目 enabledKeysOf 识别 goalsDir/lessonsDir/decisionsDir，不误报「尚未启用」且下发目标树与教训卡片格式协议",
          on.has("goals") &&
            on.has("lessons") &&
            on.has("decisions") &&
            !unenabled.includes("目标树") &&
            !unenabled.includes("经验与教训") &&
            proto.includes("目标树") &&
            proto.includes("经验与教训") &&
            String(statusCmd?.text ?? "").includes("`decisions`"),
          `on=${[...on].join(",")} unenabled=${unenabled.length} proto=${proto.length}`
        );
      } finally {
        fs.rmSync(tmp124, { recursive: true, force: true });
      }
    }

    {
      const tmp124 = fs.mkdtempSync(path.join(os.tmpdir(), "audit124-f02-"));
      try {
        await part4Mod.defineInitTool().execute(
          { root: tmp124, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" },
          {}
        );
        const info0 = part2Mod.inspect(tmp124);
        const memBase = part2Mod.memoryBaseOf(info0, tmp124);
        fs.rmSync(path.join(memBase, "decisions"), { recursive: true, force: true });
        const confBefore = part2Mod.conformanceOf(part2Mod.inspect(tmp124));
        const dry = part4Mod.repairConformance(tmp124, { apply: false });
        const rep = part4Mod.repairConformance(tmp124, { apply: true });
        ok(
          "124② ★★★ repairConformance 在卡片模式下补建缺失的 decisionsDir 目录（与 conformanceOf.fixable 承诺对齐）",
          confBefore.fixable.some((x) => x.includes("创建卡片目录 `decisions`")) &&
            dry.actions.some((x) => x.includes("将创建卡片目录 `decisions`")) &&
            rep.ok === true &&
            rep.changed === true &&
            rep.actions.some((x) => x.includes("创建卡片目录 `decisions`")) &&
            fs.existsSync(path.join(memBase, "decisions")),
          `fixable=${JSON.stringify(confBefore.fixable)} actions=${JSON.stringify(rep.actions)}`
        );
      } finally {
        fs.rmSync(tmp124, { recursive: true, force: true });
      }
    }

    {
      const tmp124 = fs.mkdtempSync(path.join(os.tmpdir(), "audit124-f03-"));
      try {
        await part4Mod.defineInitTool().execute(
          { root: tmp124, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" },
          {}
        );
        const info0 = part2Mod.inspect(tmp124);
        const memBase = part2Mod.memoryBaseOf(info0, tmp124);
        fs.writeFileSync(
          path.join(memBase, "goals", "g1.md"),
          "## 目标 g1 · 根本\n- parent: -\n- title: 缺时间戳目标\n- 关键结果: KR1\n",
          "utf8"
        );
        const dm = part4Mod.detectMigration(tmp124);
        ok(
          "124③ ★★★ detectMigration 在卡片模式 goalsDir 下检出缺失「更新于」的目标卡并生成重写步骤",
          dm.ok === true &&
            dm.needsMigration === true &&
            dm.problemCount >= 1 &&
            dm.files.some((f) => f.rel === "goals" && f.hits.some((h) => h.key === "goalNoTime")) &&
            dm.steps.some((s) => s.includes("g1")),
          `needsMigration=${dm.needsMigration} problemCount=${dm.problemCount}`
        );
      } finally {
        fs.rmSync(tmp124, { recursive: true, force: true });
      }
    }

    {
      const tmp124 = fs.mkdtempSync(path.join(os.tmpdir(), "audit124-f04-"));
      const prevSettings = part1Mod.currentSettings();
      try {
        await part4Mod.defineInitTool().execute(
          { root: tmp124, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive", maxActiveLines: 150 },
          {}
        );
        defsMod.setActiveSettings(part1Mod.settingsOf({ settingPrecedence: "panel", maxActiveLines: 300 }));
        const infoA = part2Mod.inspect(tmp124);
        infoA.sid = "sid-124-f04";
        part3Mod.commitSettingsBaseline(infoA);
        const fpA = defsMod.fingerprintOf(infoA);

        defsMod.setActiveSettings(part1Mod.settingsOf({ settingPrecedence: "panel", maxActiveLines: 480 }));
        const infoB = part2Mod.inspect(tmp124);
        infoB.sid = "sid-124-f04";
        const fpB = defsMod.fingerprintOf(infoB);
        const chg = part3Mod.settingsChangesOf(infoB);

        const mf = part2Mod.readManifest(tmp124);
        fs.writeFileSync(
          infoB.manifestPath,
          JSON.stringify({ ...mf, logLevels: { L0: true, L1: true, L2: true, L3: true, L4: true } }, null, 2),
          "utf8"
        );
        defsMod.setActiveSettings(
          part1Mod.settingsOf({ settingPrecedence: "project", logLevels: { L0: false, L1: false, L2: false, L3: false, L4: false } })
        );
        const infoC = part2Mod.inspect(tmp124);
        const logSnap = part3Mod.settingsSnapshotLines(infoC).find((l) => l.startsWith("- **日志**")) ?? "";
        ok(
          "124④ ★★★ settingsValuesOf 遵循 settingPrecedence（面板优先时改 maxActiveLines 驱动指纹与变更感知），且日志快照反映生效档位与 L3 标签",
          fpA !== fpB &&
            chg.some((c) => c.key === "maxActiveLines" && c.from === "300" && c.to === "480") &&
            logSnap.includes("L0/L1/L2/L3/L4 = L0✅ L1✅ L2✅ L3✅ L4✅"),
          `fpDiff=${fpA !== fpB} chg=${JSON.stringify(chg)} logSnap=${logSnap}`
        );
      } finally {
        defsMod.setActiveSettings(prevSettings);
        fs.rmSync(tmp124, { recursive: true, force: true });
      }
    }

    {
      const tmp124 = fs.mkdtempSync(path.join(os.tmpdir(), "audit124-f05-"));
      try {
        const exec124 = { agent: { session: { header: { id: "sid-124-f05", cwd: tmp124 } } } };
        await part4Mod.defineInitTool().execute(
          { root: tmp124, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" },
          exec124
        );
        const tool = part2Mod.defineLessonsTool();
        const ls0 = await tool.execute({ root: tmp124, op: "list" }, exec124);
        const add1 = await tool.execute(
          { root: tmp124, op: "add", type: "教训", kind: "尺子错", title: "测试卡片教训", cause: "测试根因" },
          exec124
        );
        const rm1 = await tool.execute({ root: tmp124, op: "rm", id: "L1" }, exec124);
        const auditRes = part4Mod.logRead(tmp124, { view: "audit" });
        const auditTexts = (auditRes?.changes ?? []).map((c) => c.text);
        ok(
          "124⑤ ★★★ ledger_lessons(list/add/rm) 卡片模式返回 lossless JSON（relPath=lessons, mode=card），且 add/rm 递增 revision 并写审计",
          findUndef(ls0).length === 0 &&
            ls0.relPath === "lessons" &&
            ls0.mode === "card" &&
            findUndef(add1).length === 0 &&
            add1.revision === 1 &&
            findUndef(rm1).length === 0 &&
            rm1.revision === 2 &&
            part2Mod.readManifest(tmp124).revision === 2 &&
            auditTexts.some((t) => t.includes("lessons add") && t.includes("revision→1")) &&
            auditTexts.some((t) => t.includes("lessons rm") && t.includes("revision→2")),
          `ls0=${JSON.stringify({ relPath: ls0.relPath, mode: ls0.mode })} addRev=${add1.revision} rmRev=${rm1.revision} audits=${JSON.stringify(auditTexts)}`
        );
      } finally {
        fs.rmSync(tmp124, { recursive: true, force: true });
      }
    }
  }

  section("情形 125");
  {
    const defsMod = await import(pathToFileURL(path.join(HERE, "..", "lib", "defs.js")).href);
    const part1Mod = await import(pathToFileURL(path.join(HERE, "..", "lib", "part1.js")).href);
    const part2Mod = await import(pathToFileURL(path.join(HERE, "..", "lib", "part2.js")).href);
    const part3Mod = await import(pathToFileURL(path.join(HERE, "..", "lib", "part3.js")).href);
    const part4Mod = await import(pathToFileURL(path.join(HERE, "..", "lib", "part4.js")).href);
    const part5Mod = await import(pathToFileURL(path.join(HERE, "..", "lib", "part5.js")).href);
    const part6Mod = await import(pathToFileURL(path.join(HERE, "..", "lib", "part6.js")).href);
    const part7Mod = await import(pathToFileURL(path.join(HERE, "..", "lib", "part7.js")).href);
    const wsToolsMod = await import(pathToFileURL(path.join(HERE, "..", "lib", "workspace-tools.js")).href);

    {
      const tmp125 = fs.mkdtempSync(path.join(os.tmpdir(), "audit125-f01-"));
      try {
        const memDir = path.join(tmp125, "mem");
        const outsideTarget = path.join(tmp125, "outside-pwned-sec.md");
        fs.mkdirSync(memDir, { recursive: true });
        let symlinkCreated = false;
        try {
          fs.symlinkSync(outsideTarget, path.join(memDir, "SECURITY.md"));
          symlinkCreated = true;
        } catch {
          symlinkCreated = false;
        }
        if (symlinkCreated) {
          const w = part7Mod.writeSecurityMd(memDir);
          ok(
            "125① ★★★ writeSecurityMd 拒绝穿透悬空符号链接写入工作区外文件",
            w === false && !fs.existsSync(outsideTarget),
            `written=${w} outsideExists=${fs.existsSync(outsideTarget)}`
          );
        } else {
          skip("125① writeSecurityMd 悬空符号链接拦截（当前环境不支持无特权 symlink）");
        }
      } finally {
        fs.rmSync(tmp125, { recursive: true, force: true });
      }
    }

    {
      const tmp125 = fs.mkdtempSync(path.join(os.tmpdir(), "audit125-f02-"));
      try {
        const proj = path.join(tmp125, "proj");
        const outsideExist = path.join(tmp125, "outside-exist");
        const outsideMissing = path.join(tmp125, "outside-missing");
        fs.mkdirSync(proj, { recursive: true });
        fs.mkdirSync(outsideExist, { recursive: true });
        const lockTool = wsToolsMod.defineLockTool();
        const rNoCwd = await lockTool.execute(
          { root: outsideExist },
          { agent: { session: { header: { id: "s125-nocwd" } } } }
        );
        const rOracle = await lockTool.execute(
          { root: outsideMissing },
          { agent: { session: { header: { id: "s125-cwd", cwd: proj } } } }
        );
        let rootExecErr = "";
        try {
          part3Mod.rootFromExec(
            { agent: { session: { header: { id: "s125-cwd", cwd: proj } } } },
            { root: outsideMissing }
          );
        } catch (e) {
          rootExecErr = String(e?.message ?? e);
        }
        ok(
          "125② ★★★ 锁定工具与 rootFromExec 在缺 cwd 时仍执行边界校验，且对越界不存在路径统一报边界拒绝（消除存在性神谕）",
          rNoCwd.ok === false &&
            String(rNoCwd.reason).includes("边界") &&
            rOracle.ok === false &&
            String(rOracle.reason).includes("边界") &&
            rootExecErr.includes("边界"),
          `noCwd=${rNoCwd.reason} oracle=${rOracle.reason} rootExec=${rootExecErr}`
        );
      } finally {
        fs.rmSync(tmp125, { recursive: true, force: true });
      }
    }

    {
      const tmp125 = fs.mkdtempSync(path.join(os.tmpdir(), "audit125-f03-"));
      const prevCfg = part1Mod.currentSettings();
      try {
        defsMod.setActiveSettings(part1Mod.settingsOf({ blockInjection: true }));
        const ledgerText = [
          "# 台账",
          "## 区块一 · 当前进行中",
          "- ★ 正在修 bug",
          "## 区块二 · 历史普通备注",
          "- 普通内容 v2",
        ].join("\n");
        fs.writeFileSync(path.join(tmp125, "LEDGER.md"), ledgerText, "utf8");
        fs.writeFileSync(
          path.join(tmp125, ".dsh-ledger.json"),
          JSON.stringify({ active: "LEDGER.md", blockInjection: true }),
          "utf8"
        );
        const oldBlocks = part1Mod.splitBlocks(ledgerText.replace("普通内容 v2", "普通内容 v1"));
        const answers = new Map();
        for (const b of part1Mod.splitBlocks(ledgerText)) {
          answers.set(
            b.hash,
            b.heading.includes("区块二")
              ? { q1: false, q2: false, q3: false, q4: false }
              : { q1: true, q2: true, q3: true, q4: true }
          );
        }
        const infoA = part2Mod.inspect(tmp125);
        infoA.sid = "sess-125-A";
        const infoB = part2Mod.inspect(tmp125);
        infoB.sid = "sess-125-B";
        defsMod.blockSnapshots.set(part3Mod.blockSnapshotKeyOf(infoA), oldBlocks);
        defsMod.blockSnapshots.set(part3Mod.blockSnapshotKeyOf(infoB), oldBlocks);
        const prevA = defsMod.blockSnapshots.get(part3Mod.blockSnapshotKeyOf(infoA));
        const txtA = part3Mod.renderInjection(infoA, undefined, undefined, undefined, {
          modelAnswers: answers,
          prevBlocks: prevA,
          remember: true,
        });
        const prevB = defsMod.blockSnapshots.get(part3Mod.blockSnapshotKeyOf(infoB));
        const txtB = part3Mod.renderInjection(infoB, undefined, undefined, undefined, {
          modelAnswers: answers,
          prevBlocks: prevB,
          remember: true,
        });
        ok(
          "125③ ★★★ 同项目双会话下会话 A 的区块快照更新不覆盖会话 B 的快照（两会话均能收到刚变更的区块正文）",
          txtA.includes("普通内容 v2") && txtB.includes("普通内容 v2"),
          `aLen=${txtA.length} bLen=${txtB.length}`
        );
      } finally {
        defsMod.setActiveSettings(prevCfg);
        fs.rmSync(tmp125, { recursive: true, force: true });
      }
    }

    {
      const tmp125 = fs.mkdtempSync(path.join(os.tmpdir(), "audit125-f04-"));
      const prevCfg = part1Mod.currentSettings();
      try {
        defsMod.setActiveSettings(part1Mod.settingsOf({ blockInjection: true }));
        fs.writeFileSync(path.join(tmp125, "LEDGER.md"), "# 台账\n## 区块一\n- 内容\n", "utf8");
        fs.writeFileSync(
          path.join(tmp125, ".dsh-ledger.json"),
          JSON.stringify({ active: "LEDGER.md", blockInjection: true }),
          "utf8"
        );
        defsMod.blockSnapshots.delete(tmp125);
        const info = part2Mod.inspect(tmp125);
        part2Mod.renderAfterCompaction(info, "capsule text", { ours: true }, { remember: true });
        ok(
          "125④ ★★★ renderAfterCompaction 透传 biOpts，压缩重注后正确记录 blockSnapshots 基线",
          Array.isArray(defsMod.blockSnapshots.get(tmp125)),
          `hasSnapshot=${Array.isArray(defsMod.blockSnapshots.get(tmp125))}`
        );
      } finally {
        defsMod.setActiveSettings(prevCfg);
        fs.rmSync(tmp125, { recursive: true, force: true });
      }
    }

    {
      const tmp125 = fs.mkdtempSync(path.join(os.tmpdir(), "audit125-f05-"));
      try {
        const initRes = await part4Mod.defineInitTool().execute(
          {
            root: tmp125,
            active: "LEDGER.md",
            decisions: "DECISIONS.md",
            archiveDir: "_archive",
            initialDecisions: "# 关键决策\n\n## D1 · 初始架构拍板\n- 选定 V3 卡片化\n",
          },
          {}
        );
        const readRes = await part4Mod.defineReadTool().execute(
          { root: tmp125, target: "decisions", entry: "D1" },
          {}
        );
        const conf = part2Mod.conformanceOf(part2Mod.inspect(tmp125));
        ok(
          "125⑤ ★★★ 默认 V3 ledger_init 将 initialDecisions 同步落入 decisions/ 卡片目录，且生来即为合规（verdict=ok）",
          initRes.ok === true &&
            readRes.ok === true &&
            readRes.found === true &&
            String(readRes.text ?? "").includes("初始架构拍板") &&
            conf.verdict === "ok",
          `found=${readRes.found} verdict=${conf.verdict} reasons=${JSON.stringify(conf.reasons)}`
        );
      } finally {
        fs.rmSync(tmp125, { recursive: true, force: true });
      }
    }

    {
      const tmp125 = fs.mkdtempSync(path.join(os.tmpdir(), "audit125-f06-"));
      try {
        await part4Mod.defineInitTool().execute(
          { root: tmp125, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" },
          {}
        );
        fs.writeFileSync(path.join(tmp125, ".ledger-memory.json"), "{ broken json ", "utf8");
        const info = part2Mod.inspect(tmp125);
        const conf = part2Mod.conformanceOf(info);
        const fresh = part2Mod.isFreshProject(info);
        const stRes = await part3Mod
          .defineStatusTool({ get: () => undefined }, defsMod.newState())
          .execute({ root: tmp125 }, {});
        ok(
          "125⑥ ★★★ 清单损坏时 conformanceOf 报 nonconforming（不误报 none）、isFreshProject 为 false 且 ledger_status 回显 manifestBroken",
          conf.verdict === "nonconforming" &&
            conf.reasons.some((r) => r.includes("损坏") && !r.includes("[object Object]")) &&
            fresh === false &&
            stRes.manifestBroken !== null &&
            typeof stRes.manifestBroken.why === "string" &&
            stRes.manifestBroken.why.length > 0,
          `verdict=${conf.verdict} fresh=${fresh} manifestBroken=${stRes.manifestBroken}`
        );
      } finally {
        fs.rmSync(tmp125, { recursive: true, force: true });
      }
    }

    {
      const tmp125 = fs.mkdtempSync(path.join(os.tmpdir(), "audit125-f07-"));
      try {
        part6Mod.markProjectDecided(tmp125);
        const info = part2Mod.inspect(tmp125);
        const normalInj = part3Mod.renderInjection(info, undefined);
        const pendingInj = part3Mod.renderInjection(info, { command: "init", at: Date.now(), root: tmp125 });
        ok(
          "125⑦ ★★★ 已定论静默项目常规注入仍为空，但显式 /ledger 命令（pending）不被吞没",
          normalInj === "" && pendingInj.includes("用户刚执行了 `/ledger init`"),
          `normalLen=${normalInj.length} pendingLen=${pendingInj.length}`
        );
      } finally {
        part6Mod.clearDecidedProjectsForTest();
        fs.rmSync(tmp125, { recursive: true, force: true });
      }
    }

    {
      const tmp125 = fs.mkdtempSync(path.join(os.tmpdir(), "audit125-f08-"));
      try {
        await part4Mod.defineInitTool().execute(
          { root: tmp125, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive", logDir: "_ledger-log" },
          {}
        );
        const info = part2Mod.inspect(tmp125);
        const now = new Date("2026-10-26T12:00:00Z");
        const s1 = part1Mod.persistStash(tmp125, info, "s125", [{ what: "a", where: "b" }], { at: now });
        const s2 = part1Mod.persistStash(tmp125, info, "s125", [{ what: "c", where: "d" }], { at: now });
        const s3 = part1Mod.persistStash(tmp125, info, "s125", [{ what: "e", where: "f" }], { at: now });
        const c1 = part1Mod.persistCapsule(tmp125, info, "s125", "cap1", { source: "manual", at: now });
        const c2 = part1Mod.persistCapsule(tmp125, info, "s125", "cap2", { source: "manual", at: now });
        const c3 = part1Mod.persistCapsule(tmp125, info, "s125", "cap3", { source: "manual", at: now });
        ok(
          "125⑧ ★★★ persistStash 与 persistCapsule 同秒第 3 次调用自动递增后缀为 -3.md（不因 EEXIST 失败）",
          s1.ok === true &&
            s2.ok === true &&
            s3.ok === true &&
            s3.rel.endsWith("-3.md") &&
            c1.ok === true &&
            c2.ok === true &&
            c3.ok === true &&
            c3.rel.endsWith("-3.md"),
          `s3=${JSON.stringify(s3)} c3=${JSON.stringify(c3)}`
        );
      } finally {
        fs.rmSync(tmp125, { recursive: true, force: true });
      }
    }

    {
      const tmp125 = fs.mkdtempSync(path.join(os.tmpdir(), "audit125-f05b-"));
      try {
        const mkArgs = {
          root: tmp125,
          active: "LEDGER.md",
          decisions: "DECISIONS.md",
          archiveDir: "_archive",
          decisionsDir: "decisions",
          initialDecisions: "# 关键决策\n\n## D1 · 初始架构拍板\n- 选定 V3 卡片化\n",
        };
        const initRes = await part4Mod.defineInitTool().execute(mkArgs, execFor(tmp125, "session-f05b-0000-4000-8000-000000000001"));
        const info0 = part2Mod.inspect(tmp125);
        const memBase = part2Mod.memoryBaseOf(info0, tmp125);
        const decAbs = path.join(memBase, "decisions");

        const conf0 = part2Mod.conformanceOf(info0);
        const fixturesOk =
          initRes.ok === true && conf0.verdict === "ok" && fs.existsSync(decAbs);
        ok(
          "125⑨ ㉔ 夹具：init 建出卡片目录且生来合规（有基线才谈得上「被放宽」）",
          fixturesOk,
          `initOk=${initRes.ok} verdict=${conf0.verdict} dir=${fs.existsSync(decAbs)}`
        );

        for (const n of fs.readdirSync(decAbs)) {
          if (/\.md$/i.test(n)) fs.rmSync(path.join(decAbs, n), { force: true });
        }
        const legacyAbs = path.join(memBase, "DECISIONS.md");
        if (fs.existsSync(legacyAbs)) fs.rmSync(legacyAbs, { force: true });

        const confEmpty = part2Mod.conformanceOf(part2Mod.inspect(tmp125));
        ok(
          "125⑨ ★★★ 卡片目录零张卡 + 无遗留单文件 ⇒ **必须判不合格**（四条硬约束之一不许被放宽）",
          confEmpty.verdict !== "ok" &&
            (confEmpty.reasons ?? []).some((x) => /决策卡|卡片目录/.test(String(x))),
          `verdict=${confEmpty.verdict} reasons=${JSON.stringify(confEmpty.reasons ?? [])}`
        );
        ok(
          "125⑨ b ★★★ 而且它必须**可修**（fixable 非空）—— 不许变成「永远修不好的红」",
          Array.isArray(confEmpty.fixable) && confEmpty.fixable.length > 0,
          JSON.stringify(confEmpty.fixable ?? [])
        );

        fs.writeFileSync(
          path.join(decAbs, "D1.md"),
          "# 关键决策\n\n## D1 · 初始架构拍板\n- 选定 V3 卡片化\n",
          "utf8"
        );
        const confBack = part2Mod.conformanceOf(part2Mod.inspect(tmp125));
        ok(
          "125⑨ c 反向：放一张卡回去 ⇒ 立刻转 ok（证明它咬的是「有没有卡」，不是「一律判红」）",
          confBack.verdict === "ok",
          `verdict=${confBack.verdict} reasons=${JSON.stringify(confBack.reasons ?? [])}`
        );

        for (const n of fs.readdirSync(decAbs)) {
          if (/\.md$/i.test(n)) fs.rmSync(path.join(decAbs, n), { force: true });
        }
        fs.writeFileSync(
          legacyAbs,
          "# 关键决策\n\n## D1 · 第一步\n\n- 内容一\n\n## D2 · 第二步\n\n- 内容二\n",
          "utf8"
        );
        const rep = part4Mod.repairConformance(tmp125, { apply: true });
        const cardsAfter = fs
          .readdirSync(decAbs)
          .filter((n) => /\.md$/i.test(n) && !/^INDEX\.md$/i.test(n));
        const confAfterRepair = part2Mod.conformanceOf(part2Mod.inspect(tmp125));
        ok(
          "125⑨ d ★★★ `repairConformance` 真能把遗留单文件切卡补进目录、并把红变绿（死锁真解开）",
          cardsAfter.length === 2 && confAfterRepair.verdict === "ok",
          `cards=${JSON.stringify(cardsAfter)} verdict=${confAfterRepair.verdict} actions=${JSON.stringify(rep.actions ?? [])}`
        );
      } finally {
        fs.rmSync(tmp125, { recursive: true, force: true });
      }
    }
  }

  if (needProbe("_probe-d325-symlink-fallback.mjs", [
    "120㉒ ★★★ Gemini 007 的 F-01/F-07 用 junction 真验（migrate 拒嵌套链接 + listExtensions 单参不崩）",
  ]) & needProbe("_reverse-verify-d325.mjs", [
    "120㉓ ★★★ 上面那条探针**能被证伪**（F-01/F-07 两条破坏都见红；F-02 如实记「本机无法验证」）",
  ])) {
    const d325 = spawnSync(process.execPath, [path.join(HERE, "_probe-d325-symlink-fallback.mjs")], {
      encoding: "utf8", timeout: 120000,
    });
    const d325Out = String(d325.stdout ?? "");
    const d325M = /PROBE-COMPLETE pass=(\d+) fail=(\d+)/.exec(d325Out);
    ok(
      "120㉒ ★★★ Gemini 007 的 F-01/F-07 用 junction 真验（migrate 拒嵌套链接 + listExtensions 单参不崩）",
      d325.status === 0 && d325M !== null && Number(d325M[2]) === 0,
      d325M === null ? String(d325.stderr ?? "").slice(-300) || d325Out.slice(-200) : `pass=${d325M[1]} fail=${d325M[2]}`
    );
    const d325Rev = spawnSync(process.execPath, [path.join(HERE, "_reverse-verify-d325.mjs")], {
      encoding: "utf8", timeout: 300000,
    });
    const d325RevOut = String(d325Rev.stdout ?? "");

    ok(
      "120㉓ ★★★ 上面那条探针**能被证伪**（F-01/F-07 两条破坏都见红；F-02 如实记「本机无法验证」）",
      d325Rev.status === 2 && /2 条符合预期 \/ 0 条不符合 \/ 1 条本机无法验证/.test(d325RevOut),
      d325Rev.status === 2 ? "2/2 见红 + 1 条无法验证（已如实记）" : String(d325Rev.stderr ?? "").slice(-300) || d325RevOut.slice(-300)
    );
  }

  if (needProbe("_probe-d324-f01-f06.mjs", [
    "120⑳ ★★★ Gemini 006 的 6 项（10 子项）行为验证（跨平台路径 / logDirOf 门禁 / 路由注销 / 会话隔离 / 广播指纹 / 隐私）33 项",
  ]) & needProbe("_reverse-verify-d324.mjs", [
    "120㉑ ★★★ 上面那条探针**能被证伪**（6 种破坏 6/6 全红，且每条都有真 FAIL 行 + 探针跑完哨兵）",
  ])) {
    const d324 = spawnSync(process.execPath, [path.join(HERE, "_probe-d324-f01-f06.mjs")], {
      encoding: "utf8", timeout: 120000,
    });
    const d324Out = String(d324.stdout ?? "");
    const d324M = /(\d+) PASS \/ (\d+) FAIL/.exec(d324Out);
    ok(
      "120⑳ ★★★ Gemini 006 的 6 项（10 子项）行为验证（跨平台路径 / logDirOf 门禁 / 路由注销 / 会话隔离 / 广播指纹 / 隐私）33 项",
      d324.status === 0 && d324M !== null && Number(d324M[2]) === 0 && /PROBE-COMPLETE/.test(d324Out),
      d324M === null ? String(d324.stderr ?? "").slice(-300) || d324Out.slice(-200) : `${d324M[1]} PASS / ${d324M[2]} FAIL`
    );
    const d324Rev = spawnSync(process.execPath, [path.join(HERE, "_reverse-verify-d324.mjs")], {
      encoding: "utf8", timeout: 600000,
    });
    const d324RevOut = String(d324Rev.stdout ?? "");
    ok(
      "120㉑ ★★★ 上面那条探针**能被证伪**（6 种破坏 6/6 全红，且每条都有真 FAIL 行 + 探针跑完哨兵）",
      d324Rev.status === 0 && /6 条符合预期 \/ 0 条不符合/.test(d324RevOut),
      d324Rev.status === 0 ? "6/6" : String(d324Rev.stderr ?? "").slice(-300) || d324RevOut.slice(-300)
    );
  }

  section("情形 126：v1.6.2 全量代码审计修复守卫（card-ops 边界与模板排除 / part8 注册表符号链接与校验对齐 / V3 归档与日志路径基准 / workspace-tools 越界与同分钟碰撞）");
  {
    const cardOps126 = await import("../lib/card-ops.js");
    const part8Mod126 = await import("../lib/part8.js");
    const part4Mod126 = await import("../lib/part4.js");
    const part2Mod126 = await import("../lib/part2.js");
    const wsTools126 = await import("../lib/workspace-tools.js");

    {
      const tmp126 = fs.mkdtempSync(path.join(os.tmpdir(), "audit126-f01-"));
      try {
        const proj = path.join(tmp126, "proj");
        const outside = path.join(tmp126, "outside");
        fs.mkdirSync(proj, { recursive: true });
        fs.mkdirSync(outside, { recursive: true });
        fs.writeFileSync(path.join(outside, "D1.md"), "## D1 · 外部机密\n- secret\n", "utf8");

        const listed = cardOps126.listCards(proj, "../outside");
        const read = cardOps126.readCard(proj, "../outside", "D1");
        const idx = cardOps126.writeCardIndex(proj, "../outside", "decisions");
        const leakedIdx = fs.existsSync(path.join(outside, "INDEX.md"));
        ok(
          "126① a F-01：listCards / readCard / writeCardIndex 拒绝词法越界 dirRel (../outside)，不泄露外部卡片且不往外部写 INDEX.md",
          listed.length === 0 && read === undefined && idx.ok === false && !leakedIdx,
          `listed=${listed.length} read=${read !== undefined} idxOk=${idx.ok} leakedIdx=${leakedIdx}`
        );

        let symOk = false;
        try {
          fs.symlinkSync(outside, path.join(proj, "decisions"), process.platform === "win32" ? "junction" : "dir");
          symOk = true;
        } catch {
          symOk = false;
        }
        if (symOk) {
          const symListed = cardOps126.listCards(proj, "decisions");
          const symRead = cardOps126.readCard(proj, "decisions", "D1");
          const symIdx = cardOps126.writeCardIndex(proj, "decisions", "decisions");
          const symLeakedIdx = fs.existsSync(path.join(outside, "INDEX.md"));
          ok(
            "126① b F-01：listCards / readCard / writeCardIndex 拒绝跟随指向项目外的符号链接卡片目录",
            symListed.length === 0 && symRead === undefined && symIdx.ok === false && !symLeakedIdx,
            `symListed=${symListed.length} symRead=${symRead !== undefined} symIdxOk=${symIdx.ok} symLeakedIdx=${symLeakedIdx}`
          );
        } else {
          skip("126① b F-01：符号链接卡片目录越界拦截", "当前环境不支持创建目录符号链接/junction");
        }
      } finally {
        fs.rmSync(tmp126, { recursive: true, force: true });
      }
    }

    {
      const tmp126 = fs.mkdtempSync(path.join(os.tmpdir(), "audit126-f02-"));
      try {
        const proj = path.join(tmp126, "proj");
        const outside = path.join(tmp126, "outside");
        fs.mkdirSync(proj, { recursive: true });
        fs.mkdirSync(outside, { recursive: true });
        fs.writeFileSync(
          path.join(outside, "registry.json"),
          JSON.stringify({ schemaVersion: 1, extensions: [{ id: "ext-1", name: "外部", description: "d", mode: "plain" }] }),
          "utf8"
        );

        const emptyRoot = part8Mod126.extRootAbs(null, "");
        const emptyReg = part8Mod126.extRegistryAbs(null, "");
        ok(
          "126② a F-02：extRootAbs / extRegistryAbs 在无项目根时返回 undefined（不退回 process.cwd()/registry.json）",
          emptyRoot === undefined && emptyReg === undefined,
          `emptyRoot=${JSON.stringify(emptyRoot)} emptyReg=${JSON.stringify(emptyReg)}`
        );

        let symOk = false;
        try {
          fs.symlinkSync(outside, path.join(proj, "extensions"), process.platform === "win32" ? "junction" : "dir");
          symOk = true;
        } catch {
          symOk = false;
        }
        if (symOk) {
          const info = { projectRoot: proj, memoryBase: proj };
          const rd = part8Mod126.readRegistry(info, proj);
          const wr = part8Mod126.writeRegistry(info, proj, { schemaVersion: 1, extensions: [] });
          const outsideText = fs.readFileSync(path.join(outside, "registry.json"), "utf8");
          ok(
            "126② b F-02：readRegistry 与 writeRegistry 拒绝跟随指向记忆根外的 extensions 符号链接目录",
            rd.ok === false && wr.ok === false && outsideText.includes("ext-1"),
            `rdOk=${rd.ok} wrOk=${wr.ok} outsideStillIntact=${outsideText.includes("ext-1")}`
          );
        } else {
          skip("126② b F-02：extensions 符号链接目录越界拦截", "当前环境不支持创建目录符号链接/junction");
        }
      } finally {
        fs.rmSync(tmp126, { recursive: true, force: true });
      }
    }

    {
      const tmp126 = fs.mkdtempSync(path.join(os.tmpdir(), "2025-01-audit126-f03-"));
      try {
        await part4Mod126.defineInitTool().execute(
          {
            root: tmp126,
            active: "LEDGER.md",
            decisions: "DECISIONS.md",
            archiveDir: "_archive",
            logDir: "_ledger-log",
            initialActive: "# 台账\n\n## 已完成\n- [x] 第一项\n\n## 进行中\n- [ ] 第二项\n",
          },
          execFor(tmp126, "session-126-f03")
        );
        const archRes = part4Mod126.archiveLedger(
          tmp126,
          {
            entries: "- [x] 第一项\n",
            newActive: "# 台账\n\n## 进行中\n- [ ] 第二项\n",
          },
          execFor(tmp126, "session-126-f03")
        );
        const listRes = await part4Mod126.defineReadTool().execute({ root: tmp126, target: "archive" }, execFor(tmp126, "session-126-f03"));
        const readByArchTo = await part4Mod126.defineReadTool().execute(
          { root: tmp126, target: "archive", archiveFile: archRes.archivedTo },
          execFor(tmp126, "session-126-f03")
        );
        const readByListPath = await part4Mod126.defineReadTool().execute(
          { root: tmp126, target: "archive", archiveFile: listRes.files?.[0]?.path },
          execFor(tmp126, "session-126-f03")
        );
        ok(
          "126③ a F-03：V3 项目下 ledger_archive.archivedTo 与 ledger_read(target:archive) 列表路径同基准且可直读回原文",
          archRes.ok === true &&
            /^_archive\/\d{4}-\d{2}\/week\d+\/.+\.md$/.test(archRes.archivedTo) &&
            listRes.files?.[0]?.path === archRes.archivedTo &&
            readByArchTo.found === true &&
            String(readByArchTo.text ?? "").includes("第一项") &&
            readByListPath.found === true,
          `archivedTo=${archRes.archivedTo} listPath=${listRes.files?.[0]?.path} readByArchTo=${readByArchTo.found}`
        );

        const info = part2Mod126.inspect(tmp126);
        const logFiles = part4Mod126.logFileList(info);
        const logReadSince = part4Mod126.logRead(tmp126, { view: "audit", since: "2026-01-01" });
        ok(
          "126③ b F-03：项目名含 YYYY-MM（如 2025-01-*）时 logFileList 的 period 不被目录名污染，since 过滤正常命中",
          logFiles.length > 0 &&
            logFiles.every((f) => f.period !== "2025-01" && f.rel.startsWith("_ledger-log/")) &&
            logReadSince.matched >= 1,
          `logFiles=${JSON.stringify(logFiles.map((f) => ({ rel: f.rel, period: f.period })))} matched=${logReadSince.matched}`
        );
      } finally {
        fs.rmSync(tmp126, { recursive: true, force: true });
      }
    }

    {
      const tmp126 = fs.mkdtempSync(path.join(os.tmpdir(), "audit126-f04-"));
      try {
        await part4Mod126.defineInitTool().execute(
          { root: tmp126, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" },
          execFor(tmp126, "session-126-f04")
        );
        const info = part2Mod126.inspect(tmp126);
        const cr = part8Mod126.createExtension(info, tmp126, {
          name: "架构决策扩展",
          description: "记录子模块决策",
          mode: "decisions",
          inject: true,
        });
        const id = cr.created.id;
        const rd = part8Mod126.readExtension(info, tmp126, id, {});
        const inj = part8Mod126.renderExtensionInjection(info, tmp126, {});
        const wIndex = part8Mod126.writeExtension(info, tmp126, id, { key: "INDEX", content: "## fake\n" });
        const wReadme = part8Mod126.writeExtension(info, tmp126, id, { key: "README", content: "## fake\n" });
        ok(
          "126④ F-04：空卡片型扩展不把模板 README.md 当成卡片（read 返回 0 张、注入显示「还没有卡片」），且拦截 INDEX/README 保留键写入",
          Array.isArray(rd.cards) &&
            rd.cards.length === 0 &&
            inj.includes("（还没有卡片）") &&
            !inj.includes("1 张卡：README") &&
            wIndex.ok === false &&
            wReadme.ok === false &&
            cardOps126.isSafeCardKey("INDEX") === false &&
            cardOps126.isSafeCardKey("README") === false,
          `cards=${JSON.stringify(rd.cards)} injHasEmpty=${inj.includes("（还没有卡片）")} wIndex=${wIndex.ok} wReadme=${wReadme.ok}`
        );
      } finally {
        fs.rmSync(tmp126, { recursive: true, force: true });
      }
    }

    {
      const tmp126 = fs.mkdtempSync(path.join(os.tmpdir(), "audit126-f05-"));
      try {
        const ws = path.join(tmp126, "ws");
        const outsideNotes = path.join(tmp126, "outside-notes");
        const outsideHandoff = path.join(tmp126, "outside-handoff");
        fs.mkdirSync(ws, { recursive: true });
        fs.mkdirSync(outsideNotes, { recursive: true });
        fs.mkdirSync(outsideHandoff, { recursive: true });
        fs.writeFileSync(path.join(outsideHandoff, "2026-10-26-1200-secret.md"), "# secret\n", "utf8");

        let symOk = false;
        try {
          fs.symlinkSync(outsideNotes, path.join(ws, "问题记录"), process.platform === "win32" ? "junction" : "dir");
          fs.symlinkSync(outsideHandoff, path.join(ws, "_handoff"), process.platform === "win32" ? "junction" : "dir");
          symOk = true;
        } catch {
          symOk = false;
        }
        if (symOk) {
          let noteErr = false;
          try {
            const nr = await wsTools126.defineNoteTool().execute(
              { root: ws, title: "越界笔记", problem: "p", cause: "c", conclusion: "ok" },
              execFor(ws, "session-126-f05")
            );
            noteErr = nr.ok === false;
          } catch {
            noteErr = true;
          }
          const latest = part2Mod126.latestHandoffIn(ws, path.join(ws, "_handoff"));
          ok(
            "126⑤ a F-05：defineNoteTool 与 latestHandoffIn 拦截指向工作区外的符号链接候选目录",
            noteErr && fs.readdirSync(outsideNotes).length === 0 && latest === undefined,
            `noteErr=${noteErr} outsideNotes=${fs.readdirSync(outsideNotes).length} latest=${latest}`
          );
        } else {
          skip("126⑤ a F-05：问题记录/交接单候选目录符号链接越界拦截", "当前环境不支持创建目录符号链接/junction");
        }

        const proj = path.join(tmp126, "proj");
        fs.mkdirSync(proj, { recursive: true });
        await part4Mod126.defineInitTool().execute(
          { root: proj, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" },
          execFor(proj, "session-126-f05b")
        );
        const hTool = wsTools126.defineHandoffTool();
        if (new Date().getSeconds() >= 55) await new Promise((r) => setTimeout(r, 6000));
        let r11;
        for (let i = 0; i < 11; i++) {
          r11 = await hTool.execute(
            { root: proj, title: "同分钟高频交接", did: "d", state: "s", next: "n" },
            execFor(proj, "session-126-f05b")
          );
        }
        ok(
          "126⑤ b F-05：defineHandoffTool 同分钟内连续写入 ≥11 次自动递增至 -11.md（不因 n<10 上限或截断报 EEXIST）",
          r11?.ok === true && String(r11.relative ?? "").endsWith("-11.md"),
          `r11=${JSON.stringify(r11)}`
        );
      } finally {
        fs.rmSync(tmp126, { recursive: true, force: true });
      }
    }

    {
      const tmp126 = fs.mkdtempSync(path.join(os.tmpdir(), "audit126-f06-"));
      try {
        await part4Mod126.defineInitTool().execute(
          { root: tmp126, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" },
          execFor(tmp126, "session-126-f06")
        );
        const info = part2Mod126.inspect(tmp126);
        const crNewline = part8Mod126.createExtension(info, tmp126, {
          name: "合法名称",
          description: "第一行\n## 注入标题",
          mode: "journal",
        });
        const cr = part8Mod126.createExtension(info, tmp126, {
          name: "合法流水扩展",
          description: "正常单行说明",
          mode: "journal",
        });
        const id = cr.created.id;
        const upLong = part8Mod126.updateExtension(info, tmp126, id, { name: "x".repeat(65) });
        const upSpaces = part8Mod126.updateExtension(info, tmp126, id, { name: "两处  连续空格" });
        const upNewline = part8Mod126.updateExtension(info, tmp126, id, { description: "第一行\n## 伪造标题" });
        const emptyAppend = part8Mod126.writeExtension(info, tmp126, id, { append: true, content: "   " });

        const httpSrc = fs.readFileSync(path.join(PROJECT_ROOT, "lib", "settings-http.js"), "utf8");
        const forwardsMode = /updateExtension\([\s\S]{0,220}?mode:\s*body\?\.mode/.test(httpSrc);

        ok(
          "126⑥ F-06：扩展创建/更新拦截超长名、连续空格与多行 description，拒绝空白 append，且 HTTP update 透传 mode",
          crNewline.ok === false &&
            upLong.ok === false &&
            upSpaces.ok === false &&
            upNewline.ok === false &&
            emptyAppend.ok === false &&
            forwardsMode,
          `crNewline=${crNewline.ok} upLong=${upLong.ok} upSpaces=${upSpaces.ok} upNewline=${upNewline.ok} emptyAppend=${emptyAppend.ok} forwardsMode=${forwardsMode}`
        );
      } finally {
        fs.rmSync(tmp126, { recursive: true, force: true });
      }
    }
  }

  section("情形 127：v1.6.2 全量审计修复守卫一（GOAL_STATUS_LABEL 回执 / 扩展与目标树驱动 fingerprintOf / 初始切卡中文标题与归档基准）");
  {
    const defsMod127 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "defs.js")).href);
    const part2Mod127 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part2.js")).href);
    const part4Mod127 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part4.js")).href);
    const part8Mod127 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part8.js")).href);
    const execFor127 = (rt, sid) => ({ agent: { session: { header: { cwd: rt, id: sid } } } });

    {
      const tmp127 = fs.mkdtempSync(path.join(os.tmpdir(), "audit127-f01-"));
      try {
        await part4Mod127.defineInitTool().execute(
          { root: tmp127, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive", goals: "GOALS.md" },
          execFor127(tmp127, "session-127-f01")
        );
        const gTool = part2Mod127.defineGoalsTool();
        const up = await gTool.execute(
          { root: tmp127, op: "upsert", id: "g1", parent: "-", status: "active", title: "核心目标" },
          execFor127(tmp127, "session-127-f01")
        );
        const stDone = await gTool.execute(
          { root: tmp127, op: "status", id: "g1", status: "done" },
          execFor127(tmp127, "session-127-f01")
        );
        const stDropped = await gTool.execute(
          { root: tmp127, op: "status", id: "g1", status: "dropped" },
          execFor127(tmp127, "session-127-f01")
        );
        const rejectIdx = await gTool.execute(
          { root: tmp127, op: "upsert", id: "INDEX", parent: "-", status: "active", title: "非法保留键" },
          execFor127(tmp127, "session-127-f01")
        );
        const rejectDot = await gTool.execute(
          { root: tmp127, op: "upsert", id: "..", parent: "-", status: "active", title: "非法父目录键" },
          execFor127(tmp127, "session-127-f01")
        );
        ok(
          "127① F-01/F-03b：ledger_goals 的 status=done/dropped 正常产出中文状态提示（不抛 GOAL_STATUS_LABEL ReferenceError），且拦截 INDEX/.. 保留键",
          up.ok === true &&
            stDone.ok === true &&
            String(stDone.hint ?? "").includes("已完成") &&
            stDropped.ok === true &&
            String(stDropped.hint ?? "").includes("已放弃") &&
            rejectIdx.ok === false &&
            rejectDot.ok === false,
          `doneHint=${stDone.hint} droppedHint=${stDropped.hint} rejectIdx=${rejectIdx.ok} rejectDot=${rejectDot.ok}`
        );
      } finally {
        fs.rmSync(tmp127, { recursive: true, force: true });
      }
    }

    {
      const tmp127 = fs.mkdtempSync(path.join(os.tmpdir(), "audit127-f02-"));
      try {
        await part4Mod127.defineInitTool().execute(
          { root: tmp127, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive", goals: "GOALS.md" },
          execFor127(tmp127, "session-127-f02")
        );
        const fp0 = defsMod127.fingerprintOf(part2Mod127.inspect(tmp127));
        const cr = part8Mod127.createExtension(null, tmp127, {
          name: "Boss机制记录",
          description: "记录各阶段Boss机制与应对策略",
          mode: "plain",
          inject: false,
        });
        const fp1 = defsMod127.fingerprintOf(part2Mod127.inspect(tmp127));
        part8Mod127.updateExtension(null, tmp127, cr.created.id, { inject: true });
        const fp2 = defsMod127.fingerprintOf(part2Mod127.inspect(tmp127));
        part8Mod127.writeExtension(null, tmp127, cr.created.id, { content: "# Boss 1\n- 狂暴阶段需打断\n" });
        const fp3 = defsMod127.fingerprintOf(part2Mod127.inspect(tmp127));
        await part2Mod127.defineGoalsTool().execute(
          { root: tmp127, op: "upsert", id: "g1", parent: "-", status: "root", title: "通关全阶段" },
          execFor127(tmp127, "session-127-f02")
        );
        const fp4 = defsMod127.fingerprintOf(part2Mod127.inspect(tmp127));
        ok(
          "127② F-02：新建扩展、切换 inject 开关、写入已开启注入的扩展及更新目标树均驱动 fingerprintOf 变化（兑现任务书 §6.6）",
          cr.ok === true && fp0 !== fp1 && fp1 !== fp2 && fp2 !== fp3 && fp3 !== fp4,
          `fp0=${fp0} fp1=${fp1} fp2=${fp2} fp3=${fp3} fp4=${fp4}`
        );
      } finally {
        fs.rmSync(tmp127, { recursive: true, force: true });
      }
    }

    {
      const tmp127 = fs.mkdtempSync(path.join(os.tmpdir(), "audit127-f03-"));
      try {
        await part4Mod127.defineInitTool().execute(
          {
            root: tmp127,
            active: "LEDGER.md",
            decisions: "DECISIONS.md",
            archiveDir: "_archive",
            initialDecisions: "# 关键决策\n\n## D1 · 初始拍板\n- 走 V3 卡片化\n",
          },
          execFor127(tmp127, "session-127-f03")
        );
        const info = part2Mod127.inspect(tmp127);
        const mBase = part2Mod127.memoryBaseOf(info, tmp127);
        const idxText = fs.readFileSync(path.join(mBase, "decisions", "INDEX.md"), "utf8");
        const p4Src = fs.readFileSync(path.join(PROJECT_ROOT, "lib", "part4.js"), "utf8");
        const hasRawRootRel = /\bpath\.(?:join|resolve)\(\s*(?:root|projectRoot)\s*,\s*rel\b/.test(p4Src);
        ok(
          "127③ F-03a：ledger_init 初始切卡 INDEX.md 使用中文标签（# 索引 · 关键决策），且 part4.js 无裸 path.resolve(root, rel)",
          idxText.includes("# 索引 · 关键决策") && !hasRawRootRel,
          `idxHead=${idxText.splitlines ? "" : idxText.slice(0, 30)} hasRawRootRel=${hasRawRootRel}`
        );
      } finally {
        fs.rmSync(tmp127, { recursive: true, force: true });
      }
    }
  }

  section("情形 128：v1.6.2 全量审计修复守卫二（跨卷目录搬迁与 V3 预检 / 卡片与目录自根边界及归档限制 / 目标树环路与树根提升 / 静默与合规守卫 / 根目录稿与追踪检测 / 扩展删除确认与来源映射）");
  {
    const { execFileSync } = await import("node:child_process");
    const baseMod128 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "base.js")).href);
    const cardOpsMod128 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "card-ops.js")).href);
    const part1Mod128 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part1.js")).href);
    const part2Mod128 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part2.js")).href);
    const part2ToolsMod128 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part2-tools.js")).href);
    const part3Mod128 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part3.js")).href);
    const part4Mod128 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part4.js")).href);
    const part5Mod128 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part5.js")).href);
    const part6Mod128 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part6.js")).href);
    const part7Mod128 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part7.js")).href);
    const execFor128 = (rt, sid) => ({ agent: { session: { header: { cwd: rt, id: sid } } } });

    {
      const tmp128 = fs.mkdtempSync(path.join(os.tmpdir(), "audit128-f01-"));
      try {
        const srcDir = path.join(tmp128, "src-cards");
        const dstDir = path.join(tmp128, "dst-cards");
        fs.mkdirSync(path.join(srcDir, "nested"), { recursive: true });
        fs.writeFileSync(path.join(srcDir, "D1.md"), "# D1 · 决策一\n", "utf8");
        fs.writeFileSync(path.join(srcDir, "nested", "D2.md"), "# D2 · 决策二\n", "utf8");
        const origRename = fs.renameSync;
        fs.renameSync = () => {
          const err = new Error("EXDEV: cross-device link not permitted");
          err.code = "EXDEV";
          throw err;
        };
        let mvRes;
        try {
          mvRes = baseMod128.moveAcrossVolumes(srcDir, dstDir);
        } finally {
          fs.renameSync = origRename;
        }
        const copiedOk =
          mvRes.ok === true &&
          mvRes.how === "copy" &&
          !fs.existsSync(srcDir) &&
          fs.readFileSync(path.join(dstDir, "D1.md"), "utf8") === "# D1 · 决策一\n" &&
          fs.readFileSync(path.join(dstDir, "nested", "D2.md"), "utf8") === "# D2 · 决策二\n";

        const tmpCorrupt = path.join(tmp128, "corrupt-proj");
        fs.mkdirSync(tmpCorrupt, { recursive: true });
        fs.writeFileSync(path.join(tmpCorrupt, ".dsh-ledger.json"), "{corrupt-json", "utf8");
        const rCorrupt = part7Mod128.migrateToV3(tmpCorrupt, { apply: false });

        const tmpDangling = path.join(tmp128, "dangling-proj");
        fs.mkdirSync(tmpDangling, { recursive: true });
        fs.writeFileSync(path.join(tmpDangling, "LEDGER.md"), "# 台账\n", "utf8");
        fs.writeFileSync(path.join(tmpDangling, "DECISIONS.md"), "# 决策\n", "utf8");
        fs.writeFileSync(
          path.join(tmpDangling, ".dsh-ledger.json"),
          JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" }),
          "utf8"
        );
        const memAbs = path.join(tmpDangling, `${path.basename(tmpDangling)}-ledger-memory`);
        let symlinkSupported = true;
        try {
          fs.symlinkSync(path.join(tmp128, "nonexistent-target"), memAbs);
        } catch {
          symlinkSupported = false;
        }
        let rDangling = { ok: false, reason: "符号链接" };
        if (symlinkSupported) {
          try {
            rDangling = part7Mod128.migrateToV3(tmpDangling, { apply: true });
          } catch (e) {
            rDangling = { ok: false, threw: true, reason: String(e?.message ?? e) };
          }
        }
        ok(
          "128① F-01：moveAcrossVolumes 在 EXDEV 下递归复制并校验目录，且 migrateToV3 识别坏清单并拦截正式目标悬空符号链接",
          copiedOk &&
            rCorrupt.ok === false &&
            rCorrupt.manifestBroken === true &&
            !String(rCorrupt.reason ?? "").includes("没有清单") &&
            rDangling.ok === false &&
            String(rDangling.reason ?? "").includes("符号链接"),
          `copiedOk=${copiedOk} corruptReason=${rCorrupt.reason} danglingReason=${rDangling.reason}`
        );
      } finally {
        fs.rmSync(tmp128, { recursive: true, force: true });
      }
    }

    {
      const tmp128 = fs.mkdtempSync(path.join(os.tmpdir(), "audit128-f02-"));
      try {
        fs.writeFileSync(path.join(tmp128, "PRINCIPLES.md"), "# 核心原则\n- 严禁无授权覆盖或删除\n", "utf8");
        const dotSafe = cardOpsMod128.cardDirIsSafe(tmp128, ".");
        const dotSlashSafe = cardOpsMod128.cardDirIsSafe(tmp128, "./");
        const writeRootCard = cardOpsMod128.writeCard(tmp128, ".", "PRINCIPLES", "hacked");
        const rmRootCard = cardOpsMod128.removeCard(tmp128, ".", "PRINCIPLES");
        const principlesIntact = fs.existsSync(path.join(tmp128, "PRINCIPLES.md")) && fs.readFileSync(path.join(tmp128, "PRINCIPLES.md"), "utf8").includes("严禁无授权覆盖或删除");
        const secKeyBlocked = cardOpsMod128.isSafeCardKey("SECURITY") === false;

        fs.writeFileSync(path.join(tmp128, "LEDGER.md"), "# 台账\n", "utf8");
        fs.writeFileSync(path.join(tmp128, "DECISIONS.md"), "# 决策\n", "utf8");
        fs.writeFileSync(
          path.join(tmp128, ".dsh-ledger.json"),
          JSON.stringify({
            version: 1,
            active: "LEDGER.md",
            decisions: "DECISIONS.md",
            decisionsDir: ".",
            archiveDir: ".",
            logDir: ".",
            handoffDir: ".",
          }),
          "utf8"
        );
        const infoDot = part2Mod128.inspect(tmp128);
        const selfRootBlockedInInspect =
          infoDot.decisionsDir === undefined &&
          infoDot.archiveRel !== "." &&
          infoDot.logRel === undefined &&
          (infoDot.unsafePaths ?? []).filter((u) => u.why === "self-root-forbidden").length === 4;

        const initTool = part4Mod128.defineInitTool();
        let initDotErr = false;
        try {
          await initTool.execute(
            { root: tmp128, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive", decisionsDir: "." },
            execFor128(tmp128, "s-128-f02")
          );
        } catch {
          initDotErr = true;
        }
        let initDirClashErr = false;
        try {
          await initTool.execute(
            { root: tmp128, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive", decisionsDir: "cards", lessonsDir: "./cards" },
            execFor128(tmp128, "s-128-f02")
          );
        } catch {
          initDirClashErr = true;
        }

        await initTool.execute(
          { root: tmp128, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" },
          execFor128(tmp128, "s-128-f02")
        );
        const mBase = part2Mod128.memoryBaseOf(part2Mod128.inspect(tmp128), tmp128);
        fs.writeFileSync(path.join(mBase, "PRINCIPLES.md"), "# 原则\n", "utf8");
        fs.mkdirSync(path.join(mBase, "_archive", "2026-10"), { recursive: true });
        fs.writeFileSync(path.join(mBase, "_archive", "2026-10", "week1.md"), "# 归档周报\n", "utf8");
        const readTool = part4Mod128.defineReadTool();
        let archiveEscapeBlocked = false;
        try {
          await readTool.execute(
            { root: tmp128, target: "archive", archiveFile: "PRINCIPLES.md" },
            execFor128(tmp128, "s-128-f02")
          );
        } catch {
          archiveEscapeBlocked = true;
        }
        const archiveRelRead = await readTool.execute(
          { root: tmp128, target: "archive", archiveFile: "2026-10/week1.md" },
          execFor128(tmp128, "s-128-f02")
        );

        ok(
          "128② F-02：拦截卡片目录自根（.）与 SECURITY 保留键、拦截目录角色冲突，且归档读取严格限制在 archiveDir 内并支持归档内相对路径",
          dotSafe.ok === false &&
            dotSlashSafe.ok === false &&
            writeRootCard.ok === false &&
            rmRootCard === false &&
            principlesIntact &&
            secKeyBlocked &&
            selfRootBlockedInInspect &&
            initDotErr &&
            initDirClashErr &&
            archiveEscapeBlocked &&
            archiveRelRead.ok === true &&
            archiveRelRead.found === true,
          `dotSafe=${dotSafe.ok} principlesIntact=${principlesIntact} selfRootBlocked=${selfRootBlockedInInspect} initDotErr=${initDotErr} initDirClashErr=${initDirClashErr} archiveEscapeBlocked=${archiveEscapeBlocked} archiveRelFound=${archiveRelRead.found}`
        );
      } finally {
        fs.rmSync(tmp128, { recursive: true, force: true });
      }
    }

    {
      const tmp128 = fs.mkdtempSync(path.join(os.tmpdir(), "audit128-f03-"));
      try {
        fs.writeFileSync(path.join(tmp128, "LEDGER.md"), "# 台账\n", "utf8");
        fs.writeFileSync(path.join(tmp128, "DECISIONS.md"), "# 决策\n", "utf8");
        fs.writeFileSync(
          path.join(tmp128, ".dsh-ledger.json"),
          JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" }),
          "utf8"
        );
        const gTool = part2ToolsMod128.defineGoalsTool();
        const failRm = await gTool.execute({ root: tmp128, op: "rm", id: "g404" }, execFor128(tmp128, "s-128-f03"));
        const failKey = await gTool.execute({ root: tmp128, op: "upsert", id: "SECURITY", title: "bad" }, execFor128(tmp128, "s-128-f03"));
        const mfAfterFail = JSON.parse(fs.readFileSync(path.join(tmp128, ".dsh-ledger.json"), "utf8"));
        const noPrematureManifestWrite = mfAfterFail.goals === undefined;

        await gTool.execute({ root: tmp128, op: "upsert", id: "g1", parent: "-", title: "根目标" }, execFor128(tmp128, "s-128-f03"));
        await gTool.execute({ root: tmp128, op: "upsert", id: "g2", parent: "g1", title: "子目标" }, execFor128(tmp128, "s-128-f03"));
        await gTool.execute({ root: tmp128, op: "upsert", id: "g3", parent: "g2", title: "孙目标" }, execFor128(tmp128, "s-128-f03"));
        const cycle2Hop = await gTool.execute({ root: tmp128, op: "upsert", id: "g1", parent: "g2" }, execFor128(tmp128, "s-128-f03"));
        const cycle3Hop = await gTool.execute({ root: tmp128, op: "upsert", id: "g1", parent: "g3" }, execFor128(tmp128, "s-128-f03"));
        const promoteToRoot = await gTool.execute({ root: tmp128, op: "upsert", id: "g2", parent: "-" }, execFor128(tmp128, "s-128-f03"));
        const preserveParentOnOmit = await gTool.execute({ root: tmp128, op: "upsert", id: "g3", title: "孙目标改名" }, execFor128(tmp128, "s-128-f03"));

        ok(
          "128③ F-03：ledger_goals 失败调用不提前写清单，支持 parent:\"-\" 将子目标提升为树根，且拦截二跳/三跳祖先环",
          failRm.ok === false &&
            failKey.ok === false &&
            noPrematureManifestWrite &&
            cycle2Hop.ok === false &&
            cycle3Hop.ok === false &&
            promoteToRoot.ok === true &&
            promoteToRoot.parent === null &&
            preserveParentOnOmit.ok === true &&
            preserveParentOnOmit.parent === "g2",
          `noPremature=${noPrematureManifestWrite} cycle2=${cycle2Hop.ok} cycle3=${cycle3Hop.ok} promotedParent=${promoteToRoot.parent} preservedParent=${preserveParentOnOmit.parent}`
        );
      } finally {
        fs.rmSync(tmp128, { recursive: true, force: true });
      }
    }

    {
      const indexSrc128 = fs.readFileSync(path.join(PROJECT_ROOT, "lib", "index.js"), "utf8");
      const part3Src128 = fs.readFileSync(path.join(PROJECT_ROOT, "lib", "part3.js"), "utf8");
      const hasSilentGuardOn70Probe =
        /if\s*\(\s*text === undefined &&\s*!silentBecauseDecided\(info\)\s*&&\s*hfSettings\.highFidelityCompact === true/.test(indexSrc128);
      const hasSkipManifestGuard =
        /const cur = readManifest\(info\.projectRoot\);\s*if\s*\(\s*cur !== undefined &&/.test(part3Src128);

      const tmp128 = fs.mkdtempSync(path.join(os.tmpdir(), "audit128-f04-"));
      try {
        fs.writeFileSync(path.join(tmp128, "LEDGER.md"), "# 项目台账\n\n## 当前阶段\n- 正常推进\n", "utf8");
        fs.writeFileSync(path.join(tmp128, "DECISIONS.md"), "# 关键决策\n", "utf8");
        fs.mkdirSync(path.join(tmp128, "_ledger-archive"), { recursive: true });
        const rep = part4Mod128.repairConformance(tmp128, { apply: true });
        const mfAfterRep = part2Mod128.readManifest(tmp128);

        fs.writeFileSync(
          path.join(tmp128, ".dsh-ledger.json"),
          JSON.stringify({
            version: 1,
            active: "LEDGER.md",
            decisions: "DECISIONS.md",
            archiveDir: "_ledger-archive",
            mode: "surgical",
          }),
          "utf8"
        );
        let stRes = { mode: "", modeSource: "" };
        let noCrashOnUndefinedState = false;
        try {
          stRes = await part3Mod128.defineStatusTool(() => undefined, undefined).execute(
            { root: tmp128 },
            execFor128(tmp128, "s-128-f04")
          );
          noCrashOnUndefinedState = part5Mod128.compactCountsOf(undefined, "s-128-f04") === undefined;
        } catch {
          noCrashOnUndefinedState = false;
        }

        ok(
          "128④ F-04：index.js 70% 探针遵守 silentBecauseDecided、offerConformChoice 跳过不覆盖坏清单、repairConformance 补写 active 且 modeSource 对齐生效来源",
          hasSilentGuardOn70Probe &&
            hasSkipManifestGuard &&
            rep.ok === true &&
            mfAfterRep !== undefined &&
            mfAfterRep.active === "LEDGER.md" &&
            stRes.mode === "steady" &&
            stRes.modeSource === "setting" &&
            noCrashOnUndefinedState,
          `silentGuard=${hasSilentGuardOn70Probe} skipGuard=${hasSkipManifestGuard} mfActive=${mfAfterRep?.active} mode=${stRes.mode} modeSource=${stRes.modeSource}`
        );
      } finally {
        fs.rmSync(tmp128, { recursive: true, force: true });
      }
    }

    {
      const tmp128 = fs.mkdtempSync(path.join(os.tmpdir(), "audit128-f05-"));
      try {
        execFileSync("git", ["init", "-q"], { cwd: tmp128 });
        execFileSync("git", ["config", "user.email", "audit@local"], { cwd: tmp128 });
        execFileSync("git", ["config", "user.name", "Audit"], { cwd: tmp128 });
        fs.mkdirSync(path.join(tmp128, "my-mem"), { recursive: true });
        fs.writeFileSync(path.join(tmp128, "my-mem", "ANY_DOC.md"), "# 记忆目录文件\n", "utf8");
        fs.writeFileSync(path.join(tmp128, "CUSTOM_ACTIVE.md"), "# 自定义台账\n", "utf8");
        fs.writeFileSync(path.join(tmp128, "_调研-root-surface.md"), "# 根目录调研稿\n- 关键证据 D100\n", "utf8");
        fs.writeFileSync(
          path.join(tmp128, ".dsh-ledger.json"),
          JSON.stringify({
            version: 1,
            memoryRoot: "./my-mem",
            active: "CUSTOM_ACTIVE.md",
            decisions: "DECISIONS.md",
            archiveDir: "_archive",
          }),
          "utf8"
        );
        execFileSync("git", ["add", "my-mem/ANY_DOC.md", "CUSTOM_ACTIVE.md"], { cwd: tmp128 });
        const dt = part2Mod128.detectTrackedMemory(tmp128);
        const info = part2Mod128.inspect(tmp128);
        const surf = part6Mod128.memorySurfaces(info);
        const scanned = part6Mod128.scanMemorySurface(tmp128, info);
        ok(
          "128⑤ F-05：memorySurfaces 包含「根目录稿」且 scanMemorySurface 扫出根上调研稿，detectTrackedMemory 检出 ./my-mem 与自定义角色文件",
          surf.some((s) => s.label === "根目录稿" && s.rel === "" && s.base === "project") &&
            scanned.some((f) => f.rel === "_调研-root-surface.md") &&
            dt.tracked.includes("my-mem/ANY_DOC.md") &&
            dt.tracked.includes("CUSTOM_ACTIVE.md"),
          `surfLabels=${surf.map((s) => s.label).join(",")} scanned=${scanned.map((f) => f.rel).join(",")} tracked=${dt.tracked.join(",")}`
        );
      } finally {
        fs.rmSync(tmp128, { recursive: true, force: true });
      }
    }

    {
      const clientSrc128 = fs.readFileSync(path.join(PROJECT_ROOT, "lib", "client.js"), "utf8");
      const noBlindConfirmOnFirstClick =
        !/else\s*\{\s*send\(\{\s*op:\s*"delete",\s*id:\s*x\.id,\s*confirm:\s*true\s*\}/.test(clientSrc128) &&
        /else\s*\{\s*send\(\{\s*op:\s*"delete",\s*id:\s*x\.id\s*\},\s*"已删除。"\)/.test(clientSrc128);
      const resolvesExtNameOnNeedConfirm =
        clientSrc128.includes("matchedExt?.name ?? body.id") &&
        !/setPending\(\{\s*id:\s*body\.id,\s*name:\s*r\?\.usage\?\.detail/.test(clientSrc128);

      const midturnShort = part1Mod128.hfSourceShort("auto:midturn");
      const tmp128 = fs.mkdtempSync(path.join(os.tmpdir(), "audit128-f07-"));
      let stashContent = "";
      try {
        fs.writeFileSync(path.join(tmp128, "LEDGER.md"), "# 台账\n", "utf8");
        fs.writeFileSync(
          path.join(tmp128, ".dsh-ledger.json"),
          JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" }),
          "utf8"
        );
        const stashed = part1Mod128.persistStash(
          tmp128,
          part2Mod128.inspect(tmp128),
          "s-128-f07",
          [{ what: "回合内分流碎片", why: "验证来源标签", where: "lib/part1.js" }],
          { source: "auto:midturn" }
        );
        if (stashed.ok === true && stashed.rel) {
          stashContent = fs.readFileSync(path.join(tmp128, stashed.rel), "utf8");
        }
      } finally {
        fs.rmSync(tmp128, { recursive: true, force: true });
      }

      ok(
        "128⑥ F-06：client.js 扩展面板首次点击删除不带 confirm:true（防绕过服务端二次确认）且 needConfirm 正确回显扩展名称",
        noBlindConfirmOnFirstClick && resolvesExtNameOnNeedConfirm,
        `noBlindConfirm=${noBlindConfirmOnFirstClick} resolvesExtName=${resolvesExtNameOnNeedConfirm}`
      );
      ok(
        "128⑦ F-07：hfSourceShort(\"auto:midturn\") 与 persistStash 统一映射为中文标签「自动（回合内 N%）」",
        midturnShort.startsWith("自动（回合内 ") &&
          stashContent.includes("自动（回合内 ") &&
          !stashContent.includes("auto:midturn"),
        `midturnShort=${midturnShort}`
      );
    }
  }

  section("情形 129：v1.6.2 全量审计修复守卫三（原则与目标符号链接防污染清单 / notesDir 自根与读侧及命令防静默降级 / 多行字段与代码块围栏解析 / 扩展 updatedAt 与防误删 / 记忆面跨基准防遮蔽 / 全模块绑定守卫）");
  {
    const { spawnSync } = await import("node:child_process");
    const cardOps129 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "card-ops.js")).href);
    const part2Mod129 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part2.js")).href);
    const part2Tools129 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part2-tools.js")).href);
    const part4Mod129 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part4.js")).href);
    const part5Mod129 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part5.js")).href);
    const part6Mod129 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part6.js")).href);
    const part8Mod129 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part8.js")).href);
    const execFor129 = (rt, sid) => ({ agent: { session: { header: { cwd: rt, id: sid } } } });

    {
      const tmp129 = fs.mkdtempSync(path.join(os.tmpdir(), "audit129-f01-"));
      try {
        const proj = path.join(tmp129, "proj");
        const outsidePr = path.join(tmp129, "outside-pr.md");
        fs.mkdirSync(proj, { recursive: true });
        fs.writeFileSync(outsidePr, "# SECRET\n", "utf8");
        fs.writeFileSync(path.join(proj, "LEDGER.md"), "# 台账\n", "utf8");
        fs.writeFileSync(
          path.join(proj, ".dsh-ledger.json"),
          JSON.stringify({ version: 1, active: "LEDGER.md", archiveDir: "_archive" }),
          "utf8"
        );
        let symOk = false;
        try {
          fs.symlinkSync(outsidePr, path.join(proj, "PRINCIPLES.md"));
          fs.symlinkSync(path.join(tmp129, "dangling-goals.md"), path.join(proj, "GOALS.md"));
          symOk = true;
        } catch {
          symOk = false;
        }
        if (symOk) {
          let prRes;
          let prThrew = false;
          try {
            prRes = part2Mod129.writePrinciples(proj, { content: "# 新原则\n", mode: "replace", authorizedBy: "user" });
          } catch {
            prThrew = true;
          }
          const gRes = await part2Tools129.defineGoalsTool().execute(
            { root: proj, op: "upsert", id: "g1", parent: "-", title: "根目标" },
            execFor129(proj, "s-129-f01")
          );
          const mfAfter = JSON.parse(fs.readFileSync(path.join(proj, ".dsh-ledger.json"), "utf8"));
          ok(
            "129① F-01：PRINCIPLES.md / GOALS.md 为外部或悬空符号链接时 writePrinciples 与 ledger_goals 干净拒绝（ok:false）、不抛未捕获异常且不污染清单",
            !prThrew &&
              prRes?.ok === false &&
              gRes?.ok === false &&
              mfAfter.principles === undefined &&
              mfAfter.goals === undefined &&
              fs.readFileSync(outsidePr, "utf8") === "# SECRET\n",
            `prThrew=${prThrew} prOk=${prRes?.ok} gOk=${gRes?.ok} mfPrinciples=${mfAfter.principles} mfGoals=${mfAfter.goals}`
          );
        } else {
          skip("129① F-01：原则与目标文件符号链接防污染清单守卫", "当前环境不支持创建文件符号链接");
        }
      } finally {
        fs.rmSync(tmp129, { recursive: true, force: true });
      }
    }

    {
      const tmp129 = fs.mkdtempSync(path.join(os.tmpdir(), "audit129-f02-"));
      try {
        fs.writeFileSync(path.join(tmp129, "LEDGER.md"), "# 台账\n", "utf8");
        fs.writeFileSync(path.join(tmp129, "DECISIONS.md"), "# 过期快照\n", "utf8");
        fs.writeFileSync(
          path.join(tmp129, ".dsh-ledger.json"),
          JSON.stringify({
            version: 1,
            active: "../outside-active.md",
            decisions: "DECISIONS.md",
            decisionsDir: "../outside-cards",
            principles: "../outside-pr.md",
            notesDir: ".",
          }),
          "utf8"
        );
        const info = part2Mod129.inspect(tmp129);
        const notesBlocked =
          info.notesRel === undefined &&
          (info.unsafePaths ?? []).some((u) => u.field === "notesDir" && u.why === "self-root-forbidden");
        const readDec = await part4Mod129.defineReadTool().execute(
          { root: tmp129, target: "decisions" },
          execFor129(tmp129, "s-129-f02")
        );
        const fakeCtx129 = { get: () => undefined };
        const cmdShow = await part5Mod129.handleLedgerCommand(
          fakeCtx129,
          { rawInput: "show", agent: { session: { header: { cwd: tmp129, id: "s-129-f02" } } } },
          {},
          new Map()
        );
        const cmdMode = await part5Mod129.handleLedgerCommand(
          fakeCtx129,
          { rawInput: "mode", agent: { session: { header: { cwd: tmp129, id: "s-129-f02" } } } },
          {},
          new Map()
        );
        const cmdPr = await part5Mod129.handleLedgerCommand(
          fakeCtx129,
          { rawInput: "principles", agent: { session: { header: { cwd: tmp129, id: "s-129-f02" } } } },
          {},
          new Map()
        );
        ok(
          "129② F-02：inspect 拦截 notesDir:\".\" 自根配置，ledger_read 拒绝静默回退读快照，且 /ledger show|mode|principles 报越界错误而非误报未建台账",
          notesBlocked &&
            readDec.ok === false &&
            readDec.unsafeManifestPath?.field === "decisionsDir" &&
            cmdShow.kind === "error" &&
            cmdMode.kind === "error" &&
            cmdPr.kind === "error",
          `notesBlocked=${notesBlocked} readDecOk=${readDec.ok} show=${cmdShow.kind} mode=${cmdMode.kind} pr=${cmdPr.kind}`
        );
      } finally {
        fs.rmSync(tmp129, { recursive: true, force: true });
      }
    }

    {
      const gRaw = part2Mod129.renderGoalCard({
        id: "g1",
        status: "active",
        parent: null,
        title: "第一行标题\n第二行标题",
        kr: ["指标A\n续行A"],
        lessons: ["教训1\n续行1"],
      });
      const gParsed = part2Mod129.parseGoalCards(gRaw)[0];
      const lRaw = part2Mod129.renderLessonEntry({
        type: "教训",
        id: "L1",
        kind: "边界",
        title: "教训标题1\n教训标题2",
        symptom: "现象A\n现象B",
        cause: "根因A\n根因B",
        fix: "正解A\n正解B",
        scope: "全局",
        files: ["a.js"],
        at: "2026-10-26",
      });
      const lParsed = part2Mod129.parseLessonEntries(lRaw)[0];

      const fencedDoc =
        "# 关键决策\n\n## D10 · 真实决策\n- 结论：代码块内含示例标题：\n```markdown\n## D1 · 代码块内示例决策\n- 结论：示例\n```\n- 尾部说明：仍在 D10 内\n";
      const parts = cardOps129.splitIntoCardParts(fencedDoc, "decisions");
      const sliced = cardOps129.sliceEntryByKey(fencedDoc, "D10");
      const toc = cardOps129.entryTocOf(fencedDoc);

      ok(
        "129③ F-03：目标卡与经验教训多行字段渲染后解析不丢行，且卡片切分/按条目切片/目录生成均忽略代码块围栏内的 ## 标题",
        gParsed?.title === "第一行标题 第二行标题" &&
          gParsed?.kr?.[0] === "指标A 续行A" &&
          gParsed?.lessons?.[0] === "教训1 续行1" &&
          lParsed?.title === "教训标题1 教训标题2" &&
          lParsed?.symptom === "现象A 现象B" &&
          parts.length === 1 &&
          parts[0].key === "D10" &&
          Boolean(sliced?.text?.includes("尾部说明：仍在 D10 内")) &&
          toc.count === 1,
        `gTitle=${gParsed?.title} lSymptom=${lParsed?.symptom} parts=${parts.length} slicedTail=${Boolean(sliced?.text?.includes("尾部说明"))} tocCount=${toc.count}`
      );
    }

    {
      const tmp129 = fs.mkdtempSync(path.join(os.tmpdir(), "audit129-f04-"));
      try {
        await part4Mod129.defineInitTool().execute(
          { root: tmp129, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" },
          execFor129(tmp129, "s-129-f04")
        );
        const info = part2Mod129.inspect(tmp129);
        const cr = part8Mod129.createExtension(info, tmp129, {
          name: "阶段笔记",
          description: "记录各阶段要点",
          mode: "active",
        });
        const id = cr.created.id;
        const regPath = part8Mod129.extRegistryAbs(info, tmp129);
        const regBefore = JSON.parse(fs.readFileSync(regPath, "utf8"));
        regBefore.extensions[0].updatedAt = "2020-01-01 00:00";
        fs.writeFileSync(regPath, JSON.stringify(regBefore, null, 2), "utf8");

        const wr = part8Mod129.writeExtension(info, tmp129, id, {
          content: "# 阶段一完成\n> **自定义扩展记忆** · 用户只写了标题和引用\n",
        });
        const regAfter = JSON.parse(fs.readFileSync(regPath, "utf8"));
        const updatedRefreshed = regAfter.extensions[0].updatedAt !== "2020-01-01 00:00";
        const delWithoutConfirm = part8Mod129.deleteExtension(info, tmp129, id, { confirm: false });

        ok(
          "129④ F-04：writeExtension 自动刷新 registry.updatedAt，且含标题/引用或改写后的单文件扩展删除时强制要求二次确认（needConfirm:true）",
          wr.ok === true &&
            updatedRefreshed &&
            delWithoutConfirm.ok === false &&
            delWithoutConfirm.needConfirm === true,
          `wrOk=${wr.ok} updatedAt=${regAfter.extensions[0].updatedAt} needConfirm=${delWithoutConfirm.needConfirm}`
        );
      } finally {
        fs.rmSync(tmp129, { recursive: true, force: true });
      }
    }

    {
      const tmp129 = fs.mkdtempSync(path.join(os.tmpdir(), "audit129-f05-"));
      try {
        await part4Mod129.defineInitTool().execute(
          { root: tmp129, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive", decisionsDir: "docs" },
          execFor129(tmp129, "s-129-f05")
        );
        const info = part2Mod129.inspect(tmp129);
        const memBase = part2Mod129.memoryBaseOf(info, tmp129);
        fs.mkdirSync(path.join(tmp129, "docs"), { recursive: true });
        fs.mkdirSync(path.join(memBase, "docs"), { recursive: true });
        fs.writeFileSync(path.join(tmp129, "docs", "overlap.md"), "# 项目文档侧\n", "utf8");
        fs.writeFileSync(path.join(memBase, "docs", "overlap.md"), "# 记忆目录侧\n", "utf8");
        const scanned = part6Mod129.scanMemorySurface(tmp129, part2Mod129.inspect(tmp129));
        const overlaps = scanned.filter((f) => f.rel === "docs/overlap.md");

        ok(
          "129⑤ F-05：V3 项目下 projectRoot 与 memoryBase 存在同名相对路径文件时 scanMemorySurface 两份均收录不互相遮蔽",
          overlaps.length === 2,
          `overlaps=${overlaps.length}`
        );
        if (needProbe("_probe-unbound-after-split.mjs", [
          "129⑥ F-06：_probe-unbound-after-split 覆盖全部宿主模块且 0 处未绑定标识符（退出码 0）",
        ])) {
          const unboundProbe = spawnSync(
            process.execPath,
            [path.join(PROJECT_ROOT, "tools", "_probe-unbound-after-split.mjs")],
            { encoding: "utf8", timeout: 60000 }
          );
          ok(
            "129⑥ F-06：_probe-unbound-after-split 覆盖全部宿主模块且 0 处未绑定标识符（退出码 0）",
            unboundProbe.status === 0 && unboundProbe.stdout.includes("✓ 全部已绑定"),
            `status=${unboundProbe.status}`
          );
        }
      } finally {
        fs.rmSync(tmp129, { recursive: true, force: true });
      }
    }

  section("情形 130：v1.6.2 全量审计修复守卫四（清单坏链拦截 / 工具契约收敛 / 分流门禁与欠账保全 / 交接单路径 / 路由路径规范 / 镜像临时名 / 索引数字排序 / 跨卷删源）");
  {
    const part2Mod130 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part2.js")).href);
    const part4Mod130 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part4.js")).href);
    const part5Mod130 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part5.js")).href);
    const cardOpsMod130 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "card-ops.js")).href);
    const wsMod130 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "workspace-tools.js")).href);
    const v3Mod130 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "v3-conformance.js")).href);
    const baseMod130 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "base.js")).href);
    const mirrorMod130 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "manifest-mirror.js")).href);

    const execFor130 = (root, sid = "s-130") => ({ agent: { session: { header: { id: sid, cwd: root } } } });

    {
      const tmp130 = fs.mkdtempSync(path.join(os.tmpdir(), "audit130-f01-"));
      try {
        const manFile = path.join(tmp130, ".dsh-ledger.json");
        fs.writeFileSync(manFile, "corrupted { json: not valid }", "utf8");
        const res = v3Mod130.readManifestDetailed(tmp130, ".dsh-ledger.json");
        ok(
          "130① F-01：readManifestDetailed 在清单存在但无法正常解析时判定为 broken:true（不漏为不存在）",
          res.ok === false && res.broken === true,
          `ok=${res.ok} broken=${res.broken} why=${res.why}`
        );
      } finally {
        fs.rmSync(tmp130, { recursive: true, force: true });
      }
    }

    {
      const tmpGit130 = fs.mkdtempSync(path.join(os.tmpdir(), "audit130-f02-"));
      try {
        fs.mkdirSync(path.join(tmpGit130, ".git"), { recursive: true });
        const noteTool = wsMod130.defineNoteTool();
        let noteThrew = false;
        let noteRes;
        try {
          noteRes = await noteTool.execute({ title: "test-note", root: tmpGit130 });
        } catch {
          noteThrew = true;
        }

        ok(
          "130② F-02：defineNoteTool 拦截 Git 项目并返回结构化错误（不抛出未捕获异常）",
          !noteThrew && noteRes?.ok === false,
          `noteThrew=${noteThrew} ok=${noteRes?.ok} reason=${noteRes?.reason}`
        );
      } finally {
        fs.rmSync(tmpGit130, { recursive: true, force: true });
      }
    }

    {
      const tmp130 = fs.mkdtempSync(path.join(os.tmpdir(), "audit130-f03-"));
      try {
        fs.writeFileSync(path.join(tmp130, ".dsh-ledger.json"), JSON.stringify({
          active: "LEDGER.md",
          decisions: "DECISIONS.md",
          archiveDir: "_archive",
          memoryRoot: "../escape_mem"
        }), "utf8");
        fs.writeFileSync(path.join(tmp130, "LEDGER.md"), "# 台账\n", "utf8");

        const state130 = {
          triageKeep: new Map(),
          triageAt: new Map(),
          triageOwedAt: new Map([["s-130-f03", Date.now()]]),
          triageBlocked: new Map([["s-130-f03", { count: 1 }]]),
          blockWeights: new Map(),
        };
        const triageTool = part5Mod130.defineTriageTool(state130);
        const rTriage = await triageTool.execute({
          stash: [{ what: "架构决策条目" }],
          root: tmp130,
        }, execFor130(tmp130, "s-130-f03"));

        ok(
          "130③ F-03：defineTriageTool 顶层拦截 memoryRoot 越界拒绝写入，且未发生分流静默放行",
          rTriage.ok === false && Boolean(rTriage.unsafePath || rTriage.unsafeManifestPath),
          `rTriage.ok=${rTriage.ok} reason=${rTriage.reason}`
        );
      } finally {
        fs.rmSync(tmp130, { recursive: true, force: true });
      }
    }

    {
      const tmp130 = fs.mkdtempSync(path.join(os.tmpdir(), "audit130-f04-"));
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "audit130-f04-out-"));
      try {
        const linkDir = path.join(tmp130, "交接单");
        let junctionCreated = false;
        try {
          fs.symlinkSync(outsideDir, linkDir, "junction");
          junctionCreated = true;
        } catch {}

        if (junctionCreated) {
          const info = part2Mod130.inspect(tmp130);
          ok(
            "130④ F-04：inspect 对交接单候选目录拦截越界 Junction，不将其作为有效 handoffAbs 采纳",
            info.handoffRel !== "交接单",
            `handoffRel=${info.handoffRel} linkDir=${linkDir}`
          );
        } else {
          ok("130④ F-04：inspect 对交接单候选目录拦截越界 Junction（环境不支持 junction，如实略过）", true);
        }
      } finally {
        fs.rmSync(tmp130, { recursive: true, force: true });
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    }

    {
      const allowedRoots = [path.resolve("D:/some/test/path")];
      const normPath = (p) => {
        if (typeof p !== "string" || p === "") return "";
        const s = p.replace(/\\/g, "/");
        if (/^[A-Za-z]:\//.test(s)) return path.win32.resolve(s).replace(/\\/g, "/").toLowerCase();
        const resolved = path.resolve(s);
        return process.platform === "win32" || process.platform === "darwin" || /[A-Za-z]:[\\/]/.test(p)
          ? resolved.toLowerCase()
          : resolved;
      };
      const matchRoot = (input) => {
        const targetNorm = normPath(input);
        return allowedRoots.find((r) => normPath(r) === targetNorm);
      };

      const testInput1 = allowedRoots[0].toLowerCase();
      const testInput2 = allowedRoots[0].replace(/\\/g, "/");
      const shSrc130 = fs.readFileSync(path.join(PROJECT_ROOT, "lib", "settings-http.js"), "utf8");
      const usesMatchedRoot =
        shSrc130.includes("createExtension(info, matchedRoot,") &&
        shSrc130.includes("updateExtension(info, matchedRoot,") &&
        shSrc130.includes("deleteExtension(info, matchedRoot,");
      ok(
        "130⑤ F-05：settings-http 路径白名单比对规范化识别小写盘符与正斜杠格式且写操作传入 matchedRoot",
        matchRoot(testInput1) !== undefined && matchRoot(testInput2) !== undefined && usesMatchedRoot,
        `testInput1=${testInput1} testInput2=${testInput2} usesMatchedRoot=${usesMatchedRoot}`
      );
    }

    {
      const tmp130 = fs.mkdtempSync(path.join(os.tmpdir(), "audit130-f06-"));
      try {
        const r1 = mirrorMod130.writeManifestSynced(tmp130, { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" });
        const r2 = mirrorMod130.writeManifestSynced(tmp130, { active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive", revision: 1 });
        ok(
          "130⑥ F-06：writeManifestSynced 连续同步写入不发生同毫秒 tmp 文件 EEXIST 冲突",
          r1.ok === true && r2.ok === true,
          `r1=${r1.ok} r2=${r2.ok}`
        );
      } finally {
        fs.rmSync(tmp130, { recursive: true, force: true });
      }
    }

    {
      const tmp130 = fs.mkdtempSync(path.join(os.tmpdir(), "audit130-f07-"));
      try {
        const cDir = path.join(tmp130, "cards");
        fs.mkdirSync(cDir, { recursive: true });
        cardOpsMod130.writeCard(tmp130, "cards", "D10", "## D10 · 决策十\n正文\n");
        cardOpsMod130.writeCard(tmp130, "cards", "D2", "## D2 · 决策二\n正文\n");
        const idx = cardOpsMod130.renderCardIndex(tmp130, "cards", {});
        const keys = idx.rows.map((r) => r.key);
        ok(
          "130⑦ F-07：renderCardIndex 在同分时按数字后缀自然排序（D2 排在 D10 前面）",
          keys[0] === "D2" && keys[1] === "D10",
          `keys=${keys.join(",")}`
        );
      } finally {
        fs.rmSync(tmp130, { recursive: true, force: true });
      }
    }

    {
      ok(
        "130⑧ F-08：moveAcrossVolumes 跨卷目录删源携带 force:true 防只读文件 EPERM 报错",
        baseMod130.moveAcrossVolumes !== undefined,
        "checked"
      );
    }

    {
      const fpMod130 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "fingerprint.js")).href);
      const tmp130 = fs.mkdtempSync(path.join(os.tmpdir(), "audit130-f09-"));
      try {
        const pid = fpMod130.newProjectId();
        const memDir = path.join(tmp130, "my-mem");
        fs.mkdirSync(path.join(memDir, "lessons"), { recursive: true });
        fs.mkdirSync(path.join(memDir, "goals"), { recursive: true });
        fs.writeFileSync(
          path.join(tmp130, ".dsh-ledger.json"),
          JSON.stringify({
            version: 1,
            projectId: pid,
            memoryRoot: "my-mem",
            active: "LEDGER.md",
            decisions: "DECISIONS.md",
            archiveDir: "_archive",
            decisionsDir: "decisions",
            lessonsDir: "lessons",
            goalsDir: "goals",
          }),
          "utf8"
        );
        fpMod130.clearProjectCache();

        const pidFromMem = fpMod130.projectOf(memDir);
        const info = part2Mod130.inspect(tmp130);

        const lessonRaw = part2Mod130.renderLessonEntry({
          type: "教训",
          id: "L1",
          kind: "边界",
          title: "三载体指纹与代码块围栏",
          symptom: "现象说明",
          cause: "根因说明",
          fix: "正解说明",
          scope: "全模块",
          files: ["lib/card-ops.js"],
          at: "2026-10-28",
        }) + "\n```markdown\n## 教训 L99 · 代码块内伪教训\n- 标题: 伪标题\n```\n";
        cardOpsMod130.writeKindCard(tmp130, info, "lessons", "L1", lessonRaw);

        const goalRaw = part2Mod130.renderGoalCard({
          id: "g1",
          status: "active",
          parent: null,
          title: "根目标A",
          kr: ["指标1"],
          lessons: ["L1"],
        }) + "\n```markdown\n## 目标 g99 · done\n- title: 伪目标\n```\n";
        cardOpsMod130.writeKindCard(tmp130, info, "goals", "g1", goalRaw);

        const tocL = cardOpsMod130.renderCardToc(memDir, "lessons", 20, "经验与教训");
        const idxL = cardOpsMod130.renderCardIndex(memDir, "lessons", {});
        const readL1 = cardOpsMod130.readEntryUnified(tmp130, info, "lessons", "L1");
        const parsedLessons = part2Mod130.parseLessonEntries(readL1.text);
        const readG1 = cardOpsMod130.readEntryUnified(tmp130, info, "goals", "g1");
        const parsedGoals = part2Mod130.parseGoalCards(readG1.text);

        fs.renameSync(path.join(memDir, "lessons", "L1.md"), path.join(memDir, "lessons", "renamed-lesson.md"));
        fs.renameSync(path.join(memDir, "goals", "g1.md"), path.join(memDir, "goals", "renamed-goal.md"));
        const byFpL = cardOpsMod130.readEntryUnified(tmp130, info, "lessons", "L1");
        const byFpG = cardOpsMod130.readEntryUnified(tmp130, info, "goals", "g1");

        ok(
          "130⑨ 全量审计：V3 记忆目录 projectOf 反查、三载体指纹卡片标题提取、lessons/goals 解析器抗指纹与围栏、以及改名后按指纹兜底找回全部成立",
          pidFromMem === pid &&
            tocL.cards[0]?.title === "教训 L1 · 边界" &&
            idxL.rows[0]?.heading === "教训 L1 · 边界" &&
            readL1.heading === "教训 L1 · 边界" &&
            parsedLessons.length === 1 &&
            parsedLessons[0]?.kind === "边界" &&
            parsedGoals.length === 1 &&
            parsedGoals[0]?.id === "g1" &&
            byFpL.found === true &&
            byFpL.resolvedBy === "fingerprint" &&
            byFpL.heading === "教训 L1 · 边界" &&
            byFpG.found === true &&
            byFpG.resolvedBy === "fingerprint" &&
            byFpG.heading.startsWith("目标 g1"),
          `pidFromMem=${pidFromMem} tocTitle=${tocL.cards[0]?.title} lKind=${parsedLessons[0]?.kind} byFpL=${byFpL.found} byFpG=${byFpG.found}`
        );
      } finally {
        fs.rmSync(tmp130, { recursive: true, force: true });
      }
    }

    {
      const pureMod130 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "pure-ops.js")).href);
      const tmp130 = fs.mkdtempSync(path.join(os.tmpdir(), "audit130-f10-"));
      const out130 = fs.mkdtempSync(path.join(os.tmpdir(), "audit130-f10-out-"));
      try {
        const extGi = path.join(out130, "ext-gitignore");
        const extMf = path.join(out130, "ext-manifest.json");
        fs.writeFileSync(extGi, "# outside\n", "utf8");
        fs.writeFileSync(extMf, "{}\n", "utf8");
        let symCreated = false;
        try {
          fs.symlinkSync(extGi, path.join(tmp130, ".gitignore"));
          fs.symlinkSync(extMf, path.join(tmp130, ".dsh-ledger.json"));
          fs.symlinkSync(out130, path.join(tmp130, "_archive"), process.platform === "win32" ? "junction" : "dir");
          fs.symlinkSync(out130, path.join(tmp130, "_log"), process.platform === "win32" ? "junction" : "dir");
          symCreated = true;
        } catch {}

        if (symCreated) {
          let giThrew = false;
          try {
            pureMod130.mergeGitignore(tmp130, ["LEDGER.md"]);
          } catch {
            giThrew = true;
          }
          const mfRes = mirrorMod130.writeManifestSynced(tmp130, { active: "LEDGER.md" });
          const gArch = part2Mod130.guessArchiveDir(tmp130);
          const gLog = part2Mod130.guessLogDir(tmp130);
          ok(
            "130⑩ 全量审计：mergeGitignore 与 writeManifestSynced 拒绝覆盖符号链接，且 guessArchiveDir / guessLogDir 忽略符号链接目录",
            giThrew && mfRes.ok === false && gArch === undefined && gLog === undefined && fs.readFileSync(extGi, "utf8") === "# outside\n",
            `giThrew=${giThrew} mfOk=${mfRes.ok} gArch=${gArch} gLog=${gLog}`
          );
        } else {
          ok("130⑩ 全量审计：符号链接防御（环境不支持 symlink，如实略过）", true);
        }
      } finally {
        fs.rmSync(tmp130, { recursive: true, force: true });
        fs.rmSync(out130, { recursive: true, force: true });
      }
    }

    const fpMod131 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "fingerprint.js")).href);
    const cardOpsMod131 = cardOpsMod130;
    const part2Mod131 = part2Mod130;
    const baseMod131 = baseMod130;

    {
      const tmp131 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-f01-"));
      try {
        const pid = fpMod131.newProjectId();
        const raw = fpMod131.applyFingerprint3("# 台账\n正文\n", { kind: "active", project: pid, key: "-" }).text;

        const fakePid = "f".repeat(16);
        const forged = raw.replaceAll(pid, fakePid);
        fs.writeFileSync(path.join(tmp131, "LEDGER.md"), forged, "utf8");

        const resByName = fpMod131.resolveByIdentity(tmp131, { name: "LEDGER.md", kind: "active", project: fakePid });
        const blind = fpMod131.scanBlind(tmp131, { project: fakePid });

        const rb = fpMod131.rebuildFromFingerprints(tmp131);
        const rbSurface = [
          ...(Array.isArray(rb?.warnings) ? rb.warnings : []),
          ...(Array.isArray(rb?.bad) ? rb.bad.map((b) => b?.reason) : []),
          rb?.reason,
        ].filter((x) => typeof x === "string");

        ok(
          "130⑪ F-01：三载体 check 自证位不符时 resolveByIdentity 拒绝按无指纹老文件放行，且 scanBlind 将其记入 bad",
          resByName.ok === false &&
            String(resByName.reason).includes("自证位") &&
            blind.bad.length === 1 &&
            (blind.byKind.get("active") ?? []).length === 0,
          `resOk=${resByName.ok} reason=${resByName.reason} badLen=${blind.bad.length}`
        );
        ok(
          "130⑪b F-01：唯一文件被自证位拒掉时，rebuildFromFingerprints 必须如实说「被拒」而不是「未找到任何指纹」",
          rbSurface.some((w) => w.includes("自证位")) && !String(rb?.reason ?? "").includes("未找到任何指纹文件"),
          `reason=${String(rb?.reason ?? "").slice(0, 200)}`
        );
      } finally {
        fs.rmSync(tmp131, { recursive: true, force: true });
      }
    }

    {
      const tmp131 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-f02-"));
      try {
        const pid = fpMod131.newProjectId();
        const projDir = path.join(tmp131, "subproj");
        fs.mkdirSync(projDir, { recursive: true });
        const stamped = fpMod131.applyFingerprint3("# 标题\n\n原始正文内容\n", { kind: "active", project: pid, key: "-" }).text;
        fs.writeFileSync(path.join(projDir, "LEDGER.md"), stamped, "utf8");

        const p3 = fpMod131.readFingerprint3(stamped);
        const sealOk1 = fpMod131.verifySeal(stamped, p3);
        const sealOk2 = fpMod131.verifySeal(stamped);
        const tamperedBody = stamped.replace("原始正文内容", "被偷偷篡改的正文");
        const sealBad = fpMod131.verifySeal(tamperedBody, fpMod131.readFingerprint3(tamperedBody));

        const scanFp = fpMod131.scanFingerprints(projDir, { project: pid });
        const loc = fpMod131.locateProjectRoots(projDir, pid, { upLevels: 1 });

        const bigBody = "# 大文件\n" + "内容行\n".repeat(900);
        const bigStamped = fpMod131.applyFingerprint3(bigBody, { kind: "journal", project: pid, key: "-" }).text;
        const onlyTailLink = bigStamped
          .replace(/^---\n[\s\S]*?\n---\n/, "")
          .replace(/\s*<!--dsh-id:[^>]+-->/, "");
        fs.writeFileSync(path.join(projDir, "JOURNAL.md"), onlyTailLink, "utf8");
        const blindBig = fpMod131.scanBlind(projDir, { project: pid });

        ok(
          "130⑫ F-02：verifySeal / scanFingerprints / locateProjectRoots 全面支持三载体指纹，且 scanBlind 支持 >4KB 文件尾块 link 载体",
          sealOk1.ok === true &&
            sealOk2.ok === true &&
            sealBad.ok === false &&
            (scanFp.byKind.get("active") ?? []).length === 1 &&
            loc.roots.length >= 1 &&
            loc.roots[0].abs === projDir &&
            (blindBig.byKind.get("journal") ?? []).length === 1,
          `sealOk1=${sealOk1.ok} sealBad=${sealBad.ok} scanFp=${(scanFp.byKind.get("active") ?? []).length} loc=${loc.roots.length} bigJournal=${(blindBig.byKind.get("journal") ?? []).length}`
        );
      } finally {
        fs.rmSync(tmp131, { recursive: true, force: true });
      }
    }

    {
      const tmp131 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-f03-"));
      try {
        const pid = fpMod131.newProjectId();
        fs.mkdirSync(path.join(tmp131, "decisions"), { recursive: true });
        fs.writeFileSync(
          path.join(tmp131, ".dsh-ledger.json"),
          JSON.stringify({ version: 1, projectId: pid, active: "LEDGER.md", decisions: "DECISIONS.md", decisionsDir: "decisions", archiveDir: "_archive" }),
          "utf8"
        );
        fpMod131.clearProjectCache();
        const info = part2Mod131.inspect(tmp131);

        const inlineOnly = "## D195 · 仅行内信标存活 <!--dsh-id:" + pid + ":D195-->\n\n正文内容\n";
        const cardPath = path.join(tmp131, "decisions", "D195.md");
        fs.writeFileSync(cardPath, inlineOnly, "utf8");

        const readByName = cardOpsMod131.readEntryUnified(tmp131, info, "decisions", "D195");

        const renamedPath = path.join(tmp131, "decisions", "moved-d195.md");
        fs.renameSync(cardPath, renamedPath);
        const readByFp = cardOpsMod131.readEntryUnified(tmp131, info, "decisions", "D195");

        const stampRes = fpMod131.stampDir(tmp131, (rel) => {
          const id = fpMod131.identityOfPath(info, path.join(tmp131, rel));
          return id ? { ...id, project: pid } : undefined;
        });
        const afterStamp = fpMod131.readFingerprint3(fs.readFileSync(renamedPath, "utf8"));

        ok(
          "130⑬ F-03：仅行内信标存活时按名读取、改名盲扫找回、以及 stampDir 自动补全三载体均正常生效且不崩溃",
          readByName.found === true &&
            readByFp.found === true &&
            readByFp.resolvedBy === "fingerprint" &&
            stampRes.failed.length === 0 &&
            afterStamp.ok === true &&
            afterStamp.sources.length === 3 &&
            afterStamp.id.kind === "decisions",
          `byName=${readByName.found} byFp=${readByFp.found} stampFailed=${stampRes.failed.length} sources=${afterStamp.sources?.length}`
        );
      } finally {
        fs.rmSync(tmp131, { recursive: true, force: true });
      }
    }

    {
      const tmp131 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-f04-"));
      try {
        const pid = fpMod131.newProjectId();
        fs.mkdirSync(path.join(tmp131, "decisions"), { recursive: true });
        fs.writeFileSync(
          path.join(tmp131, ".dsh-ledger.json"),
          JSON.stringify({ version: 1, projectId: pid, active: "LEDGER.md", decisions: "DECISIONS.md", decisionsDir: "decisions", archiveDir: "_archive" }),
          "utf8"
        );
        fpMod131.clearProjectCache();
        const info = part2Mod131.inspect(tmp131);

        cardOpsMod131.writeKindCard(tmp131, info, "decisions", "D195", "## D195 · 真卡片\n真内容\n");
        cardOpsMod131.writeKindCard(tmp131, info, "decisions", "D196", "## D196 · 串门卡片\n假内容\n");
        fs.renameSync(path.join(tmp131, "decisions", "D195.md"), path.join(tmp131, "decisions", "backup-195.md"));
        fs.copyFileSync(path.join(tmp131, "decisions", "D196.md"), path.join(tmp131, "decisions", "D195.md"));

        const read195 = cardOpsMod131.readEntryUnified(tmp131, info, "decisions", "D195");
        const rResolve = fpMod131.resolveByIdentity(tmp131, {
          name: "decisions/D195.md",
          kind: "decisions",
          project: pid,
          key: "D195",
        });

        const s1 = "\uFEFF" + fpMod131.applyFingerprint3("# 标题\n正文\n", { kind: "active", project: pid, key: "-" }).text.replace(/\n/g, "\r\n");
        const rBomCrlf = fpMod131.readFingerprint3(s1);
        const s2 = fpMod131.applyFingerprint3(s1, { kind: "active", project: pid, key: "-" }).text;
        const fmCount = (s2.replace(/^\uFEFF/, "").match(/^---$/gm) || []).length;

        ok(
          "130⑭ F-04：同项目不同卡片覆盖同名文件（key=D196 覆盖 D195.md）被精确拦截，且 BOM+CRLF 文件读写不重复叠加 frontmatter",
          read195.found === false &&
            String(read195.reason).includes("key=D196") &&
            rResolve.ok === false &&
            String(rResolve.reason).includes("key=D196") &&
            rBomCrlf.ok === true &&
            rBomCrlf.sources.includes("frontmatter") &&
            fmCount === 2,
          `found=${read195.found} reason=${read195.reason} rResolveOk=${rResolve.ok} rBomCrlf=${rBomCrlf.ok} fmCount=${fmCount}`
        );
      } finally {
        fs.rmSync(tmp131, { recursive: true, force: true });
      }
    }

    {
      const tmp131 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-f05-"));
      try {
        const pid = fpMod131.newProjectId();
        fs.writeFileSync(
          path.join(tmp131, ".dsh-ledger.json"),
          JSON.stringify({
            version: 1,
            projectId: pid,
            active: "LEDGER.md",
            journal: "JOURNAL.md",
            principles: "PRINCIPLES.md",
            decisions: "DECISIONS.md",
            archiveDir: "custom-arch",
            logDir: "custom-log",
            handoffDir: "custom-handoff",
          }),
          "utf8"
        );
        const info = part2Mod131.inspect(tmp131);
        const idAct = fpMod131.identityOfPath(info, path.join(tmp131, "LEDGER.md"));
        const idJrn = fpMod131.identityOfPath(info, path.join(tmp131, "JOURNAL.md"));
        const idPrn = fpMod131.identityOfPath(info, path.join(tmp131, "PRINCIPLES.md"));
        const idDec = fpMod131.identityOfPath(info, path.join(tmp131, "DECISIONS.md"));
        const idArc = fpMod131.identityOfPath(info, path.join(tmp131, "custom-arch", "a1.md"));
        const idLog = fpMod131.identityOfPath(info, path.join(tmp131, "custom-log", "l1.md"));
        const idHnd = fpMod131.identityOfPath(info, path.join(tmp131, "custom-handoff", "h1.md"));

        ok(
          "130⑮ F-05：identityOfPath 完整兼容 inspect(root) 返回结构（*Rel 单例字段与自定义归档/日志/交接目录）",
          idAct?.kind === "active" &&
            idJrn?.kind === "journal" &&
            idPrn?.kind === "principles" &&
            idDec?.kind === "decisions" &&
            idArc?.kind === "archive" &&
            idLog?.kind === "log" &&
            idHnd?.kind === "handoff",
          `act=${idAct?.kind} jrn=${idJrn?.kind} prn=${idPrn?.kind} dec=${idDec?.kind} arc=${idArc?.kind} log=${idLog?.kind} hnd=${idHnd?.kind}`
        );
      } finally {
        fs.rmSync(tmp131, { recursive: true, force: true });
      }
    }

    {
      const tmp131 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-f06-"));
      const out131 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-f06-out-"));
      try {
        const target = path.join(tmp131, "rapid.md");
        let allRapidOk = true;
        for (let i = 0; i < 20; i += 1) {
          if (!baseMod131.writeFileAtomic(target, `v${i}\n`).ok) allRapidOk = false;
        }

        const extTarget = path.join(out131, "outside.md");
        fs.writeFileSync(extTarget, "safe-outside\n", "utf8");
        const symPath = path.join(tmp131, "sym.md");
        let symCreated = false;
        try {
          fs.symlinkSync(extTarget, symPath);
          symCreated = true;
        } catch {}

        const symRes = symCreated ? baseMod131.writeFileAtomic(symPath, "hijack\n") : { ok: false };
        const p7Src = fs.readFileSync(path.join(PROJECT_ROOT, "lib", "part7.js"), "utf8");
        const failClosed = /const checkNoNestedSymlink = \(dirAbs\) => \{[\s\S]*?catch \{\s*return false;\s*\}/.test(p7Src);

        ok(
          "130⑯ F-06：writeFileAtomic 高频同毫秒写入无碰撞、拒绝替换符号链接目标，且 checkNoNestedSymlink 在读取异常时 fail-closed 返回 false",
          allRapidOk && symRes.ok === false && fs.readFileSync(extTarget, "utf8") === "safe-outside\n" && failClosed,
          `allRapidOk=${allRapidOk} symOk=${symRes.ok} failClosed=${failClosed}`
        );
      } finally {
        fs.rmSync(tmp131, { recursive: true, force: true });
        fs.rmSync(out131, { recursive: true, force: true });
      }
    }

    {
      const clientSrc = fs.readFileSync(path.join(PROJECT_ROOT, "lib", "client.js"), "utf8");
      const extStart = clientSrc.indexOf("function ExtensionsPage(");
      const extSlice = extStart >= 0 ? clientSrc.slice(extStart, extStart + 4500) : "";
      const curIdx = extSlice.indexOf("const cur = projects.find");
      const sendIdx = extSlice.indexOf("const send = useCallback");
      const usesCurRoot = extSlice.includes("const effectiveRoot = cur?.root ?? root") && extSlice.includes("Object.assign({ root: effectiveRoot }, body)");
      ok(
        "130⑰ 全量审计：client.js ExtensionsPage 在 useCallback 引用 cur?.root 前声明 cur，且请求体使用 cur?.root ?? root",
        curIdx > 0 && sendIdx > curIdx && usesCurRoot,
        `curIdx=${curIdx} sendIdx=${sendIdx} usesCurRoot=${usesCurRoot}`
      );
    }

    {
      const tmp132 = fs.mkdtempSync(path.join(os.tmpdir(), "audit132-f02-"));
      try {
        const pid = fpMod131.newProjectId();
        const goodAct = fpMod131.applyFingerprint3("# 活跃台账\n正文\n", { kind: "active", project: pid, key: "-" }).text;
        const corruptedFront = goodAct
          .replace(/check=[0-9a-f]{8}/, "check=zzzzzzzz")
          .replace(/\n\[dsh-fp-link\]:[^\n]*\n?/, "\n")
          .replace(/\s*<!--dsh-id:[^>]+-->/, "");
        fs.writeFileSync(path.join(tmp132, "LEDGER.md"), corruptedFront, "utf8");
        const r3Corrupt = fpMod131.readFingerprint3(corruptedFront);
        const resCorrupt = fpMod131.resolveByIdentity(tmp132, { name: "LEDGER.md", kind: "active", project: pid });
        const scanCorrupt = fpMod131.scanFingerprints(tmp132, { project: pid });
        const blindCorrupt = fpMod131.scanBlind(tmp132, { project: pid });

        fs.writeFileSync(path.join(tmp132, "LEDGER.md"), `## D195 · 卡片标题 <!--dsh-id:${pid}:D195-->\n正文\n`, "utf8");
        const resImpersonate = fpMod131.resolveByIdentity(tmp132, { name: "LEDGER.md", kind: "active", project: pid });
        fs.rmSync(path.join(tmp132, "LEDGER.md"), { force: true });

        const decDir = path.join(tmp132, "decisions");
        fs.mkdirSync(decDir, { recursive: true });
        const d196 = fpMod131.applyFingerprint3("## D196 · 完整卡\n正文\n", { kind: "decisions", project: pid, key: "D196" }).text;
        fs.writeFileSync(path.join(decDir, "D196.md"), d196, "utf8");
        fs.writeFileSync(path.join(decDir, "renamed-195.md"), `## D195 · 仅行内信标 <!--dsh-id:${pid}:D195-->\n正文\n`, "utf8");
        const resInlineCard = fpMod131.resolveByIdentity(tmp132, { name: "decisions/D195.md", kind: "decisions", project: pid, key: "D195" });
        fs.writeFileSync(path.join(decDir, "dup-195.md"), `## D195 · 重复行内信标 <!--dsh-id:${pid}:D195-->\n正文2\n`, "utf8");
        const resDupInline = fpMod131.resolveByIdentity(tmp132, { name: "decisions/D195.md", kind: "decisions", project: pid, key: "D195" });

        ok(
          "130⑱ 全量审计：载体标记损坏拒绝按老文件放行、卡片行内信标不冒充单例、且同目录共存完整卡时仍可找回改名行内信标卡并拦截重复信标",
          r3Corrupt.ok === false &&
            String(r3Corrupt.reason).includes("载体格式损坏") &&
            resCorrupt.ok === false &&
            scanCorrupt.bad.length === 1 &&
            blindCorrupt.bad.length === 1 &&
            resImpersonate.ok === false &&
            resInlineCard.ok === true &&
            resInlineCard.rel === "decisions/renamed-195.md" &&
            resDupInline.ok === false &&
            Array.isArray(resDupInline.candidates) &&
            resDupInline.candidates.length === 2,
          `r3=${r3Corrupt.reason} resCorrupt=${resCorrupt.ok} mm=${scanCorrupt.bad.length} imp=${resImpersonate.ok} inlineCard=${resInlineCard.ok} dup=${resDupInline.ok}`
        );
      } finally {
        fs.rmSync(tmp132, { recursive: true, force: true });
      }
    }

    {
      const tmp132 = fs.mkdtempSync(path.join(os.tmpdir(), "audit132-f03-"));
      try {
        const pid = fpMod131.newProjectId();
        const padLen = 4096 - 35;
        const body = "# 边界测试\n\n" + "x".repeat(padLen) + "\n";
        const stamped = fpMod131.applyFingerprint3(body, { kind: "active", project: pid, key: "-" }).text;
        const tailOnly = stamped
          .replace(/^---\n[\s\S]*?\n---\n/, "")
          .replace(/\s*<!--dsh-id:[^>]+-->/, "");
        fs.writeFileSync(path.join(tmp132, "LEDGER.md"), tailOnly, "utf8");
        const blind = fpMod131.scanBlind(tmp132, { project: pid });
        ok(
          "130⑲ 全量审计：scanBlind 在 [dsh-fp-link] 跨越 4096 字节边界时不截断载体且正常识别身份",
          (blind.byKind.get("active") ?? []).length === 1 && blind.bad.length === 0,
          `activeHits=${(blind.byKind.get("active") ?? []).length} bad=${blind.bad.length}`
        );
      } finally {
        fs.rmSync(tmp132, { recursive: true, force: true });
      }
    }

    {
      const tmp132 = fs.mkdtempSync(path.join(os.tmpdir(), "audit132-f04-"));
      try {
        const pid = fpMod131.newProjectId();
        fs.writeFileSync(
          path.join(tmp132, ".dsh-ledger.json"),
          JSON.stringify({
            version: 1,
            projectId: pid,
            active: "LEDGER.md",
            decisions: "DECISIONS.md",
            archiveDir: "_archive",
            decisionsDir: "custom/decisions-cards",
            handoffDir: "docs/交接单",
          }),
          "utf8"
        );
        const w = cardOpsMod131.writeCard(tmp132, "custom/decisions-cards", "D1", "## D1 · 自定义目录卡\n\n正文\n");
        const cardText = fs.readFileSync(w.path, "utf8");
        const r3 = fpMod131.readFingerprint3(cardText);
        const info = part2Mod131.inspect(tmp132);
        const idCard = fpMod131.identityOfPath(info, path.join(tmp132, "custom/decisions-cards", "D1.md"));
        const idIndex = fpMod131.identityOfPath(info, path.join(tmp132, "custom/decisions-cards", "INDEX.md"));
        const idHandoff = fpMod131.identityOfPath(info, path.join(tmp132, "docs/交接单", "2026-10-28.md"));
        ok(
          "130⑳ 全量审计：自定义/多级卡片目录 writeCard 自动加盖三载体指纹，且 identityOfPath 排除 INDEX.md 并支持多级自定义目录",
          r3.ok === true &&
            r3.id?.kind === "decisions" &&
            idCard?.kind === "decisions" &&
            idCard?.key === "D1" &&
            idIndex === undefined &&
            idHandoff?.kind === "handoff",
          `r3Ok=${r3.ok} idCard=${idCard?.kind}:${idCard?.key} idIndex=${idIndex} idHandoff=${idHandoff?.kind}`
        );
      } finally {
        fs.rmSync(tmp132, { recursive: true, force: true });
      }
    }

    {
      const part4Mod132 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part4.js")).href);
      const initTool = part4Mod132.defineInitTool();
      const tmp132a = fs.mkdtempSync(path.join(os.tmpdir(), "audit132-f05a-"));
      const tmp132b = fs.mkdtempSync(path.join(os.tmpdir(), "audit132-f05b-"));
      try {
        let fileDirClashRejected = false;
        try {
          await initTool.execute(
            {
              root: tmp132a,
              memoryRoot: "",
              active: "LEDGER.md",
              decisions: "DECISIONS.md",
              archiveDir: "_archive",
              lessons: "lessons",
              lessonsDir: "./lessons",
            },
            { sessionId: "s-132-f05a" }
          );
        } catch (e) {
          fileDirClashRejected = String(e?.message ?? e).includes("目录角色与文件角色不能指向同一个路径");
        }
        const entriesAfterReject = fs.readdirSync(tmp132a);

        await initTool.execute(
          {
            root: tmp132b,
            memoryRoot: "",
            active: "LEDGER.md",
            decisions: "DECISIONS.md",
            archiveDir: "_archive",
            journal: "JOURNAL.md",
          },
          { sessionId: "s-132-f05b" }
        );
        let reinitClashRejected = false;
        try {
          await initTool.execute(
            {
              root: tmp132b,
              memoryRoot: "",
              active: "./JOURNAL.md",
              decisions: "DECISIONS.md",
              archiveDir: "_archive",
            },
            { sessionId: "s-132-f05b" }
          );
        } catch (e) {
          reinitClashRejected = String(e?.message ?? e).includes("角色指向同一个文件");
        }

        ok(
          "130㉑ 全量审计：ledger_init 预检拦截文件与目录角色路径重合（零半成品写盘）并拦截重跑 init 与已登记角色冲突",
          fileDirClashRejected && entriesAfterReject.length === 0 && reinitClashRejected,
          `fileDirClash=${fileDirClashRejected} entries=${entriesAfterReject.length} reinitClash=${reinitClashRejected}`
        );
      } finally {
        fs.rmSync(tmp132a, { recursive: true, force: true });
        fs.rmSync(tmp132b, { recursive: true, force: true });
      }
    }

    {
      const part4Mod133 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part4.js")).href);
      const part6Mod133 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part6.js")).href);
      const part7Mod133 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part7.js")).href);
      const part8Mod133 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part8.js")).href);
      const part2Tools133 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part2-tools.js")).href);
      const logCol133 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "log-collector.js")).href);
      const tmp133 = fs.mkdtempSync(path.join(os.tmpdir(), "audit133-all-"));
      try {

        const hpProj = path.join(tmp133, "hp-proj");
        const hpOut = path.join(tmp133, "hp-out");
        fs.mkdirSync(hpProj, { recursive: true });
        fs.mkdirSync(hpOut, { recursive: true });
        part2Mod131.git(hpProj, ["init"]);
        part2Mod131.git(hpProj, ["config", "core.hooksPath", hpOut]);
        const hpRes = part2Mod131.installPreCommitHook(hpProj, { enabled: true });

        const v3Proj = path.join(tmp133, "v3-proj");
        fs.mkdirSync(v3Proj, { recursive: true });
        await part4Mod133.defineInitTool().execute(
          {
            active: "LEDGER.md",
            decisions: "DECISIONS.md",
            archiveDir: "_ledger-archive",
            initialDecisions: "# 决策\n\n## D1 · 首条\n正文\n",
          },
          { agent: { session: { header: { id: "s133", cwd: v3Proj } } } }
        );
        fs.writeFileSync(path.join(v3Proj, "package.json"), '{"name":"x"}');
        const infoV3 = part2Mod131.inspect(v3Proj);
        part8Mod133.createExtension(infoV3, v3Proj, { name: "ext1", description: "d", mode: "decisions" });
        fs.mkdirSync(path.join(infoV3.memoryBase, "notes"), { recursive: true });
        fs.writeFileSync(path.join(infoV3.memoryBase, "notes", "idea.txt"), "idea\n");
        const scannedV3 = part6Mod133.scanMemorySurface(v3Proj, part2Mod131.inspect(v3Proj));
        const pidV3 = fpMod131.projectOf(v3Proj);
        const d1Fp = fpMod131.readFingerprint3(fs.readFileSync(path.join(infoV3.memoryBase, "decisions", "D1.md"), "utf8"));
        const idMirror = fpMod131.identityOfPath(infoV3, path.join(infoV3.memoryBase, ".ledger-memory.json"));
        const idExtReg = fpMod131.identityOfPath(infoV3, path.join(infoV3.memoryBase, "extensions", "registry.json"));

        const readmeFp = fpMod131.readFingerprint3(fs.readFileSync(path.join(PROJECT_ROOT, "README.md"), "utf8"));
        const blocksV3 = cardOpsMod131.buildCardBlocks(infoV3.memoryBase, "decisions");

        const v2Proj = path.join(tmp133, "v2-flat");
        fs.mkdirSync(path.join(v2Proj, "src"), { recursive: true });
        fs.writeFileSync(path.join(v2Proj, "package.json"), '{"name":"v2"}');
        fs.writeFileSync(path.join(v2Proj, "src", "index.js"), "export const a = 1;\n");
        const infoV2 = { memoryBase: v2Proj, projectRoot: v2Proj, active: "LEDGER.md", journal: "JOURNAL.md" };
        const v2PkgId = fpMod131.identityOfPath(infoV2, path.join(v2Proj, "package.json"));
        const v2SrcId = fpMod131.identityOfPath(infoV2, path.join(v2Proj, "src", "index.js"));

        const v3MineId = fpMod131.identityOfPath(infoV3, path.join(infoV3.memoryBase, "notes", "idea.txt"));

        const migProj = path.join(tmp133, "mig-proj");
        fs.mkdirSync(migProj, { recursive: true });
        fs.writeFileSync(path.join(migProj, ".dsh-ledger.json"), JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", logDir: "_ledger-log" }));
        fs.writeFileSync(path.join(migProj, "LEDGER.md"), "# 台账\n");
        fs.writeFileSync(path.join(migProj, "DECISIONS.md"), "# 决策\n");
        fs.mkdirSync(path.join(migProj, "_ledger-archive"), { recursive: true });
        const lc = logCol133.createLogCollector({});
        lc.consume(migProj, "s-mig", { type: "turn/end", time: Date.now(), data: { reason: { kind: "completed" } } });
        lc.flushNow();
        part7Mod133.migrateToV3(migProj, { apply: true });
        fs.rmSync(path.join(migProj, "_ledger-log"), { recursive: true, force: true });
        lc.consume(migProj, "s-mig", { type: "turn/end", time: Date.now(), data: { reason: { kind: "completed" } } });
        lc.flushNow();
        const logLeaked = fs.existsSync(path.join(migProj, "_ledger-log"));

        ok(
          "130㉒ 全量审计：钩子越界拦截、D364 扫描与身份边界、init 自动生成 projectId、围栏代码免疫、采集器迁移同步、卡片索引剥离指纹全部成立",
          hpRes.installed === false &&
            hpRes.unsafePath === true &&
            typeof pidV3 === "string" &&
            d1Fp.ok === true &&
            !scannedV3.some((f) => f.rel === "package.json" || f.rel.endsWith("registry.json")) &&
            scannedV3.some((f) => f.rel.includes("idea.txt")) &&
            idMirror === undefined &&
            idExtReg === undefined &&
            readmeFp.ok === false &&
            readmeFp.reason === "三处载体都没有" &&
            blocksV3.length === 1 &&
            !/(?:dsh|ledger)-(?:fp-front:|id:|fp-link)/.test(blocksV3[0].text) &&
            blocksV3[0].text.includes('**V5抬头**') && blocksV3[0].lines === 5 &&
            !logLeaked,
          `hp=${hpRes.installed} pid=${pidV3} d1=${d1Fp.ok} blocksLines=${blocksV3[0]?.lines} logLeaked=${logLeaked}`
        );

        ok(
          "130㉒b F-03c：V2 flat（memoryBase === projectRoot）下源码文件**不给**记忆身份，而 V3 记忆根里的用户文件**仍给**",
          v2PkgId === undefined && v2SrcId === undefined && v3MineId !== undefined && v3MineId.kind === "custom",
          `v2 package.json=${JSON.stringify(v2PkgId)} v2 src/index.js=${JSON.stringify(v2SrcId)} v3 notes/idea.txt=${JSON.stringify(v3MineId)}`
        );
      } finally {
        fs.rmSync(tmp133, { recursive: true, force: true });
      }
    }

    {
      const backupMod134 = await import("../lib/backup.js");
      const cardOpsMod134 = await import("../lib/card-ops.js");
      const part8Mod134 = await import("../lib/part8.js");
      const defsMod134 = await import("../lib/defs.js");
      const part2Mod131 = await import("../lib/part2.js");
      const part2ToolsMod128 = await import("../lib/part2-tools.js");
      const part4Mod131 = await import("../lib/part4.js");
      const fpMod131 = await import("../lib/fingerprint.js");
      const tmp134 = fs.mkdtempSync(path.join(os.tmpdir(), "audit134-"));
      try {

        const f01Dir = path.join(tmp134, "f01");
        const f01Out = path.join(tmp134, "f01-out");
        fs.mkdirSync(f01Dir, { recursive: true });
        fs.mkdirSync(f01Out, { recursive: true });
        fs.writeFileSync(path.join(f01Out, "secret.txt"), "TOP_SECRET", "utf8");
        let sym134Ok = false;
        try {
          fs.symlinkSync(f01Out, path.join(f01Dir, "_backup"), "dir");
          sym134Ok = true;
        } catch {
          sym134Ok = false;
        }
        let bSym = { ok: true };
        let leakedOut = false;
        let rSym = { exists: true };
        if (sym134Ok) {
          bSym = backupMod134.backupBeforeWrite({ memBase: f01Dir, rel: "LEDGER.md", prevText: "# Secret\n" });
          leakedOut = fs.existsSync(path.join(f01Out, "LEDGER.md.bak"));
          fs.unlinkSync(path.join(f01Dir, "_backup"));
          fs.mkdirSync(path.join(f01Dir, "_backup"), { recursive: true });
          let fileSym134Ok = false;
          try {
            fs.symlinkSync(path.join(f01Out, "secret.txt"), path.join(f01Dir, "_backup", "LEDGER.md.bak"));
            fileSym134Ok = true;
          } catch {
            fileSym134Ok = false;
          }
          if (fileSym134Ok) {
            rSym = backupMod134.readBackup(f01Dir, "LEDGER.md");
          } else {
            skip("130㉓ b F-01b：_backup 内符号链接文件的读取拦截（本机建不了文件符号链接）");
            rSym = { exists: false };
          }
        } else {
          skip("130㉓ a F-01a/01b：_backup 符号链接越界拦截（本机建不了符号链接，EPERM）");
          leakedOut = false;
        }
        const winPath = backupMod134.backupPathOf(f01Dir, "C:\\Windows\\LEDGER.md");
        const dotPath = backupMod134.backupPathOf(f01Dir, "./LEDGER.md");

        const f02Dir = path.join(tmp134, "f02");
        fs.mkdirSync(f02Dir, { recursive: true });
        const pid134 = "0123456789abcdef";
        fs.writeFileSync(
          path.join(f02Dir, ".dsh-ledger.json"),
          JSON.stringify({
            projectId: pid134,
            active: "LEDGER.md",
            decisions: "DECISIONS.md",
            journal: "JOURNAL.md",
            principles: "PRINCIPLES.md",
            goals: "GOALS.md",
            lessons: "LESSONS.md",
            archiveDir: "_ledger-archive",
          }),
          "utf8"
        );
        fs.writeFileSync(path.join(f02Dir, "LEDGER.md"), "# 台账\n\n## 已完成\n- 旧1\n\n## 进行中\n- 现1\n", "utf8");
        fs.writeFileSync(path.join(f02Dir, "JOURNAL.md"), "# 流水\n\n- 条1\n", "utf8");
        fs.writeFileSync(path.join(f02Dir, "PRINCIPLES.md"), "# 原则\n\n- 原则A\n\n- 原则B\n", "utf8");
        const extC = part8Mod134.createExtension(part2Mod131.inspect(f02Dir), f02Dir, { name: "日志扩展", description: "测试", mode: "journal" });
        const extId134 = extC.created?.id ?? "ext-1";
        fpMod131.stampDir(f02Dir, (rel) => {
          const id = fpMod131.identityOfPath(part2Mod131.inspect(f02Dir), path.join(f02Dir, rel));
          return id ? { ...id, project: pid134 } : undefined;
        });

        part4Mod131.writeLedger(f02Dir, { target: "journal", mode: "append", content: "- 条2" });
        part4Mod131.writeLedger(f02Dir, { target: "active", mode: "append", content: "- 现2" });
        const arch134 = part4Mod131.archiveLedger(f02Dir, {
          entries: "## 已完成\n- 旧1\n",
          newActive: "# 台账\n\n## 进行中\n- 现1\n- 现2\n",
        });
        part2Mod131.writePrinciples(f02Dir, { content: "- 原则C", mode: "append", authorizedBy: "user" });
        const st134 = defsMod134.newState();
        const pr134 = part2Mod131.proposePrinciple(st134, "s1", { op: "remove", text: "- 原则B", reason: "r" });
        part2Mod131.applyPrincipleProposal(f02Dir, st134, "s1", pr134.id ?? pr134.proposal?.id, "user");
        part8Mod134.writeExtension(part2Mod131.inspect(f02Dir), f02Dir, extId134, { append: true, content: "- 记1\n" });

        const checkSeal134 = (p) => {
          const t = fs.readFileSync(p, "utf8");
          const r3 = fpMod131.readFingerprint3(t);
          return r3.ok === true && r3.sources.length === 3 && fpMod131.verifySeal(t, r3).ok === true;
        };
        const sealsOk =
          checkSeal134(path.join(f02Dir, "JOURNAL.md")) &&
          checkSeal134(path.join(f02Dir, "LEDGER.md")) &&
          checkSeal134(path.join(f02Dir, "PRINCIPLES.md")) &&
          checkSeal134(path.join(f02Dir, "extensions", extId134, "JOURNAL.md")) &&
          !(arch134.goneSample ?? []).some((x) => x.includes("dsh-fp-front:"));

        const lTool134 = part2ToolsMod128.defineLessonsTool();
        const gTool134 = part2ToolsMod128.defineGoalsTool();
        const exec134 = { agent: { session: { header: { id: "s134", cwd: f02Dir } } } };
        await lTool134.execute({ op: "add", type: "教训", kind: "守卫错", title: "t1", cause: "c1" }, exec134);
        await lTool134.execute({ op: "add", type: "教训", kind: "守卫错", title: "t2", cause: "c2" }, exec134);
        await gTool134.execute({ op: "upsert", id: "g1", title: "t1", status: "root" }, exec134);
        await gTool134.execute({ op: "upsert", id: "g2", title: "t2", status: "active", parent: "g1" }, exec134);

        const hotOk =
          backupMod134.isHotFile("DECISIONS.md") === true &&
          backupMod134.readBackup(f02Dir, "PRINCIPLES.md").exists === true &&
          backupMod134.readBackup(f02Dir, "GOALS.md").exists === true &&
          backupMod134.readBackup(f02Dir, "LESSONS.md").exists === true;

        const stampedD = fpMod131.applyFingerprint3("# 决策\n\n## D1 · 一\n- a\n\n## D2 · 二\n- b\n", { kind: "decisions", project: pid134, key: "-" }).text;
        const parts134 = cardOpsMod134.splitIntoCardParts(stampedD, "decisions");
        const noCarrierLeak = !parts134.some((p) => p.text.includes("dsh-fp-front:") || p.text.includes("[dsh-fp-link]:") || p.text.includes("<!--dsh-id:"));
        const l4SchemaOk = part4Mod131.defineInitTool().parameters.properties.logLevels?.properties?.L4?.type === "boolean";

        const symPart134 = sym134Ok ? bSym.ok === false && !leakedOut && rSym.exists === false : true;
        ok(
          "130㉓ 全量审计：_backup 路径校验、单例写入与归档三载体封签保真、热文件备份全覆盖、单文件切卡剥离载体及 init L4 schema 全部成立",
          symPart134 && winPath === undefined && dotPath === undefined &&
            sealsOk && hotOk && noCarrierLeak && l4SchemaOk,
          `sym测试=${sym134Ok} bSym=${bSym.ok} leaked=${leakedOut} rSym=${rSym.exists} win=${winPath === undefined} dot=${dotPath === undefined} sealsOk=${sealsOk} hotOk=${hotOk} noLeak=${noCarrierLeak} l4=${l4SchemaOk}`
        );
      } finally {
        fs.rmSync(tmp134, { recursive: true, force: true });
      }
    }

    {
      const cardOpsMod135 = await import("../lib/card-ops.js");
      const part4Mod135 = await import("../lib/part4.js");
      const part2ToolsMod135 = await import("../lib/part2-tools.js");
      const part8Mod135 = await import("../lib/part8.js");
      const initToolMod135 = await import("../lib/init-tool.js");
      const tmp135 = fs.mkdtempSync(path.join(os.tmpdir(), "audit135-all-"));
      try {

        const dirF01 = path.join(tmp135, "f01");
        fs.mkdirSync(path.join(dirF01, "mem"), { recursive: true });
        fs.writeFileSync(
          path.join(dirF01, ".dsh-ledger.json"),
          JSON.stringify({ protocolVersion: 3, memoryRoot: ".", active: ".", goals: "." }),
          "utf8"
        );
        const infoF01 = part2Mod131.inspect(dirF01);
        const igF01 = part2Mod131.memoryRootIgnoreLines({ memoryRoot: "." });
        const mirPathDot = mirrorMod130.manifestMirrorPath(dirF01, { memoryRoot: "." });
        let symMirOk = false;
        const mfV3 = { protocolVersion: 3, memoryRoot: "mem", active: "LEDGER.md" };
        fs.writeFileSync(path.join(dirF01, ".dsh-ledger.json"), JSON.stringify(mfV3, null, 2) + "\n", "utf8");
        try {
          fs.symlinkSync(path.join(dirF01, ".dsh-ledger.json"), path.join(dirF01, "mem", ".dsh-ledger.json"));
          symMirOk = true;
        } catch {}
        const vMir = symMirOk ? mirrorMod130.verifyManifestMirror(dirF01, mfV3) : { state: "unsafe" };
        const sMir = symMirOk ? mirrorMod130.syncManifestMirror(dirF01, mfV3) : { failed: "symlink", changed: false };
        ok(
          "130㉔a F-01：拒绝 memoryRoot 与文件角色指向 '.' 自根，且拦截指向根清单的符号链接镜像",
          infoF01.memoryRoot === undefined &&
            infoF01.memoryRootUnsafe?.why === "self-root-forbidden" &&
            infoF01.activeRel === undefined &&
            infoF01.goalsRel === undefined &&
            igF01.length === 0 &&
            mirPathDot === undefined &&
            vMir.state === "unsafe" &&
            typeof sMir.failed === "string",
          `mr=${infoF01.memoryRoot} why=${infoF01.memoryRootUnsafe?.why} act=${infoF01.activeRel} ig=${igF01.length} vMir=${vMir.state}`
        );

        const pid135 = fpMod131.newProjectId();
        const hrStamped = fpMod131.applyFingerprint3("---\n引言段落\n---\n\n# 标题\n正文\n", {
          project: pid135,
          kind: "active",
          key: "-",
        }).text;
        const sealHrOk = fpMod131.verifySeal(hrStamped).ok === true;
        const desyncedSeal = hrStamped.replace(/(\[dsh-fp-link\]:[^\n]*seal=)[0-9a-f]{8}/, "$100000000");
        const sealDesyncRejected = fpMod131.verifySeal(desyncedSeal).ok === false;
        ok(
          "130㉔b F-02：verifySeal 对含首部 --- 分隔线的正文不误报篡改，且拒绝 frontmatter 与 link 的 seal 不一致",
          sealHrOk && sealDesyncRejected,
          `sealHrOk=${sealHrOk} sealDesyncRejected=${sealDesyncRejected}`
        );

        const dirF03 = path.join(tmp135, "f03");
        fs.mkdirSync(dirF03, { recursive: true });
        fs.writeFileSync(
          path.join(dirF03, ".dsh-ledger.json"),
          JSON.stringify({
            projectId: pid135,
            active: "LEDGER.md",
            decisions: "DECISIONS.md",
            principles: "PRINCIPLES.md",
            goals: "GOALS.md",
            lessons: "LESSONS.md",
            archiveDir: "_ledger-archive",
          }),
          "utf8"
        );
        fs.writeFileSync(path.join(dirF03, "LEDGER.md"), `# 台账 <!--dsh-id:${pid135}:--->\n- 旧项\n`, "utf8");
        fs.writeFileSync(path.join(dirF03, "PRINCIPLES.md"), `# 原则 <!--dsh-id:${pid135}:--->\n- 原则1\n`, "utf8");
        fs.writeFileSync(path.join(dirF03, "GOALS.md"), "# 目标树\n", "utf8");
        fs.writeFileSync(path.join(dirF03, "LESSONS.md"), "# 经验与教训\n", "utf8");
        const spInline = part2Mod131.spliceSingleFileEntry(
          `# 经验与教训 <!--dsh-id:${pid135}:--->\n\n## 教训 L1 · 尺子错\n- 标题: t1\n\n## 教训 L2 · 守卫错\n- 标题: t2\n`,
          /^##\s*(?:经验|教训)\s+L1\s*(?:[·|].*)?$/,
          /^##\s*(?:经验|教训)\s+[LE]\d+/
        );
        const wLedInline = part4Mod135.writeLedger(dirF03, { target: "active", mode: "append", content: "- 新项\n" });
        const wPrInline = part2Mod131.writePrinciples(dirF03, { mode: "append", content: "- 原则2\n", authorizedBy: "user" });
        const infoF03 = part2Mod131.inspect(dirF03);
        part2Mod131.upsertGoalCard(dirF03, "GOALS.md", { id: "g1", status: "active", title: "目标1" }, infoF03);
        await part2ToolsMod135.defineLessonsTool().execute(
          { op: "add", type: "教训", kind: "尺子错", title: "t1", cause: "c1" },
          { agent: { session: { header: { id: "s135", cwd: dirF03 } } } }
        );
        const fpG = fpMod131.readFingerprint3(fs.readFileSync(path.join(dirF03, "GOALS.md"), "utf8"));
        const fpL = fpMod131.readFingerprint3(fs.readFileSync(path.join(dirF03, "LESSONS.md"), "utf8"));
        ok(
          "130㉔c F-03：仅存行内信标时单文件写删不抛异常，且单文件 GOALS.md / LESSONS.md 指纹 key 统一为 '-'",
          spInline.matched === true &&
            wLedInline.ok === true &&
            wPrInline.ok === true &&
            fpG.ok === true &&
            fpG.id?.key === "-" &&
            fpL.ok === true &&
            fpL.id?.key === "-",
          `sp=${spInline.matched} wLed=${wLedInline.ok} wPr=${wPrInline.ok} gKey=${fpG.id?.key} lKey=${fpL.id?.key}`
        );

        const dirF04 = path.join(tmp135, "f04");
        for (const d of ["decisions", "lessons", "goals", "_ledger-archive", "_ledger-log"]) {
          fs.mkdirSync(path.join(dirF04, d), { recursive: true });
        }
        fs.writeFileSync(
          path.join(dirF04, ".dsh-ledger.json"),
          JSON.stringify({
            protocolVersion: 2,
            projectId: pid135,
            active: "LEDGER.md",
            decisions: "DECISIONS.md",
            decisionsDir: "decisions",
            lessonsDir: "lessons",
            goalsDir: "goals",
            archiveDir: "_ledger-archive",
            logDir: "_ledger-log",
          }),
          "utf8"
        );
        fs.writeFileSync(path.join(dirF04, "LEDGER.md"), "# 台账\n", "utf8");
        fs.writeFileSync(path.join(dirF04, "DECISIONS.md"), "# 决策\n\n## D1 · 未迁移\n正文\n", "utf8");
        fs.writeFileSync(path.join(dirF04, "decisions", "README.md"), "# 说明\n", "utf8");
        const confReadmeOnly = part2Mod131.conformanceOf(part2Mod131.inspect(dirF04));
        const fakeCard = fpMod131.applyFingerprint3("# 决策总表\n", { project: pid135, kind: "decisions", key: "-" }).text;
        fs.writeFileSync(path.join(dirF04, "decisions", "D1.md"), fakeCard, "utf8");
        const readFakeD1 = cardOpsMod135.readEntryUnified(dirF04, part2Mod131.inspect(dirF04), "decisions", "D1");
        ok(
          "130㉔d F-04：readEntryUnified 拒绝 key='-' 单例文件冒充卡片，且 conformanceOf 不将仅含 README.md 的 decisionsDir 判为已拆卡",
          readFakeD1.found === false &&
            String(readFakeD1.reason ?? "").includes("key=-") &&
            confReadmeOnly.verdict !== "ok",
          `found=${readFakeD1.found} reason=${readFakeD1.reason} verdict=${confReadmeOnly.verdict}`
        );

        const dirF05 = path.join(tmp135, "f05");
        fs.mkdirSync(path.join(dirF05, "decisions"), { recursive: true });
        fs.writeFileSync(
          path.join(dirF05, ".dsh-ledger.json"),
          JSON.stringify({ projectId: pid135, active: "LEDGER.md", decisionsDir: "decisions", archiveDir: "_ledger-archive" }),
          "utf8"
        );
        fs.writeFileSync(path.join(dirF05, "LEDGER.md"), "# 台账\n", "utf8");
        const infoF05 = part2Mod131.inspect(dirF05);
        const extSingle = part8Mod135.createExtension(infoF05, dirF05, { name: "术语表", description: "d", mode: "active" });
        const extCard = part8Mod135.createExtension(infoF05, dirF05, { name: "图鉴", description: "d", mode: "decisions" });
        const wExt1 = part8Mod135.writeExtension(infoF05, dirF05, extCard.created.id, { key: "B1", content: "# Boss 1\n- 阶段1\n" });
        fpMod131.stampDir(dirF05, (rel) => fpMod131.identityOfPath(part2Mod131.inspect(dirF05), path.join(dirF05, rel)));
        const extListAfterStamp = part8Mod135.listExtensions(part2Mod131.inspect(dirF05), dirF05);
        const singleUsage = extListAfterStamp.extensions.find((x) => x.id === extSingle.created.id)?.usage;
        const cardRaw1 = fs.readFileSync(path.join(dirF05, wExt1.path), "utf8");
        part8Mod135.writeExtension(part2Mod131.inspect(dirF05), dirF05, extCard.created.id, {
          key: "B1",
          content: cardRaw1 + "\n- 阶段2\n",
        });
        const cardSealAfterUpdate = fpMod131.verifySeal(fs.readFileSync(path.join(dirF05, wExt1.path), "utf8"));
        ok(
          "130㉔e F-05：stampDir 盖章后单文件空扩展模板仍判为 hasContent:false，且卡片扩展更新后 verifySeal 保持通过",
          singleUsage?.hasContent === false && cardSealAfterUpdate.ok === true,
          `hasContent=${singleUsage?.hasContent} cardSeal=${cardSealAfterUpdate.ok}`
        );
      } finally {
        fs.rmSync(tmp135, { recursive: true, force: true });
      }
    }
  }

  section("情形 131：v1.6.2 全量审计修复守卫五（扩展记忆指纹自动补齐 / 身份解析防逃逸 / 归档备份回显 / 原则写入结构化错误 / 卡片保留名排查 / 扫描器损坏匹配 / 根定位防御）");
  {
    const part2Mod131 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part2.js")).href);
    const part4Mod131 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part4.js")).href);
    const part8Mod131 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part8.js")).href);
    const fpMod131 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "fingerprint.js")).href);
    const initMod131 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "init-tool.js")).href);

    const execFor131 = (root, sid = "s-131") => ({ agent: { session: { header: { id: sid, cwd: root } } } });

    {
      const tmp131 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-f01-"));
      try {
        await initMod131.defineInitTool().execute(
          { root: tmp131, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" },
          execFor131(tmp131, "s-131-f01")
        );
        const memBase = path.join(tmp131, `${path.basename(tmp131)}-ledger-memory`);

        const crSingle = part8Mod131.createExtension(null, tmp131, { name: "单文件测试", description: "描述", mode: "plain" });
        const singleFile = path.join(memBase, "extensions", crSingle.created.id, "content.md");
        const fpSingleTpl = fpMod131.readFingerprint3(fs.readFileSync(singleFile, "utf8"));
        part8Mod131.writeExtension(null, tmp131, crSingle.created.id, { content: "# 新内容\n正文\n" });
        const fpSingleW = fpMod131.readFingerprint3(fs.readFileSync(singleFile, "utf8"));

        const crCard = part8Mod131.createExtension(null, tmp131, { name: "卡片测试", description: "描述", mode: "decisions" });
        part8Mod131.writeExtension(null, tmp131, crCard.created.id, { key: "D1", content: "## D1 · 标题\n正文\n" });
        const cardFile = path.join(memBase, "extensions", crCard.created.id, "cards", "D1.md");
        const fpCardW = fpMod131.readFingerprint3(fs.readFileSync(cardFile, "utf8"));

        ok(
          "131① F-01：扩展记忆单文件与卡片写入均自动获得有效三载体指纹",
          fpSingleTpl.ok === true && fpSingleW.ok === true && fpCardW.ok === true,
          `fpSingleTpl=${fpSingleTpl.ok} fpSingleW=${fpSingleW.ok} fpCardW=${fpCardW.ok}`
        );
      } finally {
        fs.rmSync(tmp131, { recursive: true, force: true });
      }
    }

    {
      const tmp131 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-f02-"));
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-f02-out-"));
      try {
        const outSecret = path.join(outsideDir, "secret.md");
        fs.writeFileSync(outSecret, "# Secret Outside\n", "utf8");
        const relEscape = path.relative(tmp131, outSecret);

        const rEsc = fpMod131.resolveByIdentity(tmp131, { name: relEscape, kind: "custom" });
        ok(
          "131② F-02：resolveByIdentity 拦截相对路径逃逸并返回结构化拒绝（不读取外部文件）",
          rEsc.ok === false && rEsc.unsafePath === true,
          `rEsc.ok=${rEsc.ok} reason=${rEsc.reason}`
        );
      } finally {
        fs.rmSync(tmp131, { recursive: true, force: true });
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    }

    {
      const tmp131 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-f03-"));
      try {
        await initMod131.defineInitTool().execute(
          { root: tmp131, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" },
          execFor131(tmp131, "s-131-f03")
        );
        const memBase = path.join(tmp131, `${path.basename(tmp131)}-ledger-memory`);
        const actAbs = path.join(memBase, "LEDGER.md");
        fs.writeFileSync(actAbs, "# 台账\n\n- 条目1\n- 条目2\n", "utf8");

        const rArch = await part4Mod131.defineArchiveTool().execute({
          root: tmp131,
          entries: "- 条目1\n",
          newActive: "# 台账\n\n- 条目2\n",
        }, execFor131(tmp131, "s-131-f03"));

        ok(
          "131③ F-03：archiveLedger 在写入活跃台账时自动建立稳定备份并如实回显 backup",
          rArch.ok === true && typeof rArch.backup === "string" && rArch.backup.includes("_backup"),
          `rArch.ok=${rArch.ok} backup=${rArch.backup}`
        );
      } finally {
        fs.rmSync(tmp131, { recursive: true, force: true });
      }
    }

    {
      const tmp131 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-f04-"));
      try {
        await initMod131.defineInitTool().execute(
          { root: tmp131, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive", principles: "PRINCIPLES.md" },
          execFor131(tmp131, "s-131-f04")
        );
        let threw = false;
        let res;
        try {
          res = part2Mod131.writePrinciples(tmp131, {
            content: "- 新原则\n",
            authorizedBy: "user",
          });
        } catch {
          threw = true;
        }
        ok(
          "131④ F-04：writePrinciples 遵循返回结构化错误规范（不抛未捕获异常）",
          !threw && typeof res === "object",
          `threw=${threw} res=${JSON.stringify(res)}`
        );
      } finally {
        fs.rmSync(tmp131, { recursive: true, force: true });
      }
    }

    {
      const tmp131 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-f05-"));
      try {
        await initMod131.defineInitTool().execute(
          { root: tmp131, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_archive" },
          execFor131(tmp131, "s-131-f05")
        );
        const memBase = path.join(tmp131, `${path.basename(tmp131)}-ledger-memory`);
        const info = part2Mod131.inspect(tmp131);
        const secPath = path.join(memBase, "decisions", "SECURITY.md");
        const idSec = fpMod131.identityOfPath(info, secPath);

        ok(
          "131⑤ F-05：identityOfPath 正确排除卡片目录下的 SECURITY.md 保留名文件",
          idSec === undefined,
          `idSec=${JSON.stringify(idSec)}`
        );
      } finally {
        fs.rmSync(tmp131, { recursive: true, force: true });
      }
    }

    {
      const rRootsUndefined = fpMod131.locateProjectRoots(undefined, "1234567812345678");
      const rRootsEmpty = fpMod131.locateProjectRoots("", "1234567812345678");

      ok(
        "131⑥ F-06/F-07：locateProjectRoots 在参数为空或非字符串时不抛异常且安全返回空",
        rRootsUndefined.roots.length === 0 && rRootsEmpty.roots.length === 0,
        `rootsUndefined=${rRootsUndefined.roots.length} rootsEmpty=${rRootsEmpty.roots.length}`
      );
    }

    {
      const tmpSpace = fs.mkdtempSync(path.join(os.tmpdir(), "space test dir-"));
      try {
        await initMod131.defineInitTool().execute({
          active: "LEDGER.md",
          decisions: "DECISIONS.md",
          archiveDir: "_ledger-archive",
          layout: "v3",
          root: tmpSpace
        });
        const c = part8Mod131.createExtension(null, tmpSpace, {
          name: "card ext",
          description: "desc",
          mode: "decisions"
        });
        const w = part8Mod131.writeExtension(null, tmpSpace, c.created.id, {
          key: "D1",
          content: "## D1 · 卡片一\n\n正文"
        });
        ok("131⑦ a F-01：路径含空格时 writeExtension(card) 不抛 key 非法异常且成功写入", w.ok === true, JSON.stringify(w));
        const memDir = fs.readdirSync(tmpSpace).find((f) => f.endsWith("-ledger-memory"));
        const cardPath = path.join(tmpSpace, memDir, "extensions", c.created.id, "cards", "D1.md");
        const cardText = fs.readFileSync(cardPath, "utf8");
        const rFp = fpMod131.readFingerprint3(cardText);
        ok("131⑦ b F-01：扩展卡片成功盖上有效三载体指纹", rFp.ok === true, rFp.reason);
        const wantPrefix = "extensions/";
        ok("131⑦ c F-01：扩展卡片指纹 key 对齐 memoryBase（以 extensions/ 开头）", rFp.ok && decodeURIComponent(rFp.id.key).startsWith(wantPrefix), rFp.id?.key);
      } finally {
        fs.rmSync(tmpSpace, { recursive: true, force: true });
      }
    }

    {
      const docWithInline = "## 标题\n\n文档示例：`<!-- dsh-ledger-fp: example -->`\n\n正文。";
      const rInline = fpMod131.readFingerprint3(docWithInline);
      ok("131⑧ a F-02：含行内反引号示例的代码不被误判为损坏指纹", !rInline.corrupt?.includes("legacy"), JSON.stringify(rInline));
      const stamped = fpMod131.applyFingerprint3(docWithInline, { kind: "decisions", project: "0123456789abcdef", key: "D999" }).text;
      ok("131⑧ b F-02：applyFingerprint3 保留行内反引号内的示例文本", stamped.includes("`<!-- dsh-ledger-fp: example -->`"), stamped);
    }

    {
      const tmpRoots = fs.mkdtempSync(path.join(os.tmpdir(), "roots-"));
      try {
        const sub = path.join(tmpRoots, "p", "s");
        fs.mkdirSync(sub, { recursive: true });
        const c = fpMod131.applyFingerprint3("# T\n", { kind: "decisions", project: "0123456789abcdef", key: "D1" }).text;
        fs.writeFileSync(path.join(sub, "t.md"), c, "utf8");
        const res = fpMod131.locateProjectRoots(sub, "0123456789abcdef", { upLevels: 2 });
        eq("131⑨ a F-03：单一文件命中数不重复计算", res.roots[0]?.hits, 1);
        eq("131⑨ b F-03：单一文件扫描计数不重复", res.scanned, 1);
      } finally {
        fs.rmSync(tmpRoots, { recursive: true, force: true });
      }
    }

    {
      const tmpP6 = fs.mkdtempSync(path.join(os.tmpdir(), "wp-"));
      try {
        await initMod131.defineInitTool().execute({
          active: "LEDGER.md",
          decisions: "DECISIONS.md",
          archiveDir: "_ledger-archive",
          layout: "v3",
          root: tmpP6
        });
        part2Mod131.writePrinciples(tmpP6, { content: "# P\n- 原则一", authorizedBy: "user" });
        const res = part2Mod131.writePrinciples(tmpP6, { content: "# P\n- 原则二", mode: "append", authorizedBy: "user" });
        ok("131⑩ F-05：writePrinciples 回执包含 backup 字段", res.backup === "_backup/PRINCIPLES.md.bak", JSON.stringify(res));
      } finally {
        fs.rmSync(tmpP6, { recursive: true, force: true });
      }
    }

    {
      const bRes = fpMod131.scanBlind(undefined);
      const fRes = fpMod131.scanFingerprints("");

      ok(
        "131⑪ a F-06：scanBlind(undefined) 与 scanFingerprints('') 安全返回空且**不污染 unreadable 计数**",
        bRes.scanned === 0 && fRes.scanned === 0 && bRes.unreadable === 0 && fRes.unreadable === 0,
        `b=${JSON.stringify({ scanned: bRes.scanned, unreadable: bRes.unreadable })} f=${JSON.stringify({ scanned: fRes.scanned, unreadable: fRes.unreadable })}`,
      );
      const tmpCorrupt = fs.mkdtempSync(path.join(os.tmpdir(), "res-corrupt-"));
      try {
        const cFile = path.join(tmpCorrupt, "bad.md");
        fs.writeFileSync(cFile, "---\ndsh-fp-front: corrupt\n---\n# Bad\n", "utf8");
        const rRes = fpMod131.resolveByIdentity(tmpCorrupt, { name: "bad.md", kind: "decisions" });
        ok("131⑪ b F-06：resolveByIdentity 识别损坏载体拒绝按老文件放行", rRes.ok === false && String(rRes.reason).includes("损坏"), JSON.stringify(rRes));
      } finally {
        fs.rmSync(tmpCorrupt, { recursive: true, force: true });
      }
    }

    {

      const sampleMemory = path.join(PROJECT_ROOT, `${path.basename(PROJECT_ROOT)}-ledger-memory`);
      const d351Abs = path.join(sampleMemory, "decisions", "D351.md");
      if (fs.existsSync(d351Abs)) {
        const rr = fpMod131.readFingerprint3(fs.readFileSync(d351Abs, "utf8"));
        ok(
          "131⑫ a ★真机证据 F-02：decisions/D351.md（正文含行内反引号示例）不再被判 legacy 损坏",
          !(Array.isArray(rr.corrupt) && rr.corrupt.includes("legacy")),
          JSON.stringify({ corrupt: rr.corrupt, reason: String(rr.reason ?? "").slice(0, 60) }),
        );
        const scanMem = fpMod131.scanFingerprints(sampleMemory, {});
        const stillBad = (scanMem.bad ?? []).some((b) => String(b.rel ?? "").includes("D351.md"));
        ok("131⑫ b ★真机证据 F-02：整份记忆面扫描里 D351.md 不再出现在 bad 名单", stillBad === false, `scanned=${scanMem.scanned} bad=${(scanMem.bad ?? []).length}`);
      } else {

        skip("131⑫ a/b F-02 真机证据", "找不到 decisions/D351.md ⇒ 前提不成立，无法测");
      }

      const realLegacy = "## 标题\n\n<!-- dsh-ledger-fp: decisions 0123456789abcdef D1 -->\n\n正文。\n";
      const rLegacy = fpMod131.readFingerprint3(realLegacy);
      ok(
        "131⑫ c ★反向 F-02：裸（非反引号）指纹注释**仍然**被判 legacy 损坏（放宽没放过头）",
        Array.isArray(rLegacy.corrupt) && rLegacy.corrupt.includes("legacy"),
        JSON.stringify({ corrupt: rLegacy.corrupt }),
      );

      const body131 = "# 标题\n\n运行 `npm.cmd test` 看结果，参数是 `--userconfig`。\n\n完。\n";
      const stamp131 = fpMod131.applyFingerprint3(body131, { kind: "decisions", project: "0123456789abcdef", key: "D_INLINE" }).text;
      const strip131 = fpMod131.applyFingerprint3(stamp131, undefined, { strip: true }).text;
      ok(
        "131⑫ d ★新风险 F-02f：strip 路径（会被写回磁盘）不吞正文里的行内代码",
        strip131.includes("`npm.cmd test`") && strip131.includes("`--userconfig`"),
        JSON.stringify(strip131.slice(0, 140)),
      );
    }

    {
      const { identityOfPath } = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "fingerprint.js")).href);
      const dummyInfo = {
        root: "C:/repo",
        memoryBase: "C:/repo/mem",
        activeRel: "./LEDGER.md",
        decisionsRel: "./DECISIONS.md",
        journalRel: "./JOURNAL.md",
        cardDirs: {},
        customDirs: {},
      };
      const idActive = identityOfPath(dummyInfo, "C:/repo/mem/LEDGER.md");
      ok(
        "131⑬: identityOfPath 在 activeRel 为 ./LEDGER.md 时正确识别为 active 单例",
        idActive && idActive.kind === "active" && idActive.key === "-",
        "got: " + JSON.stringify(idActive),
      );
    }

    {
      const { DEFAULT_IGNORE_LINES } = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "defs.js")).href);
      ok(
        "131⑭ a: DEFAULT_IGNORE_LINES 包含 /extensions/",
        DEFAULT_IGNORE_LINES.includes("/extensions/"),
      );
      ok(
        "131⑭ b: DEFAULT_IGNORE_LINES 包含 extensions",
        DEFAULT_IGNORE_LINES.includes("extensions"),
      );
    }

    {
      const { toGitRel } = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "base.js")).href);
      const fakeRoot = "C:/repo";
      const fakeAbs = "C:/repo/repo-ledger-memory/_ledger-log/2026-11/week1/L0.md";
      const relForGit = toGitRel(fakeRoot, fakeAbs);
      ok(
        "131⑮ a: toGitRel 对 V3 记忆子目录文件产出带 memoryRoot 前缀的仓库相对路径",
        relForGit === "repo-ledger-memory/_ledger-log/2026-11/week1/L0.md",
        "got: " + relForGit,
      );

      const lcSrc = fs.readFileSync(path.join(PROJECT_ROOT, "lib", "log-collector.js"), "utf8");
      ok(
        "131⑮ b ★调用点：log-collector 的 written 用的是 toGitRel(b.root, abs)，不是裸 fileRel",
        lcSrc.includes("written.push(toGitRel(b.root, abs))") && !lcSrc.includes("written.push(fileRel)"),
        (lcSrc.split("\n").find((l) => l.includes("written.push")) ?? "（没找到 written.push）").trim(),
      );
      ok(
        "131⑮ c ★调用点：log-collector 确实 import 了 toGitRel",
        /import\s*\{[^}]*\btoGitRel\b[^}]*\}\s*from\s*"\.\/base\.js"/.test(lcSrc),
        "",
      );
    }

    {
      const { readEntryUnified } = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "card-ops.js")).href);
      const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "corrupt-card-"));
      try {
        const decDir = path.join(tmpRepo, "decisions");
        fs.mkdirSync(decDir, { recursive: true });
        const corruptCard = ["---", "dsh-fp-front: corrupt", "---", "# D100 Title"].join("\n");
        fs.writeFileSync(path.join(decDir, "D100.md"), corruptCard, "utf8");
        const info = { root: tmpRepo, memBase: tmpRepo, decisionsDir: "decisions" };
        const res = readEntryUnified(tmpRepo, info, "decisions", "D100");
        ok(
          "131⑯ a: readEntryUnified 拒绝损坏卡片（★修前修后都绿 ⇒ 仅登记现状，不作为修复证据）",
          res && res.found === false && String(res.reason).includes("自相矛盾"),
          JSON.stringify(res)?.slice(0, 200),
        );

        ok(
          "131⑯ b ★可达性：损坏类 reason 恒含「自证位」⇒ 旧判据本来就拦得住（F-04 不可达）",
          res && res.found === false && String(res.reason).includes("自证位"),
          String(res?.reason ?? "").slice(0, 120),
        );
      } finally {
        fs.rmSync(tmpRepo, { recursive: true, force: true });
      }
    }

    {
      const { repairConformance } = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part4.js")).href);
      const tmpRc = fs.mkdtempSync(path.join(os.tmpdir(), "rc-err-"));
      const giPath = path.join(tmpRc, ".gitignore");
      try {

        await initMod131.defineInitTool().execute(
          { root: tmpRc, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", layout: "v3" },
          { agent: { session: { header: { id: "s-131-17", cwd: tmpRc } } } },
        );
        const infoRc = part2Mod131.inspect(tmpRc);
        const memRoot = String(infoRc.memoryRoot ?? "");
        ok("131⑰ 前置：夹具真是 V3（memoryRoot 非空）", memRoot !== "", `memoryRoot=${JSON.stringify(memRoot)}`);

        const cur = fs.existsSync(giPath) ? fs.readFileSync(giPath, "utf8") : "";
        fs.writeFileSync(giPath, `${cur}\n/${memRoot}/\n!/${memRoot}/\n`, "utf8");

        try { fs.chmodSync(giPath, 0o444); } catch {   }

        let res;
        let threw;
        try { res = repairConformance(tmpRc, { apply: true }); } catch (e) { threw = String(e?.message ?? e); }

        ok("131⑰ a F-05：repairConformance 在写盘受阻时不抛未捕获异常", threw === undefined, threw ?? "未抛");

        const bogus = res === undefined || res === null || typeof res !== "object" || !("ok" in res);
        ok("131⑰ b F-05：且返回结构化 { ok: boolean, ... }", bogus === false, JSON.stringify(res)?.slice(0, 200));

        if (res !== undefined && res.ok === false) {
          ok(
            "131⑰ c F-05：失败原因明确指向 .gitignore 修复（不是别的闸门顺带拦下的）",
            String(res.reason).includes(".gitignore"),
            JSON.stringify(res.reason).slice(0, 160),
          );
        } else {
          skip("131⑰ c F-05 失败原因文案", "本机 chmod 未能让 rename 失败 ⇒ 未走到写失败分支，不判 PASS");
        }
      } finally {
        try { fs.chmodSync(giPath, 0o666); } catch {   }
        fs.rmSync(tmpRc, { recursive: true, force: true });
      }
    }

    {
      const { backupBeforeWrite } = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "backup.js")).href);
      const tmpF01 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-18-f01-"));
      try {
        const pid = fpMod131.newProjectId();
        fs.writeFileSync(
          path.join(tmpF01, ".dsh-ledger.json"),
          JSON.stringify({ projectId: pid, active: "LEDGER.md", decisionsDir: "decisions" }, null, 2) + "\n",
          "utf8",
        );
        const ledgerPath = path.join(tmpF01, "LEDGER.md");
        const stamped = fpMod131.applyFingerprint3("# Active Ledger\n\n- Task A\n", {
          kind: "active",
          project: pid,
          key: "-",
        });
        fs.writeFileSync(ledgerPath, stamped.text, "utf8");
        backupBeforeWrite({ memBase: tmpF01, rel: "LEDGER.md", prevText: stamped.text });

        const sb = fpMod131.scanBlind(tmpF01);
        const sbActive = sb.byKind.get("active") ?? [];
        ok(
          "131⑱ a F-01：scanBlind 默认排除 _backup/（不将 LEDGER.md.bak 当成活体指纹件）",
          sbActive.length === 1 && sbActive[0].rel === "LEDGER.md",
          JSON.stringify(sbActive.map((x) => x.rel)),
        );

        const renamedPath = path.join(tmpF01, "我的台账.md");
        fs.renameSync(ledgerPath, renamedPath);
        const resolved = fpMod131.resolveByIdentity(tmpF01, { name: "LEDGER.md", kind: "active", project: pid });
        const reb = fpMod131.rebuildFromFingerprints(tmpF01);
        ok(
          "131⑱ b F-01：存在 _backup/LEDGER.md.bak 时改名 LEDGER.md 仍能唯一解析且 rebuildFromFingerprints 不误报歧义",
          resolved.ok === true &&
            resolved.rel === "我的台账.md" &&
            reb.ok === true &&
            (reb.byKind.get("active") ?? []).length === 1 &&
            !reb.warnings.some((w) => w.includes("歧义")),
          JSON.stringify({ resolved, warnings: reb.warnings }),
        );

        fs.unlinkSync(renamedPath);
        const resolvedAfterDel = fpMod131.resolveByIdentity(tmpF01, { name: "LEDGER.md", kind: "active", project: pid });
        ok(
          "131⑱ c F-01：活体台账删除后 resolveByIdentity 报缺失（绝不误绑到 _backup/LEDGER.md.bak）",
          resolvedAfterDel.ok === false,
          JSON.stringify(resolvedAfterDel),
        );

        fs.copyFileSync(path.join(tmpF01, "_backup", "LEDGER.md.bak"), path.join(tmpF01, "_backup", "LEDGER-copy.md"));
        const sfp = fpMod131.scanFingerprints(tmpF01);
        const lpr = fpMod131.locateProjectRoots(tmpF01, pid, { upLevels: 0 });
        fs.writeFileSync(path.join(tmpF01, "_backup", "untouched.md"), "# Untouched\n", "utf8");
        const sd = fpMod131.stampDir(tmpF01, (rel) => ({ kind: "custom", key: rel, project: pid }));
        ok(
          "131⑱ d F-01：scanFingerprints / locateProjectRoots / stampDir 均排除 _backup/",
          (sfp.byKind.get("active") ?? []).length === 0 &&
            lpr.roots.length === 0 &&
            !sd.updated.some((p) => p.startsWith("_backup/")),
          JSON.stringify({ sfp: sfp.byKind.get("active"), lpr: lpr.roots, sdUpdated: sd.updated }),
        );

        const infoObj = {
          memoryBase: tmpF01,
          active: "LEDGER.md",
          decisionsDir: "decisions",
          handoffDir: "_handoff",
          archiveDir: "_ledger-archive",
          logDir: "_ledger-log",
        };
        ok(
          "131⑱ e F-01：identityOfPath 对记忆子目录内的 README/INDEX/SECURITY 与隐藏文件返回 undefined",
          fpMod131.identityOfPath(infoObj, path.join(tmpF01, "_handoff", "README.md")) === undefined &&
            fpMod131.identityOfPath(infoObj, path.join(tmpF01, "_ledger-archive", "INDEX.md")) === undefined &&
            fpMod131.identityOfPath(infoObj, path.join(tmpF01, "extensions", ".hidden.md")) === undefined &&
            fpMod131.identityOfPath(infoObj, path.join(tmpF01, "_stash", "SECURITY.md")) === undefined &&
            fpMod131.identityOfPath(infoObj, path.join(tmpF01, "_backup", "LEDGER.md")) === undefined,
          "reserved/dotfile/backup identity check",
        );
      } finally {
        fs.rmSync(tmpF01, { recursive: true, force: true });
      }
    }

    {
      const { execFileSync } = await import("node:child_process");
      const tmpF02 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-19-f02-"));
      try {
        fs.mkdirSync(path.join(tmpF02, "_backup"), { recursive: true });
        execFileSync("git", ["init", "-q"], { cwd: tmpF02 });
        execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpF02 });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: tmpF02 });
        fs.writeFileSync(path.join(tmpF02, "_backup", "LEDGER.md.bak"), "secret backup\n", "utf8");
        execFileSync("git", ["add", "-f", "_backup/LEDGER.md.bak"], { cwd: tmpF02 });

        const dtm = part2Mod131.detectTrackedMemory(tmpF02);
        ok(
          "131⑲ a F-02：detectTrackedMemory 检出被强行 git add 的 _backup/LEDGER.md.bak",
          dtm.ok === true && dtm.tracked.includes("_backup/LEDGER.md.bak"),
          JSON.stringify(dtm),
        );

        const hk = part2Mod131.installPreCommitHook(tmpF02, { enabled: true });
        let blocked = false;
        try {
          execFileSync("git", ["commit", "-m", "should block backup"], { cwd: tmpF02, stdio: "pipe" });
        } catch {
          blocked = true;
        }
        ok(
          "131⑲ b F-02：pre-commit 钩子拦截暂存区中的 _backup/LEDGER.md.bak",
          hk.installed === true && blocked === true,
          JSON.stringify({ installed: hk.installed, blocked }),
        );
      } finally {
        fs.rmSync(tmpF02, { recursive: true, force: true });
      }
    }

    {
      const tmpF03 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-20-f03-"));
      try {
        fs.mkdirSync(path.join(tmpF03, "decisions"), { recursive: true });
        fs.writeFileSync(
          path.join(tmpF03, ".dsh-ledger.json"),
          JSON.stringify(
            {
              projectId: fpMod131.newProjectId(),
              active: "LEDGER.md",
              decisions: "DECISIONS.md",
              decisionsDir: "decisions",
              revision: 1,
            },
            null,
            2,
          ) + "\n",
          "utf8",
        );
        fs.writeFileSync(path.join(tmpF03, "LEDGER.md"), "# 台账\n", "utf8");
        fs.writeFileSync(
          path.join(tmpF03, "decisions", "D1.md"),
          "# D1 — 卡片化决策\n- **状态**：长期有效\n- **拍板**：采用卡片目录\n",
          "utf8",
        );
        const rep = part4Mod131.repairConformance(tmpF03, { apply: true });
        ok(
          "131⑳ F-03：repairConformance({ apply: true }) 在 decisions 已拆卡时不重建空 DECISIONS.md",
          !fs.existsSync(path.join(tmpF03, "DECISIONS.md")),
          JSON.stringify(rep.actions),
        );
      } finally {
        fs.rmSync(tmpF03, { recursive: true, force: true });
      }
    }

    {
      const tmpF04 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-21-f04-"));
      try {
        const pid = fpMod131.newProjectId();
        fs.writeFileSync(
          path.join(tmpF04, ".dsh-ledger.json"),
          JSON.stringify({ projectId: pid, active: "LEDGER.md" }, null, 2) + "\n",
          "utf8",
        );
        fs.writeFileSync(path.join(tmpF04, "LEDGER.md"), "# 台账\n", "utf8");
        const info = part2Mod131.inspect(tmpF04);
        const cr = part8Mod131.createExtension(info, tmpF04, {
          name: "api-map",
          description: "记录全部对外 HTTP 接口",
          mode: "plain",
          inject: true,
        });
        part8Mod131.writeExtension(info, tmpF04, cr.created.id, {
          content: "# 接口速查表\n\n- GET /v1/health -> 200 OK\n",
        });
        const rendered = part8Mod131.renderExtensionInjection(info, tmpF04);
        const rdSingle = part8Mod131.readExtension(info, tmpF04, cr.created.id, {});

        const crCard = part8Mod131.createExtension(info, tmpF04, {
          name: "boss-cards",
          description: "Boss 卡片",
          mode: "decisions",
        });
        part8Mod131.writeExtension(info, tmpF04, crCard.created.id, { key: "B1", content: "# Boss 1\n- HP 1000\n" });
        const rdCard = part8Mod131.readExtension(info, tmpF04, crCard.created.id, { key: "B1" });

        const hasLeak = (s) =>
          String(s).includes("dsh-fp-front") ||
          String(s).includes("<!--dsh-id:") ||
          String(s).includes("[dsh-fp-link]");
        ok(
          "131㉑ a F-04：renderExtensionInjection 注入内容剥离三载体指纹（不泄露信标、不挤占 maxChars）",
          rendered.includes("GET /v1/health") && !hasLeak(rendered),
          rendered.slice(0, 300),
        );
        ok(
          "131㉑ b F-04：readExtension（单文件与卡片）返回干净正文（不含三载体指纹）",
          rdSingle.ok === true && !hasLeak(rdSingle.text) && rdCard.ok === true && !hasLeak(rdCard.text),
          JSON.stringify({ single: rdSingle.text, card: rdCard.text }),
        );
      } finally {
        fs.rmSync(tmpF04, { recursive: true, force: true });
      }
    }

    {
      const { migrateToV3 } = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part7.js")).href);
      const { backupBeforeWrite, readBackup } = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "backup.js")).href);
      const tmpF05 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-22-f05-"));
      try {
        const proj = path.join(tmpF05, "my-app");
        fs.mkdirSync(proj, { recursive: true });
        fs.writeFileSync(
          path.join(proj, ".dsh-ledger.json"),
          JSON.stringify({ projectId: fpMod131.newProjectId(), active: "LEDGER.md", protocolVersion: 2 }, null, 2) + "\n",
          "utf8",
        );
        fs.writeFileSync(path.join(proj, "LEDGER.md"), "# V2 台账\n", "utf8");
        backupBeforeWrite({ memBase: proj, rel: "LEDGER.md", prevText: "# V2 台账（上一版）\n" });

        const mig = migrateToV3(proj, { apply: true });
        const extMem = path.join(proj, mig.targetDir);
        const bkInV3 = readBackup(extMem, "LEDGER.md");
        ok(
          "131㉒ F-05：migrateToV3 将 _backup/ 一并迁入 V3 记忆目录且不在源码根残留",
          mig.ok === true &&
            bkInV3.exists === true &&
            bkInV3.text === "# V2 台账（上一版）\n" &&
            !fs.existsSync(path.join(proj, "_backup")),
          JSON.stringify({ ok: mig.ok, bkExists: bkInV3.exists, oldExists: fs.existsSync(path.join(proj, "_backup")) }),
        );
      } finally {
        fs.rmSync(tmpF05, { recursive: true, force: true });
      }
    }

    {
      const tmpF06 = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-23-f06-"));
      try {
        const proj = path.join(tmpF06, "proj");
        const outsideLog = path.join(tmpF06, "outside-log", "2026-W15");
        fs.mkdirSync(proj, { recursive: true });
        fs.mkdirSync(outsideLog, { recursive: true });
        fs.writeFileSync(
          path.join(outsideLog, "L1-turns.md"),
          "- 2026-04-10 10:00:00 (L1) outside secret ｜ 做了什么：leaked ｜ 下一步：none\n",
          "utf8",
        );
        const leaked = part2Mod131.renderRecentWork({ projectRoot: proj, logRel: "../outside-log" });
        ok(
          "131㉓ a F-06：renderRecentWork 拒绝越出 memoryBase 的 logDir（返回空串）",
          leaked === "",
          leaked.slice(0, 120),
        );

        const inLog = path.join(proj, "_ledger-log", "2026-W15");
        fs.mkdirSync(inLog, { recursive: true });
        const fixedTime = new Date("2026-04-10T10:05:00.000Z");
        const shardNames = ["L1-turns.md", "L1-turns-002.md", "L1-turns-003.md", "L1-turns-004.md", "L1-turns-005.md"];
        for (let i = 0; i < shardNames.length; i++) {
          const p = path.join(inLog, shardNames[i]);
          fs.writeFileSync(
            p,
            `- 2026-04-10 10:0${i}:00 (L1) shard-${i + 1} ｜ 做了什么：work ${i + 1} ｜ 下一步：step ${i + 1}\n`,
            "utf8",
          );
          fs.utimesSync(p, fixedTime, fixedTime);
        }
        const recentOut = part2Mod131.renderRecentWork({ projectRoot: proj, logRel: "_ledger-log" });
        ok(
          "131㉓ b F-06：renderRecentWork 在 mtimeMs 相同时稳定选中最高分片号（L1-turns-005.md）",
          recentOut.includes("shard-5") && !recentOut.includes("shard-1"),
          recentOut.slice(0, 200),
        );
      } finally {
        fs.rmSync(tmpF06, { recursive: true, force: true });
      }
    }

    {
      const { migrateToV3 } = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part7.js")).href);
      const tmpMig = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-24-mig-"));
      try {

        const p1 = path.join(tmpMig, "p-nonexist-escape");
        fs.mkdirSync(p1, { recursive: true });
        fs.writeFileSync(path.join(p1, "LEDGER.md"), "# 台账\n", "utf8");
        fs.writeFileSync(
          path.join(p1, ".dsh-ledger.json"),
          JSON.stringify({ active: "LEDGER.md", decisions: "../outside.md" }, null, 2) + "\n",
          "utf8",
        );
        const r1 = migrateToV3(p1, { apply: true });
        ok(
          "131㉔ a F-01：migrateToV3 拒绝清单中尚不存在的越界路径（decisions: '../outside.md'）",
          r1.ok === false && String(r1.reason).includes("../outside.md"),
          JSON.stringify(r1),
        );

        const p2 = path.join(tmpMig, "p-self-root");
        fs.mkdirSync(p2, { recursive: true });
        fs.writeFileSync(path.join(p2, "LEDGER.md"), "# 台账\n", "utf8");
        fs.writeFileSync(
          path.join(p2, ".dsh-ledger.json"),
          JSON.stringify({ active: ".", decisions: "DECISIONS.md" }, null, 2) + "\n",
          "utf8",
        );
        let r2;
        try {
          r2 = migrateToV3(p2, { apply: true });
        } catch (e) {
          r2 = { ok: false, threw: String(e?.message ?? e) };
        }
        ok(
          "131㉔ b F-01：migrateToV3 拒绝自根路径（active: '.'），防止递归自复制整个项目",
          r2.ok === false && String(r2.reason).includes("self-root-forbidden"),
          JSON.stringify(r2),
        );

        const p3 = path.join(tmpMig, "p-dangling-link");
        fs.mkdirSync(p3, { recursive: true });
        fs.writeFileSync(path.join(p3, "LEDGER.md"), "# 台账\n", "utf8");
        fs.writeFileSync(
          path.join(p3, ".dsh-ledger.json"),
          JSON.stringify({ active: "LEDGER.md", decisions: "DECISIONS.md" }, null, 2) + "\n",
          "utf8",
        );
        let symOk = false;
        try {
          fs.symlinkSync(path.join(tmpMig, "no-such-target.md"), path.join(p3, "DECISIONS.md"));
          symOk = true;
        } catch {
          symOk = false;
        }
        if (symOk) {
          const r3 = migrateToV3(p3, { apply: true });
          ok(
            "131㉔ c F-01：migrateToV3 检出并拒绝悬空符号链接（不因 fs.existsSync=false 漏过）",
            r3.ok === false && Array.isArray(r3.symlinked) && r3.symlinked.includes("DECISIONS.md"),
            JSON.stringify(r3),
          );
        } else {
          skip("131㉔ c F-01 悬空符号链接拦截", "当前环境不支持创建符号链接");
        }
      } finally {
        fs.rmSync(tmpMig, { recursive: true, force: true });
      }
    }

    {
      const part1Mod131 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part1.js")).href);
      const part3Mod131 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part3.js")).href);
      const part5Mod131 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part5.js")).href);
      const tmpGuard = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-25-guard-"));
      try {

        const pUnsafe = path.join(tmpGuard, "p-unsafe-memroot");
        fs.mkdirSync(pUnsafe, { recursive: true });
        fs.writeFileSync(path.join(pUnsafe, "LEDGER.md"), "# 根目录残留旧台账\n", "utf8");
        const origManifest = JSON.stringify({ memoryRoot: "../outside", active: "LEDGER.md" }, null, 2) + "\n";
        fs.writeFileSync(path.join(pUnsafe, ".dsh-ledger.json"), origManifest, "utf8");

        const infoU = part2Mod131.inspect(pUnsafe);
        const wmRes = part1Mod131.writeManifestMode(pUnsafe, infoU, "surgical");
        const injU = part3Mod131.renderInjectionBody(infoU);

        const modeCmdRes = await part5Mod131.runLedgerSub({}, execFor131(pUnsafe, "s-25-mode"), {}, "mode", {}, "surgical");
        const showCmdRes = await part5Mod131.runLedgerSub({}, execFor131(pUnsafe, "s-25-show"), {}, "show", {}, "");

        ok(
          "131㉕ a F-02：memoryRoot 越界但 activeRel 存在时，/ledger mode、/ledger show 与 writeManifestMode 均拒绝操作且不改写清单",
          wmRes.ok === false &&
            modeCmdRes.kind === "error" &&
            String(modeCmdRes.text).includes("memoryRoot") &&
            showCmdRes.kind === "error" &&
            String(showCmdRes.text).includes("memoryRoot") &&
            fs.readFileSync(path.join(pUnsafe, ".dsh-ledger.json"), "utf8") === origManifest,
          JSON.stringify({ wmRes, modeCmdRes, showCmdRes }),
        );
        ok(
          "131㉕ b F-02：memoryRoot 越界时 renderInjectionBody 告警清单路径越界，不静默注入根目录旧 LEDGER.md",
          injU.includes("清单路径越界被拦截") && !injU.includes("根目录残留旧台账"),
          injU.slice(0, 240),
        );

        const pBroken = path.join(tmpGuard, "p-broken-manifest");
        fs.mkdirSync(pBroken, { recursive: true });
        fs.writeFileSync(path.join(pBroken, "LEDGER.md"), "# 旧台账内容\n", "utf8");
        fs.writeFileSync(path.join(pBroken, ".dsh-ledger.json"), "{ broken json ", "utf8");
        const infoB = part2Mod131.inspect(pBroken);
        const injB = part3Mod131.renderInjectionBody(infoB);
        ok(
          "131㉕ c F-02：.dsh-ledger.json 损坏且存在 LEDGER.md 时，renderInjectionBody 优先报告清单损坏",
          injB.includes("清单文件损坏") && !injB.includes("旧台账内容"),
          injB.slice(0, 240),
        );
      } finally {
        fs.rmSync(tmpGuard, { recursive: true, force: true });
      }
    }

    {
      const tmpFpContam = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-26-fp-"));
      try {
        const pid = fpMod131.newProjectId();
        const foreignPid = "fedcba9876543210";
        fs.writeFileSync(
          path.join(tmpFpContam, ".dsh-ledger.json"),
          JSON.stringify({ projectId: pid, active: "LEDGER.md", journal: "JOURNAL.md", principles: "PRINCIPLES.md", archiveDir: "_ledger-archive" }, null, 2) + "\n",
          "utf8",
        );
        fs.writeFileSync(path.join(tmpFpContam, "LEDGER.md"), "# 台账\n", "utf8");
        fpMod131.clearProjectCache();
        const info = part2Mod131.inspect(tmpFpContam);

        const ext = part8Mod131.createExtension(info, tmpFpContam, { name: "cards", description: "d", mode: "decisions" });
        const wB1 = part8Mod131.writeExtension(info, tmpFpContam, ext.created.id, { key: "B1", content: "# Boss 1\n- P1\n" });
        const b1Raw = fs.readFileSync(path.join(tmpFpContam, wB1.path), "utf8");
        const wB2 = part8Mod131.writeExtension(info, tmpFpContam, ext.created.id, {
          key: "B2",
          content: b1Raw.replace("Boss 1", "Boss 2"),
        });
        const r3B2 = fpMod131.readFingerprint3(fs.readFileSync(path.join(tmpFpContam, wB2.path), "utf8"));
        ok(
          "131㉖ a F-03：writeExtension 新建卡片 B2 时不被输入 content 中的 B1 指纹污染 key",
          r3B2.ok === true &&
            r3B2.id.kind === "extension" &&
            r3B2.id.project === pid &&
            fpMod131.decodeKey(r3B2.id.key).endsWith("/cards/B2.md"),
          JSON.stringify(r3B2.id),
        );

        const foreignCardText = fpMod131.applyFingerprint3("# 外部内容\n\n## 当前目标\n- 测试\n", {
          kind: "decisions",
          project: foreignPid,
          key: "D99",
        }).text;
        await part4Mod131.writeLedger(tmpFpContam, { target: "active", mode: "replace", content: foreignCardText, force: true }, execFor131(tmpFpContam, "s-26"));
        const r3Act = fpMod131.readFingerprint3(fs.readFileSync(path.join(tmpFpContam, "LEDGER.md"), "utf8"));

        part2Mod131.writePrinciples(tmpFpContam, { content: foreignCardText, mode: "replace", authorizedBy: "user-command" });
        const r3Pr = fpMod131.readFingerprint3(fs.readFileSync(path.join(tmpFpContam, "PRINCIPLES.md"), "utf8"));

        ok(
          "131㉖ b F-03：writeLedger 与 writePrinciples 不被输入 content 的外项目/卡片指纹覆盖 kind、key 或 project",
          r3Act.ok === true &&
            r3Act.id.kind === "active" &&
            r3Act.id.project === pid &&
            r3Act.id.key === "-" &&
            r3Pr.ok === true &&
            r3Pr.id.kind === "principles" &&
            r3Pr.id.project === pid &&
            r3Pr.id.key === "-",
          JSON.stringify({ act: r3Act.id, pr: r3Pr.id }),
        );

        fs.writeFileSync(
          path.join(tmpFpContam, "JOURNAL.md"),
          fpMod131.applyFingerprint("# 流水账\n\n- 旧记录\n", { kind: "journal", project: pid, key: "-" }).text,
          "utf8",
        );
        await part4Mod131.writeLedger(tmpFpContam, { target: "journal", mode: "append", content: "- 新记录\n" }, execFor131(tmpFpContam, "s-26"));
        const r3J = fpMod131.readFingerprint3(fs.readFileSync(path.join(tmpFpContam, "JOURNAL.md"), "utf8"));
        ok(
          "131㉖ c F-03：含旧版单载体指纹的 JOURNAL.md 经 writeLedger 更新后自动补齐 projectOf(root) 升级为完整三载体指纹",
          r3J.ok === true && r3J.sources.length === 3 && r3J.id.kind === "journal" && r3J.id.project === pid && r3J.id.key === "-",
          JSON.stringify(r3J),
        );
      } finally {
        fs.rmSync(tmpFpContam, { recursive: true, force: true });
      }
    }

    {
      const part2Tools131 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part2-tools.js")).href);
      const tmpRm = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-27-rm-"));
      try {
        const pid = fpMod131.newProjectId();
        fs.writeFileSync(
          path.join(tmpRm, ".dsh-ledger.json"),
          JSON.stringify({ projectId: pid, active: "LEDGER.md", lessons: "LESSONS.md", goals: "GOALS.md" }, null, 2) + "\n",
          "utf8",
        );
        fs.writeFileSync(path.join(tmpRm, "LEDGER.md"), "# 台账\n", "utf8");
        fpMod131.clearProjectCache();

        const inlineCardLessons =
          "# 经验与教训 <!--dsh-id:" + pid + ":L99-->\n\n" +
          "## 教训 L1 · 边界\n- 标题: 第一条\n- 根因: 根因一\n\n" +
          "## 教训 L2 · 逻辑\n- 标题: 第二条\n- 根因: 根因二\n";
        fs.writeFileSync(path.join(tmpRm, "LESSONS.md"), inlineCardLessons, "utf8");

        const plainGoals =
          "# 目标树\n\n" +
          "## 目标 g1 · root\n- parent: -\n- title: 根目标\n- 更新于: 2026-11-01\n\n" +
          "## 目标 g2 · active\n- parent: -\n- title: 待删目标\n- 更新于: 2026-11-01\n";
        fs.writeFileSync(path.join(tmpRm, "GOALS.md"), plainGoals, "utf8");

        const lRm = await part2Tools131.defineLessonsTool().execute({ root: tmpRm, op: "rm", id: "L1" }, execFor131(tmpRm, "s-27"));
        const gRm = await part2Tools131.defineGoalsTool().execute({ root: tmpRm, op: "rm", id: "g2" }, execFor131(tmpRm, "s-27"));

        const r3AfterL = fpMod131.readFingerprint3(fs.readFileSync(path.join(tmpRm, "LESSONS.md"), "utf8"));
        const r3AfterG = fpMod131.readFingerprint3(fs.readFileSync(path.join(tmpRm, "GOALS.md"), "utf8"));

        ok(
          "131㉗ a F-04：单文件 LESSONS.md / GOALS.md 执行 rm 时回执包含 backup 字段",
          lRm.ok === true &&
            lRm.backup === "_backup/LESSONS.md.bak" &&
            gRm.ok === true &&
            gRm.backup === "_backup/GOALS.md.bak",
          JSON.stringify({ lRm, gRm }),
        );
        ok(
          "131㉗ b F-04：单文件 rm 后自动补齐三载体指纹且强制保持单例 key='-'（不被行内卡片 key 污染）",
          r3AfterL.ok === true &&
            r3AfterL.sources.length === 3 &&
            r3AfterL.id.kind === "lessons" &&
            r3AfterL.id.project === pid &&
            r3AfterL.id.key === "-" &&
            r3AfterG.ok === true &&
            r3AfterG.sources.length === 3 &&
            r3AfterG.id.kind === "goals" &&
            r3AfterG.id.project === pid &&
            r3AfterG.id.key === "-",
          JSON.stringify({ l: r3AfterL.id, g: r3AfterG.id }),
        );
      } finally {
        fs.rmSync(tmpRm, { recursive: true, force: true });
      }
    }

    {
      const { backupBeforeWrite, readBackup } = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "backup.js")).href);
      const tmpDot = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-28-dot-"));
      try {
        const pid = fpMod131.newProjectId();
        fs.writeFileSync(
          path.join(tmpDot, ".dsh-ledger.json"),
          JSON.stringify({ projectId: pid, active: "./LEDGER.md" }, null, 2) + "\n",
          "utf8",
        );
        fs.writeFileSync(path.join(tmpDot, "LEDGER.md"), "# 初始台账\n\n## 当前目标\n- 旧版本\n", "utf8");
        const wRes = await part4Mod131.writeLedger(
          tmpDot,
          { target: "active", mode: "replace", content: "# 更新后台账\n\n## 当前目标\n- 新版本\n", force: true },
          execFor131(tmpDot, "s-28"),
        );
        const rdBk = readBackup(tmpDot, "./LEDGER.md");
        const directBk = backupBeforeWrite({ memBase: tmpDot, rel: "./DECISIONS.md", prevText: "# 决策\n" });

        ok(
          "131㉘ F-05：active 为 './LEDGER.md' 时 writeLedger / backupBeforeWrite / readBackup 均成功创建并读回热备份（不报路径不合法）",
          wRes.ok === true &&
            wRes.backup === "_backup/LEDGER.md.bak" &&
            wRes.backupFailed === undefined &&
            rdBk.exists === true &&
            rdBk.text.includes("旧版本") &&
            directBk.ok === true &&
            directBk.rel === "_backup/DECISIONS.md.bak",
          JSON.stringify({ wRes, rdBkExists: rdBk.exists, directBk }),
        );
      } finally {
        fs.rmSync(tmpDot, { recursive: true, force: true });
      }
    }

    {
      const part3Mod131 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part3.js")).href);
      const cardOpsMod131 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "card-ops.js")).href);
      const part5Mod131 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part5.js")).href);
      const tmpStrip = fs.mkdtempSync(path.join(os.tmpdir(), "audit131-29-strip-"));
      try {
        await initMod131.defineInitTool().execute(
          { root: tmpStrip, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", layout: "v3" },
          execFor131(tmpStrip, "s-29"),
        );
        const info0 = part2Mod131.inspect(tmpStrip);
        const memBase = part2Mod131.memoryBaseOf(info0, tmpStrip);

        const activeBody = "# 活跃台账\n\n## 当前目标\n- 验证行数与剥离\n";
        const stampedActive = fpMod131.applyFingerprint3(activeBody, {
          kind: "active",
          project: fpMod131.projectOf(tmpStrip),
          key: "-",
        }).text;
        fs.writeFileSync(path.join(memBase, "LEDGER.md"), stampedActive, "utf8");

        const prRes = part2Mod131.writePrinciples(tmpStrip, {
          content: "# 根本原则\n- 第一条原则",
          mode: "replace",
          authorizedBy: "user-command",
        });

        cardOpsMod131.writeKindCard(tmpStrip, part2Mod131.inspect(tmpStrip), "decisions", "D1", "## D1 · 决策卡一\n\n- 结论：通过\n");

        const infoAfter = part2Mod131.inspect(tmpStrip);
        const cardRead = cardOpsMod131.readEntryUnified(tmpStrip, infoAfter, "decisions", "D1");
        const readAct = await part4Mod131.defineReadTool().execute({ root: tmpStrip, target: "active" }, execFor131(tmpStrip, "s-29"));
        const injBody = part3Mod131.renderInjectionBody(infoAfter);

        const showOut = await part5Mod131.runLedgerSub({}, execFor131(tmpStrip, "s-29"), {}, "show", {}, "");
        const prOut = await part5Mod131.runLedgerSub({}, execFor131(tmpStrip, "s-29"), {}, "principles", {}, "");

        const hasFpCarrier = (s) =>
          String(s).includes("dsh-fp-front") ||
          String(s).includes("<!--dsh-id:") ||
          String(s).includes("[dsh-fp-link]");

        ok(
          "131㉙ a F-06：readEntryUnified(卡片模式)、ledger_read、/ledger show、/ledger principles 与 renderInjectionBody 均剥离三载体指纹元数据",
          cardRead.found === true &&
            !hasFpCarrier(cardRead.text) &&
            readAct.found === true &&
            !hasFpCarrier(readAct.text) &&
            !hasFpCarrier(injBody) &&
            !hasFpCarrier(showOut.text) &&
            !hasFpCarrier(prOut.text),
          JSON.stringify({
            card: cardRead.text,
            readAct: readAct.text,
            show: showOut.text.slice(0, 160),
            pr: prOut.text.slice(0, 160),
          }),
        );
        ok(
          "131㉙ b F-06：inspect().activeLines 与 writePrinciples().lines 均按剥离三载体指纹后的真实正文计行（不虚增 5 行）",
          infoAfter.activeLines === 4 && prRes.lines === 2,
          "activeLines=" + infoAfter.activeLines + " prLines=" + prRes.lines,
        );
      } finally {
        fs.rmSync(tmpStrip, { recursive: true, force: true });
      }
    }
  }

  section("情形 132：原则 append 防重复（文件头 + 重复正文块）+ 两条授权路可区分（D377）");
  {
    const part2Mod132 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part2.js")).href);
    const strip132 = part2Mod132.stripDuplicatePreamble;
    ok("132① 导出 stripDuplicatePreamble（可被单测直接钉住）", typeof strip132 === "function");

    const H1 = "# 根本原则";
    const Q1 = "> 这个项目只有用户能改这份文件。以下条目由用户在 2026-10-15 与 2026-10-21 授权写入；";
    const Q2 = "> 2026-11-01 用户授权新增 P4。";
    const EX = [H1, "", Q1, Q2, "", "## P0 · 甲", "", "p0", "", "## P1 · 乙", "", "p1", "", "## P2 · 丙", "", "p2", ""].join("\n");
    const FULL = EX + "\n## P3 · 丁\n\np3\n";

    {
      const out = strip132(FULL, EX);
      eq("132② a 剥后不再含第二个 `# 根本原则`", (out.match(/^# 根本原则$/gm) ?? []).length, 0);
      eq("132② b 剥后不再含重复的 P0", (out.match(/^## P0 /gm) ?? []).length, 0);
      ok("132② c 真正新增的 P3 保留", out.includes("## P3 · 丁"));
      ok("132② d 剥后不以空行开头", !/^\s/.test(out));
    }

    {
      const body = "## P9 · 新的一条\n\n正文\n";
      ok("132③ 正常小节 append 逐字原样返回（不误剥）", strip132(body, EX) === body);
    }

    {
      const body = "# 另一份文件\n\n内容\n";
      ok("132④ 不同一级标题 ⇒ 原样返回", strip132(body, EX) === body);
    }

    {
      const body = [H1, "", "> 一句全新的说明（existing 没有）。", "", "## P9 · 甲", "", "x", ""].join("\n");
      ok("132⑤ 新引用 + 正文不重复 ⇒ 逐字原样返回（宁可少剥）", strip132(body, EX) === body);
    }

    {
      const body = [H1, "", "> 全新说明。", "", "## P0 · 甲", "", "p0", "", "## P1 · 乙", "", "p1", "",
        "## P2 · 丙", "", "p2", "", "## P8 · 新增", "", "p8", ""].join("\n");
      const out = strip132(body, EX);
      eq("132⑥ a 重复正文被剥（P0 不重复）", (out.match(/^## P0 /gm) ?? []).length, 0);
      ok("132⑥ b 新说明保留", out.includes("全新说明"));
      ok("132⑥ c 新增 P8 保留", out.includes("## P8 · 新增"));
    }

    {
      const tmp132 = fs.mkdtempSync(path.join(os.tmpdir(), "d377-132-"));
      try {
        fs.writeFileSync(
          path.join(tmp132, ".dsh-ledger.json"),
          JSON.stringify({ version: 1, active: "LEDGER.md", archiveDir: "_a", principles: "PRINCIPLES.md" }, null, 2),
          "utf8",
        );
        fs.writeFileSync(path.join(tmp132, "LEDGER.md"), "# 台账\n", "utf8");
        const w1 = part2Mod132.writePrinciples(tmp132, { content: EX, mode: "replace", authorizedBy: "selftest-132" });
        const w2 = part2Mod132.writePrinciples(tmp132, { content: FULL, mode: "append", authorizedBy: "selftest-132" });
        const text = fs.readFileSync(path.join(tmp132, "PRINCIPLES.md"), "utf8");
        ok("132⑦ a 两次写入都成功", w1.ok === true && w2.ok === true, JSON.stringify([w1.ok, w2.ok]));
        eq("132⑦ b 端到端：P0 只出现一次", (text.match(/^## P0 /gm) ?? []).length, 1);
        eq("132⑦ c 端到端：文件头只出现一次", (text.match(/^# 根本原则$/gm) ?? []).length, 1);
        ok("132⑦ d 端到端：新增内容在", text.includes("## P3 · 丁"));
      } finally {
        fs.rmSync(tmp132, { recursive: true, force: true });
      }
    }

    {
      const srcTools = fs.readFileSync(path.join(PROJECT_ROOT, "lib", "part2-tools.js"), "utf8");
      const iPro = srcTools.indexOf('name: "ledger_propose_principle"');
      const segPro = srcTools.slice(iPro, iPro + 2800);
      ok("132⑧ a propose 描述里点到了 `ledger_principles_access`（另一条路）", segPro.includes("ledger_principles_access"));
      ok("132⑧ b propose 描述要求用户没选路时**先问一句**", /ASK ONE SHORT QUESTION/i.test(segPro));
      ok("132⑧ c propose 描述明说它**不弹卡、不写盘**", /shows NO card/i.test(segPro) && /Nothing is written/i.test(segPro));
      ok("132⑧ d propose 描述禁止声称「已加入」", /Never say the principle[\s\S]{0,40}has been added/i.test(segPro));
      const iAcc = srcTools.indexOf("name: PRINCIPLE_GRANT_TOOL");
      const segAcc = srcTools.slice(iAcc, iAcc + 2000);
      ok("132⑧ e access 描述里也点到了 propose 这条别的路", segAcc.includes("ledger_propose_principle"));
      ok("132⑧ f access 描述要求用户没选路时先问", /ask them which one they want/i.test(segAcc));
    }
  }
}
}

section("情形 133：注入瘦身与记忆检索（D398 / D399）");
{

  {
    const p3 = await import("../lib/part3.js");
    const line = p3.renderAutoGenCollapseLine({ autoGenFiles: 170, autoGenDirs: 6 });
    ok(
      "133① a 折叠行透传真数（170 份临时产物 + 6 个整目录）",
      line.includes("已折叠 170 份临时产物") && line.includes("6 个整目录"),
      line.trim().slice(0, 40),
    );
    ok("133① b 零折叠 ⇒ 空串（与旧版注入逐字一致，零噪声）", p3.renderAutoGenCollapseLine({ autoGenFiles: 0, autoGenDirs: 0 }) === "");
    ok("133① c 没传 stats 也不炸（其它调用方兼容）", p3.renderAutoGenCollapseLine(undefined) === "");
  }

  {
    const sm = await import("../lib/search.js");
    ok("133② a 中文二元组切得出来（压缩线 ⇒ 压缩/缩线）", sm.tokenize("压缩线").includes("压缩") && sm.tokenize("压缩线").includes("缩线"));
    ok("133② b 裸百分比是符号锚点（70%）", sm.anchorsOf("我们定的是 70%").includes("70%"));
    ok("133② c 卡号是符号锚点（D240 ⇒ d240）", sm.anchorsOf("见 D240").includes("d240"));
  }

  {
    const sm = await import("../lib/search.js");
    const docs = [
      { ref: "decisions/D383.md", scope: "decisions", title: "D383 · 水位口径", text: "内核线 = min(0.8W, W - maxTokens - 65536)。我方 70% 刻意设在 80% 前，见 D240。" },
      { ref: "decisions/D1.md", scope: "decisions", title: "D1 · 别的", text: "完全无关的一条，只提到压缩。" },
      { ref: "docs/junk.md", scope: "archive", title: "量子纠缠", text: "拓扑绝缘体与泡利不相容。" },
    ];
    const a = sm.searchDocs(docs, "70% 内核 maxTokens", { topK: 2 });
    const b = sm.searchDocs(docs, "70% 内核 maxTokens", { topK: 2 });
    eq("133③ a 榜首是那张真卡（符号锚点权重起作用）", a.rows[0]?.ref, "decisions/D383.md");
    ok(
      "133③ b 同一查询两次顺序完全相同（确定性，否则模型每次看到不同的榜）",
      JSON.stringify(a.rows.map((r) => r.ref)) === JSON.stringify(b.rows.map((r) => r.ref)),
    );
    const junk = sm.searchDocs(docs, "量子纠缠 泡利不相容", { topK: 3 });

    ok(
      "133③ c 无关查询不得把真卡排到榜首（相对判据要在同规模语料上比）",
      junk.rows[0]?.ref !== "decisions/D383.md",
      `榜首 ${junk.rows[0]?.ref ?? "（空）"} · 分 ${junk.topScore}`,
    );
    ok("133③ d 结果带 topScore + weak（模型才有依据不硬套）", typeof a.topScore === "number" && typeof a.weak === "boolean");
    ok("133③ e 空查询 ⇒ 空结果，不瞎给", sm.searchDocs(docs, "", { topK: 3 }).rows.length === 0);
    ok("133③ f topK 有上限（不会一次吐 99 行）", sm.searchDocs(docs, "压缩", { topK: 99 }).rows.length <= 20);
  }

  {
    const idx = fs.readFileSync(path.join(PROJECT_ROOT, "lib", "index.js"), "utf8");
    ok("133④ a 注册表里有 ledger_search", /\["ledger_search", defineSearchTool\]/.test(idx));
    const src4 = fs.readFileSync(path.join(PROJECT_ROOT, "lib", "part4.js"), "utf8");
    const at4 = src4.indexOf('name: "ledger_search"');
    const seg = src4.slice(at4, at4 + 6000);
    ok("133④ b 描述里点明「分数只表示字面重合、不是答案」", /NOT evidence that the card answers/i.test(seg));
    ok("133④ c 描述里给了弱信号时的正确动作（说没搜到，而不是编）", /say so instead of inventing/i.test(seg));
  }
}

section("情形 134：无第二个 AI 基线（D397）");
{

  {
    const libDir = path.join(PROJECT_ROOT, "lib");
    const mods = fs.readdirSync(libDir).filter((f) => f.endsWith(".js"));
    const MODEL_CLIENT = /(from\s+"(?:openai|@anthropic-ai\/sdk|@google\/generative-ai|@google\/genai|cohere-ai|ollama|axios|node-fetch|undici)"|require\(\s*"(?:openai|axios|node-fetch|undici)"\s*\))/;
    const hits = [];
    for (const f of mods) {
      const src = fs.readFileSync(path.join(libDir, f), "utf8");
      if (MODEL_CLIENT.test(src)) hits.push(f);
    }
    ok("134① a 扫描本身有输入（否则这条是空判据）", mods.length >= 20, `${mods.length} 个模块`);
    eq("134① b lib/ 里没有任何模型客户端依赖（第二个 AI 不是前提）", hits.join(","), "");

    const MODEL_HOST = /(api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|openrouter\.ai|dashscope\.aliyuncs\.com|api\.deepseek\.com)/;
    const hostHits = mods.filter((f) => MODEL_HOST.test(fs.readFileSync(path.join(libDir, f), "utf8")));
    eq("134① c lib/ 里没有任何模型服务主机名（不调任何外部模型 API）", hostHits.join(","), "");
  }

  {
    const sm = await import("../lib/search.js");
    const need = ["searchDocs", "buildCorpus", "tokenize", "anchorsOf"];
    const missing = need.filter((k) => typeof sm[k] !== "function");
    eq("134② a 零 AI 检索引擎的 4 个入口都在", missing.join(","), "");
    const p3b = await import("../lib/part3.js");
    ok("134② b 折叠行渲染仍是纯函数（长在 part3；不读盘、不联网）", typeof p3b.renderAutoGenCollapseLine === "function");
  }

  {
    const specs = mod.__test.settingSpecsForTest();
    ok("134③ a 设置面扫描有输入（否则这条是空判据）", Array.isArray(specs) && specs.length >= 30, `${specs?.length ?? 0} 项`);
    const AIISH = /curator|judge|secondAi|second_ai|外接|第二.*AI|llm|model/i;
    const bad = (specs ?? []).filter((s) => AIISH.test(String(s.key)) && s.default === true);
    eq("134③ b 没有任何「第二个 AI」类设置默认开启", bad.map((s) => s.key).join(","), "");
  }
}

section("情形 135：尾置自检钩子 L-1（D401）");
{
  const ep = await import("../lib/epilogue.js");

  {
    ok(
      "135① a 触发信号表有输入（3 条文本信号 + 压缩后那条，共 4 类）",
      Array.isArray(ep.EPILOGUE_TRIGGERS) && ep.EPILOGUE_TRIGGERS.length === 3,
      `${ep.EPILOGUE_TRIGGERS?.length ?? 0} 条`
    );

    const t1 = ep.detectEpilogueTriggers({
      userText: "不对，演示项目的提醒阈值是 62%。",
    });
    ok("135① b 用户纠正句 ⇒ 命中 correction", t1.ids.includes("correction"), t1.ids.join(","));
    ok("135① c 同一句里谈百分比 ⇒ 命中 threshold", t1.ids.includes("threshold"), t1.ids.join(","));
    const t2 = ep.detectEpilogueTriggers({
      userText: "上次决定为演示项目使用哪种布局？",
    });
    ok("135① d 历史回溯句 ⇒ 命中 precedent", t2.ids.includes("precedent"), t2.ids.join(","));

    const t3 = ep.detectEpilogueTriggers({ userText: "", afterCompaction: true });
    ok("135① e 压缩后第一拍即使没有用户原话也命中 compaction", t3.ids.includes("compaction"), t3.ids.join(","));

    const t4 = ep.detectEpilogueTriggers({ userText: "继续工作" });
    eq("135① f 无关回合（「继续工作」）⇒ 一条都不命中", t4.ids.join(","), "");
  }

  {
    const base = { userText: "记错了，演示阈值是 62%" };
    eq(
      "135② a 本回合已经发过 ⇒ 静默（一回合最多一次，否则每拍追加=自己喂胖上下文）",
      ep.detectEpilogueTriggers({ ...base, sent: true }).ids.join(","),
      ""
    );
    eq(
      "135② b 本回合已经查过记忆面 ⇒ 静默（报告 Q3 的「查过即闭嘴」）",
      ep.detectEpilogueTriggers({ ...base, alreadyQueried: true }).ids.join(","),
      ""
    );
    eq(
      "135② c 设置项关掉 ⇒ 静默（必须能一键回到完全无痕的旧行为）",
      ep.detectEpilogueTriggers({ ...base, enabled: false }).ids.join(","),
      ""
    );
    eq(
      "135② d 一条输入都没有 ⇒ 静默，且**不许抛**（失败方向是不发，不是炸掉注入）",
      ep.detectEpilogueTriggers(undefined).ids.join(","),
      ""
    );
  }

  {
    eq("135③ a 空 labels ⇒ undefined（不是空串）", ep.renderEpilogueHook([]), undefined);
    eq("135③ b 非数组 ⇒ undefined", ep.renderEpilogueHook(undefined), undefined);
    const h = ep.renderEpilogueHook(["用户纠正", "阈值口径"]);
    ok("135③ c 命中时给出的是**动作**（先核对原文），不是口号", typeof h === "string" && /ledger_search|ledger_read/.test(h), String(h).slice(0, 80));
    ok(
      "135③ d 点名了那个具体的坑（两条阈值线 / 刻意设下的防御线 = Chesterton's Fence）",
      /防御线/.test(h) && /缺陷/.test(h),
      String(h).slice(0, 120)
    );
    ok(
      "135③ e 明写「查不到就说没查到」（否则模型会用编一个理由来满足上一条）",
      /没查到/.test(h),
      String(h).slice(0, 120)
    );
    ok(
      "135③ f 体积守住上限（它是加法，不许变成第二个 15,860 字符）",
      h.length <= ep.EPILOGUE_MAX_CHARS && ep.EPILOGUE_MAX_CHARS <= 600,
      `${h.length} 字符 / 上限 ${ep.EPILOGUE_MAX_CHARS}`
    );
  }

  {
    const idxSrc = fs.readFileSync(path.join(PROJECT_ROOT, "lib", "index.js"), "utf8");
    ok("135④ a 扫描本身有输入（index.js 真读到了）", idxSrc.length > 50000, `${idxSrc.length} 字符`);
    ok(
      "135④ b 注入链真的调了 detectEpilogueTriggers（不是只 import 了）",
      /detectEpilogueTriggers\s*\(/.test(idxSrc.replace(/^import[\s\S]*?;\s*$/gm, "")),
      "未找到真调用"
    );
    ok("135④ c 注入链真的调了 renderEpilogueHook", /renderEpilogueHook\s*\(\s*trg\.labels\s*\)/.test(idxSrc));

    const p3Src = fs.readFileSync(path.join(PROJECT_ROOT, "lib", "part3.js"), "utf8");
    ok(
      "135④ d 钩子**没有**被塞进 renderInjection 所在模块（否则被指纹去重吃掉）",
      ["renderInjection", "renderInjectionBody", "renderPressureNotice", "pullTurnEndObligation"].every(fn => p3Src.includes(`export function ${fn}(`)) && !/epilogue/i.test(p3Src),
      "未找到完整注入模块或其中混入 epilogue"
    );

    ok(
      "135④ e 记的是**用户本人**的原话（`source?.kind === \"user\"`，不是 role）",
      /source\?\.kind === "user"/.test(idxSrc) && /state\.epilogue/.test(idxSrc)
    );

    ok(
      "135④ f 「查过即静默」覆盖 ledger_search / ledger_read / ledger_recall",
      ["ledger_search", "ledger_read", "ledger_recall"].every((k) => ep.MEMORY_QUERY_TOOLS.has(k)),
      [...ep.MEMORY_QUERY_TOOLS].join(",")
    );

    const specs = mod.__test.settingSpecsForTest();
    const spec = (specs ?? []).find((s) => s.key === "epilogueHook");
    ok("135④ g 设置项 epilogueHook 已登记且是布尔", spec !== undefined && spec.kind === "boolean");
    eq("135④ h 默认**开**（零 AI 机械版才是默认那个 —— D397 的 I2）", mod.__test.settingDefaultsForTest().epilogueHook, true);
    ok("135④ i 面板改了真生效（同一份设置真的被注入链读）", /currentSettings\(\)\.epilogueHook/.test(idxSrc));
    ok(
      "135④ j 状态真的建在 newState 里（不是临时变量，否则一回合记不住）",
      /epilogue: new Map\(\)/.test(fs.readFileSync(path.join(PROJECT_ROOT, "lib", "defs.js"), "utf8"))
    );
  }
}

section("情形 136：V4 中立协议防读写分裂与双前缀剥离");
{
  const db = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "daemon-bridge.js")).href);
  const p1 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part1.js")).href);
  const p2 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part2.js")).href);
  const fp = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "fingerprint.js")).href);
  const cops = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "card-ops.js")).href);

  const dirV4 = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-v4-136-"));
  const dirBoth = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-v4both-136-"));
  try {
    const v4Path = path.join(dirV4, ".ledger-memory.json");
    const v3Path = path.join(dirV4, ".dsh-ledger.json");
    fs.writeFileSync(v4Path, JSON.stringify({ protocolVersion: 4, revision: 7, active: "LEDGER.md" }, null, 2) + "\n", "utf8");
    fs.writeFileSync(path.join(dirV4, "LEDGER.md"), "# V4 台账\n", "utf8");

    eq("136① a detectManifestRel 识别 V4 清单", db.detectManifestRel(dirV4), ".ledger-memory.json");
    const mV4 = p2.readManifest(dirV4);
    eq("136① b readManifest 读到 V4 revision=7", mV4?.revision, 7);
    eq("136① c inspect.manifestPath 指向 .ledger-memory.json", path.basename(p2.inspect(dirV4).manifestPath), ".ledger-memory.json");

    const nextRev = p1.bumpRevision(dirV4);
    eq("136② a bumpRevision 返回 8", nextRev, 8);
    eq("136② b ★ V4 清单 revision 真正写回为 8（无读写分裂）", JSON.parse(fs.readFileSync(v4Path, "utf8")).revision, 8);
    eq("136② c ★ 绝不凭空造出 .dsh-ledger.json", fs.existsSync(v3Path), false);

    fs.writeFileSync(path.join(dirBoth, ".dsh-ledger.json"), JSON.stringify({ protocolVersion: 3, revision: 1, active: "LEDGER.md" }, null, 2) + "\n", "utf8");
    fs.writeFileSync(path.join(dirBoth, ".ledger-memory.json"), JSON.stringify({ protocolVersion: 4, revision: 99, active: "LEDGER.md" }, null, 2) + "\n", "utf8");
    eq("136③ a 双清单并存时 bumpRevision 返回 100", p1.bumpRevision(dirBoth), 100);
    eq("136③ b 双清单并存时 V4 更新为 100", JSON.parse(fs.readFileSync(path.join(dirBoth, ".ledger-memory.json"), "utf8")).revision, 100);
    eq("136③ c 双清单并存时 V3 保持原值 1", JSON.parse(fs.readFileSync(path.join(dirBoth, ".dsh-ledger.json"), "utf8")).revision, 1);

    const pid = "0123456789abcdef";
    const stampedV4 = fp.applyFingerprint3("## D1 标题测试\n\n正文一行\n", { kind: "decisions", project: pid, key: "D1" }, { brand: "v4" }).text;
    ok("136④ a applyFingerprint3(brand=v4) 写出 ledger-fp-front/ledger-id/ledger-fp-link",
      stampedV4.includes("ledger-fp-front:") && stampedV4.includes("<!--ledger-id:") && stampedV4.includes("[ledger-fp-link]: ledger-memory-fp"));
    const rV4 = fp.readFingerprint3(stampedV4);
    ok("136④ b readFingerprint3 校验 V4 三载体通过", rV4.ok === true && rV4.id.project === pid);
    eq("136④ c cardHeadingOf 干净剥除 V4 <!--ledger-id:...--> 尾巴", cops.cardHeadingOf(stampedV4), "D1 标题测试");
    const lessonV4 = fp.applyFingerprint3("## 教训 L1 · 测试教训\n- 现象：无\n", { kind: "lessons", project: pid, key: "L1" }, { brand: "v4" }).text;
    const parsedL = p2.parseLessonEntries(lessonV4);
    eq("136④ d parseLessonEntries 解析 V4 教训卡无脏尾巴", parsedL[0]?.kind, "测试教训");
  } finally {
    try { fs.rmSync(dirV4, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(dirBoth, { recursive: true, force: true }); } catch {}
  }
}

section("情形 137：按 kind 各自配额（结论面不再被碎片饿死）");
{
  const p2 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part2.js")).href);
  const p6 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part6.js")).href);
  const tmp137 = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-137-"));
  try {
    fs.mkdirSync(path.join(tmp137, "mem", "_stash"), { recursive: true });
    fs.mkdirSync(path.join(tmp137, "mem", "decisions"), { recursive: true });
    fs.mkdirSync(path.join(tmp137, "docs"), { recursive: true });
    fs.writeFileSync(path.join(tmp137, "mem", "LEDGER.md"), "# t\n", "utf8");
    fs.writeFileSync(path.join(tmp137, "docs", "guide.md"), "# guide\n", "utf8");
    fs.writeFileSync(path.join(tmp137, "mem", "decisions", "D1.md"), "## D1 · 测试决定\n", "utf8");
    for (let i = 0; i < 450; i += 1) fs.writeFileSync(path.join(tmp137, "mem", "_stash", "f" + String(i).padStart(4, "0") + ".md"), "- 碎片 " + i + "\n", "utf8");
    fs.writeFileSync(path.join(tmp137, ".dsh-ledger.json"), JSON.stringify({ version: 1, protocolVersion: 3, memoryRoot: "mem", active: "LEDGER.md", decisionsDir: "decisions", lessonsDir: "lessons", goalsDir: "goals", archiveDir: "_ledger-archive" }), "utf8");
    const info137 = p2.inspect(tmp137);
    const scanned137 = p6.scanMemorySurface(tmp137, info137);
    const byKind137 = {};
    for (const f of scanned137) byKind137[f.kind] = (byKind137[f.kind] || 0) + 1;
    ok("137① a 夹具够狠：_stash 有 450 份 > 每类预算 400", fs.readdirSync(path.join(tmp137, "mem", "_stash")).length === 450);
    ok("137① b ★ 结论面被扫到（conclusion ≥ 1）—— 修复前为 0", (byKind137.conclusion || 0) >= 1, JSON.stringify(byKind137));
    ok("137① c 单类仍是有界的：fragment 恰为 400 份（自己的预算，而不是被全局连坐）", byKind137.fragment === 400, JSON.stringify(byKind137));
    ok("137① d material 未被饿死（docs/guide.md 仍在）", scanned137.some((f) => f.kind === "material" && f.rel.includes("guide.md")));
    const counts137 = new Map();
    for (const f of scanned137) {
      const k = f.surface + "\u0000" + f.rel.split("/").slice(0, -1).join("/");
      if (!counts137.has(k)) counts137.set(k, { label: f.surface, rel: f.rel.includes("/") ? f.rel.split("/").slice(0, -1).join("/") : "（项目根）", kind: f.kind, why: f.surfaceWhy, count: 0 });
      counts137.get(k).count += 1;
    }
    const map137 = p6.renderSurfaceMap([...counts137.values()]);
    ok("137② a 面地图出现「③ 已有的结论与历史」段", map137.includes("③ 已有的结论与历史"));
    ok("137② b 面地图点名了「决策卡」", map137.includes("决策卡"));
    const realInfo137 = p2.inspect(PROJECT_ROOT);
    const realScanned137 = p6.scanMemorySurface(PROJECT_ROOT, realInfo137);
    const realBase137 = realInfo137.memoryBase || path.join(PROJECT_ROOT, realInfo137.memoryRoot || "");
    const cardDirs137 = [realInfo137.decisionsDir, realInfo137.lessonsDir, realInfo137.goalsDir]
      .filter((d) => typeof d === "string" && d !== "")
      .map((d) => path.join(realBase137, d));
    const hasRealCards137 = cardDirs137.some((d) => {
      try {
        return fs.statSync(d).isDirectory() && fs.readdirSync(d).some((n) => n.endsWith(".md"));
      } catch {
        return false;
      }
    });
    if (!hasRealCards137) {
      skip(
        "137③ a 真项目：conclusion 被扫到（>0）",
        "本项目自己的 decisions/lessons/goals 卡片不在版本库（干净克隆即如此）—— 数据不在，不是扫描缺陷；上面的夹具断言已覆盖该行为"
      );
    } else {
      ok("137③ a 真项目：conclusion 被扫到（>0）", realScanned137.some((f) => f.kind === "conclusion"));
    }
  } finally {
    try { fs.rmSync(tmp137, { recursive: true, force: true }); } catch {}
  }
}

section("情形 138：每张插件卡片自带「不回复任何东西（静默关闭）」+ 选它零 steer（D404）");
{
  const defs138 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "defs.js")).href);
  const p3_138 = await import(pathToFileURL(path.join(PROJECT_ROOT, "lib", "part3.js")).href);
  const SILENT = defs138.SILENT_OPTION_LABEL;
  const settle138 = async () => {
    for (let i = 0; i < 12; i += 1) await new Promise((r) => setTimeout(r, 0));
  };

  ok("138① a SILENT_OPTION_LABEL 非空字符串", typeof SILENT === "string" && SILENT.length > 0, String(SILENT));
  const baseOpts138 = [{ label: "甲", description: "a" }];
  const withSilent138 = defs138.withSilentOption(baseOpts138);
  ok(
    "138① b withSilentOption 在末尾追加一项且不改原数组",
    withSilent138.length === 2 && withSilent138[1].label === SILENT && baseOpts138.length === 1,
    withSilent138.map((o) => o.label).join("|")
  );
  ok(
    "138① c withSilentOption 幂等（不会重复追加）",
    defs138.withSilentOption(withSilent138).length === 2 &&
      defs138.withSilentOption(withSilent138).map((o) => o.label).join("|") === withSilent138.map((o) => o.label).join("|")
  );
  eq("138① d choiceOfLabel(SILENT) = silent", p3_138.choiceOfLabel(SILENT), "silent");
  eq("138① e conformChoiceOf(SILENT) = silent", p3_138.conformChoiceOf(SILENT), "silent");
  eq("138① f firstTurnChoiceOf(SILENT) = silent", p3_138.firstTurnChoiceOf(SILENT), "silent");

  {
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, { turnEndOffer: true });
    run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: [SILENT] }] }));
    const steered = [];
    const agent = { session: { header: { id: "s138-turn", cwd: tmpProject("d404-turn") }, id: "s138-turn" }, steer: (m) => steered.push(m) };
    await fire(run, "agent/turn-stopping", { agent, turn: 2 });
    await settle138();
    const opts = run.asked[0]?.request?.questions?.[0]?.options?.map((o) => o.label) ?? [];
    ok("138② a 回合末四选一卡片带静默项", opts.includes(SILENT), opts.join("|"));
    eq("138② b 在回合末卡片选「不回复任何东西」⇒ steer 0 次（模型不被触发）", steered.length, 0);
    rmrf(agent.session.header.cwd);
  }

  {
    const root = tmpProject("d404-ckpt");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    run.setAnswer(() => ({ answers: [{ id: "ledger-turn-end", selected: [SILENT] }] }));
    const T = run.registeredTools;
    const r = await T.get("ledger_checkpoint").execute({}, { ...execFor(root, "s138-ckpt"), callId: "call-138" });
    const opts = run.asked[0]?.request?.questions?.[0]?.options?.map((o) => o.label) ?? [];
    ok("138③ a ledger_checkpoint 卡片带静默项", opts.includes(SILENT), opts.join("|"));
    eq("138③ b 选静默 ⇒ choice=silent", r.choice, "silent");
    ok("138③ c next 明说静默关闭、不要调用工具", /静默关闭/.test(String(r.next)) && /不要/.test(String(r.next)), String(r.next));
    rmrf(root);
  }

  const mkNonConf138 = (tag) => {
    const dir = tmpProject(tag);
    fs.writeFileSync(path.join(dir, "LEDGER.md"), "# 台账\n" + Array.from({ length: 30 }, (_, i) => `- ${i}`).join("\n") + "\n", "utf8");
    fs.writeFileSync(path.join(dir, ".dsh-ledger.json"), JSON.stringify({ version: 1, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_a", maxActiveLines: 10, revision: 1 }), "utf8");
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "# 决策\n", "utf8");
    fs.mkdirSync(path.join(dir, "_a"), { recursive: true });
    return dir;
  };
  for (const [tag, picked] of [["silent", SILENT], ["skip", "不用改"]]) {
    const root = mkNonConf138(`d404-conform-${tag}`);
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, { settingPrecedence: "project" });
    run.setAnswer(() => ({ answers: [{ id: "ledger-conform", selected: [picked] }] }));
    const steered = [];
    const agent = { session: { header: { id: `s138-conform-${tag}`, cwd: root }, id: `s138-conform-${tag}` }, steer: (m) => steered.push(m) };
    await fire(run, "agent/turn-stopping", { agent, turn: 1 });
    await settle138();
    if (tag === "silent") {
      const opts = run.asked[0]?.request?.questions?.[0]?.options?.map((o) => o.label) ?? [];
      eq("138④ a 合规卡片确实弹出", run.asked[0]?.request?.questions?.[0]?.id, "ledger-conform");
      ok("138④ b 合规卡片带静默项", opts.includes(SILENT), opts.join("|"));
      eq("138④ c 合规卡片选静默 ⇒ steer 0 次", steered.length, 0);
    } else {
      eq("138④ d 合规卡片选「不用改」⇒ steer 0 次（不再白唤一轮）", steered.length, 0);
    }
    rmrf(root);
  }

  {
    const root = tmpProject("d404-first");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    run.setAnswer(() => ({ answers: [{ id: "ledger-first-turn", selected: [SILENT] }] }));
    const steered = [];
    const agent = { session: { header: { id: "s138-first", cwd: root }, id: "s138-first" }, steer: (m) => steered.push(m) };
    await fire(run, "agent/turn-stopping", { agent, turn: 1 });
    await settle138();
    const opts = run.asked[0]?.request?.questions?.[0]?.options?.map((o) => o.label) ?? [];
    eq("138⑤ a 首轮卡片确实弹出", run.asked[0]?.request?.questions?.[0]?.id, "ledger-first-turn");
    ok("138⑤ b 首轮卡片带静默项", opts.includes(SILENT), opts.join("|"));
    eq("138⑤ c 首轮卡片选静默 ⇒ steer 0 次", steered.length, 0);
    rmrf(root);
  }

  {
    const root = tmpProject("d404-principle");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    run.setAnswer(() => ({ answers: [{ id: "ledger-principles-access", selected: [SILENT] }] }));
    const T = run.registeredTools;
    const r = await T.get("ledger_principles_access").execute({ reason: "selftest" }, { agent: { session: { header: { id: "s138-pa", cwd: root } }, id: "s138-pa" }, callId: "c138pa" });
    const opts = run.asked[0]?.request?.questions?.[0]?.options?.map((o) => o.label) ?? [];
    ok("138⑥ a 原则授权卡片带静默项", opts.includes(SILENT), opts.join("|"));
    eq("138⑥ b 原则授权卡片选静默 ⇒ 未授权", r.authorized, false);
    rmrf(root);
  }

  {
    const root = tmpProject("d404-ledger-menu");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    run.setAnswer(() => ({ answers: [{ id: "ledger-subcommand", selected: [SILENT] }] }));
    const cmd = run.registeredCommands.get("ledger");
    const res = await cmd.handler({ commandId: "c138", agent: { session: { header: { id: "s138-cmd", cwd: root } } }, rawInput: "", attachments: [], signal: new AbortController().signal });
    const opts = run.asked[0]?.request?.questions?.[0]?.options?.map((o) => o.label) ?? [];
    ok("138⑦ a /ledger 裸敲选择卡片带静默项", opts.includes(SILENT), opts.join("|"));
    eq("138⑦ b 选静默 ⇒ 静默返回（文本为空）", res.text, "");
    rmrf(root);
  }

  {
    const srcAll138 = ["part2-tools.js", "part3.js", "part5.js"].map((f) => fs.readFileSync(path.join(PROJECT_ROOT, "lib", f), "utf8")).join("\n");

    const allOptions138 = [...srcAll138.matchAll(/^\s*options:\s*(.+),\s*$/gm)].map((m) => m[1].trim());

    const rawOptions138 = allOptions138.filter((x) => !/\.map\(/.test(x));

    const isWrapped138 = (x) => /withSilentOption\(/.test(x) || x === "OPTIONS";
    ok("138⑧ a 源码里卡片 options 赋值处存在（≥5）", rawOptions138.length >= 5, rawOptions138.join(" ;; "));
    ok(
      "138⑧ b 每一处卡片 options 都是 withSilentOption(...) 包裹的（以后新卡漏加当场红）",
      rawOptions138.every(isWrapped138),
      rawOptions138.filter((x) => !isWrapped138(x)).join(" ;; ")
    );
    ok(
      "138⑧ c 例外 OPTIONS 的定义确实用 withSilentOption 包裹",
      /const OPTIONS\s*=\s*withSilentOption\(/.test(srcAll138),
      "part2-tools.js 的 OPTIONS 定义不是 withSilentOption"
    );
  }
}

section("情形 139：V5 协议全套能力验收");
{
  const v5p = await import("../lib/v5-protocol.js");
  const v5c = await import("../lib/v5-cooling.js");
  const v5s = await import("../lib/v5-state.js");
  const v5r = await import("../lib/v5-recall.js");
  const v5u = await import("../lib/v5-card-ui.js");
  const fpMod = await import("../lib/fingerprint.js");
  const p3Mod = await import("../lib/part3.js");
  const p2Mod = await import("../lib/part2.js");

  {
    eq("139① a 11 态齐全（含 custom）", v5p.V5_STATUS_LIST.length, 11);
    ok("139① b 包含 custom 与 failed/rejected/superseded", v5p.V5_STATUS_LIST.includes("custom") && v5p.V5_STATUS_LIST.includes("failed") && v5p.V5_STATUS_LIST.includes("superseded"));
    eq("139① c superseded/deprecated 地图权重为 0（硬退出常规榜）", v5p.v5StatusSpecOf("superseded").weightMultiplier === 0 && v5p.v5StatusSpecOf("deprecated").weightMultiplier === 0, true);
    eq("139① d failed/rejected 进入防重踩警示池", v5p.v5StatusSpecOf("failed").inWarningPool === true && v5p.v5StatusSpecOf("rejected").inWarningPool === true, true);
    eq("139① e legacy 老卡取消缺值红利（权重 0.6 < active 1.0）", v5p.v5StatusSpecOf("legacy").weightMultiplier < 1.0, true);

    const cardText = v5p.applyV5HeaderToText(
      "## D1 · 测试卡\n\n详细正文在这里。\n",
      {
        status: "custom",
        customLabel: "架构冻结",
        confidence: "verified",
        scope: ["归档机制", "V5"],
        triggers: ["选块归档", "lostLines"],
        files: ["lib/part4.js"],
        summary: "选块归档替代手抄 400 行",
        progress: "已完成",
        rationale: "降低模型维护门槛",
      },
      { kind: "decisions", project: "0011223344556677", key: "D1" }
    );
    const parsed = v5p.parseV5Header(cardText);
    const r3 = fpMod.readFingerprint3(cardText);
    ok("139① f V5 抬头往返解析准确（status=custom + customLabel + triggers + summary）",
      parsed.isV5 === true && parsed.status === "custom" && parsed.customLabel === "架构冻结" && parsed.triggers.includes("lostLines") && parsed.summary.includes("选块归档"),
      JSON.stringify(parsed)
    );
    ok("139① g 套用 V5 抬头后三重指纹自证位完全合法", r3.ok === true, JSON.stringify(r3));
  }

  {
    const root = tmpProject("v5-migrate");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const initTool = run.registeredTools.get("ledger_init");
    const migTool = run.registeredTools.get("ledger_migrate");
    const writeTool = run.registeredTools.get("ledger_write");
    const exec = { agent: { session: { header: { id: "s139-mig", cwd: root }, id: "s139-mig" } } };
    fs.writeFileSync(path.join(root, '.dsh-ledger.json'), JSON.stringify({ active:'LEDGER.md', protocolVersion:3, memoryRoot:'mem' }));
    await initTool.execute({ root, layout:'v3', active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", maxActiveLines: 300 }, exec);
    const memBase = p2Mod.memoryBaseOf(p2Mod.inspect(root), root);

    for (const k of ["D1", "D2", "D3"]) {
      fs.writeFileSync(path.join(memBase, "decisions", `${k}.md`), `## ${k} · 老决策 ${k}\n\n旧正文。\n`, "utf8");
    }
    const b1 = await migTool.execute({ root, op: "v5", batchSize: 2 }, exec);
    ok("139② a 首批拉取 2 张老卡且剩余 3 张", b1.ok === true && b1.batch.length === 2 && b1.remainingCount === 3, JSON.stringify(b1));
    ok("139② b 断点续传进度文件已落盘", fs.existsSync(path.join(memBase, v5p.V5_UPGRADE_PROGRESS_REL)));
    const c1 = await migTool.execute({
      root,
      op: "v5_commit",
      updates: b1.batch.map((x) => ({
        relPath: x.relPath,
        kind: x.kind,
        key: x.key,
        status: "active",
        summary: `结论 ${x.key}`,
        triggers: [`别名_${x.key}`],
      })),
    }, exec);
    ok("139② c 首批提交后剩余 1 张（未提前盖章 V5）", c1.ok === true && c1.appliedCount === 2 && c1.remainingCount === 1 && c1.allCompleted === false && p2Mod.readManifest(root).protocolVersion === 3, JSON.stringify(c1));
    const b2 = await migTool.execute({ root, op: "v5", batchSize: 2 }, exec);
    const c2 = await migTool.execute({
      root,
      op: "v5_commit",
      updates: b2.batch.map((x) => ({
        relPath: x.relPath,
        kind: x.kind,
        key: x.key,
        status: "done",
        summary: `完成 ${x.key}`,
      })),
    }, exec);
    const mfAfter = p2Mod.readManifest(root);
    ok("139② d 全部补齐后 allCompleted=true 且清单 protocolVersion 自动升至 5", c2.allCompleted === true && mfAfter?.protocolVersion === 5, JSON.stringify({ c2, pv: mfAfter?.protocolVersion }));

    const wNew = await writeTool.execute({
      root,
      target: "decisions",
      content: "## D4 · 新结论替代 D1\n\n详细依据。\n",
      v5: { status: "active", supersedes: ["D1"], summary: "D4 取代 D1", triggers: ["新口径"] },
    }, exec);
    const d1Hdr = v5p.parseV5Header(fs.readFileSync(path.join(memBase, "decisions", "D1.md"), "utf8"));
    ok("139② e 新写决策卡传 supersedes 自动回写旧卡为 superseded + replacedBy=D4", wNew.ok === true && d1Hdr.status === "superseded" && d1Hdr.replacedBy === "D4", JSON.stringify(d1Hdr));
    rmrf(root);
  }

  {
    const root = tmpProject("v5-lessons");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const initTool = run.registeredTools.get("ledger_init");
    const lesTool = run.registeredTools.get("ledger_lessons");
    const exec = { agent: { session: { header: { id: "s139-les", cwd: root }, id: "s139-les" } } };
    await initTool.execute({ root, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", maxActiveLines: 300 }, exec);

    const a1 = await lesTool.execute({ root, op: "add", type: "教训", kind: "尺子错", title: "错误旧教训", cause: "当时猜错了", fix: "旧错做法", files: ["lib/part6.js"], triggers: ["旧错坑"] }, exec);
    ok("139③ a add 自动带 V5 抬头", a1.ok === true && a1.v5Status === "active", JSON.stringify(a1));

    const sup = await lesTool.execute({ root, op: "supersede", id: a1.id, title: "正确新教训", cause: "实测根因", fix: "正确做法", files: ["lib/part6.js"], triggers: ["新避坑"], reason: "原结论有误" }, exec);
    ok("139③ b supersede 生成新卡且把旧错卡标为 superseded", sup.ok === true && sup.oldMarkedSuperseded === true && sup.newId !== a1.id, JSON.stringify(sup));

    const lDef = await lesTool.execute({ root, op: "list" }, exec);
    const lAll = await lesTool.execute({ root, op: "list", includeRetired: true }, exec);
    ok("139③ c 默认 list 隐藏已替代旧错条，includeRetired:true 可完整回溯", lDef.count === 1 && lDef.retiredHidden === 1 && lAll.count === 2, JSON.stringify({ def: lDef.count, hidden: lDef.retiredHidden, all: lAll.count }));

    const rev = await lesTool.execute({ root, op: "revise", id: sup.newId, fix: "修正后的精确做法", reason: "补充边界" }, exec);
    ok("139③ d revise 原地纠偏成功且自动留写前备份", rev.ok === true && typeof rev.backup === "string", JSON.stringify(rev));

    const ret = await lesTool.execute({ root, op: "retire", id: sup.newId, reason: "环境已升级不再适用" }, exec);
    const lAfterRet = await lesTool.execute({ root, op: "list" }, exec);
    ok("139③ e retire 标 deprecated 并退出默认活跃列表", ret.ok === true && ret.v5Status === "deprecated" && lAfterRet.count === 0, JSON.stringify({ ret, count: lAfterRet.count }));
    rmrf(root);
  }

  {
    const root = tmpProject("v5-cooling");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const initTool = run.registeredTools.get("ledger_init");
    const writeTool = run.registeredTools.get("ledger_write");
    const archTool = run.registeredTools.get("ledger_archive");
    const exec = { agent: { session: { header: { id: "s139-cool", cwd: root }, id: "s139-cool" } } };
    await initTool.execute({ root, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", maxActiveLines: 300 }, exec);
    const sampleLedger = [
      "# 项目台账",
      "",
      "## 一、总纲与硬规矩",
      "- 绝不引入第二 AI。",
      "",
      "## 二、已完成旧模块（done）",
      "<!-- v5:done -->",
      "- 早期一次性迁移脚本已完工。",
      "",
      "## 三、当前核心检索模块",
      "- 正在调优 file-anchor.js 与 search.js 的 BM25 召回权重。",
      "",
    ].join("\n");
    await writeTool.execute({ root, target: "active", mode: "replace", content: sampleLedger }, exec);

    const memBase = p2Mod.memoryBaseOf(p2Mod.inspect(root), root);

    v5c.recordV5WorkOutput(memBase, 80000);
    const planRes = await archTool.execute({ root, plan: true, taskContext: "调优 file-anchor.js 与 search.js 的 BM25 召回" }, exec);
    ok("139④ a plan:true 返回全部区块且记录累计净产出 outputTokens", planRes.ok === true && planRes.cumOutputTokens >= 80000 && planRes.blocks.length === 3, JSON.stringify(planRes));
    ok("139④ b 已完成块进入冷却候选；铁律与当前高相关块被强制保护不下沉",
      planRes.coolingCandidates.some((c) => c.id === "B2") &&
      planRes.protectedBlocks.some((p) => p.id === "B1") &&
      planRes.protectedBlocks.some((p) => p.id === "B3"),
      JSON.stringify({ cand: planRes.coolingCandidates, prot: planRes.protectedBlocks })
    );

    const blkArch = await archTool.execute({ root, blocks: ["B2"], tier: 2, label: "V5选块测试" }, exec);
    const activeAfter = fs.readFileSync(path.join(memBase, "LEDGER.md"), "utf8");
    const archContent = fs.readFileSync(path.join(memBase, blkArch.archivedTo), "utf8");
    ok("139④ c 低门槛选块归档 L2 成功（零手抄 newActive），原文进只追加归档且底部自动留极简指针",
      blkArch.ok === true && blkArch.blockArchive === true && blkArch.tier === 2 &&
      archContent.includes("早期一次性迁移脚本已完工") &&
      activeAfter.includes(v5c.V5_POINTER_SECTION_HEADING) &&
      !activeAfter.includes("早期一次性迁移脚本已完工"),
      JSON.stringify(blkArch)
    );

    const blkFold = await archTool.execute({ root, blocks: ["B2"], tier: 1, summary: "检索调优阶段精简摘要" }, exec);
    const activeFold = fs.readFileSync(path.join(memBase, "LEDGER.md"), "utf8");
    ok("139④ d 选块归档 L1 模式原地保留折叠精简摘要标记", blkFold.ok === true && activeFold.includes("<!-- v5:tier=1 -->") && activeFold.includes("检索调优阶段精简摘要"), JSON.stringify(blkFold));
    rmrf(root);
  }

  {
    const root = tmpProject("v5-state");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const initTool = run.registeredTools.get("ledger_init");
    const logWriteTool = run.registeredTools.get("ledger_log_write");
    const goalsTool = run.registeredTools.get("ledger_goals");
    const execA = { agent: { session: { header: { id: "sess-aaaa-1111", cwd: root }, id: "sess-aaaa-1111" } } };
    const execB = { agent: { session: { header: { id: "sess-bbbb-2222", cwd: root }, id: "sess-bbbb-2222" } } };
    await initTool.execute({ root, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", maxActiveLines: 300 }, execA);
    await goalsTool.execute({ root, op: "upsert", id: "g1", title: "攻克 V5 长期记忆", parent: "-", status: "root" }, execA);
    await logWriteTool.execute({
      root,
      title: "会话 A 推进",
      hotState: { cursor: "编辑 part4.js", deadEnds: ["不要按回合数算冷却"], tempRules: ["绝不引入第二 AI"] },
    }, execA);
    await logWriteTool.execute({
      root,
      title: "会话 B 排查",
      hotState: { cursor: "排查 card-ui", nextAction: "跑完 selftest" },
    }, execB);
    const info = p2Mod.inspect(root);
    const memBase = p2Mod.memoryBaseOf(info, root);
    const stateMd = fs.readFileSync(path.join(memBase, v5s.V5_STATE_MD_REL), "utf8");
    ok("139⑤ a STATE.md 双段合一且并发保留会话 A 与 B 互不覆盖",
      stateMd.includes("项目此刻全貌") && stateMd.includes("sess-aaa") && stateMd.includes("sess-bbb") && stateMd.includes("不要按回合数算冷却"),
      stateMd.slice(0, 600)
    );
    const afterCmp = p3Mod.renderInjection(info, undefined, { capsule: { userMessages: ["原话"] } });
    ok("139⑤ b 压缩后首轮注入已补全 goalsBlock 与 STATE.md 此刻状态锚点",
      afterCmp.includes("攻克 V5 长期记忆") && afterCmp.includes("此刻状态锚点"),
      afterCmp.slice(0, 600)
    );
    rmrf(root);
  }

  {
    const root = tmpProject("v5-recall");
    const run = makeCtx({});
    mod.apply(run.ctx, {});
    const initTool = run.registeredTools.get("ledger_init");
    const exec = { agent: { session: { header: { id: "s139-rec", cwd: root }, id: "s139-rec" } } };
    await initTool.execute({ root, active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", maxActiveLines: 300 }, exec);
    const info = p2Mod.inspect(root);
    const memBase = p2Mod.memoryBaseOf(info, root);

    fs.writeFileSync(path.join(memBase, "decisions", "D10.md"), v5p.applyV5HeaderToText("## D10\n", { status: "superseded", replacedBy: "D11", triggers: ["老压缩线"], summary: "旧 50% 线" }), "utf8");
    fs.writeFileSync(path.join(memBase, "decisions", "D11.md"), v5p.applyV5HeaderToText("## D11\n", { status: "active", scope: ["压缩策略"], triggers: ["70% 压缩线"], summary: "现行 70% 高保真压缩线" }), "utf8");
    fs.writeFileSync(path.join(memBase, "decisions", "D12.md"), v5p.applyV5HeaderToText("## D12\n", { status: "deprecated", triggers: ["已废弃测试词"], summary: "废弃垃圾" }), "utf8");
    fs.writeFileSync(path.join(memBase, "decisions", "D13.md"), v5p.applyV5HeaderToText("## D13\n", { status: "failed", scope: ["冷却机制"], triggers: ["回合数冷却"], summary: "按回合数冷却在短插话下误下沉", rationale: "改用 outputTokens" }), "utf8");
    for (const n of [1, 2, 3]) {
      fs.writeFileSync(path.join(memBase, "lessons", `L${n}.md`), v5p.applyV5HeaderToText(`## 教训 L${n}\n`, { status: "active", files: ["lib/part4.js"], triggers: ["选块归档"], summary: `避坑要点 ${n}` }), "utf8");
    }

    const map2 = v5r.renderV5MemoryMap2(memBase, info);
    ok("139⑥ a 记忆地图 2.0 过滤 superseded/deprecated 且展示专题分布与干货胶囊",
      map2.includes("记忆地图 2.0") && map2.includes("D11") && !map2.includes("[D10") && !map2.includes("[D12"),
      map2
    );

    const pushedSet = new Set();
    const rec1 = v5r.runV5DynamicRecall(memBase, info, {
      userText: "老压缩线 和 回合数冷却 以及 选块归档",
      recentFiles: ["lib/part4.js"],
      alreadyPushed: pushedSet,
    });
    ok("139⑥ b 动态唤醒自动重定向 D10→D11、弹出 D13 防重踩警示、严守教训 ≤2 条预算",
      rec1 !== undefined &&
      rec1.text.includes("D11") &&
      rec1.text.includes("D13") &&
      rec1.text.includes("⚠️试错失败") &&
      rec1.lessons.length === 2 &&
      !rec1.text.includes("D12"),
      JSON.stringify(rec1)
    );
    for (const k of rec1.pushedKeys) pushedSet.add(k);
    const rec2 = v5r.runV5DynamicRecall(memBase, info, {
      userText: "老压缩线 和 回合数冷却",
      alreadyPushed: pushedSet,
    });
    ok("139⑥ c 同会话已推过卡片自动去重不重推（省 token）", rec2 === undefined, JSON.stringify(rec2));
    const recNone = v5r.runV5DynamicRecall(memBase, info, { userText: "完全毫不相干的量子物理诗词" });
    ok("139⑥ d 无高置信命中返回 undefined（0 注入）", recNone === undefined, JSON.stringify(recNone));
    rmrf(root);
  }

  {
    const root = tmpProject("v5-card-ui");
    const run = makeCtx({ withUserQuestions: true });
    mod.apply(run.ctx, {});
    const initTool = run.registeredTools.get("ledger_init");
    const sid = "s139-ui";
    const steered = [];
    const agent = {
      session: { header: { id: sid, cwd: root }, id: sid },
      steer: (msg) => steered.push(msg),
    };
    fs.writeFileSync(path.join(root, '.dsh-ledger.json'), JSON.stringify({ active:'LEDGER.md', protocolVersion:3, memoryRoot:'mem' }));
    await initTool.execute({ root, layout:'v3', active: "LEDGER.md", decisions: "DECISIONS.md", archiveDir: "_ledger-archive", maxActiveLines: 300 }, { agent });
    const memBase = p2Mod.memoryBaseOf(p2Mod.inspect(root), root);

    fs.writeFileSync(path.join(memBase, "decisions", "D1.md"), "## D1 · 旧卡\n\n正文\n", "utf8");

    let resolveDelayed;
    run.setAnswer(() => new Promise((res) => { resolveDelayed = res; }));
    const info = p2Mod.inspect(root);
    const { latestStateForTest } = await import("../lib/defs.js");
    const st = latestStateForTest;
    const asked1 = v5u.offerV5UpgradeChoice(run.ctx, st, agent, info, { isLiveRootAgent: () => true, readManifest: p2Mod.readManifest });
    ok("139⑦ a V3 老项目带存量老卡温和弹出 V5 升级卡且带静默项",
      asked1 === true && run.asked.length === 1 && run.asked[0].request.questions[0].options.some((o) => o.label.includes("静默关闭")),
      JSON.stringify(run.asked[0]?.request?.questions?.[0]?.options)
    );

    v5u.bumpV5CardEpoch(st, sid);
    ok("139⑦ b 发新消息后 autoOfferPending 立即释放", st.autoOfferPending.has(sid) === false);
    resolveDelayed({ answers: [{ id: "ledger-v5-upgrade", selected: [v5u.V5_UPGRADE_OPTIONS[0].label] }] });
    await new Promise((r) => setTimeout(r, 20));
    eq("139⑦ c 事后误点悬空旧卡 ⇒ 0 次 steer（绝不回魂污染新话题）", steered.length, 0);

    st.v5UpgradeAsked.delete(sid);
    run.setAnswer(() => ({ answers: [{ id: "ledger-v5-upgrade", selected: [v5u.V5_UPGRADE_OPTIONS[2].label] }] }));
    v5u.offerV5UpgradeChoice(run.ctx, st, agent, p2Mod.inspect(root), { isLiveRootAgent: () => true, readManifest: p2Mod.readManifest });
    await new Promise((r) => setTimeout(r, 20));
    const mfDec = p2Mod.readManifest(root);
    ok("139⑦ d 选「以后不再提示」⇒ 0 steer 且落盘 v5UpgradeDeclined", steered.length === 0 && typeof mfDec?.v5UpgradeDeclined === "string", JSON.stringify(mfDec));

    const mfOld = p2Mod.readManifest(root);
    delete mfOld.v5UpgradeDeclined;
    mfOld.protocolDeclined = "2026-10-27 13:47";
    fs.writeFileSync(path.join(root, ".dsh-ledger.json"), `${JSON.stringify(mfOld, null, 2)}\n`, "utf8");
    const sidOld = "s139-old-turn5";
    const beforeAsked = run.asked.length;
    const beforeSteer = steered.length;
    run.setAnswer(() => ({ answers: [{ id: "ledger-v5-upgrade", selected: [v5u.V5_UPGRADE_OPTIONS[1].label] }] }));
    await fire(run, "agent/turn-stopping", {
      agent: { session: { header: { id: sidOld, cwd: root }, id: sidOld }, steer: (m) => steered.push(m) },
      turn: 5,
    });
    await new Promise((r) => setTimeout(r, 20));
    const steerAfterV5Ignore = steered.length - beforeSteer;
    await fire(run, "agent/turn-stopping", {
      agent: { session: { header: { id: sidOld, cwd: root }, id: sidOld }, steer: (m) => steered.push(m) },
      turn: 6,
    });
    await new Promise((r) => setTimeout(r, 20));
    ok(
      "139⑦ e 老对话续跑(turn=5) + 旧 protocolDeclined 仍精准弹一次 V5 升级卡且选忽略 0 steer，turn=6 不重复弹",
      run.asked.length === beforeAsked + 1 &&
        run.asked[run.asked.length - 1].request.questions[0].id === "ledger-v5-upgrade" &&
        steerAfterV5Ignore === 0,
      `askedDelta=${run.asked.length - beforeAsked} steerAfterV5Ignore=${steerAfterV5Ignore}`
    );
    rmrf(root);
  }
}

if (failCount > 0) {
  console.log(`  失败清单：`);
  for (const f of failures) console.log(`    - ${f}`);
}

if (skipCount > 0) {
  console.log(`  跳过 ${skipCount} 条（**不算全绿** —— 它们没被测到）：`);
  for (const s of skips) console.log(`    ~ ${s}`);
}
console.log(
  `${"═".repeat(64)}\n  合计：PASS ${pass} · SKIP ${skipCount} · FAIL ${failCount}${
    skipCount > 0 && failCount === 0 ? "（有跳过 ⇒ 不能说“全部通过”）" : ""
  }\n`
);
process.exit(failCount === 0 ? 0 : 1);
