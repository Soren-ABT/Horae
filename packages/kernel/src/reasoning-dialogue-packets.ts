import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import { seatCorrection } from './directed-dialogue-retry.js';
import {
  assertPublishedDialogueGrants,
  dialogueGrantChecker,
} from './reasoning-dialogue-grants.js';
import type { ReasoningWorkUnit } from '../../contracts/src/reasoning-assist.js';
import type { UserTurnRecord } from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';
import type { AgentMdManifest } from '../../contracts/src/agent-md.js';
import { taskAgentMd, agentMdPacket, projectedAgentMdManifest } from './agent-md-context.js';
import type { ReasoningHost } from './reasoning-state.js';
import { reasoningInputBudget } from './reasoning-history-window.js';
import { directedLedger, directedPacket, visibleDirectedReceipts } from './directed-dialogue.js';
import { expandPeerSpeech, projectRecentSpeeches } from './directed-dialogue-speech.js';
import { fitDialogueReadPage } from './directed-dialogue-read-window.js';
import { projectClaimWindow } from './directed-dialogue-claim-window.js';
import {
  projectDialogueSupplements,
  supplementInstruction,
} from './directed-dialogue-supplements.js';
import { projectDialogueContinuity } from './directed-dialogue-continuity.js';
import { projectStageWindow } from './directed-dialogue-stage.js';
import {
  directedInstructions,
  directedPosition,
  directedPredecessor,
  routingInstructionsFor,
} from './directed-dialogue-routing.js';
import {
  DIALOGUE_OUTPUT_INSTRUCTIONS,
  DIALOGUE_PROMPT_VERSION,
  LEGACY_DIALOGUE_PROMPT_VERSION,
  dialogueStage,
  discussionInstructions,
  sealedRoundViews,
} from './reasoning-dialogue-prompts.js';
import { allowedWebSearch } from './web-search-state.js';
import { DialogueWebSearchInstruction, dialogueSearchPages } from './reasoning-dialogue-search.js';
import {
  DirectedDialogueVersion,
  type BilateralDialogueMarker,
  type BilateralDialogueState,
  type DialogueVerificationState,
} from '../../contracts/src/reasoning-dialogue.js';
import {
  discussionConcerns,
  dialogueRequiredReplies,
  dialogueRound,
  parseDialogueJson,
  previousDiscussion,
} from './reasoning-dialogue.js';
import {
  assertLiveSnapshot,
  buildBlindDialogueContext,
  dialogueHistoryIndex,
  dialogueReadingAccess,
  dialogueInstructions,
  freezeDialogueHistory,
  projectDialogueHistory,
  type DialogueHistoryPage,
  type DialogueHistorySnapshot,
} from './reasoning-dialogue-context.js';
import { dialogueSeatImages, type DialogueProviderImage } from './reasoning-dialogue-media.js';
import {
  DialogueVerificationInstruction,
  pendingDialogueVerification,
} from './reasoning-dialogue-verification.js';

function fail(code: string, message: string): never {
  throw new HoraeError(code, message);
}
interface PacketLifecycle {
  put(unit: ReasoningWorkUnit): void;
  canReadMore(task: Task, unit: ReasoningWorkUnit, seat: 'A' | 'B'): boolean;
}

interface DialoguePacket {
  agentMd?: AgentMdManifest;
  marker: BilateralDialogueMarker;
  instructions: string;
  packet: string;
  visibleSourceIds: string[];
  images?: DialogueProviderImage[];
  webSearchRevision?: number;
}

/** Builds authorized, bounded model inputs for one frozen dialogue version and seat. */
export class ReasoningDialoguePackets {
  constructor(
    private store: Store,
    private artifacts: ArtifactStore,
    private host: Pick<ReasoningHost, 'root' | 'toolDisclosable'>,
    private lifecycle: PacketLifecycle,
  ) {}

  freezeDialogueHistory(task: Task, scopeId?: string) {
    return this.artifacts.put(
      canonicalJson(
        freezeDialogueHistory(this.store, this.artifacts, task, this.host.toolDisclosable, scopeId),
      ),
    ).hash;
  }

  dialogueContext(task: Task, u: ReasoningWorkUnit, issuedSeat?: 'A' | 'B'): DialoguePacket {
    const state = u.dialogue!;
    this.assertSourcesCurrent(task, u);
    const config = this.dialogueConfig(u);
    const verification = pendingDialogueVerification(state);
    if (verification) {
      if (canonicalJson(config.dialogueVerification) !== canonicalJson(verification))
        fail(
          'REASONING_CONFIG_CONFLICT',
          'The independent check differs from its frozen selection',
        );
      const projected = this.dialogueVerificationContext(task, state, verification);
      const marker: BilateralDialogueMarker = {
        version: state.version,
        phase: state.phase,
        generation: state.generation,
        round: state.round,
        snapshotHash: state.admissionHistoryHash!,
        seat: 'A',
        verification: true,
      };
      return { ...projected, marker };
    }
    const round = dialogueRound(state);
    const seat = issuedSeat ?? (round.replies.A ? 'B' : 'A');
    if (
      state.directed &&
      seat === 'B' &&
      (state.directed.routing || (!round.independent && !round.replies.A))
    )
      fail('REASONING_DIALOGUE_STALE', 'The preceding speech has not been accepted');
    round.snapshotHash ??=
      (round.round === 0 ? state.admissionHistoryHash : undefined) ??
      this.freezeDialogueHistory(task, u.consumer?.scopeId);
    this.lifecycle.put(u);
    const marker: BilateralDialogueMarker = {
      version: state.version,
      phase: round.phase,
      generation: round.generation,
      round: round.round,
      snapshotHash: round.snapshotHash,
      seat,
      ...(state.directed
        ? {
            topicVersion: state.directed.topicVersion,
            position: directedPosition(state, seat),
            ...(state.directed.routing ? { routing: true as const } : {}),
            ...(directedPredecessor(state, seat)
              ? { predecessor: directedPredecessor(state, seat) }
              : {}),
          }
        : {}),
    };
    const snapshot = this.dialogueSnapshot(marker.snapshotHash);
    const access =
      state.reads?.[seat]?.pages.length ||
      state.deliveredReadings?.[seat]?.some((r) => r.kind === 'source')
        ? dialogueReadingAccess(
            this.store,
            this.artifacts,
            task,
            snapshot,
            this.host.toolDisclosable,
          )
        : undefined;
    if (state.directed?.routing)
      return this.routingPacket(task, u, marker, config, snapshot, access);
    const web = u.consumer?.scopeId === 'root' ? allowedWebSearch(this.store, task) : null;
    const rules = taskAgentMd(
      this.store,
      this.artifacts,
      task.id,
      {
        role: 'reasoning',
        mode: task.mode,
        tools: web ? ['net.search'] : [],
        paths: [],
        question: u.question,
      },
      u.sourceRunId,
    );
    const materials = this.seatMaterials(u, marker, config, !!web);
    const instructionsPacket = agentMdPacket(rules, false);
    Object.assign(materials.common, { agentMd: instructionsPacket });
    const pages = this.localReads(
      task,
      u,
      marker,
      materials.directed,
      web?.profileRevision,
      access,
    );
    const result = this.seatPacket(
      task,
      u,
      marker,
      materials,
      pages,
      web?.profileRevision,
      snapshot,
      access,
    );
    return { ...result, agentMd: projectedAgentMdManifest(rules, instructionsPacket) };
  }

  private routingPacket(
    task: Task,
    u: ReasoningWorkUnit,
    marker: BilateralDialogueMarker,
    config: ReturnType<ReasoningDialoguePackets['dialogueConfig']>,
    snapshot: DialogueHistorySnapshot,
    access: ReturnType<typeof dialogueReadingAccess> | undefined,
  ) {
    const state = u.dialogue!,
      seat = marker.seat;
    const directed = state.directed!,
      routing = directed.routing!;
    const v4 = state.version === DirectedDialogueVersion;
    const routingInstruction =
      routingInstructionsFor(state.version, !routing.supplementId || !directed.intent) +
      (v4 && u.userMessages?.length ? '\n' + supplementInstruction : '');
    const root = this.host.root(task.id);
    const limit = reasoningInputBudget(root);
    const claims = directedLedger(state).current;
    const read = state.reads?.A;
    const offset = read?.discussion?.kind === 'claims' ? read.discussion.offset : 0;
    const local = this.seatPages(read?.pages ?? [], Math.floor(limit / 4), access);
    const active = u.userMessages?.slice(directed.inputStart) ?? [];
    const latestId = v4 ? routing.supplementId : undefined;
    const questionSource =
      v4 && directed.topicVersion > 1 && active[0]?.text === u.question ? active[0].id : undefined;
    const common = {
      ...seatCorrection(state, marker),
      userMessage: latestId
        ? { supplementId: latestId }
        : (routing.message as string | { supplementId: string }),
      ...(v4 && u.question === routing.message
        ? { originalQuestionFrom: 'userMessage' }
        : { originalQuestion: questionSource ? { supplementId: questionSource } : u.question }),
      target: u.target,
      targetContent: directed.topicVersion === 1 ? config.targetContent : null,
      previousIntent: directed.intent ?? null,
      claims: claims
        .slice(offset, offset + 12)
        .map((p) => ({ ref: p.ref, text: Array.from(p.text).slice(0, 480).join('') })),
      nextClaimOffset: offset + 12 < claims.length ? offset + 12 : null,
      readPages: local.readPages,
      ...(local.recallRequired ? { recallRequired: 'AUTHORIZATION_CHANGED' } : {}),
      ...(local.readWindowLimited ? { readWindowLimited: true } : {}),
      ...(!v4 ? { supplements: active } : {}),
    };
    if (v4) {
      const space =
        limit -
        Buffer.byteLength(canonicalJson(common)) -
        Buffer.byteLength(routingInstruction) -
        Buffer.byteLength(canonicalJson(dialogueHistoryIndex(snapshot))) -
        320;
      const supplements = projectDialogueSupplements(u, seat, space);
      const latest = supplements.supplements.find((m) => m.id === latestId);
      if (latest?.text !== undefined) {
        common.userMessage = latest.text;
        latest.textIn = 'userMessage';
        delete latest.text;
      }
      Object.assign(common, supplements);
    }
    const available =
      limit -
      Buffer.byteLength(canonicalJson(common)) -
      Buffer.byteLength(routingInstruction) -
      256;
    if (available < 0)
      fail('REASONING_CONTEXT_TOO_LARGE', 'The main routing context exceeds its window');
    const history = projectDialogueHistory(
      this.store,
      this.artifacts,
      task,
      snapshot,
      available,
      this.host.toolDisclosable,
    );
    return {
      marker,
      instructions: routingInstruction,
      packet: canonicalJson({ ...common, history }),
      visibleSourceIds: history.visibleSourceIds,
    };
  }

  private seatMaterials(
    u: ReasoningWorkUnit,
    marker: BilateralDialogueMarker,
    config: ReturnType<ReasoningDialoguePackets['dialogueConfig']>,
    web: boolean,
  ) {
    const state = u.dialogue!,
      seat = marker.seat,
      round = dialogueRound(state);
    const outputInstruction =
      config.dialoguePromptVersion === DIALOGUE_PROMPT_VERSION
        ? DIALOGUE_OUTPUT_INSTRUCTIONS + '\n'
        : '返回 JSON，含 proposal、points、replies、followUps。' +
          'proposal 含 version:1、kind:candidate 或 needs_input、message、frontier:{summary,nextSteps,unresolved}。' +
          'points 含 id、text、basis:原件|推断|设想、sources、conditions，可提供 kind:route|finding|objection|assumption|no_gain 和 target。' +
          'no_gain 在 conditions 写明已核查的范围。重要质疑无法裁定时，点名 target，并用 conditions 限定仍可支持的结论，或用 needs_input 说明缺哪项材料。' +
          'replies 含 target、disposition:ACCEPT|PARTIAL|RETAIN|DEFER、reason。回答每个 requiredReplies。' +
          'followUps 含 target、clue、check、impact 及可选的 sources。没有条目用空数组。';
    const instructions = dialogueInstructions(
      state.directed ? 'directed' : dialogueStage(round.phase, state.purpose, !!state.discussion),
      (state.directed
        ? directedInstructions(state, seat)
        : outputInstruction +
          (state.discussion ? discussionInstructions(round.phase === 'RESPOND') + '\n' : '')) +
        'points 与 checks 的 sources 填 history.visibleSourceIds、已读原件页的 id 或获准搜索结果的 sourceId。对方发言用 replies.target 复制其完整观点 ref。turnId 和观点 ref 不属于原件来源。旧消息中模型说过的话是可审视的历史意见。' +
        '用 {recall:{kind:"history",offset?,query?}} 查往期时间线与获准资料，或 {recall:{kind:"source",id,expectedArtifactHash,offsetBytes,maxBytes}} 读原文。' +
        '仅可使用获准只读来源。请给出可复核的公开理由。' +
        (state.version === DirectedDialogueVersion && u.userMessages?.length
          ? supplementInstruction
          : '') +
        (web ? DialogueWebSearchInstruction : ''),
    );
    const previous = state.directed ? undefined : previousDiscussion(state);
    const directed = state.directed ? directedPacket(state, seat) : undefined;
    const common = {
      question:
        state.version === DirectedDialogueVersion &&
        (state.directed?.topicVersion ?? 1) > 1 &&
        u.userMessages?.[state.directed!.inputStart]?.text === u.question
          ? { supplementId: u.userMessages[state.directed!.inputStart]!.id }
          : u.question,
      purpose: state.purpose,
      subject: u.target,
      ...(config.targetContent === null || (state.directed?.topicVersion ?? 1) > 1
        ? {}
        : { targetContent: config.targetContent }),
      round: marker.round,
      phase: marker.phase,
      priorRounds: directed?.priorRounds ?? sealedRoundViews(state),
      ...(state.discussion
        ? {
            discussion: {
              number:
                (state.discussion.completedBeforeSupplement ?? 0) +
                state.discussion.results.length +
                1,
              ...(state.discussion.maximumRounds === undefined
                ? { minimumRounds: state.discussion.minimumRounds }
                : { maximumRounds: state.discussion.maximumRounds }),
              ...(previous ? { previous } : {}),
              concerns: state.directed ? directed?.requiredReplies : discussionConcerns(state),
            },
          }
        : {}),
      ...(state.version === DirectedDialogueVersion
        ? projectDialogueSupplements(
            u,
            seat,
            Math.floor(
              Math.min(reasoningInputBudget(state.slots.A), reasoningInputBudget(state.slots.B)) /
                4,
            ),
          )
        : { supplements: u.userMessages?.slice(state.directed?.inputStart ?? 0) ?? [] }),
      ...(directed
        ? {
            intent: directed.intent,
            requirements: directed.requirements,
            claims: directed.claims,
            claimPage: directed.claimPage,
            ...(directed.outstandingChecks.length
              ? { outstandingChecks: directed.outstandingChecks }
              : {}),
            ...(directed.speechPage ? { speechPage: directed.speechPage } : {}),
            pendingClaims: directed.pendingClaims,
            requiredInputs: directed.requiredInputs,
            accepted: directed.accepted,
            affected: state.directed!.decisions.at(-1)?.result.affected ?? [],
          }
        : {}),
      ...(state.focus ? { focus: state.focus } : {}),
    };
    return { common, instructions, directed };
  }

  private localReads(
    task: Task,
    u: ReasoningWorkUnit,
    marker: BilateralDialogueMarker,
    directed: ReturnType<typeof directedPacket> | undefined,
    profileRevision: number | undefined,
    access: ReturnType<typeof dialogueReadingAccess> | undefined,
  ) {
    const state = u.dialogue!,
      seat = marker.seat,
      reads = state.reads?.[seat];
    const limit = Math.min(
      reasoningInputBudget(state.slots.A),
      reasoningInputBudget(state.slots.B),
    );
    const requiredReplies = directed?.requiredReplies ?? dialogueRequiredReplies(state, seat);
    const reservedLocal = Math.min(24 * 1024, Math.floor(limit / 3));
    const localBudget = reservedLocal - Buffer.byteLength(canonicalJson(requiredReplies)) - 384;
    const searchPages = this.readSearchPages(task, u, marker, profileRevision, localBudget);
    const { readPages, readSources, readWindowLimited, recallRequired } = this.seatPages(
      reads?.pages ?? [],
      localBudget - searchPages.bytes,
      access,
    );
    const local = {
      seat,
      requiredReplies,
      readPages,
      ...(recallRequired ? { recallRequired: 'AUTHORIZATION_CHANGED' } : {}),
      ...(readWindowLimited ? { readWindowLimited: true } : {}),
      ...(searchPages.pages.length
        ? { webSearchResults: searchPages.pages.map((page) => page.json) }
        : {}),
      ...(state.version === DirectedDialogueVersion
        ? seatCorrection(state, marker)
        : u.reason
          ? { lastAttempt: u.reason }
          : {}),
    };
    return { local, readPages, readSources, searchPages, limit, reservedLocal };
  }

  private seatPacket(
    task: Task,
    u: ReasoningWorkUnit,
    marker: BilateralDialogueMarker,
    materials: ReturnType<ReasoningDialoguePackets['seatMaterials']>,
    pages: ReturnType<ReasoningDialoguePackets['localReads']>,
    profileRevision: number | undefined,
    snapshot: DialogueHistorySnapshot,
    readingAccess: ReturnType<typeof dialogueReadingAccess> | undefined,
  ) {
    const state = u.dialogue!,
      seat = marker.seat,
      reads = state.reads?.[seat];
    const { common, instructions, directed } = materials;
    const { local, readPages, readSources, searchPages, limit, reservedLocal } = pages;
    const encoded = (value: unknown) => Buffer.byteLength(canonicalJson(value));
    const current = directed && state.version === DirectedDialogueVersion;
    const imageRead = readPages.some((p) => p.kind === 'image');
    const localAllowance =
      current && !imageRead ? encoded(local) : Math.max(reservedLocal, encoded(local));
    const historyIndexBytes = encoded(dialogueHistoryIndex(snapshot));
    const availableForCommon = limit - Buffer.byteLength(instructions) - localAllowance - 128;
    if (current && (directed.claims.length || directed.pendingClaims.length)) {
      const rest = {
        ...common,
        priorRounds: [],
        claims: [],
        pendingClaims: [],
        accepted: [],
        outstandingChecks: [],
      };
      const room = Math.max(0, availableForCommon - encoded(rest) - historyIndexBytes);
      const fraction = reads?.discussion?.kind === 'claims' ? 0.75 : 0.5;
      Object.assign(common, projectClaimWindow(directed, Math.floor(room * fraction)));
    }
    const hasStage =
      directed && (directed.stageOffer || directed.pendingStageReservations.length > 0);
    const receipts = current ? visibleDirectedReceipts(state, seat) : [];
    // Charge actual, authorized read pages before sharing the rest with speech and history.
    // The smaller seat's unused read allowance is available even if no model ever requests a page.
    const optionalBytes = Math.max(
      0,
      availableForCommon - encoded({ ...common, priorRounds: [] }) - historyIndexBytes,
    );
    const shareForContinuity =
      reads?.discussion?.kind === 'timeline' || reads?.discussion?.kind === 'readings'
        ? Math.min(optionalBytes / 2, Math.max(640, optionalBytes / 3))
        : optionalBytes / 8;
    const continuityBudget =
      current && (receipts.length || state.deliveredReadings?.[seat]?.length)
        ? Math.min(3072, Math.floor(shareForContinuity))
        : 0;
    const speechBudget = Math.floor(
      (optionalBytes - continuityBudget) / (hasStage ? 2 : snapshot.entries.length ? 1.5 : 1),
    );
    const speeches = current
      ? projectRecentSpeeches(directed.priorRounds, receipts, speechBudget)
      : undefined;
    if (speeches) common.priorRounds = speeches;
    const spaceForHistory = () => availableForCommon - encoded(common) - continuityBudget;
    if (directed && hasStage) {
      const available = spaceForHistory() - historyIndexBytes - encoded({ canReadMore: false });
      const projection = projectStageWindow(
        directed,
        reads?.discussion,
        Math.floor(available * (snapshot.entries.length ? 0.8 : 1)),
        reads?.stageNote,
      );
      Object.assign(common, projection);
      if ('stageOfferPage' in projection || 'pendingStageReservationsPage' in projection)
        Object.assign(common, { canReadMore: this.lifecycle.canReadMore(task, u, seat) });
    }
    const history = projectDialogueHistory(
      this.store,
      this.artifacts,
      task,
      snapshot,
      Math.max(0, spaceForHistory()),
      this.host.toolDisclosable,
    );
    const sourceIds = new Set([
      ...history.visibleSourceIds,
      ...readSources,
      ...searchPages.pages.flatMap((page) => (page.sourceId ? [page.sourceId] : [])),
    ]);
    if (speeches) {
      Object.assign(
        common,
        projectDialogueContinuity(state, seat, continuityBudget, sourceIds, readingAccess),
      );
      const peer = receipts.findLast((r) => r.seat !== seat);
      const preview = peer && speeches.find((r) => r.turnId === peer.turnId);
      if (peer && preview && preview.message !== peer.answer.proposal.message) {
        const slack = imageRead
          ? 0
          : limit -
            Buffer.byteLength(instructions) -
            encoded({ ...common, ...local, history }) -
            128;
        expandPeerSpeech(preview, peer.answer.proposal.message, slack);
      }
    }
    const image = dialogueSeatImages(
      this.store,
      this.artifacts,
      task.id,
      state.slots[seat],
      readPages,
      Buffer.byteLength(instructions) +
        Buffer.byteLength(canonicalJson({ ...common, ...local, history })),
    );
    const packet = canonicalJson({ ...common, ...local, readPages: image.pages, history });
    const textBytes = Buffer.byteLength(instructions) + Buffer.byteLength(packet);
    if (textBytes > limit)
      fail('REASONING_CONTEXT_TOO_LARGE', 'Required debate material exceeds the common window');
    const quoteHint =
      '\n对照原文可用 method:"SOURCE",sources:[id],witness:{kind:"QUOTE",sourceId:id,text:"连续原文"}。';
    const canQuote =
      current &&
      !imageRead &&
      !state.directed?.intent?.numericRequirements?.length &&
      receipts.some((r) => r.seat !== seat) &&
      (history.entries.some((entry) => entry.content || entry.excerpts?.length) ||
        readPages.some((page) => page.kind === 'source'));
    return {
      marker,
      instructions:
        canQuote && textBytes + Buffer.byteLength(quoteHint) <= limit
          ? instructions + quoteHint
          : instructions,
      packet,
      ...(image.images.length ? { images: image.images } : {}),
      visibleSourceIds: [...new Set([...sourceIds, ...(image.sourceId ? [image.sourceId] : [])])],
      ...(profileRevision !== undefined ? { webSearchRevision: profileRevision } : {}),
    };
  }

  private dialogueConfig(unit: ReasoningWorkUnit) {
    const state = unit.dialogue!;
    const config = JSON.parse(this.artifacts.read(unit.configArtifactHash).toString('utf8')) as {
      targetContent: string | null;
      dialogueSlots?: BilateralDialogueState['slots'];
      dialogueVersion?: string;
      dialoguePurpose?: BilateralDialogueState['purpose'];
      dialogueMinimumRounds?: number;
      dialogueMaximumRounds?: number;
      dialoguePromptVersion?: string;
      dialogueVerification?: DialogueVerificationState;
    };
    if (
      canonicalJson(config.dialogueSlots ?? null) !== canonicalJson(state.slots) ||
      (state.directed ? config.dialogueVersion !== state.version : !!config.dialogueVersion) ||
      (!state.directed && config.dialoguePurpose !== state.purpose) ||
      config.dialogueMinimumRounds !== state.discussion?.minimumRounds ||
      config.dialogueMaximumRounds !== state.discussion?.maximumRounds ||
      (config.dialoguePromptVersion !== DIALOGUE_PROMPT_VERSION &&
        config.dialoguePromptVersion !== LEGACY_DIALOGUE_PROMPT_VERSION)
    )
      fail('REASONING_CONFIG_CONFLICT', 'The dialogue slots, purpose or prompt version changed');
    const latest = state.directed?.decisions.at(-1);
    if (latest) {
      const source = this.store.getRecord<UserTurnRecord>('user-turn', latest.turnId);
      if (
        source?.taskId !== unit.taskId ||
        source.status !== 'SETTLED' ||
        source.responseArtifactHash !== latest.artifactHash
      )
        fail(
          'REASONING_CONFIG_CONFLICT',
          'The routing decision has no matching settled main-model turn',
        );
      const original = parseDialogueJson(
        this.artifacts.read(latest.artifactHash).toString('utf8'),
      ) as {
        intent?: unknown;
        requestReasoning?: { dialogue?: { intent?: unknown } };
      };
      if (
        canonicalJson(original.intent ?? original.requestReasoning?.dialogue?.intent ?? null) !==
          canonicalJson(state.directed!.intent ?? null) ||
        canonicalJson(latest.result.intent) !== canonicalJson(state.directed!.intent ?? null)
      )
        fail(
          'REASONING_CONFIG_CONFLICT',
          'The active deliverable differs from the main-model decision',
        );
    }
    return config;
  }

  private readSearchPages(
    task: Task,
    unit: ReasoningWorkUnit,
    marker: BilateralDialogueMarker,
    profileRevision: number | undefined,
    budget: number,
  ) {
    const all =
      profileRevision === undefined
        ? []
        : dialogueSearchPages(this.store, this.artifacts, task, unit, marker, profileRevision);
    const pages: typeof all = [];
    let bytes = 0;
    for (const page of all.reverse()) {
      if (bytes + page.length + 25 > Math.floor(budget / 2)) break;
      pages.unshift(page);
      bytes += page.length + 25;
    }
    return { pages, bytes };
  }

  private seatPages(
    pages: NonNullable<
      import('../../contracts/src/reasoning-dialogue.js').DialogueReadState['pages']
    >,
    remaining: number,
    access: ReturnType<typeof dialogueReadingAccess> | undefined,
  ) {
    const readPages: DialogueHistoryPage[] = [];
    const readSources: string[] = [];
    let readWindowLimited = false;
    let recallRequired = false;
    for (const page of [...pages].reverse()) {
      const bytes = this.artifacts.read(page.artifactHash);
      const original = JSON.parse(bytes.toString('utf8')) as DialogueHistoryPage;
      // Keep exact page offsets. A revoked directory entry invalidates its cached cursor.
      const authorized =
        original.kind === 'history'
          ? original.entries.every((entry) => access?.(entry.id, entry.artifactHash))
          : access?.(original.id, original.artifactHash);
      if (!authorized) {
        if (page === pages.at(-1)) recallRequired = true;
        continue;
      }
      const whole = bytes.length + 1 <= remaining;
      // Retain the newest request first. Older context must not evict its answer.
      if (!whole && readPages.length) break;
      const value = whole ? original : fitDialogueReadPage(original, remaining - 1);
      if (!value) {
        readWindowLimited = true;
        break;
      }
      remaining -= (whole ? bytes.length : Buffer.byteLength(canonicalJson(value))) + 1;
      readPages.unshift(value);
      if (value.kind === 'source' && value.lengthBytes > 0) readSources.push(value.id);
      if (!whole) break;
    }
    return { readPages, readSources, readWindowLimited, recallRequired };
  }

  dialogueSnapshot(hash: string) {
    return JSON.parse(this.artifacts.read(hash).toString('utf8')) as DialogueHistorySnapshot;
  }
  assertSourcesCurrent(task: Task, unit: ReasoningWorkUnit) {
    const hash = unit.dialogue?.admissionHistoryHash;
    if (hash) assertLiveSnapshot(this.store, task, this.dialogueSnapshot(hash));
    assertPublishedDialogueGrants(
      dialogueGrantChecker(this.store, this.artifacts, task, this.host.toolDisclosable),
      unit,
    );
  }

  private dialogueVerificationContext(
    task: Task,
    state: BilateralDialogueState,
    verification: DialogueVerificationState,
  ) {
    if (!state.admissionHistoryHash)
      fail(
        'REASONING_CONFIG_CONFLICT',
        'The independent check requires its approved evidence manifest',
      );
    return buildBlindDialogueContext(
      this.store,
      this.artifacts,
      task,
      this.dialogueSnapshot(state.admissionHistoryHash),
      {
        question: verification.question,
        sources: verification.sources,
        ...(verification.target ? { target: verification.target } : {}),
        outputInstruction: DialogueVerificationInstruction,
        maxBytes: reasoningInputBudget(verification.slot),
      },
      this.host.toolDisclosable,
    );
  }
}
