import type {
  UserMessageRecord,
  UserRunRecord,
  UserToolRequest,
  UserTurnRecord,
} from '../../contracts/src/user-task.js';
import type { ExecutionJob } from '../../contracts/src/user-execution.js';
import { ExecutionArtifactManifestSchema } from '../../contracts/src/execution.js';
import {
  SessionExecutionSourceSchema,
  type SessionExecutionSource,
} from '../../contracts/src/session-bundle.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';

type Reader = Pick<ArtifactStore, 'read'>;

/** Read a task's projected provenance without retaining execution descriptors or model requests. */
function* records<T>(store: Store, kind: string, taskId: string): Generator<T> {
  const rows = store.db
    .prepare(
      "SELECT json FROM records WHERE kind=? AND json_extract(json,'$.taskId')=? ORDER BY id",
    )
    .iterate(kind, taskId) as Iterable<{ json: string }>;
  for (const row of rows) yield JSON.parse(row.json) as T;
}

export function executionSource(
  store: Store,
  artifacts: Reader,
  sessionId: string,
  revision: number,
  messages: readonly UserMessageRecord[],
): SessionExecutionSource {
  return SessionExecutionSourceSchema.parse({
    sessionId,
    revision,
    messages: messages.map(({ sequence, id, turnId, operationId }) => ({
      sequence,
      id,
      turnId,
      operationId,
    })),
    runs: Array.from(records<UserRunRecord>(store, 'user-run', sessionId), (record) => ({
      id: record.id,
      previousRunId: record.previousRunId ?? null,
      state: record.state,
      stepsAllocated: record.stepsAllocated,
    })),
    turns: Array.from(records<UserTurnRecord>(store, 'user-turn', sessionId), (record) => ({
      id: record.id,
      runId: record.runId,
      operationId: record.operationId,
      ordinal: record.ordinal,
      status: record.status,
      startedAt: record.startedAt ?? null,
      settledAt: record.settledAt ?? null,
      requestHash: record.requestArtifactHash,
      responseHash: record.responseArtifactHash,
    })),
    tools: Array.from(
      records<UserToolRequest>(store, 'user-tool-request', sessionId),
      (record) => ({
        id: record.id,
        turnId: record.sourceTurnId,
        operationId: record.sourceOperationId,
        tool: record.call.name,
        state: record.state,
        argsHash: record.argsHash,
        resultHash: record.resultArtifactHash,
        receiptHash: record.receiptArtifactHash,
      }),
    ),
    jobs: Array.from(records<ExecutionJob>(store, 'execution-job', sessionId), (job) => {
      const hash = job.output?.artifactManifestHash;
      const manifestBytes = hash ? artifacts.read(hash) : null;
      const output = manifestBytes
        ? ExecutionArtifactManifestSchema.parse(JSON.parse(manifestBytes.toString('utf8')))
        : null;
      return {
        id: job.id,
        toolRequestId: job.toolRequestId,
        state: job.state,
        outcome: job.outcome,
        environmentId: job.environmentId,
        environmentRevision: job.environmentRevision,
        workspaceRevisionHash: job.workspaceRevisionHash,
        requestHash: job.descriptor.requestHash,
        resultHash: job.resultArtifactHash,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        exitCode: job.observation?.exitCode ?? job.output?.observation.exitCode ?? null,
        stdout: job.output ? { hash: job.output.stdoutHash, size: job.output.stdoutBytes } : null,
        stderr: job.output ? { hash: job.output.stderrHash, size: job.output.stderrBytes } : null,
        outputManifest: hash && manifestBytes ? { hash, size: manifestBytes.length } : null,
        files:
          output?.entries.map((entry) => ({
            path: entry.path,
            hash: entry.artifactHash,
            size: entry.size,
          })) ?? [],
      };
    }),
  });
}
