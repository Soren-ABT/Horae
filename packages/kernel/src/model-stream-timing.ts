import { performance } from 'node:perf_hooks';
import {
  startsStructuredOutput,
  type ModelStreamTiming,
} from '../../contracts/src/session-timing.js';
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
  private structured = false;

  observe(event: ProviderEvent) {
    const timing = this.timing;
    if (event.type === 'native') timing.providerFirstEventAt ??= now();
    if (event.type === 'tool' && event.complete && event.name) {
      timing.firstEffectiveOutputAt ??= now();
      this.structured = true;
    }
    if (event.type !== 'text' || this.structured || timing.firstAnswerTextAt !== null) return;
    const text = event.delta.trimStart();
    if (!text) return;
    this.structured = startsStructuredOutput(text);
    if (this.structured) return;
    timing.firstAnswerTextAt = now();
    timing.firstEffectiveOutputAt ??= timing.firstAnswerTextAt;
  }
}
