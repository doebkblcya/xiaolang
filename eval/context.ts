import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { object } from '../src/contracts.js';
import type { ChatRecord } from '../src/contracts.js';
import { Failure } from '../src/errors.js';
import { DeepSeekModel } from '../src/model.js';
import { SqliteStore } from '../src/store.js';
import { EvalLedger, budgetedFetch } from './budget.js';

/**
 * Everything an evaluation needs: a private working copy of the production snapshot, the deployment's credentials,
 * and models whose every request is charged against the eval ledger. The snapshot itself is never opened for writing;
 * each run copies it so the real store classes (which migrate and write) can replay pipelines against it.
 */
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
/** `MM-DD HH:mm` in Beijing time, for labelling prompts. */
export const shortTime = (time: number) => clock.format(time).replace(/\//g, '-');

export const evalRoot = resolve(process.env.XIAOLANG_EVAL_DIR ?? 'data/eval');
export const snapshotRoot = join(evalRoot, 'snapshot');

function readEnv(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  return Object.fromEntries(readFileSync(path, 'utf8').split('\n').filter(line => /^[A-Z0-9_]+=/.test(line))
    .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim()]));
}

export interface EvalContext {
  /** Path of this run's working copy of the snapshot. */
  database: string;
  db: DatabaseSync;
  store: SqliteStore;
  ledger: EvalLedger;
  fetch: typeof fetch;
  deepseek: DeepSeekModel;
  /** Another DeepSeek model on the same key and budget, e.g. a stronger one for pre-labelling. */
  deepseekModel(settings: Partial<ConstructorParameters<typeof DeepSeekModel>[0]> & { name: string }): DeepSeekModel;
  /** Persona text of the snapshot's deployment: base persona plus the character anchor and reply style. */
  persona: string;
  bailian: { key: string; baseUrl: string };
  /** Records in seq order as the chat pipeline sees them (replies resolved to their source message). */
  records(session: string, options?: { after?: number; before?: number }): ChatRecord[];
  sessions(): { session: string; count: number }[];
}

function personaText(): string {
  const path = join(snapshotRoot, 'config.local.json');
  if (!existsSync(path)) return '';
  const config = object(JSON.parse(readFileSync(path, 'utf8'))), character = object(config?.character);
  return [config?.persona, character?.anchor, character?.replyStyle].filter((part): part is string => typeof part === 'string' && !!part.trim()).join('\n');
}

export function openEval(task: string, runCap?: number): EvalContext {
  const source = join(snapshotRoot, 'xiaolang.sqlite');
  if (!existsSync(source)) throw new Failure('eval_snapshot_missing');
  const work = join(evalRoot, 'work');
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const database = join(work, `${task}.sqlite`);
  for (const suffix of ['', '-wal', '-shm']) rmSync(database + suffix, { force: true });
  copyFileSync(source, database);
  const store = new SqliteStore(database);
  const db = new DatabaseSync(database);
  const env = readEnv(join(snapshotRoot, '.env'));
  const settings = object(JSON.parse(readFileSync(join(snapshotRoot, 'data/settings.json'), 'utf8')));
  const active = object(settings?.active);
  const secrets = object(active?.secrets), memory = object(active?.memory);
  const deepseekKey = env.DEEPSEEK_API_KEY ?? (typeof secrets?.deepseek === 'string' ? secrets.deepseek : undefined);
  if (!deepseekKey) throw new Failure('eval_missing_deepseek_key');
  const ledger = new EvalLedger(join(evalRoot, 'ledger.json'), task, runCap);
  const guarded = budgetedFetch(ledger);
  const deepseek = new DeepSeekModel({ baseUrl: 'https://api.deepseek.com', name: 'deepseek-flash', thinking: false, timeoutMs: 60000, maxOutputTokens: 1024, retries: 1 },
    deepseekKey, guarded);
  return {
    database, db, store, ledger, fetch: guarded, deepseek,
    deepseekModel: settings => new DeepSeekModel({ baseUrl: 'https://api.deepseek.com', thinking: false, timeoutMs: 120000, maxOutputTokens: 1024, retries: 1, ...settings }, deepseekKey, guarded),
    persona: personaText(),
    bailian: { key: typeof secrets?.embedding === 'string' ? secrets.embedding : '', baseUrl: typeof memory?.embeddingBaseUrl === 'string' ? memory.embeddingBaseUrl : '' },
    records(session, options = {}) {
      const result: ChatRecord[] = [];
      let after = options.after ?? 0;
      for (;;) {
        const page = store.records({ session, after, before: options.before, limit: 500 });
        result.push(...page);
        if (page.length < 500) return result;
        after = page.at(-1)!.seq;
      }
    },
    sessions() {
      return db.prepare('SELECT session, COUNT(*) count FROM messages GROUP BY session ORDER BY count DESC').all()
        .map(row => ({ session: String(row.session), count: Number(row.count) }));
    },
  };
}
