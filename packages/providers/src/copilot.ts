import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import {
  CopilotClient,
  RuntimeConnection,
  type CopilotSession,
  type SessionEvent,
} from '@microsoft/copilot-sdk';
import type { ModelBackend } from '../../contracts/src/model-backend.js';
import type { NativeTransport } from './types.js';

type Copilot = Extract<ModelBackend, { kind: 'copilot' }>;
const PREFIX = 'horae-copilot-';

type RuntimeLaunch = { path: string; args: string[] };

async function localCopilot(backend: Copilot, key: string, launch?: RuntimeLaunch) {
  if (backend.cliPath && !isAbsolute(backend.cliPath)) throw new Error('COPILOT_CLI_PATH_INVALID');
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, PREFIX));
  const env = Object.fromEntries(
    [
      'PATH',
      'Path',
      'PATHEXT',
      'SystemRoot',
      'WINDIR',
      'TEMP',
      'TMP',
      'TMPDIR',
      'HOME',
      'USERPROFILE',
      'LOCALAPPDATA',
      'APPDATA',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'NO_PROXY',
      'SSL_CERT_FILE',
      'NODE_EXTRA_CA_CERTS',
    ].flatMap((name) => {
      const value = process.env[name];
      return value ? [[name, value]] : [];
    }),
  );
  const client = new CopilotClient({
    mode: 'empty',
    runtime: RuntimeConnection.forSpawnedStdio({
      baseDirectory: directory,
      workingDirectory: directory,
      env,
      ...(backend.cliPath ? { path: backend.cliPath } : {}),
      ...launch,
    }),
    github:
      backend.auth === 'github-token'
        ? { token: key, useLoggedInUser: false }
        : { useLoggedInUser: true },
  });
  return {
    client,
    directory,
    async dispose() {
      try {
        await client.forceStop();
      } finally {
        const resolved = await realpath(directory).catch(() => null);
        if (resolved && dirname(resolved) === parent && basename(resolved).startsWith(PREFIX))
          await rm(resolved, { force: true, recursive: true, maxRetries: 4, retryDelay: 100 });
      }
    },
  };
}

interface CopilotUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
}

async function* copilotFrames(
  session: CopilotSession,
  model: string,
  prompt: string,
  signal?: AbortSignal,
) {
  const events: Array<{ type: string; delta: string }> = [];
  let usage: CopilotUsage | undefined;
  let failure: unknown;
  let done = false;
  let seenDelta = false;
  let wake: (() => void) | undefined;
  const unsubscribe = session.on((event: SessionEvent) => {
    if (event.type === 'assistant.usage') usage = event.data;
    if (event.type === 'assistant.message_delta') {
      const delta = event.data.deltaContent;
      if (events.length >= 1024) {
        failure = new Error('COPILOT_STREAM_LIMIT');
        void session.abort().catch(() => {});
      } else {
        events.push({ type: 'response.output_text.delta', delta });
        seenDelta = true;
      }
    }
    wake?.();
  });
  const abort = () => {
    void session.abort().catch(() => {});
    wake?.();
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    const sending = session
      .sendAndWait(prompt, 120_000)
      .catch((error) => {
        failure ??= error;
      })
      .finally(() => {
        done = true;
        wake?.();
      });
    while (!done || events.length) {
      signal?.throwIfAborted();
      if (failure) throw failure;
      if (events.length) yield events.shift()!;
      else
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
    }
    if (failure) throw failure;
    const final = await sending;
    if (!seenDelta && final?.data.content)
      yield { type: 'response.output_text.delta', delta: final.data.content };
    const metered =
      Number.isSafeInteger(usage?.inputTokens) && Number.isSafeInteger(usage?.outputTokens);
    yield {
      type: 'response.completed',
      response: {
        status: 'completed',
        model,
        service_tier: 'default',
        output: [],
        ...(metered
          ? {
              usage: {
                input_tokens: usage!.inputTokens,
                output_tokens: usage!.outputTokens,
                input_tokens_details: {
                  cached_tokens: usage!.cacheReadTokens ?? 0,
                  cache_write_tokens: 0,
                },
              },
            }
          : {}),
      },
    };
  } finally {
    unsubscribe();
    signal?.removeEventListener('abort', abort);
  }
}

export function copilotTransport(
  backend: Copilot,
  key: string,
  launch?: RuntimeLaunch,
): NativeTransport {
  return async (input, signal) => {
    if (typeof input.input !== 'string' || input.tools || input.previous_response_id)
      throw new Error('COPILOT_TEXT_PROFILE_REQUIRED');
    const model = String(input.model);
    const prompt = input.input;
    return (async function* () {
      const scope = await localCopilot(backend, key, launch);
      const stop = () => {
        void scope.client.forceStop().catch(() => {});
      };
      signal?.addEventListener('abort', stop, { once: true });
      try {
        signal?.throwIfAborted();
        await scope.client.start();
        const session = await scope.client.createSession({
          model,
          clientName: 'horae',
          workingDirectory: scope.directory,
          configDirectory: scope.directory,
          enableConfigDiscovery: false,
          tools: { availableTools: [] },
          permissions: { onRequest: () => ({ kind: 'denied-interactively-by-user' }) },
        });
        yield* copilotFrames(session, model, prompt, signal);
      } finally {
        signal?.removeEventListener('abort', stop);
        await scope.dispose();
      }
    })();
  };
}

export async function copilotModels(
  backend: Copilot,
  key: string,
  signal: AbortSignal,
  launch?: RuntimeLaunch,
): Promise<string[]> {
  const scope = await localCopilot(backend, key, launch);
  const abort = () => {
    void scope.client.forceStop().catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    await scope.client.start();
    return (await scope.client.listModels()).map(({ id }) => id);
  } finally {
    signal.removeEventListener('abort', abort);
    await scope.dispose();
  }
}
