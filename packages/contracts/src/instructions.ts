import { Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';
import { AgentMdManifestSchema } from './agent-md.js';
import { IdentifierSchema, RevisionSchema } from './index.js';
import { ProjectPathSchema } from './project.js';
export const ProjectInstructionSchema = z.strictObject({
  path: ProjectPathSchema,
  scopeDirectory: z.string().max(1024),
  artifactHash: Hash,
  content: z.string().max(32768),
  snapshotId: IdentifierSchema,
  manifestHash: Hash,
  revisionHash: Hash.optional(),
  authorizationVersion: RevisionSchema,
  source: z.enum(['project-snapshot', 'working-copy']),
  authority: z.literal('project-guidance-below-explicit-user-instructions'),
});
export type ProjectInstruction = z.infer<typeof ProjectInstructionSchema>;
export const MAX_INSTRUCTION_MODULES = 16;
export const InstructionManifestSchema = z.strictObject({
  version: z.literal(1),
  templateVersion: z.string().min(1).max(128),
  templateHash: Hash,
  taskId: IdentifierSchema,
  turnId: IdentifierSchema,
  inputVersion: RevisionSchema,
  contractVersion: RevisionSchema,
  reconstruction: z.literal('external-authority-every-turn'),
  providerRoleBoundary: z.literal('application-serialized-text'),
  rootContractHash: Hash,
  agentMd: AgentMdManifestSchema.optional(),
  modules: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(128),
        hash: Hash,
        byteLength: z.number().int().nonnegative(),
      }),
    )
    .max(MAX_INSTRUCTION_MODULES),
  rootSources: z
    .array(
      z.strictObject({
        kind: z.enum(['goal', 'hard-constraint', 'acceptance-criterion', 'user-supplement']),
        id: IdentifierSchema,
        source: z.enum(['user-root', 'user-message']),
        textHash: Hash,
        artifactHash: Hash.optional(),
        inputVersion: RevisionSchema,
        contractVersion: RevisionSchema,
        required: z.literal(true),
      }),
    )
    .max(4353),
  projectSources: z
    .array(
      ProjectInstructionSchema.omit({ content: true }).extend({
        contentHash: Hash,
        byteLength: z.number().int().nonnegative(),
        loaded: z.literal(true),
      }),
    )
    .max(64),
});
export type InstructionManifest = z.infer<typeof InstructionManifestSchema>;
