import { createHash } from 'node:crypto';
import { it, expect } from 'vitest';
import { buildUserContext, type UserContextSource } from '../packages/kernel/src/user-context.js';
import {
  advertisedToolsInPrompt,
  issuedBeforeEdit,
  permitsIssuedEdit,
} from '../packages/kernel/src/native-tool-proposal.js';
import { contextParts } from '../packages/kernel/src/context-candidates.js';
import {
  toolNamesFromEnvelope,
  workspaceEditDeclaration,
} from '../packages/kernel/src/tool-registry.js';
import { userContextArtifactRetention } from '../packages/kernel/src/retention-user-context.js';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
type Adapter = 'text' | 'native';
type Tool = NonNullable<UserContextSource['toolResults']>[number];
const message = (sequence: number, text: string, role: 'user' | 'assistant' = 'user') => ({
  id: 'm' + sequence,
  sequence,
  text,
  role,
  inputVersion: 1,
  contractVersion: 1,
  artifactHash: hash(text),
});
function source(adaptiveHistory: Adapter): UserContextSource {
  return {
    adaptiveHistory,
    taskId: 'task',
    turnId: 'turn',
    turnOrdinal: 4,
    mode: 'coding',
    inputVersion: 1,
    contractVersion: 1,
    root: {
      goal: '创建独立文件',
      hardConstraints: [{ id: 'no-replace', text: '不要覆盖原文件。' }],
      acceptanceCriteria: [{ id: 'verify', text: '验证写入回执。' }],
    },
    messages: [message(1, '保留原文。'), message(2, '继续。')],
    workspace: {
      id: 'copy',
      snapshotId: 'copy',
      revisionHash: hash('head'),
      manifestHash: hash('manifest'),
      baseSnapshotId: 'base',
      baseManifestHash: hash('base'),
      authorizationVersion: 2,
      state: 'ACTIVE',
      sequence: 1,
      capabilityManifestHash: hash('caps'),
      allowedTools: ['workspace.read', 'workspace.edit'],
      reviewDecision: null,
      reviewedRevisionHash: null,
    },
  };
}
function observation(requestId: string, content: string, write = false): Tool {
  return {
    requestId,
    name: write ? 'workspace.edit' : 'workspace.read',
    status: 'OK',
    inputVersion: 1,
    contractVersion: 1,
    authorizationVersion: 2,
    snapshotId: 'copy',
    workspaceId: 'copy',
    manifestHash: hash('manifest'),
    revisionHash: hash(write ? 'parent' : 'head'),
    resultRevisionHash: hash('head'),
    resultArtifactHash: hash(content),
    receiptArtifactHash: hash(requestId),
    required: false,
    content,
  };
}

function root(goal = '创建独立文件'): UserContextSource {
  const s = source('text');
  s.root.goal = goal;
  s.taskMemory = { notes: ['Preserve notation Q-11.'] };
  s.projectMemory = { entries: [], preferences: ['Use units in ms.'] };
  s.objects = {
    authorizationVersion: 2,
    refs: [],
    allowedTools: [
      'objects.assess',
      'objects.read',
      'objects.list',
      'procedures.read',
      'tools.discover',
    ],
  };
  s.webSearch = { authorizationVersion: 2 };
  s.delegation = { authorizationVersion: 2 };
  s.workspace!.allowedTools = [
    'workspace.list',
    'workspace.read',
    'workspace.search',
    'workspace.edit',
  ];
  s.deliveryProgress = {
    exactContentRequired: true,
    exclusivePaths: true,
    targets: [{ path: 'notes/论文.tex', state: 'content_mismatch', appendOnly: true }],
  };
  s.deliveryGuide = { smallerEdits: 0, outputTokens: 2048 };
  return s;
}
const limited = 16384 - 2048;
it('can page an expanding object directory only with objects.list and retains the latest receipt', () => {
  const s = root();
  const refs = Array.from({ length: 12 }, (_, i) => ({
    id: 'obj-' + i,
    kind: 'tool-result' as const,
    version: hash('v' + i),
    label: 'workspace.edit ' + i,
    mediaType: 'application/json',
    size: 180,
  }));
  s.objects!.refs = refs;
  s.toolResults = [{ ...observation('latest', 'latest OK', true), required: true }];
  const full = buildUserContext({ ...s, maxBytes: 262144 });
  const compact = buildUserContext({ ...s, maxBytes: limited });
  const packet = contextParts(compact).packet;
  expect(packet.objects.refs.at(-1)).toEqual(refs.at(-1));
  expect(packet.objects.refs.length).toBeLessThan(12);
  expect(compact.prompt).toContain('objects.list');
  expect(compact.prompt).toContain('latest OK');
  expect(contextParts(full).packet.objects.refs).toEqual(refs);
  s.objects!.allowedTools = s.objects!.allowedTools.filter((n) => n !== 'objects.list');
  expect(contextParts(buildUserContext({ ...s, maxBytes: limited })).packet.objects.refs).toEqual(
    refs,
  );
  expect(refs).toHaveLength(12);
});
it.each(['coding', 'general', 'research'] as const)(
  'keeps required originals and the actual tool envelope in a small %s text window',
  (mode) => {
    const s = root('请创建 notes/论文.tex，内容精确为“正文结束”。不要改动其他文件。');
    s.mode = mode;
    s.toolResults = [
      { ...observation('write-1', 'receipt:preserve-the-first-revision', true), required: true },
    ];
    s.checkDelivery = true;
    const full = buildUserContext({ ...s, maxBytes: 262144 });
    const narrow = buildUserContext({ ...s, maxBytes: limited });
    const packet = contextParts(narrow).packet as Record<string, any>;
    expect(Buffer.byteLength(narrow.prompt)).toBeLessThanOrEqual(limited);
    expect(narrow.prompt).toContain('FILE_DELIVERY_CHECK');
    expect(narrow.prompt).toContain('receipt:preserve-the-first-revision');
    for (const text of [
      '保留原文。',
      '继续。',
      '不要覆盖原文件。',
      '验证写入回执。',
      'Preserve notation Q-11.',
      'Use units in ms.',
    ])
      expect(narrow.prompt).toContain(text);
    expect(packet.rootAuthority).toEqual(s.root);
    expect(packet.workspaceAccess).toEqual(s.workspace);
    expect(packet.deliveryProgress).toEqual(s.deliveryProgress);
    expect(advertisedToolsInPrompt(narrow.prompt)).toEqual(advertisedToolsInPrompt(full.prompt));
    expect(advertisedToolsInPrompt(narrow.prompt)).toContain('workspace.edit');
    expect(buildUserContext({ ...s, maxBytes: limited })).toEqual(narrow);
    expect(narrow.manifest.promptHash).toBe(hash(narrow.prompt));
    expect(narrow.manifest.byteLength).toBe(Buffer.byteLength(narrow.prompt));
    expect(userContextArtifactRetention('user-context', narrow)?.edges).toContainEqual(
      expect.objectContaining({
        hash: s.toolResults![0]!.resultArtifactHash,
        format: 'user-tool-result',
      }),
    );
    expect(issuedBeforeEdit(narrow.prompt, 'append')).toBe(false);
    const edit = {
      op: 'append' as const,
      path: 'notes/论文.tex',
      content: '结束',
      expectedHash: hash('正文'),
    };
    const call = {
      name: 'workspace.edit' as const,
      arguments: { expectedRevisionHash: hash('head'), edits: [edit] },
    };
    expect(permitsIssuedEdit(call, narrow.prompt)).toBe(true);
    s.workspace!.allowedTools = ['workspace.read'];
    const restricted = buildUserContext({ ...s, maxBytes: limited });
    expect(advertisedToolsInPrompt(restricted.prompt)).not.toContain('workspace.edit');
    expect(permitsIssuedEdit(call, restricted.prompt)).toBe(false);
  },
);
it('still refuses oversized requirements and preserves an exact-fit full declaration', () => {
  const s = root('X'.repeat(limited + 1));
  expect(() => buildUserContext({ ...s, maxBytes: limited })).toThrow(
    expect.objectContaining({ code: 'CONTEXT_LIMIT' }),
  );
  s.root.goal = 'Short task.';
  const ordinary = buildUserContext(s);
  expect(buildUserContext({ ...s, maxBytes: Buffer.byteLength(ordinary.prompt) }).prompt).toBe(
    ordinary.prompt,
  );
  expect(ordinary.prompt).toContain('availableMemoryUpdateSchema');
});

it('fits a pair of receipts with headroom and never infers a workspace edit from a stale signature', () => {
  const s = root('Create first.md and second.md.');
  s.toolResults = [
    { ...observation('first', 'first'.repeat(130), true), required: true },
    { ...observation('second', 'second'.repeat(100), true), required: true },
  ];
  const full = buildUserContext({ ...s, maxBytes: 262144 });
  const minimal = buildUserContext({ ...s, maxBytes: limited });
  const packet = contextParts(minimal).packet as Record<string, any>;
  expect(advertisedToolsInPrompt(minimal.prompt)).toEqual(advertisedToolsInPrompt(full.prompt));
  const envelope = packet.availableToolCallSchema;
  expect(envelope.format).toBe('arguments-v1');
  expect(Buffer.byteLength(JSON.stringify(envelope))).toBeLessThan(3000);
  for (const result of s.toolResults!) expect(minimal.prompt).toContain(result.content);
  for (const op of ['append', 'patch'] as const) {
    expect(workspaceEditDeclaration(envelope, op)).toBe('offered');
    const stale = structuredClone(envelope);
    stale.signatures['workspace.edit'] = stale.signatures['workspace.edit'].replace(op, 'retired');
    expect(workspaceEditDeclaration(stale, op)).toBeUndefined();
    expect(workspaceEditDeclaration({ ...envelope, oneOf: [] }, op)).toBeUndefined();
  }
  expect(toolNamesFromEnvelope({ ...envelope, signatures: { 'workspace.edit': {} } })).toEqual([]);
});
