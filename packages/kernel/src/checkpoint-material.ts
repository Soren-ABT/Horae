import type { Store } from '../../storage/src/index.js';

const materialKinds = [
  'task-memory',
  'task-memory-version',
  'project-memory',
  'personal-memory',
  'runtime-object',
  'work-plan-current',
  'work-plan',
  'cluster-message',
  'cluster-tool-result',
  'context-consumer',
  'context-job',
  'memory-adoption',
  'memory-application',
  'procedure',
  'user-message',
  'scope-object-grant',
  'context-reading',
  'reading-plan',
  'native-session',
];

/** Version 2 used top-level owners. Version 3 also freezes the managed context of each consumer. */
export function checkpointMaterial(
  store: Store,
  taskId: string,
  scopes: Array<{ id?: string }>,
  version: 2 | 3,
) {
  const grant = store.getRecord<{ projectId?: string }>('user-project-grant', taskId);
  const resources = store.getRecord<{ preferences?: { memoryProjectIds?: string[] } }>(
    'task-resources',
    taskId,
  );
  const projectIds = [grant?.projectId, ...(resources?.preferences?.memoryProjectIds ?? [])].filter(
    Boolean,
  );
  const scopeIds = scopes.flatMap(({ id }) => (typeof id === 'string' && id.length ? [id] : []));
  const rows = store.db
    .prepare(
      `
    WITH scoped(kind,id,json) AS (
      SELECT kind,id,json FROM records
      WHERE kind IN (SELECT value FROM json_each(@kinds))
        AND (json_extract(json,'$.taskId')=@taskId OR
          (json_extract(json,'$.taskId') IS NULL AND (
            id=@taskId OR json_extract(json,'$.scopeId') IN (SELECT value FROM json_each(@scopes))
            OR json_extract(json,'$.from') IN (SELECT value FROM json_each(@scopes))
            OR json_extract(json,'$.to') IN (SELECT value FROM json_each(@scopes))
            OR json_extract(json,'$.projectId') IN (SELECT value FROM json_each(@projects)))))
      UNION ALL
      SELECT kind,id,json FROM records WHERE @managed AND kind IN ('context-job','context-reading-plan')
        AND json_extract(json,'$.consumer.taskId')=@taskId AND json_extract(json,'$.taskId') IS NULL
      UNION ALL
      SELECT c.kind,c.id,c.json FROM records j JOIN records c ON c.kind='context-consumer'
        AND c.id=@taskId || ':' || json_extract(j.json,'$.consumer.runId') || ':' ||
          coalesce(json_extract(j.json,'$.consumer.scopeId'),'root') || ':' || json_extract(j.json,'$.consumer.scopeEpoch')
        AND json_extract(c.json,'$.jobId')=j.id
      WHERE @managed AND j.kind='context-job' AND json_extract(j.json,'$.consumer.taskId')=@taskId
    )
    SELECT DISTINCT kind,id,json FROM scoped ORDER BY kind,id
  `,
    )
    .all({
      taskId,
      kinds: JSON.stringify(materialKinds),
      scopes: JSON.stringify(scopeIds),
      projects: JSON.stringify(projectIds),
      managed: Number(version === 3),
    }) as Array<{ kind: string; id: string; json: string }>;
  return rows.map(({ kind, id, json }) => ({ kind, id, value: JSON.parse(json) as unknown }));
}
