import { learningPolicy, toolSurfacePolicy } from '../../contracts/src/runtime-learning.js';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import {
  ProcedureDefinitionSchema,
  ProcedureApplySchema,
  ProcedureValidationCaseSchema,
  type ProcedureCatalog,
  type ProcedurePackage,
  type ProcedureApply,
} from '../../contracts/src/procedures.js';
import type { ObjectToolCall } from '../../contracts/src/objects.js';
import type { RuntimeContextView, TaskMemoryEntry } from '../../contracts/src/context-runtime.js';
import type { ProjectExperience } from '../../contracts/src/runtime-learning.js';
import type { UserToolRequest } from '../../contracts/src/user-task.js';
import {
  WorkspaceRunToolSchema,
  type WorkspaceRunTool,
  type ExecutionJob,
} from '../../contracts/src/user-execution.js';
import { TaskMemoryAuthority } from './context-runtime.js';
import { ProjectMemoryAuthority } from './project-memory.js';
import { MemoryDiscoveryAuthority } from './memory-discovery.js';
import { ObjectAuthority } from './object-state.js';
import { HarnessPolicyAuthority } from './harness-policy.js';
import { memoryUtility } from './memory-selection.js';
import type { MemorySelectionQuery } from '../../contracts/src/context-memory.js';
import { memorySourceChange, foreignSourceAccessChanged } from './memory-lineage.js';
import {
  ProcedureValidationAuthority,
  procedureProblemHash,
  type ProcedureApplication,
} from './procedure-validation.js';
export class ProcedureAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  propose(task: Task, scopeId: string | null, operationId: string, raw: unknown[]) {
    const view = this.store.getRecord<RuntimeContextView>('runtime-context-view', operationId);
    if (
      !view ||
      view.taskId !== task.id ||
      view.scopeId !== scopeId ||
      view.authorizationVersion !== task.authorizationVersion ||
      view.inputVersion !== task.inputVersion
    )
      throw new HoraeError('SOURCE_NOT_LOADED', 'Procedure requires current disclosed sources');
    const receipts = raw.map((input) => {
      const definition = ProcedureDefinitionSchema.parse(input);
      if (
        new Set(definition.inputs.map((i) => i.name)).size !== definition.inputs.length ||
        new Set(definition.parameters.map((p) => p.name)).size !== definition.parameters.length
      )
        throw new HoraeError('PROCEDURE_CONTRACT', 'Input and parameter names must be unique');
      if (
        definition.executor === 'WORKSPACE_RUN' &&
        (!definition.workspace ||
          definition.workspace.argv.some(
            (v) =>
              typeof v !== 'string' &&
              !definition.parameters.some((p) => p.name === v.parameter && p.required),
          ))
      )
        throw new HoraeError(
          'PROCEDURE_CONTRACT',
          'Workspace command slots must refer to declared required parameters',
        );
      if (definition.executor === 'OBJECT_TRANSFORM' && !definition.inputs.length)
        throw new HoraeError('PROCEDURE_CONTRACT', 'Object procedures require an input contract');
      const checker = definition.checker;
      if (
        (checker?.kind === 'NUMERIC_RECORDS' &&
          (definition.executor !== 'OBJECT_TRANSFORM' ||
            !definition.inputs.some((i) => i.name === checker.inputName))) ||
        (checker?.kind === 'WORKSPACE_COMMAND' && definition.executor !== 'WORKSPACE_RUN')
      )
        throw new HoraeError(
          'PROCEDURE_CONTRACT',
          'Checker must match the executor and input contract',
        );
      if (
        definition.executor === 'WORKSPACE_RUN' &&
        definition.checks.some((check) => check !== 'EXIT_ZERO')
      )
        throw new HoraeError(
          'PROCEDURE_CONTRACT',
          'Workspace procedures use EXIT_ZERO; object checks require OBJECT_TRANSFORM',
        );
      if (
        definition.sourceHashes.some(
          (h) => !view.sources.some((s) => s.exposure === 'CONTENT' && s.artifactHash === h),
        )
      )
        throw new HoraeError('SOURCE_NOT_LOADED', 'Procedure source was not read');
      const codeHash = this.artifacts.put(definition.code).hash;
      const body = {
        definition,
        codeHash,
        taskId: task.id,
        scopeId,
        operationId,
        authorizationVersion: task.authorizationVersion,
        sourceBindings: view.sources.filter(
          (s) => s.exposure === 'CONTENT' && definition.sourceHashes.includes(s.artifactHash),
        ),
        sourceProblemHash: procedureProblemHash(this.store, task),
      };
      const version = this.artifacts.put(canonicalJson(body)).hash;
      if (!this.store.getRecord('procedure', version)) {
        const createdSequence = this.store.appendEvent({
          taskId: task.id,
          type: 'ProcedureProposed',
          payload: { version, scopeId },
        });
        this.store.putRecord('procedure', version, {
          ...body,
          version,
          state: 'CANDIDATE',
          createdSequence,
        } satisfies ProcedurePackage);
      }
      return {
        version,
        codeHash,
        state: this.store.getRecord<ProcedurePackage>('procedure', version)!.state,
      };
    });
    this.store.putRecord('procedure-proposal-receipt', operationId, {
      taskId: task.id,
      scopeId,
      authorizationVersion: task.authorizationVersion,
      inputVersion: task.inputVersion,
      operationId,
      receipts,
      sequence: this.store.lastTaskEventSequence(task.id),
    });
    return receipts;
  }
  private visible(task: Task, scopeId: string | null, version: string) {
    const procedure = this.store.getRecord<ProcedurePackage>('procedure', version);
    if (!procedure) throw new HoraeError('PROCEDURE_NOT_FOUND', 'Read an issued procedure version');
    let visible =
      procedure.taskId === task.id &&
      procedure.scopeId === scopeId &&
      procedure.authorizationVersion === task.authorizationVersion;
    if (!visible) {
      const local = new TaskMemoryAuthority(this.store, this.artifacts),
        project = new ProjectMemoryAuthority(this.store, this.artifacts),
        discovery = new MemoryDiscoveryAuthority(this.store, this.artifacts);
      visible =
        this.store
          .listRecords<TaskMemoryEntry>('task-memory')
          .some(
            (m) =>
              m.details?.procedureHash === version &&
              (local.readable(task, scopeId, m.id, m.version) ||
                discovery.readableCase(task, scopeId, m.id, m.version)),
          ) ||
        this.store
          .listRecords<ProjectExperience>('project-memory')
          .some(
            (m) =>
              m.details?.procedureHash === version &&
              project.readable(task, scopeId, m.id, m.version),
          ) ||
        this.store
          .listRecords<ProjectExperience>('personal-memory')
          .some(
            (m) =>
              m.details?.procedureHash === version &&
              discovery.readablePersonal(task, m.id, m.version),
          );
    }
    if (!visible)
      throw new HoraeError('PROCEDURE_ACCESS_DENIED', 'Procedure is outside this memory scope');
    const sourceChange = memorySourceChange(
      this.store,
      this.artifacts,
      procedure.definition.sourceHashes,
      new Set(),
      procedure.state === 'PUBLISHED',
    );
    if (
      sourceChange ||
      (procedure.state !== 'PUBLISHED' && foreignSourceAccessChanged(this.store, procedure))
    )
      throw new HoraeError(
        'PROCEDURE_SOURCE_CHANGED',
        'Recheck the procedure after its source was withdrawn, replaced or access changed',
      );
    const original = JSON.parse(this.artifacts.read(version).toString('utf8'));
    if (
      canonicalJson(original.definition) !== canonicalJson(procedure.definition) ||
      this.artifacts.put(procedure.definition.code).hash !== procedure.codeHash
    )
      throw new HoraeError('PROCEDURE_VERSION_CHANGED', 'Published procedure body changed');
    return procedure;
  }
  read(task: Task, scopeId: string | null, version: string, offsetBytes = 0, maxBytes = 4096) {
    const procedure = this.visible(task, scopeId, version);
    const bytes = this.artifacts.read(version);
    if (
      offsetBytes > bytes.length ||
      (offsetBytes < bytes.length && (bytes[offsetBytes]! & 0xc0) === 0x80)
    )
      throw new HoraeError(
        'PROCEDURE_READ_RANGE',
        'Use the returned nextOffsetBytes at a UTF-8 boundary',
      );
    let end = Math.min(bytes.length, offsetBytes + maxBytes);
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    const length = end - offsetBytes;
    return {
      status: 'OK' as const,
      scannedBytes: length,
      payload: {
        kind: 'procedure',
        version,
        state: procedure.state,
        codeHash: procedure.codeHash,
        offsetBytes,
        totalBytes: bytes.length,
        nextOffsetBytes: offsetBytes + length < bytes.length ? offsetBytes + length : null,
        encoding: 'utf8',
        content: bytes.subarray(offsetBytes, end).toString('utf8'),
        history: this.consumerHistory(task, scopeId, version)
          .slice(-8)
          .map((h) => ({
            taskId: h.taskId,
            requestId: h.requestId,
            execution: h.execution,
            checks: h.checks,
            semanticStatus: h.semantic?.semanticStatus ?? 'UNVERIFIED',
            receiptHash: h.receiptHash,
            cost: h.cost,
          })),
      },
    };
  }
  detail(task: Task, scopeId: string | null, version: string) {
    return {
      ...this.visible(task, scopeId, version),
      history: this.consumerHistory(task, scopeId, version),
    };
  }
  validateReference(task: Task, scopeId: string | null, version: string) {
    this.visible(task, scopeId, version);
  }
  registerValidationCase(task: Task, scopeId: string | null, raw: unknown) {
    const input = ProcedureValidationCaseSchema.parse(raw);
    if (
      scopeId &&
      this.store.getRecord<{ taskId: string }>('cluster-scope', scopeId)?.taskId !== task.id
    )
      throw new HoraeError('PROCEDURE_CASE_SCOPE', 'Register a case in this task scope');
    return new ProcedureValidationAuthority(this.store, this.artifacts).register(
      task,
      scopeId,
      this.visible(task, scopeId, input.call.arguments.version),
      input,
    );
  }
  cards(task: Task, scopeId: string | null) {
    const policy = new HarnessPolicyAuthority(this.store, this.artifacts).current(task.id).manifest;
    if (learningPolicy(policy)?.memoryLearning.procedures === 'DISABLED') return [];
    return this.store
      .listRecords<ProcedurePackage>('procedure')
      .flatMap((p) => {
        try {
          this.visible(task, scopeId, p.version);
          return [
            {
              version: p.version,
              title: p.definition.title,
              conditions: p.definition.conditions,
              state: p.state,
              validationLevel: p.validation?.level ?? ('LEGACY' as const),
            },
          ];
        } catch {
          return [];
        }
      })
      .slice(-16);
  }
  catalog(
    task: Task,
    scopeId: string | null,
    query: MemorySelectionQuery,
    allowedTools: readonly string[],
    explicitVersions: string[] = [],
  ): ProcedureCatalog {
    const policy = new HarnessPolicyAuthority(this.store, this.artifacts).current(task.id).manifest;
    if (learningPolicy(policy)?.memoryLearning.procedures !== 'VERSIONED')
      return { cards: [], receipts: [] };
    const environment = this.store.getRecord<{ state: string; environmentHash: string }>(
      'user-execution-grant',
      task.id,
    );
    const candidates = this.store
      .listRecords<ProcedurePackage>('procedure')
      .flatMap((p) => {
        try {
          this.visible(task, scopeId, p.version);
          const explicit = explicitVersions.includes(p.version);
          if (!explicit && toolSurfacePolicy(policy)?.contextReuse.procedureCatalog === false)
            return [];
          const assessment = memoryUtility(
            {
              content: [p.definition.title, p.definition.key, p.definition.output].join(' '),
              conditions: p.definition.conditions,
            },
            query,
          );
          const observed = new Map(query.conditions?.map((c) => [c.name, c.value]));
          const excluded = p.definition.exclusions.some((c) => observed.get(c.name) === c.value);
          if (
            !explicit &&
            (p.state !== 'PUBLISHED' ||
              p.validation?.level !== 'INDEPENDENT_CASES_V1' ||
              assessment.relevance === 0 ||
              assessment.status === 'CONDITION_MISMATCH' ||
              excluded ||
              environment?.state !== 'ACTIVE' ||
              environment.environmentHash !== p.definition.environmentHash ||
              !allowedTools.includes('procedures.apply') ||
              p.definition.tools.some((name) => !allowedTools.includes(name)))
          )
            return [];
          return [{ p, score: explicit ? Number.MAX_SAFE_INTEGER : assessment.score }];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.score - a.score || a.p.version.localeCompare(b.p.version));
    const cards: ProcedureCatalog['cards'] = candidates.slice(0, 4).map(({ p }) => ({
      version: p.version,
      title: p.definition.title,
      conditions: p.definition.conditions,
      exclusions: p.definition.exclusions,
      inputs: p.definition.inputs,
      output: p.definition.output,
      tools: p.definition.tools,
      state: p.state,
      validationLevel: p.validation?.level ?? 'LEGACY',
      checker: p.definition.checker ?? null,
    }));
    while (Buffer.byteLength(canonicalJson(cards)) > 8192) cards.pop();
    const receipts = this.store
      .recordsForTask<{
        taskId: string;
        scopeId: string | null;
        inputVersion: number;
        authorizationVersion: number;
        sequence: number;
        receipts: ProcedureCatalog['receipts'];
      }>('procedure-proposal-receipt', task.id)
      .filter(
        (r) =>
          r.scopeId === scopeId &&
          r.authorizationVersion === task.authorizationVersion &&
          r.inputVersion === task.inputVersion,
      )
      .sort((a, b) => a.sequence - b.sequence)
      .flatMap((r) => r.receipts)
      .slice(-4);
    return { cards, receipts };
  }
  decline(
    task: Task,
    scopeId: string | null,
    operationId: string,
    declines: Array<{ version: string; reason: string }>,
  ) {
    const view = this.store.getRecord<RuntimeContextView>('runtime-context-view', operationId);
    if (
      !view ||
      view.taskId !== task.id ||
      view.scopeId !== scopeId ||
      view.authorizationVersion !== task.authorizationVersion
    )
      throw new HoraeError('PROCEDURE_NOT_DISCLOSED', 'Decline a version visible to this solver');
    for (const decline of declines) {
      this.visible(task, scopeId, decline.version);
      if (!view.sources.some((s) => s.kind === 'procedure' && s.artifactHash === decline.version))
        throw new HoraeError('PROCEDURE_NOT_DISCLOSED', 'Decline a version visible to this solver');
      this.store.putRecord('procedure-decline', `${operationId}:${decline.version}`, {
        taskId: task.id,
        scopeId,
        operationId,
        ...decline,
      });
    }
  }
  compile(
    task: Task,
    scopeId: string | null,
    requestId: string,
    call: ProcedureApply,
    allowed: readonly string[],
  ): Extract<ObjectToolCall, { name: 'objects.transform' }> | WorkspaceRunTool {
    call = ProcedureApplySchema.parse(call);
    const policy = new HarnessPolicyAuthority(this.store, this.artifacts).current(task.id).manifest;
    if (learningPolicy(policy)?.memoryLearning.procedures === 'DISABLED')
      throw new HoraeError(
        'PROCEDURE_POLICY_DISABLED',
        'This frozen run policy disables procedural memory',
      );
    const procedure = this.visible(task, scopeId, call.arguments.version),
      a = call.arguments,
      d = procedure.definition;
    if (
      !allowed.includes('workspace.run') ||
      (d.executor === 'OBJECT_TRANSFORM' && !allowed.includes('objects.transform')) ||
      d.tools.some((t) => !allowed.includes(t))
    )
      throw new HoraeError(
        'PROCEDURE_TOOL_DENIED',
        'Procedure requires its current tool and execution grants',
      );
    if (
      a.inputs.length !== d.inputs.length ||
      new Set(a.inputs.map((i) => i.inputId)).size !== a.inputs.length ||
      new Set(a.expectedItemIds).size !== a.expectedItemIds.length ||
      d.inputs.some((i) => !a.inputs.some((x) => x.inputId === i.name)) ||
      a.inputs.some((i) => !d.inputs.some((x) => x.name === i.inputId))
    )
      throw new HoraeError('PROCEDURE_INPUT_CONTRACT', 'Bind exactly the declared input objects');
    if (
      d.parameters.some(
        (p) =>
          (p.required && !(p.name in a.parameters)) ||
          (p.name in a.parameters && typeof a.parameters[p.name] !== p.type),
      ) ||
      Object.keys(a.parameters).some((k) => !d.parameters.some((p) => p.name === k))
    )
      throw new HoraeError('PROCEDURE_PARAMETERS', 'Bind declared parameters as structured values');
    for (const input of a.inputs)
      new ObjectAuthority(this.store, this.artifacts).get(
        task,
        scopeId,
        input.objectId,
        input.version,
      );
    if (
      d.checker?.kind === 'NUMERIC_RECORDS' &&
      !['COUNT', 'SUM', 'MEAN', 'P95_NEAREST_RANK'].includes(String(a.parameters.metric))
    )
      throw new HoraeError('PROCEDURE_PARAMETERS', 'Use a declared numeric metric');
    const validator = new ProcedureValidationAuthority(this.store, this.artifacts);
    const validation = validator.caseFor(task, scopeId, call, procedure);
    const reject = (code: string, message: string): never => {
      validator.reject(task, scopeId, requestId, call, code);
      throw new HoraeError(code, message);
    };
    const grant = this.store.getRecord<{ state: string; environmentHash?: string }>(
      'user-execution-grant',
      task.id,
    );
    if (grant?.state !== 'ACTIVE' || grant.environmentHash !== d.environmentHash)
      reject(
        'PROCEDURE_ENVIRONMENT_CHANGED',
        'Revalidate this procedure in the current environment',
      );
    if (d.checker?.kind === 'NUMERIC_RECORDS' && !validator.numericApplicable(procedure, call))
      reject(
        'PROCEDURE_INPUT_INAPPLICABLE',
        'Current numeric data, quantity, unit or metric is inapplicable',
      );
    const supplied = new Map(a.conditions.map((c) => [c.name, c.value]));
    const measured = validator.numericInput(procedure, call);
    if (measured) {
      supplied.set('format', 'numeric-records-v1');
      supplied.set('quantity', measured.data.quantity);
      supplied.set('unit', measured.data.unit);
    }
    if (
      d.conditions.some((c) => supplied.get(c.name) !== c.value) ||
      d.exclusions.some((c) => supplied.get(c.name) === c.value)
    )
      reject(
        'PROCEDURE_CONDITION_MISMATCH',
        'Check missing conditions and exclusions before application',
      );
    let result: Extract<ObjectToolCall, { name: 'objects.transform' }> | WorkspaceRunTool;
    if (d.executor === 'WORKSPACE_RUN') {
      const workspace = scopeId
        ? this.store.getRecord<{ workspaceRevisionHash: string }>('cluster-scope', scopeId)
        : this.store.getRecord<{ revisionHash: string }>('user-workspace', task.id);
      const revision =
        workspace &&
        ('revisionHash' in workspace ? workspace.revisionHash : workspace.workspaceRevisionHash);
      if (!d.workspace || !revision)
        throw new HoraeError(
          'PROCEDURE_WORKSPACE_REQUIRED',
          'Bind a current workspace and fixed command template',
        );
      result = WorkspaceRunToolSchema.parse({
        name: 'workspace.run',
        arguments: {
          argv: d.workspace.argv.map((v) =>
            typeof v === 'string' ? v : String(a.parameters[v.parameter]),
          ),
          expectedRevisionHash: revision,
          timeoutMs: a.timeoutMs,
          exportPaths: d.workspace.exportPaths,
        },
      });
    } else {
      if (!a.inputs.length)
        throw new HoraeError(
          'PROCEDURE_INPUT_CONTRACT',
          'Object procedures require at least one current input',
        );
      result = {
        name: 'objects.transform',
        arguments: {
          language: d.language,
          code: d.code,
          parameters: a.parameters,
          inputs: a.inputs,
          expectedItemIds: a.expectedItemIds,
          timeoutMs: a.timeoutMs,
        },
      };
    }
    const identity = validator.binding(task, scopeId, call, procedure);
    const previous = this.store.getRecord<ProcedureApplication>('procedure-application', requestId);
    if (
      previous &&
      (previous.taskId !== task.id ||
        previous.scopeId !== scopeId ||
        canonicalJson(previous.originalCall) !== canonicalJson(call) ||
        previous.inputBindingsHash !== identity.inputBindingsHash)
    )
      throw new HoraeError(
        'PROCEDURE_REQUEST_CONFLICT',
        'A procedure request cannot change its frozen application',
      );
    this.store.putRecord('procedure-application', requestId, {
      taskId: task.id,
      scopeId,
      requestId,
      version: procedure.version,
      originalCall: call,
      compiledCall: result,
      environmentHash: grant!.environmentHash!,
      inputBindingsHash: identity.inputBindingsHash,
      sampleHash: identity.sampleHash,
      problemHash: procedureProblemHash(this.store, task),
      ...(validation ? { validationCaseHash: validation.caseHash } : {}),
      conditionEvidence: {
        supplied: a.conditions,
        measured: measured ? ['format', 'quantity', 'unit'] : [],
        declarations: validation ? 'USER_REGISTERED_CASE' : 'CALLER_REPORTED',
      },
    } satisfies ProcedureApplication & { conditionEvidence: unknown });
    return result;
  }
  private consumerHistory(task: Task, scopeId: string | null, version: string) {
    return this.applicationHistory(
      version,
      (a) => a.taskId === task.id && (scopeId === null || a.scopeId === scopeId),
    );
  }
  private applicationHistory(
    version: string,
    readable: (application: { taskId: string; scopeId?: string | null }) => boolean = () => true,
  ) {
    return this.store
      .listRecords<{
        taskId: string;
        scopeId?: string | null;
        requestId: string;
        version: string;
      }>('procedure-application')
      .filter((a) => a.version === version && readable(a))
      .map((a) => {
        const request = this.store.getRecord<UserToolRequest>('user-tool-request', a.requestId);
        const validation = this.store.getRecord<{
          status: string;
          artifactManifestHash: string;
          jobId: string;
        }>('object-transform-validation', a.requestId);
        const semantic = this.store.getRecord<
          import('../../contracts/src/procedures.js').ProcedureValidationResult
        >('procedure-validation', a.requestId);
        const job = request?.executionJobId
          ? this.store.getRecord<ExecutionJob>('execution-job', request.executionJobId)
          : null;
        const definition = this.store.getRecord<ProcedurePackage>('procedure', version)!.definition;
        const workspacePass =
          definition.executor === 'WORKSPACE_RUN' &&
          job?.state === 'CLEANED' &&
          job.observation?.exitCode === 0 &&
          job.output?.completeness === 'OUTPUTS_VERIFIED';
        const started = job?.observation?.startedAt ? Date.parse(job.observation.startedAt) : NaN,
          finished = job?.observation?.finishedAt ? Date.parse(job.observation.finishedAt) : NaN;
        const operation = request
          ? this.store.getRecord<import('../../contracts/src/index.js').Operation>(
              'operation',
              request.sourceOperationId,
            )
          : undefined;
        const task = this.store.getRecord<Task>('task', a.taskId);
        return {
          ...a,
          execution: request?.state ?? 'PLANNED',
          resultHash: request?.resultArtifactHash ?? null,
          receiptHash: request?.receiptArtifactHash ?? null,
          validation: validation ?? null,
          checks: validation?.status ?? (workspacePass ? 'PASS' : 'UNVERIFIED'),
          semantic: semantic ?? null,
          cost: {
            executionJobs: job ? 1 : 0,
            executionElapsedMs:
              Number.isFinite(started) && Number.isFinite(finished)
                ? Math.max(0, finished - started)
                : null,
            invocationOperationId: operation?.id ?? null,
            invocationModelCost: operation?.actualCost ?? null,
            budgetUnit: task?.budgetUnit ?? null,
            sharedInvocation: true,
          },
        };
      });
  }
  publish(task: Task, version: string) {
    return this.store.transaction(() => {
      const p = this.visible(task, null, version);
      if (p.state === 'PUBLISHED') return version;
      const evidence = new ProcedureValidationAuthority(
        this.store,
        this.artifacts,
      ).publicationEvidence(p);
      this.store.putRecord('procedure', version, {
        ...p,
        state: 'PUBLISHED',
        validation: { level: 'INDEPENDENT_CASES_V1', checkerHash: evidence.checkerHash },
      } satisfies ProcedurePackage);
      this.store.appendEvent({
        taskId: task.id,
        type: 'ProcedurePublished',
        payload: { version, ...evidence },
      });
      return version;
    });
  }
}
