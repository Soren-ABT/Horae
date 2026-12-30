import { expect, it, vi } from 'vitest';
import {
  createCommandRegistry,
  filterCommands,
} from '../apps/desktop/src/renderer/command-registry.js';

it('ranks the direct action and full-width shortcut before incidental keyword matches', () => {
  const invoke = vi.fn();
  const commands = createCommandRegistry([
    { id: 'settings', label: '设置 · 通用', keywords: ['模型设置', 'Metis', 'Ctrl+K'], invoke },
    { id: 'models', label: '设置 · 模型', invoke },
    { id: 'alias', label: '研究', keywords: ['Metis'], invoke },
    { id: 'model', label: '模型', invoke },
    { id: 'open', label: '模型选择', invoke },
    { id: 'search', label: '查找', shortcut: 'Ctrl+K', invoke },
  ]);
  const ids = (query: string) => filterCommands(commands, query).map((command) => command.id);
  expect(ids(' 模型 ')).toEqual(['model', 'open', 'models', 'settings']);
  expect(ids(' ＣＴＲＬ＋ｋ ')).toEqual(['search', 'settings']);
  expect(ids('Ｍｅｔｉｓ')).toEqual(['settings', 'alias']);
  expect(ids('研究  metis')).toEqual(['alias']);
  expect(ids('')).toEqual(commands.map((command) => command.id));
  expect(invoke).not.toHaveBeenCalled();
});

it('rejects commands without a distinct identity or a usable name', () => {
  const command = { id: 'open', label: 'Open', invoke: vi.fn() };
  expect(() => createCommandRegistry([command, command])).toThrow();
  expect(() => createCommandRegistry([{ ...command, label: '  ' }])).toThrow();
});
