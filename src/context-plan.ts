import { Failure } from './errors.js';

/**
 * One token budget for a whole turn. Each section offers items in preference order (most wanted first) with their measured
 * token cost; sections are filled by ascending priority. Required sections must fit entirely or the turn fails with
 * `input_too_long`; optional sections take what fits within their own cap and the remaining budget.
 *
 * Items are measured individually, so the plan keeps `reserve` tokens free for message framing that only appears once
 * everything is assembled. Callers still check the assembled request against the real budget.
 */
export interface PlanItem { key: string; tokens: number }
export interface PlanSection {
  id: string;
  priority: number;
  items: PlanItem[];
  required?: boolean;
  /** Upper bound for this section; omitted means it may use whatever is left. */
  max?: number;
  /**
   * `prefix`: stop at the first item that does not fit, so a contiguous run stays contiguous (history, summary layers).
   * `best`: skip an item that does not fit and keep trying smaller ones (independent references such as memories).
   */
  fill?: 'prefix' | 'best';
  /** Take items only if that earlier section took all of its own, e.g. older history continuing the newest history. */
  continues?: string;
}
export interface ContextPlan {
  budget: number;
  used: number;
  sections: Record<string, { keys: string[]; tokens: number; offered: number; dropped: number }>;
}

export function planContext(budget: number, sections: PlanSection[], reserve = 0): ContextPlan {
  if (!(budget > 0) || reserve < 0) throw new Failure('invalid_context_plan');
  const ids = new Set<string>();
  for (const section of sections) {
    if (ids.has(section.id)) throw new Failure('invalid_context_plan');
    ids.add(section.id);
    for (const item of section.items) if (!(item.tokens >= 0) || !Number.isFinite(item.tokens)) throw new Failure('invalid_context_plan');
  }
  const plan: ContextPlan = { budget, used: reserve, sections: {} };
  const ordered = [...sections].sort((a, b) => a.priority - b.priority || Number(!!b.required) - Number(!!a.required));
  for (const section of ordered) {
    const offered = section.items.reduce((sum, item) => sum + item.tokens, 0);
    if (section.required) {
      if (plan.used + offered > budget || (section.max !== undefined && offered > section.max)) throw new Failure('input_too_long');
      plan.used += offered;
      plan.sections[section.id] = { keys: section.items.map(item => item.key), tokens: offered, offered: section.items.length, dropped: 0 };
      continue;
    }
    const before = section.continues === undefined ? undefined : plan.sections[section.continues];
    const cap = before && before.dropped ? 0 : Math.min(budget - plan.used, section.max ?? Number.POSITIVE_INFINITY);
    const keys: string[] = [];
    let tokens = 0;
    for (const item of section.items) {
      if (tokens + item.tokens > cap) {
        if ((section.fill ?? 'prefix') === 'prefix') break;
        continue;
      }
      keys.push(item.key); tokens += item.tokens;
    }
    plan.used += tokens;
    plan.sections[section.id] = { keys, tokens, offered: section.items.length, dropped: section.items.length - keys.length };
  }
  return plan;
}
