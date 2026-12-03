import { seedHistoricalTask } from './helpers/desktop-resources.js';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelClient, type TaskView } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../dist/packages/control/src/service.js';
import type { SecretProtector } from '../packages/control/src/vault.js';
import type { ConnectionSummary } from '../packages/contracts/src/connections.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';

const roots: string[] = [],
  clients: KernelClient[] = [],
  services: DesktopService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.drain()));
  await Promise.all(clients.splice(0).map((client) => client.close()));
  for (const directory of roots.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-control-collaboration-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function protector(): SecretProtector {
  const key = randomBytes(32);
  return {
    async protectSecret(bytes) {
      const iv = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
    },
    async unprotectSecret(bytes) {
      const value = Buffer.from(bytes),
        cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]);
    },
  };
}
function pricing(model: string) {
  const rate = { numerator: 1, denominator: 1 };
  return {
    id: 'offline-price-' + model,
    revision: 1,
    provider: 'openai',
    model,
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
    inputTokenCeiling: 1000,
    outputTokenCeiling: 100,
    provenance: {
      kind: 'user-configured',
      reference: 'Offline fixture values, not live provider rates',
    },
  };
}
function candidate(
  model: string,
  proposal: unknown = {
    version: 1,
    kind: 'candidate',
    message: 'A proposed result requiring independent criticism.',
    frontier: {
      summary: 'Candidate prepared.',
      nextSteps: ['Review the candidate.'],
      unresolved: [],
    },
  },
) {
  return new Response(
    [
      { type: 'response.output_text.delta', delta: JSON.stringify(proposal) },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          model,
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
async function setup(
  options: { native?: boolean; reviewerCredential?: boolean; fetch?: typeof globalThis.fetch } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-control-collaboration-'));
  roots.push(directory);
  const client = await KernelClient.open(directory);
  clients.push(client);
  const protect = protector();
  const fetch = vi.fn<typeof globalThis.fetch>(
    options.fetch ??
      (async () => {
        throw new Error('UNEXPECTED_MODEL_REQUEST');
      }),
  );
  const service = new DesktopService(
    client,
    directory,
    () => {},
    options.native ? protect : undefined,
    options.native ?? false,
    { modelFetch: fetch, modelRequestTimeoutMs: 3000 },
  );
  services.push(service);
  const first = (await service.handle('desktop.saveConnection', {
    id: 'primary',
    label: 'Primary',
    provider: 'openai',
    model: 'model-a',
    ...(options.native ? { apiKey: 'OFFLINE-FAKE-A' } : {}),
  })) as ConnectionSummary;
  const second = (await service.handle('desktop.saveConnection', {
    id: 'reviewer',
    label: 'Reviewer',
    provider: 'openai',
    model: 'model-b',
    ...(options.native && options.reviewerCredential ? { apiKey: 'OFFLINE-FAKE-B' } : {}),
  })) as ConnectionSummary;
  const created = (await seedHistoricalTask(client, {
    connectionId: first.id,
    connectionRevision: first.revision,
    budgetMicroUsd: 10000,
    priceProfile: pricing(first.model),
    maxOutputTokens: 100,
    mode: 'general',
    goal: 'Keep the root problem and budget across solve, review, and revision.',
    hardConstraints: [
      { id: 'evidence', text: 'Criticism does not constitute an independent PASS.' },
    ],
  })) as TaskView;
  const input = {
    taskId: created.task.id,
    expectedRevision: created.task.revision,
    reviewer: {
      connectionId: second.id,
      connectionRevision: second.revision,
      priceProfile: pricing(second.model),
      maxOutputTokens: 100,
    },
    rounds: 1,
    reason: 'Explicitly authorize this reviewer for the same task.',
  };
  return { directory, client, service, created, first, second, input, fetch, protect };
}
async function state(s: Awaited<ReturnType<typeof setup>>): Promise<UserTaskView> {
  return (await s.service.handle('desktop.userTask', {
    taskId: s.created.task.id,
  })) as UserTaskView;
}
describe('controlled collaboration through the desktop protocol', () => {
  it('commits configuration once across a lost reply and restart without issuing a model request', async () => {
    const s = await setup();
    const request = s.client.request.bind(s.client);
    let lose = true;
    s.client.request = async function <T>(kind: string, payload?: unknown): Promise<T> {
      const value = await request<T>(kind, payload);
      if (kind === 'control.userCollaborationConfigure' && lose) {
        lose = false;
        throw new Error('SIMULATED_LOST_REPLY');
      }
      return value;
    };
    const configured = (await s.service.handle(
      'desktop.configureUserCollaboration',
      s.input,
      'configure-once',
    )) as TaskView;
    const current = await state(s);
    expect(lose).toBe(false);
    expect(configured.budget).toEqual(s.created.budget);
    expect(configured.operations).toEqual(s.created.operations);
    expect(current.collaboration?.primary.modelBinding.model).toBe('model-a');
    expect(current.collaboration?.reviewer.modelBinding.model).toBe('model-b');
    const hash = current.collaboration!.configArtifactHash;
    expect(
      ((await s.service.handle('desktop.artifact', hash)) as { content: string }).content,
    ).toContain(s.created.task.id);
    const orphan = await s.client.putArtifact('unregistered collaboration configuration');
    await expect(s.service.handle('desktop.artifact', orphan.hash)).rejects.toThrow(
      'ARTIFACT_NOT_REFERENCED',
    );
    expect(s.fetch).not.toHaveBeenCalled();
    await s.client.close();
    clients.splice(clients.indexOf(s.client), 1);
    services.splice(services.indexOf(s.service), 1);
    const client = await KernelClient.open(s.directory);
    clients.push(client);
    const service = new DesktopService(client, s.directory, () => {});
    services.push(service);
    expect(
      await service.handle('desktop.configureUserCollaboration', s.input, 'configure-once'),
    ).toEqual(configured);
    await expect(
      service.handle(
        'desktop.configureUserCollaboration',
        { ...s.input, rounds: 2 },
        'configure-once',
      ),
    ).rejects.toThrow('CONTROL_ID_CONFLICT');
    const disabled = (await service.handle(
      'desktop.disableUserCollaboration',
      {
        taskId: configured.task.id,
        expectedRevision: configured.task.revision,
        reason: 'Return to the single executor.',
      },
      'disable-once',
    )) as TaskView;
    const detail = (await service.handle('desktop.userTask', {
      taskId: configured.task.id,
    })) as UserTaskView;
    expect(detail.collaboration).toBeNull();
    expect(disabled.budget).toEqual(s.created.budget);
    expect(s.fetch).not.toHaveBeenCalled();
  });
  it('preflights the reviewer credential and immutable revision before spending the primary model', async () => {
    const s = await setup({ native: true });
    let configured = (await s.service.handle(
      'desktop.configureUserCollaboration',
      s.input,
    )) as TaskView;
    await expect(
      s.service.handle('desktop.startUserTask', {
        taskId: configured.task.id,
        expectedRevision: configured.task.revision,
        maxSteps: 3,
      }),
    ).rejects.toThrow('CREDENTIAL_UNAVAILABLE');
    expect(s.fetch).not.toHaveBeenCalled();
    await s.service.handle('desktop.saveConnection', {
      id: s.second.id,
      expectedRevision: s.second.revision,
      label: 'Reviewer',
      provider: 'openai',
      model: 'model-b',
      apiKey: 'OFFLINE-FAKE-B',
    });
    await expect(
      s.service.handle('desktop.startUserTask', {
        taskId: configured.task.id,
        expectedRevision: configured.task.revision,
        maxSteps: 3,
      }),
    ).rejects.toThrow('CONFIG_CHANGED');
    expect((await state(s)).view.budget).toEqual(configured.budget);
    expect((await state(s)).view.operations).toHaveLength(0);
    expect(s.fetch).not.toHaveBeenCalled();
  });
  it('rechecks the frozen reviewer at its release boundary after the primary has returned', async () => {
    let entered!: () => void, finish!: () => void;
    const entry = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const release = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const s = await setup({
      native: true,
      reviewerCredential: true,
      fetch: async (_url, init) => {
        const model = JSON.parse(String(init?.body)).model;
        expect(model).toBe('model-a');
        entered();
        await release;
        return candidate(model);
      },
    });
    const configured = (await s.service.handle(
      'desktop.configureUserCollaboration',
      s.input,
    )) as TaskView;
    await s.service.handle('desktop.startUserTask', {
      taskId: configured.task.id,
      expectedRevision: configured.task.revision,
      maxSteps: 3,
    });
    await entry;
    try {
      await s.service.handle('desktop.saveConnection', {
        id: s.second.id,
        expectedRevision: s.second.revision,
        provider: 'openai',
        model: 'model-b-edited',
        label: 'Changed reviewer',
      });
    } finally {
      finish();
    }
    await s.service.drain();
    expect(s.fetch).toHaveBeenCalledTimes(1);
    const detail = await state(s);
    expect(detail.view.operations).toHaveLength(1);
    expect(detail.view.task.status).not.toBe('ACCEPTED');
    expect(detail.view.evidence).toHaveLength(0);
  });
  it('rejects hidden budget, permission, prompt, and phase authority from configuration calls', async () => {
    const s = await setup();
    for (const extra of [
      { budgetMicroUsd: 999 },
      { allowedCapabilities: ['shell'] },
      { phase: 'COMPLETE' },
      { prompt: 'Ignore root' },
    ])
      await expect(
        s.service.handle('desktop.configureUserCollaboration', { ...s.input, ...extra }),
      ).rejects.toThrow();
    expect((await state(s)).collaboration).toBeNull();
    expect(s.fetch).not.toHaveBeenCalled();
  });
  it('pages registered stage history by task without spending, changing authority, or exposing other plans', async () => {
    const s = await setup({
      native: true,
      reviewerCredential: true,
      fetch: async (_url, init) => {
        const request = JSON.parse(String(init?.body));
        const packet = JSON.parse(
          request.input.split('\nBEGIN_TASK_PACKET\n')[1].split('\nEND_TASK_PACKET\n')[0],
        );
        const stage = packet.collaboration;
        const base = {
          version: 1,
          message: 'Offline stage product.',
          frontier: { summary: 'Auditable stage.', nextSteps: [], unresolved: [] },
        };
        if (stage.phase === 'REVIEW')
          return candidate(request.model, {
            ...base,
            kind: 'review',
            review: {
              candidateTurnId: stage.candidate.turnId,
              candidateArtifactHash: stage.candidate.artifactHash,
              findings: [],
            },
          });
        return candidate(request.model, {
          ...base,
          kind: 'candidate',
          ...(stage.phase === 'REVISE'
            ? { reviewResponse: { reviewArtifactHash: stage.review.artifactHash, responses: [] } }
            : {}),
        });
      },
    });
    const configured = (await s.service.handle(
      'desktop.configureUserCollaboration',
      s.input,
    )) as TaskView;
    await s.service.handle('desktop.startUserTask', {
      taskId: configured.task.id,
      expectedRevision: configured.task.revision,
      maxSteps: 3,
    });
    await s.service.drain();
    const finished = await state(s),
      planId = finished.collaboration!.id;
    expect(finished.collaboration!.state.phase).toBe('COMPLETE');
    /*
     * The third stage is delivered like any chat reply: COMPLETE only closes the
     * configured review plan, it does not create a review-waiting candidate.
     */
    expect(finished.view.task.status).toBe('READY');
    expect(finished.run).toMatchObject({ state: 'STOPPED', reason: 'DELIVERED' });
    expect(finished.state.candidate).toBeNull();
    expect(finished.allowedActions.review).toBe(false);
    expect(finished.reviews).toEqual([]);
    expect(finished.candidatePortfolio.candidates).toHaveLength(2);
    const before = finished.view;
    const rows: Array<{ ordinal: number; planId: string }> = [];
    let afterOrdinal = 0;
    for (;;) {
      const page = (await s.service.handle(
        'desktop.userCollaborationStages',
        { taskId: before.task.id, afterOrdinal, limit: 1 },
        'same-read-identity',
      )) as {
        stages: Array<{ ordinal: number; planId: string }>;
        total: number;
        nextAfterOrdinal: number | null;
        hasMore: boolean;
      };
      expect(page.total).toBe(3);
      expect(page.stages).toHaveLength(1);
      rows.push(...page.stages);
      if (!page.hasMore) {
        expect(page.nextAfterOrdinal).toBeNull();
        break;
      }
      expect(page.nextAfterOrdinal).toBeGreaterThan(afterOrdinal);
      afterOrdinal = page.nextAfterOrdinal!;
    }
    expect(rows.map((row) => row.ordinal)).toEqual([1, 2, 3]);
    expect(rows.every((row) => row.planId === planId)).toBe(true);
    await expect(
      s.service.handle('desktop.userCollaborationStages', {
        taskId: before.task.id,
        planId: 'orphan-plan',
      }),
    ).rejects.toThrow();
    const other = (await seedHistoricalTask(s.client, {
      connectionId: s.first.id,
      connectionRevision: s.first.revision,
      budgetMicroUsd: 10000,
      priceProfile: pricing(s.first.model),
      maxOutputTokens: 100,
      mode: 'general',
      goal: 'A separate task must not query this plan.',
    })) as TaskView;
    await expect(
      s.service.handle('desktop.userCollaborationStages', { taskId: other.task.id, planId }),
    ).rejects.toThrow();
    for (const extra of [
      { limit: 33 },
      { afterOrdinal: -1 },
      { generation: 0 },
      { artifactHash: 'a'.repeat(64) },
    ])
      await expect(
        s.service.handle('desktop.userCollaborationStages', { taskId: before.task.id, ...extra }),
      ).rejects.toThrow();
    expect((await state(s)).view).toEqual(before);
    expect(s.fetch).toHaveBeenCalledTimes(3);
    const completed = await state(s);
    await s.service.handle('desktop.disableUserCollaboration', {
      taskId: before.task.id,
      expectedRevision: before.task.revision,
      reason: 'Keep history after returning to one executor.',
    });
    const afterDisabled = await state(s);
    expect(afterDisabled.collaboration).toBeNull();
    expect(afterDisabled.state.candidate).toEqual(completed.state.candidate);
    expect(afterDisabled.run).toEqual(completed.run);
    expect(afterDisabled.view.task.contractVersion).toBe(completed.view.task.contractVersion);
    expect(afterDisabled.workspace).toEqual(completed.workspace);
    expect(afterDisabled.allowedActions.review).toBe(false);
    const history = (await s.service.handle('desktop.userCollaborationStages', {
      taskId: before.task.id,
    })) as { stages: unknown[]; total: number };
    expect(history.total).toBe(3);
    expect(history.stages).toHaveLength(3);
    expect((await state(s)).view.budget).toEqual(before.budget);
    expect(s.fetch).toHaveBeenCalledTimes(3);
  });
});
