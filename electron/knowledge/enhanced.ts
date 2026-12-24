import path from 'node:path';
import { statSync } from 'node:fs';
import { verifiedStream } from './stream';
import type { Store } from '../store';
import { emptyContent } from '../../src/domain';
import type { AgentPolicyStore } from '../agent/policy';
import { isRemoteEndpointUrl } from '../../src/agent-types';
import {
  directoryAllowed,
  directoryOf,
  type EnhancedParserDraft,
  type ParseProgress,
  type ParsedSection,
} from '../../src/knowledge-types';
import { readBytes, assertVersion, maxFileBytes } from './files';
import { extraction } from './parse-text';
import { ParserError, checkParser, serviceFile, visualPage, pagePart } from './parser-services';

type ParserOptions = {
  send: typeof fetch;
  notify: (p: ParseProgress) => void;
  raster: (url: string, page: number, signal: AbortSignal) => Promise<Uint8Array>;
  writable?: () => void;
};
function message(error: unknown, signal: AbortSignal) {
  if (signal.aborted)
    return signal.reason?.name === 'TimeoutError'
      ? '增强解析超时，请拆分文件后重试。'
      : '已取消增强解析。';
  if (error instanceof ParserError) return error.message;
  return '增强解析失败，已保留之前的解析结果。请检查服务连接、密钥或文件格式后重试。';
}

export class EnhancedParser {
  private jobs = new Map<string, AbortController>();
  private last = new Map<string, ParseProgress>();
  private queue = new Map<string, string>();
  private draining = false;
  constructor(
    private store: Store,
    private policy: AgentPolicyStore,
    private options: ParserOptions,
  ) {}
  get busy() {
    return this.jobs.size > 0;
  }
  status(id: string) {
    return this.last.get(id);
  }
  private report(p: ParseProgress) {
    if (this.last.size > 300) this.last.delete(this.last.keys().next().value!);
    this.last.set(p.id, p);
    this.options.notify(p);
  }
  abortAll() {
    this.queue.clear();
    this.last.clear();
    for (const c of this.jobs.values()) c.abort();
    this.jobs.clear();
  }
  cancel(id: string) {
    if (this.queue.delete(id)) this.report({ id, phase: 'cancelled', message: '已取消增强解析。' });
    this.jobs.get(id)?.abort();
  }
  async test(draft: EnhancedParserDraft) {
    if (this.jobs.has('test')) throw Error('正在测试增强解析服务。');
    const cfg = this.policy.resolveParser(draft);
    const controller = new AbortController(),
      signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]);
    this.jobs.set('test', controller);
    try {
      return await checkParser(this.options.send, cfg, signal);
    } catch (e) {
      throw Error(message(e, signal));
    } finally {
      if (this.jobs.get('test') === controller) this.jobs.delete('test');
    }
  }
  private automatic(id: string) {
    const cfg = this.policy.get().enhancedParser;
    if (!cfg.enabled) return;
    const kb = this.store.knowledge,
      { doc } = kb.file(id);
    if (
      doc.enhancedParseMode === 'manual' ||
      doc.sensitivityStatus === 'pending-review' ||
      (doc.mediaKind !== 'pdf' && !doc.scanSuspected)
    )
      return;
    if (
      !kb.spaces.get(doc.spaceId).autoEnhancedParse &&
      !directoryAllowed(cfg.autoScanDirectories, doc.spaceId, directoryOf(doc.relativePath))
    )
      return;
    return doc.contentHash;
  }
  enqueue(id: string) {
    if (this.jobs.has(id) || this.queue.has(id)) return;
    const hash = this.automatic(id);
    if (!hash) return;
    this.queue.set(id, hash);
    this.report({ id, phase: 'queued', message: '已排队，等待增强解析。' });
    if (!this.draining) void this.drain();
  }
  private async drain() {
    this.draining = true;
    try {
      for (const [id, hash] of this.queue) {
        this.queue.delete(id);
        try {
          if (this.automatic(id) === hash) await this.run(id, hash);
          else
            this.report({
              id,
              phase: 'cancelled',
              message: '文件或目录授权已变化，已取消自动增强解析。',
            });
        } catch {
          if (this.last.get(id)?.phase === 'queued')
            this.report({ id, phase: 'cancelled', message: '文件暂不可用，已取消自动增强解析。' });
        }
      }
    } finally {
      this.draining = false;
    }
  }
  async run(id: string, automaticHash?: string) {
    if (this.jobs.has(id)) throw Error('此文件正在增强解析。');
    const kb = this.store.knowledge,
      { doc, filename } = kb.file(id);
    if (!['image', 'word', 'excel', 'pdf', 'ppt', 'legacy-office'].includes(doc.mediaKind))
      throw Error('请选择文件资料。');
    this.options.writable?.();
    const controller = new AbortController(),
      signal = AbortSignal.any([controller.signal, AbortSignal.timeout(300000)]);
    this.jobs.set(id, controller);
    this.queue.delete(id);
    const report = (
      phase: ParseProgress['phase'],
      message: string,
      page?: number,
      total?: number,
    ) => {
      if (this.jobs.get(id) === controller) this.report({ id, phase, message, page, total });
    };
    try {
      report('preparing', '检查本机解析结果与文件版本…');
      if (!kb.cache.summary(id, doc.contentHash)) await kb.parsePending();
      signal.throwIfAborted();
      const cached = kb.cache.summary(id, doc.contentHash);
      if (!cached || cached.status === 'failed')
        throw new ParserError('未完成本地安全检查，请修复文件后重试。');
      let config: ReturnType<AgentPolicyStore['resolveParser']>;
      try {
        config = this.policy.resolveParser();
      } catch {
        throw new ParserError('无法使用解析服务，请先解锁凭据，检查服务设置和外发授权。');
      }
      const remote = isRemoteEndpointUrl(config.baseUrl);
      const original = statSync(filename, { bigint: true });
      const changed = () => new ParserError('文件已被修改或位置变化，请刷新后重试。');
      if (doc.fileSize > maxFileBytes) throw new ParserError('文件过大，请先拆分原文件。');
      const verify = () => {
        signal.throwIfAborted();
        if (this.store.knowledge !== kb) throw new ParserError('资料已切换，请重新选择文件。');
        const current = kb.file(id);
        if (automaticHash !== undefined && this.automatic(id) !== automaticHash)
          throw new ParserError('文件或目录授权已变化，已停止自动增强解析。');
        if (remote && current.doc.sensitivityStatus === 'pending-review')
          throw new ParserError('文件含敏感待审内容，请先在本机核查后再外发。');
        const currentConfig = this.policy.get().enhancedParser;
        if (
          !currentConfig.enabled ||
          config.kind !== currentConfig.kind ||
          config.providerId !== currentConfig.providerId ||
          config.baseUrl !== currentConfig.baseUrl ||
          config.model !== currentConfig.model
        )
          throw new ParserError('增强解析设置已变化，请重试。');
        try {
          const stat = statSync(filename, { bigint: true });
          assertVersion(current.doc, doc);
          if (
            current.filename !== filename ||
            original.ino !== stat.ino ||
            original.dev !== stat.dev ||
            original.ctimeNs !== stat.ctimeNs ||
            original.mtimeNs !== stat.mtimeNs ||
            original.size !== stat.size
          )
            throw changed();
        } catch {
          throw changed();
        }
      };
      // Verify the complete source asynchronously once. Rendered pages travel
      // over the versioned preview protocol, never from an unverified file path.
      verify();
      const rasterOnly =
        config.kind === 'vlm' &&
        (doc.mediaKind === 'pdf' || ['gif', 'svg'].includes(doc.extension));
      let bytes = Buffer.alloc(0);
      if (!rasterOnly) {
        const stream = verifiedStream(
          {
            size: doc.fileSize,
            hash: doc.contentHash,
            mtime: doc.fileMtime,
            resolve: () => kb.file(id).filename,
          },
          () => signal.throwIfAborted(),
        );
        try {
          bytes = Buffer.allocUnsafe(doc.fileSize);
          let position = 0;
          for await (const chunk of stream) {
            position += chunk.copy(bytes, position);
          }
          if (position !== doc.fileSize) throw changed();
        } catch {
          throw changed();
        }
        verify();
      }
      let result;
      if (config.kind === 'vlm') {
        if (!['pdf', 'image'].includes(doc.mediaKind))
          throw new ParserError(
            '视觉模型支持 PDF 和图片。请将 Office 文件导出为 PDF，或选择文档解析服务。',
          );
        const pdf = doc.mediaKind === 'pdf';
        const pages = pdf
          ? (kb.cache.locations(id, doc.contentHash)?.length ?? kb.parsed(id)?.sections.length ?? 0)
          : 1;
        if (!pages || pages > 100)
          throw new ParserError('视觉模型单次支持 1 到 100 页，请拆分文件。');
        const url =
          'workbench-asset://preview/' +
          this.store.generation +
          '/' +
          encodeURIComponent(id) +
          '/' +
          doc.contentHash;
        const sections: ParsedSection[] = [];
        for (let n = 1; n <= pages; n++) {
          report('preparing', '正在准备第 ' + n + ' 页，共 ' + pages + ' 页', n, pages);
          verify();
          const image = rasterOnly ? await this.options.raster(url, pdf ? n : 0, signal) : bytes;
          if (!image.length || image.length > 12 * 1024 * 1024)
            throw new ParserError('单页图片过大，请减小图片尺寸。');
          verify();
          report('uploading', '视觉模型正在识别第 ' + n + ' 页，共 ' + pages + ' 页', n, pages);
          const text = await visualPage(this.options.send, config, signal, {
            bytes: image,
            mime: rasterOnly ? 'image/png' : doc.mimeType,
          });
          sections.push(pagePart(n, text));
        }
        result = extraction(sections, {
          markdown: sections.map((s) => '## ' + s.locator.label + '\n\n' + s.text).join('\n\n'),
        });
      } else {
        report('uploading', '已提交文件，等待解析服务返回…');
        result = await serviceFile(this.options.send, config, doc, bytes, signal);
      }
      verify();
      this.options.writable?.();
      report('saving', '正在更新本机检索…');
      kb.cache.save(doc, result, config.kind);
      this.store.markChanged();
      kb.notify();
      report('done', '已完成增强解析，原文件未更改。');
    } catch (e) {
      const reason = message(e, signal);
      report(controller.signal.aborted ? 'cancelled' : 'failed', reason);
      throw Error(reason);
    } finally {
      if (this.jobs.get(id) === controller) this.jobs.delete(id);
    }
  }
  saveNote(id: string) {
    this.options.writable?.();
    const kb = this.store.knowledge,
      { doc, filename } = kb.file(id, true);
    assertVersion(readBytes(filename), doc);
    const result = kb.parsed(id);
    if (doc.mediaKind === 'note' || doc.mediaKind === 'text' || !result?.markdown.trim())
      throw Error('本文件尚无解析文字，请先完成解析。');
    return this.store.mutate({
      type: 'document.create',
      spaceId: doc.spaceId,
      directory: directoryOf(doc.relativePath),
      context: {
        systemId: doc.systemId,
        resourceId: doc.resourceId,
        environmentId: doc.environmentId,
      },
      projectId: doc.projectId,
      tags: this.store.document(id).tags,
      initial: {
        title: path.posix.parse(doc.relativePath).name + '.解析稿',
        markdown: result.markdown,
        content: emptyContent(),
      },
    }).createdId!;
  }
}
