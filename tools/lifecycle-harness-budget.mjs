import { createHash } from 'node:crypto';
import { LIMITS, harnessLimits } from './lifecycle-harness-common.mjs';

export function wireToolNames(tools) {
  const names = new Set();
  for (const tool of tools ?? []) {
    if (tool.name !== 'horae_tool') {
      if (tool.name) names.add(tool.name);
      continue;
    }
    const pending = [tool.input_schema?.properties?.call ?? tool.parameters?.properties?.call];
    while (pending.length) {
      const schema = pending.pop();
      if (!schema || typeof schema !== 'object') continue;
      const name = schema.properties?.name;
      if (typeof name?.const === 'string') names.add(name.const);
      for (const n of name?.enum ?? []) if (typeof n === 'string') names.add(n);
      pending.push(...(schema.anyOf ?? []), ...(schema.oneOf ?? []));
    }
  }
  return [...names].sort();
}

async function requestBody(input, init) {
  if (typeof init?.body === 'string') return init.body;
  if (init?.body instanceof Uint8Array)
    return new TextDecoder('utf-8', { fatal: true }).decode(init.body);
  if (!(input instanceof Request) || !input.body) throw Error('HARNESS_REQUEST_OUT_OF_SCOPE');
  const reader = input.clone().body.getReader(),
    chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > LIMITS.requestBytes) throw Error('HARNESS_REQUEST_OUT_OF_SCOPE');
      chunks.push(Buffer.from(value));
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/** DeepSeek Anthropic-compat peak tariff; no missing usage or unknown billing dimension is priced as zero. */
export function nativeEstimate(row) {
  if (!row?.terminal || row.hasErrors || !row.nativeUsage || typeof row.nativeUsage !== 'object')
    return null;
  const u = row.nativeUsage;
  const allowed = [
    'input_tokens',
    'output_tokens',
    'cache_read_input_tokens',
    'cache_creation_input_tokens',
    'cache_creation',
    'service_tier',
    'speed',
  ];
  if (
    Object.keys(u).some((k) => !allowed.includes(k)) ||
    ['service_tier', 'speed'].some((k) => u[k] !== undefined && u[k] !== 'standard') ||
    (u.cache_creation_input_tokens ?? 0) !== 0 ||
    (u.cache_creation && Object.values(u.cache_creation).some((v) => v !== 0))
  )
    return null;
  const counts = {
    inputMiss: u.input_tokens,
    output: u.output_tokens,
    inputHit: u.cache_read_input_tokens ?? 0,
  };
  if (Object.values(counts).some((n) => !Number.isSafeInteger(n) || n < 0)) return null;
  // Rates are microUSD/token: 0.30, 0.006, 1.20. Integer rational arithmetic rounds once per request.
  const numerator =
    BigInt(counts.inputMiss) * 300n + BigInt(counts.inputHit) * 6n + BigInt(counts.output) * 1200n;
  return {
    microUsd: Number((numerator + 999n) / 1000n),
    tokens: counts,
    source: 'native-usage-peak-tariff-estimate',
  };
}

export class HarnessBudget {
  attempts = [];
  accounting = [];
  constructor(plan, fetchImpl = globalThis.fetch, recordAttempt = () => {}) {
    this.plan = plan;
    this.limits = harnessLimits(plan.profile);
    this.fetchImpl = fetchImpl;
    this.recordAttempt = recordAttempt;
  }
  reservation() {
    return Math.ceil(this.plan.inputTokenCeiling * 0.3 + this.limits.outputTokens * 1.2);
  }
  carry() {
    return this.plan.carryBudget ?? { httpCalls: 0, exposureMicroUsd: 0, unknown: false };
  }
  exposure() {
    return (
      this.carry().exposureMicroUsd +
      this.attempts.reduce((sum, a) => sum + a.reservedMicroUsd, 0) +
      this.accounting
        .filter((a) => a.status === 'ESTIMATED')
        .reduce((sum, a) => sum + a.estimateMicroUsd - a.reservedMicroUsd, 0)
    );
  }
  async fetch(trialId, input, init) {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = await requestBody(input, init);
    if (
      url.origin !== this.plan.endpointOrigin ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      typeof body !== 'string' ||
      Buffer.byteLength(body) > this.limits.requestBytes
    )
      throw Error('HARNESS_REQUEST_OUT_OF_SCOPE');
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw Error('HARNESS_REQUEST_OUT_OF_SCOPE');
    }
    if (
      parsed.model !== this.plan.model ||
      parsed.max_tokens !== this.limits.outputTokens ||
      parsed.stream !== true
    )
      throw Error('HARNESS_REQUEST_OUT_OF_SCOPE');
    const reservedMicroUsd = this.reservation();
    if (
      this.carry().httpCalls + this.attempts.length >= this.limits.httpCalls ||
      this.exposure() + reservedMicroUsd > this.limits.budgetMicroUsd
    )
      throw Error('HARNESS_CAMPAIGN_BUDGET_EXHAUSTED');
    const own = this.attempts.filter((a) => a.trialId === trialId);
    if (own.length >= this.limits.callsPerTrial) throw Error('HARNESS_TRIAL_HTTP_LIMIT');
    const attempt = {
      ordinal: this.carry().httpCalls + this.attempts.length + 1,
      trialId,
      reservedMicroUsd,
      estimatedMicroUsd: null,
      bytes: Buffer.byteLength(body),
      bodyHash: createHash('sha256').update(body).digest('hex'),
      tools: (parsed.tools ?? []).map((t) => t.name),
      advertisedCalls: wireToolNames(parsed.tools),
      startedAt: Date.now(),
      status: null,
    };
    this.attempts.push(attempt); // Reserve before await; retries are independent attempts too.
    this.recordAttempt(attempt, 'reserved');
    try {
      const response = await this.fetchImpl(input, init);
      attempt.status = response.status;
      return response;
    } finally {
      attempt.headersAt = Date.now();
      this.recordAttempt(attempt, 'finished');
    }
  }
  reconcile(trialId, results) {
    if (this.accounting.some((a) => a.trialId === trialId))
      throw Error('HARNESS_ACCOUNTING_ALREADY_RECORDED');
    const attempts = this.attempts.filter((a) => a.trialId === trialId),
      estimates = results.map(nativeEstimate);
    // Without a one-to-one terminal success set, do not guess which retry incurred which usage.
    const complete =
      attempts.length > 0 &&
      attempts.length === results.length &&
      attempts.every((a) => a.status === 200) &&
      estimates.every((e) => e !== null);
    const detail = {
      trialId,
      status: complete ? 'ESTIMATED' : attempts.length === 0 ? 'NOT_REQUESTED' : 'UNKNOWN_RESERVED',
      nativeUsage: results.map((r) => ({
        operationId: r.operationId,
        terminal: r.terminal,
        hasErrors: r.hasErrors,
        nativeUsage: r.nativeUsage ?? null,
      })),
      estimateMicroUsd: complete ? estimates.reduce((n, e) => n + e.microUsd, 0) : null,
      reservedMicroUsd: attempts.reduce((n, a) => n + a.reservedMicroUsd, 0),
    };
    this.accounting.push(detail);
    return detail;
  }
}

export function summarize(plan, trials, budget) {
  const limits = harnessLimits(plan.profile);
  return {
    kind: 'lifecycle-real-model-pilot-v1',
    planHash: plan.planHash,
    planned: limits.trials,
    executionState:
      budget.attempts.length === 0
        ? 'NO_PROVIDER_REQUESTS'
        : trials.length === limits.trials
          ? 'ALL_TRIALS_RECORDED'
          : 'PARTIAL',
    observed: trials.length,
    activityHttpCalls: budget.carry().httpCalls + budget.attempts.length,
    outstanding: plan.tasks
      .filter((t) => !trials.some((r) => r.trialId === t.trialId))
      .map((t) => t.trialId),
    byArm: ['DIRECT', 'DISCOVER'].map((arm) => {
      const rows = trials.filter((t) => t.arm === arm),
        planned = plan.tasks.filter((t) => t.arm === arm).length;
      return {
        arm,
        planned,
        recorded: rows.length,
        delivered: rows.filter((r) => r.delivery === true).length,
        independentlyPassed: rows.filter((r) => r.grade === 'PASS' && r.delivery === true).length,
        completionRate: rows.filter((r) => r.delivery === true).length / planned,
        independentPassRate:
          rows.filter((r) => r.grade === 'PASS' && r.delivery === true).length / planned,
        httpCalls: budget.attempts.filter((a) => rows.some((r) => r.trialId === a.trialId)).length,
        elapsedMs: rows.reduce((n, r) => n + r.elapsedMs, 0),
        interventions:
          rows.length && rows.every((r) => Number.isSafeInteger(r.userInterventions))
            ? rows.reduce((n, r) => n + r.userInterventions, 0)
            : null,
        statuses: rows.map((r) => ({
          caseId: r.caseId,
          repetition: r.repetition,
          status: r.status,
          grade: r.grade,
          reason: r.reason,
        })),
      };
    }),
    money: {
      currency: 'USD',
      source: 'frozen-peak-tariff-estimate-not-invoice',
      budgetMicroUsd: limits.budgetMicroUsd,
      carry: budget.carry(),
      currentCampaignEstimatedMicroUsd:
        budget.attempts.length > 0 &&
        budget.accounting.length > 0 &&
        budget.accounting.every((x) => x.status === 'ESTIMATED')
          ? budget.accounting.reduce((n, x) => n + x.estimateMicroUsd, 0)
          : null,
      estimatedMicroUsd:
        !budget.carry().unknown &&
        budget.attempts.length > 0 &&
        budget.accounting.length > 0 &&
        budget.accounting.every((x) => x.status === 'ESTIMATED')
          ? budget.accounting.reduce((n, x) => n + x.estimateMicroUsd, 0)
          : null,
      conservativeExposureMicroUsd: budget.exposure(),
      accounting: budget.accounting,
    },
    http: budget.attempts,
    trials,
    limitations: plan.design.limitations,
    recovery:
      'Existing UNKNOWN/attempt recovery remains authoritative; this small model comparison injects no provider interruption and makes no recovery success claim.',
  };
}
