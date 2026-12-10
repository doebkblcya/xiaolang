import { Failure, check } from './errors.js';
import { object } from './contracts.js';
import type { MemoryConfig } from './memory-config.js';
import { meterRequest } from './usage.js';
import type { UsageMeter } from './usage.js';

/** Relevance of each document to the query, in document order, 0–1. */
export interface Reranker { rerank(query: string, documents: string[], signal: AbortSignal): Promise<number[]> }

/** What the reranker is asked to judge. qwen3-rerank defaults to web search; recall is about people and past events. */
export const recallInstruction = 'Given a group chat message, retrieve long-term memories about the people involved and their past events, preferences or plans that help reply to this message.';

/**
 * The rerank endpoint of the same Bailian workspace as the embeddings: `…/compatible-mode/v1` serves embeddings and
 * `…/compatible-api/v1/reranks` serves qwen3-rerank (checked 2026-12-10).
 */
export function rerankUrl(config: Pick<MemoryConfig, 'embeddingBaseUrl' | 'rerankBaseUrl'>): string {
  const base = (config.rerankBaseUrl || config.embeddingBaseUrl.replace('/compatible-mode/', '/compatible-api/')).replace(/\/$/, '');
  return `${base}/reranks`;
}

export class BailianReranker implements Reranker {
  constructor(private config: MemoryConfig, private key: string, private fetcher: typeof fetch = fetch, private meter?: UsageMeter) {}
  async rerank(query: string, documents: string[], signal: AbortSignal): Promise<number[]> {
    if (!this.key) throw new Failure('embedding_key_missing');
    if (!documents.length) return [];
    check(signal);
    const model = this.config.rerankModel ?? 'qwen3-rerank';
    return meterRequest({ provider: 'bailian', model, kind: 'rerank' }, async capture => {
      let response: Response;
      try {
        response = await this.fetcher(rerankUrl(this.config), {
          method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.key}` },
          body: JSON.stringify({ model, query: query.slice(0, 2000), documents: documents.map(text => text.slice(0, 2000)), top_n: documents.length, instruct: recallInstruction }),
        });
      } catch { check(signal); throw new Failure('rerank_network'); }
      if (!response.ok) { await response.body?.cancel(); throw new Failure(`rerank_http_${response.status}`); }
      const raw = await response.json(); capture(raw);
      const results = object(raw)?.results;
      if (!Array.isArray(results)) throw new Failure('rerank_invalid_response');
      const scores: number[] = new Array(documents.length).fill(Number.NaN);
      for (const item of results) {
        const row = object(item), index = row?.index, score = row?.relevance_score;
        if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= documents.length || !Number.isNaN(scores[index])
          || typeof score !== 'number' || !Number.isFinite(score)) throw new Failure('rerank_invalid_response');
        scores[index] = score;
      }
      if (scores.some(Number.isNaN)) throw new Failure('rerank_invalid_response');
      return scores;
    }, this.meter);
  }
}
