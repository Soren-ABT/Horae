import { randomUUID, createHash } from 'node:crypto';
import { HoraeError, canonicalJson, type Task, type Operation } from '../../contracts/src/index.js';
import type { Store } from '../../storage/src/index.js';
import {
  ToolCapabilityManifestSchema,
  WorkProposalSchema,
  USER_TASK_LIMITS,
  type UserToolRequest,
  type UserToolNextResult,
  type UserTurnRecord,
} from '../../contracts/src/user-task.js';
import {
  ResearchToolResultSchema,
  ResearchReadPageSchema,
  type ResearchBinding,
  type ResearchToolResult,
} from '../../contracts/src/research-tool.js';
import {
  RESEARCH_PDF_ORIGINAL_READ_LIMITS,
  type ResearchProvenance,
  type ResearchReadUsage,
} from '../../contracts/src/research.js';
import type { KnowledgeBinding, KnowledgeGeneration } from '../../contracts/src/knowledge.js';
import type { TaskView } from '../../contracts/src/task-view.js';
import type { ResearchAuthority } from './research-state.js';
import type { LocalToolArtifacts, LocalSettlementHost } from './local-tool-support.js';

export interface ResearchToolHost extends LocalSettlementHost {
  task(taskId: string): Task;
  view(taskId: string): TaskView;
  binding(taskId: string): ResearchBinding | undefined;
  operation(taskId: string, operationId: string): Operation;
  isClusterOperation(operationId: string): boolean;
  abandonReservation(taskId: string, request: UserToolRequest): void;
  stopRun(task: Task, reason: string, cancelAdmitted: boolean): void;
  research(): Pick<ResearchAuthority, 'read' | 'propose' | 'patch' | 'check'>;
  resetResolver(): void;
  usage(): ResearchReadUsage | undefined;
  knowledgeBindings(taskId: string): KnowledgeBinding[];
  loadKnowledge(binding: KnowledgeBinding): Pick<KnowledgeGeneration, 'documents'>;
}
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

/** Root-only synchronous research execution; source, budget and settlement stay atomic. */
export class ResearchToolAuthority {
  constructor(
    private records: Pick<Store, 'getRecord' | 'putRecord' | 'transaction'>,
    private artifacts: LocalToolArtifacts,
    private host: ResearchToolHost,
  ) {}
  checkScanReservation(task: Task): number {
    const pdf = this.host
      .knowledgeBindings(task.id)
      .some((binding) =>
        this.host
          .loadKnowledge(binding)
          .documents.some(
            (document) =>
              document.mediaType === 'application/pdf' &&
              (!binding.documentIds || binding.documentIds.includes(document.id)),
          ),
      );
    return 8 * 1024 * 1024 + (pdf ? RESEARCH_PDF_ORIGINAL_READ_LIMITS.bytes : 0);
  }
  private source(task: Task, request: UserToolRequest) {
    const call = request.call;
    const binding = this.host.binding(task.id);
    const capability = ToolCapabilityManifestSchema.parse(
      JSON.parse(this.artifacts.read(request.capabilityManifestHash, 65536).toString('utf8')),
    );
    const source = this.records.getRecord<UserTurnRecord>('user-turn', request.sourceTurnId);
    if (
      !binding ||
      !request.research ||
      !call.name.startsWith('research.') ||
      !source ||
      source.taskId !== task.id ||
      source.reasoning ||
      source.collaboration?.phase === 'REVIEW' ||
      this.host.isClusterOperation(request.sourceOperationId) ||
      capability.taskId !== task.id ||
      capability.turnId !== source.id ||
      capability.inputVersion !== task.inputVersion ||
      capability.contractVersion !== task.contractVersion ||
      capability.authorizationVersion !== task.authorizationVersion ||
      canonicalJson(capability.research ?? null) !== canonicalJson(binding) ||
      canonicalJson(request.research) !== canonicalJson(binding) ||
      !capability.allowedTools.includes(call.name)
    )
      fail('TOOL_POLICY_DENIED', 'Research tools require the current frozen root capability');
    const operation = this.host.operation(task.id, request.sourceOperationId);
    const proposal = WorkProposalSchema.parse(
      JSON.parse(this.artifacts.read(request.sourceProposalHash, 65536).toString('utf8')),
    );
    if (
      source.operationId !== request.sourceOperationId ||
      source.status !== 'SETTLED' ||
      source.responseArtifactHash !== request.sourceProposalHash ||
      operation.artifactHash !== request.sourceProposalHash ||
      operation.status !== 'SUCCEEDED' ||
      operation.actualCost === null ||
      operation.effectOutcome !== 'SUCCEEDED' ||
      operation.ownerEpoch !== task.ownerEpoch ||
      operation.authorizationVersion !== task.authorizationVersion ||
      operation.inputVersion !== task.inputVersion ||
      operation.contractVersion !== task.contractVersion ||
      proposal.kind !== 'tool' ||
      canonicalJson([proposal.tool, ...(proposal.toolBatch ?? [])][request.batchIndex ?? 0]) !==
        canonicalJson(call) ||
      createHash('sha256').update(canonicalJson(call)).digest('hex') !== request.argsHash
    )
      fail(
        'RESEARCH_PROPOSAL_MISMATCH',
        'The internal research request differs from its exact settled root proposal',
      );

    return { call, binding, source };
  }
  release(task: Task, request: UserToolRequest, recover: boolean): UserToolNextResult {
    const { call, binding, source } = this.source(task, request);
    if (recover) this.host.abandonReservation(task.id, request);
    const maxScannedBytes =
        call.name === 'research.check' ? this.checkScanReservation(task) : 8 * 1024 * 1024,
      maxResultBytes = 32768;
    const budget = this.host.budget(task.id);
    if (
      budget.callsAllocated >= USER_TASK_LIMITS.toolCalls ||
      budget.resultBytesUsed + budget.resultBytesReserved + maxResultBytes >
        USER_TASK_LIMITS.toolResultBytes ||
      budget.scannedBytesUsed + budget.scannedBytesReserved + maxScannedBytes >
        USER_TASK_LIMITS.toolScannedBytes
    ) {
      request.state = 'FAILED';
      request.reason = 'TOOL_QUOTA_EXHAUSTED';
      this.records.putRecord('user-tool-request', request.id, request);
      this.host.stopRun(task, request.reason, false);
      task.status = 'BLOCKED';
      task.stopReason = request.reason;
      this.host.save(task, 'UserToolDenied', { requestId: request.id, reason: request.reason });
      return { view: this.host.view(task.id), released: false, request, descriptor: null };
    }
    budget.callsAllocated++;
    budget.resultBytesReserved += maxResultBytes;
    budget.scannedBytesReserved += maxScannedBytes;
    request.state = 'DISPATCHED';
    request.reason = null;
    request.attemptId = randomUUID();
    request.attempt++;
    request.dispatchedAt = new Date().toISOString();
    request.resultBytesReserved = maxResultBytes;
    request.scannedBytesReserved = maxScannedBytes;
    this.records.putRecord('user-tool-budget', task.id, budget);
    this.records.putRecord('user-tool-request', request.id, request);

    const { result, usage } = this.execute(task, request, call, binding, source, maxResultBytes);
    return this.settle(task, request, call, binding, result, usage);
  }
  private execute(
    task: Task,
    request: UserToolRequest,
    call: UserToolRequest['call'],
    binding: ResearchBinding,
    source: UserTurnRecord,
    maxResultBytes: number,
  ) {
    const provenance: ResearchProvenance = {
      kind: 'ROOT_MODEL',
      turnId: source.id,
      operationId: source.operationId,
      toolRequestId: request.id,
    };
    this.host.resetResolver();
    let payload: ResearchToolResult['payload'];
    let status: ResearchToolResult['status'] = 'OK';
    try {
      payload = this.records.transaction(() => {
        const authority = this.host.research();
        const args = { ...call.arguments, taskId: task.id, expectedRevision: task.revision };
        if (call.name === 'research.read')
          return {
            kind: 'page' as const,
            page: ResearchReadPageSchema.parse(
              authority.read({ ...call.arguments, taskId: task.id }),
            ),
          };
        const result =
          call.name === 'research.propose'
            ? authority.propose(args, provenance)
            : call.name === 'research.patch'
              ? authority.patch(args, provenance)
              : call.name === 'research.check'
                ? authority.check(args, provenance)
                : fail('TOOL_POLICY_DENIED', 'Unknown internal research operation');
        if (call.name === 'research.check') {
          if (!result.check || !result.dossier)
            fail('RESEARCH_CHECK_MISSING', 'No check was recorded');
          return {
            kind: 'check' as const,
            checkId: result.check.id,
            checkArtifactHash: result.check.artifactHash,
            dossier: {
              id: result.dossier.id,
              revision: result.dossier.revision,
              artifactHash: result.dossier.artifactHash,
            },
            deliveryEligible: result.check.deliveryEligible,
            unknownCoverage: result.check.unknownCoverage,
            ...(result.claimReview ? { claimReview: result.claimReview } : {}),
          };
        }
        if (!result.dossier || (result.freshness !== 'CURRENT' && result.freshness !== 'STALE'))
          fail('RESEARCH_DOSSIER_MISSING', 'No intact dossier was recorded');
        return {
          kind: 'dossier' as const,
          dossier: {
            id: result.dossier.id,
            revision: result.dossier.revision,
            artifactHash: result.dossier.artifactHash,
          },
          freshness: result.freshness,
        };
      });
    } catch (error) {
      status = 'ERROR';
      payload = {
        kind: 'error',
        code: error instanceof HoraeError ? error.code : 'RESEARCH_HARNESS_ERROR',
        message:
          error instanceof HoraeError
            ? error.message.slice(0, 512)
            : 'The internal research operation could not be completed.',
      };
    }
    Object.assign(task, this.host.task(task.id));
    const usage = this.host.usage() ?? {
      scannedBytes: 0,
      physicalReads: 0,
    };
    let rawResult = { taskId: task.id, research: binding, status, ...usage, payload };
    // A page's own allocation excludes its tool envelope; trim whole records without clipping text.
    if (payload.kind === 'page') {
      while (
        Buffer.byteLength(canonicalJson(rawResult)) > maxResultBytes &&
        payload.page.items.length > 1
      ) {
        payload.page.items.pop();
        payload.page.nextOffset =
          (call.name === 'research.read' ? call.arguments.offset : 0) + payload.page.items.length;
      }
      if (Buffer.byteLength(canonicalJson(rawResult)) > maxResultBytes)
        rawResult = {
          ...rawResult,
          status: 'ERROR',
          payload: {
            kind: 'error',
            code: 'RESEARCH_READ_LIMIT',
            message: 'One complete record exceeds the tool response allocation.',
          },
        };
    }
    const result = ResearchToolResultSchema.parse(rawResult);

    return { result, usage };
  }
  private settle(
    task: Task,
    request: UserToolRequest,
    call: UserToolRequest['call'],
    binding: ResearchBinding,
    result: ResearchToolResult,
    usage: ResearchReadUsage,
  ): UserToolNextResult {
    const artifact = this.artifacts.put(canonicalJson(result));
    const settled = this.host.budget(task.id);
    settled.resultBytesReserved -= request.resultBytesReserved;
    settled.resultBytesUsed += artifact.size;
    settled.scannedBytesReserved -= request.scannedBytesReserved;
    const verifiedScans = result.scannedBytes + (result.pdfOriginalBytes ?? 0);
    if (verifiedScans > request.scannedBytesReserved)
      fail(
        'RESEARCH_CHECK_LIMIT',
        'Research verification exceeded its combined text and PDF allocation',
      );
    settled.scannedBytesUsed += verifiedScans;
    this.records.putRecord('user-tool-budget', task.id, settled);
    request.resultBytesReserved = 0;
    request.scannedBytesReserved = 0;
    request.resultArtifactHash = artifact.hash;
    request.resultStatus = result.status;
    request.receiptArtifactHash = this.artifacts.put(
      canonicalJson({
        version: 1,
        executorVersion: 'research-local-v1',
        requestId: request.id,
        attemptId: request.attemptId,
        argsHash: request.argsHash,
        research: binding,
        resultArtifactHash: artifact.hash,
      }),
    ).hash;
    request.state = result.status === 'OK' ? 'SUCCEEDED' : 'FAILED';
    request.reason = result.payload.kind === 'error' ? result.payload.code : null;
    this.records.putRecord('user-tool-request', request.id, request);
    const state = this.host.state(task.id);
    if (state.runId) {
      const run = this.host.run(state.runId, task.id);
      if (run.state === 'ACTIVE' && run.stepsAllocated >= run.maxSteps) {
        run.state = 'STOPPED';
        run.reason = 'STEP_LIMIT';
        task.status = 'READY';
        task.stopReason = 'STEP_LIMIT';
        this.records.putRecord('user-run', run.id, run);
      }
    }
    this.host.save(task, 'UserResearchToolSettled', {
      requestId: request.id,
      name: call.name,
      resultArtifactHash: artifact.hash,
      resultStatus: result.status,
      ...usage,
      externalEffect: false,
    });
    return { view: this.host.view(task.id), released: false, request, descriptor: null };
  }
}
