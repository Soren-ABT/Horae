import type { TaskView } from './engine.js';
import type { RootExecutionPort } from './runtime-controller-port.js';
export type { RootExecutionPort } from './runtime-controller-port.js';

/** SINGLE has one continuous executor; there is no team graph or scope admission here. */
export class SingleRuntimeController {
  constructor(private port: RootExecutionPort) {}
  async run(): Promise<TaskView> {
    for (;;) {
      const current = await this.port.current();
      if (current.runtime?.binding.architecture === 'ULTRA') return current.view;
      const state = current.runtime?.state;
      if (
        state &&
        'phase' in state &&
        ['PAUSING', 'PAUSED', 'BLOCKED', 'REVIEW_WAIT', 'COMPLETED', 'CANCELLED'].includes(
          state.phase,
        )
      )
        return current.view;
      const next = await this.port.step(current, true);
      if (!next.again) return next.view;
    }
  }
}
