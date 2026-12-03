import { expect, test } from 'vitest';
import { addBranchProject, branchFixture } from './helpers/backend-branches.js';
import { userContextArtifactRetention } from '../packages/kernel/src/retention-user-context.js';
import { SkillAuthority } from '../packages/kernel/src/skills.js';
import type { ActiveSkillRecord, SkillReply } from '../packages/contracts/src/skills.js';

test('projects only scoped SKILL metadata into the root packet and retains the exact original', () => {
  const e = branchFixture();
  try {
    addBranchProject(e, {
      'skills/review/SKILL.md':
        '---\nname: review\ndescription: >\n  Check claims against\n  local citations.\nversion: 2.1.0\n---\nTHE_PRIVATE_SKILL_BODY\n',
      'third-party/SKILL.md': '---\nname: outside\ndescription: Outside the catalog\n---\n',
      'skills/bad/SKILL.md': '# Missing required metadata',
    });
    e.start();
    const execution = e.issue().execution!;
    const prompt = execution.request.prompt;
    const packet = JSON.parse(prompt.match(/BEGIN_TASK_PACKET\n(.*)\nEND_TASK_PACKET/)![1]!);
    expect(packet.skillCatalog).toMatchObject({
      version: 1,
      owner: 'PROJECT',
      snapshotId: 'source',
      readWith: 'project.read',
      items: [
        {
          name: 'review',
          description: 'Check claims against local citations.',
          version: '2.1.0',
          path: 'skills/review/SKILL.md',
        },
      ],
    });
    expect(prompt).not.toContain('THE_PRIVATE_SKILL_BODY');
    expect(e.artifacts.read(packet.skillCatalog.items[0].artifactHash).toString('utf8')).toContain(
      'THE_PRIVATE_SKILL_BODY',
    );
    const frozen = JSON.parse(e.artifacts.read(execution.contextArtifactHash!).toString('utf8'));
    expect(userContextArtifactRetention('user-context', frozen)).toBeDefined();
  } finally {
    e.close();
  }
});

test('activates the closest scoped skill and withholds its body out of scope', () => {
  const e = branchFixture();
  try {
    addBranchProject(e, {
      'skills/review/SKILL.md': '---\nname: review\ndescription: Root\n---\nROOT_SKILL_BODY\n',
      'src/skills/review/SKILL.md':
        '---\nname: review\ndescription: Nested\n---\nNESTED_SKILL_BODY\n',
      'src/app.ts': 'export const one = 1;\n',
      'other/app.ts': 'export const two = 2;\n',
    });
    const skills = new SkillAuthority(
      e.store,
      e.artifacts,
      e.owner,
      (id) => e.engine.view(id).task,
    );
    const catalog = (path: string | null) =>
      skills.manage({ action: 'catalog', taskId: e.taskId, path }) as Extract<
        SkillReply,
        { catalog: unknown }
      >;
    const local = catalog('src/app.ts').catalog[0]!;
    expect(local).toMatchObject({ owner: 'PROJECT', description: 'Nested', scope: 'src' });
    const root = catalog('other/app.ts').catalog[0]!;
    expect(root).toMatchObject({ owner: 'PROJECT', description: 'Root', scope: null });
    expect(() =>
      skills.manage({
        action: 'activate',
        taskId: e.taskId,
        path: 'other/app.ts',
        name: local.name,
        expectedRevision: null,
        contentHash: local.contentHash,
      }),
    ).toThrow();
    const activation = skills.manage({
      action: 'activate',
      taskId: e.taskId,
      path: 'src/app.ts',
      name: local.name,
      contentHash: local.contentHash,
      expectedRevision: null,
    }) as ActiveSkillRecord;
    expect(activation.card).toEqual(local);
    e.start();
    expect(e.issue().execution?.request.prompt).toContain('NESTED_SKILL_BODY');
  } finally {
    e.close();
  }
});
