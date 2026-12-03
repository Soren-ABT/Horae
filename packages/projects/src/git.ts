import { execFile } from 'node:child_process';
import { access, lstat, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { HoraeError } from '../../contracts/src/index.js';

const config = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'submodule.recurse=false',
  '-c',
  'maintenance.auto=false',
  '-c',
  'gc.auto=0',
];
const commitId = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

class GitFailure extends HoraeError {
  constructor(
    readonly exit: number | string | undefined,
    operation: string,
  ) {
    super('GIT_COMMAND_FAILED', `Git could not complete ${operation} (${exit ?? 'interrupted'}).`);
  }
}

async function gitExecutable(): Promise<string> {
  const path = process.env.PATH ?? process.env.Path ?? '';
  for (const directory of path.split(delimiter)) {
    const normalized = directory.replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(normalized)) continue;
    const candidate = join(normalized, process.platform === 'win32' ? 'git.exe' : 'git');
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return realpath(candidate);
    } catch {
      // Continue to the next executable in the current user's PATH.
    }
  }
  throw new HoraeError('GIT_UNAVAILABLE', 'Install Git and add it to PATH.');
}

function gitEnvironment(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(GIT_|HORAE_SERVER_TOKEN$|HORAE_MODEL_API_KEY$)/i.test(key),
      ),
    ),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    LC_ALL: 'C',
  };
}

function execute(executable: string, directory: string, args: string[], extra: string[] = []) {
  return new Promise<string>((done, reject) => {
    execFile(
      executable,
      ['--no-pager', '-C', directory, ...config, ...extra, ...args],
      {
        env: gitEnvironment(),
        windowsHide: true,
        encoding: 'buffer',
        maxBuffer: 4 * 1024 * 1024,
        timeout: 120_000,
      },
      (error, stdout) => {
        if (error) reject(new GitFailure(error.code ?? undefined, args[0] ?? 'command'));
        else {
          try {
            done(new TextDecoder('utf-8', { fatal: true }).decode(stdout));
          } catch {
            reject(
              new HoraeError('GIT_OUTPUT_ENCODING', 'Git returned a path or patch outside UTF-8.'),
            );
          }
        }
      },
    );
  });
}

async function workingDirectoryFilters(executable: string, directory: string) {
  let keys: string;
  try {
    keys = await execute(executable, directory, [
      'config',
      '--includes',
      '--null',
      '--name-only',
      '--get-regexp',
      '^filter[.]',
    ]);
  } catch (error) {
    if (error instanceof GitFailure && error.exit === 1) return [];
    throw error;
  }
  const prefixes = new Set(
    keys
      .split('\0')
      .filter(Boolean)
      .map((key) => key.slice(0, key.lastIndexOf('.')))
      .filter((key) => key.startsWith('filter.')),
  );
  return [...prefixes].flatMap((prefix) =>
    ['clean=', 'smudge=', 'process=', 'required=false'].flatMap((value) => [
      '-c',
      `${prefix}.${value}`,
    ]),
  );
}

export interface GitWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  detached: boolean;
  locked: string | null;
  prunable: boolean;
}

function worktrees(output: string): GitWorktree[] {
  return output
    .split('\0\0')
    .filter(Boolean)
    .map((block) => {
      const fields = new Map(
        block.split('\0').map((line) => {
          const separator = line.indexOf(' ');
          return separator < 0 ? [line, ''] : [line.slice(0, separator), line.slice(separator + 1)];
        }),
      );
      const path = fields.get('worktree');
      if (!path || !isAbsolute(path))
        throw new HoraeError('INVALID_GIT_OUTPUT', 'Invalid Git worktree inventory.');
      return {
        path,
        head: fields.get('HEAD') ?? null,
        branch: fields.get('branch') ?? null,
        detached: fields.has('detached'),
        locked: fields.get('locked') ?? null,
        prunable: fields.has('prunable'),
      };
    });
}

export const filesystemPathKey = (path: string) => {
  const normalized = resolve(path);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

async function absent(path: string) {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
      return true;
    throw error;
  }
}

export class GitProject {
  private constructor(
    readonly root: string,
    private readonly executable: string,
  ) {}

  static async open(directory: string) {
    const start = await realpath(directory);
    const executable = await gitExecutable();
    const root = await execute(executable, start, ['rev-parse', '--show-toplevel']);
    return new GitProject(await realpath(root.replace(/\r?\n$/, '')), executable);
  }

  run(args: string[]): Promise<string> {
    return execute(this.executable, this.root, args);
  }

  async withWorkingDirectory(args: string[]): Promise<string> {
    return execute(
      this.executable,
      this.root,
      args,
      await workingDirectoryFilters(this.executable, this.root),
    );
  }

  async resolveCommit(ref: string) {
    if (!ref || ref.length > 256 || ref.includes('\0'))
      throw new HoraeError('INVALID_GIT_REVISION', 'Provide a Git commit, branch or tag.');
    const hash = (
      await this.run(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])
    ).trim();
    if (!commitId.test(hash))
      throw new HoraeError('INVALID_GIT_REVISION', 'Git did not resolve a commit.');
    return hash;
  }

  async head(): Promise<string | null> {
    try {
      return (await this.run(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).trim();
    } catch (error) {
      if (error instanceof GitFailure && error.exit === 1) return null;
      throw error;
    }
  }

  async listWorktrees(): Promise<GitWorktree[]> {
    return worktrees(await this.run(['worktree', 'list', '--porcelain', '-z']));
  }

  async managedWorktree(directory: string, owner: string): Promise<GitWorktree> {
    const path = filesystemPathKey(await realpath(directory));
    // The first entry is the repository's primary checkout, never a managed task checkout.
    const managed = (await this.listWorktrees())
      .slice(1)
      .find(
        (entry) =>
          filesystemPathKey(entry.path) === path && entry.locked === owner && !entry.prunable,
      );
    if (!managed)
      throw new HoraeError(
        'WORKTREE_NOT_MANAGED',
        'No worktree at this path belongs to the selected profile.',
      );
    return managed;
  }

  async addWorktree(directory: string, ref: string, owner: string): Promise<GitWorktree> {
    const requested = resolve(directory);
    const path = join(await realpath(dirname(requested)), basename(requested));
    const hash = await this.resolveCommit(ref);
    if (!(await absent(path)))
      throw new HoraeError('WORKTREE_PATH_EXISTS', 'Choose a new worktree path.');
    // Register first, then disable filters from the configuration resolved in the actual linked checkout.
    await this.run([
      'worktree',
      'add',
      '--detach',
      '--no-checkout',
      '--lock',
      '--reason',
      owner,
      '--',
      path,
      hash,
    ]);
    try {
      const checkout = await GitProject.open(path);
      await checkout.withWorkingDirectory(['reset', '--hard', hash]);
    } catch {
      throw new HoraeError(
        'WORKTREE_CHECKOUT_FAILED',
        `Git registered an incomplete worktree at ${path}.`,
      );
    }
    return this.managedWorktree(path, owner);
  }

  async removeWorktree(directory: string, owner: string): Promise<void> {
    const target = await this.managedWorktree(directory, owner);
    const checkout = await GitProject.open(target.path);
    const dirty = await checkout.withWorkingDirectory([
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--ignored=matching',
      '--ignore-submodules=none',
    ]);
    if (dirty)
      throw new HoraeError(
        'WORKTREE_DIRTY',
        'The worktree has tracked, untracked or ignored changes.',
      );
    await this.run(['worktree', 'unlock', '--', target.path]);
    try {
      await this.withWorkingDirectory(['worktree', 'remove', '--', target.path]);
    } catch (error) {
      await this.run(['worktree', 'lock', '--reason', owner, '--', target.path]).catch(() => {});
      throw error;
    }
  }
}
