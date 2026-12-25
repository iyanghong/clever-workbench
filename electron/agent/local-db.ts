import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentMessage,
  AgentSession,
  AgentSessionSummary,
  AgentToolCallRecord,
} from '../../src/agent-types';

const MAX_TOOL_OUTPUT_BYTES = 64 * 1024;
const MAX_MESSAGE_CONTENT_CHARS = 500_000;

export type StoredChunk = {
  sourceHash?: string;
  locatorJson?: string;
  id: string;
  kind: 'document' | 'ledger' | 'task' | 'guidance';
  objectId: string;
  systemId: string | null;
  title: string;
  section: string;
  content: string;
  contentHash: string;
  updatedAt: number;
};

function sanitizeToolCalls(toolCalls?: AgentToolCallRecord[]): AgentToolCallRecord[] | undefined {
  if (!toolCalls?.length) return undefined;
  return toolCalls.map((tc) => {
    if (tc.output === undefined) return tc;
    const raw = typeof tc.output === 'string' ? tc.output : JSON.stringify(tc.output);
    if (Buffer.byteLength(raw, 'utf8') <= MAX_TOOL_OUTPUT_BYTES) return tc;
    const clipped = raw.slice(0, 20_000) + '\n…（结果已按安全上限截断）';
    return { ...tc, output: clipped, truncated: true };
  });
}

function rowToSummary(row: Record<string, unknown>): AgentSessionSummary {
  return {
    id: String(row.id),
    title: String(row.title),
    providerId: row.providerId === null ? null : String(row.providerId),
    model: String(row.model ?? ''),
    compactedSummary: row.compactedSummary === null ? null : String(row.compactedSummary),
    compactedCount: Number(row.compactedCount ?? 0),
    messageCount: Number(row.messageCount ?? 0),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

function turnJson({ timeline, usage, attachments, toolContext }: AgentMessage) {
  return JSON.stringify({ timeline, usage, attachments, toolContext });
}
function rowToMessage(row: Record<string, unknown>): AgentMessage {
  return {
    id: String(row.id),
    sessionId: String(row.sessionId),
    role: row.role === 'user' ? 'user' : 'assistant',
    content: String(row.content ?? ''),
    ...JSON.parse(String(row.turnJson || '{}')),
    pageContext: row.pageContextJson ? JSON.parse(String(row.pageContextJson)) : null,
    mountedContexts: row.mountedContextsJson
      ? JSON.parse(String(row.mountedContextsJson))
      : undefined,
    scopeLocked: row.scopeLocked ? Boolean(row.scopeLocked) : undefined,
    citations: row.citationsJson ? JSON.parse(String(row.citationsJson)) : undefined,
    toolCalls: row.toolCallsJson ? JSON.parse(String(row.toolCallsJson)) : undefined,
    approvals: row.approvalsJson ? JSON.parse(String(row.approvalsJson)) : undefined,
    uiCards: row.uiCardsJson ? JSON.parse(String(row.uiCardsJson)) : undefined,
    status: row.status ? (String(row.status) as AgentMessage['status']) : undefined,
    error: row.error ? String(row.error) : undefined,
    createdAt: Number(row.createdAt),
  };
}

export class AgentLocalDb {
  private db: DatabaseSync;
  private directory: string;
  private ftsEnabled = true;

  constructor(directory: string) {
    this.directory = directory;
    this.db = this.openDb(directory);
  }

  get filePath(): string {
    return path.join(this.directory, 'agent-local.sqlite');
  }

  private openDb(directory: string): DatabaseSync {
    fs.mkdirSync(directory, { recursive: true });
    const db = new DatabaseSync(path.join(directory, 'agent-local.sqlite'));
    db.exec(`
      PRAGMA trusted_schema=OFF;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA foreign_keys=ON;

      CREATE TABLE IF NOT EXISTS agent_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        providerId TEXT,
        model TEXT NOT NULL,
        compactedSummary TEXT,
        compactedCount INTEGER NOT NULL DEFAULT 0,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_messages (
        id TEXT PRIMARY KEY,
        sessionId TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('user','assistant')),
        content TEXT NOT NULL,
        pageContextJson TEXT,
        mountedContextsJson TEXT,
        scopeLocked INTEGER NOT NULL DEFAULT 0,
        citationsJson TEXT,
        toolCallsJson TEXT,
        approvalsJson TEXT,
        uiCardsJson TEXT,
        status TEXT,
        error TEXT,
        createdAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS agent_messages_session_seq ON agent_messages(sessionId, seq);

      CREATE TABLE IF NOT EXISTS knowledge_chunks (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('document','ledger','task','guidance')),
        objectId TEXT NOT NULL,
        systemId TEXT,
        title TEXT NOT NULL,
        section TEXT NOT NULL,
        content TEXT NOT NULL,
        contentHash TEXT NOT NULL,
        updatedAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS knowledge_chunks_obj ON knowledge_chunks(kind, objectId);
      CREATE INDEX IF NOT EXISTS knowledge_chunks_sys ON knowledge_chunks(systemId);

      CREATE TABLE IF NOT EXISTS knowledge_vectors (
        chunkId TEXT PRIMARY KEY REFERENCES knowledge_chunks(id) ON DELETE CASCADE,
        model TEXT NOT NULL,
        dims INTEGER NOT NULL,
        vector BLOB NOT NULL,
        updatedAt INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS knowledge_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    const columns = db.prepare('PRAGMA table_info(knowledge_chunks)').all();
    for (const key of ['sourceHash', 'locatorJson'])
      if (!columns.some((col) => col.name === key))
        db.exec('ALTER TABLE knowledge_chunks ADD COLUMN ' + key + ' TEXT');
    const msgCols = new Set(
      (db.prepare('PRAGMA table_info(agent_messages)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!msgCols.has('turnJson')) db.exec('ALTER TABLE agent_messages ADD COLUMN turnJson TEXT');
    // A crash cannot leave interactive controls awaiting a process that no longer exists.
    for (const row of db.prepare("SELECT * FROM agent_messages WHERE status='streaming'").all()) {
      const msg = rowToMessage(row);
      for (const block of msg.timeline ?? [])
        if (block.kind === 'ask' && block.card.status === 'pending')
          block.card.status = 'cancelled';
      for (const card of msg.approvals ?? [])
        if (card.status === 'pending') card.status = 'rejected';
      for (const tc of msg.toolCalls ?? [])
        if (tc.status === 'running' || tc.status === 'waiting_approval') tc.status = 'rejected';
      db.prepare(
        "UPDATE agent_messages SET status='stopped',turnJson=?,approvalsJson=?,toolCallsJson=? WHERE id=?",
      ).run(
        turnJson(msg),
        JSON.stringify(msg.approvals ?? []),
        JSON.stringify(msg.toolCalls ?? []),
        msg.id,
      );
    }
    if (!msgCols.has('mountedContextsJson')) {
      db.exec('ALTER TABLE agent_messages ADD COLUMN mountedContextsJson TEXT');
    }
    if (!msgCols.has('scopeLocked')) {
      db.exec('ALTER TABLE agent_messages ADD COLUMN scopeLocked INTEGER NOT NULL DEFAULT 0');
    }
    if (!msgCols.has('citationsJson')) {
      db.exec('ALTER TABLE agent_messages ADD COLUMN citationsJson TEXT');
    }
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_chunks_fts USING fts5(
          chunkId UNINDEXED,
          title,
          section,
          content,
          tokenize='trigram'
        );
      `);
      this.ftsEnabled = true;
    } catch {
      this.ftsEnabled = false;
    }
    return db;
  }

  reopen(directory: string) {
    this.close();
    this.directory = directory;
    this.db = this.openDb(directory);
  }

  close() {
    try {
      this.db.close();
    } catch {
      /* Already closed. */
    }
  }

  // ---- Sessions ----

  listSessions(query?: string): AgentSessionSummary[] {
    const q = typeof query === 'string' ? query.trim() : '';
    const rows = q
      ? (this.db
          .prepare(
            `SELECT s.*, (SELECT count(*) FROM agent_messages m WHERE m.sessionId=s.id) AS messageCount
             FROM agent_sessions s
             WHERE lower(s.title) LIKE lower(?) ESCAPE '\\'
             ORDER BY s.updatedAt DESC, s.createdAt DESC`,
          )
          .all(`%${q.replace(/[\\%_]/g, '\\$&')}%`) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT s.*, (SELECT count(*) FROM agent_messages m WHERE m.sessionId=s.id) AS messageCount
             FROM agent_sessions s
             ORDER BY s.updatedAt DESC, s.createdAt DESC`,
          )
          .all() as Record<string, unknown>[]);
    return rows.map(rowToSummary);
  }

  getSession(id: string): AgentSession {
    if (typeof id !== 'string' || !id || id.length > 64) throw new Error('对话会话标识无效。');
    const row = this.db
      .prepare(
        `SELECT s.*, (SELECT count(*) FROM agent_messages m WHERE m.sessionId=s.id) AS messageCount
         FROM agent_sessions s WHERE s.id=?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error('对话会话不存在。');
    const messages = (
      this.db
        .prepare('SELECT * FROM agent_messages WHERE sessionId=? ORDER BY seq ASC, createdAt ASC')
        .all(id) as Record<string, unknown>[]
    ).map(rowToMessage);
    return { ...rowToSummary(row), messages };
  }

  createSession(input?: {
    providerId?: string | null;
    model?: string;
    title?: string;
  }): AgentSession {
    const id = randomUUID();
    const now = Date.now();
    const title = (input?.title ?? '').trim().slice(0, 120) || '新对话';
    const providerId = input?.providerId ?? null;
    const model = (input?.model ?? '').trim().slice(0, 200);
    this.db
      .prepare(
        'INSERT INTO agent_sessions (id,title,providerId,model,compactedSummary,compactedCount,createdAt,updatedAt) VALUES (?,?,?,?,NULL,0,?,?)',
      )
      .run(id, title, providerId, model, now, now);
    return this.getSession(id);
  }

  renameSession(id: string, title: string): AgentSessionSummary {
    const clean = typeof title === 'string' ? title.trim().slice(0, 120) : '';
    if (!clean) throw new Error('请输入会话标题。');
    this.getSession(id);
    this.db
      .prepare('UPDATE agent_sessions SET title=?, updatedAt=? WHERE id=?')
      .run(clean, Date.now(), id);
    const { messages: _m, ...summary } = this.getSession(id);
    return summary;
  }

  updateSessionModel(id: string, providerId: string | null, model: string): AgentSessionSummary {
    this.getSession(id);
    this.db
      .prepare('UPDATE agent_sessions SET providerId=?, model=?, updatedAt=? WHERE id=?')
      .run(providerId, model.trim().slice(0, 200), Date.now(), id);
    const { messages: _m, ...summary } = this.getSession(id);
    return summary;
  }

  updateCompaction(id: string, summary: string, compactedCount: number) {
    this.db
      .prepare(
        'UPDATE agent_sessions SET compactedSummary=?, compactedCount=?, updatedAt=? WHERE id=?',
      )
      .run(summary.slice(0, 32_000), compactedCount, Date.now(), id);
  }

  truncate(id: string, msgId: string) {
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          'DELETE FROM agent_messages WHERE sessionId=? AND seq>=(SELECT seq FROM agent_messages WHERE sessionId=? AND id=?)',
        )
        .run(id, id, msgId);
      this.db
        .prepare('UPDATE agent_sessions SET compactedSummary=NULL,compactedCount=0 WHERE id=?')
        .run(id);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  deleteSession(id: string) {
    this.db.prepare('DELETE FROM agent_sessions WHERE id=?').run(id);
  }

  clearSessions() {
    this.db.exec('DELETE FROM agent_messages; DELETE FROM agent_sessions;');
  }

  appendMessage(
    message: Omit<AgentMessage, 'id' | 'createdAt'> & { id?: string; createdAt?: number },
  ): AgentMessage {
    const id = message.id ?? randomUUID();
    const createdAt = message.createdAt ?? Date.now();
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM agent_messages WHERE sessionId=?')
      .get(message.sessionId) as { maxSeq: number };
    const seq = Number(row.maxSeq) + 1;
    const toolCalls = sanitizeToolCalls(message.toolCalls);
    const content = message.content.slice(0, MAX_MESSAGE_CONTENT_CHARS);
    this.db
      .prepare(
        `INSERT INTO agent_messages (id,sessionId,seq,role,content,pageContextJson,mountedContextsJson,scopeLocked,citationsJson,toolCallsJson,approvalsJson,uiCardsJson,turnJson,status,error,createdAt)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        message.sessionId,
        seq,
        message.role,
        content,
        message.pageContext ? JSON.stringify(message.pageContext) : null,
        message.mountedContexts?.length ? JSON.stringify(message.mountedContexts) : null,
        message.scopeLocked ? 1 : 0,
        message.citations?.length ? JSON.stringify(message.citations) : null,
        toolCalls ? JSON.stringify(toolCalls) : null,
        message.approvals ? JSON.stringify(message.approvals) : null,
        message.uiCards ? JSON.stringify(message.uiCards) : null,
        turnJson(message as AgentMessage),
        message.status ?? null,
        message.error ?? null,
        createdAt,
      );
    this.db
      .prepare('UPDATE agent_sessions SET updatedAt=? WHERE id=?')
      .run(Date.now(), message.sessionId);
    return { ...message, id, createdAt, content, toolCalls };
  }

  updateMessage(message: AgentMessage) {
    const toolCalls = sanitizeToolCalls(message.toolCalls);
    const content = message.content.slice(0, MAX_MESSAGE_CONTENT_CHARS);
    this.db
      .prepare(
        `UPDATE agent_messages
         SET content=?, citationsJson=?, toolCallsJson=?, approvalsJson=?, uiCardsJson=?, turnJson=?, status=?, error=?
         WHERE id=? AND sessionId=?`,
      )
      .run(
        content,
        message.citations?.length ? JSON.stringify(message.citations) : null,
        toolCalls ? JSON.stringify(toolCalls) : null,
        message.approvals ? JSON.stringify(message.approvals) : null,
        message.uiCards ? JSON.stringify(message.uiCards) : null,
        turnJson(message as AgentMessage),
        message.status ?? null,
        message.error ?? null,
        message.id,
        message.sessionId,
      );
    this.db
      .prepare('UPDATE agent_sessions SET updatedAt=? WHERE id=?')
      .run(Date.now(), message.sessionId);
  }

  // ---- Knowledge Index ----

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM knowledge_meta WHERE key=?').get(key) as
      { value: string } | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string | null) {
    if (value === null) this.db.prepare('DELETE FROM knowledge_meta WHERE key=?').run(key);
    else
      this.db
        .prepare(
          'INSERT INTO knowledge_meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
        )
        .run(key, value);
  }

  allChunkHashes(): Map<string, string> {
    const rows = this.db.prepare('SELECT id, contentHash FROM knowledge_chunks').all() as Array<{
      id: string;
      contentHash: string;
    }>;
    return new Map(rows.map((r) => [r.id, r.contentHash]));
  }

  replaceChunks(chunks: StoredChunk[]): { addedOrUpdated: StoredChunk[]; removedIds: string[] } {
    const existing = this.allChunkHashes();
    const incoming = new Set(chunks.map((c) => c.id));
    const removedIds = [...existing.keys()].filter((id) => !incoming.has(id));
    const addedOrUpdated = chunks.filter((c) => existing.get(c.id) !== c.contentHash);

    if (!removedIds.length && !addedOrUpdated.length) {
      return { addedOrUpdated: [], removedIds: [] };
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const delChunk = this.db.prepare('DELETE FROM knowledge_chunks WHERE id=?');
      const delFts = this.ftsEnabled
        ? this.db.prepare('DELETE FROM knowledge_chunks_fts WHERE chunkId=?')
        : null;
      const upsertChunk = this.db.prepare(
        `INSERT INTO knowledge_chunks (id,kind,objectId,systemId,title,section,content,contentHash,updatedAt,sourceHash,locatorJson)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           kind=excluded.kind,
           objectId=excluded.objectId,
           systemId=excluded.systemId,
           title=excluded.title,
           section=excluded.section,
           content=excluded.content,
           contentHash=excluded.contentHash,
           sourceHash=excluded.sourceHash,locatorJson=excluded.locatorJson,
           updatedAt=excluded.updatedAt`,
      );
      const delVec = this.db.prepare('DELETE FROM knowledge_vectors WHERE chunkId=?');
      const insFts = this.ftsEnabled
        ? this.db.prepare(
            'INSERT INTO knowledge_chunks_fts (chunkId,title,section,content) VALUES (?,?,?,?)',
          )
        : null;

      for (const id of removedIds) {
        delChunk.run(id);
        delFts?.run(id);
      }
      for (const c of addedOrUpdated) {
        upsertChunk.run(
          c.id,
          c.kind,
          c.objectId,
          c.systemId,
          c.title,
          c.section,
          c.content,
          c.contentHash,
          c.updatedAt,
          c.sourceHash ?? null,
          c.locatorJson ?? null,
        );
        // Content changed, so invalidate stale vector for this chunk.
        delVec.run(c.id);
        delFts?.run(c.id);
        insFts?.run(c.id, c.title, c.section, c.content);
      }
      this.db.exec('COMMIT');
    } catch (cause) {
      this.db.exec('ROLLBACK');
      throw cause;
    }
    return { addedOrUpdated, removedIds };
  }

  chunksMissingVectors(model: string): StoredChunk[] {
    return this.db
      .prepare(
        `SELECT c.* FROM knowledge_chunks c
         LEFT JOIN knowledge_vectors v ON v.chunkId=c.id AND v.model=?
         WHERE v.chunkId IS NULL
         ORDER BY c.updatedAt DESC`,
      )
      .all(model) as unknown as StoredChunk[];
  }

  clearVectorsExceptModel(model: string, dims?: number) {
    if (dims !== undefined) {
      this.db.prepare('DELETE FROM knowledge_vectors WHERE model!=? OR dims!=?').run(model, dims);
    } else {
      this.db.prepare('DELETE FROM knowledge_vectors WHERE model!=?').run(model);
    }
  }

  saveVectors(model: string, items: Array<{ chunkId: string; vector: Float32Array }>) {
    if (!items.length) return;
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = this.db.prepare(
        `INSERT INTO knowledge_vectors (chunkId,model,dims,vector,updatedAt)
         VALUES (?,?,?,?,?)
         ON CONFLICT(chunkId) DO UPDATE SET
           model=excluded.model,
           dims=excluded.dims,
           vector=excluded.vector,
           updatedAt=excluded.updatedAt`,
      );
      for (const item of items) {
        const bytes = new Uint8Array(
          item.vector.buffer,
          item.vector.byteOffset,
          item.vector.byteLength,
        );
        stmt.run(item.chunkId, model, item.vector.length, bytes, now);
      }
      this.db.exec('COMMIT');
    } catch (cause) {
      this.db.exec('ROLLBACK');
      throw cause;
    }
  }

  indexedDocuments() {
    return this.db
      .prepare("SELECT DISTINCT objectId,sourceHash FROM knowledge_chunks WHERE kind='document'")
      .all() as { objectId: string; sourceHash?: string }[];
  }
  deleteExcludedChunks(excludedSystemIds: string[], excludedDocumentIds: string[]) {
    if (!excludedSystemIds.length && !excludedDocumentIds.length) return;
    const idsToDelete: string[] = [];
    if (excludedSystemIds.length) {
      const ph = excludedSystemIds.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT id FROM knowledge_chunks WHERE systemId IN (${ph})`)
        .all(...excludedSystemIds) as Array<{ id: string }>;
      for (const r of rows) idsToDelete.push(r.id);
    }
    if (excludedDocumentIds.length) {
      const ph = excludedDocumentIds.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT id FROM knowledge_chunks WHERE kind='document' AND objectId IN (${ph})`)
        .all(...excludedDocumentIds) as Array<{ id: string }>;
      for (const r of rows) idsToDelete.push(r.id);
    }
    if (!idsToDelete.length) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const delChunk = this.db.prepare('DELETE FROM knowledge_chunks WHERE id=?');
      const delFts = this.ftsEnabled
        ? this.db.prepare('DELETE FROM knowledge_chunks_fts WHERE chunkId=?')
        : null;
      for (const id of new Set(idsToDelete)) {
        delChunk.run(id);
        delFts?.run(id);
      }
      this.db.exec('COMMIT');
    } catch (cause) {
      this.db.exec('ROLLBACK');
      throw cause;
    }
  }

  clearKnowledge() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM knowledge_vectors; DELETE FROM knowledge_chunks;');
      if (this.ftsEnabled) this.db.exec('DELETE FROM knowledge_chunks_fts;');
      this.db.exec('DELETE FROM knowledge_meta;');
      this.db.exec('COMMIT');
    } catch (cause) {
      this.db.exec('ROLLBACK');
      throw cause;
    }
  }

  clearVectors() {
    this.db.exec('DELETE FROM knowledge_vectors;');
  }

  knowledgeCounts(): { chunkCount: number; vectorCount: number; documentCount: number } {
    const chunkCount = Number(
      (this.db.prepare('SELECT count(*) n FROM knowledge_chunks').get() as { n: number }).n,
    );
    const vectorCount = Number(
      (this.db.prepare('SELECT count(*) n FROM knowledge_vectors').get() as { n: number }).n,
    );
    const documentCount = Number(
      (
        this.db
          .prepare("SELECT count(DISTINCT objectId) n FROM knowledge_chunks WHERE kind='document'")
          .get() as { n: number }
      ).n,
    );
    return { chunkCount, vectorCount, documentCount };
  }

  searchFts(
    query: string,
    filter?: { kind?: StoredChunk['kind']; systemId?: string },
    limit = 30,
  ): Array<{ chunk: StoredChunk; rank: number }> {
    const rawTerms = query.normalize('NFKC').trim().split(/\s+/).filter(Boolean).slice(0, 12);
    if (!rawTerms.length) return [];

    // Expand natural unspaced Chinese sentences (e.g. "上次线上超时怎么排查的") into overlapping CJK tokens.
    const ftsCandidates: string[] = [];
    const likeCandidates: string[] = [];
    for (const term of rawTerms) {
      const chars = [...term];
      if (chars.length >= 3) ftsCandidates.push(term);
      likeCandidates.push(term);
      const cjkRuns = term.match(/[\p{Script=Han}]{2,}/gu) ?? [];
      for (const run of cjkRuns) {
        const runChars = [...run];
        if (runChars.length > 4) {
          for (let i = 0; i <= runChars.length - 3 && ftsCandidates.length < 24; i++) {
            ftsCandidates.push(runChars.slice(i, i + 3).join(''));
          }
          for (let i = 0; i <= runChars.length - 2 && likeCandidates.length < 24; i++) {
            likeCandidates.push(runChars.slice(i, i + 2).join(''));
          }
        }
      }
    }
    const uniqueFts = [...new Set(ftsCandidates)];

    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.kind) {
      clauses.push('c.kind=?');
      params.push(filter.kind);
    }
    if (filter?.systemId) {
      clauses.push('c.systemId=?');
      params.push(filter.systemId);
    }

    if (this.ftsEnabled && uniqueFts.length) {
      const ftsExpr = uniqueFts.map((t) => `"${t.replaceAll('"', '""')}"`).join(' OR ');
      const shortNonCjk = rawTerms.filter((t) => [...t].length < 3);
      const whereExtra = clauses.length ? ' AND ' + clauses.join(' AND ') : '';
      try {
        const rows = this.db
          .prepare(
            `SELECT c.*, bm25(knowledge_chunks_fts) AS score
             FROM knowledge_chunks_fts f
             JOIN knowledge_chunks c ON c.id = f.chunkId
             WHERE knowledge_chunks_fts MATCH ?${whereExtra}
             ORDER BY score ASC
             LIMIT ?`,
          )
          .all(ftsExpr, ...params, limit * 2) as Array<StoredChunk & { score: number }>;
        const filtered = shortNonCjk.length
          ? rows.filter((r) => {
              const hay = `${r.title} ${r.section} ${r.content}`.normalize('NFKC').toLowerCase();
              return shortNonCjk.every((t) => hay.includes(t.toLowerCase()));
            })
          : rows;
        if (filtered.length) {
          return filtered.slice(0, limit).map((row, idx) => ({ chunk: row, rank: idx + 1 }));
        }
      } catch {
        /* Fall back to LIKE matching. */
      }
    }

    // Fallback LIKE search (handles 1–2 char queries and CJK bigrams)
    const uniqueLike = [...new Set(likeCandidates)].slice(0, 16);
    const orParts: string[] = [];
    const likeParams: Array<string | number> = [...params];
    for (const term of uniqueLike) {
      const esc = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
      orParts.push(
        "(lower(c.title) LIKE lower(?) ESCAPE '\\' OR lower(c.section) LIKE lower(?) ESCAPE '\\' OR lower(c.content) LIKE lower(?) ESCAPE '\\')",
      );
      likeParams.push(esc, esc, esc);
    }
    const allClauses = [...clauses, `(${orParts.join(' OR ')})`];
    const rows = this.db
      .prepare(
        `SELECT c.* FROM knowledge_chunks c WHERE ${allClauses.join(' AND ')} ORDER BY c.updatedAt DESC LIMIT ?`,
      )
      .all(...likeParams, limit * 2) as unknown as StoredChunk[];
    const scored = rows
      .map((chunk) => {
        const hay = `${chunk.title} ${chunk.section} ${chunk.content}`
          .normalize('NFKC')
          .toLowerCase();
        const hits = uniqueLike.filter((t) => hay.includes(t.toLowerCase())).length;
        return { chunk, hits };
      })
      .sort((a, b) => b.hits - a.hits || b.chunk.updatedAt - a.chunk.updatedAt)
      .slice(0, limit);
    return scored.map((item, idx) => ({ chunk: item.chunk, rank: idx + 1 }));
  }

  loadVectorsForSearch(
    model: string,
    filter?: { kind?: StoredChunk['kind']; systemId?: string },
  ): Array<{ chunk: StoredChunk; vector: Float32Array }> {
    const clauses = ['v.model=?'];
    const params: string[] = [model];
    if (filter?.kind) {
      clauses.push('c.kind=?');
      params.push(filter.kind);
    }
    if (filter?.systemId) {
      clauses.push('c.systemId=?');
      params.push(filter.systemId);
    }
    const rows = this.db
      .prepare(
        `SELECT c.*, v.dims, v.vector
         FROM knowledge_vectors v
         JOIN knowledge_chunks c ON c.id = v.chunkId
         WHERE ${clauses.join(' AND ')}`,
      )
      .all(...params) as Array<StoredChunk & { dims: number; vector: Uint8Array }>;
    const out: Array<{ chunk: StoredChunk; vector: Float32Array }> = [];
    for (const row of rows) {
      const bytes = row.vector;
      if (!bytes || bytes.byteLength !== row.dims * 4) continue;
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      out.push({ chunk: row, vector: new Float32Array(copy.buffer) });
    }
    return out;
  }
}
