import test from 'node:test';
import assert from 'node:assert/strict';
import { replayConversation } from '../eval/conversation.js';
import { createApp } from '../src/app.js';
import { proactiveDefaults } from '../src/trigger-config.js';
import { config, deferred, event, FakeAdapter, FakeModel } from './fixtures.js';
import type { Model, ModelMessage, ModelOptions, ToolCall } from '../src/contracts.js';
import { SqliteStore } from '../src/store.js';

function settings() {
  const cfg = config(); cfg.chatEnabled = true;
  cfg.trigger = { privateReply: true, groupMention: true, groupKeywords: true, words: ['小狼'],
    proactive: { ...proactiveDefaults, enabled: true, idleMessages: 3, idleSeconds: 60 } };
  return cfg;
}

test('replying to a known bot receipt triggers immediately, without judging; nested quotes and other authors do not', async t => {
  const cfg = settings(), adapter = new FakeAdapter(), model = new FakeModel();
  cfg.trigger!.proactive!.enabled = false;
  const app = await createApp(cfg, { adapter, model }); t.after(() => app.stop());
  app.ctx.intake.receive(event('小狼，你怎么看', 1)); await app.ctx.chat.idle();
  const quote = event('ai 在哪', 2);
  quote.segments.unshift({ type: 'reply', messageId: '1001' });
  app.ctx.intake.receive(quote); await app.ctx.chat.idle();
  assert.equal(model.requests.length, 2); assert.equal(adapter.sent[1]?.message.id, '2');
  assert.equal(app.ctx.historyReader.recent(1).items[0]?.reason, 'quote');
  const other = event('这是谁说的', 3);
  other.segments.unshift({ type: 'reply', messageId: 'unknown', sender: 'someone-else', segments: [{ type: 'reply', messageId: '1001', sender: adapter.account }] });
  app.ctx.intake.receive(other); await app.ctx.chat.idle();
  assert.equal(adapter.sent.length, 2);
});

const action = (id: string, name: string, args: object): ToolCall => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const say = (target: number, messages: string[], final = true) => action(messages.join('-'), 'reply', { target, messages, final });

test('one observation can address several participants, use read tools and send several times', async t => {
  const adapter = new FakeAdapter();
  const requests: string[][] = [];
  const model: Model = { async complete(messages, tools) {
    requests.push(tools.map(tool => tool.function.name));
    const calls = requests.length === 1 ? [say(2, ['我翻翻。等下。'], false), action('time', 'current_time', {})]
      : [say(1, ['找到了'], false), say(2, ['两百', '涨了'])];
    assert.match(JSON.stringify(messages), /第一件事/);
    return { role: 'assistant', content: '不对外发送', tool_calls: calls };
  } };
  const app = await createApp(settings(), { model, adapter }); t.after(() => app.stop());
  app.ctx.tools.register({ name: 'write_test', description: 'write', effect: 'write', parameters: { type: 'object' }, async execute() {} });
  for (const [i, text] of ['第一件事','第二件事','第三件事'].entries()) adapter.receive!(event(text, i+1, 100, 300+i));
  await app.ctx.chat.idle();
  assert.equal(requests.length, 2);
  assert.ok(requests.every(names => names.includes('reply') && names.includes('finish') && !names.includes('write_test')));
  assert.deepEqual(adapter.sent.map(item => [item.message.seq,item.text,item.part]), [[2,'我翻翻。等下。',0],[1,'找到了',0],[2,'两百',1],[2,'涨了',2]]);
  const store = app.ctx.store as SqliteStore;
  assert.deepEqual(store.records({limit:10}).slice(-4).map(row => row.text), adapter.sent.map(row => row.text));
  const runs = store.recent(3).items.map(item => store.inspectRun(item.id));
  assert.equal(new Set(runs.map(run => run?.id)).size, 1);
  assert.ok(runs.every(run => run?.state === 'completed' && run.through_seq === 3));
});

test('invalid targets and plain text cannot leak into QQ; silence is a successful observation', async t => {
  const adapter = new FakeAdapter(); let step = 0;
  const model: Model = { async complete() {
    if (++step === 1) return { role: 'assistant', content: 'draft' };
    return { role: 'assistant', content: null, tool_calls: [step === 2 ? say(999,['wrong']) : action('end','finish',{})] };
  } };
  const app = await createApp(settings(), { model, adapter }); t.after(() => app.stop());
  for (let i=1;i<=3;i++) adapter.receive!(event('旁听', i));
  await app.ctx.chat.idle();
  assert.equal(step, 3);
  assert.equal(adapter.sent.length, 0);
  assert.equal(app.ctx.historyReader.recent(1).items[0]?.state, 'completed');
});

test('a direct summons waits for the active observation and cannot enter its history snapshot', async t => {
  const cfg = settings(), adapter = new FakeAdapter(), started = deferred(), resume = deferred();
  cfg.trigger!.proactive!.idleMessages = 1;
  const seen: string[] = [];
  const model: Model = { async complete(input, tools) {
    seen.push(JSON.stringify(input));
    if (seen.length === 1) {
      started.resolve();
      await resume.promise;
      return { role: 'assistant', content: null, tool_calls: [action('history', 'read_chat_history', { seq: 1, count: 10 })] };
    }
    const observing = tools.some(tool => tool.function.name === 'finish');
    return { role: 'assistant', content: null, tool_calls: [observing ? say(1, ['先说完']) : say(2, ['收到'])] };
  } };
  const app = await createApp(cfg, { model, adapter }); t.after(() => app.stop());
  adapter.receive!(event('闲聊', 1));
  await started.promise;
  adapter.receive!(event('小狼 新的要求', 2));
  resume.resolve();
  await app.ctx.chat.idle();
  assert.equal(seen.length, 3);
  const history = JSON.parse(JSON.parse(seen[1]!).find((item: ModelMessage) => item.role === 'tool').content);
  assert.equal(history.ok, true);
  assert.match(JSON.stringify(history.result), /闲聊/);
  assert.doesNotMatch(seen[1]!, /新的要求/);
  assert.match(seen[2]!, /新的要求/);
  assert.deepEqual(adapter.sent.map(item => item.text), ['先说完', '收到']);
});

test('a plain-text draft stays unsent, returns to the model and forces the next step to act', async t => {
  const options: (ModelOptions | undefined)[] = [];
  const model: Model = { async complete(messages, _tools, _signal, option) {
    if (options.push(option) === 1) return { role: 'assistant', content: '草稿', reasoning_content: '想法' };
    assert.deepEqual(messages.at(-2), { role: 'assistant', content: '草稿', reasoning_content: '想法' });
    return { role: 'assistant', content: null, tool_calls: [say(1, ['发出'])] };
  } };
  const adapter = new FakeAdapter(), app = await createApp(config(), { model, adapter }); t.after(() => app.stop());
  adapter.receive!(event('小狼', 1));
  await app.ctx.chat.idle();
  assert.deepEqual(adapter.sent.map(item => item.text), ['发出']);
  assert.equal(options[0], undefined);
  assert.deepEqual(options[1], { thinking: false, toolChoice: 'required' });
});

test('a direct request refuses silent completion and reserves the last step for reply', async t => {
  const cfg = config(), adapter = new FakeAdapter();
  cfg.limits.steps = 2;
  const calls: string[][] = [];
  const model: Model = { async complete(_, tools) {
    calls.push(tools.map(tool => tool.function.name));
    return { role: 'assistant', content: null, tool_calls: [calls.length === 1 ? action('end','finish',{}) : say(1,['好了'])] };
  } };
  const app = await createApp(cfg, { model, adapter }); t.after(() => app.stop());
  adapter.receive!(event('你好', 1, null));
  await app.ctx.chat.idle();
  assert.deepEqual(calls[1], ['reply']);
  assert.deepEqual(adapter.sent.map(item => item.text), ['好了']);
});

test('reply budget is cumulative and a rejected batch sends no partial content', async t => {
  const adapter = new FakeAdapter();
  const inputs: string[] = [];
  const model: Model = { async complete(messages) {
    inputs.push(messages.at(-1)?.content ?? '');
    const call = [say(1,['一','二','三','四'], false), say(1,['五','六']), say(1,['五六'])][inputs.length-1]!;
    return { role: 'assistant', content: null, tool_calls: [call] };
  } };
  const app = await createApp(config(), { model, adapter }); t.after(() => app.stop());
  adapter.receive!(event('小狼', 1));
  await app.ctx.chat.idle();
  assert.equal(JSON.parse(inputs[2]!).remaining, 1);
  assert.deepEqual(adapter.sent.map(item => item.part), [0,1,2,3,4]);
  assert.equal(adapter.sent.at(-1)?.text, '五六');
  const quotation = event('引用', 2);
  quotation.segments.unshift({ type: 'reply', messageId: '1005' });
  const source = app.ctx.store.admit({ ...app.ctx.store.record(1)!.message, ...quotation, key: 'test-quote' })!;
  assert.equal(source.segments[0]?.type === 'reply' && source.segments[0].seq, 6);
});

test('history remains searchable without the memory plugin, within the run and session', async t => {
  const cfg = config(), adapter = new FakeAdapter();
  cfg.plugins!.entries.push({ id: 'xiaolang-memory', module: './xiaolang-memory/index.mjs', enabled: false });
  const app = await createApp(cfg, { model: new FakeModel(), adapter }); t.after(() => app.stop());
  assert.equal(app.ctx.get('memory'), undefined);
  adapter.receive!(event('小狼', 1));
  await app.ctx.chat.idle();
  adapter.receive!(event('别的群', 2, 101));
  adapter.receive!(event('下一轮', 3));
  const message = app.ctx.store.record(1)!.message;
  const search = (args: object) => app.ctx.tools.execute(action('history', 'read_chat_history', args), message, new AbortController().signal, 2);
  assert.deepEqual(await search({ seq: 3 }), []);
  assert.deepEqual(await search({ query: '下一轮', before: 9999 }), { matches: [] });
  const result = await search({ direction: 'out', fromTime: message.time, before: 9999 }) as { matches: { user: string; text: string }[] };
  assert.equal(result.matches[0]?.user, adapter.account);
  assert.equal(result.matches[0]?.text, '收到。');
  const seconds = Math.floor(message.time / 1000);
  assert.deepEqual(await search({ direction: 'out', fromTime: seconds, toTime: seconds + 60 }), result);
});

test('overheard admin messages cannot grant write access to the observing agent', async t => {
  const cfg = settings(), adapter = new FakeAdapter();
  cfg.trigger!.proactive!.idleMessages = 1;
  let writes = 0, step = 0;
  const model: Model = { async complete() {
    const call = ++step === 1 ? action('try', 'side_effect', {}) : action('finish', 'finish', {});
    return { role: 'assistant', content: null, tool_calls: [call] };
  } };
  const app = await createApp(cfg, { model, adapter }); t.after(() => app.stop());
  app.ctx.tools.register({ name: 'side_effect', effect: 'write', access: 'admin', description: 'write', parameters: { type: 'object' },
    async execute() { writes++; } });
  adapter.receive!(event('随口一说'));
  await app.ctx.chat.idle();
  assert.equal(step, 2);
  assert.equal(writes, 0);
  assert.equal(adapter.sent.length, 0);
});

test('an observation held across a direct request can see the confirmed reply', async t => {
  const cfg = settings(), adapter = new FakeAdapter();
  const seen: string[] = [];
  const model: Model = { async complete(input, tools) {
    seen.push(JSON.stringify(input));
    const observing = tools.some(tool => tool.function.name === 'finish');
    return { role: 'assistant', content: null, tool_calls: [observing ? action('done', 'finish', {}) : say(2, ['已经回答过了'])] };
  } };
  const app = await createApp(cfg, { adapter, model }); t.after(() => app.stop());
  adapter.receive!(event('先前的问题', 1));
  adapter.receive!(event('小狼 我来问一下', 2));
  await app.ctx.chat.idle();
  assert.equal(seen.length, 2);
  assert.match(seen[1]!, /已经回答过了/);
  assert.equal(seen[1]!.split('先前的问题').length, 2);
  assert.equal(adapter.sent.length, 1);
});

test('direct requests can finish after a confirmed reply without sending filler', async t => {
  const adapter = new FakeAdapter(), available: boolean[] = [];
  let receipt;
  const model: Model = { async complete(input, tools) {
    available.push(tools.some(tool => tool.function.name === 'finish'));
    if (available.length === 2) receipt = JSON.parse(input.find(item => item.role === 'tool')!.content!).result;
    const call = available.length === 1 ? say(1, ['做好了'], false) : action('end', 'finish', {});
    return { role: 'assistant', content: null, tool_calls: [call] };
  } };
  const app = await createApp(config(), { model, adapter }); t.after(() => app.stop());
  adapter.receive!(event('小狼', 1));
  await app.ctx.chat.idle();
  assert.deepEqual(available, [false, true]);
  assert.deepEqual(receipt, { sent: 1, remaining: 4, receipts: [{ part: 1, id: '1001' }] });
  assert.equal(adapter.sent.length, 1);
  assert.equal(app.ctx.historyReader.recent(1).items[0]?.state, 'completed');
});

test('follow-up retrieves original hits, excluding the question and suppressed messages', async t => {
  const cfg = settings(), adapter = new FakeAdapter();
  cfg.trigger!.proactive!.enabled = false;
  let step = 0;
  const model = new FakeModel(async () => ++step === 1
    ? { role: 'assistant', content: null, tool_calls: [action('search', 'read_chat_history', { query: '建国' })] }
    : { role: 'assistant', content: '查过了' });
  const app = await createApp(cfg, { model, adapter }); t.after(() => app.stop());
  const send = async (text: string, id: number, group = 100) => {
    adapter.receive!(event(text, id, group));
    await app.ctx.chat.idle();
  };
  await send('灭建国出自转发', 1);
  await send('莱建国出自卡片', 2);
  await send('小狼，狼建国是谁', 3);
  await send('小狼，这俩是谁', 4, 101);
  assert.doesNotMatch(model.requests.at(-1)!.at(-1)!.content!, /上次检索/);
  (app.ctx.store as SqliteStore).database.prepare('INSERT INTO memory_suppressed VALUES(?)').run(2);
  await send('小狼，这俩是谁', 5);
  const input = model.requests.at(-1)!.at(-1)!.content!;
  assert.match(input, /上次检索命中.*seq 1.*灭建国/);
  assert.doesNotMatch(input, /莱建国|狼建国是谁/);
  await send('小狼，谁说的', 6);
  assert.match(model.requests.at(-1)!.at(-1)!.content!, /上次检索命中.*灭建国/);
  await send('小狼，今天天气如何', 7);
  assert.doesNotMatch(model.requests.at(-1)!.at(-1)!.content!, /上次检索命中/);
  const quoted = event('展开说说', 8);
  quoted.segments.unshift({ type: 'reply', messageId: '1001' });
  adapter.receive!(quoted);
  await app.ctx.chat.idle();
  assert.match(model.requests.at(-1)!.at(-1)!.content!, /上次检索命中.*灭建国/);
});

test('empty or self-only birthday searches stop even in a parallel batch and leave reply available', async t => {
  const cfg = settings(), adapter = new FakeAdapter();
  const available: string[][] = [];
  const model = new FakeModel(async (_, tools) => {
    available.push(tools.map(t => t.function.name));
    return available.length === 1 ? { role: 'assistant', content: null,
      tool_calls: ['生日','生日快乐','祝福'].map(query => action(query, 'read_chat_history', { query })) }
      : { role: 'assistant', content: '没有查到' };
  });
  const app = await createApp(cfg, { model, adapter }); t.after(() => app.stop());
  adapter.receive!(event('小狼，生日是哪天'));
  await app.ctx.chat.idle();
  assert.ok(available[0]!.includes('read_chat_history'));
  assert.ok(available[1]!.includes('reply') && !available[1]!.some(name => ['read_chat_history','wiki_read','wiki_search'].includes(name)));
  assert.match(JSON.stringify(model.requests[1]), /retrieval_limit/);
  assert.equal(adapter.sent[0]?.text, '没有查到');
});

test('a backlog target beyond 500 records is restored once, respecting deletion, session and snapshot', async t => {
  const cfg = config();
  cfg.chatEnabled = false;
  const app = await createApp(cfg, { model: new FakeModel(), adapter: new FakeAdapter() });
  t.after(() => app.stop());
  const { intake, conversation, store } = app.ctx;
  intake.receive(event('旧目标', 1));
  intake.receive(event('跨群', 2, 101));
  for (let i = 3; i <= 505; i++) intake.receive(event('普通消息' + i, i));
  const message = store.record(1)!.message;
  const prepare = (inputs: number[]) => conversation.prepare({ id: 'test', reason: 'proactive', message,
    through: 504, observation: { id: 'pending', inputs } }, new AbortController().signal);
  const timeline = (await prepare([1])).timeline!;
  assert.deepEqual(timeline.map(row => row.seq), [1, ...Array.from({ length: 500 }, (_, i) => i + 5)]);
  await assert.rejects(prepare([2]), /cancelled/);
  await assert.rejects(prepare([505]), /cancelled/);
  (store as SqliteStore).database.exec('INSERT INTO memory_suppressed VALUES(1)');
  await assert.rejects(prepare([1]), /cancelled/);
});

test('delayed observation, follow-up and quoted diversion retain timeline and separate targets', async () => {
  const checks = await replayConversation();
  assert.deepEqual(Object.entries(checks).filter(([, ok]) => !ok), []);
});
