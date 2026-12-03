import { canonicalJson, type Task, type Operation } from '../../contracts/src/index.js';
import type { UserToolRequest, UserTurnRecord } from '../../contracts/src/user-task.js';
import { isObjectTool } from '../../contracts/src/objects.js';
import type {
  ToolAdmissionRecords,
  ToolArtifacts,
  ToolAdmissionHost,
} from './tool-admission-ports.js';
import type { ToolAdmissionPolicy } from './tool-admission-policy.js';
import { dialogueSearchTurn } from './reasoning-dialogue-search.js';
type VisibilityHost = Pick<
  ToolAdmissionHost,
  | 'researchBinding'
  | 'knowledge'
  | 'workspace'
  | 'workspaceObservation'
  | 'projectGrant'
  | 'userState'
>;
/** Disclosure and handoff rules are distinct from permission to release another effect. */
export class ToolResultVisibility {
  constructor(
    private records: Pick<ToolAdmissionRecords, 'getRecord'>,
    private artifacts: Pick<ToolArtifacts, 'read'>,
    private host: VisibilityHost,
    private policy: ToolAdmissionPolicy,
  ) {}
  toolResultDisclosed(request: UserToolRequest): boolean {
    if (!request.consumedByTurn) return false;
    const turn = this.records.getRecord<UserTurnRecord>('user-turn', request.consumedByTurn);
    const operation = turn
      ? this.records.getRecord<Operation>('operation', turn.operationId)
      : null;
    return (
      turn?.taskId === request.taskId &&
      !!operation &&
      ['DISPATCHED', 'SUCCEEDED', 'FAILED', 'UNKNOWN'].includes(operation.status)
    );
  }
  toolResultRequired(task: Task, request: UserToolRequest, priorContract = false): boolean {
    if (
      !request.resultArtifactHash ||
      !!dialogueSearchTurn(this.records, request) ||
      this.toolResultDisclosed(request) ||
      !['SUCCEEDED', 'FAILED'].includes(request.state) ||
      request.inputVersion !== task.inputVersion ||
      (priorContract
        ? request.contractVersion > task.contractVersion
        : request.contractVersion !== task.contractVersion) ||
      request.authorizationVersion !== task.authorizationVersion ||
      (!request.mcpBinding && !task.allowedCapabilities.includes(request.call.name))
    )
      return false;
    if (isObjectTool(request.call.name)) return this.policy.toolCurrent(task, request);
    if (request.call.name === 'net.search') return this.policy.toolCurrent(task, request);
    if (request.mcpBinding) return this.policy.toolCurrent(task, request);
    if (request.research)
      return (
        !priorContract &&
        canonicalJson(request.research) ===
          canonicalJson(this.host.researchBinding(task.id) ?? null)
      );
    if (request.knowledge) {
      return this.host.knowledge().bindingAuthorized(task.id, request.knowledge);
    }
    if (request.workspaceId) {
      const workspace = this.host.workspace(task.id);
      if (
        !workspace ||
        workspace.id !== request.workspaceId ||
        workspace.state !== 'ACTIVE' ||
        workspace.authorizationVersion !== task.authorizationVersion
      )
        return false;
      const result = this.host.workspaceObservation(
        request,
        JSON.parse(this.artifacts.read(request.resultArtifactHash).toString('utf8')),
      );
      const resultingRevision =
        result.payload.kind === 'edit' ? result.payload.nextRevisionHash : result.revisionHash;
      return workspace.revisionHash === resultingRevision;
    }
    if (request.call.name === 'browser.control' || request.call.name === 'agent.delegate')
      return (
        request.authorizationVersion === task.authorizationVersion &&
        task.allowedCapabilities.includes(request.call.name)
      );
    const grant = this.host.projectGrant(task.id);
    return (
      grant?.state === 'ACTIVE' &&
      grant.authorizationVersion === task.authorizationVersion &&
      grant.snapshotId === request.snapshotId &&
      grant.manifestHash === request.manifestHash
    );
  }
  toolResultDisclosable(task: Task, request: UserToolRequest): boolean {
    if (dialogueSearchTurn(this.records, request)) return false;
    if (request.call.name === 'net.search' && !this.policy.toolCurrent(task, request)) return false;
    if (request.mcpBinding && !this.policy.toolCurrent(task, request)) return false;
    // Past disclosure is not permission to inject a stale research dossier after reauthorization.
    if (
      request.research &&
      (request.inputVersion !== task.inputVersion ||
        request.contractVersion !== task.contractVersion ||
        request.authorizationVersion !== task.authorizationVersion ||
        !task.allowedCapabilities.includes(request.call.name) ||
        this.records.getRecord<Operation>('operation', request.sourceOperationId)?.ownerEpoch !==
          task.ownerEpoch ||
        canonicalJson(request.research) !==
          canonicalJson(this.host.researchBinding(task.id) ?? null))
    )
      return false;
    return (
      !!request.resultArtifactHash &&
      (this.toolResultDisclosed(request) ||
        this.toolResultRequired(task, request) ||
        (this.host.userState(task.id).handoffToolRequestIds?.includes(request.id) === true &&
          this.toolResultRequired(task, request, true)))
    );
  }
}
