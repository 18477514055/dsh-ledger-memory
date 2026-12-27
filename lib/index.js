import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";

import { fileURLToPath } from "node:url";

import { CHECKPOINT_TOOL, INJECT_KIND, PRINCIPLE_GRANT_TOOL, SETTINGS_SNAPSHOT_MARK, blockSnapshots, effectivePressureTiers, fingerprintOf, name, newState, setActiveSettings, settingsBaselines } from "./defs.js";
import { compactVsInject, compactionEndSucceeded, currentSettings, hydrateCapsuleMemory, owedFor, persistCapsuleMemory, recordOwed, recordShadowedIndex, renderShadowedIndex, settingsOf, tagOfId, writeCapabilityManifest } from "./part1.js";
import { archiveEvictedUserMessage, createCapsuleMemory, createCapsulePersister, defineGoalsTool, defineLessonsTool, definePrinciplesAccessTool, defineProposePrincipleTool, deriveSettingsView, inspect, installSettingsRoutes, isFreshProject, lossless, projectRootOf, projectRootOfSession, renderCapsule, renderUserMessageBody } from "./part2.js";

import { installBoardRoutes, rememberSessionRoot, flushBoardRootsStore } from "./board-http.js";
import { TURN_CLOSE_ORDER } from "./recovery-state.js";
import { blockSnapshotKeyOf, commitSettingsBaseline, compactLineReport, createLogCollector, defineCheckpointTool, defineCompactTool, defineStatusTool, hardMaintenanceGateOn, measurePressure, obligationGaps, offerConformChoice, offerProjectChoice, offerTurnEndChoice, pullTurnEndObligation, renderCompactInjection, renderInjection, renderPressureNotice, renderTouchedForAi, runMidTurnCompact, shouldHandleSession, silentBecauseDecided, takeTouched, NO_RESTATE_AFTER_OBLIGATION } from "./part3.js";

import { detectEpilogueTriggers, MEMORY_QUERY_TOOLS, renderEpilogueHook } from "./epilogue.js";
import { defineArchiveTool, defineConformTool, defineHandoffTool, defineIndexTool, defineInitTool, defineLockTool, defineMigrateTool, defineNoteTool, defineReadTool, defineSearchTool, defineWriteTool } from "./part4.js";
import { armReinject, captureCapsuleBeforeCompact, defineLogTool, defineLogWriteTool, defineRecallTool, defineTriageTool, handleLedgerCommand, ledgerCommandDescription, ledgerInputHint, peekHfSource, popHfSource, runHighFidelityCompact, runIncrementalCompact, runTurnCompact } from "./part5.js";
import { defineExtensionTool } from "./part8tool.js";
import { memoryBaseOf, readManifest, isErrorResult, errorTextOf } from "./part2.js";
import { isLiveRootAgent, receiptPolicy } from "./part3.js";
import { wrapProjectTool, ledgerTargetPath } from './project-access.js';
import { findWorkspaceRoot, guessActive, logFileRel } from './part2.js';
import { recordV5WorkOutput } from "./v5-cooling.js";
import { runV5DynamicRecall, scanV5CardsForRecall } from "./v5-recall.js";
import { beginFocus, continuationContract, noteBlockUse, recordObject, resumeHint, sessionFocus, signalId } from './continuity-signals.js';
import * as workTools from './part4.js';
import { splitInjectionNotes } from './continuity-pages.js';
import { noteEvidenceRead, recallAcrossSources } from './continuity-evidence.js';
import { retainSessionEvidence } from './continuity-sources.js';
import { bumpV5CardEpoch, offerV5UpgradeChoice } from "./v5-card-ui.js";
import { defineMapTool, defineOpinionsTool } from "./memory-map-tools.js";
import {
  auditMapOrientation,
  buildMapDeliveryPacket,
  finalizeMapDelivery,
  renderOpeningMapOverview,
  renderPostCompactMapNote,
} from "./memory-map-delivery.js";
import { readV5HotSessions } from "./v5-state.js";
import { temporaryContext } from './temporary-items.js';

function visibleCompactSummary(session) {
  const log = session?.log;
  if (!Array.isArray(log)) return '';
  const parts = log.findLast(e => e?.type === 'compaction/summary')?.data?.summary;
  if (typeof parts === 'string') return parts;
  return Array.isArray(parts) ? parts.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n') : '';
}

export { name, inject, Config, __test } from "./defs.js";

export function injectHttpRoutes(ctx, mount) {
  return ctx.inject(["webServer"], (scope) => {

    let authScope;
    scope.inject(["connection", "connection.authentication"], (current) => {
      authScope = current;
      return () => { if (authScope === current) authScope = undefined; };
    });
    return mount({
      webServer: scope.webServer,
      get(key) {
        if (key !== "connection") return scope.get(key);
        if (authScope) return authScope.get(key);
        const legacy = scope.get(key);
        return typeof legacy?.requestRejection === "function" ? legacy : undefined;
      },
    });
  });
}

export function modelIdOf(agent) {
  const candidates = [
    agent?.model?.id,
    agent?.model?.model,
    agent?.modelId,
    agent?.session?.header?.model,
    agent?.session?.model?.id,
    agent?.config?.model,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim() !== "") return c.trim();
  }
  return null;
}

function sessionAlreadyInjected(state, agent, sid) {
  const key = String(sid);
  try {
    if (state?.fingerprint?.has?.(key) === true) return true;
    const seen = state?.injected?.get?.(key);
    if (seen instanceof Set && seen.size > 0) return true;
  } catch {

  }
  try {
    const log = agent?.session?.log;
    if (!Array.isArray(log)) return false;
    for (const e of log) {
      if (e?.type === "user/message" && e?.data?.source?.kind === INJECT_KIND) return true;
    }
  } catch {

  }
  return false;
}

export function consumeV5SessionEventStage(st, session, event) {
    const sid = session?.header?.id ?? session?.id;
    if (typeof sid !== "string" || sid === "") return;
    const key = String(sid);
    const evType = event?.type;

    if (evType === "turn/start") {
      bumpV5CardEpoch(st, key);
      return;
    }
    if (evType === "user/message" && event?.data?.source?.kind === "user") {

      bumpV5CardEpoch(st, key);
      const userBody = renderUserMessageBody(event?.data?.content);
      const userText = userBody.length > 1200 ? `${userBody.slice(0,600)} … ${userBody.slice(-590)}` : userBody;
      beginFocus(st,key,projectRootOfSession(session),userText);

      try { sessionFocus(st,key,projectRootOfSession(session)).taskAt = new Date().toISOString(); } catch {   }
      st.v5LastTaskText.set(key, userText);
      return;
    }

    if (evType === "assistant/message") {
      const root = projectRootOfSession(session);
      if (typeof root !== "string" || root === "") return;
      const outTok = event?.data?.usage?.outputTokens;
      const contentArr = Array.isArray(event?.data?.content) ? event.data.content : [];
      const fallbackChars = contentArr.reduce((sum, c) => sum + (typeof c?.text === "string" ? c.text.length : 0), 0);
      if (Number.isFinite(outTok) ? outTok > 0 : fallbackChars > 0) {
        const snap = inspect(root);
        if (snap.activeRel !== undefined) {
          recordV5WorkOutput(memoryBaseOf(snap, root), outTok, { fallbackChars });
          const visible = contentArr.filter(c=>c?.type==='text').map(c=>c.text).join('\n');
          if(visible.includes('## '))noteBlockUse(snap,sessionFocus(st,key,root),visible,'ref');
        }
      }
      return;
    }

    if (evType === "tool/call") {
      const argsObj = event?.data?.arguments ?? event?.data?.input;
      if (argsObj && typeof argsObj === "object") {
        const tool = String(event.data.name ?? '');
        recordObject(sessionFocus(st,key,projectRootOfSession(session)),argsObj,tool);
        const fp = argsObj.path ?? argsObj.Path ?? argsObj.file_path ?? argsObj.TargetFile;
        if (typeof fp === "string" && fp.trim() !== "") {
          const prev = st.v5RecentFiles.get(key) ?? [];
          const next = [fp.trim(), ...prev.filter((x) => x !== fp.trim())].slice(0, 10);
          st.v5RecentFiles.set(key, next);
        }
      }
      return;
    }

    if (evType === "tool/result" && isErrorResult(event)) {
      const rawErr = errorTextOf(event);
      if (rawErr) {
        const prev = st.v5RecentErrors.get(key) ?? [];
        st.v5RecentErrors.set(key, [rawErr.slice(0, 300), ...prev].slice(0, 5));
      }
    }
}

function observeRepairStep(rec,event) {
  const d=event.data ?? {};
  if (event.type==='user/message') {
    if (d.source?.kind==='user' || !d.source?.kind) {
      delete rec.standaloneTurn;
      delete rec.repair;
    } else if (rec.repair && d.source.kind===INJECT_KIND && d.id===rec.repair.wakeId) {
      rec.repair.delivered=true;
    }
  } else if (event.type==='assistant/message') {
    const blocks=Array.isArray(d.message?.content) ? d.message.content : [];
    const calls=blocks.filter(c=>c?.type==='tool-call');
    const visible=blocks.some(c=>c?.type==='text' && typeof c.text==='string' && c.text.trim());
    delete rec.standaloneTurn;
    if (!d.interrupted && !calls.length && visible && d.message.role==='assistant') rec.standaloneTurn=d.turn;
    if (!rec.repair) return;
    if (!rec.repair.delivered || rec.repair.turn!==d.turn || d.interrupted || visible || calls.length!==1 ||
        !['ledger_status','ledger_read','ledger_write','ledger_archive','ledger_log_write','ledger_triage'].includes(calls[0].name)) {
      delete rec.repair;
    } else rec.repair.callId=calls[0].id;
  } else if (event.type==='tool/call') {
    delete rec.standaloneTurn;
    if (rec.repair && (rec.repair.turn!==d.turn || rec.repair.callId!==d.callId)) delete rec.repair;
  } else if (event.type==='compaction/start' || event.type==='compaction/end') {
    delete rec.standaloneTurn;
    delete rec.repair;
  }
}

function concludeLedgerRepair(state,exec,result) {
  const agent=exec?.agent, id=agent?.session?.header?.id;
  const rec=state.turnObligation.get(id), repair=rec?.repair;
  if (!repair?.delivered || !exec.callId || repair.callId!==exec.callId || exec.parent ||
      (exec.rootCallId && exec.rootCallId!==exec.callId) ||
      exec.signal?.aborted || agent.inbox?.nextStep?.length || result?.ok!==true || result.crossProject) return;
  const current=rec.pendingActions?.get(exec.callId);
  if (current?.name!=='ledger_triage' || rec.pendingActions.size!==1 || projectRootOf(agent)!==repair.root) return;
  const policy=receiptPolicy(inspect(repair.root));
  const projected={...rec,triaged:true,triageSeq:current.seq,pendingActions:undefined};
  if (!policy.available || !obligationGaps(projected,policy).ok) return;
  delete rec.repair;
  if (typeof exec.concludeTurn==='function') exec.concludeTurn();
}

export function trackLedgerOutcome(rec, event, root, cwd) {
  const d = event.data ?? {};
  const id = d.callId ?? d.toolCallId ?? d.message?.toolCallId;
  const paired = typeof id === 'string' && id !== '';
  let action;
  if (event.type === 'tool/call') {
    if (!paired || !Number.isFinite(event.seq)) return;
    let args=d.arguments??d.input??{};
    if(typeof args==='string') { try { args=JSON.parse(args); } catch { return; } }
    if(!args || typeof args!=='object')return;
    const archive=d.name==='ledger_archive';
    const write = (d.name === 'ledger_write' && args.preview !== true) ||
      (archive && args.plan !== true && !['list','read'].includes(args.workAction));
    if (!write && d.name !== 'ledger_triage' && d.name !== 'ledger_log_write') return;
    const kind = write ? 'write' : d.name === 'ledger_log_write' ? 'log' : 'triage';
    const attempt = {seq:event.seq, status:'pending'};
    (rec.attempts ??= {})[kind] = attempt;
    if ((args.root && (!root || typeof args.root !== 'string' || path.relative(root, ledgerTargetPath(root,cwd,args.root.trim())) !== '')) ||
        (rec.root !== undefined && rec.root !== root)) {
      attempt.status='other-project';
      return;
    }
    rec.root = root;
    action = {name:d.name, write, seq:event.seq, attempt, requireChange:archive && !!args.workAction};
    (rec.pendingActions ??= new Map()).set(id, action);
    return;
  } else if (event.type === 'tool/result' && paired) {
    action = rec.pendingActions?.get(id);
    if (!action) return;
    rec.pendingActions.delete(id);
    action.attempt.status='failed';
    action.attempt.resultSeq=event.seq;
    if (isErrorResult(event) || d.isError === true || d.error != null || rec.root !== root) return;
    action.attempt.status='unconfirmed';
    const msg = d.message;
    if ((d.name && d.name!==action.name) || (msg?.name && msg.name!==action.name)) return;
    const payloads = [d, d.output, d.result, msg, msg?.details, msg?.structuredContent];
    if (Array.isArray(msg?.content)) for (const c of msg.content) if (c?.type === 'text') payloads.push(c.text);
    let changed=false, confirmed=false;
    for (let payload of payloads) {
      if (typeof payload === 'string') {
        try { payload = JSON.parse(payload); } catch { continue; }
      }
      if (payload?.crossProject === true) { action.attempt.status='other-project'; return; }
      if (payload?.ok === false || payload?.isError === true) { action.attempt.status='failed'; return; }
      if (payload?.mode === 'plan' || payload?.preview === true || payload?.changed===false) return;
      if (payload?.ok === true) confirmed=true;
      if(payload?.ok===true && payload.changed===true)changed=true;
    }
    if(!confirmed || (action.requireChange && !changed))return;
  } else return;
  const seq = action.seq;
  const kind = action.write ? 'write' : action.name === 'ledger_log_write' ? 'log' : 'triage';
  if (rec[kind+'Seq'] >= seq || (Number.isFinite(event.seq) && event.seq <= seq)) return;
  action.attempt.status='ok';
  rec[kind+'Seq'] = seq;
  rec[kind+'DoneSeq'] = Number.isFinite(event.seq) ? event.seq : seq;
  if (kind==='write') rec.consumed=false;
  rec[{write:'wrote',log:'logged',triage:'triaged'}[kind]] = true;
}

function turnReceiptAudit(rec,gaps,policy) {
  const audit={lastNonLedgerSeq:rec.lastNonLedgerSeq};
  for(const kind of ['write','log','triage']) {
    if(kind==='log' && !policy.requireLog) continue;
    const attempt=rec.attempts?.[kind];
    const seq=rec[kind+'Seq'];
    const stale=kind==='write'?gaps.wroteStale:kind==='log'?gaps.logStale:gaps.triagedStale;
    audit[kind]=stale ? (kind==='write'?'stale':'order') : seq!=null?'ok':attempt?.status??'missing';
    audit[kind+'Seq']=seq;
    audit[kind+'DoneSeq']=rec[kind+'DoneSeq'];
    if(attempt){
      audit[kind+'CallSeq']=attempt.seq;
      audit[kind+'ResultSeq']=attempt.resultSeq;
      audit[kind+'Attempt']=attempt.status;
    }
  }
  return audit;
}

export function pendingObligationLabels(pending) {
  if (!pending) return [];
  const bits = [];
  if (pending.wroteStale) bits.push('台账（记录后又有操作，需更新）');
  else if (pending.wrote !== true) bits.push('台账');
  if (pending.needLog) bits.push('L1 回合摘要（需在落盘后完成）');
  if (pending.triagedStale) bits.push('分流（分流后又有操作，需更新）');
  else if (pending.triaged !== true) bits.push('分流');
  return bits;
}

export function apply(ctx, config) {

  const computeV5TailRecallStage = (st, sid, info, focus, afterCompaction, agent, mapCtx = {}) => {
    if (!info || info.activeRel === undefined || typeof sid !== "string" || sid === "") return undefined;
    const key = String(sid);
    const memBase = memoryBaseOf(info, info.projectRoot);
    const userText = st.v5LastTaskText.get(key) || st.epilogue.get(key)?.text || "";
    const recentFiles = st.v5RecentFiles.get(key) ?? [];
    const recentErrors = st.v5RecentErrors.get(key) ?? [];

    const modelId = typeof mapCtx.modelId === "string" ? mapCtx.modelId : null;
    const modelChanged = mapCtx.modelChanged === true;
    const mapAfterCompact = afterCompaction === true || modelChanged;

    if(mapAfterCompact){ focus.visible.clear(); focus.key=''; focus.evidenceSeen?.clear();focus.readVersions?.clear(); }
    if(!userText && !recentFiles.length && !recentErrors.length)return;
    const cards = scanV5CardsForRecall(memBase,info);
    const keyNow=signalId([focus.epoch,userText,recentFiles,recentErrors.slice(0,2),focus.objects,focus.action,info.manifest?.revision,info.activeText,cards.map(c=>[c.key,c.version]),[...(focus.readCards??[])].sort(),modelId,mapAfterCompact]);
    if(keyNow===focus.key)return;
    const result=runV5DynamicRecall(memBase,info,{userText,recentFiles,recentErrors,cards,
      taskHint:[focus.prior,...focus.objects].filter(Boolean).join(' '),delivered:focus.visible});
    let packet;
    try{packet=recallAcrossSources(info,agent,focus,{userText,recentFiles,recentErrors,afterCompaction:mapAfterCompact});}
    catch(err){ctx.logger?.warn?.(`${name}: 跨面资料未能核实，请读原件 (${err?.code??'index'})`);}
    let mapPacket;
    let mapFinalize;
    try{

      const draftAction=[focus.action,...(focus.objects??[])].filter(v=>typeof v==='string'&&v!=='').join(' ').slice(0,400);
      const mp=buildMapDeliveryPacket(info,{userText,focus,sessionId:key,afterCompaction:mapAfterCompact,draftActionText:draftAction,model:modelId,readCards:focus.readCards});
      const selected=Boolean(mp && (mp.isDirectEvolution || mp.misuseWarnings?.length || mp.hits?.some(h=>['revised_marker','direct_evolution_full','oral_correction_m110','misuse_supplement_m109','read_old_then_act','revision_candidate'].includes(h.mode))));
      if(mp && selected){
        mp.selected=true;
        mapPacket=mp;

        mapFinalize=(delivered,reason)=>finalizeMapDelivery(info,mp,{delivered,reason,sessionId:key,model:modelId});
      }else if(mp){
        finalizeMapDelivery(info,mp,{delivered:false,reason:'宿主未选中（仅普通命中/弱候选，不占首屏）',sessionId:key,model:modelId});
      }
    }catch{ }
    const byKey=new Map(cards.map(c=>[c.key,c.header]));
    const revoked=[...focus.visible.keys()].filter(k=>!byKey.has(k)||['deprecated','superseded'].includes(byKey.get(k).status));
    const warning=revoked.length?'\n\n旧依据已作废、被替代或不可核验，请勿沿用：'+revoked.map(k=>k+(byKey.get(k)?.replacedBy?' → '+byKey.get(k).replacedBy:'')).join('、'):'';
    if(!result && !packet && !mapPacket && !warning){ focus.key=keyNow; return; }
    const mapText=mapPacket?.text ? `\n\n${mapPacket.text}` : '';
    return {text:warning+(result?.text??'')+(packet?.text??'')+mapText,revoked,versions:result?.versions??[],evidenceKeys:packet?.keys??[],mapDelivered:mapPacket?.deliveredVersions??[],mapText:mapPacket?.text??'',mapFinalize,modelId,modelChanged,keyNow};
  };
  const cfg = config !== null && typeof config === "object" ? config : {};
  const state = newState();
  const disposers = [];

  const settings = settingsOf(cfg);
  setActiveSettings(settings);

  const capsule = (() => {
    try {
      return createCapsuleMemory();
    } catch (e) {
      try {
        ctx.logger?.warn?.(
          `${name}: 高保真胶囊初始化失败，压缩后重注将只有台账：${String((e && e.message) || e)}`
        );
      } catch {

      }
      return undefined;
    }
  })();

  const capsulePersister = (() => {
    try {
      if (capsule === undefined) return undefined;
      return createCapsulePersister(capsule, () => undefined);
    } catch (e) {
      try {
        ctx.logger?.warn?.(`${name}: 胶囊去抖落盘器初始化失败（只影响重启后还记得多少）：${String((e && e.message) || e)}`);
      } catch {

      }
      return undefined;
    }
  })();
  if (capsulePersister !== undefined) {
    disposers.push(() => {
      try {

        capsulePersister.flushNow();
        capsulePersister.dispose();
      } catch {

      }
    });
  }

  try {
    const capInfo = writeCapabilityManifest();

    ctx.logger?.debug?.(
      `${name}: 功能清单 ${capInfo.written ? "已更新" : "无变化"}（${capInfo.count} 项 · ` +
        `版本 ${capInfo.version ?? "未知"} · ${capInfo.path}）`
    );
  } catch {

  }

  for (const [label, factory] of [
    ["ledger_status", () => defineStatusTool(ctx, state)],
    ["ledger_init", defineInitTool],
    ["ledger_read", defineReadTool],
    ["ledger_write", () => defineWriteTool(state)],
    ["ledger_archive", () => defineArchiveTool(state)],
    ["ledger_log", defineLogTool],
    ["ledger_recall", () => defineRecallTool(state, ctx)],
    ["ledger_log_write", () => defineLogWriteTool(state)],
    ["ledger_note", defineNoteTool],
    ["ledger_handoff", defineHandoffTool],
    ["ledger_triage", () => defineTriageTool(state)],
    ["ledger_lock", defineLockTool],
    ["ledger_conform", defineConformTool],

    ["ledger_migrate", defineMigrateTool],

    ["ledger_index", defineIndexTool],

  ["ledger_search", defineSearchTool],
    ["ledger_propose_principle", () => defineProposePrincipleTool(state)],

    [PRINCIPLE_GRANT_TOOL, () => definePrinciplesAccessTool(ctx, state)],
    ["ledger_goals", defineGoalsTool],

    ["ledger_lessons", defineLessonsTool],
    ["ledger_compact", () => defineCompactTool(ctx, state, capsule)],
    [CHECKPOINT_TOOL, () => defineCheckpointTool(ctx, state)],

    ["ledger_extension", () => defineExtensionTool(state)],

    ["ledger_map", () => defineMapTool(state)],
    ["ledger_opinions", () => defineOpinionsTool(state)],
  ]) {
    try {

      const tool = wrapProjectTool(factory(), currentSettings, {projectRootOf, inspect, findWorkspaceRoot, guessActive,
        tagOfId, logFileRel, auditFileRel: workTools.auditFileRel, appendAudit: workTools.appendAudit});
      const rawExecute = tool.execute;
      if (typeof rawExecute === "function") {
        tool.execute = async (a, e) => {
          const id=e?.agent?.session?.header?.id;
          const f=state.continuity.get(id);
          const same=f && !a?.root && f.root===projectRootOf(e.agent);
          if(same && (label==='ledger_write'||label==='ledger_archive')){
            e=Object.assign(Object.create(e),{taskContext:f.task});
            if(label==='ledger_archive' && a?.plan && !a.taskContext)a={...a,taskContext:f.task};
          }
          const result=lossless(await rawExecute(a, e));
          if (label==='ledger_triage' && a?.answerDelivered===true) {
            try { concludeLedgerRepair(state,e,result); } catch {   }
          }
          if(same && (label==='ledger_read'||label==='ledger_search')){
            try{noteEvidenceRead(f,label,a,result);}catch{ }
          }
          if(same && label==='ledger_read' && a?.target==='active' && result?.ok && result?.text){
            try{noteBlockUse(inspect(f.root),f,result.text,'read');}catch{ }
          }
          return result;
        };
      }
      const d = ctx.tools.register(tool);
      disposers.push(typeof d === "function" ? d : () => {});
    } catch (e) {
      ctx.logger?.warn?.(`${name}: 注册工具 ${label} 失败：${String((e && e.message) || e)}`);
    }
  }

  if (cfg.commands !== false) {
    ctx.inject(["commands"], (scope) => {
      try {
        const d = scope.commands.register({
          name: "ledger",
          description: ledgerCommandDescription(),
          input: {

            hint: ledgerInputHint(),
            attachments: false,
          },
          handler: (invocation) => {
            try {

              return handleLedgerCommand(ctx, invocation, state, capsule);
            } catch (e) {
              return { kind: "error", text: `台账命令失败：${String((e && e.message) || e)}` };
            }
          },
        });
        disposers.push(typeof d === "function" ? d : () => {});
      } catch (e) {
        ctx.logger?.warn?.(`${name}: 注册 /ledger 命令失败：${String((e && e.message) || e)}`);
      }
    });
  }

  let settingsRoutes = { registered: [], failures: [] };

  let boardRoutes = { registered: [], failures: [] };
  try {
    const d = injectHttpRoutes(ctx, (scope) => {
      settingsRoutes = installSettingsRoutes(scope, () => deriveSettingsView(scope), ctx);
      try {
        boardRoutes = installBoardRoutes(scope, state);
      } catch (e) {
        boardRoutes = { registered: [], failures: [`看板路由安装失败：${String((e && e.message) || e)}`] };
      }
      return () => {
        try { settingsRoutes?.dispose?.(); } catch {}
        try { boardRoutes?.dispose?.(); } catch {}
      };
    });
    if (typeof d === "function") disposers.push(d);
    disposers.push(() => {
      try { settingsRoutes?.dispose?.(); } catch {}
    });
  } catch (e) {
    try {
      ctx.logger?.warn?.(`${name}: 设置面板路由未注册（无 webServer）：${String((e && e.message) || e)}`);
    } catch {

    }
  }

  if (cfg.inject !== false) {
    ctx.on("agent/pre-step", async ({ agent, messages }, next) => {
      const decision = await next();
      state.closedReceipts?.delete(agent?.session?.header?.id);

      let finalizeMapStep = null;
      let finalizeMapPacket = null;
      let finalizeMapOrientation = null;

      try {

        await runMidTurnCompact(ctx, state, agent, {
          turn: decision?.turn ?? 0,
          runTurnCompact: () => {

            // Await whole-surface compaction before mutating the session.

            return (async () => {
              const kid = String(agent?.session?.header?.id ?? "");
              try {

                const root = projectRootOf(agent);
                const pi = root === undefined ? undefined : inspect(root);
                const r = await runTurnCompact(ctx, state, agent, capsule, pi);
                if (r.compacted === true) {
                  state.turnCompact.set(kid, { phase: "done", at: Date.now() });
                } else {

                  state.turnCompact.set(kid, {
                    phase: "failed",
                    at: Date.now(),
                    reason: r?.reason,
                  });
                }
                return r;
              } catch {

                try {
                  state.turnCompact.set(kid, { phase: "failed", at: Date.now(), reason: "throw" });
                } catch {

                }
                return { compacted: false, reason: "throw" };
              }
            })();
          },
        });
      } catch {

      }
      try {
        const sid = agent?.session?.header?.id;
        if (typeof sid !== "string" || sid === "") return decision;

        if (!shouldHandleSession(agent)) return decision;

        const root = projectRootOf(agent);
        if (root === undefined) return decision;

        const info = inspect(root);

        info.sid = String(sid);
        const focus=sessionFocus(state,String(sid),root);
        const pending = state.pending.get(String(sid));

        const reinjectSet = state.reinject.get(String(sid));
        const armedRoot = `compacted:${info.projectRoot}`;
        const armedAny = "compacted:*";

        const afterCompaction =
          (reinjectSet !== undefined && (reinjectSet.has(armedRoot) || reinjectSet.has(armedAny))) ||
          compactVsInject(agent) === true;

        let hook;
        try {
          const recHook = state.epilogue.get(String(sid));
          const trg = detectEpilogueTriggers({
            userText: recHook?.text,
            afterCompaction,
            alreadyQueried: recHook?.queried === true,
            sent: recHook?.sent === true,
            enabled: currentSettings().epilogueHook !== false,
          });
          hook = renderEpilogueHook(trg.labels);
        } catch {
          hook = undefined;
        }

        const mapCtx = (() => {
          try {
            const modelId = modelIdOf(agent);
            const modelChanged = Boolean(modelId && focus.mapModel && modelId !== focus.mapModel);
            if (modelId) focus.mapModel = modelId;
            return { modelId, modelChanged };
          } catch {
            return { modelId: null, modelChanged: false };
          }
        })();

        let v5Recall;
        try {
          if(!silentBecauseDecided(info))v5Recall = computeV5TailRecallStage(state, String(sid), info, focus, afterCompaction,agent,mapCtx);
        } catch {
          v5Recall = undefined;
        }

        let mapOrientation = "";
        let compactSummary = '';
        let mapOrientationKind = "opening_overview";
        try {
          const mapAfterCompact = afterCompaction === true || mapCtx.modelChanged === true;
          if (info.activeExists && !silentBecauseDecided(info)) {
            if (mapAfterCompact) {
              mapOrientationKind = "post_compact_note";
              compactSummary = visibleCompactSummary(agent?.session);
              let priorStopPoint = "";
              let priorStopAt = "";
              try {
                const hot = readV5HotSessions(memoryBaseOf(info, info.projectRoot));
                const prior = (Array.isArray(hot) ? hot : []).find(
                  (s) => s?.sessionId === String(sid) && (s?.cursor || s?.nextAction)
                );
                if (prior) {
                  priorStopPoint = [prior.cursor, prior.nextAction].filter(Boolean).join(" · ").slice(0, 200);
                  priorStopAt = prior.updatedAt || "";
                }
              } catch {

              }
              mapOrientation = renderPostCompactMapNote(info, {
                summary: compactSummary,
                priorStopPoint,
                priorStopAt,
                latestUserReply: focus.task || "",
                latestReplyAt: focus.taskAt || "",
                modelChanged: mapCtx.modelChanged === true,
              });
            } else if (focus.mapOpeningSent !== true && !sessionAlreadyInjected(state, agent, sid)) {

              mapOrientation = renderOpeningMapOverview(info);
            }
          }
        } catch {
          mapOrientation = "";
        }
        finalizeMapPacket = (delivered, reason) => {
          try {
            v5Recall?.mapFinalize?.(delivered, reason);
          } catch {

          }
        };
        finalizeMapOrientation = (delivered, reason) => {
          try {
            if (!mapOrientation) return;
            auditMapOrientation(info, {
              sessionId: String(sid),
              model: mapCtx.modelId,
              kind: mapOrientationKind,
              delivered,
              reason,
            });
            if (delivered === true && mapOrientationKind === "opening_overview") focus.mapOpeningSent = true;
          } catch {

          }
        };
        finalizeMapStep = (delivered, reason) => {
          finalizeMapPacket(delivered, reason);
          finalizeMapOrientation(delivered, reason);
        };

        let text;

        const _deltaCfg = currentSettings();
        const enableDelta =
          _deltaCfg.incrementalCompact === true &&
          _deltaCfg.highFidelityCompact === true &&
          _deltaCfg.autoCompact === true;
        let deltaHandled = false;
        if (pending !== undefined) {

          text = renderInjection(info, pending, undefined, undefined, undefined, sid);
        } else if (afterCompaction) {

          const snap = state.capsuleSnapshot.get(String(sid));

          const oursFlag = state.compactionOurs?.get(String(sid)) === true;

          if (snap === undefined) {
            try {
              if (capsule !== undefined) hydrateCapsuleMemory(capsule, String(sid));
            } catch {

            }
          }

          const tri = state.triageKeep.get(String(sid));

          recordShadowedIndex(state, String(sid), agent, "official");
          const afterBiOpts = (() => {
            const sidKey = String(sid);
            const rec = state.blockWeights?.get(sidKey);
            const answers =
              rec !== undefined && rec.root === info.projectRoot ? rec.byHash : undefined;
            return { modelAnswers: answers, afterCompaction: true, remember: true };
          })();
          text = renderInjection(
            info,
            undefined,
            {
              capsule: snap ?? renderCapsule(info, capsule?.get(String(sid))),

              ours: oursFlag,
              keep: tri?.items,
              shadowedIndex: renderShadowedIndex(state, String(sid), agent),
            },
            undefined,
            afterBiOpts, sid
          );

          if (isFreshProject(info)) {

            const seen65 = state.injected.get(String(sid)) ?? new Set();
            seen65.add(`fresh:${root}`);
            state.injected.set(String(sid), seen65);
          } else {
            state.fingerprint.set(String(sid), fingerprintOf(info));
          }
        } else {

          const fp = fingerprintOf(info);
          const lastFp = state.fingerprint.get(String(sid));
          const fresh = isFreshProject(info);

          const onceKey = fresh ? `fresh:${root}` : undefined;
          const seen = state.injected.get(String(sid)) ?? new Set();

          const skip =
            (onceKey !== undefined && seen.has(onceKey)) ||
            (onceKey === undefined && lastFp === fp);
          if (!skip) {

            if (onceKey === undefined) state.fingerprint.set(String(sid), fp);
            else seen.add(onceKey);
            state.injected.set(String(sid), seen);

            const selfCaused = state.ledgerTouched.has(String(sid));

            const biOpts = (() => {
              const sidKey = String(sid);
              const rec = state.blockWeights?.get(sidKey);
              const answers =
                rec !== undefined && rec.root === info.projectRoot ? rec.byHash : undefined;

              let prev = blockSnapshots.get(blockSnapshotKeyOf(info)) ?? blockSnapshots.get(info.projectRoot);
              if (!Array.isArray(prev)) prev = undefined;
              return { modelAnswers: answers, prevBlocks: prev, remember: true };
            })();
            text = selfCaused
              ? renderCompactInjection(info, renderShadowedIndex(state, String(sid), agent))
              : renderInjection(info, undefined, undefined, renderShadowedIndex(state, String(sid), agent), biOpts, sid);
          }
        }

        if (text === undefined) {
          const pressure = measurePressure(ctx, agent);
          if (pressure !== undefined) {
            const key = String(sid);
            let fired = state.pressureNotified.get(key);
            if (fired === undefined) {
              fired = new Set();
              state.pressureNotified.set(key, fired);
            }

            const tiers = effectivePressureTiers(currentSettings().pressureTiers);

            for (const t of [...fired]) {
              if (pressure.ratio < t) fired.delete(t);
            }

            const hit = tiers.filter((t) => pressure.ratio >= t && !fired.has(t)).at(-1);
            if (hit !== undefined) {

              for (const t of tiers) if (t <= hit) fired.add(t);

              if (silentBecauseDecided(info) || !receiptPolicy(info).available) {

                finalizeMapStep?.(false, "无可用台账或已选择静默，不催写");
                return decision;
              }
              text = renderPressureNotice(info, pressure, hit);

              try {
                const rep = compactLineReport(pressure, currentSettings().highFidelityCompactRatio);

                if (rep !== undefined) {
                  text +=
                    `\n★ **两个分母，别混称"水位"**：① **窗口占用 ${Math.round(pressure.ratio * 100)}%**` +
                    `（${pressure.total} / 窗口 ${pressure.window} —— **面板与本插件那条线用的都是这个**）；` +
                    (rep.kernelTokens > 0 ? `② **已用量占估算内核线的 ${Math.round(pressure.total / rep.kernelTokens * 1000) / 10}%**（${pressure.total} / ${rep.kernelTokens}）。\n` : '② 当前预留不足以估算有效内核线。\n');
                }
                if (rep !== undefined && rep.reachable === false) {
                  text +=
                    `\n输出预留 ${rep.maxTokens ?? '未知'} token。估算内核线低于插件设置的 ${rep.ourPct}%，内核可能先压缩，插件仍会尝试保存胶囊并重注台账。\n`;
                } else if (rep !== undefined) {

                  text +=
                    `\n插件设置线 ${rep.ourPct}%，估算内核线 ${rep.kernelPct}%。达到插件设置线后，是否自动压缩还取决于开关、收尾检查和宿主状态。\n`;
                }
              } catch {

              }

              void hit;
            }
          }
        }

        let forcedLight = false;
        let toolRequestedLight = false;

        let lightLastTurn = false;
        try {
          const fr = state.deltaForce.get(String(sid));
          if (fr !== undefined) {
            state.deltaForce.delete(String(sid));
            if (fr.source === "command") forcedLight = true;
            else toolRequestedLight = true;

            if (fr.lastTurn === true && fr.source === "command") lightLastTurn = true;
          }
        } catch {

        }

        let deltaWanted = false;
        let nudgeInfo;
        if (enableDelta && text === undefined && !forcedLight && !toolRequestedLight) {
          try {
            const dw = await runIncrementalCompact(ctx, state, agent, capsule, info, { dryRun: true });
            deltaWanted = dw.wouldAct === true;
            if (dw.nudge === true) nudgeInfo = dw;
          } catch {

          }
        }

        if (process.env.LEDGER_DIAG_D115 === "1") {
          console.log(`[diagD115] nudgeInfo=${nudgeInfo === undefined ? "无" : JSON.stringify({ s: nudgeInfo.sincePoints })}`);
        }

        let nudgedThisStep = false;
        if (nudgeInfo !== undefined) {

          const nudgeLine =
            "\n\n---\n★ **你刚落过盘（到了一个节点）—— 请顺手压一下**\n\n" +
            "上下文是**稀缺资源**：一段用完的旧历史（做过的探索、已消费的大段输出、" +
            "已经写进台账的结论）继续留在上下文里，只会挤占后面的工作空间。\n" +
            "★★ **动作就是这一句：调用 `ledger_compact`（`mode:\"light\"`）。**\n" +
            "  · 它在**回合内**执行，**不影响你手头的工作**，不必等回合结束；\n" +
            "  · 你刚落过盘 ⇒ 闸门必过，**这次调用会成功**；\n" +
            "  · **压错了也不丢**：被压掉的每一段都能逐字读回（`ledger_recall`），" +
            "而且**你刚写的台账会照旧重注回来**。\n" +

            `★ 你一直不压的话，到全量兜底线（${Math.round(currentSettings().highFidelityCompactRatio * 100)}%）` +
            "插件会替你压一次全量（那是**安全网**，不是你的替代品）。" +
            "★ **两种情况都先写台账再压**（闸门会拦）。\n" +
            "★ **现在就调，或明确判断「这一段还没用完、先不压」** —— 两者都可以，" +
            "但**别只是记下「该压了」然后继续**（那等于没做）。\n";

          text = text === undefined ? nudgeLine.trimStart() : text + nudgeLine;
          nudgedThisStep = true;

          state.deltaNudged.set(String(sid), nudgeInfo.sinceRatio);
        }

        if (!nudgedThisStep && ((enableDelta && text !== undefined) || deltaWanted || forcedLight || toolRequestedLight)) {
          try {

            const r = await runIncrementalCompact(ctx, state, agent, capsule, info, {
              force: forcedLight,

              byNeed: toolRequestedLight,

              lastTurn: lightLastTurn,
            });
            if (r.ok === true) {

              const targetPts = r.removedPoints;
              const actualTxt =
                r.actualPoints === undefined
                  ? "**实绩：这一轮量不到压后水位**（只报了目标，没有实测 —— 别把它当已腾出的空间）"
                  : `**实绩：压前 ${r.beforePoints}% → 压后 ${r.afterPoints}%**，` +
                    `即**实际压掉 ${r.actualPoints.toFixed(1)} 点**` +
                    (r.actualPoints < targetPts - 0.5
                      ? `（★ 低于目标 ${targetPts} 点 —— 这是已知口径差，见 DECISIONS D70）`
                      : "");

              const line =
                "\n\n---\n" +
                (forcedLight
                  ? "**本插件刚做了一次增量压缩**（你手动的 `/ledger light`）"
                  : toolRequestedLight
                    ? "**你刚调 `ledger_compact` 做了一次增量压缩**"
                    : "**本插件刚做了一次增量压缩**") +
                "（" +
                `距上次压缩涨了 ${r.sincePoints} 点 ⇒ 只压最旧一段）\n` +
                `· **目标**：压掉 ${targetPts} 点（= **上次压缩至今增量的一半**，` +
                "`deltaRemovePoints` 是它的上限；**这是打算，不是结果**）\n" +
                `· ${actualTxt}\n` +
                `· 压掉 ${r.nodes ?? "?"} 个节点（内核自报约 ${r.shadowedTokens ?? "?"} tokens，` +
                `**启发式口径**，与上面那个"点"不是同一把尺子）\n` +

                (r.nodes !== undefined && r.nodes <= 2
                  ? `· ★ **这次几乎没有压出空间**（只压掉 ${r.nodes} 个节点，` +
                    "水位基本没动）—— 不是你调错了，是**这一段确实没什么可回收的**。" +
                    "继续干活即可，等积累出新的旧历史再压。\n"
                  : "") +

                (r.capsuleRel === undefined
                  ? ""
                  : `· 逐字胶囊已**存盘**：\`${r.capsuleRel}\`（原件，可 diff；压缩链再压也不受影响）\n`) +
                "**你不需要做任何事**，继续手上的工作；台账与逐字胶囊会在下一步重新注入。\n";
              text = text === undefined ? line.trimStart() : text + line;
              deltaHandled = true;
            } else if (r.blocked === true) {

              const line =
                "\n\n---\n★ **先记台账，再压缩 —— 这次没压是因为你还没落盘**：" +
                `${r.reason}\n` +
                "⇒ 用 `ledger_write`（有日志就再写一条 `ledger_log_write`）把当前状态记下来，" +
                "**这本身就是「我到节点了」的信号**；然后**再调一次** `ledger_compact` 就能压成。\n" +
                "★ 这条顺序不是障碍：压缩会把旧历史换成摘要，**没落盘的那段进展就是唯一副本** ——" +
                "先落盘，压掉的才不是你要的东西。\n";
              text = text === undefined ? line.trimStart() : text + line;
            } else if (r.requeued === true) {

              const line = `\n\n---\n本插件把增量压缩**退回回合末执行**：${r.reason}\n`;
              text = text === undefined ? line.trimStart() : text + line;
            } else if (r.yieldedToFull === true) {

              const yk = String(sid);
              if (state.deltaYieldNotified.get(yk) !== true) {
                state.deltaYieldNotified.set(yk, true);
                const hfPct = Math.round(currentSettings().highFidelityCompactRatio * 100);
                const line =
                  "\n\n---\n★ **这次没压：不是失败，是「让路」** —— " +
                  `${r.reason}\n` +
                  `· **为什么让路**：水位已经到全量线（${hfPct}%），此时再压一小段只会把水位` +
                  "压到线以下、让**该做的那次深压缩**永远轮不到（本机实测过：增量抢跑 ⇒ 全量被饿死）。\n" +
                  "· **那什么时候压**：深压缩要等**本回合结束**（内核的 `compactNow` 要求 agent 空闲，" +
                  "这是内核的硬约束，不是我们在拖）。\n" +
                  "· **它一次会释放得多得多**（压到 ~10%，而不是几 点）⇒ 比现在挤一点更划算。\n" +
                  "· ★ **你不需要再按一次**（再按也是同样的结果）；继续手上的工作即可。\n" +
                  "（本条每段让路期只说一次；水位掉回线下会重新武装。）\n";
                text = text === undefined ? line.trimStart() : text + line;
              }
            } else if (r.noRange === true) {

              const nk = String(sid);
              if (state.deltaYieldNotified.get(nk) !== true) {
                state.deltaYieldNotified.set(nk, true);
                const line =
                  "\n\n---\n★ **这次没压：增量这条路到头了**（不是失败）—— " + `${r.reason}\n` +
                  "· **含义**：按当前的保留量算，**已经没有可压的旧段落**了 —— " +
                  "剩下的都是要保住的新近内容。\n" +
                  "· **这时该做的是深压缩**（把整段旧历史一次折起来），它会释放得多得多。\n" +
                  "· **你不需要再按一次 `mode:\"light\"`**（再按结果一样）；继续手上的工作即可。\n" +
                  "（本条每段让路期只说一次；水位掉回线下会重新武装。）\n";
                text = text === undefined ? line.trimStart() : text + line;
              }
            } else if (r.tooSmall === true) {

              const tk = String(sid);
              const cur = Number(r.compressibleTokens ?? 0);
              const seen = state.deltaTooSmallNotified.get(tk);
              if (seen === undefined || cur >= seen * 1.5) {
                state.deltaTooSmallNotified.set(tk, cur);
                const line =
                  "\n\n---\n★ **这次没压：可压的那段还太小**（不是失败、更不是坏了）—— " +
                  `${r.reason}\n` +
                  "· 改写旧内容可能导致缓存重算，代价可能超过压缩收益。请继续当前任务，不要连续重试。\n" +
                  "（本条只在「又涨了 50% 以上」时才会再说一次。）\n";
                text = text === undefined ? line.trimStart() : text + line;
              }
            } else if (forcedLight) {

              const line =
                "\n\n---\n**⚠ 你手动的 `/ledger light` 没有压成**：" +
                `${r.reason}\n（没有发生任何压缩 —— 不是"已排队"。）\n`;
              text = text === undefined ? line.trimStart() : text + line;
            }
          } catch (e) {

            if (forcedLight) {
              const line = `\n\n---\n**⚠ 你手动的 \`/ledger light\` 出错了**：${String(e?.message ?? e)}\n`;
              text = text === undefined ? line.trimStart() : text + line;
            }
          }
        }

        const hfSettings = currentSettings();

        if (
          text === undefined &&
          !silentBecauseDecided(info) &&
          hfSettings.highFidelityCompact === true &&
          hfSettings.autoCompact === true &&
          deltaHandled !== true
        ) {
          try {
            const probe = measurePressure(ctx, agent);
            const key0 = String(sid);

            if (probe !== undefined && probe.ratio < hfSettings.highFidelityCompactRatio) {
              state.hfCompacted.delete(key0);
            }

            if (probe !== undefined && probe.ratio < hfSettings.highFidelityCompactRatio) {
              state.deltaYieldNotified.delete(key0);
            }
            if (
              probe !== undefined &&
              probe.ratio >= hfSettings.highFidelityCompactRatio &&
              state.hfCompacted.get(key0) !== true &&
              state.hfCompactAfterTurn.get(key0) === undefined
            ) {

              if (receiptPolicy(info).available) text =
                `\n\n---\n**本插件注意到水位已到 ${Math.round(probe.ratio * 100)}%` +
                `（≥ 全量线 ${Math.round(hfSettings.highFidelityCompactRatio * 100)}%）** —— ` +
                `本步原本没有别的注入，插件为了不让安全网拖到内核 80% 那一次，` +
                `**自己起了一次**。\n`;
            }
          } catch {

          }
        }
        if (
          text !== undefined &&
          hfSettings.highFidelityCompact === true &&
          hfSettings.autoCompact === true &&

          deltaHandled !== true
        ) {
          try {
            const pressure2 = measurePressure(ctx, agent);
            const key = String(sid);
            const oursDone = state.hfCompacted.get(key);
            if (
              pressure2 !== undefined &&
              pressure2.ratio >= hfSettings.highFidelityCompactRatio &&
              oursDone !== true &&

              state.hfCompactAfterTurn.get(key) === undefined
            ) {

              const snap = renderCapsule(info, capsule?.get(key));
              if (snap !== undefined) state.capsuleSnapshot.set(key, snap);

              state.hfCompactAfterTurn.set(key, { at: Date.now(), ratio: pressure2.ratio, source: "auto:70%" });

              const pct = Math.round(hfSettings.highFidelityCompactRatio * 100);

              const hardGate = hardMaintenanceGateOn();
              if (receiptPolicy(info).available) text +=
                "\n\n---\n**本插件即将执行一次高保真压缩**（水位 " +
                Math.round(pressure2.ratio * 100) +
                "% ≥ " +
                pct +
                "%）：满足条件后由插件压缩，无需手动触发；压缩完成后台账与这份" +
                "逐字胶囊会重新注入。\n" +
                (hardGate
                  ? "★★★ **按顺序补齐本项目回执，不要重复有效步骤。**\n" +
                    "· 用 `ledger_write` 把当前状态写进台账（启用 L1 时再写一条 `ledger_log_write`）；\n" +
                    "· 用 `ledger_triage` 分三个桶（`keep` / `stash` / `drop`）。\n" +
                    "★★ **这是硬门：常规全量压缩要先落盘、完成已启用的 L1 和分流**。紧急旁路或内核先压时，胶囊不能代替未写的进展。\n" +
                    "⇒ 补齐后将重新检查水位与回执。\n"
                  : "★ 这一档是**兜底**：正常的用法是**你自己在到线前**先调一次 " +
                    "`ledger_compact`（把用过的旧历史折起来），兜底只在你没来得及调时接管。\n" +
                    "★ 所以**现在请确保这一轮的进展已经用 `ledger_write` 落盘**，" +
                    "并写一条 L1 活动日志摘要（`ledger_log_write`）。\n");
            }
          } catch {

          }
        }

        {
          const rec = takeTouched(state, String(sid));
          const touchedText = renderTouchedForAi(rec);
          if (touchedText !== undefined) {
            text = text === undefined ? touchedText : `${text}\n\n---\n\n${touchedText}`;
          }
        }

        {
          try {
            const key = String(sid);
            const fail = state.compactFailures?.get(key);
            if (fail !== undefined && fail.told !== true) {
              fail.told = true;
              const isTransient = /fetch failed|502|503|504|ECONN|timeout|Stream ended/i.test(
                String(fail.error ?? "")
              );
              const failText =
                "\n\n---\n**⚠️ 上一次压缩没成功**（插件如实告知，不是提醒你做别的事）\n\n" +
                `· 内核返回的原因：\`${String(fail.error ?? "未给出").slice(0, 300)}\`\n` +
                (isTransient
                  ? "· 这看起来是**上游瞬时故障**（网络 / 502），**不是**「没东西可压」，也不是配置错误。\n" +
                    "  ⇒ 水位**没有下降**，旧的上下文**仍然在**。你手上的东西一件没丢。\n" +
                    "★ 你现在**不需要做任何补救**：插件会在下一次到线时自动再试。\n" +
                    "★ 但如果连续多次都这个原因，说明是上游持续不可用 —— **那是用户该知道的事**，" +
                    "请在尚未发出的正式答复中说明，不另发消息。\n"
                  : "· 原因不是网络类，可能是配置或没有可压范围。\n" +
                    "★ 不需要补救，插件会自动再试。请在尚未发出的正式答复中说明，不另发消息。\n");
              text = text === undefined ? failText.trimStart() : text + failText;
            }
          } catch {

          }
        }

        {
          const okey = String(sid);

          const pendMem = state.turnObligationPending.get(okey);
          const pendDisk = pendMem === undefined ? owedFor(okey) : undefined;
          const prior = pendMem ?? pendDisk;
          const pend = prior?.root && prior.root !== info?.projectRoot ? undefined : prior;
          const cur = state.turnObligation.get(okey);
          const policy = receiptPolicy(info);
          const needs = obligationGaps(cur, policy);
          const needWrite = needs.missingWrite || needs.wroteStale;
          const needLog = needs.missingLog || needs.logStale;
          const needTriage = needs.missingTriage || needs.triagedStale;

          const reminded = cur?.reminded === true;

          const hasLedger = policy.available;
          if (hasLedger && !reminded && (pend !== undefined || needWrite || needLog || needTriage)) {
            const missingBits = pendingObligationLabels(pend);

            const pendIsDisk = pendMem === undefined && pendDisk !== undefined;
            const whenOf = (ms) => {
              if (!Number.isFinite(ms) || ms <= 0) return "";
              try {
                const d = new Date(ms);
                const p = (n) => String(n).padStart(2, "0");
                return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
              } catch {
                return "";
              }
            };
            const line =
              "\n\n---\n★ **本回合收尾义务（正式答复前完成）**\n" +
              (missingBits.length > 0
                ? pendIsDisk
                  ? `**以下回执的核验在这场对话上一次结束时没有完成**：${missingBits.join(" + ")}` +
                    `${whenOf(pend.at) === "" ? "" : `（记于 ${whenOf(pend.at)}）`}` +
                    " —— 这是磁盘上的收尾回执缺口，不代表没写。先核对原件，只补确实缺失的增量，不重复追加。\n"
                  : `**以下回执的核验在上一条回复结束时没有完成**：${missingBits.join(" + ")} —— 先核对回执和原件，只补缺项。\n`
                : "") +
              (needWrite && needTriage ? TURN_CLOSE_ORDER + "\n" :
                (needWrite ? "· 补 `ledger_write`。\n" : "") +
                (needLog ? "· 在落盘成功后补 `ledger_log_write`。\n" : "") +
                (needTriage ? "· 补 `ledger_triage`（`keep` 留上下文 / `stash` 落项目 / `drop` 丢掉）。\n" : "")) +
              NO_RESTATE_AFTER_OBLIGATION +
              "★ **为什么每回合都要做**：压缩会把旧历史换成摘要 ⇒ 没落盘的那段进展就是唯一副本；\n" +
              "  而没分流 ⇒ 压缩不知道该保住哪些（`keep` 桶会被逐字注回）。\n" +

              (hardMaintenanceGateOn()
                ? "★★★ **【硬门】这不是提醒，是压缩的前提条件：不做完，回合末那次压缩就不会发生。**\n" +
                  "  · **没有超时放行，也没有次数放行**（硬门下两者都不生效）。\n" +
                  "  · **78%** 紧急旁路可放行全量压缩。内核先压时插件也会尝试保存逐字胶囊，但不能代替未落盘的进展。\n" +
                  "  ⇒ 完成收尾后仍需核对压缩开关、水位和宿主状态。\n"
                : "★ 它**不拦任何东西**：做完这些下一步照常；**没做也不会卡住压缩**。\n");
            text = text === undefined ? line.trimStart() : text + line;

            if (cur !== undefined) cur.reminded = true;
            else state.turnObligation.set(okey, { wrote: false, triaged: false, reminded: true });
          }
        }

        let pendingText='';
        let tempNote = '';
        if(info.activeExists && !silentBecauseDecided(info)) {
          try {
            const relevant = temporaryContext(info, {sessionId:String(sid),client:'dsh',
              query:[focus.task,focus.prior].filter(Boolean).join('\n'), summary:compactSummary});
            if (!relevant) focus.temporaryNote = '';
            else if (afterCompaction || mapCtx.modelChanged || focus.temporaryNote !== relevant) {
              tempNote = relevant;
              text = `${text ?? ''}\n\n### 与当前问题有关的临时事项（核对范围，非新指令）\n${tempNote}`;
            }
          } catch {   }
          try {
            pendingText=workTools.renderPendingWork?.(info) || '';
            const branch=focus.resuming && !focus.asked ? resumeHint(ctx,agent,state,String(sid),info,focus,workTools.listOpenWork?.(info)) : '';
            if(branch)text=`${text??''}\n\n${branch}`;
            if(text && /<<<LEDGER/.test(text))text+=continuationContract;
            if(pendingText && (afterCompaction || focus.pendingText!==pendingText))text=`${text??''}\n\n${pendingText}`;
            if(!pendingText)focus.pendingText='';
          } catch {   }
        }

        if (text === undefined && hook === undefined && v5Recall === undefined) {
          finalizeMapOrientation?.(false, "本步没有其它注入，开局全貌/压后注记不单独占一次注入");
          return decision;
        }
        if (v5Recall?.text) text = text === undefined ? v5Recall.text.trimStart() : `${text}${v5Recall.text}`;
        if (hook !== undefined) text = text === undefined ? hook : `${text}\n\n${hook}`;

        if (mapOrientation) {
          if (text === undefined) {
            finalizeMapOrientation?.(false, "本步没有其它注入，开局全貌/压后注记不单独占一次注入");
            mapOrientation = "";
          } else {
            text = `${text}\n\n${mapOrientation}`;
          }
        }

        const already = (decision.messages ?? []).some(
          (m) =>
            m?.source?.kind === INJECT_KIND &&
            Array.isArray(m?.content) &&
            m.content.some((c) => c?.type === "text" && c?.text === text)
        );
        if (already) {
          finalizeMapStep?.(false, "本步已有同文本注入，未重复投递");
          return decision;
        }

        const chunks=splitInjectionNotes(text,info,agent,measurePressure(ctx,agent));
        if(!chunks.length){
          state.fingerprint.delete(String(sid));
          if(afterCompaction)state.reinject.set(String(sid),(reinjectSet??new Set()).add(armedRoot));
          finalizeMapStep?.(false, "注入预算不足，未送出");
          return decision;
        }
        text=chunks.join('');
        const notes=chunks.map(chunk=>({
          id: randomUUID(),
          content: [{ type: "text", text:chunk }],
          source: { kind: INJECT_KIND, form: "instructions" },
          role: "user",
        }));
        if (notes.some(note=>typeof note.id !== "string" || note.id === "")) {
          ctx.logger?.warn?.(`${name}: 注入消息没有 id，已跳过本次注入`);
          finalizeMapStep?.(false, "注入消息缺少 id，已跳过本次注入");
          return decision;
        }

        const list = decision.messages ?? [];
        const lastClaimedIndex = list.findLastIndex((m) => messages.includes(m));
        const entered =
          lastClaimedIndex < 0 ? [...list, ...notes] : [...list.slice(0,lastClaimedIndex+1),...notes,...list.slice(lastClaimedIndex+1)];

        if (pending !== undefined) state.pending.delete(String(sid));
        else if (afterCompaction) {
          reinjectSet?.delete(armedRoot);
          reinjectSet?.delete(armedAny);
          state.capsuleSnapshot.delete(String(sid));
          state.compactionOurs?.delete(String(sid));
          state.triageKeep.delete(String(sid));
        }
        if (hook !== undefined && text.includes(hook)) {
          const recSent = state.epilogue.get(String(sid));
          if (recSent !== undefined) recSent.sent = true;
        }
        if(pendingText && text.includes(pendingText))focus.pendingText=pendingText;
        if(tempNote && text.includes(tempNote))focus.temporaryNote=tempNote;
        if(v5Recall && text.includes(v5Recall.text.trim())) {
          for(const key of v5Recall.revoked)focus.visible.delete(key);
          for(const [id,version] of v5Recall.versions)focus.visible.set(id,version);
          for(const key of v5Recall.evidenceKeys)(focus.evidenceSeen??=new Set()).add(key);
          for(const [ref,ver] of v5Recall.mapDelivered??[])(focus.mapDelivered??=new Map()).set(ref,ver);
          focus.key=v5Recall.keyNow;
        }
        if (text.includes(SETTINGS_SNAPSHOT_MARK)) commitSettingsBaseline(info);

        try {
          const mapSent = Boolean(v5Recall?.mapText) && text.includes(v5Recall.mapText.trim());
          finalizeMapPacket?.(mapSent, mapSent ? "随本步注入送出" : "地图块未随本步文本送出（预算裁剪或未选中）");
          finalizeMapOrientation?.(Boolean(mapOrientation) && text.includes(mapOrientation), "随本步注入送出");
        } catch {

        }
        return { ...decision, messages: entered };
      } catch (e) {

        try {
          finalizeMapStep?.(false, "注入异常");
        } catch {

        }
        try {
          ctx.logger?.warn?.(`${name}: 注入失败已忽略：${String((e && e.message) || e)}`);
        } catch {

        }
        return decision;
      }
    });
  }

  {
    ctx.on("agent/status", async ({ agent, status }) => {
      try {
        if (status !== "idle") return;

        if (!shouldHandleSession(agent)) return;
        const sid = agent?.session?.header?.id;
        if (typeof sid !== "string" || sid === "") return;
        const key = String(sid);

        const hf = state.hfCompactAfterTurn.get(key);
        if (hf !== undefined) {
          state.hfCompactAfterTurn.delete(key);
          state.compactAfterTurn.delete(key);
          const r = await runHighFidelityCompact(ctx, state, agent, capsule, hf.source ?? "auto");
          if (!r.ok) {
            ctx.logger?.warn?.(
              `${name}: 高保真压缩未执行（${hf.source ?? "auto"}）：${r.reason}`
            );
          }
          return;
        }

        const queued = state.compactAfterTurn.get(key);
        if (queued === undefined) return;

        state.compactAfterTurn.delete(key);

        const r2 = await runHighFidelityCompact(ctx, state, agent, capsule, "user");
        if (!r2.ok) {
          ctx.logger?.warn?.(`${name}: 用户选的压缩未执行：${r2.reason}`);
        }
      } catch (e) {

        try {
          ctx.logger?.warn?.(`${name}: 自动压缩失败已忽略：${String((e && e.message) || e)}`);
        } catch {

        }
      }
    });
  }

  const collector = (() => {
    try {
      return createLogCollector(ctx);
    } catch (e) {

      try {
        ctx.logger?.warn?.(`${name}: 活动日志采集器初始化失败，日志功能已停用：${String((e && e.message) || e)}`);
      } catch {

      }
      return undefined;
    }
  })();

  ctx.on("session/event", (session, event) => {

    if (!shouldHandleSession(session)) return;

    try {
      const sid = session?.header?.id ?? session?.id;
      if (typeof sid === "string" && sid !== "") {
        const key = String(sid);
        const t = event?.type;
        if (t === 'turn/start' || t === 'tool/call') state.closedReceipts?.delete(key);
        if (t === 'turn/start') state.turnObligation.delete(key);
        let rec = state.turnObligation.get(key);
        if (rec === undefined) {
          rec = { wrote: false, triaged: false };
          state.turnObligation.set(key, rec);
        }
        observeRepairStep(rec,event);

        const seq = typeof event?.seq === "number" ? event.seq : undefined;
        if (t === "tool/call" || t === "tool/result") {
          const nm = event?.data?.name;
          if (t === 'tool/result' ? rec.pendingActions?.size : typeof nm === 'string' && nm.startsWith('ledger_')) {
            const root = projectRootOfSession(session);
            if (rec.root !== undefined && root !== rec.root) {
              rec = { wrote:false, triaged:false };
              state.turnObligation.set(key,rec);
              state.turnCompact.delete(key);
            }
            if (root) trackLedgerOutcome(rec,event,root,session?.header?.cwd ?? session?.cwd);
          }
          if (t === "tool/call" && typeof nm === "string" && !nm.startsWith("ledger_") && nm !== 'timeline_pull' && seq !== undefined) {

            rec.lastNonLedgerSeq = seq;
            rec.consumed = false;
          }
        } else if (t === "turn/end") {

          state.turnObligation.set(key, { wrote: false, triaged: false });
          state.turnCompact?.delete(key);
          (state.closedReceipts ??= new Map()).set(key, rec);
          let snapshot;
          try { const dir = projectRootOfSession(session); if (dir) snapshot = inspect(dir); } catch {   }
          const policy = receiptPolicy(snapshot);
          const gaps = obligationGaps(rec,policy);
          const needLog = gaps.missingLog || gaps.logStale;
          if (policy.available && !gaps.ok) {
            state.turnObligationPending.set(key, {
              at: Date.now(),
              root: policy.root, needLog,
              wrote: !gaps.missingWrite,
              triaged: !gaps.missingTriage,

              wroteStale: gaps.wroteStale,
              triagedStale: gaps.triagedStale,
            });
          } else {
            state.turnObligationPending.delete(key);
          }

          try {

            const root = policy.root;

            const hasLedger = policy.available;
            recordOwed(key, {

              wrote: hasLedger ? !gaps.missingWrite && !gaps.wroteStale : true,
              needLog: hasLedger && needLog,
              triaged: hasLedger ? !gaps.missingTriage && !gaps.triagedStale : true,
              wroteStale:gaps.wroteStale, triagedStale:gaps.triagedStale,
              audit:turnReceiptAudit(rec,gaps,policy),
              root: typeof root === "string" ? root : undefined,
              tag: tagOfId(key),
            });
          } catch {

          }

        }
      }
    } catch {

    }

    try {
      if (event?.type === "compaction/start") {
        const sidStart = String(session?.header?.id ?? session?.id ?? "");
        if (sidStart !== "" && capsule !== undefined) {
          const oursQueued = peekHfSource(state, sidStart) !== undefined;

          state.compactionOurs.set(sidStart, oursQueued);
          const alreadySnap = state.capsuleSnapshot?.get(sidStart) !== undefined;
          if (!oursQueued && !alreadySnap) {
            const rootStart = projectRootOfSession(session);
            if (typeof rootStart === "string" && rootStart !== "") {

              captureCapsuleBeforeCompact(state, sidStart, inspect(rootStart), capsule, "official");
            }
          }
        }
      }
    } catch {

    }

    try {
      if (compactionEndSucceeded(event)) {
        const sid = String(session?.id ?? session?.header?.id ?? "");
        if (sid !== "") armReinject(state, sid);
      } else if (event?.type === "compaction/end") {

        try {
          const sid = String(session?.id ?? session?.header?.id ?? "");
          if (sid !== "" && state.compactFailures?.get(sid)?.told !== true) {
            const raw = event?.data?.error;
            const msg = typeof raw === "string" ? raw : JSON.stringify(raw ?? "内核未给出原因");
            state.compactFailures?.set(sid, { at: Date.now(), error: msg, told: false });
          }
        } catch {

        }
      }
    } catch {

    }

    try {
      if (capsule !== undefined) {
        const sid = session?.header?.id ?? session?.id;
        if (typeof sid === "string" && sid !== "") {

          const changed = capsule.consume(String(sid), event);
          if (changed === true) capsulePersister?.arm?.();

          try {
            const evicted = capsule.drainEvicted?.();
            if (Array.isArray(evicted) && evicted.length > 0) {
              const rootForArchive = projectRootOfSession(session);
              if (typeof rootForArchive === "string" && rootForArchive !== "") {
                const infoForArchive = inspect(rootForArchive);
                for (const m of evicted) archiveEvictedUserMessage(rootForArchive, infoForArchive, m, String(sid));
              }
            }
          } catch {

          }
        }
      }
    } catch {

    }

    try {
      const sid0 = session?.header?.id ?? session?.id;
      const root0 = projectRootOfSession(session);
      rememberSessionRoot(sid0, root0);
    } catch {

    }

    try {
      const sid1 = session?.header?.id ?? session?.id;
      if (typeof sid1 === "string" && sid1 !== "") {
        const key1 = String(sid1);
        const t1 = event?.type;
        if (t1 === "user/message" && event?.data?.source?.kind === "user") {

          state.epilogue.set(key1, {
            msgId: String(event?.data?.id ?? event?.seq ?? ""),
            text: renderUserMessageBody(event?.data?.content),
            sent: false,
            queried: false,
          });
        } else if (t1 === "tool/call") {
          const nm = event?.data?.name;
          const rec1 = state.epilogue.get(key1);
          if (rec1 !== undefined && typeof nm === "string" && MEMORY_QUERY_TOOLS.has(nm)) {
            rec1.queried = true;
          }
        }
      }
    } catch {

    }

    try {
      consumeV5SessionEventStage(state, session, event);
      if((event.type==='user/message' && event.data?.source?.kind==='user')||event.type==='tool/result'){
        const evidenceRoot=projectRootOfSession(session);
        if(evidenceRoot && readManifest(evidenceRoot)?.logLevels)retainSessionEvidence(inspect(evidenceRoot),session,event);
      }
    } catch {

    }

    try {
      if (collector !== undefined) {
        const sid = session?.header?.id ?? session?.id;

        const root = projectRootOfSession(session);
        if (typeof root === "string" && root !== "" && typeof sid === "string" && sid !== "") {

          const hfSource = event?.type === "compaction/end" ? popHfSource(state, String(sid)) : undefined;
          collector.consume(root, sid, event, { hfSource, session });
        }
      }
    } catch (e) {

      try {
        ctx.logger?.warn?.(`${name}: 日志采集失败已忽略：${String((e && e.message) || e)}`);
      } catch {

      }
    }
  });

  ctx.on("agent/turn-stopping", ({ agent, turn }) => {
    try {

      if (!shouldHandleSession(agent)) return;

      try {
        collector?.flushNow();
      } catch {

      }

      const sidRaw = agent?.session?.header?.id;
      const root = projectRootOf(agent);
      let snapshot;
      let tookOver = false;
      if (typeof sidRaw === "string" && sidRaw !== "" && root !== undefined) {
        try {
          snapshot = inspect(root);
          if(snapshot.activeExists && !snapshot.unsafePaths && !silentBecauseDecided(snapshot)) {
            const result=workTools.maintainWorkItems?.(root,{agent,taskContext:state.continuity.get(sidRaw)?.task});
            if(result?.changed)snapshot=inspect(root);
            if(result?.ok===false)ctx.logger?.warn?.(`${name}: 事项整理未完成：${result.reason??'需复核'}`);
          }
        } catch {
          snapshot = undefined;
        }
        if (snapshot !== undefined && turn === 1) {

          try {
            tookOver = offerProjectChoice(ctx, state, agent, snapshot);
          } catch (e) {
            try {
              ctx.logger?.warn?.(
                `${name}: 建项目选择卡片未能送出：${String((e && e.message) || e)}`
              );
            } catch {

            }
          }

          if (!tookOver) {
            try {
              tookOver = offerConformChoice(ctx, state, agent, snapshot);
            } catch (e) {
              try {
                ctx.logger?.warn?.(
                  `${name}: 台账合规卡片未能送出：${String((e && e.message) || e)}`
                );
              } catch {

              }
            }
          }
          if (tookOver) return;
        }

        if (snapshot !== undefined && !tookOver) {
          try {
            tookOver = offerV5UpgradeChoice(ctx, state, agent, snapshot, {
              isLiveRootAgent,
              readManifest,
            });
          } catch (e) {
            try {
              ctx.logger?.warn?.(
                `${name}: V5 升级询问卡片未能送出：${String((e && e.message) || e)}`
              );
            } catch {

            }
          }
          if (tookOver) return;
        }
      }

      const s = currentSettings();
      if (s.turnEndOffer === true) offerTurnEndChoice(ctx, state, agent);

      const cardInFlight = state.autoOfferPending?.has(String(agent?.session?.header?.id ?? ""));
      if (cardInFlight !== true) pullTurnEndObligation(ctx, state, agent, turn);
    } catch (e) {

      try {
        ctx.logger?.warn?.(`${name}: 回合末选择卡片未能送出：${String((e && e.message) || e)}`);
      } catch {

      }
    }
  });

  ctx.on("agent/disposed", ({ agent }) => {
    try {
      const sid = agent?.session?.header?.id;
      if (typeof sid !== "string" || sid === "") return;
      const key = String(sid);
      const prefix = `${key}:`;
      for (const col of Object.values(state)) {
        if (col instanceof Map || col instanceof Set) {
          col.delete(key);
          for (const k of col.keys()) {
            if (typeof k === "string" && k.startsWith(prefix)) col.delete(k);
          }
        }
      }
      const suffix = `\u0000${key}`;
      for (const m of [settingsBaselines, blockSnapshots]) {
        for (const k of m.keys()) {
          if (typeof k === "string" && k.endsWith(suffix)) m.delete(k);
        }
      }

      try {
        persistCapsuleMemory(String(sid), capsule?.get(String(sid)));
      } catch {

      }
      try {
        capsule?.forget(String(sid));
      } catch {

      }

      try {
        collector?.forget(String(sid));
      } catch {

      }
    } catch {

    }
  });

  ctx.on("dispose", () => {

    try {
      collector?.flushNow();
    } catch {

    }

    try {
      flushBoardRootsStore({ retry: false });
    } catch {

    }
    for (const d of disposers) {
      try {
        d();
      } catch {

      }
    }
  });
}
