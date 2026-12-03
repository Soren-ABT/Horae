import { expect, test } from 'vitest';
import type { UserToolRequest } from '../packages/contracts/src/user-task.js';
import { formatToolRule, parseToolRules } from '../packages/contracts/src/tool-rules.js';
import { NavigationAuthority } from '../packages/kernel/src/navigation-state.js';
import {
  findToolAsk,
  findToolVeto,
  matchesToolRule,
} from '../packages/kernel/src/tool-rule-matching.js';
import { toolRuleView } from '../packages/kernel/src/tool-rule-state.js';
import { addBranchProject, branchFixture, proposal } from './helpers/backend-branches.js';

const read = {
  name: 'project.read' as const,
  arguments: { path: 'facts.txt', offsetBytes: 0, maxBytes: 64 },
};

test('inherits device and project denies and records a typed proposal veto without cancelling model billing', () => {
  const e = branchFixture();
  try {
    addBranchProject(e);
    const navigation = new NavigationAuthority(e.store, e.artifacts, e.owner);
    navigation.projectCreate({
      id: 'team-project',
      name: 'Project rules',
      roots: [],
      primaryRootId: null,
    });
    navigation.attachTask(e.taskId, { projectId: 'team-project' });
    const edit = (scope: 'DEVICE' | 'PROJECT' | 'TASK', text: string) =>
      e.engine.userSetPermission({
        taskId: e.taskId,
        expectedRevision: 0,
        ruleEdit: { scope, expectedRevision: 0, text },
      });
    edit('DEVICE', 'deny project.search');
    edit('PROJECT', 'deny project.read');
    const policy = edit('TASK', 'observe project.read').toolRules!;
    expect(policy.deniedTools).toEqual(['project.read', 'project.search']);
    expect(toolRuleView(e.store, 'different-task').deniedTools).toEqual(['project.search']);
    expect(() => edit('PROJECT', '')).toThrow(
      expect.objectContaining({ code: 'VERSION_CONFLICT' }),
    );
    e.start();
    const issued = e.issue();
    expect(issued.execution!.request.prompt).not.toContain('"const":"project.read"');
    e.settle(issued, { ...proposal('tool'), tool: read });
    expect(e.store.recordsForTask<UserToolRequest>('user-tool-request', e.taskId)[0]).toMatchObject(
      { state: 'FAILED', reason: 'TOOL_RULE_VETO', ruleFingerprint: policy.fingerprint },
    );
    expect(
      e.store.events(e.taskId).find((event) => event.type === 'ToolHookObserved')?.payload,
    ).toMatchObject({
      hook: 'permission.rules',
      input: { phase: 'PROPOSAL', taskId: e.taskId, tool: 'project.read' },
      outcome: { decision: 'VETO', scope: 'PROJECT' },
    });
    expect(e.engine.view(e.taskId).budget.spent).toBe(10);
  } finally {
    e.close();
  }
});

test('blocks a queued release when the observed rule version changes', () => {
  const e = branchFixture();
  try {
    addBranchProject(e);
    const edit = (expectedRevision: number, text: string) =>
      e.engine.userSetPermission({
        taskId: e.taskId,
        expectedRevision: 0,
        ruleEdit: { scope: 'TASK', expectedRevision, text },
      });
    const baseline = edit(0, 'observe project.read').toolRules!;
    e.start();
    e.settle(e.issue(), { ...proposal('tool'), tool: read });
    expect(e.store.recordsForTask<UserToolRequest>('user-tool-request', e.taskId)[0]).toMatchObject(
      { state: 'QUEUED', ruleFingerprint: baseline.fingerprint },
    );
    expect(edit(1, 'observe project.search').toolRules?.fingerprint).not.toBe(baseline.fingerprint);
    expect(e.release().released).toBe(false);
  } finally {
    e.close();
  }
});

test('advertises a path-restricted tool and vetoes only calls matching the restriction', () => {
  const e = branchFixture();
  try {
    addBranchProject(e);
    const view = e.engine.userSetPermission({
      taskId: e.taskId,
      expectedRevision: 0,
      ruleEdit: {
        scope: 'TASK',
        expectedRevision: 0,
        text: 'deny project.read path facts.txt\ndeny project.search path private/**',
      },
    }).toolRules!;
    expect(view.deniedTools).toEqual([]);
    e.start();
    const first = e.issue();
    expect(first.execution!.request.prompt).toContain('"const":"project.read"');
    e.settle(first, { ...proposal('tool'), tool: read });
    expect(e.store.recordsForTask<UserToolRequest>('user-tool-request', e.taskId)).toContainEqual(
      expect.objectContaining({ call: read, state: 'FAILED', reason: 'TOOL_RULE_VETO' }),
    );
  } finally {
    e.close();
  }
});

test('matches overlapping path queries and literal argv without losing quoted comments', () => {
  const source = [
    'deny project.search path "private/# notes/**" # scoped to this directory',
    'deny workspace.edit path src/release/**',
    'observe workspace.run argv ["node","--test","#sample"] # exact command',
    'deny workspace.run argv-prefix ["git","push"]',
  ].join('\n');
  const parsed = parseToolRules(source);
  if (!parsed.ok) throw new Error('Fixture contains an invalid rule');
  expect(parseToolRules(parsed.rules.map(formatToolRule).join('\n'))).toEqual(parsed);
  const [search, edit, exact, prefix] = parsed.rules;
  expect(matchesToolRule(search!, { name: 'project.search', arguments: {} })).toBe(true);
  expect(
    matchesToolRule(search!, { name: 'project.search', arguments: { pathPrefix: 'private' } }),
  ).toBe(true);
  expect(
    matchesToolRule(search!, {
      name: 'project.search',
      arguments: { pathPrefix: 'private/public' },
    }),
  ).toBe(false);
  expect(
    matchesToolRule(edit!, {
      name: 'workspace.edit',
      arguments: { edits: [{ path: 'src/license' }, { path: 'SRC/release/index.ts' }] },
    }),
  ).toBe(true);
  const run = (argv: string[]) => ({ name: 'workspace.run', arguments: { argv } });
  expect(matchesToolRule(exact!, run(['node', '--test', '#sample']))).toBe(true);
  expect(matchesToolRule(exact!, run(['node', '--test', '#sample', 'other']))).toBe(false);
  expect(matchesToolRule(prefix!, run(['git', 'push', 'origin']))).toBe(true);
  expect(matchesToolRule(prefix!, run(['git', 'push-to-checkout']))).toBe(false);
  expect(parseToolRules('deny workspace.read path ../private')).toMatchObject({
    ok: false,
    reason: 'SYNTAX',
  });
});

test('a local exception covers every edited path and cannot change an inherited rule', () => {
  const e = branchFixture();
  try {
    const editRules = (scope: 'DEVICE' | 'TASK', expectedRevision: number, text: string) =>
      e.engine.userSetPermission({
        taskId: e.taskId,
        expectedRevision: 0,
        ruleEdit: { scope, expectedRevision, text },
      }).toolRules!;
    const edit = (...paths: string[]) => ({
      name: 'workspace.edit',
      arguments: { edits: paths.map((path) => ({ path })) },
    });
    const taskRules = editRules(
      'TASK',
      0,
      'ask workspace.edit\nallow workspace.edit path src/public/**',
    );
    expect(findToolAsk(taskRules, edit('src/public/a.ts'))).toBeUndefined();
    expect(findToolAsk(taskRules, edit('src/public/a.ts', 'src/private/b.ts'))?.scope).toBe('TASK');
    const inherited = editRules(
      'DEVICE',
      0,
      'ask workspace.edit path src/**\ndeny workspace.edit path src/public/locked.ts',
    );
    expect(findToolAsk(inherited, edit('src/public/a.ts'))?.scope).toBe('DEVICE');
    expect(findToolVeto(inherited, edit('src/public/locked.ts'))?.scope).toBe('DEVICE');
  } finally {
    e.close();
  }
});
