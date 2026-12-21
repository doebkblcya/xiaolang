import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../src/store.js';
import { Sender, splitText } from '../src/output.js';
import { normalize } from '../src/messages.js';
import { event, FakeAdapter } from './fixtures.js';
import { Failure } from '../src/errors.js';

test('restart retains messages and marks interrupted sends and tools unknown without replay', () => {
  const directory = mkdtempSync(join(tmpdir(), 'xiaolang-unit-'));
  try {
    const path = join(directory, 'test.sqlite');
    let store = new SqliteStore(path);
    const message = store.admit(normalize(event('小狼'), new FakeAdapter(), [])!)!;
    const turn = store.createTurn(message, 'keyword');
    store.startRun([turn], message.seq);
    store.prepareSend(turn.id, ['reply']);
    store.sendState(turn.id, 0, 'sending');
    store.toolStart(turn.id, { id: 'tool', type: 'function', function: { name: 'test', arguments: '{}' } });
    store.close();
    store = new SqliteStore(path);
    assert.equal(store.admit(message), undefined);
    assert.equal(store.inspectTurn(turn.id)?.state, 'unknown');
    assert.equal(store.inspectRun(turn.id)?.state, "unknown");
    assert.equal(store.inspectSends(turn.id)[0]?.state, 'unknown');
    assert.equal(store.inspectTools(turn.id)[0]?.state, 'unknown');
    store.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('lost receipt is persisted as unknown and is never retried', async t => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const message = store.admit(normalize(event('小狼'), new FakeAdapter(), [])!)!;
  const turn = store.createTurn(message, 'keyword');
  let sends = 0;
  const adapter = new FakeAdapter();
  adapter.reply = async () => { sends++; throw new Failure('transport_timeout', true); };
  const output = new Sender(store, adapter, 100);
  await assert.rejects(output.reply(turn, ['reply'], 0, new AbortController().signal), { code: 'transport_timeout', unknownOutcome: true });
  assert.equal(sends, 1);
  assert.equal(store.inspectSends(turn.id)[0]?.state, 'unknown');
  const future = store.admit(normalize(event('next', 2), new FakeAdapter(), [])!)!;
  assert.ok(!store.history(future, 10).some(message => message.role === 'assistant'));
});

test('multi-part replies use the adapter contract, preserve Unicode and persist only confirmed content', async t => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const adapter = new FakeAdapter();
  const message = store.admit(normalize(event('小狼'), new FakeAdapter(), [])!)!;
  const turn = store.createTurn(message, 'keyword');
  const output = new Sender(store, adapter, 2);
  await output.reply(turn, ['甲🐺乙🐺'], 0, new AbortController().signal);
  assert.deepEqual(splitText('甲🐺乙🐺', 2), ['甲🐺', '乙🐺']);
  assert.deepEqual(store.inspectSends(turn.id).map(row => row.state), ['sent', 'sent']);
  assert.equal(adapter.sent.length, 2);
  const future = store.admit(normalize(event('next', 2), new FakeAdapter(), [])!)!;
  assert.deepEqual(store.history(future, 10).slice(-2).map(row => row.content), ['甲🐺', '乙🐺']);
});

test('partial delivery is visible in history without claiming the unsent suffix', async t => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const message = store.admit(normalize(event('小狼'), new FakeAdapter(), [])!)!;
  const turn = store.createTurn(message, 'keyword');
  let count = 0;
  const adapter = new FakeAdapter();
  adapter.reply = async () => { if (count++) throw new Failure('transport_timeout', true); return { id: '123' }; };
  const output = new Sender(store, adapter, 2);
  await assert.rejects(output.reply(turn, ['甲乙丙丁'], 0, new AbortController().signal));
  const future = store.admit(normalize(event('next', 2), new FakeAdapter(), [])!)!;
  assert.equal(store.history(future, 10).at(-1)?.content, '甲乙');
  assert.deepEqual(store.inspectSends(turn.id).map(row => row.state), ['sent', 'unknown']);
});

test('historical references cannot resolve against a later message', t => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const quote = event('引用', 1);
  quote.segments.unshift({ type: 'reply', messageId: '2' });
  const first = store.admit(normalize(quote, new FakeAdapter(), [])!)!;
  store.admit(normalize(event('稍后到达', 2), new FakeAdapter(), [])!);
  assert.doesNotMatch(JSON.stringify(store.record(first.seq)), /稍后到达/);
});

test('legacy tool transcripts are excluded from future chat history', t => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const first = store.admit(normalize(event('小狼', 1), new FakeAdapter(), [])!)!;
  const turn = store.createTurn(first, 'keyword');
  store.delivered(turn, '公开回复', [{ role: 'assistant', content: '旧草稿' }, { role: 'tool', content: '内部结果' }], ['123']);
  const next = store.admit(normalize(event('下一条', 2), new FakeAdapter(), [])!)!;
  assert.deepEqual(store.history(next, 10).slice(1), [{ role: 'assistant', content: '公开回复' }]);
});
