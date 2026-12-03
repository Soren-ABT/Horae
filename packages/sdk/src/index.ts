import type {
  ApprovalReview,
  ApprovalReviewerPolicy,
  ConfigureApprovalReviewer,
  ConfigureWebSearch,
  DecideSessionApproval,
  ForkSession,
  ForkLatestSession,
  GoalCommand,
  GoalReply,
  IdleTicketCommand,
  IdleTicketReply,
  WorkboardCommand,
  WorkboardReply,
  TeamCommand,
  TeamReply,
  WorkflowCommand,
  WorkflowReply,
  WorkflowRunView,
  EnableNetworkInput,
  ImportSessionArchive,
  HistoryImport,
  HistoryImportReport,
  HistoryAttachmentData,
  HistoryAttachmentPage,
  CompanionAdminCommand,
  CompanionAdminReply,
  GatewayAdminCommand,
  GatewayAdminReply,
  LocationCommand,
  LocationReply,
  SessionExecutionCommand,
  SessionExecutionReply,
  McpServerRevision,
  McpServerView,
  McpTaskGrant,
  McpGrantChange,
  McpAuthorizationView,
  McpAppSession,
  OpenMcpApp,
  ExtensionCommand,
  ExtensionReply,
  SkillCommand,
  SkillReply,
  ReviewCommand,
  ReviewReply,
  ManageModelResources,
  ManageModelResourcesReply,
  VideoManifest,
  VideoUpload,
  NativeSandboxQuery,
  NativeSandboxResult,
  OpenTerminal,
  RewindSession,
  RewindSessionFiles,
  ResumeSessionRun,
  RevokeNetworkInput,
  RunRef,
  SaveMcpServer,
  RequestApprovalReview,
  SessionApprovalPage,
  SessionArchive,
  SessionCheckpointPage,
  SessionFileRewindResult,
  SessionRewindResult,
  SessionInfo,
  SessionListOptions,
  SessionListPage,
  RenameSession,
  RenameSessionResult,
  SessionMessageOptions,
  SessionMessagePage,
  SessionRunResult,
  SessionStreamEvent,
  SessionSubmission,
  SessionToolApproval,
  StartSession,
  StopSessionRun,
  SubmitSessionMessage,
  TerminalAttachment,
  TerminalGrant,
  TerminalOutput,
  TerminalRef,
  TerminalSize,
  TerminalView,
  UserNetworkView,
  WebSearchSettings,
  WorkspaceLanguageQuery,
  WorkspaceLanguageResult,
} from '../../contracts/src/session-api.js';
import type { WorkspaceWatchEvent } from '../../contracts/src/workspace-watch.js';
import type {
  SessionBundleImportOptions,
  SessionBundleManifest,
} from '../../contracts/src/session-bundle.js';
import { SESSION_BUNDLE_MEDIA_TYPE } from '../../contracts/src/session-bundle-format.js';

import { HoraeApiError, protocolError } from './api-error.js';
import { readEventStream } from './event-stream.js';
export { HoraeApiError };

export type * from '../../contracts/src/session-api.js';
export type {
  WorkspaceFileChange,
  WorkspaceWatchEvent,
} from '../../contracts/src/workspace-watch.js';
export type {
  SessionBundleImportOptions,
  SessionBundleManifest,
  SessionExecutionSource,
} from '../../contracts/src/session-bundle.js';

export interface HoraeClientOptions {
  server: string;
  token: string;
  fetch?: typeof globalThis.fetch;
}

const sessionPath = (id: string) => `/v1/sessions/${encodeURIComponent(id)}`;
const runPath = (ref: RunRef) =>
  `${sessionPath(ref.sessionId)}/runs/${encodeURIComponent(ref.runId)}`;

const terminalsPath = (id: string) => `${sessionPath(id)}/terminals`;
const terminalPath = (ref: TerminalRef) =>
  `${terminalsPath(ref.sessionId)}/${encodeURIComponent(ref.terminalId)}`;

function pollingDelay(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function controlOrigin(server: string) {
  const url = new URL(server);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))
  )
    throw new TypeError('Use an HTTPS origin or an HTTP origin on 127.0.0.1.');
  return url.origin;
}

/** One authenticated client covers one Horae profile. */
export class HoraeClient {
  private readonly origin: string;
  private readonly send: typeof globalThis.fetch;
  readonly #authorization: string;

  constructor(options: HoraeClientOptions) {
    this.origin = controlOrigin(options.server);
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(options.token)) throw new TypeError('Invalid Horae token.');
    this.#authorization = `Bearer ${options.token}`;
    this.send = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  private async response(path: string, input?: unknown, signal?: AbortSignal): Promise<Response> {
    const reply = await this.send(this.origin + path, {
      method: input === undefined ? 'GET' : 'POST',
      headers: {
        authorization: this.#authorization,
        ...(input !== undefined && { 'content-type': 'application/json' }),
      },
      redirect: 'error',
      ...(input !== undefined && { body: JSON.stringify(input) }),
      ...(signal && { signal }),
    });
    return this.checkedResponse(reply);
  }

  private async checkedResponse(reply: Response): Promise<Response> {
    if (!reply.ok) {
      const body = (await reply.json().catch(() => null)) as {
        error?: { code?: string; message?: string };
      } | null;
      throw new HoraeApiError(
        reply.status,
        body?.error?.code ?? 'HTTP_ERROR',
        body?.error?.message ?? `Horae returned HTTP ${reply.status}.`,
      );
    }
    return reply;
  }

  private async request<T>(path: string, input?: unknown, signal?: AbortSignal): Promise<T> {
    const reply = await this.response(path, input, signal);
    return (reply.status === 204 ? undefined : await reply.json()) as T;
  }

  start(input: StartSession, signal?: AbortSignal): Promise<RunRef> {
    return this.request('/v1/sessions', input, signal);
  }

  session(id: string, signal?: AbortSignal): Promise<SessionInfo> {
    return this.request(sessionPath(id), undefined, signal);
  }

  sessionByName(title: string, signal?: AbortSignal): Promise<SessionInfo> {
    return this.request('/v1/sessions?' + new URLSearchParams({ name: title }), undefined, signal);
  }

  renameSession(
    id: string,
    input: RenameSession,
    signal?: AbortSignal,
  ): Promise<RenameSessionResult> {
    return this.request(sessionPath(id) + '/rename', input, signal);
  }

  listSessions(options: SessionListOptions = {}, signal?: AbortSignal): Promise<SessionListPage> {
    const params = new URLSearchParams();
    if (options.query !== undefined) params.set('query', options.query);
    if (options.archived !== undefined) params.set('archived', options.archived);
    if (options.projectId !== undefined) params.set('projectId', options.projectId ?? '');
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.cursor !== undefined) params.set('cursor', options.cursor);
    return this.request('/v1/sessions' + (params.size ? '?' + params : ''), undefined, signal);
  }

  getSessionMessages(
    id: string,
    options: SessionMessageOptions = {},
    signal?: AbortSignal,
  ): Promise<SessionMessagePage> {
    const params = new URLSearchParams();
    if (options.afterSequence !== undefined) params.set('after', String(options.afterSequence));
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.cursor !== undefined) params.set('cursor', options.cursor);
    return this.request(
      sessionPath(id) + '/messages' + (params.size ? '?' + params : ''),
      undefined,
      signal,
    );
  }

  webSearchSettings(signal?: AbortSignal): Promise<WebSearchSettings> {
    return this.request('/v1/integrations/web-search', undefined, signal);
  }

  configureWebSearch(input: ConfigureWebSearch, signal?: AbortSignal): Promise<WebSearchSettings> {
    return this.request('/v1/integrations/web-search', input, signal);
  }

  goal<C extends GoalCommand>(input: C, signal?: AbortSignal): Promise<GoalReply<C>> {
    return this.request('/v1/orchestration/goal', input, signal);
  }

  idleTicket<C extends IdleTicketCommand>(
    input: C,
    signal?: AbortSignal,
  ): Promise<IdleTicketReply<C>> {
    return this.request('/v1/orchestration/idle', input, signal);
  }

  workboard<C extends WorkboardCommand>(
    input: C,
    signal?: AbortSignal,
  ): Promise<WorkboardReply<C>> {
    return this.request('/v1/orchestration/board', input, signal);
  }

  team<C extends TeamCommand>(input: C, signal?: AbortSignal): Promise<TeamReply<C>> {
    return this.request('/v1/orchestration/team', input, signal);
  }

  workflow<C extends WorkflowCommand>(input: C, signal?: AbortSignal): Promise<WorkflowReply<C>> {
    return this.request('/v1/orchestration/workflow', input, signal);
  }

  async waitWorkflow(runId: string, signal?: AbortSignal): Promise<WorkflowRunView> {
    for (;;) {
      const run = await this.workflow({ action: 'get', runId }, signal);
      if (!['RUNNING', 'CANCELLING'].includes(run.state)) return run;
      await pollingDelay(250, signal);
    }
  }

  mcpServers(signal?: AbortSignal): Promise<McpServerView[]> {
    return this.request('/v1/integrations/mcp', undefined, signal);
  }

  mcpServer(serverId: string, signal?: AbortSignal): Promise<McpServerView> {
    return this.request('/v1/integrations/mcp/' + encodeURIComponent(serverId), undefined, signal);
  }

  mcpTaskGrants(taskId: string, signal?: AbortSignal): Promise<McpTaskGrant[]> {
    return this.request(sessionPath(taskId) + '/mcp', undefined, signal);
  }

  changeMcpGrant(input: McpGrantChange, signal?: AbortSignal): Promise<McpTaskGrant> {
    const { taskId, ...fields } = input;
    return this.request(sessionPath(taskId) + '/mcp', fields, signal);
  }

  saveMcpServer(input: SaveMcpServer, signal?: AbortSignal): Promise<McpServerView> {
    return this.request('/v1/integrations/mcp', input, signal);
  }

  mcpAuthorization(serverId: string, signal?: AbortSignal): Promise<McpAuthorizationView | null> {
    return this.request(
      '/v1/integrations/mcp/' + encodeURIComponent(serverId) + '/authorization',
      undefined,
      signal,
    );
  }

  openMcpApp(input: OpenMcpApp, signal?: AbortSignal): Promise<McpAppSession> {
    return this.request('/v1/integrations/mcp-apps', input, signal);
  }

  manageExtensions(input: ExtensionCommand, signal?: AbortSignal): Promise<ExtensionReply> {
    return this.request('/v1/integrations/extensions', input, signal);
  }

  manageSkills(input: SkillCommand, signal?: AbortSignal): Promise<SkillReply> {
    return this.request('/v1/integrations/skills', input, signal);
  }

  review(input: ReviewCommand, signal?: AbortSignal): Promise<ReviewReply> {
    return this.request('/v1/integrations/reviews', input, signal);
  }

  manageModels(
    input: ManageModelResources,
    signal?: AbortSignal,
  ): Promise<ManageModelResourcesReply> {
    return this.request('/v1/integrations/models', input, signal);
  }

  stageVideo(input: VideoUpload, signal?: AbortSignal): Promise<VideoManifest> {
    return this.request('/v1/integrations/video', input, signal);
  }

  closeMcpApp(appId: string, signal?: AbortSignal): Promise<{ closed: boolean }> {
    return this.request(
      '/v1/integrations/mcp-apps/' + encodeURIComponent(appId) + '/close',
      {},
      signal,
    );
  }

  authorizeMcpServer(
    { serverId, expectedRevision }: McpServerRevision,
    signal?: AbortSignal,
  ): Promise<McpAuthorizationView> {
    return this.request(
      '/v1/integrations/mcp/' + encodeURIComponent(serverId) + '/authorization',
      { expectedRevision },
      signal,
    );
  }

  cancelMcpAuthorization(
    serverId: string,
    attemptId: string,
    signal?: AbortSignal,
  ): Promise<McpAuthorizationView> {
    return this.request(
      '/v1/integrations/mcp/' + encodeURIComponent(serverId) + '/authorization/cancel',
      { attemptId },
      signal,
    );
  }

  refreshMcpServer(input: McpServerRevision, signal?: AbortSignal): Promise<McpServerView> {
    return this.changeMcpServer('refresh', input, signal);
  }

  disableMcpServer(input: McpServerRevision, signal?: AbortSignal): Promise<McpServerView> {
    return this.changeMcpServer('disable', input, signal);
  }

  private changeMcpServer(
    action: 'refresh' | 'disable',
    { serverId, expectedRevision }: McpServerRevision,
    signal?: AbortSignal,
  ): Promise<McpServerView> {
    return this.request(
      '/v1/integrations/mcp/' + encodeURIComponent(serverId) + '/' + action,
      { expectedRevision },
      signal,
    );
  }

  network(id: string, signal?: AbortSignal): Promise<UserNetworkView> {
    return this.request(sessionPath(id) + '/network', undefined, signal);
  }

  grantNetwork(
    id: string,
    input: Omit<EnableNetworkInput, 'taskId'>,
    signal?: AbortSignal,
  ): Promise<UserNetworkView> {
    return this.request(sessionPath(id) + '/network/grant', input, signal);
  }

  revokeNetwork(
    id: string,
    input: Omit<RevokeNetworkInput, 'taskId'>,
    signal?: AbortSignal,
  ): Promise<UserNetworkView> {
    return this.request(sessionPath(id) + '/network/revoke', input, signal);
  }

  workspaceLanguage(
    id: string,
    input: WorkspaceLanguageQuery,
    signal?: AbortSignal,
  ): Promise<WorkspaceLanguageResult> {
    return this.request(`${sessionPath(id)}/language`, input, signal);
  }

  runSandbox(
    id: string,
    input: NativeSandboxQuery,
    signal?: AbortSignal,
  ): Promise<NativeSandboxResult> {
    return this.request(`${sessionPath(id)}/sandbox/run`, input, signal);
  }

  submit(
    id: string,
    input: SubmitSessionMessage,
    signal?: AbortSignal,
  ): Promise<SessionSubmission> {
    return this.request(`${sessionPath(id)}/messages`, input, signal);
  }

  async submission(
    id: string,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<SessionSubmission> {
    const receipt = await this.request<SessionSubmission>(
      `${sessionPath(id)}/submissions/${encodeURIComponent(requestId)}`,
      undefined,
      signal,
    );
    if (receipt?.sessionId !== id || receipt.requestId !== requestId)
      throw protocolError('The submission response belongs to a different request or session.');
    return receipt;
  }

  /** Wait until a submission is applied, rejected, or needs an external decision. */
  async waitForSubmission(
    id: string,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<SessionSubmission> {
    let pause = 50;
    for (;;) {
      signal?.throwIfAborted();
      const receipt = await this.submission(id, requestId, signal);
      if (receipt.status !== 'RECEIVED' && receipt.status !== 'QUEUED') return receipt;
      if (receipt.waitingFor) return receipt;
      if (receipt.waitingFor === undefined) {
        // Older controllers publish the run and receipt on separate endpoints.
        // A follow-up can be applied between reads, including just before a pause.
        const { run } = await this.session(id, signal);
        if (
          run?.outcome === 'WAITING_APPROVAL' ||
          run?.outcome === 'PAUSED' ||
          (run?.outcome === 'CANCELLED' && run.reason === 'USER_INTERRUPTED')
        )
          return this.submission(id, requestId, signal);
      }
      await pollingDelay(pause, signal);
      pause = Math.min(pause * 2, 1000);
    }
  }

  stop(ref: RunRef, input: StopSessionRun, signal?: AbortSignal): Promise<void> {
    return this.request(`${runPath(ref)}/stop`, input, signal);
  }

  resume(ref: RunRef, input: ResumeSessionRun, signal?: AbortSignal): Promise<void> {
    return this.request(`${runPath(ref)}/resume`, input, signal);
  }

  fork(
    id: string,
    input: ForkSession | ForkLatestSession,
    signal?: AbortSignal,
  ): Promise<{ sessionId: string }> {
    return this.request(`${sessionPath(id)}/fork`, input, signal);
  }

  archive(id: string, signal?: AbortSignal): Promise<SessionArchive> {
    return this.request(`${sessionPath(id)}/archive`, undefined, signal);
  }

  bundleManifest(id: string, signal?: AbortSignal): Promise<SessionBundleManifest> {
    return this.request(`${sessionPath(id)}/bundle/manifest`, undefined, signal);
  }

  async exportBundle(id: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const reply = await this.response(`${sessionPath(id)}/bundle`, undefined, signal);
    if (!reply.body) throw protocolError('The bundle response has no body.');
    return reply.body;
  }

  async bundleArtifact(
    id: string,
    hash: string,
    signal?: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>> {
    const reply = await this.response(
      `${sessionPath(id)}/bundle/artifacts/${encodeURIComponent(hash)}`,
      undefined,
      signal,
    );
    if (!reply.body) throw protocolError('The artifact response has no body.');
    return reply.body;
  }

  async importBundle(
    input: SessionBundleImportOptions,
    bundle: BodyInit,
    signal?: AbortSignal,
  ): Promise<{ sessionId: string }> {
    const query = new URLSearchParams({ requestId: input.requestId });
    if (input.sessionId !== undefined) query.set('sessionId', input.sessionId);
    if (input.modelEntryId !== undefined) query.set('modelEntryId', input.modelEntryId);
    const request: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: { authorization: this.#authorization, 'content-type': SESSION_BUNDLE_MEDIA_TYPE },
      body: bundle,
      duplex: 'half',
      redirect: 'error',
      ...(signal && { signal }),
    };
    const reply = await this.checkedResponse(
      await this.send(`${this.origin}/v1/sessions/import-bundle?${query}`, request),
    );
    return (await reply.json()) as { sessionId: string };
  }

  /** A new workspace.ready frame establishes a fresh baseline after reconnecting. */
  async *watchWorkspace(
    id: string,
    options: { path?: string; signal?: AbortSignal } = {},
  ): AsyncGenerator<WorkspaceWatchEvent> {
    const query = options.path === undefined ? '' : `?path=${encodeURIComponent(options.path)}`;
    const reply = await this.response(
      `${sessionPath(id)}/workspace-changes${query}`,
      undefined,
      options.signal,
    );
    yield* readEventStream<WorkspaceWatchEvent>(reply, 'workspace');
  }

  checkpoints(id: string, after?: number, signal?: AbortSignal): Promise<SessionCheckpointPage> {
    const query = after === undefined ? '' : `?after=${encodeURIComponent(after)}`;
    return this.request(`${sessionPath(id)}/checkpoints${query}`, undefined, signal);
  }

  rewindFiles(
    id: string,
    input: RewindSessionFiles,
    signal?: AbortSignal,
  ): Promise<SessionFileRewindResult> {
    return this.request(`${sessionPath(id)}/rewind-files`, input, signal);
  }

  rewind(id: string, input: RewindSession, signal?: AbortSignal): Promise<SessionRewindResult> {
    return this.request(`${sessionPath(id)}/rewind`, input, signal);
  }

  importArchive(input: ImportSessionArchive, signal?: AbortSignal): Promise<{ sessionId: string }> {
    return this.request('/v1/sessions/import', input, signal);
  }

  importHistory(input: HistoryImport, signal?: AbortSignal): Promise<HistoryImportReport> {
    return this.request('/v1/sessions/import-history', input, signal);
  }

  historyReport(sessionId: string, signal?: AbortSignal): Promise<HistoryImportReport> {
    return this.request(`${sessionPath(sessionId)}/history-import`, undefined, signal);
  }

  companion<C extends CompanionAdminCommand>(
    input: C,
    signal?: AbortSignal,
  ): Promise<CompanionAdminReply<C>> {
    return this.request('/v1/integrations/companion', input, signal);
  }

  gateway<C extends GatewayAdminCommand>(
    input: C,
    signal?: AbortSignal,
  ): Promise<GatewayAdminReply<C>> {
    return this.request('/v1/integrations/gateway', input, signal);
  }

  locations<C extends LocationCommand>(input: C, signal?: AbortSignal): Promise<LocationReply<C>> {
    return this.request('/v1/integrations/locations', input, signal);
  }

  execution<C extends SessionExecutionCommand>(
    taskId: string,
    input: C,
    signal?: AbortSignal,
  ): Promise<SessionExecutionReply<C>> {
    return this.request(`${sessionPath(taskId)}/execution`, input, signal);
  }

  async historyAttachment(
    sessionId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<HistoryAttachmentData> {
    const path = `${sessionPath(sessionId)}/history-attachments/${encodeURIComponent(attachmentId)}`;
    const page = (after: number) =>
      this.request<HistoryAttachmentPage>(`${path}?after=${after}`, undefined, signal);
    const first = await page(0);
    if (first.dataBase64 === null) return { attachment: first.attachment, dataBase64: null };
    const chunks = [first.dataBase64];
    let current = first;
    let offset = 0;
    while (current.nextOffset !== null) {
      if (current.nextOffset <= offset || current.nextOffset > (first.attachment.bytes ?? 0))
        throw protocolError('Invalid history attachment offset.');
      offset = current.nextOffset;
      current = await page(offset);
      if (
        current.dataBase64 === null ||
        current.attachment.artifactHash !== first.attachment.artifactHash
      )
        throw protocolError('History attachment changed during retrieval.');
      chunks.push(current.dataBase64);
    }
    return { attachment: first.attachment, dataBase64: chunks.join('') };
  }

  approvals(id: string, after = 0, signal?: AbortSignal): Promise<SessionApprovalPage> {
    return this.request(
      `${sessionPath(id)}/approvals?after=${encodeURIComponent(after)}`,
      undefined,
      signal,
    );
  }

  startApprovalReview(
    id: string,
    approvalId: string,
    input: RequestApprovalReview,
    signal?: AbortSignal,
  ): Promise<ApprovalReview> {
    return this.request(
      `${sessionPath(id)}/approvals/${encodeURIComponent(approvalId)}/review`,
      input,
      signal,
    );
  }

  approvalReview(id: string, approvalId: string, signal?: AbortSignal): Promise<ApprovalReview> {
    return this.request(
      `${sessionPath(id)}/approvals/${encodeURIComponent(approvalId)}/review`,
      undefined,
      signal,
    );
  }

  approvalReviewerPolicy(id: string, signal?: AbortSignal): Promise<ApprovalReviewerPolicy> {
    return this.request(`${sessionPath(id)}/approval-reviewer`, undefined, signal);
  }

  configureApprovalReviewer(
    id: string,
    input: ConfigureApprovalReviewer,
    signal?: AbortSignal,
  ): Promise<ApprovalReviewerPolicy> {
    return this.request(`${sessionPath(id)}/approval-reviewer`, input, signal);
  }

  decide(
    id: string,
    approvalId: string,
    input: DecideSessionApproval,
    signal?: AbortSignal,
  ): Promise<SessionToolApproval> {
    return this.request(
      `${sessionPath(id)}/approvals/${encodeURIComponent(approvalId)}/decision`,
      input,
      signal,
    );
  }

  result(ref: RunRef, signal?: AbortSignal): Promise<SessionRunResult> {
    return this.request(runPath(ref), undefined, signal);
  }

  terminalGrant(id: string, signal?: AbortSignal): Promise<TerminalGrant | null> {
    return this.request(`${terminalsPath(id)}/grant`, undefined, signal);
  }

  openTerminal(id: string, input: OpenTerminal, signal?: AbortSignal): Promise<TerminalView> {
    return this.request(terminalsPath(id), input, signal);
  }

  readTerminal(ref: TerminalRef, after = 0, signal?: AbortSignal): Promise<TerminalOutput> {
    return this.request(
      `${terminalPath(ref)}?after=${encodeURIComponent(after)}`,
      undefined,
      signal,
    );
  }

  attachTerminal(
    ref: TerminalRef,
    expectedOwnerRevision: number,
    signal?: AbortSignal,
  ): Promise<TerminalAttachment> {
    return this.request(`${terminalPath(ref)}/attach`, { expectedOwnerRevision }, signal);
  }

  writeTerminal(
    ref: TerminalRef,
    attachment: TerminalAttachment,
    sequence: number,
    text: string,
    signal?: AbortSignal,
  ): Promise<TerminalView> {
    return this.request(`${terminalPath(ref)}/write`, { ...attachment, sequence, text }, signal);
  }

  resizeTerminal(
    ref: TerminalRef,
    attachment: TerminalAttachment,
    size: TerminalSize,
    signal?: AbortSignal,
  ): Promise<TerminalView> {
    return this.request(`${terminalPath(ref)}/resize`, { ...attachment, ...size }, signal);
  }

  closeTerminal(
    ref: TerminalRef,
    attachment: TerminalAttachment,
    signal?: AbortSignal,
  ): Promise<TerminalView> {
    return this.request(`${terminalPath(ref)}/close`, attachment, signal);
  }

  /** Break iteration or abort the signal to detach. Only stop() changes execution state. */
  async *events(
    ref: RunRef,
    options: {
      after?: number;
      signal?: AbortSignal;
      /** Supply this only when retaining the matching preview prefix locally. */
      preview?: { operationId: string; nextSequence: number };
      /** Set false to subscribe only to durable events, run status and stream control frames. */
      includePreview?: boolean;
      /** Local receive time in Unix milliseconds, sampled after decoding the NDJSON frame. */
      onReceive?: (event: SessionStreamEvent, at: number) => void;
    } = {},
  ): AsyncGenerator<SessionStreamEvent> {
    const query = new URLSearchParams({ after: String(options.after ?? 0) });
    if (options.includePreview === false && options.preview)
      throw new HoraeApiError(
        400,
        'INVALID_CURSOR',
        'A preview cursor requires an enabled preview subscription.',
      );
    if (options.includePreview !== undefined)
      query.set('includePreview', options.includePreview ? '1' : '0');
    if (options.preview) {
      query.set('previewOperation', options.preview.operationId);
      query.set('afterPreview', String(options.preview.nextSequence));
    }
    const response = await this.response(
      `${runPath(ref)}/events?${query}`,
      undefined,
      options.signal,
    );
    yield* readEventStream(response, 'run', options.onReceive, options.includePreview);
  }
}
