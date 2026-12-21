import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export const mediaDefaults = { ttlMs: 30 * 86400000, maxBytes: 5 * 1024 ** 3 };
export interface Original { bytes: Buffer; mime: string }
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** File identity is content-based. Access and expiry belong to individual message references. */
export class MediaCache {
  private staging = new Set<string>();
  private volatile = new Map<string, Buffer>();
  constructor(private db: DatabaseSync, private directory?: string, private limits = mediaDefaults, private now = Date.now) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS media_files(hash TEXT PRIMARY KEY, size INTEGER NOT NULL, touched INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS media_refs(
        image_id TEXT PRIMARY KEY, seq INTEGER NOT NULL REFERENCES messages(seq) ON DELETE CASCADE,
        hash TEXT NOT NULL REFERENCES media_files(hash) ON DELETE CASCADE, mime TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS media_by_hash ON media_refs(hash);
      CREATE INDEX IF NOT EXISTS media_by_seq ON media_refs(seq);
      CREATE INDEX IF NOT EXISTS media_expiry ON media_refs(expires);
      CREATE TABLE IF NOT EXISTS media_expired(link TEXT PRIMARY KEY, seq INTEGER REFERENCES messages(seq) ON DELETE CASCADE);
    `);
  }
  private file(hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('invalid_media_hash');
    return join(this.directory!, hash);
  }
  caption(key: string) {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_images'").get()) return;
    if (!key.startsWith('v2:')) return;
    return this.db.prepare('SELECT caption FROM memory_images WHERE hash=?').get(key)?.caption as string | undefined;
  }
  expired(link: string) { return !!this.db.prepare('SELECT 1 FROM media_expired WHERE link=?').get(link); }
  markExpired(link: string, seq: number) {
    this.db.prepare('INSERT OR IGNORE INTO media_expired SELECT ?,seq FROM messages WHERE seq=?').run(link, seq);
  }
  private lookup(id: string) {
    return this.db.prepare('SELECT hash,mime FROM media_refs WHERE image_id=? AND expires>?').get(id, this.now());
  }
  has(id: string) { return !!this.lookup(id); }
  async get(id: string): Promise<Original | undefined> {
    const ref = this.lookup(id);
    if (!ref) return;
    const hash = String(ref.hash);
    let bytes: Buffer | undefined;
    try { bytes = this.directory ? await readFile(this.file(hash)) : this.volatile.get(hash); } catch { /* fetch again */ }
    if (!bytes || digest(bytes) !== hash) { this.remove(hash); return; }
    if (this.lookup(id)?.hash !== hash) return;
    this.db.prepare('UPDATE media_files SET touched=? WHERE hash=?').run(this.now(), hash);
    return { bytes, mime: String(ref.mime) };
  }
  async put(seq: number, id: string, image: Original, valid = () => true) {
    const { bytes, mime } = image;
    if (bytes.length > this.limits.maxBytes || !this.db.prepare('SELECT 1 FROM messages WHERE seq=?').get(seq)) return;
    const hash = digest(bytes), time = this.now();
    if (this.directory) {
      const path = this.file(hash);
      if (!existsSync(path)) {
        mkdirSync(this.directory, { recursive: true, mode: 0o700 });
        const tmp = path + '.' + randomUUID() + '.tmp';
        this.staging.add(tmp);
        try {
          await writeFile(tmp, bytes, { mode: 0o600, flag: 'wx' });
          if (!valid() || !this.db.prepare('SELECT 1 FROM messages WHERE seq=?').get(seq)) return;
          renameSync(tmp, path);
        } finally { this.staging.delete(tmp); rmSync(tmp, { force: true }); }
      }
    } else this.volatile.set(hash, bytes);
    this.db.prepare('INSERT INTO media_files VALUES(?,?,?) ON CONFLICT(hash) DO UPDATE SET touched=excluded.touched').run(hash, bytes.length, time);
    this.db.prepare('INSERT OR REPLACE INTO media_refs VALUES(?,?,?,?,?)').run(id, seq, hash, mime, time + this.limits.ttlMs);
    this.sweep();
  }
  private remove(hash: string) {
    if (this.directory) rmSync(this.file(hash), { force: true });
    else this.volatile.delete(hash);
    this.db.prepare('DELETE FROM media_files WHERE hash=?').run(hash);
  }
  sweep(reconcile = false) {
    this.db.prepare('DELETE FROM media_refs WHERE expires<=? OR seq IN (SELECT seq FROM memory_suppressed)').run(this.now());
    for (const row of this.db.prepare('SELECT hash FROM media_files f WHERE NOT EXISTS (SELECT 1 FROM media_refs WHERE hash=f.hash)').all()) this.remove(String(row.hash));
    let total = Number(this.db.prepare('SELECT sum(size) AS total FROM media_files').get()?.total);
    if (total > this.limits.maxBytes) for (const row of this.db.prepare('SELECT hash,size FROM media_files ORDER BY touched,rowid').all()) {
      this.remove(String(row.hash));
      total -= Number(row.size);
      if (total <= this.limits.maxBytes) break;
    }
    if (reconcile && this.directory) {
      // SQLite backups deliberately exclude the disposable files.
      const names = new Set(existsSync(this.directory) ? readdirSync(this.directory) : []);
      const remove = this.db.prepare('DELETE FROM media_files WHERE hash=?');
      for (const { hash } of this.db.prepare('SELECT hash FROM media_files').all()) {
        if (!names.delete(String(hash))) remove.run(hash!);
      }
      for (const name of names) {
        const path = join(this.directory, name);
        if (/^[a-f0-9]{64}(?:\.[a-f0-9-]{36}\.tmp)?$/.test(name) && !this.staging.has(path)) rmSync(path, { force: true });
      }
    }
  }
}
