import { z } from 'zod';
import { IdentifierSchema, TimestampSchema, type Operation, type Task } from './index.js';
import type { TaskView } from './task-view.js';
import type { UserRunRecord, UserToolRequest } from './user-task.js';

export const TASK_DIAGNOSTICS_MAX_BYTES = 256 * 1024;

export const TaskDiagnosticsInputSchema = z
  .strictObject({
    taskId: IdentifierSchema,
    from: TimestampSchema.optional(),
    through: TimestampSchema.optional(),
  })
  .refine(({ from, through }) => !from || !through || Date.parse(from) <= Date.parse(through), {
    path: ['through'],
    message: '结束时间必须晚于或等于开始时间。',
  });
export type TaskDiagnosticsInput = z.input<typeof TaskDiagnosticsInputSchema>;

export interface DiagnosticArtifactRef {
  hash: string;
  presence: 'present' | 'missing' | 'unavailable';
}

export interface TaskDiagnosticEvent {
  seq: number;
  createdAt: number;
  type: string;
  operationId: string | null;
  toolRequestId: string | null;
}

export type DiagnosticOperation = Pick<
  Operation,
  'id' | 'capability' | 'status' | 'reserve' | 'actualCost' | 'effectOutcome' | 'replayPolicy'
> & {
  artifact: DiagnosticArtifactRef | null;
};
export type DiagnosticToolReceipt = Pick<
  UserToolRequest,
  'id' | 'state' | 'resultStatus' | 'sourceOperationId'
> & {
  capability: string;
  receipt: DiagnosticArtifactRef | null;
  result: DiagnosticArtifactRef | null;
};

export interface TaskDiagnostics {
  kind: 'horae-task-diagnostics';
  version: 1;
  capturedAt: string;
  range: { from: string | null; through: string };
  environment: { platform: string; arch: string; node: string; sqlite: string };
  task: Pick<
    Task,
    | 'id'
    | 'mode'
    | 'status'
    | 'revision'
    | 'inputVersion'
    | 'contractVersion'
    | 'authorizationVersion'
    | 'ownerEpoch'
    | 'createdAt'
    | 'updatedAt'
  >;
  currentRun: Pick<UserRunRecord, 'id' | 'state' | 'reason' | 'stepsAllocated' | 'maxSteps'> | null;
  budget: TaskView['budget'] & { unit: NonNullable<Task['budgetUnit']> };
  events: TaskDiagnosticEvent[];
  operations: DiagnosticOperation[];
  tools: DiagnosticToolReceipt[];
  unresolved: Array<Pick<Operation, 'id' | 'status'>>;
  truncated: { events: boolean; operations: boolean; tools: boolean; unresolved: boolean };
}
