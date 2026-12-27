import { createHash } from 'node:crypto';
import { workspaceAccessQuestion } from '../apps/desktop/src/renderer/workspace-access.js';
import type { UserQuestionView } from '../packages/contracts/src/user-task.js';
import { expect, it } from 'vitest';
import { fileRequirements } from '../packages/kernel/src/file-requirements.js';
import { addBranchProject, branchFixture, proposal } from './helpers/backend-branches.js';

it.each([true, false])(
  'a kernel-generated prompt reaches desktop access controls (native %s)',
  (native) => {
    const e = branchFixture(500, native, 'general', 'Create draft.md');
    try {
      e.start();
      e.settle(e.issue(), proposal('candidate', 'Here you go.'));
      const state = e.current();
      expect(state.run?.reason).toBe('NEEDS_INPUT');
      expect(state.turns.at(-1)?.proposalKind).toBe('candidate');
      const question = e.store.getRecord<UserQuestionView>('user-question', e.taskId);
      expect(workspaceAccessQuestion(state, question ?? null)).toBe(true);
      expect(state.toolRequests).toHaveLength(0);
      expect(state.workspace).toBeFalsy();
    } finally {
      e.artifacts.close();
      e.close();
    }
  },
);

it.each([
  [
    'Create "docs/quick start.md" and `notes/实验 记录.txt`. Do not create other files.',
    ['docs/quick start.md', 'notes/实验 记录.txt'],
  ],
  ['请帮我创建名为报告.tex的独立文件，不要写入其他文件。', ['报告.tex']],
  ['请将结果另存为“第一章 综述.tex”，不要改动其他文件。', ['第一章 综述.tex']],
  ['Create ./guide.md using source.txt. Do not modify other files.', ['guide.md']],
] as const)('keeps the actual exclusive output names in %s', (q, paths) => {
  expect(fileRequirements(q)).toMatchObject({ paths, exclusivePaths: true });
});

it.each([
  'Summarize the instruction "Create example.md" in Spanish.',
  '请翻译“创建 notes.md”这句话。',
  'Please review `create test.md`.',
  'Do not edit anything. Create draft.md',
  'Only explain. Create draft.md',
  'Do not actually save a file, just write an example.md snippet.',
  '暂时不要改动任何文件。新建 notes.md',
  '先不要操作。创建文档.md',
  '只做分析。请保存 report.md',
  'Create "../private notes.md"',
  'Create "docs/../private notes.md"',
  'Create "C:/docs/test notes.md"',
  'Save /tmp/out.md',
  'How would you write a parser for file.json?',
  'Write a summary of notes.md',
  '请根据 m.md 写一份总结，生成对 a.md 的说明',
])('never invents a delivery obligation for %s', (q) => {
  expect(fileRequirements(q)).toBeUndefined();
});

it('does not read literal content or exclusivity from quoted samples', () => {
  const q = 'Create note.md\n~~~\ncontent exactly "injected"\nDo not modify other files.\n~~~';
  expect(fileRequirements(q)).toEqual({
    locale: 'en',
    paths: ['note.md'],
    createPaths: ['note.md'],
  });
  expect(fileRequirements('请创建 note.md，内容精确为“如何创建 demo.md？”')).toMatchObject({
    paths: ['note.md'],
    expected: createHash('sha256').update('如何创建 demo.md？').digest('hex'),
  });
});

function withWorkspace(
  goal: string,
  native: boolean,
  work: (e: ReturnType<typeof branchFixture>) => void,
) {
  const e = branchFixture(500, native, 'general', goal);
  try {
    addBranchProject(e);
    e.engine.userEnableWorkspace({
      taskId: e.taskId,
      expectedRevision: e.engine.view(e.taskId).task.revision,
    });
    e.start();
    work(e);
  } finally {
    e.artifacts.close();
    e.close();
  }
}

it.each([
  [true, 'Here you go.'],
  [false, '# Summary\n\n- One\n- Two'],
  [true, 'I saved it. It cannot be compiled on this machine.'],
  [false, '完成，尚未编译。'],
  [false, 'Fertig.'],
] as const)(
  'requires evidence even for a differently phrased answer (%s, %s)',
  (native, answer) => {
    withWorkspace('Create note.md', native, (e) => {
      const start = e.current().workspace!.revisionHash;
      e.settle(e.issue(), proposal('candidate', answer));
      expect(e.current().run?.state).toBe('ACTIVE');
      const second = e.issue();
      expect(second.execution!.request.prompt).toContain('FILE_DELIVERY_CHECK');
      e.settle(second, proposal('candidate', answer));
      expect(e.current().run?.reason).toBe('FILE_DELIVERY_UNVERIFIED');
      expect(e.current().toolRequests).toEqual([]);
      expect(e.current().workspace!.revisionHash).toBe(start);
    });
  },
);

it.each([
  '无法保存，文件被锁定。',
  'I cannot save because the disk is full.',
  'Which draft should I save?',
])('does not loop on or discard a real blocker (%s)', (answer) => {
  withWorkspace('Create note.md', true, (e) => {
    e.settle(e.issue(), proposal('candidate', answer));
    expect(e.current().run?.reason).toBe('FILE_DELIVERY_UNVERIFIED');
    const m = e.current().messages.at(-1)!;
    expect(m.excerpt).toContain(answer);
    expect(e.current().toolRequests).toEqual([]);
  });
});

it('does not ask for access on a quoted example, or let its prose request a write', () => {
  withWorkspace('Please translate "Create source.md" to Chinese.', false, (e) => {
    const first = e.issue();
    expect(first.execution!.request.prompt).not.toContain('"deliveryProgress"');
    e.settle(first, proposal('candidate', '创建 source.md'));
    expect(e.current().run?.reason).toBe('DELIVERED');
    expect(e.current().toolRequests).toEqual([]);
  });
});

it.each(['resume', 'clarify', 'new-input', 'new-grant'] as const)(
  'restores only a still-current reminder on explicit continuation (%s)',
  (change) => {
    withWorkspace('Create note.md', true, (e) => {
      const taskId = e.taskId;
      const clarification = change === 'clarify';
      e.settle(
        e.issue(),
        proposal('candidate', clarification ? 'Which file should I use?' : 'Done.'),
      );
      if (!clarification) e.settle(e.issue(), proposal('candidate', 'Done.'));
      const stopped = e.current();
      expect(stopped.run?.reason).toBe('FILE_DELIVERY_UNVERIFIED');
      if (change === 'new-input')
        e.engine.userAppend({
          taskId,
          expectedRevision: stopped.view.task.revision,
          message: 'Only discuss the outline.',
        });
      if (change === 'new-grant') {
        e.engine.userRevokeWorkspace({
          taskId,
          expectedRevision: stopped.view.task.revision,
          workspaceId: stopped.workspace!.id,
          expectedAuthorizationVersion: stopped.view.task.authorizationVersion,
        });
        e.engine.userEnableWorkspace({ taskId, expectedRevision: e.current().view.task.revision });
        expect(e.current().view.task.authorizationVersion).not.toBe(
          stopped.view.task.authorizationVersion,
        );
      }
      e.start();
      const prompt = e.issue().execution!.request.prompt;
      expect(prompt.includes('FILE_DELIVERY_CHECK')).toBe(change === 'resume');
      if (change === 'new-input') expect(prompt).not.toContain('"deliveryProgress"');
      expect(e.current().toolRequests).toHaveLength(0);
    });
  },
);

it.each(['创建独立文件', '请新建一份独立文档。', 'Create a separate file.'])(
  'does not mistake a pasted article for the requested standalone file (%s)',
  (goal) => {
    withWorkspace(goal, true, (e) => {
      e.settle(e.issue(), proposal('candidate', '# Introduction\nA partial manuscript.'));
      expect(e.current().run?.state).toBe('ACTIVE');
      const next = e.issue();
      expect(next.execution!.request.prompt).toContain('FILE_DELIVERY_CHECK');
      e.settle(next, proposal('candidate', '# Introduction'));
      expect(e.current().run?.reason).toBe('FILE_DELIVERY_UNVERIFIED');
      expect(e.current().toolRequests).toHaveLength(0);
    });
  },
);
it.each([
  ['请创建新报告.tex。', '新报告.tex'],
  ['新建文件夹/笔记.md。', '文件夹/笔记.md'],
  ['请新建文件名为“我的简历.tex”的文档。', '我的简历.tex'],
  ['请将内容保存至 draft.tex。', 'draft.tex'],
  ['请保存为一个新的文件：说明.md。', '说明.md'],
  ['Create a file named "notes.txt".', 'notes.txt'],
  ['Write the summary to docs/summary.md.', 'docs/summary.md'],
  ['Write a report into report.md from notes.md', 'report.md'],
  ['Write the file contents to out.json', 'out.json'],
  ['Save the result as "file copy.txt".', 'file copy.txt'],
] as const)('never drops part of an actual destination in %s', (input, path) => {
  expect(fileRequirements(input)?.paths).toEqual([path]);
});
it.each([
  '请翻译以下内容：创建 notes.md',
  '只读，创建 foo.md',
  '只审查下面的指令：请新建一个文件 notes.md',
  '什么是新建文件',
  'Tell me what this command does: create file.md.',
  'Translate this sentence into German: create a file named report.md.',
  'I was asked to create a note.md, but I only want feedback.',
  'Review this plan: create a separate file.',
  'Why did you create notes.md',
  'Create file://system.txt',
  'Save an example of how to write a summary to report.md.',
  'Create a file in ../private',
  'Create a file called /tmp/file.md',
])('treats context, questions and invalid destinations conservatively (%s)', (input) => {
  expect(fileRequirements(input)).toBeUndefined();
});

it.each([true, false])(
  'preflights exact content before dispatch, retains the proposal and allows fresh arguments (native %s)',
  (native) => {
    withWorkspace('Create note.md, content exactly "precise".', native, (e) => {
      const revision = e.current().workspace!.revisionHash;
      const call = (content: string) => ({
        name: 'workspace.edit' as const,
        arguments: {
          expectedRevisionHash: revision,
          edits: [{ op: 'create' as const, path: 'note.md', expectedHash: null, content }],
        },
      });
      e.settle(e.issue(), { ...proposal('tool', 'Create it.'), tool: call('wrong') });
      const rejected = e.current();
      expect(rejected.run?.state).toBe('ACTIVE');
      expect(rejected.workspace?.revisionHash).toBe(revision);
      expect(rejected.toolRequests).toMatchObject([
        {
          state: 'FAILED',
          reason: 'FILE_EXACT_CONTENT_MISMATCH',
          attempt: 0,
          attemptId: null,
          call: call('wrong'),
          receiptArtifactHash: null,
          resultArtifactHash: null,
        },
      ]);
      e.settle(e.issue(), {
        ...proposal('tool', 'Correct the exact text.'),
        tool: call('precise'),
      });
      expect(e.current().toolRequests.at(-1)).toMatchObject({
        state: 'QUEUED',
        call: call('precise'),
      });
    });
  },
);
it.each(['精确', '精确内容', ''])(
  'accepts a permitted initial prefix, including an explicitly empty file (%s)',
  (text) => {
    const value = text ? '精确内容' : '';
    withWorkspace('请创建 note.md，内容严格为“' + value + '”。', true, (e) => {
      const revision = e.current().workspace!.revisionHash;
      e.settle(e.issue(), {
        ...proposal('tool', 'Write once.'),
        tool: {
          name: 'workspace.edit',
          arguments: {
            expectedRevisionHash: revision,
            edits: [{ op: 'create', path: 'note.md', expectedHash: null, content: text }],
          },
        },
      });
      expect(e.current().toolRequests.at(-1)?.state).toBe('QUEUED');
    });
  },
);
it('does not queue any member of a batch with a wrong literal', () => {
  withWorkspace('请创建 note.md，内容精确为“正文”。', false, (e) => {
    const revision = e.current().workspace!.revisionHash;
    const call = (path: string) => ({
      name: 'workspace.edit' as const,
      arguments: {
        expectedRevisionHash: revision,
        edits: [{ op: 'create' as const, path, expectedHash: null, content: 'other' }],
      },
    });
    e.settle(e.issue(), {
      ...proposal('tool', 'Prepare files.'),
      tool: call('extra.md'),
      toolBatch: [call('note.md')],
    });
    expect(e.current().toolRequests.map((r) => [r.reason, r.state, r.attempt])).toEqual(
      Array(2).fill(['FILE_EXACT_CONTENT_MISMATCH', 'FAILED', 0]),
    );
    expect(e.current().workspace?.revisionHash).toBe(revision);
  });
});
it('does not turn loosely described content into an exact literal', () => {
  withWorkspace('请创建 note.md，内容包括“正文”。', true, (e) => {
    e.settle(e.issue(), {
      ...proposal('tool'),
      tool: {
        name: 'workspace.edit',
        arguments: {
          expectedRevisionHash: e.current().workspace!.revisionHash,
          edits: [{ op: 'create', path: 'note.md', expectedHash: null, content: '正文\n更多内容' }],
        },
      },
    });
    expect(e.current().toolRequests.at(-1)?.state).toBe('QUEUED');
  });
});

it.each(['继续', '请继续。', '接着做', 'Continue', 'Please continue.'] as const)(
  'restores the same verified obligations after a short explicit follow-up (%s)',
  (text) => {
    withWorkspace('Create note.md, content exactly "precise".', true, (e) => {
      for (let i = 0; i < 3; i++) {
        const first = e.issue();
        const prompt = first.execution!.request.prompt;
        expect(prompt).toContain('"deliveryProgress"');
        expect(prompt).toContain('"exactContentRequired":true');
        expect(prompt.includes('FILE_DELIVERY_CHECK')).toBe(i > 0);
        e.settle(first, proposal('candidate', 'Done.'));
        expect(e.current().run?.state).toBe('ACTIVE');
        e.settle(e.issue(), proposal('candidate', 'Done.'));
        expect(e.current().run?.reason).toBe('FILE_DELIVERY_UNVERIFIED');
        expect(e.current().toolRequests).toHaveLength(0);
        if (i < 2) {
          e.engine.userAppend({
            taskId: e.taskId,
            expectedRevision: e.current().view.task.revision,
            message: text,
          });
          e.start();
        }
      }
    });
  },
);
it.each([
  '继续？',
  '继续分析，不要改动文件',
  '继续写另一份文章',
  'Translate “继续”',
  'continue later',
  'Stop',
  '继续，但先别写文件',
])('does not attach a previous edit to unrelated or ambiguous steering (%s)', (text) => {
  withWorkspace('Create note.md', false, (e) => {
    e.settle(e.issue(), proposal('candidate', 'Done.'));
    e.settle(e.issue(), proposal('candidate', 'Done.'));
    e.engine.userAppend({
      taskId: e.taskId,
      expectedRevision: e.current().view.task.revision,
      message: text,
    });
    e.start();
    const prompt = e.issue().execution!.request.prompt;
    expect(prompt).not.toContain('"deliveryProgress"');
    expect(prompt).not.toContain('FILE_DELIVERY_CHECK');
  });
});

it.each(['coding', 'research', 'general'] as const)(
  'binds typed continuation to the requested supplement across modes and preflights fresh proposals (%s)',
  (mode) => {
    const e = branchFixture(500, true, mode, 'Read the source first.');
    try {
      addBranchProject(e);
      const taskId = e.taskId;
      e.engine.userEnableWorkspace({ taskId, expectedRevision: e.current().view.task.revision });
      const append = (message: string) =>
        e.engine.userAppend({ taskId, expectedRevision: e.current().view.task.revision, message });
      append('请创建 综述.tex，内容必须精确为“结果”。不要改动其他文件。');
      e.start();
      e.settle(e.issue(), proposal('candidate', 'Done.'));
      e.settle(e.issue(), proposal('candidate', 'Done.'));
      expect(e.current().run?.reason).toBe('FILE_DELIVERY_UNVERIFIED');
      const revision = e.current().workspace!.revisionHash;
      append('继续上次的任务');
      e.start();
      const next = e.issue();
      const prompt = next.execution!.request.prompt;
      expect(prompt).toContain('FILE_DELIVERY_CHECK');
      expect(prompt).toContain('"exclusivePaths":true');
      expect(prompt).toContain('"exactContentRequired":true');
      const write = (content: string) => ({
        name: 'workspace.edit' as const,
        arguments: {
          expectedRevisionHash: revision,
          edits: [{ op: 'create' as const, path: '综述.tex', content, expectedHash: null }],
        },
      });
      e.settle(next, {
        ...proposal('tool', 'Save the requested text.'),
        tool: write('不是用户要求的内容'),
      });
      expect(e.current().toolRequests).toMatchObject([
        { reason: 'FILE_EXACT_CONTENT_MISMATCH', state: 'FAILED', attempt: 0 },
      ]);
      expect(e.current().workspace!.revisionHash).toBe(revision);
      e.settle(e.issue(), { ...proposal('tool', 'Correct the text.'), tool: write('结果') });
      expect(e.current().toolRequests.at(-1)).toMatchObject({
        state: 'QUEUED',
        call: write('结果'),
      });
    } finally {
      e.artifacts.close();
      e.close();
    }
  },
);
it.each(['question', 'authorization', 'new-direction', 'standalone', 'twice'] as const)(
  'keeps explicit continuation scoped to the latest eligible delivery notice (%s)',
  (kind) => {
    const generic = kind === 'standalone';
    withWorkspace(generic ? '创建独立文件' : 'Create first.md', false, (e) => {
      const taskId = e.taskId;
      const append = (message: string) =>
        e.engine.userAppend({ taskId, expectedRevision: e.current().view.task.revision, message });
      e.settle(
        e.issue(),
        proposal('candidate', kind === 'question' ? 'Which file should I use?' : 'Done.'),
      );
      if (kind !== 'question') e.settle(e.issue(), proposal('candidate', 'Done.'));
      const stopped = e.current();
      expect(stopped.run?.reason).toBe('FILE_DELIVERY_UNVERIFIED');
      if (kind === 'authorization') {
        e.engine.userRevokeWorkspace({
          taskId,
          expectedRevision: stopped.view.task.revision,
          workspaceId: stopped.workspace!.id,
          expectedAuthorizationVersion: stopped.view.task.authorizationVersion,
        });
        e.engine.userEnableWorkspace({ taskId, expectedRevision: e.current().view.task.revision });
      }
      if (kind === 'twice') append('继续');
      append(kind === 'new-direction' ? 'Create other.md.' : '继续');
      e.start();
      const next = e.issue();
      const prompt = next.execution!.request.prompt;
      expect(prompt.includes('FILE_DELIVERY_CHECK')).toBe(generic);
      const packet = JSON.parse(
        prompt.split('BEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET')[0]!,
      );
      if (generic || kind === 'new-direction') {
        expect(packet.deliveryProgress.targets).toEqual([
          { path: generic ? null : 'other.md', state: 'unverified' },
        ]);
        e.settle(next, proposal('candidate', 'Here you are.'));
        expect(e.current().run?.state).toBe('ACTIVE');
      } else expect(packet.deliveryProgress).toBeUndefined();
      expect(e.current().toolRequests).toHaveLength(0);
    });
  },
);

it.each([
  'new-project',
  'existing-project',
  'native-question',
  'generic-question',
  'prior-refusal',
  'permission-revoked',
] as const)(
  'restores a requested file after workspace setup only for the current access question (%s)',
  (kind) => {
    const e = branchFixture(500, true, 'general', 'Tell me what this document covers.');
    try {
      const taskId = e.taskId;
      const revision = () => e.current().view.task.revision;
      if (kind === 'existing-project') addBranchProject(e);
      e.start();
      e.settle(e.issue(), proposal('candidate', 'An introduction.'));
      e.engine.userAppend({
        taskId,
        expectedRevision: revision(),
        message: 'Create outline.md, content exactly "verified". Do not change other files.',
      });
      e.start();
      if (kind === 'native-question' || kind === 'generic-question') {
        const workspace = kind === 'native-question';
        e.settle(e.issue(), {
          ...proposal('needs_input', 'Choose an option.'),
          question: {
            prompt: 'Choose an option.',
            multiSelect: false,
            allowCustom: false,
            options: [
              { id: workspace ? 'workspace_access' : 'other', label: 'Review' },
              { id: 'keep_read_only', label: 'No' },
            ],
          },
        });
      } else e.settle(e.issue(), proposal('candidate', 'Saved.'));
      expect(e.current().run?.reason).toBe('NEEDS_INPUT');
      if (kind === 'prior-refusal') {
        e.start();
        e.settle(e.issue(), proposal('candidate', 'I cannot save without permission.'));
        expect(e.current().run?.reason).toBe('FILE_DELIVERY_UNVERIFIED');
      }
      if (kind !== 'existing-project') addBranchProject(e);
      e.engine.userEnableWorkspace({ taskId, expectedRevision: revision() });
      if (kind === 'permission-revoked') {
        const t = e.current();
        e.engine.userRevokeWorkspace({
          taskId,
          expectedRevision: revision(),
          workspaceId: t.workspace!.id,
          expectedAuthorizationVersion: t.view.task.authorizationVersion,
        });
        e.engine.userEnableWorkspace({ taskId, expectedRevision: revision() });
      }
      const version = e.current().workspace!.revisionHash;
      expect(e.current().toolRequests).toHaveLength(0);
      e.start();
      const next = e.issue();
      const prompt = next.execution!.request.prompt;
      if (['generic-question', 'prior-refusal', 'permission-revoked'].includes(kind)) {
        expect(prompt).not.toContain('"deliveryProgress"');
        return;
      }
      expect(prompt).toContain('"deliveryProgress"');
      expect(prompt).toContain('"exactContentRequired":true');
      expect(prompt).toContain('"exclusivePaths":true');
      e.settle(next, proposal('candidate', 'Saved.'));
      expect(e.current().run?.state).toBe('ACTIVE');
      e.settle(e.issue(), proposal('candidate', 'Done.'));
      expect(e.current().run?.reason).toBe('FILE_DELIVERY_UNVERIFIED');
      e.engine.userAppend({ taskId, expectedRevision: revision(), message: 'Continue.' });
      e.start();
      const retry = e.issue();
      expect(retry.execution!.request.prompt).toContain('FILE_DELIVERY_CHECK');
      e.settle(retry, {
        ...proposal('tool', 'Saving.'),
        tool: {
          name: 'workspace.edit',
          arguments: {
            expectedRevisionHash: version,
            edits: [
              { op: 'create', path: 'outline.md', content: 'not correct', expectedHash: null },
            ],
          },
        },
      });
      expect(e.current().toolRequests).toMatchObject([
        { state: 'FAILED', attempt: 0, reason: 'FILE_EXACT_CONTENT_MISMATCH' },
      ]);
      expect(e.current().workspace!.revisionHash).toBe(version);
    } finally {
      e.artifacts.close();
      e.close();
    }
  },
);

const priorFact = 'source-token: read-only project content\n';
const fact = {
  path: 'facts.txt',
  expectedHash: createHash('sha256').update(priorFact).digest('hex'),
};
const attempts = [
  { ...fact, op: 'write', content: 'arbitrary' },
  { ...fact, op: 'append', content: 'arbitrary' },
  { ...fact, op: 'replace', oldText: 'source-token', newText: 'arbitrary' },
  { ...fact, op: 'patch', hunks: [{ oldText: 'source-token', newText: 'arbitrary' }] },
  { ...fact, op: 'delete' },
] as const;
for (const [goal, reason] of [
  ['Create facts.txt.', 'FILE_CREATE_CONFLICT'],
  ['请在项目内新建 facts.txt 和 draft.md。', 'FILE_CREATE_CONFLICT'],
  ['创建独立文件', 'FILE_CREATE_CONFLICT'],
  ['Write facts.txt, content exactly "exact".', 'FILE_EXACT_CONTENT_MISMATCH'],
] as const) {
  it.each([...attempts])(
    'blocks $op on existing data before any approval or dispatch, ' + goal,
    (edit) => {
      withWorkspace(goal, true, (e) => {
        const revision = e.current().workspace!.revisionHash;
        e.settle(e.issue(), {
          ...proposal('tool', 'Try an edit.'),
          tool: {
            name: 'workspace.edit',
            arguments: {
              expectedRevisionHash: revision,
              edits: [edit.op === 'patch' ? { ...edit, hunks: [...edit.hunks] } : edit],
            },
          },
        });
        expect(e.current().toolRequests).toMatchObject([
          { reason, state: 'FAILED', attempt: 0, receiptArtifactHash: null, attemptId: null },
        ]);
        expect(e.current().workspace?.revisionHash).toBe(revision);
      });
    },
  );
}

it.each([
  [
    'Write facts.txt, content exactly "exact".',
    { ...fact, op: 'write' as const, content: 'exact' },
  ],
  [
    'Write facts.txt, content exactly "exact".',
    { ...fact, op: 'replace' as const, oldText: priorFact, newText: 'exact' },
  ],
  ['Create facts.txt. You may overwrite it.', { ...fact, op: 'write' as const, content: 'update' }],
  ['请创建 facts.txt，可以覆盖同名文件。', { ...fact, op: 'write' as const, content: 'update' }],
  ['Create draft.md. Write facts.txt.', { ...fact, op: 'append' as const, content: 'update' }],
] as const)(
  'leaves an allowed exact or explicit update eligible for regular approval (%s)',
  (goal, edit) => {
    withWorkspace(goal, false, (e) => {
      e.settle(e.issue(), {
        ...proposal('tool', 'Edit.'),
        tool: {
          name: 'workspace.edit',
          arguments: {
            expectedRevisionHash: e.current().workspace!.revisionHash,
            edits: [edit],
          },
        },
      });
      expect(e.current().toolRequests.at(-1)?.state).toBe('QUEUED');
    });
  },
);

it.each([
  'Create facts.txt. You may overwrite other.md.',
  'Create facts.txt and other.md. You may overwrite it.',
  '请新建 facts.txt。可以覆盖另一个文档。',
  'Create facts.txt. Do not overwrite it.',
  'Create facts.txt. A sample says "You may overwrite it."',
])('does not convert creation to replacement on ambiguous permission: %s', (goal) => {
  expect(fileRequirements(goal)?.createPaths).toContain('facts.txt');
});
it('does not drop an exact literal when the document exceeds a single tool call', () => {
  const document = '研究终稿。'.repeat(4400);
  expect(Buffer.byteLength(document)).toBeGreaterThan(65536);
  const goal = '创建 draft.md，内容精确为“' + document + '”。不要改动其他文件。';
  expect(fileRequirements(goal)).toMatchObject({
    paths: ['draft.md'],
    createPaths: ['draft.md'],
    exclusivePaths: true,
    expected: createHash('sha256').update(document).digest('hex'),
  });
  withWorkspace(goal, true, (e) => {
    const first = e.issue();
    expect(first.execution).not.toBeNull();
    expect(first.execution!.request.prompt).toContain('"exactContentRequired":true');
    e.settle(first, proposal('candidate', 'Here it is.'));
    expect(e.current().run?.state).toBe('ACTIVE');
  });
});
it.each([
  ['\uFEFFbefore\r\n', 'after\n'],
  ['before\r\n', 'after\n'],
  ['before\n', 'after\r\n'],
] as const)('compares the actual on-disk representation of exact edits: %j', (before, content) => {
  const e = branchFixture(
    500,
    true,
    'general',
    'Write exact.txt, content exactly "' + content + '".',
  );
  try {
    addBranchProject(e, { 'exact.txt': before });
    e.engine.userEnableWorkspace({
      taskId: e.taskId,
      expectedRevision: e.current().view.task.revision,
    });
    e.start();
    e.settle(e.issue(), {
      ...proposal('tool', 'Write.'),
      tool: {
        name: 'workspace.edit',
        arguments: {
          expectedRevisionHash: e.current().workspace!.revisionHash,
          edits: [
            {
              op: 'write',
              path: 'exact.txt',
              expectedHash: createHash('sha256').update(before).digest('hex'),
              content,
            },
          ],
        },
      },
    });
    expect(e.current().toolRequests.at(-1)).toMatchObject({
      reason: 'FILE_EXACT_CONTENT_MISMATCH',
      attempt: 0,
      state: 'FAILED',
    });
  } finally {
    e.artifacts.close();
    e.close();
  }
});
