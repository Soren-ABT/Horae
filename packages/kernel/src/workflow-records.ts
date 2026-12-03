import { createHash } from 'node:crypto';
import {
  canonicalJson,
  HoraeError,
  JsonValueSchema,
  type JsonValue,
} from '../../contracts/src/index.js';
import type {
  WorkflowDefinition,
  WorkflowDefinitionRecord,
  WorkflowRun,
  WorkflowRunRequest,
  WorkflowStep,
} from '../../contracts/src/workflow.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { readOrchestrationSession } from './orchestration-session.js';
import { readWorkflowDefinition, workflowArguments } from './workflow-definition.js';

export const workflowDigest = (value: unknown) =>
  createHash('sha256').update(canonicalJson(value)).digest('hex');
export const workflowStepKey = (runId: string, nodeId: string) => workflowDigest([runId, nodeId]);
export const workflowResultBytes = 64 * 1024;
export function workflowError(code: string): never {
  throw new HoraeError(code, code);
}

export class WorkflowRecords {
  constructor(
    readonly store: Store,
    readonly artifacts: ArtifactStore,
  ) {}

  run(id: string): WorkflowRun {
    return (
      this.store.getRecord<WorkflowRun>('workflow-run', id) ??
      workflowError('WORKFLOW_RUN_NOT_FOUND')
    );
  }
  runs(): WorkflowRun[] {
    return this.store.listRecords<WorkflowRun>('workflow-run');
  }
  steps(runId: string): WorkflowStep[] {
    const rows = this.store.db
      .prepare(
        "SELECT json FROM records WHERE kind='workflow-step' AND json_extract(json,'$.runId')=? ORDER BY id",
      )
      .all(runId) as Array<{ json: string }>;
    return rows.map(({ json }) => JSON.parse(json) as WorkflowStep);
  }
  step(runId: string, nodeId: string): WorkflowStep {
    return (
      this.store.getRecord<WorkflowStep>('workflow-step', workflowStepKey(runId, nodeId)) ??
      workflowError('WORKFLOW_STEP_NOT_FOUND')
    );
  }
  project(run: WorkflowRun) {
    return { ...run, steps: this.steps(run.id) };
  }
  result(hash: string): JsonValue {
    return JsonValueSchema.parse(
      JSON.parse(this.artifacts.read(hash, workflowResultBytes).toString('utf8')),
    );
  }
  writeRun(run: WorkflowRun): void {
    run.updatedAt = Date.now();
    this.store.putRecord('workflow-run', run.id, run);
    this.store.appendEvent({
      taskId: run.ownerTaskId,
      type: 'WorkflowRunChanged',
      payload: {
        runId: run.id,
        revision: run.revision,
        state: run.state,
        reason: run.reason,
        resultHash: run.resultHash,
      },
    });
  }
  writeStep(run: WorkflowRun, step: WorkflowStep): void {
    this.store.putRecord('workflow-step', workflowStepKey(step.runId, step.nodeId), step);
    this.store.appendEvent({
      taskId: run.ownerTaskId,
      type: 'WorkflowStepChanged',
      payload: {
        runId: step.runId,
        nodeId: step.nodeId,
        state: step.status,
        reason: step.reason,
        outputHash: step.outputHash,
      },
    });
  }
  transition(run: WorkflowRun, state: WorkflowRun['state'], reason: string | null = null): void {
    run.state = state;
    run.reason = reason;
    run.revision++;
    this.writeRun(run);
    if (['CANCELLING', 'FAILED'].includes(state))
      for (const step of this.steps(run.id))
        if (step.status === 'PENDING' || (step.status === 'PAUSED' && !step.childRunId)) {
          step.status = 'CANCELLED';
          step.reason = reason;
          this.writeStep(run, step);
        }
  }
  start(
    input: WorkflowRunRequest,
    reference: Pick<WorkflowDefinitionRecord, 'id' | 'revision' | 'definitionHash'>,
    suppliedHash?: string,
  ): WorkflowRun {
    const requestHash = workflowDigest(input);
    const prior = this.store.getRecord<WorkflowRun>('workflow-run', input.runId);
    if (prior) {
      if (prior.requestHash !== requestHash) workflowError('WORKFLOW_RUN_ID_CONFLICT');
      return prior;
    }
    if (input.ownerTaskId) readOrchestrationSession(this.store, input.ownerTaskId);
    const definition = readWorkflowDefinition(this.artifacts, reference.definitionHash);
    const argumentsHash =
      suppliedHash ??
      this.artifacts.put(canonicalJson(workflowArguments(definition, input.parameters))).hash;
    const now = Date.now();
    const run: WorkflowRun = {
      id: input.runId,
      requestHash,
      definitionId: reference.id,
      definitionRevision: reference.revision,
      definitionHash: reference.definitionHash,
      parametersHash: argumentsHash,
      ownerTaskId: input.ownerTaskId,
      revision: 1,
      state: 'RUNNING',
      reason: null,
      deadlineAt: now + definition.timeoutMs,
      createdAt: now,
      updatedAt: now,
      resultHash: null,
    };
    this.writeRun(run);
    for (const node of definition.steps) this.initStep(run, node);
    return run;
  }
  private initStep(run: WorkflowRun, node: WorkflowDefinition['steps'][number]): void {
    this.writeStep(run, {
      runId: run.id,
      nodeId: node.id,
      kind: node.kind,
      status: 'PENDING',
      startedAt: null,
      leaseId: null,
      runtimeOwnerEpoch: null,
      childTaskId:
        node.kind === 'agent' ? 'workflow-child-' + workflowStepKey(run.id, node.id) : null,
      childRunId: null,
      outputHash: null,
      reason: null,
    });
  }
  finish(run: WorkflowRun, definitionOutput: string): void {
    const steps = this.steps(run.id);
    if (
      run.state === 'CANCELLING' &&
      steps.every((step) => !['RELEASED', 'PAUSED'].includes(step.status))
    )
      this.transition(run, 'CANCELLED', run.reason);
    if (run.state !== 'RUNNING') return;
    const failed = steps.find((step) => step.status === 'FAILED');
    if (failed) this.transition(run, 'FAILED', failed.reason ?? 'WORKFLOW_STEP_FAILED');
    else if (steps.every((step) => step.status === 'SUCCEEDED')) {
      run.resultHash = steps.find((step) => step.nodeId === definitionOutput)!.outputHash!;
      this.transition(run, 'SUCCEEDED');
    }
  }
}
