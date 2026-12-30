import { describe, expect, it } from 'vitest';
import type {
  NavigationProject,
  NavigationSnapshot,
} from '../packages/contracts/src/navigation.js';
import { chatsByProject } from '../apps/desktop/src/renderer/app-navigation-presentation.js';
import {
  navigationWithProject,
  selectedProject,
} from '../apps/desktop/src/renderer/project-selection.js';

function project(name: string): NavigationProject {
  return {
    name,
    id: name.toLowerCase(),
    revision: 1,
    roots: [],
    primaryRootId: null,
    createdAt: '2026-12-29T00:00:00Z',
    updatedAt: '2026-12-29T00:00:00Z',
    deletedAt: null,
  };
}

const alpha = project('Alpha');
const beta = project('Beta');
const current: NavigationSnapshot = {
  projects: [beta],
  conversations: [],
  preferences: { revision: 1, defaultPresetId: null },
  presets: [],
};

describe('welcome project selection', () => {
  it('publishes a new project immediately, keeping the other navigation records', () => {
    const updated = navigationWithProject(current, alpha);
    expect(updated.projects).toEqual([alpha, beta]);
    expect(selectedProject(updated.projects, alpha.id)).toBe(alpha);
    expect(updated.conversations).toBe(current.conversations);
    expect(updated.presets).toBe(current.presets);
    expect(current.projects).toEqual([beta]);
  });

  it('replaces and reorders an edited project without accepting a late older revision', () => {
    const edited = { ...alpha, name: 'Gamma', revision: 2 };
    const updated = navigationWithProject(navigationWithProject(current, alpha), edited);
    expect(updated.projects).toEqual([beta, edited]);
    expect(selectedProject(updated.projects, alpha.id)).toBe(edited);
    expect(navigationWithProject(updated, alpha)).toBe(updated);
    expect(navigationWithProject(updated, edited)).toBe(updated);
  });

  it('never substitutes a different project when the selection is missing or deleted', () => {
    expect(selectedProject(current.projects, null)).toBeNull();
    expect(selectedProject(current.projects, alpha.id)).toBeNull();
    expect(selectedProject([beta, { ...alpha, deletedAt: alpha.updatedAt }], alpha.id)).toBeNull();
  });
});

it('keeps ordered project conversations separate from pinned and unfiled rows', () => {
  const conversation = (id: string, projectId: string | null, pinned = false) => ({
    id,
    projectId,
    pinned,
  });
  const rows = [
    conversation('c', 'alpha'),
    conversation('d', 'beta'),
    conversation('b', 'alpha', true),
    conversation('e', null),
    conversation('a', 'alpha'),
  ];
  const groups = chatsByProject(rows);
  expect([...groups]).toEqual([
    ['alpha', [rows[0], rows[4]]],
    ['beta', [rows[1]]],
  ]);
  expect(groups.get('alpha')?.[0]).toBe(rows[0]);
});
