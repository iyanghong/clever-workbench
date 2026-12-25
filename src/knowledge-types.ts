export type SpaceAccess = 'read-write' | 'read-only';
export type KnowledgeSpace = {
  id: string;
  name: string;
  accessMode: SpaceAccess;
  isDefault: boolean;
  ready: boolean;
  bound: boolean;
  directories: string[];
  autoEnhancedParse: boolean;
  issue?: string;
};
export type MediaKind =
  'note' | 'text' | 'pdf' | 'word' | 'excel' | 'ppt' | 'image' | 'legacy-office' | 'other';
export type DiskVersion = { contentHash: string; fileMtime: number };
export type FileAnchor = DiskVersion & {
  spaceId: string;
  relativePath: string;
  mediaKind: MediaKind;
  extension: string;
  mimeType: string;
  fileSize: number;
  missingAt: number | null;
  sensitivityStatus: 'clean' | 'pending-review' | 'approved';
  sensitivityFindings: string[];
  scanSuspected: boolean;
  enhancedParseMode: 'inherit' | 'auto' | 'manual';
};
export function textFile(extension?: string) {
  return (
    extension === 'csv' ||
    extension === 'md' ||
    extension === 'markdown' ||
    (!!extension && textExtensions.includes(extension))
  );
}
export const textExtensions =
  'txt json jsonl yaml yml log xml ini toml sql html htm css js jsx mjs ts tsx py java kt go rs c cpp h hpp cs sh bash zsh php rb swift vue scss conf properties mdx'.split(
    ' ',
  );
export const mediaLabels: Record<MediaKind, string> = {
  note: '笔记',
  text: '文本与代码',
  pdf: 'PDF',
  word: 'Word',
  excel: '表格',
  ppt: '演示文稿',
  image: '图片',
  'legacy-office': '旧版 Office',
  other: '其他',
};
export type KnowledgeTarget = { spaceId?: string; directory?: string };
export type NoteTarget = Required<KnowledgeTarget>;
export function writableTargets(
  spaces: KnowledgeSpace[],
  permissions: SpacePermissions,
): NoteTarget[] {
  return spaces
    .filter((s) => s.ready && s.accessMode === 'read-write')
    .flatMap((s) =>
      [...new Set(['', ...s.directories])]
        .filter((d) => directoryAllowed(permissions, s.id, d))
        .map((directory) => ({ spaceId: s.id, directory })),
    );
}
export type KnowledgeLocator = {
  type: 'heading' | 'page' | 'sheet' | 'slide' | 'line';
  label: string;
  anchor: string;
  highlight?: string;
};

export type KnowledgeCommand =
  | { type: 'mount'; name: string; accessMode: SpaceAccess }
  | {
      type: 'configure';
      spaceId: string;
      name: string;
      accessMode: SpaceAccess;
      isDefault: boolean;
      autoEnhancedParse?: boolean;
      rules?: { agent: 'all' | string[]; automatic: 'all' | string[] };
    }
  | { type: 'rebind' | 'detach'; spaceId: string }
  | { type: 'migrate'; trash: 'export' | 'discard' }
  | { type: 'refresh'; spaceId?: string }
  | { type: 'folder'; spaceId: string; directory: string }
  | { type: 'import'; spaceId: string; directory: string; name: string; bytes: Uint8Array }
  | { type: 'move' | 'relocate'; id: string; target: string }
  | { type: 'approve'; id: string; hash: string }
  | { type: 'open' | 'reveal'; id: string }
  | { type: 'trash'; id: string; version: DiskVersion & { relativePath: string } }
  | { type: 'forget'; id: string };
export type KnowledgeAPI = {
  unbound(): Promise<{ spaces: { id: string; name: string }[]; legacy: number }>;
  onRaster(listener: (request: RasterRequest) => Promise<Uint8Array>): () => void;
  onProgress(listener: (progress: ParseProgress) => void): () => void;
  progress(id: string): Promise<ParseProgress | undefined>;
  enhance(id: string): Promise<void>;
  cancel(id: string): Promise<void>;
  saveNote(id: string): Promise<import('./types').MutationResult>;
  testParser(input: EnhancedParserDraft): Promise<number>;
  saveParser(input: EnhancedParserDraft): Promise<import('./agent-types').AgentSettings>;
  execute(command: KnowledgeCommand): Promise<import('./types').MutationResult | null>;
  onChanged(listener: () => void): () => void;
  details(id: string): Promise<PreviewInfo>;
  sheet(id: string, name: string, offset: number, limit: number, query: string): Promise<SheetPage>;
  ledger(id: string | string[], systemId: string): Promise<void>;
  search(query: string): Promise<KnowledgeSearchMatch[]>;
};

export type ParsedSection = { locator: KnowledgeLocator; text: string; notes?: string };
export type ParserKind = 'pure-js' | 'vlm' | 'docling' | 'mineru';
export type ParsedDocument = {
  status: 'ready' | 'skipped' | 'failed';
  parserKind: ParserKind;
  sections: ParsedSection[];
  markdown: string;
  scanSuspected: boolean;
  error?: string;
  parsedAt: number;
  contentHash: string;
};
export type SheetRow = { number: number; cells: string[] };
export type SheetPage = {
  sheet: string;
  names: string[];
  columns: number;
  merges: boolean;
  rows: SheetRow[];
  total: number;
};
export type KnowledgeSearchMatch = { id: string; snippet: string; locator?: KnowledgeLocator };

export type PreviewInfo = {
  url: string;
  hasText: boolean;
  status: ParsedDocument['status'] | 'parsing';
  error?: string;
  parserKind?: ParserKind;
  locations: Array<{ locator: KnowledgeLocator; notes?: string; excerpt: string }>;
};

export type SpacePermissions = Record<string, 'all' | string[]>;
export function directoryAllowed(
  permissions: SpacePermissions,
  spaceId: string,
  directory: string,
) {
  const scope = Object.hasOwn(permissions, spaceId) ? permissions[spaceId] : undefined;
  return (
    scope === 'all' ||
    (Array.isArray(scope) &&
      scope.some((prefix) => directory === prefix || directory.startsWith(prefix + '/')))
  );
}
export function directoryOf(file: string) {
  return file.slice(0, Math.max(0, file.lastIndexOf('/')));
}
export type EnhancedParserConfig = {
  enabled: boolean;
  kind: 'vlm' | 'docling' | 'mineru';
  providerId: string | null;
  baseUrl: string;
  model: string;
  cloudConsentAt: number | null;
  autoScanDirectories: SpacePermissions;
  hasApiKey?: boolean;
};
export type EnhancedParserDraft = Omit<
  EnhancedParserConfig,
  'cloudConsentAt' | 'hasApiKey' | 'autoScanDirectories'
> & {
  autoScanDirectories?: SpacePermissions;
  confirmCloudConsent?: boolean;
  apiKey?: string;
  clearApiKey?: boolean;
};
export type ParseProgress = {
  id: string;
  phase: 'queued' | 'preparing' | 'uploading' | 'saving' | 'failed' | 'done' | 'cancelled';
  message: string;
  page?: number;
  total?: number;
};
export type RasterRequest = { token: string; url: string; page: number };
export type RasterResult = { token: string; bytes?: Uint8Array };

export function spaceContext(id: string) {
  const slash = id.indexOf('/');
  return {
    spaceId: slash < 0 ? id : id.slice(0, slash),
    directory: slash < 0 ? '' : id.slice(slash + 1),
  };
}
export function scopeLabel(kind: string) {
  return (
    (
      {
        space: '知识空间',
        directory: '目录',
        document: '文档',
        task: '任务',
        system: '系统',
      } as Record<string, string>
    )[kind] ?? ''
  );
}
export function matchesDirectory(file: string, directory: string) {
  return !directory || file.startsWith(directory + '/');
}
