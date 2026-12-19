import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ModelResourceAuthority } from '../packages/kernel/src/model-resources.js';
import {
  evaluationFixture,
  KernelClient,
  proposal,
  removeFixture,
  response,
} from './helpers/evaluation-fixture.js';
import {
  prepareManualSuite,
  type ManualSuiteOptions,
} from '../packages/control/src/evaluation-manual-suite.js';
import {
  EvaluationPackSchema,
  type EvaluationReport,
} from '../packages/contracts/src/runtime-learning.js';
import { openStore } from '../packages/storage/src/index.js';
import { RuntimeEvaluationAuthority } from '../packages/kernel/src/runtime-evaluation.js';
import { requireTrialManual } from '../packages/kernel/src/evaluation-agent-md.js';
import {
  TrialReceipt,
  Report,
} from '../packages/kernel/src/retention-execution-evaluation-schemas.js';
import { trialReceiptReferences } from '../packages/kernel/src/retention-execution-evaluation-references.js';
import type { EvaluationTrialReceipt } from '../packages/kernel/src/evaluation-trials.js';
const { runTaskSuite } = (await import(
  new URL('../dist/packages/control/src/evaluation-task-suite.js', import.meta.url).href
)) as typeof import('../packages/control/src/evaluation-task-suite.js');
const cards = [
  {
    id: 'public',
    group: 'd',
    mode: 'general',
    split: 'DEVELOPMENT',
    goal: 'Return JSON {"n": 3+4}',
    expected: { n: 7 },
  },
  {
    id: 'other',
    group: 'c',
    mode: 'research',
    split: 'CONFIRMATION',
    goal: 'Return JSON {"n": 5+2}',
    expected: { n: 7 },
  },
];
function options(protocolHash: string): ManualSuiteOptions {
  return {
    id: 'agent-md-eval',
    deadline: Date.now() + 120_000,
    modelEntryId: 'model',
    current: { builtin: 'BASE_MANUAL', personal: 'Use plain JSON' },
    candidate: { builtin: 'CHANGED_MANUAL', personal: 'Use plain JSON' },
    callsPerTask: 4,
    elapsedMs: 30_000,
    protocolHash,
  };
}
describe('AgentMD paired evaluation', () => {
  it('freezes the full public pilot and rejects single-split or overlapping task groups', async () => {
    const e = await evaluationFixture();
    await e.client.close();
    try {
      const setup = options(e.protocol.hash);
      const inputs = JSON.parse(readFileSync('evals/agent-md/quality.json', 'utf8'));
      expect(() => prepareManualSuite(e.dir, [cards[0], cards[0]], setup)).toThrow(
        'both development',
      );
      expect(() =>
        prepareManualSuite(e.dir, [cards[0], { ...cards[1], id: cards[0]!.id }], setup),
      ).toThrow('unique card IDs');
      expect(() =>
        prepareManualSuite(e.dir, [cards[0], { ...cards[1], group: cards[0]!.group }], setup),
      ).toThrow('must not cross');
      expect(() =>
        prepareManualSuite(e.dir, [cards[0], { ...cards[1], mode: 'reasoning' }], setup),
      ).toThrow('Invalid option');
      const suite = prepareManualSuite(e.dir, inputs, setup);
      expect(suite.tasks).toHaveLength(2 * inputs.length);
      expect(new Set(suite.pack.cases.map((c) => c.agentMdMode))).toEqual(
        new Set(['coding', 'research', 'general']),
      );
    } finally {
      removeFixture(e.dir);
    }
  }, 60_000);
  it('compares the language fixtures on two distinct pinned models through the CLI using only local responses', async () => {
    const e = await evaluationFixture();
    await e.client.close();
    try {
      const store = openStore(e.dir);
      try {
        const resources = new ModelResourceAuthority(store, e.artifacts);
        resources.saveModel({
          id: 'other-model',
          apiConnectionId: 'offline',
          model: 'offline-eval-b',
          maxOutputTokens: 1000,
          parameters: {},
          capabilities: { contextTokens: 262144, structuredText: true, nativeTools: false },
        });
        for (const role of ['COMMANDER', 'LARGE_EXECUTOR'] as const)
          resources.savePool({
            role,
            expectedRevision: 1,
            members: [{ modelEntryId: 'model' }, { modelEntryId: 'other-model' }],
            defaultModelEntryId: 'model',
          });
      } finally {
        store.close();
      }
      const module = join(e.dir, 'offline-adapter.mjs'),
        path = join(e.dir, 'cards.json');
      writeFileSync(path, JSON.stringify(cards));
      const stream = await response(proposal('candidate', { message: '{"n":7}' })).text();
      writeFileSync(
        module,
        [
          "globalThis.fetch = () => { throw Error('Network forbidden') }",
          'export const executionOptions = () => ({',
          "credential: () => ({apiKey:'OFFLINE',lease:{apiConnectionId:'offline',credentialGeneration:1,quotaGroupId:'offline'}}),",
          'fetch: async (_,init) => new Response(' +
            JSON.stringify(stream) +
            ".replace('offline-eval',JSON.parse(init.body).model),{headers:{'content-type':'text/event-stream'}})",
          '})',
        ].join('\n'),
      );
      const cli = spawnSync(
        process.execPath,
        [
          'scripts/eval-agent-md.mjs',
          '--run',
          '--models',
          'model,other-model',
          '--baseline',
          'zh',
          '--id',
          'lang-test',
          '--data-dir',
          e.dir,
          '--calls-per-task',
          '4',
          '--elapsed-ms',
          '30000',
          '--execution-module',
          module,
          '--cards',
          path,
        ],
        { encoding: 'utf8', windowsHide: true },
      );
      expect(cli.status, cli.stderr + cli.stdout).toBe(0);
      const result = JSON.parse(cli.stdout);
      expect(result.baseline.failures).toEqual([]);
      expect(result.candidate.failures).toEqual([]);
      expect(result.pilots).toHaveLength(2);
      const [first, second] = result.pilots;
      expect(first.comparison.groups[0].models).toHaveLength(1);
      expect(first.comparison.groups[0].sections).toContain('builtin#mode-research');
      expect(second.comparison.groups[1].sections).toContain('builtin#mode-research');
      expect(first.comparison.groups[0].models).not.toEqual(second.comparison.groups[0].models);
      expect(first.pairedDifference).toBe(0);
      expect(second.comparison.groups[0].passed).toBe(1);
    } finally {
      removeFixture(e.dir);
    }
  }, 60_000);
  it('pins experiment originals without mutating preferences, rejects mismatched resources, policy behavior, runs and duplicate originals', async () => {
    const e = await evaluationFixture();
    await e.client.close();
    try {
      const setup = options(e.protocol.hash);
      const db = openStore(e.dir);
      const profile = {
        revision: 1,
        builtin: null,
        personal: null,
        enabled: true,
        preferences: { reply: 'do not expose me' },
      };
      db.putRecord('agentmd-profile', 'default', profile);
      const before = db.getRecord('resource-preferences', 'current');
      db.close();
      expect(() =>
        prepareManualSuite(e.dir, cards, { ...setup, candidate: setup.current }),
      ).toThrow('identical');
      const suite = prepareManualSuite(e.dir, cards, setup);
      expect(suite.tasks).toHaveLength(4);
      const frozen = suite.pack.harnessComparison!;
      const first = suite.tasks[0]!;
      const store = openStore(e.dir);
      try {
        expect(store.getRecord('agentmd-profile', 'default')).toEqual(profile);
        expect(store.getRecord('resource-preferences', 'current')).toEqual(before);
        expect(store.listRecords('model-execution')).toHaveLength(0);
        const [base, candidate] = frozen.armBindings;
        expect(base!.resourcesHash).toBe(candidate!.resourcesHash);
        expect(() =>
          requireTrialManual(store, first.taskId, first.runId, candidate!.agentMd!),
        ).toThrow('exact AgentMD');
        for (const extra of [
          { resourcesHash: '0'.repeat(64) },
          { agentMd: base!.agentMd },
          { arm: base!.arm },
        ]) {
          const bad = {
            ...suite.pack,
            harnessComparison: { ...frozen, armBindings: [base, { ...candidate, ...extra }] },
          };
          expect(EvaluationPackSchema.safeParse(bad).success).toBe(false);
        }
        expect(() =>
          new RuntimeEvaluationAuthority(store, e.artifacts).pack({
            ...suite.pack,
            harnessComparison: {
              ...frozen,
              armBindings: [base, { ...candidate, policyHash: e.candidate }],
            },
          }),
        ).toThrow('harness policy constant');
        expect(() =>
          new RuntimeEvaluationAuthority(store, e.artifacts).bindTrial(suite.experimentId, {
            id: 'wrong-run',
            experimentId: suite.experimentId,
            caseId: first.caseId,
            policyHash: suite.candidateHashes[0]!,
            taskId: first.taskId,
            runId: first.runId,
            checkpointHash: null,
          }),
        ).toThrow();
      } finally {
        store.close();
      }
    } finally {
      removeFixture(e.dir);
    }
  });
  it('executes paired model calls against an offline transport, retains observed section hashes and emits a review-only regression', async () => {
    const e = await evaluationFixture();
    await e.client.close();
    let client: InstanceType<typeof KernelClient> | undefined;
    try {
      const suite = prepareManualSuite(e.dir, cards, options(e.protocol.hash));
      const seen: string[] = [];
      client = await KernelClient.open(e.dir);
      const output = await runTaskSuite(client, e.dir, suite, {
        credential: () => ({
          apiKey: 'OFFLINE',
          lease: { apiConnectionId: 'offline', credentialGeneration: 1, quotaGroupId: 'offline' },
        }),
        fetch: async (_url, init) => {
          const input = JSON.parse(String(init?.body)).input as string;
          const packet = JSON.parse(
            input.split('BEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET')[0]!,
          );
          seen.push(packet.agentMd.layers[0].sections[0].content);
          const wrong = packet.mode === 'research' && seen.at(-1) === 'CHANGED_MANUAL';
          return response(proposal('candidate', { message: JSON.stringify({ n: wrong ? 6 : 7 }) }));
        },
      });
      expect(seen).toEqual(['BASE_MANUAL', 'CHANGED_MANUAL', 'CHANGED_MANUAL', 'BASE_MANUAL']);
      expect(output.outcomes.map((o) => o.status)).toEqual(['PASS', 'PASS', 'FAIL', 'PASS']);
      const report = (output.result as { report: EvaluationReport }).report;
      expect(() => Report.parse(report)).not.toThrow();
      expect(report.eligibleForDefault).toBe(false);
      expect(report.agentMdComparison?.suggestions).toMatchObject([
        {
          caseId: 'other',
          regression: true,
          arm: 'candidate',
          changedSections: [expect.stringMatching(/^builtin#/)],
          negativeControl: expect.stringContaining('润色'),
        },
      ]);
      expect(report.agentMdComparison?.groups).toHaveLength(2);
      expect(
        report.agentMdComparison?.groups.every(
          (g) => g.amountMicroUsd === null && g.amountMicroUsdPerSuccess === null,
        ),
      ).toBe(true);
      expect(report.reasonCodes).toContain('MANUAL_REVIEW_ONLY');
      const raw = JSON.parse(
        e.artifacts.read(report.outcomes[0]!.receiptHash).toString('utf8'),
      ) as EvaluationTrialReceipt;
      const receipt = TrialReceipt.parse(raw);
      expect(receipt.diagnostics?.agentMd?.[0]?.sections.map((s) => s.id.split('#')[0])).toEqual([
        'builtin',
        'personal',
      ]);
      expect(receipt.diagnostics?.agentMd?.[0]?.packetBytes).toBeGreaterThan(0);
      const hashes = trialReceiptReferences(receipt).edges.map((a) => a.hash);
      for (const source of receipt.trial.agentMd!) expect(hashes).toContain(source.hash);
      expect(JSON.stringify(report)).not.toContain('CHANGED_MANUAL');
    } finally {
      await client?.close();
      removeFixture(e.dir);
    }
  }, 60_000);
});
