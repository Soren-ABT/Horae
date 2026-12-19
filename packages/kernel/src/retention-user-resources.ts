import { z } from 'zod';
import {
  ResourcePreferenceFieldsSchema,
  ResourceRoleSchema,
  ModelCapabilitiesSchema,
} from '../../contracts/src/model-resources.js';
import { CollaborationSlotSchema } from '../../contracts/src/collaboration.js';
import { USER_RECORD_FIELDS } from './retention-user-record-fields.js';
import {
  applyUserRecordRule,
  closedObject,
  retentionEdge,
  retentionResult,
  type UserRecordRule,
  type UserRetentionResult,
} from './retention-user-common.js';

const Id = z.string().min(1),
  Revision = z.number().int().nonnegative();
export const ResourcePreferencesSchema = ResourcePreferenceFieldsSchema.omit({
  expectedRevision: true,
}).extend({ revision: Revision });
export const FrozenResourceCandidateSchema = z.strictObject({
  capabilities: ModelCapabilitiesSchema.optional(),
  modelEntryId: Id,
  modelRevision: Revision,
  apiConnectionId: Id,
  apiRevision: Revision,
  quotaGroupId: Id,
  label: z.string(),
  slot: CollaborationSlotSchema,
});
export const FrozenResourcePoolSchema = z.strictObject({
  role: ResourceRoleSchema,
  revision: Revision,
  strategy: z.enum(['FIXED', 'RANDOM']),
  defaultModelEntryId: Id.nullable(),
  members: z.array(FrozenResourceCandidateSchema),
});
export const TaskResourceSnapshotBodySchema = z.strictObject({
  version: z.literal(2),
  taskId: Id,
  revision: Revision,
  catalogRevision: Revision,
  preferences: ResourcePreferencesSchema,
  directChatModelId: Id.optional(),
  pools: z.array(FrozenResourcePoolSchema),
});
const noArtifactKinds = [
  // These records contain model identities, credential-vault references, quotas and configuration.
  // Parameters/price-profile/binding/identity hashes are equality digests; none is a CAS read address.
  'resource-api',
  'resource-api-history',
  'resource-model',
  'resource-model-history',
  'resource-pool',
  'resource-binding',
  'resource-catalog',
  'resource-cooldown',
  'resource-credential',
  'resource-migration',
  'resource-preferences',
  'resource-release',
] as const;
const rules: Record<string, UserRecordRule> = Object.fromEntries(
  noArtifactKinds.map((kind) => [kind, { fields: USER_RECORD_FIELDS[kind]! }]),
);
rules['resource-preferences']!.inspect = (value) => {
  ResourcePreferencesSchema.parse(value);
  return retentionResult();
};
rules['task-resources'] = {
  fields: USER_RECORD_FIELDS['task-resources']!,
  version: [2],
  references: [['artifactHash', 'task-resource-snapshot']],
  inspect: (value) => {
    TaskResourceSnapshotBodySchema.extend({
      artifactHash: z.string().regex(/^[a-f0-9]{64}$/),
    }).parse(value);
    return retentionResult();
  },
};
rules['resource-route'] = {
  fields: USER_RECORD_FIELDS['resource-route']!,
  version: [2],
  references: [['snapshotHash', 'task-resource-snapshot']],
  inspect: (value) => {
    FrozenResourceCandidateSchema.parse(value.candidate);
    return retentionResult();
  },
};
rules['resource-root-handoff'] = {
  fields: USER_RECORD_FIELDS['resource-root-handoff']!,
  references: [['artifactHash', 'resource-root-handoff' as never]],
};
export const USER_RESOURCE_RECORD_KINDS = Object.freeze(Object.keys(rules));
export function userResourceRecordRetention(
  kind: string,
  id: string,
  raw: unknown,
): UserRetentionResult | undefined {
  const rule = rules[kind];
  return rule ? applyUserRecordRule(kind, id, raw, rule) : undefined;
}
export function userResourceArtifactRetention(
  format: string,
  raw: unknown,
): UserRetentionResult | undefined {
  if (format === 'task-resource-snapshot') {
    TaskResourceSnapshotBodySchema.parse(raw);
    return retentionResult();
  }
  if (format === 'resource-root-handoff') {
    const value = closedObject(
      raw,
      'version kind root plan scopes resourceSnapshotHash previousHandoff reason routeDecisionId',
      format,
    );
    z.literal(2).parse(value.version);
    z.literal('resource-root-handoff-source').parse(value.kind);
    const root = value.root as { taskId?: string };
    if (!root || typeof root.taskId !== 'string') throw new Error('MISSING_RESOURCE_HANDOFF_ROOT');
    if (!Array.isArray(value.scopes)) throw new Error('MISSING_RESOURCE_HANDOFF_SCOPES');
    return retentionResult(
      [retentionEdge(value.resourceSnapshotHash, 'task-resource-snapshot', 'resourceSnapshotHash')],
      [],
      [],
      [
        { kind: 'user-root', id: root.taskId, value: value.root, path: 'root' },
        ...(value.plan
          ? [
              {
                kind: 'cluster-plan',
                id: (value.plan as { id: string }).id,
                value: value.plan,
                path: 'plan',
              },
            ]
          : []),
        ...value.scopes.map((scope, index) => ({
          kind: 'cluster-scope',
          id: (scope as { id: string }).id,
          value: scope,
          path: `scopes[${index}]`,
        })),
        ...(value.previousHandoff
          ? [
              {
                kind: 'user-handoff',
                id: (value.previousHandoff as { id: string }).id,
                value: value.previousHandoff,
                path: 'previousHandoff',
              },
            ]
          : []),
      ],
    );
  }
  return undefined;
}
