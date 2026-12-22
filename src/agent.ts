import type { ModelMessage, ToolCall, ToolSchema } from './contracts.js';
import { abortable, check, Failure } from './errors.js';

/** Run-local capabilities. No transport, storage or QQ decisions in the model loop. */
export interface AgentRun {
  messages: ModelMessage[];
  tools: ToolSchema[];
  terminal: ReadonlySet<string>;
  signal: AbortSignal;
  steps: number;
  /** `force` marks a step that must act: the last one, or the one after a plain-text response. */
  complete(messages: ModelMessage[], tools: ToolSchema[], step: number, force: boolean): Promise<ModelMessage>;
  execute(call: ToolCall, lastCall: boolean, lastStep: boolean): Promise<{ content: string; done?: boolean }>;
}

export async function runAgent(run: AgentRun): Promise<void> {
  const seen = new Set<string>();
  let idle = false;
  for (let step = 1; step <= run.steps; step++) {
    check(run.signal);
    const last = step === run.steps;
    const available = last ? run.tools.filter(tool => run.terminal.has(tool.function.name)) : run.tools;
    if (last) run.messages.push({ role: 'user', content: '本轮最后一步。请使用可用的结束工具完成任务。' });
    const response: ModelMessage = await abortable(run.complete(structuredClone(run.messages), available, step, last || idle), run.signal);
    check(run.signal);
    if (response.role !== 'assistant') throw new Failure('model_invalid_response');
    const calls = response.tool_calls ?? [];
    idle = !calls.length;
    if (idle) {
      // Never publish a draft as a fallback. The model sees it again and decides whether to send it.
      const { tool_calls: _calls, ...draft } = response;
      run.messages.push(draft);
      run.messages.push({ role: 'user', content: '刚才没有调用工具，也没有发出消息。请通过工具执行行动或结束本轮。' });
      continue;
    }
    if (calls.length > 8) throw new Failure('too_many_tool_calls');
    for (const call of calls) {
      if (!call.id || seen.has(call.id)) throw new Failure('duplicate_tool_call');
      seen.add(call.id);
    }
    run.messages.push(response);
    for (const [index, call] of calls.entries()) {
      check(run.signal);
      const result = await run.execute(call, index === calls.length - 1, last);
      if (result.done) return;
      run.messages.push({ role: 'tool', tool_call_id: call.id, content: result.content });
    }
  }
  throw new Failure('step_budget');
}
