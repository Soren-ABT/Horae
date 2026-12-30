import { it } from 'vitest';
import assert from 'node:assert/strict';
import {
  buildInstructionTemplate,
  codingToolLine,
  codingDelivery,
} from '../packages/kernel/src/root-instructions.js';

function step(outputTokens: number, smallerEdits: number) {
  const template = buildInstructionTemplate({
    mode: 'coding',
    tools: ['workspace.edit'],
    deliveryGuide: { outputTokens, smallerEdits },
  });
  const line = template.text.split('\n').find((text) => text.startsWith('For requested files,'));
  assert.ok(line);
  return line;
}

it('keeps the whole edit budget sentence pair after stable delivery steps only in coding headers', () => {
  const first = step(4096, 0);
  let common = '';
  for (const [outputTokens, attempt, cap] of [
    [4096, 0, 1194],
    [4096, 1, 900],
    [4096, 2, 400],
    [4096, 3, 160],
    [256, 3, 80],
    [16384, 0, 2200],
  ] as const) {
    const line = step(outputTokens, attempt);
    const budget =
      'Aim for at most ' +
      cap +
      ' new characters per edit including code. Leave room for quoting and the complete tool envelope.';
    assert.equal(line, first.replace('1194', String(cap)));
    assert.ok(line.includes(budget + ' For an open-ended file'));
    const stable = line.replace(budget + ' ', '');
    if (!common) common = stable;
    assert.equal(stable, common);
    const result = codingToolLine(line);
    assert.equal(result, stable + ' ' + budget);
    assert.equal(codingToolLine(result), result);
  }
  for (const modified of [
    first + ' Extra rule.',
    first.slice(1),
    first.replace('1194', '2201'),
    first.replace('1194', '79'),
    first.replace('1194', '01194'),
    first.replace('use append', 'never append'),
  ])
    assert.equal(codingToolLine(modified), modified);
});

it('shares edit guidance only across the complete adjacent host lines', () => {
  const build = (smallerEdits: number) =>
    buildInstructionTemplate({
      mode: 'coding',
      tools: ['workspace.edit'],
      deliveryGuide: { outputTokens: 4096, smallerEdits },
    }).text.split('\n');
  const lines = build(0);
  const i = lines.indexOf(step(4096, 0));
  assert.ok(i >= 0);
  const group = lines.slice(i, i + 3);
  for (const [count, limit] of [1194, 900, 400, 160].entries()) {
    const original = build(count);
    const copy = original.slice();
    const out = codingDelivery(original).map(codingToolLine);
    assert.deepEqual(original, copy);
    assert.ok(out.join('\n').length < original.map(codingToolLine).join('\n').length);
    const sentence =
      'Aim for at most ' +
      limit +
      ' new characters per edit including code. Leave room for quoting and the complete tool envelope.';
    assert.ok(out[i]!.endsWith(sentence));
    for (const term of [
      'independently useful',
      'append with content',
      'latest file hash',
      'unique preceding anchor',
      'latest OK receipt',
      'first unfinished section',
      'Reinspect after interruption or revision change',
      'workspace.edit',
      'read-only and chat-only',
      'Examples grant no edits',
      'preserve originals',
      'fresh relative paths',
      'workspaceAccess.revisionHash',
      'nextRevisionHash',
      'afterHash',
      'Verify final paths and contents',
      'Approval covers one revision',
      'CONFLICT',
      'LIMIT_EXCEEDED',
      'source hashes, versions and ranges',
      'nextCursor/nextOffsetBytes',
      'negative claims',
      'cannot retract disclosures',
      'purpose and target',
      'host obtains approval',
      'denials and expiry without retry or bypass',
      'Continue permitted work',
    ])
      assert.ok(out.join('\n').includes(term), term);
  }
  for (const [k, line] of group.entries()) {
    for (const changed of [
      group.with(k, line + ' Extra local rule.'),
      group.filter((_, j) => j !== k),
      [...group, line],
      [line, ...group],
    ])
      assert.deepEqual(codingDelivery(changed), changed);
  }
  for (const changed of [
    [group[0]!, 'Preserve this.', ...group.slice(1)],
    [...group.slice(0, 2), 'Preserve this.', group[2]!],
    group.with(0, group[0]!.replace('1194', '99.9')),
    group.with(0, group[0]!.replace('1194', '2201')),
    group.with(0, group[0]!.replace('1194', '79')),
    group.with(0, group[0]!.replace('1194', '01194')),
    group.with(0, group[0]!.replace('use append', 'never append')),
  ])
    assert.deepEqual(codingDelivery(changed), changed);
});
