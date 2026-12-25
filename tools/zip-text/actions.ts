import { object, text } from '../../src/action-schema.ts';
import type { ToolAction } from '../../src/marketplace-types';
import type { GitFilter } from './contract';
const target = {
  source: { ...text, description: '留空使用用户在 ZIP 工具中选择的目录。也可指定授权目录。' },
  spaceId: { ...text, description: '已授权知识空间 ID，与相对目录 source 配合使用。' },
};
export const actions: ToolAction[] = [
  { name: 'git-branches', title: '查询 Git 分支', inputSchema: object(target, []) },
  {
    name: 'git-commits',
    title: '筛选 Git 提交',
    inputSchema: object(
      { ...target, branch: text, author: text, keyword: text, start: text, end: text },
      ['branch'],
    ),
  },
  {
    name: 'git-preview',
    title: '预览 Git 变更文件名',
    inputSchema: object(
      { ...target, commits: { type: 'array', items: text, minItems: 1, maxItems: 30 } },
      ['commits'],
    ),
  },
].map((a): ToolAction => ({
  ...a,
  mode: 'headless',
  effect: 'read',
  description: a.title + '，限用户选定或明确授权的目录。',
  tags: ['Git', '版本', '提交', '变更'],
}));
export default {
  'git-branches': async ({ source }: { source: string }) =>
    (await import('./main/git-files')).gitBranches(source),
  'git-commits': async (filter: GitFilter) =>
    (
      await (
        await import('./main/git-files')
      ).gitCommits({
        ...filter,
        author: filter.author ?? '',
        start: filter.start ?? '',
        end: filter.end ?? '',
        recentHours: 0,
      })
    ).slice(0, 200),
  'git-preview': async ({ source, commits }: { source: string; commits: string[] }) => {
    const { available, missing } = await (
      await import('./main/git-files')
    ).gitPreview(source, commits);
    return { available, missing };
  },
};
