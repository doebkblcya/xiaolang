import type { DataCleanup } from './data-cleanup.js';

/** Proactive decisions name their message as subject; deleting the message removes the decision and its outcomes. */
export const cleanup: DataCleanup = {
  erase(db, { seqs, exists }) {
    if (!exists('decisions')) return;
    for (const seq of seqs) for (const row of db.prepare("SELECT id FROM decisions WHERE purpose='proactive' AND subject=?").all(String(seq))) {
      db.prepare('DELETE FROM decision_outcomes WHERE decision=?').run(String(row.id));
      db.prepare('DELETE FROM decisions WHERE id=?').run(String(row.id));
    }
  },
};
