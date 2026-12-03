import { z } from 'zod';
import { ArtifactHashSchema, IdentifierSchema } from '../../contracts/src/index.js';
import { SessionGoalSchema } from '../../contracts/src/session-goal.js';
import { IdleTicketSchema } from '../../contracts/src/idle-ticket.js';
import { HistoryImportReportSchema } from '../../contracts/src/history-import.js';
import { GatewayReceiptSchema, GatewayRouteSchema } from '../../contracts/src/gateway.js';
import { LocationRecordSchema } from '../../contracts/src/execution-location.js';
import {
  CompanionDeviceSchema,
  CompanionLeaseSchema,
  CompanionTicketSchema,
} from '../../contracts/src/companion.js';
import { ProgramBrokerUsageSchema } from '../../contracts/src/program-broker.js';
import {
  WorkflowDefinitionRecordSchema,
  WorkflowRunSchema,
  WorkflowScheduleSchema,
  WorkflowStepRecordSchema,
} from '../../contracts/src/workflow.js';
import { ProgramStateRecordSchema } from './program-state.js';
import {
  WorkboardCardSchema,
  WorkboardDeliverySchema,
  WorkboardReviewSchema,
} from '../../contracts/src/workboard.js';
import { referencedArtifacts, retentionResult } from './retention-user-common.js';

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const records: Record<string, z.ZodType> = {
  'session-goal': SessionGoalSchema,
  'idle-ticket': IdleTicketSchema,
  'history-import': HistoryImportReportSchema,
  'session-bundle-import': z.strictObject({
    taskId: IdentifierSchema,
    manifestHash: ArtifactHashSchema,
    artifactHashes: z.array(ArtifactHashSchema).max(200_000),
    compactedMessages: z.literal(true).optional(),
  }),
  'companion-ticket': CompanionTicketSchema,
  'companion-device': CompanionDeviceSchema,
  'companion-lease': CompanionLeaseSchema,
  'companion-token': z.strictObject({ deviceId: IdentifierSchema }),
  'gateway-route': GatewayRouteSchema,
  'gateway-receipt': GatewayReceiptSchema,
  'execution-location': LocationRecordSchema,
  'execution-location-revision': LocationRecordSchema,
  'workboard-card': WorkboardCardSchema,
  'workboard-delivery': WorkboardDeliverySchema,
  'workboard-review': WorkboardReviewSchema,
  'team-managed-session': z.strictObject({ taskId: IdentifierSchema }),
  'program-broker-usage': ProgramBrokerUsageSchema,
  'program-owner-state': ProgramStateRecordSchema,
  'workflow-definition': WorkflowDefinitionRecordSchema,
  'workflow-run': WorkflowRunSchema,
  'workflow-step': WorkflowStepRecordSchema,
  'workflow-schedule': WorkflowScheduleSchema,
  'session-goal-charge': z.strictObject({
    taskId: IdentifierSchema,
    goalId: IdentifierSchema,
    goalRevision: count,
    reserved: count,
    used: count.nullable(),
  }),
};
export const ORCHESTRATION_RECORD_KINDS = Object.freeze(Object.keys(records));

export function orchestrationRecordRetention(kind: string, raw: unknown) {
  if (!Object.hasOwn(records, kind)) return undefined;
  const value = records[kind]!.parse(raw);
  return retentionResult(
    referencedArtifacts(value, [
      ['delivery.artifactHash', 'opaque'],
      ['originalHash', 'opaque'],
      ['attachments.*.artifactHash', 'opaque'],
      ['definitionHash', 'opaque'],
      ['parametersHash', 'opaque'],
      ['resultHash', 'opaque'],
      ['outputHash', 'opaque'],
      ...(kind === 'session-bundle-import'
        ? [['manifestHash', 'opaque'] as const, ['artifactHashes.*', 'opaque'] as const]
        : []),
      ...(kind === 'workboard-delivery' ? [['artifactHash', 'opaque'] as const] : []),
    ]),
  );
}
