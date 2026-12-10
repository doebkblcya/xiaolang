import type { Context } from 'cordis';
import type { Config } from '../../config.js';
import { Failure } from '../../errors.js';
import { DeepSeekModel } from '../../model.js';

/** The reply model: DeepSeek with the host's model settings, overridden by this plugin's saved settings. */
export const name = 'xiaolang-deepseek';
export const inject = ['xiaolangHost'];
export function apply(ctx: Context, settings: Partial<Config['model']>) {
  const { config, options } = ctx.xiaolangHost;
  if (!options.model && !options.apiKey) throw new Failure('missing_model_key');
  ctx.provide('model', options.model ?? new DeepSeekModel({ ...config.model, ...settings }, options.apiKey!, undefined, ctx.get('usage')));
}
export { xiaolangPanel, xiaolangPanelHome } from '../../model.js';
export { xiaolangApiVersion } from '../host.js';
