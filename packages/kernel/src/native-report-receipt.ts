import { nativeCurrentPacket } from './native-current-packet.js';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/index.js';
import { IdentifierSchema, Sha256HexSchema } from '../../contracts/src/protocol-primitives.js';
import {
  DialogueReportSchema,
  type DialogueReport,
  DialogueStageReportSchema,
  DirectedDialogueVersions,
} from '../../contracts/src/reasoning-dialogue.js';
import { WorkProposalSchema } from '../../contracts/src/user-task-proposal.js';
import type { ProviderRequest } from '../../providers/src/types.js';
import {
  fullDialogueReportBytes,
  reportStageReservations,
  unresolvedStageRefs,
} from './directed-dialogue-report.js';

const advertisementPrefix = 'HORAE_REPORT_RECEIPT_V1 ';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseRecord(value: unknown) {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return record(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function reportIdentity(packet: Record<string, unknown>) {
  const reports = packet.dialogueReports;
  if (packet.ongoingDiscussion || !Array.isArray(reports) || reports.length !== 1) return;
  const item: unknown = reports[0];
  if (!record(item) || !record(item.report)) return;
  const workUnitId = IdentifierSchema.safeParse(item.workUnitId);
  const reportArtifactHash = Sha256HexSchema.safeParse(item.reportArtifactHash);
  if (
    !workUnitId.success ||
    !reportArtifactHash.success ||
    !DirectedDialogueVersions.safeParse(item.report.version).success
  )
    return;
  return { workUnitId: workUnitId.data, reportArtifactHash: reportArtifactHash.data };
}

function reference(identity: NonNullable<ReturnType<typeof reportIdentity>>) {
  const digest = createHash('sha256').update(canonicalJson(identity)).digest('hex');
  return 'R-' + digest.slice(0, 12);
}

export function nativeReportReference(packet: Record<string, unknown>): string | undefined {
  const identity = reportIdentity(packet);
  return identity && reference(identity);
}

export function nativeReportBinding(packet: Record<string, unknown>, reportRef: string) {
  const identity = reportIdentity(packet);
  return identity && reference(identity) === reportRef ? identity : undefined;
}

export function nativeReportAdvertisement(reportRef: string): string {
  return advertisementPrefix + reportRef;
}

const stablePointRef = /^[A-Za-z0-9._:@-]+#[A-Za-z0-9._:@-]+$/;

/** Offer choices from a small, complete original. Do not promote model-authored prose to instructions. */
export function nativeUnresolvedChoices(handoff: Record<string, unknown>) {
  if (handoff.page || !record(handoff.report) || handoff.report.completion !== 'LIMITED') return;
  const original = canonicalJson(handoff.report);
  if (
    Buffer.byteLength(original) > fullDialogueReportBytes ||
    createHash('sha256').update(original).digest('hex') !== handoff.reportArtifactHash
  )
    return;
  const parsed = DialogueReportSchema.safeParse(handoff.report);
  if (!parsed.success || parsed.data.unreviewedInputs) return;
  const stage = parsed.data.stage;
  if (stage?.state !== 'UNCONFIRMED' || !IdentifierSchema.safeParse(stage.offerTurnId).success)
    return;
  const eligibleRefs = [...unresolvedStageRefs(parsed.data, stage)];
  const deferredItems = stage.proposal.items
    .filter((item) => item.status === 'DEFERRED')
    .map(({ requirement, refs }) => ({ requirement, refs }));
  const reservationRefsWhenCited = [
    ...new Set(
      reportStageReservations(stage)
        .filter((r) => r.impact !== 'LATER')
        .map((r) => r.ref),
    ),
  ];
  if (
    (!eligibleRefs.length && !deferredItems.length) ||
    ![
      ...eligibleRefs,
      ...reservationRefsWhenCited,
      ...deferredItems.flatMap((item) => item.refs),
    ].every((ref) => stablePointRef.test(ref)) ||
    !deferredItems.every((item) => /^q[1-8]$/.test(item.requirement))
  )
    return;
  return { offerTurnId: stage.offerTurnId, eligibleRefs, deferredItems, reservationRefsWhenCited };
}

/** Project only stage identifiers into the example. The parent supplies its decision and wording. */
export function nativeReadyActionExample(value: unknown) {
  const parsed = DialogueStageReportSchema.safeParse(value);
  if (!parsed.success) return;
  const { state, offerTurnId, proposal, review, unreadOffer } = parsed.data;
  if (state !== 'READY' || unreadOffer || review?.readiness !== 'READY') return;
  const reservations = reportStageReservations(parsed.data);
  if (reservations.some((entry) => entry.impact === 'BLOCKS_ACTION')) return;
  const refs = [...new Set(proposal.items.flatMap((item) => item.refs))];
  const reservationRefs = [
    ...new Set(reservations.filter((entry) => entry.impact !== 'LATER').map((entry) => entry.ref)),
  ];
  if (
    !refs.length ||
    ![...refs, ...reservationRefs].every((ref) => stablePointRef.test(ref)) ||
    !proposal.items.every((item) => /^q[1-8]$/.test(item.requirement))
  )
    return;
  const deferredRequirements = proposal.items
    .filter((item) => item.status === 'DEFERRED' && item.reason)
    .map((item) => item.requirement);
  const valueMentions = proposal.items
    .filter((item) => item.resultRef)
    .map((item) => ({
      requirement: item.requirement,
      excerpt: '<逐字复制 message 中含该项核对数值与单位的片段>',
    }));
  return {
    refs,
    stageUse: {
      offerTurnId,
      scope: 'ACTION',
      reservationRefs,
      ...(deferredRequirements.length ? { deferredRequirements } : {}),
      ...(valueMentions.length ? { valueMentions } : {}),
    },
  };
}

function frozenHandoff(native: NonNullable<ProviderRequest['native']>, reportRef: string) {
  const current = nativeCurrentPacket(native);
  if (!current) return;
  const ads = current.instructions
    .split(/\r?\n/)
    .filter((line) => line.startsWith(advertisementPrefix));
  if (ads.length !== 1 || ads[0] !== nativeReportAdvertisement(reportRef)) return;
  return nativeReportBinding(current.packet, reportRef);
}

/** Describe a malformed original only when this sealed native turn advertised its report. */
export function nativeReviewReceiptProblem(
  request: ProviderRequest,
  originalReply: string,
  report: DialogueReport,
  expected: { workUnitId: string; reportArtifactHash: string },
) {
  const stage = report.stage;
  if (
    !request.native ||
    report.completion !== 'CONVERGED' ||
    stage?.state !== 'READY' ||
    report.intent?.stageGoal !== 'EVALUATION' ||
    stage.proposal.actionKind !== 'REVIEW'
  )
    return;
  const candidate = parseRecord(originalReply);
  if (
    !candidate ||
    typeof candidate.message !== 'string' ||
    ('kind' in candidate && candidate.kind !== 'candidate') ||
    !record(candidate.dialogueUse)
  )
    return;
  const use = candidate.dialogueUse;
  if (use.decision !== 'USED' && use.decision !== 'QUALIFIED') return;
  const advertised = reference(expected);
  const matches =
    'reportRef' in use
      ? use.reportRef === advertised && !('workUnitId' in use) && !('reportArtifactHash' in use)
      : use.workUnitId === expected.workUnitId &&
        use.reportArtifactHash === expected.reportArtifactHash;
  if (!matches) return;
  const issued = frozenHandoff(request.native, advertised);
  if (
    issued?.workUnitId !== expected.workUnitId ||
    issued.reportArtifactHash !== expected.reportArtifactHash
  )
    return;
  if (!record(use.stageUse) || use.stageUse.offerTurnId !== stage.offerTurnId) return;
  if (candidate.version !== 1 || candidate.kind !== 'candidate' || 'valueMentions' in use)
    return stage.proposal.items.some((item) => item.resultRef)
      ? 'readyReviewEnvelopeWithValues'
      : 'readyReviewEnvelope';
  if (use.stageUse.scope === 'CONCLUSION') return 'readyReviewScope';
}

/** Expand an explicit final receipt without changing the provider's raw response or transcript. */
export function normalizeNativeReportReceipt(
  request: ProviderRequest,
  candidateJson: string,
): string {
  if (!request.native || !candidateJson.includes('"reportRef"')) return candidateJson;
  const candidate = parseRecord(candidateJson);
  if (candidate?.kind !== 'candidate' || !record(candidate.dialogueUse)) return candidateJson;
  const { reportRef, ...use } = candidate.dialogueUse;
  if (
    typeof reportRef !== 'string' ||
    !/^R-[0-9a-f]{12}$/.test(reportRef) ||
    'workUnitId' in use ||
    'reportArtifactHash' in use
  )
    return candidateJson;
  const identity = frozenHandoff(request.native, reportRef);
  if (!identity) return candidateJson;
  const expanded = { ...candidate, dialogueUse: { ...use, ...identity } };
  return WorkProposalSchema.safeParse(expanded).success ? canonicalJson(expanded) : candidateJson;
}
