import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { command, KernelClient } from '../dist/packages/kernel/src/index.js';
import { taskPacks } from '../dist/packages/verification/src/index.js';
import type { TaskView } from '../packages/kernel/src/index.js';

const roots: string[] = [];
const clients: KernelClient[] = [];

async function setup(): Promise<{ client: KernelClient; directory: string }> {
  const directory = mkdtempSync(join(tmpdir(), 'horae-kernel-'));
  roots.push(directory);
  const client = await KernelClient.open(directory, { leaseMs: 1000 });
  clients.push(client);
  return { client, directory };
}

async function createTask(
  client: KernelClient,
  budgetLimit = 100,
  mode: keyof typeof taskPacks = 'coding',
): Promise<TaskView> {
  const pack = taskPacks[mode];
  return client.command(
    command('task.create', {
      taskId: randomUUID(),
      title: pack.title,
      mode,
      budgetLimit,
      criteria: pack.criteria,
      allowedCapabilities: ['fixture.produce'],
      modelBinding: { provider: 'mock', model: 'fixture-v1', revision: 1 },
    }),
  );
}

function owned(view: TaskView): { taskId: string; ownerEpoch: number } {
  return { taskId: view.task.id, ownerEpoch: view.task.ownerEpoch };
}

function versioned(view: TaskView): {
  taskId: string;
  ownerEpoch: number;
  expectedRevision: number;
} {
  return { ...owned(view), expectedRevision: view.task.revision };
}

async function admit(
  client: KernelClient,
  view: TaskView,
  reserve = 5,
  operationId = randomUUID(),
  resourceKey = operationId,
): Promise<TaskView> {
  return client.command(
    command('operation.admit', {
      ...versioned(view),
      operationId,
      capability: 'fixture.produce',
      resourceKey,
      reserve,
      arguments: { source: 'mock' },
      replayPolicy: 'IDEMPOTENT',
    }),
  );
}

async function produce(
  client: KernelClient,
  taskId: string,
  content = taskPacks.coding.validArtifact,
  options: {
    reserve?: number;
    actualCost?: number | null;
    outcome?: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';
  } = {},
): Promise<{ view: TaskView; operationId: string; hash: string }> {
  const operationId = randomUUID();
  let view = await admit(client, await client.view(taskId), options.reserve ?? 5, operationId);
  view = await client.command(command('operation.dispatch', { ...owned(view), operationId }));
  const { hash } = await client.putArtifact(content);
  view = await client.command(
    command('operation.settle', {
      ...owned(view),
      operationId,
      outcome: options.outcome ?? 'SUCCEEDED',
      actualCost: options.actualCost === undefined ? 2 : options.actualCost,
      artifactHash: hash,
    }),
  );
  return { view, operationId, hash };
}

async function check(
  client: KernelClient,
  taskId: string,
  artifactHash: string,
): Promise<TaskView> {
  let view = await client.view(taskId);
  for (const criterion of view.task.criteria) {
    view = await client.command(
      command('evidence.check', { ...owned(view), criterionId: criterion.id, artifactHash }),
    );
  }
  return view;
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const root of roots.splice(0)) {
    const target = resolve(root);
    if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('horae-kernel-'))
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(target, { recursive: true, force: true });
  }
});

describe('durable command and ownership boundaries', () => {
  it('does not present a historical acceptance as usable after evidence is lost', async () => {
    const { client, directory } = await setup();
    const initial = await createTask(client);
    const candidate = await produce(client, initial.task.id);
    const checked = await check(client, initial.task.id, candidate.hash);
    const accepted = await client.command(command('task.accept', versioned(checked)));
    expect(accepted.task.status).toBe('ACCEPTED');
    unlinkSync(join(directory, 'artifacts', candidate.hash));
    await expect(client.view(initial.task.id)).rejects.toThrow();
    writeFileSync(join(directory, 'artifacts', candidate.hash), taskPacks.coding.validArtifact);
    expect((await client.view(initial.task.id)).task.status).toBe('ACCEPTED');
  });
  it('returns the original durable result for duplicate IDs and rejects changed payloads', async () => {
    const { client } = await setup();
    const view = await createTask(client);
    const checkpoint = command(
      'task.checkpoint',
      {
        ...versioned(view),
        frontier: {
          summary: 'Still working',
          nextSteps: ['verify'],
          unresolved: ['migration-behavior'],
        },
      },
      'checkpoint-id',
    );
    const original = await client.command(checkpoint);
    await client.command(command('task.claim', { taskId: view.task.id }));
    expect(await client.command(checkpoint)).toEqual(original);
    expect(
      (await client.events(view.task.id)).filter(
        (event: { type: string }) => event.type === 'CheckpointSaved',
      ),
    ).toHaveLength(1);
    await expect(
      client.command(
        command(
          'task.checkpoint',
          {
            ...versioned(view),
            frontier: { summary: 'Different', nextSteps: [], unresolved: [] },
          },
          'checkpoint-id',
        ),
      ),
    ).rejects.toMatchObject({ code: 'ID_CONFLICT' });
  });

  it('fences stale revisions and owners but permits the current owner to continue', async () => {
    const { client } = await setup();
    const created = await createTask(client);
    const admitted = await admit(client, created);
    await expect(
      client.command(
        command('task.checkpoint', {
          ...versioned(created),
          frontier: created.task.frontier,
        }),
      ),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    const claimed = await client.command(command('task.claim', { taskId: created.task.id }));
    const operationId = admitted.operations[0]!.id;
    await expect(
      client.command(command('operation.dispatch', { ...owned(admitted), operationId })),
    ).rejects.toMatchObject({ code: 'STALE_OWNER' });
    const released = await client.command(
      command('operation.dispatch', { ...owned(claimed), operationId }),
    );
    expect(released.operations[0]!.status).toBe('DISPATCHED');
  });

  it('retains state and money on clean actor restart and rejects a second active writer', async () => {
    const { client, directory } = await setup();
    const created = await createTask(client);
    const admitted = await admit(client, created, 7);
    await expect(KernelClient.open(directory, { leaseMs: 1000 })).rejects.toThrow();
    await client.close();
    const reopened = await KernelClient.open(directory, { leaseMs: 1000 });
    clients.push(reopened);
    expect(await reopened.view(created.task.id)).toEqual(admitted);
    expect((await reopened.info()).ownerEpoch).toBeGreaterThan(1);
  });
});

describe('admission and current authorization', () => {
  it('serializes competing reservations without exceeding the shared budget', async () => {
    const { client } = await setup();
    const created = await createTask(client, 10);
    async function reserve(): Promise<TaskView> {
      const operationId = randomUUID();
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const current = await client.view(created.task.id);
        try {
          return await admit(client, current, 3, operationId);
        } catch (error) {
          if ((error as { code?: string }).code !== 'VERSION_CONFLICT') throw error;
        }
      }
      throw new Error('Reservation retry limit exceeded');
    }
    const snapshots = await Promise.all(Array.from({ length: 8 }, reserve));
    for (const view of snapshots) {
      expect(view.budget.reserved + view.budget.spent + view.budget.unknown).toBeLessThanOrEqual(
        10,
      );
      expect(view.budget.available).toBeGreaterThanOrEqual(0);
    }
    const final = await client.view(created.task.id);
    expect(final.operations).toHaveLength(3);
    expect(final.budget.reserved).toBe(9);
    expect(final.task.status).toBe('BUDGET_EXHAUSTED');
    expect(final.task.frontier.unresolved).not.toHaveLength(0);
  });

  it('rechecks permissions at dispatch and preserves a valid reauthorization path', async () => {
    const { client } = await setup();
    let view = await admit(client, await createTask(client));
    const operationId = view.operations[0]!.id;
    view = await client.command(
      command('task.authorize', { ...versioned(view), allowedCapabilities: [] }),
    );
    await expect(
      client.command(command('operation.dispatch', { ...owned(view), operationId })),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect((await client.view(view.task.id)).operations[0]!.status).toBe('ADMITTED');
    view = await client.command(
      command('task.authorize', { ...versioned(view), allowedCapabilities: ['fixture.produce'] }),
    );
    view = await client.command(command('operation.dispatch', { ...owned(view), operationId }));
    expect(view.operations[0]!.status).toBe('DISPATCHED');
    expect(view.operations[0]!.authorizationVersion).toBe(view.task.authorizationVersion);
  });
});

describe('evidence acceptance is independent of execution completion', () => {
  it.each(['coding', 'research', 'reasoning', 'general'] as const)(
    'accepts a current independently checked %s fixture',
    async (mode) => {
      const { client } = await setup();
      const created = await createTask(client, 100, mode);
      const candidate = await produce(client, created.task.id, taskPacks[mode].validArtifact);
      expect(candidate.view.task.status).not.toBe('ACCEPTED');
      await expect(
        client.command(command('task.accept', versioned(candidate.view))),
      ).rejects.toMatchObject({ code: 'EVIDENCE_REQUIRED' });
      const checked = await check(client, created.task.id, candidate.hash);
      expect(checked.evidence.at(-1)?.status).toBe('PASS');
      expect(checked.task.status).not.toBe('ACCEPTED');
      const accepted = await client.command(command('task.accept', versioned(checked)));
      expect(accepted.task.status).toBe('ACCEPTED');
      expect(accepted.task.frontier.unresolved).toEqual([]);
      expect(accepted.budget).toEqual({
        limit: 100,
        spent: 2,
        reserved: 0,
        unknown: 0,
        available: 98,
      });
    },
  );

  it('retains historical PASS but rejects it after input change, then accepts newly checked input', async () => {
    const { client } = await setup();
    const created = await createTask(client);
    const candidate = await produce(client, created.task.id);
    const checked = await check(client, created.task.id, candidate.hash);
    const revised = await client.command(
      command('task.revise', { ...versioned(checked), inputChanged: true }),
    );
    expect(revised.evidence[0]?.status).toBe('PASS');
    await expect(client.command(command('task.accept', versioned(revised)))).rejects.toMatchObject({
      code: 'EVIDENCE_REQUIRED',
    });
    await expect(check(client, created.task.id, candidate.hash)).rejects.toMatchObject({
      code: 'STALE_INPUT',
    });
    const replacement = await produce(client, created.task.id);
    const current = await check(client, created.task.id, replacement.hash);
    expect(current.evidence).toHaveLength(2);
    expect((await client.command(command('task.accept', versioned(current)))).task.status).toBe(
      'ACCEPTED',
    );
  });

  it('uses durable check order rather than UUID order when the latest verdict changes', async () => {
    const { client } = await setup();
    const created = await createTask(client);
    const valid = await produce(client, created.task.id);
    const first = await check(client, created.task.id, valid.hash);
    expect(first.evidence.at(-1)?.status).toBe('PASS');
    const invalid = await produce(client, created.task.id, taskPacks.coding.invalidArtifact);
    const second = await check(client, created.task.id, invalid.hash);
    expect(second.evidence.map((receipt) => receipt.status)).toEqual(['PASS', 'FAIL']);
    await expect(client.command(command('task.accept', versioned(second)))).rejects.toMatchObject({
      code: 'EVIDENCE_REQUIRED',
    });
    const third = await check(client, created.task.id, valid.hash);
    expect(third.evidence.map((receipt) => receipt.status)).toEqual(['PASS', 'FAIL', 'PASS']);
    expect((await client.command(command('task.accept', versioned(third)))).task.status).toBe(
      'ACCEPTED',
    );
  });

  it.each(['missing', 'corrupt'] as const)(
    'rejects a %s artifact even after PASS, and accepts restored identical content',
    async (damage) => {
      const { client, directory } = await setup();
      const created = await createTask(client);
      const candidate = await produce(client, created.task.id);
      const checked = await check(client, created.task.id, candidate.hash);
      const file = join(directory, 'artifacts', candidate.hash);
      if (damage === 'missing') unlinkSync(file);
      else writeFileSync(file, 'corrupted content');
      await expect(client.command(command('task.accept', versioned(checked)))).rejects.toThrow();
      expect((await client.view(created.task.id)).task.status).not.toBe('ACCEPTED');
      if (damage === 'corrupt') unlinkSync(file);
      expect((await client.putArtifact(taskPacks.coding.validArtifact)).hash).toBe(candidate.hash);
      expect((await client.command(command('task.accept', versioned(checked)))).task.status).toBe(
        'ACCEPTED',
      );
    },
  );

  it.each([
    ['broken JSON', 'not a JSON document', 'HARNESS_ERROR'],
    ['forged PASS', '{"status":"PASS","checkerVersion":"trusted"}', 'FAIL'],
    ['wrong result', taskPacks.coding.invalidArtifact, 'FAIL'],
    ['partial result', taskPacks.coding.inconclusiveArtifact, 'INCONCLUSIVE'],
  ])('never accepts %s and permits corrected evidence', async (_label, content, status) => {
    const { client } = await setup();
    const created = await createTask(client);
    const invalid = await produce(client, created.task.id, content);
    const checked = await check(client, created.task.id, invalid.hash);
    expect(checked.evidence.at(-1)?.status).toBe(status);
    await expect(client.command(command('task.accept', versioned(checked)))).rejects.toMatchObject({
      code: 'EVIDENCE_REQUIRED',
    });
    const valid = await produce(client, created.task.id);
    const rechecked = await check(client, created.task.id, valid.hash);
    expect((await client.command(command('task.accept', versioned(rechecked)))).task.status).toBe(
      'ACCEPTED',
    );
  });
});

describe('unresolved effects and accounting survive control changes', () => {
  it('does not let an old executor error overwrite a revised task through a read-then-write race', async () => {
    const { client } = await setup();
    const original = await createTask(client);
    const revised = await client.command(
      command('task.revise', { ...versioned(original), inputChanged: true }),
    );
    const events = await client.events(revised.task.id);
    const stale = await client.request('runtime.error', {
      taskId: revised.task.id,
      expectedInputVersion: original.task.inputVersion,
      expectedContractVersion: original.task.contractVersion,
    });
    expect(stale).toEqual(revised);
    expect(await client.events(revised.task.id)).toEqual(events);
    const current = await client.request<TaskView>('runtime.error', {
      taskId: revised.task.id,
      expectedInputVersion: revised.task.inputVersion,
      expectedContractVersion: revised.task.contractVersion,
    });
    expect(current.task).toMatchObject({ status: 'BLOCKED', stopReason: 'EXECUTOR_ERROR' });
  });
  it('keeps a revised task blocked when an old known settlement leaves another unknown operation', async () => {
    const { client } = await setup();
    let view = await admit(client, await createTask(client), 5, 'first');
    view = await client.command(
      command('operation.dispatch', { ...owned(view), operationId: 'first' }),
    );
    view = await admit(client, view, 5, 'second');
    view = await client.command(
      command('operation.dispatch', { ...owned(view), operationId: 'second' }),
    );
    view = await client.command(
      command('operation.settle', {
        ...owned(view),
        operationId: 'second',
        outcome: 'UNKNOWN',
        actualCost: null,
      }),
    );
    view = await client.command(command('task.revise', { ...versioned(view), inputChanged: true }));
    expect(view.task.status).toBe('READY');
    const frontier = view.task.frontier;
    view = await client.command(
      command('operation.settle', {
        ...owned(view),
        operationId: 'first',
        outcome: 'SUCCEEDED',
        actualCost: 2,
      }),
    );
    expect(view.task).toMatchObject({ status: 'BLOCKED', stopReason: 'UNKNOWN_EFFECT_OR_BILL' });
    expect(view.task.frontier).toEqual(frontier);
    expect(view.budget).toMatchObject({ spent: 2, unknown: 5 });
  });
  it('cancels unissued work but retains released unknown commitments until reconciliation', async () => {
    const { client } = await setup();
    let view = await createTask(client);
    view = await admit(client, view, 7, 'released-op', 'released-resource');
    view = await client.command(
      command('operation.dispatch', { ...owned(view), operationId: 'released-op' }),
    );
    view = await admit(client, view, 3, 'unissued-op', 'other-resource');
    const oldOwner = owned(view);
    view = await client.command(command('task.cancel', versioned(view)));
    expect(view.task.status).toBe('CANCELLED');
    expect(view.operations.find((op) => op.id === 'unissued-op')).toMatchObject({
      status: 'CANCELLED',
      actualCost: 0,
    });
    expect(view.operations.find((op) => op.id === 'released-op')).toMatchObject({
      status: 'UNKNOWN',
      actualCost: null,
    });
    expect(view.budget).toMatchObject({ reserved: 0, unknown: 7, spent: 0, available: 93 });
    await expect(
      client.command(
        command('operation.settle', {
          ...oldOwner,
          operationId: 'released-op',
          outcome: 'SUCCEEDED',
          actualCost: 2,
        }),
      ),
    ).rejects.toMatchObject({ code: 'STALE_OWNER' });
    view = await client.command(
      command('operation.settle', {
        ...owned(view),
        operationId: 'released-op',
        outcome: 'SUCCEEDED',
        actualCost: 2,
      }),
    );
    expect(view.task.status).toBe('CANCELLED');
    expect(view.budget).toMatchObject({ unknown: 0, spent: 2, available: 98 });
    await expect(admit(client, view)).rejects.toMatchObject({ code: 'TASK_STOPPED' });
  });

  it('holds unknown bills after a known effect and settles them only once', async () => {
    const { client } = await setup();
    const created = await createTask(client);
    const candidate = await produce(client, created.task.id, taskPacks.coding.validArtifact, {
      actualCost: null,
    });
    expect(candidate.view.budget).toMatchObject({ spent: 0, unknown: 5, available: 95 });
    expect(candidate.view.operations[0]?.effectOutcome).toBe('SUCCEEDED');
    await expect(
      client.command(command('task.accept', versioned(candidate.view))),
    ).rejects.toMatchObject({ code: 'UNRESOLVED_OPERATION' });
    await expect(
      client.command(
        command('operation.settle', {
          ...owned(candidate.view),
          operationId: candidate.operationId,
          outcome: 'FAILED',
          actualCost: 2,
        }),
      ),
    ).rejects.toMatchObject({ code: 'EFFECT_CONFLICT' });
    expect((await client.view(created.task.id)).budget).toMatchObject({ spent: 0, unknown: 5 });
    const settlement = command('operation.settle', {
      ...owned(candidate.view),
      operationId: candidate.operationId,
      outcome: 'SUCCEEDED',
      actualCost: 2,
    });
    const settled = await client.command(settlement);
    expect(await client.command(settlement)).toEqual(settled);
    expect(settled.budget).toMatchObject({ spent: 2, unknown: 0, available: 98 });
    const checked = await check(client, created.task.id, candidate.hash);
    expect((await client.command(command('task.accept', versioned(checked)))).task.status).toBe(
      'ACCEPTED',
    );
  });

  it('records known cost for an unknown effect, then reconciles the effect without charging twice', async () => {
    const { client } = await setup();
    const created = await createTask(client);
    const candidate = await produce(client, created.task.id, taskPacks.coding.validArtifact, {
      outcome: 'UNKNOWN',
      actualCost: 2,
    });
    expect(candidate.view.budget).toMatchObject({
      spent: 2,
      reserved: 0,
      unknown: 0,
      available: 98,
    });
    await expect(
      client.command(command('task.accept', versioned(candidate.view))),
    ).rejects.toMatchObject({ code: 'UNRESOLVED_OPERATION' });
    const settled = await client.command(
      command('operation.settle', {
        ...owned(candidate.view),
        operationId: candidate.operationId,
        outcome: 'SUCCEEDED',
        actualCost: 2,
      }),
    );
    expect(settled.budget.spent).toBe(2);
    expect(settled.operations[0]?.status).toBe('SUCCEEDED');
    const checked = await check(client, created.task.id, candidate.hash);
    expect((await client.command(command('task.accept', versioned(checked)))).task.status).toBe(
      'ACCEPTED',
    );
  });

  it('records real overbound spend and blocks checker and acceptance commands', async () => {
    const { client } = await setup();
    const created = await createTask(client, 100);
    const candidate = await produce(client, created.task.id, taskPacks.coding.validArtifact, {
      reserve: 1,
      actualCost: 2,
    });
    expect(candidate.view.task.stopReason).toBe('COST_BOUND_EXCEEDED');
    expect(candidate.view.budget.spent).toBe(2);
    await expect(check(client, created.task.id, candidate.hash)).rejects.toMatchObject({
      code: 'BUDGET_EXCEEDED',
    });
    await expect(
      client.command(command('task.accept', versioned(candidate.view))),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    expect(await client.view(created.task.id)).toEqual(candidate.view);
  });

  it('never resurrects cancelled work when a late bill exceeds the operation bound', async () => {
    const { client } = await setup();
    let view = await admit(client, await createTask(client), 1, 'late-bill');
    view = await client.command(
      command('operation.dispatch', { ...owned(view), operationId: 'late-bill' }),
    );
    view = await client.command(command('task.cancel', versioned(view)));
    view = await client.command(
      command('operation.settle', {
        ...owned(view),
        operationId: 'late-bill',
        outcome: 'SUCCEEDED',
        actualCost: 2,
      }),
    );
    expect(view.task.status).toBe('CANCELLED');
    expect(view.budget.spent).toBe(2);
    await expect(admit(client, view)).rejects.toMatchObject({ code: 'TASK_STOPPED' });
  });

  it('keeps an operation-bound violation quarantined at both admission and release', async () => {
    const { client } = await setup();
    const created = await createTask(client);
    await admit(client, created, 5, 'not-yet-released', 'other-resource');
    const overbound = await produce(client, created.task.id, taskPacks.coding.validArtifact, {
      reserve: 1,
      actualCost: 2,
    });
    await expect(admit(client, overbound.view)).rejects.toThrow();
    await expect(
      client.command(
        command('operation.dispatch', {
          ...owned(overbound.view),
          operationId: 'not-yet-released',
        }),
      ),
    ).rejects.toThrow();
    const current = await client.view(created.task.id);
    expect(current.operations).toHaveLength(2);
    expect(current.operations.find((op) => op.id === 'not-yet-released')?.status).toBe('ADMITTED');
    expect(current.budget.spent).toBe(2);
  });

  it('does not replace a confirmed result while reconciling its bill', async () => {
    const { client } = await setup();
    const created = await createTask(client);
    const candidate = await produce(client, created.task.id, taskPacks.coding.validArtifact, {
      actualCost: null,
    });
    const other = await client.putArtifact(taskPacks.coding.invalidArtifact);
    await expect(
      client.command(
        command('operation.settle', {
          ...owned(candidate.view),
          operationId: candidate.operationId,
          outcome: 'SUCCEEDED',
          actualCost: 2,
          artifactHash: other.hash,
        }),
      ),
    ).rejects.toThrow();
    const retained = await client.view(created.task.id);
    expect(retained.operations[0]?.artifactHash).toBe(candidate.hash);
    expect(retained.budget).toMatchObject({ spent: 0, unknown: 5 });
    const settled = await client.command(
      command('operation.settle', {
        ...owned(retained),
        operationId: candidate.operationId,
        outcome: 'SUCCEEDED',
        actualCost: 2,
        artifactHash: candidate.hash,
      }),
    );
    expect(settled.budget.spent).toBe(2);
    const checked = await check(client, created.task.id, candidate.hash);
    expect((await client.command(command('task.accept', versioned(checked)))).task.status).toBe(
      'ACCEPTED',
    );
  });
});
