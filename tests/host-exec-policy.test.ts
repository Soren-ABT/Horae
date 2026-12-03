import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HOST_EXEC_ALLOWLIST,
  hostExecIdentity,
  planHostExec,
  type HostExecPlanOptions,
} from '../packages/kernel/src/host-exec-policy.js';
import { hostExecEnvironment } from '../packages/contracts/src/host-exec.js';

const root = 'C:\\work\\project';
const env = {
  PATH: 'C:\\bin',
  SystemRoot: 'C:\\Windows',
  TEMP: 'C:\\temp',
  OPENAI_API_KEY: 'sk-secret',
  GITHUB_TOKEN: 'ghp-secret',
  RANDOM_THING: 'nope',
};

const plan = (input: unknown, override: Partial<HostExecPlanOptions> = {}) =>
  planHostExec(input, { projectRoot: root, env, ...override });

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code ?? 'NO_CODE';
  }
  return 'NO_ERROR';
};

describe('host exec policy', () => {
  it('accepts an allowlisted command at the project root', () => {
    const result = plan({ argv: ['git', 'status'], cwd: '' });
    expect(result.exe).toBe('git');
    expect(result.cwd).toBe(root);
    expect(result.timeoutMs).toBe(120_000);
    expect(result.maxOutputBytes).toBe(65_536);
    expect(result.stdin).toBeNull();
  });

  it('resolves a nested working directory inside the root', () => {
    const result = plan({ argv: ['node', '--version'], cwd: 'src/app' });
    expect(result.cwd).toBe(root + '\\src\\app');
  });

  it('drops secret and unknown environment variables', () => {
    const result = plan({ argv: ['git', 'status'], cwd: '' });
    expect(result.env.PATH).toBe('C:\\bin');
    expect(result.env.OPENAI_API_KEY).toBeUndefined();
    expect(result.env.GITHUB_TOKEN).toBeUndefined();
    expect(result.env.RANDOM_THING).toBeUndefined();
  });

  it('refuses an executable that is not on the allowlist', () => {
    expect(codeOf(() => plan({ argv: ['powershell', '-c', 'ls'], cwd: '' }))).toBe(
      'HOST_EXEC_NOT_ALLOWLISTED',
    );
  });

  it('refuses a path instead of a bare executable name', () => {
    expect(codeOf(() => plan({ argv: ['C:\\Program Files\\node.exe'], cwd: '' }))).toBe(
      'HOST_EXEC_PATH_FORBIDDEN',
    );
    expect(codeOf(() => plan({ argv: ['./node'], cwd: '' }))).toBe('HOST_EXEC_PATH_FORBIDDEN');
  });

  it('refuses shell and script launchers', () => {
    expect(codeOf(() => plan({ argv: ['tsc.cmd'], cwd: '' }))).toBe('HOST_EXEC_SHELL_REQUIRED');
    expect(codeOf(() => plan({ argv: ['run.ps1'], cwd: '' }))).toBe('HOST_EXEC_SHELL_REQUIRED');
  });

  it('refuses parent traversal and absolute working directories', () => {
    expect(codeOf(() => plan({ argv: ['git', 'status'], cwd: '../outside' }))).toBe(
      'HOST_EXEC_INVALID_CALL',
    );
    expect(codeOf(() => plan({ argv: ['git', 'status'], cwd: 'a/../../b' }))).toBe(
      'HOST_EXEC_INVALID_CALL',
    );
    expect(codeOf(() => plan({ argv: ['git', 'status'], cwd: 'C:\\Windows' }))).toBe(
      'HOST_EXEC_INVALID_CALL',
    );
  });

  it('refuses a malformed allowlist', () => {
    expect(
      codeOf(() =>
        plan({ argv: ['git', 'status'], cwd: '' }, { allowlist: { version: 1, executables: [] } }),
      ),
    ).toBe('HOST_EXEC_INVALID_ALLOWLIST');
  });

  it('refuses oversized argv and timeouts', () => {
    const argv = ['git', ...Array.from({ length: 64 }, (_, index) => 'x' + index)];
    expect(codeOf(() => plan({ argv, cwd: '' }))).toBe('HOST_EXEC_INVALID_CALL');
    expect(codeOf(() => plan({ argv: ['git'], cwd: '', timeoutMs: 600_001 }))).toBe(
      'HOST_EXEC_INVALID_CALL',
    );
  });

  it('binds approval identity to argv, cwd and timeout', () => {
    const first = plan({ argv: ['git', 'status'], cwd: '' });
    const second = plan({ argv: ['git', 'status'], cwd: 'src' });
    expect(hostExecIdentity(first)).not.toBe(hostExecIdentity(second));
    expect(hostExecIdentity(first)).toBe(
      hostExecIdentity(plan({ argv: ['git', 'status'], cwd: '' })),
    );
  });

  it('keeps only allowlisted environment names', () => {
    const result = hostExecEnvironment(env, { HORAE_HOST_EXEC: '1', API_TOKEN: 'leak' });
    expect(result).toEqual({
      PATH: 'C:\\bin',
      SystemRoot: 'C:\\Windows',
      TEMP: 'C:\\temp',
      HORAE_HOST_EXEC: '1',
    });
  });
});
