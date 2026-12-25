import { useState } from 'react';
import { Button, Card, Empty, Input, Tag } from 'antd';
import { ArrowsClockwiseIcon, GearSixIcon, MagnifyingGlassIcon } from '@phosphor-icons/react';
import {
  compareVersions,
  type ToolSource,
  type RegistryTool,
  type MarketplaceState,
  type InstalledTool,
} from '../../marketplace-types';
import { PageHeading } from '../../shared/WorkspaceUI';
import { useVault } from '../vault/VaultProvider';
import { findTool } from './registry';
import { ExternalIcon } from './ToolIcon';
import { SourcesDialog } from './SourcesDialog';

export type Offer = { source: ToolSource; entry: RegistryTool };
function compatible(entry: RegistryTool, appVersion: string) {
  return (
    [1, 2].includes(entry.sdkVersion) &&
    (!entry.minAppVersion || compareVersions(appVersion, entry.minAppVersion) >= 0)
  );
}
export function findUpdate(state: MarketplaceState, installed: InstalledTool) {
  const source = state.sources.find((item) => item.enabled && item.id === installed.sourceId);
  const entry = source?.registry?.tools.find((item) => item.id === installed.id);
  if (
    entry &&
    source &&
    compatible(entry, state.appVersion) &&
    compareVersions(entry.version, installed.version) > 0
  )
    return { entry, source };
}
type Props = {
  state: MarketplaceState;
  busy: boolean;
  refresh: () => Promise<void>;
  run: (fn: () => Promise<void>) => Promise<void>;
  download: (offer: Offer) => void;
};
export function Marketplace({ state, busy, refresh, run, download }: Props) {
  const [managing, setManaging] = useState(false),
    [sourceId, setSourceId] = useState(''),
    [tag, setTag] = useState(''),
    [query, setQuery] = useState('');
  const [syncing, setSyncing] = useState('');
  const { ensureUnlocked } = useVault();
  const active = state.sources.filter((s) => s.enabled);
  const selected = active.some((s) => s.id === sourceId) ? sourceId : '';
  const sources = active.filter((s) => !selected || s.id === selected);
  const offers = sources.flatMap((source) =>
    (source.registry?.tools ?? []).map((entry) => ({ entry, source })),
  );
  const tags = [...new Set(offers.flatMap((offer) => offer.entry.tags))];
  const shown = offers.filter(
    ({ entry }) =>
      (!tag || entry.tags.includes(tag)) &&
      [entry.id, entry.name, entry.description, entry.author, ...entry.tags]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const last = Math.max(0, ...sources.map((s) => s.lastSyncedAt ?? 0));
  function sync() {
    void run(async () => {
      try {
        let unlocked: boolean | undefined;
        for (const source of sources) {
          setSyncing(source.name);
          if (source.hasToken && !(unlocked ??= await ensureUnlocked())) continue;
          await window.desktop.marketplace.refreshSource(source.id);
        }
      } finally {
        setSyncing('');
        await refresh();
      }
    });
  }
  return (
    <>
      <PageHeading
        title="工具广场"
        description={
          syncing
            ? '正在刷新「' + syncing + '」…'
            : busy
              ? '正在校验工具包…'
              : last
                ? '上次同步于 ' + new Date(last).toLocaleString() + '，手动刷新可查看更新。'
                : '手动刷新获取工具列表，安装后可离线使用。'
        }
        actions={
          <div className="tool-actions">
            <Button disabled={busy} icon={<GearSixIcon />} onClick={() => setManaging(true)}>
              管理源
            </Button>
            <Button
              type="primary"
              icon={<ArrowsClockwiseIcon />}
              onClick={sync}
              disabled={!sources.length || busy}
              loading={!!syncing}
            >
              刷新
            </Button>
          </div>
        }
      />
      <div className="tool-filters">
        <Input
          prefix={<MagnifyingGlassIcon />}
          allowClear
          aria-label="搜索工具广场"
          placeholder="搜索名称、说明或作者"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          aria-label="选择工具源"
          value={selected}
          onChange={(e) => {
            setSourceId(e.target.value);
            setTag('');
          }}
        >
          <option value="">全部工具源</option>
          {active.map((source) => (
            <option value={source.id} key={source.id}>
              {source.name}
            </option>
          ))}
        </select>
        <select aria-label="筛选标签" value={tag} onChange={(e) => setTag(e.target.value)}>
          <option value="">全部标签</option>
          {tags.map((tag) => (
            <option key={tag}>{tag}</option>
          ))}
        </select>
      </div>
      {sources.map(
        (source) =>
          source.lastError && (
            <p role="status" className="tool-error" key={source.id}>
              {source.name} 同步失败。{source.lastError}
              {source.registry && ' 已离线显示上次同步的列表。'}
            </p>
          ),
      )}
      <div className="tool-directory">
        {shown.map((offer) => {
          const { source, entry } = offer;
          const current = state.installed.find((t) => t.id === entry.id);
          const update = current && compareVersions(entry.version, current.version) > 0;
          const disabled = findTool(entry.id)
            ? '已内置'
            : !compatible(entry, state.appVersion)
              ? '需升级工作台'
              : current && !update
                ? '已安装'
                : '';
          return (
            <Card role="article" key={source.id + ':' + entry.id} className="tool-card market-card">
              <div className="market-top">
                <span className="tool-card-icon">
                  <ExternalIcon tool={entry} />
                </span>
                <Button
                  disabled={!!disabled || busy}
                  onClick={() => download(offer)}
                  type={disabled ? 'default' : 'primary'}
                >
                  {disabled || (update ? '更新到 v' + entry.version : '安装')}
                </Button>
              </div>
              <h2>{entry.name}</h2>
              <small>
                v{entry.version} · {entry.author}
              </small>
              <p>{entry.description}</p>
              <div className="tool-meta">
                {entry.tags.map((text) => (
                  <Tag key={text}>{text}</Tag>
                ))}
              </div>
              <small>
                {source.name} · {entry.actions.length} 个动作
              </small>
            </Card>
          );
        })}
      </div>
      {!shown.length && !busy && (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={
            !active.length
              ? '暂无已启用的源，请先管理工具源。'
              : query || tag
                ? '没有匹配的工具'
                : sources.some((s) => s.registry)
                  ? '该工具源暂无工具。'
                  : '尚未同步，请点击“刷新”或添加工具源。'
          }
        />
      )}
      {managing && (
        <SourcesDialog
          sources={state.sources}
          refresh={refresh}
          onClose={() => {
            setManaging(false);
            setTag('');
          }}
        />
      )}
    </>
  );
}
