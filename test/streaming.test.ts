import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeepSeekModel } from '../src/model.js';
import { outputSchema } from '../src/output.js';
import { ConfigurationStore } from '../src/configuration.js';
import { Failure } from '../src/errors.js';
import { config } from './fixtures.js';

const signal = () => new AbortController().signal;
function sse(events: unknown[], done = true): Response {
  const bytes = new TextEncoder().encode(events.map(delta => `data: ${JSON.stringify(delta)}\r\n\r\n`).join('') + (done ? 'data: [DONE]\r\n\r\n' : ''));
  // Break UTF-8 characters and CRLF separators across network chunks.
  return new Response(new ReadableStream({ start(controller) { for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3)); controller.close(); } }));
}
const frame = (delta: unknown, finish_reason: string | null = null) => ({ choices: [{ delta, finish_reason }] });

test('SSE streams only content and assembles split tool arguments, UTF-8 and finish state', async () => {
  let requested = false;
  const model = new DeepSeekModel(config().model, 'fake', (async (_url, init) => {
    requested = JSON.parse(String(init?.body)).stream;
    return sse([frame({ role: 'assistant', reasoning_content: 'private thoughts' }), frame({ content: '你好🐺。' }),
      frame({ tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: 'current_time', arguments: '{' } }] }),
      frame({ tool_calls: [{ index: 0, function: { arguments: '}' } }] }, 'tool_calls')]);
  }) as typeof fetch);
  const visible: string[] = [];
  const reply = await model.stream([], [], signal(), async delta => { visible.push(delta); });
  assert.equal(requested, true); assert.deepEqual(visible, ['你好🐺。']);
  assert.equal(reply.reasoning_content, 'private thoughts'); assert.equal(reply.tool_calls?.[0]?.function.arguments, '{}');
});

test('stream interruption and downstream send failure do not retry an emitted response', async () => {
  for (const downstream of [false, true]) {
    let calls = 0;
    const model = new DeepSeekModel({ ...config().model, retries: 3 }, 'fake', (async () => {
      calls++; return sse([frame({ content: '开始。' })], false);
    }) as typeof fetch);
    await assert.rejects(model.stream([], [], signal(), async () => { if (downstream) throw new Failure('send_error', true, true); }),
      { code: downstream ? 'send_error' : 'model_stream_interrupted' });
    assert.equal(calls, 1);
  }
});

test('builtin output settings survive reload and its disable control is available', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'xiaolang-stream-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const value = config(); value.output = { mode: 'streaming' }; value.database = join(directory, 'data', 'db.sqlite'); const path = join(directory, 'config.json'); await writeFile(path, JSON.stringify(value));
  const store = await ConfigurationStore.load(path, () => {}, () => true, {});
  store.bindPlugins(() => [{ id: 'xiaolang-output', title: '统一发送', module: 'builtin', kind: 'builtin', state: 'active', dependencies: [], provides: ['output'] }]);
  store.registerPlugin('xiaolang-output', outputSchema);
  const detail = await store.plugin('xiaolang-output'); assert.equal(detail.canToggle, true);
  await store.savePlugin('xiaolang-output', { revision: detail.revision, config: { tidy: false } });
  const boot = await ConfigurationStore.load(path, () => {}, () => true, {}); assert.equal(boot.config.output?.tidy, false);
});
