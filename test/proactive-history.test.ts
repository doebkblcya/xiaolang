import test from 'node:test';
import assert from 'node:assert/strict';
import type { ChatRecord, Log, Message } from '../src/contracts.js';
import { normalize, render } from '../src/messages.js';
import { textTokens } from '../src/context-budget.js';
import { ProactiveTrigger } from '../src/proactive.js';
import { proactiveDefaults } from '../src/trigger-config.js';
import { proactiveHistoryBudget, anchoredProactiveHistory } from '../src/proactive-history.js';
import { event, FakeAdapter, FakeModel } from './fixtures.js';

function message(seq: number, text = `消息${seq}`, group = 100): Message {
  return { ...normalize(event(text, seq, group), new FakeAdapter(), [])!, seq };
}
function record(seq: number, text: string, direction: 'in' | 'out' = 'in'): ChatRecord {
  const source = message(seq, text); return { seq, session: source.session, direction, message: source, text };
}

test('the judgement history window keeps its start while appending, and moves forward only past twice the limit', () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => record(i + 1, `历史${i + 1}`));
  const options = { limit: 10, imageContext: () => '' };
  const first = anchoredProactiveHistory(rows(40), [message(41)], undefined, options);
  assert.deepEqual(first.items.map(row => row.seq), Array.from({ length: 10 }, (_, i) => i + 31)); assert.equal(first.anchor, 31);
  const second = anchoredProactiveHistory(rows(50), [message(51)], first.anchor, options);
  assert.equal(second.items.length, 20); assert.equal(second.anchor, 31);
  // Appending keeps the serialized history a strict prefix extension, which is what the prompt cache needs.
  assert.ok(JSON.stringify(second.items).startsWith(JSON.stringify(first.items).slice(0, -1)));
  const third = anchoredProactiveHistory(rows(52), [message(53)], second.anchor, options);
  assert.deepEqual(third.items.map(row => row.seq), Array.from({ length: 10 }, (_, i) => i + 43)); assert.equal(third.anchor, 43);
  assert.equal(anchoredProactiveHistory(rows(52).slice(20), [message(53)], 5, options).anchor, 43, 'an anchor older than the fetched rows resets');
});

test('quotes outside the window come back separately; embedded quotes, other sessions, future data and candidates are excluded', () => {
  const pending = message(41, '这台，帮我参考一下');
  pending.segments.unshift({ type: 'reply', messageId: 'old', seq: 2 }, { type: 'reply', messageId: 'inline', seq: 4, segments: [{ type: 'text', text: '完整引用原文' }] },
    { type: 'reply', messageId: 'foreign', seq: 3 }, { type: 'reply', messageId: 'future', seq: 90 }, { type: 'reply', messageId: 'recent', seq: 40 });
  const foreign = record(3, '另一个群的资料'); foreign.session = message(3, 'other', 101).session;
  const rows = [...Array.from({ length: 10 }, (_, i) => record(i + 31, `历史${i + 31}`)), record(90, '尚未出现的资料'), record(41, '本批原文')];
  const result = anchoredProactiveHistory(rows, [pending], undefined, { limit: 10, imageContext: () => '',
    record: seq => seq === 2 ? record(2, '原文：我准备换一台旧设备。') : seq === 3 ? foreign : undefined });
  assert.deepEqual(result.quoted.map(row => row.seq), [2]); assert.match(result.quoted[0]!.text, /旧设备/);
  assert.equal(result.inlined, 1);
  assert.ok(result.items.every(row => row.seq <= 40), 'no future rows or candidates');
});

test('long messages are cut deterministically and the window shrinks to the token budget', () => {
  const rows = Array.from({ length: 30 }, (_, i) => record(i + 1, '普通旧话题。'.repeat(100)));
  const result = anchoredProactiveHistory(rows, [message(31)], undefined, { limit: 30, budget: 1200, imageContext: () => '' });
  assert.ok(result.items.length < 30 && result.items.length > 0); assert.ok(result.tokens <= 1200);
  assert.ok(result.items.every(row => row.truncated && row.text.length === 300));
  assert.equal(result.items.at(-1)!.seq, 30, 'the newest history is kept');
});

test('the live judging path keeps complete candidates, splits stable history from the changing batch, and reuses the prefix', async () => {
  const rows = Array.from({ length: 30 }, (_, i) => record(i + 1, `普通旧话题${i + 1}`));
  const pending = message(31, '这条新消息必须逐字保留。'.repeat(220));
  const original = render(pending), logs: Log[] = [];
  const model = new FakeModel(async messages => {
    assert.equal(messages.length, 3);
    const stable = JSON.parse(messages[1]!.content!), body = JSON.parse(messages[2]!.content!);
    assert.ok(Array.isArray(stable.recent) && !('candidates' in stable));
    assert.ok(!stable.recent.some((row: { seq: number }) => body.pending.includes(row.seq)));
    if (body.pending.includes(31)) assert.deepEqual(body.candidates, [{ seq: 31, text: original }]);
    assert.ok(textTokens(messages[2]!.content!) <= 6000);
    return { role: 'assistant', content: '{"replies":[]}' };
  });
  let history = rows;
  const trigger = new ProactiveTrigger({ ...proactiveDefaults, enabled: true, idleMessages: 1 }, {
    model, persona: () => '小狼', history: () => history, imageContext: () => '', report: entry => logs.push(entry),
  });
  try {
    trigger.observe(pending, () => assert.fail('silent selection must not dispatch'));
    await trigger.idle();
    history = [...rows, record(31, original), record(32, '新的一句')];
    trigger.observe(message(33, '又一句'), () => assert.fail('silent selection must not dispatch'));
    await trigger.idle();
    assert.equal(model.requests.length, 2);
    assert.equal(model.requests[1]![0]!.content, model.requests[0]![0]!.content);
    assert.ok(model.requests[1]![1]!.content!.startsWith(model.requests[0]![1]!.content!.slice(0, -2)), 'history only appends between judgements');
    assert.ok(!logs.some(entry => entry.code === 'proactive_judge_failed'));
    assert.ok(logs.some(entry => entry.fields?.some(field => field.label === '历史参考预算' && field.value === proactiveHistoryBudget)));
  } finally { await trigger.clear(); }
});

test('judgement sees replies sent after a waiting candidate without treating later incoming messages as candidates', async () => {
  const model = new FakeModel(async () => ({ role: 'assistant', content: '{"replies":[]}' }));
  const candidate = message(41, 'README 和 License 补齐了就更像样');
  const trigger = new ProactiveTrigger({ ...proactiveDefaults, enabled: true, idleMessages: 1 }, {
    model, persona: () => '小狼', history: () => [record(40, '评价一下开源精神')],
    repliesAfter: () => [record(39, '旧回复', 'out'), record(42, '开源精神不错。', 'out'),
      record(43, '后来收到的话'), record(44, '别的群回复', 'out')].map(row => row.seq === 44 ? { ...row, session: 'other' } : row),
    imageContext: () => '', report: () => {},
  });
  try {
    trigger.observe(candidate, () => {}); await trigger.idle();
    const input = { ...JSON.parse(model.requests[0]![1]!.content!), ...JSON.parse(model.requests[0]![2]!.content!) };
    assert.deepEqual(input.alreadyReplied, [{ seq: 42, text: '开源精神不错。' }]);
    assert.deepEqual(input.candidates.map((row: { seq: number }) => row.seq), [41]);
    assert.deepEqual(input.pending, [41]);
    assert.ok(!input.recent.some((row: { seq: number }) => row.seq > 41));
  } finally { await trigger.clear(); }
});

test('history marks Xiaolang\'s own lines with time, target and mode, and flags other bot accounts', async () => {
  const bot = message(50, '我是另一个机器人'); bot.metadata = { ...bot.metadata, author: { bot: true } };
  const summoned = { ...record(52, '被叫到时说的话', 'out'), reason: 'mention' }, volunteered = { ...record(53, '自己插的一句', 'out'), reason: 'proactive' };
  summoned.message = { ...summoned.message, seq: 51, time: Date.parse('2026-12-10T12:05:00Z') };
  volunteered.message = { ...volunteered.message, seq: 51, time: Date.parse('2026-12-10T12:06:00Z') };
  const rows = [{ seq: 50, session: bot.session, direction: 'in' as const, message: bot, text: bot.text }, record(51, '普通成员'), summoned, volunteered];
  const { items } = anchoredProactiveHistory(rows, [message(54)], undefined, { limit: 10, imageContext: () => '' });
  assert.deepEqual(items.map(item => [item.speaker, item.otherBot, item.time, item.replyTo, item.via]), [
    ['member', true, undefined, undefined, undefined], ['member', undefined, undefined, undefined, undefined],
    ['self', undefined, '20:05', 51, 'summoned'], ['self', undefined, '20:06', 51, 'proactive']]);

  const model = new FakeModel(async () => ({ role: 'assistant', content: '{"replies":[]}' }));
  const trigger = new ProactiveTrigger({ ...proactiveDefaults, enabled: true, idleMessages: 1 }, {
    model, persona: target => `人设给 ${target.seq}`, history: () => [], imageContext: () => '', report: () => {} });
  try {
    trigger.observe(bot, () => {}); await trigger.idle();
    assert.deepEqual(JSON.parse(model.requests[0]![2]!.content!).candidates[0].otherBot, true);
    assert.match(model.requests[0]![0]!.content!, /与正式回复相同[\s\S]*人设给 50/);
  } finally { await trigger.clear(); }
});

test('the autonomous send quota counts delivered replies only', async () => {
  const model = new FakeModel(async () => ({ role: 'assistant', content: '{"replies":[{"seq":1,"reason":"可接"}]}' }));
  const trigger = new ProactiveTrigger({ ...proactiveDefaults, enabled: true, idleMessages: 1, maxRepliesPerMinute: 1 }, {
    model, persona: () => '小狼', history: () => [], imageContext: () => '', report: () => {} });
  try {
    const target = message(1);
    trigger.observe(target, () => {}); await trigger.idle();
    const signal = new AbortController().signal;
    await trigger.beforeReply(target, signal);
    await trigger.beforeReply(target, signal);
    trigger.delivered(target);
    const waiting = new AbortController();
    const blocked = trigger.beforeReply(target, waiting.signal).then(() => 'sent', () => 'waited');
    setTimeout(() => waiting.abort(), 30);
    assert.equal(await blocked, 'waited', 'one delivered reply exhausts a quota of one');
  } finally { await trigger.clear(); }
});
