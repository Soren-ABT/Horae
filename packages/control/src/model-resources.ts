import { randomUUID } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/index.js';
import { backendUsesVault, plainOpenAI } from '../../contracts/src/model-backend.js';
import {
  SaveApiConnectionInputSchema,
  SaveModelEntryInputSchema,
  SaveRolePoolInputSchema,
  SaveResourcePreferencesInputSchema,
  ResourceDeleteInputSchema,
  ImportModelEntriesInputSchema,
  FetchModelCatalogInputSchema,
  TestModelEntryInputSchema,
  type ApiConnectionRecord,
  type ModelEntry,
  type ModelResourceCatalog,
  type FrozenResourceCandidate,
  type CredentialLease,
  type ModelCatalogResult,
} from '../../contracts/src/model-resources.js';
import type { ConnectionConfig } from '../../providers/src/types.js';
import type { KernelClient } from '../../kernel/src/index.js';
import type { CredentialVault } from './vault.js';
import type { ConnectionProbeCoordinator } from './connection-probe.js';
import { backendModels } from './backend-catalog.js';
type Identity = { id: string; hash: string };
export const resourceMutations = [
  'saveApiConnection',
  'deleteApiConnection',
  'saveModelEntry',
  'deleteModelEntry',
  'importModelEntries',
  'saveRolePool',
  'saveResourcePreferences',
];
export const resourceMethods = new Set([
  'initializeModelResources',
  'listModelResources',
  ...resourceMutations,
  'fetchModelCatalog',
  'testModelEntry',
  'cancelModelEntryTest',
]);
/** Control-plane I/O only. Configuration mutation and route decisions remain in the actor. */
export class ModelResourceService {
  private readonly activeTests = new Map<
    string,
    {
      modelEntryId: string;
      modelRevision: number;
      apiConnectionId: string;
      apiRevision: number;
      connectionId: string;
      connectionRevision: number;
    }
  >();
  constructor(
    private client: KernelClient,
    private vault: CredentialVault,
    private probes: ConnectionProbeCoordinator,
    private available: () => boolean,
    private changed: () => void,
    private fetcher: typeof fetch = fetch,
  ) {}
  call<T>(operation: string, input?: unknown): Promise<T> {
    return this.client.request('resources.command', { operation, input });
  }
  private async mutate(operation: string, input: unknown, control: Identity) {
    const result = await this.client.request<{ result: ModelResourceCatalog; applied: boolean }>(
      'resources.command',
      { operation, input, control },
    );
    this.changed();
    return result.result;
  }
  async credential(config: Pick<ConnectionConfig, 'id' | 'revision'>) {
    const lease = await this.call<CredentialLease | null>('credential', {
      connectionId: config.id,
      revision: config.revision,
    });
    if (!lease) return null;
    const { credentialRef, ...identity } = lease;
    return {
      apiKey: credentialRef ? await this.vault.get(credentialRef) : 'horae-local-backend',
      lease: identity,
    };
  }
  async handle(method: string, raw: unknown, identity?: Identity): Promise<unknown> {
    switch (method) {
      case 'listModelResources':
        return this.call<ModelResourceCatalog>('catalog');
      case 'initializeModelResources': {
        const catalog = await this.call<ModelResourceCatalog>('initialize');
        for (const ref of await this.call<string[]>('credential.retired')) this.vault.remove(ref);
        return catalog;
      }
      case 'saveApiConnection':
        return this.saveApiConnection(raw, identity!);
      case 'deleteApiConnection': {
        const input = ResourceDeleteInputSchema.parse(raw),
          old = await this.call<ApiConnectionRecord | null>('api', input.id);
        const result = await this.mutate('api.delete', input, identity!);
        for (const test of this.activeTests.values())
          if (test.apiConnectionId === input.id)
            this.probes.cancel(
              { connectionId: test.connectionId, expectedRevision: test.connectionRevision },
              'CONNECTION_CHANGED',
            );
        if (
          old?.credentialRef &&
          !(await this.call<boolean>('credential.referenced', old.credentialRef))
        )
          this.vault.remove(old.credentialRef);
        return result;
      }
      case 'saveModelEntry': {
        const input = SaveModelEntryInputSchema.parse(raw);
        const result = await this.mutate('model.save', input, identity!);
        for (const test of this.activeTests.values())
          if (
            test.modelEntryId === input.id &&
            test.modelRevision !== result.models.find((m) => m.id === input.id)?.revision
          )
            this.probes.cancel(
              { connectionId: test.connectionId, expectedRevision: test.connectionRevision },
              'CONNECTION_CHANGED',
            );
        return result;
      }
      case 'deleteModelEntry': {
        const input = ResourceDeleteInputSchema.parse(raw);
        const result = await this.mutate('model.delete', input, identity!);
        for (const test of this.activeTests.values())
          if (test.modelEntryId === input.id)
            this.probes.cancel(
              { connectionId: test.connectionId, expectedRevision: test.connectionRevision },
              'CONNECTION_CHANGED',
            );
        return result;
      }
      case 'importModelEntries':
        return this.mutate('model.import', ImportModelEntriesInputSchema.parse(raw), identity!);
      case 'saveRolePool':
        return this.mutate('pool.save', SaveRolePoolInputSchema.parse(raw), identity!);
      case 'saveResourcePreferences':
        return this.mutate(
          'preferences.save',
          SaveResourcePreferencesInputSchema.parse(raw),
          identity!,
        );
      case 'fetchModelCatalog':
        return this.catalog(raw);
      case 'testModelEntry': {
        const i = TestModelEntryInputSchema.parse(raw),
          m = await this.call<ModelEntry | null>('model', i.modelEntryId);
        if (!m || m.deleted || m.revision !== i.expectedRevision)
          throw new Error('RESOURCE_VERSION_CONFLICT');
        const candidate = await this.call<FrozenResourceCandidate>('materialize', i);
        const b = candidate.slot.modelBinding;
        const embedding = candidate.capabilities?.embedding;
        if (
          candidate.modelEntryId !== m.id ||
          candidate.modelRevision !== m.revision ||
          candidate.apiConnectionId !== m.apiConnectionId ||
          (b.adapterProfile === 'embedding-v1') !== !!embedding
        )
          throw new Error('RESOURCE_VERSION_CONFLICT');
        const identity = {
          modelEntryId: i.modelEntryId,
          modelRevision: m.revision,
          apiConnectionId: candidate.apiConnectionId,
          apiRevision: candidate.apiRevision,
          connectionId: b.connectionId,
          connectionRevision: b.connectionRevision,
        };
        const testKey = JSON.stringify([i.modelEntryId, i.expectedRevision]);
        const prior = this.activeTests.get(testKey);
        if (prior && prior.connectionId !== identity.connectionId)
          this.probes.cancel(
            { connectionId: prior.connectionId, expectedRevision: prior.connectionRevision },
            'CONNECTION_CHANGED',
          );
        this.activeTests.set(testKey, identity);
        try {
          let result = await this.probes.test(
            { connectionId: b.connectionId, expectedRevision: b.connectionRevision },
            embedding,
          );
          const api = await this.call<ApiConnectionRecord | null>('api', candidate.apiConnectionId);
          if (!api || api.deleted || !api.enabled || api.revision !== candidate.apiRevision)
            result = { ...result, status: 'FAILED', code: 'CONNECTION_CHANGED' };
          else if (
            result.status === 'SUCCESS' ||
            (result.status === 'FAILED' && result.code !== 'ACCOUNT_BUSY')
          )
            await this.call('test.result', {
              modelEntryId: i.modelEntryId,
              revision: i.expectedRevision,
              apiConnectionId: api.id,
              apiRevision: api.revision,
              ok: result.status === 'SUCCESS',
            });
          this.changed();
          return { ...result, modelEntryId: i.modelEntryId, modelRevision: i.expectedRevision };
        } finally {
          if (this.activeTests.get(testKey) === identity) this.activeTests.delete(testKey);
        }
      }
      case 'cancelModelEntryTest': {
        const i = TestModelEntryInputSchema.parse(raw),
          test = this.activeTests.get(JSON.stringify([i.modelEntryId, i.expectedRevision]));
        if (test?.modelRevision === i.expectedRevision)
          this.probes.cancel({
            connectionId: test.connectionId,
            expectedRevision: test.connectionRevision,
          });
        return null;
      }
      default:
        throw new Error('UNKNOWN_RESOURCE_METHOD');
    }
  }
  private async saveApiConnection(raw: unknown, identity: Identity) {
    const i = SaveApiConnectionInputSchema.parse(raw);
    const id = i.id ?? randomUUID(),
      old = await this.call<ApiConnectionRecord | null>('api', id);
    const backend =
      i.openaiProtocol === 'responses'
        ? undefined
        : i.openaiProtocol === 'chat-completions'
          ? { kind: 'openai-chat' as const }
          : (i.backend ?? old?.backend);
    if (backendUsesVault(backend) && !this.available())
      throw new Error('NATIVE_CREDENTIAL_BOUNDARY_REQUIRED');
    if (!backendUsesVault(backend) && i.apiKey) throw new Error('MODEL_BACKEND_UNKEYED');
    if (old && (old.deleted || old.revision !== i.expectedRevision))
      throw new Error('RESOURCE_VERSION_CONFLICT');
    const endpoint = new URL(i.endpoint).href.replace(/\/$/, '');
    if (
      old &&
      (old.provider !== i.provider ||
        old.endpoint !== endpoint ||
        (!(plainOpenAI(i.provider, old.backend) && plainOpenAI(i.provider, backend)) &&
          canonicalJson(old.backend ?? null) !== canonicalJson(backend ?? null)))
    )
      throw new Error('API_IDENTITY_CHANGE_REQUIRES_NEW_CONNECTION');
    let newReference: string | undefined;
    try {
      if (i.apiKey) newReference = await this.vault.put(i.apiKey);
      const record: ApiConnectionRecord = {
        version: 2,
        id,
        revision: (old?.revision ?? 0) + 1,
        label: i.label,
        provider: i.provider,
        endpoint,
        ...(backend ? { backend } : {}),
        credentialRef: newReference ?? old?.credentialRef ?? null,
        credentialGeneration: (old?.credentialGeneration ?? 0) + (newReference || !old ? 1 : 0),
        quotaGroupId: i.quotaGroupId ?? old?.quotaGroupId ?? id,
        quota: i.quota,
        enabled: i.enabled,
        deleted: false,
      };
      const result = await this.mutate(
        'api.save',
        { record, expectedRevision: old?.revision ?? null },
        identity,
      );
      for (const test of this.activeTests.values())
        if (test.apiConnectionId === id && test.apiRevision !== record.revision)
          this.probes.cancel(
            { connectionId: test.connectionId, expectedRevision: test.connectionRevision },
            'CONNECTION_CHANGED',
          );
      for (const reference of [newReference, old?.credentialRef].filter(
        (ref): ref is string => !!ref,
      )) {
        try {
          if (!(await this.call<boolean>('credential.referenced', reference)))
            this.vault.remove(reference);
        } catch {
          /* keep ciphertext until authority is available */
        }
      }
      return result;
    } catch (error) {
      // A missing acknowledgement is not evidence that the ciphertext is unreferenced.
      if (newReference)
        try {
          if (!(await this.call<boolean>('credential.referenced', newReference)))
            this.vault.remove(newReference);
        } catch {
          /* retain for reconciliation */
        }
      throw error;
    }
  }

  private async catalog(raw: unknown): Promise<ModelCatalogResult> {
    const i = FetchModelCatalogInputSchema.parse(raw),
      a = await this.call<ApiConnectionRecord | null>('api', i.apiConnectionId);
    if (!a || a.deleted || !a.enabled || a.revision !== i.expectedRevision)
      throw new Error('RESOURCE_VERSION_CONFLICT');
    const base = { apiConnectionId: a.id, revision: a.revision, models: [] as string[] };
    if (a.backend && a.backend.kind !== 'openai-chat') {
      try {
        const key = backendUsesVault(a.backend) ? await this.vault.get(a.credentialRef ?? '') : '';
        const models = await backendModels(
          { ...a, backend: a.backend },
          key,
          this.client,
          this.fetcher,
          AbortSignal.timeout(10_000),
        );
        if ((await this.call<ApiConnectionRecord | null>('api', a.id))?.revision !== a.revision)
          throw new Error('CONNECTION_CHANGED');
        return { ...base, status: 'AVAILABLE', models: [...new Set(models)].slice(0, 1024) };
      } catch (error) {
        return {
          ...base,
          status: 'FAILED',
          code:
            error instanceof Error && /^[A-Z_]+$/u.test(error.message)
              ? error.message
              : 'CATALOG_UNAVAILABLE',
        };
      }
    }
    if (!this.available() || !a.credentialRef)
      return { ...base, status: 'FAILED', code: 'CREDENTIAL_UNAVAILABLE' };
    const controller = new AbortController(),
      timer = setTimeout(() => controller.abort(), 10000);
    try {
      const key = await this.vault.get(a.credentialRef);
      const suffix =
        a.provider === 'anthropic'
          ? '/v1/models'
          : a.provider === 'google'
            ? '/v1beta/models'
            : '/models';
      const endpoint = a.endpoint.replace(/\/$/, '');
      const path =
        (a.provider === 'google' && /\/v1(?:beta)?$/.test(endpoint)) ||
        (a.provider === 'anthropic' && /\/v1$/.test(endpoint))
          ? '/models'
          : suffix;
      const deepSeek =
        a.provider === 'anthropic' && endpoint === 'https://api.deepseek.com/anthropic';
      const headers: Record<string, string> =
        a.provider === 'google'
          ? { 'x-goog-api-key': key }
          : a.provider === 'anthropic' && !deepSeek
            ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
            : { Authorization: `Bearer ${key}` };
      const response = await this.fetcher(
        deepSeek ? 'https://api.deepseek.com/models' : endpoint + path,
        {
          method: 'GET',
          headers,
          signal: controller.signal,
          redirect: 'error',
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
        return {
          ...base,
          status: [404, 405, 501].includes(response.status) ? 'UNSUPPORTED' : 'FAILED',
          code:
            response.status === 401 || response.status === 403
              ? 'AUTHENTICATION'
              : 'CATALOG_UNAVAILABLE',
        };
      }
      const reader = response.body?.getReader();
      if (!reader) return { ...base, status: 'FAILED', code: 'EMPTY_RESPONSE' };
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > 2 * 1024 * 1024) throw new Error('CATALOG_TOO_LARGE');
          chunks.push(chunk.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        data?: Array<{ id?: string }>;
        models?: Array<{ name?: string }>;
      };
      const latest = await this.call<ApiConnectionRecord | null>('api', a.id);
      if (latest?.revision !== a.revision)
        return { ...base, status: 'FAILED', code: 'CONNECTION_CHANGED' };
      const ids =
        a.provider === 'google'
          ? data.models?.map((m) => m.name?.replace(/^models\//, ''))
          : data.data?.map((m) => m.id);
      return {
        ...base,
        status: 'AVAILABLE',
        models: [
          ...new Set(
            ids?.filter(
              (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200,
            ) ?? [],
          ),
        ].slice(0, 512),
      };
    } catch {
      return {
        ...base,
        status: 'FAILED',
        code: controller.signal.aborted ? 'TIMEOUT' : 'CATALOG_UNAVAILABLE',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
