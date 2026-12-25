export type ActionSchema = {
  default?: unknown;
  examples?: unknown[];
  type: 'object' | 'string' | 'boolean' | 'integer' | 'number' | 'array' | 'null';
  description?: string;
  properties?: Record<string, ActionSchema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: ActionSchema;
  enum?: (string | boolean | number | null)[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
};
export type ActionSummary = {
  name: string;
  title: string;
  mode: 'headless' | 'ui';
  effect: 'read' | 'write';
};
export type ToolAction = ActionSummary & {
  tags?: string[];
  agentHint?: string;
  description: string;
  inputSchema: ActionSchema;
  outputSchema?: ActionSchema;
};
export type ToolManifest = {
  schemaVersion: 1;
  id: string;
  version: string;
  name: string;
  description: string;
  author: string;
  icon?: string;
  tags: string[];
  sdkVersion: 1 | 2;
  minAppVersion?: string;
  entry: string;
  actionsEntry?: string;
  permissions: string[];
  actions: ToolAction[];
};

export const toolIcons = [
  'WrenchIcon',
  'BracketsCurlyIcon',
  'CodeIcon',
  'MagnifyingGlassIcon',
  'GitDiffIcon',
  'TableIcon',
  'TextTIcon',
  'ClockIcon',
  'LightningIcon',
  'FileTextIcon',
] as const;

export function compareVersions(left: string, right: string) {
  const split = (v: string) => {
    const [core, ...rest] = v.split('+')[0].split('-');
    return [core.split('.'), rest.length ? rest.join('-').split('.') : []];
  };
  const [a, ap] = split(left),
    [b, bp] = split(right);
  function compare(x: string, y: string) {
    if (x === y) return 0;
    const xn = /^\d+$/.test(x),
      yn = /^\d+$/.test(y);
    if (xn !== yn) return xn ? -1 : 1;
    if (xn && x.length !== y.length) return x.length - y.length;
    return x < y ? -1 : 1;
  }
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return compare(a[i], b[i]);
  if (!ap.length || !bp.length) return bp.length - ap.length;
  for (let i = 0; i < Math.min(ap.length, bp.length); i++)
    if (ap[i] !== bp[i]) return compare(ap[i], bp[i]);
  return ap.length - bp.length;
}

export type InstalledTool = ToolManifest & {
  packageHash: string;
  packageSize: number;
  installedAt: number;
  updatedAt: number;
  sourceId: string | null;
  sourceName: string;
  iconData?: string;
};
export type ToolSourceRef = { id: string; name: string };

export type InstallKind =
  'install' | 'upgrade' | 'reinstall' | 'downgrade' | 'builtin-skip' | 'invalid';
export type InstallItem = {
  id: string;
  name: string;
  version: string;
  previous?: string;
  kind: InstallKind;
  sha256: string;
  size: number;
  manifest?: ToolManifest;
  error?: string;
  previousPermissions?: string[];
  changelog?: string;
};
export type InstallPreview = {
  token: string;
  sourceName: string;
  bundle: boolean;
  verified?: boolean;
  items: InstallItem[];
};
export type InstallResult = { id: string; name: string; error?: string };
export type MarketplaceState = {
  appVersion: string;
  installed: InstalledTool[];
  sources: ToolSource[];
};
export type MarketplaceAPI = {
  state(): Promise<MarketplaceState>;
  builtinManifest(id: string): Promise<ToolManifest>;
  saveSource(draft: SourceDraft): Promise<ToolSource>;
  testSource(draft: SourceDraft): Promise<number>;
  removeSource(id: string): Promise<void>;
  refreshSource(id: string): Promise<ToolSource>;
  download(sourceId: string, id: string, hash: string): Promise<InstallPreview>;
  prepareImport(): Promise<InstallPreview | null>;
  install(token: string, ids: string[]): Promise<InstallResult[]>;
  discard(token: string): Promise<void>;
  export(ids: string[], bundle: boolean): Promise<boolean>;
  uninstall(id: string, hash: string): Promise<void>;
};
export type SandboxSession = { token: string; url: string };
export type ToolSdkAPI = {
  open(id: string, ticket?: string): Promise<SandboxSession>;
  call(token: string, method: string, args: unknown[]): Promise<unknown>;
  close(token: string): Promise<void>;
};
export type ToolTheme = {
  theme: 'dark' | 'light';
  highContrast: boolean;
  reduceMotion: boolean;
  reduceTransparency: boolean;
  variables: Record<string, string>;
};
export type ToolInfo = Pick<ToolManifest, 'id' | 'name' | 'version' | 'sdkVersion' | 'permissions'>;

export type RegistryTool = Omit<
  ToolManifest,
  'schemaVersion' | 'actions' | 'entry' | 'actionsEntry' | 'sdkVersion'
> & {
  sdkVersion: number;
  actions: ActionSummary[];
  package: string;
  sha256: string;
  size: number;
  updatedAt: string;
  changelog: string;
};
export type ToolRegistry = {
  schemaVersion: 1;
  name: string;
  description: string;
  updatedAt: string;
  tools: RegistryTool[];
};

export type SourceSettings = {
  name: string;
  repoUrl: string;
  branch: string;
  subdir: string;
  transport: 'auto' | 'https' | 'git-cli';
  authMode: 'none' | 'token' | 'git-credential';
  enabled: boolean;
};
export type SourceDraft = SourceSettings & { id?: string; token?: string };
export type ToolSource = SourceSettings & {
  id: string;
  builtin: boolean;
  hasToken: boolean;
  registry?: ToolRegistry;
  lastSyncedAt: number | null;
  lastError: string | null;
};

export type ActionProvider = 'host' | 'builtin-tool' | 'external-tool';
export type ActionDescriptor = ToolAction & {
  id: string;
  provider: ActionProvider;
  providerId: string;
  requiredPermission: string;
  // Reserved for future subscriptions. SDK v1 has no background triggers.
  events?: { name: string; schema: ActionSchema }[];
};
export type ActionFilter = Partial<
  Pick<ActionDescriptor, 'provider' | 'providerId' | 'mode' | 'effect'>
>;
export type ActionInput = Record<string, unknown>;
export type ActionDestination = {
  section?: 'knowledge-import';
  module: 'home' | 'tasks' | 'documents' | 'ledger' | 'tools';
  objectId?: string;
  toolLaunch?: ActionInput;
  launchTicket?: string;
};
export type ActionMessage = { token: string } & (
  | { kind: 'navigate'; destination: ActionDestination }
  | {
      kind: 'confirm';
      mcp?: boolean;
      title: string;
      chain: string[];
      subject: string;
      markdown: string;
      system?: string;
    }
  | { kind: 'cancel' }
  | { kind: 'refresh'; module: 'tasks' | 'documents' | 'ledger'; objectId?: string }
);
export type ActionAPI = {
  list(filter?: ActionFilter): Promise<ActionDescriptor[]>;
  invoke(id: string, input: ActionInput): Promise<unknown>;
  onRequest(handler: (value: ActionMessage) => void): () => void;
  respond(token: string, approved: boolean, error?: string): Promise<void>;
};

// Public v1 contract for an installed Web tool. Only this subset is exposed in the opaque frame.
export type ToolFileHints = { name?: string; type?: string; extensions?: string[] };
export type ToolStorage = {
  get(key: string): Promise<unknown | null>;
  set(key: string, value: unknown): Promise<void>;
  keys(): Promise<string[]>;
  remove(key: string): Promise<void>;
  clear(): Promise<void>;
};
export type ToolActionContext = {
  tool: ToolInfo;
  invoke: ActionAPI['invoke'];
  storage: ToolStorage;
};
export type ToolSDK = {
  agent?: {
    publish: (data: ActionInput) => Promise<void>;
    draft: (prompt: string) => Promise<void>;
    onApply: (fn: (input: ActionInput) => void) => () => void;
  };
  tool: ToolInfo;
  theme: { get(): ToolTheme; onChange(callback: (theme: ToolTheme) => void): () => void };
  launch: { get(): ActionInput; onLaunch(callback: (input: ActionInput) => void): () => void };
  clipboard: { readText(): Promise<string>; writeText(text: string): Promise<void> };
  files: {
    openText(options?: ToolFileHints): Promise<{ name: string; text: string } | null>;
    openBinary(options?: ToolFileHints): Promise<{ name: string; bytes: Uint8Array } | null>;
    saveText(text: string, options?: ToolFileHints): Promise<{ name: string } | null>;
    saveBinary(
      bytes: Uint8Array | ArrayBuffer,
      options?: ToolFileHints,
    ): Promise<{ name: string } | null>;
  };
  storage: ToolStorage;
  actions: Pick<ActionAPI, 'list' | 'invoke'>;
};
