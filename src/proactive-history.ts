import type { ChatRecord, Message } from './contracts.js';
import { textTokens } from './context-budget.js';

/** Upper bound for the chronological history block sent with each judgement. */
export const proactiveHistoryBudget = 4000;
/**
 * One history line. `speaker: 'self'` is Xiaolang; its lines carry the send time, the message it answered and whether
 * it was summoned or volunteered. `otherBot` marks members that are bot accounts.
 */
export interface ProactiveReference {
  seq: number; speaker: 'member' | 'self'; text: string; truncated?: true;
  otherBot?: true; time?: string; replyTo?: number; via?: 'summoned' | 'proactive';
}
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false });
export const isBotAuthor = (message: Message) => message.metadata?.author?.bot === true;

/**
 * Judgement history as an anchored, append-only window. Consecutive judgements in a group start from the same message
 * and only append, so DeepSeek's prefix cache covers everything already sent; the start moves forward (to the newest
 * `limit` messages) only once the window exceeds twice `limit` or the token budget. Quoted messages outside the window
 * are returned separately for the changing part of the request. Candidates never appear here.
 */
export function anchoredProactiveHistory(rows: ChatRecord[], batch: Message[], anchor: number | undefined, options: {
  limit: number;
  budget?: number;
  record?(seq: number): ChatRecord | undefined;
  imageContext(message: Message): string;
}) {
  const last = batch.at(-1)!, pending = new Set(batch.map(message => message.seq)), budget = options.budget ?? proactiveHistoryBudget;
  const valid = (row: ChatRecord | undefined): row is ChatRecord => !!row && row.session === last.session && Number.isSafeInteger(row.seq)
    && row.seq > 0 && row.seq <= last.seq && !pending.has(row.seq);
  // Rendering is deterministic per message so an unchanged prefix stays byte-identical between requests.
  const item = (row: ChatRecord, limit: number): ProactiveReference => {
    const raw = row.text + (row.direction === 'in' ? options.imageContext(row.message) : '');
    const self = row.direction === 'out';
    return { seq: row.seq, speaker: self ? 'self' : 'member', text: raw.slice(0, limit), ...(raw.length > limit ? { truncated: true as const } : {}),
      ...(!self && isBotAuthor(row.message) ? { otherBot: true as const } : {}),
      ...(self ? { time: clock.format(row.message.time), replyTo: row.message.seq, via: row.reason === 'proactive' ? 'proactive' as const : 'summoned' as const } : {}) };
  };
  const ordered = [...new Map(rows.filter(valid).map(row => [row.seq, row])).values()].sort((a, b) => a.seq - b.seq);
  const cost = (items: ProactiveReference[]) => textTokens(JSON.stringify(items));
  let items = anchor === undefined || !ordered.length || ordered[0]!.seq > anchor ? undefined
    : ordered.filter(row => row.seq >= anchor).map(row => item(row, 300));
  if (!items || items.length > options.limit * 2 || cost(items) > budget) {
    items = ordered.slice(-options.limit).map(row => item(row, 300));
    while (items.length && cost(items) > budget) items.shift();
  }
  const window = new Set(items.map(row => row.seq)), quoted: ProactiveReference[] = [];
  let inlined = 0;
  for (const message of batch) for (const part of message.segments) {
    if (part.type !== 'reply' || part.unavailable || part.seq === undefined || window.has(part.seq) || quoted.length >= 5) continue;
    // The complete new message already contains this quote; do not send its text twice.
    if (part.segments?.length) { inlined++; continue; }
    const row = ordered.find(candidate => candidate.seq === part.seq) ?? options.record?.(part.seq);
    if (valid(row) && !quoted.some(entry => entry.seq === row.seq)) quoted.push(item(row, 500));
  }
  return { items, quoted, anchor: items[0]?.seq, scanned: ordered.length, inlined, tokens: cost(items) };
}
