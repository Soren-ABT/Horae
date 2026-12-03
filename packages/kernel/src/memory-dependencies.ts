import { ProjectManifestSchema, ProjectToolResultSchema } from '../../contracts/src/project.js';
import type { MemoryDependencies } from '../../contracts/src/context-memory.js';
import type { ContextSourceRef } from '../../contracts/src/context-runtime.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { Task } from '../../contracts/src/index.js';
import type { UserToolRequest } from '../../contracts/src/user-task.js';
import type { ScopeToolResult } from './scope-tool-history.js';

function projectRead(artifacts: ArtifactStore, resultHash: string, snapshotHash: string | null) {
  const result = ProjectToolResultSchema.parse(
    JSON.parse(artifacts.read(resultHash).toString('utf8')),
  );
  if (
    result.status !== 'OK' ||
    result.payload.kind !== 'read' ||
    result.manifestHash !== snapshotHash ||
    !result.sourceRefs.length
  )
    throw new Error('MEMORY_PROJECT_READ_REQUIRED');
  return result.sourceRefs;
}

export function captureMemoryDependencies(
  store: Store,
  artifacts: ArtifactStore,
  task: Task,
  sources: ContextSourceRef[],
): MemoryDependencies {
  const grant = store.getRecord<{
    manifestHash: string;
    authorizationVersion: number;
    state: string;
  }>('user-project-grant', task.id);
  const execution = store.getRecord<{ environmentHash?: string; state: string }>(
    'user-execution-grant',
    task.id,
  );
  const base: MemoryDependencies = {
    coverage: 'OPAQUE',
    files: [],
    snapshotHash: grant?.manifestHash ?? null,
    environmentHash: execution?.state === 'ACTIVE' ? (execution.environmentHash ?? null) : null,
  };
  const assessments = store
    .recordsForTask<UserToolRequest>('user-tool-request', task.id)
    .filter(
      (r) =>
        r.state === 'SUCCEEDED' &&
        r.call.name === 'objects.assess' &&
        sources.some((s) => s.artifactHash === r.resultArtifactHash),
    );
  base.conditions = assessments.flatMap((r) =>
    r.call.name === 'objects.assess' ? [r.call.arguments.target] : [],
  );
  if (
    !grant ||
    grant.authorizationVersion !== task.authorizationVersion ||
    grant.state !== 'ACTIVE' ||
    !sources.length
  )
    return base;
  try {
    const manifest = ProjectManifestSchema.parse(
      JSON.parse(artifacts.read(grant.manifestHash).toString('utf8')),
    );
    for (const source of sources) {
      const direct = manifest.entries.filter((e) => e.artifactHash === source.artifactHash);
      if (direct.length === 1) {
        base.files.push({
          path: direct[0]!.path,
          artifactHash: source.artifactHash,
          evidence: { kind: 'UNIQUE_CONTENT' },
        });
        continue;
      }
      const issuedRead =
        store
          .listRecords<UserToolRequest>('user-tool-request')
          .some(
            (r) =>
              r.taskId === task.id &&
              r.state === 'SUCCEEDED' &&
              r.call.name === 'project.read' &&
              r.resultArtifactHash === source.artifactHash,
          ) ||
        store
          .listRecords<ScopeToolResult>('cluster-tool-result')
          .some(
            (r) =>
              r.call?.name === 'project.read' &&
              r.artifactHash === source.artifactHash &&
              store.getRecord<{ taskId: string }>('cluster-scope', r.scopeId)?.taskId === task.id,
          );
      if (!issuedRead) return base;
      const refs = projectRead(artifacts, source.artifactHash, grant.manifestHash);
      for (const ref of refs) {
        if (
          !manifest.entries.some((e) => e.path === ref.path && e.artifactHash === ref.artifactHash)
        )
          return base;
        base.files.push({
          path: ref.path,
          artifactHash: ref.artifactHash,
          evidence: { kind: 'PROJECT_READ', resultHash: source.artifactHash },
        });
      }
    }
    if (base.files.length) {
      base.files = base.files.filter(
        (f, i, all) =>
          all.findIndex((x) => x.path === f.path && x.artifactHash === f.artifactHash) === i,
      );
      base.coverage = 'SOURCE_FILES';
    }
  } catch {
    /* Unstructured and non-file observations retain the conservative dependency policy. */
  }
  return base;
}

/** Legacy hash-only dependencies are precise only when the original file was unique. */
export function memoryFilesVerified(artifacts: ArtifactStore, dependencies: MemoryDependencies) {
  if (dependencies.coverage !== 'SOURCE_FILES' || !dependencies.files.length) return false;
  try {
    const original = ProjectManifestSchema.parse(
      JSON.parse(artifacts.read(dependencies.snapshotHash!).toString('utf8')),
    );
    return dependencies.files.every((file) => {
      const matches = original.entries.filter((e) => e.artifactHash === file.artifactHash);
      if (!matches.some((e) => e.path === file.path)) return false;
      if (file.evidence?.kind === 'PROJECT_READ')
        return projectRead(artifacts, file.evidence.resultHash, dependencies.snapshotHash).some(
          (r) => r.path === file.path && r.artifactHash === file.artifactHash,
        );
      return matches.length === 1;
    });
  } catch {
    return false;
  }
}

export function changedMemoryFiles(
  artifacts: ArtifactStore,
  dependencies: MemoryDependencies,
  targetSnapshotHash: string,
): string | null {
  try {
    if (!dependencies.snapshotHash) return 'SOURCE_UNAVAILABLE';
    artifacts.read(dependencies.snapshotHash);
    if (!memoryFilesVerified(artifacts, dependencies))
      return dependencies.snapshotHash === targetSnapshotHash ? null : 'PROJECT_SOURCE_CHANGED';
    const target = ProjectManifestSchema.parse(
      JSON.parse(artifacts.read(targetSnapshotHash).toString('utf8')),
    );
    return dependencies.files.every((f) =>
      target.entries.some((e) => e.path === f.path && e.artifactHash === f.artifactHash),
    )
      ? null
      : 'MEMORY_FILE_DEPENDENCY_CHANGED';
  } catch {
    return 'SOURCE_UNAVAILABLE';
  }
}
