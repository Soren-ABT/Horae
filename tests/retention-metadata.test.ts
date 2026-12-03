import { describe, expect, it } from 'vitest';
import {
  auditedMetadataRetentionPolicy,
  AUDITED_METADATA_KEYS,
} from '../packages/kernel/src/retention-metadata.js';

describe('audited Store metadata reference domain', () => {
  it('recognizes every actual Store/read-model metadata key without treating its counters as CAS addresses', () => {
    expect(AUDITED_METADATA_KEYS).toEqual([
      'writer-owner',
      'desktop-read-model-version',
      'desktop-navigation-revision',
      'desktop-configuration-revision',
      'navigation-query-revision-v2',
      'memory-catalog-revision',
      'workspace-publication-commits',
      'workspace-publication-root-revalidation',
    ]);
    for (const key of AUDITED_METADATA_KEYS) {
      const value =
        key === 'writer-owner'
          ? { ownerId: null, epoch: 0, expiresAt: 0 }
          : key.startsWith('workspace-publication-')
            ? { ['a'.repeat(64)]: true }
            : 1;
      expect(auditedMetadataRetentionPolicy(key, value)).toEqual({ edges: [], blockers: [] });
    }
  });
  it('rejects unknown keys/versions and malformed owner or revision without authorizing deletion', () => {
    expect(
      auditedMetadataRetentionPolicy('future-artifact-roots', { hash: 'a'.repeat(64) }),
    ).toBeUndefined();
    expect(auditedMetadataRetentionPolicy('desktop-read-model-version', 2)).toEqual({
      edges: [],
      blockers: [],
    });
    expect(() => auditedMetadataRetentionPolicy('desktop-read-model-version', 3)).toThrow();
    expect(() => auditedMetadataRetentionPolicy('memory-catalog-revision', -1)).toThrow();
    expect(() =>
      auditedMetadataRetentionPolicy('writer-owner', {
        ownerId: null,
        epoch: 0,
        expiresAt: 0,
        artifactHash: 'a'.repeat(64),
      }),
    ).toThrow();
  });
});
