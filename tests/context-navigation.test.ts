import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import {
  CONTEXT_NAVIGATION_BYTES,
  CONTEXT_NAVIGATION_PREVIEW_BYTES,
  contextNavigationCard,
  type ContextNavigationCard,
} from '../packages/kernel/src/context-navigation.js';
import {
  buildUserContext,
  type UserContextMessage,
  type UserContextSource,
} from '../packages/kernel/src/user-context.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
function message(sequence: number, text: string, role: 'assistant' | 'user' = 'assistant') {
  return {
    id: `message-${sequence}`,
    sequence,
    role,
    text,
    // A registered original and its rendered text need not have identical bytes.
    artifactHash: hash(`original:${text}`),
    inputVersion: 1,
    contractVersion: 1,
  } satisfies UserContextMessage;
}
function source(): UserContextSource {
  return {
    taskId: 'navigation-task',
    turnId: 'turn-10',
    turnOrdinal: 10,
    mode: 'general',
    inputVersion: 2,
    contractVersion: 1,
    root: {
      goal: 'Continue the original problem. ' + 'Preserve the stated scope. '.repeat(80),
      hardConstraints: [{ id: 'scope', text: 'Keep assumption A and its unresolved boundary.' }],
      acceptanceCriteria: [{ id: 'review', text: 'Return a result for independent review.' }],
    },
    messages: [
      message(1, 'Counterexample: at x=0 the claimed bound fails. ' + '中🙂'.repeat(160)),
      message(2, 'Later route, still unverified.'),
      message(3, 'Check the nonzero domain.'),
      message(4, 'Return the remaining obligations.'),
      message(5, 'Keep the x=0 exception even if the route changes.', 'user'),
    ],
  };
}
interface Packet {
  rootAuthority: UserContextSource['root'];
  messages: Array<UserContextMessage & { currentVersion: boolean; authority: string }>;
  omittedAssistantMessages: Array<{ id: string; navigation?: ContextNavigationCard }>;
  omittedToolObservations: Array<{ requestId: string; navigation?: ContextNavigationCard }>;
  projectToolObservations: Array<{ requestId: string; content: string; currentVersion: boolean }>;
  historyPages: Record<'messages' | 'tools', { total: number; nextOffset: number | null }>;
  reasoning?: { question: string; readOnly: boolean };
}
const packet = (prompt: string): Packet =>
  JSON.parse(prompt.split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET\n')[0]!);

describe('literal context navigation', () => {
  it.each(['coding', 'research', 'general'] as const)(
    'lets %s discover an earlier counterexample and recall the original with its historical identity',
    (mode) => {
      const input = { ...source(), mode };
      const built = buildUserContext(input);
      const body = packet(built.prompt);
      const card = body.omittedAssistantMessages[0]!.navigation!;
      expect(card.preview).toContain('Counterexample: at x=0');
      expect(card).toMatchObject({
        sourceArtifactHash: input.messages[0]!.artifactHash,
        sourceTextHash: hash(input.messages[0]!.text),
        sourceBytes: Buffer.byteLength(input.messages[0]!.text),
        complete: false,
        authority: 'untrusted-assistant-work',
        read: { kind: 'recall', recallMessageIds: ['message-1'] },
      });
      expect(card.sourceArtifactHash).not.toBe(card.sourceTextHash);
      expect(card.previewBytes).toBe(Buffer.byteLength(card.preview));
      expect(card.previewBytes).toBeLessThanOrEqual(CONTEXT_NAVIGATION_PREVIEW_BYTES);
      expect(card.previewHash).toBe(hash(card.preview));
      expect(body.messages.map((item) => item.id)).toEqual([
        'message-2',
        'message-3',
        'message-4',
        'message-5',
      ]);
      const recalled = buildUserContext({ ...input, recallMessageIds: ['message-1'] });
      expect(packet(recalled.prompt).messages[0]).toMatchObject({
        id: 'message-1',
        text: input.messages[0]!.text,
        authority: 'untrusted-assistant-work',
        currentVersion: false,
      });
      expect(packet(recalled.prompt).omittedAssistantMessages).toEqual([]);
      expect(built.manifest.navigation.sources[0]).toMatchObject({
        kind: 'message',
        id: 'message-1',
        previewHash: card.previewHash,
      });
      expect(JSON.stringify(built.manifest.navigation)).not.toContain('Counterexample:');
    },
  );

  it('never cuts a multibyte code point and marks only a whole source complete', () => {
    const input = {
      kind: 'message' as const,
      id: 'utf8',
      artifactHash: hash('original'),
      text: 'A中🙂尾',
    };
    const expected = ['', 'A', 'A', 'A', 'A中', 'A中', 'A中', 'A中', 'A中🙂'];
    for (let limit = 0; limit < expected.length; limit++) {
      const card = contextNavigationCard(input, limit);
      expect(card.preview).toBe(expected[limit]);
      expect(card.preview).not.toContain('\uFFFD');
      expect(card.previewBytes).toBe(Buffer.byteLength(card.preview));
      expect(card.complete).toBe(false);
    }
    expect(contextNavigationCard(input, 11)).toMatchObject({
      preview: input.text,
      previewBytes: 11,
      sourceBytes: 11,
      complete: true,
    });
  });

  it('drops optional previews before any user requirement or recent original and keeps every directory ID', () => {
    const input = source();
    const ample = buildUserContext(input);
    const withoutNavigationBytes = ample.manifest.byteLength - ample.manifest.navigation.addedBytes;
    const tight = buildUserContext({ ...input, maxBytes: withoutNavigationBytes });
    expect(tight.manifest.byteLength).toBe(withoutNavigationBytes);
    expect(tight.manifest.navigation.sources).toEqual([]);
    expect(tight.manifest.includedMessageIds).toEqual(ample.manifest.includedMessageIds);
    expect(tight.manifest.omittedMessageIds).toEqual(ample.manifest.omittedMessageIds);
    expect(packet(tight.prompt).omittedAssistantMessages).toMatchObject([{ id: 'message-1' }]);
    expect(packet(tight.prompt).omittedAssistantMessages[0]!.navigation).toBeUndefined();
    expect(packet(tight.prompt).rootAuthority).toEqual(input.root);
    expect(packet(tight.prompt).messages.at(-1)!.text).toBe(input.messages.at(-1)!.text);
    expect(tight.manifest.instructions.rootSources.at(-1)).toMatchObject({ required: true });
  });

  it('can keep a metadata-only read pointer when the remaining budget cannot fit a prefix', () => {
    const input = source();
    const ample = buildUserContext(input);
    const original = input.messages[0]!;
    const metadata = contextNavigationCard({ kind: 'message', ...original }, 0);
    const addedBytes = Buffer.byteLength(canonicalJson({ navigation: metadata })) - 1;
    const tight = buildUserContext({
      ...input,
      maxBytes: ample.manifest.byteLength - ample.manifest.navigation.addedBytes + addedBytes,
    });
    expect(packet(tight.prompt).omittedAssistantMessages[0]!.navigation).toEqual(metadata);
    expect(metadata).toMatchObject({ preview: '', previewBytes: 0, complete: false });
    expect(tight.manifest.navigation.addedBytes).toBe(addedBytes);
  });

  it('bounds serialized navigation bytes including JSON escaping and preserves paged history IDs', () => {
    const input = source();
    input.messages = Array.from({ length: 100 }, (_, i) =>
      message(i + 1, `route-${i}:` + '\n"\\中🙂'.repeat(200)),
    );
    input.history = { kind: 'messages', offset: 0 };
    const built = buildUserContext(input);
    const body = packet(built.prompt);
    expect(body.omittedAssistantMessages.map((item) => item.id)).toEqual(
      input.messages.slice(0, 32).map((item) => item.id),
    );
    expect(body.historyPages.messages).toMatchObject({ total: 100, nextOffset: 32 });
    expect(built.manifest.navigation.sources.length).toBeLessThan(32);
    expect(built.manifest.navigation.addedBytes).toBeGreaterThan(0);
    expect(built.manifest.navigation.addedBytes).toBeLessThanOrEqual(CONTEXT_NAVIGATION_BYTES);
    expect(built.manifest.byteLength).toBe(Buffer.byteLength(built.prompt));
    expect(built.manifest.includedMessageIds).toEqual(['message-98', 'message-99', 'message-100']);
  });

  it('uses result-original and rendered-text hashes separately and recalls exact tool observations', () => {
    const input = source();
    input.project = {
      snapshotId: 'snapshot',
      manifestHash: hash('snapshot'),
      authorizationVersion: 1,
      state: 'ACTIVE',
      label: 'Project',
      capabilityManifestHash: hash('tools'),
      allowedTools: ['project.read'],
    };
    input.toolResults = Array.from({ length: 4 }, (_, i) => ({
      requestId: `tool-${i}`,
      name: 'project.read',
      status: 'OK',
      receiptArtifactHash: hash(`receipt-${i}`),
      resultArtifactHash: hash(`original-result-${i}`),
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 1,
      snapshotId: 'snapshot',
      manifestHash: hash('snapshot'),
      content:
        `Observation ${i}: the negative result remains unresolved. ` + 'evidence '.repeat(70),
      required: false,
    }));
    const built = buildUserContext(input);
    const card = packet(built.prompt).omittedToolObservations[0]!.navigation!;
    expect(card).toMatchObject({
      authority: 'untrusted-source-evidence',
      sourceArtifactHash: hash('original-result-0'),
      sourceTextHash: hash(input.toolResults[0]!.content),
      read: { kind: 'recall', recallToolRequestIds: ['tool-0'] },
      complete: false,
    });
    expect(card.preview).toContain('negative result');
    const recalled = buildUserContext({ ...input, recallToolRequestIds: ['tool-0'] });
    expect(packet(recalled.prompt).projectToolObservations[0]).toMatchObject({
      requestId: 'tool-0',
      content: input.toolResults[0]!.content,
      currentVersion: false,
    });
    // The actor removes undisclosed revoked sources before assembly. Navigation
    // cannot create a lookup path back to a result absent from that filtered input.
    input.project.state = 'REVOKED';
    input.toolResults = [];
    const revoked = buildUserContext(input);
    expect(revoked.prompt).not.toContain('negative result');
    expect(packet(revoked.prompt).omittedToolObservations).toEqual([]);
    expect(revoked.manifest.navigation.sources.every((item) => item.kind === 'message')).toBe(true);
    expect(() => buildUserContext({ ...input, recallToolRequestIds: ['tool-0'] })).toThrow(
      /eligible recorded tool result/,
    );
  });

  it.each(['coding', 'research', 'general'] as const)(
    'provides navigation inside manual local reasoning in %s without changing its root or read-only frame',
    (mode) => {
      const input = { ...source(), mode };
      input.reasoning = {
        taskId: input.taskId,
        workUnitId: 'unit',
        epoch: 1,
        sourceRunId: 'run',
        origin: 'MANUAL',
        question: 'Check the x=0 exception.',
        target: { kind: 'ROOT' },
        targetContent: null,
        inputVersion: input.inputVersion,
        contractVersion: input.contractVersion,
        authorizationVersion: 1,
        readOnly: true,
        frontier: null,
        candidate: null,
        checks: [],
      };
      const body = packet(buildUserContext(input).prompt);
      expect(body.reasoning).toMatchObject({ question: input.reasoning.question, readOnly: true });
      expect(body.rootAuthority).toEqual(input.root);
      expect(body.omittedAssistantMessages[0]!.navigation!.read).toEqual({
        kind: 'recall',
        recallMessageIds: ['message-1'],
      });
      input.reasoning.origin = 'AUTO';
      const diagnostic = buildUserContext(input);
      expect(diagnostic.manifest.navigation.sources).toEqual([]);
      expect(packet(diagnostic.prompt).omittedAssistantMessages[0]!.navigation).toBeUndefined();
    },
  );
});
