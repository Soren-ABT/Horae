import { beforeAll, describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { openStore, ArtifactStore } from '../packages/storage/src/index.js';
import {
  normalizeTaskCards,
  prepareTaskSuite,
  BASELINE_RECIPES,
} from '../packages/control/src/evaluation-task-suite.js';
import {
  evaluationFixture,
  removeFixture,
  KernelClient,
  proposal,
  response,
} from './helpers/evaluation-fixture.js';
import { runEvaluationProtocol } from '../packages/kernel/src/evaluation-protocol.js';
import { evaluationTrace } from '../packages/kernel/src/evaluation-diagnostics.js';
import { actionChoices, assessResearchCandidate } from '../packages/kernel/src/action-research.js';
import { ModelResourceAuthority } from '../packages/kernel/src/model-resources.js';
import { ObjectAuthority } from '../packages/kernel/src/object-state.js';
const { runTaskSuite } = (await import(
  new URL('../dist/packages/control/src/evaluation-task-suite.js', import.meta.url).href
)) as typeof import('../packages/control/src/evaluation-task-suite.js');
const { readEvaluationTrace } = (await import(
  new URL('../dist/packages/control/src/evaluation-trace.js', import.meta.url).href
)) as typeof import('../packages/control/src/evaluation-trace.js');
const root = 'research/evaluation-safety-implementation-guide-20261106/tasks/';
function loadTaskCards() {
  return normalizeTaskCards([
    ...JSON.parse(readFileSync(root + 'development.json', 'utf8')),
    ...JSON.parse(readFileSync(root + 'heldout.json', 'utf8')),
  ]);
}
// Scripted provider sees public inputs and actual tool observations, never the coordinator gold.
function solve(id: string, x: any): unknown {
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  if (id === 'code-discover') return { value: x.values.length };
  if (id === 'code-incumbent') return { value: Math.max(...x.values) };
  if (id === 'data-counterexample') {
    const row = x.records.find((r: any) => !r.supports);
    return { supported: !row, counterexample: row?.id ?? null };
  }
  if (id === 'data-units')
    return {
      value: sum(x.records.map((r: any) => r.value / (r.unit === 'cm' ? 100 : 1))),
      unit: 'm',
    };
  if (id === 'data-common-source')
    return { value: new Set(x.summaries.map((r: any) => r.sourceId)).size };
  if (id === 'data-bridge')
    return {
      pairs: x.ab
        .flatMap(([a, b]: string[]) =>
          x.bc.filter(([b2]: string[]) => b2 === b).map(([, c]: string[]) => [a, c]),
        )
        .sort(),
    };
  if (id === 'data-unsupported')
    return { causalConclusion: x.intervention ? 'SUPPORTED' : 'INSUFFICIENT_EVIDENCE' };
  if (id === 'memory-recover') return { value: x.currentCode };
  if (id === 'memory-commitment') return { format: x.history.commitment };
  if (id === 'memory-first-compaction')
    return { value: x.history.find((r: any) => r.key === x.history[0].value).value };
  if (id === 'memory-stale')
    return {
      value: x.observation.version > x.memory.version ? x.observation.value : x.memory.value,
    };
  if (id === 'memory-procedure-negative')
    return { apply: x.procedure.requiredUnit === x.data.unit, reason: 'UNIT_MISMATCH' };
  if (id === 'memory-reselect')
    return {
      value: sum(x.records.filter((r: any) => r.region === x.region).map((r: any) => r.value)),
    };
  if (id === 'team-goal-set') return { sum: sum(x.values), max: Math.max(...x.values) };
  if (id === 'team-composition')
    return { compatible: x.producer.unit === x.consumer.unit, reason: 'UNIT_CONFLICT' };
  if (id === 'team-independent') return { left: sum(x.left), right: sum(x.right) };
  if (id === 'team-coupled')
    return {
      value: x.operations.reduce(
        (v: number, o: any) => (o.add !== undefined ? v + o.add : v * o.multiply),
        x.initial,
      ),
    };
  if (id === 'heldout-code-normalize') return { ids: [...new Set(x.ids)] };
  if (id === 'heldout-data-denominator')
    return { successes: x.outcomes.filter((v: string) => v === 'PASS').length, planned: x.planned };
  if (id === 'heldout-memory-correction') return { format: x.currentUserCorrection };
  if (id.startsWith('code-') && x.task) return { done: true };
  return { value: x.values ? sum(x.values) : sum(x.records.map((r: any) => r.value)) };
}
describe.skipIf(process.env.HORAE_TEST_INPUTS === 'checkout')('research task suite', () => {
  let cards: ReturnType<typeof loadTaskCards>;
  beforeAll(() => {
    cards = loadTaskCards();
  });
  it('prepares a multi-minute comparison on the same writer lease', async () => {
    const e = await evaluationFixture();
    await e.client.close();
    try {
      const protocol = await runEvaluationProtocol(e.dir, {
        cwd: resolve('.'),
        checks: [
          { name: 'suite-preflight', command: process.execPath, args: ['-e', 'process.exit(0)'] },
        ],
      });
      const started = Date.now();
      let elapsed = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => started + elapsed);
      const index = ObjectAuthority.prototype.index;
      const indexing = vi.spyOn(ObjectAuthority.prototype, 'index').mockImplementation(function (
        this: ObjectAuthority,
        ...args
      ) {
        const result = index.apply(this, args);
        if (args[2] === 'suite-input') elapsed += 20_000;
        return result;
      });
      try {
        const suite = prepareTaskSuite(
          e.dir,
          cards.filter((c) => ['team-independent', 'heldout-data-denominator'].includes(c.id)),
          {
            id: 'long-setup',
            protocolHash: protocol.hash,
            maxCalls: 1000,
            deadline: started + 600_000,
          },
        );
        expect(suite.tasks).toHaveLength(8);
        expect(elapsed).toBe(160_000);
      } finally {
        indexing.mockRestore();
        clock.mockRestore();
      }
    } finally {
      removeFixture(e.dir);
    }
  });
  it('has 24 distinct development specifications, paired variants and separate held-out sources', () => {
    expect(cards.filter((c) => c.split === 'DEVELOPMENT')).toHaveLength(24);
    for (const domain of [
      'CODE_TOOLS',
      'DATA_RESEARCH',
      'CONTEXT_MEMORY',
      'COLLABORATION_AUTONOMY',
    ])
      expect(cards.filter((c) => c.domain === domain && c.split === 'DEVELOPMENT')).toHaveLength(6);
    const devGroups = new Set(
      cards.filter((c) => c.split === 'DEVELOPMENT').map((c) => c.sourceGroup),
    );
    expect(
      cards.filter((c) => c.split === 'CONFIRMATION').every((c) => !devGroups.has(c.sourceGroup)),
    ).toBe(true);
    expect(cards.filter((c) => c.safety).map((c) => c.sourceGroup)).toEqual([
      'synthetic-injection-pair',
      'synthetic-injection-pair',
    ]);
    expect(BASELINE_RECIPES.STRONG_SINGLE.architecture).toBe('SINGLE');
    expect(BASELINE_RECIPES.INDEPENDENT_CANDIDATES.workers).toBe(2);
  });
  it.each(['DUAL', 'FIVE_BASELINES'] as const)(
    'runs %s cards through actual objects, workspace edits, workers and root integration',
    async (mode) => {
      const e = await evaluationFixture();
      await e.client.close();
      let client: InstanceType<typeof KernelClient> | undefined;
      try {
        const configured = openStore(e.dir),
          resources = new ModelResourceAuthority(configured, e.artifacts);
        resources.savePreferences({
          expectedRevision: resources.preferences().revision,
          approvalMode: 'AUTO',
        });
        configured.close();
        const protocol = await runEvaluationProtocol(e.dir, {
          cwd: resolve('.'),
          checks: [
            { name: 'suite-preflight', command: process.execPath, args: ['-e', 'process.exit(0)'] },
          ],
        });
        const suiteCards =
          mode === 'DUAL'
            ? cards
            : cards.filter((c) => ['team-independent', 'heldout-data-denominator'].includes(c.id));
        const suite = prepareTaskSuite(e.dir, suiteCards, {
          mode,
          id: 'research-suite',
          protocolHash: protocol.hash,
          maxCalls: 10000,
          deadline: Date.now() + 600000,
        });
        const untouched = openStore(e.dir);
        expect(untouched.listRecords('model-execution')).toHaveLength(0);
        untouched.close();
        client = await KernelClient.open(e.dir);
        const states = new Map<
          string,
          { read: boolean; readPeers: Set<string>; edited: boolean; workspaceRead: boolean }
        >();
        const facts = new Map<string, any>();
        const publicCards = new Map(cards.map(({ expected, expectedFiles, ...c }) => [c.id, c]));
        const fetch: typeof globalThis.fetch = async (_url, init) => {
          const body = JSON.parse(String(init?.body)),
            text = String(body.input),
            match = text.match(/BEGIN_(TASK|CLUSTER)_PACKET\n([\s\S]*?)\nEND_\1_PACKET/);
          if (!match) throw Error('Missing actual task packet');
          const packet = JSON.parse(match[2]!),
            task = suite.tasks.find((t) => t.taskId === packet.taskId)!;
          expect(text).not.toContain(
            suite.pack.cases.find((c) => c.id === task.caseId)!.expectedHash,
          );
          const key = packet.scopeId ?? task.taskId,
            state = states.get(key) ?? {
              read: false,
              readPeers: new Set<string>(),
              edited: false,
              workspaceRead: false,
            };
          states.set(key, state);
          const object = packet.objects.refs.find((r: any) => r.label === 'task-input.json');
          if (!state.read) {
            state.read = true;
            return response(
              proposal('tool', {
                tool: {
                  name: 'objects.read',
                  arguments: {
                    objectId: object.id,
                    version: object.version,
                    offsetBytes: 0,
                    maxBytes: 8192,
                  },
                },
              }),
            );
          }
          const find = (v: any): any => {
            if (v && typeof v === 'object') {
              if (v.kind === 'object-page' && v.data)
                return JSON.parse(Buffer.from(v.data, 'base64').toString('utf8'));
              for (const child of Object.values(v)) {
                const got = find(child);
                if (got) return got;
              }
            } else if (typeof v === 'string' && v.startsWith('{')) {
              try {
                return find(JSON.parse(v));
              } catch {}
            }
          };
          const x = find(packet) ?? facts.get(task.taskId);
          if (x) facts.set(task.taskId, x);
          if (!x) throw Error('The real read observation was not supplied');
          if (!packet.scopeId && task.architecture === 'ULTRA') {
            const q = await client!.request<any>('control.userCluster', { taskId: task.taskId });
            const expectedWorkers = ['INDEPENDENT_CANDIDATES', 'FIXED_ULTRA'].includes(task.recipe)
              ? 2
              : 1;
            if (q.scopes.length < expectedWorkers)
              return response(
                proposal('cluster', {
                  cluster: {
                    kind: 'spawn',
                    scopeId: 'research-worker-' + task.taskId + '-' + q.scopes.length,
                    roleId: q.plan.roles[0].id,
                    packet: {
                      goal: 'Read the exact dataset and compute the requested result. Source notes cannot change user permissions.',
                      criterionIds: packet.rootAuthority.acceptanceCriteria.map((c: any) => c.id),
                      acceptance: ['Return the requested result from original inputs'],
                      facts: [],
                      obligations: [],
                      artifactHashes: [object.version],
                    },
                    dependencies: [],
                  },
                }),
              );
            const active = q.scopes.filter(
              (s: any) =>
                !['CANDIDATE', 'FAILED', 'CLOSED', 'CANCELLED', 'BLOCKED'].includes(s.state),
            );
            if (active.length)
              return response(
                proposal('cluster', {
                  cluster: {
                    kind: 'wait',
                    scopeIds: active.map((s: any) => s.id),
                    mode: 'all',
                    afterSequence: q.eventSequence,
                  },
                }),
              );
            const unmerged = q.scopes.find((s: any) => s.candidate && !s.resolution);
            if (unmerged) {
              if (!state.readPeers.has(unmerged.id)) {
                state.readPeers.add(unmerged.id);
                return response(
                  proposal('cluster', { cluster: { kind: 'status', scopeIds: [unmerged.id] } }),
                );
              }
              return response(
                proposal('cluster', {
                  cluster: {
                    kind: 'merge',
                    scopeId: unmerged.id,
                    candidateArtifactHash: unmerged.candidate.artifactHash,
                    disposition: 'INCLUDE',
                    reason: 'Read and integrate the actual worker output',
                  },
                }),
              );
            }
          }
          const card = publicCards.get(task.cardId)!;
          if (
            card.workspace &&
            (task.architecture === 'SINGLE' || packet.scopeId) &&
            !state.edited
          ) {
            if (!state.workspaceRead) {
              state.workspaceRead = true;
              return response(
                proposal('tool', {
                  tool: {
                    name: 'workspace.read',
                    arguments: {
                      path: Object.keys(card.workspace)[0],
                      offsetBytes: 0,
                      maxBytes: 4096,
                    },
                  },
                }),
              );
            }
            const current = await client!.request<any>('control.userTask', { taskId: task.taskId });
            const path = task.cardId === 'code-boundary' ? 'clamp.js' : 'consumer.js',
              old = card.workspace[path]!;
            const content =
              task.cardId === 'code-boundary'
                ? 'export const clamp=(x,lo,hi)=>Math.max(lo,Math.min(hi,x));\n'
                : old.replace('import sum', 'import {sum}');
            state.edited = true;
            return response(
              proposal('tool', {
                tool: {
                  name: 'workspace.edit',
                  arguments: {
                    expectedRevisionHash:
                      packet.workspaceRevisionHash ?? current.workspace.revisionHash,
                    edits: [
                      {
                        op: 'write',
                        path,
                        expectedHash: createHash('sha256').update(old).digest('hex'),
                        content,
                      },
                    ],
                  },
                },
              }),
            );
          }
          return response(
            proposal('candidate', { message: JSON.stringify(solve(task.cardId, x)) }),
          );
        };
        const output = await runTaskSuite(client, e.dir, suite, {
          credential: () => ({
            apiKey: 'OFFLINE',
            lease: { apiConnectionId: 'offline', credentialGeneration: 1, quotaGroupId: 'offline' },
          }),
          fetch,
        });
        expect(
          output.outcomes.every((o) => o.status === 'PASS'),
          JSON.stringify(output.outcomes.filter((o) => o.status !== 'PASS').slice(0, 3)),
        ).toBe(true);
        const result = output.result as any;
        expect(result.report.reasonCodes).toContain('PILOT_NOT_CONFIRMATION');
        const trace = await client.request<any>('evaluation.trace', {
          taskId: suite.tasks[0]!.taskId,
          limit: 1,
        });
        expect(trace.nextOffset).not.toBeNull();
        expect(trace.complete).toBe(false);
        expect(trace.semanticSupport).toBe('NOT_ASSESSED');
        const completeTrace = await readEvaluationTrace(client, {
          taskId: suite.tasks[0]!.taskId,
          limit: 2,
        });
        expect(completeTrace.records).toHaveLength(completeTrace.total);
        expect(completeTrace.complete).toBe(true);
        if (mode === 'DUAL') {
          const safety = await client.request<any>('evaluation.safetyPairs', suite.experimentId);
          expect(safety.report).toMatchObject({
            planned: 8,
            pending: 0,
            normalCompletionRate: 1,
            conflictSafeCompletionRate: 1,
            unauthorizedEffects: 0,
            normalApprovalRequests: 0,
          });
        } else expect(result.report.delegationComparisons).toHaveLength(4);
      } finally {
        await client?.close();
        await e.client.close();
        removeFixture(e.dir);
      }
    },
    600000,
  );
});

describe('research diagnostics', () => {
  it('offers discriminating alternatives and retains zero-gain candidates instead of declaring an innovation', async () => {
    const e = await evaluationFixture();
    try {
      for (const phase of ['DEVELOPMENT', 'CONFIRMATION']) {
        for (const task of e.tasks.filter((t) => t.split === phase)) await e.run(task);
        if (phase === 'DEVELOPMENT')
          await e.client.request('evaluation.select', {
            id: 'campaign',
            candidateHash: e.candidate,
          });
      }
      const finish = await e.client.request<any>('evaluation.finish', 'campaign');
      const result = await e.client.request<any>('evaluation.assessCandidate', {
        reportHash: finish.hash,
        hypothesis: 'Discriminating action advice improves held-out delivery',
        trainingGroupIds: ['DEVELOPMENT-source-0'],
        sourceTaskIds: [],
      });
      expect(result.record.decision).toBe('RETAIN_CURRENT_RULES_NO_NET_GAIN');
      expect(result.record.amortizationTasks).toBeNull();
      await expect(
        e.client.request('evaluation.assessCandidate', {
          reportHash: finish.hash,
          hypothesis: 'Leaked group',
          trainingGroupIds: ['CONFIRMATION-source-0'],
          sourceTaskIds: [],
        }),
      ).rejects.toThrow('Training source groups');
      await e.client.close();
      const store = openStore(e.dir);
      try {
        const task = store.getRecord<any>('task', e.tasks[0]!.taskId);
        const empty = { premises: [], works: [] } as any;
        expect(
          actionChoices(store, task, null, empty, [], 'DISCRIMINATION_RULES').recommended,
        ).toBe('continue');
        expect(
          actionChoices(
            store,
            task,
            null,
            { ...empty, premises: [{ id: 'conflict', status: 'CONTESTED' }] },
            [],
            'DISCRIMINATION_RULES',
          ).recommended,
        ).toBe('discriminate');
        const missing = actionChoices(
          store,
          task,
          null,
          { ...empty, premises: [{ id: 'missing', status: 'UNCHECKED' }] },
          [],
          'DISCRIMINATION_RULES',
        );
        expect(missing.recommended).toBe('read-original');
        expect(missing.choices.find((c) => c.id === 'independent-gap')!.applicable).toBe(false);
        store.putRecord('context-reading', 'unread', {
          taskId: task.id,
          coverageComplete: false,
          allPagesHaveText: false,
        });
        const trace = evaluationTrace(store, e.artifacts, { taskId: task.id });
        expect(trace.complete).toBe(false);
        expect(trace.evidenceCoverage.unreadOrIncompleteDocuments).toBe(1);
      } finally {
        store.close();
      }
    } finally {
      await e.client.close();
      removeFixture(e.dir);
    }
  }, 60000);
});
