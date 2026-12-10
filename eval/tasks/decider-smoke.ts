import type { ChatRecord } from '../../src/contracts.js';
import { LogprobDecider } from '../../src/decision.js';
import type { DecisionQuestion } from '../../src/decision.js';
import type { EvalContext } from '../context.js';

/**
 * Wiring check for the logprob decision model on real group history: for a handful of recent group messages, ask whether
 * the message addresses Xiaolang and whether a reply would be welcome. Compares against how the message was actually
 * handled (direct trigger, proactive reply, or nothing). Not a quality evaluation; costs well under ¥0.05.
 */
export const questions: DecisionQuestion[] = [
  { id: 'addressed', text: '最后一条消息是在对小狼说话，或在等小狼回应吗？', options: ['是', '否'] },
  { id: 'welcome', text: '如果小狼现在针对最后一条消息接一句，群友多半会自然接受吗？', options: ['是', '否'] },
];

export function line(record: ChatRecord): string {
  return record.direction === 'out' ? `[小狼] ${record.text}` : record.text;
}

export async function deciderSmoke(context: EvalContext, args: string[]) {
  const sampleIndex = args.indexOf('--samples');
  const samples = sampleIndex >= 0 ? Number(args[sampleIndex + 1]) : 12;
  const group = context.sessions().find(item => item.session.includes('"group"'));
  if (!group) throw new Error('快照中没有群聊');
  const records = context.records(group.session);
  const handled = new Map(context.db.prepare('SELECT message_key, reason FROM turns').all().map(row => [String(row.message_key), String(row.reason)]));
  const decider = new LogprobDecider(context.deepseek, { name: 'deepseek-flash-logprob' });
  const candidates = records.map((record, index) => ({ record, index })).filter(({ record, index }) => record.direction === 'in' && index >= 15).slice(-samples);
  const results = [];
  for (const { record, index } of candidates) {
    const state = `群聊记录（小狼是群里的猫娘机器人；[小狼] 开头的是她说的话）：\n${records.slice(index - 15, index + 1).map(line).join('\n')}`;
    const answers = await decider.decide(state, questions, AbortSignal.timeout(60000));
    const result = { seq: record.seq, preview: record.message.segments.map(segment => segment.type === 'text' ? segment.text : `[${segment.type}]`).join('').slice(0, 40),
      handled: handled.get(record.message.key) ?? '无', addressed: +answers[0]!.raw[0]!.toFixed(3), welcome: +answers[1]!.raw[0]!.toFixed(3),
      mass: +Math.min(...answers.map(answer => answer.mass)).toFixed(3) };
    results.push(result);
    console.info(`${String(result.seq).padStart(5)}  对小狼=${result.addressed.toFixed(2)}  受欢迎=${result.welcome.toFixed(2)}  质量=${result.mass.toFixed(2)}  实际=${result.handled.padEnd(9)} ${result.preview}`);
  }
  return { decider: decider.name, session: 'largest-group', results };
}
