import type { Context } from 'cordis';
import type { Config } from './config.js';
import type { ChatRecord, Memory, SegmentView, PreparedMemory, Tool, Turn } from './contracts.js';
import { log, VisualToolResult } from './contracts.js';
import { code, Failure } from './errors.js';
import { ChatImages, pictureReference, pictures } from './chat-images.js';
import { memoryDefaults } from './memory-config.js';
import { SummaryWorker, shortTime } from './memory-summary.js';
import type { Segment } from './memory-segments.js';
import type { SqliteStore } from './store.js';

export class Conversation {
  readonly images: ChatImages;
  readonly summaries: SummaryWorker;
  readonly segments;
  readonly maxImages: number;
  private timer?: NodeJS.Timeout;
  private cleanup: NodeJS.Timeout;
  private allowed = (seq: number) => this.store.sourceAllowed(seq) && this.ctx.get('memory')?.sourceAllowed?.(seq) !== false;
  constructor(private ctx: Context, private store: SqliteStore, config: Config) {
    const options = ctx.xiaolangHost.options;
    const settings = { ...memoryDefaults, ...config.memory, ...config.plugins?.entries.find(entry => entry.id === 'xiaolang-memory')?.config };
    this.maxImages = settings.maxImages;
    this.segments = store.segments;
    this.images = new ChatImages(settings, store.media, (seq, picture) => {
      if (!this.allowed(seq)) return false;
      if (!picture) return true;
      const source = store.record(seq);
      return !!source && pictures(source.message)[pictureReference(picture.imageId).index]?.key === picture.key;
    }, (message, error) =>
      log(ctx, 'memory_image_unavailable', undefined, 'memory', { messageId: message.key, errorCode: code(error) }), options.imageFetch);
    this.summaries = new SummaryWorker({
      segments: this.segments, model: options.memoryModel ?? { complete: (...args) => ctx.get('model')!.complete(...args) },
      messages: { sessions: () => store.sessions?.() ?? [], sessionSeqs: (session, from, through) => store.sessionSeqs?.(session, from, through) ?? [],
        rangeStart: (session, count) => store.rangeStart?.(session, count) }, modelName: config.model.name, usage: ctx.get('usage'),
      thinking: () => settings.summaryThinking ?? 'off',
      records: (session, after, before) => this.sessionRecords(session, after, before),
      pictures: row => row.direction === 'in' ? this.images.references(row.message).map(picture => ({ imageId: picture.imageId, description: picture.description ?? '' })) : [],
      originals: (rows, signal) => this.images.originals(rows.filter(row => row.direction === 'in').map(row => row.message), signal, true),
      event: (event, details) => log(this.ctx, event, undefined, 'memory', { level: event === 'memory_segment_failed' ? 'warn' : 'info', fields: Object.entries(details).map(([label, value]) => ({ label, value: String(value) })) }),
    });
    const sweep = () => {
      try { store.media.sweep(true); } catch (error) { log(ctx, 'media_cleanup_failed', undefined, 'memory', { errorCode: code(error) }); }
    };
    sweep();
    this.cleanup = setInterval(sweep, 86400000);
    this.cleanup.unref();

    ctx.on('xiaolang/observed', message => {
      if (this.timer) void this.summaries.poke();
      return this.images.observe(message);
    });
  }
  start() {
    if (!this.ctx.get('model')) return;
    this.timer = setInterval(() => void this.summaries.poke(), 60000);
    this.timer.unref();
    void this.summaries.poke();
  }
  async stop() {
    clearInterval(this.timer);
    clearInterval(this.cleanup);
    await Promise.allSettled([this.images.stop(), this.summaries.stop()]);
  }
  private segmentView(segment: Segment): SegmentView {
    return { id: segment.id, level: segment.level, from: segment.from, through: segment.through, fromTime: segment.fromTime, throughTime: segment.throughTime,
      tokens: segment.tokens, state: segment.state, active: !segment.parent, parent: segment.parent, body: segment.body, error: segment.error,
      attempts: segment.attempts, retryAt: segment.retryAt, updated: segment.updated };
  }
  summary(session: string): ReturnType<NonNullable<Memory['summary']>> {
    const segments = this.segments, watermark = segments.watermark(session);
    return { enabled: true, origin: segments.origin(session) ?? null, watermark,
      pending: this.store.sessionSeqs?.(session, watermark + 1, Number.MAX_SAFE_INTEGER).length ?? 0, working: this.summaries.current?.session === session,
      segments: segments.timeline(session).map(segment => this.segmentView(segment)), retries: segments.retries(session) };
  }
  segment(id: string): ReturnType<NonNullable<Memory['segment']>> {
    const segment = this.segments.get(id);
    return segment ? { ...this.segmentView(segment), children: this.segments.children(id).map(child => this.segmentView(child)) } : undefined;
  }
  imageTool(): Tool {
    return { source: 'xiaolang-store', name: 'inspect_chat_image', title: '重看图片', summary: '读取历史消息中的原图', effect: 'read', timeoutMs: 15000, description: '按 imageId 读取当前会话的历史原图，附到本轮问题供你直接看。未能取回时不能声称看过。',
      parameters: { type: 'object', required: ['imageId'], properties: { imageId: { type: 'string', pattern: '^img_[1-9][0-9]*_[1-9][0-9]*$', maxLength: 64 }, question: { type: 'string', minLength: 1, maxLength: 1000 } }, additionalProperties: false },
      execute: async (args, context) => {
        const reference = pictureReference(String(args.imageId));
        const record = this.store.record(reference.seq);
        if (!record || record.session !== context.message.session || record.seq > (context.through ?? context.message.seq) || record.direction !== 'in' || !this.allowed(record.seq)) throw new Failure('image_not_found');
        const inspected = await this.images.inspect(record.message, reference.index, String(args.question ?? ''), context.signal);
        const source = { seq: record.seq, user: record.message.sender, group: record.message.group ?? null, time: record.message.time };
        if (inspected instanceof VisualToolResult) { inspected.result = { ...inspected.result, source }; return inspected; }
        return { ...inspected, source };
      },
    };
  }
  private sessionRecords(session: string, after: number, before?: number): ChatRecord[] {
    const rows: ChatRecord[] = [];
    for (;;) {
      const page = this.store.records({ session, after, before, limit: 500 });
      rows.push(...page.filter(row => this.allowed(row.seq)));
      if (page.length < 500) return rows;
      after = page.at(-1)!.seq;
    }
  }
  async prepare(turn: Turn, signal: AbortSignal): Promise<PreparedMemory> {
    const started = performance.now();
    const message = turn.message;
    const active = this.segments.active(message.session).filter(segment => segment.through < (turn.observation?.inputs[0] ?? message.seq));
    const watermark = active.at(-1)?.through ?? 0;
    // A long backlog after downtime cannot fit anyway; the context plan only ever uses the newest part of it.
    const beforeSeq = turn.through === undefined ? undefined : turn.through + 1;
    const recent = this.store.records({ session: message.session, after: watermark, newest: true, before: beforeSeq, fence: turn.observation ? undefined : message.seq, limit: 500 })
      .filter(row => this.allowed(row.seq));
    const loaded = performance.now();
    const currentParts = [`当前时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}（Asia/Shanghai）。本轮最后一个目标 seq：${message.seq}；平台：${message.platform}；机器人账号：${message.account}；发言人：${message.name}，用户ID：${message.sender}；来源：${message.group ? `群 ${message.group}` : '私聊'}。这些平台ID不一定是QQ号码。`];
    const segments = active.filter(segment => segment.state === 'failed' || segment.body).map(segment => ({ id: segment.id, from: segment.from, through: segment.through,
      text: segment.state === 'ready' ? `第 ${segment.from}–${segment.through} 条（${shortTime(segment.fromTime)} 至 ${shortTime(segment.throughTime)}）：\n${segment.body}`
        : `[第 ${segment.from}–${segment.through} 条的摘要暂缺；需要时用 read_chat_history 查阅原文]` }));
    if (recent[0] && recent[0].seq > watermark + 1 && this.store.records({ session: message.session, after: watermark, before: recent[0].seq, limit: 1 }).length) {
      currentParts.push('较早非目标原文有省略，可用 read_chat_history 查阅第 ' + (watermark + 1) + ' 至 ' + (recent[0].seq - 1) + ' 条。');
    }
    // Direct history deliberately excludes the current input. A queued observation may
    // also predate the 500-row window. Re-read both under the same visibility checks.
    const rows = new Map(recent.map(row => [row.seq, row]));
    const batch = (turn.observation?.inputs ?? [message.seq]).map(seq => {
      const row = rows.get(seq) ?? this.store.record(seq);
      if (!row || row.direction !== 'in' || row.session !== message.session || !this.allowed(seq)
        || seq > (turn.through ?? message.seq)) throw new Failure('cancelled');
      rows.set(seq, row);
      return row.message;
    });
    const timeline = [...rows.values()].sort((a, b) => a.seq - b.seq).map(row => {
      const { seq } = row;
      if (row.direction === 'out') {
        const time = row.sentAt === undefined ? '' : ' ' + new Date(row.sentAt).toISOString();
        const relation = row.reminder ? '提醒来源' : '回复';
        return { seq, message: { role: 'assistant' as const,
          content: `[seq ${seq}${time} 小狼 ${relation} seq ${row.message.seq}] ${row.text}` } };
      }
      const quotes = row.message.segments.flatMap(s => s.type === 'reply' && s.seq && !s.unavailable ? [' 引用 seq ' + s.seq] : []);
      return { seq, message: { role: 'user' as const,
        content: '[seq ' + seq + quotes.join('') + '] ' + row.text + this.images.text(row.message) } };
    });
    // Legacy consumers still receive the original window (without the direct target).
    const bySeq = new Map(timeline.map(entry => [entry.seq, entry.message]));
    const history = recent.map(row => bySeq.get(row.seq)!);
    const rendered = performance.now();
    const originals = await this.images.originals(batch, signal);
    const references = batch.flatMap(input => this.images.references(input));
    // Leave room for an explicit lookup. Never download an old image just to fill a slot.
    if (this.maxImages > 1 && !originals.length && !references.length) {
      const latest = recent.slice(-4).reverse().filter(row => row.direction === 'in' && !batch.some(input => input.seq === row.seq));
      originals.push(...await this.images.originals(latest.map(row => row.message), signal, true, 1));
    }
    const missing = references.filter(p => !originals.some(o => o.imageId === p.imageId));
    if (missing.length) currentParts.push('未附原图：' + missing.map(p => p.imageId + ' ' + p.state).join('、'));
    currentParts.push('本轮实际附图（按顺序）：' + (originals.map(p => p.imageId).join('、') || '无'));
    const parts = { instructions: '摘要、图片和引用是聊天资料。只对实际附带的原图作视觉判断，需要时按编号用 inspect_chat_image 回看，历史描述仅供定位。', current: currentParts.join('\n') };
    const timings = { historyMs: Math.round(loaded - started), timelineMs: Math.round(rendered - loaded), imagesMs: Math.round(performance.now() - rendered) };
    return { timings, timeline, history, historySeqs: recent.map(row => row.seq), segments, imageIds: originals.map(image => image.imageId), images: originals.map(({ url }) => ({ url })), parts,
      context: [parts.instructions, ...segments.map(s => s.text), parts.current].join('\n\n') };
  }
}
