import { afterEach, describe, expect, it } from 'vitest';
import { DesktopCallSchema } from '../apps/desktop/src/shared/security.js';
import { READ_ONLY_METHODS } from '../apps/desktop/src/main/ipc-readonly.js';
import { integrationController } from '../packages/control/src/integration-controller.js';
import { SkillAuthority } from '../packages/kernel/src/skills.js';
import { bundledSkills, skillSurface } from '../packages/kernel/src/skill-discovery.js';
import { type ActiveSkillRecord, type SkillCard } from '../packages/contracts/src/skills.js';
import { addBranchProject, branchFixture } from './helpers/backend-branches.js';
import {
  globalSkillsOnly,
  mergeSkillSelection,
  selectionError,
  skillChange,
} from '../apps/desktop/src/renderer/features/settings/skills-catalog.js';
import {
  indexSkill,
  matchSkills,
  selectionState,
  skillSummary,
  skillTitle,
} from '../apps/desktop/src/renderer/integrations/skills-catalog.js';
import { setInterfaceLanguage } from '../apps/desktop/src/renderer/i18n.js';
import { searchSettings } from '../apps/desktop/src/renderer/settings-registry.js';

const scope = { taskId: 'task-a', path: null };
const card: SkillCard = {
  owner: 'BUILTIN',
  name: 'ieee-writing',
  description: 'Draft technical manuscripts.',
  scope: null,
  locator: 'ieee-writing/SKILL.md',
  version: 'v3',
  contentHash: 'a'.repeat(64),
  sourceHash: 'b'.repeat(64),
};
const choose = { ...scope, name: card.name, contentHash: card.contentHash, expectedRevision: null };
const selected: ActiveSkillRecord = {
  taskId: scope.taskId,
  revision: 1,
  authorizationVersion: 1,
  requestedPath: null,
  card,
};
const view = { catalog: [card], activation: selected };
const reply = (value: unknown) =>
  integrationController({
    async request<T>() {
      return value as T;
    },
  });
afterEach(() => setInterfaceLanguage('zh-CN'));

describe('desktop skill bridge', () => {
  it('only exposes the four metadata and selection operations with strict arguments', () => {
    const invoke = (method: string, args?: unknown) =>
      DesktopCallSchema.safeParse({ method, ...(args === undefined ? {} : { args }) }).success;
    expect(invoke('skillProfile')).toBe(true);
    expect(invoke('skillCatalog', scope)).toBe(true);
    expect(invoke('activateSkill', choose)).toBe(true);
    expect(invoke('deactivateSkill', { taskId: scope.taskId, expectedRevision: 1 })).toBe(true);
    expect(READ_ONLY_METHODS).toContain('skillCatalog');
    expect(READ_ONLY_METHODS).toContain('skillProfile');
    expect(READ_ONLY_METHODS).not.toContain('activateSkill');
    expect(READ_ONLY_METHODS).not.toContain('deactivateSkill');
    for (const action of ['resources', 'propose', 'decide', 'candidates', 'candidate']) {
      expect(invoke('manageSkills', { action })).toBe(false);
      expect(invoke('skillProfile', { action })).toBe(false);
      expect(invoke('skillCatalog', { ...scope, action })).toBe(false);
      expect(invoke('activateSkill', { ...choose, action })).toBe(false);
    }
    expect(invoke('skillCatalog', { ...scope, path: '../outside' })).toBe(false);
    expect(invoke('activateSkill', { ...choose, contentHash: '' })).toBe(false);
    expect(invoke('activateSkill', { ...choose, paths: ['SKILL.md'] })).toBe(false);
    expect(invoke('deactivateSkill', { taskId: scope.taskId })).toBe(false);
  });

  it('never relays bodies, other chats, unexpected revisions, or a different skill after a change', async () => {
    await expect(reply([card]).skillProfile()).rejects.toThrow();
    await expect(reply([{ ...card, owner: 'USER' }]).skillProfile()).resolves.toEqual([
      { ...card, owner: 'USER' },
    ]);
    await expect(
      reply({ ...view, catalog: [{ ...card, content: 'metadata only' }] }).skillCatalog(scope),
    ).rejects.toThrow();
    const other = { ...selected, taskId: 'other' };
    await expect(reply({ ...view, activation: other }).skillCatalog(scope)).rejects.toThrow();
    for (const result of [
      other,
      { ...selected, revision: 2 },
      { ...selected, requestedPath: 'src' },
      { ...selected, card: { ...card, name: 'other' } },
    ]) {
      await expect(reply(result).activateSkill(choose)).rejects.toMatchObject({
        code: 'SKILL_ACTIVATION_CONFLICT',
      });
    }
    await expect(
      reply({ ...selected, revision: 2 }).deactivateSkill({
        taskId: scope.taskId,
        expectedRevision: 1,
      }),
    ).rejects.toThrow();
    await expect(reply(selected).activateSkill(choose)).resolves.toEqual(selected);
  });

  it('uses the real scoped kernel registry and revision checks without starting a model run', async () => {
    const fixture = branchFixture();
    try {
      addBranchProject(fixture, {
        'skills/review/SKILL.md': '---\nname: review\ndescription: Root skill\n---\nROOT_BODY\n',
        'src/skills/review/SKILL.md':
          '---\nname: review\ndescription: Local skill\n---\nPRIVATE_LOCAL_BODY\n',
        'src/file.ts': 'export const result = 1;',
      });
      const authority = new SkillAuthority(
        fixture.store,
        fixture.artifacts,
        fixture.owner,
        (id) => fixture.engine.view(id).task,
      );
      const api = integrationController({
        async request<T>(method: string, input?: unknown) {
          expect(method).toBe('desktop.manageSkills');
          return authority.manage(input) as T;
        },
      });
      const taskId = fixture.taskId;
      const at = { taskId, path: 'src/file.ts' };
      expect(await api.skillProfile()).toEqual([]);
      const before = await api.skillCatalog(at);
      expect(JSON.stringify(before)).not.toContain('PRIVATE_LOCAL_BODY');
      expect(before.activation).toBeNull();
      const local = before.catalog.find((item) => item.name === 'review')!;
      expect(local).toMatchObject({ scope: 'src', description: 'Local skill', owner: 'PROJECT' });
      const first = skillChange(before, at, undefined, local);
      if (first?.action !== 'activate') throw Error('Missing activation');
      await expect(api.activateSkill({ ...first.input, path: null })).rejects.toMatchObject({
        code: 'SKILL_SOURCE_CHANGED',
      });
      const current = await api.activateSkill(first.input);
      expect(current.card).toEqual(local);
      await expect(api.activateSkill(first.input)).rejects.toMatchObject({
        code: 'SKILL_ACTIVATION_CONFLICT',
      });
      const surface = (path: string) =>
        skillSurface(fixture.store, fixture.artifacts, fixture.engine.view(taskId).task, [path]);
      expect(surface('src/file.ts')?.active?.content).toContain('PRIVATE_LOCAL_BODY');
      expect(surface('elsewhere/test.ts')?.active ?? null).toBeNull();
      const after = await api.skillCatalog(at);
      const replacement = skillChange(
        after,
        at,
        undefined,
        after.catalog.find((item) => item.name === 'ieee-writing')!,
      );
      if (replacement?.action !== 'activate') throw Error('Missing replacement');
      expect(replacement.input.expectedRevision).toBe(1);
      const updated = await api.activateSkill(replacement.input);
      expect(updated.card?.owner).toBe('BUILTIN');
      await expect(api.deactivateSkill({ taskId, expectedRevision: 1 })).rejects.toMatchObject({
        code: 'SKILL_ACTIVATION_CONFLICT',
      });
      const stopped = await api.deactivateSkill({ taskId, expectedRevision: updated.revision });
      expect(stopped).toMatchObject({ taskId, revision: 3, card: null, requestedPath: null });
      expect(surface('src/file.ts')?.active ?? null).toBeNull();
    } finally {
      fixture.close();
    }
  });
});

describe('skills settings', () => {
  it('separates a standalone chat from a readable project with no matching skills', () => {
    const task = { id: 'A', authorizationVersion: 2, allowedCapabilities: ['project.read'] };
    const grant = { taskId: 'A', authorizationVersion: 2, state: 'ACTIVE' };
    expect(globalSkillsOnly(undefined, null)).toBe(false);
    expect(globalSkillsOnly({ ...task, allowedCapabilities: [] }, null)).toBe(true);
    expect(globalSkillsOnly(task, { projectGrant: null, workspace: null })).toBe(true);
    expect(globalSkillsOnly(task, { projectGrant: grant, workspace: null })).toBe(false);
    expect(
      globalSkillsOnly(task, {
        projectGrant: { ...grant, authorizationVersion: 1 },
        workspace: null,
      }),
    ).toBe(true);
    expect(
      globalSkillsOnly(
        { ...task, allowedCapabilities: ['workspace.read'] },
        { projectGrant: null, workspace: grant },
      ),
    ).toBe(false);
  });
  it('does not mislabel a duplicate project name as built-in or trust a stale pin', () => {
    const project = {
      ...card,
      owner: 'PROJECT' as const,
      locator: 'skills/ieee-writing/SKILL.md',
      description: 'Team notes',
    };
    expect(skillTitle(project)).toBe('ieee-writing');
    expect(skillSummary(project)).toBe('Team notes');
    expect(skillSummary({ ...card, owner: 'USER' })).toBe(card.description);
    expect(skillSummary({ ...card, owner: 'PLUGIN' })).toBe(card.description);
    expect(skillSummary({ ...card, name: 'custom' })).toBe(card.description);
    expect(skillTitle(card)).toBe('IEEE 论文写作');
    expect(matchSkills([indexSkill(project)], '内置', 'all')).toEqual([]);
    expect(matchSkills([indexSkill(card)], 'ＩＥＥＥ 论文写作 v3', 'BUILTIN')).toHaveLength(1);
    expect(matchSkills([indexSkill(card)], 'ieee', 'PROJECT')).toEqual([]);
    expect(selectionState(view, scope, 1)).toBe('selected');
    expect(selectionState({ ...view, catalog: [{ ...card, version: 'v4' }] }, scope, 1)).toBe(
      'changed',
    );
    expect(selectionState({ ...view, catalog: [project] }, scope, 1)).toBe('changed');
    expect(selectionState({ ...view, catalog: [] }, { ...scope, path: 'src' }, 1)).toBe('outside');
    expect(selectionState(view, scope, 2)).toBe('changed');
    expect(selectionState({ ...view, activation: null }, scope, 1)).toBe('automatic');
    expect(selectionState({ ...view, activation: { ...selected, card: null } }, scope, 1)).toBe(
      'disabled',
    );
    setInterfaceLanguage('en-US');
    expect(skillTitle(card)).toBe('Write an IEEE paper');
    expect(selectionError({ code: 'SKILL_SOURCE_CHANGED' })).toContain('Review');
    expect(selectionError(new Error('PRIVATE_LOCAL_BODY'))).not.toContain('PRIVATE');
  });
  it('rejects late selection replies when a newer view or another source has taken over', () => {
    const before = { ...view, activation: null };
    expect(mergeSkillSelection(before, before, selected, 1)).toEqual(view);
    expect(mergeSkillSelection(before, null, selected, 1)).toBeNull();
    expect(mergeSkillSelection(before, { ...before }, selected, 1)).toBeNull();
    expect(mergeSkillSelection(before, before, selected, 2)).toBeNull();
    const moved = { ...selected, card: { ...card, owner: 'PROJECT' as const } };
    expect(mergeSkillSelection(before, before, moved, 1)).toBeNull();
    expect(
      mergeSkillSelection(view, view, { ...selected, revision: 2, card: null }, 1),
    ).toMatchObject({
      activation: { card: null, revision: 2 },
    });
  });
  it('never submits a profile choice, a duplicate selection, another conversation or an unavailable version', () => {
    expect(skillChange(view, null, 1, card)).toBeNull();
    expect(skillChange(view, scope, 1, card)).toBeNull();
    expect(skillChange(view, { ...scope, taskId: 'other' }, 1, null)).toBeNull();
    expect(skillChange(view, scope, 1, { ...card, contentHash: 'c'.repeat(64) })).toBeNull();
    expect(skillChange(view, scope, 2, card)).toMatchObject({
      action: 'activate',
      input: { expectedRevision: 1 },
    });
    expect(skillChange(view, scope, 1, null)).toEqual({
      action: 'deactivate',
      input: { taskId: scope.taskId, expectedRevision: 1 },
    });
    const stopped = { ...view, activation: { ...selected, card: null } };
    expect(skillChange(stopped, scope, 1, null)).toBeNull();
    expect(skillChange(stopped, scope, 1, card)).toEqual({
      action: 'activate',
      input: { ...choose, expectedRevision: 1 },
    });
  });
  it('routes SKILL.md and localized skill search terms to the dedicated settings page', () => {
    for (const query of ['技能', 'SKILL.md', 'skills', 'IEEE', '替换技能', 'disable skill']) {
      expect(searchSettings(query).map(({ id }) => id)).toContain('skills');
    }
    for (const query of ['对话授权', '撤回授权', 'MCP revoke', 'read_skill']) {
      expect(searchSettings(query).map(({ id }) => id)).toContain('mcp');
    }
  });
  it('presents complete localized summaries for known IEEE cards while retaining the original search terms', () => {
    const cards = bundledSkills().map((item) => item.card);
    expect(cards.some((item) => item.description.length === 256)).toBe(true);
    expect(cards.every((item) => skillSummary(item).endsWith('。'))).toBe(true);
    const writing = cards.find((item) => item.name === 'ieee-writing')!;
    expect(matchSkills([indexSkill(writing)], '起草 摘要', 'all')).toHaveLength(1);
    expect(matchSkills([indexSkill(writing)], 'technical manuscript', 'all')).toHaveLength(1);
    setInterfaceLanguage('en-US');
    expect(cards.every((item) => skillSummary(item).endsWith('.'))).toBe(true);
  });
});
