import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatContent } from '../apps/desktop/src/renderer/features/chat/chat-content.js';
import { remarkOpenCodeFence } from '../apps/desktop/src/renderer/features/chat/open-code-fence.js';
import {
  highlightCode,
  highlightEnd,
} from '../apps/desktop/src/renderer/features/chat/code-highlight.js';
import { CodeBlock } from '../apps/desktop/src/renderer/features/chat/code-block.js';

const line = 'const item = read(value, "换行前"); // 复核\n';
const long = line.repeat(114);

function html(text: string, streaming: boolean) {
  return renderToStaticMarkup(createElement(ChatContent, { text, streaming })).replace(
    /_R_[\w]+_/g,
    'id',
  );
}

function exercise(source: string, rejectProbe = false, offset = 0) {
  const parsed: string[] = [];
  const parser = {
    parser: (text: string) => {
      parsed.push(text);
      const position = {
        start: { line: 1, column: 1, offset },
        end: { line: 2, column: 2, offset: 0 },
      };
      return {
        type: 'root' as const,
        position,
        children: [
          { type: 'code' as const, value: rejectProbe ? '?' : 'x', position: { ...position } },
        ],
      };
    },
  };
  remarkOpenCodeFence.call(parser);
  const tree = parser.parser(source);
  const node = tree.children[0]!;
  if (parsed[0] !== source && parsed.length === 1) {
    const lines = source.split('\n');
    expect(tree.position.end).toEqual({
      line: lines.length,
      column: lines.at(-1)!.length + 1,
      offset: source.length,
    });
    expect(node.position).toEqual(tree.position);
  }
  return { parsed, value: node.value };
}

describe('large open code fences', () => {
  it('verifies a single literal code node through the existing parser and retains the original body', () => {
    const open = '```typescript\n';
    expect(exercise(open + long)).toEqual({ parsed: [open + 'x'], value: long.slice(0, -1) });
    expect(exercise(open + long + '\t尾行  ')).toEqual({
      parsed: [open + 'x'],
      value: long + '\t尾行  ',
    });
    expect(exercise(open + long, true).parsed).toEqual([open + 'x', open + long]);
  });

  it('requires exact top-level source positions when a short introduction precedes the fence', () => {
    for (const lead of ['简要说明。\n\n', '## 名称\n\n正文\n', '字'.repeat(1023) + '\n']) {
      const prefix = lead + '```ts\n';
      const text = prefix + long;
      expect(exercise(text, false, lead.length)).toEqual({
        parsed: [prefix + 'x'],
        value: long.slice(0, -1),
      });
      expect(exercise(text).parsed).toEqual([prefix + 'x', text]);
      expect(html(text, true)).toEqual(html(text, false));
    }
  });

  it('leaves ambiguous syntax, closing delimiters and normalization to the full grammar', () => {
    for (const source of [
      '```ts\nshort',
      '    ~~~text\n' + long,
      '  ```ts\n' + long,
      '```ts title="demo"\n' + long,
      '```math\n' + long,
      '$$\n' + long,
      '```ts\r\n' + long,
      '```ts\n' + long + '\0',
      '```ts\n' + long + '\r',
      '```ts\n' + long + '```\n\n正文',
      '~~~~diff\n' + long + '   ~~~~~\t\n',
      '字'.repeat(1024) + '\n```ts\n' + long,
      '## 名称\u2028```ts\n' + long,
      '```ts\n' + long + 'const marker = "```";',
    ])
      expect(exercise(source).parsed).toEqual([source]);
  });

  it('keeps surrounding markup and code boundaries intact for possible non-code containers', () => {
    for (const lead of [
      '## 示例\n\n| 来源 | 数值 |\n|---|---|\n| 样本 | 3.5 |\n\n',
      '> 提示\n\n以下是实现。\n\n',
      '[资料]\n\n[资料]: https://example.org/\n\n',
      '1. 示例\n\n',
      '$$\n\\sqrt{2}\n$$\n\n',
      '<!-- 未闭合\n',
      '<script>\n',
      '~~~json metadata\n',
    ]) {
      const text = lead + '```ts\n' + long + '  ``';
      expect(html(text, true)).toEqual(html(text, false));
    }
    const pending = '$$\n```ts\n' + long;
    expect(html(pending, true)).toContain('stream-math-source');
    expect(html(pending, true)).not.toContain('code-block-head');
  });

  it('matches the settled parser through incomplete delimiters, raw markup and diff lines', () => {
    const plain = '<strong>原文</strong>\t[k]: https://example.org\n\n$not-math$ &lt; **bold**\n';
    const inputs = [
      '```ts\n' + long,
      '```ts\n' + long + '  ``',
      '```ts\n' + long + '  ```\n',
      '```ts\n' + long + '  ```\n\n结束。',
      '````tsx\n' + plain.repeat(82) + '```\n\t\n\n',
      '~~~diff\n' + '-取旧值\n+取新值\n'.repeat(470),
      '```python\n' + '"""some\nmulti-line\nstring\n'.repeat(180) + '  ',
      '```\n' + '\t\t😀\n\n  ending \t \n'.repeat(250) + '\n\n\n',
      '~~~text\n' + '\n'.repeat(4300),
      '```c++ \t\n' + long + '\ud803',
    ];
    for (const input of inputs) expect(html(input, true)).toEqual(html(input, false));
  });
});

describe('bounded code block tokens', () => {
  const limit = 48 * 1024;
  it('keeps UTF-16 pairs intact around the exact syntax budget', () => {
    expect(highlightEnd('a'.repeat(limit - 1))).toBe(limit - 1);
    expect(highlightEnd('a'.repeat(limit - 1) + '😄')).toBe(limit - 1);
    expect(highlightEnd('a'.repeat(limit) + '😄')).toBe(limit);
  });
  it('retains all text and the existing token grammar across the cutoff', () => {
    const inputs = [
      ['ts', '/*' + 'a'.repeat(limit - 3) + '😄 */ const later = 1;'],
      ['js', 'const value = `' + 'µµµ'.repeat(17000) + ' `;\nconst later = 0;'],
      ['diff', '-old\n+new\n'.repeat(8000) + '+last'],
      ['text', '字'.repeat(limit - 1) + '😄<literal>'],
      ['py', '"""' + 'text'.repeat(limit / 4) + '"""'],
    ] as const;
    for (const [language, body] of inputs) {
      const code = renderToStaticMarkup(createElement(CodeBlock, { code: body + '\n', language }));
      const shown = code.match(/<code[^>]*>([\s\S]*?)<\/code>/)![1];
      const original = renderToStaticMarkup(
        createElement(Fragment, null, highlightCode(body, language)),
      );
      expect(shown).toEqual(original);
    }
  });
});
