import { createHash } from 'node:crypto';
import { WorkSharingAuthority } from './work-sharing.js';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import {
  ResearchDraftSchema,
  type ResearchDraft,
  type ResearchDossierRef,
  type ResearchProvenance,
  type UserResearchView,
} from '../../contracts/src/research.js';
import {
  EvidenceViewGrantSchema,
  EvidencePatchInputSchema,
  type EvidenceView,
  type EvidencePatch,
  type EvidenceToolCall,
  type EvidenceKind,
} from '../../contracts/src/evidence-view.js';
import type { ClusterScope, ClusterTurn } from '../../contracts/src/cluster.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
const digest = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
const kinds = ['claims', 'sources', 'analyses', 'links', 'unresolved'] as const;
const suffix = {
  claims: 'Claims',
  sources: 'Sources',
  analyses: 'Analyses',
  links: 'Links',
  unresolved: 'Unresolved',
} as const;
const singular = {
  claims: 'Claim',
  sources: 'Source',
  analyses: 'Analysis',
  links: 'Link',
  unresolved: 'Unresolved',
} as const;
function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}

/** Scoped candidate editing; only the root's existing ResearchAuthority may commit a dossier. */
export class EvidenceViewAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  private draft(ref: ResearchDossierRef): ResearchDraft {
    const original = JSON.parse(this.artifacts.read(ref.artifactHash).toString('utf8')) as {
      draft: unknown;
    };
    return ResearchDraftSchema.parse(original.draft);
  }
  issue(task: Task, scope: ClusterScope, raw: unknown): EvidenceView {
    const input = EvidenceViewGrantSchema.parse(raw);
    new WorkSharingAuthority(this.store).assert(scope, input.informationKind);
    const current = this.store.getRecord<ResearchDossierRef>('research-current', task.id);
    if (
      !this.store.getRecord('research-policy', task.id) ||
      task.mode !== 'research' ||
      !task.allowedCapabilities.includes('research.read')
    )
      fail('RESEARCH_NOT_AUTHORIZED', 'Enable research evidence before sharing a view');
    if (
      scope.id !== input.scopeId ||
      scope.taskId !== task.id ||
      canonicalJson(current) !== canonicalJson(input.dossier)
    )
      fail('STALE_EVIDENCE_VIEW', 'View must name the current dossier and exact worker');
    const draft = this.draft(input.dossier);
    const objects = kinds.flatMap((kind) =>
      input.selection[kind].map((id) => {
        const object = draft[kind].find((item) => item.id === id);
        if (!object) fail('EVIDENCE_OBJECT_MISSING', `${kind}:${id}`);
        return { kind, id, version: digest(object) };
      }),
    );
    const body = {
      ...input,
      taskId: task.id,
      scopeEpoch: scope.epoch,
      authorizationVersion: task.authorizationVersion,
      objects,
      newIdPrefix: scope.id + ':',
    };
    const viewHash = this.artifacts.put(canonicalJson(body)).hash;
    const old = this.store.getRecord<EvidenceView>('evidence-view', input.viewId);
    if (old && old.viewHash !== viewHash) fail('ID_CONFLICT', 'Evidence view IDs are immutable');
    const view = { ...body, viewHash };
    this.store.putRecord('evidence-view', view.viewId, view);
    return view;
  }
  views(task: Task, scope: ClusterScope): EvidenceView[] {
    return this.store
      .recordsForTask<EvidenceView>('evidence-view', task.id)
      .filter(
        (v) => v.scopeId === scope.id && v.authorizationVersion === task.authorizationVersion,
      );
  }
  private view(task: Task, scope: ClusterScope, id: string, hash: string): EvidenceView {
    const view =
      this.views(task, scope).find((v) => v.viewId === id && v.viewHash === hash) ??
      fail('EVIDENCE_VIEW_DENIED', 'No current scoped evidence view');
    const { viewHash, ...body } = view;
    if (this.artifacts.read(viewHash).toString('utf8') !== canonicalJson(body))
      fail('EVIDENCE_VIEW_CORRUPT', 'Frozen evidence view differs from its original');
    if (!task.allowedCapabilities.includes('research.read'))
      fail('EVIDENCE_VIEW_REVOKED', 'Research access has been revoked');
    return view;
  }
  execute(task: Task, scope: ClusterScope, turn: ClusterTurn, call: EvidenceToolCall) {
    const a = call.arguments,
      view = this.view(task, scope, a.viewId, a.viewHash),
      draft = this.draft(view.dossier);
    if (call.name === 'research.view.read') {
      const args = call.arguments,
        all = view.objects.filter((o) => o.kind === args.section);
      const items = all
        .slice(args.offset, args.offset + args.limit)
        .map((ref) => ({ ref, value: draft[ref.kind].find((v) => v.id === ref.id)! }));
      while (items.length && Buffer.byteLength(canonicalJson(items)) > 24576) items.pop();
      if (!items.length && args.offset < all.length)
        fail('EVIDENCE_READ_LIMIT', 'One complete research object exceeds the page limit');
      for (const item of items)
        this.store.putRecord(
          'evidence-view-read',
          `${view.viewId}:${item.ref.kind}:${item.ref.id}`,
          {
            ...item.ref,
            viewId: view.viewId,
            viewHash: view.viewHash,
            operationId: turn.operationId,
            scopeId: scope.id,
          },
        );
      return {
        status: 'OK',
        scannedBytes: Buffer.byteLength(canonicalJson(items)),
        payload: {
          kind: 'evidence-page',
          viewId: view.viewId,
          viewHash: view.viewHash,
          items,
          total: all.length,
          nextOffset: args.offset + items.length < all.length ? args.offset + items.length : null,
        },
      };
    }
    const input = EvidencePatchInputSchema.parse(call.arguments);
    if (input.baseDossierRevision !== view.dossier.revision)
      fail('STALE_EVIDENCE_VIEW', 'Patch baseline differs from the issued view');
    for (const ref of input.readSet) {
      const read = this.store.getRecord<{ version: string; viewHash: string }>(
        'evidence-view-read',
        `${view.viewId}:${ref.kind}:${ref.id}`,
      );
      if (
        !view.objects.some((o) => canonicalJson(o) === canonicalJson(ref)) ||
        read?.version !== ref.version ||
        read.viewHash !== view.viewHash
      )
        fail(
          'EVIDENCE_READ_REQUIRED',
          'Patch readSet must name exact objects actually returned to this worker',
        );
    }
    if (input.patch.title !== undefined)
      fail('EVIDENCE_PATCH_DENIED', 'A worker view cannot rewrite the dossier title');
    const patch = input.patch as Record<string, unknown>;
    const writeSet: EvidencePatch['writeSet'] = [];
    for (const kind of kinds) {
      const changes = (patch['upsert' + suffix[kind]] ?? []) as Array<{ id: string }>;
      const removals = (patch['remove' + singular[kind] + 'Ids'] ?? []) as string[];
      if ((changes.length || removals.length) && !view.editableKinds.includes(kind))
        fail('EVIDENCE_PATCH_DENIED', `The ${kind} objects are read-only`);
      for (const id of [...changes.map((v) => v.id), ...removals]) {
        const previous = view.objects.find((o) => o.kind === kind && o.id === id);
        if (previous) {
          if (!input.readSet.some((r) => canonicalJson(r) === canonicalJson(previous)))
            fail(
              'EVIDENCE_READ_REQUIRED',
              'Read the current object before proposing its replacement',
            );
        } else if (
          removals.includes(id) ||
          !view.allowNewKinds.includes(kind) ||
          !id.startsWith(view.newIdPrefix) ||
          draft[kind].some((o) => o.id === id)
        )
          fail('EVIDENCE_PATCH_DENIED', 'New objects require the assigned namespace and kind');
        writeSet.push({ kind, id, previousVersion: previous?.version ?? null });
      }
    }
    const permitted = (kind: EvidenceKind, id: string) =>
      (view.selection[kind].includes(id) &&
        input.readSet.some((r) => r.kind === kind && r.id === id)) ||
      writeSet.some((w) => w.kind === kind && w.id === id);
    for (const analysis of input.patch.upsertAnalyses ?? [])
      if (!permitted('sources', analysis.dataSourceId))
        fail('EVIDENCE_PATCH_DENIED', 'Analysis references a source outside the view');
    for (const claim of input.patch.upsertClaims ?? [])
      if (claim.dependsOn.some((id) => !permitted('claims', id)))
        fail('EVIDENCE_PATCH_DENIED', 'Claim depends on an object outside the view');
    for (const link of input.patch.upsertLinks ?? [])
      if (
        !permitted('claims', link.claimId) ||
        (link.evidence.kind === 'SOURCE'
          ? !permitted('sources', link.evidence.sourceId)
          : !permitted('analyses', link.evidence.analysisId))
      )
        fail('EVIDENCE_PATCH_DENIED', 'Link references an object outside the view');
    // Root schema validation checks referential integrity; view validation also restricts foreign IDs.
    const body = {
      ...input,
      taskId: task.id,
      scopeId: scope.id,
      scopeEpoch: scope.epoch,
      operationId: turn.operationId,
      turnId: turn.id,
      writeSet,
    };
    const artifactHash = this.artifacts.put(canonicalJson(body)).hash;
    const previous = this.store.getRecord<EvidencePatch>('evidence-patch', input.patchId);
    if (previous && previous.artifactHash !== artifactHash)
      fail('ID_CONFLICT', 'Patch IDs cannot acquire new contents');
    this.store.putRecord('evidence-patch', input.patchId, { ...body, artifactHash });
    return {
      status: 'OK',
      scannedBytes: 0,
      payload: {
        kind: 'evidence-patch',
        patchId: input.patchId,
        artifactHash,
        state: 'PROPOSED',
        viewId: view.viewId,
      },
    };
  }
  accept(
    task: Task,
    patchId: string,
    expected: ResearchDossierRef,
    provenance: ResearchProvenance,
    commit: (input: unknown, provenance: ResearchProvenance) => UserResearchView,
  ) {
    return this.store.transaction(() => {
      const previous = this.store.getRecord<{ taskId: string }>(
        'evidence-patch-acceptance',
        patchId,
      );
      if (previous) {
        if (previous.taskId !== task.id)
          fail('EVIDENCE_PATCH_DENIED', 'Patch belongs to another task');
        return previous;
      }
      const patch =
        this.store.getRecord<EvidencePatch>('evidence-patch', patchId) ??
        fail('EVIDENCE_PATCH_MISSING', 'Worker patch is missing');
      if (patch.taskId !== task.id) fail('EVIDENCE_PATCH_DENIED', 'Patch belongs to another task');
      const { artifactHash, ...body } = patch;
      if (this.artifacts.read(artifactHash).toString('utf8') !== canonicalJson(body))
        fail('EVIDENCE_PATCH_CORRUPT', 'Frozen worker patch differs from its original');
      const scope =
        this.store.getRecord<ClusterScope>('cluster-scope', patch.scopeId) ??
        fail('EVIDENCE_PATCH_DENIED', 'Original scope is missing');
      const view = this.view(task, scope, patch.viewId, patch.viewHash);
      const current = this.store.getRecord<ResearchDossierRef>('research-current', task.id);
      if (
        !current ||
        canonicalJson(current) !== canonicalJson(expected) ||
        current.id !== view.dossier.id
      )
        fail('STALE_EVIDENCE_VIEW', 'Root must name the current dossier for acceptance');
      const draft = this.draft(current);
      const conflicts = [
        ...patch.readSet.map((ref) => ({ kind: ref.kind, id: ref.id, version: ref.version })),
        ...patch.writeSet.map((ref) => ({
          kind: ref.kind,
          id: ref.id,
          version: ref.previousVersion,
        })),
      ].filter((ref) => {
        const object = draft[ref.kind].find((item) => item.id === ref.id);
        return (object ? digest(object) : null) !== ref.version;
      });
      if (conflicts.length) fail('STALE_EVIDENCE_VIEW', canonicalJson(conflicts));
      const policy =
        this.store.getRecord<{ revision: number }>('research-policy', task.id) ??
        fail('RESEARCH_NOT_AUTHORIZED', 'Research policy is missing');
      const result = commit(
        {
          taskId: task.id,
          expectedRevision: task.revision,
          expectedPolicyRevision: policy.revision,
          dossierId: current.id,
          expectedDossierRevision: current.revision,
          patch: patch.patch,
        },
        {
          ...provenance,
          workerPatch: {
            patchId,
            artifactHash: patch.artifactHash,
            scopeId: patch.scopeId,
            operationId: patch.operationId,
          },
        },
      );
      const receipt = {
        taskId: task.id,
        patchId,
        patchArtifactHash: patch.artifactHash,
        proposedBy: patch.operationId,
        committedBy: provenance,
        baseDossier: view.dossier,
        previousDossier: current,
        resultDossier: result.dossier
          ? {
              id: result.dossier.id,
              revision: result.dossier.revision,
              artifactHash: result.dossier.artifactHash,
            }
          : null,
        rebased: current.revision !== view.dossier.revision,
        counterexamples: patch.counterexamples,
        unresolved: patch.unresolved,
      };
      this.store.putRecord('evidence-patch-acceptance', patchId, receipt);
      return receipt;
    });
  }
}
