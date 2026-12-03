import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatContent } from '../apps/desktop/src/renderer/features/chat/chat-content.js';

function render(rows: string[]) {
  return renderToStaticMarkup(createElement(ChatContent, { text: rows.join('\n') }));
}

describe('Markdown comparison tables', () => {
  it('recognizes whole numeric columns, including formatted values, signs and missing cells', () => {
    const html = render([
      '| 做法 | 2016A | 2016B |',
      '| --- | --- | :---: |',
      '| 加热后冷却 | **93.7%** | −1,234.50 |',
      '| 静置 | — | +0.50 |',
      '| 再次加热 | １０１％ | N/A |',
    ]);
    expect(html.match(/data-numeric-column=/g)).toHaveLength(8);
    expect(html.match(/data-comparison-label=/g)).toHaveLength(1);
    expect(html).toMatch(/<th[^>]+style="text-align:center"[^>]*>2016B/);
  });

  it('preserves explicit left, center and right on numeric cells', () => {
    const html = render(['| A | B | C |', '| :--- | :---: | ---: |', '| 1 | 2 | 3 |']);
    expect(html.match(/data-numeric-column=/g)).toHaveLength(6);
    for (const alignment of ['left', 'center', 'right']) {
      expect(html.match(new RegExp('style="text-align:' + alignment + '"', 'g'))).toHaveLength(2);
    }
  });

  it.each([
    ['版本', '2.1', '2.2'],
    ['Version', '1.0', '2.0'],
    ['SKU', '12345', '12346'],
    ['编号', '1234', '1235'],
    ['记录', '0012', '0013'],
    ['记录', 'A-12', 'B-32'],
    ['记录', '20261203', '20261204'],
    ['记录', '2026-12-03', '2026-12-04'],
    ['记录', '09:30', '11:45'],
    ['记录', '1.4.2', '2.3.1'],
    ['说明', '20%', '复核中'],
    ['备注', '暂无', '—'],
  ])('keeps ambiguous or mixed column %s (%s, %s) as text', (header, first, second) => {
    const html = render([
      '| 方法 | ' + header + ' |',
      '| --- | --- |',
      '| 甲 | ' + first + ' |',
      '| 乙 | ' + second + ' |',
    ]);
    expect(html).not.toContain('data-numeric-column');
    expect(html).not.toContain('data-comparison-label');
  });
});
