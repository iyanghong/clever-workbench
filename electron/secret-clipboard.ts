import { createHash } from 'node:crypto';
import type { Vault } from './vault';
import type { SecretKind } from '../src/vault-types';
type Clipboard = {
  readText: () => Promise<string>;
  writeText: (value: string) => Promise<void>;
  clear: () => void;
};
// Retain a short-lived comparison value only. All ownership changes share the OS clipboard queue.
const fingerprint = (value: string) => createHash('sha256').update(value, 'utf16le').digest('hex');
export class SecretClipboard {
  private owned: string | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private generation = 0;
  private queue: Promise<void> = Promise.resolve();
  constructor(
    private vault: Vault,
    private clipboard: Clipboard,
  ) {}
  private enqueue(operation: () => Promise<void>) {
    const job = this.queue.catch(() => {}).then(operation);
    this.queue = job.catch(() => {});
    return job;
  }
  private stopTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
  private async clearCurrent() {
    if (this.owned === null) return;
    if (fingerprint(await this.clipboard.readText()) === this.owned) this.clipboard.clear();
    this.owned = null;
  }
  copy(accountId: string, kind: SecretKind) {
    return this.copyProtected(() => ({ value: this.vault.read(accountId, kind), sensitive: true }));
  }
  copyAccount(accountId: string) {
    return this.copyProtected(() => this.vault.accountText(accountId));
  }
  copyPrepared(read: () => { value: string; sensitive: boolean }) {
    return this.copyProtected(read, false);
  }
  private copyProtected(read: () => { value: string; sensitive: boolean }, expirePlain = true) {
    const generation = this.generation;
    return this.enqueue(async () => {
      if (generation !== this.generation) throw new Error('复制已取消，请重新解锁。');
      const { value, sensitive } = read();
      await this.clipboard.writeText(value);
      this.owned = fingerprint(value);
      if (generation !== this.generation || (sensitive && !this.vault.status().unlocked)) {
        await this.clearCurrent();
        throw new Error('秘密已锁定，复制已取消。');
      }
      this.stopTimer();
      if (!sensitive && !expirePlain) this.owned = null;
      if (sensitive || expirePlain) {
        this.timer = setTimeout(() => void this.clearOwned(), 30_000);
        this.timer.unref?.();
      }
    });
  }
  async readForTool() {
    let text = '';
    await this.enqueue(async () => {
      const value = await this.clipboard.readText();
      if (this.owned !== null && this.owned === fingerprint(value))
        throw new Error('受保护的剪贴板内容不能提供给工具。');
      text = value;
    });
    return text;
  }
  copyText(value: string) {
    this.generation++;
    return this.enqueue(async () => {
      await this.clipboard.writeText(value);
      this.stopTimer();
      this.owned = null;
    });
  }
  clearOwned() {
    this.generation++;
    this.stopTimer();
    return this.enqueue(async () => {
      try {
        await this.clearCurrent();
      } catch {
        /* Desktop session may have ended. */
      }
    });
  }
}
