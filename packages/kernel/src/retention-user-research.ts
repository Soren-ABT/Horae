import { z } from 'zod';
import {
  ResearchDossierRefSchema,
  ResearchDraftSchema,
  ResearchPatchSchema,
  ResearchSourceSchema,
} from '../../contracts/src/research.js';
import { ResearchToolResultSchema } from '../../contracts/src/research-tool.js';
import { USER_RECORD_FIELDS } from './retention-user-record-fields.js';
import {
  applyUserRecordRule,
  closedObject,
  combineRetention,
  referencedArtifacts,
  retentionEdge,
  retentionResult,
  type UserRecordRule,
  type UserRetentionResult,
} from './retention-user-common.js';

export function dossierRefRetention(raw: unknown, path = ''): UserRetentionResult {
  const value = ResearchDossierRefSchema.parse(raw);
  return retentionResult([
    retentionEdge(value.artifactHash, 'research-dossier', `${path}.artifactHash`),
  ]);
}
export function researchSourceRetention(raw: unknown, path = ''): UserRetentionResult {
  const source = ResearchSourceSchema.parse(raw);
  return retentionResult(
    [
      retentionEdge(
        source.toolReceiptArtifactHash,
        'user-tool-receipt' as never,
        `${path}.toolReceiptArtifactHash`,
      ),
      retentionEdge(
        source.toolResultArtifactHash,
        source.kind === 'KNOWLEDGE' ? 'knowledge-tool-result' : ('project-tool-result' as never),
        `${path}.toolResultArtifactHash`,
      ),
      retentionEdge(source.artifactHash, 'opaque', `${path}.artifactHash`),
      source.kind === 'KNOWLEDGE'
        ? retentionEdge(
            source.knowledge.generationHash,
            'knowledge-generation',
            `${path}.knowledge.generationHash`,
          )
        : retentionEdge(
            source.project.manifestHash,
            'project-manifest',
            `${path}.project.manifestHash`,
          ),
    ],
    [],
    [{ kind: 'user-tool-request', id: source.toolRequestId, path: `${path}.toolRequestId` }],
  );
}
export function researchPatchRetention(raw: unknown, path = ''): UserRetentionResult {
  const value = ResearchPatchSchema.parse(raw);
  return combineRetention(
    ...(value.upsertSources ?? []).map((source, index) =>
      researchSourceRetention(source, `${path}.upsertSources[${index}]`),
    ),
  );
}
function provenanceRetention(raw: unknown): UserRetentionResult {
  const value = closedObject(
    raw,
    'kind turnId operationId toolRequestId workerPatch',
    'research-provenance',
  );
  if (!['USER', 'ROOT_MODEL'].includes(String(value.kind)))
    throw new Error('UNSUPPORTED_RESEARCH_PROVENANCE');
  if (value.workerPatch)
    z.strictObject({
      patchId: z.string().min(1),
      artifactHash: z.string().regex(/^[a-f0-9]{64}$/),
      scopeId: z.string().min(1),
      operationId: z.string().min(1),
    }).parse(value.workerPatch);
  return retentionResult(
    referencedArtifacts(value, [['workerPatch.artifactHash', 'evidence-patch']]),
  );
}
function dossierMetadata(value: Record<string, unknown>): UserRetentionResult {
  return combineRetention(
    value.provenance ? provenanceRetention(value.provenance) : undefined,
    value.previousDossier
      ? dossierRefRetention(value.previousDossier, 'previousDossier')
      : undefined,
    retentionResult(
      referencedArtifacts(value, [['candidateAssociation.artifactHash', 'model-output']]),
    ),
  );
}
function checkReferences(value: Record<string, unknown>): UserRetentionResult {
  if (!Array.isArray(value.items)) throw new Error('INVALID_RESEARCH_CHECK_ITEMS');
  for (const item of value.items) {
    const checked = closedObject(
      item,
      'status reason scopeArtifactHashes checkerVersion tolerance observed recomputed kind targetKind targetId coverage',
      'research-check-item',
    );
    z.array(z.string().regex(/^[a-f0-9]{64}$/)).parse(checked.scopeArtifactHashes);
  }
  return combineRetention(
    dossierRefRetention(value.dossier, 'dossier'),
    retentionResult(
      referencedArtifacts(value, [
        ['items.*.scopeArtifactHashes.*', 'opaque'],
        ['items.*.observed.pdf.originalHash', 'opaque'],
        ['items.*.observed.pdf.extractionHash', 'pdf-extraction'],
        ['items.*.observed.pdf.spans.*.pageTextHash', 'opaque'],
      ]),
    ),
  );
}
const rules: Record<string, UserRecordRule> = {
  'research-policy': {
    fields: USER_RECORD_FIELDS['research-policy']!,
    references: [['artifactHash', 'research-policy']],
  },
  'research-dossier': {
    fields: USER_RECORD_FIELDS['research-dossier']!,
    references: [['artifactHash', 'research-dossier']],
    inspect: dossierMetadata,
  },
  'research-current': { fields: 'id revision artifactHash', inspect: dossierRefRetention },
  'research-claim-clock': { fields: 'revision' },
  'research-check': {
    fields: USER_RECORD_FIELDS['research-check']!,
    references: [['artifactHash', 'research-check']],
    inspect: checkReferences,
  },
  'research-check-current': { fields: 'checkId', recordLinks: [['checkId', 'research-check']] },
};
export const USER_RESEARCH_RECORD_KINDS = Object.freeze(Object.keys(rules));
export function userResearchRecordRetention(
  kind: string,
  id: string,
  raw: unknown,
): UserRetentionResult | undefined {
  const rule = rules[kind];
  return rule ? applyUserRecordRule(kind, id, raw, rule) : undefined;
}
export function userResearchArtifactRetention(
  format: string,
  raw: unknown,
): UserRetentionResult | undefined {
  if (format === 'research-policy') {
    const value = closedObject(raw, 'taskId revision kind enabledAt reason', format);
    z.literal('provenance-review-v1').parse(value.kind);
    return retentionResult();
  }
  if (format === 'research-dossier') {
    const value = closedObject(
      raw,
      'version taskId id revision policyRevision inputVersion contractVersion authorizationVersion ownerEpoch provenance previousDossier candidateAssociation createdAt draft',
      format,
    );
    z.literal(1).parse(value.version);
    const draft = ResearchDraftSchema.parse(value.draft);
    return combineRetention(
      dossierMetadata(value),
      ...draft.sources.map((source, index) =>
        researchSourceRetention(source, `draft.sources[${index}]`),
      ),
    );
  }
  if (format === 'research-check') {
    const value = closedObject(
      raw,
      USER_RECORD_FIELDS['research-check']!.replace(/\bartifactHash\b/, ''),
      format,
    );
    return checkReferences(value);
  }
  if (format === 'research-tool-result') {
    const value = ResearchToolResultSchema.parse(raw);
    const dossier =
      value.payload.kind === 'error'
        ? null
        : value.payload.kind === 'page'
          ? value.payload.page.dossier
          : value.payload.dossier;
    return combineRetention(
      retentionResult([
        retentionEdge(
          value.research.policyArtifactHash,
          'research-policy',
          'research.policyArtifactHash',
        ),
      ]),
      dossier ? dossierRefRetention(dossier, 'payload.dossier') : undefined,
      value.payload.kind === 'check'
        ? retentionResult([
            retentionEdge(
              value.payload.checkArtifactHash,
              'research-check',
              'payload.checkArtifactHash',
            ),
          ])
        : undefined,
    );
  }
  return undefined;
}
