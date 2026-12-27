import fs from "node:fs";
import path from "node:path";
import { L0_KINDS, L3_EXCLUDE, LOG_BRIEF_CHARS, LOG_FLUSH_DEBOUNCE_MS, name } from "./defs.js";
import { numOf, tagOfId } from "./part1.js";
import { toGitRel } from "./base.js";
import { formatQuestionEvidence } from './continuity-session.js';
import { briefOf, ensureDir, fileOpsOf, git, gitAdd, inspect, isErrorResult, isUnder, isUnderReal, levelOn, logDirOf, logFileRel, memoryBaseOf, projectRootOf, refuseIfMemoryRootUnsafe, renderUserMessageLine, shouldAutoStage, stampSec, userMessageOf } from "./part2.js";

export function createLogCollector(ctx) {

  const pendingCalls = new Map();

  const commandNames = new Map();

  const buffers = new Map();

  let timer;

  function rememberCommand(id, name) {
    if (typeof id !== "string" || id === "" || typeof name !== "string" || name === "") return;
    commandNames.set(id, name);
    if (commandNames.size > 64) {

      const oldest = commandNames.keys().next().value;
      if (oldest !== undefined) commandNames.delete(oldest);
    }
  }

  function bucketFor(root, sid, memBase) {
    const key = `${root}\u0000${sid}`;
    let b = buffers.get(key);
    if (b === undefined) {
      b = { root, sid, memBase, lines: new Map() };
      buffers.set(key, b);
    } else if (typeof memBase === "string" && memBase !== "") {

      b.memBase = memBase;
    }
    return b;
  }

  function push(b, fileRel, line) {
    if (fileRel === undefined || line === undefined || line === "") return;
    let arr = b.lines.get(fileRel);
    if (arr === undefined) {
      arr = [];
      b.lines.set(fileRel, arr);
    }
    arr.push(line);
  }

  function arm() {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;

      flushAll(false);
    }, LOG_FLUSH_DEBOUNCE_MS);

    if (typeof timer.unref === "function") timer.unref();
  }

  function flushAll(stage, onlySid) {
    for (const [key, b] of [...buffers.entries()]) {
      if (onlySid !== undefined && b.sid !== onlySid) continue;
      try {
        const written = [];

        const infoForGuard = inspect(b.root);
        const unsafeLog = refuseIfMemoryRootUnsafe(infoForGuard, ["logDir"]);
        if (unsafeLog !== undefined) {

          try {
            ctx.logger?.warn?.(`${name}: 记忆根越界 ⇒ 日志这次一个字节都不写：${unsafeLog.reason}`);
          } catch {   }
          b.lines.clear();
          continue;
        }
        const liveBase = memoryBaseOf(infoForGuard, b.root);
        if (typeof liveBase === "string" && liveBase !== "") b.memBase = liveBase;
        for (const [fileRel, lines] of b.lines.entries()) {
          if (lines.length === 0) continue;
          const questionFile = /^L4-questions(?:-\d+)?\.md$/i.test(path.basename(fileRel));
          if (questionFile && !levelOn(infoForGuard, 'L4')) continue;
          const base = typeof b.memBase === "string" && b.memBase !== "" ? b.memBase : b.root;
          const abs = path.resolve(base, fileRel);
          if (!isUnderReal(base, abs).ok) continue;
          try {
            const st = fs.lstatSync(abs);
            if (st.isSymbolicLink() || (questionFile && st.nlink !== 1)) continue;
          } catch {

          }
          ensureDir(path.dirname(abs));

          fs.appendFileSync(abs, lines.join("\n") + "\n", "utf8");

          if (!questionFile) written.push(toGitRel(b.root, abs));
        }
        b.lines.clear();

        if (stage === true && written.length > 0) {
          const info = inspect(b.root);

          if (shouldAutoStage(info).allow) {
            gitAdd(b.root, written);
          }
        }
      } catch (e) {
        try {
          ctx.logger?.warn?.(`${name}: 日志落盘失败已忽略：${String((e && e.message) || e)}`);
        } catch {

        }

        b.lines.clear();
      }
      void key;
    }
  }

  function flushNow() {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    flushAll(true);
  }

  function consume(root, sid, event, extra) {
    const info = inspect(root);
    if (logDirOf(info) === undefined) return;
    const type = event?.type;
    if (typeof type !== "string") return;
    const now = new Date();

    const b = bucketFor(root, sid, memoryBaseOf(info, root));

    if (type === "command/run") {
      rememberCommand(event.data?.commandId, event.data?.name);
    }

    const l0 = L0_KINDS[type];
    if (l0 !== undefined && levelOn(info, "L0")) {
      push(
        b,
        logFileRel(info, "L0", now),
        `- ${stampSec(now)} (${type}) ${l0(event.data, { ...extra, commandNames })}`
      );
    }

    if (type === "user/message" && levelOn(info, "L4")) {
      const um = userMessageOf(event);
      if (um !== undefined) {
        push(
          b,
          logFileRel(info, "L4", um.when),
          renderUserMessageLine(um.content, tagOfId(sid), um.when)
        );
      }
    }

    if (type === "tool/call") {
      const d = event.data ?? {};
      const callId = d.callId ?? d.toolCallId;
      const toolName = typeof d.name === "string" ? d.name : "?";
      if (typeof callId === "string" && callId !== "" && !L3_EXCLUDE.has(toolName)) {
        pendingCalls.set(JSON.stringify([root,sid,callId]), {
          at: stampSec(now),
          turn: d.turn,
          step: d.step,
          toolName,

          args: toolName === 'ask_user_question' || toolName === 'ledger_map' ? undefined : d.arguments,

          sid: String(sid),
        });

        if (pendingCalls.size > 5000) {
          const first = pendingCalls.keys().next();
          if (first.done !== true) pendingCalls.delete(first.value);
        }
      }

      if (levelOn(info, "L2")) {
        const { touched, read } = fileOpsOf(toolName, d.arguments);
        for (const { path: p, op } of touched) {
          push(b, logFileRel(info, "L2", now), `- ${stampSec(now)} (${op}) ${p}  [${toolName}]`);
        }
        for (const { path: p, op } of read) {
          push(b, logFileRel(info, "L2", now), `- ${stampSec(now)} (${op}) ${p}  [${toolName}]`);
        }
      }
      arm();
      return;
    }

    if (type === "tool/result") {
      const d = event.data ?? {};
      const callId = d.callId ?? d.toolCallId ?? d.message?.toolCallId;
      const key = JSON.stringify([root,sid,callId]);
      const pending = typeof callId === "string" ? pendingCalls.get(key) : undefined;
      if (pending !== undefined) {
        pendingCalls.delete(key);

        if (pending.toolName === 'ask_user_question' && extra?.session?.header?.id === sid && levelOn(info, 'L4')) {
          const when = Number.isSafeInteger(event.time) && Math.abs(event.time) <= 8640000000000000 ? new Date(event.time) : now;
          const tag = tagOfId(sid);
          for (const row of formatQuestionEvidence({session:extra.session}, event, root)) {
            push(b, logFileRel(info, 'L4', when, 'questions'), `- ${stampSec(when)} (question${tag ? ':'+tag : ''}) ${row.text}`);
          }
        }
        if (levelOn(info, "L3")) {
          const bad = isErrorResult(event) ? " [失败]" : "";
          const brief = briefOf(pending.toolName, pending.args, numOf("logBriefChars", LOG_BRIEF_CHARS));
          push(
            b,
            logFileRel(info, "L3", now),
            `- ${pending.at} (tool) t${pending.turn ?? "?"}/s${pending.step ?? "?"} ` +
              `${pending.toolName}${bad}${brief === "" ? "" : ` — ${brief}`}`
          );
        }
        arm();
      }
      return;
    }

    if (b.lines.size > 0) arm();
  }

  function forget(sid) {
    for (const [callId, p] of [...pendingCalls.entries()]) {

      if (p.sid === sid) pendingCalls.delete(callId);
    }
    flushAll(true, sid);
    for (const [key, b] of [...buffers.entries()]) {
      if (b.sid === sid) {
        buffers.delete(key);
      }
    }
  }

  return { consume, flushNow, forget, _buffers: buffers, _pending: pendingCalls };
}
