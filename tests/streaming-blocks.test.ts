import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatContent } from '../apps/desktop/src/renderer/features/chat/chat-content.js';
import { highlightCode } from '../apps/desktop/src/renderer/features/chat/code-highlight.js';
import { inkOffsets } from '../apps/desktop/src/renderer/features/chat/stream-ink.js';

const render = (text: string, streaming = true) =>
  renderToStaticMarkup(createElement(ChatContent, { text, streaming }));

describe('streamed block transitions', () => {
  it('keeps a standalone four-column heading on screen before a split alignment row', () => {
    const heading = '## 三天的到访情况\n\n| 日期 | 到店人数 | 首次出现 | 再次到店 |';
    for (const suffix of ['', '\n| :--- | ---:', '\n| :--- | ---: | ---: | ---: |']) {
      const html = render(heading + suffix);
      expect(html).toContain('<table>');
      expect(html).not.toContain('---:');
      expect(html).not.toContain('| 日期');
    }
    expect(render(heading, false)).not.toContain('<table>');
  });
  it.each(['\n', '\n|', '\n| -', '\n| --- | :', '\r\n| --- |'])(
    'keeps a complete heading steady while the rule arrives (%j)',
    (rule) => {
      const prefix = '| 项目 | 比例 |';
      const html = render(prefix + rule);
      expect(html).toContain('<table>');
      expect(html).toContain('<th>项目</th>');
      expect(html).toContain('<th>比例</th>');
      expect(html).not.toContain('---');
      expect(render(prefix + rule, false)).not.toContain('<table>');
    },
  );
  it.each([
    '|x| + |y|',
    '| A | B |',
    '| A | B | and a comment',
    '| A | B |\n| x',
    '| # | `hi` |',
    '| | B |',
    '```\n| A | B |\n|---',
    '  `| A | B |`',
    '| A\\| B | C |',
  ])('preserves ambiguous syntax %s', (source) => {
    expect(render(source)).toEqual(render(source, false));
  });
  it('keeps partial numeric values aligned and honors new evidence or commit', () => {
    const prefix = '| 项目 | 比例 |\n|---|---|\n| A | 2.50% |\n| B | ';
    for (const value of ['3.', '1,23', '+', '−']) {
      expect(render(prefix + value).match(/data-numeric-column=/g)).toHaveLength(3);
      expect(render(prefix + value, false)).not.toContain('data-numeric-column');
      expect(render(prefix + value + ' |')).not.toContain('data-numeric-column');
    }
    expect(render(prefix + '未计算')).not.toContain('data-numeric-column');
    expect(render(prefix + '0012')).not.toContain('data-numeric-column');
    expect(render(prefix + '3.10% |')).toEqual(render(prefix + '3.10% |', false));
  });
  it('balances short comparison labels without narrowing long descriptions', () => {
    const table = '| 项目 | 甲 | 乙 |\n|---|---|---|\n| 周一 | 2 | 3 |';
    expect(render(table)).toContain('data-short-label');
    expect(render(table + '\n| 同一天重复到店也只计为一位读者 | 4 | 6 |')).not.toContain(
      'data-short-label',
    );
  });
  it('keeps unfinished math quiet and hands off the entire original equation', () => {
    const partial = '$$\n\\frac{x}{';
    const complete = partial + '2}\n$$';
    expect(render(partial)).toContain('stream-math-source');
    expect(render(partial)).not.toContain('katex-error');
    expect(render(partial, false)).toContain('katex-error');
    expect(render(complete)).toContain('<mfrac>');
    expect(render(complete)).toEqual(render(complete, false));
    expect(render(complete + '\n\n')).toEqual(render(complete, false));
  });
  it.each([
    '阅读 ',
    '- 参考 ',
    '> 查看 ',
    '| 项目 | 比例 |\n|---|---|\n| A | ',
    '| 项目 | 比例 |\n|---|---|\n| ',
  ])('keeps links inert in the active tail of %j', (prefix) => {
    for (const url of ['', 'htt', 'https://', 'https://example.', 'https://example.org/a?q=2']) {
      const partial = prefix + '[说明](' + url;
      expect(render(partial)).toContain('stream-link-label">说明</span>');
      expect(render(partial)).not.toContain('href=');
      expect(render(partial)).not.toContain('https://');
    }
    const host = 'https://example.org';
    expect(render(prefix + host + '.')).not.toContain('href=');
    expect(render(prefix + host + ' ')).toContain('href=');
    expect(render(prefix + '[说明](' + host + ')')).toContain('href=');
    expect(render(prefix + '<' + host + '>')).toContain('href=');
    expect(render(prefix + '**成本')).toContain('<strong>成本</strong>');
  });
  it('does not invent a clickable link or discard code, literals, and non-web targets', () => {
    for (const value of [
      '```\n[来源](https://x',
      '`[来源](https://x`',
      '\\[来源](https://x',
      '[编号](123',
      '[说明](file:///etc',
      '[x](javascript:alert',
    ]) {
      expect(render(value)).not.toContain('stream-link-label');
      expect(render(value)).not.toContain('href=');
    }
  });
});

describe('new prose highlights', () => {
  it('lights new list and bold text only once, even when the token closes the block', () => {
    expect(inkOffsets('回访用户。', 2, '- 回访用户。\n', false)).toEqual({ first: 0, cut: 1 });
    expect(inkOffsets('用户', 3, '**用户**', true)).toEqual({ first: 1, cut: 1 });
    expect(inkOffsets('用户', 4, '**用户**', true)).toBeUndefined();
    expect(inkOffsets('用户', 2, '用户\n', false)).toBeUndefined();
    expect(inkOffsets('用户', 0, '不同文本', false)).toBeUndefined();
  });

  it('keeps emoji, accents and joined characters intact even across chunks', () => {
    const data = '初👩🏾‍💻e\u0301乙丙';
    expect(inkOffsets(data, 0, data, false)).toEqual({ first: 0, cut: 1 });
    expect(inkOffsets(data, 2, data, false)?.first).toBe(data.indexOf('e'));
    expect(inkOffsets('e\u0301', 1, 'e\u0301', false)).toBeUndefined();
  });
});

describe('bounded code colours', () => {
  it.each([
    ['TS', 'const x = "a < b"; // checked\nlet s = "growing'],
    ['python', 'def count(values):\n  return 42  # total'],
    ['SQL', "SELECT COUNT(*) FROM reader WHERE name = 'Alice' -- note"],
    ['ps1', 'if ($name) { Write-Host "hello" } # done'],
    ['jsonc', '{"a": 123, "open": "quote'],
    ['diff', '- old\n+ new'],
  ])('preserves all source in %s even for the live prefix', (language, text) => {
    const html = renderToStaticMarkup(createElement(Fragment, null, highlightCode(text, language)));
    expect(html).toContain('class="code-token');
    expect(html.replace(/<[^>]*>/g, '')).toEqual(
      renderToStaticMarkup(createElement(Fragment, null, text)),
    );
  });
  it('keeps non-language names inert and limits token density', () => {
    expect(highlightCode('const a = 1', 'text')).toEqual('const a = 1');
    expect(render('```constructor\ntext\n```')).toContain('>constructor</span>');
    const source = 'const value = 2;\n'.repeat(4000);
    const html = renderToStaticMarkup(createElement(Fragment, null, highlightCode(source, 'ts')));
    expect(html.match(/class="code-token/g)!.length).toBeLessThanOrEqual(2000);
    expect(html.replace(/<[^>]*>/g, '')).toEqual(source);
  });
});
