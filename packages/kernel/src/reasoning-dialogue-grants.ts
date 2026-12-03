import { HoraeError, type Task } from '../../contracts/src/index.js';
import { DirectedDiscussionTotalLimit } from '../../contracts/src/reasoning-dialogue.js';
import type { ReasoningWorkUnit } from '../../contracts/src/reasoning-assist.js';
import type { UserToolRequest, UserTurnRecord } from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import { createSourceAccess, type DialogueHistorySnapshot } from './reasoning-dialogue-context.js';
import type { ToolDisclosable } from './reasoning-dialogue-history.js';
import { allowedWebSearch } from './web-search-state.js';

type Reference = { id: string; artifactHash?: string | null };
type IssuedPacket = {
  history?: { entries: Reference[] };
  readPages?: Array<Reference | { kind: 'history'; entries: Reference[] }>;
  ownReadPages?: Array<{ kind: string; id?: string; artifactHash?: string }>;
  originals?: Array<{ source: Reference }>;
  target?: { source?: Reference } | null;
  webSearchResults?: Array<{ requestId: string; sourceId?: string }>;
};
type Exposure = { refs: Reference[]; searches: { requestId: string; sourceId?: string }[] };
const protectedId = (id: string) =>
  /^(project|knowledge|attachment|tool|scope-tool)-/.test(id) || id.startsWith('web-search:');
// The contexts are immutable; only their identifiers are cached. Grants are read afresh.
const acceptedInputs = new WeakMap<
  Store,
  Map<string, { unitId: string; taskId: string; hash: string; exposure: Exposure }>
>();
const revoked = () => {
  throw new HoraeError(
    'REASONING_SOURCE_REVOKED',
    'A disclosed discussion source is no longer available',
  );
};

/** Check only named or included records. A directory's undisclosed entries confer no reading rights. */
export function dialogueGrantChecker(
  store: Store,
  artifacts: ArtifactStore,
  task: Task,
  toolDisclosable?: ToolDisclosable,
) {
  const catalogues = new Map<string, (ref: Reference) => void>();
  const checked = new Set<string>();
  let web: ReturnType<typeof allowedWebSearch> | undefined;
  const checkSearch = (requestId: string, sourceId?: string) => {
    web = web === undefined ? allowedWebSearch(store, task) : web;
    const request = store.getRecord<UserToolRequest>('user-tool-request', requestId);
    if (
      !web ||
      request?.taskId !== task.id ||
      request.webSearchRevision !== web.profileRevision ||
      request.authorizationVersion !== task.authorizationVersion ||
      request.call.name !== 'net.search' ||
      (sourceId && sourceId !== 'web-search:' + requestId + ':' + request.resultArtifactHash)
    )
      revoked();
  };
  const check = (snapshotHash: string, ref: Reference) => {
    if (ref.id.startsWith('web-search:')) {
      checkSearch(ref.id.slice('web-search:'.length, ref.id.lastIndexOf(':')), ref.id);
      return;
    }
    // These prefixes are minted by the frozen history builder for individually revocable records.
    if (!protectedId(ref.id)) return;
    let granted = catalogues.get(snapshotHash);
    if (!granted) {
      const snapshot: DialogueHistorySnapshot = JSON.parse(
        artifacts.read(snapshotHash).toString('utf8'),
      );
      const rows = new Map(
        [...snapshot.entries, ...snapshot.materials].map((row) => [row.id, row]),
      );
      const access = createSourceAccess(store, artifacts, task, snapshot, toolDisclosable);
      granted = ({ id, artifactHash }) => {
        const row = rows.get(id);
        if (
          !row ||
          (artifactHash !== undefined && row.artifactHash !== artifactHash) ||
          !access(row)
        )
          revoked();
      };
      catalogues.set(snapshotHash, granted);
    }
    const key = snapshotHash + ':' + ref.id + ':' + (ref.artifactHash ?? '');
    if (!checked.has(key)) {
      granted(ref);
      checked.add(key);
    }
  };
  const checkExposure = (hash: string, exposure: Exposure) => {
    for (const row of exposure.refs) check(hash, row);
    for (const page of exposure.searches) checkSearch(page.requestId, page.sourceId);
  };
  let cache = acceptedInputs.get(store);
  if (!cache) acceptedInputs.set(store, (cache = new Map()));
  const inputs = cache;
  const checkTurn = (
    unitId: string,
    turnId: string,
    turn?: UserTurnRecord,
    context?: ReturnType<typeof readIssuedDialogueContext>,
    decision = false,
  ) => {
    let saved = inputs.get(turnId);
    if (!saved) {
      turn ??= store.getRecord<UserTurnRecord>('user-turn', turnId) ?? undefined;
      // Automatic admission may bind a main/cluster advisory decision made before the seats existed.
      if (decision && !turn?.reasoning?.dialogue) return;
      if (
        !turn ||
        turn.taskId !== task.id ||
        turn.reasoning?.workUnitId !== unitId ||
        !turn.reasoning.dialogue
      )
        return revoked();
      try {
        saved = {
          unitId,
          taskId: task.id,
          hash: turn.reasoning.dialogue.snapshotHash,
          exposure: issuedExposure(context ?? readIssuedDialogueContext(artifacts, turn)),
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return revoked();
        throw error;
      }
      if (inputs.size >= DirectedDiscussionTotalLimit) inputs.delete(inputs.keys().next().value!);
      inputs.set(turnId, saved);
    }
    if (saved.unitId !== unitId || saved.taskId !== task.id) revoked();
    checkExposure(saved.hash, saved.exposure);
  };
  return {
    check,
    checkAccepted: (unit: ReasoningWorkUnit, id: string, decision = false) =>
      checkTurn(unit.workUnitId, id, undefined, undefined, decision),
    checkIssued: (turn: UserTurnRecord, context?: ReturnType<typeof readIssuedDialogueContext>) =>
      checkTurn(turn.reasoning!.workUnitId, turn.id, turn, context),
  };
}

function issuedExposure(context: ReturnType<typeof readIssuedDialogueContext>): Exposure {
  const p: IssuedPacket = context.packet;
  const refs = new Map<string, Reference>();
  const check = (ref: Reference) => {
    if (protectedId(ref.id) && (!refs.has(ref.id) || ref.artifactHash))
      refs.set(ref.id, {
        id: ref.id,
        ...(ref.artifactHash ? { artifactHash: ref.artifactHash } : {}),
      });
  };
  for (const row of p.history?.entries ?? []) check(row);
  for (const page of p.readPages ?? []) {
    if ('entries' in page) page.entries.forEach(check);
    else check(page);
  }
  for (const row of p.ownReadPages ?? [])
    if (row.kind === 'source' && row.id)
      check({ id: row.id, ...(row.artifactHash ? { artifactHash: row.artifactHash } : {}) });
  for (const row of p.originals ?? []) check(row.source);
  if (p.target?.source) check(p.target.source);
  for (const id of context.manifest.dialogueSources ?? []) check({ id });
  return {
    refs: [...refs.values()],
    searches: (p.webSearchResults ?? []).map(({ requestId, sourceId }) => ({
      requestId,
      ...(sourceId ? { sourceId } : {}),
    })),
  };
}

/** Published replies and the sealed report retain the authority of their cited originals. */
export function assertPublishedDialogueGrants(
  checker: ReturnType<typeof dialogueGrantChecker>,
  unit: ReasoningWorkUnit,
) {
  const state = unit.dialogue;
  if (!state) return;
  const decisions = state.directed?.decisions ?? [];
  const start = decisions.findLastIndex((d) => d.result.relation === 'REPLACE');
  for (const decision of decisions.slice(Math.max(0, start)))
    checker.checkAccepted(unit, decision.turnId, true);
  for (const round of state.rounds) {
    const hash = round.snapshotHash ?? state.admissionHistoryHash;
    const checkIds = (ids?: string[]) => hash && ids?.forEach((id) => checker.check(hash, { id }));
    for (const receipt of Object.values(round.replies)) {
      if (!receipt) continue;
      checker.checkAccepted(unit, receipt.turnId);
      for (const p of receipt.answer.points) {
        checkIds(p.sources);
        checkIds(p.challenge?.sources);
      }
      for (const reply of receipt.answer.replies)
        for (const probe of reply.checks ?? []) checkIds(probe.sources);
      for (const next of receipt.answer.followUps) checkIds(next.sources);
    }
  }
  if (state.verification?.result) {
    checker.checkAccepted(unit, state.verification.result.turnId);
    if (!state.admissionHistoryHash) return;
    for (const row of state.verification.sources)
      checker.check(state.admissionHistoryHash, {
        id: row.id,
        artifactHash: row.expectedArtifactHash,
      });
    const target = state.verification.target;
    if (target)
      checker.check(state.admissionHistoryHash, {
        id: target.id,
        artifactHash: target.expectedArtifactHash,
      });
  }
}

export function readIssuedDialogueContext(artifacts: ArtifactStore, turn: UserTurnRecord) {
  const context = JSON.parse(artifacts.read(turn.contextArtifactHash).toString('utf8')) as {
    prompt: string;
    manifest: { dialogueSources: string[] };
  };
  return {
    packet: JSON.parse(context.prompt.slice(context.prompt.lastIndexOf('\n') + 1)),
    manifest: context.manifest,
  };
}
