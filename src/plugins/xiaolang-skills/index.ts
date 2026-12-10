import type { ToolingConfig } from '../../tooling-config.js';
import { toolingSchemas } from '../../tooling-config.js';
import { skillsPlugin } from '../../skills.js';
import { hostPlugin } from '../host.js';

/** Settings saved for this plugin replace the `tooling.skills` section of the host configuration. */
export const { name, inject, apply } = hostPlugin(skillsPlugin, (config, settings: Partial<ToolingConfig['skills']>) => {
  config.tooling = { ...config.tooling, skills: { ...config.tooling?.skills, ...settings } } as ToolingConfig;
  return config;
});
export const xiaolangConfig = toolingSchemas.skills;
export { xiaolangApiVersion } from '../host.js';
