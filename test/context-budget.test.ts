import test from 'node:test';
import assert from 'node:assert/strict';
import { textTokens, contextSize, inputBudget, TokenCache } from '../src/context-budget.js';
import { assemble } from '../src/chat.js';
import { config, event } from './fixtures.js';
import { normalize } from '../src/messages.js';
import { createApp } from '../src/app.js';
import { memoryDefaults } from '../src/memory-config.js';
import { personaDefaults } from '../src/persona-config.js';
import { FakeAdapter, FakeModel } from './fixtures.js';

test('token budget counts multilingual text and reserves image, response and tool capacity', () => {
  const options = config();
  assert.equal(textTokens('你好，小狼！ Hello world.'), 8);
  assert.ok(textTokens('hello '.repeat(100)) < 600);
  const plain = { role: 'user', content: '你好' };
  assert.equal(contextSize({ ...plain, images: [{ url: 'data:image/png;base64,AAAA' }] }, options.limits), contextSize(plain, options.limits) + 1024);
  assert.equal(inputBudget(options), 100000 - options.model.maxOutputTokens - options.limits.toolResultChars - 512);
});

test('history is trimmed by tokens while preserving the latest complete user/assistant group', () => {
  const options = config();
  const measure = (value: unknown) => contextSize(value, options.limits);
  const current = normalize(event('现在的问题'), { platform: 'mock', account: '123456789' }, []);
  assert.ok(current);
  const recent = [{ role: 'user' as const, content: '最近的问题' }, { role: 'assistant' as const, content: '最近的回答' }];
  const history = [{ role: 'user' as const, content: '很早的消息'.repeat(5000) }, ...recent];
  const { messages } = assemble(current, { instructions: '人设', history, historySeqs: [1, 2, 3] }, 500, 0, measure);
  assert.match(messages[1]!.content!, /第 1–1 条聊天尚未整理进摘要，本轮已省略/);
  assert.deepEqual(messages.slice(2, -1), recent);
});

test('the plan keeps the newest raw history first, then summaries newest-first, then recall within its cap, then older history', () => {
  const current = normalize(event('现在'), { platform: 'mock', account: '123456789' }, [])!;
  const history = Array.from({ length: 6 }, (_, i) => ({ role: 'user' as const, content: `原文${i + 1}` + '字'.repeat(40) }));
  const segments = [{ id: 's1', from: 1, through: 10, text: '早期摘要' + '甲'.repeat(40) }, { id: 's2', from: 11, through: 20, text: '近期摘要' + '乙'.repeat(40) }];
  const recall = [{ id: 'm1', text: '记忆一' + '丙'.repeat(40) }, { id: 'm2', text: '记忆二' }];
  const measure = (value: unknown) => JSON.stringify(value).length;
  const context = { instructions: '规则', history, historySeqs: [21, 22, 23, 24, 25, 26], segments, recall, minimumHistory: 2, recallTokens: 30 };
  const roomy = assemble(current, context, 100000, 0, measure);
  assert.deepEqual(roomy.plan.sections.recall!.keys, ['m2'], 'a memory over the recall cap is skipped, a smaller one still fits');
  assert.equal(roomy.messages.length, 1 + 1 + 6 + 1);
  assert.ok(roomy.messages[1]!.content!.indexOf('早期摘要') < roomy.messages[1]!.content!.indexOf('近期摘要'), 'segments are shown oldest first');
  assert.deepEqual(roomy.plan.sections.recent!.keys, ['26', '25']);
  const fixed = measure(roomy.messages[0]) + measure(assemble(current, { ...context, history: [], segments: [], recall: [] }, 100000, 0, measure).messages.at(-1)) + 64;
  const tight = assemble(current, context, fixed + 2 * measure([history[0]]) + measure(segments[1]!.text) + 64 + 20, 0, measure);
  assert.deepEqual(tight.plan.sections.summary!.keys, ['s2'], 'the newest segment wins when only one fits');
  assert.deepEqual(tight.plan.sections.older!.keys, []);
  assert.match(tight.messages[1]!.content!, /更早的聊天摘要因长度限制本轮省略[\s\S]*近期摘要[\s\S]*第 21–24 条聊天尚未整理进摘要/);
  assert.deepEqual(tight.messages.slice(2, -1).map(message => message.content), [history[4]!.content, history[5]!.content]);
});

test('stable rules and history precede changing recall and runtime data without losing prompt budget accounting', async () => {
  const options = config(); options.memory = { ...memoryDefaults, enabled: true }; options.character = personaDefaults;
  const model = new FakeModel(), app = await createApp(options, { model, adapter: new FakeAdapter(), memoryModel: new FakeModel(async () => ({ role: 'assistant', content: '{"memories":[]}' })) });
  try {
    app.ctx.intake.receive(event('小狼，我喜欢蓝莓', 1)); await app.ctx.chat.idle();
    const message = app.ctx.store.record(1)!.message;
    await app.ctx.memory.mutate({ action: 'remember', value: { content: '## 关系印象\n用户喜欢蓝莓。', kind: 'people', key: message.sender, sources: [1] } });
    app.ctx.intake.receive(event('小狼，蓝莓怎么样', 2)); await app.ctx.chat.idle();
    const first = model.requests[0]!, second = model.requests[1]!;
    assert.equal(first[0]!.content, second[0]!.content, 'changing seq, time and recalled memory must not change the system prefix');
    assert.ok(!second[0]!.content!.includes('当前时间：'));
    assert.ok(!second[0]!.content!.includes('表达参考（JSON 资料）：'));
    assert.match(second.at(-1)!.content!, /用户喜欢蓝莓/);
    assert.match(second.at(-1)!.content!, /当前时间：/);
    assert.doesNotMatch(second.at(-1)!.content!, /表达参考（JSON 资料）：/, 'an empty or unmatched catalog adds no expression reference');
    assert.match(second[1]!.content!, /小狼，我喜欢蓝莓/);
    assert.equal(first.at(-1)!.images, undefined);
  } finally { await app.stop(); }
  const current = normalize(event('当前问题'), { platform: 'mock', account: '123456789' }, [])!;
  const { messages: result } = assemble(current, { instructions: '固定规则', history: [{ role: 'user', content: '历史问题' }, { role: 'assistant', content: '历史回答' }],
    segments: [{ id: 's', from: 1, through: 2, text: '前情摘要' }], references: '本轮记忆', current: '本轮状态' }, 3000, 0);
  assert.match(result[1]!.content!, /前情摘要/); assert.equal(result[2]!.content, '历史问题');
  assert.ok(result.at(-1)!.content!.indexOf('本轮记忆') < result.at(-1)!.content!.indexOf('当前问题'));
  assert.throws(() => assemble(current, { instructions: '规则', history: [], current: '长'.repeat(500) }, 100, 0), /input_too_long/);
});

test('timeline pins sparse targets under pressure without pinning unrelated replies or moving old targets', () => {
  const current = normalize(event('目标乙'), new FakeAdapter(), [])!;
  const history = ['早期闲聊', '目标甲', '超长回答'.repeat(500), '目标乙', '最新记录']
    .map((content, i) => ({ role: i === 2 ? 'assistant' as const : 'user' as const, content }));
  const context = { instructions: '人设', history, historySeqs: [1, 3, 5, 7, 9], targets: [3, 7], current: '可回复的目标 seq：3,7' };
  const { messages } = assemble(current, context, 500, 0);
  assert.deepEqual(messages.slice(-4).map(m => m.content), ['目标甲', '目标乙', '最新记录', context.current]);
  assert.doesNotMatch(JSON.stringify(messages), /超长回答|早期闲聊/);
  assert.throws(() => assemble(current, { ...context, targets: [5] }, 500, 0), /invalid_context_plan/);
  assert.throws(() => assemble(current, context, 120, 0), /input_too_long/);
  assert.throws(() => assemble(current, { ...context, targets: [8] }, 500, 0), /invalid_context_plan/);
});

test('token LRU keys serialized content, counts images separately and preserves character mode', () => {
  const limits = config().limits, cache = new TokenCache(2);
  let hits = 0;
  const measure = (value: unknown) => contextSize(value, limits, cache, () => hits++);
  const row = { content: '测试🐺', images: [{ url: 'a' }] };
  assert.equal(measure(row), contextSize(row, limits));
  row.images.push({ url: 'b' });
  assert.equal(measure(row), contextSize(row, limits));
  assert.equal(hits, 1);
  row.content = '改过的消息';
  assert.equal(measure(row), contextSize(row, limits));
  measure('第三项');
  row.content = '测试🐺';
  assert.equal(measure(row), contextSize(row, limits));
  assert.equal(hits, 1);
  const chars = { ...limits, contextTokens: undefined };
  assert.equal(contextSize(row, chars, cache), contextSize(row, chars));
});
