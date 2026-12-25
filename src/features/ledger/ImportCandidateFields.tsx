import { Button, Checkbox, Collapse, Input, Select } from 'antd';
import { useState, type Dispatch, type SetStateAction } from 'react';
import { completeImportUrl } from '../../ledger-import-url';
import type { Snapshot } from '../../types';
import {
  ledgerImportFieldKinds,
  ledgerImportKinds,
  type ImportCandidate,
  type LedgerImportState,
  type ImportReference,
  type ImportSource,
  type LedgerImportKind,
} from '../../ledger-import-types';

const resourceKinds = ['server', 'database', 'redis', 'other', 'access'];
const newId = (parent: string) => `${parent}:${crypto.randomUUID()}`;
const referenceValue = (value: ImportReference | null) =>
  value
    ? 'candidate' in value
      ? `candidate:${value.candidate}`
      : `existing:${value.existing}`
    : '';
const parseReference = (value: string): ImportReference | null =>
  !value
    ? null
    : value.startsWith('candidate:')
      ? { candidate: value.slice(10) }
      : { existing: value.slice(9) };

export function ImportCandidateFields({
  active,
  job,
  activeSkipped,
  candidates,
  snapshot,
  systemId,
  passwordEdits,
  setPasswordEdits,
  sources,
  addressIssue,
  change,
}: {
  active: ImportCandidate;
  job: LedgerImportState;
  activeSkipped: boolean;
  candidates: ImportCandidate[];
  snapshot: Snapshot;
  systemId: string;
  passwordEdits: Record<string, string>;
  setPasswordEdits: Dispatch<SetStateAction<Record<string, string>>>;
  sources: ImportSource[];
  addressIssue: RegExpExecArray | null | false;
  change: (patch: Partial<ImportCandidate>, id?: string) => void;
}) {
  const [fieldName, setFieldName] = useState('');
  const [fieldValue, setFieldValue] = useState('');
  function editUrl(row: ImportCandidate, id: string, url: string) {
    change(
      {
        addresses: row.addresses.map((address) =>
          address.id === id ? { ...address, url } : address,
        ),
      },
      row.id,
    );
  }
  function referenceSelect(
    label: string,
    value: ImportReference | null,
    kinds: LedgerImportKind[],
    update: (next: ImportReference | null) => void,
  ) {
    if (active?.update) return null;
    const existing = [
      ...snapshot.resources.map((item) => ({
        id: item.id,
        kind: item.kind,
        name: item.name,
        systemId: item.systemId,
      })),
      ...snapshot.accessEntries.map((item) => ({
        id: item.id,
        kind: 'access' as const,
        name: item.name,
        systemId: item.systemId,
      })),
      ...snapshot.services.map((item) => ({
        id: item.id,
        kind: 'service' as const,
        name: item.name,
        systemId: item.systemId,
      })),
    ];
    const options = [
      { value: '', label: '不关联' },
      ...candidates
        .filter((item) => item.selected && item.id !== active?.id && kinds.includes(item.kind))
        .map((item) => ({
          value: `candidate:${item.id}`,
          label: `本次新增 · ${item.name || '未命名'}`,
        })),
      ...existing
        .filter((item) => item.systemId === systemId && kinds.includes(item.kind))
        .map((item) => ({ value: `existing:${item.id}`, label: `已有 · ${item.name}` })),
    ];
    return (
      <label>
        {label}
        <Select
          aria-label={label}
          disabled={activeSkipped}
          value={referenceValue(value)}
          options={options}
          showSearch
          optionFilterProp="label"
          onChange={(next) => update(parseReference(next))}
        />
      </label>
    );
  }
  function passwordEditor(
    account: { id: string; passwordRef: string | null },
    label: string,
    changeSource: (passwordRef: string | null) => void,
  ) {
    const edited = Object.hasOwn(passwordEdits, account.id);
    return (
      <div className="local-import-password">
        <label>
          密码来源
          <Select
            aria-label={`${label} 密码来源`}
            disabled={activeSkipped}
            value={account.passwordRef ?? ''}
            options={[
              { value: '', label: '不使用来源密码' },
              ...(job?.passwordSources ?? []).map((source) => ({
                value: source.id,
                label:
                  source.location + (job?.lockedRefs?.includes(source.id) ? ' · 锁定时已清除' : ''),
              })),
            ]}
            onChange={(value) => {
              changeSource(value || null);
              setPasswordEdits((edits) => {
                const next = { ...edits };
                delete next[account.id];
                return next;
              });
            }}
          />
        </label>
        <label>
          密码（加密保存）
          <Input.Password
            aria-label={`${label} 密码（加密保存）`}
            value={passwordEdits[account.id] ?? ''}
            placeholder={
              account.passwordRef && !edited ? '已识别来源密码，原值保持隐藏' : '留空表示不保存密码'
            }
            visibilityToggle={false}
            autoComplete="new-password"
            onChange={(event) => {
              setPasswordEdits((value) => ({ ...value, [account.id]: event.target.value }));
              if (active) change({}, active.id);
            }}
          />
        </label>
        {account.passwordRef && (
          <Checkbox
            checked={!edited}
            onChange={(event) => {
              setPasswordEdits((value) => {
                const next = { ...value };
                if (event.target.checked) delete next[account.id];
                else next[account.id] = '';
                return next;
              });
              if (active) change({}, active.id);
            }}
          >
            使用来源中的密码
          </Checkbox>
        )}
      </div>
    );
  }

  return (
    <details className="import-fields" key={active.id}>
      <summary>编辑候选字段与附属资料</summary>
      <div className="local-import-form-grid">
        <label>
          台账类型
          <Select
            aria-label="候选台账类型"
            value={active.kind}
            disabled={activeSkipped || job.kind !== 'all'}
            options={Object.entries(ledgerImportKinds).map(([value, label]) => ({
              value,
              label,
            }))}
            onChange={(value) =>
              change({
                kind: value,
                update: undefined,
                confirmDuplicate: false,
                environmentIds: [...(active.advice?.environmentIds ?? [])],
              })
            }
          />
        </label>
        <label>
          名称
          <Input
            aria-label="候选名称"
            value={active.name}
            onChange={(event) => change({ name: event.target.value })}
          />
        </label>
        {['server', 'node'].includes(active.kind) && (
          <>
            <label>
              地址／IP
              <Input
                aria-label="候选地址／IP"
                value={active.address}
                onChange={(event) => change({ address: event.target.value })}
              />
            </label>
            <label>
              端口
              <Input
                aria-label="候选端口"
                value={active.port}
                onChange={(event) => change({ port: event.target.value })}
              />
            </label>
          </>
        )}
        {active.kind === 'service' && (
          <label className="local-import-wide">
            代码仓库
            <Input
              aria-label="候选代码仓库"
              value={active.repository}
              onChange={(event) => change({ repository: event.target.value })}
            />
          </label>
        )}
        {active.kind === 'node' && (
          <>
            {referenceSelect('节点所属服务', active.service, ['service'], (service) =>
              change({ service }),
            )}
            {referenceSelect('节点关联服务器', active.server, ['server'], (server) =>
              change({ server }),
            )}
            <label>
              运行方式
              <Select
                aria-label="候选运行方式"
                disabled={activeSkipped}
                value={active.mode}
                options={[
                  { value: 'fixed', label: '固定' },
                  { value: 'scheduled', label: '按需' },
                ]}
                onChange={(mode) =>
                  change({
                    mode,
                    observed: [...new Set([...(active.observed ?? []), 'mode'])],
                  })
                }
              />
            </label>
            <label>
              节点规模
              <Input
                aria-label="候选节点规模"
                value={active.count}
                onChange={(event) => change({ count: event.target.value })}
              />
            </label>
          </>
        )}
        {!active.update && active.kind === 'account' && (
          <>
            {referenceSelect(
              '账号所属对象',
              active.owner,
              ['server', 'database', 'redis', 'other', 'access'],
              (owner) => change({ owner }),
            )}
            <label>
              用户名
              <Input
                aria-label="候选用户名"
                value={active.username}
                onChange={(event) => change({ username: event.target.value })}
              />
            </label>
          </>
        )}
        {['job', 'backup'].includes(active.kind) && (
          <>
            <label>
              频率
              <Input
                aria-label="候选频率"
                value={active.frequency}
                onChange={(event) => change({ frequency: event.target.value })}
              />
            </label>
            <label>
              状态
              <Select
                aria-label="候选运行状态"
                disabled={activeSkipped}
                value={active.status}
                options={[
                  { value: 'unverified', label: '待确认' },
                  { value: 'active', label: '在用' },
                  { value: 'inactive', label: '停用' },
                ]}
                onChange={(status) =>
                  change({
                    status,
                    observed: [...new Set([...(active.observed ?? []), 'status'])],
                  })
                }
              />
            </label>
            {referenceSelect('运维关联服务', active.service, ['service'], (service) =>
              change({ service }),
            )}
            {referenceSelect(
              '运维关联资源',
              active.owner,
              ['server', 'database', 'redis', 'other'],
              (owner) => change({ owner }),
            )}
          </>
        )}
        <label className="local-import-wide">
          说明
          <Input.TextArea
            aria-label="候选说明"
            autoSize={{ minRows: 2, maxRows: 5 }}
            value={active.notes}
            onChange={(event) => change({ notes: event.target.value })}
          />
        </label>
        {(!['account', 'node'].includes(active.kind) || active.tags.length > 0) && (
          <label className="local-import-wide">
            标签
            <Select
              aria-label="候选标签"
              disabled={activeSkipped}
              mode="tags"
              value={active.tags}
              onChange={(tags) => change({ tags })}
            />
          </label>
        )}
      </div>
      {!active.update &&
        active.kind === 'account' &&
        passwordEditor(active, '独立账号', (passwordRef) => change({ passwordRef }))}
      {(resourceKinds.includes(active.kind) || active.accounts.length > 0) && (
        <section className="local-import-section">
          <header className="import-section-heading">
            <h4>账号（{active.accounts.length}）</h4>
            <Button
              size="small"
              onClick={() =>
                change({
                  accounts: [
                    ...active.accounts,
                    {
                      id: newId(active.id),
                      name: `账号 ${active.accounts.length + 1}`,
                      username: '',
                      notes: '',
                      passwordRef: null,
                    },
                  ],
                })
              }
            >
              增加账号
            </Button>
          </header>
          {active.accounts.map((account, index) => (
            <div className="local-import-entry" key={account.id}>
              <div className="local-import-form-grid">
                <label>
                  用途／角色
                  <Input
                    aria-label={`账号 ${index + 1} 用途`}
                    value={account.name}
                    onChange={(event) =>
                      change({
                        accounts: active.accounts.map((item) =>
                          item.id === account.id ? { ...item, name: event.target.value } : item,
                        ),
                      })
                    }
                  />
                </label>
                <label>
                  用户名
                  <Input
                    aria-label={`账号 ${index + 1} 用户名`}
                    value={account.username}
                    onChange={(event) =>
                      change({
                        accounts: active.accounts.map((item) =>
                          item.id === account.id ? { ...item, username: event.target.value } : item,
                        ),
                      })
                    }
                  />
                </label>
                <label className="local-import-wide">
                  账号说明
                  <Input.TextArea
                    aria-label={`账号 ${index + 1} 说明`}
                    value={account.notes}
                    onChange={(event) =>
                      change({
                        accounts: active.accounts.map((item) =>
                          item.id === account.id ? { ...item, notes: event.target.value } : item,
                        ),
                      })
                    }
                  />
                </label>
              </div>
              {passwordEditor(account, `账号 ${index + 1}`, (passwordRef) =>
                change({
                  accounts: active.accounts.map((item) =>
                    item.id === account.id ? { ...item, passwordRef } : item,
                  ),
                }),
              )}
              <Button
                size="small"
                danger
                onClick={() =>
                  change({
                    accounts: active.accounts.filter((item) => item.id !== account.id),
                  })
                }
              >
                移除账号 {index + 1}
              </Button>
            </div>
          ))}
        </section>
      )}
      {(active.kind === 'access' || active.addresses.length > 0) && (
        <section className="local-import-section">
          <header className="import-section-heading">
            <h4>访问地址</h4>
            <Button
              size="small"
              onClick={() =>
                change({
                  addresses: [
                    ...active.addresses,
                    {
                      id: newId(active.id),
                      label: `地址 ${active.addresses.length + 1}`,
                      url: '',
                    },
                  ],
                })
              }
            >
              增加地址
            </Button>
          </header>
          {active.addresses.map((address, index) => (
            <div className="local-import-entry import-address-row" key={address.id}>
              <label>
                地址名称
                <Input
                  aria-label={`地址 ${index + 1} 名称`}
                  value={address.label}
                  onChange={(event) =>
                    change({
                      addresses: active.addresses.map((item) =>
                        item.id === address.id ? { ...item, label: event.target.value } : item,
                      ),
                    })
                  }
                />
              </label>
              <label>
                HTTP(S) 地址
                <Input
                  aria-label={`地址 ${index + 1} URL`}
                  value={address.url}
                  status={
                    addressIssue && Number(addressIssue[1]) === index + 1 ? 'error' : undefined
                  }
                  aria-invalid={!!addressIssue && Number(addressIssue[1]) === index + 1}
                  aria-describedby={
                    addressIssue && Number(addressIssue[1]) === index + 1
                      ? 'import-url-error'
                      : undefined
                  }
                  onChange={(event) => editUrl(active, address.id, event.target.value)}
                  onBlur={(event) => {
                    const url = completeImportUrl(event.target.value);
                    if (url !== address.url) editUrl(active, address.id, url);
                  }}
                />
              </label>
              <Button
                size="small"
                danger
                onClick={() =>
                  change({
                    addresses: active.addresses.filter((item) => item.id !== address.id),
                  })
                }
              >
                移除地址 {index + 1}
              </Button>
              {addressIssue && Number(addressIssue[1]) === index + 1 && (
                <small role="alert" id="import-url-error" className="import-url-error">
                  {addressIssue[2]}
                </small>
              )}
            </div>
          ))}
        </section>
      )}
      {(['database', 'redis', 'other'].includes(active.kind) || active.connections.length > 0) && (
        <section className="local-import-section">
          <header className="import-section-heading">
            <h4>资源连接</h4>
            <Button
              size="small"
              onClick={() =>
                change({
                  connections: [
                    ...active.connections,
                    {
                      id: newId(active.id),
                      label: `连接 ${active.connections.length + 1}`,
                      address: '',
                      port: '',
                      role: '',
                      server: null,
                    },
                  ],
                })
              }
            >
              增加连接
            </Button>
          </header>
          {active.connections.map((connection, index) => (
            <div className="local-import-entry" key={connection.id}>
              <div className="local-import-form-grid">
                {(['label', 'address', 'port', 'role'] as const).map((field) => (
                  <label key={field}>
                    {
                      {
                        label: '连接名称',
                        address: '地址',
                        port: '端口',
                        role: '用途／角色',
                      }[field]
                    }
                    <Input
                      aria-label={`连接 ${index + 1} ${field}`}
                      value={connection[field]}
                      onChange={(event) =>
                        change({
                          connections: active.connections.map((item) =>
                            item.id === connection.id
                              ? { ...item, [field]: event.target.value }
                              : item,
                          ),
                        })
                      }
                    />
                  </label>
                ))}
                {referenceSelect(
                  `连接 ${index + 1} 服务器`,
                  connection.server,
                  ['server'],
                  (server) =>
                    change({
                      connections: active.connections.map((item) =>
                        item.id === connection.id ? { ...item, server } : item,
                      ),
                    }),
                )}
              </div>
              <Button
                size="small"
                danger
                onClick={() =>
                  change({
                    connections: active.connections.filter((item) => item.id !== connection.id),
                  })
                }
              >
                移除连接 {index + 1}
              </Button>
            </div>
          ))}
        </section>
      )}
      <Collapse
        size="small"
        items={[
          {
            key: 'sources',
            label: `核对原文位置（${active.sourceIds.length}）`,
            children: sources.length ? (
              <>
                {active.sourceIds.length > 50 && (
                  <p>这里只显示前 50 处来源的短预览，其余内容请结合原文件核对。</p>
                )}
                <ul className="local-import-sources">
                  {sources.map((source) => (
                    <li key={source.id}>
                      <strong>{source.location}</strong>
                      <pre>{source.text}</pre>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p>暂无可核对的来源，请结合原文件检查。</p>
            ),
          },
          {
            key: 'fields',
            label: '附加资料',
            children: (
              <>
                {Object.entries(active.fields).map(([key, value]) => (
                  <div key={key} className="local-import-extra">
                    <label>
                      {key}
                      <Input.TextArea
                        aria-label={`附加资料 ${key}`}
                        value={value}
                        onChange={(event) =>
                          change({
                            fields: {
                              ...active.fields,
                              [key]: event.target.value,
                            },
                          })
                        }
                      />
                    </label>
                    <Button
                      danger
                      onClick={() => {
                        const fields = { ...active.fields };
                        delete fields[key];
                        change({ fields });
                      }}
                    >
                      移除
                    </Button>
                  </div>
                ))}
                <div className="local-import-form-grid">
                  <Input
                    aria-label="导入附加资料名称"
                    placeholder="字段名称"
                    value={fieldName}
                    onChange={(event) => setFieldName(event.target.value)}
                  />
                  <Input
                    aria-label="导入附加资料内容"
                    placeholder="普通资料内容"
                    value={fieldValue}
                    onChange={(event) => setFieldValue(event.target.value)}
                  />
                </div>
                <Button
                  disabled={
                    !ledgerImportFieldKinds.includes(active.kind) ||
                    !fieldName.trim() ||
                    Object.hasOwn(active.fields, fieldName.trim())
                  }
                  onClick={() => {
                    change({
                      fields: {
                        ...active.fields,
                        [fieldName.trim()]: fieldValue,
                      },
                    });
                    setFieldName('');
                    setFieldValue('');
                  }}
                >
                  添加附加资料
                </Button>
              </>
            ),
          },
        ]}
      />
    </details>
  );
}
