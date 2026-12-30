import { cleanup as memoryCleanup } from '../src/memory-cleanup.js';
import { cleanup as personaCleanup } from '../src/persona-cleanup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatImages, pictures } from '../src/chat-images.js';
import { MemoryRepository } from './legacy-memory.js';
import { memoryDefaults } from '../src/memory-config.js';
import { createApp } from '../src/app.js';
import { normalize } from '../src/messages.js';
import { config, event, FakeAdapter, FakeModel, deferred } from './fixtures.js';
import type { Message } from '../src/contracts.js';
import { VisualToolResult } from '../src/contracts.js';
import { imageKey } from '../src/image-identity.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../src/store.js';
import { createHash } from 'node:crypto';
const settings = { ...memoryDefaults, enabled: true };
const signal = () => new AbortController().signal;
function pictureMessage(): Message {
  const input = event('', 1, 'group-one');
  input.segments = [{ type: 'image', url: 'https://example.qpic.cn/first.png?key=one' }, { type: 'image', url: 'https://example.qpic.cn/second.png?key=two' }];
  return { ...normalize(input, new FakeAdapter(), [])!, seq: 7 };
}
function fetchPictures(count: { value: number }): typeof fetch {
  return async url => { count.value++; return new Response(String(url).includes('second') ? 'second-pixels' : 'first-pixels', { headers: { 'Content-Type': 'image/png' } }); };
}

import { readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { MediaCache } from '../src/media-cache.js';

test('foreground and background share downloads, then reopen originals without the network', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'xl-media-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'chat.sqlite'), calls = { value: 0 };
  let store = new SqliteStore(path);
  const message = store.admit(pictureMessage())!;
  let images = new ChatImages(settings, store.media, () => true, () => {}, fetchPictures(calls));
  const [originals] = await Promise.all([images.originals([message], signal()), images.observe(message)]);
  assert.deepEqual(originals.map(p => p.imageId), ['img_1_1', 'img_1_2']);
  assert.equal(calls.value, 2);
  await images.stop(); store.close();
  store = new SqliteStore(path);
  images = new ChatImages(settings, store.media, () => true, () => {}, fetchPictures(calls));
  t.after(async () => { await images.stop(); store.close(); });
  const inspected = await images.inspect(message, 1, '第二张', signal());
  assert.ok(inspected instanceof VisualToolResult);
  assert.equal(inspected.images[0]?.url, originals[1]?.url);
  assert.equal(calls.value, 2);
  assert.doesNotMatch(JSON.stringify(store.records({ limit: 20 })), /base64/);
});

test('shared content survives until the last message is deleted, independent of memory', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'xl-shared-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'chat.sqlite'), store = new SqliteStore(path);
  t.after(() => store.close());
  const one = store.admit(pictureMessage())!;
  const two = store.admit({ ...pictureMessage(), id: 'other', key: 'other' })!;
  const data = { bytes: Buffer.from('shared'), mime: 'image/png' };
  await store.media.put(one.seq, 'img_1_1', data);
  await store.media.put(two.seq, 'img_2_1', data);
  const files = () => readdir(join(directory, 'media', 'chat.sqlite'));
  assert.equal((await files()).length, 1);
  const id = store.conversations().items[0]!.id;
  store.deleteData({ kind: 'message', id, seq: one.seq });
  assert.equal(store.media.has('img_1_1'), false);
  assert.deepEqual(await store.media.get('img_2_1'), data);
  store.deleteData({ kind: 'message', id, seq: two.seq });
  assert.deepEqual(await files(), []);
});

test('capacity and age evict only cached bytes', async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('CREATE TABLE messages(seq INTEGER PRIMARY KEY); CREATE TABLE memory_suppressed(seq INTEGER PRIMARY KEY); INSERT INTO messages VALUES(1),(2)');
  let now = 0;
  const cache = new MediaCache(db, undefined, { ttlMs: 100, maxBytes: 5 }, () => now);
  await cache.put(1, 'img_1_1', { bytes: Buffer.from('one'), mime: 'image/png' });
  now++;
  await cache.put(2, 'img_2_1', { bytes: Buffer.from('two'), mime: 'image/png' });
  assert.equal(cache.has('img_1_1'), false);
  assert.equal(cache.has('img_2_1'), true);
  now += 100;
  assert.equal(await cache.get('img_2_1'), undefined);
  cache.sweep();
  assert.equal(db.prepare('SELECT count(*) n FROM media_files').get()?.n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM messages').get()?.n, 2);
});

test('confirmed expired links are skipped, and renewed URLs can be read', async t => {
  const store = new SqliteStore(':memory:');
  const message = store.admit(pictureMessage())!;
  let attempts = 0;
  const images = new ChatImages(settings, store.media, () => true, () => {}, async url => {
    attempts++;
    return String(url).includes('renewed') ? fetchPictures({ value: 0 })(url)
      : new Response(JSON.stringify({ retcode: -5503007, retmsg: 'download url has expired' }), { status: 403 });
  });
  t.after(async () => { await images.stop(); store.close(); });
  for (let i = 0; i < 2; i++) {
    const result = await images.inspect(message, 0, '', signal());
    assert.ok(!(result instanceof VisualToolResult));
    assert.equal(result.errorCode, 'image_url_expired');
  }
  assert.equal(attempts, 1);
  message.segments = [{ type: 'image', url: 'https://example.qpic.cn/first.png?key=renewed' }];
  assert.ok(await images.inspect(message, 0, '', signal()) instanceof VisualToolResult);
  assert.equal(attempts, 2);
});

test('a deletion during download cannot recreate a cached attachment', async t => {
  const store = new SqliteStore(':memory:'), started = deferred(), done = deferred();
  const message = store.admit(pictureMessage())!;
  const images = new ChatImages(settings, store.media, seq => !!store.record(seq), () => {}, async url => {
    started.resolve(); await done.promise; return fetchPictures({ value: 0 })(url);
  });
  t.after(async () => { await images.stop(); store.close(); });
  const task = images.inspect(message, 0, '', signal());
  await started.promise;
  store.deleteData({ kind: 'message', id: store.conversations().items[0]!.id, seq: message.seq });
  done.resolve();
  await assert.rejects(task, /image_not_found/);
  assert.equal(store.media.has('img_1_1'), false);
});

test('current images and explicit history inspection work without Memory or caption calls', async t => {
  const cfg = config(), adapter = new FakeAdapter(), calls = { value: 0 }, background = new FakeModel();
  cfg.plugins!.entries.push({ id: 'xiaolang-memory', module: './xiaolang-memory/index.mjs', enabled: false });
  const model = new FakeModel(async input => {
    const last = input.at(-1)!;
    if (last.role === 'user' && input.at(-2)?.content?.includes('再看一次')) return { role: 'assistant', content: null, tool_calls: [
      { id: 'look', type: 'function', function: { name: 'inspect_chat_image', arguments: '{"imageId":"img_1_1"}' } }] };
    return { role: 'assistant', content: '看到了' };
  });
  const app = await createApp(cfg, { adapter, model, memoryModel: background, imageFetch: fetchPictures(calls) });
  t.after(() => app.stop());
  const message = event('', 1, null);
  message.segments = [{ type: 'image', url: 'https://example.qpic.cn/first.png' }];
  adapter.receive!(message); await app.ctx.chat.idle();
  assert.equal(model.requests[0]?.at(-1)?.images?.length, 1);
  adapter.receive!(event('再看一次', 2, null)); await app.ctx.chat.idle();
  assert.equal(model.requests[1]?.findLast(row => row.role === 'user')?.images?.length, 1);
  const result = model.requests[2]?.find(row => row.role === 'tool')?.content;
  assert.ok(result);
  assert.equal(JSON.parse(result).result.available, true);
  assert.doesNotMatch(result, /base64/);
  assert.equal(model.requests[2]?.findLast(row => row.role === 'user')?.images?.length, 1);
  assert.equal(calls.value, 1);
  assert.equal(background.requests.length, 0);
  assert.equal(adapter.sent.length, 2);
  const other = { ...app.ctx.store.record(1)!.message, session: 'another' };
  const inspect = (message: Message, through: number) => app.ctx.tools.execute({ id: 'forbidden', type: 'function',
    function: { name: 'inspect_chat_image', arguments: '{"imageId":"img_1_1"}' } }, message, signal(), through);
  await assert.rejects(inspect(other, 10), /image_not_found/);
  await assert.rejects(inspect(app.ctx.store.record(1)!.message, 0), /image_not_found/);
});
test('deleting an image source also deletes its persisted failure state', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'xiaolang-image-delete-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'chat.sqlite'), store = new SqliteStore(path, new Map([['memory', memoryCleanup], ['persona', personaCleanup]])), repository = new MemoryRepository(path, settings);
  const message = store.admit(pictureMessage())!, picture = pictures(message)[0]!;
  const urlHash = createHash('sha256').update(picture.url).digest('hex');
  repository.failImage(urlHash, picture.key, 1, 'image_url_expired', null);
  try {
    store.deleteData({ kind: 'message', id: store.conversations().items[0]!.id, seq: message.seq });
    assert.equal(repository.imageFailure(urlHash), undefined);
  } finally { repository.close(); store.close(); }
});

test('QQ download fileids cannot share captions; renewing an access key preserves the same resource identity', async () => {
  const first = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=first&rkey=old&spec=0';
  const renewed = 'https://multimedia.nt.qq.com.cn/download?spec=0&rkey=new&fileid=first&appid=1407';
  const second = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=second&rkey=old&spec=0';
  assert.equal(imageKey(first), imageKey(renewed)); assert.notEqual(imageKey(first), imageKey(second));
});
test('legacy caption migration discards derived image context but preserves chat and long-term memory', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'xiaolang-caption-migration-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'chat.sqlite'), store = new SqliteStore(path, new Map([['memory', memoryCleanup], ['persona', personaCleanup]]));
  store.admit(pictureMessage()); store.close();
  const old = new MemoryRepository(path, settings);
  old.image('old-colliding-hash', 'wrong caption');
  const memory = old.write({ content: '用户喜欢蓝莓', kind: 'profile', people: ['200'], sources: [1], importance: 3 });
  assert.ok(memory);
  old.meta('image_cache_version', '1'); old.close();
  const migrated = new MemoryRepository(path, settings);
  assert.equal(migrated.image('old-colliding-hash'), undefined);
  assert.equal(migrated.get(memory.id)?.content, '用户喜欢蓝莓'); assert.equal(migrated.meta('image_cache_version'), '2');
  migrated.image('v2:new', 'correct caption'); migrated.close();
  const reopened = new MemoryRepository(path, settings);
  assert.equal(reopened.image('v2:new'), 'correct caption'); reopened.close();
  const chats = new SqliteStore(path, new Map([['memory', memoryCleanup], ['persona', personaCleanup]])); assert.equal(chats.records({ limit: 10 }).length, 1); chats.close();
});

test('restoring the SQLite backup without media drops stale references and refetches on demand', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'xl-restore-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'chat.sqlite');
  let store = new SqliteStore(path);
  const message = store.admit(pictureMessage())!;
  await store.media.put(message.seq, 'img_1_1', { bytes: Buffer.from('old'), mime: 'image/png' });
  store.close();
  await rm(join(directory, 'media'), { recursive: true });
  store = new SqliteStore(path);
  store.media.sweep(true);
  assert.equal(store.media.has('img_1_1'), false);
  const calls = { value: 0 };
  const images = new ChatImages(settings, store.media, () => true, () => {}, fetchPictures(calls));
  t.after(async () => { await images.stop(); store.close(); });
  assert.ok(await images.inspect(message, 0, '', signal()) instanceof VisualToolResult);
  assert.equal(calls.value, 1);
  assert.equal(store.media.has('img_1_1'), true);
});

test('deleting a quoted picture cannot leave the wrong cached pixels at a reused ordinal', async t => {
  const store = new SqliteStore(':memory:');
  const images = new ChatImages(settings, store.media, seq => store.sourceAllowed(seq), () => {}, fetchPictures({ value: 0 }));
  t.after(async () => { await images.stop(); store.close(); });
  const source = pictureMessage();
  source.segments = source.segments.slice(0, 1);
  const original = store.admit(source)!;
  const quote = store.admit({ ...pictureMessage(), key: 'quote', id: 'q',
    segments: [{ type: 'reply', messageId: original.id }, pictureMessage().segments[1]!] })!;
  await images.observe(quote);
  assert.equal(store.media.has('img_2_1'), true);
  store.deleteData({ kind: 'message', id: store.conversations().items[0]!.id, seq: original.seq });
  const remaining = store.record(quote.seq)!.message;
  const reopened = await images.inspect(remaining, 0, '', signal());
  assert.ok(reopened instanceof VisualToolResult);
  assert.equal(reopened.images[0]?.url, 'data:image/png;base64,' + Buffer.from('second-pixels').toString('base64'));
});

test('a missing picture and an over-budget picture stay labeled without stopping the reply', async t => {
  const cfg = config(), adapter = new FakeAdapter(), model = new FakeModel();
  cfg.memory = { ...memoryDefaults, maxImages: 2 };
  const calls = { value: 0 };
  const app = await createApp(cfg, { adapter, model, imageFetch: fetchPictures(calls) });
  t.after(() => app.stop());
  const message = event('', 1, null);
  message.segments = [
    { type: 'image', url: 'https://example.org/not-qq.png' },
    { type: 'text', text: '对比一下' },
    { type: 'image', url: 'https://example.qpic.cn/first.png' },
    { type: 'image', url: 'https://example.qpic.cn/second.png' },
  ];
  adapter.receive!(message);
  await app.ctx.chat.idle();
  const current = model.requests[0]!.at(-1)!;
  assert.equal(current.images?.length, 1);
  assert.match(current.content!, /未附原图：img_1_1 .*img_1_3/);
  assert.match(current.content!, /实际附图（按顺序）：img_1_2/);
  assert.match(model.requests[0]!.at(-2)!.content!, /img_1_1\]对比一下\[图片 img_1_2\]/);
  assert.equal(adapter.sent.length, 1);
});
