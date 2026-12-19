import { expect, it } from 'vitest';
import { sourceAtPoint } from '../apps/desktop/src/renderer/latex-sync.js';

const points = [
  { page: 1, line: 10, x: 100, y: 120 },
  { page: 1, line: 12, x: 100, y: 132 },
  { page: 1, line: 19, x: 335, y: 120 },
  { page: 2, line: 31, x: 100, y: 120 },
];

it('uses the clicked page, column and baseline for inverse search', () => {
  expect(sourceAtPoint(points, { page: 1, x: 134, y: 126 })).toBe(12);
  expect(sourceAtPoint(points, { page: 1, x: 340, y: 116 })).toBe(19);
  expect(sourceAtPoint(points, { page: 2, x: 133, y: 120 })).toBe(31);
});

it('leaves unmapped pages and margins alone', () => {
  expect(sourceAtPoint(points, { page: 1, x: 100, y: 320 })).toBeNull();
  expect(sourceAtPoint(points, { page: 1, x: 490, y: 117 })).toBeNull();
  expect(sourceAtPoint(points, { page: 3, x: 100, y: 120 })).toBeNull();
});
