// node --test tools/compact-receipts.test.mjs
// 只模拟宿主：工具、项目解析、落盘、事件跟踪、排队与闸门全部走真实 apply。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// 项目、插件家、Core 家彼此独立；跨项目写入不能落在受保护的 DSH_HOME 内。
const sandbox = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'compact-receipts-'));
process.env.DSH_HOME = path.join(sandbox, 'dsh');
process.env.DSH_PROFILE = 'test';
process.env.LEDGER_NO_DAEMON_BRIDGE = '1';
process.env.LEDGER_MEMORY_HOME = path.join(sandbox, 'core');
fs.mkdirSync(process.env.DSH_HOME);
// 动态导入失败时 node:test 的 after 未必运行，退出时也必须清理这一份隔离目录。
process.once('exit', () => fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 }));
const { apply } = await import('../lib/index.js');
const { readShadowedStore } = await import('../lib/part1.js');
const { owedFor, recordOwed } = await import('../lib/part1-store.js');

function project({ ledger = true, logDir = true, projectL1 = true } = {}) {
  const cwd = fs.mkdtempSync(path.join(sandbox, 'project-'));
  if (!ledger) return cwd;
  const manifest = {
    version: 1, active: 'LEDGER.md', decisions: 'DECISIONS.md', archiveDir: '_archive',
    logDir: logDir ? '_log' : undefined, logLevels: { L1: projectL1 }, revision: 1, autoGitAdd: false,
  };
  fs.writeFileSync(path.join(cwd, '.ledger-memory.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(cwd, 'LEDGER.md'), '# 当前状态\n');
  return cwd;
}

// X 是普通只读工具；R 是台账只读工具，不应使回执过期。
const maintenance = {
  W: ['ledger_write', { target: 'active', mode: 'append', content: '- 保存进展\n' }],
  L: ['ledger_log_write', { title: '本轮摘要' }],
  T: ['ledger_triage', { drop: [{ what: '过时信息' }] }],
  R: ['ledger_status', {}],
  Q: ['ledger_log', {levels:['L1']}],
  G: ['grep', {path:'LEDGER.md',pattern:'保存进展'}],
  X: ['edit', {}],
  A: ['ledger_triage', {answerDelivered:true,keep:[{what:'已交付'}]}],
  C: ['ledger_compact', { mode: 'full' }],
};

function host(t, route, opts = {}) {
  const cwd = project(opts);
  const container = opts.pinned ? fs.mkdtempSync(path.join(sandbox,'parent-')) : cwd;
  if (opts.pinned) {
    fs.writeFileSync(path.join(container,'AGENTS.md'),'# workspace');
    fs.renameSync(cwd,path.join(container,'child'));
  }
  const local = opts.pinned ? path.join(container,'child') : cwd;
  const id = randomUUID();
  const hooks = new Map(), tools = new Map(), commands = new Map();
  const calls = [], steers = [], warnings = [];
  const log = ['system', 'user', 'assistant', 'user', 'assistant'].map((role, seq) => ({
    seq, type: `${role}/message`, time: Date.now(),
    data: { role, id: `m${seq}`, content: [{ type: 'text', text: `history ${seq}` }] },
  }));
  const session = {
    id, header: { id, cwd:container }, log, surface: { nodes: log.map(e => e.seq) },
    events: () => log, eventAt: seq => log[seq], requestContext: () => ({ contextWindow: 100000 }),
  };
  const wakes = [], conclusions = [];
  const agent = { session, steer: msg => { wakes.push(msg);steers.push(msg.content.map(c => c.text).join('')); } };
  let total = opts.total ?? 75000, turn = 1;
  function compact(kind, start = 1, end = 2) {
    calls.push(kind);
    const shadowedTokenCount = total - 12000;
    total = 12000;
    const result = { shadowedTokenCount, shadowedSeqs: [start, end], summarySeq: log.length };
    log.push({type:'compaction/summary', seq:result.summarySeq, time:Date.now(),
      data:{...result,shadowedRange:{start,end},summary:[{text:'测试摘要'}]}});
    return result;
  }
  const services = {
    tokenMeter: { measure: () => ({
      totalTokens: total, windowSize: 100000,
      nodes: (total < 41000 ? [1000, 2000, 2000, 3000, 4000] : [1000, total - 41000, 30000, 5000, 5000])
        .map((tokens, seq) => ({ seq, tokens })),
    }) },
    compaction: {
      compactRegion: async (start, end) => compact('mid', start, end),
      compactNow: async () => compact('idle'),
    },
    commands: { register: cmd => commands.set(cmd.name, cmd) },
  };
  const ctx = {
    tools: { register: tool => tools.set(tool.name, tool) },
    logger: { warn: line => warnings.push(line) },
    get: name => services[name],
    on: (name, fn) => hooks.set(name, [...(hooks.get(name) ?? []), fn]),
    inject: (names, fn) => { if (names.every(n => n in services)) fn(services); },
  };
  apply(ctx, {
    autoCompact: true, highFidelityCompact: true, highFidelityCompactRatio: 0.7,
    hardMaintenanceGate: true, requireFlushBeforeCompact: true, midTurnCompact: route === 'mid',
    logLevels: { L1: true }, turnEndPull: 1, diagFile: false, ...opts.config,
  });
  async function fire(name, ...args) {
    assert.ok(hooks.has(name), `缺少宿主事件 ${name}`);
    for (const fn of hooks.get(name)) await fn(...args);
  }
  t.after(() => fire('dispose'));
  async function emit(type, data) {
    const event = { type, seq: log.length, time: Date.now(), data: { turn, ...data } };
    log.push(event);
    await fire('session/event', session, event);
  }
  // PTC dispatches are not top-level tool/call pairs. The transport can log
  // child results after the next awaited binding has already started.
  async function program(order, options={}) {
    const rootCallId=`run${log.length}`;
    const marked=new WeakSet();let original;
    const outer={name:'run_code',callId:rootCallId,rootCallId,agent,token:{},arguments:{code:'/* fixture */'},
      signal:{aborted:!!options.cancelled},concludeTurn(){assert.equal(this,outer);marked.add(this);}};
    await emit('assistant/message',{message:{role:'assistant',content:[{type:'tool-call',id:rootCallId,name:'run_code',arguments:'{}'},...(options.parallel?[{type:'tool-call',id:'other',name:'edit'}]:[])]}});
    await emit('tool/call',{name:'run_code',callId:rootCallId,arguments:'{}'});
    const body=async()=>{
      const deferred=[];let i=0;
      for(const token of order){
        const [name,defaults]=maintenance[token];const args={...defaults,...options.patch?.[token]};
        const subCallId=`${rootCallId}:ptc:${++i}`;
        const data={rootCallId,parentCallId:rootCallId,subCallId,name,arguments:args,turn:undefined};
        if(options.orphan!==token)await emit('tool/ptc-dispatch-start',data);
        const child={agent,name,arguments:args,callId:subCallId,rootCallId,parent:{token:outer.token},
          concludeTurn(){conclusions.push('premature-child')}};
        const tool=tools.get(name);
        const value=tool?await tool.execute(args,child):{ok:true};
        if(token==='W' && !args.root)assert.match(fs.readFileSync(path.join(cwd,'LEDGER.md'),'utf8'),/保存进展/);
        if(token==='L' && value.ok)assert.match(fs.readFileSync(value.path,'utf8'),/本轮摘要/);
        const isError=options.fail===token;
        const content=tool?tool.output.render(args,value):[];
        const settle=async()=>{if(!options.noObserver)for(const fn of hooks.get('tools/result')??[])await fn(child,{isError,value,content});};
        if(!options.overlap)await settle();
        const send=async()=>{
          if(options.overlap)await settle();
          const evt={...data,isError,content:options.preview?[{type:'text',text:'preview'}]:content};
          if(options.wrong===token)evt.parentCallId='other';
          if(options.omit!==token)await emit('tool/ptc-dispatch',evt);
          if(options.duplicate)await emit('tool/ptc-dispatch',evt);
        };
        if(options.delay||options.overlap)deferred.push(send);else await send();
      }
      for(const send of deferred)await send();
      if(options.interrupt)await emit('user/message',{source:{kind:'user'},content:[{type:'text',text:'新问题'}]});
      original=Object.freeze({isError:!!options.error,value:{logs:[]},content:[]});
      return original;
    };
    const result=await (hooks.get('tools/execute')??[]).reduceRight((next,fn)=>()=>fn(outer,next),body)();
    // DSH reprojects a wrapper-owned result, not a cached projection. A later
    // policy rejection discards the execution's terminal signal.
    const isError=!!options.block||result.isError;
    if(result!==original && marked.has(outer) && !isError)conclusions.push('parent');
    const commit=()=>emit('tool/result',{message:{role:'tool',toolCallId:rootCallId,isError,content:[]}});
    if(options.pending)return commit;
    await commit();
  }
  async function invoke(token, { patch = {}, ok = true, callOnly = false, pending = false, extraCalls = [], noConclusion = false } = {}) {
    const [name, defaults] = maintenance[token];
    const args = { ...defaults, ...patch };
    const callId = `c${log.length}`;
    if (opts.hostShape) await emit('assistant/message',{message:{role:'assistant',content:[{type:'tool-call',id:callId,name,arguments:JSON.stringify(args)},...extraCalls]}});
    await emit('tool/call', { name, callId, arguments: JSON.stringify(args) });
    if (callOnly) return;
    const tool = tools.get(name);
    const exec = {agent,callId,rootCallId:callId};
    if (!noConclusion) exec.concludeTurn=function(){assert.equal(this,exec);conclusions.push(token);};
    const result = await tool.execute(args, exec);
    assert.equal(result.ok, ok, `${name}: ${JSON.stringify(result)}`);
    if (!ok && args.root && token === 'T') assert.match(result.reason, /仅限当前项目/);
    const dest=opts.pinned && args.root==='child' ? local : args.root ?? local;
    if (ok && dest !== local) assert.equal(result.crossProject, true);
    if (ok && token === 'W') assert.match(fs.readFileSync(path.join(dest, 'LEDGER.md'), 'utf8'), /保存进展/);
    if (ok && token === 'L') {
      assert.ok(result.path.startsWith(path.join(dest, '_log') + path.sep));
      assert.match(fs.readFileSync(result.path, 'utf8'), /本轮摘要/);
    }
    const receipt = (override = {}) => emit('tool/result', { ...(!opts.hostShape && {callId}), message: {
      ...(!opts.hostShape && {name}), role: 'tool', toolCallId: callId, isError: false,
      content: tool.output.render(args, result), ...override,
    } });
    if (pending) return receipt;
    await receipt();
  }
  async function step() {
    let out = { messages: [], turn };
    for (const fn of hooks.get('agent/pre-step')) out = await fn({ agent, messages: out.messages }, async () => out);
    return out.messages.flatMap(m => m.content.map(c => c.text)).join('\n');
  }
  async function close() {
    await fire('agent/turn-stopping', { agent, turn });
    await emit('turn/end', {});
    await fire('agent/status', { agent, status: 'idle' });
  }
  async function nextTurn() {
    await close();
    turn++;
    await emit('turn/start', {});
  }
  async function actions(order) {
    for (const token of order) {
      if (token === 'X') {
        const callId = `c${log.length}`;
        await emit('tool/call', { name: 'read', callId, arguments: '{}' });
        await emit('tool/result', { callId, message: { name: 'read', role: 'tool', toolCallId: callId,
          content: [{ type: 'text', text: '普通只读工具结果' }] } });
      } else await invoke(token);
    }
  }
  function expectCalls(...expected) {
    assert.deepEqual(calls, expected, `压缩调用: ${JSON.stringify(calls)}；警告: ${warnings.join('; ')}`);
  }
  async function check(allow = false) {
    await step();
    if (route === 'idle') {
      expectCalls();
      await close();
    }
    expectCalls(...(allow ? [route] : []));
  }
  const lock=async()=>assert.equal((await tools.get('ledger_lock').execute({root:local},{agent})).ok,true);
  const stopping=()=>fire('agent/turn-stopping',{agent,turn});
  return { cwd:local, agent, commands, steers, step, close, nextTurn, invoke, actions, expectCalls, check, emit, lock, stopping, wakes, conclusions,program };
}

const closingHost=t=>host(t,'idle',{hostShape:true,total:46000});
const reply=(h,text='已核实：两个文件都已交付。')=>h.emit('assistant/message',{message:{role:'assistant',content:[{type:'text',text}]}});
async function toolAfter(h,name) {
  await h.emit('tool/call',{name,callId:'meta',arguments:'{}'});
  await h.emit('tool/result',{message:{role:'tool',toolCallId:'meta',content:[{type:'text',text:'{}'}],isError:false}});
}
for(const route of ['idle','mid']){
  for(const [label,batches,options,allow] of [
    ['连续三项',['WLT'],{},true],['跨父批次',['W','L','T'],{},true],['先工作后维护',['XWLT'],{},true],
    ['仅完整事件',['WLT'],{noObserver:true},true],['只有预览而无确认',['WLT'],{noObserver:true,preview:true},false],
    ['普通文件搜索仍是新工作',['WLTG'],{},false],
    ['日志延迟和投影裁剪',['WLT'],{delay:true,preview:true},true],['重复完成事件',['WLT'],{duplicate:true},true],
    ['父程序失败',['WLT'],{error:true},false],['宿主最终拒绝',['WLT'],{block:true},false],
    ['未返回父结果',['WLT'],{pending:true},false],['子项执行失败',['WLT'],{fail:'L'},false],
    ['缺少开始',['WLT'],{orphan:'W'},false],['缺少完成',['WLT'],{omit:'L'},false],['父标识错配',['WLT'],{wrong:'T'},false],
    ['并发而非顺序',['WLT'],{overlap:true},false],['顺序错误',['WTL'],{},false],
    ['维护后修改',['WLTX'],{},false],['另起无子调用的程序',['WLT',''],{},false],
    ['软失败',['WLT'],{patch:{L:{title:''}}},false],['缺少日志',['WT'],{},false],
  ])test(`PTC ${route}：${label}`,async t=>{
    const h=host(t,route,{hostShape:true,total:70000});
    for(const batch of batches)await h.program(batch,options);
    await h.check(allow);if(allow)assert.deepEqual(h.steers,[]);
  });
  test(`PTC ${route}：跨项目写入不能抵扣`,async t=>{
    const h=host(t,route,{hostShape:true,config:{allowCrossProjectWrite:true}});
    await h.program('WLT',{patch:{W:{root:project()}}});await h.check(false);
  });
  test(`PTC ${route}：混合入口保持次序`,async t=>{
    const h=host(t,route,{hostShape:true});await h.invoke('W');await h.program('L');await h.invoke('T');await h.check(true);
  });
  test(`PTC ${route}：关闭 L1 后仍须写入及分流`,async t=>{
    const h=host(t,route,{hostShape:true,config:{logLevels:{L1:false}}});await h.program('WT');await h.check(true);
  });
  test(`PTC ${route}：下一轮不接受旧父回执`,async t=>{
    const h=host(t,route,{hostShape:true});const done=await h.program('WLT',{pending:true});await h.nextTurn();await done();await h.check(false);
  });
}
test('PTC：正文前三项已完成，无补漏也无历史欠账',async t=>{
  const h=closingHost(t);await h.program('WLT');await reply(h);await h.close();
  assert.deepEqual(h.wakes,[]);assert.equal(owedFor(h.agent.session.id),undefined);
});
for(const mode of ['native','ptc'])test(`${mode}：已答后核对台账与 L1 再单独分流，正常结束`,async t=>{
  const h=closingHost(t);if(mode==='ptc')await h.program('WL');else await h.actions('WL');
  await reply(h);await h.stopping();assert.equal(h.wakes.length,1);assert.match(h.steers[0],/缺：ledger_triage/);
  await h.emit('user/message',h.wakes[0]);
  if(mode==='ptc'){await h.program('RGQ');await h.program('A');}
  else {await h.invoke('R');await h.emit('assistant/message',{message:{role:'assistant',content:[{type:'tool-call',name:'grep',id:'g'}]}});
    await h.emit('tool/call',{name:'grep',callId:'g',arguments:JSON.stringify(maintenance.G[1])});
    await h.emit('tool/result',{message:{role:'tool',toolCallId:'g',isError:false,content:[]}});await h.invoke('Q');await h.invoke('A');}
  assert.deepEqual(h.conclusions,[mode==='ptc'?'parent':'A']);await h.close();assert.equal(owedFor(h.agent.session.id),undefined);
});
for(const [label,batch,opts] of [['插话','A',{interrupt:true}],['并行工具','A',{parallel:true}],['后续编辑','AX',{}],['前置编辑','XA',{}],['父失败','A',{error:true}],['子失败','A',{fail:'A'}],['未标记','T',{}],['未完成','A',{omit:'A'}],['已取消','A',{cancelled:true}],['最终被拒','A',{block:true}],['最后一批混有查询','QA',{}]]){
  test(`PTC 补漏：${label}不能提前结束`,async t=>{
    const h=closingHost(t);await h.actions('WL');await reply(h);await h.stopping();await h.emit('user/message',h.wakes[0]);
    await h.program(batch,opts);assert.deepEqual(h.conclusions,[]);
  });
}
test('PTC：先按本会话短号和时间查证，再单独补分流',async t=>{
  const h=closingHost(t);await h.program('WL');await reply(h);await h.stopping();await h.emit('user/message',h.wakes[0]);
  await h.program('RGQ',{patch:{G:{path:'.',pattern:h.agent.session.id.slice(0,4)+'.*20:42.*测试'}}});
  await h.program('A');await h.close();assert.deepEqual(h.conclusions,['parent']);assert.equal(owedFor(h.agent.session.id),undefined);
});
test('PTC：别的项目同名文件搜索不获补漏豁免',async t=>{
  const h=closingHost(t);await h.program('WL');await reply(h);await h.stopping();await h.emit('user/message',h.wakes[0]);
  await h.program('RGQ',{patch:{G:{path:'../other/LEDGER.md'}}});await h.program('A');await h.close();
  assert.deepEqual(h.conclusions,[]);assert.equal(owedFor(h.agent.session.id).audit.write,'stale');
});
test('PTC：关闭信号不能代替最终成功回执来压缩',async t=>{
  const h=host(t,'idle',{hostShape:true});await h.program('WL');await reply(h);await h.stopping();await h.emit('user/message',h.wakes[0]);
  await h.program('A',{block:true});await h.check(false);assert.deepEqual(h.conclusions,[]);assert.ok(owedFor(h.agent.session.id));
});
test('收尾：锁定子项目按容器相对路径执行和认账一致',async t=>{
  const h=host(t,'idle',{hostShape:true,pinned:true,total:46000});await h.lock();
  for(const token of 'WLT')await h.invoke(token,{patch:{root:'child'}});
  await reply(h);await h.close();assert.deepEqual(h.steers,[]);assert.equal(owedFor(h.agent.session.id),undefined);
});
test('收尾：只读 timeline_pull 不作废回执，普通操作仍作废并保存诊断',async t=>{
  const h=closingHost(t);await h.actions('WLT');await toolAfter(h,'timeline_pull');await reply(h);await h.stopping();
  assert.equal(h.steers.length,0);await toolAfter(h,'timeline_tasks');await h.close();
  assert.equal(h.steers.length,1);const owed=owedFor(h.agent.session.id);
  assert.ok(owed.wroteStale && owed.triagedStale && owed.needLog);
  assert.ok(owed.audit.lastNonLedgerSeq>owed.audit.triageDoneSeq);assert.equal(owed.audit.write,'stale');
  assert.doesNotMatch(JSON.stringify(owed),/保存进展|本轮摘要|两个文件/);
});
test('收尾：只欠 L1 也能跨次读取，拒绝和未确认的回执可区分',async t=>{
  const h=closingHost(t);const sid=h.agent.session.id;
  recordOwed(sid,{wrote:true,triaged:true,needLog:true,root:h.cwd});
  recordOwed('another',{wrote:false,triaged:false});assert.equal(owedFor(sid).needLog,true);
  await h.actions('W');await h.invoke('L',{patch:{title:''},ok:false});await h.invoke('T',{callOnly:true});await h.close();
  const a=owedFor(sid).audit;assert.equal(a.log,'failed');assert.equal(a.triage,'pending');assert.ok(a.logCallSeq<a.triageCallSeq);
});
test('收尾：已答后的指定补漏仅在末项成功时结束，后续回执仍由事件确认',async t=>{
  const h=closingHost(t);await reply(h);await h.stopping();assert.equal(h.wakes.length,1);
  await h.emit('user/message',h.wakes[0]);await h.actions('WL');assert.deepEqual(h.conclusions,[]);
  const receipt=await h.invoke('T',{patch:{answerDelivered:true},pending:true});
  assert.deepEqual(h.conclusions,['T']);assert.match(h.steers[0],/answerDelivered/);
  await receipt();await h.close();assert.equal(owedFor(h.agent.session.id),undefined);assert.equal(h.wakes.length,1);
});
test('收尾：仅补分流不重复写入，宿主标错的最终回执不能放行压缩',async t=>{
  const h=host(t,'idle',{hostShape:true});await h.actions('WL');await reply(h);await h.stopping();
  assert.match(h.steers[0],/缺：ledger_triage/);assert.doesNotMatch(h.steers[0],/ledger_write|ledger_log_write/);
  await h.emit('user/message',h.wakes[0]);
  const receipt=await h.invoke('T',{patch:{answerDelivered:true},pending:true});
  assert.deepEqual(h.conclusions,['T']);await receipt({isError:true});await h.check(false);
  assert.equal(owedFor(h.agent.session.id).audit.triage,'failed');
});
for (const scenario of ['正常收尾','只有进度','新插话','在队列的插话','未收到原唤醒','无可见正文','新工作','并行批次','分流失败','未记摘要','旧回合','无宿主接口','中途压缩']) {
  test(`收尾：${scenario}不提前结束`,async t=>{
    const h=scenario==='中途压缩'?host(t,'mid',{hostShape:true}):closingHost(t);
    if(scenario==='中途压缩')await h.step();
    else if(scenario!=='正常收尾') {await reply(h,scenario==='只有进度'?'我会继续调查。':scenario==='无可见正文'?' ':undefined);await h.stopping();}
    if(h.wakes.length && scenario!=='未收到原唤醒')await h.emit('user/message',h.wakes[0]);
    if(scenario==='在队列的插话')h.agent.inbox={nextStep:[{source:{kind:'user'}}]};
    if(scenario==='新插话')await h.emit('user/message',{source:{kind:'user'},content:[{type:'text',text:'新问题'}]});
    if(scenario==='新工作')await toolAfter(h,'edit');
    if(scenario==='旧回合')await h.nextTurn();
    await h.actions(scenario==='未记摘要'?'W':'WL');
    const fail=scenario==='分流失败';
    await h.invoke('T',{patch:{answerDelivered:scenario!=='只有进度',...(fail?{drop:[]}:{})},ok:!fail,
      noConclusion:scenario==='无宿主接口',extraCalls:scenario==='并行批次'?[{type:'tool-call',id:'other',name:'edit'}]:[]});
    assert.deepEqual(h.conclusions,[]);
  });
}

for (const route of ['mid', 'idle']) {
  for (const [order, allow] of [['WLT', true], ['WT', false], ['LT', false], ['WL', false],
    ['LWT', false], ['WTL', false], ['WLTX', false], ['WLTXWLT', true], ['WLTR', true]]) {
    test(`${route}: ${order} → ${allow ? '压一次' : '拦截'}`, async t => {
      const h = host(t, route);
      await h.actions(order);
      await h.check(allow);
    });
  }

  for (const [label, opts, allow] of [
    ['没有 logDir', { logDir: false }, true],
    ['面板关 L1、清单开', { config: { logLevels: { L1: false } } }, true],
    ['面板开 L1、清单关', { projectL1: false }, false],
    ['项目优先、清单关 L1', { projectL1: false, config: { settingPrecedence: 'project' } }, true],
    ['项目优先、清单开 L1', { config: { settingPrecedence: 'project', logLevels: { L1: false } } }, false],
  ]) {
    test(`${route}: WT，${label}`, async t => {
      const h = host(t, route, opts);
      await h.actions('WT');
      await h.check(allow);
      if (allow) assert.deepEqual(h.steers, []);
    });
  }

  for (const [which, badArgs] of [['W', { ifMatch: 'stale-etag' }], ['L', { title: '' }], ['T', { drop: [] }]]) {
    test(`${route}: ${which} 返回 ok:false 不算成功`, async t => {
      const h = host(t, route);
      for (const token of 'WLT') await h.invoke(token, token === which ? { patch: badArgs, ok: false } : {});
      await h.check();
    });
    test(`${route}: 跨项目 ${which} ${which === 'T' ? '被拒' : '实写成功'}，不得抵扣本项目`, async t => {
      const h = host(t, route, { config: { allowCrossProjectRead: true, allowCrossProjectWrite: true } });
      const other = project();
      for (const token of 'WLT') await h.invoke(token, token === which ? { patch: { root: other }, ok: token !== 'T' } : {});
      if (which === 'W') assert.doesNotMatch(fs.readFileSync(path.join(h.cwd, 'LEDGER.md'), 'utf8'), /保存进展/);
      await h.check();
    });
  }

  // 当前工具不允许跨项目分流。另模拟旧宿主送达的成功事件，确保事件层也能独立排除。
  test(`${route}: 异项目分流即使收到成功事件也不算本项目回执`, async t => {
    const h = host(t, route);
    await h.actions('WL');
    const callId = 'external-triage';
    await h.emit('tool/call', { name: 'ledger_triage', callId, arguments: JSON.stringify({ ...maintenance.T[1], root: project() }) });
    await h.emit('tool/result', { callId, result: { ok: true } });
    await h.check();
  });

  test(`${route}: L1 仅 tool/call，无成功结果`, async t => {
    const h = host(t, route);
    await h.actions('W');
    await h.invoke('L', { callOnly: true });
    await h.actions('T');
    await h.check();
  });

  test(`${route}: execute 完成但宿主尚未送达分流结果`, async t => {
    const h = host(t, route);
    await h.actions('WL');
    await h.invoke('T', { pending: true });
    await h.check();
  });

  test(`${route}: 调用顺序 WLT，成功回执倒序 TLW`, async t => {
    const h = host(t, route);
    const receipts = [];
    for (const token of 'WLT') receipts.push(await h.invoke(token, { pending: true }));
    for (const receipt of receipts.reverse()) await receipt();
    await h.check();
  });

  test(`${route}: 回执顺序 WLT，但 L 在 W 返回之前已发出`, async t => {
    const h = host(t, route);
    const writeDone = await h.invoke('W', { pending: true });
    const logDone = await h.invoke('L', { pending: true });
    await writeDone();
    await logDone();
    await h.actions('T');
    await h.check();
  });

  for (const [label, override] of [
    ['isError 覆盖成功正文', { isError: true }],
    ['没有 ok:true 的纯文本', { content: [{ type: 'text', text: '已完成' }] }],
  ]) {
    test(`${route}: ${label} 不算成功`, async t => {
      const h = host(t, route);
      await h.actions('W');
      const logDone = await h.invoke('L', { pending: true });
      await logDone(override);
      await h.actions('T');
      await h.check();
    });
  }

  test(`${route}: 前一回合的完整回执不能自动沿用`, async t => {
    const h = host(t, route);
    await h.actions('WLT');
    await h.nextTurn();
    await h.check();
  });

  test(`${route}: 无台账既不催维护也不自动压缩`, async t => {
    const h = host(t, route, { ledger: false });
    const text = (await h.step()) + (await h.step());
    await h.close();
    h.expectCalls();
    assert.deepEqual(h.steers, []);
    assert.doesNotMatch(text, /ledger_(?:write|log_write|triage)|即将执行一次高保真压缩/);
  });
  test(`${route}: 排队前台账清单损坏，不沿用已完成的回执`, async t => {
    const h=host(t,route);
    await h.actions('WLT');
    fs.writeFileSync(path.join(h.cwd,'.ledger-memory.json'),'{');
    await h.check();
    assert.deepEqual(h.steers,[]);
  });
  test(`${route}: 水位恰好 70% 时保存完整放行依据，不把日志正文写入审计`, async t => {
    const h=host(t,route,{total:70000});
    await h.actions('XWLT');
    await h.check(true);
    const rows=readShadowedStore().bySession[h.agent.session.header.id];
    assert.equal(rows.length,1);
    const a=rows[0].gateAudit;
    assert.equal(a.decision,'receipts-ok');assert.equal(a.requireLog,true);
    assert.equal(a.ratio,0.7);assert.equal(a.line,0.7);
    assert.ok(a.lastNonLedgerSeq < a.writeSeq && a.writeSeq < a.writeDoneSeq && a.writeDoneSeq < a.logSeq &&
      a.logSeq < a.logDoneSeq && a.logDoneSeq < a.triageSeq && a.triageSeq < a.triageDoneSeq);
    assert.doesNotMatch(JSON.stringify(a),/本轮摘要|保存进展/);
  });
  test(`${route}: 未达到 70% 即使三项完成也不压缩`, async t => {
    const h=host(t,route,{total:69999});
    await h.actions('WLT');
    await h.check();
  });
}

for (const [order, allow] of [['WTC', false], ['WLTC', true]]) {
  test(`模型请求全量 ${order} 仍在 idle 核对回执`, async t => {
    const h = host(t, 'idle', { config: { autoCompact: false } });
    await h.actions(order);
    h.expectCalls();
    await h.close();
    h.expectCalls(...(allow ? ['idle'] : []));
  });
}

test('mid: 已过线先催，缺 L1 时仍等待，补齐有效回执后同回合只压一次', async t => {
  const h = host(t, 'mid');
  await h.step();
  h.expectCalls();
  assert.match(h.steers.join(''), /ledger_write/);
  assert.match(h.steers.join(''), /中途保存/);
  assert.doesNotMatch(h.steers.join(''), /即将关闭/);
  await h.actions('WT');
  await h.check();
  await h.actions('LT');
  await h.check(true);
  await h.close();
  h.expectCalls('mid');
});

test('idle: 入队后才补齐回执，turn/end 后可压一次', async t => {
  const h = host(t, 'idle');
  await h.step();
  h.expectCalls();
  await h.actions('WLT');
  await h.close();
  h.expectCalls('idle');
  assert.deepEqual(h.steers, []);
});

test('idle: 入队后再用普通工具使回执过期，关闭唤醒不豁免硬门', async t => {
  const h = host(t, 'idle', { config: { turnEndPull: 0 } });
  await h.actions('WLT');
  await h.step();
  await h.actions('X');
  await h.close();
  h.expectCalls();
  assert.deepEqual(h.steers, []);
});

for (const total of [77999, 78000]) {
  test(`紧急线 ${total}/100000：不在回合内越门，仅 78% 起 idle 兜底`, async t => {
    const h = host(t, 'mid', { total });
    await h.step();
    h.expectCalls();
    await h.close();
    h.expectCalls(...(total === 78000 ? ['idle'] : []));
  });
}

test('手动 /ledger compact 不要求回执、不依赖自动压缩开关', async t => {
  const h = host(t, 'idle', { config: { autoCompact: false } });
  const result = await h.commands.get('ledger').handler({
    commandId: 'manual', agent: h.agent, rawInput: 'compact', attachments: [], signal: new AbortController().signal,
  });
  assert.equal(result.kind, 'success', result.text);
  h.expectCalls('idle');
});
