export interface ReadHandle {
  refresh(): Promise<void>;
  dispose(): void;
}

/** One in-flight read per resource. Invalidations coalesce without discarding useful results. */
export class ReadCoordinator<T> implements ReadHandle {
  private pending: Promise<void> | null = null;
  private dirty = false;
  private disposed = false;

  constructor(
    private readonly read: () => Promise<T>,
    private readonly apply: (value: T) => void,
  ) {}

  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.pending) {
      this.dirty = true;
      return this.pending;
    }
    const work = Promise.resolve()
      .then(this.read)
      .then(
        (value) => {
          if (!this.disposed) this.apply(value);
        },
        (error: unknown) => {
          if (!this.disposed) throw error;
        },
      );
    this.pending = work;
    const settled = () => {
      this.pending = null;
      if (!this.disposed && this.dirty) {
        this.dirty = false;
        // The original caller receives its result; a coalesced follow-up owns its own failure.
        void this.refresh().catch(() => {});
      }
    };
    void work.then(settled, settled);
    return work;
  }

  dispose(): void {
    this.disposed = true;
    this.dirty = false;
  }
}
