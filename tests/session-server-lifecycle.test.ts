import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { openSessionServer } from '../packages/control/src/session-server.js';
import { openCompanionServer } from '../packages/control/src/companion-server.js';
import { HoraeClient } from '../packages/sdk/src/index.js';
import { AssistantPreview } from '../packages/control/src/assistant-preview.js';

it('retains the cursor of a textless tool preparation and sends its next count exactly once', async () => {
  const active = new AssistantPreview('op', false, true);
  const cursors: (string | undefined)[] = [];
  let polls = 0;
  const server = await openSessionServer(
    {
      async request<T>(method: string, raw: unknown) {
        if (method === 'desktop.readAssistantPreview') {
          const request = raw as { operationId?: string; afterSequence: number };
          cursors.push(request.operationId);
          if (polls === 1 || polls === 3)
            active.observe(
              {
                type: 'tool',
                id: 'call-' + polls,
                name: 'workspace.list',
                arguments: '',
                complete: false,
              },
              polls,
            );
          return active.read(request) as T;
        }
        if (method !== 'desktop.sessionRunEvents') throw Error(method);
        return {
          events: [],
          cursor: 0,
          hasMore: false,
          run: {
            id: 'run',
            outcome: ++polls < 5 ? 'RUNNING' : 'DELIVERED',
            reason: null,
            maxSteps: 1,
            stepsAllocated: 1,
          },
        } as T;
      },
    },
    { port: 0, token: 'a'.repeat(43) },
  );
  try {
    const client = new HoraeClient({ server: server.url, token: 'a'.repeat(43) });
    const updates = (
      await Array.fromAsync(client.events({ sessionId: 'session', runId: 'run' }))
    ).filter((e) => e.type === 'output.preview');
    expect(
      updates.map((e) => [e.fromSequence, e.nextSequence, e.preparingTools, e.text, e.reset]),
    ).toEqual([
      [0, 1, 1, '', true],
      [1, 3, 2, '', false],
    ]);
    expect(cursors).toEqual([undefined, 'op', 'op', 'op']);
  } finally {
    await server.close();
  }
});

it('streams durable run events without reading previews when the subscriber disables them', async () => {
  const token = 'a'.repeat(43);
  const ref = { sessionId: 'session', runId: 'run' };
  let pages = 0,
    previews = 0;
  const server = await openSessionServer(
    {
      async request<T>(method: string) {
        if (method === 'desktop.readAssistantPreview') {
          previews++;
          return {
            operationId: 'op',
            nextSequence: 2,
            text: 'partial',
            reset: true,
            truncated: false,
          } as T;
        }
        if (method !== 'desktop.sessionRunEvents') throw Error(method);
        const running = pages++ === 0;
        return {
          run: {
            id: 'run',
            outcome: running ? 'RUNNING' : 'DELIVERED',
            reason: null,
            maxSteps: 1,
            stepsAllocated: 1,
          },
          events: running ? [{ type: 'run.started', runId: 'run', sequence: 1, at: 1 }] : [],
          cursor: 1,
          hasMore: false,
        } as T;
      },
    },
    { token, port: 0 },
  );
  try {
    const client = new HoraeClient({ server: server.url, token });
    const events = await Array.fromAsync(client.events(ref, { includePreview: false }));
    expect.soft(previews).toBe(0);
    expect
      .soft(events.map((e) => e.type))
      .toEqual(['stream.ready', 'run.started', 'stream.cursor', 'run.status', 'run.status']);
    pages = 0;
    const enabled = await Array.fromAsync(client.events(ref, { includePreview: true }));
    expect(
      enabled.some((event) => event.type === 'output.preview' && event.text === 'partial'),
    ).toBe(true);
    expect.soft(previews).toBe(1);
    for (const query of [
      'includePreview=maybe',
      'includePreview=0&includePreview=1',
      'includePreview=0&previewOperation=op&afterPreview=2',
    ]) {
      const response = await fetch(server.url + '/v1/sessions/session/runs/run/events?' + query, {
        headers: { authorization: 'Bearer ' + token },
      });
      expect.soft(response.status).toBe(400);
      await response.body?.cancel();
    }
    expect(pages).toBe(2);
  } finally {
    await server.close();
  }
});

it.each(['session', 'companion'])(
  '%s waits for an admitted controller request after closing its HTTP connection',
  async (surface) => {
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const token = 'a'.repeat(43);
    const control = {
      async request<T>() {
        entered.resolve();
        await released.promise;
        return null as T;
      },
    };
    const server =
      surface === 'session'
        ? await openSessionServer(control, { token, port: 0 })
        : await openCompanionServer(control, { port: 0 });
    const url =
      'url' in server ? `${server.url}/v1/sessions/example` : `${server.origin}/device/view`;
    const observation = fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => null);
    let didClose = false;
    try {
      await entered.promise;
      const close = server.close();
      expect(server.close()).toBe(close);
      void close.then(() => {
        didClose = true;
      });
      await observation;
      await setImmediate();
      expect(didClose).toBe(false);
      released.resolve();
      await close;
      expect(didClose).toBe(true);
    } finally {
      released.resolve();
      await server.close();
    }
  },
);
