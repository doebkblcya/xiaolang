import { triggerPlugin } from '../../trigger.js';
import { hostPlugin } from '../host.js';

export const { name, inject, apply } = hostPlugin(triggerPlugin, config => config);
export { xiaolangPanel } from '../../trigger.js';
export { xiaolangApiVersion } from '../host.js';
