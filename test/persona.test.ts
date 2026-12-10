import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from 'cordis';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cleanup as personaCleanup } from '../src/persona-cleanup.js';
import { PersonaExpression } from '../src/persona.js';
import { personaDefaults, personaSchema } from '../src/persona-config.js';
import { ConfigurationStore } from '../src/configuration.js';
import { SqliteStore } from '../src/store.js';
import { createApp } from '../src/app.js';
import { createExpressionTables, formStats, plainText } from '../src/expression.js';
import { Sender, sentenceParts, tidyText } from '../src/output.js';
import type { Message, Segment } from '../src/contracts.js';
import { config, event, FakeAdapter, FakeModel } from './fixtures.js';
import { writeFile, rm } from 'node:fs/promises';

/** Topic vectors: cats, games, anything else. */
const topic = (text: string) => text.includes('猫') ? [1, 0, 0] : text.includes('游戏') ? [0, 1, 0] : [0, 0, 1];
function setup(path = ':memory:', options: { excludedUserIds?: string[]; embed?: (texts: string[]) => Promise<number[][]> } = {}) {
  const cfg = config(); cfg.database = path; cfg.character = { ...personaDefaults, excludedUserIds: options.excludedUserIds ?? [] };
  const ctx = new Context(), store = new SqliteStore(path, new Map([['persona', personaCleanup]])); ctx.provide('store', store);
  const embedded: string[][] = [];
  ctx.provide('memory', { embed: async (texts: string[]) => { embedded.push(texts); return options.embed ? options.embed(texts) : texts.map(topic); }, sourceAllowed: () => true } as never);
  const persona = new PersonaExpression(ctx, cfg);
  let time = 1800000000000, id = 0;
  const add = (text: string | Segment[], user = 'A', session = 'G', extra: Partial<Message> = {}) => {
    id++; time += 30_000;
    const segments = typeof text === 'string' ? [{ type: 'text' as const, text }] : text;
    return store.admit({ ...event('', id, session, user), segments, key: `k${id}`, platform: 'mock', session, text: segments.map(part => part.type === 'text' ? part.text : '').join(''), seq: 0, time, ...extra } as Message)!;
  };
  return { ctx, cfg, store, persona, add, embedded, wait: (ms: number) => { time += ms; }, close: async () => { await persona.stop(); persona.close(); store.close(); await ctx.fiber.dispose(); } };
}

test('pairs come from quotes or the previous message of someone else, and only short human speech counts', async () => {
  const s = setup();
  try {
    const cat = s.add('我家猫今天把杯子推下去了');
    s.add('哈哈哈它就是故意的', 'B');                                    // adjacent response
    s.add('而且还看着我', 'B');                                          // same speaker continues: no pair
    s.add('/help', 'C'); s.add('看这个 https://example.com', 'C'); s.add('正在下载: 某个视频', 'C');   // command, link, template line: not speech
    s.add('机器人播报', 'BOT', 'G', { metadata: { author: { bot: true } } });
    s.add('这个回复很长'.repeat(15), 'D');                                // over 60 characters: statistics only
    s.add([{ type: 'reply', messageId: 'k1', seq: cat.seq }, { type: 'text', text: '猫都这样' }], 'E');   // quote
    s.wait(11 * 60_000); s.add('晚上好', 'F');                           // more than 10 minutes later: no pair
    await s.persona.learn();
    const pairs = s.persona.list().pairs.map(pair => [pair.context, pair.reply]);
    assert.deepEqual(pairs.sort(), [['我家猫今天把杯子推下去了', '哈哈哈它就是故意的'], ['我家猫今天把杯子推下去了', '猫都这样']].sort());
    assert.equal(s.persona.status().lines, 6, 'statistics count every human text message, long ones included');
    assert.equal(s.persona.status().embedded, 2);
    assert.equal(plainText([{ type: 'text', text: '<faceType=1,faceId="5">' }]), '');
  } finally { await s.close(); }
});

test('each reply gets the group\'s form numbers and the nearest pairs, never recent, blocked or excluded ones', async () => {
  const s = setup(':memory:', { excludedUserIds: ['X'] });
  try {
    for (let i = 0; i < 60; i++) { s.add(`今天玩什么游戏${i}`); s.add(i % 2 ? `随便${i}` : `玩个毛线${i}。`, 'B'); }
    s.add('猫为什么老是半夜跑酷'); const blocked = s.add('猫就是这样', 'C');
    s.add('猫咪踩奶是什么意思'); s.add('舒服了呗', 'X');
    for (let i = 0; i < 40; i++) s.add(`闲聊${i}`, i % 2 ? 'A' : 'D');
    await s.persona.learn();
    s.persona.mutate({ action: 'block', seq: blocked.seq });
    const message = s.add('猫半夜不睡觉怎么办');
    const text = await s.persona.prepare(message, new AbortController().signal);
    assert.match(text, /本群说话习惯：代码统计最近 \d+ 条群友消息/); assert.match(text, /带逗号/); assert.ok(!text.includes('句号'), 'nothing in the references discourages sentence ends');
    const examples = text.split('\n').filter(line => line.startsWith('「'));
    assert.ok(examples.length >= 1 && examples.length <= 6);
    assert.ok(!text.includes('→「猫就是这样」'), 'blocked'); assert.ok(!text.includes('舒服了呗'), 'excluded sender');
    assert.ok(!/闲聊3\d/.test(text), 'pairs from the last 30 messages are already in the history');
    const empty = new DatabaseSync(':memory:'); createExpressionTables(empty); assert.equal(formStats(empty, 'G'), undefined, 'no statistics without data'); empty.close();
  } finally { await s.close(); }
});

test('an embedding failure leaves the statistics and never holds up the reply', async () => {
  const s = setup(':memory:', { embed: async () => { throw Object.assign(new Error('down'), { code: 'embedding_network' }); } });
  try {
    for (let i = 0; i < 120; i++) s.add(`第${i}句`, i % 2 ? 'A' : 'B');
    await s.persona.learn();
    assert.equal(s.persona.status().embedded, 0); assert.ok(s.persona.status().error);
    const text = await s.persona.prepare(s.add('怎么了'), new AbortController().signal);
    assert.match(text, /本群说话习惯/); assert.ok(!text.includes('「'));
  } finally { await s.close(); }
});

test('erasing a message removes the pairs it is part of', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xiaolang-expression-delete-')), path = join(root, 'chat.sqlite'), s = setup(path);
  try {
    const context = s.add('猫今天吐毛球了'); s.add('多喂点化毛膏', 'B');
    await s.persona.learn(); assert.equal(s.persona.status().pairs, 1);
    const conversation = s.store.conversations().items[0]!;
    s.store.deleteData({ kind: 'message', id: conversation.id, seq: context.seq });
    assert.equal(s.persona.status().pairs, 0); assert.equal(s.persona.status().lines, 1);
  } finally { await s.close(); rmSync(root, { recursive: true, force: true }); }
});

test('the retired supplement is archived and never injected', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xiaolang-persona-archive-')), path = join(root, 'chat.sqlite');
  const raw = new DatabaseSync(path);
  raw.exec('CREATE TABLE persona_document(id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL)');
  raw.prepare('INSERT INTO persona_document VALUES (1,?)').run(JSON.stringify({ text: '旧的学习补充', enabled: true, version: 3, updated: 1, sources: [] })); raw.close();
  const s = setup(path);
  try {
    const parts = s.persona.promptParts(s.add('你好'));
    assert.equal(parts.reference, ''); assert.ok(!parts.instructions.includes('旧的学习补充'));
    assert.equal((s.persona.detail('supplement') as { text: string }).text, '旧的学习补充');
    createExpressionTables(new DatabaseSync(':memory:'));
  } finally { await s.close(); rmSync(root, { recursive: true, force: true }); }
});

test('replies lose Markdown but keep their sentence ends, and a group reply is sent sentence by sentence', async () => {
  assert.equal(tidyText('**重点**是这个。'), '重点是这个。');
  assert.equal(tidyText('- 第一条\n2. 第二条\n## 标题'), '第一条\n第二条\n标题');
  assert.deepEqual(sentenceParts('橘猫穿个猪衣服。你就当它是猪了？行吧。', 5), ['橘猫穿个猪衣服。', '你就当它是猪了？', '行吧。']);
  assert.deepEqual(sentenceParts('一。二。三。四。', 2), ['一。', '二。三。四。']);
  const store = new SqliteStore(':memory:'), adapter = new FakeAdapter(), sender = new Sender(store, adapter, 2000, () => {}, true);
  try {
    const message = store.admit({ ...event('小狼', 1, 'G'), key: 'k1', platform: 'mock', session: 'G', text: '小狼', seq: 0 } as Message)!;
    const turn = store.createTurn(message, 'keyword');
    await sender.send(turn, '不想玩。你自己玩去。', [{ role: 'assistant', content: '不想玩。你自己玩去。' }], new AbortController().signal);
    assert.deepEqual(adapter.sent.map(item => item.text), ['不想玩。', '你自己玩去。']);
    assert.equal(store.records({ limit: 10 }).find(row => row.direction === 'out')!.text, '不想玩。\n你自己玩去。');
  } finally { store.close(); }
});

test('ordinary replies carry the expression references in the last message and never call the chat model for learning', async () => {
  const cfg = config(); cfg.character = structuredClone(personaDefaults);
  const adapter = new FakeAdapter(), model = new FakeModel(), app = await createApp(cfg, { adapter, model });
  try {
    adapter.receive!(event('小狼你好')); await app.ctx.chat.idle();
    assert.equal(adapter.sent.length, 1); assert.equal(model.requests.length, 1);
    const [system] = model.requests[0]!;
    assert.equal(system!.role, 'system'); assert.match(system!.content!, /不用 Markdown/); assert.ok(!system!.content!.includes('句号'));
    assert.ok(!model.requests[0]!.some(message => message.content?.startsWith('学习补充')));
  } finally { await app.stop(); }
});

test('persona plugin settings persist through the existing apply workflow and preserve a legacy custom anchor', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xiaolang-persona-settings-')), path = join(root, 'config.json');
  try {
    const cfg = config(); cfg.database = join(root, 'chat.sqlite'); cfg.persona = '原本自己设定的人设';
    await writeFile(path, JSON.stringify(cfg));
    const settings = await ConfigurationStore.load(path, () => {}, () => true, {});
    settings.bindPlugins(() => [{ id: 'xiaolang-persona', title: '人设与表达', kind: 'builtin', module: 'src/persona.ts', state: 'active', dependencies: [], provides: ['persona'] }]);
    settings.registerPlugin('xiaolang-persona', personaSchema);
    const before = await settings.plugin('xiaolang-persona'); assert.equal((before.config as Record<string, unknown>).anchor, cfg.persona);
    await settings.savePlugin('xiaolang-persona', { revision: before.revision, config: personaDefaults });
    const next = await ConfigurationStore.load(path, () => {}, () => true, {});
    assert.equal(next.config.character?.anchor, personaDefaults.anchor); assert.equal(next.config.character?.learningEnabled, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
