import type { Store } from '../../storage/src/index.js';
import {
  evidenceRecordsById,
  evidenceRoots,
  isExportableEvidence,
  type EvidenceKey,
  type EvidenceRecord,
} from '../../storage/src/evaluation-evidence-records.js';

export function evidenceStrings(
  value: unknown,
  visit: (value: string, key: string) => void,
  key = '',
) {
  if (typeof value === 'string') visit(value, key);
  else if (Array.isArray(value)) for (const item of value) evidenceStrings(item, visit, key);
  else if (value && typeof value === 'object')
    for (const [k, v] of Object.entries(value)) evidenceStrings(v, visit, k);
}

interface EvidenceOwner {
  taskId?: string;
  consumer?: { taskId?: string; runId?: string; scopeId?: string | null; scopeEpoch?: number };
}
const keyOf = (row: EvidenceKey) => JSON.stringify([row.kind, row.id]);

/** Resolve referenced IDs in batches. Native records take precedence over portable copies. */
export function selectEvidenceRecords(
  store: Store,
  taskIds: string[],
  extra: EvidenceKey[],
  imported: EvidenceRecord[],
) {
  const tasks = new Set(taskIds),
    extras = new Set(extra.map(keyOf));
  const roots = evidenceRoots(store, taskIds, extra);
  function isRoot(row: EvidenceRecord) {
    const owner = row.value as EvidenceOwner | null;
    return (
      tasks.has(row.id) ||
      extras.has(keyOf(row)) ||
      (owner?.taskId !== undefined && tasks.has(owner.taskId)) ||
      (['context-job', 'context-reading-plan'].includes(row.kind) &&
        owner?.consumer?.taskId !== undefined &&
        tasks.has(owner.consumer.taskId))
    );
  }
  const portable = new Map<string, Map<string, EvidenceRecord>>();
  for (const row of imported) {
    if (!isExportableEvidence(row.kind)) continue;
    let kinds = portable.get(row.id);
    if (!kinds) {
      kinds = new Map();
      portable.set(row.id, kinds);
    }
    if (kinds.has(row.kind)) continue;
    kinds.set(row.kind, row);
    if (isRoot(row)) roots.push(row);
  }
  function lookup(ids: string[]) {
    const rows = new Map<string, EvidenceRecord>();
    for (const id of ids)
      for (const row of portable.get(id)?.values() ?? []) rows.set(keyOf(row), row);
    for (const row of evidenceRecordsById(store, ids)) rows.set(keyOf(row), row);
    return [...rows.values()];
  }
  const selected = new Map<string, EvidenceRecord>();
  const visitedIds = new Set<string>();
  let wave = lookup([...new Set(roots.map((row) => row.id))]).filter(isRoot);
  while (wave.length) {
    const next = new Set<string>();
    const reference = (id: string) => {
      if (!visitedIds.has(id)) next.add(id);
    };
    for (const row of wave) {
      const key = keyOf(row),
        owner = row.value as EvidenceOwner | null;
      if (
        selected.has(key) ||
        (owner?.taskId && !tasks.has(owner.taskId)) ||
        (owner?.consumer?.taskId && !tasks.has(owner.consumer.taskId))
      )
        continue;
      selected.set(key, row);
      evidenceStrings(row.value, reference);
      const consumer = owner?.consumer;
      if (
        row.kind === 'context-job' &&
        consumer?.taskId &&
        consumer.runId &&
        consumer.scopeEpoch !== undefined
      )
        reference(
          [consumer.taskId, consumer.runId, consumer.scopeId ?? 'root', consumer.scopeEpoch].join(
            ':',
          ),
        );
    }
    for (const id of next) visitedIds.add(id);
    wave = lookup([...next]).filter((row) => !row.kind.startsWith('evaluation-report'));
  }
  return [...selected.values()].sort((a, b) =>
    (a.kind + ':' + a.id).localeCompare(b.kind + ':' + b.id),
  );
}
