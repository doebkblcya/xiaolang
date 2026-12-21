import type { Fields, ThinkingLevel } from './contracts.js';


export interface MemoryConfig {
  enabled: boolean;
  impression?: boolean;
  extractionThinking?: ThinkingLevel;
  summaryThinking?: ThinkingLevel;
  imageDescriptionThinking?: ThinkingLevel;
  /** Legacy settings accepted for existing installations. No embedding or rerank requests. */
  embeddingBaseUrl?: string;
  embeddingModel?: string;
  embeddingDimensions?: number;
  recallLimit?: number;
  recallMinSimilarity?: number;
  recallThreshold?: number;
  recallFallbackSimilarity?: number;
  rerankModel?: string;
  rerankBaseUrl?: string;
  recallTokens?: number;
  batchSize: number;
  batchSeconds: number;
  images: boolean;
  maxImages: number;
}
export const memoryDefaults: MemoryConfig = {
  enabled: false, impression: true, extractionThinking: 'low', summaryThinking: 'off', embeddingBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  embeddingModel: 'text-embedding-v4', embeddingDimensions: 1024,
  recallLimit: 3, recallMinSimilarity: 0.3, recallThreshold: 0.8, recallFallbackSimilarity: 0.7, rerankModel: 'qwen3-rerank', recallTokens: 2000, batchSize: 20, batchSeconds: 600, images: true, maxImages: 3,
};
export const memoryProperties = {
  enabled: { type: 'boolean', title: '启用长期知识 Wiki', default: false },
  impression: { type: 'boolean', title: '直接聊天时附一句关系印象', default: true },
  embeddingBaseUrl: { type: 'string', title: '百炼 API 地址', minLength: 1, maxLength: 1000 },
  embeddingModel: { type: 'string', title: '向量模型', minLength: 1, maxLength: 100 },
  embeddingDimensions: { type: 'integer', title: '向量维度', enum: [64, 128, 256, 512, 768, 1024, 1536, 2048] },
  recallLimit: { type: 'integer', title: '每轮最多召回记忆数', minimum: 1, maximum: 20 },
  recallThreshold: { type: 'number', title: '召回重排序门槛', minimum: 0, maximum: 1, default: 0.8 },
  recallMinSimilarity: { type: 'number', title: '向量候选最低相似度', minimum: 0, maximum: 1, default: 0.3 },
  recallFallbackSimilarity: { type: 'number', title: '重排序不可用时的相似度门槛', minimum: 0, maximum: 1, default: 0.7 },
  rerankBaseUrl: { type: 'string', maxLength: 1000 },
  rerankModel: { type: 'string', title: '重排序模型', minLength: 1, maxLength: 100, default: 'qwen3-rerank' },
  recallTokens: { type: 'integer', title: '召回记忆 Token 上限', minimum: 200, maximum: 8000 },
  batchSize: { type: 'integer', title: '整理触发条数 / 单批上限', minimum: 1, maximum: 50, description: '累计到此数量立即整理；不足时等待最长时间到期。原始聊天仍立即保存。' },
  batchSeconds: { type: 'integer', title: '整理最长等待（秒）', minimum: 15, maximum: 3600, description: '从最早一条待处理消息起计算，后续消息不延后截止时间；默认 600 秒。' },
  extractionThinking: { type: 'string', title: '记忆整理思考档位', enum: ['off', 'low', 'high', 'max'], default: 'low', description: '只影响记忆整理，不影响图片、摘要或聊天回复。思考与结果共享 8192 Token 上限，每次请求限时 60 秒。高档更耗时，可能触及上限。' },
  summaryThinking: { type: 'string', title: '聊天摘要思考档位', enum: ['off', 'low', 'high', 'max'], default: 'off', description: '只影响后台的分段摘要。关闭时按目标长度限制输出，开启时思考与摘要共用 8192 Token；单次限时 60 秒。失败的分段稍后重试，期间回复里标注为暂缺。' },
  images: { type: 'boolean', title: '理解聊天图片' },
  maxImages: { type: 'integer', title: '单轮最多图片数', minimum: 1, maximum: 5 },
};
/** Added after the first release; older saved settings lack them and get the defaults. */
export const optionalMemoryKeys = new Set(['impression', 'embeddingBaseUrl', 'embeddingModel', 'embeddingDimensions', 'recallLimit', 'recallTokens', 'recallMinSimilarity', 'recallThreshold', 'recallFallbackSimilarity', 'rerankBaseUrl', 'rerankModel']);
export const memorySchema: Fields = { type: 'object', additionalProperties: false, required: Object.keys(memoryProperties).filter(key => !optionalMemoryKeys.has(key)), properties: {
  ...memoryProperties, apiKey: { type: 'string', title: '百炼 API Key', writeOnly: true, maxLength: 4096, description: '仅兼容旧配置，Wiki 不使用此密钥。' },
} };

/** Keys removed from saved memory settings by the 2026-12 summary rewrite; dropped when settings are read. */
export const legacyMemoryKeys = ['recentMessages', 'contextChars', 'imageDescriptionThinking'] as const;
