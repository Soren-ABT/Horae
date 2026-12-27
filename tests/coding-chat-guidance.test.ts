import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { factoryDocument, factoryRef } from '../packages/kernel/src/agent-md-documents.js';
import {
  editGuide,
  limitedExecution,
  transientEditScope,
} from '../packages/kernel/src/coding-chat-guidance.js';
import { codingRecallHeader } from '../packages/kernel/src/coding-chat.js';
import {
  readReminder,
  codingToolLine,
  AGENT_MD_GUIDANCE,
} from '../packages/kernel/src/root-instructions.js';
import { READ_PERIODS } from '../packages/kernel/src/read-cycle.js';
import { codingPacket } from '../packages/kernel/src/coding-chat-packets.js';
import type { Store } from '../packages/storage/src/index.js';

const ref = factoryRef();
const layer = { ...ref, sections: [{ id: 'mode-coding' }, { id: 'edit' }] };
const task = { id: 'task', inputVersion: 1, contractVersion: 3, authorizationVersion: 2 };
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const start = {
  taskId: task.id,
  mode: 'coding',
  version: 1,
  turnId: 'first',
  turnOrdinal: 1,
  inputVersion: 1,
  contractVersion: 3,
  rootAuthority: { goal: 'Change an implementation and check it.' },
  messages: [],
  projectToolObservations: [],
  omittedAssistantMessages: [],
  omittedToolObservations: [],
  recalledMessageIds: [],
  recalledToolRequestIds: [],
  workspaceAccess: {
    state: 'ACTIVE',
    id: 'w',
    snapshotId: 's',
    revisionHash: hash('prior'),
    manifestHash: hash('manifest'),
    authorizationVersion: 2,
    sequence: 0,
    allowedTools: ['workspace.edit', 'workspace.read'],
  },
  agentMd: { layers: [layer] },
};
const packet = (changes: object = {}) =>
  codingPacket(JSON.stringify({ ...start, ...changes }), task, 'first')!;
const store = (sources: unknown[] = [ref], taskId = 'task') =>
  ({
    getRecord: (key: string, id: string) => {
      expect(key).toBe('agentmd-run');
      expect(id).toBe('run');
      return { taskId, sources };
    },
  }) as unknown as Store;
const read = vi.fn(() => {
  throw new Error('unexpected artifact read');
});
const lookup = editGuide(store(), { read }, 'task', 'run');

it('reuses only the standard conditional section for a granted task without execution', () => {
  const p = packet();
  const before = structuredClone(p);
  const rule = limitedExecution(p, lookup)!;
  expect(p).toEqual(before);
  const value = rule.agentMd.layers[0]!.afterEditWithoutExecution;
  const doc = factoryDocument(),
    section = doc.sections.get('check-blocked')!;
  expect(value).toEqual({
    id: 'check-blocked',
    title: section.title,
    content: doc.bytes.subarray(section.start, section.end).toString('utf8'),
  });
  const next = packet({
    workspaceAccess: { ...start.workspaceAccess, revisionHash: hash('after'), sequence: 1 },
    projectToolObservations: [
      { name: 'workspace.edit', status: 'OK', resultRevisionHash: hash('after') },
    ],
  });
  const delta = (section: object = value) => ({
    agentMdAppend: [{ layer: 0, sections: [section] }],
    other: 'keep',
  });
  const reduced = delta();
  rule.consume(reduced, p, next);
  expect(reduced).toEqual({ other: 'keep' });
  for (const after of [
    p,
    { ...next, observations: [] },
    { ...next, p: { ...next.p, executionAccess: {} } },
    { ...next, observations: [{ ...next.observations[0], status: 'CONFLICT' }] },
  ]) {
    const original = delta();
    rule.consume(original, p, after);
    expect(original).toEqual(delta());
  }
  for (const change of [
    { ...value, title: 'changed' },
    { ...value, content: 'changed' },
    { ...value, id: 'changed' },
    { ...value, extra: true },
  ]) {
    const original = delta(change);
    rule.consume(original, p, next);
    expect(original).toEqual(delta(change));
  }
});

it('does not pre-load custom, unpinned, partial, personal or already active sections', () => {
  read.mockClear();
  const p = packet();
  for (const source of [
    store([]),
    store([ref, ref]),
    store([ref], 'elsewhere'),
    store([{ ...ref, origin: 'personal' }]),
    store([{ ...ref, format: 'transcript' }]),
    store([{ ...ref, hash: hash('wrong') }]),
    store([{ ...ref, preferenceBytes: 4 }]),
  ]) {
    expect(limitedExecution(p, editGuide(source, { read }, 'task', 'run'))).toBeUndefined();
  }
  expect(limitedExecution(p, editGuide(store(), { read }, 'task', null))).toBeUndefined();
  for (const test of [
    { executionAccess: {} },
    {
      workspaceAccess: {
        ...start.workspaceAccess,
        allowedTools: [...start.workspaceAccess.allowedTools, 'workspace.run'],
      },
    },
    { agentMd: { layers: [layer, layer] } },
    { agentMd: { layers: [{ ...layer, sections: [] }] } },
    { agentMd: { layers: [{ ...layer, sections: [...layer.sections, { id: 'check-blocked' }] }] } },
    { agentMd: { layers: [{ ...layer, origin: 'personal' }] } },
    { agentMd: { layers: [{ ...layer, afterEditWithoutExecution: {} }] } },
  ]) {
    expect(limitedExecution(packet(test), lookup)).toBeUndefined();
  }
  expect(read).not.toHaveBeenCalled();
});

it('moves a single host read reminder after stable recall guidance without changing arbitrary lines', () => {
  const reminder = readReminder(READ_PERIODS[0]!);
  const custom = AGENT_MD_GUIDANCE + ' Extra project requirement.';
  expect(codingToolLine(custom)).toBe(custom);
  const header = (instructions: string) => ({
    prompt: 'immutable',
    maxOutputTokens: 55,
    native: {
      provider: 'openai' as const,
      body: { instructions, tools: [{ name: 'horae_recall' }] },
    },
  });
  const a = header(['start', reminder, custom, 'end'].join('\n'));
  const before = structuredClone(a);
  const after = codingRecallHeader(a);
  expect(a).toEqual(before);
  expect(after.native!.body.instructions).toBe(['start', custom, 'end', reminder].join('\n'));
  expect(after.native!.body.tools).toEqual(a.native.body.tools);
  for (const text of [
    custom,
    reminder + ' extra\nend',
    reminder + '\nother\n' + reminder + '\nend',
  ]) {
    const req = header(text);
    expect(codingRecallHeader(req)).toBe(req);
  }
});

it('limits a temporary edit rule to a pinned factory layer and its exact observation', () => {
  const base = { ...ref, sections: [{ id: 'mode-coding' }] };
  const p = packet({ agentMd: { layers: [base] } });
  const project = transientEditScope(p, lookup)!;
  const edit = lookup(base, 'edit')!;
  const active = { ...base, sections: [...base.sections, edit] };
  const last = {
    name: 'workspace.edit',
    status: 'CONFLICT',
    workspaceId: 'w',
    resultRevisionHash: start.workspaceAccess.revisionHash,
  };
  const view = (layer: object, row: object = last) =>
    packet({ agentMd: { layers: [layer] }, projectToolObservations: [row] });
  const next = view(active);
  expect(project(next)?.notice).toEqual({ layer: 0, index: 1, section: edit });
  expect(project(next)?.packet.p.agentMd).toEqual(p.p.agentMd);
  expect(next.p.agentMd).toEqual({ layers: [active] });
  for (const change of [
    { origin: 'personal' },
    { hash: hash('custom') },
    { sections: [edit, ...base.sections] },
    { sections: [...active.sections, edit] },
    { sections: [...base.sections, { ...edit, content: 'other' }] },
  ])
    expect(project(view({ ...active, ...change }))).toBeUndefined();
  for (const change of [
    { workspaceId: 'other' },
    { status: 'STALE' },
    { name: 'workspace.read' },
    { resultRevisionHash: hash('old') },
  ])
    expect(project(view(active, { ...last, ...change }))).toBeUndefined();
  expect(
    transientEditScope(p, editGuide(store([ref, ref]), { read }, 'task', 'run')),
  ).toBeUndefined();
  expect(transientEditScope(p, editGuide(store(), { read }, 'task', null))).toBeUndefined();
});
