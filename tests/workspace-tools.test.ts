import { expect, it } from 'vitest';
import {
  findWorkspaceTools,
  preferredTools,
} from '../apps/desktop/src/renderer/features/chat/workspace-tools.js';

const matches = (query: string) =>
  findWorkspaceTools(query).flatMap((group) => group.tools.map(({ id }) => id));

it('prioritizes manuscript and evidence tools only in research workspaces', () => {
  const tools = preferredTools('research');
  expect(tools.mainTools.slice(0, 2).map((tool) => tool.id)).toEqual(['documents', 'latex']);
  expect(tools.taskTools.slice(0, 2).map((tool) => tool.id)).toEqual(['sources', 'evidence']);
  for (const mode of ['general', 'coding', 'reasoning'] as const) {
    const other = preferredTools(mode);
    expect(other.mainTools.slice(0, 2).map((tool) => tool.id)).toEqual(['explorer', 'terminal']);
    expect(other.taskTools.map((tool) => tool.id)).not.toContain('evidence');
  }
});

it('keeps every tool in just one section and hides empty sections', () => {
  const all = matches('  ');
  expect(all).toHaveLength(18);
  expect(new Set(all).size).toBe(all.length);
  expect(findWorkspaceTools('日志').map(({ name }) => name)).toEqual(['当前任务']);
  expect(findWorkspaceTools('不存在的工具')).toEqual([]);
});

it('matches intended use, keyboard shortcut and words in any order', () => {
  expect(matches('日志')).toEqual(['run']);
  expect(matches('CTRL+P')).toEqual(['explorer']);
  expect(matches('权限    授权')).toEqual(['context']);
  expect(matches('  PoWeRsHeLL  命令行 ')).toEqual(['terminal']);
  expect(matches('编译 latex')).toEqual(['latex']);
  expect(matches('权限 日志')).toEqual([]);
});
