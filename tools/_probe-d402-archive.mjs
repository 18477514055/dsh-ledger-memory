/**
 * D402 探针：看板「归档」标签（只读浏览）。
 *
 * ★ 守的三件事：
 *   ① 真能列出来（按期间分组、新的在前、只收文本后缀）；
 *   ② 真能读（内容逐字、只读、带 etag）；
 *   ③ **越界一律拒** —— 这条最重要：`entry` 来自浏览器，是不可信输入。
 *
 * ★ 夹具用**临时项目根**（最小清单 + 手搓归档树），绝不动生产项目。
 *   ★ 本机纪律：夹具没走通 ≠ 被测对象有问题（先确认夹具本身建立成功）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { boardArchiveInventory, boardArchiveRead } from "../lib/board-model.js";

let pass = 0;
let fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass += 1; console.log(`  PASS  ${name}`); }
  else { fail += 1; console.log(`  FAIL  ${name}  ${detail === undefined ? "" : String(detail).slice(0, 220)}`); }
};
const eq = (name, got, want) => ok(name, got === want, `got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);

console.log("── D402 归档浏览 ──────────────────────────────────────");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "d402-"));
try {
  // ① 最小项目根（flat 布局：没有 memoryRoot ⇒ 归档就住在根下的 _ledger-archive）
  fs.writeFileSync(path.join(root, ".dsh-ledger.json"), JSON.stringify({ active: "LEDGER.md" }, null, 2), "utf8");
  fs.writeFileSync(path.join(root, "LEDGER.md"), "# 台账\n\n## 一、测试\n\n- 一行\n", "utf8");
  const arch = path.join(root, "_ledger-archive");
  const w3 = path.join(arch, "2026-11", "week3");
  const w2 = path.join(arch, "2026-10", "week4");
  fs.mkdirSync(w3, { recursive: true });
  fs.mkdirSync(w2, { recursive: true });
  const A = "2026-11-18-2130-旧条目A.md";
  const B = "2026-11-20-0900-旧条目B.md";
  fs.writeFileSync(path.join(w3, A), "# 旧条目 A\n\n正文 A\n", "utf8");
  fs.writeFileSync(path.join(w3, B), "# 旧条目 B\n\n正文 B\n", "utf8");
  fs.writeFileSync(path.join(w2, "2026-10-23-0019-更早.md"), "# 更早\n\n正文 C\n", "utf8");
  // 不该被列出来的：非文本后缀、符号目录里的东西、更上一层的同名文件
  fs.writeFileSync(path.join(w3, "evil.html"), "<script>x</script>", "utf8");
  fs.writeFileSync(path.join(arch, "在期间目录之外.md"), "# 越位\n", "utf8");
  // ★ 反向验证抓出来的**夹具太弱**：原来只有上面两份散件，而它们被"必须先是目录"挡住 ⇒
  //   `weekN` 正则摘掉也照样全绿（那条判据在旧夹具上没有区分力）。
  //   ⇒ 补两个**形状正确但名字不合法**的目录，让两级正则各自都有一个只有它挡得住的样本。
  fs.mkdirSync(path.join(arch, "2026-11", "tmpdir"), { recursive: true });
  fs.writeFileSync(path.join(arch, "2026-11", "tmpdir", "x.md"), "# 不是 weekN 目录\n", "utf8");
  fs.mkdirSync(path.join(arch, "2025-x", "week1"), { recursive: true });
  fs.writeFileSync(path.join(arch, "2025-x", "week1", "y.md"), "# 不是 YYYY-MM 目录\n", "utf8");

  // ── 夹具自检（夹具没建好，后面全绿也是假绿）
  ok("F0 夹具真建好了（3 份合法归档件 + 1 份 html + 1 份越位）",
    fs.existsSync(path.join(w3, A)) && fs.existsSync(path.join(w3, "evil.html")) && fs.existsSync(path.join(arch, "在期间目录之外.md")));

  // ── ① 清单
  const inv = boardArchiveInventory(root);
  const row = inv.rows?.[0];
  eq("1a 清单只有一行，且 kind = archive", row?.kind, "archive");
  eq("1b 只收文本后缀：html 被排除（3 份合法）", row?.count, 3);
  eq("1c 期间目录之外的散件不列（它不在 YYYY-MM/weekN 里）",
    row?.items?.some((it) => it.key.includes("在期间目录之外")), false);
  eq("1d 新的在前（第 1 份是 week3 的 B）", row?.items?.[0]?.key, `2026-11/week3/${B}`);
  eq("1e 第三份落到更早的那个期间", row?.items?.[2]?.key, "2026-10/week4/2026-10-23-0019-更早.md");
  ok("1f 每项带 bytes（标题不读正文）", Number.isFinite(row?.items?.[0]?.bytes) && row.items[0].bytes > 0);
  eq("1g 月份下一级不是 `weekN` 的目录不列（只有 week 正则挡得住）",
    row?.items?.some((it) => String(it.key).includes("tmpdir")), false);
  eq("1h 不是 `YYYY-MM` 的目录整棵不列（只有月份正则挡得住）",
    row?.items?.some((it) => String(it.key).includes("2025-x")), false);

  // ── ② 读一份
  const r1 = boardArchiveRead(root, `2026-11/week3/${A}`);
  eq("2a 读成功", r1.ok, true);
  ok("2b 内容逐字相同", r1.text === fs.readFileSync(path.join(w3, A), "utf8"), r1.text);
  eq("2c **只读**（writable = false）", r1.writable, false);
  eq("2d etag 是正文的 sha256", r1.etag, createHash("sha256").update(r1.text).digest("hex"));
  ok("2e 给了明确的只读理由", /只读/.test(r1.reason || ""), r1.reason);

  // ── ③ 总览（entry 为空）
  const ov = boardArchiveRead(root, "");
  eq("3a 总览可读", ov.ok, true);
  ok("3b 总览按期间分组", /2026-11\/week3/.test(ov.text) && /2026-10\/week4/.test(ov.text), ov.text.slice(0, 200));
  ok("3c 总览如实说搜索不含归档正文，并指向 ledger_search", /ledger_search/.test(ov.text));
  eq("3d 总览不带 etag（它不是可写文档）", ov.etag, null);

  // ── ④ 越界（最关键）
  const bad = (entry, wantStatus) => {
    const r = boardArchiveRead(root, entry);
    return r.ok === false && r.status === wantStatus;
  };
  ok("4a 拒绝 `..` 逃逸", bad("../../etc/passwd.md", 400), JSON.stringify(boardArchiveRead(root, "../../etc/passwd.md")).slice(0, 160));
  ok("4b 拒绝路径中间的 `..`", bad("2026-11/week3/../../../x.md", 400));
  ok("4c 拒绝盘符绝对路径", bad("C:/Windows/x.md", 400));
  ok("4d 拒绝开头斜杠", bad("/etc/x.md", 400));
  ok("4e 拒绝空段（`a//b.md`）", bad("2026-11//x.md", 400));
  ok("4f 拒绝非文本后缀（.html）", bad("2026-11/week3/evil.html", 400));
  ok("4g 不存在的合规文件 ⇒ 404（不是 500）", bad("2026-11/week3/没有这个.md", 404));
  ok("4h 空 entry 返回总览而不是报错（客户端首屏依赖它）", boardArchiveRead(root, "  ").ok === true);

  // ── ⑤ 接线（纯函数绿 ≠ 面板上真有这个标签）
  // ★ 又一次踩了同一个坑（D401 记录在案）：直接切 `import.meta.url` 拿到的是**百分号编码**路径。
  const here = path.dirname(fileURLToPath(import.meta.url));
  const httpSrc = fs.readFileSync(path.join(here, "..", "lib", "board-http.js"), "utf8");
  const cliSrc = fs.readFileSync(path.join(here, "..", "lib", "client.js"), "utf8");
  ok("5a `/board.json` 里真有 archive 分支", /kind === "archive"/.test(httpSrc));
  ok("5b 写口子被明确拒绝（POST + kind=archive ⇒ 403）", /args\.kind === "archive"[\s\S]{0,120}403/.test(httpSrc));
  ok("5c 客户端标签栏里有「归档」", /\["archive", "归档"\]/.test(cliSrc));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n合计：PASS ${pass} · FAIL ${fail}`);
console.log(fail === 0 ? "PROBE-COMPLETE 全绿" : "PROBE-COMPLETE 有红");
process.exit(fail === 0 ? 0 : 1);
