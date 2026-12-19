import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../packages/kernel/src/engine.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import { ApprovalAuthority } from '../packages/kernel/src/approval-state.js';
import { createAndStartUserTask } from '../packages/kernel/src/user-open.js';
import { KnowledgeAuthority } from '../packages/kernel/src/knowledge-state.js';
import { TaskAttachmentAuthority } from '../packages/kernel/src/attachment-state.js';
import { createAttachmentGenerations } from '../packages/knowledge/src/attachment-generation.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { KnowledgeGenerationSchema } from '../packages/contracts/src/knowledge.js';
import type {
  AttachmentSelection,
  AttachmentAssociation,
} from '../packages/contracts/src/attachments.js';
import type { SubmitUserMessageInput } from '../packages/contracts/src/user-task.js';
import { openStore, ArtifactStore, type Store } from '../packages/storage/src/index.js';
import type { KernelClient as KernelClientType } from '../packages/kernel/src/index.js';

const { KernelClient } = (await import(
  new URL('../dist/packages/kernel/src/index.js', import.meta.url).href
)) as { KernelClient: typeof KernelClientType };
interface Cleanup {
  directory: string;
  store: Store;
  closed: boolean;
  client?: KernelClientType;
}
const environments: Cleanup[] = [];
afterEach(async () => {
  for (const env of environments.splice(0)) {
    await env.client?.close();
    if (!env.closed) env.store.close();
    if (
      dirname(resolve(env.directory)) !== resolve(tmpdir()) ||
      !basename(env.directory).startsWith('horae-attachment-input-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(env.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
const hash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
function setup(createTask = true, budget = 1000) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-attachment-input-')),
    store = openStore(directory),
    artifacts = new ArtifactStore(directory),
    ownerId = randomUUID();
  const owner = { id: ownerId, epoch: store.claimOwner(ownerId, Date.now(), 60000) },
    engine = new Engine(store, artifacts, owner),
    navigation = new NavigationAuthority(store, artifacts, owner),
    approvals = new ApprovalAuthority(store, { task: (id) => engine.view(id).task });
  const cleanup: Cleanup = { directory, store, closed: false };
  environments.push(cleanup);
  store.putRecord('connection', 'primary', {
    id: 'primary',
    label: 'Offline metadata only',
    provider: 'openai',
    model: 'offline-model',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const zero = { numerator: 0, denominator: 1 };
  const price = {
    id: 'attachment-input-price',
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
    provenance: { kind: 'user-configured', reference: 'Offline attachment input actor fixture' },
  };
  const preset = navigation.presetSave({
    id: 'attachment-input-preset',
    name: 'Offline attachment input',
    mode: 'research',
    primary: {
      connectionId: 'primary',
      connectionRevision: 1,
      priceProfile: price,
      maxOutputTokens: 1000,
    },
    budgetMicroUsd: budget,
    maxSteps: 8,
    collaboration: { kind: 'SINGLE' },
    permissions: { workspaceEdits: false },
    approvalMode: 'ASK',
  });
  const taskId = randomUUID();
  if (createTask)
    engine.userCreate(taskId, {
      mode: 'research',
      goal: 'Preserve the root, primary knowledge and exact added evidence.',
      connectionId: 'primary',
      connectionRevision: 1,
      priceProfile: price,
      maxOutputTokens: 1000,
      budgetMicroUsd: budget,
    });
  const knowledge = new KnowledgeAuthority(store, artifacts);
  function prepared(label: string) {
    const bytes = artifacts.put(`Frozen input evidence ${label}.\r\n`),
      requestId = `prep-${label}-${randomUUID()}`;
    const summary = createAttachmentGenerations(directory, `public-${label}-${randomUUID()}`, [
      {
        index: 0,
        id: `source-${label}`,
        fileName: `${label}.txt`,
        documentPath: `01/${label}.txt`,
        kind: 'TEXT',
        failed: false,
        originalHash: bytes.hash,
        originalSize: bytes.size,
      },
    ])[0]!;
    engine.knowledgeRegister({ summary, catalog: getExpectedKnowledgeCatalog() });
    const generation = KnowledgeGenerationSchema.parse(
        JSON.parse(artifacts.read(summary.generationHash).toString('utf8')),
      ),
      document = generation.documents[0]!;
    // Real registered selection through the authority, never a fabricated grant or marker.
    const result = engine.attachmentIntakeFromRegistered({
      requestId,
      documents: [
        {
          collectionId: summary.id,
          generationHash: summary.generationHash,
          documentId: document.id,
        },
      ],
    });
    const selection: AttachmentSelection = {
      requestId,
      manifestHash: result.manifestHash!,
      selectedItemIds: result.manifest!.items.map((item) => item.id).sort(),
    };
    return { summary, document, bytes, selection, result };
  }
  const materials = () =>
    new TaskAttachmentAuthority(store, artifacts, {
      task: (id) => engine.view(id).task,
      assertOwner: () => store.assertOwner(owner.id, owner.epoch, Date.now()),
    });
  return {
    directory,
    store,
    artifacts,
    owner,
    engine,
    navigation,
    approvals,
    taskId,
    preset,
    cleanup,
    prepared,
    knowledge,
    materials,
  };
}
type Env = ReturnType<typeof setup>;
const current = (e: Env) => e.engine.userGet({ taskId: e.taskId })!;
function submit(
  e: Env,
  intent: SubmitUserMessageInput['intent'],
  message: string,
  attachments?: AttachmentSelection[],
  runPolicy?: { maxSteps: number },
): SubmitUserMessageInput {
  const value = current(e);
  return {
    submissionId: randomUUID(),
    taskId: e.taskId,
    message,
    intent,
    expectedInputVersion: value.view.task.inputVersion,
    expectedContractVersion: value.view.task.contractVersion,
    expectedAuthorizationVersion: value.view.task.authorizationVersion,
    expectedOwnerEpoch: value.view.task.ownerEpoch,
    expectedRunId: value.state.runId,
    ...(attachments ? { attachments } : {}),
    ...(runPolicy ? { runPolicy } : {}),
  };
}
function start(e: Env) {
  return e.engine.userStart({
    taskId: e.taskId,
    expectedRevision: current(e).view.task.revision,
    maxSteps: 3,
  });
}
function bind(e: Env, source: ReturnType<Env['prepared']>) {
  return e.engine.userBindKnowledge({
    taskId: e.taskId,
    expectedRevision: current(e).view.task.revision,
    collectionId: source.summary.id,
    generationHash: source.summary.generationHash,
  });
}
function taskRead(
  e: Env,
  source: ReturnType<Env['prepared']>,
  auth = current(e).view.task.authorizationVersion,
) {
  return e.engine.knowledgeDocument({
    collectionId: source.summary.id,
    generationHash: source.summary.generationHash,
    documentId: source.document.id,
    scope: { kind: 'TASK', taskId: e.taskId, expectedAuthorizationVersion: auth },
  });
}
function associations(e: Env): AttachmentAssociation[] {
  return e.engine.userAttachmentsGet({ taskId: e.taskId, offset: 0, limit: 20 }).items;
}
function databaseState(e: Env) {
  return {
    records: e.store.db.prepare('SELECT kind,id,json FROM records ORDER BY kind,id').all(),
    events: e.store.events(),
    receipts: e.store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
  };
}
describe('attachment input atomicity, durable queue and exact authority lineage', () => {
  it('rolls back first-send root/grant/budget/Run/navigation if a later preset requirement fails', () => {
    const e = setup(false),
      selected = e.prepared('root-rollback');
    const preset = e.navigation.presetSave({
      id: e.preset.id,
      expectedRevision: e.preset.revision,
      name: 'Requires missing project',
      mode: 'research',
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
    const input = {
        requestId: randomUUID(),
        taskId: e.taskId,
        presetId: preset.id,
        presetRevision: preset.revision,
        goal: 'A real root with a selected frozen original.',
        attachments: [selected.selection],
      },
      before = databaseState(e);
    expect(() =>
      e.store.transaction(() => createAndStartUserTask(e.engine, e.navigation, input, e.approvals)),
    ).toThrow('imported project');
    expect(databaseState(e)).toEqual(before);
    expect(e.store.getRecord('task', e.taskId)).toBeUndefined();
    expect(e.store.listRecords('task-attachment')).toEqual([]);
    expect(e.navigation.list({}).conversations).toEqual([]);
    expect(e.store.getRecord('prepared-attachment', selected.selection.requestId)).toBeDefined();
  });
  it('commits root-goal association and one run under the real worker receipt, replaying the same payload without new authority', async () => {
    const e = setup(false),
      selected = e.prepared('stable-root'),
      alternative = e.prepared('stable-root-alternative');
    const input = {
      requestId: randomUUID(),
      taskId: e.taskId,
      presetId: e.preset.id,
      presetRevision: e.preset.revision,
      goal: 'One root and one frozen attachment relation.',
      attachments: [selected.selection],
    };
    e.store.releaseOwner(e.owner.id, e.owner.epoch);
    e.store.close();
    e.cleanup.closed = true;
    const client = await KernelClient.open(e.directory);
    e.cleanup.client = client;
    const control = {
      id: `desktop:${input.requestId}`,
      hash: hash({ method: 'desktop.createAndStartUserTask', input }),
      input,
    };
    const first = await client.request<{
        result: { view: unknown; runId: string };
        applied: boolean;
      }>('control.userOpen', control),
      again = await client.request<typeof first>('control.userOpen', control);
    expect(first.applied).toBe(true);
    expect(again.applied).toBe(false);
    expect(again.result).toEqual(first.result);
    const view = await client.request<ReturnType<Engine['userGet']>>('control.userTask', {
      taskId: e.taskId,
    });
    expect(view!.totalMessages).toBe(0);
    expect(view!.run!.id).toBe(first.result.runId);
    expect(view!.run!.stepsAllocated).toBe(0);
    expect(view!.view.budget).toMatchObject({ spent: 0, reserved: 0, unknown: 0, available: 1000 });
    const grants = await client.request<{ items: AttachmentAssociation[] }>(
      'control.userAttachments',
      { taskId: e.taskId, offset: 0, limit: 20 },
    );
    expect(grants.items).toHaveLength(1);
    expect(grants.items[0]!.target).toEqual({ kind: 'ROOT_GOAL' });
    await expect(
      client.request('control.userOpen', {
        ...control,
        hash: hash({ ...input, goal: 'Changed' }),
        input: { ...input, goal: 'Changed' },
      }),
    ).rejects.toThrow('CONTROL_ID_CONFLICT');
    const changedAttachments = { ...input, attachments: [alternative.selection] };
    await expect(
      client.request('control.userOpen', {
        ...control,
        hash: hash({ method: 'desktop.createAndStartUserTask', input: changedAttachments }),
        input: changedAttachments,
      }),
    ).rejects.toThrow('CONTROL_ID_CONFLICT');
    const after = await client.request<typeof view>('control.userTask', { taskId: e.taskId });
    expect(after).toEqual(view);
  });
  it('applies SAVE with only attachments to one real user message, changes read authority and never starts a Run', () => {
    const e = setup(),
      primary = e.prepared('primary'),
      selected = e.prepared('save-only');
    bind(e, primary);
    const before = current(e),
      input = submit(e, 'SAVE', '', [selected.selection]),
      applied = e.engine.userSubmitMessage(input),
      replay = e.engine.userSubmitMessage(input);
    expect(applied.receipt.status).toBe('APPLIED');
    expect(replay).toEqual(applied);
    expect(applied.receipt.applied!.runId).toBeNull();
    const after = current(e);
    expect(after.totalMessages).toBe(1);
    expect(after.state.runId).toBeNull();
    expect(after.run).toBeNull();
    expect(after.view.task.authorizationVersion).toBe(before.view.task.authorizationVersion + 1);
    expect(after.view.budget).toEqual(before.view.budget);
    expect(e.store.listRecords('user-run')).toEqual([]);
    expect(e.store.listRecords('operation')).toEqual([]);
    expect(associations(e)).toHaveLength(1);
    expect(associations(e)[0]!.target).toEqual({
      kind: 'MESSAGE',
      messageId: applied.receipt.applied!.messageId,
    });
    expect(taskRead(e, selected).id).toBe(selected.document.id);
    expect(taskRead(e, primary).id).toBe(primary.document.id);
    expect(e.knowledge.grant(e.taskId)).toMatchObject({
      state: 'ACTIVE',
      collectionId: primary.summary.id,
      generationHash: primary.summary.generationHash,
      authorizationVersion: after.view.task.authorizationVersion,
    });
  });
  it('keeps attachments and the run policy on a queue edit without granting premature access', () => {
    const e = setup();
    const selected = e.prepared('queued-edit');
    const original = submit(e, 'QUEUE', 'First draft', [selected.selection], { maxSteps: 2 });
    e.engine.userSubmitMessage(original);
    const replacementId = randomUUID();
    const edit = e.engine.userInboxEditQueue({
      taskId: e.taskId,
      expectedOrder: [original.submissionId],
      action: {
        kind: 'REPLACE',
        submissionId: original.submissionId,
        replacementId,
        message: 'Updated draft',
      },
    });
    expect(edit.pending[0]).toMatchObject({ submissionId: replacementId, attachmentCount: 1 });
    expect(associations(e)).toEqual([]);
    expect(
      e.engine.userSubmissionGet({
        taskId: e.taskId,
        submissionId: replacementId,
        includeQueuedText: true,
      }),
    ).toMatchObject({
      queuedText: 'Updated draft',
      receipt: { attachments: [selected.selection], runPolicy: { maxSteps: 2 }, status: 'QUEUED' },
    });
    expect(e.engine.userInboxApply({ taskId: e.taskId })?.receipt.status).toBe('APPLIED');
    expect(associations(e)).toHaveLength(1);
    expect(e.engine.userInboxApply({ taskId: e.taskId })).toBeNull();
  });
  it('keeps queued material out of old input then applies Q1/Q2/Q3 along exact predecessor authorization and materials hashes', () => {
    const e = setup(),
      primary = e.prepared('primary-chain'),
      a = e.prepared('q1'),
      b = e.prepared('q2');
    bind(e, primary);
    start(e);
    const before = current(e),
      auth = before.view.task.authorizationVersion,
      beforeHash = e.materials().materialsHash(e.taskId);
    const q1 = submit(e, 'QUEUE', '', [a.selection]),
      q2 = submit(e, 'QUEUE', 'Use the second explicit source.', [b.selection]),
      q3 = submit(e, 'QUEUE', 'Continue with both attached originals.');
    for (const q of [q1, q2, q3])
      expect(e.engine.userSubmitMessage(q).receipt.status).toBe('QUEUED');
    expect(current(e).view.task.inputVersion).toBe(before.view.task.inputVersion);
    expect(current(e).view.task.authorizationVersion).toBe(auth);
    expect(e.materials().materialsHash(e.taskId)).toBe(beforeHash);
    expect(associations(e)).toEqual([]);
    expect(() => taskRead(e, a, auth)).toThrow();
    expect(() => taskRead(e, b, auth)).toThrow();
    expect(taskRead(e, primary, auth).id).toBe(primary.document.id);
    const first = e.engine.userInboxApply({ taskId: e.taskId })!;
    expect(first.receipt.status).toBe('APPLIED');
    expect(first.receipt.predecessorId).toBeNull();
    expect(first.receipt.applied!.authorizationVersion).toBe(auth + 1);
    expect(first.receipt.applied!.materialsHash).toBe(e.materials().materialsHash(e.taskId));
    expect(first.receipt.applied!.materialsHash).not.toBe(beforeHash);
    const firstHash = first.receipt.applied!.materialsHash;
    const second = e.engine.userInboxApply({ taskId: e.taskId })!;
    expect(second.receipt.status).toBe('APPLIED');
    expect(second.receipt.predecessorId).toBe(q1.submissionId);
    expect(second.receipt.applied!.authorizationVersion).toBe(auth + 2);
    expect(second.receipt.applied!.materialsHash).toBe(e.materials().materialsHash(e.taskId));
    expect(second.receipt.applied!.materialsHash).not.toBe(firstHash);
    const third = e.engine.userInboxApply({ taskId: e.taskId })!;
    expect(third.receipt.status).toBe('APPLIED');
    expect(third.receipt.predecessorId).toBe(q2.submissionId);
    expect(third.receipt.applied!.authorizationVersion).toBe(auth + 2);
    expect(third.receipt.applied!.materialsHash).toBe(second.receipt.applied!.materialsHash);
    expect(current(e).view.task.inputVersion).toBe(before.view.task.inputVersion + 3);
    expect(current(e).totalMessages).toBe(3);
    expect(associations(e)).toHaveLength(2);
    for (const source of [primary, a, b]) expect(taskRead(e, source).id).toBe(source.document.id);
    expect(e.knowledge.grant(e.taskId)).toMatchObject({
      collectionId: primary.summary.id,
      generationHash: primary.summary.generationHash,
      state: 'ACTIVE',
    });
    for (const q of [q1, q2, q3])
      expect(e.engine.userSubmitMessage(q).receipt.status).toBe('APPLIED');
    expect(current(e).totalMessages).toBe(3);
    expect(associations(e)).toHaveLength(2);
    expect(current(e).view.budget.spent).toBe(0);
  });
  it.each(['attachment-revoke', 'primary-revoke', 'primary-rebind'] as const)(
    'rejects queued successors after explicit %s instead of borrowing an earlier materials transition',
    (change) => {
      const e = setup(),
        primary = e.prepared('primary-change'),
        a = e.prepared('earlier'),
        b = e.prepared('later'),
        replacement = e.prepared('replacement');
      bind(e, primary);
      start(e);
      const q1 = submit(e, 'QUEUE', 'First source.', [a.selection]),
        q2 = submit(e, 'QUEUE', 'Queued successor.', [b.selection]);
      e.engine.userSubmitMessage(q1);
      e.engine.userSubmitMessage(q2);
      expect(e.engine.userInboxApply({ taskId: e.taskId })!.receipt.status).toBe('APPLIED');
      const value = current(e);
      if (change === 'attachment-revoke')
        e.engine.userRevokeAttachment({
          taskId: e.taskId,
          associationId: associations(e)[0]!.id,
          expectedRevision: value.view.task.revision,
          expectedAuthorizationVersion: value.view.task.authorizationVersion,
        });
      else if (change === 'primary-revoke')
        e.engine.userRevokeKnowledge({
          taskId: e.taskId,
          expectedRevision: value.view.task.revision,
          expectedAuthorizationVersion: value.view.task.authorizationVersion,
        });
      else bind(e, replacement);
      const afterChange = current(e),
        result = e.engine.userInboxApply({ taskId: e.taskId });
      expect(result!.receipt.status).toBe('REJECTED');
      expect(result!.receipt.reason).toBe('SUBMISSION_AUTHORITY_CHANGED');
      expect(current(e).view.task).toEqual(afterChange.view.task);
      expect(current(e).totalMessages).toBe(1);
      expect(associations(e)).toHaveLength(1);
      expect(() => taskRead(e, b)).toThrow();
    },
  );
  it('INTERRUPT supersedes the older queued attachments without granting them, then only applies its own selection', () => {
    const e = setup(),
      older = e.prepared('obsolete'),
      replacement = e.prepared('interrupt');
    start(e);
    const q1 = submit(e, 'QUEUE', 'Must never become visible.', [older.selection]);
    e.engine.userSubmitMessage(q1);
    const interrupt = submit(e, 'INTERRUPT', '', [replacement.selection]);
    expect(e.engine.userSubmitMessage(interrupt).receipt.status).toBe('QUEUED');
    expect(
      e.engine.userSubmissionGet({ taskId: e.taskId, submissionId: q1.submissionId })!.receipt,
    ).toMatchObject({ status: 'REJECTED', reason: 'SUPERSEDED_BY_INTERRUPT' });
    expect(associations(e)).toEqual([]);
    expect(() => taskRead(e, older)).toThrow();
    const applied = e.engine.userInboxApply({ taskId: e.taskId })!;
    expect(applied.receipt.status).toBe('APPLIED');
    expect(applied.receipt.submissionId).toBe(interrupt.submissionId);
    expect(current(e).totalMessages).toBe(1);
    expect(associations(e)).toHaveLength(1);
    expect(taskRead(e, replacement).id).toBe(replacement.document.id);
    expect(() => taskRead(e, older)).toThrow();
  });
  it('does not apply INTERRUPT attachments across DISPATCHED/UNKNOWN billing and retains the old root reserve/unknown bill', () => {
    const e = setup(),
      selected = e.prepared('unknown-boundary');
    start(e);
    const initial = current(e);
    const issued = e.engine.userNextTurn({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: initial.view.task.ownerEpoch,
      runId: initial.run!.id,
    });
    expect(issued.turn).not.toBeNull();
    e.engine.modelRelease({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: initial.view.task.ownerEpoch,
      operationId: issued.turn!.operationId,
    });
    const input = submit(e, 'INTERRUPT', 'Wait for exact old operation settlement.', [
      selected.selection,
    ]);
    e.engine.userSubmitMessage(input);
    expect(e.engine.userInboxApply({ taskId: e.taskId })).toBeNull();
    const value = current(e);
    e.engine.modelUnknown({
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: value.view.task.ownerEpoch,
      operationId: issued.turn!.operationId,
      reasonCode: 'NETWORK_FAILURE',
    });
    expect(e.engine.userInboxApply({ taskId: e.taskId })).toBeNull();
    expect(current(e).view.budget.unknown).toBe(10);
    expect(current(e).totalMessages).toBe(0);
    expect(associations(e)).toEqual([]);
    expect(() => taskRead(e, selected)).toThrow();
  });
  it.each([
    'manifest-missing',
    'manifest-corrupt',
    'original-missing',
    'original-corrupt',
  ] as const)(
    'revalidates %s at queue application and rolls back message/input/auth/grant effects',
    (failure) => {
      const e = setup(),
        primary = e.prepared('primary-corruption'),
        selected = e.prepared('queued-corruption');
      bind(e, primary);
      start(e);
      const input = submit(e, 'QUEUE', 'No half message or half material grant.', [
        selected.selection,
      ]);
      expect(e.engine.userSubmitMessage(input).receipt.status).toBe('QUEUED');
      const before = current(e),
        beforeGrant = e.knowledge.grant(e.taskId),
        beforeMaterials = e.materials().materialsHash(e.taskId);
      const target = e.artifacts.pathFor(
        failure.startsWith('manifest') ? selected.selection.manifestHash : selected.bytes.hash,
      );
      if (failure.endsWith('missing')) unlinkSync(target);
      else writeFileSync(target, Buffer.from('corrupt immutable bytes'));
      const rejected = e.engine.userInboxApply({ taskId: e.taskId })!;
      expect(rejected.receipt.status).toBe('REJECTED');
      const after = current(e);
      expect(after.totalMessages).toBe(0);
      expect(after.view.task).toEqual(before.view.task);
      expect(after.state).toEqual(before.state);
      expect(after.run).toEqual(before.run);
      expect(after.view.budget).toEqual(before.view.budget);
      expect(associations(e)).toEqual([]);
      expect(e.knowledge.grant(e.taskId)).toEqual(beforeGrant);
      expect(e.materials().materialsHash(e.taskId)).toBe(beforeMaterials);
      expect(taskRead(e, primary).id).toBe(primary.document.id);
      expect(e.engine.userSubmitMessage(input).receipt).toEqual(rejected.receipt);
    },
  );
  it('rolls attachment-only ADVANCE back atomically when the existing root budget cannot authorize a run', () => {
    const e = setup(true, 0),
      selected = e.prepared('zero-budget'),
      before = current(e),
      input = submit(e, 'ADVANCE', '', [selected.selection], { maxSteps: 1 });
    const result = e.engine.userSubmitMessage(input);
    expect(result.receipt.status).toBe('REJECTED');
    expect(result.receipt.reason).toBe('BUDGET_EXCEEDED');
    expect(current(e).totalMessages).toBe(0);
    expect(associations(e)).toEqual([]);
    expect(current(e).view.task).toEqual(before.view.task);
    expect(current(e).view.budget).toEqual(before.view.budget);
    expect(e.store.listRecords('user-run')).toEqual([]);
  });
});
