import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import type { ContextJob, ContextConsumerRef } from '../../contracts/src/context-management.js';
import type {
  ReadingPlan,
  ReadingPlanUnit,
  ReadingPlanAction,
  ReadingUnitAnalysis,
} from '../../contracts/src/reading-plan.js';
import type { RuntimeContextView } from '../../contracts/src/context-runtime.js';
import type { Store, ArtifactStore } from '../../storage/src/index.js';
import { KnowledgeCorpus } from '../../knowledge/src/corpus.js';
import { validatePdfKnowledgeDocument } from '../../knowledge/src/pdf-generation.js';
import { PdfPageLayoutSchema } from '../../contracts/src/document-block.js';
import { splitTextBlocks } from '../../knowledge/src/text-blocks.js';
import { visibleVisualPages, type ContextVisualPage } from './context-visual-pages.js';
const hash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
function issuedUnits(job: ContextJob) {
  return job.readingUnits ?? (job.readingUnit ? [job.readingUnit] : []);
}

export class ReadingPlanAuthority {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
  ) {}
  private key(consumer: ContextConsumerRef, authorizationVersion: number) {
    return hash([consumer, authorizationVersion]);
  }
  list(consumer: ContextConsumerRef, authorizationVersion: number, planId?: string) {
    const rows = this.store.db
      .prepare<Array<string | number | null>, { json: string }>(
        `
      SELECT json FROM records WHERE kind='context-reading-plan' AND json_extract(json,'$.consumer.taskId')=?
      AND json_extract(json,'$.consumer.runId')=? AND json_extract(json,'$.consumer.scopeId') IS ?
      AND json_extract(json,'$.consumer.scopeEpoch')=? AND json_extract(json,'$.authorizationVersion')=?
      AND json_extract(json,'$.consumerKey')=? AND json_extract(json,'$.id')=id ${planId === undefined ? '' : 'AND id=?'} ORDER BY id
    `,
      )
      .all(
        consumer.taskId,
        consumer.runId,
        consumer.scopeId,
        consumer.scopeEpoch,
        authorizationVersion,
        this.key(consumer, authorizationVersion),
        ...(planId === undefined ? [] : [planId]),
      );
    return rows.map(({ json }) => JSON.parse(json) as ReadingPlan);
  }
  fingerprint(consumer: ContextConsumerRef, authorizationVersion: number) {
    return this.list(consumer, authorizationVersion).map((p) => [p.id, p.revision, p.state]);
  }
  start(task: Task, job: ContextJob, action: ReadingPlanAction) {
    if (action.action !== 'START') {
      const [plan] = this.list(job.consumer, task.authorizationVersion, action.planId);
      if (!plan) throw new HoraeError('READING_PLAN_NOT_FOUND', 'Plan belongs to another consumer');
      plan.state = action.action === 'STOP' ? 'STOPPED' : 'ACTIVE';
      plan.reason = action.action === 'STOP' ? action.reason : null;
      plan.revision++;
      this.store.putRecord('context-reading-plan', plan.id, plan);
      return;
    }
    const binding = job.knowledgeBindings.find((b) => b.collectionId === action.collectionId);
    if (!binding)
      throw new HoraeError(
        'KNOWLEDGE_TARGET_REQUIRED',
        'Reading plan requires an authorized collection',
      );
    const corpus = new KnowledgeCorpus(
      this.artifacts.directory,
      binding.generationHash,
      binding.documentIds,
    );
    const document = corpus.generation.documents.find((d) => d.id === action.documentId);
    if (!document)
      throw new HoraeError(
        'KNOWLEDGE_DOCUMENT_DENIED',
        'Reading plan is outside the document scope',
      );
    const id =
      'reading-plan-' +
      hash([
        this.key(job.consumer, task.authorizationVersion),
        binding.generationHash,
        document.id,
        action.visual,
      ]).slice(0, 48);
    if (this.store.getRecord('context-reading-plan', id)) return;
    const units: ReadingPlanUnit[] = [];
    const add = (
      kind: 'TEXT' | 'VISION',
      pageIndex: number | null,
      offsetBytes: number,
      lengthBytes: number,
      blockType: string,
      requiresVisual = false,
    ) =>
      units.push({
        id: 'unit-' + hash([id, kind, pageIndex, offsetBytes, lengthBytes]).slice(0, 48),
        kind,
        pageIndex,
        artifactHash: document.artifactHash,
        offsetBytes,
        lengthBytes,
        order: units.length,
        blockType,
        requiresVisual,
        delivered: false,
        status: 'NOT_ATTEMPTED',
      });
    const pdf =
      document.mediaType === 'application/pdf'
        ? validatePdfKnowledgeDocument(this.artifacts.directory, document)
        : undefined;
    const bytes = pdf?.bytes ?? this.artifacts.read(document.artifactHash);
    const textUnits = (start: number, length: number, page: number | null) => {
      const text = bytes.subarray(start, start + length);
      for (const block of splitTextBlocks(text, document.artifactHash))
        add('TEXT', page, start + block.offsetBytes, block.lengthBytes, block.blockType);
    };
    if (pdf) {
      for (const page of pdf.manifest.pages) {
        const layout = page.layoutHash
          ? PdfPageLayoutSchema.parse(
              JSON.parse(this.artifacts.read(page.layoutHash).toString('utf8')),
            )
          : null;
        const needsVisual =
          action.visual === 'ALL_PAGES' ||
          page.status !== 'EXTRACTED' ||
          !!layout?.diagnostics.length ||
          !!layout?.blocks.some((b) => b.requiresVisual) ||
          /�|∑|∫|\$\$/.test(bytes.subarray(page.startBytes, page.endBytes).toString('utf8'));
        if (needsVisual) add('VISION', page.pageIndex, 0, 0, 'PAGE', true);
        if (page.status === 'EXTRACTED') {
          if (layout?.blocks.length) {
            for (const block of [...layout.blocks].sort((a, b) => a.order - b.order))
              textUnits(page.startBytes + block.offsetBytes, block.lengthBytes, page.pageIndex);
            // Preserve text omitted by geometric grouping (including oversized or unusual items).
            let cursor = 0;
            for (const block of [...layout.blocks].sort((a, b) => a.offsetBytes - b.offsetBytes)) {
              if (
                block.offsetBytes > cursor &&
                bytes
                  .subarray(page.startBytes + cursor, page.startBytes + block.offsetBytes)
                  .toString('utf8')
                  .trim()
              )
                textUnits(page.startBytes + cursor, block.offsetBytes - cursor, page.pageIndex);
              cursor = Math.max(cursor, block.offsetBytes + block.lengthBytes);
            }
            if (
              cursor < page.textBytes &&
              bytes
                .subarray(page.startBytes + cursor, page.endBytes)
                .toString('utf8')
                .trim()
            )
              textUnits(page.startBytes + cursor, page.textBytes - cursor, page.pageIndex);
          } else textUnits(page.startBytes, page.textBytes, page.pageIndex);
        }
      }
    } else textUnits(0, bytes.length, null);
    const plan: ReadingPlan = {
      id,
      consumerKey: this.key(job.consumer, task.authorizationVersion),
      consumer: job.consumer,
      authorizationVersion: task.authorizationVersion,
      generationHash: binding.generationHash,
      collectionId: binding.collectionId,
      documentId: document.id,
      artifactHash: document.artifactHash,
      originalPdfHash:
        document.mediaType === 'application/pdf' ? document.origin.originalHash : null,
      totalPages: document.mediaType === 'application/pdf' ? document.origin.pageCount : null,
      purpose: action.purpose,
      state: units.length ? 'ACTIVE' : 'NEEDS_ATTENTION',
      revision: 1,
      units,
      analyses: [],
      reason: units.length ? null : 'NO_READABLE_UNITS',
    };
    this.store.putRecord('context-reading-plan', id, plan);
  }
  prepare(job: ContextJob, limits = { maxReadCalls: 8, maxReadBytes: 65536 }) {
    const plans = this.list(job.consumer, job.authorizationVersion);
    for (const plan of plans) {
      if (!['ACTIVE', 'WAITING_ANALYSIS'].includes(plan.state)) continue;
      const binding = job.knowledgeBindings.find(
        (b) =>
          b.collectionId === plan.collectionId &&
          b.generationHash === plan.generationHash &&
          (!b.documentIds || b.documentIds.includes(plan.documentId)),
      );
      if (!binding) {
        plan.state = 'STALE';
        plan.reason = 'DOCUMENT_AUTHORITY_CHANGED';
        plan.revision++;
        this.store.putRecord('context-reading-plan', plan.id, plan);
        continue;
      }
      const remaining = plan.units.filter((u) => u.status !== 'ANALYZED');
      const first = remaining[0];
      if (!first) continue;
      const batch: ReadingPlanUnit[] = [];
      let bytes = 0;
      for (const unit of remaining) {
        if (
          batch.length &&
          (unit.kind === 'VISION' ||
            unit.requiresVisual ||
            first.kind === 'VISION' ||
            first.requiresVisual ||
            batch.length >= limits.maxReadCalls ||
            bytes + unit.lengthBytes > Math.min(24576, limits.maxReadBytes))
        )
          break;
        batch.push(unit);
        bytes += unit.lengthBytes;
      }
      job.readingUnit = { planId: plan.id, unitId: first.id };
      job.readingUnits = batch.map((unit) => ({ planId: plan.id, unitId: unit.id }));
      job.pendingReads = [];
      for (const unit of batch) {
        if (unit.kind === 'VISION')
          job.pendingReads.push({
            kind: 'PDF_PAGE',
            collectionId: plan.collectionId,
            documentId: plan.documentId,
            pageIndex: unit.pageIndex!,
            mode: 'VISION',
            purpose: plan.purpose,
          });
        else {
          const blockId = `reading:${unit.id}`;
          job.blocks.push({
            blockId,
            artifactHash: unit.artifactHash,
            offsetBytes: unit.offsetBytes,
            lengthBytes: unit.lengthBytes,
            kind: 'knowledge',
            label: `${plan.documentId} paragraph ${unit.order + 1}`,
            required: false,
            blockType: unit.blockType,
            knowledge: { ...binding, documentId: plan.documentId },
            document: {
              documentId: plan.documentId,
              collectionId: plan.collectionId,
              generationHash: plan.generationHash,
              totalBytes: this.artifacts.read(plan.artifactHash).length,
              ...(plan.originalPdfHash
                ? {
                    originalPdfHash: plan.originalPdfHash,
                    allPagesHaveText: !plan.units.some((u) => u.kind === 'VISION'),
                  }
                : {}),
            },
          });
          job.pendingReads.push({
            kind: 'SOURCE',
            blockId,
            expectedArtifactHash: unit.artifactHash,
            offsetBytes: unit.offsetBytes,
            maxBytes: Math.min(8192, unit.lengthBytes),
            purpose: plan.purpose,
          });
          if (unit.requiresVisual && unit.pageIndex !== null)
            job.pendingReads.push({
              kind: 'PDF_PAGE',
              collectionId: plan.collectionId,
              documentId: plan.documentId,
              pageIndex: unit.pageIndex,
              mode: 'VISION',
              purpose: 'Resolve the paragraph visual-review requirement: ' + plan.purpose,
            });
        }
      }
      return;
    }
  }
  packet(job: ContextJob) {
    const issued = issuedUnits(job);
    const current = job.readingUnit ?? issued[0];
    return this.list(job.consumer, job.authorizationVersion).map((plan) => ({
      id: plan.id,
      purpose: plan.purpose,
      state: plan.state,
      totalUnits: plan.units.length,
      analyzedUnits: plan.units.filter((u) => u.status === 'ANALYZED').length,
      current:
        (current?.planId === plan.id && plan.units.find((u) => u.id === current.unitId)) || null,
      currentUnits: plan.units.filter((u) =>
        issued.some((r) => r.planId === plan.id && r.unitId === u.id),
      ),
      unresolved: plan.units
        .filter((u) => ['UNRESOLVED', 'NEEDS_VISUAL', 'FAILED'].includes(u.status))
        .slice(0, 16),
      terms: plan.analyses
        .flatMap((a) => a.terms.map((t) => ({ ...t, unitId: a.unitId })))
        .slice(-64),
      formulas: plan.analyses
        .flatMap((a) => a.formulas.map((f) => ({ ...f, unitId: a.unitId })))
        .slice(-32),
      dependencies: plan.analyses
        .flatMap((a) => a.dependencies.map((d) => ({ ...d, fromUnitId: a.unitId })))
        .slice(-64),
    }));
  }
  reports(consumer: ContextConsumerRef, authorizationVersion: number) {
    return this.list(consumer, authorizationVersion)
      .slice(-8)
      .map((plan) => {
        const report = {
          planId: plan.id,
          documentId: plan.documentId,
          generationHash: plan.generationHash,
          state: plan.state,
          purpose: plan.purpose,
          units: plan.units,
          analyses: plan.analyses,
          assurance: 'Recorded coverage and model analysis; not independent semantic validation',
        };
        const artifactHash = this.artifacts.put(canonicalJson(report)).hash;
        return {
          id: 'document-report:' + plan.id,
          artifactHash,
          documentId: plan.documentId,
          state: plan.state,
          analyzedUnits: plan.units.filter((u) => u.status === 'ANALYZED').length,
          totalUnits: plan.units.length,
          recentNotes: plan.analyses
            .slice(-3)
            .map((a) => ({ unitId: a.unitId, note: a.note.slice(0, 512) })),
          reason: plan.reason,
        };
      });
  }
  private deliveryEvidence(job: ContextJob, operationId: string) {
    const view = this.store.getRecord<RuntimeContextView>('runtime-context-view', operationId);
    const exposed =
      job.operationId === operationId &&
      view?.operationId === operationId &&
      view.taskId === job.consumer.taskId &&
      view.scopeId === job.consumer.scopeId &&
      view.generation === job.generation &&
      view.authorizationVersion === job.authorizationVersion &&
      view.inputVersion === job.inputVersion &&
      view.contractVersion === job.contractVersion
        ? view.sources.filter((source) => source.exposure === 'CONTENT')
        : [];
    let visuals: ContextVisualPage[] | undefined;
    return {
      text: (unit: ReadingPlanUnit) =>
        exposed.some(
          (source) =>
            source.artifactHash === unit.artifactHash &&
            source.offsetBytes <= unit.offsetBytes &&
            source.offsetBytes + source.lengthBytes >= unit.offsetBytes + unit.lengthBytes,
        ),
      pages: (plan: ReadingPlan, unit: ReadingPlanUnit) =>
        (visuals ??= visibleVisualPages(this.store, job, true)).filter(
          (page) =>
            page.collectionId === plan.collectionId &&
            page.generationHash === plan.generationHash &&
            page.documentId === plan.documentId &&
            page.pageIndex === unit.pageIndex,
        ),
      transcription: (page: ContextVisualPage) =>
        exposed.some((source) => source.artifactHash === page.artifactHash),
    };
  }
  deliver(job: ContextJob, operationId: string) {
    if (job.operationId !== operationId) return;
    const evidence = this.deliveryEvidence(job, operationId);
    for (const ref of issuedUnits(job)) {
      const [plan] = this.list(job.consumer, job.authorizationVersion, ref.planId);
      const unit = plan?.units.find((u) => u.id === ref.unitId);
      if (!plan || !unit || unit.delivered) continue;
      const received =
        unit.kind === 'TEXT'
          ? evidence.text(unit)
          : evidence
              .pages(plan, unit)
              .some(
                (page) =>
                  (page.operationId === operationId && page.deliveredPageImage) ||
                  evidence.transcription(page),
              );
      if (received) {
        unit.delivered = true;
        unit.status = 'DELIVERED';
        unit.operationId = operationId;
        this.store.putRecord('context-reading-plan', plan.id, plan);
      }
    }
  }
  analyze(job: ContextJob, operationId: string, analyses: ReadingUnitAnalysis[]) {
    const issued = issuedUnits(job);
    if (analyses.some((a) => !issued.some((r) => r.planId === a.planId && r.unitId === a.unitId)))
      throw new HoraeError('READING_UNIT_INVALID', 'Analysis references an unissued unit');
    const evidence = this.deliveryEvidence(job, operationId);
    const receipts: Array<{ unitId: string; status: string }> = [];
    for (const analysis of analyses) {
      const [plan] = this.list(job.consumer, job.authorizationVersion, analysis.planId);
      const unit = plan?.units.find((u) => u.id === analysis.unitId);
      if (
        !plan ||
        !unit ||
        analysis.dependencies.some((d) => !plan.units.some((u) => u.id === d.unitId))
      )
        throw new HoraeError(
          'READING_UNIT_INVALID',
          'The reading unit or its dependency is unavailable',
        );
      let delivered = false,
        visualComplete = true;
      if (unit.kind === 'TEXT') delivered = evidence.text(unit);
      else {
        const pages = evidence.pages(plan, unit).filter(evidence.transcription);
        delivered = pages.length > 0;
        visualComplete = pages.some((page) => page.analysisReportedComplete);
      }
      if (!delivered) {
        unit.status = 'FAILED';
        plan.state = 'NEEDS_ATTENTION';
        plan.reason = 'SOURCE_NOT_DELIVERED';
        plan.revision++;
        this.store.putRecord('context-reading-plan', plan.id, plan);
        receipts.push({ unitId: unit.id, status: 'SOURCE_NOT_DELIVERED' });
        continue;
      }
      if (unit.kind === 'TEXT' && unit.requiresVisual)
        visualComplete = evidence
          .pages(plan, unit)
          .some((page) => page.analysisReportedComplete && evidence.transcription(page));
      if (analysis.status === 'NEEDS_VISUAL') unit.requiresVisual = true;
      unit.delivered = true;
      unit.operationId = operationId;
      unit.note = analysis.note;
      unit.status =
        analysis.status === 'ANALYZED' && !visualComplete ? 'UNRESOLVED' : analysis.status;
      plan.analyses = plan.analyses.filter((a) => a.unitId !== unit.id);
      plan.analyses.push({
        ...analysis,
        status: unit.status as ReadingUnitAnalysis['status'],
        operationId,
      });
      plan.revision++;
      plan.state = plan.units.every((u) => u.status === 'ANALYZED' && u.delivered)
        ? 'COMPLETE'
        : plan.units.some((u) => ['UNRESOLVED', 'NEEDS_VISUAL', 'FAILED'].includes(u.status))
          ? 'NEEDS_ATTENTION'
          : 'ACTIVE';
      plan.reason = plan.state === 'NEEDS_ATTENTION' ? 'UNRESOLVED_DOCUMENT_ANALYSIS' : null;
      this.store.putRecord('context-reading-plan', plan.id, plan);
      receipts.push({ unitId: unit.id, status: 'RECORDED_MODEL_ANALYSIS' });
    }
    const missing = issued.filter(
      (unit) => !analyses.some((a) => a.planId === unit.planId && a.unitId === unit.unitId),
    );
    if (missing.length) this.pause(job, 'MISSING_UNIT_ANALYSIS', missing);
    return receipts;
  }
  pause(job: ContextJob, reason: string, units = issuedUnits(job)) {
    for (const planId of new Set(units.map((r) => r.planId))) {
      const [plan] = this.list(job.consumer, job.authorizationVersion, planId);
      if (
        !plan ||
        !['ACTIVE', 'WAITING_ANALYSIS'].includes(plan.state) ||
        !units.some((ref) => ref.planId === planId && plan.units.some((u) => u.id === ref.unitId))
      )
        continue;
      plan.state = reason === 'CONSUMER_CHANGED' ? 'WAITING_ANALYSIS' : 'NEEDS_ATTENTION';
      plan.reason = reason;
      plan.revision++;
      this.store.putRecord('context-reading-plan', plan.id, plan);
    }
  }
}
