import { WorkProposalSchema } from '../../contracts/src/user-task-proposal.js';
import type { ProviderRequest, ProviderEvent } from '../../providers/src/types.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import type { UserTurnRecord } from '../../contracts/src/user-task-records.js';
import { nativeCurrentPacket } from './native-current-packet.js';
import { hasNativeDialogueFunction, rootDialogueOffer } from './native-dialogue-control.js';
import type { ModelStreamObserver } from './model-runner.js';

const starts = [
  ...['我先', '我已', '我将', '我会', '我现在', '我'].flatMap((prefix) =>
    ['发起双席讨论', '发起双助手讨论'].map((action) => prefix + action),
  ),
  ...['i will ', "i'll ", 'i’ll ', 'i will now '].flatMap((prefix) =>
    [
      'start a two-assistant discussion',
      'start a discussion with both assistants',
      'ask both assistants',
    ].map((action) => prefix + action),
  ),
  'i have requested a two-assistant discussion',
];

// Preserve source material, quoted transcripts and explicit requests to display the protocol.
const documentRequest =
  /(?:\b(?:json|request_reasoning|requestReasoning|premiseVersion|horae_request_dialogue|code|protocol|verbatim|quote|quoted|transcript|example)\b|代码|协议|逐字|原样|引用|举例|示例|照抄|原文)/i;
const fold = (text: string) => text.replace(/[A-Z]/g, (character) => character.toLowerCase());
const announcement = new RegExp(starts.join('|'));
const prefixes = new Set(
  starts.flatMap((marker) =>
    Array.from({ length: marker.length - 1 }, (_, i) => marker.slice(0, i + 1)),
  ),
);
const maxPrefix = Math.max(...starts.map((marker) => marker.length)) - 1;

function requestEnvelope(text: string, premise: string) {
  try {
    const result = WorkProposalSchema.safeParse(JSON.parse(text));
    const ask =
      result.success && result.data.kind === 'request_reasoning' && result.data.requestReasoning;
    return (
      !!ask &&
      ask.premiseVersion === premise &&
      !!ask.dialogue?.intent?.stageGoal &&
      ask.dialogue.intent.purpose === ask.dialogue.purpose &&
      !!ask.dialogue.alternatives
    );
  } catch {
    return false;
  }
}

export function offeredDialogueTextGuard(request: ProviderRequest): string | undefined {
  if (!request.native) return;
  const current = nativeCurrentPacket(request.native);
  if (!current) return;
  const { packet, instructions } = current;
  const offer = rootDialogueOffer(packet);
  if (!offer) return;
  const premise = offer.consumer.premiseVersion;
  // Legacy requests advertised a complete control envelope as a top-level system line.
  const declared =
    hasNativeDialogueFunction(request.native) ||
    instructions
      .split(/\r?\n/)
      .some(
        (line) => line.startsWith('{') && line.includes(premise) && requestEnvelope(line, premise),
      );
  if (!declared) return;
  const root = packet.rootAuthority as
    { goal?: unknown; hardConstraints?: unknown; acceptanceCriteria?: unknown } | undefined;
  const instructionsToHonor = [
    root?.goal,
    JSON.stringify(root?.hardConstraints),
    JSON.stringify(root?.acceptanceCriteria),
  ];
  if (Array.isArray(packet.messages)) {
    for (const msg of packet.messages) {
      if (typeof msg?.text !== 'string') continue;
      // A quoted proposal already in the conversation is user-visible source material.
      if (msg.text.includes(premise)) return;
      if (msg.role === 'user' && msg.currentVersion !== false) instructionsToHonor.push(msg.text);
    }
  }
  if (
    instructionsToHonor.some(
      (text) => typeof text === 'string' && (text.includes(premise) || documentRequest.test(text)),
    )
  )
    return;
  return premise;
}

/** Classify a complete response only. Never return a proposal or execute text extracted from prose. */
export function mixedDialogueAnnouncement(text: string, premise: string): boolean {
  const split = text.lastIndexOf('\n{');
  if (split < 0 || !text.includes(premise)) return false;
  const preceding = fold(text.slice(0, split).trimEnd());
  const ending = preceding.replace(/[。.!！]$/, '');
  if (!starts.some((marker) => ending.endsWith(marker))) return false;
  const line = preceding.slice(preceding.lastIndexOf('\n') + 1);
  if (
    line.startsWith('>') ||
    line.startsWith('“') ||
    line.startsWith('"') ||
    line.includes('\x60') ||
    /(?:示例|举例|原句|引用|for example|verbatim|quoted)/i.test(line)
  )
    return false;
  return requestEnvelope(text.slice(split + 1), premise);
}

export function mixedIssuedDialogueText(
  artifacts: ArtifactStore,
  turn: UserTurnRecord,
  text: string,
): boolean {
  if (!text.includes('"request_reasoning"') || !text.includes('\n{')) return false;
  const frozen = JSON.parse(artifacts.read(turn.requestArtifactHash).toString('utf8'));
  if (
    frozen.kind !== 'model-text-request' ||
    frozen.taskId !== turn.taskId ||
    frozen.turnId !== turn.id ||
    frozen.inputVersion !== turn.inputVersion ||
    frozen.contractVersion !== turn.contractVersion ||
    frozen.contextArtifactHash !== turn.contextArtifactHash ||
    !frozen.request?.native
  )
    return false;
  const premise = offeredDialogueTextGuard(frozen.request);
  return !!premise && mixedDialogueAnnouncement(text, premise);
}

/** Hold only a possible action announcement in an eligible stream. Raw frames always go to the spool. */
export function dialogueAwarePreview(
  request: ProviderRequest,
  observe: ModelStreamObserver,
): ModelStreamObserver {
  if (!offeredDialogueTextGuard(request)) return observe;
  let pending = '',
    withheld = false;
  return (event: ProviderEvent, sequence: number) => {
    if (event.type !== 'text') {
      if (event.type === 'finish' && event.reason === 'complete' && pending && !withheld)
        observe({ type: 'text', delta: pending }, sequence);
      observe(event, sequence);
      return;
    }
    if (withheld) return;
    let text = pending + event.delta;
    let visible = '';
    pending = '';
    for (;;) {
      const folded = fold(text);
      const match = announcement.exec(folded);
      if (!match) {
        let tail = Math.min(maxPrefix, text.length);
        while (tail && !prefixes.has(folded.slice(-tail))) tail--;
        visible += text.slice(0, text.length - tail);
        pending = text.slice(text.length - tail);
        break;
      }
      const after = text.slice(match.index + match[0].length);
      visible += text.slice(0, match.index);
      if (/^[。.!！]?[ \t\r]*\n\s*\{/.test(after)) {
        withheld = true;
        break;
      }
      if (/^[。.!！]?\s*$/.test(after)) {
        // Await the next character to distinguish prose from an appended object.
        pending = text.slice(match.index);
        if (pending.length > 2048) {
          pending = '';
          withheld = true;
        }
        break;
      }
      visible += text.slice(match.index, match.index + match[0].length);
      text = after;
    }
    if (visible) observe({ ...event, delta: visible }, sequence);
  };
}
