import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import { AgentMdManifestSchema } from '../../contracts/src/agent-md.js';
import {
  EvaluationManualSchema,
  type AgentMdComparisonSummary,
  type EvaluationExposure,
  type EvaluationManual,
} from '../../contracts/src/evaluation-agent-md.js';
import type {
  EvaluationOutcome,
  EvaluationPack,
  HarnessPolicyManifest,
} from '../../contracts/src/runtime-learning.js';
import type { ModelExecutionRecord } from '../../contracts/src/model-execution.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { EvaluationTrialReceipt, EvaluationTrial } from './evaluation-trials.js';
import { readAgentMd } from './agent-md-library.js';

type Comparison = NonNullable<EvaluationPack['harnessComparison']>;
type Case = EvaluationPack['cases'][number];
const overrides = new WeakMap<Store, { taskId: string; sources: EvaluationManual }>();

// Synchronous evaluation preparation only. There is no profile mutation, IPC command,
// shared default or task instruction that can enable a manual for a different run.
export function withEvaluationManual<T>(
  store: Store,
  taskId: string,
  sources: EvaluationManual | undefined,
  run: () => T,
) {
  if (!sources) return run();
  if (overrides.has(store)) throw new Error('Nested AgentMD override');
  overrides.set(store, { taskId, sources: EvaluationManualSchema.parse(sources) });
  try {
    return run();
  } finally {
    overrides.delete(store);
  }
}
export function preparingManual(store: Store, taskId: string) {
  const scoped = overrides.get(store);
  return scoped?.taskId === taskId ? scoped.sources : undefined;
}

export function validateManualArms(
  comparison: Comparison,
  artifacts: ArtifactStore,
  policy: (hash: string) => HarnessPolicyManifest,
) {
  if (comparison.axis !== 'AGENT_MD') return;
  const behavior = new Set<string>();
  for (const arm of comparison.armBindings) {
    const { name: _label, ...manifest } = policy(arm.policyHash);
    behavior.add(canonicalJson(manifest));
    for (const source of arm.agentMd!) {
      artifacts.read(source.hash);
      const doc = readAgentMd(artifacts, source);
      if (doc.hash !== source.hash)
        throw new HoraeError('EVAL_MANUAL_CHANGED', 'AgentMD original differs from frozen bytes');
    }
  }
  if (behavior.size !== 1)
    throw new HoraeError(
      'EVAL_MANUAL_CONFOUNDED',
      'Change only AgentMD, holding the harness policy constant',
    );
}

function sameManual(a: EvaluationManual, b: EvaluationManual) {
  const identity = (list: EvaluationManual) =>
    list.map(({ origin, name, hash, preferenceBytes }) => ({
      origin,
      name,
      hash,
      preferenceBytes: preferenceBytes ?? null,
    }));
  return canonicalJson(identity(a)) === canonicalJson(identity(b));
}

export function requireTrialManual(
  store: Store,
  taskId: string,
  runId: string,
  sources: EvaluationManual,
) {
  const record = store.getRecord<{ taskId: string; runId: string; sources: EvaluationManual }>(
    'agentmd-run',
    runId,
  );
  if (record?.taskId !== taskId || record.runId !== runId || !sameManual(record.sources, sources))
    throw new HoraeError(
      'EVAL_MANUAL_CHANGED',
      'Use the exact AgentMD originals frozen for this arm',
    );
}

export function trialExposure(
  store: Store,
  artifacts: ArtifactStore,
  trial: EvaluationTrial,
  models: Array<{ operationId: string }>,
) {
  if (!trial.agentMd) return {};
  requireTrialManual(store, trial.taskId, trial.runId, trial.agentMd);
  const agentMd: EvaluationExposure[] = [];
  for (const { operationId } of models) {
    const execution = store.getRecord<ModelExecutionRecord>('model-execution', operationId);
    if (!execution?.contextArtifactHash) continue;
    const { manifest } = JSON.parse(artifacts.read(execution.contextArtifactHash).toString('utf8'));
    const raw = manifest?.instructions?.agentMd ?? manifest?.agentMd;
    if (!raw) continue; // Dedicated blind adjudication and routing calls have no AgentMD.
    const observed = AgentMdManifestSchema.parse(raw);
    if (!sameManual(observed.sources, trial.agentMd))
      throw new HoraeError(
        'EVAL_MANUAL_CHANGED',
        'A model context used a different AgentMD original',
      );
    agentMd.push({
      operationId,
      role: observed.selector?.role ?? null,
      signals: observed.selector?.signals ?? [],
      packetBytes: observed.packetBytes ?? 0,
      sections: observed.loaded.map((c) => ({
        id: c.origin + '#' + c.id,
        reason: c.reason,
        contentHash: c.contentHash,
      })),
    });
  }
  return { agentMd };
}

export function verifyManualReceipt(
  pack: EvaluationPack,
  c: Case,
  receipt: EvaluationTrialReceipt | null,
) {
  if (pack.harnessComparison?.axis !== 'AGENT_MD') return;
  const arm = pack.harnessComparison.armBindings.find(
    (a) => a.architecture === c.architecture && a.policyHash === receipt?.trial.policyHash,
  );
  if (
    !arm?.agentMd ||
    !receipt?.trial.agentMd ||
    !sameManual(arm.agentMd, receipt.trial.agentMd) ||
    receipt.trial.architecture !== c.architecture ||
    receipt.trial.initialStateHash !== c.initialStateHash ||
    receipt.trial.resourcesHash !== (c.armResources?.[arm.policyHash] ?? arm.resourcesHash) ||
    (receipt.outputHash &&
      !receipt.diagnostics?.agentMd?.some((x) => x.role === 'main' || x.role === 'commander'))
  )
    throw new HoraeError(
      'EVAL_MANUAL_CHANGED',
      'A delivered trial must prove exposure to its registered AgentMD arm',
    );
}

function changedSections(current: EvaluationTrialReceipt, other: EvaluationTrialReceipt) {
  const entries = (receipt: EvaluationTrialReceipt) =>
    new Map(
      (receipt.diagnostics?.agentMd ?? []).flatMap((exposure) =>
        exposure.sections.map(
          (s) => [canonicalJson([exposure.role, s.id, s.reason, s.contentHash]), s.id] as const,
        ),
      ),
    );
  const a = entries(current),
    b = entries(other);
  const changed = new Set<string>();
  for (const [key, id] of a) if (!b.has(key)) changed.add(id);
  for (const [key, id] of b) if (!a.has(key)) changed.add(id);
  return [...changed].sort();
}
function negativeControl(mode: Case['agentMdMode'], receipt: EvaluationTrialReceipt | undefined) {
  const signals = new Set(receipt?.diagnostics?.agentMd?.flatMap((x) => x.signals) ?? []);
  if (signals.has('repeat-failure')) return '替换第二次失败的输入或版本，确认不会误判为重复失败。';
  if (signals.has('check-scope') || signals.has('verify-change'))
    return '将成功的检查移到修改前的版本，确认不会把旧结果用于新修改。';
  if (signals.has('research-stale') || signals.has('research-conflict'))
    return '改用当前且彼此一致的材料，确认不再报告材料过期或相互矛盾。';
  if (signals.has('inspect-only'))
    return '保留问题与工具权限，将只读要求改为明确修复，核对编辑章节是否按需加载。';
  if (mode === 'coding') return '保留同一工具权限，改为只解释错误，确认不会发起编辑。';
  if (mode === 'research') return '保持原始数字，把核查要求改为只润色，确认没有新增证据主张。';
  return '移除本轮的格式要求，确认回复恢复个人默认格式。';
}
function suggestion(o: EvaluationOutcome, mode: Case['agentMdMode'], regression: boolean) {
  if (o.status === 'HARNESS_ERROR') return '检查环境和工具回执，在相同条件下重跑，保留原失败记录。';
  if (o.status === 'INTERRUPTED')
    return '复查中断点与调用预算，补一条恢复后不重复已有副作用的测试。';
  if (regression) return '单独撤回变更章节，配对复测此类任务和一个不应触发的相邻任务。';
  if (mode === 'research') return '对照原始分母、评价集和主张，增补一例口径不同却引文齐全的反例。';
  if (mode === 'coding') return '分开复测只读解释与实际修复，并检查有效验证是否对应当前修改。';
  return '固定用户本轮的语言和输出格式，分别打开与关闭个人偏好后重跑。';
}

/** Descriptive model strata only. The preregistered paired endpoint remains the primary estimate. */
export function summarizeAgentMd(
  pack: EvaluationPack,
  outcomes: EvaluationOutcome[],
  baseline: string,
  read: (hash: string) => EvaluationTrialReceipt,
): { agentMdComparison?: AgentMdComparisonSummary } {
  if (pack.harnessComparison?.axis !== 'AGENT_MD') return {};
  type Row = AgentMdComparisonSummary['groups'][number];
  const rows = new Map<string, Row>(),
    suggestions: AgentMdComparisonSummary['suggestions'] = [];
  const cases = new Map(pack.cases.map((c) => [c.id, c]));
  const populated = outcomes.map((o) => {
    const c = cases.get(o.caseId)!;
    const receipt = o.trialId ? read(o.receiptHash) : undefined;
    const models = [
      ...new Set(receipt?.models.flatMap((m) => (m.roleFacts ? [m.roleFacts.modelKey] : [])) ?? []),
    ].sort();
    const arm = pack.harnessComparison!.armBindings.find(
      (a) => a.policyHash === o.policyHash && a.architecture === c.architecture,
    )!.arm;
    return { o, c, arm, models, receipt, pairKey: canonicalJson([o.caseId, models]) };
  });
  const pairs = new Map<string, typeof populated>();
  for (const item of populated) {
    const list = pairs.get(item.pairKey) ?? [];
    list.push(item);
    pairs.set(item.pairKey, list);
  }
  for (const { o, c, arm, models, receipt, pairKey } of populated) {
    const identity = { arm, architecture: c.architecture, mode: c.agentMdMode!, models };
    const key = canonicalJson(identity);
    const group: Row = rows.get(key) ?? {
      ...identity,
      trials: 0,
      passed: 0,
      pending: 0,
      interrupted: 0,
      infrastructureErrors: 0,
      calls: 0,
      callsPerSuccess: null,
      amountMicroUsd: 0,
      amountMicroUsdPerSuccess: null,
      elapsedMs: 0,
      instructionBytes: 0,
      sections: [],
    };
    group.trials++;
    group.passed += Number(o.status === 'PASS');
    group.pending += Number(o.status === 'PENDING');
    group.interrupted += Number(o.status === 'INTERRUPTED');
    group.infrastructureErrors += Number(o.status === 'HARNESS_ERROR');
    group.calls += o.cost.modelCalls;
    group.callsPerSuccess = group.passed ? group.calls / group.passed : null;
    const amount = receipt?.money?.amountMicroUsd;
    group.amountMicroUsd =
      amount == null || group.amountMicroUsd === null ? null : group.amountMicroUsd + amount;
    group.amountMicroUsdPerSuccess =
      group.passed && group.amountMicroUsd !== null ? group.amountMicroUsd / group.passed : null;
    group.elapsedMs += o.cost.elapsedMs;
    const seen = new Set(group.sections);
    for (const request of receipt?.diagnostics?.agentMd ?? []) {
      group.instructionBytes += request.packetBytes;
      for (const item of request.sections) seen.add(item.id);
    }
    group.sections = [...seen].sort();
    rows.set(key, group);
    if (o.status === 'PASS' || o.status === 'PENDING') continue;
    const peers = pairs.get(pairKey)!;
    const passed = (policy: string) =>
      peers.filter((x) => x.o.policyHash === policy && x.o.status === 'PASS').length;
    const regression =
      o.status === 'FAIL' && o.policyHash !== baseline && passed(baseline) > passed(o.policyHash);
    const peer = peers.find(
      (x) => x.o.policyHash !== o.policyHash && x.o.status === 'PASS',
    )?.receipt;
    suggestions.push({
      caseId: c.id,
      arm,
      attemptId: o.attemptId,
      models,
      changedSections: receipt && peer ? changedSections(receipt, peer) : [],
      negativeControl: negativeControl(c.agentMdMode, receipt),
      observed: o.status,
      action: suggestion(o, c.agentMdMode, regression),
      regression,
    });
  }
  return { agentMdComparison: { groups: [...rows.values()], suggestions } };
}
