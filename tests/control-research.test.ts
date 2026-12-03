import { seedHistoricalTask } from './helpers/desktop-resources.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelClient, type TaskView } from '../dist/packages/kernel/src/index.js';
import { DesktopService } from '../packages/control/src/service.js';
import type { UserTaskView } from '../packages/contracts/src/user-task.js';
import {
  RESEARCH_UNKNOWN_COVERAGE,
  type ResearchDraft,
  type UserResearchView,
  type UserResearchReadPage,
} from '../packages/contracts/src/research.js';
import type { UserResearchSourcesPage } from '../packages/contracts/src/research-source-query.js';

const directories: string[] = [],
  clients: KernelClient[] = [],
  services: DesktopService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.drain()));
  await Promise.all(clients.splice(0).map((client) => client.close()));
  for (const directory of directories.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('horae-control-research-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
async function setup(mode: 'research' | 'general' = 'research') {
  const directory = mkdtempSync(join(tmpdir(), 'horae-control-research-'));
  directories.push(directory);
  const client = await KernelClient.open(directory);
  clients.push(client);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    throw new Error('UNEXPECTED_MODEL_REQUEST');
  });
  const service = new DesktopService(client, directory, () => {}, undefined, false, {
    modelFetch: fetch,
  });
  services.push(service);
  await service.handle('desktop.saveConnection', {
    id: 'offline',
    label: 'Offline',
    provider: 'openai',
    model: 'offline',
  });
  const zero = { numerator: 0, denominator: 1 };
  const created = (await seedHistoricalTask(client, {
    connectionId: 'offline',
    connectionRevision: 1,
    mode,
    goal: 'Record scoped research evidence without claiming scientific verification.',
    budgetMicroUsd: 10000,
    maxOutputTokens: 100,
    priceProfile: {
      id: 'offline-price',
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
      inputTokenCeiling: 10000,
      outputTokenCeiling: 100,
      provenance: {
        kind: 'user-configured',
        reference: 'Offline control fixture, no model request',
      },
    },
  })) as TaskView;
  const state = () =>
    service.handle('desktop.userTask', { taskId: created.task.id }) as Promise<UserTaskView>;
  const research = () =>
    service.handle('desktop.getUserResearch', {
      taskId: created.task.id,
    }) as Promise<UserResearchView>;
  return { directory, client, service, created, state, research, fetch };
}
const draft: ResearchDraft = {
  title: 'Scoped hypothesis',
  claims: [
    {
      id: 'hypothesis-a',
      revision: 1,
      text: 'This remains an untested hypothesis.',
      type: 'HYPOTHESIS',
      scope: 'Offline control fixture only',
      assumptions: ['No empirical evidence is claimed'],
      dependsOn: [],
      required: false,
    },
  ],
  sources: [],
  analyses: [],
  links: [],
  unresolved: [{ id: 'empirical', text: 'Independent data is still needed.', required: false }],
};
function dossierRef(view: UserResearchView) {
  if (!view.dossier) throw new Error('EXPECTED_DOSSIER');
  return {
    id: view.dossier.id,
    revision: view.dossier.revision,
    artifactHash: view.dossier.artifactHash,
  };
}
describe('research evidence through the real desktop control actor', () => {
  it('persists opt-in and an immutable dossier/check chain without opening a run or changing the cost ledger', async () => {
    const s = await setup(),
      taskId = s.created.task.id;
    expect((await s.research()).policy).toBeNull();
    const enabled = (await s.service.handle('desktop.enableUserResearch', {
      taskId,
      expectedRevision: s.created.task.revision,
      reason: 'Explicit provenance review',
    })) as UserResearchView;
    expect(enabled.policy?.revision).toBe(1);
    const proposed = (await s.service.handle('desktop.proposeUserResearch', {
      taskId,
      expectedRevision: (await s.state()).view.task.revision,
      expectedPolicyRevision: 1,
      dossierId: 'dossier-1',
      expectedDossierRevision: 0,
      draft,
    })) as UserResearchView;
    expect(proposed.dossier).toMatchObject({
      revision: 1,
      provenance: { kind: 'USER' },
      candidateAssociation: null,
    });
    const patched = (await s.service.handle('desktop.patchUserResearch', {
      taskId,
      expectedRevision: (await s.state()).view.task.revision,
      expectedPolicyRevision: 1,
      dossierId: 'dossier-1',
      expectedDossierRevision: 1,
      patch: { title: 'Revised scoped hypothesis' },
    })) as UserResearchView;
    expect(patched.dossier?.revision).toBe(2);
    expect(patched.dossier?.previousDossier).toEqual(dossierRef(proposed));
    const checked = (await s.service.handle('desktop.checkUserResearch', {
      taskId,
      expectedRevision: (await s.state()).view.task.revision,
      expectedPolicyRevision: 1,
      dossier: dossierRef(patched),
    })) as UserResearchView;
    expect(checked.check?.unknownCoverage).toEqual(RESEARCH_UNKNOWN_COVERAGE);
    expect(checked.allowedActions.acknowledge).toBe(false);
    expect(checked.deliveryCandidate).toBeNull();
    const beforeRead = await s.state();
    const beforeEvents = await s.client.events(taskId);
    const beforeTools = await s.client.request('user.toolPending', { taskId });
    for (const artifactHash of [
      enabled.policy!.artifactHash,
      proposed.dossier!.artifactHash,
      patched.dossier!.artifactHash,
      checked.check!.artifactHash,
    ]) {
      const original = (await s.service.handle('desktop.artifact', artifactHash)) as {
        hash: string;
        content: string;
      };
      expect(original.hash).toBe(artifactHash);
      expect(original.content.length).toBeGreaterThan(0);
    }
    const orphan = await s.client.putArtifact('Not registered as any research evidence');
    await expect(s.service.handle('desktop.artifact', orphan.hash)).rejects.toThrow(
      'ARTIFACT_NOT_REFERENCED',
    );
    for (const section of [
      'summary',
      'claims',
      'sources',
      'analyses',
      'links',
      'checks',
    ] as const) {
      const page = (await s.service.handle('desktop.readUserResearch', {
        taskId,
        section,
        limit: 1,
      })) as UserResearchReadPage;
      expect(page.taskId).toBe(taskId);
      expect(page.assurance).toBe('research-records-not-scientific-verification');
      expect(page.dossier).toEqual(dossierRef(patched));
    }
    const sources = (await s.service.handle('desktop.getUserResearchSources', {
      taskId,
      limit: 20,
    })) as UserResearchSourcesPage;
    expect(sources).toMatchObject({ items: [], complete: true, total: 0, nextCursor: null });
    expect(await s.research()).toEqual(checked);
    expect(await s.state()).toEqual(beforeRead);
    expect(await s.client.events(taskId)).toEqual(beforeEvents);
    expect(await s.client.request('user.toolPending', { taskId })).toEqual(beforeTools);
    expect(beforeRead.view.budget).toEqual(s.created.budget);
    expect(beforeRead.view.operations).toEqual([]);
    expect(beforeRead.run).toBeNull();
    await s.service.drain();
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it('replays a lost proposal response across actor restart without a duplicate version or new model work', async () => {
    const s = await setup(),
      taskId = s.created.task.id;
    await s.service.handle('desktop.enableUserResearch', {
      taskId,
      expectedRevision: s.created.task.revision,
      reason: 'Explicit test opt-in',
    });
    const input = {
      taskId,
      expectedRevision: (await s.state()).view.task.revision,
      expectedPolicyRevision: 1,
      dossierId: 'stable-dossier',
      expectedDossierRevision: 0,
      draft,
    };
    const request = s.client.request.bind(s.client);
    let lose = true;
    s.client.request = async function <T>(kind: string, payload?: unknown): Promise<T> {
      const result = await request<T>(kind, payload);
      if (kind === 'control.userResearchPropose' && lose) {
        lose = false;
        throw new Error('SIMULATED_LOST_REPLY');
      }
      return result;
    };
    const proposed = (await s.service.handle(
      'desktop.proposeUserResearch',
      input,
      'durable-research-proposal',
    )) as UserResearchView;
    expect(lose).toBe(false);
    expect(proposed.dossier?.revision).toBe(1);
    const before = await s.state();
    await s.service.drain();
    await s.client.close();
    clients.splice(clients.indexOf(s.client), 1);
    services.splice(services.indexOf(s.service), 1);
    const reopened = await KernelClient.open(s.directory);
    clients.push(reopened);
    const service = new DesktopService(reopened, s.directory, () => {}, undefined, false, {
      modelFetch: s.fetch,
    });
    services.push(service);
    expect(
      await service.handle('desktop.proposeUserResearch', input, 'durable-research-proposal'),
    ).toEqual(proposed);
    await expect(
      service.handle(
        'desktop.proposeUserResearch',
        { ...input, draft: { ...draft, title: 'Different intent' } },
        'durable-research-proposal',
      ),
    ).rejects.toThrow('CONTROL_ID_CONFLICT');
    const after = (await service.handle('desktop.userTask', { taskId })) as UserTaskView;
    expect(after.view.budget).toEqual(before.view.budget);
    expect(after.view.operations).toEqual(before.view.operations);
    expect(after.run).toBeNull();
    expect(
      (await reopened.events(taskId)).filter((event) => event.type === 'ResearchDossierProposed'),
    ).toHaveLength(1);
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it('rejects implicit opt-in, stale check versions and caller-supplied authority without creating evidence or a run', async () => {
    const s = await setup(),
      taskId = s.created.task.id;
    const input = {
      taskId,
      expectedRevision: s.created.task.revision,
      expectedPolicyRevision: 1,
      dossierId: 'dossier',
      expectedDossierRevision: 0,
      draft,
    };
    await expect(s.service.handle('desktop.proposeUserResearch', input)).rejects.toMatchObject({
      code: 'RESEARCH_POLICY_REQUIRED',
    });
    await expect(
      s.service.handle('desktop.enableUserResearch', {
        taskId,
        expectedRevision: s.created.task.revision,
        reason: 'Invalid hidden change',
        allowedTools: ['workspace.run'],
      }),
    ).rejects.toThrow();
    expect((await s.research()).policy).toBeNull();
    await s.service.handle('desktop.enableUserResearch', {
      taskId,
      expectedRevision: s.created.task.revision,
      reason: 'Explicit opt-in',
    });
    const proposed = (await s.service.handle('desktop.proposeUserResearch', {
      ...input,
      expectedRevision: (await s.state()).view.task.revision,
    })) as UserResearchView;
    const before = await s.state();
    await expect(
      s.service.handle('desktop.checkUserResearch', {
        taskId,
        expectedRevision: before.view.task.revision,
        expectedPolicyRevision: 1,
        dossier: { ...dossierRef(proposed), revision: 2 },
      }),
    ).rejects.toMatchObject({ code: 'RESEARCH_STALE' });
    expect(await s.state()).toEqual(before);
    expect((await s.research()).check).toBeNull();
    const other = await setup('general');
    await expect(
      other.service.handle('desktop.enableUserResearch', {
        taskId: other.created.task.id,
        expectedRevision: other.created.task.revision,
        reason: 'Not Metis',
      }),
    ).rejects.toMatchObject({ code: 'RESEARCH_MODE_REQUIRED' });
    expect((await other.research()).policy).toBeNull();
    expect(s.fetch).not.toHaveBeenCalled();
    expect(other.fetch).not.toHaveBeenCalled();
  });
});
