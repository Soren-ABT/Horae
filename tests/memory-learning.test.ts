import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { ProcedureAuthority } from '../packages/kernel/src/procedure-state.js';
import { ObjectAuthority } from '../packages/kernel/src/object-state.js';
import {
  captureMemoryDependencies,
  changedMemoryFiles,
  memoryFilesVerified,
} from '../packages/kernel/src/memory-dependencies.js';
import { EvaluationTrialAuthority } from '../packages/kernel/src/evaluation-trials.js';
import { ArtifactStore, openStore, type Store } from '../packages/storage/src/index.js';
import { canonicalJson, type Task } from '../packages/contracts/src/index.js';
import type { TaskMemoryEntry } from '../packages/contracts/src/context-runtime.js';
import type { MemoryUpdate } from '../packages/contracts/src/context-runtime.js';
import { MemoryDiscoveryAuthority } from '../packages/kernel/src/memory-discovery.js';
import { MemoryFeedbackAuthority } from '../packages/kernel/src/memory-feedback.js';
import { ProjectMemoryAuthority } from '../packages/kernel/src/project-memory.js';
import { RuntimeAuthority } from '../packages/kernel/src/runtime-state.js';
import {
  RuntimeContextAuthority,
  TaskMemoryAuthority,
} from '../packages/kernel/src/context-runtime.js';
import {
  compileManagedContext,
  contextCandidates,
  contextParts,
} from '../packages/kernel/src/context-candidates.js';
import { CandidateAuthority } from '../packages/kernel/src/candidate-state.js';
import { memorySourceChange } from '../packages/kernel/src/memory-lineage.js';
import { memoryObservationKeys } from '../packages/kernel/src/memory-observations.js';
import {
  statisticsProcedure,
  projectTestProcedure,
} from '../packages/kernel/src/procedure-templates.js';
import { ProcedureValidationAuthority } from '../packages/kernel/src/procedure-validation.js';
import type { ProcedureApply } from '../packages/contracts/src/procedures.js';
import type { ExecutionJob } from '../packages/contracts/src/user-execution.js';

const environments: Array<{ dir: string; store: Store }> = [];
afterEach(() => {
  for (const { dir, store } of environments.splice(0)) {
    store.close();
    if (
      dirname(resolve(dir)) !== resolve(tmpdir()) ||
      !basename(dir).startsWith('horae-memory-learning-')
    )
      throw Error('CLEANUP_PATH');
    rmSync(dir, { recursive: true, force: true });
  }
});
function setup(architecture: 'SINGLE' | 'ULTRA' = 'SINGLE') {
  const dir = mkdtempSync(join(tmpdir(), 'horae-memory-learning-'));
  const store = openStore(dir),
    artifacts = new ArtifactStore(dir);
  environments.push({ dir, store });
  const task = {
    id: 'task',
    inputVersion: 1,
    contractVersion: 1,
    authorizationVersion: 1,
    criteria: [],
  } as unknown as Task;
  store.putRecord('task', task.id, task);
  new RuntimeAuthority(store, artifacts).create(task.id, architecture);
  const memory = new TaskMemoryAuthority(store, artifacts);
  let serial = 0;
  const write = (
    key: string,
    content: string,
    scopeId: string | null = null,
    source?: { id: string; artifactHash: string },
    previous?: TaskMemoryEntry,
    invalid = false,
    extra: Partial<MemoryUpdate> = {},
  ) => {
    const operationId = 'write-' + ++serial;
    const ref = source ?? { id: 'original-' + serial, artifactHash: artifacts.put(content).hash };
    store.putRecord('user-message', ref.id, {
      id: ref.id,
      taskId: task.id,
      role: 'user',
      artifactHash: ref.artifactHash,
    });
    store.putRecord('runtime-context-view', operationId, {
      taskId: task.id,
      scopeId,
      operationId,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
      sources: [
        {
          ...ref,
          kind: 'message',
          exposure: 'CONTENT',
          offsetBytes: 0,
          lengthBytes: artifacts.read(ref.artifactHash).length,
          contentHash: ref.artifactHash,
        },
      ],
    });
    const receipt = memory.apply(task, scopeId, operationId, [
      {
        key,
        content,
        kind: 'FACT',
        expectedVersion: previous?.version ?? null,
        sources: [ref],
        disposition: invalid ? 'INVALIDATE' : 'REMEMBER',
        ...extra,
      },
    ]);
    expect(receipt[0]!.status).toBe('COMMITTED');
    return store
      .listRecords<TaskMemoryEntry>('task-memory')
      .find((m) => m.key === key && m.scopeId === scopeId)!;
  };
  return { store, artifacts, task, memory, write };
}

function numericProcedure(mode: 'SINGLE' | 'ULTRA' = 'SINGLE') {
  const e = setup(mode),
    authority = new ProcedureAuthority(e.store, e.artifacts);
  const source = e.write('stat-source', 'Original numeric problem');
  const environmentHash = e.artifacts.put('numeric environment').hash;
  e.store.putRecord('user-execution-grant', e.task.id, { state: 'ACTIVE', environmentHash });
  const version = authority.propose(e.task, null, source.operationId, [
    statisticsProcedure(environmentHash, source.sources[0]!.artifactHash),
  ])[0]!.version;
  const objects = new ObjectAuthority(e.store, e.artifacts);
  const input = objects.index(
    e.task,
    null,
    'records',
    e.artifacts.put(
      canonicalJson({
        quantity: 'latency',
        unit: 'ms',
        records: [
          { id: 'a', value: 10 },
          { id: 'b', value: 20 },
        ],
      }),
    ).hash,
    'dataset',
    'records.json',
  );
  const call: ProcedureApply = {
    name: 'procedures.apply',
    arguments: {
      version,
      inputs: [{ inputId: 'records', objectId: input.id, version: input.version }],
      parameters: { quantity: 'latency', unit: 'ms', metric: 'MEAN' },
      conditions: [{ name: 'format', value: 'numeric-records-v1' }],
      expectedItemIds: ['mean'],
      timeoutMs: 1000,
    },
  };
  const validator = new ProcedureValidationAuthority(e.store, e.artifacts);
  const finish = (task: Task, requestId: string, applied: ProcedureApply, value: unknown) => {
    const output = e.artifacts.put(canonicalJson({ items: [{ id: 'mean', status: 'ok', value }] }));
    const h = e.artifacts.put('execution identity').hash;
    const manifest = e.artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'execution-artifacts',
        jobId: requestId + '-job',
        requestHash: h,
        workspaceRevisionHash: h,
        containerId: h,
        userExecId: h,
        profile: 'node-offline-artifacts-v2',
        environmentHash,
        exitCode: 0,
        entries: [{ path: 'result.json', artifactHash: output.hash, size: output.size }],
        totalBytes: output.size,
        writersQuiescent: true,
      }),
    ).hash;
    const job = {
      id: requestId + '-job',
      toolRequestId: requestId,
      workspaceRevisionHash: h,
      authorizationVersion: task.authorizationVersion,
      state: 'CLEANED',
      outcome: 'EXITED',
      observation: { exitCode: 0 },
      output: { artifactManifestHash: manifest, completeness: 'OUTPUTS_VERIFIED' },
    } as ExecutionJob;
    e.store.putRecord('object-transform', requestId, {
      expectedItemIds: applied.arguments.expectedItemIds,
    });
    e.store.putRecord('execution-job', job.id, job);
    objects.finish(task, job);
    return validator.finish(task, job)!;
  };
  const correct = {
    value: 15,
    quantity: 'latency',
    unit: 'ms',
    metric: 'MEAN',
    recordIds: ['a', 'b'],
    inputVersion: input.version,
  };
  return { ...e, authority, validator, version, environmentHash, call, finish, correct, input };
}

describe('memory learning integration', () => {
  it.each(['SINGLE', 'ULTRA'] as const)(
    'checks numeric semantics independently of structurally valid output in %s',
    (mode) => {
      const e = numericProcedure(mode),
        allowed = ['workspace.run', 'objects.transform'];
      e.authority.compile(e.task, null, 'bad', e.call, allowed);
      const bad = e.finish(e.task, 'bad', e.call, { ...e.correct, value: 999, unit: 's' });
      expect(bad).toMatchObject({ structureStatus: 'PASS', semanticStatus: 'FAIL' });
      e.authority.compile(e.task, null, 'good', e.call, allowed);
      expect(e.finish(e.task, 'good', e.call, e.correct).semanticStatus).toBe('PASS');
      expect(() =>
        e.authority.registerValidationCase(e.task, null, {
          family: 'late',
          expected: 'PASS',
          call: e.call,
        }),
      ).toThrow('before');
      expect(() => e.authority.publish(e.task, e.version)).toThrow('independent');
      const duplicate = {
        ...e.call,
        arguments: {
          ...e.call.arguments,
          inputs: [e.call.arguments.inputs[0]!, e.call.arguments.inputs[0]!],
        },
      };
      expect(() => e.authority.compile(e.task, null, 'duplicate', duplicate, allowed)).toThrow(
        'exactly',
      );
      expect(e.store.getRecord('procedure-application', 'duplicate')).toBeUndefined();
    },
  );

  it('requires pre-registered independent cases, rejects changed inputs and publishes once', () => {
    const e = numericProcedure(),
      allowed = ['workspace.run', 'objects.transform'];
    e.authority.compile(e.task, null, 'origin', e.call, allowed);
    e.finish(e.task, 'origin', e.call, e.correct);
    // Share through the same authorized project discovery used by normal consumers.
    e.write('shared', 'Reusable numeric method', null, undefined, undefined, false, {
      kind: 'PROCEDURE',
      details: { procedureHash: e.version },
    });
    e.store.putRecord('navigation-conversation', e.task.id, { projectId: 'source-project' });
    e.store.putRecord('navigation-project', 'source-project', {
      id: 'source-project',
      roots: [{ snapshotId: 'snapshot' }],
    });
    e.store.putRecord('user-project-grant', e.task.id, {
      state: 'ACTIVE',
      authorizationVersion: 1,
      snapshotId: 'snapshot',
    });
    const target = { ...e.task, id: 'new-task' };
    e.store.putRecord('task', target.id, target);
    e.store.putRecord('task-resources', target.id, {
      preferences: { memoryProjectIds: ['source-project'] },
    });
    e.store.putRecord('resource-preferences', 'current', { memoryProjectIds: ['source-project'] });
    e.store.putRecord('user-message', 'new-problem', {
      taskId: target.id,
      role: 'user',
      artifactHash: e.artifacts.put('Unseen numeric problem').hash,
    });
    e.store.putRecord('user-execution-grant', target.id, {
      state: 'ACTIVE',
      environmentHash: e.environmentHash,
    });
    const objects = new ObjectAuthority(e.store, e.artifacts);
    const cloneInput = objects.index(
      target,
      null,
      'cloned-input',
      e.input.version,
      'dataset',
      'clone.json',
    );
    const clone: ProcedureApply = {
      ...e.call,
      arguments: {
        ...e.call.arguments,
        inputs: [{ inputId: 'records', objectId: cloneInput.id, version: cloneInput.version }],
      },
    };
    const cloneCase = e.authority.registerValidationCase(target, null, {
      family: 'renamed-family',
      expected: 'PASS',
      call: clone,
    });
    const cloneCall = {
      ...clone,
      arguments: { ...clone.arguments, validationCaseHash: cloneCase.caseHash },
    };
    e.authority.compile(target, null, 'clone', cloneCall, allowed);
    e.finish(target, 'clone', cloneCall, e.correct);
    e.store.putRecord('user-tool-request', 'clone', {
      taskId: target.id,
      state: 'SUCCEEDED',
      executionJobId: 'clone-job',
    });
    const wrongUnit = {
      ...clone,
      arguments: { ...clone.arguments, parameters: { ...clone.arguments.parameters, unit: 's' } },
    };
    const wrongCase = e.authority.registerValidationCase(target, null, {
      family: 'unit-counterexample',
      expected: 'REJECT',
      call: wrongUnit,
    });
    expect(() =>
      e.authority.compile(
        target,
        null,
        'clone-negative',
        {
          ...wrongUnit,
          arguments: { ...wrongUnit.arguments, validationCaseHash: wrongCase.caseHash },
        },
        allowed,
      ),
    ).toThrow('inapplicable');
    expect(() => e.authority.publish(e.task, e.version)).toThrow('independent');
    const input = objects.index(
      target,
      null,
      'new-data',
      e.artifacts.put(
        canonicalJson({
          quantity: 'latency',
          unit: 'ms',
          records: [
            { id: 'c', value: 5 },
            { id: 'd', value: 15 },
          ],
        }),
      ).hash,
      'dataset',
      'new.json',
    );
    const call: ProcedureApply = {
      ...e.call,
      arguments: {
        ...e.call.arguments,
        inputs: [{ inputId: 'records', objectId: input.id, version: input.version }],
      },
    };
    const definition = { family: 'unseen-data', expected: 'PASS' as const, call };
    const registered = e.authority.registerValidationCase(target, null, definition);
    expect(e.authority.registerValidationCase(target, null, definition)).toEqual(registered);
    const applied: ProcedureApply = {
      ...call,
      arguments: {
        ...call.arguments,
        validationCaseHash: registered.caseHash,
      },
    };
    expect(() =>
      e.authority.compile(
        target,
        null,
        'changed',
        {
          ...applied,
          arguments: {
            ...applied.arguments,
            parameters: { ...applied.arguments.parameters, metric: 'SUM' },
          },
        },
        allowed,
      ),
    ).toThrow('exact call');
    e.authority.compile(target, null, 'positive', applied, allowed);
    expect(
      e.finish(target, 'positive', applied, {
        ...e.correct,
        value: 10,
        recordIds: ['c', 'd'],
        inputVersion: input.version,
      }).semanticStatus,
    ).toBe('PASS');
    e.store.putRecord('user-tool-request', 'positive', {
      taskId: target.id,
      state: 'SUCCEEDED',
      executionJobId: 'positive-job',
    });
    const negative: ProcedureApply = {
      ...call,
      arguments: { ...call.arguments, parameters: { ...call.arguments.parameters, unit: 's' } },
    };
    const nc = e.authority.registerValidationCase(target, null, {
      family: 'wrong-unit',
      expected: 'REJECT',
      call: negative,
    });
    expect(() =>
      e.authority.compile(
        target,
        null,
        'negative',
        {
          ...negative,
          arguments: { ...negative.arguments, validationCaseHash: nc.caseHash },
        },
        allowed,
      ),
    ).toThrow('inapplicable');
    expect(e.authority.publish(e.task, e.version)).toBe(e.version);
    expect(e.authority.publish(e.task, e.version)).toBe(e.version);
    expect(e.store.events(e.task.id).filter((x) => x.type === 'ProcedurePublished')).toHaveLength(
      1,
    );
    expect(e.authority.detail(target, null, e.version).history.map((h) => h.requestId)).toEqual([
      'clone',
      'positive',
    ]);
    expect(e.authority.detail(e.task, null, e.version).history.map((h) => h.requestId)).toEqual([
      'origin',
    ]);
  });
  it('does not count a missing argument as a negative case, and keeps checker versions distinct', () => {
    const e = numericProcedure(),
      allowed = ['workspace.run', 'objects.transform'];
    const incomplete: ProcedureApply = {
      ...e.call,
      arguments: { ...e.call.arguments, parameters: { quantity: 'latency', metric: 'MEAN' } },
    };
    const registered = e.authority.registerValidationCase(e.task, null, {
      family: 'missing-argument',
      expected: 'REJECT',
      call: incomplete,
    });
    expect(() =>
      e.authority.compile(
        e.task,
        null,
        'invalid',
        {
          ...incomplete,
          arguments: { ...incomplete.arguments, validationCaseHash: registered.caseHash },
        },
        allowed,
      ),
    ).toThrow('parameters');
    expect(e.store.listRecords('procedure-case-outcome')).toEqual([]);
    const current = e.store.getRecord<any>('procedure', e.version);
    const note = e.write('checker-source', 'Recheck this changed procedure');
    const newer = e.authority.propose(e.task, null, note.operationId, [
      {
        ...current.definition,
        sourceHashes: [note.sources[0]!.artifactHash],
        checker: { ...current.definition.checker, tolerance: 0 },
      },
    ])[0]!;
    expect(newer.version).not.toBe(e.version);
    expect(() => e.authority.publish(e.task, newer.version)).toThrow('independent');
  });

  it('fails a frozen behavior assertion even when the workspace command exits zero', () => {
    const e = numericProcedure(),
      source = e.write('test-source', 'Run exact project tests');
    const p = e.authority.propose(e.task, null, source.operationId, [
      projectTestProcedure(
        e.environmentHash,
        source.sources[0]!.artifactHash,
        ['node', 'tests.mjs'],
        ['test-result.json'],
      ),
    ])[0]!;
    const file = e.artifacts.put('test code');
    const manifestHash = e.artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'project-snapshot',
        policyVersion: 'project-readonly-v1',
        createdAt: new Date().toISOString(),
        consistency: 'per-file-capture',
        entries: [{ path: 'tests.mjs', artifactHash: file.hash, size: file.size }],
        totalBytes: file.size,
        excludedCount: 0,
        partial: false,
        exclusions: [],
      }),
    ).hash;
    const revision = e.artifacts.put(canonicalJson({ project: { manifestHash } })).hash;
    e.store.putRecord('user-workspace', e.task.id, { revisionHash: revision });
    const call: ProcedureApply = {
      name: 'procedures.apply',
      arguments: {
        version: p.version,
        inputs: [],
        parameters: {},
        conditions: [{ name: 'testCommandReviewed', value: 'true' }],
        expectedItemIds: ['tests'],
        timeoutMs: 1000,
      },
    };
    const expectedHash = e.artifacts.put('{"passed":true}').hash;
    const registration = e.authority.registerValidationCase(e.task, null, {
      family: 'project-behavior',
      expected: 'PASS',
      call,
      expectedArtifacts: [{ path: 'test-result.json', artifactHash: expectedHash }],
    });
    e.authority.compile(
      e.task,
      null,
      'workspace-check',
      {
        ...call,
        arguments: { ...call.arguments, validationCaseHash: registration.caseHash },
      },
      ['workspace.run'],
    );
    const actual = e.artifacts.put('{"passed":false}'),
      id = 'workspace-job';
    const outputHash = e.artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'execution-artifacts',
        jobId: id,
        requestHash: revision,
        workspaceRevisionHash: revision,
        containerId: revision,
        userExecId: revision,
        profile: 'node-offline-artifacts-v2',
        environmentHash: e.environmentHash,
        exitCode: 0,
        entries: [{ path: 'test-result.json', artifactHash: actual.hash, size: actual.size }],
        totalBytes: actual.size,
        writersQuiescent: true,
      }),
    ).hash;
    expect(
      e.validator.finish(e.task, {
        id,
        toolRequestId: 'workspace-check',
        workspaceRevisionHash: revision,
        authorizationVersion: e.task.authorizationVersion,
        state: 'CLEANED',
        outcome: 'EXITED',
        observation: { exitCode: 0 },
        descriptor: { request: { argv: ['node', 'tests.mjs'] } },
        output: { completeness: 'OUTPUTS_VERIFIED', artifactManifestHash: outputHash },
      } as ExecutionJob),
    ).toMatchObject({
      structureStatus: 'PASS',
      semanticStatus: 'FAIL',
      reason: expect.stringContaining('behavior assertion failed'),
    });
  });
  it('filters procedure applications before projecting history to root and scoped readers', () => {
    const e = setup();
    const authority = new ProcedureAuthority(e.store, e.artifacts);
    for (const scopeId of [null, 'worker-a']) {
      const note = e.write('source-' + scopeId, 'Read current numeric data', scopeId);
      const version = authority.propose(e.task, scopeId, note.operationId, [
        statisticsProcedure(
          e.artifacts.put('node environment').hash,
          note.sources[0]!.artifactHash,
        ),
      ])[0]!.version;
      for (const [id, taskId, scope] of [
        ['root', e.task.id, null],
        ['own', e.task.id, 'worker-a'],
        ['sibling', e.task.id, 'worker-b'],
        ['foreign', 'other-task', null],
        ['legacy', e.task.id, undefined],
      ] as const)
        e.store.putRecord('procedure-application', id + version, {
          version,
          taskId,
          scopeId: scope,
          requestId: id,
          originalCall: { parameters: { secret: id } },
        });
      const detail = authority.detail(e.task, scopeId, version);
      const ids = detail.history.map((h) => h.requestId);
      expect(ids).not.toContain('foreign');
      if (scopeId) expect(ids).toEqual(['own']);
      else expect(ids.sort()).toEqual(['legacy', 'own', 'root', 'sibling'].sort());
      const output = JSON.stringify(authority.read(e.task, scopeId, version));
      expect(output).not.toContain('other-task');
      expect(JSON.stringify(detail)).not.toContain('"secret":"foreign"');
    }
  });

  it('invalidates empty discovery on late cases and keeps stable, archived and scoped reads distinct', () => {
    const e = setup();
    e.store.putRecord('navigation-conversation', e.task.id, { projectId: 'source-project' });
    e.store.putRecord('navigation-project', 'source-project', {
      id: 'source-project',
      roots: [{ snapshotId: 'snapshot' }],
    });
    e.store.putRecord('user-project-grant', e.task.id, {
      state: 'ACTIVE',
      authorizationVersion: 1,
      snapshotId: 'snapshot',
    });
    const target = { ...e.task, id: 'target' };
    e.store.putRecord('task', target.id, target);
    e.store.putRecord('task-resources', target.id, {
      preferences: { memoryProjectIds: ['source-project'] },
    });
    e.store.putRecord('resource-preferences', 'current', { memoryProjectIds: ['source-project'] });
    const discovery = new MemoryDiscoveryAuthority(e.store, e.artifacts);
    const query = { query: 'Connection pool' };
    const scan = vi.spyOn(discovery, 'cases');
    expect(discovery.discover(target, null, query, null).cards).toHaveLength(0);
    const note = e.write('counter', 'Connection pool timeout', null, undefined, undefined, false, {
      details: { failureSignals: ['pool timeout'] },
    });
    expect(discovery.discover(target, null, query, null).cards.map((c) => c.id)).toContain(note.id);
    expect(discovery.discover(target, null, query, null).cacheHit).toBe(true);
    expect(scan).toHaveBeenCalledTimes(2);
    const revision = e.store.memoryCatalogRevision();
    expect(() =>
      e.store.transaction(() => {
        e.store.putRecord('memory-retrieval-state', note.id, { state: 'ARCHIVED' });
        throw Error('rollback');
      }),
    ).toThrow('rollback');
    expect(e.store.memoryCatalogRevision()).toBe(revision);
    e.store.putRecord('task', target.id, { ...target, revision: 2 });
    expect(e.store.memoryCatalogRevision()).toBe(revision);
    e.store.putRecord('memory-retrieval-state', note.id, { state: 'ARCHIVED' });
    expect(discovery.discover(target, null, query, null).cards).toHaveLength(0);
    expect(discovery.cases(target, null, { ...query, includeArchived: true })).toHaveLength(1);
    e.store.putRecord('memory-retrieval-state', note.id, { state: 'DEFAULT' });
    expect(discovery.discover(target, null, query, null).cards).toHaveLength(1);
    e.store.putRecord('cluster-scope', 'reader', {
      taskId: target.id,
      allowedTools: ['project.read'],
    });
    e.store.putRecord('cluster-scope', 'denied', { taskId: target.id, allowedTools: [] });
    expect(discovery.discover(target, 'reader', query, null).cards).toHaveLength(1);
    expect(discovery.discover(target, 'denied', query, null).cards).toHaveLength(0);
    e.store.putRecord('user-project-grant', e.task.id, { state: 'REVOKED' });
    expect(discovery.discover(target, null, query, null).cards).toHaveLength(0);
  });

  it('does not infer a path from duplicate bytes and verifies legacy dependencies conservatively', () => {
    const e = setup();
    const file = e.artifacts.put('v1'),
      next = e.artifacts.put('v2');
    const snapshot = (second: string) =>
      e.artifacts.put(
        canonicalJson({
          version: 1,
          kind: 'project-snapshot',
          policyVersion: 'project-readonly-v1',
          createdAt: new Date().toISOString(),
          consistency: 'per-file-capture',
          entries: [
            { path: 'a.ts', artifactHash: file.hash, size: 2 },
            { path: 'b.ts', artifactHash: second, size: 2 },
          ],
          totalBytes: 4,
          excludedCount: 0,
          partial: false,
          exclusions: [],
        }),
      ).hash;
    const original = snapshot(file.hash);
    e.store.putRecord('user-project-grant', e.task.id, {
      state: 'ACTIVE',
      authorizationVersion: 1,
      manifestHash: original,
    });
    const raw = {
      id: 'b.ts',
      kind: 'project',
      artifactHash: file.hash,
      contentHash: file.hash,
      offsetBytes: 0,
      lengthBytes: 2,
      exposure: 'CONTENT' as const,
    };
    const captured = captureMemoryDependencies(e.store, e.artifacts, e.task, [raw]);
    expect(captured.coverage).toBe('OPAQUE');
    const legacy = {
      ...captured,
      coverage: 'SOURCE_FILES' as const,
      files: [{ path: 'a.ts', artifactHash: file.hash }],
    };
    expect(memoryFilesVerified(e.artifacts, legacy)).toBe(false);
    expect(changedMemoryFiles(e.artifacts, legacy, snapshot(next.hash))).toBe(
      'PROJECT_SOURCE_CHANGED',
    );
    const receipt = e.artifacts.put(
      canonicalJson({
        snapshotId: 'snapshot',
        manifestHash: original,
        status: 'OK',
        truncated: false,
        nextCursor: null,
        nextOffsetBytes: null,
        scannedBytes: 2,
        sourceRefs: [{ path: 'b.ts', artifactHash: file.hash }],
        payload: { kind: 'read', path: 'b.ts', text: 'v1', offsetBytes: 0, bytesRead: 2 },
      }),
    );
    const source = { ...raw, artifactHash: receipt.hash };
    expect(captureMemoryDependencies(e.store, e.artifacts, e.task, [source]).coverage).toBe(
      'OPAQUE',
    );
    e.store.putRecord('user-tool-request', 'read', {
      taskId: e.task.id,
      call: { name: 'project.read' },
      state: 'SUCCEEDED',
      resultArtifactHash: receipt.hash,
    });
    const precise = captureMemoryDependencies(e.store, e.artifacts, e.task, [source]);
    expect(precise.files.map((f) => f.path)).toEqual(['b.ts']);
    expect(memoryFilesVerified(e.artifacts, precise)).toBe(true);
    expect(changedMemoryFiles(e.artifacts, precise, snapshot(next.hash))).toBe(
      'MEMORY_FILE_DEPENDENCY_CHANGED',
    );
    expect(
      changedMemoryFiles(e.artifacts, { ...precise, snapshotHash: 'f'.repeat(64) }, original),
    ).toBe('SOURCE_UNAVAILABLE');
  });
  it('keeps self-revision readable without allowing a stale sibling dependency', () => {
    const e = setup(),
      a = e.write('a', 'Original value');
    const revised = e.write('a', 'Corrected value', null, { id: a.id, artifactHash: a.version }, a);
    expect(e.memory.readable(e.task, null, revised.id, revised.version)).toBe(true);
    expect(memorySourceChange(e.store, e.artifacts, [revised.version, a.version])).toBe(
      'UPSTREAM_MEMORY_CHANGED',
    );
  });
  it('counts common observation sources once through derived memories and recalculations', () => {
    const e = setup(),
      code = e.artifacts.put('program').hash,
      environment = e.artifacts.put('environment').hash;
    const raw = e.artifacts.put(
      canonicalJson({
        observationId: 'observed-once',
        quantity: 'latency',
        unit: 'ms',
        programHash: code,
        environmentHash: environment,
        records: [
          { id: 'a', value: 10 },
          { id: 'b', value: 20 },
        ],
      }),
    ).hash;
    const mean = e.artifacts.put(
      canonicalJson({
        observationId: 'observed-once',
        quantity: 'latency',
        unit: 'ms',
        programHash: code,
        environmentHash: environment,
        aggregate: { metric: 'MEAN', value: 15, recordIds: ['a', 'b'] },
      }),
    ).hash;
    const a = e.write('route-a', 'Mean latency 15', null, { id: 'observed', artifactHash: raw });
    const b = e.write('route-b', 'Same result from a recalculation', null, {
      id: 'recomputed',
      artifactHash: mean,
    });
    expect(memoryObservationKeys(e.store, e.artifacts, [a.version, b.version, raw])).toHaveLength(
      1,
    );
  });
  it('discovers two cards once per question and immediately respects revoked scope', () => {
    const e = setup(),
      a = e.write('pool', 'Connection pool exhaustion'),
      b = e.write(
        'counter',
        'Connection pool timeout counterexample',
        null,
        undefined,
        undefined,
        false,
        { details: { failureSignals: ['pool timeout'] } },
      );
    e.store.putRecord('navigation-conversation', e.task.id, { projectId: 'source-project' });
    e.store.putRecord('navigation-project', 'source-project', {
      id: 'source-project',
      roots: [{ snapshotId: 'snapshot' }],
    });
    e.store.putRecord('user-project-grant', e.task.id, {
      state: 'ACTIVE',
      authorizationVersion: 1,
      snapshotId: 'snapshot',
    });
    const target = { ...e.task, id: 'target' };
    e.store.putRecord('task', target.id, target);
    e.store.putRecord('task-resources', target.id, {
      preferences: { memoryProjectIds: ['source-project'] },
    });
    e.store.putRecord('resource-preferences', 'current', { memoryProjectIds: ['source-project'] });
    const discovery = new MemoryDiscoveryAuthority(e.store, e.artifacts),
      scan = vi.spyOn(discovery, 'cases');
    expect(
      discovery
        .discover(target, null, { query: 'Connection pool' }, null)
        .cards.map((c) => c.id)
        .sort(),
    ).toEqual([a.id, b.id].sort());
    expect(discovery.discover(target, null, { query: 'Connection pool' }, null).cacheHit).toBe(
      true,
    );
    expect(scan).toHaveBeenCalledTimes(1);
    e.store.putRecord('resource-preferences', 'current', { memoryProjectIds: [] });
    expect(discovery.readableCase(target, null, a.id, a.version)).toBe(false);
    expect(discovery.discover(target, null, { query: 'Connection pool' }, null).cards).toEqual([]);
  });
  it('tracks file-level dependencies and ignores unrelated file changes', () => {
    const e = setup(),
      source = e.artifacts.put('program v1'),
      other = e.artifacts.put('readme v1');
    const manifest = (second: string, first = source.hash) =>
      e.artifacts.put(
        canonicalJson({
          version: 1,
          kind: 'project-snapshot',
          policyVersion: 'project-readonly-v1',
          createdAt: new Date().toISOString(),
          consistency: 'per-file-capture',
          entries: [
            { path: 'README.md', artifactHash: second, size: 9 },
            { path: 'program.ts', artifactHash: first, size: 10 },
          ],
          totalBytes: 19,
          excludedCount: 0,
          partial: false,
          exclusions: [],
        }),
      ).hash;
    const initial = manifest(other.hash);
    e.store.putRecord('user-project-grant', e.task.id, {
      manifestHash: initial,
      authorizationVersion: 1,
      state: 'ACTIVE',
    });
    const dependencies = captureMemoryDependencies(e.store, e.artifacts, e.task, [
      {
        id: 'file',
        kind: 'project',
        artifactHash: source.hash,
        contentHash: source.hash,
        offsetBytes: 0,
        lengthBytes: 10,
        exposure: 'CONTENT',
      },
    ]);
    expect(dependencies.coverage).toBe('SOURCE_FILES');
    expect(
      changedMemoryFiles(e.artifacts, dependencies, manifest(e.artifacts.put('readme v2').hash)),
    ).toBeNull();
    expect(
      changedMemoryFiles(
        e.artifacts,
        dependencies,
        manifest(other.hash, e.artifacts.put('program v2').hash),
      ),
    ).toBe('MEMORY_FILE_DEPENDENCY_CHANGED');
  });
  it('binds executable procedures to current objects and structured parameters', () => {
    const e = setup(),
      note = e.write('method', 'Recompute statistics from current input');
    const authority = new ProcedureAuthority(e.store, e.artifacts),
      environmentHash = e.artifacts.put('node environment').hash;
    const code =
      "import fs from 'node:fs'; const input=JSON.parse(fs.readFileSync('inputs.json','utf8')); fs.writeFileSync('result.json',JSON.stringify({items:input.expectedItemIds.map(id=>({id,status:'ok',value:input.parameters.scale}))}));";
    const proposal = authority.propose(e.task, null, note.operationId, [
      {
        key: 'stats',
        title: 'Recompute',
        conditions: [{ name: 'format', value: 'numeric' }],
        exclusions: [{ name: 'format', value: 'text' }],
        inputs: [{ name: 'data', description: 'Current records' }],
        parameters: [{ name: 'scale', type: 'number', required: true }],
        output: 'One result per requested ID',
        language: 'node',
        code,
        environmentHash,
        tools: ['objects.transform'],
        checks: ['COMPLETE_ITEM_IDS', 'ALL_ITEMS_OK'],
        sourceHashes: [note.sources[0]!.artifactHash],
      },
    ])[0]!;
    e.store.putRecord('user-execution-grant', e.task.id, { state: 'ACTIVE', environmentHash });
    const object = new ObjectAuthority(e.store, e.artifacts).index(
      e.task,
      null,
      'current-data',
      e.artifacts.put('[1,2,3]').hash,
      'dataset',
      'current.json',
    );
    const call = {
      name: 'procedures.apply' as const,
      arguments: {
        version: proposal.version,
        inputs: [{ inputId: 'data', objectId: object.id, version: object.version }],
        parameters: { scale: 2 },
        conditions: [{ name: 'format', value: 'numeric' }],
        expectedItemIds: ['sum'],
        timeoutMs: 1000,
      },
    };
    const compiled = authority.compile(e.task, null, 'apply', call, [
      'objects.transform',
      'workspace.run',
    ]);
    if (compiled.name !== 'objects.transform') throw Error('Expected object transform');
    expect(compiled.arguments.code).toBe(code);
    expect(compiled.arguments.parameters).toEqual({ scale: 2 });
    expect(compiled.arguments.inputs[0]?.objectId).toBe(object.id);
    expect(() =>
      authority.compile(
        e.task,
        null,
        'negative',
        {
          ...call,
          arguments: { ...call.arguments, conditions: [{ name: 'format', value: 'text' }] },
        },
        ['objects.transform', 'workspace.run'],
      ),
    ).toThrow('conditions');
    expect(() => authority.publish(e.task, proposal.version)).toThrow('independent');
    e.store.putRecord('user-execution-grant', e.task.id, {
      state: 'ACTIVE',
      environmentHash: e.artifacts.put('different environment').hash,
    });
    expect(() =>
      authority.compile(e.task, null, 'changed', call, ['objects.transform', 'workspace.run']),
    ).toThrow('environment');
    const view = e.store.getRecord<any>('runtime-context-view', note.operationId);
    e.store.putRecord('runtime-context-view', note.operationId, {
      ...view,
      sources: [{ id: note.id, kind: 'memory', artifactHash: note.version, exposure: 'CONTENT' }],
    });
    const dependent = authority.propose(e.task, null, note.operationId, [
      {
        ...e.store.getRecord<any>('procedure', proposal.version).definition,
        sourceHashes: [note.version],
      },
    ])[0]!;
    expect(authority.read(e.task, null, dependent.version).status).toBe('OK');
    e.write('method', 'Withdrawn advice', null, undefined, note, true);
    expect(() => authority.read(e.task, null, dependent.version)).toThrow('source was withdrawn');
  });
  it('rejects a JSON lookalike as real runtime evaluation evidence', () => {
    const e = setup(),
      hash = e.artifacts.put(
        canonicalJson({
          kind: 'real-runtime-trial-v2',
          cost: { modelCalls: 1 },
          outputHash: 'a'.repeat(64),
        }),
      ).hash;
    expect(() => new EvaluationTrialAuthority(e.store, e.artifacts).receipt(hash)).toThrow(
      'real bound and settled run',
    );
  });
  it('preserves optional metadata, keeps event time distinct, and retrieves archived memories', () => {
    const e = setup();
    const a = e.write('plan', 'Plan to calibrate', null, undefined, undefined, false, {
      conditions: [{ name: 'unit', value: 'SI' }],
      details: { occurrence: 'PLANNED', eventTime: '2026-01-01', cues: ['torque calibration'] },
    });
    const b = e.write('plan', 'Calibration is still pending', null, undefined, a, false, {
      retrievalState: 'ARCHIVED',
    });
    expect(b).toMatchObject({
      schemaVersion: 2,
      conditions: a.conditions,
      details: a.details,
      retrievalState: 'ARCHIVED',
    });
    expect(b.recordedAt).not.toBe(b.details?.eventTime);
    expect(e.memory.view(e.task, null).entries).toEqual([]);
    expect(
      e.memory.view(e.task, null, { query: 'torque', includeArchived: true }).entries[0]?.id,
    ).toBe(a.id);
    const c = e.write('plan', 'Explicit metadata reset', null, undefined, b, false, {
      clearFields: ['conditions', 'details'],
    });
    expect(c.conditions).toBeUndefined();
    expect(c.details).toBeUndefined();
  });
  it('publishes personal preferences only after user review and supports withdrawal', () => {
    const e = setup(),
      entry = e.write('preference', 'Prefer concise reports', null, undefined, undefined, false, {
        details: {
          preference: {
            scope: 'USER_DEFAULT',
            statedBySourceHash: e.artifacts.put('Prefer concise reports').hash,
          },
        },
      });
    const project = new ProjectMemoryAuthority(e.store, e.artifacts),
      discovery = new MemoryDiscoveryAuthority(e.store, e.artifacts);
    const proposed = project.apply(e.task, null, 'personal-propose', [
      {
        action: 'PROPOSE',
        target: 'PERSONAL',
        memoryId: entry.id,
        memoryVersion: entry.version,
        key: 'reports',
        expectedVersion: null,
      },
    ])[0] as any;
    expect(proposed.status).toBe('PROPOSED');
    const action = {
      action: 'ACCEPT' as const,
      target: 'PERSONAL' as const,
      proposalId: proposed.proposalId,
      proposalHash: proposed.proposalHash,
    };
    expect(project.apply(e.task, null, 'model-publish', [action])[0]).toMatchObject({
      reason: 'PERSONAL_PUBLICATION_REVIEW_REQUIRED',
    });
    expect(project.apply(e.task, null, 'user-publish', [action], true)[0]).toMatchObject({
      status: 'ACTIVE',
    });
    const shared = discovery.personal(e.task).entries[0]!;
    expect(discovery.readablePersonal(e.task, shared.id, shared.version)).toBe(true);
    project.apply(
      e.task,
      null,
      'user-retire',
      [
        {
          action: 'RETIRE',
          target: 'PERSONAL',
          entryId: shared.id,
          expectedVersion: shared.version,
          reason: 'Preference changed',
        },
      ],
      true,
    );
    expect(discovery.personal(e.task).entries).toEqual([]);
  });
  it('records exposure separately from an application and only attaches actual operation results', () => {
    const e = setup(),
      memory = e.write('rule', 'Inspect the connection pool');
    const source = {
      id: memory.id,
      kind: 'memory',
      artifactHash: memory.version,
      contentHash: memory.version,
      offsetBytes: 0,
      lengthBytes: 25,
      exposure: 'CONTENT' as const,
    };
    const view = {
      id: 'view-use',
      taskId: e.task.id,
      scopeId: null,
      operationId: 'use',
      authorizationVersion: 1,
      inputVersion: 1,
      sources: [source],
    } as any;
    e.store.putRecord('runtime-context-view', 'use', view);
    const feedback = new MemoryFeedbackAuthority(e.store, e.artifacts);
    feedback.expose(view);
    expect(feedback.view(e.task, null).applications).toHaveLength(0);
    const result = feedback.apply(e.task, null, 'use', [
      {
        memoryId: memory.id,
        version: memory.version,
        purpose: 'METHOD',
        intendedAction: 'Inspect pool limit',
        unknownConditions: ['pool version'],
      },
    ]);
    expect(result[0]?.status).toBe('RECORDED');
    e.store.putRecord('user-tool-request', 'pool-check', {
      id: 'pool-check',
      taskId: e.task.id,
      sourceOperationId: 'use',
      state: 'SUCCEEDED',
      resultArtifactHash: e.artifacts.put('observed pool limit').hash,
    });
    const applications = feedback.view(e.task, null).applications;
    expect(applications[0]?.outcomes).toMatchObject([{ id: 'pool-check', status: 'SUCCEEDED' }]);
    expect(applications[0]?.feedback).toEqual([]);
  });
  it.each([
    ['SINGLE', null],
    ['ULTRA', null],
    ['ULTRA', 'worker'],
  ] as const)('keeps canonical dependencies for %s/%s', (architecture, scopeId) => {
    const e = setup(architecture),
      entry = e.write('measurement', 'Measured 123 ms', scopeId);
    const packet = { taskMemory: { entries: [entry] } };
    const marker = scopeId ? 'CLUSTER' : 'TASK';
    const base = {
      prompt: `BEGIN_${marker}_PACKET\n${canonicalJson(packet)}\nEND_${marker}_PACKET`,
      manifest: {},
    };
    const job = { id: 'job', blocks: contextCandidates(base, e.artifacts), reads: [] } as any;
    const reply = {
      selection: [{ kind: 'SOURCE', blockId: 'memory:' + entry.id, representation: 'ORIGINAL' }],
      summaries: [],
      gaps: [],
      compaction: { mode: 'KEEP' },
    } as any;
    const compiled = compileManagedContext(base, job, reply, e.artifacts, 65536);
    const view = new RuntimeContextAuthority(e.store, e.artifacts).issue({
      task: e.task,
      scopeId,
      operationId: 'consumer',
      turnId: 'turn',
      contextArtifactHash: e.artifacts.put(canonicalJson(compiled)).hash,
      inputCeiling: 10000,
      request: { prompt: compiled.prompt, maxOutputTokens: 100 },
    })!;
    expect(view.sources.filter((s) => s.kind === 'memory')).toHaveLength(1);
    const candidates = new CandidateAuthority(e.store, e.artifacts);
    const candidate = candidates.propose(e.task, {
      ...(scopeId ? { scopeId } : {}),
      turnId: 'turn',
      operationId: 'consumer',
      workspaceRevisionHash: null,
      artifactHash: e.artifacts.put(
        canonicalJson({
          version: 1,
          kind: 'candidate',
          message: 'done',
          frontier: { summary: 'done', nextSteps: [], unresolved: [] },
        }),
      ).hash,
    });
    expect(candidate.readSet).toEqual([{ kind: 'memory', id: entry.id, version: entry.version }]);
    expect(candidates.assess(e.task, candidate).reasons).not.toContain('MEMORY_DEPENDENCY_CHANGED');
    e.write(entry.key, 'Withdrawn', scopeId, undefined, entry, true);
    expect(candidates.assess(e.task, candidate).reasons).toContain('MEMORY_DEPENDENCY_CHANGED');
    const reference = compileManagedContext(
      base,
      job,
      { ...reply, selection: [{ ...reply.selection[0], representation: 'REFERENCE' }] },
      e.artifacts,
      65536,
    );
    expect(reference.prompt).not.toContain('Measured 123 ms');
    expect(contextParts(reference).packet.taskMemory.entries).toEqual([]);
    const excerpt = compileManagedContext(
      base,
      job,
      {
        ...reply,
        selection: [
          {
            ...reply.selection[0],
            representation: 'EXCERPT',
            range: { offsetBytes: 0, lengthBytes: 10 },
          },
        ],
      },
      e.artifacts,
      65536,
    );
    expect(excerpt.prompt).not.toContain('Measured 123 ms');
  });
  it('withdraws derived local guidance when an upstream memory changes', () => {
    const e = setup(),
      a = e.write('a', 'value 12');
    const b = e.write('b', 'Use value 12', null, { id: a.id, artifactHash: a.version });
    expect(b.sourceBindings?.[0]?.lengthBytes).toBeGreaterThan(0);
    e.write('a', 'value 12 withdrawn', null, undefined, a, true);
    expect(e.memory.view(e.task, null, { query: 'value' }).entries.map((m) => m.id)).not.toContain(
      b.id,
    );
    expect(e.memory.readable(e.task, null, b.id, b.version)).toBe(false);
    expect(e.artifacts.read(b.version).length).toBeGreaterThan(0);
    expect(e.memory.view(e.task, null).dependencyOmissions).toContainEqual({
      id: b.id,
      version: b.version,
      reason: 'UPSTREAM_MEMORY_CHANGED',
    });
  });
});
