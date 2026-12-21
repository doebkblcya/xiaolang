import type { DatabaseSync } from 'node:sqlite';

/** Removes one memory from the recorded recalls, leaving the rest of each record intact. */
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
