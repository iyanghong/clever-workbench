import { randomUUID, createHash } from 'node:crypto';
import { inspectCredentials } from './knowledge/sensitive';
import { isRemoteEndpointUrl } from '../src/agent-types';
import { capabilitiesFor } from '../src/agent-v2';
import type {
  ImportAnalysis,
  ImportSelection,
  LedgerImportState,
  ImportPlan,
} from '../src/ledger-import-types';
import { importTargets } from '../src/ledger-import-matches';
import type { Store } from './store';
import type { AgentPolicyStore } from './agent/policy';
import {
  streamProviderChat,
  type ModelProviderStore,
  type ChatToolDef,
  type ProviderChatMessage,
} from './agent/providers';
import type { ImportBundle } from './ledger-import-bundle';
import { describe, readBytes } from './knowledge/files';
import { pagePart, serviceFile, visualPage } from './knowledge/parser-services';
import { secretMask } from './ledger-import-source';
import { ledgerSections } from './ledger-import-redaction';
import type { ParsedSection } from '../src/knowledge-types';

export type ImportTransport = {
  sendFetch: typeof fetch;
  raster?: (url: string, page: number, signal: AbortSignal) => Promise<Uint8Array>;
};
type ReviewGrant = { signature: string; plan: ImportPlan };
export class ImportGate {
  // Remember field identities only so that a lock wiping the source
  // passwords cannot unmask an earlier match in a later correction.
  private hiddenFields = new Set<string>();
  private offered?: ReviewGrant;
  private granted?: ReviewGrant;
  private preview?: { url: string; bytes: Uint8Array; mime: string };
  constructor(
    private store: Store,
    private policy: AgentPolicyStore,
    private providers: ModelProviderStore,
    private transport: ImportTransport,
  ) {}
  reset() {
    this.offered = this.granted = this.preview = undefined;
    this.hiddenFields.clear();
  }
  private inspect(input: ImportSelection, job: LedgerImportState, bundle?: ImportBundle) {
    const provider = this.providers.get(input.providerId);
    if (!provider.enabled || !provider.models.includes(input.model))
      throw Error('请在设置中启用模型服务并选择有效的模型。');
    const cloud = isRemoteEndpointUrl(provider.baseUrl);
    const settings = this.policy.get();
    const scans = bundle?.origins.filter((o) => o.pages) ?? [];
    const parser = scans.length ? settings.enhancedParser : undefined;
    if (parser && !parser.enabled) throw Error('图片或扫描件需要先在设置中启用增强解析。');
    const risk = !!parser && isRemoteEndpointUrl(parser.baseUrl);
    const remote = cloud || risk;
    if (remote && settings.excludedSystemIds.includes(job.systemId))
      throw Error('目标系统在 Agent 排除名单中，请使用本机模型和本机解析服务，或先解除排除。');
    if (cloud && !provider.cloudConsentAt) throw Error('请先在模型服务中确认外发告知。');
    if (provider.protocol === 'ollama' && /(?:-|:)cloud(?:$|[-.])/i.test(input.model))
      throw Error('请选择本机运行的 Ollama 模型。');
    for (const origin of bundle?.origins ?? []) {
      if (remote) bundle!.check(origin);
      if (origin.documentId) {
        const { doc } = this.store.knowledge.file(origin.documentId);
        if (doc.contentHash !== origin.hash) throw Error('文件已更改，请刷新后重试。');
        if (doc.sensitivityStatus === 'pending-review')
          throw Error('文件含敏感待审内容，请先在知识库中核查凭据并放行。');
        if (this.policy.isDocumentExcluded(origin.documentId, doc.systemId, settings, origin.hash))
          throw Error('知识文档尚未授权或预检未完成，请检查空间、目录和 Agent 读取权限。');
      }
    }
    const detail = settings.capabilities.ledgerDetailRead;
    const snapshot = this.store.snapshot();
    const publicValue = (value: string) =>
      inspectCredentials([value]).length || /\bsk-[\w-]{12,}/i.test(value) ? '〔已隐藏〕' : value;
    const targets = detail
      ? importTargets(snapshot, job.systemId)
          .filter((t) => t.kind !== 'account')
          .map((t) => ({
            id: t.id,
            kind: t.kind,
            name: publicValue(t.name),
            environmentIds: t.environmentIds,
            address: publicValue(t.values.address ?? ''),
            port: t.values.port,
            addresses: t.addresses.map((a) => ({
              label: publicValue(a.label),
              url: publicValue(a.url),
            })),
            connections: t.connections.map((c) => ({
              label: publicValue(c.label),
              address: publicValue(c.address),
              port: c.port,
            })),
          }))
      : [];
    const environments = detail
      ? snapshot.environments
          .filter((e) => e.systemId === job.systemId)
          .map(({ id, name }) => ({ id, name: publicValue(name) }))
      : [];
    const signature = createHash('sha256')
      .update(
        JSON.stringify([
          this.store.generation,
          job.id,
          job.systemId,
          bundle?.origins,
          input.model,
          provider,
          parser,
          parser?.providerId ? this.providers.get(parser.providerId) : null,
          detail,
          targets,
          environments,
        ]),
      )
      .digest('hex');
    const plan: ImportPlan = {
      token: randomUUID(),
      riskToken: risk && job.phase !== 'review' ? randomUUID() : undefined,
      remote,
      parser: parser ? parser.kind + ' · ' + parser.baseUrl : undefined,
      detail,
      count: targets.length,
      needsKey: provider.hasApiKey || !!parser?.hasApiKey,
    };
    return { signature, plan, targets, environments, provider };
  }
  plan(input: ImportSelection, job: LedgerImportState, bundle?: ImportBundle) {
    this.offered = undefined;
    const { signature, plan } = this.inspect(input, job, bundle);
    this.offered = { signature, plan };
    return { ...plan };
  }
  authorize(input: ImportAnalysis, job: LedgerImportState, bundle?: ImportBundle, reuse = false) {
    const { signature, plan, targets, environments, provider } = this.inspect(input, job, bundle);
    const grant = reuse ? this.granted : this.offered;
    if (
      plan.remote &&
      (!grant || grant.signature !== signature || (!reuse && input.consent !== grant.plan.token))
    )
      throw Error('请重新确认本次资料和服务的外发范围。');
    if (
      plan.riskToken &&
      !reuse &&
      (!grant?.plan.riskToken || input.riskConsent !== grant.plan.riskToken)
    )
      throw Error('请二次确认图片与扫描件上传风险。');
    this.granted = { signature, plan };
    this.offered = undefined;
    const guard = () => {
      if (
        this.granted?.signature !== signature ||
        this.inspect(input, job, bundle).signature !== signature
      )
        throw Error('资料、授权或服务已变化，请重新确认。');
    };
    const send: typeof fetch = (url, init) => {
      init?.signal?.throwIfAborted();
      guard();
      return this.transport.sendFetch(url, init);
    };
    const chat = async (
      messages: ProviderChatMessage[],
      tools: ChatToolDef[],
      signal: AbortSignal,
    ) => {
      signal.throwIfAborted();
      guard();
      const { apiKey } = this.providers.resolveCredentials(provider.id);
      const result = await streamProviderChat(
        {
          protocol: provider.protocol,
          baseUrl: provider.baseUrl,
          model: input.model,
          apiKey,
          capabilities: capabilitiesFor(input.model, provider.capabilities),
          messages,
          tools,
          signal,
          maxTokens: provider.maxOutputTokens,
          temperature: 0,
        },
        send,
      );
      signal.throwIfAborted();
      guard();
      return result;
    };
    const maskSummary = () => {
      const mask = secretMask(Array.from(bundle?.secrets.values() ?? [], (b) => b.toString()));
      const protect = (key: string, value: string) => {
        if (mask(value) !== value) this.hiddenFields.add(key);
        return this.hiddenFields.has(key) ? '〔已隐藏〕' : value;
      };
      for (const e of environments) e.name = protect('env/' + e.id, e.name);
      for (const t of targets) {
        t.name = protect(t.id + '/name', t.name);
        t.address = protect(t.id + '/address', t.address);
        t.addresses.forEach((a, i) => {
          a.label = protect(t.id + '/label/' + i, a.label);
          a.url = protect(t.id + '/url/' + i, a.url);
        });
        t.connections.forEach((c, i) => {
          c.label = protect(t.id + '/connection/' + i, c.label);
          c.address = protect(t.id + '/host/' + i, c.address);
        });
      }
    };
    maskSummary();
    return { send, guard, chat, provider, targets, environments, maskSummary };
  }
  rasterResource(url: string) {
    const preview = this.preview;
    if (!preview || preview.url !== url) return new Response(null, { status: 404 });
    return new Response(new Uint8Array(preview.bytes), {
      headers: {
        'Content-Type': preview.mime,
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
  async enhance(
    bundle: ImportBundle,
    send: typeof fetch,
    signal: AbortSignal,
    progress: (msg: string) => void,
  ) {
    for (const origin of bundle.origins) {
      if (!origin.pages || !origin.filename) continue;
      signal.throwIfAborted();
      const cfg = this.policy.resolveParser();
      const desc = describe(origin.filename);
      const { bytes, contentHash } = readBytes(origin.filename, 20 * 1024 ** 2);
      if (origin.hash !== contentHash) throw Error('文件已更改，请重新选择。');
      let sections: ParsedSection[] = [];
      progress('正在增强解析 ' + origin.label);
      if (cfg.kind !== 'vlm')
        sections = (await serviceFile(send, cfg, desc, bytes, signal)).sections;
      else {
        if (origin.pages > 100) throw Error('视觉模型最多处理 100 页，请拆分文件。');
        const pdf = desc.mediaKind === 'pdf';
        const raster = pdf || ['gif', 'svg'].includes(desc.extension);
        for (let n = 1; n <= origin.pages; n++) {
          progress('增强解析 ' + origin.label + ' · ' + n + ' / ' + origin.pages);
          let image: Uint8Array = bytes;
          if (raster) {
            if (!this.transport.raster) throw Error('无法连接本机页面渲染器。');
            const url =
              'workbench-asset://preview/import/' + this.store.generation + '/' + randomUUID();
            this.preview = { url, bytes, mime: desc.mimeType };
            try {
              image = await this.transport.raster(url, pdf ? n : 0, signal);
            } finally {
              if (this.preview?.url === url) this.preview = undefined;
            }
          }
          if (!image.length || image.length > 12 * 1024 * 1024)
            throw Error('单页图片过大，请缩小后重试。');
          const text = await visualPage(send, cfg, signal, {
            bytes: image,
            mime: raster ? 'image/png' : desc.mimeType,
          });
          sections.push(pagePart(n, text));
        }
      }
      signal.throwIfAborted();
      bundle.append(ledgerSections(origin.label, sections), origin);
    }
  }
}
export type ImportAccess = ReturnType<ImportGate['authorize']>;
