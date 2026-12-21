import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../src/store.js';
import { memoryDefaults } from '../src/memory-config.js';
import { cleanup as memoryCleanup } from '../src/memory-cleanup.js';
import { normalize } from '../src/messages.js';
import { SummaryWorker } from '../src/memory-summary.js';
import type { Segment } from '../src/memory-segments.js';
import { createApp } from '../src/app.js';
import { ChatMemory } from '../src/memory.js';
import { ConfigurationStore } from '../src/configuration.js';
import { Failure } from '../src/errors.js';
import { config, event, FakeAdapter, FakeModel, deferred } from './fixtures.js';

const policy = { chunkTokens: 60, tailTokens: 60, fanout: 4, targetTokens: [20, 30], rangeMessages: 1000 };

async function fixture(t: { after(run: () => Promise<void>): void }, count: number, reply?: ConstructorParameters<typeof FakeModel>[0]) {
  const directory = await mkdtemp(join(tmpdir(), 'xiaolang-segments-'));
  const path = join(directory, 'chat.sqlite');
  const store = new SqliteStore(path, new Map([['memory', memoryCleanup]]));
  const memory = store;
  for (let i = 1; i <= count; i++) store.admit(normalize(event(`第${i}条消息，聊点日常的事情`, i, 'G'), new FakeAdapter(), [])!);
  let calls = 0;
  const model = new FakeModel(reply ?? (async () => ({ role: 'assistant', content: `摘要${++calls}` })));
  const records = (session: string, after: number, before?: number) => {
    const rows = [];
    for (;;) {
      const page = store.records({ session, after, before, limit: 500 });
      rows.push(...page);
      if (page.length < 500) return rows;
      after = page.at(-1)!.seq;
    }
  };
  const worker = new SummaryWorker({ segments: memory.segments, messages: store, records, model, modelName: 'fake', thinking: () => 'off', policy });
  const session = store.records({ limit: 1 })[0]!.session;
  t.after(async () => { await worker.stop(); store.close(); await rm(directory, { recursive: true, force: true }); });
  return { store, memory, model, worker, session, records };
}
const tiles = (segments: Segment[], origin: number) => segments.every((segment, i) => segment.from === (i ? segments[i - 1]!.through + 1 : origin));

test('the worker keeps the newest tail raw, tiles level-0 chunks from the origin and merges the oldest half of a full level', async t => {
  const { memory, model, worker, session, records } = await fixture(t, 60);
  await worker.poke();
  const active = memory.segments.active(session);
  assert.ok(active.length > 0);
  assert.ok(tiles(active, memory.segments.origin(session)!), 'active segments cover the seq space without gaps or overlaps');
  assert.ok(active.some(segment => segment.level >= 1), 'a full level is merged upwards');
  for (const level of new Set(active.map(segment => segment.level))) assert.ok(active.filter(segment => segment.level === level).length < policy.fanout);
  const merged = memory.segments.timeline(session).filter(segment => segment.parent);
  assert.ok(merged.length >= 2 && merged.every(child => memory.segments.get(child.parent!)!.level === child.level + 1));
  const raw = records(session, memory.segments.watermark(session)).map(row => worker.line(row));
  assert.ok(raw.length > 0, 'the tail stays raw');
  assert.ok(worker.next() === undefined, 'nothing more is due once the remainder is under one chunk beyond the tail');
  const chunk = model.requests.find(request => request[1]!.content!.includes('[本段原文'))!;
  assert.match(chunk[1]!.content!, /#\d+ \d\d-\d\d \d\d:\d\d user-200\(200\)：第\d+条消息/);
  assert.equal(model.options[0]!.retries, 0);
  assert.equal(model.options[0]!.thinking, false);
});

test('a failing chunk backs off, is stored as failed after three attempts so later chunks proceed, and is retried later', async t => {
  let fail = true, now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { memory, worker, session } = await fixture(t, 20, async () => { if (fail) throw new Failure('model_unavailable'); return { role: 'assistant', content: '恢复后的摘要' }; });
  await worker.poke();
  assert.equal(memory.segments.active(session).length, 0, 'a transient failure keeps the chunk pending');
  assert.equal(memory.segments.retries(session)[0]!.attempts, 1);
  await worker.poke();
  assert.equal(memory.segments.retries(session)[0]!.attempts, 1, 'backoff holds until it expires');
  now += 5 * 60000; await worker.poke();
  now += 15 * 60000; await worker.poke();
  const failed = memory.segments.active(session);
  assert.equal(failed[0]?.state, 'failed', 'the third failure records the range as failed');
  assert.equal(failed[0]!.error, 'model_unavailable');
  fail = false;
  now += 6 * 3600000 + 1; await worker.poke();
  const recovered = memory.segments.get(failed[0]!.id)!;
  assert.equal(recovered.state, 'ready'); assert.equal(recovered.body, '恢复后的摘要');
});

test('deleting a message during a request discards that result; deleting a summarized message removes only the segments containing it', async t => {
  const gate = deferred<void>(), entered = deferred<void>();
  let calls = 0, blocking = true;
  const { store, memory, worker, session } = await fixture(t, 60, async () => {
    calls++;
    if (blocking) { blocking = false; entered.resolve(); await gate.promise; }
    return { role: 'assistant', content: `摘要${calls}` };
  });
  const running = worker.poke(); await entered.promise;
  const first = worker.current!;
  const conversation = store.conversations().items[0]!;
  store.deleteData({ kind: 'message', id: conversation.id, seq: first.from });
  gate.resolve(); await running;
  const active = memory.segments.active(session);
  assert.ok(active[0]!.from === memory.segments.origin(session), 'the hole is summarized again from the remaining messages');
  assert.ok(tiles(active, memory.segments.origin(session)!));
  const before = memory.segments.timeline(session);
  const parent = before.find(segment => segment.level === 1)!;
  const children = memory.segments.children(parent.id);
  const victim = children[1]!;
  store.deleteData({ kind: 'message', id: conversation.id, seq: victim.through });
  assert.equal(memory.segments.get(parent.id), undefined, 'the merged parent containing the message goes');
  assert.equal(memory.segments.get(victim.id), undefined);
  for (const child of children.filter(child => child.id !== victim.id)) assert.equal(memory.segments.get(child.id)?.parent, null, 'untouched children become active again');
  await worker.poke();
  assert.ok(tiles(memory.segments.active(session), memory.segments.origin(session)!), 'the hole is filled again');
  store.deleteData({ kind: 'conversation', id: conversation.id });
  assert.equal(memory.segments.timeline(session).length, 0);
  assert.equal(memory.segments.origin(session), undefined);
});

test('replies carry ready segments as summary, mark failed ranges and leave out raw history up to the watermark', async () => {
  const options = config(); options.memory = { ...memoryDefaults, enabled: true };
  const model = new FakeModel();
  const app = await createApp(options, { model, adapter: new FakeAdapter(), memoryModel: new FakeModel(async () => ({ role: 'assistant', content: '{"memories":[]}' })) });
  try {
    for (let i = 1; i <= 4; i++) app.ctx.intake.receive(event(`旧话题${i}`, i));
    const memory = app.ctx.memory as ChatMemory, session = app.ctx.store.records({ limit: 1 })[0]!.session;
    const add = (id: string, from: number, through: number, state: 'ready' | 'failed', body: string) => app.ctx.conversation.segments.add({ id, session, level: 0, from, through,
      fromTime: Date.now(), throughTime: Date.now(), body, tokens: 3, state, attempts: 0, retryAt: null, error: null, model: 'm' });
    add('00000000-0000-4000-8000-000000000001', 1, 2, 'ready', '大家在聊周末去爬山。');
    add('00000000-0000-4000-8000-000000000002', 3, 4, 'failed', '');
    app.ctx.intake.receive(event('小狼，周末去哪', 5)); await app.ctx.chat.idle();
    const request = model.requests[0]!;
    const summary = request.find(message => message.content?.startsWith('[较早聊天摘要'))!;
    assert.match(summary.content!, /第 1–2 条[\s\S]*大家在聊周末去爬山。[\s\S]*第 3–4 条的摘要暂缺/);
    assert.ok(!request.some(message => message.content?.includes('旧话题')), 'summarized raw messages are not repeated');
    const view = memory.summary(session);
    assert.equal(view.watermark, 4); assert.equal(view.segments.length, 2);
  } finally { await app.stop(); }
});

test('saved memory settings from before the rewrite still load, without the removed character budgets', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'xiaolang-legacy-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const base = config(); base.database = join(directory, 'chat.sqlite');
  const configPath = join(directory, 'config.json');
  await writeFile(configPath, JSON.stringify(base));
  const memory = { ...memoryDefaults, enabled: true, recentMessages: 100, contextChars: 5000 } as Record<string, unknown>;
  delete memory.recallTokens;
  await writeFile(join(directory, 'settings.json'), JSON.stringify({ version: 1, active: { model: base.model, memory, secrets: {} } }));
  const store = await ConfigurationStore.load(configPath, () => {}, () => false, {});
  assert.equal(store.config.memory?.recallTokens, memoryDefaults.recallTokens);
  assert.equal((store.config.memory as unknown as Record<string, unknown>).contextChars, undefined);
});

test('Compact runs without the memory plugin, sees cached originals and does not delay a direct request', async t => {
  const cfg = config(), adapter = new FakeAdapter(), model = new FakeModel();
  cfg.plugins!.entries.push({ id: 'xiaolang-memory', module: './xiaolang-memory/index.mjs', enabled: false });
  const started = deferred(), release = deferred();
  const background = new FakeModel(async () => {
    started.resolve();
    await release.promise;
    return { role: 'assistant', content: '群友在对比图片中的两款显示器（#1）。' };
  });
  const app = await createApp(cfg, { adapter, model, memoryModel: background,
    imageFetch: async () => new Response('test-image', { headers: { 'Content-Type': 'image/png' } }) });
  t.after(async () => { release.resolve(); await app.stop(); });
  assert.equal(app.ctx.get('memory'), undefined);
  const image = event('截图', 1);
  image.segments.push({ type: 'image', url: 'https://example.qpic.cn/screen.png' });
  const source = app.ctx.store.admit(normalize(image, adapter, [])!)!;
  await app.ctx.conversation.images.observe(source);
  for (let i = 2; i <= 28; i++) app.ctx.store.admit(normalize(event('显示器价格讨论'.repeat(200), i), adapter, [])!)!;
  const compact = app.ctx.conversation.summaries.poke();
  await Promise.race([started.promise, compact]);
  assert.ok(background.requests.length);
  assert.equal(background.requests[0]?.at(-1)?.images?.length, 1);
  assert.match(background.requests[0]?.at(-1)?.content ?? '', /img_1_1/);
  adapter.receive!(event('小狼，还在吗', 29));
  await app.ctx.chat.idle();
  assert.equal(adapter.sent.length, 1);
  assert.equal(app.ctx.conversation.segments.watermark(source.session), 0);
  release.resolve();
  await compact;
  assert.ok(app.ctx.conversation.segments.watermark(source.session) > 0);
  adapter.receive!(event('小狼，我们刚才聊了什么', 30));
  await app.ctx.chat.idle();
  assert.match(JSON.stringify(model.requests.at(-1)), /两款显示器/);
  assert.doesNotMatch(JSON.stringify(model.requests.at(-1)), /img_1_1/);
});
