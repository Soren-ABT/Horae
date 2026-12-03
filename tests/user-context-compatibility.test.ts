import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { buildUserContext, type UserContextSource } from '../packages/kernel/src/user-context.js';
import { originalUserContext } from './fixtures/user-context-reference.js';

const reference = originalUserContext();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function source(): UserContextSource {
  return {
    taskId: 'compat-task',
    turnId: 'turn-10',
    turnOrdinal: 10,
    mode: 'general',
    inputVersion: 2,
    contractVersion: 1,
    root: {
      goal: '保持原始条件。 Compare source facts and uncertainty.',
      hardConstraints: [{ id: 'truth', text: 'No invented evidence.' }],
      acceptanceCriteria: [{ id: 'review', text: 'Independent review remains required.' }],
    },
    messages: Array.from({ length: 7 }, (_, index) => ({
      id: `message-${index}`,
      sequence: index + 1,
      role: index === 1 ? 'user' : 'assistant',
      text: `Original ${index}: 中🙂 proof is still unresolved.`,
      artifactHash: hash(`registered-original-${index}`),
      inputVersion: 1,
      contractVersion: 1,
    })),
  };
}
const cases: Array<{ name: string; change(input: UserContextSource): void }> = [
  { name: 'root and navigation', change() {} },
  {
    name: 'relevant historical selection',
    change(input) {
      input.historySelector = 'RELEVANT';
      input.root.goal += ' Original 0';
    },
  },
  {
    name: 'explicit complete recall',
    change(input) {
      input.recallMessageIds = ['message-0', 'message-0'];
    },
  },
  {
    name: 'project native schema and required source',
    change(input) {
      input.project = {
        snapshotId: 'project',
        manifestHash: hash('manifest'),
        authorizationVersion: 2,
        state: 'ACTIVE',
        label: 'Project',
        capabilityManifestHash: hash('capability'),
        allowedTools: ['project.read'],
      };
      input.toolResults = [
        {
          requestId: 'read',
          name: 'project.read',
          status: 'OK',
          resultArtifactHash: hash('result'),
          inputVersion: 2,
          contractVersion: 1,
          authorizationVersion: 2,
          snapshotId: 'project',
          manifestHash: hash('manifest'),
          content: 'Exact source range 中🙂',
          required: true,
        },
      ];
    },
  },
  {
    name: 'scoped knowledge masks',
    change(input) {
      input.knowledgeBindings = [
        {
          collectionId: 'library',
          generationHash: hash('generation'),
          catalogHash: hash('catalog'),
          documentIds: [hash('document-a')],
        },
      ];
      input.knowledgeSources = {
        authorizationVersion: 2,
        capabilityManifestHash: hash('knowledge-capability'),
        allowedTools: ['knowledge.read'],
      };
    },
  },
  {
    name: 'manual reasoning original',
    change(input) {
      input.reasoning = {
        taskId: input.taskId,
        workUnitId: 'local',
        epoch: 1,
        sourceRunId: 'run',
        question: 'Inspect the unresolved case.',
        target: { kind: 'ROOT' },
        targetContent: null,
        inputVersion: 2,
        contractVersion: 1,
        authorizationVersion: 2,
        readOnly: true,
        frontier: null,
        candidate: null,
        checks: [],
        userMessages: [{ id: 'local-answer', text: '原始补充', artifactHash: hash('原始补充') }],
      };
    },
  },
  {
    name: 'AUTO no tools frame',
    change(input) {
      input.reasoning = {
        taskId: input.taskId,
        workUnitId: 'auto',
        epoch: 1,
        sourceRunId: 'run',
        origin: 'AUTO',
        question: 'Bounded diagnosis.',
        target: { kind: 'ROOT' },
        targetContent: null,
        inputVersion: 2,
        contractVersion: 1,
        authorizationVersion: 2,
        readOnly: true,
        frontier: null,
        candidate: null,
        checks: [],
      };
    },
  },
  {
    name: 'ULTRA commander',
    change(input) {
      input.cluster = { resourcePolicy: { version: 2 }, source: 'frozen-commander-fixture' };
    },
  },
  {
    name: 'full collaboration originals',
    change(input) {
      const candidate = '{"kind":"candidate","message":"A recorded proposal"}',
        review = '{"kind":"review","review":{"findings":[]}}';
      input.collaboration = {
        planId: 'paired-plan',
        revision: 1,
        generation: 1,
        phase: 'REVISE',
        round: 1,
        rounds: 1,
        inputVersion: 2,
        contractVersion: 1,
        authorizationVersion: 2,
        candidate: { turnId: 'candidate', artifactHash: hash(candidate), content: candidate },
        review: { turnId: 'review', artifactHash: hash(review), content: review },
      };
    },
  },
  {
    name: 'required context overflow',
    change(input) {
      input.root.goal = '必需原文🙂'.repeat(10000);
      input.maxBytes = 4096;
    },
  },
  {
    name: 'invalid current recall',
    change(input) {
      input.recallMessageIds = ['missing'];
    },
  },
  {
    name: 'duplicate message identity',
    change(input) {
      input.messages.push({ ...input.messages[0]!, sequence: 100 });
    },
  },
  {
    name: 'unpaired knowledge source',
    change(input) {
      input.knowledgeBindings = [];
    },
  },
];
function outcome(build: typeof buildUserContext, input: UserContextSource) {
  try {
    return { kind: 'built', value: build(input) };
  } catch (error) {
    return {
      kind: 'error',
      code: (error as { code?: string }).code ?? null,
      message: (error as Error).message,
    };
  }
}
describe('captured context compiler compatibility', () => {
  it('keeps two latest answers and breaks relevance ties by the newest source sequence', () => {
    const input = source();
    input.historySelector = 'RELEVANT';
    input.root.goal = 'alpha beta';
    input.messages[0]!.text = 'ALPHA beta';
    input.messages[2]!.text = 'Alpha BETA';
    input.messages.reverse();
    const current = buildUserContext(input);
    expect(current.manifest.includedMessageIds).toEqual([
      'message-1',
      'message-2',
      'message-5',
      'message-6',
    ]);
    expect(current).toEqual(reference(input));
  });
  it.each(cases)('preserves prompt bytes, manifest and failure identity: $name', ({ change }) => {
    const input = source();
    change(input);
    const before = canonicalJson(input);
    const expected = outcome(reference, input);
    expect(expected.kind).toBe(
      cases.findIndex((item) => item.change === change) < 9 ? 'built' : 'error',
    );
    expect(outcome(buildUserContext, input)).toEqual(expected);
    expect(canonicalJson(input)).toBe(before);
  });
});
