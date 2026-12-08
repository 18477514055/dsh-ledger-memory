// Tests only the pure session selector, not React, DOM, rendering or GUI behavior.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const source = fs.readFileSync(new URL('../lib/client.js',import.meta.url),'utf8');
const matched = /function boardCurrentSession\(snapshot\) \{[\s\S]*?\n    \}/.exec(source);
assert.ok(matched,'Pure selector must be discoverable');
const select = vm.runInNewContext('(' + matched[0] + ')');
const snapshot = {byId:{
  background:{id:'background',updatedAt:99999,retainedBy:{agent:1}},
  selected:{id:'selected',updatedAt:1,retainedBy:{mainView:1}},
}};
const before = JSON.stringify(snapshot);
assert.equal(select(snapshot),'selected');
assert.equal(JSON.stringify(snapshot),before);
assert.equal(select({byId:{}}),undefined);
assert.equal(select(undefined),undefined);
assert.equal(select({byId:{a:{id:'a',retainedBy:{mainView:1}},b:{id:'b',retainedBy:{mainView:1}}}}),undefined);
assert.equal(select({byId:{a:{id:'a',retainedBy:{mainView:0}},b:{id:'b',retainedBy:{mainView:2}}}}),'b');
// ★ D396：「没登记」（正常空状态）与「读不到」（真错误）必须是两条路 ——
//   红色汇总只许认 unavailable；未登记走中性分支，底部的失败说明与它互斥。
assert.ok(/rows\.filter\(\(item\) => item\.unavailable\)/.test(source),'顶部红色汇总只认 unavailable');
assert.ok(!/unavailable\s*\|\|\s*[a-zA-Z?.]*unregistered/.test(source),'未登记不得混进红色汇总');
assert.ok(/unregistered \? h\("p", \{ className: "plb-muted" \}/.test(source),'目录列的未登记分支用中性样式（不是 plb-error）');
assert.ok(/const readFailed = [^;]*unregistered/.test(source),'失败说明必须与未登记互斥');
console.log('CLIENT-SELECTOR-COMPLETE checks=10 (pure selector + D396 分流契约; GUI not tested)');
