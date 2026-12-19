import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { branchFixture } from './helpers/backend-branches.js';
import { scopedRetentionFixture } from './fixtures/retention-scoped-reasoning.js';
import { ModelResourceAuthority } from '../packages/kernel/src/model-resources.js';
import { connectionSummary } from '../packages/contracts/src/connections.js';
import { resourceReceiptValueRetentionPolicy } from '../packages/kernel/src/retention-user-resource-receipts.js';
const cleanups: Array<() => void> = [];
afterEach(() =>
  cleanups
    .splice(0)
    .reverse()
    .forEach((close) => close()),
);
const hash = 'a'.repeat(64);
describe('exact resource and attachment mutation receipt values', () => {
  it('validates actual catalog/API/model/pool/preferences/materialized/snapshot/credential/connection returns', () => {
    const f = scopedRetentionFixture();
    cleanups.push(() => f.close());
    const resources = new ModelResourceAuthority(f.store, f.artifacts),
      catalog = resources.catalog(),
      materialized = resources.materialize('retention-model'),
      connection = resources.connection(
        materialized.slot.modelBinding.connectionId,
        materialized.slot.modelBinding.connectionRevision,
      )!;
    const values = [
      catalog,
      resources.api('retention-api'),
      resources.model('retention-model'),
      catalog.pools[0],
      catalog.preferences,
      materialized,
      resources.credential(connection.id, connection.revision),
      connection,
      connectionSummary(connection),
      resources.retiredCredentials(),
    ];
    for (const value of values)
      expect(resourceReceiptValueRetentionPolicy(value)).toEqual({ edges: [], blockers: [] });
    const snapshot = resources.snapshot(f.taskId)!;
    const view = f.engine.view(f.taskId);
    const embedded = resourceReceiptValueRetentionPolicy({ view, snapshot })!;
    expect(embedded.edges.some((edge) => edge.hash === snapshot.artifactHash)).toBe(true);
    const fork = resourceReceiptValueRetentionPolicy({ view, snapshot: null })!;
    expect(fork.edges).toEqual(
      embedded.edges.filter((edge) => edge.path !== 'snapshot.artifactHash'),
    );
    expect(resourceReceiptValueRetentionPolicy(snapshot)?.edges).toEqual([
      { hash: snapshot.artifactHash, format: 'task-resource-snapshot', path: 'artifactHash' },
    ]);
  });
  it('uses real actor public import views and private claim attempts; explicitly trusted capture retains original bytes', () => {
    const f = branchFixture();
    cleanups.push(() => {
      f.artifacts.close();
      f.close();
    });
    const input = {
      requestId: 'receipt-attachment',
      filePaths: ['E:\\Horae\\README.md'],
      profileHash: hash,
      resourceHash: 'b'.repeat(64),
    };
    const begun = f.engine.attachmentIntakeBegin(input),
      attempt = f.engine.attachmentIntakeClaim({
        requestId: begun.requestId,
        expectedRevision: begun.revision,
        profileHash: input.profileHash,
        resourceHash: input.resourceHash,
      });
    expect(resourceReceiptValueRetentionPolicy(begun)?.edges).toEqual([]);
    expect(resourceReceiptValueRetentionPolicy(attempt)?.records?.[0]?.kind).toBe(
      'attachment-intake',
    );
    const original = f.artifacts.put(
      'Trusted capture fixture bytes; no native file capture claim.',
    );
    const captured = f.engine.attachmentIntakeCaptured({
      requestId: begun.requestId,
      attemptId: attempt.attemptId!,
      ownerEpoch: attempt.ownerEpoch,
      index: 0,
      originalHash: original.hash,
      originalSize: original.size,
      volume: 0,
      fileId: '0000000000000000',
    });
    expect(resourceReceiptValueRetentionPolicy(captured)?.edges.map((edge) => edge.hash)).toContain(
      original.hash,
    );
    expect(
      resourceReceiptValueRetentionPolicy(
        f.engine.attachmentIntakeInspect({ requestId: begun.requestId }),
      )?.edges.map((edge) => edge.hash),
    ).toContain(original.hash);
    const pdf = f.engine.pdfImportBegin({
      ...input,
      requestId: 'receipt-pdf',
      filePaths: ['E:\\Horae\\receipt-fixture.pdf'],
      label: 'Unexecuted parser fixture',
    });
    const pdfClaim = f.engine.pdfImportClaim({
      requestId: pdf.requestId,
      expectedRevision: pdf.revision,
      profileHash: input.profileHash,
      resourceHash: input.resourceHash,
    });
    expect(resourceReceiptValueRetentionPolicy(pdf)?.records?.[0]?.kind).toBe(
      'knowledge-pdf-import',
    );
    expect(resourceReceiptValueRetentionPolicy(pdfClaim)?.edges).toEqual([]);
  });
  it('rejects future structured fields/versions, bare hash arrays and uses vault UUID data only as external identifiers', () => {
    expect(resourceReceiptValueRetentionPolicy([randomUUID()])).toEqual({
      edges: [],
      blockers: [],
    });
    expect(resourceReceiptValueRetentionPolicy([hash])).toBeUndefined();
    expect(resourceReceiptValueRetentionPolicy({ arbitrary: hash })).toBeUndefined();
    expect(() =>
      resourceReceiptValueRetentionPolicy({
        apiConnectionId: 'api',
        credentialGeneration: 1,
        credentialRef: randomUUID(),
        quotaGroupId: 'quota',
        extraArtifact: hash,
      }),
    ).toThrow();
    const f = scopedRetentionFixture();
    cleanups.push(() => f.close());
    const catalog = new ModelResourceAuthority(f.store, f.artifacts).catalog();
    expect(() => resourceReceiptValueRetentionPolicy({ ...catalog, version: 3 })).toThrow();
    expect(() => resourceReceiptValueRetentionPolicy({ ...catalog, newArtifact: hash })).toThrow();
  });
});
