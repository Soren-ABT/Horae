import { it, expect } from 'vitest';
import { pasteFits } from '../apps/desktop/src/renderer/composer-paste.js';

const input = { maxLength: 8, value: '草稿文本', selectionStart: 2, selectionEnd: 2 };

it('measures what the textarea can insert, including CRLF and surrogate pairs', () => {
  expect(pasteFits(input, '甲乙丙丁')).toBe(true);
  expect(pasteFits(input, '甲乙丙丁戊')).toBe(false);
  expect(pasteFits(input, '📄📄')).toBe(true);
  expect(pasteFits(input, '📄📄a')).toBe(false);
  expect(pasteFits(input, 'a\r\nb\r\n')).toBe(true);
  expect(pasteFits(input, 'a\r\nb\r\nc')).toBe(false);
});
it('includes the current selection and permits an unlimited field', () => {
  expect(pasteFits({ ...input, selectionEnd: 4 }, '123456')).toBe(true);
  expect(pasteFits({ ...input, selectionEnd: 4 }, '1234567')).toBe(false);
  expect(pasteFits({ ...input, maxLength: -1 }, '数据'.repeat(40000))).toBe(true);
});
