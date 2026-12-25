import path from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import type { Store } from '../store';
import type { AgentSettings } from '../../src/agent-types';
import type { ActionInput } from '../../src/marketplace-types';
import { directoryAllowed } from '../../src/knowledge-types';
let selected = '';
export function selectZipDirectory(value?: string) {
  selected = value ? realpathSync(value) : '';
}
export function gitInput(
  store: Store,
  settings: AgentSettings,
  input: ActionInput,
  locked = false,
) {
  const denied = Error('Git 预览只允许当前 ZIP 源目录或已授权的知识空间目录。');
  if (locked) throw denied;
  try {
    const raw = String(input.source ?? '');
    const id = String(input.spaceId ?? '');
    const source = realpathSync(
      id ? path.resolve(store.knowledge.spaces.root(id), raw) : raw || selected,
    );
    if (!statSync(source).isDirectory()) throw denied;
    if (!id && selected && source === selected) return { ...input, source };
    if (settings.capabilities.documentsRead)
      for (const key of Object.keys(settings.authorizedSpaces)) {
        if (id && key !== id) continue;
        let root: string;
        try {
          root = store.knowledge.spaces.root(key);
        } catch {
          continue;
        }
        const rel = path.relative(root, source).split(path.sep).join('/');
        if (
          path.isAbsolute(rel) ||
          rel === '..' ||
          rel.startsWith('../') ||
          !directoryAllowed(settings.authorizedSpaces, key, rel)
        )
          continue;
        return { ...input, source };
      }
  } catch {
    throw denied;
  }
  throw denied;
}
