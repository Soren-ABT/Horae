import type { LifecycleEvent } from '../../contracts/src/lifecycle-hooks.js';
import type { UserTaskView, UserToolNextResult } from '../../contracts/src/user-task.js';

export type LifecyclePort = (event: LifecycleEvent, signal?: AbortSignal) => Promise<void>;

export class UserRunLifecycle {
  constructor(
    private readonly notify?: LifecyclePort,
    private readonly signal?: AbortSignal,
  ) {}

  async entering(view: UserTaskView): Promise<void> {
    if (!this.notify || !view.run || view.run.state !== 'ACTIVE') return;
    await this.event(view, 'session-start');
    await this.event(view, 'prompt');
  }

  async before(view: UserTaskView, requestIds: string[]): Promise<void> {
    if (!this.notify) return;
    await Promise.all(requestIds.map((id) => this.event(view, 'before-tool', id)));
  }

  async after(view: UserTaskView, results: UserToolNextResult[]): Promise<void> {
    if (!this.notify) return;
    await Promise.all(
      results.flatMap(({ request }) =>
        request ? [this.event(view, 'after-tool', request.id)] : [],
      ),
    );
  }

  async stopped(view: UserTaskView): Promise<void> {
    if (view.run?.state === 'STOPPED' || view.run?.state === 'PAUSED')
      await this.event(view, 'stop');
  }

  private async event(view: UserTaskView, stage: LifecycleEvent['stage'], requestId?: string) {
    if (!this.notify || !view.run) return;
    const task = view.view.task;
    await this.notify(
      {
        taskId: task.id,
        runId: view.run.id,
        inputVersion: task.inputVersion,
        stage,
        ...(requestId ? { requestId } : {}),
      },
      stage === 'stop' ? undefined : this.signal,
    ).catch(() => {});
  }
}
