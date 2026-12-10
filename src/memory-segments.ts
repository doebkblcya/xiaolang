import type { DatabaseSync } from 'node:sqlite';

/**
 * Segmented, hierarchical chat summaries (Docs/重构方案.md §4).
 *
 * Level 0 compresses one contiguous run of raw messages and is never rewritten. When a level holds `fanout` active
 * segments, the oldest contiguous half is merged into one segment of the next level; merged children stay stored with
 * `parent` set so a deletion can bring the untouched ones back. Active segments (no parent) tile a session's seq space
 * from its origin up to the watermark without overlapping: each segment starts right after the previous one ends, so
 * other sessions' seqs inside a range are harmless. Everything after the watermark is raw history.
 */
export interface SegmentPolicy {
  chunkTokens: number; tailTokens: number; fanout: number; rangeMessages: number; targetTokens: readonly number[];
  rowChars: number; minimumHistory: number; attemptsBeforeSkip: number; retryMinutes: readonly number[];
}
export const segmentPolicy: SegmentPolicy = {
  /** Raw tokens compressed into one level-0 segment. */
  chunkTokens: 4000,
  /** Newest raw tokens of a session that always stay raw. */
  tailTokens: 6000,
  /** A level with this many active segments merges its oldest half. */
  fanout: 6,
  /** Only the newest this many messages of a session are summarized when it first gets an origin. */
  rangeMessages: 3000,
  /** Summary length targets in tokens by level; the last entry applies to every higher level. */
  targetTokens: [400, 550, 700],
  /** One stored message contributes at most this many characters to a summary request. */
  rowChars: 1500,
  /** Replies keep at least this many of the newest raw messages before any summary is placed. */
  minimumHistory: 20,
  /** A chunk that fails this many times in a row is stored as failed and the session moves on. */
  attemptsBeforeSkip: 3,
  retryMinutes: [5, 15, 60, 360],
};

export function targetTokens(level: number, policy: SegmentPolicy = segmentPolicy): number {
  return policy.targetTokens[Math.min(level, policy.targetTokens.length - 1)]!;
}
export function retryDelay(attempts: number, policy: SegmentPolicy = segmentPolicy): number {
  return policy.retryMinutes[Math.min(Math.max(attempts, 1), policy.retryMinutes.length) - 1]! * 60000;
}

export interface Segment {
  id: string; session: string; level: number; from: number; through: number; fromTime: number; throughTime: number;
  body: string; tokens: number; state: 'ready' | 'failed'; attempts: number; retryAt: number | null; error: string | null;
  model: string | null; parent: string | null; created: number; updated: number;
}
export type NewSegment = Omit<Segment, 'parent' | 'created' | 'updated'>;

function unpack(row: Record<string, unknown>): Segment {
  return { id: String(row.id), session: String(row.session), level: Number(row.level), from: Number(row.from_seq), through: Number(row.through_seq),
    fromTime: Number(row.from_time), throughTime: Number(row.through_time), body: String(row.body), tokens: Number(row.tokens),
    state: row.state as Segment['state'], attempts: Number(row.attempts), retryAt: row.retry_at === null ? null : Number(row.retry_at),
    error: row.error === null ? null : String(row.error), model: row.model === null ? null : String(row.model),
    parent: row.parent === null ? null : String(row.parent), created: Number(row.created), updated: Number(row.updated) };
}

export const segmentSchema = `
  CREATE TABLE IF NOT EXISTS memory_segments(id TEXT PRIMARY KEY,session TEXT NOT NULL,level INTEGER NOT NULL,from_seq INTEGER NOT NULL,through_seq INTEGER NOT NULL,
    from_time INTEGER NOT NULL,through_time INTEGER NOT NULL,body TEXT NOT NULL,tokens INTEGER NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER,error TEXT,model TEXT,parent TEXT,created INTEGER NOT NULL,updated INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS memory_segments_session ON memory_segments(session,parent,from_seq);
  CREATE TABLE IF NOT EXISTS memory_segment_sessions(session TEXT PRIMARY KEY,origin INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS memory_segment_retries(session TEXT NOT NULL,job TEXT NOT NULL,attempts INTEGER NOT NULL,retry_at INTEGER NOT NULL,error TEXT NOT NULL,PRIMARY KEY(session,job));
`;

export class SegmentRepository {
  constructor(private db: DatabaseSync) { db.exec(segmentSchema); }
  transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = run(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  get(id: string): Segment | undefined {
    const row = this.db.prepare('SELECT * FROM memory_segments WHERE id=?').get(id);
    return row ? unpack(row) : undefined;
  }
  /** Active segments of a session in seq order. */
  active(session: string): Segment[] {
    return this.db.prepare('SELECT * FROM memory_segments WHERE session=? AND parent IS NULL ORDER BY from_seq').all(session).map(unpack);
  }
  children(id: string): Segment[] {
    return this.db.prepare('SELECT * FROM memory_segments WHERE parent=? ORDER BY from_seq').all(id).map(unpack);
  }
  /** Every stored segment of a session, merged ones included, newest range first. */
  timeline(session: string, limit = 200): Segment[] {
    return this.db.prepare('SELECT * FROM memory_segments WHERE session=? ORDER BY through_seq DESC,level DESC LIMIT ?').all(session, limit).map(unpack);
  }
  origin(session: string): number | undefined {
    const row = this.db.prepare('SELECT origin FROM memory_segment_sessions WHERE session=?').get(session);
    return row ? Number(row.origin) : undefined;
  }
  setOrigin(session: string, origin: number): void {
    this.db.prepare('INSERT INTO memory_segment_sessions VALUES (?,?) ON CONFLICT(session) DO UPDATE SET origin=excluded.origin').run(session, origin);
  }
  /** Last seq covered by an active segment, or the seq before the origin when nothing is summarized yet. */
  watermark(session: string): number {
    const row = this.db.prepare('SELECT MAX(through_seq) through FROM memory_segments WHERE session=? AND parent IS NULL').get(session);
    return row?.through === null || row?.through === undefined ? (this.origin(session) ?? 1) - 1 : Number(row.through);
  }
  add(segment: NewSegment): Segment {
    const now = Date.now();
    this.db.prepare(`INSERT INTO memory_segments(id,session,level,from_seq,through_seq,from_time,through_time,body,tokens,state,attempts,retry_at,error,model,parent,created,updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?)`).run(segment.id, segment.session, segment.level, segment.from, segment.through, segment.fromTime, segment.throughTime,
      segment.body, segment.tokens, segment.state, segment.attempts, segment.retryAt, segment.error, segment.model, now, now);
    return this.get(segment.id)!;
  }
  /** A failed segment that has now been summarized. */
  fill(id: string, body: string, tokens: number, model: string): void {
    this.db.prepare("UPDATE memory_segments SET body=?,tokens=?,state='ready',retry_at=NULL,error=NULL,model=?,updated=? WHERE id=?").run(body, tokens, model, Date.now(), id);
  }
  fail(id: string, attempts: number, retryAt: number, error: string): void {
    this.db.prepare('UPDATE memory_segments SET attempts=?,retry_at=?,error=?,updated=? WHERE id=?').run(attempts, retryAt, error, Date.now(), id);
  }
  merge(children: Segment[], parent: NewSegment): Segment {
    const added = this.add(parent);
    for (const child of children) this.db.prepare('UPDATE memory_segments SET parent=? WHERE id=?').run(parent.id, child.id);
    return added;
  }
  retry(session: string, job: string): { attempts: number; retryAt: number; error: string } | undefined {
    const row = this.db.prepare('SELECT attempts,retry_at,error FROM memory_segment_retries WHERE session=? AND job=?').get(session, job);
    return row ? { attempts: Number(row.attempts), retryAt: Number(row.retry_at), error: String(row.error) } : undefined;
  }
  defer(session: string, job: string, attempts: number, retryAt: number, error: string): void {
    this.db.prepare('INSERT INTO memory_segment_retries VALUES (?,?,?,?,?) ON CONFLICT(session,job) DO UPDATE SET attempts=excluded.attempts,retry_at=excluded.retry_at,error=excluded.error')
      .run(session, job, attempts, retryAt, error);
  }
  clearRetry(session: string, job: string): void { this.db.prepare('DELETE FROM memory_segment_retries WHERE session=? AND job=?').run(session, job); }
  retries(session: string): { job: string; attempts: number; retryAt: number; error: string }[] {
    return this.db.prepare('SELECT job,attempts,retry_at,error FROM memory_segment_retries WHERE session=? ORDER BY retry_at').all(session)
      .map(row => ({ job: String(row.job), attempts: Number(row.attempts), retryAt: Number(row.retry_at), error: String(row.error) }));
  }
  counts(): { ready: number; failed: number; sessions: number } {
    const row = this.db.prepare(`SELECT SUM(state='ready') ready,SUM(state='failed') failed,COUNT(DISTINCT session) sessions FROM memory_segments WHERE parent IS NULL`).get()!;
    return { ready: Number(row.ready ?? 0), failed: Number(row.failed ?? 0), sessions: Number(row.sessions ?? 0) };
  }
}

/**
 * Deleting raw messages removes every segment whose range contains one of them, at every level, so no summary keeps
 * deleted content. Children of a removed segment that do not contain a deleted message become active again; the hole
 * left behind is summarized again from the remaining messages by the background worker. A whole conversation removes
 * everything the session had. Runs inside the host deletion transaction, before the messages themselves are deleted.
 */
export function forgetSegments(db: DatabaseSync, seqs: Set<number>, conversation?: string): void {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_segments'").get()) return;
  if (conversation !== undefined) {
    for (const table of ['memory_segments', 'memory_segment_sessions', 'memory_segment_retries']) db.prepare(`DELETE FROM ${table} WHERE session=?`).run(conversation);
    return;
  }
  const removed = new Set<string>(), sessions = new Set<string>();
  for (const seq of seqs) {
    const row = db.prepare('SELECT session FROM messages WHERE seq=?').get(seq);
    if (!row) continue;
    sessions.add(String(row.session));
    for (const segment of db.prepare('SELECT id FROM memory_segments WHERE session=? AND from_seq<=? AND through_seq>=?').all(String(row.session), seq, seq)) removed.add(String(segment.id));
  }
  for (const id of removed) db.prepare('DELETE FROM memory_segments WHERE id=?').run(id);
  for (const id of removed) db.prepare('UPDATE memory_segments SET parent=NULL WHERE parent=?').run(id);
  // Pending retries refer to ranges or segments that may no longer exist; the worker recomputes its jobs.
  for (const session of sessions) db.prepare('DELETE FROM memory_segment_retries WHERE session=?').run(session);
}
