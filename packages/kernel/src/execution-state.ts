import { randomUUID, createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import {
  ExecutionActionResultSchema,
  ExecutionProbeSchema,
  EXECUTION_ENVIRONMENT,
  type ExecutionProbe,
} from '../../contracts/src/execution.js';
import {
  ExecutionToolResultSchema,
  type ExecutionJob,
  type ExecutionActionRelease,
  type UserExecutionGrant,
  type UserExecutionBudget,
  type WorkspaceRunTool,
  type ExecutionLogPage,
} from '../../contracts/src/user-execution.js';
import { type Store, ArtifactStore } from '../../storage/src/index.js';
import { verifyExecutionArtifacts } from '../../execution/src/artifact-profile.js';
import { prepareExecution } from '../../execution/src/index.js';
import type { UserToolRequest } from '../../contracts/src/user-task.js';
import { RuntimeAuthority } from './runtime-state.js';
import { assertEvaluationCanIssue } from './evaluation-budget.js';
import { readPermissionState } from './permission-state.js';
import { toolRuleView } from './tool-rule-state.js';
import { locationIsActive } from './execution-location-state.js';

const digest = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
export const EXECUTION_TASK_LIMITS = { jobs: 100, timeMs: 3_600_000 } as const;

/** Durable authority only. Docker/network awaits belong exclusively to the external driver. */
export class ExecutionAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  probe(id?: string, revision?: number): ExecutionProbe | null {
    const named =
      id && revision
        ? this.store.getRecord<ExecutionProbe>('execution-environment', digest([id, revision]))
        : null;
    if (named?.environment.profile === 'named-isolated-v1')
      return locationIsActive(this.store, named.environment) ? named : null;
    return this.store.getRecord('execution-environment', 'current') ?? null;
  }
  registerProbe(raw: unknown): ExecutionProbe {
    const probe = ExecutionProbeSchema.parse(raw);
    const { environment } = probe;
    if (environment.profile === 'named-isolated-v1' && !locationIsActive(this.store, environment))
      fail('EXECUTION_LOCATION_REVOKED', 'The selected execution location changed.');
    const key =
      environment.profile === 'named-isolated-v1'
        ? digest([environment.id, environment.revision])
        : 'current';
    this.store.putRecord('execution-environment', key, probe);
    return probe;
  }
  grant(taskId: string): UserExecutionGrant | null {
    return this.store.getRecord('user-execution-grant', taskId) ?? null;
  }
  enable(task: Task, probe = this.probe()): UserExecutionGrant {
    if (!probe || probe.status !== 'AVAILABLE')
      fail(
        'ENVIRONMENT_UNAVAILABLE',
        'The selected isolated execution environment has not passed detection',
      );
    const grant: UserExecutionGrant = {
      taskId: task.id,
      environmentId: probe.environment.id,
      environmentRevision: probe.environment.revision,
      environment: probe.environment,
      environmentHash: digest(probe.environment),
      authorizationVersion: task.authorizationVersion,
      state: 'ACTIVE',
    };
    this.store.putRecord('user-execution-grant', task.id, grant);
    return grant;
  }
  revoke(taskId: string) {
    const grant = this.grant(taskId);
    if (grant) {
      grant.state = 'REVOKED';
      this.store.putRecord('user-execution-grant', taskId, grant);
    }
    this.stop(taskId, 'EXECUTION_REVOKED');
  }
  authorize(task: Task) {
    const grant = this.grant(task.id);
    if (grant) {
      grant.authorizationVersion = task.authorizationVersion;
      if (!task.allowedCapabilities.includes('workspace.run')) grant.state = 'REVOKED';
      this.store.putRecord('user-execution-grant', task.id, grant);
    }
  }
  budget(taskId: string): UserExecutionBudget {
    return (
      this.store.getRecord('execution-budget', taskId) ?? {
        jobsAllocated: 0,
        timeMsUsed: 0,
        timeMsReserved: 0,
      }
    );
  }
  jobs(taskId: string): ExecutionJob[] {
    return this.store
      .recordsForTask<ExecutionJob>('execution-job', taskId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }
  job(taskId: string, id: string): ExecutionJob {
    const job = this.store.getRecord<ExecutionJob>('execution-job', id);
    if (!job || job.taskId !== taskId)
      fail('EXECUTION_NOT_FOUND', 'Execution job is not in this task');
    return job;
  }
  pending(taskId: string) {
    return this.jobs(taskId).filter((j) => j.state !== 'CLEANED');
  }
  private save(job: ExecutionJob, event: string) {
    job.updatedAt = new Date().toISOString();
    this.store.putRecord('execution-job', job.id, job);
    this.store.appendEvent({
      taskId: job.taskId,
      type: event,
      payload: {
        jobId: job.id,
        state: job.state,
        reason: job.reason,
        action: job.action?.kind ?? null,
      },
    });
  }
  stop(taskId: string, reason: string) {
    for (const job of this.pending(taskId)) {
      job.stopRequested = true;
      job.reason = reason;
      this.save(job, 'ExecutionStopRequested');
    }
  }
  stopJob(taskId: string, id: string) {
    const job = this.job(taskId, id);
    if (job.state !== 'CLEANED') {
      job.stopRequested = true;
      job.reason = 'USER_CANCELLED';
      this.save(job, 'ExecutionStopRequested');
    }
    return job;
  }
  create(task: Task, request: UserToolRequest, sandboxAuthorized = false): ExecutionJob {
    const existing = this.store.getRecord<ExecutionJob>(
      'execution-job',
      'exec-' + digest({ taskId: task.id, requestId: request.id }),
    );
    if (existing) return existing;
    assertEvaluationCanIssue(this.store, this.artifacts, task.id);
    new RuntimeAuthority(this.store, this.artifacts).assertCurrent(request.originRuntime, task.id);
    if (request.call.name !== 'workspace.run' || !request.workspaceId || !request.revisionHash)
      fail('EXECUTION_SCOPE_INVALID', 'Execution needs a working copy');
    const grant = this.grant(task.id);
    if (
      !grant ||
      grant.state !== 'ACTIVE' ||
      grant.authorizationVersion !== task.authorizationVersion ||
      !task.allowedCapabilities.includes('workspace.run')
    )
      fail('EXECUTION_NOT_AUTHORIZED', 'Enable isolated execution before running commands');
    if (
      grant.environment?.profile === 'named-isolated-v1' &&
      !locationIsActive(this.store, grant.environment)
    )
      fail('EXECUTION_LOCATION_REVOKED', 'The selected execution location changed.');
    const active = this.pending(task.id);
    if (
      active.some(
        (job) => (job.consumer?.scopeId ?? null) === (request.consumer?.scopeId ?? null),
      ) ||
      active.length >= 8
    )
      fail(
        'UNRESOLVED_EXECUTION',
        'Reconcile this executor’s existing job or wait for an execution slot',
      );
    const budget = this.budget(task.id),
      call = request.call as WorkspaceRunTool;
    if (call.arguments.expectedRevisionHash !== request.revisionHash)
      fail('STALE_WORKSPACE', 'Execution must name the current immutable working copy revision');
    if (
      budget.jobsAllocated >= EXECUTION_TASK_LIMITS.jobs ||
      budget.timeMsUsed + budget.timeMsReserved + call.arguments.timeoutMs >
        EXECUTION_TASK_LIMITS.timeMs
    )
      fail('EXECUTION_BUDGET_EXHAUSTED', 'Execution allocation exhausted');
    const id = 'exec-' + digest({ taskId: task.id, requestId: request.id });
    const descriptor = prepareExecution(
      dirname(this.artifacts.directory),
      {
        jobId: id,
        taskId: task.id,
        operationId: request.id,
        workspaceRevisionHash: request.revisionHash,
        argv: call.arguments.argv,
        ...(call.arguments.cwdRelative ? { cwdRelative: call.arguments.cwdRelative } : {}),
        timeoutMs: call.arguments.timeoutMs,
        outputLimitBytes: 1048576,
        ...(call.arguments.exportPaths ? { exportPaths: call.arguments.exportPaths } : {}),
        ...(call.arguments.programBroker ? { programBroker: call.arguments.programBroker } : {}),
      },
      grant.environment ?? EXECUTION_ENVIRONMENT,
    );
    if (digest(descriptor.environment) !== grant.environmentHash)
      fail('EXECUTION_PROFILE_CHANGED', 'Frozen execution environment differs');
    const now = new Date().toISOString();
    const job: ExecutionJob = {
      launchAuthorization: {
        source: sandboxAuthorized ? 'SANDBOX' : 'APPROVAL',
        permissionRevision: readPermissionState(this.store, task.id).revision,
        ruleFingerprint: toolRuleView(this.store, task.id).fingerprint,
      },
      ...(request.originRuntime ? { originRuntime: request.originRuntime } : {}),
      ...(request.consumer ? { consumer: request.consumer } : {}),
      id,
      taskId: task.id,
      toolRequestId: request.id,
      inputVersion: request.inputVersion,
      contractVersion: request.contractVersion,
      authorizationVersion: request.authorizationVersion,
      workspaceId: request.workspaceId,
      workspaceRevisionHash: request.revisionHash,
      environmentId: grant.environmentId,
      environmentRevision: grant.environmentRevision,
      descriptor,
      handle: null,
      state: 'PREPARED',
      action: null,
      startReleased: false,
      stopRequested: false,
      reason: null,
      outcome: null,
      observation: null,
      output: null,
      resultArtifactHash: null,
      createdAt: now,
      updatedAt: now,
      deadlineAt: null,
      timeoutMs: call.arguments.timeoutMs,
    };
    budget.jobsAllocated++;
    budget.timeMsReserved += job.timeoutMs;
    this.store.putRecord('execution-budget', task.id, budget);
    this.save(job, 'ExecutionAdmitted');
    return job;
  }
  claim(taskId: string, id: string, current: boolean, reconcile: boolean): ExecutionActionRelease {
    const job = this.job(taskId, id);
    current &&= new RuntimeAuthority(this.store, this.artifacts).current(job.originRuntime, taskId);
    if (job.descriptor.environment.profile === 'named-isolated-v1')
      current &&= locationIsActive(this.store, job.descriptor.environment);
    const none = (): ExecutionActionRelease => ({
      released: false,
      job,
      action: null,
      descriptor: job.descriptor,
      handle: job.handle,
    });
    if (job.state === 'CLEANED') return none();
    if (!current) {
      if (!job.stopRequested) job.reason = 'AUTHORIZATION_CHANGED';
      job.stopRequested = true;
      job.reason ??= 'AUTHORIZATION_CHANGED';
    }
    if (reconcile) {
      job.stopRequested = true;
      job.reason ??= 'RECONCILIATION_REQUESTED';
    }
    if (job.deadlineAt && Date.now() >= Date.parse(job.deadlineAt)) {
      job.stopRequested = true;
      job.reason = 'EXECUTION_DEADLINE';
    }
    if (job.action && !reconcile) {
      if (job.stopRequested) this.save(job, 'ExecutionStopRequested');
      return none();
    }
    let kind: NonNullable<ExecutionJob['action']>['kind'];
    if (job.action) {
      kind = job.action.kind === 'CLEANUP' ? 'CLEANUP' : 'INSPECT';
      if (!job.startReleased) {
        job.stopRequested = true;
        job.reason ??= 'INTERRUPTED_PREPARATION';
      }
    } else if (job.state === 'PREPARED') kind = job.stopRequested ? 'CLEANUP' : 'PREPARE';
    else if (job.state === 'READY') kind = job.stopRequested ? 'CLEANUP' : 'START';
    else if (job.state === 'EXITED') kind = 'COLLECT';
    else if (job.state === 'COLLECTED') kind = 'CLEANUP';
    else if (job.state === 'UNKNOWN') {
      if (!reconcile) return none();
      kind = job.outcome ? 'CLEANUP' : job.stopRequested && job.handle ? 'STOP' : 'INSPECT';
    } else kind = job.stopRequested ? 'STOP' : 'INSPECT';
    if (kind === 'START') {
      if (job.startReleased)
        fail('EXECUTION_START_ALREADY_RELEASED', 'Execution start can only be released once');
      job.startReleased = true;
      job.deadlineAt = new Date(Date.now() + job.timeoutMs).toISOString();
      job.state = 'STARTING';
    } else if (kind === 'PREPARE') job.state = 'PREPARING';
    job.action = { id: randomUUID(), kind };
    this.save(job, 'ExecutionActionReleased');
    return {
      released: true,
      job,
      action: job.action,
      descriptor: job.descriptor,
      handle: job.handle,
    };
  }
  observe(taskId: string, id: string, actionId: string, artifactHash: string): ExecutionJob {
    const job = this.job(taskId, id),
      action = job.action;
    if (!action || action.id !== actionId)
      fail('STALE_EXECUTION_ACTION', 'Result is not the outstanding execution action');
    const artifact = this.artifacts.read(artifactHash);
    if (artifact.length > 16384)
      fail('EXECUTION_RESULT_MISMATCH', 'Execution action observation exceeds its envelope limit');
    const outcome = ExecutionActionResultSchema.parse(JSON.parse(artifact.toString('utf8')));
    if (outcome.kind !== action.kind)
      fail('EXECUTION_RESULT_MISMATCH', 'Result kind differs from issued action');
    const bind = (handle: ExecutionJob['handle']) => {
      if (
        handle &&
        (handle.requestHash !== job.descriptor.requestHash ||
          (job.handle && canonicalJson(handle) !== canonicalJson(job.handle)))
      )
        fail('EXECUTION_HANDLE_MISMATCH', 'Container identity changed');
      if (handle) job.handle = handle;
    };
    job.action = null;
    if (outcome.kind === 'PREPARE') {
      bind(outcome.result.handle);
      if (outcome.result.status === 'PREPARED') job.state = 'READY';
      else if (outcome.result.status === 'UNKNOWN') job.state = 'UNKNOWN';
      else if (outcome.result.status === 'ENVIRONMENT_UNAVAILABLE') {
        // The backend reports this status only from its pre-effect environment probe.
        if (job.handle || job.startReleased)
          fail(
            'EXECUTION_RESULT_MISMATCH',
            'Unavailable environment cannot settle an existing container',
          );
        job.outcome = 'ENVIRONMENT_UNAVAILABLE';
        this.settle(job);
      } else {
        job.state = 'COLLECTED';
        job.outcome = 'HARNESS_ERROR';
      }
      job.reason = outcome.result.reason;
    } else if (outcome.kind === 'COLLECT') {
      if (outcome.result.status === 'COLLECTED') {
        const output = outcome.result.output!;
        bind(output.observation.handle);
        if (
          output.observation.state !== 'EXITED' ||
          !output.observation.handle ||
          output.stdoutBytes + output.stderrBytes > job.descriptor.request.outputLimitBytes
        )
          fail(
            'EXECUTION_RESULT_MISMATCH',
            'Only a stopped process can produce final execution output',
          );
        for (const [hash, size] of [
          [output.stdoutHash, output.stdoutBytes],
          [output.stderrHash, output.stderrBytes],
        ] as const)
          if (this.artifacts.read(hash).length !== size)
            fail('EXECUTION_OUTPUT_MISMATCH', 'Execution output is incomplete or changed');
        if (output.completeness === 'OUTPUTS_VERIFIED') {
          if (!output.artifactManifestHash)
            fail('EXECUTION_OUTPUT_MISMATCH', 'Verified exports require a manifest');
          verifyExecutionArtifacts(this.artifacts, output.artifactManifestHash, job.descriptor, {
            ...output.observation.handle,
            exitCode: output.observation.exitCode,
          });
        } else if (output.artifactManifestHash)
          fail('EXECUTION_OUTPUT_MISMATCH', 'Unverified exports cannot be published');
        job.output = output;
        job.observation = output.observation;
        job.state = 'COLLECTED';
        job.outcome = job.stopRequested ? 'CANCELLED' : 'EXITED';
      } else {
        job.state = outcome.result.status === 'ERROR' ? 'COLLECTED' : 'UNKNOWN';
        if (outcome.result.status === 'ERROR') job.outcome = 'HARNESS_ERROR';
        job.reason = outcome.result.reason;
      }
    } else if (outcome.kind === 'CLEANUP') {
      if (outcome.result.status === 'CLEANED') {
        job.outcome ??= job.stopRequested ? 'CANCELLED' : 'HARNESS_ERROR';
        this.settle(job);
      } else {
        job.state = 'UNKNOWN';
        job.reason = outcome.result.reason;
        job.outcome ??= job.stopRequested ? 'CANCELLED' : 'HARNESS_ERROR';
      }
    } else {
      const observation = outcome.result;
      if (['CREATED', 'RUNNING', 'EXITED'].includes(observation.state) && !observation.handle)
        fail(
          'EXECUTION_HANDLE_MISMATCH',
          'A live or exited container observation requires its original identity',
        );
      bind(observation.handle);
      job.observation = observation;
      job.reason = observation.reason;
      if (observation.state === 'EXITED') {
        job.state = 'EXITED';
      } else if (observation.state === 'RUNNING') {
        job.state = 'RUNNING';
      } else if (observation.state === 'CREATED') {
        if (job.startReleased) {
          job.state = action.kind === 'STOP' ? 'COLLECTED' : 'UNKNOWN';
          job.stopRequested = true;
          job.reason = 'START_OUTCOME_UNCERTAIN';
          if (action.kind === 'STOP') job.outcome = 'HARNESS_ERROR';
        } else {
          job.state = 'READY';
          if (action.kind === 'INSPECT') job.stopRequested = true;
        }
      } else if (observation.state === 'MISSING') {
        // No automatic retry of a start. Missing output after release cannot prove its outcome.
        job.state = 'COLLECTED';
        job.outcome = job.startReleased ? 'HARNESS_ERROR' : 'CANCELLED';
        job.stopRequested = true;
      } else job.state = 'UNKNOWN';
    }
    this.save(job, 'ExecutionObservationRecorded');
    return job;
  }
  private settle(job: ExecutionJob) {
    job.state = 'CLEANED';
    const budget = this.budget(job.taskId);
    budget.timeMsReserved -= job.timeoutMs;
    budget.timeMsUsed += job.timeoutMs;
    if (budget.timeMsReserved < 0)
      fail('EXECUTION_ACCOUNTING_ERROR', 'Execution allocation already settled');
    this.store.putRecord('execution-budget', job.taskId, budget);
    this.finish(job);
  }
  private finish(job: ExecutionJob) {
    const request = this.store.getRecord<UserToolRequest>('user-tool-request', job.toolRequestId)!;
    // Keep JSON escaping (six bytes per control character) within the 32 KiB receipt limit.
    // Original bytes remain hash-addressed; text is explicitly only a lossy excerpt.
    const excerpt = (hash: string | null) =>
      hash ? this.artifacts.read(hash).subarray(0, 2048).toString('utf8') : '';
    const result = ExecutionToolResultSchema.parse({
      snapshotId: request.snapshotId,
      manifestHash: request.manifestHash,
      workspaceId: job.workspaceId,
      revisionHash: job.workspaceRevisionHash,
      status:
        job.outcome === 'ENVIRONMENT_UNAVAILABLE'
          ? 'ENVIRONMENT_UNAVAILABLE'
          : job.outcome === 'CANCELLED'
            ? 'CANCELLED'
            : job.outcome === 'EXITED'
              ? 'OK'
              : 'ERROR',
      truncated: false,
      nextCursor: null,
      nextOffsetBytes: null,
      sourceRefs: [],
      scannedBytes: 0,
      payload: {
        kind: 'execution',
        ...(job.output?.artifactManifestHash
          ? {
              artifactManifestHash: job.output.artifactManifestHash,
              artifactCompleteness: job.output.completeness,
            }
          : {}),
        jobId: job.id,
        outcome: job.outcome,
        exitCode: job.observation?.exitCode ?? null,
        stdoutHash: job.output?.stdoutHash ?? null,
        stderrHash: job.output?.stderrHash ?? null,
        stdout: excerpt(job.output?.stdoutHash ?? null),
        stderr: excerpt(job.output?.stderrHash ?? null),
        truncated:
          !!job.output &&
          (job.output.truncated || job.output.stdoutBytes > 2048 || job.output.stderrBytes > 2048),
        completeness: 'NOT_PROVEN',
      },
    });
    job.resultArtifactHash = this.artifacts.put(canonicalJson(result)).hash;
  }
  log(
    taskId: string,
    id: string,
    stream: 'stdout' | 'stderr',
    offset: number,
    max: number,
  ): ExecutionLogPage {
    const job = this.job(taskId, id);
    if (!job.output)
      fail('EXECUTION_OUTPUT_UNAVAILABLE', 'Execution output has not been collected');
    const hash = stream === 'stdout' ? job.output.stdoutHash : job.output.stderrHash,
      bytes = this.artifacts.read(hash);
    if (offset > bytes.length) fail('INVALID_LOG_OFFSET', 'Log offset is outside retained output');
    const end = Math.min(bytes.length, offset + max);
    return {
      encoding: 'utf8-replacement',
      jobId: id,
      stream,
      artifactHash: hash,
      offsetBytes: offset,
      bytesRead: end - offset,
      totalBytes: bytes.length,
      content: bytes.subarray(offset, end).toString('utf8'),
      nextOffsetBytes: end < bytes.length ? end : null,
      truncated: job.output.truncated,
      completeness: 'NOT_PROVEN',
    };
  }
}
