import { canonicalJson } from '../../contracts/src/index.js';
import {
  WorkflowCommandSchema,
  type WorkflowDefinitionRecord,
  type WorkflowRun,
} from '../../contracts/src/workflow.js';
import {
  currentWorkflowDefinition,
  readWorkflowDefinition,
  validateWorkflow,
} from './workflow-definition.js';
import { workflowDigest, workflowError, type WorkflowRecords } from './workflow-records.js';
import { WorkflowSchedules } from './workflow-schedules.js';

export class WorkflowAuthority {
  readonly schedules: WorkflowSchedules;
  constructor(
    private readonly records: WorkflowRecords,
    private readonly write: <T>(action: () => T) => T,
    scheduleStarted?: (scheduleId: string, workflowId: string) => void,
  ) {
    this.schedules = new WorkflowSchedules(records, scheduleStarted);
  }

  manage(raw: unknown): unknown {
    const input = WorkflowCommandSchema.parse(raw);
    const { store, artifacts } = this.records;
    switch (input.action) {
      case 'definitions':
        return store.listRecords<WorkflowDefinitionRecord>('workflow-definition');
      case 'definition': {
        const record = currentWorkflowDefinition(store, input.definitionId);
        return { record, definition: readWorkflowDefinition(artifacts, record.definitionHash) };
      }
      case 'define':
        return this.write(() => {
          const { definition, expectedRevision } = input;
          const prior = store.getRecord<WorkflowDefinitionRecord>(
            'workflow-definition',
            definition.id,
          );
          if ((prior?.revision ?? null) !== expectedRevision)
            workflowError('WORKFLOW_REVISION_CONFLICT');
          validateWorkflow(definition);
          const definitionHash = artifacts.put(canonicalJson(definition)).hash;
          const record: WorkflowDefinitionRecord = {
            id: definition.id,
            revision: (prior?.revision ?? 0) + 1,
            name: definition.name,
            definitionHash,
            updatedAt: Date.now(),
          };
          store.putRecord('workflow-definition', record.id, record);
          return record;
        });
      case 'start':
        return this.write(() => {
          const prior = store.getRecord<WorkflowRun>('workflow-run', input.input.runId);
          if (prior) {
            if (prior.requestHash !== workflowDigest(input.input))
              workflowError('WORKFLOW_RUN_ID_CONFLICT');
            return this.records.project(prior);
          }
          const ref = currentWorkflowDefinition(
            store,
            input.input.definitionId,
            input.input.expectedRevision,
          );
          return this.records.project(this.records.start(input.input, ref));
        });
      case 'get':
        return this.records.project(this.records.run(input.runId));
      case 'list':
        return this.records
          .runs()
          .filter((run) => !input.ownerTaskId || run.ownerTaskId === input.ownerTaskId)
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(0, input.limit);
      case 'result': {
        const run = this.records.run(input.runId);
        return {
          run: this.records.project(run),
          result: run.resultHash ? this.records.result(run.resultHash) : null,
        };
      }
      case 'pause':
      case 'resume':
      case 'cancel':
        return this.write(() => this.control(input));
      default:
        return this.write(() => this.schedules.manage(input));
    }
  }

  private control(
    input: Extract<
      ReturnType<typeof WorkflowCommandSchema.parse>,
      { action: 'pause' | 'resume' | 'cancel' }
    >,
  ) {
    const run = this.records.run(input.runId);
    if (run.revision !== input.expectedRevision) workflowError('WORKFLOW_REVISION_CONFLICT');
    if (input.action === 'pause' && run.state === 'RUNNING')
      this.records.transition(run, 'PAUSED', 'USER_PAUSED');
    else if (input.action === 'resume' && run.state === 'PAUSED') {
      if (run.deadlineAt <= Date.now()) workflowError('WORKFLOW_DEADLINE_EXPIRED');
      this.records.transition(run, 'RUNNING');
    } else if (input.action === 'cancel' && ['RUNNING', 'PAUSED'].includes(run.state))
      this.records.transition(run, 'CANCELLING', 'USER_CANCELLED');
    else workflowError('WORKFLOW_STATE_CONFLICT');
    const { output } = readWorkflowDefinition(this.records.artifacts, run.definitionHash);
    this.records.finish(run, output);
    return this.records.project(run);
  }
}
