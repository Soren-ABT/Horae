interface Effect {
  committed: () => void;
  rolledBack: () => void;
}

/** Synchronous effects belong to the real outer commit, not an inner savepoint. */
export class TransactionEffects {
  private readonly frames: Effect[][] = [];
  private readonly owned: boolean[] = [];

  get active(): boolean {
    return this.frames.length > 0;
  }
  get acceptsEffects(): boolean {
    return this.owned[0] === true;
  }

  defer(committed: () => void, rolledBack: () => void): void {
    const frame = this.frames.at(-1);
    if (!frame || !this.acceptsEffects) throw new Error('TRANSACTION_EFFECT_OUTSIDE_TRANSACTION');
    frame.push({ committed, rolledBack });
  }

  run<T>(transact: (action: () => T) => T, action: () => T, ownsCommit = true): T {
    const frame: Effect[] = [];
    this.frames.push(frame);
    this.owned.push(ownsCommit);
    let result: T;
    try {
      result = transact(action);
    } catch (error) {
      this.frames.pop();
      this.owned.pop();
      const failures = this.finish(frame.toReversed(), false);
      if (failures.length)
        throw new AggregateError([error, ...failures], 'TRANSACTION_EFFECT_RECOVERY_REQUIRED');
      throw error;
    }
    this.frames.pop();
    this.owned.pop();
    const parent = this.frames.at(-1);
    if (parent) parent.push(...frame);
    else {
      const failures = this.finish(frame, true);
      // SQLite is already committed. Never run compensation for a cleanup failure.
      if (failures.length)
        throw new AggregateError(failures, 'COMMITTED_TRANSACTION_EFFECT_RECOVERY_REQUIRED');
    }
    return result;
  }

  private finish(effects: Effect[], committed: boolean): unknown[] {
    const failures: unknown[] = [];
    for (const effect of effects) {
      try {
        if (committed) effect.committed();
        else effect.rolledBack();
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  }
}
