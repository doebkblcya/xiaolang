import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatRecord, Log, Message } from '../src/contracts.js';
import { normalize } from '../src/messages.js';
import { ProactiveTrigger } from '../src/proactive.js';
import { proactiveDefaults } from '../src/trigger-config.js';
import { proactiveFeatures, proactiveScore, policySettings, proactivePolicyDefaults } from '../src/proactive-policy.js';
import type { Decider, DecisionAnswer } from '../src/decision.js';
import { DecisionLog } from '../src/decision-log.js';
import { SqliteStore } from '../src/store.js';
import { cleanup as triggerCleanup } from '../src/trigger-cleanup.js';
import { event, FakeAdapter, FakeModel } from './fixtures.js';

const base = Date.parse('2026-12-10T12:00:00Z');
function message(seq: number, text = `消息${seq}`, options: { time?: number; user?: number; bot?: boolean; segments?: Message['segments'] } = {}): Message {
  const value = { ...normalize(event(text, seq, 100, options.user ?? 200), new FakeAdapter(), [])!, seq, time: options.time ?? base + seq * 1000 };
  if (options.segments) value.segments = options.segments;
  if (options.bot) value.metadata = { ...value.metadata, author: { bot: true } };
  return value;
}
const incoming = (source: Message): ChatRecord => ({ seq: source.seq, session: source.session, direction: 'in', message: source, text: source.text });
function outgoing(seq: number, target: Message, reason: string, time: number): ChatRecord {
  return { seq, session: target.session, direction: 'out', message: { ...target, time }, text: `回复${seq}`, reason };
}

test('features come from code: who is addressed, bots, empty content, Xiaolang\'s recent activity and complaints', () => {
  const first = message(1), complaint = message(3, '小狼你好吵');
  const rows = [incoming(first), outgoing(2, first, 'proactive', base + 2000), incoming(complaint)];
  const plain = proactiveFeatures(message(4, '今天吃什么'), rows, base + 4000);
  assert.equal(plain.afterSelf, false); assert.equal(plain.sinceSelf, 2); assert.equal(plain.selfRecent, 1); assert.equal(plain.proactiveRecent, 1);
  assert.equal(plain.annoyed, true); assert.equal(plain.topicReplied, true); assert.equal(plain.lowContent, false); assert.equal(plain.mentionsOther, false);
  const other = proactiveFeatures(message(5, '', { segments: [{ type: 'mention', userId: '999' }, { type: 'text', text: '你来说说' }] }), rows, base + 5000);
  assert.equal(other.mentionsOther, true);
  const sticker = proactiveFeatures(message(6, '', { bot: true, segments: [{ type: 'image', url: 'https://example.invalid/a.png' }, { type: 'text', text: '！！' }] }), rows, base + 6000);
  assert.equal(sticker.lowContent, true); assert.equal(sticker.otherBot, true);
  const later = proactiveFeatures(message(7, '后来的话', { time: base + 3600000 }), rows, base + 3600000);
  assert.equal(later.selfRecent, 0); assert.equal(later.annoyed, false, 'complaints expire after ten minutes');
});

const answer = (id: string, probs: number[]): DecisionAnswer => ({ id, raw: probs, probs, mass: 1 });
test('the score is max(addressed, welcome); bot authors and complaints veto; thresholds come from the settings', () => {
  const features = proactiveFeatures(message(10, '有人知道怎么配置吗'), []);
  const answers = [answer('addressed', [0.02, 0.98]), answer('welcome', [0.3, 0.7]), answer('kind', [0, 1, 0, 0])];
  const idle = proactiveScore(answers, features, 'idle');
  assert.equal(idle.score, 0.3); assert.equal(idle.reply, true); assert.equal(idle.kind, 1); assert.deepEqual(idle.vetoes, []);
  const bot = proactiveScore(answers, { ...features, otherBot: true, annoyed: true }, 'idle');
  assert.equal(bot.reply, false); assert.deepEqual(bot.vetoes, ['otherBot', 'annoyed']);
  const faint = [answer('addressed', [0.03, 0.97]), answer('welcome', [0.01, 0.99])];
  assert.equal(proactiveScore(faint, features, 'idle').reply, false); assert.equal(proactiveScore(faint, features, 'active').reply, true, 'active mode has the lower threshold');
  const strict = policySettings({ threshold: { idle: 0.5 }, veto: { lowContent: true } });
  assert.equal(proactiveScore(answers, features, 'idle', strict).reply, false); assert.equal(strict.threshold.active, proactivePolicyDefaults.threshold.active);
  assert.deepEqual(proactiveScore(answers, { ...features, lowContent: true }, 'active', strict).vetoes, ['lowContent']);
});

class FakeDecider implements Decider {
  readonly name = 'fake';
  states: string[] = [];
  async decide(state: string): Promise<DecisionAnswer[]> {
    this.states.push(state);
    return [answer('addressed', [0.1, 0.9]), answer('welcome', [0.8, 0.2]), answer('kind', [0.1, 0.6, 0.3, 0])];
  }
}

test('the shadow run scores every candidate, records it next to the current judgement and never dispatches', async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const log = new DecisionLog(db), decider = new FakeDecider(), logs: Log[] = [], sent: number[] = [];
  let history: ChatRecord[] = [];
  const model = new FakeModel(async messages => ({ role: 'assistant', content: JSON.parse(messages[2]!.content!).pending.includes(2) ? '{"replies":[{"seq":2,"reason":"可答"}]}' : '{"replies":[]}' }));
  const trigger = new ProactiveTrigger({ ...proactiveDefaults, enabled: true, idleMessages: 3 }, {
    model, persona: () => '人设正文', history: () => history, repliesAfter: () => history, imageContext: () => '', report: entry => logs.push(entry),
    scoring: { mode: 'shadow', decider, log, policy: () => proactivePolicyDefaults, maxPerDay: 4, botName: '小狼', outcomeMs: 30 } });
  try {
    const batch = [message(1, '第一句', { time: Date.now() }), message(2, '有人会修吗', { time: Date.now() }), message(3, '第三句', { time: Date.now(), bot: true })];
    history = batch.map(incoming);
    for (const item of batch) trigger.observe(item, target => sent.push(target.seq));
    await trigger.idle();
    assert.deepEqual(sent, [2], 'the current judgement alone decides');
    const records = log.list('proactive');
    assert.equal(records.length, 3);
    const bySeq = new Map(records.map(record => [record.subject, record]));
    assert.equal(bySeq.get('2')!.features.current, 'selected'); assert.equal(bySeq.get('1')!.features.current, 'unselected');
    assert.equal(bySeq.get('3')!.features.otherBot, true);
    assert.equal(bySeq.get('3')!.decision, 'silent', 'a bot author is vetoed'); assert.deepEqual(bySeq.get('3')!.features.vetoes, ['otherBot']);
    assert.equal(bySeq.get('1')!.decision, 'reply'); assert.equal(bySeq.get('2')!.features.vetoedCurrent, false);
    assert.ok(decider.states.every(state => state.startsWith('[小狼的人设]\n人设正文\n\n[插话准则]') && state.includes('[群聊记录]')));
    assert.ok(decider.states[1]!.startsWith(decider.states[0]!.split('\n\n最后一条')[0]!), 'later candidates extend the same prefix');
    assert.ok(logs.some(entry => entry.code === 'proactive_scored'));

    // Outcome of the autonomous reply: somebody quotes it within the window.
    const target = batch[1]!, reply = outgoing(4, target, 'proactive', Date.now());
    trigger.delivered(target);
    history = [...history, reply, incoming(message(5, '', { time: Date.now(), segments: [{ type: 'reply', messageId: 'x', seq: 4 }, { type: 'text', text: '说得对' }] }))];
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.deepEqual(log.list('proactive').find(record => record.subject === '2')!.outcomes.map(outcome => [outcome.label, outcome.value]), [['reply_outcome', 1]]);

    // The daily cap leaves one more candidate today.
    history = [...history, incoming(message(6, '再来', { time: Date.now() })), incoming(message(7, '还有', { time: Date.now() }))];
    trigger.observe(message(6, '再来', { time: Date.now() }), () => {}); trigger.observe(message(7, '还有', { time: Date.now() }), () => {});
    trigger.observe(message(8, '最后', { time: Date.now() }), () => {});
    await trigger.idle();
    assert.equal(log.list('proactive').length, 4);
  } finally { await trigger.clear(); }
});

class ScriptedDecider implements Decider {
  readonly name = 'scripted';
  calls = 0;
  constructor(private reply: (state: string) => number | Error) {}
  async decide(state: string): Promise<DecisionAnswer[]> {
    this.calls++;
    const value = this.reply(state);
    if (value instanceof Error) throw value;
    return [answer('addressed', [value, 1 - value]), answer('welcome', [value, 1 - value]), answer('kind', [0, 1, 0, 0])];
  }
}

test('in veto mode the decision model drops the current judgement\'s picks it would not reply to, and a failure keeps them', async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const log = new DecisionLog(db), logs: Log[] = [], sent: number[][] = [];
  // Seq 1 scores high, seq 2 low; seq 4 makes the decider fail.
  const decider = new ScriptedDecider(state => state.endsWith('#1。') ? 0.9 : state.endsWith('#4。') ? new Error('decision_unreadable') : 0.001);
  let history: ChatRecord[] = [];
  const model = new FakeModel(async messages => {
    const pending: number[] = JSON.parse(messages[2]!.content!).pending;
    return { role: 'assistant', content: JSON.stringify({ replies: pending.filter(seq => seq !== 3).map(seq => ({ seq, reason: '可接' })) }) };
  });
  const trigger = new ProactiveTrigger({ ...proactiveDefaults, enabled: true, idleMessages: 3 }, {
    model, persona: () => '人设', history: () => history, imageContext: () => '', report: entry => logs.push(entry),
    scoring: { mode: 'veto', decider, log, policy: () => proactivePolicyDefaults, maxPerDay: 100, botName: '小狼' } });
  try {
    const batch = [1, 2, 3].map(seq => message(seq, `第${seq}句`, { time: Date.now() }));
    history = batch.map(incoming);
    for (const item of batch) trigger.observe(item, (_target, _reason, plan) => sent.push(plan!.replies.map(reply => reply.seq)));
    await trigger.idle();
    assert.deepEqual(sent, [[1]], 'seq 2 is vetoed, seq 3 was never picked');
    assert.equal(decider.calls, 2, 'only the picks are scored');
    assert.ok(logs.some(entry => entry.code === 'proactive_vetoed' && entry.messageId === batch[1]!.key));
    assert.equal(log.list('proactive').length, 2);

    const failing = [4, 5, 6].map(seq => message(seq, `第${seq}句`, { time: Date.now() }));
    history = [...history, ...failing.map(incoming)];
    for (const item of failing) trigger.observe(item, (_target, _reason, plan) => sent.push(plan!.replies.map(reply => reply.seq)));
    await trigger.idle();
    assert.deepEqual(sent[1], [4], 'a failed score keeps the pick; the low score of 5 still vetoes; 6 was picked too');
  } finally { await trigger.clear(); }
});

test('deleting a message removes the proactive decisions about it', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'xiaolang-decisions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'chat.sqlite'), store = new SqliteStore(path, new Map([['xiaolang-trigger', triggerCleanup]]));
  const db = new DatabaseSync(path), log = new DecisionLog(db);
  try {
    store.admit(normalize(event('第一条', 1), new FakeAdapter(), [])!); store.admit(normalize(event('第二条', 2), new FakeAdapter(), [])!);
    const [first, second] = store.records({ limit: 10 });
    for (const row of [first!, second!]) log.outcome(log.record({ purpose: 'proactive', session: row.session, subject: String(row.seq), decider: 'fake', features: {}, answers: [], decision: 'silent' }), 'reply_outcome', 0);
    const conversation = store.conversations().items[0]!;
    store.deleteData({ kind: 'message', id: conversation.id, seq: first!.seq });
    assert.deepEqual(log.list('proactive').map(record => record.subject), [String(second!.seq)]);
    assert.equal(db.prepare('SELECT COUNT(*) count FROM decision_outcomes').get()!.count, 1);
  } finally { db.close(); store.close(); }
});

test('settings saved with the shadow switch migrate to the decider mode; new settings default to veto', async () => {
  const { triggerSettings } = await import('../src/trigger-config.js');
  const { config } = await import('./fixtures.js');
  const base = config();
  const legacy = triggerSettings({ ...base, trigger: { privateReply: true, groupMention: true, groupKeywords: true, words: ['小狼'],
    proactive: { ...proactiveDefaults, decider: undefined, deciderMaxPerDay: undefined, shadow: true, shadowMaxPerDay: 50 } as never } });
  assert.equal(legacy.proactive.decider, 'shadow'); assert.equal(legacy.proactive.deciderMaxPerDay, 50);
  assert.equal((legacy.proactive as Record<string, unknown>).shadow, undefined);
  const off = triggerSettings({ ...base, trigger: { privateReply: true, groupMention: true, groupKeywords: true, words: ['小狼'], proactive: { ...proactiveDefaults, shadow: false } as never } });
  assert.equal(off.proactive.decider, 'veto');
  assert.equal(triggerSettings(base).proactive.decider, 'veto');
});
