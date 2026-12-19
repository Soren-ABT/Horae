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
import type {
  UserTaskView,
  UserSubmissionResult,
  UserInboxPage,
} from '../packages/contracts/src/user-task.js';

const roots: string[] = [];
const clients: KernelClient[] = [];
const services: DesktopService[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  await Promise.all(services.splice(0).map((service) => service.drain()));
  await Promise.all(clients.splice(0).map((client) => client.close()));
  for (const directory of roots.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-control-submission-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
function protector(): SecretProtector {
  const key = randomBytes(32);
  return {
    async protectSecret(bytes) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
    },
    async unprotectSecret(bytes) {
      const value = Buffer.from(bytes);
      const cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]);
    },
  };
}
function price() {
  const rate = { numerator: 1_000_000, denominator: 1 };
  return {
    id: 'offline-submission-price',
    revision: 1,
    provider: 'openai',
    model: 'submission-model',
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
    provenance: { kind: 'user-configured', reference: 'Offline fixture, not live prices' },
  };
}
function response(message: string, kind: 'candidate' | 'progress' = 'candidate') {
  const proposal = {
    version: 1,
    kind,
    message,
    frontier: {
      summary: message,
      nextSteps: kind === 'progress' ? ['Continue within the explicit authorization.'] : [],
      unresolved: [],
    },
  };
  return new Response(
    [
      { type: 'response.output_text.delta', delta: JSON.stringify(proposal) },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          model: 'submission-model',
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
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((done) => (release = done));
  releases.push(release);
  return { promise, release };
}
async function setup(fetchImpl?: typeof globalThis.fetch) {
  const directory = mkdtempSync(join(tmpdir(), 'horae-control-submission-'));
  roots.push(directory);
  const client = await KernelClient.open(directory);
  clients.push(client);
  const fetch = vi.fn<typeof globalThis.fetch>(fetchImpl ?? (async () => response('Candidate')));
  const service = new DesktopService(client, directory, () => {}, protector(), true, {
    modelFetch: fetch,
    modelRequestTimeoutMs: 10000,
  });
  services.push(service);
  const connection = (await service.handle('desktop.saveConnection', {
    id: 'submission-connection',
    label: 'Offline connection',
    provider: 'openai',
    model: 'submission-model',
    apiKey: 'OFFLINE-FAKE-NOT-A-REAL-KEY',
  })) as ConnectionSummary;
  const created = (await seedHistoricalTask(client, {
    connectionId: connection.id,
    connectionRevision: connection.revision,
    budgetMicroUsd: 100000,
    priceProfile: price(),
    maxOutputTokens: 100,
    mode: 'general',
    goal: 'Preserve delivery intent, stop control, and explicit bounded authorization.',
    hardConstraints: [{ id: 'independent', text: 'A candidate is not independent acceptance.' }],
  })) as TaskView;
  return { client, service, created, fetch, connection };
}
type Setup = Awaited<ReturnType<typeof setup>>;
async function state(s: Setup): Promise<UserTaskView> {
  return (await s.service.handle('desktop.userTask', {
    taskId: s.created.task.id,
  })) as UserTaskView;
}
function envelope(
  current: UserTaskView,
  submissionId: string,
  intent: 'SAVE' | 'ADVANCE' | 'QUEUE' | 'INTERRUPT',
  message = submissionId,
  maxSteps?: number,
) {
  return {
    submissionId,
    taskId: current.view.task.id,
    expectedInputVersion: current.view.task.inputVersion,
    expectedContractVersion: current.view.task.contractVersion,
    expectedAuthorizationVersion: current.view.task.authorizationVersion,
    expectedOwnerEpoch: current.view.task.ownerEpoch,
    expectedRunId: current.run?.id ?? null,
    message,
    intent,
    ...(maxSteps === undefined ? {} : { runPolicy: { maxSteps } }),
  };
}
async function until(test: () => Promise<boolean>) {
  const deadline = Date.now() + 10000;
  while (!(await test())) {
    if (Date.now() >= deadline) throw new Error('EXPECTED_RUNTIME_STATE_NOT_REACHED');
    await new Promise((done) => setTimeout(done, 10));
  }
}

describe('durable submission control through the real actor and SDK with offline HTTP', () => {
  it('atomically submits and advances once, even when the committed actor reply is lost', async () => {
    const s = await setup();
    const input = envelope(
      await state(s),
      'lost-actor-ack',
      'ADVANCE',
      'A single durable message',
      1,
    );
    const original = s.client.request.bind(s.client);
    let lose = true;
    vi.spyOn(s.client, 'request').mockImplementation(async (method, raw) => {
      const result = await original(method, raw);
      if (method === 'control.userSubmit' && lose) {
        lose = false;
        throw new Error('INJECTED_ACK_LOSS_AFTER_COMMIT');
      }
      return result;
    });
    const first = (await s.service.handle(
      'desktop.submitUserMessage',
      input,
      'same-request',
    )) as UserSubmissionResult;
    await s.service.drain();
    const again = (await s.service.handle(
      'desktop.submitUserMessage',
      input,
      'same-request',
    )) as UserSubmissionResult;
    await s.service.drain();
    expect(first.receipt.status).toBe('APPLIED');
    expect(again.receipt.applied).toEqual(first.receipt.applied);
    expect(s.fetch).toHaveBeenCalledTimes(1);
    const current = await state(s);
    expect(current.messages.filter((message) => message.kind === 'supplement')).toHaveLength(1);
    expect(current.view.budget.spent).toBe(6);
    expect(current.view.task.status).not.toBe('ACCEPTED');
  });

  it('queues during an in-flight call and returns the latest APPLIED receipt on retry', async () => {
    const hold = gate();
    let call = 0;
    const s = await setup(async () => {
      call++;
      if (call === 1) {
        await hold.promise;
        return response('Old input intermediate product', 'progress');
      }
      return response('New input candidate');
    });
    await s.service.handle(
      'desktop.submitUserMessage',
      envelope(await state(s), 'initial', 'ADVANCE', 'Initial', 3),
    );
    await until(async () => s.fetch.mock.calls.length === 1);
    const input = envelope(
      await state(s),
      'queued-next',
      'QUEUE',
      'New requirement at the boundary',
      1,
    );
    const queued = (await s.service.handle(
      'desktop.submitUserMessage',
      input,
      'queue-transport',
    )) as UserSubmissionResult;
    expect(queued.receipt.status).toBe('QUEUED');
    expect((await state(s)).view.task.inputVersion).toBe(input.expectedInputVersion);
    expect(s.fetch).toHaveBeenCalledTimes(1);
    hold.release();
    await s.service.drain();
    const latest = (await s.service.handle(
      'desktop.submitUserMessage',
      input,
      'queue-transport',
    )) as UserSubmissionResult;
    expect(latest.receipt.status).toBe('APPLIED');
    expect(s.fetch).toHaveBeenCalledTimes(2);
    const body = JSON.stringify(s.fetch.mock.calls[1]?.[1]?.body);
    expect(body).toContain('New requirement at the boundary');
    expect((await state(s)).view.budget.spent).toBe(12);
  });

  it('does not turn a saved message into an API call, including an idempotent retry after connection deletion', async () => {
    const s = await setup();
    const input = envelope(await state(s), 'save-only', 'SAVE', 'Save without a model request');
    const saved = (await s.service.handle(
      'desktop.submitUserMessage',
      input,
    )) as UserSubmissionResult;
    await s.service.handle('desktop.deleteConnection', s.connection.id);
    const retry = (await s.service.handle(
      'desktop.submitUserMessage',
      input,
    )) as UserSubmissionResult;
    await s.service.drain();
    expect(saved.receipt.status).toBe('APPLIED');
    expect(retry.receipt.applied).toEqual(saved.receipt.applied);
    expect(retry.receipt.applied?.runId).toBeNull();
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it('rejects a stop from an earlier Run without cancelling the new authorization', async () => {
    const s = await setup();
    await s.service.handle(
      'desktop.submitUserMessage',
      envelope(await state(s), 'first', 'ADVANCE', 'First', 1),
    );
    await s.service.drain();
    const previous = await state(s);
    const stop = {
      taskId: previous.view.task.id,
      expectedRunId: previous.run!.id,
      expectedOwnerEpoch: previous.view.task.ownerEpoch,
      action: 'CANCEL',
    };
    const newInput = envelope(previous, 'second', 'ADVANCE', 'New explicitly authorized run', 1);
    await s.service.handle('desktop.submitUserMessage', newInput);
    await s.service.drain();
    await expect(s.service.handle('desktop.stopUserTask', stop)).rejects.toThrow();
    expect((await state(s)).view.task.status).not.toBe('CANCELLED');
    expect(s.fetch).toHaveBeenCalledTimes(2);
  });

  it('dispatches reordered save-only messages at a boundary without granting another model run', async () => {
    const hold = gate();
    const s = await setup(async () => {
      await hold.promise;
      return response('Boundary product', 'progress');
    });
    await s.service.handle(
      'desktop.submitUserMessage',
      envelope(await state(s), 'before-queue', 'ADVANCE', 'Initial', 3),
    );
    await until(async () => s.fetch.mock.calls.length === 1);
    const current = await state(s);
    await s.service.handle(
      'desktop.submitUserMessage',
      envelope(current, 'save-queue-a', 'QUEUE', 'Queued A'),
    );
    await s.service.handle(
      'desktop.submitUserMessage',
      envelope(current, 'save-queue-b', 'QUEUE', 'Queued B'),
    );
    await s.service.handle('desktop.editUserInboxQueue', {
      taskId: current.view.task.id,
      expectedOrder: ['save-queue-a', 'save-queue-b'],
      action: { kind: 'REORDER', order: ['save-queue-b', 'save-queue-a'] },
    });
    expect(s.fetch).toHaveBeenCalledTimes(1);
    hold.release();
    await s.service.drain();
    const inbox = (await s.service.handle('desktop.userInbox', {
      taskId: current.view.task.id,
    })) as UserInboxPage;
    expect(inbox.items.filter((item) => item.status === 'APPLIED')).toHaveLength(3);
    expect(s.fetch).toHaveBeenCalledTimes(1);
    expect(
      (await state(s)).messages
        .filter((message) => message.kind === 'supplement')
        .map((message) => message.excerpt),
    ).toEqual(['Initial', 'Queued B', 'Queued A']);
  });

  it('refreshes a lost QUEUED acknowledgement after the durable boundary already applied it', async () => {
    const hold = gate();
    let calls = 0;
    const s = await setup(async () => {
      calls++;
      if (calls === 1) await hold.promise;
      return response('Offline boundary product', calls === 1 ? 'progress' : 'candidate');
    });
    await s.service.handle(
      'desktop.submitUserMessage',
      envelope(await state(s), 'before-lost-queue', 'ADVANCE', 'Initial', 3),
    );
    await until(async () => s.fetch.mock.calls.length === 1);
    const input = envelope(
      await state(s),
      'lost-queue',
      'QUEUE',
      'Applied before the lost ACK is recovered',
      1,
    );
    const original = s.client.request.bind(s.client);
    let lost = false;
    vi.spyOn(s.client, 'request').mockImplementation(async (method, raw) => {
      const result = await original(method, raw);
      if (method === 'control.userSubmit' && !lost) {
        lost = true;
        hold.release();
        await until(async () => {
          const latest = (await original('control.userSubmission', {
            taskId: input.taskId,
            submissionId: input.submissionId,
          })) as UserSubmissionResult | null;
          return latest?.receipt.status === 'APPLIED';
        });
        throw new Error('INJECTED_QUEUE_ACK_LOSS_AFTER_BOUNDARY');
      }
      return result;
    });
    const result = (await s.service.handle(
      'desktop.submitUserMessage',
      input,
    )) as UserSubmissionResult;
    expect(result.receipt.status).toBe('APPLIED');
    await s.service.drain();
    expect(s.fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps a paused inbox inert during local reconciliation and resumes it only through the explicit fenced action', async () => {
    const hold = gate();
    let calls = 0;
    const s = await setup(async () => {
      calls++;
      if (calls === 1) await hold.promise;
      return response('Offline boundary product', calls === 1 ? 'progress' : 'candidate');
    });
    await s.service.handle(
      'desktop.submitUserMessage',
      envelope(await state(s), 'before-pause', 'ADVANCE', 'Initial', 3),
    );
    await until(async () => s.fetch.mock.calls.length === 1);
    const current = await state(s);
    const input = envelope(current, 'after-pause', 'QUEUE', 'Explicitly queued continuation', 1);
    await s.service.handle('desktop.submitUserMessage', input);
    await s.service.handle('desktop.stopUserTask', {
      taskId: current.view.task.id,
      expectedRunId: current.run!.id,
      expectedOwnerEpoch: current.view.task.ownerEpoch,
      action: 'PAUSE',
    });
    hold.release();
    await s.service.drain();
    await s.service.handle('desktop.reconcileUserTask', { taskId: current.view.task.id });
    expect(s.fetch).toHaveBeenCalledTimes(1);
    const queued = (await s.service.handle('desktop.userSubmission', {
      taskId: current.view.task.id,
      submissionId: input.submissionId,
    })) as UserSubmissionResult;
    expect(queued.receipt.status).toBe('QUEUED');
    const paused = await state(s);
    await s.service.handle('desktop.applyUserInbox', {
      taskId: current.view.task.id,
      expectedSubmissionId: input.submissionId,
      expectedRunId: paused.run!.id,
      expectedOwnerEpoch: paused.view.task.ownerEpoch,
    });
    await s.service.drain();
    expect(s.fetch).toHaveBeenCalledTimes(2);
  });

  it('aborts only the targeted in-flight run and holds queued replacement work behind unknown billing', async () => {
    const hold = gate();
    let signal: AbortSignal | null | undefined;
    const s = await setup(async (_url, init) => {
      signal = init?.signal;
      await new Promise<void>((done, fail) => {
        void hold.promise.then(done);
        const abort = () => fail(new DOMException('Offline request aborted', 'AbortError'));
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });
      });
      return response('Never accepted as proof of a cancelled call');
    });
    await s.service.handle(
      'desktop.submitUserMessage',
      envelope(await state(s), 'in-flight', 'ADVANCE', 'Initial', 3),
    );
    await until(async () => s.fetch.mock.calls.length === 1);
    const current = await state(s);
    const replacement = envelope(
      current,
      'interrupted-replacement',
      'INTERRUPT',
      'Run only after prior effects settle',
      1,
    );
    const receipt = (await s.service.handle(
      'desktop.submitUserMessage',
      replacement,
    )) as UserSubmissionResult;
    expect(receipt.receipt.status).toBe('QUEUED');
    await s.service.drain();
    expect(signal?.aborted).toBe(true);
    expect(s.fetch).toHaveBeenCalledTimes(1);
    const latest = await state(s);
    expect(latest.view.budget.unknown).toBeGreaterThan(0);
    const queued = (await s.service.handle('desktop.userSubmission', {
      taskId: current.view.task.id,
      submissionId: replacement.submissionId,
    })) as UserSubmissionResult;
    expect(queued.receipt.status).toBe('QUEUED');
  });

  it('does not release an inbox-authorized model call after shutdown begins while its acknowledgement is delayed', async () => {
    const s = await setup();
    const hold = gate();
    let atBoundary = false;
    const original = s.client.request.bind(s.client);
    vi.spyOn(s.client, 'request').mockImplementation(async (method, raw) => {
      const result = await original(method, raw);
      if (method === 'user.inboxApply' && result) {
        atBoundary = true;
        await hold.promise;
      }
      return result;
    });
    const current = await state(s);
    await s.service.handle(
      'desktop.submitUserMessage',
      envelope(current, 'shutdown-boundary', 'QUEUE', 'A bounded but not yet dispatched run', 1),
    );
    await until(async () => atBoundary);
    const stopping = s.service.stopActive();
    hold.release();
    expect((await stopping).stopped).toBe(true);
    expect(s.fetch).not.toHaveBeenCalled();
    const stopped = await state(s);
    expect(stopped.view.task.status).toBe('READY');
    expect(stopped.run).toMatchObject({ state: 'STOPPED', reason: 'USER_INTERRUPTED' });
  });
});
