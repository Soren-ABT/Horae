import { expect, it } from 'vitest';
import { requestSignals } from '../packages/kernel/src/agent-md-signals.js';
import { buildInstructionTemplate } from '../packages/kernel/src/root-instructions.js';
import { nativePacketReplyInstructions } from '../packages/kernel/src/native-reply-instructions.js';

it.each([
  '创建独立文件',
  '帮我新建一个 LaTeX 文档',
  '请把综述另存为 `cnn-review.tex`',
  '不要只解释，保存到论文.tex',
  'Create a separate file for this review.',
  'Please save this as `results.json`.',
  'Export the LaTeX document.',
])('selects edit guidance for a file request: %s', (question) => {
  expect(requestSignals(question, 'research')).toContain('edit-requested');
});

it.each([
  '不要创建独立文件，只贴正文',
  '请勿生成新文件',
  '只读，创建 foo.md',
  '请翻译以下内容：创建 notes.md',
  'Tell me what this command does: create file.md.',
  'Translate this sentence into German: create a file named report.md.',
  '如何新建一个文档？',
  "Don't write this to disk.",
  'How do I create a separate file?',
  'Summarize this without creating a new file.',
])('chooses inspection guidance for read-only requests: %s', (question) => {
  const signals = requestSignals(question, 'general');
  expect(signals).toContain('inspect-only');
  expect(signals).not.toContain('edit-requested');
});

it.each([
  '创建一个新会话',
  '生成文件清单',
  '列出当前目录已有的 LaTeX 文件',
  'Create an example in chat.',
  '解读下面的需求\n> 创建独立文件',
  'Explain this instruction: `create a new file`',
  '翻译这段文字\n```txt\n创建独立文件\n```',
])('does not infer a file request from unrelated or quoted content: %s', (question) => {
  expect(requestSignals(question, 'coding')).not.toContain('edit-requested');
});

it('keeps incremental file delivery instructions on both transports and separates public text', () => {
  const { text } = buildInstructionTemplate({
    mode: 'research',
    tools: ['workspace.read', 'workspace.edit'],
  });
  const native = nativePacketReplyInstructions(text, {}, true, true);
  for (const instructions of [text, native]) {
    expect(instructions).toContain('When the user asks to create or save a file');
    expect(instructions).toContain('preserve originals');
    expect(instructions).toContain('small usable first version');
    expect(instructions).toContain('nextRevisionHash');
    expect(instructions).toContain('afterHash');
    expect(instructions).toContain('PROJECT_DIRECTORY');
    expect(instructions).toContain('WORKING_COPY');
  }
  expect(text).toContain('Do not repeat the sentence outside the object.');
  expect(native).not.toContain('proposal’s message string');
  expect(native).toContain(
    'Keep the request object and all tool arguments out of the public text.',
  );
});

it('withholds file execution guidance from ungranted, reasoning and commander turns', () => {
  for (const input of [
    { tools: [] },
    { tools: ['workspace.read'] },
    { tools: ['workspace.edit'], reasoning: true },
    { tools: ['workspace.edit'], reasoningSingle: true },
    { tools: ['workspace.edit'], ultraCommander: true },
  ]) {
    const { text } = buildInstructionTemplate({ mode: 'general', ...input });
    expect(text).not.toContain('When the user asks to create or save a file');
  }
});
