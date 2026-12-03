import { ArtifactStore } from '../../../storage/src/index.js';
import { Engine } from '../engine.js';
import { type Operation } from '../../../contracts/src/index.js';
import type {
  UserMessageRecord,
  UserTurnRecord,
  UserToolRequest,
} from '../../../contracts/src/user-task.js';
import type { Store } from '../../../storage/src/index.js';

export interface ArtifactsRequestsPorts {
  store: Store;
  artifacts: ArtifactStore;
  engine: Pick<
    Engine,
    | 'coordinationArtifactReferenced'
    | 'clusterArtifactReferenced'
    | 'projectArtifactReferenced'
    | 'executionArtifactReferenced'
    | 'knowledgeArtifactReferenced'
    | 'workspaceArtifactReferenced'
  >;
}

async function handleArtifactPut(
  ports: ArtifactsRequestsPorts,
  payload?: unknown,
): Promise<unknown> {
  let result: unknown;
  if (typeof payload !== 'string') throw new Error('INVALID_ARTIFACT');
  result = ports.artifacts.put(payload);
  return result;
}

async function handleArtifactRead(
  ports: ArtifactsRequestsPorts,
  payload?: unknown,
): Promise<unknown> {
  let result: unknown;
  const hash = String(payload);
  const referenced =
    ports.store
      .listRecords<Operation>('operation')
      .some((operation) => operation.artifactHash === hash) ||
    ports.store
      .listRecords<UserMessageRecord>('user-message')
      .some((message) => message.artifactHash === hash) ||
    ['research-policy', 'research-dossier', 'research-check', 'task-attachment'].some((kind) =>
      ports.store
        .listRecords<{ taskId: string; artifactHash: string }>(kind)
        .some(
          (record) =>
            record.artifactHash === hash &&
            ports.store.getRecord<{ taskId: string }>('user-root', record.taskId)?.taskId ===
              record.taskId,
        ),
    ) ||
    ports.store
      .listRecords<{ taskId: string; artifactHash: string }>('user-handoff')
      .some(
        (handoff) =>
          handoff.artifactHash === hash &&
          ports.store.getRecord<{ taskId: string }>('user-root', handoff.taskId)?.taskId ===
            handoff.taskId,
      ) ||
    ports.store
      .listRecords<{ taskId: string; configArtifactHash: string }>('user-collaboration')
      .some(
        (collaboration) =>
          collaboration.configArtifactHash === hash &&
          ports.store.getRecord<{ taskId: string }>('user-root', collaboration.taskId)?.taskId ===
            collaboration.taskId,
      ) ||
    ports.store
      .listRecords<{ taskId: string; artifactHash: string; stageArtifactHash: string }>(
        'user-collaboration-stage',
      )
      .some(
        (stage) =>
          (stage.artifactHash === hash || stage.stageArtifactHash === hash) &&
          ports.store.getRecord<{ taskId: string }>('user-root', stage.taskId)?.taskId ===
            stage.taskId,
      ) ||
    ports.store
      .listRecords<UserTurnRecord>('user-turn')
      .some(
        (turn) =>
          turn.contextArtifactHash === hash ||
          turn.capabilityManifestHash === hash ||
          turn.requestArtifactHash === hash ||
          turn.responseArtifactHash === hash,
      ) ||
    ports.store
      .listRecords<UserToolRequest>('user-tool-request')
      .some(
        (request) =>
          request.resultArtifactHash === hash ||
          request.receiptArtifactHash === hash ||
          request.capabilityManifestHash === hash,
      ) ||
    ports.engine.coordinationArtifactReferenced(hash) ||
    ports.engine.clusterArtifactReferenced(hash) ||
    ports.engine.projectArtifactReferenced(hash) ||
    ports.engine.executionArtifactReferenced(hash) ||
    ports.engine.knowledgeArtifactReferenced(hash) ||
    ports.engine.workspaceArtifactReferenced(hash);
  if (!referenced) throw new Error('ARTIFACT_NOT_REFERENCED');
  const content = ports.artifacts.read(hash);
  if (content.length > 256 * 1024) throw new Error('ARTIFACT_TOO_LARGE_FOR_PREVIEW');
  result = { hash, size: content.length, content: content.toString('utf8') };
  return result;
}
export const ArtifactsRequests = {
  'artifact.put': handleArtifactPut,
  'artifact.read': handleArtifactRead,
};
