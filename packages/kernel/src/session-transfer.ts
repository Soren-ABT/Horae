import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, HoraeError, IdentifierSchema } from '../../contracts/src/index.js';
import type { SessionArchive, SessionTranscript } from '../../contracts/src/session-api.js';
import {
  ImportSessionArchiveSchema,
  MAX_SESSION_ARCHIVE_BYTES,
} from '../../contracts/src/session-archive.js';
import type { UserMessageRecord, UserTaskState } from '../../contracts/src/user-task.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type { ApprovalAuthority } from './approval-state.js';
import type { Engine, TaskView } from './engine.js';
import type { ModelResourceAuthority } from './model-resources.js';
import type { NavigationAuthority } from './navigation-state.js';
import { prepareResourceTask } from './task-resource-open.js';
import { publicSessionHistory } from './session-public-history.js';
import { requireUserSession } from './session-records.js';
import { importedSessionBundle } from './session-bundle-manifest.js';

import { HistoricalToolOutcome } from './historical-tool-outcome.js';
const exportInput = z.strictObject({ taskId: IdentifierSchema });

function checksum(transcript: SessionTranscript) {
  return createHash('sha256').update(canonicalJson(transcript)).digest('hex');
}

function checkSize(archive: SessionArchive) {
  if (Buffer.byteLength(canonicalJson(archive)) > MAX_SESSION_ARCHIVE_BYTES)
    throw new HoraeError('SESSION_ARCHIVE_TOO_LARGE', 'The portable transcript exceeds one MiB.');
}

export function exportSessionArchive(
  store: Pick<Store, 'getRecord' | 'db'>,
  artifacts: Pick<ArtifactStore, 'read'>,
  raw: unknown,
): SessionArchive {
  const { taskId } = exportInput.parse(raw);
  const { task, root } = requireUserSession(store, taskId);
  const attachments = store.db
    .prepare(
      `SELECT 1 FROM records WHERE kind='task-attachment' AND json_extract(json,'$.taskId')=?
       UNION ALL
       SELECT 1 FROM records WHERE kind='user-message' AND json_extract(json,'$.taskId')=?
         AND (json_array_length(json,'$.attachments')>0 OR coalesce(json_extract(json,'$.attachmentAssociationId'),'')<>'')
       LIMIT 1`,
    )
    .get(taskId, taskId);
  if (
    attachments ||
    store.getRecord<{ attachments: unknown[] }>('history-import', taskId)?.attachments.length ||
    importedSessionBundle(store, artifacts, taskId)?.manifest.attachments.length
  )
    throw new HoraeError(
      'SESSION_ARCHIVE_ATTACHMENTS',
      'Export a portable session bundle to preserve attachment originals.',
    );
  let remaining = MAX_SESSION_ARCHIVE_BYTES;
  const projection = new HistoricalToolOutcome(store, artifacts, taskId);
  const messages = publicSessionHistory(store, taskId, 'archive').map((row) => {
    const { sequence, role, artifactHash } = row;
    let bytes: Buffer;
    try {
      const replacement = projection.message(row);
      bytes = replacement ? Buffer.from(replacement) : artifacts.read(artifactHash, remaining);
    } catch (error) {
      if (error instanceof Error && error.message === 'ARTIFACT_TOO_LARGE_OR_INVALID')
        throw new HoraeError(
          'SESSION_ARCHIVE_LIMIT',
          'A transcript message is too large or unreadable.',
        );
      throw error;
    }
    remaining -= bytes.length;
    return { sequence, role, text: bytes.toString('utf8') };
  });
  const transcript: SessionTranscript = {
    format: 'horae-transcript-v1',
    sourceSessionId: taskId,
    sourceRevision: task.revision,
    mode: task.mode,
    goal: root.goal,
    messages,
  };
  const archive = { transcript, sha256: checksum(transcript) };
  checkSize(archive);
  return archive;
}

/** A restored transcript starts with fresh model routing and no issued operation. */
export function importSessionArchive(
  store: Store,
  artifacts: ArtifactStore,
  engine: Engine,
  navigation: NavigationAuthority,
  approvals: ApprovalAuthority,
  resources: ModelResourceAuthority,
  raw: unknown,
): TaskView {
  const input = ImportSessionArchiveSchema.parse(raw);
  const { transcript, sha256 } = input.archive;
  checkSize(input.archive);
  if (checksum(transcript) !== sha256)
    throw new HoraeError('SESSION_ARCHIVE_CHECKSUM_MISMATCH', 'The transcript checksum differs.');
  const view = restoreTextSession(
    { store, artifacts, engine, navigation, approvals, resources },
    input,
    transcript,
  );
  store.appendEvent({
    taskId: view.task.id,
    type: 'UserTranscriptImported',
    payload: { sourceSessionId: transcript.sourceSessionId, sha256 },
  });
  return view;
}

export interface TranscriptRestorePorts {
  store: Store;
  artifacts: ArtifactStore;
  engine: Engine;
  navigation: NavigationAuthority;
  approvals: ApprovalAuthority;
  resources: ModelResourceAuthority;
}

export function restoreTextSession(
  { store, artifacts, engine, navigation, approvals, resources }: TranscriptRestorePorts,
  input: { requestId: string; sessionId?: string | undefined; modelEntryId?: string | undefined },
  transcript: Pick<SessionTranscript, 'goal' | 'mode'> & {
    messages: Array<
      Pick<SessionTranscript['messages'][number], 'sequence' | 'role'> &
        ({ text: string } | { artifactHash: string })
    >;
  },
): TaskView {
  const taskId = input.sessionId ?? input.requestId;
  const { view } = prepareResourceTask(
    engine,
    navigation,
    {
      taskId,
      requestId: input.requestId,
      goal: transcript.goal,
      mode: transcript.mode,
      strategy: 'SINGLE',
      extraReview: false,
      autoReasoning: false,
      ...(input.modelEntryId && { pinnedModelEntryId: input.modelEntryId }),
    },
    approvals,
    resources,
  );
  const state = store.getRecord<UserTaskState>('user-state', taskId)!;
  for (const [index, historical] of transcript.messages.entries()) {
    const message: UserMessageRecord = {
      id: randomUUID(),
      taskId,
      sequence: index + 1,
      role: historical.role,
      inputVersion: view.task.inputVersion,
      contractVersion: view.task.contractVersion,
      artifactHash:
        'artifactHash' in historical
          ? historical.artifactHash
          : artifacts.put(historical.text).hash,
      operationId: null,
      turnId: null,
      kind: historical.role === 'user' ? 'supplement' : 'answer',
    };
    store.putRecord('user-message', message.id, message);
    state.nextMessageSequence = message.sequence + 1;
  }
  store.putRecord('user-state', taskId, state);
  navigation.attachTask(taskId, {});
  return engine.view(taskId);
}
