import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopAPI, FlushHandler } from '../src/types';
let flushHandler: FlushHandler | null = null;
const waitingFlush = new Map<string, 'automatic-backup' | undefined>();
function drainFlush() {
  if (!flushHandler) return;
  const handler = flushHandler;
  for (const [token, reason] of waitingFlush) {
    waitingFlush.delete(token);
    void Promise.resolve()
      .then(() => handler(reason))
      .then(
        () => ipcRenderer.send('flushed', token, null),
        (cause) =>
          ipcRenderer.send(
            'flushed',
            token,
            cause instanceof Error ? cause.message : String(cause),
          ),
      );
  }
}
// A close can arrive before React mounts its save coordinator.
ipcRenderer.on('flush', (_event, token: string, reason?: string) => {
  waitingFlush.set(token, reason === 'automatic-backup' ? reason : undefined);
  drainFlush();
});
let generation = ipcRenderer.invoke('data-generation') as Promise<string>;
ipcRenderer.on('data-restored', (_event, next: string) => {
  generation = Promise.resolve(next);
});
const call = async (channel: string, ...args: unknown[]) => {
  const expected = generation;
  return ipcRenderer.invoke(channel, await expected, ...args);
};
const api: DesktopAPI = {
  localLedgerImport: {
    legacyInfo: () => call('local-ledger-legacy-info'),
    handleLegacy: (action, token) => call('local-ledger-legacy-handle', action, token),
    state: () => call('local-ledger-state'),
    prepare: (input) => call('local-ledger-prepare', input),
    plan: (input) => call('local-ledger-plan', input),
    refine: (input) => call('local-ledger-refine', input),
    undo: (id, token) => call('local-ledger-undo', id, token),
    stopRefinement: (id) => call('local-ledger-stop', id),
    recover: (id) => call('local-ledger-recover', id),
    sources: (id, sourceIds) => call('local-ledger-sources', id, sourceIds),
    chooseFile: (input) => call('local-ledger-choose', input),
    analyze: (input) => call('local-ledger-analyze', input),
    cancel: (id) => call('local-ledger-cancel', id),
    discard: (id) => call('local-ledger-discard', id),
    commit: (input) => call('local-ledger-commit', input),
    onChanged(handler) {
      const listener = () => handler();
      ipcRenderer.on('local-ledger-import-changed', listener);
      return () => ipcRenderer.removeListener('local-ledger-import-changed', listener);
    },
  },
  guidanceAvailability: () => call('guidance-availability'),
  onGuidanceAvailabilityChanged(handler) {
    const listener = () => handler();
    ipcRenderer.on('guidance-availability-changed', listener);
    return () => ipcRenderer.removeListener('guidance-availability-changed', listener);
  },
  guidanceVersions: () => call('guidance-versions'),
  guidanceState: () => call('guidance-state'),
  guidanceAcknowledge: (version) => call('guidance-acknowledge', version),
  marketplace: {
    state: () => call('marketplace-state'),
    builtinManifest: (id) => call('marketplace-builtin-manifest', id),
    saveSource: (draft) => call('marketplace-source-save', draft),
    testSource: (draft) => call('marketplace-source-test', draft),
    removeSource: (id) => call('marketplace-source-remove', id),
    refreshSource: (id) => call('marketplace-source-refresh', id),
    download: (source, id, hash) => call('marketplace-download', source, id, hash),
    prepareImport: () => call('marketplace-import'),
    install: (token, ids) => call('marketplace-install', token, ids),
    discard: (token) => call('marketplace-discard', token),
    export: (ids, bundle) => call('marketplace-export', ids, bundle),
    uninstall: (id, hash) => call('marketplace-uninstall', id, hash),
  },
  actions: {
    list: (filter) => call('action-list', filter),
    invoke: (id, input) => call('action-invoke', id, input),
    respond: (token, approved, error) => call('action-respond', token, approved, error),
    onRequest(handler) {
      const listener = (_event: unknown, value: Parameters<typeof handler>[0]) => handler(value);
      ipcRenderer.on('action-request', listener);
      return () => ipcRenderer.removeListener('action-request', listener);
    },
  },
  toolSdk: {
    open: (id, ticket) => call('sandbox-open', id, ticket),
    call: (token, method, args) => call('sandbox-call', token, method, args),
    close: (token) => call('sandbox-close', token),
  },
  agent: {
    state: () => call('agent-state'),
    saveProvider: (draft) => call('agent-provider-save', draft),
    deleteProvider: (id) => call('agent-provider-delete', id),
    testProvider: (draft) => call('agent-provider-test', draft),
    confirmProviderConsent: (id) => call('agent-provider-consent', id),
    updateSettings: (patch) => call('agent-settings-update', patch),
    setExcluded: (kind, id, excluded) => call('agent-excluded-set', kind, id, excluded),
    saveEmbedding: (draft) => call('agent-embedding-save', draft),
    testEmbedding: (draft) => call('agent-embedding-test', draft),
    saveReranker: (draft) => call('agent-reranker-save', draft),
    testReranker: (draft) => call('agent-reranker-test', draft),
    pauseIndex: (paused) => call('agent-index-pause', paused),
    rebuildIndex: (options) => call('agent-index-rebuild', options),
    clearIndex: () => call('agent-index-clear'),
    runLocalAudit: () => call('agent-audit-local'),
    listSessions: (query) => call('agent-sessions-list', query),
    getSession: (id) => call('agent-session-get', id),
    createSession: (input) => call('agent-session-create', input),
    renameSession: (id, title) => call('agent-session-rename', id, title),
    updateSessionModel: (id, providerId, model) =>
      call('agent-session-model', id, providerId, model),
    deleteSession: (id) => call('agent-session-delete', id),
    clearSessions: () => call('agent-sessions-clear'),
    attach: (sessionId, name, bytes) => call('agent-attach', sessionId, name, bytes),
    removeAttachment: (sessionId, id) => call('agent-attachment-remove', sessionId, id),
    mcpControl: (action, client) => call('agent-mcp', action, client),
    sendMessage: (input) => call('agent-message-send', input),
    continueTurn: (sessionId) => call('agent-turn-continue', sessionId),
    stopTurn: (sessionId) => call('agent-turn-stop', sessionId),
    answerQuestions: (id, answers) => call('agent-answer', id, answers),
    previewApproval: (token, edits) => call('agent-approval-preview', token, edits),
    retryMessage: (id, msg, text, keep, allow) =>
      call('agent-message-retry', id, msg, text, keep, allow),
    respondApproval: (token, approved, target, edits) =>
      call('agent-approval-respond', token, approved, target, edits),
    undoLedger: (id, token) => call('agent-ledger-undo', id, token),
    undoDocumentPatch: (sessionId, token) => call('agent-doc-patch-undo', sessionId, token),
    activateUiCard: (sessionId, cardId, current) =>
      call('agent-ui-card-activate', sessionId, cardId, current),
    onEvent(handler) {
      const listener = (_event: unknown, value: Parameters<typeof handler>[0]) => handler(value);
      ipcRenderer.on('agent-event', listener);
      return () => ipcRenderer.removeListener('agent-event', listener);
    },
  },
  tools: {
    state: (id) => call('tool-state', id),
    command: (id, command) => call('tool-command', id, command),
    choosePath: (kind) => call('tool-path', kind),
    chooseSavePath: (options) => call('tool-save-path', options),
    openOutput: (id) => call('tool-open-output', id),
  },
  updateSnapshot: () => call('update-snapshot'),
  updateHistory: () => call('update-history'),
  updateHealthReady: () => call('update-health-ready'),
  confirmUpdateHealth: (nonce) => call('update-health-confirm', nonce),
  openUpdateRecovery: (id, kind) => call('update-recovery-open', id, kind),
  onUpdateHistory(handler) {
    const listener = () => handler();
    ipcRenderer.on('update-history-changed', listener);
    return () => ipcRenderer.removeListener('update-history-changed', listener);
  },
  checkUpdate: () => call('update-check'),
  downloadUpdate: () => call('update-download'),
  cancelUpdateDownload: () => call('update-download-cancel'),
  installUpdate: () => call('update-install'),
  onUpdateState(handler) {
    const listener = (_: unknown, state: Parameters<typeof handler>[0]) => handler(state);
    ipcRenderer.on('update-state', listener);
    return () => ipcRenderer.removeListener('update-state', listener);
  },
  captureLedgerBatch: (input) => call('ledger-batch', input),
  checkSystemExport: (options) => call('system-export-check', options),
  exportSystem: (options) => call('system-export', options),
  platform: process.platform,
  captureLedger: (input) => call('ledger-capture', input),
  copyAccessWithSecrets: (id, target) => call('access-copy-secrets', id, target),
  systemAppearance: () => call('system-appearance'),
  onSystemAppearance(handler) {
    const listener = (_event: unknown, preferences: Parameters<typeof handler>[0]) =>
      handler(preferences);
    ipcRenderer.on('system-appearance', listener);
    return () => ipcRenderer.removeListener('system-appearance', listener);
  },
  onDataRestored(handler) {
    const listener = () => handler();
    ipcRenderer.on('data-restored', listener);
    return () => ipcRenderer.removeListener('data-restored', listener);
  },
  vaultStatus: () => call('vault-status'),
  vaultActivity: (occurredAt) => call('vault-activity', occurredAt),
  copySecret: (id, kind) => call('secret-copy', id, kind),
  copyAccountText: (id) => call('account-copy-text', id),
  previewLedgerCopy: (selection) => call('ledger-copy-preview', selection),
  copyLedger: (request) => call('ledger-copy', request),
  copyAccountWithSecrets: (id, target, kinds) => call('account-copy-secrets', id, target, kinds),
  copyResourceWithSecrets: (id, target) => call('resource-copy-secrets', id, target),
  initializeVault: (password) => call('vault-initialize', password),
  unlockVault: (password) => call('vault-unlock', password),
  canUseMacUnlock: () => call('vault-mac-unlock-available'),
  enableMacUnlock: (password, unlockAfter = false) =>
    call('vault-mac-unlock-enable', password, unlockAfter),
  disableMacUnlock: () => call('vault-mac-unlock-disable'),
  unlockWithMac: () => call('vault-unlock-with-mac'),
  unlockSystemVault: () => call('vault-system-unlock'),
  configureBackup: (password) => call('backup-configure', password),
  rotateVault: (current, next) => call('vault-rotate', current, next),
  disableMasterPassword: (password) => call('vault-disable', password),
  lockVault: () => call('vault-lock'),
  readSecret: (accountId, kind) => call('secret-read', accountId, kind),
  saveSecret: (accountId, kind, value) => call('secret-save', accountId, kind, value),
  removeSecret: (accountId, kind) => call('secret-remove', accountId, kind),
  onSettingsChange(handler) {
    const listener = (_: unknown, settings: Parameters<typeof handler>[0]) => handler(settings);
    ipcRenderer.on('settings-changed', listener);
    return () => ipcRenderer.removeListener('settings-changed', listener);
  },
  onVaultStatus(handler) {
    const listener = (_: unknown, status: Parameters<typeof handler>[0]) => handler(status);
    ipcRenderer.on('vault-status', listener);
    return () => ipcRenderer.removeListener('vault-status', listener);
  },
  knowledge: {
    unbound: () => call('knowledge-unbound'),
    progress: (id) => call('knowledge-progress', id),
    enhance: (id) => call('knowledge-enhance', id),
    cancel: (id) => call('knowledge-cancel', id),
    saveNote: (id) => call('knowledge-save-note', id),
    testParser: (draft) => call('knowledge-parser-test', draft),
    saveParser: (draft) => call('knowledge-parser-save', draft),
    onProgress(handler) {
      const listener = (
        _: unknown,
        source: string,
        progress: import('../src/knowledge-types').ParseProgress,
      ) => {
        void generation.then((current) => {
          if (source === current) handler(progress);
        });
      };
      ipcRenderer.on('knowledge-progress', listener);
      return () => ipcRenderer.removeListener('knowledge-progress', listener);
    },
    onRaster(render) {
      const listener = async (
        _: unknown,
        source: string,
        request: import('../src/knowledge-types').RasterRequest,
      ) => {
        if (source !== (await generation)) return;
        const bytes = await render(request).catch(() => undefined);
        if (source === (await generation))
          await call('knowledge-raster-result', { token: request.token, bytes }).catch(() => {});
      };
      ipcRenderer.on('knowledge-raster', listener);
      void call('knowledge-raster-ready').catch(() => {});
      return () => ipcRenderer.removeListener('knowledge-raster', listener);
    },
    execute: (command) => call('knowledge-command', command),
    details: (id) => call('knowledge-details', id),
    sheet: (...args) => call('knowledge-sheet', ...args),
    ledger: (...args) => call('knowledge-ledger', ...args),
    search: (query) => call('knowledge-search', query),
    onChanged(handler) {
      const listener = (_event: Electron.IpcRendererEvent, source: string) => {
        void generation.then((current) => {
          if (current === source) handler();
        });
      };
      ipcRenderer.on('knowledge-changed', listener);
      return () => ipcRenderer.removeListener('knowledge-changed', listener);
    },
  },
  snapshot: () => call('snapshot'),
  document: (id) => call('document', id),
  exportDocument: (id, format) => call('document-export', id, format),
  searchDocuments: (query) => call('search-documents', query),
  task: (id) => call('task', id),
  search: (q) => call('search', q),
  globalSearch: (query) => call('global-search', query),
  mutate: (c) => call('mutate', c),
  saveDraft: (d) => call('draft', d),
  importImage: (b, n, id) => call('import-image', b, n, id),
  chooseImages: (id) => call('choose-images', id),
  backup: () => call('backup'),
  chooseBackup: () => call('choose-backup'),
  inspectBackup: (token, password) => call('inspect-backup', token, password),
  restoreBackup: (t) => call('restore-backup', t),
  discardBackup: (t) => call('discard-backup', t),
  retryBackup: () => call('retry-backup'),
  backupDirectory: () => call('backup-directory'),
  copyText: (value) => call('copy-text', value),
  openExternal: (u) => call('open-external', u),
  onFlush(handler) {
    flushHandler = handler;
    drainFlush();
    return () => {
      if (flushHandler === handler) flushHandler = null;
    };
  },
  onNativeCommand(handler) {
    const listener = (_: unknown, command: string) => handler(command);
    ipcRenderer.on('native-command', listener);
    return () => ipcRenderer.removeListener('native-command', listener);
  },
};
contextBridge.exposeInMainWorld('desktop', api);
