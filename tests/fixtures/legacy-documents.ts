import type { Store } from '../../electron/store';
import { randomUUID } from 'node:crypto';
import { emptyContent } from '../../src/domain';

// Represents the exact v16 documents projection, before the first knowledge-space binding.
export function legacyDocument(
  store: Store,
  title: string,
  markdown: string,
  options: {
    systemId?: string | null;
    projectId?: string | null;
    environmentId?: string | null;
    resourceId?: string | null;
    deleted?: boolean;
    id?: string;
  } = {},
) {
  const id = options.id ?? randomUUID(),
    now = Date.now();
  store.db
    .prepare(
      `INSERT INTO documents(id,title,markdown,content,projectId,systemId,environmentId,resourceId,createdAt,updatedAt,deletedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      title,
      markdown,
      JSON.stringify(emptyContent()),
      options.projectId ?? null,
      options.systemId ?? null,
      options.environmentId ?? null,
      options.resourceId ?? null,
      now,
      now,
      options.deleted ? now : null,
    );
  return id;
}
export function closeAsLegacy(store: Store, version: 14 | 15 | 16 = 16) {
  oldLayout(store.db, version);
  store.db.exec('DELETE FROM device.bindings;');
  store.close();
}
export function oldLayout(db: Store['db'], version: 14 | 15 | 16) {
  if (version > 14)
    db.exec(
      "UPDATE agent_settings SET value=json_remove(value,'$.authorizedSpaces','$.enhancedParser')",
    );
  db.exec(`DROP TABLE document_tag_links;DROP TABLE document_tags;DROP INDEX document_space_path;`);
  for (const column of db.prepare('PRAGMA table_info(documents)').all().slice(11))
    db.exec(`ALTER TABLE documents DROP COLUMN ${column.name}`);
  db.exec('DROP TABLE knowledge_spaces;');
  if (version === 14)
    db.exec(
      'DROP TABLE model_provider_secrets;DROP TABLE model_providers;DROP TABLE agent_secrets;DROP TABLE agent_settings;',
    );
  db.exec(`PRAGMA user_version=${version}`);
}
