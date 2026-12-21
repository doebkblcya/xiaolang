import type { DataCleanup } from './data-cleanup.js';
import { Failure } from './errors.js';
import { eraseWiki, flushWiki } from './wiki.js';
import { imageKey } from './image-identity.js';
import { imageSegments } from './messages.js';
import { forgetExtracted, forgetExtractionsOf, forgetRecalled } from './memory-records.js';
export const cleanup: DataCleanup = {
  kind: 'memory', committed: flushWiki,
  erase(db, context) {
    const { seqs, memoryIds, exists } = context;
    const wiki = exists('wiki_pages');
    const page = wiki && context.input.kind === 'memory' && db.prepare('SELECT 1 FROM wiki_pages WHERE id=?').get(context.input.id);
    const affected = new Set(seqs);
    if (!page && context.input.kind === 'memory') {
      if (!context.exists('memory_items')) throw new Failure('memory_not_found');
      const row = db.prepare('SELECT * FROM memory_items WHERE id=?').get(context.input.id);
      if (!row) throw new Failure('memory_not_found');
      if (Number(row.version) !== context.input.version) throw new Failure('memory_conflict');
      context.memoryIds.add(context.input.id);
    }
    if (exists('memory_items')) {
      db.exec("INSERT INTO memory_fts(memory_fts,rank) VALUES('secure-delete',1); INSERT INTO memory_version_fts(memory_version_fts,rank) VALUES('secure-delete',1)");
      for (const row of db.prepare('SELECT id,sources FROM memory_items').all()) {
        if ((JSON.parse(String(row.sources)) as number[]).some(seq => seqs.has(seq))) memoryIds.add(String(row.id));
      }
      for (const row of db.prepare('SELECT memory_id,payload FROM memory_versions').all()) {
        if ((JSON.parse(String(row.payload)).sources as number[]).some(seq => seqs.has(seq))) memoryIds.add(String(row.memory_id));
      }
      const erasedContents = new Map<string, string[]>();
      for (const id of memoryIds) {
        const item = db.prepare('SELECT content,sources FROM memory_items WHERE id=?').get(id);
        const versions = db.prepare('SELECT payload FROM memory_versions WHERE memory_id=?').all(id).map(row => JSON.parse(String(row.payload)));
        erasedContents.set(id, [item?.content, ...versions.map(v => v.content)].filter((content): content is string => typeof content === 'string'));
        const origins = [...(item ? JSON.parse(String(item.sources)) as number[] : []), ...versions.flatMap(v => v.sources as number[])];
        // Keep only source sequence numbers, preventing extraction from recreating a manually erased memory.
        for (const seq of origins) if (!seqs.has(seq)) {
          db.prepare('INSERT OR IGNORE INTO memory_suppressed VALUES (?)').run(seq);
          affected.add(seq);
        }
        for (const content of [item?.content, ...versions.map(v => v.content)]) if (typeof content === 'string') db.prepare('DELETE FROM memory_forgotten WHERE content=?').run(content);
        db.prepare('DELETE FROM memory_fts WHERE id=?').run(id);
        db.prepare('DELETE FROM memory_version_fts WHERE id=?').run(id);
        db.prepare('DELETE FROM memory_versions WHERE memory_id=?').run(id);

        db.prepare('DELETE FROM memory_items WHERE id=?').run(id);
      }
      // The retired vec0 cache is disposable. Clear all chunks together, leaving the archive
      // and its schema readable by the old binary without loading any native extension here.
      if (memoryIds.size && exists('memory_vec_rowids')) db.exec(`DELETE FROM memory_vec_rowids;
        DELETE FROM memory_vec_chunks; DELETE FROM memory_vec_vector_chunks00; UPDATE memory_items SET indexed=0`);
      // Deleting messages drops every recall record (they quote summaries of the chat); deleting a memory only removes it.
      if (seqs.size) db.exec('DELETE FROM memory_recalls'); else for (const id of memoryIds) forgetRecalled(db, id);
      if (exists('memory_extractions')) {
        forgetExtractionsOf(db, seqs);
        for (const id of memoryIds) forgetExtracted(db, id, erasedContents.get(id) ?? []);
      }
      db.prepare("INSERT INTO memory_meta VALUES ('revision','1') ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT)").run();
    }
    if (wiki) for (const id of eraseWiki(db, affected, page ? context.input : undefined)) memoryIds.add(id);
    for (const seq of seqs) {
      const row = db.prepare('SELECT payload FROM messages WHERE seq=?').get(seq);
      const payload = row ? JSON.parse(String(row.payload)) : {};
      if (exists('memory_images')) for (const image of imageSegments(payload.segments ?? [])) {
        const hash = imageKey(image.url);
        db.prepare('DELETE FROM memory_images WHERE hash=?').run(hash);
        if (exists('memory_image_failures')) db.prepare('DELETE FROM memory_image_failures WHERE image_hash=?').run(hash);
      }
      if (exists('memory_suppressed')) db.prepare('DELETE FROM memory_suppressed WHERE seq=?').run(seq);
    }
  },
};
