import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { ContextSourceRef, TaskMemoryEntry } from '../../contracts/src/context-runtime.js';
import type { ProjectExperience } from '../../contracts/src/runtime-learning.js';

export const MEMORY_SOURCE_KINDS = [
  'memory',
  'project-memory',
  'personal-memory',
  'memory-case',
] as const;
export function memoryIdentity(kind: string, id: string, version: string) {
  if (!(MEMORY_SOURCE_KINDS as readonly string[]).includes(kind)) return undefined;
  return { kind, id: id.startsWith(kind + ':') ? id.slice(kind.length + 1) : id, version };
}

/** Resolve current versions through the existing immutable memory records. */
export function memorySourceChange(
  store: Store,
  artifacts: ArtifactStore,
  hashes: string[],
  seen = new Set<string>(),
  published = false,
  owners = new Map<string, string>(),
): string | null {
  for (const version of hashes) {
    if (seen.has(version)) continue;
    const path = new Set(seen);
    path.add(version);
    try {
      artifacts.read(version);
    } catch {
      return 'SOURCE_UNAVAILABLE';
    }
    const local = store.getRecord<TaskMemoryEntry>('task-memory-version', version);
    if (local) {
      const current = store.getRecord<TaskMemoryEntry>('task-memory', local.id);
      const sourceTask = store.getRecord<{ authorizationVersion: number }>('task', local.taskId);
      if (!current || current.state !== 'ACTIVE') return 'UPSTREAM_MEMORY_CHANGED';
      if (current.version !== version) {
        let predecessor = owners.get(local.id) === current.version ? current.previousVersion : null;
        const chain = new Set<string>();
        while (predecessor && predecessor !== version && !chain.has(predecessor)) {
          chain.add(predecessor);
          predecessor =
            store.getRecord<TaskMemoryEntry>('task-memory-version', predecessor)?.previousVersion ??
            null;
        }
        if (predecessor !== version) return 'UPSTREAM_MEMORY_CHANGED';
      }
      const nested = new Map(owners);
      nested.set(local.id, current.version);
      if (
        !published &&
        sourceTask &&
        sourceTask.authorizationVersion !== local.authorizationVersion
      )
        return 'SOURCE_AUTHORITY_CHANGED';
      if (!published && foreignSourceAccessChanged(store, local)) return 'SOURCE_ACCESS_CHANGED';
      const reason = memorySourceChange(
        store,
        artifacts,
        sourceHashes(local),
        path,
        published,
        nested,
      );
      if (reason) return reason;
    }
    const personal = store.getRecord<ProjectExperience>('personal-memory-version', version);
    const shared =
      personal ?? store.getRecord<ProjectExperience>('project-memory-version', version);
    if (shared) {
      const current = store.getRecord<ProjectExperience>(
        personal ? 'personal-memory' : 'project-memory',
        shared.id,
      );
      if (!current || current.version !== version || current.status !== 'ACTIVE')
        return 'UPSTREAM_MEMORY_CHANGED';
      const reason = memorySourceChange(
        store,
        artifacts,
        [shared.sourceMemoryVersion],
        path,
        published || !!personal,
        owners,
      );
      if (reason) return reason;
    }
  }
  return null;
}
export function foreignSourceAccessChanged(
  store: Store,
  entry: Pick<TaskMemoryEntry, 'taskId' | 'sourceBindings'>,
) {
  for (const binding of entry.sourceBindings ?? []) {
    const transfer = store.getRecord<{
      tasks: Array<{ taskId: string; authorizationVersion: number }>;
    }>('memory-transfer-snapshot', binding.artifactHash);
    if (transfer)
      for (const source of transfer.tasks) {
        const task = store.getRecord<{ authorizationVersion: number }>('task', source.taskId);
        const project = store.getRecord<{ projectId: string }>(
          'navigation-conversation',
          source.taskId,
        )?.projectId;
        const own = store.getRecord<{ projectId: string }>(
          'navigation-conversation',
          entry.taskId,
        )?.projectId;
        const frozen =
          store.getRecord<{ preferences: { memoryProjectIds?: string[] } }>(
            'task-resources',
            entry.taskId,
          )?.preferences.memoryProjectIds ?? [];
        const current =
          store.getRecord<{ memoryProjectIds?: string[] }>('resource-preferences', 'current')
            ?.memoryProjectIds ?? [];
        if (
          task?.authorizationVersion !== source.authorizationVersion ||
          !project ||
          (project !== own && (!frozen.includes(project) || !current.includes(project)))
        )
          return true;
      }
    if (binding.kind !== 'memory-case') continue;
    const identity =
      binding.memoryIdentity ?? memoryIdentity(binding.kind, binding.id, binding.artifactHash);
    const origin = identity
      ? store.getRecord<TaskMemoryEntry>('task-memory-version', identity.version)
      : null;
    const project = origin
      ? store.getRecord<{ projectId: string }>('navigation-conversation', origin.taskId)?.projectId
      : null;
    const frozen =
      store.getRecord<{ preferences: { memoryProjectIds?: string[] } }>(
        'task-resources',
        entry.taskId,
      )?.preferences.memoryProjectIds ?? [];
    const current =
      store.getRecord<{ memoryProjectIds?: string[] }>('resource-preferences', 'current')
        ?.memoryProjectIds ?? [];
    if (!project || !frozen.includes(project) || !current.includes(project)) return true;
  }
  return false;
}
export function sourceHashes(entry: {
  sources: Array<{ artifactHash: string }>;
  sourceBindings?: ContextSourceRef[];
}) {
  return [
    ...new Set([
      ...entry.sources.map((s) => s.artifactHash),
      ...(entry.sourceBindings ?? []).flatMap((s) => [
        s.artifactHash,
        ...(s.derivedFrom ?? []).map((r) => r.artifactHash),
      ]),
    ]),
  ];
}
