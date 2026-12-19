import {
  projectArtifactRetentionPolicy,
  projectRecordRetentionPolicy,
} from './retention-execution-project.js';
import {
  clusterArtifactRetentionPolicy,
  clusterRecordRetentionPolicy,
} from './retention-execution-cluster.js';
import {
  planningArtifactRetentionPolicy,
  planningRecordRetentionPolicy,
} from './retention-execution-planning.js';
import {
  effectsArtifactRetentionPolicy,
  effectsRecordRetentionPolicy,
} from './retention-execution-effects.js';
import {
  evidenceArtifactRetentionPolicy,
  evidenceRecordRetentionPolicy,
} from './retention-execution-evidence.js';
import { clusterMessageArtifactRetentionPolicy } from './retention-execution-cluster-messages.js';
import {
  operationsRecordRetentionPolicy,
  operationReceiptValueRetentionPolicy,
} from './retention-execution-operations.js';
import {
  scheduledRecordRetentionPolicy,
  scheduledReceiptValueRetentionPolicy,
} from './retention-execution-scheduled.js';
import { executionEventPolicy } from './retention-execution-events.js';
import { executionExtraEventRetentionPolicy } from './retention-execution-events-extra.js';
import { clusterReceiptValueRetentionPolicy } from './retention-execution-receipts.js';
import { clusterContextArtifactRetentionPolicy } from './retention-execution-context.js';
import { scopeToolArtifactRetentionPolicy } from './retention-execution-scope-tools.js';
import { executionControlReceiptRetentionPolicy } from './retention-execution-control-receipts.js';
import {
  evaluationRecordRetentionPolicy,
  evaluationArtifactRetentionPolicy,
  evaluationReceiptValueRetentionPolicy,
  evaluationEventRetentionPolicy,
} from './retention-execution-evaluation.js';
export type {
  ExecutionArtifactFormat,
  ExecutionRetentionResult,
} from './retention-execution-types.js';

export function executionRecordRetentionPolicy(kind: string, id: string, raw: unknown) {
  return (
    projectRecordRetentionPolicy(kind, id, raw) ??
    clusterRecordRetentionPolicy(kind, id, raw) ??
    planningRecordRetentionPolicy(kind, id, raw) ??
    effectsRecordRetentionPolicy(kind, id, raw) ??
    evidenceRecordRetentionPolicy(kind, id, raw) ??
    operationsRecordRetentionPolicy(kind, id, raw) ??
    scheduledRecordRetentionPolicy(kind, id, raw) ??
    evaluationRecordRetentionPolicy(kind, id, raw)
  );
}
export function executionArtifactRetentionPolicy(format: string, raw: unknown) {
  return (
    projectArtifactRetentionPolicy(format, raw) ??
    clusterArtifactRetentionPolicy(format, raw) ??
    planningArtifactRetentionPolicy(format, raw) ??
    effectsArtifactRetentionPolicy(format, raw) ??
    evidenceArtifactRetentionPolicy(format, raw) ??
    clusterMessageArtifactRetentionPolicy(format, raw) ??
    clusterContextArtifactRetentionPolicy(format, raw) ??
    scopeToolArtifactRetentionPolicy(format, raw) ??
    evaluationArtifactRetentionPolicy(format, raw)
  );
}
export function executionEventRetentionPolicy(type: string, raw: unknown) {
  return (
    executionEventPolicy(type, raw) ??
    executionExtraEventRetentionPolicy(type, raw) ??
    evaluationEventRetentionPolicy(type, raw)
  );
}
export function executionReceiptValueRetentionPolicy(raw: unknown) {
  return (
    operationReceiptValueRetentionPolicy(raw) ??
    clusterReceiptValueRetentionPolicy(raw) ??
    scheduledReceiptValueRetentionPolicy(raw) ??
    executionControlReceiptRetentionPolicy(raw) ??
    evaluationReceiptValueRetentionPolicy(raw)
  );
}

export { EXECUTION_EVENT_TYPES } from './retention-execution-events.js';
export { EVALUATION_RECORD_KINDS } from './retention-execution-evaluation.js';
export const EXECUTION_RECORD_KINDS = [
  'approval-policy',
  'approval-request',
  'approval-review',
  'approval-review-policy',
  'approval-root-current',
  'approval-root-wait',
  'background-job',
  'background-job-budget',
  'browser-grant',
  'checkpoint',
  'cluster-action',
  'cluster-current',
  'cluster-knowledge-scope',
  'cluster-message',
  'cluster-operation',
  'cluster-outbox',
  'cluster-pending-tool',
  'cluster-plan',
  'cluster-root-turn',
  'cluster-scope',
  'cluster-send',
  'cluster-tool-result',
  'cluster-tool-scope',
  'cluster-turn',
  'composition-validation',
  'evidence',
  'evidence-patch',
  'evidence-patch-acceptance',
  'evidence-view',
  'evidence-view-read',
  'execution-budget',
  'execution-environment',
  'execution-job',
  'host-exec',
  'host-exec-grant',
  'integration-assembly',
  'navigation-conversation',
  'navigation-preferences',
  'navigation-project',
  'net-fetch',
  'net-fetch-attempt',
  'net-grant',
  'network-grant',
  'web-search-profile',
  'managed-mcp-server',
  'managed-mcp-grant',
  'managed-mcp-defaults',
  'mcp-app-action',
  'plugin-catalog',
  'plugin-install',
  'plugin-version',
  'plugin-hook-run',
  'plugin-tool-hook-veto',
  'user-skill',
  'skill-candidate',
  'skill-activation',
  'video-input',
  'object-transform',
  'object-transform-validation',
  'operation',
  'outbox',
  'permission-state',
  'tool-rule-layer',
  'project-snapshot',
  'project-source',
  'run-preset',
  'run-preset-version',
  'schedule',
  'scheduled-failure',
  'scheduled-run',
  'scheduled-slot',
  'scheduled-slot-day',
  'scheduled-task',
  'scope-object-grant',
  'task',
  'task-work-clock',
  'user-execution-grant',
  'user-project-grant',
  'user-workspace',
  'work-action-snapshot',
  'work-contract-response',
  'work-decision',
  'work-disclosure',
  'work-packet-history',
  'work-plan',
  'work-plan-current',
  'task-plan',
  'workspace-review',
  'workspace-revision',
  'workspace-write-budget',
] as const;
