import type { MemoryConfig } from '../../memory-config.js';
import { memoryPlugin } from '../../memory.js';
import { hostPlugin } from '../host.js';

/** Memory: the host's memory settings, overridden by this plugin's saved settings; the embedding key may be set here. */
export const { name, inject, apply } = hostPlugin(memoryPlugin, (config, settings: Partial<MemoryConfig> & { apiKey?: string }, host) => {
  config.memory = { ...config.memory, ...settings } as MemoryConfig;
  delete (config.memory as { apiKey?: string }).apiKey;
  return { config, apiKey: host.apiKey, embeddingKey: settings.apiKey || host.embeddingKey, model: host.memoryModel, embeddings: host.embeddings, reranker: host.reranker, imageFetch: host.imageFetch };
});
export { xiaolangPanel } from '../../memory.js';
export { memorySchema as xiaolangConfig } from '../../memory-config.js';
export { xiaolangApiVersion } from '../host.js';
