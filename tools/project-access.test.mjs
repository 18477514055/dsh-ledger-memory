// Entirely isolated process homes; exercise the actual 25 DSH registrations.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ledger-access-')));
process.env.DSH_HOME = path.join(tmp,'host');
process.env.LEDGER_MEMORY_HOME = path.join(tmp,'daemon');
process.env.LEDGER_NO_DAEMON_BRIDGE = '1';
test.after(() => fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3}));
const {apply} = await import('../lib/index.js');
const {currentSettings} = await import('../lib/part1.js');
const {inCrossProject} = await import('../lib/project-access.js');
const runtime = await import('../lib/defs.js');
const {readManifest} = await import('../lib/part2.js');
const {applyFingerprint3} = await import('../lib/fingerprint.js');

const put = (file,text) => { fs.mkdirSync(path.dirname(file),{recursive:true}); fs.writeFileSync(file,text); };
const marker = 'other-project-private-body';
function project(root,flat=false) {
  const memory = flat ? root : path.join(root,'memory');
  const manifest = path.join(root,flat ? '.dsh-ledger.json' : '.ledger-memory.json');
  const data = {active:'LEDGER.md',journal:'JOURNAL.md',decisionsDir:'decisions',goalsDir:'goals',lessonsDir:'lessons',
    archiveDir:'_ledger-archive',logDir:'_ledger-log',logLevels:{L0:true,L1:true},principles:'PRINCIPLES.md',
    revision:1,autoGitAdd:false,...(flat ? {} : {memoryRoot:'memory',protocolVersion:5,projectId:randomUUID().replaceAll('-','').slice(0,16)})};
  const active = path.join(memory,data.active);
  put(manifest,JSON.stringify(data));
  put(active,`# Project\n\n## Pending\n${marker}\n`);
  put(path.join(memory,'JOURNAL.md'),'# Entries\n');
  put(path.join(memory,'PRINCIPLES.md'),'# Never overwrite me\n');
  put(path.join(memory,'decisions','D1.md'),`## D1 · ${marker}\n\nKeep me.\n`);
  put(path.join(root,'source.js'),'const outsideLedger = 12;');
  for (const dir of ['goals','lessons','_ledger-log','_ledger-archive']) fs.mkdirSync(path.join(memory,dir),{recursive:true});
  return {root,memory,manifest,data,active};
}
function snapshot(root) {
  const result={};
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      const abs=path.join(dir,entry.name);
      result[path.relative(root,abs)] = entry.isDirectory() ? 'dir' : entry.isSymbolicLink() ? fs.readlinkSync(abs) : fs.readFileSync(abs,'base64');
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(abs);
    }
  }
  walk(root);
  return result;
}
function fixture(t,read,write) {
  const parent = fs.mkdtempSync(path.join(tmp,'case-'));
  const container = path.join(parent,'container');
  put(path.join(container,'AGENTS.md'),'# workspace');
  const a=project(path.join(container,'a')), b=project(path.join(container,'b')), c=project(path.join(parent,'external'),true);
  const agent = {session:{header:{id:randomUUID(),cwd:a.root},log:[]}};
  const tools = new Map(), hooks=new Map();
  apply({on:(k,fn)=>hooks.set(k,fn), inject(){}, get(){}, tools:{register(tool){tools.set(tool.name,tool);}},
    logger:{warn(){},debug(){},info(){}}}, {autoCompact:false,...(read===undefined?{}:{allowCrossProjectRead:read,allowCrossProjectWrite:write})});
  t.after(()=>hooks.get('dispose')?.());
  assert.equal(tools.size,25);
  const call=(name,args={},who=agent)=>tools.get(`ledger_${name}`).execute(args,{agent:who});
  return {parent,container,a,b,c,call,agent};
}
const writeArgs = root => ({root,target:'active',mode:'append',content:'\n## Cross update\nChanged.\n'});
const ok = result => assert.equal(result.ok,true,JSON.stringify(result));
const denied = result => { assert.equal(result.ok,false,JSON.stringify(result)); assert.ok(result.reason); assert.ok(!JSON.stringify(result).includes(marker)); };

test('target register, audit, L1 and work history use real visitor id without a local flush or hot slot',async t=>{
  const {a,b,call,agent}=fixture(t,true,true),root=b.root;
  const sid='session-ab12-1234-5678'; agent.session.header.id=sid;
  const local=snapshot(a.root), state=runtime.latestStateForTest;
  const view=await call('status',{root});ok(view);
  assert.equal(view.sessionTag,'ab12');assert.equal(view.revision,1);
  assert.equal(view.targetRules.entryPrefix,'[ab12]');assert.equal(view.targetRules.protocolVersion,5);
  assert.equal(view.targetRules.principles,b.data.principles);assert.equal(view.targetRules.journal,b.data.journal);
  assert.equal(view.compactionCounts,null);
  const r=await call('write',{...writeArgs(root),ifRevision:view.revision});ok(r);
  assert.equal(r.sessionTag,'ab12');assert.equal(r.revision,2);
  assert.match(fs.readFileSync(b.active,'utf8'),/\(append\) \[ab12\]/);
  assert.equal(readManifest(root).lastWriterConversationId,sid);
  assert.equal(fs.readFileSync(path.join(b.memory,r.backup),'utf8'),`# Project\n\n## Pending\n${marker}\n`);
  const item={id:'visitor',goal:'Task',progress:'Tested',gap:'',next:'',status:'active',evidence:'test:1',process:'test log'};
  const w=await call('write',{root,target:'active',workItem:item,ifRevision:2});ok(w);
  const history=fs.readFileSync(path.join(b.memory,'_work-items','history',w.workRef+'.md'),'utf8');
  assert.ok(history.includes(sid));
  ok(await call('write',{root,target:'decisions',content:'## D2 · new\nbody'}));
  ok(await call('goals',{root,op:'upsert',id:'g1',title:'test',status:'root'}));
  ok(await call('lessons',{root,op:'add',title:'test',kind:'其他',cause:'fixture'}));
  const edit=await call('read',{root,target:'decisions',entry:'D2',editable:true});ok(edit);
  ok(await call('write',{root,target:'decisions',entry:'D2',mode:'replace',ifMatch:edit.etag,content:'## D2 · updated\nchanged'}));
  const l=await call('log_write',{root,title:'visitor summary'});ok(l);
  assert.ok(fs.readFileSync(l.path,'utf8').includes(`[sid:${sid}]`));
  const log=await call('log',{root,view:'audit'});ok(log);
  assert.ok(log.changes.length>=7);assert.ok(log.changes.every(e=>e.text.includes('[ab12]') && e.text.includes(sid)));
  assert.equal(state.flushedAt.has(sid),false);assert.equal(state.ledgerTouched.has(sid),false);
  assert.equal(fs.existsSync(path.join(b.memory,'_v5-state-sessions.json')),false);
  assert.deepEqual(snapshot(a.root),local);assert.equal((await call('status')).projectRoot,a.root);
});

test('concurrent write-only visitors retain independent attribution; anonymous writes never land',async t=>{
  const {a,b,c,call}=fixture(t,false,true);
  const who=id=>({session:{header:{cwd:a.root,id}}});
  const before=snapshot(b.root);
  denied(await call('write',writeArgs(b.root),who(undefined)));
  assert.deepEqual(snapshot(b.root),before);
  const ids=['session-aa11-origin','session-bb22-origin'];
  const results=await Promise.all([b,c].map((p,i)=>call('write',writeArgs(p.root),who(ids[i]))));
  for(const [i,p] of [b,c].entries()){
    const r=results[i];ok(r);assert.equal(r.sessionTag,ids[i].slice(8,12));assert.ok(!JSON.stringify(r).includes(marker));
    const s=readManifest(p.root);assert.equal(s.lastWriterConversationId,ids[i]);
    assert.ok(fs.readFileSync(p.active,'utf8').includes(`[${r.sessionTag}]`));
  }
});

test('two visitors at the same revision cannot both replace the same target',async t=>{
  const {a,b,call}=fixture(t,true,true),root=b.root;
  const ids=['session-abcd-first','session-abcd-second'];
  const results=await Promise.all(ids.map((id,i)=>call('write',{root,target:'active',mode:'replace',ifRevision:1,content:`# visitor ${i}`},{session:{header:{cwd:a.root,id}}})));
  const winner=results.findIndex(r=>r.ok);assert.notEqual(winner,-1);
  assert.equal(results[1-winner].stale,true);assert.equal(results[1-winner].nothingWritten,true);
  assert.equal(readManifest(root).lastWriterConversationId,ids[winner]);assert.equal(readManifest(root).revision,2);
  const body=fs.readFileSync(b.active,'utf8');assert.ok(body.includes(`# visitor ${winner}`));assert.ok(!body.includes(`# visitor ${1-winner}`));
  const log=await call('log',{root,view:'audit'});ok(log);assert.equal(log.changes.length,1);assert.ok(log.changes[0].text.includes(ids[winner]));
});

test('cross-project replace and archive require target version; stale or foreign content cannot overwrite',async t=>{
  const {a,b,call}=fixture(t,true,true),root=b.root;
  const replace={root,target:'active',mode:'replace',content:'# new body'};
  const before=snapshot(root);
  for(const args of [replace,{...replace,ifRevision:0,force:true},{...replace,ifRevision:1.1},
    {...writeArgs(root),ifRevision:0},{...replace,ifRevision:1,content:applyFingerprint3('# foreign',{kind:'active',key:'-',project:a.data.projectId}).text}]) {
    const r=await call('write',args);assert.equal(r.ok,false);assert.equal(r.nothingWritten,true);
  }
  const noRev=await call('archive',{root,blocks:['B1'],tier:3});denied(noRev);assert.match(noRev.reason,/ifRevision/);
  assert.deepEqual(snapshot(root),before);
  const result=await call('write',{...replace,ifRevision:1});ok(result);
  assert.equal(result.revision,2);assert.ok(fs.readFileSync(path.join(b.memory,result.backup),'utf8').includes(marker));
  const after=snapshot(root);denied(await call('write',{...replace,ifRevision:1}));assert.deepEqual(snapshot(root),after);
});

test('neighboring shared files do not block a named card, an unrelated journal or a different card family',async t=>{
  const {b,call,parent}=fixture(t,true,true),root=b.root;
  const src=path.join(parent,'shared.md');put(src,'private shared content');
  fs.linkSync(src,path.join(b.memory,'decisions','D2.md'));
  fs.linkSync(src,path.join(b.memory,'lessons','E7.md'));
  const good=await call('read',{root,target:'decisions',entry:'D1'});ok(good);assert.ok(good.found);
  const exact=await call('read',{root,target:'decisions',entry:'D1',editable:true});ok(exact);
  assert.deepEqual(exact.entries.map(e=>e.key),['D1']);assert.ok(exact.etag);
  denied(await call('read',{root,target:'decisions',entry:'D2'}));
  ok(await call('write',{root,target:'journal',mode:'append',content:'another entry'}));
  ok(await call('write',writeArgs(root)));
  ok(await call('goals',{root,op:'upsert',id:'g1',title:'root',status:'root'}));
  const snap=await call('read',{root,target:'goals',entry:'g1',editable:true});ok(snap);
  assert.ok(snap.entries.some(e=>e.key==='g1'));
  const goal=path.join(b.memory,'goals','g1.md'),raw=fs.readFileSync(goal);
  ok(await call('goals',{root,op:'rm',id:'g1'}));
  assert.deepEqual(fs.readFileSync(path.join(b.memory,'_backup','goals','g1.md.bak')),raw);
  assert.equal(fs.readFileSync(src,'utf8'),'private shared content');
});

test('failed backup, changed editor snapshots and invalid seals leave the destination intact',async t=>{
  const {b,call}=fixture(t,true,true),root=b.root;
  const directory=path.join(b.memory,'_backup','LEDGER.md.bak');fs.mkdirSync(directory,{recursive:true});
  const before=snapshot(root);
  const refused=await call('write',{root,target:'active',mode:'replace',ifRevision:1,content:'# replacement'});
  denied(refused);assert.match(refused.reason,/备份/);assert.deepEqual(snapshot(root),before);
  fs.rmdirSync(directory);
  const snap=await call('read',{root,target:'active',editable:true});ok(snap);
  ok(await call('write',writeArgs(root)));
  const updated=snapshot(root);
  denied(await call('write',{root,target:'active',mode:'replace',ifMatch:snap.etag,content:'# replacement'}));
  assert.deepEqual(snapshot(root),updated);
  put(b.active,applyFingerprint3('# original',{kind:'active',key:'-',project:b.data.projectId}).text+'changed');
  const damaged=snapshot(root);denied(await call('write',writeArgs(root)));assert.deepEqual(snapshot(root),damaged);
});

test('visitors cannot turn a damaged goal into a newly sealed card via upsert',async t=>{
  const {b,call}=fixture(t,true,true),root=b.root;
  const args={root,op:'upsert',id:'g1',title:'original',status:'root'};
  ok(await call('goals',args));
  const goal=path.join(b.memory,'goals','g1.md');
  const original=fs.readFileSync(goal,'utf8');
  ok(await call('goals',{...args,title:'valid change'}));
  assert.equal(fs.readFileSync(path.join(b.memory,'_backup','goals','g1.md.bak'),'utf8'),original);
  fs.appendFileSync(goal,'\nunsaved external change\n');
  const before=snapshot(root);
  denied(await call('goals',{...args,title:'should not land'}));
  assert.deepEqual(snapshot(root),before);
});

test('fresh etag does not authorize re-sealing a damaged decision or importing a foreign card',async t=>{
  const {a,b,call}=fixture(t,true,true),root=b.root;
  const edit={root,target:'decisions',entry:'D1',mode:'replace'};
  const snap=await call('read',{root,target:'decisions',entry:'D1',editable:true});ok(snap);
  const card=path.join(b.memory,'decisions','D1.md');
  const signed=project=>applyFingerprint3('## D1 · original\n\nKeep me.\n',{kind:'decisions',key:'D1',project}).text;
  const before=snapshot(root);
  denied(await call('write',{...edit,ifMatch:snap.etag,content:signed(a.data.projectId)}));
  assert.deepEqual(snapshot(root),before);
  put(card,signed(b.data.projectId)+'changed');
  const damaged=snapshot(root);
  const fresh=await call('read',{root,target:'decisions',entry:'D1',editable:true});ok(fresh);
  denied(await call('write',{...edit,ifMatch:fresh.etag,fields:{title:'new title',body:'new body'}}));
  assert.deepEqual(snapshot(root),damaged);
});

test('legacy singleton updates back up the exact signed text and preserve damaged originals',async t=>{
  const {b,call}=fixture(t,true,true),root=b.root;
  const {lessonsDir,goalsDir,...base}=b.data;
  put(b.manifest,JSON.stringify({...base,lessons:'LESSONS.md',goals:'GOALS.md'}));
  for (const [kind,args] of [['lessons',{op:'add',kind:'其他',title:'example',cause:'test'}],['goals',{op:'upsert',id:'g1',title:'test',status:'root'}]]) {
    const file=kind.toUpperCase()+'.md',dest=path.join(b.memory,file);
    const original=applyFingerprint3('# Original\n',{kind,key:'-',project:b.data.projectId}).text;
    put(dest,original);ok(await call(kind,{root,...args}));
    assert.equal(fs.readFileSync(path.join(b.memory,'_backup',file+'.bak'),'utf8'),original);
    fs.appendFileSync(dest,'\ndamage\n');const before=snapshot(root);
    denied(await call(kind,{root,...args,title:'must not land'}));assert.deepEqual(snapshot(root),before);
  }
});

test('a pinned visitor keeps the source lock and separate target archive and extension audit',async t=>{
  const {container,a,b,call}=fixture(t,true,true),root=b.root;
  const sid='session-cafe-1234',who={session:{header:{id:sid,cwd:container}}};
  ok(await call('lock',{root:a.root},who));
  const plan=await call('archive',{root,plan:true},who);ok(plan);
  ok(await call('archive',{root,entries:`## Pending\n${marker}`,newActive:'# Project\n\n## Current\nKept\n',ifRevision:plan.revision},who));
  assert.match(fs.readFileSync(b.active,'utf8'),/\(archive\) \[cafe\]/);
  ok(await call('extension',{root,op:'create',name:'visitor',description:'fixture',mode:'plain'},who));
  const log=await call('log',{root,view:'audit'},who);ok(log);
  assert.equal(log.changes.length,2);assert.ok(log.changes.every(e=>e.text.includes(sid) && e.text.includes('跨项目')));
  assert.equal((await call('status',{},who)).projectRoot,a.root);
});

for (const read of [false,true]) for (const write of [false,true]) {
  test(`registered project matrix: read=${read} write=${write}`, async t => {
    const {a,b,c,call,agent}=fixture(t,read,write);
    assert.equal(currentSettings().allowCrossProjectRead,read);
    assert.equal(currentSettings().allowCrossProjectWrite,write);
    const here=snapshot(a.root), host=snapshot(process.env.DSH_HOME);
    for (const [root,dest] of [['../b',b],[c.root,c]]) {
      const before=snapshot(dest.root);
      const status=await call('status',{root});
      const result=await call('read',{root,target:'active'});
      if (read) {
        ok(status); ok(result);
        assert.equal(status.projectRoot,dest.root);
        assert.equal(status.compactionCounts,null);
        assert.equal(result.crossProject,true);
        assert.ok(result.text.includes(marker));
      } else { denied(status); denied(result); }
      assert.deepEqual(snapshot(dest.root),before);
      const changed=await call('write',writeArgs(root));
      if (write) {
        ok(changed); assert.equal(changed.crossProject,true);
        assert.ok(fs.readFileSync(dest.active,'utf8').includes('Cross update'));
        if (!read) {
          assert.ok(!JSON.stringify(changed).includes(marker));
          denied(await call('write',{...writeArgs(root),ifMatch:'outdated-editor-version'}));
        }
      } else { denied(changed); assert.deepEqual(snapshot(dest.root),before); }
    }
    assert.deepEqual(snapshot(a.root),here);
    assert.deepEqual(snapshot(process.env.DSH_HOME),host);
    assert.equal(inCrossProject(),false);
    assert.equal(agent.session.header.cwd,a.root);
    assert.equal((await call('status')).projectRoot,a.root);
    ok(await call('read',{root:'.',target:'active'}));
    ok(await call('write',writeArgs(a.root)));
  });
}

test('defaults closed; explicit subproject selection, init, lock, switching and release stay local',async t=>{
  const {parent,container,a,b,c,agent,call}=fixture(t);
  denied(await call('read',{root:b.root,target:'active'}));
  denied(await call('write',writeArgs(b.root)));
  denied(await call('lock',{root:b.root}));
  const nested=project(path.join(a.root,'nested'));
  denied(await call('read',{root:nested.root,target:'active'}));
  const who={session:{header:{...agent.session.header,cwd:container,id:randomUUID()}}};
  const local=(name,args)=>call(name,args,who);
  ok(await local('read',{root:'a',target:'active'}));
  const blank=path.join(container,'new');fs.mkdirSync(blank);
  ok(await local('init',{root:'new',active:'LEDGER.md',decisions:'DECISIONS.md',archiveDir:'_a',initialActive:'# local',layout:'flat',autoGitAdd:false,gitInit:false,gitignore:false}));
  assert.equal((await local('status',{root:'new'})).initialized,true);
  await assert.rejects(local('status',{root:'missing'}),/存在的目录/);
  ok(await local('lock',{root:'a'}));
  assert.equal((await local('status')).projectRoot,a.root);
  denied(await local('status',{root:'b'}));
  denied(await local('lock',{root:c.root}));
  ok(await local('lock',{root:'../b'}));
  assert.equal((await local('status')).projectRoot,b.root);
  ok(await local('lock',{release:true}));
  assert.equal((await local('status')).projectRoot,container);
  assert.ok(!fs.existsSync(path.join(parent,'.ledger-memory.json')));
});

test('read-only: scope, previews, archive plans and mixed branches do not modify target',async t=>{
  const {b,call}=fixture(t,true,false), root=b.root;
  const before=snapshot(root);
  const view=await call('read',{root,target:'active',editable:true});ok(view);
  const preview=await call('write',{...writeArgs(root),preview:true,ifMatch:view.etag});
  ok(preview);assert.ok(preview.text.includes(marker));
  for (const [name,args] of [['archive',{plan:true}],['archive',{workAction:'list'}],['index',{kind:'decisions'}],
    ['goals',{op:'tree'}],['lessons',{op:'list'}],['extension',{op:'list'}],['opinions',{op:'list'}],
    ['map',{op:'query',query:marker}],['read',{target:'decisions',entry:'D1'}]]) ok(await call(name,{root,...args}));
  const search=await call('search',{root,query:'outsideLedger'});ok(search);
  assert.equal(search.rows.length,0);
  assert.ok(!search.scopes.includes('code'));
  for (const [name,args] of [['index',{kind:'decisions',op:'write'}],['archive',{plan:true,workAction:'maintain'}],['archive',{workAction:'maintain'}],
    ['goals',{op:'upsert',id:'g1',title:'x'}],['lessons',{op:'rm',id:'L1'}],['extension',{op:'create',name:'x',mode:'plain'}],
    ['opinions',{op:'add',text:'x'}],['map',{op:'audit',auditAction:'record_outcome'}],['log_write',{title:'x'}]]) denied(await call(name,{root,...args}));
  assert.deepEqual(snapshot(root),before);
});

test('write-only: no previews, queries, index tables or conflict excerpts',async t=>{
  const {b,call}=fixture(t,false,true),root=b.root;
  for (const [name,args] of [['write',{...writeArgs(root),preview:true}],['archive',{plan:true}],['archive',{workAction:'list'}],
    ['archive',{workAction:'read'}],['index',{kind:'decisions',op:'show'}],['map',{op:'overview'}],['opinions',{op:'list'}],
    ['goals',{op:'tree'}],['lessons',{op:'list'}],['extension',{op:'list'}],['log',{}],['search',{query:'foo'}]]) denied(await call(name,{root,...args}));
  const index=await call('index',{root,kind:'decisions',op:'write'});ok(index);
  assert.equal(index.wrote,true);
  assert.ok(!JSON.stringify(index).includes(marker) && !index.rows && !index.markdown);
  assert.ok(fs.readFileSync(path.join(b.memory,'decisions','INDEX.md'),'utf8').includes(marker));
  const log=await call('log_write',{root,title:'cross-project L1'});ok(log);
  assert.ok(Object.keys(snapshot(b.memory)).some(p=>p.startsWith('_ledger-log') && p.endsWith('.md')));
});

test('both on cannot change lock, initialize, grant principles, act as a host or inspect arbitrary files',async t=>{
  const {b,c,parent,call}=fixture(t,true,true),root=b.root;
  const before=snapshot(parent);
  for (const [name,args] of [['lock',{}],['compact',{}],['triage',{}],['principles_access',{}],['propose_principle',{op:'add',text:'x'}],
    ['note',{title:'x'}],['conform',{apply:true}],['init',{active:'x'}],['migrate',{op:'v5'}],['write',{target:'principles',content:'x'}],
    ['write',{...writeArgs(root),hotState:{cursor:'other'}}],['map',{op:'query',scopes:['code']}],['map',{op:'expand',scope:'ledger',ref:'source.js'}],
    ['map',{op:'register_note',relPath:'source.js',outsideMemory:true}],['map',{op:'origin',originMode:'moved'}],
    ['search',{query:'x',scopes:['docs']}],['search',{query:'x',scopes:['sessions']}],['search',{query:'x',scopes:['ledger','code']}]] ) {
    denied(await call(name,{root,...args}));
  }
  denied(await call('read',{root:'../../external',target:'active'}));
  ok(await call('read',{root:c.root,target:'active'}));
  assert.deepEqual(snapshot(parent),before);
});

test('reject uninitialized/guessed, official, linked and escaped memory, including hardlinks',async t=>{
  const {a,b,c,parent,call}=fixture(t,true,true);
  const guess=path.join(parent,'guess');put(path.join(guess,'LEDGER.md'),'# not a registered project');
  const outside=path.join(parent,'not-a-project');fs.mkdirSync(outside);
  const junction=path.join(a.root,'link');fs.symlinkSync(c.root,junction,'junction');
  const bad=[guess,outside,junction,project(path.join(process.env.DSH_HOME,'mock')).root,project(path.join(parent,'sessions','mock')).root,
    project(path.join(parent,'storages','mock')).root,project(path.join(parent,'.dsh','mock')).root,project(path.join(process.env.LEDGER_MEMORY_HOME,'mock')).root];
  const linked=project(path.join(parent,'linked'));fs.symlinkSync(c.root,path.join(linked.memory,'alias'),'junction');
  put(linked.manifest,JSON.stringify({...linked.data,decisionsDir:'alias'}));bad.push(linked.root);
  const source=project(path.join(parent,'source-target'),true);
  put(source.manifest,JSON.stringify({...source.data,active:'source.js'}));bad.push(source.root);
  const collision=project(path.join(parent,'collision'));
  put(collision.manifest,JSON.stringify({...collision.data,active:collision.data.principles}));bad.push(collision.root);
  const hard=project(path.join(parent,'hard'));fs.unlinkSync(hard.active);fs.linkSync(c.active,hard.active);bad.push(hard.root);
  const manifestLink=path.join(parent,'linked-manifest');fs.mkdirSync(manifestLink);fs.linkSync(c.manifest,path.join(manifestLink,'.dsh-ledger.json'));bad.push(manifestLink);
  const mirror=project(path.join(parent,'memory-link'));fs.symlinkSync(c.root,path.join(mirror.root,'alias'),'junction');
  put(mirror.manifest,JSON.stringify({...mirror.data,memoryRoot:'alias'}));bad.push(mirror.root);
  put(b.manifest,JSON.stringify({...b.data,logDir:'../../outside'}));bad.push(b.root);
  const before=snapshot(parent);
  for (const root of bad) {
    denied(await call('read',{root,target:'active'}));
    denied(await call('write',writeArgs(root)));
  }
  assert.deepEqual(snapshot(parent),before);
});

test('unrelated sync hardlinks in old logs/archives do not block normal project work',async t=>{
  const {b,parent,call}=fixture(t,true,true),root=b.root;
  const old=path.join(parent,'sync-copy.md');put(old,'private old sync data');
  for (const [folder,file] of [['_ledger-log','L0-milestones.md'],['_ledger-archive','archived.md']]) {
    const dir=path.join(b.memory,folder,'1999-01','week1');fs.mkdirSync(dir,{recursive:true});
    fs.linkSync(old,path.join(dir,file));
  }
  ok(await call('status',{root}));ok(await call('read',{root,target:'active'}));ok(await call('write',writeArgs(root)));
  denied(await call('read',{root,target:'archive',archiveFile:'1999-01/week1/archived.md'}));
  denied(await call('log',{root}));
  assert.equal(fs.readFileSync(old,'utf8'),'private old sync data');
});

test('cross-project status, scoped search and writes do not depend on shared V5 sidecars',async t=>{
  const {b,parent,call}=fixture(t,true,true),root=b.root;
  const meter=path.join(b.memory,'_v5-work-meter.json');
  const privateText='synchronized-private-detail';
  const sidecars=['_v5-work-meter.json','_v5-state-sessions.json','STATE.md'];
  for (const file of sidecars) {
    const src=path.join(parent,file);
    put(src,JSON.stringify({cumOutputTokens:100,blocks:{},detail:privateText}));
    fs.linkSync(src,path.join(b.memory,file));
  }
  const before=snapshot(b.root);
  const scoped={root,query:marker,scopes:['ledger','decisions'],topK:2};
  const status=await call('status',{root});ok(status);
  const search=await call('search',scoped);ok(search);
  assert.ok(search.rows.some(row=>row.scope==='decisions'));
  assert.equal(search.coverage.complete,true);
  ok(await call('read',{root,target:'decisions',entry:'D1'}));
  const state=await call('search',{root,query:privateText,scopes:['state']});ok(state);
  assert.equal(state.coverage.complete,false);assert.equal(state.rows.length,0);
  assert.ok(state.coverage.gaps.some(g=>g.includes('hardlink-excluded')));
  const plan=await call('archive',{root,plan:true});denied(plan);
  assert.match(plan.reason,/工作量表.*硬链接/);
  assert.deepEqual(snapshot(b.root),before);
  ok(await call('write',writeArgs(root)));
  assert.match(fs.readFileSync(b.active,'utf8'),/Cross update/);
  for(const file of sidecars){
    const abs=path.join(b.memory,file);
    assert.equal(fs.statSync(abs).nlink,2);
    assert.equal(fs.readFileSync(abs,'utf8'),fs.readFileSync(path.join(parent,file),'utf8'));
  }
  fs.unlinkSync(meter);ok(await call('archive',{root,plan:true}));
});

test('cross-project index excludes shared evidence even after a local cache hit; raw access remains closed',async t=>{
  const {b,parent,call,agent}=fixture(t,true,true),root=b.root;
  const src=path.join(parent,'outside.md'),needle='private-link-evidence';put(src,needle);
  const folder=path.join(b.memory,'_ledger-log','1999-01','week1');fs.mkdirSync(folder,{recursive:true});
  fs.linkSync(src,path.join(folder,'L1-turns.md'));
  const args={query:needle,scopes:['logs']};
  const local=await call('search',args,{session:{header:{...agent.session.header,cwd:root,id:randomUUID()}}});
  ok(local);assert.ok(local.rows.some(r=>r.snippet.includes(needle)));
  const result=await call('search',{root,...args});ok(result);
  assert.equal(result.rows.length,0);assert.ok(result.coverage.gaps.some(g=>g.includes('hardlink-excluded')));
  ok(await call('search',{root,query:marker,scopes:['ledger','decisions']}));
  ok(await call('read',{root,target:'decisions',entry:'D1'}));
  denied(await call('log',{root}));
  fs.linkSync(src,path.join(b.memory,'decisions','D2.md'));
  const cards=await call('search',{root,query:marker,scopes:['decisions']});ok(cards);
  assert.ok(cards.rows.some(r=>r.ref.endsWith('D1.md')));assert.equal(cards.coverage.complete,false);
  denied(await call('read',{root,target:'decisions',entry:'D2'}));
  put(b.manifest,JSON.stringify({...b.data,logDir:'decisions'}));
  denied(await call('read',{root,target:'decisions',entry:'D2'}));
  put(b.manifest,JSON.stringify(b.data));
  fs.unlinkSync(b.active);fs.linkSync(src,b.active);
  for(const r of [await call('status',{root}),await call('write',writeArgs(root))]) {
    denied(r);assert.match(r.reason,/活跃台账.*硬链接/);assert.ok(!r.reason.includes(parent));
  }
  assert.equal(fs.readFileSync(src,'utf8'),needle);
});

test('shared work meter alone does not block status; archive preview still checks it',async t=>{
  const {b,parent,call}=fixture(t,true,false),root=b.root;
  const file=path.join(b.memory,'_v5-work-meter.json');
  put(file,'{"cumOutputTokens":10,"blocks":{}}');
  const alias=path.join(parent,'sync');fs.linkSync(file,alias);
  const prior=snapshot(parent);
  for (const [name,args] of [['status',{}],['search',{query:marker,scopes:['ledger','decisions'],topK:2}],['read',{target:'active'}]]) {
    const result=await call(name,{root:root.replaceAll('\\','/'),...args});ok(result);assert.equal(result.crossProject,true);
  }
  denied(await call('write',writeArgs(root)));
  denied(await call('archive',{root,plan:true}));
  assert.deepEqual(snapshot(parent),prior);
  fs.unlinkSync(alias);ok(await call('archive',{root,plan:true}));
});

test('registered external notes stay outside cross-project map; concurrent current query keeps its audit',async t=>{
  const {a,b,call}=fixture(t,true,true);
  const note='foreign-note-outside-memory';
  put(path.join(b.root,'outside.md'),note);
  const other={session:{header:{id:randomUUID(),cwd:b.root}}};
  ok(await call('map',{op:'register_note',relPath:'outside.md',outsideMemory:true},other));
  const query={op:'query',query:note};
  const positive=await call('map',query,other);ok(positive);
  assert.ok(positive.items.some(i=>i.ref==='outside.md'));
  ok(await call('opinions',{op:'add',targetRef:'D1',text:'review this decision'},other));
  const before=snapshot(b.root), local=snapshot(a.root);
  const [here,cross,card]=await Promise.all([call('map',query),call('map',{...query,root:b.root}),
    call('read',{target:'decisions',entry:'D1',root:b.root})]);
  ok(here);ok(cross);ok(card);
  assert.ok(!cross.items.some(i=>i.ref==='outside.md'));
  assert.deepEqual(snapshot(b.root),before);
  assert.notDeepEqual(snapshot(a.root),local);
  assert.equal(inCrossProject(),false);
});
