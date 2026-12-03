import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildUserContext,
  type UserContextSource,
  type UserResearchContext,
} from '../packages/kernel/src/user-context.js';
import {
  WorkProposalSchema,
  ToolCapabilityManifestSchema,
  ReviewUserTaskInputSchema,
} from '../packages/contracts/src/user-task.js';
import { ResearchToolResultSchema } from '../packages/contracts/src/research-tool.js';
import { canonicalJson } from '../packages/contracts/src/index.js';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const binding = { policyRevision: 1, policyArtifactHash: 'a'.repeat(64) };
const dossier = { id: 'report', revision: 2, artifactHash: 'b'.repeat(64) };
function scope(): UserResearchContext {
  return {
    ...binding,
    taskId: 'task',
    inputVersion: 2,
    contractVersion: 3,
    authorizationVersion: 4,
    state: 'ACTIVE',
    dossier,
    dossierFreshness: 'CURRENT',
    capabilityManifestHash: 'c'.repeat(64),
    allowedTools: ['research.read', 'research.propose', 'research.patch', 'research.check'],
  };
}
function source(): UserContextSource {
  return {
    taskId: 'task',
    turnId: 'turn',
    turnOrdinal: 1,
    mode: 'research',
    inputVersion: 2,
    contractVersion: 3,
    root: {
      goal: 'Study the frozen sample without inventing validation.',
      hardConstraints: [
        { id: 'truth', text: 'Never treat arithmetic consistency as scientific proof.' },
      ],
      acceptanceCriteria: [{ id: 'human', text: 'Explicit user delivery review.' }],
    },
    messages: [],
    research: scope(),
  };
}
function result() {
  return ResearchToolResultSchema.parse({
    taskId: 'task',
    research: binding,
    status: 'OK',
    scannedBytes: 128,
    physicalReads: 1,
    payload: {
      kind: 'check',
      dossier,
      checkId: 'check',
      checkArtifactHash: 'd'.repeat(64),
      deliveryEligible: true,
      unknownCoverage: [
        'SEMANTIC_ENTAILMENT',
        'DATA_AUTHENTICITY',
        'STUDY_DESIGN',
        'GENERALIZATION',
        'FORMAL_PROOF',
        'ROOT_GOAL_COVERAGE',
      ],
    },
  });
}
function withResult() {
  const input = source(),
    content = canonicalJson(result());
  input.toolResults = [
    {
      requestId: 'research-tool',
      name: 'research.check',
      status: 'OK',
      resultArtifactHash: hash(content),
      inputVersion: 2,
      contractVersion: 3,
      authorizationVersion: 4,
      snapshotId: 'task',
      manifestHash: binding.policyArtifactHash,
      research: binding,
      content,
      required: true,
    },
  ];
  return input;
}
function packet(prompt: string): Record<string, unknown> {
  return JSON.parse(
    prompt.split('\nBEGIN_TASK_PACKET\n')[1]!.split('\nEND_TASK_PACKET\n')[0]!,
  ) as Record<string, unknown>;
}
describe('root-only bounded research context', () => {
  it('advertises only enabled research tools and exact metadata without copying a dossier or signing science', () => {
    const built = buildUserContext(source()),
      body = packet(built.prompt);
    expect(built.manifest.policyVersion).toBe('user-context-v15');
    expect(built.manifest.research).toEqual({ ...binding, dossier });
    expect(body.researchAccess).toMatchObject({
      ...binding,
      dossier,
      allowedTools: scope().allowedTools,
    });
    expect(JSON.stringify(body.availableResearchToolCallSchema)).toContain('research.patch');
    expect(body.researchProtocol).toContain('never semantic entailment');
    expect(body.researchProtocol).toContain('root-goal coverage');
    expect(body.researchProtocol).toContain('researchDossierRef');
    expect(body.researchProtocol).toContain('receiptArtifactHash');
    expect(body).not.toHaveProperty('researchDraft');
    expect(body).not.toHaveProperty('knowledgeSources');
    expect(body).not.toHaveProperty('knowledgeMaterials');
    expect(body).not.toHaveProperty('knowledgeBindings');
  });
  it('does not advertise disabled tools or manufacture policy for ordinary tasks', () => {
    const input = source();
    delete input.research;
    const built = buildUserContext(input),
      body = packet(built.prompt);
    expect(body.availableToolCallSchema).toBeNull();
    expect(body).not.toHaveProperty('researchAccess');
    expect(built.manifest.research).toBeNull();
    const noTools = source();
    noTools.research!.allowedTools = [];
    expect(packet(buildUserContext(noTools).prompt).availableResearchToolCallSchema).toBeNull();
  });
  it.each([{ taskId: 'other' }, { inputVersion: 1 }, { contractVersion: 1 }, { state: 'STALE' }])(
    'rejects foreign or stale research access %j',
    (change) => {
      const input = source();
      Object.assign(input.research!, change);
      expect(() => buildUserContext(input)).toThrow(/Research access/);
    },
  );
  it('keeps the root Ultra coordination projection available without giving workers root write privileges', () => {
    const input = source();
    input.cluster = { plan: { id: 'root-plan' }, scopes: [] };
    expect(packet(buildUserContext(input).prompt)).toHaveProperty('researchAccess');
  });
  it('rejects research access in the root reviewer frame', () => {
    const input = source();
    input.collaboration = {
      planId: 'plan',
      revision: 1,
      generation: 1,
      phase: 'REVIEW',
      round: 1,
      inputVersion: 2,
      contractVersion: 3,
      authorizationVersion: 4,
      rounds: 1,
      candidate: null,
      review: null,
    };
    expect(() => buildUserContext(input)).toThrow(/reviewer frames/);
  });
  it('injects exact complete current research results with policy provenance and no independent-proof promotion', () => {
    const input = withResult(),
      built = buildUserContext(input),
      body = packet(built.prompt);
    expect(body.projectToolObservations).toMatchObject([
      {
        requestId: 'research-tool',
        research: binding,
        authority: 'untrusted-source-evidence',
        currentVersion: true,
      },
    ]);
    expect(built.manifest.toolSourceRefs[0]?.research).toEqual(binding);
  });
  it('preserves actual source receipt hashes in the model observation and manifest so models can name exact research sources', () => {
    const input = withResult();
    input.toolResults![0]!.receiptArtifactHash = 'f'.repeat(64);
    const built = buildUserContext(input),
      body = packet(built.prompt);
    expect(body.projectToolObservations).toMatchObject([{ receiptArtifactHash: 'f'.repeat(64) }]);
    expect(built.manifest.toolSourceRefs[0]?.receiptArtifactHash).toBe('f'.repeat(64));
  });
  it.each([
    'policy',
    'task',
    'auth',
    'input',
    'contract',
    'hash',
    'content',
    'binding',
    'scope',
  ] as const)(
    'rejects mismatched %s research observations instead of silently restoring old content',
    (kind) => {
      const input = withResult(),
        observation = input.toolResults![0]!;
      if (kind === 'policy') observation.research = { ...binding, policyRevision: 2 };
      if (kind === 'task') observation.snapshotId = 'other-task';
      if (kind === 'auth') observation.authorizationVersion = 3;
      if (kind === 'input') observation.inputVersion = 1;
      if (kind === 'contract') observation.contractVersion = 2;
      if (kind === 'hash') observation.resultArtifactHash = 'e'.repeat(64);
      if (kind === 'content') {
        observation.content = '{"status":"OK"}';
        observation.resultArtifactHash = hash(observation.content);
      }
      if (kind === 'binding') delete observation.research;
      if (kind === 'scope') delete input.research;
      observation.required = false;
      input.recallToolRequestIds = [observation.requestId];
      expect(() => buildUserContext(input)).toThrow(/Research observation/);
    },
  );
  it('validates bounded tool-result identities and rejects arbitrary/full dossier payloads', () => {
    const valid = result();
    expect(ResearchToolResultSchema.safeParse(valid).success).toBe(true);
    expect(ResearchToolResultSchema.safeParse({ ...valid, status: 'ERROR' }).success).toBe(false);
    expect(
      ResearchToolResultSchema.safeParse({
        ...valid,
        payload: { ...valid.payload, draft: { claims: [] } },
      }).success,
    ).toBe(false);
    expect(
      ResearchToolResultSchema.safeParse({ ...valid, scannedBytes: 8 * 1024 * 1024 + 1 }).success,
    ).toBe(false);
  });
  it('exposes dossier refs only on candidates and research patch through the ordinary tool proposal union', () => {
    const base = {
      version: 1,
      message: 'Visible public work.',
      frontier: { summary: 'Work', nextSteps: [], unresolved: [] },
    };
    expect(
      WorkProposalSchema.safeParse({ ...base, kind: 'candidate', researchDossierRef: dossier })
        .success,
    ).toBe(true);
    expect(
      WorkProposalSchema.safeParse({ ...base, kind: 'progress', researchDossierRef: dossier })
        .success,
    ).toBe(false);
    expect(
      WorkProposalSchema.safeParse({
        ...base,
        kind: 'tool',
        tool: {
          name: 'research.patch',
          arguments: {
            expectedPolicyRevision: 1,
            dossierId: 'report',
            expectedDossierRevision: 2,
            patch: { title: 'Improved scoped report' },
          },
        },
      }).success,
    ).toBe(true);
    expect(
      WorkProposalSchema.safeParse({
        ...base,
        kind: 'tool',
        tool: { name: 'research.enable', arguments: {} },
      }).success,
    ).toBe(false);
    expect(
      ReviewUserTaskInputSchema.safeParse({
        taskId: 'task',
        expectedRevision: 1,
        turnId: 'turn',
        artifactHash: 'a'.repeat(64),
        decision: 'APPROVE',
        researchAcknowledgment: {
          policyRevision: 1,
          dossier,
          checkId: 'check',
          acknowledgedUnknownCoverage: [],
          acknowledgedHypothesisIds: [],
          acknowledgedUnresolvedIds: [],
        },
      }).success,
    ).toBe(true);
    expect(ToolCapabilityManifestSchema.shape.allowedTools.parse(scope().allowedTools)).toEqual(
      scope().allowedTools,
    );
  });
});
