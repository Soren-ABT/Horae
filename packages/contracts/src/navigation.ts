import { RevisionSchema as Revision, SessionTitleSchema } from './protocol-primitives.js';
import { z } from 'zod';
import { ModelGetSchema } from './model-execution.js';
import { CollaborationModelInputSchema, CollaborationSlotSchema } from './collaboration.js';
import { ConfigureUserClusterInputSchema } from './cluster.js';
import { MAX_BUDGET_UNITS } from './limits.js';
import { DomainModeSchema } from './modes.js';

const Id = ModelGetSchema.shape.taskId;
const Name = z.string().trim().min(1).max(256);
const Path = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((value) => !/[\x00-\x1f\x7f]/.test(value), 'Invalid source path');
const Mode = z.enum(['coding', 'research', 'reasoning', 'general']);
export const NavigationRootSchema = z.strictObject({
  id: Id,
  path: Path,
  label: Name,
  snapshotId: Id.optional(),
  remoteLocation: z.strictObject({ id: Id, revision: Revision }).optional(),
});
const Roots = z
  .array(NavigationRootSchema)
  .max(16)
  .refine(
    (roots) => new Set(roots.map((root) => root.id)).size === roots.length,
    'Duplicate source ID',
  );
const ProjectFields = { name: Name, roots: Roots, primaryRootId: Id.nullable() };
export const CreateNavigationProjectInputSchema = z.strictObject({ id: Id, ...ProjectFields });
export const UpdateNavigationProjectInputSchema = z
  .strictObject({
    projectId: Id,
    expectedRevision: Revision,
    name: Name.optional(),
    roots: Roots.optional(),
    primaryRootId: Id.nullable().optional(),
  })
  .refine(
    (value) =>
      value.name !== undefined || value.roots !== undefined || value.primaryRootId !== undefined,
    'No project change',
  );
export const DeleteNavigationProjectInputSchema = z.strictObject({
  projectId: Id,
  expectedRevision: Revision,
});
export const UpdateConversationInputSchema = z
  .strictObject({
    taskId: Id,
    expectedRevision: Revision,
    title: SessionTitleSchema.optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
    projectId: Id.nullable().optional(),
  })
  .refine(
    (value) =>
      ['title', 'pinned', 'archived', 'projectId'].some((field) => Object.hasOwn(value, field)),
    'No conversation change',
  );
export const RenameConversationInputSchema = z.strictObject({
  action: z.literal('rename'),
  taskId: Id,
  title: SessionTitleSchema,
  expectedRevision: Revision.optional(),
});
export const ConversationMutationInputSchema = z.union([
  UpdateConversationInputSchema,
  RenameConversationInputSchema,
]);
const {
  taskId: _taskId,
  expectedRevision: _expectedRevision,
  reason: _reason,
  ...ClusterFields
} = ConfigureUserClusterInputSchema.shape;
const ClusterConfig = z
  .strictObject(ClusterFields)
  .refine(
    (value) => new Set(value.roles.map((role) => role.id)).size === value.roles.length,
    'Duplicate cluster role ID',
  );
export const PresetCollaborationInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('SINGLE') }),
  z.strictObject({
    kind: z.literal('PAIRED'),
    reviewer: CollaborationModelInputSchema,
    rounds: z.number().int().min(1).max(8),
  }),
  z.strictObject({ kind: z.literal('DELEGATED'), cluster: ClusterConfig }),
  z.strictObject({ kind: z.literal('ULTRA'), cluster: ClusterConfig }),
]);
export const SaveRunPresetInputSchema = z
  .strictObject({
    id: Id,
    expectedRevision: Revision.optional(),
    name: Name,
    purpose: z.enum(['TASK', 'REASONING']).optional(),
    mode: DomainModeSchema,
    primary: CollaborationModelInputSchema,
    budgetMicroUsd: z.number().int().min(0).max(MAX_BUDGET_UNITS),
    maxSteps: z.number().int().min(1).max(200),
    permissions: z.strictObject({ workspaceEdits: z.boolean() }).default({ workspaceEdits: false }),
    approvalMode: z.enum(['ASK', 'AUTO']).default('ASK'),
    collaboration: PresetCollaborationInputSchema,
  })
  .superRefine((input, context) => {
    if (
      input.purpose === 'REASONING' &&
      (input.collaboration.kind === 'DELEGATED' ||
        input.collaboration.kind === 'ULTRA' ||
        (input.collaboration.kind === 'PAIRED' && input.collaboration.rounds > 4))
    )
      context.addIssue({
        code: 'custom',
        path: ['collaboration'],
        message: 'Reasoning presets require SINGLE or at most four paired rounds',
      });
  });
export const GetRunPresetInputSchema = z.strictObject({ presetId: Id, revision: Revision });
export const DeleteRunPresetInputSchema = z.strictObject({
  presetId: Id,
  expectedRevision: Revision,
});
export const UpdateNavigationPreferencesInputSchema = z.strictObject({
  expectedRevision: Revision,
  defaultPresetId: Id.nullable(),
});
export const ListNavigationInputSchema = z.strictObject({
  includeArchived: z.boolean().default(false),
  projectId: Id.nullable().optional(),
});
export type NavigationRoot = z.infer<typeof NavigationRootSchema>;
export type PresetModelInput = z.infer<typeof CollaborationModelInputSchema>;
export type FrozenPresetSlot = z.infer<typeof CollaborationSlotSchema>;
export type RunPresetInput = z.infer<typeof SaveRunPresetInputSchema>;
export type PresetClusterConfig = z.infer<typeof ClusterConfig>;
export interface NavigationProject {
  id: string;
  name: string;
  revision: number;
  roots: NavigationRoot[];
  primaryRootId: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}
export interface ConversationRecord {
  taskId: string;
  revision: number;
  title: string;
  pinned: boolean;
  archived: boolean;
  projectId: string | null;
  presetId: string | null;
  presetRevision: number | null;
  createdAt: string;
  updatedAt: string;
}
export type FrozenPresetCollaboration =
  | { kind: 'SINGLE' }
  | { kind: 'PAIRED'; reviewer: FrozenPresetSlot; rounds: number }
  | {
      kind: 'DELEGATED' | 'ULTRA';
      cluster: Omit<PresetClusterConfig, 'roles'> & {
        roles: Array<
          Omit<PresetClusterConfig['roles'][number], 'model'> & { slot: FrozenPresetSlot }
        >;
      };
    };
export interface RunPresetVersion {
  id: string;
  revision: number;
  name: string;
  purpose?: 'TASK' | 'REASONING';
  mode: z.infer<typeof Mode>;
  primary: FrozenPresetSlot;
  budgetMicroUsd: number;
  maxSteps: number;
  permissions: { workspaceEdits: boolean };
  approvalMode: 'ASK' | 'AUTO';
  collaboration: FrozenPresetCollaboration;
  createdAt: string;
  configArtifactHash: string;
}
export interface NavigationPreferences {
  revision: number;
  defaultPresetId: string | null;
}
export interface NavigationSnapshot {
  projects: NavigationProject[];
  conversations: ConversationRecord[];
  presets: RunPresetVersion[];
  preferences: NavigationPreferences;
}
