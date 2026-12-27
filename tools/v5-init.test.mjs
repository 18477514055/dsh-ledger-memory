import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'init-v5-'));
process.once('exit', () => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
process.env.DSH_HOME = path.join(home, 'dsh');
process.env.LEDGER_MEMORY_HOME = path.join(home, 'core');
process.env.LEDGER_NO_DAEMON_BRIDGE = '1';
const { apply } = await import('../lib/index.js');
const { inspect, readManifest } = await import('../lib/part2.js');
const { parseV5Header, scanV5LegacyBacklog } = await import('../lib/v5-protocol.js');
const { verifySeal, readFingerprint3 } = await import('../lib/fingerprint.js');
const { offerV5UpgradeChoice } = await import('../lib/v5-card-ui.js');
const neutral = '.ledger-memory.json', legacy = '.dsh-ledger.json';
const defaults = { active: 'LEDGER.md', decisions: 'DECISIONS.md', archiveDir: '_archive', autoGitAdd: false };
const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(home, 'project-'));
  const tools = new Map(), dispose = [], id = randomUUID();
  const agent = { session: { id, header: { id, cwd }, log: [] } };
  const ctx = { tools: { register: tool => tools.set(tool.name, tool) }, get() {}, inject() {},
    on(name, fn) { if (name === 'dispose') dispose.push(fn); }, logger: { warn: console.warn } };
  apply(ctx, { diagFile: false });
  t.after(async () => { for (const fn of dispose) await fn(); });
  const call = async (name, args) => {
    const r = await tools.get('ledger_' + name).execute(args, { agent });
    assert.equal(r.ok, true, JSON.stringify(r).slice(0, 400));
    return r;
  };
  function prompts() {
    const ids = [];
    offerV5UpgradeChoice({ get: () => ({ ask: async q => { ids.push(q.questions[0].id); return {}; } }) },
      { autoOfferPending: new Map() }, agent, inspect(cwd), {});
    return ids;
  }
  const mf = () => readManifest(cwd);
  const base = () => path.join(cwd, mf().memoryRoot || '');
  function checkCard(dir, key) {
    const raw = read(base(), dir, key + '.md');
    assert.equal(readFingerprint3(raw).id?.project, mf().projectId, key);
    assert.equal(verifySeal(raw).ok, true, key);
    const header = parseV5Header(raw);
    assert.equal(header.isV5, true, key);
    assert.equal(raw.match(/\*\*V5抬头\*\*/g)?.length, 1);
    return header;
  }
  return { cwd, call, init: opts => call('init', { ...defaults, ...opts }), prompts, mf, base, checkCard };
}

test('默认新建 → 首批普通卡 → 新会话升级询问', async t => {
  const { init, mf, call, prompts, base, cwd, checkCard } = fixture(t);
  const r = await init();
  const before = prompts();
  assert.match(read(base(), 'STATE.md'), /V5（已读 0 卡，待补 V5 抬头 0 张/);
  assert.equal(fs.existsSync(path.join(base(), '_v5-upgrade-progress.json')), false);
  await call('write', { target: 'decisions', content: '## D1 · 第一条\n原始正文' });
  await call('goals', { op: 'upsert', id: 'g1', parent: '-', status: 'root', title: '第一项' });
  await call('lessons', { op: 'add', type: '经验', kind: '入口', title: '第一例', source: 'fixture:1' });
  const errors = [], backlog = scanV5LegacyBacklog(base(), inspect(cwd), errors).map(x => x.key);
  const snapshot = { protocol: mf().protocolVersion, before, after: prompts(), backlog, errors };
  console.log(JSON.stringify(snapshot));
  assert.deepEqual(snapshot, { protocol: 5, before: [], after: [], backlog: [], errors: [] });
  assert.equal(r.protocol.currentGeneration, 5);
  assert.equal(r.protocol.builtGeneration, 5);
  assert.equal(r.protocol.layoutGeneration, 3);
  assert.equal(r.manifestPath, path.join(cwd, neutral));
  assert.equal(r.manifestMirror.path, path.join(base(), neutral));
  assert.match(read(cwd, '.gitignore'), /\.ledger-memory\.json/m);
  assert.equal(checkCard('decisions','D1').confidence, 'unverified');
  checkCard('lessons','E1'); checkCard('goals','g1');
  await call('goals', { op: 'upsert', id: 'g2', parent: 'g1', title: '第二项' });
  await call('goals', { op: 'status', id: 'g2', status: 'done' });
  assert.equal(checkCard('goals','g2').status, 'done');
  const status = await call('status', {});
  assert.equal(status.protocolCurrent, 5); assert.equal(status.layoutVersion, 3);
  const prior = mf(); await init();
  assert.equal(mf().projectId, prior.projectId); assert.equal(mf().revision, prior.revision + 1);
  assert.equal(read(cwd, neutral), read(base(), neutral));
  for (const dir of [cwd, base()]) assert.equal(fs.existsSync(path.join(dir, legacy)), false);
});

test('指定子目录、三类初始内容及编辑不丢抬头', async t => {
  const { init, checkCard, prompts, call } = fixture(t);
  await init({ layout:'v3', memoryRoot:'my-mem', goalsDir:'targets', initialDecisions:'## D1 · 测试\n正文',
    initialLessons:'## 经验 E1 · 入口\n- 标题: 入口\n- 出处: fixture:1', initialGoals:'## 目标 g1 · done\n- parent: -\n- title: 结束' });
  assert.deepEqual(prompts(), []);
  checkCard('decisions','D1'); checkCard('lessons','E1');
  assert.equal(checkCard('targets','g1').status, 'done');
  await call('write', { target:'decisions', content:'## D2 · 编辑\n原文', v5:{status:'blocked',summary:'保留'} });
  const { etag } = await call('read', {target:'decisions',entry:'D2',editable:true});
  const args = {target:'decisions',entry:'D2',ifMatch:etag,mode:'replace',content:'## D2 · 编辑\n新正文'};
  assert.match((await call('write',{...args,preview:true})).text,/V5抬头/);
  await call('write',args);
  assert.equal(checkCard('decisions','D2').status,'blocked');
  assert.equal(checkCard('decisions','D2').summary,'保留');
});

test('存量 V3 重跑不升级，真实历史卡仍询问', async t => {
  const { cwd, init, mf, prompts } = fixture(t);
  const old = { ...defaults, version:1, protocolVersion:3, memoryRoot:'mem', decisionsDir:'decisions', lessonsDir:'lessons', goalsDir:'goals', logDir:'log' };
  fs.writeFileSync(path.join(cwd,legacy),JSON.stringify(old));
  for (const d of ['decisions','lessons','goals','log']) fs.mkdirSync(path.join(cwd,'mem',d),{recursive:true});
  const file = path.join(cwd,'mem','decisions','D1.md');
  fs.writeFileSync(file,'## D1 · 旧卡\n原文');
  await init(); assert.equal(mf().protocolVersion,3); assert.equal(read(file),'## D1 · 旧卡\n原文');
  assert.deepEqual(prompts(),['ledger-v5-upgrade']);
});

test('显式扁平布局和已有高版本都不被改为 V5', async t => {
  const flat = fixture(t);
  await flat.init({layout:'flat'});
  assert.equal(flat.mf().protocolVersion,1);
  assert.equal(flat.base(),flat.cwd);
  await flat.init();
  assert.equal(flat.mf().protocolVersion,1);
  const future = fixture(t);
  fs.writeFileSync(path.join(future.cwd,neutral),JSON.stringify({...defaults,version:1,protocolVersion:6,memoryRoot:'memory',futureFlag:true}));
  await future.init();
  assert.equal(future.mf().protocolVersion,6);
  assert.equal(future.mf().futureFlag,true);
  assert.equal(read(future.cwd,neutral),read(future.base(),neutral));
  assert.equal(fs.existsSync(path.join(future.cwd,legacy)),false);
});

test('两种损坏清单、旧卡、孤立镜像与未登记旧台账均保留原件', async t => {
  for (const rel of [legacy,neutral,'mem/decisions/D1.md','mem/'+neutral,'mem/'+legacy,'LEDGER.md']) {
    const { cwd, init } = fixture(t);
    const file = path.join(cwd,rel);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,'{unfinished');
    await assert.rejects(init({memoryRoot:'mem'}), rel === neutral || rel === legacy ? /拒绝覆盖.*无法解析/ : /未找到根清单/);
    assert.equal(read(file),'{unfinished');
    assert.deepEqual(fs.readdirSync(cwd),[rel.split('/')[0]]);
  }
});

test('状态文件占位、重复卡号在初次写盘前拒绝', async t => {
  const { cwd, init } = fixture(t);
  for (const active of ['STATE.md','_v5-state-sessions.json','_v5-work-meter.json','_v5-upgrade-progress.json',neutral,legacy]) {
    await assert.rejects(init({active}), /冲突/);
  }
  await assert.rejects(init({initialDecisions:'## D1 · 甲\n## D1 · 乙'}), /重复/);
  assert.deepEqual(fs.readdirSync(cwd),[]);
});
