import { randomUUID } from 'node:crypto';
import { canonicalJson, type Task } from '../../contracts/src/index.js';
import {
  ToolCapabilityManifestSchema,
  USER_TASK_LIMITS,
  type UserToolRequest,
  type UserRunRecord,
  type UserToolNextResult,
} from '../../contracts/src/user-task.js';
import {
  BrowserToolCallSchema,
  BrowserToolResultSchema,
  BROWSER_LIMITS,
  browserOriginOf,
  type BrowserToolResult,
} from '../../contracts/src/browser.js';
import { userDenialFeedback, type ApprovalDescriptor } from '../../contracts/src/approval.js';
import { approvalDenialCode } from './approval-state.js';
import type {
  ToolAdmissionRecords,
  ToolArtifacts,
  ToolAdmissionHost,
} from './tool-admission-ports.js';
import type { ToolAdmissionPolicy } from './tool-admission-policy.js';

type BrowserAdmissionHost = Pick<
  ToolAdmissionHost,
  'view' | 'browserGrants' | 'permission' | 'userTurns' | 'approvals' | 'pauseForApproval' | 'save'
>;

/** Browser origin approval, bounded one-attempt release and non-replayable recovery. */
export class BrowserToolAdmission {
  constructor(
    private records: Pick<ToolAdmissionRecords, 'putRecord'>,
    private artifacts: ToolArtifacts,
    private host: BrowserAdmissionHost,
    private policy: ToolAdmissionPolicy,
  ) {}
  releaseBrowserTool(
    task: Task,
    request: UserToolRequest,
    recover: boolean,
    run: UserRunRecord | null,
  ): UserToolNextResult {
    const none = (): UserToolNextResult => ({
      view: this.host.view(task.id),
      released: false,
      request,
      descriptor: null,
    });
    if (recover)
      return this.failBrowserTool(
        task,
        request,
        'BROWSER_RECOVERY_UNAVAILABLE',
        'The browser was released before the host confirmed its result; inspect the detached window and retry with a fresh proposal.',
      );
    const call = BrowserToolCallSchema.parse(request.call);
    if (!task.allowedCapabilities.includes(call.name))
      return this.failBrowserTool(
        task,
        request,
        'TOOL_POLICY_DENIED',
        'Browser control is not granted to this task.',
      );
    if (!run)
      return this.failBrowserTool(
        task,
        request,
        'APPROVAL_SOURCE_INVALID',
        'Browser control requires the original bounded run.',
      );
    const capability = ToolCapabilityManifestSchema.parse(
      JSON.parse(this.artifacts.read(request.capabilityManifestHash).toString('utf8')),
    );
    if (
      !capability.allowedTools.includes(call.name) ||
      capability.authorizationVersion !== task.authorizationVersion
    )
      return this.failBrowserTool(
        task,
        request,
        'TOOL_POLICY_DENIED',
        'The frozen tool schema did not advertise browser control.',
      );
    const grants = this.host.browserGrants();
    let origins = grants.origins(task);
    const command = call.arguments;
    if (command.command === 'open') {
      let origin: string;
      try {
        origin = browserOriginOf(command.url);
      } catch {
        return this.failBrowserTool(
          task,
          request,
          'BROWSER_URL_INVALID',
          'The URL is not an http(s) origin.',
        );
      }
      if (!origins.includes(origin)) {
        const sourceTurn = this.host
          .userTurns(task.id)
          .find((turn) => turn.id === request.sourceTurnId);
        if (!sourceTurn)
          return this.failBrowserTool(
            task,
            request,
            'APPROVAL_SOURCE_INVALID',
            'The browser request has no original bounded turn.',
          );
        const descriptor: ApprovalDescriptor = {
          actionId: request.id,
          call,
          runId: sourceTurn.runId,
          sourceTurnId: sourceTurn.id,
          sourceOperationId: request.sourceOperationId,
          scopeId: 'root',
          scopeEpoch: task.ownerEpoch,
          planId: null,
          planRevision: null,
          // A browser page is not a workspace revision. The zero hash is a
          // sentinel; approval-state skips the workspace fence for this tool.
          resourceRevisionHash: '0'.repeat(64),
        };
        const verdict = this.host.approvals().guard(task, descriptor, { pending: true });
        if (verdict.status === 'PENDING') {
          this.host.pauseForApproval(task, request, run, verdict.request!.id);
          return none();
        }
        if (verdict.status !== 'ALLOW')
          return this.failBrowserTool(
            task,
            request,
            verdict.status === 'DENIED' ? approvalDenialCode(verdict.request) : 'APPROVAL_STALE',
            'The origin was not approved for this task.',
            userDenialFeedback(verdict.request),
          );
        this.host.approvals().markReleased(task, descriptor);
      }
      try {
        origins = grants.allow(task, origin);
      } catch (error) {
        return this.failBrowserTool(
          task,
          request,
          'BROWSER_ORIGIN_LIMIT',
          error instanceof Error ? error.message : 'The browser grant is full.',
        );
      }
    } else {
      if (!origins.length && command.command !== 'close' && command.command !== 'history')
        return this.failBrowserTool(
          task,
          request,
          'BROWSER_GRANT_REQUIRED',
          'Open a page and approve its origin before using other browser commands.',
        );
      if (command.command === 'navigate') {
        let target: string;
        try {
          target = browserOriginOf(command.url);
        } catch {
          return this.failBrowserTool(
            task,
            request,
            'BROWSER_URL_INVALID',
            'The URL is not an http(s) origin.',
          );
        }
        if (!origins.includes(target))
          return this.failBrowserTool(
            task,
            request,
            'BROWSER_ORIGIN_NOT_GRANTED',
            'The target origin is outside the task browser grant.',
          );
      }
    }

    return this.dispatch(task, request, run, call, origins, none);
  }
  private dispatch(
    task: Task,
    request: UserToolRequest,
    run: UserRunRecord,
    call: ReturnType<typeof BrowserToolCallSchema.parse>,
    origins: string[],
    none: () => UserToolNextResult,
  ): UserToolNextResult {
    const bounds = {
      maxResultBytes: BROWSER_LIMITS.resultBytes,
      maxScannedBytes: BROWSER_LIMITS.snapshotBytes,
      maxWrittenBytes: 0,
    };
    const budget = this.policy.toolBudget(task.id);
    if (
      budget.callsAllocated >= USER_TASK_LIMITS.toolCalls ||
      budget.resultBytesUsed + budget.resultBytesReserved + bounds.maxResultBytes >
        USER_TASK_LIMITS.toolResultBytes ||
      budget.scannedBytesUsed + budget.scannedBytesReserved + bounds.maxScannedBytes >
        USER_TASK_LIMITS.toolScannedBytes
    ) {
      request.state = 'FAILED';
      request.reason = 'TOOL_QUOTA_EXHAUSTED';
      this.records.putRecord('user-tool-request', request.id, request);
      if (run.state === 'ACTIVE') {
        run.state = 'STOPPED';
        run.reason = 'TOOL_QUOTA_EXHAUSTED';
        this.records.putRecord('user-run', run.id, run);
      }
      task.status = 'BLOCKED';
      task.stopReason = 'TOOL_QUOTA_EXHAUSTED';
      this.host.save(task, 'UserToolDenied', { requestId: request.id, reason: request.reason });
      return none();
    }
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
    this.records.putRecord('user-tool-budget', task.id, budget);
    this.records.putRecord('user-tool-request', request.id, request);
    this.host.save(task, 'UserToolReleased', {
      requestId: request.id,
      attemptId: request.attemptId,
      name: request.call.name,
      snapshotId: request.snapshotId,
      monetaryCharge: 0,
      accounting: 'task-scoped-browser',
    });
    return {
      view: this.host.view(task.id),
      released: true,
      request,
      descriptor: {
        requestId: request.id,
        attemptId: request.attemptId,
        argsHash: request.argsHash,
        call,
        browser: { origins, authorizationVersion: task.authorizationVersion },
        taskId: task.id,
      },
    };
  }
  private failBrowserTool(
    task: Task,
    request: UserToolRequest,
    code: string,
    message: string,
    userFeedback?: string,
  ): UserToolNextResult {
    if (request.resultArtifactHash)
      return {
        view: this.host.view(task.id),
        released: false,
        request,
        descriptor: null,
      };
    const call = BrowserToolCallSchema.parse(request.call);
    const denied =
      code.startsWith('APPROVAL') ||
      code === 'BROWSER_GRANT_REQUIRED' ||
      code === 'BROWSER_ORIGIN_NOT_GRANTED';
    const result: BrowserToolResult = BrowserToolResultSchema.parse({
      status: denied ? 'DENIED' : 'INVALID_REQUEST',
      command: call.arguments.command,
      tabId: null,
      url: null,
      title: null,
      text: null,
      ...(userFeedback ? { userFeedback } : {}),
      truncated: false,
      screenshotPath: null,
      bytes: 0,
      scannedBytes: 0,
      elapsedMs: 0,
      message: (code + ': ' + message).slice(0, 2_048),
    });
    const artifact = this.artifacts.put(canonicalJson(result));
    const budget = this.policy.toolBudget(task.id);
    budget.resultBytesUsed += artifact.size;
    budget.resultBytesReserved = Math.max(
      0,
      budget.resultBytesReserved - request.resultBytesReserved,
    );
    budget.scannedBytesReserved = Math.max(
      0,
      budget.scannedBytesReserved - request.scannedBytesReserved,
    );
    this.records.putRecord('user-tool-budget', task.id, budget);
    request.state = 'FAILED';
    request.reason = code;
    request.resultStatus = result.status;
    request.resultArtifactHash = artifact.hash;
    request.resultBytesReserved = 0;
    request.scannedBytesReserved = 0;
    request.settledAt = new Date().toISOString();
    this.records.putRecord('user-tool-request', request.id, request);
    this.host.save(task, 'UserToolStateChanged', { requestId: request.id, reason: code });
    return { view: this.host.view(task.id), released: false, request, descriptor: null };
  }
}
