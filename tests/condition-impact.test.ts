import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join, dirname, basename } from 'node:path';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { ObjectAuthority } from '../packages/kernel/src/object-state.js';
import { assessChange } from '../packages/kernel/src/condition-impact.js';
import { canonicalJson, type Task } from '../packages/contracts/src/index.js';
import type { ConditionDependency } from '../packages/contracts/src/runtime-learning.js';
const base: ConditionDependency = {
  id: 'latency',
  source: { objectId: 'obs', version: 'a'.repeat(64) },
  recordIds: ['a', 'b', 'c'],
  quantity: 'latency',
  unit: 'ms',
  metric: 'MEAN',
  representation: 'RAW',
  programHash: 'b'.repeat(64),
  environmentHash: 'c'.repeat(64),
  observationId: 'measurement-1',
  witnessHashes: ['a'.repeat(64)],
};
describe('finite condition dependency', () => {
  it.each([
    [{}, true, 'PRESERVED', 'REUSE'],
    [{ metric: 'P95_NEAREST_RANK' }, true, 'RECOMPUTE', 'REINTERPRET'],
    [
      { metric: 'P95_NEAREST_RANK', representation: 'AGGREGATE' },
      false,
      'MISSING_OBSERVATION',
      'NEW_EXECUTION',
    ],
    [{ programHash: 'd'.repeat(64) }, true, 'MISSING_OBSERVATION', 'NEW_EXECUTION'],
    [{ environmentHash: 'e'.repeat(64) }, true, 'MISSING_OBSERVATION', 'NEW_EXECUTION'],
    [{ unit: 's' }, true, 'MISSING_OBSERVATION', 'NEW_EXECUTION'],
  ])(
    'chooses an evidence operation for changed conditions %j',
    (delta, raw, disposition, action) => {
      expect(
        assessChange({
          previous: base,
          target: { ...base, ...delta },
          sourceReadable: true,
          rawSourceAvailable: raw,
        }),
      ).toMatchObject({
        disposition,
        action,
        createsObservation: false,
        observationId: 'measurement-1',
      });
    },
  );
  it('does not certify missing originals or duplicate record IDs', () => {
    expect(
      assessChange({
        previous: base,
        target: base,
        sourceReadable: false,
        rawSourceAvailable: false,
      }).disposition,
    ).toBe('UNRESOLVED');
    expect(() =>
      assessChange({
        previous: base,
        target: { ...base, recordIds: ['a', 'a'] },
        sourceReadable: true,
        rawSourceAvailable: true,
      }),
    ).toThrow();
  });
});
const dirs: Array<{ dir: string; store: Store }> = [];
afterEach(() => {
  for (const e of dirs.splice(0)) {
    e.store.close();
    if (
      dirname(resolve(e.dir)) !== resolve(tmpdir()) ||
      !basename(e.dir).startsWith('horae-impact-')
    )
      throw new Error('CLEANUP_PATH');
    rmSync(e.dir, { recursive: true, force: true });
  }
});
it('recomputes p95 from authorized original records, catches fabricated metadata, and refuses foreign scope', () => {
  const dir = mkdtempSync(join(tmpdir(), 'horae-impact-')),
    store = openStore(dir),
    artifacts = new ArtifactStore(dir);
  dirs.push({ dir, store });
  const task = { id: 'task', authorizationVersion: 1 } as Task,
    objects = new ObjectAuthority(store, artifacts);
  const original = artifacts.put(
    canonicalJson({
      observationId: 'measurement-1',
      quantity: 'latency',
      unit: 'ms',
      programHash: base.programHash,
      environmentHash: base.environmentHash,
      records: [
        { id: 'a', value: 1 },
        { id: 'b', value: 2 },
        { id: 'c', value: 97 },
      ],
    }),
  );
  const object = objects.index(
    task,
    'worker',
    'measurement',
    original.hash,
    'dataset',
    'latency.json',
  );
  const previous = {
    ...base,
    source: { objectId: object.id, version: object.version },
    witnessHashes: [object.version],
  };
  const target = { ...previous, metric: 'P95_NEAREST_RANK' as const };
  const call = { name: 'objects.assess' as const, arguments: { previous, target } };
  expect(objects.assess(task, 'worker', call).payload).toMatchObject({
    disposition: 'RECOMPUTE',
    value: 97,
    independentObservationCount: 1,
  });
  expect(
    objects.assess(task, 'worker', {
      ...call,
      arguments: { previous: { ...previous, unit: 's' }, target },
    }).payload,
  ).toMatchObject({ disposition: 'UNRESOLVED' });
  expect(() => objects.assess(task, 'other', call)).toThrow('outside');
  expect(
    objects.assess(task, null, {
      ...call,
      arguments: { previous, target: { ...target, recordIds: ['missing'] } },
    }).payload,
  ).toMatchObject({ disposition: 'MISSING_OBSERVATION' });
});
