export const COMMON_NOISE_NAMES = new Set([
  '.git',
  'node_modules',
  '.DS_Store',
  'Thumbs.db',
  '.svn',
  '.hg',
  '__pycache__',
]);

export type IgnoreRule = {
  baseDir: string; // '' for root, or POSIX path 'a/b'
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  matchBasenameOnly: boolean;
  regex: RegExp;
};

function globToRegexSource(pattern: string): string {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1);
      if (end > i + 1) {
        let body = pattern.slice(i + 1, end);
        if (body.startsWith('!')) body = `^${body.slice(1)}`;
        out += `[${body}]`;
        i = end;
      } else {
        out += '\\[';
      }
    } else if ('\\^$.|+(){}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export function parseIgnorePattern(rawLine: string, baseDir = ''): IgnoreRule | null {
  let line = rawLine.replace(/\r$/, '');
  // Trim trailing unescaped spaces
  line = line.replace(/(?<!\\)\s+$/, '');
  if (!line || line.startsWith('#')) return null;

  let negated = false;
  if (line.startsWith('!')) {
    negated = true;
    line = line.slice(1);
  }
  if (line.startsWith('\\#') || line.startsWith('\\!')) {
    line = line.slice(1);
  }
  if (!line) return null;

  let dirOnly = false;
  if (line.endsWith('/')) {
    dirOnly = true;
    line = line.slice(0, -1);
  }
  if (!line) return null;

  let anchored = false;
  if (line.startsWith('/')) {
    anchored = true;
    line = line.slice(1);
  } else if (line.includes('/')) {
    anchored = true;
  }

  const matchBasenameOnly = !anchored && !line.includes('/');
  const source = globToRegexSource(line);
  const regex = new RegExp(`^${source}$`);
  return {
    baseDir,
    negated,
    dirOnly,
    anchored,
    matchBasenameOnly,
    regex,
  };
}

export function parseGitignoreContent(content: string, baseDir = ''): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const line of content.split('\n')) {
    const parsed = parseIgnorePattern(line, baseDir);
    if (parsed) rules.push(parsed);
  }
  return rules;
}

export function parseCustomIgnoreRules(input: string): IgnoreRule[] {
  if (!input.trim()) return [];
  const rules: IgnoreRule[] = [];
  for (const chunk of input.split(/[\r\n,]+/)) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const parsed = parseIgnorePattern(trimmed, '');
    if (parsed) rules.push(parsed);
  }
  return rules;
}

export function matchesIgnoreRule(
  rule: IgnoreRule,
  relativePath: string,
  isDirectory: boolean,
): boolean {
  if (rule.dirOnly && !isDirectory) return false;
  let scoped = relativePath;
  if (rule.baseDir) {
    const prefix = `${rule.baseDir}/`;
    if (!relativePath.startsWith(prefix)) return false;
    scoped = relativePath.slice(prefix.length);
  }
  if (rule.matchBasenameOnly) {
    const slash = scoped.lastIndexOf('/');
    const base = slash === -1 ? scoped : scoped.slice(slash + 1);
    return rule.regex.test(base);
  }
  return rule.regex.test(scoped);
}

export function isIgnoredPath(
  relativePath: string,
  name: string,
  isDirectory: boolean,
  options: {
    ignoreCommonNoise: boolean;
    gitignoreRules: readonly IgnoreRule[];
    customRules: readonly IgnoreRule[];
  },
): boolean {
  if (options.ignoreCommonNoise && COMMON_NOISE_NAMES.has(name)) {
    return true;
  }
  let ignored = false;
  for (const rule of options.gitignoreRules) {
    if (matchesIgnoreRule(rule, relativePath, isDirectory)) {
      ignored = !rule.negated;
    }
  }
  for (const rule of options.customRules) {
    if (matchesIgnoreRule(rule, relativePath, isDirectory)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}
