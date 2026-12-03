import { randomBytes, randomInt } from 'node:crypto';
import { DesktopService } from '../../dist/packages/control/src/service.js';
import { openSessionServer } from '../../dist/packages/control/src/session-server.js';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { HoraeClient } from '../../packages/sdk/src/index.js';
import { seedResourcePool } from './desktop-resources.js';

export const replayModel = 'offline-harness-replay';

export function completion(output: unknown[] = []) {
  return {
    type: 'response.completed',
    response: {
      status: 'completed',
      model: replayModel,
      output,
      service_tier: 'default',
      usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
    },
  };
}

export function sse(event: unknown) {
  return `data: ${JSON.stringify(event)}\n\n`;
}

export const sseHeaders = { 'content-type': 'text/event-stream' };

async function openReplayServer(control: Parameters<typeof openSessionServer>[0], token: string) {
  // Some hosts allocate ports reserved by Fetch when binding to port zero.
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      return await openSessionServer(control, { token, port: randomInt(24_000, 48_000) });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error('Replay fixture could not reserve a loopback port');
}

export function recordedResponse(text: string, items?: unknown[]) {
  return new Response(
    (text ? sse({ type: 'response.output_text.delta', delta: text }) : '') + sse(completion(items)),
    { headers: sseHeaders },
  );
}

export async function replayHarness(dataDir: string, modelFetch: typeof fetch) {
  const kernel = await KernelClient.open(dataDir);
  // No provider credentials are used. The placeholder belongs only to this test profile.
  const fakeVault = {
    protectSecret: async (bytes: Uint8Array) => Buffer.from(bytes),
    unprotectSecret: async (bytes: Uint8Array) => Buffer.from(bytes),
  };
  const service = new DesktopService(kernel, dataDir, () => {}, fakeVault, true, { modelFetch });
  const control = {
    request: <T>(method: string, input?: unknown, requestId?: string) =>
      service.handle(method, input, requestId) as Promise<T>,
  };
  const token = randomBytes(32).toString('base64url');
  try {
    await seedResourcePool(service, {
      id: 'replay',
      model: replayModel,
      nativeTools: true,
      maxSteps: 4,
    });
    const server = await openReplayServer(control, token);
    return {
      kernel,
      control,
      client: new HoraeClient({ server: server.url, token }),
      url: server.url,
      token,
      async close() {
        await server.close();
        await service.stopActive().catch(() => {});
        await service.drain();
        await kernel.close();
      },
    };
  } catch (error) {
    await kernel.close();
    throw error;
  }
}
