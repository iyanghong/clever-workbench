import type { DatabaseSync } from 'node:sqlite';

export const knowledgeTables = ['knowledge_spaces', 'document_tags', 'document_tag_links'];
export function migrateKnowledge(db: DatabaseSync) {
  if (Number(db.prepare('PRAGMA user_version').get()!.user_version) >= 17) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS knowledge_spaces(
      id TEXT PRIMARY KEY, name TEXT NOT NULL, accessMode TEXT NOT NULL CHECK(accessMode IN ('read-write','read-only')),
      isDefault INTEGER NOT NULL, autoEnhancedParse INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS default_knowledge_space ON knowledge_spaces(isDefault) WHERE isDefault=1;
    CREATE TABLE IF NOT EXISTS document_tags(id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE);
    CREATE TABLE IF NOT EXISTS document_tag_links(
      documentId TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      tagId TEXT NOT NULL REFERENCES document_tags(id) ON DELETE CASCADE,
      PRIMARY KEY(documentId, tagId)
    );`);
    const columns = new Set(
      db
        .prepare('PRAGMA table_info(documents)')
        .all()
        .map((row) => String(row.name)),
    );
    for (const field of [
      'spaceId TEXT REFERENCES knowledge_spaces(id)',
      'relativePath TEXT',
      'mediaKind TEXT',
      'extension TEXT',
      'mimeType TEXT',
      'contentHash TEXT',
      'fileSize INTEGER',
      'fileMtime REAL',
      'missingAt INTEGER',
      "sensitivityStatus TEXT NOT NULL DEFAULT 'clean'",
      "sensitivityFindingsJson TEXT NOT NULL DEFAULT '[]'",
      'scanSuspected INTEGER NOT NULL DEFAULT 0',
      "enhancedParseMode TEXT NOT NULL DEFAULT 'inherit'",
    ])
      if (!columns.has(field.split(' ')[0])) db.exec(`ALTER TABLE documents ADD COLUMN ${field}`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS document_space_path ON documents(spaceId, relativePath);
      PRAGMA user_version=17; COMMIT`);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
