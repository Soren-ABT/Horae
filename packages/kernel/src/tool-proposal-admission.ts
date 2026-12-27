import { fileProposalRefusal } from './file-literal-admission.js';
import { createHash } from 'node:crypto';
import { rootRequestId } from './native-request-id.js';
import { refusedBatchKey, type RecordedCompletion } from './native-call-plan.js';
import type { ReadLoopRefusal } from './read-loop-recovery.js';
import { logicalNativeToolName } from './tool-registry.js';
import {
  advertisedNativeControls,
  isNativeControlName,
  permitsIssuedEdit,
  outsideIssuedTargets,
} from './native-tool-proposal.js';
import { evaluateToolRules } from './tool-rule-state.js';
import { allowedWebSearch } from './web-search-state.js';
import { currentMcpBinding, hasModelMcpTool } from './mcp-task-grants.js';
import { canonicalJson, type Task, type ModelExecutionRecord } from '../../contracts/src/index.js';
import {
  ToolCapabilityManifestSchema,
  WorkProposalSchema,
  type UserToolRequest,
  type UserTurnRecord,
  type WorkProposal,
  type UserProjectGrant,
  type UserWorkspace,
} from '../../contracts/src/user-task.js';
import type { NetSearchInput } from '../../contracts/src/net.js';
import { dialogueSearchFrameCurrent } from './reasoning-dialogue-search.js';
import { isObjectTool } from '../../contracts/src/objects.js';
import type { KnowledgeBinding, KnowledgeToolCall } from '../../contracts/src/knowledge.js';
import type { ResearchBinding } from '../../contracts/src/research-tool.js';
import type { ToolCapabilityManifest } from '../../contracts/src/user-task.js';
import type { WorkspaceRevision } from '../../contracts/src/workspace.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { KnowledgeAuthority } from './knowledge-state.js';
type ToolLoopRefusal = ReadLoopRefusal | 'EDIT_LOOP_STALLED';
const EXTERNAL_SOURCES: Readonly<Record<string, string>> = {
  'agent.delegate': 'subagent',
  'browser.control': 'browser',
  'net.search': 'web-search',
};
function refusalReason(veto: boolean, outsideTargets: boolean) {
  if (veto) return 'TOOL_RULE_VETO';
  if (outsideTargets) return 'FILE_OUTSIDE_REQUESTED_TARGETS';
  return 'TOOL_POLICY_DENIED';
}
interface ProposalRecords extends Pick<Store, 'appendEvent' | 'recordsForTask' | 'getRecord'> {
  putRecord(kind: 'user-tool-request', id: string, value: UserToolRequest): void;
}
export interface ToolProposalFacts {
  nativeCompletionHash?: string;
  candidateArtifactHash?: string;
}
export interface ToolProposalHost {
  projectGrant(taskId: string): UserProjectGrant | null;
  workspace(taskId: string): UserWorkspace | null;
  workspaceRevision(hash: string): WorkspaceRevision;
  researchBinding(taskId: string): ResearchBinding | undefined;
  resolveKnowledge: KnowledgeAuthority['resolveTaskBinding'];
  knowledgeAuthorized(taskId: string, binding: KnowledgeBinding): boolean;
  ultra(taskId: string): boolean;
  modelExecution(taskId: string, operationId: string): ModelExecutionRecord | null;
  save(task: Task, type: string, detail: unknown): void;
}
/** Tool proposals become frozen QUEUED/FAILED records inside model-result settlement. */
export class ToolProposalAdmission {
  constructor(
    private records: ProposalRecords,
    private artifacts: Pick<ArtifactStore, 'read'>,
    private host: ToolProposalHost,
  ) {}
  recordNativeRefusals(
    task: Task,
    turn: UserTurnRecord,
    operationId: string,
    facts: ToolProposalFacts,
  ): string | undefined {
    if (facts.nativeCompletionHash && turn.capabilityManifestHash) {
      const capability = this.issuedManifest(turn.capabilityManifestHash);
      const completion = JSON.parse(
        this.artifacts.read(facts.nativeCompletionHash).toString('utf8'),
      ) as RecordedCompletion;
      const advertised = new Set([
        ...(capability.advertisedTools ?? capability.allowedTools),
        'horae_tool',
      ]);
      if (completion.calls?.some((call) => isNativeControlName(call.name)))
        for (const name of advertisedNativeControls(
          this.host.modelExecution(task.id, operationId)?.request.native,
        ))
          advertised.add(name);
      const refused = [
        ...new Set(
          (completion.calls ?? [])
            .map((call) => (typeof call.name === 'string' ? logicalNativeToolName(call.name) : ''))
            .filter((name) => name !== '' && !advertised.has(name)),
        ),
      ].sort();
      if (refused.length)
        this.host.save(task, 'NativeToolRefused', { turnId: turn.id, operationId, tools: refused });
      if (turn.proposalKind === 'progress') return refusedBatchKey(completion, operationId);
    }
  }
  admit(
    task: Task,
    turn: UserTurnRecord,
    operationId: string,
    parsed: WorkProposal | null,
    facts: ToolProposalFacts,
    inspect?: (batch: readonly UserToolRequest[]) => ToolLoopRefusal | undefined,
  ): boolean | ToolLoopRefusal | 'FILE_TARGET_REJECTED' {
    if (parsed?.kind !== 'tool') return false;
    const calls = [parsed.tool!, ...(parsed.toolBatch ?? [])];
    const outOfScope =
      calls.some((c) => c.name === 'workspace.edit') &&
      outsideIssuedTargets(calls, this.host.modelExecution(task.id, operationId)?.request?.prompt);
    const batch = calls.map((toolCall, batchIndex) =>
      this.prepare(
        task,
        turn,
        operationId,
        parsed,
        facts,
        batchIndex,
        toolCall,
        false,
        outOfScope && toolCall.name === 'workspace.edit',
      ),
    );
    // A malformed or denied sibling must keep its original policy outcome.
    // Decide on the entire batch before any individual request is queued.
    const rejected = batch.some((r) => r.state !== 'QUEUED');
    const fileRefusal =
      !rejected &&
      calls.some((c) => c.name === 'workspace.edit') &&
      fileProposalRefusal(
        this.records,
        this.artifacts,
        task,
        batch,
        this.host.modelExecution(task.id, operationId)?.request?.prompt,
      );
    const refusal = !rejected && !fileRefusal && inspect ? inspect(batch) : undefined;
    const reason = fileRefusal || refusal;
    for (const request of batch) {
      if (reason) {
        request.state = 'FAILED';
        request.reason = reason;
      } else if (rejected && request.state === 'QUEUED' && request.call.name === 'workspace.edit') {
        request.state = 'FAILED';
        request.reason = 'BATCH_ABORTED';
      }
      this.records.putRecord('user-tool-request', request.id, request);
    }
    if (
      fileRefusal ||
      (rejected && batch.every((r) => r.reason === 'FILE_OUTSIDE_REQUESTED_TARGETS'))
    )
      return 'FILE_TARGET_REJECTED';
    return refusal ?? rejected;
  }
  admitDialogueSearch(
    task: Task,
    turn: UserTurnRecord,
    facts: ToolProposalFacts,
    search: NetSearchInput,
  ): boolean {
    if (!facts.candidateArtifactHash || !dialogueSearchFrameCurrent(this.records, task, turn))
      return false;
    const proposal = WorkProposalSchema.parse({
      version: 1,
      kind: 'tool',
      message: 'Find public material for the current reasoning question.',
      frontier: { summary: 'Find public material.', nextSteps: [], unresolved: [] },
      tool: { name: 'net.search', arguments: search },
    });
    const request = this.prepare(
      task,
      turn,
      turn.operationId,
      proposal,
      facts,
      0,
      proposal.tool!,
      true,
    );
    this.records.putRecord('user-tool-request', request.id, request);
    return request.state === 'QUEUED';
  }
  private prepare(
    task: Task,
    turn: UserTurnRecord,
    operationId: string,
    parsed: WorkProposal,
    facts: ToolProposalFacts,
    batchIndex: number,
    toolCall: NonNullable<WorkProposal['tool']>,
    dialogueSearch = false,
    outsideTargets = false,
  ): UserToolRequest {
    const taskId = task.id;
    const grant = this.host.projectGrant(taskId);
    const workspace = this.host.workspace(taskId);
    const isWorkspace = toolCall.name.startsWith('workspace.');
    const isBrowser = toolCall.name === 'browser.control';
    const isWebSearch = toolCall.name === 'net.search';
    const webSearch = isWebSearch ? allowedWebSearch(this.records, task) : null;
    const isMcp = toolCall.name === 'mcp.call' || toolCall.name === 'mcp.catalog';
    const isDelegate = toolCall.name === 'agent.delegate';
    const externalSource = EXTERNAL_SOURCES[toolCall.name];
    const isObject = isObjectTool(toolCall.name);
    const isKnowledge = toolCall.name.startsWith('knowledge.');
    const isResearch = toolCall.name.startsWith('research.');
    const researchBinding = isResearch ? this.host.researchBinding(task.id) : undefined;
    const revision =
      isWorkspace && workspace ? this.host.workspaceRevision(workspace.revisionHash) : null;
    const execution = this.host.modelExecution(taskId, operationId);
    const capability = turn.capabilityManifestHash
      ? this.issuedManifest(turn.capabilityManifestHash)
      : null;
    const knowledgeBinding =
      isKnowledge && capability
        ? this.knowledgeBinding(
            taskId,
            parsed,
            batchIndex,
            toolCall as KnowledgeToolCall,
            capability,
          )
        : undefined;
    const mcpBinding = isMcp
      ? this.mcpBinding(taskId, toolCall.arguments.serverId, toolCall.arguments.tool, capability)
      : null;
    const id = rootRequestId(operationId, batchIndex);
    const evaluated = evaluateToolRules(this.records, task, id, toolCall, 'PROPOSAL');
    const { view: rules, outcome: hook } = evaluated;
    const policyAllowed =
      hook.decision !== 'VETO' &&
      permitsIssuedEdit(toolCall, execution?.request?.prompt) &&
      !(this.host.ultra(taskId) && ['workspace.edit', 'workspace.run'].includes(toolCall.name)) &&
      capability?.authorizationVersion === task.authorizationVersion &&
      (!capability.ruleFingerprint || capability.ruleFingerprint === rules.fingerprint) &&
      capability.allowedTools.includes(toolCall.name) &&
      (!capability.advertisedTools || capability.advertisedTools.includes(toolCall.name)) &&
      (isMcp || task.allowedCapabilities.includes(toolCall.name)) &&
      (isDelegate
        ? !turn.reasoning && !this.records.getRecord('subagent-child', task.id)
        : isMcp
          ? !!mcpBinding && !turn.reasoning && turn.collaboration?.phase !== 'REVIEW'
          : isBrowser || isWebSearch
            ? (!turn.reasoning || (isWebSearch && dialogueSearch)) &&
              (isBrowser ||
                (!!webSearch &&
                  capability.webSearchRevision === webSearch.profileRevision &&
                  turn.collaboration?.phase !== 'REVIEW'))
            : isObject
              ? !turn.reasoning && capability.allowedTools.includes(toolCall.name)
              : isResearch
                ? !!researchBinding &&
                  !turn.reasoning &&
                  turn.collaboration?.phase !== 'REVIEW' &&
                  canonicalJson(capability.research ?? null) === canonicalJson(researchBinding)
                : isKnowledge
                  ? !!knowledgeBinding && this.host.knowledgeAuthorized(task.id, knowledgeBinding)
                  : isWorkspace
                    ? workspace?.state === 'ACTIVE' &&
                      workspace.authorizationVersion === task.authorizationVersion &&
                      capability.workspaceId === workspace.id &&
                      capability.revisionHash === workspace.revisionHash
                    : grant?.state === 'ACTIVE' &&
                      grant.authorizationVersion === task.authorizationVersion &&
                      capability.snapshotId === grant.snapshotId &&
                      capability.manifestHash === grant.manifestHash);
    const allowed = policyAllowed && !outsideTargets;
    const request: UserToolRequest = {
      ...this.attribution(execution),
      id,
      batchIndex,
      ...(rules.layers.some((layer) => layer.revision > 0)
        ? { ruleFingerprint: rules.fingerprint }
        : {}),
      taskId,
      sourceTurnId: turn.id,
      sourceOperationId: operationId,
      sourceProposalHash: facts.candidateArtifactHash!,
      inputVersion: turn.inputVersion,
      contractVersion: turn.contractVersion,
      authorizationVersion: capability?.authorizationVersion ?? task.authorizationVersion,
      snapshotId:
        mcpBinding?.serverId ??
        externalSource ??
        (isResearch
          ? task.id
          : isKnowledge
            ? knowledgeBinding?.collectionId
            : isWorkspace
              ? revision?.project.id
              : grant?.snapshotId) ??
        'unbound',
      manifestHash:
        (externalSource || isMcp
          ? '0'.repeat(64)
          : isResearch
            ? researchBinding?.policyArtifactHash
            : isKnowledge
              ? knowledgeBinding?.generationHash
              : isWorkspace
                ? revision?.project.manifestHash
                : grant?.manifestHash) ?? '0'.repeat(64),
      ...(knowledgeBinding ? { knowledge: knowledgeBinding } : {}),
      ...(researchBinding ? { research: researchBinding } : {}),
      ...(webSearch ? { webSearchRevision: webSearch.profileRevision } : {}),
      ...(mcpBinding ? { mcpBinding } : {}),
      ...(isWorkspace && workspace
        ? {
            workspaceId: workspace.id,
            revisionHash: workspace.revisionHash,
            writtenBytesReserved: 0,
          }
        : {}),
      capabilityManifestHash: turn.capabilityManifestHash ?? '0'.repeat(64),
      call: toolCall,
      argsHash: createHash('sha256').update(canonicalJson(toolCall)).digest('hex'),
      state: allowed ? 'QUEUED' : 'FAILED',
      reason: allowed
        ? null
        : refusalReason(hook.decision === 'VETO', policyAllowed && outsideTargets),
      attemptId: null,
      attempt: 0,
      resultBytesReserved: 0,
      scannedBytesReserved: 0,
      resultArtifactHash: null,
      receiptArtifactHash: null,
      resultStatus: null,
      consumedByTurn: null,
    };
    return request;
  }

  private issuedManifest(hash: string) {
    return ToolCapabilityManifestSchema.parse(
      JSON.parse(this.artifacts.read(hash).toString('utf8')),
    );
  }

  private attribution(execution: ModelExecutionRecord | null) {
    return {
      ...(execution?.originRuntime ? { originRuntime: execution.originRuntime } : {}),
      ...(execution?.consumer ? { consumer: execution.consumer } : {}),
    };
  }

  private knowledgeBinding(
    taskId: string,
    proposal: WorkProposal,
    index: number,
    call: KnowledgeToolCall,
    capability: ToolCapabilityManifest,
  ): KnowledgeBinding | undefined {
    try {
      return this.host.resolveKnowledge(
        taskId,
        proposal.toolKnowledgeTargets?.[index] ?? proposal.knowledgeTarget,
        call.name === 'knowledge.read' ? call.arguments.documentId : undefined,
        capability.knowledgeBindings ?? (capability.knowledge ? [capability.knowledge] : []),
      );
    } catch {
      // Deny the proposal without rolling back settled model cost.
      return undefined;
    }
  }

  private mcpBinding(
    taskId: string,
    serverId: string,
    tool: string | undefined,
    capability: ToolCapabilityManifest | null,
  ) {
    const frozen = capability?.mcpBindings?.find((binding) => binding.serverId === serverId);
    return frozen &&
      hasModelMcpTool(this.records, frozen, tool) &&
      canonicalJson(currentMcpBinding(this.records, taskId, serverId)) === canonicalJson(frozen)
      ? frozen
      : null;
  }
}
