import * as pools from './resource-chat-snapshot.js';
import { createHash, randomInt } from 'node:crypto';
import { plainOpenAI } from '../../contracts/src/model-backend.js';
import { resourceRoleIssue, supportsEmbedding } from '../../contracts/src/resource-eligibility.js';
import { directChatModel } from '../../contracts/src/chat-models.js';
import { modelRecommendation } from '../../contracts/src/model-recommendation.js';
import { legacyModelEntry } from './legacy-model-entry.js';
import { readResourceCredential, resourceIds, sameEmbeddingSpace } from './resource-credential.js';
import { canonicalJson, HoraeError, type Operation } from '../../contracts/src/index.js';
import { ConnectionRecordSchema, type ConnectionRecord } from '../../contracts/src/connections.js';
import { CollaborationSlotSchema } from '../../contracts/src/collaboration.js';
import { createCallProfile } from '../../contracts/src/pricing.js';
import {
  modelParameterIssue,
  resolveModelParameters,
} from '../../contracts/src/model-parameters.js';
import { OFFICIAL_ENDPOINTS } from '../../providers/src/types.js';
import { estimateReservation } from '../../providers/src/billing.js';
import {
  ResourceRoleSchema,
  SaveModelEntryInputSchema,
  SaveRolePoolInputSchema,
  SaveResourcePreferencesInputSchema,
  ResourcePreferenceFieldsSchema,
  ultraPinKeys,
  ImportModelEntriesInputSchema,
  ResourceDeleteInputSchema,
  type ApiConnectionRecord,
  type ModelEntry,
  type RolePool,
  type ResourcePreferences,
  type ModelResourceCatalog,
  type TaskResourceSnapshot,
  type FrozenResourceCandidate,
  type RouteDecision,
  type ResourceRole,
  type ResourceBindingReference,
  type CredentialLease,
} from '../../contracts/src/model-resources.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { accountCapacity } from './resource-quota.js';
import {
  findActiveModel,
  readActiveConnections,
  readModelResourceCatalog,
  resourceCatalogRevision,
  resourcePool,
  resourcePreferences,
} from './resource-catalog-read.js';

const hash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
function fail(code: string): never {
  throw new HoraeError(code, code);
}
const normalized = (s: string) => new URL(s).href.replace(/\/$/, '');
const roleShapes = { EMBEDDING: 'embedding-v1', VISION: 'vision-text-v1' } as const;
/** Actor-owned resources. No plaintext credential ever enters this authority. */
export class ModelResourceAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  private revision() {
    return resourceCatalogRevision(this.store);
  }
  private changed(type: string, detail: unknown) {
    this.store.putRecord('resource-catalog', 'current', { revision: this.revision() + 1 });
    this.store.appendEvent({ taskId: null, type, payload: detail });
  }
  api(id: string) {
    return this.store.getRecord<ApiConnectionRecord>('resource-api', id) ?? null;
  }
  model(id: string) {
    return this.store.getRecord<ModelEntry>('resource-model', id) ?? null;
  }
  pool(role: ResourceRole): RolePool {
    return resourcePool(this.store, role);
  }
  /**
   * One-time product migration for the conversation loop.
   *
   * Saved preferences have no provenance: an explicit false is indistinguishable
   * from an old default. Preserve saved values; missing values use the schema's
   * current defaults. Publish model capability updates and the marker atomically.
   */
  ensureConversationDefaults(): void {
    this.store.transaction(() => {
      const marker = 'workspace-edits-default-on-20261108';
      if (this.store.getRecord('resource-migration', marker)) return;
      /*
       * Existing model entries predate the nativeTools capability. Mark only those
       * unset entries: a model the person explicitly kept on the text protocol stays
       * there, and fresh installs keep the schema's own default.
       */
      for (const model of this.store.listRecords<ModelEntry>('resource-model')) {
        if (model.deleted || model.capabilities.nativeTools !== undefined) continue;
        this.store.putRecord('resource-model', model.id, {
          ...model,
          capabilities: { ...model.capabilities, nativeTools: true },
          revision: model.revision + 1,
        });
      }
      this.store.putRecord('resource-migration', marker, {
        id: marker,
        appliedAt: new Date().toISOString(),
        workspaceEdits: this.preferences().workspaceEdits,
      });
    });
  }
  preferences(): ResourcePreferences {
    return resourcePreferences(this.store);
  }
  catalog(): ModelResourceCatalog {
    return readModelResourceCatalog(this.store);
  }
  saveApi(record: ApiConnectionRecord, expectedRevision: number | null) {
    this.writeApi(record, expectedRevision);
    return this.catalog();
  }
  private writeApi(record: ApiConnectionRecord, expectedRevision: number | null) {
    const old = this.api(record.id);
    if (
      (old?.revision ?? null) !== expectedRevision ||
      record.revision !== (old?.revision ?? 0) + 1
    )
      fail('RESOURCE_VERSION_CONFLICT');
    if (
      old &&
      (old.provider !== record.provider ||
        normalized(old.endpoint) !== normalized(record.endpoint) ||
        (!(
          plainOpenAI(record.provider, old.backend) && plainOpenAI(record.provider, record.backend)
        ) &&
          canonicalJson(old.backend ?? null) !== canonicalJson(record.backend ?? null)))
    )
      fail('API_IDENTITY_CHANGE_REQUIRES_NEW_CONNECTION');
    if (old && old.quotaGroupId !== record.quotaGroupId)
      fail('API_IDENTITY_CHANGE_REQUIRES_NEW_CONNECTION');
    if (old?.deleted && !record.deleted) fail('RESOURCE_REVOKED');
    if (
      !Number.isSafeInteger(record.credentialGeneration) ||
      record.credentialGeneration < 1 ||
      (old &&
        record.credentialGeneration !==
          old.credentialGeneration + (record.credentialRef === old.credentialRef ? 0 : 1))
    )
      fail('CREDENTIAL_GENERATION_INVALID');
    const group = this.store
      .listRecords<ApiConnectionRecord>('resource-api')
      .filter((a) => a.id !== record.id && !a.deleted && a.quotaGroupId === record.quotaGroupId);
    // Joining an existing account inherits its limits. Editing an existing
    // member changes the shared limits and invalidates every sibling editor's
    // CAS revision in this same actor transaction; issued releases stay intact.
    if (!old && group.length) record = { ...record, quota: { ...group[0]!.quota } };
    const quotaChanged = !!old && canonicalJson(old.quota) !== canonicalJson(record.quota);
    if (quotaChanged)
      for (const member of group) {
        const updated = { ...member, revision: member.revision + 1, quota: { ...record.quota } };
        this.store.putRecord('resource-api', member.id, updated);
        this.store.putRecord('resource-api-history', `${member.id}:${updated.revision}`, updated);
      }
    this.store.putRecord('resource-api', record.id, record);
    this.store.putRecord('resource-api-history', `${record.id}:${record.revision}`, record);
    if (old)
      for (const model of this.store.listRecords<ModelEntry>('resource-model')) {
        if (model.apiConnectionId === record.id && !model.deleted)
          this.store.putRecord('resource-model', model.id, { ...model, verification: 'UNTESTED' });
      }
    if (record.credentialRef)
      this.store.putRecord('resource-credential', `${record.id}:${record.credentialGeneration}`, {
        apiConnectionId: record.id,
        credentialGeneration: record.credentialGeneration,
        credentialRef: record.credentialRef,
        quotaGroupId: record.quotaGroupId,
      });
    for (const binding of this.store.listRecords<
      ResourceBindingReference & { connectionId: string; connectionRevision: number }
    >('resource-binding')) {
      if (binding.apiConnectionId !== record.id) continue;
      const connection = this.store.getRecord<ConnectionRecord>('connection', binding.connectionId);
      if (connection && connection.revision === binding.connectionRevision)
        this.store.putRecord('connection', connection.id, {
          ...connection,
          credentialRef: record.credentialRef,
          deleted: record.deleted || !record.enabled,
        });
    }
    this.changed('ApiConnectionSaved', {
      id: record.id,
      revision: record.revision,
      credentialGeneration: record.credentialGeneration,
      quotaGroupId: record.quotaGroupId,
      sharedQuotaUpdated: quotaChanged ? group.map((member) => member.id) : [],
    });
  }
  deleteApi(raw: unknown) {
    const i = ResourceDeleteInputSchema.parse(raw),
      old = this.api(i.id);
    if (!old || old.deleted) fail('RESOURCE_NOT_FOUND');
    if (old.revision !== i.expectedRevision) fail('RESOURCE_VERSION_CONFLICT');
    return this.saveApi(
      { ...old, revision: old.revision + 1, enabled: false, deleted: true },
      old.revision,
    );
  }
  saveModel(raw: unknown, generatedId?: string) {
    this.writeModel(raw, generatedId);
    return this.catalog();
  }
  private writeModel(raw: unknown, generatedId?: string) {
    const i = SaveModelEntryInputSchema.parse(raw),
      id = i.id ?? generatedId ?? `model-${hash([i.apiConnectionId, i.model]).slice(0, 32)}`;
    const old = this.model(id),
      api = this.api(i.apiConnectionId);
    if (!api || api.deleted) fail('API_CONNECTION_UNAVAILABLE');
    if (i.capabilities.embedding?.sendInputType && !supportsEmbedding(api, true))
      fail('EMBEDDING_PROVIDER_UNSUPPORTED');
    if (old && (old.revision !== i.expectedRevision || old.deleted))
      fail('RESOURCE_VERSION_CONFLICT');
    if (!old && i.expectedRevision !== undefined) fail('RESOURCE_VERSION_CONFLICT');
    if (old && (old.apiConnectionId !== i.apiConnectionId || old.model !== i.model))
      fail('MODEL_IDENTITY_CHANGE_REQUIRES_NEW_ENTRY');
    const issue = modelParameterIssue(api.provider, i.parameters);
    if (
      issue ||
      (api.provider === 'anthropic' &&
        i.parameters?.thinking === 'enabled' &&
        (i.parameters.thinkingBudgetTokens ?? 2048) >= i.maxOutputTokens)
    )
      fail('INVALID_MODEL_PARAMETERS');
    for (const pool of this.store.listRecords<RolePool>('resource-pool')) {
      const member = pool.members.find((member) => member.modelEntryId === id);
      if (!member) continue;
      const effective = resolveModelParameters(i.parameters, member.parameters);
      if (
        modelParameterIssue(api.provider, effective) ||
        (api.provider === 'anthropic' &&
          effective.thinking === 'enabled' &&
          (effective.thinkingBudgetTokens ?? 2048) >= i.maxOutputTokens)
      )
        fail('INVALID_MODEL_PARAMETERS');
    }
    const { expectedRevision: _, ...fields } = i;
    const record: ModelEntry = {
      ...fields,
      version: 2,
      id,
      label: i.label ?? i.model,
      revision: (old?.revision ?? 0) + 1,
      deleted: false,
      verification: 'UNTESTED',
    };
    this.store.putRecord('resource-model', id, record);
    this.store.putRecord('resource-model-history', `${id}:${record.revision}`, record);
    this.changed('ModelEntrySaved', { id, revision: record.revision });
  }
  deleteModel(raw: unknown) {
    const i = ResourceDeleteInputSchema.parse(raw),
      old = this.model(i.id);
    if (!old || old.deleted) fail('RESOURCE_NOT_FOUND');
    if (old.revision !== i.expectedRevision) fail('RESOURCE_VERSION_CONFLICT');
    this.store.putRecord('resource-model', i.id, {
      ...old,
      deleted: true,
      enabled: false,
      revision: old.revision + 1,
    });
    this.changed('ModelEntryDeleted', { id: i.id });
    return this.catalog();
  }
  savePool(raw: unknown) {
    this.writePool(raw);
    return this.catalog();
  }
  private writePool(raw: unknown) {
    const i = SaveRolePoolInputSchema.parse(raw),
      old = this.pool(i.role);
    if (old.revision !== i.expectedRevision) fail('RESOURCE_VERSION_CONFLICT');
    for (const member of i.members) {
      const m = this.model(member.modelEntryId),
        a = m && this.api(m.apiConnectionId);
      const issue = resourceRoleIssue(i.role, m, a);
      if (issue) {
        // Keep stale rows removable one at a time, but do not add or promote an invalid member.
        const prior = old.members.find((row) => row.modelEntryId === member.modelEntryId);
        if (
          prior &&
          canonicalJson(prior) === canonicalJson(member) &&
          (i.defaultModelEntryId !== member.modelEntryId ||
            old.defaultModelEntryId === member.modelEntryId)
        )
          continue;
        fail('POOL_MEMBER_UNAVAILABLE');
      }
      if (!m || !a) fail('POOL_MEMBER_UNAVAILABLE');
      const parameters = resolveModelParameters(m.parameters, member.parameters);
      if (modelParameterIssue(a.provider, parameters)) fail('INVALID_MODEL_PARAMETERS');
      if (
        a.provider === 'anthropic' &&
        parameters.thinking === 'enabled' &&
        (parameters.thinkingBudgetTokens ?? 2048) >= m.maxOutputTokens
      )
        fail('INVALID_MODEL_PARAMETERS');
    }
    const { expectedRevision: _, ...fields } = i;
    this.store.putRecord('resource-pool', i.role, {
      ...fields,
      revision: old.revision + 1,
      enabled: true,
    });
    this.changed('RolePoolSaved', { role: i.role, revision: old.revision + 1 });
  }
  savePreferences(raw: unknown) {
    const { expectedRevision, addToRole, ...p } = SaveResourcePreferencesInputSchema.parse(raw);
    const previous = this.preferences();
    if (previous.revision !== expectedRevision) fail('RESOURCE_VERSION_CONFLICT');
    if (
      p.memoryProjectIds?.some((id) => {
        const project = this.store.getRecord<{ deletedAt?: string | null }>(
          'navigation-project',
          id,
        );
        return !project || !!project.deletedAt;
      })
    )
      fail('MEMORY_PROJECT_NOT_FOUND');
    if (addToRole) {
      const { role, expectedCatalogRevision } = addToRole;
      if (expectedCatalogRevision !== this.revision()) fail('RESOURCE_VERSION_CONFLICT');
      const modelEntryId = p[ultraPinKeys[role]];
      const pool = this.pool(role);
      if (p.strategy !== 'ULTRA' || !modelEntryId) fail('POOL_MEMBER_UNAVAILABLE');
      this.writePool({
        role,
        expectedRevision: pool.revision,
        members: [...pool.members, { modelEntryId }],
        defaultModelEntryId: pool.defaultModelEntryId ?? modelEntryId,
        strategy: pool.strategy,
      });
    }
    this.store.putRecord('resource-preferences', 'current', {
      ...p,
      extraReview: false,
      ...((p.reasoning ?? previous.reasoning)
        ? { reasoning: p.reasoning ?? previous.reasoning }
        : {}),
      revision: expectedRevision + 1,
    });
    this.changed('ResourcePreferencesSaved', { revision: expectedRevision + 1 });
    return this.catalog();
  }
  importModels(raw: unknown) {
    const i = ImportModelEntriesInputSchema.parse(raw),
      api = this.api(i.apiConnectionId);
    if (!api || api.deleted || api.revision !== i.expectedApiRevision)
      fail('RESOURCE_VERSION_CONFLICT');
    const ids: string[] = [];
    for (const model of new Set(i.models)) {
      let entry = findActiveModel(this.store, api.id, model);
      if (!entry) {
        this.writeModel({ apiConnectionId: api.id, model, ...modelRecommendation(api, model) });
        entry = this.model(`model-${hash([api.id, model]).slice(0, 32)}`)!;
      }
      ids.push(entry.id);
    }
    for (const role of new Set(i.roles)) {
      const old = this.pool(role),
        members = [...old.members];
      for (const modelEntryId of ids)
        if (!members.some((m) => m.modelEntryId === modelEntryId)) members.push({ modelEntryId });
      if (members.length !== old.members.length)
        this.writePool({
          role,
          expectedRevision: old.revision,
          members,
          defaultModelEntryId: old.defaultModelEntryId ?? ids[0],
          strategy: old.strategy,
        });
    }
    return this.catalog();
  }
  /** One legacy row becomes one API identity; never infer account equivalence. */
  migrateLegacy() {
    for (const c of readActiveConnections(this.store)) {
      if (c.deleted || this.store.getRecord('resource-binding', `${c.id}:${c.revision}`)) continue;
      const apiId = `legacy-api-${hash(c.id).slice(0, 24)}`,
        modelId = `legacy-model-${hash(c.id).slice(0, 24)}`;
      if (this.api(apiId)) continue;
      this.writeApi(
        {
          version: 2,
          id: apiId,
          revision: 1,
          label: c.label,
          provider: c.provider,
          endpoint: normalized(c.baseUrl ?? OFFICIAL_ENDPOINTS[c.provider]),
          credentialRef: c.credentialRef,
          credentialGeneration: 1,
          quotaGroupId: apiId,
          quota: { concurrency: 2 },
          enabled: true,
          deleted: false,
        },
        null,
      );
      this.writeModel({
        id: modelId,
        apiConnectionId: apiId,
        ...legacyModelEntry(c),
      });
      // Earlier V1 revisions were already invalidated. Migrating them would silently revive
      // obsolete recipients and could send the current key to an earlier endpoint.
      this.store.putRecord('resource-binding', `${c.id}:${c.revision}`, {
        apiConnectionId: apiId,
        apiRevision: 1,
        modelEntryId: modelId,
        modelRevision: 1,
        quotaGroupId: apiId,
        connectionId: c.id,
        connectionRevision: c.revision,
        legacy: true,
      });
    }
    return this.catalog();
  }
  legacySaved(c: ConnectionRecord) {
    const previous = this.binding(c.id, c.revision - 1);
    if (!previous) return;
    const oldApi = this.api(previous.apiConnectionId)!;
    if (c.deleted) {
      const model = this.model(previous.modelEntryId);
      if (model && !model.deleted)
        this.deleteModel({ id: model.id, expectedRevision: model.revision });
      return;
    }
    const same =
      oldApi.provider === c.provider &&
      normalized(oldApi.endpoint) === normalized(c.baseUrl ?? OFFICIAL_ENDPOINTS[c.provider]);
    const apiId = same ? oldApi.id : `legacy-api-${hash([c.id, c.revision]).slice(0, 24)}`;
    const api: ApiConnectionRecord = {
      ...oldApi,
      id: apiId,
      revision: same ? oldApi.revision + 1 : 1,
      label: c.label,
      provider: c.provider,
      endpoint: normalized(c.baseUrl ?? OFFICIAL_ENDPOINTS[c.provider]),
      credentialRef: c.credentialRef,
      credentialGeneration: same
        ? oldApi.credentialGeneration + (oldApi.credentialRef !== c.credentialRef ? 1 : 0)
        : 1,
      quotaGroupId: same ? oldApi.quotaGroupId : apiId,
      deleted: false,
      enabled: true,
    };
    this.writeApi(api, same ? oldApi.revision : null);
    const oldModel = this.model(previous.modelEntryId)!;
    const keepModel = same && oldModel.model === c.model;
    const modelId = keepModel
      ? oldModel.id
      : `legacy-model-${hash([c.id, c.revision]).slice(0, 24)}`;
    this.writeModel({
      id: modelId,
      ...(keepModel ? { expectedRevision: oldModel.revision } : {}),
      apiConnectionId: api.id,
      ...legacyModelEntry(
        c,
        keepModel ? oldModel : undefined,
        keepModel
          ? this.store.getRecord<ConnectionRecord>(
              'connection-history',
              `${c.id}:${c.revision - 1}`,
            )
          : undefined,
      ),
    });
    this.store.putRecord('resource-binding', `${c.id}:${c.revision}`, {
      apiConnectionId: api.id,
      apiRevision: api.revision,
      modelEntryId: modelId,
      modelRevision: this.model(modelId)!.revision,
      quotaGroupId: api.quotaGroupId,
      connectionId: c.id,
      connectionRevision: c.revision,
      legacy: true,
    });
  }
  materialize(
    modelId: string,
    overrides?: zParameters,
    textOnly: boolean | 'EMBEDDING' | 'VISION' = false,
  ): FrozenResourceCandidate {
    const m = this.model(modelId),
      a = m && this.api(m.apiConnectionId);
    if (!m || m.deleted || !a || a.deleted) fail('MODEL_ENTRY_UNAVAILABLE');
    const spec = m.capabilities.embedding;
    if (textOnly === 'EMBEDDING' && (!spec || !supportsEmbedding(a, spec.sendInputType)))
      fail('EMBEDDING_CAPABILITY_REQUIRED');
    if (textOnly === 'VISION' && !m.capabilities.vision) fail('VISION_CAPABILITY_REQUIRED');
    const requestShape = typeof textOnly === 'string' ? roleShapes[textOnly] : undefined;
    const parameters = resolveModelParameters(m.parameters, overrides);
    if (modelParameterIssue(a.provider, parameters)) fail('INVALID_MODEL_PARAMETERS');
    if (
      a.provider === 'anthropic' &&
      parameters.thinking === 'enabled' &&
      (parameters.thinkingBudgetTokens ?? 2048) >= m.maxOutputTokens
    )
      fail('INVALID_MODEL_PARAMETERS');
    const ref: ResourceBindingReference = {
      apiConnectionId: a.id,
      apiRevision: a.revision,
      modelEntryId: m.id,
      modelRevision: m.revision,
      quotaGroupId: a.quotaGroupId,
    };
    const consumerProfile = textOnly ? (requestShape ?? 'context-text-v1') : undefined;
    const { connectionId, priceProfileId } = resourceIds(ref, parameters, consumerProfile);
    const connection = ConnectionRecordSchema.parse({
      id: connectionId,
      label: m.label,
      provider: a.provider,
      model: m.model,
      revision: 1,
      baseUrl: a.endpoint,
      ...(a.backend ? { backend: a.backend } : {}),
      parameters,
      credentialRef: a.credentialRef,
      deleted: false,
      verification: m.verification,
    });
    this.store.putRecord('connection', connection.id, connection);
    this.store.putRecord('connection-history', `${connection.id}:1`, connection);
    this.store.putRecord('resource-binding', `${connection.id}:1`, {
      ...ref,
      connectionId,
      connectionRevision: 1,
    });
    const nativeTools =
      !textOnly && a.backend?.kind !== 'copilot' && m.capabilities.nativeTools === true;
    // Embeddings have input usage only. The common request contract reserves at least one token.
    const maxOutputTokens = textOnly === 'EMBEDDING' ? 1 : m.maxOutputTokens;
    const profile = createCallProfile({
      id: priceProfileId,
      provider: a.provider,
      model: m.model,
      maxOutputTokens,
      inputTokenCeiling: m.capabilities.contextTokens,
      nativeTools,
      ...(requestShape ? { requestShape } : {}),
    });
    const slot = CollaborationSlotSchema.parse({
      modelBinding: {
        provider: a.provider,
        model: m.model,
        revision: 1,
        connectionId,
        connectionRevision: 1,
        endpoint: normalized(a.endpoint),
        parameters,
        adapterProfile: profile.requestShape,
        priceProfileId: profile.id,
        priceProfileRevision: 1,
        priceProfileHash: estimateReservation(profile).profileHash,
      },
      priceProfile: profile,
      maxOutputTokens,
    });
    return {
      ...ref,
      label: m.label,
      slot,
      capabilities:
        a.backend?.kind === 'copilot'
          ? { ...m.capabilities, nativeTools: false, vision: false }
          : m.capabilities,
    };
  }
  snapshot(taskId: string) {
    const snapshot = this.store.getRecord<TaskResourceSnapshot>('task-resources', taskId);
    if (!snapshot) return null;
    const { artifactHash, ...body } = snapshot;
    if (
      snapshot.taskId !== taskId ||
      this.artifacts.read(artifactHash).toString('utf8') !== canonicalJson(body)
    )
      fail('RESOURCE_SNAPSHOT_CHANGED');
    return snapshot;
  }
  refreshTask(taskId: string, expectedCatalogRevision: number) {
    const previous = this.snapshot(taskId) ?? fail('RESOURCE_SNAPSHOT_REQUIRED');
    return this.freezeTask(taskId, expectedCatalogRevision, previous.preferences, true);
  }
  freezeTask(
    taskId: string,
    expectedCatalogRevision?: number,
    overrides: Partial<ResourcePreferences> = {},
    refresh = false,
  ) {
    if (!refresh && this.snapshot(taskId)) return this.snapshot(taskId)!;
    if (expectedCatalogRevision !== undefined && expectedCatalogRevision !== this.revision())
      fail('RESOURCE_VERSION_CONFLICT');
    const base = this.preferences();
    const { revision: _revision, ...settings } = { ...base, ...overrides };
    if (refresh) {
      // Snapshots from before executor selection must not inherit pins from newer chats.
      if (overrides.ultraLargeModelEntryId === undefined) delete settings.ultraLargeModelEntryId;
      if (overrides.ultraSmallModelEntryId === undefined) delete settings.ultraSmallModelEntryId;
    }
    const { expectedRevision: _, ...preferences } = ResourcePreferenceFieldsSchema.parse({
      ...settings,
      extraReview: false,
      expectedRevision: base.revision,
    });
    const chosen =
      preferences.strategy === 'SINGLE'
        ? directChatModel(this.catalog(), { ...preferences, revision: base.revision })
        : undefined;
    const body = {
      version: 2 as const,
      taskId,
      revision: (this.snapshot(taskId)?.revision ?? 0) + 1,
      catalogRevision: this.revision(),
      preferences: {
        ...preferences,
        revision: base.revision,
        pinnedModelEntryId: chosen?.id ?? preferences.pinnedModelEntryId,
      },
      ...(chosen && { directChatModelId: chosen.id }),
      pools: ResourceRoleSchema.options.map((role) =>
        pools.freezeTaskPool(this, role, preferences, chosen?.id),
      ),
    };
    return pools.storeTaskSnapshot(this.store, this.artifacts, body);
  }
  available(c: FrozenResourceCandidate) {
    const profile = c.slot.modelBinding.adapterProfile;
    const role =
      profile === 'embedding-v1' ? 'EMBEDDING' : profile === 'vision-text-v1' ? 'VISION' : 'CHAT';
    const model = this.model(c.modelEntryId);
    if (resourceRoleIssue(role, model, this.api(c.apiConnectionId))) return false;
    return (
      role !== 'EMBEDDING' ||
      sameEmbeddingSpace(c.capabilities?.embedding, model?.capabilities.embedding)
    );
  }
  route(
    i: {
      taskId: string;
      scopeId: string;
      epoch: number;
      role: ResourceRole;
      pinnedModelEntryId?: string | null;
      requestedModelEntryId?: string;
    },
    { checkAccountCapacity = true }: { checkAccountCapacity?: boolean } = {},
  ) {
    const snapshot = this.snapshot(i.taskId) ?? fail('RESOURCE_SNAPSHOT_REQUIRED');
    const id = `route-${hash([i.taskId, i.scopeId, i.epoch, i.role]).slice(0, 48)}`;
    const old = this.store.getRecord<RouteDecision>('resource-route', id);
    if (old) {
      const original = JSON.parse(this.artifacts.read(old.snapshotHash).toString('utf8')) as Omit<
        TaskResourceSnapshot,
        'artifactHash'
      >;
      const prior = original.pools.find((p) => p.role === i.role);
      const frozen =
        prior && pools.routeMembers(prior).find((m) => m.modelEntryId === old.modelEntryId);
      if (
        old.id !== id ||
        old.taskId !== i.taskId ||
        old.scopeId !== i.scopeId ||
        old.epoch !== i.epoch ||
        old.role !== i.role ||
        original.taskId !== i.taskId ||
        !frozen ||
        canonicalJson(frozen) !== canonicalJson(old.candidate)
      )
        fail('RESOURCE_ROUTE_CHANGED');
      if (
        (i.pinnedModelEntryId || i.requestedModelEntryId) &&
        old.modelEntryId !== (i.pinnedModelEntryId || i.requestedModelEntryId)
      )
        fail('ROUTE_ALREADY_COMMITTED');
      if (i.role === 'EMBEDDING' && !pools.currentEmbedding(this, old.candidate))
        fail('RESOURCE_REVOKED');
      return old;
    }
    const pool = snapshot.pools.find((p) => p.role === i.role) ?? fail('ROLE_POOL_UNAVAILABLE');
    const direct =
      snapshot.preferences.strategy === 'SINGLE' &&
      i.role === snapshot.preferences.executorPool &&
      i.scopeId === 'root'
        ? snapshot.directChatModelId
        : undefined;
    const authorized = pools.authorizedMembers(this, pool, direct);
    const selectedId = i.pinnedModelEntryId ?? i.requestedModelEntryId;
    if (selectedId && !authorized.some((candidate) => candidate.modelEntryId === selectedId))
      fail('LOCKED_MODEL_UNAVAILABLE');
    const members = checkAccountCapacity
      ? authorized.filter(
          (candidate) =>
            accountCapacity(
              this.store,
              this.api(candidate.apiConnectionId)!,
              candidate.slot.maxOutputTokens,
            ) === null,
        )
      : authorized;
    if (
      authorized.length &&
      (!members.length ||
        (selectedId && !members.some((candidate) => candidate.modelEntryId === selectedId)))
    )
      fail('MODEL_ACCOUNT_BUSY');
    let candidate: FrozenResourceCandidate | undefined, reason: RouteDecision['reason'];
    if (selectedId) {
      candidate = members.find((m) => m.modelEntryId === selectedId);
      reason = i.pinnedModelEntryId ? 'PINNED' : 'COMMANDER';
    } else if (pool.strategy === 'RANDOM') {
      candidate = members.length ? members[randomInt(members.length)] : undefined;
      reason = 'RANDOM';
    } else {
      candidate = members.find((m) => m.modelEntryId === pool.defaultModelEntryId) ?? members[0];
      reason = 'DEFAULT';
    }
    if (!candidate) fail(selectedId ? 'LOCKED_MODEL_UNAVAILABLE' : 'ROLE_POOL_UNAVAILABLE');
    const decision: RouteDecision = {
      version: 2,
      id,
      taskId: i.taskId,
      scopeId: i.scopeId,
      epoch: i.epoch,
      role: i.role,
      snapshotHash: snapshot.artifactHash,
      modelEntryId: candidate.modelEntryId,
      reason,
      candidate,
    };
    this.store.putRecord('resource-route', id, decision);
    this.store.appendEvent({
      taskId: i.taskId,
      type: 'ModelRouteCommitted',
      payload: {
        id,
        scopeId: i.scopeId,
        epoch: i.epoch,
        role: i.role,
        modelEntryId: candidate.modelEntryId,
        reason,
      },
    });
    return decision;
  }
  binding(connectionId: string, revision: number) {
    return (
      this.store.getRecord<ResourceBindingReference>(
        'resource-binding',
        `${connectionId}:${revision}`,
      ) ?? null
    );
  }
  credential(connectionId: string, revision: number): CredentialLease | null {
    return readResourceCredential(
      this.store,
      this.binding(connectionId, revision),
      connectionId,
      revision,
    );
  }
  connection(connectionId: string, revision?: number): ConnectionRecord | null {
    const current = this.store.getRecord<ConnectionRecord>('connection', connectionId);
    const c =
      revision && current?.revision !== revision && this.binding(connectionId, revision)
        ? this.store.getRecord<ConnectionRecord>(
            'connection-history',
            `${connectionId}:${revision}`,
          )
        : current;
    if (!c) return null;
    const lease = this.credential(c.id, c.revision);
    return lease ? { ...c, credentialRef: lease.credentialRef, deleted: false } : c;
  }
  markTest(modelId: string, revision: number, ok: boolean) {
    const m = this.model(modelId);
    if (!m || m.deleted || m.revision !== revision) return;
    this.store.putRecord('resource-model', m.id, {
      ...m,
      verification: ok ? 'VERIFIED' : 'FAILED',
    });
  }
  referencedCredential(ref: string) {
    if (
      this.store
        .listRecords<ApiConnectionRecord>('resource-api')
        .some((a) => !a.deleted && a.credentialRef === ref)
    )
      return true;
    if (
      this.store
        .listRecords<ConnectionRecord>('connection')
        .some(
          (connection) =>
            !connection.deleted &&
            connection.credentialRef === ref &&
            !this.binding(connection.id, connection.revision),
        )
    )
      return true;
    const generations = this.store
      .listRecords<CredentialLease>('resource-credential')
      .filter((c) => c.credentialRef === ref);
    return this.store
      .listRecords<{
        operationId: string;
        apiConnectionId: string;
        credentialGeneration: number;
        external?: boolean;
        settled?: boolean;
      }>('resource-release')
      .some(
        (r) =>
          generations.some(
            (g) =>
              g.apiConnectionId === r.apiConnectionId &&
              g.credentialGeneration === r.credentialGeneration,
          ) &&
          (r.external
            ? !r.settled
            : ['DISPATCHED', 'UNKNOWN'].includes(
                this.store.getRecord<Operation>('operation', r.operationId)?.status ?? 'UNKNOWN',
              )),
      );
  }
  retiredCredentials() {
    return [
      ...new Set(
        this.store.listRecords<CredentialLease>('resource-credential').map((c) => c.credentialRef),
      ),
    ].filter((ref): ref is string => ref !== null && !this.referencedCredential(ref));
  }
}
type zParameters = import('../../contracts/src/model-parameters.js').ModelParameters;
