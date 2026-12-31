import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProactiveTrigger } from '../src/proactive.js';
import { proactiveDefaults } from '../src/trigger-config.js';
import { normalize } from '../src/messages.js';
import { validateConfig } from '../src/config.js';
import { triggerSettings } from '../src/trigger.js';
import { config, event, FakeAdapter } from './fixtures.js';

function message(seq: number, group = 100, text = `消息${seq}`) {
  const value = normalize(event(text, seq, group), new FakeAdapter(), [])!;
  return { ...value, seq };
}
test('exclusions, deadline and count trigger observations without a separate judgement', async () => {
  const groups: string[] = [];
  const trigger = new ProactiveTrigger({ ...proactiveDefaults, enabled: true, idleSeconds: 0.03, idleMessages: 2, excludedGroupIds: ['101'] }, () => {});
  const observe = (seq: number, group: number) => trigger.observe(message(seq, group), (last, _, plan) => groups.push(last.group + '/' + plan.inputs.length));
  observe(1,101); observe(2,102); observe(3,103); observe(4,103);
  await trigger.idle();
  assert.deepEqual(groups, ['103/2','102/1']);
  await trigger.clear();
});

test('legacy allowed groups are cleared rather than inverted', () => {
  const base = config();
  const { excludedGroupIds: _groups, ...old } = proactiveDefaults;
  const previous = { ...base, trigger: { privateReply: true, groupMention: true, groupKeywords: true, words: ['小狼'],
    proactive: { ...old, enabled: true, groupIds: ['100'] } } };
  const migrated = validateConfig(previous);
  assert.deepEqual(migrated.trigger?.proactive?.excludedGroupIds, []);
  assert.equal(Object.hasOwn(migrated.trigger!.proactive!, 'groupIds'), false);
  assert.deepEqual(triggerSettings(previous as unknown as typeof base).proactive.excludedGroupIds, []);
  assert.equal(proactiveDefaults.idleSeconds, 60); assert.equal(proactiveDefaults.idleMessages, 20);
  // Settings saved while the decision-model review existed still load, without its keys.
  const reviewed = validateConfig({ ...base, trigger: { ...previous.trigger, proactive: { ...proactiveDefaults, decider: 'veto', deciderMaxPerDay: 300, policy: {} } } });
  assert.deepEqual(Object.keys(reviewed.trigger!.proactive!).sort(), Object.keys(proactiveDefaults).sort());
});

function clocked(t: import('node:test').TestContext, overrides: Partial<typeof proactiveDefaults> = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const batches: number[][] = [];
  const events: import('../src/contracts.js').Log[] = [];
  const trigger = new ProactiveTrigger({ ...proactiveDefaults, enabled: true, ...overrides }, e => events.push(e));
  const add = (seq: number, picture = false, group = 100) => {
    const item = message(seq, group);
    if (picture) item.segments = [{ type: 'image', url: 'https://example.invalid/1' }];
    trigger.observe(item, (_, reason, plan) => {
      assert.equal(reason, 'proactive');
      batches.push(plan.inputs);
    });
  };
  return { trigger, add, batches, tick: (ms: number) => t.mock.timers.tick(ms), events };
}

test('images and caption share one quiet window, with the original deadline retained', t => {
  const { add, batches, tick, events } = clocked(t);
  add(1, true); tick(4500); add(2, true); tick(4000); add(3);
  tick(3499);
  assert.deepEqual(batches, []);
  tick(1);
  assert.deepEqual(batches, [[1,2,3]]);
  assert.equal(events.at(-1)?.reason, 'deadline');
  assert.equal(events.at(-1)?.waitMs, 12000);
  assert.equal(events.at(-1)?.fields?.[1]?.value, 3500);
});

test('rapid traffic is batched until quiet or count, without rescheduling a full batch', t => {
  const { add, batches, tick, events } = clocked(t, { idleMessages: 4 });
  add(1); tick(1000); add(2); tick(1000); add(3);
  tick(3999); assert.deepEqual(batches, []);
  tick(1); assert.deepEqual(batches, [[1,2,3]]);
  assert.equal(events.at(-1)?.reason, 'burst');
  add(4); add(5); add(6); add(7); add(8);
  tick(1); assert.deepEqual(batches, [[1,2,3],[4,5,6,7]]);
  tick(8000); assert.deepEqual(batches.at(-1), [8]);
});

test('only confirmed autonomous delivery renews the active window, without crossing groups or bypassing quota', t => {
  const { add, tick, batches, trigger } = clocked(t, { activeSeconds: 10, maxRepliesPerMinute: 1 });
  const item = message(1);
  trigger.queued(item, 'proactive');
  trigger.delivered(item);
  trigger.settled(item);
  assert.throws(() => trigger.beforeReply(item, new AbortController().signal), /proactive_limited/);
  add(2); add(3, false, 101);
  tick(1499); assert.deepEqual(batches, []);
  tick(1); assert.deepEqual(batches, [[2]]);
  tick(6500); assert.deepEqual(batches.at(-1), [3]);
  tick(1900); add(4, true);
  tick(2499); assert.equal(batches.length, 2);
  tick(1); assert.deepEqual(batches.at(-1), [4]);
  trigger.queued(item, 'proactive'); trigger.settled(item);
  add(5); tick(7999); assert.equal(batches.length, 3);
  tick(1); assert.deepEqual(batches.at(-1), [5]);
});

test('direct work preempts quiet timers, preserves pending items and respects active hard deadline', t => {
  const { add, tick, batches, trigger } = clocked(t);
  add(1); tick(1000);
  trigger.queued(message(2), 'mention');
  add(3); tick(5000); assert.deepEqual(batches, []);
  trigger.settled(message(2));
  tick(1); assert.deepEqual(batches, [[1,3]]);
  add(4); tick(1200); add(5); tick(1200); add(6); tick(1200); add(7);
  tick(399); assert.equal(batches.length, 1);
  tick(1); assert.deepEqual(batches.at(-1), [4,5,6,7]);
});

test('short configured limits override adaptive windows and clear cancels outstanding work', async t => {
  const { add, tick, batches, trigger } = clocked(t, { idleSeconds: 2 });
  add(1); tick(1500); add(2); tick(500);
  assert.deepEqual(batches, [[1,2]]);
  add(3);
  const idle = trigger.idle();
  await trigger.clear(); await idle;
  tick(60000); assert.equal(batches.length, 1);
});

test('fixed mode keeps first-arrival timing and immediate active observations', t => {
  const { add, tick, batches, trigger } = clocked(t, { adaptive: false });
  trigger.delivered(message(1));
  add(2); tick(59000); add(3); tick(999);
  assert.deepEqual(batches, []);
  tick(1); assert.deepEqual(batches, [[2,3]]);
  trigger.queued(message(4), 'mention'); trigger.settled(message(4));
  add(5); tick(1); assert.deepEqual(batches.at(-1), [5]);
});

test('a slow direct reply refreshes activity on completion and cannot consume proactive quota', t => {
  const { trigger, add, tick, batches } = clocked(t, { activeSeconds: 10, maxRepliesPerMinute: 1 });
  trigger.queued(message(1), 'mention');
  tick(15000);
  trigger.settled(message(1), true);
  trigger.beforeReply(message(1), new AbortController().signal);
  add(2); tick(1500);
  assert.deepEqual(batches, [[2]]);
});

test('legacy settings without adaptive still validate and opt into adaptive batching', () => {
  const { adaptive: _adaptive, ...previous } = proactiveDefaults;
  const cfg = config();
  const saved = validateConfig({ ...cfg, trigger: { privateReply: true, groupMention: true,
    groupKeywords: true, words: ['小狼'], proactive: previous } });
  assert.equal(triggerSettings(saved).proactive.adaptive, true);
});
