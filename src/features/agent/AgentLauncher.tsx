import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { Button, Dropdown, Tooltip } from 'antd';
import { BookmarkSimpleIcon, RobotIcon, SparkleIcon } from '@phosphor-icons/react';
import { directoryAllowed, directoryOf } from '../../knowledge-types';
import type { DocumentSummary } from '../../document-types';
import type { AgentPageContext, AgentSettings } from '../../agent-types';
import { buildDeepAuditPrompt, buildTaskCapturePrompt } from './AgentAuditDrawer';
import type { AgentPanelLaunchRequest } from './AgentPanel';

export type AgentLaunchOptions = Omit<AgentPanelLaunchRequest, 'id'>;

type AgentLauncherContextValue = {
  launch: (options: AgentLaunchOptions) => Promise<void>;
  isSystemExcluded: (systemId?: string | null) => boolean;
  isDocumentExcluded: (doc: DocumentSummary, systemId?: string | null) => boolean;
};

const AgentLauncherContext = createContext<AgentLauncherContextValue>({
  launch: async () => {},
  isSystemExcluded: () => false,
  isDocumentExcluded: () => false,
});

export function AgentLauncherProvider({
  onLaunch,
  dataVersion,
  children,
}: {
  onLaunch: (options: AgentLaunchOptions) => Promise<void>;
  dataVersion: number;
  children: ReactNode;
}) {
  const [excludedSystems, setExcludedSystems] = useState<Set<string>>(() => new Set());
  const [settings, setSettings] = useState<AgentSettings>();

  const refreshExclusions = useCallback(async () => {
    try {
      const st = await window.desktop.agent.state();
      setExcludedSystems(new Set(st.settings.excludedSystemIds));
      setSettings(st.settings);
    } catch {
      setSettings(undefined);
    }
  }, []);

  useEffect(() => {
    void refreshExclusions();
    return window.desktop.agent.onEvent((event) => {
      if (event.kind === 'state-changed') void refreshExclusions();
    });
  }, [refreshExclusions, dataVersion]);

  const value = useMemo<AgentLauncherContextValue>(
    () => ({
      launch: onLaunch,
      isSystemExcluded: (sysId) => Boolean(sysId && excludedSystems.has(sysId)),
      isDocumentExcluded: (doc, sysId) =>
        !doc.spaceId ||
        !doc.relativePath ||
        !!doc.missingAt ||
        doc.sensitivityStatus === 'pending-review' ||
        !settings?.capabilities.documentsRead ||
        !directoryAllowed(settings.authorizedSpaces, doc.spaceId, directoryOf(doc.relativePath)) ||
        settings.excludedDocumentIds.includes(doc.id) ||
        Boolean(sysId && excludedSystems.has(sysId)),
    }),
    [onLaunch, excludedSystems, settings],
  );

  return <AgentLauncherContext.Provider value={value}>{children}</AgentLauncherContext.Provider>;
}

export function useAgentLauncher() {
  return useContext(AgentLauncherContext);
}

export function DocumentAgentMenu({
  document,
  available,
  title,
  systemId,
}: {
  document: DocumentSummary;
  available: boolean;
  title: string;
  systemId: string | null;
}) {
  const launcher = useAgentLauncher();
  const documentId = document.id;
  const excluded = !available || launcher.isDocumentExcluded(document, systemId);
  const displayTitle = title.trim() || '未命名文档';
  const target: AgentPageContext = { kind: 'document', id: documentId, title: displayTitle };

  if (excluded) {
    return (
      <Tooltip title="请先检查空间授权、文件连接、敏感审核及文档或系统排除设置">
        <Button
          htmlType="button"
          type="text"
          size="small"
          className="document-action"
          disabled
          icon={<RobotIcon size={15} />}
        >
          问 Agent
        </Button>
      </Tooltip>
    );
  }

  return (
    <Dropdown
      trigger={['click']}
      menu={{
        items: [
          {
            key: 'risk-check',
            label: '结合台账核查风险与过时配置',
            onClick: () =>
              void launcher.launch({
                mountedContexts: [target],
                scopeLocked: false,
                prompt: buildDeepAuditPrompt([target]),
              }),
          },
          {
            key: 'summarize',
            label: '提炼大纲与关键要点',
            onClick: () =>
              void launcher.launch({
                mountedContexts: [target],
                scopeLocked: true,
                prompt: `请阅读知识文档「${displayTitle}」，为我提炼核心结论、关键操作步骤与高风险注意事项（附上核验过的章节、页码、工作表或幻灯片引用）。`,
              }),
          },
          {
            key: 'synthesize',
            label: '综合沉淀为笔记',
            onClick: () =>
              void launcher.launch({
                mountedContexts: [target],
                scopeLocked: false,
                prompt:
                  '请综合已挂载的文档与相关资料，核对出处并保留页码、章节或表格位置。使用 host.documents.create 创建一篇 Markdown 笔记，我会在审批时选择保存目录。若适用，另行提议为同系统的服务或部署节点建立文档引用。',
              }),
          },
          {
            key: 'ask',
            label: '基于此文档提问（挂载上下文）',
            onClick: () =>
              void launcher.launch({
                mountedContexts: [target],
                scopeLocked: false,
                prompt: '',
              }),
          },
        ],
      }}
    >
      <Button
        htmlType="button"
        type="text"
        size="small"
        className="document-action"
        aria-label="向工作台 Agent 询问当前文档"
        icon={<RobotIcon size={15} />}
      >
        问 Agent
      </Button>
    </Dropdown>
  );
}

export function SystemAgentMenu({ systemId, name }: { systemId: string; name: string }) {
  const launcher = useAgentLauncher();
  const excluded = launcher.isSystemExcluded(systemId);
  const target: AgentPageContext = { kind: 'system', id: systemId, title: name };

  if (excluded) {
    return (
      <Tooltip title="该系统已禁止 Agent 读取与索引，请先解除排除再使用">
        <Button htmlType="button" type="text" size="small" disabled icon={<RobotIcon size={15} />}>
          问 Agent
        </Button>
      </Tooltip>
    );
  }

  return (
    <Dropdown
      trigger={['click']}
      menu={{
        items: [
          {
            key: 'overview',
            label: '生成系统运维概览',
            onClick: () =>
              void launcher.launch({
                mountedContexts: [target],
                scopeLocked: true,
                prompt: `请读取系统「${name}」的台账详情、关联知识文档与近期工作任务，按【架构与部署 → 核心资源与入口 → 运维/备份现状 → 近期关注项】输出简明运维概览（不含受保护凭据）。`,
              }),
          },
          {
            key: 'troubleshoot',
            label: '排查此系统问题（挂载上下文）',
            onClick: () =>
              void launcher.launch({
                mountedContexts: [target],
                scopeLocked: false,
                prompt: '',
              }),
          },
          {
            key: 'deep-audit',
            label: 'AI 深度体检台账与文档',
            onClick: () =>
              void launcher.launch({
                mountedContexts: [target],
                scopeLocked: false,
                prompt: buildDeepAuditPrompt([target]),
              }),
          },
        ],
      }}
    >
      <Button
        htmlType="button"
        type="text"
        size="small"
        aria-label={`向工作台 Agent 询问系统 ${name}`}
        icon={<RobotIcon size={15} />}
      >
        问 Agent
      </Button>
    </Dropdown>
  );
}

export function TaskCaptureAgentButton({
  taskId,
  title,
  systemId,
  systemName,
}: {
  taskId: string;
  title: string;
  systemId?: string | null;
  systemName?: string;
}) {
  const launcher = useAgentLauncher();
  const excluded = launcher.isSystemExcluded(systemId);
  const displayTitle = title.trim() || '未命名任务';
  const target: AgentPageContext = { kind: 'task', id: taskId, title: displayTitle };

  return (
    <Tooltip
      title={
        excluded
          ? '该任务所属系统已禁止 Agent 读取，请先解除排除后再沉淀'
          : '交给工作台 Agent 将本任务正文沉淀为原生笔记或修订已有文档'
      }
    >
      <Button
        htmlType="button"
        type="text"
        size="small"
        disabled={excluded}
        aria-label="沉淀任务为笔记"
        icon={<BookmarkSimpleIcon size={15} />}
        onClick={() =>
          void launcher.launch({
            mountedContexts: [target],
            scopeLocked: false,
            prompt: buildTaskCapturePrompt(target, systemName),
          })
        }
      >
        沉淀为文档
      </Button>
    </Tooltip>
  );
}

export function ReviewSummaryAgentButton({
  mode,
  zoom = 'all',
  month,
  systemId,
  systemName,
  unassignedOnly = false,
  taskCount,
}: {
  mode: 'month' | 'project';
  zoom?: 'all' | 'month';
  month: string;
  systemId?: string | null;
  systemName?: string;
  unassignedOnly?: boolean;
  taskCount: number;
}) {
  const launcher = useAgentLauncher();
  const excluded = launcher.isSystemExcluded(systemId);

  const systemLabel = unassignedOnly
    ? '未归属系统'
    : systemName
      ? `系统「${systemName}」`
      : '全部系统';
  const timeLabel = mode === 'project' && zoom === 'all' ? '全部时间（系统全貌）' : `${month} 月`;
  const scopeLabel = `${timeLabel} · ${systemLabel}工作回顾`;

  return (
    <Tooltip
      title={
        excluded
          ? '当前筛选系统已禁止 Agent 读取'
          : '按当前回顾范围让工作台 Agent 总结进展与未闭环事项'
      }
    >
      <Button
        htmlType="button"
        type="default"
        size="small"
        disabled={excluded}
        aria-label="让 Agent 总结当前工作回顾"
        icon={<SparkleIcon size={14} />}
        onClick={() => {
          const mounted: AgentPageContext[] =
            systemId && systemName ? [{ kind: 'system', id: systemId, title: systemName }] : [];
          const prompt = [
            `请围绕【${scopeLabel}】（当前筛选共 ${taskCount} 条任务）帮我做一份简明工作回顾总结：`,
            '1. 调用 host.tasks.list（按需用 host.tasks.get 查看关键任务正文）梳理该跨度内已完成的关键交付与进行中的任务。',
            '2. 明确提醒：日历跨度仅反映任务开始至完成的时间范围，不要将其称为实际工时。',
            '3. 按【已完成重点 → 进行中与待闭环风险 → 建议沉淀为知识文档的事项】分点输出，并附上站内引用 [[ref:编号]]。',
          ].join('\n');
          void launcher.launch({
            mountedContexts: mounted,
            scopeLocked: false,
            prompt,
          });
        }}
      >
        总结回顾
      </Button>
    </Tooltip>
  );
}
