import { createHash } from 'node:crypto';
import type { PdfPageLayout } from '../../contracts/src/document-block.js';
export interface LayoutItem {
  text: string;
  offsetBytes: number;
  x: number;
  y: number;
  width: number;
  height: number;
}
/** Geometric ordering leaves the original extracted bytes intact and exposes uncertain structures for visual review. */
export function pageLayout(
  items: LayoutItem[],
  width: number,
  height: number,
  originalHash: string,
  pageIndex: number,
): PdfPageLayout {
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  const meaningful = items.filter(
    (i) => i.text.trim() && [i.x, i.y, i.width, i.height].every(Number.isFinite),
  );
  const rows: LayoutItem[][] = [];
  for (const item of meaningful) {
    const last = rows.at(-1);
    if (
      last &&
      Math.abs(last[0]!.y - item.y) < Math.max(2, item.height * 0.35) &&
      !(
        item.x - (last.at(-1)!.x + last.at(-1)!.width) > width * 0.06 &&
        (item.width > width * 0.22 || last.at(-1)!.width > width * 0.22)
      ) &&
      item.offsetBytes === last.at(-1)!.offsetBytes + Buffer.byteLength(last.at(-1)!.text)
    )
      last.push(item);
    else rows.push([item]);
  }
  const blocks = rows.slice(0, 4096).map((row, index) => {
    const text = row.map((i) => i.text).join('');
    const left = Math.min(...row.map((i) => i.x)),
      right = Math.max(...row.map((i) => i.x + i.width));
    const top = Math.max(...row.map((i) => i.y + i.height)),
      bottom = Math.min(...row.map((i) => i.y));
    const x = clamp(left / width),
      y = clamp(1 - top / height);
    const type = /^(?:fig(?:ure)?\.?|图|table\s*\d|表\s*\d)/i.test(text.trim())
      ? ('CAPTION' as const)
      : /[∑∫√∀∃≈≠≤≥]|\$.*\$|\b\w+\s*=\s*\w/.test(text)
        ? ('FORMULA' as const)
        : row.length >= 3 &&
            row.some((i, n) => n > 0 && i.x - (row[n - 1]!.x + row[n - 1]!.width) > i.height * 2)
          ? ('TABLE' as const)
          : y > 0.85 && Math.max(...row.map((i) => i.height)) < 10
            ? ('FOOTNOTE' as const)
            : text.trim().length < 140 &&
                (Math.max(...row.map((i) => i.height)) > 16 || /^\d+(?:\.\d+)*\s+\S/.test(text))
              ? ('HEADING' as const)
              : ('PARAGRAPH' as const);
    return {
      id:
        'pdf-block-' +
        createHash('sha256')
          .update(`${originalHash}:${pageIndex}:${row[0]!.offsetBytes}`)
          .digest('hex')
          .slice(0, 32),
      type,
      offsetBytes: row[0]!.offsetBytes,
      lengthBytes: Buffer.byteLength(text),
      bbox: [
        x,
        y,
        Math.min(1 - x, clamp((right - left) / width)),
        Math.min(1 - y, clamp((top - bottom) / height)),
      ] as [number, number, number, number],
      order: index,
      relatedIds: [] as string[],
      requiresVisual: ['TABLE', 'FORMULA'].includes(type) || /�/.test(text),
    };
  });
  const narrow = blocks.filter((b) => b.bbox[2] < 0.48);
  const columns =
    narrow.some((b) => b.bbox[0] < 0.25) &&
    narrow.some((b) => b.bbox[0] > 0.48) &&
    narrow.length > blocks.length * 0.6;
  // Full-width headings divide column bands; within each band, read the left column then right.
  const separators = blocks.filter((b) => b.bbox[2] >= 0.55).sort((a, b) => a.bbox[1] - b.bbox[1]);
  const band = (b: (typeof blocks)[number]) =>
    separators.filter((s) => s.bbox[1] < b.bbox[1] - 0.005).length;
  blocks.sort(
    (a, b) =>
      band(a) - band(b) ||
      (columns ? Number(a.bbox[0] > 0.48) - Number(b.bbox[0] > 0.48) : 0) ||
      a.bbox[1] - b.bbox[1] ||
      a.bbox[0] - b.bbox[0],
  );
  blocks.forEach((b, order) => {
    b.order = order;
    if (['TABLE', 'FORMULA', 'CAPTION', 'FOOTNOTE'].includes(b.type))
      b.relatedIds = blocks
        .filter((other) => other.id !== b.id && Math.abs(other.bbox[1] - b.bbox[1]) < 0.12)
        .slice(0, 16)
        .map((other) => other.id);
  });
  return {
    version: 'geometry-v1',
    width,
    height,
    blocks,
    diagnostics: [
      ...(columns ? ['MULTI_COLUMN_GEOMETRY'] : []),
      ...(meaningful.some((i) => /�/.test(i.text)) ? ['GARBLED_TEXT_REQUIRES_VISUAL'] : []),
      ...(rows.length > 4096 ? ['LAYOUT_BLOCK_LIMIT_REQUIRES_VISUAL'] : []),
    ],
  };
}
