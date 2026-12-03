import { canonicalJson } from '../../contracts/src/index.js';
import type { ProjectExperience } from '../../contracts/src/runtime-learning.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';

/** Scope-specific authorities validate access and review before entering this shared CAS commit. */
export function commitMemoryPublication(
  store: Store,
  artifacts: ArtifactStore,
  target: 'PROJECT' | 'PERSONAL',
  entry: ProjectExperience,
) {
  const kind = target === 'PROJECT' ? 'project-memory' : 'personal-memory';
  const sequence = store.appendEvent({
    taskId: entry.sourceTaskId,
    type: target === 'PROJECT' ? 'ProjectExperienceCommitted' : 'PersonalExperienceCommitted',
    payload: { id: entry.id, status: entry.status, proposalId: entry.proposalId },
  });
  const { version: _, ...body } = { ...entry, sequence },
    version = artifacts.put(canonicalJson(body)).hash,
    saved = { ...body, version };
  store.putRecord(kind, entry.id, saved);
  store.putRecord(kind + '-version', version, saved);
  return { status: entry.status, entryId: entry.id, version };
}
export function acceptMemoryPublication(
  store: Store,
  artifacts: ArtifactStore,
  target: 'PROJECT' | 'PERSONAL',
  proposal: ProjectExperience,
  acceptedBy: string,
) {
  const kind = target === 'PROJECT' ? 'project-memory' : 'personal-memory',
    current = store.getRecord<ProjectExperience>(kind, proposal.id);
  if ((current?.version ?? null) !== proposal.expectedVersion) {
    store.putRecord(kind + '-proposal', proposal.proposalId, {
      ...proposal,
      status: 'CONFLICTED',
      reason: 'EXPERIENCE_VERSION_CONFLICT',
    });
    return { status: 'CONFLICTED', currentVersion: current?.version ?? null };
  }
  const result = commitMemoryPublication(store, artifacts, target, {
    ...proposal,
    status: 'ACTIVE',
    acceptedBy,
    previousVersion: current?.version ?? null,
  });
  store.putRecord(kind + '-proposal', proposal.proposalId, {
    ...proposal,
    status: 'ACTIVE',
    acceptedBy,
  });
  return result;
}
