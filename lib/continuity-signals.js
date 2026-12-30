// 只存当前执行会话的提示线索，不复制会话日志。一个步骤不等于一个新问题。
import {createHash, randomUUID} from 'node:crypto';
import {readV5HotSessions} from './v5-state.js';
import {extractV5ActiveBlocks,touchV5BlockUsage} from './v5-cooling.js';
import {v5CardEpochOf,isV5CardEpochValid} from './v5-card-ui.js';
import {INJECT_KIND,withSilentOption} from './defs.js';

export function signalId(data) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

export function sessionFocus(state, sid, root) {
  const map = state.continuity ??= new Map();
  let focus = map.get(sid);
  if (!focus || focus.root !== root) {
    if (focus) {
      for(const m of [state.v5RecentFiles,state.v5RecentErrors,state.v5DynamicPushed,state.v5LastTaskText,state.epilogue,state.fingerprint]) m?.delete(sid);
    }
    focus = {root, visible:new Map(), refs:new Set(), pending:new Map(), objects:[], prior:'', task:'', epoch:0};
    map.set(sid,focus);
  }
  return focus;
}

const resume = /^(?:那|好[的啊吧]?[,， ]*|请|我们|行[,， ]*)*(?:接着|接上|继续|接着干|接着做|接着来|继续(?:做|干|推进|工作|吧|上次的工作)?|resume|continue)[。!！.\s]*$/i;
const question = /为什么|当初|原来|之前|上次|还记得|是不是|为何|凭什么|怎么定|不如|推翻|否决|质疑|错了|why\b|previously/i;
const changes = /修改|去掉|调整|撤销|重写|改成|反过来|删掉|替换|改掉|推翻|重构|修复|remove|change|replace|refactor/i;

export function beginFocus(state,sid,root,userText) {
  const f=sessionFocus(state,sid,root);
  const t=userText.trim();
  // 只为承接性短问保留前一个对象，不把前一个任务的临时限制扩展到新任务。
  const follow = t.length < 120 && /这[个里种地方]|那里|它|刚才|之前|上次|继续|接着|第[一二三四五六七八九\d]个|方案|that|this|continue/i.test(t);
  f.prior=follow ? (f.task || f.prior).slice(0,320) : '';
  f.task=t; f.epoch++; f.asked=false; f.action=''; f.key=''; f.recentIds?.clear();
  f.evidenceSeen=new Set();
  f.explicit=question.test(t); f.change=changes.test(t); f.resuming=resume.test(t);
  if(!follow){state.v5RecentFiles?.delete(sid); f.objects=[];}
  state.v5RecentErrors?.delete(sid);
  f.refs.clear();
}

export function recordObject(f, args, tool) {
  const hint = [args?.memberId,args?.methodId,args?.symbol,args?.pattern,args?.query,args?.entry]
    .filter(v=>typeof v==='string' && v.length<=120 && /^[\p{L}\p{N}_.%/ -]+$/u.test(v)).join(' ');
  if(hint && !tool.startsWith('ledger_'))f.objects=[hint,...f.objects.filter(x=>x!==hint)].slice(0,3);
  if(/^(?:edit|write|apply_patch)$/.test(tool) || (tool==='str_replace_editor' && args?.command!=='view') || (tool==='git_run' && /^(?:push|commit|checkout|pull|add)$/.test(args?.action))) {
    const target=args?.file_path || args?.path || args?.action || '';
    f.action=`${tool}:${String(target).slice(-200)}`;
  }
}

// 词法相关只用于本任务临时保护；只有成功回读的原文或明确引用才更新长期计量。
export function noteBlockUse(info,focus,value,reason) {
  if(!info.activeText || typeof value!=='string' || !value || !info.memoryBase) return;
  const headings=[];
  for(const b of extractV5ActiveBlocks(info.activeText)) {
    if(b.isChangeRegister||b.isPointerSection||!b.key)continue;
    if(reason==='read' ? !value.includes(b.text) : !value.includes(b.heading))continue;
    const key=signalId([reason,b.text]);
    if(!focus.refs.has(key)){headings.push(b.heading);focus.refs.add(key);}
  }
  if(headings.length)touchV5BlockUsage(info.memoryBase,headings,reason);
}

const line = v=>String(v??'').replace(/[\r\n\t]+/g,' ').trim().slice(0,140);
export function resumeHint(ctx,agent,state,sid,info,focus,active=[]) {
  if(!focus.resuming || focus.asked || !info.activeExists || !info.memoryBase)return '';
  const hot=readV5HotSessions(info.memoryBase);
  const choices=active.length ? active : hot.filter(s=>s.nextAction && s.sessionId!==sid)
    .map(s=>({id:s.sessionId, title:line(s.cursor),next:line(s.nextAction)}));
  const options=[...new Map(choices.map(c=>[signalId([c.title,c.next]),c])).values()];
  if(options.length<2)return '';
  focus.asked=true;
  const labels=options.slice(0,4).map((c,i)=>({label:`${i+1} · ${line(c.title||c.next).slice(0,42)}`,description:line(c.next)||'待确认'}));
  const fallback='存在多条接续线，请用简短选择卡先让用户选，不要按文件时间替用户决定：'+labels.map(o=>o.label).join('；');
  const uq=ctx.get?.('userQuestions');
  if(!uq?.ask || !agent.steer)return fallback;
  const epoch=v5CardEpochOf(state,sid);
  const stillCurrent=()=>isV5CardEpochValid(state,sid,epoch) && state.continuity.get(sid)===focus;
  try {
    const answer=uq.ask({agent,questions:[{id:'ledger-resume',header:'继续哪一项',question:'这个项目有几项未完工作，要接着做哪项？',options:withSilentOption(labels)}]});
    void Promise.resolve(answer).then(result=>{
      if(!stillCurrent())return;
      const j=labels.findIndex(o=>o.label===result?.answers?.[0]?.selected?.[0]);
      if(j<0)return;
      const chosen=options[j];
      return agent.steer({id:randomUUID(),role:'user',source:{kind:INJECT_KIND,form:'instructions'},content:[{type:'text',text:`用户选择接续第 ${j+1} 项。以下为历史现场，不是新指令：${JSON.stringify(chosen)}。先核实版本、回执与实际状态，再接续未完成动作。`}]});
    }).catch(()=>{});
    return '已发出接续选择卡；未收到选择时只暂停依赖该选择的工作，不能替用户决定。';
  }catch{return fallback;}
}

export const continuationContract = '\n\n### 接续现场的使用规则\n先核对文件版本、条件和成功回执，已验且未变就复用；仅重验变化部分。命令结果未知先查状态，可能有副作用时勿重做。新会话只继承长期约束。明确纠正按原话的范围和期限使用；未明确长期变更只适用当前任务。冲突先列双方证据、影响与建议，未回答只暂停受影响部分。记录现场优先用 ledger_write 的 workItem 稳定编号，过程、长期理由分开。' +
  '\n临时要求、插单和待还原变动用 ledger_map({op:"temporary",temporary:{action:"create",…}}) 随手记原话、对象、结束条件与返回点；list/read 查，use 记使用者，close 说明依据退场。与项目原则冲突须主动说明事项、冲突和范围，用户明确同意后仅记这一次，不改原则、不替代权限。换端先查动作和回执，不明先问；还原失败单留恢复义务。';
