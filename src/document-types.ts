import type { JSONContent } from '@tiptap/core';
import type { ObjectContext } from './ledger-types';
import type { FileAnchor, DiskVersion, KnowledgeTarget } from './knowledge-types';
export type DocumentSummary = ObjectContext &
  Partial<FileAnchor> & {
    tags?: string[];
    id: string;
    title: string;
    projectId: string | null;
    createdAt: number;
    updatedAt: number;
    deletedAt: number | null;
  };
export type DocumentRecord = DocumentSummary & {
  markdown: string;
  content: JSONContent;
  resourceBase?: string;
  fileError?: string;
};
export type DocumentEdit = ObjectContext &
  Partial<DiskVersion> & {
    relativePath?: string;
    tags?: string[];
    title: string;
    projectId: string | null;
    markdown: string;
    content: JSONContent;
  };
export type DocumentCommand =
  | (KnowledgeTarget & {
      type: 'document.create';
      extension?: string;
      tags?: string[];
      context?: Partial<ObjectContext>;
      projectId?: string | null;
      initial?: Pick<DocumentEdit, 'title' | 'markdown' | 'content'>;
    })
  | ({ type: 'document.edit'; id: string } & DocumentEdit)
  | ({ type: 'document.properties'; id: string } & Omit<DocumentEdit, 'markdown' | 'content'>)
  | { type: 'document.delete' | 'document.restore' | 'document.purge'; id: string };
