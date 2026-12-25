import type {
  LedgerCopySelection,
  LedgerCopyRequest,
  LedgerCopyPreview,
} from './ledger-copy-types';
import type {
  WorkspaceLedgerCommand,
  LedgerScope,
  DeploymentNode,
  Operation,
  LedgerBatch,
} from './ledger-workspace-types';
import type { Favorite, FavoriteCommand } from './home-types';
import type { ExportFormat, SystemExportOptions, SystemExportResult } from './export-types';
import type { SearchHit } from './search-types';
import type {
  SecretKind,
  VaultIdleMinutes,
  VaultStatus,
  AccountCopyTarget,
  ResourceCopyTarget,
  AccessCopyTarget,
} from './vault-types';
import type { DocumentCommand, DocumentRecord, DocumentSummary } from './document-types';
import type { JSONContent } from '@tiptap/core';
import type {
  LedgerCommand,
  SystemRecord,
  SystemProject,
  EnvironmentRecord,
  ServiceRecord,
  DeploymentRecord,
  ResourceRecord,
  AccountRecord,
  AccessEntry,
  LedgerCapture,
} from './ledger-types';
export type Project = { id: string; name: string; color: string; archivedAt: number | null };
export type TaskSummary = {
  tagIds?: string[];
  dueAt?: import('./task-time').TaskTime | null;
  urgentAt?: import('./task-time').TaskTime | null;
  history?: string;
  id: string;
  title: string;
  projectId: string | null;
  systemId?: string | null;
  environmentId?: string | null;
  resourceId?: string | null;
  createdAt: number;
  startedAt: number;
  completedAt: number | null;
  deletedAt: number | null;
};
export type Task = TaskSummary & { content: JSONContent; markdown: string };
export type Draft = {
  tagIds?: string[];
  dueAt?: import('./task-time').TaskTime | null;
  urgentAt?: import('./task-time').TaskTime | null;
  history?: string;
  title: string;
  projectId: string | null;
  systemId?: string | null;
  environmentId?: string | null;
  resourceId?: string | null;
  content: JSONContent;
  markdown: string;
  startedAt?: number;
};
export type Settings = {
  theme: 'system' | 'light' | 'dark';
  vaultIdleMinutes: VaultIdleMinutes;
  reduceTransparency: boolean;
  highContrast: boolean;
  reduceMotion: boolean;
  backupDir: string;
  autoBackup: boolean;
  lastBackupAt: number | null;
  lastBackupError: string | null;
};
export type SystemAppearance = { reduceTransparency: boolean; highContrast: boolean };
export type Snapshot = {
  taskTags?: import('./task-tags').TaskTag[];
  scopes: LedgerScope[];
  deploymentNodes: DeploymentNode[];
  operations: Operation[];
  accessEntries: AccessEntry[];
  favorites: Favorite[];
  installedTools?: Pick<
    import('./marketplace-types').InstalledTool,
    'id' | 'name' | 'version' | 'icon' | 'iconData'
  >[];
  documents: DocumentSummary[];
  knowledgeSpaces?: import('./knowledge-types').KnowledgeSpace[];
  resources: ResourceRecord[];
  accounts: AccountRecord[];
  environments: EnvironmentRecord[];
  services: ServiceRecord[];
  deployments: DeploymentRecord[];
  systems: SystemRecord[];
  systemProjects: SystemProject[];
  tasks: TaskSummary[];
  projects: Project[];
  draft: Draft | null;
  settings: Settings;
};
export type Command =
  | import('./task-tags').TaskTagCommand
  | WorkspaceLedgerCommand
  | FavoriteCommand
  | DocumentCommand
  | LedgerCommand
  | { type: 'task.create'; draft: Draft; consumeDraft?: boolean }
  | {
      type: 'task.edit';
      complete?: boolean;
      tagIds?: string[];
      dueAt?: import('./task-time').TaskTime | null;
      urgentAt?: import('./task-time').TaskTime | null;
      id: string;
      title: string;
      content: JSONContent;
      markdown: string;
      projectId: string | null;
      systemId?: string | null;
      environmentId?: string | null;
      resourceId?: string | null;
    }
  | {
      type: 'task.complete';
      id: string;
      complete: boolean;
      restoreProject?: boolean;
      completedAt?: number;
    }
  | { type: 'task.assign-system'; ids: string[]; systemId: string | null }
  | { type: 'task.dates'; id: string; startedAt: number; completedAt: number | null }
  | { type: 'task.delete'; id: string }
  | { type: 'task.restore'; id: string; destination?: 'original' | 'unclassified' }
  | { type: 'task.purge'; id?: string }
  | { type: 'project.create'; name: string; color: string }
  | { type: 'project.edit'; id: string; name: string; color: string }
  | { type: 'project.archive'; id: string; archived: boolean }
  | { type: 'project.delete'; id: string }
  | {
      type: 'settings';
      theme?: Settings['theme'];
      vaultIdleMinutes?: VaultIdleMinutes;
      autoBackup?: boolean;
      reduceTransparency?: boolean;
      highContrast?: boolean;
      reduceMotion?: boolean;
    };
export type MutationResult = { snapshot: Snapshot; createdId?: string };
export type Asset = { src: string; name: string };
export type BackupSelection = { token: string; name: string };
export type BackupInfo = {
  installedTools: number;
  accessEntries: number;
  token: string;
  createdAt: string;
  tasks: number;
  projects: number;
  images: number;
  documents: number;
  systems: number;
  resources: number;
  accounts: number;
  secrets: number;
};
export type FlushHandler = (reason?: 'automatic-backup' | 'guidance') => Promise<void>;
export interface DesktopAPI {
  localLedgerImport: import('./ledger-import-types').LocalLedgerImportAPI;
  guidanceAvailability(): Promise<import('./guidance/types').GuidanceAvailability>;
  onGuidanceAvailabilityChanged(handler: () => void): () => void;
  guidanceVersions(): Promise<import('./guidance/types').GuidanceVersions>;
  guidanceState(): Promise<import('./guidance/types').GuidanceDeviceState>;
  guidanceAcknowledge(version: string): Promise<import('./guidance/types').GuidanceDeviceState>;
  tools: import('./tool-types').ToolsAPI;
  marketplace: import('./marketplace-types').MarketplaceAPI;
  actions: import('./marketplace-types').ActionAPI;
  toolSdk: import('./marketplace-types').ToolSdkAPI;
  agent: import('./agent-types').AgentAPI;
  updateSnapshot(): Promise<import('./update-types').UpdateSnapshot>;
  updateHistory(): Promise<import('./update-types').UpdateHistoryEntry[]>;
  onUpdateHistory(handler: () => void): () => void;
  updateHealthReady(): Promise<string | null>;
  confirmUpdateHealth(nonce: string): Promise<void>;
  openUpdateRecovery(id: string, kind: 'backup' | 'logs' | 'previous'): Promise<void>;
  checkUpdate(): Promise<import('./update-types').UpdateSnapshot>;
  downloadUpdate(): Promise<import('./update-types').UpdateSnapshot>;
  cancelUpdateDownload(): Promise<import('./update-types').UpdateSnapshot>;
  installUpdate(): Promise<import('./update-types').UpdateSnapshot>;
  onUpdateState(handler: (state: import('./update-types').UpdateSnapshot) => void): () => void;
  captureLedgerBatch(input: LedgerBatch): Promise<MutationResult>;
  checkSystemExport(
    options: SystemExportOptions,
  ): Promise<import('./export-types').SystemExportIssue[]>;
  exportSystem(options: SystemExportOptions): Promise<SystemExportResult | null>;
  captureLedger(input: LedgerCapture): Promise<MutationResult>;
  copyAccessWithSecrets(id: string, target: AccessCopyTarget): Promise<MutationResult>;
  platform: string;
  vaultStatus(): Promise<VaultStatus>;
  vaultActivity(occurredAt?: number): Promise<void>;
  copySecret(accountId: string, kind: SecretKind): Promise<void>;
  copyAccountText(accountId: string): Promise<void>;
  previewLedgerCopy(selection: LedgerCopySelection): Promise<LedgerCopyPreview>;
  copyLedger(request: LedgerCopyRequest): Promise<void>;
  copyAccountWithSecrets(
    id: string,
    target: AccountCopyTarget,
    kinds: SecretKind[],
  ): Promise<MutationResult>;
  copyResourceWithSecrets(id: string, target: ResourceCopyTarget): Promise<MutationResult>;
  initializeVault(password: string): Promise<void>;
  unlockVault(password: string): Promise<void>;
  canUseMacUnlock(): Promise<boolean>;
  enableMacUnlock(password: string, unlockAfter?: boolean): Promise<void>;
  disableMacUnlock(): Promise<void>;
  unlockWithMac(): Promise<void>;
  unlockSystemVault(): Promise<void>;
  configureBackup(password: string): Promise<void>;
  lockVault(): Promise<void>;
  readSecret(accountId: string, kind: SecretKind): Promise<string>;
  saveSecret(accountId: string, kind: SecretKind, value: string): Promise<Snapshot>;
  removeSecret(accountId: string, kind: SecretKind): Promise<Snapshot>;
  onSettingsChange(handler: (settings: Settings) => void): () => void;
  onDataRestored(handler: () => void): () => void;
  systemAppearance(): Promise<SystemAppearance>;
  onSystemAppearance(handler: (preferences: SystemAppearance) => void): () => void;
  rotateVault(currentPassword: string, nextPassword: string): Promise<void>;
  disableMasterPassword(password: string): Promise<void>;
  onVaultStatus(handler: (status: VaultStatus) => void): () => void;
  knowledge: import('./knowledge-types').KnowledgeAPI;
  snapshot(): Promise<Snapshot>;
  document(id: string): Promise<DocumentRecord>;
  exportDocument(id: string, format: ExportFormat): Promise<string | null>;
  searchDocuments(query: string): Promise<string[]>;
  task(id: string): Promise<Task>;
  search(query: string): Promise<string[]>;
  globalSearch(query: string): Promise<SearchHit[]>;
  mutate(command: Command): Promise<MutationResult>;
  saveDraft(draft: Draft | null): Promise<void>;
  importImage(bytes: Uint8Array, name: string, documentId?: string): Promise<Asset>;
  chooseImages(documentId?: string): Promise<{ assets: Asset[]; errors: string[] }>;
  backup(): Promise<string | null>;
  chooseBackup(): Promise<BackupSelection | null>;
  inspectBackup(token: string, password: string): Promise<BackupInfo>;
  discardBackup(token: string): Promise<void>;
  restoreBackup(token: string): Promise<Snapshot>;
  retryBackup(): Promise<Snapshot>;
  backupDirectory(): Promise<Snapshot | null>;
  copyText(value: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  onFlush(handler: FlushHandler): () => void;
  onNativeCommand(handler: (command: string) => void): () => void;
}
declare global {
  interface Window {
    desktop: DesktopAPI;
  }
}
