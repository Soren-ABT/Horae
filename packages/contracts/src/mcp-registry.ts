import { z } from 'zod';
import {
  ExternalMcpCatalogSchema,
  ExternalMcpConfigSchema,
  ExternalMcpToolSchema,
} from './external-mcp.js';
import { Hash, Id, Revision } from './user-task-shared.js';

const status = z.enum(['UNVERIFIED', 'READY', 'AUTH_REQUIRED', 'UNREACHABLE', 'STALE', 'DISABLED']);
const revision = Revision.nullable();
const reference = z.uuid().nullable();
const errorCode = z.string().regex(/^[A-Z][A-Z0-9_]{1,95}$/u);

export const ManagedMcpServerSchema = z.strictObject({
  config: ExternalMcpConfigSchema,
  revision: Revision,
  status,
  credentialRef: reference,
  catalog: ExternalMcpCatalogSchema.nullable(),
  checkedAt: z.iso.datetime().nullable(),
  lastError: errorCode.nullable(),
});
export type ManagedMcpServer = z.infer<typeof ManagedMcpServerSchema>;
export type McpServerView = Omit<ManagedMcpServer, 'credentialRef'> & {
  credentialConfigured: boolean;
};

export const SaveMcpServerSchema = z.strictObject({
  expectedRevision: revision,
  config: ExternalMcpConfigSchema,
  bearerToken: z.string().trim().min(1).max(16_384).nullable().optional(),
});
export type SaveMcpServer = z.input<typeof SaveMcpServerSchema>;

export const StoreMcpServerSchema = SaveMcpServerSchema.omit({ bearerToken: true }).extend({
  credentialRef: reference,
});

export const McpServerRevisionSchema = z.strictObject({ serverId: Id, expectedRevision: Revision });
export type McpServerRevision = z.input<typeof McpServerRevisionSchema>;
export const McpServerRefSchema = McpServerRevisionSchema.pick({ serverId: true });

export const SetMcpOAuthCredentialSchema = McpServerRevisionSchema.extend({
  expectedReference: reference,
  reference: z.uuid(),
  action: z.enum(['authorize', 'rotate']),
});
export const McpAuthorizationAttemptSchema = McpServerRefSchema.extend({ attemptId: z.uuid() });
export interface McpAuthorizationView {
  serverId: string;
  attemptId: string;
  state: 'PENDING' | 'EXCHANGING' | 'AUTHORIZED' | 'DENIED' | 'FAILED' | 'CANCELLED' | 'EXPIRED';
  authorizationUrl: string | null;
  expiresAt: string;
  serverRevision: number;
}

export const ObserveMcpServerSchema = McpServerRevisionSchema.extend({
  observation: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('READY'), catalog: ExternalMcpCatalogSchema }),
    z.strictObject({
      status: z.enum(['AUTH_REQUIRED', 'UNREACHABLE', 'STALE']),
      code: errorCode,
    }),
  ]),
});

const toolNames = z
  .array(ExternalMcpToolSchema.shape.name)
  .min(1)
  .max(64)
  .refine((names) => new Set(names).size === names.length);

export const InitialMcpGrantSchema = z.strictObject({
  serverId: Id,
  serverRevision: Revision,
  catalogHash: Hash,
  allowedTools: toolNames,
});
export type InitialMcpGrant = z.infer<typeof InitialMcpGrantSchema>;
export const McpTaskBindingSchema = z.strictObject({
  serverId: Id,
  serverRevision: Revision,
  grantRevision: Revision,
  catalogHash: Hash,
  allowedTools: toolNames,
});
export type McpTaskBinding = z.infer<typeof McpTaskBindingSchema>;

export const McpTaskGrantSchema = McpTaskBindingSchema.extend({
  taskId: Id,
  status: z.enum(['ACTIVE', 'REVOKED']),
});
export type McpTaskGrant = z.infer<typeof McpTaskGrantSchema>;

// Only revisions created by mode changes are eligible for automatic transitions.
// A subsequent manual grant or revocation always takes precedence.
export const McpModeDefaultsSchema = z.strictObject({
  taskId: Id,
  managed: z.array(McpTaskGrantSchema.pick({ serverId: true, grantRevision: true })).max(16),
});

export const McpGrantChangeSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('grant'),
    taskId: Id,
    serverId: Id,
    expectedGrantRevision: revision,
    serverRevision: Revision,
    catalogHash: Hash,
    allowedTools: toolNames,
  }),
  z.strictObject({
    action: z.literal('revoke'),
    taskId: Id,
    serverId: Id,
    expectedGrantRevision: Revision,
  }),
]);
export type McpGrantChange = z.input<typeof McpGrantChangeSchema>;
export const McpTaskScopeSchema = z.strictObject({ taskId: Id });
