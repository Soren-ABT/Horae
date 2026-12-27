import { writeFits } from './workspace-write-budget.js';
import { replayedEdit } from './edit-replay.js';
import { randomUUID } from 'node:crypto';
import { HoraeError, canonicalJson, type Task } from '../../contracts/src/index.js';
import {
  ToolCapabilityManifestSchema,
  USER_TASK_LIMITS,
  ExecutionRequestErrorResultSchema,
  WorkspaceLogToolResultSchema,
  type WorkspaceLogToolResult,
  type UserToolRequest,
  type UserToolNextResult,
  type UserToolBudget,
  type UserWorkspace,
} from '../../contracts/src/user-task.js';
import type { ProjectManifest, ProjectSnapshotSummary } from '../../contracts/src/project.js';
import { projectToolBounds } from '../../contracts/src/project.js';
import type { WorkspaceToolCall } from '../../contracts/src/workspace.js';
import type { ExecutionJob } from '../../contracts/src/user-execution.js';
import { workspaceManifestBounds } from '../../workspaces/src/index.js';
import { isObjectTool } from '../../contracts/src/objects.js';
import { InstructionManifestSchema } from '../../contracts/src/instructions.js';
import { agentMdEditRefreshRequired } from './agent-md-context.js';
import {
  instructionScopePaths,
  projectInstructionRefreshRequired,
} from './project-instructions.js';
import { resolveSandbox } from './sandbox-policy.js';
import type { ApprovalDescriptor } from '../../contracts/src/approval.js';
import type {
  ToolAdmissionRecords,
  ToolArtifacts,
  ToolAdmissionHost,
  ToolReleaseContext,
} from './tool-admission-ports.js';
import type { ToolAdmissionPolicy } from './tool-admission-policy.js';

type ProjectAdmissionHost = Pick<
  ToolAdmissionHost,
  | 'refreshWorkspaceFromDisk'
  | 'workspaceSnapshot'
  | 'projectSummary'
  | 'projectManifest'
  | 'logSource'
  | 'permission'
  | 'loadProjectInstructions'
  | 'userTurns'
  | 'priorSuccessfulEdits'
  | 'clusters'
  | 'rootEffect'
  | 'pauseForApproval'
  | 'workspace'
  | 'executions'
  | 'save'
  | 'approvals'
  | 'workspaceAccount'
  | 'view'
  | 'localToolResult'
>;
type LocalError = {
  status: 'INVALID_REQUEST' | 'CONFLICT';
  code: string;
  message: string;
  userFeedback?: string;
};
interface Bounds {
  maxResultBytes: number;
  maxScannedBytes: number;
  maxWrittenBytes: number;
}
interface Allocation {
  bounds: Bounds;
  budget: UserToolBudget;
  workspace: UserWorkspace | null;
}
interface Approval {
  localError: LocalError | null;
  approvalDescriptor: ApprovalDescriptor | null;
  approvalBypassed: boolean;
  waiting: boolean;
}
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

/** Project/workspace admission stages keep the original explicit reservation and event order. */
export class ProjectToolAdmission {
  constructor(
    private records: Pick<ToolAdmissionRecords, 'putRecord'>,
    private artifacts: ToolArtifacts,
    private host: ProjectAdmissionHost,
    private policy: ToolAdmissionPolicy,
  ) {}
  /** Only live reads follow a refreshed working head; edits keep their pinned revision. */
  private syncReadRequest(task: Task, request: UserToolRequest) {
    if (!request.workspaceId || !request.revisionHash) return;
    const before = request.revisionHash;
    this.host.refreshWorkspaceFromDisk(task);
    const workspace = this.host.workspace(task.id);
    if (!workspace || workspace.state !== 'ACTIVE' || workspace.revisionHash === before) return;
    const capability = ToolCapabilityManifestSchema.parse(
      JSON.parse(this.artifacts.read(request.capabilityManifestHash).toString('utf8')),
    );
    if (
      workspace.id !== request.workspaceId ||
      capability.workspaceId !== workspace.id ||
      capability.revisionHash !== before
    )
      fail('TOOL_POLICY_DENIED', 'Live read does not match the authorized workspace revision');
    const snapshot = this.host.workspaceSnapshot(workspace.revisionHash);
    if (snapshot.revision.workspaceId !== workspace.id)
      fail('TOOL_POLICY_DENIED', 'Refreshed revision belongs to a different workspace');
    // The capability's project fields describe the read-only project grant.
    // Only the request's snapshot fields bind the new working copy receipt.
    request.capabilityManifestHash = this.artifacts.put(
      canonicalJson({ ...capability, revisionHash: workspace.revisionHash }),
    ).hash;
    request.revisionHash = workspace.revisionHash;
    request.snapshotId = snapshot.revision.project.id;
    request.manifestHash = snapshot.revision.project.manifestHash;
    this.records.putRecord('user-tool-request', request.id, request);
    return snapshot;
  }
  release(context: ToolReleaseContext): UserToolNextResult {
    const { task, request, recover, none } = context;
    const liveRead =
      !recover &&
      ['workspace.read', 'workspace.list', 'workspace.search'].includes(request.call.name);
    const snapshot = request.workspaceId
      ? ((liveRead ? this.syncReadRequest(task, request) : undefined) ??
        this.host.workspaceSnapshot(request.revisionHash!))
      : undefined;
    const summary = snapshot?.revision.project ?? this.host.projectSummary(request.snapshotId),
      manifest = snapshot?.manifest ?? this.host.projectManifest(summary);
    const capability = ToolCapabilityManifestSchema.parse(
      JSON.parse(this.artifacts.read(request.capabilityManifestHash).toString('utf8')),
    );
    if (
      !capability.allowedTools.includes(request.call.name) ||
      capability.authorizationVersion !== task.authorizationVersion ||
      (request.workspaceId
        ? capability.workspaceId !== request.workspaceId ||
          capability.revisionHash !== request.revisionHash ||
          snapshot?.revision.workspaceId !== request.workspaceId ||
          request.snapshotId !== summary.id ||
          request.manifestHash !== summary.manifestHash
        : capability.snapshotId !== summary.id || capability.manifestHash !== summary.manifestHash)
    )
      fail('TOOL_POLICY_DENIED', 'Frozen tool capability does not authorize this request');
    if (recover) this.policy.abandonToolReservation(task.id, request);
    const logSource = this.host.logSource(task, request);

    const instructionError = this.instructionError(context, manifest, summary, capability);
    let localError =
      instructionError ??
      (request.call.name === 'workspace.run'
        ? request.call.arguments.expectedRevisionHash !== request.revisionHash
          ? {
              status: 'CONFLICT' as const,
              code: 'STALE_WORKSPACE',
              message:
                'No execution was created. Copy the current workspaceAccess.revisionHash and submit a new proposal.',
            }
          : request.call.arguments.cwdRelative &&
              !manifest.entries.some((entry) =>
                entry.path.startsWith(
                  request.call.name === 'workspace.run'
                    ? request.call.arguments.cwdRelative + '/'
                    : '',
                ),
              )
            ? {
                status: 'INVALID_REQUEST' as const,
                code: 'EXECUTION_CWD_NOT_IN_SNAPSHOT',
                message:
                  'No execution was created. The requested working directory is not in this snapshot; select an existing directory or omit cwdRelative.',
              }
            : null
        : null);

    if (
      !recover &&
      !localError &&
      request.call.name === 'workspace.edit' &&
      request.revisionHash === this.host.workspace(task.id)?.revisionHash
    ) {
      localError =
        replayedEdit(this.artifacts, request, manifest, (targets) =>
          this.host.priorSuccessfulEdits(request, targets),
        ) ?? null;
    }
    const approval = this.approve(context, localError);
    if (approval.waiting) return none();
    localError = approval.localError;
    const allocation = this.bounds(context, manifest, logSource, localError);
    if (!allocation) return none();
    return this.dispatch(context, summary, logSource, localError, approval, allocation);
  }
  private instructionError(
    context: ToolReleaseContext,
    manifest: ProjectManifest,
    summary: ProjectSnapshotSummary,
    capability: ReturnType<typeof ToolCapabilityManifestSchema.parse>,
  ): LocalError | null {
    const { task, request, recover } = context;
    let instructionError: { status: 'INVALID_REQUEST'; code: string; message: string } | null =
      null;
    if (!recover && request.call.name === 'workspace.edit') {
      /*
       * Sandbox gate first: a mode that refuses writes must not spend work
       * loading instructions for an edit that can never be applied.
       *
       * Only `denied` short-circuits here. An `ask` verdict falls through:
       * instructions are still needed to judge the edit, and the approval
       * path below turns the question into a request. Treating `ask` as a
       * refusal here would bypass the approval record entirely.
       */
      const decision = resolveSandbox(this.host.permission().context(task.id), {
        kind: 'workspace-write',
      });
      if (decision.verdict === 'denied')
        instructionError = {
          status: 'INVALID_REQUEST',
          code: 'SANDBOX_DENIED',
          message: `No edit was applied. ${decision.reason || '当前权限预设不允许写入'}。需要写入时请切换任务的权限预设。`,
        };
      else
        try {
          const applicable = this.host.loadProjectInstructions({
            entries: manifest.entries,
            snapshotId: summary.id,
            manifestHash: summary.manifestHash,
            revisionHash: request.revisionHash!,
            authorizationVersion: task.authorizationVersion,
            source: 'working-copy',
            scopePaths: instructionScopePaths(request.call),
          });
          const sourceTurn =
            this.host.userTurns(task.id).find((turn) => turn.id === request.sourceTurnId) ??
            this.host.clusters().turn(request.sourceOperationId);
          const sourceContext = sourceTurn
            ? (JSON.parse(this.artifacts.read(sourceTurn.contextArtifactHash).toString('utf8')) as {
                manifest?: { instructions?: unknown };
              })
            : null;
          const loaded = sourceContext?.manifest?.instructions
            ? InstructionManifestSchema.parse(sourceContext.manifest.instructions)
            : null;
          if (
            projectInstructionRefreshRequired(applicable, loaded?.projectSources) ||
            agentMdEditRefreshRequired(
              this.artifacts,
              loaded?.agentMd,
              instructionScopePaths(request.call),
            )
          )
            instructionError = {
              status: 'INVALID_REQUEST',
              code: capability.allowedTools.includes('workspace.read')
                ? 'PROJECT_INSTRUCTIONS_REQUIRED'
                : 'PROJECT_INSTRUCTIONS_READ_DENIED',
              message:
                'No edit was applied. The next task packet loads the project and AgentMD rules for these paths. Read the rules and reconsider the edit. If project read access is absent, request the missing capability.',
            };
        } catch (error) {
          instructionError = {
            status: 'INVALID_REQUEST',
            code: error instanceof HoraeError ? error.code : 'PROJECT_INSTRUCTIONS_INVALID',
            message:
              'No edit was applied. Applicable instruction sources or their proposal manifest are invalid; retain the original workspace and resolve the source error.',
          };
        }
    }

    return instructionError;
  }
  private approve(context: ToolReleaseContext, localError: LocalError | null): Approval {
    const { task, request, recover, run } = context;
    let approvalDescriptor: ApprovalDescriptor | null = null;
    /** True when the sandbox, not a person, authorised this effect. */
    let approvalBypassed = false;
    if (
      !recover &&
      !localError &&
      (request.call.name === 'workspace.edit' || request.call.name === 'workspace.run')
    ) {
      const sourceTurn = this.host
        .userTurns(task.id)
        .find((turn) => turn.id === request.sourceTurnId);
      if (!sourceTurn || !run)
        fail('APPROVAL_SOURCE_INVALID', 'Root effect has no original bounded run');
      const descriptor: ApprovalDescriptor = {
        actionId: request.id,
        call: request.call,
        runId: sourceTurn.runId,
        sourceTurnId: sourceTurn.id,
        sourceOperationId: request.sourceOperationId,
        scopeId: 'root',
        scopeEpoch: task.ownerEpoch,
        planId: null,
        planRevision: null,
        resourceRevisionHash: request.revisionHash!,
      };
      const decision = this.host.rootEffect(task, descriptor, {
        kind: request.call.name === 'workspace.edit' ? 'workspace-write' : 'execution-environment',
      });
      if (decision.status === 'WAIT') {
        this.host.pauseForApproval(task, request, run!, decision.approvalId);
        return { localError, approvalDescriptor, approvalBypassed, waiting: true };
      }
      if (decision.status === 'ALLOW') {
        approvalDescriptor = descriptor;
        approvalBypassed = decision.bypassed;
      } else
        localError = {
          status: 'INVALID_REQUEST',
          code: decision.code,
          ...(decision.feedback ? { userFeedback: decision.feedback } : {}),
          message:
            'No effect was applied. This exact request was denied, expired or already released; reconsider using the recorded result instead of replaying it.',
        };
    }

    return { localError, approvalDescriptor, approvalBypassed, waiting: false };
  }
  private bounds(
    context: ToolReleaseContext,
    manifest: ProjectManifest,
    logSource: ExecutionJob | null,
    localError: LocalError | null,
  ): Allocation | null {
    const { task, request, run } = context;
    const bounds =
        localError && request.call.name === 'workspace.edit'
          ? { maxResultBytes: 32768, maxScannedBytes: 0, maxWrittenBytes: 0 }
          : request.call.name === 'workspace.log'
            ? {
                maxResultBytes: 32768,
                maxScannedBytes: logSource?.output
                  ? request.call.arguments.stream === 'stdout'
                    ? logSource.output.stdoutBytes
                    : logSource.output.stderrBytes
                  : 0,
                maxWrittenBytes: 0,
              }
            : request.call.name === 'workspace.run'
              ? { maxResultBytes: 32768, maxScannedBytes: 0, maxWrittenBytes: 0 }
              : request.workspaceId
                ? workspaceManifestBounds(manifest, request.call as WorkspaceToolCall)
                : {
                    ...projectToolBounds(
                      manifest,
                      request.call as import('../../contracts/src/project.js').ProjectToolCall,
                    ),
                    maxWrittenBytes: 0,
                  },
      budget = this.policy.toolBudget(task.id);
    const workspace = this.host.workspace(task.id),
      executionBudget = this.host.executions().budget(task.id);
    const executionExhausted =
      request.call.name === 'workspace.run' &&
      !localError &&
      (executionBudget.jobsAllocated >= 100 ||
        executionBudget.timeMsUsed +
          executionBudget.timeMsReserved +
          request.call.arguments.timeoutMs >
          3600000);
    if (
      executionExhausted ||
      budget.callsAllocated >= USER_TASK_LIMITS.toolCalls ||
      budget.resultBytesUsed + budget.resultBytesReserved + bounds.maxResultBytes >
        USER_TASK_LIMITS.toolResultBytes ||
      budget.scannedBytesUsed + budget.scannedBytesReserved + bounds.maxScannedBytes >
        USER_TASK_LIMITS.toolScannedBytes ||
      (workspace &&
        workspace.id === request.workspaceId &&
        !writeFits(workspace, bounds.maxWrittenBytes))
    ) {
      request.state = 'FAILED';
      request.reason = executionExhausted ? 'EXECUTION_BUDGET_EXHAUSTED' : 'TOOL_QUOTA_EXHAUSTED';
      this.records.putRecord('user-tool-request', request.id, request);
      if (run) {
        run.state = 'STOPPED';
        run.reason = request.reason;
        this.records.putRecord('user-run', run.id, run);
      }
      task.status = 'BLOCKED';
      task.stopReason = request.reason;
      this.host.save(task, 'UserToolDenied', { requestId: request.id, reason: request.reason });
      return null;
    }

    return { bounds, budget, workspace };
  }
  private dispatch(
    context: ToolReleaseContext,
    summary: ProjectSnapshotSummary,
    logSource: ExecutionJob | null,
    localError: LocalError | null,
    approval: Approval,
    allocation: Allocation,
  ): UserToolNextResult {
    const { task, request, none } = context;
    const { approvalDescriptor, approvalBypassed } = approval;
    const { bounds, budget, workspace } = allocation;
    if (approvalDescriptor && !approvalBypassed)
      this.host.approvals().markReleased(task, approvalDescriptor);
    budget.callsAllocated++;
    budget.resultBytesReserved += bounds.maxResultBytes;
    budget.scannedBytesReserved += bounds.maxScannedBytes;
    request.state = 'DISPATCHED';
    request.reason = null;
    request.attemptId = randomUUID();
    request.attempt++;
    request.dispatchedAt = new Date().toISOString();
    request.resultBytesReserved = bounds.maxResultBytes;
    request.scannedBytesReserved = bounds.maxScannedBytes;
    if (request.call.name === 'workspace.run' && !localError)
      request.executionJobId = this.host.executions().create(task, request, approvalBypassed).id;
    if (workspace && workspace.id === request.workspaceId) {
      this.host.workspaceAccount(task.id, 0, bounds.maxWrittenBytes);
      request.writtenBytesReserved = bounds.maxWrittenBytes;
    }
    this.records.putRecord('user-tool-budget', task.id, budget);
    this.records.putRecord('user-tool-request', request.id, request);

    if (this.settleLocal(context, logSource, localError, bounds)) return none();
    this.host.save(task, 'UserToolReleased', {
      requestId: request.id,
      attemptId: request.attemptId,
      name: request.call.name,
      snapshotId: request.snapshotId,
      monetaryCharge: 0,
      accounting: request.workspaceId
        ? 'bounded-local-working-copy'
        : 'bounded-local-snapshot-read',
      ...(request.workspaceId
        ? {
            workspaceId: request.workspaceId,
            revisionHash: request.revisionHash,
            writtenBytesReserved: request.writtenBytesReserved,
          }
        : {}),
    });
    return {
      view: this.host.view(task.id),
      released: true,
      request,
      descriptor: {
        requestId: request.id,
        attemptId: request.attemptId,
        argsHash: request.argsHash,
        summary,
        call: request.call as import('../../contracts/src/user-task.js').ProjectToolDescriptor['call'],
        ...(request.executionJobId ? { executionJobId: request.executionJobId } : {}),
        ...(request.workspaceId && !isObjectTool(request.call.name)
          ? { workspace: { id: request.workspaceId, revisionHash: request.revisionHash! } }
          : {}),
      },
    };
  }
  private settleLocal(
    context: ToolReleaseContext,
    logSource: ExecutionJob | null,
    localError: LocalError | null,
    bounds: Bounds,
  ): boolean {
    const { task, request } = context;
    if (localError || request.call.name === 'workspace.log') {
      const base = {
        snapshotId: request.snapshotId,
        manifestHash: request.manifestHash,
        workspaceId: request.workspaceId!,
        revisionHash: request.revisionHash!,
        truncated: false,
        nextCursor: null,
        nextOffsetBytes: null,
        sourceRefs: [],
        scannedBytes: 0,
      };
      if (localError)
        this.host.localToolResult(
          task,
          request,
          ExecutionRequestErrorResultSchema.parse({
            ...base,
            status: localError.status,
            payload: {
              kind: 'error',
              code: localError.code,
              message: localError.message,
              ...(localError.userFeedback ? { userFeedback: localError.userFeedback } : {}),
            },
          }),
        );
      else if (request.call.name === 'workspace.log') {
        const args = request.call.arguments;
        let result: WorkspaceLogToolResult;
        if (!logSource)
          result = WorkspaceLogToolResultSchema.parse({
            ...base,
            status: 'NOT_FOUND',
            payload: {
              kind: 'error',
              code: 'LOG_NOT_AVAILABLE',
              message: 'No readable log exists for that job in the current authorized task scope.',
            },
          });
        else if (args.offsetBytes > bounds.maxScannedBytes)
          result = WorkspaceLogToolResultSchema.parse({
            ...base,
            status: 'INVALID_REQUEST',
            payload: {
              kind: 'error',
              code: 'INVALID_LOG_OFFSET',
              message: 'Offset is outside the saved stream; use its reported byte range.',
            },
          });
        else {
          const page = this.host
            .executions()
            .log(task.id, logSource.id, args.stream, args.offsetBytes, args.maxBytes);
          if (page.totalBytes !== bounds.maxScannedBytes)
            fail('EXECUTION_OUTPUT_MISMATCH', 'Saved log size differs from its authority record');
          result = WorkspaceLogToolResultSchema.parse({
            ...base,
            status: 'OK',
            truncated: page.nextOffsetBytes !== null || page.truncated,
            nextOffsetBytes: page.nextOffsetBytes,
            scannedBytes: page.totalBytes,
            payload: {
              kind: 'execution_log',
              ...page,
              sourceWorkspaceRevisionHash: logSource.workspaceRevisionHash,
              sourceInputVersion: logSource.inputVersion,
              sourceContractVersion: logSource.contractVersion,
              sourceAuthorizationVersion: logSource.authorizationVersion,
            },
          });
        }
        this.host.localToolResult(task, request, result);
      }
      return true;
    }

    return false;
  }
}
