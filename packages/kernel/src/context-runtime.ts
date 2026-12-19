import { memoryRetrievalState } from './memory-retrieval-state.js';
import { evaluationMemoryDisabled, treatmentReplacement } from './evaluation-intervention.js';
import { ObjectAuthority } from './object-state.js';
import {
  memoryIdentity,
  memorySourceChange,
  foreignSourceAccessChanged,
} from './memory-lineage.js';
import { captureMemoryDependencies } from './memory-dependencies.js';
import { MemoryFeedbackAuthority } from './memory-feedback.js';
import { ProcedureAuthority } from './procedure-state.js';
import { memoryUtility } from './memory-selection.js';
import type { MemorySelectionQuery } from '../../contracts/src/context-memory.js';
import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import type {
  RuntimeContextView,
  ContextSourceRef,
  MemoryUpdate,
  TaskMemoryEntry,
} from '../../contracts/src/context-runtime.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type { ProviderRequest } from '../../providers/src/types.js';
import { estimateModelInput } from '../../providers/src/input-meter.js';
import { RuntimeAuthority } from './runtime-state.js';
import { HarnessPolicyAuthority } from './harness-policy.js';
import { knowledgeDisclosures } from './context-reading.js';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => hash(canonicalJson(value));
type Obj = Record<string, any>;

/** Excerpts are navigational references. They never authorize a memory update
 * or imply disclosure of the intervening bytes of a message or tool result. */
function historyReferences(
  packet: Obj,
  add: (
    id: string,
    kind: string,
    hash: string,
    text: string,
    offset: number,
    exposure: 'REFERENCE',
  ) => void,
) {
  for (const entry of [
    ...(packet.userHistoryWindow?.entries ?? []),
    ...(packet.historyDigest?.entries ?? []),
  ])
    for (const range of entry.ranges ?? entry.excerpts)
      add(entry.id, 'message', entry.artifactHash, range.content, range.offsetBytes, 'REFERENCE');
  for (const kind of ['message', 'tool'] as const) {
    const rows =
      kind === 'message' ? packet.omittedAssistantMessages : packet.omittedToolObservations;
    for (const row of rows ?? []) {
      const nav = row.navigation;
      const id = kind === 'message' ? row.id : row.requestId;
      if (nav?.preview) add(id, kind, nav.sourceArtifactHash, nav.preview, 0, 'REFERENCE');
    }
  }
}

function mergeRetainedSources(sources: ContextSourceRef[], retained?: ContextSourceRef[]) {
  if (!retained?.length) return;
  const seen = new Set(sources.map(canonicalJson));
  for (const source of retained) {
    const key = canonicalJson(source);
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push(source);
  }
}

interface ContextIssue {
  task: Task;
  scopeId: string | null;
  operationId: string;
  turnId: string;
  contextArtifactHash: string;
  request: ProviderRequest;
  inputCeiling: number;
  sessionId?: string;
  retainedNativeTurns?: RuntimeContextView['retainedNativeTurns'];
  retainedSources?: ContextSourceRef[];
  toolResultPruning?: RuntimeContextView['toolResultPruning'];
  consumerKey?: string;
}

/** Audit actual loaded bytes separately from reference-only directories. */
export class RuntimeContextAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  issue(input: ContextIssue) {
    const runtime = new RuntimeAuthority(this.store, this.artifacts).binding(input.task.id);
    if (!runtime) return;
    const context = JSON.parse(
      this.artifacts.read(input.contextArtifactHash).toString('utf8'),
    ) as Obj;
    const match = String(context.prompt).match(
      /BEGIN_(?:TASK|CLUSTER|SCOPED_REASONING|CONTEXT)_PACKET\n([\s\S]*?)\nEND_(?:TASK|CLUSTER|SCOPED_REASONING|CONTEXT)_PACKET/,
    );
    const packet = (context.packet ?? (match ? JSON.parse(match[1]!) : {})) as Obj,
      sources: ContextSourceRef[] = [];
    const add = (
      id: string,
      kind: string,
      artifactHash: string,
      content: unknown,
      offsetBytes = 0,
      exposure: 'CONTENT' | 'REFERENCE' = 'CONTENT',
    ) => {
      const text = typeof content === 'string' ? content : canonicalJson(content);
      if (exposure === 'CONTENT') this.artifacts.put(text);
      if (!artifactHash || !/^[a-f0-9]{64}$/.test(artifactHash))
        throw new HoraeError(
          'CONTEXT_SOURCE_MISSING',
          'Loaded context source has no immutable origin',
        );
      sources.push({
        id,
        kind,
        artifactHash,
        contentHash: hash(text),
        offsetBytes,
        lengthBytes: Buffer.byteLength(text),
        exposure,
        ...(memoryIdentity(kind, id, artifactHash)
          ? { memoryIdentity: memoryIdentity(kind, id, artifactHash)! }
          : {}),
      });
    };
    const manifest = context.manifest ?? {};
    const discloseProcedure = (raw: unknown) => {
      let value = raw as Obj;
      try {
        if (typeof raw === 'string') value = JSON.parse(raw);
        const body = value?.payload;
        if (body?.kind !== 'procedure' || typeof body.content !== 'string') return;
        new ProcedureAuthority(this.store, this.artifacts).validateReference(
          input.task,
          input.scopeId,
          body.version,
        );
        const bytes = this.artifacts.read(body.version);
        const content = Buffer.from(body.content, 'utf8');
        if (
          !Number.isSafeInteger(body.offsetBytes) ||
          body.offsetBytes < 0 ||
          !bytes.subarray(body.offsetBytes, body.offsetBytes + content.length).equals(content)
        )
          throw new HoraeError(
            'PROCEDURE_DISCLOSURE',
            'Procedure content differs from its issued version',
          );
        add(body.version, 'procedure', body.version, body.content, body.offsetBytes);
      } catch (error) {
        if (value?.payload?.kind === 'procedure') throw error;
      }
    };
    const discloseObject = (raw: unknown) => {
      let value = raw as Obj;
      try {
        if (typeof raw === 'string') value = JSON.parse(raw);
        const body = value?.payload;
        if (value?.status !== 'OK' || body?.kind !== 'object-page') return;
        new ObjectAuthority(this.store, this.artifacts).get(
          input.task,
          input.scopeId,
          body.ref.id,
          body.ref.version,
        );
        const bytes = Buffer.from(body.data, 'base64'),
          original = this.artifacts.read(body.ref.version);
        if (
          body.encoding !== 'base64' ||
          bytes.toString('base64') !== body.data ||
          !Number.isSafeInteger(body.offsetBytes) ||
          body.offsetBytes < 0 ||
          bytes.length !== body.bytesRead ||
          !original.subarray(body.offsetBytes, body.offsetBytes + bytes.length).equals(bytes)
        )
          throw new HoraeError('OBJECT_DISCLOSURE', 'Object bytes differ from the issued version');
        sources.push({
          id: body.ref.id,
          kind: 'object',
          artifactHash: body.ref.version,
          contentHash: createHash('sha256').update(bytes).digest('hex'),
          offsetBytes: body.offsetBytes,
          lengthBytes: bytes.length,
          exposure: 'CONTENT',
        });
      } catch (error) {
        if (value?.payload?.kind === 'object-page') throw error;
      }
    };
    for (const [index, text] of (packet.userSupplements ?? []).entries()) {
      const ref = manifest.userSupplementSourceRefs?.[index];
      if (ref) add(ref.id, 'message', ref.artifactHash, text);
    }
    const messageRefs = new Map<string, Obj>(
      (manifest.sourceRefs ?? []).map((r: Obj) => [r.id, r]),
    );
    const toolRefs = new Map<string, Obj>(
      (manifest.toolSourceRefs ?? []).map((r: Obj) => [r.requestId, r]),
    );
    for (const message of packet.messages ?? []) {
      const ref = messageRefs.get(message.id);
      if (message.text !== undefined && ref)
        add(message.id, 'message', ref.artifactHash, message.text);
      else if (message.message !== undefined && message.artifactHash)
        add(message.id, 'message', message.artifactHash, message.message);
    }
    historyReferences(packet, add);
    for (const tool of packet.projectToolObservations ?? []) {
      const ref = toolRefs.get(tool.requestId);
      if (ref && tool.content !== undefined)
        add(tool.requestId, 'tool', ref.resultArtifactHash, tool.content);
      else if (ref && tool.result !== undefined)
        add(tool.requestId, 'tool', ref.resultArtifactHash, tool.result);
      if (tool.name?.startsWith('knowledge.') || ref?.knowledge)
        sources.push(...knowledgeDisclosures(tool.content ?? tool.result, this.artifacts));
      if (tool.name === 'procedures.read') discloseProcedure(tool.content ?? tool.result);
      if (tool.name === 'objects.read') discloseObject(tool.content ?? tool.result);
    }
    for (const tool of packet.toolResults ?? []) {
      add(tool.requestId ?? tool.artifactHash, 'tool', tool.artifactHash, tool.result);
      if (tool.knowledge) sources.push(...knowledgeDisclosures(tool.result, this.artifacts));
      discloseProcedure(tool.result);
      discloseObject(tool.result);
    }
    for (const page of packet.localHistory?.recalledTools ?? [])
      add(page.id, 'tool', page.artifactHash, page.content, page.offsetBytes);
    for (const page of packet.localHistory?.recalledMessages ?? [])
      add(page.id, 'message', page.artifactHash, page.content, page.offsetBytes);
    for (const page of packet.localHistory?.recalledStages ?? [])
      add(page.id, 'stage', page.artifactHash, page.content, page.offsetBytes);
    for (const page of [
      ...(packet.sourceRecallPages ?? []),
      ...(packet.localHistory?.sourceRecallPages ?? []),
    ])
      add(page.id, page.kind, page.artifactHash, page.content, page.offsetBytes);
    for (const ref of manifest.stageSourceRefs ?? []) {
      const page = (packet.recalledStages ?? packet.stageRecallPages ?? []).find(
        (p: Obj) => p.source?.id === ref.stageId,
      );
      if (page) add(ref.stageId, 'stage', ref.artifactHash, page.content, ref.offsetBytes);
    }
    for (const dependency of packet.dependencies ?? []) {
      const version = dependency.selectedObject?.artifactHash ?? dependency.candidate?.artifactHash;
      if (version && dependency.content !== null)
        add(dependency.id, 'candidate', version, dependency.content);
    }
    for (const artifact of packet.artifacts ?? [])
      add(artifact.hash, 'artifact', artifact.hash, artifact.content);
    for (const entry of packet.taskMemory?.entries ?? [])
      add(
        entry.id,
        'memory',
        entry.version,
        entry,
        0,
        entry.state === 'INVALIDATED' ? 'REFERENCE' : 'CONTENT',
      );
    for (const entry of packet.projectMemory?.entries ?? [])
      add(entry.id, 'project-memory', entry.version, entry);
    for (const entry of packet.projectMemory?.personal?.entries ?? [])
      add(entry.id, 'personal-memory', entry.version, entry);
    for (const proposal of packet.projectMemory?.proposals ?? [])
      add(proposal.proposalId, 'experience-proposal', proposal.proposalHash, proposal);
    for (const proposal of packet.projectMemory?.personal?.proposals ?? [])
      add(proposal.proposalId, 'personal-experience-proposal', proposal.proposalHash, proposal);
    for (const ref of packet.objects?.refs ?? [])
      add(ref.id, 'object', ref.version, ref, 0, 'REFERENCE');
    for (const ref of [...(packet.procedures?.cards ?? []), ...(packet.procedures?.receipts ?? [])])
      add(ref.version, 'procedure', ref.version, ref, 0, 'REFERENCE');
    for (const view of packet.evidenceViews ?? [])
      add(view.viewId, 'evidence-view', view.viewHash, view, 0, 'REFERENCE');
    for (const row of packet.loadedSources ?? []) {
      add(row.blockId, 'context-read', row.artifactHash, row.content, row.offsetBytes);
      if (row.document) sources[sources.length - 1]!.document = row.document;
      if (row.visual) sources[sources.length - 1]!.visual = row.visual;
    }
    for (const row of packet.documentReadings ?? [])
      add(row.id, 'document-report', row.artifactHash, row, 0, 'REFERENCE');
    for (const row of packet.managedContext?.blocks ?? []) {
      add(
        row.id,
        row.kind,
        row.artifactHash,
        row.content ?? row,
        row.offsetBytes ?? 0,
        row.representation === 'REFERENCE' ? 'REFERENCE' : 'CONTENT',
      );
      if (row.derivedFrom) sources[sources.length - 1]!.derivedFrom = row.derivedFrom;
      if (row.visual) sources[sources.length - 1]!.visual = row.visual;
      if (row.document) sources[sources.length - 1]!.document = row.document;
    }
    const ownSources = sources.slice();
    mergeRetainedSources(sources, input.retainedSources);
    const requiredIds = new Set([
      ...(packet.messages ?? []).filter((m: Obj) => m.role === 'user').map((m: Obj) => m.id),
      ...(packet.recalledMessageIds ?? []),
      ...(packet.recalledToolRequestIds ?? []),
    ]);
    const actual = canonicalJson(
        input.request.native?.body ??
          (input.request.images || input.request.embedding
            ? input.request
            : { prompt: input.request.prompt }),
      ),
      meter = estimateModelInput(input.request);
    const key = `${input.task.id}:${input.scopeId ?? 'root'}:${input.consumerKey ?? 'main'}`;
    const previous = this.store.getRecord<{ id: string }>('runtime-context-current', key);
    const instructions = match
      ? String(context.prompt).slice(0, match.index)
      : String(context.prompt);
    const state = canonicalJson(packet),
      id =
        'view-' + digest({ operationId: input.operationId, actualHash: hash(actual) }).slice(0, 48);
    const view: RuntimeContextView = {
      id,
      taskId: input.task.id,
      scopeId: input.scopeId,
      operationId: input.operationId,
      turnId: input.turnId,
      architecture: runtime.architecture,
      generation: runtime.generation,
      policyHash: new HarnessPolicyAuthority(this.store, this.artifacts).current(input.task.id)
        .hash,
      inputVersion: input.task.inputVersion,
      contractVersion: input.task.contractVersion,
      authorizationVersion: input.task.authorizationVersion,
      contextArtifactHash: input.contextArtifactHash,
      instructionsHash: this.artifacts.put(instructions).hash,
      workingStateHash: this.artifacts.put(state).hash,
      actualInputHash: this.artifacts.put(actual).hash,
      inputBytes: meter.inputBytes,
      inputTokens: meter.inputTokens,
      outputReserve: meter.outputReserve,
      inputCeiling: input.inputCeiling,
      budget: {
        modelContextTokens: input.inputCeiling,
        maxOutputTokens: meter.outputReserve,
        inputTokenAllowance: Math.max(0, input.inputCeiling - meter.outputReserve),
        finalEstimatedTokens: meter.inputTokens,
        estimateMethod: 'UTF8_BYTES_UPPER_BOUND',
        requiredBytes: manifest.contextBudget?.requiredBytes ?? null,
        optionalBytes: manifest.contextBudget?.optionalBytes ?? null,
        hardByteLimit: manifest.contextBudget?.hardByteLimit ?? manifest.maxBytes ?? null,
      },
      sources,
      ownSources,
      omittedIds: [
        ...(manifest.omittedMessageIds ?? []),
        ...(manifest.omittedToolRequestIds ?? []),
      ],
      requiredRefs: [
        this.artifacts.put(canonicalJson(packet.rootAuthority ?? {})).hash,
        ...sources
          .filter((source) => requiredIds.has(source.id))
          .map((source) => source.artifactHash),
      ],
      sessionId: input.sessionId ?? null,
      retainedNativeTurns: input.retainedNativeTurns ?? [],
      ...(input.toolResultPruning?.length ? { toolResultPruning: input.toolResultPruning } : {}),
      previousViewId: previous?.id ?? null,
    };
    const original = this.artifacts.put(canonicalJson(view));
    this.store.putRecord('runtime-context-view', input.operationId, {
      ...view,
      artifactHash: original.hash,
    });
    new MemoryFeedbackAuthority(this.store, this.artifacts).expose(view);
    const runId = this.store.getRecord<{ runId: string | null }>(
      'user-state',
      input.task.id,
    )?.runId;
    if (runId)
      this.store.putRecord('context-reading-consumer', input.operationId, {
        runId,
        consumer: input.consumerKey?.startsWith('context:')
          ? 'context-manager'
          : (input.consumerKey ?? 'main'),
      });
    this.store.putRecord('runtime-context-current', key, {
      id,
      operationId: input.operationId,
      artifactHash: original.hash,
    });
    if (input.scopeId && !input.consumerKey) {
      const scope = this.store.getRecord<Record<string, unknown>>('cluster-scope', input.scopeId);
      if (scope)
        this.store.putRecord('cluster-scope', input.scopeId, { ...scope, contextViewId: id });
    }
    if (!input.scopeId && (!input.consumerKey || input.consumerKey === 'root')) {
      const kind = runtime.architecture === 'SINGLE' ? 'single-runtime' : 'ultra-runtime',
        controller = this.store.getRecord<Record<string, unknown>>(kind, input.task.id);
      if (controller)
        this.store.putRecord(kind, input.task.id, { ...controller, contextViewId: id });
    }
    return view;
  }
}

/** Task-local and worker-local memory is sourced public work, never a second authority store. */
export class TaskMemoryAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  readable(task: Task, scopeId: string | null, id: string, version: string) {
    if (evaluationMemoryDisabled(this.store, task.id, scopeId, id)) return false;
    const entry = this.store.getRecord<TaskMemoryEntry>('task-memory', id);
    return (
      !!entry &&
      entry.taskId === task.id &&
      entry.scopeId === scopeId &&
      entry.authorizationVersion === task.authorizationVersion &&
      entry.contractVersion === task.contractVersion &&
      (treatmentReplacement(this.store, this.artifacts, task.id, scopeId, id, entry.version)
        ?.version ?? entry.version) === version &&
      entry.state === 'ACTIVE' &&
      !foreignSourceAccessChanged(this.store, entry) &&
      !memorySourceChange(this.store, this.artifacts, [entry.version])
    );
  }
  view(task: Task, scopeId: string | null, query?: MemorySelectionQuery) {
    const receipts = this.store
      .recordsForTask<{
        taskId: string;
        scopeId: string | null;
        operationId: string;
        sequence: number;
        authorizationVersion: number;
        contractVersion: number;
      }>('task-memory-receipt', task.id)
      .filter(
        (r) =>
          r.scopeId === scopeId &&
          r.authorizationVersion === task.authorizationVersion &&
          r.contractVersion === task.contractVersion,
      )
      .sort((a, b) => a.sequence - b.sequence);
    const sequence = new Map(receipts.map((r) => [r.operationId, r.sequence]));
    const all = this.store
      .recordsForTask<TaskMemoryEntry>('task-memory', task.id)
      .filter(
        (e) =>
          e.scopeId === scopeId &&
          e.authorizationVersion === task.authorizationVersion &&
          e.contractVersion === task.contractVersion,
      )
      .sort(
        (a, b) =>
          (sequence.get(a.operationId) ?? 0) - (sequence.get(b.operationId) ?? 0) ||
          a.id.localeCompare(b.id),
      );
    const policy = new HarnessPolicyAuthority(this.store, this.artifacts).current(task.id).manifest;
    if (policy.memory.selector === 'SOURCE_MATCH') {
      const goal = this.store.getRecord<{ goal: string }>('user-root', task.id)?.goal ?? '';
      const terms = [...new Set(goal.toLocaleLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])].slice(
        0,
        32,
      );
      const score = (e: TaskMemoryEntry) =>
        terms.filter((t) => e.content.toLocaleLowerCase().includes(t)).length;
      all.sort(
        (a, b) =>
          score(a) - score(b) ||
          (sequence.get(a.operationId) ?? 0) - (sequence.get(b.operationId) ?? 0),
      );
    }
    if (query)
      all.sort(
        (a, b) =>
          memoryUtility(a, query).score - memoryUtility(b, query).score ||
          (sequence.get(a.operationId) ?? 0) - (sequence.get(b.operationId) ?? 0),
      );
    const current = all.filter(
      (e) =>
        !evaluationMemoryDisabled(this.store, task.id, scopeId, e.id) &&
        !foreignSourceAccessChanged(this.store, e) &&
        (e.state === 'INVALIDATED' ||
          !memorySourceChange(this.store, this.artifacts, [e.version])) &&
        (query?.includeArchived || memoryRetrievalState(this.store, e) !== 'ARCHIVED'),
    );
    const eligible = query
      ? current.filter(
          (e) =>
            e.state === 'INVALIDATED' || memoryUtility(e, query).status !== 'CONDITION_MISMATCH',
        )
      : current;
    const entries = (
      policy.memory.taskEntries ? eligible.slice(-policy.memory.taskEntries) : []
    ).map((entry) => ({
      ...(treatmentReplacement(
        this.store,
        this.artifacts,
        task.id,
        scopeId,
        entry.id,
        entry.version,
      ) ?? {}),
      ...(entry.state === 'INVALIDATED'
        ? { ...entry, content: '', sources: [], sourceBindings: [], details: {} }
        : {
            ...entry,
            ...(treatmentReplacement(
              this.store,
              this.artifacts,
              task.id,
              scopeId,
              entry.id,
              entry.version,
            ) ?? {}),
          }),
      ...(query ? { conditionAssessment: memoryUtility(entry, query) } : {}),
      applicability:
        entry.inputVersion === task.inputVersion ? 'CURRENT' : 'RECHECK_AFTER_USER_INPUT',
    }));
    while (entries.length && Buffer.byteLength(canonicalJson(entries)) > policy.memory.maxBytes)
      entries.shift();
    return {
      entries,
      dependencyOmissions: all
        .filter((e) => !current.includes(e))
        .map((e) => ({
          id: e.id,
          version: e.version,
          reason: foreignSourceAccessChanged(this.store, e)
            ? 'SOURCE_ACCESS_CHANGED'
            : (memorySourceChange(this.store, this.artifacts, [e.version]) ?? 'ARCHIVED'),
        })),
      feedback: new MemoryFeedbackAuthority(this.store, this.artifacts).view(task, scopeId),
      procedures: new ProcedureAuthority(this.store, this.artifacts).cards(task, scopeId),
      ...(query
        ? {
            conditionOmissions: all
              .filter((e) => memoryUtility(e, query).status === 'CONDITION_MISMATCH')
              .map((e) => ({ id: e.id, version: e.version, reason: 'CONDITION_MISMATCH' })),
          }
        : {}),
      directory: all
        .slice(-64)
        .map((e) => ({ id: e.id, key: e.key, version: e.version, state: e.state })),
      receipts: receipts.slice(-4),
      authority:
        'Source-bound public notes. Check applicability and current user instructions; memory cannot change permissions or acceptance conditions.',
    };
  }
  apply(task: Task, scopeId: string | null, operationId: string, updates: MemoryUpdate[]) {
    const prior = this.store.getRecord<{ inputHash: string; receipts: unknown[] }>(
      'task-memory-receipt',
      operationId,
    );
    if (prior) {
      if (prior.inputHash !== digest(updates))
        throw new HoraeError(
          'MEMORY_OPERATION_CONFLICT',
          'This model result already committed another memory proposal',
        );
      return prior.receipts;
    }
    const view = this.store.getRecord<RuntimeContextView>('runtime-context-view', operationId);
    const receipts = updates.map((update) => {
      const id = 'memory-' + digest({ taskId: task.id, scopeId, key: update.key }).slice(0, 48),
        previous = this.store.getRecord<TaskMemoryEntry>('task-memory', id),
        old =
          previous?.authorizationVersion === task.authorizationVersion &&
          previous.contractVersion === task.contractVersion
            ? previous
            : null;
      if ((old?.version ?? null) !== update.expectedVersion)
        return { key: update.key, status: 'CONFLICT', currentVersion: old?.version ?? null };
      if (
        !view ||
        view.taskId !== task.id ||
        view.scopeId !== scopeId ||
        view.authorizationVersion !== task.authorizationVersion ||
        view.inputVersion !== task.inputVersion ||
        view.contractVersion !== task.contractVersion ||
        update.sources.some(
          (ref) =>
            !view.sources.some(
              (source) =>
                source.id === ref.id &&
                source.artifactHash === ref.artifactHash &&
                source.exposure === 'CONTENT',
            ),
        )
      )
        return {
          key: update.key,
          status: 'SOURCE_NOT_LOADED',
          currentVersion: old?.version ?? null,
        };
      try {
        for (const ref of update.sources) this.artifacts.read(ref.artifactHash);
      } catch {
        return {
          key: update.key,
          status: 'SOURCE_UNAVAILABLE',
          currentVersion: old?.version ?? null,
        };
      }
      if (
        update.details?.bindings?.some((binding) =>
          binding.sourceHashes.some(
            (h) =>
              !view!.sources.some(
                (s) =>
                  s.exposure === 'CONTENT' &&
                  (s.artifactHash === h || s.derivedFrom?.some((r) => r.artifactHash === h)),
              ),
          ),
        )
      )
        return {
          key: update.key,
          status: 'SOURCE_NOT_LOADED',
          currentVersion: old?.version ?? null,
        };
      if (
        update.details?.preference &&
        (!view!.sources.some(
          (s) =>
            s.exposure === 'CONTENT' &&
            s.kind === 'message' &&
            s.artifactHash === update.details!.preference!.statedBySourceHash,
        ) ||
          !this.store
            .listRecords<{ taskId: string; role: string; artifactHash: string }>('user-message')
            .some(
              (m) =>
                m.taskId === task.id &&
                m.role === 'user' &&
                m.artifactHash === update.details!.preference!.statedBySourceHash,
            ))
      )
        return {
          key: update.key,
          status: 'SOURCE_NOT_LOADED',
          currentVersion: old?.version ?? null,
        };
      if (update.details?.procedureHash) {
        try {
          new ProcedureAuthority(this.store, this.artifacts).validateReference(
            task,
            scopeId,
            update.details.procedureHash,
          );
        } catch {
          return {
            key: update.key,
            status: 'PROCEDURE_REFERENCE_DENIED',
            currentVersion: old?.version ?? null,
          };
        }
      }
      if (
        update.details?.relations?.some(
          (r) =>
            !view.sources.some(
              (s) =>
                s.exposure === 'CONTENT' &&
                s.artifactHash === r.version &&
                (s.memoryIdentity?.id === r.memoryId ||
                  memoryIdentity(s.kind, s.id, s.artifactHash)?.id === r.memoryId),
            ),
        )
      )
        return {
          key: update.key,
          status: 'SOURCE_NOT_LOADED',
          currentVersion: old?.version ?? null,
        };
      const sources = [
        ...(update.clearFields?.includes('sources') ? [] : (old?.sources ?? [])),
        ...update.sources,
      ].filter(
        (s, i, all) =>
          all.findIndex((r) => r.id === s.id && r.artifactHash === s.artifactHash) === i,
      );
      const sourceBindings = [
        ...(update.clearFields?.includes('sources') ? [] : (old?.sourceBindings ?? [])),
        ...view!.sources
          .filter(
            (s) =>
              s.exposure === 'CONTENT' &&
              update.sources.some((r) => r.id === s.id && r.artifactHash === s.artifactHash),
          )
          .map((s) => ({
            ...s,
            ...(view!.id ? { readViewId: view!.id } : {}),
            readOperationId: operationId,
          })),
      ].filter((s, i, all) => all.findIndex((r) => canonicalJson(r) === canonicalJson(s)) === i);
      if (
        old &&
        update.retrievalState &&
        update.disposition === 'REMEMBER' &&
        !update.clearFields?.length &&
        update.content === old.content &&
        (!update.kind || update.kind === old.kind) &&
        (!update.conditions ||
          canonicalJson(update.conditions) === canonicalJson(old.conditions ?? [])) &&
        (!update.details ||
          canonicalJson({ ...old.details, ...update.details }) ===
            canonicalJson(old.details ?? {})) &&
        (!update.recheckWhen ||
          canonicalJson(update.recheckWhen) === canonicalJson(old.recheckWhen ?? []))
      ) {
        this.store.putRecord('memory-retrieval-state', id, {
          state: update.retrievalState,
          version: old.version,
        });
        return { key: update.key, status: 'RETRIEVAL_UPDATED', currentVersion: old.version };
      }
      const body = {
        schemaVersion: 2 as const,
        recordedAt: new Date().toISOString(),
        id,
        taskId: task.id,
        scopeId,
        key: update.key,
        content: update.content,
        kind: update.kind ?? old?.kind ?? 'HYPOTHESIS',
        ...(!update.clearFields?.includes('conditions') && (update.conditions ?? old?.conditions)
          ? { conditions: update.conditions ?? old!.conditions! }
          : {}),
        ...(!update.clearFields?.includes('recheckWhen') && (update.recheckWhen ?? old?.recheckWhen)
          ? { recheckWhen: update.recheckWhen ?? old!.recheckWhen! }
          : {}),
        ...(!update.clearFields?.includes('details') && (update.details ?? old?.details)
          ? { details: { ...old?.details, ...update.details } }
          : {}),
        retrievalState: update.retrievalState ?? old?.retrievalState ?? 'DEFAULT',
        ...(() => {
          const execution = this.store.getRecord<{ contextJobId?: string }>(
            'model-execution',
            operationId,
          );
          return execution?.contextJobId
            ? {
                producer: {
                  operationId,
                  contextJobId: execution.contextJobId,
                  consumer: scopeId ?? 'root',
                },
              }
            : {};
        })(),
        sources,
        sourceBindings,
        dependencies: captureMemoryDependencies(this.store, this.artifacts, task, sourceBindings),
        operationId,
        inputVersion: task.inputVersion,
        contractVersion: task.contractVersion,
        authorizationVersion: task.authorizationVersion,
        state: update.disposition === 'INVALIDATE' ? ('INVALIDATED' as const) : ('ACTIVE' as const),
        previousVersion: previous?.version ?? null,
      };
      const version = this.artifacts.put(canonicalJson(body)).hash;
      const entry: TaskMemoryEntry = { ...body, version };
      this.store.putRecord('task-memory', id, entry);
      this.store.putRecord('task-memory-version', version, entry);
      new ObjectAuthority(this.store, this.artifacts).index(
        task,
        scopeId,
        id,
        version,
        'dataset',
        'memory-' + update.key.replace(/[^A-Za-z0-9_-]/g, '_') + '.json',
      );
      return { key: update.key, status: 'COMMITTED', currentVersion: version };
    });
    const sequence = this.store.appendEvent({
      taskId: task.id,
      type: 'TaskMemoryProposed',
      payload: { scopeId, operationId, receipts },
    });
    this.store.putRecord('task-memory-receipt', operationId, {
      taskId: task.id,
      scopeId,
      operationId,
      inputHash: digest(updates),
      sequence,
      receipts,
      authorizationVersion: task.authorizationVersion,
      contractVersion: task.contractVersion,
    });
    return receipts;
  }
}
