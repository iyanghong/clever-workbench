import type { DatabaseSync } from 'node:sqlite';
import { describe, validRelative } from './files';
import { validFinding } from './sensitive';
import { validateSpace } from './spaces';

export function knowledgeCounts(db: DatabaseSync) {
  const count = (query: string) => Number(db.prepare('SELECT count(*) n FROM ' + query).get()!.n);
  return {
    spaces: count('knowledge_spaces'),
    files: count('documents WHERE spaceId IS NOT NULL'),
    tags: count('document_tags'),
    tagLinks: count('document_tag_links'),
  };
}

const tableDefinitions = {
  knowledge_spaces: 'id name accessMode isDefault autoEnhancedParse createdAt updatedAt',
  documents:
    'id title markdown content projectId systemId environmentId resourceId createdAt updatedAt deletedAt spaceId relativePath mediaKind extension mimeType contentHash fileSize fileMtime missingAt sensitivityStatus sensitivityFindingsJson scanSuspected enhancedParseMode',
  document_tags: 'id name',
  document_tag_links: 'documentId tagId',
};
const identifier = (value: unknown) =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
const flag = (value: unknown) => value === 0 || value === 1;
const eventTime = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
export function validateKnowledge(db: DatabaseSync, counts?: ReturnType<typeof knowledgeCounts>) {
  for (const [name, columns] of Object.entries(tableDefinitions)) {
    const actual = db
      .prepare('PRAGMA table_xinfo(' + name + ')')
      .all()
      .map((x) => String(x.name))
      .sort();
    if (actual.join(' ') !== columns.split(' ').sort().join(' '))
      throw Error('知识库备份表结构不兼容。');
  }
  const current = knowledgeCounts(db);
  if (
    counts !== undefined &&
    (!counts ||
      typeof counts !== 'object' ||
      Array.isArray(counts) ||
      Object.keys(counts).length !== Object.keys(current).length ||
      Object.entries(current).some(
        ([field, count]) => counts[field as keyof typeof current] !== count,
      ))
  )
    throw Error('备份知识库清单与数据库不一致。');

  const spaces = new Set<string>();
  let defaults = 0;
  for (const space of db.prepare('SELECT * FROM knowledge_spaces').iterate()) {
    validateSpace(space.name, space.accessMode);
    if (
      !identifier(space.id) ||
      spaces.has(String(space.id)) ||
      !flag(space.isDefault) ||
      !flag(space.autoEnhancedParse) ||
      !eventTime(space.createdAt) ||
      !eventTime(space.updatedAt)
    )
      throw Error('备份知识空间记录无效。');
    spaces.add(String(space.id));
    if (space.isDefault) defaults++;
  }
  if (defaults !== (spaces.size ? 1 : 0)) throw Error('默认知识空间无效。');
  for (const tag of db.prepare('SELECT * FROM document_tags').iterate()) {
    if (
      !identifier(tag.id) ||
      typeof tag.name !== 'string' ||
      !tag.name.trim() ||
      tag.name.length > 80 ||
      /[\r\n\x00]/.test(tag.name)
    )
      throw Error('备份文档标签无效。');
  }
  if (
    db
      .prepare(
        `SELECT 1 FROM document_tag_links l LEFT JOIN document_tags t ON t.id=l.tagId
      LEFT JOIN documents d ON d.id=l.documentId WHERE t.id IS NULL OR d.id IS NULL LIMIT 1`,
      )
      .get() ||
    db
      .prepare(
        'SELECT 1 FROM document_tag_links GROUP BY documentId HAVING count(*)>50 OR count(DISTINCT tagId)<>count(*) LIMIT 1',
      )
      .get()
  )
    throw Error('备份文档标签关联无效。');
  const paths = new Set<string>();
  for (const row of db.prepare('SELECT * FROM documents').iterate()) {
    if (!identifier(row.id)) throw Error('备份知识文档标识无效。');
    if (!row.spaceId) {
      if (
        [
          row.spaceId,
          row.relativePath,
          row.fileSize,
          row.fileMtime,
          row.contentHash,
          row.extension,
          row.mimeType,
          row.mediaKind,
          row.missingAt,
        ].some((x) => x !== null)
      )
        throw Error('历史文档含有不完整的文件信息。');
      continue;
    }
    const relative = validRelative(row.relativePath);
    const key = row.spaceId + '/' + relative;
    const kind = describe(relative);
    if (
      !spaces.has(String(row.spaceId)) ||
      paths.has(key) ||
      kind.mediaKind === 'other' ||
      row.mediaKind !== kind.mediaKind ||
      row.extension !== kind.extension ||
      row.mimeType !== kind.mimeType ||
      typeof row.contentHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(row.contentHash) ||
      !Number.isFinite(row.fileMtime) ||
      !Number.isSafeInteger(row.fileSize) ||
      Number(row.fileSize) < 0 ||
      (row.missingAt !== null && !eventTime(row.missingAt)) ||
      row.deletedAt !== null ||
      row.markdown !== '' ||
      row.content !== ''
    )
      throw Error('知识文档的文件信息或正文状态无效。');
    paths.add(key);
    if (
      !['clean', 'approved', 'pending-review'].includes(String(row.sensitivityStatus)) ||
      !['inherit', 'auto', 'manual'].includes(String(row.enhancedParseMode)) ||
      !flag(row.scanSuspected) ||
      typeof row.sensitivityFindingsJson !== 'string' ||
      row.sensitivityFindingsJson.length > 2048
    )
      throw Error('知识文档的审核或解析状态无效。');
    const findings: unknown = JSON.parse(row.sensitivityFindingsJson);
    if (
      !Array.isArray(findings) ||
      findings.length > 12 ||
      findings.some((item) => typeof item !== 'string' || !validFinding.test(item))
    )
      throw Error('知识文档的敏感提示无效。');
  }
}
