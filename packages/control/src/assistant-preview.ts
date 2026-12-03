import {
  ASSISTANT_PREVIEW_MAX_BYTES,
  type AssistantPreviewPage,
  type ReadAssistantPreview,
} from '../../contracts/src/assistant-preview.js';
import type { ProviderEvent } from '../../providers/src/types.js';
import { startsStructuredOutput } from '../../contracts/src/session-timing.js';

function utf8Prefix(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(character);
    if (bytes > maxBytes) break;
    end += character.length;
  }
  return text.slice(0, end);
}

/** Bounded public prefix for one live model operation, owned by its execution handle. */
export class AssistantPreview {
  private readonly chunks: Array<{ sequence: number; start: number }> = [];
  private text = '';
  private bytes = 0;
  private nextSequence = 0;
  private visible = false;
  private excluded = false;
  private truncated = false;

  constructor(private readonly operationId: string) {}

  observe(event: ProviderEvent, sequence: number): void {
    if (
      event.type === 'tool' ||
      event.type === 'error' ||
      (event.type === 'finish' && event.reason !== 'complete')
    ) {
      this.visible = false;
      this.excluded = true;
      return;
    }
    if (
      event.type !== 'text' ||
      this.excluded ||
      this.truncated ||
      sequence <= this.nextSequence ||
      !event.delta
    )
      return;

    const firstContent = this.visible ? '' : event.delta.trimStart();
    // Keep ambiguous structured replies in the ordinary settled-message path.
    if (startsStructuredOutput(firstContent)) {
      this.excluded = true;
      return;
    }
    const brace = event.delta.indexOf('{');
    const prose = brace < 0 ? event.delta : event.delta.slice(0, brace);
    const prefix = utf8Prefix(prose, ASSISTANT_PREVIEW_MAX_BYTES - this.bytes);
    if (prefix) {
      this.chunks.push({ sequence, start: this.text.length });
      this.text += prefix;
      this.bytes += Buffer.byteLength(prefix);
      this.nextSequence = sequence;
      this.visible ||= !!firstContent && !!prefix.trim();
    }
    this.excluded = brace >= 0;
    this.truncated = this.excluded || prefix.length < prose.length;
  }

  read(
    cursor: Pick<ReadAssistantPreview, 'operationId' | 'afterSequence'>,
  ): AssistantPreviewPage | null {
    if (!this.visible) {
      // An explicit reset invalidates previously visible prose. An absent
      // execution handle can also mean the normal message is settling.
      return cursor.operationId === this.operationId && this.text.trim()
        ? {
            operationId: this.operationId,
            nextSequence: this.nextSequence,
            text: '',
            reset: true,
            truncated: false,
          }
        : null;
    }
    const after = cursor.afterSequence ?? 0;
    const reset = cursor.operationId !== this.operationId || after > this.nextSequence;
    const start = reset
      ? 0
      : (this.chunks.find((chunk) => chunk.sequence > after)?.start ?? this.text.length);
    return {
      operationId: this.operationId,
      nextSequence: this.nextSequence,
      text: this.text.slice(start),
      reset,
      truncated: this.truncated,
    };
  }
}
