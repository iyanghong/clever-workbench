export function isLoopbackEndpoint(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname);
  } catch {
    return false;
  }
}

export function isRemoteEndpointUrl(raw: string): boolean {
  return Boolean(raw.trim()) && !isLoopbackEndpoint(raw);
}

export type ModelProviderProtocol = 'openai-compatible' | 'anthropic' | 'ollama';

export type ModelProvider = {
  id: string;
  name: string;
  protocol: ModelProviderProtocol;
  baseUrl: string;
  models: string[];
  defaultModel: string;
  contextWindow: number;
  maxOutputTokens?: number;
  temperature?: number;
  enabled: boolean;
  cloudConsentAt: number | null;
  hasApiKey: boolean;
  createdAt: number;
  updatedAt: number;
};

export type ModelProviderDraft = {
  id?: string;
  name: string;
  protocol: ModelProviderProtocol;
  baseUrl: string;
  models: string[];
  defaultModel: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  temperature?: number;
  enabled?: boolean;
  apiKey?: string;
  clearApiKey?: boolean;
  confirmCloudConsent?: boolean;
};

export type ModelProviderTestResult = {
  ok: true;
  replyPreview: string;
  latencyMs: number;
};

export type AgentCapabilityKey =
  | 'documentsRead'
  | 'ledgerDetailRead'
  | 'tasksRead'
  | 'guidanceRead'
  | 'builtinTools'
  | 'hostWrite';

export type AgentCapabilities = Record<AgentCapabilityKey, boolean>;

export type AgentEmbeddingConfig = {
  enabled: boolean;
  source: 'provider' | 'custom' | 'ollama';
  providerId: string | null;
  baseUrl: string;
  model: string;
  cloudConsentAt: number | null;
  hasApiKey?: boolean;
};

export type AgentEmbeddingDraft = {
  enabled: boolean;
  source: 'provider' | 'custom' | 'ollama';
  providerId: string | null;
  baseUrl?: string;
  model: string;
  apiKey?: string;
  clearApiKey?: boolean;
  confirmCloudConsent?: boolean;
};

export type AgentSettings = {
  defaultProviderId: string | null;
  defaultModel: string;
  maxSteps: number;
  capabilities: AgentCapabilities;
  allowedExternalTools: string[];
  excludedSystemIds: string[];
  excludedDocumentIds: string[];
  embedding: AgentEmbeddingConfig;
};

export type AgentSettingsPatch = {
  defaultProviderId?: string | null;
  defaultModel?: string;
  maxSteps?: number;
  capabilities?: Partial<AgentCapabilities>;
  allowedExternalTools?: string[];
  excludedSystemIds?: string[];
  excludedDocumentIds?: string[];
};

export type AgentPageContext = {
  kind: 'system' | 'document' | 'task';
  id: string;
  title: string;
};

export type AgentToolCallRecord = {
  id: string;
  actionId: string;
  title: string;
  input: Record<string, unknown>;
  status: 'running' | 'completed' | 'failed' | 'waiting_approval' | 'rejected' | 'ui_card';
  summary?: string;
  output?: unknown;
  error?: string;
  truncated?: boolean;
};

export type AgentApprovalCard = {
  token: string;
  toolCallId: string;
  actionId: string;
  title: string;
  chain: string[];
  subject: string;
  markdown?: string;
  system?: string;
  inputPreview: string;
  status: 'pending' | 'approved' | 'rejected';
  error?: string;
};

export type AgentUiActionCard = {
  id: string;
  actionId: string;
  title: string;
  description?: string;
  destination: import('./marketplace-types').ActionDestination;
};

export type AgentMessage = {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  pageContext?: AgentPageContext | null;
  toolCalls?: AgentToolCallRecord[];
  approvals?: AgentApprovalCard[];
  uiCards?: AgentUiActionCard[];
  status?: 'streaming' | 'completed' | 'stopped' | 'paused_max_steps' | 'error';
  error?: string;
  createdAt: number;
};

export type AgentSessionSummary = {
  id: string;
  title: string;
  providerId: string | null;
  model: string;
  compactedSummary: string | null;
  compactedCount: number;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
};

export type AgentSession = AgentSessionSummary & {
  messages: AgentMessage[];
};

export type KnowledgeIndexStatus = {
  mode: 'hybrid' | 'keyword';
  state: 'idle' | 'indexing' | 'paused' | 'error';
  chunkCount: number;
  vectorCount: number;
  documentCount: number;
  embeddingModel: string | null;
  dimensions: number | null;
  lastIndexedAt: number | null;
  error: string | null;
};

export type KnowledgeSearchHit = {
  kind: 'document' | 'ledger' | 'task' | 'guidance';
  objectId: string;
  systemId: string | null;
  title: string;
  section?: string;
  snippet: string;
  score: number;
  matchMode: 'hybrid' | 'keyword' | 'vector';
};

export type AgentState = {
  providers: ModelProvider[];
  settings: AgentSettings;
  indexStatus: KnowledgeIndexStatus;
  runningSessionId: string | null;
};

export type AgentEvent =
  | { kind: 'state-changed' }
  | { kind: 'index-changed'; status: KnowledgeIndexStatus }
  | { kind: 'stream-start'; sessionId: string; messageId: string }
  | { kind: 'stream-delta'; sessionId: string; messageId: string; delta: string }
  | { kind: 'tool-update'; sessionId: string; messageId: string; toolCall: AgentToolCallRecord }
  | { kind: 'approval-requested'; sessionId: string; messageId: string; card: AgentApprovalCard }
  | { kind: 'approval-resolved'; sessionId: string; messageId: string; token: string; status: 'approved' | 'rejected'; error?: string }
  | { kind: 'ui-card'; sessionId: string; messageId: string; card: AgentUiActionCard }
  | { kind: 'compacted'; sessionId: string; summary: string; compactedCount: number }
  | { kind: 'stream-end'; sessionId: string; messageId: string; status: NonNullable<AgentMessage['status']>; error?: string };

export interface AgentAPI {
  state(): Promise<AgentState>;
  saveProvider(draft: ModelProviderDraft): Promise<ModelProvider>;
  deleteProvider(id: string): Promise<void>;
  testProvider(draft: ModelProviderDraft): Promise<ModelProviderTestResult>;
  confirmProviderConsent(id: string): Promise<ModelProvider>;
  updateSettings(patch: AgentSettingsPatch): Promise<AgentSettings>;
  setExcluded(kind: 'system' | 'document', id: string, excluded: boolean): Promise<AgentSettings>;
  saveEmbedding(draft: AgentEmbeddingDraft): Promise<AgentSettings>;
  testEmbedding(draft: AgentEmbeddingDraft): Promise<{ dimensions: number; latencyMs: number }>;
  pauseIndex(paused: boolean): Promise<KnowledgeIndexStatus>;
  rebuildIndex(): Promise<KnowledgeIndexStatus>;
  clearIndex(): Promise<KnowledgeIndexStatus>;
  listSessions(query?: string): Promise<AgentSessionSummary[]>;
  getSession(id: string): Promise<AgentSession>;
  createSession(input?: { providerId?: string | null; model?: string; title?: string }): Promise<AgentSession>;
  renameSession(id: string, title: string): Promise<AgentSessionSummary>;
  updateSessionModel(id: string, providerId: string | null, model: string): Promise<AgentSessionSummary>;
  deleteSession(id: string): Promise<void>;
  clearSessions(): Promise<void>;
  sendMessage(input: {
    sessionId: string;
    content: string;
    pageContext?: AgentPageContext | null;
  }): Promise<AgentSession>;
  continueTurn(sessionId: string): Promise<AgentSession>;
  stopTurn(sessionId: string): Promise<void>;
  respondApproval(token: string, approved: boolean): Promise<void>;
  activateUiCard(sessionId: string, cardId: string): Promise<{ opened: boolean }>;
  onEvent(handler: (event: AgentEvent) => void): () => void;
}
