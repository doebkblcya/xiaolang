import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cleanup as personaCleanup } from '../src/persona-cleanup.js';
import { PersonaDocuments } from '../src/persona.js';
import { personaDefaults } from '../src/persona-config.js';
import { SqliteStore } from '../src/store.js';
import { createApp } from '../src/app.js';
import { Sender, tidyText } from '../src/output.js';
import type { Message } from '../src/contracts.js';
import { normalize } from '../src/messages.js';
import { proactiveDefaults } from '../src/trigger-config.js';
import { config, deferred, event, FakeAdapter, FakeModel } from './fixtures.js';

function fixture(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'xiaolang-persona-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = config(); cfg.database = join(dir, 'chat.sqlite');
  return { cfg, folder: join(dir, 'persona') };
}

test('initialization uses the effective owner configuration and preserves existing documents', async t => {
  const { cfg, folder } = fixture(t);
  cfg.character = { anchor: '原有设定', replyStyle: '原有风格' };
  cfg.plugins!.entries.push({ id: 'xiaolang-persona', module: './xiaolang-persona/index.mjs', config: { anchor: '面板人设', learningEnabled: true } });
  mkdirSync(folder);
  writeFileSync(join(folder, 'style.md'), '手写风格');
  const model = new FakeModel(), adapter = new FakeAdapter();
  const app = await createApp(cfg, { model, adapter }); t.after(() => app.stop());
  const persona = app.ctx.persona, original = persona.documents();
  assert.deepEqual(original.suggestion, personaDefaults);
  assert.equal(original.anchor, '面板人设'); assert.equal(original.replyStyle, '手写风格');
  adapter.receive!(event('小狼', 1)); await app.ctx.chat.idle();
  assert.ok(model.requests[0]![0]!.content!.startsWith(original.preview));
  const next = persona.save({ revision: original.revision, ...personaDefaults });
  adapter.receive!(event('小狼', 2)); await app.ctx.chat.idle();
  assert.ok(model.requests[1]![0]!.content!.startsWith(next.preview));
  assert.doesNotMatch(next.preview, /表达参考|统计|旧补充/);
  assert.equal(readFileSync(join(folder, 'persona.md'), 'utf8'), personaDefaults.anchor);
  const db = new DatabaseSync(cfg.database);
  try { assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'expression_%'").get()?.n, 0); }
  finally { db.close(); }
});

test('external changes invalidate stale drafts and an earlier panel version can be restored after restart', t => {
  const { cfg, folder } = fixture(t); cfg.persona = '自定义身份';
  const persona = new PersonaDocuments(cfg), initial = persona.documents();
  assert.equal(initial.anchor, cfg.persona);
  writeFileSync(join(folder, 'style.md'), '外部编辑');
  assert.match(persona.prompt(), /外部编辑/);
  assert.throws(() => persona.save({ ...personaDefaults, revision: initial.revision }), /persona_conflict/);
  const revision = persona.documents().revision;
  for (const anchor of [' ', 'x'.repeat(8001)]) assert.throws(() => persona.save({ anchor, replyStyle: 'a', revision }), /invalid_persona_request/);
  const edited = persona.save({ ...personaDefaults, revision });
  const reboot = new PersonaDocuments(cfg);
  assert.equal(reboot.documents().preview, edited.preview);
  const restored = reboot.save({ revision: edited.revision, restore: true });
  assert.equal(restored.anchor, '自定义身份'); assert.equal(restored.replyStyle, '外部编辑');
  writeFileSync(join(folder, 'style.md'), '');
  assert.equal(reboot.prompt(), restored.preview);
});

test('interrupted writes restore the whole previous pair before startup', t => {
  const { cfg, folder } = fixture(t);
  const persona = new PersonaDocuments(cfg), old = persona.documents();
  writeFileSync(join(folder, '.pending.json'), JSON.stringify({ anchor: old.anchor, replyStyle: old.replyStyle }));
  writeFileSync(join(folder, 'persona.md'), '半次保存');
  assert.equal(new PersonaDocuments(cfg).documents().revision, old.revision);
  assert.equal(existsSync(join(folder, '.pending.json')), false);
});

test('legacy expression rows stay archived and follow source deletion', t => {
  const { cfg } = fixture(t), store = new SqliteStore(cfg.database, new Map([['persona', personaCleanup]]));
  const db = new DatabaseSync(cfg.database); t.after(() => { db.close(); store.close(); });
  db.exec("CREATE TABLE expression_pairs(seq INTEGER,context_seq INTEGER); INSERT INTO expression_pairs VALUES(2,1); CREATE TABLE expression_lines(seq INTEGER); INSERT INTO expression_lines VALUES(1),(2)");
  const message = store.admit(normalize(event('原文'), new FakeAdapter(), [])!)!;
  new PersonaDocuments(cfg);
  assert.equal(db.prepare('SELECT count(*) n FROM expression_pairs').get()?.n, 1);
  store.deleteData({ kind: 'message', id: store.conversations().items[0]!.id, seq: message.seq });
  assert.equal(db.prepare('SELECT count(*) n FROM expression_pairs').get()?.n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM expression_lines').get()?.n, 1);
});

test('chat export is limited to the selected session and time range, with stable speaker aliases', t => {
  const store = new SqliteStore(':memory:'); t.after(() => store.close());
  for (let i = 1; i <= 4; i++) store.admit({ ...normalize(event('文本' + i, i, i === 1 ? 101 : 100, 'private-id'), new FakeAdapter(), [])!, time: i });
  const id = store.conversations().items.find(row => row.recipient === '100')!.id;
  const result = store.exportText(id, 1, 4);
  assert.equal(result.count, 2);
  assert.deepEqual(result.text.split('\n').map(line => JSON.parse(line).text), ['文本2','文本3']);
  assert.doesNotMatch(result.text, /private-id/);
  assert.throws(() => store.exportText(id, 10, 9), /invalid_conversation_request/);
});

test('replies lose Markdown but keep their sentence ends, without punctuation-based splitting', async () => {
  assert.equal(tidyText('**重点**是这个。'), '重点是这个。');
  assert.equal(tidyText('- 第一条\n2. 第二条\n## 标题'), '第一条\n第二条\n标题');
  const store = new SqliteStore(':memory:'), adapter = new FakeAdapter(), sender = new Sender(store, adapter, 2000, () => {}, true);
  try {
    const message = store.admit({ ...event('小狼', 1, 'G'), key: 'k1', platform: 'mock', session: 'G', text: '小狼', seq: 0 } as Message)!;
    const turn = store.createTurn(message, 'keyword');
    await sender.reply(turn, ['不想玩。你自己玩去。'], 0, new AbortController().signal);
    assert.deepEqual(adapter.sent.map(item => item.text), ['不想玩。你自己玩去。']);
    assert.equal(store.records({ limit: 10 }).find(row => row.direction === 'out')!.text, '不想玩。你自己玩去。');
  } finally { store.close(); }
});

test('observations and summons share owner files and an edit cannot change a running tool loop', async t => {
  const cfg = config(), adapter = new FakeAdapter(), started = deferred(), resume = deferred();
  cfg.trigger = { privateReply: true, groupMention: true, groupKeywords: true, words: ['小狼'],
    proactive: { ...proactiveDefaults, enabled: true, idleMessages: 1 } };
  let calls = 0;
  const model = new FakeModel(async () => {
    if (++calls === 1) {
      started.resolve();
      await resume.promise;
      return { role: 'assistant', content: null, tool_calls: [{ id: 'time', type: 'function', function: { name: 'current_time', arguments: '{}' } }] };
    }
    return { role: 'assistant', content: '知道了' };
  });
  const app = await createApp(cfg, { model, adapter }); t.after(() => app.stop());
  const before = app.ctx.persona.documents();
  adapter.receive!(event('小狼 几点了', 1));
  await started.promise;
  const after = app.ctx.persona.save({ revision: before.revision, anchor: '来自主人文件', replyStyle: '来自表达文件' });
  resume.resolve(); await app.ctx.chat.idle();
  adapter.receive!(event('普通闲聊', 2)); await app.ctx.chat.idle();
  adapter.receive!(event('小狼', 3)); await app.ctx.chat.idle();
  assert.equal(model.requests.length, 4);
  assert.equal(model.requests[0]![0]!.content, model.requests[1]![0]!.content);
  assert.ok(model.requests[1]![0]!.content!.startsWith(before.preview));
  for (const request of model.requests.slice(2)) assert.ok(request[0]!.content!.startsWith(after.preview));
  const turns = app.ctx.historyReader.recent(3).items;
  assert.equal(turns[1]?.reason, 'proactive');
  assert.deepEqual(turns.map(turn => app.ctx.historyReader.detail(turn.id)?.run?.personaRevision), [after.revision, after.revision, before.revision]);
});
