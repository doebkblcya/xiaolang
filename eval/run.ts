import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { code } from '../src/errors.js';
import { evalRoot, openEval } from './context.js';
import type { EvalContext } from './context.js';
import { deciderSmoke } from './tasks/decider-smoke.js';
import { segments } from './tasks/segments.js';
import { expression } from './tasks/expression.js';
import { memoryImport, memoryLabels, memoryRecall } from './tasks/memory.js';
import { proactiveCrosscheck, proactiveDecider, proactiveImport, proactiveLabels, proactiveReview } from './tasks/proactive.js';

/**
 * Offline evaluation entry point: `npm run eval -- <task> [--max-cny 0.5]`.
 * Every task runs against a private copy of the production snapshot and is charged to data/eval/ledger.json.
 * Reports go to data/eval/reports/<task>-<time>.json and never into the repository.
 */
const tasks: Record<string, (context: EvalContext, args: string[]) => Promise<unknown>> = {
  'decider-smoke': deciderSmoke,
  segments,
  'proactive-labels': proactiveLabels,
  'proactive-crosscheck': proactiveCrosscheck,
  'proactive-review': proactiveReview,
  'proactive-import': proactiveImport,
  'proactive-decider': proactiveDecider,
  'memory-labels': memoryLabels,
  'memory-import': memoryImport,
  'memory-recall': memoryRecall,
  expression,
};

async function main(): Promise<void> {
  const [task, ...rest] = process.argv.slice(2);
  const capIndex = rest.indexOf('--max-cny');
  const runCap = capIndex >= 0 ? Number(rest[capIndex + 1]) : undefined;
  if (runCap !== undefined && !(runCap > 0)) throw new Error('--max-cny 需要正数');
  if (!task || (task !== 'status' && !tasks[task])) {
    console.error(`用法：npm run eval -- <${['status', ...Object.keys(tasks)].join('|')}> [--max-cny 金额]`);
    process.exitCode = 2; return;
  }
  const context = openEval(task, runCap);
  const before = context.ledger.status;
  console.info(`评估预算：已用 ¥${before.spentCny.toFixed(4)} / 上限 ¥${before.capCny}，剩余 ¥${before.remainingCny.toFixed(4)}${runCap ? `；本次上限 ¥${runCap}` : ''}`);
  if (task === 'status') return;
  try {
    const result = await tasks[task]!(context, rest);
    const reports = join(evalRoot, 'reports');
    mkdirSync(reports, { recursive: true, mode: 0o700 });
    const path = join(reports, `${task}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    writeFileSync(path, JSON.stringify({ task, ledger: context.ledger.status, result }, null, 2), { mode: 0o600 });
    console.info(`报告：${path}`);
  } finally {
    const after = context.ledger.status;
    console.info(`本次花费 ¥${after.run.spentCny.toFixed(4)}（${after.run.calls} 次调用）；累计 ¥${after.spentCny.toFixed(4)} / ¥${after.capCny}`);
  }
}

main().catch(error => { console.error(`评估失败：${code(error)}`, error instanceof Error && code(error) === 'internal_error' ? error : ''); process.exitCode = 1; });
