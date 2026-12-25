import { previewFrame, previewScheme } from './knowledge/preview-frame';
import { rasterBridge } from './knowledge/raster';
import { knowledgeResource, registerKnowledge } from './knowledge/ipc';
import { collectLedgerCopy, prepareLedgerCopy } from './ledger-copy';
import {
  app,
  BrowserWindow,
  ipcMain,
  protocol,
  net,
  dialog,
  shell,
  Menu,
  nativeTheme,
  nativeImage,
  clipboard,
  powerMonitor,
  safeStorage,
} from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Store, assetName, text } from './store';
import { checkEncryptedArchive } from './encrypted-archive';
import { SecretClipboard } from './secret-clipboard';
import { Vault } from './vault';
import { macUnlockDevice } from './mac-unlock';
import { Backups } from './backup';
import { backupProtection } from './backup-crypto';
import { SystemExports } from './system-export';
import { ExportFiles, exportBasename } from './export-files';
import { Tools } from './tools';
import { ToolMarketplace } from './marketplace/manager';
import { guardToolFrames, toolScheme } from './marketplace/sandbox';
import { UpdateCoordinator } from './update';
import { localGitHubCredential } from './update-credential';
import { fetchUpdate } from './update-fetch';
import { UpdateInstallation } from './update-install';
import { launchUpdateHelper, resolveUpdateTarget } from './update-launcher';
import { UpdateJournal, UpdateHealth } from './update-recovery';
import { exportScheme, renderExportDocument } from './export-native';
import { GuidanceDevice, readBundledGuidance } from './guidance';
import { AnalysisModelSettings, verifyAnalysisModel } from './analysis-model-settings';
import { prepareOllamaInstaller } from './ollama-installer';
import { validLocalModel } from '../src/ledger-import-types';
import { LocalLedgerImports } from './ledger-import';
import { AgentService } from './agent/service';

protocol.registerSchemesAsPrivileged([
  {
    scheme: toolScheme,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
  { scheme: exportScheme, privileges: { standard: true, secure: true } },
  {
    scheme: 'workbench-asset',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
  { scheme: previewScheme, privileges: { standard: true, secure: true } },
]);
if (process.env.CLEVER_WORKBENCH_DATA_DIR)
  app.setPath('userData', path.resolve(process.env.CLEVER_WORKBENCH_DATA_DIR));
let window: BrowserWindow | null = null,
  store: Store,
  backups: Backups,
  exportFiles: ExportFiles,
  systemExports: SystemExports,
  tools: Tools,
  marketplace: ToolMarketplace,
  agentService: AgentService | undefined,
  vault: Vault,
  secretClipboard: SecretClipboard,
  restoring = false,
  rotatingProtection = false,
  allowClose = false,
  closePending = false,
  quitting = false;
let updates: UpdateCoordinator;
let localImports: LocalLedgerImports | undefined;
let updateJournal: UpdateJournal | undefined, updateHealth: UpdateHealth | undefined;
let updaterAvailable = true;
function disableUpdates() {
  updaterAvailable = false;
  updates.stop();
  updates.setRecoverySummary('manual', '更新记录无法写入，在线更新已暂停；本地工作空间仍可使用。');
}
let installation: UpdateInstallation;
let guidanceDevice: GuidanceDevice | undefined;
let updateFrozen = false;
let cleanedUpOnExit = false;
function cleanupOnExit() {
  if (cleanedUpOnExit) return;
  cleanedUpOnExit = true;
  agentService?.dispose();
  marketplace?.reset();
  localImports?.dispose();
  updates?.stop();
  vault?.lock();
  store?.close();
}
const activeOperations = new Set<Promise<unknown>>();
const updateReadChannels = new Set([
  'agent-state',
  'agent-audit-local',
  'agent-sessions-list',
  'agent-session-get',
  'agent-turn-stop',
  'local-ledger-state',
  'guidance-availability',
  'guidance-versions',
  'update-history',
  'update-health-ready',
  'update-health-confirm',
  'update-recovery-open',
  'update-snapshot',
  'data-generation',
  'system-appearance',
  'vault-status',
  'snapshot',
  'document',
  'search-documents',
  'task',
  'global-search',
  'search',
]);
const backupSelections = new Map<string, { filename: string; expires: number }>();
const pendingFlush = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();
function flushRenderer() {
  return new Promise<void>((resolve, reject) => {
    if (!window || window.isDestroyed()) return resolve();
    const id = randomUUID();
    const timer = setTimeout(() => {
      pendingFlush.delete(id);
      reject(new Error('无法确认编辑内容已保存，请返回检查。'));
    }, 15000);
    timer.unref?.();
    pendingFlush.set(id, {
      resolve: () => {
        clearTimeout(timer);
        resolve();
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    });
    window.webContents.send('flush', id);
  });
}
function secureHandler(channel: string, handler: (...args: any[]) => any) {
  ipcMain.handle(channel, async (event, generation, ...args) => {
    if (
      !window ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame
    )
      throw new Error('来源无效。');
    try {
      if (channel !== 'data-generation' && generation !== store.generation)
        throw new Error('资料已切换，请重新操作。');
      if (updateFrozen && !updateReadChannels.has(channel))
        throw new Error('正在准备安装更新，请等待完成。');
      const operation = Promise.resolve().then(() => handler(...args));
      const tracked = !updateReadChannels.has(channel) && channel !== 'update-install';
      if (tracked) activeOperations.add(operation);
      let result;
      try {
        result = await operation;
      } finally {
        if (tracked && activeOperations.delete(operation) && activeOperations.size === 0)
          if (window && !window.isDestroyed())
            window.webContents.send('guidance-availability-changed');
      }
      if (
        !['data-generation', 'restore-backup'].includes(channel) &&
        generation !== store.generation
      )
        throw new Error('资料已切换，旧操作结果已取消。');
      return result;
    } catch (e) {
      throw new Error(e instanceof Error ? e.message : '操作失败。');
    }
  });
}
function writable(generation = store.generation) {
  if (updateFrozen) throw new Error('正在准备安装更新，请等待完成。');
  if (store.knowledge.deleting) throw Error('正在将文档移入系统废纸篓。');
  if (restoring) throw new Error('正在恢复数据，请稍候。');
  if (rotatingProtection) throw new Error('正在变更凭据保护，请稍候。');
  if (generation !== store.generation) throw new Error('资料已切换，旧操作已取消。');
}
async function saveExport<T>(
  title: string,
  defaultFilename: () => string,
  write: (target: string, check: () => void) => Promise<T>,
) {
  const generation = store.generation;
  const check = () => writable(generation);
  const ready = () => {
    check();
    if (closePending) throw new Error('窗口正在关闭，导出已取消。');
  };
  ready();
  await flushRenderer();
  ready();
  const defaultPath = defaultFilename();
  const selection = await dialog.showSaveDialog(window!, {
    title,
    defaultPath,
    filters: [{ name: title, extensions: [path.extname(defaultPath).slice(1)] }],
  });
  if (selection.canceled || !selection.filePath) return null;
  ready();
  return write(selection.filePath, check);
}
async function changeProtection(operation: () => Promise<void>) {
  const generation = store.generation,
    assertCurrent = vault.protectionGuard();
  await flushRenderer();
  writable(generation);
  assertCurrent();
  if (backups.busy) throw new Error('请等待备份或恢复完成后再变更凭据保护。');
  rotatingProtection = true;
  try {
    await operation();
  } finally {
    rotatingProtection = false;
  }
}
function importLocalImage(bytes: Uint8Array, name: string, documentId?: string) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 20 * 1024 * 1024)
    throw new Error('单张图片应在 20 MB 以内。');
  if (nativeImage.createFromBuffer(Buffer.from(bytes)).isEmpty())
    throw new Error('图片内容损坏或格式不支持。');
  return store.importImage(bytes, name, documentId);
}
function applyTheme() {
  const theme = store.settings().theme;
  if (nativeTheme.themeSource !== theme) nativeTheme.themeSource = theme;
  applyWindowMaterial();
}
function systemAppearance() {
  return {
    reduceTransparency: nativeTheme.prefersReducedTransparency,
    highContrast: nativeTheme.shouldUseHighContrastColors,
  };
}
function applyWindowMaterial() {
  if (!window || window.isDestroyed() || process.platform !== 'darwin') return;
  const preferences = store.settings(),
    system = systemAppearance();
  const opaque =
    preferences.reduceTransparency ||
    preferences.highContrast ||
    system.reduceTransparency ||
    system.highContrast;
  window.setVibrancy(opaque ? null : 'sidebar');
  window.setBackgroundColor(
    opaque ? (nativeTheme.shouldUseDarkColors ? '#202124' : '#f6f6f8') : '#00000000',
  );
}
let checkingAutomatic = false;
async function checkAutomaticBackup(flush: boolean) {
  if (
    checkingAutomatic ||
    closePending ||
    restoring ||
    rotatingProtection ||
    backups.busy ||
    installation?.busy ||
    updateFrozen
  )
    return;
  checkingAutomatic = true;
  const generation = store.generation;
  try {
    if (flush) await flushRenderer();
    if (
      closePending ||
      restoring ||
      rotatingProtection ||
      updateFrozen ||
      installation?.busy ||
      generation !== store.generation
    )
      return;
    await backups.automatic();
  } catch (cause) {
    if (!restoring && generation === store.generation)
      store.set('lastBackupError', cause instanceof Error ? cause.message : String(cause));
  } finally {
    checkingAutomatic = false;
    window?.webContents.send('settings-changed', store.settings());
  }
}
function requestWindowClose() {
  if (installation?.busy || updateFrozen) return;
  if (closePending) return;
  closePending = true;
  void (async () => {
    let closeStep = 'cancelActions';
    const watchdog = setTimeout(() => {
      console.error('[window-close] slow step:', closeStep);
    }, 8000);
    watchdog.unref?.();
    try {
      await marketplace.cancelActions();
      closeStep = 'agentIndexIdle';
      agentService?.abortAll('窗口正在关闭。');
      await agentService?.index.whenIdle();
      if (tools.busy || marketplace.busy)
        throw new Error('工具任务尚未完成，请等待完成后再退出。');
      if (localImports?.busy)
        throw new Error('本地模型任务尚未完成，请等待或在“文件导入”中取消后再退出。');
      if (restoring || rotatingProtection)
        throw new Error('资料保护操作正在进行，请完成后再关闭窗口。');
      closeStep = 'backupsIdle1';
      await backups.whenIdle();
      closeStep = 'flushRenderer';
      await flushRenderer();
      if (restoring || rotatingProtection)
        throw new Error('资料保护操作正在进行，请完成后再关闭窗口。');
      closeStep = 'backupsIdle2';
      await backups.whenIdle();
      if (localImports?.pending)
        throw new Error('文件导入尚未确认，请在台账的“文件导入”中完成或放弃本次内容。');
      vault?.lock();
      closeStep = 'clipboardClear';
      await secretClipboard?.clearOwned();
      closeStep = 'exportFilesIdle';
      await exportFiles.whenIdle();
      if (tools.busy || marketplace.busy)
        throw new Error('工具任务尚未完成，请等待完成后再退出。');
      closeStep = 'toolsDispose';
      localImports?.dispose();
      await tools.dispose();
      closeStep = 'guidanceIdle';
      await guidanceDevice?.whenIdle();
      // Finish stopping knowledge/index worker threads and closing SQLite before exiting.
      if (quitting || process.platform !== 'darwin') {
        closeStep = 'knowledgeStop';
        await store?.knowledge.stopBackground();
        closeStep = 'agentFinalIdle';
        agentService?.abortAll('应用正在退出。');
        await agentService?.index.whenIdle();
        allowClose = true;
        clearTimeout(watchdog);
        if (window && !window.isDestroyed()) {
          window.webContents.session.flushStorageData();
          await Promise.race([
            window.webContents.session.cookies.flushStore().catch(() => {}),
            new Promise<void>((resolve) => setTimeout(resolve, 1000)),
          ]);
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
          window.hide();
        }
        cleanupOnExit();
        // Electron overrides process.exit() with app.exit(), which stops libuv before Chromium/AppKit teardown and can hang after screenshot/image work; reallyExit(0) exits cleanly once SQLite, DOMStorage, and workers are closed.
        const reallyExit = (process as NodeJS.Process & { reallyExit?: (code?: number) => never })
          .reallyExit;
        if (reallyExit) reallyExit(0);
        else app.exit(0);
      } else {
        allowClose = true;
        clearTimeout(watchdog);
        window?.close();
      }
    } catch (e) {
      clearTimeout(watchdog);
      quitting = false;
      console.error('[window-close]', e instanceof Error ? e.message : String(e));
      if (window && !window.isDestroyed()) {
        await dialog.showMessageBox(window, {
          type: 'warning',
          message: e instanceof Error ? e.message : String(e),
          buttons: ['返回应用'],
        });
      }
    } finally {
      clearTimeout(watchdog);
      closePending = false;
    }
  })();
}
function createWindow() {
  const mac = process.platform === 'darwin';
  window = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 820,
    minHeight: 600,
    backgroundColor: mac ? '#00000000' : '#f5f5f7',
    title: 'Clever Workbench',
    titleBarStyle: mac ? 'hiddenInset' : 'default',
    ...(mac
      ? {
          vibrancy: 'sidebar' as const,
          visualEffectState: 'active' as const,
          trafficLightPosition: { x: 20, y: 21 },
        }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  applyWindowMaterial();
  guardToolFrames(window.webContents);
  window.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) marketplace.reset();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-frame-navigate', (event) => {
    if (
      event.initiator?.url.startsWith(previewScheme + ':') ||
      event.frame?.url.startsWith(previewScheme + ':')
    )
      event.preventDefault();
  });
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  window.webContents.on('did-finish-load', () => {
    updateHealth?.windowReady();
    void updateHealth?.poll().catch(() => {});
  });
  window.webContents.on('did-fail-load', (_event, _code, _description, _url, isMainFrame) => {
    if (!isMainFrame) return;
    void updateHealth?.fail('新版窗口加载失败，请查看日志与恢复材料。').catch(() => {});
  });
  if (!app.isPackaged && process.env.VITE_DEV_SERVER_URL)
    window.loadURL(process.env.VITE_DEV_SERVER_URL);
  else window.loadFile(path.join(__dirname, '../dist/index.html'));
  window.on('close', (event) => {
    if (allowClose) return;
    event.preventDefault();
    requestWindowClose();
  });
  window.on('closed', () => {
    agentService?.abortAll('窗口已关闭。');
    marketplace.reset();
    backupSelections.clear();
    for (const token of backups.prepared.keys()) void backups.discard(token).catch(() => {});
    window = null;
    allowClose = false;
  });
}
const locked = app.requestSingleInstanceLock();
if (!locked) app.quit();
app.on('second-instance', () => {
  window?.show();
  window?.focus();
});
app
  .whenReady()
  .then(async () => {
    updates = new UpdateCoordinator({
      currentVersion: app.getVersion(),
      stagingDirectory: path.join(app.getPath('userData'), 'updates', 'staging'),
      packaged: app.isPackaged,
      platform: process.platform,
      arch: process.arch,
      preflight: async () => {
        await resolveUpdateTarget(app.getPath('exe'));
      },
      fetch: fetchUpdate,
      githubCredential: () => localGitHubCredential(app.getPath('userData')),
    });
    try {
      updateJournal = await UpdateJournal.open(path.join(app.getPath('userData'), 'updates'));
      updateHealth = new UpdateHealth(updateJournal, {
        version: app.getVersion(),
        target: path.resolve(app.getPath('exe'), '../../..'),
        userDataDirectory: app.getPath('userData'),
        status: (status, message) => {
          if (status === 'validating') {
            updates.setInstallationState({ status, message });
            updates.setRecoverySummary(status, message);
          } else updates.finishHealthCheck(status, message, updaterAvailable);
        },
      });
      if (app.isPackaged) await updateHealth.discover();
      const previous = updateJournal.list()[0];
      if (previous && ['success', 'manual', 'failed'].includes(previous.outcome))
        updates.setRecoverySummary(previous.outcome, previous.message ?? '请查看上次更新记录。');
    } catch {
      updaterAvailable = false;
      updates.stop();
      updates.setInstallationState({
        status: 'manual',
        message: '更新记录无法读取，在线更新暂不可用；本地工作空间仍可使用。',
      });
    }
    store = new Store(path.join(app.getPath('userData'), 'data'), {
      workerFile: path.join(__dirname, 'knowledge-worker.cjs'),
      defaultSpace: process.env.CLEVER_WORKBENCH_DATA_DIR
        ? undefined
        : path.join(app.getPath('documents'), 'CleverWorkbench'),
    });
    store.snapshot();
    updateHealth?.databaseReady();
    backups = new Backups(store, () => vault);
    tools = new Tools(store, __dirname);
    secureHandler('tool-state', (id) => tools.get(id).snapshot());
    secureHandler('tool-command', (id, command) => {
      writable();
      if (closePending && command?.type !== 'settings')
        throw new Error('窗口正在关闭，请稍后重试。');
      return tools.get(id).command(command);
    });
    secureHandler('tool-path', async (kind) => {
      if (!['file', 'directory', 'output'].includes(kind)) throw new Error('路径选择类型无效。');
      const selected = await dialog.showOpenDialog(window!, {
        title: kind === 'output' ? '选择输出位置' : '选择工具输入',
        properties: kind === 'file' ? ['openFile'] : ['openDirectory', 'createDirectory'],
      });
      return selected.canceled ? null : (selected.filePaths[0] ?? null);
    });
    secureHandler('tool-save-path', async (rawOptions) => {
      if (!rawOptions || typeof rawOptions !== 'object') throw new Error('保存路径选项无效。');
      const { title, defaultName, extensions } = rawOptions as {
        title?: unknown;
        defaultName?: unknown;
        extensions?: unknown;
      };
      if (
        typeof defaultName !== 'string' ||
        !defaultName.trim() ||
        defaultName.length > 160 ||
        /[\\/:*?"<>|\x00-\x1f]/.test(defaultName) ||
        defaultName === '.' ||
        defaultName === '..'
      )
        throw new Error('默认文件名无效。');
      const dialogTitle =
        typeof title === 'string' && title.trim() && title.length <= 120
          ? title.trim()
          : '选择导出保存位置';
      let filters: Electron.FileFilter[] | undefined;
      if (extensions !== undefined) {
        if (
          !Array.isArray(extensions) ||
          extensions.length > 8 ||
          extensions.some((ext) => typeof ext !== 'string' || !/^[a-zA-Z0-9]{1,12}$/.test(ext))
        )
          throw new Error('导出文件扩展名无效。');
        if (extensions.length)
          filters = [
            { name: dialogTitle, extensions },
            { name: '所有文件', extensions: ['*'] },
          ];
      }
      const selected = await dialog.showSaveDialog(window!, {
        title: dialogTitle,
        defaultPath: defaultName.trim(),
        ...(filters ? { filters } : {}),
      });
      if (selected.canceled || !selected.filePath) return null;
      const targetDir = await fs.realpath(path.dirname(selected.filePath));
      for (const protectedRoot of [store.root, app.getPath('userData')]) {
        const resolvedRoot = await fs.realpath(protectedRoot).catch(() => null);
        if (!resolvedRoot) continue;
        const rel = path.relative(resolvedRoot, targetDir);
        if (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
          throw new Error('不能导出到工作台资料目录内，请选择其他位置。');
      }
      return selected.filePath;
    });
    secureHandler('tool-open-output', async (id) => {
      const output = tools.get(id).snapshot().output;
      if (!output) throw new Error('尚无已完成的输出。');
      const error = await shell.openPath(output);
      if (error) throw new Error(error);
    });
    updates.subscribe((state) => {
      window?.webContents.send('update-state', state);
      if (updateJournal && updaterAvailable)
        void updateJournal
          .observe(state)
          .then((changed) => {
            if (changed) window?.webContents.send('update-history-changed');
          })
          .catch(() => {
            disableUpdates();
          });
    });
    secureHandler('update-snapshot', () => updates.snapshot());
    secureHandler('update-check', () => {
      if (!updaterAvailable) return updates.snapshot();
      return updates.check(true);
    });
    secureHandler('update-download', () => {
      if (!updaterAvailable) throw Error('更新记录不可写，请检查更新目录。');
      return updates.download();
    });
    secureHandler('update-download-cancel', () => updates.cancelDownload());
    secureHandler('update-history', async () => {
      await updateJournal?.refreshCleanup();
      return updateJournal?.list() ?? [];
    });
    secureHandler('update-health-ready', () => updateHealth?.challenge ?? null);
    secureHandler('update-health-confirm', async (nonce) => {
      if (typeof nonce === 'string') await updateHealth?.confirm(nonce);
    });
    secureHandler('update-recovery-open', async (id, kind) => {
      if (typeof id !== 'string' || !['backup', 'logs', 'previous'].includes(kind))
        throw Error('恢复资料类型无效。');
      const filename = updateJournal?.recoveryPath(id, kind);
      if (!filename) throw Error('没有对应恢复资料。');
      await fs.access(filename);
      shell.showItemInFolder(filename);
    });
    installation = new UpdateInstallation({
      prepared: () => updates.preparedUpdate(),
      preflight: () => updates.preflight(),
      status: (state) =>
        updates.setInstallationState(
          state as Parameters<UpdateCoordinator['setInstallationState']>[0],
        ),
      eligible: () => {
        if (!updaterAvailable) throw Error('更新记录不可写，请检查更新目录。');
        if (!app.isPackaged || process.platform !== 'darwin' || process.arch !== 'arm64')
          throw Error('当前运行方式不支持自动安装更新。');
        if (restoring || rotatingProtection || closePending)
          throw Error('请等待资料保护或关闭操作完成后再更新。');
        if (tools.busy || marketplace.busy) throw Error('工具任务尚未完成，请等待完成后再更新。');
        if (agentService?.busy) throw Error('请先停止正在进行的 Agent 对话，再安装更新。');
        if (localImports?.busy || localImports?.pending)
          throw Error('请先完成或取消本地文件导入，再安装更新。');
        if (!backupProtection(store.db))
          throw Error('请先设置独立备份密码，以便更新前创建完整加密备份。');
      },
      flush: flushRenderer,
      freeze: (value) => {
        updateFrozen = value;
        if (value) {
          vault?.cancelMacUnlockRequest();
          agentService?.abortAll('正在准备安装更新。');
        }
      },
      idle: async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.all([
              Promise.all([...activeOperations]),
              backups.whenIdle(),
              exportFiles.whenIdle(),
            ]),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(Error('仍有资料操作未完成，请完成后重试。')), 30000);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      },
      backup: async () => {
        const filename = path.join(
          store.settings().backupDir,
          `Clever-Workbench-update-${randomUUID()}.cwb`,
        );
        await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
        await backups.create(filename);
        return filename;
      },
      launch: async (prepared, backup) => {
        await updateJournal?.flush();
        await launchUpdateHelper({
          beforeLaunch: async (directory, transaction) => {
            await updateJournal?.attach(directory, transaction);
          },
          historyId: updateJournal?.activeId,
          prepared,
          backup,
          executable: app.getPath('exe'),
          currentVersion: app.getVersion(),
          userDataDirectory: app.getPath('userData'),
          transactionsDirectory: path.join(app.getPath('userData'), 'updates', 'transactions'),
          helperSource: path.join(__dirname, 'macos-update-helper.sh'),
        });
      },
      quit: () => {
        vault.lock();
        allowClose = true;
        app.quit();
      },
    });
    secureHandler('update-install', async () => {
      await installation.install();
      return updates.snapshot();
    });
    if (updaterAvailable && !updateHealth?.pending) updates.start();
    setInterval(() => {
      void updateHealth
        ?.poll()
        .then((changed) => {
          if (changed) window?.webContents.send('update-history-changed');
        })
        .catch(() => {
          disableUpdates();
        });
    }, 1000).unref();
    secureHandler('guidance-availability', () => {
      // Native file dialogs live inside active IPC operations; they have no renderer DOM modal.
      const busy =
        updateFrozen ||
        restoring ||
        rotatingProtection ||
        closePending ||
        quitting ||
        backups.busy ||
        installation?.busy ||
        activeOperations.size > 0;
      return busy
        ? { available: false, reason: '请等待当前保存、文件选择、备份或安装操作完成。' }
        : { available: true };
    });
    guidanceDevice = await GuidanceDevice.open(path.join(app.getPath('userData'), 'guidance'));
    const guidanceCatalog = await readBundledGuidance(path.join(__dirname, 'guidance'));
    secureHandler('guidance-versions', () => ({
      currentVersion: app.getVersion(),
      releases: guidanceCatalog.releases,
    }));
    secureHandler('guidance-state', () => {
      writable();
      return guidanceDevice!.observe(app.getVersion());
    });
    secureHandler('guidance-acknowledge', (version) => {
      writable();
      if (version !== app.getVersion()) throw Error('只能确认当前正在运行版本的指引。');
      if (closePending || quitting) throw Error('应用正在关闭，尚未确认的指引将在下次启动时保留。');
      return guidanceDevice!.acknowledge(version);
    });
    secureHandler('data-generation', () => store.generation);
    secureHandler('system-appearance', systemAppearance);
    nativeTheme.on('updated', () => {
      applyWindowMaterial();
      window?.webContents.send('system-appearance', systemAppearance());
    });
    vault = new Vault(
      store,
      (status) => {
        if (!status.unlocked) void secretClipboard?.clearOwned();
        if (!status.unlocked) localImports?.onVaultLocked();
        if (!status.unlocked) marketplace?.sources.cancelPrivate();
        if (!status.unlocked) agentService?.onVaultLocked();
        window?.webContents.send('vault-status', status);
      },
      {
        available: () => safeStorage.isEncryptionAvailable(),
        encrypt: (value) => safeStorage.encryptString(value),
        decrypt: (value) => safeStorage.decryptString(value),
      },
      process.platform === 'darwin'
        ? macUnlockDevice(
            app.isPackaged
              ? path.join(process.resourcesPath, '..', 'Helpers', 'Clever Workbench Mac Unlock')
              : path.join(__dirname, 'cwb-mac-unlock'),
          )
        : undefined,
    );
    secretClipboard = new SecretClipboard(vault, clipboard);
    marketplace = new ToolMarketplace(
      {
        store,
        vault,
        flush: flushRenderer,
        resources: __dirname,
        window: () => window!,
        clipboard: secretClipboard,
        guard: (generation) => {
          writable(generation);
          if (closePending) throw Error('窗口正在关闭，请稍后重试。');
        },
        backupBusy: () => backups.busy,
        onToolUninstalled: (id) => agentService?.onExternalToolUninstalled(id),
      },
      secureHandler,
    );
    const guidanceDir = path.join(__dirname, 'guidance');
    agentService = new AgentService({
      raster: rasterBridge(secureHandler, store, () => window!),
      onProgress: (progress) =>
        window?.webContents.send('knowledge-progress', store.generation, progress),
      store,
      vault,
      registry: marketplace.registry,
      broker: marketplace.broker,
      ui: marketplace.ui,
      hostActions: marketplace.hostActions,
      flushRenderer,
      getGuidance: () => readBundledGuidance(guidanceDir).catch(() => null),
      sendFetch: (url, options) => net.fetch(url as string, options),
      onEvent: (event) => {
        if (window && !window.isDestroyed()) window.webContents.send('agent-event', event);
      },
      guardConfigWrite: () => {
        writable();
        if (closePending) throw new Error('窗口正在关闭，请稍后重试。');
        if (backups.busy) throw new Error('请等待备份或恢复完成后再修改 Agent 配置。');
      },
      resourcesDir: __dirname,
    });
    agentService.registerIpc(secureHandler);
    exportFiles = new ExportFiles(store, renderExportDocument);
    systemExports = new SystemExports(store, vault, exportFiles);
    const modelSettings = new AnalysisModelSettings(
      path.join(app.getPath('userData'), 'analysis-models.json'),
      safeStorage,
      (url, options) => net.fetch(url as string, options),
    );
    localImports = new LocalLedgerImports(
      store,
      vault,
      path.join(__dirname, 'ledger-import-worker.cjs'),
      path.join(app.getPath('userData'), 'local-models'),
      () => window?.webContents.send('local-ledger-import-changed'),
      modelSettings,
    );
    void localImports.runtime.detect();
    let configuringModel = false;
    const importWrite = () => {
      if (configuringModel) throw new Error('请等待当前模型配置操作完成。');
      writable();
      if (closePending) throw new Error('窗口正在关闭，请稍后重试。');
    };
    async function configureModel<T>(operation: (guard: () => void) => Promise<T>) {
      importWrite();
      if (localImports!.busy) throw new Error('已有文件分析或模型下载正在进行。');
      const generation = store.generation;
      configuringModel = true;
      try {
        return await operation(() => writable(generation));
      } finally {
        configuringModel = false;
      }
    }
    secureHandler('analysis-model-settings', () => modelSettings.state());
    secureHandler('analysis-model-install', () =>
      configureModel(async (guard) => {
        try {
          const filename = await prepareOllamaInstaller(
            (url, options) => net.fetch(url as string, options),
            app.getPath('temp'),
            guard,
            (progress) => localImports!.runtime.installerProgress(progress),
          );
          const error = await shell.openPath(filename);
          if (error) throw new Error('无法打开已校验的官方安装包。');
        } finally {
          localImports!.runtime.installerProgress(undefined);
        }
      }),
    );
    secureHandler('analysis-model-detect', () => localImports!.runtime.detect());
    secureHandler('analysis-model-select', (model) =>
      configureModel(async (guard) => {
        if (!validLocalModel(model)) throw new Error('本机模型标签无效。');
        const runtime = localImports!.runtime;
        await runtime.start('analysis');
        const installed = runtime.snapshot().models.find((m) => m.name === model);
        if (!installed?.digest) throw new Error('请先下载本机模型。');
        await verifyAnalysisModel(runtime, model, AbortSignal.timeout(180000));
        guard();
        return modelSettings.select(model, installed.digest);
      }),
    );
    secureHandler('analysis-service-test', (draft, stage) =>
      configureModel((guard) => modelSettings.test(draft, stage, guard)),
    );
    secureHandler('analysis-service-save', (draft) =>
      configureModel(async () => modelSettings.save(draft)),
    );
    secureHandler('analysis-service-remove', () =>
      configureModel(async () => modelSettings.remove()),
    );
    secureHandler('analysis-remote-file', (permission) => {
      importWrite();
      return localImports!.analyzeRemote(permission);
    });
    secureHandler('local-ledger-state', () => localImports!.snapshot());
    secureHandler('local-ledger-sources', (id, ids) => localImports!.sources(id, ids));
    secureHandler('local-ollama-start', async () => {
      importWrite();
      if (localImports!.busy) throw new Error('请等待当前本地模型任务完成或取消。');
      const generation = store.generation;
      await localImports!.runtime.start();
      writable(generation);
      return localImports!.snapshot();
    });
    secureHandler('local-ollama-download', (model) => {
      importWrite();
      if (localImports!.busy) throw new Error('请先等待当前任务完成或取消。');
      localImports!.runtime.download(model);
      return localImports!.snapshot();
    });
    secureHandler('local-ollama-cancel', () => {
      importWrite();
      localImports!.runtime.cancelDownload();
      return localImports!.snapshot();
    });
    secureHandler('local-ledger-choose', async (input) => {
      importWrite();
      const generation = store.generation;
      const result = await dialog.showOpenDialog(window!, {
        title: '选择要分析的台账资料',
        properties: ['openFile'],
        filters: [{ name: 'Excel、Word 或 CSV', extensions: ['xlsx', 'docx', 'csv'] }],
      });
      writable(generation);
      return result.canceled ? null : localImports!.choose(result.filePaths[0], input);
    });
    secureHandler('local-ledger-analyze', (input) => {
      importWrite();
      return localImports!.analyze(input);
    });
    secureHandler('local-ledger-cancel', (id) => {
      importWrite();
      return localImports!.cancel(id);
    });
    secureHandler('local-ledger-discard', (id) => {
      importWrite();
      localImports!.discard(id);
    });
    secureHandler('local-ledger-commit', (input) => {
      importWrite();
      return localImports!.commit(input);
    });
    powerMonitor.on('lock-screen', () => vault.lock());
    powerMonitor.on('suspend', () => vault.lock());
    setInterval(() => vault.checkIdle(), 10_000).unref();
    applyTheme();
    const startKnowledge = registerKnowledge(
      secureHandler,
      store,
      agentService,
      () => window!,
      writable,
      (purged) => {
        if (purged) agentService?.onDocumentPurged(purged);
        else agentService?.onWorkspaceMutated();
        window?.webContents.send('knowledge-changed', store.generation);
      },
    );
    secureHandler('knowledge-ledger', (id, systemId) => {
      importWrite();
      localImports!.chooseKnowledge(id, systemId);
    });
    protocol.handle(previewScheme, (request) => previewFrame(request, __dirname));
    protocol.handle('workbench-asset', (request) => {
      const url = new URL(request.url),
        filename = url.pathname.slice(1);
      if (
        url.hostname === 'pdfdata' &&
        /^(?:cmaps|standard_fonts|wasm|iccs)\/[a-zA-Z0-9_.-]+\.(?:bcmap|pfb|ttf|wasm|icc)$/.test(
          filename,
        )
      ) {
        return net
          .fetch(pathToFileURL(path.join(__dirname, 'pdf-assets', filename)).href)
          .then(
            (result) =>
              new Response(result.body, {
                status: result.status,
                headers: {
                  'Access-Control-Allow-Origin': '*',
                  'Content-Type': 'application/octet-stream',
                  'X-Content-Type-Options': 'nosniff',
                },
              }),
          );
      }
      if (url.hostname === 'knowledge' || url.hostname === 'preview')
        return knowledgeResource(store, url);
      if (url.hostname !== 'image' || !assetName.test(filename))
        return new Response('Not found', { status: 404 });
      return net.fetch(pathToFileURL(path.join(store.directory, 'assets', filename)).href);
    });
    secureHandler('vault-activity', (occurredAt) => vault.touch(occurredAt));
    secureHandler('secret-copy', (id, kind) => {
      writable();
      return secretClipboard.copy(id, kind);
    });
    secureHandler('ledger-copy-preview', (selection) => {
      writable();
      const { text: _text, ...preview } = collectLedgerCopy(store.snapshot(), selection);
      return preview;
    });
    secureHandler('ledger-copy', (request) => {
      const generation = store.generation;
      writable(generation);
      return secretClipboard.copyPrepared(() => {
        writable(generation);
        return prepareLedgerCopy(store.snapshot(), request, (id) => vault.read(id, 'password'));
      });
    });
    secureHandler('account-copy-text', (id) => {
      writable();
      return secretClipboard.copyAccount(id);
    });
    secureHandler('account-copy-secrets', (id, target, kinds) => {
      writable();
      return vault.copyAccount(id, target, kinds);
    });
    secureHandler('resource-copy-secrets', (id, target) => {
      writable();
      return vault.copyResource(id, target);
    });
    secureHandler('vault-status', () => vault.status());
    secureHandler('vault-mac-unlock-available', () => vault.canUseMacUnlock());
    secureHandler('vault-mac-unlock-enable', (password, unlockAfter) =>
      changeProtection(() => vault.enableMacUnlock(password, unlockAfter)),
    );
    secureHandler('vault-mac-unlock-disable', () => {
      writable();
      vault.disableMacUnlock();
    });
    secureHandler('vault-unlock-with-mac', () => {
      const generation = store.generation;
      writable(generation);
      return vault.unlockWithMac(() => writable(generation));
    });
    secureHandler('vault-initialize', (password) =>
      changeProtection(async () => {
        await vault.initialize(password);
        await secretClipboard.clearOwned();
      }),
    );
    secureHandler('vault-unlock', async (password) => {
      writable();
      await vault.unlock(password);
    });
    secureHandler('vault-system-unlock', () => {
      writable();
      vault.unlockSystem();
    });
    secureHandler('backup-configure', (password) =>
      changeProtection(() => vault.configureBackup(password)),
    );
    secureHandler('vault-lock', () => vault.lock());
    secureHandler('vault-disable', (password) =>
      changeProtection(() => vault.disableMaster(password)),
    );
    secureHandler('vault-rotate', (currentPassword, nextPassword) =>
      changeProtection(() => vault.rotate(currentPassword, nextPassword)),
    );
    secureHandler('secret-read', (accountId, kind) => {
      writable();
      return vault.read(accountId, kind);
    });
    secureHandler('secret-save', (accountId, kind, value) => {
      writable();
      vault.save(accountId, kind, value);
      return store.snapshot();
    });
    secureHandler('secret-remove', (accountId, kind) => {
      writable();
      vault.remove(accountId, kind);
      return store.snapshot();
    });
    secureHandler('snapshot', () => store.snapshot());
    secureHandler('system-export-check', async (options) => {
      const generation = store.generation;
      writable(generation);
      await flushRenderer();
      writable(generation);
      return systemExports.preflight(options);
    });
    secureHandler('system-export', (options) => {
      writable();
      systemExports.validate(options);
      return saveExport(
        '导出系统资料',
        () => {
          const name = exportBasename(store.ledger.system(options.systemId).name);
          return `${name}-系统资料.${systemExports.fileExtension(options)}`;
        },
        (target) => systemExports.write(options, target),
      );
    });
    secureHandler('ledger-capture', (input) => {
      writable();
      const result = vault.capture(input);
      agentService?.onWorkspaceMutated();
      return result;
    });
    secureHandler('ledger-batch', (input) => {
      writable();
      const result = vault.captureBatch(input);
      agentService?.onWorkspaceMutated();
      return result;
    });
    secureHandler('access-copy-secrets', (id, target) => {
      writable();
      return vault.copyAccess(id, target);
    });
    secureHandler('document', (id) => store.document(id));
    secureHandler('document-export', (id, format) =>
      saveExport(
        '导出文档',
        () => exportFiles.documentFilename(id, format),
        (target, check) => exportFiles.writeDocument(id, format, target, check),
      ),
    );
    secureHandler('search-documents', (query) => store.searchDocuments(query));
    secureHandler('task', (id) => store.task(id));
    secureHandler('global-search', (query) => store.globalSearch(query));
    secureHandler('search', (query) => store.search(query));
    secureHandler('mutate', (command) => {
      writable();
      const changesLockTime =
        command?.type === 'settings' && command.vaultIdleMinutes !== undefined;
      // Expire under the old policy before extending it, and enforce a shorter one immediately.
      if (changesLockTime) vault.checkIdle();
      if (['document.delete', 'document.restore', 'document.purge'].includes(command?.type))
        throw Error('请从知识库使用系统废纸篓。');
      if (
        command?.type === 'document.edit' &&
        (!command.contentHash || !Number.isFinite(command.fileMtime))
      )
        throw Error('缺少文档版本，请重新打开笔记。');
      const result = store.mutate(command);
      if (changesLockTime) vault.checkIdle();
      applyTheme();
      if (command.type === 'settings')
        window?.webContents.send('settings-changed', result.snapshot.settings);
      else if (command.type === 'document.purge') agentService?.onDocumentPurged(command.id);
      else agentService?.onWorkspaceMutated(command.type.startsWith('document.'));
      return result;
    });
    secureHandler('draft', (draft) => {
      writable();
      store.saveDraft(draft);
    });
    secureHandler('import-image', (bytes, name, id) => {
      writable();
      return importLocalImage(bytes, name, id);
    });
    secureHandler('choose-images', async (id) => {
      writable();
      const generation = store.generation;
      const selection = await dialog.showOpenDialog(window!, {
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
      });
      const assets = [],
        errors = [];
      for (const file of selection.filePaths) {
        try {
          const stat = await fs.stat(file);
          if (stat.size > 20 * 1024 * 1024) throw new Error('超过 20 MB');
          const bytes = await fs.readFile(file);
          writable(generation);
          assets.push(importLocalImage(bytes, path.basename(file), id));
        } catch (e) {
          errors.push(`${path.basename(file)}：${e instanceof Error ? e.message : String(e)}`);
        }
      }
      return { assets, errors };
    });
    secureHandler('backup', async () => {
      const generation = store.generation;
      await flushRenderer();
      const selection = await dialog.showSaveDialog(window!, {
        defaultPath: `Clever-Workbench-${new Date().toISOString().slice(0, 10)}.cwb`,
        filters: [{ name: 'Clever Workbench 备份', extensions: ['cwb'] }],
      });
      if (selection.canceled || !selection.filePath) return null;
      writable(generation);
      await backups.create(selection.filePath);
      return selection.filePath;
    });
    secureHandler('choose-backup', async () => {
      writable();
      if (backups.busy) throw new Error('请等待正在进行的备份操作。');
      const selection = await dialog.showOpenDialog(window!, {
        properties: ['openFile'],
        filters: [{ name: 'Clever Workbench 加密备份', extensions: ['cwb'] }],
      });
      if (selection.canceled || !selection.filePaths[0]) return null;
      await checkEncryptedArchive(selection.filePaths[0]);
      backupSelections.clear();
      const token = randomUUID();
      backupSelections.set(token, {
        filename: selection.filePaths[0],
        expires: Date.now() + 10 * 60_000,
      });
      return { token, name: path.basename(selection.filePaths[0]) };
    });
    secureHandler('inspect-backup', async (token, password) => {
      const selected = backupSelections.get(text(token, 100));
      if (!selected || Date.now() > selected.expires) {
        backupSelections.delete(token);
        throw new Error('文件选择已过期，请重新选择备份。');
      }
      const result = await backups.inspect(selected.filename, password);
      backupSelections.delete(token);
      return result;
    });
    secureHandler('discard-backup', async (token) => {
      backupSelections.delete(text(token, 100));
      await backups.discard(token);
    });
    secureHandler('restore-backup', async (token) => {
      if (tools.busy || marketplace.busy)
        throw new Error('请先等待工具任务完成，再恢复工作台备份。');
      if (localImports?.busy || localImports?.pending)
        throw new Error('请先完成或取消本地文件导入，再恢复工作台备份。');
      if (agentService?.busy)
        throw new Error('请先停止正在进行的 Agent 对话，再恢复工作台备份。');
      text(token);
      await flushRenderer();
      writable();
      if (tools.busy || marketplace.busy)
        throw new Error('请先等待工具任务完成，再恢复工作台备份。');
      if (agentService?.busy) throw new Error('请先停止正在进行的 Agent 对话，再恢复工作台备份。');
      restoring = true;
      const previousLibrary = store.knowledge;
      try {
        agentService?.abortAll('正在恢复工作台备份。');
        await agentService?.index.whenIdle();
        const result = await backups.restore(token);
        marketplace.reset();
        agentService?.resetForGeneration();
        localImports?.clear();
        await tools.dispose();
        window?.webContents.send('data-restored', store.generation);
        return result;
      } finally {
        restoring = false;
        // A failed CURRENT switch also reopens the old database with a fresh library.
        if (store.knowledge !== previousLibrary) startKnowledge();
        applyTheme();
        window?.webContents.send('settings-changed', store.settings());
        window?.webContents.send('vault-status', vault.status());
      }
    });
    secureHandler('retry-backup', async () => {
      const generation = store.generation;
      await flushRenderer();
      writable(generation);
      await backups.automatic(true);
      window?.webContents.send('settings-changed', store.settings());
      return store.snapshot();
    });
    secureHandler('backup-directory', async () => {
      const generation = store.generation;
      writable(generation);
      const result = await dialog.showOpenDialog(window!, {
        properties: ['openDirectory', 'createDirectory'],
      });
      if (result.canceled) return null;
      const directory = result.filePaths[0];
      await fs.access(directory, 2);
      writable(generation);
      if (backups.busy) throw new Error('备份正在进行，请完成后再更改目录。');
      store.db.exec('BEGIN IMMEDIATE');
      try {
        store.set('backupDir', directory);
        store.set('lastBackupAt', null);
        store.set('lastBackupRevision', -1);
        store.set('lastBackupError', null);
        store.markChanged();
        store.db.exec('COMMIT');
      } catch (cause) {
        store.db.exec('ROLLBACK');
        throw cause;
      }
      window?.webContents.send('settings-changed', store.settings());
      return store.snapshot();
    });
    secureHandler('copy-text', (value) => secretClipboard.copyText(text(value, 200_000)));
    secureHandler('open-external', async (value) => {
      const url = new URL(text(value, 8192));
      if (!['http:', 'https:'].includes(url.protocol))
        throw new Error('仅支持 HTTP 或 HTTPS 链接。');
      await shell.openExternal(url.href);
    });
    ipcMain.on('flushed', (event, token, error) => {
      if (event.sender !== window?.webContents) return;
      const pending = pendingFlush.get(token);
      if (pending) {
        pendingFlush.delete(token);
        if (error) pending.reject(new Error(String(error)));
        else pending.resolve();
      }
    });
    const send = (command: string) => {
      if (!installation.busy && !updateFrozen) window?.webContents.send('native-command', command);
    };
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        ...(process.platform === 'darwin'
          ? [
              {
                label: app.name,
                submenu: [
                  { role: 'about' as const },
                  { type: 'separator' as const },
                  { role: 'hide' as const },
                  { role: 'hideOthers' as const },
                  { type: 'separator' as const },
                  { role: 'quit' as const },
                ],
              },
            ]
          : []),
        {
          label: '文件',
          submenu: [
            { label: '新增任务', accelerator: 'CmdOrCtrl+N', click: () => send('new') },
            { label: '搜索任务', accelerator: 'CmdOrCtrl+K', click: () => send('search') },
            { label: '切换工作台 Agent', accelerator: 'CmdOrCtrl+Shift+A', click: () => send('agent') },
            { type: 'separator' },
            { role: 'close' },
          ],
        },
        {
          label: '编辑',
          submenu: [
            { role: 'undo' },
            { role: 'redo' },
            { type: 'separator' },
            { role: 'cut' },
            { role: 'copy' },
            { role: 'paste' },
            { role: 'selectAll' },
          ],
        },
        {
          label: '视图',
          submenu: [
            { role: 'resetZoom' },
            { role: 'zoomIn' },
            { role: 'zoomOut' },
            { role: 'togglefullscreen' },
            ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' as const }]),
          ],
        },
        { label: '窗口', submenu: [{ role: 'minimize' }, { role: 'zoom' }] },
      ]),
    );
    createWindow();
    void checkAutomaticBackup(false);
    setInterval(() => {
      void checkAutomaticBackup(true);
    }, 60000).unref();
    app.on('activate', () => {
      if (!window) createWindow();
    });
  })
  .catch(async (error) => {
    await updateHealth
      ?.fail('新版资料库或启动初始化失败，请查看恢复材料；未自动恢复旧数据。')
      .catch(() => {});
    dialog.showErrorBox('Clever Workbench 无法打开', error.message);
    app.quit();
  });
app.on('before-quit', () => {
  quitting = true;
  // If macOS AppKit ever drops windowShouldClose during terminate, run the same guarded close.
  if (window && !window.isDestroyed() && !allowClose && !closePending) {
    setTimeout(() => {
      if (quitting && window && !window.isDestroyed() && !allowClose && !closePending)
        requestWindowClose();
    }, 200).unref();
  }
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('will-quit', () => {
  cleanupOnExit();
});
