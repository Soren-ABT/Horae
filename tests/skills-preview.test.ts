import { describe, expect, it } from 'vitest';
import type { SkillCatalogView } from '../packages/contracts/src/desktop-skills.js';
import type { SkillCard } from '../packages/contracts/src/skills.js';
import { resolveSkillPreview } from '../apps/desktop/src/renderer/features/settings/skills-preview.js';
import { skillPreviewIntent } from '../apps/desktop/src/renderer/integrations/skills-preview.js';
import { skillChange } from '../apps/desktop/src/renderer/features/settings/skills-catalog.js';

const root: SkillCard = {
  owner: 'PROJECT',
  name: 'proof',
  version: '2026.12',
  description: 'A short description for the menu',
  locator: 'skills/proof/SKILL.md',
  scope: null,
  sourceHash: 'a'.repeat(64),
  contentHash: 'b'.repeat(64),
};
const nested: SkillCard = {
  ...root,
  locator: 'src/skills/proof/SKILL.md',
  scope: 'src',
};
const scope = { taskId: 'chat', path: null };
const view: SkillCatalogView = { catalog: [root], activation: null };
const selected = {
  taskId: scope.taskId,
  revision: 4,
  authorizationVersion: 2,
  card: nested,
  requestedPath: 'src/main.ts',
};
const intent = skillPreviewIntent(scope.taskId, 2, view, root);

describe('skill picker handoff to settings', () => {
  it('passes identity only, resolves the fresh description and leaves writes to confirmation', () => {
    expect(intent).toStrictEqual({
      ...scope,
      authorizationVersion: 2,
      activationRevision: null,
      card: {
        owner: root.owner,
        name: root.name,
        version: root.version,
        locator: root.locator,
        scope: null,
        sourceHash: root.sourceHash,
        contentHash: root.contentHash,
      },
    });
    expect(intent.card).not.toBe(root);
    const fresh = { ...root, description: 'From the settings read' };
    const reread = { catalog: [fresh], activation: null };
    expect(resolveSkillPreview(intent, reread, scope, 2)).toBe(fresh);
    expect(reread.activation).toBeNull();
    expect(skillChange(reread, scope, 2, fresh)).toStrictEqual({
      action: 'activate',
      input: { ...scope, name: root.name, contentHash: root.contentHash, expectedRevision: null },
    });
  });

  it('rejects a missing, ambiguous, shadowed or changed source even when its name and version recur', () => {
    for (const catalog of [
      [],
      [nested],
      [root, nested],
      [nested, root],
      [{ ...root, owner: 'USER' as const }],
      [{ ...root, name: 'different' }],
      [{ ...root, version: '2026.11' }],
      [{ ...root, locator: nested.locator }],
      [{ ...root, scope: nested.scope }],
      [{ ...root, sourceHash: 'c'.repeat(64) }],
      [{ ...root, contentHash: 'd'.repeat(64) }],
    ]) {
      expect(resolveSkillPreview(intent, { catalog, activation: null }, scope, 2)).toBeNull();
    }
  });

  it('cannot cross conversations, project paths, authorization versions or the profile boundary', () => {
    expect(resolveSkillPreview(intent, view, { ...scope, taskId: 'another' }, 2)).toBeNull();
    expect(resolveSkillPreview(intent, view, { ...scope, path: 'src/main.ts' }, 2)).toBeNull();
    expect(resolveSkillPreview(intent, view, scope, 3)).toBeNull();
    expect(resolveSkillPreview(intent, view, scope, undefined)).toBeNull();
    expect(resolveSkillPreview(intent, view, null, undefined)).toBeNull();
  });

  it('requires the same activation revision and rejects a foreign or lost selection', () => {
    const active = { ...view, activation: selected };
    const replacing = skillPreviewIntent(scope.taskId, 2, active, root);
    expect(resolveSkillPreview(intent, active, scope, 2)).toBeNull();
    expect(resolveSkillPreview(replacing, view, scope, 2)).toBeNull();
    for (const activation of [
      { ...selected, revision: 5 },
      { ...selected, taskId: 'another' },
      { ...selected, revision: 6, card: null, requestedPath: null },
    ]) {
      expect(resolveSkillPreview(replacing, { ...view, activation }, scope, 2)).toBeNull();
    }
    const card = resolveSkillPreview(replacing, active, scope, 2);
    expect(card).toBe(root);
    expect(skillChange(active, scope, 2, card)).toMatchObject({
      action: 'activate',
      input: { path: null, expectedRevision: 4 },
    });
  });

  it('reopens the identical active path for inspection without a redundant write', () => {
    const path = selected.requestedPath;
    const existing = { catalog: [nested], activation: selected };
    const shown = skillPreviewIntent(scope.taskId, 2, existing, nested, path);
    const target = { ...scope, path };
    const card = resolveSkillPreview(shown, existing, target, 2);
    expect(card).toBe(nested);
    expect(skillChange(existing, target, 2, card)).toBeNull();
    expect(resolveSkillPreview(shown, existing, scope, 2)).toBeNull();
  });

  it('keeps the pre-send profile read-only and accepts only personal entries', () => {
    const personal = { ...root, owner: 'USER' as const };
    const profile = { catalog: [personal], activation: null };
    const shown = skillPreviewIntent(null, null, profile, personal);
    const card = resolveSkillPreview(shown, profile, null, undefined);
    expect(card).toBe(personal);
    expect(skillChange(profile, null, undefined, card)).toBeNull();
    expect(resolveSkillPreview(shown, profile, scope, 2)).toBeNull();
    expect(
      resolveSkillPreview(skillPreviewIntent(null, null, view, root), view, null, undefined),
    ).toBeNull();
  });
});
