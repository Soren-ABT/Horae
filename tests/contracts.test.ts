import { describe, expect, it } from 'vitest';
import {
  BudgetUnitsSchema,
  canonicalJson,
  CommandSchema,
  HoraeError,
  MAX_BUDGET_UNITS,
} from '../packages/contracts/src/index.js';

const create = {
  id: 'command-1',
  protocolVersion: 1,
  type: 'task.create',
  payload: {
    taskId: 'task-1',
    title: 'Preserve a contract across interruption',
    mode: 'coding',
    budgetLimit: 100,
    criteria: [
      {
        id: 'criterion-1',
        description: 'Frozen acceptance condition',
        checkerId: 'fixture.coding',
      },
    ],
    allowedCapabilities: ['fixture.write'],
    modelBinding: { provider: 'mock', model: 'fixture-v1', revision: 1 },
  },
};

describe('versioned command boundary', () => {
  it('accepts the explicit create protocol and rejects unknown versions', () => {
    expect(CommandSchema.parse(create)).toEqual(create);
    expect(CommandSchema.safeParse({ ...create, protocolVersion: 2 }).success).toBe(false);
  });

  it('rejects extra fields, duplicate obligations and empty acceptance criteria', () => {
    expect(CommandSchema.safeParse({ ...create, role: 'system' }).success).toBe(false);
    expect(
      CommandSchema.safeParse({ ...create, payload: { ...create.payload, status: 'ACCEPTED' } })
        .success,
    ).toBe(false);
    expect(
      CommandSchema.safeParse({ ...create, payload: { ...create.payload, criteria: [] } }).success,
    ).toBe(false);
    expect(
      CommandSchema.safeParse({
        ...create,
        payload: {
          ...create.payload,
          criteria: [...create.payload.criteria, ...create.payload.criteria],
        },
      }).success,
    ).toBe(false);
  });

  it('cannot inject a self-signed PASS or promote arbitrary task state', () => {
    const check = {
      id: 'check-1',
      protocolVersion: 1,
      type: 'evidence.check',
      payload: {
        taskId: 'task-1',
        ownerEpoch: 1,
        criterionId: 'criterion-1',
        artifactHash: 'a'.repeat(64),
      },
    };
    expect(CommandSchema.safeParse(check).success).toBe(true);
    expect(
      CommandSchema.safeParse({ ...check, payload: { ...check.payload, status: 'PASS' } }).success,
    ).toBe(false);
    expect(CommandSchema.safeParse({ ...check, type: 'evidence.pass' }).success).toBe(false);
  });

  it('requires an actual revision proposal and positive versions', () => {
    const revise = {
      id: 'revision-1',
      protocolVersion: 1,
      type: 'task.revise',
      payload: { taskId: 'task-1', ownerEpoch: 1, expectedRevision: 1 },
    };
    expect(CommandSchema.safeParse(revise).success).toBe(false);
    expect(
      CommandSchema.safeParse({ ...revise, payload: { ...revise.payload, inputChanged: true } })
        .success,
    ).toBe(true);
    expect(
      CommandSchema.safeParse({
        ...revise,
        payload: { ...revise.payload, inputChanged: true, ownerEpoch: 0 },
      }).success,
    ).toBe(false);
  });

  it('uses finite bounded integer accounting units', () => {
    for (const value of [-1, 0.01, Infinity, NaN, MAX_BUDGET_UNITS + 1]) {
      expect(BudgetUnitsSchema.safeParse(value).success).toBe(false);
    }
    expect(BudgetUnitsSchema.parse(0)).toBe(0);
    expect(BudgetUnitsSchema.parse(MAX_BUDGET_UNITS)).toBe(MAX_BUDGET_UNITS);
  });

  it('keeps effect certainty separate from billing certainty', () => {
    const settle = {
      id: 'settlement-1',
      protocolVersion: 1,
      type: 'operation.settle',
      payload: {
        taskId: 'task-1',
        ownerEpoch: 1,
        operationId: 'operation-1',
        outcome: 'UNKNOWN',
        actualCost: 1,
      },
    };
    expect(CommandSchema.safeParse(settle).success).toBe(true);
    expect(
      CommandSchema.safeParse({
        ...settle,
        payload: { ...settle.payload, outcome: 'SUCCEEDED', actualCost: null },
      }).success,
    ).toBe(true);
  });
});

describe('canonical command identity', () => {
  it('ignores object insertion order but preserves array order and content', () => {
    expect(canonicalJson({ b: 2, a: { z: 3, c: [1, 2] } })).toBe(
      canonicalJson({ a: { c: [1, 2], z: 3 }, b: 2 }),
    );
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
    expect(canonicalJson({ value: null })).not.toBe(canonicalJson({}));
  });

  it('rejects silent JSON coercions, cycles and excessive depth', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    let deep: unknown = null;
    for (let i = 0; i < 66; i += 1) deep = [deep];
    const hidden = Object.defineProperty([1], 'hidden', { value: true });
    for (const value of [
      undefined,
      { a: undefined },
      NaN,
      Infinity,
      1n,
      new Date(),
      new Map(),
      cyclic,
      Array(2),
      deep,
      hidden,
    ]) {
      expect(() => canonicalJson(value)).toThrow(HoraeError);
    }
  });

  it('does not execute getters while establishing an identity', () => {
    let accessed = false;
    const value = {
      get secret() {
        accessed = true;
        return 'unsafe';
      },
    };
    expect(() => canonicalJson(value)).toThrow(HoraeError);
    expect(accessed).toBe(false);
  });

  it('permits repeated non-cyclic values and null-prototype records', () => {
    const shared = { a: 1 };
    expect(canonicalJson([shared, shared])).toBe('[{"a":1},{"a":1}]');
    expect(canonicalJson(Object.assign(Object.create(null), { a: 1 }))).toBe('{"a":1}');
  });
});
