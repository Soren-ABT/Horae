export interface PendingAction {
  scope: string;
  label: string;
}

/** UI coordination only. Authority, idempotency and stop fences live in the kernel. */
export class ScopedPendingActions {
  private readonly running = new Map<string, Promise<unknown>>();
  private readonly listeners = new Set<() => void>();
  private snapshot: readonly PendingAction[] = [];

  readonly getSnapshot = (): readonly PendingAction[] => this.snapshot;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  run<T>(scope: string, label: string, job: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([scope, label]);
    const existing = this.running.get(key);
    if (existing) return existing as Promise<T>;
    const pending = Promise.resolve()
      .then(job)
      .finally(() => {
        this.running.delete(key);
        this.snapshot = this.snapshot.filter(
          (item) => item.scope !== scope || item.label !== label,
        );
        this.emit();
      });
    this.running.set(key, pending);
    this.snapshot = [...this.snapshot, { scope, label }];
    this.emit();
    return pending;
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}
