import { expect, test } from 'vitest';
import { indexChildren, windowsPackageLevel } from '../scripts/production-layout.mjs';

type Pin = {
  path: string;
  dependencies?: Record<string, Pin>;
  optionalDependencies?: Record<string, Pin>;
};
const installed = (path: string) => path !== 'linux-only';
const plan = (direct: Record<string, Pin>) =>
  windowsPackageLevel(direct, indexChildren(direct), new Map(), installed);

test('shares deep dependencies even if their first occurrence only references a pnpm path', () => {
  const leaf = { path: 'leaf' };
  const shared = { path: 'shared', dependencies: { leaf } };
  const direct = {
    a: { path: 'a', dependencies: { shared: { path: 'shared' } } },
    b: { path: 'b', dependencies: { shared } },
  };
  const level = plan(direct);
  expect(level.shared.path).toBe('shared');
  expect(level.leaf).toBe(leaf);
  expect(Object.keys(direct)).toEqual(['a', 'b']);
});

test('retains direct pins and resolves different peer installations under their consumers', () => {
  const first = { path: 'lib@1_peer-a' };
  const second = { path: 'lib@1_peer-b' };
  const direct = {
    one: { path: 'one', dependencies: { lib: first } },
    two: { path: 'two', dependencies: { lib: second } },
    three: { path: 'three', dependencies: { lib: second } },
  };
  const shared = plan(direct);
  expect(shared.lib.path).toBe(second.path);
  expect(plan({ ...direct, lib: first }).lib).toBe(first);
  const nested = windowsPackageLevel(
    direct.one.dependencies,
    indexChildren(direct),
    new Map([['lib', shared.lib.path]]),
    installed,
  );
  expect(nested.lib.path).toBe(first.path);
});

test('stops at inherited packages and ignores absent optional subtrees', () => {
  const hidden = { path: 'hidden' };
  const entry = {
    path: 'entry',
    dependencies: { already: { path: 'already', dependencies: { hidden } } },
    optionalDependencies: { platform: { path: 'linux-only', dependencies: { hidden } } },
  };
  const direct = { entry };
  const result = windowsPackageLevel(
    direct,
    indexChildren(direct),
    new Map([['already', 'already']]),
    installed,
  );
  expect(result).toEqual(direct);
});

test('terminates on a package cycle while keeping the installed dependency pinned', () => {
  const direct = {
    parent: {
      path: 'parent',
      dependencies: { child: { path: 'child', dependencies: { parent: { path: 'parent' } } } },
    },
  };
  const level = plan(direct);
  expect(Object.keys(level)).toEqual(['parent', 'child']);
  expect(level.parent).toBe(direct.parent);
});
