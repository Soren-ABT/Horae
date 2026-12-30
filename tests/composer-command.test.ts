import { describe, expect, it } from 'vitest';
import {
  actionIndex,
  composerCommand,
  composerDirectory,
  matchingActions,
  selectedAction,
} from '../apps/desktop/src/renderer/features/chat/composer-command.js';

const command = (s: string) => composerCommand(s, s.length, s.length);

describe('native composer command completion', () => {
  it('matches an unfinished command only at the end of the last line', () => {
    expect(command('/')).toEqual({ query: '', draft: '' });
    const draft = '保留 这个\t断言。\n\n/earlier\n';
    expect(command(draft + '/PLan')).toEqual({ query: 'plan', draft });
    expect(command('/计划')).toEqual({ query: '计划', draft: '' });
    expect(command('/a-b_12')).toEqual({ query: 'a-b_12', draft: '' });
    expect(command('/' + 's'.repeat(32))).toBeTruthy();
    expect(command('/' + 's'.repeat(33))).toBeNull();
    expect(composerCommand('/plan', 0, 5)).toBeNull();
    expect(composerCommand('/plan', 2, 2)).toBeNull();
  });

  it('leaves paths, literal slash text, URLs and empty lines intact', () => {
    for (const s of [
      '',
      '\n',
      '3/4',
      '/plan\n',
      ' /plan',
      '/ plan',
      '//',
      '//share',
      '/a/b',
      '/x.js',
      'C:\\data',
      'https://example.org/',
      'x /plan',
      '/plan ',
      '/.git',
    ]) {
      expect(command(s), s).toBeNull();
    }
  });

  it('normalizes the command only, and leaves fenced code intact', () => {
    const prefix = '设计 Ａ 和代码 ／\n';
    expect(command(prefix + '／ＰＬＡＮ')).toEqual({ query: 'plan', draft: prefix });
    for (const text of [
      '~~~bash\n/plan',
      '\x60\x60\x60sh\n/foo',
      '~~~~\n~~~\n/skills',
      '   \x60\x60\x60js\n\x60\x60\x60 extra\n/plan',
    ])
      expect(command(text)).toBeNull();
    expect(command('~~~~\n~~~~~\n/skills')).toEqual({ query: 'skills', draft: '~~~~\n~~~~~\n' });
  });

  it('does not move the active action to the row replacing it', () => {
    const list = [{ command: 'notice', disabled: true }, { command: 'first' }, { command: 'next' }];
    expect(selectedAction(list, undefined)).toBe(-1);
    expect(selectedAction(list, 'first')).toBe(1);
    expect(selectedAction(list.slice(1), 'first')).toBe(0);
    expect(selectedAction(list.slice(2), 'first')).toBe(-1);
    expect(
      selectedAction([{ command: 'mode', disabled: true }, { command: 'model' }], 'mode'),
    ).toBe(-1);
    expect(actionIndex(list, selectedAction(list, undefined), 1)).toBe(1);
  });

  it('requires a complete skill prefix and a delimiter outside a code fence', () => {
    const complete = (s: string) => composerDirectory(s, s.length, s.length);
    expect(complete('Ａ \n／ＳＫＩＬＬＳ　ＰＲＯＯＦ')).toEqual({
      draft: 'Ａ \n',
      source: 'skills',
      query: 'PROOF',
    });
    expect(complete('/技能 核对 证据')).toEqual({
      draft: '',
      source: 'skills',
      query: '核对 证据',
    });
    expect(complete('/skills ')).toEqual({ draft: '', source: 'skills', query: '' });
    expect(complete('/skills IEEE 英文')).toMatchObject({ query: 'IEEE 英文' });
    for (const value of [
      '/',
      '/skills',
      '/s ',
      '/skills/foo',
      ' /skills ',
      '~~~shell\n/skills proof',
      '\x60\x60\x60\n/skills something',
      '/skills ./file',
      '/skills @{',
      '/skills ' + 'x'.repeat(125),
    ]) {
      expect(complete(value), value).toBeNull();
    }
    expect(composerDirectory('/skills proof', 8, 8)).toBeNull();
    expect(complete('x\n/MCP list_files')).toEqual({
      source: 'mcp',
      query: 'list_files',
      draft: 'x\n',
    });
    expect(complete('/mcp ')).toMatchObject({ source: 'mcp', query: '' });
    expect(complete('/mcp')).toBeNull();
    expect(complete('~~~\n/mcp tools')).toBeNull();
  });

  it('indexes only registered actions and preserves within-group order', () => {
    const entries = [
      { label: 'Plan' },
      { command: 'one', label: 'Planning help' },
      { command: 'plans', label: '所有计划' },
      { command: 'plan', label: '计划' },
      { command: 'plan-b', label: 'Plan B' },
    ];
    const matched = (q: string) => matchingActions(entries, q).map((a) => a.command);
    expect(matched('plan')).toEqual(['plan', 'plans', 'plan-b', 'one']);
    expect(matched('计划')).toEqual(['plan', 'plans']);
    expect(matched('')).toEqual(['one', 'plans', 'plan', 'plan-b']);
    expect(matched('unknown')).toEqual([]);
  });

  it('skips disabled results, including at both wrap boundaries', () => {
    const list = [{ disabled: true }, {}, { disabled: true }, {}, { disabled: true }];
    expect(actionIndex(list, -1, 1)).toBe(1);
    expect(actionIndex(list, -1, -1)).toBe(3);
    expect(actionIndex(list, 3, 1)).toBe(1);
    expect(actionIndex(list, 1, -1)).toBe(3);
    expect(actionIndex([{ disabled: true }], -1, 1)).toBe(-1);
    expect(actionIndex([], -1, 1)).toBe(-1);
  });
});
