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
  capabilities?: import('./agent-v2').ModelOverrides;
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
  capabilities?: import('./agent-v2').ModelOverrides;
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
  | 'hostWrite'
  | 'ledgerWrite'
  | 'hostEdit';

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

export type AgentRerankerConfig = {
  enabled: boolean;
  source: 'provider' | 'custom' | 'ollama';
  providerId: string | null;
  baseUrl: string;
  model: string;
  cloudConsentAt: number | null;
  hasApiKey?: boolean;
};

export type AgentRerankerDraft = {
  enabled: boolean;
  source: 'provider' | 'custom' | 'ollama';
  providerId: string | null;
  baseUrl?: string;
  model: string;
  apiKey?: string;
  clearApiKey?: boolean;
  confirmCloudConsent?: boolean;
};

export const AGENT_PREFERENCE_CATEGORIES = [
  '术语别名',
  '排查习惯',
  '输出格式',
  '通用约定',
] as const;

export type AgentPreferenceCategory = (typeof AGENT_PREFERENCE_CATEGORIES)[number];

export type AgentConventionItem = {
  id: string;
  category: AgentPreferenceCategory;
  content: string;
  createdAt: number;
};

export type AgentPreferences = {
  guidelines: string;
  conventions: AgentConventionItem[];
};

export type AgentSettings = import('./agent-v2').PortablePolicy & {
  authorizedSpaces: import('./knowledge-types').SpacePermissions;
  enhancedParser: import('./knowledge-types').EnhancedParserConfig;
  defaultProviderId: string | null;
  defaultModel: string;
  maxSteps: number;
  capabilities: AgentCapabilities;
  allowedExternalTools: string[];
  excludedSystemIds: string[];
  excludedDocumentIds: string[];
  embedding: AgentEmbeddingConfig;
  reranker: AgentRerankerConfig;
  preferences: AgentPreferences;
};

export type AgentSettingsPatch = Partial<import('./agent-v2').PortablePolicy> & {
  authorizedSpaces?: import('./knowledge-types').SpacePermissions;
  defaultProviderId?: string | null;
  defaultModel?: string;
  maxSteps?: number;
  capabilities?: Partial<AgentCapabilities>;
  allowedExternalTools?: string[];
  excludedSystemIds?: string[];
  excludedDocumentIds?: string[];
  preferences?: AgentPreferences;
};

export type AgentPageContext = {
  kind: 'system' | 'document' | 'task' | 'space' | 'directory';
  id: string;
  title: string;
};

export type AgentVerifiedCitation = {
  locator?: import('./knowledge-types').KnowledgeLocator;
  locations?: import('./knowledge-types').KnowledgeLocator[];
  refKey: string;
  kind: 'system' | 'document' | 'task';
  objectId: string;
  title: string;
  section?: string;
  systemName?: string;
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

export type AgentDiffLine = {
  kind: 'context' | 'del' | 'add';
  text: string;
};

export type AgentDocumentUndoMeta = {
  documentId: string;
  documentTitle: string;
  previousMarkdown: string;
  previousUpdatedAt: number;
  appliedUpdatedAt: number;
  appliedVersion?: import('./knowledge-types').DiskVersion & {
    spaceId: string;
    relativePath: string;
  };
  status: 'available' | 'undone';
};

export type AgentApprovalCard = {
  editable?: Record<string, unknown>;
  batch?: string;
  ledgerUndo?: 'available' | 'undone';
  token: string;
  toolCallId: string;
  actionId: string;
  title: string;
  chain: string[];
  subject: string;
  markdown?: string;
  system?: string;
  inputPreview: string;
  diffLines?: AgentDiffLine[];
  noteExtension?: string;
  noteTarget?: import('./knowledge-types').NoteTarget;
  undo?: AgentDocumentUndoMeta;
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

export type AgentMessage = import('./agent-v2').TurnData & {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  pageContext?: AgentPageContext | null;
  mountedContexts?: AgentPageContext[];
  scopeLocked?: boolean;
  citations?: AgentVerifiedCitation[];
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
  chunkSchemaVersion?: number;
  needsVectorRebuild?: boolean;
  rebuildReason?: string | null;
};

export type KnowledgeAuditCategory =
  | 'missing_file'
  | 'sensitive_file'
  | 'unenhanced_scan'
  | 'missing_metadata'
  | 'missing_operations'
  | 'missing_documents'
  | 'orphan_general_docs'
  | 'empty_or_duplicate_docs'
  | 'uncaptured_completed_tasks';

export type KnowledgeAuditItem = {
  id: string;
  category: KnowledgeAuditCategory;
  severity: 'high' | 'medium' | 'low';
  title: string;
  description: string;
  target: AgentPageContext & {
    kind: 'system' | 'task' | 'document';
    systemId?: string | null;
    systemName?: string;
  };
  suggestedAction: 'open' | 'capture_doc' | 'ai_audit' | 'enhance';
};

export type KnowledgeAuditReport = {
  generatedAt: number;
  scanned: { systems: number; documents: number; tasks: number };
  items: KnowledgeAuditItem[];
};

export type KnowledgeSearchHit = {
  locator?: import('./knowledge-types').KnowledgeLocator;
  kind: 'document' | 'ledger' | 'task' | 'guidance';
  objectId: string;
  systemId: string | null;
  systemName?: string;
  title: string;
  section?: string;
  snippet: string;
  score: number;
  matchMode: 'hybrid' | 'keyword' | 'vector';
  updatedAt?: number;
};

export type AgentState = {
  mcpRunning?: boolean;
  providers: ModelProvider[];
  settings: AgentSettings;
  indexStatus: KnowledgeIndexStatus;
  runningSessionId: string | null;
};

export type AgentEvent =
  | {
      kind: 'clarification';
      sessionId: string;
      messageId: string;
      card: import('./agent-v2').Clarification;
    }
  | { kind: 'state-changed' }
  | { kind: 'index-changed'; status: KnowledgeIndexStatus }
  | { kind: 'stream-start'; sessionId: string; messageId: string }
  | {
      kind: 'stream-delta';
      sessionId: string;
      messageId: string;
      thinking?: boolean;
      delta: string;
    }
  | { kind: 'tool-update'; sessionId: string; messageId: string; toolCall: AgentToolCallRecord }
  | { kind: 'approval-requested'; sessionId: string; messageId: string; card: AgentApprovalCard }
  | { kind: 'approval-updated'; sessionId: string; messageId: string; card: AgentApprovalCard }
  | {
      kind: 'approval-resolved';
      sessionId: string;
      messageId: string;
      token: string;
      status: 'approved' | 'rejected';
      error?: string;
    }
  | { kind: 'ui-card'; sessionId: string; messageId: string; card: AgentUiActionCard }
  | {
      kind: 'citations-updated';
      sessionId: string;
      messageId: string;
      citations: AgentVerifiedCitation[];
    }
  | { kind: 'compacted'; sessionId: string; summary: string; compactedCount: number }
  | {
      kind: 'stream-end';
      sessionId: string;
      messageId: string;
      status: NonNullable<AgentMessage['status']>;
      error?: string;
    };

export interface AgentAPI {
  mcpControl(
    action: 'start' | 'stop' | 'rotate' | 'copy',
    client?: import('./agent-v2').McpClient,
  ): Promise<void>;
  state(): Promise<AgentState>;
  saveProvider(draft: ModelProviderDraft): Promise<ModelProvider>;
  deleteProvider(id: string): Promise<void>;
  testProvider(draft: ModelProviderDraft): Promise<ModelProviderTestResult>;
  confirmProviderConsent(id: string): Promise<ModelProvider>;
  updateSettings(patch: AgentSettingsPatch): Promise<AgentSettings>;
  setExcluded(kind: 'system' | 'document', id: string, excluded: boolean): Promise<AgentSettings>;
  saveEmbedding(draft: AgentEmbeddingDraft): Promise<AgentSettings>;
  testEmbedding(draft: AgentEmbeddingDraft): Promise<{ dimensions: number; latencyMs: number }>;
  saveReranker(draft: AgentRerankerDraft): Promise<AgentSettings>;
  testReranker(
    draft: AgentRerankerDraft,
  ): Promise<{ latencyMs: number; topIndex: number; score: number }>;
  pauseIndex(paused: boolean): Promise<KnowledgeIndexStatus>;
  rebuildIndex(options?: { resume?: boolean }): Promise<KnowledgeIndexStatus>;
  clearIndex(): Promise<KnowledgeIndexStatus>;
  runLocalAudit(): Promise<KnowledgeAuditReport>;
  listSessions(query?: string): Promise<AgentSessionSummary[]>;
  getSession(id: string): Promise<AgentSession>;
  createSession(input?: {
    providerId?: string | null;
    model?: string;
    title?: string;
  }): Promise<AgentSession>;
  renameSession(id: string, title: string): Promise<AgentSessionSummary>;
  updateSessionModel(
    id: string,
    providerId: string | null,
    model: string,
  ): Promise<AgentSessionSummary>;
  deleteSession(id: string): Promise<void>;
  clearSessions(): Promise<void>;
  attach(
    sessionId: string,
    name: string,
    bytes: Uint8Array,
  ): Promise<import('./agent-v2').Attachment>;
  removeAttachment(sessionId: string, id: string): Promise<void>;
  sendMessage(input: {
    attachmentIds?: string[];
    allowSensitive?: boolean;
    toolContext?: import('./agent-v2').ToolContext;
    sessionId: string;
    content: string;
    pageContext?: AgentPageContext | null;
    mountedContexts?: AgentPageContext[];
    scopeLocked?: boolean;
  }): Promise<AgentSession>;
  continueTurn(sessionId: string): Promise<AgentSession>;
  stopTurn(sessionId: string): Promise<void>;
  answerQuestions(id: string, answers: string[][] | null): Promise<void>;
  previewApproval(
    token: string,
    edits: Record<string, unknown>,
  ): Promise<Partial<AgentApprovalCard>>;
  retryMessage(
    sessionId: string,
    messageId: string,
    content: string,
    keepWrites: boolean,
    allowSensitive?: boolean,
  ): Promise<AgentSession>;
  respondApproval(
    token: string,
    approved: boolean,
    target?: import('./knowledge-types').NoteTarget,
    edits?: Record<string, unknown>,
  ): Promise<void>;
  undoLedger(sessionId: string, token: string): Promise<AgentSession>;
  undoDocumentPatch(sessionId: string, token: string): Promise<AgentSession>;
  activateUiCard(
    sessionId: string,
    cardId: string,
    current?: string,
  ): Promise<{ opened: boolean; reviewSystemId?: string; apply?: Record<string, unknown> }>;
  onEvent(handler: (event: AgentEvent) => void): () => void;
}
