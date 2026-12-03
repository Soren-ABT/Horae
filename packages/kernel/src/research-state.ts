import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  HoraeError,
  canonicalJson,
  OperationSchema,
  type Task,
} from '../../contracts/src/index.js';
import {
  RESEARCH_LIMITS as L,
  RESEARCH_UNKNOWN_COVERAGE,
  EnableUserResearchInputSchema,
  GetUserResearchInputSchema,
  ProposeUserResearchInputSchema,
  PatchUserResearchInputSchema,
  CheckUserResearchInputSchema,
  ReadUserResearchInputSchema,
  ResearchDraftSchema,
  ResearchDossierRefSchema,
  ResearchDeliveryAcknowledgmentSchema,
  ResearchPdfObservationSchema,
  ResearchReadUsageSchema,
  type ResearchPolicy,
  type ResearchDossier,
  type ResearchDossierRef,
  type ResearchDraft,
  type ResearchHost,
  type ResearchVersions,
  type ResearchProvenance,
  type ResearchCheck,
  type ResearchCheckItem,
  type ResearchVerification,
  type ResearchDeliveryReceipt,
  type UserResearchView,
  type UserResearchReadPage,
} from '../../contracts/src/research.js';
import type { UserTurnRecord } from '../../contracts/src/user-task.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';

function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
function versions(task: Task): ResearchVersions {
  return {
    inputVersion: task.inputVersion,
    contractVersion: task.contractVersion,
    authorizationVersion: task.authorizationVersion,
    ownerEpoch: task.ownerEpoch,
  };
}
function same(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}
function key(taskId: string, ref: Pick<ResearchDossierRef, 'id' | 'revision'>): string {
  return `${taskId}:${ref.id}:${ref.revision}`;
}
function fresh(record: ResearchVersions, task: Task): boolean {
  return Object.entries(versions(task)).every(
    ([field, value]) => record[field as keyof ResearchVersions] === value,
  );
}
function ref(dossier: ResearchDossier): ResearchDossierRef {
  return { id: dossier.id, revision: dossier.revision, artifactHash: dossier.artifactHash };
}
function encodedBytes(value: unknown): number {
  return Buffer.byteLength(canonicalJson(value), 'utf8');
}
function closed(task: Task): boolean {
  return task.status === 'CANCELLED' || task.status === 'ACCEPTED';
}

const VerificationSchema = z
  .object({
    status: z.enum(['PASS', 'FAIL', 'INCONCLUSIVE', 'HARNESS_ERROR']),
    reason: z.string().min(1).max(16384),
    scopeArtifactHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(512),
    checkerVersion: z.string().min(1).max(128).optional(),
    tolerance: z
      .strictObject({
        absolute: z.number().finite().nonnegative(),
        relative: z.number().finite().nonnegative(),
        rule: z.literal('ABS_PLUS_RELATIVE'),
      })
      .optional(),
    observed: z
      .strictObject({
        contentHash: z.string().regex(/^[a-f0-9]{64}$/),
        startLine: z.number().int().min(1),
        endLine: z.number().int().min(1),
        size: z.number().int().min(0),
        text: z.string().optional(),
        pdf: ResearchPdfObservationSchema.optional(),
      })
      .optional(),
    recomputed: z
      .strictObject({
        n: z.number().int().min(1).max(1024),
        baselineMean: z.number().finite(),
        candidateMean: z.number().finite(),
        meanDifference: z.number().finite(),
      })
      .optional(),
  })
  .strict();

/** Sticky, same-root scientific delivery provenance. Never grants capabilities,
 * starts a run, asserts scientific truth or accepts the root task. */
export class ResearchAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: ResearchHost,
  ) {}
  policy(taskId: string): ResearchPolicy | null {
    const policy = this.store.getRecord<ResearchPolicy>('research-policy', taskId);
    if (policy) return policy;
    if (
      this.store.getRecord('research-current', taskId) ||
      this.store.getRecord('research-check-current', taskId) ||
      this.store.db
        .prepare("SELECT 1 FROM events WHERE task_id=? AND type='ResearchEvidenceEnabled' LIMIT 1")
        .get(taskId)
    )
      fail(
        'RESEARCH_POLICY_REQUIRED',
        'Research enrollment exists but its immutable policy registration is missing',
      );
    return null;
  }
  private task(taskId: string, expectedRevision?: number): Task {
    const task = this.host.task(taskId);
    const root = this.store.getRecord<{ taskId: string }>('user-root', taskId);
    if (task.id !== taskId || root?.taskId !== taskId)
      fail('RESEARCH_TASK_REQUIRED', 'A registered user root is required');
    if (expectedRevision !== undefined && task.revision !== expectedRevision)
      fail('VERSION_CONFLICT', 'Task changed before the research mutation');
    return task;
  }
  private mutable(task: Task): void {
    if (closed(task)) fail('TASK_STOPPED', 'Closed tasks cannot change research delivery records');
  }
  private verifyPolicy(taskId: string): ResearchPolicy {
    const policy = this.policy(taskId);
    if (
      !policy ||
      policy.taskId !== taskId ||
      policy.kind !== 'provenance-review-v1' ||
      !Number.isSafeInteger(policy.revision) ||
      policy.revision < 1
    )
      fail('RESEARCH_POLICY_REQUIRED', 'Explicit research evidence opt-in is required');
    try {
      const { artifactHash, ...body } = policy;
      if (!same(JSON.parse(this.artifacts.read(artifactHash, L.draftBytes).toString('utf8')), body))
        throw new Error('Policy differs');
    } catch {
      fail(
        'RESEARCH_ARTIFACT_INVALID',
        'Research policy source is missing, corrupt or inconsistent',
      );
    }
    return policy;
  }
  private current(taskId: string): ResearchDossier | null {
    const pointer = this.store.getRecord<ResearchDossierRef>('research-current', taskId);
    if (!pointer) return null;
    const dossier = this.store.getRecord<ResearchDossier>('research-dossier', key(taskId, pointer));
    if (!dossier || dossier.taskId !== taskId || !same(ref(dossier), pointer))
      fail(
        'RESEARCH_ARTIFACT_INVALID',
        'Current dossier pointer has no matching registered version',
      );
    return dossier;
  }
  private readDraft(dossier: ResearchDossier): ResearchDraft {
    try {
      const original = JSON.parse(
        this.artifacts.read(dossier.artifactHash, L.draftBytes).toString('utf8'),
      ) as { draft: unknown };
      const { artifactHash: _hash, ...metadata } = dossier;
      const { draft, ...registered } = original;
      if (!same(registered, { version: 1, ...metadata }))
        throw new Error('Dossier metadata differs');
      return ResearchDraftSchema.parse(draft);
    } catch {
      fail('RESEARCH_ARTIFACT_INVALID', 'Dossier source is missing, corrupt or inconsistent');
    }
  }
  private lastCheck(taskId: string): ResearchCheck | null {
    const pointer = this.store.getRecord<{ checkId: string }>('research-check-current', taskId);
    return pointer
      ? (this.store.getRecord<ResearchCheck>('research-check', pointer.checkId) ?? null)
      : null;
  }
  private modelProvenance(task: Task, provenance: ResearchProvenance): void {
    if (provenance.kind === 'USER') return;
    const turn = this.store.getRecord<UserTurnRecord>('user-turn', provenance.turnId),
      operation = OperationSchema.safeParse(
        this.store.getRecord('operation', provenance.operationId),
      );
    if (
      !turn ||
      !operation.success ||
      turn.id !== provenance.turnId ||
      turn.taskId !== task.id ||
      turn.operationId !== provenance.operationId ||
      turn.status !== 'SETTLED' ||
      turn.reasoning ||
      operation.data.taskId !== task.id ||
      operation.data.status !== 'SUCCEEDED' ||
      !fresh(operation.data, task) ||
      turn.inputVersion !== task.inputVersion ||
      turn.contractVersion !== task.contractVersion
    )
      fail(
        'RESEARCH_ROOT_MODEL_REQUIRED',
        'Only a settled successful current root turn can propose the root dossier',
      );
    // Cluster turns are registered separately and cannot acquire root write authority.
    if (
      this.store
        .listTaskRecords<{ operationId: string }>('cluster-turn', task.id, 10001)
        .some((candidate) => candidate.operationId === provenance.operationId)
    )
      fail('RESEARCH_ROOT_MODEL_REQUIRED', 'Scoped workers cannot write the root research dossier');
    try {
      if (!turn.responseArtifactHash || operation.data.artifactHash !== turn.responseArtifactHash)
        throw new Error('Source differs');
      this.artifacts.read(turn.responseArtifactHash, 65536);
    } catch {
      fail('RESEARCH_ROOT_MODEL_REQUIRED', 'Root proposal provenance source is unavailable');
    }
  }

  enable(raw: unknown): UserResearchView {
    const input = EnableUserResearchInputSchema.parse(raw);
    return this.store.transaction(() => {
      const task = this.task(input.taskId, input.expectedRevision);
      this.mutable(task);
      if (task.mode !== 'research')
        fail(
          'RESEARCH_MODE_REQUIRED',
          'Only Metis can explicitly enable the research evidence contract',
        );
      const blocker = this.host.quiescent(task);
      if (blocker) fail('RESEARCH_NOT_QUIESCENT', blocker);
      if (this.policy(task.id)) {
        this.verifyPolicy(task.id);
        return this.get({ taskId: task.id });
      }
      const body = {
        taskId: task.id,
        revision: 1,
        kind: 'provenance-review-v1' as const,
        enabledAt: new Date().toISOString(),
        reason: input.reason,
      };
      const policy: ResearchPolicy = {
        ...body,
        artifactHash: this.artifacts.put(canonicalJson(body)).hash,
      };
      this.store.putRecord('research-policy', task.id, policy);
      this.host.save(task, 'ResearchEvidenceEnabled', {
        policyRevision: policy.revision,
        policyArtifactHash: policy.artifactHash,
      });
      return this.get({ taskId: task.id });
    });
  }
  propose(raw: unknown, provenance: ResearchProvenance = { kind: 'USER' }): UserResearchView {
    const input = ProposeUserResearchInputSchema.parse(raw);
    return this.store.transaction(() => {
      const task = this.task(input.taskId, input.expectedRevision);
      this.mutable(task);
      const policy = this.verifyPolicy(task.id);
      if (policy.revision !== input.expectedPolicyRevision)
        fail('VERSION_CONFLICT', 'Research policy changed');
      this.modelProvenance(task, provenance);
      const current = this.current(task.id);
      const newChain = current !== null && current.id !== input.dossierId;
      if (
        newChain
          ? provenance.kind !== 'USER' || input.expectedDossierRevision !== 0
          : (current?.revision ?? 0) !== input.expectedDossierRevision
      )
        fail(
          'VERSION_CONFLICT',
          'Research dossier changed; only an explicit user may replace its chain',
        );
      const priorClaims = new Map<string, ResearchDraft['claims'][number]>();
      if (current && !newChain) {
        const previous = this.readDraft(current),
          old = new Map(previous.claims.map((claim) => [claim.id, claim]));
        for (const [id, value] of old) priorClaims.set(id, value);
        if (provenance.kind === 'ROOT_MODEL') {
          for (const prior of previous.claims.filter((claim) => claim.required)) {
            const next = input.draft.claims.find((claim) => claim.id === prior.id);
            if (!next || !next.required || next.type !== prior.type)
              fail(
                'RESEARCH_REQUIRED_OBLIGATION',
                'Only an explicit user dossier revision can remove or downgrade an existing required claim',
              );
          }
          for (const prior of previous.unresolved.filter((item) => item.required)) {
            const next = input.draft.unresolved.find((item) => item.id === prior.id);
            if (!next || !next.required)
              fail(
                'RESEARCH_REQUIRED_OBLIGATION',
                'Only an explicit user can remove or downgrade a required unresolved obligation',
              );
          }
        }
        for (const claim of input.draft.claims) {
          const prior = old.get(claim.id);
          if (prior) {
            const changed = !same({ ...claim, revision: prior.revision }, prior);
            if (claim.revision !== prior.revision + (changed ? 1 : 0))
              fail(
                'RESEARCH_CLAIM_REVISION_REQUIRED',
                'Claim revisions advance exactly once when their content changes',
              );
          }
        }
      }
      for (const claim of input.draft.claims)
        if (!priorClaims.has(claim.id)) {
          if (this.store.getRecord('research-claim-clock', `${task.id}:${claim.id}`))
            fail('RESEARCH_CLAIM_ID_REUSED', 'Removed or other-chain claim IDs cannot be reused');
          if (claim.revision !== 1)
            fail('RESEARCH_CLAIM_REVISION_REQUIRED', 'New claim IDs begin at revision 1');
        }
      const candidate = this.host.state(task.id).candidate;
      const candidateAssociation =
        provenance.kind === 'USER' &&
        candidate &&
        candidate.inputVersion === task.inputVersion &&
        candidate.contractVersion === task.contractVersion
          ? { turnId: candidate.turnId, artifactHash: candidate.artifactHash }
          : null;
      const metadata = {
        taskId: task.id,
        id: input.dossierId,
        revision: input.expectedDossierRevision + 1,
        policyRevision: policy.revision,
        ...versions(task),
        provenance,
        previousDossier: current ? ref(current) : null,
        candidateAssociation,
        createdAt: new Date().toISOString(),
      };
      const body = { version: 1, ...metadata, draft: input.draft };
      if (encodedBytes(body) > L.draftBytes)
        fail('RESEARCH_DRAFT_LIMIT', 'Complete dossier artifact exceeds the byte limit');
      const dossier: ResearchDossier = {
        ...metadata,
        artifactHash: this.artifacts.put(canonicalJson(body)).hash,
      };
      if (this.store.getRecord('research-dossier', key(task.id, dossier)))
        fail('RESEARCH_VERSION_CONFLICT', 'Dossier versions are immutable');
      this.store.putRecord('research-dossier', key(task.id, dossier), dossier);
      for (const claim of input.draft.claims)
        this.store.putRecord('research-claim-clock', `${task.id}:${claim.id}`, {
          revision: claim.revision,
        });
      this.store.putRecord('research-current', task.id, ref(dossier));
      this.host.save(task, 'ResearchDossierProposed', { dossier: ref(dossier), provenance });
      return this.get({ taskId: task.id });
    });
  }
  patch(raw: unknown, provenance: ResearchProvenance = { kind: 'USER' }): UserResearchView {
    const input = PatchUserResearchInputSchema.parse(raw);
    return this.store.transaction(() => {
      const task = this.task(input.taskId, input.expectedRevision);
      this.mutable(task);
      this.modelProvenance(task, provenance);
      const current = this.current(task.id);
      if (
        (current?.revision ?? 0) !== input.expectedDossierRevision ||
        (current && current.id !== input.dossierId)
      )
        fail('VERSION_CONFLICT', 'Patch baseline dossier changed');
      if (current && provenance.kind === 'ROOT_MODEL' && !fresh(current, task))
        fail(
          'RESEARCH_STALE',
          'A model patch cannot silently rebase old research content after source versions changed',
        );
      const base: ResearchDraft = current
        ? this.readDraft(current)
        : {
            title: input.patch.title ?? 'Research dossier',
            claims: [],
            sources: [],
            analyses: [],
            links: [],
            unresolved: [],
          };
      const merge = <T extends { id: string }>(
        existing: T[],
        upserts: T[] | undefined,
        removals: string[] | undefined,
      ): T[] => {
        const values = new Map(existing.map((value) => [value.id, value]));
        for (const id of removals ?? []) {
          if (!values.has(id))
            fail('RESEARCH_PATCH_INVALID', 'Cannot remove an unregistered object');
          values.delete(id);
        }
        for (const value of upserts ?? []) values.set(value.id, value);
        return [...values.values()];
      };
      const oldClaims = new Map(base.claims.map((claim) => [claim.id, claim]));
      const claims = input.patch.upsertClaims?.map((claim) => {
        const prior = oldClaims.get(claim.id);
        if (claim.revision !== (prior?.revision ?? 1))
          fail(
            'RESEARCH_CLAIM_REVISION_REQUIRED',
            'Patch claims must pin their current revision, or 1 for a new claim',
          );
        return {
          ...claim,
          revision: prior && !same(claim, prior) ? prior.revision + 1 : claim.revision,
        };
      });
      const draft = ResearchDraftSchema.parse({
        title: input.patch.title ?? base.title,
        claims: merge(base.claims, claims, input.patch.removeClaimIds),
        sources: merge(base.sources, input.patch.upsertSources, input.patch.removeSourceIds),
        analyses: merge(base.analyses, input.patch.upsertAnalyses, input.patch.removeAnalysisIds),
        links: merge(base.links, input.patch.upsertLinks, input.patch.removeLinkIds),
        unresolved: merge(
          base.unresolved,
          input.patch.upsertUnresolved,
          input.patch.removeUnresolvedIds,
        ),
      });
      return this.propose(
        {
          taskId: task.id,
          expectedRevision: input.expectedRevision,
          expectedPolicyRevision: input.expectedPolicyRevision,
          dossierId: input.dossierId,
          expectedDossierRevision: input.expectedDossierRevision,
          draft,
        },
        provenance,
      );
    });
  }
  private checks(
    task: Task,
    draft: ResearchDraft,
  ): { items: ResearchCheckItem[]; usage: ResearchCheck['usage'] } {
    const resolver = this.host.createResolver(task),
      items: ResearchCheckItem[] = [];
    const checked = (fn: () => ResearchVerification): ResearchVerification => {
      try {
        const value = VerificationSchema.parse(fn());
        return {
          status: value.status,
          reason: value.reason,
          scopeArtifactHashes: value.scopeArtifactHashes,
          ...(value.checkerVersion === undefined ? {} : { checkerVersion: value.checkerVersion }),
          ...(value.tolerance === undefined ? {} : { tolerance: value.tolerance }),
          ...(value.recomputed === undefined ? {} : { recomputed: value.recomputed }),
          ...(value.observed === undefined
            ? {}
            : {
                observed: {
                  contentHash: value.observed.contentHash,
                  startLine: value.observed.startLine,
                  endLine: value.observed.endLine,
                  size: value.observed.size,
                  ...(value.observed.text === undefined ? {} : { text: value.observed.text }),
                  ...(value.observed.pdf === undefined ? {} : { pdf: value.observed.pdf }),
                },
              }),
        };
      } catch {
        return {
          status: 'HARNESS_ERROR',
          reason: 'Trusted research verifier failed; no conclusion was established',
          scopeArtifactHashes: [],
        };
      }
    };
    for (const source of draft.sources) {
      const result = checked(() => resolver.verifySource(source));
      const { observed, ...rest } = result;
      const publicObserved = observed
        ? (({ text: _text, ...metadata }) => metadata)(observed)
        : undefined;
      items.push({
        ...rest,
        ...(publicObserved ? { observed: publicObserved } : {}),
        kind: 'SOURCE_INTEGRITY',
        targetKind: 'SOURCE',
        targetId: source.id,
        coverage: 'SOURCE_BYTES_AND_REGISTRATION',
      });
    }
    for (const analysis of draft.analyses) {
      const { observed, ...rest } = checked(() => resolver.verifyAnalysis(analysis, draft.sources));
      const publicObserved = observed
        ? (({ text: _text, ...metadata }) => metadata)(observed)
        : undefined;
      items.push({
        ...rest,
        ...(publicObserved ? { observed: publicObserved } : {}),
        kind: 'NUMERIC_RECOMPUTATION',
        targetKind: 'ANALYSIS',
        targetId: analysis.id,
        coverage: 'COMPUTATION_CONSISTENCY',
      });
    }
    if (!draft.claims.length)
      items.push({
        kind: 'SOURCE_INTEGRITY',
        targetKind: 'CLAIM',
        targetId: 'research-dossier',
        coverage: 'REQUIRED_EVIDENCE_PRESENT',
        status: 'FAIL',
        reason: 'The dossier needs at least one explicit claim before delivery',
        scopeArtifactHashes: [],
      });
    for (const claim of draft.claims.filter((claim) => claim.type !== 'HYPOTHESIS')) {
      const links = draft.links.filter((link) => link.claimId === claim.id);
      const present =
        claim.type === 'LITERATURE'
          ? links.some((link) => link.evidence.kind === 'SOURCE')
          : claim.type === 'DATA_OBSERVATION'
            ? links.some((link) => link.evidence.kind === 'ANALYSIS')
            : claim.dependsOn.length > 0 || links.length > 0;
      items.push({
        kind: 'SOURCE_INTEGRITY',
        targetKind: 'CLAIM',
        targetId: claim.id,
        coverage: 'REQUIRED_EVIDENCE_PRESENT',
        status: present ? 'PASS' : 'FAIL',
        reason: present
          ? 'Declared required evidence references are present; entailment is not checked'
          : 'Required claim lacks its declared evidence kind',
        scopeArtifactHashes: [],
      });
    }
    for (const unresolved of draft.unresolved.filter((item) => item.required))
      items.push({
        kind: 'SOURCE_INTEGRITY',
        targetKind: 'OBLIGATION',
        targetId: unresolved.id,
        coverage: 'REQUIRED_EVIDENCE_PRESENT',
        status: 'FAIL',
        reason: 'A required research obligation remains unresolved',
        scopeArtifactHashes: [],
      });
    const parsedUsage = ResearchReadUsageSchema.safeParse(resolver.stats());
    if (!parsedUsage.success)
      fail('RESEARCH_CHECK_LIMIT', 'Research resolver exceeded its read allocation');
    return { items, usage: parsedUsage.data };
  }
  check(raw: unknown, provenance: ResearchProvenance = { kind: 'USER' }): UserResearchView {
    const input = CheckUserResearchInputSchema.parse(raw);
    return this.store.transaction(() => {
      const task = this.task(input.taskId, input.expectedRevision);
      this.mutable(task);
      this.modelProvenance(task, provenance);
      const blocker = this.host.quiescent(
        task,
        provenance.kind === 'ROOT_MODEL' ? provenance.toolRequestId : undefined,
      );
      if (blocker) fail('RESEARCH_NOT_QUIESCENT', blocker);
      const policy = this.verifyPolicy(task.id),
        dossier = this.current(task.id);
      if (
        policy.revision !== input.expectedPolicyRevision ||
        !dossier ||
        !same(ref(dossier), input.dossier) ||
        !fresh(dossier, task) ||
        dossier.policyRevision !== policy.revision
      )
        fail('RESEARCH_STALE', 'Check the current exact dossier and policy versions');
      const { items, usage } = this.checks(task, this.readDraft(dossier));
      const body = {
        id: randomUUID(),
        taskId: task.id,
        policyRevision: policy.revision,
        dossier: ref(dossier),
        ...versions(task),
        items,
        unknownCoverage: [...RESEARCH_UNKNOWN_COVERAGE],
        deliveryEligible: items.every((item) => item.status === 'PASS'),
        usage,
        createdAt: new Date().toISOString(),
      };
      // The check is a bounded metadata receipt, never a copy of source text.
      if (encodedBytes(body) > L.draftBytes)
        fail('RESEARCH_CHECK_LIMIT', 'Check receipt exceeds the bounded artifact size');
      const check: ResearchCheck = {
        ...body,
        artifactHash: this.artifacts.put(canonicalJson(body)).hash,
      };
      this.store.putRecord('research-check', check.id, check);
      this.store.putRecord('research-check-current', task.id, { checkId: check.id });
      this.host.save(task, 'ResearchEvidenceChecked', {
        checkId: check.id,
        dossier: ref(dossier),
        deliveryEligible: check.deliveryEligible,
      });
      return this.get({ taskId: task.id });
    });
  }
  get(raw: unknown): UserResearchView {
    const { taskId } = GetUserResearchInputSchema.parse(raw),
      task = this.task(taskId),
      policy = this.policy(taskId);
    let dossier: ResearchDossier | null = null,
      draft: ResearchDraft | null = null,
      integrity = true;
    try {
      dossier = this.current(taskId);
      if (dossier) draft = this.readDraft(dossier);
      if (policy) this.verifyPolicy(taskId);
    } catch {
      integrity = false;
    }
    const check = this.lastCheck(taskId);
    const isFresh =
      !!dossier && !!policy && fresh(dossier, task) && dossier.policyRevision === policy.revision;
    let deliveryCandidate: UserResearchView['deliveryCandidate'] = null;
    const candidate = this.host.state(task.id).candidate;
    if (
      isFresh &&
      integrity &&
      dossier &&
      candidate &&
      candidate.inputVersion === task.inputVersion &&
      candidate.contractVersion === task.contractVersion
    ) {
      try {
        const proposal = JSON.parse(
          this.artifacts.read(candidate.artifactHash, 65536).toString('utf8'),
        ) as { kind: string; researchDossierRef?: unknown };
        const explicit = ResearchDossierRefSchema.safeParse(proposal.researchDossierRef);
        const value = { turnId: candidate.turnId, artifactHash: candidate.artifactHash };
        if (
          proposal.kind === 'candidate' &&
          ((explicit.success && same(explicit.data, ref(dossier))) ||
            (dossier.provenance.kind === 'USER' && same(dossier.candidateAssociation, value)))
        )
          deliveryCandidate = value;
      } catch {
        /* A damaged candidate cannot be offered for acknowledgment. */
      }
    }
    return {
      policy,
      dossier,
      draft,
      check,
      deliveryCandidate,
      freshness: !integrity ? 'UNAVAILABLE' : !dossier ? 'NONE' : isFresh ? 'CURRENT' : 'STALE',
      unknownCoverage: [...RESEARCH_UNKNOWN_COVERAGE],
      allowedActions: {
        enable:
          !policy &&
          task.mode === 'research' &&
          !closed(task) &&
          this.host.quiescent(task) === null,
        propose: !!policy && integrity && !closed(task),
        check: isFresh && integrity && !closed(task),
        acknowledge:
          !!deliveryCandidate &&
          !!check &&
          !!dossier &&
          check.taskId === task.id &&
          fresh(check, task) &&
          check.policyRevision === policy?.revision &&
          same(check.dossier, ref(dossier)) &&
          check.deliveryEligible &&
          !closed(task),
      },
    };
  }
  read(raw: unknown): UserResearchReadPage {
    const input = ReadUserResearchInputSchema.parse(raw),
      view = this.get({ taskId: input.taskId });
    if (view.freshness === 'UNAVAILABLE')
      fail('RESEARCH_ARTIFACT_INVALID', 'Research records cannot be read completely');
    if (view.freshness === 'STALE')
      fail(
        'RESEARCH_STALE',
        'A model cannot read old dossier content after its source versions changed',
      );
    let rows: unknown[] = [];
    if (input.section === 'summary')
      rows = [
        {
          policy: view.policy
            ? {
                taskId: view.policy.taskId,
                revision: view.policy.revision,
                kind: view.policy.kind,
                artifactHash: view.policy.artifactHash,
              }
            : null,
          dossier: view.dossier,
          check: view.check
            ? {
                id: view.check.id,
                artifactHash: view.check.artifactHash,
                deliveryEligible: view.check.deliveryEligible,
              }
            : null,
          unknownCoverage: view.unknownCoverage,
          totalCounts: {
            claims: view.draft?.claims.length ?? 0,
            sources: view.draft?.sources.length ?? 0,
            analyses: view.draft?.analyses.length ?? 0,
            links: view.draft?.links.length ?? 0,
            unresolved: view.draft?.unresolved.length ?? 0,
            checks: view.check?.items.length ?? 0,
          },
        },
      ];
    else if (input.section === 'checks') rows = view.check?.items ?? [];
    else rows = view.draft?.[input.section] ?? [];
    if (input.offset > rows.length)
      fail('RESEARCH_CURSOR_INVALID', 'Research page is outside the registered section');
    const items = rows.slice(input.offset, input.offset + input.limit);
    const page = (): UserResearchReadPage => ({
      taskId: input.taskId,
      dossier: view.dossier ? ref(view.dossier) : null,
      section: input.section,
      items,
      total: rows.length,
      nextOffset: input.offset + items.length < rows.length ? input.offset + items.length : null,
      freshness: view.freshness,
      assurance: 'research-records-not-scientific-verification',
    });
    while (encodedBytes(page()) > L.readBytes && items.length > 1) items.pop();
    if (encodedBytes(page()) > L.readBytes)
      fail('RESEARCH_READ_LIMIT', 'One complete research record exceeds the tool page allocation');
    return page();
  }
  verifyDelivery(
    task: Task,
    candidate: { turnId: string; artifactHash: string },
    rawAck?: unknown,
  ): ResearchDeliveryReceipt | null {
    if (!this.policy(task.id)) return null;
    const policy = this.verifyPolicy(task.id),
      ack = ResearchDeliveryAcknowledgmentSchema.safeParse(rawAck);
    if (!ack.success)
      fail(
        'RESEARCH_DELIVERY_ACK_REQUIRED',
        'Explicit current-dossier acknowledgment of unverified coverage is required',
      );
    const current = this.host.state(task.id).candidate,
      dossier = this.current(task.id),
      check = this.lastCheck(task.id);
    if (
      !current ||
      current.turnId !== candidate.turnId ||
      current.artifactHash !== candidate.artifactHash ||
      current.inputVersion !== task.inputVersion ||
      current.contractVersion !== task.contractVersion ||
      !dossier ||
      !check ||
      check.taskId !== task.id ||
      !fresh(dossier, task) ||
      !fresh(check, task) ||
      dossier.policyRevision !== policy.revision ||
      check.policyRevision !== policy.revision ||
      ack.data.policyRevision !== policy.revision ||
      !same(ref(dossier), ack.data.dossier) ||
      !same(check.dossier, ref(dossier)) ||
      ack.data.checkId !== check.id
    )
      fail('RESEARCH_STALE', 'Candidate, dossier, policy or check changed before delivery review');
    let proposal: { kind: string; researchDossierRef?: unknown };
    try {
      proposal = JSON.parse(
        this.artifacts.read(candidate.artifactHash, 65536).toString('utf8'),
      ) as typeof proposal;
      const explicit = ResearchDossierRefSchema.safeParse(proposal.researchDossierRef);
      const associated =
        dossier.provenance.kind === 'USER' &&
        dossier.candidateAssociation &&
        same(dossier.candidateAssociation, {
          turnId: candidate.turnId,
          artifactHash: candidate.artifactHash,
        });
      if (
        proposal.kind !== 'candidate' ||
        (!(explicit.success && same(explicit.data, ref(dossier))) && !associated)
      )
        throw new Error('Unbound candidate');
      const { artifactHash, ...body } = check;
      if (!same(JSON.parse(this.artifacts.read(artifactHash, L.draftBytes).toString('utf8')), body))
        throw new Error('Check metadata differs');
    } catch {
      fail(
        'RESEARCH_ARTIFACT_INVALID',
        'Final candidate or check evidence is missing, corrupt or not exact-bound',
      );
    }
    const draft = this.readDraft(dossier),
      { items: results, usage: verificationUsage } = this.checks(task, draft);
    if (
      !check.deliveryEligible ||
      check.items.some((item) => item.status !== 'PASS') ||
      !same(check.items, results) ||
      results.some((item) => item.status !== 'PASS')
    )
      fail(
        'RESEARCH_EVIDENCE_REQUIRED',
        'Declared evidence failed, is incomplete or no longer matches its check',
      );
    const equalSet = (a: string[], b: readonly string[]) => same([...a].sort(), [...b].sort());
    const unresolved = draft.unresolved.filter((item) => !item.required).map((item) => item.id),
      hypotheses = draft.claims.filter((item) => item.type === 'HYPOTHESIS').map((item) => item.id);
    if (
      !equalSet(ack.data.acknowledgedUnknownCoverage, RESEARCH_UNKNOWN_COVERAGE) ||
      !equalSet(ack.data.acknowledgedUnresolvedIds, unresolved) ||
      !equalSet(ack.data.acknowledgedHypothesisIds, hypotheses)
    )
      fail(
        'RESEARCH_DELIVERY_ACK_REQUIRED',
        'Acknowledge every current unverified coverage, hypothesis and nonrequired unresolved item',
      );
    return {
      verificationUsage,
      ...versions(task),
      policyRevision: policy.revision,
      policyArtifactHash: policy.artifactHash,
      dossier: ref(dossier),
      checkId: check.id,
      checkArtifactHash: check.artifactHash,
      candidateTurnId: candidate.turnId,
      candidateArtifactHash: candidate.artifactHash,
      unknownCoverage: [...RESEARCH_UNKNOWN_COVERAGE],
      acknowledgedUnresolvedIds: [...unresolved],
      acknowledgedHypothesisIds: [...hypotheses],
      assurance: 'human-reviewed-delivery-with-limited-check-coverage',
    };
  }
}
