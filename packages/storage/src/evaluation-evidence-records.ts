import type { Store } from './store.js';

export interface EvidenceKey {
  kind: string;
  id: string;
}
export interface EvidenceRecord extends EvidenceKey {
  value: unknown;
}
const disallowed = ['credential', 'vault', 'api-connection', 'connection-secret'];
// These destination-local receipts point to a previous transfer. The kernel reads
// their snapshots to recover the original trial rows before exporting again.
const transferKinds = [
  'evaluation-offline-import',
  'evaluation-report-evidence',
  'evaluation-trial-evidence',
];
export const isExportableEvidence = (kind: string) =>
  !transferKinds.includes(kind) && !disallowed.some((word) => kind.includes(word));
const allowedKinds = [
  ...disallowed.map((word) => `r.kind NOT GLOB '*${word}*'`),
  ...transferKinds.map((kind) => `r.kind != '${kind}'`),
].join(' AND ');

export function evidenceRoots(store: Store, tasks: string[], extra: EvidenceKey[]) {
  return store.db
    .prepare<{ tasks: string; extra: string }, EvidenceKey>(
      `
    WITH owners AS (SELECT value AS id FROM json_each(@tasks))
    SELECT kind,id FROM records WHERE json_type(json,'$.taskId')='text' AND json_extract(json,'$.taskId') IN owners
    UNION SELECT kind,id FROM records WHERE id IN owners
    UNION SELECT kind,id FROM records WHERE kind='context-job' AND json_extract(json,'$.consumer.taskId') IN owners
    UNION SELECT kind,id FROM records WHERE kind='context-reading-plan' AND json_extract(json,'$.consumer.taskId') IN owners
    UNION SELECT r.kind,r.id FROM json_each(@extra) e JOIN records r ON r.kind=json_extract(e.value,'$.kind') AND r.id=json_extract(e.value,'$.id')
  `,
    )
    .all({ tasks: JSON.stringify(tasks), extra: JSON.stringify(extra) });
}

export function evidenceRecordsById(store: Store, ids: string[]): EvidenceRecord[] {
  if (!ids.length) return [];
  return store.db
    .prepare<[string], { kind: string; id: string; json: string }>(
      `
    SELECT r.kind,r.id,r.json FROM json_each(?) ids JOIN records r ON r.id=ids.value
    WHERE ${allowedKinds}
  `,
    )
    .all(JSON.stringify(ids))
    .map(({ kind, id, json }) => ({ kind, id, value: JSON.parse(json) as unknown }));
}

export function trialReviewReceiptIds(store: Store, trialId: string, taskId: string) {
  return store.db
    .prepare<[string, string], { id: string }>(
      `
    SELECT id FROM records WHERE kind='evaluation-trial-receipt'
      AND json_extract(json,'$.trial.taskId')=? AND json_extract(json,'$.trial.id')=?
  `,
    )
    .all(taskId, trialId)
    .map((row) => row.id);
}
export function trialBlindReviews(store: Store, receipts: Set<string>) {
  return store.db
    .prepare<[string], { id: string; json: string }>(
      `
    SELECT id,json FROM records WHERE kind='evaluation-blind-review'
      AND json_extract(json,'$.receiptHash') IN (SELECT value FROM json_each(?)) ORDER BY id
  `,
    )
    .all(JSON.stringify([...receipts]));
}

export function taskEvidenceReferences(store: Store, taskId: string) {
  return store.db
    .prepare<[string, string], { id: string; hash: string }>(
      `
    SELECT t.id, json_extract(r.json,'$.hash') AS hash FROM records t
    JOIN records r ON r.kind='evaluation-trial-evidence' AND r.id=t.id
    WHERE t.kind='evaluation-trial' AND json_extract(t.json,'$.taskId')=?
    UNION SELECT json_extract(r.json,'$.trialId'), json_extract(r.json,'$.hash') FROM records r
    WHERE r.kind='evaluation-report-evidence' AND json_type(r.json,'$.trialId')='text'
      AND EXISTS (SELECT 1 FROM json_each(r.json,'$.taskIds') owners WHERE owners.value=?)
    ORDER BY 1,2
  `,
    )
    .all(taskId, taskId);
}

export function legacyEvidenceReferences(store: Store) {
  return store.db
    .prepare<[], { id: string; hash: string }>(
      `
    SELECT id,json_extract(json,'$.hash') AS hash FROM records WHERE kind='evaluation-trial-evidence'
      AND json_extract(json,'$.hash') NOT IN (SELECT json_extract(json,'$.hash') FROM records
        WHERE kind='evaluation-report-evidence' AND json_type(json,'$.taskIds')='array'
        AND json_type(json,'$.hash')='text' AND json_type(json,'$.trialId')='text') ORDER BY id
  `,
    )
    .all();
}

/** Only identities cross into JS. Artifacts and payloads are loaded by the closure traversal. */
export function experimentEvidenceKeys(
  store: Store,
  experimentId: string,
  trialIds: string[],
  reports: string[],
  receipts: string[] = [],
) {
  return store.db
    .prepare<
      { experiment: string; trials: string; reports: string; receipts: string },
      EvidenceKey
    >(
      `
    WITH trials(id) AS (SELECT value FROM json_each(@trials) WHERE type='text'),
      receipts(id) AS (SELECT id FROM records WHERE kind='evaluation-trial-receipt' AND json_extract(json,'$.trial.experimentId')=@experiment
        UNION SELECT value FROM json_each(@receipts) WHERE type='text'),
      identities(id) AS (SELECT @experiment UNION SELECT id FROM trials UNION SELECT id FROM receipts
        UNION SELECT value FROM json_each(@reports) WHERE type='text')
    SELECT kind,id FROM records WHERE kind='runtime-experiment' AND id=@experiment
    UNION ALL SELECT kind,id FROM records WHERE kind GLOB 'evaluation-*'
      AND (id IN identities OR json_extract(json,'$.experimentId')=@experiment OR json_extract(json,'$.trial.experimentId')=@experiment
        OR json_extract(json,'$.trialId') IN trials OR json_extract(json,'$.receiptHash') IN receipts)
    ORDER BY kind,id
  `,
    )
    .all({
      experiment: experimentId,
      trials: JSON.stringify(trialIds),
      reports: JSON.stringify(reports),
      receipts: JSON.stringify(receipts),
    });
}
