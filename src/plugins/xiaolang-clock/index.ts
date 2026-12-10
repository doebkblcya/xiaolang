import { clockPlugin } from '../../clock.js';
import { hostPlugin } from '../host.js';

export const { name, inject, apply } = hostPlugin(clockPlugin, config => config);

export { xiaolangApiVersion } from '../host.js';
