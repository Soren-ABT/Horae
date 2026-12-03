import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { KernelClient } from '../../../packages/kernel/src/index.js';
import { runFixture, type BarrierPhase } from '../../../packages/kernel/src/fixture-runner.js';
import { DesktopService } from '../../../packages/control/src/service.js';
import { servePipeDaemon } from '../../../packages/control/src/pipe-server.js';

interface StdioRequest {
  id: string;
  attemptId?: string;
  method: string;
  params?: unknown;
}

const args = process.argv.slice(2);
function option(name: string, fallback: string): string {
  const i = args.indexOf(name);
  return i < 0 ? fallback : (args[i + 1] ?? fallback);
}

if (args.includes('--pipe')) {
  try {
    await servePipeDaemon(resolve(option('--data-dir', '.horae/default')));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Daemon failed'}\n`);
    process.exitCode = 1;
  }
} else if (!args.includes('--stdio')) {
  process.stderr.write(
    'Horae daemon requires --stdio (trusted parent pipe) or --pipe (authenticated local control).\n',
  );
  process.exitCode = 2;
} else {
  const dataDir = resolve(option('--data-dir', '.horae/default'));
  let client: KernelClient | undefined;
  const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
  try {
    client = await KernelClient.open(dataDir, { leaseMs: Number(option('--lease-ms', '10000')) });
    const service = new DesktopService(client, dataDir, () => send({ event: 'changed' }));
    const inflight = new Set<Promise<void>>();
    send({
      event: 'ready',
      info: await client.info(),
      supportsAttemptId: true,
      source: 'mock-only-g0',
    });
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const dispatch = async (request: StdioRequest): Promise<void> => {
      const { id, attemptId } = request;
      try {
        let result: unknown;
        if (!client) throw new Error('DAEMON_STOPPED');
        if (request.method.startsWith('desktop.')) {
          result = await service.handle(request.method, request.params, request.id);
          send({ id, attemptId, result });
          return;
        }
        switch (request.method) {
          case 'stopActive':
            result = await service.stopActive();
            break;
          case 'command':
            result = await client.command(request.params);
            break;
          case 'view':
            result = await client.view(String(request.params));
            break;
          case 'list':
            result = await client.list();
            break;
          case 'info':
            result = await client.info();
            break;
          case 'putArtifact':
            result = await client.putArtifact(String(request.params));
            break;
          case 'events':
            result = await client.events(request.params as string | undefined);
            break;
          case 'backup':
            result = await client.backup(String(request.params));
            break;
          case 'runFixture': {
            const p = request.params as { taskId: string; pauseAt?: BarrierPhase };
            result = await runFixture(client, dataDir, p.taskId, {
              barrier: async (phase, operationId) => {
                if (p.pauseAt !== phase) return;
                send({ event: 'barrier', phase, operationId });
                await new Promise<void>(() => {}); // Explicit process-kill test barrier, never enabled by default.
              },
            });
            break;
          }
          default:
            throw new Error('Unknown method');
        }
        send({ id, attemptId, result });
      } catch (error) {
        send({
          id,
          attemptId,
          error: {
            code:
              typeof error === 'object' && error !== null && 'code' in error
                ? String(error.code)
                : 'HARNESS_ERROR',
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    };
    let closeRequest: StdioRequest | undefined;
    for await (const line of input) {
      let request: StdioRequest;
      try {
        if (Buffer.byteLength(line) > 1024 * 1024) throw new Error('Request too large');
        request = JSON.parse(line) as typeof request;
        if (
          typeof request.id !== 'string' ||
          !request.id ||
          request.id.length > 128 ||
          (request.attemptId !== undefined &&
            (typeof request.attemptId !== 'string' ||
              !request.attemptId ||
              request.attemptId.length > 128)) ||
          typeof request.method !== 'string'
        )
          throw new Error('Invalid request');
      } catch {
        send({
          id: null,
          error: { code: 'INVALID_REQUEST', message: 'Invalid local request envelope' },
        });
        continue;
      }
      if (request.method === 'close') {
        closeRequest = request;
        input.close();
        break;
      }
      if (inflight.size >= 64) {
        send({
          id: request.id,
          attemptId: request.attemptId,
          error: { code: 'BACKPRESSURE', message: 'Local request queue full' },
        });
        continue;
      }
      const work = dispatch(request).finally(() => inflight.delete(work));
      inflight.add(work);
    }
    await Promise.allSettled(inflight);
    await service.drain();
    await client.close();
    client = undefined;
    if (closeRequest)
      send({ id: closeRequest.id, attemptId: closeRequest.attemptId, result: true });
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  } finally {
    await client?.close();
  }
}
