import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { PipeAuthenticator } from '../packages/control/src/pipe-auth.js';
import { PipeDaemonClient } from '../packages/control/src/pipe-client.js';
import { dataDirectoryHash, endpointPath } from '../packages/control/src/pipe-server.js';
import * as unix from '../packages/control/src/unix-control.js';
import * as host from '../packages/host/src/index.js';

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function connect(dispatch: (method: string) => Promise<unknown>) {
  const dataDir = await mkdtemp(join(tmpdir(), 'horae-test-pipe-client-'));
  directories.push(dataDir);
  const key = randomBytes(32);
  const identity = {
    protocolVersion: 1 as const,
    instanceId: randomUUID(),
    dataDirHash: dataDirectoryHash(dataDir),
    ownerEpoch: 1,
  };
  await writeFile(
    endpointPath(dataDir),
    JSON.stringify({
      ...identity,
      pipeName: 'fixture',
      encryptedToken: 'fixture-local-discovery-only',
    }),
  );
  const server = new PipeAuthenticator(key, identity, dispatch);
  vi.spyOn(unix, 'hasUnixControl').mockReturnValue(false);
  vi.spyOn(host, 'unprotectSecret').mockResolvedValue(key);
  const requests: Record<string, unknown>[] = [];
  vi.spyOn(host, 'requestNativePipe').mockImplementation(async (_name, bytes) => {
    requests.push(JSON.parse(Buffer.from(bytes).toString('utf8')));
    return server.handle(bytes);
  });
  return {
    client: await PipeDaemonClient.connect({
      dataDir,
      nodePath: process.execPath,
      daemonPath: 'unused',
      start: false,
    }),
    requests,
  };
}

it('finishes a released request on close and sends only protocol identity fields', async () => {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { client, requests } = await connect(async (method) => {
    if (method !== 'ping') {
      entered();
      await held;
    }
    return 'confirmed';
  });
  const response = client.request('work');
  await started;
  const closing = client.close();
  try {
    await expect(client.request('work')).rejects.toThrow('DAEMON_CLIENT_CLOSED');
  } finally {
    release();
  }
  await expect(response).resolves.toBe('confirmed');
  await closing;
  expect(requests.some((frame) => frame.kind === 'request')).toBe(true);
  for (const frame of requests) {
    expect(frame).not.toHaveProperty('encryptedToken');
    expect(frame).not.toHaveProperty('pipeName');
  }
});

it('isolates observers and releases its last poll timer permanently on close', async () => {
  const { client } = await connect(async () => ({ eventCursor: 1 }));
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    client.onChange(() => {
      throw new Error('observer failed');
    });
    const other = vi.fn();
    client.onChange(other);
    await vi.advanceTimersByTimeAsync(750);
    await vi.waitFor(() => expect(other).toHaveBeenCalledTimes(1));
    await client.close();
    const dispose = client.onChange(other);
    expect(vi.getTimerCount()).toBe(0);
    dispose();
  } finally {
    await client.close();
  }
});

it('uses an older daemon cursor schema when signed discovery has no preview channel', async () => {
  const { client, requests } = await connect(async (method) =>
    method === 'ping' ? { eventCursor: 1 } : null,
  );
  const reader = {
    taskId: 'task',
    runId: 'run',
    operationId: 'operation',
    afterSequence: 7,
    readerId: randomUUID(),
  };
  try {
    await client.request('desktop.readAssistantPreview', { ...reader, waitMs: 1 });
    await client.request('desktop.readAssistantPreview', { ...reader, release: true });
    const previews = requests.filter((frame) => frame.method === 'desktop.readAssistantPreview');
    expect(previews).toHaveLength(1);
    expect(previews[0]?.params).toEqual({
      taskId: 'task',
      runId: 'run',
      operationId: 'operation',
      afterSequence: 7,
    });
  } finally {
    await client.close();
  }
});
