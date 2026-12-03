import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { HoraeError, canonicalJson, type Task } from '../../contracts/src/index.js';
import {
  ProgramBrokerRequestSchema,
  programBrokerPolicy,
  type ProgramBrokerRequest,
  type ProgramBrokerResponse,
} from '../../contracts/src/program-broker.js';
import {
  GetUserTaskInputSchema,
  ToolCapabilityManifestSchema,
  type UserToolRequest,
  type UserTaskState,
  type UserRunRecord,
  type UserToolNextResult,
} from '../../contracts/src/user-task.js';
import {
  GetUserExecutionsInputSchema,
  type ExecutionJob,
} from '../../contracts/src/user-execution.js';
import { ObjectToolCallSchema } from '../../contracts/src/objects.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { ClusterScope } from '../../contracts/src/cluster.js';
import type { ObjectAuthority } from './object-state.js';
import type { ScopeToolResult } from './scope-tool-history.js';
import type { LocalToolArtifacts } from './local-tool-support.js';
import { WorkspaceToolCallSchema } from '../../contracts/src/workspace.js';
import { executeWorkspaceTool } from '../../workspaces/src/index.js';
import { evaluateToolRules } from './tool-rule-state.js';
import { runProgramState } from './program-state.js';
export interface ProgramToolHost {
  write<T>(action: () => T): T;
  task(taskId: string): Task;
  state(taskId: string): UserTaskState;
  run(runId: string, taskId: string): UserRunRecord;
  current(task: Task, request: UserToolRequest): boolean;
  job(taskId: string, jobId: string): ExecutionJob;
  capability(task: Task, turnId: string): ReturnType<typeof ToolCapabilityManifestSchema.parse>;
  objectGet: ObjectAuthority['get'];
  releaseObject(task: Task, request: UserToolRequest, recover: boolean): UserToolNextResult;
  scopeResult(id: string, result: ScopeToolResult): void;
}
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
const digest = (input: unknown) => createHash('sha256').update(canonicalJson(input)).digest('hex');
type ScopeBinding = { scopeId: string; scopeEpoch: number; planId: string };
interface BrokerUsage {
  taskId: string;
  jobId: string;
  requests: number;
  bytes: number;
}
type BrokerPolicy = ReturnType<typeof programBrokerPolicy>;
/** Stable program-local request identities; each broker operation remains synchronous actor work. */
export class ProgramToolAuthority {
  constructor(
    private records: Pick<
      Store,
      'getRecord' | 'putRecord' | 'listRecords' | 'transaction' | 'appendEvent'
    >,
    private artifacts: LocalToolArtifacts & Pick<ArtifactStore, 'directory'>,
    private host: ProgramToolHost,
  ) {}
  active(raw: unknown): boolean {
    const input = GetUserExecutionsInputSchema.pick({ taskId: true })
      .extend({ jobId: GetUserTaskInputSchema.shape.taskId })
      .parse(raw);
    const task = this.host.task(input.taskId),
      job = this.host.job(task.id, input.jobId);
    const parent = this.records.getRecord<UserToolRequest>('user-tool-request', job.toolRequestId);
    const state = this.host.state(task.id),
      run = state.runId ? this.host.run(state.runId, task.id) : null;
    const config = job.descriptor.request.programBroker;
    const cutoff = config && this.deadline(job, programBrokerPolicy(config));
    return (
      !!parent &&
      parent.call.name === 'workspace.run' &&
      !!parent.call.arguments.programBroker &&
      !!config &&
      canonicalJson(parent.call.arguments.programBroker) === canonicalJson(config) &&
      job.startReleased &&
      ['STARTING', 'RUNNING'].includes(job.state) &&
      !job.stopRequested &&
      (cutoff === null || (typeof cutoff === 'number' && cutoff > Date.now())) &&
      !!run &&
      (run.state === 'ACTIVE' || (run.state === 'STOPPED' && run.reason === 'STEP_LIMIT')) &&
      this.host.current(task, parent)
    );
  }
  private deadline(job: ExecutionJob, policy: BrokerPolicy): number | null {
    if (!job.deadlineAt) return policy.deadlineMs === undefined ? null : 0;
    const end = Date.parse(job.deadlineAt);
    return policy.deadlineMs === undefined
      ? end
      : Math.min(end, end - job.timeoutMs + policy.deadlineMs);
  }
  tool(raw: unknown): ProgramBrokerResponse {
    const input = GetUserTaskInputSchema.extend({ request: ProgramBrokerRequestSchema }).parse(raw);
    return this.host.write(() => {
      const task = this.host.task(input.taskId),
        message = input.request,
        job = this.host.job(task.id, message.programJobId);
      if (!this.active({ taskId: task.id, jobId: job.id }))
        return {
          localRequestId: message.localRequestId,
          status: 'REJECTED',
          reason: 'BROKER_ADMISSION_CLOSED',
        };
      const parent = this.records.getRecord<UserToolRequest>(
        'user-tool-request',
        job.toolRequestId,
      )!;
      const policy = programBrokerPolicy(job.descriptor.request.programBroker!);
      const id = 'program-tool-' + digest([job.id, message.localRequestId]).slice(0, 48);
      const wire = canonicalJson(message);
      const inputHash = createHash('sha256').update(wire).digest('hex');
      const old = this.records.getRecord<{ inputHash: string; response: ProgramBrokerResponse }>(
        'program-tool-receipt',
        id,
      );
      if (old) {
        if (old.inputHash !== inputHash)
          return {
            localRequestId: message.localRequestId,
            status: 'REJECTED',
            reason: 'BROKER_REQUEST_CONFLICT',
          };
        return old.response;
      }
      const inputBytes = Buffer.byteLength(wire);
      const used = this.usage(task.id, job.id);
      const rejected = (reason: string): ProgramBrokerResponse => ({
        localRequestId: message.localRequestId,
        status: 'REJECTED',
        reason,
      });
      if (used.requests >= policy.maxRequests) return rejected('BROKER_REQUEST_LIMIT');
      if (
        inputBytes > policy.maxRequestBytes ||
        used.bytes + inputBytes + 256 > policy.maxTotalBytes
      )
        return rejected('BROKER_BYTE_LIMIT');
      let response: ProgramBrokerResponse;
      try {
        response = this.records.transaction(() => {
          const result = this.invoke(task, job, parent, message, id, inputHash, policy);
          const bytes = Buffer.byteLength(canonicalJson(result));
          if (
            bytes > policy.maxResponseBytes ||
            used.bytes + inputBytes + bytes > policy.maxTotalBytes
          )
            fail('BROKER_RESPONSE_LIMIT', 'The response exceeds the declared allowance');
          return result;
        });
      } catch (error) {
        response = rejected(error instanceof HoraeError ? error.code : 'BROKER_REQUEST_INVALID');
      }
      this.records.putRecord('program-tool-receipt', id, {
        taskId: task.id,
        jobId: job.id,
        inputHash,
        response,
      });
      this.records.putRecord('program-broker-usage', job.id, {
        ...used,
        requests: used.requests + 1,
        bytes: used.bytes + inputBytes + Buffer.byteLength(canonicalJson(response)),
      });
      return response;
    });
  }

  private usage(taskId: string, jobId: string): BrokerUsage {
    return (
      this.records.getRecord<BrokerUsage>('program-broker-usage', jobId) ?? {
        taskId,
        jobId,
        bytes: 0,
        requests: this.records
          .listRecords<Pick<BrokerUsage, 'jobId'>>('program-tool-receipt')
          .filter((receipt) => receipt.jobId === jobId).length,
      }
    );
  }

  private invoke(
    task: Task,
    job: ExecutionJob,
    parent: UserToolRequest,
    message: ProgramBrokerRequest,
    id: string,
    inputHash: string,
    policy: BrokerPolicy,
  ): ProgramBrokerResponse {
    if (!(policy.bindings as readonly string[]).includes(message.toolId))
      fail('BROKER_BINDING_DENIED', 'The job did not declare this tool binding');
    const mapping = this.records.getRecord<ScopeBinding>('cluster-tool-scope', parent.id);
    const scope = mapping
      ? this.records.getRecord<ClusterScope>('cluster-scope', mapping.scopeId)
      : undefined;
    if (
      mapping &&
      (!scope || scope.epoch !== mapping.scopeEpoch || scope.planId !== mapping.planId)
    )
      fail('BROKER_SCOPE_CHANGED', 'The original scope no longer owns the program');
    for (const dep of message.dependencies)
      this.host.objectGet(task, scope?.id ?? null, dep.objectId, dep.version);

    const { toolId, args, localRequestId } = message;
    if (toolId === 'program.state.get' || toolId === 'program.state.put') {
      if (!policy.stateNamespace) fail('BROKER_BINDING_DENIED', 'The job has no owner namespace');
      const result = runProgramState(
        this.records,
        task,
        scope ? { scopeId: scope.id, planId: scope.planId } : null,
        policy.stateNamespace,
        toolId,
        args,
      );
      return this.direct(job, localRequestId, inputHash, result, 'program-state');
    }

    const capability = this.host.capability(task, parent.sourceTurnId);
    if (
      !capability.allowedTools.includes(toolId) ||
      (scope && !scope.allowedTools.includes(toolId))
    )
      fail('TOOL_POLICY_DENIED', 'Program tool exceeds the source executor grants');
    if (
      toolId === 'workspace.list' ||
      toolId === 'workspace.read' ||
      toolId === 'workspace.search'
    ) {
      const call = WorkspaceToolCallSchema.parse({ name: toolId, arguments: args });
      if (evaluateToolRules(this.records, task, id, call, 'RELEASE').outcome.decision !== 'ALLOW')
        fail(
          'BROKER_WORKSPACE_RULE_DENIED',
          'Workspace read is denied or requires an independent approval',
        );
      const result = executeWorkspaceTool(
        dirname(this.artifacts.directory),
        job.workspaceRevisionHash,
        call,
      );
      return this.direct(job, localRequestId, inputHash, result, 'workspace');
    }
    return this.object(task, parent, message, id, capability, scope, mapping);
  }

  private direct(
    job: ExecutionJob,
    localRequestId: string,
    inputHash: string,
    result: unknown,
    executor: NonNullable<ProgramBrokerResponse['executor']>,
  ): ProgramBrokerResponse {
    const receiptHash = this.artifacts.put(
      canonicalJson({
        version: 1,
        taskId: job.taskId,
        jobId: job.id,
        localRequestId,
        inputHash,
        resultHash: digest(result),
        executor,
        workspaceRevisionHash: job.workspaceRevisionHash,
      }),
    ).hash;
    return { localRequestId, status: 'SETTLED', result, receiptHash, executor };
  }

  private object(
    task: Task,
    parent: UserToolRequest,
    message: ProgramBrokerRequest,
    id: string,
    capability: ReturnType<ProgramToolHost['capability']>,
    scope: ClusterScope | undefined,
    mapping: ScopeBinding | undefined,
  ): ProgramBrokerResponse {
    const call = ObjectToolCallSchema.parse({ name: message.toolId, arguments: message.args });
    const required =
      call.name === 'objects.read'
        ? [{ objectId: call.arguments.objectId, version: call.arguments.version }]
        : call.name === 'objects.assess'
          ? [call.arguments.previous.source, call.arguments.target.source]
          : [];
    if (
      required.some(
        (ref) =>
          !message.dependencies.some(
            (dep) => dep.objectId === ref.objectId && dep.version === ref.version,
          ),
      )
    )
      fail('BROKER_DEPENDENCY_REQUIRED', 'Declare each exact input object version');
    const request: UserToolRequest = {
      ...parent,
      id,
      call,
      argsHash: digest(call),
      capabilityManifestHash: this.artifacts.put(
        canonicalJson({
          ...capability,
          allowedTools: capability.allowedTools.filter(
            (name) => !scope || scope.allowedTools.includes(name as never),
          ),
        }),
      ).hash,
      state: 'QUEUED',
      attempt: 0,
      attemptId: null,
      resultBytesReserved: 0,
      scannedBytesReserved: 0,
      resultArtifactHash: null,
      receiptArtifactHash: null,
      resultStatus: null,
      consumedByTurn: null,
      reason: null,
    };
    delete request.executionJobId;
    if (mapping) this.records.putRecord('cluster-tool-scope', id, mapping);
    this.records.putRecord('user-tool-request', id, request);
    const settled = this.host.releaseObject(task, request, false);
    if (!settled.released || !request.resultArtifactHash || !request.receiptArtifactHash)
      fail('BROKER_TOOL_NOT_SETTLED', 'Atomic program tool did not produce a receipt');
    if (mapping && scope)
      this.host.scopeResult(id, {
        scopeId: mapping.scopeId,
        scopeEpoch: mapping.scopeEpoch,
        turn: scope.turnsAllocated,
        requestId: id,
        artifactHash: request.resultArtifactHash,
        receiptArtifactHash: request.receiptArtifactHash,
        call,
      });
    return {
      localRequestId: message.localRequestId,
      status: 'SETTLED',
      result: JSON.parse(this.artifacts.read(request.resultArtifactHash).toString('utf8')),
      receiptHash: request.receiptArtifactHash,
    };
  }
}
