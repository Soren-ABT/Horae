import { MAX_MODEL_CONTEXT_TOKENS } from '../../contracts/src/limits.js';
import { type ProcedureCatalog } from '../../contracts/src/procedures.js';
import { type ToolSurface } from '../../contracts/src/tool-surface.js';
import { type SourceRecallPage } from '../../contracts/src/context-recall.js';
import { type ObjectRef } from '../../contracts/src/objects.js';
import { type ContextNavigationManifest } from './context-navigation.js';
import { RESEARCH_TOOL_NAMES, type ResearchBinding } from '../../contracts/src/research-tool.js';
import {
  type InstructionManifest,
  type ProjectInstruction,
} from '../../contracts/src/instructions.js';
import { type StageHistoryEntry, type StageRecallPage } from './stage-recall.js';
import { type CollaborationTurn } from '../../contracts/src/collaboration.js';
import { type WorkspaceToolCall } from '../../contracts/src/workspace.js';
import {
  type UserExecutionGrant,
  type UserExecutionBudget,
} from '../../contracts/src/user-execution.js';
import { type KnowledgeBinding } from '../../contracts/src/knowledge.js';
import type { UserKnowledgeGrant } from '../../contracts/src/user-knowledge.js';
import { type KnowledgeMaterialsPage } from '../../contracts/src/attachments.js';
import { type Mode } from '../../contracts/src/index.js';
import type { TaskPlanContext } from '../../contracts/src/task-plan.js';
import type { GoalContext } from '../../contracts/src/session-goal.js';
import type { ProjectSkillCatalog } from '../../contracts/src/project-skills.js';
import type { SkillSurface } from '../../contracts/src/skills.js';
import type {
  UserReasoningContext,
  UserReasoningHandoffContext,
  UserReasoningAutoAdvisoryContext,
} from './context-source-schema.js';

export const USER_CONTEXT_POLICY = 'user-context-v15' as const;

export const DEFAULT_USER_CONTEXT_BYTES = 96 * 1024;

// Match the catalog's maximum window. Actual requests still reserve output and
// provider overhead and are metered again after native conversion.
export const MAX_USER_CONTEXT_BYTES = MAX_MODEL_CONTEXT_TOKENS;

export interface UserContextMessage {
  id: string;
  sequence: number;
  role: 'user' | 'assistant';
  text: string;
  artifactHash: string;
  inputVersion: number;
  contractVersion: number;
}

export interface UserContextSource {
  adaptiveHistory?: 'native' | 'text';
  checkDelivery?: boolean;
  readPeriod?: import('./read-cycle.js').ReadPeriod;
  deliveryProgress?: import('./file-checkpoint.js').FileCheckpoint;
  requestedRead?: import('./read-request.js').RequestedRead;
  toolRecovery?: import('./tool-recovery.js').ToolRecovery;
  deliveryGuide?: { outputTokens: number; smallerEdits: number };
  personalMemory?: import('../../contracts/src/global-memory.js').GlobalMemoryPacket;
  sessionGoal?: GoalContext;
  taskPlan?: TaskPlanContext;
  toolSurface?: ToolSurface;
  procedures?: ProcedureCatalog;
  coordination?: unknown;
  historySelector?: 'RECENT' | 'RELEVANT';
  taskMemory?: unknown;
  projectMemory?: unknown;
  objects?: { refs: ObjectRef[]; allowedTools: string[]; authorizationVersion: number };
  /** The task-wide browser authorization; browser tools are not project or workspace reads. */
  browser?: { authorizationVersion: number };
  webSearch?: { authorizationVersion: number };
  mcp?: {
    authorizationVersion: number;
    serverIds: string[];
    allowedTools: ('mcp.catalog' | 'mcp.call')[];
    paperTools?: { arxiv: string[]; openalex: string[] };
  };
  delegation?: { authorizationVersion: number };
  /** Full scope masks are validation input only, never a serialized prompt directory. */
  knowledgeBindings?: KnowledgeBinding[];
  knowledgeSources?: {
    authorizationVersion: number;
    capabilityManifestHash: string;
    allowedTools: Array<'knowledge.search' | 'knowledge.read'>;
  };
  knowledgeMaterials?: KnowledgeMaterialsPage;
  research?: UserResearchContext;
  cluster?: unknown;
  reasoning?: UserReasoningContext;
  reasoningHandoffs?: UserReasoningHandoffContext[];
  allowLegacyReasoningRequest?: boolean;
  ongoingDiscussion?: string;
  dialogueRequest?: {
    consumer: import('../../contracts/src/reasoning-assist.js').ReasoningConsumer;
    policyRevision: number;
    lastDeclined?: { turnId: string; reason: string };
  };
  dialogueReports?: Array<{
    workUnitId: string;
    reportArtifactHash: string;
    previousReplyProblem?: import('./reasoning-dialogue-prompts.js').ReportReplyProblem;
    replyGuidance?: typeof import('./reasoning-dialogue-prompts.js').REPORT_OUTPUT_RETRY_GUIDANCE;
    report: import('../../contracts/src/reasoning-dialogue.js').DialogueReport | null;
    page?: import('../../contracts/src/reasoning-dialogue.js').DialogueReportPage;
  }>;
  reasoningAutoAdvisory?: UserReasoningAutoAdvisoryContext;
  projectInstructions?: ProjectInstruction[];
  agentMd?: import('../../contracts/src/agent-md.js').AgentMdSurface;
  skillCatalog?: ProjectSkillCatalog;
  skills?: SkillSurface;
  collaboration?: CollaborationTurn & {
    rounds: number;
    candidate: { turnId: string; artifactHash: string; content: string } | null;
    review: { turnId: string; artifactHash: string; content: string } | null;
  };
  taskId: string;
  turnId: string;
  turnOrdinal: number;
  mode: Mode;
  inputVersion: number;
  contractVersion: number;
  handoff?: {
    id: string;
    artifactHash: string;
    fromMode: Mode;
    toMode: Mode;
    fromModel: string;
    toModel: string;
    reason: string;
    contractVersion: number;
  };
  root: {
    goal: string;
    hardConstraints: Array<{ id: string; text: string }>;
    acceptanceCriteria: Array<{ id: string; text: string }>;
  };
  messages: UserContextMessage[];
  frontier?: {
    summary: string;
    nextSteps: string[];
    unresolved: string[];
    sourceMessageId?: string;
  };
  recallMessageIds?: string[];
  sourceRecallPages?: SourceRecallPage[];
  recallToolRequestIds?: string[];
  history?: { kind: 'messages' | 'tools' | 'stages'; offset: number };
  stageHistory?: StageHistoryEntry[];
  stageRecallPages?: StageRecallPage[];
  project?: {
    snapshotId: string;
    manifestHash: string;
    authorizationVersion: number;
    state: 'ACTIVE' | 'REVOKED';
    label: string;
    capabilityManifestHash: string;
    allowedTools?: Array<'project.list' | 'project.read' | 'project.search'>;
    fileCount?: number;
    totalBytes?: number;
    excludedCount?: number;
    partial?: boolean;
  };
  workspace?: {
    id: string;
    revisionHash: string;
    snapshotId: string;
    manifestHash: string;
    baseSnapshotId: string;
    baseManifestHash: string;
    writeScope?: 'PROJECT_DIRECTORY' | 'WORKING_COPY';
    authorizationVersion: number;
    state: 'ACTIVE' | 'REVOKED';
    sequence: number;
    capabilityManifestHash: string;
    allowedTools?: Array<WorkspaceToolCall['name'] | 'workspace.run' | 'workspace.log'>;
    reviewDecision: 'APPROVE' | 'REJECT' | null;
    reviewedRevisionHash: string | null;
    fileCount?: number;
    totalBytes?: number;
    partial?: boolean;
  };
  executionAccess?: UserExecutionGrant & {
    profile: import('../../contracts/src/execution.js').ExecutionEnvironment['profile'];
    imageDigest: string | null;
    limits: { maxTimeoutMs: number; maxOutputBytes: number };
    budget: UserExecutionBudget;
  };
  knowledge?: UserKnowledgeGrant & {
    label: string;
    documentCount: number;
    totalBytes: number;
    excludedCount: number;
    partial: boolean;
    capabilityManifestHash: string;
    allowedTools?: Array<'knowledge.search' | 'knowledge.read'>;
  };
  toolResults?: Array<{
    requestId: string;
    receiptArtifactHash?: string;
    name: string;
    status: string;
    resultArtifactHash: string;
    inputVersion: number;
    contractVersion: number;
    authorizationVersion: number;
    snapshotId: string;
    manifestHash: string;
    workspaceId?: string;
    revisionHash?: string;
    resultRevisionHash?: string;
    knowledge?: KnowledgeBinding;
    research?: ResearchBinding;
    content: string;
    required: boolean;
    recalled?: boolean;
  }>;
  maxBytes?: number;
}

export interface UserResearchContext extends ResearchBinding {
  taskId: string;
  inputVersion: number;
  contractVersion: number;
  authorizationVersion: number;
  state: 'ACTIVE' | 'STALE';
  dossier: { id: string; revision: number; artifactHash: string } | null;
  dossierFreshness: 'NONE' | 'CURRENT' | 'STALE' | 'UNAVAILABLE';
  capabilityManifestHash: string;
  allowedTools: Array<(typeof RESEARCH_TOOL_NAMES)[number]>;
}

export interface UserContextManifest {
  knowledgeMaterials?: {
    catalogHash: string;
    bindingsHash: string;
    authorizationVersion: number;
    query: string;
    offset: number;
    nextOffset: number | null;
  };
  research: {
    policyRevision: number;
    policyArtifactHash: string;
    dossier: { id: string; revision: number; artifactHash: string } | null;
  } | null;
  instructions: InstructionManifest;
  version: 1;
  policyVersion: typeof USER_CONTEXT_POLICY;
  taskId: string;
  turnId: string;
  turnOrdinal: number;
  inputVersion: number;
  contractVersion: number;
  rootContractHash: string;
  handoffArtifactHash: string | null;
  reasoning: {
    workUnitId: string;
    epoch: number;
    origin: 'MANUAL' | 'AUTO';
    targetArtifactHash: string | null;
    candidateArtifactHash: string | null;
    checkArtifactHashes: string[];
    userMessageArtifactHashes: string[];
    localStageSourceRefs?: Array<{
      stageId: string;
      turnId: string;
      artifactHash: string;
      epoch: number;
      offsetBytes: number;
      endOffsetBytes: number;
      contentHash: string;
    }>;
    execution?: {
      planId: string;
      configArtifactHash: string;
      phaseGeneration: number;
      phase: 'SOLVE' | 'CRITIQUE' | 'SYNTHESIZE';
      round: number;
      rounds: number;
      role: 'SOLVER' | 'CRITIC' | 'SYNTHESIS';
      attempt: number;
      slotHash: string;
      modelSource: {
        provider: 'openai' | 'anthropic' | 'google';
        model: string;
        connectionId: string;
        connectionRevision: number;
      };
      exposedArtifacts: Array<{
        purpose: 'candidate' | 'review' | 'initialCandidate';
        turnId: string;
        artifactHash: string;
      }>;
    };
  } | null;
  reasoningHandoffRefs: Array<{
    handoffId: string;
    workUnitId: string;
    reportArtifactHash: string;
    adoptionId: string;
    adoptionArtifactHash: string;
    decision: 'INCLUDE' | 'RETAIN' | 'REJECT' | 'DEFER';
  }>;
  reasoningAutoAdvisory: {
    triggerId: string;
    workUnitId: string;
    workUnitEpoch: number;
    reportArtifactHash: string;
    candidateTurnId: string;
    candidateArtifactHash: string;
  } | null;
  promptHash: string;
  maxBytes: number;
  byteLength: number;
  navigation: ContextNavigationManifest;
  includedMessageIds: string[];
  omittedMessageIds: string[];
  omittedUserMessageIds?: string[];
  recalledMessageIds: string[];
  recalledToolRequestIds: string[];
  history: { kind: 'messages' | 'tools' | 'stages'; offset: number } | null;
  stageSourceRefs: Array<{
    stageId: string;
    artifactHash: string;
    stageArtifactHash: string;
    offsetBytes: number;
    endOffsetBytes: number;
    contentHash: string;
  }>;
  capabilityManifestHash: string | null;
  workspaceRevisionHash: string | null;
  knowledgeGenerationHash: string | null;
  includedToolRequestIds: string[];
  omittedToolRequestIds: string[];
  toolSourceRefs: Array<{
    requestId: string;
    receiptArtifactHash?: string;
    resultArtifactHash: string;
    contentHash: string;
    snapshotId: string;
    manifestHash: string;
    workspaceId?: string;
    revisionHash?: string;
    resultRevisionHash?: string;
    knowledge?: KnowledgeBinding;
    research?: ResearchBinding;
    authorizationVersion: number;
    inputVersion: number;
    contractVersion: number;
  }>;
  sourceRefs: Array<{
    id: string;
    artifactHash: string;
    textHash: string;
    inputVersion: number;
    contractVersion: number;
  }>;
}

export interface UserContextPackage {
  prompt: string;
  manifest: UserContextManifest;
}
