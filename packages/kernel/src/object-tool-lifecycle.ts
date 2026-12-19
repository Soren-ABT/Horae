import { randomUUID } from 'node:crypto';
import { HoraeError, canonicalJson, type Task } from '../../contracts/src/index.js';
import type { Store } from '../../storage/src/index.js';
import { ObjectToolCallSchema } from '../../contracts/src/objects.js';
import {
  ToolCapabilityManifestSchema,
  USER_TASK_LIMITS,
  type UserToolRequest,
  type UserToolNextResult,
  type UserToolBudget,
  type UserTurnRecord,
  type UserRunRecord,
  type UserWorkspace,
} from '../../contracts/src/user-task.js';
import type { ApprovalDescriptor } from '../../contracts/src/approval.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import type { WorkspaceRevision } from '../../contracts/src/workspace.js';
import type { ExecutionAuthority } from './execution-state.js';
import type { ProcedureAuthority } from './procedure-state.js';
import type { ObjectAuthority } from './object-state.js';
import type { ContextInspectionAuthority } from './context-inspection.js';
import type { ToolSurfaceAuthority } from './tool-surface.js';
import type { SandboxAction } from './sandbox-policy.js';
import { userToolContextSchema } from './user-context.js';
import type { LocalToolArtifacts } from './local-tool-support.js';

type CompiledObjectCall =
  ReturnType<typeof ObjectToolCallSchema.parse> | ReturnType<ProcedureAuthority['compile']>;
type ExecutionCall = Extract<CompiledObjectCall, { name: 'objects.transform' | 'workspace.run' }>;
type ObjectCalls = Exclude<CompiledObjectCall, ExecutionCall>;
type Objects = Pick<
  ObjectAuthority,
  'assess' | 'read' | 'list' | 'transformInputBytes' | 'prepareTransform'
>;
type LocalObjectResult = {
  status: 'OK' | 'INVALID_REQUEST';
  scannedBytes: number;
  payload: unknown;
};
interface ObjectApproval {
  approval: ApprovalDescriptor | null;
  approvalError: { code: string; feedback?: string } | null;
  approvalBypassed: boolean;
  waiting: boolean;
}
export interface ObjectToolHost {
  view(taskId: string): TaskView;
  current(task: Task, request: UserToolRequest): boolean;
  budget(taskId: string): UserToolBudget;
  turns(taskId: string): UserTurnRecord[];
  run(runId: string, taskId: string): UserRunRecord;
  workspace(taskId: string): UserWorkspace | null;
  workspaceRevision(hash: string): WorkspaceRevision;
  objects(): Objects;
  compileProcedure: ProcedureAuthority['compile'];
  readProcedure: ProcedureAuthority['read'];
  inspectContext: ContextInspectionAuthority['inspect'];
  expandTools: ToolSurfaceAuthority['expand'];
  executionGrant: ExecutionAuthority['grant'];
  createExecution: ExecutionAuthority['create'];
  rootEffect(
    task: Task,
    descriptor: ApprovalDescriptor,
    action: SandboxAction,
  ):
    | { status: 'ALLOW'; bypassed: boolean }
    | { status: 'WAIT'; approvalId: string }
    | { status: 'DENY'; code: string; feedback?: string };
  pauseForApproval(
    task: Task,
    request: UserToolRequest,
    run: UserRunRecord,
    approvalId: string,
  ): void;
  markReleased(task: Task, descriptor: ApprovalDescriptor): void;
  save(task: Task, type: string, detail: unknown): void;
}
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

/** Actor-local object/procedure/tool-directory policy, execution dispatch and receipt publication. */
export class ObjectToolAuthority {
  constructor(
    private records: Pick<Store, 'getRecord' | 'putRecord' | 'transaction'>,
    private artifacts: LocalToolArtifacts,
    private host: ObjectToolHost,
  ) {}
  release(task: Task, request: UserToolRequest, recover: boolean): UserToolNextResult {
    const none = () => ({
      view: this.host.view(task.id),
      released: false,
      request: null,
      descriptor: null,
    });
    if (recover || !this.host.current(task, request)) return none();
    const capability = ToolCapabilityManifestSchema.parse(
      JSON.parse(this.artifacts.read(request.capabilityManifestHash).toString('utf8')),
    );
    if (!capability.allowedTools.includes(request.call.name))
      fail('TOOL_POLICY_DENIED', 'Object operation was absent from the issued tool schema');
    const budget = this.host.budget(task.id);
    if (
      budget.callsAllocated >= USER_TASK_LIMITS.toolCalls ||
      budget.resultBytesUsed + budget.resultBytesReserved + 32768 >
        USER_TASK_LIMITS.toolResultBytes ||
      budget.scannedBytesUsed +
        budget.scannedBytesReserved +
        (request.call.name === 'objects.assess' ? 1048576 : 8192) >
        USER_TASK_LIMITS.toolScannedBytes
    )
      fail('TOOL_QUOTA_EXHAUSTED', 'Object operation exceeds the shared tool budget');
    const scopeId =
      this.records.getRecord<{ scopeId: string }>('cluster-tool-scope', request.id)?.scopeId ??
      null;
    const originalCall = ObjectToolCallSchema.parse(request.call);
    let call: ReturnType<ProcedureAuthority['compile']> | typeof originalCall = originalCall;
    let compileError: unknown;
    try {
      if (originalCall.name === 'procedures.apply')
        call = this.host.compileProcedure(
          task,
          scopeId,
          request.id,
          originalCall,
          capability.allowedTools,
        );
    } catch (error) {
      compileError = error;
    }

    const objects = this.host.objects();
    const decision = this.approval(task, request, call);
    if (decision.waiting) return none();
    const { approval, approvalError, approvalBypassed } = decision;
    request.attemptId = randomUUID();
    request.attempt++;
    budget.callsAllocated++;
    let result: { status: 'OK' | 'INVALID_REQUEST'; scannedBytes: number; payload: unknown };

    try {
      if (compileError) throw compileError;
      if (approvalError) fail(approvalError.code, 'This exact transform was denied or superseded');
      if (call.name === 'objects.transform' || call.name === 'workspace.run')
        return this.dispatch(task, request, call, budget, objects, approval, approvalBypassed);
      result = this.observe(task, request, call, scopeId, capability.allowedTools, objects);
    } catch (error) {
      result = {
        status: 'INVALID_REQUEST',
        scannedBytes: 0,
        payload: {
          kind: 'error',
          code: error instanceof HoraeError ? error.code : 'OBJECT_OPERATION_FAILED',
          message: error instanceof Error ? error.message.slice(0, 512) : 'Object operation failed',
          ...(approvalError?.feedback ? { userFeedback: approvalError.feedback } : {}),
        },
      };
    }

    return this.settle(task, request, result, budget);
  }
  private approval(task: Task, request: UserToolRequest, call: CompiledObjectCall): ObjectApproval {
    let approval: ApprovalDescriptor | null = null,
      approvalError: ObjectApproval['approvalError'] = null,
      /**
       * True when the sandbox, not a person, authorised this effect.
       *
       * `markReleased` records a person's release; under `approval: never` there
       * is no person in the loop, so skipping it is the honest record rather than
       * writing a release nobody granted.
       */
      approvalBypassed = false;
    if (call.name === 'objects.transform' || call.name === 'workspace.run') {
      const source = this.host.turns(task.id).find((t) => t.id === request.sourceTurnId),
        workspace = this.host.workspace(task.id);
      if (!source || !workspace)
        fail(
          'APPROVAL_SOURCE_INVALID',
          'Transform requires an authorized execution workspace and original model turn',
        );
      const run = this.host.run(source.runId, task.id),
        descriptor: ApprovalDescriptor = {
          actionId: request.id,
          call,
          runId: source.runId,
          sourceTurnId: source.id,
          sourceOperationId: request.sourceOperationId,
          scopeId: 'root',
          scopeEpoch: task.ownerEpoch,
          planId: null,
          planRevision: null,
          resourceRevisionHash: workspace.revisionHash,
        };
      const decision = this.host.rootEffect(task, descriptor, { kind: 'execution-environment' });
      if (decision.status === 'ALLOW') {
        approval = descriptor;
        approvalBypassed = decision.bypassed;
      } else if (decision.status === 'WAIT') {
        this.host.pauseForApproval(task, request, run, decision.approvalId);
        return { approval, approvalError, approvalBypassed, waiting: true };
      } else approvalError = decision;
    }

    return { approval, approvalError, approvalBypassed, waiting: false };
  }
  private dispatch(
    task: Task,
    request: UserToolRequest,
    call: ExecutionCall,
    budget: UserToolBudget,
    objects: Objects,
    approval: ApprovalDescriptor | null,
    approvalBypassed: boolean,
  ): UserToolNextResult {
    const grant = this.host.executionGrant(task.id);
    if (
      call.name === 'objects.transform' &&
      (!grant?.environment || grant.environment.profile === 'docker-offline-v1')
    )
      fail('ARTIFACT_EXECUTION_REQUIRED', 'Enable the Node/Python artifact execution environment');
    const inputBytes =
      call.name === 'objects.transform' ? objects.transformInputBytes(task, null, call) : 0;
    if (
      budget.scannedBytesUsed + budget.scannedBytesReserved + inputBytes >
      USER_TASK_LIMITS.toolScannedBytes
    )
      fail('TOOL_QUOTA_EXHAUSTED', 'Transform input exceeds the shared scan budget');
    const workspace = this.host.workspace(task.id)!;
    const compiled =
      call.name === 'objects.transform'
        ? objects.prepareTransform(task, null, request, call)
        : {
            ...request,
            call,
            workspaceId: workspace.id,
            revisionHash: workspace.revisionHash,
            snapshotId: this.host.workspaceRevision(workspace.revisionHash).project.id,
            manifestHash: this.host.workspaceRevision(workspace.revisionHash).project.manifestHash,
          };
    const job = this.records.transaction(() => {
      const created = this.host.createExecution(task, compiled, approvalBypassed);
      if (!approvalBypassed) this.host.markReleased(task, approval!);
      return created;
    });
    request.workspaceId = compiled.workspaceId!;
    request.revisionHash = compiled.revisionHash!;
    request.snapshotId = compiled.snapshotId;
    request.manifestHash = compiled.manifestHash;
    request.executionJobId = job.id;
    request.state = 'DISPATCHED';
    request.dispatchedAt = new Date().toISOString();
    request.resultBytesReserved = 32768;
    budget.resultBytesReserved += 32768;
    budget.scannedBytesUsed += inputBytes;
    this.records.putRecord('user-tool-request', request.id, request);
    this.records.putRecord('user-tool-budget', task.id, budget);
    this.host.save(task, 'ObjectTransformReleased', { requestId: request.id, jobId: job.id });
    return {
      view: this.host.view(task.id),
      released: true,
      request,
      descriptor: {
        requestId: request.id,
        attemptId: request.attemptId!,
        argsHash: request.argsHash,
        summary: this.host.workspaceRevision(compiled.revisionHash!).project,
        call: compiled.call as import('../../contracts/src/user-execution.js').WorkspaceRunTool,
        executionJobId: job.id,
        workspace: { id: compiled.workspaceId!, revisionHash: compiled.revisionHash! },
      },
    };
  }
  private observe(
    task: Task,
    request: UserToolRequest,
    call: ObjectCalls,
    scopeId: string | null,
    available: ReturnType<typeof ToolCapabilityManifestSchema.parse>['allowedTools'],
    objects: Objects,
  ): LocalObjectResult {
    let result: LocalObjectResult;
    const capability = { allowedTools: available };
    if (call.name === 'objects.assess') result = objects.assess(task, scopeId, call);
    else if (call.name === 'context.inspect')
      result = this.host.inspectContext(
        task,
        scopeId,
        request.sourceOperationId,
        call.arguments.offset,
        call.arguments.limit,
        call.arguments.agentMd,
      );
    else if (call.name === 'objects.read') result = objects.read(task, scopeId, call);
    else if (call.name === 'objects.list') result = objects.list(task, scopeId, call);
    else if (call.name === 'procedures.read')
      result = this.host.readProcedure(
        task,
        scopeId,
        call.arguments.version,
        call.arguments.offsetBytes,
        call.arguments.maxBytes,
      );
    else if (call.name === 'procedures.apply')
      fail('PROCEDURE_NOT_COMPILED', 'Procedure compilation did not produce an executable request');
    else {
      const available = capability.allowedTools;
      const names = this.host.expandTools(task, scopeId, available, call.arguments.names ?? []);
      result = {
        status: 'OK',
        scannedBytes: 0,
        payload: {
          kind: 'tool-directory',
          availableTools: available,
          schema: names.length ? userToolContextSchema(names) : null,
          instruction:
            'Request schemas by exact name. Object transforms read inputs.json and its frozen input paths, then write result.json as {items:[{id,status:"ok"|"error",value?,error?}]}; every expectedItemId must occur exactly once.',
        },
      };
    }
    if (Buffer.byteLength(canonicalJson(result)) > 32768)
      fail('TOOL_RESULT_LIMIT', 'Request fewer tool schemas or a smaller object page');

    return result;
  }
  private settle(
    task: Task,
    request: UserToolRequest,
    result: LocalObjectResult,
    budget: UserToolBudget,
  ): UserToolNextResult {
    const artifact = this.artifacts.put(canonicalJson(result));
    budget.resultBytesUsed += artifact.size;
    budget.scannedBytesUsed += result.scannedBytes;
    request.state = result.status === 'OK' ? 'SUCCEEDED' : 'FAILED';
    request.resultStatus = result.status;
    request.resultArtifactHash = artifact.hash;
    request.receiptArtifactHash = this.artifacts.put(
      canonicalJson({
        version: 1,
        executorVersion: 'runtime-objects-v1',
        requestId: request.id,
        attemptId: request.attemptId,
        argsHash: request.argsHash,
        resultArtifactHash: artifact.hash,
      }),
    ).hash;
    this.records.putRecord('user-tool-request', request.id, request);
    this.records.putRecord('user-tool-budget', task.id, budget);
    this.host.save(task, 'ObjectToolSettled', {
      requestId: request.id,
      resultArtifactHash: artifact.hash,
    });
    return { view: this.host.view(task.id), released: true, request, descriptor: null };
  }
}
