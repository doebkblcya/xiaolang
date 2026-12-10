import type { Context, Plugin } from 'cordis';
import type { Config } from '../config.js';
import type { AppOptions } from '../app.js';

/**
 * Standalone plugin packages (Docs/架构.md#插件): each `src/plugins/<id>/index.ts` adapts a feature plugin to the host.
 * The host passes its configuration and credentials through the `xiaolangHost` service; the plugin's own saved settings
 * arrive as `settings`. `options` builds what the feature plugin's `apply` takes from a private copy of the configuration.
 */
export function hostPlugin<T, S = Record<string, unknown>>(plugin: Plugin.Object<T>, options: (config: Config, settings: S, host: AppOptions) => T) {
  const inject = Array.isArray(plugin.inject) ? plugin.inject : Object.keys(plugin.inject ?? {});
  return {
    name: plugin.name,
    inject: [...inject, 'xiaolangHost'],
    apply(ctx: Context, settings: S) {
      return plugin.apply(ctx, options(structuredClone(ctx.xiaolangHost.config), settings ?? {} as S, ctx.xiaolangHost.options));
    },
  };
}
/** Version of the plugin runtime API these packages are written against. */
export const xiaolangApiVersion = 1;
