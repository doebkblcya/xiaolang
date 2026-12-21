import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import * as vec from 'sqlite-vec';
import type { MemoryConfig } from '../src/memory-config.js';
import { SegmentRepository } from '../src/memory-segments.js';
// Minimal writer for pre-Wiki archive fixtures. Production never loads vec0.
export interface MemoryItem {
  id: string; content: string; kind: 'profile' | 'event'; people: string[]; sources: number[];
  importance: number; pinned: boolean; created: number; updated: number; version: number; validUntil: string | null;
}
export interface MemoryWrite {
  id?: string; content: string; kind: 'profile' | 'event'; people: string[]; sources: number[];
  importance: number; validUntil?: string | null; version?: number; pinned?: boolean;
  operation?: 'add' | 'update' | 'supersede';
}
export interface MemoryVersion { item: MemoryItem; change: 'baseline' | 'add' | 'update' | 'supersede' | 'correct'; usable: boolean }
function tokens(text: string) { return text; }
function unpack(row: Record<string, unknown>): MemoryItem {
  return { id: String(row.id), content: String(row.content), kind: row.kind as MemoryItem['kind'],
    people: JSON.parse(String(row.people)), sources: JSON.parse(String(row.sources)), importance: Number(row.importance),
    pinned: !!row.pinned, created: Number(row.created), updated: Number(row.updated), version: Number(row.version), validUntil: row.valid_until as string | null };
}
export class MemoryRepository {
  private db: DatabaseSync;
  readonly segments: SegmentRepository;
  constructor(path: string, config: MemoryConfig) {
    this.db = new DatabaseSync(path, { allowExtension: true });
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS memory_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_items(id TEXT PRIMARY KEY,content TEXT NOT NULL,kind TEXT NOT NULL,people TEXT NOT NULL,sources TEXT NOT NULL,
        importance INTEGER NOT NULL,pinned INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL,updated INTEGER NOT NULL,version INTEGER NOT NULL DEFAULT 1,valid_until TEXT,deleted INTEGER NOT NULL DEFAULT 0,indexed INTEGER NOT NULL DEFAULT 0);
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(id UNINDEXED,body);
      CREATE TABLE IF NOT EXISTS memory_suppressed(seq INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS memory_forgotten(content TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS memory_recalls(turn TEXT PRIMARY KEY,payload TEXT NOT NULL,created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_images(hash TEXT PRIMARY KEY,caption TEXT NOT NULL,updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_image_failures(url_hash TEXT PRIMARY KEY,image_hash TEXT NOT NULL,attempts INTEGER NOT NULL,error TEXT NOT NULL,retry_at INTEGER);
      CREATE TABLE IF NOT EXISTS memory_versions(memory_id TEXT NOT NULL,version INTEGER NOT NULL,payload TEXT NOT NULL,change TEXT NOT NULL,usable INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(memory_id,version));
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_version_fts USING fts5(id UNINDEXED,version UNINDEXED,body);
    `);
    if (this.meta('image_cache_version') !== '2') this.transaction(() => {
      // Legacy keys discarded the fileid query parameter, so even apparently valid captions cannot be reused.
      this.db.exec('DELETE FROM memory_images; DELETE FROM memory_recalls;');
      this.meta('image_cache_version', '2');
    });
    if (this.meta('history_initialized') !== '1') this.transaction(() => {
      for (const row of this.db.prepare('SELECT * FROM memory_items WHERE deleted=0').all()) this.saveVersion(unpack(row), 'baseline');
      this.meta('history_initialized', '1');
    });
    // The single rolling summary per session is replaced by segmented summaries, regenerated in the background.
    this.db.exec('DROP TABLE IF EXISTS memory_summaries; DROP TABLE IF EXISTS memory_summary_retries; DROP TABLE IF EXISTS memory_compactions;');
    this.segments = new SegmentRepository(this.db);
    vec.load(this.db);
    this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS memory_vec USING vec0(id TEXT PRIMARY KEY,embedding float[${config.embeddingDimensions}] distance_metric=cosine)`);
  }
  close(): void { this.db.close(); }
  transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = run(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  meta(key: string, value?: string): string {
    if (value !== undefined) this.db.prepare('INSERT INTO memory_meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
    return String(this.db.prepare('SELECT value FROM memory_meta WHERE key=?').get(key)?.value ?? '');
  }
  suppressed(seq: number): boolean { return !!this.db.prepare('SELECT 1 FROM memory_suppressed WHERE seq=?').get(seq); }
  get(id: string): MemoryItem | undefined {
    const row = this.db.prepare('SELECT * FROM memory_items WHERE id=? AND deleted=0').get(id);
    return row ? unpack(row) : undefined;
  }
  private saveVersion(item: MemoryItem, change: MemoryVersion['change']): void {
    const added = this.db.prepare('INSERT OR IGNORE INTO memory_versions(memory_id,version,payload,change) VALUES (?,?,?,?)')
      .run(item.id, item.version, JSON.stringify(item), change);
    if (added.changes) this.db.prepare('INSERT INTO memory_version_fts(id,version,body) VALUES (?,?,?)')
      .run(item.id, item.version, tokens(item.content + ' ' + item.people.join(' ')));
  }
  write(input: MemoryWrite) {
    if (input.sources.some(seq => this.suppressed(seq))) return;
    const old = input.id ? this.get(input.id) : undefined;
    const id = old?.id ?? randomUUID(), now = Date.now();
    const change = old ? input.operation ?? 'update' : 'add';
    if (old) this.saveVersion(old, 'baseline');
    this.db.prepare(`INSERT INTO memory_items(id,content,kind,people,sources,importance,pinned,created,updated,valid_until) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET content=excluded.content,kind=excluded.kind,people=excluded.people,sources=excluded.sources,
      importance=excluded.importance,pinned=excluded.pinned,updated=excluded.updated,valid_until=excluded.valid_until,version=memory_items.version+1,indexed=0`)
      .run(id, input.content, input.kind, JSON.stringify([...input.people].sort()), JSON.stringify([...new Set([...(change === 'supersede' ? [] : old?.sources ?? []), ...input.sources])]), input.importance,
        input.pinned === undefined ? (old?.pinned ? 1 : 0) : input.pinned ? 1 : 0, old?.created ?? now, now, input.validUntil ?? null);
    this.db.prepare('DELETE FROM memory_fts WHERE id=?').run(id);
    this.db.prepare('INSERT INTO memory_fts(id,body) VALUES (?,?)').run(id, tokens(input.content + ' ' + input.people.join(' ')));
    this.db.prepare('DELETE FROM memory_vec WHERE id=?').run(id);
    const result = this.get(id)!;
    this.saveVersion(result, change);
    return result;
  }
  index(item: MemoryItem, vector: number[]): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM memory_vec WHERE id=?').run(item.id);
      this.db.prepare('INSERT INTO memory_vec(id,embedding) VALUES (?,?)').run(item.id, new Uint8Array(new Float32Array(vector).buffer));
      this.db.prepare('UPDATE memory_items SET indexed=1 WHERE id=?').run(item.id);
    });
  }
  image(hash: string, caption?: string): string | undefined {
    if (caption !== undefined) this.db.prepare('INSERT INTO memory_images VALUES (?,?,?) ON CONFLICT(hash) DO UPDATE SET caption=excluded.caption,updated=excluded.updated').run(hash, caption, Date.now());
    return this.db.prepare('SELECT caption FROM memory_images WHERE hash=?').get(hash)?.caption as string | undefined;
  }
  imageFailure(urlHash: string): { attempts: number; error: string; retryAt: number | null } | undefined {
    const row = this.db.prepare('SELECT attempts,error,retry_at FROM memory_image_failures WHERE url_hash=?').get(urlHash);
    return row ? { attempts: Number(row.attempts), error: String(row.error), retryAt: row.retry_at === null ? null : Number(row.retry_at) } : undefined;
  }
  failImage(urlHash: string, imageHash: string, attempts: number, error: string, retryAt: number | null): void {
    this.db.prepare('INSERT INTO memory_image_failures VALUES (?,?,?,?,?) ON CONFLICT(url_hash) DO UPDATE SET attempts=excluded.attempts,error=excluded.error,retry_at=excluded.retry_at')
      .run(urlHash, imageHash, attempts, error, retryAt);
  }
  recall(turn: string, payload?: unknown): unknown {
    if (payload !== undefined) {
      this.db.prepare('INSERT OR REPLACE INTO memory_recalls VALUES (?,?,?)').run(turn, JSON.stringify(payload), Date.now());
      this.db.exec('DELETE FROM memory_recalls WHERE turn IN (SELECT turn FROM memory_recalls ORDER BY created DESC LIMIT -1 OFFSET 500)');
    }
    const row = this.db.prepare('SELECT payload FROM memory_recalls WHERE turn=?').get(turn);
    return row ? JSON.parse(String(row.payload)) as unknown : undefined;
  }
}
