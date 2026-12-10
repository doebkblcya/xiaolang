import type { ToolingConfig } from '../../tooling-config.js';
import { toolingSchemas } from '../../tooling-config.js';
import { mcpPlugin } from '../../mcp.js';
import { hostPlugin } from '../host.js';

/** Settings saved for this plugin replace the `tooling.mcp` section of the host configuration. */
export const { name, inject, apply } = hostPlugin(mcpPlugin, (config, settings: Partial<ToolingConfig['mcp']>) => {
  config.tooling = { ...config.tooling, mcp: { ...config.tooling?.mcp, ...settings } } as ToolingConfig;
  return config;
});
export const xiaolangConfig = toolingSchemas.mcp;
export { xiaolangApiVersion } from '../host.js';
