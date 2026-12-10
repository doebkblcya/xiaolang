import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatRecord } from '../../src/contracts.js';
import { object } from '../../src/contracts.js';
import { shortTime } from '../../src/proactive-policy.js';
import { evalRoot } from '../context.js';
import type { EvalContext } from '../context.js';

/**
 * Labelled set for memory recall (Docs/重构方案.md §6.4): which memories were worth recalling for a reply.
 *
 *   npm run eval -- memory-labels [--count 100] [--limit N] [--dry]   sample reply turns and label them with two models
 *   npm run eval -- memory-import <file>                              merge Claude's adjudication of the disagreements
 *
 * Every call carries the whole memory store first, in the same order, so the provider cache covers it; memories written
 * after the turn are listed too but excluded when scoring. Labels stay under data/eval/labels/ (git-ignored).
 */
const labelsDir = join(evalRoot, 'labels'), labelsPath = join(labelsDir, 'memory-recall.jsonl');

export interface MemoryRow { id: string; content: string; kind: string; people: string[]; created: number; pinned: boolean }
export interface RecallLabel {
  turn: string; session: string; seq: number; time: number;
  /** What the deployed recall actually put into that turn. */
  recalled: string[];
  first?: { relevant: string[]; note: string; labeler: string };
  second?: { relevant: string[]; note: string; labeler: string };
  /** Claude's decision where the two labellers disagree. */
  adjudicated?: string[];
}
/** The answer: adjudicated if any, otherwise what both labellers agree on (the intersection). */
export const relevantOf = (label: RecallLabel) => label.adjudicated ?? (label.first?.relevant ?? []).filter(id => !label.second || label.second.relevant.includes(id));

export function readRecallLabels(): RecallLabel[] {
  return existsSync(labelsPath) ? readFileSync(labelsPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as RecallLabel) : [];
}
function writeRecallLabels(labels: RecallLabel[]): void {
  mkdirSync(labelsDir, { recursive: true, mode: 0o700 });
  writeFileSync(labelsPath, labels.map(label => JSON.stringify(label)).join('\n') + '\n', { mode: 0o600 });
}
function random(seed: number) {
  return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function memoryRows(context: EvalContext): MemoryRow[] {
  return context.db.prepare('SELECT id, content, kind, people, created, pinned FROM memory_items WHERE deleted=0 ORDER BY created, id').all()
    .map(row => ({ id: String(row.id), content: String(row.content), kind: String(row.kind), people: JSON.parse(String(row.people)) as string[], created: Number(row.created), pinned: !!row.pinned }));
}
export const chatLine = (row: ChatRecord) => row.direction === 'out'
  ? `#${row.seq} ${shortTime(row.message.time)} 小狼：${row.text.replace(/\s+/g, ' ').slice(0, 300)}`
  : `#${row.seq} ${shortTime(row.message.time)} ${row.message.name}(${row.message.sender})：${row.text.replace(/\s+/g, ' ').slice(0, 400)}`;
/** The turn as the labeller sees it: eight earlier lines and the current message. */
export function turnContext(context: EvalContext, label: Pick<RecallLabel, 'session' | 'seq'>): { before: ChatRecord[]; current: ChatRecord } {
  const rows = context.records(label.session, { after: Math.max(0, label.seq - 80), before: label.seq + 1 });
  return { before: rows.slice(0, -1).slice(-8), current: rows.at(-1)! };
}

const labelInstruction = `你在为QQ群聊机器人「小狼」的“记忆召回”功能标注数据。下面先给出小狼的全部长期记忆（编号 M1、M2……），再给出一轮对话。请找出小狼回复【当前消息】时真正用得上的记忆。
- 用得上：记忆里的事实能让这次回复更准确、更贴切或避免说错。例如当前消息问到、提到或明显牵涉的人物经历、偏好、计划、前情。
- 用不上：只是共用某个词或同属一个话题大类；是说话人的资料但与当前这句无关；有趣但和这句无关。
- “记于”晚于当前消息时间的记忆，当时还不存在，不要选。
大多数消息用不上任何记忆，空列表是正常结果。宁缺毋滥。
只输出 JSON：{"relevant":["M3","M17"],"note":"15字以内的理由"}`;

function memoryList(memories: MemoryRow[]): string {
  return memories.map((memory, index) => `M${index + 1} 记于${shortTime(memory.created)} [${memory.kind === 'profile' ? '人物资料' : '经历'}] ${memory.content.replace(/\s+/g, ' ')}`).join('\n');
}
function prompt(context: EvalContext, memories: MemoryRow[], label: RecallLabel): string {
  const turn = turnContext(context, label);
  return `[小狼的长期记忆]\n${memoryList(memories)}\n\n[之前的聊天]\n${turn.before.map(chatLine).join('\n') || '（无）'}\n\n[当前消息]\n${chatLine(turn.current)}`;
}
function parseRelevant(content: string, memories: MemoryRow[]): { relevant: string[]; note: string } {
  const parsed = object(JSON.parse(content.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '')));
  if (!parsed || !Array.isArray(parsed.relevant)) throw new Error('标注格式不对');
  const relevant = parsed.relevant.flatMap(raw => {
    const index = Number(String(raw).replace(/^M/i, '')) - 1;
    return Number.isInteger(index) && memories[index] ? [memories[index].id] : [];
  });
  return { relevant: [...new Set(relevant)], note: String(parsed.note ?? '').slice(0, 40) };
}

/** Reply turns whose recall was recorded, spread over the whole period by a fixed seed. */
function sampleTurns(context: EvalContext, count: number): RecallLabel[] {
  const rows = context.db.prepare(`SELECT r.turn, r.payload, m.seq, m.session FROM memory_recalls r JOIN turns t ON t.id=r.turn JOIN messages m ON m.key=t.message_key ORDER BY m.seq`).all();
  const next = random(20261211), pool = [...rows], picked: RecallLabel[] = [];
  while (picked.length < count && pool.length) {
    const row = pool.splice(Math.floor(next() * pool.length), 1)[0]!;
    const record = context.store.record(Number(row.seq));
    if (!record || record.direction !== 'in') continue;
    const payload = object(JSON.parse(String(row.payload)));
    const recalled = (Array.isArray(payload?.items) ? payload.items : []).flatMap(item => typeof object(item)?.id === 'string' ? [String(object(item)!.id)] : []);
    picked.push({ turn: String(row.turn), session: String(row.session), seq: Number(row.seq), time: record.message.time, recalled });
  }
  return picked.sort((a, b) => a.seq - b.seq);
}

export async function memoryLabels(context: EvalContext, args: string[]) {
  const option = (name: string) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
  const memories = memoryRows(context);
  let labels = readRecallLabels();
  if (!labels.length || args.includes('--force')) labels = sampleTurns(context, Number(option('--count') ?? 100));
  console.info(`样本 ${labels.length} 轮，记忆 ${memories.length} 条`);
  if (args.includes('--dry')) { writeRecallLabels(labels); return { turns: labels.length }; }
  const limit = Number(option('--limit') ?? Infinity);
  const labelers = [
    { key: 'first' as const, name: option('--first') ?? 'deepseek-flash', effort: option('--first-effort') ?? 'high' },
    { key: 'second' as const, name: option('--second') ?? 'deepseek-flash', effort: option('--second-effort') ?? 'off' },
  ];
  for (const labeler of labelers) {
    const model = context.deepseekModel({ name: labeler.name, thinking: labeler.effort !== 'off', ...(labeler.effort === 'off' ? { maxOutputTokens: 200 } : { reasoningEffort: labeler.effort as 'low' | 'high', maxOutputTokens: 8000 }), timeoutMs: 180000 });
    let done = 0;
    for (const label of labels) {
      if (label[labeler.key] || done >= limit) continue;
      done++;
      const spent = context.ledger.status.spentCny;
      try {
        const response = await model.complete([{ role: 'system', content: labelInstruction }, { role: 'user', content: prompt(context, memories, label) }], [], AbortSignal.timeout(190000));
        label[labeler.key] = { ...parseRelevant(response.content ?? '', memories), labeler: labeler.name };
      } catch (error) { console.warn(`#${label.seq} ${labeler.name} 标注失败：${(error as Error).message}`); }
      console.info(`${labeler.name} ${done}：#${label.seq} 选 ${label[labeler.key]?.relevant.length ?? '-'} 条，本条 ¥${(context.ledger.status.spentCny - spent).toFixed(4)}，累计 ¥${context.ledger.status.spentCny.toFixed(4)}`);
      writeRecallLabels(labels);
    }
  }
  const both = labels.filter(label => label.first && label.second);
  const same = (a: string[], b: string[]) => a.length === b.length && a.every(id => b.includes(id));
  const disputed = both.filter(label => !same(label.first!.relevant, label.second!.relevant) && !label.adjudicated);
  const index = new Map(memories.map((memory, position) => [memory.id, `M${position + 1}`]));
  const content = new Map(memories.map(memory => [memory.id, memory.content]));
  const sheet = disputed.map(label => {
    const turn = turnContext(context, label);
    const union = [...new Set([...label.first!.relevant, ...label.second!.relevant])];
    return { turn: label.turn, seq: label.seq, chat: [...turn.before.map(chatLine), `当前 ${chatLine(turn.current)}`],
      first: label.first, second: label.second, memories: union.map(id => `${index.get(id)} ${content.get(id)}`) };
  });
  const path = join(labelsDir, 'memory-recall-disputed.json');
  writeFileSync(path, JSON.stringify(sheet, null, 1), { mode: 0o600 });
  console.info(`分歧 ${disputed.length} 轮：${path}`);
  return { turns: labels.length, labelled: both.length, agreed: both.length - disputed.length, disputed: disputed.length,
    withRelevant: labels.filter(label => relevantOf(label).length).length };
}

/** `[{"turn": "...", "relevant": ["M3"]}]`, written by Claude after reading the disagreement sheet. */
export async function memoryImport(context: EvalContext, args: string[]) {
  const file = args[0];
  if (!file || !existsSync(file)) throw new Error('用法：memory-import <裁定文件>');
  const memories = memoryRows(context), labels = readRecallLabels();
  const decisions = JSON.parse(readFileSync(file, 'utf8')) as { turn: string; relevant: string[] }[];
  let applied = 0;
  for (const decision of decisions) {
    const label = labels.find(item => item.turn === decision.turn);
    if (!label) continue;
    label.adjudicated = decision.relevant.flatMap(raw => { const memory = memories[Number(raw.replace(/^M/i, '')) - 1]; return memory ? [memory.id] : []; });
    applied++;
  }
  writeRecallLabels(labels);
  return { applied };
}

/** Micro-averaged Recall@k and precision of chosen ids against the labels, plus how often a turn needing nothing got nothing. */
export function recallMetrics(rows: { relevant: Set<string>; chosen: string[] }[]) {
  let hit = 0, wanted = 0, chosen = 0, quiet = 0, quietRight = 0, covered = 0, needing = 0;
  for (const row of rows) {
    const picks = row.chosen.slice(0, 8), hits = picks.filter(id => row.relevant.has(id)).length;
    hit += hits; wanted += row.relevant.size; chosen += picks.length;
    if (row.relevant.size) { needing++; if (hits) covered++; } else { quiet++; if (!picks.length) quietRight++; }
  }
  const ratio = (a: number, b: number) => b ? Math.round(a / b * 1000) / 1000 : null;
  return { recallAt8: ratio(hit, wanted), precision: ratio(hit, chosen), perTurn: ratio(chosen, rows.length), turnsHit: ratio(covered, needing), quietKept: ratio(quietRight, quiet) };
}

type Ranked = { id: string; score: number }[];
/** Selection rules over one turn's reranked list (best first). */
export const selectors = {
  /** Every memory at or above the score. */
  absolute: (ranked: Ranked, threshold: number) => ranked.filter(entry => entry.score >= threshold).map(entry => entry.id),
  /** The head before the widest drop among the first three, when that drop is at least `gap` and the head clears `floor`. */
  gap: (ranked: Ranked, floor: number, gap: number) => {
    let best = 0, cut = 0;
    for (let k = 1; k <= Math.min(3, ranked.length); k++) {
      const drop = ranked[k - 1]!.score - (ranked[k]?.score ?? 0);
      if (drop > best) { best = drop; cut = k; }
    }
    return best >= gap && ranked[cut - 1]!.score >= floor ? ranked.slice(0, cut).map(entry => entry.id) : [];
  },
  /** Memories standing out from the rest of the pool: z-score at least `z` and score at least `floor`. */
  outlier: (ranked: Ranked, floor: number, z: number) => {
    if (ranked.length < 3) return ranked.filter(entry => entry.score >= floor).map(entry => entry.id);
    const mean = ranked.reduce((sum, entry) => sum + entry.score, 0) / ranked.length;
    const sd = Math.sqrt(ranked.reduce((sum, entry) => sum + (entry.score - mean) ** 2, 0) / ranked.length) || 1;
    return ranked.filter(entry => entry.score >= floor && (entry.score - mean) / sd >= z).map(entry => entry.id);
  },
};

/**
 * Scores the labelled turns: the recall that was deployed, the reranked pipeline under several selection rules, and the
 * vector-only fallback. Reranker results are cached in data/eval/labels/memory-recall-cache.json per query variant, so
 * trying another rule costs nothing; a new variant costs one embedding and one rerank call per turn (about ¥0.15).
 *
 *   --variants full,plain   full: the deployed query; plain: without Xiaolang's last line
 */
export async function memoryRecall(context: EvalContext, args: string[]) {
  const option = (name: string) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
  const { MemoryRepository } = await import('../../src/memory-store.js');
  const { memoryDefaults } = await import('../../src/memory-config.js');
  const { BailianEmbeddings } = await import('../../src/embedding.js');
  const { BailianReranker } = await import('../../src/rerank.js');
  const { recallMemories, recallQuery } = await import('../../src/memory-recall.js');
  const settings = object(JSON.parse(readFileSync(join(evalRoot, 'snapshot/data/settings.json'), 'utf8')))?.active as Record<string, unknown>;
  const config = { ...memoryDefaults, ...(object(settings?.memory) ?? {}) } as typeof memoryDefaults;
  const labels = readRecallLabels().filter(label => label.first && label.second);
  const created = new Map(memoryRows(context).map(memory => [memory.id, memory.created]));
  const cachePath = join(labelsDir, 'memory-recall-cache.json');
  type Entry = { reranked: Ranked; vector: { id: string; similarity: number }[]; lexical: { id: string; matched: number }[] };
  const cache = (existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, 'utf8')) : {}) as Record<string, Record<string, Entry>>;
  const variants = (option('--variants') ?? 'full').split(',');
  const repository = new MemoryRepository(context.database, config);
  const embeddings = new BailianEmbeddings(config, context.bailian.key, context.fetch), reranker = new BailianReranker(config, context.bailian.key, context.fetch);
  try {
    for (const variant of variants) {
      const store = cache[variant] ??= {};
      for (const label of labels) {
        if (store[label.turn]) continue;
        const turn = turnContext(context, label);
        const query = recallQuery(turn.current.message, context.records(label.session, { after: Math.max(0, label.seq - 80), before: label.seq }).slice(-12));
        if (variant === 'plain') query.text = query.text.split('\n').filter(line => !line.startsWith('小狼上一句')).join('\n');
        const [vector] = await embeddings.embed([query.text], AbortSignal.timeout(20000));
        const result = await recallMemories(repository, query, { limit: 1000, threshold: -1, pinnedBonus: 0.1, floor: 0.3, fallbackSimilarity: 0 },
          { vector, reranker, signal: AbortSignal.timeout(30000), rerankTimeoutMs: 20000, now: label.time, visible: item => (created.get(item.id) ?? Infinity) <= label.time });
        if (result.trace.mode !== 'rerank') throw new Error(`重排序失败：${result.trace.error}`);
        store[label.turn] = { reranked: result.trace.reranked, vector: result.trace.vector, lexical: result.trace.lexical.map(entry => ({ id: entry.id, matched: entry.matched })) };
        writeFileSync(cachePath, JSON.stringify(cache), { mode: 0o600 });
      }
    }
  } finally { repository.close(); }
  const truth = new Map(labels.map(label => [label.turn, new Set(relevantOf(label).filter(id => (created.get(id) ?? Infinity) <= label.time))]));
  const evaluate = (variant: string, choose: (entry: Entry) => string[]) => recallMetrics(labels.map(label => ({ relevant: truth.get(label.turn)!, chosen: choose(cache[variant]![label.turn]!) })));
  const rules: { name: string; choose: (entry: Entry) => string[] }[] = [
    ...[0.6, 0.7, 0.8, 0.85, 0.9].map(t => ({ name: `absolute ${t}`, choose: (entry: Entry) => selectors.absolute(entry.reranked, t) })),
    ...[0.6, 0.7, 0.8].flatMap(floor => [0.05, 0.08, 0.1, 0.12, 0.15].map(gap => ({ name: `gap ${floor}/${gap}`, choose: (entry: Entry) => selectors.gap(entry.reranked, floor, gap) }))),
    ...[0.6, 0.7, 0.8].flatMap(floor => [1.5, 2, 2.5, 3].map(z => ({ name: `outlier ${floor}/${z}`, choose: (entry: Entry) => selectors.outlier(entry.reranked, floor, z) }))),
  ];
  const fallback = (entry: Entry, similarity: number) => [...entry.vector.filter(match => match.similarity >= similarity).map(match => match.id),
    ...entry.lexical.filter(match => match.matched >= 2).map(match => match.id)];
  const report = {
    turns: labels.length, needing: [...truth.values()].filter(set => set.size).length, relevant: [...truth.values()].reduce((sum, set) => sum + set.size, 0),
    deployed: recallMetrics(labels.map(label => ({ relevant: truth.get(label.turn)!, chosen: label.recalled.filter(id => (created.get(id) ?? Infinity) <= label.time) }))),
    variants: Object.fromEntries(variants.map(variant => [variant, {
      rules: Object.fromEntries(rules.map(rule => [rule.name, evaluate(variant, rule.choose)])),
      fallback: Object.fromEntries([0.6, 0.65, 0.7].map(similarity => [similarity, evaluate(variant, entry => fallback(entry, similarity))])),
    }])),
  };
  writeFileSync(join(labelsDir, 'memory-recall-scores.json'), JSON.stringify(labels.map(label => ({ turn: label.turn, seq: label.seq, relevant: [...truth.get(label.turn)!],
    ...Object.fromEntries(variants.map(variant => [variant, cache[variant]![label.turn]!.reranked.slice(0, 6)])) })), null, 1), { mode: 0o600 });
  return report;
}
