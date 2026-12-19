import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { allocateContext } from '../packages/kernel/src/context-budget.js';
import { contextParts } from '../packages/kernel/src/context-candidates.js';
import { prepareContextHistory } from '../packages/kernel/src/context-history.js';
import { prepareContext } from '../packages/kernel/src/context-materials.js';
import { renderContext } from '../packages/kernel/src/context-render.js';
import { userContextArtifactRetention } from '../packages/kernel/src/retention-user-context.js';
import {
  nativeHistoryProposal,
  NATIVE_HISTORY_FUNCTION,
} from '../packages/kernel/src/native-history-control.js';
import { buildUserContext, type UserContextSource } from '../packages/kernel/src/user-context.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
type Adapter = 'text' | 'native';
type Tool = NonNullable<UserContextSource['toolResults']>[number];
const size = (adapter: Adapter, prompt: string) =>
  adapter === 'native' ? Buffer.byteLength(JSON.stringify(prompt)) - 2 : Buffer.byteLength(prompt);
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

describe.each(['text', 'native'] as const)('history pressure on %s', (adapter) => {
  it('marks current web, MCP, object and agent receipts by their own grants without requiring a project', () => {
    const s = source(adapter);
    const grant = { authorizationVersion: 2 };
    s.webSearch = s.browser = s.delegation = grant;
    s.mcp = { ...grant, serverIds: ['arxiv'], allowedTools: ['mcp.catalog', 'mcp.call'] };
    s.objects = { ...grant, refs: [], allowedTools: ['objects.list', 'context.inspect'] };
    const names = [
      'net.search',
      'browser.control',
      'mcp.catalog',
      'mcp.call',
      'objects.list',
      'context.inspect',
      'agent.delegate',
    ] as const;
    const receipts = names.map((name) => ({
      name,
      requestId: name,
      content: 'ok',
      resultArtifactHash: hash('ok'),
      required: true,
      inputVersion: 1,
      contractVersion: 1,
      authorizationVersion: 2,
      status: 'OK',
      snapshotId: name.startsWith('mcp.') ? 'arxiv' : 'task',
      manifestHash: hash(name),
    }));
    s.toolResults = receipts;
    const observations = () => contextParts(buildUserContext(s)).packet.projectToolObservations;
    expect(
      observations().map((row: Tool & { currentVersion: boolean }) => row.currentVersion),
    ).toEqual(names.map(() => true));
    s.toolResults = receipts.map((row) => ({ ...row, required: false, authorizationVersion: 1 }));
    expect(
      observations().map((row: Tool & { currentVersion: boolean }) => row.currentVersion),
    ).toEqual(names.map(() => false));
    s.toolResults = [{ ...receipts[2]!, snapshotId: 'another-server' }];
    expect(() => buildUserContext(s)).toThrow(
      expect.objectContaining({ code: 'CONTEXT_REFERENCE_INVALID' }),
    );
    s.toolResults[0]!.required = false;
    expect(observations()[0].currentVersion).toBe(false);
  });

  it('keeps all user instructions up to the actual serialized allocation', () => {
    const s = source(adapter);
    s.messages.unshift(message(3, '分隔符 "\\🙂'.repeat(2200)));
    const full = buildUserContext(s);
    const maxBytes = size(adapter, full.prompt);
    const tight = buildUserContext({ ...s, maxBytes });
    expect(tight.prompt).toBe(full.prompt);
    expect(tight.manifest.omittedUserMessageIds).toBeUndefined();
  });

  it('keeps an earlier correction and an exact middle range when the next paste cannot fit', () => {
    const s = source(adapter);
    const text = '"'.repeat(30000) + '\n更正：不要覆盖原文件。\n' + '🙂'.repeat(20000);
    s.messages = [message(1, '只在新文件中修改。'), message(2, text), message(3, '继续。')];
    s.maxBytes = 32768;
    const result = buildUserContext(s);
    expect(size(adapter, result.prompt)).toBeLessThanOrEqual(s.maxBytes);
    expect(result.manifest.includedMessageIds).toEqual(['m1', 'm3']);
    expect(result.manifest.omittedUserMessageIds).toEqual(['m2']);
    const { packet } = contextParts(result);
    expect(packet.userHistoryWindow.omittedCount).toBe(1);
    expect(packet.historyDigest.entries[0].ranges[1].content).toContain('不要覆盖原文件');
    expect(packet.historyPages.messages.total).toBe(3);
    expect(() => buildUserContext({ ...s, recallMessageIds: ['m2'] })).toThrow(
      expect.objectContaining({ code: 'CONTEXT_LIMIT' }),
    );
  });

  it('keeps an applied edit, recent decision and small observations ahead of a large optional read', () => {
    const s = source(adapter);
    const write = observation('write', 'Applied 综述.tex at revision ' + hash('head'), true);
    const large = observation('large', 'long output '.repeat(2600));
    const small = Array.from({ length: 4 }, (_, i) => observation('evidence-' + i, 'ok ' + i));
    const baseline = buildUserContext({ ...s, toolResults: [large] });
    s.maxBytes = size(adapter, baseline.prompt) + 4000;
    s.toolResults = [write, ...small, large];
    s.messages.push(message(3, '已决定保留原件。' + 'a'.repeat(5500), 'assistant'));
    const result = buildUserContext(s);
    expect(size(adapter, result.prompt)).toBeLessThanOrEqual(s.maxBytes);
    expect(result.manifest.omittedToolRequestIds).toEqual(['large']);
    expect(result.manifest.includedMessageIds).toContain('m3');
    const { packet } = contextParts(result);
    expect(packet.projectToolObservations[0]).toMatchObject({ ...write, currentVersion: true });
    expect(packet.omittedToolObservations[0]).toMatchObject({
      requestId: 'large',
      artifactHash: large.resultArtifactHash,
    });
    expect(buildUserContext({ ...s, maxBytes: 128 * 1024 }).manifest.omittedToolRequestIds).toEqual(
      [],
    );
    const recalled = buildUserContext({ ...s, recallToolRequestIds: ['large'] });
    expect(recalled.manifest.includedToolRequestIds).toContain('large');
    expect(userContextArtifactRetention('user-context', result)?.edges).toContainEqual(
      expect.objectContaining({
        path: expect.stringMatching(/^omittedToolObservations.*\.artifactHash$/),
        hash: large.resultArtifactHash,
        format: 'user-tool-result',
      }),
    );
    expect(userContextArtifactRetention('user-context', recalled)?.edges).toContainEqual(
      expect.objectContaining({
        path: expect.stringMatching(/^omittedAssistantMessages.*\.artifactHash$/),
        hash: s.messages.at(-1)!.artifactHash,
        format: 'opaque',
      }),
    );
    expect(() =>
      buildUserContext({ ...s, maxBytes: 24576, toolResults: [{ ...large, required: true }] }),
    ).toThrow(expect.objectContaining({ code: 'CONTEXT_LIMIT' }));
    expect(() =>
      buildUserContext({
        ...s,
        toolResults: [{ ...write, resultRevisionHash: hash('stale'), required: true }],
      }),
    ).toThrow(expect.objectContaining({ code: 'CONTEXT_REFERENCE_INVALID' }));
  });

  it('shrinks directories instead of refusing a small task with many older results', () => {
    const s = source(adapter);
    const base = buildUserContext(s);
    s.maxBytes = size(adapter, base.prompt) + 2400;
    s.toolResults = Array.from({ length: 32 }, (_, i) =>
      observation('read-' + i, 'data'.repeat(10000)),
    );
    const built = buildUserContext(s);
    const { packet } = contextParts(built);
    expect(packet.historyPages.tools.limit).toBeLessThan(16);
    expect(packet.historyPages.tools.previousOffset).toBeGreaterThanOrEqual(0);
    expect(built.manifest.omittedUserMessageIds).toBeUndefined();
    expect(size(adapter, built.prompt)).toBeLessThanOrEqual(s.maxBytes);
  });
});

it('provides bounded native reads even after exhausting the preview budget and renders only a few complete packets', () => {
  const s = source('native');
  s.toolResults = Array.from({ length: 16 }, (_, i) =>
    observation('read-' + i, '🙂'.repeat(35000)),
  );
  const material = prepareContext(s);
  const history = prepareContextHistory(material);
  let renders = 0;
  const result = allocateContext(material, history, () => {
    renders++;
    return renderContext(material, history);
  });
  expect(renders).toBeLessThanOrEqual(3);
  const { packet } = contextParts(result);
  const row = packet.omittedToolObservations.find(
    (item: { navigation?: unknown }) => !item.navigation,
  );
  expect(row).toBeDefined();
  const name = NATIVE_HISTORY_FUNCTION;
  const selected = nativeHistoryProposal(
    [{ id: 'read', providerId: 'read', name, arguments: { source: 'tool:' + row.requestId } }],
    packet,
    [name],
    { summary: '', nextSteps: [], unresolved: [] },
  );
  expect(selected.recallSources).toMatchObject([
    {
      kind: 'tool',
      id: row.requestId,
      expectedArtifactHash: row.artifactHash,
      offsetBytes: 0,
      maxBytes: 8192,
    },
  ]);
});
