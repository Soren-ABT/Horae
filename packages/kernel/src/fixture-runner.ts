import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, type Mode } from '../../contracts/src/index.js';
import { taskPacks, mockProposal } from '../../verification/src/index.js';
import { KernelClient, command, type TaskView } from './index.js';

export type BarrierPhase = 'after-admission' | 'after-effect';
export interface RunOptions {
  barrier?: (phase: BarrierPhase, operationId: string) => Promise<void>;
}

export async function createFixtureTask(
  client: KernelClient,
  mode: Mode,
  taskId = randomUUID(),
  budgetLimit = 20,
): Promise<TaskView> {
  const pack = taskPacks[mode];
  return client.command(
    command('task.create', {
      taskId,
      title: pack.title,
      mode,
      budgetLimit,
      criteria: pack.criteria,
      allowedCapabilities: ['fixture.produce'],
      modelBinding: { provider: 'mock', model: 'fixture-v1', revision: 1 },
    }),
  );
}

interface FixtureEffect {
  operationId: string;
  artifactHash: string;
  actualCost: number;
}

function serviceIdentity(dataDir: string, create: boolean): string {
  const directory = join(dataDir, 'fixture-effects');
  const marker = join(directory, '.service-id');
  if (!existsSync(marker) && create) {
    mkdirSync(directory, { recursive: true });
    const fd = openSync(marker, 'wx');
    try {
      writeFileSync(fd, randomUUID());
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  if (!existsSync(marker))
    throw new Error('ENVIRONMENT_UNAVAILABLE: original fixture service is missing');
  const identity = readFileSync(marker, 'utf8');
  if (!/^[a-f0-9-]{36}$/.test(identity))
    throw new Error('ENVIRONMENT_UNAVAILABLE: corrupt fixture service identity');
  return identity;
}

function verifyService(dataDir: string, expected: unknown): void {
  if (typeof expected !== 'string' || serviceIdentity(dataDir, false) !== expected) {
    throw new Error(
      'ENVIRONMENT_UNAVAILABLE: reconciliation requires the original fixture service',
    );
  }
}

/** A bounded, local fixture service with authoritative operation lookup. No shell/model APIs. */
function effectPath(dataDir: string, operationId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]*$/.test(operationId) || operationId.includes(':'))
    throw new Error('Invalid fixture operation identity');
  const dir = join(dataDir, 'fixture-effects');
  mkdirSync(dir, { recursive: true });
  return join(dir, `${operationId}.json`);
}

function queryEffect(dataDir: string, operationId: string): FixtureEffect | undefined {
  const path = effectPath(dataDir, operationId);
  if (!existsSync(path)) return undefined;
  const effect = JSON.parse(readFileSync(path, 'utf8')) as FixtureEffect;
  if (
    effect.operationId !== operationId ||
    !/^[a-f0-9]{64}$/.test(effect.artifactHash) ||
    effect.actualCost !== 1
  )
    throw new Error('Corrupt fixture service receipt');
  return effect;
}

function commitEffect(dataDir: string, effect: FixtureEffect): void {
  const path = effectPath(dataDir, effect.operationId);
  const fd = openSync(path, 'wx');
  try {
    writeFileSync(fd, canonicalJson(effect));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Reconcile only previously released work. Does not claim, resume, admit or change cancellation. */
export async function reconcileFixture(
  client: KernelClient,
  dataDir: string,
  taskId: string,
): Promise<TaskView> {
  let view = await client.view(taskId);
  for (const pending of view.operations.filter((op) => op.status === 'UNKNOWN')) {
    if (pending.replayPolicy !== 'QUERYABLE') continue;
    verifyService(dataDir, pending.arguments.fixtureServiceId);
    const effect = queryEffect(dataDir, pending.id);
    view = await client.command(
      command('operation.settle', {
        taskId,
        ownerEpoch: view.task.ownerEpoch,
        operationId: pending.id,
        outcome: effect ? 'SUCCEEDED' : 'FAILED',
        actualCost: effect?.actualCost ?? 0,
        ...(effect ? { artifactHash: effect.artifactHash } : {}),
      }),
    );
  }
  return view;
}

export async function runFixture(
  client: KernelClient,
  dataDir: string,
  taskId: string,
  options: RunOptions = {},
): Promise<TaskView> {
  let view = await client.view(taskId);
  if (view.task.status === 'ACCEPTED' || view.task.status === 'CANCELLED') return view;
  // Claim resumes a durable frontier; dispatched work becomes reconciliation-only.
  view = await client.command(command('task.claim', { taskId }));
  view = await reconcileFixture(client, dataDir, taskId);
  if (view.operations.some((operation) => operation.status === 'UNKNOWN')) return view;
  let operation = view.operations.find(
    (op) =>
      op.status === 'ADMITTED' &&
      op.inputVersion === view.task.inputVersion &&
      op.contractVersion === view.task.contractVersion,
  );
  let artifactHash = view.operations.findLast(
    (op) =>
      op.status === 'SUCCEEDED' &&
      op.artifactHash &&
      op.inputVersion === view.task.inputVersion &&
      op.contractVersion === view.task.contractVersion,
  )?.artifactHash;
  if (!artifactHash) {
    if (!operation) {
      const operationId = randomUUID();
      view = await client.command(
        command('operation.admit', {
          taskId,
          ownerEpoch: view.task.ownerEpoch,
          expectedRevision: view.task.revision,
          operationId,
          capability: 'fixture.produce',
          resourceKey: `fixture:${taskId}`,
          reserve: 2,
          arguments: { mode: view.task.mode, fixtureServiceId: serviceIdentity(dataDir, true) },
          replayPolicy: 'QUERYABLE',
        }),
      );
      operation = view.operations.find((op) => op.id === operationId);
      if (!operation) return view; // Durable BUDGET_EXHAUSTED with frontier retained.
    }
    await options.barrier?.('after-admission', operation.id);
    verifyService(dataDir, operation.arguments.fixtureServiceId);
    view = await client.command(
      command('operation.dispatch', {
        taskId,
        ownerEpoch: view.task.ownerEpoch,
        operationId: operation.id,
      }),
    );
    let effect = queryEffect(dataDir, operation.id);
    if (!effect) {
      const proposal = mockProposal(view.task.mode);
      const artifact = await client.putArtifact(proposal.content);
      effect = { operationId: operation.id, artifactHash: artifact.hash, actualCost: 1 };
      commitEffect(dataDir, effect);
    }
    await options.barrier?.('after-effect', operation.id);
    view = await client.command(
      command('operation.settle', {
        taskId,
        ownerEpoch: view.task.ownerEpoch,
        operationId: operation.id,
        outcome: 'SUCCEEDED',
        actualCost: effect.actualCost,
        artifactHash: effect.artifactHash,
      }),
    );
    artifactHash = effect.artifactHash;
  }
  for (const criterion of view.task.criteria) {
    view = await client.command(
      command('evidence.check', {
        taskId,
        ownerEpoch: view.task.ownerEpoch,
        criterionId: criterion.id,
        artifactHash,
      }),
    );
  }
  view = await client.command(
    command('task.checkpoint', {
      taskId,
      ownerEpoch: view.task.ownerEpoch,
      expectedRevision: view.task.revision,
      frontier: {
        summary: 'G0 fixture candidate checked; awaiting kernel adjudication',
        nextSteps: ['Adjudicate current evidence'],
        unresolved: view.task.criteria.map((c) => c.id),
      },
    }),
  );
  return client.command(
    command('task.accept', {
      taskId,
      ownerEpoch: view.task.ownerEpoch,
      expectedRevision: view.task.revision,
    }),
  );
}
