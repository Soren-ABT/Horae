import { expect, it } from 'vitest';
import {
  findWorkspaceTools,
  preferredTools,
  quickWorkspaceTools,
} from '../apps/desktop/src/renderer/features/chat/workspace-tools.js';
import { blankTabNumber } from '../apps/desktop/src/renderer/features/chat/workspace-tab-picker.js';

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

it('prioritizes each mode while keeping all tools available once in the directory', () => {
  for (const mode of ['general', 'coding', 'research', 'reasoning'] as const) {
    const directory = findWorkspaceTools('', mode);
    const visible = preferredTools(mode);
    expect(directory[0]!.tools).toEqual(visible.mainTools);
    expect(directory[1]!.tools).toEqual(visible.taskTools);
    const ids = directory.flatMap(({ tools }) => tools.map(({ id }) => id));
    expect(ids).toHaveLength(18);
    expect(new Set(ids)).toEqual(new Set(matches('')));
    const quick = quickWorkspaceTools(mode).map(({ id }) => id);
    expect(new Set(quick).size).toBe(quick.length);
    expect(quick).toEqual(
      expect.arrayContaining(['explorer', 'terminal', 'sidechat', 'context', 'launcher']),
    );
    if (mode === 'research')
      expect(quick.slice(0, 4)).toEqual(['documents', 'latex', 'sources', 'evidence']);
    else if (mode === 'coding') {
      expect(quick.slice(0, 3)).toEqual(['explorer', 'terminal', 'changes']);
      expect(visible.taskTools[0]?.id).toBe('changes');
    } else expect(quick.slice(0, 2)).toEqual(['sidechat', 'documents']);
  }
  expect(matches('Ctrl+Shift+G')).toEqual(['changes']);
});

it('numbers blank pages using their actual position and leaves titles and file labels intact', () => {
  const blank = { id: 'page:first', title: '新标签页' };
  expect(blankTabNumber(blank, 0, 1)).toBeUndefined();
  expect(blankTabNumber(blank, 4, 7)).toBe(5);
  expect(blankTabNumber({ ...blank, id: 'file:one' }, 1, 7)).toBeUndefined();
  expect(blankTabNumber({ ...blank, tooltip: 'https://example.test/' }, 2, 7)).toBeUndefined();
});

it('matches intended use, keyboard shortcut and words in any order', () => {
  expect(matches('日志')).toEqual(['run']);
  expect(matches('CTRL+P')).toEqual(['explorer']);
  expect(matches('权限    授权')).toEqual(['context']);
  expect(matches('  PoWeRsHeLL  命令行 ')).toEqual(['terminal']);
  expect(matches('编译 latex')).toEqual(['latex']);
  expect(matches('权限 日志')).toEqual([]);
});
