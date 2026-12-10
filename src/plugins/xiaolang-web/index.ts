import type { ToolingConfig } from '../../tooling-config.js';
import { toolingSchemas } from '../../tooling-config.js';
import { webToolsPlugin } from '../../web-tools.js';
import { hostPlugin } from '../host.js';

/** Settings saved for this plugin replace the `tooling.web` section of the host configuration. */
export const { name, inject, apply } = hostPlugin(webToolsPlugin, (config, settings: Partial<ToolingConfig['web']>, host) => {
  config.tooling = { ...config.tooling, web: { ...config.tooling?.web, ...settings } } as ToolingConfig;
  return { config, apiKey: host.apiKey, fetcher: host.webFetch };
});
export const xiaolangConfig = toolingSchemas.web;
export { xiaolangApiVersion } from '../host.js';
