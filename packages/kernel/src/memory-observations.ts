import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type { TaskMemoryEntry } from '../../contracts/src/context-runtime.js';
import type { ProjectExperience } from '../../contracts/src/runtime-learning.js';
import { sourceHashes } from './memory-lineage.js';
import { ObservationSchema } from './condition-impact.js';

/** Reinterpretation, memories and summaries preserve their original observation identities. */
export function memoryObservationKeys(
  store: Store,
  artifacts: ArtifactStore,
  hashes: string[],
  seen = new Set<string>(),
): string[] {
  const result = new Set<string>();
  for (const version of hashes) {
    if (seen.has(version)) continue;
    seen.add(version);
    const memory = store.getRecord<TaskMemoryEntry>('task-memory-version', version);
    const shared =
      store.getRecord<ProjectExperience>('project-memory-version', version) ??
      store.getRecord<ProjectExperience>('personal-memory-version', version);
    const refs = memory ? sourceHashes(memory) : shared ? [shared.sourceMemoryVersion] : null;
    if (refs?.length) {
      for (const key of memoryObservationKeys(store, artifacts, refs, seen)) result.add(key);
      continue;
    }
    const checked = store
      .listRecords<{ reportHash: string; observationKeys: string[] }>('composition-validation')
      .filter((r) => r.reportHash === version)
      .flatMap((r) => r.observationKeys);
    if (checked.length) {
      checked.forEach((key) => result.add(key));
      continue;
    }
    try {
      const raw = JSON.parse(artifacts.read(version, 1048576).toString('utf8'));
      const observation = ObservationSchema.safeParse(raw);
      if (observation.success) {
        result.add(
          `observation:${observation.data.observationId}:${observation.data.programHash}:${observation.data.environmentHash}`,
        );
        continue;
      }
      if (
        Array.isArray(raw.sourceRefs) &&
        raw.sourceRefs.length &&
        raw.sourceRefs.every((r: any) => typeof r.artifactHash === 'string')
      ) {
        for (const key of memoryObservationKeys(
          store,
          artifacts,
          raw.sourceRefs.map((r: any) => r.artifactHash),
          seen,
        ))
          result.add(key);
        continue;
      }
    } catch {
      /* Text originals are identified by their content hash. */
    }
    result.add('source:' + version);
  }
  return [...result].sort();
}
