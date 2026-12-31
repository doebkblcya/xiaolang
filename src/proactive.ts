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
  due?: number;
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
  settled(message: Message, replied = false) {
    const group = this.groups.get(message.session);
    if (!group) return;
    group.busy = Math.max(0, group.busy - 1);
    if (replied && this.settings.adaptive !== false) group.activeUntil = Date.now() + this.settings.activeSeconds * 1000;
    this.schedule(group);
    this.notify();
  }
  private window(group: Group) {
    const pending = group.pending, first = pending[0]!, last = pending.at(-1)!;
    const adaptive = this.settings.adaptive !== false;
    const active = (adaptive ? first.arrived : Date.now()) < group.activeUntil;
    const limit = first.arrived + this.settings.idleSeconds * 1000;
    if (pending.length >= this.settings.idleMessages) return { due: first.arrived, reason: 'count' };
    if (!adaptive) {
      return { due: active ? first.arrived : limit, reason: active ? 'active' : 'fixed' };
    }

    // Resolve the batch by its quiet period, bounded by its original arrival.
    // Images allow another beat for captions. A third rapid message signals a burst.
    const image = last.message.segments.some(segment => segment.type === 'image');
    const burst = pending.length >= 3 && last.arrived - pending.at(-3)!.arrived <= 4000;
    const quiet = active ? (image ? 2500 : 1500) : (burst && !image ? 4000 : 8000);
    const deadline = Math.min(limit, first.arrived + (active ? 4000 : 12000));
    if (last.arrived + quiet >= deadline) return { due: deadline, reason: 'deadline' };
    return { due: last.arrived + quiet, reason: active ? 'active' : image ? 'image' : burst ? 'burst' : 'quiet' };
  }
  private schedule(group: Group) {
    if (group.busy || !group.pending.length) return;
    const now = Date.now();
    const { due, reason } = this.window(group);
    // A timer already due may be waiting for the event loop. Never push it back.
    if (group.timer && group.due !== undefined && (group.due === due || group.due <= now)) return;
    clearTimeout(group.timer);
    group.due = due;
    group.timer = setTimeout(() => {
      group.timer = undefined;
      const batch = group.pending.splice(0, this.settings.idleMessages);
      const last = batch.at(-1)!.message;
      try {
        const id = randomUUID(), fired = Date.now();
        this.report({ ...messageLog(last), code: 'proactive_batch', label: '旁听合批完成', stage: 'trigger', batchId: id, reason,
          waitMs: fired - batch[0]!.arrived, fields: [
            { label: 'messages', value: batch.length }, { label: 'lastWaitMs', value: fired - batch.at(-1)!.arrived },
          ] });
        group.dispatch!(last, 'proactive', { id, inputs: batch.map(({ message }) => message.seq) });
      } catch (error) {
        this.report({ ...messageLog(last), code: 'observation_failed', stage: 'trigger', errorCode: code(error), level: 'error' });
      } finally {
        this.schedule(group);
        this.notify();
      }
    }, Math.max(0, due - now));
  }
  beforeReply(message: Message, signal: AbortSignal) {
    check(signal);
    const group = this.groups.get(message.session);
    if (!group) throw new Failure('cancelled');
    group.sent = group.sent.filter(time => time > Date.now() - 60000);
    if (group.sent.length >= this.settings.maxRepliesPerMinute) throw new Failure('proactive_limited');
  }
  delivered(message: Message) {
    const group = this.groups.get(message.session);
    if (!group) return;
    const now = Date.now();
    group.sent.push(now);
    if (this.settings.adaptive !== false) group.activeUntil = now + this.settings.activeSeconds * 1000;
  }
  async idle() {
    while ([...this.groups.values()].some(group => group.timer)) await new Promise<void>(resolve => this.waiters.add(resolve));
  }
  async clear() {
    for (const group of this.groups.values()) clearTimeout(group.timer);
    this.groups.clear();
    this.notify();
  }
}
