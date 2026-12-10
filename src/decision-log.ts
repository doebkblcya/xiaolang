import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { Fields } from './contracts.js';

/**
 * Durable record of every model-assisted decision and, later, what happened afterwards. Process logs expire after
 * seven days; thresholds and calibration need months of examples, including the decisions that chose to stay silent.
 */
export interface DecisionRecord {
  id: string; purpose: string; session?: string; subject?: string; created: number;
  decider: string; features: Fields; answers: { id: string; raw: number[]; probs: number[] }[];
  score?: number; decision: string; reason?: string;
}
export interface DecisionOutcome { decision: string; label: string; value?: number; detail?: Fields; created: number }

export class DecisionLog {
  constructor(private db: DatabaseSync, private retentionDays = 90) {
    db.exec(`CREATE TABLE IF NOT EXISTS decisions (
        id TEXT PRIMARY KEY, purpose TEXT NOT NULL, session TEXT, subject TEXT, created INTEGER NOT NULL,
        decider TEXT NOT NULL, payload TEXT NOT NULL, score REAL, decision TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS decisions_purpose ON decisions(purpose, created);
      CREATE INDEX IF NOT EXISTS decisions_subject ON decisions(session, subject);
      CREATE TABLE IF NOT EXISTS decision_outcomes (
        decision TEXT NOT NULL, label TEXT NOT NULL, value REAL, detail TEXT, created INTEGER NOT NULL,
        PRIMARY KEY (decision, label)
      );`);
  }
  record(input: Omit<DecisionRecord, 'id' | 'created'> & { id?: string; created?: number }): string {
    const id = input.id ?? randomUUID(), created = input.created ?? Date.now();
    this.db.prepare('INSERT INTO decisions(id,purpose,session,subject,created,decider,payload,score,decision) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, input.purpose, input.session ?? null, input.subject ?? null, created, input.decider,
        JSON.stringify({ features: input.features, answers: input.answers, reason: input.reason }), input.score ?? null, input.decision);
    return id;
  }
  /** The newest decision about one subject. */
  find(purpose: string, session: string, subject: string): { id: string; decision: string } | undefined {
    const row = this.db.prepare('SELECT id,decision FROM decisions WHERE purpose=? AND session=? AND subject=? ORDER BY created DESC LIMIT 1').get(purpose, session, subject);
    return row ? { id: String(row.id), decision: String(row.decision) } : undefined;
  }
  /** Decisions of one purpose made since a time, for daily caps. */
  count(purpose: string, since: number): number {
    return Number(this.db.prepare('SELECT COUNT(*) count FROM decisions WHERE purpose=? AND created>=?').get(purpose, since)!.count);
  }
  /** One outcome per label; a later observation of the same label replaces the earlier one. */
  outcome(decision: string, label: string, value?: number, detail?: Fields): void {
    this.db.prepare('INSERT OR REPLACE INTO decision_outcomes(decision,label,value,detail,created) VALUES (?,?,?,?,?)')
      .run(decision, label, value ?? null, detail ? JSON.stringify(detail) : null, Date.now());
  }
  list(purpose: string, since = 0, limit = 1000): (DecisionRecord & { outcomes: DecisionOutcome[] })[] {
    const rows = this.db.prepare('SELECT * FROM decisions WHERE purpose=? AND created>=? ORDER BY created DESC LIMIT ?').all(purpose, since, limit);
    const outcomes = this.db.prepare('SELECT * FROM decision_outcomes WHERE decision=?');
    return rows.map(row => {
      const payload = JSON.parse(String(row.payload)) as Pick<DecisionRecord, 'features' | 'answers' | 'reason'>;
      return { id: String(row.id), purpose: String(row.purpose), session: row.session === null ? undefined : String(row.session),
        subject: row.subject === null ? undefined : String(row.subject), created: Number(row.created), decider: String(row.decider),
        score: row.score === null ? undefined : Number(row.score), decision: String(row.decision), ...payload,
        outcomes: outcomes.all(String(row.id)).map(item => ({ decision: String(item.decision), label: String(item.label),
          value: item.value === null ? undefined : Number(item.value), detail: item.detail === null ? undefined : JSON.parse(String(item.detail)) as Fields, created: Number(item.created) })) };
    });
  }
  /** Removes decisions about deleted messages; callers pass the affected session and subjects. */
  forget(session: string, subjects?: string[]): void {
    const ids = subjects
      ? subjects.flatMap(subject => this.db.prepare('SELECT id FROM decisions WHERE session=? AND subject=?').all(session, subject).map(row => String(row.id)))
      : this.db.prepare('SELECT id FROM decisions WHERE session=?').all(session).map(row => String(row.id));
    for (const id of ids) {
      this.db.prepare('DELETE FROM decision_outcomes WHERE decision=?').run(id);
      this.db.prepare('DELETE FROM decisions WHERE id=?').run(id);
    }
  }
  prune(now = Date.now()): void {
    const cutoff = now - this.retentionDays * 86400000;
    this.db.prepare('DELETE FROM decision_outcomes WHERE decision IN (SELECT id FROM decisions WHERE created<?)').run(cutoff);
    this.db.prepare('DELETE FROM decisions WHERE created<?').run(cutoff);
  }
}
