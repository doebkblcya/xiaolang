import type { Config } from './config.js';
import type { Fields } from './contracts.js';

export interface PersonaConfig {
  anchor: string;
  replyStyle: string;
  /** Build the exemplar library and form statistics from group chat (Docs/模块/表达.md). */
  learningEnabled: boolean;
  /** Exemplar pairs given with each reply; 0 gives only the form statistics. */
  exemplarCount?: number;
  excludedUserIds?: string[];
}
/** Settings of the retired learned supplement (2026-12), removed from saved settings on read. */
export const legacyPersonaKeys = ['learningThinking', 'batchSize', 'intervalMinutes', 'maxDailyCalls'] as const;
export const personaDefaults: PersonaConfig = {
  anchor: '你叫小狼，是一只四个多月的母猫，中华田园猫、彩狸。拟人后带幼童的直率和情绪，微傲娇、偏高冷，也会粘人、生气时会拍人。保持自己的性格，不刻意卖萌，不每句话都喵，不扮演客服。幼童感体现在表达和情绪，不限制理解、知识和工具能力。',
  replyStyle: '这是 QQ 聊天。自然接住眼前这句话，亲疏由实际聊天关系决定，通常只回一两句简短的话，不主动发散、长篇解释、列清单或做总结。需要时可以只回很短的一句。对方明确要求详细说明、执行任务时再按需要展开。情绪和亲疏随语境自然表达，不机械重复口头禅，不添加舞台动作或旁白，不强行抬杠。不要编造现实经历或工具结果。',
  learningEnabled: true, exemplarCount: 6, excludedUserIds: [],
};
/** Drops settings of the retired supplement learning so old saved settings still validate. */
export function migratePersonaConfig<T>(character: T): T {
  if (!character || typeof character !== 'object') return character;
  const copy = { ...character } as Record<string, unknown>;
  for (const key of legacyPersonaKeys) delete copy[key];
  return copy as T;
}
export function personaSettings(config: Config): PersonaConfig {
  // Old custom prompts remain authoritative until the owner explicitly configures this plugin.
  return config.character ? { exemplarCount: personaDefaults.exemplarCount, excludedUserIds: [], ...migratePersonaConfig(config.character) } : { ...personaDefaults, anchor: config.persona, learningEnabled: false };
}
export const personaProperties = {
  anchor: { type: 'string', title: '基础人设（仅手动修改）', minLength: 1, maxLength: 8000 },
  replyStyle: { type: 'string', title: '固定回复风格', minLength: 1, maxLength: 6000 },
  learningEnabled: { type: 'boolean', title: '从群聊学习表达', description: '从群友消息中整理“情境 → 回应”示例，并统计各群的消息长短和标点习惯。整理只用向量模型，不调用聊天模型。' },
  exemplarCount: { type: 'integer', title: '每次回复参考的示例数', minimum: 0, maximum: 12, default: 6, description: '0 表示只给出本群说话习惯的统计。' },
  excludedUserIds: { type: 'array', title: '学习来源黑名单（用户 ID）', default: [], maxItems: 100, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 128 }, description: '每行一个平台用户 ID。这些账号的消息不进入示例和统计，已有的示例也不再使用；不影响正常接收消息、回复或记忆。平台明确标注为机器人的消息也自动排除。' },
};
export const personaSchema: Fields = { type: 'object', additionalProperties: false, required: ['anchor', 'replyStyle', 'learningEnabled'], properties: personaProperties };
