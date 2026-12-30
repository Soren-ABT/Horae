import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatContent } from '../apps/desktop/src/renderer/features/chat/chat-content.js';
import { markdownBatches } from '../apps/desktop/src/renderer/features/chat/streaming-markdown.js';

function render(text: string, streaming = true) {
  return renderToStaticMarkup(createElement(ChatContent, { text, streaming })).replace(
    /_R_[\w]+_/g,
    'id',
  );
}

describe('streaming Markdown presentation', () => {
  it('styles a pending bold or inline code span without changing the committed text', () => {
    const bold = '建议先**检查输入';
    expect(render(bold)).toContain('建议先<strong>检查输入</strong>');
    expect(render(bold + '*')).toEqual(render(bold + '**', false));
    expect(render(bold, false)).toContain(bold);
    const code = '打开 `src/main.ts';
    expect(render(code)).toContain('打开 <code>src/main.ts</code>');
    expect(render(code, false)).toContain(code);
  });

  it.each([
    '指数 x**y',
    '保留 \\*\\*转义',
    '\\**转义',
    '\\`转义',
    '```text\n**未完成',
    '~~~~\n`this is source',
    '`**literal`',
    '```js\nconst a = 1;\n```',
    '[$x$](https://example.org/)',
    '<script>alert("**x")</script>',
  ])('does not infer markup inside %s', (source) => {
    expect(render(source)).toEqual(render(source, false));
  });

  it('defers navigation while a URL is still growing and preserves complete links', () => {
    const url = 'https://example.org/repo';
    expect(render(url)).not.toContain('href=');
    expect(render(url, false)).toContain('href="' + url + '"');
    expect(render('[详情](' + url)).not.toContain('href=');
    expect(render('[详情](' + url + ')')).toContain('href="' + url + '"');
  });

  it('keeps a bounded number of unchanged batches when prose grows', () => {
    const text = '这一段的内容不会改变。\n\n'.repeat(500);
    const batches = markdownBatches(text + '结果');
    expect(batches.length).toBeGreaterThan(3);
    expect(batches.length).toBeLessThan(10);
    expect(batches.join('')).toEqual(text + '结果');
    expect(markdownBatches(text + '结果如下').slice(0, -1)).toEqual(batches.slice(0, -1));
  });

  it.each(['\n', '\r\n'])('previews a link label after a line break (%#)', (separator) => {
    const lead = '第一行。' + separator + '第二行 ';
    const target = '[查看结果](https://example.org/report';
    for (const pending of [target.slice(0, 10), target, target + '.']) {
      const preview = render(lead + pending);
      expect(preview).toContain('第二行 <span class="stream-link-label">查看结果</span>');
      expect(preview).not.toContain('href=');
    }
    expect(render(lead + target + ')')).toEqual(render(lead + target + ')', false));
    expect(render(lead + '\\' + target)).not.toContain('stream-link-label');
    expect(render(lead + '`' + target)).not.toContain('stream-link-label');
    expect(render(lead + '&amp; ' + target)).not.toContain('stream-link-label');
  });

  const long = '测试内容。'.repeat(210);
  it.each([
    '````c++\n' + long + '\n```\n\n**原样保留**\n````',
    '~~~\n' + long + '\n\n第二段\n~~~',
    '$$\n' + long + '\n\nx\n$$',
    '1. ' + long + '\n\n   续段\n\n2. 第二步',
    '- ' + long + '\n\n- 第二项',
    '> ' + long + '\n>\n> 引文续段',
    '    ' + long + '\n\n    代码续段',
    '\n'.repeat(1200) + '第一段',
    long + '\n　\n同一段',
    '  ```\n' + long + '\n\n代码续段\n  ```',
    '[来源]\n\n' + long + '\n\n[来源]: https://example.org',
    '开始[^1]\n\n' + long + '\n\n[^1]: 脚注',
    '<script>\n' + long + '\n\n保持隐藏\n</script>',
  ])('keeps an indivisible construct together (#%#)', (text) => {
    expect(markdownBatches(text)).toEqual([text]);
  });

  it('matches settled Markdown across table, math, code and heading boundaries', () => {
    const text = [
      long,
      '| 类型 | 值 |\n| --- | --- |\n| 估计 | 12 |',
      '$$x^2$$',
      '```c++\nint main() {}\n```',
      long,
      '## 结论',
    ].join('\n\n');
    expect(markdownBatches(text)).toHaveLength(3);
    const preview = render(text);
    expect(preview).toContain('aria-label="代码自动换行"');
    expect(preview).toContain('language-c++');
    expect(preview).toEqual(render(text, false));
  });
});
