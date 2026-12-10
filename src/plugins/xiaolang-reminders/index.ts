import { remindersPlugin } from '../../reminders.js';
import { hostPlugin } from '../host.js';

export const { name, inject, apply } = hostPlugin(remindersPlugin, config => config);
export { xiaolangPanel } from '../../reminders.js';
export { xiaolangApiVersion } from '../host.js';
