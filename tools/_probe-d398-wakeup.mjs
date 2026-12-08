// D398 探针：两件事各验一遍 ——
//   ① **压缩线自己说清"为什么"**（设置快照里那句 rationale + 水位提醒里的双分母/谁先动手）；
//   ② **自动生成产物不进待读榜**，但**必须如实报出折叠了多少**（不许静默消失）。
//
// ★ 判据纪律（本项目栽过的）：不核"源码里那个字符串长什么样"，核**它有没有在做这件事**；
//   但「谁先动手」这类**分支行为**只能靠长前缀锚 + 真跑输出两头夹（D368 的教训）。
// ★ 必须有跑完哨兵 `PROBE-COMPLETE`（D324：崩溃会冒充检出）。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { settingsSnapshotLines, renderAutoGenCollapseLine } from "../lib/part3.js";
import { scanMemorySurface } from "../lib/part6.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let pass = 0;
let fail = 0;
const ok = (label, cond, detail) => {
  if (cond) {
    pass += 1;
    console.log(`  ✅ ${label}${detail === undefined ? "" : `　${detail}`}`);
  } else {
    fail += 1;
    console.log(`  ❌ ${label}${detail === undefined ? "" : `　${detail}`}`);
  }
};

const INFO = {
  projectRoot: ROOT,
  docsDir: "docs",
  handoffDir: "_handoff",
  archiveDir: "_ledger-archive",
  decisionsDir: "decisions",
  lessonsDir: "lessons",
  goalsDir: "goals",
};

// ── 一、设置快照里那句「为什么」 ────────────────────────────────────────────
console.log("=== 一、设置快照：压缩线自带 rationale ===");
{
  const text = settingsSnapshotLines({}).join("\n");
  ok("原来那行「全量压缩线」还在（没被替换掉）", text.includes("**全量压缩线**"));
  ok("★ 新增「这条线为什么是 …」", text.includes("这条线为什么是"), text.match(/这条线为什么是[^\n]{0,12}/)?.[0]);
  ok("★ 写明「刻意贴在…之前的抢跑线」", text.includes("抢跑线"));
  ok("★ 带卡片号（可 ledger_read 核）", text.includes("D240") && text.includes("D380") && text.includes("D383"));
  // ★★★ 反向情形必须一起说 —— 否则这句在 `reachable===false` 的项目里**变成新的错话**（D383 那个分支）。
  ok("★★ 反向情形也在（内核线更低时由内核先压、同样有胶囊）", text.includes("由内核先压") && text.includes("同样有胶囊"));
  ok("★ 给了可判定的动作（先问「是不是故意的」）", text.includes("是不是故意的"));
  // ★★ 反向验证时我真把这一行改坏过一次（变成 `- ★ ** **这条线为什么是`），而上面几条**照样全绿**
  //   —— 因为这批断言只查"含不含"。⇒ 补一条**行首形状**的断言（D365 的同类：匹配太松 = 空守）。
  ok("★★ 行首形状没坏（不是 `** **` 叠在一起）", text.includes("- ★ **这条线为什么是 ") && !text.includes("** **这条线"));
}

// ── 二、水位提醒：双分母 + 「谁先动手」 ────────────────────────────────────
console.log("\n=== 二、水位提醒：两个分母 / 谁先动手（源码长前缀锚）===");
{
  const src = fs.readFileSync(path.join(ROOT, "lib", "index.js"), "utf8");
  ok("① 两个分母都印（含分子/分母）", src.includes("两个分母，别混称"));
  ok("① 明写「面板与本插件那条线用的都是这个」", src.includes("面板与本插件那条线用的都是这个"));
  ok("② 距内核强压线单独给一个百分比", src.includes("距内核强压线"));
  ok("★★ reachable===true 那一支**现在会说话**了（原来一个字都不说）", src.includes("谁先动手"));
  ok("★★ 并且明写「这是故意的，不是余量不足」", src.includes("这是故意的，不是余量不足"));
}

// ── 三、自动生成产物不进榜（真机扫描） ────────────────────────────────────
console.log("\n=== 三、真实项目根：垃圾不进榜 + 真材料仍进 ===");
{
  const stats = { autoGenFiles: 0, autoGenDirs: 0 };
  const files = scanMemorySurface(ROOT, INFO, stats);
  const rels = files.map((f) => f.rel.replace(/\\/g, "/"));
  ok("扫到了文件", files.length > 0, `共 ${files.length} 份（上一次改动前是 300+）`);
  ok("★★ board-validation 日志一份都没进榜", !rels.some((r) => r.includes("board-validation-")), `命中 ${rels.filter((r) => r.includes("board-validation-")).length} 份`);
  ok("★★ `*.stdout.log` / `*.stderr.log` 都没进", !rels.some((r) => /\.(stdout|stderr)\.log$/i.test(r)));
  ok("★ 根目录 `_tmp-*` / `_arch-*` 临时产物没进榜", !rels.some((r) => /(^|\/)_(tmp|arch|recover)-/.test(r)));
  // ★★★ 不过度排除：真材料必须在。这是"折叠"与"删掉"的分界。
  const real = rels.find((r) => r === "docs/报告-记忆注入讨论纪要-20261118.md");
  ok("★★ 真材料仍在榜里（不是过度排除）", real !== undefined, real ?? "没找到 docs/报告-…纪要");
  // 记账必须有数，且**不许写死**
  ok("★ stats 记了折叠的文件数", stats.autoGenFiles > 0, `autoGenFiles=${stats.autoGenFiles}`);
  ok("★ stats 记了折叠的目录数", stats.autoGenDirs > 0, `autoGenDirs=${stats.autoGenDirs}`);
}

// ── 三b、目录级判据：**不能只靠文件名**（手搓夹具，不进生产库） ──────────
console.log("\n=== 三b、目录级判据（夹具：`board-validation-x/说明.md`）===");
{
  // ★ 为什么要这一组：真库里那 170 份恰好都是 `*.stdout.log`，**单靠文件级正则也能挡住**
  //   ⇒ 拿真库做反向验证时「摘掉目录判据」只红一条计数，**核心断言照样绿**（这正是 D324 第 22 条的真身：
  //   「我能破坏它」≠「它是那个洞的唯一守卫」）。⇒ 必须造一个**只有目录判据才挡得住**的样本。
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "d398-"));
  try {
    fs.mkdirSync(path.join(tmp, "docs", "board-validation-abc"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "docs", "board-validation-abc", "说明.md"), "# 一份像材料的东西\n");
    fs.writeFileSync(path.join(tmp, "docs", "真材料.md"), "# 真材料\n");
    const rels = scanMemorySurface(tmp, { projectRoot: tmp, docsDir: "docs" }).map((f) => f.rel.replace(/\\/g, "/"));
    ok("★★ 目录里的 `.md` 也被挡住（只有目录判据挡得住它）", !rels.some((r) => r.includes("board-validation-")), rels.join(" | ") || "（空）");
    ok("★ 同级的真材料 `.md` 仍进榜（没连坐）", rels.includes("docs/真材料.md"), rels.join(" | "));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
console.log("\n=== 四、折叠不许静默（纯函数 + 接线两头夹）===");
{
  // ★ 为什么不直接调 `renderFileAnchorBlock`：它要 `precedenceValue(info,"fileAnchor")`，
  //   而探针进程里 `currentSettings()` 拿不到面板值（默认关）⇒ 整段返回 ""，断言就成**空守**（D366 栽过）。
  //   ⇒ 拆成纯函数直接测（形状对），再用**长前缀锚**验它真的被接在装配点里。
  const s170 = renderAutoGenCollapseLine({ autoGenFiles: 170, autoGenDirs: 6 });
  ok("真数透传：写 170/6 就渲染 170/6（不是写死的文案）", s170.includes("已折叠 170 份临时产物") && s170.includes("6 个整目录"), s170.trim().slice(0, 40));
  ok("★ 说清「它们不是「待读材料」」", s170.includes("不是「待读材料」"));
  ok("★ 给出怎么读（按路径读盘）", s170.includes("按路径读盘"));
  ok("★ 零折叠 ⇒ 空串（注入与旧版逐字一致）", renderAutoGenCollapseLine({ autoGenFiles: 0, autoGenDirs: 0 }) === "");
  ok("★ 没传 stats 也不炸", renderAutoGenCollapseLine(undefined) === "");
  // 接线：装配点必须真的调它（否则纯函数全绿而注入里一个字都没有 —— 假绿）
  const src = fs.readFileSync(path.join(ROOT, "lib", "part3.js"), "utf8");
  ok("★★ 装配点真的调了它", src.includes("renderAutoGenCollapseLine(stats)"));
  // 真机值：把第三节扫出来的 stats 喂进来，数必须 > 0
  const stats = { autoGenFiles: 0, autoGenDirs: 0 };
  scanMemorySurface(ROOT, INFO, stats);
  const real = renderAutoGenCollapseLine(stats);
  ok("★★ 真机扫出来的数喂进去也非空", real !== "" && /已折叠 [1-9]\d* 份临时产物/.test(real), real.trim().slice(0, 44));
}

// ── 五、不传 stats 时行为不变（向后兼容） ──────────────────────────────────
console.log("\n=== 五、不传 stats 也不炸（其它调用方兼容）===");
{
  let threw = null;
  let n = 0;
  try {
    n = scanMemorySurface(ROOT, INFO).length;
  } catch (e) {
    threw = e;
  }
  ok("scanMemorySurface(root, info) 两种参数都跑得通", threw === null, threw === null ? `${n} 份` : String(threw));
}

console.log(`\n===== D398：PASS ${pass} / FAIL ${fail} =====`);
console.log("PROBE-COMPLETE");
process.exit(fail === 0 ? 0 : 1);
