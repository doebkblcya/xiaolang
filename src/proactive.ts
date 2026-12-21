import { randomUUID } from 'node:crypto';
import type { Log, Message, Observation } from './contracts.js';
import { messageLog } from './contracts.js';
import { check, code, Failure } from './errors.js';
import type { ProactiveSettings } from './trigger-config.js';

type Dispatch = (message: Message, reason: string, observation: Observation) => void;
interface Group {
  pending: { message: Message; arrived: number }[];
  activeUntil: number;
  busy: number;
  sent: number[];
  timer?: NodeJS.Timeout;
  dispatch?: Dispatch;
}

/** Only batch observations. The same agent that can speak decides whether to participate. */
export class ProactiveTrigger {
  private groups = new Map<string, Group>();
  private waiters = new Set<() => void>();
  constructor(private settings: ProactiveSettings, private report: (entry: Log) => void) {}
  private notify() { for (const wake of this.waiters) wake(); this.waiters.clear(); }
  private group(message: Message): Group | undefined {
    if (!message.group || !this.settings.enabled || this.settings.excludedGroupIds.includes(message.group)) return;
    let group = this.groups.get(message.session);
    if (!group) {
      const now = Date.now();
      for (const [key, old] of this.groups) {
        if (!old.busy && !old.pending.length && old.activeUntil <= now && (old.sent.at(-1) ?? 0) < now - 60000) this.groups.delete(key);
      }
      group = { pending: [], activeUntil: 0, busy: 0, sent: [] };
      this.groups.set(message.session, group);
    }
    return group;
  }
  observe(message: Message, dispatch: Dispatch) {
    const group = this.group(message);
    if (!group) {
      this.report({ ...messageLog(message), code: 'message_ignored', stage: 'trigger', reason: 'no_trigger' });
      return;
    }
    group.pending.push({ message, arrived: Date.now() });
    group.dispatch = dispatch;
    this.report({ ...messageLog(message), code: 'proactive_observing', stage: 'trigger', reason: '等待会话观察窗口' });
    this.schedule(group);
  }
  queued(message: Message, reason: string) {
    const group = this.group(message);
    if (!group) return;
    group.busy++;
    clearTimeout(group.timer);
    group.timer = undefined;
    if (reason !== 'proactive') group.activeUntil = Date.now() + this.settings.activeSeconds * 1000;
    this.notify();
  }
  settled(message: Message) {
    const group = this.groups.get(message.session);
    if (!group) return;
    group.busy = Math.max(0, group.busy - 1);
    this.schedule(group);
    this.notify();
  }
  private schedule(group: Group) {
    if (group.busy || !group.pending.length) return;
    const delay = group.activeUntil > Date.now() || group.pending.length >= this.settings.idleMessages
      ? 0 : Math.max(0, group.pending[0]!.arrived + this.settings.idleSeconds * 1000 - Date.now());
    if (group.timer && (delay || group.pending.length > this.settings.idleMessages)) return;
    clearTimeout(group.timer);
    group.timer = setTimeout(() => {
      group.timer = undefined;
      const batch = group.pending.splice(0, this.settings.idleMessages);
      const last = batch.at(-1)!.message;
      try {
        group.dispatch!(last, 'proactive', { id: randomUUID(), inputs: batch.map(({ message }) => message.seq) });
      } catch (error) {
        this.report({ ...messageLog(last), code: 'observation_failed', stage: 'trigger', errorCode: code(error), level: 'error' });
      } finally {
        this.schedule(group);
        this.notify();
      }
    }, delay);
  }
  beforeReply(message: Message, signal: AbortSignal) {
    check(signal);
    const group = this.groups.get(message.session);
    if (!group) throw new Failure('cancelled');
    group.sent = group.sent.filter(time => time > Date.now() - 60000);
    if (group.sent.length >= this.settings.maxRepliesPerMinute) throw new Failure('proactive_limited');
  }
  delivered(message: Message) { this.groups.get(message.session)?.sent.push(Date.now()); }
  async idle() {
    while ([...this.groups.values()].some(group => group.timer)) await new Promise<void>(resolve => this.waiters.add(resolve));
  }
  async clear() {
    for (const group of this.groups.values()) clearTimeout(group.timer);
    this.groups.clear();
    this.notify();
  }
}
