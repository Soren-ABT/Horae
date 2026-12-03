import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { ArtifactStore, openStore } from '../../packages/storage/src/index.js';
import { canonicalJson } from '../../packages/contracts/src/index.js';
import { BASELINE_POLICY } from '../../packages/contracts/src/runtime-learning.js';
import { Engine } from '../../packages/kernel/src/engine.js';
import { ModelResourceAuthority } from '../../packages/kernel/src/model-resources.js';
import { NavigationAuthority } from '../../packages/kernel/src/navigation-state.js';
import { ApprovalAuthority } from '../../packages/kernel/src/approval-state.js';
import { createAndStartResourceTask } from '../../packages/kernel/src/task-resource-open.js';
import { HarnessPolicyAuthority } from '../../packages/kernel/src/harness-policy.js';
import { EvaluationTrialAuthority } from '../../packages/kernel/src/evaluation-trials.js';
import { RuntimeEvaluationAuthority } from '../../packages/kernel/src/runtime-evaluation.js';
import {
  evaluationBuild,
  runEvaluationProtocol,
} from '../../packages/kernel/src/evaluation-protocol.js';
import type { KernelClient as Client } from '../../packages/kernel/src/index.js';
import type { UserClusterView } from '../../packages/contracts/src/cluster.js';
export const { KernelClient } = (await import(
  new URL('../../dist/packages/kernel/src/index.js', import.meta.url).href
)) as { KernelClient: typeof Client };
export const { runRuntimeEvaluationTrial, runIsolatedEvaluationTrial } = (await import(
  new URL('../../dist/packages/control/src/evaluation-host.js', import.meta.url).href
)) as typeof import('../../packages/control/src/evaluation-host.js');
export function removeFixture(dir: string) {
  if (dirname(resolve(dir)) !== resolve(tmpdir()) || !basename(dir).startsWith('horae-eval-es-'))
    throw Error('CLEANUP_PATH');
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
export const proposal = (kind: string, extra: Record<string, unknown> = {}) => ({
  version: 1,
  kind,
  message: 'Fixture result',
  frontier: { summary: 'Complete the frozen task', nextSteps: [], unresolved: [] },
  ...extra,
});
export function response(value: unknown) {
  return new Response(
    [
      { type: 'response.output_text.delta', delta: JSON.stringify(value) },
      {
        type: 'response.completed',
        response: {
          id: randomUUID(),
          status: 'completed',
          model: 'offline-eval',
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
      .map((e) => 'data: ' + JSON.stringify(e) + '\n\n')
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
export async function evaluationFixture(
  options: {
    repetitions?: number;
    calls?: number;
    elapsedMs?: number;
    confirmGroups?: number;
    confirmation?: boolean;
    baselineAnswer?: number;
    grader?: unknown;
    extraArtifacts?: unknown[];
    maxCalls?: number;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'horae-eval-es-')),
    store = openStore(dir),
    artifacts = new ArtifactStore(dir);
  const owner = { id: randomUUID(), epoch: 0 };
  owner.epoch = store.claimOwner(owner.id, Date.now(), 60000);
  const engine = new Engine(store, artifacts, owner),
    resources = new ModelResourceAuthority(store, artifacts);
  resources.saveApi(
    {
      version: 2,
      id: 'offline',
      revision: 1,
      label: 'Offline fixture',
      provider: 'openai',
      endpoint: 'https://api.openai.com/v1',
      credentialRef: randomUUID(),
      credentialGeneration: 1,
      quotaGroupId: 'offline',
      quota: { concurrency: 4 },
      enabled: true,
      deleted: false,
    },
    null,
  );
  resources.saveModel({
    id: 'model',
    apiConnectionId: 'offline',
    model: 'offline-eval',
    maxOutputTokens: 1000,
    parameters: {},
    capabilities: { contextTokens: 262144, structuredText: true, nativeTools: false },
  });
  for (const role of ['COMMANDER', 'LARGE_EXECUTOR'] as const)
    resources.savePool({
      role,
      expectedRevision: 0,
      members: [{ modelEntryId: 'model' }],
      defaultModelEntryId: 'model',
    });
  resources.savePreferences({
    expectedRevision: 0,
    contextManagement: false,
    limits: { maxCalls: 20, maxSteps: 20 },
  });
  const policies = new HarnessPolicyAuthority(store, artifacts),
    trials = new EvaluationTrialAuthority(store, artifacts),
    evaluation = new RuntimeEvaluationAuthority(store, artifacts);
  const baseline = policies.publish(BASELINE_POLICY).hash,
    candidate = policies.publish({
      ...BASELINE_POLICY,
      name: 'Evaluation fixture candidate',
      scheduler: 'CONDITIONAL',
    }).hash;
  const tasks: Array<{
    taskId: string;
    runId: string;
    caseId: string;
    policyHash: string;
    mode: 'SINGLE' | 'ULTRA';
    split: 'DEVELOPMENT' | 'CONFIRMATION';
  }> = [];
  const cases: any[] = [];
  for (const value of options.extraArtifacts ?? []) artifacts.put(canonicalJson(value));
  for (const mode of ['SINGLE', 'ULTRA'] as const)
    for (const split of ['DEVELOPMENT', 'CONFIRMATION'] as const) {
      for (
        let group = 0;
        group < (split === 'CONFIRMATION' ? (options.confirmGroups ?? 1) : 1);
        group++
      ) {
        const caseId = mode + '-' + split + '-' + group,
          prompt = 'Return exactly JSON {"value":42}. ' + caseId;
        for (const policyHash of [baseline, candidate]) {
          const taskId = randomUUID();
          store.transaction(() =>
            createAndStartResourceTask(
              engine,
              new NavigationAuthority(store, artifacts, owner),
              {
                requestId: randomUUID(),
                taskId,
                goal: prompt,
                strategy: mode,
                autoReasoning: false,
              },
              new ApprovalAuthority(store, { task: (id) => engine.view(id).task }),
              resources,
            ),
          );
          engine.userStop({
            taskId,
            expectedOwnerEpoch: engine.view(taskId).task.ownerEpoch,
            expectedRunId: store.getRecord<any>('user-state', taskId).runId,
            action: 'INTERRUPT',
          });
          policies.select(taskId, policyHash, true);
          engine.userStart({
            taskId,
            expectedRevision: engine.view(taskId).task.revision,
            maxSteps: 20,
          });
          const runId = store.getRecord<any>('user-state', taskId).runId;
          if (!cases.some((c) => c.id === caseId))
            cases.push({
              id: caseId,
              family: 'exact-and-team',
              independentGroupId: split + '-source-' + group,
              split,
              architecture: mode,
              promptHash: artifacts.put(prompt).hash,
              expectedHash: artifacts.put(canonicalJson({ value: 42 })).hash,
              critical: true,
              graderSpecHash: artifacts.put(canonicalJson(options.grader ?? { kind: 'EXACT_JSON' }))
                .hash,
              resourcesHash: trials.resourceIdentity(taskId, 3),
              initialStateHash: trials.initialState(taskId, true),
            });
          tasks.push({ taskId, runId, caseId, policyHash, mode, split });
        }
      }
    }
  const pack = {
    version: 3,
    id: 'es-fixture',
    purpose: 'MODEL_QUALITY',
    grader: 'CANONICAL_JSON_EXACT_V1',
    resourcesHash: cases[0].resourcesHash,
    cases,
    limits: { calls: options.calls ?? 20, elapsedMs: options.elapsedMs ?? 30000 },
    confirmationDesign: {
      phase: options.confirmation ? 'CONFIRMATION' : 'PILOT',
      primaryMetric: 'ACTUAL_DELIVERY_PASS_RATE',
      population: 'Offline mechanism fixtures',
      independentUnit: 'source fixture',
      repetitions: options.repetitions ?? 1,
      minimumImprovement: 0,
      method: 'PAIRED_INDEPENDENT_GROUP_HOEFFDING_95_V3',
      buildHash: evaluationBuild(artifacts),
      requiredChecks: ['offline-command'],
      expectedDefaultsByArchitecture: { SINGLE: baseline, ULTRA: baseline },
    },
  };
  const packHash = evaluation.pack(pack);
  store.releaseOwner(owner.id, owner.epoch);
  store.close();
  const protocol = await runEvaluationProtocol(dir, {
    cwd: resolve('.'),
    checks: [
      { name: 'offline-command', command: process.execPath, args: ['-e', 'process.exit(0)'] },
    ],
  });
  const prepared = openStore(dir);
  new RuntimeEvaluationAuthority(prepared, artifacts).start({
    id: 'campaign',
    packHash,
    baselineHash: baseline,
    candidateHashes: [candidate],
    protocolHash: protocol.hash,
    maxCalls: options.maxCalls ?? 1000,
    deadline: Date.now() + 600000,
  });
  prepared.close();
  const client = await KernelClient.open(dir);
  const run = async (task: (typeof tasks)[number], overrides: any = {}) => {
    const current = await client.request<any>('control.userTask', { taskId: task.taskId });
    if (current.run?.state === 'PAUSED') {
      const input = {
        taskId: task.taskId,
        runId: task.runId,
        expectedRevision: current.view.task.revision,
      };
      await client.request('control.userResume', {
        id: randomUUID(),
        hash: createHash('sha256').update(canonicalJson(input)).digest('hex'),
        input,
      });
    }
    let workerTurns = 0,
      rootTurns = 0,
      readCandidate = false;
    const answer = task.policyHash === baseline ? (options.baselineAnswer ?? 42) : 42;
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (String(body.input).includes('BEGIN_CLUSTER_PACKET')) {
        workerTurns++;
        if (workerTurns === 1)
          return response(
            proposal('tool', { tool: { name: 'objects.list', arguments: { limit: 8 } } }),
          );
        return response(proposal('candidate', { message: JSON.stringify({ value: 42 }) }));
      }
      rootTurns++;
      if (task.mode === 'SINGLE')
        return response(proposal('candidate', { message: JSON.stringify({ value: answer }) }));
      const q = await client.request<UserClusterView>('control.userCluster', {
        taskId: task.taskId,
      });
      if (!q.scopes.length) {
        const current = await client.request<any>('control.userTask', { taskId: task.taskId });
        return response(
          proposal('cluster', {
            cluster: {
              kind: 'spawn',
              scopeId: 'worker-' + task.taskId,
              roleId: q.plan!.roles[0]!.id,
              packet: {
                goal: 'Use the actual object-list tool, then return 42',
                criterionIds: current.root.acceptanceCriteria.map((c: any) => c.id),
                acceptance: ['Return 42'],
                facts: [],
                obligations: [],
                artifactHashes: [],
              },
              dependencies: [],
            },
          }),
        );
      }
      if (
        !q.scopes.every((s) =>
          ['CANDIDATE', 'FAILED', 'CLOSED', 'CANCELLED', 'BLOCKED'].includes(s.state),
        )
      )
        return response(
          proposal('cluster', {
            cluster: {
              kind: 'wait',
              scopeIds: q.scopes.map((s) => s.id),
              mode: 'all',
              afterSequence: q.eventSequence,
            },
          }),
        );
      const unmerged = q.scopes.find((s) => s.candidate && !s.resolution);
      if (unmerged) {
        if (!readCandidate) {
          readCandidate = true;
          return response(
            proposal('cluster', { cluster: { kind: 'status', scopeIds: [unmerged.id] } }),
          );
        }
        return response(
          proposal('cluster', {
            cluster: {
              kind: 'merge',
              scopeId: unmerged.id,
              candidateArtifactHash: unmerged.candidate!.artifactHash,
              disposition: 'INCLUDE',
              reason: 'Use the read worker result in the actual root delivery',
            },
          }),
        );
      }
      return response(proposal('candidate', { message: JSON.stringify({ value: answer }) }));
    };
    const outcome = await runRuntimeEvaluationTrial(
      client,
      dir,
      {
        experimentId: 'campaign',
        trial: {
          id: 'trial-' + task.taskId,
          experimentId: 'campaign',
          caseId: task.caseId,
          policyHash: task.policyHash,
          taskId: task.taskId,
          runId: task.runId,
          checkpointHash: null,
        },
      },
      {
        credential: () => ({
          apiKey: 'OFFLINE',
          lease: { apiConnectionId: 'offline', credentialGeneration: 1, quotaGroupId: 'offline' },
        }),
        fetch,
        ...overrides,
      },
    );
    return { outcome, workerTurns, rootTurns };
  };
  return { dir, artifacts, client, tasks, baseline, candidate, pack, packHash, protocol, run };
}
