import { personaSettings } from '../../persona-config.js';
import type { PersonaConfig } from '../../persona-config.js';
import { personaPlugin } from '../../persona.js';
import { hostPlugin } from '../host.js';

export const { name, inject, apply } = hostPlugin(personaPlugin, (config, settings: Partial<PersonaConfig>) => {
  const base = personaSettings(config);
  config.character = { anchor: settings.anchor ?? base.anchor, replyStyle: settings.replyStyle ?? base.replyStyle };
  return { config };
});
export { xiaolangPanel } from '../../persona.js';
export { xiaolangApiVersion } from '../host.js';
