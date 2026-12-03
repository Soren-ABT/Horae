import { canonicalJson } from '../../contracts/src/index.js';
import type { ReasoningWorkUnit } from '../../contracts/src/reasoning-assist.js';
import type {
  BilateralDialogueState,
  DialogueReport,
  DialogueReportPage,
} from '../../contracts/src/reasoning-dialogue.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { contextParts } from './context-candidates.js';
import { indexUnreviewedInputs } from './directed-dialogue-report.js';
import { mergeRanges } from './directed-dialogue-stage-window.js';

type InputRead = NonNullable<NonNullable<BilateralDialogueState['directed']>['consumerInputRead']>;
type Excerpt = {
  report?: { supplements?: DialogueReport['supplements'] | undefined } | null;
  page?: Pick<DialogueReportPage, 'offset' | 'content'>;
};

/** Ranges are in the sealed JSON string for each original, including its quotation marks. */
export function consumerInputExposure(
  report: DialogueReport,
  original: string,
  shown: Excerpt,
  previous: InputRead,
) {
  const positions = indexUnreviewedInputs(report, original) ?? [];
  const page = shown.page;
  const exactPage =
    page &&
    Number.isSafeInteger(page.offset) &&
    page.offset >= 0 &&
    typeof page.content === 'string' &&
    page.content.length > 0 &&
    original.slice(page.offset, page.offset + page.content.length) === page.content;
  return positions.map(({ id, start, end }, i) => {
    const index = report.unreviewedInputs![i]!.supplementIndex;
    const source = report.supplements![index]!;
    const preview = shown.report?.supplements?.[index];
    let ranges = previous.inputs.find((entry) => entry.id === id)?.ranges ?? [];
    if (preview === source) return { id, ranges: [[0, end - start] as [number, number]] };
    if (
      typeof preview === 'string' &&
      preview.endsWith('…') &&
      source.startsWith(preview.slice(0, -1))
    ) {
      const prefix = JSON.stringify(preview.slice(0, -1)).slice(0, -1);
      if (original.startsWith(prefix, start)) ranges = mergeRanges(ranges, 0, prefix.length);
    }
    if (exactPage) {
      const left = Math.max(start, page.offset);
      const right = Math.min(end, page.offset + page.content.length);
      if (left < right) ranges = mergeRanges(ranges, left - start, right - start);
    }
    return { id, ranges };
  });
}

export function unreadConsumerInputs(report: DialogueReport, inputs: InputRead['inputs']) {
  return (report.unreviewedInputs ?? [])
    .filter(({ id, supplementIndex }) => {
      const ranges = inputs.find((entry) => entry.id === id)?.ranges;
      return (
        ranges?.length !== 1 ||
        ranges[0]![0] !== 0 ||
        ranges[0]![1] !== JSON.stringify(report.supplements![supplementIndex]).length
      );
    })
    .map(({ id }) => id);
}

/** Native providers receive the last user message in the wire body. Earlier turns and
 * the parallel debug prompt do not establish what arrived in this turn. */
type WireUser = { role?: string; content?: unknown; parts?: { text?: string }[] };
type WireBody = { input?: WireUser[]; messages?: WireUser[]; contents?: WireUser[] };
function issuedPacket(request: { prompt: string; native?: { provider: string; body: WireBody } }) {
  if (!request.native) return contextParts({ prompt: request.prompt }).packet;
  const { provider, body } = request.native;
  const last = (
    provider === 'openai' ? body.input : provider === 'anthropic' ? body.messages : body.contents
  )?.at(-1);
  if (last?.role !== 'user') return undefined;
  const text = typeof last.content === 'string' ? last.content : last.parts?.[0]?.text;
  if (typeof text !== 'string') return undefined;
  const packet = JSON.parse(text);
  return typeof packet.currentPacket === 'string' ? JSON.parse(packet.currentPacket) : packet;
}

export function recordConsumerInputExposure(
  store: Pick<Store, 'putRecord'>,
  artifacts: Pick<ArtifactStore, 'read'>,
  unit: ReasoningWorkUnit,
  turn: { id: string; taskId: string; requestArtifactHash: string; scopeId?: string },
) {
  const dialogue = unit.dialogue;
  const tracking = dialogue?.directed?.consumerInputRead;
  const outcome = dialogue?.outcome;
  if (
    !tracking ||
    outcome?.kind !== 'LIMITED' ||
    !outcome.report.unreviewedInputs ||
    tracking.reportArtifactHash !== dialogue?.reportArtifactHash ||
    dialogue?.directed?.issuedTurnId !== turn.id ||
    unit.taskId !== turn.taskId ||
    (unit.consumer?.scopeId ?? 'root') !== (turn.scopeId ?? 'root')
  )
    return;
  const manifest = JSON.parse(artifacts.read(turn.requestArtifactHash).toString('utf8'));
  if (
    manifest.kind !== 'model-text-request' ||
    manifest.taskId !== turn.taskId ||
    manifest.turnId !== turn.id
  )
    return;
  let packet;
  try {
    packet = issuedPacket(manifest.request);
  } catch {
    return;
  }
  if (
    packet?.taskId !== turn.taskId ||
    (packet.scopeId ?? 'root') !== (turn.scopeId ?? 'root') ||
    !Array.isArray(packet.dialogueReports)
  )
    return;
  const shown = packet.dialogueReports.find(
    (r: { workUnitId?: string; reportArtifactHash?: string }) =>
      r?.workUnitId === unit.workUnitId && r.reportArtifactHash === tracking.reportArtifactHash,
  );
  if (!shown) return;
  const original = artifacts.read(tracking.reportArtifactHash).toString('utf8');
  if (original !== canonicalJson(outcome.report)) return;
  const inputs = consumerInputExposure(outcome.report, original, shown, tracking);
  if (canonicalJson(inputs) === canonicalJson(tracking.inputs)) return;
  tracking.inputs = inputs;
  unit.revision++;
  store.putRecord('reasoning-work-unit', unit.workUnitId, unit);
}
