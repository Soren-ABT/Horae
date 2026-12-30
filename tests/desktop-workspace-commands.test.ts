import { expect, it, vi } from 'vitest';
import {
  createCommandRegistry,
  filterCommands,
} from '../apps/desktop/src/renderer/command-registry.js';
import { workspaceCommands } from '../apps/desktop/src/renderer/workspace-commands.js';
import { workspacePanelNames } from '../apps/desktop/src/renderer/workspace-presentation.js';
import { referenceOptions } from '../apps/desktop/src/renderer/features/chat/reference-options.js';
import { selectedAction } from '../apps/desktop/src/renderer/features/chat/composer-command.js';

it('routes every workspace view once through the live controller, retaining mode order', () => {
  for (const mode of ['general', 'coding', 'research', 'reasoning'] as const) {
    const callbacks = () => ({ openPanel: vi.fn(), openSide: vi.fn(), setHandoffOpen: vi.fn() });
    const old = callbacks();
    const commandActions = { current: old };
    const actions = createCommandRegistry(
      workspaceCommands({ mode, panelNames: workspacePanelNames, commandActions }),
    );
    expect(actions).toHaveLength(19);
    expect(actions[0]!.id).toBe('task-mode-handoff');
    expect(actions[1]!.id).toBe(
      mode === 'research' ? 'side-panel-documents' : 'side-panel-explorer',
    );
    const current = (commandActions.current = callbacks());
    for (const [query, tab] of [
      ['ctrl+shift+b', 'launcher'],
      ['latex', 'latex'],
      ['侧聊', 'sidechat'],
      ['diff', 'changes'],
      ['powershell', 'terminal'],
    ]) {
      filterCommands(actions, query!)[0]!.invoke();
      expect(current.openSide).toHaveBeenLastCalledWith(tab);
    }
    filterCommands(actions, '运行记录')[0]!.invoke();
    expect(current.openPanel).toHaveBeenCalledExactlyOnceWith('run');
    expect(old.openSide).not.toHaveBeenCalled();
    expect(old.openPanel).not.toHaveBeenCalled();
    expect(current.setHandoffOpen).not.toHaveBeenCalled();
  }
});

it('keeps explicit recovery paths after a failed directory read without editing the draft', () => {
  const picker = vi.fn(),
    insert = vi.fn(),
    showRules = vi.fn(),
    openSettings = vi.fn();
  const options = (source: 'library' | 'instructions', query = '') =>
    referenceOptions(
      { source: 'error', directory: source, query },
      {
        match: { source, draft: '保留这些文字。', query },
        mode: 'general',
        maxLength: 256,
        insert,
        showRules,
        openSettings,
        attachments: {
          entries: [],
          pending: false,
          addRegistered: () => false,
          setPickerOpen: picker,
        },
      },
    );
  const failed = options('library');
  expect(failed.map(({ command }) => command)).toEqual(['notice', 'instructions', 'browse']);
  expect(selectedAction(failed, undefined)).toBe(-1);
  failed[1]!.action();
  expect(showRules).toHaveBeenCalledOnce();
  const search = options('library', 'paper');
  expect(search.map((row) => row.command)).toEqual(['notice', 'browse']);
  search[1]!.action();
  expect(picker).toHaveBeenCalledExactlyOnceWith(true);
  const rules = options('instructions');
  expect(selectedAction(rules, undefined)).toBe(-1);
  rules[1]!.action();
  expect(openSettings).toHaveBeenCalledOnce();
  expect(insert).not.toHaveBeenCalled();
});
