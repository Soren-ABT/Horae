import { z } from 'zod';
import { canonicalJson, type Task } from '../../contracts/src/index.js';
import { NetSearchInputSchema } from '../../contracts/src/net.js';
import type { BilateralDialogueMarker } from '../../contracts/src/reasoning-dialogue.js';
import type { ReasoningWorkUnit } from '../../contracts/src/reasoning-assist.js';
import type { UserToolRequest, UserTurnRecord } from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';

export const DialogueSearchSchema = z.strictObject({ search: NetSearchInputSchema });
export const DialogueWebSearchInstruction =
  '原问确实需要公开资料时，可返回 {search:{query,limit}}，每次返回只提出一项检索。' +
  '检索发送到已授权的公共搜索服务。说明结论时标明已读结果的 sourceId 和具体链接。' +
  '搜索摘要只是线索，若未读到原始页面应说明。';

type SearchRecords = Pick<Store, 'getRecord'>;

export function dialogueSearchTurn(store: SearchRecords, request: UserToolRequest) {
  if (request.call.name !== 'net.search' || !request.consumer?.workUnitId) return null;
  const turn = store.getRecord<UserTurnRecord>('user-turn', request.sourceTurnId);
  return turn?.reasoning?.dialogue ? turn : null;
}

export function dialogueSearchFrameCurrent(store: SearchRecords, task: Task, turn: UserTurnRecord) {
  const frame = turn.reasoning;
  const marker = frame?.dialogue;
  if (
    !frame ||
    !marker ||
    marker.verification ||
    (frame.consumer?.scopeId ?? 'root') !== 'root' ||
    turn.taskId !== task.id ||
    turn.inputVersion !== task.inputVersion ||
    turn.contractVersion !== task.contractVersion ||
    frame.authorizationVersion !== task.authorizationVersion ||
    frame.ownerEpoch !== task.ownerEpoch
  )
    return false;
  const unit = store.getRecord<ReasoningWorkUnit>('reasoning-work-unit', frame.workUnitId);
  const dialogue = unit?.dialogue;
  const round = dialogue?.rounds.at(-1);
  return (
    unit?.taskId === task.id &&
    unit.epoch === frame.epoch &&
    unit.sourceRunId === turn.runId &&
    unit.state === 'ACTIVE' &&
    !dialogue?.outcome &&
    round?.round === marker.round &&
    round?.generation === marker.generation &&
    round?.snapshotHash === marker.snapshotHash &&
    !round?.replies[marker.seat]
  );
}

export function dialogueSearchPages(
  store: Pick<Store, 'getRecord' | 'recordsForTask'>,
  artifacts: Pick<ArtifactStore, 'read'>,
  task: Task,
  unit: ReasoningWorkUnit,
  marker: Pick<BilateralDialogueMarker, 'seat' | 'generation'>,
  profileRevision: number,
) {
  const published = new Set(
    unit.dialogue?.rounds
      .filter(
        (round) =>
          round.generation < marker.generation ||
          (!!unit.dialogue?.directed &&
            !round.independent &&
            round.generation === marker.generation),
      )
      .flatMap((round) =>
        Object.values(round.replies).flatMap((receipt) =>
          receipt
            ? [
                ...receipt.answer.points.flatMap((point) => point.sources),
                ...receipt.answer.followUps.flatMap((followUp) => followUp.sources ?? []),
              ]
            : [],
        ),
      ),
  );
  return store.recordsForTask<UserToolRequest>('user-tool-request', task.id).flatMap((request) => {
    if (
      request.consumer?.workUnitId !== unit.workUnitId ||
      request.webSearchRevision !== profileRevision ||
      request.authorizationVersion !== task.authorizationVersion ||
      !['SUCCEEDED', 'FAILED'].includes(request.state)
    )
      return [];
    const source = dialogueSearchTurn(store, request);
    const frame = source?.reasoning;
    if (
      !frame ||
      frame.epoch !== unit.epoch ||
      !frame.dialogue ||
      frame.dialogue.generation > marker.generation
    )
      return [];
    const artifactHash = request.resultArtifactHash;
    const sourceId =
      artifactHash && request.state === 'SUCCEEDED'
        ? `web-search:${request.id}:${artifactHash}`
        : undefined;
    if (frame.dialogue.seat !== marker.seat && (!sourceId || !published.has(sourceId))) return [];
    const json = {
      ...(sourceId ? { sourceId } : {}),
      requestId: request.id,
      query: request.call.name === 'net.search' ? request.call.arguments.query : '',
      ...(artifactHash
        ? { artifactHash, result: JSON.parse(artifacts.read(artifactHash).toString('utf8')) }
        : { error: request.reason }),
    };
    return [
      { ...(sourceId ? { sourceId } : {}), json, length: Buffer.byteLength(canonicalJson(json)) },
    ];
  });
}
