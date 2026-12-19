import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson, type Task, type Operation } from '../packages/contracts/src/index.js';
import {
  ResearchDraftSchema,
  ResearchPatchSchema,
  ResearchToolCallSchema,
  RESEARCH_UNKNOWN_COVERAGE,
  RESEARCH_LIMITS,
  type ResearchDraft,
  type ResearchDossierRef,
  type ResearchHost,
  type ResearchProvenance,
  type ResearchVerification,
} from '../packages/contracts/src/research.js';
import { ResearchToolResultSchema } from '../packages/contracts/src/research-tool.js';
import type { UserTaskState, UserTurnRecord } from '../packages/contracts/src/user-task.js';
import { ResearchAuthority } from '../packages/kernel/src/research-state.js';
import { EvidenceViewAuthority } from '../packages/kernel/src/evidence-view-state.js';
import type { ClusterScope, ClusterTurn } from '../packages/contracts/src/cluster.js';
import { Engine } from '../packages/kernel/src/engine.js';
import { Store, ArtifactStore } from '../packages/storage/src/index.js';
import { checkPairedMetrics } from '../packages/verification/src/research-data.js';

const environments: Array<{ dir: string; store: Store }> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const { dir, store } of environments.splice(0)) {
    store.close();
    if (
      dirname(resolve(dir)) !== resolve(tmpdir()) ||
      !basename(dir).startsWith('horae-research-state-')
    )
      throw new Error('UNSAFE_TEST_CLEANUP');
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'horae-research-state-')),
    store = new Store(dir),
    artifacts = new ArtifactStore(dir);
  environments.push({ dir, store });
  const id = randomUUID(),
    owner = { id, epoch: store.claimOwner(id, Date.now(), 60000) },
    engine = new Engine(store, artifacts, owner);
  store.putRecord('connection', 'offline', {
    id: 'offline',
    label: 'Offline',
    provider: 'openai',
    model: 'offline',
    revision: 1,
    credentialRef: randomUUID(),
    verification: 'UNTESTED',
    deleted: false,
  });
  const zero = { numerator: 0, denominator: 1 };
  engine.userCreate('task', {
    mode: 'research',
    goal: 'Evaluate a scoped research report without asserting scientific truth.',
    connectionId: 'offline',
    connectionRevision: 1,
    budgetMicroUsd: 10000,
    maxOutputTokens: 100,
    priceProfile: {
      id: 'price',
      revision: 1,
      provider: 'openai',
      model: 'offline',
      usageProfile: 'openai-responses-text-v1',
      currency: 'USD',
      unit: 'microUSD',
      requestShape: 'text-single-standard-no-tools-v1',
      rates: {
        input: zero,
        cachedInput: zero,
        output: zero,
        cacheWriteShort: zero,
        cacheWriteLong: zero,
      },
      fixedRequestMicroUsd: 10,
      inputTokenCeiling: 10000,
      outputTokenCeiling: 100,
      provenance: {
        kind: 'user-configured',
        reference: 'Offline state-machine fixture, no model/API execution',
      },
    },
  });
  const task = () => store.getRecord<Task>('task', 'task')!;
  const update = (changes: Partial<Task>) =>
    store.putRecord('task', 'task', { ...task(), ...changes });
  let blocker: string | null = null,
    sourceStatus: ResearchVerification['status'] = 'PASS',
    throwVerifier = false;
  const sourceHash = artifacts.put(
    canonicalJson({
      version: 1,
      kind: 'paired-observations',
      rows: [
        { id: 'a', baseline: 3, candidate: 2 },
        { id: 'b', baseline: 5, candidate: 2 },
      ],
    }),
  ).hash;
  const knownRead = artifacts.put(
    'Trusted resolver test witness; actual read authentication is separately tested in research-sources.',
  ).hash;
  const observed = vi.fn((_ignored?: string) => {}),
    resolvers = vi.fn(() => {});
  // This host isolates dossier state-machine behavior. It uses actual artifact
  // bytes and the real paired-data checker, not a mocked numerical PASS. Root
  // read authentication belongs to the dedicated source-resolver suite.
  const host: ResearchHost = {
    task: () => task(),
    state: () => store.getRecord<UserTaskState>('user-state', 'task')!,
    quiescent: (_task, ignored) => {
      observed(ignored);
      return blocker;
    },
    save: (value, event, payload) => {
      value.revision++;
      store.putRecord('task', value.id, value);
      store.appendEvent({ taskId: value.id, type: event, payload });
    },
    createResolver: () => {
      resolvers();
      return {
        stats: () => ({ scannedBytes: artifacts.read(sourceHash).length * 2, physicalReads: 2 }),
        verifySource: (source) => {
          if (throwVerifier) throw new Error('internal');
          const bytes = artifacts
            .read(source.artifactHash, 65536)
            .subarray(source.offsetBytes, source.offsetBytes + source.bytesLength);
          return {
            status: sourceStatus,
            reason:
              sourceStatus === 'PASS'
                ? 'Exact frozen source bytes registered in this unit resolver'
                : 'Source no longer admissible',
            scopeArtifactHashes: [source.artifactHash, knownRead],
            observed: {
              contentHash: createHash('sha256').update(bytes).digest('hex'),
              startLine: 1,
              endLine: 1,
              size: bytes.length,
              text: 'NEVER_EXPOSE_INTERNAL_SOURCE_TEXT',
            },
          };
        },
        verifyAnalysis: (analysis, sources) => {
          const source = sources.find((value) => value.id === analysis.dataSourceId)!;
          const {
            coverage: _coverage,
            studyValidity: _studyValidity,
            ...result
          } = checkPairedMetrics(artifacts.read(source.artifactHash, 65536), analysis);
          return { ...result, scopeArtifactHashes: [source.artifactHash] };
        },
      };
    },
  };
  const authority = new ResearchAuthority(store, artifacts, host);
  const get = () => authority.get({ taskId: 'task' });
  const enable = () =>
    authority.enable({
      taskId: 'task',
      expectedRevision: task().revision,
      reason: 'Explicit user opt-in.',
    });
  const source: ResearchDraft['sources'][number] = {
    id: 'data',
    kind: 'PROJECT',
    toolRequestId: 'read',
    toolReceiptArtifactHash: knownRead,
    toolResultArtifactHash: knownRead,
    artifactHash: sourceHash,
    offsetBytes: 0,
    bytesLength: artifacts.read(sourceHash).length,
    project: { snapshotId: 'snapshot', manifestHash: knownRead, path: 'observations.json' },
  };
  const draft = (): ResearchDraft => ({
    title: 'Paired frozen data report',
    claims: [
      {
        id: 'difference',
        revision: 1,
        text: 'On these two frozen observations the candidate mean is lower by two.',
        type: 'DATA_OBSERVATION',
        scope: 'Only these two user-provided observations; no population or causal claim.',
        assumptions: ['User-provided observations are not authenticated'],
        dependsOn: [],
        required: true,
      },
    ],
    sources: [source],
    analyses: [
      {
        id: 'metrics',
        kind: 'paired-metrics-v1',
        dataSourceId: 'data',
        protocol: { metric: 'MEAN_PAIRED_DIFFERENCE', missing: 'REJECT' },
        reported: { n: 2, baselineMean: 4, candidateMean: 2, meanDifference: -2 },
      },
    ],
    links: [
      {
        id: 'difference-metrics',
        claimId: 'difference',
        evidence: { kind: 'ANALYSIS', analysisId: 'metrics' },
        relation: 'SUPPORTS',
        rationale: 'Arithmetic consistency on the frozen table only.',
      },
    ],
    unresolved: [],
  });
  const dossierRef = (): ResearchDossierRef => {
    const dossier = get().dossier!;
    return { id: dossier.id, revision: dossier.revision, artifactHash: dossier.artifactHash };
  };
  const propose = (value = draft(), provenance?: ResearchProvenance) =>
    authority.propose(
      {
        taskId: 'task',
        expectedRevision: task().revision,
        expectedPolicyRevision: 1,
        dossierId: get().dossier?.id ?? 'dossier',
        expectedDossierRevision: get().dossier?.revision ?? 0,
        draft: value,
      },
      provenance,
    );
  const patch = (value: unknown, provenance?: ResearchProvenance) =>
    authority.patch(
      {
        taskId: 'task',
        expectedRevision: task().revision,
        expectedPolicyRevision: 1,
        dossierId: get().dossier?.id ?? 'dossier',
        expectedDossierRevision: get().dossier?.revision ?? 0,
        patch: value,
      },
      provenance,
    );
  const check = (provenance?: ResearchProvenance) =>
    authority.check(
      {
        taskId: 'task',
        expectedRevision: task().revision,
        expectedPolicyRevision: 1,
        dossier: dossierRef(),
      },
      provenance,
    );
  const candidate = (bind = true) => {
    const artifactHash = artifacts.put(
      canonicalJson({
        version: 1,
        kind: 'candidate',
        message: 'Scoped research delivery',
        frontier: { summary: 'Delivery', nextSteps: [], unresolved: [] },
        ...(bind ? { researchDossierRef: dossierRef() } : {}),
      }),
    ).hash;
    const value = { turnId: randomUUID(), artifactHash };
    const state = store.getRecord<UserTaskState>('user-state', 'task')!;
    state.candidate = {
      ...value,
      inputVersion: task().inputVersion,
      contractVersion: task().contractVersion,
    };
    store.putRecord('user-state', 'task', state);
    return value;
  };
  const ack = () => ({
    policyRevision: 1,
    dossier: dossierRef(),
    checkId: get().check!.id,
    acknowledgedUnknownCoverage: [...RESEARCH_UNKNOWN_COVERAGE],
    acknowledgedUnresolvedIds: get()
      .draft!.unresolved.filter((item) => !item.required)
      .map((item) => item.id),
    acknowledgedHypothesisIds: get()
      .draft!.claims.filter((item) => item.type === 'HYPOTHESIS')
      .map((item) => item.id),
  });
  const model = (reasoning = false): ResearchProvenance => {
    // Trusted settled-root-turn persistence fixture, not an SDK quality claim.
    const operationId = randomUUID(),
      turnId = randomUUID(),
      artifactHash = artifacts.put(
        canonicalJson({
          version: 1,
          kind: 'progress',
          message: 'Root proposal provenance',
          frontier: { summary: 'Root', nextSteps: [], unresolved: [] },
        }),
      ).hash;
    const operation: Operation = {
      id: operationId,
      taskId: 'task',
      attemptId: randomUUID(),
      ownerEpoch: task().ownerEpoch,
      authorizationVersion: task().authorizationVersion,
      inputVersion: task().inputVersion,
      contractVersion: task().contractVersion,
      capability: 'model.generate',
      resourceKey: 'offline',
      reserve: 10,
      actualCost: 10,
      status: 'SUCCEEDED',
      effectOutcome: 'SUCCEEDED',
      arguments: {},
      replayPolicy: 'NEVER',
      artifactHash,
    };
    const turn: UserTurnRecord = {
      id: turnId,
      taskId: 'task',
      runId: 'run',
      ordinal: 1,
      turnKey: randomUUID(),
      inputVersion: task().inputVersion,
      contractVersion: task().contractVersion,
      operationId,
      status: 'SETTLED',
      contextArtifactHash: artifactHash,
      requestArtifactHash: artifactHash,
      responseArtifactHash: artifactHash,
      proposalKind: 'progress',
      ...(reasoning
        ? {
            reasoning: {
              workUnitId: 'unit',
              epoch: 1,
              inputVersion: 1,
              contractVersion: 1,
              authorizationVersion: 1,
              ownerEpoch: 1,
            },
          }
        : {}),
    };
    store.putRecord('operation', operationId, operation);
    store.putRecord('user-turn', turnId, turn);
    return { kind: 'ROOT_MODEL', operationId, turnId };
  };
  return {
    dir,
    store,
    artifacts,
    task,
    update,
    authority,
    get,
    enable,
    draft,
    propose,
    patch,
    check,
    candidate,
    ack,
    model,
    dossierRef,
    observed,
    resolvers,
    setBlocker: (value: string | null) => {
      blocker = value;
    },
    setSourceStatus: (value: ResearchVerification['status']) => {
      sourceStatus = value;
    },
    setVerifierError: () => {
      throwVerifier = true;
    },
  };
}
function persistent(store: Store) {
  return canonicalJson({
    records: store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    events: store.db.prepare('SELECT * FROM events ORDER BY seq').all(),
    receipts: store.db.prepare('SELECT * FROM receipts ORDER BY id').all(),
  });
}

describe('scoped evidence view and root acceptance', () => {
  function prepare() {
    const e = fixture();
    e.enable();
    e.propose();
    e.update({
      allowedCapabilities: [...e.task().allowedCapabilities, 'research.read', 'research.patch'],
    });
    const scope = { id: 'worker', taskId: 'task', epoch: 1 } as ClusterScope;
    e.store.putRecord('cluster-scope', scope.id, scope);
    const authority = new EvidenceViewAuthority(e.store, e.artifacts);
    const view = authority.issue(e.task(), scope, {
      viewId: 'view',
      scopeId: scope.id,
      dossier: e.dossierRef(),
      selection: { claims: ['difference'] },
      editableKinds: ['claims', 'unresolved'],
      allowNewKinds: ['unresolved'],
    });
    const turn = { id: 'scoped-turn', operationId: 'scoped-operation' } as ClusterTurn;
    return { ...e, scope, evidence: authority, evidenceView: view, turn };
  }
  function proposePatch(e: ReturnType<typeof prepare>) {
    e.evidence.execute(e.task(), e.scope, e.turn, {
      name: 'research.view.read',
      arguments: {
        viewId: 'view',
        viewHash: e.evidenceView.viewHash,
        section: 'claims',
        offset: 0,
        limit: 1,
      },
    });
    return e.evidence.execute(e.task(), e.scope, e.turn, {
      name: 'research.patch.propose',
      arguments: {
        patchId: 'patch',
        viewId: 'view',
        viewHash: e.evidenceView.viewHash,
        baseDossierRevision: e.evidenceView.dossier.revision,
        readSet: e.evidenceView.objects,
        patch: {
          upsertClaims: [{ ...e.draft().claims[0]!, text: 'Updated bounded interpretation.' }],
        },
        reason: 'Improve interpretation',
        counterexamples: ['Alternate explanation remains'],
        unresolved: ['Need independent replication'],
      },
    });
  }
  it('requires actual scoped reads, keeps proposals local, and rebases only unrelated changes', () => {
    const e = prepare();
    expect(() =>
      e.evidence.execute(e.task(), e.scope, e.turn, {
        name: 'research.patch.propose',
        arguments: {
          patchId: 'unread',
          viewId: 'view',
          viewHash: e.evidenceView.viewHash,
          baseDossierRevision: 1,
          readSet: e.evidenceView.objects,
          patch: { upsertClaims: [e.draft().claims[0]!] },
          reason: 'attempt',
          counterexamples: [],
          unresolved: [],
        },
      }),
    ).toThrow('actually returned');
    proposePatch(e);
    expect(e.get().draft!.claims[0]!.text).toBe(e.draft().claims[0]!.text);
    e.patch({
      upsertUnresolved: [{ id: 'root-new', text: 'Unrelated new question', required: false }],
    });
    const receipt = e.evidence.accept(
      e.task(),
      'patch',
      e.dossierRef(),
      { kind: 'USER' },
      (input, source) => e.authority.patch(input, source),
    );
    expect(receipt).toMatchObject({
      rebased: true,
      proposedBy: 'scoped-operation',
      counterexamples: ['Alternate explanation remains'],
    });
    expect(e.get().draft!.claims[0]!.text).toBe('Updated bounded interpretation.');
    expect(e.get().draft!.unresolved[0]!.id).toBe('root-new');
    expect(e.get().dossier!.provenance.workerPatch).toMatchObject({
      patchId: 'patch',
      scopeId: 'worker',
    });
    const revision = e.get().dossier!.revision;
    e.evidence.accept(e.task(), 'patch', e.dossierRef(), { kind: 'USER' }, () => {
      throw new Error('duplicate commit');
    });
    expect(e.get().dossier!.revision).toBe(revision);
  });
  it('rejects changed read versions and revoked views without committing a partial patch', () => {
    const e = prepare();
    proposePatch(e);
    e.patch({
      upsertClaims: [{ ...e.draft().claims[0]!, text: 'Root already changed this claim' }],
    });
    const before = persistent(e.store);
    expect(() =>
      e.evidence.accept(e.task(), 'patch', e.dossierRef(), { kind: 'USER' }, (input, source) =>
        e.authority.patch(input, source),
      ),
    ).toThrow('claims');
    expect(persistent(e.store)).toBe(before);
    e.update({ authorizationVersion: e.task().authorizationVersion + 1 });
    expect(() =>
      e.evidence.execute(e.task(), e.scope, e.turn, {
        name: 'research.view.read',
        arguments: {
          viewId: 'view',
          viewHash: e.evidenceView.viewHash,
          section: 'claims',
          offset: 0,
          limit: 1,
        },
      }),
    ).toThrow('No current scoped');
  });
});

describe('same-root research dossier authority', () => {
  it('keeps old tasks unopted-in and enables only an explicit quiescent Metis boundary without a run or budget change', () => {
    const e = fixture(),
      before = e.task();
    expect(e.get().policy).toBeNull();
    expect(
      e.authority.verifyDelivery(e.task(), { turnId: 'none', artifactHash: 'a'.repeat(64) }),
    ).toBeNull();
    e.update({ mode: 'coding' });
    expect(() => e.enable()).toThrow(/Only Metis/);
    e.update({ mode: 'research' });
    e.setBlocker('UNRESOLVED_OPERATION');
    expect(() => e.enable()).toThrow(/UNRESOLVED_OPERATION/);
    e.setBlocker(null);
    e.enable();
    expect(e.get().policy).toMatchObject({ revision: 1, kind: 'provenance-review-v1' });
    expect(e.task().budgetLimit).toBe(before.budgetLimit);
    expect(e.task().spent).toBe(before.spent);
    expect(e.store.listRecords('user-run')).toHaveLength(0);
    const revision = e.task().revision;
    e.enable();
    expect(e.task().revision).toBe(revision);
  });
  it('rejects stale policy/task/dossier CAS and preserves immutable versions', () => {
    const e = fixture();
    e.enable();
    const first = e.propose().dossier!;
    const oldBytes = e.artifacts.read(first.artifactHash).toString();
    e.patch({ title: 'Revised report title' });
    expect(e.dossierRef().revision).toBe(2);
    expect(e.artifacts.read(first.artifactHash).toString()).toBe(oldBytes);
    expect(() =>
      e.authority.propose({
        taskId: 'task',
        expectedRevision: e.task().revision,
        expectedPolicyRevision: 1,
        dossierId: 'dossier',
        expectedDossierRevision: 1,
        draft: e.draft(),
      }),
    ).toThrow(/dossier changed/);
    expect(() =>
      e.authority.check({
        taskId: 'task',
        expectedRevision: e.task().revision - 1,
        expectedPolicyRevision: 1,
        dossier: e.dossierRef(),
      }),
    ).toThrow(/Task changed/);
    expect(() =>
      e.authority.check({
        taskId: 'task',
        expectedRevision: e.task().revision,
        expectedPolicyRevision: 2,
        dossier: e.dossierRef(),
      }),
    ).toThrow(/policy/);
  });
  it('rejects unregistered references, cycles, duplicate IDs and oversized drafts/patches', () => {
    const e = fixture(),
      draft = e.draft();
    draft.claims[0]!.dependsOn = ['difference'];
    expect(ResearchDraftSchema.safeParse(draft).success).toBe(false);
    expect(
      ResearchDraftSchema.safeParse({
        ...e.draft(),
        links: [{ ...e.draft().links[0], claimId: 'missing' }],
      }).success,
    ).toBe(false);
    expect(
      ResearchDraftSchema.safeParse({
        ...e.draft(),
        claims: [e.draft().claims[0], e.draft().claims[0]],
      }).success,
    ).toBe(false);
    expect(ResearchPatchSchema.safeParse({}).success).toBe(false);
    expect(
      ResearchPatchSchema.safeParse({
        upsertClaims: [e.draft().claims[0]],
        removeClaimIds: ['difference'],
      }).success,
    ).toBe(false);
    expect(
      ResearchPatchSchema.safeParse({
        upsertClaims: Array.from({ length: 16 }, (_, n) => ({
          ...e.draft().claims[0],
          id: `claim-${n}`,
          text: 'x'.repeat(8192),
        })),
      }).success,
    ).toBe(false);
  });
  it('supports building an over-64KiB dossier by bounded CAS patches and rejects empty delivery', () => {
    const e = fixture();
    e.enable();
    e.patch({ title: 'Incremental report' });
    expect(e.check().check!.deliveryEligible).toBe(false);
    for (let batch = 0; batch < 3; batch++)
      e.patch({
        upsertClaims: Array.from({ length: 8 }, (_, n) => ({
          id: `hyp-${batch}-${n}`,
          revision: 1,
          type: 'HYPOTHESIS',
          text: 'x'.repeat(3000),
          scope: 'Unverified hypothesis',
          assumptions: [],
          dependsOn: [],
          required: false,
        })),
      });
    expect(e.artifacts.read(e.dossierRef().artifactHash).length).toBeGreaterThan(65536);
    const pages: string[] = [];
    let offset = 0;
    do {
      const page = e.authority.read({ taskId: 'task', section: 'claims', offset, limit: 16 });
      expect(Buffer.byteLength(canonicalJson(page))).toBeLessThanOrEqual(32768);
      pages.push(...page.items.map((item) => (item as { id: string }).id));
      if (page.nextOffset === null) break;
      offset = page.nextOffset;
    } while (true);
    expect(new Set(pages).size).toBe(24);
  });
  it('rejects unreadable oversized single records and admits a complete 24KiB record inside the full tool envelope', () => {
    const e = fixture();
    e.enable();
    const claim: ResearchDraft['claims'][number] = {
      id: 'boundary',
      revision: 1,
      text: 'x'.repeat(8192),
      type: 'HYPOTHESIS',
      scope: 's'.repeat(4096),
      assumptions: Array.from({ length: 5 }, () => 'a'.repeat(2048)),
      dependsOn: [],
      required: false,
    };
    const base = { ...claim, assumptions: [...claim.assumptions, ''] };
    const remaining = RESEARCH_LIMITS.recordBytes - Buffer.byteLength(canonicalJson(base));
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThan(2048);
    claim.assumptions.push('b'.repeat(remaining));
    expect(Buffer.byteLength(canonicalJson(claim))).toBe(RESEARCH_LIMITS.recordBytes);
    const draft = e.draft();
    draft.claims = [claim];
    draft.links = [];
    const tooLarge = structuredClone(draft);
    tooLarge.claims[0]!.assumptions[5] += 'c';
    const rejected = ResearchDraftSchema.safeParse(tooLarge);
    expect(rejected.success).toBe(false);
    if (!rejected.success)
      expect(rejected.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ['claims', 0],
            message: expect.stringContaining('24KiB'),
          }),
        ]),
      );
    const before = persistent(e.store);
    expect(() => e.propose(tooLarge)).toThrow(/24KiB/);
    expect(persistent(e.store)).toBe(before);
    e.propose(draft);
    const page = e.authority.read({ taskId: 'task', section: 'claims', limit: 1 });
    expect(page.items).toEqual([claim]);
    expect(page.nextOffset).toBeNull();
    const envelope = ResearchToolResultSchema.parse({
      taskId: 'task',
      research: { policyRevision: 1, policyArtifactHash: e.get().policy!.artifactHash },
      status: 'OK',
      scannedBytes: 0,
      physicalReads: 0,
      payload: { kind: 'page', page },
    });
    expect(Buffer.byteLength(canonicalJson(envelope))).toBeLessThanOrEqual(
      RESEARCH_LIMITS.readBytes,
    );
    const large = structuredClone(draft);
    large.claims[0]!.assumptions = Array.from({ length: 16 }, () => 'a'.repeat(2048));
    expect(() => e.propose(large)).toThrow(/24KiB/);
  });
  it('restores externalized unresolved obligations by bounded pages and exposes section counts without full summary text', () => {
    const e = fixture();
    e.enable();
    const draft = e.draft();
    draft.unresolved = Array.from({ length: 21 }, (_, n) => ({
      id: `question-${n}`,
      text: `Unresolved obligation ${n}: ` + 'x'.repeat(3000),
      required: n === 20,
    }));
    e.propose(draft);
    const before = persistent(e.store),
      summary = e.authority.read({ taskId: 'task', section: 'summary' });
    expect(summary.items[0]).toMatchObject({
      totalCounts: { claims: 1, sources: 1, analyses: 1, links: 1, unresolved: 21, checks: 0 },
    });
    expect(canonicalJson(summary)).not.toContain('Unresolved obligation');
    const retrieved: unknown[] = [];
    let offset = 0;
    for (;;) {
      const page = e.authority.read({ taskId: 'task', section: 'unresolved', offset, limit: 8 });
      expect(page).toMatchObject({ section: 'unresolved', total: 21, freshness: 'CURRENT' });
      expect(Buffer.byteLength(canonicalJson(page))).toBeLessThanOrEqual(RESEARCH_LIMITS.readBytes);
      const parsed = ResearchToolResultSchema.parse({
        taskId: 'task',
        research: { policyRevision: 1, policyArtifactHash: e.get().policy!.artifactHash },
        status: 'OK',
        scannedBytes: 0,
        physicalReads: 0,
        payload: { kind: 'page', page },
      });
      expect(parsed.status).toBe('OK');
      retrieved.push(...page.items);
      if (page.nextOffset === null) break;
      offset = page.nextOffset;
    }
    expect(retrieved).toEqual(draft.unresolved);
    expect(persistent(e.store)).toBe(before);
  });
  it('authenticates root model provenance and rejects reasoning, worker, missing and unsettled sources', () => {
    const e = fixture();
    e.enable();
    expect(() =>
      e.propose(e.draft(), { kind: 'ROOT_MODEL', turnId: 'missing', operationId: 'missing' }),
    ).toThrow(/successful current root/);
    expect(() => e.propose(e.draft(), e.model(true))).toThrow(/successful current root/);
    const worker = e.model();
    if (worker.kind !== 'ROOT_MODEL') throw new Error('fixture');
    e.store.putRecord('cluster-turn', 'worker', {
      taskId: 'task',
      operationId: worker.operationId,
    });
    expect(() => e.propose(e.draft(), worker)).toThrow(/Scoped workers/);
    const unsettled = e.model();
    if (unsettled.kind !== 'ROOT_MODEL') throw new Error('fixture');
    e.store.putRecord('operation', unsettled.operationId, {
      ...e.store.getRecord<object>('operation', unsettled.operationId),
      status: 'UNKNOWN',
    });
    expect(() => e.propose(e.draft(), unsettled)).toThrow(/successful current root/);
    expect(e.propose(e.draft(), e.model()).dossier!.provenance.kind).toBe('ROOT_MODEL');
  });
  it('prevents model obligation deletion/type downgrade/new chains but permits claim improvement with actor-monotonic revisions', () => {
    const e = fixture();
    e.enable();
    e.propose();
    const model = e.model();
    expect(() =>
      e.patch({ removeClaimIds: ['difference'], removeLinkIds: ['difference-metrics'] }, model),
    ).toThrow(/required claim/);
    expect(() =>
      e.patch({ upsertClaims: [{ ...e.draft().claims[0], type: 'HYPOTHESIS' }] }, model),
    ).toThrow(/required claim/);
    expect(() =>
      e.authority.propose(
        {
          taskId: 'task',
          expectedRevision: e.task().revision,
          expectedPolicyRevision: 1,
          dossierId: 'new-chain',
          expectedDossierRevision: 0,
          draft: e.draft(),
        },
        model,
      ),
    ).toThrow(/explicit user/);
    e.patch(
      {
        upsertClaims: [
          {
            ...e.draft().claims[0],
            text: 'A narrower scoped observed difference.',
            scope: 'This exact frozen sample only',
          },
        ],
      },
      model,
    );
    expect(e.get().draft!.claims[0]!.revision).toBe(2);
    expect(() => e.patch({ upsertClaims: [e.draft().claims[0]] }, model)).toThrow(
      /pin their current revision/,
    );
  });
  it('allows explicit user revisions of obligations but rejects removed claim ID reuse', () => {
    const e = fixture();
    e.enable();
    e.propose();
    const removed = e.draft();
    removed.claims = [];
    removed.links = [];
    e.propose(removed);
    expect(() => e.propose(e.draft())).toThrow(/cannot be reused/);
    const newDraft = e.draft();
    newDraft.claims[0]!.id = 'new-claim';
    newDraft.links[0]!.claimId = 'new-claim';
    expect(
      e.authority.propose({
        taskId: 'task',
        expectedRevision: e.task().revision,
        expectedPolicyRevision: 1,
        dossierId: 'user-new-chain',
        expectedDossierRevision: 0,
        draft: newDraft,
      }).dossier!.previousDossier,
    ).not.toBeNull();
  });
  it('binds the projected comparison to a checked dossier revision and keeps judgments separate from arithmetic', () => {
    const e = fixture();
    e.enable();
    const draft = e.draft(),
      claim = draft.claims[0]!;
    const labels = {
      dataset: 'sample-v1',
      split: 'dev',
      metric: 'loss',
      aggregation: 'equal',
      unit: 'scalar',
      budget: 'same',
    };
    claim.comparison = { baseline: labels, candidate: labels, direction: 'LOWER' };
    claim.qualifiedConclusion = 'Only these two paired records.';
    const pending = e.propose(draft, e.model());
    expect(pending.claimReview).toMatchObject({ checked: false, unassessed: 1 });
    const checked = e.check();
    expect(checked.check?.deliveryEligible).toBe(true);
    expect(checked.claimReview).toMatchObject({
      checked: true,
      unassessed: 0,
      limited: 0,
      pendingIds: [],
    });
    expect(e.authority.read({ taskId: 'task', section: 'assessments' }).items).toMatchObject([
      {
        claimId: 'difference',
        status: 'DECLARED_SUPPORT',
        dossierSubmittedBy: 'ROOT_MODEL',
        program: { direction: 'MATCH', comparability: 'LABELS_MATCH', evidence: 'PASSED_SCOPE' },
        semanticEntailment: 'NOT_CHECKED',
        qualifiedConclusion: claim.qualifiedConclusion,
      },
    ]);
    const relabelled = e.patch({
      upsertClaims: [{ ...claim, comparison: { ...claim.comparison, direction: 'HIGHER' } }],
    });
    expect(relabelled.check).toBeNull();
    expect(relabelled.claimReview?.checked).toBe(false);
    expect(e.authority.read({ taskId: 'task', section: 'checks' }).total).toBe(0);
    const conflict = e.check();
    expect(conflict.check?.items).toContainEqual(
      expect.objectContaining({
        coverage: 'DECLARED_DIRECTION',
        status: 'FAIL',
        targetId: 'difference',
      }),
    );
    expect(conflict.claimReview).toMatchObject({ conflicts: 1, pendingIds: ['difference'] });
    expect(conflict.check?.deliveryEligible).toBe(false);
    const candidate = e.candidate();
    expect(() => e.authority.verifyDelivery(e.task(), candidate, e.ack())).toThrow(
      /Declared evidence/,
    );
    e.update({ inputVersion: e.task().inputVersion + 1 });
    expect(e.get().claimReview).toBeUndefined();
    expect(e.get().assessments).toBeUndefined();
  });
  it('keeps competing records on the page and withholds a projection when a receipt is corrupt', () => {
    const e = fixture();
    e.enable();
    const draft = e.draft();
    draft.links.push({ ...draft.links[0]!, id: 'counter', relation: 'CONTRADICTS' });
    e.propose(draft);
    const checked = e.check();
    expect(checked.check?.deliveryEligible).toBe(true);
    expect(checked.assessments?.[0]).toMatchObject({
      status: 'CONFLICT',
      declared: { contradicts: 1, supports: 1 },
      program: { evidence: 'PASSED_SCOPE' },
    });
    unlinkSync(e.artifacts.pathFor(checked.check!.artifactHash));
    expect(e.get().check).toBeNull();
    expect(e.get().assessments?.[0]?.program.evidence).toBe('NOT_CHECKED');
  });
  it('checks real user-data negative differences with limited coverage and never copies resolver source text into receipts', () => {
    const e = fixture();
    e.enable();
    e.propose();
    const checked = e.check();
    expect(checked.check!.deliveryEligible).toBe(true);
    expect(
      checked.check!.items.find((item) => item.kind === 'NUMERIC_RECOMPUTATION'),
    ).toMatchObject({
      status: 'PASS',
      coverage: 'COMPUTATION_CONSISTENCY',
      recomputed: { n: 2, baselineMean: 4, candidateMean: 2, meanDifference: -2 },
    });
    expect(checked.check!.unknownCoverage).toEqual(RESEARCH_UNKNOWN_COVERAGE);
    expect(canonicalJson(checked)).not.toContain('NEVER_EXPOSE_INTERNAL_SOURCE_TEXT');
    expect(e.resolvers).toHaveBeenCalledTimes(1);
    expect(e.task().status).toBe('READY');
  });
  it.each(['FAIL', 'INCONCLUSIVE', 'HARNESS_ERROR'] as const)(
    'declared source %s cannot be waived by human acknowledgment',
    (status) => {
      const e = fixture();
      e.enable();
      e.propose();
      e.setSourceStatus(status);
      e.check();
      const candidate = e.candidate();
      expect(() => e.authority.verifyDelivery(e.task(), candidate, e.ack())).toThrow(
        /Declared evidence/,
      );
    },
  );
  it('wrong reported metrics and missing non-hypothesis basis fail even when the claim is not required', () => {
    const e = fixture();
    e.enable();
    const wrong = e.draft();
    wrong.analyses[0]!.reported.meanDifference = 2;
    e.propose(wrong);
    expect(
      e.check().check!.items.find((item) => item.kind === 'NUMERIC_RECOMPUTATION')?.status,
    ).toBe('FAIL');
    const next = {
      ...wrong,
      claims: [{ ...wrong.claims[0]!, revision: 2, required: false }],
      links: [],
    };
    e.propose(next);
    expect(e.check().check!.items.find((item) => item.targetKind === 'CLAIM')?.status).toBe('FAIL');
  });
  it('keeps required unresolved obligations blocking, while hypotheses and optional unknowns require exact explicit acknowledgment', () => {
    const e = fixture();
    e.enable();
    const draft = e.draft();
    draft.unresolved = [{ id: 'missing-study', text: 'A mandatory missing study', required: true }];
    e.propose(draft);
    expect(e.check().check!.deliveryEligible).toBe(false);
    expect(() => e.patch({ removeUnresolvedIds: ['missing-study'] }, e.model())).toThrow(
      /required unresolved/,
    );
    draft.unresolved[0]!.required = false;
    draft.claims.push({
      id: 'hypothesis',
      revision: 1,
      type: 'HYPOTHESIS',
      text: 'This might generalize.',
      scope: 'Unverified',
      assumptions: [],
      dependsOn: [],
      required: false,
    });
    e.propose(draft);
    e.check();
    const candidate = e.candidate(),
      ack = e.ack();
    expect(() =>
      e.authority.verifyDelivery(e.task(), candidate, { ...ack, acknowledgedUnknownCoverage: [] }),
    ).toThrow(/Acknowledge every/);
    expect(() =>
      e.authority.verifyDelivery(e.task(), candidate, { ...ack, acknowledgedHypothesisIds: [] }),
    ).toThrow(/Acknowledge every/);
    expect(() =>
      e.authority.verifyDelivery(e.task(), candidate, { ...ack, acknowledgedUnresolvedIds: [] }),
    ).toThrow(/Acknowledge every/);
    expect(e.authority.verifyDelivery(e.task(), candidate, ack)).toMatchObject({
      assurance: 'human-reviewed-delivery-with-limited-check-coverage',
      verificationUsage: { scannedBytes: expect.any(Number), physicalReads: 2 },
    });
    expect(e.task().status).toBe('READY');
  });
  it('binds a user dossier to an existing candidate without editing that candidate artifact', () => {
    const e = fixture();
    const candidate = e.candidate(false),
      original = e.artifacts.read(candidate.artifactHash).toString();
    e.enable();
    e.propose();
    e.check();
    expect(e.get().dossier!.candidateAssociation).toEqual(candidate);
    expect(e.authority.verifyDelivery(e.task(), candidate, e.ack())!.candidateArtifactHash).toBe(
      candidate.artifactHash,
    );
    expect(e.artifacts.read(candidate.artifactHash).toString()).toBe(original);
    const changed = e.candidate(false);
    expect(() => e.authority.verifyDelivery(e.task(), changed, e.ack())).toThrow(/not exact-bound/);
  });
  it('requires an explicit current dossier ref for model candidate delivery and revalidates sources at acceptance', () => {
    const e = fixture();
    e.enable();
    e.propose(e.draft(), e.model());
    e.check();
    const unbound = e.candidate(false);
    expect(() => e.authority.verifyDelivery(e.task(), unbound, e.ack())).toThrow(/not exact-bound/);
    const bound = e.candidate();
    expect(e.authority.verifyDelivery(e.task(), bound, e.ack())!.dossier).toEqual(e.dossierRef());
    e.setSourceStatus('FAIL');
    expect(() => e.authority.verifyDelivery(e.task(), bound, e.ack())).toThrow(/Declared evidence/);
  });
  it.each(['inputVersion', 'contractVersion', 'authorizationVersion', 'ownerEpoch'] as const)(
    'keeps opt-in sticky and old %s evidence historical, not model-readable or acceptable',
    (field) => {
      const e = fixture();
      e.enable();
      e.propose();
      e.check();
      const candidate = e.candidate(),
        ack = e.ack();
      e.update({ [field]: e.task()[field] + 1, mode: 'coding' });
      expect(e.get()).toMatchObject({ policy: { revision: 1 }, freshness: 'STALE' });
      expect(() => e.authority.read({ taskId: 'task', section: 'claims' })).toThrow(
        /old dossier content/,
      );
      expect(() => e.authority.verifyDelivery(e.task(), candidate, ack)).toThrow(
        /changed before delivery/,
      );
    },
  );
  it('invalidates old checks after a dossier patch and verifies candidate/check/policy source artifacts', () => {
    const e = fixture();
    e.enable();
    e.propose();
    e.check();
    const oldAck = e.ack();
    e.patch({ title: 'New revision' });
    const candidate = e.candidate();
    expect(() => e.authority.verifyDelivery(e.task(), candidate, oldAck)).toThrow(
      /changed before delivery/,
    );
    e.check();
    const ack = e.ack();
    unlinkSync(e.artifacts.pathFor(e.get().check!.artifactHash));
    expect(() => e.authority.verifyDelivery(e.task(), candidate, ack)).toThrow(/check evidence/);
    const policy = e.get().policy!;
    unlinkSync(e.artifacts.pathFor(policy.artifactHash));
    expect(e.get().freshness).toBe('UNAVAILABLE');
    expect(() => e.authority.verifyDelivery(e.task(), candidate, ack)).toThrow(/policy source/);
  });
  it('turns checker exceptions into bounded HARNESS_ERROR and passes the exact own-tool ignore identity', () => {
    const e = fixture();
    e.enable();
    e.propose();
    e.setVerifierError();
    const provenance = e.model();
    if (provenance.kind !== 'ROOT_MODEL') throw new Error('fixture');
    provenance.toolRequestId = 'own-tool';
    expect(
      e.check(provenance).check!.items.find((item) => item.targetKind === 'SOURCE')?.status,
    ).toBe('HARNESS_ERROR');
    expect(e.observed).toHaveBeenCalledWith('own-tool');
  });
  it('cannot freshen stale content through a model title-only patch, but permits explicit user full rebasing', () => {
    const e = fixture();
    e.enable();
    e.propose();
    e.update({ authorizationVersion: e.task().authorizationVersion + 1 });
    const before = persistent(e.store),
      model = e.model();
    const beforePatch = persistent(e.store);
    expect(() => e.patch({ title: 'A new heading' }, model)).toThrow(/cannot silently rebase/);
    expect(persistent(e.store)).toBe(beforePatch);
    expect(e.get().freshness).toBe('STALE');
    expect(e.propose(e.draft()).freshness).toBe('CURRENT');
    expect(persistent(e.store)).not.toBe(before);
  });
  it('does not mistake missing enrolled policy metadata for a legacy task or silently re-enable revision one', () => {
    for (const witness of ['event', 'dossier', 'check'] as const) {
      const e = fixture();
      e.enable();
      if (witness !== 'event') {
        e.propose();
        e.check();
      }
      if (witness !== 'event')
        e.store.db
          .prepare("DELETE FROM events WHERE task_id='task' AND type='ResearchEvidenceEnabled'")
          .run();
      if (witness === 'dossier')
        e.store.db
          .prepare("DELETE FROM records WHERE kind='research-check-current' AND id='task'")
          .run();
      if (witness === 'check')
        e.store.db.prepare("DELETE FROM records WHERE kind='research-current' AND id='task'").run();
      e.store.db.prepare("DELETE FROM records WHERE kind='research-policy' AND id='task'").run();
      const before = persistent(e.store);
      expect(() => e.authority.policy('task')).toThrow(/policy registration is missing/);
      expect(() => e.get()).toThrow(/policy registration is missing/);
      expect(() => e.enable()).toThrow(/policy registration is missing/);
      expect(() =>
        e.authority.verifyDelivery(e.task(), { turnId: 'candidate', artifactHash: 'a'.repeat(64) }),
      ).toThrow(/policy registration is missing/);
      expect(persistent(e.store)).toBe(before);
    }
  });
  it('readonly views and source metadata pages never create operations, grants, receipts or task acceptance', () => {
    const e = fixture();
    e.enable();
    e.propose();
    e.check();
    const candidate = e.candidate(),
      before = persistent(e.store);
    e.get();
    e.authority.read({ taskId: 'task', section: 'summary' });
    e.authority.read({ taskId: 'task', section: 'sources' });
    e.authority.verifyDelivery(e.task(), candidate, e.ack());
    expect(persistent(e.store)).toBe(before);
    expect(e.store.listRecords('user-run')).toEqual([]);
    expect(e.store.listRecords('human-review')).toEqual([]);
    expect(
      ResearchToolCallSchema.safeParse({ name: 'research.enable', arguments: {} }).success,
    ).toBe(false);
  });
  it.each(['ACCEPTED', 'CANCELLED'] as const)(
    'does not resurrect a %s root through enable/propose/patch/check',
    (status) => {
      const e = fixture();
      e.enable();
      e.propose();
      e.update({ status });
      const before = persistent(e.store);
      expect(() => e.enable()).toThrow(/Closed tasks/);
      expect(() => e.propose()).toThrow(/Closed tasks/);
      expect(() => e.patch({ title: 'bad' })).toThrow(/Closed tasks/);
      expect(() => e.check()).toThrow(/Closed tasks/);
      expect(persistent(e.store)).toBe(before);
    },
  );
});
