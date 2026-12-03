import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { HostExecAuthority } from '../packages/kernel/src/host-exec-state.js';
import { HostExecRunner, cancelHostExec } from '../packages/kernel/src/host-exec-runner.js';
import { hostExecEnvironment } from '../packages/contracts/src/host-exec.js';

const opened = new Set<{ store: Store; directory: string }>();
afterEach(() => {
  for (const handle of opened) {
    handle.store.close();
    rmSync(handle.directory, { recursive: true, force: true });
  }
  opened.clear();
});

function open() {
  const directory = mkdtempSync(join(tmpdir(), 'horae-host-cancel-'));
  const store = new Store(directory);
  opened.add({ store, directory });
  const runner = new HostExecRunner(new HostExecAuthority(store), new ArtifactStore(directory), {
    projectRoot: process.cwd(),
    allowlist: { version: 1, executables: ['node'] },
    env: hostExecEnvironment(process.env, {
      PATH: dirname(process.execPath) + ';' + (process.env.PATH ?? ''),
    }),
  });
  return runner;
}

describe('host execution cancel', () => {
  it('stops a running command and settles it as CANCELLED', async () => {
    const runner = open();
    const started = runner.start({
      taskId: 'task-c',
      ownerEpoch: 1,
      operationId: 'op-cancel',
      call: { argv: ['node', '-e', 'setTimeout(() => {}, 60000)'], cwd: '' },
    });
    expect(started.record.status).toBe('RUNNING');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(cancelHostExec(started.record.id)).toBe(true);
    const settled = await started.done;
    expect(settled.status).toBe('CANCELLED');
    expect(settled.reason).toBe('cancelled');
  });

  it('reports false for a record that is not running', () => {
    expect(cancelHostExec('host-missing')).toBe(false);
  });
});
