import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { branchFixture, addBranchProject, delegate } from './helpers/backend-branches.js';
import { KnowledgeAuthority } from '../packages/kernel/src/knowledge-state.js';
import { createAttachmentGenerations } from '../packages/knowledge/src/attachment-generation.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import { KnowledgeGenerationSchema } from '../packages/contracts/src/knowledge.js';
import type { UserWorkspace } from '../packages/contracts/src/user-task.js';

const fixtures: ReturnType<typeof branchFixture>[] = [];
function setup() {
  const e = branchFixture();
  fixtures.push(e);
  return e;
}
afterEach(() => fixtures.splice(0).forEach((e) => e.close()));
function privateScope(e: ReturnType<typeof setup>) {
  const knowledge = new KnowledgeAuthority(e.store, e.artifacts);
  const sources = ['authorized private text', 'ungranted sibling secret'].map((text, index) => {
    const original = e.artifacts.put(text);
    return {
      index,
      id: 'source-' + index,
      fileName: index + '.txt',
      documentPath: index + '.txt',
      kind: 'TEXT' as const,
      failed: false,
      originalHash: original.hash,
      originalSize: original.size,
    };
  });
  const summary = createAttachmentGenerations(
    e.directory,
    'branch-source-' + randomUUID(),
    sources,
  )[0]!;
  knowledge.register({ summary, catalog: getExpectedKnowledgeCatalog() });
  const docs = KnowledgeGenerationSchema.parse(
    JSON.parse(e.artifacts.read(summary.generationHash).toString('utf8')),
  ).documents;
  const parent = e.engine.view(e.taskId).task;
  parent.allowedCapabilities.push('knowledge.search', 'knowledge.read');
  e.store.putRecord('task', parent.id, parent);
  e.store.putRecord('inherited-knowledge', parent.id, {
    taskId: parent.id,
    authorizationVersion: parent.authorizationVersion,
    bindings: [
      {
        collectionId: summary.id,
        generationHash: summary.generationHash,
        catalogHash: getExpectedKnowledgeCatalog().catalogHash,
        documentIds: [docs[0]!.id],
      },
    ],
  });
  const read = (taskId: string, documentId: string) =>
    knowledge.document({
      collectionId: summary.id,
      generationHash: summary.generationHash,
      documentId,
      scope: {
        kind: 'TASK',
        taskId,
        expectedAuthorizationVersion: e.engine.view(taskId).task.authorizationVersion,
      },
    });
  return { knowledge, docs, read };
}
describe('source inheritance never widens the original document scope', () => {
  it('lets the delegate read only the authorized private document and denies it after parent cancellation', () => {
    const e = setup(),
      scope = privateScope(e);
    e.start();
    e.settle(e.issue(), delegate());
    const child = e.release().subagent!;
    const prompt = e.issue(child.childTaskId).execution!.request.prompt;
    const packet = JSON.parse(
      prompt.split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET')[0]!,
    );
    expect(packet.knowledgeMaterials.items.map((row: any) => row.documentId)).toEqual([
      scope.docs[0]!.id,
    ]);
    expect(JSON.stringify(packet.knowledgeMaterials)).not.toContain(scope.docs[1]!.id);
    expect(scope.read(child.childTaskId, scope.docs[0]!.id).id).toBe(scope.docs[0]!.id);
    expect(() => scope.read(child.childTaskId, scope.docs[1]!.id)).toThrow(
      /outside the authorized scope/,
    );
    e.cancel();
    expect(scope.knowledge.authorizedBindings(child.childTaskId)).toEqual([]);
    expect(() => scope.read(child.childTaskId, scope.docs[0]!.id)).toThrow(/no longer has/);
  });
  it('keeps the fork mask independent of parent cancellation and excludes the ungranted sibling', () => {
    const e = setup(),
      scope = privateScope(e);
    const fork = e.engine.userFork({
      requestId: 'private-fork',
      taskId: e.taskId,
      forkTaskId: 'private-child',
      expectedRevision: e.engine.view(e.taskId).task.revision,
      throughSequence: 0,
      budgetLimit: 100,
    });
    e.cancel();
    expect(scope.read(fork.view.task.id, scope.docs[0]!.id).id).toBe(scope.docs[0]!.id);
    expect(() => scope.read(fork.view.task.id, scope.docs[1]!.id)).toThrow(
      /outside the authorized scope/,
    );
    expect(scope.knowledge.authorizedBindings(fork.view.task.id)[0]!.documentIds).toEqual([
      scope.docs[0]!.id,
    ]);
  });
  it('freezes the active workspace revision as a read-only project without inheriting the live directory', () => {
    const e = setup();
    addBranchProject(e);
    e.engine.userEnableWorkspace({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
    });
    const workspace = e.store.getRecord<UserWorkspace>('user-workspace', e.taskId)!;
    const revision = JSON.parse(e.artifacts.read(workspace.revisionHash).toString('utf8'));
    const result = e.engine.userFork({
      requestId: 'workspace-fork',
      taskId: e.taskId,
      forkTaskId: 'snapshot-fork',
      expectedRevision: e.engine.view(e.taskId).task.revision,
      throughSequence: 0,
      budgetLimit: 100,
    });
    const child = e.current(result.view.task.id);
    expect(child.projectSnapshot?.manifestHash).toBe(revision.project.manifestHash);
    expect(child.workspace).toBeNull();
    expect(child.view.task.allowedCapabilities).not.toContain('workspace.edit');
    expect(e.store.getRecord('user-workspace', e.taskId)).toEqual(workspace);
  });
});
