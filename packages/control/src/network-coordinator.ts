import { createHash, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  EnableNetworkInputSchema,
  RevokeNetworkInputSchema,
  NET_LIMITS,
  RunNetFetchInputSchema,
  type NetFetchRecord,
  type UserNetworkView,
} from '../../contracts/src/net.js';
import type {
  NetFetchAdmission,
  NetFetchAttempt,
  NetFetchRelease,
  NetFetchSettlement,
} from '../../contracts/src/net-operation.js';
import { NetworkFetcher, type NetFetchDeps } from '../../kernel/src/net-fetch.js';
import { fetchAuthorizedHttps } from './network-transport.js';
import { ArtifactStore } from '../../storage/src/index.js';
import type { WebSearchExecutionPort } from '../../kernel/src/web-search-runner.js';
import { CredentialVault } from './vault.js';
import { WebSearchSettingsService } from './web-search-settings.js';
import { searchExaWeb } from './exa-web-search.js';
import { McpManagement } from './mcp-management.js';
import { McpAppHost } from './mcp-app-host.js';
import { PaperService } from './paper-service.js';
import { runLifecycleHooks } from './extension-lifecycle.js';
import { ExtensionToolHost } from './extension-tool-host.js';
import type { LifecycleEvent } from '../../contracts/src/lifecycle-hooks.js';
import type { ConnectionConfig } from '../../providers/src/types.js';
import { extensionProviderTransport } from './extension-provider-host.js';
import { stageVideo } from './video-preparation.js';
import { VideoUploads } from './video-upload.js';

interface NetworkPorts {
  request<T>(kind: string, input: unknown): Promise<T>;
  changed(): void;
}
interface NetworkJob {
  taskId: string;
  hash: string;
  controller: AbortController;
  work: Promise<NetFetchRecord>;
}
export type NetworkDependencies = Partial<Pick<NetFetchDeps, 'fetch' | 'resolve'>> & {
  webSearchFetch?: typeof globalThis.fetch;
};

/** Owns asynchronous HTTP work. The actor alone grants release and commits outcomes. */
export class NetworkCoordinator {
  static isIntegrationWrite(method: string): boolean {
    return [
      'desktop.configureWebSearch',
      'desktop.saveMcpServer',
      'desktop.disableMcpServer',
      'desktop.refreshMcpServer',
      'desktop.authorizeMcpServer',
      'desktop.cancelMcpAuthorization',
      'desktop.openMcpApp',
      'desktop.closeMcpApp',
      'desktop.manageExtensions',
      'desktop.manageSkills',
      'desktop.agentMd',
      'desktop.globalMemory',
      'desktop.stageVideo',
      'desktop.stageVideoPart',
      'desktop.changeMcpGrant',
      'desktop.savePaper',
      'desktop.checkPaper',
      'desktop.attachPaperPdf',
    ].includes(method);
  }

  private readonly jobs = new Map<string, NetworkJob>();
  private readonly fetcher: NetworkFetcher;
  private readonly artifacts: ArtifactStore;
  readonly webSearchSettings: WebSearchSettingsService;
  readonly webSearch: WebSearchExecutionPort;
  readonly mcp: McpManagement;
  readonly papers: PaperService;
  readonly mcpApps: McpAppHost;
  readonly videos = new VideoUploads();
  get toolPorts() {
    return {
      webSearch: this.webSearch,
      mcp: this.mcp,
      providerTransport: this.providerTransport.bind(this),
      lifecycle: (event: LifecycleEvent, signal?: AbortSignal) =>
        runLifecycleHooks(this.ports, this.artifacts, event, signal),
    };
  }

  providerTransport(config: Readonly<ConnectionConfig>, taskId?: string) {
    return extensionProviderTransport(this.ports, this.artifacts, config, taskId);
  }

  stageVideo(raw: unknown) {
    return stageVideo(this.ports, this.artifacts, this.videos.take(raw));
  }
  private stopping = false;
  constructor(
    private readonly ports: NetworkPorts,
    dataDir: string,
    dependencies: NetworkDependencies = {},
    vault = new CredentialVault(dataDir),
  ) {
    this.artifacts = new ArtifactStore(dataDir);
    this.webSearchSettings = new WebSearchSettingsService(ports, vault);
    this.papers = new PaperService(ports, dataDir, this.artifacts, dependencies);
    this.mcp = new McpManagement(
      ports,
      vault,
      new ExtensionToolHost(ports, this.artifacts),
      this.papers,
    );
    this.mcpApps = new McpAppHost(ports, this.mcp, this.artifacts);
    this.webSearch = {
      credential: (reference) => vault.get(reference),
      searchExa: (input, signal) => searchExaWeb(input, signal, dependencies.webSearchFetch),
      ...(dependencies.webSearchFetch ? { fetch: dependencies.webSearchFetch } : {}),
    };
    this.fetcher = new NetworkFetcher({
      artifacts: this.artifacts,
      fetch: dependencies.fetch ?? fetchAuthorizedHttps,
      resolve:
        dependencies.resolve ??
        (async (host) => (await lookup(host, { all: true })).map((entry) => entry.address)),
    });
  }
  async changeGrant(
    method: 'desktop.enableUserNetwork' | 'desktop.revokeUserNetwork',
    raw: unknown,
    identity: { id: string; hash: string },
  ): Promise<UserNetworkView> {
    const enabling = method === 'desktop.enableUserNetwork';
    const input = enabling
      ? EnableNetworkInputSchema.parse(raw)
      : RevokeNetworkInputSchema.parse(raw);
    let view: UserNetworkView;
    try {
      const reply = await this.ports.request<{ result: UserNetworkView }>(
        enabling ? 'control.userEnableNetwork' : 'control.userRevokeNetwork',
        { ...identity, input },
      );
      view = reply.result;
    } catch (error) {
      const prior = await this.ports
        .request<{ found: false } | { found: true; result: UserNetworkView }>(
          'control.receipt',
          identity,
        )
        .catch(() => ({ found: false as const }));
      if (!prior.found) throw error;
      view = prior.result;
    }
    this.abortTask(input.taskId);
    this.ports.changed();
    return view;
  }
  start(raw: unknown): Promise<NetFetchRecord> {
    if (this.stopping)
      return Promise.reject(new HoraeError('SERVICE_STOPPING', 'Network admission is closed'));
    const parsed = RunNetFetchInputSchema.parse(raw);
    const input = { ...parsed, operationId: parsed.operationId ?? randomUUID() };
    const hash = canonicalJson({
      taskId: input.taskId,
      url: input.url,
      maxBytes: input.maxBytes ?? NET_LIMITS.bytes,
      timeoutMs: input.timeoutMs ?? NET_LIMITS.timeoutMs,
    });
    const existing = this.jobs.get(input.operationId);
    if (existing)
      return existing.hash === hash
        ? existing.work
        : Promise.reject(
            new HoraeError('NET_INPUT_CONFLICT', 'Network identity has different input'),
          );
    const controller = new AbortController();
    const work = Promise.resolve()
      .then(() => this.execute(input, controller.signal))
      .finally(() => {
        this.jobs.delete(input.operationId);
        this.ports.changed();
      });
    this.jobs.set(input.operationId, { taskId: input.taskId, hash, controller, work });
    return work;
  }
  private result(attempt: NetFetchAttempt): NetFetchRecord {
    if (attempt.state === 'SUCCEEDED' && attempt.result) return attempt.result;
    throw new HoraeError(
      attempt.state === 'STALE' ? 'NET_SCOPE_CHANGED' : 'NET_RESULT_UNKNOWN',
      `Network attempt ${attempt.id}: ${attempt.reason ?? attempt.state}`,
    );
  }
  private async settle(input: NetFetchSettlement): Promise<NetFetchAttempt> {
    try {
      return await this.ports.request<NetFetchAttempt>('network.settle', input);
    } catch (error) {
      // Lost ACKs are resolved by the original identity, never another HTTP request.
      const observed = await this.ports
        .request<NetFetchAttempt>('network.inspect', { id: input.id })
        .catch(() => null);
      const expected = createHash('sha256').update(canonicalJson(input.outcome)).digest('hex');
      if (observed?.settlementHash === expected && observed.dispatchToken === input.token)
        return observed;
      if (observed?.state === 'RELEASED' && observed.dispatchToken === input.token)
        return this.ports.request('network.settle', input);
      throw error;
    }
  }
  private async execute(
    input: ReturnType<typeof RunNetFetchInputSchema.parse> & { operationId: string },
    signal: AbortSignal,
  ): Promise<NetFetchRecord> {
    const prepared = await this.ports.request<NetFetchAdmission>('network.prepare', input);
    if (prepared.record) return prepared.record;
    const attempt = prepared.attempt!;
    if (attempt.state !== 'PREPARED') return this.result(attempt);
    signal.throwIfAborted();
    const token = randomUUID();
    let release: NetFetchRelease;
    try {
      release = await this.ports.request('network.release', { id: attempt.id, token });
    } catch (error) {
      // No HTTP was started, but a release may have committed. Conservatively seal its identity.
      await this.settle({
        id: attempt.id,
        token,
        outcome: { kind: 'UNKNOWN', reason: 'RELEASE_ACK_LOST' },
      }).catch(() => {});
      throw error;
    }
    if (!release.released) return this.result(release.attempt);
    let outcome: NetFetchSettlement['outcome'];
    try {
      signal.throwIfAborted();
      outcome = {
        kind: 'RESULT',
        result: await this.fetcher.fetch(attempt.request, attempt.domains, signal),
      };
    } catch (error) {
      const reason = signal.aborted
        ? 'EXECUTION_CANCELLED'
        : error instanceof HoraeError
          ? error.code
          : 'NET_EXECUTION_FAILED';
      outcome = { kind: 'UNKNOWN', reason };
    }
    return this.result(await this.settle({ id: attempt.id, token, outcome }));
  }
  abortTask(taskId: string): void {
    for (const job of this.jobs.values()) if (job.taskId === taskId) job.controller.abort();
  }
  stopAdmitting(): void {
    this.stopping = true;
    this.mcp.stopAdmitting();
    this.papers.stop();
    this.mcpApps.stopAdmitting();
    this.videos.clear();
    for (const job of this.jobs.values()) job.controller.abort();
  }
  async drain(): Promise<void> {
    await this.mcpApps.drain();
    await this.mcp.drain();
    await this.papers.drain();
    while (this.jobs.size) await Promise.allSettled([...this.jobs.values()].map((job) => job.work));
    if (this.stopping) this.artifacts.close();
  }
}
