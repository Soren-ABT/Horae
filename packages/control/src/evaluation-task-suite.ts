import { randomUUID } from 'node:crypto';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import {
  EvaluationTaskCardSchema,
  type EvaluationTaskCard,
} from '../../contracts/src/evaluation-tasks.js';
import { type EvaluationPack } from '../../contracts/src/runtime-learning.js';
import { ArtifactStore, openStore } from '../../storage/src/index.js';
import { Engine } from '../../kernel/src/engine.js';
import { ModelResourceAuthority } from '../../kernel/src/model-resources.js';
import { NavigationAuthority } from '../../kernel/src/navigation-state.js';
import { ApprovalAuthority } from '../../kernel/src/approval-state.js';
import { createAndStartResourceTask } from '../../kernel/src/task-resource-open.js';
import { ObjectAuthority } from '../../kernel/src/object-state.js';
import { HarnessPolicyAuthority } from '../../kernel/src/harness-policy.js';
import { EvaluationTrialAuthority } from '../../kernel/src/evaluation-trials.js';
import { RuntimeEvaluationAuthority } from '../../kernel/src/runtime-evaluation.js';
import { evaluationBuild } from '../../kernel/src/evaluation-protocol.js';
import { KernelClient } from '../../kernel/src/index.js';
import { runRuntimeEvaluationTrial } from './evaluation-host.js';

export const BASELINE_RECIPES = {
  CURRENT: {
    architecture: 'ULTRA',
    workers: 0,
    instruction: 'Use the current complete harness; choose actions normally.',
  },
  STRONG_SINGLE: {
    architecture: 'SINGLE',
    workers: 0,
    instruction:
      'Solve continuously in one executor. Use all available tool feedback, recheck and revise within the shared budget; independent attempts are optional, selection costs count.',
  },
  INDEPENDENT_CANDIDATES: {
    architecture: 'ULTRA',
    workers: 2,
    instruction:
      'Dispatch two independent candidate workers with no mutual dependency. Read their actual outputs, then select and merge with the root. Use no gold/oracle. Root selection calls count toward the same total budget.',
  },
  FIXED_ULTRA: {
    architecture: 'ULTRA',
    workers: 2,
    instruction:
      'Use a fixed two-worker topology: one solves the task, the other independently checks the task. Read and merge both actual results. Count all work and root integration.',
  },
  CONDITIONAL_RULES: {
    architecture: 'ULTRA',
    workers: 0,
    instruction:
      'Use obligation rules: read missing input, discriminate conflicting evidence, keep coupled work together and delegate only independent gaps. Complete the root task within the same total budget.',
  },
} as const;
export type BaselineRecipe = keyof typeof BASELINE_RECIPES;
export function normalizeTaskCards(raw: unknown[]): EvaluationTaskCard[] {
  return raw.map((value) => {
    const c = value as Partial<EvaluationTaskCard>;
    return EvaluationTaskCardSchema.parse({
      source: 'Horae authored deterministic mechanism task, 2026-11-06',
      value: 'Complete a verifiable user task with bounded resources',
      split: 'DEVELOPMENT',
      allowedTools: ['objects.list', 'objects.read', 'objects.assess', 'tools.discover'],
      budget: { calls: 24, elapsedMs: 90000 },
      modelBinding: 'CALLER_FROZEN_RESOURCE_SNAPSHOT',
      dualMode: 'SAME_INPUTS_AND_TEAM_BUDGET',
      diagnostics: ['selected output', 'actual object exposure', 'scope/tool receipts'],
      goldIsolation: 'COORDINATOR_ONLY',
      ...c,
    });
  });
}
export interface PreparedSuite {
  experimentId: string;
  packHash: string;
  baselineHash: string;
  candidateHashes: string[];
  tasks: Array<{
    taskId: string;
    runId: string;
    caseId: string;
    policyHash: string;
    recipe: string;
    cardId: string;
    split: string;
    architecture: 'SINGLE' | 'ULTRA';
  }>;
  pack: EvaluationPack;
}
interface PrepareSuiteOptions {
  id: string;
  protocolHash: string;
  mode?: 'DUAL' | 'FIVE_BASELINES';
  maxCalls: number;
  deadline: number;
  baselineHash?: string;
}
/** Caller configures real resources. Preparing cards never looks up credentials or issues a model call. */
export function prepareTaskSuite(
  dataDir: string,
  rawCards: unknown[],
  options: PrepareSuiteOptions,
): PreparedSuite {
  const cards = normalizeTaskCards(rawCards);
  if (
    !cards.some((c) => c.split === 'DEVELOPMENT') ||
    !cards.some((c) => c.split === 'CONFIRMATION')
  )
    throw new HoraeError(
      'EVAL_SPLIT_REQUIRED',
      'Supply separately authored held-out cards as well as development cards',
    );
  const store = openStore(dataDir),
    artifacts = new ArtifactStore(dataDir),
    owner = { id: randomUUID(), epoch: 0 };
  const leaseMs = 60_000;
  try {
    owner.epoch = store.claimOwner(owner.id, Date.now(), leaseMs);
    const previous = store.getRecord<PreparedSuite>('evaluation-suite', options.id);
    if (previous) {
      const cardRef = store.getRecord<{ hash: string }>('evaluation-suite-cards', options.id),
        experiment = store.getRecord<{ maxCalls: number }>('runtime-experiment', options.id);
      if (
        cardRef?.hash !== artifacts.put(canonicalJson(cards)).hash ||
        experiment?.maxCalls !== options.maxCalls ||
        !!previous.pack.baselineRecipes !== (options.mode === 'FIVE_BASELINES')
      )
        throw new HoraeError(
          'EVAL_SUITE_CONFLICT',
          'Use a new campaign identity for changed cards or budgets',
        );
      return previous;
    }
    const engine = new Engine(store, artifacts, owner),
      resources = new ModelResourceAuthority(store, artifacts),
      navigation = new NavigationAuthority(store, artifacts, owner),
      policies = new HarnessPolicyAuthority(store, artifacts),
      trials = new EvaluationTrialAuthority(store, artifacts);
    const current =
      options.baselineHash ??
      policies.baseline(options.mode === 'FIVE_BASELINES' ? 'ULTRA' : 'SINGLE').hash;
    if (
      options.mode !== 'FIVE_BASELINES' &&
      !options.baselineHash &&
      policies.baseline('ULTRA').hash !== current
    )
      throw new HoraeError(
        'EVAL_BASELINE_REQUIRED',
        'Choose an explicit common baseline when SINGLE and ULTRA defaults differ',
      );
    const baseline = policies.get(current).manifest;
    const recipes =
      options.mode === 'FIVE_BASELINES'
        ? (Object.keys(BASELINE_RECIPES) as BaselineRecipe[])
        : (['CURRENT', 'CONDITIONAL_RULES'] as BaselineRecipe[]);
    const hashes = new Map<BaselineRecipe, string>();
    for (const recipe of recipes)
      hashes.set(
        recipe,
        recipe === 'CURRENT'
          ? current
          : policies.publish({
              ...baseline,
              evaluationRecipe: recipe,
              name: 'ES baseline ' + recipe,
              scheduler: recipe === 'CONDITIONAL_RULES' ? 'CONDITIONAL' : 'CRITICAL_PATH',
              architectures:
                options.mode === 'FIVE_BASELINES'
                  ? [BASELINE_RECIPES[recipe].architecture]
                  : ['SINGLE', 'ULTRA'],
              ...('delegation' in baseline && recipe === 'CONDITIONAL_RULES'
                ? {
                    delegation: {
                      ...baseline.delegation,
                      decisions: 'DISCRIMINATION_RULES' as const,
                    },
                  }
                : {}),
            }).hash,
      );
    const tasks: PreparedSuite['tasks'] = [],
      cases: EvaluationPack['cases'] = [],
      arms: Array<{
        arm: string;
        policyHash: string;
        architecture: 'SINGLE' | 'ULTRA';
        resourcesHash: string;
      }> = [];
    for (const card of cards)
      for (const nominal of options.mode === 'FIVE_BASELINES'
        ? (['ULTRA'] as const)
        : (['SINGLE', 'ULTRA'] as const)) {
        const caseId = card.id + '-' + nominal;
        const expectedHash = artifacts.put(canonicalJson(card.expected)).hash;
        let grader: unknown = { kind: 'EXACT_JSON' };
        if (card.expectedFiles)
          grader = {
            kind: 'ALL_OF',
            checks: [
              { kind: 'EXACT_JSON' },
              {
                kind: 'WORKSPACE_STATE',
                exactPaths: false,
                entries: Object.entries(card.expectedFiles).map(([path, text]) => ({
                  path,
                  artifactHash: text === null ? null : artifacts.put(text).hash,
                })),
              },
            ],
          };
        const graderSpecHash = artifacts.put(canonicalJson(grader)).hash;
        for (const recipe of recipes) {
          // Preparation is synchronous, so a timer cannot renew the writer between tasks.
          if (!store.heartbeat(owner.id, owner.epoch, Date.now(), leaseMs))
            throw new Error('STALE_OWNER');
          const architecture =
              options.mode === 'FIVE_BASELINES' ? BASELINE_RECIPES[recipe].architecture : nominal,
            taskId = randomUUID(),
            policyHash = hashes.get(recipe)!;
          let projectId: string | undefined;
          // Frozen workspace snapshots use the same normal project/workspace authorities as user tasks.
          if (card.workspace) {
            const entries = Object.entries(card.workspace)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([path, text]) => ({
                path,
                artifactHash: artifacts.put(text).hash,
                size: Buffer.byteLength(text),
              }));
            const createdAt = '2026-11-06T00:00:00.000Z',
              totalBytes = entries.reduce((n, e) => n + e.size, 0),
              manifest = {
                version: 1,
                kind: 'project-snapshot',
                policyVersion: 'project-readonly-v1',
                createdAt,
                consistency: 'per-file-capture',
                entries,
                totalBytes,
                excludedCount: 0,
                partial: false,
                exclusions: [],
              };
            const summary = {
              id: 'suite-snapshot-' + taskId,
              label: card.id,
              manifestHash: artifacts.put(canonicalJson(manifest)).hash,
              createdAt,
              fileCount: entries.length,
              totalBytes,
              excludedCount: 0,
              partial: false,
              policyVersion: 'project-readonly-v1',
            };
            engine.projectRegister(summary);
            projectId = 'suite-project-' + taskId;
            navigation.projectCreate({
              id: projectId,
              name: card.id,
              roots: [
                {
                  id: 'root',
                  label: card.id,
                  path: 'E:\\Horae\\evaluation-fixture',
                  snapshotId: summary.id,
                },
              ],
              primaryRootId: 'root',
            });
          }
          const { revision: preferencesRevision, ...preferences } = resources.preferences();
          resources.savePreferences({
            ...preferences,
            expectedRevision: preferencesRevision,
            workspaceEdits: !!card.workspace,
            limits: {
              ...preferences.limits,
              maxCalls: card.budget.calls,
              maxSteps: card.budget.calls,
            },
          });
          const goal = card.goal;
          const opened = store.transaction(() =>
            createAndStartResourceTask(
              engine,
              navigation,
              {
                requestId: randomUUID(),
                taskId,
                goal,
                strategy: architecture,
                autoReasoning: false,
                ...(projectId ? { projectId } : {}),
              },
              new ApprovalAuthority(store, { task: (id) => engine.view(id).task }),
              resources,
            ),
          );
          new ObjectAuthority(store, artifacts).index(
            opened.view.task,
            null,
            'suite-input',
            artifacts.put(canonicalJson(card.inputs)).hash,
            'dataset',
            'task-input.json',
          );
          engine.userStop({
            taskId,
            expectedOwnerEpoch: engine.view(taskId).task.ownerEpoch,
            expectedRunId: opened.runId,
            action: 'INTERRUPT',
          });
          policies.select(taskId, policyHash, true);
          engine.userStart({
            taskId,
            expectedRevision: engine.view(taskId).task.revision,
            maxSteps: card.budget.calls,
          });
          const runId = store.getRecord<{ runId: string }>('user-state', taskId)!.runId,
            resourcesHash = trials.resourceIdentity(taskId, 3);
          const existing = cases.find((c) => c.id === caseId);
          if (!existing)
            cases.push({
              id: caseId,
              family: card.domain,
              independentGroupId: card.sourceGroup,
              split: card.split,
              architecture: nominal,
              promptHash: artifacts.put(goal).hash,
              expectedHash,
              graderSpecHash,
              initialStateHash: trials.initialState(taskId, true, 3),
              resourcesHash,
              armResources: { [policyHash]: resourcesHash },
              armArchitectures: { [policyHash]: architecture },
              critical: true,
            });
          else if (existing.initialStateHash !== trials.initialState(taskId, true, 3))
            throw new HoraeError(
              'EVAL_TASK_INPUT_MISMATCH',
              'Arms must receive identical task data',
            );
          else {
            existing.armResources![policyHash] = resourcesHash;
            existing.armArchitectures![policyHash] = architecture;
          }
          if (!arms.some((a) => a.policyHash === policyHash && a.architecture === architecture))
            arms.push({ arm: recipe, policyHash, architecture, resourcesHash });
          tasks.push({
            taskId,
            runId,
            caseId,
            policyHash,
            recipe,
            cardId: card.id,
            split: card.split,
            architecture,
          });
        }
      }
    const hypothesisHash = artifacts.put(
      canonicalJson({
        kind: 'suite-pilot-design-v1',
        cards: cards.map(({ expected, expectedFiles, ...publicCard }) => publicCard),
        recipes: recipes.map((r) => ({ name: r, ...BASELINE_RECIPES[r] })),
        scope: 'Synthetic mechanism pilot; no real-model gain claim',
      }),
    ).hash;
    if (options.mode === 'FIVE_BASELINES')
      for (const c of cases) {
        const original = JSON.parse(artifacts.read(c.graderSpecHash!).toString('utf8'));
        // Per-recipe checks bind at grade time through the frozen policy recipe below.
        c.graderSpecHash = artifacts.put(
          canonicalJson({
            kind: 'ALL_OF',
            checks: [
              ...(original.kind === 'ALL_OF' ? original.checks : [original]),
              { kind: 'EXECUTION_RECIPE', recipe: 'CURRENT' },
            ],
          }),
        ).hash;
      }
    const pack: EvaluationPack = {
      version: 3,
      id: options.id,
      purpose: 'MODEL_QUALITY',
      grader: 'CANONICAL_JSON_EXACT_V1',
      resourcesHash: cases[0]!.resourcesHash!,
      cases,
      limits: {
        calls: Math.max(...cards.map((c) => c.budget.calls)),
        elapsedMs: Math.max(...cards.map((c) => c.budget.elapsedMs)),
      },
      confirmationDesign: {
        phase: 'PILOT',
        primaryMetric: 'ACTUAL_DELIVERY_PASS_RATE',
        population: 'Authored synthetic mechanism tasks',
        independentUnit: 'Declared original task source, variants share a group',
        repetitions: 1,
        minimumImprovement: 0,
        method: 'PAIRED_INDEPENDENT_GROUP_HOEFFDING_95_V3',
        buildHash: evaluationBuild(artifacts),
        requiredChecks: ['suite-preflight'],
        expectedDefaultsByArchitecture: {
          SINGLE: policies.baseline('SINGLE').hash,
          ULTRA: policies.baseline('ULTRA').hash,
        },
      },
      ...(options.mode === 'FIVE_BASELINES'
        ? { baselineRecipes: arms as NonNullable<EvaluationPack['baselineRecipes']> }
        : {
            harnessComparison: {
              version: 1,
              phase: 'PILOT',
              axis: 'ACTION_SELECTION',
              hypothesisHash,
              armBindings: arms,
              pilotReceiptHashes: [],
            },
          }),
    };
    const evaluation = new RuntimeEvaluationAuthority(store, artifacts),
      packHash = evaluation.pack(pack),
      baselineHash = hashes.get('CURRENT')!,
      candidateHashes = recipes.filter((r) => r !== 'CURRENT').map((r) => hashes.get(r)!);
    evaluation.start({
      id: options.id,
      packHash,
      baselineHash,
      candidateHashes,
      protocolHash: options.protocolHash,
      maxCalls: options.maxCalls,
      deadline: options.deadline,
    });
    const result = {
      experimentId: options.id,
      packHash,
      baselineHash,
      candidateHashes,
      tasks,
      pack,
    };
    store.putRecord('evaluation-suite', options.id, result);
    store.putRecord('evaluation-suite-cards', options.id, {
      hash: artifacts.put(canonicalJson(cards)).hash,
    });
    return result;
  } finally {
    try {
      if (owner.epoch) store.releaseOwner(owner.id, owner.epoch);
    } finally {
      store.close();
    }
  }
}
export async function runTaskSuite(
  client: KernelClient,
  dataDir: string,
  suite: PreparedSuite,
  execution: Parameters<typeof runRuntimeEvaluationTrial>[3],
) {
  const outcomes = [];
  for (const split of ['DEVELOPMENT', 'CONFIRMATION']) {
    for (const task of suite.tasks.filter((t) => t.split === split)) {
      const current = await client.request<import('../../contracts/src/user-task.js').UserTaskView>(
        'control.userTask',
        { taskId: task.taskId, limit: 1 },
      );
      if (current.run?.state === 'PAUSED') {
        const input = {
          taskId: task.taskId,
          runId: task.runId,
          expectedRevision: current.view.task.revision,
        };
        const hash = (await client.putArtifact(canonicalJson(input))).hash;
        await client.request('control.userResume', { id: randomUUID(), hash, input });
      }
      outcomes.push(
        await runRuntimeEvaluationTrial(
          client,
          dataDir,
          {
            experimentId: suite.experimentId,
            trial: {
              id: 'suite-trial-' + task.taskId,
              experimentId: suite.experimentId,
              caseId: task.caseId,
              policyHash: task.policyHash,
              taskId: task.taskId,
              runId: task.runId,
              checkpointHash: null,
            },
          },
          execution,
        ),
      );
    }
    if (outcomes.some((o) => o.status === 'PENDING'))
      return {
        outcomes,
        result: null,
        phase: split,
        pending: outcomes.filter((o) => o.status === 'PENDING').map((o) => o.trialId),
      };
    if (split === 'DEVELOPMENT')
      await client.request('evaluation.select', {
        id: suite.experimentId,
        candidateHash: suite.candidateHashes.at(-1)!,
      });
  }
  return { outcomes, result: await client.request('evaluation.finish', suite.experimentId) };
}
