import { performance } from 'node:perf_hooks';
import type { ModelStreamTiming } from '../../contracts/src/session-timing.js';
import { AnswerTextStream } from '../../contracts/src/answer-text-stream.js';
import type { ProviderEvent } from '../../providers/src/types.js';

const now = () => performance.timeOrigin + performance.now();

/** Capture host milestones at receipt, before journal writes and client polling. */
export class ModelStreamClock {
  readonly timing: ModelStreamTiming = {
    requestStartedAt: now(),
    providerFirstEventAt: null,
    firstEffectiveOutputAt: null,
    firstAnswerTextAt: null,
  };
  private readonly answer: AnswerTextStream;

  constructor(literalDialogueRequests = false, nativeTools = false) {
    this.answer = new AnswerTextStream(literalDialogueRequests, nativeTools);
  }

  observe(event: ProviderEvent) {
    const timing = this.timing;
    if (event.type === 'native') timing.providerFirstEventAt ??= now();
    if (event.type === 'tool' && event.name) {
      timing.firstEffectiveOutputAt ??= now();
      return;
    }
    if (timing.firstAnswerTextAt !== null) return;
    const text =
      event.type === 'text'
        ? this.answer.push(event.delta)
        : event.type === 'finish' && event.reason === 'complete'
          ? this.answer.finish()
          : '';
    if (this.answer.preparingTool) timing.firstEffectiveOutputAt ??= now();
    if (!text.trim()) return;
    timing.firstAnswerTextAt = now();
    timing.firstEffectiveOutputAt ??= timing.firstAnswerTextAt;
  }
}
