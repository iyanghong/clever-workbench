import { useState, type DragEvent } from 'react';
import { Button } from 'antd';
import {
  CaretRightIcon,
  FolderOpenIcon,
  FolderSimpleIcon,
  FilePdfIcon,
  FileDocIcon,
  FileTextIcon,
  FileXlsIcon,
  FilePptIcon,
  FileCodeIcon,
  FileImageIcon,
  FileIcon,
  WarningCircleIcon,
} from '@phosphor-icons/react';
import type { DocumentSummary } from '../../document-types';
import type { KnowledgeSpace, MediaKind, KnowledgeSearchMatch } from '../../knowledge-types';
import type { Snapshot } from '../../types';
import { contextLabel } from '../../shared/ContextPicker';

const icons: Record<MediaKind, typeof FileIcon> = {
  note: FileTextIcon,
  text: FileCodeIcon,
  pdf: FilePdfIcon,
  word: FileDocIcon,
  excel: FileXlsIcon,
  ppt: FilePptIcon,
  image: FileImageIcon,
  'legacy-office': FileIcon,
  other: FileIcon,
};
export const parentOf = (item?: string) =>
  item?.includes('/') ? item.slice(0, item.lastIndexOf('/')) : '';
export const inFolder = (directory: string, name: string) =>
  directory ? directory + '/' + name : name;
export function documentTags(snapshot: Snapshot) {
  return Array.from(new Set(snapshot.documents.flatMap((item) => item.tags ?? [])))
    .sort()
    .map((value) => ({ value, label: value }));
}
export function KnowledgeTree({
  snapshot,
  space,
  rows,
  selected,
  directory,
  onDirectory,
  onSelect,
  onImport,
  filtered,
  matches,
}: {
  snapshot: Snapshot;
  space?: KnowledgeSpace;
  rows: DocumentSummary[];
  selected?: string;
  directory: string;
  onDirectory: (name: string) => void;
  onSelect: (id: string) => void;
  onImport: (files: File[], dir: string) => void;
  filtered: boolean;
  matches: Map<string, KnowledgeSearchMatch> | null;
}) {
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const [drop, setDrop] = useState<string>();
  const files = new Map<string, DocumentSummary[]>(),
    paths = new Set<string>(filtered ? [] : space?.directories);
  for (const row of rows) {
    const directory = parentOf(row.relativePath);
    const list = files.get(directory) ?? [];
    list.push(row);
    files.set(directory, list);
    let folder = directory;
    while (folder) {
      paths.add(folder);
      folder = parentOf(folder);
    }
  }
  const children = new Map<string, string[]>();
  for (const folder of [...paths].sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }))) {
    const parent = parentOf(folder);
    const list = children.get(parent) ?? [];
    list.push(folder);
    children.set(parent, list);
  }
  function dropZone(dir: string) {
    return {
      onDragOver: (event: DragEvent) => {
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = space?.accessMode === 'read-write' ? 'copy' : 'none';
        setDrop(dir);
      },
      onDragLeave: () => setDrop(undefined),
      onDrop: (event: DragEvent) => {
        event.preventDefault();
        event.stopPropagation();
        setDrop(undefined);
        onImport(Array.from(event.dataTransfer.files), dir);
      },
    };
  }
  function branch(folder: string, depth: number): React.ReactNode {
    return (
      <>
        {children.get(folder)?.map((child) => {
          const open = filtered || !collapsed.includes(child);
          const Icon = open ? FolderOpenIcon : FolderSimpleIcon;
          return (
            <div key={child}>
              <button
                type="button"
                {...dropZone(child)}
                style={{ paddingLeft: 8 + depth * 14 }}
                className="kb-folder"
                data-drop={drop === child}
                title={child}
                aria-expanded={open}
                aria-current={directory === child ? 'true' : undefined}
                onClick={() => {
                  if (open && directory === child) setCollapsed((prev) => [...prev, child]);
                  else setCollapsed((prev) => prev.filter((p) => p !== child));
                  onDirectory(child);
                }}
              >
                <CaretRightIcon size={11} />
                <Icon size={17} />
                <span>{child.split('/').at(-1)}</span>
              </button>
              {open && branch(child, depth + 1)}
            </div>
          );
        })}
        {files.get(folder)?.map((doc) => {
          const hit = matches?.get(doc.id);
          const Icon = icons[doc.mediaKind ?? 'note'];
          const flag = doc.missingAt
            ? '失联'
            : doc.sensitivityStatus === 'pending-review'
              ? '敏感待审'
              : doc.scanSuspected
                ? '疑似扫描件'
                : '';
          return (
            <Button
              type="text"
              key={doc.id}
              title={doc.relativePath ?? doc.title}
              aria-label={'文档 ' + (doc.title || '未命名文档')}
              style={{ paddingInlineStart: 8 + depth * 14 }}
              className={'kb-file ' + (selected === doc.id ? 'selected' : '')}
              aria-current={selected === doc.id ? 'true' : undefined}
              onClick={() => onSelect(doc.id)}
            >
              <Icon size={19} />
              <span>
                <strong>{doc.title || '未命名文档'}</strong>
                <small>
                  {[
                    doc.extension?.toUpperCase(),
                    contextLabel(snapshot, doc) || '通用文档',
                    doc.tags?.join(' · '),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </small>
                {hit?.locator && <small className="kb-match">{hit.locator.label}</small>}
                {hit?.snippet && <small title={hit.snippet}>{hit.snippet}</small>}
                {flag && (
                  <small className="kb-flag">
                    <WarningCircleIcon size={12} />
                    {flag}
                  </small>
                )}
              </span>
            </Button>
          );
        })}
      </>
    );
  }
  return (
    <nav
      aria-label="文档列表"
      className="kb-tree"
      {...dropZone(directory)}
      data-drop={drop === directory}
    >
      {space && (
        <button
          className="kb-folder"
          aria-current={directory === '' ? 'true' : undefined}
          type="button"
          onClick={() => onDirectory('')}
          {...dropZone('')}
        >
          <FolderOpenIcon size={17} />
          <span>根目录</span>
          <small>{rows.length}</small>
        </button>
      )}
      {branch('', 0)}
      {!rows.length && (
        <p className="field-hint">
          {filtered
            ? '没有找到匹配的文档。'
            : space?.accessMode === 'read-write'
              ? '将文件拖入此处，或新建一份笔记。'
              : '此目录中尚无可查看的文档。'}
        </p>
      )}
    </nav>
  );
}
