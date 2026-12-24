import type { SecretKind } from './vault-types';

export type ExportFormat = 'markdown' | 'docx' | 'pdf';
export const exportFormatLabels: Record<ExportFormat, string> = {
  markdown: 'Markdown',
  docx: 'Word',
  pdf: 'PDF',
};
export type SystemExportIssue = {
  id: string;
  key: string;
  title: string;
  relativePath: string;
  reason: string;
};
export type SystemExportOptions = {
  skipUnavailable?: string[];
  systemId: string;
  formats: ExportFormat[];
  secretKinds: SecretKind[];
  includeDocuments: boolean;
  includeTasks: boolean;
  taskStartDate?: string;
  taskEndDate?: string;
};
export type SystemExportResult = { path: string; files: number };
