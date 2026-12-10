import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { textTokens } from '../src/context-budget.js';
import { object } from '../src/contracts.js';
import { Failure } from '../src/errors.js';
import { estimateCost, pricePeriod, pricing } from '../src/usage-pricing.js';

/**
 * Hard spending limit for offline evaluation. Every paid request goes through `budgetedFetch`, which reserves a
 * worst-case estimate before the request and settles the provider-reported cost afterwards. A request whose worst case
 * would cross the cap is refused before it is sent. The ledger is a file so the cap holds across runs; raising it is
 * a deliberate manual edit of `capCny`.
 */
export interface LedgerFile {
  capCny: number;
  spentCny: number;
  calls: number;
  runs: { id: string; task: string; started: string; spentCny: number; calls: number }[];
}

/** Bailian text-embedding-v4 and qwen3-rerank, Beijing region, checked 2026-12-10: ¥0.5 per million input tokens. */
const bailianPerToken = 0.5 / 1_000_000;

export class EvalLedger {
  private data: LedgerFile;
  private reserved = 0;
  private run: LedgerFile['runs'][number];
  constructor(private path: string, task: string, private runCap?: number, defaultCap = 10) {
    this.data = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as LedgerFile : { capCny: defaultCap, spentCny: 0, calls: 0, runs: [] };
    if (!(this.data.capCny >= 0) || !(this.data.spentCny >= 0)) throw new Failure('eval_ledger_invalid');
    this.run = { id: new Date().toISOString(), task, started: new Date().toISOString(), spentCny: 0, calls: 0 };
    this.data.runs.push(this.run);
    this.save();
  }
  get status() { return { capCny: this.data.capCny, spentCny: this.data.spentCny, remainingCny: this.data.capCny - this.data.spentCny, run: this.run }; }
  reserve(estimate: number): number {
    const limit = Math.min(this.data.capCny - this.data.spentCny, this.runCap === undefined ? Infinity : this.runCap - this.run.spentCny);
    if (this.reserved + estimate > limit) throw new Failure('eval_budget_exceeded');
    this.reserved += estimate;
    return estimate;
  }
  settle(reservation: number, actual: number): void {
    this.reserved -= reservation;
    this.data.spentCny += actual; this.data.calls++;
    this.run.spentCny += actual; this.run.calls++;
    this.save();
  }
  private save(): void {
    const temporary = `${this.path}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    renameSync(temporary, this.path);
  }
}

function deepseekRate(model: string, started: number) {
  const name = model === 'deepseek-v4-flash' ? 'deepseek-flash' : model;
  const rate = pricing.models.find(item => item.model === name);
  if (!rate) throw new Failure('eval_unpriced_model');
  const factor = pricePeriod(started) === 'peak' ? 1 : 0.5;
  return { miss: rate.miss * factor / 1_000_000, output: rate.output * factor / 1_000_000 };
}

/** Worst case: every input token misses the cache and the output uses its whole allowance (8192 when unspecified). */
export function estimateRequest(url: string, body: unknown, started = Date.now()): number {
  const request = object(body);
  if (!request) throw new Failure('eval_unmetered_request');
  if (url.endsWith('/chat/completions')) {
    if (request.stream) throw new Failure('eval_streaming_unsupported');
    const rate = deepseekRate(String(request.model), started);
    const images = JSON.stringify(request.messages).split('"image_url"').length - 1;
    const input = textTokens(JSON.stringify(request.messages)) + images * 1024 + 64;
    const output = typeof request.max_tokens === 'number' ? request.max_tokens : 8192;
    return input * rate.miss + output * rate.output;
  }
  if (url.endsWith('/embeddings') || url.endsWith('/reranks')) {
    // One token per character is an upper bound for Chinese and generous for other text.
    return JSON.stringify(request.input ?? [request.query, request.documents]).length * bailianPerToken;
  }
  throw new Failure('eval_unmetered_request');
}

export function actualCost(url: string, body: unknown, response: unknown, started: number): number | undefined {
  const usage = object(object(response)?.usage);
  if (!usage) return undefined;
  if (url.endsWith('/chat/completions')) {
    const cached = usage.prompt_cache_hit_tokens ?? object(usage.prompt_tokens_details)?.cached_tokens ?? 0;
    return estimateCost('deepseek', object(body)?.model, 'chat', usage.prompt_tokens, usage.completion_tokens, cached, started) ?? undefined;
  }
  const tokens = typeof usage.total_tokens === 'number' ? usage.total_tokens : typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined;
  return tokens === undefined ? undefined : tokens * bailianPerToken;
}

/** A fetch that refuses unmetered or over-budget requests. Unknown actual cost settles at the reserved worst case. */
export function budgetedFetch(ledger: EvalLedger, base: typeof fetch = fetch): typeof fetch {
  return (async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined;
    const started = Date.now();
    const reservation = ledger.reserve(estimateRequest(url, body, started));
    let settled = false;
    try {
      const response = await base(input, init);
      const parsed = await response.clone().json().catch(() => undefined) as unknown;
      ledger.settle(reservation, actualCost(url, body, parsed, started) ?? (response.ok ? reservation : 0));
      settled = true;
      return response;
    } finally {
      // A request that failed before a response may still have been billed; count the worst case.
      if (!settled) ledger.settle(reservation, reservation);
    }
  }) as typeof fetch;
}
