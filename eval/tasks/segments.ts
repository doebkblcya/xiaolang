import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { textTokens } from '../../src/context-budget.js';
import { ChatImages } from '../../src/chat-images.js';
import { memoryDefaults } from '../../src/memory-config.js';
import { MemoryRepository } from '../../src/memory-store.js';
import { segmentPolicy, targetTokens } from '../../src/memory-segments.js';
import { SummaryWorker } from '../../src/memory-summary.js';
import { estimateRequest } from '../budget.js';
import { evalRoot, snapshotRoot } from '../context.js';
import type { EvalContext } from '../context.js';

/**
 * Replays the segmented summarizer over the snapshot (Docs/重构方案.md §4.5–4.6): exports the legacy rolling summaries
 * for comparison, then summarizes every session's range exactly as the background worker would after migration.
 *
 *   npm run eval -- segments --dry            estimate the number of requests and their cost without calling a model
 *   npm run eval -- segments --max-jobs 20    run at most 20 summary requests (default: until every session is caught up)
 *   npm run eval -- segments --session <prefix>  only sessions whose key starts with the prefix
 */
export async function segments(context: EvalContext, args: string[]) {
  const option = (name: string) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
  const dry = args.includes('--dry'), maxJobs = Number(option('--max-jobs') ?? Infinity), prefix = option('--session') ?? '';
  const legacy = exportLegacy();
  const settings = { ...memoryDefaults, embeddingDimensions: 1024 };
  const repository = new MemoryRepository(context.database, settings);
  const images = new ChatImages(settings, repository, context.deepseek, () => {});
  const records = (session: string, after: number, before?: number) => {
    const rows = [];
    for (;;) {
      const page = context.store.records({ session, after, before, limit: 500 });
      rows.push(...page.filter(row => !repository.suppressed(row.seq)));
      if (page.length < 500) return rows;
      after = page.at(-1)!.seq;
    }
  };
  const allowed = new Set(context.store.sessions().map(item => item.session).filter(session => session.startsWith(prefix)));
  const messages = { sessions: () => context.store.sessions().filter(item => allowed.has(item.session)), sessionSeqs: context.store.sessionSeqs.bind(context.store),
    rangeStart: context.store.rangeStart.bind(context.store) };
  const events: { code: string; details: Record<string, unknown>; at: number }[] = [];
  const worker = new SummaryWorker({ segments: repository.segments, messages, records, model: context.deepseek, modelName: 'deepseek-flash', thinking: () => 'off',
    pictures: row => row.direction === 'in' ? images.references(row.message).map(picture => ({ imageId: picture.imageId, description: picture.description ?? '' })) : [],
    event: (code, details) => { events.push({ code, details, at: Date.now() }); console.info(code, JSON.stringify(details)); } });

  const plan = [...allowed].map(session => {
    const origin = context.store.rangeStart(session, segmentPolicy.rangeMessages)!;
    const rows = records(session, origin - 1);
    const tokens = rows.reduce((sum, row) => sum + textTokens(worker.line(row)), 0);
    const chunks = Math.max(0, Math.floor((tokens - segmentPolicy.tailTokens) / segmentPolicy.chunkTokens));
    let merges = 0;
    for (let level = chunks; level >= segmentPolicy.fanout; level = Math.floor(level / 2)) merges += Math.floor(level / (segmentPolicy.fanout / 2)) - 1;
    return { session, rows: rows.length, tokens, chunks, merges: Math.max(0, merges) };
  });
  const chunkBody = { model: 'deepseek-flash', messages: [{ role: 'user', content: '字'.repeat(Math.round((segmentPolicy.chunkTokens + 900) * 1.6)) }], max_tokens: targetTokens(0) * 4 };
  const mergeBody = { model: 'deepseek-flash', messages: [{ role: 'user', content: '字'.repeat(Math.round((3 * targetTokens(1) + 400) * 1.6)) }], max_tokens: targetTokens(1) * 4 };
  const url = 'https://api.deepseek.com/chat/completions';
  const chunks = plan.reduce((sum, item) => sum + item.chunks, 0), merges = plan.reduce((sum, item) => sum + item.merges, 0);
  const worstCny = chunks * estimateRequest(url, chunkBody) + merges * estimateRequest(url, mergeBody);
  console.info(`计划：${plan.length} 个会话，约 ${chunks} 次分段请求、${merges} 次合并请求；按最坏情况（全部未命中缓存、输出到上限）约 ¥${worstCny.toFixed(3)}`);
  for (const item of plan) console.info(`  ${item.session.slice(0, 60)} · ${item.rows} 条 · ${item.tokens} Token · ${item.chunks} 段`);
  if (dry) { repository.close(); return { dry: true, plan, chunks, merges, worstCny, legacy }; }

  const started = Date.now();
  let jobs = 0;
  for (; jobs < maxJobs; jobs++) {
    const job = worker.next();
    if (!job) break;
    await worker.run(job);
  }
  const sessions = [...allowed].map(session => {
    const active = repository.segments.active(session), all = repository.segments.timeline(session, 10000);
    const levels: Record<number, number> = {};
    for (const segment of active) levels[segment.level] = (levels[segment.level] ?? 0) + 1;
    const level0 = all.filter(segment => segment.level === 0 && segment.state === 'ready');
    return { session, origin: repository.segments.origin(session), watermark: repository.segments.watermark(session), levels,
      injectedTokens: active.reduce((sum, segment) => sum + segment.tokens, 0), failed: all.filter(segment => segment.state === 'failed').length,
      level0Tokens: { min: Math.min(...level0.map(segment => segment.tokens)), max: Math.max(...level0.map(segment => segment.tokens)),
        mean: level0.length ? Math.round(level0.reduce((sum, segment) => sum + segment.tokens, 0) / level0.length) : 0 },
      overTarget: all.filter(segment => segment.tokens > targetTokens(segment.level)).length,
      legacy: legacy.find(item => item.session === session) ?? null,
      active: active.map(segment => ({ level: segment.level, from: segment.from, through: segment.through, tokens: segment.tokens, state: segment.state, body: segment.body })) };
  });
  repository.close();
  return { jobs, durationMs: Date.now() - started, sessions, failures: events.filter(event => event.code === 'memory_segment_failed'),
    discarded: events.filter(event => event.code === 'memory_segment_discarded').length, plan };
}

/** The legacy single rolling summaries, kept in data/eval for before/after comparison; the migration drops their tables. */
function exportLegacy(): { session: string; through: number; chars: number; tokens: number }[] {
  const db = new DatabaseSync(join(snapshotRoot, 'xiaolang.sqlite'), { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_summaries'").get()) return [];
    const rows = db.prepare('SELECT session,through,body,updated FROM memory_summaries').all();
    const path = join(evalRoot, 'legacy-summaries.jsonl');
    if (!existsSync(path)) writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
    return rows.map(row => ({ session: String(row.session), through: Number(row.through), chars: String(row.body).length, tokens: textTokens(String(row.body)) }));
  } finally { db.close(); }
}
