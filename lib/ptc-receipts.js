import path from 'node:path';

// PTC records the top-level program and its bindings on two different event
// channels. Never infer calls from program source, stdout, or the model's text.
// Stage only receipt metadata until the matching program has succeeded.
const receiptNames = new Set(['ledger_write','ledger_archive','ledger_log_write','ledger_triage']);
const reviewNames = new Set(['ledger_status','ledger_read','ledger_log','ledger_search','timeline_pull','timeline_read']);
// 0.4.0-rc.2 只读/交付/元控制工具：调用这些工具不视为“写完台账后又改了新代码”
export const nonWorkToolNames = new Set([
  'timeline_pull', 'timeline_read', 'present', 'exit_plan_mode',
  'ask_user_question', 'get_goal', 'list_agents', 'list_subagent_models',
  'team_task_list', 'team_task_get', 'todo_write',
]);

export function isNonWorkTool(name) {
  return typeof name === 'string' && (name.startsWith('ledger_') || nonWorkToolNames.has(name));
}

export function repairToolAllowed(name) {
  return receiptNames.has(name) || reviewNames.has(name) || name === 'grep' || name === 'run_code';
}

function callInput(raw) {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

// Only an already delivered end-of-turn repair can review its own evidence.
// Outside that narrow window a filesystem search still counts as new work.
export function repairLookup(rec, name, raw, tag) {
  if (!rec.repair?.delivered || name !== 'grep') return false;
  const args = callInput(raw);
  if (!args) return false;
  const {root,activeFile,logRoot}=rec.repair;
  if (args.path!=null && typeof args.path!=='string') return false;
  const file=path.resolve(root,args.path || '.');
  if (activeFile && path.relative(activeFile,file)==='') return true;
  if (logRoot) {
    const rel=path.relative(logRoot,file);
    if (!path.isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+path.sep)) return true;
  }
  if (path.relative(root,file)!=='') return false;
  return !!tag && rec.repair.checkedStatus === true && typeof args.pattern === 'string' &&
    args.pattern.includes(tag) && /\d\d:\d\d/.test(args.pattern);
}

export function markReceiptWork(rec, seq) {
  if (Number.isSafeInteger(seq)) rec.lastNonLedgerSeq = Math.max(rec.lastNonLedgerSeq ?? -1,seq);
  rec.consumed = false;
  delete rec.repair;
}

function receiptProjection(value) {
  if (!value || typeof value !== 'object') return undefined;
  return {ok:value.ok,changed:value.changed,preview:value.preview,crossProject:value.crossProject,
    mode:value.mode === 'plan' ? 'plan' : undefined};
}

function rejectProgram(rec, batch) {
  batch.invalid = true;
  delete rec.repair;
}

// Native ledger receipts can also have their message.content truncated by
// dsh-spill-policy in DSH 0.4.0. Cache the same minimal projection by callId.
export function noteNativeResult(rec, exec, result) {
  if (!rec || !exec || exec.parent || !exec.callId || !receiptNames.has(exec.name)) return;
  if (exec.signal?.aborted || result?.isError !== false) return;
  const proj = receiptProjection(result.value);
  if (proj) (rec.nativeResults ??= new Map()).set(exec.callId, proj);
}

// tools/result precedes the program binding's resolution. Its durable log can
// arrive *after* another awaited call starts, and may contain only a preview.
// Retain no arguments, rendered text or file data from this hook.
export function notePtcResult(rec, exec, result) {
  const batch = rec?.programs?.get(exec.rootCallId);
  const item = batch?.children.get(exec.callId);
  if (!item || item.done || item.final || !exec.parent || item.name !== exec.name) return;
  if (exec.signal?.aborted || result?.isError !== false) return rejectProgram(rec,batch);
  item.final = true;
  if (receiptNames.has(item.name)) item.value = receiptProjection(result.value);
}

function startChild(rec,batch,d,seq,tag,cwd,track) {
  const {name,subCallId:id} = d;
  if (batch.children.has(id)) {
    const old=batch.children.get(id);
    if (old.seq!==seq || old.name!==name) rejectProgram(rec,batch);
    return;
  }
  const args=callInput(d.arguments);
  if (!args || typeof name!=='string' || !name || seq<=batch.lastStart) return rejectProgram(rec,batch);
  batch.lastStart=seq;
  const item={seq,name};
  batch.children.set(id,item);
  if (!repairToolAllowed(name) || name==='run_code') delete rec.repair;
  if (name==='ledger_status' && rec.repair) rec.repair.checkedStatus=true;
  if (!isNonWorkTool(name) && !repairLookup(rec,name,args,tag)) {
    markReceiptWork(rec,seq);
  }
  if (!receiptNames.has(name)) return;
  // A predecessor's synchronous final result may already be authoritative
  // even when its log append is outstanding. Bind this fact to that exact call.
  for (const kind of ['write','log']) {
    const prior=batch.latest[kind];
    if (prior?.final) item[kind+'Before']=prior.seq;
  }
  track(batch.stage,{type:'tool/call',seq,data:{name,callId:id,arguments:args}},batch.root,cwd);
  const action=batch.stage.pendingActions?.get(id);
  if (action) {
    item.action=action;
    item.kind=action.write?'write':name==='ledger_log_write'?'log':'triage';
    batch.latest[item.kind]=item;
    item.answerDelivered=name==='ledger_triage' && args.answerDelivered===true;
  } else if (args.root) delete rec.repair;
}

function finishChild(rec,batch,d,seq,cwd,track) {
  const item=batch.children.get(d.subCallId);
  if (!item || item.name!==d.name || seq<=item.seq || d.isError!==false || d.error!=null) return rejectProgram(rec,batch);
  if (item.done) return;
  item.done=true;
  batch.lastDone=Math.max(batch.lastDone??-1,seq);
  if (!item.action) return;
  const message={name:item.name,toolCallId:d.subCallId,isError:false,content:d.content};
  track(batch.stage,{type:'tool/result',seq,data:{message,output:item.value}},batch.root,cwd);
  if (item.action.attempt.status!=='ok') delete rec.repair;
  if (item.kind==='log' && batch.stage.logSeq===item.seq) batch.stage.logAfterWrite=item.writeBefore;
  if (item.kind==='triage' && batch.stage.triageSeq===item.seq) {
    batch.stage.triageAfterWrite=item.writeBefore;
    batch.stage.triageAfterLog=item.logBefore;
  }
}

function settledProgram(batch) {
  if (!batch || batch.invalid || !batch.children.size || batch.stage.pendingActions?.size) return false;
  for (const item of batch.children.values()) if (!item.done) return false;
  return true;
}

function publishStage(rec,stage) {
  for (const [kind,flag] of [['write','wrote'],['log','logged'],['triage','triaged']]) {
    const attempt=stage.attempts?.[kind];
    if (attempt && attempt.seq>(rec.attempts?.[kind]?.seq??-1)) (rec.attempts??={})[kind]=attempt;
    if (!stage[flag] || stage[kind+'Seq'] <= (rec[kind+'Seq']??-1)) continue;
    rec.root=stage.root;
    rec[flag]=true;
    rec[kind+'Seq']=stage[kind+'Seq'];
    rec[kind+'DoneSeq']=stage[kind+'DoneSeq'];
    if (kind==='write') rec.consumed=false;
    if (kind==='log') rec.logAfterWrite=stage.logAfterWrite;
    if (kind==='triage') {
      rec.triageAfterWrite=stage.triageAfterWrite;
      rec.triageAfterLog=stage.triageAfterLog;
    }
  }
}

// Return true for events owned by this transport. Child dispatches have no
export function observePtcReceipt(rec,event,root,cwd,tag,track) {
  const {type,seq,data:d={}}=event;
  const id=d.callId??d.message?.toolCallId;
  if (type==='tool/call' && d.name==='run_code') {
    if (!root || !id || !Number.isSafeInteger(seq)) { markReceiptWork(rec,seq); return true; }
    const programs=rec.programs??=new Map();
    if (programs.get(id)?.seq===seq) return true;
    const batch={seq,root,turn:d.turn,lastStart:seq,stage:{root},children:new Map(),latest:{}};
    if (programs.size) {
      for (const other of programs.values()) rejectProgram(rec,other);
      rejectProgram(rec,batch);
    }
    programs.set(id,batch);
    return true;
  }
  if (type==='tool/ptc-dispatch-start' || type==='tool/ptc-dispatch') {
    const batch=rec.programs?.get(d.rootCallId);
    if (!batch) return true;
    if (batch.root!==root || d.parentCallId!==d.rootCallId || typeof d.subCallId!=='string' || !d.subCallId ||
        d.subCallId===d.rootCallId || !Number.isSafeInteger(seq) || seq<=batch.seq ||
        (d.turn!=null && d.turn!==batch.turn)) rejectProgram(rec,batch);
    if (!batch.invalid) {
      if (type==='tool/ptc-dispatch-start') startChild(rec,batch,d,seq,tag,cwd,track);
      else finishChild(rec,batch,d,seq,cwd,track);
    }
    return true;
  }
  if (type!=='tool/result') return false;
  const batch=rec.programs?.get(id);
  if (!batch) return false;
  rec.programs.delete(id);
  if (batch.root!==root || batch.turn!==d.turn || !Number.isSafeInteger(seq) || seq<=batch.lastStart || seq<=batch.lastDone ||
      d.message?.toolCallId!==id || (d.name && d.name!=='run_code') || d.message?.isError===true ||
      d.error!=null || d.isError || !settledProgram(batch)) {
    markReceiptWork(rec,seq);
  } else publishStage(rec,batch.stage);
  return true;
}

// A child cannot know whether the rest of the program will edit files or
// throw. Request completion only on the original parent after it drains.
// Allow pure-receipt PTC batches (e.g. write -> log -> triage with answerDelivered)
// while still rejecting batches mixed with read/query or non-ledger tools.
export function ptcRepairItem(rec,exec) {
  const batch=rec.programs?.get(exec.callId);
  if (rec.programs?.size!==1 || !settledProgram(batch) ||
      batch.root!==rec.repair?.root || batch.turn!==rec.repair?.turn) return;
  const item=batch.latest.triage;
  if (!item?.answerDelivered || item.action?.attempt?.status!=='ok') return;
  let lastSeq=-1;
  for (const child of batch.children.values()) {
    if (!receiptNames.has(child.name) || child.action?.attempt?.status!=='ok') return;
    if (child.seq > lastSeq) lastSeq = child.seq;
  }
  if (item.seq !== lastSeq) return;
  return item;
}
