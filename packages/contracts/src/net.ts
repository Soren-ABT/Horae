import {
  WireIdentifierSchema as NetId,
  RevisionSchema as NetRevision,
} from './protocol-primitives.js';
import { z } from 'zod';

export const NET_LIMITS = Object.freeze({
  url: 2_048,
  bytes: 2 * 1024 * 1024,
  timeoutMs: 20_000,
  redirects: 3,
  domains: 32,
  results: 10,
  query: 512,
});

/** A granted host pattern: an exact host or a single-label wildcard suffix. */
export const NetDomainSchema = z
  .string()
  .min(1)
  .max(253)
  .regex(/^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i);

export const NetGrantSchema = z.strictObject({
  taskId: z.string().min(1).max(128),
  domains: z.array(NetDomainSchema).max(NET_LIMITS.domains),
  searchHost: NetDomainSchema.optional(),
  authorizationVersion: z.number().int().min(1),
  state: z.enum(['ACTIVE', 'REVOKED']),
  policyVersion: z.literal('network-v1'),
});
export type NetGrant = z.infer<typeof NetGrantSchema>;

export const NetFetchInputSchema = z.strictObject({
  url: z.string().url().max(NET_LIMITS.url),
  maxBytes: z.number().int().min(1_024).max(NET_LIMITS.bytes).optional(),
  timeoutMs: z.number().int().min(1_000).max(NET_LIMITS.timeoutMs).optional(),
});
export type NetFetchInput = z.infer<typeof NetFetchInputSchema>;

export const NetFetchResultSchema = z.strictObject({
  status: z.number().int().min(100).max(599),
  finalUrl: z.string().max(NET_LIMITS.url),
  contentType: z.string().max(256),
  bytes: z.number().int().min(0),
  artifactHash: z.string().regex(/^[a-f0-9]{64}$/),
  fetchedAt: z.string(),
  redirects: z.array(z.string().max(NET_LIMITS.url)).max(NET_LIMITS.redirects),
});
export type NetFetchResult = z.infer<typeof NetFetchResultSchema>;

export const NetSearchInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(NET_LIMITS.query),
  limit: z.number().int().min(1).max(NET_LIMITS.results).default(5),
});
export type NetSearchInput = z.infer<typeof NetSearchInputSchema>;

export const NetSearchHitSchema = z.strictObject({
  title: z.string().max(512),
  url: z
    .string()
    .max(NET_LIMITS.url)
    .refine((value) => {
      const url = URL.parse(value);
      return !!url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
    }),
  snippet: z.string().max(2_048),
});
export const NetSearchResultSchema = z.strictObject({
  provider: z.string().min(1).max(64),
  query: z.string().max(NET_LIMITS.query),
  fetchedAt: z.string(),
  results: z.array(NetSearchHitSchema).max(NET_LIMITS.results),
  truncated: z.boolean().default(false),
});
export type NetSearchResult = z.infer<typeof NetSearchResultSchema>;

/** Content types the fetcher will store. Everything else is refused. */
export const NET_ALLOWED_CONTENT_TYPES = Object.freeze([
  'text/',
  'application/json',
  'application/xml',
  'application/pdf',
]);

export function contentTypeAllowed(contentType: string): boolean {
  const lowered = contentType.toLowerCase();
  return NET_ALLOWED_CONTENT_TYPES.some((prefix) =>
    prefix.endsWith('/') ? lowered.startsWith(prefix) : lowered.startsWith(prefix),
  );
}

/** True when the host matches an exact domain or a granted wildcard suffix. */
export function netHostAllowed(host: string, domains: readonly string[]): boolean {
  const target = host.toLowerCase();
  return domains.some((entry) => {
    const domain = entry.toLowerCase();
    if (domain.startsWith('*.')) {
      const suffix = domain.slice(2);
      return target.endsWith('.' + suffix) && target.length > suffix.length + 1;
    }
    return target === domain;
  });
}
// ---- task-scoped network grants and fetch records ----

export const NET_POLICY_VERSION = 'network-v1' as const;

export const NetFetchRecordSchema = z.strictObject({
  id: NetId,
  taskId: NetId,
  url: z.string().max(NET_LIMITS.url),
  finalUrl: z.string().max(NET_LIMITS.url),
  status: z.number().int().min(100).max(599),
  contentType: z.string().max(256),
  bytes: z.number().int().min(0),
  artifactHash: z.string().regex(/^[a-f0-9]{64}$/),
  redirects: z.array(z.string().max(NET_LIMITS.url)).max(NET_LIMITS.redirects),
  fetchedAt: z.string(),
  createdAt: z.string(),
});
export type NetFetchRecord = z.infer<typeof NetFetchRecordSchema>;

export const EnableNetworkInputSchema = z.strictObject({
  taskId: NetId,
  expectedRevision: NetRevision,
  domains: z.array(NetDomainSchema).min(1).max(NET_LIMITS.domains),
});
export type EnableNetworkInput = z.infer<typeof EnableNetworkInputSchema>;

export const RevokeNetworkInputSchema = z.strictObject({
  taskId: NetId,
  expectedRevision: NetRevision,
});
export type RevokeNetworkInput = z.infer<typeof RevokeNetworkInputSchema>;

export const GetNetworkInputSchema = z.strictObject({
  taskId: NetId,
  limit: z.number().int().min(1).max(100).default(20),
});
export type GetNetworkInput = z.infer<typeof GetNetworkInputSchema>;

export const RunNetFetchInputSchema = z.strictObject({
  taskId: NetId,
  url: z.string().url().max(NET_LIMITS.url),
  /**
   * Caller-chosen idempotency key.
   *
   * A fetch has an external side effect (the server sees the request), so a
   * retried call must not fetch twice. The identity is `net-<operationId>`
   * (hashed for long keys). Reuse returns the original receipt or unresolved
   * state, and refuses conflicting input. Omitted, each call is a fresh fetch.
   */
  operationId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]*$/)
    .optional(),
  maxBytes: z.number().int().min(1_024).max(NET_LIMITS.bytes).optional(),
  timeoutMs: z.number().int().min(1_000).max(NET_LIMITS.timeoutMs).optional(),
});
export type RunNetFetchInput = z.infer<typeof RunNetFetchInputSchema>;

export const NetFetchAttemptSummarySchema = z.strictObject({
  id: NetId,
  taskId: NetId,
  url: z.string().max(NET_LIMITS.url),
  state: z.enum(['PREPARED', 'RELEASED', 'SUCCEEDED', 'STALE', 'UNKNOWN']),
  reason: z.string().max(128).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type NetFetchAttemptSummary = z.infer<typeof NetFetchAttemptSummarySchema>;

export const UserNetworkViewSchema = z.strictObject({
  taskId: NetId,
  policyVersion: z.literal(NET_POLICY_VERSION),
  grant: NetGrantSchema.nullable(),
  fetches: z.array(NetFetchRecordSchema),
  attempts: z.array(NetFetchAttemptSummarySchema).default([]),
});
export type UserNetworkView = z.infer<typeof UserNetworkViewSchema>;
