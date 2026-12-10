import type { Config } from './config.js';
import type { ThinkingLevel } from './contracts.js';
import type { ProactivePolicy } from './proactive-policy.js';
import { proactivePolicySchema } from './proactive-policy.js';
export interface ProactiveSettings {
  enabled: boolean;
  excludedGroupIds: string[];
  activeSeconds: number;
  idleSeconds: number;
  idleMessages: number;
  historyMessages: number;
  maxRepliesPerMinute: number;
  thinking?: ThinkingLevel;
  /** Shadow-run the scored policy next to the current judgement (records only, never replies). */
  shadow?: boolean;
  /** Candidates scored by the shadow run per Beijing day. */
  shadowMaxPerDay?: number;
  /** Coefficients of the scored policy; see src/proactive-policy.ts. */
  policy?: Partial<{ value: number[]; cost: Partial<ProactivePolicy['cost']>; threshold: Partial<ProactivePolicy['threshold']> }>;
}
export const proactiveDefaults: ProactiveSettings = {
  enabled: false, excludedGroupIds: [], activeSeconds: 60, idleSeconds: 60,
  idleMessages: 20, historyMessages: 30, maxRepliesPerMinute: 6, thinking: 'off', shadow: false, shadowMaxPerDay: 300,
};
const optional = new Set(['thinking', 'shadow', 'shadowMaxPerDay', 'policy']);
export const proactiveSchema = {
  type: 'object', additionalProperties: false, required: Object.keys(proactiveDefaults).filter(key => !optional.has(key)), properties: {
    enabled: { type: 'boolean' },
    excludedGroupIds: { type: 'array', maxItems: 1000, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 512 } },
    activeSeconds: { type: 'integer', minimum: 10, maximum: 1800 },
    idleSeconds: { type: 'integer', minimum: 1, maximum: 60 },
    idleMessages: { type: 'integer', minimum: 1, maximum: 50 },
    historyMessages: { type: 'integer', minimum: 5, maximum: 100 },
    maxRepliesPerMinute: { type: 'integer', minimum: 1, maximum: 30 },
    thinking: { enum: ['off', 'low', 'high', 'max'] },
    shadow: { type: 'boolean' },
    shadowMaxPerDay: { type: 'integer', minimum: 0, maximum: 5000 },
    policy: proactivePolicySchema,
  },
};

/** Old allowed groups are not excluded groups: upgrading clears that filter, never inverts it. */
export function migrateProactiveConfig(raw: unknown): unknown {
  const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
  if (!record(raw) || !record(raw.trigger) || !record(raw.trigger.proactive)) return raw;
  const previous = raw.trigger.proactive;
  if (!Object.hasOwn(previous, 'groupIds') || Object.hasOwn(previous, 'excludedGroupIds')) return raw;
  if (!Array.isArray(previous.groupIds) || previous.groupIds.length > 1000
    || !previous.groupIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 512)
    || new Set(previous.groupIds).size !== previous.groupIds.length) return raw;
  const { groupIds: _oldGroups, ...settings } = previous;
  return { ...raw, trigger: { ...raw.trigger, proactive: { ...settings, excludedGroupIds: [] } } };
}

export function triggerSettings(config: Config) {
  config = migrateProactiveConfig(config) as Config;
  return structuredClone({ ...(config.trigger ?? { privateReply: true, groupMention: true, groupKeywords: true, words: config.triggerWords }),
    groupReply: config.trigger?.groupReply ?? true, proactive: { ...proactiveDefaults, ...config.trigger?.proactive } });
}
