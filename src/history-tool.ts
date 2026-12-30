import type { Context } from 'cordis';
import type { ChatRecord, Tool } from './contracts.js';
import { imageSegments } from './messages.js';

/** Models often pass Unix seconds; as milliseconds they would silently match nothing. */
const milliseconds = (value: unknown) => value === undefined ? undefined : Number(value) < 1e11 ? Number(value) * 1000 : Number(value);

/** Browsing raw messages belongs to the session, including when long-term memory is disabled. */
export function historyTool(ctx: Context): Tool {
  return {
    source: 'xiaolang-store', name: 'read_chat_history', title: '聊天原文', summary: '查阅当前会话的消息',
    effect: 'read', description: '查当前会话截至本轮开始时的原文。搜到线索后单独传 seq 定位前后文，核对上下文和说话人，count 指窗口大小。也可按关键词（空格分隔，全部包含）、发言人 ID、方向、起止时间（毫秒时间戳）搜索，使用 before 翻页。省略参数查看最近的消息。',
    parameters: { type: 'object', additionalProperties: false, properties: {
      query: { type: 'string', minLength: 1, maxLength: 200 }, sender: { type: 'string', minLength: 1, maxLength: 128 },
      direction: { enum: ['in', 'out'] }, fromTime: { type: 'integer', minimum: 0 }, toTime: { type: 'integer', minimum: 0 },
      before: { type: 'integer', minimum: 1 }, seq: { type: 'integer', minimum: 1 }, count: { type: 'integer', minimum: 1, maximum: 20 },
    } },
    async execute(args, { message, through = message.seq }) {
      const { session } = message;
      const store = ctx.get('store')!;
      const memory = ctx.get('memory');
      const images = ctx.get('conversation')?.images;
      const visible = (seq: number) => store.sourceAllowed(seq) && memory?.sourceAllowed?.(seq) !== false;
      const count = Number(args.count ?? 6);
      const center = Number(args.seq);
      const before = Math.min(through + 1, Number(args.before ?? through + 1));
      const describe = (row: ChatRecord) => ({
        seq: row.seq, direction: row.direction, platform: message.platform, account: message.account, group: message.group ?? null,
        user: row.direction === 'in' ? row.message.sender : message.account, name: row.direction === 'in' ? row.message.name : '小狼',
        time: row.message.time, text: row.text.slice(0, row.seq === center ? 900 : 300),
        pictures: row.direction === 'in' ? images?.details(row.message).map(({ imageId, state }) => ({ imageId, state })) ?? imageSegments(row.message.segments).map((_, i) => ({ imageId: 'img_' + row.seq + '_' + (i + 1) })) : [],
      });
      if (args.query || args.sender || args.direction || args.fromTime !== undefined || args.toTime !== undefined) {
        const terms = String(args.query ?? '').split(/\s+/).filter(Boolean).slice(0, 5);
        const seqs = store.searchText?.(session, terms, before, 9, args.sender as string | undefined, {
          direction: args.direction as 'in' | 'out' | undefined, fromTime: milliseconds(args.fromTime), toTime: milliseconds(args.toTime),
        }) ?? [];
        const matches = seqs.slice(0, 8).filter(visible).flatMap(seq => {
          const row = store.record(seq);
          return row ? [describe(row)] : [];
        });
        // A small preview for the first two independent hits. Keep full windows opt-in.
        const context = args.query ? matches.filter(hit => hit.direction === 'in' && hit.seq < message.seq).slice(0, 2).flatMap(hit =>
          [...store.records({ session, before: hit.seq, limit: 1 }),
            ...store.records({ session, after: hit.seq, before: through + 1, limit: 1 })]
            .filter(row => visible(row.seq) && !matches.some(m => m.seq === row.seq))
            .map(row => ({ around: hit.seq, seq: row.seq, direction: row.direction,
              user: row.direction === 'in' ? row.message.sender : message.account, time: row.message.time, text: row.text.slice(0, 140) }))) : [];
        return { matches, ...(context.length ? { context } : {}), ...(seqs.length > 8 ? { before: seqs[7] } : {}) };
      }
      if (!center) return store.records({ session, before, limit: count }).filter(row => visible(row.seq)).map(describe);
      if (center > through || !visible(center) || store.record(center)?.session !== session) return [];
      const prior = Math.floor((count - 1) / 2);
      return [...(prior ? store.records({ session, before: center, limit: prior }) : []),
        ...store.records({ session, after: center - 1, before: through + 1, limit: count - prior })]
        .filter(row => visible(row.seq)).map(describe);
    },
  };
}
