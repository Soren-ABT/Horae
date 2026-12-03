import { describe, expect, it } from 'vitest';
import { runHostProcess } from '../packages/host/src/process.js';
import { hostExecEnvironment } from '../packages/contracts/src/host-exec.js';

const base = {
  exe: process.execPath,
  cwd: process.cwd(),
  env: hostExecEnvironment(process.env),
  timeoutMs: 10_000,
  maxOutputBytes: 65_536,
  stdin: null,
};

describe('host process runner', () => {
  it('runs a command and captures stdout', async () => {
    const outcome = await runHostProcess({ ...base, argv: ['node', '-e', "console.log('hello')"] });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.spawnError).toBeNull();
    expect(outcome.stdout.trim()).toBe('hello');
    expect(outcome.timedOut).toBe(false);
  });

  it('preserves a non-zero exit code', async () => {
    const outcome = await runHostProcess({ ...base, argv: ['node', '-e', 'process.exit(3)'] });
    expect(outcome.exitCode).toBe(3);
  });

  it('cancels a long running command at the deadline', async () => {
    const started = Date.now();
    const outcome = await runHostProcess({
      ...base,
      argv: ['node', '-e', 'setTimeout(() => {}, 60000)'],
      timeoutMs: 600,
    });
    expect(outcome.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  it('truncates output at the byte budget', async () => {
    const outcome = await runHostProcess({
      ...base,
      argv: ['node', '-e', "process.stdout.write('x'.repeat(50000))"],
      maxOutputBytes: 1_000,
    });
    expect(outcome.truncated).toBe(true);
    expect(outcome.bytes).toBeLessThanOrEqual(1_000);
    expect(outcome.stdout.length).toBeLessThanOrEqual(1_000);
  });

  it('feeds stdin and closes it', async () => {
    const outcome = await runHostProcess({
      ...base,
      argv: [
        'node',
        '-e',
        "process.stdin.on('data', (chunk) => { console.log('got:' + String(chunk).trim()); process.exit(0); });",
      ],
      stdin: 'abc',
    });
    expect(outcome.stdout.trim()).toBe('got:abc');
    expect(outcome.exitCode).toBe(0);
  });

  it('stops the process when the caller aborts', async () => {
    const controller = new AbortController();
    const pending = runHostProcess(
      { ...base, argv: ['node', '-e', 'setTimeout(() => {}, 60000)'], timeoutMs: 60_000 },
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 200);
    const outcome = await pending;
    expect(outcome.timedOut).toBe(false);
    expect(Date.now()).toBeGreaterThan(0);
    expect(outcome.exitCode).not.toBe(0);
  });

  it('reports a spawn failure instead of throwing', async () => {
    const outcome = await runHostProcess({
      ...base,
      exe: 'horae-definitely-not-a-real-executable',
      argv: ['horae-definitely-not-a-real-executable'],
    });
    expect(outcome.spawnError).not.toBeNull();
    expect(outcome.exitCode).toBeNull();
  });
});
