import { describe, expect, it } from 'vitest';
import {
  composerReference,
  findReferences,
  referenceDirectory,
} from '../apps/desktop/src/renderer/features/chat/composer-reference.js';
import type { AgentMdSettings, AgentMdSummary } from '../packages/contracts/src/agent-md.js';

const match = (s: string) => composerReference(s, s.length, s.length);

describe('local reference completion', () => {
  it('keeps exact whitespace, selects the right catalog and limits automatic query length', () => {
    expect(match(' @')).toEqual({ draft: ' ', query: '', source: 'library' });
    expect(match('请参考：@对照-表.2')).toEqual({
      draft: '请参考：',
      query: '对照-表.2',
      source: 'library',
    });
    expect(match('a\t\n  @#规则')).toEqual({
      draft: 'a\t\n  ',
      query: '规则',
      source: 'instructions',
    });
    expect(match('Ａ：＠＃Ｓｅｃ')).toEqual({
      draft: 'Ａ：',
      query: 'Sec',
      source: 'instructions',
    });
    expect(match('Ａ：＠café')).toEqual({ draft: 'Ａ：', query: 'café', source: 'library' });
    expect(match('@' + 'a'.repeat(140))).toBeNull();
    expect(composerReference(' @docs', 3, 3)).toBeNull();
    expect(composerReference(' @docs', 2, 6)).toBeNull();
  });

  it('does not capture email addresses, scoped npm names, URLs, completed tokens or fenced examples', () => {
    for (const text of [
      'a@domain.com',
      'git@github.com',
      '@scope/pkg',
      '@agentmd(builtin#read)',
      'http://x/@abc',
      'already @a ',
      '~~~python\n@decorator',
      '\x60\x60\x60js\nfoo\n@',
      '  ~~~~js\n~~~\n@decorator',
    ]) {
      expect(match(text), text).toBeNull();
    }
    expect(match('  ~~~~js\n~~~\n~~~~\n@')).toMatchObject({ source: 'library' });
    expect(match('示意 \x60const x = @rule')).toBeNull();
    expect(match('示意 \x60\x60含 \x60 的 @rule')).toBeNull();
    expect(match('示意 \x60@rule\x60 @rule')).toMatchObject({ source: 'library', query: 'rule' });
    expect(match('示意 \\\x60 @rule')).toMatchObject({ source: 'library', query: 'rule' });
  });

  it('indexes enabled effective references only, without retaining bodies, paths or preferences', () => {
    const summary = (id: string): AgentMdSummary => ({
      name: 'test',
      hash: '0'.repeat(64),
      bytes: 40,
      format: 'horae-v1',
      sections: [
        { id: 'loaded', load: 'always', title: 'Shared', bytes: 10 },
        { id, load: 'reference', title: 'Assumptions', bytes: 10, paths: ['private/*.md'] },
        { id: 'untrusted)', load: 'reference', title: 'invalid', bytes: 10 },
        { id: 'mode', load: 'reference', title: 'Special case', modes: ['research'], bytes: 10 },
      ],
    });
    const settings: AgentMdSettings = {
      revision: 7,
      enabled: true,
      builtin: summary('check'),
      builtinModified: true,
      personal: summary('raw'),
      effectivePersonal: summary('recheck'),
      editor: { name: 'test', content: 'private' },
      preferences: { reply: 'private' },
    };
    const rules = referenceDirectory(settings);
    expect(rules.map((r) => r.id)).toEqual(['recheck', 'mode', 'check', 'mode']);
    expect(JSON.stringify(rules)).not.toContain('private');
    expect(findReferences(rules, 'ＣＨＥＣＫ', 'coding').map((r) => r.id)).toEqual([
      'check',
      'recheck',
    ]);
    expect(findReferences(rules, 'ASSUMP', 'general')).toHaveLength(2);
    expect(findReferences(rules, 'special', 'coding')).toHaveLength(0);
    expect(findReferences(rules, 'special', 'research')).toHaveLength(2);
    expect(referenceDirectory({ ...settings, enabled: false }).map((r) => r.origin)).toEqual([
      'builtin',
      'builtin',
    ]);
  });
});
