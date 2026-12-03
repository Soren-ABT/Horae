import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import type { ProjectSnapshotSummary } from '../packages/contracts/src/project.js';
import type { UserNextTurnResult, WorkProposal } from '../packages/contracts/src/user-task.js';
import { expectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import {
  createKnowledgeGeneration,
  loadKnowledgeGeneration,
} from '../packages/knowledge/src/corpus.js';
import { freezeDialogueHistory } from '../packages/kernel/src/reasoning-dialogue-context.js';
import {
  assertPublishedDialogueGrants,
  dialogueGrantChecker,
} from '../packages/kernel/src/reasoning-dialogue-grants.js';
import { openStore } from '../packages/storage/src/index.js';
import { addBranchProject, branchFixture } from './helpers/backend-branches.js';
import { replayRouting, replaySpeech } from './helpers/discussion-replay.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
afterEach(() => fixtures.splice(0).forEach((f) => f.close()));
type Fixture = ReturnType<typeof branchFixture>;
type Grant = 'workspace' | 'knowledge' | 'attachment' | 'project-image';
const privateBody = 'The current calibration value is 7.561.';
const jpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==',
  'base64',
);

// Exercise grant changes independently of the task-wide authorization counter.
function revokeGrant(f: Fixture, kind: string, id = f.taskId) {
  const grant = f.store.getRecord<Record<string, unknown>>(kind, id)!;
  expect(grant.state).toBe('ACTIVE');
  f.store.putRecord(kind, id, { ...grant, state: 'REVOKED' });
}

function sourceGrant(f: Fixture, grant: Grant) {
  const name = grant === 'project-image' ? 'calibration-plate.jpg' : 'calibration-secret.txt';
  addBranchProject(f, { [name]: grant === 'project-image' ? jpeg : privateBody });
  const mutations = () => ({ taskId: f.taskId, expectedRevision: f.current().view.task.revision });
  if (grant === 'project-image')
    return { name, revoke: () => revokeGrant(f, 'user-project-grant') };
  if (grant === 'workspace') {
    f.engine.userEnableWorkspace(mutations());
    return { name, revoke: () => revokeGrant(f, 'user-workspace') };
  }
  const project = f.store.getRecord<ProjectSnapshotSummary>('project-snapshot', 'source')!;
  const collection = createKnowledgeGeneration(f.directory, project, { id: 'lab', label: 'Lab' });
  const catalog = expectedKnowledgeCatalog();
  f.engine.knowledgeRegister({ summary: collection, catalog });
  revokeGrant(f, 'user-project-grant');
  if (grant === 'knowledge') {
    f.engine.userBindKnowledge({
      ...mutations(),
      collectionId: collection.id,
      generationHash: collection.generationHash,
    });
    return { name, revoke: () => revokeGrant(f, 'user-knowledge-grant') };
  }
  const document = loadKnowledgeGeneration(f.directory, collection.generationHash).documents.find(
    (d) => d.path === name,
  )!;
  const binding = {
    collectionId: collection.id,
    generationHash: collection.generationHash,
    catalogHash: catalog.catalogHash,
  };
  const requestId = randomUUID(),
    manifestHash = f.artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'message-attachment-manifest',
        requestId,
        createdAt: collection.createdAt,
        items: [
          {
            id: 'plate',
            fileName: name,
            originalHash: document.artifactHash,
            originalSize: document.size,
            binding,
            document,
          },
        ],
        failedItems: [],
      }),
    ).hash;
  f.store.putRecord('prepared-attachment', requestId, { requestId, manifestHash });
  f.engine.userAttachRoot(f.taskId, [{ requestId, manifestHash, selectedItemIds: ['plate'] }]);
  const [link] = f.engine.userAttachmentsGet({ taskId: f.taskId, offset: 0, limit: 10 }).items;
  return { name, revoke: () => revokeGrant(f, 'task-attachment', link!.id) };
}

it.each([
  ['MAIN', 'workspace', 'AFTER_RECALL'],
  ['A', 'knowledge', 'AFTER_RECALL'],
  ['MAIN', 'attachment', 'AFTER_RECALL'],
  ['A', 'project-image', 'AFTER_RECALL'],
  ['MAIN', 'workspace', 'BEFORE_RELEASE'],
  ['A', 'project-image', 'BEFORE_RELEASE'],
  ['B', 'workspace', 'DIRECTORY'],
  ['A', 'knowledge', 'IN_FLIGHT'],
  ['A', 'workspace', 'REPORT'],
  ['A', 'knowledge', 'REPORT_IN_FLIGHT'],
  ['A', 'knowledge', 'UNATTRIBUTED_REPORT'],
  ['A', 'workspace', 'UNATTRIBUTED_PEER'],
  ['A', 'workspace', 'DIRECTORY_NAME_PEER'],
  ['A', 'knowledge', 'UNEXPOSED'],
] as const)('rechecks %s %s access when the grant changes at %s', (seat, grant, when) => {
  const f = branchFixture(600);
  fixtures.push(f);
  const { name, revoke } = sourceGrant(f, grant);
  const task = f.current().view.task;
  const snapshot = freezeDialogueHistory(f.store, f.artifacts, task);
  const source = [...snapshot.entries, ...snapshot.materials].find(
    (entry) => entry.label === name,
  )!;
  expect(source.artifactHash).toBeTruthy();
  const model = {
    connectionId: f.input.connectionId,
    connectionRevision: f.input.connectionRevision,
    maxOutputTokens: f.input.maxOutputTokens,
    priceProfile: { ...f.input.priceProfile, id: 'vision', requestShape: 'vision-text-v1' },
  };
  f.engine.userReasoningStart({
    taskId: f.taskId,
    workUnitId: 'grant-test',
    expectedRevision: task.revision,
    expectedOwnerEpoch: task.ownerEpoch,
    expectedRunId: null,
    question: 'Evaluate the available calibration evidence.',
    maxCalls: 15,
    runPolicy: { maxSteps: 20 },
    execution: {
      kind: 'BILATERAL_DIALOGUE',
      maxDiscussionRounds: 2,
      ...(grant === 'project-image' ? { a: model, b: model } : {}),
    },
  });
  const send = (t: UserNextTurnResult, answer: unknown) => f.settle(t, answer as WorkProposal);
  const packet = (t: UserNextTurnResult) =>
    JSON.parse(t.execution!.request.prompt.split('\n').at(-1)!);
  const unit = () => f.engine.userReasoningGet({ taskId: task.id, workUnitId: 'grant-test' }).unit;
  const release = (t: UserNextTurnResult) =>
    f.engine.modelRelease({
      id: randomUUID(),
      taskId: task.id,
      ownerEpoch: task.ownerEpoch,
      operationId: t.execution!.operationId,
    });
  const cancelUnreleased = (t: UserNextTurnResult) => {
    const calls = unit().callsAllocated;
    revoke();
    const result = release(t);
    expect(result.released).toBe(false);
    expect(result.view.operations.find((op) => op.id === t.execution!.operationId)).toMatchObject({
      status: 'CANCELLED',
      actualCost: 0,
    });
    expect(unit()).toMatchObject({ state: 'ACTIVE', callsAllocated: calls - 1 });
    expect(release(t).released).toBe(false);
    expect(unit().callsAllocated).toBe(calls - 1);
  };
  if (seat !== 'MAIN') send(f.issue(), replayRouting('DIAGNOSE'));
  if (seat === 'B') {
    const a = f.issue();
    send(a, replaySpeech(packet(a), 'Review the boundary before deciding.'));
  }
  const first = f.issue();
  expect(first.turn!.reasoning!.dialogue).toMatchObject(
    seat === 'MAIN' ? { routing: true } : { seat },
  );
  const directory = { recall: { kind: 'history', query: name } };
  if (when === 'UNEXPOSED') {
    expect(first.execution!.request.prompt).not.toContain(source.id);
    revoke();
    expect(release(first).released).toBe(true);
    return;
  }
  send(first, directory);
  const indexed = f.issue();
  expect(packet(indexed).readPages[0].entries.map((entry: { id: string }) => entry.id)).toContain(
    source.id,
  );
  if (when === 'DIRECTORY') cancelUnreleased(indexed);
  else if (when === 'DIRECTORY_NAME_PEER') {
    send(indexed, replaySpeech(packet(indexed), name));
    const peer = f.issue();
    expect(peer.execution!.request.prompt).toContain(name);
    revoke();
    expect(release(peer).released).toBe(false);
    expect(unit()).toMatchObject({ state: 'STALE', reason: 'SOURCE_CHANGED' });
    return;
  } else {
    send(indexed, {
      recall: {
        kind: 'source',
        id: source.id,
        expectedArtifactHash: source.artifactHash,
        offsetBytes: 0,
        maxBytes: 1024,
      },
    });
    const original = f.issue();
    if (grant === 'project-image')
      expect(original.execution!.request.images?.[0]?.artifactHash).toBe(source.artifactHash);
    else expect(packet(original).readPages.at(-1).content).toBe(privateBody);
    if (when === 'BEFORE_RELEASE') cancelUnreleased(original);
    else if (when === 'IN_FLIGHT') {
      const calls = unit().callsAllocated;
      expect(release(original).released).toBe(true);
      revoke();
      const response = replaySpeech(packet(original), privateBody, [source.id]);
      const settled = f.finish(original, response as unknown as WorkProposal);
      expect(
        settled.operations.find((op) => op.id === original.execution!.operationId),
      ).toMatchObject({ actualCost: 10 });
      expect(unit().callsAllocated).toBe(calls);
      expect(JSON.stringify(unit().dialogue!.rounds)).not.toContain(privateBody);
    } else if (when === 'UNATTRIBUTED_PEER') {
      send(original, replaySpeech(packet(original), privateBody));
      const peer = f.issue();
      expect(peer.execution!.request.prompt).toContain(privateBody);
      revoke();
      expect(release(peer).released).toBe(false);
      expect(unit()).toMatchObject({ state: 'STALE', reason: 'SOURCE_CHANGED' });
      return;
    } else if (when === 'REPORT' || when === 'REPORT_IN_FLIGHT' || when === 'UNATTRIBUTED_REPORT') {
      send(
        original,
        replaySpeech(
          packet(original),
          privateBody,
          when === 'UNATTRIBUTED_REPORT' ? [] : [source.id],
        ),
      );
      for (let i = 0; i < 3; i++) {
        const next = f.issue();
        send(next, replaySpeech(packet(next), 'Serialize use of the exclusive resource.'));
      }
      expect(unit()).toMatchObject({
        state: 'RETURNED',
        dialogue: { outcome: { kind: 'CONVERGED' } },
      });
      const consumer = f.issue();
      expect(consumer.turn?.dialogueReportWorkUnitId).toBe('grant-test');
      expect(consumer.execution!.request.prompt).toContain(privateBody);
      if (when !== 'REPORT_IN_FLIGHT') {
        revoke();
        if (when === 'UNATTRIBUTED_REPORT') {
          const store = openStore(f.directory);
          try {
            expect(() =>
              assertPublishedDialogueGrants(dialogueGrantChecker(store, f.artifacts, task), unit()),
            ).toThrowError(/no longer available/);
          } finally {
            store.close();
          }
        }
        const reads = vi.spyOn(f.artifacts, 'read');
        try {
          expect(release(consumer).released).toBe(false);
          expect(
            reads.mock.calls.some(
              ([hash]) =>
                hash === original.turn!.contextArtifactHash || hash === source.artifactHash,
            ),
          ).toBe(false);
        } finally {
          reads.mockRestore();
        }
      } else {
        expect(release(consumer).released).toBe(true);
        const report = unit().dialogue!.outcome!;
        if (report.kind !== 'CONVERGED') throw Error('Expected a converged report');
        revoke();
        const delivered = f.finish(consumer, {
          version: 1,
          kind: 'candidate',
          message: privateBody,
          frontier: { summary: privateBody, nextSteps: [], unresolved: [] },
          dialogueUse: {
            workUnitId: 'grant-test',
            reportArtifactHash: unit().dialogue!.reportArtifactHash!,
            decision: 'USED',
            refs: report.report.accepted ?? [],
            reason: 'Apply the verified calibration.',
          },
        });
        expect(
          delivered.operations.find((op) => op.id === consumer.execution!.operationId),
        ).toMatchObject({ actualCost: 10 });
        const userMessages = f.store.recordsForTask<{ turnId?: string }>('user-message', task.id);
        expect(userMessages.some((m) => m.turnId === consumer.turn!.id)).toBe(false);
      }
      expect(unit()).toMatchObject({ state: 'STALE', reason: 'SOURCE_CHANGED' });
      expect(unit().dialogue!.deliveredTurnId).toBeUndefined();
      return;
    } else {
      send(original, directory);
      revoke();
    }
  }
  expect(f.current().view.task.authorizationVersion).toBe(task.authorizationVersion);
  const after = f.issue(),
    output = packet(after);
  expect(output.readPages).toEqual([]);
  expect(output.recallRequired).toBe('AUTHORIZATION_CHANGED');
  expect(output.history.materialCount).toBe(0);
  expect(output.history.entries.some((entry: { id: string }) => entry.id === source.id)).toBe(
    false,
  );
  expect(after.execution!.request.images).toBeUndefined();
  for (const stale of [name, source.id, source.artifactHash!, privateBody])
    expect(after.execution!.request.prompt).not.toContain(stale);
  const context = JSON.parse(f.artifacts.read(after.turn!.contextArtifactHash).toString('utf8'));
  expect(context.manifest.dialogueSources).not.toContain(source.id);
  send(after, directory);
  const current = packet(f.issue());
  expect(current.readPages.at(-1)).toMatchObject({ kind: 'history', total: 0, entries: [] });
  expect(current.recallRequired).toBeUndefined();
});
