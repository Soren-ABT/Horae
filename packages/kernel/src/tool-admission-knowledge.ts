import { randomUUID } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import {
  ToolCapabilityManifestSchema,
  USER_TASK_LIMITS,
  type UserToolRequest,
  type UserToolNextResult,
} from '../../contracts/src/user-task.js';
import type { KnowledgeToolCall } from '../../contracts/src/knowledge.js';
import type {
  ToolAdmissionRecords,
  ToolArtifacts,
  ToolAdmissionHost,
} from './tool-admission-ports.js';
import type { ToolAdmissionPolicy } from './tool-admission-policy.js';
import { knowledgeRanking } from './knowledge-state.js';
type KnowledgeAdmissionHost = Pick<
  ToolAdmissionHost,
  'knowledge' | 'stopUserRun' | 'save' | 'view'
>;
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
/** Frozen collection binding and one bounded read attempt; scoped policy stays with its owner. */
export class KnowledgeToolAdmission {
  constructor(
    private records: Pick<ToolAdmissionRecords, 'putRecord'>,
    private artifacts: Pick<ToolArtifacts, 'read'>,
    private host: KnowledgeAdmissionHost,
    private policy: ToolAdmissionPolicy,
  ) {}
  release(task: Task, request: UserToolRequest, recover: boolean): UserToolNextResult {
    const binding = this.host.knowledge().validateBinding(request.knowledge),
      call = request.call as KnowledgeToolCall;
    const capability = ToolCapabilityManifestSchema.parse(
      JSON.parse(this.artifacts.read(request.capabilityManifestHash).toString('utf8')),
    );
    const frozen =
      capability.knowledgeBindings ?? (capability.knowledge ? [capability.knowledge] : []);
    const expected = this.host
      .knowledge()
      .resolveTaskBinding(
        task.id,
        { collectionId: binding.collectionId, generationHash: binding.generationHash },
        call.name === 'knowledge.read' ? call.arguments.documentId : undefined,
        frozen,
      );
    if (
      capability.authorizationVersion !== task.authorizationVersion ||
      canonicalJson(expected) !== canonicalJson(binding) ||
      !capability.allowedTools.includes(call.name)
    )
      fail('TOOL_POLICY_DENIED', 'Frozen knowledge tool capability differs');
    if (recover) this.policy.abandonToolReservation(task.id, request);
    const bounds = this.host.knowledge().bounds(binding, call),
      budget = this.policy.toolBudget(task.id);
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
      this.host.stopUserRun(task, 'TOOL_QUOTA_EXHAUSTED', false);
      task.status = 'BLOCKED';
      task.stopReason = 'TOOL_QUOTA_EXHAUSTED';
      this.host.save(task, 'UserToolDenied', { requestId: request.id, reason: request.reason });
      return { view: this.host.view(task.id), released: false, request, descriptor: null };
    }
    budget.callsAllocated++;
    budget.resultBytesReserved += bounds.maxResultBytes;
    budget.scannedBytesReserved += bounds.maxScannedBytes;
    request.state = 'DISPATCHED';
    request.reason = null;
    request.attemptId = randomUUID();
    if (call.name === 'knowledge.search')
      request.knowledgeRanking ??= knowledgeRanking(task.mode, bounds.indexed);
    request.attempt++;
    request.dispatchedAt = new Date().toISOString();
    request.resultBytesReserved = bounds.maxResultBytes;
    request.scannedBytesReserved = bounds.maxScannedBytes;
    this.records.putRecord('user-tool-budget', task.id, budget);
    this.records.putRecord('user-tool-request', request.id, request);
    this.host.save(task, 'UserKnowledgeToolReleased', {
      requestId: request.id,
      attemptId: request.attemptId,
      name: call.name,
      ...binding,
    });
    return {
      view: this.host.view(task.id),
      released: true,
      request,
      descriptor: {
        requestId: request.id,
        attemptId: request.attemptId,
        argsHash: request.argsHash,
        knowledge: binding,
        call,
      },
    };
  }
}
