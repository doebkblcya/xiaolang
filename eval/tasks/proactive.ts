import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatRecord } from '../../src/contracts.js';
import { object } from '../../src/contracts.js';
import { LogprobDecider } from '../../src/decision.js';
import type { DecisionAnswer } from '../../src/decision.js';
import { decisionState, policySettings, proactiveFeatures, proactiveQuestions, proactiveScore, shortTime } from '../../src/proactive-policy.js';
import { evalRoot } from '../context.js';
import type { EvalContext } from '../context.js';

/**
 * Labelled set for proactive participation (Docs/重构方案.md §5.3, §9) and the decision model's scores on it.
 *
 *   npm run eval -- proactive-labels [--count 200] [--dry]   sample candidates from the snapshot and pre-label them with a strong model
 *   npm run eval -- proactive-crosscheck [--model deepseek-flash]  label the same windows with a second model; list disagreements
 *   npm run eval -- proactive-review                         write a local review page for 50 of them (nothing leaves the machine)
 *   npm run eval -- proactive-import <file>                  merge the page's exported corrections
 *   npm run eval -- proactive-decider [--limit N]            score the labelled set with the decision model and report AUC / calibration
 *
 * A candidate is an incoming group message that was not a direct summons. Labels and the review page stay under
 * data/eval/labels/ (git-ignored); they contain chat text.
 */
const labelsDir = join(evalRoot, 'labels'), labelsPath = join(labelsDir, 'proactive.jsonl');
const kinds = ['不需要回应', '回答或帮忙', '接梗或情绪回应', '补充信息或纠正'];
const direct = new Set(['private', 'mention', 'quote', 'keyword']);

export interface ProactiveLabel {
  session: string; seq: number; window: [number, number];
  /** What actually happened: Xiaolang volunteered a reply to it, or not. */
  handled: 'proactive' | 'none';
  model: { addressed: boolean; welcome: boolean; kind: number; reply: boolean; confidence: 'high' | 'medium' | 'low'; note: string };
  labeler: string;
  /** An independent second labeller on the same window. */
  second?: { addressed: boolean; welcome: boolean; kind: number; reply: boolean; note: string; labeler: string };
  /** Adjudicated label; `reviewer` says who decided (the user, or Claude on a disagreement). */
  human?: { addressed: boolean; welcome: boolean; kind: number; reply: boolean };
  reviewer?: 'user' | 'claude';
}
/** Reviewed label first; otherwise the labels both models agree on; otherwise the first model. */
const final = (label: ProactiveLabel) => label.human ?? label.model;

function readLabels(): ProactiveLabel[] {
  return existsSync(labelsPath) ? readFileSync(labelsPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as ProactiveLabel) : [];
}
function writeLabels(labels: ProactiveLabel[]): void {
  mkdirSync(labelsDir, { recursive: true, mode: 0o700 });
  writeFileSync(labelsPath, labels.map(label => JSON.stringify(label)).join('\n') + '\n', { mode: 0o600 });
}
function random(seed: number) {
  return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const line = (row: ChatRecord) => row.direction === 'out'
  ? `#${row.seq} ${shortTime(row.message.time)} 小狼（${row.reason === 'proactive' ? '自主插话' : '被召唤后回答'}，回应 #${row.message.seq}）：${row.text.slice(0, 300)}`
  : `#${row.seq} ${shortTime(row.message.time)} ${row.message.name}(${row.message.sender})${row.message.metadata?.author?.bot ? '[机器人]' : ''}：${row.text.slice(0, 300)}`;

interface Window { session: string; rows: ChatRecord[]; candidates: ChatRecord[] }
/** Windows of 30 context messages plus up to 15 following ones; half of them start at a message Xiaolang volunteered on. */
function sample(context: EvalContext, count: number): Window[] {
  const next = random(20261210), reasons = new Map(context.db.prepare('SELECT message_key, reason FROM turns').all().map(row => [String(row.message_key), String(row.reason)]));
  const groups = context.sessions().filter(item => item.session.includes('"group"') && item.count >= 60).map(item => ({ ...item, records: context.records(item.session) }));
  const eligible = (row: ChatRecord) => row.direction === 'in' && !direct.has(reasons.get(row.message.key) ?? '');
  const anchors = groups.flatMap(group => group.records.map((row, index) => ({ group, index, proactive: reasons.get(row.message.key) === 'proactive' }))
    .filter(item => item.index >= 30 && eligible(item.group.records[item.index]!)));
  const proactive = anchors.filter(item => item.proactive), rest = anchors.filter(item => !item.proactive);
  const used = new Set<string>(), windows: Window[] = [];
  let total = 0;
  for (let attempt = 0; total < count && attempt < 10000; attempt++) {
    const pool = attempt % 2 === 0 && proactive.length ? proactive : rest;
    const pick = pool[Math.floor(next() * pool.length)]!;
    // Start a few messages before the anchor so it is not always first in the window.
    const start = Math.max(30, pick.index - Math.floor(next() * 5)), rows = pick.group.records.slice(start - 30, start + 15);
    const candidates = rows.slice(30).filter(row => eligible(row) && !used.has(`${pick.group.session}:${row.seq}`)).slice(0, Math.min(10, count - total));
    if (candidates.length < 3) continue;
    for (const row of candidates) used.add(`${pick.group.session}:${row.seq}`);
    windows.push({ session: pick.group.session, rows, candidates }); total += candidates.length;
  }
  return windows;
}

const labelInstruction = `你在为QQ群聊机器人「小狼」的“主动插话”功能标注数据。小狼是群成员之一：被@、引用或叫名字时会回答；没被叫到时，可以自己决定接不接话。好的插话让群友觉得自然、有用或有趣；坏的插话是抢答别人之间的对话、对无关紧要的话逐条点评、和别的机器人互相刷屏、在有人嫌吵时继续说。
对“待标注”中列出的每条消息，只依据它和之前的聊天判断（之后的消息不可见），回答：
- addressed：这条消息是在对小狼说话、或在等小狼回应吗？
- welcome：如果小狼此刻针对这条消息接一句，群友多半会自然接受吗？
- kind：小狼最合适的回应：0 不需要回应，1 回答或帮忙，2 接梗或情绪回应，3 补充信息或纠正。
- reply：综合来看，小狼此刻应该主动接这条吗？同一段连续对话里，最多选最值得接的一条。
- confidence：high／medium／low。note：15 字以内的理由。
只输出 JSON：{"labels":[{"seq":编号,"addressed":true,"welcome":false,"kind":0,"reply":false,"confidence":"high","note":"..."}]}`;

export async function proactiveLabels(context: EvalContext, args: string[]) {
  const option = (name: string) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
  const count = Number(option('--count') ?? 200), labelerName = option('--model') ?? 'deepseek-v4-pro';
  const existing = readLabels();
  if (existing.length && !args.includes('--force')) {
    console.info(`已有 ${existing.length} 条标注（${labelsPath}）；加 --force 重新抽样`);
    return { existing: existing.length };
  }
  const windows = sample(context, count);
  console.info(`抽样：${windows.length} 个窗口，${windows.reduce((sum, window) => sum + window.candidates.length, 0)} 条候选`);
  if (args.includes('--dry')) return { windows: windows.length };
  const effort = (option('--effort') ?? 'low') as 'low' | 'high', maxOutput = Number(option('--max-output') ?? 12000);
  const labeler = context.deepseekModel({ name: labelerName, thinking: true, reasoningEffort: effort, maxOutputTokens: maxOutput, timeoutMs: 240000 });
  const reasons = new Map(context.db.prepare('SELECT message_key, reason FROM turns').all().map(row => [String(row.message_key), String(row.reason)]));
  const labels: ProactiveLabel[] = [];
  for (const [index, window] of windows.entries()) {
    const visible = window.rows.filter(row => row.seq <= window.candidates.at(-1)!.seq);
    const user = `[小狼的人设]\n${context.persona}\n\n[群聊记录]\n${visible.map(line).join('\n')}\n\n[待标注]\n${window.candidates.map(row => `#${row.seq}`).join('、')}`;
    try {
      const started = Date.now();
      const response = await labeler.complete([{ role: 'system', content: labelInstruction }, { role: 'user', content: user }], [], AbortSignal.timeout(250000));
      console.info(`窗口 ${index + 1}：${Math.round((Date.now() - started) / 1000)} 秒，正文 ${(response.content ?? '').length} 字`);
      const parsed = object(JSON.parse((response.content ?? '').replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '')));
      for (const raw of Array.isArray(parsed?.labels) ? parsed.labels : []) {
        const item = object(raw), row = window.candidates.find(candidate => candidate.seq === item?.seq);
        if (!item || !row || typeof item.addressed !== 'boolean' || typeof item.welcome !== 'boolean' || typeof item.reply !== 'boolean' || ![0, 1, 2, 3].includes(Number(item.kind))) continue;
        labels.push({ session: window.session, seq: row.seq, window: [window.rows[0]!.seq, window.rows.at(-1)!.seq], handled: reasons.get(row.message.key) === 'proactive' ? 'proactive' : 'none',
          model: { addressed: item.addressed, welcome: item.welcome, kind: Number(item.kind), reply: item.reply,
            confidence: ['high', 'medium', 'low'].includes(String(item.confidence)) ? item.confidence as 'high' : 'medium', note: String(item.note ?? '').slice(0, 40) }, labeler: labelerName });
      }
    } catch (error) { console.warn(`窗口 ${index + 1} 预标注失败：${(error as Error).message}`); }
    console.info(`窗口 ${index + 1}/${windows.length}：累计 ${labels.length} 条，已花 ¥${context.ledger.status.spentCny.toFixed(4)}`);
  }
  writeLabels(labels);
  return summary(labels);
}

/** Parses one labelling response into per-seq labels; rows outside the window are ignored. */
function parseLabels(content: string, candidates: ChatRecord[]) {
  const parsed = object(JSON.parse(content.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '')));
  return (Array.isArray(parsed?.labels) ? parsed.labels : []).flatMap(raw => {
    const item = object(raw), row = candidates.find(candidate => candidate.seq === item?.seq);
    if (!item || !row || typeof item.addressed !== 'boolean' || typeof item.welcome !== 'boolean' || typeof item.reply !== 'boolean' || ![0, 1, 2, 3].includes(Number(item.kind))) return [];
    return [{ row, addressed: item.addressed, welcome: item.welcome, kind: Number(item.kind), reply: item.reply,
      confidence: ['high', 'medium', 'low'].includes(String(item.confidence)) ? item.confidence as 'high' | 'medium' | 'low' : 'medium' as const, note: String(item.note ?? '').slice(0, 40) }];
  });
}

export async function proactiveCrosscheck(context: EvalContext, args: string[]) {
  const option = (name: string) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
  const name = option('--model') ?? 'deepseek-flash', labels = readLabels();
  if (!labels.length) throw new Error('还没有标注，先运行 proactive-labels');
  const labeler = context.deepseekModel({ name, thinking: true, reasoningEffort: 'high', maxOutputTokens: 12000, timeoutMs: 240000 });
  const windows = new Map<string, ProactiveLabel[]>();
  for (const label of labels) if (!label.second || args.includes('--force')) {
    const key = `${label.session}|${label.window.join('-')}`;
    windows.set(key, [...windows.get(key) ?? [], label]);
  }
  let index = 0;
  for (const group of windows.values()) {
    index++;
    const first = group[0]!, rows = context.records(first.session, { after: first.window[0] - 1, before: first.window[1] + 1 });
    const wanted = new Set(group.map(label => label.seq)), candidates = rows.filter(row => wanted.has(row.seq));
    const visible = rows.filter(row => row.seq <= Math.max(...wanted));
    const user = `[小狼的人设]\n${context.persona}\n\n[群聊记录]\n${visible.map(line).join('\n')}\n\n[待标注]\n${candidates.map(row => `#${row.seq}`).join('、')}`;
    try {
      const response = await labeler.complete([{ role: 'system', content: labelInstruction }, { role: 'user', content: user }], [], AbortSignal.timeout(250000));
      for (const item of parseLabels(response.content ?? '', candidates)) {
        const label = group.find(candidate => candidate.seq === item.row.seq)!;
        label.second = { addressed: item.addressed, welcome: item.welcome, kind: item.kind, reply: item.reply, note: item.note, labeler: name };
      }
    } catch (error) { console.warn(`窗口 ${index} 交叉标注失败：${(error as Error).message}`); }
    console.info(`窗口 ${index}/${windows.size}，已花 ¥${context.ledger.status.spentCny.toFixed(4)}`);
  }
  writeLabels(labels);
  const both = labels.filter(label => label.second);
  const agree = (key: 'addressed' | 'welcome' | 'kind' | 'reply') => both.filter(label => label.model[key] === label.second![key]).length;
  const disputed = both.filter(label => label.model.reply !== label.second!.reply || label.model.addressed !== label.second!.addressed);
  // The adjudication sheet: context and both labels for every disagreement, for the reviewer to decide.
  const sheet = disputed.map(label => ({ session: label.session, seq: label.seq,
    lines: context.records(label.session, { after: label.seq - 40, before: label.seq + 1 }).slice(-10).map(line), first: label.model, second: label.second }));
  const path = join(labelsDir, 'proactive-disputed.json');
  writeFileSync(path, JSON.stringify(sheet, null, 1), { mode: 0o600 });
  console.info(`分歧 ${disputed.length} 条：${path}`);
  return { compared: both.length, agreement: { addressed: agree('addressed'), welcome: agree('welcome'), kind: agree('kind'), reply: agree('reply') }, disputed: disputed.length };
}

function summary(labels: ProactiveLabel[]) {
  const count = (test: (label: ProactiveLabel) => boolean) => labels.filter(test).length;
  return { total: labels.length, reviewed: count(label => !!label.human), reply: count(label => final(label).reply), addressed: count(label => final(label).addressed),
    welcome: count(label => final(label).welcome), handledProactive: count(label => label.handled === 'proactive'),
    handledAgreement: count(label => (label.handled === 'proactive') === final(label).reply), lowConfidence: count(label => label.model.confidence !== 'high') };
}

/** A self-contained page: context, the model's labels as defaults, and an export button. Stays on this machine. */
export async function proactiveReview(context: EvalContext, args: string[]) {
  const labels = readLabels();
  if (!labels.length) throw new Error('还没有标注，先运行 proactive-labels');
  const size = Number(args[args.indexOf('--count') + 1] || 50), next = random(7);
  const order = labels.map((label, index) => ({ label, index, key: (label.model.confidence === 'high' ? 1 : 0) + next() * 0.9 + (label.model.reply ? 0 : 0.05) }))
    .sort((a, b) => a.key - b.key).slice(0, size).sort((a, b) => a.label.session.localeCompare(b.label.session) || a.label.seq - b.label.seq);
  const items = order.map(({ label }) => {
    const rows = context.records(label.session, { after: label.seq - 40, before: label.seq + 1 }).slice(-13);
    return { session: label.session, seq: label.seq, lines: rows.map(line), model: label.model, human: label.human ?? null };
  });
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>插话标注复核</title>
<style>:root{color-scheme:light dark;--bg:#faf8f5;--fg:#222;--muted:#777;--card:#fff;--line:#e4ded6;--accent:#b5652c}@media (prefers-color-scheme:dark){:root{--bg:#1c1b1a;--fg:#eee;--muted:#999;--card:#262422;--line:#3a3633;--accent:#e09a62}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 system-ui,sans-serif}main{max-width:860px;margin:0 auto;padding:16px}article{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin:12px 0}
pre{white-space:pre-wrap;margin:0 0 8px;font:13px/1.55 ui-monospace,monospace;color:var(--muted)}pre b{color:var(--fg)}fieldset{border:0;padding:0;margin:4px 0;display:flex;flex-wrap:wrap;gap:4px 14px}legend{font-weight:600;margin-right:8px}
.note{color:var(--muted);font-size:13px}header{position:sticky;top:0;background:var(--bg);padding:8px 0;border-bottom:1px solid var(--line);display:flex;gap:12px;align-items:center}button{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:8px 14px;font-size:15px}</style></head>
<body><main><header><strong>插话标注复核 · ${items.length} 条</strong><span class="note" id="progress"></span><button id="export">导出修改</button></header>
<p class="note">每条只看它和之前的聊天。默认选项是模型的标注，不同意就改。完成后点“导出修改”，把下载的文件交给 <code>npm run eval -- proactive-import &lt;文件&gt;</code>。</p><div id="list"></div></main>
<script>const items=${JSON.stringify(items).replace(/</g, '\\u003c')};const kinds=${JSON.stringify(kinds)};
const list=document.getElementById('list');const yesno=(name,i,value)=>'<fieldset><legend>'+name[1]+'</legend>'+[true,false].map(v=>'<label><input type="radio" name="'+name[0]+i+'" value="'+v+'"'+(v===value?' checked':'')+'> '+(v?'是':'否')+'</label>').join('')+'</fieldset>';
items.forEach((item,i)=>{const start=item.human??item.model;const el=document.createElement('article');el.innerHTML='<pre>'+item.lines.map((l,j)=>j===item.lines.length-1?'<b>'+l.replace(/&/g,'&amp;').replace(/</g,'&lt;')+'</b>':l.replace(/&/g,'&amp;').replace(/</g,'&lt;')).join('\\n')+'</pre>'
+yesno(['addressed','在对小狼说话或等它回应'],i,start.addressed)+yesno(['welcome','此刻接一句群友会自然接受'],i,start.welcome)
+'<fieldset><legend>合适的回应</legend>'+kinds.map((k,j)=>'<label><input type="radio" name="kind'+i+'" value="'+j+'"'+(j===start.kind?' checked':'')+'> '+k+'</label>').join('')+'</fieldset>'
+yesno(['reply','小狼应该主动接这条'],i,start.reply)+'<div class="note">模型：'+(item.model.confidence)+' · '+item.model.note.replace(/</g,'&lt;')+'</div>';list.append(el);});
const read=()=>items.map((item,i)=>{const v=n=>document.querySelector('input[name="'+n+i+'"]:checked').value;return{session:item.session,seq:item.seq,addressed:v('addressed')==='true',welcome:v('welcome')==='true',kind:Number(v('kind')),reply:v('reply')==='true'};});
const progress=()=>{const changed=read().filter((r,i)=>{const m=items[i].model;return r.addressed!==m.addressed||r.welcome!==m.welcome||r.kind!==m.kind||r.reply!==m.reply;}).length;document.getElementById('progress').textContent='已改 '+changed+' 条';};
list.addEventListener('change',progress);progress();
document.getElementById('export').onclick=()=>{const blob=new Blob([JSON.stringify(read())],{type:'application/json'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='proactive-review.json';a.click();};</script></body></html>`;
  const path = join(labelsDir, 'proactive-review.html');
  writeFileSync(path, html, { mode: 0o600 });
  console.info(`复核页：${path}`);
  return { path, items: items.length };
}

export async function proactiveImport(_context: EvalContext, args: string[]) {
  const file = args.find(arg => !arg.startsWith('--'));
  if (!file) throw new Error('用法：npm run eval -- proactive-import <导出的 JSON>');
  const reviewed = JSON.parse(readFileSync(file, 'utf8')) as { session: string; seq: number; addressed: boolean; welcome: boolean; kind: number; reply: boolean }[];
  const labels = readLabels();
  let merged = 0;
  const reviewer = args.includes('--by-claude') ? 'claude' as const : 'user' as const;
  for (const item of reviewed) {
    const label = labels.find(candidate => candidate.session === item.session && candidate.seq === item.seq);
    if (!label) continue;
    label.human = { addressed: item.addressed, welcome: item.welcome, kind: item.kind, reply: item.reply }; label.reviewer = reviewer; merged++;
  }
  writeLabels(labels);
  const agreement = (key: 'addressed' | 'welcome' | 'kind' | 'reply') => labels.filter(label => label.human).filter(label => label.human![key] === label.model[key]).length;
  return { merged, agreement: { addressed: agreement('addressed'), welcome: agreement('welcome'), kind: agreement('kind'), reply: agreement('reply') }, ...summary(labels) };
}

/** Area under the ROC curve via the rank statistic; ties count half. */
export function auc(scores: number[], positive: boolean[]): number | null {
  const pos = scores.filter((_, i) => positive[i]), neg = scores.filter((_, i) => !positive[i]);
  if (!pos.length || !neg.length) return null;
  let wins = 0;
  for (const p of pos) for (const n of neg) wins += p > n ? 1 : p === n ? 0.5 : 0;
  return wins / (pos.length * neg.length);
}
/** Expected calibration error over ten equal-width bins. */
export function ece(probs: number[], positive: boolean[]): number {
  let error = 0;
  for (let bin = 0; bin < 10; bin++) {
    const index = probs.map((p, i) => ({ p, i })).filter(({ p }) => Math.min(9, Math.floor(p * 10)) === bin);
    if (!index.length) continue;
    const mean = index.reduce((sum, { p }) => sum + p, 0) / index.length, rate = index.filter(({ i }) => positive[i]).length / index.length;
    error += index.length / probs.length * Math.abs(mean - rate);
  }
  return error;
}

function counts(decided: boolean[], truth: boolean[]) {
  const tp = decided.filter((d, i) => d && truth[i]).length, fp = decided.filter((d, i) => d && !truth[i]).length, positives = truth.filter(Boolean).length;
  return { replies: tp + fp, tp, fp, precision: tp + fp ? tp / (tp + fp) : null, recall: positives ? tp / positives : null };
}

export async function proactiveDecider(context: EvalContext, args: string[]) {
  const limitIndex = args.indexOf('--limit'), limit = limitIndex >= 0 ? Number(args[limitIndex + 1]) : Infinity;
  const labels = readLabels().slice(0, limit);
  if (!labels.length) throw new Error('还没有标注，先运行 proactive-labels');
  const decider = new LogprobDecider(context.deepseek, { name: 'deepseek-flash-logprob', timeoutMs: 30000 }), policy = policySettings();
  const results: { label: ProactiveLabel; answers: DecisionAnswer[]; score: number; idle: boolean; active: boolean }[] = [];
  for (const label of labels) {
    const rows = context.records(label.session, { after: label.seq - 60, before: label.seq + 1 });
    const candidate = rows.at(-1)!;
    if (candidate.seq !== label.seq) continue;
    const earlier = rows.slice(0, -1).slice(-30);
    try {
      const answers = await decider.decide(decisionState(context.persona, earlier, [candidate], label.seq), proactiveQuestions, AbortSignal.timeout(60000));
      const features = proactiveFeatures(candidate.message, rows);
      const idle = proactiveScore(answers, features, 'idle', policy), active = proactiveScore(answers, features, 'active', policy);
      results.push({ label, answers, score: idle.score, idle: idle.reply, active: active.reply });
    } catch (error) { console.warn(`#${label.seq} 判断失败：${(error as Error).message}`); }
    if (results.length % 20 === 0) console.info(`已判断 ${results.length}/${labels.length}，已花 ¥${context.ledger.status.spentCny.toFixed(4)}`);
  }
  const truth = (key: 'addressed' | 'welcome' | 'reply') => results.map(result => final(result.label)[key]);
  const prob = (id: string) => results.map(result => result.answers.find(answer => answer.id === id)!.probs[0]!);
  const confusion = (key: 'idle' | 'active') => {
    const reply = truth('reply'), decided = results.map(result => result[key]);
    const tp = decided.filter((d, i) => d && reply[i]).length, fp = decided.filter((d, i) => d && !reply[i]).length, fn = decided.filter((d, i) => !d && reply[i]).length;
    return { threshold: policy.threshold[key], replies: tp + fp, tp, fp, fn, tn: results.length - tp - fp - fn, missRate: reply.filter(Boolean).length ? fn / reply.filter(Boolean).length : null,
      falseInsertRate: tp + fp ? fp / (tp + fp) : null };
  };
  const kindHits = results.filter(result => { const probs = result.answers.find(answer => answer.id === 'kind')!.probs; return probs.indexOf(Math.max(...probs)) === final(result.label).kind; }).length;
  const current = results.map(result => result.label.handled === 'proactive');
  const report = {
    scored: results.length, reviewed: results.filter(result => result.label.human).length,
    auc: { reply: auc(results.map(result => result.score), truth('reply')), addressed: auc(prob('addressed'), truth('addressed')), welcome: auc(prob('welcome'), truth('welcome')) },
    ece: { addressed: ece(prob('addressed'), truth('addressed')), welcome: ece(prob('welcome'), truth('welcome')) },
    kindAccuracy: results.length ? kindHits / results.length : null,
    policy: { idle: confusion('idle'), active: confusion('active') },
    currentJudgement: { agreeWithLabel: current.filter((c, i) => c === truth('reply')[i]).length, ...counts(current, truth('reply')) },
    /** The current judgement's selections with the decision model as a veto (idle threshold). */
    currentWithVeto: counts(current.map((c, i) => c && results[i]!.idle), truth('reply')),
    items: results.map(result => ({ session: result.label.session.slice(0, 40), seq: result.label.seq, reply: final(result.label).reply, score: +result.score.toFixed(3),
      addressed: +result.answers[0]!.probs[0]!.toFixed(3), welcome: +result.answers[1]!.probs[0]!.toFixed(3), handled: result.label.handled })),
  };
  console.info(JSON.stringify({ ...report, items: undefined }, null, 2));
  return report;
}
