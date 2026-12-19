import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import {
  SkillSurfaceSchema,
  type SkillReply,
  type ActiveSkillRecord,
} from '../packages/contracts/src/skills.js';
import { suggestedSkill } from '../packages/kernel/src/professional-skills.js';
import { activeSkill, skillSurface } from '../packages/kernel/src/skill-discovery.js';
import { SkillAuthority } from '../packages/kernel/src/skills.js';
import { userContextArtifactRetention } from '../packages/kernel/src/retention-user-context.js';
import { addBranchProject, branchFixture } from './helpers/backend-branches.js';

const research = 'research-evidence-check';
const software = 'software-fault-verification';
const audit = '请核查这些论文的实验结果是否支持结论。';
const fix = 'Reproduce the crash and fix the regression.';

test.each([
  ['research', audit, research],
  ['research', 'Check whether this source supports the claim.', research],
  ['research', '对比这两组实验的平均准确率，复算结果。', research],
  ['coding', '排查登录失败并修复，补充回归测试。', software],
  ['coding', fix, software],
  ['coding', 'Diagnose the failing test.', software],
] as const)('routes a focused %s request: %s', (mode, question, name) => {
  expect(suggestedSkill(mode, question)).toBe(name);
});

test.each([
  ['general', audit],
  ['reasoning', fix],
  ['coding', audit],
  ['research', fix],
  ['research', '只润色摘要，无需核查文献。'],
  ['research', 'Translate this abstract. Do not verify the claims.'],
  ['research', 'Summarize the paper.'],
  ['research', '请不要使用技能，' + audit],
  ['coding', '只解释这个错误，不要修复。'],
  ['coding', 'Just explain how to fix the regression.'],
  ['coding', 'Fix the README typo.'],
  ['coding', 'No skills. ' + fix],
  ['coding', "Don't use any skills. " + fix],
  ['coding', 'Fix the spelling errors in README.'],
  ['coding', '请修复说明书中的拼写错误。'],
  ['coding', '$my-debugger ' + fix],
  ['coding', 'Translate this:\n> ' + fix],
  ['research', '请翻译下面的内容。\n```text\n' + audit + '\n```'],
  ['coding', 'Summarize this log.\n~~~text\n' + fix + '\n~~~'],
  ['coding', 'Read the attached text:\n' + ' '.repeat(4096) + fix],
  ['coding', fix + ' '.repeat(4096) + 'No skills.'],
] as const)('withholds optional bodies for %s: %s', (mode, question) => {
  expect(suggestedSkill(mode, question)).toBeUndefined();
});

function fixture() {
  const e = branchFixture();
  const task = (id = e.taskId) => e.engine.view(id).task;
  const authority = new SkillAuthority(e.store, e.artifacts, e.owner, task);
  const catalog = () =>
    (
      authority.manage({ action: 'catalog', taskId: e.taskId }) as Extract<
        SkillReply,
        { catalog: unknown }
      >
    ).catalog;
  const surface = (question: string, version = task().authorizationVersion) =>
    skillSurface(
      e.store,
      e.artifacts,
      { ...task(), mode: 'research', authorizationVersion: version },
      [],
      question,
    );
  return { ...e, task, authority, catalog, surface };
}

test.each([
  ['research', audit, research],
  ['coding', fix, software],
] as const)(
  'freezes the selected %s procedure into a real root packet, without pinning or granting tools',
  (mode, goal, name) => {
    const e = fixture();
    try {
      const id = randomUUID();
      e.engine.userCreate(id, { ...e.input, mode, goal });
      const previous = e.task(id).allowedCapabilities;
      e.start(id);
      const execution = e.issue(id).execution!;
      const prompt = execution.request.prompt;
      const packet = JSON.parse(prompt.match(/BEGIN_TASK_PACKET\n(.*)\nEND_TASK_PACKET/)![1]!);
      const skills = SkillSurfaceSchema.parse(packet.skills);
      expect(skills.catalog.map((card) => card.name)).toEqual([name]);
      const { card, content } = skills.active!;
      expect(card).toMatchObject({ name, owner: 'BUILTIN', sourceHash: card.contentHash });
      expect(Buffer.byteLength(content)).toBeLessThan(1500);
      expect(e.artifacts.read(card.sourceHash).toString('utf8')).toBe(content);
      expect(prompt).not.toContain(name === research ? software : research);
      expect(prompt).not.toContain('ieee-writing');
      const frozen = JSON.parse(e.artifacts.read(execution.contextArtifactHash!).toString('utf8'));
      expect(JSON.stringify(userContextArtifactRetention('user-context', frozen))).toContain(
        card.sourceHash,
      );
      expect(e.task(id).allowedCapabilities).toEqual(previous);
      expect(activeSkill(e.store, id)).toBeNull();
      expect(
        skillSurface(e.store, e.artifacts, e.task(id), [], 'Translate this sentence.'),
      ).toBeUndefined();
    } finally {
      e.close();
    }
  },
);

test('explicit pins, stale grants and deactivation take precedence over a new suggestion', () => {
  const e = fixture();
  try {
    const card = e.catalog().find((card) => card.name === software)!;
    const taskId = e.taskId;
    const resources = { action: 'resources', taskId, name: software };
    const read = e.authority.manage({ ...resources, paths: ['SKILL.md'] }) as {
      files: { content: string }[];
    };
    expect(() =>
      e.authority.manage({ ...resources, paths: ['../ieee-writing/SKILL.md'] }),
    ).toThrow();
    const pin = e.authority.manage({
      action: 'activate',
      taskId,
      name: software,
      contentHash: card.contentHash,
      expectedRevision: null,
    }) as ActiveSkillRecord;
    expect(e.surface(audit)?.active).toEqual({ card, content: read.files[0]!.content });
    expect(e.surface(audit, pin.authorizationVersion + 1)?.active).toBeNull();
    e.authority.manage({ action: 'deactivate', taskId, expectedRevision: pin.revision });
    expect(e.surface(audit)).toBeUndefined();
  } finally {
    e.close();
  }
});

test('project and installed user cards shadow a built-in without activating untrusted bodies', () => {
  const e = fixture();
  try {
    const source = '---\nname: ' + research + '\ndescription: Local audit\n---\n';
    const candidate = e.authority.manage({
      action: 'propose',
      content: source + 'USER_PRIVATE',
      expectedBaseHash: null,
      source: { kind: 'FILE', label: 'SKILL.md' },
    }) as Extract<SkillReply, { artifactHash: string }>;
    e.authority.manage({
      action: 'decide',
      candidateId: candidate.id,
      artifactHash: candidate.artifactHash,
      decision: 'approve',
    });
    const read = vi.spyOn(e.artifacts, 'read');
    expect(e.surface(audit)).toMatchObject({
      active: null,
      catalog: [{ name: research, owner: 'USER' }],
    });
    expect(read).not.toHaveBeenCalledWith(candidate.artifactHash);
    addBranchProject(e, { ['skills/' + research + '/SKILL.md']: source + 'PROJECT_PRIVATE' });
    const projected = e.surface(audit);
    expect(projected).toMatchObject({
      active: null,
      catalog: [{ name: research, owner: 'PROJECT' }],
    });
    expect(JSON.stringify(projected)).not.toContain('_PRIVATE');
    expect(e.catalog().filter((c) => c.name === research)).toEqual(projected?.catalog);
  } finally {
    e.close();
  }
});
