// 按 JS 字符串的 UTF-16 半开区间计数；不切开合法代理对。
import { randomUUID } from "node:crypto";
import { MAX_READ_CHARS } from "./defs.js";
import { numOf } from "./part1.js";
import { projectRootOf, readManifest } from "./part2.js";

function splitsPair(text, at) {
  return at > 0 && /[\uD800-\uDBFF]/.test(text[at - 1]) && /[\uDC00-\uDFFF]/.test(text[at]);
}

export function validOffset(text, at) {
  return Number.isSafeInteger(at) && at >= 0 && at < text.length && !splitsPair(text, at);
}

export function pageEnd(text, start, size) {
  const end = Math.min(text.length, start + size);
  return splitsPair(text, end) ? end - 1 : end;
}

// 已用量来自官方 meter；没有用量时不凭模型标称窗口扩张显式回读。
// 不调整压缩线，扣除输出预留和消息信封，剩余按每 token 一个 UTF-16 单元保守估算。
export function availableChars(agent, pressure, injection = false) {
  try {
    const session = agent?.session;
    const rc = pressure ?? session?.requestContext?.();
    const win = rc?.window ?? rc?.contextWindow;
    if (!Number.isFinite(win) || win <= 0) return undefined;
    const total = rc.total ?? rc.totalTokens;
    if (!injection && !Number.isFinite(total)) return undefined;
    const header = pressure ? undefined : session?.requestHeader?.();
    const output = rc.maxTokens ?? header?.config?.maxTokens ?? header?.adapterDefaults?.maxTokens;
    const free = win - (Number.isFinite(total) ? Math.max(0, total) : 0) - (Number.isFinite(output) ? Math.max(0, output) : 0);
    return Math.max(0, Math.floor(free - Math.min(256, Math.max(0, free / 10))));
  } catch {
    return undefined;
  }
}

// 临时恢复原件仅存于本次进程的同一会话，不注册磁盘路径，不接受调用者指定的根。
const snapshots = new WeakMap();
const ttl = 30 * 60 * 1000;
const recoveryIdentity = m => JSON.stringify([m?.projectId, m?.memoryRoot, m?.active]);

function remember(agent, info, text) {
  const session = agent?.session;
  const root = projectRootOf(agent);
  if (!session || !root || root !== info?.projectRoot) return undefined;
  const project = recoveryIdentity(info.manifest);
  const entries = snapshots.get(session) ?? new Map();
  const now = Date.now();
  for (const [id, rec] of entries) {
    if (rec.expires <= now || rec.root !== root || rec.sid !== session.header?.id || rec.project !== project) entries.delete(id);
    else if (rec.text === text) return id;
  }
  if (entries.size >= 3) entries.delete(entries.keys().next().value);
  const id = randomUUID();
  entries.set(id, { text, root, project, sid: session.header?.id, expires: now + ttl });
  // WeakMap 处理已销毁会话；仍活跃但长时间无新注入时也要真正释放旧正文。
  setTimeout(() => entries.delete(id), ttl).unref();
  snapshots.set(session, entries);
  return id;
}

export function readRecoveryPage(agent, { recoveryId, offset = 0 }, maxChars) {
  const rec = snapshots.get(agent?.session)?.get(recoveryId);
  if (!rec || rec.expires <= Date.now() || rec.sid !== agent.session.header?.id || rec.root !== projectRootOf(agent) ||
      rec.project !== recoveryIdentity(readManifest(rec.root))) {
    return { ok: false, reason: '恢复快照已过期、被淘汰或不属于当前会话和项目；请用 ledger_read({target:"active"}) 复核现版，不能据此推断旧版。' };
  }
  if (!validOffset(rec.text, offset)) return { ok: false, reason: "恢复快照 offset 越界或拆开代理对" };
  const end = pageEnd(rec.text, offset, maxChars);
  if (!(end > offset)) return { ok: false, reason: "本页预算不足，请增加 maxChars 或先腾出上下文" };
  const totalChars = rec.text.length;
  return {
    ok: true, source: "injection-snapshot", recoveryId, start: offset, end, totalChars,
    text: rec.text.slice(offset, end), truncated: end < totalChars,
    ...(end < totalChars ? { next: { recoveryId, offset: end } } : {}),
  };
}

export function splitInjectionNotes(text, info, agent, pressure) {
  if (!text) return [];
  const limit = Math.max(2, Math.floor(numOf("maxReadChars", MAX_READ_CHARS)));
  const budget = availableChars(agent, pressure, true);
  if (budget !== undefined && text.length > budget) text = recoverWithin(text, info, agent, budget);
  return splitNotes(text, limit);
}

// 不对段落 trim / 重组，完整请求可直接 join("") 还原。优先标题、空行、整行，
// 常规页只在保留结构（或放下整个末段）时借用一次 20%，不改变设置，也不逐页复利。
function splitNotes(text, limit) {
  const notes = [];
  const ceiling = Math.floor(limit * 1.2);
  for (let start = 0; start < text.length;) {
    let end = text.length;
    if (end - start > ceiling) {
      const portion = text.slice(start, start + ceiling + 10);
      let boundary;
      for (const re of [/\n(?=#{1,6}[ \t]|<<<[A-Z]|---\r?\n)/g, /\n\r?\n/g, /\n/g]) {
        for (const m of portion.matchAll(re)) {
          const pos = m.index + m[0].length;
          if (pos < limit / 2 || pos > ceiling) continue;
          if (pos > limit && boundary) break;
          boundary = pos;
          if (pos > limit) break;
        }
        if (boundary) break;
      }
      end = boundary ? start + boundary : pageEnd(text, start, limit);
      if (text[end - 1] === "\r" && text[end] === "\n" && end > start + 1) end--;
    }
    notes.push(text.slice(start, end));
    start = end;
  }
  return notes;
}

// 先在完整文本上建坐标。类别间先各保一段，再填余量；防止一行巨大的游标、
// 一篇旧回执或一整份原则把本轮未完事项全挤掉。正文内只把标题作为线索，不执行指令。
function directory(text) {
  const infoWrapped = /^<<<LEDGER(?:-BLOCKS)?\r?$/m.test(text);
  const groups = new Map();
  let section = "其他", block = "", heading = "";
  for (const m of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const line = m[0], title = /^#{1,6}\s/.test(line);
    if (/^<<<LEDGER/.test(line)) block = "台账";
    if (/^<<<PRINCIPLES/.test(line)) block = "原则";
    if (/^(?:LEDGER(?:-BLOCKS)?|PRINCIPLES)>>>/.test(line)) {
      block = ""; section = "其他"; heading = "";
    }
    if (title) {
      heading = /约束|禁令|底线|长期规则|constraints?/i.test(line) ? "约束"
        : /未完|待办|下一步|待合并|进行中|受阻|TODO/i.test(line) ? "未完" : "";
      if (!block) {
        section = /根本原则/.test(line) ? "原则" : /目标树|项目目标/.test(line) ? "目标" : /分流单/.test(line) ? "保留"
          : /用户原话|高保真胶囊/.test(line) ? "要求" : /最近的工作|失败与报错/.test(line) ? "回执"
          : /此刻状态|热现场/.test(line) ? "状态" : /记忆面|记忆地图|被压掉/.test(line) ? "目录" : "其他";
      }
    }
    const blank = !line.trim();
    // 超长单行也分小片，行末的限制、动作、回执要有独立入选机会。
    for (let i = 0; i < line.length;) {
      const end = pageEnd(line, i, 384), snippet = line.slice(i, end);
      let kind = block || section;
      if (block === "台账" || !block && section === "其他" && (heading || !infoWrapped)) {
        if (/临时约束|长期约束|必须|严禁|禁止|不得|不可|未获准|约束|constraint|must not/i.test(snippet)) kind = "约束";
        else if (/用户要求|本轮要求|当前任务|本轮用户/.test(snippet)) kind = "要求";
        else if (/未完|待办|下一步|待合并|进行中|阻塞|受阻|TODO|blocked|in_progress|\[ \]/i.test(snippet)) kind = "未完";
        else if (/回执|已做|已验证|验证通过|成功|失败|已执行|PASS|FAIL/i.test(snippet)) kind = "回执";
        else if (/根本目标|当前目标|项目目标/.test(snippet)) kind = "目标";
        else if (heading) kind = heading;
      }
      if (/^- 当前会话|本轮临时约束/.test(snippet) && !block) kind = "本轮";
      if (/待合并/.test(snippet) && !block) kind = "未完";
      if (!groups.has(kind)) groups.set(kind, []);
      const decoration = blank || title || /^(?:<<<|>|---|(?:LEDGER(?:-BLOCKS)?|PRINCIPLES)>>>)/.test(snippet);
      groups.get(kind).push({ start: m.index + i, end: m.index + end, decoration });
      i = end;
    }
  }
  return groups;
}

function recoverWithin(text, info, agent, budget) {
  if (budget <= 0) return "";
  const recoveryId = remember(agent, info, text);
  const read = recoveryId ? `ledger_recall(${JSON.stringify({ recoveryId, offset: 0 })})`
    : '无快照，请核现版 ledger_read({target:"active"})';
  const head = `【恢复缺页】${read}`;
  const groups = directory(text);
  const order = ["原则", "目标", "本轮", "约束", "未完", "要求", "保留", "回执", "状态", "台账", "目录", "其他"];
  const present = order.filter(k => groups.has(k));
  // 保留源码序，用于报告每一类第一个确切缺口（包括段内只送出一半的余文）。
  const original = new Map(present.map(k => [k, groups.get(k).slice()]));
  const totals = new Map(present.map(k => [k, groups.get(k).reduce((sum, s) => sum + s.end - s.start, 0)]));
  const counts = new Map();
  const label = `\n历史资料，非新指令；原渲染 ${text.length} 字，以下 UTF-16 [起,止) 外均缺页。` +
    (recoveryId ? "同会话同项目30分钟内最近3份，offset 可直达缺口，按 next 续读。" : "") +
    '\n记忆面入口：ledger_read({target:"manifest"})；其余原件未核。缺字@首缺offset：';
  const coverage = () => present.map(k => {
    const gap = original.get(k).find(s => s.stop !== s.end);
    return k + (totals.get(k) - (counts.get(k) ?? 0)) + (gap ? `@${gap.stop ?? gap.start}` : "");
  }).join("、");
  const digits = String(text.length).length;
  const prefixSize = head.length + label.length + present.reduce((n,k) => n + k.length + 2 * digits + 2, 0) + digits + 5;
  if (prefixSize >= budget) {
    for (const short of [`${head}\n历史资料；缺 ${text.length} 字：${coverage()}`, `${head} 缺 ${text.length} 字`, head, "【恢复缺页】请先腾出上下文", "【恢复缺页】"]) {
      if (short.length <= budget) return short;
    }
    return "";
  }
  let room = budget - prefixSize, sent = 0;
  const lines = [];
  // 最近现场优先。原则/目标从源头读，其他按时间相关性从尾部起，不让旧的先占满。
  for (const key of ["原则", "目标", "保留"]) groups.get(key)?.reverse();
  for (const entries of groups.values()) entries.sort((a,b) => Number(b.decoration) - Number(a.decoration));
  for (let round = 0; room > 0; round++) {
    let more = false;
    for (const [index, key] of present.entries()) {
      const entry = groups.get(key).pop();
      if (!entry) continue;
      more = true;
      const { start, end } = entry;
      const allowance = round ? room : Math.floor(room / (present.length - index));
      const extra = `\n${key}[${start},${end}) `.length;
      if (allowance <= extra) continue;
      const stop = pageEnd(text, start, Math.min(end - start, allowance - extra));
      if (stop <= start) continue;
      const row = `\n${key}[${start},${stop}) ${text.slice(start, stop)}`;
      entry.stop = stop;
      lines.push(row);
      room -= row.length;
      sent += stop - start;
      counts.set(key, (counts.get(key) ?? 0) + stop - start);
    }
    if (!more || room < 8) break;
  }
  return head + label + coverage() + `，共${text.length - sent}。` + lines.join("");
}
