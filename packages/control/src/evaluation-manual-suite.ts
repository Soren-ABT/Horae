import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { EvaluationPack } from '../../contracts/src/runtime-learning.js';
import type { EvaluationManual } from '../../contracts/src/evaluation-agent-md.js';
import { DomainModeSchema } from '../../contracts/src/modes.js';
import { ArtifactStore, openStore } from '../../storage/src/index.js';
import { Engine } from '../../kernel/src/engine.js';
import { ModelResourceAuthority } from '../../kernel/src/model-resources.js';
import { NavigationAuthority } from '../../kernel/src/navigation-state.js';
import { ApprovalAuthority } from '../../kernel/src/approval-state.js';
import { prepareResourceTask } from '../../kernel/src/task-resource-open.js';
import { HarnessPolicyAuthority } from '../../kernel/src/harness-policy.js';
import { EvaluationTrialAuthority } from '../../kernel/src/evaluation-trials.js';
import { RuntimeEvaluationAuthority } from '../../kernel/src/runtime-evaluation.js';
import { evaluationBuild } from '../../kernel/src/evaluation-protocol.js';
import { withEvaluationManual } from '../../kernel/src/evaluation-agent-md.js';
import type { PreparedSuite } from './evaluation-task-suite.js';

const id = z.string().trim().min(1).max(120);
const cardsSchema = z
  .array(
    z.strictObject({
      id,
      group: id,
      split: z.enum(['DEVELOPMENT', 'CONFIRMATION']),
      mode: DomainModeSchema,
      goal: z.string().trim().min(1).max(32768),
      expected: z.json(),
    }),
  )
  .min(2)
  .max(1000)
  .refine((cards) => new Set(cards.map((c) => c.id)).size === cards.length, 'Use unique card IDs')
  .refine(
    (cards) => new Set(cards.map((c) => c.split)).size === 2,
    'Include both development and confirmation cards',
  );
export interface ManualSuiteOptions {
  id: string;
  modelEntryId: string;
  protocolHash: string;
  current: { builtin: string; personal?: string };
  candidate: { builtin: string; personal?: string };
  callsPerTask: number;
  elapsedMs: number;
  deadline: number;
}

/** A pilot uses a dedicated resource directory. Only explicit experimental sources
 * enter the trial. It never reads the user's AgentMD profile or updates preferences. */
export function prepareManualSuite(
  dataDir: string,
  raw: unknown,
  options: ManualSuiteOptions,
): PreparedSuite {
  const cards = cardsSchema.parse(raw);
  id.parse(options.id);
  id.parse(options.modelEntryId);
  z.int().positive().max(200).parse(options.callsPerTask);
  z.int().positive().parse(options.elapsedMs);
  const store = openStore(dataDir),
    artifacts = new ArtifactStore(dataDir);
  const owner = { id: randomUUID(), epoch: 0 };
  try {
    owner.epoch = store.claimOwner(owner.id, Date.now(), 120000);
    if (store.getRecord('runtime-experiment', options.id)) {
      throw new HoraeError('EVAL_SUITE_CONFLICT', 'Use a new ID for a fresh AgentMD comparison');
    }
    const policies = new HarnessPolicyAuthority(store, artifacts);
    const baseline = policies.baseline('SINGLE');
    const manual = (x: ManualSuiteOptions['current']): EvaluationManual => [
      { origin: 'builtin', name: 'Horae AGENTS.md', hash: artifacts.put(x.builtin).hash },
      ...(x.personal === undefined
        ? []
        : [
            { origin: 'personal' as const, name: 'Personal', hash: artifacts.put(x.personal).hash },
          ]),
    ];
    const current = manual(options.current),
      candidate = manual(options.candidate);
    if (canonicalJson(current) === canonicalJson(candidate))
      throw new HoraeError('EVAL_NO_TREATMENT', 'AgentMD arms are identical');
    const buildHash = evaluationBuild(artifacts);
    const engine = new Engine(store, artifacts, owner);
    const navigation = new NavigationAuthority(store, artifacts, owner);
    const resources = new ModelResourceAuthority(store, artifacts);
    const trials = new EvaluationTrialAuthority(store, artifacts);
    const experiment = new RuntimeEvaluationAuthority(store, artifacts);
    return store.transaction(() => {
      const arms = [
        { arm: 'current', agentMd: current, policyHash: baseline.hash },
        {
          arm: 'candidate',
          agentMd: candidate,
          policyHash: policies.publish({
            ...baseline.manifest,
            name: 'AgentMD ' + candidate.map((s) => s.hash.slice(0, 24)).join(' '),
          }).hash,
        },
      ];
      const cases: EvaluationPack['cases'] = [],
        tasks: PreparedSuite['tasks'] = [];
      const graderSpecHash = artifacts.put(canonicalJson({ kind: 'EXACT_JSON' })).hash;
      const architecture = 'SINGLE' as const;
      for (const [index, card] of cards.entries()) {
        // Alternate first arm, keeping each pair on the same immutable resource snapshot.
        for (const arm of index % 2 ? [...arms].reverse() : arms) {
          const taskId = randomUUID();
          const snapshot = resources.freezeTask(taskId, undefined, {
            strategy: architecture,
            pinnedModelEntryId: options.modelEntryId,
            autoReasoning: false,
            extraReview: false,
            reasoning: { mode: 'MANUAL', maxDiscussionRounds: 2 },
            contextManagement: false,
            workspaceEdits: false,
            memoryProjectIds: [],
            limits: {
              ...resources.preferences().limits,
              maxCalls: options.callsPerTask,
              maxSteps: options.callsPerTask,
            },
          });
          if (
            !snapshot.pools
              .find((p) => p.role === snapshot.preferences.executorPool)
              ?.members.some((m) => m.modelEntryId === options.modelEntryId)
          )
            throw new HoraeError(
              'EVAL_MODEL_REQUIRED',
              'Choose a configured and available model by entry ID',
            );
          const { view, maxSteps } = prepareResourceTask(
            engine,
            navigation,
            {
              requestId: randomUUID(),
              taskId,
              goal: card.goal,
              mode: card.mode,
              strategy: architecture,
              autoReasoning: false,
              pinnedModelEntryId: options.modelEntryId,
            },
            new ApprovalAuthority(store, { task: (x) => engine.view(x).task }),
            resources,
          );
          policies.select(taskId, arm.policyHash, true);
          withEvaluationManual(store, taskId, arm.agentMd, () =>
            engine.userStart({ taskId, expectedRevision: view.task.revision, maxSteps }),
          );
          const runId = store.getRecord<{ runId: string }>('user-state', taskId)!.runId;
          const resourcesHash = trials.resourceIdentity(taskId, 3);
          const initialStateHash = trials.initialState(taskId, true, 3);
          const existing = cases.find((c) => c.id === card.id);
          if (!existing)
            cases.push({
              id: card.id,
              family: card.group,
              independentGroupId: card.group,
              split: card.split,
              critical: true,
              architecture,
              agentMdMode: card.mode,
              initialStateHash,
              resourcesHash,
              promptHash: artifacts.put(card.goal).hash,
              expectedHash: artifacts.put(canonicalJson(card.expected)).hash,
              graderSpecHash,
            });
          else if (
            existing.resourcesHash !== resourcesHash ||
            existing.initialStateHash !== initialStateHash
          )
            throw new HoraeError(
              'EVAL_TASK_INPUT_MISMATCH',
              'AgentMD arms must share a model, budget and initial state',
            );
          tasks.push({
            taskId,
            runId,
            caseId: card.id,
            cardId: card.id,
            recipe: arm.arm,
            policyHash: arm.policyHash,
            split: card.split,
            architecture,
          });
        }
      }
      return startPilot({ cases, tasks, arms, artifacts, store, options, experiment, buildHash });
    });
  } finally {
    if (owner.epoch) store.releaseOwner(owner.id, owner.epoch);
    store.close();
    artifacts.close();
  }
}

function startPilot({
  cases,
  tasks,
  arms,
  artifacts,
  store,
  options,
  experiment,
  buildHash,
}: {
  cases: EvaluationPack['cases'];
  tasks: PreparedSuite['tasks'];
  arms: Array<{ policyHash: string; agentMd: EvaluationManual; arm: string }>;
  artifacts: ArtifactStore;
  store: ReturnType<typeof openStore>;
  options: ManualSuiteOptions;
  experiment: RuntimeEvaluationAuthority;
  buildHash: string;
}) {
  const architecture = 'SINGLE' as const;
  const resourcesHash = cases[0]!.resourcesHash!;
  if (cases.some((c) => c.resourcesHash !== resourcesHash))
    throw new Error('Frozen model changed during preparation');
  const pack: EvaluationPack = {
    id: options.id,
    version: 3,
    purpose: 'MODEL_QUALITY',
    grader: 'CANONICAL_JSON_EXACT_V1',
    resourcesHash,
    cases,
    limits: { calls: options.callsPerTask, elapsedMs: options.elapsedMs },
    confirmationDesign: {
      phase: 'PILOT',
      primaryMetric: 'ACTUAL_DELIVERY_PASS_RATE',
      population: 'AgentMD pilot cards',
      independentUnit: 'Source group, including matched negative controls',
      repetitions: 1,
      minimumImprovement: 0,
      method: 'PAIRED_INDEPENDENT_GROUP_HOEFFDING_95_V3',
      buildHash,
      requiredChecks: ['suite-preflight'],
      expectedDefaultsByArchitecture: { SINGLE: arms[0]!.policyHash },
    },
    harnessComparison: {
      version: 1,
      axis: 'AGENT_MD',
      phase: 'PILOT',
      pilotReceiptHashes: [],
      hypothesisHash: artifacts.put(
        canonicalJson({ kind: 'agent-md-pilot-v1', modelEntryId: options.modelEntryId, arms }),
      ).hash,
      armBindings: arms.map((a) => ({ ...a, resourcesHash, architecture })),
    },
  };
  const packHash = experiment.pack(pack);
  const frozen = {
    packHash,
    baselineHash: arms[0]!.policyHash,
    candidateHashes: [arms[1]!.policyHash],
  };
  experiment.start({
    ...frozen,
    id: options.id,
    maxCalls: tasks.length * options.callsPerTask,
    deadline: options.deadline,
    protocolHash: options.protocolHash,
  });
  const suite = { ...frozen, experimentId: options.id, tasks, pack };
  store.putRecord('evaluation-suite', options.id, suite);
  return suite;
}
