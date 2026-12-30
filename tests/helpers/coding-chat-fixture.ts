import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { expect } from 'vitest';
import { KernelClient } from '../../dist/packages/kernel/src/index.js';
import { DesktopService } from '../../packages/control/src/service.js';
import type { SecretProtector } from '../../packages/control/src/vault.js';
import type { ModelResourceCatalog } from '../../packages/contracts/src/model-resources.js';

export type Wire = {
  tools: { function: { name: string } }[];
  messages: {
    role: string;
    content: string;
    tool_call_id?: string;
    tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  }[];
};
export const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export const original = 'export const answer = 1;\n';
export const first = 'export const answer = 2;\n';
export const final = 'export const answer = 42;\n';
export const path = 'answer.mjs';

export function reply(index: number, tool?: string, args?: unknown) {
  return replyBatch(index, tool ? [[tool, args]] : []);
}
export function replyBatch(index: number, calls: readonly (readonly [string, unknown])[]) {
  const delta = calls.length
    ? {
        role: 'assistant',
        tool_calls: calls.map(([name, args], i) => ({
          index: i,
          id: 'call_' + index + (i ? '_' + i : ''),
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        })),
      }
    : {
        role: 'assistant',
        content: 'Updated answer.mjs and verified the saved value by reading it back.',
      };
  const body = {
    id: 'offline-' + index,
    object: 'chat.completion.chunk',
    model: 'offline-coding',
    created: 100,
    choices: [{ index: 0, delta, finish_reason: calls.length ? 'tool_calls' : 'stop' }],
    usage: {
      prompt_tokens: 12500,
      completion_tokens: 50,
      total_tokens: 12550,
      prompt_cache_hit_tokens: 0,
    },
  };
  return new Response('data: ' + JSON.stringify(body) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function configure(service: DesktopService, rootPath: string, maxSteps: number) {
  await service.handle('desktop.saveApiConnection', {
    id: 'local',
    label: 'local',
    provider: 'openai',
    openaiProtocol: 'chat-completions',
    endpoint: 'http://127.0.0.1:1/v1',
    apiKey: 'OFFLINE-TEST-ONLY',
  });
  const catalog = (await service.handle('desktop.saveModelEntry', {
    id: 'coding-model',
    apiConnectionId: 'local',
    label: 'offline',
    model: 'offline-coding',
    maxOutputTokens: 4096,
    capabilities: { nativeTools: true, contextTokens: 131072 },
  })) as ModelResourceCatalog;
  const { revision, ...preferences } = catalog.preferences;
  await service.handle('desktop.saveResourcePreferences', {
    ...preferences,
    expectedRevision: revision,
    pinnedModelEntryId: 'coding-model',
    strategy: 'SINGLE',
    autoReasoning: false,
    extraReview: false,
    limits: { ...preferences.limits, maxSteps, maxCalls: maxSteps },
  });
  const snapshot = (await service.handle('desktop.importProjectSnapshot', { rootPath })) as {
    id: string;
  };
  return (await service.handle('desktop.createNavigationProject', {
    id: 'sample',
    name: 'sample',
    primaryRootId: 'primary',
    roots: [{ id: 'primary', label: 'sample', path: rootPath, snapshotId: snapshot.id }],
  })) as { id: string; revision: number };
}

// Use the real worker, request serializer, streaming decoder, ledger and disk
// workspace. modelFetch is a pure in-memory replacement with no network path.
export async function runScripted(
  next: (wires: Wire[]) => Response,
  goal = 'Update answer.mjs to export the value 42 and check the resulting file.',
  maxSteps = 10,
  inspect?: (work: string) => void,
  initialText = original,
  modules: Readonly<Record<string, string>> = {},
) {
  const profile = mkdtempSync(join(tmpdir(), 'horae-chat-profile-'));
  const work = mkdtempSync(join(tmpdir(), 'horae-chat-work-'));
  writeFileSync(join(work, path), initialText);
  for (const [file, content] of Object.entries(modules)) {
    if (!/^[a-z][a-z0-9-]*\.mjs$/.test(file) || file === path)
      throw new Error('UNEXPECTED_FIXTURE_MODULE');
    writeFileSync(join(work, file), content, { flag: 'wx' });
  }
  const data = join(profile, 'runtime');
  mkdirSync(data);
  const client = await KernelClient.open(data);
  const wires: Wire[] = [];
  const errors: unknown[] = [];
  const vault: SecretProtector = {
    async protectSecret(bytes) {
      return Buffer.from(bytes).reverse();
    },
    async unprotectSecret(bytes) {
      return Buffer.from(bytes).reverse();
    },
  };
  const service = new DesktopService(client, data, () => {}, vault, true, {
    modelFetch: async (url, init) => {
      try {
        expect(String(url)).toBe('http://127.0.0.1:1/v1/chat/completions');
        wires.push(JSON.parse(String(init?.body)));
        return next(wires);
      } catch (e) {
        errors.push(e);
        throw e;
      }
    },
    modelRequestTimeoutMs: 10000,
  });
  try {
    const project = await configure(service, work, maxSteps);
    const taskId = randomUUID();
    await service.handle('desktop.createAndStartResourceTask', {
      requestId: randomUUID(),
      taskId,
      goal,
      mode: 'coding',
      projectId: project.id,
      projectRevision: project.revision,
      enableProjectEdits: true,
      desktopMemory: 'PAUSE',
      useDefaultMcp: false,
      pinnedModelEntryId: 'coding-model',
      strategy: 'SINGLE',
      autoReasoning: false,
      extraReview: false,
      runMaxSteps: maxSteps,
    });
    await service.drain();
    if (errors.length) throw errors[0];
    const result = (await service.handle('desktop.userTask', { taskId })) as {
      run: { reason: string };
      messages: { role: string; kind: string; excerpt: string }[];
      toolRequests: { call: { name: string; arguments: unknown }; resultStatus: string | null }[];
    };
    inspect?.(work);
    return { wires, result, saved: readFileSync(join(work, path), 'utf8') };
  } finally {
    await service.stopActive();
    await service.drain();
    await client.close();
    for (const dir of [profile, work]) {
      if (
        dirname(resolve(dir)) !== resolve(tmpdir()) ||
        !/^horae-chat-(work|profile)-/.test(basename(dir))
      )
        throw new Error('UNEXPECTED_TEST_DIRECTORY');
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
}

export const packet = (wire: Wire) =>
  JSON.parse(wire.messages.find((m) => m.role === 'user')!.content);
export const receipt = (wire: Wire) =>
  JSON.parse(wire.messages.filter((m) => m.role === 'tool').at(-1)!.content);
export function write(expectedRevisionHash: string, expectedHash: string, content: string) {
  return { expectedRevisionHash, edits: [{ op: 'write', path, expectedHash, content }] };
}
