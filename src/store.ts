import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { MediaCache } from './media-cache.js';
import { SegmentRepository } from './memory-segments.js';
import { dirname, join, basename } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import type { HistoryFilter, HistoryReader, ConversationView, TimelineItem, Message, ModelMessage, SendRecord, SendReceipt, Segment, Store, ToolCall, Turn, TurnDetail, TurnState, TurnView } from './contracts.js';
import { render, segmentText, messageKey } from './messages.js';
import { Failure } from './errors.js';
import { deleteData } from './data-deletion.js';
import type { DataCleanup } from './data-cleanup.js';

export class SqliteStore implements Store {
  private db: DatabaseSync;
  get database() { return this.db; }
  readonly media: MediaCache;
  readonly segments: SegmentRepository;
  constructor(path: string, private cleanups: Map<string, DataCleanup> = new Map()) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    const version = this.db.prepare('PRAGMA user_version').get()!;
    if (Number(version.user_version) > 1) { this.db.close(); throw new Failure('unsupported_database_version'); }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE,
        session TEXT NOT NULL, direction TEXT NOT NULL, source_seq INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_suppressed(seq INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS message_tombstones(key TEXT PRIMARY KEY);
      CREATE INDEX IF NOT EXISTS messages_session ON messages(session, seq);
      CREATE TABLE IF NOT EXISTS chat_sessions (session TEXT PRIMARY KEY,id TEXT NOT NULL UNIQUE,alias TEXT NOT NULL DEFAULT '',version INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY, message_key TEXT NOT NULL UNIQUE, state TEXT NOT NULL,
        reason TEXT NOT NULL, code TEXT, draft TEXT, protocol TEXT, updated INTEGER NOT NULL, plan TEXT
      );
      CREATE TABLE IF NOT EXISTS agent_runs (
        id TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE, through_seq INTEGER NOT NULL,
        started INTEGER NOT NULL, ended INTEGER, state TEXT NOT NULL, persona_revision TEXT
      );
      CREATE TABLE IF NOT EXISTS run_inputs (
        run_id TEXT REFERENCES agent_runs(id) ON DELETE CASCADE, turn_id TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS inputs_by_run ON run_inputs(run_id);
      CREATE TABLE IF NOT EXISTS sends (
        turn_id TEXT NOT NULL REFERENCES turns(id), part INTEGER NOT NULL,
        text TEXT NOT NULL, state TEXT NOT NULL, platform_id TEXT,
        PRIMARY KEY(turn_id, part)
      );
      CREATE TABLE IF NOT EXISTS tools (
        turn_id TEXT NOT NULL REFERENCES turns(id), call_id TEXT NOT NULL,
        name TEXT NOT NULL, arguments TEXT NOT NULL, state TEXT NOT NULL, result TEXT,
        PRIMARY KEY(turn_id, call_id)
      );
      PRAGMA user_version=1;
      UPDATE sends SET state='unknown' WHERE state='sending';
      UPDATE tools SET state='unknown' WHERE state='running';
      UPDATE turns SET state=CASE WHEN state='sending' OR EXISTS
        (SELECT 1 FROM tools WHERE tools.turn_id=turns.id AND tools.state='unknown') THEN 'unknown' ELSE 'cancelled' END,
        code='process_interrupted' WHERE state IN ('queued','running','sending');
      UPDATE agent_runs SET ended=unixepoch('subsec')*1000,
        state=CASE WHEN EXISTS (SELECT 1 FROM run_inputs i JOIN turns t ON t.id=i.turn_id
          WHERE i.run_id=agent_runs.id AND t.state='unknown') THEN 'unknown' ELSE 'cancelled' END WHERE ended IS NULL;
    `);
    if (!this.db.prepare('PRAGMA table_info(agent_runs)').all().some(column => column.name === 'persona_revision')) this.db.exec('ALTER TABLE agent_runs ADD COLUMN persona_revision TEXT');
    if (!this.db.prepare('PRAGMA table_info(chat_sessions)').all().some(column => column.name === 'display_name')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN display_name TEXT NOT NULL DEFAULT ''");
    }
    if (!this.db.prepare('PRAGMA table_info(turns)').all().some(column => column.name === 'plan')) this.db.exec('ALTER TABLE turns ADD COLUMN plan TEXT');
    if (!this.db.prepare('PRAGMA table_info(sends)').all().some(column => column.name === 'reference')) this.db.exec('ALTER TABLE sends ADD COLUMN reference TEXT');
    if (!this.db.prepare('PRAGMA table_info(sends)').all().some(column => column.name === 'receipt_data')) this.db.exec('ALTER TABLE sends ADD COLUMN receipt_data TEXT');
    this.db.exec("CREATE INDEX IF NOT EXISTS messages_platform_index ON messages(session,json_extract(payload,'$.metadata.index')); CREATE INDEX IF NOT EXISTS sends_reference ON sends(reference);");
    this.segments = new SegmentRepository(this.db);
    this.media = new MediaCache(this.db, path === ':memory:' ? undefined : join(dirname(path), 'media', basename(path)));
    for (const row of this.db.prepare('SELECT DISTINCT session FROM messages').all()) this.ensureConversation(String(row.session));
  }
  private ensureConversation(session: string) {
    this.db.prepare('INSERT OR IGNORE INTO chat_sessions(session,id) VALUES (?,?)').run(session, createHash('sha256').update(session).digest('hex'));
  }
  close(): void { this.db.close(); }
  private resolveReferences(message: Message): Message {
    const resolve = (parts: Segment[], depth = 0): Segment[] => parts.map(part => {
      if (depth > 4) return { type: 'unsupported', kind: '嵌套引用' };
      if (part.type === 'bundle') return { ...part, items: part.items.map(item => ({ ...item, segments: resolve(item.segments, depth + 1) })) };
      if (part.type !== 'reply') return part;
      if (this.db.prepare('SELECT 1 FROM message_tombstones WHERE key=?').get(messageKey(message.session, part.messageId))) return { type: 'reply', messageId: part.messageId, unavailable: true };
      const row = this.db.prepare(`SELECT seq,payload,direction FROM messages WHERE session=? AND direction='in'
        AND (json_extract(payload,'$.metadata.index')=? OR json_extract(payload,'$.id')=?) ORDER BY seq DESC LIMIT 1`).get(message.session, part.messageId, part.messageId)
        ?? this.db.prepare(`SELECT m.seq,m.payload,m.direction,s.text AS quote_text FROM messages m JOIN turns t ON m.key='reply:'||t.id OR json_extract(m.payload,'$.turn')=t.id
          JOIN sends s ON s.turn_id=t.id AND (json_extract(m.payload,'$.part') IS NULL OR s.part=json_extract(m.payload,'$.part')) WHERE m.session=? AND s.state='sent' AND (s.reference=? OR s.platform_id=?) LIMIT 1`).get(message.session, part.messageId, part.messageId)
        ?? this.db.prepare("SELECT seq,payload,direction FROM messages WHERE session=? AND direction='out' AND json_extract(payload,'$.reference')=? LIMIT 1").get(message.session, part.messageId);
      // A reference cannot point forward, even if a matching ID arrives during a tool call.
      if (row && (!this.sourceAllowed(Number(row.seq)) || (message.seq && Number(row.seq) >= message.seq))) return { type: 'reply', messageId: part.messageId, unavailable: true };
      const source = row ? JSON.parse(String(row.payload)) : undefined;
      return { ...part, ...(row ? { seq: Number(row.seq), sender: row.direction === 'in' ? source.sender : message.account,
        name: row.direction === 'in' ? source.name : '小狼' } : {}),
        segments: part.segments?.length ? resolve(part.segments, depth + 1) : source ? row!.direction === 'in'
          ? resolve((source.segments as Segment[]).filter(p => p.type !== 'reply'), depth + 1) : [{ type: 'text', text: String(row?.quote_text ?? source.text ?? '').slice(0, 50000) }] : undefined };
    });
    return { ...message, segments: resolve(message.segments) };
  }
  records(query: { after?: number; newest?: boolean; before?: number; fence?: number; session?: string; limit: number; incoming?: boolean }) {
    const ascending = query.after !== undefined && !query.newest;
    const rows = this.db.prepare(`SELECT seq,key,direction,session,payload,source_seq FROM messages WHERE seq>? AND seq<?
      AND (? IS NULL OR (direction='in' AND seq<?) OR (direction='out' AND source_seq<?))
      AND (? IS NULL OR session=?) AND (?=0 OR direction='in') ORDER BY seq ${ascending ? 'ASC' : 'DESC'} LIMIT ?`)
      .all(query.after ?? 0, query.before ?? Number.MAX_SAFE_INTEGER, query.fence ?? null, query.fence ?? null, query.fence ?? null,
        query.session ?? null, query.session ?? null, query.incoming ? 1 : 0, Math.min(500, Math.max(1, query.limit)));
    return (ascending ? rows : rows.reverse()).flatMap(row => {
      const source = row.direction === 'in' ? row : this.db.prepare('SELECT seq,payload FROM messages WHERE seq=?').get(Number(row.source_seq));
      if (!source) return [];
      const message = this.resolveReferences({ ...JSON.parse(String(source.payload)), seq: Number(source.seq) });
      const outbound = row.direction === 'out' ? JSON.parse(String(row.payload)) as { text: string; sentAt?: number } : undefined;
      if (typeof outbound?.sentAt === 'number') message.time = outbound.sentAt;
      // A reply remembers whether it was summoned or volunteered, so later judgements can tell the two apart.
      const reason = row.direction === 'out' ? this.db.prepare('SELECT reason FROM turns WHERE message_key=?').get(message.key)?.reason : undefined;
      return [{ seq: Number(row.seq), direction: row.direction as 'in' | 'out', session: String(row.session), message,
        text: outbound ? String(outbound.text) : render(message),
        ...(outbound ? { sentAt: outbound.sentAt, reminder: String(row.key).startsWith('reminder:') } : {}), ...(reason ? { reason: String(reason) } : {}) }];
    });
  }
  record(seq: number) { return this.records({ after: seq - 1, before: seq + 1, limit: 1 })[0]; }
  sourceAllowed(seq: number) {
    return !!this.db.prepare(`SELECT 1 FROM messages m WHERE seq=? AND NOT EXISTS
      (SELECT 1 FROM memory_suppressed s WHERE s.seq=m.seq OR s.seq=m.source_seq)`).get(seq);
  }
  searchText(session: string, terms: string[], before: number, limit: number, sender?: string, filter: HistoryFilter = {}): number[] {
    const conditions = ['session=?', 'seq<?', 'NOT EXISTS (SELECT 1 FROM memory_suppressed s WHERE s.seq=messages.seq OR s.seq=messages.source_seq)'];
    const params: (string | number)[] = [session, before];
    for (const term of terms) {
      conditions.push("json_extract(payload,'$.text') LIKE ? ESCAPE '\\'");
      params.push(`%${term.replace(/[\\%_]/g, char => '\\' + char)}%`);
    }
    if (sender) { conditions.push("direction='in' AND json_extract(payload,'$.sender')=?"); params.push(sender); }
    if (filter.direction) { conditions.push('direction=?'); params.push(filter.direction); }
    const time = "CASE WHEN direction='in' THEN json_extract(payload,'$.time') ELSE json_extract(payload,'$.sentAt') END";
    if (filter.fromTime !== undefined) { conditions.push(time + '>=?'); params.push(filter.fromTime); }
    if (filter.toTime !== undefined) { conditions.push(time + '<=?'); params.push(filter.toTime); }
    return this.db.prepare(`SELECT seq FROM messages WHERE ${conditions.join(' AND ')} ORDER BY seq DESC LIMIT ?`)
      .all(...params, Math.min(50, Math.max(1, limit))).map(row => Number(row.seq));
  }
  sessionSeqs(session: string, from: number, through: number): number[] {
    return this.db.prepare('SELECT seq FROM messages WHERE session=? AND seq BETWEEN ? AND ? ORDER BY seq').all(session, from, through).map(row => Number(row.seq));
  }
  sessions(): { session: string; last: number }[] {
    return this.db.prepare('SELECT session,MAX(seq) last FROM messages GROUP BY session ORDER BY last DESC').all()
      .map(row => ({ session: String(row.session), last: Number(row.last) }));
  }
  rangeStart(session: string, count: number): number | undefined {
    const row = this.db.prepare('SELECT seq FROM messages WHERE session=? ORDER BY seq DESC LIMIT 1 OFFSET ?').get(session, Math.max(0, count - 1))
      ?? this.db.prepare('SELECT MIN(seq) seq FROM messages WHERE session=?').get(session);
    return row?.seq === null || row?.seq === undefined ? undefined : Number(row.seq);
  }
  deleteData(input: unknown) {
    const result = deleteData(this.db, input, this.cleanups.values());
    try { this.media.sweep(); } catch { /* Already committed. The daily cleanup retries orphaned files. */ }
    return result;
  }
  admit(message: Message): Message | undefined {
    if (this.db.prepare('SELECT 1 FROM message_tombstones WHERE key=?').get(message.key)) return;
    if (message.metadata?.index) {
      if (this.db.prepare("SELECT 1 FROM messages WHERE session=? AND direction='in' AND json_extract(payload,'$.metadata.index')=?").get(message.session, message.metadata.index)) return;
      const previous = this.db.prepare("SELECT json_extract(payload,'$.metadata.index') idx FROM messages WHERE key=?").get(message.key);
      if (previous?.idx && previous.idx !== message.metadata.index) message = { ...message, key: messageKey(message.session, JSON.stringify([message.id, message.metadata.index])) };
      if (this.db.prepare('SELECT 1 FROM message_tombstones WHERE key=?').get(message.key)) return;
    }
    this.ensureConversation(message.session);
    const result = this.db.prepare('INSERT OR IGNORE INTO messages(key,session,direction,source_seq,payload) VALUES (?,?,\'in\',0,?)')
      .run(message.key, message.session, JSON.stringify(message));
    if (result.changes && !message.group && message.name.trim() && message.name !== message.sender) {
      this.db.prepare('UPDATE chat_sessions SET display_name=? WHERE session=?').run(message.name, message.session);
    }
    return Number(result.changes) ? this.resolveReferences({ ...message, seq: Number(result.lastInsertRowid) }) : undefined;
  }
  history(message: Message, limit: number): ModelMessage[] {
    if (limit <= 0) return [];
    // Legacy payloads may include private model reasoning and plugin calls.
    return this.records({ session: message.session, fence: message.seq, limit })
      .filter(row => this.sourceAllowed(row.seq))
      .map(row => ({ role: row.direction === 'in' ? 'user' : 'assistant', content: row.text }));
  }
  createTurn(message: Message, reason: string, observation?: Turn['observation']): Turn {
    const id = observation?.inputs[0] === message.seq ? observation.id : randomUUID();
    this.db.prepare("INSERT INTO turns(id,message_key,state,reason,updated) VALUES (?,?,'queued',?,?)")
      .run(id, message.key, reason, Date.now());
    return { id, message, reason, observation };
  }
  state(id: string, state: TurnState, code?: string): void {
    this.db.prepare('UPDATE turns SET state=?,code=?,updated=? WHERE id=?').run(state, code ?? null, Date.now(), id);
  }
  draft(id: string, text: string, protocol: ModelMessage[]): void {
    this.db.prepare('UPDATE turns SET draft=?,protocol=?,updated=? WHERE id=?').run(text, JSON.stringify(protocol), Date.now(), id);
  }
  startRun(turns: Turn[], through: number, personaRevision?: string): void {
    const id = turns[0]!.id;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("INSERT INTO agent_runs(id,through_seq,started,state,persona_revision) VALUES(?,?,?,'running',?)").run(id, through, Date.now(), personaRevision ?? null);
      const input = this.db.prepare('INSERT INTO run_inputs VALUES(?,?,?)');
      for (const turn of turns) {
        input.run(id, turn.id, turn.message.seq);
        this.state(turn.id, 'running');
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  finishRun(id: string, state: TurnState): void {
    this.db.prepare('UPDATE agent_runs SET state=?,ended=? WHERE id=?').run(state, Date.now(), id);
  }
  inspectRun(turn: string) {
    return this.db.prepare('SELECT r.* FROM agent_runs r JOIN run_inputs i ON r.id=i.run_id WHERE i.turn_id=?').get(turn);
  }
  prepareSend(id: string, parts: string[], offset = 0): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const statement = this.db.prepare('INSERT INTO sends(turn_id,part,text,state) VALUES (?,?,?,\'pending\')');
      parts.forEach((text, part) => statement.run(id, offset + part, text));
      this.state(id, 'sending');
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  sendState(id: string, part: number, state: SendRecord['state'], platformId?: string): void {
    this.db.prepare('UPDATE sends SET state=?,platform_id=? WHERE turn_id=? AND part=?').run(state, platformId ?? null, id, part);
  }
  saveReceipt(turn: string, part: number, receipt: SendReceipt): void {
    this.db.prepare('UPDATE sends SET reference=COALESCE(?,reference),receipt_data=? WHERE turn_id=? AND part=?').run(receipt.reference ?? null, JSON.stringify(receipt), turn, part);
  }
  delivered(turn: Turn, text: string, protocol: ModelMessage[], platformIds: string[]): void {
    this.db.prepare('INSERT INTO messages(key,session,direction,source_seq,payload) VALUES (?,?,\'out\',?,?) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload')
      .run(`reply:${turn.id}`, turn.message.session, turn.message.seq, JSON.stringify({ text, protocol, platformIds, sentAt: Date.now() }));
  }
  pushDelivered(source: number, execution: string, text: string, receipt: string, time: number, reference?: string): void {
    const row = this.db.prepare("SELECT session FROM messages WHERE seq=? AND direction='in'").get(source);
    if (!row) throw new Failure('reminder_source_missing');
    this.db.prepare("INSERT OR IGNORE INTO messages(key,session,direction,source_seq,payload) VALUES (?,?,'out',?,?)")
      .run(`reminder:${execution}`, String(row.session), source, JSON.stringify({ text, protocol: [{ role: 'assistant', content: text }], platformIds: [receipt], sentAt: time, reference }));
  }
  confirmSend(turn: Turn, part: number, platformId: string, text: string, protocol: ModelMessage[], platformIds: string[]): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.sendState(turn.id, part, 'sent', platformId);
      // Each confirmed bubble gets its own place in the timeline, even across several actions.
      const key = `reply:${turn.id}${part ? ':' + part : ''}`;
      this.db.prepare("INSERT INTO messages(key,session,direction,source_seq,payload) VALUES(?,?,'out',?,?)")
        .run(key, turn.message.session, turn.message.seq, JSON.stringify({ turn: turn.id, part, text, protocol, platformIds, sentAt: Date.now() }));
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  toolStart(turn: string, call: ToolCall): void {
    this.db.prepare('INSERT INTO tools(turn_id,call_id,name,arguments,state) VALUES (?,?,?,?,\'running\')')
      .run(turn, call.id, call.function.name, call.function.name.startsWith('wiki_') ? '{}' : call.function.arguments);
  }
  toolEnd(turn: string, call: string, state: string, result: string): void {
    this.db.prepare("UPDATE tools SET state=?,result=CASE WHEN substr(name,1,5)='wiki_' THEN NULL ELSE ? END WHERE turn_id=? AND call_id=?").run(state, result, turn, call);
  }
  prepareFeedback(turn: string, text: string): boolean {
    // Reserved part -1 is a diagnostic notice, never an assistant answer in model history.
    // Claim once durably, and never append a notice after any normal send intent exists.
    const result = this.db.prepare(`INSERT INTO sends(turn_id,part,text,state)
      SELECT ?,-1,?,'sending' WHERE NOT EXISTS (SELECT 1 FROM sends WHERE turn_id=?)
      ON CONFLICT(turn_id,part) DO NOTHING`).run(turn, text, turn);
    return Number(result.changes) === 1;
  }
  inspectTurn(id: string) { return this.db.prepare('SELECT * FROM turns WHERE id=?').get(id); }
  inspectSends(id: string) { return this.db.prepare('SELECT * FROM sends WHERE turn_id=? ORDER BY part').all(id); }
  inspectTools(id: string) { return this.db.prepare('SELECT * FROM tools WHERE turn_id=?').all(id); }
  private conversationView(row: Record<string, unknown>): ConversationView {
    const message = JSON.parse(String(row.source)) as Message;
    const payload = JSON.parse(String(row.payload));
    const body = row.direction === 'in' ? segmentText(message.segments, false) : String(payload.text ?? '');
    return { id: String(row.id), alias: String(row.alias), version: Number(row.version), scope: message.group ? 'group' : 'private',
      recipient: message.group ?? message.sender, name: String(row.display_name || (message.group ? `群聊 ${message.group}` : message.name)),
      platform: message.platform, account: message.account, lastSeq: Number(row.seq), preview: body.slice(0, 120), messages: Number(row.total) };
  }
  private conversationRows() {
    return `WITH latest AS (SELECT session,MAX(seq) AS seq,COUNT(*) AS total FROM messages GROUP BY session)
      SELECT c.id,c.alias,c.version,c.display_name,m.seq,m.direction,m.payload,s.payload AS source,l.total
      FROM latest l JOIN chat_sessions c ON c.session=l.session JOIN messages m ON m.seq=l.seq
      JOIN messages s ON s.seq=CASE WHEN m.direction='in' THEN m.seq ELSE m.source_seq END`;
  }
  conversations(query = '', scope = '', before?: number): Awaited<ReturnType<HistoryReader['conversations']>> {
    if (typeof query !== 'string' || query.length > 200 || !['', 'group', 'private'].includes(scope) || (before !== undefined && (!Number.isSafeInteger(before) || before < 1))) throw new Failure('invalid_history_query');
    const rows = this.db.prepare(this.conversationRows() + ` WHERE (? IS NULL OR m.seq<?)
      AND (?='' OR CASE WHEN json_extract(s.payload,'$.group') IS NULL THEN 'private' ELSE 'group' END=?)
      AND (?='' OR instr(lower(c.alias||' '||c.display_name||' '||COALESCE(json_extract(s.payload,'$.group'),'')||' '||json_extract(s.payload,'$.sender')||' '||json_extract(s.payload,'$.name')),lower(?))>0)
      ORDER BY m.seq DESC LIMIT 51`).all(before ?? null, before ?? null, scope, scope, query.trim(), query.trim());
    const items = rows.slice(0, 50).map(row => this.conversationView(row));
    return { items, next: rows.length > 50 ? items.at(-1)!.lastSeq : null };
  }
  cacheConversationName(id: string, name: string): void {
    if (!/^[a-f0-9]{64}$/.test(id) || typeof name !== 'string' || !name.trim() || name.length > 100 || /[\r\n\0]/.test(name)) return;
    this.db.prepare('UPDATE chat_sessions SET display_name=? WHERE id=? AND display_name!=?').run(name.trim(), id, name.trim());
  }
  /** Owner-initiated text export. Exclude metadata, attachment links, quoted payloads and tool traces. Message text is verbatim. */
  exportText(id: string, from: number, until: number) {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from < 0 || until <= from || until > 8640000000000000) throw new Failure('invalid_conversation_request');
    const { session } = this.conversation(id);
    const rows = this.db.prepare(`SELECT direction, json_extract(payload,'$.sender') AS sender, json_extract(payload,'$.text') AS body,
      CASE WHEN direction='in' THEN json_extract(payload,'$.time') ELSE json_extract(payload,'$.sentAt') END AS stamp
      FROM messages WHERE session=? AND stamp>=? AND stamp<? AND json_extract(payload,'$.metadata.author.bot') IS NOT 1
      AND NOT EXISTS (SELECT 1 FROM memory_suppressed WHERE seq=messages.seq OR seq=messages.source_seq) ORDER BY seq`);
    const speakers = new Map<string, string>(), lines: string[] = [];
    let size = 0;
    for (const row of rows.iterate(session, from, until)) {
      if (typeof row.body !== 'string' || !row.body.trim()) continue;
      const speaker = String(row.sender);
      if (row.direction === 'in' && !speakers.has(speaker)) speakers.set(speaker, '发言人' + (speakers.size + 1));
      const line = JSON.stringify({ time: new Date(Number(row.stamp)).toISOString(), speaker: row.direction === 'out' ? '小狼' : speakers.get(speaker), text: row.body });
      size += Buffer.byteLength(line) + 1;
      if (size > 4 * 1024 * 1024) throw new Failure('export_too_large');
      lines.push(line);
    }
    return { count: lines.length, text: lines.join('\n') };
  }
  private conversation(id: string): { session: string; view: ConversationView } {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Failure('invalid_history_query');
    const row = this.db.prepare(this.conversationRows() + ' WHERE c.id=?').get(id);
    const entry = this.db.prepare('SELECT session FROM chat_sessions WHERE id=?').get(id);
    if (!row || !entry) throw new Failure('conversation_not_found');
    return { session: String(entry.session), view: this.conversationView(row) };
  }
  renameConversation(id: string, alias: string, version: number): ConversationView {
    if (typeof alias !== 'string' || alias.length > 80 || /[\r\n\0]/.test(alias) || !Number.isSafeInteger(version) || version < 0) throw new Failure('invalid_conversation_request');
    this.conversation(id);
    if (!this.db.prepare('UPDATE chat_sessions SET alias=?,version=version+1 WHERE id=? AND version=?').run(alias.trim(), id, version).changes) throw new Failure('conversation_conflict');
    return this.conversation(id).view;
  }
  message(id: string, seq: number): ReturnType<HistoryReader['message']> {
    if (!Number.isSafeInteger(seq) || seq < 1) throw new Failure('invalid_history_query');
    const conversation = this.conversation(id), record = this.record(seq);
    if (!record || record.session !== conversation.session || record.direction !== 'in') throw new Failure('message_not_found');
    const turn = this.db.prepare('SELECT id,state,reason FROM turns WHERE message_key=?').get(record.message.key);
    return { message: record.message, ...(turn ? { turn: { id: String(turn.id), state: String(turn.state), reason: String(turn.reason) } } : {}) };
  }
  timeline(id: string, before?: number): Awaited<ReturnType<HistoryReader['timeline']>> {
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw new Failure('invalid_history_query');
    const conversation = this.conversation(id);
    const rows = this.db.prepare(`SELECT m.seq,m.key,m.direction,m.payload,s.payload AS source,t.id AS turn_id,t.state,t.reason,t.updated,
      f.text AS feedback,f.state AS feedback_state FROM messages m
      JOIN messages s ON s.seq=CASE WHEN m.direction='in' THEN m.seq ELSE m.source_seq END
      LEFT JOIN turns t ON (m.direction='in' AND t.message_key=m.key) OR (m.direction='out' AND (m.key='reply:'||t.id OR json_extract(m.payload,'$.turn')=t.id))
      LEFT JOIN sends f ON m.direction='in' AND f.turn_id=t.id AND f.part=-1
      WHERE m.session=? AND m.seq<? ORDER BY m.seq DESC LIMIT 51`).all(conversation.session, before ?? Number.MAX_SAFE_INTEGER);
    const selected = rows.slice(0, 50);
    const items: TimelineItem[] = selected.reverse().map(row => {
      const message = this.resolveReferences(JSON.parse(String(row.source)) as Message), payload = JSON.parse(String(row.payload));
      const incoming = row.direction === 'in';
      const knownName = incoming ? this.db.prepare(`SELECT json_extract(payload,'$.name') AS name FROM messages
        WHERE session=? AND direction='in' AND json_extract(payload,'$.sender')=?
        AND trim(json_extract(payload,'$.name'))!='' AND json_extract(payload,'$.name')!=json_extract(payload,'$.sender')
        ORDER BY seq DESC LIMIT 1`).get(conversation.session, message.sender)?.name : undefined;
      return { ...(incoming ? { key: message.key } : {}), seq: Number(row.seq), direction: incoming ? 'in' : 'out', time: incoming ? message.time : Number(payload.sentAt ?? row.updated ?? message.time),
        sender: incoming ? message.sender : message.account, name: incoming ? String(knownName ?? message.name) : '小狼',
        text: incoming ? message.text : String(payload.text ?? ''), segments: incoming ? message.segments : [],
        kind: incoming ? 'message' : String(row.key).startsWith('reminder:') ? 'reminder' : 'reply',
        ...(!incoming && row.turn_id ? { parts: payload.turn ? [String(payload.text)] : this.db.prepare("SELECT text FROM sends WHERE turn_id=? AND part>=0 AND state='sent' ORDER BY part").all(String(row.turn_id)).map(part => String(part.text)) } : {}),
        ...(row.turn_id ? { turn: { id: String(row.turn_id), state: String(row.state), reason: String(row.reason) } } : {}),
        ...(row.feedback ? { feedback: { text: String(row.feedback), state: String(row.feedback_state) } } : {}) };
    });
    return { conversation: conversation.view, items, next: rows.length > 50 ? items[0]!.seq : null };
  }
  counts(): Record<string, number> {
    return Object.fromEntries(this.db.prepare('SELECT state,count(*) AS count FROM turns GROUP BY state').all().map(row => [String(row.state), Number(row.count)]));
  }
  private view(row: Record<string, unknown>, maximum: number): TurnView {
    const message = JSON.parse(String(row.payload)) as Message;
    const delivered = row.delivered ? JSON.parse(String(row.delivered)) as { text: string } : undefined;
    const input = message.text;
    const reply = delivered ? this.db.prepare("SELECT text FROM sends WHERE turn_id=? AND part>=0 AND state='sent' ORDER BY part")
      .all(String(row.id)).map(item => String(item.text)).join('\n') || delivered.text : '';
    const trim = (text: string) => Array.from(text).slice(0, maximum).join('');
    return { ...(row.plan ? { plan: JSON.parse(String(row.plan)) as TurnView['plan'] } : {}), id: String(row.id), seq: Number(row.seq), state: String(row.state), reason: String(row.reason),
      errorCode: row.code === null ? null : String(row.code), received: message.time, updated: Number(row.updated),
      scope: message.group ? 'group' : 'private', sender: message.name, group: message.group,
      input: trim(input), reply: trim(reply), inputTruncated: Array.from(input).length > maximum, replyTruncated: Array.from(reply).length > maximum };
  }
  recent(limit = 25, before?: number, failures = false): ReturnType<HistoryReader['recent']> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (before !== undefined && (!Number.isSafeInteger(before) || before < 1))) throw new Failure('invalid_history_query');
    const rows = this.db.prepare(`SELECT t.id,t.state,t.reason,t.code,t.updated,t.plan,m.seq,m.payload,o.payload AS delivered
      FROM turns t JOIN messages m ON m.key=t.message_key LEFT JOIN messages o ON o.key='reply:'||t.id
      WHERE (? IS NULL OR m.seq<?) AND (?=0 OR t.state IN ('failed','unknown','expired','cancelled'))
      ORDER BY m.seq DESC LIMIT ?`).all(before ?? null, before ?? null, failures ? 1 : 0, limit + 1);
    const items = rows.slice(0, limit).map(row => this.view(row, 500));
    return { items, next: rows.length > limit ? items.at(-1)!.seq : null };
  }
  detail(id: string): TurnDetail | undefined {
    const row = this.db.prepare(`SELECT t.id,t.state,t.reason,t.code,t.updated,t.plan,m.seq,m.payload,o.payload AS delivered
      FROM turns t JOIN messages m ON m.key=t.message_key LEFT JOIN messages o ON o.key='reply:'||t.id WHERE t.id=?`).get(id);
    if (!row) return;
    const run = this.inspectRun(id);
    return { ...this.view(row, 10000),
      ...(run ? { run: { id: String(run.id), ...(run.persona_revision ? { personaRevision: String(run.persona_revision) } : {}), through: Number(run.through_seq), state: String(run.state),
        started: Number(run.started), ended: run.ended === null ? null : Number(run.ended),
        inputs: this.db.prepare('SELECT seq FROM run_inputs WHERE run_id=? ORDER BY seq').all(run.id!).map(input => Number(input.seq)) } } : {}),
      sends: this.db.prepare('SELECT part,text,state,platform_id FROM sends WHERE turn_id=? ORDER BY part').all(id)
        .map(send => ({ part: Number(send.part) < 0 ? 1 : Number(send.part) + 1, kind: Number(send.part) < 0 ? 'feedback' as const : 'reply' as const,
          text: Array.from(String(send.text)).slice(0, 4000).join(''), state: String(send.state), receipt: send.platform_id === null ? null : String(send.platform_id) })),
      tools: this.db.prepare('SELECT name,state FROM tools WHERE turn_id=COALESCE((SELECT run_id FROM run_inputs WHERE turn_id=?),?) ORDER BY rowid').all(id,id).map(tool => ({ name: String(tool.name), state: String(tool.state) })),
    };
  }
}
