import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import { withTemporaryStore, type Store, type ArtifactStore } from '../../storage/src/index.js';
import {
  trialBlindReviews,
  trialReviewReceiptIds,
  type EvidenceRecord,
} from '../../storage/src/evaluation-evidence-records.js';
import {
  evidenceStrings as strings,
  selectEvidenceRecords,
} from './evaluation-evidence-selection.js';

import {
  portableSnapshot,
  taskSnapshots,
  type EvidenceSnapshot,
} from './evaluation-portable-evidence.js';
const hashPattern = /^[a-f0-9]{64}$/;
// promptHash also names checksums inside native context records, not only CAS references.
const requiredOriginalKeys = new Set([
  'artifactHash',
  'requestArtifactHash',
  'streamArtifactHash',
  'receiptHash',
  'packHash',
  'protocolHash',
  'expectedHash',
  'graderSpecHash',
  'stateHash',
  'outputManifestHash',
]);
/** Follow actual referenced originals, never copy the whole artifact directory. */
function collectOriginals(
  artifacts: ArtifactStore,
  value: unknown,
  availability: Map<string, boolean>,
  include: (hash: string) => void,
) {
  strings(value, (ref, key) => {
    if (!hashPattern.test(ref)) return;
    let exists = availability.get(ref);
    if (exists === undefined) {
      exists = existsSync(join(artifacts.directory, ref));
      availability.set(ref, exists);
    }
    if (exists) include(ref);
    else if (requiredOriginalKeys.has(key))
      throw new HoraeError(
        'EVAL_ORIGINAL_MISSING',
        'A referenced original is missing: ' + key + ' ' + ref,
      );
  });
}

export function evidenceClosure(artifacts: ArtifactStore, roots: string[], snapshot?: string) {
  const byteLimit = 256 * 1024 * 1024;
  const initialBytes = snapshot === undefined ? 0 : Buffer.byteLength(snapshot);
  if (initialBytes > byteLimit)
    throw new HoraeError('IMPORT_ORIGINALS_LIMIT', 'Invalid size for the evidence snapshot');
  const snapshotHash =
    snapshot === undefined ? undefined : createHash('sha256').update(snapshot).digest('hex');
  const seen = new Set(roots),
    queue = [...seen];
  const availability = new Map<string, boolean>();
  let bytes = initialBytes;
  while (queue.length) {
    const hash = queue.pop()!;
    const content = artifacts.read(hash);
    if (hash !== snapshotHash) bytes += content.length;
    if (bytes > byteLimit)
      throw new HoraeError(
        'IMPORT_ORIGINALS_LIMIT',
        'Referenced evaluation evidence exceeds the import limit',
      );
    let value: unknown;
    try {
      value = JSON.parse(content.toString('utf8'));
    } catch {
      continue;
    }
    collectOriginals(artifacts, value, availability, (ref) => {
      if (!seen.has(ref)) {
        seen.add(ref);
        queue.push(ref);
      }
    });
  }
  return [...seen].sort();
}
export function captureEvaluationEvidence(
  store: Store,
  artifacts: ArtifactStore,
  taskIds: string[],
  extra: Array<{ kind: string; id: string }> = [],
  destination: ArtifactStore = artifacts,
  options: { additionalOriginals?: string[]; replayTrials?: string[] } = {},
) {
  taskIds = [...new Set(taskIds)];
  const owners = new Set(taskIds);
  const events = taskIds.flatMap((taskId) => store.events(taskId));
  const seenEvents = new Set(events.map((event) => JSON.stringify([event.taskId, event.seq])));
  const imported = new Set<string>(),
    cached = new Map<string, EvidenceSnapshot>(),
    portableRecords: EvidenceRecord[] = [];
  for (const taskId of taskIds) {
    if (store.getRecord('task', taskId)) continue;
    for (const { hash, snapshot } of taskSnapshots(store, artifacts, taskId, cached)) {
      if (imported.has(hash)) continue;
      imported.add(hash);
      for (const record of snapshot.records) portableRecords.push(record);
      for (const event of snapshot.events) {
        const key = JSON.stringify([event.taskId, event.seq]);
        if (event.taskId && owners.has(event.taskId) && !seenEvents.has(key)) {
          seenEvents.add(key);
          events.push(event);
        }
      }
    }
  }
  const snapshot: EvidenceSnapshot = {
    kind: 'evaluation-evidence-v1',
    taskIds,
    records: selectEvidenceRecords(store, taskIds, extra, portableRecords),
    events: events.sort((a, b) => a.seq - b.seq),
  };
  const serialized = canonicalJson(snapshot);
  const roots = new Set(options.additionalOriginals);
  // A SQLite backup still refers to the exact input manifests used to grade its trials.
  // Keep them in the private replay copy. The newly published snapshot is self-contained.
  if (options.replayTrials) {
    for (const hash of imported) roots.add(hash);
    for (const trialId of options.replayTrials) {
      const ref = store.getRecord<{ hash: string }>('evaluation-trial-evidence', trialId);
      if (ref) roots.add(ref.hash);
    }
  }
  collectOriginals(artifacts, snapshot, new Map(), (ref) => roots.add(ref));
  const hashes = evidenceClosure(artifacts, [...roots], serialized);
  const { hash } = destination.put(serialized);
  if (destination === artifacts && !hashes.includes(hash)) {
    hashes.push(hash);
    hashes.sort();
  }
  return { hash, snapshot, hashes };
}
export function withEvaluationEvidence<T>(
  store: Store,
  artifacts: ArtifactStore,
  trialId: string,
  taskId: string,
  action: (state: Store) => T,
): T {
  const ref = store.getRecord<{ hash: string }>('evaluation-trial-evidence', trialId);
  if (!ref) return action(store);
  const snapshot = portableSnapshot(artifacts, ref.hash);
  if (!snapshot.taskIds.includes(taskId))
    throw new HoraeError('EVAL_EVIDENCE_BINDING', 'Portable evidence belongs to a different task');
  return restoreEvidence(store, trialId, taskId, snapshot, action);
}

function restoreEvidence<T>(
  store: Store,
  trialId: string,
  taskId: string,
  snapshot: EvidenceSnapshot,
  action: (state: Store) => T,
): T {
  return withTemporaryStore((isolated) => {
    isolated.transaction(() => {
      const receipts = new Set(trialReviewReceiptIds(store, trialId, taskId));
      for (const row of snapshot.records) {
        if (row.kind === 'evaluation-trial-receipt') {
          const receipt = row.value as { trial?: { id: string; taskId: string } };
          if (receipt.trial?.id === trialId && receipt.trial.taskId === taskId)
            receipts.add(row.id);
        }
      }
      isolated.putRecords(
        snapshot.records.filter(
          (row) =>
            row.kind !== 'evaluation-blind-review' ||
            receipts.has((row.value as { receiptHash: string }).receiptHash),
        ),
      );
      for (const review of trialBlindReviews(store, receipts))
        isolated.putRecord('evaluation-blind-review', review.id, JSON.parse(review.json));
      const insertEvent = isolated.db.prepare(
        'INSERT OR IGNORE INTO events(seq,task_id,type,json,created_at) VALUES(?,?,?,?,?)',
      );
      for (const e of snapshot.events)
        if (e.taskId === taskId)
          insertEvent.run(e.seq, e.taskId, e.type, JSON.stringify(e.payload), e.createdAt);
    });
    if (!isolated.getRecord('task', taskId))
      throw new HoraeError('EVAL_EVIDENCE_BINDING', 'Portable evidence is missing its task record');
    return action(isolated);
  });
}
/** Search/proposal costs also belong to the portable report, even without live task rows. */
export function withEvaluationTaskEvidence<T>(
  store: Store,
  artifacts: ArtifactStore,
  taskId: string,
  action: (state: Store) => T,
): T {
  if (store.getRecord('task', taskId)) return action(store);
  for (const { id, snapshot } of taskSnapshots(store, artifacts, taskId))
    return restoreEvidence(store, id, taskId, snapshot, action);
  throw new HoraeError(
    'EVAL_SEARCH_EVIDENCE_REQUIRED',
    'Policy generation task evidence is missing: ' + taskId,
  );
}
export function copyEvidence(from: ArtifactStore, to: ArtifactStore, roots: string[]) {
  const hashes = evidenceClosure(from, roots);
  copyEvidenceOriginals(from, to, hashes);
  return hashes;
}

/** Both stores verify the bytes of every original after the entire source preflight succeeds. */
export function copyEvidenceOriginals(
  from: ArtifactStore,
  to: ArtifactStore,
  hashes: readonly string[],
  beforeCopy?: () => void,
) {
  for (const hash of hashes) {
    beforeCopy?.();
    to.put(from.read(hash));
  }
}
