import { instructionScopePaths } from './project-instructions.js';
import { loadProjectSkillCatalog } from './project-skills.js';
import { taskAgentMd } from './agent-md-context.js';
import { observedSignals, receiptObservation } from './agent-md-signals.js';
import { checkIdentity } from './coding-verification.js';
import type { ExecutionJob } from '../../contracts/src/user-execution.js';
import { skillSurface } from './skill-discovery.js';
import { repeatedReadPeriod } from './read-cycle.js';
import type { UserTurnRecord } from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { RootTurnContextHost, RootTurnContextData } from './root-turn-context.js';

/** Project scope and receipt-derived signals come from the same authorized turn as the compiler. */
export function rootTurnGuidance(
  data: RootTurnContextData,
  host: RootTurnContextHost,
  store: Pick<Store, 'getRecord' | 'listRecords'>,
  artifacts: Pick<ArtifactStore, 'read' | 'put'>,
  peerAvailable: boolean,
) {
  const {
    task,
    reasoning,
    autoResponse,
    capabilities,
    toolSurface,
    workspace,
    workspaceRevision,
    grant,
    projectSummary,
    toolResults,
  } = data;
  const requests = data.ledger.tools();
  const latestScopedTool = requests.findLast(
    (request) =>
      request.inputVersion === task.inputVersion &&
      request.contractVersion === task.contractVersion &&
      request.authorizationVersion === task.authorizationVersion &&
      /^(project|workspace)\./.test(request.call.name) &&
      host.disclosable(task, request),
  );
  const instructionSnapshot =
    workspace?.state === 'ACTIVE' &&
    workspaceRevision &&
    capabilities.allowedTools.includes('workspace.read')
      ? workspaceRevision.project
      : grant?.state === 'ACTIVE' &&
          projectSummary &&
          capabilities.allowedTools.includes('project.read')
        ? projectSummary
        : null;
  const instructionEntries = instructionSnapshot
    ? host.projectManifest(instructionSnapshot).entries
    : [];
  const revisionHash =
    instructionSnapshot && instructionSnapshot === workspaceRevision?.project
      ? workspace!.revisionHash
      : undefined;
  const skillCatalog =
    instructionSnapshot && !reasoning && !autoResponse
      ? loadProjectSkillCatalog(artifacts, instructionEntries, {
          snapshotId: instructionSnapshot.id,
          manifestHash: instructionSnapshot.manifestHash,
          authorizationVersion: task.authorizationVersion,
          readWith: revisionHash ? 'workspace.read' : 'project.read',
          ...(revisionHash ? { revisionHash } : {}),
        })
      : undefined;
  const scopePaths = instructionScopePaths(latestScopedTool?.call);
  const latestUser = data.ledger.messages().findLast((m) => m.role === 'user');
  const research =
    !reasoning && capabilities.research ? host.research().get({ taskId: task.id }) : undefined;
  const question = latestUser
    ? artifacts.read(latestUser.artifactHash).toString('utf8')
    : data.root.goal;
  // Only resolve job metadata for observations the compiler can actually use.
  const visible =
    reasoning || autoResponse
      ? []
      : toolResults.filter(
          (r) =>
            r.inputVersion === task.inputVersion &&
            r.contractVersion === task.contractVersion &&
            r.authorizationVersion === task.authorizationVersion &&
            (!r.workspaceId || r.workspaceId === workspace?.id),
        );
  const byId = visible.length ? new Map(requests.map((r) => [r.id, r])) : undefined;
  const signals =
    reasoning || autoResponse
      ? []
      : observedSignals({
          observations: visible.map((r) => {
            const request = byId?.get(r.requestId);
            const job =
              request?.call.name === 'workspace.run' && request.executionJobId
                ? store.getRecord<ExecutionJob>('execution-job', request.executionJobId)
                : undefined;
            return {
              ...receiptObservation(
                r.name,
                r.status,
                r.name === 'workspace.run' ? JSON.parse(r.content) : null,
                request && checkIdentity(request, job),
              ),
              revision: r.revisionHash,
              nextRevision: r.resultRevisionHash,
            };
          }),
          tools: capabilities.allowedTools,
          revision: workspace?.state === 'ACTIVE' ? workspace.revisionHash : undefined,
          resumed: !!data.run.previousRunId && data.run.stepsAllocated === 0,
          peerAvailable: peerAvailable,
          research,
        });
  const agentMd = taskAgentMd(store, artifacts, task.id, {
    signals,
    mode: task.mode,
    role: reasoning ? 'reasoning' : host.ultra(task.id) ? 'commander' : 'main',
    tools: toolSurface?.advertisedTools ?? capabilities.allowedTools,
    paths: scopePaths,
    question,
  });
  const skills =
    !reasoning && !autoResponse
      ? skillSurface(store, artifacts, task, scopePaths, question)
      : undefined;
  const projectInstructions = instructionSnapshot
    ? host.loadInstructions({
        entries: instructionEntries,
        snapshotId: instructionSnapshot.id,
        manifestHash: instructionSnapshot.manifestHash,
        ...(revisionHash ? { revisionHash } : {}),
        authorizationVersion: task.authorizationVersion,
        source: revisionHash ? 'working-copy' : 'project-snapshot',
        scopePaths,
      })
    : [];
  const readPeriod =
    !reasoning && !autoResponse && !data.ongoing
      ? repeatedReadPeriod(data, requests, (id) => store.getRecord<UserTurnRecord>('user-turn', id))
      : undefined;
  return { agentMd, skills, skillCatalog, projectInstructions, research, readPeriod };
}
