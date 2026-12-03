import { z } from 'zod';
import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import {
  ProcedureValidationCaseSchema,
  type ProcedureValidationCaseInput,
  type ProcedureApply,
  type ProcedurePackage,
  type ProcedureValidationResult,
} from '../../contracts/src/procedures.js';
import type { ObjectToolCall } from '../../contracts/src/objects.js';
import type { WorkspaceRunTool, ExecutionJob } from '../../contracts/src/user-execution.js';
import { ExecutionArtifactManifestSchema } from '../../contracts/src/execution.js';
import { ProjectManifestSchema } from '../../contracts/src/project.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { ObjectAuthority } from './object-state.js';
import { measureRecords } from './condition-impact.js';

const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const NumericDataSchema = z
  .object({
    quantity: z.string().min(1),
    unit: z.string().min(1),
    records: z
      .array(z.object({ id: z.string().min(1), value: z.number().finite() }))
      .min(1)
      .max(10000),
  })
  .refine((v) => new Set(v.records.map((r) => r.id)).size === v.records.length);
const MetricSchema = z.enum(['COUNT', 'SUM', 'MEAN', 'P95_NEAREST_RANK']);

export interface ProcedureApplication {
  taskId: string;
  scopeId: string | null;
  requestId: string;
  version: string;
  originalCall: ProcedureApply;
  compiledCall: Extract<ObjectToolCall, { name: 'objects.transform' }> | WorkspaceRunTool;
  environmentHash: string;
  inputBindingsHash: string;
  sampleHash: string;
  problemHash: string;
  validationCaseHash?: string;
}
interface ValidationCase {
  caseHash: string;
  body: {
    taskId: string;
    scopeId: string | null;
    authorizationVersion: number;
    inputVersion: number;
    contractVersion: number;
    environmentHash: string | null;
    problemHash: string;
    callHash: string;
    inputBindingsHash: string;
    sampleHash: string;
    validation: ProcedureValidationCaseInput;
  };
  createdSequence: number;
}

export function procedureProblemHash(store: Store, task: Task) {
  const root = store.getRecord<{
    goal: string;
    hardConstraints: unknown;
    acceptanceCriteria: unknown;
  }>('user-root', task.id);
  return digest({
    root: root
      ? {
          goal: root.goal,
          hardConstraints: root.hardConstraints,
          acceptanceCriteria: root.acceptanceCriteria,
        }
      : null,
    messages: store
      .recordsForTask<{ taskId: string; role: string; artifactHash: string }>(
        'user-message',
        task.id,
      )
      .filter((m) => m.role === 'user')
      .map((m) => m.artifactHash)
      .sort(),
  });
}

/** Independent checks over frozen inputs. Registration is exposed only to user control. */
export class ProcedureValidationAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}

  binding(task: Task, scopeId: string | null, call: ProcedureApply, p: ProcedurePackage) {
    const { validationCaseHash: _, ...args } = call.arguments;
    let workspace: string | null = null;
    let files: unknown = null;
    if (p.definition.executor === 'WORKSPACE_RUN') {
      workspace = scopeId
        ? (this.store.getRecord<{ workspaceRevisionHash: string }>('cluster-scope', scopeId)
            ?.workspaceRevisionHash ?? null)
        : (this.store.getRecord<{ revisionHash: string }>('user-workspace', task.id)
            ?.revisionHash ?? null);
      if (workspace) {
        const revision = JSON.parse(this.artifacts.read(workspace).toString('utf8'));
        files = ProjectManifestSchema.parse(
          JSON.parse(this.artifacts.read(revision.project.manifestHash).toString('utf8')),
        ).entries.map((e) => ({ path: e.path, artifactHash: e.artifactHash }));
      }
    }
    const sample = {
      inputs: args.inputs
        .map((i) => ({ inputId: i.inputId, version: i.version }))
        .sort((a, b) => a.inputId.localeCompare(b.inputId)),
      parameters: args.parameters,
      conditions: args.conditions,
      expectedItemIds: args.expectedItemIds,
      files,
    };
    return {
      callHash: digest({ ...call, arguments: args }),
      inputBindingsHash: digest({ sample, workspace }),
      // Different questions/parameters over the same observations are still the same sample.
      sampleHash: digest({ inputs: sample.inputs, files }),
    };
  }

  register(task: Task, scopeId: string | null, p: ProcedurePackage, raw: unknown) {
    return this.store.transaction(() => {
      const validation = ProcedureValidationCaseSchema.parse(raw);
      if (
        validation.call.arguments.version !== p.version ||
        validation.call.arguments.validationCaseHash
      )
        throw new HoraeError(
          'PROCEDURE_CASE_VERSION',
          'Register an exact call without a prior case reference',
        );
      if (
        p.definition.executor === 'WORKSPACE_RUN' &&
        validation.expected === 'PASS' &&
        !validation.expectedArtifacts?.length
      )
        throw new HoraeError(
          'PROCEDURE_CASE_ASSERTIONS_REQUIRED',
          'Freeze expected behavior artifacts before validating a workspace procedure',
        );
      if (
        new Set(validation.expectedArtifacts?.map((a) => a.path)).size !==
        (validation.expectedArtifacts?.length ?? 0)
      )
        throw new HoraeError('PROCEDURE_CASE_ASSERTIONS', 'Expected artifact paths must be unique');
      for (const expected of validation.expectedArtifacts ?? [])
        this.artifacts.read(expected.artifactHash);
      for (const input of validation.call.arguments.inputs)
        new ObjectAuthority(this.store, this.artifacts).get(
          task,
          scopeId,
          input.objectId,
          input.version,
        );
      const identity = this.binding(task, scopeId, validation.call, p);
      const body: ValidationCase['body'] = {
        taskId: task.id,
        scopeId,
        authorizationVersion: task.authorizationVersion,
        inputVersion: task.inputVersion,
        contractVersion: task.contractVersion,
        environmentHash:
          this.store.getRecord<{ environmentHash: string }>('user-execution-grant', task.id)
            ?.environmentHash ?? null,
        problemHash: procedureProblemHash(this.store, task),
        ...identity,
        validation,
      };
      const caseHash = this.artifacts.put(canonicalJson(body)).hash;
      if (this.store.getRecord('procedure-validation-case', caseHash))
        return { caseHash, expected: validation.expected, family: validation.family };
      const attempted = this.store
        .listRecords<ProcedureApplication>('procedure-application')
        .some(
          (a) =>
            a.taskId === task.id &&
            a.version === p.version &&
            a.inputBindingsHash === identity.inputBindingsHash,
        );
      const rejected = this.store
        .listRecords<{ taskId: string; version: string; inputBindingsHash: string }>(
          'procedure-rejection',
        )
        .some(
          (a) =>
            a.taskId === task.id &&
            a.version === p.version &&
            a.inputBindingsHash === identity.inputBindingsHash,
        );
      if (attempted || rejected)
        throw new HoraeError(
          'PROCEDURE_CASE_TOO_LATE',
          'Freeze the validation case before its first application',
        );
      const createdSequence = this.store.appendEvent({
        taskId: task.id,
        type: 'ProcedureValidationCaseRegistered',
        payload: { caseHash, version: p.version, expected: validation.expected },
      });
      this.store.putRecord('procedure-validation-case', caseHash, {
        caseHash,
        body,
        createdSequence,
      } satisfies ValidationCase);
      return { caseHash, expected: validation.expected, family: validation.family };
    });
  }

  caseFor(task: Task, scopeId: string | null, call: ProcedureApply, p: ProcedurePackage) {
    const caseHash = call.arguments.validationCaseHash;
    if (!caseHash) return null;
    const record = this.store.getRecord<ValidationCase>('procedure-validation-case', caseHash);
    const identity = this.binding(task, scopeId, call, p);
    const env = this.store.getRecord<{ environmentHash: string }>('user-execution-grant', task.id);
    if (
      !record ||
      canonicalJson(record.body) !== this.artifacts.read(caseHash).toString('utf8') ||
      record.body.taskId !== task.id ||
      record.body.scopeId !== scopeId ||
      record.body.authorizationVersion !== task.authorizationVersion ||
      record.body.inputVersion !== task.inputVersion ||
      record.body.contractVersion !== task.contractVersion ||
      record.body.environmentHash !== (env?.environmentHash ?? null) ||
      record.body.problemHash !== procedureProblemHash(this.store, task) ||
      record.body.callHash !== identity.callHash ||
      record.body.inputBindingsHash !== identity.inputBindingsHash
    )
      throw new HoraeError(
        'PROCEDURE_CASE_CHANGED',
        'Use the registered task, inputs and exact call',
      );
    return record;
  }

  numericInput(p: ProcedurePackage, call: ProcedureApply) {
    const checker = p.definition.checker;
    if (checker?.kind !== 'NUMERIC_RECORDS') return null;
    const input = call.arguments.inputs.find((i) => i.inputId === checker.inputName);
    if (!input) return null;
    try {
      const bytes = this.artifacts.read(input.version);
      if (bytes.length > 1048576) return null;
      const parsed = NumericDataSchema.safeParse(JSON.parse(bytes.toString('utf8')));
      return parsed.success ? { input, data: parsed.data } : null;
    } catch {
      return null;
    }
  }

  numericApplicable(p: ProcedurePackage, call: ProcedureApply) {
    const source = this.numericInput(p, call);
    return (
      !!source &&
      source.data.quantity === call.arguments.parameters.quantity &&
      source.data.unit === call.arguments.parameters.unit &&
      MetricSchema.safeParse(call.arguments.parameters.metric).success
    );
  }

  reject(
    task: Task,
    scopeId: string | null,
    requestId: string,
    call: ProcedureApply,
    code: string,
  ) {
    if (!['PROCEDURE_INPUT_INAPPLICABLE', 'PROCEDURE_ENVIRONMENT_CHANGED'].includes(code)) return;
    const p = this.store.getRecord<ProcedurePackage>('procedure', call.arguments.version);
    if (!p) return;
    this.store.putRecord('procedure-rejection', requestId, {
      taskId: task.id,
      scopeId,
      version: p.version,
      requestId,
      inputBindingsHash: this.binding(task, scopeId, call, p).inputBindingsHash,
      reason: code,
    });
    const record = this.caseFor(task, scopeId, call, p);
    if (record?.body.validation.expected !== 'REJECT') return;
    // The actor supplies its own rejection code; arbitrary model reports cannot enter this path.
    this.store.putRecord('procedure-case-outcome', requestId, {
      taskId: task.id,
      scopeId,
      version: p.version,
      requestId,
      caseHash: record.caseHash,
      outcome: 'REJECT',
      reason: code,
    });
  }

  finish(task: Task, job: ExecutionJob): ProcedureValidationResult | null {
    const application = this.store.getRecord<ProcedureApplication>(
      'procedure-application',
      job.toolRequestId,
    );
    if (!application || application.taskId !== task.id || !application.inputBindingsHash)
      return null;
    const p = this.store.getRecord<ProcedurePackage>('procedure', application.version)!;
    const structure = this.store.getRecord<{
      status: ProcedureValidationResult['structureStatus'];
    }>('object-transform-validation', job.toolRequestId);
    const result: ProcedureValidationResult = {
      requestId: job.toolRequestId,
      jobId: job.id,
      procedureVersion: p.version,
      inputBindingsHash: application.inputBindingsHash,
      outputManifestHash: job.output?.artifactManifestHash ?? null,
      checker: p.definition.checker ?? null,
      structureStatus: structure?.status ?? 'UNVERIFIED',
      semanticStatus: 'UNVERIFIED',
      reason: 'This version has no independent checker',
    };
    try {
      if (!p.definition.checker) return this.save(result);
      if (
        job.state !== 'CLEANED' ||
        job.outcome !== 'EXITED' ||
        job.observation?.exitCode !== 0 ||
        job.output?.completeness !== 'OUTPUTS_VERIFIED' ||
        job.authorizationVersion !== task.authorizationVersion ||
        !job.output.artifactManifestHash
      )
        throw new Error('Execution and complete output must settle before validation');
      const manifest = ExecutionArtifactManifestSchema.parse(
        JSON.parse(this.artifacts.read(job.output.artifactManifestHash).toString('utf8')),
      );
      if (
        manifest.jobId !== job.id ||
        manifest.workspaceRevisionHash !== job.workspaceRevisionHash ||
        manifest.environmentHash !== p.definition.environmentHash
      )
        throw new Error('Execution manifest differs from the frozen procedure inputs');
      if (p.definition.checker.kind === 'WORKSPACE_COMMAND') {
        if (
          application.compiledCall.name !== 'workspace.run' ||
          application.compiledCall.arguments.expectedRevisionHash !== job.workspaceRevisionHash ||
          canonicalJson(application.compiledCall.arguments.argv) !==
            canonicalJson(job.descriptor.request.argv)
        )
          throw new Error('Command or workspace differs from the registered execution');
        result.structureStatus = 'PASS';
        const registered = application.validationCaseHash
          ? this.store.getRecord<ValidationCase>(
              'procedure-validation-case',
              application.validationCaseHash,
            )
          : null;
        const assertions = registered?.body.validation.expectedArtifacts;
        if (!assertions?.length) {
          result.reason =
            'Exact command completed; independent behavior expectations have not been registered';
          return this.save(result);
        }
        if (
          assertions.some(
            (a) =>
              !manifest.entries.some((e) => e.path === a.path && e.artifactHash === a.artifactHash),
          )
        )
          throw new Error(
            'Command exited successfully but a pre-registered behavior assertion failed',
          );
        result.reason = 'Exact command, workspace and pre-registered behavior artifacts verified';
      } else {
        const source = this.numericInput(p, application.originalCall);
        if (!source || !this.numericApplicable(p, application.originalCall))
          throw new Error('Numeric input contract changed');
        const output = manifest.entries.find((e) => e.path === 'result.json');
        if (!output || result.structureStatus !== 'PASS')
          throw new Error('Complete numeric output is required');
        const parsed = JSON.parse(this.artifacts.read(output.artifactHash).toString('utf8'));
        const args = application.originalCall.arguments;
        const metric = MetricSchema.parse(args.parameters.metric);
        const expected = measureRecords(
          source.data.records.map((r) => r.value),
          metric,
        );
        const ids = source.data.records.map((r) => r.id).sort();
        for (const item of parsed.items) {
          const actual = item.value;
          if (
            item.status !== 'ok' ||
            !actual ||
            actual.metric !== metric ||
            actual.quantity !== source.data.quantity ||
            actual.unit !== source.data.unit ||
            actual.inputVersion !== source.input.version ||
            !Array.isArray(actual.recordIds) ||
            canonicalJson([...actual.recordIds].sort()) !== canonicalJson(ids) ||
            typeof actual.value !== 'number' ||
            !Number.isFinite(actual.value) ||
            Math.abs(actual.value - expected) > p.definition.checker.tolerance
          )
            throw new Error(
              `Expected ${expected} ${source.data.unit} with exact metric, records and input version`,
            );
        }
        result.reason =
          'Numeric value, units, operation and exact input records independently verified';
      }
      result.semanticStatus = 'PASS';
    } catch (error) {
      result.semanticStatus = 'FAIL';
      result.reason = (
        error instanceof Error ? error.message : 'Procedure validation failed'
      ).slice(0, 512);
    }
    return this.save(result);
  }

  private save(result: ProcedureValidationResult) {
    this.store.putRecord('procedure-validation', result.requestId, result);
    return result;
  }

  publicationEvidence(p: ProcedurePackage) {
    const applications = this.store
      .listRecords<ProcedureApplication>('procedure-application')
      .filter((a) => a.version === p.version);
    const originalSamples = new Set(
      applications.filter((a) => a.taskId === p.taskId).map((a) => a.sampleHash),
    );
    const positives = applications.filter((a) => {
      if (
        !a.validationCaseHash ||
        a.taskId === p.taskId ||
        originalSamples.has(a.sampleHash) ||
        !p.sourceProblemHash ||
        a.problemHash === p.sourceProblemHash
      )
        return false;
      const c = this.store.getRecord<ValidationCase>(
        'procedure-validation-case',
        a.validationCaseHash,
      );
      const check = this.store.getRecord<ProcedureValidationResult>(
        'procedure-validation',
        a.requestId,
      );
      const request = this.store.getRecord<{ state: string; executionJobId?: string }>(
        'user-tool-request',
        a.requestId,
      );
      const job = request?.executionJobId
        ? this.store.getRecord<ExecutionJob>('execution-job', request.executionJobId)
        : null;
      return (
        c?.body.validation.expected === 'PASS' &&
        canonicalJson(c.body) === this.artifacts.read(c.caseHash).toString('utf8') &&
        c.body.taskId === a.taskId &&
        c.body.scopeId === a.scopeId &&
        c.body.inputBindingsHash === a.inputBindingsHash &&
        check?.semanticStatus === 'PASS' &&
        check.procedureVersion === p.version &&
        check.inputBindingsHash === a.inputBindingsHash &&
        canonicalJson(check.checker) === canonicalJson(p.definition.checker) &&
        request?.state === 'SUCCEEDED' &&
        job?.state === 'CLEANED' &&
        job.outcome === 'EXITED' &&
        check.jobId === job.id &&
        check.outputManifestHash === job.output?.artifactManifestHash
      );
    });
    const negative = this.store
      .listRecords<{ version: string; caseHash: string; outcome: string; requestId: string }>(
        'procedure-case-outcome',
      )
      .find((o) => {
        const c = this.store.getRecord<ValidationCase>('procedure-validation-case', o.caseHash);
        return (
          o.version === p.version &&
          o.outcome === 'REJECT' &&
          c?.body.validation.expected === 'REJECT' &&
          c.body.validation.call.arguments.version === p.version
        );
      });
    if (!p.definition.checker || !originalSamples.size || !positives.length || !negative)
      throw new HoraeError(
        'PROCEDURE_VALIDATION_REQUIRED',
        'An independent pre-registered positive task and a genuine rejected negative case are required',
      );
    return {
      requests: positives.map((a) => a.requestId),
      negativeRequest: negative.requestId,
      checkerHash: digest(p.definition.checker),
    };
  }
}
