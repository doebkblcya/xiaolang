import test from 'node:test';
import assert from 'node:assert/strict';
import { Retrieval } from '../src/retrieval.js';
import { memoryDefaults } from '../src/memory-config.js';
import { createApp } from '../src/app.js';
import { config, event, FakeAdapter, FakeModel } from './fixtures.js';
const settings = memoryDefaults;
test('read_chat_history finds old messages by keywords and pages to earlier matches', async () => {
  const options = config(); options.chatEnabled = false; options.memory = { ...settings, enabled: true, images: false };
  const app = await createApp(options, { adapter: new FakeAdapter(), model: new FakeModel(), memoryModel: new FakeModel() });
  try {
    const texts = ['主题 金圣舟 日报', '无关闲聊', ...Array.from({ length: 9 }, (_, i) => `金圣舟 第${i}次`), '100%_完成', '现在提问'];
    for (const [i, text] of texts.entries()) app.ctx.intake.receive(event(text, i + 1));
    const message = app.ctx.store.record(texts.length)!.message;
    const call = async (args: object) => await app.ctx.tools.execute({ id: 'h', type: 'function', function: { name: 'read_chat_history', arguments: JSON.stringify(args) } },
      message, new AbortController().signal) as { matches: { seq: number; text: string }[]; before?: number };
    const first = await call({ query: '金圣舟' });
    assert.equal(first.matches.length, 8); assert.ok(first.before);
    const rest = await call({ query: '金圣舟', before: first.before });
    assert.ok(rest.matches.some(row => row.text.includes('日报')) && rest.before === undefined);
    assert.deepEqual((await call({ query: '金圣舟 日报' })).matches.map(row => row.seq), [1]);
    assert.equal((await call({ query: '%_' })).matches.length, 1, 'LIKE wildcards are matched literally');
  } finally { await app.stop(); }
});

test('read_chat_history reads a window counted in the session, in time order, and finds a sender', async () => {
  const options = config(); options.chatEnabled = false; options.memory = { ...settings, enabled: true, images: false };
  const app = await createApp(options, { adapter: new FakeAdapter(), model: new FakeModel(), memoryModel: new FakeModel() });
  try {
    // Two groups interleave, so a window of seq numbers would hold only half the conversation.
    for (let i = 1; i <= 30; i++) app.ctx.intake.receive(event(`消息${i}`, i, i % 2 ? 100 : 200, i % 2 ? 300 : 301));
    const message = app.ctx.store.record(29)!.message;
    const call = async (args: object) => await app.ctx.tools.execute({ id: 'h', type: 'function', function: { name: 'read_chat_history', arguments: JSON.stringify(args) } },
      message, new AbortController().signal) as { seq: number; text: string }[] & { matches: { seq: number; user: string }[]; context: { seq: number }[] };
    const around = await call({ seq: 15, count: 5 });
    assert.deepEqual(around.map(row => row.seq), [11, 13, 15, 17, 19]);
    assert.deepEqual((await call({ seq: 16, count: 3 })).map(row => row.seq), [], 'a guessed seq cannot expose another conversation');
    const preview = await call({ query: '消息15' });
    assert.deepEqual(preview.context.map(row => row.seq), [13, 17]);
    const mine = await call({ sender: '300' });
    assert.equal(mine.matches.length, 8); assert.ok(mine.matches.every(row => row.user === '300'));
  } finally { await app.stop(); }
});

test('retrieval distinguishes new sources, repeated results, self claims and Wiki detail', () => {
  const retrieval = new Retrieval(10);
  const history = { matches: [{ seq: 7, direction: 'in' }, { seq: 8, direction: 'out' }, { seq: 10, direction: 'in' }] };
  assert.equal(retrieval.observe('read_chat_history', history), undefined);
  assert.match(retrieval.observe('read_chat_history', history)!, /没有新增/);
  assert.equal(retrieval.observe('wiki_search', { items: [{ id: 'a' }] }), undefined);
  assert.equal(retrieval.observe('wiki_read', { id: 'a' }), undefined);
  assert.deepEqual(retrieval.references, { sources: [7], pages: ['a'] });
  assert.equal(retrieval.observe('wiki_read', { id: 'b' }), undefined);
  assert.equal(retrieval.stopped, false);
  assert.match(retrieval.observe('wiki_read', { id: 'c' })!, /已停止/);
  assert.equal(retrieval.stopped, true);
});
