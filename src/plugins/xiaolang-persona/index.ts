import type { PersonaConfig } from '../../persona-config.js';
import { personaPlugin } from '../../persona.js';
import { hostPlugin } from '../host.js';

export const { name, inject, apply } = hostPlugin(personaPlugin, (config, settings: Partial<PersonaConfig>) => {
  config.character = { ...config.character, ...settings } as PersonaConfig;
  return { config };
});
export { xiaolangPanel } from '../../persona.js';
export { personaSchema as xiaolangConfig } from '../../persona-config.js';
export { xiaolangApiVersion } from '../host.js';
