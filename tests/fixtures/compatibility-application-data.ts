import { randomUUID } from 'node:crypto';
import { canonicalJson } from '../../packages/contracts/src/index.js';
import type { UserNextTurnResult, WorkProposal } from '../../packages/contracts/src/user-task.js';
import { estimateReservation } from '../../packages/providers/src/billing.js';
import type {
  CompatibilityApplication,
  CompatibilityEngine,
  CompatibilityStore,
  CompatibilityArtifacts,
} from './compatibility-application.js';

export function compatibilityAuthority(store: Pick<CompatibilityStore, 'db'>) {
  return {
    records: store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    receipts: store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
    events: store.db.prepare('SELECT * FROM events ORDER BY seq').all(),
  };
}
export function issueCompatibilityTurn(
  engine: CompatibilityEngine,
  taskId: string,
): UserNextTurnResult {
  const task = engine.userGet({ taskId })!;
  return engine.userNextTurn({
    id: randomUUID(),
    taskId,
    ownerEpoch: task.view.task.ownerEpoch,
    runId: task.run!.id,
  });
}
export function settleCompatibilityTurn(
  engine: CompatibilityEngine,
  artifacts: CompatibilityArtifacts,
  issued: UserNextTurnResult,
  text: string,
) {
  const execution = issued.execution!;
  if (!execution) throw new Error('COMPATIBILITY_MODEL_TURN_NOT_ISSUED');
  const proposal: WorkProposal = {
    version: 1,
    kind: 'candidate',
    message: text,
    frontier: {
      summary: 'Deterministic application compatibility result',
      nextSteps: [],
      unresolved: [],
    },
  };
  const candidate = artifacts.put(canonicalJson(proposal)),
    stream = artifacts.put(`Offline model stream: ${text}`);
  engine.modelResult(
    {
      id: randomUUID(),
      taskId: execution.taskId,
      ownerEpoch: engine.view(execution.taskId).task.ownerEpoch,
      operationId: execution.operationId,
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
        costMicroUsd: 10,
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
        exceedsDeclaredTokenCeiling: false,
      },
    },
  );
  issueCompatibilityTurn(engine, execution.taskId);
  return { candidate: candidate.hash, stream: stream.hash };
}

/** Only configuration is seeded directly. Task/run/model/message/receipt/event data is produced by the frozen Engine. */
export function createCompatibilityApplicationData(
  application: CompatibilityApplication,
  dataDir: string,
) {
  const store = new application.Store(dataDir),
    artifacts = new application.ArtifactStore(dataDir),
    id = randomUUID(),
    owner = { id, epoch: store.claimOwner(id, Date.now(), 60_000) },
    engine = new application.Engine(store, artifacts, owner);
  store.putRecord('connection', 'compat-model', {
    id: 'compat-model',
    revision: 1,
    label: 'Offline compatibility application',
    provider: 'openai',
    model: 'compat-offline',
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const zero = { numerator: 0, denominator: 1 };
  const input = {
    mode: 'general',
    connectionId: 'compat-model',
    connectionRevision: 1,
    budgetMicroUsd: 2000,
    maxOutputTokens: 100,
    priceProfile: {
      id: 'compat-price',
      revision: 1,
      provider: 'openai',
      model: 'compat-offline',
      usageProfile: 'openai-responses-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'text-single-standard-no-tools-v1',
      rates: {
        input: zero,
        cachedInput: zero,
        output: zero,
        cacheWriteShort: zero,
        cacheWriteLong: zero,
      },
      fixedRequestMicroUsd: 10,
      inputTokenCeiling: 100000,
      outputTokenCeiling: 100,
      provenance: {
        kind: 'user-configured',
        reference: 'Offline fixed-price application fixture; no network or paid model.',
      },
    },
  };
  const create = (title: string) => {
    const taskId = randomUUID();
    engine.userCreate(taskId, { ...input, title, goal: title });
    engine.userAppend({
      taskId,
      expectedRevision: engine.view(taskId).task.revision,
      message: `Original application input for ${title}`,
    });
    engine.userStart({ taskId, expectedRevision: engine.view(taskId).task.revision, maxSteps: 1 });
    const issued = issueCompatibilityTurn(engine, taskId);
    if (!issued.execution) throw new Error('FROZEN_APPLICATION_DID_NOT_PREPARE_MODEL');
    const release = {
      id: randomUUID(),
      taskId,
      ownerEpoch: engine.view(taskId).task.ownerEpoch,
      operationId: issued.execution.operationId,
    };
    if (!engine.modelRelease(release).released)
      throw new Error('FROZEN_APPLICATION_DID_NOT_RELEASE_MODEL');
    return { taskId, issued, release };
  };
  const completed = create('Historical completed application task'),
    proof = settleCompatibilityTurn(
      engine,
      artifacts,
      completed.issued,
      'Historical completed model result.',
    ),
    pending = create('Historical released unresolved application task');
  return {
    store,
    artifacts,
    engine,
    owner,
    completed,
    pending,
    proof,
    releaseOwner: () => store.releaseOwner(owner.id, owner.epoch),
    close: () => {
      artifacts.close?.();
      store.close();
    },
  };
}
