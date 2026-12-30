/** Offline transport replay. Scripted decisions exercise the real scheduler and context builder.
 * Expected participation is a human rubric, not a score for the scripted model. */
import { pathToFileURL } from 'node:url';
import { createApp } from '../src/app.js';
import { proactiveDefaults } from '../src/trigger-config.js';
import { config, event, FakeAdapter, FakeModel } from '../test/fixtures.js';
import type { ModelMessage } from '../src/contracts.js';

export async function replayConversation(show = false) {
  const cfg = config();
  cfg.trigger = { privateReply: true, groupMention: true, groupKeywords: true, words: ['小狼'],
    proactive: { ...proactiveDefaults, enabled: true, idleMessages: 10 } };
  const adapter = new FakeAdapter();
  const model = new FakeModel(async (_, tools) => tools.some(t => t.function.name === 'finish')
    ? { role: 'assistant', content: null, tool_calls: [{ id: 'end', type: 'function', function: { name: 'finish', arguments: '{}' } }] }
    : { role: 'assistant', content: '你指的是哪位画家？' });
  const app = await createApp(cfg, { adapter, model });
  const checks: Record<string, boolean> = {};
  const body = (request: ModelMessage[]) => request.slice(1).map(m => m.content).join('\n');
  try {
    const send = app.ctx.intake.receive.bind(app.ctx.intake);
    send(event('展览开幕', 1, 100, 201));
    send(event('旧问号？', 2));
    send(event('小狼，帮我找画家', 3));
    await app.ctx.chat.idle();
    const backlog = model.requests[1]!;
    const text = body(backlog);
    const order = ['展览开幕', '旧问号？', '帮我找画家', '你指的是哪位画家？'].map(t => text.indexOf(t));
    checks.chronology = order.every((n, i) => n >= 0 && (!i || n > order[i-1]!));
    checks.once = text.split('旧问号？').length === 2 && text.split('展览开幕').length === 2;
    checks.replyLink = backlog.some(m => m.role === 'assistant' && /seq 4.*回复 seq 3/.test(m.content ?? ''));
    checks.targets = backlog.at(-1)!.content!.includes('可回复的目标 seq：1,2');
    checks.separate = !backlog.at(-1)!.content!.includes('旧问号？');
    send(event('你知道他是谁吗', 5));
    await app.ctx.chat.idle();
    const follow = model.requests[2]!;
    checks.follow = body(follow).includes('你指的是哪位画家？') && follow.at(-1)!.content!.includes('可回复的目标 seq：5');
    const other = event('你知道他是谁吗', 6);
    other.segments.unshift({ type: 'reply', messageId: '1' });
    send(other);
    await app.ctx.chat.idle();
    checks.quote = body(model.requests[3]!).includes('引用 seq 1');
    send(event('小狼，另一个群', 7, 101));
    await app.ctx.chat.idle();
    checks.isolation = !body(model.requests[4]!).includes('画家');
    checks.delivery = adapter.sent.map(m => m.message.seq).join(',') === '3,7';
    if (show) console.log(JSON.stringify(model.requests.slice(1, 4), null, 2));
    return checks;
  } finally { await app.stop(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const checks = await replayConversation(process.argv.includes('--show'));
  console.log(JSON.stringify(checks));
  if (Object.values(checks).includes(false)) process.exitCode = 1;
}
