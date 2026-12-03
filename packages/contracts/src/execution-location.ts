import { z } from 'zod';
import { ProjectPathSchema, ProjectSnapshotSummarySchema } from './project.js';
import { Id, Revision } from './user-task-shared.js';

const shellUser = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/u);
const absolutePosix = z
  .string()
  .regex(/^\/(?:[A-Za-z0-9_ .-]+\/)*[A-Za-z0-9_ .-]+$/u)
  .max(512)
  .refine((path) => !path.split('/').some((part) => part === '.' || part === '..'));
const profile = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u);
const localPath = z
  .string()
  .min(1)
  .max(2048)
  .refine((v) => !/[\x00-\x1f"']/u.test(v));
const native = { root: absolutePosix, spool: absolutePosix, user: shellUser };
export const LocationBackendSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('ssh'),
    ...native,
    host: z.string().regex(/^[a-zA-Z0-9:.][a-zA-Z0-9.:-]{0,252}$/u),
    port: z.number().int().min(1).max(65535).default(22),
    identityFile: localPath,
    knownHostsFile: localPath,
  }),
  z.strictObject({
    kind: z.literal('wsl'),
    ...native,
    distribution: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_. -]{0,79}$/u),
  }),
  z.strictObject({
    kind: z.literal('modal'),
    app: profile,
    environment: profile.optional(),
    image: z.string().regex(/^[A-Za-z0-9._:/-]{1,180}@sha256:[a-f0-9]{64}$/u),
  }),
  z.strictObject({ kind: z.literal('daytona'), snapshot: profile, target: profile.optional() }),
  z.strictObject({
    kind: z.literal('vercel'),
    teamId: profile,
    projectId: profile,
    region: profile.optional(),
  }),
]);
const Hash = z.string().regex(/^[a-f0-9]{64}$/u);
const base = {
  id: profile,
  backend: LocationBackendSchema,
  label: z.string().trim().min(1).max(120),
};
export const LocationConfigSchema = z.strictObject(base);
export const LocationRecordSchema = z.strictObject({
  ...base,
  revision: Revision,
  configHash: Hash,
  credentialRef: Id.nullable(),
  active: z.boolean(),
  updatedAt: z.number().int().nonnegative(),
});
export const NamedExecutionEnvironmentSchema = z.strictObject({
  id: profile,
  revision: Revision,
  profile: z.literal('named-isolated-v1'),
  backend: z.enum(['ssh', 'wsl', 'modal', 'daytona', 'vercel']),
  configHash: Hash,
});
const nonemptySecret = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[\x21-\x7e]+$/u);
export const LocationCredentialSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('modal'),
    tokenId: nonemptySecret,
    tokenSecret: nonemptySecret,
  }),
  z.strictObject({ kind: z.literal('daytona'), apiKey: nonemptySecret }),
  z.strictObject({ kind: z.literal('vercel'), token: nonemptySecret }),
]);
const selection = { id: profile, revision: Revision };
export const REMOTE_FILE_BYTES = 256 * 1024;
export const LocationCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('configure'),
    config: LocationConfigSchema,
    expectedRevision: Revision.nullable(),
    credential: LocationCredentialSchema.optional(),
  }),
  z.strictObject({ action: z.literal('disable'), id: profile, expectedRevision: Revision }),
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('info'), id: profile }),
  z.strictObject({ action: z.literal('probe'), ...selection }),
  z.strictObject({
    action: z.literal('list_files'),
    ...selection,
    path: ProjectPathSchema.optional(),
  }),
  z.strictObject({ action: z.literal('read_file'), ...selection, path: ProjectPathSchema }),
  z.strictObject({
    action: z.literal('write_file'),
    ...selection,
    path: ProjectPathSchema,
    expectedHash: Hash.nullable(),
    data: z.string().max(Math.ceil(REMOTE_FILE_BYTES / 3) * 4),
  }),
  z.strictObject({ action: z.literal('snapshot'), ...selection, requestId: Id }),
]);
export type LocationCommand = z.input<typeof LocationCommandSchema>;
export type LocationRecord = z.infer<typeof LocationRecordSchema>;
export type LocationCredential = z.infer<typeof LocationCredentialSchema>;
export type LocationBackend = z.infer<typeof LocationBackendSchema>;
export type NamedExecutionEnvironment = z.infer<typeof NamedExecutionEnvironmentSchema>;
export type LocationView = Omit<LocationRecord, 'credentialRef'>;
export interface RemoteFile {
  path: string;
  hash: string;
  size: number;
  data: string;
}
export interface RemoteList {
  path: string | null;
  entries: { name: string; kind: 'file' | 'directory'; size: number | null }[];
}
export const RemoteSnapshotSchema = z.strictObject({
  location: z.strictObject(selection),
  project: ProjectSnapshotSummarySchema,
  projectId: Id,
  projectRevision: Revision,
  remoteTreeHash: Hash,
});
export type RemoteSnapshot = z.infer<typeof RemoteSnapshotSchema>;
export type LocationReply<C extends LocationCommand> = C['action'] extends 'list'
  ? LocationView[]
  : C['action'] extends 'probe'
    ? import('./execution.js').ExecutionProbe
    : C['action'] extends 'list_files'
      ? RemoteList
      : C['action'] extends 'read_file'
        ? RemoteFile
        : C['action'] extends 'write_file'
          ? Omit<RemoteFile, 'data'>
          : C['action'] extends 'snapshot'
            ? RemoteSnapshot
            : LocationView;
