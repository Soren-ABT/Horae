import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  canonicalJson,
  HoraeError,
  IdentifierSchema,
  JsonValueSchema,
  type JsonValue,
} from '../../contracts/src/index.js';
import type {
  WorkflowDefinition,
  WorkflowRun,
  WorkflowStep,
} from '../../contracts/src/workflow.js';
import {
  pauseForRestart,
  readOrchestrationSession,
  type OrchestrationTasks,
} from './orchestration-session.js';
import { buildWorkflowScriptInput, readWorkflowDefinition } from './workflow-definition.js';
import {
  workflowError,
  workflowResultBytes,
  workflowStepKey,
  type WorkflowRecords,
} from './workflow-records.js';
import { readSessionRunResult } from './session-read.js';
import type { WorkflowSchedules } from './workflow-schedules.js';

const id = IdentifierSchema;
const leaseRef = z.strictObject({ runId: id, nodeId: id, leaseId: id });
const claimInput = z.strictObject({
  held: z.array(z.string().regex(/^[a-f0-9]{64}$/u)).max(32),
  limit: z.number().int().min(0).max(8),
});
const outcomeInput = leaseRef.extend({
  state: z.enum(['SUCCEEDED', 'FAILED', 'PAUSED', 'CANCELLED']),
  reason: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{1,80}$/u)
    .optional(),
  output: JsonValueSchema.optional(),
});
type Outcome = z.infer<typeof outcomeInput>;
type Desired = 'RUN' | 'PAUSE' | 'STOP';
export interface WorkflowRelease {
  key: string;
  step: WorkflowStep;
  desired: Desired;
  deadlineAt: number;
  node: WorkflowDefinition['steps'][number];
  input: ReturnType<typeof buildWorkflowScriptInput> | null;
  resumeChild: boolean;
}

const running = (kind: WorkflowRun['state']): Desired =>
  kind === 'RUNNING' ? 'RUN' : kind === 'PAUSED' ? 'PAUSE' : 'STOP';

export class WorkflowExecution {
  constructor(
    private readonly records: WorkflowRecords,
    private readonly schedules: WorkflowSchedules,
    private readonly write: <T>(action: () => T) => T,
    private readonly ownerEpoch: number,
    private readonly tasks: Pick<OrchestrationTasks, 'userPause'>,
  ) {}

  claim(raw: unknown): WorkflowRelease[] {
    const input = claimInput.parse(raw);
    return this.write(() => {
      const now = Date.now();
      this.schedules.tick(now);
      const held = new Set(input.held);
      const result: WorkflowRelease[] = [];
      for (const run of this.records
        .runs()
        .filter((r) => r.state !== 'SUCCEEDED' && r.state !== 'CANCELLED')
        .sort((a, b) => a.createdAt - b.createdAt)) {
        if (result.length >= input.limit) break;
        const batch = this.claimRun(run, held, input.limit - result.length, now);
        result.push(...batch);
      }
      return result;
    });
  }

  private claimRun(
    run: WorkflowRun,
    held: Set<string>,
    limit: number,
    now: number,
  ): WorkflowRelease[] {
    const steps = this.records.steps(run.id);
    if (
      run.state === 'FAILED' &&
      !steps.some((step) => step.status === 'RELEASED' || step.status === 'PAUSED')
    )
      return [];
    if (['RUNNING', 'PAUSED'].includes(run.state)) this.checkDeadline(run, now);
    const definition = readWorkflowDefinition(this.records.artifacts, run.definitionHash);
    const byNode = new Map(steps.map((step) => [step.nodeId, step]));
    const desired = running(run.state);
    const active = steps.filter((step) => held.has(workflowStepKey(run.id, step.nodeId))).length;
    const slots = Math.max(0, Math.min(limit, definition.parallelism - active));
    const leases: WorkflowRelease[] = [];
    for (const node of definition.steps) {
      if (leases.length >= slots || running(run.state) !== desired) break;
      const step = byNode.get(node.id)!;
      const key = workflowStepKey(run.id, node.id);
      if (held.has(key) || !this.canClaim(desired, step, node, byNode)) continue;
      const lease = this.prepare(run, step, node, byNode, key, desired, now);
      if (lease) leases.push(lease);
    }
    this.records.finish(run, definition.output);
    return leases;
  }

  private checkDeadline(run: WorkflowRun, now: number): void {
    if (run.deadlineAt <= now) this.records.transition(run, 'FAILED', 'WORKFLOW_DEADLINE_EXPIRED');
    else if (
      run.ownerTaskId &&
      readOrchestrationSession(this.records.store, run.ownerTaskId).task.status === 'CANCELLED'
    )
      this.records.transition(run, 'CANCELLING', 'WORKFLOW_OWNER_CANCELLED');
  }

  private canClaim(
    desired: Desired,
    step: WorkflowStep,
    node: WorkflowDefinition['steps'][number],
    all: Map<string, WorkflowStep>,
  ): boolean {
    if (step.status === 'RELEASED') return true;
    if (desired === 'STOP') return step.status === 'PAUSED' && !!step.childRunId;
    return (
      desired === 'RUN' &&
      ['PENDING', 'PAUSED'].includes(step.status) &&
      node.dependencies.every((name) => all.get(name)?.status === 'SUCCEEDED')
    );
  }

  private prepare(
    run: WorkflowRun,
    step: WorkflowStep,
    node: WorkflowDefinition['steps'][number],
    all: Map<string, WorkflowStep>,
    key: string,
    desired: Desired,
    now: number,
  ): WorkflowRelease | null {
    const resumeChild = step.status === 'PAUSED';
    let input: WorkflowRelease['input'] = null;
    if (desired === 'RUN') {
      try {
        const params = this.records.result(run.parametersHash) as Record<string, JsonValue>;
        const deps = Object.fromEntries(
          node.dependencies.map((dep) => [dep, this.records.result(all.get(dep)!.outputHash!)]),
        );
        input = buildWorkflowScriptInput(params, deps);
      } catch (error) {
        step.status = 'FAILED';
        step.reason = error instanceof HoraeError ? error.code : 'WORKFLOW_INPUT_UNAVAILABLE';
        this.records.writeStep(run, step);
        this.records.transition(run, 'FAILED', step.reason);
        return null;
      }
    }
    if (step.status !== 'RELEASED' || step.runtimeOwnerEpoch !== this.ownerEpoch) {
      step.leaseId = randomUUID();
      step.runtimeOwnerEpoch = this.ownerEpoch;
      if (step.status === 'PAUSED' && step.kind === 'script') step.startedAt = null;
      step.startedAt ??= now;
      step.status = 'RELEASED';
      step.reason = null;
      this.records.writeStep(run, step);
    }
    return {
      key,
      step,
      desired,
      node,
      input,
      resumeChild,
      deadlineAt: Math.min(run.deadlineAt, step.startedAt! + node.timeoutMs),
    };
  }

  private current(raw: z.infer<typeof leaseRef>) {
    const run = this.records.run(raw.runId);
    const step = this.records.step(raw.runId, raw.nodeId);
    if (
      step.leaseId !== raw.leaseId ||
      step.runtimeOwnerEpoch !== this.ownerEpoch ||
      step.status !== 'RELEASED'
    )
      workflowError('WORKFLOW_LEASE_CHANGED');
    return { run, step, desired: running(run.state) };
  }

  inspect(raw: unknown) {
    return this.current(leaseRef.parse(raw));
  }

  bindAgent(raw: unknown): void {
    const input = leaseRef.extend({ childRunId: id }).parse(raw);
    this.write(() => {
      const { run, step } = this.current(input);
      if (step.kind !== 'agent' || !step.childTaskId) workflowError('WORKFLOW_AGENT_MISMATCH');
      const child = readOrchestrationSession(this.records.store, step.childTaskId);
      if (
        child.run?.id !== input.childRunId ||
        (step.childRunId && step.childRunId !== input.childRunId)
      )
        workflowError('WORKFLOW_AGENT_MISMATCH');
      if (step.childRunId) return;
      step.childRunId = child.run.id;
      this.records.writeStep(run, step);
    });
  }

  observe(raw: unknown): void {
    const input = outcomeInput.parse(raw);
    this.write(() => {
      const { run, step, desired } = this.current(input);
      step.status = desired === 'STOP' ? 'CANCELLED' : input.state;
      step.reason = input.reason ?? null;
      if (step.status === 'SUCCEEDED') this.output(step, input);
      step.leaseId = null;
      step.runtimeOwnerEpoch = null;
      this.records.writeStep(run, step);
      this.records.finish(
        run,
        readWorkflowDefinition(this.records.artifacts, run.definitionHash).output,
      );
    });
  }

  private output(step: WorkflowStep, input: Outcome): void {
    let value = input.output;
    if (step.kind === 'agent') {
      if (!step.childRunId || !step.childTaskId) workflowError('WORKFLOW_AGENT_MISMATCH');
      const result = readSessionRunResult(this.records.store, this.records.artifacts, {
        taskId: step.childTaskId,
        runId: step.childRunId,
      });
      if (result.run.outcome !== 'DELIVERED' || !result.lastMessage)
        workflowError('WORKFLOW_AGENT_UNSETTLED');
      value = result.lastMessage.text;
    }
    if (value === undefined) workflowError('WORKFLOW_OUTPUT_MISSING');
    const output = canonicalJson(value);
    if (Buffer.byteLength(output) > workflowResultBytes)
      workflowError('WORKFLOW_STEP_OUTPUT_LIMIT');
    step.outputHash = this.records.artifacts.put(output).hash;
  }

  suspendForShutdown(): string[] {
    return this.write(() => {
      const preserved = new Set<string>();
      for (const run of this.records.runs()) {
        if (!['RUNNING', 'PAUSED', 'CANCELLING'].includes(run.state)) continue;
        if (run.ownerTaskId) {
          const session = readOrchestrationSession(this.records.store, run.ownerTaskId);
          pauseForRestart(this.records.store, this.tasks, session.task, session.run, false);
          preserved.add(run.ownerTaskId);
        }
        for (const { childTaskId, kind, status } of this.records.steps(run.id)) {
          if (kind !== 'agent' || !childTaskId || !['RELEASED', 'PAUSED'].includes(status))
            continue;
          const session = this.records.store.getRecord('user-state', childTaskId)
            ? readOrchestrationSession(this.records.store, childTaskId)
            : null;
          if (!session) continue;
          pauseForRestart(
            this.records.store,
            this.tasks,
            session.task,
            session.run,
            run.state === 'RUNNING',
          );
          preserved.add(childTaskId);
        }
      }
      return [...preserved];
    });
  }
}
