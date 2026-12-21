import type { Adapter, Log, Output, Store, Turn } from './contracts.js';
import { elapsed, id, messageLog } from './contracts.js';
import { check, code, Failure } from './errors.js';

export function splitText(text: string, limit: number): string[] {
  const characters = Array.from(text);
  const parts: string[] = [];
  for (let start = 0; start < characters.length; start += limit) parts.push(characters.slice(start, start + limit).join(''));
  return parts;
}
export function tidyText(text: string): string {
  return text.split('\n').map(line => line.replace(/^\s*(?:#{1,6}\s+|[-*•]\s+|\d{1,2}(?:[.)]\s+|、))/, '').replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/`([^`\n]+)`/g, '$1'))
    .join('\n').trim();
}
export const outputSchema = {
  type: 'object', additionalProperties: false, properties: {
    tidy: { type: 'boolean', title: '整理回复格式', default: true, description: '去掉 Markdown 标记，保留小狼选择的消息边界和标点。' },
  },
};
export class ReplyLimit extends Failure {
  constructor(readonly remaining: number) { super('qq_reply_part_limit'); }
}
export class Sender implements Output {
  constructor(private store: Store, private adapter: Adapter, private limit: number, private report: (entry: Log) => void = () => {}, private tidy = false) {}
  private emit(entry: Log): void { try { this.report(entry); } catch { /* isolated observer */ } }
  async feedback(turn: Turn, text: string, signal: AbortSignal): Promise<boolean> {
    check(signal);
    if (turn.message.platform !== this.adapter.platform || turn.message.account !== this.adapter.account) throw new Failure('adapter_target_mismatch');
    if (!text.trim() || Array.from(text).length > Math.min(this.limit, this.adapter.capabilities.maxTextChars)) throw new Failure('feedback_too_long');
    if (!this.store.prepareFeedback(turn.id, text)) return false;
    const details = { ...messageLog(turn.message), turn: turn.id, stage: 'feedback' };
    this.emit({ ...details, code: 'feedback_started', preview: text });
    let receipt: string;
    try {
      check(signal);
      const response = await this.adapter.reply(turn.message, text, 0, signal);
      const value = id(response.id);
      if (!value) throw new Failure('send_invalid_receipt', true);
      receipt = value;
    } catch (error) {
      const unknown = !(error instanceof Failure) || error.unknownOutcome;
      this.store.sendState(turn.id, -1, unknown ? 'unknown' : 'failed');
      this.emit({ ...details, code: unknown ? 'feedback_unknown' : 'feedback_failed', errorCode: code(error) });
      return false;
    }
    this.store.sendState(turn.id, -1, 'sent', receipt);
    this.emit({ ...details, code: 'feedback_sent', receipt });
    return true;
  }
  async reply(turn: Turn, messages: string[], offset: number, signal: AbortSignal, reserveFinal = false) {
    check(signal);
    if (turn.message.platform !== this.adapter.platform || turn.message.account !== this.adapter.account) throw new Failure('adapter_target_mismatch');
    const maxParts = this.adapter.replyLimits?.(turn.message).parts ?? this.adapter.capabilities.maxReplyParts ?? 5;
    const pieces = messages.map(text => this.tidy ? tidyText(text) : text.trim());
    if (!pieces.length || pieces.some(text => !text)) throw new Failure('empty_reply');
    const parts = pieces.flatMap(text => splitText(text, Math.min(this.limit, this.adapter.capabilities.maxTextChars)));
    if (parts.length + offset + Number(reserveFinal) > maxParts) throw new ReplyLimit(maxParts - offset);
    const receipts: { part: number; id: string }[] = [];
    this.store.prepareSend(turn.id, parts, offset);
    for (const [index, content] of parts.entries()) {
      const part = index + offset;
      check(signal);
      this.store.sendState(turn.id, part, 'sending');
      const started = performance.now();
      const details = { ...messageLog(turn.message), turn: turn.id, stage: 'send', part: part + 1, parts: offset + parts.length };
      this.emit({ ...details, code: 'send_started', preview: content });
      let platformId: string, metadata: Awaited<ReturnType<Adapter['reply']>>;
      try {
        const response = await this.adapter.reply(turn.message, content, part, signal);
        const receivedId = id(response.id);
        if (!receivedId) throw new Failure('send_invalid_receipt', true);
        platformId = receivedId;
        metadata = response;
      } catch (error) {
        const unknown = !(error instanceof Failure) || error.unknownOutcome;
        this.store.sendState(turn.id, part, unknown ? 'unknown' : 'failed');
        this.emit({ ...details, code: unknown ? 'send_unknown' : 'send_failed', durationMs: elapsed(started), errorCode: code(error) });
        throw new Failure(error instanceof Failure ? error.code : 'send_error', unknown);
      }

      this.emit({ ...details, code: 'send_confirmed', durationMs: elapsed(started), receipt: platformId });
      // Only confirmed text enters future chat context; a failed draft never does.
      try {
        this.store.saveReceipt?.(turn.id, part, metadata);
        this.store.confirmSend(turn, part, platformId, content, [{ role: 'assistant', content }], [platformId]);
        receipts.push({ part: part + 1, id: platformId });
      } catch { throw new Failure('send_persistence_failed', true); }
    }
    return { sent: parts.length, remaining: maxParts - offset - parts.length, receipts };
  }
}
