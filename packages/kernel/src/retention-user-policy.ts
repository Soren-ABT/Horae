import {
  userCoreRecordRetention,
  userCoreArtifactRetention,
  USER_CORE_RECORD_KINDS,
} from './retention-user-core.js';
import {
  userKnowledgeRecordRetention,
  userKnowledgeArtifactRetention,
  USER_KNOWLEDGE_RECORD_KINDS,
} from './retention-user-knowledge.js';
import {
  userResearchRecordRetention,
  userResearchArtifactRetention,
  USER_RESEARCH_RECORD_KINDS,
} from './retention-user-research.js';
import type { UserRetentionResult } from './retention-user-common.js';
import { userToolRecordRetention, userToolArtifactRetention } from './retention-user-tools.js';
import {
  userResourceRecordRetention,
  userResourceArtifactRetention,
  USER_RESOURCE_RECORD_KINDS,
} from './retention-user-resources.js';
import {
  userContextRecordRetention,
  userContextArtifactRetention,
} from './retention-user-context.js';
import {
  userHarnessRecordRetention,
  userHarnessArtifactRetention,
  userHarnessEventRetention,
  USER_HARNESS_RECORD_KINDS,
} from './retention-user-harness.js';
import {
  lifecycleReceiptRetentionPolicy,
  lifecycleEventRetentionPolicy,
} from './retention-user-results.js';
import { userAuthorityEventRetention } from './retention-user-events.js';
import {
  userMemoryRecordRetention,
  userMemoryArtifactRetention,
  USER_MEMORY_RECORD_KINDS,
} from './retention-user-memory.js';
import {
  contextRecordRetentionPolicy,
  contextEventRetentionPolicy,
  contextReceiptValueRetentionPolicy,
  CONTEXT_RECORD_KINDS,
} from './retention-context-records.js';
import { contextArtifactRetentionPolicy } from './retention-context-artifacts.js';
import {
  reasoningRecordRetentionPolicy,
  reasoningArtifactRetentionPolicy,
  reasoningEventRetentionPolicy,
  reasoningReceiptValueRetentionPolicy,
  REASONING_RECORD_KINDS,
} from './retention-reasoning.js';
import {
  userProcedureRecordRetention,
  userProcedureArtifactRetention,
  USER_PROCEDURE_RECORD_KINDS,
} from './retention-user-procedures.js';
import {
  userBranchRecordRetention,
  userBranchArtifactRetention,
  USER_BRANCH_RECORD_KINDS,
} from './retention-user-branches.js';
import { userMemoryEventRetention } from './retention-user-memory-events.js';
import { userToolEventRetention } from './retention-user-tool-events.js';
import { userResourceEventRetentionPolicy } from './retention-user-resource-events.js';
import { userDomainReceiptRetention } from './retention-user-receipts.js';
import { resourceReceiptValueRetentionPolicy } from './retention-user-resource-receipts.js';
import {
  ORCHESTRATION_RECORD_KINDS,
  orchestrationRecordRetention,
} from './retention-orchestration.js';

export { type UserRetentionArtifactFormat } from './retention-user-common.js';
export const USER_RETENTION_RECORD_KINDS = Object.freeze([
  ...USER_CORE_RECORD_KINDS,
  ...USER_KNOWLEDGE_RECORD_KINDS,
  ...USER_RESEARCH_RECORD_KINDS,
  ...USER_RESOURCE_RECORD_KINDS,
  ...USER_HARNESS_RECORD_KINDS,
  ...USER_MEMORY_RECORD_KINDS,
  ...USER_PROCEDURE_RECORD_KINDS,
  ...USER_BRANCH_RECORD_KINDS,
  ...CONTEXT_RECORD_KINDS,
  ...REASONING_RECORD_KINDS,
  ...ORCHESTRATION_RECORD_KINDS,
  'runtime-context-view',
  'runtime-context-current',
  'user-tool-request',
  'program-tool-receipt',
]);
/** Unknown kinds/formats return undefined so the composition policy must fail closed. */
export function userRecordRetentionPolicy(
  kind: string,
  id: string,
  raw: unknown,
): UserRetentionResult | undefined {
  return (
    userCoreRecordRetention(kind, id, raw) ??
    userKnowledgeRecordRetention(kind, id, raw) ??
    userResearchRecordRetention(kind, id, raw) ??
    userToolRecordRetention(kind, id, raw) ??
    userResourceRecordRetention(kind, id, raw) ??
    userContextRecordRetention(kind, id, raw) ??
    userHarnessRecordRetention(kind, id, raw) ??
    userMemoryRecordRetention(kind, id, raw) ??
    userProcedureRecordRetention(kind, id, raw) ??
    userBranchRecordRetention(kind, id, raw) ??
    contextRecordRetentionPolicy(kind, id, raw) ??
    orchestrationRecordRetention(kind, raw) ??
    reasoningRecordRetentionPolicy(kind, id, raw)
  );
}
export function userArtifactRetentionPolicy(
  format: string,
  raw: unknown,
): UserRetentionResult | undefined {
  return (
    userCoreArtifactRetention(format, raw) ??
    userKnowledgeArtifactRetention(format, raw) ??
    userResearchArtifactRetention(format, raw) ??
    userToolArtifactRetention(format, raw) ??
    userResourceArtifactRetention(format, raw) ??
    userContextArtifactRetention(format, raw) ??
    userHarnessArtifactRetention(format, raw) ??
    userMemoryArtifactRetention(format, raw) ??
    userProcedureArtifactRetention(format, raw) ??
    userBranchArtifactRetention(format, raw) ??
    contextArtifactRetentionPolicy(format, raw) ??
    reasoningArtifactRetentionPolicy(format, raw)
  );
}
export function userEventRetentionPolicy(
  type: string,
  raw: unknown,
): UserRetentionResult | undefined {
  return (
    lifecycleEventRetentionPolicy(type, raw) ??
    userHarnessEventRetention(type, raw) ??
    userAuthorityEventRetention(type, raw) ??
    userMemoryEventRetention(type, raw) ??
    userToolEventRetention(type, raw) ??
    userResourceEventRetentionPolicy(type, raw) ??
    contextEventRetentionPolicy(type, raw) ??
    reasoningEventRetentionPolicy(type, raw)
  );
}
export function userReceiptValueRetentionPolicy(raw: unknown): UserRetentionResult | undefined {
  return (
    lifecycleReceiptRetentionPolicy(raw) ??
    userDomainReceiptRetention(raw) ??
    resourceReceiptValueRetentionPolicy(raw) ??
    contextReceiptValueRetentionPolicy(raw) ??
    reasoningReceiptValueRetentionPolicy(raw)
  );
}
