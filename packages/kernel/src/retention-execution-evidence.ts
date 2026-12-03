import { z } from 'zod';
import {
  EvidenceViewGrantSchema,
  EvidenceObjectVersionSchema,
  EvidencePatchInputSchema,
  EvidenceKindSchema,
} from '../../contracts/src/evidence-view.js';
import { ResearchDossierRefSchema, ResearchDraftSchema } from '../../contracts/src/research.js';
import {
  researchPatchRetention,
  dossierRefRetention,
  researchSourceRetention,
} from './retention-user-research.js';
import { Count, Hash, Id, Text, refs, result } from './retention-execution-types.js';

const ViewBody = EvidenceViewGrantSchema.extend({
  taskId: Id,
  scopeEpoch: Count,
  authorizationVersion: Count,
  objects: z.array(EvidenceObjectVersionSchema),
  newIdPrefix: Text,
});
const PatchBody = EvidencePatchInputSchema.extend({
  taskId: Id,
  scopeId: Id,
  scopeEpoch: Count,
  operationId: Id,
  turnId: Id,
  writeSet: z.array(
    z.strictObject({ kind: EvidenceKindSchema, id: Id, previousVersion: Hash.nullable() }),
  ),
});
const WorkerPatch = z.strictObject({
  patchId: Id,
  artifactHash: Hash,
  scopeId: Id,
  operationId: Id,
});
const Provenance = z.union([
  z.strictObject({ kind: z.literal('USER'), workerPatch: WorkerPatch.optional() }),
  z.strictObject({
    kind: z.literal('ROOT_MODEL'),
    turnId: Id,
    operationId: Id,
    toolRequestId: Id.optional(),
    workerPatch: WorkerPatch.optional(),
  }),
]);
const Acceptance = z.strictObject({
  taskId: Id,
  patchId: Id,
  patchArtifactHash: Hash,
  proposedBy: Id,
  committedBy: Provenance,
  baseDossier: ResearchDossierRefSchema,
  previousDossier: ResearchDossierRefSchema,
  resultDossier: ResearchDossierRefSchema.nullable(),
  rebased: z.boolean(),
  counterexamples: z.array(Text),
  unresolved: z.array(Text),
});
function viewEdges(raw: unknown) {
  const value = ViewBody.parse(raw);
  return dossierRefRetention(value.dossier, 'dossier');
}
function patchEdges(raw: unknown) {
  const value = PatchBody.parse(raw),
    child = researchPatchRetention(value.patch, 'patch');
  return result(
    [...refs(value.viewHash, 'evidence-view', 'viewHash'), ...child.edges],
    child.blockers,
    child.records,
  );
}
export function evidenceAcceptanceRetention(raw: unknown) {
  const value = Acceptance.parse(raw);
  return result([
    ...refs(value.patchArtifactHash, 'evidence-patch', 'patchArtifactHash'),
    ...refs(
      value.committedBy.workerPatch?.artifactHash,
      'evidence-patch',
      'committedBy.workerPatch.artifactHash',
    ),
    ...dossierRefRetention(value.baseDossier, 'baseDossier').edges,
    ...dossierRefRetention(value.previousDossier, 'previousDossier').edges,
    ...(value.resultDossier ? dossierRefRetention(value.resultDossier, 'resultDossier').edges : []),
  ]);
}
export function evidenceRecordRetentionPolicy(kind: string, _id: string, raw: unknown) {
  switch (kind) {
    case 'evidence-view': {
      const value = ViewBody.extend({ viewHash: Hash }).parse(raw);
      const { viewHash, ...body } = value;
      return result([...refs(viewHash, 'evidence-view', 'viewHash'), ...viewEdges(body).edges]);
    }
    case 'evidence-patch': {
      const value = PatchBody.extend({ artifactHash: Hash }).parse(raw),
        { artifactHash, ...body } = value;
      const child = patchEdges(body);
      return result(
        [...refs(artifactHash, 'evidence-patch', 'artifactHash'), ...child.edges],
        child.blockers,
        child.records,
      );
    }
    case 'evidence-view-read': {
      const value = EvidenceObjectVersionSchema.extend({
        viewId: Id,
        viewHash: Hash,
        operationId: Id,
        scopeId: Id,
      }).parse(raw);
      return result(refs(value.viewHash, 'evidence-view', 'viewHash')); // object version is a computed digest of a dossier subobject.
    }
    case 'evidence-patch-acceptance':
      return evidenceAcceptanceRetention(raw);
    default:
      return undefined;
  }
}
export function evidenceArtifactRetentionPolicy(format: string, raw: unknown) {
  if (format === 'evidence-view') return viewEdges(raw);
  if (format === 'evidence-patch') return patchEdges(raw);
  if (format === 'research-patch-tool-result') {
    const value = z
      .strictObject({
        status: z.literal('OK'),
        scannedBytes: z.literal(0),
        payload: z.strictObject({
          kind: z.literal('evidence-patch'),
          patchId: Id,
          artifactHash: Hash,
          state: z.literal('PROPOSED'),
          viewId: Id,
        }),
      })
      .parse(raw);
    return result(refs(value.payload.artifactHash, 'evidence-patch', 'payload.artifactHash'));
  }
  if (format === 'research-view-tool-result') return evidencePageRetention(raw);
  return undefined;
}
function evidencePageRetention(raw: unknown) {
  const value = z
    .strictObject({
      status: z.literal('OK'),
      scannedBytes: Count,
      payload: z.strictObject({
        kind: z.literal('evidence-page'),
        viewId: Id,
        viewHash: Hash,
        items: z.array(z.strictObject({ ref: EvidenceObjectVersionSchema, value: z.unknown() })),
        total: Count,
        nextOffset: Count.nullable(),
      }),
    })
    .parse(raw);
  const children = value.payload.items.map((item, index) => {
    // Each page is an exact dossier object, not a new arbitrary payload format.
    ResearchDraftSchema.shape[item.ref.kind].element.parse(item.value);
    return item.ref.kind === 'sources'
      ? researchSourceRetention(item.value, `payload.items[${index}].value`)
      : result();
  });
  return result(
    [
      ...refs(value.payload.viewHash, 'evidence-view', 'payload.viewHash'),
      ...children.flatMap((child) => child.edges),
    ],
    children.flatMap((child) => child.blockers),
    children.flatMap((child) => child.records ?? []),
  );
}
