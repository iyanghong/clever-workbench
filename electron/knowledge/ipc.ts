import { Readable } from 'node:stream';
import { dialog, shell, type BrowserWindow } from 'electron';
import type { KnowledgeCommand } from '../../src/knowledge-types';
import type { Store } from '../store';

export function registerKnowledge(
  register: (channel: string, handler: (...args: any[]) => unknown) => void,
  store: Store,
  agent: import('../agent/service').AgentService,
  window: () => BrowserWindow,
  writable: (generation?: string) => void,
  changed: (purged?: string) => void,
) {
  function start() {
    const kb = store.knowledge;
    kb.onExtracted = (id) => {
      if (store.knowledge === kb) agent.parser.enqueue(id);
    };
    kb.onParsed(() => {
      if (store.knowledge === kb) changed();
    });
    kb.monitor.start(() => {
      if (store.knowledge === kb) changed();
    });
  }
  start();
  register('knowledge-unbound', () => ({
    spaces: store.knowledge.spaces
      .list()
      .filter((s) => !s.ready)
      .map(({ id, name }) => ({ id, name })),
    legacy: Number(
      store.db.prepare('SELECT count(*) n FROM documents WHERE spaceId IS NULL').get()!.n,
    ),
  }));
  register('knowledge-progress', (id) => agent.parser.status(id));
  register('knowledge-enhance', (id) => {
    writable();
    return agent.parser.run(id);
  });
  register('knowledge-cancel', (id) => agent.parser.cancel(id));
  register('knowledge-parser-test', (draft) => {
    writable();
    return agent.parser.test(draft);
  });
  register('knowledge-parser-save', (draft) => {
    writable();
    const result = agent.saveParser(draft);
    changed();
    return result;
  });
  register('knowledge-save-note', (id) => {
    writable();
    const createdId = agent.parser.saveNote(id);
    changed();
    return { createdId, snapshot: store.snapshot() };
  });
  register('knowledge-details', (id: string) => {
    const { doc } = store.knowledge.file(id);
    const result = store.knowledge.parsed(id);
    if (!result) store.knowledge.schedule();
    return {
      url: `workbench-asset://preview/${store.generation}/${encodeURIComponent(id)}/${doc.contentHash}`,
      hasText: !!result?.markdown.trim(),
      status: result?.status ?? 'parsing',
      error: result?.error,
      parserKind: result?.parserKind,
      locations:
        store.knowledge.cache.locations(id, doc.contentHash) ??
        (result?.sections ?? []).slice(0, 3000).map((section) => ({
          locator: section.locator,
          notes: section.notes?.slice(0, 8000),
          excerpt: section.text.slice(0, 130),
        })),
    };
  });
  register('knowledge-sheet', (...args: Parameters<typeof store.knowledge.sheet>) =>
    store.knowledge.sheet(...args),
  );
  register('knowledge-search', (query: string) => store.knowledgeMatches(query));
  register('knowledge-command', async (command: KnowledgeCommand) => {
    const generation = store.generation;
    const kb = store.knowledge;
    writable(generation);
    if (!command || typeof command !== 'object') throw Error('知识空间操作无效。');
    let createdId: string | undefined, purged: string | undefined;
    switch (command.type) {
      case 'mount':
      case 'rebind':
      case 'migrate': {
        const selection = await dialog.showOpenDialog(window(), {
          title:
            command.type === 'migrate'
              ? '选择迁出目标文件夹'
              : command.type === 'mount'
                ? '选择知识空间文件夹'
                : '重新绑定本地目录',
          properties: ['openDirectory', 'createDirectory'],
        });
        writable(generation);
        if (selection.canceled || !selection.filePaths[0]) return null;
        const folder = selection.filePaths[0];
        if (command.type === 'mount')
          createdId = kb.mount(folder, command.name, command.accessMode);
        else if (command.type === 'migrate') createdId = kb.migrate(folder, command.trash);
        else kb.rebind(command.spaceId, folder);
        await kb.refresh(command.type === 'rebind' ? command.spaceId : createdId);
        break;
      }
      case 'configure':
        if (command.rules) {
          agent.policy.configureSpace(command);
          agent.index.removeExcludedImmediately();
        } else
          kb.configure(
            command.spaceId,
            command.name,
            command.accessMode,
            command.isDefault,
            command.autoEnhancedParse,
          );
        break;
      case 'detach':
        kb.detach(command.spaceId);
        kb.monitor.sync();
        break;
      case 'folder':
        kb.folder(command.spaceId, command.directory);
        break;
      case 'refresh':
        await kb.refresh(command.spaceId);
        break;
      case 'import':
        createdId = kb.importFile(command.spaceId, command.directory, command.name, command.bytes);
        break;
      case 'move':
        kb.move(command.id, command.target);
        break;
      case 'relocate':
        kb.relocate(command.id, command.target);
        break;
      case 'approve':
        kb.approve(command.id, command.hash);
        break;
      case 'open':
      case 'reveal':
        await kb.external(command.id, command.type, async (filename) => {
          if (command.type === 'reveal') shell.showItemInFolder(filename);
          else if (await shell.openPath(filename))
            throw Error('无法打开文件，请检查系统默认应用。');
        });
        break;
      case 'trash':
        if (!command.version) throw Error('请刷新后重新确认删除。');
        await kb.trash(
          command.id,
          async (file) => {
            try {
              await shell.trashItem(file);
            } catch {
              throw Error(
                '系统废纸篓不可用。请检查文件占用与目录权限，或在文件管理器中处理后刷新。',
              );
            }
          },
          command.version,
        );
        purged = command.id;
        break;
      case 'forget':
        kb.forget(command.id);
        purged = command.id;
        break;
      default:
        throw Error('不支持此知识空间操作。');
    }
    writable(generation);
    changed(purged);
    return { snapshot: store.snapshot(), createdId };
  });
  return start;
}

const resourceHeaders = {
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};
export function knowledgeResource(store: Store, url: URL): Response {
  try {
    const [, generation, id, ...parts] = url.pathname.split('/');
    if (generation !== store.generation || !id || !parts.length) throw Error();
    if (url.hostname === 'preview') {
      const file = store.knowledge.preview(decodeURIComponent(id), parts[0], () => {
        if (store.generation !== generation) throw Error('资料已切换。');
      });
      const stream = Readable.toWeb(file.stream, {
        strategy: { highWaterMark: 512 * 1024, size: (chunk) => chunk.byteLength },
      }) as ReadableStream<Uint8Array>;
      return new Response(stream, {
        headers: {
          ...resourceHeaders,
          'Content-Type': file.mimeType,
          'Content-Length': String(file.fileSize),
          'Access-Control-Allow-Origin': '*',
        },
      });
    }
    const image = store.knowledge.image(
      decodeURIComponent(id),
      parts.map(decodeURIComponent).join('/'),
    );
    return new Response(new Uint8Array(image.bytes), {
      headers: { ...resourceHeaders, 'Content-Type': image.mimeType },
    });
  } catch {
    return new Response(null, { status: 404 });
  }
}
