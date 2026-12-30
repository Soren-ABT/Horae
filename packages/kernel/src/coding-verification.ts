import { createHash } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/index.js';
import { ExecutionOutputSchema, ExecutionRequestSchema } from '../../contracts/src/execution.js';
import {
  ExecutionToolResultSchema,
  WorkspaceRunToolSchema,
  type ExecutionJob,
  type UserExecutionGrant,
} from '../../contracts/src/user-execution.js';
import { USER_TASK_LIMITS, type UserToolRequest } from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { UserResultContext, UserResultPort } from './user-result-types.js';
import { qualifyNarrative } from './coding-claims.js';
import { excerptTruncated } from './execution-output.js';
import { rootRequestId } from './native-request-id.js';

const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

// A retry with a different deadline still checks the same command. Retain
// argv, cwd, workspace revision, exports and broker in the scope identity.
export function checkIdentity(
  request: Pick<UserToolRequest, 'call' | 'argsHash'>,
  job?: Pick<ExecutionJob, 'environmentId' | 'environmentRevision'>,
) {
  if (request.call?.name !== 'workspace.run' || !request.call.arguments) return request.argsHash;
  const { timeoutMs: _deadline, ...scope } = request.call.arguments;
  return digest([scope, job?.environmentId ?? null, job?.environmentRevision ?? null]);
}

type Head = Pick<
  UserToolRequest,
  | 'taskId'
  | 'inputVersion'
  | 'contractVersion'
  | 'authorizationVersion'
  | 'workspaceId'
  | 'revisionHash'
>;
type Status = 'NO_EXECUTION' | 'INCOMPLETE' | 'FAILED' | 'EXIT_ZERO';
export type CodingExecutionEvidence = { status: Status; requests: string[] };

function outcome(
  r: UserToolRequest,
  job: ExecutionJob | undefined,
  artifacts: Pick<ArtifactStore, 'read'>,
): Status {
  const index = r.batchIndex ?? 0;
  if (
    r.call?.name !== 'workspace.run' ||
    !r.sourceTurnId ||
    !r.sourceOperationId ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    r.id !== rootRequestId(r.sourceOperationId, index) ||
    !/^[a-f0-9]{64}$/.test(r.sourceProposalHash) ||
    !/^[a-f0-9]{64}$/.test(r.capabilityManifestHash) ||
    !r.attemptId ||
    !r.receiptArtifactHash ||
    !r.resultArtifactHash ||
    r.state !== 'SUCCEEDED' ||
    r.resultStatus !== 'OK' ||
    !WorkspaceRunToolSchema.safeParse(r.call).success ||
    r.argsHash !== digest(r.call) ||
    r.call.arguments.expectedRevisionHash !== r.revisionHash ||
    !job ||
    job.id !== r.executionJobId ||
    job.toolRequestId !== r.id ||
    job.taskId !== r.taskId ||
    job.workspaceId !== r.workspaceId ||
    job.workspaceRevisionHash !== r.revisionHash ||
    job.inputVersion !== r.inputVersion ||
    job.contractVersion !== r.contractVersion ||
    job.authorizationVersion !== r.authorizationVersion ||
    job.state !== 'CLEANED' ||
    job.outcome !== 'EXITED' ||
    job.action !== null ||
    job.resultArtifactHash !== r.resultArtifactHash ||
    job.startReleased !== true ||
    job.stopRequested !== false ||
    job.timeoutMs !== r.call.arguments.timeoutMs ||
    !job.handle ||
    !job.output ||
    job.observation?.state !== 'EXITED' ||
    job.observation.oomKilled === true
  )
    return 'INCOMPLETE';
  try {
    const {
      request: command,
      environment,
      profileHash,
      requestHash,
      inputManifestHash,
    } = job.descriptor;
    if (
      !ExecutionRequestSchema.safeParse(command).success ||
      !ExecutionOutputSchema.safeParse(job.output).success ||
      canonicalJson(r.consumer ?? null) !== canonicalJson(job.consumer ?? null) ||
      canonicalJson(r.originRuntime ?? null) !== canonicalJson(job.originRuntime ?? null) ||
      job.environmentId !== environment.id ||
      job.environmentRevision !== environment.revision ||
      inputManifestHash !== r.manifestHash ||
      requestHash !== digest({ request: command, environment, profileHash }) ||
      job.handle.requestHash !== requestHash ||
      canonicalJson(job.observation.handle) !== canonicalJson(job.handle) ||
      canonicalJson(job.output.observation) !== canonicalJson(job.observation) ||
      command.operationId !== r.id ||
      command.taskId !== r.taskId ||
      command.jobId !== job.id ||
      command.workspaceRevisionHash !== r.revisionHash ||
      command.timeoutMs !== r.call.arguments.timeoutMs ||
      command.cwdRelative !== r.call.arguments.cwdRelative ||
      canonicalJson(command.exportPaths ?? null) !==
        canonicalJson(r.call.arguments.exportPaths ?? null) ||
      canonicalJson(command.programBroker ?? null) !==
        canonicalJson(r.call.arguments.programBroker ?? null) ||
      canonicalJson(command.argv) !== canonicalJson(r.call.arguments.argv)
    )
      return 'INCOMPLETE';
    const receipt = artifacts.read(r.receiptArtifactHash, 8192).toString('utf8');
    if (
      receipt !==
      canonicalJson({
        version: 1,
        requestId: r.id,
        attemptId: r.attemptId,
        jobId: job.id,
        argsHash: r.argsHash,
        executorVersion: environment.profile,
        resultArtifactHash: r.resultArtifactHash,
      })
    )
      return 'INCOMPLETE';
    const result = ExecutionToolResultSchema.parse(
      JSON.parse(artifacts.read(r.resultArtifactHash, 32768).toString('utf8')),
    );
    if (
      result.workspaceId !== r.workspaceId ||
      result.revisionHash !== r.revisionHash ||
      result.snapshotId !== r.snapshotId ||
      result.manifestHash !== r.manifestHash ||
      result.status !== 'OK' ||
      result.truncated ||
      result.nextCursor !== null ||
      result.nextOffsetBytes !== null ||
      result.payload.outcome !== 'EXITED' ||
      result.payload.jobId !== job.id ||
      result.payload.stdoutHash !== job.output.stdoutHash ||
      result.payload.stderrHash !== job.output.stderrHash ||
      result.payload.artifactManifestHash !== job.output.artifactManifestHash ||
      result.payload.truncated !== excerptTruncated(job.output) ||
      result.payload.exitCode === null ||
      result.payload.exitCode !== job.observation.exitCode
    )
      return 'INCOMPLETE';
    return result.payload.exitCode === 0 ? 'EXIT_ZERO' : 'FAILED';
  } catch {
    // Missing or malformed historical evidence cannot certify a check.
    return 'INCOMPLETE';
  }
}

export function executionEvidence(
  head: Head,
  requests: readonly UserToolRequest[],
  job: (id: string) => ExecutionJob | undefined,
  artifacts: Pick<ArtifactStore, 'read'>,
): CodingExecutionEvidence {
  // The newest complete result wins for each command. An incomplete
  // retry may not erase the last failure, but does supersede a success.
  // Resolve each scope backwards, preserving the original first-seen order.
  type Check = { status: Status; id: string; first: number; resolved: boolean };
  const checks = new Map<string, Check>();
  for (let i = requests.length - 1; i >= 0; i--) {
    const r = requests[i]!;
    if (
      r.call?.name !== 'workspace.run' ||
      !head.workspaceId ||
      !head.revisionHash ||
      r.taskId !== head.taskId ||
      (r.consumer &&
        (r.consumer.taskId !== head.taskId ||
          r.consumer.scopeId !== null ||
          r.consumer.workUnitId !== null)) ||
      (r.originRuntime && r.originRuntime.taskId !== head.taskId) ||
      r.workspaceId !== head.workspaceId ||
      r.revisionHash !== head.revisionHash ||
      r.inputVersion !== head.inputVersion ||
      r.contractVersion !== head.contractVersion ||
      r.authorizationVersion !== head.authorizationVersion
    )
      continue;
    const record = r.executionJobId ? job(r.executionJobId) : undefined;
    const key = checkIdentity(r, record);
    const newer = checks.get(key);
    if (newer) {
      newer.first = i;
      if (newer.resolved) continue;
    }
    const status = outcome(r, record, artifacts);
    if (!newer || status === 'FAILED')
      checks.set(key, { status, id: r.id, first: i, resolved: status !== 'INCOMPLETE' });
    else if (status === 'EXIT_ZERO') newer.resolved = true;
  }
  const rows = [...checks.values()].sort((a, b) => a.first - b.first);
  return {
    status: !rows.length
      ? 'NO_EXECUTION'
      : rows.some((c) => c.status === 'FAILED')
        ? 'FAILED'
        : rows.some((c) => c.status === 'INCOMPLETE')
          ? 'INCOMPLETE'
          : 'EXIT_ZERO',
    requests: rows.map((c) => c.id),
  };
}

const notices: Record<Status, [string, string]> = {
  NO_EXECUTION: [
    'No run receipt for this revision. Test results are unverified.',
    '当前版本没有执行回执，测试结果未经验证。',
  ],
  INCOMPLETE: [
    'Execution evidence is incomplete for this revision. Test results are unverified.',
    '当前版本的执行证据不完整，测试结果未经验证。',
  ],
  FAILED: [
    'A command failed on this revision. Test success is unverified.',
    '当前版本有命令执行失败，无法确认测试通过。',
  ],
  EXIT_ZERO: [
    'Recorded commands exited with code 0. Test coverage and individual results are unverified.',
    '已记录的命令退出码为 0，测试覆盖范围和各项结果未经独立验证。',
  ],
};

export function qualifyTestClaims(
  text: string,
  evidence: () => CodingExecutionEvidence,
  maxCharacters?: number,
  previous?: string,
) {
  let result: CodingExecutionEvidence | undefined;
  const explained = new Set<boolean>();
  const output = qualifyNarrative(
    text,
    (zh, history) => {
      if (history) {
        result ??= evidence();
        if (history === 'earlier') return 'Test results for that revision are unverified.';
        return (
          'I cannot verify the reported test results' + (history === 'yesterday' ? ' from' : '')
        );
      }
      if (explained.has(zh)) return zh ? '未验证。' : 'Unverified.';
      explained.add(zh);
      result ??= evidence();
      return notices[result.status][zh ? 1 : 0];
    },
    maxCharacters ?? USER_TASK_LIMITS.messageBytes,
    maxCharacters === undefined ? Buffer.byteLength : (s) => s.length,
    previous,
  );
  if (result) return { text: output, evidence: result };
}

// Read only earlier root executions on this version. A current check may
// precede the 20-row view by hundreds of unrelated file operations.
// Start with the small set of executions on this head, then seek their
// source turns by primary key. A store without the partial index still
// applies the same checks, including exact TEXT source ids. The unary +
// keeps SQLite from scanning a task/ordinal range for each execution.
// json_extract has no column affinity to remove here. A request without
// a released job can signal an incomplete retry but can never prove an exit.
// A released job must be tied to the actual issued proposal and tool manifest.
export function priorExecutionRequests(store: Pick<Store, 'db'>, head: Head, ordinal: number) {
  if (!head.workspaceId || !head.revisionHash) return [];
  const rows = store.db
    .prepare(
      `
    SELECT r.json AS request
    FROM records r CROSS JOIN records t
    WHERE r.kind='user-tool-request' AND json_extract(r.json,'$.taskId')=@task
      AND json_extract(r.json,'$.call.name')='workspace.run'
      AND json_extract(r.json,'$.revisionHash')=@revision
      AND json_extract(r.json,'$.workspaceId')=@workspace
      AND json_extract(r.json,'$.inputVersion')=@input
      AND json_extract(r.json,'$.contractVersion')=@contract
      AND json_extract(r.json,'$.authorizationVersion')=@authorization
      AND json_extract(r.json,'$.id')=+r.id
      AND (json_type(r.json,'$.originRuntime') IS NULL
        OR json_extract(r.json,'$.originRuntime.taskId')=@task)
      AND NOT EXISTS(SELECT 1 FROM records s WHERE s.kind='cluster-tool-scope' AND s.id=r.id)
      AND t.kind='user-turn' AND json_type(r.json,'$.sourceTurnId')='text'
      AND t.id=json_extract(r.json,'$.sourceTurnId')
      AND json_extract(t.json,'$.id')=json_extract(r.json,'$.sourceTurnId')
      AND +json_extract(t.json,'$.taskId')=@task
      AND json_type(t.json,'$.ordinal')='integer'
      AND json_extract(t.json,'$.ordinal') BETWEEN 1 AND @ordinal-1
      AND json_extract(t.json,'$.status')='SETTLED'
      AND json_extract(t.json,'$.reasoning') IS NULL
      AND json_extract(t.json,'$.reasoningAdvisory') IS NULL
      AND json_extract(t.json,'$.collaboration') IS NULL
      AND json_extract(t.json,'$.duringDialogue') IS NULL
      AND json_extract(t.json,'$.dialogueReportWorkUnitId') IS NULL
      AND json_extract(t.json,'$.legacyDialogueReportWorkUnitId') IS NULL
      AND json_extract(t.json,'$.inputVersion')=@input
      AND json_extract(t.json,'$.contractVersion')=@contract
      AND json_extract(r.json,'$.sourceOperationId')=json_extract(t.json,'$.operationId')
      AND (json_type(r.json,'$.consumer') IS NULL OR (
        json_extract(r.json,'$.consumer.taskId')=@task
        AND json_extract(r.json,'$.consumer.runId')=json_extract(t.json,'$.runId')
        AND json_type(r.json,'$.consumer.scopeId')='null'
        AND json_type(r.json,'$.consumer.workUnitId')='null'))
      AND (json_extract(r.json,'$.executionJobId') IS NULL OR (
        json_extract(t.json,'$.proposalKind')='tool'
        AND json_extract(t.json,'$.responseArtifactHash')=json_extract(r.json,'$.sourceProposalHash')
        AND json_extract(t.json,'$.capabilityManifestHash')=json_extract(r.json,'$.capabilityManifestHash')))
    ORDER BY json_extract(t.json,'$.ordinal'),COALESCE(json_extract(r.json,'$.batchIndex'),0),r.id
  `,
    )
    .all({
      task: head.taskId,
      ordinal,
      input: head.inputVersion,
      contract: head.contractVersion,
      workspace: head.workspaceId,
      revision: head.revisionHash,
      authorization: head.authorizationVersion,
    }) as { request: string }[];
  return rows.map((r) => JSON.parse(r.request) as UserToolRequest);
}

export function verifiedCodingReply(
  store: Store,
  artifacts: ArtifactStore,
  host: UserResultPort,
  ctx: UserResultContext,
  text: string,
  maxCharacters?: number,
  previous?: string,
) {
  const { task, turn } = ctx;
  if (
    task.mode !== 'coding' ||
    ctx.fileCheck ||
    ctx.staleReport ||
    turn.reasoning ||
    turn.duringDialogue ||
    (turn.reasoningAdvisory?.consumer?.scopeId &&
      turn.reasoningAdvisory.consumer.scopeId !== 'root')
  )
    return;
  return qualifyTestClaims(
    text,
    () => {
      if (ctx.verification) return ctx.verification;
      const ws = host.workspace(task.id);
      const grant = store.getRecord<UserExecutionGrant>('user-execution-grant', task.id);
      if (
        ws?.state !== 'ACTIVE' ||
        ws.authorizationVersion !== task.authorizationVersion ||
        grant?.state !== 'ACTIVE' ||
        grant.taskId !== task.id ||
        grant.authorizationVersion !== task.authorizationVersion ||
        turn.inputVersion !== task.inputVersion ||
        turn.contractVersion !== task.contractVersion ||
        !task.allowedCapabilities.includes('workspace.run')
      )
        return { status: 'NO_EXECUTION', requests: [] };
      const head = {
        taskId: task.id,
        workspaceId: ws.id,
        revisionHash: ws.revisionHash,
        inputVersion: task.inputVersion,
        contractVersion: task.contractVersion,
        authorizationVersion: task.authorizationVersion,
      };
      return executionEvidence(
        head,
        priorExecutionRequests(store, head, turn.ordinal).filter((r) =>
          host.toolResultDisclosable(task, r),
        ),
        (id) => {
          const job = store.getRecord<ExecutionJob>('execution-job', id);
          if (
            job &&
            job.environmentId === grant.environmentId &&
            job.environmentRevision === grant.environmentRevision &&
            job.descriptor?.environment &&
            digest(job.descriptor.environment) === grant.environmentHash
          )
            return job;
        },
        artifacts,
      );
    },
    maxCharacters,
    previous,
  );
}
