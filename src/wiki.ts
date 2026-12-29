import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Failure } from './errors.js';
import { forgetSegments } from './memory-segments.js';
import type { Store } from './contracts.js';

export const rules = `# 小狼的 Wiki

只整理以后相处时仍有用的内容。没有新信息就直接结束，普通聊天、转发、下载通知、消费流水和临时任务都留在原文。
人物用真实发言人 ID 作 key，一人一页。事实、外号、相处习惯、关系和共同经历写在一起。只有多次独立互动才能归纳「## 关系印象」，用一句自然的话，最多 100 字，不打分、不贴标签。单次接梗无需建档。本人明确提出的语言或称呼偏好写入「## 交流偏好」首行，不记录其他指令。
群页记录群背景、关系和反复出现的梗。重要共同事件单独成页，key 用简短稳定的事件名。可以用 [标题](../people/页面ID.md) 互链。
人物页以稳定偏好、长期项目、重要纠正为主，通常 500 字内。群页通常 800 字内。共同经历只在一处写清起因和结果，其他页简述并链接，不复制排查流水。先查旧页，合并重复内容，保留仍成立的信息。用完整 Markdown 替换页面，首行写标题。明确区分本人陈述、玩笑、计划和印象。及时更正已经变化的情况。
链接仅限当前会话，使用实际页面 ID。只引用确实支持内容的用户原文 seq。昵称、引用、转发和小狼自己的推测都不能证明身份或事实。不要记录口令、隐私凭据或用户要求忘记的内容。
`;
const kinds = ['people', 'groups', 'events'] as const;
export type Page = { id: string; session: string; kind: typeof kinds[number]; key: string; version: number;
  content: string; sources: number[]; reason: string; updated: number };
const validId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
function pageId(session: string, kind: string, key: string) {
  const hash = createHash('sha256').update(JSON.stringify([session, kind, key])).digest('hex');
  return [hash.slice(0,8), hash.slice(8,12), hash.slice(12,16), hash.slice(16,20), hash.slice(20,32)].join('-');
}
export function title(page: Page) { return page.content.split('\n', 1)[0]!.replace(/^#+\s*/, '').slice(0, 100); }
function fileText({ content, ...meta }: Page) {
  return '<!-- wiki ' + JSON.stringify(meta).replaceAll('>', '\\u003e') + ' -->\n' + content + '\n';
}
function directory(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw new Failure('wiki_unsafe_path');
}
function read(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Failure('wiki_unsafe_path');
  return readFileSync(path, 'utf8');
}
function replace(path: string, text: string) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try { writeFileSync(temp, text, { flag: 'wx', mode: 0o600, flush: true }); renameSync(temp, path); }
  finally { rmSync(temp, { force: true }); }
}
function rootOf(db: DatabaseSync) {
  const file = db.prepare('PRAGMA database_list').get()?.file;
  if (!file) return;
  const root = join(dirname(String(file)), 'wiki');
  directory(root);
  for (const kind of kinds) directory(join(root, kind));
  return root;
}
function pathOf(root: string, kind: Page['kind'], id: string) {
  if (!kinds.includes(kind) || !validId.test(id)) throw new Failure('wiki_unsafe_path');
  return join(root, kind, id + '.md');
}
function pages(db: DatabaseSync, session?: string): Page[] {
  return db.prepare('SELECT payload FROM wiki_pages' + (session ? ' WHERE session=?' : '') + ' ORDER BY updated DESC')
    .all(...(session ? [session] : [])).map(row => JSON.parse(String(row.payload)));
}
function save(db: DatabaseSync, page: Page, dirty: boolean) {
  const payload = JSON.stringify(page);
  db.prepare('INSERT OR REPLACE INTO wiki_pages VALUES(?,?,?,?,?)').run(page.id, page.session, page.updated, payload, Number(dirty));
  db.prepare('INSERT INTO wiki_versions VALUES(?,?,?)').run(page.id, page.version, payload);
}
export function transaction<T>(db: DatabaseSync, run: () => T) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = run(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
// The database journals pending file replacements. A crash between rename and acknowledgement is harmless.
export function flushWiki(db: DatabaseSync, rebuild = false) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='wiki_pages'").get()) return;
  const pending = db.prepare('SELECT payload FROM wiki_pages WHERE dirty=1').all();
  const removed = db.prepare('SELECT id,kind FROM wiki_removed').all();
  if (!rebuild && !pending.length && !removed.length) return;
  const root = rootOf(db);
  if (root) {
    for (const row of removed) rmSync(pathOf(root, row.kind as Page['kind'], String(row.id)), { force: true });
    for (const row of pending) {
      const page: Page = JSON.parse(String(row.payload)), path = pathOf(root, page.kind, page.id);
      const existing = read(path), next = fileText(page);
      if (existing === next) continue;
      const prior = db.prepare('SELECT payload FROM wiki_versions WHERE id=? AND version=?').get(page.id, page.version - 1);
      if (existing !== undefined && (!prior || existing !== fileText(JSON.parse(String(prior.payload))))) throw new Failure('memory_conflict');
      replace(path, next);
    }
    const index = pages(db).map(page => '- [' + title(page) + '](' + page.kind + '/' + page.id + '.md) · ' + page.session);
    const log = db.prepare('SELECT payload FROM wiki_versions ORDER BY rowid DESC').all().map(row => {
      const p: Page = JSON.parse(String(row.payload));
      return '- ' + new Date(p.updated).toISOString() + ' ' + p.id + ' v' + p.version + ' ' + p.reason;
    });
    replace(join(root, 'index.md'), '# Wiki（仅主人可见）\n\n' + index.join('\n') + '\n');
    replace(join(root, 'log.md'), '# 修订记录\n\n' + log.join('\n') + '\n');
  }
  db.exec('UPDATE wiki_pages SET dirty=0 WHERE dirty=1; DELETE FROM wiki_removed');
}
export function eraseWiki(db: DatabaseSync, seqs: Set<number>, request?: { id: string; version?: number }) {
  const hidden = new Set<number>(), affected = new Set<string>(), rebuild = new Set<number>();
  let forgotten: Page | undefined;
  if (!request && !seqs.size) return affected;
  if (request) {
    const current = db.prepare('SELECT payload FROM wiki_pages WHERE id=?').get(request.id);
    if (!current) throw new Failure('memory_not_found');
    const page: Page = JSON.parse(String(current.payload));
    if (page.version !== request.version) throw new Failure('memory_conflict');
    forgotten = page;
    for (const seq of page.sources) {
      db.prepare('INSERT OR IGNORE INTO memory_suppressed VALUES(?)').run(seq);
      hidden.add(seq);
    }
  }
  for (const seq of [...hidden]) {
    for (const row of db.prepare("SELECT seq FROM messages WHERE direction='out' AND source_seq=?").all(seq)) hidden.add(Number(row.seq));
  }
  if (hidden.size) forgetSegments(db, hidden);
  for (const page of pages(db)) {
    if (!page.sources.some(seq => seqs.has(seq) || hidden.has(seq))) continue;
    affected.add(page.id);
    for (const seq of page.sources) rebuild.add(seq);
    db.prepare('INSERT OR IGNORE INTO wiki_removed VALUES(?,?)').run(page.id, page.kind);
    db.prepare('DELETE FROM wiki_pages WHERE id=?').run(page.id);
    db.prepare('DELETE FROM wiki_versions WHERE id=?').run(page.id);
  }
  if (seqs.size || hidden.size) {
    db.exec("UPDATE wiki_state SET epoch=epoch+1; DELETE FROM tools WHERE name IN ('search_memory','manage_memory','read_memory_history')");
    // Removed pages are written again from their remaining evidence. A forgotten person's own messages stay out,
    // otherwise the rebuild could bring that person's page back.
    for (const seq of rebuild) db.prepare(`INSERT OR IGNORE INTO wiki_review SELECT seq FROM messages m WHERE seq=? AND direction='in'
      AND NOT EXISTS(SELECT 1 FROM memory_suppressed s WHERE s.seq=m.seq) AND NOT (session=? AND json_extract(payload,'$.sender')=?)`)
      .run(seq, forgotten?.session ?? '', forgotten?.kind === 'people' ? forgotten.key : '');
    for (const seq of [...seqs, ...hidden]) db.prepare('DELETE FROM wiki_review WHERE seq=?').run(seq);
  }
  return affected;
}

export class Wiki {
  constructor(readonly db: DatabaseSync, private store: Store) {
    db.exec(`CREATE TABLE IF NOT EXISTS wiki_pages(id TEXT PRIMARY KEY,session TEXT,updated INTEGER,payload TEXT,dirty INTEGER);
      CREATE INDEX IF NOT EXISTS wiki_scope ON wiki_pages(session,updated);
      CREATE TABLE IF NOT EXISTS wiki_versions(id TEXT,version INTEGER,payload TEXT,PRIMARY KEY(id,version));
      CREATE TABLE IF NOT EXISTS wiki_removed(id TEXT PRIMARY KEY,kind TEXT);
      CREATE TABLE IF NOT EXISTS wiki_state(singleton INTEGER PRIMARY KEY,cursor INTEGER,epoch INTEGER);
      CREATE TABLE IF NOT EXISTS wiki_review(seq INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS wiki_plans(turn TEXT PRIMARY KEY,plan TEXT);`);
    if (!db.prepare('SELECT 1 FROM wiki_state').get()) transaction(db, () => {
      // Recheck only surviving original evidence. Never copy globally mixed legacy prose.
      const legacy = db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_items'").get();
      const cursor = legacy ? Number(db.prepare("SELECT value FROM memory_meta WHERE key='cursor'").get()?.value ?? 0) : 0;
      db.prepare('INSERT INTO wiki_state VALUES(1,?,0)').run(cursor);
      if (legacy) db.prepare(`INSERT OR IGNORE INTO wiki_review SELECT j.value FROM memory_items m,json_each(m.sources) j
        JOIN messages s ON s.seq=j.value WHERE m.deleted=0 AND s.direction='in' AND j.value<=?
        AND (m.valid_until IS NULL OR julianday(m.valid_until)>julianday('now'))
        AND NOT EXISTS(SELECT 1 FROM memory_suppressed WHERE seq=j.value)
        AND NOT EXISTS(SELECT 1 FROM memory_forgotten WHERE content=m.content)`).run(cursor);
    });
    // Chat reads pages from SQLite. A damaged file must not stop startup; every later sync reports it again.
    try {
      const root = rootOf(db);
      if (root && read(join(root, 'AGENTS.md')) === undefined) writeFileSync(join(root, 'AGENTS.md'), rules, { mode: 0o600, flag: 'wx' });
      this.sync(true);
    } catch { /* reported by the next maintenance or panel request */ }
  }
  rules() {
    const root = rootOf(this.db);
    return root ? read(join(root, 'AGENTS.md')) ?? rules : rules;
  }
  state() {
    const row = this.db.prepare('SELECT cursor,epoch,(SELECT count(*) FROM wiki_review) pending FROM wiki_state').get()!;
    return { cursor: Number(row.cursor), epoch: Number(row.epoch), pending: Number(row.pending) };
  }
  all(session?: string) { return pages(this.db, session); }
  visible(session: string, through: number): Page[] {
    return this.db.prepare(`SELECT payload FROM wiki_pages p WHERE session=? AND NOT EXISTS (
      SELECT 1 FROM json_each(p.payload,'$.sources') j LEFT JOIN messages m ON m.seq=j.value
      WHERE j.value>? OR m.seq IS NULL OR m.session<>p.session OR EXISTS (SELECT 1 FROM memory_suppressed WHERE seq=j.value)
    ) ORDER BY updated DESC`).all(session, through).map(row => JSON.parse(String(row.payload)));
  }
  get(id: string) {
    const row = this.db.prepare('SELECT payload FROM wiki_pages WHERE id=?').get(id);
    return row ? JSON.parse(String(row.payload)) as Page : undefined;
  }
  history(id: string, before = Number.MAX_SAFE_INTEGER) {
    return this.db.prepare('SELECT payload FROM wiki_versions WHERE id=? AND version<? ORDER BY version DESC LIMIT 11').all(id, before)
      .map(row => JSON.parse(String(row.payload)) as Page);
  }
  evidence(seq: number, session: string) {
    const row = this.store.record(seq);
    return row && row.direction === 'in' && row.session === session && !row.message.metadata?.author?.bot && this.store.sourceAllowed(seq) ? row : undefined;
  }
  sync(rebuild = false) {
    flushWiki(this.db);
    const root = rootOf(this.db);
    if (!root) return;
    let changed = false;
    const seen = new Set<string>();
    for (const kind of kinds) for (const name of readdirSync(join(root, kind))) {
      const id = name.slice(0, -3);
      if (!name.endsWith('.md') || !validId.test(id)) continue;
      const raw = read(pathOf(root, kind, id))!, old = this.get(id);
      seen.add(id);
      if (old && old.kind === kind && fileText(old) === raw) continue;
      const match = /^<!-- wiki (.+) -->\r?\n([\s\S]*)$/.exec(raw);
      if (!match) throw new Failure('memory_conflict');
      const p: Page = { ...JSON.parse(match[1]!), content: match[2]!.trim() };
      if (p.kind !== kind || p.id !== id || pageId(p.session, kind, p.key) !== id || !Number.isSafeInteger(p.version) || p.version < 1
        || !p.content || p.content.length > 16000 || !Array.isArray(p.sources) || !p.sources.length
        || !p.sources.every(seq => Number.isSafeInteger(seq) && this.evidence(seq, p.session))) throw new Failure('memory_conflict');
      if (old && p.version === old.version + 1 && p.reason === '主人编辑文件'
        && fileText({ ...old, version: p.version, updated: p.updated, reason: p.reason, content: p.content }) === fileText(p)) {
        // A direct edit was normalized on disk just before a crash rolled back its SQLite transaction.
        transaction(this.db, () => save(this.db, p, false));
        changed = true;
        continue;
      }
      if (old) {
        if (fileText({ ...p, content: old.content }) !== fileText(old)) throw new Failure('memory_conflict');
        p.version++; p.updated = Date.now(); p.reason = '主人编辑文件';
      }
      transaction(this.db, () => {
        if (!old) {
          const latest = this.history(id)[0];
          if (latest) {
            if (fileText(latest) !== fileText(p)) throw new Failure('memory_conflict');
            this.db.prepare('INSERT INTO wiki_pages VALUES(?,?,?,?,0)').run(id, p.session, p.updated, JSON.stringify(p));
            return;
          }
        }
        save(this.db, p, false);
        if (old) replace(pathOf(root, kind, id), fileText(p));
      });
      changed = true;
    }
    for (const page of this.all()) if (!seen.has(page.id)) throw new Failure('memory_conflict');
    if (changed || rebuild) flushWiki(this.db, true);
  }
  draft(session: string, input: Record<string, unknown>, through: number): Page {
    const { kind, key, content, sources, version, reason } = input;
    if (!kinds.includes(kind as Page['kind']) || typeof key !== 'string' || !key.trim() || key !== key.trim() || key.length > 128
      || typeof content !== 'string' || !content.trim() || content.length > 16000 || typeof reason !== 'string' || !reason.trim() || reason.length > 300
      || !Array.isArray(sources) || !sources.length || !sources.every(seq => Number.isSafeInteger(seq) && seq > 0 && seq <= through && this.evidence(seq, session))) throw new Failure('invalid_memory_request');
    const id = pageId(session, String(kind), key), old = this.get(id);
    if ((old?.version ?? 0) !== version || (input.id !== undefined && input.id !== id)) throw new Failure('memory_conflict');
    if (kind === 'people' && !old && !sources.some(seq => this.store.record(seq)?.message.sender === key)) throw new Failure('invalid_memory_source');
    const group = this.store.record(sources[0])!.message.group;
    if (kind === 'groups' && (!group || group !== key)) throw new Failure('invalid_memory_source');
    return { id, session, key, kind: kind as Page['kind'], content: content.trim(), reason, version: Number(version) + 1,
      sources: [...new Set([...(old?.sources ?? []), ...sources])], updated: Date.now() };
  }
  commit(edits: Page[], epoch: number, advance?: () => void) {
    this.sync();
    transaction(this.db, () => {
      if (epoch !== this.state().epoch) throw new Failure('memory_conflict');
      let updated = Math.max(Date.now(), Number(this.db.prepare('SELECT max(updated) n FROM wiki_pages').get()?.n ?? 0) + 1);
      for (const page of edits) {
        const old = this.get(page.id);
        if ((old?.version ?? 0) + 1 !== page.version || !page.sources.every(seq => this.evidence(seq, page.session))) throw new Failure('memory_conflict');
        if (old?.content !== page.content || old.sources.length !== page.sources.length) save(this.db, { ...page, updated: updated++ }, true);
      }
      advance?.();
    });
    flushWiki(this.db);
  }
}
