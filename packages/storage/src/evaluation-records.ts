import type { Store } from './store.js';

export function experimentRecordCount(
  store: Store,
  kind: 'evaluation-trial' | 'evaluation-slot',
  experimentId: string,
) {
  return store.db
    .prepare<[string, string], { total: number }>(
      `SELECT count(*) AS total FROM records WHERE kind=?
    AND json_type(json,'$.experimentId')='text' AND json_extract(json,'$.experimentId')=?`,
    )
    .get(kind, experimentId)!.total;
}

export function experimentReceipts<T>(store: Store, experimentId: string) {
  return store.db
    .prepare<[string], { json: string }>(
      `SELECT json FROM records WHERE kind='evaluation-trial-receipt'
    AND json_extract(json,'$.trial.experimentId')=? ORDER BY id`,
    )
    .all(experimentId)
    .map(({ json }) => JSON.parse(json) as T);
}

export function gradedProcedureValidations(
  store: Store,
  taskId: string,
  jobIds: string[],
  workspace: string | null,
  version: string,
) {
  return store.db
    .prepare<
      [string, string, string | null, string],
      { semanticStatus: string; outputManifestHash: string | null }
    >(
      `
    SELECT json_extract(v.json,'$.semanticStatus') AS semanticStatus,
      json_extract(v.json,'$.outputManifestHash') AS outputManifestHash
    FROM (SELECT DISTINCT value AS id FROM json_each(?)) ids
    JOIN records j ON j.kind='execution-job' AND j.id=ids.id
    JOIN records v ON v.kind='procedure-validation' AND v.id=json_extract(j.json,'$.toolRequestId')
    WHERE json_extract(j.json,'$.id')=j.id AND json_extract(j.json,'$.taskId')=?
      AND json_extract(j.json,'$.workspaceRevisionHash') IS ? AND json_extract(v.json,'$.requestId')=v.id
      AND json_extract(v.json,'$.jobId')=j.id AND json_extract(v.json,'$.procedureVersion')=? ORDER BY v.id
  `,
    )
    .all(JSON.stringify(jobIds), taskId, workspace, version);
}

export function experimentRecords<T>(
  store: Pick<Store, 'db'>,
  kind: 'evaluation-trial' | 'evaluation-attempt' | 'evaluation-slot',
  experimentId: string,
) {
  return store.db
    .prepare<[string, string], { json: string }>(
      `SELECT json FROM records WHERE kind=? AND json_type(json,'$.experimentId')='text'
     AND json_extract(json,'$.experimentId')=? ORDER BY id`,
    )
    .all(kind, experimentId)
    .map(({ json }) => JSON.parse(json) as T);
}

export function trialProcedureCounts(
  store: Pick<Store, 'db'>,
  taskId: string,
  requests: Set<string>,
  operations: Set<string>,
) {
  const rows = store.db
    .prepare<[string, string], { application: string | null; status: string | null }>(
      `SELECT a.id AS application,json_extract(v.json,'$.semanticStatus') AS status
     FROM json_each(?) ids
     LEFT JOIN records a ON a.kind='procedure-application' AND a.id=ids.value
     LEFT JOIN records v ON v.kind='procedure-validation' AND v.id=ids.value AND json_extract(v.json,'$.requestId')=ids.value
     WHERE a.id IS NULL OR (json_extract(a.json,'$.taskId')=? AND json_extract(a.json,'$.requestId')=ids.value)`,
    )
    .iterate(JSON.stringify([...requests]), taskId);
  let procedureApplications = 0;
  const procedureValidation: Record<string, number> = {};
  for (const { application, status } of rows) {
    if (application !== null) procedureApplications++;
    if (status !== null) procedureValidation[status] = (procedureValidation[status] ?? 0) + 1;
  }
  const { total: procedureDeclines } = store.db
    .prepare<[string, string], { total: number }>(
      `SELECT count(*) AS total FROM records WHERE kind='procedure-decline' AND json_extract(json,'$.taskId')=?
     AND json_extract(json,'$.operationId') IN (SELECT value FROM json_each(?))`,
    )
    .get(taskId, JSON.stringify([...operations]))!;
  return { procedureApplications, procedureDeclines, procedureValidation };
}
