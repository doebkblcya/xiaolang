import type { Message, Store } from './contracts.js';
import { object } from './contracts.js';

export const lookups = new Set(['read_chat_history', 'wiki_search', 'wiki_read']);
type References = { sources: number[]; pages: string[] };
const noMore = '检索已停止。根据已有原文回答，证据不足就说明没查到，不要猜测。';

/** Only count new incoming sources or new Wiki material, never our own claims or the question. */
export class Retrieval {
  private seen = new Set<string>();
  private attempts = 0;
  private stale = 0;
  private sources: number[] = [];
  private pages = new Set<string>();
  constructor(private first: number) {}
  get stopped() { return this.stale >= 2 || this.attempts >= 6; }
  get references(): References {
    return { sources: this.sources.slice(0, 4), pages: [...this.pages].slice(-2) };
  }
  observe(name: string, value: unknown) {
    const previous = this.seen.size;
    this.attempts++;
    const data = object(value);
    if (name === 'read_chat_history') {
      const rows = Array.isArray(value) ? value : data?.matches;
      const hits: number[] = [];
      if (Array.isArray(rows)) for (const row of rows) {
        if (row.direction !== 'in' || !Number.isSafeInteger(row.seq) || row.seq >= this.first) continue;
        this.seen.add('source:' + row.seq);
        hits.push(row.seq);
      }
      this.sources = [...new Set([...hits, ...this.sources])];
    } else {
      const items = name === 'wiki_read' ? [data] : data?.items;
      if (Array.isArray(items)) for (const item of items) {
        if (typeof item?.id !== 'string') continue;
        this.seen.add(name + ':' + item.id + ':' + (item.next ?? ''));
        if (name === 'wiki_read' || items.length <= 2) this.pages.add(item.id);
      }
    }
    this.stale = previous === this.seen.size ? this.stale + 1 : 0;
    return this.stopped ? noMore : this.stale ? '没有新增独立来源。可换短词、查人物页或按 seq 看前后文，仍无依据就停止。' : undefined;
  }
}

// Keep only pointers in memory. Re-read under the current session, suppression and sequence rules.
export class RecentEvidence {
  private sessions = new Map<string, (References & { target: number; at: number })[]>();
  save(message: Message, refs: References, inherited?: References & { at: number }) {
    let at = Date.now();
    if (!refs.sources.length && !refs.pages.length) {
      if (!inherited) return;
      at = inherited.at;
      refs = { sources: inherited.sources, pages: inherited.pages };
    }
    const entries = this.sessions.get(message.session) ?? [];
    this.sessions.delete(message.session);
    this.sessions.set(message.session, [{ ...refs, target: message.seq, at }, ...entries.filter(e => e.target !== message.seq).slice(0, 2)]);
    if (this.sessions.size > 256) this.sessions.delete(this.sessions.keys().next().value!);
  }
  follow(message: Message, store: Store, visible: (seq: number) => boolean) {
    const entries = this.sessions.get(message.session);
    if (!entries) return;
    const quote = message.segments.find(s => s.type === 'reply');
    const text = message.segments.flatMap(s => s.type === 'text' ? [s.text] : []).join(' ');
    if (!quote && !/这俩|那俩|他[们俩]?是谁|她[们俩]?是谁|哪位|哪个|谁说的|怎么说|什么意思|啥意思|哪来的|依据|证据|原话|记录|造谣|编的|问你呢|确定吗|然后呢|后来呢|什么时候|啥时候/.test(text)) return;
    const reply = quote
      ? quote.seq && quote.seq < message.seq ? store.record(quote.seq) : undefined
      : store.records({ session: message.session, before: message.seq, limit: 10 }).findLast(row => row.direction === 'out');
    if (reply?.session !== message.session || reply.direction !== 'out' || !visible(reply.seq) || !visible(reply.message.seq)) return;
    const entry = entries.find(e => e.target === reply.message.seq && Date.now() - e.at < 600_000);
    if (!entry) return;
    const recall = entry.sources.flatMap(seq => {
      if (seq >= entry.target || !visible(seq)) return [];
      const row = store.record(seq);
      if (row?.session !== message.session || row.direction !== 'in') return [];
      return [{ id: 'source:' + seq, text: '上次检索命中（未核实，seq ' + seq + '）：' + row.text.slice(0, 220) }];
    });
    return { recall, pages: entry.pages, sources: entry.sources, at: entry.at };
  }
}
