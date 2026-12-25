export const ledgerImportKinds = {
  server: '服务器',
  database: '数据库',
  redis: 'Redis',
  other: '其他资源',
  access: '访问入口',
  service: '服务',
  node: '部署节点',
  account: '账号',
  job: '运行作业',
  backup: '备份策略',
} as const;
export type LedgerImportKind = keyof typeof ledgerImportKinds;
export const ledgerImportFieldKinds: readonly LedgerImportKind[] = [
  'server',
  'database',
  'redis',
  'other',
  'node',
  'job',
  'backup',
];
export type ImportReference = { candidate: string } | { existing: string };
export type ImportAccount = {
  id: string;
  name: string;
  username: string;
  notes: string;
  passwordRef: string | null;
};
export type ImportConnection = {
  id: string;
  label: string;
  address: string;
  port: string;
  role: string;
  server: ImportReference | null;
};
export type ImportCandidate = {
  advice?: ImportAdvice;
  update?: { targetId: string; fields: string[]; environmentOverride?: boolean };
  observed?: string[];
  id: string;
  kind: LedgerImportKind;
  name: string;
  sourceIds: string[];
  environmentNames: string[];
  environmentIds: string[] | null;
  tags: string[];
  address: string;
  port: string;
  notes: string;
  repository: string;
  fields: Record<string, string>;
  accounts: ImportAccount[];
  addresses: { id: string; label: string; url: string }[];
  connections: ImportConnection[];
  service: ImportReference | null;
  server: ImportReference | null;
  owner: ImportReference | null;
  username: string;
  passwordRef: string | null;
  frequency: string;
  status: 'active' | 'inactive' | 'unverified';
  mode: 'fixed' | 'scheduled';
  count: string;
  selected: boolean;
  reviewed: boolean;
  confirmDuplicate: boolean;
  warnings: string[];
};
export type ImportSource = {
  id: string;
  parentId?: string;
  origin?: 'hyperlink';
  location: string;
  text: string;
  hidden?: 'password' | 'unsupported';
};
export type LedgerImportInput = {
  systemId: string;
  kind: LedgerImportKind | 'all';
  text?: string;
  documentIds?: string[];
};
export type ImportDraft = {
  candidates: ImportCandidate[];
  newEnvironments: NewImportEnvironment[];
};
export type ImportCorrection = ImportDraft & {
  id: string;
  command: string;
  revision: number;
  selection?: ImportAnalysis;
};
export type LedgerImportState = {
  revision?: number;
  environments?: NewImportEnvironment[];
  conversation?: { role: 'user' | 'assistant'; content: string }[];
  undoToken?: string;
  refining?: boolean;
  providerId?: string;
  model?: string;

  origins?: { label: string; documentId?: string; pages: number }[];
  lockedRefs?: string[];
  lockVersion?: number;

  id: string;
  systemId: string;
  kind: LedgerImportKind | 'all';
  filename: string;
  phase: 'parsing' | 'ready' | 'analyzing' | 'review' | 'failed' | 'cancelled' | 'complete';
  progress: { completed: number; total: number; message: string };
  analysisLabel?: string;
  sourceCount: number;
  passwordSources: { id: string; location: string }[];
  unmatchedSourceIds: string[];
  candidates: ImportCandidate[];
  warnings: string[];
  error: string | null;
  created: number;
  updated?: number;
};
export type ImportSelection = { id: string; providerId: string; model: string };
export type ImportPlan = {
  token: string;
  riskToken?: string;
  remote: boolean;
  parser?: string;
  count: number;
  detail: boolean;
  needsKey: boolean;
};
export type ImportAnalysis = ImportSelection & { consent?: string; riskConsent?: string };
export type LocalLedgerImportSnapshot = { job: LedgerImportState | null };
export type NewImportEnvironment = { tempId: string; name: string };
export type LedgerImportCommit = {
  newEnvironments?: NewImportEnvironment[];
  linkDocumentIds?: string[];
  operationDocumentId?: string | null;

  id: string;
  candidates: ImportCandidate[];
  passwordEdits: Record<string, string>;
};
export type LegacyImportInfo = {
  service?: { name: string; baseUrl: string; model: string; token: string };
  directory?: string;
};
export interface LocalLedgerImportAPI {
  legacyInfo(): Promise<LegacyImportInfo>;
  handleLegacy(action: 'migrate' | 'ignore', token: string): Promise<LegacyImportInfo>;
  state(): Promise<LocalLedgerImportSnapshot>;
  sources(id: string, sourceIds: string[]): Promise<ImportSource[]>;
  prepare(input: LedgerImportInput): Promise<LocalLedgerImportSnapshot>;
  chooseFile(input: LedgerImportInput): Promise<LocalLedgerImportSnapshot | null>;
  plan(input: ImportSelection): Promise<ImportPlan>;
  analyze(input: ImportAnalysis): Promise<LocalLedgerImportSnapshot>;
  refine(input: ImportCorrection): Promise<LocalLedgerImportSnapshot>;
  undo(id: string, token: string): Promise<LocalLedgerImportSnapshot>;
  stopRefinement(id: string): Promise<void>;
  recover(id: string): Promise<LocalLedgerImportSnapshot>;
  cancel(id: string): Promise<LocalLedgerImportSnapshot>;
  discard(id: string): Promise<void>;
  commit(input: LedgerImportCommit): Promise<import('./types').MutationResult>;
  onChanged(handler: () => void): () => void;
}

export type ImportAdvice = {
  location: string;
  section: string;
  environmentIds: string[];
  environmentReason: string;
  peerIds: string[];
  modelPeerId?: string;
  modelTargetId?: string;
  existingIds: string[];
  action: 'new' | 'skip' | 'update' | 'append';
  targetId?: string;
  fields: string[];
  evidence: string;
};

export function importAccounts(row: ImportCandidate) {
  if (!row.selected) return [];
  if (row.update)
    return row.accounts.filter((a) => row.update!.fields.includes('addAccount:' + a.id));
  return row.kind === 'account' ? [row] : row.accounts;
}
