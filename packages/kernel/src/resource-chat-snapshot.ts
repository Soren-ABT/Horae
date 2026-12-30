import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import { resourceRoleIssue } from '../../contracts/src/resource-eligibility.js';
import {
  ultraPinKeys,
  type FrozenResourceCandidate,
  type FrozenRolePool,
  type ResourcePreferences,
  type ResourceRole,
  type RolePool,
  type TaskResourceSnapshot,
} from '../../contracts/src/model-resources.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { ModelResourceAuthority } from './model-resources.js';
import { resourceCatalogRevision } from './resource-catalog-read.js';

/** A fixed embedding recipient may receive whole documents. Resolve it before
 * filtering for availability, including when reading older multi-member snapshots. */
export function routeMembers<T extends { modelEntryId: string }>(
  pool: Pick<RolePool, 'role' | 'strategy' | 'defaultModelEntryId'> & {
    enabled?: boolean;
    members: T[];
  },
): T[] {
  if (pool.role !== 'EMBEDDING') return pool.members;
  if (pool.enabled === false) return [];
  if (pool.strategy === 'RANDOM') return pool.members;
  if (!pool.defaultModelEntryId) return pool.members.length === 1 ? pool.members : [];
  return pool.members.filter((member) => member.modelEntryId === pool.defaultModelEntryId);
}

export function currentEmbedding(
  resources: ModelResourceAuthority,
  candidate: FrozenResourceCandidate,
) {
  return (
    resources.available(candidate) &&
    routeMembers(resources.pool('EMBEDDING')).some(
      (member) => member.modelEntryId === candidate.modelEntryId,
    )
  );
}

export function authorizedMembers(
  resources: ModelResourceAuthority,
  pool: FrozenRolePool,
  direct?: string,
) {
  const live = new Set(routeMembers(resources.pool(pool.role)).map((m) => m.modelEntryId));
  return routeMembers(pool).filter(
    (c) => resources.available(c) && (c.modelEntryId === direct || live.has(c.modelEntryId)),
  );
}

export function freezeTaskPool(
  resources: ModelResourceAuthority,
  role: ResourceRole,
  preferences: Omit<ResourcePreferences, 'revision'>,
  chosen?: string,
) {
  const p = resources.pool(role);
  // A user-selected Ultra executor constrains this task's dispatch directory, including
  // explicit commander requests. Other tasks and the configured pool keep all alternatives.
  const pin =
    preferences.strategy === 'ULTRA' && (role === 'LARGE_EXECUTOR' || role === 'SMALL_EXECUTOR')
      ? preferences[ultraPinKeys[role]]
      : null;
  const members = (
    chosen && role === preferences.executorPool
      ? [...p.members, { modelEntryId: chosen, parameters: undefined }]
      : routeMembers(p)
  ).filter((member) => {
    if (pin && member.modelEntryId !== pin) return false;
    const m = resources.model(member.modelEntryId);
    return !resourceRoleIssue(role, m, m && resources.api(m.apiConnectionId));
  });
  if (pin && (!p.enabled || !members.length))
    throw new HoraeError('LOCKED_MODEL_UNAVAILABLE', 'The selected Ultra executor is unavailable');
  return {
    role,
    revision: p.revision,
    strategy: pin ? ('FIXED' as const) : p.strategy,
    defaultModelEntryId: pin ?? p.defaultModelEntryId,
    members: members.map((member) =>
      resources.materialize(
        member.modelEntryId,
        member.parameters,
        role === 'EMBEDDING' || role === 'VISION' ? role : role === 'CONTEXT',
      ),
    ),
  };
}
export function storeTaskSnapshot(
  store: Store,
  artifacts: ArtifactStore,
  body: Omit<TaskResourceSnapshot, 'artifactHash'>,
) {
  const snapshot = { ...body, artifactHash: artifacts.put(canonicalJson(body)).hash };
  store.putRecord('task-resources', body.taskId, snapshot);
  return snapshot;
}
export function selectForHandoff(
  store: Store,
  artifacts: ArtifactStore,
  resources: ModelResourceAuthority,
  snapshot: TaskResourceSnapshot,
  modelEntryId: string,
  expectedRevision: number,
) {
  if (resourceCatalogRevision(store) !== expectedRevision)
    throw new HoraeError('RESOURCE_VERSION_CONFLICT', 'Model catalog changed');
  if (snapshot.preferences.strategy !== 'SINGLE') return snapshot;
  const role = snapshot.preferences.executorPool;
  const model = resources.model(modelEntryId);
  if (!model || model.deleted || !model.enabled || !model.capabilities.structuredText)
    throw new HoraeError('MODEL_ENTRY_UNAVAILABLE', 'Selected chat model is unavailable');
  const configured = resources.pool(role).members.find((m) => m.modelEntryId === modelEntryId);
  const candidate = resources.materialize(modelEntryId, configured?.parameters);
  if (!resources.available(candidate))
    throw new HoraeError('MODEL_ENTRY_UNAVAILABLE', 'Selected chat model is unavailable');
  const { artifactHash: _, directChatModelId: previousDirect, ...body } = snapshot;
  return storeTaskSnapshot(store, artifacts, {
    ...body,
    revision: body.revision + 1,
    catalogRevision: expectedRevision,
    preferences: { ...body.preferences, pinnedModelEntryId: modelEntryId },
    ...(!configured && { directChatModelId: modelEntryId }),
    pools: body.pools.map((p) =>
      p.role !== role
        ? p
        : {
            ...p,
            members: [
              ...p.members.filter(
                (m) => m.modelEntryId !== modelEntryId && m.modelEntryId !== previousDirect,
              ),
              candidate,
            ],
          },
    ),
  });
}
