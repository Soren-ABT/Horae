import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  locale,
  resolveLanguage,
  setInterfaceLanguage,
  t,
} from '../apps/desktop/src/renderer/i18n.js';
import { relativeTime } from '../apps/desktop/src/renderer/relative-time.js';

describe('desktop interface language', () => {
  afterEach(() => setInterfaceLanguage('zh-CN'));

  it('follows the system only when requested and has a fallback for unsupported languages', () => {
    expect(locale()).toBe('zh-CN');
    expect(resolveLanguage('system', 'zh-Hans-CN')).toBe('zh-CN');
    expect(resolveLanguage('system', 'zh-TW')).toBe('zh-CN');
    expect(resolveLanguage('system', 'fr-FR')).toBe('en-US');
    expect(resolveLanguage('en-US', 'zh-CN')).toBe('en-US');
    expect(resolveLanguage('zh-CN', 'en-GB')).toBe('zh-CN');
  });

  it('changes the interface and timestamps, leaving inserted names, paths and braces intact', () => {
    const name = '新聊天 / {name} / $&.md';
    const now = Date.parse('2026-12-12T01:00:00Z');
    const then = '2026-12-11T01:00:00Z';
    expect(t('编辑 {name}', { name })).toBe('编辑 ' + name);
    expect(relativeTime(then, now)).toBe('1 天前');
    setInterfaceLanguage('en-US');
    expect(t('编辑 {name}', { name })).toBe('Edit ' + name);
    expect(t('新聊天')).toBe('New chat');
    expect(relativeTime(then, now)).toBe('1 day ago');
    expect(t('Unknown status')).toBe('Unknown status');
    expect(t('编辑 {name}', {})).toBe('Edit {name}');
    setInterfaceLanguage('zh-CN');
    expect(t('新聊天')).toBe('新聊天');
  });

  it('loads each UI key once, keeps placeholders and covers literal UI strings', () => {
    const root = join(process.cwd(), 'apps/desktop/src/renderer');
    const keys = new Map<string, string>();
    const calls = new Map<string, string>();
    const failures: string[] = [];
    const slots = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join(',');
    const hasHan = (s: string) => /\p{Script=Han}/u.test(s);
    setInterfaceLanguage('en-US');
    for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!/\.tsx?$/.test(file)) continue;
      const src = readFileSync(join(root, file), 'utf8');
      if (!hasHan(src)) continue;
      const document = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
      const dictionary = /^locales[\\/]/.test(file);
      function recordKey(key: ts.Expression) {
        if (ts.isConditionalExpression(key)) {
          recordKey(key.whenTrue);
          recordKey(key.whenFalse);
        } else if (ts.isStringLiteralLike(key) && hasHan(key.text)) {
          calls.set(key.text, file);
        }
      }
      function visit(node: ts.Node) {
        if (
          dictionary &&
          ts.isPropertyAssignment(node) &&
          ts.isStringLiteral(node.initializer) &&
          (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
        ) {
          const key = node.name.text;
          const value = node.initializer.text;
          if (keys.has(key)) failures.push(file + ' duplicates ' + key + ' from ' + keys.get(key));
          if (!value.trim() || t(key) !== value || slots(key) !== slots(value))
            failures.push(file + ' invalid entry ' + key);
          keys.set(key, file);
        }
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 't'
        ) {
          const key = node.arguments[0];
          if (key) recordKey(key);
        }
        if (
          (ts.isJsxText(node) || (ts.isStringLiteral(node) && ts.isJsxAttribute(node.parent))) &&
          hasHan(node.text)
        ) {
          failures.push(file + ' untranslated JSX ' + node.text.trim());
        }
        ts.forEachChild(node, visit);
      }
      visit(document);
    }
    for (const [key, file] of calls) if (!keys.has(key)) failures.push(file + ' missing ' + key);
    expect(failures).toEqual([]);
  }, 20_000);
});
