import type { MemoryConfig } from '../../memory-config.js';
import { memoryPlugin } from '../../memory.js';
import { hostPlugin } from '../host.js';

export const { name, inject, apply } = hostPlugin(memoryPlugin, (config, settings: Partial<MemoryConfig> & { apiKey?: string }, host) => {
  config.memory = { ...config.memory, ...settings } as MemoryConfig;
  delete (config.memory as { apiKey?: string }).apiKey;
  return { config, model: host.memoryModel };
});
export { xiaolangPanel } from '../../memory.js';
export { memorySchema as xiaolangConfig } from '../../memory-config.js';
export { xiaolangApiVersion } from '../host.js';
