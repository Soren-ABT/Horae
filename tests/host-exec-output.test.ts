import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore, Store } from '../packages/storage/src/index.js';
import { HostExecAuthority } from '../packages/kernel/src/host-exec-state.js';
import { HostExecRunner, hostExecOutput } from '../packages/kernel/src/host-exec-runner.js';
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
  const directory = mkdtempSync(join(tmpdir(), 'horae-host-output-'));
  const store = new Store(directory);
  opened.add({ store, directory });
  return new HostExecRunner(new HostExecAuthority(store), new ArtifactStore(directory), {
    projectRoot: process.cwd(),
    allowlist: { version: 1, executables: ['node'] },
    env: hostExecEnvironment(process.env, {
      PATH: dirname(process.execPath) + ';' + (process.env.PATH ?? ''),
    }),
  });
}

describe('host execution live output', () => {
  it('exposes chunks while the process is still running', async () => {
    const runner = open();
    const script = [
      'let i = 0;',
      "const t = setInterval(() => { console.log('line ' + ++i); if (i >= 5) clearInterval(t); }, 200);",
    ].join(' ');
    const started = runner.start({
      taskId: 'task-o',
      ownerEpoch: 1,
      operationId: 'op-output',
      call: { argv: ['node', '-e', script], cwd: '' },
    });
    await new Promise((resolve) => setTimeout(resolve, 900));
    const live = hostExecOutput(started.record.id);
    expect(live.live).toBe(true);
    expect(live.text).toContain('line 1');
    const settled = await started.done;
    expect(settled.status).toBe('EXITED');
    expect(hostExecOutput(started.record.id).live).toBe(false);
  });

  it('returns an empty, non-live result for an unknown record', () => {
    expect(hostExecOutput('host-missing')).toEqual({ text: '', live: false });
  });
});
