import type { Fields, ThinkingLevel } from './contracts.js';


export interface MemoryConfig {
  enabled: boolean;
  extractionThinking?: ThinkingLevel;
  summaryThinking?: ThinkingLevel;
  imageDescriptionThinking?: ThinkingLevel;
  embeddingBaseUrl: string;
  embeddingModel: string;
  embeddingDimensions: number;
  recallLimit: number;
  recallMinSimilarity?: number;
  /** Token cap for recalled memories in one turn; the context plan may give them less when the input is full. */
  recallTokens: number;
  batchSize: number;
  batchSeconds: number;
  images: boolean;
  maxImages: number;
}
export const memoryDefaults: MemoryConfig = {
  enabled: false, extractionThinking: 'low', summaryThinking: 'off', imageDescriptionThinking: 'off', embeddingBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  embeddingModel: 'text-embedding-v4', embeddingDimensions: 1024,
  recallLimit: 8, recallMinSimilarity: 0.55, recallTokens: 2000, batchSize: 20, batchSeconds: 600, images: true, maxImages: 3,
};
export const memoryProperties = {
  enabled: { type: 'boolean', title: '启用聊天与记忆', default: false },
  embeddingBaseUrl: { type: 'string', title: '百炼 API 地址', minLength: 1, maxLength: 1000, description: '填写所在地域或业务空间的 OpenAI 兼容地址，自动追加 /embeddings。' },
  embeddingModel: { type: 'string', title: '向量模型', minLength: 1, maxLength: 100 },
  embeddingDimensions: { type: 'integer', title: '向量维度', enum: [64, 128, 256, 512, 768, 1024, 1536, 2048] },
  recallLimit: { type: 'integer', title: '每轮最多召回记忆数', minimum: 1, maximum: 20 },
  recallMinSimilarity: { type: 'number', title: '语义召回最低相似度', minimum: 0, maximum: 1, default: 0.55, description: '余弦相似度门槛，越高越严格；不相关时允许不召回。关键词检索独立保留。' },
  recallTokens: { type: 'integer', title: '召回记忆 Token 上限', minimum: 200, maximum: 8000, description: '每轮注入的召回记忆最多占用的 Token。输入放不下时按得分从低到高舍弃。' },
  batchSize: { type: 'integer', title: '提炼触发条数 / 单批上限', minimum: 1, maximum: 50, description: '累计到此数量立即提炼；不足时等待最长时间到期。原始聊天仍立即保存。' },
  batchSeconds: { type: 'integer', title: '提炼最长等待（秒）', minimum: 15, maximum: 3600, description: '从最早一条待处理消息起计算，后续消息不延后截止时间；默认 600 秒。' },
  extractionThinking: { type: 'string', title: '记忆提炼思考档位', enum: ['off', 'low', 'high', 'max'], default: 'low', description: '只影响记忆提炼，不影响图片、摘要或聊天回复。思考与结果共享 8192 Token 上限，每次请求限时 60 秒。高档更耗时，可能触及上限。' },
  summaryThinking: { type: 'string', title: '聊天摘要思考档位', enum: ['off', 'low', 'high', 'max'], default: 'off', description: '只影响后台的分段摘要。关闭时按目标长度限制输出，开启时思考与摘要共用 8192 Token；单次限时 60 秒。失败的分段稍后重试，期间回复里标注为暂缺。' },
  imageDescriptionThinking: { type: 'string', title: '图片描述思考档位', enum: ['off', 'low', 'high', 'max'], default: 'off', description: '只影响历史和摘要使用的图片短描述，思考与结果共用 8192 Token，模型请求最多 60 秒。失败按图片冷却重试。重看图片在回复模型页面设置。' },
  images: { type: 'boolean', title: '理解聊天图片' },
  maxImages: { type: 'integer', title: '单轮最多图片数', minimum: 1, maximum: 5 },
};
export const memorySchema: Fields = { type: 'object', additionalProperties: false, required: Object.keys(memoryProperties).filter(key => key !== 'recallMinSimilarity'), properties: {
  ...memoryProperties, apiKey: { type: 'string', title: '百炼 API Key', writeOnly: true, maxLength: 4096, description: '留空保留已有密钥；缺少密钥时仅使用关键词检索。' },
} };

/** Keys removed from saved memory settings by the 2026-12 summary rewrite; dropped when settings are read. */
export const legacyMemoryKeys = ['recentMessages', 'contextChars'] as const;
