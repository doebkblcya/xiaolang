import { readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

const source = resolve('dist/src'), target = resolve('dist/plugins');
const shared = new Set(['contracts.js', 'errors.js', 'usage.js', 'context-budget.js']);
/** Standalone plugin packages; each one's entry is `src/plugins/<id>/index.ts`. */
const packages = ['xiaolang-adapter', 'xiaolang-deepseek', 'xiaolang-trigger', 'xiaolang-memory', 'xiaolang-persona', 'xiaolang-web', 'xiaolang-mcp',
  'xiaolang-skills', 'xiaolang-reminders', 'xiaolang-clock', 'xiaolang-basic-tools'];
/** Data deletion hooks the host runs even while the plugin is stopped. */
const cleanups = { 'xiaolang-memory': 'memory-cleanup.js', 'xiaolang-persona': 'persona-cleanup.js', 'xiaolang-reminders': 'reminders-cleanup.js', 'xiaolang-trigger': 'trigger-cleanup.js' };
async function graph(entry, out, bridge = false, visited = new Set()) {
  if (visited.has(entry)) return;
  visited.add(entry);
  const destination = join(out, entry);
  await mkdir(dirname(destination), { recursive: true });
  if (bridge && shared.has(entry)) {
    const path = relative(dirname(destination), join(target, '_runtime.mjs')).replaceAll('\\', '/');
    await writeFile(destination, `export * from ${JSON.stringify(path.startsWith('.') ? path : './' + path)};\n`);
    return;
  }
  let text = await readFile(join(source, entry), 'utf8');
  // No source maps with image-private source paths in standalone distributions.
  text = text.replace(/^\/\/# sourceMappingURL=.*$/gm, '');
  await writeFile(destination, text);
  for (const dependency of ts.preProcessFile(text, true, true).importedFiles) if (dependency.fileName.startsWith('.')) {
    await graph(relative(source, resolve(source, dirname(entry), dependency.fileName)), out, bridge, visited);
  }
}
await mkdir(target, { recursive: true });
await writeFile(join(target, 'package.json'), JSON.stringify({ private: true, type: 'module' }) + '\n');
await writeFile(join(target, '_runtime.mjs'), "export * from '../src/plugin-api.js';\n");
for (const id of packages) {
  // Copies the entry's module graph as is; only the shared runtime modules become re-exports of the host's copies.
  const directory = join(target, id), entry = `plugins/${id}/index.js`;
  await graph(entry, join(directory, 'impl'), true);
  const cleanup = cleanups[id];
  if (cleanup) await graph(cleanup, join(directory, 'impl'), true);
  await writeFile(join(directory, 'index.mjs'), `export * from './impl/${entry}';\n`);
  const module = await import(new URL(`../dist/src/${entry}`, import.meta.url));
  const manifest = { id, apiVersion: module.xiaolangApiVersion, dependencies: module.inject ?? [], ...(module.xiaolangPanel ? { panel: module.xiaolangPanel } : {}),
    ...(module.xiaolangConfig ? { configSchema: module.xiaolangConfig } : {}), ...(cleanup ? { cleanup: `./impl/${cleanup}` } : {}) };
  await writeFile(join(directory, 'xiaolang.plugin.json'), JSON.stringify(manifest, null, 2) + '\n');
}
for (const id of ['panel', 'hello']) await cp(`examples/plugins/${id}`, join(target, id), { recursive: true });
// The image contains only the transitive host graph; feature code is delivered separately.
await graph('main.js', resolve('dist/host/src'));
await graph('plugin-api.js', resolve('dist/host/src'));
console.info('Built host and standalone plugin packages.');
