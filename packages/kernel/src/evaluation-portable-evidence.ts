import { z } from 'zod';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import {
  legacyEvidenceReferences,
  taskEvidenceReferences,
  type EvidenceRecord,
} from '../../storage/src/evaluation-evidence-records.js';

export interface EvidenceSnapshot {
  kind: 'evaluation-evidence-v1';
  taskIds: string[];
  records: EvidenceRecord[];
  events: Array<{
    seq: number;
    taskId: string | null;
    type: string;
    payload: unknown;
    createdAt: number;
  }>;
}

const name = z.string().min(1);
const requiredValue = z.unknown().refine((value) => value !== undefined);
const snapshotSchema = z.object({
  kind: z.literal('evaluation-evidence-v1'),
  taskIds: z.array(name),
  records: z.array(z.object({ kind: name, id: name, value: requiredValue })),
  events: z.array(
    z.object({
      seq: z.number().int().positive(),
      taskId: name.nullable(),
      type: name,
      payload: requiredValue,
      createdAt: z.number().int(),
    }),
  ),
});

function invalidSnapshot(reason: string): never {
  throw new HoraeError('EVAL_EVIDENCE_BINDING', reason);
}

function checkIdentities<T>(rows: readonly T[], key: (row: T) => string): void {
  const identities = new Map<string, T>();
  for (const row of rows) {
    const id = key(row);
    const prior = identities.get(id);
    if (prior === undefined) identities.set(id, row);
    else if (canonicalJson(prior) !== canonicalJson(row))
      invalidSnapshot('Portable evidence contains conflicting records or events for one identity.');
  }
}

export function portableSnapshot(artifacts: ArtifactStore, hash: string): EvidenceSnapshot {
  const bytes = artifacts.read(hash);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    invalidSnapshot('Portable evidence must contain a UTF-8 JSON document.');
  }
  const parsed = snapshotSchema.safeParse(value);
  if (!parsed.success) invalidSnapshot('Invalid portable evaluation snapshot.');
  const snapshot = parsed.data;
  checkIdentities(snapshot.records, (row) => JSON.stringify([row.kind, row.id]));
  // Independent task ledgers can retain the same event sequence.
  checkIdentities(snapshot.events, (event) => JSON.stringify([event.taskId, event.seq]));
  return snapshot;
}

export function* taskSnapshots(
  store: Store,
  artifacts: ArtifactStore,
  taskId: string,
  cached = new Map<string, EvidenceSnapshot>(),
) {
  const bound = taskEvidenceReferences(store, taskId);
  const seen = new Set<string>();
  let matched = false,
    unreadable: unknown;
  for (const ref of bound.length ? bound : legacyEvidenceReferences(store)) {
    if (seen.has(ref.hash)) continue;
    seen.add(ref.hash);
    let snapshot: EvidenceSnapshot;
    try {
      snapshot = cached.get(ref.hash) ?? portableSnapshot(artifacts, ref.hash);
    } catch (error) {
      if (bound.length) throw error;
      unreadable ??= error;
      continue;
    }
    if (!snapshot.taskIds.includes(taskId)) {
      if (bound.length)
        throw new HoraeError(
          'EVAL_EVIDENCE_BINDING',
          'Portable evidence belongs to a different task',
        );
      continue;
    }
    matched = true;
    cached.set(ref.hash, snapshot);
    yield { ...ref, snapshot };
  }
  if (!matched && unreadable) throw unreadable;
}
