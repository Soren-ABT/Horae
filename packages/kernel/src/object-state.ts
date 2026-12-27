import { createHash } from 'node:crypto';
import {
  evaluationMemoryDisabled,
  treatmentBlock,
  treatmentReplacement,
} from './evaluation-intervention.js';
import { assessChange, ObservationSchema, measureRecords } from './condition-impact.js';
import { hasScopeObjectGrant, putScopeObjectGrant } from './scope-object-grants.js';
import type { ClusterScope } from '../../contracts/src/cluster.js';
import { dirname } from 'node:path';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import {
  ObjectRefSchema,
  type ObjectRef,
  type ObjectToolCall,
} from '../../contracts/src/objects.js';
import { ExecutionArtifactManifestSchema } from '../../contracts/src/execution.js';
import type { ExecutionJob } from '../../contracts/src/user-execution.js';
import type { UserToolRequest } from '../../contracts/src/user-task.js';
import {
  ProjectManifestSchema,
  ProjectSnapshotSummarySchema,
} from '../../contracts/src/project.js';
import { createWorkspaceRevision } from '../../workspaces/src/index.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
const hash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
// A tool result can have the same bytes in several requests or tasks.
export function runtimeObjectId(
  taskId: string,
  scopeId: string | null,
  sourceId: string,
  artifactHash: string,
  kind: ObjectRef['kind'],
  label: string,
) {
  return 'object-' + hash({ taskId, scopeId, sourceId, artifactHash, kind, label }).slice(0, 48);
}
interface ObjectRecord {
  ref: ObjectRef;
  taskId: string;
  scopeId: string | null;
  authorizationVersion: number;
  sourceId: string;
  createdSequence: number;
}
export class ObjectAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  private intervened(task: Task, scopeId: string | null, o: ObjectRecord) {
    return (
      evaluationMemoryDisabled(this.store, task.id, scopeId, o.sourceId) ||
      treatmentBlock(this.store, task.id, scopeId, o.ref.id, o.ref.version)
    );
  }
  private reference(task: Task, scopeId: string | null, o: ObjectRecord): ObjectRef {
    const replacement =
      treatmentReplacement(
        this.store,
        this.artifacts,
        task.id,
        scopeId,
        o.sourceId,
        o.ref.version,
      ) ??
      treatmentReplacement(this.store, this.artifacts, task.id, scopeId, o.ref.id, o.ref.version);
    return replacement
      ? { ...o.ref, version: replacement.version, size: Buffer.byteLength(replacement.content) }
      : o.ref;
  }
  index(
    task: Task,
    scopeId: string | null,
    sourceId: string,
    artifactHash: string,
    kind: ObjectRef['kind'],
    label: string,
  ): ObjectRef {
    const id = runtimeObjectId(task.id, scopeId, sourceId, artifactHash, kind, label);
    const previous = this.store.getRecord<ObjectRecord>('runtime-object', id);
    if (previous) return previous.ref;
    const content = this.artifacts.read(artifactHash),
      ref = ObjectRefSchema.parse({
        id,
        version: artifactHash,
        kind,
        label,
        size: content.length,
        mediaType: label.endsWith('.json') ? 'application/json' : 'application/octet-stream',
      });
    const createdSequence = this.store.appendEvent({
      taskId: task.id,
      type: 'RuntimeObjectRecorded',
      payload: { id, version: artifactHash, sourceId, scopeId },
    });
    this.store.putRecord('runtime-object', id, {
      ref,
      taskId: task.id,
      scopeId,
      sourceId,
      authorizationVersion: task.authorizationVersion,
      createdSequence,
    } satisfies ObjectRecord);
    return ref;
  }
  directory(task: Task, scopeId: string | null): ObjectRef[] {
    return this.store
      .recordsForTask<ObjectRecord>('runtime-object', task.id)
      .filter(
        (o) =>
          o.authorizationVersion === task.authorizationVersion &&
          (scopeId === null ||
            o.scopeId === scopeId ||
            hasScopeObjectGrant(this.store, task, scopeId, o.ref)),
      )
      .filter((o) => !this.intervened(task, scopeId, o))
      .sort((a, b) => a.createdSequence - b.createdSequence)
      .slice(-12)
      .map((o) => this.reference(task, scopeId, o));
  }
  list(
    task: Task,
    scopeId: string | null,
    call: Extract<ObjectToolCall, { name: 'objects.list' }>,
  ) {
    const all = this.store
      .recordsForTask<ObjectRecord>('runtime-object', task.id)
      .filter(
        (o) =>
          o.authorizationVersion === task.authorizationVersion &&
          (scopeId === null ||
            o.scopeId === scopeId ||
            hasScopeObjectGrant(this.store, task, scopeId, o.ref)),
      )
      .filter((o) => !this.intervened(task, scopeId, o))
      .sort((a, b) => a.createdSequence - b.createdSequence);
    const index = call.arguments.afterObjectId
      ? all.findIndex((o) => o.ref.id === call.arguments.afterObjectId)
      : -1;
    if (call.arguments.afterObjectId && index < 0)
      throw new HoraeError('OBJECT_CURSOR', 'Object cursor is outside this scope');
    const items = all
      .slice(index + 1, index + 1 + call.arguments.limit)
      .map((o) => this.reference(task, scopeId, o));
    return {
      status: 'OK' as const,
      scannedBytes: 0,
      payload: {
        kind: 'object-directory',
        items,
        total: all.length,
        nextAfterObjectId:
          index + 1 + items.length < all.length ? (items.at(-1)?.id ?? null) : null,
      },
    };
  }
  get(task: Task, scopeId: string | null, id: string, version: string): ObjectRef {
    const object = this.store.getRecord<ObjectRecord>('runtime-object', id);
    if (object && this.intervened(task, scopeId, object))
      throw new HoraeError(
        'EVAL_MEMORY_DISABLED',
        'This checkpoint intervention disables the selected memory',
      );
    if (
      !object ||
      object.taskId !== task.id ||
      object.authorizationVersion !== task.authorizationVersion ||
      (scopeId !== null &&
        object.scopeId !== scopeId &&
        !hasScopeObjectGrant(this.store, task, scopeId, object.ref))
    )
      throw new HoraeError(
        'OBJECT_ACCESS_DENIED',
        'Object is outside this executor’s current source scope',
      );
    const reference = this.reference(task, scopeId, object);
    if (reference.version !== version)
      throw new HoraeError('OBJECT_VERSION_MISMATCH', 'Use the exact issued object version');
    this.artifacts.read(version);
    return reference;
  }
  read(
    task: Task,
    scopeId: string | null,
    call: Extract<ObjectToolCall, { name: 'objects.read' }>,
  ) {
    const a = call.arguments,
      ref = this.get(task, scopeId, a.objectId, a.version),
      content = this.artifacts.read(ref.version);
    if (a.offsetBytes > content.length)
      throw new HoraeError('OBJECT_OFFSET', 'Offset exceeds the object');
    const bytes = content.subarray(a.offsetBytes, a.offsetBytes + a.maxBytes),
      next = a.offsetBytes + bytes.length;
    return {
      status: 'OK' as const,
      scannedBytes: bytes.length,
      payload: {
        kind: 'object-page',
        ref,
        offsetBytes: a.offsetBytes,
        bytesRead: bytes.length,
        totalBytes: content.length,
        nextOffsetBytes: next < content.length ? next : null,
        encoding: 'base64',
        data: bytes.toString('base64'),
        text: bytes.toString('utf8'),
      },
    };
  }
  assess(
    task: Task,
    scopeId: string | null,
    call: Extract<ObjectToolCall, { name: 'objects.assess' }>,
  ) {
    const { previous, target } = call.arguments;
    const unresolved = (reason: string, scannedBytes = 0) => ({
      status: 'OK' as const,
      scannedBytes,
      payload: {
        disposition: 'UNRESOLVED',
        action: 'READ_EXISTING',
        reason,
        observationId: previous.observationId,
        createsObservation: false,
      },
    });
    // Authority is checked before reading any original; booleans supplied by a model are not evidence.
    const source = this.get(task, scopeId, previous.source.objectId, previous.source.version);
    const next = this.get(task, scopeId, target.source.objectId, target.source.version);
    if (source.size + next.size > 1048576) return unresolved('PARTITION_OBSERVATIONS_FIRST');
    const parsed = ObservationSchema.safeParse(
      JSON.parse(this.artifacts.read(source.version).toString('utf8')),
    );
    const replacement = ObservationSchema.safeParse(
      JSON.parse(this.artifacts.read(next.version).toString('utf8')),
    );
    const scannedBytes = source.size + (source.id === next.id ? 0 : next.size);
    if (!parsed.success || !replacement.success)
      return unresolved('UNSUPPORTED_OBSERVATION_FORMAT', scannedBytes);
    const original = parsed.data,
      data = replacement.data;
    if (
      original.observationId !== previous.observationId ||
      original.quantity !== previous.quantity ||
      original.unit !== previous.unit ||
      original.programHash !== previous.programHash ||
      original.environmentHash !== previous.environmentHash ||
      !!original.records !== (previous.representation === 'RAW') ||
      (original.aggregate &&
        (original.aggregate.metric !== previous.metric ||
          canonicalJson([...original.aggregate.recordIds].sort()) !==
            canonicalJson([...previous.recordIds].sort()))) ||
      (original.records &&
        previous.recordIds.some((id) => !original.records!.some((r) => r.id === id)))
    )
      return unresolved('DEPENDENCY_DISAGREES_WITH_ORIGINAL', scannedBytes);
    if (
      !previous.witnessHashes.includes(source.version) ||
      !target.witnessHashes.includes(next.version)
    )
      return unresolved('OBSERVATION_WITNESS_REQUIRED', scannedBytes);
    const matched = data.records?.filter((r) => target.recordIds.includes(r.id)) ?? [];
    const rawSourceAvailable =
      !!data.records &&
      matched.length === target.recordIds.length &&
      data.quantity === target.quantity &&
      data.unit === target.unit &&
      data.observationId === target.observationId &&
      data.programHash === target.programHash &&
      data.environmentHash === target.environmentHash;
    const impact = assessChange({ previous, target, sourceReadable: true, rawSourceAvailable });
    const value =
      impact.disposition === 'PRESERVED'
        ? (original.aggregate?.value ??
          measureRecords(
            original.records!.filter((r) => previous.recordIds.includes(r.id)).map((r) => r.value),
            previous.metric,
          ))
        : impact.disposition === 'RECOMPUTE'
          ? measureRecords(
              matched.map((r) => r.value),
              target.metric,
            )
          : null;
    return {
      status: 'OK' as const,
      scannedBytes,
      payload: {
        ...impact,
        observationId:
          impact.disposition === 'RECOMPUTE' ? data.observationId : impact.observationId,
        value,
        source: target.source,
        metric: target.metric,
        recordCount: target.recordIds.length,
        independentObservationCount:
          impact.disposition === 'RECOMPUTE' || impact.disposition === 'PRESERVED' ? 1 : 0,
        instruction:
          'A reinterpretation reuses the original observation. NEW_EXECUTION is a request for evidence, not a completed measurement.',
      },
    };
  }
  shareDependency(
    task: Task,
    producerScopeId: string,
    consumer: Pick<ClusterScope, 'id' | 'planId' | 'epoch'>,
    candidateHash: string,
  ): ObjectRef[] {
    const candidate = this.store
      .recordsForTask<{
        taskId: string;
        scopeId: string;
        artifactHash: string;
        createdSequence: number;
      }>('candidate-version', task.id)
      .find((c) => c.scopeId === producerScopeId && c.artifactHash === candidateHash);
    const candidateRef = this.index(
      task,
      producerScopeId,
      candidateHash,
      candidateHash,
      'candidate',
      'candidate.json',
    );
    const exports = this.store
      .recordsForTask<ObjectRecord>('runtime-object', task.id)
      .filter(
        (o) =>
          o.scopeId === producerScopeId &&
          o.authorizationVersion === task.authorizationVersion &&
          (o.ref.id === candidateRef.id ||
            (candidate &&
              o.createdSequence <= candidate.createdSequence &&
              o.ref.kind === 'execution-file')),
      );
    for (const object of exports)
      putScopeObjectGrant(this.store, {
        taskId: task.id,
        producerScopeId,
        consumerScopeId: consumer.id,
        scopeEpoch: consumer.epoch,
        planId: consumer.planId,
        candidateHash,
        object: object.ref,
        authorizationVersion: task.authorizationVersion,
      });
    return exports.slice(-12).map((o) => o.ref);
  }
  transformInputBytes(
    task: Task,
    scopeId: string | null,
    call: Extract<ObjectToolCall, { name: 'objects.transform' }>,
  ) {
    return call.arguments.inputs.reduce(
      (total, input) => total + this.get(task, scopeId, input.objectId, input.version).size,
      0,
    );
  }
  prepareTransform(
    task: Task,
    scopeId: string | null,
    request: UserToolRequest,
    call: Extract<ObjectToolCall, { name: 'objects.transform' }>,
  ): UserToolRequest {
    const a = call.arguments;
    if (
      new Set(a.inputs.map((i) => i.inputId)).size !== a.inputs.length ||
      new Set(a.expectedItemIds).size !== a.expectedItemIds.length
    )
      throw new HoraeError('BATCH_DUPLICATE_ID', 'Input and expected output IDs must be unique');
    const entries = a.inputs.map((input, index) => {
      const ref = this.get(task, scopeId, input.objectId, input.version);
      if (ref.size > 1048576)
        throw new HoraeError('TRANSFORM_INPUT_LIMIT', 'Page or partition inputs larger than 1 MiB');
      return { path: `inputs/${index}.data`, artifactHash: ref.version, size: ref.size };
    });
    const script = a.language === 'node' ? 'transform.mjs' : 'transform.py';
    const metadata = canonicalJson({
      inputs: a.inputs.map((i, index) => ({ ...i, path: entries[index]!.path })),
      expectedItemIds: a.expectedItemIds,
      ...(a.parameters ? { parameters: a.parameters } : {}),
      outputPath: 'result.json',
    });
    for (const [path, content] of [
      [script, a.code],
      ['inputs.json', metadata],
    ])
      entries.push({
        path: path!,
        artifactHash: this.artifacts.put(content!).hash,
        size: Buffer.byteLength(content!),
      });
    const id = 'transform-' + hash(request.id).slice(0, 40),
      createdAt = new Date().toISOString();
    const manifest = ProjectManifestSchema.parse({
      version: 1,
      kind: 'project-snapshot',
      policyVersion: 'project-readonly-v1',
      createdAt,
      consistency: 'per-file-capture',
      entries: entries.sort((a, b) => a.path.localeCompare(b.path)),
      totalBytes: entries.reduce((n, e) => n + e.size, 0),
      excludedCount: 0,
      partial: false,
      exclusions: [],
    });
    const summary = ProjectSnapshotSummarySchema.parse({
      id,
      label: 'Pure object transform',
      manifestHash: this.artifacts.put(canonicalJson(manifest)).hash,
      createdAt,
      fileCount: entries.length,
      totalBytes: manifest.totalBytes,
      excludedCount: 0,
      partial: false,
      policyVersion: 'project-readonly-v1',
    });
    const workspace = createWorkspaceRevision(dirname(this.artifacts.directory), id, summary);
    this.store.putRecord('object-transform', request.id, {
      taskId: task.id,
      scopeId,
      requestId: request.id,
      inputRefs: a.inputs,
      expectedItemIds: a.expectedItemIds,
      workspaceRevisionHash: workspace.revisionHash,
      language: a.language,
    });
    return {
      ...request,
      snapshotId: workspace.revision.project.id,
      manifestHash: workspace.revision.project.manifestHash,
      workspaceId: id,
      revisionHash: workspace.revisionHash,
      call: {
        name: 'workspace.run',
        arguments: {
          argv: [a.language === 'node' ? 'node' : 'python', script],
          expectedRevisionHash: workspace.revisionHash,
          timeoutMs: a.timeoutMs,
          exportPaths: ['result.json'],
        },
      },
    };
  }
  finish(task: Task, job: ExecutionJob) {
    if (
      job.output?.completeness !== 'OUTPUTS_VERIFIED' ||
      !job.output.artifactManifestHash ||
      job.authorizationVersion !== task.authorizationVersion
    )
      return [];
    const manifest = ExecutionArtifactManifestSchema.parse(
      JSON.parse(this.artifacts.read(job.output.artifactManifestHash).toString('utf8')),
    );
    const refs = manifest.entries.map((e) =>
      this.index(
        task,
        job.consumer?.scopeId ?? null,
        job.id,
        e.artifactHash,
        'execution-file',
        e.path,
      ),
    );
    const transform = this.store.getRecord<{ expectedItemIds: string[] }>(
      'object-transform',
      job.toolRequestId,
    );
    if (transform) {
      const entry = manifest.entries.find((e) => e.path === 'result.json');
      let status = 'FAIL',
        reason = 'Batch output must contain each expected item ID exactly once';
      try {
        const parsed = JSON.parse(this.artifacts.read(entry!.artifactHash).toString('utf8')) as {
          items: Array<{ id: string; status: string }>;
        };
        if (
          Array.isArray(parsed.items) &&
          parsed.items.length === transform.expectedItemIds.length &&
          new Set(parsed.items.map((i) => i.id)).size === parsed.items.length &&
          parsed.items.every(
            (i) => transform.expectedItemIds.includes(i.id) && ['ok', 'error'].includes(i.status),
          )
        ) {
          status = parsed.items.some((i) => i.status === 'error') ? 'ITEM_ERRORS' : 'PASS';
          reason = 'Exact item coverage and explicit per-item outcomes verified';
        }
      } catch {
        /* Failed output remains inspectable; it is never presented as complete batch coverage. */
      }
      this.store.putRecord('object-transform-validation', job.toolRequestId, {
        requestId: job.toolRequestId,
        jobId: job.id,
        artifactManifestHash: job.output.artifactManifestHash,
        status,
        reason,
      });
    }
    return refs;
  }
}
