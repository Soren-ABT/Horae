import { expect, it, vi } from 'vitest';
import type { SkillCard } from '../packages/contracts/src/skills.js';
import { skillDirectory } from '../apps/desktop/src/renderer/features/chat/skill-directory.js';
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';

const proof: SkillCard = {
  owner: 'PROJECT',
  name: 'proof',
  version: '1.0',
  scope: null,
  description: '检查论文数字',
  locator: 'skills/proof/SKILL.md',
  contentHash: '1'.repeat(64),
  sourceHash: '2'.repeat(64),
};
const user: SkillCard = {
  ...proof,
  owner: 'USER',
  name: 'report-review',
  description: 'proof of the result',
};
const activation = {
  taskId: 'current',
  card: proof,
  requestedPath: null,
  authorizationVersion: 8,
  revision: 3,
};

it('relabels a live directory locally when the language changes and keeps the preview identity', () => {
  const catalog = [{ ...proof, name: 'ieee-writing', owner: 'BUILTIN' as const }];
  try {
    setInterfaceLanguage('zh-CN');
    const menu = skillDirectory('current', 8, { catalog, activation: null });
    const row = menu.filter('论文写作', vi.fn())[0]!;
    expect(row.label).toContain('论文写作');
    setInterfaceLanguage('en-US');
    const translated = menu.filter('Write an IEEE', vi.fn())[0]!;
    expect(translated.label).toBe('Write an IEEE paper');
    expect(translated.command).toEqual(row.command);
    expect(menu.filter('论文写作', vi.fn())[0]).toMatchObject({
      command: row.command,
      label: translated.label,
    });
  } finally {
    setInterfaceLanguage('zh-CN');
  }
});

it('ranks exact skill names first, indicates the current choice and sends identity only', () => {
  const preview = vi.fn();
  const view = skillDirectory('current', 8, { catalog: [user, proof], activation });
  const options = view.filter('ＰＲＯＯＦ', preview);
  expect(options.map((row) => row.label)).toEqual(['proof', 'report-review']);
  expect(options[0]?.icon).toBe('check');
  expect(options[0]?.description).toContain('检查论文数字');
  expect(options[1]?.icon).toBe('book-open');
  expect(preview).not.toHaveBeenCalled();
  options[0]!.action();
  const { description, ...identity } = proof;
  expect(preview).toHaveBeenCalledExactlyOnceWith({
    taskId: 'current',
    authorizationVersion: 8,
    activationRevision: 3,
    card: identity,
    path: null,
  });
  expect(JSON.stringify(preview.mock.calls)).not.toContain(description);
  expect(view.filter('数字 proof', preview)).toHaveLength(1);
  expect(view.filter('missing', preview)).toHaveLength(0);
});

it('does not mark a grant from an old authorization, task or nested path as current', () => {
  for (const active of [
    { ...activation, authorizationVersion: 7 },
    { ...activation, taskId: 'previous' },
    { ...activation, card: { ...proof, scope: 'src' }, requestedPath: 'src/index.ts' },
    { ...activation, card: null },
  ]) {
    const view = skillDirectory('current', 8, { catalog: [proof], activation: active });
    expect(view.filter('', vi.fn())[0]?.icon).toBe('book-open');
  }
});

it('bounds the short list after filtering, while keeping keys distinct across versions', () => {
  const catalog = Array.from({ length: 50 }, (_, i) => ({ ...proof, name: 'skill-' + i }));
  const before = skillDirectory('current', 8, { catalog, activation: null });
  expect(before.filter('', vi.fn())).toHaveLength(8);
  const card = before.filter('skill-49', vi.fn())[0]!;
  expect(card.label).toBe('skill-49');
  const after = skillDirectory('current', 8, { catalog, activation });
  expect(after.filter('skill-49', vi.fn())[0]?.command).not.toBe(card.command);
});
