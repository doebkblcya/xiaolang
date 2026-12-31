import type { Context } from 'cordis';
import type { UsageMeter } from './usage.js';

export type ThinkingLevel = 'off' | 'low' | 'high' | 'max';
export type Fields = Record<string, unknown>;
export type Segment =
  | { type: 'text'; text: string }
  | { type: 'mention'; userId: string; name?: string; all?: boolean; self?: boolean }
  | { type: 'reply'; messageId: string; sender?: string; name?: string; segments?: Segment[]; seq?: number; unavailable?: boolean }
  | { type: 'bundle'; kind: 'forward' | 'parallel'; items: { sender?: string; name?: string; segments: Segment[] }[] }
  | { type: 'card'; kind: string; title?: string; description?: string; url?: string; source?: string }
  | { type: 'attachment'; kind: 'voice' | 'video' | 'file'; url?: string; mime?: string; filename?: string; size?: number; transcript?: string }
  | { type: 'image'; url: string; mime?: string; filename?: string; width?: number; height?: number; size?: number }
  | { type: 'unsupported'; kind: string };
export interface MessageMetadata {
  index?: string; sequence?: number; eventType?: string; type?: number; source?: string;
  author?: { role?: string; unifiedId?: string; bot?: boolean };
}
export interface IncomingMessage {
  account: string;
  id: string;
  sender: string;
  name: string;
  group?: string;
  time: number;
  segments: Segment[];
  metadata?: MessageMetadata;
}
export interface Message extends IncomingMessage {
  key: string;
  platform: string;
  session: string;
  text: string;
  seq: number;
}
export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
export interface ModelMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  reasoning_content?: string;
  images?: { url: string }[];
  /** Response only: top alternatives for the first generated token when `ModelOptions.logprobs` was requested. */
  logprobs?: { token: string; logprob: number }[];
}
export interface ToolSchema {
  type: 'function';
  function: { name: string; description: string; parameters: Fields };
}
/** Original image bytes are transient input, never part of the persisted tool result. */
export class VisualToolResult {
  constructor(public result: Fields, public readonly images: { url: string }[]) {}
  toJSON(): Fields { return this.result; }
}
export interface Model {
  balance?(): Promise<ModelBalance>;
  stream?(messages: ModelMessage[], tools: ToolSchema[], signal: AbortSignal, write: (delta: string) => Promise<void>, options?: ModelOptions): Promise<ModelMessage>;
  complete(messages: ModelMessage[], tools: ToolSchema[], signal: AbortSignal, options?: ModelOptions): Promise<ModelMessage>;
}
export interface ModelBalance {
  state: 'ready' | 'unsupported' | 'unavailable'; updated?: number; available?: boolean;
  balances?: { currency: 'CNY' | 'USD'; total: string; granted: string; toppedUp: string }[];
}
export interface ModelOptions {
  thinking?: boolean; reasoningEffort?: 'low' | 'high' | 'max'; maxOutputTokens?: number; timeoutMs?: number; retries?: number; temperature?: number; stop?: string[];
  /** Non-streaming only: return this many (1–20) alternatives for the first output token. Keep the default temperature; 0 collapses them. */
  logprobs?: number;
  /** `none` keeps the tool schemas but forbids calling them, so the model must answer with what it has.
   * `required` forces a call and, on DeepSeek, needs thinking off. */
  toolChoice?: 'none' | 'required';
}
export interface Adapter {
  platform: string;
  account: string;
  capabilities: { groupMessages: 'all' | 'mentions'; maxTextChars: number; maxReplyParts?: number };
  start(receive: (message: IncomingMessage) => void): Promise<void> | void;
  stop(): Promise<void> | void;
  connectionStatus?(): string;
  groupName?(group: string): Promise<string | undefined>;
  conversationStatus?(target: PushTarget): Promise<Record<string, unknown>>;
  replyLimits?(message: Message): { parts: number; ageMs: number };
  reply(message: Message, text: string, part: number, signal: AbortSignal): Promise<SendReceipt>;
  push?(target: PushTarget, text: string, sequence: number, signal: AbortSignal): Promise<SendReceipt>;
}
export interface SendReceipt { id: string; reference?: string; timestamp?: string; remaining?: number }
export interface PushTarget { platform: string; account: string; scope: 'private' | 'group'; recipient: string }
export type TurnState = 'queued' | 'running' | 'sending' | 'completed' | 'failed' | 'cancelled' | 'unknown' | 'expired';
export interface Observation { id: string; inputs: number[] }
/** Stored by old versions. Only used when displaying historical turns. */
export interface ReplyPlan { id: string; through: number; replies: { seq: number; reason: string }[] }
export interface Turn { id: string; message: Message; reason: string; observation?: Observation; through?: number; previousPages?: string[] }
export interface SendRecord { part: number; text: string; state: 'pending' | 'sending' | 'sent' | 'failed' | 'unknown'; platformId?: string }
export interface HistoryFilter { direction?: 'in' | 'out'; fromTime?: number; toTime?: number }
export interface Store {
  sourceAllowed(seq: number): boolean;
  pushDelivered?(source: number, execution: string, text: string, receipt: string, time: number, reference?: string): void;
  saveReceipt?(turn: string, part: number, receipt: SendReceipt): void;
  records(query: { after?: number; newest?: boolean; before?: number; fence?: number; session?: string; limit: number; incoming?: boolean }): ChatRecord[];
  record(seq: number): ChatRecord | undefined;
  admit(message: Message): Message | undefined;
  history(message: Message, limit: number): ModelMessage[];
  createTurn(message: Message, reason: string, observation?: Observation): Turn;
  state(id: string, state: TurnState, code?: string): void;
  draft(id: string, text: string, protocol: ModelMessage[]): void;
  prepareSend(id: string, parts: string[], offset?: number): void;
  startRun(turns: Turn[], through: number, personaRevision?: string): void;
  finishRun(id: string, state: TurnState): void;

  sendState(id: string, part: number, state: SendRecord['state'], platformId?: string): void;
  delivered(turn: Turn, text: string, protocol: ModelMessage[], platformIds: string[]): void;
  confirmSend(turn: Turn, part: number, platformId: string, text: string, protocol: ModelMessage[], platformIds: string[]): void;
  toolStart(turn: string, call: ToolCall): void;
  toolEnd(turn: string, call: string, state: string, result: string): void;
  prepareFeedback(turn: string, text: string): boolean;
  /** Sessions with stored messages, most recently active first. */
  sessions?(): { session: string; last: number }[];
  /** Seqs of a session's stored messages with from <= seq <= through, ascending. */
  sessionSeqs?(session: string, from: number, through: number): number[];
  /** Newest seqs of one session before `before` whose text contains every term (and, given a sender, that they sent). */
  searchText?(session: string, terms: string[], before: number, limit: number, sender?: string, filter?: HistoryFilter): number[];
  /** The seq of a session's `count`-th newest message, or of its oldest when it has fewer. */
  rangeStart?(session: string, count: number): number | undefined;
}
export interface ChatRecord {
  seq: number; session: string; direction: 'in' | 'out'; message: Message; text: string;
  /** Confirmed outbound metadata. Older rows may have no send timestamp. */
  sentAt?: number; reminder?: boolean;
  /** For replies: the trigger reason of the turn that sent it ('proactive' for autonomous ones). */
  reason?: string;
}
export interface Reminders {
  detail?(id: string): Record<string, unknown>;
  start(): void;
  stop(): Promise<void>;
  idle(): Promise<void>;
  list(message?: Message, includeFinished?: boolean): Record<string, unknown>;
  create(input: unknown, message: Message): Record<string, unknown>;
  cancel(id: unknown, message?: Message): Record<string, unknown>;
}
export interface Persona {
  prompt(message: Message): string;
  snapshot?(): { instructions: string; revision: string };
  documents(): { anchor: string; replyStyle: string; revision: string; preview: string };
  save(input: unknown): ReturnType<Persona['documents']>;
}
export interface PreparedMemory {
  timings?: { historyMs: number; timelineMs: number; imagesMs: number };
  /** Raw messages after the summary watermark, oldest first; `historySeqs` holds each message's seq. */
  history: ModelMessage[]; historySeqs?: number[];
  /** Current and historical records in session order. Absent on older providers. */
  timeline?: { seq: number; message: ModelMessage }[];
  /** Summary segments up to the watermark, oldest first. A failed segment carries a placeholder line instead of a summary. */
  segments?: { id: string; from: number; through: number; text: string }[];
  /** Recall candidates, best first. The turn's context plan decides how many fit. */
  recall?: { id: string; text: string }[];
  context: string; images: { url: string }[]; imageIds?: string[];
  parts?: { instructions: string; current: string };
}
export interface SegmentView {
  id: string; level: number; from: number; through: number; fromTime: number; throughTime: number; tokens: number;
  state: 'ready' | 'failed'; active: boolean; parent: string | null; body: string; error: string | null; attempts: number; retryAt: number | null; updated: number;
}
export interface Memory {
  summary?(session: string): { enabled: boolean; origin: number | null; watermark: number; pending: number; working: boolean;
    segments: SegmentView[]; retries: { job: string; attempts: number; retryAt: number; error: string }[] };
  segment?(id: string): (SegmentView & { children: SegmentView[] }) | undefined;
  /** Records what the turn's context plan actually used, for the panel and later evaluation. */
  planned?(turn: string, plan: { sections: Record<string, { keys: string[]; tokens: number; offered: number; dropped: number }>; used: number; budget: number }): void;
  imageDetails?(message: Pick<Message, 'seq' | 'segments'>): ImageDescription[];
  sourceAllowed?(seq: number): boolean;
  imageContext?(message: Message): string;
  prepare(turn: Turn, signal: AbortSignal): Promise<PreparedMemory | undefined>;
  status(): Record<string, unknown>;
  list(query: string, kind?: string, before?: number): Record<string, unknown>;
  detail(id: string, beforeVersion?: number): unknown;
  mutate(input: unknown): Promise<unknown>;
  recalled(turn: string): unknown;
  maintain(action: string): Promise<unknown>;
}
export interface Scheduler {
  enqueue(key: string, run: (signal: AbortSignal) => Promise<void>): Promise<void>;
}
export interface Trigger {
  match(message: Message): string | undefined;
  observe?(message: Message, dispatch: (message: Message, reason: string, observation?: Observation) => void): void;
  queued?(message: Message, reason: string): void;
  settled?(message: Message, replied: boolean): void;
  beforeReply?(message: Message, signal: AbortSignal): void | Promise<void>;
  /** An autonomous reply to this message was delivered; only delivered replies count against the send quota. */
  delivered?(message: Message): void;
  idle?(): Promise<void>;
  clear?(): Promise<void>;
}
export interface Intake { receive(event: unknown): void; status?(): { lastMessage?: string } }
export interface ToolContext { message: Message; signal: AbortSignal; through?: number }
export interface ToolSourceStatus {
  state: 'ready' | 'disabled' | 'connecting' | 'error' | 'empty';
  label: string;
  items?: { name: string; detail?: string; state?: string; errorCode?: string }[];
}
export interface ToolSource {
  id: string; plugin: string; title: string;
  status?: () => ToolSourceStatus | Promise<ToolSourceStatus>;
}
export interface ToolSourceView { id: string; plugin: string; title: string; status?: ToolSourceStatus }
export interface Tool {
  name: string;
  title?: string;
  summary?: string;
  owner?: string;
  description: string;
  parameters: Fields;
  effect?: 'read' | 'write';
  access?: 'everyone' | 'admin';
  source?: string;
  timeoutMs?: number;
  validation?: { mode: 'strict' | 'compatible'; maxCatalogTools?: number; maxSchemaChars?: number };
  execute(args: Fields, context: ToolContext): Promise<unknown>;
}
export interface Tools {
  register(tool: Tool): () => void;
  registerSource?(source: ToolSource): () => void;
  sources?(): Promise<ToolSourceView[]>;
  schemas(message?: Message): ToolSchema[];
  list(): { name: string; title?: string; summary?: string; owner?: string; description: string; source: string; access: 'everyone' | 'admin'; effect: 'read' | 'write' }[];
  timeout(name: string): number | undefined;
  execute(call: ToolCall, message: Message, signal: AbortSignal, through?: number): Promise<unknown>;
}
export interface Output {
  reply(turn: Turn, messages: string[], offset: number, signal: AbortSignal, reserveFinal?: boolean): Promise<{ sent: number; remaining: number; receipts: { part: number; id: string }[] }>;
  feedback?(turn: Turn, text: string, signal: AbortSignal): Promise<boolean>;
}
export interface FaultFeedback { notify(turn: Turn, failure: string, signal: AbortSignal): Promise<void> }
export interface Chat { idle(): Promise<void>; stop(): Promise<void> }
export interface Log {
  label?: string; fields?: { label: string; value: string | number }[];
  code: string; time?: string; level?: 'info' | 'warn' | 'error';
  turn?: string; stage?: string; plugin?: string; dependencies?: string[];
  messageId?: string; taskId?: string; scope?: 'private' | 'group'; sender?: string; group?: string;
  preview?: string; reason?: string; model?: string; step?: number; tool?: string;
  part?: number; parts?: number; toolCalls?: number; durationMs?: number; waitMs?: number;
  state?: string; errorCode?: string; receipt?: string;
  usageId?: number; purpose?: string; provider?: string; attempt?: number;
  imageCount?: number;
  batchId?: string; targetSeq?: number; contextThrough?: number;
  inputTokens?: number; outputTokens?: number; totalTokens?: number; cachedTokens?: number; reasoningTokens?: number;
}
export interface TurnView {
  id: string; seq: number; state: string; reason: string; errorCode: string | null;
  received: number; updated: number; scope: 'private' | 'group'; sender: string; group?: string;
  input: string; reply: string; inputTruncated: boolean; replyTruncated: boolean;
  plan?: ReplyPlan;
}
export interface TurnDetail extends TurnView {
  run?: { id: string; personaRevision?: string; through: number; inputs: number[]; state: string; started: number; ended: number | null };
  sends: { part: number; kind?: 'reply' | 'feedback'; text: string; state: string; receipt: string | null }[];
  tools: { name: string; state: string }[];
}
export interface ConversationView {
  id: string; scope: 'group' | 'private'; recipient: string; name: string; alias: string; version: number;
  platform: string; account: string; lastSeq: number; preview: string; messages: number;
}
export interface TimelineItem {
  key?: string;
  seq: number; direction: 'in' | 'out'; time: number; sender: string; name: string;
  text: string; segments: Segment[]; kind: 'message' | 'reply' | 'reminder'; parts?: string[];
  turn?: { id: string; state: string; reason: string }; feedback?: { text: string; state: string };
  images?: ImageDescription[];
}
export interface ImageDescription {
  imageId: string; state: 'ready' | 'pending' | 'failed' | 'disabled' | 'unavailable';
  description?: string; errorCode?: string; retryAt?: number | null;
}
export interface HistoryReader {
  exportText(id: string, from: number, until: number): { text: string; count: number };
  message(id: string, seq: number): { message: Message; turn?: TimelineItem['turn'] };
  deleteData(input: unknown): Promise<unknown>;
  cacheConversationName(id: string, name: string): void;
  conversations(query?: string, scope?: string, before?: number): Promise<{ items: ConversationView[]; next: number | null }>;
  timeline(id: string, before?: number): Promise<{ conversation: ConversationView; items: TimelineItem[]; next: number | null }>;
  renameConversation(id: string, alias: string, version: number): ConversationView;

  counts(): Record<string, number>;
  recent(limit: number, before?: number, failures?: boolean): { items: TurnView[]; next: number | null };
  detail(id: string): TurnDetail | undefined;
}
export interface LogItem { seq: number; entry: Log }
export interface PluginInfo { id: string; title: string; module: string; kind: 'builtin' | 'external'; state: string; dependencies: string[]; provides: string[]; missingDependencies?: string[]; impact?: string; panel?: import('./panel.js').PluginPanel }
export interface Runtime {
  status(): { started: number; uptimeMs: number; state: string; plugins: PluginInfo[] };
}

export interface Configuration {
  view(): Promise<Record<string, unknown>>;
  save(section: 'model' | 'qq' | 'trigger', input: unknown): Promise<Record<string, unknown>>;
  apply(revision: string): Promise<void>;
  registerPlugin(id: string, schema: Fields): void;
  plugin(id: string): Promise<Record<string, unknown>>;
  savePlugin(id: string, input: unknown): Promise<Record<string, unknown>>;
}

declare module 'cordis' {
  interface Context {
    xiaolangHost: { config: import('./config.js').Config; options: import('./app.js').AppOptions; cleanups: Map<string, import('./data-cleanup.js').DataCleanup>; panels: Map<string, import('./panel.js').PanelRegistration>; pluginDependencies: Map<string, string[]> };
    store: Store;
    scheduler: Scheduler;
    trigger: Trigger;
    intake: Intake;
    model: Model;
    adapter: Adapter;
    tools: Tools;
    output: Output;
    chat: Chat;
    processLogs: import('./log-journal.js').LogJournal;
    logOutput: { write(entry: Log): void };
    historyReader: HistoryReader;
    xiaolangRuntime: Runtime;
    configuration: Configuration;
    faultFeedback: FaultFeedback;
    conversation: import('./conversation.js').Conversation;
    memory: Memory;
    persona: Persona;
    mcp: { status(): unknown[] };
    skills: { status(): unknown[] };
    reminders: Reminders;
    usage: UsageMeter;
  }
  interface Events {
    'xiaolang/start'(): void | Promise<void>;
    'xiaolang/before-delete'(input: unknown): void | Promise<void>;
    'xiaolang/data-deleted'(): void;
    'xiaolang/message'(message: Message): void;
    'xiaolang/observed'(message: Message): void | Promise<void>;
    'xiaolang/log'(entry: Log): void;
    'xiaolang/logged'(entry: Log): void;
  }
}

export function emitLog(ctx: Context, entry: Log): void {
  // Observability must never change the outcome of message processing.
  try { ctx.emit('xiaolang/log', { ...entry, time: new Date().toISOString() }); } catch { /* isolated observer */ }
}
export function log(ctx: Context, code: string, turn?: string, stage?: string, details: Partial<Log> = {}): void {
  emitLog(ctx, { ...details, code, turn, stage });
}
export function messageLog(message: Message): Partial<Log> {
  return { messageId: message.key, scope: message.group ? 'group' : 'private', sender: message.name, group: message.group };
}
export function elapsed(start: number): number {
  return Math.max(0, Math.round(performance.now() - start));
}
export function object(value: unknown): Fields | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;
}
export function id(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0 && value.length <= 512) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return undefined;
}
