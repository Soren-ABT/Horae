import { offerReadCopy } from './read-request.js';
import { turnDeliveryProgress } from './file-delivery.js';
import { turnRequestedRead } from './read-proof.js';
import { previousToolRecovery } from './tool-recovery.js';
import { supportsBrowserAnnotation } from '../../contracts/src/browser-workspace.js';
import { selectGlobalMemory } from './global-memory.js';
import { modelTurnOperationId } from './model-turn-identity.js';
import { annotationImage } from '../../documents/src/browser-annotation.js';
import { createHash } from 'node:crypto';
import { HoraeError, canonicalJson, type Task } from '../../contracts/src/index.js';
import {
  type UserTaskRoot,
  type UserTaskState,
  type UserRunRecord,
  type UserToolRequest,
  type UserMessageRecord,
  type UserProjectGrant,
  type UserWorkspace,
  type ToolCapabilityManifest,
  type UserTaskHandoff,
} from '../../contracts/src/user-task.js';
import type {
  ReasoningWorkUnit,
  ReasoningAutoAdvisory,
} from '../../contracts/src/reasoning-assist.js';
import type { ProjectSnapshotSummary, ProjectManifest } from '../../contracts/src/project.js';
import {
  workspaceWriteScope,
  type WorkspaceRevision,
  type WorkspaceToolCall,
} from '../../contracts/src/workspace.js';
import type { TaskPlanContext } from '../../contracts/src/task-plan.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { UserContextSource } from './user-context.js';
import { SingleContextCompiler } from './single-context-compiler.js';
import { UltraContextCompiler } from './ultra-context-compiler.js';
import type { RuntimeAuthority } from './runtime-state.js';
import type { HarnessPolicyAuthority } from './harness-policy.js';
import type { WorkPlanAuthority } from './work-plan.js';
import type { TaskMemoryAuthority } from './context-runtime.js';
import type { ProjectMemoryAuthority } from './project-memory.js';
import type { ProcedureAuthority } from './procedure-state.js';
import type { ObjectAuthority } from './object-state.js';
import type { ToolSurfaceAuthority } from './tool-surface.js';
import type { KnowledgeAuthority } from './knowledge-state.js';
import { attachmentAssociationId, type TaskAttachmentAuthority } from './attachment-state.js';
import type { ReasoningAuthority } from './reasoning-state.js';
import type { ResearchAuthority } from './research-state.js';
import type { ExecutionAuthority } from './execution-state.js';
import type { loadProjectInstructions } from './project-instructions.js';
import { rootTurnGuidance } from './root-turn-guidance.js';
import { rootTurnLedger } from './root-turn-ledger.js';
import { GoalContextSchema } from '../../contracts/src/session-goal.js';
import { readGoal } from './session-goal-accounting.js';
import { videoForPrompt } from './video-input.js';
import type { stageHistory, recallStagePages } from './stage-recall.js';
import { userToolContextSchema } from './context-tool-schema.js';
import { toolSchemaHash, toolSurfaceDigest } from './tool-registry.js';
import { learningPolicy } from '../../contracts/src/runtime-learning.js';
import { isObjectTool } from '../../contracts/src/objects.js';
import { EXECUTION_ENVIRONMENT, EXECUTION_LIMITS } from '../../contracts/src/execution.js';
import type { readSourceRange } from './context-range.js';
import type { RecallSource } from '../../contracts/src/context-recall.js';
export interface RootTurnSeed {
  ongoing?: { workUnitId: string; question: string };
  task: Task;
  root: UserTaskRoot;
  state: UserTaskState;
  run: UserRunRecord;
  reasoning: ReasoningWorkUnit | null;
  autoResponse: ReasoningAutoAdvisory | null;
  ordinal: number;
  turnId: string;
  turnKey: string;
}
export interface RootTurnContextHost {
  taskPlan(task: Task): TaskPlanContext | undefined;
  capability(task: Task, turnId: string): ToolCapabilityManifest;
  ultra(taskId: string): boolean;
  toolSurface: ToolSurfaceAuthority['prepare'];
  runtimeBinding: RuntimeAuthority['binding'];
  policy: HarnessPolicyAuthority['current'];
  workPlanEnabled: WorkPlanAuthority['enabled'];
  coordination: WorkPlanAuthority['view'];
  taskMemory: TaskMemoryAuthority['view'];
  projectMemory: ProjectMemoryAuthority['view'];
  procedureCatalog: ProcedureAuthority['catalog'];
  objectDirectory: ObjectAuthority['directory'];
  indexObject: ObjectAuthority['index'];
  projectGrant(taskId: string): UserProjectGrant | null;
  projectSummary(id: string): ProjectSnapshotSummary;
  projectManifest(summary: ProjectSnapshotSummary): ProjectManifest;
  workspace(taskId: string): UserWorkspace | null;
  workspaceRevision(hash: string): WorkspaceRevision;
  workspaceObservation(
    request: UserToolRequest,
    raw: unknown,
  ): { payload: { kind: string; nextRevisionHash?: string }; revisionHash?: string };
  knowledge(): Pick<KnowledgeAuthority, 'grant' | 'summary'>;
  knowledgeCatalog: TaskAttachmentAuthority['catalogPage'];
  reasonings(): Pick<
    ReasoningAuthority,
    'context' | 'handoffsContext' | 'auto' | 'dialogueReports' | 'dialogueOffer'
  >;
  research(): Pick<ResearchAuthority, 'get'>;
  executions(): Pick<ExecutionAuthority, 'grant' | 'budget'>;
  clusterContext(taskId: string): unknown;
  handoff(taskId: string): UserTaskHandoff | null;
  stages(task: Task): ReturnType<typeof stageHistory>;
  stageRecall(
    task: Task,
    requests: Parameters<typeof recallStagePages>[3],
    stages: ReturnType<typeof stageHistory>,
  ): ReturnType<typeof recallStagePages>;
  loadInstructions(
    input: Parameters<typeof loadProjectInstructions>[1],
  ): ReturnType<typeof loadProjectInstructions>;
  messages(taskId: string): UserMessageRecord[];
  tools(taskId: string): UserToolRequest[];
  disclosable(task: Task, request: UserToolRequest): boolean;
  required(task: Task, request: UserToolRequest): boolean;
  readRange(
    hash: string,
    offsetBytes: number,
    maxBytes: number,
  ): ReturnType<typeof readSourceRange>;
}
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
export type RootTurnContextData = ReturnType<RootTurnContexts['collect']>;
/** Complete authorized materials, immutable references and compiler input; never a UI page. */
export class RootTurnContexts {
  constructor(
    private store: Pick<Store, 'getRecord' | 'listRecords' | 'recordsForTask'>,
    private artifacts: Pick<ArtifactStore, 'read' | 'put'>,
    private host: RootTurnContextHost,
  ) {}
  private capabilities(seed: RootTurnSeed) {
    const { task, reasoning, turnId } = seed;
    const capabilities = this.host.capability(task, turnId);
    if (this.host.ultra(task.id)) {
      capabilities.allowedTools = capabilities.allowedTools.filter(
        (name) =>
          !['workspace.edit', 'workspace.run', 'procedures.apply', 'objects.transform'].includes(
            name,
          ),
      );
      capabilities.schemaHash = toolSchemaHash(capabilities.allowedTools);
    }
    if (reasoning) {
      capabilities.allowedTools = capabilities.allowedTools.filter(
        (name) =>
          !['workspace.edit', 'workspace.run', 'net.search'].includes(name) &&
          !name.startsWith('research.') &&
          !name.startsWith('mcp.'),
      );
      delete capabilities.research;
      capabilities.schemaHash = toolSchemaHash(capabilities.allowedTools);
    }
    if (reasoning?.origin === 'AUTO' || reasoning?.singlePass) {
      capabilities.allowedTools = [];
      capabilities.schemaHash = toolSchemaHash([]);
    }
    const toolSurface = this.host.toolSurface(task, null, capabilities.allowedTools);
    if (toolSurface) {
      capabilities.surfaceHash = toolSurface.surfaceHash;
      capabilities.advertisedTools = toolSurface.advertisedTools;
    }
    return { capabilities, toolSurface };
  }

  annotation(
    task: Task,
    binding: import('../../contracts/src/collaboration.js').CollaborationSlot['modelBinding'],
    ledger = rootTurnLedger(this.host, task),
  ) {
    const snapshot = this.store.getRecord<
      import('../../contracts/src/model-resources.js').TaskResourceSnapshot
    >('task-resources', task.id);
    if (!supportsBrowserAnnotation(snapshot, binding)) return null;
    const msg = ledger
      .messages()
      .findLast((m) => m.role === 'user' && m.inputVersion === task.inputVersion);
    if (!msg) return null;
    const id = attachmentAssociationId(task.id, { kind: 'MESSAGE', messageId: msg.id });
    const a = this.store.getRecord<
      import('../../contracts/src/attachments.js').AttachmentAssociation
    >('task-attachment', id);
    if (
      !a ||
      a.state !== 'ACTIVE' ||
      a.taskId !== task.id ||
      a.target.kind !== 'MESSAGE' ||
      a.target.messageId !== msg.id ||
      a.authorizationVersion !== task.authorizationVersion
    )
      return null;
    const item = a.items.findLast(
      (i) =>
        i.fileName.startsWith('Horae-browser-selection-') &&
        i.document.mediaType === 'application/pdf' &&
        i.originalSize < 1002048,
    );
    if (!item) return null;
    const image = annotationImage(this.artifacts.read(item.originalHash, 1002048));
    if (image) this.artifacts.put(Buffer.from(image.data, 'base64'));
    return image;
  }
  video(task: Task, root: UserTaskRoot, ledger = rootTurnLedger(this.host, task)) {
    const message = ledger
      .messages()
      .findLast((item) => item.role === 'user' && item.inputVersion === task.inputVersion);
    const hash = message?.artifactHash ?? createHash('sha256').update(root.goal).digest('hex');
    return videoForPrompt(this.store, task, hash);
  }

  private toolResults(seed: RootTurnSeed, requests: UserToolRequest[], indexed: boolean) {
    const { task, state, reasoning } = seed;
    const memory = reasoning ?? state;
    const toolResults = requests
      .filter(
        (request) => (!reasoning?.singlePass && reasoning?.origin !== 'AUTO') || !request.knowledge,
      )
      .filter((request) => !request.research || !reasoning)
      .filter(
        (request) => (!request.mcpBinding && request.call.name !== 'net.search') || !reasoning,
      )
      .filter((r) => this.host.disclosable(task, r))
      .map((request) => {
        const content = this.artifacts.read(request.resultArtifactHash!).toString('utf8');
        if (
          indexed &&
          request.authorizationVersion === task.authorizationVersion &&
          !isObjectTool(request.call.name)
        )
          this.host.indexObject(
            task,
            null,
            request.id,
            request.resultArtifactHash!,
            'tool-result',
            request.call.name + '.json',
          );
        const resultRevisionHash =
          request.workspaceId && !isObjectTool(request.call.name)
            ? (() => {
                const result = this.host.workspaceObservation(request, JSON.parse(content));
                return result.payload.kind === 'edit'
                  ? result.payload.nextRevisionHash
                  : result.revisionHash;
              })()
            : undefined;
        return {
          requestId: request.id,
          name: request.call.name,
          status: request.resultStatus ?? 'ERROR',
          resultArtifactHash: request.resultArtifactHash!,
          ...(request.receiptArtifactHash
            ? { receiptArtifactHash: request.receiptArtifactHash }
            : {}),
          inputVersion: request.inputVersion,
          contractVersion: request.contractVersion,
          authorizationVersion: request.authorizationVersion,
          snapshotId: request.snapshotId,
          manifestHash: request.manifestHash,
          ...(request.knowledge ? { knowledge: request.knowledge } : {}),
          ...(request.research ? { research: request.research } : {}),
          content,
          recalled: memory.recallToolRequestIds?.includes(request.id) ?? false,
          ...(request.workspaceId
            ? {
                workspaceId: request.workspaceId,
                revisionHash: request.revisionHash!,
                resultRevisionHash: resultRevisionHash!,
              }
            : {}),
          required: this.host.required(task, request),
        };
      });
    return toolResults;
  }

  collect(seed: RootTurnSeed) {
    const { task, turnKey } = seed;
    const { capabilities, toolSurface } = this.capabilities(seed);
    const capabilityArtifact = this.artifacts.put(canonicalJson(capabilities));
    const grant = this.host.projectGrant(task.id);
    const projectSummary = grant ? this.host.projectSummary(grant.snapshotId) : null;
    const knowledgeGrant = this.host.knowledge().grant(task.id);
    const knowledgeSummary = knowledgeGrant
      ? this.host.knowledge().summary(knowledgeGrant.collectionId, knowledgeGrant.generationHash)
      : null;
    const workspace = this.host.workspace(task.id),
      workspaceRevision = workspace ? this.host.workspaceRevision(workspace.revisionHash) : null;
    const ledger = rootTurnLedger(this.host, task);
    const binding = this.host.runtimeBinding(task.id);
    const toolResults = this.toolResults(seed, ledger.tools(), !!binding);
    const operationId = modelTurnOperationId(task, turnKey);
    return {
      ...seed,
      capabilities,
      toolSurface,
      capabilityArtifact,
      grant,
      projectSummary,
      knowledgeGrant,
      knowledgeSummary,
      workspace,
      workspaceRevision,
      ledger,
      binding,
      toolResults,
      operationId,
    };
  }

  compile(
    data: RootTurnContextData,
    budget: Pick<UserContextSource, 'adaptiveHistory' | 'maxBytes'>,
    outputTokens?: number,
  ) {
    const { task, reasoning, autoResponse, ordinal, turnId, toolSurface, toolResults } = data;
    const handoff = this.host.handoff(task.id);
    const dialogueRequest =
      !reasoning && !autoResponse ? this.host.reasonings().dialogueOffer(task) : null;
    const taskPlan = !reasoning && !autoResponse ? this.host.taskPlan(task) : undefined;
    const goal = !reasoning && !autoResponse ? readGoal(this.store, task.id) : null;
    const stages = data.ledger.stages();
    const { agentMd, skills, skillCatalog, projectInstructions, research, readPeriod } =
      rootTurnGuidance(
        data,
        this.host,
        this.store,
        this.artifacts,
        !!dialogueRequest && !data.ongoing,
      );
    const compiler = data.binding?.architecture === 'SINGLE' ? new SingleContextCompiler() : null;
    const personalMemory =
      !reasoning && !data.run.scheduledDeadline
        ? selectGlobalMemory(this.store, task.id, task.mode)
        : undefined;
    const source: UserContextSource = {
      ...this.runtime(data),
      ...budget,
      ...(readPeriod && { readPeriod }),
      ...(data.ongoing ? { ongoingDiscussion: data.ongoing.question } : {}),
      ...(personalMemory ? { personalMemory } : {}),
      ...this.toolAccess(data),
      ...(autoResponse
        ? { reasoningAutoAdvisory: this.host.reasonings().auto().context(task)! }
        : {}),
      ...(reasoning ? { reasoning: this.host.reasonings().context(reasoning) } : {}),
      ...(!reasoning ? { reasoningHandoffs: this.host.reasonings().handoffsContext(task) } : {}),
      ...(!reasoning && !autoResponse
        ? { dialogueReports: this.host.reasonings().dialogueReports(task) }
        : {}),
      ...(dialogueRequest ? { dialogueRequest } : {}),
      allowLegacyReasoningRequest:
        !reasoning && !autoResponse && this.host.reasonings().auto().allowsLegacyRequest(task.id),
      projectInstructions,
      ...(skillCatalog ? { skillCatalog } : {}),
      ...(skills ? { skills } : {}),
      ...(taskPlan ? { taskPlan } : {}),
      ...(goal?.state === 'ACTIVE'
        ? {
            sessionGoal: GoalContextSchema.parse({
              id: goal.id,
              revision: goal.revision,
              objective: goal.objective,
              tokenBudget: goal.tokenBudget,
              tokensUsed: goal.tokensUsed,
              tokensReserved: goal.tokensReserved,
            }),
          }
        : {}),
      ...(toolSurface ? { toolSurface } : {}),
      taskId: task.id,
      turnId,
      turnOrdinal: ordinal,
      mode: task.mode,
      inputVersion: task.inputVersion,
      contractVersion: task.contractVersion,
      stageHistory: stages,
      ...this.knowledgeSources(data),
      ...this.history(data, stages, handoff, outputTokens),
      ...this.sourceAccess(data),
      ...this.activeDomains(data, research),
      toolResults,
      ...(!reasoning && !autoResponse && this.host.clusterContext(task.id)
        ? { cluster: this.host.clusterContext(task.id) }
        : {}),
    };
    if (
      toolSurface &&
      offerReadCopy(source.requestedRead, source.deliveryProgress, toolSurface.advertisedTools)
    ) {
      const names = toolSurface.advertisedTools;
      const surfaceHash = toolSurfaceDigest(
        toolSurface.mode,
        userToolContextSchema(names, true),
        names,
      );
      data.capabilities.surfaceHash = surfaceHash;
      source.toolSurface = { ...toolSurface, surfaceHash };
    }
    return compiler
      ? compiler.compile(source, agentMd)
      : new UltraContextCompiler().commander(source, agentMd);
  }

  private runtime(data: RootTurnContextData) {
    const { task, root, state, reasoning, capabilities } = data;
    return {
      ...(!reasoning && data.binding
        ? {
            historySelector: this.host.policy(task.id).manifest.context.selector,
            ...(this.host.workPlanEnabled(task.id)
              ? {
                  coordination: this.host.coordination(task, null, 'CONTEXT'),
                }
              : {}),
            taskMemory: this.host.taskMemory(task, null),
            projectMemory: this.host.projectMemory(task, null),
            ...(learningPolicy(this.host.policy(task.id).manifest)?.memoryLearning.procedures ===
            'VERSIONED'
              ? {
                  procedures: this.host.procedureCatalog(
                    task,
                    null,
                    { query: state.frontier?.nextSteps[0] || root.goal, purpose: 'METHOD' },
                    capabilities.allowedTools,
                    data.ledger
                      .messages()
                      .filter((m) => m.role === 'user')
                      .slice(-1)
                      .flatMap(
                        (m) =>
                          this.artifacts
                            .read(m.artifactHash)
                            .toString('utf8')
                            .match(/[a-f0-9]{64}/g) ?? [],
                      ),
                  ),
                }
              : {}),
          }
        : {}),
    };
  }

  private toolAccess(data: RootTurnContextData) {
    const { task, reasoning, capabilities } = data;
    const mcpTools = capabilities.allowedTools.filter(
      (name) => name === 'mcp.catalog' || name === 'mcp.call',
    );
    const bindings = capabilities.mcpBindings ?? [];
    const paperTools =
      task.mode === 'research' && mcpTools.includes('mcp.call')
        ? {
            arxiv: bindings.find(({ serverId }) => serverId === 'arxiv')?.allowedTools ?? [],
            openalex: bindings.find(({ serverId }) => serverId === 'openalex')?.allowedTools ?? [],
          }
        : undefined;
    return {
      ...(capabilities.allowedTools.includes('browser.control')
        ? { browser: { authorizationVersion: task.authorizationVersion } }
        : {}),
      ...(capabilities.allowedTools.includes('net.search')
        ? { webSearch: { authorizationVersion: task.authorizationVersion } }
        : {}),
      ...(mcpTools.length
        ? {
            mcp: {
              authorizationVersion: task.authorizationVersion,
              serverIds: bindings.map(({ serverId }) => serverId),
              ...(paperTools && { paperTools }),
              allowedTools: mcpTools,
            },
          }
        : {}),
      ...(!reasoning && capabilities.allowedTools.includes('agent.delegate')
        ? { delegation: { authorizationVersion: task.authorizationVersion } }
        : {}),
      ...(!reasoning && data.binding
        ? {
            objects: {
              authorizationVersion: task.authorizationVersion,
              refs: this.host.objectDirectory(task, null),
              allowedTools: capabilities.allowedTools.filter(isObjectTool),
            },
          }
        : {}),
    };
  }

  private knowledgeSources(data: RootTurnContextData) {
    const { task, state, reasoning, capabilities, capabilityArtifact } = data;
    const memory = reasoning ?? state;
    return {
      ...(!reasoning?.singlePass &&
      reasoning?.origin !== 'AUTO' &&
      capabilities.knowledgeBindings?.length
        ? {
            knowledgeBindings: capabilities.knowledgeBindings,
            knowledgeSources: {
              authorizationVersion: task.authorizationVersion,
              capabilityManifestHash: capabilityArtifact.hash,
              allowedTools: capabilities.allowedTools.filter(
                (name): name is 'knowledge.search' | 'knowledge.read' =>
                  name.startsWith('knowledge.'),
              ),
            },
            knowledgeMaterials: this.host.knowledgeCatalog(
              task.id,
              memory.recallKnowledge ?? {},
              capabilities.knowledgeBindings,
            ),
          }
        : {}),
    };
  }

  private sourceAccess(data: RootTurnContextData) {
    const {
      task,
      reasoning,
      capabilities,
      capabilityArtifact,
      grant,
      projectSummary,
      knowledgeGrant,
      knowledgeSummary,
      workspace,
      workspaceRevision,
    } = data;
    return {
      ...(grant && projectSummary
        ? {
            project: {
              snapshotId: grant.snapshotId,
              manifestHash: grant.manifestHash,
              authorizationVersion: task.authorizationVersion,
              state: grant.state,
              label: projectSummary.label,
              capabilityManifestHash: capabilityArtifact.hash,
              allowedTools: capabilities.allowedTools.filter(
                (name): name is 'project.list' | 'project.read' | 'project.search' =>
                  name.startsWith('project.'),
              ),
              fileCount: projectSummary.fileCount,
              totalBytes: projectSummary.totalBytes,
              excludedCount: projectSummary.excludedCount,
              partial: projectSummary.partial,
            },
          }
        : {}),
      ...(workspace && workspaceRevision
        ? {
            workspace: {
              id: workspace.id,
              revisionHash: workspace.revisionHash,
              snapshotId: workspaceRevision.project.id,
              manifestHash: workspaceRevision.project.manifestHash,
              baseSnapshotId: workspace.baseSnapshotId,
              baseManifestHash: workspace.baseManifestHash,
              writeScope: workspaceWriteScope(workspaceRevision),
              authorizationVersion: task.authorizationVersion,
              state: workspace.state,
              sequence: workspace.sequence,
              capabilityManifestHash: capabilityArtifact.hash,
              allowedTools: capabilities.allowedTools.filter(
                (name): name is WorkspaceToolCall['name'] | 'workspace.run' | 'workspace.log' =>
                  name.startsWith('workspace.'),
              ),
              reviewDecision: workspace.review?.decision ?? null,
              reviewedRevisionHash: workspace.review?.revisionHash ?? null,
              fileCount: workspaceRevision.project.fileCount,
              totalBytes: workspaceRevision.project.totalBytes,
              partial: workspaceRevision.project.partial,
            },
          }
        : {}),
      ...(!reasoning?.singlePass &&
      reasoning?.origin !== 'AUTO' &&
      knowledgeGrant &&
      knowledgeSummary
        ? {
            knowledge: {
              ...knowledgeGrant,
              label: knowledgeSummary.label,
              documentCount: knowledgeSummary.documentCount,
              totalBytes: knowledgeSummary.totalBytes,
              excludedCount: knowledgeSummary.excludedCount,
              partial: knowledgeSummary.partial,
              capabilityManifestHash: capabilityArtifact.hash,
              allowedTools: capabilities.allowedTools.filter(
                (name): name is 'knowledge.search' | 'knowledge.read' =>
                  name.startsWith('knowledge.'),
              ),
            },
          }
        : {}),
    };
  }

  private activeDomains(
    data: RootTurnContextData,
    research?: ReturnType<ResearchAuthority['get']>,
  ) {
    const { task, reasoning, capabilities, capabilityArtifact } = data;
    const execution = this.host.executions().grant(task.id);
    const environment = execution?.environment;
    return {
      ...(!reasoning && capabilities.research && research
        ? {
            research: {
              taskId: task.id,
              ...capabilities.research,
              inputVersion: task.inputVersion,
              contractVersion: task.contractVersion,
              authorizationVersion: task.authorizationVersion,
              state: 'ACTIVE' as const,
              dossier: (() => {
                const dossier = research.dossier;
                return dossier
                  ? {
                      id: dossier.id,
                      revision: dossier.revision,
                      artifactHash: dossier.artifactHash,
                    }
                  : null;
              })(),
              dossierFreshness: research.freshness,
              capabilityManifestHash: capabilityArtifact.hash,
              allowedTools: capabilities.allowedTools.filter(
                (
                  name,
                ): name is
                  'research.read' | 'research.propose' | 'research.patch' | 'research.check' =>
                  name.startsWith('research.'),
              ),
            },
          }
        : {}),
      ...(execution
        ? {
            executionAccess: {
              ...execution,
              profile: environment?.profile ?? EXECUTION_ENVIRONMENT.profile,
              imageDigest:
                environment?.profile === 'named-isolated-v1'
                  ? null
                  : (environment?.imageDigest ?? EXECUTION_ENVIRONMENT.imageDigest),
              limits: {
                maxTimeoutMs: EXECUTION_LIMITS.timeoutMs,
                maxOutputBytes: EXECUTION_LIMITS.outputBytes,
              },
              budget: this.host.executions().budget(task.id),
            },
          }
        : {}),
    };
  }

  private history(
    data: RootTurnContextData,
    stages: ReturnType<typeof stageHistory>,
    handoff: UserTaskHandoff | null,
    outputTokens?: number,
  ) {
    const { task, root, state, reasoning } = data;
    const memory = reasoning ?? state;
    const messages = data.ledger
      .messages()
      .filter((m) => !m.reasoningWorkUnitId || m.reasoningWorkUnitId === reasoning?.workUnitId);
    const toolRecovery =
      !reasoning && previousToolRecovery(this.store, this.artifacts, task, messages.at(-1));
    // Bound the size of each fresh edit independently of the input window.
    // A successful checkpoint permits more work, but keep the smaller size
    // on subsequent edits until the user changes the input.
    let smallerEdits = 0;
    if (outputTokens && !reasoning && !data.autoResponse) {
      for (let i = messages.length - 1; i >= 0 && smallerEdits < 3; i--) {
        const message = messages[i]!;
        if (
          message.inputVersion !== task.inputVersion ||
          message.contractVersion !== task.contractVersion ||
          message.role === 'user'
        )
          break;
        if (
          message.kind === 'invalid' &&
          previousToolRecovery(this.store, this.artifacts, task, message) === 'write'
        )
          smallerEdits++;
      }
    }
    const requestedRead = turnRequestedRead(data, messages, this.artifacts, (r) =>
      this.host.disclosable(task, r),
    );
    return {
      ...(requestedRead && { requestedRead }),
      ...turnDeliveryProgress(this.store, data, messages, this.artifacts, requestedRead),
      ...(toolRecovery && { toolRecovery }),
      ...(outputTokens &&
        !reasoning &&
        !data.autoResponse && { deliveryGuide: { outputTokens, smallerEdits } }),
      stageRecallPages: this.host.stageRecall(task, memory.recallStages ?? [], stages),
      ...(handoff
        ? {
            handoff: {
              id: handoff.id,
              artifactHash: handoff.artifactHash,
              fromMode: handoff.from.mode,
              toMode: handoff.to.mode,
              fromModel: `${handoff.from.modelBinding.provider}/${handoff.from.modelBinding.model}`,
              toModel: `${handoff.to.modelBinding.provider}/${handoff.to.modelBinding.model}`,
              reason: handoff.reason,
              contractVersion: handoff.contractVersion,
            },
          }
        : {}),
      root: {
        goal: root.goal,
        hardConstraints: root.hardConstraints,
        acceptanceCriteria: root.acceptanceCriteria,
      },
      messages: messages.map((m) => ({
        id: m.id,
        sequence: m.sequence,
        role: m.role,
        text: this.artifacts.read(m.artifactHash).toString('utf8'),
        artifactHash: m.artifactHash,
        inputVersion: m.inputVersion,
        contractVersion: m.contractVersion,
      })),
      ...(state.frontier
        ? {
            frontier: {
              ...state.frontier,
              ...(state.frontierSourceMessageId
                ? { sourceMessageId: state.frontierSourceMessageId }
                : {}),
            },
          }
        : {}),
      recallMessageIds: memory.recallMessageIds ?? [],
      sourceRecallPages: this.sourceRecallPages(
        task,
        memory.recallSources ?? [],
        reasoning?.workUnitId,
        data.ledger,
      ),
      ...(memory.recallToolRequestIds ? { recallToolRequestIds: memory.recallToolRequestIds } : {}),
      ...(memory.history ? { history: memory.history } : {}),
    };
  }

  sourceRecallPages(
    task: Task,
    requests: RecallSource[],
    reasoningWorkUnitId?: string,
    ledger = rootTurnLedger(this.host, task),
  ) {
    return requests.map((r) => {
      const hash =
        r.kind === 'message'
          ? ledger
              .messages()
              .find(
                (m) =>
                  m.id === r.id &&
                  (!m.reasoningWorkUnitId || m.reasoningWorkUnitId === reasoningWorkUnitId),
              )?.artifactHash
          : r.kind === 'tool'
            ? ledger.tools().find((t) => t.id === r.id && this.host.disclosable(task, t))
                ?.resultArtifactHash
            : ledger.stages().find((s) => s.id === r.id && s.recallEligibility === 'AUTHORIZED')
                ?.artifactHash;
      if (!hash || hash !== r.expectedArtifactHash)
        fail('CONTEXT_REFERENCE_INVALID', 'Paged recall is outside the current public sources');
      return {
        id: r.id,
        kind: r.kind,
        artifactHash: hash,
        ...this.host.readRange(hash, r.offsetBytes, r.maxBytes),
      };
    });
  }
}
