import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatContent } from '../apps/desktop/src/renderer/features/chat/chat-content.js';

const render = (text: string) => renderToStaticMarkup(createElement(ChatContent, { text }));
describe('untrusted conversation content reading', () => {
  it('keeps the long-reply fallback in the prose font and preserves literal text and line breaks', () => {
    const long = '一'.repeat(131073) + '\n<sample>';
    const html = render(long);
    expect(html).toContain('class="chat-content chat-prose"');
    expect(html).toContain('\n&lt;sample&gt;');
    expect(html).not.toContain('<pre');
  });
  it('retains the requested lines and keeps hard breaks, paragraphs and fenced code distinct', () => {
    const html = render('决定：甲先\n交接：十二点  \n待确认：时长\n\n```text\n甲\n乙\n```');
    expect(html.match(/<br\s*\/?\s*>/g)).toHaveLength(2);
    expect(html).toContain('甲\n乙');
  });
  it('renders natural markdown, code, tables and native MathML without raw HTML', () => {
    const html = render(
      '# Result\n\n**Checked statement**\n\n| x | y |\n|---|---|\n| 1 | 2 |\n\n```ts\nconst x = 1;\n```\n\n$$x^2+\\frac{1}{2}$$',
    );
    expect(html).toContain('<h1>Result</h1>');
    expect(html).toContain('<strong>Checked statement</strong>');
    expect(html).toContain('<table>');
    expect(html).toContain('language-ts');
    expect(html).toContain('<math');
    expect(html).toContain('<mfrac>');
    expect(html).not.toContain('style=');
  });
  it('does not turn model HTML, scripts, handlers or unsafe protocols into app privileges', () => {
    const html = render(
      '<script>window.horae.shutdownAndExit()</script>\n\n<img src=x onerror=alert(1)>\n\n[run](javascript:alert%281%29)\n\n[local](file:///C:/secret)\n\n[paper](https://example.org/paper)',
    );
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('onerror=');
    expect(html).not.toContain('href="javascript');
    expect(html).not.toContain('href="file:');
    expect(html).toContain('href="https://example.org/paper"');
  });
  it('does not enable trusted KaTeX HTML commands or carry macros between messages', () => {
    const malicious = render('$$\\href{javascript:alert(1)}{click}$$');
    expect(malicious).not.toContain('href="javascript');
    const first = render('$$\\gdef\\privateMacro{PRIVATE_VALUE}x$$');
    const second = render('$$\\privateMacro$$');
    expect(first).toContain('<math');
    expect(second).not.toContain('PRIVATE_VALUE');
  });
});
