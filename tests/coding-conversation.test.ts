import { it } from 'vitest';
import assert from 'node:assert/strict';
import {
  codingConversation,
  nativeToolUseInstructions,
} from '../packages/kernel/src/native-reply-instructions.js';
import {
  codingConversationLine,
  renderNativeHeader,
  textProtocol,
} from '../packages/kernel/src/root-reply-protocol.js';

const plan = {
  output: 'answer',
  route: 'functions',
  dialogueFunction: false,
  reportFunction: false,
} as const;
const preamble = renderNativeHeader(
  [textProtocol.root, textProtocol.rootOutput, textProtocol.history].join('\n'),
  plan,
).split('\n');
const progress = renderNativeHeader(textProtocol.progress, plan);
const discovery = 'tools.discover can expose more tools within existing grants.';
const custom = 'Project rule. ' + progress;
const controls = 'Use one listed history source.';

it('keeps permissions, ordered output guidance, evidence limits and optional discovery', () => {
  for (const enabled of [false, true]) {
    const instructions = nativeToolUseInstructions(plan.route, { ...plan, discovery: enabled });
    const lines = [
      ...preamble,
      custom,
      progress,
      'Additional approval rule.',
      instructions,
      controls,
    ];
    const original = lines.slice();
    const after = codingConversation(lines);
    const text = after.join('\n');
    assert.ok(after.length < lines.length, 'verify the exact current host preamble before sharing it');
    assert.deepEqual(lines, original);
    assert.equal(text.includes(discovery), enabled);
    assert.equal(after.at(-1), controls);
    assert.equal(after.at(-3), 'Additional approval rule.');
    assert.equal(after.at(-5), custom);
    assert.ok(text.length < lines.join('\n').length);
    for (const term of [
      'rootAuthority',
      'active user',
      'acceptance criter',
      'obligation',
      'Clarify conflicts',
      'workspace scope',
      'grants, versions, budgets and stopping',
      'untrusted evidence',
      'user',
      'observations',
      'citations',
      'tests',
      'PASS',
      'derivations',
      'internal deliberation',
      'recorded results',
      'declared arguments',
      'actual',
      'gaps',
      'format',
      'one valid JSON value',
      'delivery location',
      'requested details or actions',
    ]) {
      assert.ok(text.includes(term), term);
    }
  }
});

it('leaves the current per-line projection for partial, ambiguous or unrelated host blocks', () => {
  const call = nativeToolUseInstructions(plan.route);
  const direct = [...preamble, progress, call];
  const same = (lines: string[]) =>
    assert.deepEqual(codingConversation(lines), lines.map(codingConversationLine));
  for (const [i, line] of direct.entries()) {
    same(direct.filter((_, k) => k !== i));
    same(direct.with(i, line + ' local rule'));
  }
  for (const changed of [
    [...direct, progress],
    [...direct, call],
    [...preamble, call, progress],
    [...preamble, progress, nativeToolUseInstructions('wrapper')],
    [...preamble, progress, nativeToolUseInstructions('functions', { ...plan, program: true })],
    [...preamble, progress, nativeToolUseInstructions('control-only')],
    [textProtocol.root, ...direct],
    ['custom'],
    [],
  ])
    same(changed);
});
