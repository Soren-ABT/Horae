import { ReadCoordinator } from './read-coordinator.js';

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** A selected resource owns one coordinator; invalidations keep its slow read useful. */
export class PanelReadOwner<T> {
  private selected: { key: string; coordinator: ReadCoordinator<Outcome<T>> } | undefined;
  private disposed = false;

  select(
    key: string,
    read: () => Promise<T>,
    apply: (value: T) => void,
    failed: (error: unknown) => void,
  ): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.selected?.key !== key) {
      this.clear();
      this.selected = {
        key,
        coordinator: new ReadCoordinator<Outcome<T>>(
          async () => {
            try {
              return { ok: true, value: await read() };
            } catch (error) {
              return { ok: false, error };
            }
          },
          (outcome) => {
            if (outcome.ok) apply(outcome.value);
            else failed(outcome.error);
          },
        ),
      };
    }
    return this.selected.coordinator.refresh();
  }

  clear(): void {
    this.selected?.coordinator.dispose();
    this.selected = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }
}
