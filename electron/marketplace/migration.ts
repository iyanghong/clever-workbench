import type { DatabaseSync } from 'node:sqlite';

export const toolTables = ['installed_tools', 'tool_sources', 'tool_source_secrets', 'tool_kv'];
export function migrateTools(db: DatabaseSync) {
  if (Number(db.prepare('PRAGMA user_version').get()!.user_version) >= 14) return;
  db.exec(`BEGIN IMMEDIATE;
 CREATE TABLE IF NOT EXISTS installed_tools (
   id TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL, description TEXT NOT NULL,
   author TEXT NOT NULL, icon TEXT, iconData TEXT, tagsJson TEXT NOT NULL,
   sdkVersion INTEGER NOT NULL, minAppVersion TEXT, entry TEXT NOT NULL, actionsEntry TEXT,
   permissionsJson TEXT NOT NULL, actionsJson TEXT NOT NULL, sourceId TEXT, sourceName TEXT NOT NULL,
   packageHash TEXT NOT NULL, packageSize INTEGER NOT NULL, installedAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
 ) STRICT;
 CREATE TABLE IF NOT EXISTS tool_sources (
   id TEXT PRIMARY KEY, name TEXT NOT NULL, repoUrl TEXT NOT NULL, branch TEXT NOT NULL, subdir TEXT NOT NULL,
   transport TEXT NOT NULL, authMode TEXT NOT NULL, enabled INTEGER NOT NULL, builtin INTEGER NOT NULL,
   cachedRegistryJson TEXT, lastSyncedAt INTEGER, lastError TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
 ) STRICT;
 CREATE TABLE IF NOT EXISTS tool_source_secrets (
   sourceId TEXT PRIMARY KEY REFERENCES tool_sources(id) ON DELETE CASCADE, value TEXT NOT NULL, updatedAt INTEGER NOT NULL
 ) STRICT;
 CREATE TABLE IF NOT EXISTS tool_kv (
   toolId TEXT NOT NULL REFERENCES installed_tools(id) ON DELETE CASCADE,
   key TEXT NOT NULL, value TEXT NOT NULL, updatedAt INTEGER NOT NULL, PRIMARY KEY(toolId,key)
 ) STRICT;
 INSERT OR IGNORE INTO tool_sources VALUES ('official','官方工具广场','https://github.com/iyanghong/clever-workbench','master','marketplace','auto','none',1,1,NULL,NULL,NULL,unixepoch()*1000,unixepoch()*1000);
 PRAGMA user_version=14;
 COMMIT;`);
}
