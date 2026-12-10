import { basicToolsPlugin } from '../../basic-tools.js';
import { hostPlugin } from '../host.js';

export const { name, inject, apply } = hostPlugin(basicToolsPlugin, config => config);

export { xiaolangApiVersion } from '../host.js';
