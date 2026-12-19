import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { completedNativeItems } from '../packages/providers/src/native-conversation.js';
import {
  nativeToolProposal,
  nativeToolRejection,
  isolatedReadCalls,
} from '../packages/kernel/src/native-tool-proposal.js';
import { deliveryIntent } from '../packages/kernel/src/file-delivery.js';

const grants = ['workspace.edit', 'workspace.list'];
const edit = {
  type: 'function_call',
  name: 'workspace_edit',
  call_id: 'change',
  arguments: JSON.stringify({
    expectedRevisionHash: 'a'.repeat(64),
    edits: [{ op: 'create', path: 'example.md', expectedHash: null, content: 'Hello' }],
  }),
};
const invalid = {
  type: 'function_call',
  name: 'workspace_list',
  call_id: 'bad',
  arguments: '{"incorrect":true}',
};
function batch(...output: unknown[]) {
  return completedNativeItems('openai', [
    {
      type: 'native',
      provider: 'openai',
      raw: { type: 'response.completed', response: { output } },
    },
  ]);
}
describe('immutable native batch admission', () => {
  it('can keep an authorized first write when a subsequent read has bad arguments', () => {
    const pair = batch(edit, invalid);
    expect(isolatedReadCalls(pair, grants)?.map((c) => c.id)).toEqual(['change']);
    expect(nativeToolProposal(pair, undefined, false, grants)).toMatchObject({
      kind: 'tool',
      tool: { name: 'workspace.edit' },
    });
    expect(JSON.parse(nativeToolRejection(pair.calls[1]!, grants, 'not run')).status).toBe(
      'INVALID_ARGUMENTS',
    );
    expect(
      nativeToolProposal({ ...pair, toolBatchMode: 'isolated-reads-v1' }, undefined, false, grants)
        ?.kind,
    ).toBe('progress');
  });
  it('does not run past a prerequisite or partially accept an unknown, unadvertised, shared or mutating batch', () => {
    const badEdit = { ...invalid, name: 'workspace_edit' };
    for (const group of [
      batch(invalid, edit),
      batch(edit, badEdit),
      batch(edit, { ...invalid, name: 'no_tool' }),
      batch(edit, { ...invalid, arguments: '{"coordination":{},"incorrect":true}' }),
    ]) {
      expect(nativeToolProposal(group, undefined, false, grants)?.kind).toBe('progress');
    }
    expect(
      nativeToolProposal(batch(edit, invalid), undefined, false, ['workspace.list'])?.kind,
    ).toBe('progress');
    expect(
      nativeToolProposal(batch(edit, invalid), undefined, false, ['workspace.edit'])?.kind,
    ).toBe('progress');
    expect(
      JSON.parse(nativeToolRejection(batch(edit).calls[0]!, grants, 'bad sibling')),
    ).toMatchObject({ status: 'BATCH_ABORTED', executed: false });
  });
});
describe('file delivery stop check', () => {
  it('distinguishes conversational examples, constraints and reports of a blocker', () => {
    for (const q of [
      '如何创建 a.txt',
      '请勿保存 a.md',
      '只需回答如何创建 a.txt',
      'How can I save a.txt?',
      'please explain how to create a.txt',
      'do not create a.txt',
      '总结历史记录',
      '不要写入 x.md',
      '查看文件 a.txt',
    ]) {
      expect(deliveryIntent(q, '已创建 a.txt')).toBeUndefined();
    }
    for (const reply of [
      '我无法创建文件。',
      '未能写入文件。',
      '请确认是否写入？',
      'I cannot create the file.',
      'The file already exists.',
    ]) {
      expect(deliveryIntent('创建 notes.md', reply)).toBeUndefined();
    }
  });
  it('keeps restrictions in separate clauses and retains explicit denials', () => {
    expect(
      deliveryIntent('新建 notes.md，不要改动其他文件。请实际保存。', '我会创建 notes.md。'),
    ).toMatchObject({ path: 'notes.md' });
    expect(deliveryIntent('Do not create notes.md', 'I created notes.md')).toBeUndefined();
    expect(deliveryIntent('请不要真的创建 a.md', '我会创建 a.md')).toBeUndefined();
  });
  it('supports a direct request, a promise and an exact UTF-8 literal', () => {
    expect(
      deliveryIntent('请在项目中新建 notes.md，内容精确为“夏日”。', '我会创建 notes.md'),
    ).toEqual({
      locale: 'zh',
      path: 'notes.md',
      expected: createHash('sha256').update('夏日').digest('hex'),
    });
    expect(deliveryIntent('Create docs/notes.md', 'I have created docs/notes.md.')).toMatchObject({
      path: 'docs/notes.md',
      locale: 'en',
    });
    expect(deliveryIntent('创建独立文件', '已生成综述文件。')).toMatchObject({ locale: 'zh' });
  });
});
