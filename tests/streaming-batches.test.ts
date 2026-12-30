import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatContent } from '../apps/desktop/src/renderer/features/chat/chat-content.js';
import {
  createMarkdownBatcher,
  markdownBatches,
} from '../apps/desktop/src/renderer/features/chat/streaming-markdown.js';

const paragraph = '先核对 `delta` 和 **结果**，本轮仅报告 x < 0.25 且 y <= 4 的记录。\n\n';
const long = '样本值'.repeat(390);
const fences = [
  '````tsx\n<Panel value={x < y} />\n\n```\n' + long + '\n\n## 代码内\n````',
  '~~~text\n' + long + '\n\n## 不是标题\n~~~',
  '$$\n' + long + '\n\n\\frac{1}{2}\n$$',
  '  ```python\n' + long + '\n\n### 不是标题\n  ```',
  '1. ' + long + '\n\n   仍在第一项\n\n2. 第二项',
  '- ' + long + '\n\n- 第二项',
  '<script>\n' + long + '\n\n## 隐藏内容\n</script>',
  '<!--\n' + long + '\n\n## 尚未结束\n-->',
  '<?operation\n' + long + '\n\n## 忽略\n?>',
  '<![CDATA[\n' + long + '\n\n## 原样文本\n]]>',
];

describe('incremental reply batches', () => {
  it('keeps comparison prose incremental without splitting ambiguous blocks', () => {
    const text = paragraph.repeat(180);
    const split = createMarkdownBatcher();
    const blocks = split(text);
    expect(blocks.length).toBeGreaterThan(5);
    expect(blocks.at(-1)!.length).toBeLessThan(1100);
    expect(split(text + '新句子').slice(0, -1)).toEqual(blocks.slice(0, -1));
    for (const block of fences) {
      expect(markdownBatches(block)).toEqual([block]);
      expect(split(text + block).at(-1)).toContain(block);
    }
  });

  it('invalidates a completed prefix when a later definition affects earlier content', () => {
    const split = createMarkdownBatcher();
    const start = '[来源]\n\n' + paragraph.repeat(60);
    const prefix = split(start);
    expect(prefix.length).toBeGreaterThan(1);
    const partial = start + '[来源]';
    expect(split(partial).length).toBeGreaterThan(1);
    for (const suffix of [':', ': https://example.org\n', '\n[^1]: 脚注', '\r单独回车']) {
      expect(split(partial + suffix)).toEqual([partial + suffix]);
    }
    expect(split(start)).toEqual(prefix);
    expect(split('修正' + start)).toEqual(markdownBatches('修正' + start));
    expect(split('')).toEqual(['']);
  });

  it('agrees with a fresh scan for split delimiters, discarded renders and concurrent replies', () => {
    const split = createMarkdownBatcher();
    const other = createMarkdownBatcher();
    const blocks = [
      '## 摘要 👩🏾‍💻',
      '| 来源 | 值 |\n|---|---:|\n| 甲 | 30% |',
      '$$\n\\sqrt{2}\n$$',
      ...fences,
      '参见 [记录](https://example.org/read)',
    ];
    const texts = blocks.map((block, i) => {
      const text = paragraph.repeat(53) + block + '\n\n' + paragraph.repeat(48);
      return i % 2 ? text.replaceAll('\n', '\r\n') : text;
    });
    let i = 0;
    for (const text of texts) {
      for (let at = 0; at < text.length; at += 1 + (++i % 97)) {
        const prefix = text.slice(0, at);
        const blocks = split(prefix);
        expect(blocks).toEqual(markdownBatches(prefix));
        expect(blocks.join('')).toBe(prefix);
        if (i % 11 === 0) {
          expect(other(text)).toEqual(markdownBatches(text));
          expect(split(prefix + '[a]: b')).toEqual([prefix + '[a]: b']);
          expect(split(prefix)).toEqual(blocks);
        }
      }
    }
  });

  it('renders settled prose, links, formulas and fences identically to one document', () => {
    const render = (text: string, streaming: boolean) =>
      renderToStaticMarkup(createElement(ChatContent, { text, streaming })).replace(
        /_R_[\w]+_/g,
        'id',
      );
    const prefix = paragraph.repeat(27);
    for (const sample of [
      '## 结果\n\n| 指标 | 数值 |\n| --- | --- |\n| 乙 | 1.3% |',
      '$$\n\\frac{x}{2}<3\n$$',
      '```tsx\n<Panel x={3} />\n```',
      '见 [公式]\n\n[公式]: https://example.org/',
      '脚注[^key]\n\n[^key]: 已复核',
      '保留本段。\n\n<script>\n\n不可见\n\n</script>',
    ]) {
      const text = prefix + sample + '\n\n' + prefix + '完毕。';
      expect(render(text, true)).toEqual(render(text, false));
    }
  });
});
