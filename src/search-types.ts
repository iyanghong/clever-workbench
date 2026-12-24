import type { SecretKind } from './vault-types';
export type SearchKind =
  | 'operation'
  | 'deployment'
  | 'system'
  | 'environment'
  | 'service'
  | 'resource'
  | 'account'
  | 'access'
  | 'task'
  | 'document';
export type SearchHit = {
  kind: SearchKind;
  id: string;
  title: string;
  context: string;
  summary: string;
  locator?: import('./knowledge-types').KnowledgeLocator;
  url?: string;
  username?: string;
  secretKinds?: SecretKind[];
};
export const searchKindLabels: Record<SearchKind, string> = {
  operation: '运行维护',
  deployment: '部署节点',
  system: '系统',
  environment: '环境',
  service: '服务',
  resource: '资源',
  account: '账号',
  access: '访问入口',
  task: '任务',
  document: '文档',
};
