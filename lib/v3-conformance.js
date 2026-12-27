import fs from "node:fs";
import path from "node:path";

import { isUnderReal, readTextSafe } from "./base.js";
import { verifyManifestMirror } from "./manifest-mirror.js";

export function ignoreStateOf(memoryRoot, gitignoreText) {
  const want = String(memoryRoot ?? "").replace(/\\/g, "/").replace(/\/+$/, "");

  const patternMatches = (rawPat) => {
    const pat = rawPat.replace(/^\//, "").replace(/\/+$/, "");
    if (pat === "") return false;
    if (pat === want) return true;

    if (pat.includes("*")) {
      const re = new RegExp(
        `^${pat.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`
      );
      return re.test(want);
    }

    return want.startsWith(`${pat}/`);
  };

  let ignored = null;
  const hits = [];
  for (const line of String(gitignoreText ?? "").split(/\r?\n/)) {
    const l = line.trim();
    if (l === "" || l.startsWith("#")) continue;
    const negated = l.startsWith("!");
    const body = negated ? l.slice(1) : l;
    if (!patternMatches(body)) continue;
    ignored = !negated;
    hits.push({ line: l, negated, ignored });
  }
  return { ignored, hits, want, lastHit: hits[hits.length - 1] };
}

export function v3ConformanceGaps(info, deps) {
  const reasons = [];
  const fixable = [];
  const projectRoot = info.projectRoot;
  const memoryRoot = info.memoryRoot;
  const manifest = info.manifest;
  const unsafePaths = info.unsafePaths;

  if (typeof memoryRoot === "string" && memoryRoot !== "") {
    const mBaseV3 = deps.memoryBaseOf(info, projectRoot);

    {
      const secAbs = path.resolve(mBaseV3, "SECURITY.md");

      const secOk = isUnderReal(mBaseV3, secAbs).ok === true && fs.existsSync(secAbs);
      if (!secOk) {
        reasons.push(
          `记忆目录 \`${memoryRoot}\` 里**没有安全原则文件 \`SECURITY.md\`**（第 3 代要求之一）`
        );

        fixable.push("写入 `SECURITY.md`（正文由插件内置模板生成，不需要你提供内容）");
      }
    }

    {
      const giAbs = path.join(projectRoot, ".gitignore");
      let giText = "";
      try {
        giText = fs.existsSync(giAbs) ? fs.readFileSync(giAbs, "utf8") : "";
      } catch {
        giText = "";
      }

      const gi = ignoreStateOf(memoryRoot, giText);
      if (gi.ignored !== true) {
        const why =
          gi.hits.length === 0
            ? "没有任何一条规则命中它"
            : `最后一条命中的规则是 \`${gi.lastHit.line}\` —— \`!\` 表示**取消忽略**`;
        reasons.push(
          `\`.gitignore\` **没有覆盖记忆目录 \`${memoryRoot}\`**（第 3 代要求之一 —— 记忆绝不能被误提交）：${why}`
        );
        fixable.push(`往 \`.gitignore\` 追加一条 \`${gi.want}/\`（纯加一行；★ 注意不要写成 \`!${gi.want}/\`）`);
      }
    }

    {
      const mtext = manifest === undefined ? undefined : `${JSON.stringify(manifest, null, 2)}\n`;
      const mv = verifyManifestMirror(projectRoot, manifest, mtext);
      if (mv.state === "missing") {
        reasons.push(`记忆目录里**没有清单镜像 \`.dsh-ledger.json\`**（第 3 代要求之一：两份清单必须同步）`);
        fixable.push("用权威清单重写镜像（插件自动完成，不需要你提供内容）");
      } else if (mv.state === "stale") {
        reasons.push(
          `清单镜像与权威**不同步**（${mv.detail ?? "内容不同"}）—— 有一处改动漏了同步（第 3 代要求之一）`
        );
        fixable.push("用权威清单重写镜像（插件自动完成）");
      } else if (mv.state === "unreadable") {
        reasons.push(`清单镜像**存在但读不出**（权限或编码问题）：${mv.path}`);
        fixable.push("检查该文件权限后重写镜像");
      } else if (mv.state === "unsafe") {

        reasons.push(
          `清单镜像的落点**越界**（${mv.detail ?? "真实路径在项目之外"}）—— 第 3 代要求镜像必须住在记忆目录内`
        );
        fixable.push("把 `memoryRoot` 改回记忆目录内的相对路径（或去掉那个符号链接），然后重写镜像");
      }
    }

  }

  {
    const bad = Array.isArray(unsafePaths) ? unsafePaths : [];
    for (const u of bad.slice(0, 6)) {
      reasons.push(
        `清单字段 \`${u.field}\` 的值 \`${String(u.value)}\` **路径越界**：${u.why ?? "逃出了允许范围"}`
      );
      fixable.push(`把清单里的 \`${u.field}\` 改成记忆目录内的相对路径`);
    }
    if (bad.length > 6) reasons.push(`另有 ${bad.length - 6} 处清单路径越界（未逐条列出）`);
  }
  return { reasons, fixable };
}

export function readManifestDetailed(projectRoot, manifestRel) {
  const file = path.join(projectRoot, manifestRel);
  let fileLstat = false;
  try {
    fs.lstatSync(file);
    fileLstat = true;
  } catch {
    fileLstat = false;
  }
  const raw = readTextSafe(file);

  if (raw === undefined) {
    if (fileLstat) {
      return { ok: false, broken: true, why: "清单文件存在但无法读取（可能为损坏符号链接或权限不足）" };
    }
    return { ok: true, manifest: undefined, broken: false };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { ok: false, broken: true, why: `JSON 解析失败：${String((e && e.message) || e).slice(0, 200)}` };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, broken: true, why: "顶层不是一个对象（清单必须是 JSON 对象）" };
  }

  if (typeof parsed.active !== "string" || parsed.active === "") {
    return { ok: false, broken: true, why: "缺少必填字段 `active`（或它是空串）" };
  }
  return { ok: true, manifest: parsed, broken: false };
}
