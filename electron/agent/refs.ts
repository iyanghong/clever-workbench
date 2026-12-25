import { randomUUID, createHash } from 'node:crypto';
import type { ActionInput } from '../../src/marketplace-types';
import { jsonValue } from '../marketplace/validation';

export type Source = { action: string; input: ActionInput; hash: string };
type Entry = {
  session: string;
  scope: string;
  policy: string;
  text: string;
  sources: Source[];
  tools: string[];
};
export function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export class SessionRefs {
  private entries = new Map<string, Entry>();
  clear(session?: string) {
    for (const [id, v] of this.entries)
      if (!session || v.session === session) this.entries.delete(id);
  }
  save(v: Entry) {
    if (Buffer.byteLength(v.text) > 1_900_000 || v.sources.length > 16) return;
    const id = randomUUID().slice(0, 12);
    this.entries.set(id, v);
    while (this.entries.size > 24) this.entries.delete(this.entries.keys().next().value!);
    return id;
  }
  async expand(
    input: ActionInput,
    session: string,
    scope: string,
    policy: string,
    check: (entry: Entry) => Promise<void>,
  ) {
    const sources = new Map<string, Source>(),
      tools = new Set<string>(),
      checked = new Set<Entry>();
    let remaining = 1_900_000;
    const replace = (v: unknown): unknown => {
      if (!v || typeof v !== 'object') return v;
      if (Object.hasOwn(v, '$ref')) {
        const id = (v as { $ref: string }).$ref,
          entry = this.entries.get(id);
        if (
          Object.keys(v).length !== 1 ||
          !entry ||
          entry.session !== session ||
          entry.scope !== scope ||
          entry.policy !== policy
        )
          throw Error('数据句柄已失效、跨会话或超出授权范围，请重新读取。');
        remaining -= Buffer.byteLength(entry.text);
        if (remaining < 0) throw Error('引用数据超过工具体积上限。');
        checked.add(entry);
        for (const s of entry.sources) sources.set(s.hash, s);
        for (const id of entry.tools) tools.add(id);
        return entry.text;
      }
      if (Array.isArray(v)) return v.map(replace);
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, replace(x)]));
    };
    jsonValue(input);
    const value = replace(input) as ActionInput;
    jsonValue(value);
    for (const entry of checked) await check(entry);
    return { value, sources: [...sources.values()], tools: [...tools] };
  }
}
