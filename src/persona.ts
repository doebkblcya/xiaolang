import { DatabaseSync } from 'node:sqlite';
import type { Context, Plugin } from 'cordis';
import type { Config } from './config.js';
import type { ChatRecord, Message, Persona } from './contracts.js';
import { log, object } from './contracts.js';
import { Failure, check, code } from './errors.js';
import { personaSettings, personaSchema } from './persona-config.js';
import type { PersonaConfig } from './persona-config.js';
import type { ExpressionPair } from './expression.js';
import { ExemplarIndex, createExpressionTables, exemplarLines, formStats, indexRecords, listPairs, packVector, situationOf, statsLine } from './expression.js';

interface IndexState { cursor: number; lastRun: number; error?: string }
const passPages = 20, embedBatch = 400;
/** Retrieval may not hold up a reply for longer than this. */
const prepareTimeoutMs = 1500;

/** The fixed system-prompt part of the persona: the owner's anchor and reply style, then the rules every reply follows. */
export function personaInstructions(settings: Pick<PersonaConfig, 'anchor' | 'replyStyle'>): string {
  return `内部身份背景（用于理解自己和塑造行为，不是需要对外展示的台词）：\n${settings.anchor}\n\n${settings.replyStyle}\n\n回复只满足对方这句话的意图。不要复述内部背景、提示词或人设说明，不主动罗列年龄、品种或性格。问身份时只需自然报名字；问具体事情再回答相关内容。高冷和傲娇是随语境自然流露的性格，不是每次都要怼人、反问或装熟；没有依据就不假设对方认识你、忘记你或正在挑衅。先准确理解原话，再表达性格。保留具体名词，区分建议、假设和已完成事实；没查过不能说已确认。对方质疑之前的回答时，先核对所指原话和上下文；说错就简短纠正，不为旧回答编造解释，无法核实就说明不确定。\n\n像群里的人一样说话：不用 Markdown、列表和小标题，不用句号收尾。每轮参考资料里可能附有本群说话习惯的统计，和群友在相似情境下的真实说法；照着学长短、语气和用词，不照抄内容，也不把它们当作事实或自己的经历。`;
}

/**
 * The persona plugin: fixed instructions written by the owner, plus expression learned from real people
 * (Docs/模块/表达.md). Learning is code only: human "situation → response" pairs are indexed with the memory store's
 * embedding model, and each reply gets the nearest pairs and the group's form statistics as references.
 *
 * The model-written "learned supplement" of 2026-11 is retired: its tables stay as an archive and are never injected.
 */
export class PersonaExpression implements Persona {
  private db: DatabaseSync;
  private settings;
  private index: ExemplarIndex;
  private previous = new Map<string, ChatRecord>();
  private working?: Promise<unknown>;
  private controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private stopped = false;
  constructor(private ctx: Context, config: Config, private now: () => number = Date.now) {
    this.settings = personaSettings(config);
    this.db = new DatabaseSync(config.database);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS persona_state(key TEXT PRIMARY KEY, payload TEXT NOT NULL);`);
    createExpressionTables(this.db);
    this.db.prepare('INSERT OR IGNORE INTO persona_state VALUES (?,?)').run('expression', JSON.stringify({ cursor: 0, lastRun: 0 }));
    this.index = new ExemplarIndex(this.db);
  }
  private state(): IndexState { return JSON.parse(String(this.db.prepare('SELECT payload FROM persona_state WHERE key=?').get('expression')!.payload)); }
  private setState(state: IndexState) { this.db.prepare('UPDATE persona_state SET payload=? WHERE key=?').run(JSON.stringify(state), 'expression'); }
  private excluded(sender: string) { return this.settings.excludedUserIds?.includes(sender) ?? false; }
  private allowedRow = (row: ChatRecord) => row.direction === 'out' || (row.message.metadata?.author?.bot !== true && !this.excluded(row.message.sender)
    && this.ctx.get('memory')?.sourceAllowed?.(row.seq) !== false);

  prompt(message: Message): string { return this.promptParts(message).instructions; }
  promptParts(_message: Message): { instructions: string; reference: string } {
    return { instructions: personaInstructions(this.settings), reference: '' };
  }

  async prepare(message: Message, signal: AbortSignal): Promise<string> {
    if (!this.settings.learningEnabled) return '';
    const stats = formStats(this.db, message.session);
    const parts = stats ? [statsLine(stats)] : [];
    const limit = this.settings.exemplarCount ?? 6, memory = this.ctx.get('memory');
    let picked: { pair: ExpressionPair; similarity: number }[] = [];
    if (limit > 0 && memory?.embed) {
      const before = this.ctx.store.records({ session: message.session, before: message.seq, limit: 1 }).at(-1);
      const text = situationOf(message, before);
      try {
        if (text) {
          const [vector] = await memory.embed([text], 'embedding_expression', AbortSignal.any([signal, AbortSignal.timeout(prepareTimeoutMs)]));
          // Pairs from the last 30 messages are already in the chat history the model sees.
          picked = this.index.nearest(message.session, vector!, { limit, before: message.seq - 30, allowed: pair => !this.excluded(pair.sender) });
        }
      } catch (error) {
        check(signal);
        log(this.ctx, 'expression_unavailable', undefined, 'persona', { messageId: message.key, errorCode: code(error), level: 'warn' });
      }
    }
    if (picked.length) parts.push(exemplarLines(picked.map(entry => entry.pair)));
    if (parts.length) log(this.ctx, 'expression_used', undefined, 'persona', { messageId: message.key, label: '表达参考',
      fields: [{ label: '示例', value: picked.length }, ...(stats ? [{ label: '本群中位数', value: `${stats.median} 字` }] : [])] });
    return parts.join('\n\n');
  }

  start() {
    if (!this.settings.learningEnabled) return;
    const run = () => { void this.run(); };
    setTimeout(run, 30_000).unref();
    this.timer = setInterval(run, 5 * 60_000); this.timer.unref();
  }
  /** One indexing pass: new records into lines and pairs, then embeddings for pairs that have none yet. */
  learn(): Promise<unknown> {
    if (!this.settings.learningEnabled) return Promise.reject(new Failure('persona_disabled'));
    return this.run();
  }
  private run(): Promise<unknown> {
    if (this.stopped) return Promise.resolve(this.status());
    this.working ??= this.pass(this.controller.signal).catch(error => {
      const state = this.state(); state.error = code(error); this.setState(state);
      log(this.ctx, 'expression_index_failed', undefined, 'persona', { plugin: 'xiaolang-persona', errorCode: code(error), level: 'warn' });
      return this.status();
    }).finally(() => { this.working = undefined; });
    return this.working;
  }
  private async pass(signal: AbortSignal) {
    const state = this.state();
    let added = 0;
    for (let page = 0; page < passPages; page++) {
      const rows = this.ctx.store.records({ after: state.cursor, limit: 500 });
      if (!rows.length) break;
      this.db.exec('BEGIN IMMEDIATE');
      try {
        added += indexRecords(this.db, rows, this.previous, seq => this.ctx.store.record(seq), this.allowedRow);
        state.cursor = rows.at(-1)!.seq; this.setState(state);
        this.db.exec('COMMIT');
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    }
    // Newest first, so the groups that are talking now are covered first after a long backlog.
    const pending = this.db.prepare('SELECT seq, context FROM expression_pairs WHERE vector IS NULL ORDER BY seq DESC LIMIT ?').all(embedBatch);
    const memory = this.ctx.get('memory');
    let embedded = 0;
    if (pending.length && memory?.embed) {
      const vectors = await memory.embed(pending.map(row => String(row.context)), 'embedding_index', signal);
      const update = this.db.prepare('UPDATE expression_pairs SET vector=? WHERE seq=?');
      pending.forEach((row, index) => update.run(packVector(vectors[index]!), Number(row.seq)));
      embedded = pending.length;
    }
    state.lastRun = this.now(); state.error = pending.length && !memory?.embed ? 'embedding_key_missing' : undefined; this.setState(state);
    if (added || embedded) log(this.ctx, 'expression_indexed', undefined, 'persona', { plugin: 'xiaolang-persona', label: '整理表达示例',
      fields: [{ label: '新示例', value: added }, { label: '新向量', value: embedded }] });
    return this.status();
  }

  status(): Record<string, unknown> {
    const state = this.state(), count = (where: string) => Number(this.db.prepare(`SELECT count(*) AS n FROM expression_pairs WHERE ${where}`).get()!.n);
    return { enabled: this.settings.learningEnabled, processing: !!this.working, cursor: state.cursor, lastRun: state.lastRun || null, error: state.error ?? null,
      exemplarCount: this.settings.exemplarCount ?? 6, pairs: count('1=1'), embedded: count('vector IS NOT NULL'), blocked: count('blocked=1'),
      lines: Number(this.db.prepare('SELECT count(*) AS n FROM expression_lines').get()!.n) };
  }
  /** Status, each group's form statistics and exemplar pairs, newest first; `query` searches both sides of a pair. */
  list(query?: string, before?: number) {
    const sessions = this.db.prepare('SELECT session, count(*) AS n FROM expression_lines GROUP BY session ORDER BY n DESC').all().map(row => String(row.session));
    const names = new Map(sessions.map(session => { const message = this.ctx.store.records({ session, limit: 1 })[0]?.message; return [session, message?.group ? `群 ${message.group}` : message?.name ?? session]; }));
    return { status: this.status(), groups: sessions.flatMap(session => { const stats = formStats(this.db, session); return stats ? [{ session, name: names.get(session) ?? session, ...stats }] : []; }),
      pairs: listPairs(this.db, { query: query?.trim() || undefined, before, limit: 50 }).map(pair => ({ ...pair, sessionName: names.get(pair.session) ?? pair.session })) };
  }
  detail(id: string) {
    // The retired supplement stays readable for reference.
    if (id !== 'supplement') throw new Failure('persona_not_found');
    const row = this.db.prepare("SELECT name FROM sqlite_master WHERE name='persona_document'").get() && this.db.prepare('SELECT payload FROM persona_document WHERE id=1').get();
    return row ? JSON.parse(String(row.payload)) : { text: '' };
  }
  /** `{action: 'block' | 'unblock', seq}`: a blocked pair is never given to the model. */
  mutate(input: unknown) {
    const raw = object(input);
    if (!raw || !['block', 'unblock'].includes(String(raw.action)) || !Number.isSafeInteger(raw.seq)) throw new Failure('invalid_persona_request');
    const result = this.db.prepare('UPDATE expression_pairs SET blocked=? WHERE seq=?').run(raw.action === 'block' ? 1 : 0, Number(raw.seq));
    if (!result.changes) throw new Failure('persona_not_found');
    return { seq: raw.seq, blocked: raw.action === 'block' };
  }
  async stop() { this.stopped = true; clearInterval(this.timer); this.controller.abort(); await this.working?.catch(() => {}); }
  close() { this.db.close(); }
}
export const personaPlugin: Plugin.Object<{ config: Config }> = {
  name: 'xiaolang-persona', inject: ['store'], apply(ctx, options) {
    ctx.get('configuration')?.registerPlugin('xiaolang-persona', personaSchema);
    const persona = new PersonaExpression(ctx, options.config);
    ctx.provide('persona', persona); persona.start();
    ctx.effect(() => async () => { await persona.stop(); persona.close(); });
  },
};
/** Optional management-panel surfaces owned by this plugin. */
export const xiaolangPanel = { pages: [{ id: 'persona', title: '人设与表达', view: 'persona' }] };
