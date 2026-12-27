#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHECK_ONLY = process.argv.includes("--check");
const GIT = "git";

function run(args, cwd = ROOT) {
  try {
    return { ok: true, out: execFileSync(GIT, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim() };
  } catch (e) {
    return { ok: false, out: ((e.stderr ?? "") + (e.stdout ?? "")).toString().trim() };
  }
}

const hasGit = fs.existsSync(path.join(ROOT, ".git"));
if (!hasGit) {
  console.log("这个目录不是 git 仓库（或没有 .git）⇒ 无需安装钩子。");
  process.exit(CHECK_ONLY ? 0 : 0);
}

const template = path.join(ROOT, "tools", "pre-push.hook.sh");
const hookAbs = path.join(ROOT, ".git", "hooks", "pre-push");
let problems = 0;

const remotes = run(["remote"]);
const hasPrivate = remotes.ok && remotes.out.split("\n").some((l) => l.trim() === "private");
const pd = run(["config", "--get", "remote.pushDefault"]);
if (!hasPrivate) {
  console.log("= 没有 `private` 远端 ⇒ 跳过 pushDefault（本仓库未启用发布分级）");
} else if (pd.out === "private") {
  console.log("✓ remote.pushDefault = private");
} else if (CHECK_ONLY) {
  console.log(`✗ remote.pushDefault = ${pd.out || "(未设)"}，应为 private`);
  problems++;
} else {
  run(["config", "remote.pushDefault", "private"]);
  console.log("+ 已设置 remote.pushDefault = private");
}

if (!fs.existsSync(template)) {
  console.log(`✗ 钩子模板不存在：${template}`);
  problems++;
} else if (fs.existsSync(hookAbs)) {
  const same = fs.readFileSync(hookAbs, "utf8") === fs.readFileSync(template, "utf8");
  console.log(same ? "✓ .git/hooks/pre-push 与模板一致" : "= .git/hooks/pre-push 存在但内容与模板不同（保留现有，不动它）");
} else if (CHECK_ONLY) {
  console.log("✗ .git/hooks/pre-push 不存在");
  problems++;
} else {
  fs.mkdirSync(path.dirname(hookAbs), { recursive: true });
  fs.copyFileSync(template, hookAbs);
  try { fs.chmodSync(hookAbs, 0o755); } catch {   }
  console.log("+ 已安装 .git/hooks/pre-push");
}

if (CHECK_ONLY) {
  console.log(problems === 0 ? "\n检查结果：都已就绪。" : `\n检查结果：${problems} 项缺失（跑 node tools/install-hooks.mjs 安装）。`);
  process.exit(problems === 0 ? 0 : 1);
}
