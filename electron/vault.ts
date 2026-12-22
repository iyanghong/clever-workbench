import { ledgerFields } from './ledger-details';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { atomicWrite, type Store } from './store';
import {
  maxMacUnlockEnvelope,
  readMacUnlockEnvelope,
  macUnlockFallback,
  macUnlockFile,
  savedMacUnlockMode,
  type MacUnlockDevice,
} from './mac-unlock';
import type { LedgerCapture } from '../src/ledger-types';
import type { LedgerBatch } from '../src/ledger-workspace-types';
import { WorkspaceLedger } from './ledger-workspace';
import { defaultVaultIdleMinutes } from '../src/vault-types';
import {
  saveLedgerImport,
  validateLedgerImport,
  type PreparedLedgerImport,
} from './ledger-import-save';
import type {
  SecretKind,
  VaultStatus,
  AccountCopyTarget,
  ResourceCopyTarget,
  AccessCopyTarget,
} from '../src/vault-types';
import {
  derive,
  keyAad,
  newProtection,
  seal,
  unseal,
  validateConfig,
  validateSealed,
  type VaultConfig,
} from './vault-crypto';
import {
  backupProtection,
  newBackupProtection,
  portableProtection,
  recoverBackupKey,
  validateBackupConfig,
  type BackupConfig,
} from './backup-crypto';
import {
  protectSystemKey,
  recoverSystemKey,
  validateSystemProtection,
  type SystemKeyStore,
  type SystemProtection,
} from './system-protection';

export type RestoreProtection = {
  apply: (
    db: DatabaseSync,
    sourceKey: Buffer,
    backup: BackupConfig,
  ) => { key: Buffer; backup: BackupConfig };
  dispose: () => void;
};

function passwordDataKey(
  config: VaultConfig,
  wrapping: Buffer,
  error = '主密码错误或保护材料损坏。',
) {
  try {
    const key = unseal(config.key, wrapping, keyAad(config), 32);
    if (key.length === 32) return key;
    key.fill(0);
  } catch {
    // Neither an invalid password nor an invalid device enrollment grants a session.
  }
  throw new Error(error);
}

export function initializeVault(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS secrets(
    accountId TEXT NOT NULL REFERENCES accounts(id), kind TEXT NOT NULL CHECK(kind IN ('password','token','privateKey')),
    value TEXT NOT NULL, updatedAt INTEGER NOT NULL, PRIMARY KEY(accountId,kind)
  );`);
}
type AuxSecretTable = {
  table: string;
  idCol: string;
  aadPrefix: string;
  errorLabel: string;
};
const auxSecretTables: AuxSecretTable[] = [
  { table: 'tool_source_secrets', idCol: 'sourceId', aadPrefix: 'tool-source:', errorLabel: '工具源凭据' },
  {
    table: 'model_provider_secrets',
    idCol: 'providerId',
    aadPrefix: 'model-provider:',
    errorLabel: '模型服务凭据',
  },
  { table: 'agent_secrets', idCol: 'scope', aadPrefix: 'agent-secret:', errorLabel: 'Agent 凭据' },
];
const sourceAad = (id: string) => 'tool-source:' + id;
const providerAad = (id: string) => 'model-provider:' + id;
const agentSecretAad = (scope: string) => 'agent-secret:' + scope;
const tokenLimit = 8192;
function auxSecretRows(db: DatabaseSync, spec: AuxSecretTable) {
  // Older portable backups are authenticated before their schema migration.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(spec.table))
    return [];
  return db
    .prepare(`SELECT ${spec.idCol} AS id, value, updatedAt FROM ${spec.table}`)
    .all() as Array<{ id: string; value: string; updatedAt: number }>;
}
function hasSecrets(db: DatabaseSync) {
  return (
    !!db.prepare('SELECT 1 FROM secrets LIMIT 1').get() ||
    auxSecretTables.some((spec) => auxSecretRows(db, spec).length > 0)
  );
}
export function validateVault(db: DatabaseSync) {
  const row = db.prepare("SELECT value FROM preferences WHERE key='vaultConfig'").get();
  const system = db.prepare("SELECT value FROM preferences WHERE key='systemProtection'").get();
  if (row) validateBackupConfig(JSON.parse(String(row.value)));
  if (system) validateSystemProtection(JSON.parse(String(system.value)));
  if (row && system) throw new Error('凭据保护方式冲突。');
  const secrets = db.prepare('SELECT * FROM secrets').all();
  let auxCount = 0;
  for (const spec of auxSecretTables) {
    const rows = auxSecretRows(db, spec);
    auxCount += rows.length;
    for (const item of rows) {
      if (
        typeof item.id !== 'string' ||
        !Number.isSafeInteger(item.updatedAt) ||
        typeof item.value !== 'string' ||
        item.value.length > 16384
      )
        throw Error(`${spec.errorLabel}格式无效。`);
      validateSealed(JSON.parse(item.value), tokenLimit);
    }
  }
  if ((secrets.length || auxCount) && !row && !system) throw new Error('秘密缺少保护材料。');
  for (const item of secrets) {
    if (
      !['password', 'token', 'privateKey'].includes(String(item.kind)) ||
      typeof item.value !== 'string' ||
      item.value.length > 1_000_000 ||
      !Number.isSafeInteger(item.updatedAt)
    )
      throw new Error('秘密记录格式无效。');
    validateSealed(JSON.parse(item.value), 256_000);
  }
}
const secretAad = (accountId: string, kind: SecretKind) =>
  `clever-workbench/secret/1/${accountId}/${kind}`;
function reencryptSecrets(db: DatabaseSync, sourceKey: Buffer, targetKey: Buffer) {
  for (const spec of auxSecretTables) {
    for (const row of auxSecretRows(db, spec)) {
      const aad = spec.aadPrefix + String(row.id),
        bytes = unseal(JSON.parse(String(row.value)), sourceKey, aad, tokenLimit);
      try {
        db.prepare(`UPDATE ${spec.table} SET value=? WHERE ${spec.idCol}=?`).run(
          JSON.stringify(seal(bytes, targetKey, aad)),
          row.id,
        );
      } finally {
        bytes.fill(0);
      }
    }
  }
  for (const row of db.prepare('SELECT accountId,kind,value FROM secrets').all()) {
    const aad = secretAad(String(row.accountId), row.kind as SecretKind);
    const plain = unseal(JSON.parse(String(row.value)), sourceKey, aad, 256_000);
    try {
      db.prepare('UPDATE secrets SET value=? WHERE accountId=? AND kind=?').run(
        JSON.stringify(seal(plain, targetKey, aad)),
        row.accountId,
        row.kind,
      );
    } finally {
      plain.fill(0);
    }
  }
}
export async function verifyVaultIntegrity(
  db: DatabaseSync,
  password: unknown,
  expected: BackupConfig,
) {
  validateVault(db);
  const row = db.prepare("SELECT value FROM preferences WHERE key='vaultConfig'").get();
  if (row && !isDeepStrictEqual(JSON.parse(String(row.value)), expected))
    throw new Error('备份内外的秘密保护材料不一致。');
  const backup = db.prepare("SELECT value FROM preferences WHERE key='backupConfig'").get();
  if (backup && !isDeepStrictEqual(JSON.parse(String(backup.value)), expected))
    throw new Error('备份内外的恢复保护材料不一致。');
  let key: Buffer | undefined;
  try {
    key = await recoverBackupKey(expected, password);
    if (key.length !== 32) throw new Error();
    for (const secret of db.prepare('SELECT accountId,kind,value FROM secrets').iterate()) {
      const bytes = unseal(
        JSON.parse(String(secret.value)),
        key,
        secretAad(String(secret.accountId), secret.kind as SecretKind),
        256_000,
      );
      bytes.fill(0);
    }
    for (const spec of auxSecretTables) {
      for (const item of auxSecretRows(db, spec)) {
        const bytes = unseal(
          JSON.parse(String(item.value)),
          key,
          spec.aadPrefix + String(item.id),
          tokenLimit,
        );
        try {
          if (!bytes.length || bytes.some((value) => value < 33 || value > 126)) throw Error();
        } finally {
          bytes.fill(0);
        }
      }
    }
    return Buffer.from(key);
  } catch {
    throw new Error('备份中的秘密保护材料或密文校验失败，当前资料未修改。');
  } finally {
    key?.fill(0);
  }
}
export class Vault {
  private key: Buffer | null = null;
  private dataGeneration: string | null = null;
  private protectionId: string | null = null;
  private generation = 0;
  private busy = false;
  private macUnlockRequest?: AbortController;
  private initialized = false;
  private lastActivity = Date.now();
  constructor(
    private store: Store,
    private onStatus: (status: VaultStatus) => void = () => {},
    private system?: SystemKeyStore,
    private macUnlock?: MacUnlockDevice,
  ) {
    this.initialized = store.get('vaultConfig', null) !== null;
    if (!store.get('localProtectionVersion', null)) {
      const legacy = store.get<VaultConfig | null>('vaultConfig', null);
      if (legacy || system) {
        store.db.exec('BEGIN IMMEDIATE');
        try {
          if (legacy) store.set('backupConfig', legacy);
          store.set('localProtectionVersion', 2);
          store.markChanged();
          store.db.exec('COMMIT');
        } catch (cause) {
          store.db.exec('ROLLBACK');
          throw cause;
        }
      }
    }
  }
  status(): VaultStatus {
    this.checkIdle();
    const config = this.store.get<VaultConfig | null>('vaultConfig', null);
    this.initialized = config !== null;
    return {
      initialized: this.initialized,
      unlocked: this.key !== null,
      mode: this.mode(),
      backupConfigured: backupProtection(this.store.db) !== null,
      macUnlockMode:
        this.macUnlock && config && /^[a-f0-9-]{36}$/.test(config.id)
          ? savedMacUnlockMode(this.store.directory, config.id)
          : 'off',
    };
  }
  private mode(): NonNullable<VaultStatus['mode']> {
    if (this.store.get('vaultConfig', null)) return 'password';
    return this.system || this.store.get('systemProtection', null) ? 'system' : 'unconfigured';
  }
  private currentProtectionId() {
    return (
      this.store.get<VaultConfig | null>('vaultConfig', null)?.id ??
      this.store.get<SystemProtection | null>('systemProtection', null)?.id ??
      null
    );
  }
  config(): VaultConfig {
    const config = this.store.get<unknown>('vaultConfig', null);
    validateConfig(config);
    return config;
  }
  cancelMacUnlockRequest() {
    this.macUnlockRequest?.abort();
  }
  lock() {
    this.cancelMacUnlockRequest();
    this.generation++;
    this.key?.fill(0);
    this.key = null;
    this.dataGeneration = null;
    this.protectionId = null;
    if (this.store.db.isOpen) this.onStatus(this.status());
  }
  checkIdle() {
    if (!this.key) return;
    const minutes = this.initialized ? this.store.vaultIdleMinutes() : defaultVaultIdleMinutes;
    if (
      Date.now() - this.lastActivity >= minutes * 60_000 ||
      this.dataGeneration !== this.store.generation ||
      this.protectionId !== this.currentProtectionId()
    )
      this.lock();
  }
  touch(occurredAt: unknown = Date.now()) {
    if (typeof occurredAt !== 'number' || !Number.isSafeInteger(occurredAt) || occurredAt < 0)
      throw new Error('活动时间无效。');
    this.checkIdle();
    if (this.key) this.lastActivity = Math.max(this.lastActivity, Math.min(occurredAt, Date.now()));
  }
  private requireKey() {
    this.checkIdle();
    if (!this.key && this.mode() === 'system') this.unlockSystem();
    if (!this.key) throw new Error('请先解锁秘密。');
    this.lastActivity = Date.now();
    return this.key;
  }
  unlockSystem() {
    if (this.mode() !== 'system') throw new Error('当前凭据需要使用主密码解锁。');
    this.checkIdle();
    if (this.key) {
      this.lastActivity = Date.now();
      return;
    }
    const current = this.store.get<SystemProtection | null>('systemProtection', null);
    if (!current && hasSecrets(this.store.db))
      throw new Error('秘密缺少保护材料，请从完整备份恢复。');
    let key: Buffer | undefined;
    try {
      key = current ? recoverSystemKey(current, this.system) : randomBytes(32);
      const config = current ?? protectSystemKey(key, this.system);
      if (!current) {
        this.store.db.exec('BEGIN IMMEDIATE');
        try {
          this.store.set('systemProtection', config);
          this.store.set('localProtectionVersion', 2);
          this.store.markChanged();
          this.store.db.exec('COMMIT');
        } catch (cause) {
          this.store.db.exec('ROLLBACK');
          throw cause;
        }
      }
      this.generation++;
      this.key = Buffer.from(key);
      this.dataGeneration = this.store.generation;
      this.protectionId = config.id;
      this.lastActivity = Date.now();
      this.onStatus(this.status());
    } finally {
      key?.fill(0);
    }
  }
  async configureBackup(password: unknown) {
    const key = Buffer.from(this.requireKey());
    try {
      await this.exclusive(async (assertCurrent) => {
        const protection = await newBackupProtection(password, key);
        assertCurrent();
        this.store.db.exec('BEGIN IMMEDIATE');
        try {
          this.store.set('backupConfig', protection);
          this.store.markChanged();
          this.store.db.exec('COMMIT');
        } catch (cause) {
          this.store.db.exec('ROLLBACK');
          throw cause;
        }
        this.onStatus(this.status());
      });
    } finally {
      key.fill(0);
    }
  }
  recoveryProtection(backup: BackupConfig) {
    return portableProtection(backup, this.requireKey());
  }
  prepareRestore(): RestoreProtection {
    const current = this.mode() === 'password' ? this.config() : null;
    const targetKey = current ? Buffer.from(this.requireKey()) : null;
    const generation = this.store.generation;
    return {
      apply: (db, sourceKey, backup) => {
        if (this.store.generation !== generation) throw new Error('资料已切换，请重新预检备份。');
        const set = (name: string, value: unknown) =>
          db
            .prepare(
              'INSERT INTO preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
            )
            .run(name, JSON.stringify(value));
        let restoredBackup = backup;
        if (current && targetKey) {
          reencryptSecrets(db, sourceKey, targetKey);
          set('vaultConfig', current);
          db.prepare("DELETE FROM preferences WHERE key='systemProtection'").run();
          restoredBackup = portableProtection(backup, targetKey);
          set('backupConfig', restoredBackup);
        } else {
          set('systemProtection', protectSystemKey(sourceKey, this.system));
          db.prepare("DELETE FROM preferences WHERE key='vaultConfig'").run();
          set('backupConfig', backup);
        }
        set('localProtectionVersion', 2);
        return { key: Buffer.from(targetKey ?? sourceKey), backup: restoredBackup };
      },
      dispose: () => targetKey?.fill(0),
    };
  }
  authorizeSecretOperation() {
    this.requireKey();
    const generation = this.generation;
    return () => {
      this.checkIdle();
      if (!this.key || generation !== this.generation)
        throw new Error('秘密操作已取消，请重新解锁。');
    };
  }
  private account(accountId: unknown, kind: unknown): asserts kind is SecretKind {
    if (
      typeof accountId !== 'string' ||
      accountId.length > 100 ||
      !['password', 'token', 'privateKey'].includes(String(kind))
    )
      throw new Error('秘密目标无效。');
    this.store.ledger.account(accountId);
  }
  protectionGuard() {
    this.checkIdle();
    const generation = this.generation;
    const dataGeneration = this.store.generation;
    const protectionId = this.currentProtectionId();
    return () => {
      if (
        generation !== this.generation ||
        dataGeneration !== this.store.generation ||
        protectionId !== this.currentProtectionId()
      )
        throw new Error('操作已取消，请重新解锁。');
    };
  }
  private async exclusive(operation: (assertCurrent: () => void) => Promise<void>) {
    if (this.busy) throw new Error('正在处理凭据保护，请稍后再试。');
    const assertCurrent = this.protectionGuard();
    this.busy = true;
    try {
      await operation(assertCurrent);
    } finally {
      this.busy = false;
    }
  }
  async initialize(password: unknown) {
    if (this.status().initialized) throw new Error('主密码已设置，请解锁。');
    const previous = this.store.get('systemProtection', null)
      ? Buffer.from(this.requireKey())
      : null;
    if (!previous && hasSecrets(this.store.db))
      throw new Error('秘密缺少保护材料，请从完整备份恢复。');
    try {
      await this.exclusive(async (assertCurrent) => {
        const backup = backupProtection(this.store.db);
        const key = randomBytes(32);
        try {
          const config = await newProtection(password, key);
          assertCurrent();
          this.store.db.exec('BEGIN IMMEDIATE');
          try {
            if (previous) reencryptSecrets(this.store.db, previous, key);
            this.store.set('vaultConfig', config);
            if (backup) this.store.set('backupConfig', portableProtection(backup, key));
            else if (!this.store.get('localProtectionVersion', null))
              this.store.set('backupConfig', config);
            this.store.set('localProtectionVersion', 2);
            this.store.db.prepare("DELETE FROM preferences WHERE key='systemProtection'").run();
            this.store.markChanged();
            this.store.db.exec('COMMIT');
          } catch (cause) {
            this.store.db.exec('ROLLBACK');
            throw cause;
          }
          this.generation++;
          this.key?.fill(0);
          this.key = Buffer.from(key);
          this.dataGeneration = this.store.generation;
          this.protectionId = config.id;
          this.lastActivity = Date.now();
          this.onStatus(this.status());
        } finally {
          key.fill(0);
        }
      });
    } finally {
      previous?.fill(0);
    }
  }
  async disableMaster(password: unknown) {
    await this.exclusive(async (assertCurrent) => {
      const current = this.config(),
        wrapping = await derive(password, current.kdf);
      let previous: Buffer | undefined, next: Buffer | undefined;
      try {
        try {
          previous = unseal(current.key, wrapping, keyAad(current), 32);
        } catch {
          throw new Error('当前主密码错误或保护材料损坏。');
        }
        if (previous.length !== 32) throw new Error('主密码保护材料无效。');
        assertCurrent();
        next = randomBytes(32);
        const system = protectSystemKey(next, this.system);
        const backup = backupProtection(this.store.db);
        this.store.db.exec('BEGIN IMMEDIATE');
        try {
          reencryptSecrets(this.store.db, previous, next);
          this.store.set('systemProtection', system);
          this.store.db.prepare("DELETE FROM preferences WHERE key='vaultConfig'").run();
          if (backup) this.store.set('backupConfig', portableProtection(backup, next));
          this.store.set('localProtectionVersion', 2);
          this.store.markChanged();
          this.store.db.exec('COMMIT');
        } catch (cause) {
          this.store.db.exec('ROLLBACK');
          throw cause;
        }
        this.forgetSupersededMacUnlock(current.id);
        this.lock();
      } finally {
        wrapping.fill(0);
        previous?.fill(0);
        next?.fill(0);
      }
    });
  }
  async unlock(password: unknown) {
    return this.exclusive(async (assertCurrent) => {
      const config = this.config(),
        wrapping = await derive(password, config.kdf);
      try {
        assertCurrent();
        this.acceptMasterKey(config, passwordDataKey(config, wrapping));
      } finally {
        wrapping.fill(0);
      }
    });
  }
  private acceptMasterKey(config: VaultConfig, key: Buffer) {
    this.key?.fill(0);
    this.key = key;
    this.dataGeneration = this.store.generation;
    this.protectionId = config.id;
    this.lastActivity = Date.now();
    this.onStatus(this.status());
  }
  async canUseMacUnlock() {
    return (await this.macUnlock?.available().catch(() => false)) ?? false;
  }
  private async withMacUnlock(
    operation: (
      device: MacUnlockDevice,
      config: VaultConfig,
      signal: AbortSignal,
      check: () => void,
    ) => Promise<void>,
  ) {
    const device = this.macUnlock;
    if (!device) throw new Error('当前设备不支持 Mac 系统解锁。');
    await this.exclusive(async (assertCurrent) => {
      const config = this.config();
      const request = new AbortController();
      this.macUnlockRequest = request;
      const check = () => {
        this.checkIdle();
        if (request.signal.aborted) throw new Error('已取消 Mac 系统验证。');
        assertCurrent();
      };
      try {
        await operation(device, config, request.signal, check);
      } finally {
        this.macUnlockRequest = undefined;
      }
    });
  }
  async enableMacUnlock(password: unknown, unlockAfter: boolean = false) {
    if (typeof unlockAfter !== 'boolean') throw new Error('解锁选项无效。');
    await this.withMacUnlock(async (device, config, signal, check) => {
      const wrapping = await derive(password, config.kdf);
      try {
        passwordDataKey(config, wrapping).fill(0);
        check();
        const envelope = await device.seal(
          `${this.store.generation}/${config.id}`,
          wrapping,
          signal,
        );
        check();
        if (!envelope.length || envelope.length > maxMacUnlockEnvelope)
          throw new Error(macUnlockFallback);
        try {
          atomicWrite(macUnlockFile(this.store.directory, config.id), envelope);
        } catch {
          throw new Error('无法保存本机解锁授权，请检查资料目录的写入权限后重试。');
        }
        this.forgetSupersededMacUnlock(config.id, 'touchID');
        if (unlockAfter) this.acceptMasterKey(config, passwordDataKey(config, wrapping));
        else this.onStatus(this.status());
      } finally {
        wrapping.fill(0);
      }
    });
  }
  async unlockWithMac(assertWritable: () => void = () => {}) {
    await this.withMacUnlock(async (device, config, signal, check) => {
      const mode = savedMacUnlockMode(this.store.directory, config.id);
      if (mode === 'off') throw new Error('请先使用工作台主密码启用 Mac 系统解锁。');
      const envelope = readMacUnlockEnvelope(macUnlockFile(this.store.directory, config.id, mode));
      const wrapping = await device.open(
        `${this.store.generation}/${config.id}`,
        envelope,
        signal,
        mode,
      );
      try {
        check();
        assertWritable();
        this.acceptMasterKey(config, passwordDataKey(config, wrapping, macUnlockFallback));
      } finally {
        wrapping.fill(0);
      }
    });
  }
  disableMacUnlock() {
    if (!this.macUnlock) throw new Error('当前设备不支持 Mac 系统解锁。');
    this.cancelMacUnlockRequest();
    const id = this.config().id;
    try {
      fs.rmSync(macUnlockFile(this.store.directory, id, 'touchID'), { force: true });
      fs.rmSync(macUnlockFile(this.store.directory, id), { force: true });
    } catch {
      throw new Error('无法移除本机解锁授权，请检查资料目录的写入权限后重试。');
    }
    this.onStatus(this.status());
  }
  private forgetSupersededMacUnlock(id: string, onlyLegacy?: 'touchID') {
    if (!this.macUnlock) return;
    try {
      fs.rmSync(macUnlockFile(this.store.directory, id, 'touchID'), { force: true });
      if (!onlyLegacy) fs.rmSync(macUnlockFile(this.store.directory, id), { force: true });
    } catch {
      // The new enrollment or protection ID already supersedes these files.
    }
  }
  async rotate(currentPassword: unknown, nextPassword: unknown) {
    return this.exclusive(async (assertCurrent) => {
      const current = this.config();
      const backup = backupProtection(this.store.db);
      const wrapping = await derive(currentPassword, current.kdf);
      let oldKey: Buffer | undefined, nextKey: Buffer | undefined;
      try {
        try {
          oldKey = unseal(current.key, wrapping, keyAad(current), 32);
        } catch {
          throw new Error('当前主密码错误或保护材料损坏。');
        }
        if (oldKey.length !== 32) throw new Error('主密码保护材料无效。');
        assertCurrent();
        nextKey = randomBytes(32);
        const next = await newProtection(nextPassword, nextKey);
        assertCurrent();
        this.store.db.exec('BEGIN IMMEDIATE');
        try {
          reencryptSecrets(this.store.db, oldKey, nextKey);
          this.store.set('vaultConfig', next);
          if (backup) this.store.set('backupConfig', portableProtection(backup, nextKey));
          this.store.markChanged();
          this.store.db.exec('COMMIT');
        } catch (cause) {
          this.store.db.exec('ROLLBACK');
          throw cause;
        }
        this.initialized = true;
        this.forgetSupersededMacUnlock(current.id);
        this.lock();
      } finally {
        wrapping.fill(0);
        oldKey?.fill(0);
        nextKey?.fill(0);
      }
    });
  }
  sealToolSourceToken(id: string, token: string) {
    if (!/^[!-~]{1,8192}$/.test(token)) throw Error('请输入有效的工具源 Token。');
    const bytes = Buffer.from(token);
    try {
      return JSON.stringify(seal(bytes, this.requireKey(), sourceAad(id)));
    } finally {
      bytes.fill(0);
    }
  }
  toolSourceToken(id: string) {
    const key = this.requireKey();
    const row = this.store.db
      .prepare('SELECT value FROM tool_source_secrets WHERE sourceId=?')
      .get(id);
    if (!row) throw Error('请重新填写工具源 Token。');
    const bytes = unseal(JSON.parse(String(row.value)), key, sourceAad(id), tokenLimit);
    try {
      return bytes.toString('utf8');
    } finally {
      bytes.fill(0);
    }
  }
  sealModelProviderKey(id: string, apiKey: string) {
    if (!/^[!-~]{1,8192}$/.test(apiKey)) throw Error('请输入有效的模型服务 API Key。');
    const bytes = Buffer.from(apiKey);
    try {
      return JSON.stringify(seal(bytes, this.requireKey(), providerAad(id)));
    } finally {
      bytes.fill(0);
    }
  }
  modelProviderKey(id: string) {
    const key = this.requireKey();
    const row = this.store.db
      .prepare('SELECT value FROM model_provider_secrets WHERE providerId=?')
      .get(id);
    if (!row) throw Error('请重新填写模型服务 API Key。');
    const bytes = unseal(JSON.parse(String(row.value)), key, providerAad(id), tokenLimit);
    try {
      return bytes.toString('utf8');
    } finally {
      bytes.fill(0);
    }
  }
  sealAgentSecret(scope: string, secret: string) {
    if (!/^[!-~]{1,8192}$/.test(secret)) throw Error('请输入有效的服务密钥。');
    const bytes = Buffer.from(secret);
    try {
      return JSON.stringify(seal(bytes, this.requireKey(), agentSecretAad(scope)));
    } finally {
      bytes.fill(0);
    }
  }
  agentSecret(scope: string) {
    const key = this.requireKey();
    const row = this.store.db
      .prepare('SELECT value FROM agent_secrets WHERE scope=?')
      .get(scope);
    if (!row) return '';
    const bytes = unseal(JSON.parse(String(row.value)), key, agentSecretAad(scope), tokenLimit);
    try {
      return bytes.toString('utf8');
    } finally {
      bytes.fill(0);
    }
  }
  private writeSecret(accountId: string, kind: SecretKind, value: unknown, key: Buffer) {
    this.account(accountId, kind);
    if (typeof value !== 'string' || !value || Buffer.byteLength(value, 'utf8') > 256_000)
      throw new Error('请填写秘密，内容不能超过 256 KB。');
    const bytes = Buffer.from(value);
    try {
      const sealed = seal(bytes, key, secretAad(accountId, kind));
      this.store.db
        .prepare(
          'INSERT INTO secrets VALUES(?,?,?,?) ON CONFLICT(accountId,kind) DO UPDATE SET value=excluded.value,updatedAt=excluded.updatedAt',
        )
        .run(accountId, kind, JSON.stringify(sealed), Date.now());
    } finally {
      bytes.fill(0);
    }
  }
  save(accountId: string, kind: SecretKind, value: unknown) {
    const key = this.requireKey();
    this.copyTransaction(() => {
      this.writeSecret(accountId, kind, value, key);
      return accountId;
    });
  }
  capture(input: LedgerCapture) {
    if (
      !input ||
      typeof input !== 'object' ||
      !['access', 'server', 'database', 'redis', 'other', 'account'].includes(input.kind)
    )
      throw new Error('台账录入内容无效。');
    for (const name of [
      'password',
      'token',
      'privateKey',
      'username',
      'address',
      'port',
      'purpose',
      'accountName',
      'notes',
    ] as const)
      if (input[name] !== undefined && typeof input[name] !== 'string')
        throw new Error('台账录入内容无效。');
    if (input.fields !== undefined) ledgerFields(input.fields);
    const secrets = (['password', 'token', 'privateKey'] as const).filter((kind) => input[kind]);
    const key = secrets.length ? this.requireKey() : null;
    return this.copyTransaction(() => {
      const now = Date.now();
      let id: string;
      if (input.kind === 'account')
        id = this.store.ledger.saveAccount(
          {
            type: 'account.save',
            name: input.name,
            username: input.username,
            notes: input.notes,
            environmentId: input.environmentId,
            resourceId: input.resourceId ?? null,
            accessId: input.accessId ?? null,
          },
          now,
        );
      else if (input.kind === 'access')
        id = this.store.ledger.accessEntries.save(
          {
            type: 'access.save',
            systemId: input.systemId,
            environmentId: input.environmentId,
            name: input.name,
            notes: input.notes,
            addresses:
              input.addresses ?? (input.address ? [{ label: '主地址', url: input.address }] : []),
          },
          now,
        );
      else
        id = this.store.ledger.saveResource(
          {
            type: 'resource.save',
            systemId: input.systemId,
            environmentId: input.environmentId,
            kind: input.kind,
            name: input.name,
            address: input.address,
            port: input.port,
            notes: input.notes,
            connections: input.connections,
            preferredConnectionId: input.preferredConnectionId,
            fields: {
              ...ledgerFields(input.fields ?? {}),
              ...(input.purpose ? { 用途: input.purpose } : {}),
            },
          },
          now,
        );
      if (input.kind === 'account' && this.store.ledger.account(id).systemId !== input.systemId)
        throw new Error('账号与所选系统不一致。');
      if (input.kind === 'account' || input.username || input.accountName || secrets.length) {
        const accountId =
          input.kind === 'account'
            ? id
            : this.store.ledger.saveAccount(
                {
                  type: 'account.save',
                  environmentId: input.environmentId,
                  resourceId: input.kind === 'access' ? null : id,
                  accessId: input.kind === 'access' ? id : null,
                  name: input.accountName?.trim() || '默认账号',
                  username: input.username,
                },
                now,
              );
        if (key) for (const kind of secrets) this.writeSecret(accountId, kind, input[kind], key);
      }
      return id;
    });
  }
  captureBatch(input: LedgerBatch) {
    if (
      !input ||
      typeof input !== 'object' ||
      typeof input.token !== 'string' ||
      !/^[a-f0-9-]{36}$/i.test(input.token) ||
      !Array.isArray(input.rows) ||
      !input.rows.length ||
      input.rows.length > 200 ||
      ![
        'access',
        'server',
        'database',
        'redis',
        'other',
        'service',
        'job',
        'backup',
        'account',
        'node',
      ].includes(input.kind)
    )
      throw new Error('批量录入格式无效，每次最多 200 条。');
    this.store.ledger.system(input.systemId);
    if (
      input.environmentId !== null &&
      this.store.ledger.environment(input.environmentId).systemId !== input.systemId
    )
      throw new Error('请选择本系统环境。');
    for (const row of input.rows) {
      if (!row || typeof row !== 'object' || typeof row.name !== 'string' || !row.name.trim())
        throw new Error('每条记录都需要名称。');
      for (const key of [
        'address',
        'port',
        'notes',
        'repository',
        'username',
        'password',
        'accountName',
        'frequency',
        'count',
      ] as const)
        if (row[key] !== undefined && typeof row[key] !== 'string')
          throw new Error('批量字段类型无效。');
      if (
        (row.username || row.password) &&
        ['service', 'job', 'backup', 'node'].includes(input.kind)
      )
        throw new Error('此类条目不直接保存账号，请单独选择账号录入。');
    }
    const completed = this.store.db
      .prepare('SELECT createdId FROM ledger_batches WHERE token=?')
      .get(input.token);
    if (completed)
      return { createdId: String(completed.createdId), snapshot: this.store.snapshot() };
    const key = input.rows.some((row) => row.password) ? this.requireKey() : null;
    return this.copyTransaction(() => {
      const workspace = new WorkspaceLedger(this.store.db),
        created: string[] = [],
        now = Date.now();
      for (const row of input.rows) {
        let id: string, accountId: string | undefined;
        const resources = ['server', 'database', 'redis', 'other'].includes(input.kind);
        const existing = resources
          ? this.store.ledger.snapshot().resources.filter((r) => r.systemId === input.systemId)
          : input.kind === 'access'
            ? this.store.ledger.accessEntries.list().filter((r) => r.systemId === input.systemId)
            : [];
        if (
          row.confirmDuplicate !== true &&
          existing.some(
            (r) =>
              r.name.toLowerCase() === row.name.trim().toLowerCase() ||
              (row.address &&
                ('address' in r
                  ? r.address === row.address ||
                    (r.connections ?? []).some(
                      (c) =>
                        c.address === row.address ||
                        (!c.address &&
                          c.serverId &&
                          this.store.ledger.resource(c.serverId).address === row.address),
                    )
                  : r.addresses.some((a) => a.url === row.address))),
          )
        )
          throw new Error('疑似重复记录需要在预览中选择跳过或仍新增。');
        if (input.kind === 'access')
          id = this.store.ledger.accessEntries.save(
            {
              type: 'access.save',
              systemId: input.systemId,
              environmentId: input.environmentId,
              name: row.name,
              notes: row.notes,
              addresses: row.address ? [{ label: '主地址', url: row.address }] : [],
            },
            now,
          );
        else if (resources)
          id = this.store.ledger.saveResource(
            {
              type: 'resource.save',
              systemId: input.systemId,
              environmentId: input.environmentId,
              kind: input.kind as 'server' | 'database' | 'redis' | 'other',
              name: row.name,
              address: row.address,
              port: row.port,
              notes: row.notes,
              fields: row.fields,
            },
            now,
          );
        else if (input.kind === 'service') {
          id = this.store.ledger.saveService(
            {
              type: 'service.save',
              systemId: input.systemId,
              name: row.name,
              repository: row.repository,
              notes: row.notes,
            },
            now,
          );
          workspace.saveScope('service', id, {
            environmentIds: input.environmentId ? [input.environmentId] : [],
            tags: [],
          });
        } else if (input.kind === 'job' || input.kind === 'backup')
          id = workspace.saveOperation({
            systemId: input.systemId,
            environmentId: input.environmentId,
            serviceId: null,
            resourceId: null,
            documentId: null,
            name: row.name,
            kind: input.kind,
            frequency: row.frequency ?? '',
            status: row.status ?? 'unverified',
            notes: row.notes ?? '',
            fields: row.fields,
          });
        else if (input.kind === 'node') {
          if (
            !input.ownerId ||
            !input.environmentId ||
            this.store.ledger.service(input.ownerId).systemId !== input.systemId
          )
            throw new Error('请选择本系统服务与部署环境。');
          id = workspace.saveNode({
            serviceId: input.ownerId,
            environmentId: input.environmentId,
            name: row.name,
            serverId: null,
            address: row.address ?? '',
            port: row.port ?? '',
            notes: row.notes ?? '',
            mode: row.mode ?? 'fixed',
            count: row.count ?? '',
            fields: row.fields,
          });
        } else {
          if (
            !input.ownerId ||
            !['resource', 'access', 'environment'].includes(input.ownerKind ?? '')
          )
            throw new Error('请选择账号所属对象。');
          const owner =
            input.ownerKind === 'resource'
              ? this.store.ledger.resource(input.ownerId)
              : input.ownerKind === 'access'
                ? this.store.ledger.accessEntries.get(input.ownerId)
                : this.store.ledger.environment(input.ownerId);
          if (owner.systemId !== input.systemId) throw new Error('账号归属必须在本系统内。');
          const environmentId =
            'environmentId' in owner ? (owner.environmentId as string | null) : owner.id;
          if (
            row.confirmDuplicate !== true &&
            row.username &&
            this.store.ledger
              .snapshot()
              .accounts.some(
                (a) =>
                  a.username === row.username &&
                  (input.ownerKind === 'resource'
                    ? a.resourceId === owner.id
                    : input.ownerKind === 'access'
                      ? a.accessId === owner.id
                      : a.environmentId === owner.id && !a.resourceId && !a.accessId),
              )
          )
            throw new Error('疑似重复账号需要确认。');
          id = this.store.ledger.saveAccount(
            {
              type: 'account.save',
              name: row.name,
              environmentId,
              resourceId: input.ownerKind === 'resource' ? owner.id : null,
              accessId: input.ownerKind === 'access' ? owner.id : null,
              username: row.username,
              notes: row.notes,
            },
            now,
          );
          accountId = id;
        }
        if ((resources || input.kind === 'access') && (row.username || row.password))
          accountId = this.store.ledger.saveAccount(
            {
              type: 'account.save',
              environmentId: input.environmentId,
              resourceId: resources ? id : null,
              accessId: input.kind === 'access' ? id : null,
              name: row.accountName || '默认账号',
              username: row.username,
            },
            now,
          );
        if (row.password && accountId && key)
          this.writeSecret(accountId, 'password', row.password, key);
        created.push(id);
      }
      this.store.db
        .prepare('INSERT INTO ledger_batches VALUES(?,?,?)')
        .run(input.token, created[0], now);
      return created[0];
    });
  }
  captureImport(input: PreparedLedgerImport) {
    validateLedgerImport(input);
    this.store.ledger.system(input.systemId);
    const completed = this.store.db
      .prepare('SELECT createdId FROM ledger_batches WHERE token=?')
      .get(`import:${input.id}`);
    if (completed)
      return { createdId: String(completed.createdId), snapshot: this.store.snapshot() };
    const key = Object.values(input.passwords).some(Boolean) ? this.requireKey() : null;
    return this.copyTransaction(() =>
      saveLedgerImport(this.store, input, (id, password) => {
        if (!key) throw new Error('请先解锁凭据保护。');
        this.writeSecret(id, 'password', password, key);
      }),
    );
  }
  accountText(accountId: string): { value: string; sensitive: boolean } {
    const account = this.store.ledger.account(accountId);
    const owner = account.accessId
      ? this.store.ledger.accessEntries.get(account.accessId)
      : account.resourceId
        ? this.store.ledger.resource(account.resourceId)
        : this.store.ledger.system(account.systemId);
    let address = '';
    if ('addresses' in owner) {
      address =
        (owner.addresses.find((a) => a.id === owner.preferredAddressId) ?? owner.addresses[0])
          ?.url ?? '';
    } else if ('address' in owner) {
      address = owner.address ? owner.address + (owner.port ? `:${owner.port}` : '') : '';
    } else {
      address = owner.url;
    }
    const sensitive = Boolean(
      this.store.db
        .prepare("SELECT 1 FROM secrets WHERE accountId=? AND kind='password'")
        .get(accountId),
    );
    return {
      value: [
        `${owner.name} / ${account.name}`,
        address,
        account.username,
        sensitive ? this.read(accountId, 'password') : '',
      ].join('\n'),
      sensitive,
    };
  }
  read(accountId: string, kind: SecretKind): string {
    const key = this.requireKey();
    this.account(accountId, kind);
    const bytes = this.decrypt(accountId, kind, key);
    try {
      return bytes.toString('utf8');
    } finally {
      bytes.fill(0);
    }
  }
  private decrypt(accountId: string, kind: SecretKind, key: Buffer) {
    const row = this.store.db
      .prepare('SELECT value FROM secrets WHERE accountId=? AND kind=?')
      .get(accountId, kind);
    if (!row) throw new Error('尚未保存这项秘密。');
    let value: unknown;
    try {
      if (typeof row.value !== 'string' || row.value.length > 1_000_000) throw new Error();
      value = JSON.parse(row.value);
    } catch {
      throw new Error('秘密记录校验失败。');
    }
    return unseal(value, key, secretAad(accountId, kind), 256_000);
  }
  private cloneSecret(source: string, target: string, kind: SecretKind, key: Buffer) {
    const bytes = this.decrypt(source, kind, key);
    try {
      this.store.db
        .prepare('INSERT INTO secrets VALUES(?,?,?,?)')
        .run(target, kind, JSON.stringify(seal(bytes, key, secretAad(target, kind))), Date.now());
    } finally {
      bytes.fill(0);
    }
  }
  private copyTransaction(operation: () => string) {
    this.store.db.exec('BEGIN IMMEDIATE');
    let createdId: string;
    try {
      createdId = operation();
      this.store.markChanged();
      this.store.db.exec('COMMIT');
    } catch (cause) {
      this.store.db.exec('ROLLBACK');
      throw cause;
    }
    return { createdId, snapshot: this.store.snapshot() };
  }
  copyAccount(id: string, options: AccountCopyTarget, kinds: SecretKind[]) {
    const key = this.requireKey();
    if (
      !options ||
      typeof options !== 'object' ||
      Array.isArray(options) ||
      !Array.isArray(kinds) ||
      !kinds.length ||
      kinds.length > 3 ||
      new Set(kinds).size !== kinds.length
    )
      throw new Error('请选择需要复制的秘密。');
    for (const kind of kinds) this.account(id, kind);
    return this.copyTransaction(() => {
      const created = this.store.ledger.copyAccount(
        { ...options, type: 'account.copy', id },
        Date.now(),
      );
      for (const kind of kinds) this.cloneSecret(id, created, kind, key);
      return created;
    });
  }
  private copyOwnerSecrets(accounts: Map<string, string>, key: Buffer) {
    for (const [source, target] of accounts) {
      for (const secret of this.store.db
        .prepare('SELECT kind FROM secrets WHERE accountId=?')
        .all(source)) {
        this.account(source, secret.kind);
        this.cloneSecret(source, target, secret.kind as SecretKind, key);
      }
    }
  }
  copyResource(id: string, options: ResourceCopyTarget) {
    const key = this.requireKey();
    if (!options || typeof options !== 'object' || Array.isArray(options))
      throw new Error('资源复制目标无效。');
    return this.copyTransaction(() => {
      const target = this.store.ledger.copyResource(
        { ...options, type: 'resource.copy', id },
        Date.now(),
      );
      this.copyOwnerSecrets(target.accounts, key);
      return target.id;
    });
  }
  copyAccess(id: string, options: AccessCopyTarget) {
    const key = this.requireKey();
    if (!options || typeof options !== 'object' || Array.isArray(options))
      throw new Error('入口复制目标无效。');
    return this.copyTransaction(() => {
      const target = this.store.ledger.copyAccess(
        { ...options, type: 'access.copy', id },
        Date.now(),
      );
      this.copyOwnerSecrets(target.accounts, key);
      return target.id;
    });
  }
  remove(accountId: string, kind: SecretKind) {
    this.requireKey();
    this.account(accountId, kind);
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      this.store.db
        .prepare('DELETE FROM secrets WHERE accountId=? AND kind=?')
        .run(accountId, kind);
      this.store.markChanged();
      this.store.db.exec('COMMIT');
    } catch (cause) {
      this.store.db.exec('ROLLBACK');
      throw cause;
    }
  }
}
