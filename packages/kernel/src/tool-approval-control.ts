import type { Task } from '../../contracts/src/index.js';
import type { ExecutionJob } from '../../contracts/src/user-execution.js';
import {
  APPROVAL_WAITING_REASON,
  APPROVAL_REQUIRED_REASON,
  userDenialFeedback,
  type ApprovalDescriptor,
  type ApprovalRequest,
} from '../../contracts/src/approval.js';
import type {
  UserToolRequest,
  UserRunRecord,
  UserTaskState,
} from '../../contracts/src/user-task.js';
import { approvalDenialCode, approvalRequestId, type ApprovalAuthority } from './approval-state.js';
import type { PermissionAuthority } from './permission-state.js';
import { resolveSandbox, type SandboxAction } from './sandbox-policy.js';
import { assessToolRules } from './tool-rule-matching.js';
import { toolRuleView, type ToolRuleRecords } from './tool-rule-state.js';
interface ToolApprovalRecords {
  getRecord<T>(
    kind: 'approval-root-wait' | 'approval-root-current' | 'user-tool-request' | 'approval-request',
    id: string,
  ): T | undefined;
  putRecord(
    kind: 'approval-root-wait' | 'approval-root-current' | 'user-run' | 'user-tool-request',
    id: string,
    value: unknown,
  ): void;
}
export interface ToolApprovalHost {
  task(taskId: string): Task;
  state(taskId: string): UserTaskState;
  run(runId: string, taskId: string): UserRunRecord;
  permission(taskId: string): Pick<ReturnType<PermissionAuthority['get']>, 'approval' | 'revision'>;
  sandboxContext: PermissionAuthority['context'];
  guard: ApprovalAuthority['guard'];
  revalidateReleased: ApprovalAuthority['revalidateReleased'];
  save(task: Task, type: string, detail: unknown): void;
}
/** Root tool approval wait/resume; existing approval policy and scope authority remain separate. */
export class ToolApprovalControl {
  constructor(
    private records: ToolApprovalRecords & ToolRuleRecords,
    private host: ToolApprovalHost,
  ) {}
  rootEffect(
    task: Task,
    descriptor: ApprovalDescriptor,
    action: SandboxAction,
  ):
    | { status: 'ALLOW'; bypassed: boolean }
    | { status: 'WAIT'; approvalId: string }
    | { status: 'DENY'; code: string; feedback?: string } {
    const { deny, ask: ruleAsk } = assessToolRules(
      toolRuleView(this.records, task.id),
      descriptor.call,
    );
    if (deny) return { status: 'DENY', code: 'TOOL_RULE_VETO' };
    const state = this.host.permission(task.id);
    const decision = resolveSandbox(this.host.sandboxContext(task.id), action);
    // A permission change can cover future effects, never override a decision
    // already bound to the queued action (including a denial awaiting settlement).
    const prior = this.records.getRecord<ApprovalRequest>(
      'approval-request',
      approvalRequestId(task.id, descriptor.actionId),
    );
    const covered = decision.verdict === 'allowed' && !ruleAsk;
    if (covered && !prior) return { status: 'ALLOW', bypassed: true };
    if (decision.verdict === 'denied' || (state.approval === 'never' && !covered))
      return {
        status: 'DENY',
        code: ruleAsk
          ? 'TOOL_RULE_APPROVAL_DISABLED'
          : decision.verdict === 'denied'
            ? 'TOOL_DENIED_BY_POLICY'
            : 'SANDBOX_DENIED',
      };
    // `ask`: the sandbox wanted a human, so a request must wait even if the legacy
    // policy is still AUTO.
    const verdict = this.host.guard(task, descriptor, { pending: true });
    if (verdict.status === 'PENDING') return { status: 'WAIT', approvalId: verdict.request!.id };
    if (verdict.status === 'ALLOW') return { status: 'ALLOW', bypassed: covered };
    const feedback = userDenialFeedback(verdict.request);
    return {
      status: 'DENY',
      ...(feedback ? { feedback } : {}),
      code:
        verdict.status === 'DENIED'
          ? approvalDenialCode(verdict.request)
          : verdict.status === 'RELEASED'
            ? 'APPROVAL_ALREADY_RELEASED'
            : 'APPROVAL_STALE',
    };
  }

  canStartExecution(task: Task, job: ExecutionJob): boolean {
    if (job.startReleased) return true;
    const authorization = job.launchAuthorization;
    if (
      authorization &&
      (authorization.permissionRevision !== this.host.permission(task.id).revision ||
        authorization.ruleFingerprint !== toolRuleView(this.records, task.id).fingerprint)
    )
      return false;
    if (authorization?.source === 'SANDBOX')
      return (
        resolveSandbox(this.host.sandboxContext(task.id), { kind: 'execution-environment' })
          .verdict === 'allowed'
      );
    return this.host.revalidateReleased(task.id, job.toolRequestId);
  }

  pauseForApproval(
    task: Task,
    request: UserToolRequest,
    run: UserRunRecord,
    approvalId: string,
  ): void {
    if (!this.records.getRecord('approval-root-wait', approvalId))
      this.records.putRecord('approval-root-wait', approvalId, {
        taskId: task.id,
        runId: run.id,
        previousState: run.state,
        previousReason: run.reason,
      });
    this.records.putRecord('approval-root-current', task.id, { approvalId });
    run.state = 'PAUSED';
    run.reason = APPROVAL_WAITING_REASON;
    request.reason = APPROVAL_WAITING_REASON;
    task.status = 'READY';
    task.stopReason = null;
    this.records.putRecord('user-run', run.id, run);
    this.records.putRecord('user-tool-request', request.id, request);
    this.host.save(task, 'UserToolApprovalRequired', {
      requestId: request.id,
      approvalId,
      runId: run.id,
    });
  }

  resumeApprovalRoot(request: ApprovalRequest): boolean {
    const wait = this.records.getRecord<{
      taskId: string;
      runId: string;
      previousState: UserRunRecord['state'];
      previousReason: string | null;
    }>('approval-root-wait', request.id);
    const waiting = this.records.getRecord<{ approvalId: string | null }>(
      'approval-root-current',
      request.taskId,
    );
    if (!wait || request.descriptor.scopeId !== 'root' || waiting?.approvalId !== request.id)
      return false;
    const task = this.host.task(request.taskId),
      state = this.host.state(task.id),
      run = this.host.run(wait.runId, task.id);
    if (
      state.runId === wait.runId &&
      task.inputVersion === request.inputVersion &&
      task.contractVersion === request.contractVersion &&
      task.authorizationVersion === request.authorizationVersion &&
      task.ownerEpoch === request.ownerEpoch &&
      run.state === 'PAUSED' &&
      (run.reason === APPROVAL_WAITING_REASON || run.reason === APPROVAL_REQUIRED_REASON)
    ) {
      const queued = this.records.getRecord<UserToolRequest>(
        'user-tool-request',
        request.descriptor.actionId,
      );
      const localOnly =
        wait.previousState === 'STOPPED' &&
        wait.previousReason === 'STEP_LIMIT' &&
        queued?.state === 'QUEUED';
      run.state = localOnly ? 'ACTIVE' : wait.previousState;
      run.reason = localOnly ? null : wait.previousReason;
      task.status = 'READY';
      task.stopReason = run.state === 'STOPPED' ? run.reason : null;
      this.records.putRecord('user-run', run.id, run);
      this.host.save(task, 'ApprovalRunResumed', {
        approvalId: request.id,
        runId: run.id,
        state: run.state,
      });
      this.records.putRecord('approval-root-current', task.id, { approvalId: null });
      return true;
    }
    return false;
  }
}
