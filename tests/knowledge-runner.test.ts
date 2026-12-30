import { seedHistoricalTask } from './helpers/desktop-resources.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../dist/packages/control/src/service.js';
import { runUserTask, reconcileUserTask } from '../dist/packages/kernel/src/user-runner.js';
import type { TaskView } from '../packages/kernel/src/index.js';
import type { UserTaskView, WorkProposal } from '../packages/contracts/src/user-task.js';
import type { KnowledgeSummary } from '../packages/contracts/src/knowledge.js';
import type { ProjectExecutionOptions } from '../packages/kernel/src/project-runner.js';

const directories: string[] = [],
  clients: KernelClient[] = [],
  services: DesktopService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.drain()));
  await Promise.all(clients.splice(0).map((c) => c.close()));
  for (const directory of directories.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-knowledge-runner-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function proposal(tool?: WorkProposal['tool']): WorkProposal {
  return {
    version: 1,
    kind: tool ? 'tool' : 'needs_input',
    message: 'Inspect the supplied source and preserve its limitations.',
    frontier: {
      summary: 'Retrieved source evidence requires independent review.',
      nextSteps: [],
      unresolved: ['Scientific validity is not established by retrieval.'],
    },
    ...(tool ? { tool } : {}),
  };
}
function response(value: WorkProposal) {
  return new Response(
    [
      { type: 'response.output_text.delta', delta: JSON.stringify(value) },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          model: 'test-model',
          service_tier: 'default',
          output: [],
          usage: {
            input_tokens: 4,
            output_tokens: 2,
            total_tokens: 6,
            input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          },
        },
      },
    ]
      .map((e) => `data: ${JSON.stringify(e)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
/** Only provider HTTP and credential protection are fixtures; import, actor and MCP stdio are real. */
async function setup(
  respond: (packet: any, ordinal: number) => WorkProposal,
  mode: 'research' | 'general' | 'coding' = 'research',
) {
  const root = fs.mkdtempSync(join(tmpdir(), 'horae-knowledge-runner-'));
  directories.push(root);
  const dataDir = join(root, 'state'),
    source = join(root, 'source');
  fs.mkdirSync(source);
  fs.writeFileSync(
    join(source, 'notes.md'),
    '# Harness observations\n\nConstraint reinjection preserves an explicit root record.\nA retrieved claim is not an independently validated result.\nLoopTransformer信号分类\n',
  );
  fs.writeFileSync(join(source, 'unsupported.pdf'), 'excluded binary-format fixture');
  const client = await KernelClient.open(dataDir);
  clients.push(client);
  const packets: any[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const prompt = JSON.parse(String(init?.body)).input as string;
    const p = JSON.parse(
      prompt.split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET\n')[0]!,
    );
    packets.push(p);
    return response(respond(p, packets.length));
  };
  const protector = {
    async protectSecret(v: Uint8Array) {
      return Buffer.from(v);
    },
    async unprotectSecret(v: Uint8Array) {
      return Buffer.from(v);
    },
  };
  const service = new DesktopService(client, dataDir, () => {}, protector, true, {
    modelFetch: fetch,
  });
  services.push(service);
  await service.handle('desktop.saveConnection', {
    id: 'fixture-model',
    provider: 'openai',
    model: 'test-model',
    label: 'Fixture',
    apiKey: 'offline-fixture-only',
  });
  const summary = (await service.handle('desktop.importKnowledgeCollection', {
    rootPath: source,
    label: 'Research notes',
  })) as KnowledgeSummary;
  const rate = { numerator: 1, denominator: 1 };
  let view = (await seedHistoricalTask(client, {
    mode,
    goal: 'Review supplied evidence for constraint preservation.',
    hardConstraints: [
      { id: 'no-self-accept', text: 'Retrieval never proves the scientific claim.' },
    ],
    connectionId: 'fixture-model',
    connectionRevision: 1,
    budgetMicroUsd: 10000,
    maxOutputTokens: 32,
    priceProfile: {
      id: 'fixture-prices',
      revision: 1,
      provider: 'openai',
      model: 'test-model',
      usageProfile: 'openai-responses-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'text-single-standard-no-tools-v1',
      rates: {
        input: rate,
        cachedInput: rate,
        output: rate,
        cacheWriteShort: rate,
        cacheWriteLong: rate,
      },
      fixedRequestMicroUsd: 0,
      inputTokenCeiling: 100,
      outputTokenCeiling: 32,
      provenance: { kind: 'user-configured', reference: 'Explicit offline fixture prices' },
    },
  })) as TaskView;
  view = (await service.handle('desktop.bindUserKnowledge', {
    taskId: view.task.id,
    expectedRevision: view.task.revision,
    collectionId: summary.id,
    generationHash: summary.generationHash,
  })) as TaskView;
  return { root, dataDir, source, client, service, summary, view, fetch, packets, protector };
}
async function state(s: Awaited<ReturnType<typeof setup>>) {
  return (await s.service.handle('desktop.userTask', { taskId: s.view.task.id })) as UserTaskView;
}
async function authorize(s: Awaited<ReturnType<typeof setup>>, maxSteps = 3) {
  await s.client.request('control.userStart', {
    id: randomUUID(),
    hash: 'c'.repeat(64),
    input: { taskId: s.view.task.id, expectedRevision: s.view.task.revision, maxSteps },
  });
  return (await state(s)).run!;
}

describe('local knowledge / real MCP runner with offline model HTTP', () => {
  it.each([
    ['general', 'standard-v2'],
    ['coding', 'standard-v2'],
    ['research', 'research-v3'],
  ] as const)(
    'finds English next to Han through MCP release and evidence validation in %s (%s)',
    async (mode, knowledgeRanking) => {
      const s = await setup(
        (_, n) =>
          n === 1
            ? proposal({ name: 'knowledge.search', arguments: { query: 'LoopTransformer' } })
            : proposal(),
        mode,
      );
      await s.service.handle('desktop.startUserTask', {
        taskId: s.view.task.id,
        expectedRevision: s.view.task.revision,
        maxSteps: 2,
      });
      await s.service.drain();
      expect((await state(s)).toolRequests[0]).toMatchObject({
        state: 'SUCCEEDED',
        knowledgeRanking,
      });
      const observed = s.packets[1].projectToolObservations.at(-1);
      const result = JSON.parse(observed.content);
      expect(result.payload.totalMatches).toBe(1);
      expect(result.payload.hits[0].excerpt).toContain('LoopTransformer信号分类');
      expect(result.sourceRefs[0].documentId).toBe(result.payload.hits[0].documentId);
    },
  );
  it('imports, binds and retrieves source evidence for a research task without a project', async () => {
    const s = await setup((p, n) => {
      expect(p.projectSnapshotAccess).toBeNull();
      expect(p.workspaceAccess).toBeNull();
      expect(p.knowledgeAccess.state).toBe('ACTIVE');
      if (n === 1)
        return proposal({
          name: 'knowledge.search',
          arguments: { query: 'constraint reinjection' },
        });
      const observed = p.projectToolObservations.at(-1),
        value = JSON.parse(observed.content);
      expect(observed.currentVersion).toBe(true);
      expect(observed.knowledge.generationHash).toBe(p.knowledgeAccess.generationHash);
      if (n === 2) {
        expect(value.payload.hits).toHaveLength(1);
        return proposal({
          name: 'knowledge.read',
          arguments: { documentId: value.payload.hits[0].documentId },
        });
      }
      expect(value.payload.content).toContain('Constraint reinjection');
      expect(value.sourceRefs[0]).toMatchObject({ path: 'notes.md', startLine: 1 });
      return proposal();
    });
    expect(s.summary).toMatchObject({ documentCount: 1, partial: true, excludedCount: 1 });
    await s.service.handle('desktop.startUserTask', {
      taskId: s.view.task.id,
      expectedRevision: s.view.task.revision,
      maxSteps: 3,
    });
    await s.service.drain();
    const current = await state(s);
    expect(s.packets).toHaveLength(3);
    expect(current.toolBudget.callsAllocated).toBe(2);
    expect(current.toolRequests.map((t) => t.state)).toEqual(['SUCCEEDED', 'SUCCEEDED']);
    expect(current.view.evidence).toEqual([]);
    expect(current.view.task.status).not.toBe('ACCEPTED');
    expect(current.projectGrant).toBeNull();
    expect(current.knowledgeGrant?.state).toBe('ACTIVE');
    expect(JSON.stringify(current)).not.toContain(s.source);
  });
  it('archives a read that crosses revocation and prevents another model turn', async () => {
    const s = await setup(() =>
        proposal({ name: 'knowledge.search', arguments: { query: 'constraint' } }),
      ),
      run = await authorize(s);
    let revoked = false;
    await runUserTask(s.client, s.dataDir, s.view.task.id, run.id, {
      fetch: s.fetch,
      credential: () => 'offline-fixture-only',
      toolBarrier: async (phase) => {
        if (phase === 'after-tool-read' && !revoked) {
          revoked = true;
          const current = await state(s);
          await s.service.handle('desktop.revokeUserKnowledge', {
            taskId: s.view.task.id,
            expectedRevision: current.view.task.revision,
            expectedAuthorizationVersion: current.knowledgeGrant!.authorizationVersion,
          });
        }
      },
    });
    const current = await state(s);
    expect(revoked).toBe(true);
    expect(s.packets).toHaveLength(1);
    expect(current.knowledgeGrant?.state).toBe('REVOKED');
    expect(current.toolRequests[0]?.state).toBe('STALE');
    expect(current.view.evidence).toEqual([]);
    expect(current.toolBudget.callsAllocated).toBe(1);
    expect(current.toolBudget.scannedBytesReserved).toBe(0);
  });
  it('reconciles an already released immutable read after a runner crash without calling the model', async () => {
    const s = await setup(() =>
        proposal({ name: 'knowledge.search', arguments: { query: 'constraint' } }),
      ),
      run = await authorize(s);
    const barrier: ProjectExecutionOptions['toolBarrier'] = async (phase) => {
      if (phase === 'after-tool-release') throw new Error('INJECTED_RUNNER_CRASH');
    };
    await expect(
      runUserTask(s.client, s.dataDir, s.view.task.id, run.id, {
        fetch: s.fetch,
        credential: () => 'offline-fixture-only',
        toolBarrier: barrier,
      }),
    ).rejects.toThrow('INJECTED_RUNNER_CRASH');
    expect((await state(s)).toolRequests[0]?.state).toBe('DISPATCHED');
    await reconcileUserTask(s.client, s.dataDir, s.view.task.id);
    const current = await state(s);
    expect(s.packets).toHaveLength(1);
    expect(current.toolRequests[0]).toMatchObject({ state: 'SUCCEEDED', attempt: 2 });
    // The interrupted immutable read may have happened: its allocation is conservatively used.
    expect(current.toolBudget.callsAllocated).toBe(2);
    expect(current.toolBudget.scannedBytesReserved).toBe(0);
    expect(current.view.evidence).toEqual([]);
  });
});
