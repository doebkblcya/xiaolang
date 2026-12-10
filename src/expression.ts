import type { DatabaseSync } from 'node:sqlite';
import type { ChatRecord, Message, Segment } from './contracts.js';

/**
 * Expression learning from real people (Docs/重构方案.md §7, Docs/模块/表达.md). Two things are kept per group, both
 * derived by code from human messages and never written by a model:
 *
 * - **Exemplars**: "situation → response" pairs. The response is a short human message; the situation is the message it
 *   quotes, or else the message right before it from someone else. Situations are embedded, and each reply retrieves the
 *   pairs whose situation is nearest to the current message.
 * - **Form statistics**: length quantiles and punctuation habits of the group's recent human messages, given to the model
 *   as numbers rather than adjectives.
 */
export interface ExpressionPair { seq: number; session: string; sender: string; contextSeq: number; context: string; reply: string; time: number; blocked: boolean }
export interface FormStats { messages: number; median: number; p75: number; periodRate: number; commaRate: number }

/** Longest human message used as a response exemplar (characters). */
export const exemplarMaxChars = 60;
const contextMaxChars = 100;
/** A message counts as a response to the one right before it only within this time. */
const adjacentMs = 10 * 60_000;
const statsWindow = 1000;
const qqToken = /<@!?[A-Za-z0-9_-]{1,128}>|<faceType=\d+,faceId="\d+"(?:,ext="[^"<>\r\n]{0,8192}")?>/g;
const plainKinds = new Set<Segment['type']>(['text', 'mention', 'reply']);

/** Visible words of a message: its text segments, without mentions, QQ face tokens or quotes. Empty when it carries anything else. */
export function plainText(segments: Segment[]): string {
  if (!segments.every(part => plainKinds.has(part.type))) return '';
  return segments.map(part => part.type === 'text' ? part.text : '').join('').replace(qqToken, '').replace(/\s+/g, ' ').trim();
}
const chars = (text: string) => Array.from(text.replace(/\s+/g, '')).length;
/**
 * Commands, links, messages without a single letter or CJK character, and template lines that start with a short label
 * and a colon ("正在下载: …", "任务2：…", usually scripts posting from a person's account) are not speech.
 */
function speech(text: string): boolean {
  return !!text && !/^[/!！#]/.test(text) && !/https?:\/\/|www\./i.test(text) && /[\p{L}\p{N}]/u.test(text) && !/^[^\s:：，,。]{1,8}[:：]/.test(text);
}

export function createExpressionTables(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS expression_lines(seq INTEGER PRIMARY KEY, session TEXT NOT NULL, chars INTEGER NOT NULL, period INTEGER NOT NULL, comma INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS expression_lines_session ON expression_lines(session, seq);
    CREATE TABLE IF NOT EXISTS expression_pairs(seq INTEGER PRIMARY KEY, session TEXT NOT NULL, sender TEXT NOT NULL, context_seq INTEGER NOT NULL,
      context TEXT NOT NULL, reply TEXT NOT NULL, time INTEGER NOT NULL, vector BLOB, blocked INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS expression_pairs_session ON expression_pairs(session, seq);
    CREATE INDEX IF NOT EXISTS expression_pairs_context ON expression_pairs(context_seq);`);
}

/** Text of a record as a situation: what a human wrote (without quotes or tokens), or what Xiaolang said. */
function situation(row: ChatRecord): string {
  const text = row.direction === 'out' ? row.text.replace(/\s+/g, ' ').trim() : plainText(row.message.segments);
  return Array.from(text).slice(0, contextMaxChars).join('');
}
const speaker = (row: ChatRecord) => row.direction === 'out' ? 'xiaolang' : row.message.sender;

/**
 * Indexes records in seq order. `previous` holds the last record per session from earlier calls so pairs can span batches;
 * `lookup` resolves a quoted message. Messages from bots and excluded senders are neither responses nor statistics.
 */
export function indexRecords(db: DatabaseSync, rows: ChatRecord[], previous: Map<string, ChatRecord>, lookup: (seq: number) => ChatRecord | undefined,
  allowed: (row: ChatRecord) => boolean): number {
  const line = db.prepare('INSERT OR IGNORE INTO expression_lines VALUES (?,?,?,?,?)');
  const pair = db.prepare('INSERT OR IGNORE INTO expression_pairs(seq,session,sender,context_seq,context,reply,time) VALUES (?,?,?,?,?,?,?)');
  let added = 0;
  for (const row of rows) {
    const before = previous.get(row.session);
    previous.set(row.session, row);
    if (row.direction !== 'in' || !allowed(row)) continue;
    const text = plainText(row.message.segments);
    if (!speech(text)) continue;
    line.run(row.seq, row.session, chars(text), /(?<!。)。$/.test(text) ? 1 : 0, /[，,]/.test(text) ? 1 : 0);
    if (chars(text) > exemplarMaxChars) continue;
    const quoted = row.message.segments.find((part): part is Extract<Segment, { type: 'reply' }> => part.type === 'reply' && part.seq !== undefined);
    const source = quoted ? lookup(quoted.seq!) : before && speaker(before) !== row.message.sender && row.message.time - before.message.time <= adjacentMs ? before : undefined;
    if (!source || source.session !== row.session || (source.direction === 'in' && !allowed(source))) continue;
    const context = situation(source);
    if (!context || context === text) continue;
    pair.run(row.seq, row.session, row.message.sender, source.seq, context, text, row.message.time);
    added++;
  }
  return added;
}

const quantile = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
export function formStats(db: DatabaseSync, session: string): FormStats | undefined {
  const rows = db.prepare('SELECT chars, period, comma FROM expression_lines WHERE session=? ORDER BY seq DESC LIMIT ?').all(session, statsWindow);
  if (rows.length < 100) return undefined;
  const lengths = rows.map(row => Number(row.chars)).sort((a, b) => a - b);
  const rate = (key: string) => Math.round(rows.filter(row => Number(row[key])).length / rows.length * 100);
  return { messages: rows.length, median: quantile(lengths, 0.5), p75: quantile(lengths, 0.75), periodRate: rate('period'), commaRate: rate('comma') };
}
export function statsLine(stats: FormStats): string {
  return `[本群说话习惯：代码统计最近 ${stats.messages} 条群友消息]\n一条消息中位数 ${stats.median} 个字，四分之三不超过 ${stats.p75} 个字；${stats.periodRate}% 以句号结尾，${stats.commaRate}% 带逗号。小狼平时照这个长短和习惯说话，要讲清楚一件事时可以长一些，或分成几句。`;
}

const cosine = (a: Float32Array, b: Float32Array) => { let dot = 0; for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!; return dot; };
export const packVector = (vector: number[]) => new Uint8Array(new Float32Array(normalize(vector)).buffer);
function normalize(vector: number[]): number[] { const norm = Math.hypot(...vector) || 1; return vector.map(value => value / norm); }
const unpack = (blob: unknown) => { const bytes = blob as Uint8Array; return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)); };
const pairOf = (row: Record<string, unknown>): ExpressionPair => ({ seq: Number(row.seq), session: String(row.session), sender: String(row.sender), contextSeq: Number(row.context_seq),
  context: String(row.context), reply: String(row.reply), time: Number(row.time), blocked: !!row.blocked });

/**
 * In-memory vectors of one database's exemplars, per session. A session reloads when its row count or seq sum changes,
 * which also covers deletions made through another connection; texts are always read back from the table, so a deleted
 * pair is never shown even before the reload.
 */
export class ExemplarIndex {
  private cache = new Map<string, { signature: string; seqs: number[]; vectors: Float32Array[] }>();
  constructor(private db: DatabaseSync) {}
  private load(session: string) {
    const signature = JSON.stringify(Object.values(this.db.prepare('SELECT count(*) AS n, total(seq) AS s FROM expression_pairs WHERE session=? AND vector IS NOT NULL').get(session)!));
    const cached = this.cache.get(session);
    if (cached?.signature === signature) return cached;
    const rows = this.db.prepare('SELECT seq, vector FROM expression_pairs WHERE session=? AND vector IS NOT NULL').all(session);
    const loaded = { signature, seqs: rows.map(row => Number(row.seq)), vectors: rows.map(row => unpack(row.vector)) };
    this.cache.set(session, loaded);
    return loaded;
  }
  /**
   * Nearest pairs to `vector` in the session, at most `perSender` from one person and none with the same response twice.
   * `before`: only pairs older than this seq (recent ones are already in the chat history the model sees).
   */
  nearest(session: string, vector: number[], options: { limit: number; before: number; allowed: (pair: ExpressionPair) => boolean; perSender?: number }): { pair: ExpressionPair; similarity: number }[] {
    const { seqs, vectors } = this.load(session), query = new Float32Array(normalize(vector));
    const scored = seqs.map((seq, index) => ({ seq, similarity: cosine(query, vectors[index]!) })).filter(entry => entry.seq < options.before).sort((a, b) => b.similarity - a.similarity);
    const read = this.db.prepare('SELECT * FROM expression_pairs WHERE seq=? AND blocked=0');
    const picked: { pair: ExpressionPair; similarity: number }[] = [], senders = new Map<string, number>(), replies = new Set<string>();
    for (const entry of scored) {
      if (picked.length >= options.limit) break;
      const row = read.get(entry.seq);
      if (!row) continue;
      const pair = pairOf(row);
      if (!options.allowed(pair) || replies.has(pair.reply) || (senders.get(pair.sender) ?? 0) >= (options.perSender ?? 2)) continue;
      picked.push({ pair, similarity: entry.similarity }); senders.set(pair.sender, (senders.get(pair.sender) ?? 0) + 1); replies.add(pair.reply);
    }
    return picked;
  }
}
export function exemplarLines(pairs: ExpressionPair[]): string {
  return `[群友在相似情境下的真实说法：只学长短、语气和用词，不照抄内容，也不是事实或小狼的经历]\n${pairs.map(pair => `「${pair.context}」→「${pair.reply}」`).join('\n')}`;
}
/** Pairs whose response or situation came from these messages. */
export function forgetExpression(db: DatabaseSync, seqs: Iterable<number>): void {
  const pairs = db.prepare('DELETE FROM expression_pairs WHERE seq=? OR context_seq=?'), lines = db.prepare('DELETE FROM expression_lines WHERE seq=?');
  for (const seq of seqs) { pairs.run(seq, seq); lines.run(seq); }
}
export function listPairs(db: DatabaseSync, options: { query?: string; session?: string; blocked?: boolean; before?: number; limit?: number }): ExpressionPair[] {
  const where = ['1=1'], args: (string | number)[] = [];
  if (options.query) { where.push('(reply LIKE ? OR context LIKE ?)'); args.push(`%${options.query}%`, `%${options.query}%`); }
  if (options.session) { where.push('session=?'); args.push(options.session); }
  if (options.blocked !== undefined) { where.push('blocked=?'); args.push(options.blocked ? 1 : 0); }
  if (options.before) { where.push('seq<?'); args.push(options.before); }
  return db.prepare(`SELECT * FROM expression_pairs WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`).all(...args, options.limit ?? 50).map(pairOf);
}
/** The message a reply is looking at, for retrieving exemplars: its own words, or the quoted ones when it says almost nothing. */
export function situationOf(message: Message, before?: ChatRecord): string {
  const own = plainText(message.segments.filter(part => part.type !== 'reply')) || message.text.replace(/\s+/g, ' ').trim();
  const quote = message.segments.flatMap(part => part.type === 'reply' && part.segments?.length ? [plainText(part.segments)] : []).join(' ');
  const text = chars(own) >= 4 ? own : [quote || (before ? situation(before) : ''), own].filter(Boolean).join(' ');
  return Array.from(text).slice(0, contextMaxChars).join('');
}
