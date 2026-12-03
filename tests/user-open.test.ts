import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import { ApprovalAuthority } from '../packages/kernel/src/approval-state.js';
import { createAndStartUserTask, decideUserTaskOpen } from '../packages/kernel/src/user-open.js';
import { openStore, ArtifactStore, type Store } from '../packages/storage/src/index.js';
import { createAttachmentGenerations } from '../packages/knowledge/src/attachment-generation.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import { KnowledgeGenerationSchema } from '../packages/contracts/src/knowledge.js';

const envs: Array<{ dir: string; store: Store }> = [];
afterEach(() => {
  for (const e of envs.splice(0)) {
    e.store.close();
    if (
      dirname(resolve(e.dir)) !== resolve(tmpdir()) ||
      !basename(e.dir).startsWith('horae-user-open-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(e.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'horae-user-open-'));
  const store = openStore(dir),
    artifacts = new ArtifactStore(dir),
    ownerId = randomUUID();
  const owner = { id: ownerId, epoch: store.claimOwner(ownerId, Date.now(), 60000) };
  const engine = new Engine(store, artifacts, owner);
  const navigation = new NavigationAuthority(store, artifacts, owner);
  const approvals = new ApprovalAuthority(store, { task: (id) => engine.view(id).task });
  envs.push({ dir, store });
  store.putRecord('connection', 'primary', {
    id: 'primary',
    label: 'Offline setup',
    provider: 'openai',
    model: 'offline-model',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const zero = { numerator: 0, denominator: 1 };
  const price = {
    id: 'price',
    revision: 1,
    provider: 'openai',
    model: 'offline-model',
    usageProfile: 'openai-responses-text-v1',
    currency: 'USD',
    unit: 'microUSD',
    requestShape: 'text-single-standard-no-tools-v1',
    rates: {
      input: zero,
      output: zero,
      cachedInput: zero,
      cacheWriteShort: zero,
      cacheWriteLong: zero,
    },
    fixedRequestMicroUsd: 10,
    inputTokenCeiling: 100000,
    outputTokenCeiling: 1000,
    provenance: { kind: 'user-configured', reference: 'Offline atomic creation fixture' },
  };
  const preset = navigation.presetSave({
    id: 'default',
    name: 'Test run preset',
    mode: 'general',
    primary: {
      connectionId: 'primary',
      connectionRevision: 1,
      priceProfile: price,
      maxOutputTokens: 1000,
    },
    budgetMicroUsd: 1000,
    maxSteps: 8,
    collaboration: { kind: 'SINGLE' },
    permissions: { workspaceEdits: false },
    approvalMode: 'ASK',
  });
  const input = {
    requestId: randomUUID(),
    taskId: randomUUID(),
    presetId: preset.id,
    presetRevision: preset.revision,
    goal: 'A single message starts the bounded task without a configuration page.',
    hardConstraints: [{ id: 'no-loss', text: 'Preserve this explicit constraint.' }],
  };
  return { dir, store, artifacts, engine, navigation, approvals, preset, input };
}

describe('single-action chat creation inside the authoritative transaction', () => {
  it.each(['missing-original', 'corrupt-original', 'corrupt-manifest'] as const)(
    'seals %s as an attachment refusal after real preparation without leaving a root or grant',
    (fault) => {
      const e = setup(),
        bytes = e.artifacts.put('Immutable selected document.');
      const summary = createAttachmentGenerations(e.dir, randomUUID(), [
        {
          index: 0,
          id: 'selected',
          fileName: 'note.txt',
          documentPath: '01/note.txt',
          kind: 'TEXT',
          failed: false,
          originalHash: bytes.hash,
          originalSize: bytes.size,
        },
      ])[0]!;
      e.engine.knowledgeRegister({ summary, catalog: getExpectedKnowledgeCatalog() });
      const generation = KnowledgeGenerationSchema.parse(
        JSON.parse(e.artifacts.read(summary.generationHash).toString('utf8')),
      );
      const prepared = e.engine.attachmentIntakeFromRegistered({
        requestId: randomUUID(),
        documents: [
          {
            collectionId: summary.id,
            generationHash: summary.generationHash,
            documentId: generation.documents[0]!.id,
          },
        ],
      });
      expect(prepared.state).toBe('READY');
      if (fault === 'missing-original') unlinkSync(e.artifacts.pathFor(bytes.hash));
      else
        writeFileSync(
          e.artifacts.pathFor(fault === 'corrupt-manifest' ? prepared.manifestHash! : bytes.hash),
          'Corrupt bytes.',
        );
      const input = {
        ...e.input,
        attachments: [
          {
            requestId: prepared.requestId,
            manifestHash: prepared.manifestHash!,
            selectedItemIds: prepared.manifest!.items.map((i) => i.id).sort(),
          },
        ],
      };
      const decision = e.store.transaction(() => {
        const value = decideUserTaskOpen(e.store, e.engine, e.navigation, input, e.approvals);
        e.store.putReceipt(input.requestId, 'c'.repeat(64), value);
        return value;
      });
      expect(decision).toMatchObject({ kind: 'user-open-refusal', code: 'ATTACHMENT_INVALID' });
      expect(e.store.getRecord('task', input.taskId)).toBeUndefined();
      expect(e.store.getRecord('approval-policy', input.taskId)).toBeUndefined();
      expect(e.store.listRecords('task-attachment')).toEqual([]);
      expect(e.navigation.list({}).conversations).toEqual([]);
    },
  );
  it('rolls back a partial root and seals a known attachment refusal in the outer transaction', () => {
    const e = setup();
    const input = {
      ...e.input,
      attachments: [
        {
          requestId: 'missing-preparation',
          manifestHash: 'a'.repeat(64),
          selectedItemIds: ['missing-item'],
        },
      ],
    };
    const decision = e.store.transaction(() => {
      const value = decideUserTaskOpen(e.store, e.engine, e.navigation, input, e.approvals);
      e.store.putReceipt(input.requestId, 'b'.repeat(64), value);
      return value;
    });
    expect(decision).toMatchObject({
      kind: 'user-open-refusal',
      code: 'ATTACHMENT_INVALID',
      requestId: input.requestId,
      taskId: input.taskId,
    });
    expect(e.store.getReceipt(input.requestId)?.result).toEqual(decision);
    expect(e.store.getRecord('task', input.taskId)).toBeUndefined();
    expect(e.store.getRecord('approval-policy', input.taskId)).toBeUndefined();
    expect(e.navigation.list({}).conversations).toEqual([]);
    expect(e.store.listRecords('task-attachment')).toEqual([]);
  });
  it('does not turn an unexpected infrastructure failure into a business refusal', () => {
    const e = setup();
    const original = e.engine.userCreate;
    e.engine.userCreate = () => {
      throw new Error('STORAGE_UNAVAILABLE');
    };
    try {
      expect(() =>
        e.store.transaction(() =>
          decideUserTaskOpen(e.store, e.engine, e.navigation, e.input, e.approvals),
        ),
      ).toThrow('STORAGE_UNAVAILABLE');
      expect(e.store.getReceipt(e.input.requestId)).toBeUndefined();
    } finally {
      e.engine.userCreate = original;
    }
  });
  it('creates the goal, frozen preset, ASK policy, navigation and bounded run together', () => {
    const e = setup();
    const result = e.store.transaction(() =>
      createAndStartUserTask(e.engine, e.navigation, e.input, e.approvals),
    );
    const user = e.engine.userGet({ taskId: e.input.taskId })!;
    expect(user.run).toMatchObject({
      id: result.runId,
      state: 'ACTIVE',
      maxSteps: 8,
      stepsAllocated: 0,
    });
    expect(user.root.hardConstraints).toEqual(e.input.hardConstraints);
    expect(e.approvals.getPolicy(e.input.taskId)).toMatchObject({ mode: 'ASK', revision: 1 });
    expect(e.navigation.list({}).conversations[0]).toMatchObject({
      taskId: e.input.taskId,
      presetId: 'default',
      presetRevision: 1,
    });
    expect(result.view.budget).toMatchObject({
      spent: 0,
      reserved: 0,
      unknown: 0,
      available: 1000,
    });
  });
  it('rolls back the new task and policy if the selected preset requires a missing project', () => {
    const e = setup();
    const updated = e.navigation.presetSave({
      id: 'default',
      expectedRevision: 1,
      name: 'Project writer',
      mode: 'coding',
      primary: {
        connectionId: 'primary',
        connectionRevision: 1,
        priceProfile: e.preset.primary.priceProfile,
        maxOutputTokens: 1000,
      },
      budgetMicroUsd: 1000,
      maxSteps: 8,
      collaboration: { kind: 'SINGLE' },
      permissions: { workspaceEdits: true },
      approvalMode: 'ASK',
    });
    expect(() =>
      e.store.transaction(() =>
        createAndStartUserTask(
          e.engine,
          e.navigation,
          { ...e.input, presetRevision: updated.revision },
          e.approvals,
        ),
      ),
    ).toThrow(/imported project/);
    expect(e.store.getRecord('task', e.input.taskId)).toBeUndefined();
    expect(e.store.getRecord('approval-policy', e.input.taskId)).toBeUndefined();
    expect(e.navigation.list({}).conversations).toHaveLength(0);
  });
  it('keeps historical preset reads but rejects using a deleted preset for a new chat', () => {
    const e = setup();
    e.navigation.presetDelete({ presetId: e.preset.id, expectedRevision: 1 });
    expect(
      e.navigation.resolvePreset({ presetId: e.preset.id, revision: 1 }).configArtifactHash,
    ).toBe(e.preset.configArtifactHash);
    expect(() =>
      e.store.transaction(() =>
        createAndStartUserTask(e.engine, e.navigation, e.input, e.approvals),
      ),
    ).toThrow(/active run preset/);
    expect(e.store.getRecord('task', e.input.taskId)).toBeUndefined();
  });
  it('can configure real Ultra policy in the same first-send transaction without granting a second budget', () => {
    const e = setup();
    const model = {
      connectionId: 'primary',
      connectionRevision: 1,
      priceProfile: e.preset.primary.priceProfile,
      maxOutputTokens: 1000,
    };
    const updated = e.navigation.presetSave({
      id: 'default',
      expectedRevision: 1,
      name: 'Ultra preset',
      mode: 'research',
      primary: model,
      budgetMicroUsd: 1000,
      maxSteps: 12,
      permissions: { workspaceEdits: false },
      approvalMode: 'AUTO',
      collaboration: {
        kind: 'ULTRA',
        cluster: {
          strategy: 'ULTRA',
          roles: [
            {
              id: 'reader',
              label: 'Reader',
              model,
              allowedTools: [],
              writePaths: [],
              canSpawn: false,
            },
          ],
        },
      },
    });
    const result = e.store.transaction(() =>
      createAndStartUserTask(
        e.engine,
        e.navigation,
        { ...e.input, presetRevision: updated.revision },
        e.approvals,
      ),
    );
    const cluster = e.engine.userCluster({ taskId: e.input.taskId });
    expect(cluster.plan).toMatchObject({ strategy: 'ULTRA', state: 'ACTIVE' });
    expect(e.engine.userGet({ taskId: e.input.taskId })!.run!.maxSteps).toBe(12);
    expect(result.view.budget.available).toBe(1000);
    expect(e.approvals.getPolicy(e.input.taskId).mode).toBe('AUTO');
  });
});
