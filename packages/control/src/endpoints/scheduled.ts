import { ScheduledCoordinator } from '../scheduled-coordinator.js';
import { KernelClient } from '../../../kernel/src/index.js';
import {
  CancelScheduleInputSchema,
  CreateScheduleInputSchema,
  GetScheduleInputSchema,
  type Schedule,
} from '../../../contracts/src/schedule.js';
import {
  AckScheduledFailureInputSchema,
  CreateScheduledTaskInputSchema,
  DeleteScheduledTaskInputSchema,
  GetScheduledTaskInputSchema,
  ListScheduledFailuresInputSchema,
  ListScheduledRunsInputSchema,
  ListScheduledTasksInputSchema,
  RestoreScheduledTaskInputSchema,
  RunScheduledTaskInputSchema,
  SetScheduledTaskStateInputSchema,
  UpdateScheduledTaskInputSchema,
  type ScheduledFailure,
  type ScheduledRun,
  type ScheduledTaskView,
} from '../../../contracts/src/scheduled-task.js';
import type { Identity, Applied } from '../endpoint-types.js';
export interface ScheduledPorts {
  client: Pick<KernelClient, 'request'>;
  changed: () => void;
  mutateScheduled: (method: string, input: unknown) => Promise<ScheduledTaskView>;
  background: boolean;
  scheduled: ScheduledCoordinator;
}
async function handleUserSchedule(ports: ScheduledPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.userGetSchedule', GetScheduleInputSchema.parse(raw));
}
async function handleUserCreateSchedule(
  ports: ScheduledPorts,
  method: 'desktop.userCreateSchedule' | 'desktop.userCancelSchedule',
  raw: unknown,
  identity: Identity | undefined,
): Promise<unknown> {
  const input =
    method === 'desktop.userCreateSchedule'
      ? CreateScheduleInputSchema.parse(raw)
      : CancelScheduleInputSchema.parse(raw);
  const target =
    method === 'desktop.userCreateSchedule'
      ? 'control.userCreateSchedule'
      : 'control.userCancelSchedule';
  const result = await ports.client.request<Applied<Schedule>>(target, {
    ...identity!,
    input,
  });
  ports.changed();
  return result.result;
}
async function handleScheduledTasks(ports: ScheduledPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.scheduledList', ListScheduledTasksInputSchema.parse(raw));
}
async function handleScheduledTask(ports: ScheduledPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.scheduledGet', GetScheduledTaskInputSchema.parse(raw));
}
async function handleScheduledRuns(ports: ScheduledPorts, raw: unknown): Promise<unknown> {
  return ports.client.request('control.scheduledRuns', ListScheduledRunsInputSchema.parse(raw));
}
async function handleScheduledFailures(ports: ScheduledPorts, raw: unknown): Promise<unknown> {
  return ports.client.request(
    'control.scheduledFailures',
    ListScheduledFailuresInputSchema.parse(raw),
  );
}
async function handleScheduledFailureAck(ports: ScheduledPorts, raw: unknown): Promise<unknown> {
  const failure = await ports.client.request<ScheduledFailure>(
    'control.scheduledFailureAck',
    AckScheduledFailureInputSchema.parse(raw),
  );
  ports.changed();
  return failure;
}
async function handleScheduledTaskCreate(ports: ScheduledPorts, raw: unknown): Promise<unknown> {
  return ports.mutateScheduled(
    'control.scheduledCreate',
    CreateScheduledTaskInputSchema.parse(raw),
  );
}
async function handleScheduledTaskUpdate(ports: ScheduledPorts, raw: unknown): Promise<unknown> {
  return ports.mutateScheduled(
    'control.scheduledUpdate',
    UpdateScheduledTaskInputSchema.parse(raw),
  );
}
async function handleScheduledTaskPause(ports: ScheduledPorts, raw: unknown): Promise<unknown> {
  return ports.mutateScheduled(
    'control.scheduledPause',
    SetScheduledTaskStateInputSchema.parse(raw),
  );
}
async function handleScheduledTaskResume(ports: ScheduledPorts, raw: unknown): Promise<unknown> {
  return ports.mutateScheduled(
    'control.scheduledResume',
    SetScheduledTaskStateInputSchema.parse(raw),
  );
}
async function handleScheduledTaskDelete(ports: ScheduledPorts, raw: unknown): Promise<unknown> {
  return ports.mutateScheduled(
    'control.scheduledDelete',
    DeleteScheduledTaskInputSchema.parse(raw),
  );
}
async function handleScheduledTaskRestore(ports: ScheduledPorts, raw: unknown): Promise<unknown> {
  return ports.mutateScheduled(
    'control.scheduledRestore',
    RestoreScheduledTaskInputSchema.parse(raw),
  );
}
async function handleScheduledTaskRun(ports: ScheduledPorts, raw: unknown): Promise<unknown> {
  const run = await ports.client.request<ScheduledRun>(
    'control.scheduledRunNow',
    RunScheduledTaskInputSchema.parse(raw),
  );
  ports.changed();
  if (ports.background) void ports.scheduled.wake();
  return run;
}
export const ScheduledEndpoints = {
  'desktop.userSchedule': handleUserSchedule,
  'desktop.userCreateSchedule': (
    ports: ScheduledPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleUserCreateSchedule(ports, 'desktop.userCreateSchedule', raw, identity),
  'desktop.userCancelSchedule': (
    ports: ScheduledPorts,
    raw: unknown,
    identity: Identity | undefined,
  ) => handleUserCreateSchedule(ports, 'desktop.userCancelSchedule', raw, identity),
  'desktop.scheduledTasks': handleScheduledTasks,
  'desktop.scheduledTask': handleScheduledTask,
  'desktop.scheduledRuns': handleScheduledRuns,
  'desktop.scheduledFailures': handleScheduledFailures,
  'desktop.scheduledFailureAck': handleScheduledFailureAck,
  'desktop.scheduledTaskCreate': handleScheduledTaskCreate,
  'desktop.scheduledTaskUpdate': handleScheduledTaskUpdate,
  'desktop.scheduledTaskPause': handleScheduledTaskPause,
  'desktop.scheduledTaskResume': handleScheduledTaskResume,
  'desktop.scheduledTaskDelete': handleScheduledTaskDelete,
  'desktop.scheduledTaskRestore': handleScheduledTaskRestore,
  'desktop.scheduledTaskRun': handleScheduledTaskRun,
};
