import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelClient } from '../dist/packages/kernel/src/index.js';
import { runUserTask } from '../dist/packages/kernel/src/user-runner.js';
import type { UserNextTurnResult } from '../packages/contracts/src/user-task.js';
import type { UserReasoningView } from '../packages/contracts/src/reasoning-assist.js';
import { runClusterScope } from '../dist/packages/kernel/src/cluster-runner.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { ProjectToolResultSchema } from '../packages/contracts/src/project.js';
import { ResearchToolResultSchema } from '../packages/contracts/src/research-tool.js';
import {
  RESEARCH_UNKNOWN_COVERAGE,
  type ResearchDraft,
  type ResearchDossierRef,
  type UserResearchView,
} from '../packages/contracts/src/research.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import type { UserClusterView } from '../packages/contracts/src/cluster.js';
import { Store } from '../packages/storage/src/index.js';

const fixtures: Array<{ dir: string; client: KernelClient }> = [];
afterEach(async () => {
  for (const { dir, client } of fixtures.splice(0)) {
    await client.close();
    if (
      dirname(resolve(dir)) !== resolve(tmpdir()) ||
      !basename(dir).startsWith('horae-research-tools-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function identity(input: unknown) {
  return {
    id: randomUUID(),
    hash: createHash('sha256').update(canonicalJson(input)).digest('hex'),
  };
}
async function mutation<T>(client: KernelClient, suffix: string, input: unknown): Promise<T> {
  return (
    await client.request<{ result: T }>(`control.user${suffix}`, {
      ...identity({ suffix, input }),
      input,
    })
  ).result;
}
function model() {
  const zero = { numerator: 0, denominator: 1 };
  return {
    connectionId: 'model',
    connectionRevision: 1,
    maxOutputTokens: 1000,
    priceProfile: {
      id: 'price',
      revision: 1,
      provider: 'openai',
      model: 'offline',
      usageProfile: 'openai-responses-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'text-single-standard-no-tools-v1',
      rates: {
        input: zero,
        cachedInput: zero,
        output: zero,
        cacheWriteShort: zero,
        cacheWriteLong: zero,
      },
      fixedRequestMicroUsd: 10,
      inputTokenCeiling: 100000,
      outputTokenCeiling: 1000,
      provenance: {
        kind: 'user-configured',
        reference:
          'Real actor and official SDK with offline injected HTTP; no paid API or host experiment',
      },
    },
  };
}
function reply(proposal: unknown) {
  return new Response(
    [
      { type: 'response.output_text.delta', delta: canonicalJson(proposal) },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          model: 'offline',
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
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
function proposal(kind: 'tool' | 'candidate', message: string, extra: object) {
  return {
    version: 1,
    kind,
    message,
    frontier: { summary: message, nextSteps: [], unresolved: [] },
    ...extra,
  };
}
function packet(init?: RequestInit): Record<string, unknown> {
  const body = JSON.parse(String(init!.body)) as { input: string };
  return JSON.parse(
    body.input.split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET\n')[0]!,
  ) as Record<string, unknown>;
}
async function setup(budgetMicroUsd = 1000, grouped = false) {
  const dir = mkdtempSync(join(tmpdir(), 'horae-research-tools-')),
    client = await KernelClient.open(dir);
  fixtures.push({ dir, client });
  await client.request('connection.save', {
    expectedRevision: null,
    record: {
      id: 'model',
      label: 'Offline',
      provider: 'openai',
      model: 'offline',
      revision: 1,
      credentialRef: randomUUID(),
      verification: 'UNTESTED',
      deleted: false,
    },
  });
  // Trusted immutable project capture fixture. All subsequent source reads and
  // receipts use the real actor/project executor; no tool receipt is invented.
  const text = canonicalJson(
    grouped
      ? {
          version: 1,
          kind: 'grouped-accuracy',
          rows: [
            { id: 'minus-2', n: 100, baselineCorrect: 60, candidateCorrect: 70 },
            { id: 'plus-6', n: 900, baselineCorrect: 846, candidateCorrect: 810 },
          ],
        }
      : {
          version: 1,
          kind: 'paired-observations',
          rows: [
            { id: 'a', baseline: 3, candidate: 2 },
            { id: 'b', baseline: 5, candidate: 2 },
          ],
        },
  );
  const data = await client.putArtifact(text),
    createdAt = new Date().toISOString();
  const manifest = await client.putArtifact(
    canonicalJson({
      version: 1,
      kind: 'project-snapshot',
      policyVersion: 'project-readonly-v1',
      createdAt,
      consistency: 'per-file-capture',
      entries: [{ path: 'observations.json', artifactHash: data.hash, size: data.size }],
      totalBytes: data.size,
      excludedCount: 0,
      partial: false,
      exclusions: [],
    }),
  );
  const summary = {
    id: 'snapshot',
    label: 'Frozen user sample',
    manifestHash: manifest.hash,
    createdAt,
    fileCount: 1,
    totalBytes: data.size,
    excludedCount: 0,
    partial: false,
    policyVersion: 'project-readonly-v1',
  };
  const register = { summary, sourceRoot: dir };
  await client.request('control.projectRegister', { ...identity(register), input: register });
  const taskId = randomUUID(),
    input = {
      ...model(),
      mode: 'research',
      goal: 'Report the paired frozen sample honestly and acknowledge unverified scientific scope.',
      projectSnapshotId: summary.id,
      budgetMicroUsd,
    };
  await client.request('control.userCreate', { ...identity(input), taskId, input });
  const get = () => client.request<UserTaskView>('control.userTask', { taskId });
  const research = () => client.request<UserResearchView>('control.userResearchGet', { taskId });
  await mutation(client, 'ResearchEnable', {
    taskId,
    expectedRevision: (await get()).view.task.revision,
    reason: 'User explicitly opts into provenance review.',
  });
  return { dir, client, taskId, get, research, data, manifest, grouped };
}
type Env = Awaited<ReturnType<typeof setup>>;
async function start(e: Env, maxSteps = 16) {
  await mutation(e.client, 'Start', {
    taskId: e.taskId,
    expectedRevision: (await e.get()).view.task.revision,
    maxSteps,
  });
  return (await e.get()).run!.id;
}
function dossierRef(view: UserResearchView): ResearchDossierRef {
  return {
    id: view.dossier!.id,
    revision: view.dossier!.revision,
    artifactHash: view.dossier!.artifactHash,
  };
}
function draft(e: Env, badSource: boolean, p: Record<string, unknown>): ResearchDraft {
  // Construct model arguments exclusively from the actual serialized HTTP
  // context. A control-plane/store lookup would hide missing model-visible IDs.
  const observations = p.projectToolObservations as Array<{
    requestId: string;
    name: string;
    receiptArtifactHash?: string;
    resultArtifactHash: string;
    snapshotId: string;
    manifestHash: string;
    content: string;
  }>;
  const read = observations.find((observation) => observation.name === 'project.read')!;
  expect(read).toBeDefined();
  expect(read.receiptArtifactHash).toMatch(/^[a-f0-9]{64}$/);
  const result = ProjectToolResultSchema.parse(JSON.parse(read.content));
  if (result.payload.kind !== 'read') throw new Error('ACTUAL_READ_OBSERVATION_REQUIRED');
  const payload = result.payload;
  const evidence = result.sourceRefs.find((item) => item.path === payload.path)!;
  expect(evidence).toBeDefined();
  expect(read.snapshotId).toBe(result.snapshotId);
  expect(read.manifestHash).toBe(result.manifestHash);
  expect(result.snapshotId).toBe('snapshot');
  expect(result.manifestHash).toBe(e.manifest.hash);
  expect(evidence.artifactHash).toBe(e.data.hash);
  return {
    title: 'Scoped negative sample report',
    claims: [
      {
        id: 'sample',
        revision: 1,
        text: 'Mean paired difference is minus two on the frozen sample.',
        type: 'DATA_OBSERVATION',
        scope: 'Two user-provided observations only.',
        assumptions: ['No data authenticity assertion.'],
        dependsOn: [],
        required: true,
      },
    ],
    sources: [
      {
        id: 'data',
        kind: 'PROJECT',
        toolRequestId: read.requestId,
        toolReceiptArtifactHash: badSource ? 'f'.repeat(64) : read.receiptArtifactHash!,
        toolResultArtifactHash: read.resultArtifactHash!,
        artifactHash: evidence.artifactHash,
        offsetBytes: result.payload.offsetBytes,
        bytesLength: result.payload.bytesRead,
        project: {
          snapshotId: result.snapshotId,
          manifestHash: result.manifestHash,
          path: result.payload.path,
        },
      },
    ],
    analyses: [
      {
        id: 'metrics',
        kind: 'paired-metrics-v1',
        dataSourceId: 'data',
        protocol: { metric: 'MEAN_PAIRED_DIFFERENCE', missing: 'REJECT' },
        reported: { n: 2, baselineMean: 4, candidateMean: 2, meanDifference: -2 },
      },
    ],
    links: [
      {
        id: 'sample-data',
        claimId: 'sample',
        evidence: { kind: 'ANALYSIS', analysisId: 'metrics' },
        relation: 'SUPPORTS',
        rationale: 'Frozen sample computation only.',
      },
    ],
    unresolved: [],
  };
}
async function pipeline(e: Env, badSource = false) {
  let count = 0;
  const packets: Array<Record<string, unknown>> = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    count++;
    const p = packet(init);
    packets.push(p);
    expect(p.rootAuthority).toMatchObject({ goal: expect.stringContaining('frozen sample') });
    expect(p.researchAccess).toMatchObject({ taskId: e.taskId, policyRevision: 1 });
    const tool = (name: string, args: unknown) =>
      reply(proposal('tool', `Step ${count}: ${name}`, { tool: { name, arguments: args } }));
    if (count === 1)
      return tool('project.read', { path: 'observations.json', offsetBytes: 0, maxBytes: 16384 });
    if (count === 2) {
      const proposal = draft(e, badSource, p);
      if (e.grouped) {
        proposal.title = 'Two aggregation protocols';
        proposal.claims[0]!.text = 'Candidate scores higher under equal weighting.';
        proposal.claims[0]!.comparison = {
          baseline: { split: 'dev' },
          candidate: { split: 'dev' },
          direction: 'HIGHER',
        };
        proposal.claims[0]!.qualifiedConclusion =
          'Higher only when weighting the two groups equally.';
        proposal.analyses[0] = {
          id: 'metrics',
          kind: 'grouped-accuracy-v1',
          dataSourceId: 'data',
          protocol: { metric: 'EQUAL_GROUP_ACCURACY', missing: 'REJECT' },
          reported: { n: 2, baselineMean: 77, candidateMean: 80, meanDifference: 3 },
        };
      }
      return tool('research.propose', {
        expectedPolicyRevision: 1,
        dossierId: 'dossier',
        expectedDossierRevision: 0,
        draft: proposal,
      });
    }
    if (count === 3)
      return tool('research.patch', {
        expectedPolicyRevision: 1,
        dossierId: 'dossier',
        expectedDossierRevision: 1,
        patch: { title: 'Revised bounded sample report' },
      });
    if (count === 4) return tool('research.read', { section: 'claims', offset: 0, limit: 8 });
    if (count === 5)
      return tool('research.check', {
        expectedPolicyRevision: 1,
        dossier: dossierRef(await e.research()),
      });
    if (count === 6 && e.grouped)
      return tool('research.read', { section: 'assessments', offset: 0, limit: 8 });
    if (count === (e.grouped ? 7 : 6))
      return reply(
        proposal(
          'candidate',
          'Deliver a scoped sample analysis with explicit scientific limitations.',
          { researchDossierRef: dossierRef(await e.research()) },
        ),
      );
    throw new Error('UNEXPECTED_EXTRA_SDK_CALL');
  });
  const runId = await start(e);
  await runUserTask(e.client, e.dir, e.taskId, runId, {
    credential: () => 'OFFLINE-FAKE',
    fetch,
    requestTimeoutMs: 2000,
  });
  return { fetch, packets, runId };
}
function ack(view: UserResearchView) {
  return {
    policyRevision: 1,
    dossier: dossierRef(view),
    checkId: view.check!.id,
    acknowledgedUnknownCoverage: [...RESEARCH_UNKNOWN_COVERAGE],
    acknowledgedUnresolvedIds: [],
    acknowledgedHypothesisIds: [],
  };
}

describe('research through actor-issued tools and real offline SDK calls', () => {
  it('returns both accuracy protocols and the scope of a comparison through actual research tools', async () => {
    const e = await setup(1000, true);
    const { fetch, packets } = await pipeline(e);
    expect(fetch).toHaveBeenCalledTimes(7);
    const view = await e.research();
    expect(view.check?.deliveryEligible).toBe(true);
    expect(
      view.check?.items.find((i) => i.targetKind === 'ANALYSIS')?.recomputed?.grouped,
    ).toMatchObject({
      directionChanges: true,
      samples: 1000,
      pooled: { meanDifference: expect.closeTo(-2.6, 10) },
    });
    const last = packets.at(-1)!.projectToolObservations as Array<{
      name: string;
      content: string;
    }>;
    const payloads = last
      .filter((o) => o.name.startsWith('research.'))
      .map((o) => ResearchToolResultSchema.parse(JSON.parse(o.content)).payload);
    expect(payloads.find((p) => p.kind === 'check')).toMatchObject({
      claimReview: { checked: true, limited: 1, pendingIds: ['sample'] },
    });
    expect(
      payloads.find((p) => p.kind === 'page' && p.page.section === 'assessments'),
    ).toMatchObject({
      page: {
        items: [
          {
            claimId: 'sample',
            status: 'LIMITED',
            semanticEntailment: 'NOT_CHECKED',
            dossierSubmittedBy: 'ROOT_MODEL',
            program: { direction: 'MATCH', aggregationReversal: true },
            qualifiedConclusion: 'Higher only when weighting the two groups equally.',
          },
        ],
      },
    });
  });
  it('reads real source receipts, incrementally proposes/checks, and delivers the result without a human review gate', async () => {
    const e = await setup(),
      { fetch, packets, runId } = await pipeline(e),
      current = await e.get(),
      research = await e.research();
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(current.run).toMatchObject({
      id: runId,
      state: 'STOPPED',
      reason: 'DELIVERED',
      stepsAllocated: 6,
    });
    expect(current.view.budget).toMatchObject({ spent: 60, reserved: 0, unknown: 0 });
    expect(current.toolBudget).toMatchObject({
      callsAllocated: 5,
      resultBytesReserved: 0,
      scannedBytesReserved: 0,
    });
    expect(current.toolBudget.scannedBytesUsed).toBeGreaterThan(e.data.size);
    expect(research.check!.deliveryEligible, canonicalJson(research.check!.items)).toBe(true);
    expect(research).toMatchObject({
      dossier: { revision: 2, provenance: { kind: 'ROOT_MODEL' } },
      check: { deliveryEligible: true },
      deliveryCandidate: null,
      allowedActions: { propose: true, check: true, acknowledge: false },
    });
    expect(
      research.check!.items.find((item) => item.kind === 'NUMERIC_RECOMPUTATION'),
    ).toMatchObject({
      status: 'PASS',
      recomputed: { meanDifference: -2 },
      coverage: 'COMPUTATION_CONSISTENCY',
    });
    expect(research.check!.unknownCoverage).toEqual(RESEARCH_UNKNOWN_COVERAGE);
    expect(research.check!.usage.scannedBytes).toBeGreaterThan(0);
    const tools = current.toolRequests.filter((request) =>
      request.call.name.startsWith('research.'),
    );
    expect(tools).toHaveLength(4);
    for (const request of tools) {
      expect(request).toMatchObject({
        state: 'SUCCEEDED',
        resultStatus: 'OK',
        research: { policyRevision: 1 },
      });
      const artifact = await e.client.request<{ content: string }>(
        'artifact.read',
        request.resultArtifactHash,
      );
      expect(ResearchToolResultSchema.parse(JSON.parse(artifact.content)).taskId).toBe(e.taskId);
    }
    expect(packets.at(-1)!.projectToolObservations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'research.check',
          research: expect.objectContaining({ policyRevision: 1 }),
          currentVersion: true,
        }),
      ]),
    );
    const candidate = current.candidatePortfolio!.candidates.find(
      (item) => item.candidate.turnId === current.turns.at(-1)!.id,
    )!.candidate;
    // Delivery ends the turn in READY: no state candidate, no review receipt and
    // no review action is offered for a chat result any more.
    expect(current.view.task).toMatchObject({ status: 'READY', stopReason: null });
    expect(current.state.candidate).toBeNull();
    expect(current.state.frontier).not.toBeNull();
    expect(current.messages.at(-1)).toMatchObject({ role: 'assistant', kind: 'answer' });
    expect(current.reviews).toEqual([]);
    expect(current.allowedActions.review).toBe(false);
    // The candidate-version index is still written for evaluation, workspaces and
    // cluster integration even though it no longer gates the conversation.
    expect(candidate).toMatchObject({
      taskId: e.taskId,
      turnId: current.turns.at(-1)!.id,
      dossierRef: dossierRef(research),
    });
    expect(candidate.artifactHash).toMatch(/^[a-f0-9]{64}$/);
    await expect(
      mutation(e.client, 'Review', {
        taskId: e.taskId,
        expectedRevision: current.view.task.revision,
        turnId: candidate.turnId,
        artifactHash: candidate.artifactHash,
        decision: 'APPROVE',
        researchAcknowledgment: ack(research),
      }),
    ).rejects.toThrow('UNKNOWN_REQUEST');
    expect((await e.get()).view.task.status).toBe('READY');
    expect((await e.get()).reviews).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(6);
  });
  it('records failed source checks without accepting an announced fake receipt or waiving failure', async () => {
    const e = await setup(),
      { fetch } = await pipeline(e, true),
      current = await e.get(),
      research = await e.research();
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(research.check!.deliveryEligible).toBe(false);
    expect(research.check!.items.find((item) => item.targetKind === 'SOURCE')!.status).not.toBe(
      'PASS',
    );
    // A failing check still records its own truthful state, but the delivered chat
    // result is not an acceptance and no acknowledgment can waive the failure.
    expect(research).toMatchObject({
      deliveryCandidate: null,
      allowedActions: { acknowledge: false },
    });
    const candidate = current.candidatePortfolio!.candidates.find(
      (item) => item.candidate.turnId === current.turns.at(-1)!.id,
    )!.candidate;
    await expect(
      mutation(e.client, 'Review', {
        taskId: e.taskId,
        expectedRevision: current.view.task.revision,
        turnId: candidate.turnId,
        artifactHash: candidate.artifactHash,
        decision: 'APPROVE',
        researchAcknowledgment: ack(research),
      }),
    ).rejects.toThrow('UNKNOWN_REQUEST');
    const final = await e.get();
    expect(final.view.task.status).toBe('READY');
    expect(final.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(final.state.candidate).toBeNull();
    expect(final.reviews).toEqual([]);
    expect(final.view.budget).toMatchObject({ spent: 60, reserved: 0, unknown: 0 });
  });
  it('keeps USER dossier revisions version-bound while the delivered candidate stays immutable and failed checks cannot be accepted', async () => {
    const e = await setup(),
      { fetch, runId } = await pipeline(e);
    const initial = await e.get(),
      model = await e.research(),
      candidate = initial.candidatePortfolio!.candidates.find(
        (item) => item.candidate.turnId === initial.turns.at(-1)!.id,
      )!.candidate;
    expect(model.dossier).toMatchObject({ revision: 2, provenance: { kind: 'ROOT_MODEL' } });
    // The delivered proposal keeps its full Engine identity in the immutable
    // version index; chat state itself retains no candidate for review.
    expect(initial.state.candidate).toBeNull();
    expect(candidate).toMatchObject({
      taskId: e.taskId,
      turnId: initial.turns.at(-1)!.id,
      inputVersion: initial.view.task.inputVersion,
      contractVersion: initial.view.task.contractVersion,
    });
    const original = await e.client.request<{ content: string }>(
      'artifact.read',
      candidate.artifactHash,
    );
    const wrong = structuredClone(model.draft!);
    wrong.analyses[0]!.reported.meanDifference = 2;
    let proposed = await mutation<UserResearchView>(e.client, 'ResearchPropose', {
      taskId: e.taskId,
      expectedRevision: initial.view.task.revision,
      expectedPolicyRevision: 1,
      dossierId: model.dossier!.id,
      expectedDossierRevision: 2,
      draft: wrong,
    });
    expect(proposed.dossier).toMatchObject({
      revision: 3,
      provenance: { kind: 'USER' },
      inputVersion: initial.view.task.inputVersion,
      contractVersion: initial.view.task.contractVersion,
      candidateAssociation: null,
    });
    proposed = await mutation<UserResearchView>(e.client, 'ResearchCheck', {
      taskId: e.taskId,
      expectedRevision: (await e.get()).view.task.revision,
      expectedPolicyRevision: 1,
      dossier: dossierRef(proposed),
    });
    expect(proposed).toMatchObject({
      check: { deliveryEligible: false },
      deliveryCandidate: null,
      allowedActions: { acknowledge: false },
    });
    expect(
      proposed.check!.items.find((item) => item.kind === 'NUMERIC_RECOMPUTATION')?.status,
    ).toBe('FAIL');
    await expect(
      mutation(e.client, 'Review', {
        taskId: e.taskId,
        expectedRevision: (await e.get()).view.task.revision,
        turnId: candidate.turnId,
        artifactHash: candidate.artifactHash,
        decision: 'APPROVE',
        researchAcknowledgment: ack(proposed),
      }),
    ).rejects.toThrow('UNKNOWN_REQUEST');
    expect((await e.get()).reviews).toHaveLength(0);
    expect((await e.get()).state.candidate).toBeNull();
    const corrected = structuredClone(proposed.draft!);
    corrected.analyses[0]!.reported.meanDifference = -2;
    let final = await mutation<UserResearchView>(e.client, 'ResearchPropose', {
      taskId: e.taskId,
      expectedRevision: (await e.get()).view.task.revision,
      expectedPolicyRevision: 1,
      dossierId: proposed.dossier!.id,
      expectedDossierRevision: 3,
      draft: corrected,
    });
    expect(final.dossier?.revision).toBe(4);
    final = await mutation<UserResearchView>(e.client, 'ResearchCheck', {
      taskId: e.taskId,
      expectedRevision: (await e.get()).view.task.revision,
      expectedPolicyRevision: 1,
      dossier: dossierRef(final),
    });
    expect(final.check!.deliveryEligible).toBe(true);
    expect(final).toMatchObject({
      deliveryCandidate: null,
      allowedActions: { acknowledge: false },
    });
    const complete = await e.get();
    expect(complete.reviews).toEqual([]);
    expect(complete.state.candidate).toBeNull();
    expect(complete.view.task).toMatchObject({ status: 'READY', stopReason: null });
    expect(complete.run).toMatchObject({ id: runId, state: 'STOPPED', reason: 'DELIVERED' });
    expect(complete.view.budget).toMatchObject({ spent: 60, reserved: 0, unknown: 0 });
    // USER dossier revisions never rewrite the delivered Engine artifact.
    expect(await e.client.request('artifact.read', candidate.artifactHash)).toEqual(original);
    expect(fetch).toHaveBeenCalledTimes(6);
  });
  it('cannot create extra model calls or a research candidate when the one-call root budget is spent', async () => {
    const e = await setup(10),
      runId = await start(e, 1),
      fetch = vi.fn<typeof globalThis.fetch>(async () =>
        reply(
          proposal('tool', 'Read the actual sample before making any claim.', {
            tool: {
              name: 'project.read',
              arguments: { path: 'observations.json', offsetBytes: 0, maxBytes: 16384 },
            },
          }),
        ),
      );
    await runUserTask(e.client, e.dir, e.taskId, runId, {
      credential: () => 'OFFLINE-FAKE',
      fetch,
      requestTimeoutMs: 2000,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const current = await e.get();
    expect(current.view.budget).toMatchObject({ spent: 10, reserved: 0, unknown: 0 });
    expect(current.toolRequests[0]).toMatchObject({
      state: 'SUCCEEDED',
      call: { name: 'project.read' },
    });
    expect(current.state.candidate).toBeNull();
    expect((await e.research()).dossier).toBeNull();
  });
  it('can issue a local reasoning frame after real research tools without leaking root research scope or reserving orphan budget', async () => {
    const e = await setup(),
      { fetch } = await pipeline(e),
      root = await e.get(),
      dossier = await e.research();
    expect(root.toolRequests.filter((request) => request.research)).toHaveLength(4);
    const workUnitId = randomUUID();
    await mutation<UserReasoningView>(e.client, 'ReasoningStart', {
      taskId: e.taskId,
      workUnitId,
      expectedRevision: root.view.task.revision,
      expectedRunId: root.run!.id,
      expectedOwnerEpoch: root.view.task.ownerEpoch,
      question: 'Review one bounded assumption while preserving the root research report.',
      target: { kind: 'ROOT' },
      maxCalls: 1,
      runPolicy: { maxSteps: 2 },
    });
    const authorized = await e.get();
    const issued = await e.client.request<UserNextTurnResult>('user.nextTurn', {
      id: randomUUID(),
      taskId: e.taskId,
      ownerEpoch: authorized.view.task.ownerEpoch,
      runId: authorized.run!.id,
    });
    expect(issued.turn?.reasoning?.workUnitId).toBe(workUnitId);
    expect(issued.execution).not.toBeNull();
    const prompt = issued.execution!.request.prompt;
    const p = JSON.parse(
      prompt.split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET\n')[0]!,
    ) as {
      reasoning: { workUnitId: string };
      researchAccess?: unknown;
      availableToolCallSchema: unknown;
      projectSnapshotAccess: { allowedTools: string[] };
      projectToolObservations: Array<{ name: string }>;
    };
    expect(p.reasoning.workUnitId).toBe(workUnitId);
    expect(p).not.toHaveProperty('researchAccess');
    expect(JSON.stringify(p.availableToolCallSchema)).not.toContain('research.');
    expect(
      p.projectToolObservations.some((observation) => observation.name.startsWith('research.')),
    ).toBe(false);
    expect(p.projectSnapshotAccess.allowedTools).toContain('project.read');
    expect((await e.get()).view.budget).toMatchObject({ spent: 60, reserved: 10, unknown: 0 });
    const unit = await e.client.request<UserReasoningView>('control.userReasoningGet', {
      taskId: e.taskId,
      workUnitId,
    });
    await mutation(e.client, 'ReasoningControl', {
      taskId: e.taskId,
      workUnitId,
      expectedRevision: unit.unit.revision,
      expectedEpoch: unit.unit.epoch,
      action: 'CANCEL',
    });
    const complete = await e.get();
    expect(complete.view.budget).toMatchObject({ spent: 60, reserved: 0, unknown: 0 });
    expect(complete.state.candidate).toEqual(root.state.candidate);
    expect(dossierRef(await e.research())).toEqual(dossierRef(dossier));
    expect(fetch).toHaveBeenCalledTimes(6);
  });
  it('rejects a real scoped-worker research patch despite an enabled root policy', async () => {
    const e = await setup(),
      before = await e.get();
    await mutation(e.client, 'ClusterConfigure', {
      taskId: e.taskId,
      expectedRevision: before.view.task.revision,
      strategy: 'DELEGATED',
      roles: [
        {
          id: 'worker',
          label: 'Read-only research helper',
          model: model(),
          allowedTools: ['project.read'],
          writePaths: [],
          canSpawn: false,
        },
      ],
      maxActive: 2,
      maxScopes: 4,
      maxDepth: 1,
      maxTurnsPerScope: 2,
      reason: 'Explicit bounded offline delegation',
    });
    await start(e);
    let cluster = await e.client.request<UserClusterView>('control.userCluster', {
      taskId: e.taskId,
    });
    const action = {
      id: randomUUID(),
      taskId: e.taskId,
      planId: cluster.plan!.id,
      ownerEpoch: (await e.get()).view.task.ownerEpoch,
      scopeId: 'root',
      scopeEpoch: cluster.plan!.revision,
      action: {
        kind: 'spawn',
        scopeId: 'worker-1',
        roleId: 'worker',
        packet: {
          goal: 'Read a local sample; do not modify root research records.',
          criterionIds: before.root.acceptanceCriteria.map((criterion) => criterion.id),
          acceptance: ['Return a scoped observation.'],
          facts: [],
          obligations: [],
          artifactHashes: [],
        },
        dependencies: [],
        maxTurns: 1,
        budgetMicroUsd: 10,
      },
    };
    await mutation(e.client, 'ClusterAction', action);
    cluster = await e.client.request<UserClusterView>('control.userCluster', { taskId: e.taskId });
    const worker = cluster.scopes.find((scope) => scope.id === 'worker-1')!,
      fetch = vi.fn<typeof globalThis.fetch>(async () =>
        reply(
          proposal('tool', 'Attempting forbidden root write.', {
            tool: {
              name: 'research.patch',
              arguments: {
                expectedPolicyRevision: 1,
                dossierId: 'dossier',
                expectedDossierRevision: 0,
                patch: { title: 'Forbidden worker dossier' },
              },
            },
          }),
        ),
      );
    await runClusterScope(e.client, e.dir, e.taskId, cluster.plan!.id, worker.id, worker.epoch, {
      credential: () => 'OFFLINE-FAKE',
      fetch,
      requestTimeoutMs: 2000,
    });
    const final = await e.client.request<UserClusterView>('control.userCluster', {
      taskId: e.taskId,
    });
    expect(final.scopes.find((scope) => scope.id === worker.id)?.reason).toMatch(/TOOL_DENIED/);
    expect((await e.research()).dossier).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await e.get()).view.budget).toMatchObject({ spent: 10, reserved: 0, unknown: 0 });
  });
  it('rejects a corrupted queued call against its real immutable SDK proposal before research admission', async () => {
    const e = await setup(),
      runId = await start(e),
      fetch = vi.fn<typeof globalThis.fetch>(async () =>
        reply(
          proposal('tool', 'Initialize a bounded research draft.', {
            tool: {
              name: 'research.patch',
              arguments: {
                expectedPolicyRevision: 1,
                dossierId: 'dossier',
                expectedDossierRevision: 0,
                patch: { title: 'Actual issued title' },
              },
            },
          }),
        ),
      );
    let injected = false;
    await expect(
      runUserTask(e.client, e.dir, e.taskId, runId, {
        credential: () => 'OFFLINE-FAKE',
        fetch,
        requestTimeoutMs: 2000,
        barrier: async (phase) => {
          if (phase !== 'after-result' || injected) return;
          injected = true;
          const request = (await e.get()).toolRequests.find(
            (item) => item.call.name === 'research.patch',
          )!;
          expect(request.state).toBe('QUEUED');
          const fault = new Store(e.dir);
          try {
            // Explicit storage-fault injection, not an application API or a
            // fabricated executor receipt. The immutable source stays unchanged.
            fault.putRecord('user-tool-request', request.id, {
              ...request,
              call: {
                name: 'research.patch',
                arguments: {
                  expectedPolicyRevision: 1,
                  dossierId: 'dossier',
                  expectedDossierRevision: 0,
                  patch: { title: 'Corrupted queued title' },
                },
              },
            });
          } finally {
            fault.close();
          }
        },
      }),
    ).rejects.toMatchObject({ code: 'RESEARCH_PROPOSAL_MISMATCH' });
    const current = await e.get();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(current.toolBudget).toMatchObject({
      callsAllocated: 0,
      resultBytesUsed: 0,
      resultBytesReserved: 0,
      scannedBytesUsed: 0,
      scannedBytesReserved: 0,
    });
    expect((await e.research()).dossier).toBeNull();
    expect(current.view.budget).toMatchObject({ spent: 10, reserved: 0, unknown: 0 });
  });
});
