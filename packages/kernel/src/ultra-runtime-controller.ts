import type { TaskView } from './engine.js';
import type { RootExecutionPort } from './runtime-controller-port.js';
import type { UserClusterView } from '../../contracts/src/cluster.js';

/** The commander yields to its task graph. Independent workers are driven by the team supervisor. */
export class UltraRuntimeController {
  constructor(
    private port: RootExecutionPort,
    private team: () => Promise<UserClusterView>,
  ) {}
  async run(): Promise<TaskView> {
    for (;;) {
      const current = await this.port.current();
      if (current.runtime?.binding.architecture === 'SINGLE') return current.view;
      const state = current.runtime?.state;
      if (
        state &&
        'teamPhase' in state &&
        ['PAUSING', 'PAUSED', 'BLOCKED', 'REVIEW_WAIT', 'COMPLETED', 'CANCELLED'].includes(
          state.teamPhase,
        )
      )
        return current.view;
      const team = await this.team();
      const next = await this.port.step(
        current,
        !!state?.reasoningWorkUnitId || !team.plan || team.rootReady,
      );
      if (!next.again) return next.view;
    }
  }
}
