import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryDefaults } from '../src/memory-config.js';
import { createApp } from '../src/app.js';
import { DeepSeekModel } from '../src/model.js';
import { ConfigurationStore } from '../src/configuration.js';
import { config, FakeAdapter, FakeModel } from './fixtures.js';
const signal = () => new AbortController().signal;
test('vision content reaches DeepSeek as real multimodal input without leaking internal fields', async () => {
  const model = new DeepSeekModel(config().model, 'test-secret', async (_url, options) => {
    const body = JSON.parse(String(options?.body)) as { messages: Record<string, unknown>[] };
    assert.deepEqual(body.messages[0]!.content, [{ type: 'text', text: '图片问题' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' } }]);
    assert.equal('images' in body.messages[0]!, false);
    return Response.json({ choices: [{ message: { role: 'assistant', content: '看到了。' }, finish_reason: 'stop' }] });
  });
  await model.complete([{ role: 'user', content: '图片问题', images: [{ url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }] }], [], signal());
});

test('memory plugin configuration preserves blank credentials, masks them and survives restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xiaolang-memory-config-'));
  try {
    const base = config(); base.database = join(directory, 'chat.sqlite'); const path = join(directory, 'config.json');
    await writeFile(path, JSON.stringify(base));
    const settings = await ConfigurationStore.load(path, () => {}, () => true, {});
    const app = await createApp(settings.config, { adapter: new FakeAdapter(), model: new FakeModel(), configuration: settings });
    try {
      settings.bindPlugins(() => app.ctx.xiaolangRuntime.status().plugins);
      const plugin = await settings.plugin('xiaolang-memory');
      assert.equal(plugin.canToggle, true);
      await settings.savePlugin('xiaolang-memory', { revision: plugin.revision, config: { ...memoryDefaults, embeddingBaseUrl: 'https://space.example/v1', apiKey: 'private-embedding-key' } });
      const masked = await settings.plugin('xiaolang-memory');
      assert.equal(JSON.stringify(masked).includes('private-embedding-key'), false);
      assert.equal((masked.secretConfigured as Record<string, boolean>).apiKey, true);
      await settings.savePlugin('xiaolang-memory', { revision: masked.revision, config: { ...memoryDefaults, apiKey: '' } });
    } finally { await app.stop(); }
    const reloaded = await ConfigurationStore.load(path, () => {}, () => true, {});
    assert.equal(reloaded.secrets.embedding, 'private-embedding-key');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
