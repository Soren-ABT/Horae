import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { GitProject } from '../packages/projects/src/git.js';
import { captureGitReview, splitGitReviewChange } from '../packages/projects/src/git-review.js';

const exec = promisify(execFile);

async function fixture(root: string) {
  const repository = join(root, 'repo');
  const git = async (...args: string[]) =>
    (
      await exec(
        'git',
        [
          '-C',
          repository,
          '-c',
          'user.name=Horae Test',
          '-c',
          'user.email=test@example.invalid',
          '-c',
          'core.autocrlf=false',
          ...args,
        ],
        { windowsHide: true },
      )
    ).stdout.trim();
  await exec('git', ['init', '--initial-branch=main', repository], { windowsHide: true });
  await writeFile(join(repository, 'source file.txt'), 'one\ntwo\n');
  await writeFile(join(repository, '.gitignore'), '*.local\n');
  await git('add', '.');
  await git('commit', '-m', 'Initial commit');
  const first = await git('rev-parse', 'HEAD');
  return { repository, first, git };
}

test('creates real linked checkouts and refuses foreign or dirty managed-worktree removal', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'horae-git-worktree-'));
  try {
    const { repository, first } = await fixture(directory);
    const checkout = join(directory, 'isolated worktree');
    const other = join(directory, 'second worktree');
    const cli = (...args: string[]) =>
      exec(process.execPath, [resolve('dist/apps/cli/src/main.js'), 'worktree', ...args]);
    await cli(
      'add',
      repository,
      checkout,
      '--ref',
      first,
      '--data-dir',
      join(directory, 'profile-one'),
    );
    await cli('add', repository, other, '--data-dir', join(directory, 'profile-two'));
    const list = JSON.parse(
      (await cli('list', repository, '--data-dir', join(directory, 'profile-one'))).stdout,
    );
    expect(list.filter((entry: { managed: boolean }) => entry.managed)).toEqual([
      expect.objectContaining({ head: first, detached: true }),
    ]);
    expect(await readFile(join(checkout, 'source file.txt'), 'utf8')).toMatch(/one\r?\ntwo\r?\n/);
    await expect(
      cli('remove', repository, other, '--data-dir', join(directory, 'profile-one')),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining('WORKTREE_NOT_MANAGED'),
    });
    await writeFile(join(checkout, 'backup.local'), 'keep ignored user data');
    await expect(
      cli('remove', repository, checkout, '--data-dir', join(directory, 'profile-one')),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining('WORKTREE_DIRTY'),
    });
    expect(await readFile(join(checkout, 'backup.local'), 'utf8')).toBe('keep ignored user data');
    await rm(join(checkout, 'backup.local'));
    await cli('remove', repository, checkout, '--data-dir', join(directory, 'profile-one'));
    expect(await (await GitProject.open(repository)).listWorktrees()).toHaveLength(2);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('gets exact changed lines for the working tree, merge base, commit and initial commit', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'horae-git-review-'));
  try {
    const { repository, first, git } = await fixture(directory);
    await git('branch', 'baseline');
    await writeFile(join(repository, 'source file.txt'), 'one\nchanged\n');
    await git('add', 'source file.txt');
    await git('commit', '-m', 'Change second line');
    await writeFile(join(repository, 'source file.txt'), 'one\nchanged\nworking\n');
    await writeFile(join(repository, 'untracked.txt'), 'new\n');
    await writeFile(join(repository, '.env'), 'secret=private\n');
    const project = await GitProject.open(repository);
    const diff = await captureGitReview(project, { type: 'uncommitted' });
    expect(diff.changes.map((change) => [change.path, [...change.right]])).toEqual([
      ['source file.txt', [3]],
      ['untracked.txt', [1]],
    ]);
    expect(diff.omitted).toBe(1);
    const base = await captureGitReview(project, { type: 'base', ref: 'baseline' });
    const commit = await captureGitReview(project, { type: 'commit', ref: 'HEAD' });
    expect(base).toEqual(commit);
    expect([...commit.changes[0]!.left]).toEqual([2]);
    expect([...commit.changes[0]!.right]).toEqual([2]);
    const initial = await captureGitReview(project, { type: 'commit', ref: first });
    expect(initial.changes.find((change) => change.path === 'source file.txt')?.right).toEqual(
      new Set([1, 2]),
    );
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('splits an oversized Git file patch by complete hunks and lines with exact left and right locations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'horae-review-chunks-'));
  try {
    const { repository, git } = await fixture(directory);
    const path = join(repository, 'large.txt');
    const original = Array.from(
      { length: 500 },
      (_, index) => 'original ' + index + ' ' + 'x'.repeat(80),
    );
    await writeFile(path, original.join('\n') + '\n');
    await git('add', 'large.txt');
    await git('commit', '-m', 'Large review fixture');
    const changed = original.map((line, index) =>
      index < 200 || index > 350 ? line.replace('original', 'updated') : line,
    );
    await writeFile(path, changed.join('\n'));
    const { changes } = await captureGitReview(await GitProject.open(repository), {
      type: 'uncommitted',
    });
    const full = changes.find((change) => change.path === 'large.txt')!;
    const parts = splitGitReviewChange(full, 12_000);
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.every((part) => part.path === full.path && part.patch.length <= 12_000)).toBe(
      true,
    );
    for (const side of ['left', 'right'] as const) {
      expect(parts.flatMap((part) => [...part[side]])).toEqual([...full[side]]);
    }
    expect(parts.at(-1)?.patch).toContain('\\ No newline at end of file');
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
