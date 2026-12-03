import { expect, it } from 'vitest';
import { pageLayout, type LayoutItem } from '../packages/documents/src/layout.js';
import {
  PdfPageLayoutSchema,
  VisualPageResultSchema,
} from '../packages/contracts/src/document-block.js';
it('orders two columns by geometry while every block retains exact original byte ranges', () => {
  let offset = 0;
  const items: LayoutItem[] = [
    ['Left opening paragraph', 20, 700, 240, 12],
    ['Right opening paragraph', 330, 700, 240, 12],
    ['Left closing paragraph', 20, 670, 240, 12],
    ['Right closing paragraph', 330, 670, 240, 12],
  ].map(([text, x, y, width, height]) => {
    const item = {
      text: String(text),
      offsetBytes: offset,
      x: Number(x),
      y: Number(y),
      width: Number(width),
      height: Number(height),
    };
    offset += Buffer.byteLength(item.text);
    return item;
  });
  const source = Buffer.from(items.map((i) => i.text).join(''));
  const layout = PdfPageLayoutSchema.parse(pageLayout(items, 600, 800, 'a'.repeat(64), 0));
  expect(layout.diagnostics).toContain('MULTI_COLUMN_GEOMETRY');
  expect(
    layout.blocks.map((b) =>
      source.subarray(b.offsetBytes, b.offsetBytes + b.lengthBytes).toString(),
    ),
  ).toEqual([
    'Left opening paragraph',
    'Left closing paragraph',
    'Right opening paragraph',
    'Right closing paragraph',
  ]);
  expect(layout.blocks[0]!.bbox[0]).toBeCloseTo(20 / 600);
});
it('exposes formula, table, footnote and garbled-text uncertainty without modifying original text', () => {
  let offset = 0;
  const items = [
    ['Table 1: measured values', 20, 720, 150, 12],
    ['trial', 20, 700, 30, 12],
    ['load', 100, 700, 30, 12],
    ['17 N', 180, 700, 30, 12],
    ['E = m c2', 20, 650, 100, 12],
    ['uncertain � glyph', 20, 600, 120, 12],
    ['1 measured at 20 C', 20, 30, 100, 8],
  ].map(([text, x, y, width, height]) => {
    const item = {
      text: String(text),
      offsetBytes: offset,
      x: Number(x),
      y: Number(y),
      width: Number(width),
      height: Number(height),
    };
    offset += Buffer.byteLength(item.text);
    return item;
  });
  const layout = pageLayout(items, 600, 800, 'a'.repeat(64), 0);
  expect(layout.blocks.map((b) => b.type)).toEqual([
    'CAPTION',
    'TABLE',
    'FORMULA',
    'PARAGRAPH',
    'FOOTNOTE',
  ]);
  expect(layout.blocks.filter((b) => b.requiresVisual)).toHaveLength(3);
  expect(layout.blocks[1]!.relatedIds).toContain(layout.blocks[0]!.id);
  expect(
    VisualPageResultSchema.safeParse({ status: 'BLANK', blocks: [], issues: [] }).success,
  ).toBe(true);
  expect(
    VisualPageResultSchema.safeParse({ status: 'EXTRACTED', blocks: [], issues: [] }).success,
  ).toBe(false);
});
