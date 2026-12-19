import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Store } from '../store';
import { toolCatalog } from '../../src/tool-types';
import type { InstalledTool, ToolSourceRef } from '../../src/marketplace-types';
import { packageLimit, sha256, type CheckedTool } from './package';
import { manifest, stringField, toolId, jsonValue } from './validation';

export const builtin = (id: string) => toolCatalog.some((item) => item.id === id);

export function mutation<T>(store: Store, fn: () => T): T {
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    store.markChanged();
    store.db.exec('COMMIT');
    return result;
  } catch (cause) {
    store.db.exec('ROLLBACK');
    throw cause;
  }
}

export function packageName(hash: string) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw Error('工具包摘要无效。');
  return hash + '.cwbtool';
}
export async function readLimited(filename: string, limit: number) {
  const info = await fsp.lstat(filename);
  if (!info.isFile() || info.size > limit) throw Error('文件不是普通文件或大小超出限制。');
  const handle = await fsp.open(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const data = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw Error('读取时文件发生了变化。');
      offset += bytesRead;
    }
    if ((await handle.stat()).size !== offset) throw Error('读取时文件发生了变化。');
    return data;
  } finally {
    await handle.close();
  }
}
export async function ownedDirectory(directory: string) {
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await fsp.lstat(directory)).isDirectory()) throw Error('工具目录无效。');
  return directory;
}
export async function extract(directory: string, pkg: CheckedTool) {
  for (const [name, data] of pkg.files) {
    const target = path.join(directory, name);
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fsp.writeFile(target, data, { flag: 'wx', mode: 0o400 });
  }
  await fsp.writeFile(path.join(directory, '__cwb_hash__'), pkg.hash, { flag: 'wx', mode: 0o400 });
}
export function readInstalled(db: DatabaseSync, id?: string): InstalledTool[] {
  const rows =
    id === undefined
      ? db.prepare('SELECT * FROM installed_tools ORDER BY installedAt, id').all()
      : db.prepare('SELECT * FROM installed_tools WHERE id=?').all(toolId(id));
  return rows.map((r) => {
    const meta = manifest({
      schemaVersion: 1,
      id: r.id,
      name: r.name,
      version: r.version,
      description: r.description,
      author: r.author,
      icon: r.icon ?? undefined,
      tags: JSON.parse(String(r.tagsJson)),
      sdkVersion: r.sdkVersion,
      minAppVersion: r.minAppVersion ?? undefined,
      entry: r.entry,
      actionsEntry: r.actionsEntry ?? undefined,
      permissions: JSON.parse(String(r.permissionsJson)),
      actions: JSON.parse(String(r.actionsJson)),
    });
    if (
      builtin(meta.id) ||
      !Number.isSafeInteger(r.updatedAt) ||
      !Number.isSafeInteger(r.installedAt) ||
      !Number.isSafeInteger(r.packageSize) ||
      Number(r.packageSize) > packageLimit
    )
      throw Error('已安装工具信息无效。');
    packageName(String(r.packageHash));
    return {
      ...meta,
      sourceId: r.sourceId === null ? null : stringField(r.sourceId, 100),
      sourceName: stringField(r.sourceName, 100),
      packageHash: String(r.packageHash),
      packageSize: Number(r.packageSize),
      installedAt: Number(r.installedAt),
      updatedAt: Number(r.updatedAt),
      ...(r.iconData ? { iconData: String(r.iconData) } : {}),
    };
  });
}
export function verifyInstalled(tool: InstalledTool, pkg: CheckedTool) {
  const {
    packageHash,
    packageSize,
    installedAt,
    updatedAt,
    sourceId,
    sourceName,
    iconData,
    ...meta
  } = tool;
  if (
    packageHash !== pkg.hash ||
    packageSize !== pkg.bytes.length ||
    iconData !== pkg.iconData ||
    !isDeepStrictEqual(meta, pkg.manifest)
  )
    throw Error('工具包与安装信息不一致。');
}
// A matching marker prevents an unrelated replacement directory from being removed on upgrade.
function ownsRuntime(directory: string, hash: string) {
  try {
    const marker = path.join(directory, '__cwb_hash__');
    if (!fs.lstatSync(directory).isDirectory()) return false;
    const stat = fs.lstatSync(marker);
    return stat.isFile() && stat.size === 64 && fs.readFileSync(marker, 'utf8') === hash;
  } catch {
    return false;
  }
}
export class ToolRepository {
  constructor(
    readonly store: Store,
    private changed: (id: string) => void = () => {},
  ) {}
  installed() {
    return readInstalled(this.store.db);
  }
  find(id: string) {
    return readInstalled(this.store.db, id)[0] as InstalledTool | undefined;
  }
  get(id: string) {
    const tool = this.find(id);
    if (!tool) throw Error('工具未安装或已被卸载。');
    return tool;
  }
  async packageBytes(id: string) {
    const tool = this.get(id);
    const root = await ownedDirectory(path.join(this.store.directory, 'tool-packages'));
    const data = await readLimited(path.join(root, packageName(tool.packageHash)), packageLimit);
    if (sha256(data) !== tool.packageHash || data.length !== tool.packageSize)
      throw Error('本地工具包损坏，请重新安装。');
    return data;
  }
  async install(pkg: CheckedTool, source?: ToolSourceRef, check = () => {}) {
    const { store } = this,
      { manifest: m, hash, bytes } = pkg;
    if (builtin(m.id)) throw Error('该工具已内置，不能覆盖。');
    const previous = this.find(m.id),
      generation = store.generation;
    const runtime = await ownedDirectory(path.join(store.directory, 'tool-runtime'));
    const packages = await ownedDirectory(path.join(store.directory, 'tool-packages'));
    const target = path.join(runtime, m.id),
      archive = path.join(packages, packageName(hash));
    const stage = await fsp.mkdtemp(path.join(runtime, '.install-')),
      incoming = path.join(stage, 'next'),
      old = path.join(stage, 'old');
    const oldArchive = path.join(stage, 'previous-package');
    let moved = false,
      movedArchive = false,
      inserted = false,
      created = false,
      committed = false;
    try {
      await fsp.mkdir(incoming);
      await extract(incoming, pkg);
      const temporary = path.join(stage, 'archive');
      await fsp.writeFile(temporary, bytes, { flag: 'wx', mode: 0o600, flush: true });
      const replace = previous?.packageHash === hash;
      if (
        !replace &&
        fs.existsSync(archive) &&
        sha256(await readLimited(archive, packageLimit)) !== hash
      )
        throw Error('同名工具包校验失败。');
      // No asynchronous work between the final generation check, both renames and COMMIT.
      check();
      if (generation !== store.generation || this.find(m.id)?.packageHash !== previous?.packageHash)
        throw Error('工具已变化，请重新确认。');
      const existing = fs.lstatSync(archive, { throwIfNoEntry: false });
      if (existing && !existing.isFile()) throw Error('工具包路径已被占用。');
      if (existing && replace) {
        fs.renameSync(archive, oldArchive);
        movedArchive = true;
      }
      if (!existing || replace) {
        fs.renameSync(temporary, archive);
        created = true;
      }
      mutation(store, () => {
        if (fs.lstatSync(target, { throwIfNoEntry: false })) {
          if (!previous || !ownsRuntime(target, previous.packageHash))
            throw Error('工具运行目录已被占用，请检查文件归属。');
          fs.renameSync(target, old);
          moved = true;
        }
        fs.renameSync(incoming, target);
        inserted = true;
        const now = Date.now();
        store.db
          .prepare(
            `INSERT INTO installed_tools
      (id,name,version,description,author,icon,iconData,tagsJson,sdkVersion,minAppVersion,entry,actionsEntry,permissionsJson,actionsJson,sourceId,sourceName,packageHash,packageSize,installedAt,updatedAt)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,version=excluded.version,description=excluded.description,author=excluded.author,icon=excluded.icon,iconData=excluded.iconData,tagsJson=excluded.tagsJson,
      sdkVersion=excluded.sdkVersion,minAppVersion=excluded.minAppVersion,entry=excluded.entry,actionsEntry=excluded.actionsEntry,permissionsJson=excluded.permissionsJson,actionsJson=excluded.actionsJson,
      sourceId=excluded.sourceId,sourceName=excluded.sourceName,packageHash=excluded.packageHash,packageSize=excluded.packageSize,updatedAt=excluded.updatedAt`,
          )
          .run(
            m.id,
            m.name,
            m.version,
            m.description,
            m.author,
            m.icon ?? null,
            pkg.iconData ?? null,
            JSON.stringify(m.tags),
            m.sdkVersion,
            m.minAppVersion ?? null,
            m.entry,
            m.actionsEntry ?? null,
            JSON.stringify(m.permissions),
            JSON.stringify(m.actions),
            source?.id ?? null,
            source?.name ?? '本地导入',
            hash,
            bytes.length,
            previous?.installedAt ?? now,
            now,
          );
      });
      committed = true;
    } catch (cause) {
      if (inserted) fs.renameSync(target, incoming);
      if (moved) {
        fs.renameSync(old, target);
        moved = false;
      }
      if (created) fs.rmSync(archive, { force: true });
      if (movedArchive) {
        fs.renameSync(oldArchive, archive);
        movedArchive = false;
      }
      throw cause;
    } finally {
      // Invalidate old sessions synchronously, before yielding for any file cleanup.
      if (committed) this.changed(m.id);
      if (committed || (!moved && !movedArchive))
        await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
    }
    if (previous && previous.packageHash !== hash) await this.removeUnused(previous.packageHash);
  }
  storage(id: string, action: string, args: unknown[]) {
    const { store } = this,
      { db } = store;
    if (!this.get(id).permissions.includes('storage')) throw Error('工具没有存储权限。');
    if (action === 'keys')
      return db
        .prepare('SELECT key FROM tool_kv WHERE toolId=? ORDER BY key')
        .all(id)
        .map((row) => row.key);
    if (action === 'clear')
      return mutation(store, () => {
        db.prepare('DELETE FROM tool_kv WHERE toolId=?').run(id);
      });
    const key = stringField(args[0], 256);
    if (action === 'get') {
      const value = db.prepare('SELECT value FROM tool_kv WHERE toolId=? AND key=?').get(id, key);
      return value ? JSON.parse(String(value.value)) : null;
    }
    if (action === 'remove')
      return mutation(store, () => {
        db.prepare('DELETE FROM tool_kv WHERE toolId=? AND key=?').run(id, key);
      });
    if (action !== 'set') throw Error('未知工具存储操作。');
    const json = jsonValue(args[1], 128 * 1024, '工具偏好须为 128 KB 以内的 JSON。');
    const used = Number(
      db
        .prepare(
          'SELECT coalesce(sum(octet_length(key)+octet_length(value)),0) AS used FROM tool_kv WHERE toolId=? AND key<>?',
        )
        .get(id, key)!.used,
    );
    if (used + Buffer.byteLength(json) + Buffer.byteLength(key) > 2 * 1024 ** 2)
      throw Error('工具偏好总量不能超过 2 MB。');
    return mutation(store, () => {
      db.prepare(
        'INSERT INTO tool_kv VALUES(?,?,?,?) ON CONFLICT(toolId,key) DO UPDATE SET value=excluded.value,updatedAt=excluded.updatedAt',
      ).run(id, key, json, Date.now());
    });
  }
  async uninstall(id: string, hash: string, check = () => {}) {
    const { store } = this;
    const tool = this.get(id),
      generation = store.generation;
    const runtime = await ownedDirectory(path.join(store.directory, 'tool-runtime'));
    await ownedDirectory(path.join(store.directory, 'tool-packages'));
    const target = path.join(runtime, tool.id);
    check();
    if (
      store.generation !== generation ||
      tool.packageHash !== hash ||
      this.get(id).packageHash !== hash
    )
      throw Error('工具已变化，请重新确认。');
    mutation(store, () => {
      store.db.prepare('DELETE FROM tool_kv WHERE toolId=?').run(id);
      store.db.prepare('DELETE FROM installed_tools WHERE id=?').run(id);
      store.set('favorites', store.favorites());
    });
    this.changed(id);
    if (ownsRuntime(target, hash)) await fsp.rm(target, { recursive: true, force: true });
    await this.removeUnused(hash);
  }
  private async removeUnused(hash: string) {
    if (!this.store.db.prepare('SELECT 1 FROM installed_tools WHERE packageHash=?').get(hash))
      await fsp
        .rm(path.join(this.store.directory, 'tool-packages', packageName(hash)), { force: true })
        .catch(() => {});
  }
}
