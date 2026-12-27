import {
  ASSISTANT_PREVIEW_MAX_BYTES,
  type AssistantPreviewPage,
  type ReadAssistantPreview,
} from '../../contracts/src/assistant-preview.js';
import type { ProviderEvent } from '../../providers/src/types.js';
import { PublicReasoningSummary } from '../../providers/src/public-reasoning-summary.js';
import { AnswerTextStream } from '../../contracts/src/answer-text-stream.js';
import { MAX_SESSION_EVENT_BYTES } from '../../contracts/src/session-stream.js';

function publicPrefix(text: string, maxBytes: number, maxWireBytes: number) {
  const fullBytes = Buffer.byteLength(text);
  if (fullBytes <= maxBytes) {
    const wireBytes = Buffer.byteLength(JSON.stringify(text)) - 2;
    if (wireBytes <= maxWireBytes) return { text, bytes: fullBytes, wireBytes };
  }
  let bytes = 0;
  let wireBytes = 0;
  let end = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    const encoded = Buffer.byteLength(JSON.stringify(character)) - 2;
    if (bytes + size > maxBytes || wireBytes + encoded > maxWireBytes) break;
    bytes += size;
    wireBytes += encoded;
    end += character.length;
  }
  return { text: text.slice(0, end), bytes, wireBytes };
}

/** Bounded public prefix for one live model operation, owned by its execution handle. */
export class AssistantPreview {
  private readonly chunks: Array<{ sequence: number; start: number }> = [];
  private text = '';
  private bytes = 0;
  private wireBytes = 0;
  private readonly maxWireText: number;
  private nextSequence = 0;
  private summarySequence = 0;
  private readonly summary = new PublicReasoningSummary();
  private sentSummary?: { sequence: number; text: string };
  private lastSequence = 0;
  private wait?: AssistantPreviewPage['rateLimitWait'];
  private waitSequence = 0;
  private readonly answer: AnswerTextStream;
  private readonly toolIds = new Set<string>();
  private highSurrogate = '';
  private visible = false;
  private excluded = false;
  private ended = false;
  private failed = false;
  private truncated = false;

  constructor(
    private readonly operationId: string,
    literalDialogueRequests = false,
    nativeTools = false,
  ) {
    this.answer = new AnswerTextStream(literalDialogueRequests, nativeTools);
    // The largest baseline (both cursor positions and a tool count) must fit a single SDK event.
    this.maxWireText =
      MAX_SESSION_EVENT_BYTES -
      Buffer.byteLength(
        JSON.stringify({
          type: 'output.preview',
          operationId,
          fromSequence: Number.MAX_SAFE_INTEGER,
          nextSequence: Number.MAX_SAFE_INTEGER,
          text: '',
          reset: false,
          truncated: false,
          preparingTools: Number.MAX_SAFE_INTEGER,
        }),
      );
  }

  get sequence(): number {
    return Math.max(this.nextSequence, this.summarySequence);
  }

  observe(event: ProviderEvent, sequence: number): void {
    if (sequence <= this.lastSequence || this.excluded) return;
    this.lastSequence = sequence;
    if (event.type === 'rate-limit-wait') {
      if (this.ended || this.visible || this.toolIds.size || this.summarySequence) return;
      this.wait = {
        attempt: event.attempt,
        retryAt: event.retryAt,
        ...(event.reason === 'overload' && { reason: 'overload' as const }),
      };
      this.nextSequence = this.waitSequence = sequence;
      return;
    }
    if (this.wait) {
      this.wait = undefined;
      this.nextSequence = sequence;
    }
    if (event.type === 'finish' && ['cancelled', 'refusal'].includes(event.reason)) {
      this.visible = false;
      this.excluded = true;
      this.nextSequence = sequence;
      return;
    }
    if (this.ended) return;
    if (event.type === 'native') {
      if (this.summary.observe(event)) this.summarySequence = sequence;
      return;
    }
    if (
      event.type === 'error' ||
      (event.type === 'finish' && ['error', 'missing_terminal', 'truncated'].includes(event.reason))
    ) {
      this.ended = true;
      this.failed = true;
      this.nextSequence = sequence;
      return;
    }
    if (event.type === 'finish') this.ended = true;
    if (event.type === 'tool') {
      if (!this.toolIds.has(event.id)) {
        this.toolIds.add(event.id);
        this.nextSequence = sequence;
      }
      return;
    }
    if (
      (event.type !== 'text' && !(event.type === 'finish' && event.reason === 'complete')) ||
      this.truncated
    )
      return;
    const wasPreparing = this.answer.preparingTool;
    let prose =
      this.highSurrogate +
      (event.type === 'text'
        ? this.answer.push(event.delta)
        : this.answer.finish(this.toolIds.size > 0));
    if (this.answer.preparingTool !== wasPreparing) this.nextSequence = sequence;
    this.highSurrogate = '';
    if (event.type === 'text' && /[\uD800-\uDBFF]$/u.test(prose)) {
      this.highSurrogate = prose.slice(-1);
      prose = prose.slice(0, -1);
    }
    const prefix = publicPrefix(
      prose,
      ASSISTANT_PREVIEW_MAX_BYTES - this.bytes,
      this.maxWireText - this.wireBytes,
    );
    if (prefix.text) {
      this.chunks.push({ sequence, start: this.text.length });
      this.text += prefix.text;
      this.bytes += prefix.bytes;
      this.wireBytes += prefix.wireBytes;
      this.nextSequence = sequence;
      this.visible ||= !!prefix.text.trim();
    }
    this.truncated =
      prefix.text.length < prose.length ||
      this.bytes === ASSISTANT_PREVIEW_MAX_BYTES ||
      this.wireBytes === this.maxWireText;
    if (this.truncated) this.nextSequence = sequence;
  }

  read(cursor: Omit<ReadAssistantPreview, 'taskId' | 'runId'>): AssistantPreviewPage | null {
    const reasoningSummary =
      cursor.includeReasoningSummary && !this.excluded && !this.failed
        ? this.summary.value
        : undefined;
    const nextSequence = cursor.includeReasoningSummary ? this.sequence : this.nextSequence;
    const preparingTools =
      this.excluded || this.failed
        ? 0
        : Math.max(this.toolIds.size, Number(this.answer.preparingTool));
    if (!this.visible && !preparingTools && !reasoningSummary && !this.wait) {
      // An explicit reset invalidates previously visible prose. An absent
      // execution handle can also mean the normal message is settling.
      return cursor.operationId === this.operationId &&
        (this.excluded ||
          this.failed ||
          (this.waitSequence > 0 && cursor.afterSequence === this.waitSequence))
        ? {
            operationId: this.operationId,
            fromSequence: 0,
            nextSequence: this.nextSequence,
            text: '',
            reset: true,
            truncated: false,
          }
        : null;
    }
    const after = cursor.afterSequence ?? 0;
    const reset = cursor.operationId !== this.operationId || after > nextSequence;
    const start = reset ? 0 : this.textOffsetAfter(after);
    return {
      operationId: this.operationId,
      fromSequence: reset ? 0 : after,
      nextSequence,
      text: this.text.slice(start),
      reset,
      truncated: this.truncated,
      ...(preparingTools ? { preparingTools } : {}),
      ...(this.wait && { rateLimitWait: { ...this.wait } }),
      ...(reasoningSummary && {
        ...this.summaryFrame(
          reasoningSummary,
          !!cursor.readerId,
          reset ? undefined : cursor.afterReasoningSummarySequence,
        ),
        ...(this.summary.truncated && { reasoningSummaryTruncated: true as const }),
      }),
    };
  }

  // Keep one bounded snapshot per operation, never a per-reader copy. A slow
  // reader, correction or reordered part gets an authoritative replacement.
  private summaryFrame(text: string, versioned: boolean, after: number | undefined) {
    if (!versioned) return { reasoningSummary: text };
    const sequence = this.summarySequence;
    const previous = this.sentSummary;
    if (previous?.sequence !== sequence) this.sentSummary = { sequence, text };
    if (
      after === sequence ||
      (previous && previous.sequence === after && text.startsWith(previous.text))
    ) {
      return {
        reasoningSummarySequence: sequence,
        reasoningSummaryPatch: {
          fromSequence: after,
          text: after === sequence ? '' : text.slice(previous!.text.length),
        },
      };
    }
    return { reasoningSummarySequence: sequence, reasoningSummary: text };
  }

  private textOffsetAfter(sequence: number): number {
    if (sequence === this.nextSequence) return this.text.length;
    let low = 0;
    let high = this.chunks.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.chunks[middle]!.sequence <= sequence) low = middle + 1;
      else high = middle;
    }
    return this.chunks[low]?.start ?? this.text.length;
  }
}
