import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildUserContext, type UserContextSource } from '../packages/kernel/src/user-context.js';
import type { KnowledgeBinding } from '../packages/contracts/src/knowledge.js';
import type { KnowledgeMaterialsPage } from '../packages/contracts/src/attachments.js';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const documents = Array.from({ length: 4096 }, (_, i) => hash('private-document-' + i)).sort();
const binding: KnowledgeBinding = {
  collectionId: 'prepared-material',
  generationHash: hash('generation'),
  catalogHash: hash('catalog'),
  documentIds: documents,
};
const packet = (prompt: string) =>
  JSON.parse(prompt.split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET\n')[0]!);
function source(): UserContextSource {
  return {
    taskId: 'root-task',
    turnId: 'turn-1',
    turnOrdinal: 1,
    mode: 'research',
    inputVersion: 1,
    contractVersion: 1,
    root: {
      goal: 'Compare the supplied measurements without inventing evidence.',
      hardConstraints: [],
      acceptanceCriteria: [{ id: 'review', text: 'Keep unknown study validity explicit.' }],
    },
    messages: [],
    knowledgeBindings: [binding],
    knowledgeSources: {
      authorizationVersion: 2,
      capabilityManifestHash: hash('capabilities'),
      allowedTools: ['knowledge.search', 'knowledge.read'],
    },
    knowledgeMaterials: {
      version: 1,
      taskId: 'root-task',
      authorizationVersion: 2,
      catalogHash: hash('materials'),
      query: '',
      total: 4096,
      offset: 0,
      items: [
        {
          kind: 'ATTACHMENT',
          target: { collectionId: binding.collectionId, generationHash: binding.generationHash },
          associationId: hash('association'),
          itemId: 'file-1',
          fileName: 'observations.csv',
          documentId: documents[0]!,
          path: '01/observations.csv',
          title: 'Observed data',
          mediaType: 'text/plain',
          size: 200,
        },
      ],
      nextOffset: 1,
      assurance: 'authorized-metadata-not-read-evidence',
    },
  };
}
function observation(required = true): NonNullable<UserContextSource['toolResults']>[number] {
  const content = required ? 'Recorded source evidence' : 'x'.repeat(120000);
  return {
    requestId: required ? 'required-read' : 'earlier-read',
    name: 'knowledge.read',
    status: 'OK',
    resultArtifactHash: hash(content),
    inputVersion: 1,
    contractVersion: 1,
    authorizationVersion: 2,
    snapshotId: binding.collectionId,
    manifestHash: binding.generationHash,
    knowledge: binding,
    content,
    required,
  };
}
describe('bounded attachment context and document-scope projection', () => {
  it('advertises attachment-only tools and exact targets without serializing the full document mask', () => {
    const input = source(),
      built = buildUserContext(input),
      p = packet(built.prompt);
    expect(p.knowledgeAccess).toBeNull();
    expect(p.knowledgeSources.bindingCount).toBe(1);
    expect(p.knowledgeSources.bindingsHash).toMatch(/^[a-f0-9]{64}$/);
    expect(p.knowledgeMaterials).toEqual(input.knowledgeMaterials);
    expect(JSON.stringify(p.availableKnowledgeToolCallSchema)).toContain('knowledge.read');
    expect(JSON.stringify(p.availableKnowledgeTargetSchema)).toContain('collectionId');
    expect(JSON.stringify(p.availableKnowledgeRecallSchema)).toContain('expectedCatalogHash');
    expect(JSON.stringify(p)).not.toContain('documentIds');
    expect(built.prompt).not.toContain(documents.at(-1)!);
    expect(Buffer.byteLength(built.prompt)).toBeLessThan(30000);
    expect(input.knowledgeBindings![0]!.documentIds).toHaveLength(4096);
    expect(built.manifest.capabilityManifestHash).toBe(hash('capabilities'));
    expect(built.manifest.knowledgeMaterials?.catalogHash).toBe(hash('materials'));
  });
  it('masks included and omitted observation metadata while preserving the original content and internal source proof', () => {
    const input = source();
    input.toolResults = [observation(), observation(false)];
    const built = buildUserContext(input),
      p = packet(built.prompt);
    expect(p.projectToolObservations[0].knowledge).toMatchObject({
      collectionId: binding.collectionId,
      documentCount: 4096,
    });
    expect(p.projectToolObservations[0].knowledge).not.toHaveProperty('documentIds');
    expect(p.projectToolObservations[0].content).toBe('Recorded source evidence');
    expect(p.projectToolObservations[0].currentVersion).toBe(true);
    expect(p.omittedToolObservations[0].knowledge.documentCount).toBe(4096);
    expect(JSON.stringify(p)).not.toContain('documentIds');
    expect(built.manifest.toolSourceRefs[0]!.knowledge?.documentIds).toHaveLength(4096);
  });
  it('does not treat an old wider observation as current after the document scope shrinks', () => {
    const input = source();
    input.knowledgeBindings = [{ ...binding, documentIds: [documents[0]!] }];
    input.toolResults = [observation()];
    expect(() => buildUserContext(input)).toThrow('required tool observation');
    input.toolResults[0]!.required = false;
    expect(packet(buildUserContext(input).prompt).projectToolObservations[0].currentVersion).toBe(
      false,
    );
  });
  it.each(['task', 'authorization', 'document', 'target', 'cursor'] as const)(
    'rejects a %s material-page identity outside the frozen scope',
    (kind) => {
      const input = source(),
        page = input.knowledgeMaterials!;
      if (kind === 'task') page.taskId = 'other-task';
      if (kind === 'authorization') page.authorizationVersion = 3;
      if (kind === 'document')
        (
          page.items[0] as Extract<KnowledgeMaterialsPage['items'][number], { kind: 'ATTACHMENT' }>
        ).documentId = hash('not-selected');
      if (kind === 'target') page.items[0]!.target.collectionId = 'other-collection';
      if (kind === 'cursor') page.nextOffset = null;
      expect(() => buildUserContext(input)).toThrow('material page');
    },
  );
  it('keeps manual reasoning within the current material scope and excludes material directories from AUTO', () => {
    const input = source();
    input.reasoning = {
      taskId: input.taskId,
      workUnitId: 'unit-1',
      epoch: 1,
      sourceRunId: 'run-1',
      question: 'Check the data assumption.',
      target: { kind: 'ROOT' },
      targetContent: null,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 2,
      readOnly: true,
      frontier: null,
      candidate: null,
      checks: [],
    };
    expect(packet(buildUserContext(input).prompt).knowledgeMaterials.items).toHaveLength(1);
    input.reasoning.authorizationVersion = 3;
    expect(() => buildUserContext(input)).toThrow('frozen scopes');
    input.reasoning.authorizationVersion = 2;
    input.reasoning.origin = 'AUTO';
    input.knowledgeSources!.allowedTools = [];
    expect(() => buildUserContext(input)).toThrow('AUTO diagnostic');
    delete input.knowledgeSources;
    delete input.knowledgeBindings;
    delete input.knowledgeMaterials;
    const p = packet(buildUserContext(input).prompt);
    expect(p).not.toHaveProperty('knowledgeMaterials');
    expect(p).not.toHaveProperty('knowledgeSources');
    expect(p.availableKnowledgeToolCallSchema).toBeNull();
  });
  it('does not add a material directory or grants to legacy packets without material authority', () => {
    const input = source();
    delete input.knowledgeBindings;
    delete input.knowledgeSources;
    delete input.knowledgeMaterials;
    const p = packet(buildUserContext(input).prompt);
    expect(p.knowledgeAccess).toBeNull();
    expect(p).not.toHaveProperty('knowledgeSources');
    expect(p).not.toHaveProperty('knowledgeMaterials');
  });
});
