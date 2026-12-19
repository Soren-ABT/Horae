import type { TexSyncPoint } from '../shared/document-workbench.js';

export type PdfPosition = Pick<TexSyncPoint, 'page' | 'x' | 'y'>;
export type TexNavigation = {
  target: TexSyncPoint | null;
  onPosition: (position: PdfPosition) => void;
};

export function sourceAtPoint(points: readonly TexSyncPoint[], click: PdfPosition) {
  let line: number | null = null;
  let best = Infinity;
  for (const point of points) {
    if (point.page !== click.page) continue;
    // SyncTeX records the baseline. A click usually lands a little above it.
    const dy = Math.abs(point.y - (click.y + 3));
    const dx = Math.abs(point.x - click.x);
    if (dy > 7 || dx > 90) continue;
    const score = dy + dx / 16;
    if (score < best) {
      line = point.line;
      best = score;
    }
  }
  return line;
}
