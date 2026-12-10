import type { ChatRecord, Message } from './contracts.js';
import { segmentText } from './messages.js';
import type { MemoryItem, MemoryRepository } from './memory-store.js';
import type { Reranker } from './rerank.js';
import { searchTerms, words } from './text-terms.js';
import { code } from './errors.js';

/**
 * Memory recall (Docs/重构方案.md §6.2, Docs/模块/记忆.md): a keyword lane and a vector lane each propose up to 30
 * memories, a reranker scores the union against the query, and only memories above the threshold are recalled. No
 * recall is a normal result. Without a reranker, or when it fails, only strong vector or keyword matches are used.
 */
export interface RecallQuery {
  /** What the reranker and the embedding see: the message, what it quotes, Xiaolang's last line and the people named. */
  text: string;
  /** Keyword lane terms: words of the message and its quote, and the names it mentions. */
  terms: string[];
  /** The speaker and the people the message mentions or quotes. */
  people: string[];
  speaker: string;
  /** "Who am I", "do you remember me": the speaker's profile is wanted whatever the wording. */
  profileQuestion: boolean;
}

const referentialOnly = /^(?:小狼[，,\s]*)?(?:这个|那个|你说呢|你觉得呢|然后呢|还记得吗|说说看)[？?。！!\s]*$/;
const profileAsk = /我是谁|我叫|关于我|我的(?:资料|偏好|情况)|你(?:还)?(?:记得|知道|了解)我|who am i|what.*(?:about me|my preferences)/i;

/** The recall query for a message, from its session rows before it (oldest first). */
export function recallQuery(message: Message, before: ChatRecord[]): RecallQuery {
  const primary = message.text.replace(/\s+/g, ' ').trim().slice(0, 1000);
  const quote = message.segments.flatMap(part => part.type === 'reply' && part.segments?.length ? [segmentText(part.segments, false).replace(/\s+/g, ' ').trim().slice(0, 500)] : []).join(' ');
  const quoted = message.segments.flatMap(part => part.type === 'reply' && part.sender ? [part.sender] : []);
  const mentioned = message.segments.flatMap(part => part.type === 'mention' && !part.all && !part.self ? [{ id: part.userId, name: part.name }] : []);
  const rows = before.filter(row => row.session === message.session && row.seq < message.seq);
  const names = new Map(rows.filter(row => row.direction === 'in').map(row => [row.message.sender, row.message.name]));
  const mentionedNames = mentioned.map(person => person.name ?? names.get(person.id)).filter((name): name is string => !!name);
  const lastSelf = rows.slice(-6).reverse().find(row => row.direction === 'out');
  // A bare "that one?" says nothing by itself; the two messages before it say what it is about.
  const referential = searchTerms(primary + ' ' + quote).length < 2 || referentialOnly.test(primary);
  const earlierRows = referential ? rows.filter(row => row.direction === 'in').slice(-2) : [];
  // The message with what it quotes, but without the rendered header (time, IDs) that `ChatRecord.text` starts with.
  const earlierText = earlierRows.map(row => segmentText(row.message.segments).replace(/\[\/?引用资料[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300));
  const earlier = earlierRows.map((row, index) => `${row.message.name}：${earlierText[index]}`);
  const text = [
    `${message.name}：${primary || '（无文字）'}`,
    quote && `引用：${quote}`,
    ...earlier.map(line => `前文 ${line}`),
    lastSelf && `小狼上一句：${lastSelf.text.replace(/\s+/g, ' ').slice(0, 300)}`,
    mentionedNames.length && `提到：${mentionedNames.join('、')}`,
  ].filter(Boolean).join('\n');
  const terms = [...new Set([...searchTerms([primary, quote, ...earlierText].join('\n')), ...mentionedNames.map(name => name.toLowerCase()).filter(name => name.length >= 2)])].slice(0, 40);
  return { text, terms, people: [...new Set([message.sender, ...mentioned.map(person => person.id), ...quoted])], speaker: message.sender, profileQuestion: profileAsk.test(primary) };
}

export interface RecallSettings {
  limit: number;
  /** Reranker score a memory needs to be recalled. */
  threshold: number;
  /** Added to a pinned memory's reranker score. */
  pinnedBonus: number;
  /** Vector similarity a memory needs to enter the reranker's pool. */
  floor: number;
  /** Without a reranker: vector similarity a memory needs to be recalled. */
  fallbackSimilarity: number;
}
export interface RecallTrace {
  query: string; terms: string[];
  /** `matched`: how many query terms the memory contains. */
  lexical: { id: string; bm25: number; matched: number }[];
  vector: { id: string; similarity: number }[];
  reranked: { id: string; score: number }[];
  /** `rerank`: scored by the reranker; `fallback`: reranker unavailable, strong vector or keyword matches only. */
  mode: 'rerank' | 'fallback' | 'none';
  error?: string;
  selected: string[];
}
export interface Recalled { items: MemoryItem[]; trace: RecallTrace }

const round = (value: number) => Math.round(value * 1000) / 1000;
const live = (item: MemoryItem, now: number) => !item.validUntil || Date.parse(item.validUntil) >= now;
const always = () => true;
/** The text the reranker judges: what kind of memory it is and its content. */
export const rerankDocument = (item: MemoryItem) => `[${item.kind === 'profile' ? '人物资料' : '经历'}] ${item.content}`;

export async function recallMemories(repository: MemoryRepository, query: RecallQuery, settings: RecallSettings, options: {
  vector?: number[]; reranker?: Reranker; signal: AbortSignal; now?: number; rerankTimeoutMs?: number;
  /** Memories that may be recalled at all; offline evaluation hides those written after the turn. */
  visible?: (item: MemoryItem) => boolean;
}): Promise<Recalled> {
  const now = options.now ?? Date.now(), visible = options.visible ?? always, usable = (item: MemoryItem) => live(item, now) && visible(item);
  const wide = options.visible ? 3 : 1;
  const lexical = repository.lexicalMatches(query.terms, 30 * wide).filter(match => usable(match.item)).slice(0, 30);
  const vector = options.vector ? repository.semanticMatches(options.vector, 30 * wide, settings.floor).filter(match => usable(match.item)).slice(0, 30) : [];
  const profiles = query.profileQuestion ? repository.profiles([query.speaker], settings.limit).filter(usable) : [];
  const pinned = repository.pinned().filter(usable);
  const pool = new Map<string, MemoryItem>();
  for (const item of [...lexical.map(match => match.item), ...vector.map(match => match.item), ...profiles, ...pinned]) pool.set(item.id, item);
  const matched = new Map(lexical.map(match => {
    const own = new Set(words(`${match.item.content} ${match.item.people.join(' ')}`));
    return [match.item.id, query.terms.filter(term => own.has(term) || match.item.content.toLowerCase().includes(term)).length];
  }));
  const trace: RecallTrace = { query: query.text, terms: query.terms, lexical: lexical.map(match => ({ id: match.item.id, bm25: round(match.bm25), matched: matched.get(match.item.id) ?? 0 })),
    vector: vector.map(match => ({ id: match.item.id, similarity: round(match.similarity) })), reranked: [], mode: 'none', selected: [] };
  const forced = new Set(profiles.map(item => item.id));
  let ranked: { item: MemoryItem; score: number }[] = [];
  if (pool.size && options.reranker) {
    const timeout = AbortSignal.timeout(options.rerankTimeoutMs ?? 15000);
    try {
      const items = [...pool.values()];
      const signal = AbortSignal.any([options.signal, timeout]);
      const scores = await options.reranker.rerank(query.text, items.map(rerankDocument), signal);
      ranked = items.map((item, index) => ({ item, score: scores[index]! + (item.pinned ? settings.pinnedBonus : 0) })).sort((a, b) => b.score - a.score);
      trace.reranked = ranked.map(entry => ({ id: entry.item.id, score: round(entry.score) }));
      trace.mode = 'rerank';
      ranked = ranked.filter(entry => entry.score >= settings.threshold || forced.has(entry.item.id));
    } catch (error) {
      if (options.signal.aborted) throw error;
      trace.error = timeout.aborted ? 'rerank_timeout' : code(error);
    }
  }
  if (trace.mode !== 'rerank' && pool.size) {
    // Without the reranker: strong vector matches. Keyword matches only when there is no vector either (no Bailian key);
    // next to vectors they only added noise on the 2026-12-10 labelled set (precision 0.50 → 0.13).
    trace.mode = 'fallback';
    const needed = options.vector ? 0 : Math.min(2, query.terms.length);
    ranked = [...vector.filter(match => match.similarity >= settings.fallbackSimilarity).map(match => ({ item: match.item, score: match.similarity })),
      ...lexical.filter(match => needed && (matched.get(match.item.id) ?? 0) >= needed).map(match => ({ item: match.item, score: 0 })),
      ...profiles.map(item => ({ item, score: 0 }))];
  }
  const items = [...new Map(ranked.map(entry => [entry.item.id, entry.item])).values()].slice(0, settings.limit);
  trace.selected = items.map(item => item.id);
  return { items, trace };
}
