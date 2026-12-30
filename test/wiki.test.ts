import type { SqliteStore } from '../src/store.js';
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import type { ChatMemory } from '../src/memory.js';
import type { ModelMessage } from '../src/contracts.js';
import { memoryDefaults } from '../src/memory-config.js';
import { config, event, FakeAdapter, FakeModel, deferred } from './fixtures.js';

const call = (name: string, args = {}) => ({ id: name, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } });
const response = (...calls: ReturnType<typeof call>[]): ModelMessage => ({ role: 'assistant', content: null, tool_calls: calls });
const edit = { kind: 'people', key: '200', sources: [1], version: 0, content: '# 小明\n外号小莓\n## 关系印象\n爱互相吐槽。\n不应自动注入', reason: '本人确认' };
async function fixture(t: TestContext, model = new FakeModel(async () => response(call('finish'))), enabled = true) {
  const root = mkdtempSync(join(tmpdir(), 'xl-wiki-')), cfg = config();
  cfg.database = join(root, 'chat.sqlite'); cfg.chatEnabled = false;
  cfg.memory = { ...memoryDefaults, enabled };
  const adapter = new FakeAdapter(), app = await createApp(cfg, { adapter, model: new FakeModel(), memoryModel: model });
  t.after(async () => { await app.stop(); rmSync(root, { recursive: true, force: true }); });
  const { intake, store, tools } = app.ctx, memory = app.ctx.memory as ChatMemory;
  const invoke = (seq: number, name: string, args = {}) => tools.execute(call(name, args), store.record(seq)!.message, new AbortController().signal);
  return { root: join(root, 'wiki'), adapter, intake, store: store as SqliteStore, tools, memory, wiki: memory.wiki, invoke };
}
test('Wiki maintenance uses the Agent with scoped tools, no QQ access and no automatic fact injection', async t => {
  const model = new FakeModel(async (_, tools) => {
    assert.deepEqual(tools.map(s => s.function.name).sort(), ['finish','read_chat_history','wiki_read','wiki_search','wiki_write']);
    return response(call('wiki_write', edit), call('finish'));
  });
  const { adapter, intake, store, memory, wiki, root, invoke } = await fixture(t, model);
  intake.receive(event('我外号叫小莓'));
  await memory.process();
  assert.equal(memory.status().processedThrough, 1);
  const page = wiki.all()[0]!;
  assert.equal(page.content, edit.content);
  assert.match(readFileSync(join(root, 'people', page.id + '.md'), 'utf8'), /小莓/);
  assert.ok(readFileSync(join(root, 'index.md'), 'utf8').includes(page.id));
  assert.equal(adapter.sent.length, 0);
  const message = store.record(1)!.message;
  const view = await memory.prepare({ message, id: 'a', reason: 'keyword' }, new AbortController().signal);
  assert.equal(view?.recall.length, 1);
  assert.match(view!.recall[0]!.text, /爱互相吐槽/);
  assert.doesNotMatch(JSON.stringify(view), /不应自动注入/);
  memory.settings.impression = false;
  assert.deepEqual((await memory.prepare({ message, id: 'b', reason: 'keyword' }, new AbortController().signal))?.recall, []);
  assert.match(JSON.stringify(await invoke(1, 'wiki_search', { query: '莓' })), /小莓/);
  assert.match(JSON.stringify(await invoke(1, 'wiki_read', { key: '200', kind: 'people' })), /小莓/);
});
test('session boundaries cover aliases, exact IDs, evidence, admin actions and future sources', async t => {
  const { intake, invoke, wiki } = await fixture(t);
  intake.receive(event('私聊', 1, null)); intake.receive(event('甲群', 2)); intake.receive(event('乙群', 3, 101)); intake.receive(event('成员', 4, 100, 202));
  await invoke(1, 'wiki_write', edit);
  const page = wiki.all()[0]!;
  for (const seq of [2, 3, 4]) {
    assert.deepEqual(await invoke(seq, 'wiki_search'), { items: [], next: null });
    await assert.rejects(invoke(seq, 'wiki_read', { id: page.id }), { code: 'memory_not_found' });
  }
  await assert.rejects(invoke(2, 'wiki_write', edit));
  await assert.rejects(invoke(2, 'wiki_write', { ...edit, sources: [4] }));
  await assert.rejects(invoke(4, 'wiki_write', { ...edit, sources: [4] }), { code: 'tool_admin_required' });
  await assert.rejects(invoke(2, 'wiki_forget', { id: page.id, version: 1 }));
  await invoke(2, 'wiki_write', { ...edit, sources: [2] });
  assert.equal(wiki.all().length, 2);
  assert.deepEqual(await invoke(3, 'wiki_search'), { items: [], next: null });
});
test('multi-session batches commit only after every session succeeds, including zero edits', async t => {
  let bad = true;
  const model = new FakeModel(async messages => {
    const input = JSON.parse(messages[1]!.content!);
    assert.equal(input.messages.length, 1);
    if (input.messages[0].seq === 1) return response(call('wiki_write', edit), call('finish'));
    assert.deepEqual(input.related, []);
    return bad ? response(call('wiki_write', edit), call('finish')) : response(call('finish'));
  });
  const { intake, memory, wiki } = await fixture(t, model);
  intake.receive(event('群消息')); intake.receive(event('私聊', 2, null));
  await memory.process();
  assert.equal(wiki.state().cursor, 0); assert.equal(wiki.all().length, 0);
  bad = false; await memory.process();
  assert.equal(wiki.state().cursor, 2); assert.equal(wiki.all().length, 1);
});
test('owner edits win over stale agents and do not change a running chat snapshot', async t => {
  const { root, wiki, intake, memory, store, tools, invoke } = await fixture(t);
  intake.receive(event('一')); await invoke(1, 'wiki_write', edit);
  const old = wiki.all()[0]!, path = join(root, 'people', old.id + '.md');
  const message = store.record(1)!.message, signal = new AbortController().signal;
  await memory.prepare({ message, id: 'r', reason: 'keyword' }, signal);
  writeFileSync(path, readFileSync(path, 'utf8').replace('小莓', '主人修改'));
  await assert.rejects(invoke(1, 'wiki_write', { ...edit, version: 1, content: '过时修改' }), { code: 'memory_conflict' });
  assert.equal(wiki.get(old.id)?.version, 2);
  assert.match(JSON.stringify(await tools.execute(call('wiki_read', { id: old.id }), message, signal)), /小莓/);
  assert.match(JSON.stringify(await invoke(1, 'wiki_read', { id: old.id })), /主人修改/);
  assert.equal(memory.detail(old.id).history.items.length, 2);
  await memory.mutate({ action: 'update', value: { ...edit, id: old.id, version: 2 } });
  assert.equal(wiki.get(old.id)?.version, 3);
  const rules = join(root, 'AGENTS.md'), before = readFileSync(rules, 'utf8');
  rmSync(path); symlinkSync(rules, path);
  await assert.rejects(invoke(1, 'wiki_write', { ...edit, version: 3 }), { code: 'wiki_unsafe_path' });
  assert.equal(readFileSync(rules, 'utf8'), before);
});
test('forgetting while maintenance runs removes all versions and blocks stale resurrection', async t => {
  const started = deferred(), release = deferred();
  const model = new FakeModel(async () => { started.resolve(); await release.promise; return response(call('finish')); });
  const { intake, memory, wiki, invoke, root, store } = await fixture(t, model);
  intake.receive(event('忘记我')); await invoke(1, 'wiki_write', edit);
  const page = wiki.all()[0]!;
  const processing = memory.process(); await started.promise;
  await invoke(1, 'wiki_forget', { id: page.id, version: 1 }); release.resolve(); await processing;
  assert.equal(wiki.state().cursor, 0); assert.deepEqual(wiki.history(page.id), []);
  assert.ok(!existsSync(join(root, 'people', page.id + '.md')));
  assert.equal(store.sourceAllowed(1), false); assert.ok(store.record(1));
  assert.deepEqual(await invoke(1, 'read_chat_history', { seq: 1 }), []);
  await memory.process(); assert.equal(wiki.state().cursor, 1); assert.equal(model.requests.length, 1);
});
test('source deletion purges markdown, revisions and generated log, even after rebuilding the index', async t => {
  const { intake, wiki, invoke, store, root } = await fixture(t);
  intake.receive(event('一')); await invoke(1, 'wiki_write', edit);
  const page = wiki.all()[0]!;
  wiki.db.exec('DELETE FROM wiki_pages; DELETE FROM wiki_versions');
  wiki.sync(true); assert.equal(wiki.get(page.id)?.content, edit.content);
  store.deleteData({ kind: 'message', id: store.conversations().items[0]!.id, seq: 1 });
  assert.ok(!existsSync(join(root, 'people', page.id + '.md')));
  assert.ok(!readFileSync(join(root, 'log.md'), 'utf8').includes(page.id));
  assert.deepEqual(wiki.history(page.id), []);
});
test('disabled Wiki exposes only conversation history', async t => {
  const { tools, intake, invoke } = await fixture(t, undefined, false);
  intake.receive(event('原文'));
  assert.ok(!tools.list().some(tool => tool.name.startsWith('wiki_')));
  assert.match(JSON.stringify(await invoke(1, 'read_chat_history')), /原文/);
});

test('legacy migration queues only allowed evidence, keeps current cursor and survives restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'xl-wiki-upgrade-')), cfg = config();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cfg.database = join(root, 'legacy.sqlite'); cfg.chatEnabled = false;
  cfg.memory = { ...memoryDefaults, enabled: true };
  const { SqliteStore } = await import('../src/store.js'), { MemoryRepository } = await import('./legacy-memory.js');
  const { normalize } = await import('../src/messages.js');
  const store = new SqliteStore(cfg.database), legacy = new MemoryRepository(cfg.database, memoryDefaults);
  for (let seq = 1; seq <= 5; seq++) store.admit(normalize(event('消息' + seq, seq), new FakeAdapter(), [])!);
  for (let seq = 1; seq <= 4; seq++) legacy.write({ kind: 'profile', content: '旧档' + seq, people: ['200'], sources: [seq], importance: 3,
    validUntil: seq === 2 ? '2020-01-01T00:00:00Z' : null });
  legacy.meta('cursor', '4');
  store.database.exec("INSERT INTO memory_suppressed VALUES(3); UPDATE memory_items SET deleted=1 WHERE content='旧档4'");
  legacy.close(); store.close();
  const gate = deferred();
  const model = new FakeModel(async () => { await gate.promise; return response(call('finish')); });
  const start = () => createApp(cfg, { adapter: new FakeAdapter(), model: new FakeModel(), memoryModel: model });
  const app = await start();
  try {
    const memory = app.ctx.memory as ChatMemory;
    gate.resolve(); await memory.process();
    assert.equal(memory.wiki.state().pending, 0);
    assert.equal(memory.wiki.state().cursor, 4);
    assert.deepEqual(JSON.parse(model.requests[0]![1]!.content!).messages.map((r: { seq: number }) => r.seq), [1]);
    assert.doesNotMatch(JSON.stringify(model.requests), /旧档/);
  } finally { await app.stop(); }
  const next = await start();
  try {
    const memory = next.ctx.memory as ChatMemory;
    await memory.process();
    assert.equal(memory.wiki.state().cursor, 5);
    assert.equal(model.requests.length, 2);
    assert.equal(JSON.parse(model.requests[1]![1]!.content!).messages[0].seq, 5);
  } finally { await next.stop(); }
});

test('journal replays an interrupted Markdown replacement exactly once and protects owner rules', async t => {
  const { intake, wiki, invoke, root } = await fixture(t);
  intake.receive(event('一')); await invoke(1, 'wiki_write', edit);
  const page = wiki.all()[0]!, path = join(root, 'people', page.id + '.md');
  const initial = readFileSync(path, 'utf8');
  await invoke(1, 'wiki_write', { ...edit, version: 1, content: '第二稿' });
  writeFileSync(path, initial); wiki.db.exec('UPDATE wiki_pages SET dirty=1');
  wiki.sync(); wiki.sync();
  assert.match(readFileSync(path, 'utf8'), /第二稿/);
  assert.equal(wiki.history(page.id).length, 2);
  await assert.rejects(invoke(1, 'wiki_write', { ...edit, kind: '../persona', version: 1 }));
  await assert.rejects(invoke(1, 'wiki_write', { ...edit, path: '../AGENTS.md' }));
});

test('maintenance sees pages citing messages newer than its batch and may repair a failed write', async t => {
  let step = 0;
  const model = new FakeModel(async messages => {
    if (++step === 1) {
      assert.equal(JSON.parse(messages[1]!.content!).related[0]?.version, 1);
      return response(call('wiki_write', edit), { ...call('finish'), id: 'early' });
    }
    assert.match(messages.at(-1)!.content!, /wiki_incomplete/);
    return response({ ...call('wiki_write', { ...edit, version: 1, content: '# 小明\n合并' }), id: 'retry' }, call('finish'));
  });
  const { intake, memory, wiki, invoke } = await fixture(t, model);
  memory.settings.batchSize = 1;
  intake.receive(event('旧消息', 1)); intake.receive(event('记住我', 2));
  await invoke(2, 'wiki_write', { ...edit, sources: [2] });
  await memory.process();
  assert.equal(memory.status().extractionError, null);
  assert.ok(wiki.state().cursor >= 1);
  assert.match(wiki.all()[0]!.content, /合并/);
});
test('a damaged page blocks Wiki edits but neither startup nor chat', async t => {
  const root = mkdtempSync(join(tmpdir(), 'xl-wiki-damaged-')), cfg = config();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cfg.database = join(root, 'chat.sqlite'); cfg.memory = { ...memoryDefaults, enabled: true };
  const adapter = new FakeAdapter(), start = () => createApp(cfg, { adapter, model: new FakeModel(), memoryModel: new FakeModel(async () => response(call('finish'))) });
  const app = await start();
  app.ctx.intake.receive(event('小狼')); await app.ctx.chat.idle();
  const { store, tools } = app.ctx;
  await tools.execute(call('wiki_write', edit), store.record(1)!.message, new AbortController().signal);
  const page = (app.ctx.memory as ChatMemory).wiki.all()[0]!;
  await app.stop();
  rmSync(join(root, 'wiki', 'people', page.id + '.md'));
  const next = await start();
  try {
    next.ctx.intake.receive(event('小狼', 2)); await next.ctx.chat.idle();
    assert.equal(adapter.sent.length, 2);
    assert.throws(() => (next.ctx.memory as ChatMemory).list(''), { code: 'memory_conflict' });
  } finally { await next.stop(); }
});

test('pages removed with a deleted or forgotten source are rebuilt from the remaining evidence only', async t => {
  let seen: number[] = [];
  const model = new FakeModel(async messages => {
    const input = JSON.parse(messages[1]!.content!);
    if (input.review) seen.push(...input.messages.map((row: { seq: number }) => row.seq));
    return response(call('finish'));
  });
  const { intake, wiki, invoke, store, memory } = await fixture(t, model);
  for (const [seq, user] of [[1, 200], [2, 200], [3, 201], [4, 202], [5, 200]] as const) intake.receive(event('消息' + seq, seq, 100, user));
  await memory.process();
  const group = { kind: 'groups', key: '100', sources: [1, 2, 3, 4], version: 0, content: '# 群', reason: '整理' };
  await invoke(5, 'wiki_write', group);
  await invoke(5, 'wiki_write', { ...edit, sources: [1] });
  store.deleteData({ kind: 'message', id: store.conversations().items[0]!.id, seq: 4 });
  assert.equal(wiki.all().length, 1);
  await memory.process();
  assert.deepEqual(seen, [1, 2, 3]);
  assert.equal(wiki.state().pending, 0);
  // Forgetting user 200 hides seq 1 and keeps their other message, seq 2, out of the group rebuild.
  seen = [];
  await invoke(5, 'wiki_write', { ...group, sources: [1, 2, 3] });
  const person = wiki.all().find(page => page.kind === 'people')!;
  await invoke(5, 'wiki_forget', { id: person.id, version: 1 });
  assert.equal(wiki.all().length, 0);
  await memory.process();
  assert.deepEqual(seen, [3]);
});

test('direct recall respects preferences, topic, opt-out, session and speaker boundaries', async t => {
  const { intake, invoke, memory, store } = await fixture(t);
  intake.receive(event('以后用英文吧', 1));
  await invoke(1, 'wiki_write', { ...edit, content: '# 小明\n## 交流偏好\n\n英文交流\n## 共同经历\n- 上次搬到 NAS 的项目传完了。\n- 无关的其他细节' });
  intake.receive(event('还记得上次 NAS 的事吗', 2));
  intake.receive(event('还记得上次 NAS 的事吗', 3, 101));
  intake.receive(event('还记得上次 NAS 的事吗', 4, 100, 202));
  const recall = async (seq: number, reason = 'keyword') => (await memory.prepare({
    message: store.record(seq)!.message, reason, id: String(seq) }, new AbortController().signal))!.recall;
  assert.match((await recall(1))[0]!.text, /英文交流/);
  assert.doesNotMatch((await recall(1))[0]!.text, /传完/);
  assert.match((await recall(2))[0]!.text, /传完/);
  assert.doesNotMatch((await recall(2))[0]!.text, /无关/);
  assert.deepEqual(await recall(2, 'proactive'), []);
  assert.deepEqual(await recall(3), []);
  assert.deepEqual(await recall(4), []);
  memory.settings.impression = false;
  assert.deepEqual(await recall(2), []);
});

test('a direct question can find a shared event by title without leaking unrelated lines', async t => {
  const { intake, invoke, memory, store } = await fixture(t);
  intake.receive(event('那天一起看决赛', 1));
  await invoke(1, 'wiki_write', { ...edit, kind: 'events', key: '决赛夜', content: '# 世界赛决赛夜\n大家一起熬到早上。\n别的事。' });
  intake.receive(event('还记得上次世界赛吗？', 2));
  const view = await memory.prepare({ message: store.record(2)!.message, reason: 'mention', id: 'event' }, new AbortController().signal);
  assert.match(view!.recall[0]!.text, /熬到早上/);
  assert.doesNotMatch(view!.recall[0]!.text, /别的事/);
});

test('person cues use unique names, explicit aliases or mentions and never import third-party preferences', async t => {
  const { intake, invoke, memory, store } = await fixture(t);
  intake.receive(event('小莓', 1));
  await invoke(1, 'wiki_write', { ...edit, content: edit.content + '\n## 交流偏好\n秘密偏好' });
  const ask = async (text: string, id: number, mention = false) => {
    const incoming = event(text, id, 100, 202);
    if (mention) incoming.segments.push({ type: 'mention', userId: '200' });
    intake.receive(incoming);
    return (await memory.prepare({ message: store.record(id)!.message, id: String(id), reason: 'proactive' }, new AbortController().signal))!.recall;
  };
  const cue = (await ask('你觉得小莓是哪格', 2))[0]!.text;
  assert.match(cue, /小明.*wiki_read.*爱互相吐槽/);
  assert.doesNotMatch(cue, /秘密偏好|不应自动注入/);
  assert.deepEqual(await ask('小明来了', 3), []);
  intake.receive(event('同名', 4, 100, 201));
  intake.receive(event('确认', 5));
  await invoke(5, 'wiki_write', { ...edit, key: '201', sources: [4] });
  const second = memory.wiki.all().find(p => p.key === '201');
  assert.ok(second);
  assert.deepEqual(await ask('小明是谁', 6), []);
  assert.match((await ask('你怎么看', 7, true))[0]!.text, /爱互相吐槽/);
});
