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
