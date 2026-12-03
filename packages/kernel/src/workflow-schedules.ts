import { canonicalJson } from '../../contracts/src/index.js';
import type { WorkflowCommandSchema, WorkflowSchedule } from '../../contracts/src/workflow.js';
import type { z } from 'zod';
import { advancePast, assertTimeZone, firstOccurrenceAfter } from './recurrence.js';
import { withAnchor, CATCH_UP_HORIZON_MS } from './scheduled-task-state.js';
import {
  currentWorkflowDefinition,
  readWorkflowDefinition,
  workflowArguments,
} from './workflow-definition.js';
import { workflowDigest, workflowError, type WorkflowRecords } from './workflow-records.js';

type Command = z.output<typeof WorkflowCommandSchema>;
type ScheduleCommand = Extract<
  Command,
  { action: 'schedule' | 'schedules' | 'pause_schedule' | 'resume_schedule' }
>;

export class WorkflowSchedules {
  constructor(
    private readonly records: WorkflowRecords,
    private readonly started?: (scheduleId: string, workflowId: string) => void,
  ) {}
  list(): WorkflowSchedule[] {
    return this.records.store.listRecords('workflow-schedule');
  }

  manage(input: ScheduleCommand) {
    if (input.action === 'schedules') return this.list();
    const prior = this.records.store.getRecord<WorkflowSchedule>(
      'workflow-schedule',
      input.scheduleId,
    );
    if ((prior?.revision ?? null) !== input.expectedRevision)
      workflowError('WORKFLOW_SCHEDULE_CONFLICT');
    if (input.action === 'schedule') return this.configure(input, prior);
    if (!prior) workflowError('WORKFLOW_SCHEDULE_NOT_FOUND');
    if (prior.state === 'COMPLETE') workflowError('WORKFLOW_SCHEDULE_CLOSED');
    prior.revision++;
    prior.state = input.action === 'pause_schedule' ? 'PAUSED' : 'ACTIVE';
    if (prior.state === 'ACTIVE')
      prior.nextAt = firstOccurrenceAfter(prior.recurrence, prior.timeZone, Date.now());
    this.records.store.putRecord('workflow-schedule', prior.id, prior);
    return prior;
  }

  private configure(
    input: Extract<ScheduleCommand, { action: 'schedule' }>,
    prior?: WorkflowSchedule,
  ) {
    const ref = currentWorkflowDefinition(
      this.records.store,
      input.definitionId,
      input.definitionRevision,
    );
    const definition = readWorkflowDefinition(this.records.artifacts, ref.definitionHash);
    const parametersHash = this.records.artifacts.put(
      canonicalJson(workflowArguments(definition, input.parameters)),
    ).hash;
    assertTimeZone(input.timeZone);
    const now = new Date();
    const recurrence = withAnchor(input.recurrence, input.timeZone, now);
    const nextAt = firstOccurrenceAfter(recurrence, input.timeZone, now.getTime());
    const record: WorkflowSchedule = {
      id: input.scheduleId,
      definitionId: ref.id,
      definitionRevision: ref.revision,
      definitionHash: ref.definitionHash,
      parametersHash,
      recurrence,
      timeZone: input.timeZone,
      maxRuns: input.maxRuns,
      revision: (prior?.revision ?? 0) + 1,
      state: nextAt === null ? 'COMPLETE' : 'ACTIVE',
      nextAt,
      runs: 0,
      lastRunId: null,
    };
    this.records.store.putRecord('workflow-schedule', record.id, record);
    return record;
  }

  tick(now: number) {
    for (const schedule of this.list()) {
      if (schedule.state !== 'ACTIVE' || schedule.nextAt === null || schedule.nextAt > now)
        continue;
      const due = schedule.nextAt;
      const recent = now - due <= CATCH_UP_HORIZON_MS;
      const previous = schedule.lastRunId ? this.records.run(schedule.lastRunId) : null;
      if (recent && !['RUNNING', 'PAUSED', 'CANCELLING'].includes(previous?.state ?? '')) {
        const runId = 'workflow-scheduled-' + workflowDigest([schedule.id, schedule.revision, due]);
        this.records.start(
          {
            runId,
            definitionId: schedule.definitionId,
            expectedRevision: schedule.definitionRevision,
            parameters: {},
            ownerTaskId: null,
          },
          {
            id: schedule.definitionId,
            revision: schedule.definitionRevision,
            definitionHash: schedule.definitionHash,
          },
          schedule.parametersHash,
        );
        this.started?.(schedule.id, runId);
        schedule.lastRunId = runId;
        schedule.runs++;
      }
      schedule.revision++;
      schedule.nextAt =
        schedule.runs >= schedule.maxRuns
          ? null
          : advancePast(schedule.recurrence, schedule.timeZone, due, now);
      if (schedule.nextAt === null) schedule.state = 'COMPLETE';
      this.records.store.putRecord('workflow-schedule', schedule.id, schedule);
    }
  }
}
