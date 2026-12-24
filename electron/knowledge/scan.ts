import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FileAnchor } from '../../src/knowledge-types';
import { describe, ignored, resolveFile, validRelative } from './files';
import type { KnowledgeLibrary } from './library';

type Anchor = FileAnchor & { id: string; title: string };
type Found = Pick<FileAnchor, 'relativePath' | 'fileSize' | 'fileMtime' | 'contentHash'>;

// A sync client may preserve mtime and size across a replacement. Never reuse a
// digest until the exact file has been read in this generation on this device.
function diskIdentity(stat: fs.Stats) {
  return [stat.dev, stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size].join('/');
}

async function fingerprint(filename: string, signal: AbortSignal, stat: fs.Stats) {
  const handle = await fs.promises.open(
    filename,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const before = await handle.stat();
    if (!before.isFile() || diskIdentity(before) !== diskIdentity(stat))
      throw Error('文件类型变化');
    const hash = createHash('sha256');
    for await (const block of handle.createReadStream({ autoClose: false, signal }))
      hash.update(block);
    const after = await handle.stat();
    if (diskIdentity(before) !== diskIdentity(after)) throw Error('文件正在修改');
    return { fileMtime: before.mtimeMs, fileSize: before.size, contentHash: hash.digest('hex') };
  } finally {
    await handle.close();
  }
}

async function walk(
  root: string,
  existing: Map<string, Anchor>,
  verified: Map<string, string>,
  signal: AbortSignal,
  dirty?: Set<string>,
) {
  const directories: string[] = [],
    files: Found[] = [],
    unreadable = new Set<string>(),
    observed = new Map<string, string>();
  async function visit(folder: string) {
    signal.throwIfAborted();
    const names = await fs.promises.readdir(folder ? resolveFile(root, folder) : root, {
      withFileTypes: true,
    });
    for (const entry of names) {
      signal.throwIfAborted();
      if (ignored(entry.name) || entry.isSymbolicLink()) continue;
      const relativePath = folder ? folder + '/' + entry.name : entry.name;
      try {
        validRelative(relativePath);
      } catch {
        continue;
      }
      if (entry.isDirectory()) {
        directories.push(relativePath);
        await visit(relativePath);
      } else if (entry.isFile() && describe(relativePath).mediaKind !== 'other') {
        const previous = existing.get(relativePath);
        try {
          const filename = resolveFile(root, relativePath);
          const stat = await fs.promises.lstat(filename);
          const identity = diskIdentity(stat);
          const reuse =
            previous &&
            !previous.missingAt &&
            dirty &&
            !dirty.has(relativePath) &&
            verified.get(filename) === identity + '/' + previous.contentHash;
          const file = reuse
            ? previous
            : { relativePath, ...(await fingerprint(filename, signal, stat)) };
          files.push(file);
          observed.set(filename, identity + '/' + file.contentHash);
        } catch {
          unreadable.add(relativePath);
        }
      }
    }
  }
  await visit('');
  return { files, directories, unreadable, observed };
}

function byHash<T extends Found>(values: T[]) {
  const map = new Map<string, T[]>();
  for (const value of values) {
    const entries = map.get(value.contentHash) ?? [];
    entries.push(value);
    map.set(value.contentHash, entries);
  }
  return map;
}
export async function reconcile(
  kb: KnowledgeLibrary,
  spaceId: string,
  signal: AbortSignal,
  dirty?: Set<string>,
  stamps = new Map<string, Map<string, string>>(),
) {
  const db = kb.db;
  const root = kb.spaces.root(spaceId);
  const readAnchors = () =>
    db
      .prepare(
        'SELECT id,title,relativePath,fileMtime,fileSize,contentHash,missingAt,extension FROM documents WHERE spaceId=? ORDER BY id',
      )
      .all(spaceId) as unknown as Anchor[];
  const anchors = readAnchors();
  const existing = new Map(anchors.map((d) => [d.relativePath, d]));
  const { files, directories, unreadable, observed } = await walk(
    root,
    existing,
    stamps.get(spaceId) ?? new Map(),
    signal,
    dirty,
  );
  signal.throwIfAborted();
  if (kb.spaces.root(spaceId) !== root || JSON.stringify(anchors) !== JSON.stringify(readAnchors()))
    return false;
  stamps.set(spaceId, observed);
  const oldFolders = kb.spaces.folders.get(spaceId) ?? [];
  kb.spaces.folders.set(spaceId, directories);
  if (unreadable.size)
    kb.spaces.issues.set(spaceId, `有 ${unreadable.size} 份文件暂时无法读取，请稍后刷新。`);
  else kb.spaces.issues.delete(spaceId);
  const present = new Set(files.map((f) => f.relativePath));
  const absent = anchors.filter(
    (d) => !present.has(d.relativePath) && !unreadable.has(d.relativePath),
  );
  const added = files.filter((f) => !existing.has(f.relativePath));
  const sources = byHash(absent),
    destinations = byHash(added);
  const changed = files.filter((f) => {
    const old = existing.get(f.relativePath);
    return (
      !old || old.missingAt || old.contentHash !== f.contentHash || old.fileMtime !== f.fileMtime
    );
  });
  if (!changed.length && !absent.some((a) => !a.missingAt))
    return JSON.stringify(oldFolders) !== JSON.stringify(directories);
  kb.transaction(() => {
    const now = Date.now(),
      moved = new Set<string>();
    for (const file of changed) {
      const current = existing.get(file.relativePath);
      let doc = current;
      if (!doc) {
        const candidates = sources.get(file.contentHash) ?? [];
        const matches = destinations.get(file.contentHash) ?? [];
        if (candidates.length === 1 && matches.length === 1) doc = candidates[0];
        else {
          const same = (f: Found) =>
            describe(f.relativePath).extension === describe(file.relativePath).extension;
          if (candidates.filter(same).length === 1 && matches.filter(same).length === 1)
            doc = candidates.find(same);
        }
      }
      if (doc && !moved.has(doc.id)) {
        if (!current) {
          moved.add(doc.id);
          if (doc.title === path.posix.parse(doc.relativePath).name || !doc.title)
            db.prepare('UPDATE documents SET title=? WHERE id=?').run(
              path.posix.parse(file.relativePath).name,
              doc.id,
            );
        }
        kb.bindDocument(doc.id, spaceId, file.relativePath, file, now);
      } else kb.registerFile(spaceId, file.relativePath, file);
    }
    for (const doc of absent)
      if (!doc.missingAt && !moved.has(doc.id))
        db.prepare('UPDATE documents SET missingAt=?,updatedAt=? WHERE id=?').run(now, now, doc.id);
  });
  return true;
}

export class FolderMonitor {
  private monitors = new Map<string, { root: string; watcher: fs.FSWatcher }>();
  private stamps = new Map<string, Map<string, string>>();
  private timer?: ReturnType<typeof setTimeout>;
  private poll?: ReturnType<typeof setInterval>;
  private dirty = new Set<string>();
  private pending = Promise.resolve(false);
  private signal = new AbortController();
  private listener?: () => void;
  private readiness = '';
  constructor(private kb: KnowledgeLibrary) {}
  start(listener: () => void) {
    this.listener = listener;
    this.sync();
    if (!this.poll) this.poll = setInterval(() => this.schedule(), 60000).unref();
    this.schedule();
  }
  sync() {
    if (!this.listener || this.signal.signal.aborted) return;
    const spaces = this.kb.spaces.list().filter((s) => s.ready);
    for (const [id, entry] of this.monitors) {
      if (!spaces.some((s) => s.id === id) || this.kb.spaces.root(id) !== entry.root) {
        entry.watcher.close();
        this.monitors.delete(id);
      }
    }
    for (const space of spaces) {
      if (this.monitors.has(space.id)) continue;
      try {
        const root = this.kb.spaces.root(space.id);
        const watcher = fs.watch(root, { recursive: true, persistent: false }, (_, file) => {
          const relative = file?.split(path.sep).join('/');
          if (relative?.split('/').some(ignored)) return;
          if (relative) this.dirty.add(relative);
          this.schedule();
        });
        watcher.on('error', () => {
          watcher.close();
          this.monitors.delete(space.id);
          this.schedule();
        });
        this.monitors.set(space.id, { root, watcher });
      } catch {
        this.kb.spaces.issues.set(space.id, '目录监听不可用，将定期刷新。');
      }
    }
  }
  private schedule() {
    clearTimeout(this.timer);
    if (this.signal.signal.aborted) return;
    this.timer = setTimeout(() => {
      const dirty = this.dirty;
      this.dirty = new Set();
      void this.refresh(undefined, dirty)
        .then((changed) => {
          if (changed) this.listener?.();
        })
        .catch(() => {});
    }, 260).unref();
  }
  refresh(spaceId?: string, dirty?: Set<string>) {
    const job = this.pending
      .catch(() => false)
      .then(async () => {
        const signal = this.signal.signal;
        signal.throwIfAborted();
        this.sync();
        const spaces = this.kb.spaces.list();
        for (const id of this.stamps.keys()) {
          if (!spaces.some((s) => s.id === id && s.ready)) this.stamps.delete(id);
        }
        const readiness = JSON.stringify(spaces.map((s) => [s.id, s.ready, s.bound]));
        let changed = readiness !== this.readiness;
        this.readiness = readiness;
        for (const space of spaces) {
          if (spaceId && space.id !== spaceId) continue;
          if (!space.ready) continue;
          try {
            changed = (await reconcile(this.kb, space.id, signal, dirty, this.stamps)) || changed;
            if (space.issue !== this.kb.spaces.issues.get(space.id)) changed = true;
          } catch {
            signal.throwIfAborted();
            this.kb.spaces.issues.set(
              space.id,
              '目录暂时无法完整读取，已保留上次清单。请检查权限并刷新。',
            );
            changed = true;
          }
        }
        return changed;
      });
    this.pending = job;
    return job;
  }
  whenIdle() {
    return this.pending.then(
      () => {},
      () => {},
    );
  }
  close() {
    this.listener = undefined;
    this.signal.abort();
    clearTimeout(this.timer);
    clearInterval(this.poll);
    for (const { watcher } of this.monitors.values()) watcher.close();
    this.monitors.clear();
    this.stamps.clear();
  }
}
