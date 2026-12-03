import { expect, test } from 'vitest';
import { parseHostCommand } from '../packages/contracts/src/host-command.js';

test('literal argv preserves Windows paths, empty arguments and quoted shell punctuation', () => {
  expect(parseHostCommand(String.raw`rg "foo|bar" "C:\work tree\data" "" 'a>b'`)).toEqual({
    ok: true,
    command: {
      type: 'command',
      executable: 'rg',
      args: ['foo|bar', 'C:\\work tree\\data', '', 'a>b'],
    },
  });
  expect(parseHostCommand(String.raw`node 'first'"last" "C:\dir\\" "one\"two"`)).toEqual({
    ok: true,
    command: { type: 'command', executable: 'node', args: ['firstlast', 'C:\\dir\\', 'one"two'] },
  });
});

test('malformed or compound commands are rejected before any job is submitted', () => {
  expect(parseHostCommand('rg "missing')).toEqual({
    ok: false,
    reason: 'UNTERMINATED_QUOTE',
    offset: 3,
  });
  expect(parseHostCommand('rg x | rg y')).toEqual({
    ok: false,
    reason: 'UNSUPPORTED_OPERATOR',
    offset: 5,
  });
  expect(parseHostCommand('rg x\nrg y')).toEqual({
    ok: false,
    reason: 'CONTROL_CHARACTER',
    offset: 4,
  });
});
