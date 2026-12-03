/** Closed persisted discriminants from the current owning schemas; future values require a policy audit. */
export const USER_RECORD_LITERAL_FIELDS: Readonly<
  Record<string, Readonly<Record<string, readonly (string | number)[]>>>
> = {
  'attachment-intake': {
    state: [
      'FAILED',
      'READY',
      'CANCELLED',
      'PARTIAL',
      'RECOVERY_REQUIRED',
      'PREPARING',
      'CAPTURING',
      'CANCELLING',
    ],
  },
  connection: {
    provider: ['openai', 'anthropic', 'google'],
    verification: ['UNTESTED', 'VERIFIED', 'FAILED'],
  },
  'connection-history': {
    provider: ['openai', 'anthropic', 'google'],
    verification: ['UNTESTED', 'VERIFIED', 'FAILED'],
  },
  'context-compaction': {
    surfaceOp: ['REPLACE'],
    recovered: ['APPLIED_AFTER_CRASH'],
  },
  'context-gap': {
    missingType: ['COUNTEREXAMPLE', 'COVERAGE', 'CONDITION', 'CONFLICT', 'SOURCE'],
  },
  'context-job': {
    state: [
      'CANCELLED',
      'QUEUED',
      'RECOVERY_REQUIRED',
      'STALE',
      'PUBLISHED',
      'NO_CHANGE',
      'MODEL_READY',
      'MODEL_RUNNING',
      'FALLBACK',
    ],
  },
  'context-reading-plan': {
    state: ['STOPPED', 'STALE', 'ACTIVE', 'COMPLETE', 'WAITING_ANALYSIS', 'NEEDS_ATTENTION'],
  },
  'human-review': {
    decision: ['REJECT', 'APPROVE'],
    source: ['desktop-user'],
    assurance: ['human-review-not-automated-proof'],
  },
  'knowledge-pdf-import': {
    state: [
      'FAILED',
      'READY',
      'CANCELLED',
      'RECOVERY_REQUIRED',
      'CAPTURING',
      'CAPTURED',
      'PARSING',
      'CANCELLING',
    ],
  },
  'memory-application': {
    purpose: ['COUNTEREXAMPLE', 'FACT', 'METHOD', 'CASE'],
  },
  'memory-comparison-result': {
    confirmation: ['PENDING_CONFIRMATION'],
  },
  'model-task-plan': {
    kind: ['reasoning-certificate'],
  },
  'personal-memory-proposal': {
    target: ['PERSONAL', 'PROJECT'],
    kind: ['FACT', 'PROCEDURE', 'EPISODE', 'HYPOTHESIS'],
    retrievalState: ['DEFAULT', 'ARCHIVED'],
  },
  procedure: {
    state: ['CANDIDATE', 'PUBLISHED'],
  },
  'procedure-validation': {
    structureStatus: ['FAIL', 'PASS', 'ITEM_ERRORS', 'UNVERIFIED'],
    semanticStatus: ['FAIL', 'PASS', 'UNVERIFIED'],
  },
  'project-memory-proposal': {
    target: ['PROJECT', 'PERSONAL'],
    retrievalState: ['DEFAULT', 'ARCHIVED'],
    kind: ['EPISODE', 'FACT', 'HYPOTHESIS', 'PROCEDURE'],
  },
  'reasoning-adoption': {
    decision: ['REJECT', 'INCLUDE', 'DEFER', 'RETAIN'],
    freshness: ['CURRENT', 'STALE'],
  },
  'reasoning-auto-advisory': {
    status: ['FAILED', 'CANCELLED', 'PENDING', 'STALE', 'DISPOSITIONED'],
    assurance: ['UNVERIFIED_ADVISORY'],
    checkCoverage: ['NONE'],
  },
  'reasoning-auto-trigger': {
    status: [
      'FAILED',
      'CANCELLED',
      'REJECTED',
      'DISPOSITIONED',
      'STARTED',
      'SKIPPED',
      'ADVISORY_RETURNED',
    ],
  },
  'reasoning-check': {
    status: ['FAIL', 'INCONCLUSIVE', 'PASS', 'HARNESS_ERROR'],
    source: ['desktop-user'],
    assurance: ['human-judgment-not-automated-proof'],
  },
  'reasoning-execution-plan': {
    version: ['reasoning-sequential-v1'],
  },
  'reasoning-handoff': {
    freshness: ['CURRENT', 'STALE'],
  },
  'reasoning-policy': {
    mode: ['OFF', 'AUTO', 'MANUAL'],
  },
  'reasoning-work-unit': {
    origin: ['AUTO', 'MANUAL'],
    assurance: ['UNVERIFIED_ADVISORY'],
    checkCoverage: ['NONE'],
    state: ['FAILED', 'PAUSED', 'CANCELLED', 'WAITING', 'QUEUED', 'STALE', 'ACTIVE', 'RETURNED'],
  },
  'research-policy': {
    kind: ['provenance-review-v1'],
  },
  'resource-api': {
    version: [2],
    provider: ['openai', 'anthropic', 'google'],
  },
  'resource-api-history': {
    version: [2],
    provider: ['openai', 'anthropic', 'google'],
  },
  'resource-model': {
    version: [2],
  },
  'resource-model-history': {
    version: [2],
    verification: ['UNTESTED', 'VERIFIED', 'FAILED'],
  },
  'resource-pool': {
    role: [
      'CONTEXT',
      'LARGE_EXECUTOR',
      'SMALL_EXECUTOR',
      'COMMANDER',
      'REASONING',
      'EMBEDDING',
      'VISION',
    ],
    strategy: ['FIXED', 'RANDOM'],
  },
  'resource-preferences': {
    strategy: ['SINGLE', 'ULTRA'],
    executorPool: ['LARGE_EXECUTOR', 'SMALL_EXECUTOR'],
    approvalMode: ['ASK', 'AUTO'],
  },
  'resource-route': {
    version: [2],
    role: [
      'CONTEXT',
      'LARGE_EXECUTOR',
      'SMALL_EXECUTOR',
      'COMMANDER',
      'REASONING',
      'EMBEDDING',
      'VISION',
    ],
    reason: ['COMMANDER', 'RANDOM', 'PINNED', 'DEFAULT'],
  },
  'role-calibration': {
    outcomeLevel: ['TASK_CONDITIONAL'],
    role: ['CONTEXT', 'COMMANDER', 'REASONING', 'EXECUTOR'],
  },
  'runtime-context-view': {
    architecture: ['SINGLE', 'ULTRA'],
  },
  'runtime-switch': {
    target: ['SINGLE', 'ULTRA'],
    state: ['BLOCKED', 'CANCELLED', 'COMMITTED', 'DRAINING'],
  },
  'runtime-switch-current': {
    target: ['SINGLE', 'ULTRA'],
    state: ['BLOCKED', 'CANCELLED', 'COMMITTED', 'DRAINING'],
  },
  'single-runtime': {
    phase: [
      'READY',
      'MODEL_WAIT',
      'TOOL_WAIT',
      'CONTEXT_WAIT',
      'VERIFY_WAIT',
      'REVIEW_WAIT',
      'PAUSING',
      'PAUSED',
      'BLOCKED',
      'COMPLETED',
      'CANCELLED',
    ],
  },
  'task-attachment': {
    state: ['ACTIVE', 'REVOKED'],
  },
  'task-memory': {
    schemaVersion: [2],
    retrievalState: ['DEFAULT', 'ARCHIVED'],
    kind: ['EPISODE', 'FACT', 'HYPOTHESIS', 'PROCEDURE'],
    state: ['ACTIVE', 'INVALIDATED'],
  },
  'task-memory-version': {
    schemaVersion: [2],
    retrievalState: ['DEFAULT', 'ARCHIVED'],
    kind: ['EPISODE', 'FACT', 'HYPOTHESIS', 'PROCEDURE'],
    state: ['ACTIVE', 'INVALIDATED'],
  },
  'task-resources': {
    version: [2],
  },
  'task-runtime': {
    architecture: ['SINGLE', 'ULTRA'],
    implementationVersion: ['single-v1', 'ultra-v1'],
  },
  'ultra-runtime': {
    teamPhase: [
      'READY',
      'REVIEW_WAIT',
      'PAUSING',
      'PAUSED',
      'BLOCKED',
      'COMPLETED',
      'CANCELLED',
      'DISPATCHING',
      'WAITING',
      'INTEGRATING',
      'VERIFYING',
    ],
  },
  'user-collaboration': {
    policyVersion: ['sequential-review-v1'],
  },
  'user-collaboration-stage': {
    phase: ['REVIEW', 'SOLVE', 'REVISE'],
  },
  'user-inbox-outbox': {
    status: ['QUEUED', 'REJECTED', 'RECEIVED', 'APPLIED'],
  },
  'user-knowledge-grant': {
    state: ['ACTIVE', 'REVOKED'],
  },
  'user-message': {
    role: ['user', 'assistant'],
    kind: [
      'candidate',
      'progress',
      'needs_input',
      'recall',
      'tool',
      'review',
      'cluster',
      'request_reasoning',
      'supplement',
      'invalid',
      'answer',
    ],
  },
  'user-root': {
    acceptancePolicy: ['human-review', 'delivery'],
  },
  'user-turn': {
    status: ['DISPATCHED', 'ADMITTED', 'SETTLED', 'SUPERSEDED'],
  },
};
