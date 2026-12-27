import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { addBranchProject, branchFixture, proposal } from './helpers/backend-branches.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { KnowledgeGenerationSchema } from '../packages/contracts/src/knowledge.js';
import { KnowledgeAuthority } from '../packages/kernel/src/knowledge-state.js';
import { AttachmentIntakeAuthority } from '../packages/kernel/src/attachment-intake-state.js';
import { createAttachmentGenerations } from '../packages/knowledge/src/attachment-generation.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import type { ReleasedToolClient } from '../packages/kernel/src/released-tool.js';
import { planArtifactRetention } from '../packages/kernel/src/artifact-retention.js';
import { collectArtifacts } from '../packages/kernel/src/artifact-collection.js';
import { RuntimeAuthority } from '../packages/kernel/src/runtime-state.js';
import {
  userRecordRetentionPolicy,
  userArtifactRetentionPolicy,
  userEventRetentionPolicy,
  userReceiptValueRetentionPolicy,
} from '../packages/kernel/src/retention-user-policy.js';
import { Engine, type ModelResultFacts } from '../packages/kernel/src/engine.js';
import { Store, ArtifactStore } from '../packages/storage/src/index.js';

// The native MCP server is an executable build artifact; retention and every authority below use current source.
const { prepareReleasedTool, settleReleasedTool } = (await import(
  new URL('../dist/packages/kernel/src/released-tool.js', import.meta.url).href
)) as typeof import('../packages/kernel/src/released-tool.js');

describe('ordinary task retention graph', () => {
  it.each([false, true])(
    'retains the file checklist across a recheck and an unverified delivery (native %s)',
    (native) => {
      const f = branchFixture(500, native, 'general', '请创建 first.md 和 second.md。');
      try {
        addBranchProject(f);
        f.engine.userEnableWorkspace({
          taskId: f.taskId,
          expectedRevision: f.engine.view(f.taskId).task.revision,
        });
        f.start();
        const first = f.issue();
        expect(first.execution!.request.prompt).toContain('"deliveryProgress"');
        f.settle(first, proposal('candidate', '已完成。'));
        expect(f.current().run!.state).toBe('ACTIVE');
        const second = f.issue();
        f.settle(second, proposal('candidate', '已完成。'));
        expect(f.current().run!.reason).toBe('FILE_DELIVERY_UNVERIFIED');
        const orphan = f.artifacts.put('orphan beside the retained delivery checklist');
        f.store.releaseOwner(f.owner.id, f.owner.epoch);
        const plan = planArtifactRetention(f.store, f.artifacts);
        expect(plan.blockers).toEqual([]);
        expect(plan.status).toBe('READY');
        expect(plan.retained.map((r) => r.hash)).toEqual(
          expect.arrayContaining([
            first.turn!.contextArtifactHash,
            second.turn!.contextArtifactHash,
          ]),
        );
        expect(plan.orphanCandidates).toContainEqual({ hash: orphan.hash, bytes: orphan.size });
        const context = JSON.parse(
          f.artifacts.read(first.turn!.contextArtifactHash).toString('utf8'),
        );
        const packet = JSON.parse(
          context.prompt.split('BEGIN_TASK_PACKET\n')[1].split('\nEND_TASK_PACKET')[0],
        );
        packet.deliveryProgress.targets[0].artifactHash = orphan.hash;
        expect(() => userArtifactRetentionPolicy('user-context', { ...context, packet })).toThrow(
          /artifactHash/,
        );
        const records = f.store
          .events(f.taskId)
          .filter((event) => event.type === 'UserProposalRecorded')
          .map((event) => event.payload as { detail: { fileDelivery?: string } });
        expect(records.map((event) => event.detail.fileDelivery)).toEqual([
          'RECHECK',
          'UNVERIFIED',
        ]);
        const record = records[1]!;
        expect(() =>
          userEventRetentionPolicy('UserProposalRecorded', {
            ...record,
            detail: { ...record.detail, fileDelivery: 'DELIVERED' },
          }),
        ).toThrow();
      } finally {
        f.artifacts.close();
        f.close();
      }
    },
  );

  it('closes actual attachment preparation, inbox, two MCP knowledge calls and historical model/tool receipts', async () => {
    const f = branchFixture(2000);
    const backupRoot = mkdtempSync(join(tmpdir(), 'horae-retention-user-'));
    try {
      new RuntimeAuthority(f.store, f.artifacts).create(f.taskId, 'SINGLE');
      const knowledge = new KnowledgeAuthority(f.store, f.artifacts);
      const originals = [
        'retention-token selected original α',
        'sibling original remains outside the selected document scope',
      ].map((text, index) => {
        const artifact = f.artifacts.put(text);
        return {
          index,
          id: `source-${index}`,
          fileName: `source-${index}.txt`,
          documentPath: `0${index + 1}/source-${index}.txt`,
          kind: 'TEXT' as const,
          failed: false,
          originalHash: artifact.hash,
          originalSize: artifact.size,
        };
      });
      const summary = createAttachmentGenerations(f.directory, randomUUID(), originals)[0]!;
      knowledge.register({ summary, catalog: getExpectedKnowledgeCatalog() });
      const generation = KnowledgeGenerationSchema.parse(
        JSON.parse(f.artifacts.read(summary.generationHash).toString('utf8')),
      );
      const intake = new AttachmentIntakeAuthority(f.store, f.artifacts, {
        ownerEpoch: f.owner.epoch,
        validateRegistration: (raw) => knowledge.validateRegistration(raw),
        resolveRegisteredDocument: (target) => knowledge.resolveRegisteredDocument(target),
      });
      const prepared = intake.fromRegistered({
        requestId: randomUUID(),
        documents: [
          {
            collectionId: summary.id,
            generationHash: summary.generationHash,
            documentId: generation.documents[0]!.id,
          },
        ],
      });
      const current = f.engine.userGet({ taskId: f.taskId })!;
      const submitted = f.engine.userSubmitMessage({
        taskId: f.taskId,
        submissionId: randomUUID(),
        intent: 'SAVE',
        message: 'Read the selected original only.',
        attachments: [
          {
            requestId: prepared.requestId,
            manifestHash: prepared.manifestHash,
            selectedItemIds: prepared.manifest!.items.map((item) => item.id).sort(),
          },
        ],
        expectedInputVersion: current.view.task.inputVersion,
        expectedContractVersion: current.view.task.contractVersion,
        expectedAuthorizationVersion: current.view.task.authorizationVersion,
        expectedOwnerEpoch: current.view.task.ownerEpoch,
        expectedRunId: current.state.runId,
      });
      expect(submitted.receipt.status).toBe('APPLIED');
      f.start(f.taskId, 4);
      const adapter = {
        putArtifact: async (value: string) => f.artifacts.put(value),
        view: async (taskId: string) => f.engine.view(taskId),
        request: async (method: string, input: unknown) => {
          if (method !== 'user.toolResult') throw Error('UNEXPECTED_TEST_RPC');
          return f.engine.userToolResult(input);
        },
      } as unknown as ReleasedToolClient;
      for (const name of ['knowledge.search', 'knowledge.read'] as const) {
        const call =
          name === 'knowledge.search'
            ? { name, arguments: { query: 'retention-token', cursor: 0, limit: 8 } }
            : {
                name,
                arguments: {
                  documentId: generation.documents[0]!.id,
                  offsetBytes: 0,
                  maxBytes: 4096,
                },
              };
        f.settle(f.issue(), {
          ...proposal('tool', 'Read the exact selected material.'),
          tool: call,
          knowledgeTarget: { collectionId: summary.id, generationHash: summary.generationHash },
        });
        const released = f.release();
        expect(released.released).toBe(true);
        const work = await prepareReleasedTool(adapter, f.directory, released);
        expect((work.result as { status: string }).status).toBe('OK');
        await settleReleasedTool(adapter, work);
      }
      f.settle(
        f.issue(),
        proposal(
          'candidate',
          'The selected source reports retention-token; source validity remains unverified.',
        ),
      );
      expect(f.engine.view(f.taskId).task).toMatchObject({ status: 'READY', stopReason: null });
      expect(f.engine.userGet({ taskId: f.taskId })!.run!.reason).toBe('DELIVERED');
      const requests = f.store.listRecords<{
        receiptArtifactHash: string;
        resultArtifactHash: string;
      }>('user-tool-request');
      expect(requests).toHaveLength(2);
      const orphan = f.artifacts.put('unreferenced control beside attachment and call history');
      f.store.releaseOwner(f.owner.id, f.owner.epoch);
      const plan = planArtifactRetention(f.store, f.artifacts);
      expect(plan.blockers).toEqual([]);
      expect(plan.status).toBe('READY');
      const retained = new Set(plan.retained.map((item) => item.hash));
      expect(retained.has(prepared.manifestHash!)).toBe(true);
      expect(retained.has(summary.generationHash)).toBe(true);
      for (const original of originals) expect(retained.has(original.originalHash)).toBe(true);
      for (const request of requests) {
        expect(retained.has(request.receiptArtifactHash)).toBe(true);
        expect(retained.has(request.resultArtifactHash)).toBe(true);
      }
      expect(plan.orphanCandidates).toContainEqual({ hash: orphan.hash, bytes: orphan.size });
      expect(canonicalJson(plan.blockers)).toBe('[]');
      const before = ['records', 'receipts', 'events', 'metadata'].map((table) =>
        f.store.db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all(),
      );
      f.artifacts.close();
      f.store.close();
      await collectArtifacts({
        dataDir: f.directory,
        expectedStamp: plan.stamp,
        backupDir: join(backupRoot, 'backup'),
      });
      const reopened = new Store(f.directory),
        artifacts = new ArtifactStore(f.directory);
      try {
        expect(
          ['records', 'receipts', 'events', 'metadata'].map((table) =>
            reopened.db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all(),
          ),
        ).toEqual(before);
        expect(artifacts.has(orphan.hash)).toBe(false);
        for (const hash of retained) expect(artifacts.read(hash)).toBeDefined();
        const owner = { id: randomUUID(), epoch: 0 };
        owner.epoch = reopened.claimOwner(owner.id, Date.now(), 60000);
        const engine = new Engine(reopened, artifacts, owner);
        engine.userAppend({
          taskId: f.taskId,
          expectedRevision: engine.view(f.taskId).task.revision,
          message:
            'Continue after actual GC with the selected attachment and historical source evidence.',
        });
        expect(engine.userGet({ taskId: f.taskId })!.messages.at(-1)?.role).toBe('user');
      } finally {
        artifacts.close();
        reopened.close();
      }
    } finally {
      f.artifacts.close();
      f.close();
      if (
        dirname(resolve(backupRoot)) !== resolve(tmpdir()) ||
        !basename(backupRoot).startsWith('horae-retention-user-')
      )
        throw Error('UNSAFE_TEST_CLEANUP');
      rmSync(backupRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 60000);
  it('rejects missing mandatory roots, unknown fields and unsupported artifact versions', () => {
    expect(() =>
      userRecordRetentionPolicy('prepared-attachment', 'missing', { requestId: 'missing' }),
    ).toThrow('MISSING_REQUIRED_FIELD');
    expect(() =>
      userRecordRetentionPolicy('prepared-attachment', 'missing', {
        requestId: 'missing',
        manifestHash: null,
      }),
    ).toThrow('INVALID_ARTIFACT_REFERENCE');
    expect(() =>
      userRecordRetentionPolicy('prepared-attachment', 'missing', {
        requestId: 'missing',
        manifestHash: 'a'.repeat(64),
        futureRoot: 'b'.repeat(64),
      }),
    ).toThrow('UNSUPPORTED_FIELD');
    expect(() =>
      userArtifactRetentionPolicy('task-memory-version', { schemaVersion: 3 }),
    ).toThrow();
    expect(userRecordRetentionPolicy('future-user-kind', 'unknown', {})).toBeUndefined();
  });
  it('retains actual source-bound task memory and the returned runtime-learning source detail', () => {
    const f = branchFixture(2000);
    try {
      new RuntimeAuthority(f.store, f.artifacts).create(f.taskId, 'SINGLE');
      f.engine.userAppend({
        taskId: f.taskId,
        expectedRevision: f.engine.view(f.taskId).task.revision,
        message: 'Original task observation: source-bound memory must retain its source.',
      });
      f.start(f.taskId, 2);
      const issued = f.issue();
      const view = f.store.getRecord<{
        sources: Array<{ id: string; kind: string; artifactHash: string }>;
      }>('runtime-context-view', issued.execution!.operationId)!;
      const source = view.sources.find((row) => row.kind === 'message')!;
      expect(source).toBeDefined();
      f.settle(issued, {
        ...proposal('candidate', 'Remember only the source-bound observation.'),
        memoryUpdates: [
          {
            key: 'original-observation',
            expectedVersion: null,
            content: 'The source supplied this observation.',
            sources: [{ id: source.id, artifactHash: source.artifactHash }],
            disposition: 'REMEMBER',
          },
        ],
      });
      const memory = f.store.listRecords<{ id: string; version: string }>('task-memory')[0]!;
      expect(memory).toBeDefined();
      const detail = f.engine.userMemoryControl({
        taskId: f.taskId,
        expectedRevision: f.engine.view(f.taskId).task.revision,
        action: {
          kind: 'READ_SOURCE',
          memoryId: memory.id,
          memoryVersion: memory.version,
          sourceIndex: 0,
          offsetBytes: 0,
          maxBytes: 4096,
        },
      });
      expect(detail.sourceDetail?.content).toContain('Original task observation');
      const retained = userReceiptValueRetentionPolicy(detail)!;
      expect(retained.blockers).toEqual([]);
      expect(retained.snapshots?.some((row) => row.kind === 'task-memory')).toBe(true);
      expect(retained.edges.some((row) => row.hash === source.artifactHash)).toBe(true);
      f.store.putReceipt('trusted-runtime-learning-result', 'a'.repeat(64), detail);
      f.store.releaseOwner(f.owner.id, f.owner.epoch);
      const plan = planArtifactRetention(f.store, f.artifacts);
      expect(plan.blockers).toEqual([]);
      expect(plan.status).toBe('READY');
      expect(plan.retained.some((row) => row.hash === memory.version)).toBe(true);
    } finally {
      f.artifacts.close();
      f.close();
    }
  });
  it('blocks UNKNOWN across a real close/reopen, retains the old admission and closes its historical receipt after settlement', () => {
    const f = branchFixture(2000);
    let reopened: Store | undefined, artifacts: ArtifactStore | undefined;
    try {
      f.start(f.taskId, 2);
      const first = f.issue();
      f.settle(first, proposal('progress', 'A fully billed first observation.'));
      const prior = f.store.getRecord<ModelResultFacts>(
        'model-result',
        first.execution!.operationId,
      )!;
      const pending = f.issue();
      f.engine.modelRelease({
        id: randomUUID(),
        taskId: f.taskId,
        ownerEpoch: f.engine.view(f.taskId).task.ownerEpoch,
        operationId: pending.execution!.operationId,
      });
      const candidate = f.artifacts.put(
          canonicalJson(proposal('candidate', 'Recovered the original dispatched attempt.')),
        ),
        stream = f.artifacts.put('historical response received after restart');
      f.store.releaseOwner(f.owner.id, f.owner.epoch);
      f.artifacts.close();
      f.store.close();
      reopened = new Store(f.directory);
      artifacts = new ArtifactStore(f.directory);
      const owner = { id: randomUUID(), epoch: 0 };
      owner.epoch = reopened.claimOwner(owner.id, Date.now(), 60000);
      const engine = new Engine(reopened, artifacts, owner);
      engine.recoverUserRuns();
      expect(
        engine.view(f.taskId).operations.find((op) => op.id === pending.execution!.operationId)
          ?.status,
      ).toBe('UNKNOWN');
      const blocked = planArtifactRetention(reopened, artifacts);
      expect(blocked.status).toBe('BLOCKED');
      expect(
        blocked.blockers.some(
          (item) => item.code.includes('UNSETTLED') || item.detail?.includes('UNSETTLED'),
        ),
      ).toBe(true);
      engine.modelResult(
        {
          id: randomUUID(),
          taskId: f.taskId,
          ownerEpoch: engine.view(f.taskId).task.ownerEpoch,
          operationId: pending.execution!.operationId,
          streamArtifactHash: stream.hash,
          candidateArtifactHash: candidate.hash,
        },
        {
          ...prior,
          candidateArtifactHash: candidate.hash,
          responseArtifactHash: candidate.hash,
          streamArtifactHash: stream.hash,
        },
      );
      expect(engine.view(f.taskId).budget).toMatchObject({ spent: 20, unknown: 0, reserved: 0 });
      expect(reopened.listRecords('model-execution')).toHaveLength(2);
      reopened.releaseOwner(owner.id, owner.epoch);
      const plan = planArtifactRetention(reopened, artifacts);
      expect(plan.blockers).toEqual([]);
      expect(plan.status).toBe('READY');
      expect(
        plan.retained.some((item) => item.hash === pending.execution!.requestArtifactHash),
      ).toBe(true);
      expect(plan.retained.some((item) => item.hash === candidate.hash)).toBe(true);
    } finally {
      artifacts?.close();
      reopened?.close();
      f.artifacts.close();
      f.close();
    }
  });
  it('uses the actor parse ladder for fenced proposals and blocks a missing disclosed review original', () => {
    const f = branchFixture(2000);
    try {
      f.start(f.taskId, 2);
      const first = f.issue();
      f.settle(first, proposal('progress', 'First real billed turn.'));
      const prior = f.store.getRecord<ModelResultFacts>(
        'model-result',
        first.execution!.operationId,
      )!;
      const pending = f.issue(),
        missing = '9'.repeat(64);
      const envelope = {
        ...proposal('review', 'A fenced but valid proposal.'),
        review: { candidateTurnId: first.turn!.id, candidateArtifactHash: missing, findings: [] },
      };
      const candidate = f.artifacts.put('```json\n' + canonicalJson(envelope) + '\n```'),
        stream = f.artifacts.put('fenced actual provider output');
      f.engine.modelRelease({
        id: randomUUID(),
        taskId: f.taskId,
        ownerEpoch: f.engine.view(f.taskId).task.ownerEpoch,
        operationId: pending.execution!.operationId,
      });
      f.engine.modelResult(
        {
          id: randomUUID(),
          taskId: f.taskId,
          ownerEpoch: f.engine.view(f.taskId).task.ownerEpoch,
          operationId: pending.execution!.operationId,
          streamArtifactHash: stream.hash,
          candidateArtifactHash: candidate.hash,
        },
        {
          ...prior,
          candidateArtifactHash: candidate.hash,
          responseArtifactHash: candidate.hash,
          streamArtifactHash: stream.hash,
        },
      );
      expect(
        f.store.getRecord<{ proposalKind: string }>('user-turn', pending.turn!.id)?.proposalKind,
      ).toBeNull();
      expect(f.current().messages.at(-1)).toMatchObject({
        kind: 'answer',
        excerpt: envelope.message,
      });
      f.store.releaseOwner(f.owner.id, f.owner.epoch);
      const plan = planArtifactRetention(f.store, f.artifacts);
      expect(plan.status).toBe('BLOCKED');
      expect(plan.blockers.some((item) => item.root === `artifact:${missing}`)).toBe(true);
    } finally {
      f.artifacts.close();
      f.close();
    }
  });
});
