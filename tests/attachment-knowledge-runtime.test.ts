import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KernelClient as ClientType, TaskView } from '../packages/kernel/src/index.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import type { UserReasoningView } from '../packages/contracts/src/reasoning-assist.js';
import type { AttachmentPreparation } from '../packages/contracts/src/attachments.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { ArtifactStore, openStore } from '../packages/storage/src/index.js';
import { KnowledgeAuthority } from '../packages/kernel/src/knowledge-state.js';
import { createAttachmentGenerations } from '../packages/knowledge/src/attachment-generation.js';
import {
  KnowledgeGenerationSchema,
  KnowledgeToolResultSchema,
} from '../packages/contracts/src/knowledge.js';
import { getExpectedKnowledgeCatalog } from '../packages/knowledge/src/catalog.js';
import { readSessionBundle } from '../packages/kernel/src/session-bundle.js';

const { KernelClient } = (await import(
  new URL('../dist/packages/kernel/src/index.js', import.meta.url).href
)) as { KernelClient: typeof ClientType };
const { runUserTask } = (await import(
  new URL('../dist/packages/kernel/src/user-runner.js', import.meta.url).href
)) as typeof import('../packages/kernel/src/user-runner.js');
const environments: Array<{ directory: string; client: ClientType }> = [];
afterEach(async () => {
  for (const env of environments.splice(0)) {
    await env.client.close();
    if (
      dirname(resolve(env.directory)) !== resolve(tmpdir()) ||
      !basename(env.directory).startsWith('horae-attachment-knowledge-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(env.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
function profile() {
  const rate = { numerator: 0, denominator: 1 };
  return {
    id: 'offline-attachment-knowledge',
    revision: 1,
    provider: 'openai',
    model: 'offline-material-reader',
    usageProfile: 'openai-responses-text-v1',
    currency: 'USD',
    unit: 'microUSD',
    requestShape: 'text-single-standard-no-tools-v1',
    rates: {
      input: rate,
      output: rate,
      cachedInput: rate,
      cacheWriteShort: rate,
      cacheWriteLong: rate,
    },
    fixedRequestMicroUsd: 10,
    inputTokenCeiling: 100000,
    outputTokenCeiling: 1000,
    provenance: {
      kind: 'user-configured',
      reference: 'Explicit offline SDK fixture; no billable API',
    },
  };
}
function response(value: unknown) {
  return new Response(
    [
      { type: 'response.output_text.delta', delta: JSON.stringify(value) },
      {
        type: 'response.completed',
        response: {
          id: randomUUID(),
          status: 'completed',
          model: 'offline-material-reader',
          service_tier: 'default',
          output: [],
          usage: {
            input_tokens: 4,
            output_tokens: 2,
            total_tokens: 6,
            input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
        },
      },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
function proposal(kind: string, extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    kind,
    message: 'Read the explicitly selected current material.',
    frontier: {
      summary: 'Preserve exact source identity and unresolved scientific coverage.',
      nextSteps: [],
      unresolved: [],
    },
    ...extra,
  };
}
type Packet = Record<string, any>;
function packet(init?: RequestInit): Packet {
  const body = JSON.parse(String(init?.body));
  return JSON.parse(body.input.split('\nBEGIN_TASK_PACKET\n')[1].split('\nEND_TASK_PACKET')[0]);
}
function observation(p: Packet, kind: 'search' | 'read', collectionId?: string) {
  const parsed = p.projectToolObservations
    .filter((o: any) => o.name.startsWith('knowledge.'))
    .map((o: any) => ({
      observation: o,
      result: KnowledgeToolResultSchema.parse(JSON.parse(o.content)),
    }));
  const found = parsed.findLast(
    (o: any) =>
      o.result.payload.kind === kind && (!collectionId || o.result.collectionId === collectionId),
  );
  expect(found).toBeDefined();
  expect(found.observation.currentVersion).toBe(true);
  expect(found.observation.receiptArtifactHash).toMatch(/^[a-f0-9]{64}$/);
  return found;
}
function target(p: Packet, kind: 'LIBRARY' | 'ATTACHMENT') {
  // Only metadata actually serialized into the model request may select the route.
  const row = p.knowledgeMaterials.items.find((r: any) => r.kind === kind);
  expect(row).toBeDefined();
  return { collectionId: row.target.collectionId, generationHash: row.target.generationHash };
}
async function setup(withPrimary = false) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-attachment-knowledge-')),
    store = openStore(directory),
    artifacts = new ArtifactStore(directory);
  store.putRecord('connection', 'offline', {
    id: 'offline',
    label: 'Offline metadata',
    provider: 'openai',
    model: 'offline-material-reader',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const knowledge = new KnowledgeAuthority(store, artifacts);
  const build = (label: string, values: string[]) => {
    const sources = values.map((text, index) => {
      const bytes = artifacts.put(text);
      return {
        index,
        id: `source-${index}`,
        fileName: `${label}-${index}.txt`,
        documentPath: `0${index + 1}/${label}-${index}.txt`,
        kind: 'TEXT' as const,
        failed: false,
        originalHash: bytes.hash,
        originalSize: bytes.size,
      };
    });
    const summary = createAttachmentGenerations(
      directory,
      `registered-${label}-${randomUUID()}`,
      sources,
    )[0]!;
    knowledge.register({ summary, catalog: getExpectedKnowledgeCatalog() });
    const generation = KnowledgeGenerationSchema.parse(
      JSON.parse(artifacts.read(summary.generationHash).toString('utf8')),
    );
    return { summary, documents: generation.documents };
  };
  const attachment = build('attachment', [
      'attachment-token allowed attachment text α',
      'attachment-token hidden sibling secret',
    ]),
    primary = withPrimary ? build('primary', ['primary-token explicit full library text']) : null;
  store.close();
  const client = await KernelClient.open(directory);
  environments.push({ directory, client });
  const mutate = async <T>(method: string, input: unknown, taskId?: string): Promise<T> =>
    (
      await client.request<{ result: T }>(method, {
        id: randomUUID(),
        hash: digest({ method, input }),
        ...(taskId ? { taskId } : {}),
        input,
      })
    ).result;
  const taskId = randomUUID();
  await mutate(
    'control.userCreate',
    {
      mode: 'research',
      goal: 'Read attachment-token and primary-token when explicitly authorized; do not infer scientific validity.',
      connectionId: 'offline',
      connectionRevision: 1,
      priceProfile: profile(),
      maxOutputTokens: 1000,
      budgetMicroUsd: 1000,
    },
    taskId,
  );
  let user = await client.request<UserTaskView>('control.userTask', { taskId });
  if (primary) {
    await mutate('control.userBindKnowledge', {
      taskId,
      expectedRevision: user.view.task.revision,
      collectionId: primary.summary.id,
      generationHash: primary.summary.generationHash,
    });
    user = await client.request<UserTaskView>('control.userTask', { taskId });
  }
  const prepared = await mutate<AttachmentPreparation>('control.attachmentIntakeFromRegistered', {
    requestId: randomUUID(),
    documents: [
      {
        collectionId: attachment.summary.id,
        generationHash: attachment.summary.generationHash,
        documentId: attachment.documents[0]!.id,
      },
    ],
  });
  await mutate('control.userSubmit', {
    taskId,
    submissionId: randomUUID(),
    intent: 'SAVE',
    message: '',
    attachments: [
      {
        requestId: prepared.requestId,
        manifestHash: prepared.manifestHash,
        selectedItemIds: prepared.manifest!.items.map((i) => i.id).sort(),
      },
    ],
    expectedInputVersion: user.view.task.inputVersion,
    expectedContractVersion: user.view.task.contractVersion,
    expectedAuthorizationVersion: user.view.task.authorizationVersion,
    expectedOwnerEpoch: user.view.task.ownerEpoch,
    expectedRunId: user.state.runId,
  });
  const state = () => client.request<UserTaskView>('control.userTask', { taskId });
  const start = async (steps: number) => {
    const current = await state();
    await mutate('control.userStart', {
      taskId,
      expectedRevision: current.view.task.revision,
      maxSteps: steps,
    });
    return (await state()).run!.id;
  };
  return { directory, artifacts, client, taskId, attachment, primary, mutate, state, start };
}
function readDriver(mode: 'root' | 'reasoning', includePrimary: boolean) {
  const packets: Packet[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const p = packet(init);
    packets.push(p);
    expect(JSON.stringify(p)).not.toContain('hidden sibling secret');
    expect(!!p.reasoning).toBe(mode === 'reasoning');
    const attached = target(p, 'ATTACHMENT');
    if (packets.length === 1)
      return response(
        proposal('tool', {
          tool: {
            name: 'knowledge.search',
            arguments: { query: 'attachment-token', cursor: 0, limit: 20 },
          },
          knowledgeTarget: attached,
        }),
      );
    if (packets.length === 2) {
      const search = observation(p, 'search', attached.collectionId);
      expect(search.result.payload.kind).toBe('search');
      expect(search.result.payload.totalMatches).toBe(1);
      expect(search.result.payload.hits).toHaveLength(1);
      return response(
        proposal('tool', {
          tool: {
            name: 'knowledge.read',
            arguments: {
              documentId: search.result.payload.hits[0].documentId,
              offsetBytes: 0,
              maxBytes: 4096,
            },
          },
          knowledgeTarget: attached,
        }),
      );
    }
    if (packets.length === 3) {
      const read = observation(p, 'read', attached.collectionId);
      expect(read.result.payload.content).toBe('attachment-token allowed attachment text α');
    }
    if (includePrimary) {
      const library = target(p, 'LIBRARY');
      expect(library.collectionId).not.toBe(attached.collectionId);
      if (packets.length === 3)
        return response(
          proposal('tool', {
            tool: {
              name: 'knowledge.search',
              arguments: { query: 'primary-token', cursor: 0, limit: 20 },
            },
            knowledgeTarget: library,
          }),
        );
      if (packets.length === 4) {
        const primarySearch = observation(p, 'search', library.collectionId);
        expect(primarySearch.result.payload.hits).toHaveLength(1);
        return response(
          proposal('tool', {
            tool: {
              name: 'knowledge.read',
              arguments: {
                documentId: primarySearch.result.payload.hits[0].documentId,
                offsetBytes: 0,
                maxBytes: 4096,
              },
            },
            knowledgeTarget: library,
          }),
        );
      }
      expect(observation(p, 'read', library.collectionId).result.payload.content).toBe(
        'primary-token explicit full library text',
      );
    }
    return response(
      proposal(
        'candidate',
        mode === 'reasoning'
          ? {
              reasoningReport: {
                result: 'PARTIAL',
                claims: [{ id: 'observed', text: 'The exact authorized source was read.' }],
                assumptions: [],
                unresolved: ['Semantic entailment and scientific validity remain unchecked.'],
              },
            }
          : { message: 'Actual frozen sources read; independent acceptance remains required.' },
      ),
    );
  });
  return { packets, fetch };
}
describe('actual root and local reasoning attachment knowledge runtime', () => {
  it('includes the selected native attachment without including its library siblings', async () => {
    const env = await setup();
    const { hash } = await env.client.request<{ hash: string }>('control.sessionBundleManifest', {
      taskId: env.taskId,
    });
    const manifest = readSessionBundle(env.artifacts, hash);
    const selected = env.attachment.documents[0]!;
    const sibling = env.attachment.documents[1]!;
    expect(manifest.attachments).toMatchObject([
      {
        state: 'ACTIVE',
        items: [{ originalHash: selected.artifactHash, originalSize: selected.size }],
      },
    ]);
    expect(manifest.artifacts).toContainEqual({ hash: selected.artifactHash, size: selected.size });
    expect(manifest.artifacts.some((artifact) => artifact.hash === sibling.artifactHash)).toBe(
      false,
    );
  });
  it('routes primary library and attachment targets independently through official SDK and real MCP reads, delivering without a review gate', async () => {
    const e = await setup(true),
      driver = readDriver('root', true),
      runId = await e.start(5);
    await runUserTask(e.client, e.directory, e.taskId, runId, {
      credential: async () => 'OFFLINE',
      fetch: driver.fetch,
    });
    const final = await e.state();
    expect(driver.fetch).toHaveBeenCalledTimes(5);
    expect(
      final.state.candidate,
      JSON.stringify({ run: final.run, budget: final.view.budget }),
    ).toBeNull();
    expect(final.view.task).toMatchObject({ status: 'READY', stopReason: null });
    expect(final.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(final.reviews).toEqual([]);
    expect(final.messages.at(-1)).toMatchObject({ role: 'assistant', kind: 'answer' });
    expect(final.knowledgeGrant).toMatchObject({
      state: 'ACTIVE',
      collectionId: e.primary!.summary.id,
    });
    expect(final.toolRequests.filter((r) => r.state === 'SUCCEEDED')).toHaveLength(4);
    expect(final.toolBudget.callsAllocated).toBe(4);
    expect(final.toolBudget.scannedBytesReserved).toBe(0);
    expect(final.view.budget).toMatchObject({ spent: 50, reserved: 0, unknown: 0, available: 950 });
    expect(new Set(final.toolRequests.map((r) => r.knowledge?.collectionId))).toEqual(
      new Set([e.primary!.summary.id, e.attachment.summary.id]),
    );
  });
  it('denies a missing selector with multiple current targets while retaining the known successful model bill', async () => {
    const e = await setup(true),
      runId = await e.start(1),
      fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        const p = packet(init);
        target(p, 'LIBRARY');
        target(p, 'ATTACHMENT');
        return response(
          proposal('tool', {
            tool: {
              name: 'knowledge.search',
              arguments: { query: 'attachment-token', cursor: 0, limit: 8 },
            },
          }),
        );
      });
    await runUserTask(e.client, e.directory, e.taskId, runId, {
      credential: async () => 'OFFLINE',
      fetch,
    });
    const final = await e.state();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(final.toolRequests).toHaveLength(1);
    expect(final.toolRequests[0]).toMatchObject({
      state: 'FAILED',
      reason: 'TOOL_POLICY_DENIED',
      attempt: 0,
    });
    expect(final.toolBudget.callsAllocated).toBe(0);
    expect(final.toolBudget.scannedBytesUsed).toBe(0);
    expect(final.view.budget).toMatchObject({ spent: 10, reserved: 0, unknown: 0, available: 990 });
    expect(final.view.operations[0]).toMatchObject({ status: 'SUCCEEDED', actualCost: 10 });
  });
  it('reads a selected attachment without a primary grant and never widens its sibling document scope', async () => {
    const e = await setup(),
      driver = readDriver('root', false),
      runId = await e.start(3);
    await runUserTask(e.client, e.directory, e.taskId, runId, {
      credential: async () => 'OFFLINE',
      fetch: driver.fetch,
    });
    const final = await e.state();
    expect(driver.fetch).toHaveBeenCalledTimes(3);
    expect(final.knowledgeGrant).toBeNull();
    expect(final.state.candidate).toBeNull();
    expect(final.view.task.status).toBe('READY');
    expect(final.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(final.messages.at(-1)).toMatchObject({ role: 'assistant', kind: 'answer' });
    expect(final.view.budget.spent).toBe(30);
    for (const request of final.toolRequests) {
      expect(request.knowledge).not.toHaveProperty('documentIds');
      expect(request.knowledge).toMatchObject({
        documentScopeHash: digest([e.attachment.documents[0]!.id]),
        documentCount: 1,
      });
      const receipt = JSON.parse(e.artifacts.read(request.receiptArtifactHash!).toString('utf8'));
      expect(receipt.knowledge.documentIds).toEqual([e.attachment.documents[0]!.id]);
    }
  });
  it('rejects a guessed hidden sibling before release and retains no disclosed hidden bytes', async () => {
    const e = await setup(),
      runId = await e.start(1),
      fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        const p = packet(init);
        return response(
          proposal('tool', {
            tool: {
              name: 'knowledge.read',
              arguments: {
                documentId: e.attachment.documents[1]!.id,
                offsetBytes: 0,
                maxBytes: 4096,
              },
            },
            knowledgeTarget: target(p, 'ATTACHMENT'),
          }),
        );
      });
    await runUserTask(e.client, e.directory, e.taskId, runId, {
      credential: async () => 'OFFLINE',
      fetch,
    });
    const final = await e.state();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(final.toolRequests[0]).toMatchObject({
      state: 'FAILED',
      attempt: 0,
      resultArtifactHash: null,
    });
    expect(final.toolBudget.callsAllocated).toBe(0);
    expect(final.view.budget.spent).toBe(10);
    expect(final.state.candidate).toBeNull();
  });
  it('lets a manually authorized reasoning work unit read the same frozen attachment via MCP without replacing the root candidate or asserting proof', async () => {
    const e = await setup(),
      before = await e.state(),
      workUnitId = randomUUID();
    const unit = await e.mutate<UserReasoningView>('control.userReasoningStart', {
      taskId: e.taskId,
      workUnitId,
      expectedRevision: before.view.task.revision,
      expectedRunId: before.state.runId,
      expectedOwnerEpoch: before.view.task.ownerEpoch,
      question: 'Read attachment-token and state only the scoped observation.',
      target: { kind: 'ROOT' },
      maxCalls: 3,
      budgetMicroUsd: 80,
      runPolicy: { maxSteps: 3 },
    });
    const driver = readDriver('reasoning', false);
    await runUserTask(e.client, e.directory, e.taskId, unit.unit.sourceRunId, {
      credential: async () => 'OFFLINE',
      fetch: driver.fetch,
    });
    let result = await e.client.request<UserReasoningView>('control.userReasoningGet', {
      taskId: e.taskId,
      workUnitId,
    });
    expect(driver.fetch).toHaveBeenCalledTimes(3);
    expect(result.unit.state).toBe('WAITING');
    expect(result.unit.waitReason).toBe('CHECK');
    expect(result.unit.checks).toEqual([]);
    expect(result.unit.candidate).not.toBeNull();
    expect((await e.state()).state.candidate).toEqual(before.state.candidate);
    expect((await e.state()).state.frontier).toEqual(before.state.frontier);
    expect((await e.state()).view.budget).toMatchObject({ spent: 30, reserved: 0, unknown: 0 });
    result = await e.mutate<UserReasoningView>('control.userReasoningCheck', {
      taskId: e.taskId,
      workUnitId,
      expectedRevision: result.unit.revision,
      expectedEpoch: result.unit.epoch,
      candidateTurnId: result.unit.candidate!.turnId,
      candidateArtifactHash: result.unit.candidate!.artifactHash,
      status: 'INCONCLUSIVE',
      reason: 'Offline fixture records a scoped read only, without scientific or semantic proof.',
    });
    expect(result.unit.state).toBe('RETURNED');
    expect(result.unit.checks[0]!.status).toBe('INCONCLUSIVE');
    expect((await e.state()).run!.state).toBe('STOPPED');
    expect((await e.state()).view.task.status).not.toBe('ACCEPTED');
    expect(driver.fetch).toHaveBeenCalledTimes(3);
  });
});
