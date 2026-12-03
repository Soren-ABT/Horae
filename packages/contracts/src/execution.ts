import { WireIdentifierSchema as Id, Sha256HexSchema as Hash } from './protocol-primitives.js';
import { z } from 'zod';
import { ProgramBrokerConfigSchema } from './program-broker.js';
import { ProjectEntrySchema, ProjectPathSchema, PROJECT_LIMITS } from './project.js';
import { NamedExecutionEnvironmentSchema } from './execution-location.js';

export const EXECUTION_PROFILE = 'docker-offline-v1' as const;
export const WORKSPACE_EXECUTION_DIRECTORY = '/work';
export const EXECUTION_LIMITS = Object.freeze({
  timeoutMs: 300_000,
  outputBytes: 1024 * 1024,
  archiveBytes: 48 * 1024 * 1024,
  workspaceBytes: 256 * 1024 * 1024,
  memoryBytes: 1024 * 1024 * 1024,
  pids: 128,
});
// Official library/node registry metadata, resolved 2026-10-31; Linux amd64 manifest.
export const EXECUTION_ENVIRONMENT = Object.freeze({
  id: 'node24-bookworm-offline',
  revision: 1,
  profile: EXECUTION_PROFILE,
  imageDigest:
    'docker.io/library/node@sha256:a43f7fc3e52e87d12a905f46eea0275def84ca8f2981a5b53fed44d7fb398ee0',
  imageId: 'sha256:9564952982df837e05d23c77e319715650fafc77b1abce39a504b920fda46a44',
});
const ContainerId = z.string().regex(/^[a-f0-9]{64}$/);
const Name = z.string().regex(/^horae-[a-f0-9]{40}-(?:job|stage|input)$/);
const Reason = z.string().max(2048);
const LegacyExecutionEnvironmentSchema = z.strictObject({
  id: z.literal(EXECUTION_ENVIRONMENT.id),
  revision: z.literal(1),
  profile: z.literal(EXECUTION_PROFILE),
  imageDigest: z.literal(EXECUTION_ENVIRONMENT.imageDigest),
  imageId: z.literal(EXECUTION_ENVIRONMENT.imageId),
});
export const ArtifactExecutionEnvironmentSchema = z
  .strictObject({
    id: z.enum(['node-offline-artifacts-v2', 'python-offline-artifacts-v1']),
    revision: z.literal(1),
    profile: z.enum(['node-offline-artifacts-v2', 'python-offline-artifacts-v1']),
    imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    controlHash: Hash,
    baseImages: z.array(z.string().regex(/^[a-z0-9./:_-]+@sha256:[a-f0-9]{64}$/)).length(2),
  })
  .refine((v) => v.id === v.profile && v.imageDigest === v.imageId);
export const DockerExecutionEnvironmentSchema = z.union([
  LegacyExecutionEnvironmentSchema,
  ArtifactExecutionEnvironmentSchema,
]);
export const ExecutionEnvironmentSchema = z.union([
  DockerExecutionEnvironmentSchema,
  NamedExecutionEnvironmentSchema,
]);
export type DockerExecutionEnvironment = z.infer<typeof DockerExecutionEnvironmentSchema>;
export type ExecutionEnvironment = z.infer<typeof ExecutionEnvironmentSchema>;
export const ExecutionRequestSchema = z
  .strictObject({
    jobId: Id,
    taskId: Id,
    operationId: Id,
    workspaceRevisionHash: Hash,
    argv: z
      .array(
        z
          .string()
          .min(1)
          .max(8192)
          .refine((v) => !/[\0\p{Surrogate}]/u.test(v)),
      )
      .min(1)
      .max(128),
    cwdRelative: ProjectPathSchema.optional(),
    timeoutMs: z.number().int().min(1000).max(EXECUTION_LIMITS.timeoutMs),
    exportPaths: z.array(ProjectPathSchema).max(128).optional(),
    programBroker: ProgramBrokerConfigSchema.optional(),
    outputLimitBytes: z.number().int().min(1024).max(EXECUTION_LIMITS.outputBytes),
  })
  .refine(
    (v) => v.argv.reduce((n, a) => n + new TextEncoder().encode(a).length, 0) <= 32768,
    'Command exceeds byte limit',
  );
export type ExecutionRequest = z.infer<typeof ExecutionRequestSchema>;
export const PreparedExecutionSchema = z.strictObject({
  version: z.literal(1),
  request: ExecutionRequestSchema,
  environment: ExecutionEnvironmentSchema,
  requestHash: Hash,
  profileHash: Hash,
  inputManifestHash: Hash,
  inputArchiveHash: Hash,
  inputEntries: z.array(ProjectEntrySchema).max(PROJECT_LIMITS.files),
  containerName: Name,
  stagingContainerName: Name,
  volumeName: Name,
});
export type PreparedExecution = z.infer<typeof PreparedExecutionSchema>;
export const DockerPreparedExecutionSchema = PreparedExecutionSchema.extend({
  environment: DockerExecutionEnvironmentSchema,
});
export type DockerPreparedExecution = z.infer<typeof DockerPreparedExecutionSchema>;
export const ExecutionHandleSchema = z.strictObject({
  requestHash: Hash,
  containerId: ContainerId,
  stagingContainerId: ContainerId,
  userExecId: ContainerId.optional(),
  runtimeId: Id.optional(),
});
export type ExecutionHandle = z.infer<typeof ExecutionHandleSchema>;
export const ExecutionProbeSchema = z.strictObject({
  status: z.enum(['AVAILABLE', 'ENVIRONMENT_UNAVAILABLE']),
  reasonCode: z.enum([
    'READY',
    'ENGINE_UNREACHABLE',
    'UNSUPPORTED_ENGINE',
    'IMAGE_MISSING',
    'IMAGE_MISMATCH',
    'RUNTIME_UNAVAILABLE',
  ]),
  reason: Reason,
  checkedAt: z.iso.datetime(),
  environment: ExecutionEnvironmentSchema,
  engineVersion: z.string().max(128).nullable(),
  apiVersion: z.string().max(32).nullable(),
});
export type ExecutionProbe = z.infer<typeof ExecutionProbeSchema>;
export const ExecutionObservationSchema = z.strictObject({
  state: z.enum(['CREATED', 'RUNNING', 'EXITED', 'MISSING', 'UNKNOWN']),
  handle: ExecutionHandleSchema.nullable(),
  exitCode: z.number().int().min(0).max(255).nullable(),
  oomKilled: z.boolean().nullable(),
  startedAt: z.string().max(64).nullable(),
  finishedAt: z.string().max(64).nullable(),
  observedAt: z.iso.datetime(),
  reason: Reason,
});
export type ExecutionObservation = z.infer<typeof ExecutionObservationSchema>;
export const ExecutionArtifactManifestSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal('execution-artifacts'),
  jobId: Id,
  requestHash: Hash,
  workspaceRevisionHash: Hash,
  containerId: ContainerId,
  userExecId: ContainerId,
  profile: z.union([
    ArtifactExecutionEnvironmentSchema.shape.profile,
    z.literal('named-isolated-v1'),
  ]),
  environmentHash: Hash,
  exitCode: z.number().int().min(0).max(255),
  entries: z
    .array(
      z.strictObject({
        path: ProjectPathSchema,
        artifactHash: Hash,
        size: z
          .number()
          .int()
          .min(0)
          .max(8 * 1024 * 1024),
      }),
    )
    .max(5000),
  totalBytes: z
    .number()
    .int()
    .min(0)
    .max(32 * 1024 * 1024),
  writersQuiescent: z.literal(true),
});
export type ExecutionArtifactManifest = z.infer<typeof ExecutionArtifactManifestSchema>;
export const ExecutionOutputSchema = z.strictObject({
  stdoutHash: Hash,
  stderrHash: Hash,
  stdoutBytes: z.number().int().nonnegative().max(EXECUTION_LIMITS.outputBytes),
  stderrBytes: z.number().int().nonnegative().max(EXECUTION_LIMITS.outputBytes),
  truncated: z.boolean(),
  completeness: z.enum(['NOT_PROVEN', 'OUTPUTS_VERIFIED', 'OUTPUT_INCOMPLETE']),
  artifactManifestHash: Hash.optional(),
  observation: ExecutionObservationSchema,
});
export type ExecutionOutput = z.infer<typeof ExecutionOutputSchema>;
export const ExecutionPrepareResultSchema = z
  .strictObject({
    status: z.enum(['PREPARED', 'ENVIRONMENT_UNAVAILABLE', 'UNKNOWN', 'ERROR']),
    handle: ExecutionHandleSchema.nullable(),
    reason: Reason,
  })
  .refine((v) => (v.status === 'PREPARED') === (v.handle !== null));
export type ExecutionPrepareResult = z.infer<typeof ExecutionPrepareResultSchema>;
export const ExecutionCollectResultSchema = z
  .strictObject({
    status: z.enum(['COLLECTED', 'UNKNOWN', 'ERROR']),
    output: ExecutionOutputSchema.nullable(),
    reason: Reason,
  })
  .refine((v) => (v.status === 'COLLECTED') === (v.output !== null));
export type ExecutionCollectResult = z.infer<typeof ExecutionCollectResultSchema>;
export const ExecutionCleanupResultSchema = z.strictObject({
  status: z.enum(['CLEANED', 'UNKNOWN', 'ERROR']),
  reason: Reason,
});
export type ExecutionCleanupResult = z.infer<typeof ExecutionCleanupResultSchema>;
export const ExecutionActionResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('PREPARE'), result: ExecutionPrepareResultSchema }),
  z.strictObject({ kind: z.literal('START'), result: ExecutionObservationSchema }),
  z.strictObject({ kind: z.literal('INSPECT'), result: ExecutionObservationSchema }),
  z.strictObject({ kind: z.literal('STOP'), result: ExecutionObservationSchema }),
  z.strictObject({ kind: z.literal('COLLECT'), result: ExecutionCollectResultSchema }),
  z.strictObject({ kind: z.literal('CLEANUP'), result: ExecutionCleanupResultSchema }),
]);
export type ExecutionActionResult = z.infer<typeof ExecutionActionResultSchema>;
