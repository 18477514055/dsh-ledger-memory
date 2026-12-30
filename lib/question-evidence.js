// U50. Project only fields actually presented by ask_user_question. No storage,
// positional matching of answers, or fallback to a report/summary/nearby event.
export const questionTool = 'ask_user_question';
const filled = s => typeof s === 'string' && !!s.trim();
const json = value => JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
// A bare custom value can be sensitive even without a recognizable prefix.
const privateField = /密码|口令|密钥|私钥|验证码|身份证号|手机号|银行卡号|住址|\b(?:password|passphrase|otp|api[-_ ]?key|private[-_ ]?key|access[-_ ]?token|secret|credential|phone number|home address)\b/i;

// Only automatically recommend a *complete* submitted answer. The dedicated
// L4 log is a historical source, not a source of live events or permissions.
export function selectedSummary(line, closed = () => false) {
  const prefix = /^(?:- \d{4}-\d\d-\d\d \d\d:\d\d:\d\d \(question(?::[\w-]+)?\) )?(【提问卡 #\d+→#\d+ · 已答 · 未选不代表否定】)(.*)$/.exec(line);
  if (!prefix) return;
  try {
    const { id, header, question, multi_select, status, selected, custom, options } = JSON.parse(prefix[2]);
    if (status !== 'answered' || !filled(id) || !filled(question) || typeof multi_select !== 'boolean' ||
        (header != null && typeof header !== 'string') || (custom != null && typeof custom !== 'string') ||
        !Array.isArray(options) || !Array.isArray(selected) || (!multi_select && selected.length > 1) ||
        (!selected.length && !filled(custom)) || !selected.every(filled) || new Set(selected).size !== selected.length ||
        [custom, ...selected].some(s => s && closed(s))) return;
    const labels = new Map(options.map(({label,description}) => [label, {label,description}]));
    const selectedOptions = selected.map(label => labels.get(label));
    if (labels.size !== options.length || selectedOptions.some(o => !o || (o.description != null && typeof o.description !== 'string'))) return;
    return prefix[1] + json({id, header, question, multi_select, status, selected, custom, selectedOptions});
  } catch { /* split or corrupt rows have no reliable automatic excerpt */ }
}

export function isQuestionResult(event, text) {
  const d = event.data, msg = d.message ?? d;
  // An orphaned answer must not come back as an ordinary, context-free receipt.
  return [d.name, d.toolName, msg.name, msg.toolName].includes(questionTool) || (/^\s*\{/.test(text) && /"answers"\s*:/.test(text));
}

export function answerCallId(event) {
  const d = event.data, msg = d.message ?? d;
  return msg.toolCallId ?? d.toolCallId ?? d.callId ?? msg.source?.callId;
}

export function bindQuestions(call, result, text, sid, visible, safe) {
  const valid = node => node && typeof node === 'object' && visible(node) &&
    (node.sessionId == null || node.sessionId === sid) && !/reasoning|thinking|analysis|private/i.test(node.type ?? '');
  const string = s => filled(s) && safe(s);
  const optional = s => s == null || (typeof s === 'string' && safe(s));
  try {
    if (call?.type !== 'tool/call' || result?.type !== 'tool/result' ||
        !Number.isSafeInteger(call.seq) || call.seq < 0 || !(call.seq < result.seq) ||
        ![call, call.data, result, result.data].every(valid)) return [];
    const q = call.data, d = result.data, msg = d.message ?? d;
    if (q.name !== questionTool || !filled(q.callId) || !valid(msg) || msg.isError || d.isError ||
        [call, q].some(n => (n.role != null && n.role !== 'assistant' && n.role !== 'tool') || (n.source != null && !valid(n.source))) ||
        [d, msg].some(n => [n.name, n.toolName].some(name => name != null && name !== questionTool)) ||
        [d.source, msg.source].some(src => src != null && (!valid(src) || src.kind !== 'tool')) ||
        answerCallId(result) !== q.callId ||
        [d.callId, d.toolCallId, d.source?.callId, msg.callId, msg.toolCallId, msg.source?.callId].some(id => id != null && id !== q.callId) ||
        (result.sourceEventSeqs != null && (!Array.isArray(result.sourceEventSeqs) || !result.sourceEventSeqs.includes(call.seq)))) return [];
    const args = typeof q.arguments === 'string' ? JSON.parse(q.arguments) : q.arguments;
    const response = JSON.parse(text);
    if (!valid(args) || !valid(response) || !Array.isArray(args.questions) || !Array.isArray(response.answers) ||
        !args.questions.length || args.questions.length !== response.answers.length) return [];
    const answers = new Map();
    for (const a of response.answers) {
      if (!valid(a) || !string(a.id) || answers.has(a.id) || !Array.isArray(a.selected) ||
          !a.selected.every(string) || new Set(a.selected).size !== a.selected.length || !optional(a.custom)) return [];
      answers.set(a.id, a);
    }
    const rows = [];
    for (const item of args.questions) {
      if (!valid(item) || !string(item.id) || !string(item.question) || !optional(item.header) ||
          (item.multi_select != null && typeof item.multi_select !== 'boolean') ||
          (item.options != null && !Array.isArray(item.options))) return [];
      const { id, header, question } = item, a = answers.get(id);
      if (!a || (a.selected.length > 1 && !item.multi_select)) return [];
      if (filled(a.custom) && [id, header, question].some(s => s && privateField.test(s))) return [];
      answers.delete(id);
      const labels = new Map();
      for (const opt of item.options ?? []) {
        if (!valid(opt) || !string(opt.label) || !optional(opt.description) || labels.has(opt.label)) return [];
        labels.set(opt.label, { label: opt.label, description: opt.description });
      }
      if (a.selected.some(label => !labels.has(label))) return [];
      const status = a.selected.length || filled(a.custom) ? 'answered' : 'skipped';
      const fields = { id, header, question, multi_select: item.multi_select === true, status, selected: a.selected, custom: a.custom };
      const prefix = `【提问卡 #${call.seq}→#${result.seq} · ${status === 'skipped' ? '跳过，非决定' : '已答'} · 未选不代表否定】`;
      const summary = prefix + json({ ...fields, selectedOptions: a.selected.map(label => labels.get(label)) });
      const full = prefix + json({ ...fields, options: [...labels.values()] });
      if (!safe(full) || !safe(summary)) return [];
      rows.push({ id, callSeq: call.seq, resultSeq: result.seq, status, text: full, summary });
    }
    return rows;
  } catch { return []; }
}
