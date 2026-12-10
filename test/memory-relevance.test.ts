import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRepository } from '../src/memory-store.js';
import { memoryDefaults } from '../src/memory-config.js';
import { recallMemories, recallQuery } from '../src/memory-recall.js';
import type { RecallSettings } from '../src/memory-recall.js';
import type { Reranker } from '../src/rerank.js';
import { rerankUrl } from '../src/rerank.js';
import { searchTerms } from '../src/text-terms.js';
import { normalize } from '../src/messages.js';
import type { ChatRecord } from '../src/contracts.js';
import { event, FakeAdapter } from './fixtures.js';
const vector = (x: number) => [x, Math.sqrt(1 - x * x), ...Array(62).fill(0)] as number[];
const settings: RecallSettings = { limit: 8, threshold: 0.5, pinnedBonus: 0.1, floor: 0.3, fallbackSimilarity: 0.7 };
const signal = () => new AbortController().signal;
/** Scores each document by the first rule whose word it contains. */
const scripted = (rules: [string, number][], calls: string[][] = []): Reranker => ({ async rerank(_query, documents) {
  calls.push(documents);
  return documents.map(document => rules.find(([word]) => document.includes(word))?.[1] ?? 0.1);
} });

test('keyword terms are dictionary words without conversational glue or bigram slices', () => {
  assert.deepEqual(searchTerms('我觉得这个就是这样'), []);
  assert.deepEqual(searchTerms('我是废废已废废'), []);
  assert.ok(searchTerms('你懂僵尸吗').includes('僵尸'));
  assert.ok(!searchTerms('蜜汁烧烧排').includes('汁烧'), 'no bigram slices');
});

test('the reranker decides: candidates under the threshold are dropped and no recall is a normal result', async () => {
  const db = new MemoryRepository(':memory:', { ...memoryDefaults, embeddingDimensions: 64 });
  try {
    const printer = db.write({ content: '用户甲使用一台3D打印机。', kind: 'profile', people: ['A'], sources: [1], importance: 3 })!;
    const rent = db.write({ content: '用户乙说隔壁楼房租便宜。', kind: 'event', people: ['B'], sources: [2], importance: 2 })!;
    db.index(printer, vector(0.9)); db.index(rent, vector(0.5));
    const query = { text: '3D打印机支撑怎么调', terms: searchTerms('3D打印机支撑怎么调'), people: ['C'], speaker: 'C', profileQuestion: false };
    const calls: string[][] = [];
    const result = await recallMemories(db, query, settings, { vector: vector(1), reranker: scripted([['打印机', 0.8], ['房租', 0.2]], calls), signal: signal() });
    assert.deepEqual(result.items.map(item => item.id), [printer.id]);
    assert.equal(result.trace.mode, 'rerank'); assert.equal(calls[0]!.length, 2, 'both lanes feed one pool');
    assert.deepEqual(result.trace.reranked.map(entry => entry.id), [printer.id, rent.id]);
    const none = await recallMemories(db, query, settings, { vector: vector(1), reranker: scripted([]), signal: signal() });
    assert.deepEqual(none.items, []); assert.equal(none.trace.reranked.length, 2);
  } finally { db.close(); }
});

test('the speaker\'s profile is recalled when they ask about themselves, pinned memories get a bonus, expired ones never come back', async () => {
  const db = new MemoryRepository(':memory:', { ...memoryDefaults, embeddingDimensions: 64 });
  try {
    const own = db.write({ content: '用户甲住在杭州。', kind: 'profile', people: ['A'], sources: [1], importance: 3 })!;
    const pinned = db.write({ content: '群规：不要刷屏。', kind: 'profile', people: ['B'], sources: [2], importance: 3, pinned: true })!;
    db.write({ content: '用户甲下周去上海出差。', kind: 'event', people: ['A'], sources: [3], importance: 3, validUntil: '2020-01-01' });
    const query = { text: '你还记得我吗', terms: [], people: ['A'], speaker: 'A', profileQuestion: true };
    const result = await recallMemories(db, query, settings, { reranker: scripted([['群规', 0.45]]), signal: signal() });
    assert.deepEqual(result.items.map(item => item.id).sort(), [own.id, pinned.id].sort(), 'own profile forced in; pinned 0.45 + 0.1 clears 0.5');
    const lexical = await recallMemories(db, { ...query, profileQuestion: false, terms: ['上海', '出差'] }, settings, { reranker: scripted([['上海', 0.9]]), signal: signal() });
    assert.ok(!lexical.items.some(item => item.content.includes('上海')), 'expired');
  } finally { db.close(); }
});

test('without the reranker only strong vector or keyword matches are recalled, and the failure is recorded', async () => {
  const db = new MemoryRepository(':memory:', { ...memoryDefaults, embeddingDimensions: 64 });
  try {
    const strong = db.write({ content: '用户甲养了一只橘猫。', kind: 'profile', people: ['A'], sources: [1], importance: 3 })!;
    const weak = db.write({ content: '用户乙喜欢猫咖。', kind: 'profile', people: ['B'], sources: [2], importance: 3 })!;
    db.index(strong, vector(0.9)); db.index(weak, vector(0.5));
    const failing: Reranker = { rerank: async () => { throw new Error('offline'); } };
    const result = await recallMemories(db, { text: '养橘猫', terms: ['养', '橘猫', '咖啡'], people: [], speaker: 'C', profileQuestion: false }, settings, { vector: vector(1), reranker: failing, signal: signal() });
    assert.equal(result.trace.mode, 'fallback'); assert.equal(result.trace.error, 'internal_error');
    assert.deepEqual(result.items.map(item => item.id), [strong.id], 'the weak vector match shares only one word');
    const keywords = await recallMemories(db, { text: '猫咖', terms: ['猫咖'], people: [], speaker: 'C', profileQuestion: false }, settings, { signal: signal() });
    assert.deepEqual(keywords.items.map(item => item.id), [weak.id], 'no key at all: a one-word query needs its one word');
  } finally { db.close(); }
});

test('the recall query carries the quote, Xiaolang\'s last line and the names mentioned; a bare follow-up borrows the messages before it', () => {
  const adapter = new FakeAdapter();
  const earlier = normalize(event('蜜汁烧烧排最近在玩僵尸毁灭工程', 10, 100, 300), adapter, [])!; earlier.seq = 10;
  const row = (seq: number, direction: 'in' | 'out', text: string): ChatRecord => ({ seq, session: earlier.session, direction, message: { ...earlier, seq: direction === 'in' ? seq : 10, text }, text });
  const rows = [row(10, 'in', earlier.text), row(11, 'out', '那个游戏挺硬核的')];
  const message = { ...normalize(event('', 12, 100, 200), adapter, [])!, seq: 12, segments: [
    { type: 'reply' as const, messageId: 'm', sender: '300', name: '蜜汁烧烧排', segments: [{ type: 'text' as const, text: '僵尸毁灭工程更新了' }] },
    { type: 'mention' as const, userId: '400', name: '懒狗' }, { type: 'text' as const, text: '他说的版本好玩吗' }] };
  message.text = '他说的版本好玩吗';
  const query = recallQuery(message, rows);
  assert.match(query.text, /引用：僵尸毁灭工程更新了/); assert.match(query.text, /小狼上一句：那个游戏挺硬核的/); assert.match(query.text, /提到：懒狗/);
  assert.ok(query.terms.includes('僵尸') && query.terms.includes('懒狗'));
  assert.deepEqual(query.people.sort(), ['200', '300', '400'].sort());
  const bare = { ...normalize(event('然后呢', 13, 100, 200), adapter, [])!, seq: 13 };
  assert.match(recallQuery(bare, rows).text, /前文 .*僵尸毁灭工程/);
});

test('the rerank address follows the embedding workspace unless set', () => {
  assert.equal(rerankUrl({ embeddingBaseUrl: 'https://ws-1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1' }), 'https://ws-1.cn-beijing.maas.aliyuncs.com/compatible-api/v1/reranks');
  assert.equal(rerankUrl({ embeddingBaseUrl: 'https://x/compatible-mode/v1', rerankBaseUrl: 'https://y/v1/' }), 'https://y/v1/reranks');
});
