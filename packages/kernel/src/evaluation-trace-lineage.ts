import type { Store } from '../../storage/src/index.js';
import {
  traceMemoryRecords,
  type TraceRecord,
} from '../../storage/src/evaluation-trace-records.js';

export function traceMemoryLineage(store: Store, taskId: string, sourceVersions: string[]) {
  const tasks = new Set([taskId]),
    versions = new Set(sourceVersions);
  const memories: TraceRecord[] = [],
    waiting = new Map<string, TraceRecord[]>();
  let next = [...versions];
  while (next.length) {
    const rows = traceMemoryRecords(store, next);
    next = [];
    for (const row of rows) {
      const value = row.value;
      if (value.taskId && !tasks.has(value.taskId)) {
        const deferred = waiting.get(value.taskId) ?? [];
        deferred.push(row);
        waiting.set(value.taskId, deferred);
        continue;
      }
      memories.push(row);
      if (value.sourceTaskId && !tasks.has(value.sourceTaskId)) {
        tasks.add(value.sourceTaskId);
        for (const deferred of waiting.get(value.sourceTaskId) ?? []) rows.push(deferred);
        waiting.delete(value.sourceTaskId);
      }
      for (const version of [
        value.sourceMemoryVersion,
        ...(value.sources ?? value.sourceRefs ?? []).map((s) => s.artifactHash),
      ]) {
        if (!version || versions.has(version)) continue;
        versions.add(version);
        next.push(version);
      }
    }
  }
  return { tasks, versions, memories };
}
