import { diffLines, type DiffResult, type DiffRow } from '../../src/shared/text-diff.ts';

export type DiffMode = 'text' | 'json' | 'env';
export type { DiffResult, DiffRow };

export const MAX_CONFIG_DIFF_LINES = 50_000;

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[\n${value.map((item) => stableJson(item)).join(',\n')}\n]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    return `{\n${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',\n')}\n}`;
  }
  return JSON.stringify(value);
}

function normalizeJson(input: string) {
  const value = JSON.parse(input) as unknown;
  return JSON.stringify(JSON.parse(stableJson(value)), null, 2);
}

function normalizeEnv(input: string) {
  const values = new Map<string, string>();
  for (const [index, original] of input.split(/\r?\n/).entries()) {
    const line = original.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/.exec(line);
    if (!match) throw new Error(`.env 第 ${index + 1} 行无法识别，应为 KEY=value。`);
    values.set(match[1], match[2].trim());
  }
  return [...values.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

function lines(input: string, mode: DiffMode, ignoreWhitespace: boolean) {
  const normalized =
    mode === 'json' ? normalizeJson(input) : mode === 'env' ? normalizeEnv(input) : input;
  const result = normalized.split(/\r?\n/);
  return ignoreWhitespace && mode === 'text'
    ? result.map((line) => line.trim().replace(/\s+/g, ' '))
    : result;
}

export function compareConfigurations(
  leftInput: string,
  rightInput: string,
  mode: DiffMode,
  ignoreWhitespace = false,
): DiffResult {
  const left = lines(leftInput, mode, ignoreWhitespace);
  const right = lines(rightInput, mode, ignoreWhitespace);
  if (left.length > MAX_CONFIG_DIFF_LINES || right.length > MAX_CONFIG_DIFF_LINES)
    throw new Error(`单次最多对比 ${MAX_CONFIG_DIFF_LINES} 行，请先缩小配置范围。`);
  return diffLines(left, right);
}
