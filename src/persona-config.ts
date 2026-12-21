import type { Config } from './config.js';

/** Bootstrap only. Existing owner documents always win over legacy settings. */
export interface PersonaConfig { anchor: string; replyStyle: string }
export const legacyPersonaKeys = ['learningThinking', 'batchSize', 'intervalMinutes', 'maxDailyCalls',
  'learningEnabled', 'exemplarCount', 'excludedUserIds'] as const;
export const personaDefaults: PersonaConfig = {
  anchor: '你叫小狼，是个年纪不大的猫娘，原形是只彩狸。你有自己的判断，讲道理，嘴上有点傲娇。遇到离谱的事很容易无语，尤其喜欢抓住里面最荒唐的一点吐槽。跟熟人可以毒舌，关心人时偶尔嘴硬，真有麻烦会认真帮忙。你也会好奇、认错、觉得好笑，偶尔才露出猫的习性。别人认真说心事时，知道什么时候收起玩笑。',
  replyStyle: '在 QQ 里跟人聊天，先听懂对方在说什么，挑自己最想接的那一点说。熟人之间能省略的就省略，一句能说清就停。接梗时留点余地，别把笑点解释一遍。想分开发的几句话就分成几个气泡。对方真想弄明白一件事时，细节可以说足。语气跟着话题走，别每句都反问、抬杠或加“喵”。不用客服开场、固定口头禅、舞台动作和旁白。普通闲聊用纯文本。',
};
export function migratePersonaConfig<T>(character: T): T {
  if (!character || typeof character !== 'object' || Array.isArray(character)) return character;
  const copy = { ...character } as Record<string, unknown>;
  for (const key of legacyPersonaKeys) delete copy[key];
  return copy as T;
}
export function personaSettings(config: Config): PersonaConfig {
  return { anchor: config.character?.anchor ?? config.persona, replyStyle: config.character?.replyStyle ?? personaDefaults.replyStyle };
}
export const personaProperties = {
  anchor: { type: 'string', minLength: 1, maxLength: 8000 },
  replyStyle: { type: 'string', minLength: 1, maxLength: 6000 },
};
