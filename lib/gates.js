export function obligationGaps(rec, policy) {
  if (policy && rec?.root !== policy.root) rec = undefined;
  const wrote = rec?.wrote === true;
  const triaged = rec?.triaged === true;
  const requireLog = policy?.requireLog === true;
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const last = num(rec?.lastNonLedgerSeq);
  const wSeq = num(rec?.writeSeq);
  const tSeq = num(rec?.triageSeq);
  const lSeq = num(rec?.logSeq);
  const after = (seq, predecessor) => seq !== undefined && (predecessor === undefined || seq > predecessor);
  const wroteStale = wrote && (policy ? !after(wSeq, last) : last !== undefined && wSeq !== undefined && last > wSeq);
  const writeReady = wrote && !wroteStale;
  const logged = rec?.logged === true;
  const logStale = requireLog && logged && (!writeReady || !after(lSeq, num(rec.writeDoneSeq) ?? wSeq));
  const logReady = !requireLog || (logged && !logStale);
  const beforeTriage = requireLog ? (num(rec?.logDoneSeq) ?? lSeq) : (num(rec?.writeDoneSeq) ?? wSeq);
  const triagedStale = triaged && (policy ? !writeReady || !logReady || !after(tSeq, beforeTriage)
    : last !== undefined && tSeq !== undefined && last > tSeq);
  return {
    missingWrite: !wrote,
    missingLog: requireLog && !logged,
    logStale,
    missingTriage: !triaged,
    wroteStale,
    triagedStale,
    ok: writeReady && logReady && triaged && !triagedStale && !rec?.pendingActions?.size,
    lastNonLedgerSeq: last,
  };
}

export function midTurnCompactGate(x) {
  if (x?.enabled !== true) return { act: "none", why: "off" };
  const ratio = x.ratio;
  const line = x.line;

  if (typeof ratio !== "number" || !Number.isFinite(ratio)) return { act: "none", why: "unmeasurable" };
  if (typeof line !== "number" || !Number.isFinite(line)) return { act: "none", why: "no-line" };

  if (ratio < line) {

    return { act: "none", why: "below-line" };
  }

  if (x.phase === "pressing") return { act: "wait", why: "pressing" };

  if (x.phase === "done") return { act: "wait", why: "already-done" };

  if (x.phase === "failed") {
    const urgent = typeof x.urgent === "number" && Number.isFinite(x.urgent);
    const over = urgent && typeof ratio === "number" && ratio >= x.urgent;
    if (!over) return { act: "wait", why: "failed-this-turn" };
  }

  if (x.phase === "owed") {
    if (x.gapsOk === true) return { act: "compact", why: "owed-done" };
    return { act: "wait", why: "awaiting-owed" };
  }

  if (x.gapsOk !== true) return { act: "pull", why: "owed-first" };

  return { act: "compact", why: "ready" };
}

export function compactLineReport(pressure, ratio) {
  const headroom = 65536;
  const window = pressure?.window;
  if (typeof window !== "number" || !Number.isFinite(window) || window <= 0) return undefined;
  const maxTokens = pressure?.maxTokens;
  const kernelTokens =
    typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens >= 0
      ? Math.min(Math.floor(window * 0.8), Math.floor(window - maxTokens - headroom))
      : Math.floor(window * 0.8);
  const ourTokens =
    typeof ratio === "number" && Number.isFinite(ratio) && ratio > 0 ? Math.floor(ratio * window) : undefined;
  const pct = (t) => (typeof t === "number" && Number.isFinite(t) ? Math.round((t / window) * 1000) / 10 : undefined);
  return {
    window,
    maxTokens: typeof maxTokens === "number" && Number.isFinite(maxTokens) ? maxTokens : undefined,
    headroom,
    kernelTokens,
    kernelPct: pct(kernelTokens),
    ourTokens,
    ourPct: pct(ourTokens),

    reachable: ourTokens === undefined ? undefined : ourTokens <= kernelTokens,
  };
}

export function conformNext(choice, info, conf, received) {
  const fixList =
    conf.fixable.length > 0 ? conf.fixable.map((f) => `- ${f}`).join("\n") : "（没有可自动修的项）";
  const aiList = conf.needsAI.length > 0 ? conf.needsAI.map((f) => `- ${f}`).join("\n") : "（没有）";
  if (choice === "skip") {
    return "用户选了「不用改」。**不要再动这个项目的台账结构**，继续下一步工作。";
  }
  if (choice === "preview") {
    return (
      "用户选了「先给我看要改什么」。请调用 `ledger_conform`（**不要传 `apply`**，默认就是预览），" +
      "把它报出来的 `actions` / `skipped` 原样讲给用户听，并说明哪些**只能由你判断**：" +
      `\n${aiList}\n**先别改**，等用户确认后再传 \`apply: true\`。`
    );
  }
  if (choice === "repair") {
    return (
      "用户选了「修复台账（只补缺的）」。请：\n" +
      "1. 先调 `ledger_conform`（不传 `apply`）看一遍将要做什么；\n" +
      `2. 这些是**只做加法**的修复，可以直接执行 —— 传 \`apply: true\`：\n${fixList}\n` +
      "   （它只补清单字段、只建**空的**决策记录/归档目录，**绝不改写或删除任何已有内容**。）\n" +
      `3. 这些**要你来判断**，\`ledger_conform\` 不会替你动：\n${aiList}\n` +
      "   超阈值那种请用 `ledger_archive` 挑**最旧的已完成条目**移进归档（别删还有用的）；\n" +
      "4. 做完用一句话告诉用户改了什么、没改什么。"
    );
  }
  return (
    `用户的选择没有对上三个选项（收到：${received ?? ""}）。` +
    "请按最稳妥的方式继续：先跑 `ledger_conform` 预览给用户看，**不要**直接改。"
  );
}
