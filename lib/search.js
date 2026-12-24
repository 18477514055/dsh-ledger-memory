// Shared lexical retrieval. Inventory limits and presentation limits are independent.
import path from 'node:path';
import { getContinuityIndex } from './continuity-index.js';
export const DEFAULT_ARCHIVE_REL = '_ledger-archive';

// Compatibility entry for offline probes. Live paths pass an inspected manifest.
export function buildCorpus(root, scopes, opts = {}) {
  const projectRoot=path.resolve(root);
  const memoryBase=path.resolve(projectRoot,opts.memoryBase||'.');
  const info={...opts,projectRoot,memoryBase,archiveRel:opts.archiveRel??DEFAULT_ARCHIVE_REL};
  const index=getContinuityIndex(info,{scopes});
  return {...index,truncated:index.coverage.gapCount};
}

export function tokenize(text) {
  const s=String(text??'').toLowerCase();
  const out=s.match(/[a-z0-9_][a-z0-9_.$-]+/g)??[];
  for(const [seg] of s.matchAll(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g)) {
    if(seg.length===1)out.push(seg);
    for(let i=1;i<seg.length;i++)out.push(seg.slice(i-1,i+1));
  }
  return out;
}

export function anchorsOf(text) {
  const s=String(text??'');
  const set=new Set((s.match(/\b[delg]\d+\b|[a-z_][a-z0-9_.$-]{2,}/gi)??[]).map(w=>w.toLowerCase()));
  for(const [v] of s.matchAll(/\d+(?:\.\d+)?\s*(?:%|k|tokens?|tok)(?![a-z])/gi))set.add(v.replace(/\s/g,'').toLowerCase());
  return [...set].filter(w=>w.length<=100);
}

// Expansion is a search hint, never an assertion about this project's settings.
const concepts=[
  [/压缩|水位|上下文.{0,12}(?:满|空间|窗口|剩)|(?:空间|窗口|容量|快满|占用).{0,24}(?:还够|满了|提前|剩余|处理)|[一二三四五六七八九]成.{0,12}(?:压|等到)|compaction/i,'压缩 水位 阈值 窗口 内核'],
  [/四条底线|4条底线|终极目标|根本目标|长程连续|无感.{0,10}推进/,'四条底线 准确性 延续性 可回溯 主动回查'],
  [/重复.{0,6}(?:工作|执行|再做)|做过.{0,6}又|接着做|继续上次/,'已完成 进展 回执 接续'],
  [/没想起|想不起|记不住|找不到.{0,8}(?:记忆|旧)|回想|联想/,'唤醒 回查 检索 记忆'],
  [/后悔|否掉|以前试|走过弯路|又失败|为什么不用/,'失败 否决 原因 取舍'],
];
const common=new Set('的是 的一 的时 时候 这个 一下 我们 一个 还是 那个 已经 有些 问题 什么 如何 为什 么不 不是 现在 当时 一些 可以 这次 这样 的话 过的 的地 进行 感觉 就是 代码 那句 句话 是那 还有 的代 这个 使用 文件 之前 需要'.split(' '));
export function queryTerms(query) {
  const clean=String(query).normalize('NFKC').slice(0,3000).replace(/4条底线/g,'四条底线');
  const otherCapacity=/(?:磁盘|硬盘|网盘|内存条|存储空间|云盘|停车|房间|行李|仓库容量|disk space)/i.test(clean) && !/上下文|水位|compaction/i.test(clean);
  const expansion=concepts.filter(([r],i)=>(i!==0||!otherCapacity)&&r.test(clean)).map(([,t])=>t).join(' ');
  const anchors=new Set(anchorsOf(clean).slice(0,32));
  const direct=[...new Set([...anchors,...tokenize(clean)])].filter(w=>w.length>1 && w.length<=100 && !common.has(w)).slice(0,64);
  const all=[...new Set([...direct,...tokenize(expansion)])];
  return {direct,anchors,all,expansion,otherCapacity};
}

const layerWeights={principles:1.28,decisions:1.24,goals:1.23,lessons:1.08,ledger:1.04,archive:.76,stash:.63,journal:.72,logs:.56,capsules:.65,sessions:.71,docs:.93,code:.96};
const docMeta=new WeakMap();
export function inspectSegment(d){
  const cached=docMeta.get(d);
  if(cached)return cached;
  const low=d.text.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/,'').replace(/<!--(?:dsh|ledger)-id:.*?-->|^\[(?:dsh|ledger)-fp-link\].*$/gm,'').toLowerCase();
  const own=['decisions','goals','lessons'].includes(d.scope)?path.posix.basename(d.ref).match(/^([delg]\d+)\.md$/i)?.[1].toLowerCase():undefined;
  const refs=[...new Set(low.match(/\b[delg]\d+\b/g)??[])].filter(k=>k!==own);
  const meta={low,own,refs,title:(d.title??'').toLowerCase()};
  if(Object.isFrozen(d))docMeta.set(d,meta);
  return meta;
}

// Only materialize frequencies for query terms, not all tokens of every file.
// This bounds cold-start memory for large libraries. No ordering by directory walk.
export function rankedSegments(docs,query) {
  const terms=queryTerms(query);
  const {direct,anchors,all}=terms;
  if(!all.length)return [];
  const prepared=[],df=new Map();
  const exact=String(query).trim().toLowerCase();
  const cardIds=new Set(direct.filter(w=>/^[delg]\d+$/.test(w)));
  for(const doc of docs){
    const m=inspectSegment(doc),hits=[];
    const directId=cardIds.has(m.own) || doc.ref.toLowerCase()===exact;
    for(const term of all){
      const inTitle=m.title.includes(term);
      const hard=anchors.has(term);
      let count=0,pos=-1;
      while(count<4 && (pos=m.low.indexOf(term,pos+1))>=0){
        if(hard && /^[delg]\d+$/.test(term) && (/[a-z0-9_]/.test(m.low[pos-1]||'')||/[a-z0-9_]/.test(m.low[pos+term.length]||'')))continue;
        count++;
      }
      if(!count&&!inTitle)continue;
      if(!count && inTitle && /^[delg]\d+$/.test(term) && m.own!==term)continue;
      hits.push({term,count,inTitle,hard});df.set(term,(df.get(term)||0)+1);
    }
    if(hits.length||directId)prepared.push({doc,m,hits,directId});
  }
  const scored=[];
  for(const {doc,m,hits,directId} of prepared){
    let score=0;
    const reasons=[];
    for(const {term,count,inTitle,hard} of hits){
      const idf=Math.log(1+(docs.length+.5)/((df.get(term)||0)+.5));
      const tf=count+Number(inTitle)*1.8;
      const norm=2.2*tf/(tf+1.2*(.55+.45*Math.min(2,m.low.length/1800)));
      const weight=(idf*norm+(hard?5:0))*(direct.includes(term)?1:.72);
      reasons.push([term,weight]);score+=weight;
    }
    reasons.sort((a,b)=>b[1]-a[1]);
    score*=layerWeights[doc.scope]??1;
    if(directId)score+=1000+(doc.startOffset?0:1);
    if(exact.length>=3&&m.low.includes(exact))score+=12;
    if(terms.expansion && /压缩|水位/.test(terms.expansion) && /压缩|水位/.test(m.title) && /阈值|内核|提前|抢跑|强压|压缩线|全量线/.test(m.low))score+=10;
    scored.push({doc,score,own:m.own,refs:m.refs,directId,hits:reasons.map(x=>x[0]).slice(0,10)});
  }
  // Incoming citations credit the actual card, never the first file mentioning its number.
  const votes=new Map();
  for(const row of scored)for(const dest of row.refs){
    if(!votes.has(dest))votes.set(dest,new Set());
    votes.get(dest).add(row.doc.ref);
  }
  for(const row of scored)row.score+=Math.min(2,(votes.get(row.own)?.size||0)*.15);
  return scored.sort((a,b)=>b.score-a.score||a.doc.ref.localeCompare(b.doc.ref)||(a.doc.startOffset??0)-(b.doc.startOffset??0));
}

export function segmentExcerpt(row, size=220, wantReason=false){
  const {doc,hits}=row;
  let best='',highest=-1,lineNo=doc.startLine??1,at=lineNo,pos=0;
  for(const line of doc.text.split(/\r\n?|\n/)){
    const low=line.toLowerCase();
    let n=0,found=-1;
    for(let i=0;i<hits.length;i++){
      const p=low.indexOf(hits[i]);
      if(p>=0){n+=1+1/(i+1);if(found<0)found=p;}
    }
    if(/^---|^\[.*fp-link|^(?:dsh|ledger)-fp-front|^>\s*\*\*(?:V5抬头|范围与触发)/.test(line)||!line.trim())n=-2;
    else if(wantReason && /因为|目的|纠正|更正|用户原话|否决|为何|理由|反例|例外|原因|实际|不采用|拍板|为了/.test(line))n+=2.6;
    if(n>highest){highest=n;best=line;at=lineNo;pos=Math.max(0,found);}
    lineNo++;
  }
  const start=Math.max(0,pos-Math.floor(size/3));
  return {line:at,snippet:(start?'…':'')+best.slice(start,start+size).trim()+(best.length>start+size?'…':'')};
}

export function segmentResult(row, reason=false){
  const {doc,score,hits}=row;
  return {ref:doc.ref,scope:doc.scope,title:doc.title,score:Math.round(score*100)/100,hits,...segmentExcerpt(row,reason?320:180,reason),
    ...(doc.version?{version:doc.version,startLine:doc.startLine,endLine:doc.endLine,offset:doc.startOffset??0,redacted:!!doc.redacted}: {})};
}
export function searchDocs(docs, query, opts={}) {
  const topK=Math.max(1,Math.min(20,Math.floor(Number(opts.topK)||6)));
  const sorted=rankedSegments(docs,query);
  const unique=new Map();
  for(const r of sorted)if(!unique.has(r.doc.ref))unique.set(r.doc.ref,r);
  const topScore=Math.round((sorted[0]?.score||0)*100)/100;
  return {rows:[...unique.values()].slice(0,topK).map(x=>segmentResult(x)),total:unique.size,weak:topScore<12,topScore};
}
