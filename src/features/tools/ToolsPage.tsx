import { Alert, Button, Card, Checkbox, Dropdown, Empty, Input, Tag } from 'antd';
import { PageHeading, SegmentedControl } from '../../shared/WorkspaceUI';
import { Suspense, useEffect, useRef, useState } from 'react';
import {
  ArrowRightIcon,
  WrenchIcon,
  MagnifyingGlassIcon,
  DownloadSimpleIcon,
  DotsThreeIcon,
  UploadSimpleIcon,
} from '@phosphor-icons/react';
import type { ModuleProps } from '../../app/modules';
import type { Snapshot } from '../../types';
import type { MarketplaceState, InstallPreview, InstalledTool } from '../../marketplace-types';
import { FavoriteButton } from '../home/FavoriteButton';
import { GuidanceButton } from '../guidance/Guidance';
import { findTool, registeredTools } from './registry';
import { ExternalTool } from './ExternalTool';
import { ExternalIcon } from './ToolIcon';
import { Marketplace, findUpdate, type Offer } from './Marketplace';
import { useAgentLauncher } from '../agent/AgentLauncher';
import { useVault } from '../vault/VaultProvider';
import { Dialog } from '../../shared/Dialog';
import { InstallDialog, ToolDetails } from './ToolDialogs';
import './tools.css';
import './utility.css';

const api = window.desktop.marketplace;
type ToolCard = {
  id: string;
  title: string;
  description: string;
  version: string;
  external?: InstalledTool;
};
export const toolError = (e: unknown) =>
  String(e).replace(/^Error: (Error invoking remote method '[^']+': Error: )?/, '');
export function ToolsPage({ route, navigate, setContext, registerFlush }: ModuleProps) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null),
    [state, setState] = useState<MarketplaceState>();
  const [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<InstallPreview>(),
    [details, setDetails] = useState<ToolCard>();
  const [query, setQuery] = useState(''),
    [scope, setScope] = useState('all');
  const [removing, setRemoving] = useState<InstalledTool>(),
    [selection, setSelection] = useState<string[] | null>(null);
  const [market, setMarket] = useState(false);
  const vault = useVault();
  const trigger = useRef<HTMLElement | null>(null);
  const selected = route.objectId ? findTool(route.objectId) : undefined;
  const external = state?.installed.find((item) => item.id === route.objectId);
  const refresh = async () => {
    const [data, catalog] = await Promise.all([window.desktop.snapshot(), api.state()]);
    setSnapshot(data);
    setState(catalog);
  };
  useEffect(() => {
    setContext({});
    void refresh().catch((e) => setError(toolError(e)));
  }, [setContext]);
  useEffect(
    () => () => {
      if (preview) void api.discard(preview.token).catch(() => {});
    },
    [preview],
  );
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(toolError(e));
    } finally {
      setBusy(false);
    }
  }
  function exportTools(ids: string[], bundle = false) {
    void run(async () => {
      if (await api.export(ids, bundle)) {
        if (bundle) setSelection(null);
        setNotice(bundle ? '工具合集已导出。' : '工具包已导出。');
      }
    });
  }
  function uninstall(tool: InstalledTool) {
    void run(async () => {
      await api.uninstall(tool.id, tool.packageHash);
      setRemoving(undefined);
      setNotice(tool.name + ' 已卸载。');
      await refresh();
    });
  }
  function download({ source, entry }: Offer) {
    void run(async () => {
      if (source.hasToken && !(await vault.ensureUnlocked())) return;
      setPreview(await api.download(source.id, entry.id, entry.sha256));
    });
  }
  function prepare() {
    trigger.current = document.activeElement as HTMLElement;
    void run(async () => {
      const value = await api.prepareImport();
      if (value) setPreview(value);
    });
  }
  function install(ids: string[]) {
    if (!preview) return;
    void run(async () => {
      const results = await api.install(preview.token, ids);
      setPreview(undefined);
      setNotice(
        results
          .filter((item) => !item.error)
          .map((item) => item.name + ' 已安装')
          .join('、'),
      );
      setError(
        results
          .filter((item) => item.error)
          .map((item) => item.name + ' · ' + item.error)
          .join('；'),
      );
      await refresh();
    });
  }
  const favorite = (id: string) =>
    snapshot && (
      <FavoriteButton
        item={{ kind: 'tool', id }}
        snapshot={snapshot}
        onSnapshot={setSnapshot}
        onError={setError}
      />
    );
  const cards: ToolCard[] = [
    ...registeredTools.map((tool) => ({ ...tool, version: state?.appVersion ?? '' })),
    ...(state?.installed ?? []).map((tool) => ({
      id: tool.id,
      title: tool.name,
      description: tool.description,
      version: tool.version,
      external: tool,
    })),
  ];
  const filtered = cards.filter(
    (card) =>
      (scope === 'all' || (scope === 'installed') === !!card.external) &&
      [card.id, card.title, card.description, card.external?.author, ...(card.external?.tags ?? [])]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const { launch } = useAgentLauncher();
  const current = external ?? selected;
  return (
    <main className="main tools-page" aria-busy={!snapshot && !error}>
      <header className="window-toolbar">
        <div className="breadcrumb">
          <WrenchIcon size={17} />
          <Button
            type="text"
            className="text-button"
            onClick={() => void navigate({ module: 'tools' })}
          >
            工具
          </Button>
          {current && (
            <>
              <span>/</span>
              <span>{selected?.title ?? external?.name}</span>
            </>
          )}
        </div>
        <div className="spacer" />
        {external && <Tag>离线沙箱 · v{external.version}</Tag>}
        {current && (!external || external.sdkVersion === 2) && (
          <Button
            onClick={() =>
              void launch({
                prompt:
                  '请帮我分析「' +
                  (selected?.title ?? external?.name) +
                  '」当前输入，并给出操作建议。',
              })
            }
          >
            交给 Agent
          </Button>
        )}
        {current && favorite(current.id)}
      </header>
      <div className={'tools-content' + (external ? ' sandbox-content' : '')}>
        {error && !preview && !removing && (
          <Alert
            type="error"
            showIcon
            role="alert"
            title={error}
            closable
            onClose={() => setError('')}
          />
        )}
        {notice && (
          <Alert
            type="success"
            showIcon
            role="status"
            title={notice}
            closable
            onClose={() => setNotice('')}
          />
        )}
        {selected ? (
          <Suspense
            fallback={
              <p role="status" aria-busy="true">
                正在打开工具…
              </p>
            }
          >
            <selected.Page registerFlush={registerFlush} launch={route.toolLaunch} />
          </Suspense>
        ) : external ? (
          <ExternalTool tool={external} ticket={route.launchTicket} />
        ) : !state ? (
          !error && <p role="status">正在读取工具…</p>
        ) : (
          <>
            <div className="directory-switch" role="tablist" aria-label="工具目录">
              {['我的工具', '工具广场'].map((label, i) => (
                <Button
                  type="text"
                  role="tab"
                  key={label}
                  aria-selected={market === !!i}
                  tabIndex={market === !!i ? 0 : -1}
                  onKeyDown={(event) => {
                    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
                      event.preventDefault();
                      const target = event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - i;
                      (event.currentTarget.parentElement?.children[target] as HTMLElement)?.focus();
                      setMarket(!!target);
                    }
                  }}
                  onClick={() => {
                    setMarket(!!i);
                    setError('');
                    setNotice('');
                  }}
                >
                  {label}
                </Button>
              ))}
            </div>
            {market ? (
              <Marketplace
                state={state}
                busy={busy}
                run={run}
                refresh={refresh}
                download={(offer) => {
                  trigger.current = document.activeElement as HTMLElement;
                  download(offer);
                }}
              />
            ) : (
              <>
                <PageHeading
                  title="工具"
                  description="点击星标，可从工作台快速打开常用工具。"
                  actions={
                    <div className="tool-actions">
                      {selection ? (
                        <>
                          <Button disabled={busy} onClick={() => setSelection(null)}>
                            取消选择
                          </Button>
                          <Button
                            type="primary"
                            disabled={!selection.length}
                            loading={busy}
                            onClick={() => exportTools(selection, true)}
                          >
                            导出合集（{selection.length}）
                          </Button>
                        </>
                      ) : (
                        <>
                          <Button
                            icon={<UploadSimpleIcon />}
                            disabled={busy}
                            onClick={() => setSelection([])}
                          >
                            批量导出
                          </Button>
                          <Button
                            icon={<DownloadSimpleIcon />}
                            type="primary"
                            onClick={prepare}
                            disabled={busy}
                          >
                            导入工具
                          </Button>
                        </>
                      )}
                    </div>
                  }
                />
                {route.objectId && <p role="alert">这个工具已不可用，请从工具目录重新选择。</p>}
                <div className="tool-filters">
                  <Input
                    aria-label="搜索我的工具"
                    placeholder="搜索工具名称、说明或标签"
                    allowClear
                    prefix={<MagnifyingGlassIcon />}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  <SegmentedControl
                    label="工具来源"
                    value={scope}
                    onChange={setScope}
                    options={[
                      { value: 'all', label: '全部' },
                      { value: 'builtin', label: '内置' },
                      { value: 'installed', label: '已安装' },
                    ]}
                  />
                </div>
                <div className="tool-directory">
                  {filtered.map((tool) => {
                    const builtin = findTool(tool.id);
                    const exportable = tool.id !== 'zip-text';
                    const update = tool.external ? findUpdate(state, tool.external) : undefined;
                    const toggle = () => {
                      if (selection && exportable)
                        setSelection(
                          selection.includes(tool.id)
                            ? selection.filter((id) => id !== tool.id)
                            : [...selection, tool.id],
                        );
                    };
                    return (
                      <Card role="article" className="tool-card" key={tool.id}>
                        <span className="tool-card-icon" aria-hidden="true">
                          {builtin ? (
                            <builtin.Icon size={24} weight="duotone" />
                          ) : (
                            tool.external && <ExternalIcon tool={tool.external} />
                          )}
                        </span>
                        <h2>
                          <Button
                            type="link"
                            className="tool-card-open"
                            aria-describedby={'tool-description-' + tool.id}
                            disabled={!!selection && !exportable}
                            onClick={() =>
                              selection
                                ? toggle()
                                : void navigate({ module: 'tools', objectId: tool.id })
                            }
                          >
                            {tool.title}
                            <ArrowRightIcon size={15} aria-hidden="true" />
                          </Button>
                        </h2>
                        <p id={'tool-description-' + tool.id}>{tool.description}</p>
                        <div className="tool-meta">
                          <Tag>{tool.external ? '已安装 v' + tool.version : '内置'}</Tag>
                          {update && <Tag color="blue">可更新至 v{update.entry.version}</Tag>}
                        </div>
                        <div className="tool-card-actions">
                          {selection ? (
                            exportable ? (
                              <Checkbox
                                aria-label={'导出 ' + tool.title}
                                disabled={busy}
                                checked={selection.includes(tool.id)}
                                onChange={toggle}
                              />
                            ) : (
                              <Tag>不支持导出</Tag>
                            )
                          ) : (
                            <>
                              {builtin?.guidance && (
                                <GuidanceButton
                                  placement={builtin.guidance}
                                  accessibleLabel={tool.title + '使用指引'}
                                />
                              )}
                              {favorite(tool.id)}
                              <Dropdown
                                trigger={['click']}
                                menu={{
                                  items: [
                                    { key: 'details', label: '详情' },
                                    ...(update
                                      ? [
                                          {
                                            key: 'update',
                                            label: '更新至 v' + update.entry.version,
                                          },
                                        ]
                                      : []),
                                    ...(exportable ? [{ key: 'export', label: '导出工具包' }] : []),
                                    ...(tool.external
                                      ? [{ key: 'uninstall', label: '卸载', danger: true }]
                                      : []),
                                  ],
                                  onClick: ({ key }) => {
                                    setError('');
                                    setNotice('');
                                    if (key === 'update' && update) download(update);
                                    else if (key === 'export') exportTools([tool.id]);
                                    else if (key === 'uninstall') setRemoving(tool.external);
                                    else setDetails(tool);
                                  },
                                }}
                                disabled={busy}
                              >
                                <Button
                                  type="text"
                                  aria-label={tool.title + '更多操作'}
                                  className="icon-button"
                                  onClick={(e) => {
                                    trigger.current = e.currentTarget;
                                  }}
                                >
                                  <DotsThreeIcon size={20} weight="bold" />
                                </Button>
                              </Dropdown>
                            </>
                          )}
                        </div>
                      </Card>
                    );
                  })}
                </div>
                {!filtered.length && (
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description={query ? '没有匹配的工具' : '还没有安装外部工具'}
                  />
                )}
              </>
            )}
          </>
        )}
      </div>
      {preview && (
        <InstallDialog
          preview={preview}
          onClose={() => {
            setPreview(undefined);
            setError('');
          }}
          busy={busy}
          error={error}
          returnFocus={trigger.current}
          submit={install}
        />
      )}
      {removing && (
        <Dialog
          title="卸载工具"
          onClose={() => {
            setRemoving(undefined);
            setError('');
          }}
          closeDisabled={busy}
          error={error}
          className="modal tool-dialog"
          returnFocus={trigger.current}
        >
          <p>
            卸载「{removing.name}
            」将移除首页收藏、工具包和该工具的全部偏好。导出的工具包只包含程序，保留偏好请先创建完整备份。
          </p>
          {notice && <p role="status">{notice}</p>}
          <div className="modal-actions">
            <Button onClick={() => exportTools([removing.id])} disabled={busy}>
              先导出备份
            </Button>
            <Button onClick={() => setRemoving(undefined)} disabled={busy}>
              取消
            </Button>
            <Button danger type="primary" loading={busy} onClick={() => uninstall(removing)}>
              确认卸载
            </Button>
          </div>
        </Dialog>
      )}
      {details && (
        <ToolDetails
          tool={details}
          returnFocus={trigger.current}
          onClose={() => setDetails(undefined)}
        />
      )}
    </main>
  );
}
