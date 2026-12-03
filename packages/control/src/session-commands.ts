import { z } from 'zod';
import {
  HoraeError,
  IdentifierSchema,
  ModeSchema,
  RevisionSchema,
} from '../../contracts/src/index.js';
import { CreateAndStartResourceTaskInputSchema } from '../../contracts/src/user-open.js';
import { UserRunMaxStepsSchema, type UserSubmissionResult } from '../../contracts/src/user-task.js';
import { sessionSubmissionFromReceipt } from '../../contracts/src/session-api.js';
import {
  ForkUserTaskInputSchema,
  ForkLatestUserTaskInputSchema,
  type ForkUserTaskResult,
} from '../../contracts/src/task-branch.js';
import {
  DecideUserApprovalInputSchema,
  type ApprovalDecisionResult,
  type ApprovalRequest,
  type UserApprovalView,
} from '../../contracts/src/approval.js';
import {
  ConfigureApprovalReviewerSchema,
  RequestApprovalReviewSchema,
  type ApprovalReview,
  type ApprovalReviewerPolicy,
} from '../../contracts/src/approval-review.js';
import type {
  AssistantPreviewPage,
  ReadAssistantPreview,
} from '../../contracts/src/assistant-preview.js';
import type {
  RunEvent,
  RunRef,
  RenameSessionResult,
  SessionApprovalPage,
  SessionInfo,
  SessionRun,
  SessionRunResult,
  SessionSubmission,
  SessionToolApproval,
  SessionArchive,
  SessionCheckpointPage,
  SessionRewindResult,
} from '../../contracts/src/session-api.js';
import { ImportSessionArchiveSchema } from '../../contracts/src/session-archive.js';
import type { SessionBundleImportOptions } from '../../contracts/src/session-bundle.js';
import {
  HistoryImportSchema,
  type HistoryImportReport,
  type HistoryAttachmentPage,
} from '../../contracts/src/history-import.js';
import { uploadHistory } from './history-coordinator.js';
import { watchWorkspace } from './workspace-watch.js';
import { CompanionAdminCommandSchema } from '../../contracts/src/companion.js';
import { sessionExecution } from './execution-session.js';
import { OrchestrationCommandSchema } from '../../contracts/src/orchestration.js';
import {
  RewindSessionFilesSchema,
  RewindSessionRequestSchema,
} from '../../contracts/src/session-rewind.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import {
  McpAuthorizationAttemptSchema,
  McpServerRevisionSchema,
  McpGrantChangeSchema,
  SaveMcpServerSchema,
  type McpServerView,
  type McpAuthorizationView,
  type McpTaskGrant,
} from '../../contracts/src/mcp-registry.js';
import { PtyCommandSchema } from '../../contracts/src/pty.js';
import {
  CloseMcpAppSchema,
  OpenMcpAppSchema,
  type McpAppSession,
} from '../../contracts/src/mcp-app.js';
import { ExtensionCommandSchema, type ExtensionReply } from '../../contracts/src/extensions.js';
import { SkillCommandSchema, type SkillReply } from '../../contracts/src/skills.js';
import { sessionReview } from './session-review.js';
import { sessionDirectory } from './session-directory.js';
import {
  RenameConversationInputSchema,
  type ConversationRecord,
} from '../../contracts/src/navigation.js';
import {
  ReadSessionMessagesSchema,
  type SessionMessagePage,
} from '../../contracts/src/session-history.js';
import {
  ManageModelResourcesSchema,
  type ManageModelResourcesReply,
} from '../../contracts/src/model-resources.js';
import { VideoUploadSchema, type VideoManifest } from '../../contracts/src/video.js';
import { uploadVideo } from './video-upload.js';
import {
  NativeSandboxQuerySchema,
  type NativeSandboxResult,
} from '../../contracts/src/native-sandbox.js';
import {
  WorkspaceLanguageQuerySchema,
  type WorkspaceLanguageResult,
} from '../../contracts/src/workspace-language.js';
import {
  EnableNetworkInputSchema,
  RevokeNetworkInputSchema,
  type UserNetworkView,
} from '../../contracts/src/net.js';
import {
  ConfigureWebSearchSchema,
  type WebSearchSettings,
} from '../../contracts/src/web-search.js';

export interface SessionControl {
  readonly dataDir?: string;
  request<T>(method: string, input?: unknown, requestId?: string): Promise<T>;
}

const id = IdentifierSchema;
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const requestId = { requestId: id };
const renameInput = RenameConversationInputSchema.omit({ action: true, taskId: true }).extend(
  requestId,
);
const startInput = z.strictObject({
  ...requestId,
  sessionId: id.optional(),
  prompt: CreateAndStartResourceTaskInputSchema.shape.goal,
  title: CreateAndStartResourceTaskInputSchema.shape.title,
  mode: ModeSchema.optional(),
  projectId: id.optional(),
  projectRevision: RevisionSchema.optional(),
  modelEntryId: id.optional(),
  strategy: CreateAndStartResourceTaskInputSchema.shape.strategy,
  extraReview: CreateAndStartResourceTaskInputSchema.shape.extraReview,
  autoReasoning: CreateAndStartResourceTaskInputSchema.shape.autoReasoning,
  maxSteps: UserRunMaxStepsSchema.optional(),
  finalInstruction: z.string().trim().min(1).max(8192).optional(),
});
const submitInput = z.strictObject({
  ...requestId,
  prompt: startInput.shape.prompt,
  fence: z.strictObject({
    inputVersion: RevisionSchema,
    contractVersion: RevisionSchema,
    authorizationVersion: RevisionSchema,
    ownerEpoch: RevisionSchema,
    runId: id.nullable(),
  }),
  intent: z.enum(['ADVANCE', 'QUEUE', 'INTERRUPT']).default('ADVANCE'),
  maxSteps: UserRunMaxStepsSchema.optional(),
});
const stopInput = z.strictObject({
  ...requestId,
  ownerEpoch: RevisionSchema,
  action: z.enum(['INTERRUPT', 'CANCEL', 'PAUSE']).default('INTERRUPT'),
});
const resumeInput = z.strictObject({ ...requestId, revision: RevisionSchema });
const explicitForkInput = z.strictObject({
  ...requestId,
  sessionId: id.optional(),
  title: ForkUserTaskInputSchema.shape.title,
  revision: RevisionSchema,
  throughSequence: ForkUserTaskInputSchema.shape.throughSequence,
  budgetLimit: ForkUserTaskInputSchema.shape.budgetLimit,
});
const forkInput = z.union([
  explicitForkInput,
  explicitForkInput.pick({ requestId: true, sessionId: true, title: true }).extend({
    boundary: ForkLatestUserTaskInputSchema.shape.boundary,
    budgetLimit: ForkLatestUserTaskInputSchema.shape.budgetLimit,
  }),
]);
const approvalInput = z.strictObject({
  ...requestId,
  policyRevision: count,
  decision: DecideUserApprovalInputSchema.shape.decision,
  reason: DecideUserApprovalInputSchema.shape.reason,
});

export interface SessionEventPage {
  events: RunEvent[];
  cursor: number;
  hasMore: boolean;
  run: SessionRun;
}

function approval(request: ApprovalRequest): SessionToolApproval {
  return {
    id: request.id,
    runId: request.descriptor.runId,
    tool: request.descriptor.call.name,
    status: request.status,
    policyRevision: request.policyRevision,
    ...(request.decision?.source === 'model-reviewer' && {
      decisionSource: request.decision.source,
      reviewId: request.decision.reviewId,
    }),
    call: request.descriptor.call,
  };
}

export class SessionCommands {
  private workspaceWatchers = 0;
  private bundleTransfers = 0;

  async *workspaceChanges(taskId: string, path: string | undefined, signal: AbortSignal) {
    if (this.workspaceWatchers >= 8)
      throw new HoraeError('BACKPRESSURE', 'Too many active workspace subscriptions.');
    this.workspaceWatchers++;
    try {
      yield* watchWorkspace(this.control, taskId, path, signal);
    } finally {
      this.workspaceWatchers--;
    }
  }
  constructor(private readonly control: SessionControl) {}

  companionAdmin(raw: unknown) {
    return this.control.request('desktop.companionAdmin', CompanionAdminCommandSchema.parse(raw));
  }
  gatewayAdmin(raw: unknown) {
    return this.control.request('desktop.gatewayAdmin', raw);
  }
  locations(raw: unknown) {
    return this.control.request('desktop.executionLocation', raw);
  }
  execution(taskId: string, raw: unknown) {
    return sessionExecution(this.control, taskId, raw);
  }

  orchestration(resource: string, command: unknown) {
    return this.control.request(
      'desktop.orchestration',
      OrchestrationCommandSchema.parse({ resource, command }),
    );
  }

  webSearchSettings(): Promise<WebSearchSettings> {
    return this.control.request('desktop.getWebSearchSettings');
  }

  configureWebSearch(raw: unknown): Promise<WebSearchSettings> {
    return this.control.request('desktop.configureWebSearch', ConfigureWebSearchSchema.parse(raw));
  }

  mcpServers(): Promise<McpServerView[]> {
    return this.control.request('desktop.mcpServers');
  }

  mcpServer(serverId: string): Promise<McpServerView> {
    return this.control.request('desktop.mcpServer', { serverId });
  }

  mcpTaskGrants(taskId: string): Promise<McpTaskGrant[]> {
    return this.control.request('desktop.mcpTaskGrants', { taskId });
  }

  changeMcpGrant(taskId: string, raw: unknown): Promise<McpTaskGrant> {
    const fields = z.record(z.string(), z.unknown()).parse(raw);
    return this.control.request(
      'desktop.changeMcpGrant',
      McpGrantChangeSchema.parse({ ...fields, taskId }),
    );
  }

  saveMcpServer(raw: unknown): Promise<McpServerView> {
    return this.control.request('desktop.saveMcpServer', SaveMcpServerSchema.parse(raw));
  }

  mcpAuthorization(serverId: string): Promise<McpAuthorizationView | null> {
    return this.control.request('desktop.mcpAuthorization', { serverId });
  }

  openMcpApp(raw: unknown): Promise<McpAppSession> {
    return this.control.request('desktop.openMcpApp', OpenMcpAppSchema.parse(raw));
  }

  closeMcpApp(appId: string): Promise<{ closed: boolean }> {
    return this.control.request('desktop.closeMcpApp', CloseMcpAppSchema.parse({ appId }));
  }

  manageExtensions(raw: unknown): Promise<ExtensionReply> {
    return this.control.request('desktop.manageExtensions', ExtensionCommandSchema.parse(raw));
  }

  manageSkills(raw: unknown): Promise<SkillReply> {
    return this.control.request('desktop.manageSkills', SkillCommandSchema.parse(raw));
  }

  review(raw: unknown) {
    return sessionReview(this.control, raw);
  }

  manageModels(raw: unknown): Promise<ManageModelResourcesReply> {
    const input = ManageModelResourcesSchema.parse(raw);
    const methods = {
      list: 'listModelResources',
      connection: 'saveApiConnection',
      model: 'saveModelEntry',
      pool: 'saveRolePool',
      preferences: 'saveResourcePreferences',
      catalog: 'fetchModelCatalog',
      test: 'testModelEntry',
    } as const;
    return this.control.request(
      'desktop.' + methods[input.action],
      'input' in input ? input.input : undefined,
    );
  }

  stageVideo(raw: unknown): Promise<VideoManifest> {
    return uploadVideo(this.control, VideoUploadSchema.parse(raw));
  }

  authorizeMcpServer(serverId: string, raw: unknown): Promise<McpAuthorizationView> {
    const input = McpServerRevisionSchema.omit({ serverId: true }).parse(raw);
    return this.control.request('desktop.authorizeMcpServer', { ...input, serverId });
  }

  cancelMcpAuthorization(serverId: string, raw: unknown): Promise<McpAuthorizationView> {
    const input = McpAuthorizationAttemptSchema.omit({ serverId: true }).parse(raw);
    return this.control.request('desktop.cancelMcpAuthorization', { ...input, serverId });
  }

  changeMcpServer(
    serverId: string,
    action: 'refresh' | 'disable',
    raw: unknown,
  ): Promise<McpServerView> {
    const input = McpServerRevisionSchema.omit({ serverId: true }).parse(raw);
    return this.control.request(
      action === 'refresh' ? 'desktop.refreshMcpServer' : 'desktop.disableMcpServer',
      { ...input, serverId },
    );
  }

  network(id: string): Promise<UserNetworkView> {
    return this.control.request('desktop.userNetwork', { taskId: id });
  }

  changeNetwork(id: string, action: 'grant' | 'revoke', raw: unknown): Promise<UserNetworkView> {
    const input = (
      action === 'grant'
        ? EnableNetworkInputSchema.omit({ taskId: true })
        : RevokeNetworkInputSchema.omit({ taskId: true })
    ).parse(raw);
    return this.control.request(
      action === 'grant' ? 'desktop.enableUserNetwork' : 'desktop.revokeUserNetwork',
      { taskId: id, ...input },
    );
  }

  terminal(input: unknown): Promise<unknown> {
    return this.control.request('terminal.command', PtyCommandSchema.parse(input));
  }

  workspaceLanguage(taskId: string, input: unknown): Promise<WorkspaceLanguageResult> {
    return this.control.request('desktop.workspaceLanguage', {
      taskId,
      query: WorkspaceLanguageQuerySchema.parse(input),
    });
  }

  runSandbox(taskId: string, input: unknown): Promise<NativeSandboxResult> {
    return this.control.request('desktop.workspaceSandboxRun', {
      taskId,
      query: NativeSandboxQuerySchema.parse(input),
    });
  }

  async start(raw: unknown): Promise<RunRef> {
    const input = startInput.parse(raw);
    const taskId = input.sessionId ?? input.requestId;
    const params = CreateAndStartResourceTaskInputSchema.parse({
      taskId,
      requestId: input.requestId,
      goal: input.prompt,
      ...(input.title !== undefined && { title: input.title }),
      mode: input.mode ?? (input.projectId ? 'coding' : 'general'),
      ...(input.projectId && { projectId: input.projectId }),
      ...(input.projectRevision !== undefined && { projectRevision: input.projectRevision }),
      ...(input.modelEntryId && { pinnedModelEntryId: input.modelEntryId }),
      ...(input.strategy && { strategy: input.strategy }),
      ...(input.extraReview !== undefined && { extraReview: input.extraReview }),
      ...(input.autoReasoning !== undefined && { autoReasoning: input.autoReasoning }),
      ...(input.maxSteps !== undefined && { runMaxSteps: input.maxSteps }),
      ...(input.finalInstruction && {
        hardConstraints: [{ id: 'headless-final-format', text: input.finalInstruction }],
      }),
    });
    const opened = await this.control.request<
      { outcome: 'OPENED'; runId: string } | { code: string }
    >('desktop.attemptCreateAndStartResourceTask', params);
    if ('code' in opened) throw new HoraeError(opened.code, 'The session could not be started.');
    return { sessionId: taskId, runId: opened.runId };
  }

  session(taskId: string): Promise<SessionInfo> {
    return this.lookupSession({ taskId });
  }
  listSessions(url: URL) {
    return sessionDirectory(this.control, url);
  }
  async rename(taskId: string, raw: unknown): Promise<RenameSessionResult> {
    const { requestId, ...fields } = renameInput.parse(raw);
    const result = await this.control.request<ConversationRecord>(
      'desktop.updateConversation',
      { action: 'rename', taskId, ...fields },
      requestId,
    );
    if (result.taskId !== taskId)
      throw new HoraeError(
        'NAVIGATION_IDENTITY_CONFLICT',
        'Rename receipt belongs to another session.',
      );
    return { sessionId: taskId, title: result.title, organizationRevision: result.revision };
  }
  messages(input: unknown): Promise<SessionMessagePage> {
    return this.control.request('desktop.sessionMessages', ReadSessionMessagesSchema.parse(input));
  }
  sessionByName(title: string): Promise<SessionInfo> {
    return this.lookupSession({
      title: CreateAndStartResourceTaskInputSchema.shape.title.unwrap().parse(title),
    });
  }
  private async lookupSession(ref: { taskId: string } | { title: string }): Promise<SessionInfo> {
    const result = await this.control.request<SessionInfo | null>('desktop.sessionInfo', ref);
    if (!result) throw new HoraeError('SESSION_NOT_FOUND', 'The session is unavailable.');
    return result;
  }

  result(taskId: string, runId: string): Promise<SessionRunResult> {
    return this.control.request('desktop.sessionRunResult', { taskId, runId });
  }

  archive(taskId: string): Promise<SessionArchive> {
    return this.control.request('desktop.sessionArchive', { taskId });
  }

  async withBundleDirectory<T>(transfer: (directory: string) => Promise<T>): Promise<T> {
    const directory = this.control.dataDir;
    if (!directory)
      throw new HoraeError(
        'SESSION_BUNDLE_UNAVAILABLE',
        'Portable bundles require a local profile controller.',
      );
    if (this.bundleTransfers >= 2)
      throw new HoraeError('BACKPRESSURE', 'Too many concurrent bundle transfers.');
    this.bundleTransfers++;
    try {
      return await transfer(directory);
    } finally {
      this.bundleTransfers--;
    }
  }

  bundleManifest(taskId: string): Promise<{ hash: string; size: number }> {
    return this.control.request('desktop.sessionBundleManifest', { taskId });
  }

  async importBundle(
    input: SessionBundleImportOptions,
    bundleManifestHash: string,
  ): Promise<{ sessionId: string }> {
    const { task } = await this.control.request<TaskView>(
      'desktop.importSessionBundle',
      { ...input, bundleManifestHash },
      input.requestId,
    );
    return { sessionId: task.id };
  }

  checkpoints(taskId: string, afterSequence?: number): Promise<SessionCheckpointPage> {
    return this.control.request('desktop.sessionCheckpoints', {
      taskId,
      ...(afterSequence !== undefined ? { afterSequence } : {}),
    });
  }

  rewindFiles(taskId: string, raw: unknown): Promise<SessionRewindResult> {
    return this.rewind(taskId, { ...RewindSessionFilesSchema.parse(raw), scope: 'files' });
  }

  rewind(taskId: string, raw: unknown): Promise<SessionRewindResult> {
    const request = RewindSessionRequestSchema.parse(raw);
    return this.control.request('desktop.rewindSession', { taskId, request }, request.requestId);
  }

  async importArchive(raw: unknown): Promise<{ sessionId: string }> {
    const input = ImportSessionArchiveSchema.parse(raw);
    const result = await this.control.request<TaskView>(
      'desktop.importSessionArchive',
      input,
      input.requestId,
    );
    return { sessionId: result.task.id };
  }

  importHistory(raw: unknown): Promise<HistoryImportReport> {
    return uploadHistory(this.control, HistoryImportSchema.parse(raw));
  }
  historyReport(taskId: string): Promise<HistoryImportReport> {
    return this.control.request('desktop.history', { action: 'get', input: { taskId } });
  }
  historyAttachment(
    taskId: string,
    attachmentId: string,
    offset: number,
  ): Promise<HistoryAttachmentPage> {
    return this.control.request('desktop.history', {
      action: 'attachment',
      input: { taskId, attachmentId, offset },
    });
  }

  events(taskId: string, runId: string, after: number): Promise<SessionEventPage> {
    return this.control.request('desktop.sessionRunEvents', { taskId, runId, after });
  }

  preview(input: ReadAssistantPreview): Promise<AssistantPreviewPage | null> {
    return this.control.request('desktop.readAssistantPreview', input);
  }

  async submit(taskId: string, raw: unknown): Promise<SessionSubmission> {
    const input = submitInput.parse(raw);
    const steps = input.maxSteps ?? 16;
    const result = await this.control.request<UserSubmissionResult>(
      'desktop.submitUserMessage',
      {
        taskId,
        submissionId: input.requestId,
        message: input.prompt,
        intent: input.intent,
        expectedInputVersion: input.fence.inputVersion,
        expectedContractVersion: input.fence.contractVersion,
        expectedAuthorizationVersion: input.fence.authorizationVersion,
        expectedOwnerEpoch: input.fence.ownerEpoch,
        expectedRunId: input.fence.runId,
        runPolicy: { maxSteps: steps },
      },
      input.requestId,
    );
    return sessionSubmissionFromReceipt(result.receipt);
  }

  async submission(taskId: string, id: string): Promise<SessionSubmission> {
    const result = await this.control.request<SessionSubmission | null>(
      'desktop.sessionSubmission',
      { taskId, submissionId: id },
    );
    if (!result) throw new HoraeError('SUBMISSION_NOT_FOUND', 'The submission is unavailable.');
    return result;
  }

  async stop(taskId: string, runId: string, raw: unknown): Promise<void> {
    const input = stopInput.parse(raw);
    await this.control.request(
      'desktop.stopUserTask',
      { taskId, expectedRunId: runId, expectedOwnerEpoch: input.ownerEpoch, action: input.action },
      input.requestId,
    );
  }

  async resume(taskId: string, runId: string, raw: unknown): Promise<void> {
    const input = resumeInput.parse(raw);
    await this.control.request(
      'desktop.resumeUserTask',
      { taskId, runId, expectedRevision: input.revision },
      input.requestId,
    );
  }

  async fork(taskId: string, raw: unknown): Promise<{ sessionId: string }> {
    const input = forkInput.parse(raw);
    const result = await this.control.request<ForkUserTaskResult>('desktop.forkUserTask', {
      requestId: input.requestId,
      taskId,
      forkTaskId: input.sessionId ?? input.requestId,
      ...(input.title !== undefined && { title: input.title }),
      ...('boundary' in input
        ? { boundary: input.boundary }
        : { expectedRevision: input.revision, throughSequence: input.throughSequence }),
      ...(input.budgetLimit !== undefined && { budgetLimit: input.budgetLimit }),
    });
    return { sessionId: result.fork.taskId };
  }

  async approvals(taskId: string, afterSequence: number): Promise<SessionApprovalPage> {
    const page = await this.control.request<UserApprovalView>('desktop.getUserApprovals', {
      taskId,
      afterSequence,
      limit: 8,
    });
    return { approvals: page.requests.map(approval), nextAfterSequence: page.nextAfterSequence };
  }

  startApprovalReview(taskId: string, approvalId: string, raw: unknown): Promise<ApprovalReview> {
    const input = RequestApprovalReviewSchema.parse(raw);
    return this.control.request('desktop.startApprovalReview', { ...input, taskId, approvalId });
  }

  async approvalReview(taskId: string, approvalId: string): Promise<ApprovalReview> {
    const review = await this.control.request<ApprovalReview | null>('desktop.getApprovalReview', {
      taskId,
      approvalId,
    });
    if (!review) throw new HoraeError('APPROVAL_REVIEW_NOT_FOUND', 'No independent review exists');
    return review;
  }

  approvalReviewerPolicy(taskId: string): Promise<ApprovalReviewerPolicy> {
    return this.control.request('desktop.approvalReviewerPolicy', taskId);
  }

  configureApprovalReviewer(taskId: string, raw: unknown): Promise<ApprovalReviewerPolicy> {
    return this.control.request('desktop.configureApprovalReviewer', {
      ...ConfigureApprovalReviewerSchema.parse(raw),
      taskId,
    });
  }

  async decide(taskId: string, approvalId: string, raw: unknown): Promise<SessionToolApproval> {
    const input = approvalInput.parse(raw);
    const result = await this.control.request<ApprovalDecisionResult>(
      'desktop.decideUserApproval',
      {
        taskId,
        approvalId,
        expectedPolicyRevision: input.policyRevision,
        decision: input.decision,
        reason: input.reason,
      },
      input.requestId,
    );
    return approval(result.request);
  }
}
