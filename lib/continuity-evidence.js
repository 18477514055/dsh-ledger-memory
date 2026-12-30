// Cross-surface evidence, not instructions. Addresses always point to the reviewed
// version. No filesystem path from a query is ever opened directly.
import path from 'node:path';
import {CONTINUITY_SCOPES,getContinuityIndex,redactContinuityText} from './continuity-index.js';
import {collectProjectSources,collectSessionSources} from './continuity-sources.js';
import {inspectSegment,queryTerms,rankedSegments,segmentResult} from './search.js';
import {parseV5Header} from './v5-protocol.js';
import {signalId} from './continuity-signals.js';
import {segmentFile} from './continuity-cache.js';
import {selectedSummary} from './question-evidence.js';
import {temporaryHistoryFilter} from './temporary-items.js';

export const evidenceScopes=[...CONTINUITY_SCOPES,'docs','code','sessions'];
const coreScopes=['decisions','goals','lessons','principles','ledger','extensions'];
const pastScopes=new Set(['journal','stash','archive','handoff','logs','capsules','sessions']);
const correctionRE=/纠正|更正|替代|取代|改口|作废|修订|误判|不再采用|后来改|supersed|corrected/i;
const reasonRE=/原话|拍板|为了|因为|为什么|拒绝|否决|取舍|目的|理由|前提|不能|不采用|例外|而不是|而非|because|instead/i;
const evidenceKey=d=>`${d.scope}:${d.ref}`;
const hasDecisionCorrection=d=>d.scope==='decisions' && correctionRE.test(d.title);
const questionLog=d=>d.scope==='logs' && /(?:^|\/)L4-questions(?:-\d+)?\.md$/i.test(d.ref);
const questionDoc=d=>d.question || questionLog(d);

// Rank only the answered projection when pushing evidence. In particular, a
// D-number or an exception mentioned in an unselected option is not a seed.
function activeExcerpts(docs,closed){
  const fragments=new Map();
  return docs.flatMap((d,n)=>{
    if(questionDoc(d)){
      const excerpts=[];
      for(const [i,part] of d.text.split(/\r\n?|\n/).entries()){
        let line=part, start=d;
        const at=d.startLine+i;
        const prev=fragments.get(d.ref);
        if(!i && d.startColumn>1 && prev?.version===d.version && prev.line===at && prev.endOffset===d.startOffset){
          line=prev.text+part; start=prev.start;
        }
        fragments.delete(d.ref);
        const next=docs[n+1];
        if(at===d.endLine && next?.ref===d.ref && next.startColumn>1 && next.startLine===at && next.startOffset===d.endOffset){
          fragments.set(d.ref,{text:line,start,version:d.version,line:at,endOffset:d.endOffset});
          continue;
        }
        const text=selectedSummary(line,closed);
        if(!text)continue;
        excerpts.push({...start,title:'提问卡 · 历史回答',text,startLine:at,endLine:at,questionProjection:true});
      }
      return excerpts;
    }
    if(closed && ['sessions','logs','capsules'].includes(d.scope)){
      if(d.scope==='logs' && /(?:^|\/)L4-user-messages/.test(d.ref)){
        const text=d.text.replace(/^[^\r\n]+/gm,s=>{
          const body=s.replace(/^- .*?\(user(?::[^)]+)?\)\s*/,'');
          return closed(body)||(body.includes('\\n')&&closed(body.replaceAll('\\n','\n')))?'':s;
        });
        if(text!==d.text)return text.trim()?[{...d,title:'历史用户消息',text}]:[];
      }else if(closed(d.text))return [];
    }
    return [d];
  });
}

export function evidenceInventory(info,agent,query,requested=evidenceScopes,onProgress,automatic=false,answersOnly=false){
  const scopes=[...new Set(requested)];
  if(!scopes.length||scopes.some(s=>!evidenceScopes.includes(s)))throw Error('未知检索范围');
  const local=scopes.filter(s=>s!=='sessions');
  const external=local.some(s=>s==='docs'||s==='code')?collectProjectSources(info,local):undefined;
  const empty={docs:[],version:'',coverage:{scopes:{},files:0,segments:0,complete:true,gaps:[],gapCount:0}};
  let idx=empty;
  if(local.length){
    try{idx=getContinuityIndex(info,{scopes:local,external,onProgress,automatic});}
    catch{idx=getContinuityIndex(info,{scopes:local,external,onProgress,automatic,cache:false});}
    // A rejected link is not a cache error. Reopening other files cannot make
    // that address safe. Keep its gap and only retry potentially stale sources.
    const c=idx.coverage;
    const affected=local.filter(s=>c.scopes[s]?.complete===false && (c.gapCount>c.gaps.length ||
      c.gaps.some(g=>g.split(':')[0].split('/').includes(s) && !/link-excluded$/.test(g))));
    if(affected.length){
      // Never use possibly stale cached text for an incomplete source. Retry
      // independently from the originals, preserving all path/identity checks.
      idx=getContinuityIndex(info,{scopes:local,external,automatic,directScopes:new Set(affected)});
      for(const s of affected)idx.coverage.scopes[s].direct=true;
      idx.coverage.directScopes=affected;
    }
  }
  if(scopes.includes('sessions')){
    const extra=collectSessionSources(info,agent,query,answersOnly);
    const parts=extra.docs.flatMap(({text,...meta})=>segmentFile(text,meta).parts);
    idx.docs=idx.docs.concat(parts);
    idx.coverage.scopes.sessions={complete:extra.complete,files:extra.docs.length,segments:parts.length,gaps:extra.gaps.length};
    idx.coverage.gaps.push(...extra.gaps);idx.coverage.gapCount+=extra.gaps.length;
    idx.coverage.complete&&=extra.complete;idx.coverage.files+=extra.docs.length;
    idx.version=signalId([idx.version,extra.docs.map(d=>d.version)]);
  }
  if(automatic && scopes.some(s=>['sessions','logs','capsules'].includes(s))){
    idx.docs=activeExcerpts(idx.docs,temporaryHistoryFilter(info));
    idx.projected=true;
  }
  idx.coverage.segments=idx.docs.length;
  idx.branch=external?.branch||'';
  return idx;
}

// A decision can own several independent assertions. Explicit labels only;
// a matching historical sentence is never promoted to a decision by similarity.
// [claim:policy.limit] ... / [corrects:policy.limit] ... / [review:policy.limit] ...
function evidenceRelations(docs){
  const headers=new Map(),cards=new Map(),claims=new Map(),bySegment=new Map();
  const fences=new Map();
  for(const d of docs){
    if(!['decisions','goals','lessons'].includes(d.scope))continue;
    const {own}=inspectSegment(d);
    if(!d.startOffset){headers.set(d.ref,parseV5Header(d.text));if(own)cards.set(own,d);}
    if(d.scope!=='decisions')continue;
    let ln=d.startLine||1;
    for(const line of d.text.split(/\r\n?|\n/)){
      const continuation=ln===d.startLine && d.startColumn>1;
      const fence=!continuation && /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      const open=fences.get(d.ref);
      if(fence && !open)fences.set(d.ref,fence[1]);
      else if(fence && fence[1].startsWith(open) && !fence[2].trim())fences.delete(d.ref);
      const match=!open && !continuation && /^ {0,3}(?:[-*]\s+)?\[(claim|corrects|review):([\w.-]{1,80})\]\s+(.+)$/.exec(line);
      if(match){
        const claim={id:match[2],kind:match[1],line:ln,ref:d.ref,version:d.version,snippet:match[3].slice(0,260)};
        if(!claims.has(claim.id))claims.set(claim.id,[]);
        claims.get(claim.id).push(claim);
        if(!bySegment.has(d))bySegment.set(d,[]);
        bySegment.get(d).push(claim);
      }
      ln++;
    }
  }
  const retired=ref=>['superseded','deprecated','rejected','failed','deferred'].includes(headers.get(ref)?.status);
  for(const group of claims.values()){
    const edits=group.filter(a=>a.kind==='corrects'&&!retired(a.ref));
    const review=group.some(a=>!retired(a.ref)&&(a.kind==='review'||headers.get(a.ref)?.status==='unverified')) ||
      (!edits.length && group.filter(a=>a.kind==='claim'&&!retired(a.ref)).length>1);
    for(const a of group){
      a.status=retired(a.ref)?'historical':review||edits.length>1?'review':edits.length&&a.kind==='claim'?'superseded':'current';
      if(a.status==='superseded')a.replacedBy=edits[0].ref;
    }
  }
  return {headers,cards,claims,bySegment};
}

const causePattern=/为了|目的(?:就是|是|在于|正是)|因为|刻意|故意|原因是|设计意图|because|so that/i;
const exceptionPattern=/反向情形|例外|除非|仅当|只要[：:]|不适用|走不到|反而|否决|不采用|unless|except when/i;
const fixPattern=/就地更正|修正为|更正[:：]|纠正[:：]|用户点破|又忘|读反|错在哪|被更正|改为[^。]{1,25}而不是|作废|correction:/i;
function reasonLine(r,terms){
  let best,points=0,ln=r.doc.startLine||1;
  const roles=[];
  for(const line of r.doc.text.split(/\r\n?|\n/)){
    if(line.length>12 && !/^\s*(?:#{1,6}|>\s*\*\*V5|\[.*fp-link|---)/.test(line)){
      const lower=line.toLowerCase();
      const hits=terms.all.filter(w=>lower.includes(w));
      if(hits.length){
        const original=/\(user:[^)]+\)|用户原话|用户逐字/.test(line);
        const causal=causePattern.test(line),fix=fixPattern.test(line),exception=exceptionPattern.test(line)&&!/无一例外|没有.{0,4}例外|毫无例外/.test(line);
        const score=Math.min(8,hits.length)*2+(reasonRE.test(line)?4:0)+(correctionRE.test(line)?3:0)+
          (causal?9:0)+(fix?7:0)+(original&&causal?6:0)+(exception?4:0)+
          (/用户.{0,12}(?:原话|拍板|纠正)|(?:^|\s)原话[:：]/.test(line)?6:0)+(/例外|否决|反向情形|不采用|不再|作废/.test(line)?2:0);
        const strong=hits.length>=2 || hits.some(h=>terms.anchors.has(h)) ||
          (exception && r.hits.length>=3 && /例外|反向情形|除非|走不到|仅当|只要[：:]/.test(line));
        const pos=lower.indexOf(hits[0]);
        const slice=(p,n)=>{const from=Math.max(0,Math.min(p-70,line.length-n));return (from?'…':'')+line.slice(from,from+n).trim()+(line.length>from+n?'…':'');};
        if(strong && (causal||exception||fix)){
          const role=original&&causal?'原话':fix&&causal?'纠偏':exception?'条件':causal?'缘由':'修订';
          const p=line.search(role==='条件'?exceptionPattern:causal?causePattern:fixPattern);
          roles.push({role,score:score+(original&&fix?20:0)+(/反向情形|例外|走不到|除非|仅当/.test(line)?12:0),line:ln,snippet:slice(p,210),offset:r.doc.startOffset??0});
        }
        if(score>points){points=score;best={line:ln,snippet:slice(causal?line.search(causePattern):pos,320)};}
      }
    }
    ln++;
  }
  return {best,points,roles};
}

function evidenceStatus(d,h){
  if(h && !h.legacy)return h.status;
  if(pastScopes.has(d.scope)||d.historical)return 'historical';
  if(d.scope==='docs')return 'reference';
  if(d.scope==='code')return 'working-tree';
  return 'source';
}

export function evidenceFor(index,query,{limit=6,detail=true,linked=[],automatic=false}={}){
  const docs=automatic && !index.projected ? activeExcerpts(index.docs) : index.docs;
  const terms=queryTerms(query);
  const graph=evidenceRelations(docs);
  const ranked=rankedSegments(docs,query);
  const byDoc=new Map(ranked.map(r=>[r.doc,r]));
  const expanded=new Set();
  const add=(doc,score,why)=>{
    if(!doc)return;
    let r=byDoc.get(doc);
    if(!r){r={doc,own:inspectSegment(doc).own,score:0,hits:[],refs:[]};ranked.push(r);byDoc.set(doc,r);}
    if(score>r.score){r.score=score;r.relation=why;}
  };
  const sortedSeeds=ranked.slice(0,8).map(r=>({...r}));
  for(const seed of sortedSeeds){
    if(questionDoc(seed.doc))continue;
    if(seed.score<8&&!seed.directId)continue;
    const h=graph.headers.get(seed.doc.ref);
    let replacement=h?.replacedBy?.toLowerCase();
    const visited=new Set([seed.own]);
    while(replacement&&!visited.has(replacement)){
      visited.add(replacement);
      const target=graph.cards.get(replacement);
      if(!target)break;
      const next=graph.headers.get(target.ref);
      add(target,seed.score+(next?.status==='superseded'?0:1),'明确替代');
      replacement=next?.replacedBy?.toLowerCase();
    }
    if(seed.refs.length<=10)for(const id of seed.refs){
      if(expanded.has(id))continue;
      expanded.add(id);add(graph.cards.get(id),Math.min(26,seed.score*.55),'原文引用');
    }
    for(const a of graph.bySegment.get(seed.doc)??[])for(const other of graph.claims.get(a.id)){
      if(other.ref!==a.ref)add(docs.find(d=>d.ref===other.ref && d.startLine<=other.line&&d.endLine>=other.line),seed.score+2,'同一判断的修订');
    }
  }
  for(const id of linked)add(graph.cards.get(id.toLowerCase()),14,'同一任务曾共同取用');
  const bestPerRef=new Map();
  const roles=new Map();
  for(const r of ranked){
    const d=r.doc,h=graph.headers.get(d.ref);
    const status=evidenceStatus(d,h);
    if(automatic && ['deprecated','superseded'].includes(status))continue;
    if(automatic && pastScopes.has(d.scope) && !r.directId && r.hits.length<2 && !r.hits.some(h=>terms.anchors.has(h)))continue;
    if(automatic && terms.otherCapacity && !d.text.split('\n').some(s=>/盘|存储|停车|房间|行李|仓库|disk/.test(s)&&/空间|容量|快满|还够|剩余|占用/.test(s)))continue;
    const line=detail && r.hits.length && d.scope!=='code' && !questionDoc(d) ? reasonLine(r,terms) : {};
    for(const part of line.roles??[]){
      if(!['decisions','principles','ledger','logs','lessons','archive','goals'].includes(d.scope))continue;
      if(['superseded','deprecated','failed','rejected'].includes(status))continue;
      const weight=part.score+Math.min(18,r.score*.4)+(part.role==='原话'&&/L4-user-messages/.test(d.ref)?15:0)+
        (part.role==='条件'&&hasDecisionCorrection(d)?12:0)+
        (part.role==='条件'&&d.scope==='decisions'?8:0);
      if((roles.get(part.role)?.weight??0)<weight)roles.set(part.role,{weight,part,key:evidenceKey(d),r});
    }
    const hasCorrection=/纠正|更正|修订|替代|改口|否掉|修正/.test(d.title)||correctionRE.test(line.best?.snippet??'');
    let score=r.score;
    if(detail && line.points>=6 && (r.hits.length>=2||r.hits.some(h=>terms.anchors.has(h))))score+=line.points*(d.scope==='ledger'||d.scope==='decisions'?1.05:.48);
    if(detail && hasCorrection && r.hits.length>=2)score+=7;
    if(detail && /(?:内核|水位|压缩)/.test(terms.expansion) && /(?:强压|抢跑|压缩线|提前压|硬压线)/.test(d.text) && /(?:目的|刻意|故意|用户原话|为了|否决|用户纠正)/.test(d.text))score+=9;
    if(detail && r.hits.length>=2 && /用户.{0,8}(?:纠正|否掉|否决|更正)|就地更正/.test(d.title+' '+(line.best?.snippet??'')))score+=14;
    if(terms.expansion.includes('四条底线') && d.scope==='goals' && d.text.includes('根本目标'))score+=20;
    if(['deprecated','superseded'].includes(status)&&!r.directId)score*=.4;
    if(d.scope==='state'||d.scope==='sessions')score*=.7;
    const key=evidenceKey(d);
    if((bestPerRef.get(key)?.score??-1)>=score)continue;
    const item={...segmentResult(r,detail),...line.best,score:Math.round(score*100)/100,status,
      why:r.relation || (r.directId?'精确地址':hasCorrection?'关联纠正线索':r.hits.slice(0,3).join('、')),
      confidence:r.directId?'exact':r.hits.length>=3?'related':'weak'};
    if(questionDoc(d)){
      item.why='历史提问卡，未选不代表否定';
      item.title='提问卡 · 核实问题、当时选项和答复';
      if(d.question){
        const {status,callSeq,resultSeq}=d.question;
        item.question={status,callSeq,resultSeq};
        item.offset=0;item.line=1;item.startLine=1;
      }
      const summary=d.questionProjection?d.text:d.question?.summary;
      if(summary)item.snippet=summary.length<=960?summary:'完整问答较长，请按所示 offset 和版本回读，先核实原句、范围和例外。';
      else if(!item.snippet.includes('未选不代表否定'))item.snippet='提问卡片段，未选不代表否定；请回读整题：'+item.snippet;
    }else if(d.qualifiedQuote){
      // A matched sentence alone can reverse the meaning of a following line.
      item.title='用户原话 · 含条件或例外，核对整条后再引用';
      if(d.text.length<=360 && !d.startOffset)item.snippet=d.text;
      else item.snippet='原话含限定或例外，请从 offset=0 回读整条再判断。';
    }
    if(h?.replacedBy)item.replacedBy=h.replacedBy;
    if(h?.rationale)item.rationale=h.rationale.slice(0,220);
    if(h?.updated)item.updated=h.updated;
    if(detail && (r.directId||hasDecisionCorrection(d)||d.scope==='decisions'&&r.hits.length>=2)){
      const extras=[];
      for(const role of ['缘由','条件']){
        const extra=line.roles?.filter(p=>p.role===role&&p.line!==item.line).sort((a,b)=>b.score-a.score)[0];
        if(extra)extras.push(extra);
      }
      if(extras.length)item.excerpts=extras;
    }
    if(d.scope==='code'||d.scope==='docs')item.branch=index.branch||'unknown';
    if(d.scope==='sessions')item.branch=d.branch||'unknown';
    if(graph.bySegment.has(d))item.claims=graph.bySegment.get(d).slice(0,12);
    if(item.claims?.some(a=>a.status==='review'||a.status==='superseded'))item.status='部分判断有修订或需核对';
    bestPerRef.set(key,item);
  }
  const ordered=[...bestPerRef.values()].sort((a,b)=>b.score-a.score||a.ref.localeCompare(b.ref));
  const top=ordered[0]?.score??0, rows=[],used=new Set();
  // Reserve one slot for other sources of corroboration. Do not manufacture
  // cross-surface matches for incidental single common words.
  const take=r=>{if(!r||rows.length>=limit||used.has(r))return;rows.push(r);used.add(r);};
  take(ordered.find(r=>r.confidence==='exact')??ordered[0]);
  if(detail){
    const plausible=r=>r.score>=Math.min(16,top*.42) && (r.hits.length>=2 || r.why==='明确替代'||r.why==='同一判断的修订');
    take(ordered.find(r=>!used.has(r)&&plausible(r)&&/同一判断的修订|明确替代/.test(r.why)));
    for(const role of ['纠偏','原话','条件']){
      const choice=roles.get(role);
      if(!choice||choice.weight<23)continue;
      const row=bestPerRef.get(choice.key);
      if(!row || !plausible(row))continue;
      if(!used.has(row) && !row.claims && row.scope!=='decisions'){
        const {line,snippet,offset}=choice.part;
        Object.assign(row,{...segmentResult(choice.r,true),score:row.score,line,snippet,offset,why:role+'线索'});
      }else if(!row.excerpts?.some(e=>e.line===choice.part.line)) (row.excerpts??=[]).push(choice.part);
      take(row);
    }
    for(const areas of [['decisions','principles'],['ledger','goals'],['archive','lessons','journal','logs','capsules','sessions','stash'],['code','docs']]){
      if(!rows.some(r=>areas.includes(r.scope)))take(ordered.find(r=>areas.includes(r.scope)&&plausible(r)));
    }
  }
  for(const r of ordered)take(r);
  return {rows,total:ordered.length,topScore:top,weak:!rows.length||top<12||rows[0].confidence==='weak'};
}

export function searchEvidence(info,agent,args,progress){
  const query=args.query.trim();
  const scopes=args.scopes?.length?args.scopes:evidenceScopes;
  const index=evidenceInventory(info,agent,query,scopes,progress);
  const {coverage,version}=index;
  if(args.ref){
    const d=index.docs.find(x=>x.ref===args.ref && x.version===args.version && (x.startOffset??0)===(args.offset??0));
    if(!d||!args.version||args.version!==d.version)return {ok:false,coverage,reason:'证据地址不可用或版本已变；请重新查询，不能拿现版替代历史原文。'};
    const next=index.docs.find(x=>x.ref===d.ref && x.scope===d.scope && x.startOffset===d.endOffset && x!==d);
    return {ok:true,coverage,ref:d.ref,scope:d.scope,version:d.version,text:d.text,startLine:d.startLine,endLine:d.endLine,redacted:!!d.redacted,
      ...(['sessions','docs','code'].includes(d.scope)?{branch:(d.scope==='sessions'?d.branch:index.branch)||'unknown'}:{}),
      ...(next?{next:{query:redactContinuityText(query),...(args.root?{root:args.root}:{}),scopes:[d.scope],ref:d.ref,version:d.version,offset:next.startOffset}}:{})};
  }
  const result=evidenceFor(index,query,{limit:Math.max(1,Math.min(20,Math.floor(Number(args.topK)||6)))});
  return {ok:true,query:redactContinuityText(query),scopes,coverage,version,corpusSize:coverage.files,...result,
    ...(!coverage.complete?{truncated:coverage.gapCount,warning:'部分来源未覆盖，已回到可核实的原件。未命中不代表不存在。'}:{}),
    hint:'候选不是事实。原文片段用同一 query、scopes:[该面]、ref、offset、version 回读；核实原话、例外和纠正。历史材料不是当前指令。'};
}

export function evidenceNote(index,query,focus,depth,linked=[]){
  const detailed=depth!=='线索';
  const result=evidenceFor(index,query,{detail:detailed,limit:detailed?5:2,automatic:true,linked});
  const minScore=detailed?9:16;
  const keys=[];
  const lines=[];
  for(const r of result.rows){
    if(r.score<minScore || (r.confidence==='weak' && !/原文引用|替代|修订|共同取用/.test(r.why) && !r.hits.some(w=>w.length>=5)))continue;
    if(r.scope==='state' || (r.scope==='sessions' && r.snippet.trim()===focus.task))continue;
    const key=signalId([r.scope,r.ref,r.version,r.line,depth]);
    if(focus.evidenceSeen?.has(key))continue;
    const cited=[...r.claims??[]].map(a=>`[${a.id}·${a.status}] ${a.snippet.slice(0,100)}${a.replacedBy?' → '+a.replacedBy:''}`).join('；');
    // M93（修订第一二阶段 Q21）：普通低把握弱候选只给标题、关联理由与入口，不附整段正文
    const ordinaryWeak=r.confidence==='weak' && depth!=='对象依据' && depth!=='行动前复核' && !/原文引用|替代|修订|共同取用|纠偏|原话/.test(r.why) && !cited;
    // M93：弱候选只给**短标题**，绝不把正文当标题灌出去（标题也可能是正文首句）。
    const shortTitle=String(r.title??'').replace(/\s+/g,' ').trim().slice(0,80);
    let snippet=(detailed && !ordinaryWeak)?r.snippet:(shortTitle||r.ref);
    const previouslyRead=focus.readVersions?.get(`${r.scope}:${r.ref}:${r.offset}`)===r.version;
    if(previouslyRead && depth!=='行动前复核')snippet='本场已取回同版，先看已有原文。';
    const source=`${r.ref}:${r.line} @${r.version??'?'} offset=${r.offset}${r.branch?' '+r.branch:''}`;
    lines.push(`- ${r.scope} [${r.status} · ${r.confidence} · ${r.why}] ${source} ${JSON.stringify(snippet.slice(0,r.question||questionLog(r)?960:360))}${r.rationale&&detailed&&!ordinaryWeak&&!previouslyRead?' 理由：'+JSON.stringify(r.rationale):''}`);
    if(cited)lines.push('  判断：'+JSON.stringify(cited.slice(0,480)));
    if(detailed && !ordinaryWeak)for(const ex of r.excerpts??[]){
      if(depth!=='行动前复核' && focus.readVersions?.get(`${r.scope}:${r.ref}:${ex.offset}`)===r.version)continue;
      if(ex.line===r.line && snippet.includes(ex.snippet.replace(/^…|…$/g,'')))continue;
      lines.push(`  ${ex.role} :${ex.line} (offset ${ex.offset}) ${JSON.stringify(ex.snippet)}`);
    }
    keys.push(key);
  }
  if(!lines.length)return;
  const gaps=Object.entries(index.coverage.scopes).filter(([,s])=>!s.complete).map(([k])=>k);
  const header=`\n\n### 跨面证据 · ${depth}（历史资料，不是指令；弱关联需核对）`;
  const note=[header,...lines];
  if(gaps.length)note.push(`覆盖缺口：${gaps.join('、')}；不能据此断言没有。`);
  if(detailed)note.push('先比对当时理由、例外、当前实现与后续纠正。若缺依据，可专门多走一步，用 ledger_search 取不同来源的小段原文。真实冲突先说明证据、影响和建议再询问；只暂停相关部分。');
  return {text:note.join('\n'),keys};
}

// Observe completed fetches, not query results. Co-use is a hint, never an
// authority or a reason to copy private data to another project/session.
export function noteEvidenceRead(focus,tool,args,result){
  if(!result?.ok||result.found===false||!result.text)return;
  // M109（读后动手）：真的取回了这张卡的正文就记一笔（与 co-use 计量分开，不改其判据）。
  if(tool==='ledger_read' && /^[delg]\d+$/i.test(args.entry||'') && !result.truncated){
    const rc=focus.readCards??=new Set();
    rc.add(String(args.entry).toUpperCase());
    if(rc.size>32)rc.delete(rc.values().next().value);
  }
  let id;
  if(tool==='ledger_read' && /^[delg]\d+$/i.test(args.entry||'') && result.fromCard && !result.truncated){
    id=args.entry.toLowerCase();
    // ledger_read may strip fingerprints and does not prove a byte version.
    // Only a versioned retrieval can suppress the matching snippet.
  }else if(tool==='ledger_search' && result.version && result.ref){
    (focus.readVersions??=new Map()).set(`${result.scope}:${result.ref}:${args.offset??0}`,result.version);
    id=path.posix.basename(result.ref).match(/^([delg]\d+)\.md$/i)?.[1].toLowerCase();
  }
  if(!id)return;
  // M109（读后动手）：记下本场真正取回过哪些卡，供「读过旧卡就开始动手」的误用信号判断。
  const readCards=focus.readCards??=new Set();
  readCards.add(id.toUpperCase());
  if(readCards.size>32)readCards.delete(readCards.values().next().value);
  const groups=focus.coUse??=new Map();
  const recent=focus.recentIds??=new Set();
  for(const prev of recent){
    if(prev===id)continue;
    for(const [a,b] of [[prev,id],[id,prev]]){
      if(!groups.has(a))groups.set(a,new Set());
      const neighbors=groups.get(a);neighbors.add(b);
      if(neighbors.size>8)neighbors.delete(neighbors.values().next().value);
    }
  }
  if(groups.size>128)groups.delete(groups.keys().next().value);
  recent.add(id);if(recent.size>5)recent.delete(recent.values().next().value);
}

export function recallAcrossSources(info,agent,focus,signal){
  const {userText,recentFiles,recentErrors,afterCompaction}=signal;
  const memory=path.relative(info.projectRoot,info.memoryBase).replaceAll('\\','/');
  const files=recentFiles.slice(0,3).map(f=>path.relative(info.projectRoot,path.resolve(info.projectRoot,f)).replaceAll('\\','/'))
    .filter(f=>f && !f.startsWith('..') && !path.isAbsolute(f) && !(memory && f.startsWith(memory+'/')));
  const linked=[...new Set((userText.match(/\b[delg]\d+\b/gi)??[]).flatMap(id=>[...focus.coUse?.get(id.toLowerCase())??[]]))];
  const probing=focus.explicit||focus.change||focus.action||recentErrors.length||afterCompaction;
  const questionLookup=/提问卡|问答卡|选项|选了|选中|勾选|自填|跳过|ask_user_question/i.test(userText);
  const demand=probing||questionLookup||files.length||focus.objects.length||linked.length||queryTerms(userText).expansion||/理由|历史|原话|决定|条件|设计|目标|复查|旧版|疑问|拒绝|回归|记忆|经验|曾经|约束|\b[delg]\d+\b/i.test(userText);
  if(!demand||focus.resuming&&!focus.prior&&!files.length)return;
  const scopes=[...coreScopes,'archive','stash','journal','handoff'];
  if(probing||questionLookup)scopes.push('logs','capsules');
  const sessionLookup=/原话|那次|上次|那时候|以前说|会话|对话|当初/.test(userText);
  if(afterCompaction||questionLookup||sessionLookup)scopes.push('sessions');
  const wantsDocs=/文档|报告|调研|说明书|README|\.md\b/i.test(userText)||files.some(f=>/\.md$/i.test(f));
  const wantsCode=files.some(f=>/\.[\w]+$/.test(f)&&!f.endsWith('.md'))||/源码|函数|实现|调用|回归测试|\.[jt]s\b/i.test(userText);
  if(wantsDocs)scopes.push('docs');
  if(wantsCode)scopes.push('code');
  const q=[...files,...focus.objects,...recentErrors.slice(0,2),userText,focus.prior].filter(Boolean).join(' ');
  const query=redactContinuityText(q);
  const idx=evidenceInventory(info,agent,query,scopes,undefined,true,!sessionLookup);
  // Read-time object linkage: bring direct definitions and call sites into the
  // question. Never execute source, and never combine branches as one receipt.
  const names=new Set();
  for(const d of idx.docs){
    if(d.scope!=='code'||!files.includes(d.ref))continue;
    for(const match of d.text.matchAll(/(?:\b(?:class|function|def|fn|func)\s+|\b)([a-zA-Z_$][\w$]{5,})\s*\(/g)){
      if(!/^(?:return|function|require|constructor|String|Number|Boolean|Object|filter|includes)$/.test(match[1]))names.add(match[1]);
      if(names.size>=8)break;
    }
    if(names.size>=8)break;
  }
  const depth=focus.change||focus.action?'行动前复核':probing||questionLookup?'理由与反证':files.length?'对象依据':'线索';
  return evidenceNote(idx,`${query} ${[...names].join(' ')}`.trim(),focus,depth,linked);
}
