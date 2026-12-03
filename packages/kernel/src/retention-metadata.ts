import { z } from 'zod';
import type { RetentionPolicyResult } from './artifact-retention-policy.js';

const Counter = z.number().int().nonnegative();
/** All current metadata writers are Store and desktop-read-model SQL, not user JSON. */
export const AUDITED_METADATA_KEYS = [
  'writer-owner',
  'desktop-read-model-version',
  'desktop-navigation-revision',
  'desktop-configuration-revision',
  'navigation-query-revision-v2',
  'memory-catalog-revision',
  'workspace-publication-commits',
  'workspace-publication-root-revalidation',
] as const;

export function auditedMetadataRetentionPolicy(
  key: string,
  raw: unknown,
): RetentionPolicyResult | undefined {
  if (key === 'writer-owner') {
    z.strictObject({
      ownerId: z.string().min(1).nullable(),
      epoch: Counter,
      expiresAt: Counter,
    }).parse(raw);
  } else if (key === 'desktop-read-model-version') z.literal([1, 2]).parse(raw);
  else if (
    key === 'desktop-navigation-revision' ||
    key === 'desktop-configuration-revision' ||
    key === 'navigation-query-revision-v2' ||
    key === 'memory-catalog-revision'
  )
    Counter.parse(raw);
  else if (key === 'workspace-publication-commits')
    // Publication IDs are transition digests, not addresses in the artifact store.
    z.record(z.string().regex(/^[a-f0-9]{64}$/), z.literal(true)).parse(raw);
  else if (key === 'workspace-publication-root-revalidation')
    z.record(z.string().min(1).max(128), z.literal(true)).parse(raw);
  else return undefined;
  return { edges: [], blockers: [] };
}
