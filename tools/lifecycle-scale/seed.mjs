import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { Store, ArtifactStore } from '../../dist/packages/storage/src/index.js';
import { Engine } from '../../dist/packages/kernel/src/engine.js';
import { RuntimeAuthority } from '../../dist/packages/kernel/src/runtime-state.js';
import { ModelResourceAuthority } from '../../dist/packages/kernel/src/model-resources.js';
import {
  canonicalJson,
  OperationSchema,
  TaskSchema,
} from '../../dist/packages/contracts/src/index.js';
import { estimateReservation } from '../../dist/packages/providers/src/billing.js';

export const ACTIVE_TASK = 'scale-active';
const stamp = (index) => new Date(Date.UTC(2026, 10, 12) + index * 1000).toISOString();
const digest = (value) => createHash('sha256').update(canonicalJson(value)).digest('hex');
function modelInput() {
  const rate = { numerator: 0, denominator: 1 };
  return {
    mode: 'general',
    goal: 'Deterministic read-growth fixture; no provider is called.',
    connectionId: 'scale-connection',
    connectionRevision: 1,
    budgetMicroUsd: 1000000000,
    maxOutputTokens: 100,
    priceProfile: {
      id: 'scale-price',
      revision: 1,
      provider: 'openai',
      model: 'offline-scale-model',
      usageProfile: 'openai-responses-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'text-single-standard-no-tools-v1',
      rates: {
        input: rate,
        cachedInput: rate,
        output: rate,
        cacheWriteShort: rate,
        cacheWriteLong: rate,
      },
      fixedRequestMicroUsd: 1,
      inputTokenCeiling: 100000,
      outputTokenCeiling: 100,
      provenance: {
        kind: 'user-configured',
        reference: 'Synthetic L5 seed; no paid model execution',
      },
    },
  };
}
function template(store, artifacts, owner) {
  const engine = new Engine(store, artifacts, owner);
  store.putRecord('connection', 'scale-connection', {
    id: 'scale-connection',
    revision: 1,
    label: 'Offline scale fixture',
    provider: 'openai',
    model: 'offline-scale-model',
    credentialRef: '00000000-0000-4000-8000-000000000001',
    verification: 'UNTESTED',
    deleted: false,
  });
  engine.userCreate(ACTIVE_TASK, modelInput());
  new RuntimeAuthority(store, artifacts).create(ACTIVE_TASK, 'SINGLE');
  const task = store.getRecord('task', ACTIVE_TASK);
  store.putRecord('task', ACTIVE_TASK, { ...task, createdAt: stamp(0), updatedAt: stamp(0) });
  engine.userStart({
    taskId: ACTIVE_TASK,
    expectedRevision: engine.view(ACTIVE_TASK).task.revision,
    maxSteps: 1,
  });
  const issued = engine.userNextTurn({
    id: 'scale-template-next',
    taskId: ACTIVE_TASK,
    ownerEpoch: engine.view(ACTIVE_TASK).task.ownerEpoch,
    runId: engine.userGet({ taskId: ACTIVE_TASK }).run.id,
  });
  const execution = issued.execution,
    operationId = execution.operationId;
  engine.modelRelease({
    id: 'scale-template-release',
    taskId: ACTIVE_TASK,
    ownerEpoch: engine.view(ACTIVE_TASK).task.ownerEpoch,
    operationId,
  });
  const candidate = artifacts.put(
    canonicalJson({
      version: 1,
      kind: 'candidate',
      message: 'Fixed source text. ' + 'scale-read-payload '.repeat(24),
      frontier: { summary: 'Synthetic completed history.', nextSteps: [], unresolved: [] },
    }),
  );
  const stream = artifacts.put('Offline scale template stream');
  engine.modelResult(
    {
      id: 'scale-template-result',
      taskId: ACTIVE_TASK,
      ownerEpoch: engine.view(ACTIVE_TASK).task.ownerEpoch,
      operationId,
      streamArtifactHash: stream.hash,
      candidateArtifactHash: candidate.hash,
    },
    {
      reason: 'complete',
      terminal: true,
      hasErrors: false,
      candidateArtifactHash: candidate.hash,
      responseArtifactHash: candidate.hash,
      streamArtifactHash: stream.hash,
      billing: {
        status: 'KNOWN',
        costMicroUsd: 1,
        source: 'reported-usage-price-estimate',
        profileHash: estimateReservation(execution.priceProfile).profileHash,
        unit: 'microUSD',
        tokens: {
          input: '1',
          output: '1',
          cachedInput: '0',
          cacheWriteShort: '0',
          cacheWriteLong: '0',
        },
      },
    },
  );
  return {
    task: store.getRecord('task', ACTIVE_TASK),
    root: store.getRecord('user-root', ACTIVE_TASK),
    state: store.getRecord('user-state', ACTIVE_TASK),
    run: store.getRecord('user-run', issued.run.id),
    turn: store.getRecord('user-turn', issued.turn.id),
    execution: store.getRecord('model-execution', operationId),
    result: store.getRecord('model-result', operationId),
    operation: store.getRecord('operation', operationId),
    message: store.recordsForTask('user-message', ACTIVE_TASK).at(-1),
    candidate: store.recordsForTask('candidate-version', ACTIVE_TASK).at(-1),
  };
}
function seedTask(store, base, taskId, messages, turns, index) {
  const active = taskId === ACTIVE_TASK,
    time = stamp(index);
  const task = TaskSchema.parse({
    ...base.task,
    id: taskId,
    title: active ? 'Scale active task' : `Scale archive ${index}`,
    spent: turns,
    createdAt: time,
    updatedAt: time,
  });
  store.putRecord('task', taskId, task);
  store.putRecord('user-root', taskId, { ...base.root, taskId });
  const ids = (kind, n) => (active && n === 0 ? base[kind].id : `${taskId}-${kind}-${n}`);
  for (let n = 0; n < turns; n++) {
    const operationId = active && n === 0 ? base.operation.id : `${taskId}-operation-${n}`;
    const turnId = ids('turn', n),
      runId = ids('run', n);
    store.putRecord(
      'operation',
      operationId,
      OperationSchema.parse({
        ...base.operation,
        id: operationId,
        taskId,
        attemptId: `${taskId}-attempt-${n}`,
      }),
    );
    store.putRecord('model-execution', operationId, {
      ...base.execution,
      operationId,
      taskId,
      turnId,
      turnKey: `${taskId}:turn:${n}`,
    });
    store.putRecord('model-result', operationId, { ...base.result, operationId, taskId });
    store.putRecord('user-turn', turnId, {
      ...base.turn,
      id: turnId,
      taskId,
      runId,
      ordinal: n + 1,
      turnKey: `${taskId}:turn:${n}`,
      operationId,
      startedAt: stamp(n),
      settledAt: stamp(n + 1),
    });
    store.putRecord('user-run', runId, {
      ...base.run,
      id: runId,
      taskId,
      previousRunId: n ? ids('run', n - 1) : null,
    });
    store.appendEvent({
      taskId,
      type: 'UserProposalRecorded',
      payload: {
        revision: task.revision,
        inputVersion: task.inputVersion,
        contractVersion: task.contractVersion,
        ownerEpoch: task.ownerEpoch,
        authorizationVersion: task.authorizationVersion,
        detail: {
          turnId,
          operationId,
          messageId: ids('message', n),
          kind: 'candidate',
          parseLevel: 'strict',
          runState: 'STOPPED',
        },
      },
    });
  }
  for (let n = 0; n < messages; n++) {
    const opIndex = Math.min(n, turns - 1),
      operationId = active && opIndex === 0 ? base.operation.id : `${taskId}-operation-${opIndex}`;
    store.putRecord('user-message', ids('message', n), {
      ...base.message,
      id: ids('message', n),
      taskId,
      sequence: n * 2 + 1,
      operationId,
      turnId: ids('turn', opIndex),
    });
  }
  const lastTurn = turns - 1,
    lastOperation = active && !lastTurn ? base.operation.id : `${taskId}-operation-${lastTurn}`;
  store.putRecord('candidate-version', active ? base.candidate.id : `${taskId}-candidate`, {
    ...base.candidate,
    id: active ? base.candidate.id : `${taskId}-candidate`,
    taskId,
    turnId: ids('turn', lastTurn),
    operationId: lastOperation,
    createdSequence: index + 1,
  });
  store.putRecord('user-state', taskId, {
    ...base.state,
    taskId,
    runId: ids('run', lastTurn),
    nextMessageSequence: messages * 2 + 1,
    nextTurnOrdinal: turns + 1,
    candidate: null,
  });
  store.putRecord('navigation-conversation', taskId, {
    taskId,
    revision: 1,
    title: task.title,
    pinned: active,
    archived: !active,
    projectId: null,
    presetId: null,
    presetRevision: null,
    createdAt: time,
    updatedAt: time,
  });
}
function resources(store, size) {
  const api = {
    version: 2,
    revision: 1,
    label: 'Scale resource',
    provider: 'openai',
    endpoint: 'https://offline.invalid',
    credentialRef: null,
    credentialGeneration: 1,
    quotaGroupId: 'scale',
    quota: { concurrency: 2 },
    enabled: true,
  };
  const model = {
    version: 2,
    revision: 1,
    label: 'Scale model',
    apiConnectionId: 'active-api-0',
    model: 'offline-scale-model',
    maxOutputTokens: 100,
    capabilities: { contextTokens: 100000, structuredText: true },
    enabled: true,
    verification: 'UNTESTED',
  };
  for (let n = 0; n < size + 4; n++) {
    const deleted = n >= 4,
      suffix = deleted ? `deleted-${n - 4}` : `active-${n}`;
    store.putRecord('resource-api', `${suffix}-api`, { ...api, id: `${suffix}-api`, deleted });
    store.putRecord('resource-model', `${suffix}-model`, {
      ...model,
      id: `${suffix}-model`,
      apiConnectionId: `${suffix}-api`,
      deleted,
    });
  }
}
/** Trusted synthetic cardinality seed, not a claim that thousands of paid executions took place. */
export function seedScale(directory, axis, size) {
  const store = new Store(directory),
    artifacts = new ArtifactStore(directory);
  const owner = {
    id: 'scale-seed-owner',
    epoch: store.claimOwner('scale-seed-owner', Date.now(), 60000),
  };
  try {
    const base = template(store, artifacts, owner),
      activeMessages = axis === 'local-history' ? size : 40,
      activeTurns = axis === 'local-history' ? size : 20,
      archives = axis === 'archive-growth' ? size : 100;
    new ModelResourceAuthority(store, artifacts).ensureConversationDefaults();
    store.transaction(() => {
      seedTask(store, base, ACTIVE_TASK, activeMessages, activeTurns, 0);
      for (let index = 1; index <= archives; index++)
        seedTask(store, base, `scale-archive-${String(index).padStart(6, '0')}`, 1, 1, index);
      resources(store, axis === 'archive-growth' ? size : 100);
    });
    store.releaseOwner(owner.id, owner.epoch);
    const counts = store.db
      .prepare('SELECT kind,COUNT(*) AS total FROM records GROUP BY kind ORDER BY kind')
      .all();
    const activeApiCount = store.db
      .prepare(
        "SELECT COUNT(*) AS count FROM records WHERE kind='resource-api' AND json_extract(json,'$.deleted')=0",
      )
      .get().count;
    const activeModelCount = store.db
      .prepare(
        "SELECT COUNT(*) AS count FROM records WHERE kind='resource-model' AND json_extract(json,'$.deleted')=0",
      )
      .get().count;
    return {
      axis,
      size,
      activeMessages,
      activeTurns,
      archivedTasks: archives,
      activeApiCount,
      activeModelCount,
      tombstonesPerResourceKind: axis === 'archive-growth' ? size : 100,
      counts,
      seedDigest: digest({
        axis,
        size,
        activeMessages,
        activeTurns,
        archives,
        payload: 'fixed-shared-CAS-v1',
      }),
      sqlite: store.sqliteVersion,
      databaseBytes: statSync(join(directory, 'horae.db')).size,
      artifactPolicy:
        'Fixed shared immutable payloads; synthetic record shapes copied from one actual offline authority turn. This measures read cardinality, not model, unique-artifact, cold disk or execution provenance costs.',
    };
  } finally {
    artifacts.close();
    store.close();
  }
}
