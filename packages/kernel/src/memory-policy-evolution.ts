import { learningPolicy } from '../../contracts/src/runtime-learning.js';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { Operation, Task } from '../../contracts/src/index.js';
import type { UserToolRequest } from '../../contracts/src/user-task.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import type { EvaluationReport } from '../../contracts/src/runtime-learning.js';
import { HarnessPolicyAuthority } from './harness-policy.js';
import { withEvaluationTaskEvidence } from './evaluation-evidence.js';
import type { EvaluationCost } from '../../contracts/src/runtime-learning.js';
export type MemoryPolicyStage =
  'EXTRACTION' | 'INDEXING' | 'QUERY' | 'SELECTION' | 'PRESENTATION' | 'CONSOLIDATION';

/** Developer-only search. Live runs continue to reference immutable policy hashes. */
export class MemoryPolicyEvolutionAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  propose(
    baseHash: string,
    stage: MemoryPolicyStage,
    patch: Record<string, unknown>,
    provenance?: { taskId: string; requestId: string },
  ) {
    const policies = new HarnessPolicyAuthority(this.store, this.artifacts),
      base = learningPolicy(policies.get(baseHash).manifest);
    if (!base)
      throw new HoraeError('MEMORY_POLICY_V4_REQUIRED', 'Evolve a frozen memory-learning policy');
    const allowed: Record<MemoryPolicyStage, string[]> = {
      EXTRACTION: ['instructionBundleHash', 'programs'],
      INDEXING: ['programs'],
      QUERY: ['query', 'discovery', 'discoveryCards', 'programs'],
      SELECTION: ['selector', 'taskEntries', 'projectEntries', 'maxBytes', 'programs'],
      PRESENTATION: ['capacityFraction', 'programs'],
      CONSOLIDATION: ['consolidation', 'programs'],
    };
    if (Object.keys(patch).some((k) => !allowed[stage].includes(k)))
      throw new HoraeError(
        'POLICY_STAGE_BOUNDARY',
        'Patch changes a stage outside the recorded diagnosis',
      );
    const next = structuredClone(base);
    next.name = `${base.name.slice(0, 70)} / ${stage}`;
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'programs' || (stage !== 'SELECTION' && stage !== 'PRESENTATION'))
        Object.assign(next.memoryLearning, { [key]: value });
      else if (stage === 'SELECTION') Object.assign(next.memory, { [key]: value });
      else Object.assign(next.context, { [key]: value });
    }
    const result = policies.publish(next);
    this.store.putRecord('memory-policy-candidate', result.hash, {
      hash: result.hash,
      baseHash,
      stage,
      patch,
      provenance: provenance ?? null,
      state: 'DEVELOPMENT',
    });
    return result;
  }
  fromProgram(baseHash: string, stage: MemoryPolicyStage, taskId: string, requestId: string) {
    const validation = this.store.getRecord<{ status: string; artifactManifestHash: string }>(
      'object-transform-validation',
      requestId,
    );
    const request = this.store.getRecord<{
      taskId: string;
      state: string;
      resultArtifactHash: string;
    }>('user-tool-request', requestId);
    if (
      request?.taskId !== taskId ||
      request.state !== 'SUCCEEDED' ||
      validation?.status !== 'PASS'
    )
      throw new HoraeError(
        'POLICY_PROGRAM_EVIDENCE',
        'Use a completed isolated object transform with verified outputs',
      );
    const manifest = JSON.parse(
      this.artifacts.read(validation.artifactManifestHash).toString('utf8'),
    );
    const output = manifest.entries.find((e: { path: string }) => e.path === 'result.json');
    const result = JSON.parse(this.artifacts.read(output.artifactHash).toString('utf8'));
    if (result.items.length !== 1 || result.items[0].status !== 'ok')
      throw new HoraeError(
        'POLICY_PROGRAM_CONTRACT',
        'Policy programs must return one explicit patch',
      );
    const original = this.store.getRecord<
      import('../../contracts/src/user-task.js').UserToolRequest
    >('user-tool-request', requestId)!;
    const compiled = this.store.getRecord<{
      compiledCall: import('../../contracts/src/objects.js').ObjectToolCall;
    }>('procedure-application', requestId)?.compiledCall;
    const call = original.call.name === 'objects.transform' ? original.call : compiled;
    if (call?.name !== 'objects.transform')
      throw new HoraeError(
        'POLICY_PROGRAM_EVIDENCE',
        'A strategy patch must bind its exact executed program',
      );
    const programHash = this.artifacts.put(call.arguments.code).hash,
      base = new HarnessPolicyAuthority(this.store, this.artifacts).get(baseHash).manifest;
    const programs =
      learningPolicy(base)?.memoryLearning.programs.filter((p) => p.stage !== stage) ?? [];
    return this.propose(
      baseHash,
      stage,
      { ...result.items[0].value, programs: [...programs, { stage, artifactHash: programHash }] },
      { taskId, requestId },
    );
  }
  fuse(baseHash: string, candidateHashes: string[]) {
    if (!candidateHashes.length)
      throw new HoraeError('POLICY_FUSION_EMPTY', 'Select staged candidates to fuse');
    let current = baseHash;
    for (const hash of candidateHashes) {
      const candidate = this.store.getRecord<{
        stage: MemoryPolicyStage;
        patch: Record<string, unknown>;
        provenance?: { taskId: string; requestId: string };
      }>('memory-policy-candidate', hash);
      if (!candidate)
        throw new HoraeError(
          'POLICY_CANDIDATE_REQUIRED',
          'Fusion requires diagnosed development candidates',
        );
      current = this.propose(
        current,
        candidate.stage,
        candidate.patch,
        candidate.provenance ?? undefined,
      ).hash;
    }
    this.store.putRecord('memory-policy-fusion', current, {
      baseHash,
      candidateHashes,
      validation: 'FULL_STRATEGY_EVALUATION_REQUIRED',
    });
    return new HarnessPolicyAuthority(this.store, this.artifacts).get(current);
  }
  profileDevelopment(experimentId: string, policyHash: string) {
    const experiment = this.store.getRecord<{
      phase: string;
      packHash: string;
      baselineHash: string;
      candidateHashes: string[];
    }>('runtime-experiment', experimentId);
    if (
      !experiment ||
      experiment.phase !== 'DEVELOPMENT' ||
      !experiment.candidateHashes.includes(policyHash)
    )
      throw new HoraeError(
        'POLICY_DEVELOPMENT_PHASE',
        'Only development results may guide candidate search',
      );
    const pack = JSON.parse(
      this.artifacts.read(experiment.packHash).toString('utf8'),
    ) as import('../../contracts/src/runtime-learning.js').EvaluationPack;
    const cases = pack.cases.filter((c) => c.split === 'DEVELOPMENT'),
      outcomes = this.store
        .listRecords<
          import('../../contracts/src/runtime-learning.js').EvaluationOutcome & {
            experimentId: string;
          }
        >('evaluation-attempt')
        .filter((o) => o.experimentId === experimentId && cases.some((c) => c.id === o.caseId));
    if (
      cases.some((c) =>
        [policyHash, experiment.baselineHash].some(
          (p) =>
            outcomes.filter((o) => o.caseId === c.id && o.policyHash === p && o.trialId).length !==
            (pack.statistics?.repetitions ?? 1),
        ),
      )
    )
      throw new HoraeError(
        'POLICY_REAL_EVALUATION_REQUIRED',
        'Complete paired, run-bound development trials before retaining capability profiles',
      );
    const quality = (id: string, p: string) => {
      const attempts = outcomes.filter((o) => o.caseId === id && o.policyHash === p);
      return attempts.filter((o) => o.status === 'PASS').length / attempts.length;
    };
    const capabilities = [
      ...new Set(cases.map((c) => `${c.architecture}:${c.capability ?? 'UNCLASSIFIED'}`)),
    ].map((key) => {
      const group = cases.filter(
          (c) => `${c.architecture}:${c.capability ?? 'UNCLASSIFIED'}` === key,
        ),
        baseline =
          group.reduce((n, c) => n + quality(c.id, experiment.baselineHash), 0) / group.length,
        candidate = group.reduce((n, c) => n + quality(c.id, policyHash), 0) / group.length;
      return {
        architecture: group[0]!.architecture,
        capability: group[0]!.capability ?? 'UNCLASSIFIED',
        baseline,
        candidate,
        difference: candidate - baseline,
      };
    });
    const profile = {
      experimentId,
      policyHash,
      packHash: experiment.packHash,
      phase: 'DEVELOPMENT',
      purpose: pack.purpose,
      capabilities,
      outcomes: outcomes.filter(
        (o) => o.policyHash === policyHash || o.policyHash === experiment.baselineHash,
      ),
    };
    const reportHash = this.artifacts.put(canonicalJson(profile)).hash;
    return this.retain(
      {
        policyHash,
        reportHash,
        packHash: experiment.packHash,
        capabilities,
        cost: outcomes
          .filter((o) => o.policyHash === policyHash)
          .reduce((n, o) => n + o.cost.costMicroUsd, 0),
      },
      'DEVELOPMENT',
    );
  }
  archive(reportHash: string) {
    const report = this.store.getRecord<EvaluationReport>('evaluation-report', reportHash);
    if (
      !report ||
      !report.runBound ||
      !report.capabilities?.length ||
      canonicalJson(report) !== this.artifacts.read(reportHash).toString('utf8')
    )
      throw new HoraeError(
        'POLICY_REAL_EVALUATION_REQUIRED',
        'Capability archives require real run-bound results',
      );
    const entry = {
      policyHash: report.candidateHash,
      reportHash,
      packHash: report.packHash,
      capabilities: report.capabilities,
      cost: report.outcomes
        .filter((o) => o.policyHash === report.candidateHash)
        .reduce((n, o) => n + o.cost.costMicroUsd, 0),
    };
    return this.retain(entry, 'CONFIRMATION');
  }
  private retain(
    entry: {
      policyHash: string;
      reportHash: string;
      packHash: string;
      capabilities: NonNullable<EvaluationReport['capabilities']>;
      cost: number;
    },
    phase: string,
  ) {
    const kind = 'memory-policy-profile-' + phase;
    this.store.putRecord(kind, `${entry.packHash}:${entry.policyHash}`, entry);
    const all = this.store
      .listRecords<typeof entry>(kind)
      .filter((e) => e.packHash === entry.packHash);
    const dominates = (a: typeof entry, b: typeof entry) =>
      a.cost <= b.cost &&
      b.capabilities.every((c) =>
        a.capabilities.some(
          (x) =>
            x.architecture === c.architecture &&
            x.capability === c.capability &&
            x.candidate >= c.candidate,
        ),
      ) &&
      (a.cost < b.cost ||
        b.capabilities.some((c) =>
          a.capabilities.some(
            (x) =>
              x.architecture === c.architecture &&
              x.capability === c.capability &&
              x.candidate > c.candidate,
          ),
        ));
    const frontier = all.filter(
      (a) => !all.some((b) => b.policyHash !== a.policyHash && dominates(b, a)),
    );
    const specialists = [
      ...new Set(
        all.flatMap((a) => a.capabilities.map((c) => `${c.architecture}:${c.capability}`)),
      ),
    ].map((key) => ({
      key,
      policies: all
        .filter((a) =>
          a.capabilities.some(
            (c) =>
              `${c.architecture}:${c.capability}` === key &&
              c.candidate ===
                Math.max(
                  ...all.flatMap((b) =>
                    b.capabilities
                      .filter((x) => `${x.architecture}:${x.capability}` === key)
                      .map((x) => x.candidate),
                  ),
                ),
          ),
        )
        .map((a) => a.policyHash),
    }));
    this.store.putRecord('memory-policy-archive', `${phase}:${entry.packHash}`, {
      frontier: frontier.map((e) => e.policyHash),
      specialists,
    });
    return { frontier, specialists };
  }
  searchTasks(policyHashes: string[]) {
    const tasks = new Set<string>(),
      seen = new Set<string>();
    const visit = (hash: string) => {
      if (seen.has(hash)) return;
      seen.add(hash);
      const candidate = this.store.getRecord<{
        baseHash: string;
        provenance: { taskId: string } | null;
      }>('memory-policy-candidate', hash);
      if (candidate) {
        if (candidate.provenance) tasks.add(candidate.provenance.taskId);
        visit(candidate.baseHash);
      }
    };
    policyHashes.forEach(visit);
    return [...tasks];
  }
  searchCost(
    policyHashes: string[],
    excludeTaskIds: string[] = [],
    requireSettled = false,
  ): EvaluationCost {
    const tasks = new Set(
      this.searchTasks(policyHashes).filter((id) => !excludeTaskIds.includes(id)),
    );
    if ([...tasks].some((id) => !this.store.getRecord('task', id))) {
      const total: EvaluationCost = {
        modelCalls: 0,
        verificationCalls: 0,
        elapsedMs: 0,
        repeatedWork: 0,
        costMicroUsd: 0,
      };
      for (const taskId of tasks) {
        const cost = withEvaluationTaskEvidence(this.store, this.artifacts, taskId, (ledger) =>
          new MemoryPolicyEvolutionAuthority(ledger, this.artifacts).searchCost(
            policyHashes,
            [...excludeTaskIds, ...[...tasks].filter((id) => id !== taskId)],
            requireSettled,
          ),
        );
        for (const key of Object.keys(total) as Array<keyof EvaluationCost>)
          total[key] += cost[key];
      }
      return total;
    }
    const operations = this.store
      .listRecords<Operation>('operation')
      .filter((o) => tasks.has(o.taskId));
    if (
      requireSettled &&
      operations.some(
        (o) => o.actualCost === null || ['ADMITTED', 'DISPATCHED', 'UNKNOWN'].includes(o.status),
      )
    )
      throw new HoraeError(
        'POLICY_SEARCH_UNSETTLED',
        'Settle policy generation, failed searches and validation before publishing the cost report',
      );
    return {
      modelCalls: operations.filter((o) => o.capability === 'model.generate').length,
      verificationCalls: this.store
        .listRecords<{ taskId: string }>('execution-job')
        .filter((j) => tasks.has(j.taskId)).length,
      elapsedMs: [...tasks].reduce((n, id) => {
        const events = this.store.events(id);
        return n + (events.length ? events.at(-1)!.createdAt - events[0]!.createdAt : 0);
      }, 0),
      repeatedWork: this.store
        .listRecords<UserToolRequest>('user-tool-request')
        .filter((r) => tasks.has(r.taskId))
        .reduce((n, r) => n + Math.max(0, r.attempt - 1), 0),
      costMicroUsd: operations.reduce(
        (n, o) =>
          n +
          (this.store.getRecord<Task>('task', o.taskId)?.budgetUnit === 'microUSD'
            ? (o.actualCost ?? 0)
            : 0),
        0,
      ),
    };
  }
}
