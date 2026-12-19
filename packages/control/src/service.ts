import { credentialTarget } from './endpoint-support.js';
import { PreviewReaders } from './preview-readers.js';
import { BrowserEndpoints } from './endpoints/browser.js';
import { RuntimeEndpoints } from './endpoints/runtime.js';
import { UserOpenEndpoints } from './endpoints/user-open.js';
import { AttachmentsEndpoints } from './endpoints/attachments.js';
import { DocumentsEndpoints } from './endpoints/documents.js';
import { ResearchEndpoints } from './endpoints/research.js';
import { ReasoningEndpoints } from './endpoints/reasoning.js';
import { ReasoningViewPages } from './reasoning-view-pages.js';
import { QueriesEndpoints } from './endpoints/queries.js';
import { ApprovalEndpoints, scheduleReviewer } from './endpoints/approval.js';
import { ApprovalReviewCoordinator } from './approval-review-coordinator.js';
import { WorkspaceLanguageService } from './workspace-language-service.js';
import { WorkspaceSandboxService } from './workspace-sandbox-service.js';
import { NavigationEndpoints } from './endpoints/navigation.js';
import { KnowledgeEndpoints } from './endpoints/knowledge.js';
import { ExecutionEndpoints } from './endpoints/execution.js';
import { ReadEndpoints } from './endpoints/read.js';
import {
  currentUserRun,
  awaitsSupersededSeatReceipt,
  deferUserRun,
  observeExecutionTurn,
  readExecutionPreview,
  type ExecutionAbort,
} from './execution-abort.js';
import { ScheduledEndpoints } from './endpoints/scheduled.js';
import { NetworkEndpoints } from './endpoints/network.js';
import { HostExecEndpoints } from './endpoints/host-exec.js';
import { PermissionsEndpoints } from './endpoints/permissions.js';
import { WorkspaceEndpoints } from './endpoints/workspace.js';
import { ModelTaskEndpoints } from './endpoints/model-task.js';
import { CollaborationEndpoints } from './endpoints/collaboration.js';
import { UserRunEndpoints } from './endpoints/user-run.js';
import { UserInboxEndpoints } from './endpoints/user-inbox.js';
import { LearningEndpoints } from './endpoints/learning.js';
import { ConnectionsEndpoints } from './endpoints/connections.js';
import {
  bindEndpoints,
  type Identity,
  type Applied,
  type Receipt,
  type EndpointHandler,
} from './endpoint-types.js';
import type { DesktopEndpointMethod } from './endpoint-methods.js';

import { BrowserSettleInputSchema } from '../../contracts/src/browser.js';
import { BrowserQueue } from './browser-queue.js';
import {
  pauseScheduledAfterFailure,
  readScheduledExecutionOutcome,
  ScheduledCoordinator,
  watchScheduledDeadline,
} from './scheduled-coordinator.js';
import { NetworkCoordinator, type NetworkDependencies } from './network-coordinator.js';
import {
  type DesktopReadInput,
  type DesktopReadPage,
  type DesktopReadResult,
} from '../../contracts/src/desktop-read.js';

import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';

import {
  StartUserReasoningInputSchema,
  ControlUserReasoningInputSchema,
  AdoptUserReasoningInputSchema,
  type UserReasoningView,
  type StartUserReasoningInput,
  GetUserReasoningPolicyInputSchema,
  type UserReasoningPolicyView,
} from '../../contracts/src/reasoning-assist.js';
import {
  ConfigureUserApprovalInputSchema,
  type ApprovalDecisionResult,
} from '../../contracts/src/approval.js';
import { UserOpenReplayInputSchema, UserOpenRefusalSchema } from '../../contracts/src/user-open.js';

import { canonicalJson, HoraeError, IdentifierSchema } from '../../contracts/src/index.js';
import { type ConnectionRecord } from '../../contracts/src/connections.js';
import { hasModelCredentials } from '../../contracts/src/model-backend.js';
import { KernelClient, command, type TaskView } from '../../kernel/src/index.js';
import { runFixture } from '../../kernel/src/fixture-runner.js';
import {
  modelTurnOperationId,
  reasoningCertificatePrompt,
  reconcileModelTask,
  runModelTask,
} from '../../kernel/src/model-runner.js';
import { type ModelTaskPlan } from '../../contracts/src/model-task-plan.js';
import { preflightReasoningModels } from './reasoning-preflight.js';
import type { ConnectionConfig } from '../../providers/src/types.js';
import {
  SubmitUserMessageInputSchema,
  StopUserTaskInputSchema,
  type UserSubmissionResult,
  type UserTaskView,
} from '../../contracts/src/user-task.js';
import { type ProjectSnapshotSummary } from '../../contracts/src/project.js';
import { type KnowledgeSummary } from '../../contracts/src/knowledge.js';
import {
  runUserTask,
  reconcileUserTask,
  runMemoryMaintenance,
} from '../../kernel/src/user-runner.js';
import type { RuntimePorts } from '../../execution/src/named-runtime.js';
import {
  reconcileExecutionJobs,
  type ExecutionBackend,
} from '../../kernel/src/execution-runner.js';
import {
  SCHEDULED_LIMITS,
  type ScheduledRun,
  type ScheduledTaskView,
  scheduledSearchProvider,
} from '../../contracts/src/scheduled-task.js';
import { canDispatchScheduledRun } from '../../kernel/src/scheduled-run-outcome.js';
import { type UserNetworkView } from '../../contracts/src/net.js';
import { isOfficialDeepSeekEndpoint, webSearchHosts } from '../../contracts/src/web-search.js';
import { CredentialVault, type SecretProtector } from './vault.js';
import { ClusterSupervisor } from './cluster-supervisor.js';
import { OrchestrationCoordinator } from './orchestration-coordinator.js';
import { SessionIntegrations } from './session-integrations.js';
import {
  confirmShutdown,
  observeSubsystem,
  reconcileShutdownOperations,
  stopInventory,
  waitForShutdown,
  type StopReport,
  type StopState,
} from './shutdown-confirmation.js';
import { PdfCoordinator } from './pdf-coordinator.js';
import { AttachmentCoordinator } from './attachment-coordinator.js';
import { ConnectionProbeCoordinator } from './connection-probe.js';
import { ModelResourceService, resourceMethods, resourceMutations } from './model-resources.js';
import { CreateAndStartResourceTaskInputSchema } from '../../contracts/src/user-open.js';
import type { TaskPlan } from '../../contracts/src/task-plan.js';

import { UserClusterActionInputSchema, type UserClusterView } from '../../contracts/src/cluster.js';

const mutations = new Set([
  'desktop.applyTaskPlan',
  ...resourceMutations.map((method) => 'desktop.' + method),
  'desktop.createAndStartResourceTask',
  'desktop.importSessionArchive',
  'desktop.importSessionBundle',
  'desktop.rewindSession',
  'desktop.refreshTaskModelResources',
  'desktop.handoffTaskModelResources',
  'desktop.controlTaskArchitecture',
  'desktop.prepareAttachments',
  'desktop.prepareRegisteredAttachments',
  'desktop.cancelAttachmentPreparation',
  'desktop.resumeAttachmentPreparation',
  'desktop.revokeUserAttachment',
  'desktop.importKnowledgePdfs',
  'desktop.cancelKnowledgePdfImport',
  'desktop.resumeKnowledgePdfImport',
  'desktop.enableUserResearch',
  'desktop.proposeUserResearch',
  'desktop.patchUserResearch',
  'desktop.checkUserResearch',
  'desktop.configureUserReasoningPolicy',
  'desktop.startUserReasoning',
  'desktop.controlUserReasoning',
  'desktop.handoffUserReasoning',
  'desktop.adoptUserReasoning',
  'desktop.configureUserApproval',
  'desktop.decideUserApproval',
  'desktop.createNavigationProject',
  'desktop.updateNavigationProject',
  'desktop.deleteNavigationProject',
  'desktop.updateConversation',
  'desktop.saveRunPreset',
  'desktop.deleteRunPreset',
  'desktop.updateNavigationPreferences',
  'desktop.createTask',
  'desktop.createModelTask',
  'desktop.runTask',
  'desktop.reconcileModelTask',
  'desktop.cancelTask',
  'desktop.reviseTask',
  'desktop.saveConnection',
  'desktop.deleteConnection',
  'desktop.createUserTask',
  'desktop.createAndStartUserTask',
  'desktop.migrateUserTask',
  'desktop.startUserTask',
  'desktop.appendUserMessage',
  'desktop.submitUserMessage',
  'desktop.stopUserTask',
  'desktop.applyUserInbox',
  'desktop.editUserInboxQueue',
  'desktop.configureUserCluster',
  'desktop.disableUserCluster',
  'desktop.userClusterAction',
  'desktop.pauseUserTask',
  'desktop.resumeUserTask',
  'desktop.controlMemory',
  'desktop.reviewExperience',
  'desktop.publishHarnessPolicy',
  'desktop.selectHarnessPolicy',
  'desktop.selectCandidate',
  'desktop.reconcileUserTask',
  'desktop.importProjectSnapshot',
  'desktop.bindUserProject',
  'desktop.revokeUserProject',
  'desktop.enableUserWorkspace',
  'desktop.addUserWorkspaceRoot',
  'desktop.revokeUserWorkspace',
  'desktop.reviewUserWorkspace',
  'desktop.enableUserExecution',
  'desktop.revokeUserExecution',
  'desktop.cancelUserExecution',
  'desktop.reconcileUserExecution',
  'desktop.enableUserHostExec',
  'desktop.revokeUserHostExec',
  'desktop.setPermission',
  'desktop.revertChangeSet',
  'desktop.startHostExec',
  'desktop.startJob',
  'desktop.stopJob',
  'desktop.enableUserNetwork',
  'desktop.revokeUserNetwork',
  'desktop.startNetFetch',
  'desktop.userCreateSchedule',
  'desktop.userCancelSchedule',
  'desktop.importKnowledgeCollection',
  'desktop.bindUserKnowledge',
  'desktop.revokeUserKnowledge',
]);
const coordinatedPdfMutations = new Set([
  'desktop.prepareAttachments',
  'desktop.prepareRegisteredAttachments',
  'desktop.cancelAttachmentPreparation',
  'desktop.resumeAttachmentPreparation',
  'desktop.importKnowledgePdfs',
  'desktop.cancelKnowledgePdfImport',
  'desktop.resumeKnowledgePdfImport',
]);
export type { StopReport } from './shutdown-confirmation.js';
export interface DesktopServiceOptions {
  /** Trusted constructor injection only. Never accepted by a desktop method or environment. */
  modelFetch?: typeof globalThis.fetch;
  gatewayFetch?: typeof globalThis.fetch;
  modelRequestTimeoutMs?: number;
  connectionProbeTimeoutMs?: number;
  network?: NetworkDependencies;
  executionBackend?: ExecutionBackend;
  locationRuntime?: Pick<RuntimePorts, 'native' | 'cloud'>;
}
interface ReasoningWakeup {
  result: UserReasoningView;
  purpose: 'unit' | 'root';
}

export class DesktopService {
  private readonly previewReaders = new PreviewReaders();
  private readonly vault: CredentialVault;
  private readonly connectionProbes: ConnectionProbeCoordinator;
  private readonly jobs = new Map<string, Promise<unknown>>();
  private readonly aborts = new Map<string, ExecutionAbort>();
  private readonly executionReconciliations = new Map<string, Promise<TaskView>>();
  private readonly inboxPumps = new Map<string, Promise<void>>();
  private readonly inboxWakeups = new Set<string>();
  private readonly reasoningWakeups = new Map<string, Map<string, ReasoningWakeup>>();
  private readonly reasoningPumps = new Map<string, Promise<void>>();
  private readonly clusterSupervisor: ClusterSupervisor;
  private readonly orchestration: OrchestrationCoordinator;
  private readonly sessions: SessionIntegrations;
  private readonly pdfCoordinator: PdfCoordinator;
  private readonly attachmentCoordinator: AttachmentCoordinator;
  private readonly executionBackend: ExecutionBackend;
  private readonly options: Readonly<DesktopServiceOptions>;
  private readonly injectedProtector: boolean;
  private readonly switchResumedRuns = new Set<string>();
  private readonly pendingMutations = new Set<Promise<unknown>>();
  private readonly reasoningViewPages = new ReasoningViewPages();
  private readonly browserQueue = new BrowserQueue();
  private readonly projectImports = new Map<
    string,
    { hash: string; work: Promise<ProjectSnapshotSummary> }
  >();
  private readonly knowledgeImports = new Map<
    string,
    { hash: string; work: Promise<KnowledgeSummary> }
  >();
  private credentialSupport: boolean | undefined;
  private readonly modelResources: ModelResourceService;
  private stopping = false;
  private stopPromise: Promise<StopReport> | undefined;
  private readonly scheduled: ScheduledCoordinator;
  private readonly approvalReviewer?: ApprovalReviewCoordinator;
  private readonly workspaceLanguage: WorkspaceLanguageService;
  private readonly workspaceSandbox: WorkspaceSandboxService;
  private readonly network: NetworkCoordinator;
  private readonly scheduledByTask = new Map<string, { id: string; runId: string }>();
  constructor(
    private readonly client: KernelClient,
    private readonly dataDir: string,
    private readonly changed: () => void,
    protector?: SecretProtector,
    private readonly background = false,
    options: DesktopServiceOptions = {},
  ) {
    this.vault = new CredentialVault(dataDir, protector);
    this.sessions = new SessionIntegrations(dataDir, {
      client,
      changed,
      vault: this.vault,
      background,
      gatewayFetch: options.gatewayFetch,
      executionBackend: options.executionBackend,
      locationRuntime: options.locationRuntime,
      desktop: {
        request: <T>(method: string, input?: unknown, id?: string) =>
          this.handle(method, input, id) as Promise<T>,
      },
      preflight: (current) => this.userPreflight(current),
      afterSubmit: (input, result) => this.afterUserSubmission(input, result),
      afterStop: (input, view) => this.afterUserStop(input, view),
      launch: (view, runId) => this.scheduleUserTask(view, true, runId),
    });
    this.workspaceLanguage = new WorkspaceLanguageService(dataDir, client);
    this.workspaceSandbox = new WorkspaceSandboxService(dataDir, client);
    this.injectedProtector = protector !== undefined;
    this.network = new NetworkCoordinator(
      { request: (kind, input) => this.client.request(kind, input), changed: this.changed },
      dataDir,
      options.network,
      this.vault,
    );
    this.options = Object.freeze({ ...options });
    this.connectionProbes = new ConnectionProbeCoordinator({
      read: (id) => this.client.request('connection.get', id),
      credential: (record) =>
        record.credentialRef
          ? this.vault.get(record.credentialRef)
          : Promise.resolve('horae-local-backend'),
      transport: (config) => this.network.providerTransport(config),
      available: () => !this.stopping && (this.background || this.injectedProtector),
      begin: async (record) => {
        const broker = await this.modelResources.credential(record);
        if (!broker) return null;
        const operationId = 'probe-' + randomUUID();
        await this.modelResources.call('quota.acquire', {
          execution: {
            operationId,
            taskId: 'probe',
            config: record,
            request: {
              prompt: 'Connection check. Reply with OK only.',
              maxOutputTokens: 512,
            },
          },
          credential: broker.lease,
        });
        return {
          apiKey: broker.apiKey,
          finish: async (rateLimited) => {
            await this.modelResources.call('quota.settle', {
              operationId,
              rateLimited,
            });
          },
        };
      },
      ...(options.modelFetch ? { fetch: options.modelFetch } : {}),
      ...(options.connectionProbeTimeoutMs === undefined
        ? {}
        : { timeoutMs: options.connectionProbeTimeoutMs }),
    });
    this.modelResources = new ModelResourceService(
      client,
      this.vault,
      this.connectionProbes,
      () => !this.stopping && (this.background || this.injectedProtector),
      changed,
      options.modelFetch,
    );
    this.executionBackend = this.sessions.locations.backend;
    this.pdfCoordinator = new PdfCoordinator(client, dataDir, changed);
    this.attachmentCoordinator = new AttachmentCoordinator(client, dataDir, changed);
    this.clusterSupervisor = new ClusterSupervisor(client, dataDir, {
      execution: () => ({
        executionBackend: this.executionBackend,
        credential: this.requestCredential,
        ...(this.options.modelFetch ? { fetch: this.options.modelFetch } : {}),
        ...(this.options.modelRequestTimeoutMs === undefined
          ? {}
          : { requestTimeoutMs: this.options.modelRequestTimeoutMs }),
      }),
      rootRunning: (taskId) => this.jobs.has(taskId),
      resumeRoot: (view, runId) => this.scheduleUserTask(view, true, runId),
      observeReasoning: (taskId) => this.abortRevokedReasoningTurn(taskId),
      changed: this.changed,
    });
    this.scheduled = new ScheduledCoordinator({
      scan: async () => {
        await this.client.request('control.scheduledReconcile', {});
        await this.client.request('control.scheduledTick', { now: new Date().toISOString() });
        return this.client.request<ScheduledRun[]>('control.scheduledPending', {});
      },
      runningIds: () => [...this.scheduledByTask.values()].map((run) => run.id),
      dispatch: (run) => this.dispatchScheduledRun(run),
      changed: this.changed,
      maxConcurrent: SCHEDULED_LIMITS.maxConcurrentRuns,
    });
    this.orchestration = new OrchestrationCoordinator(client, {
      busy: (id) => this.jobs.has(id) || this.inboxPumps.has(id),
      localJobs: () => this.jobs.size,
      desktop: (method, input, id) => this.handle(method, input, id),
      preflight: (current) => this.userPreflight(current),
      launch: (view, runId) => this.scheduleUserTask(view, true, runId),
      reconcileGoalExecutions: (id) => this.scheduleExecutionReconciliation(id),
      changed,
    });
    this.orchestration.start(this.background);
    if (this.background)
      this.scheduled.start(Math.max(5_000, Number(process.env.HORAE_SCHEDULER_TICK_MS ?? 20_000)));
    if (this.background)
      this.approvalReviewer = new ApprovalReviewCoordinator(
        client,
        (review) => scheduleReviewer(this.reviewerScheduling(), review),
        this.afterUserApproval.bind(this),
      );
  }
  handle(method: string, raw: unknown, mutationId: string = randomUUID()): Promise<unknown> {
    const work = this.invoke(method, raw, mutationId);
    if (
      mutations.has(method) ||
      method === 'desktop.forkUserTask' ||
      method === 'desktop.startApprovalReview' ||
      method === 'desktop.configureApprovalReviewer' ||
      method === 'desktop.orchestration' ||
      SessionIntegrations.owns(method) ||
      NetworkCoordinator.isIntegrationWrite(method) ||
      method === 'desktop.attemptCreateAndStartUserTask' ||
      method === 'desktop.attemptCreateAndStartResourceTask'
    ) {
      this.pendingMutations.add(work);
      void work.finally(() => this.pendingMutations.delete(work)).catch(() => {});
    }
    return work;
  }
  private running(): void {
    if (this.stopping) throw new Error('SERVICE_STOPPING');
  }
  private async removeUnusedCredential(reference: string): Promise<void> {
    if (!(await this.modelResources.call<boolean>('credential.referenced', reference)))
      this.vault.remove(reference);
  }
  private identity(method: string, raw: unknown, id: string): Identity {
    IdentifierSchema.parse(id);
    return {
      id,
      hash: createHash('sha256')
        .update(canonicalJson({ method, input: raw }))
        .digest('hex'),
    };
  }
  private receipt(identity: Identity): Promise<Receipt> {
    return this.client.request('control.receipt', identity);
  }
  private openedUserTask(raw: unknown): { view: TaskView; runId: string } {
    const refusal = UserOpenRefusalSchema.safeParse(raw);
    if (refusal.success)
      throw new HoraeError(
        refusal.data.code,
        'The original first-send request was durably refused before creating a task.',
      );
    return raw as { view: TaskView; runId: string };
  }
  private abortCommitted(
    method: 'desktop.cancelTask' | 'desktop.reviseTask',
    view: TaskView,
  ): void {
    this.network.abortTask(view.task.id);
    // Old-scope jobs remain controllable even when no model runner survived a crash.
    this.scheduleExecutionReconciliation(view.task.id);
    this.clusterSupervisor.abortThrough(
      view.task.id,
      view.task.inputVersion,
      method === 'desktop.cancelTask',
    );
    const handle = this.aborts.get(view.task.id);
    if (!handle) return;
    if (method === 'desktop.cancelTask')
      handle.cancelThroughVersion = Math.max(
        handle.cancelThroughVersion ?? 0,
        view.task.inputVersion,
      );
    else
      handle.abortBeforeVersion = Math.max(handle.abortBeforeVersion ?? 0, view.task.inputVersion);
    this.applyAbort(handle);
  }
  private applyAbort(handle: ExecutionAbort): void {
    if (
      handle.inputVersion !== undefined &&
      (handle.inputVersion < (handle.abortBeforeVersion ?? 0) ||
        handle.inputVersion <= (handle.cancelThroughVersion ?? 0))
    )
      handle.controller.abort();
  }
  private async taskMutation(
    method: 'desktop.cancelTask' | 'desktop.reviseTask',
    taskId: string,
    identity: Identity,
    internal = false,
  ): Promise<TaskView> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const previous = await this.receipt(identity);
      if (previous.found) {
        this.abortCommitted(method, previous.result as TaskView);
        return previous.result as TaskView;
      }
      const current = await this.client.view(taskId);
      const { task } = current;
      if (internal && (task.status === 'ACCEPTED' || task.status === 'CANCELLED')) return current;
      if (!internal) this.running();
      try {
        const result = await this.client.request<Applied<TaskView>>('control.command', {
          ...identity,
          command: command(method === 'desktop.cancelTask' ? 'task.cancel' : 'task.revise', {
            taskId,
            ownerEpoch: task.ownerEpoch,
            expectedRevision: task.revision,
            ...(method === 'desktop.reviseTask' ? { inputChanged: true } : {}),
          }),
        });
        this.abortCommitted(method, result.result);
        this.changed();
        return result.result;
      } catch (error) {
        // A lost response is not proof the command failed. Abort only after a durable receipt.
        try {
          const committed = await this.receipt(identity);
          if (committed.found) {
            this.abortCommitted(method, committed.result as TaskView);
            return committed.result as TaskView;
          }
        } catch {
          /* Preserve the original failure if authority cannot be queried. */
        }
        const code =
          error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
        if (!['VERSION_CONFLICT', 'STALE_OWNER'].includes(code)) throw error;
      }
    }
    throw new Error('CONTROL_CONTENTION');
  }
  private async invoke(method: string, raw: unknown, mutationId: string): Promise<unknown> {
    if (method === 'desktop.orchestration') return this.orchestration.handle(raw);
    if (SessionIntegrations.owns(method)) {
      this.running();
      return this.sessions.handle(method, raw);
    }
    // A shutdown admission gate must not itself wait behind a stalled state actor.
    if (
      [
        'desktop.runTask',
        'desktop.reconcileModelTask',
        'desktop.startUserTask',
        'desktop.resumeUserTask',
        'desktop.reconcileUserTask',
        'desktop.startUserReasoning',
        'desktop.configureWebSearch',
      ].includes(method)
    )
      this.running();
    const identity = mutations.has(method)
      ? this.identity(
          method,
          raw,
          method === 'desktop.createAndStartResourceTask'
            ? CreateAndStartResourceTaskInputSchema.parse(raw).requestId
            : method === 'desktop.createAndStartUserTask'
              ? UserOpenReplayInputSchema.parse(raw).requestId
              : method === 'desktop.startUserReasoning'
                ? 'reasoning-start-' +
                  createHash('sha256')
                    .update(
                      canonicalJson({
                        taskId: StartUserReasoningInputSchema.parse(raw).taskId,
                        workUnitId: StartUserReasoningInputSchema.parse(raw).workUnitId,
                      }),
                    )
                    .digest('hex')
                : mutationId,
        )
      : undefined;
    if (identity && coordinatedPdfMutations.has(method)) this.running();
    if (identity && !coordinatedPdfMutations.has(method)) {
      const prior = await this.receipt(identity);
      if (prior.found) {
        if (method === 'desktop.applyTaskPlan') {
          const { taskId, runId } = prior.result as TaskPlan;
          if (runId && (raw as { action?: string } | null)?.action === 'START')
            await this.wakeApprovedWork(taskId, runId);
        }
        if (method === 'desktop.enableUserNetwork' || method === 'desktop.revokeUserNetwork')
          this.network.abortTask((prior.result as UserNetworkView).taskId);
        if (method === 'desktop.configureUserReasoningPolicy') {
          this.afterReasoningPolicy(prior.result as UserReasoningPolicyView);
          return this.client.request(
            'control.userReasoningPolicyGet',
            GetUserReasoningPolicyInputSchema.parse({
              taskId: (prior.result as UserReasoningPolicyView).view.task.id,
            }),
          );
        }
        if (
          [
            'desktop.startUserReasoning',
            'desktop.controlUserReasoning',
            'desktop.handoffUserReasoning',
            'desktop.adoptUserReasoning',
          ].includes(method)
        ) {
          await this.afterReasoningMutation(method, raw, prior.result as UserReasoningView);
          const previous = prior.result as UserReasoningView;
          return this.client.request('control.userReasoningGet', {
            taskId: previous.unit.taskId,
            workUnitId: previous.unit.workUnitId,
          });
        }
        if (method === 'desktop.configureUserApproval')
          await this.wakeApprovedWork(ConfigureUserApprovalInputSchema.parse(raw).taskId);
        if (method === 'desktop.decideUserApproval') {
          await this.afterUserApproval(prior.result as ApprovalDecisionResult);
          return prior.result;
        }
        if (
          method === 'desktop.createAndStartUserTask' ||
          method === 'desktop.createAndStartResourceTask'
        ) {
          const opened = this.openedUserTask(prior.result);
          this.scheduleUserTask(opened.view, true, opened.runId);
          return opened.view;
        }
        if (method === 'desktop.userClusterAction') {
          const input = UserClusterActionInputSchema.parse(raw);
          this.clusterSupervisor.start(input.taskId);
          return this.client.request('control.userCluster', {
            taskId: input.taskId,
          });
        }
        if (method === 'desktop.submitUserMessage') {
          const input = SubmitUserMessageInputSchema.parse(raw);
          const latest = await this.client.request<UserSubmissionResult | null>(
            'control.userSubmission',
            { taskId: input.taskId, submissionId: input.submissionId },
          );
          if (!latest) throw new Error('SUBMISSION_RECEIPT_UNAVAILABLE');
          await this.afterUserSubmission(input, latest);
          return latest;
        }
        if (method === 'desktop.stopUserTask')
          this.afterUserStop(StopUserTaskInputSchema.parse(raw), prior.result as TaskView);
        if (method === 'desktop.applyUserInbox') {
          const result = prior.result as UserSubmissionResult | null;
          if (result?.receipt.applied?.runId)
            this.scheduleUserTask(result.view, true, result.receipt.applied.runId);
          return result;
        }
        if (method === 'desktop.cancelTask' || method === 'desktop.reviseTask')
          this.abortCommitted(method, prior.result as TaskView);
        if (
          [
            'desktop.appendUserMessage',
            'desktop.bindUserProject',
            'desktop.revokeUserProject',
            'desktop.enableUserWorkspace',
            'desktop.revokeUserWorkspace',
            'desktop.reviewUserWorkspace',
            'desktop.enableUserExecution',
            'desktop.revokeUserExecution',
            'desktop.bindUserKnowledge',
            'desktop.revokeUserKnowledge',
            'desktop.revokeUserAttachment',
          ].includes(method)
        )
          this.abortCommitted('desktop.reviseTask', prior.result as TaskView);
        if (method === 'desktop.cancelUserExecution' || method === 'desktop.reconcileUserExecution')
          this.scheduleExecutionReconciliation((prior.result as TaskView).task.id);
        return prior.result;
      }
      this.running();
    }
    if (resourceMethods.has(method.replace(/^desktop\./, '')))
      return this.modelResources.handle(method.replace(/^desktop\./, ''), raw, identity);
    const handlers = this.endpointHandlers();
    if (!Object.hasOwn(handlers, method)) throw new Error('UNKNOWN_DESKTOP_METHOD');
    return handlers[method as DesktopEndpointMethod](raw, identity, mutationId);
  }
  private async matchingConnection(
    config: Pick<ConnectionConfig, 'id' | 'revision' | 'provider' | 'model' | 'baseUrl'>,
  ): Promise<ConnectionRecord> {
    const record = await this.modelResources.call<ConnectionRecord | undefined>('connection', {
      connectionId: config.id,
      revision: config.revision,
    });
    if (
      !record ||
      record.deleted ||
      record.revision !== config.revision ||
      record.provider !== config.provider ||
      record.model !== config.model ||
      credentialTarget(record) !== credentialTarget(config)
    )
      throw new Error(
        'CONFIG_CHANGED: explicitly update the task strategy for the edited connection',
      );
    if (!hasModelCredentials(record)) throw new Error('CREDENTIAL_UNAVAILABLE');
    return record;
  }
  private readonly requestCredential = async (config: Readonly<ConnectionConfig>) => {
    this.running();
    const connection = await this.matchingConnection(config);
    const broker = await this.modelResources.credential(config);
    if (broker) return broker;
    return connection.credentialRef
      ? this.vault.get(connection.credentialRef)
      : 'horae-local-backend';
  };
  private async userPreflight(current: UserTaskView): Promise<void> {
    if (!this.background) throw new Error('NATIVE_MODEL_BOUNDARY_REQUIRED');
    if (!(await this.vault.available())) throw new Error('CREDENTIAL_PROTECTION_UNAVAILABLE');
    const bindings = current.collaboration
      ? [current.collaboration.primary.modelBinding, current.collaboration.reviewer.modelBinding]
      : [current.root.modelBinding];
    const cluster = await this.client.request<UserClusterView>('control.userCluster', {
      taskId: current.view.task.id,
      limit: 1,
    });
    if (
      cluster.plan &&
      !cluster.plan.resourcePolicy &&
      ['ACTIVE', 'PAUSED'].includes(cluster.plan.state)
    )
      bindings.push(...cluster.plan.roles.map((role) => role.slot.modelBinding));
    // Validate every explicitly authorized recipient before spending on the
    // first phase. The credential callback also rechecks each released call.
    for (const binding of bindings)
      await this.matchingConnection({
        id: binding.connectionId,
        revision: binding.connectionRevision,
        provider: binding.provider,
        model: binding.model,
        baseUrl: binding.endpoint,
      });
  }
  private async reasoningPreflight(
    current: UserTaskView,
    start?: StartUserReasoningInput,
    existing?: UserReasoningView,
  ): Promise<void> {
    if (!this.background) throw new Error('NATIVE_MODEL_BOUNDARY_REQUIRED');
    if (!(await this.vault.available())) throw new Error('CREDENTIAL_PROTECTION_UNAVAILABLE');
    await preflightReasoningModels(
      {
        snapshot: (taskId) => this.modelResources.call('snapshot', taskId),
        connection: (connectionId) => this.client.request('connection.get', connectionId),
        matchingConnection: (config) => this.matchingConnection(config),
        credential: (ref) => this.vault.get(ref),
      },
      current,
      start,
      existing,
    );
  }
  private async abortRevokedReasoningTurn(taskId: string): Promise<void> {
    const handle = this.aborts.get(taskId);
    const reads = new Map<string, Promise<UserReasoningView>>();
    await Promise.all(
      [...(handle?.modelTurns?.values() ?? [])].map(async (turn) => {
        if (!turn.workUnitId || !turn.abort) return;
        let read = reads.get(turn.workUnitId);
        if (!read) {
          read = this.client.request<UserReasoningView>('control.userReasoningGet', {
            taskId,
            workUnitId: turn.workUnitId,
          });
          reads.set(turn.workUnitId, read);
        }
        const current = await read;
        // A scheduling read can outlive one seat while another call is running.
        if (this.aborts.get(taskId)?.modelTurns?.get(turn.operationId) !== turn) return;
        if (
          (current.unit.epoch !== turn.epoch &&
            !awaitsSupersededSeatReceipt(current, turn.operationId, turn.epoch)) ||
          ['CANCELLED', 'STALE', 'FAILED', 'PAUSED'].includes(current.unit.state) ||
          (current.autoAdvisory?.responseOperationId === turn.operationId &&
            ['CANCELLED', 'STALE', 'FAILED'].includes(current.autoAdvisory.status))
        )
          turn.abort();
      }),
    );
  }
  private afterReasoningPolicy(result: UserReasoningPolicyView): void {
    const effect = result.effect;
    if (!effect) return;
    const handle = this.aborts.get(result.view.task.id);
    if (handle?.runId !== effect.sourceRunId) return;
    for (const operationId of effect.operationIds) {
      const turn = handle.modelTurns?.get(operationId);
      if (
        turn?.workUnitId === effect.workUnitId &&
        turn.epoch !== undefined &&
        turn.epoch <= effect.epochBefore
      )
        turn.abort?.();
    }
  }
  private async afterReasoningMutation(
    method: string,
    raw: unknown,
    result: UserReasoningView,
  ): Promise<void> {
    if (method === 'desktop.startUserReasoning') {
      this.queueReasoningWake(result, 'unit');
    } else if (method === 'desktop.controlUserReasoning') {
      const input = ControlUserReasoningInputSchema.parse(raw);
      if (
        input.action === 'CANCEL' ||
        (result.unit.dialogue &&
          ['PAUSE', 'ANSWER'].includes(input.action) &&
          result.unit.epoch !== input.expectedEpoch)
      ) {
        const handle = this.aborts.get(input.taskId);
        if (handle?.runId === result.unit.sourceRunId)
          for (const turn of handle.modelTurns?.values() ?? [])
            if (
              turn.workUnitId === input.workUnitId &&
              turn.epoch !== undefined &&
              turn.epoch <= input.expectedEpoch &&
              (input.action !== 'ANSWER' ||
                !awaitsSupersededSeatReceipt(result, turn.operationId, turn.epoch))
            )
              (turn.abort ?? (() => handle.controller.abort()))();
      }
      if (input.action === 'RESUME' || input.action === 'ANSWER')
        this.queueReasoningWake(result, result.unit.state === 'RETURNED' ? 'root' : 'unit');
      else {
        const queued = this.reasoningWakeups.get(input.taskId);
        for (const [key, wake] of queued ?? []) {
          if (
            wake.result.unit.workUnitId === input.workUnitId &&
            wake.result.unit.epoch === input.expectedEpoch
          )
            queued!.delete(key);
        }
        if (queued?.size === 0) this.reasoningWakeups.delete(input.taskId);
        if (input.action === 'CANCEL') {
          this.queueReasoningWake(result, 'root');
        }
      }
    } else if (method === 'desktop.adoptUserReasoning') {
      const input = AdoptUserReasoningInputSchema.parse(raw);
      if (input.decision !== 'DEFER') this.queueReasoningWake(result, 'root');
    }
    // A wakeup is advisory. Its pump rechecks current durable authorization;
    // receiving a historical acknowledgement never resumes a paused run.
    await this.pumpReasoning(result.unit.taskId);
  }
  private queueReasoningWake(result: UserReasoningView, purpose: ReasoningWakeup['purpose']): void {
    if (this.stopping) return;
    const queue =
      this.reasoningWakeups.get(result.unit.taskId) ?? new Map<string, ReasoningWakeup>();
    const key = canonicalJson({
      workUnitId: result.unit.workUnitId,
      epoch: result.unit.epoch,
      purpose,
    });
    queue.set(key, { result, purpose });
    this.reasoningWakeups.set(result.unit.taskId, queue);
  }
  private pumpReasoning(taskId: string): Promise<void> {
    if (this.stopping || this.jobs.has(taskId)) return Promise.resolve();
    const active = this.reasoningPumps.get(taskId);
    if (active) return active;
    const queue = this.reasoningWakeups.get(taskId);
    const head = queue?.entries().next().value;
    if (!head) return Promise.resolve();
    const [key, wake] = head;
    queue!.delete(key);
    if (queue!.size === 0) this.reasoningWakeups.delete(taskId);
    const work = (async () => {
      const previous = wake.result;
      const current = await this.client.request<UserReasoningView>('control.userReasoningGet', {
        taskId,
        workUnitId: previous.unit.workUnitId,
      });
      const task = current.view.task;
      if (
        !current.run ||
        current.run.state !== 'ACTIVE' ||
        current.run.id !== previous.unit.sourceRunId ||
        current.unit.sourceRunId !== previous.unit.sourceRunId ||
        current.unit.epoch !== previous.unit.epoch ||
        task.inputVersion !== previous.view.task.inputVersion ||
        task.contractVersion !== previous.view.task.contractVersion ||
        task.authorizationVersion !== previous.view.task.authorizationVersion ||
        task.ownerEpoch !== previous.view.task.ownerEpoch ||
        ['ACCEPTED', 'CANCELLED'].includes(task.status)
      )
        return;
      if (wake.purpose === 'unit' && !['QUEUED', 'ACTIVE'].includes(current.unit.state)) return;
      if (wake.purpose === 'root' && !['RETURNED', 'CANCELLED'].includes(current.unit.state))
        return;
      this.scheduleUserTask(current.view, true, current.run.id);
    })()
      .catch(() => {
        // The durable unit remains available for explicit recovery. No API retry.
        this.changed();
      })
      .finally(() => {
        this.reasoningPumps.delete(taskId);
        if (this.reasoningWakeups.has(taskId)) void this.pumpReasoning(taskId);
      });
    this.reasoningPumps.set(taskId, work);
    return work;
  }
  private async afterUserApproval(result: ApprovalDecisionResult): Promise<void> {
    if (!result.resume) return;
    await this.wakeApprovedWork(result.request.taskId, result.resume.runId);
  }
  private async wakeApprovedWork(taskId: string, expectedRunId?: string): Promise<void> {
    const current = await this.client.request<UserTaskView | null>('control.userTask', {
      taskId,
      limit: 1,
    });
    if (expectedRunId && current?.run?.id !== expectedRunId) return;
    if (current?.run?.state === 'ACTIVE') {
      // The actor may publish a wait before the previous runner exits. Recheck
      // its exact run and authority after cleanup even when the run ID is unchanged.
      const runId = current.run.id;
      const wake = () => this.scheduleUserTask(current.view, true, runId);
      if (!deferUserRun(this.jobs.get(taskId), wake)) wake();
    }
    this.clusterSupervisor.start(taskId);
  }
  private abortUserRun(input: z.infer<typeof StopUserTaskInputSchema>): void {
    this.clusterSupervisor.abortOwner(input.taskId, input.expectedOwnerEpoch);
    const handle = this.aborts.get(input.taskId);
    if (handle?.runId === input.expectedRunId && handle.ownerEpoch === input.expectedOwnerEpoch)
      handle.controller.abort();
    this.scheduleExecutionReconciliation(input.taskId);
  }
  private afterUserStop(input: z.infer<typeof StopUserTaskInputSchema>, _view: TaskView): void {
    if (input.action !== 'PAUSE') this.abortUserRun(input);
  }
  private async afterUserSubmission(
    input: z.infer<typeof SubmitUserMessageInputSchema>,
    result: UserSubmissionResult,
  ): Promise<void> {
    if (result.receipt.status === 'REJECTED') return;
    if (input.intent === 'INTERRUPT')
      this.abortUserRun({
        taskId: input.taskId,
        expectedRunId: input.expectedRunId,
        expectedOwnerEpoch: input.expectedOwnerEpoch,
        action: 'INTERRUPT',
      });
    if (result.receipt.status === 'APPLIED' && result.receipt.applied?.runId)
      this.scheduleUserTask(result.view, true, result.receipt.applied.runId);
    // Never wait for an in-flight model from an input/stop acknowledgement.
    void this.pumpUserInbox(input.taskId);
  }
  private pumpUserInbox(taskId: string): Promise<void> {
    if (this.stopping || this.jobs.has(taskId)) return Promise.resolve();
    const existing = this.inboxPumps.get(taskId);
    if (existing) {
      this.inboxWakeups.add(taskId);
      return existing;
    }
    const work = (async () => {
      do {
        this.inboxWakeups.delete(taskId);
        const current = await this.client.request<UserTaskView | null>('control.userTask', {
          taskId,
          limit: 1,
        });
        if (current?.run?.state === 'ACTIVE')
          await this.client.request('user.inboxYield', {
            taskId,
            expectedRunId: current.run.id,
          });
        const applied = await this.client.request<UserSubmissionResult | null>('user.inboxApply', {
          taskId,
        });
        if (applied?.receipt.applied?.runId)
          this.scheduleUserTask(applied.view, true, applied.receipt.applied.runId);
        else if (applied) this.inboxWakeups.add(taskId);
        if (applied) this.changed();
      } while (!this.stopping && !this.jobs.has(taskId) && this.inboxWakeups.has(taskId));
    })()
      .catch(() => {
        // Keep the durable inbox visible for explicit retry/reconciliation.
        this.changed();
      })
      .finally(() => {
        this.inboxPumps.delete(taskId);
        if (this.inboxWakeups.delete(taskId)) void this.pumpUserInbox(taskId);
      });
    this.inboxPumps.set(taskId, work);
    return work;
  }
  private async continueArchitectureSwitch(taskId: string) {
    if (this.stopping || this.jobs.has(taskId)) return;
    const current = await this.client.request<UserTaskView | null>('control.userTask', {
      taskId,
      limit: 1,
    });
    if (
      current?.runtime?.architectureSwitch?.state === 'COMMITTED' &&
      current.run?.state === 'ACTIVE' &&
      current.run.previousRunId &&
      !this.switchResumedRuns.has(current.run.id)
    ) {
      this.switchResumedRuns.add(current.run.id);
      this.scheduleUserTask(current.view, true, current.run.id);
    }
  }
  private scheduleMemoryMaintenance(authorized: TaskView): void {
    const taskId = authorized.task.id;
    if (this.stopping || this.jobs.has(taskId)) return;
    const handle: ExecutionAbort = {
      controller: new AbortController(),
      inputVersion: authorized.task.inputVersion,
      contractVersion: authorized.task.contractVersion,
      ownerEpoch: authorized.task.ownerEpoch,
    };
    this.aborts.set(taskId, handle);
    const job = runMemoryMaintenance(this.client, this.dataDir, taskId, {
      signal: handle.controller.signal,
      cancelTaskOnAbort: false,
      expectedInputVersion: authorized.task.inputVersion,
      expectedContractVersion: authorized.task.contractVersion,
      credential: this.requestCredential,
      ...(this.options.modelFetch ? { fetch: this.options.modelFetch } : {}),
    })
      .catch(async (error) => {
        await this.client
          .request('memory.maintenanceError', {
            taskId,
            message: error instanceof Error ? error.message : String(error),
          })
          .catch(() => {});
      })
      .finally(() => {
        this.jobs.delete(taskId);
        this.aborts.delete(taskId);
        this.changed();
      });
    this.jobs.set(taskId, job);
  }
  private async mutateScheduled(method: string, input: unknown): Promise<ScheduledTaskView> {
    const view = await this.client.request<ScheduledTaskView>(method, input);
    this.changed();
    return view;
  }

  private async readDesktop(input: DesktopReadInput): Promise<DesktopReadResult> {
    this.credentialSupport ??=
      (this.background || this.injectedProtector) && (await this.vault.available());
    const [page, runtime, connectionCount] = await Promise.all([
      this.client.request<DesktopReadPage>('desktop.read', input),
      this.client.info(),
      this.client.request<number>('connection.count'),
    ]);
    return {
      ...page,
      bootstrap: {
        runtime,
        connectionCount,
        backend: this.background ? 'native-pipe' : 'stdio-preview',
        capabilities: {
          modelExecution: this.background && this.credentialSupport,
          codeExecution: false,
          ultra: this.background && this.credentialSupport,
          background: this.background,
          credentials: this.credentialSupport,
        },
        notice: this.stopping
          ? '后台正在停止或等待未决操作对账；新执行已关闭。'
          : this.background
            ? '本机后台已连接；模型与工具按当前授权执行。'
            : 'stdio 预览可保存任务计划和运行固定任务包；禁止保存密钥或发起模型调用。退出会关闭后台，任务与证据持久保存。',
      },
    };
  }

  private async dispatchScheduledRun(run: ScheduledRun): Promise<void> {
    let schedule: ScheduledTaskView;
    try {
      schedule = await this.client.request<ScheduledTaskView>('control.scheduledGet', {
        id: run.scheduleId,
      });
    } catch {
      return;
    }
    if (!canDispatchScheduledRun(schedule, run)) {
      await this.settleScheduledRun(run.id, 'CANCELLED', 'SCHEDULE_INACTIVE', null);
      return;
    }
    if (!schedule.runOnDevice) {
      await this.settleScheduledRun(run.id, 'NOTIFIED', null, null);
      return;
    }
    try {
      if (!schedule.newConversationPerRun && (await this.appendToScheduledThread(schedule, run)))
        return;
      await this.openScheduledConversation(schedule, run);
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? String((error as { code: unknown }).code)
          : 'DISPATCH_FAILED';
      await this.settleScheduledRun(
        run.id,
        code === 'WEB_SEARCH_NOT_CONFIGURED' ? 'BLOCKED' : 'FAILED',
        code,
        error instanceof Error ? error.message : String(error),
      );
      if (
        [
          'RESOURCE_REVOKED',
          'LOCKED_MODEL_UNAVAILABLE',
          'RESOURCE_POOL_EMPTY',
          'ROLE_POOL_UNAVAILABLE',
          'PROJECT_NOT_FOUND',
          'PROJECT_VERSION_CONFLICT',
        ].includes(code)
      )
        await pauseScheduledAfterFailure(this.client, schedule.id);
    }
  }

  private async openScheduledConversation(schedule: ScheduledTaskView, run: ScheduledRun) {
    const taskId = ('task-' + run.id).slice(0, 128);
    const requestId = ('open-' + run.id).slice(0, 128);
    const { permissionProfile, timeoutMs, maxStepsPerRun, webSearch, ...template } =
      schedule.template;
    const provider = scheduledSearchProvider(webSearch);
    const markDispatched = () =>
      this.client.request('control.scheduledRunDispatched', {
        scheduledRunId: run.id,
        taskId,
        runId: requestId,
      });
    const paidSearch = provider === 'deepseek' || provider === 'brave';
    if (!paidSearch) await markDispatched();
    const base = CreateAndStartResourceTaskInputSchema.parse({
      ...template,
      requestId,
      taskId,
      goal: schedule.instruction,
      ...(provider ? { initialWebSearch: provider } : {}),
    });
    const input = { ...base, runMaxSteps: maxStepsPerRun };
    const identity = this.identity('desktop.createAndStartResourceTask', input, requestId);
    let result: { result: unknown } | undefined;
    if (run.status === 'DISPATCHED') {
      const { initialWebSearch: _search, ...legacyBase } = base;
      for (const prior of [
        input,
        base,
        { ...legacyBase, runMaxSteps: maxStepsPerRun },
        legacyBase,
      ]) {
        const receipt = await this.receipt(
          this.identity('desktop.createAndStartResourceTask', prior, requestId),
        ).catch(() => null);
        if (receipt?.found) {
          result = receipt;
          break;
        }
      }
    }
    result ??= await this.client.request<Applied<unknown>>('control.resourceTaskOpen', {
      ...identity,
      input,
    });
    if (paidSearch) await markDispatched();
    const opened = this.openedUserTask(result.result);
    if (!schedule.newConversationPerRun)
      await this.client.request('control.scheduledBindThread', { id: schedule.id, taskId });
    await this.startScheduledExecution(run.id, opened.view, opened.runId);
  }

  private async appendToScheduledThread(
    schedule: ScheduledTaskView,
    run: ScheduledRun,
  ): Promise<boolean> {
    const threadTaskId = schedule.threadTaskId;
    if (!threadTaskId || (run.taskId !== null && run.taskId !== threadTaskId)) return false;
    const submissionId = 'scheduled-' + createHash('sha256').update(run.id).digest('hex');
    const submitted = () =>
      this.client.request<UserSubmissionResult | null>('control.userSubmission', {
        taskId: threadTaskId,
        submissionId,
      });
    let submission = await submitted();
    if (!submission) {
      const searchProvider = scheduledSearchProvider(schedule.template.webSearch);
      const current = await this.client
        .request<UserTaskView | null>('control.userTask', {
          taskId: threadTaskId,
          limit: 1,
        })
        .catch(() => null);
      if (
        !current ||
        this.jobs.has(threadTaskId) ||
        current.view.task.allowedCapabilities.includes('net.search') !== !!searchProvider ||
        (current.run && current.run.state !== 'STOPPED')
      )
        return false;
      await this.userPreflight(current);
      if (searchProvider) {
        const { grant } = await this.client.request<UserNetworkView>('control.userNetwork', {
          taskId: threadTaskId,
          limit: 1,
        });
        const host = webSearchHosts[searchProvider];
        if (grant?.state !== 'ACTIVE' || (grant.searchHost ?? grant.domains[0]) !== host)
          return false;
        if (
          searchProvider === 'deepseek' &&
          !isOfficialDeepSeekEndpoint(current.root.modelBinding.endpoint)
        )
          return false;
        if (searchProvider === 'brave' && !(await this.network.webSearchSettings.read()).configured)
          return false;
      }
      await this.client.request('control.scheduledRunDispatched', {
        scheduledRunId: run.id,
        taskId: threadTaskId,
        runId: null,
      });
      const { inputVersion, contractVersion, authorizationVersion, ownerEpoch } = current.view.task;
      const input = SubmitUserMessageInputSchema.parse({
        submissionId,
        taskId: threadTaskId,
        message: schedule.instruction,
        intent: 'ADVANCE',
        expectedInputVersion: inputVersion,
        expectedContractVersion: contractVersion,
        expectedAuthorizationVersion: authorizationVersion,
        expectedOwnerEpoch: ownerEpoch,
        expectedRunId: current.run?.id ?? null,
        runPolicy: { maxSteps: schedule.template.maxStepsPerRun },
      });
      try {
        submission = (
          await this.client.request<Applied<UserSubmissionResult>>('control.userSubmit', {
            ...this.identity('desktop.submitUserMessage', input, submissionId),
            input,
          })
        ).result;
      } catch (error) {
        submission = await submitted();
        if (!submission) throw error;
      }
    }
    const runId = submission.receipt.applied?.runId;
    if (!runId)
      throw new HoraeError(
        submission.receipt.reason ?? 'SCHEDULED_SUBMISSION_REJECTED',
        'Scheduled input could not start a run',
      );
    await this.startScheduledExecution(run.id, submission.view, runId);
    return true;
  }

  private async startScheduledExecution(scheduledRunId: string, view: TaskView, runId: string) {
    await this.client.request('control.scheduledRunRunning', {
      scheduledRunId,
      taskId: view.task.id,
      runId,
    });
    this.scheduledByTask.set(view.task.id, { id: scheduledRunId, runId });
    this.scheduleUserTask(view, true, runId);
    this.changed();
  }

  private async settleScheduledRun(
    scheduledRunId: string,
    status: ScheduledRun['status'],
    errorCode: string | null,
    errorMessage: string | null,
  ): Promise<boolean> {
    const acknowledged = await this.client
      .request('control.scheduledRunSettle', {
        scheduledRunId,
        status,
        errorCode,
        errorMessage,
      })
      .then(
        () => true,
        () => false,
      );
    this.changed();
    return acknowledged;
  }

  private async finalizeScheduledRun(taskId: string): Promise<void> {
    const scheduled = this.scheduledByTask.get(taskId);
    if (!scheduled) return;
    const outcome = await readScheduledExecutionOutcome(this.client, taskId, scheduled.runId);
    if (
      !outcome ||
      (await this.settleScheduledRun(scheduled.id, outcome.status, outcome.code, null))
    )
      this.scheduledByTask.delete(taskId);
  }

  private scheduleUserTask(
    authorized: TaskView,
    modelExecutionAllowed = true,
    authorizedRunId?: string,
  ): void {
    const taskId = authorized.task.id;
    const retry =
      authorizedRunId && this.aborts.get(taskId)?.runId !== authorizedRunId
        ? () => this.scheduleUserTask(authorized, modelExecutionAllowed, authorizedRunId)
        : undefined;
    if (this.stopping || deferUserRun(this.jobs.get(taskId), retry)) return;
    if (authorizedRunId) this.switchResumedRuns.add(authorizedRunId);
    const handle: ExecutionAbort = {
      controller: new AbortController(),
      inputVersion: authorized.task.inputVersion,
      contractVersion: authorized.task.contractVersion,
      ownerEpoch: authorized.task.ownerEpoch,
      ...(authorizedRunId ? { runId: authorizedRunId } : {}),
    };
    this.aborts.set(taskId, handle);
    const job = (async () => {
      const current = await this.client.request<UserTaskView | null>('control.userTask', {
        taskId,
      });
      const run = currentUserRun(current, authorized, authorizedRunId);
      if (!run) return current?.view ?? authorized;
      handle.runId = run.id;
      this.applyAbort(handle);
      const stopWatching = watchScheduledDeadline(this.client, run, () => {
        if (this.aborts.get(taskId) === handle)
          this.abortUserRun({
            taskId,
            expectedRunId: run.id,
            expectedOwnerEpoch: authorized.task.ownerEpoch,
            action: 'INTERRUPT',
          });
      });
      return runUserTask(this.client, this.dataDir, taskId, run.id, {
        onModelTurn: observeExecutionTurn(handle, () =>
          this.previewReaders.changed(taskId, run.id),
        ),
        allowBilateralParallel: true,
        signal: handle.controller.signal,
        cancelTaskOnAbort: false,
        expectedInputVersion: authorized.task.inputVersion,
        expectedContractVersion: authorized.task.contractVersion,
        modelExecutionAllowed,
        executionBackend: this.executionBackend,
        browser: this.browserQueue,
        ...this.network.toolPorts,
        credential: this.requestCredential,
        ...(this.options.modelFetch ? { fetch: this.options.modelFetch } : {}),
        ...(this.options.modelRequestTimeoutMs === undefined
          ? {}
          : { requestTimeoutMs: this.options.modelRequestTimeoutMs }),
      }).finally(stopWatching);
    })()
      .catch(async () => {
        // The actor applies this fence atomically, even if a supplement races the error receipt.
        await this.client
          .request('runtime.error', {
            taskId,
            expectedInputVersion: handle.inputVersion,
            expectedContractVersion: handle.contractVersion,
          })
          .catch(() => {});
      })
      .finally(async () => {
        await this.finalizeScheduledRun(taskId).catch(() => {});
        this.jobs.delete(taskId);
        this.aborts.delete(taskId);
        this.previewReaders.changed(taskId, handle.runId);
        this.changed();
        void this.pumpUserInbox(taskId);
        void this.pumpReasoning(taskId);
        void this.continueArchitectureSwitch(taskId).catch(() => {});
        void this.orchestration.wake();
      });
    this.jobs.set(taskId, job);
    this.clusterSupervisor.start(taskId);
    void job.catch(() => {});
  }
  private startTask(taskId: string, identity: Identity, localOnly = false): Promise<unknown> {
    const handle: ExecutionAbort = { controller: new AbortController() };
    this.aborts.set(taskId, handle);
    let acknowledged = false;
    let acknowledge!: (view: TaskView) => void;
    let rejectAcknowledgement!: (error: unknown) => void;
    const acknowledgement = new Promise<TaskView>((resolve, reject) => {
      acknowledge = resolve;
      rejectAcknowledgement = reject;
    });
    void acknowledgement.catch(() => {});
    const job = (async () => {
      let view = await this.client.view(taskId);
      handle.inputVersion = view.task.inputVersion;
      handle.contractVersion = view.task.contractVersion;
      this.applyAbort(handle);
      if (view.task.modelBinding.provider === 'mock') {
        if (localOnly) throw new Error('MODEL_TASK_REQUIRED');
        acknowledged = true;
        acknowledge(view);
        return runFixture(this.client, this.dataDir, taskId);
      }
      const plan = await this.client.request<ModelTaskPlan | null>('control.modelTaskPlan', taskId);
      if (!plan) throw new Error('MODEL_TASK_PLAN_UNAVAILABLE');
      const unresolved = view.operations.filter(
        (op) => op.capability === 'model.generate' && ['DISPATCHED', 'UNKNOWN'].includes(op.status),
      );
      const current = view.operations.find((op) => op.id === modelTurnOperationId(view.task));
      const needsRequest =
        !localOnly &&
        !['ACCEPTED', 'CANCELLED'].includes(view.task.status) &&
        unresolved.length === 0 &&
        (!current || current.status === 'ADMITTED');
      if (needsRequest) {
        if (!this.background) throw new Error('NATIVE_MODEL_BOUNDARY_REQUIRED');
        if (!(await this.vault.available())) throw new Error('CREDENTIAL_PROTECTION_UNAVAILABLE');
        if (plan.prompt !== reasoningCertificatePrompt())
          throw new Error('MODEL_PLAN_VERSION_UNSUPPORTED');
        await this.matchingConnection({
          id: plan.modelBinding.connectionId,
          revision: plan.modelBinding.connectionRevision,
          provider: plan.modelBinding.provider,
          model: plan.modelBinding.model,
          baseUrl: plan.modelBinding.endpoint,
        });
      }
      this.running();
      const authorized = await this.client.request<Applied<TaskView>>('control.modelRun', {
        ...identity,
        taskId,
      });
      acknowledged = true;
      acknowledge(authorized.result);
      if (!authorized.applied) return authorized.result;
      // Existing releases are reconciliation-only, even after a connection/key has changed.
      if (unresolved.length) {
        for (const operation of unresolved)
          view = await reconcileModelTask(this.client, this.dataDir, taskId, operation.id);
        return view;
      }
      if (current && current.status !== 'ADMITTED')
        return reconcileModelTask(this.client, this.dataDir, taskId, current.id);
      if (!needsRequest) return view;
      return runModelTask(this.client, this.dataDir, taskId, {
        priceProfile: plan.priceProfile,
        maxOutputTokens: plan.maxOutputTokens,
        signal: handle.controller.signal,
        cancelTaskOnAbort: false,
        expectedInputVersion: view.task.inputVersion,
        expectedContractVersion: view.task.contractVersion,
        credential: this.requestCredential,
        ...(this.options.modelFetch ? { fetch: this.options.modelFetch } : {}),
        ...(this.options.modelRequestTimeoutMs === undefined
          ? {}
          : { requestTimeoutMs: this.options.modelRequestTimeoutMs }),
      });
    })()
      .catch(async (error: unknown) => {
        rejectAcknowledgement(error);
        if (acknowledged) {
          try {
            const latest = await this.client.view(taskId);
            // Old execution failures must not stamp a revised task or override durable stop reasons.
            if (
              latest.task.inputVersion === handle.inputVersion &&
              !['ACCEPTED', 'CANCELLED', 'BLOCKED', 'BUDGET_EXHAUSTED'].includes(latest.task.status)
            )
              await this.client.request('runtime.error', {
                taskId,
                expectedInputVersion: handle.inputVersion,
                expectedContractVersion: handle.contractVersion,
              });
          } catch {
            /* Actor death remains observable through its lifecycle channel. */
          }
        }
        throw error;
      })
      .finally(() => {
        this.jobs.delete(taskId);
        this.aborts.delete(taskId);
        this.changed();
      });
    this.jobs.set(taskId, job);
    void job.catch(() => {});
    this.changed();
    return this.background ? acknowledgement : job;
  }
  async drain(): Promise<void> {
    this.previewReaders.close();
    await this.network.drain();
    await this.scheduled.drain();
    await this.connectionProbes.drain();
    await this.attachmentCoordinator.drain();
    await this.pdfCoordinator.drain();
    // A completed run may atomically hand the inbox a new bounded run.
    while (
      this.jobs.size ||
      this.inboxPumps.size ||
      this.executionReconciliations.size ||
      this.reasoningPumps.size
    )
      await Promise.allSettled([
        ...this.jobs.values(),
        ...this.inboxPumps.values(),
        ...this.executionReconciliations.values(),
        ...this.reasoningPumps.values(),
      ]);
    await this.clusterSupervisor.drain();
    // Workers may wake the already-authorized main line after an earlier wait.
    if (
      this.jobs.size ||
      this.inboxPumps.size ||
      this.executionReconciliations.size ||
      this.reasoningPumps.size
    )
      await this.drain();
  }
  private scheduleExecutionReconciliation(taskId: string): void {
    if (this.executionReconciliations.has(taskId)) return;
    const work = reconcileExecutionJobs(this.client, this.dataDir, taskId, {
      executionBackend: this.executionBackend,
    }).finally(() => {
      this.executionReconciliations.delete(taskId);
      this.changed();
      void this.pumpUserInbox(taskId);
    });
    this.executionReconciliations.set(taskId, work);
    void work.catch(() => {});
  }
  private browserClaim(input: { waitMs: number }): Promise<unknown> {
    this.running();
    return this.browserQueue.claim(input.waitMs);
  }

  private async browserSettle(input: z.infer<typeof BrowserSettleInputSchema>): Promise<void> {
    // A late result after the runner timed out is not an error: the command is
    // already settled as UNKNOWN and the host must not resurrect it.
    this.browserQueue.settle(input);
  }

  stopActive(): Promise<StopReport> {
    this.stopping = true;
    this.previewReaders.close();
    this.reasoningViewPages.close();
    this.network.stopAdmitting();
    this.scheduled.stopAdmitting();
    this.orchestration.stopAdmitting();
    this.sessions.stop();
    this.approvalReviewer?.stop();
    this.browserQueue.close('SERVICE_STOPPING');
    this.connectionProbes.stop();
    this.reasoningWakeups.clear();
    this.clusterSupervisor.stopAdmitting();
    this.changed();
    // The operation survives a caller deadline. Never overlap cancellation/reconciliation passes.
    this.stopPromise ??= this.stop().finally(() => {
      this.stopPromise = undefined;
    });
    return waitForShutdown(this.stopPromise);
  }
  private async stop(): Promise<StopReport> {
    // Signal PDF cancellation immediately, but one unconfirmed subsystem must not
    // prevent authoritative cancellation/abort of the remaining model tasks.
    const pdfStopped = observeSubsystem(this.pdfCoordinator.stop());
    const attachmentsStopped = observeSubsystem(this.attachmentCoordinator.stop());
    // Earlier metadata work either commits before this barrier or observes SERVICE_STOPPING.
    await Promise.allSettled([
      ...this.pendingMutations,
      this.workspaceLanguage.close(),
      this.workspaceSandbox.close(),
      ...this.inboxPumps.values(),
      this.scheduled.drain(),
      this.network.drain(),
      this.sessions.drain(),
    ]);
    const preserved = await this.orchestration.suspend();
    // Shutdown inventory must remain available even if a completed task's artifact is corrupt.
    const inventory = await this.client.request<StopState>('control.stopState');
    const taskIds = await stopInventory(inventory, preserved, {
      suspend: (id) => {
        this.aborts.get(id)?.controller.abort();
        this.clusterSupervisor.abortThrough(id, Infinity, true);
      },
      stopChat: async (taskId, { runId, ownerEpoch }) => {
        const input = {
          taskId,
          expectedRunId: runId,
          expectedOwnerEpoch: ownerEpoch,
          action: 'INTERRUPT' as const,
        };
        await this.client.request('control.userShutdown', {
          ...this.identity('control.userShutdown', input, randomUUID()),
          input,
        });
        this.abortUserRun(input);
      },
      cancel: (id) =>
        this.taskMutation(
          'desktop.cancelTask',
          id,
          this.identity('desktop.cancelTask', id, randomUUID()),
          true,
        ),
      abortCancelled: async (id) =>
        this.abortCommitted('desktop.cancelTask', await this.client.view(id)),
    });
    await this.drain();
    // A launch may have committed after admission closed and therefore never
    // entered jobs. Its task was included in the inventory; settle its schedule too.
    for (const taskId of [...this.scheduledByTask.keys()])
      await this.finalizeScheduledRun(taskId).catch(() => {});
    if (this.scheduledByTask.size)
      throw new Error('STOP_UNCONFIRMED: scheduled run settlement is unconfirmed');
    await reconcileShutdownOperations(this.client, this.dataDir, taskIds, this.executionBackend);
    const { unresolvedOperationIds: unresolved } = await this.client.request<StopState>(
      'control.stopState',
      { preservedTaskIds: [...preserved] },
    );
    confirmShutdown(unresolved, await pdfStopped, await attachmentsStopped);
    this.changed();
    return { stopped: true, taskIds };
  }
  private endpointRegistry: Record<DesktopEndpointMethod, EndpointHandler> | undefined;
  private endpointHandlers(): Record<DesktopEndpointMethod, EndpointHandler> {
    this.endpointRegistry ??= {
      'desktop.workspaceLanguage': (input) => this.workspaceLanguage.query(input),
      'desktop.workspaceSandboxRun': (input) => this.workspaceSandbox.run(input),
      ...this.browserEndpoints(),
      ...this.runtimeEndpoints(),
      ...this.userOpenEndpoints(),
      ...this.attachmentsEndpoints(),
      ...this.documentsEndpoints(),
      ...this.researchEndpoints(),
      ...this.reasoningEndpoints(),
      ...this.queriesEndpoints(),
      ...this.approvalEndpoints(),
      ...this.navigationEndpoints(),
      ...this.knowledgeEndpoints(),
      ...this.executionEndpoints(),
      ...this.readEndpoints(),
      ...this.scheduledEndpoints(),
      ...this.networkEndpoints(),
      ...this.hostExecEndpoints(),
      ...this.permissionsEndpoints(),
      ...this.workspaceEndpoints(),
      ...this.modelTaskEndpoints(),
      ...this.collaborationEndpoints(),
      ...this.userRunEndpoints(),
      ...this.userInboxEndpoints(),
      ...this.learningEndpoints(),
      ...this.connectionsEndpoints(),
    };
    return this.endpointRegistry;
  }
  private browserEndpoints() {
    return bindEndpoints(BrowserEndpoints, {
      browserClaim: this.browserClaim.bind(this),
      browserSettle: this.browserSettle.bind(this),
    });
  }
  private runtimeEndpoints() {
    const owner = this;
    return bindEndpoints(RuntimeEndpoints, {
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
      },
      changed: this.changed,
      clusterSupervisor: this.clusterSupervisor,
      continueArchitectureSwitch: this.continueArchitectureSwitch.bind(this),
      modelResources: this.modelResources,
    });
  }
  private userOpenEndpoints() {
    const owner = this;
    return bindEndpoints(UserOpenEndpoints, {
      invoke: this.invoke.bind(this),
      receipt: this.receipt.bind(this),
      identity: this.identity.bind(this),
      openedUserTask: this.openedUserTask.bind(this),
      scheduleUserTask: this.scheduleUserTask.bind(this),
      changed: this.changed,
      background: this.background,
      vault: this.vault,
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
      },
    });
  }
  private attachmentsEndpoints() {
    const owner = this;
    return bindEndpoints(AttachmentsEndpoints, {
      attachmentCoordinator: this.attachmentCoordinator,
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
      },
      receipt: this.receipt.bind(this),
      abortCommitted: this.abortCommitted.bind(this),
      changed: this.changed,
    });
  }
  private documentsEndpoints() {
    const owner = this;
    return bindEndpoints(DocumentsEndpoints, {
      pdfCoordinator: this.pdfCoordinator,
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
      },
    });
  }
  private researchEndpoints() {
    const owner = this;
    return bindEndpoints(ResearchEndpoints, {
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
      },
      receipt: this.receipt.bind(this),
      changed: this.changed,
    });
  }
  private reasoningEndpoints() {
    const owner = this;
    return bindEndpoints(ReasoningEndpoints, {
      viewPages: this.reasoningViewPages,
      invokeView: (method, input, mutationId) =>
        this.handle(method, input, mutationId) as Promise<UserReasoningView>,
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
      },
      receipt: this.receipt.bind(this),
      afterReasoningPolicy: this.afterReasoningPolicy.bind(this),
      changed: this.changed,
      reasoningPreflight: this.reasoningPreflight.bind(this),
      afterReasoningMutation: this.afterReasoningMutation.bind(this),
    });
  }
  private queriesEndpoints() {
    const owner = this;
    return bindEndpoints(QueriesEndpoints, {
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
      },
    });
  }
  private reviewerScheduling() {
    return {
      client: this.client,
      canScheduleReviewer: (id: string) => this.background && !this.stopping && !this.jobs.has(id),
      scheduleUserTask: this.scheduleUserTask.bind(this),
    };
  }
  private approvalEndpoints() {
    return bindEndpoints(ApprovalEndpoints, {
      ...this.reviewerScheduling(),
      receipt: this.receipt.bind(this),
      wakeApprovedWork: this.wakeApprovedWork.bind(this),
      changed: this.changed,
      afterUserApproval: this.afterUserApproval.bind(this),
      requireNative: () => {
        this.running();
        if (!this.background) throw new Error('NATIVE_MODEL_BOUNDARY_REQUIRED');
      },
      protectedCredentials: this.vault.available.bind(this.vault),
      activateReviewer: () => this.approvalReviewer?.start(),
    });
  }
  private navigationEndpoints() {
    return bindEndpoints(NavigationEndpoints, {
      client: this.client,
      changed: this.changed,
    });
  }
  private knowledgeEndpoints() {
    return bindEndpoints(KnowledgeEndpoints, {
      client: this.client,
      knowledgeImports: this.knowledgeImports,
      dataDir: this.dataDir,
      running: this.running.bind(this),
      changed: this.changed,
      receipt: this.receipt.bind(this),
      abortCommitted: this.abortCommitted.bind(this),
    });
  }
  private executionEndpoints() {
    return bindEndpoints(ExecutionEndpoints, {
      executionBackend: this.executionBackend,
      client: this.client,
      background: this.background,
      receipt: this.receipt.bind(this),
      abortCommitted: this.abortCommitted.bind(this),
      scheduleExecutionReconciliation: this.scheduleExecutionReconciliation.bind(this),
      changed: this.changed,
    });
  }
  private readEndpoints() {
    const owner = this;
    return bindEndpoints(ReadEndpoints, {
      client: this.client,
      get credentialSupport() {
        return owner.credentialSupport;
      },
      set credentialSupport(value: boolean | undefined) {
        owner.credentialSupport = value;
      },
      background: this.background,
      injectedProtector: this.injectedProtector,
      vault: this.vault,
      get stopping() {
        return owner.stopping;
      },
      readDesktop: this.readDesktop.bind(this),
      readAssistantPreview: (input) => {
        if (input.waitMs) this.running();
        return this.previewReaders.read(input, () =>
          this.stopping ? null : readExecutionPreview(this.aborts.get(input.taskId), input),
        );
      },
      running: this.running.bind(this),
      changed: this.changed,
    });
  }
  private scheduledEndpoints() {
    const owner = this;
    return bindEndpoints(ScheduledEndpoints, {
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
      },
      changed: this.changed,
      mutateScheduled: this.mutateScheduled.bind(this),
      background: this.background,
      scheduled: this.scheduled,
    });
  }
  private networkEndpoints() {
    const owner = this;
    return bindEndpoints(NetworkEndpoints, {
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
      },
      network: this.network,
      changed: this.changed,
    });
  }
  private hostExecEndpoints() {
    const owner = this;
    return bindEndpoints(HostExecEndpoints, {
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
      },
      changed: this.changed,
      receipt: this.receipt.bind(this),
    });
  }
  private permissionsEndpoints() {
    const owner = this;
    return bindEndpoints(PermissionsEndpoints, {
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
      },
      receipt: this.receipt.bind(this),
      changed: this.changed,
    });
  }
  private workspaceEndpoints() {
    const owner = this;
    return bindEndpoints(WorkspaceEndpoints, {
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
      },
      receipt: this.receipt.bind(this),
      changed: this.changed,
      projectImports: this.projectImports,
      dataDir: this.dataDir,
      running: this.running.bind(this),
      abortCommitted: this.abortCommitted.bind(this),
    });
  }
  private modelTaskEndpoints() {
    const owner = this;
    return bindEndpoints(ModelTaskEndpoints, {
      running: this.running.bind(this),
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
        get view() {
          return owner.client.view.bind(owner.client);
        },
      },
      changed: this.changed,
      jobs: this.jobs,
      background: this.background,
      startTask: this.startTask.bind(this),
      taskMutation: this.taskMutation.bind(this),
    });
  }
  private collaborationEndpoints() {
    const owner = this;
    return bindEndpoints(CollaborationEndpoints, {
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
      },
      jobs: this.jobs,
      changed: this.changed,
      clusterSupervisor: this.clusterSupervisor,
    });
  }
  private userRunEndpoints() {
    const owner = this;
    return bindEndpoints(UserRunEndpoints, {
      jobs: this.jobs,
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
        get view() {
          return owner.client.view.bind(owner.client);
        },
      },
      changed: this.changed,
      receipt: this.receipt.bind(this),
      userPreflight: this.userPreflight.bind(this),
      background: this.background,
      running: this.running.bind(this),
      scheduleUserTask: this.scheduleUserTask.bind(this),
      abortCommitted: this.abortCommitted.bind(this),
      scheduleMemoryMaintenance: this.scheduleMemoryMaintenance.bind(this),
      reconcileTask: (taskId: string) =>
        reconcileUserTask(this.client, this.dataDir, taskId, {
          executionBackend: this.executionBackend,
        }),
    });
  }
  private userInboxEndpoints() {
    const owner = this;
    return bindEndpoints(UserInboxEndpoints, {
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
      },
      userPreflight: this.userPreflight.bind(this),
      receipt: this.receipt.bind(this),
      afterUserSubmission: this.afterUserSubmission.bind(this),
      changed: this.changed,
      scheduleUserTask: this.scheduleUserTask.bind(this),
      pumpUserInbox: this.pumpUserInbox.bind(this),
      afterUserStop: this.afterUserStop.bind(this),
    });
  }
  private learningEndpoints() {
    const owner = this;
    return bindEndpoints(LearningEndpoints, {
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
      },
      changed: this.changed,
      maintainMemory: this.maintainMemory.bind(this),
    });
  }
  private connectionsEndpoints() {
    const owner = this;
    return bindEndpoints(ConnectionsEndpoints, {
      client: {
        get request() {
          return owner.client.request.bind(owner.client);
        },
      },
      connectionProbes: this.connectionProbes,
      background: this.background,
      injectedProtector: this.injectedProtector,
      vault: this.vault,
      running: this.running.bind(this),
      removeUnusedCredential: this.removeUnusedCredential.bind(this),
      changed: this.changed,
      receipt: this.receipt.bind(this),
    });
  }
  private async maintainMemory(taskId: string): Promise<void> {
    await runMemoryMaintenance(this.client, this.dataDir, taskId, {
      credential: this.requestCredential,
      ...(this.options.modelFetch ? { fetch: this.options.modelFetch } : {}),
    });
  }
}
