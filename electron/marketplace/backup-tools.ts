import fs from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { InstalledTool } from '../../src/marketplace-types';
import { version } from '../../package.json';
import { extract, packageName, readInstalled, readLimited, verifyInstalled } from './repository';
import { readSources } from './sources';
import { inspectToolPackage, packageLimit } from './package';
import { jsonValue, stringField } from './validation';

export const packageEntry = /^tool-packages\/([0-9a-f]{64})\.cwbtool$/;
type ToolBackup = {
  installedTools?: number;
  files: Record<string, { size: number; sha256: string }>;
};

export function toolRows(db: DatabaseSync) {
  const tools = readInstalled(db);
  const installed = new Set(tools.map((tool) => tool.id));
  const totals = new Map<string, number>();
  for (const row of db.prepare('SELECT toolId,key,value,updatedAt FROM tool_kv').iterate()) {
    const id = String(row.toolId),
      key = stringField(row.key, 256);
    if (
      !installed.has(id) ||
      !Number.isSafeInteger(row.updatedAt) ||
      typeof row.value !== 'string' ||
      Buffer.byteLength(row.value) > 128 * 1024
    )
      throw Error('工具偏好格式无效或单项超过 128 KB。');
    const used = (totals.get(id) ?? 0) + Buffer.byteLength(row.value) + Buffer.byteLength(key);
    if (used > 2 * 1024 ** 2) throw Error('工具偏好总量超过 2 MB。');
    totals.set(id, used);
    try {
      jsonValue(JSON.parse(row.value), 128 * 1024);
    } catch {
      throw Error('工具偏好格式无效。');
    }
  }
  const sources = readSources(db);
  if (
    !sources.some((s) => s.builtin) ||
    sources.filter((s) => s.hasToken).length !==
      Number(db.prepare('SELECT count(*) n FROM tool_source_secrets').get()!.n)
  )
    throw Error('工具源配置或凭据缺失。');
  return tools;
}

async function readPackage(directory: string, tool: InstalledTool) {
  try {
    const root = path.join(directory, 'tool-packages');
    if (!(await fs.lstat(root)).isDirectory()) throw Error();
    const bytes = await readLimited(path.join(root, packageName(tool.packageHash)), packageLimit);
    const pkg = await inspectToolPackage(bytes, version);
    verifyInstalled(tool, pkg);
    return pkg;
  } catch (cause) {
    throw Error(
      '工具「' + tool.name + '」的工具包缺失、损坏或不兼容。请核对版本并重新安装或选择其他备份。',
      { cause },
    );
  }
}

// Copy the validated bytes into the private snapshot. A later upgrade cannot change the ZIP being encrypted.
export async function stageTools(directory: string, staging: string, tools: InstalledTool[]) {
  const result: { name: string; file: string }[] = [];
  if (tools.length) await fs.mkdir(path.join(staging, 'tool-packages'), { mode: 0o700 });
  for (const tool of tools) {
    const pkg = await readPackage(directory, tool);
    const name = 'tool-packages/' + packageName(pkg.hash);
    const file = path.join(staging, name);
    await fs.writeFile(file, pkg.bytes, { flag: 'wx', mode: 0o600 });
    result.push({ name, file });
  }
  return result;
}

export async function verifyToolBackup(
  directory: string,
  db: DatabaseSync,
  manifest: ToolBackup,
  rebuild = false,
) {
  const tools = toolRows(db);
  const entries = Object.keys(manifest.files).filter((name) => packageEntry.test(name));
  if ((manifest.installedTools ?? 0) !== tools.length || entries.length !== tools.length)
    throw Error('备份工具数量或工具包清单不一致。');
  const runtime = path.join(directory, 'tool-runtime');
  if (rebuild) {
    // This directory belongs to the isolated, authenticated restore operation, including on retry.
    await fs.rm(runtime, { recursive: true, force: true });
    await fs.mkdir(runtime, { mode: 0o700 });
  }
  for (const tool of tools) {
    const record = manifest.files['tool-packages/' + packageName(tool.packageHash)];
    if (record?.size !== tool.packageSize || record.sha256 !== tool.packageHash)
      throw Error('工具包与安装记录不一致。');
    const pkg = await readPackage(directory, tool);
    if (rebuild) await extract(path.join(runtime, tool.id), pkg);
  }
}
