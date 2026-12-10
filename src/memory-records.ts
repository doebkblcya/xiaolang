import type { DatabaseSync } from 'node:sqlite';

/**
 * Durable process records of the memory plugin (Docs/重构方案.md §3.3): what each recall looked at and what each
 * extraction batch produced or rejected. Both hold copies of memory text, so deleting a memory also scrubs them.
 */
export function createMemoryRecords(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS memory_extractions(id INTEGER PRIMARY KEY AUTOINCREMENT,created INTEGER NOT NULL,first_seq INTEGER NOT NULL,last_seq INTEGER NOT NULL,
    raw TEXT,accepted TEXT NOT NULL DEFAULT '[]',rejected TEXT NOT NULL DEFAULT '[]',error TEXT);
    CREATE INDEX IF NOT EXISTS memory_extractions_created ON memory_extractions(created);`);
}

/** Removes one memory from the recorded recalls, leaving the rest of each record intact (Docs/重构方案.md §6.2). */
export function forgetRecalled(db: DatabaseSync, id: string): void {
  const drop = (list: unknown) => Array.isArray(list) ? list.filter(entry => (entry as { id?: unknown } | null)?.id !== id) : list;
  for (const row of db.prepare('SELECT turn,payload FROM memory_recalls WHERE instr(payload,?)>0').all(id)) {
    const payload = JSON.parse(String(row.payload)) as Record<string, unknown>;
    payload.items = drop(payload.items);
    const trace = payload.trace as Record<string, unknown> | undefined;
    if (trace && typeof trace === 'object') {
      for (const key of ['lexical', 'vector', 'reranked']) trace[key] = drop(trace[key]);
      if (Array.isArray(trace.selected)) trace.selected = trace.selected.filter(entry => entry !== id);
    }
    db.prepare('UPDATE memory_recalls SET payload=? WHERE turn=?').run(JSON.stringify(payload), String(row.turn));
  }
}

/** Drops extraction records that mention a deleted memory or quote one of its versions. */
export function forgetExtracted(db: DatabaseSync, id: string, contents: string[]): void {
  db.prepare('DELETE FROM memory_extractions WHERE instr(accepted,?)>0').run(id);
  for (const content of contents) db.prepare('DELETE FROM memory_extractions WHERE instr(raw,?)>0 OR instr(rejected,?)>0').run(content, content);
}

/** Extraction records whose batch contains a deleted message. */
export function forgetExtractionsOf(db: DatabaseSync, seqs: Iterable<number>): void {
  for (const seq of seqs) db.prepare('DELETE FROM memory_extractions WHERE first_seq<=? AND last_seq>=?').run(seq, seq);
}

export const extractionRetentionMs = 90 * 86400000;
