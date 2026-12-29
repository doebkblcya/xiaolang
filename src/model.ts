import type { Context } from 'cordis';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from './config.js';
import type { Model, ModelBalance, ModelMessage, ModelOptions, ToolCall, ToolSchema } from './contracts.js';
import { object } from './contracts.js';
import { check, Failure } from './errors.js';
import { meterRequest } from './usage.js';
import type { UsageMeter } from './usage.js';
import { ModelImages } from './model-images.js';

export class DeepSeekModel implements Model {
  private images = new ModelImages();
  private balanceCache?: { expires: number; value: ModelBalance };
  private balancePending?: Promise<ModelBalance>;
  constructor(private config: Config['model'], private apiKey: string, private fetcher: typeof fetch = fetch, private meter?: UsageMeter) {}
  panelHome(ctx: Context) { return { value: this.config.name, detail: ctx.get('chat') ? '聊天链路已启用' : '聊天链路已停用' }; }
  balance(): Promise<ModelBalance> {
    let endpoint: URL;
    try { endpoint = new URL(this.config.baseUrl); } catch { return Promise.resolve({ state: 'unsupported' }); }
    // Only the official endpoint has this API. Do not send credentials to a new origin or follow redirects.
    if (endpoint.origin !== 'https://api.deepseek.com' || !['/', '/v1', '/v1/'].includes(endpoint.pathname)
      || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return Promise.resolve({ state: 'unsupported' });
    if (this.balanceCache && this.balanceCache.expires > Date.now()) return Promise.resolve(this.balanceCache.value);
    if (this.balancePending) return this.balancePending;
    this.balancePending = (async (): Promise<ModelBalance> => {
      try {
        const response = await this.fetcher('https://api.deepseek.com/user/balance', { headers: { Authorization: `Bearer ${this.apiKey}` }, redirect: 'error', signal: AbortSignal.timeout(5000) });
        if (!response.ok) { await response.body?.cancel(); throw new Error('balance_unavailable'); }
        const body = object(await response.json());
        if (typeof body?.is_available !== 'boolean' || !Array.isArray(body.balance_infos) || body.balance_infos.length > 2) throw new Error('balance_invalid');
        const balances = body.balance_infos.map(raw => {
          const item = object(raw), valid = (value: unknown): value is string => typeof value === 'string' && /^-?\d{1,12}(?:\.\d{1,12})?$/.test(value);
          if (!item || !['CNY', 'USD'].includes(String(item.currency)) || !valid(item.total_balance) || !valid(item.granted_balance) || !valid(item.topped_up_balance)) throw new Error('balance_invalid');
          return { currency: item.currency as 'CNY' | 'USD', total: item.total_balance, granted: item.granted_balance, toppedUp: item.topped_up_balance };
        });
        const value: ModelBalance = { state: 'ready', available: body.is_available, updated: Date.now(), balances };
        this.balanceCache = { expires: Date.now() + 60000, value }; return value;
      } catch {
        const value: ModelBalance = { state: 'unavailable', ...(this.balanceCache?.value.balances ? { balances: this.balanceCache.value.balances, updated: this.balanceCache.value.updated } : {}) };
        this.balanceCache = { expires: Date.now() + 15000, value }; return value;
      }
    })().finally(() => { this.balancePending = undefined; });
    return this.balancePending;
  }
  async complete(messages: ModelMessage[], tools: ToolSchema[], signal: AbortSignal, options?: ModelOptions): Promise<ModelMessage> {
    const config = { ...this.config, ...options };
    messages = await this.images.prepare(messages, signal);
    for (let attempt = 0; ; attempt++) {
      check(signal);
      try { return await this.request(messages, tools, signal, undefined, config, attempt + 1); }
      catch (error) {
        check(signal);
        if (!(error instanceof Failure) || !error.retryable || attempt >= config.retries) throw error;
        await delay(Math.min(500 * 2 ** attempt, 4000), undefined, { signal });
      }
    }
  }
  async stream(messages: ModelMessage[], tools: ToolSchema[], signal: AbortSignal, write: (delta: string) => Promise<void>, options?: ModelOptions): Promise<ModelMessage> {
    const config = { ...this.config, ...options };
    messages = await this.images.prepare(messages, signal);
    let emitted = false;
    for (let attempt = 0; ; attempt++) {
      check(signal);
      try { return await this.request(messages, tools, signal, async delta => { emitted = true; await write(delta); }, config, attempt + 1); }
      catch (error) {
        check(signal);
        if (emitted || !(error instanceof Failure) || !error.retryable || attempt >= config.retries) throw error;
        await delay(Math.min(500 * 2 ** attempt, 4000), undefined, { signal });
      }
    }
  }
  private async request(messages: ModelMessage[], tools: ToolSchema[], signal: AbortSignal, write: ((delta: string) => Promise<void>) | undefined,
    config: Config['model'] & ModelOptions, attempt: number) {
    try { return await this.measured(messages, tools, signal, write, config, attempt); }
    catch (error) {
      if (!(error instanceof Failure) || error.code !== 'model_image_rejected') throw error;
      check(signal);
      this.images.reject(messages);
      const text = messages.map(({ images, ...message }) => images?.length
        ? { ...message, content: (message.content ?? '') + '\n本轮附图均不可用，请勿推断图中内容。' } : message);
      return this.measured(text, tools, signal, write, config, attempt + 1);
    }
  }
  private measured(messages: ModelMessage[], tools: ToolSchema[], signal: AbortSignal, write: ((delta: string) => Promise<void>) | undefined, config: Config['model'] & ModelOptions, attempt: number) {
    return meterRequest({ provider: 'deepseek', model: config.name, kind: 'chat', streaming: !!write,
      thinking: config.thinking ? config.reasoningEffort ?? 'enabled' : 'off', attempt },
    capture => this.once(messages, tools, signal, write, config, capture), this.meter);
  }
  private async once(messages: ModelMessage[], tools: ToolSchema[], signal: AbortSignal, write: ((delta: string) => Promise<void>) | undefined,
    config: Config['model'] & ModelOptions, capture: (body: unknown) => void): Promise<ModelMessage> {
    const combined = AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)]);
    let response: Response;
    try {
      response = await this.fetcher(`${config.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST', redirect: 'error', signal: combined,
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: config.name, messages: messages.map(({ images, logprobs: _logprobs, ...message }) => {
          // Preserve actual tool-continuation thoughts; older non-thinking chat has no reasoning state.
          if (config.thinking && tools.length && message.role === 'assistant' && message.reasoning_content === undefined) message.reasoning_content = '';
          return images?.length ? { ...message, content: [
          { type: 'text', text: message.content ?? '' }, ...images.map(image => ({ type: 'image_url', image_url: { url: image.url } })),
        ] } : message; }), stream: !!write, ...(write ? { stream_options: { include_usage: true } } : {}), max_tokens: config.maxOutputTokens,
          thinking: { type: config.thinking ? 'enabled' : 'disabled' },
          ...(config.thinking ? {
            ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
            ...(config.topP !== undefined ? { top_p: config.topP } : {}),
          } : config.temperature !== undefined ? { temperature: config.temperature } : {}),
          ...(config.stop?.length ? { stop: config.stop } : {}), ...(tools.length ? { tools, ...(config.toolChoice ? { tool_choice: config.toolChoice } : {}) } : {}),
          ...(config.logprobs && !write ? { logprobs: true, top_logprobs: config.logprobs } : {}) }),
      });
    } catch {
      check(signal);
      throw new Failure(combined.aborted ? 'model_timeout' : 'model_network', false, true);
    }
    if (!response.ok) {
      if (response.status === 400 && messages.some(m => m.images?.length)) {
        const reader = response.body?.getReader();
        const chunk = await reader?.read().catch(() => undefined);
        await reader?.cancel().catch(() => {});
        const detail = new TextDecoder().decode(chunk?.value?.subarray(0, 4096));
        if (/image|图片|图像/i.test(detail) && /dimension|resolution|aspect|pixels?|width|height|size|format|decode|too (large|long)|分辨率|尺寸|宽高|格式|像素/i.test(detail)) {
          throw new Failure('model_image_rejected');
        }
      } else await response.body?.cancel();
      throw new Failure(`model_http_${response.status}`, false, response.status === 429 || response.status >= 500);
    }
    let raw: unknown;
    if (write) raw = await this.readStream(response, combined, signal, write, capture);
    else try { raw = await response.json(); capture(raw); }
    catch {
      check(signal);
      throw new Failure(combined.aborted ? 'model_timeout' : 'model_invalid_json', false, combined.aborted);
    }
    check(signal);
    const body = object(raw);
    const choices = body?.choices;
    const choice = Array.isArray(choices) ? object(choices[0]) : undefined;
    // A logprob readout asks for a single token on purpose, so a length stop is its normal end.
    const readout = !!config.logprobs && !write;
    if (choice?.finish_reason === 'length' && !readout) throw new Failure('model_output_truncated');
    if (!choice || !['stop', 'tool_calls', ...(readout ? ['length'] : [])].includes(String(choice.finish_reason))) throw new Failure('model_invalid_response');
    const message = object(choice.message);
    if (message?.role !== 'assistant') throw new Failure('model_invalid_response');
    const result: ModelMessage = { role: 'assistant', content: typeof message.content === 'string' ? message.content : null };
    if (typeof message.reasoning_content === 'string') result.reasoning_content = message.reasoning_content;
    if (message.tool_calls !== undefined && message.tool_calls !== null) {
      if (!Array.isArray(message.tool_calls) || message.tool_calls.length > 8) throw new Failure('model_invalid_tool_calls');
      const ids = new Set<string>();
      result.tool_calls = message.tool_calls.map((rawCall: unknown): ToolCall => {
        const call = object(rawCall);
        const fn = object(call?.function);
        if (!call || call.type !== 'function' || typeof call.id !== 'string' || !call.id || call.id.length > 128 || ids.has(call.id)
          || typeof fn?.name !== 'string' || typeof fn.arguments !== 'string' || fn.arguments.length > 20000) throw new Failure('model_invalid_tool_calls');
        ids.add(call.id);
        return { id: call.id, type: 'function', function: { name: fn.name, arguments: fn.arguments } };
      });
    }
    if (readout) {
      result.logprobs = firstTokenAlternatives(choice.logprobs);
      return result;
    }
    if (!result.tool_calls?.length && !result.content?.trim()) throw new Failure('model_empty_response');
    return result;
  }
  private async readStream(response: Response, combined: AbortSignal, signal: AbortSignal, write: (delta: string) => Promise<void>, capture: (body: unknown) => void): Promise<unknown> {
    if (!response.body) throw new Failure('model_invalid_response');
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let buffer = '', content = '', reasoning = '', finish: unknown, done = false;
    const calls = new Map<number, ToolCall>();
    const consume = async (frame: string) => {
      const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data || done) return;
      if (data === '[DONE]') { done = true; return; }
      let raw: unknown;
      try { raw = JSON.parse(data); } catch { throw new Failure('model_invalid_json'); }
      capture(raw);
      const choices = object(raw)?.choices;
      if (!Array.isArray(choices)) throw new Failure('model_invalid_response');
      if (!choices.length) return; // Optional usage-only event.
      const choice = object(choices[0]), delta = object(choice?.delta);
      if (!choice || !delta || (delta.role !== undefined && delta.role !== 'assistant')) throw new Failure('model_invalid_response');
      if (choice.finish_reason != null) finish = choice.finish_reason;
      if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
      if (delta.tool_calls != null) {
        if (!Array.isArray(delta.tool_calls)) throw new Failure('model_invalid_tool_calls');
        for (const rawCall of delta.tool_calls) {
          const item = object(rawCall), index = item?.index;
          if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= 8) throw new Failure('model_invalid_tool_calls');
          const call = calls.get(index) ?? { id: '', type: 'function' as const, function: { name: '', arguments: '' } };
          const fn = object(item?.function);
          if (item?.type !== undefined && item.type !== 'function') throw new Failure('model_invalid_tool_calls');
          if (typeof item?.id === 'string') call.id += item.id;
          if (typeof fn?.name === 'string') call.function.name += fn.name;
          if (typeof fn?.arguments === 'string') call.function.arguments += fn.arguments;
          if (call.id.length > 128 || call.function.name.length > 128 || call.function.arguments.length > 20000) throw new Failure('model_invalid_tool_calls');
          calls.set(index, call);
        }
      }
      if (typeof delta.content === 'string' && delta.content) { content += delta.content; await write(delta.content); }
      if (content.length + reasoning.length > 2_000_000) throw new Failure('model_output_too_long');
    };
    try {
      while (!done) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try { chunk = await reader.read(); }
        catch { check(signal); throw new Failure(combined.aborted ? 'model_timeout' : 'model_stream_interrupted', false, combined.aborted); }
        buffer += decoder.decode(chunk.value, { stream: !chunk.done });
        // Normalize CRLF only once complete lines are present, including split CR/LF chunks.
        let match: RegExpExecArray | null;
        while ((match = /\r?\n\r?\n/.exec(buffer))) {
          const frame = buffer.slice(0, match.index).replace(/\r\n/g, '\n');
          buffer = buffer.slice(match.index + match[0].length);
          await consume(frame);
        }
        if (buffer.length > 1_000_000) throw new Failure('model_invalid_response');
        if (chunk.done) { if (buffer.trim()) await consume(buffer.replace(/\r\n/g, '\n')); break; }
      }
      check(signal);
      if (combined.aborted) throw new Failure('model_timeout');
      if (!done || finish == null) throw new Failure('model_stream_interrupted');
      return { choices: [{ finish_reason: finish, message: { role: 'assistant', content, ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(calls.size ? { tool_calls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call) } : {}) } }] };
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }

}

/** Alternatives the provider reports for the first generated token. A logprob of -9999 means "outside the top list". */
export function firstTokenAlternatives(raw: unknown): { token: string; logprob: number }[] {
  const first = object(Array.isArray(object(raw)?.content) ? (object(raw)!.content as unknown[])[0] : undefined);
  const alternatives = Array.isArray(first?.top_logprobs) ? first.top_logprobs : [];
  if (!first || alternatives.length > 20) throw new Failure('model_invalid_logprobs');
  return alternatives.map((item: unknown) => {
    const entry = object(item);
    if (typeof entry?.token !== 'string' || typeof entry.logprob !== 'number' || !Number.isFinite(entry.logprob) || entry.logprob > 0) throw new Failure('model_invalid_logprobs');
    return { token: entry.token, logprob: entry.logprob };
  });
}

/** Optional management-panel surfaces owned by this plugin. */
export const xiaolangPanel = { home: [{ id: 'model', title: '回复模型', action: 'detail' }], detail: { view: 'model-settings' }, pages: [{ id: 'model-settings', title: '回复模型', view: 'model-settings' }] };

export const xiaolangPanelHome: import('./panel.js').PanelHomeReader = ctx => {
  const model = ctx.get('model') as DeepSeekModel | undefined;
  if (typeof model?.panelHome !== 'function') throw new Error('model_unavailable');
  return model.panelHome(ctx);
};
