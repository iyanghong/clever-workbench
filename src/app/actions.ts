import type { ComponentType } from 'react';
import type { Icon } from '@phosphor-icons/react';
import type { ObjectContext } from '../ledger-types';
import type { Snapshot } from '../types';
import type { AgentPageContext } from '../agent-types';
import type { Route } from './modules';
export type CreationContext = Partial<ObjectContext> & {
  noteTarget?: import('../knowledge-types').KnowledgeTarget;
  projectId?: string | null;
  accessId?: string | null;
  pageObject?: AgentPageContext | null;
};
export type CreationProps = {
  snapshot: Snapshot;
  context: CreationContext;
  busy: boolean;
  execute: (operation: () => Promise<Route>) => Promise<void>;
  cancel: () => void;
};
export type QuickAction = {
  id: string;
  group: 'work' | 'ledger';
  order?: number;
  title: string;
  description: string;
  icon: Icon;
} & (
  | { Form: ComponentType<CreationProps>; create?: never }
  | { create: (context: CreationContext, snapshot: Snapshot) => Promise<Route>; Form?: never }
);
